pub mod cjk;
pub mod color;
pub mod extractors;
pub mod searcher;
pub mod store;
pub mod types;

pub const EMBEDDING_DIM: usize = 768;
pub const VALID_MRL_DIMS: [u16; 3] = [768, 512, 256];

pub use cjk::{build_fts_query, tokenize_for_fts};
pub use color::{
    delta_e_lab, extract_dominant_colors_from_bytes, extract_dominant_colors_from_image,
    extract_dominant_colors_from_path, hex_to_lab, hex_to_rgb, image_dimensions,
    matches_color_filter, rgb_to_lab,
};
pub use extractors::{
    DiscoveredFile, TextChunk, chunk_text, classify_path, extract_docx_text, extract_office_text,
    extract_pptx_text, extract_text_file, extract_webloc_text, extract_xlsx_text,
    format_document_for_embedding, is_numeric_dump, scan_folders, sha256_file_bounded,
    should_skip_path, strip_html_tags,
};
pub use searcher::{HybridSearcher, cosine_similarity_f16, truncate_and_renormalize, z_scores};
pub use store::{
    FileRecord, FileUpsert, FtsHit, IndexStore, SegmentInput, SegmentMeta, decode_vec_f16,
    decode_vec_f16_to_f32, encode_vec_f16,
};
pub use types::{
    AiConfig, AiSearchHit, AiSearchRequest, AiSearchResponse, DominantColor, FileModality,
    FolderIndexSummary, IndexStats, MatchSource, ModelMirror, normalize_mrl_dim,
};
