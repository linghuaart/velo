use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use anyhow::Result;
use half::f16;
use parking_lot::RwLock;

use crate::cjk::{build_fts_query, extract_query_terms};
use crate::color::{hex_to_lab, matches_color_lab, min_delta_e_lab};
use crate::store::{FtsHit, IndexStore, SegmentMeta};
#[cfg(test)]
use crate::types::DominantColor;
use crate::types::{
    AiSearchHit, AiSearchRequest, AiSearchResponse, FileAnnotation, FileModality, MatchSource,
    normalize_mrl_dim,
};

const DEFAULT_COLOR_TOLERANCE: f32 = 28.0;
const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 500;
const MODALITY_COUNT: usize = 7;

/// 8-way unrolled `f32` dot product that auto-vectorizes cleanly to ARM64 NEON `fmla`.
#[inline(always)]
pub(crate) fn dot_f32_unrolled(a: &[f32], b: &[f32]) -> f32 {
    let n = a.len().min(b.len());
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    let mut s4 = 0.0f32;
    let mut s5 = 0.0f32;
    let mut s6 = 0.0f32;
    let mut s7 = 0.0f32;

    let chunks = n / 8;
    let main_len = chunks * 8;
    for (ca, cb) in a[..main_len]
        .chunks_exact(8)
        .zip(b[..main_len].chunks_exact(8))
    {
        s0 += ca[0] * cb[0];
        s1 += ca[1] * cb[1];
        s2 += ca[2] * cb[2];
        s3 += ca[3] * cb[3];
        s4 += ca[4] * cb[4];
        s5 += ca[5] * cb[5];
        s6 += ca[6] * cb[6];
        s7 += ca[7] * cb[7];
    }

    let mut sum = ((s0 + s1) + (s2 + s3)) + ((s4 + s5) + (s6 + s7));
    for i in main_len..n {
        sum += a[i] * b[i];
    }
    sum
}

#[inline(always)]
fn modality_idx(m: FileModality) -> usize {
    match m {
        FileModality::Image => 0,
        FileModality::Document => 1,
        FileModality::Pdf => 2,
        FileModality::Audio => 3,
        FileModality::Video => 4,
        FileModality::Code => 5,
        FileModality::WebClip => 6,
    }
}

#[derive(Clone, Copy, Default)]
struct RunningStats {
    count: usize,
    mean: f64,
    m2: f64,
    max: f32,
}

impl RunningStats {
    #[inline]
    fn push(&mut self, value: f32) {
        if self.count == 0 || value > self.max {
            self.max = value;
        }
        self.count += 1;
        let delta = value as f64 - self.mean;
        self.mean += delta / self.count as f64;
        let delta2 = value as f64 - self.mean;
        self.m2 += delta * delta2;
    }

    #[inline]
    fn finalize(self) -> (f32, f32, f32) {
        if self.count == 0 {
            return (0.0, 0.0, 0.0);
        }
        if self.count < 2 {
            return (self.mean as f32, 0.0, self.max);
        }
        let std = (self.m2 / self.count as f64).max(0.0).sqrt() as f32;
        if !std.is_finite() || std <= 1e-6 {
            (self.mean as f32, 0.0, self.max)
        } else {
            (self.mean as f32, std, self.max)
        }
    }
}

struct LoadedVectorIndex {
    generation: (u64, i64),
    /// Contiguous pre-L2-normalized `f32` matrix of shape `[metas.len(), stride]`.
    matrix: Vec<f32>,
    /// Per-row reciprocal norm of the normalized prefix (`1.0 / ||row[..256]||`).
    inv_norm_256: Vec<f32>,
    /// Per-row reciprocal norm of the normalized prefix (`1.0 / ||row[..512]||`).
    inv_norm_512: Vec<f32>,
    /// `1.0` when row has non-zero full vector, `0.0` when zero/degenerate.
    scale_768: Vec<f32>,
    metas: Vec<SegmentMeta>,
    /// Fast path->row-indices lookup so `similar_to_path` avoids SQLite round-trips.
    path_to_rows: HashMap<String, Vec<usize>>,
    annotations: Arc<HashMap<String, FileAnnotation>>,
    stride: usize,
}

impl LoadedVectorIndex {
    #[inline(always)]
    fn prefix_scale(&self, row_idx: usize, dim: usize) -> f32 {
        match dim {
            256 => self.inv_norm_256[row_idx],
            512 => self.inv_norm_512[row_idx],
            _ => self.scale_768[row_idx],
        }
    }

    fn average_path_vector(&self, path: &str, dim: usize) -> Option<Vec<f32>> {
        let rows = self.path_to_rows.get(path)?;
        if rows.is_empty() {
            return None;
        }
        let actual_dim = dim.min(self.stride);
        if actual_dim == 0 {
            return None;
        }
        if rows.len() == 1 {
            let offset = rows[0] * self.stride;
            return Some(truncate_and_renormalize(
                &self.matrix[offset..offset + actual_dim],
                actual_dim,
            ));
        }
        let mut acc = vec![0.0f32; actual_dim];
        for &row_idx in rows {
            let offset = row_idx * self.stride;
            let row = &self.matrix[offset..offset + actual_dim];
            for (dst, &src) in acc.iter_mut().zip(row.iter()) {
                *dst += src;
            }
        }
        Some(truncate_and_renormalize(&acc, actual_dim))
    }
}

struct HitSlot {
    vec_meta_idx: Option<usize>,
    kw_hit: Option<FtsHit>,
    kw_is_ocr: bool,
    best_seg_score: f32,
    cosine: Option<f32>,
    z_score: Option<f32>,
    color_bonus: f32,
    kw_bonus: f32,
    has_color_source: bool,
    is_strong: bool,
}

impl HitSlot {
    #[inline]
    fn total_score(&self) -> f32 {
        self.best_seg_score + self.kw_bonus + self.color_bonus
    }
}

#[inline]
fn z_score_value(value: f32, mean: f32, std: f32) -> f32 {
    if !std.is_finite() || std <= 1e-6 {
        0.0
    } else {
        (value - mean) / std
    }
}

/// Classifies a pure vector match into `Some(true)` (strong), `Some(false)` (weak tail),
/// or `None` (irrelevant noise dropped cleanly so "nothing found" is honest).
///
/// Handles both:
/// - High-anisotropy real EmbeddingGemma 2 corpora (e.g. pairwise cosine `mean ≈ 0.66, std ≈ 0.09`),
///   separating genuine hits via standardized z-score while preserving homogeneous small folders.
/// - Isotropic / small / synthetic corpora where cosine sits near `0.0` for unrelated items.
fn classify_vector_relevance(
    cos: f32,
    z: f32,
    mean: f32,
    std: f32,
    max_cos: f32,
    candidate_count: usize,
    is_visual_similar: bool,
) -> Option<bool> {
    if is_visual_similar {
        if candidate_count >= 6 && mean >= 0.55 {
            let drop_floor = (mean + 0.25 * std).max(0.45);
            if cos < drop_floor {
                return None;
            }
            let is_strong = cos >= 0.78 || (cos >= 0.68 && z >= 1.15);
            return Some(is_strong);
        }
        let drop_floor = if candidate_count < 4 { 0.15 } else { 0.32 };
        if cos < drop_floor {
            return None;
        }
        let is_strong = cos >= 0.62
            || (candidate_count < 6 && cos >= 0.45)
            || (candidate_count >= 6 && cos >= 0.42 && z >= 0.90);
        return Some(is_strong);
    }

    if candidate_count >= 6 && mean >= 0.45 {
        // Homogeneous small-folder guard (e.g. 10 enamel brooches all cos 0.65..0.75).
        if std < 0.04 && max_cos >= 0.60 && candidate_count <= 25 {
            let gap = max_cos - cos;
            if gap <= 0.12 {
                return Some(true);
            }
            if gap <= 0.18 {
                return Some(false);
            }
            return None;
        }
        // Standard high-anisotropy EmbeddingGemma 2 corpus.
        if cos < 0.22 {
            return None;
        }
        if z >= 1.35 {
            return Some(true);
        }
        if z >= 0.55 {
            return Some(false);
        }
        return None;
    }

    // High absolute cosine is always strong on isotropic / small corpora.
    if cos >= 0.52 {
        return Some(true);
    }

    if candidate_count < 6 {
        if cos < 0.22 {
            return None;
        }
        return Some(cos >= 0.35);
    }

    // Broad isotropic corpus: allow high-z cross-modal matches down to cos >= 0.22, drop orthogonal noise.
    if cos >= 0.30 && z >= 0.45 {
        return Some(true);
    }
    if cos >= 0.22 && z >= 1.20 {
        return Some(true);
    }
    if cos >= 0.38 || (cos >= 0.20 && z >= 0.0) {
        return Some(false);
    }
    None
}

/// Truncates `vec` to `target_dim` (clamped to `vec.len()`) and L2-renormalizes it.
pub fn truncate_and_renormalize(vec: &[f32], target_dim: usize) -> Vec<f32> {
    let dim = target_dim.min(vec.len());
    if dim == 0 {
        return Vec::new();
    }
    let slice = &vec[..dim];
    let norm_sq: f32 = slice.iter().map(|v| v * v).sum();
    let norm = norm_sq.sqrt();
    if !norm.is_finite() || norm <= 1e-8 {
        return vec![0.0; dim];
    }
    slice.iter().map(|v| v / norm).collect()
}

/// Computes cosine similarity between a pre-normalized `f32` query slice and the first
/// `query.len()` elements of an `f16` row vector (automatically handling MRL sub-dim norm).
#[inline]
pub fn cosine_similarity_f16(query_norm: &[f32], row: &[f16]) -> f32 {
    let dim = query_norm.len().min(row.len());
    if dim == 0 {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut row_norm_sq = 0.0f32;
    for i in 0..dim {
        let rv = row[i].to_f32();
        dot += query_norm[i] * rv;
        row_norm_sq += rv * rv;
    }
    let row_norm = row_norm_sq.sqrt();
    if !row_norm.is_finite() || row_norm <= 1e-8 {
        0.0
    } else {
        (dot / row_norm).clamp(-1.0, 1.0)
    }
}

/// Standardizes a slice of scores into z-scores `(x - mean) / std`.
/// Returns zeros if fewer than 2 items or standard deviation is near zero.
pub fn z_scores(values: &[f32]) -> Vec<f32> {
    if values.len() < 2 {
        return vec![0.0; values.len()];
    }
    let n = values.len() as f32;
    let mean = values.iter().copied().sum::<f32>() / n;
    let var = values
        .iter()
        .map(|&v| {
            let d = v - mean;
            d * d
        })
        .sum::<f32>()
        / n;
    let std = var.sqrt();
    if !std.is_finite() || std <= 1e-6 {
        return vec![0.0; values.len()];
    }
    values.iter().map(|&v| (v - mean) / std).collect()
}

fn matches_filters(
    path: &str,
    modality: FileModality,
    code_only: bool,
    modalities: &[FileModality],
    folders: &[String],
) -> bool {
    if code_only && modality != FileModality::Code {
        return false;
    }
    if !modalities.is_empty() && !modalities.contains(&modality) {
        return false;
    }
    if !folders.is_empty() && !crate::path_is_under_any_folder(path, folders) {
        return false;
    }
    true
}

fn average_and_normalize(vecs: &[Vec<f32>], dim: usize) -> Option<Vec<f32>> {
    if vecs.is_empty() {
        return None;
    }
    let actual_dim = vecs
        .iter()
        .map(|v| v.len())
        .min()
        .unwrap_or(0)
        .min(dim);
    if actual_dim == 0 {
        return None;
    }
    let mut acc = vec![0.0f32; actual_dim];
    for v in vecs {
        for (i, dst) in acc.iter_mut().enumerate() {
            *dst += v[i];
        }
    }
    Some(truncate_and_renormalize(&acc, actual_dim))
}

/// Hybrid semantic (pre-normalized f32 matrix + unrolled dot + z-score + MRL) + CJK FTS5 BM25
/// + Lab color + image-to-image searcher.
pub struct HybridSearcher {
    store: Arc<IndexStore>,
    vectors: RwLock<Option<LoadedVectorIndex>>,
}

impl HybridSearcher {
    pub fn new(store: Arc<IndexStore>) -> Self {
        Self {
            store,
            vectors: RwLock::new(None),
        }
    }

    pub fn store(&self) -> &Arc<IndexStore> {
        &self.store
    }

    fn load_vectors_with_gen(&self, generation: (u64, i64)) -> Result<usize> {
        let (raw_f16, metas, stride) = self.store.load_all_segment_vectors()?;
        let annotations = self.store.load_annotations_cached()?;
        let count = metas.len();

        let mut matrix = vec![0.0f32; raw_f16.len()];
        for (dst, &src) in matrix.iter_mut().zip(raw_f16.iter()) {
            *dst = src.to_f32();
        }
        drop(raw_f16);

        let mut inv_norm_256 = Vec::with_capacity(count);
        let mut inv_norm_512 = Vec::with_capacity(count);
        let mut scale_768 = Vec::with_capacity(count);
        let mut path_to_rows: HashMap<String, Vec<usize>> = HashMap::with_capacity(count);

        for (i, meta) in metas.iter().enumerate() {
            let offset = i * stride;
            let row = &mut matrix[offset..offset + stride];
            let end_256 = 256.min(stride);
            let end_512 = 512.min(stride);

            let mut sum_256 = 0.0f32;
            for &x in &row[..end_256] {
                sum_256 += x * x;
            }
            let mut sum_512 = sum_256;
            for &x in &row[end_256..end_512] {
                sum_512 += x * x;
            }
            let mut sum_768 = sum_512;
            for &x in &row[end_512..stride] {
                sum_768 += x * x;
            }

            let norm_768 = sum_768.sqrt();
            let inv_768 = if norm_768.is_finite() && norm_768 > 1e-8 {
                1.0 / norm_768
            } else {
                0.0
            };
            if inv_768 > 0.0 {
                for x in row.iter_mut() {
                    *x *= inv_768;
                }
                scale_768.push(1.0);
                let n256 = sum_256.sqrt() * inv_768;
                inv_norm_256.push(if n256.is_finite() && n256 > 1e-8 {
                    1.0 / n256
                } else {
                    0.0
                });
                let n512 = sum_512.sqrt() * inv_768;
                inv_norm_512.push(if n512.is_finite() && n512 > 1e-8 {
                    1.0 / n512
                } else {
                    0.0
                });
            } else {
                scale_768.push(0.0);
                inv_norm_256.push(0.0);
                inv_norm_512.push(0.0);
            }

            path_to_rows.entry(meta.path.clone()).or_default().push(i);
        }

        *self.vectors.write() = Some(LoadedVectorIndex {
            generation,
            matrix,
            inv_norm_256,
            inv_norm_512,
            scale_768,
            metas,
            path_to_rows,
            annotations,
            stride,
        });
        tracing::debug!(
            vector_count = count,
            stride,
            "velo-ai loaded pre-normalized f32 vector matrix"
        );
        Ok(count)
    }

    /// Loads all indexed segment vectors into a contiguous pre-normalized `Vec<f32>` matrix.
    pub fn load_vectors(&self) -> Result<usize> {
        let generation = self.store.cache_generation();
        self.load_vectors_with_gen(generation)
    }

    /// Releases the in-memory vector matrix immediately to free RAM.
    pub fn release_vectors(&self) {
        if self.vectors.write().take().is_some() {
            tracing::debug!("velo-ai released vector matrix");
        }
    }

    pub fn vectors_loaded(&self) -> bool {
        self.vectors.read().is_some()
    }

    pub fn vector_count(&self) -> usize {
        self.vectors
            .read()
            .as_ref()
            .map(|v| v.metas.len())
            .unwrap_or(0)
    }

    fn ensure_vectors_loaded(&self) -> Result<()> {
        let current_gen = self.store.cache_generation();
        {
            let guard = self.vectors.read();
            if guard.as_ref().is_some_and(|idx| idx.generation == current_gen) {
                return Ok(());
            }
        }
        let _ = self.load_vectors_with_gen(current_gen)?;
        Ok(())
    }

    /// Executes hybrid search over the local index.
    ///
    /// - If `req.similar_to_path` is set, looks up the stored vector directly (zero re-encoding).
    /// - Else if `query_vec` is `Some`, uses it for semantic/visual cosine similarity with MRL truncation.
    /// - If `req.query` is non-empty and `similar_to_path` is `None`, runs CJK-aware FTS5 BM25 boost.
    /// - If `req.color_hex` is set, filters (or runs pure color browsing) using CIE76 Lab ΔE distance.
    pub fn search(
        &self,
        req: &AiSearchRequest,
        query_vec: Option<&[f32]>,
    ) -> Result<AiSearchResponse> {
        let start = Instant::now();
        let limit = if req.limit == 0 {
            DEFAULT_LIMIT
        } else {
            req.limit.min(MAX_LIMIT)
        };
        let active_dim = normalize_mrl_dim(req.mrl_dim.unwrap_or(768)) as usize;
        let color_hex = req
            .color_hex
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let color_tol = req
            .color_tolerance
            .unwrap_or(DEFAULT_COLOR_TOLERANCE)
            .clamp(1.0, 100.0);
        let target_lab = color_hex.and_then(hex_to_lab);
        let invalid_color = color_hex.is_some() && target_lab.is_none();
        let tag_filter = req
            .tag
            .as_deref()
            .map(|t| t.trim().trim_start_matches('#').trim())
            .filter(|t| !t.is_empty());

        let has_vector_intent = req.similar_to_path.is_some() || query_vec.is_some();
        if has_vector_intent {
            self.ensure_vectors_loaded()?;
        }

        let guard = if has_vector_intent {
            Some(self.vectors.read())
        } else {
            None
        };
        let loaded_index = guard.as_ref().and_then(|g| g.as_ref());

        let annotations_owned: Option<Arc<HashMap<String, FileAnnotation>>> =
            if loaded_index.is_some() {
                None
            } else {
                Some(self.store.load_annotations_cached()?)
            };
        let annotations: &HashMap<String, FileAnnotation> = loaded_index
            .map(|idx| idx.annotations.as_ref())
            .unwrap_or_else(|| annotations_owned.as_ref().unwrap().as_ref());

        let matches_annotation_filters = |path: &str| -> bool {
            if !req.starred_only && tag_filter.is_none() {
                return true;
            }
            let ann = annotations.get(path);
            if req.starred_only && !ann.is_some_and(|a| a.starred) {
                return false;
            }
            if let Some(wanted) = tag_filter
                && !ann.is_some_and(|a| a.tags.iter().any(|t| t.eq_ignore_ascii_case(wanted)))
            {
                return false;
            }
            true
        };

        // Determine effective query vector (image-to-image resolves directly from resident matrix).
        let (effective_vec, vec_source, exclude_path): (
            Option<Vec<f32>>,
            MatchSource,
            Option<&str>,
        ) = if let Some(ref sim_path) = req.similar_to_path {
            let avg = loaded_index
                .and_then(|idx| idx.average_path_vector(sim_path, active_dim))
                .or_else(|| {
                    self.store
                        .get_file_vectors(sim_path)
                        .ok()
                        .and_then(|v| average_and_normalize(&v, active_dim))
                });
            (avg, MatchSource::VisualSimilar, Some(sim_path.as_str()))
        } else if let Some(qv) = query_vec {
            let normed = truncate_and_renormalize(qv, active_dim);
            let src = if req.query_image_base64.is_some() {
                MatchSource::VisualSimilar
            } else {
                MatchSource::Semantic
            };
            (Some(normed), src, None)
        } else {
            (None, MatchSource::Semantic, None)
        };

        let mut used_semantic = false;
        let mut used_keyword = false;
        let mut by_file: HashMap<i64, HitSlot> = HashMap::new();
        let total_vectors: usize;

        // 1. Vector similarity pass (flat pre-normalized f32 matrix + 8-way unrolled dot)
        if let (Some(qv), Some(index)) = (effective_vec.as_deref(), loaded_index) {
            total_vectors = index.metas.len();
            let q_dim = qv.len().min(index.stride);
            let q_slice = &qv[..q_dim];

            let mut candidates: Vec<(usize, f32)> = Vec::new();
            let mut global_stats = RunningStats::default();
            let mut mod_stats_acc = [RunningStats::default(); MODALITY_COUNT];
            let mut seg_count_by_file: HashMap<i64, usize> = HashMap::new();

            if !invalid_color {
                candidates.reserve(index.metas.len().min(1024));
                for (i, meta) in index.metas.iter().enumerate() {
                    if exclude_path == Some(meta.path.as_str()) {
                        continue;
                    }
                    if !matches_filters(
                        &meta.path,
                        meta.modality,
                        req.code_only,
                        &req.modalities,
                        &req.folders,
                    ) || !matches_annotation_filters(&meta.path)
                    {
                        continue;
                    }
                    if let Some(lab) = target_lab
                        && !matches_color_lab(&meta.dominant_colors, lab, color_tol)
                    {
                        continue;
                    }
                    let offset = i * index.stride;
                    let row = &index.matrix[offset..offset + q_dim];
                    let scale = index.prefix_scale(i, active_dim);
                    let cos = if scale == 0.0 {
                        0.0
                    } else {
                        (dot_f32_unrolled(q_slice, row) * scale).clamp(-1.0, 1.0)
                    };
                    global_stats.push(cos);
                    mod_stats_acc[modality_idx(meta.modality)].push(cos);
                    *seg_count_by_file.entry(meta.file_id).or_insert(0) += 1;
                    candidates.push((i, cos));
                }
            }

            if !candidates.is_empty() {
                used_semantic = true;
                let (global_mean, global_std, global_max) = global_stats.finalize();
                let is_visual_similar = vec_source == MatchSource::VisualSimilar;
                let candidate_count = candidates.len();

                let mut mod_stats: [Option<(f32, f32, f32, usize)>; MODALITY_COUNT] =
                    [None; MODALITY_COUNT];
                for (m_i, acc) in mod_stats_acc.iter().enumerate() {
                    if acc.count >= 6 {
                        let (mean_m, std_m, max_m) = acc.finalize();
                        mod_stats[m_i] = Some((mean_m, std_m, max_m, acc.count));
                    }
                }

                for &(idx, cos) in &candidates {
                    let meta = &index.metas[idx];
                    let (z_eff, eff_mean, eff_std, eff_max, eff_count) = if !is_visual_similar {
                        if let Some((mean_m, std_m, max_m, count_m)) =
                            mod_stats[modality_idx(meta.modality)]
                        {
                            (
                                z_score_value(cos, mean_m, std_m),
                                mean_m,
                                std_m,
                                max_m,
                                count_m,
                            )
                        } else {
                            (
                                z_score_value(cos, global_mean, global_std),
                                global_mean,
                                global_std,
                                global_max,
                                candidate_count,
                            )
                        }
                    } else {
                        (
                            z_score_value(cos, global_mean, global_std),
                            global_mean,
                            global_std,
                            global_max,
                            candidate_count,
                        )
                    };

                    // Mild extreme-value penalty for multi-segment files (e.g. 11-segment video)
                    // so noisy frames do not beat single-segment photos solely by max-of-K.
                    let seg_k = seg_count_by_file.get(&meta.file_id).copied().unwrap_or(1);
                    let max_k_penalty = if seg_k > 1 {
                        0.16 * (seg_k as f32).ln()
                    } else {
                        0.0
                    };
                    let z_adj = z_eff - max_k_penalty;
                    let Some(seg_strong) = classify_vector_relevance(
                        cos,
                        z_adj,
                        eff_mean,
                        eff_std,
                        eff_max,
                        eff_count,
                        is_visual_similar,
                    ) else {
                        continue;
                    };
                    let cos_adj = cos - max_k_penalty * eff_std;
                    let seg_score = 0.55 * cos_adj + 0.45 * (z_adj / 3.0).clamp(-1.0, 1.5);

                    match by_file.get_mut(&meta.file_id) {
                        Some(existing) => {
                            existing.has_color_source |= color_hex.is_some();
                            existing.is_strong |= seg_strong;
                            if seg_score > existing.best_seg_score {
                                existing.vec_meta_idx = Some(idx);
                                existing.best_seg_score = seg_score;
                                existing.cosine = Some(cos);
                                existing.z_score = Some(z_adj);
                            }
                        }
                        None => {
                            let color_bonus = target_lab
                                .and_then(|lab| {
                                    min_delta_e_lab(&meta.dominant_colors, lab, color_tol)
                                })
                                .map(|de| 0.25 * (1.0 - (de / color_tol)).clamp(0.0, 1.0))
                                .unwrap_or(0.0);
                            by_file.insert(
                                meta.file_id,
                                HitSlot {
                                    vec_meta_idx: Some(idx),
                                    kw_hit: None,
                                    kw_is_ocr: false,
                                    best_seg_score: seg_score,
                                    cosine: Some(cos),
                                    z_score: Some(z_adj),
                                    color_bonus,
                                    kw_bonus: 0.0,
                                    has_color_source: color_hex.is_some(),
                                    is_strong: seg_strong,
                                },
                            );
                        }
                    }
                }
            }
        } else {
            total_vectors = loaded_index
                .map(|idx| idx.metas.len())
                .unwrap_or_else(|| self.vector_count());
        }

        // 2. CJK-aware FTS5 BM25 keyword pass
        let trimmed_q = req.query.trim();
        let matched_terms = if trimmed_q.is_empty() || req.similar_to_path.is_some() {
            Vec::new()
        } else {
            extract_query_terms(trimmed_q)
        };
        if !trimmed_q.is_empty()
            && req.similar_to_path.is_none()
            && !invalid_color
            && let Some(fts_query) = build_fts_query(trimmed_q)
        {
            let kw_hits = self.store.fts_search(&fts_query, limit * 6)?;
            let max_neg_bm25 = kw_hits
                .iter()
                .map(|h| (-h.bm25_score).max(0.0) as f32)
                .fold(0.0f32, f32::max)
                .max(1e-6);

            for kh in kw_hits {
                if exclude_path == Some(kh.path.as_str()) {
                    continue;
                }
                if !matches_filters(
                    &kh.path,
                    kh.modality,
                    req.code_only,
                    &req.modalities,
                    &req.folders,
                ) || !matches_annotation_filters(&kh.path)
                {
                    continue;
                }
                let color_de = target_lab
                    .and_then(|lab| min_delta_e_lab(&kh.dominant_colors, lab, color_tol));
                if color_hex.is_some() && color_de.is_none() {
                    continue;
                }
                used_keyword = true;
                let norm_kw = ((-kh.bm25_score).max(0.0) as f32) / max_neg_bm25;
                let kw_boost = 0.25 + 0.35 * norm_kw;
                let is_ocr_hit = kh.ocr_text.as_deref().is_some_and(|ocr| {
                    let ocr_low = ocr.to_lowercase();
                    matched_terms.iter().any(|t| ocr_low.contains(t))
                });
                let color_bonus = color_de
                    .map(|de| 0.25 * (1.0 - (de / color_tol)).clamp(0.0, 1.0))
                    .unwrap_or(0.0);

                match by_file.get_mut(&kh.file_id) {
                    Some(existing) => {
                        existing.kw_is_ocr |= is_ocr_hit;
                        existing.has_color_source |= color_hex.is_some();
                        existing.is_strong = true;
                        if kw_boost > existing.kw_bonus {
                            existing.kw_bonus = kw_boost;
                        }
                        if existing.kw_hit.is_none() {
                            existing.kw_hit = Some(kh);
                        }
                    }
                    None => {
                        by_file.insert(
                            kh.file_id,
                            HitSlot {
                                vec_meta_idx: None,
                                kw_hit: Some(kh),
                                kw_is_ocr: is_ocr_hit,
                                best_seg_score: 0.0,
                                cosine: None,
                                z_score: None,
                                color_bonus,
                                kw_bonus: kw_boost,
                                has_color_source: color_hex.is_some(),
                                is_strong: true,
                            },
                        );
                    }
                }
            }
        }

        // 3. Pure color-only / tag-only / starred-only browsing pass
        let mut ranked_entries: Vec<(i64, f32, bool)> = Vec::new();
        let mut browse_hits: Vec<AiSearchHit> = Vec::new();

        if !used_semantic
            && !used_keyword
            && trimmed_q.is_empty()
            && effective_vec.is_none()
            && !invalid_color
            && (color_hex.is_some() || tag_filter.is_some() || req.starred_only)
        {
            for f in self.store.list_indexed_files()? {
                if !matches_filters(
                    &f.path,
                    f.modality,
                    req.code_only,
                    &req.modalities,
                    &req.folders,
                ) || !matches_annotation_filters(&f.path)
                {
                    continue;
                }
                let color_de = target_lab
                    .and_then(|lab| min_delta_e_lab(&f.dominant_colors, lab, color_tol));
                if color_hex.is_some() && color_de.is_none() {
                    continue;
                }
                let sim = color_de
                    .map(|de| (1.0 - (de / color_tol)).clamp(0.0, 1.0))
                    .unwrap_or(1.0);
                let ann = annotations.get(&f.path);
                let sources = if color_hex.is_some() {
                    vec![MatchSource::Color]
                } else {
                    Vec::new()
                };
                browse_hits.push(AiSearchHit {
                    path: f.path,
                    filename: f.filename,
                    modality: f.modality,
                    score: sim,
                    z_score: None,
                    cosine: None,
                    match_sources: sources,
                    excerpt: None,
                    loc: None,
                    loc_end: None,
                    dominant_colors: f.dominant_colors,
                    modified_ts: f.mtime,
                    size_bytes: f.size,
                    width: f.width,
                    height: f.height,
                    tags: ann.map(|a| a.tags.clone()).unwrap_or_default(),
                    note: ann.and_then(|a| a.note.clone()),
                    starred: ann.is_some_and(|a| a.starred),
                });
            }
            if browse_hits.len() > limit {
                browse_hits.select_nth_unstable_by(limit, |a, b| b.score.total_cmp(&a.score));
                browse_hits.truncate(limit);
            }
            browse_hits.sort_by(|a, b| b.score.total_cmp(&a.score));
            let strong_count = browse_hits.len();
            let search_ms = start.elapsed().as_millis() as u64;
            return Ok(AiSearchResponse {
                hits: browse_hits,
                strong_count,
                matched_terms,
                elapsed_ms: search_ms,
                embed_ms: 0,
                search_ms,
                used_semantic,
                used_keyword,
                total_vectors,
            });
        }

        // Partial top-K selection BEFORE materializing/cloning hit strings & palettes!
        ranked_entries.reserve(by_file.len());
        for (&file_id, slot) in &by_file {
            ranked_entries.push((file_id, slot.total_score(), slot.is_strong));
        }

        let cmp_entry = |a: &(i64, f32, bool), b: &(i64, f32, bool)| {
            b.2.cmp(&a.2).then_with(|| b.1.total_cmp(&a.1))
        };
        if ranked_entries.len() > limit {
            ranked_entries.select_nth_unstable_by(limit, cmp_entry);
            ranked_entries.truncate(limit);
        }
        ranked_entries.sort_by(cmp_entry);

        let strong_count = ranked_entries.iter().filter(|e| e.2).count();
        let mut hits = Vec::with_capacity(ranked_entries.len());

        for (file_id, score, _) in ranked_entries {
            let Some(slot) = by_file.remove(&file_id) else {
                continue;
            };
            let mut sources = Vec::with_capacity(4);
            if let (Some(meta_idx), Some(index)) = (slot.vec_meta_idx, loaded_index) {
                let meta = &index.metas[meta_idx];
                sources.push(vec_source);
                if let Some(ref kh) = slot.kw_hit {
                    sources.push(MatchSource::Keyword);
                    if slot.kw_is_ocr {
                        sources.push(MatchSource::Ocr);
                    }
                    let _ = kh;
                }
                if slot.has_color_source {
                    sources.push(MatchSource::Color);
                }
                let excerpt = meta.excerpt.clone().or_else(|| {
                    slot.kw_hit
                        .and_then(|kh| kh.excerpt.or(kh.ocr_text))
                });
                let ann = annotations.get(&meta.path);
                hits.push(AiSearchHit {
                    path: meta.path.clone(),
                    filename: meta.filename.clone(),
                    modality: meta.modality,
                    score,
                    z_score: slot.z_score,
                    cosine: slot.cosine,
                    match_sources: sources,
                    excerpt,
                    loc: meta.loc,
                    loc_end: meta.loc_end,
                    dominant_colors: meta.dominant_colors.clone(),
                    modified_ts: meta.modified_ts,
                    size_bytes: meta.size_bytes,
                    width: meta.width,
                    height: meta.height,
                    tags: ann.map(|a| a.tags.clone()).unwrap_or_default(),
                    note: ann.and_then(|a| a.note.clone()),
                    starred: ann.is_some_and(|a| a.starred),
                });
            } else if let Some(kh) = slot.kw_hit {
                sources.push(MatchSource::Keyword);
                if slot.kw_is_ocr {
                    sources.push(MatchSource::Ocr);
                }
                if slot.has_color_source {
                    sources.push(MatchSource::Color);
                }
                let ann = annotations.get(&kh.path);
                hits.push(AiSearchHit {
                    path: kh.path,
                    filename: kh.filename,
                    modality: kh.modality,
                    score,
                    z_score: slot.z_score,
                    cosine: slot.cosine,
                    match_sources: sources,
                    excerpt: kh.excerpt.or(kh.ocr_text),
                    loc: kh.loc,
                    loc_end: kh.loc_end,
                    dominant_colors: kh.dominant_colors,
                    modified_ts: kh.modified_ts,
                    size_bytes: kh.size_bytes,
                    width: kh.width,
                    height: kh.height,
                    tags: ann.map(|a| a.tags.clone()).unwrap_or_default(),
                    note: ann.and_then(|a| a.note.clone()),
                    starred: ann.is_some_and(|a| a.starred),
                });
            }
        }

        let search_ms = start.elapsed().as_millis() as u64;
        Ok(AiSearchResponse {
            hits,
            strong_count,
            matched_terms,
            elapsed_ms: search_ms,
            embed_ms: 0,
            search_ms,
            used_semantic,
            used_keyword,
            total_vectors,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EMBEDDING_DIM;
    use crate::color::hex_to_lab;
    use crate::store::{FileUpsert, SegmentInput};

    fn unit_vec(hot_indices: &[usize]) -> Vec<f32> {
        let mut v = vec![0.0f32; EMBEDDING_DIM];
        for &i in hot_indices {
            v[i] = 1.0;
        }
        truncate_and_renormalize(&v, EMBEDDING_DIM)
    }

    fn swatch(hex: &str) -> DominantColor {
        let (l, a, b) = hex_to_lab(hex).unwrap();
        DominantColor {
            hex: hex.to_string(),
            l,
            a,
            b,
            ratio: 1.0,
        }
    }

    #[test]
    fn hybrid_semantic_mrl_zscore_and_dedup() {
        let store = Arc::new(IndexStore::open_in_memory().unwrap());

        // Doc A matches dim 0 (inside 256d MRL prefix) and has two segments (best should win)
        store
            .upsert_file_with_segments(
                &FileUpsert {
                    path: "/docs/a.pdf".to_string(),
                    filename: "a.pdf".to_string(),
                    folder_root: "/docs".to_string(),
                    modality: FileModality::Pdf,
                    mtime: 10,
                    size: 100,
                    content_hash: None,
                    dominant_colors: vec![],
                    width: None,
                    height: None,
                },
                &[
                    SegmentInput {
                        segment_kind: "page".to_string(),
                        modality: FileModality::Pdf,
                        loc: Some(1.0),
                        loc_end: Some(1.0),
                        excerpt: Some("封面目录".to_string()),
                        body_text: None,
                        ocr_text: None,
                        vec: Some(unit_vec(&[600])), // outside 256d prefix
                    },
                    SegmentInput {
                        segment_kind: "page".to_string(),
                        modality: FileModality::Pdf,
                        loc: Some(4.0),
                        loc_end: Some(4.0),
                        excerpt: Some("珐琅耳钉报价表 EN-204".to_string()),
                        body_text: None,
                        ocr_text: Some("EN-204".to_string()),
                        vec: Some(unit_vec(&[0])), // exact match at dim 0
                    },
                ],
            )
            .unwrap();

        // Doc B matches dim 500 only (so matches at 768d, NOT at 256d MRL!)
        store
            .upsert_file_with_segments(
                &FileUpsert {
                    path: "/docs/b.pdf".to_string(),
                    filename: "b.pdf".to_string(),
                    folder_root: "/docs".to_string(),
                    modality: FileModality::Pdf,
                    mtime: 10,
                    size: 100,
                    content_hash: None,
                    dominant_colors: vec![],
                    width: None,
                    height: None,
                },
                &[SegmentInput {
                    segment_kind: "page".to_string(),
                    modality: FileModality::Pdf,
                    loc: Some(2.0),
                    loc_end: Some(2.0),
                    excerpt: Some("其他文档".to_string()),
                    body_text: None,
                    ocr_text: None,
                    vec: Some(unit_vec(&[500])),
                }],
            )
            .unwrap();

        let searcher = HybridSearcher::new(store);
        assert!(!searcher.vectors_loaded());

        // Query at dim 500 with MRL=256 vs MRL=768
        let qv = unit_vec(&[0, 500]);
        let res_768 = searcher
            .search(
                &AiSearchRequest {
                    query: "EN-204".to_string(),
                    mrl_dim: Some(768),
                    limit: 10,
                    ..Default::default()
                },
                Some(&qv),
            )
            .unwrap();
        assert!(searcher.vectors_loaded());
        assert!(res_768.used_semantic && res_768.used_keyword);
        assert_eq!(res_768.hits.len(), 2);
        assert_eq!(res_768.hits[0].path, "/docs/a.pdf");
        assert_eq!(res_768.hits[0].loc, Some(4.0));
        assert!(res_768.hits[0].match_sources.contains(&MatchSource::Semantic));
        assert!(res_768.hits[0].match_sources.contains(&MatchSource::Keyword));
        assert!(res_768.hits[0].match_sources.contains(&MatchSource::Ocr));
        assert!(res_768.hits[0].z_score.is_some());

        let res_256 = searcher
            .search(
                &AiSearchRequest {
                    mrl_dim: Some(256),
                    limit: 10,
                    ..Default::default()
                },
                Some(&unit_vec(&[500])),
            )
            .unwrap();
        // With MRL=256, dim 500 is truncated away so cosines are 0.0 and relevance gating drops noise cleanly.
        assert!(res_256.hits.is_empty());
        assert_eq!(res_256.strong_count, 0);

        searcher.release_vectors();
        assert!(!searcher.vectors_loaded());
    }

    #[test]
    fn image_to_image_and_color_only_search() {
        let store = Arc::new(IndexStore::open_in_memory().unwrap());

        let items = [
            ("/img/blue1.png", vec![10, 11], "#1A7F8E"),
            ("/img/blue2.png", vec![10, 12], "#1D8291"),
            ("/img/red1.png", vec![50, 51], "#C4372B"),
        ];

        for (p, dims, hex) in items {
            store
                .upsert_file_with_segments(
                    &FileUpsert {
                        path: p.to_string(),
                        filename: p.rsplit('/').next().unwrap().to_string(),
                        folder_root: "/img".to_string(),
                        modality: FileModality::Image,
                        mtime: 10,
                        size: 500,
                        content_hash: None,
                        dominant_colors: vec![swatch(hex)],
                        width: Some(500),
                        height: Some(500),
                    },
                    &[SegmentInput {
                        segment_kind: "image".to_string(),
                        modality: FileModality::Image,
                        loc: None,
                        loc_end: None,
                        excerpt: None,
                        body_text: None,
                        ocr_text: None,
                        vec: Some(unit_vec(&dims)),
                    }],
                )
                .unwrap();
        }

        let searcher = HybridSearcher::new(store);

        // similar_to_path uses stored vector directly and excludes self
        let sim = searcher
            .search(
                &AiSearchRequest {
                    similar_to_path: Some("/img/blue1.png".to_string()),
                    limit: 5,
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        // similar_to_path uses stored vector directly, excludes self, and drops orthogonal noise (red1 cos=0).
        assert_eq!(sim.hits.len(), 1);
        assert_eq!(sim.strong_count, 1);
        assert_eq!(sim.hits[0].path, "/img/blue2.png");
        assert!(sim.hits[0].match_sources.contains(&MatchSource::VisualSimilar));
        assert!(sim.hits.iter().all(|h| h.path != "/img/blue1.png"));

        // Pure color-only search for cinnabar red
        let color_res = searcher
            .search(
                &AiSearchRequest {
                    color_hex: Some("#C4372B".to_string()),
                    color_tolerance: Some(15.0),
                    limit: 5,
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        assert!(!color_res.used_semantic && !color_res.used_keyword);
        assert_eq!(color_res.hits.len(), 1);
        assert_eq!(color_res.hits[0].path, "/img/red1.png");
        assert!(color_res.hits[0].match_sources.contains(&MatchSource::Color));
    }

    #[test]
    fn relevance_gating_drops_unrelated_noise_and_sets_strong_count() {
        let store = Arc::new(IndexStore::open_in_memory().unwrap());
        // 8 indexed files: 2 strongly aligned with dim 0, 6 orthogonal noise on dims 10..60.
        for i in 0..8usize {
            let dims = match i {
                0 => vec![0, 1],       // high cos ~0.71 with query [0]
                1 => vec![0, 2, 3],    // moderate-high cos ~0.58 with query [0]
                _ => vec![10 + i * 5], // orthogonal cos = 0.0
            };
            store
                .upsert_file_with_segments(
                    &FileUpsert {
                        path: format!("/enamel/item_{i}.webp"),
                        filename: format!("item_{i}.webp"),
                        folder_root: "/enamel".to_string(),
                        modality: FileModality::Image,
                        mtime: 100 + i as i64,
                        size: 1000,
                        content_hash: None,
                        dominant_colors: vec![],
                        width: Some(500),
                        height: Some(500),
                    },
                    &[SegmentInput {
                        segment_kind: "image".to_string(),
                        modality: FileModality::Image,
                        loc: None,
                        loc_end: None,
                        excerpt: None,
                        body_text: None,
                        ocr_text: None,
                        vec: Some(unit_vec(&dims)),
                    }],
                )
                .unwrap();
        }

        let searcher = HybridSearcher::new(store);
        // Query aligned with dim 0 should keep the 2 relevant items and drop the 6 orthogonal ones.
        let hit_res = searcher
            .search(
                &AiSearchRequest {
                    query: "蝴蝶胸针".to_string(),
                    limit: 20,
                    ..Default::default()
                },
                Some(&unit_vec(&[0])),
            )
            .unwrap();
        assert_eq!(hit_res.hits.len(), 2);
        assert_eq!(hit_res.strong_count, 2);
        assert_eq!(hit_res.hits[0].path, "/enamel/item_0.webp");
        assert!(!hit_res.matched_terms.is_empty());

        // Query completely orthogonal to everything (dim 700) returns honest empty results!
        let miss_res = searcher
            .search(
                &AiSearchRequest {
                    query: "机械键盘".to_string(),
                    limit: 20,
                    ..Default::default()
                },
                Some(&unit_vec(&[700])),
            )
            .unwrap();
        assert!(miss_res.hits.is_empty());
        assert_eq!(miss_res.strong_count, 0);
    }

    #[test]
    fn annotations_tags_notes_and_star_filter_work_immediately() {
        let store = Arc::new(IndexStore::open_in_memory().unwrap());
        for (p, name) in [
            ("/enamel/IMG_0001.webp", "IMG_0001.webp"),
            ("/enamel/IMG_0002.webp", "IMG_0002.webp"),
        ] {
            store
                .upsert_file_with_segments(
                    &FileUpsert {
                        path: p.to_string(),
                        filename: name.to_string(),
                        folder_root: "/enamel".to_string(),
                        modality: FileModality::Image,
                        mtime: 100,
                        size: 500,
                        content_hash: None,
                        dominant_colors: vec![],
                        width: Some(400),
                        height: Some(400),
                    },
                    &[SegmentInput {
                        segment_kind: "image".to_string(),
                        modality: FileModality::Image,
                        loc: None,
                        loc_end: None,
                        excerpt: None,
                        body_text: None,
                        ocr_text: None,
                        vec: Some(unit_vec(&[1])),
                    }],
                )
                .unwrap();
        }

        // Annotate IMG_0001 with craft term & SKU note (filename has neither!)
        let ann = store
            .set_file_annotation(
                "/enamel/IMG_0001.webp",
                vec!["#掐丝珐琅".to_string(), "爆款".to_string()],
                Some("款号 SKU-A102 景泰蓝烧蓝工艺".to_string()),
                true,
            )
            .unwrap();
        assert_eq!(ann.tags, vec!["掐丝珐琅", "爆款"]);
        assert!(ann.starred);

        // Batch tag both items
        let changed = store
            .batch_add_tag(
                &[
                    "/enamel/IMG_0001.webp".to_string(),
                    "/enamel/IMG_0002.webp".to_string(),
                ],
                "2026新品",
            )
            .unwrap();
        assert_eq!(changed, 2);

        let searcher = HybridSearcher::new(Arc::clone(&store));
        // Search by craft term stored ONLY in tag/note (zero vector passed!) -> exact FTS5 hit!
        let fts_res = searcher
            .search(
                &AiSearchRequest {
                    query: "掐丝珐琅".to_string(),
                    limit: 10,
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        assert_eq!(fts_res.hits.len(), 1);
        assert_eq!(fts_res.hits[0].path, "/enamel/IMG_0001.webp");
        assert!(fts_res.hits[0].starred);
        assert!(fts_res.hits[0].tags.contains(&"掐丝珐琅".to_string()));
        assert_eq!(
            fts_res.hits[0].note.as_deref(),
            Some("款号 SKU-A102 景泰蓝烧蓝工艺")
        );

        // Browse with starred_only & tag filters
        let starred_browse = crate::analytics::browse_assets(
            &store,
            &crate::types::AiBrowseRequest {
                starred_only: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(starred_browse.total, 1);
        assert_eq!(starred_browse.hits[0].path, "/enamel/IMG_0001.webp");

        let insights = crate::analytics::library_insights(&store).unwrap();
        assert_eq!(insights.starred_count, 1);
        assert!(insights.top_tags.iter().any(|t| t.tag == "2026新品" && t.count == 2));
    }

    #[test]
    fn homogeneous_enamel_folder_keeps_high_cosine_matches_strong() {
        let store = Arc::new(IndexStore::open_in_memory().unwrap());
        // 10 very similar enamel photos (all cos ~ 0.65..0.75 with query [0], so bottom half have negative z-scores).
        for i in 0..10usize {
            let mut v = vec![0.0f32; EMBEDDING_DIM];
            v[0] = 0.65 + (i as f32) * 0.01;
            v[1 + i] = (1.0 - v[0] * v[0]).sqrt();
            store
                .upsert_file_with_segments(
                    &FileUpsert {
                        path: format!("/enamel/brooch_{i}.webp"),
                        filename: format!("brooch_{i}.webp"),
                        folder_root: "/enamel".to_string(),
                        modality: FileModality::Image,
                        mtime: 100 + i as i64,
                        size: 500,
                        content_hash: None,
                        dominant_colors: vec![],
                        width: Some(500),
                        height: Some(500),
                    },
                    &[SegmentInput {
                        segment_kind: "image".to_string(),
                        modality: FileModality::Image,
                        loc: None,
                        loc_end: None,
                        excerpt: None,
                        body_text: None,
                        ocr_text: None,
                        vec: Some(v),
                    }],
                )
                .unwrap();
        }

        let searcher = HybridSearcher::new(store);
        let res = searcher
            .search(
                &AiSearchRequest {
                    query: "珐琅胸针".to_string(),
                    limit: 20,
                    ..Default::default()
                },
                Some(&unit_vec(&[0])),
            )
            .unwrap();
        assert_eq!(res.hits.len(), 10);
        assert_eq!(res.strong_count, 10);
    }

    #[test]
    fn cross_modal_moderate_cosine_with_high_zscore_stays_strong() {
        let store = Arc::new(IndexStore::open_in_memory().unwrap());
        // 1 genuine cross-modal match (cos = 0.28) among 9 unrelated items (cos = 0.0) -> z ~ +2.84.
        for i in 0..10usize {
            let mut v = vec![0.0f32; EMBEDDING_DIM];
            if i == 0 {
                v[0] = 0.28;
                v[1] = (1.0 - 0.28f32 * 0.28f32).sqrt();
            } else {
                v[20 + i] = 1.0;
            }
            store
                .upsert_file_with_segments(
                    &FileUpsert {
                        path: format!("/enamel/photo_{i}.webp"),
                        filename: format!("photo_{i}.webp"),
                        folder_root: "/enamel".to_string(),
                        modality: FileModality::Image,
                        mtime: 100 + i as i64,
                        size: 500,
                        content_hash: None,
                        dominant_colors: vec![],
                        width: Some(500),
                        height: Some(500),
                    },
                    &[SegmentInput {
                        segment_kind: "image".to_string(),
                        modality: FileModality::Image,
                        loc: None,
                        loc_end: None,
                        excerpt: None,
                        body_text: None,
                        ocr_text: None,
                        vec: Some(v),
                    }],
                )
                .unwrap();
        }

        let searcher = HybridSearcher::new(store);
        let res = searcher
            .search(
                &AiSearchRequest {
                    query: "绿度母吊坠".to_string(),
                    limit: 10,
                    ..Default::default()
                },
                Some(&unit_vec(&[0])),
            )
            .unwrap();
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.strong_count, 1);
        assert_eq!(res.hits[0].path, "/enamel/photo_0.webp");
    }

    #[test]
    fn anisotropic_embeddinggemma_corpus_separates_strong_weak_and_drops_noise() {
        let store = Arc::new(IndexStore::open_in_memory().unwrap());

        let mut cosines = Vec::with_capacity(40);
        // 3 true hits: 0.76, 0.78, 0.80
        cosines.extend_from_slice(&[0.76, 0.78, 0.80]);
        // 7 mild hits: 0.69..0.72
        cosines.extend_from_slice(&[0.69, 0.695, 0.70, 0.705, 0.71, 0.715, 0.72]);
        // 30 background items: 0.61..0.67
        for i in 0..30 {
            cosines.push(0.61 + (i as f32) * (0.06 / 29.0));
        }

        for (i, &c) in cosines.iter().enumerate() {
            let mut v = vec![0.0f32; EMBEDDING_DIM];
            v[0] = c;
            v[1 + i] = (1.0 - c * c).sqrt();
            store
                .upsert_file_with_segments(
                    &FileUpsert {
                        path: format!("/lib/item_{i:02}.jpg"),
                        filename: format!("item_{i:02}.jpg"),
                        folder_root: "/lib".to_string(),
                        modality: FileModality::Image,
                        mtime: 100 + i as i64,
                        size: 500,
                        content_hash: None,
                        dominant_colors: vec![],
                        width: Some(500),
                        height: Some(500),
                    },
                    &[SegmentInput {
                        segment_kind: "image".to_string(),
                        modality: FileModality::Image,
                        loc: None,
                        loc_end: None,
                        excerpt: None,
                        body_text: None,
                        ocr_text: None,
                        vec: Some(v),
                    }],
                )
                .unwrap();
        }

        let searcher = HybridSearcher::new(store);
        let res = searcher
            .search(
                &AiSearchRequest {
                    query: "戒指".to_string(),
                    limit: 60,
                    ..Default::default()
                },
                Some(&unit_vec(&[0])),
            )
            .unwrap();

        // Expect 3 strong hits, 7 weak folded hits, and all 30 background items cleanly dropped.
        assert_eq!(res.strong_count, 3, "hits: {:?}", res.hits.iter().map(|h| (&h.filename, h.cosine, h.z_score)).collect::<Vec<_>>());
        assert_eq!(res.hits.len(), 10, "expected 3 strong + 7 weak, got {}", res.hits.len());
        assert_eq!(res.hits[0].filename, "item_02.jpg");
        assert_eq!(res.hits[1].filename, "item_01.jpg");
        assert_eq!(res.hits[2].filename, "item_00.jpg");
    }

    #[test]
    fn multisegment_video_max_of_k_and_per_modality_baseline_calibration() {
        let store = Arc::new(IndexStore::open_in_memory().unwrap());

        // 10 single-segment images: 1 target red ring photo at cos=0.71, 9 other images around cos=0.60..0.64.
        for i in 0..10usize {
            let cos = if i == 0 {
                0.71
            } else {
                0.60 + (i as f32) * 0.004
            };
            let mut v = vec![0.0f32; EMBEDDING_DIM];
            v[0] = cos;
            v[1 + i] = (1.0 - cos * cos).sqrt();
            store
                .upsert_file_with_segments(
                    &FileUpsert {
                        path: format!("/lib/img_{i}.jpg"),
                        filename: format!("img_{i}.jpg"),
                        folder_root: "/lib".to_string(),
                        modality: FileModality::Image,
                        mtime: 100 + i as i64,
                        size: 500,
                        content_hash: None,
                        dominant_colors: vec![],
                        width: Some(500),
                        height: Some(500),
                    },
                    &[SegmentInput {
                        segment_kind: "image".to_string(),
                        modality: FileModality::Image,
                        loc: None,
                        loc_end: None,
                        excerpt: None,
                        body_text: None,
                        ocr_text: None,
                        vec: Some(v),
                    }],
                )
                .unwrap();
        }

        // 1 multi-segment video with 10 segments whose baseline is systematically higher (0.69..0.725).
        // Because of per-modality baseline calibration + max-of-K correction, the target photo MUST outrank the video!
        let video_segs: Vec<SegmentInput> = (0..10usize)
            .map(|k| {
                let cos = if k == 9 {
                    0.725
                } else {
                    0.69 + (k as f32) * 0.003
                };
                let mut v = vec![0.0f32; EMBEDDING_DIM];
                v[0] = cos;
                v[50 + k] = (1.0 - cos * cos).sqrt();
                SegmentInput {
                    segment_kind: "video_keyframe".to_string(),
                    modality: FileModality::Video,
                    loc: Some((k * 10) as f64),
                    loc_end: Some(((k + 1) * 10) as f64),
                    excerpt: Some("订货流程视频".to_string()),
                    body_text: None,
                    ocr_text: None,
                    vec: Some(v),
                }
            })
            .collect();
        store
            .upsert_file_with_segments(
                &FileUpsert {
                    path: "/lib/订货流程.mp4".to_string(),
                    filename: "订货流程.mp4".to_string(),
                    folder_root: "/lib".to_string(),
                    modality: FileModality::Video,
                    mtime: 200,
                    size: 50000,
                    content_hash: None,
                    dominant_colors: vec![],
                    width: Some(1280),
                    height: Some(720),
                },
                &video_segs,
            )
            .unwrap();

        let searcher = HybridSearcher::new(store);
        let res = searcher
            .search(
                &AiSearchRequest {
                    query: "红釉戒指".to_string(),
                    limit: 20,
                    ..Default::default()
                },
                Some(&unit_vec(&[0])),
            )
            .unwrap();

        assert!(!res.hits.is_empty());
        assert_eq!(
            res.hits[0].filename, "img_0.jpg",
            "expected actual ring photo to outrank multi-segment video, got: {:?}",
            res.hits.iter().map(|h| (&h.filename, h.cosine, h.z_score, h.score)).collect::<Vec<_>>()
        );
    }
}
