use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use anyhow::Result;
use half::f16;
use parking_lot::RwLock;

use crate::cjk::{build_fts_query, extract_query_terms};
use crate::color::matches_color_filter;
use crate::store::{IndexStore, SegmentMeta};
use crate::types::{
    AiSearchHit, AiSearchRequest, AiSearchResponse, DominantColor, FileModality, MatchSource,
    normalize_mrl_dim,
};

const DEFAULT_COLOR_TOLERANCE: f32 = 28.0;
const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 500;

struct LoadedVectorIndex {
    matrix: Vec<f16>,
    metas: Vec<SegmentMeta>,
    stride: usize,
}

#[derive(Clone)]
struct FileHitBuilder {
    path: String,
    filename: String,
    modality: FileModality,
    score: f32,
    z_score: Option<f32>,
    cosine: Option<f32>,
    match_sources: Vec<MatchSource>,
    excerpt: Option<String>,
    loc: Option<f64>,
    loc_end: Option<f64>,
    dominant_colors: Vec<DominantColor>,
    modified_ts: i64,
    size_bytes: u64,
    width: Option<u32>,
    height: Option<u32>,
    best_seg_score: f32,
    color_bonus: f32,
    kw_bonus: f32,
}

impl FileHitBuilder {
    fn add_source(&mut self, src: MatchSource) {
        if !self.match_sources.contains(&src) {
            self.match_sources.push(src);
        }
    }

    fn finish(mut self) -> AiSearchHit {
        self.score = self.best_seg_score + self.kw_bonus + self.color_bonus;
        AiSearchHit {
            path: self.path,
            filename: self.filename,
            modality: self.modality,
            score: self.score,
            z_score: self.z_score,
            cosine: self.cosine,
            match_sources: self.match_sources,
            excerpt: self.excerpt,
            loc: self.loc,
            loc_end: self.loc_end,
            dominant_colors: self.dominant_colors,
            modified_ts: self.modified_ts,
            size_bytes: self.size_bytes,
            width: self.width,
            height: self.height,
        }
    }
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
    if !folders.is_empty() {
        let in_any = folders.iter().any(|root| {
            let nr = root.trim_end_matches('/');
            if nr.is_empty() {
                return false;
            }
            path == nr
                || (path.starts_with(nr) && path.as_bytes().get(nr.len()) == Some(&b'/'))
        });
        if !in_any {
            return false;
        }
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

/// Hybrid semantic (fp16 cosine + z-score + MRL) + CJK FTS5 BM25 + Lab color + image-to-image searcher.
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

    /// Loads all indexed segment vectors into a contiguous `Vec<f16>` matrix.
    pub fn load_vectors(&self) -> Result<usize> {
        let (matrix, metas, stride) = self.store.load_all_segment_vectors()?;
        let count = metas.len();
        *self.vectors.write() = Some(LoadedVectorIndex {
            matrix,
            metas,
            stride,
        });
        tracing::debug!(vector_count = count, stride, "velo-ai loaded f16 vector matrix");
        Ok(count)
    }

    /// Releases the in-memory `f16` vector matrix immediately to free RAM.
    pub fn release_vectors(&self) {
        if self.vectors.write().take().is_some() {
            tracing::debug!("velo-ai released f16 vector matrix");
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
        if self.vectors_loaded() {
            return Ok(());
        }
        let _ = self.load_vectors()?;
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

        // Determine effective query vector (image-to-image uses stored vector directly).
        let (effective_vec, vec_source, exclude_path): (Option<Vec<f32>>, MatchSource, Option<&str>) =
            if let Some(ref sim_path) = req.similar_to_path {
                let stored = self.store.get_file_vectors(sim_path)?;
                let avg = average_and_normalize(&stored, active_dim);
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
        let mut by_file: HashMap<i64, FileHitBuilder> = HashMap::new();
        let total_vectors: usize;

        // 1. Vector similarity pass
        if let Some(ref qv) = effective_vec {
            self.ensure_vectors_loaded()?;
            let guard = self.vectors.read();
            if let Some(ref index) = *guard {
                total_vectors = index.metas.len();
                let mut candidates: Vec<(usize, f32)> = Vec::new();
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
                    ) {
                        continue;
                    }
                    if let Some(hex) = color_hex
                        && matches_color_filter(&meta.dominant_colors, hex, color_tol).is_none()
                    {
                        continue;
                    }
                    let offset = i * index.stride;
                    let row = &index.matrix[offset..offset + index.stride];
                    let cos = cosine_similarity_f16(qv, row);
                    candidates.push((i, cos));
                }

                if !candidates.is_empty() {
                    used_semantic = true;
                    let cosines: Vec<f32> = candidates.iter().map(|&(_, c)| c).collect();
                    let zs = z_scores(&cosines);

                    for (k, &(idx, cos)) in candidates.iter().enumerate() {
                        let meta = &index.metas[idx];
                        let z = zs[k];
                        // Blend raw cosine and standardized z-score so single-item and large sets both rank sensibly.
                        let seg_score = 0.55 * cos + 0.45 * (z / 3.0).clamp(-1.0, 1.5);
                        let color_bonus = color_hex
                            .and_then(|hex| matches_color_filter(&meta.dominant_colors, hex, color_tol))
                            .map(|de| 0.25 * (1.0 - (de / color_tol)).clamp(0.0, 1.0))
                            .unwrap_or(0.0);

                        match by_file.get_mut(&meta.file_id) {
                            Some(existing) => {
                                existing.add_source(vec_source);
                                if color_hex.is_some() {
                                    existing.add_source(MatchSource::Color);
                                }
                                if seg_score > existing.best_seg_score {
                                    existing.best_seg_score = seg_score;
                                    existing.cosine = Some(cos);
                                    existing.z_score = Some(z);
                                    existing.loc = meta.loc;
                                    existing.loc_end = meta.loc_end;
                                    existing.excerpt = meta.excerpt.clone();
                                }
                            }
                            None => {
                                let mut sources = vec![vec_source];
                                if color_hex.is_some() {
                                    sources.push(MatchSource::Color);
                                }
                                by_file.insert(
                                    meta.file_id,
                                    FileHitBuilder {
                                        path: meta.path.clone(),
                                        filename: meta.filename.clone(),
                                        modality: meta.modality,
                                        score: 0.0,
                                        z_score: Some(z),
                                        cosine: Some(cos),
                                        match_sources: sources,
                                        excerpt: meta.excerpt.clone(),
                                        loc: meta.loc,
                                        loc_end: meta.loc_end,
                                        dominant_colors: meta.dominant_colors.clone(),
                                        modified_ts: meta.modified_ts,
                                        size_bytes: meta.size_bytes,
                                        width: meta.width,
                                        height: meta.height,
                                        best_seg_score: seg_score,
                                        color_bonus,
                                        kw_bonus: 0.0,
                                    },
                                );
                            }
                        }
                    }
                }
            } else {
                total_vectors = 0;
            }
        } else {
            total_vectors = self.vector_count();
        }

        // 2. CJK-aware FTS5 BM25 keyword pass
        let trimmed_q = req.query.trim();
        if !trimmed_q.is_empty()
            && req.similar_to_path.is_none()
            && let Some(fts_query) = build_fts_query(trimmed_q)
        {
            let kw_hits = self.store.fts_search(&fts_query, limit * 6)?;
            let query_terms = extract_query_terms(trimmed_q);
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
                ) {
                    continue;
                }
                let color_de = color_hex
                    .and_then(|hex| matches_color_filter(&kh.dominant_colors, hex, color_tol));
                if color_hex.is_some() && color_de.is_none() {
                    continue;
                }
                used_keyword = true;
                let norm_kw = ((-kh.bm25_score).max(0.0) as f32) / max_neg_bm25;
                let kw_boost = 0.25 + 0.35 * norm_kw;
                let is_ocr_hit = kh.ocr_text.as_deref().is_some_and(|ocr| {
                    let ocr_low = ocr.to_lowercase();
                    query_terms.iter().any(|t| ocr_low.contains(t))
                });
                let color_bonus = color_de
                    .map(|de| 0.25 * (1.0 - (de / color_tol)).clamp(0.0, 1.0))
                    .unwrap_or(0.0);

                match by_file.get_mut(&kh.file_id) {
                    Some(existing) => {
                        existing.add_source(MatchSource::Keyword);
                        if is_ocr_hit {
                            existing.add_source(MatchSource::Ocr);
                        }
                        if color_hex.is_some() {
                            existing.add_source(MatchSource::Color);
                        }
                        if kw_boost > existing.kw_bonus {
                            existing.kw_bonus = kw_boost;
                        }
                        if existing.excerpt.is_none() {
                            existing.excerpt = kh.excerpt.clone().or_else(|| kh.ocr_text.clone());
                        }
                    }
                    None => {
                        let mut sources = vec![MatchSource::Keyword];
                        if is_ocr_hit {
                            sources.push(MatchSource::Ocr);
                        }
                        if color_hex.is_some() {
                            sources.push(MatchSource::Color);
                        }
                        by_file.insert(
                            kh.file_id,
                            FileHitBuilder {
                                path: kh.path,
                                filename: kh.filename,
                                modality: kh.modality,
                                score: 0.0,
                                z_score: None,
                                cosine: None,
                                match_sources: sources,
                                excerpt: kh.excerpt.or(kh.ocr_text),
                                loc: kh.loc,
                                loc_end: kh.loc_end,
                                dominant_colors: kh.dominant_colors,
                                modified_ts: kh.modified_ts,
                                size_bytes: kh.size_bytes,
                                width: kh.width,
                                height: kh.height,
                                best_seg_score: 0.0,
                                color_bonus,
                                kw_bonus: kw_boost,
                            },
                        );
                    }
                }
            }
        }

        // 3. Pure color-only browsing pass (no query text, no vector, color_hex provided)
        if !used_semantic && !used_keyword && trimmed_q.is_empty() && effective_vec.is_none()
            && let Some(hex) = color_hex
        {
            for f in self.store.list_indexed_files()? {
                if !matches_filters(&f.path, f.modality, req.code_only, &req.modalities, &req.folders)
                {
                    continue;
                }
                if let Some(de) = matches_color_filter(&f.dominant_colors, hex, color_tol) {
                    let sim = (1.0 - (de / color_tol)).clamp(0.0, 1.0);
                    by_file.insert(
                        f.id,
                        FileHitBuilder {
                            path: f.path,
                            filename: f.filename,
                            modality: f.modality,
                            score: 0.0,
                            z_score: None,
                            cosine: None,
                            match_sources: vec![MatchSource::Color],
                            excerpt: None,
                            loc: None,
                            loc_end: None,
                            dominant_colors: f.dominant_colors,
                            modified_ts: f.mtime,
                            size_bytes: f.size,
                            width: f.width,
                            height: f.height,
                            best_seg_score: sim,
                            color_bonus: 0.0,
                            kw_bonus: 0.0,
                        },
                    );
                }
            }
        }

        let mut hits: Vec<AiSearchHit> = by_file.into_values().map(FileHitBuilder::finish).collect();
        hits.sort_by(|a, b| b.score.total_cmp(&a.score));
        hits.truncate(limit);

        let search_ms = start.elapsed().as_millis() as u64;
        Ok(AiSearchResponse {
            hits,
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
        // With MRL=256, dim 500 is truncated away so cosines should be 0.0.
        assert!(res_256.hits.iter().all(|h| h.cosine.unwrap().abs() < 1e-5));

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
        assert_eq!(sim.hits.len(), 2);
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
}
