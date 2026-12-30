use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelMirror {
    #[default]
    Huggingface,
    HfMirror,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileModality {
    Image,
    Document,
    Pdf,
    Audio,
    Video,
    Code,
    WebClip,
}

impl FileModality {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Document => "document",
            Self::Pdf => "pdf",
            Self::Audio => "audio",
            Self::Video => "video",
            Self::Code => "code",
            Self::WebClip => "web_clip",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "image" => Self::Image,
            "document" => Self::Document,
            "pdf" => Self::Pdf,
            "audio" => Self::Audio,
            "video" => Self::Video,
            "code" => Self::Code,
            "web_clip" => Self::WebClip,
            _ => Self::Document,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchSource {
    Semantic,
    Keyword,
    Ocr,
    VisualSimilar,
    Color,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DominantColor {
    pub hex: String,
    pub l: f32,
    pub a: f32,
    pub b: f32,
    pub ratio: f32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AiConfig {
    pub enabled: bool,
    pub mirror: ModelMirror,
    pub custom_llama_path: Option<String>,
    pub indexed_folders: Vec<String>,
    pub excluded_patterns: Vec<String>,
    pub code_folders: Vec<String>,
    pub enable_ocr: bool,
    pub enable_media_audio_video: bool,
    pub auto_watch_folders: bool,
    pub mrl_dim: u16,
    pub idle_unload_secs: u64,
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mirror: ModelMirror::Huggingface,
            custom_llama_path: None,
            indexed_folders: Vec::new(),
            excluded_patterns: Vec::new(),
            code_folders: Vec::new(),
            enable_ocr: true,
            enable_media_audio_video: true,
            auto_watch_folders: true,
            mrl_dim: 768,
            idle_unload_secs: 120,
        }
    }
}

impl AiConfig {
    pub fn sanitized(mut self) -> Self {
        self.mrl_dim = normalize_mrl_dim(self.mrl_dim);
        if self.idle_unload_secs == 0 {
            self.idle_unload_secs = 120;
        }
        self
    }
}

/// Normalizes an MRL dimension request to one of the supported values: 768, 512, or 256.
pub fn normalize_mrl_dim(dim: u16) -> u16 {
    match dim {
        256 | 512 | 768 => dim,
        d if d < 384 => 256,
        d if d < 640 => 512,
        _ => 768,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AiSearchRequest {
    pub query: String,
    pub modalities: Vec<FileModality>,
    pub folders: Vec<String>,
    pub color_hex: Option<String>,
    pub color_tolerance: Option<f32>,
    pub similar_to_path: Option<String>,
    pub query_image_base64: Option<String>,
    pub code_only: bool,
    pub tag: Option<String>,
    pub starred_only: bool,
    pub mrl_dim: Option<u16>,
    pub limit: usize,
}

impl Default for AiSearchRequest {
    fn default() -> Self {
        Self {
            query: String::new(),
            modalities: Vec::new(),
            folders: Vec::new(),
            color_hex: None,
            color_tolerance: None,
            similar_to_path: None,
            query_image_base64: None,
            code_only: false,
            tag: None,
            starred_only: false,
            mrl_dim: None,
            limit: 50,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiSearchHit {
    pub path: String,
    pub filename: String,
    pub modality: FileModality,
    pub score: f32,
    pub z_score: Option<f32>,
    pub cosine: Option<f32>,
    pub match_sources: Vec<MatchSource>,
    pub excerpt: Option<String>,
    pub loc: Option<f64>,
    pub loc_end: Option<f64>,
    pub dominant_colors: Vec<DominantColor>,
    pub modified_ts: i64,
    pub size_bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub starred: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiSearchResponse {
    pub hits: Vec<AiSearchHit>,
    #[serde(default)]
    pub strong_count: usize,
    #[serde(default)]
    pub matched_terms: Vec<String>,
    pub elapsed_ms: u64,
    pub embed_ms: u64,
    pub search_ms: u64,
    pub used_semantic: bool,
    pub used_keyword: bool,
    pub total_vectors: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct FileAnnotation {
    pub path: String,
    pub tags: Vec<String>,
    pub note: Option<String>,
    pub starred: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TagCount {
    pub tag: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct FolderIndexSummary {
    pub path: String,
    pub total_files: usize,
    pub indexed_files: usize,
    pub pending_files: usize,
    pub failed_files: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct IndexStats {
    pub total_files: usize,
    pub indexed_files: usize,
    pub pending_files: usize,
    pub failed_files: usize,
    pub vector_count: usize,
    pub db_size_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiBrowseSort {
    #[default]
    Recent,
    Name,
    Size,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AiBrowseRequest {
    pub modalities: Vec<FileModality>,
    pub folders: Vec<String>,
    pub color_hex: Option<String>,
    pub color_tolerance: Option<f32>,
    pub tag: Option<String>,
    pub starred_only: bool,
    pub sort: AiBrowseSort,
    pub offset: usize,
    pub limit: usize,
}

impl Default for AiBrowseRequest {
    fn default() -> Self {
        Self {
            modalities: Vec::new(),
            folders: Vec::new(),
            color_hex: None,
            color_tolerance: None,
            tag: None,
            starred_only: false,
            sort: AiBrowseSort::Recent,
            offset: 0,
            limit: 60,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiBrowseResponse {
    pub hits: Vec<AiSearchHit>,
    pub total: usize,
    pub has_more: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModalityCount {
    pub modality: FileModality,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ColorCloudItem {
    pub hex: String,
    pub label: String,
    pub l: f32,
    pub a: f32,
    pub b: f32,
    pub count: usize,
    pub sample_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubfolderCount {
    pub path: String,
    pub name: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailedFileItem {
    pub path: String,
    pub filename: String,
    pub modality: FileModality,
    pub error: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiLibraryInsights {
    pub total_files: usize,
    pub indexed_files: usize,
    pub failed_files: usize,
    pub vector_count: usize,
    pub modality_counts: Vec<ModalityCount>,
    pub color_cloud: Vec<ColorCloudItem>,
    pub subfolders: Vec<SubfolderCount>,
    pub recent_failures: Vec<FailedFileItem>,
    #[serde(default)]
    pub top_tags: Vec<TagCount>,
    #[serde(default)]
    pub starred_count: usize,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AiClusterRequest {
    pub threshold: Option<f32>,
    pub min_size: Option<usize>,
    pub max_clusters: Option<usize>,
    pub modalities: Vec<FileModality>,
    pub folders: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiSimilarCluster {
    pub id: String,
    pub title: String,
    pub avg_similarity: f32,
    pub dominant_colors: Vec<DominantColor>,
    pub members: Vec<AiSearchHit>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiClustersResponse {
    pub clusters: Vec<AiSimilarCluster>,
    pub total_clustered_files: usize,
    pub total_evaluated_files: usize,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AiVisualMapRequest {
    pub modalities: Vec<FileModality>,
    pub folders: Vec<String>,
    pub limit: Option<usize>,
    pub focus_path: Option<String>,
    pub neighbor_k: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiVisualMapPoint {
    pub path: String,
    pub filename: String,
    pub modality: FileModality,
    pub x: f32,
    pub y: f32,
    pub primary_hex: Option<String>,
    pub dominant_colors: Vec<DominantColor>,
    pub folder: String,
    pub modified_ts: i64,
    pub size_bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub excerpt: Option<String>,
    pub similarity_to_focus: Option<f32>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub starred: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiVisualMapEdge {
    pub source_path: String,
    pub target_path: String,
    pub similarity: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiVisualMapResponse {
    pub points: Vec<AiVisualMapPoint>,
    pub edges: Vec<AiVisualMapEdge>,
    pub total_candidates: usize,
    pub elapsed_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_serde_contract_uses_snake_case_and_safe_defaults() {
        let cfg: AiConfig = serde_json::from_str("{}").unwrap();
        assert!(!cfg.enabled);
        assert_eq!(cfg.mirror, ModelMirror::Huggingface);
        assert!(cfg.enable_ocr);
        assert!(cfg.enable_media_audio_video);
        assert_eq!(cfg.mrl_dim, 768);
        assert_eq!(cfg.idle_unload_secs, 120);

        assert_eq!(serde_json::to_string(&ModelMirror::HfMirror).unwrap(), "\"hf_mirror\"");
        assert_eq!(serde_json::to_string(&FileModality::WebClip).unwrap(), "\"web_clip\"");
        assert_eq!(serde_json::to_string(&MatchSource::VisualSimilar).unwrap(), "\"visual_similar\"");
        assert_eq!(serde_json::to_string(&AiBrowseSort::Recent).unwrap(), "\"recent\"");
        assert_eq!(serde_json::to_string(&AiBrowseSort::Name).unwrap(), "\"name\"");
        assert_eq!(serde_json::to_string(&AiBrowseSort::Size).unwrap(), "\"size\"");

        let browse: AiBrowseRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(browse.sort, AiBrowseSort::Recent);
        assert_eq!(browse.limit, 60);

        assert_eq!(normalize_mrl_dim(128), 256);
        assert_eq!(normalize_mrl_dim(512), 512);
        assert_eq!(normalize_mrl_dim(768), 768);
        assert_eq!(normalize_mrl_dim(1024), 768);
    }
}
