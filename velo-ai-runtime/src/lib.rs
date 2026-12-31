//! Optional local multimodal AI runtime & orchestration crate for Velo 2.0.
//!
//! Responsibilities:
//! - Resumable, SHA-256-verified Q8_0 model downloads for Google EmbeddingGemma 2 (`models`)
//! - On-demand `llama-server` process lifecycle & embedding client (`llama`)
//! - macOS Vision OCR, PDFKit page text/image extraction, and `ffmpeg` media helpers (`media_tools`)
//! - Pause/resume/cancel throttled background indexing controller (`worker`)

pub mod llama;
pub mod media_tools;
pub mod models;
pub mod worker;

pub use llama::{
    DEFAULT_IMAGE_TOKEN_BUDGET, EMBEDDING_DIM, EmbedderBackend, IMAGE_PATCH_ALIGN,
    IMAGE_TOKEN_BUDGETS, LlamaRuntime, LlamaServerInfo, RuntimeMode, build_llama_server_args,
    compute_gemma4_image_size, detect_llama_server, detect_llama_server_with_app_bin,
    find_free_localhost_port, format_code_query, format_document, format_search_query,
    l2_normalize_checked, parse_embedding_response, resize_for_embeddinggemma,
    resize_image_with_default_budget, snap_token_budget,
};
pub use media_tools::{
    AudioWindow, DEFAULT_AUDIO_WINDOW_SECS, DEFAULT_VIDEO_KEYFRAME_INTERVAL_SECS, PdfPageContent,
    SCANNED_PDF_TEXT_THRESHOLD, VideoKeyframe, VisionOcrSession, detect_ffmpeg,
    extract_audio_windows, extract_image_ocr_text, extract_image_ocr_text_with_timeout,
    extract_legacy_doc_text, extract_pdf_pages, extract_pdf_pages_with_options,
    extract_video_keyframes,
};
pub use models::{
    DownloadProgress, HF_REPO_ID, HF_REVISION, ImportModelsReport, MMPROJ_BYTES, MMPROJ_FILENAME,
    MMPROJ_SHA256, MMPROJ_SPEC, ModelInspection, ModelMirror, ModelSpec, TEXT_MODEL_BYTES,
    TEXT_MODEL_FILENAME, TEXT_MODEL_SHA256, TEXT_MODEL_SPEC, delete_models, download_models,
    download_specs_from_base, find_in_hf_cache, find_in_hf_cache_under, import_model_files,
    import_model_files_with_specs, inspect_models, sha256_file,
};
pub use worker::{IndexProgressSnapshot, IndexWorkSink, IndexWorkerControl};
