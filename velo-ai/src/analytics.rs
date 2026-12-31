use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use anyhow::Result;

use crate::color::{delta_e_lab, hex_to_lab, min_delta_e_lab, rgb_to_hex, rgb_to_lab};
use crate::searcher::dot_f32_unrolled;
use crate::store::{IndexStore, IndexedFileSummary, PrimaryFileVector};
use crate::types::{
    AiBrowseRequest, AiBrowseResponse, AiBrowseSort, AiClusterRequest, AiClustersResponse,
    AiLibraryInsights, AiSearchHit, AiSimilarCluster, AiVisualMapEdge, AiVisualMapPoint,
    AiVisualMapRequest, AiVisualMapResponse, ColorCloudItem, DominantColor, FileModality,
    MatchSource, ModalityCount, SubfolderCount,
};

#[inline(always)]
fn modality_code(m: FileModality) -> u8 {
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

fn normalized_modalities_key(modalities: &[FileModality]) -> Vec<u8> {
    let mut codes: Vec<u8> = modalities.iter().copied().map(modality_code).collect();
    codes.sort_unstable();
    codes.dedup();
    codes
}

fn normalized_folders_key(folders: &[String]) -> Vec<String> {
    let mut out: Vec<String> = folders
        .iter()
        .map(|f| f.trim_end_matches('/').to_string())
        .filter(|f| !f.is_empty())
        .collect();
    out.sort();
    out.dedup();
    out
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ClusterCacheKey {
    modalities: Vec<u8>,
    folders: Vec<String>,
    threshold_bits: u32,
    min_size: usize,
    max_clusters: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct MapCacheKey {
    modalities: Vec<u8>,
    folders: Vec<String>,
    limit: usize,
}

struct CachedSummary {
    summary: IndexedFileSummary,
    filename_lower: String,
}

struct CachedPrimaryMatrix {
    items: Vec<PrimaryFileVector>,
    flat_matrix: Vec<f32>,
    dim: usize,
}

struct CachedVisualMapBase {
    total_candidates: usize,
    items: Vec<PrimaryFileVector>,
    flat_matrix: Vec<f32>,
    dim: usize,
    coords: Vec<(f32, f32)>,
    path_to_idx: HashMap<String, usize>,
    parent_folders: Vec<String>,
}

/// Resident generation-keyed analytics cache owned by `IndexStore::read_cache`.
#[derive(Default)]
pub(crate) struct AnalyticsCache {
    summaries: Option<Arc<Vec<CachedSummary>>>,
    insights: Option<AiLibraryInsights>,
    primary_matrix: Option<Arc<CachedPrimaryMatrix>>,
    clusters: HashMap<ClusterCacheKey, AiClustersResponse>,
    visual_maps: HashMap<MapCacheKey, Arc<CachedVisualMapBase>>,
}

type CacheGen = (u64, i64);
type CachedSummaries = Arc<Vec<CachedSummary>>;

fn load_summaries_cached(store: &IndexStore) -> Result<(CachedSummaries, CacheGen)> {
    let generation = store.cache_generation();
    {
        let mut cache = store.read_cache.lock();
        cache.ensure_generation(generation);
        if let Some(ref ac) = cache.analytics
            && let Some(ref s) = ac.summaries
        {
            return Ok((Arc::clone(s), generation));
        }
    }
    let raw = store.list_indexed_file_summaries()?;
    let cached = Arc::new(
        raw.into_iter()
            .map(|summary| {
                let filename_lower = summary.filename.to_lowercase();
                CachedSummary {
                    summary,
                    filename_lower,
                }
            })
            .collect(),
    );
    let mut cache = store.read_cache.lock();
    if cache.generation == Some(generation) {
        cache.analytics.get_or_insert_with(Default::default).summaries = Some(Arc::clone(&cached));
    }
    Ok((cached, generation))
}

fn load_primary_matrix_cached(
    store: &IndexStore,
) -> Result<(Arc<CachedPrimaryMatrix>, (u64, i64))> {
    let generation = store.cache_generation();
    {
        let mut cache = store.read_cache.lock();
        cache.ensure_generation(generation);
        if let Some(ref ac) = cache.analytics
            && let Some(ref pm) = ac.primary_matrix
        {
            return Ok((Arc::clone(pm), generation));
        }
    }
    let raw_rows = store.load_primary_file_vectors()?;
    let mut items: Vec<PrimaryFileVector> = Vec::with_capacity(raw_rows.len());
    let mut dim = usize::MAX;
    for r in &raw_rows {
        if !r.vec.is_empty() && r.vec.len() < dim {
            dim = r.vec.len();
        }
    }
    let actual_dim = if dim == usize::MAX { 0 } else { dim };
    let mut flat_matrix = Vec::with_capacity(raw_rows.len() * actual_dim);

    for row in raw_rows {
        if actual_dim == 0 || row.vec.len() < actual_dim {
            continue;
        }
        let mut norm_sq = 0.0f32;
        for &x in &row.vec[..actual_dim] {
            if x.is_finite() {
                norm_sq += x * x;
            }
        }
        let norm = norm_sq.sqrt();
        if !norm.is_finite() || norm <= 1e-8 {
            continue;
        }
        let inv = 1.0 / norm;
        for &x in &row.vec[..actual_dim] {
            flat_matrix.push(if x.is_finite() { x * inv } else { 0.0 });
        }
        items.push(row);
    }

    let pm = Arc::new(CachedPrimaryMatrix {
        items,
        flat_matrix,
        dim: actual_dim,
    });
    let mut cache = store.read_cache.lock();
    if cache.generation == Some(generation) {
        cache
            .analytics
            .get_or_insert_with(Default::default)
            .primary_matrix = Some(Arc::clone(&pm));
    }
    Ok((pm, generation))
}

const DEFAULT_BROWSE_LIMIT: usize = 60;
const MAX_BROWSE_LIMIT: usize = 500;
const DEFAULT_COLOR_TOLERANCE: f32 = 28.0;
const COLOR_CLOUD_MERGE_DELTA_E: f32 = 16.0;
const COLOR_CLOUD_CHROMA_MIN: f32 = 12.0;
const COLOR_CLOUD_SAME_LABEL_DEDUP_DELTA_E: f32 = 22.0;
const MAX_COLOR_CLOUD_ITEMS: usize = 12;
const MAX_NEUTRAL_CLOUD_ITEMS: usize = 3;
const MAX_SUBFOLDERS: usize = 20;
const MAX_RECENT_FAILURES: usize = 20;
const MAX_SAMPLE_PATHS_PER_COLOR: usize = 3;
const MAX_CLUSTER_EVAL_FILES: usize = 4_000;
const DEFAULT_CLUSTER_THRESHOLD: f32 = 0.82;
const DEFAULT_CLUSTER_MIN_SIZE: usize = 2;
const DEFAULT_MAX_CLUSTERS: usize = 40;
const DEFAULT_MAP_LIMIT: usize = 600;
const MAX_MAP_LIMIT: usize = 1_500;
const DEFAULT_NEIGHBOR_K: usize = 8;
const PCA_POWER_ITERATIONS: usize = 15;
const MAP_MARGIN_MIN: f32 = 0.06;
const MAP_MARGIN_SPAN: f32 = 0.88;

/// Named Chinese hue anchors in sRGB for nearest-Lab labeling of craft/enamel/photo palettes.
const HUE_ANCHORS: &[(&str, u8, u8, u8)] = &[
    // Neutrals
    ("墨黑", 0x1A, 0x1A, 0x1D),
    ("炭灰", 0x4A, 0x4E, 0x54),
    ("银灰", 0x9B, 0xA0, 0xA6),
    ("瓷白", 0xF2, 0xF1, 0xEC),
    // Blues & teals
    ("孔雀蓝", 0x1A, 0x7F, 0x8E),
    ("松石蓝", 0x2F, 0xA8, 0xB0),
    ("天青蓝", 0x6C, 0xA6, 0xCD),
    ("钴蓝", 0x1F, 0x5A, 0xA6),
    ("藏青", 0x1E, 0x2F, 0x54),
    ("黛蓝", 0x2C, 0x3E, 0x5B),
    // Greens
    ("祖母绿", 0x1F, 0x7A, 0x52),
    ("翠绿", 0x2F, 0xA8, 0x66),
    ("竹青", 0x6A, 0x99, 0x55),
    ("墨绿", 0x1E, 0x43, 0x35),
    ("豆绿", 0x8F, 0xA8, 0x76),
    ("橄榄绿", 0x6B, 0x70, 0x36),
    // Yellows, golds & browns
    ("鎏金", 0xD4, 0xA4, 0x38),
    ("明黄", 0xEB, 0xC2, 0x2D),
    ("米黄", 0xE3, 0xD2, 0xA6),
    ("琥珀棕", 0x8F, 0x5A, 0x2A),
    ("古铜棕", 0x6E, 0x47, 0x2B),
    ("焦糖棕", 0xB0, 0x6D, 0x3B),
    // Reds, oranges & pinks
    ("朱砂红", 0xC4, 0x37, 0x2B),
    ("绯红", 0xD9, 0x4B, 0x43),
    ("绛红", 0x7D, 0x23, 0x2A),
    ("橘红", 0xE0, 0x63, 0x2F),
    ("珊瑚粉", 0xE5, 0x88, 0x80),
    ("藕粉", 0xD8, 0xA8, 0xAE),
    ("玫红", 0xC7, 0x3A, 0x7A),
    // Purples
    ("紫罗兰", 0x7B, 0x4F, 0xA3),
    ("丁香紫", 0xB0, 0x92, 0xC4),
    ("酱紫", 0x4F, 0x2B, 0x4C),
];

/// Maps a CIE Lab color to the nearest Chinese hue label (e.g. 孔雀蓝, 藏青, 鎏金, 祖母绿, 朱砂红).
pub fn chinese_hue_label(l: f32, a: f32, b: f32) -> &'static str {
    let mut best_label = "银灰";
    let mut best_dist = f32::MAX;
    for &(label, r, g, bl) in HUE_ANCHORS {
        let anchor_lab = rgb_to_lab(r, g, bl);
        let d = delta_e_lab((l, a, b), anchor_lab);
        if d < best_dist {
            best_dist = d;
            best_label = label;
        }
    }
    best_label
}

fn modality_label_zh(modality: FileModality) -> &'static str {
    match modality {
        FileModality::Image => "图片",
        FileModality::Document => "文档",
        FileModality::Pdf => "PDF",
        FileModality::Audio => "音频",
        FileModality::Video => "视频",
        FileModality::Code => "代码",
        FileModality::WebClip => "网页剪藏",
    }
}

fn matches_scope(
    path: &str,
    modality: FileModality,
    modalities: &[FileModality],
    folders: &[String],
) -> bool {
    if !modalities.is_empty() && !modalities.contains(&modality) {
        return false;
    }
    folders.is_empty() || crate::path_is_under_any_folder(path, folders)
}

fn is_internal_artifact_folder(name: &str) -> bool {
    if name.starts_with('_') {
        return true;
    }
    matches!(
        name.to_ascii_lowercase().as_str(),
        "output" | "assets" | "page-designs" | "mobile-page-designs" | "scripts" | "data"
    )
}

fn is_generic_folder_name(name: &str) -> bool {
    is_internal_artifact_folder(name)
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "generated"
        )
        || name == "用所选项目新建的文件夹"
}

fn parent_folder(path: &str) -> (String, String) {
    let p = Path::new(path);
    match p.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => {
            let full = parent.to_string_lossy().to_string();
            let leaf = parent
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| full.clone());
            let display = if is_generic_folder_name(&leaf) {
                if let Some(grand_name) = parent
                    .parent()
                    .and_then(|gp| gp.file_name())
                    .map(|n| n.to_string_lossy().to_string())
                    .filter(|s| !s.is_empty() && s != "/" && s != &leaf)
                {
                    format!("{grand_name}/{leaf}")
                } else {
                    leaf
                }
            } else {
                leaf
            };
            (full, display)
        }
        _ => ("/".to_string(), "/".to_string()),
    }
}

fn raw_parent_leaf(path: &str) -> Option<String> {
    Path::new(path)
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty() && s != "/")
}

/// Zero-query visual asset browser: lists indexed files sorted by recency, name, or size,
/// filterable by modality, folder/subfolder prefix, and Lab color swatch.
pub fn browse_assets(store: &IndexStore, req: &AiBrowseRequest) -> Result<AiBrowseResponse> {
    let start = Instant::now();
    let limit = if req.limit == 0 {
        DEFAULT_BROWSE_LIMIT
    } else {
        req.limit.min(MAX_BROWSE_LIMIT)
    };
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

    let annotations = store.load_annotations_cached()?;
    let (summaries, _) = load_summaries_cached(store)?;
    let mut filtered: Vec<(usize, Option<f32>)> = Vec::new();

    if !invalid_color {
        for (idx, cs) in summaries.iter().enumerate() {
            let f = &cs.summary;
            if !matches_scope(&f.path, f.modality, &req.modalities, &req.folders) {
                continue;
            }
            if req.starred_only || tag_filter.is_some() {
                let ann = annotations.get(&f.path);
                if req.starred_only && !ann.is_some_and(|a| a.starred) {
                    continue;
                }
                if let Some(wanted) = tag_filter
                    && !ann.is_some_and(|a| a.tags.iter().any(|t| t.eq_ignore_ascii_case(wanted)))
                {
                    continue;
                }
            }
            let color_de = if let Some(lab) = target_lab {
                match min_delta_e_lab(&f.dominant_colors, lab, color_tol) {
                    Some(de) => Some(de),
                    None => continue,
                }
            } else {
                None
            };
            filtered.push((idx, color_de));
        }
    }

    let total = filtered.len();
    let start_idx = req.offset.min(total);
    let end_idx = start_idx.saturating_add(limit).min(total);
    let has_more = end_idx < total;

    let cmp = |a: &(usize, Option<f32>), b: &(usize, Option<f32>)| {
        let ca = &summaries[a.0];
        let cb = &summaries[b.0];
        match req.sort {
            AiBrowseSort::Recent => cb
                .summary
                .mtime
                .cmp(&ca.summary.mtime)
                .then_with(|| ca.filename_lower.cmp(&cb.filename_lower))
                .then_with(|| ca.summary.path.cmp(&cb.summary.path)),
            AiBrowseSort::Name => ca
                .filename_lower
                .cmp(&cb.filename_lower)
                .then_with(|| ca.summary.path.cmp(&cb.summary.path)),
            AiBrowseSort::Size => cb
                .summary
                .size
                .cmp(&ca.summary.size)
                .then_with(|| ca.filename_lower.cmp(&cb.filename_lower))
                .then_with(|| ca.summary.path.cmp(&cb.summary.path)),
        }
    };

    if end_idx < total {
        filtered.select_nth_unstable_by(end_idx, cmp);
        filtered.truncate(end_idx);
    }
    filtered.sort_by(cmp);

    let hits = filtered
        .into_iter()
        .skip(start_idx)
        .take(end_idx - start_idx)
        .map(|(idx, color_de)| {
            let f = &summaries[idx].summary;
            let (score, match_sources) = match color_de {
                Some(de) => (
                    (1.0 - (de / color_tol)).clamp(0.0, 1.0),
                    vec![MatchSource::Color],
                ),
                None => (1.0, Vec::new()),
            };
            let ann = annotations.get(&f.path);
            AiSearchHit {
                path: f.path.clone(),
                filename: f.filename.clone(),
                modality: f.modality,
                score,
                z_score: None,
                cosine: None,
                match_sources,
                excerpt: f.excerpt.clone(),
                loc: f.loc,
                loc_end: f.loc_end,
                dominant_colors: f.dominant_colors.clone(),
                modified_ts: f.mtime,
                size_bytes: f.size,
                width: f.width,
                height: f.height,
                tags: ann.map(|a| a.tags.clone()).unwrap_or_default(),
                note: ann.and_then(|a| a.note.clone()),
                starred: ann.is_some_and(|a| a.starred),
            }
        })
        .collect();

    Ok(AiBrowseResponse {
        hits,
        total,
        has_more,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}

struct LabCloudBucket {
    weight: f64,
    sum_l: f64,
    sum_a: f64,
    sum_b: f64,
    sum_r: f64,
    sum_g: f64,
    sum_bl: f64,
    file_ids: HashSet<i64>,
    sample_paths: Vec<String>,
    seed_lab: (f32, f32, f32),
}

impl LabCloudBucket {
    fn centroid_lab(&self) -> (f32, f32, f32) {
        if self.weight <= 0.0 {
            return self.seed_lab;
        }
        (
            (self.sum_l / self.weight) as f32,
            (self.sum_a / self.weight) as f32,
            (self.sum_b / self.weight) as f32,
        )
    }

    fn centroid_rgb(&self) -> (u8, u8, u8) {
        if self.weight <= 0.0 {
            return (128, 128, 128);
        }
        (
            (self.sum_r / self.weight).round().clamp(0.0, 255.0) as u8,
            (self.sum_g / self.weight).round().clamp(0.0, 255.0) as u8,
            (self.sum_bl / self.weight).round().clamp(0.0, 255.0) as u8,
        )
    }

    fn merge_from(&mut self, other: LabCloudBucket, max_samples: usize) {
        self.weight += other.weight;
        self.sum_l += other.sum_l;
        self.sum_a += other.sum_a;
        self.sum_b += other.sum_b;
        self.sum_r += other.sum_r;
        self.sum_g += other.sum_g;
        self.sum_bl += other.sum_bl;
        self.file_ids.extend(other.file_ids);
        for p in other.sample_paths {
            if self.sample_paths.len() >= max_samples {
                break;
            }
            if !self.sample_paths.contains(&p) {
                self.sample_paths.push(p);
            }
        }
    }
}

fn lab_hex_rgb(c: &DominantColor) -> (f64, f64, f64) {
    if let Some((r, g, b)) = crate::color::hex_to_rgb(&c.hex) {
        (r as f64, g as f64, b as f64)
    } else {
        (128.0, 128.0, 128.0)
    }
}

fn build_real_color_cloud(files: &[CachedSummary]) -> Vec<ColorCloudItem> {
    let mut bins: HashMap<(i16, i16, i16), LabCloudBucket> = HashMap::new();

    for cs in files {
        let f = &cs.summary;
        for (idx, c) in f.dominant_colors.iter().enumerate() {
            // Always include primary dominant color; include secondary colors with >= 8% share.
            if idx > 0 && c.ratio < 0.08 {
                continue;
            }
            if !c.l.is_finite() || !c.a.is_finite() || !c.b.is_finite() {
                continue;
            }
            let w = c.ratio.max(0.05) as f64;
            let (r, g, bl) = lab_hex_rgb(c);
            let key = (
                (c.l / 5.0).round() as i16,
                ((c.a + 128.0) / 5.0).round() as i16,
                ((c.b + 128.0) / 5.0).round() as i16,
            );
            let entry = bins.entry(key).or_insert_with(|| LabCloudBucket {
                weight: 0.0,
                sum_l: 0.0,
                sum_a: 0.0,
                sum_b: 0.0,
                sum_r: 0.0,
                sum_g: 0.0,
                sum_bl: 0.0,
                file_ids: HashSet::new(),
                sample_paths: Vec::new(),
                seed_lab: (c.l, c.a, c.b),
            });
            entry.weight += w;
            entry.sum_l += c.l as f64 * w;
            entry.sum_a += c.a as f64 * w;
            entry.sum_b += c.b as f64 * w;
            entry.sum_r += r * w;
            entry.sum_g += g * w;
            entry.sum_bl += bl * w;
            if entry.file_ids.insert(f.id)
                && entry.sample_paths.len() < MAX_SAMPLE_PATHS_PER_COLOR
            {
                entry.sample_paths.push(f.path.clone());
            }
        }
    }

    let mut ranked_bins: Vec<LabCloudBucket> = bins.into_values().collect();
    ranked_bins.sort_by(|a, b| {
        b.file_ids
            .len()
            .cmp(&a.file_ids.len())
            .then_with(|| b.weight.total_cmp(&a.weight))
    });

    // Anchor-based greedy merge in CIE Lab (ΔE <= 16) prevents centroid chaining drift.
    let mut clusters: Vec<LabCloudBucket> = Vec::new();
    for bin in ranked_bins {
        let bin_lab = bin.centroid_lab();
        let mut best_match: Option<(usize, f32)> = None;
        for (idx, cl) in clusters.iter().enumerate() {
            let d = delta_e_lab(bin_lab, cl.seed_lab);
            if d <= COLOR_CLOUD_MERGE_DELTA_E
                && best_match.is_none_or(|(_, prev_d)| d < prev_d)
            {
                best_match = Some((idx, d));
            }
        }
        if let Some((idx, _)) = best_match {
            clusters[idx].merge_from(bin, MAX_SAMPLE_PATHS_PER_COLOR);
        } else {
            let mut cl = bin;
            cl.seed_lab = cl.centroid_lab();
            clusters.push(cl);
        }
    }

    struct CandidateCloudColor {
        item: ColorCloudItem,
        chroma: f32,
        weight: f64,
        impact: f32,
    }

    let mut chromatic: Vec<CandidateCloudColor> = Vec::new();
    let mut neutral: Vec<CandidateCloudColor> = Vec::new();

    for cl in clusters {
        let count = cl.file_ids.len();
        let weight = cl.weight;
        let (r, g, b) = cl.centroid_rgb();
        let (l, a, bl) = rgb_to_lab(r, g, b);
        let chroma = a.hypot(bl);
        let impact = (count as f32) * (1.0 + (chroma / 40.0).min(1.5));
        let item = ColorCloudItem {
            hex: rgb_to_hex(r, g, b),
            label: chinese_hue_label(l, a, bl).to_string(),
            l,
            a,
            b: bl,
            count,
            sample_paths: cl.sample_paths,
        };
        let cand = CandidateCloudColor {
            item,
            chroma,
            weight,
            impact,
        };
        if chroma >= COLOR_CLOUD_CHROMA_MIN {
            chromatic.push(cand);
        } else {
            neutral.push(cand);
        }
    }

    neutral.sort_by(|a, b| {
        b.item
            .count
            .cmp(&a.item.count)
            .then_with(|| b.weight.total_cmp(&a.weight))
    });
    neutral.truncate(MAX_NEUTRAL_CLOUD_ITEMS);

    chromatic.sort_by(|a, b| {
        b.impact
            .total_cmp(&a.impact)
            .then_with(|| b.item.count.cmp(&a.item.count))
            .then_with(|| b.weight.total_cmp(&a.weight))
    });

    // Deduplicate overly-close chromatic clusters sharing the same Chinese hue label (ΔE < 22).
    let chromatic_budget = MAX_COLOR_CLOUD_ITEMS.saturating_sub(neutral.len());
    let mut chosen_chromatic: Vec<CandidateCloudColor> = Vec::new();
    for cand in chromatic {
        if chosen_chromatic.len() >= chromatic_budget {
            break;
        }
        let too_close = chosen_chromatic.iter().any(|kept| {
            kept.item.label == cand.item.label
                && delta_e_lab(
                    (cand.item.l, cand.item.a, cand.item.b),
                    (kept.item.l, kept.item.a, kept.item.b),
                ) < COLOR_CLOUD_SAME_LABEL_DEDUP_DELTA_E
        });
        if !too_close {
            chosen_chromatic.push(cand);
        }
    }

    // Vivid enamel colors first (ranked by impact/count), followed by up to 3 top neutrals.
    let mut out: Vec<ColorCloudItem> = Vec::with_capacity(chosen_chromatic.len() + neutral.len());
    for c in chosen_chromatic {
        let _ = c.chroma;
        out.push(c.item);
    }
    for n in neutral {
        out.push(n.item);
    }
    out.truncate(MAX_COLOR_CLOUD_ITEMS);
    out
}

/// Computes live library insights: modality breakdown, real Lab color cloud, subfolder counts,
/// and recent failed files for transparent error recovery.
pub fn library_insights(store: &IndexStore) -> Result<AiLibraryInsights> {
    let generation = store.cache_generation();
    {
        let mut cache = store.read_cache.lock();
        cache.ensure_generation(generation);
        if let Some(ref ac) = cache.analytics
            && let Some(ref cached) = ac.insights
        {
            return Ok(cached.clone());
        }
    }

    let stats = store.stats()?;
    let (files, _) = load_summaries_cached(store)?;
    let recent_failures = store.list_recent_failures(MAX_RECENT_FAILURES)?;

    let mut mod_map: HashMap<FileModality, usize> = HashMap::new();
    let mut sub_map: HashMap<String, (String, usize)> = HashMap::new();

    for cs in files.iter() {
        let f = &cs.summary;
        *mod_map.entry(f.modality).or_insert(0) += 1;
        let (folder_path, folder_name) = parent_folder(&f.path);
        let entry = sub_map.entry(folder_path).or_insert((folder_name, 0));
        entry.1 += 1;
    }

    let mut modality_counts: Vec<ModalityCount> = mod_map
        .into_iter()
        .map(|(modality, count)| ModalityCount { modality, count })
        .collect();
    modality_counts.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| a.modality.as_str().cmp(b.modality.as_str()))
    });

    let mut subfolders: Vec<SubfolderCount> = sub_map
        .into_iter()
        .map(|(path, (name, count))| SubfolderCount { path, name, count })
        .collect();
    subfolders.sort_by(|a, b| {
        let a_leaf = raw_parent_leaf(&format!("{}/_", a.path)).unwrap_or_default();
        let b_leaf = raw_parent_leaf(&format!("{}/_", b.path)).unwrap_or_default();
        let a_internal = is_internal_artifact_folder(&a_leaf);
        let b_internal = is_internal_artifact_folder(&b_leaf);
        a_internal
            .cmp(&b_internal)
            .then_with(|| b.count.cmp(&a.count))
            .then_with(|| a.path.cmp(&b.path))
    });
    subfolders.truncate(MAX_SUBFOLDERS);

    let color_cloud = build_real_color_cloud(&files);
    let top_tags = store.list_all_tags()?;
    let starred_count = store.starred_count()?;

    let insights = AiLibraryInsights {
        total_files: stats.total_files,
        indexed_files: stats.indexed_files,
        failed_files: stats.failed_files,
        vector_count: stats.vector_count,
        modality_counts,
        color_cloud,
        subfolders,
        recent_failures,
        top_tags,
        starred_count,
    };
    let mut cache = store.read_cache.lock();
    if cache.generation == Some(generation) {
        cache.analytics.get_or_insert_with(Default::default).insights = Some(insights.clone());
    }
    Ok(insights)
}

fn normalize_f32_vec(v: &[f32]) -> Option<Vec<f32>> {
    if v.is_empty() {
        return None;
    }
    let norm_sq: f32 = v.iter().map(|x| if x.is_finite() { x * x } else { 0.0 }).sum();
    let norm = norm_sq.sqrt();
    if !norm.is_finite() || norm <= 1e-8 {
        return None;
    }
    Some(
        v.iter()
            .map(|x| if x.is_finite() { x / norm } else { 0.0 })
            .collect(),
    )
}

fn aggregate_cluster_colors(members: &[&PrimaryFileVector]) -> Vec<DominantColor> {
    let mut bins: Vec<(f64, f64, f64, f64, f64, f64, f64, (f32, f32, f32))> = Vec::new();
    for m in members {
        for c in &m.dominant_colors {
            if !c.l.is_finite() || !c.a.is_finite() || !c.b.is_finite() {
                continue;
            }
            let w = c.ratio.max(0.05) as f64;
            let (r, g, bl) = lab_hex_rgb(c);
            if let Some(b) = bins
                .iter_mut()
                .find(|entry| delta_e_lab((c.l, c.a, c.b), entry.7) <= COLOR_CLOUD_MERGE_DELTA_E)
            {
                b.0 += w;
                b.1 += c.l as f64 * w;
                b.2 += c.a as f64 * w;
                b.3 += c.b as f64 * w;
                b.4 += r * w;
                b.5 += g * w;
                b.6 += bl * w;
            } else {
                bins.push((
                    w,
                    c.l as f64 * w,
                    c.a as f64 * w,
                    c.b as f64 * w,
                    r * w,
                    g * w,
                    bl * w,
                    (c.l, c.a, c.b),
                ));
            }
        }
    }

    bins.sort_by(|a, b| b.0.total_cmp(&a.0));
    bins.truncate(5);
    let total_w: f64 = bins.iter().map(|b| b.0).sum();
    if total_w <= 0.0 {
        return Vec::new();
    }
    bins.into_iter()
        .map(|b| {
            let r = (b.4 / b.0).round().clamp(0.0, 255.0) as u8;
            let g = (b.5 / b.0).round().clamp(0.0, 255.0) as u8;
            let bl = (b.6 / b.0).round().clamp(0.0, 255.0) as u8;
            let (l, a, b_lab) = rgb_to_lab(r, g, bl);
            DominantColor {
                hex: rgb_to_hex(r, g, bl),
                l,
                a,
                b: b_lab,
                ratio: (b.0 / total_w) as f32,
            }
        })
        .collect()
}

fn stem_without_ext(filename: &str) -> &str {
    match filename.rfind('.') {
        Some(idx) if idx > 0 => &filename[..idx],
        _ => filename,
    }
}

fn common_char_prefix(strings: &[&str]) -> String {
    let Some(first) = strings.first() else {
        return String::new();
    };
    let mut prefix: Vec<char> = first.chars().collect();
    for s in &strings[1..] {
        let mut match_len = 0;
        for (a, b) in prefix.iter().zip(s.chars()) {
            if *a == b {
                match_len += 1;
            } else {
                break;
            }
        }
        prefix.truncate(match_len);
        if prefix.is_empty() {
            break;
        }
    }
    let raw: String = prefix.into_iter().collect();
    let trimmed = raw.trim_end_matches(|c: char| {
        c.is_whitespace()
            || c.is_ascii_digit()
            || matches!(c, '_' | '-' | '.' | '(' | ')' | '（' | '）' | '[' | ']' | '第' | '#')
    });
    trimmed.to_string()
}

fn is_generic_filename_prefix(prefix: &str) -> bool {
    let low = prefix.trim().to_ascii_lowercase();
    if low.starts_with("chatgpt")
        || low.starts_with("grok")
        || low.starts_with("gemini_generated")
        || low.starts_with("微信图片")
    {
        return true;
    }
    matches!(
        low.as_str(),
        "img"
            | "dsc"
            | "dcim"
            | "pxl"
            | "mvi"
            | "vid"
            | "mov"
            | "image"
            | "photo"
            | "pic"
            | "file"
            | "frame"
            | "screenshot"
            | "screen shot"
            | "截屏"
            | "屏幕截图"
            | "微信图片"
            | "未命名"
    )
}

const CLUSTER_DOMAIN_KEYWORDS: &[&str] = &[
    "发簪", "胸针", "耳钉", "项链", "戒指", "摆件", "度母", "唐卡", "玉盘", "画框", "礼赠",
];

fn build_cluster_title(
    members: &[&PrimaryFileVector],
    dominant_colors: &[DominantColor],
) -> String {
    let dominant_hue = dominant_colors
        .first()
        .map(|c| chinese_hue_label(c.l, c.a, c.b));

    let stems: Vec<&str> = members.iter().map(|m| stem_without_ext(&m.filename)).collect();
    let prefix = common_char_prefix(&stems);
    if prefix.chars().count() >= 2 && !is_generic_filename_prefix(&prefix) {
        return format!("{prefix} 系列");
    }

    let member_count = members.len().max(1);

    // 1. Dominant non-root, non-generic subfolder (>= 60% of members).
    let mut folder_counts: HashMap<String, usize> = HashMap::new();
    for m in members {
        if let Some(leaf) = raw_parent_leaf(&m.path)
            && !is_generic_folder_name(&leaf)
        {
            *folder_counts.entry(leaf).or_insert(0) += 1;
        }
    }
    if let Some((top_folder, cnt)) = folder_counts
        .into_iter()
        .max_by_key(|&(_, count)| count)
        && cnt * 10 >= member_count * 6
    {
        return match dominant_hue {
            Some(hue) => format!("{top_folder} · {hue}系列"),
            None => format!("{top_folder} 系列"),
        };
    }

    // 2. Common non-generic Chinese product/domain keyword (>= 50% of member filenames).
    for &kw in CLUSTER_DOMAIN_KEYWORDS {
        let hit_cnt = members.iter().filter(|m| m.filename.contains(kw)).count();
        if hit_cnt * 2 >= member_count {
            return match dominant_hue {
                Some(hue) => format!("{kw} · {hue}系列"),
                None => format!("{kw} 系列"),
            };
        }
    }

    let mut mod_counts: HashMap<FileModality, usize> = HashMap::new();
    for m in members {
        *mod_counts.entry(m.modality).or_insert(0) += 1;
    }
    let top_mod = mod_counts
        .into_iter()
        .max_by_key(|&(_, count)| count)
        .map(|(m, _)| m)
        .unwrap_or(FileModality::Image);

    if let Some(hue) = dominant_hue {
        return format!("{hue} {}系列", modality_label_zh(top_mod));
    }

    format!("相似{} ({})", modality_label_zh(top_mod), members.len())
}

/// Automatically clusters visually/semantically similar files using bounded greedy leader
/// cosine clustering over existing fp16 primary vectors (zero extra AI inference).
pub fn cluster_similar_files(
    store: &IndexStore,
    req: &AiClusterRequest,
) -> Result<AiClustersResponse> {
    let start = Instant::now();
    let threshold = req
        .threshold
        .unwrap_or(DEFAULT_CLUSTER_THRESHOLD)
        .clamp(0.65, 0.98);
    let min_size = req.min_size.unwrap_or(DEFAULT_CLUSTER_MIN_SIZE).max(2);
    let max_clusters = req.max_clusters.unwrap_or(DEFAULT_MAX_CLUSTERS).clamp(1, 200);

    let key = ClusterCacheKey {
        modalities: normalized_modalities_key(&req.modalities),
        folders: normalized_folders_key(&req.folders),
        threshold_bits: threshold.to_bits(),
        min_size,
        max_clusters,
    };

    let (pm, generation) = load_primary_matrix_cached(store)?;
    {
        let mut cache = store.read_cache.lock();
        cache.ensure_generation(generation);
        if let Some(ref ac) = cache.analytics
            && let Some(cached) = ac.clusters.get(&key)
        {
            return Ok(cached.clone());
        }
    }

    let dim = pm.dim;
    let mut scoped_indices: Vec<usize> = Vec::with_capacity(pm.items.len());
    for (idx, item) in pm.items.iter().enumerate() {
        if matches_scope(&item.path, item.modality, &req.modalities, &req.folders) {
            scoped_indices.push(idx);
            if scoped_indices.len() >= MAX_CLUSTER_EVAL_FILES {
                break;
            }
        }
    }
    let total_evaluated_files = scoped_indices.len();

    // Greedy leader clustering over flat contiguous L2-normalized matrix with unrolled dot product.
    let mut leader_rows: Vec<usize> = Vec::new();
    let mut groups: Vec<Vec<(usize, f32)>> = Vec::new();

    for &row_idx in &scoped_indices {
        let vec = &pm.flat_matrix[row_idx * dim..(row_idx + 1) * dim];
        let mut best: Option<(usize, f32)> = None;
        for (g_idx, &leader_row) in leader_rows.iter().enumerate() {
            let leader_vec = &pm.flat_matrix[leader_row * dim..(leader_row + 1) * dim];
            let sim = dot_f32_unrolled(vec, leader_vec).clamp(-1.0, 1.0);
            if sim >= threshold && best.is_none_or(|(_, prev)| sim > prev) {
                best = Some((g_idx, sim));
            }
        }
        if let Some((g_idx, sim)) = best {
            groups[g_idx].push((row_idx, sim));
        } else {
            leader_rows.push(row_idx);
            groups.push(vec![(row_idx, 1.0)]);
        }
    }

    // Exact O(G * dim) unit-vector identity for mean pairwise cosine similarity:
    // avg_sim = (dot(sum_vec, sum_vec) - G) / (G * (G - 1))
    let mut sum_vec = vec![0.0f32; dim];
    let mut raw_clusters: Vec<(Vec<(usize, f32)>, f32)> = Vec::new();
    for mut g in groups {
        if g.len() < min_size {
            continue;
        }
        g.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        let g_len = g.len() as f32;
        sum_vec.fill(0.0);
        for &(row_idx, _) in &g {
            let row = &pm.flat_matrix[row_idx * dim..(row_idx + 1) * dim];
            for (dst, &src) in sum_vec.iter_mut().zip(row.iter()) {
                *dst += src;
            }
        }
        let sum_norm_sq = dot_f32_unrolled(&sum_vec, &sum_vec);
        let avg_sim = ((sum_norm_sq - g_len) / (g_len * (g_len - 1.0))).clamp(-1.0, 1.0);

        raw_clusters.push((g, avg_sim));
    }

    raw_clusters.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| b.1.total_cmp(&a.1)));
    raw_clusters.truncate(max_clusters);

    let annotations = store.load_annotations_cached()?;
    let mut total_clustered_files = 0usize;
    let clusters: Vec<AiSimilarCluster> = raw_clusters
        .into_iter()
        .enumerate()
        .map(|(cluster_idx, (group, avg_similarity))| {
            total_clustered_files += group.len();
            let member_refs: Vec<&PrimaryFileVector> =
                group.iter().map(|&(row_idx, _)| &pm.items[row_idx]).collect();
            let dominant_colors = aggregate_cluster_colors(&member_refs);
            let title = build_cluster_title(&member_refs, &dominant_colors);
            let members = group
                .into_iter()
                .map(|(row_idx, sim)| {
                    let f = &pm.items[row_idx];
                    let ann = annotations.get(&f.path);
                    AiSearchHit {
                        path: f.path.clone(),
                        filename: f.filename.clone(),
                        modality: f.modality,
                        score: sim,
                        z_score: None,
                        cosine: Some(sim),
                        match_sources: vec![MatchSource::VisualSimilar],
                        excerpt: f.excerpt.clone(),
                        loc: f.loc,
                        loc_end: f.loc_end,
                        dominant_colors: f.dominant_colors.clone(),
                        modified_ts: f.mtime,
                        size_bytes: f.size,
                        width: f.width,
                        height: f.height,
                        tags: ann.map(|a| a.tags.clone()).unwrap_or_default(),
                        note: ann.and_then(|a| a.note.clone()),
                        starred: ann.is_some_and(|a| a.starred),
                    }
                })
                .collect();

            AiSimilarCluster {
                id: format!("cluster-{:03}", cluster_idx + 1),
                title,
                avg_similarity,
                dominant_colors,
                members,
            }
        })
        .collect();

    let response = AiClustersResponse {
        clusters,
        total_clustered_files,
        total_evaluated_files,
        elapsed_ms: start.elapsed().as_millis() as u64,
    };
    let mut cache = store.read_cache.lock();
    if cache.generation == Some(generation) {
        cache
            .analytics
            .get_or_insert_with(Default::default)
            .clusters
            .insert(key, response.clone());
    }
    Ok(response)
}

fn find_largest_norm_row_flat(centered: &[f32], n: usize, dim: usize) -> Option<Vec<f32>> {
    let mut best_idx = None;
    let mut best_norm_sq = 1e-12f32;
    for i in 0..n {
        let row = &centered[i * dim..(i + 1) * dim];
        let ns = dot_f32_unrolled(row, row);
        if ns > best_norm_sq {
            best_norm_sq = ns;
            best_idx = Some(i);
        }
    }
    best_idx.and_then(|i| normalize_f32_vec(&centered[i * dim..(i + 1) * dim]))
}

fn orthogonalize_against(vec: &mut [f32], basis: &[f32]) {
    let proj = dot_f32_unrolled(vec, basis);
    for (v, &b) in vec.iter_mut().zip(basis.iter()) {
        *v -= proj * b;
    }
}

fn power_iteration_axis_flat(
    centered: &[f32],
    n: usize,
    dim: usize,
    init_seed: Vec<f32>,
    ortho_against: Option<&[f32]>,
) -> Option<(Vec<f32>, Vec<f32>)> {
    let mut u = init_seed;
    if let Some(b) = ortho_against {
        orthogonalize_against(&mut u, b);
    }
    let mut u = match normalize_f32_vec(&u) {
        Some(v) => v,
        None => {
            let mut fallback = find_largest_norm_row_flat(centered, n, dim)?;
            if let Some(b) = ortho_against {
                orthogonalize_against(&mut fallback, b);
            }
            normalize_f32_vec(&fallback)?
        }
    };

    let mut next_w = vec![0.0f32; dim];
    for _ in 0..PCA_POWER_ITERATIONS {
        next_w.fill(0.0);
        for i in 0..n {
            let row = &centered[i * dim..(i + 1) * dim];
            let s = dot_f32_unrolled(row, &u);
            if s.abs() <= 1e-12 {
                continue;
            }
            for (dst, &rv) in next_w.iter_mut().zip(row.iter()) {
                *dst += s * rv;
            }
        }
        if let Some(b) = ortho_against {
            orthogonalize_against(&mut next_w, b);
        }
        match normalize_f32_vec(&next_w) {
            Some(new_u) => u = new_u,
            None => {
                let mut fallback = find_largest_norm_row_flat(centered, n, dim)?;
                if let Some(b) = ortho_against {
                    orthogonalize_against(&mut fallback, b);
                }
                u = normalize_f32_vec(&fallback)?;
                break;
            }
        }
    }

    let mut coords = Vec::with_capacity(n);
    let mut max_abs = 0.0f32;
    for i in 0..n {
        let row = &centered[i * dim..(i + 1) * dim];
        let c = dot_f32_unrolled(row, &u);
        let a = c.abs();
        if a > max_abs {
            max_abs = a;
        }
        coords.push(c);
    }
    if !max_abs.is_finite() || max_abs <= 1e-7 {
        return None;
    }
    Some((u, coords))
}

fn normalize_coords_to_canvas(values: &[f32]) -> Vec<f32> {
    if values.is_empty() {
        return Vec::new();
    }
    let mut min_v = f32::INFINITY;
    let mut max_v = f32::NEG_INFINITY;
    for &v in values {
        if v.is_finite() {
            if v < min_v {
                min_v = v;
            }
            if v > max_v {
                max_v = v;
            }
        }
    }
    let span = max_v - min_v;
    if !span.is_finite() || span <= 1e-7 {
        return vec![0.5; values.len()];
    }
    values
        .iter()
        .map(|&v| {
            if !v.is_finite() {
                0.5
            } else {
                (MAP_MARGIN_MIN + ((v - min_v) / span) * MAP_MARGIN_SPAN)
                    .clamp(MAP_MARGIN_MIN, MAP_MARGIN_MIN + MAP_MARGIN_SPAN)
            }
        })
        .collect()
}

fn compute_pca_2d_flat(flat_vecs: &[f32], n: usize, dim: usize) -> Vec<(f32, f32)> {
    match n {
        0 => return Vec::new(),
        1 => return vec![(0.5, 0.5)],
        2 => return vec![(0.22, 0.5), (0.78, 0.5)],
        _ => {}
    }
    if dim == 0 {
        return vec![(0.5, 0.5); n];
    }

    let mut mean = vec![0.0f32; dim];
    for i in 0..n {
        let row = &flat_vecs[i * dim..(i + 1) * dim];
        for (m, &x) in mean.iter_mut().zip(row.iter()) {
            *m += x;
        }
    }
    let inv_n = 1.0 / n as f32;
    for m in &mut mean {
        *m *= inv_n;
    }

    let mut centered = vec![0.0f32; n * dim];
    for i in 0..n {
        let src = &flat_vecs[i * dim..(i + 1) * dim];
        let dst = &mut centered[i * dim..(i + 1) * dim];
        for ((d, &x), &m) in dst.iter_mut().zip(src.iter()).zip(mean.iter()) {
            *d = x - m;
        }
    }

    let seed1: Vec<f32> = (0..dim)
        .map(|j| ((j as f32 + 1.0) * 0.731).sin() + 0.25 * ((j as f32 + 3.0) * 1.193).cos())
        .collect();

    let (pc1, raw_x) = match power_iteration_axis_flat(&centered, n, dim, seed1, None) {
        Some(res) => res,
        None => return vec![(0.5, 0.5); n],
    };

    // Deflate centered matrix along PC1 so PC2 captures the orthogonal direction of max variance.
    for (i, &cx) in raw_x.iter().enumerate() {
        let row = &mut centered[i * dim..(i + 1) * dim];
        for (rv, &p1) in row.iter_mut().zip(pc1.iter()) {
            *rv -= cx * p1;
        }
    }

    let seed2: Vec<f32> = (0..dim)
        .map(|j| ((j as f32 + 2.0) * 1.117).cos() - 0.30 * ((j as f32 + 5.0) * 0.613).sin())
        .collect();

    let raw_y = match power_iteration_axis_flat(&centered, n, dim, seed2, Some(&pc1)) {
        Some((_, coords)) => coords,
        None => vec![0.0; n],
    };

    let xs = normalize_coords_to_canvas(&raw_x);
    let ys = normalize_coords_to_canvas(&raw_y);
    xs.into_iter().zip(ys).collect()
}

#[cfg(test)]
fn compute_pca_2d(vecs: &[Vec<f32>]) -> Vec<(f32, f32)> {
    let n = vecs.len();
    let dim = vecs.iter().map(|v| v.len()).min().unwrap_or(0);
    let mut flat = Vec::with_capacity(n * dim);
    for v in vecs {
        flat.extend_from_slice(&v[..dim]);
    }
    compute_pca_2d_flat(&flat, n, dim)
}

fn build_visual_map_response_from_base(
    base: &CachedVisualMapBase,
    focus_idx: Option<usize>,
    neighbor_k: usize,
    annotations: &HashMap<String, crate::types::FileAnnotation>,
    start: Instant,
) -> AiVisualMapResponse {
    let n = base.items.len();
    let dim = base.dim;
    let mut sims_to_focus: Vec<Option<f32>> = vec![None; n];
    let mut edges: Vec<AiVisualMapEdge> = Vec::new();
    if let Some(fi) = focus_idx {
        let fv = &base.flat_matrix[fi * dim..(fi + 1) * dim];
        let mut neighbors: Vec<(usize, f32)> = Vec::with_capacity(n);
        for (i, sim_slot) in sims_to_focus.iter_mut().enumerate() {
            if i == fi {
                *sim_slot = Some(1.0);
                continue;
            }
            let rv = &base.flat_matrix[i * dim..(i + 1) * dim];
            let sim = dot_f32_unrolled(fv, rv).clamp(-1.0, 1.0);
            *sim_slot = Some(sim);
            neighbors.push((i, sim));
        }
        if neighbors.len() > neighbor_k {
            neighbors.select_nth_unstable_by(neighbor_k, |a, b| {
                b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0))
            });
            neighbors.truncate(neighbor_k);
        }
        neighbors.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        let src_path = &base.items[fi].path;
        edges.reserve(neighbors.len());
        for (ni, sim) in neighbors {
            edges.push(AiVisualMapEdge {
                source_path: src_path.clone(),
                target_path: base.items[ni].path.clone(),
                similarity: sim,
            });
        }
    }

    let points: Vec<AiVisualMapPoint> = base
        .items
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let (x, y) = base.coords[i];
            let primary_hex = f.dominant_colors.first().map(|c| c.hex.clone());
            let ann = annotations.get(&f.path);
            AiVisualMapPoint {
                path: f.path.clone(),
                filename: f.filename.clone(),
                modality: f.modality,
                x,
                y,
                primary_hex,
                dominant_colors: f.dominant_colors.clone(),
                folder: base.parent_folders[i].clone(),
                modified_ts: f.mtime,
                size_bytes: f.size,
                width: f.width,
                height: f.height,
                excerpt: f.excerpt.clone(),
                similarity_to_focus: sims_to_focus[i],
                tags: ann.map(|a| a.tags.clone()).unwrap_or_default(),
                note: ann.and_then(|a| a.note.clone()),
                starred: ann.is_some_and(|a| a.starred),
            }
        })
        .collect();

    AiVisualMapResponse {
        points,
        edges,
        total_candidates: base.total_candidates,
        elapsed_ms: start.elapsed().as_millis() as u64,
    }
}

/// Computes a deterministic 2D semantic constellation map via pure-Rust Power-Iteration PCA,
/// returning canvas-normalized `[0.06, 0.94]` coordinates and optional top-K neighbor edges
/// around `focus_path`.
pub fn compute_visual_map(
    store: &IndexStore,
    req: &AiVisualMapRequest,
) -> Result<AiVisualMapResponse> {
    let start = Instant::now();
    let limit = req.limit.unwrap_or(DEFAULT_MAP_LIMIT).clamp(1, MAX_MAP_LIMIT);
    let neighbor_k = req.neighbor_k.unwrap_or(DEFAULT_NEIGHBOR_K).min(50);
    let focus_path = req
        .focus_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let map_key = MapCacheKey {
        modalities: normalized_modalities_key(&req.modalities),
        folders: normalized_folders_key(&req.folders),
        limit,
    };

    let (pm, generation) = load_primary_matrix_cached(store)?;
    let annotations = store.load_annotations_cached()?;

    // Fast path: reuse cached 2D PCA base coordinates & flat matrix (zero SQLite, zero PCA!).
    let cached_base: Option<Arc<CachedVisualMapBase>> = {
        let mut cache = store.read_cache.lock();
        cache.ensure_generation(generation);
        cache
            .analytics
            .as_ref()
            .and_then(|ac| ac.visual_maps.get(&map_key))
            .map(Arc::clone)
    };

    if let Some(base) = cached_base {
        let focus_missing_due_to_truncation = focus_path.is_some_and(|fp| {
            base.total_candidates > limit && !base.path_to_idx.contains_key(fp)
        });
        if !focus_missing_due_to_truncation {
            let focus_idx = focus_path.and_then(|fp| base.path_to_idx.get(fp).copied());
            return Ok(build_visual_map_response_from_base(
                &base,
                focus_idx,
                neighbor_k,
                &annotations,
                start,
            ));
        }
    }

    // Collect scoped indices from the flat cached primary matrix (zero deep matrix clone!).
    let dim = pm.dim;
    let mut scoped_indices: Vec<usize> = Vec::with_capacity(pm.items.len());
    for (idx, item) in pm.items.iter().enumerate() {
        if matches_scope(&item.path, item.modality, &req.modalities, &req.folders) {
            scoped_indices.push(idx);
        }
    }
    let total_candidates = scoped_indices.len();
    let mut swapped_focus = false;

    if scoped_indices.len() > limit {
        if let Some(fp) = focus_path
            && let Some(pos) = scoped_indices.iter().position(|&i| pm.items[i].path == fp)
            && pos >= limit
        {
            scoped_indices.swap(limit - 1, pos);
            swapped_focus = true;
        }
        scoped_indices.truncate(limit);
    }

    let n = scoped_indices.len();
    let mut items = Vec::with_capacity(n);
    let mut flat_matrix = Vec::with_capacity(n * dim);
    let mut path_to_idx = HashMap::with_capacity(n);
    let mut parent_folders = Vec::with_capacity(n);

    for (out_idx, &src_idx) in scoped_indices.iter().enumerate() {
        let f = pm.items[src_idx].clone();
        path_to_idx.insert(f.path.clone(), out_idx);
        let (folder, _) = parent_folder(&f.path);
        parent_folders.push(folder);
        items.push(f);
        flat_matrix.extend_from_slice(&pm.flat_matrix[src_idx * dim..(src_idx + 1) * dim]);
    }

    let coords = compute_pca_2d_flat(&flat_matrix, n, dim);
    let focus_idx = focus_path.and_then(|fp| path_to_idx.get(fp).copied());

    let base = Arc::new(CachedVisualMapBase {
        total_candidates,
        items,
        flat_matrix,
        dim,
        coords,
        path_to_idx,
        parent_folders,
    });
    let response =
        build_visual_map_response_from_base(&base, focus_idx, neighbor_k, &annotations, start);

    if !swapped_focus {
        let mut cache = store.read_cache.lock();
        if cache.generation == Some(generation) {
            cache
                .analytics
                .get_or_insert_with(Default::default)
                .visual_maps
                .insert(map_key, base);
        }
    }

    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EMBEDDING_DIM;
    use crate::color::hex_to_lab;
    use crate::store::{FileUpsert, SegmentInput};

    fn swatch(hex: &str, ratio: f32) -> DominantColor {
        let (l, a, b) = hex_to_lab(hex).unwrap();
        DominantColor {
            hex: hex.to_string(),
            l,
            a,
            b,
            ratio,
        }
    }

    fn hot_vec(entries: &[(usize, f32)]) -> Vec<f32> {
        let mut v = vec![0.0f32; EMBEDDING_DIM];
        for &(idx, val) in entries {
            v[idx] = val;
        }
        normalize_f32_vec(&v).unwrap()
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_item(
        store: &IndexStore,
        path: &str,
        folder_root: &str,
        modality: FileModality,
        mtime: i64,
        size: u64,
        colors: Vec<DominantColor>,
        excerpt: Option<&str>,
        vec: Option<Vec<f32>>,
    ) {
        let filename = path.rsplit('/').next().unwrap_or(path).to_string();
        store
            .upsert_file_with_segments(
                &FileUpsert {
                    path: path.to_string(),
                    filename,
                    folder_root: folder_root.to_string(),
                    modality,
                    mtime,
                    size,
                    content_hash: None,
                    dominant_colors: colors,
                    width: if modality == FileModality::Image {
                        Some(1024)
                    } else {
                        None
                    },
                    height: if modality == FileModality::Image {
                        Some(1024)
                    } else {
                        None
                    },
                },
                &[SegmentInput {
                    segment_kind: if modality == FileModality::Image {
                        "image".to_string()
                    } else {
                        "text".to_string()
                    },
                    modality,
                    loc: Some(1.0),
                    loc_end: Some(1.0),
                    excerpt: excerpt.map(str::to_string),
                    body_text: excerpt.map(str::to_string),
                    ocr_text: None,
                    vec,
                }],
            )
            .unwrap();
    }

    #[test]
    fn browse_assets_supports_sorting_folder_prefix_color_filter_and_pagination() {
        let store = IndexStore::open_in_memory().unwrap();
        insert_item(
            &store,
            "/lib/brooch/b_gold.jpg",
            "/lib",
            FileModality::Image,
            300,
            1000,
            vec![swatch("#D4A438", 1.0)],
            Some("鎏金胸针"),
            None,
        );
        insert_item(
            &store,
            "/lib/brooch/a_peacock.jpg",
            "/lib",
            FileModality::Image,
            200,
            5000,
            vec![swatch("#1A7F8E", 1.0)],
            Some("孔雀蓝胸针"),
            None,
        );
        insert_item(
            &store,
            "/lib/brooch_extra/c_peacock.jpg",
            "/lib",
            FileModality::Image,
            400,
            2000,
            vec![swatch("#1D8291", 1.0)],
            Some("相似目录"),
            None,
        );
        insert_item(
            &store,
            "/lib/docs/quote.pdf",
            "/lib",
            FileModality::Pdf,
            500,
            9000,
            vec![],
            Some("报价单"),
            None,
        );

        // Sort recent + pagination
        let p1 = browse_assets(
            &store,
            &AiBrowseRequest {
                sort: AiBrowseSort::Recent,
                offset: 0,
                limit: 2,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(p1.total, 4);
        assert!(p1.has_more);
        assert_eq!(p1.hits.len(), 2);
        assert_eq!(p1.hits[0].filename, "quote.pdf");
        assert_eq!(p1.hits[1].filename, "c_peacock.jpg");

        let p2 = browse_assets(
            &store,
            &AiBrowseRequest {
                sort: AiBrowseSort::Recent,
                offset: 2,
                limit: 2,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!p2.has_more);
        assert_eq!(p2.hits[0].filename, "b_gold.jpg");

        // Sort by name
        let by_name = browse_assets(
            &store,
            &AiBrowseRequest {
                sort: AiBrowseSort::Name,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_name.hits[0].filename, "a_peacock.jpg");

        // Sort by size
        let by_size = browse_assets(
            &store,
            &AiBrowseRequest {
                sort: AiBrowseSort::Size,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_size.hits[0].filename, "quote.pdf");
        assert_eq!(by_size.hits[1].filename, "a_peacock.jpg");

        // Folder prefix boundary must NOT match /lib/brooch_extra
        let in_brooch = browse_assets(
            &store,
            &AiBrowseRequest {
                folders: vec!["/lib/brooch".to_string()],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(in_brooch.total, 2);
        assert!(in_brooch.hits.iter().all(|h| !h.path.contains("brooch_extra")));

        // Color filter + modality filter
        let blue_imgs = browse_assets(
            &store,
            &AiBrowseRequest {
                modalities: vec![FileModality::Image],
                color_hex: Some("#1A7F8E".to_string()),
                color_tolerance: Some(12.0),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(blue_imgs.total, 2);
        assert!(
            blue_imgs
                .hits
                .iter()
                .all(|h| h.match_sources.contains(&MatchSource::Color))
        );
    }

    #[test]
    fn library_insights_merges_real_color_cloud_and_resets_failures() {
        let store = IndexStore::open_in_memory().unwrap();
        insert_item(
            &store,
            "/art/enamel/1.jpg",
            "/art",
            FileModality::Image,
            10,
            100,
            vec![swatch("#1A7F8E", 0.7), swatch("#D4A438", 0.3)],
            None,
            Some(hot_vec(&[(0, 1.0)])),
        );
        insert_item(
            &store,
            "/art/enamel/2.jpg",
            "/art",
            FileModality::Image,
            11,
            100,
            // Very close to #1A7F8E (ΔE << 16) -> must merge into 1 color cluster with count=2
            vec![swatch("#1E8493", 1.0)],
            None,
            Some(hot_vec(&[(1, 1.0)])),
        );
        insert_item(
            &store,
            "/art/enamel/3.jpg",
            "/art",
            FileModality::Image,
            12,
            100,
            vec![swatch("#C4372B", 1.0)],
            None,
            None,
        );
        insert_item(
            &store,
            "/art/docs/note.pdf",
            "/art",
            FileModality::Pdf,
            13,
            200,
            vec![],
            Some("说明"),
            None,
        );
        store
            .mark_file_failed(
                "/art/enamel/broken.jpg",
                "/art",
                FileModality::Image,
                14,
                0,
                "decode failed",
            )
            .unwrap();

        let insights = library_insights(&store).unwrap();
        assert_eq!(insights.total_files, 5);
        assert_eq!(insights.indexed_files, 4);
        assert_eq!(insights.failed_files, 1);
        assert_eq!(insights.vector_count, 2);

        assert_eq!(insights.modality_counts[0].modality, FileModality::Image);
        assert_eq!(insights.modality_counts[0].count, 3);
        assert_eq!(insights.modality_counts[1].modality, FileModality::Pdf);
        assert_eq!(insights.modality_counts[1].count, 1);

        assert_eq!(insights.subfolders[0].path, "/art/enamel");
        assert_eq!(insights.subfolders[0].name, "enamel");
        assert_eq!(insights.subfolders[0].count, 3);

        // Top color cloud item should merge the two peacock blues into count=2
        assert_eq!(insights.color_cloud.len(), 3);
        assert_eq!(insights.color_cloud[0].count, 2);
        assert_eq!(insights.color_cloud[0].label, "孔雀蓝");
        assert_eq!(insights.color_cloud[0].sample_paths.len(), 2);

        assert!(insights.color_cloud.iter().any(|c| c.label == "朱砂红"));
        assert!(insights.color_cloud.iter().any(|c| c.label == "鎏金"));

        assert_eq!(insights.recent_failures.len(), 1);
        assert_eq!(insights.recent_failures[0].filename, "broken.jpg");
        assert_eq!(insights.recent_failures[0].error, "decode failed");

        // One-click retry resets failed rows to pending
        let reset = store.reset_failed_files().unwrap();
        assert_eq!(reset, 1);
        let after = store.stats().unwrap();
        assert_eq!(after.failed_files, 0);
        assert_eq!(after.pending_files, 1);
    }

    #[test]
    fn chinese_hue_labels_match_core_enamel_palette() {
        for (hex, expected) in [
            ("#1A7F8E", "孔雀蓝"),
            ("#1E2F54", "藏青"),
            ("#D4A438", "鎏金"),
            ("#1F7A52", "祖母绿"),
            ("#C4372B", "朱砂红"),
            ("#E58880", "珊瑚粉"),
            ("#F2F1EC", "瓷白"),
            ("#1A1A1D", "墨黑"),
            ("#8F5A2A", "琥珀棕"),
        ] {
            let (l, a, b) = hex_to_lab(hex).unwrap();
            assert_eq!(chinese_hue_label(l, a, b), expected, "mismatch for {hex}");
        }
    }

    #[test]
    fn cluster_similar_files_groups_enamel_series_and_separates_unrelated() {
        let store = IndexStore::open_in_memory().unwrap();
        // Series A: butterfly hairpin (3 very similar vectors + shared filename prefix)
        for (i, w) in [0.18f32, 0.22, 0.15].iter().enumerate() {
            insert_item(
                &store,
                &format!("/series/蝶恋花发簪_0{}.jpg", i + 1),
                "/series",
                FileModality::Image,
                100 + i as i64,
                500,
                vec![swatch("#1A7F8E", 0.8), swatch("#D4A438", 0.2)],
                None,
                Some(hot_vec(&[(0, 1.0), (1, *w)])),
            );
        }
        // Series B: cinnabar brooch (2 very similar vectors)
        insert_item(
            &store,
            "/series/红釉胸针_A.jpg",
            "/series",
            FileModality::Image,
            200,
            500,
            vec![swatch("#C4372B", 1.0)],
            None,
            Some(hot_vec(&[(40, 1.0), (41, 0.10)])),
        );
        insert_item(
            &store,
            "/series/红釉胸针_B.jpg",
            "/series",
            FileModality::Image,
            201,
            500,
            vec![swatch("#C83B2E", 1.0)],
            None,
            Some(hot_vec(&[(40, 1.0), (41, 0.14)])),
        );
        // Unrelated singleton
        insert_item(
            &store,
            "/series/绿度母唐卡.jpg",
            "/series",
            FileModality::Image,
            300,
            500,
            vec![swatch("#1F7A52", 1.0)],
            None,
            Some(hot_vec(&[(120, 1.0)])),
        );

        let res = cluster_similar_files(
            &store,
            &AiClusterRequest {
                threshold: Some(0.85),
                min_size: Some(2),
                max_clusters: Some(10),
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(res.total_evaluated_files, 6);
        assert_eq!(res.total_clustered_files, 5);
        assert_eq!(res.clusters.len(), 2);

        // Largest cluster comes first
        assert_eq!(res.clusters[0].members.len(), 3);
        assert!(res.clusters[0].title.contains("蝶恋花发簪"));
        assert!(res.clusters[0].avg_similarity > 0.95);
        assert!(!res.clusters[0].dominant_colors.is_empty());

        assert_eq!(res.clusters[1].members.len(), 2);
        assert!(res.clusters[1].title.contains("红釉胸针"));
        assert!(
            res.clusters
                .iter()
                .flat_map(|c| c.members.iter())
                .all(|m| m.filename != "绿度母唐卡.jpg")
        );
    }

    #[test]
    fn compute_visual_map_handles_edge_cases_deterministically_with_focus_edges() {
        let store = IndexStore::open_in_memory().unwrap();

        // 0 vectors
        let empty = compute_visual_map(&store, &AiVisualMapRequest::default()).unwrap();
        assert!(empty.points.is_empty());
        assert!(empty.edges.is_empty());
        assert_eq!(empty.total_candidates, 0);

        // 1 vector
        insert_item(
            &store,
            "/map/one.jpg",
            "/map",
            FileModality::Image,
            1,
            10,
            vec![swatch("#1A7F8E", 1.0)],
            None,
            Some(hot_vec(&[(0, 1.0)])),
        );
        let one = compute_visual_map(&store, &AiVisualMapRequest::default()).unwrap();
        assert_eq!(one.points.len(), 1);
        assert_eq!((one.points[0].x, one.points[0].y), (0.5, 0.5));
        assert_eq!(one.points[0].primary_hex.as_deref(), Some("#1A7F8E"));

        // 2 vectors
        insert_item(
            &store,
            "/map/two.jpg",
            "/map",
            FileModality::Image,
            2,
            10,
            vec![swatch("#C4372B", 1.0)],
            None,
            Some(hot_vec(&[(10, 1.0)])),
        );
        let two = compute_visual_map(&store, &AiVisualMapRequest::default()).unwrap();
        assert_eq!(two.points.len(), 2);
        assert!(two.points.iter().all(|p| p.x.is_finite() && p.y.is_finite()));
        assert!((two.points[0].x - two.points[1].x).abs() > 0.4);

        // Collinear vectors must never produce NaN/Inf
        let collinear = vec![
            hot_vec(&[(0, 1.0)]),
            hot_vec(&[(0, 1.0)]),
            hot_vec(&[(0, 1.0)]),
        ];
        let col_coords = compute_pca_2d(&collinear);
        assert!(col_coords.iter().all(|&(x, y)| x.is_finite() && y.is_finite()));

        // Many vectors across distinct directions + focus edges
        insert_item(
            &store,
            "/map/three.jpg",
            "/map",
            FileModality::Image,
            3,
            10,
            vec![swatch("#1D8291", 1.0)],
            None,
            Some(hot_vec(&[(0, 0.96), (2, 0.28)])),
        );
        insert_item(
            &store,
            "/map/four.jpg",
            "/map",
            FileModality::Image,
            4,
            10,
            vec![swatch("#D4A438", 1.0)],
            None,
            Some(hot_vec(&[(25, 1.0)])),
        );
        insert_item(
            &store,
            "/map/five.jpg",
            "/map",
            FileModality::Image,
            5,
            10,
            vec![swatch("#1F7A52", 1.0)],
            None,
            Some(hot_vec(&[(50, 1.0)])),
        );

        let req = AiVisualMapRequest {
            focus_path: Some("/map/one.jpg".to_string()),
            neighbor_k: Some(2),
            limit: Some(10),
            ..Default::default()
        };
        let r1 = compute_visual_map(&store, &req).unwrap();
        let r2 = compute_visual_map(&store, &req).unwrap();

        assert_eq!(r1.points.len(), 5);
        assert_eq!(r1.total_candidates, 5);
        for p in &r1.points {
            assert!(p.x.is_finite() && p.y.is_finite());
            assert!((0.06..=0.94).contains(&p.x), "x out of range: {}", p.x);
            assert!((0.06..=0.94).contains(&p.y), "y out of range: {}", p.y);
            assert!(p.similarity_to_focus.is_some());
        }
        // Determinism
        for (a, b) in r1.points.iter().zip(r2.points.iter()) {
            assert_eq!(a.path, b.path);
            assert!((a.x - b.x).abs() < 1e-6);
            assert!((a.y - b.y).abs() < 1e-6);
        }

        // Top neighbor to /map/one.jpg MUST be /map/three.jpg (cos ≈ 0.96)
        assert_eq!(r1.edges.len(), 2);
        assert_eq!(r1.edges[0].source_path, "/map/one.jpg");
        assert_eq!(r1.edges[0].target_path, "/map/three.jpg");
        assert!(r1.edges[0].similarity > 0.94);

        // Even with limit=2, focus_path outside top-2 mtime is preserved
        let truncated = compute_visual_map(
            &store,
            &AiVisualMapRequest {
                focus_path: Some("/map/one.jpg".to_string()),
                neighbor_k: Some(1),
                limit: Some(2),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(truncated.total_candidates, 5);
        assert_eq!(truncated.points.len(), 2);
        assert!(truncated.points.iter().any(|p| p.path == "/map/one.jpg"));
    }

    #[test]
    fn color_cloud_caps_neutrals_and_surfaces_vivid_enamel_colors() {
        let store = IndexStore::open_in_memory().unwrap();
        // 30 neutral-heavy files across 4 neutral shades (should be capped to max 3 neutrals).
        for i in 0..30usize {
            let hex = match i % 4 {
                0 => "#1A1A1D", // 墨黑
                1 => "#4A4E54", // 炭灰
                2 => "#9BA0A6", // 银灰
                _ => "#F2F1EC", // 瓷白
            };
            insert_item(
                &store,
                &format!("/lib/neutral_{i}.jpg"),
                "/lib",
                FileModality::Image,
                100 + i as i64,
                100,
                vec![swatch(hex, 1.0)],
                None,
                None,
            );
        }
        // 5 vivid enamel hues (2 files each) that must NOT be crowded out by neutrals.
        for (idx, hex) in [
            "#1A7F8E", // 孔雀蓝
            "#1F7A52", // 祖母绿
            "#C4372B", // 朱砂红
            "#D4A438", // 鎏金
            "#7B4FA3", // 紫罗兰
        ]
        .iter()
        .enumerate()
        {
            for k in 0..2 {
                insert_item(
                    &store,
                    &format!("/lib/enamel_{idx}_{k}.jpg"),
                    "/lib",
                    FileModality::Image,
                    200 + (idx * 2 + k) as i64,
                    100,
                    vec![swatch(hex, 1.0)],
                    None,
                    None,
                );
            }
        }

        let insights = library_insights(&store).unwrap();
        let neutral_count = insights
            .color_cloud
            .iter()
            .filter(|c| c.a.hypot(c.b) < COLOR_CLOUD_CHROMA_MIN)
            .count();
        let chromatic_labels: Vec<&str> = insights
            .color_cloud
            .iter()
            .filter(|c| c.a.hypot(c.b) >= COLOR_CLOUD_CHROMA_MIN)
            .map(|c| c.label.as_str())
            .collect();

        assert!(neutral_count <= MAX_NEUTRAL_CLOUD_ITEMS, "got {neutral_count} neutrals");
        assert!(insights.color_cloud.len() <= MAX_COLOR_CLOUD_ITEMS);
        for expected in ["孔雀蓝", "祖母绿", "朱砂红", "鎏金", "紫罗兰"] {
            assert!(
                chromatic_labels.contains(&expected),
                "missing vivid hue {expected} in {chromatic_labels:?}"
            );
        }
    }

    #[test]
    fn contextual_subfolders_and_smart_cluster_titles() {
        let store = IndexStore::open_in_memory().unwrap();
        // Internal artifact folder has MORE files (5) than real content folder (3)
        for i in 0..5usize {
            insert_item(
                &store,
                &format!("/图片/手机端手册/_shots/s_{i}.png"),
                "/图片",
                FileModality::Image,
                10 + i as i64,
                100,
                vec![],
                None,
                None,
            );
        }
        // Generic leaf folder under 视频
        insert_item(
            &store,
            "/图片/视频/用所选项目新建的文件夹/clip.mp4",
            "/图片",
            FileModality::Video,
            20,
            100,
            vec![],
            None,
            None,
        );
        // Real content folder 军舰 with generic IMG_ filenames
        for i in 0..3usize {
            insert_item(
                &store,
                &format!("/图片/军舰/IMG_00{i}.jpg"),
                "/图片",
                FileModality::Image,
                30 + i as i64,
                100,
                vec![swatch("#1E2F54", 1.0)],
                None,
                Some(hot_vec(&[(5, 1.0), (6, 0.05 * i as f32)])),
            );
        }
        // Cross-folder items sharing domain keyword 度母
        insert_item(
            &store,
            "/图片/A/新款绿度母.jpg",
            "/图片",
            FileModality::Image,
            40,
            100,
            vec![swatch("#D4A438", 1.0)],
            None,
            Some(hot_vec(&[(25, 1.0), (26, 0.05)])),
        );
        insert_item(
            &store,
            "/图片/B/收藏级度母画.jpg",
            "/图片",
            FileModality::Image,
            41,
            100,
            vec![swatch("#D4A438", 1.0)],
            None,
            Some(hot_vec(&[(25, 1.0), (26, 0.08)])),
        );

        let insights = library_insights(&store).unwrap();
        // Normal folder 军舰 must rank ahead of internal _shots folder!
        assert_eq!(insights.subfolders[0].name, "军舰");
        let shots = insights
            .subfolders
            .iter()
            .find(|s| s.path.ends_with("/_shots"))
            .unwrap();
        assert_eq!(shots.name, "手机端手册/_shots");
        let generic_vid = insights
            .subfolders
            .iter()
            .find(|s| s.path.contains("用所选项目新建的文件夹"))
            .unwrap();
        assert_eq!(generic_vid.name, "视频/用所选项目新建的文件夹");

        let clusters = cluster_similar_files(
            &store,
            &AiClusterRequest {
                threshold: Some(0.85),
                min_size: Some(2),
                max_clusters: Some(10),
                ..Default::default()
            },
        )
        .unwrap();
        let titles: Vec<&str> = clusters.clusters.iter().map(|c| c.title.as_str()).collect();
        assert!(
            titles.iter().any(|t| *t == "军舰 · 藏青系列"),
            "expected subfolder title, got: {titles:?}"
        );
        assert!(
            titles.iter().any(|t| *t == "度母 · 鎏金系列"),
            "expected keyword title, got: {titles:?}"
        );
    }
}
