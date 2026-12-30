//! Tauri v2 backend bridge for **Velo 2.0's optional AI Multimodal Add-on**.
//!
//! # Architecture & Zero-Overhead Default-OFF Contract
//! - `AiModuleState` defaults to `config.enabled == false`.
//! - While disabled, it holds only `AiConfig` (~200 bytes), path constants, and
//!   lightweight atomic/mutex shells in memory: it does NOT open SQLite, does
//!   NOT load vectors, does NOT spawn threads, and does NOT probe or launch
//!   `llama-server`.
//! - All persistent data lives under `~/Library/Application Support/com.velo.search/ai/`:
//!   - `config.json` (created atomically on first write / enable)
//!   - `models/` (EmbeddingGemma 2 Q8_0 GGUF + optional mmproj)
//!   - `index.sqlite` (WAL SQLite index + FTS5 + fp16 vectors)
//! - App exit hook: call `state.shutdown_on_app_exit()` from `lib.rs` `RunEvent::Exit`
//!   / `RunEvent::ExitRequested` so no orphan `llama-server` survives exit.

use anyhow::{Context, Result as AnyResult, anyhow};
use base64::{Engine as _, engine::general_purpose};
use crossbeam_channel::bounded;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSModalResponseOK, NSOpenPanel, NSPasteboard, NSPasteboardTypePNG, NSPasteboardTypeTIFF,
};
use parking_lot::{Condvar, Mutex, RwLock};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, State};
use tracing::{error, info, warn};
use velo_ai::{
    analytics::{browse_assets, cluster_similar_files, compute_visual_map, library_insights},
    color::{extract_dominant_colors_from_bytes, extract_dominant_colors_from_path, image_dimensions},
    extractors::{
        DiscoveredFile, chunk_text, extract_text_file, scan_folders, sha256_file_bounded,
    },
    searcher::HybridSearcher,
    store::{FileUpsert, IndexStore, SegmentInput},
    types::{
        AiBrowseRequest, AiBrowseResponse, AiClusterRequest, AiClustersResponse, AiConfig,
        AiLibraryInsights, AiSearchRequest, AiSearchResponse, AiVisualMapRequest,
        AiVisualMapResponse, DominantColor, FileAnnotation, FileModality, FolderIndexSummary,
        IndexStats, ModelMirror, TagCount,
    },
};
use velo_ai_runtime::{
    llama::{
        EmbedderBackend, LlamaRuntime, LlamaServerInfo, RuntimeMode,
        detect_llama_server_with_app_bin,
    },
    media_tools::{
        DEFAULT_AUDIO_WINDOW_SECS, DEFAULT_VIDEO_KEYFRAME_INTERVAL_SECS, VisionOcrSession,
        extract_audio_windows, extract_legacy_doc_text, extract_pdf_pages, extract_video_keyframes,
    },
    models::{
        ModelMirror as RuntimeModelMirror, delete_models, download_models, import_model_files,
        inspect_models,
    },
    worker::{IndexProgressSnapshot, IndexWorkSink, IndexWorkerControl},
};

const AI_APP_DIR_SUFFIX: &str = "Library/Application Support/com.velo.search/ai";
const CONFIG_FILE_NAME: &str = "config.json";
const MODELS_DIR_NAME: &str = "models";
const INDEX_DB_FILE_NAME: &str = "index.sqlite";
const BIN_DIR_NAME: &str = "bin";

const EVENT_DOWNLOAD_PROGRESS: &str = "ai:download_progress";
const EVENT_INDEX_PROGRESS: &str = "ai:index_progress";

const MAX_CLIPBOARD_IMAGE_BYTES: usize = 25 * 1024 * 1024;
const MAX_INDEX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TEXT_EXTRACT_BYTES: usize = 2 * 1024 * 1024;
const MAX_HASH_BYTES: usize = 4 * 1024 * 1024;
const MAX_PDF_PAGES: usize = 60;
const MAX_AUDIO_WINDOWS: usize = 20;
const MAX_VIDEO_KEYFRAMES: usize = 24;
const MAX_VIDEO_AUDIO_WINDOWS: usize = 10;
const EXCERPT_MAX_CHARS: usize = 240;

const DEFAULT_SEARCH_LIMIT: usize = 40;
const MIN_IDLE_UNLOAD_SECS: u64 = 15;
const MAX_IDLE_UNLOAD_SECS: u64 = 3600;
const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(10);
const INDEX_FILE_THROTTLE: Duration = Duration::from_millis(15);

#[derive(Debug, Clone)]
pub struct AiPaths {
    pub config_path: PathBuf,
    pub models_dir: PathBuf,
    pub index_db_path: PathBuf,
    pub app_bin_dir: PathBuf,
}

impl AiPaths {
    pub fn default_paths() -> Self {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        let root_dir = home.join(AI_APP_DIR_SUFFIX);
        Self::from_root(root_dir)
    }

    pub fn from_root(root_dir: PathBuf) -> Self {
        Self {
            config_path: root_dir.join(CONFIG_FILE_NAME),
            models_dir: root_dir.join(MODELS_DIR_NAME),
            index_db_path: root_dir.join(INDEX_DB_FILE_NAME),
            app_bin_dir: root_dir.join(BIN_DIR_NAME),
        }
    }
}

/// Status payload matching the frontend `AiModuleStatus` contract (`snake_case`).
#[derive(Debug, Clone, Serialize)]
pub struct AiModuleStatus {
    pub enabled: bool,
    pub text_model_ready: bool,
    pub media_model_ready: bool,
    pub text_model_bytes: u64,
    pub media_model_bytes: u64,
    pub llama_server_found: bool,
    pub llama_server_path: Option<String>,
    pub llama_server_version: Option<String>,
    /// Serialized strictly as `"stopped" | "query_text" | "multimodal"`.
    pub runtime_mode: &'static str,
    pub is_downloading: bool,
    pub is_indexing: bool,
    pub is_paused: bool,
    pub current_file: Option<String>,
    pub stats: IndexStats,
    pub folders: Vec<FolderIndexSummary>,
}

/// Heavy runtime resources; strictly `None` while AI is disabled.
struct ActiveAiRuntime {
    store: Option<Arc<IndexStore>>,
    searcher: Option<Arc<HybridSearcher>>,
    llama: Option<Arc<LlamaRuntime>>,
    llama_info_cache: Option<(Option<String>, LlamaServerInfo)>,
    last_activity: Instant,
}

impl ActiveAiRuntime {
    fn new() -> Self {
        Self {
            store: None,
            searcher: None,
            llama: None,
            llama_info_cache: None,
            last_activity: Instant::now(),
        }
    }

    fn touch(&mut self) {
        self.last_activity = Instant::now();
    }

    fn runtime_mode(&self) -> RuntimeMode {
        self.llama
            .as_deref()
            .map(LlamaRuntime::mode)
            .unwrap_or(RuntimeMode::Stopped)
    }

    fn ensure_store(&mut self, db_path: &Path) -> Result<Arc<IndexStore>, String> {
        if let Some(store) = self.store.as_ref() {
            return Ok(Arc::clone(store));
        }
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create AI index directory: {e}"))?;
        }
        let store = IndexStore::open(db_path)
            .map_err(|e| format!("Failed to open AI index database: {e}"))?;
        let arc = Arc::new(store);
        self.store = Some(Arc::clone(&arc));
        Ok(arc)
    }

    fn ensure_searcher(&mut self, db_path: &Path) -> Result<Arc<HybridSearcher>, String> {
        if let Some(searcher) = self.searcher.as_ref() {
            return Ok(Arc::clone(searcher));
        }
        let store = self.ensure_store(db_path)?;
        let searcher = Arc::new(HybridSearcher::new(store));
        self.searcher = Some(Arc::clone(&searcher));
        Ok(searcher)
    }

    fn ensure_llama(
        &mut self,
        paths: &AiPaths,
        custom_llama_path: Option<String>,
    ) -> Arc<LlamaRuntime> {
        if let Some(llama) = self.llama.as_ref() {
            llama.set_custom_llama_path(custom_llama_path);
            return Arc::clone(llama);
        }
        let rt = Arc::new(LlamaRuntime::with_app_bin_dir(
            paths.models_dir.clone(),
            custom_llama_path,
            Some(paths.app_bin_dir.clone()),
        ));
        self.llama = Some(Arc::clone(&rt));
        rt
    }

    fn detect_llama_cached(
        &mut self,
        paths: &AiPaths,
        custom_path: Option<&str>,
    ) -> LlamaServerInfo {
        let key = custom_path.map(|s| s.to_string());
        if let Some((cached_key, cached_info)) = self.llama_info_cache.as_ref()
            && *cached_key == key
        {
            return cached_info.clone();
        }
        let detected = detect_llama_server_with_app_bin(custom_path, Some(&paths.app_bin_dir));
        self.llama_info_cache = Some((key, detected.clone()));
        detected
    }

    fn shutdown_llama(&mut self) {
        if let Some(llama) = self.llama.as_ref() {
            llama.shutdown();
        }
    }

    fn release_vectors(&mut self) {
        if let Some(searcher) = self.searcher.as_ref() {
            searcher.release_vectors();
        }
    }

    fn unload_heavy_buffers(&mut self) {
        if let Some(llama) = self.llama.take() {
            // Permanently terminate so any in-flight worker still holding an Arc clone
            // cannot respawn `llama-server` after disable or app exit.
            llama.terminate();
        }
        self.release_vectors();
    }

    fn has_loaded_resources(&self) -> bool {
        let llama_running = self
            .llama
            .as_ref()
            .is_some_and(|l| l.mode() != RuntimeMode::Stopped);
        let vectors_loaded = self.searcher.as_ref().is_some_and(|s| s.vectors_loaded());
        llama_running || vectors_loaded
    }
}

struct AiModuleInner {
    paths: AiPaths,
    config: RwLock<AiConfig>,
    runtime: Mutex<Option<ActiveAiRuntime>>,
    // Download state
    is_downloading: AtomicBool,
    download_cancel: Mutex<Option<Arc<AtomicBool>>>,
    // Indexing state
    is_indexing: AtomicBool,
    index_control: Mutex<Option<Arc<IndexWorkerControl>>>,
    current_file: Mutex<Option<String>>,
    // Idle reaper wakeup
    reaper_running: AtomicBool,
    reaper_stop: AtomicBool,
    reaper_cv: (Mutex<bool>, Condvar),
    // Lightweight debounced auto-sync watcher (strictly opt-in; never spawned when disabled)
    watcher_running: AtomicBool,
    watcher_stop: AtomicBool,
    watcher_cv: (Mutex<bool>, Condvar),
}

/// Shared Tauri-managed state for the optional AI module.
///
/// Cloning is cheap (single `Arc` bump) and safe across threads.
#[derive(Clone)]
pub struct AiModuleState(Arc<AiModuleInner>);

impl Default for AiModuleState {
    fn default() -> Self {
        Self::new()
    }
}

impl AiModuleState {
    /// Creates a strictly lazy, default-OFF state.
    ///
    /// Only checks whether `config.json` already exists; never creates folders,
    /// opens SQLite, loads vectors, spawns threads, or probes `llama-server`.
    pub fn new() -> Self {
        Self::with_paths(AiPaths::default_paths())
    }

    pub fn with_paths(paths: AiPaths) -> Self {
        let config = load_config_if_exists(&paths.config_path);
        Self(Arc::new(AiModuleInner {
            paths,
            config: RwLock::new(config),
            runtime: Mutex::new(None),
            is_downloading: AtomicBool::new(false),
            download_cancel: Mutex::new(None),
            is_indexing: AtomicBool::new(false),
            index_control: Mutex::new(None),
            current_file: Mutex::new(None),
            reaper_running: AtomicBool::new(false),
            reaper_stop: AtomicBool::new(false),
            reaper_cv: (Mutex::new(false), Condvar::new()),
            watcher_running: AtomicBool::new(false),
            watcher_stop: AtomicBool::new(false),
            watcher_cv: (Mutex::new(false), Condvar::new()),
        }))
    }

    /// Synchronously cancels background jobs, kills `llama-server`, and releases
    /// vector buffers. Safe to call from Tauri's `RunEvent::Exit` / `ExitRequested`.
    pub fn shutdown_on_app_exit(&self) {
        self.0.reaper_stop.store(true, Ordering::Release);
        self.wake_reaper();
        self.0.watcher_stop.store(true, Ordering::Release);
        self.wake_watcher();

        if let Some(cancel) = self.0.download_cancel.lock().take() {
            cancel.store(true, Ordering::Release);
        }
        self.0.is_downloading.store(false, Ordering::Release);

        if let Some(control) = self.0.index_control.lock().as_ref() {
            control.cancel();
        }
        self.0.is_indexing.store(false, Ordering::Release);
        *self.0.current_file.lock() = None;

        if let Some(mut active) = self.0.runtime.lock().take() {
            active.unload_heavy_buffers();
        }
        info!("AI module shut down cleanly");
    }

    fn wake_reaper(&self) {
        let (lock, cv) = &self.0.reaper_cv;
        let mut flag = lock.lock();
        *flag = true;
        cv.notify_all();
    }

    fn wake_watcher(&self) {
        let (lock, cv) = &self.0.watcher_cv;
        let mut flag = lock.lock();
        *flag = true;
        cv.notify_all();
    }

    fn stop_auto_watcher(&self) {
        self.0.watcher_stop.store(true, Ordering::Release);
        self.wake_watcher();
    }

    /// Spawns a lightweight debounced folder watcher ONLY when `enabled && auto_watch_folders`.
    /// Never runs when AI is disabled; wakes on a Condvar every 20s and exits in <1ms on stop.
    fn ensure_auto_watcher(&self, app: AppHandle) {
        let cfg = self.0.config.read().clone();
        if !cfg.enabled || !cfg.auto_watch_folders {
            self.stop_auto_watcher();
            return;
        }
        // Clear stop flag BEFORE checking `watcher_running` so toggling off→on while the
        // existing thread is waking keeps it alive instead of letting it exit permanently.
        self.0.watcher_stop.store(false, Ordering::Release);
        if self
            .0
            .watcher_running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            self.wake_watcher();
            return;
        }
        let state = self.clone();

        let spawned = std::thread::Builder::new()
            .name("velo-ai-auto-sync".to_string())
            .spawn(move || {
                const POLL_INTERVAL: Duration = Duration::from_secs(20);
                const DEBOUNCE_SETTLE: Duration = Duration::from_secs(10);
                let mut pending_change_since: Option<Instant> = None;

                loop {
                    {
                        let (lock, cv) = &state.0.watcher_cv;
                        let mut notified = lock.lock();
                        if !*notified && !state.0.watcher_stop.load(Ordering::Acquire) {
                            let wait_dur = if pending_change_since.is_some() {
                                Duration::from_secs(5)
                            } else {
                                POLL_INTERVAL
                            };
                            cv.wait_for(&mut notified, wait_dur);
                        }
                        *notified = false;
                    }

                    if state.0.watcher_stop.load(Ordering::Acquire) {
                        break;
                    }

                    let cfg = state.0.config.read().clone();
                    if !cfg.enabled || !cfg.auto_watch_folders {
                        break;
                    }

                    if cfg.indexed_folders.is_empty()
                        || state.0.is_indexing.load(Ordering::Acquire)
                        || state.0.is_downloading.load(Ordering::Acquire)
                    {
                        pending_change_since = None;
                        continue;
                    }

                    let model_status = inspect_models(&state.0.paths.models_dir);
                    if !model_status.text_model_ready {
                        pending_change_since = None;
                        continue;
                    }

                    // Only auto-sync once the index DB already exists (initial pass started by user).
                    if !state.0.paths.index_db_path.exists() {
                        pending_change_since = None;
                        continue;
                    }

                    let discovered = scan_folders(
                        &cfg.indexed_folders,
                        &cfg.excluded_patterns,
                        &cfg.code_folders,
                        cfg.enable_media_audio_video,
                    );

                    // Re-check enabled/stop AFTER filesystem scan so a concurrent disable
                    // can NEVER reopen SQLite or recreate ActiveAiRuntime.
                    if state.0.watcher_stop.load(Ordering::Acquire)
                        || !state.0.config.read().enabled
                    {
                        break;
                    }

                    let has_pending = match state.with_active(|active, paths| {
                        if state.0.watcher_stop.load(Ordering::Acquire)
                            || !state.0.config.read().enabled
                        {
                            return Ok(false);
                        }
                        let store = active.ensure_store(&paths.index_db_path)?;
                        let any_new = discovered.iter().any(|df| {
                            let p = df.path.to_string_lossy();
                            store.needs_reindex(&p, df.mtime, df.size).unwrap_or(false)
                        });
                        if any_new {
                            Ok(true)
                        } else {
                            // Silently prune deleted files and drop stale vector cache if any removed.
                            if let Ok(pruned) = store.prune_deleted_under(&cfg.indexed_folders)
                                && pruned > 0
                            {
                                active.release_vectors();
                            }
                            Ok(false)
                        }
                    }) {
                        Ok(flag) => flag,
                        Err(_) => false,
                    };

                    if state.0.watcher_stop.load(Ordering::Acquire)
                        || !state.0.config.read().enabled
                    {
                        break;
                    }

                    if has_pending {
                        let since = pending_change_since.get_or_insert_with(Instant::now);
                        if since.elapsed() >= DEBOUNCE_SETTLE {
                            pending_change_since = None;
                            info!("AI auto-sync detected folder changes; starting incremental pass");
                            let _ = start_index_job(app.clone(), None, false, state.clone());
                        }
                    } else {
                        pending_change_since = None;
                    }
                }

                state.0.watcher_running.store(false, Ordering::Release);
            });

        if spawned.is_err() {
            self.0.watcher_running.store(false, Ordering::Release);
        }
    }

    fn ensure_idle_reaper(&self) {
        let idle_secs = self.0.config.read().idle_unload_secs;
        if idle_secs == 0 {
            return;
        }
        if self
            .0
            .reaper_running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        self.0.reaper_stop.store(false, Ordering::Release);
        let state = self.clone();
        let spawn_res = std::thread::Builder::new()
            .name("velo-ai-idle-reaper".to_string())
            .spawn(move || {
                loop {
                    let (lock, cv) = &state.0.reaper_cv;
                    let mut woken = lock.lock();
                    let _ = cv.wait_for(&mut woken, IDLE_CHECK_INTERVAL);
                    *woken = false;
                    drop(woken);

                    if state.0.reaper_stop.load(Ordering::Acquire) {
                        break;
                    }

                    let cfg = state.0.config.read().clone();
                    if !cfg.enabled {
                        if let Some(mut active) = state.0.runtime.lock().take() {
                            active.unload_heavy_buffers();
                        }
                        break;
                    }

                    if cfg.idle_unload_secs == 0 {
                        // Manual resident mode requested.
                        break;
                    }

                    if state.0.is_indexing.load(Ordering::Acquire) {
                        continue;
                    }

                    let idle_limit = Duration::from_secs(cfg.idle_unload_secs);
                    let mut guard = state.0.runtime.lock();
                    let Some(active) = guard.as_mut() else {
                        break;
                    };

                    if !active.has_loaded_resources() {
                        break;
                    }

                    if let Some(llama) = active.llama.as_ref() {
                        let _ = llama.check_idle_shutdown(cfg.idle_unload_secs);
                    }

                    if active.last_activity.elapsed() >= idle_limit {
                        info!(
                            "AI idle timeout ({}s) reached; shutting down llama-server and releasing vectors",
                            cfg.idle_unload_secs
                        );
                        active.unload_heavy_buffers();
                        break;
                    }
                }
                state.0.reaper_running.store(false, Ordering::Release);
            });

        if let Err(err) = spawn_res {
            self.0.reaper_running.store(false, Ordering::Release);
            warn!("Failed to spawn AI idle reaper thread: {err}");
        }
    }

    fn require_enabled_config(&self) -> Result<AiConfig, String> {
        let cfg = self.0.config.read().clone();
        if !cfg.enabled {
            return Err("AI module is disabled".to_string());
        }
        Ok(cfg)
    }

    fn with_active<T>(
        &self,
        f: impl FnOnce(&mut ActiveAiRuntime, &AiPaths) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut guard = self.0.runtime.lock();
        let active = guard.get_or_insert_with(ActiveAiRuntime::new);
        f(active, &self.0.paths)
    }

    fn touch_activity(&self) {
        if let Some(active) = self.0.runtime.lock().as_mut() {
            active.touch();
        }
    }

    fn ensure_llama_for_mode(
        &self,
        cfg: &AiConfig,
        target_mode: RuntimeMode,
    ) -> Result<Arc<LlamaRuntime>, String> {
        let model_status = inspect_models(&self.0.paths.models_dir);
        if !model_status.text_model_ready {
            return Err("Text embedding model is not downloaded".to_string());
        }
        if target_mode == RuntimeMode::Multimodal && !model_status.media_model_ready {
            return Err("Multimodal vision/audio model is not downloaded".to_string());
        }

        let llama = self.with_active(|active, paths| {
            let server_info = active.detect_llama_cached(paths, cfg.custom_llama_path.as_deref());
            if !server_info.found {
                return Err(
                    "llama-server not found. Install via `brew install llama.cpp` or set a custom path."
                        .to_string(),
                );
            }
            let rt = active.ensure_llama(paths, cfg.custom_llama_path.clone());
            active.touch();
            Ok(rt)
        })?;

        // Boot / reuse llama-server WITHOUT holding `self.0.runtime` mutex so `ai_get_status`
        // never blocks during model startup.
        llama
            .ensure_mode(target_mode)
            .map_err(|e| format!("Failed to start llama-server ({target_mode:?}): {e}"))?;

        self.touch_activity();
        self.ensure_idle_reaper();
        Ok(llama)
    }
}

fn to_runtime_mirror(mirror: ModelMirror) -> RuntimeModelMirror {
    match mirror {
        ModelMirror::Huggingface => RuntimeModelMirror::Huggingface,
        ModelMirror::HfMirror => RuntimeModelMirror::HfMirror,
    }
}

fn runtime_mode_str(mode: RuntimeMode) -> &'static str {
    match mode {
        RuntimeMode::Stopped => "stopped",
        RuntimeMode::QueryTextOnly => "query_text",
        RuntimeMode::Multimodal => "multimodal",
    }
}

fn detect_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        "image/tiff"
    } else {
        "image/jpeg"
    }
}

fn truncate_excerpt(text: &str, max_chars: usize) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut chars = trimmed.chars();
    let mut out = String::new();
    for _ in 0..max_chars {
        match chars.next() {
            Some(ch) => out.push(ch),
            None => return Some(out),
        }
    }
    if chars.next().is_some() {
        out.push('…');
    }
    Some(out)
}

fn line_number_at_char_offset(full_text: &str, char_offset: usize) -> f64 {
    let mut line = 1usize;
    for (idx, ch) in full_text.chars().enumerate() {
        if idx >= char_offset {
            break;
        }
        if ch == '\n' {
            line += 1;
        }
    }
    line as f64
}

fn load_config_if_exists(path: &Path) -> AiConfig {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return AiConfig::default();
    };
    match serde_json::from_str::<AiConfig>(&raw) {
        Ok(cfg) => sanitize_config(cfg),
        Err(err) => {
            warn!(
                "Failed to parse AI config at {}: {err}; using default-OFF",
                path.display()
            );
            AiConfig::default()
        }
    }
}

fn save_config_atomic(path: &Path, config: &AiConfig) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Invalid AI config path: {}", path.display()))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create AI config directory: {e}"))?;

    let payload = serde_json::to_vec_pretty(config)
        .map_err(|e| format!("Failed to serialize AI config: {e}"))?;

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_path = parent.join(format!(
        "{CONFIG_FILE_NAME}.tmp.{}.{}",
        std::process::id(),
        unique
    ));

    let write_res = (|| -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp_path, path)?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to persist AI config atomically: {err}"));
    }
    Ok(())
}

fn expand_tilde(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed == "~" {
        return std::env::var_os("HOME").map(|h| h.to_string_lossy().into_owned());
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        let home = std::env::var_os("HOME")?;
        return Some(
            PathBuf::from(home)
                .join(rest)
                .to_string_lossy()
                .into_owned(),
        );
    }
    if trimmed.starts_with('/') {
        return Some(trimmed.to_string());
    }
    None
}

fn sanitize_folder_list(input: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(input.len());
    for raw in input {
        if let Some(normalized) = expand_tilde(&raw)
            && seen.insert(normalized.clone())
        {
            out.push(normalized);
        }
    }
    out
}

fn sanitize_config(mut config: AiConfig) -> AiConfig {
    if !matches!(config.mrl_dim, 256 | 512 | 768) {
        config.mrl_dim = 768;
    }
    // `0` explicitly represents manual-resident mode ("手动常驻").
    if config.idle_unload_secs != 0 {
        config.idle_unload_secs = config
            .idle_unload_secs
            .clamp(MIN_IDLE_UNLOAD_SECS, MAX_IDLE_UNLOAD_SECS);
    }
    config.custom_llama_path = config.custom_llama_path.and_then(|p| {
        let trimmed = p.trim();
        if trimmed.is_empty() {
            None
        } else {
            expand_tilde(trimmed).or_else(|| Some(trimmed.to_string()))
        }
    });
    config.indexed_folders = sanitize_folder_list(config.indexed_folders);
    config.code_folders = sanitize_folder_list(config.code_folders);
    config.excluded_patterns = config
        .excluded_patterns
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    config
}

fn is_valid_safe_absolute_path(raw: &str) -> Result<PathBuf, String> {
    if raw.is_empty() || raw.contains('\0') {
        return Err("Invalid file path".to_string());
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(format!("Path must be absolute: {raw}"));
    }
    if !path.exists() {
        return Err(format!("Path does not exist: {raw}"));
    }
    Ok(path)
}

fn open_plain_path(path: &Path) -> Result<(), String> {
    let status = Command::new("open")
        .arg("--")
        .arg(path)
        .status()
        .map_err(|e| format!("Failed to open path: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("open exited with status {status}"))
    }
}

/// Opens a PDF at a 1-indexed page or audio/video at a timestamp using
/// AppleScript `on run argv` so untrusted paths are NEVER interpolated into
/// shell or AppleScript source code. Falls back cleanly to `open -- <path>`.
fn open_hit_impl(path_str: &str, loc: Option<f64>, modality: FileModality) -> Result<(), String> {
    let path = is_valid_safe_absolute_path(path_str)?;

    match (modality, loc) {
        (FileModality::Pdf, Some(page_f)) if page_f.is_finite() && page_f >= 1.0 => {
            let page = page_f.floor() as u64;
            const PDF_APPLESCRIPT: &str = r#"on run argv
    set filePath to item 1 of argv
    set targetPage to (item 2 of argv) as integer
    tell application "Preview"
        activate
        open POSIX file filePath
        delay 0.35
    end tell
    tell application "System Events"
        tell process "Preview"
            keystroke "g" using {command down, option down}
            delay 0.15
            keystroke (targetPage as text)
            key code 36
        end tell
    end tell
end run"#;
            let status = Command::new("osascript")
                .arg("-e")
                .arg(PDF_APPLESCRIPT)
                .arg(&path)
                .arg(page.to_string())
                .status();
            match status {
                Ok(s) if s.success() => Ok(()),
                Ok(s) => {
                    warn!("Preview page-jump AppleScript exited {s}; falling back to plain open");
                    open_plain_path(&path)
                }
                Err(err) => {
                    warn!(
                        "Failed to run osascript for PDF jump: {err}; falling back to plain open"
                    );
                    open_plain_path(&path)
                }
            }
        }
        (FileModality::Video | FileModality::Audio, Some(secs_f))
            if secs_f.is_finite() && secs_f >= 0.0 =>
        {
            const MEDIA_APPLESCRIPT: &str = r#"on run argv
    set filePath to item 1 of argv
    set targetSecs to (item 2 of argv) as number
    tell application "QuickTime Player"
        activate
        set doc to open POSIX file filePath
        try
            set current time of doc to targetSecs
            play doc
        end try
    end tell
end run"#;
            let status = Command::new("osascript")
                .arg("-e")
                .arg(MEDIA_APPLESCRIPT)
                .arg(&path)
                .arg(format!("{secs_f:.2}"))
                .status();
            match status {
                Ok(s) if s.success() => Ok(()),
                Ok(s) => {
                    warn!("QuickTime seek AppleScript exited {s}; falling back to plain open");
                    open_plain_path(&path)
                }
                Err(err) => {
                    warn!(
                        "Failed to run osascript for media seek: {err}; falling back to plain open"
                    );
                    open_plain_path(&path)
                }
            }
        }
        _ => open_plain_path(&path),
    }
}

fn read_clipboard_image_bytes(app_handle: &AppHandle) -> Result<Vec<u8>, String> {
    let (tx, rx) = bounded::<Result<Vec<u8>, String>>(1);
    app_handle
        .run_on_main_thread(move || {
            let result = objc2::rc::autoreleasepool(|_| {
                let pasteboard = NSPasteboard::generalPasteboard();
                // SAFETY: `NSPasteboardTypePNG` and `NSPasteboardTypeTIFF` are immutable
                // AppKit extern string constants valid for the lifetime of the process.
                let (png_type, tiff_type) = unsafe { (NSPasteboardTypePNG, NSPasteboardTypeTIFF) };
                let ns_data = pasteboard
                    .dataForType(png_type)
                    .or_else(|| pasteboard.dataForType(tiff_type))
                    .ok_or_else(|| "No PNG or TIFF image found on the clipboard".to_string())?;
                if ns_data.len() > MAX_CLIPBOARD_IMAGE_BYTES {
                    return Err(format!(
                        "Clipboard image exceeds {} MiB limit",
                        MAX_CLIPBOARD_IMAGE_BYTES / (1024 * 1024)
                    ));
                }
                let bytes = ns_data.to_vec();
                if bytes.is_empty() {
                    return Err("Clipboard image data is empty".to_string());
                }
                Ok(bytes)
            });
            let _ = tx.send(result);
        })
        .map_err(|e| format!("Failed to dispatch clipboard image read: {e:?}"))?;

    rx.recv()
        .map_err(|e| format!("Failed to receive clipboard image bytes: {e:?}"))?
}

async fn read_clipboard_image_bytes_async(app_handle: AppHandle) -> Result<Vec<u8>, String> {
    tauri::async_runtime::spawn_blocking(move || read_clipboard_image_bytes(&app_handle))
        .await
        .map_err(|e| format!("Clipboard image read task failed: {e}"))?
}

fn emit_index_progress(app: &AppHandle, snapshot: IndexProgressSnapshot) {
    if let Err(err) = app.emit(EVENT_INDEX_PROGRESS, snapshot) {
        warn!("Failed to emit {EVENT_INDEX_PROGRESS}: {err}");
    }
}

/// Guard ensuring `Multimodal` `llama-server` mode is torn down, cached vectors are
/// invalidated so newly indexed items become searchable immediately, and indexing flags
/// reset whenever the background indexer exits.
struct IndexingExitGuard {
    state: AiModuleState,
}

impl Drop for IndexingExitGuard {
    fn drop(&mut self) {
        self.state.0.is_indexing.store(false, Ordering::Release);
        *self.state.0.current_file.lock() = None;
        *self.state.0.index_control.lock() = None;

        if let Some(active) = self.state.0.runtime.lock().as_mut() {
            if active.runtime_mode() == RuntimeMode::Multimodal {
                info!("Indexing finished/stopped; tearing down Multimodal llama-server");
                active.shutdown_llama();
            }
            active.release_vectors();
        }
    }
}

// ============================================================================
// End-to-End Multimodal Indexing Work Sink (`velo-ai` + `velo-ai-runtime`)
// ============================================================================

struct VeloIndexWorkSink {
    files_by_path: HashMap<String, DiscoveredFile>,
    store: Arc<IndexStore>,
    cfg: AiConfig,
    media_model_ready: bool,
    force_reindex: bool,
    control: Arc<IndexWorkerControl>,
    state: AiModuleState,
    ocr_session: VisionOcrSession,
}

impl IndexWorkSink for VeloIndexWorkSink {
    fn process_item(&self, item: &str, embedder: &dyn EmbedderBackend) -> AnyResult<()> {
        if self.control.is_cancelled() || !self.state.0.config.read().enabled {
            return Ok(());
        }

        let df = self
            .files_by_path
            .get(item)
            .ok_or_else(|| anyhow!("discovered file metadata missing for {item}"))?;

        if !self.force_reindex && !self.store.needs_reindex(item, df.mtime, df.size)? {
            return Ok(());
        }

        let filename = df
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(item)
            .to_string();

        let result = self.index_file_inner(item, df, &filename, embedder);
        if let Err(ref err) = result {
            // Never taint healthy files as failed when interrupted by pause, cancel, or disable.
            if self.control.is_cancelled()
                || self.control.is_paused()
                || !self.state.0.config.read().enabled
            {
                return Ok(());
            }
            let _ = self.store.mark_file_failed(
                item,
                &df.folder_root,
                df.modality,
                df.mtime,
                df.size,
                &format!("{err:#}"),
            );
        }

        self.state.touch_activity();
        std::thread::sleep(INDEX_FILE_THROTTLE);
        result
    }
}

fn transcode_image_to_jpeg_via_sips(path: &Path) -> Option<Vec<u8>> {
    struct TempFileGuard(PathBuf);
    impl Drop for TempFileGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = std::env::temp_dir().join(format!(
        "velo-ai-sips-{}-{unique}.jpg",
        std::process::id()
    ));
    let _guard = TempFileGuard(tmp.clone());

    let output = Command::new("/usr/bin/sips")
        .arg("-s")
        .arg("format")
        .arg("jpeg")
        .arg("-Z")
        .arg("1024")
        .arg(path)
        .arg("--out")
        .arg(&tmp)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let bytes = std::fs::read(&tmp).ok()?;
    if bytes.is_empty() { None } else { Some(bytes) }
}

impl VeloIndexWorkSink {
    fn index_file_inner(
        &self,
        path_str: &str,
        df: &DiscoveredFile,
        filename: &str,
        embedder: &dyn EmbedderBackend,
    ) -> AnyResult<()> {
        let content_hash = sha256_file_bounded(&df.path, MAX_HASH_BYTES).ok();
        let mut dominant_colors: Vec<DominantColor> = Vec::new();
        let mut width: Option<u32> = None;
        let mut height: Option<u32> = None;
        let mut segments: Vec<SegmentInput> = Vec::new();

        match df.modality {
            FileModality::Image => {
                // Fast pure-Rust path handles JPEG/PNG/WebP/GIF/BMP/TIFF natively with zero subprocesses.
                // Fall back to macOS `sips` only for exotic codecs (e.g. HEIC/HEIF/AVIF/JXL) when needed.
                let mut fallback_jpeg: Option<Vec<u8>> = None;
                if let Some((w, h)) = image_dimensions(&df.path) {
                    width = Some(w);
                    height = Some(h);
                }
                if let Ok(colors) = extract_dominant_colors_from_path(&df.path) {
                    dominant_colors = colors;
                } else if let Some(jpeg) = transcode_image_to_jpeg_via_sips(&df.path) {
                    if let Ok(colors) = extract_dominant_colors_from_bytes(&jpeg) {
                        dominant_colors = colors;
                    }
                    fallback_jpeg = Some(jpeg);
                }

                let ocr_text = if self.cfg.enable_ocr {
                    self.ocr_session.ocr_path(&df.path)
                } else {
                    None
                };

                let vec = if self.media_model_ready && df.size <= MAX_INDEX_IMAGE_BYTES {
                    if let Some(jpeg) = fallback_jpeg.as_deref() {
                        Some(
                            embedder
                                .embed_image_bytes(jpeg, "image/jpeg")
                                .with_context(|| format!("failed to embed image {filename}"))?,
                        )
                    } else {
                        let bytes = std::fs::read(&df.path).with_context(|| {
                            format!("failed to read image {}", df.path.display())
                        })?;
                        let mime = detect_image_mime(&bytes);
                        match embedder.embed_image_bytes(&bytes, mime) {
                            Ok(v) => Some(v),
                            Err(primary_err) => {
                                // Only try `sips` transcode if pure-Rust image decode itself failed
                                // (never re-run on HTTP/runtime errors from llama-server).
                                let is_decode_failure =
                                    format!("{primary_err:#}").contains("failed to decode image");
                                if is_decode_failure
                                    && let Some(jpeg) = transcode_image_to_jpeg_via_sips(&df.path)
                                {
                                    if dominant_colors.is_empty()
                                        && let Ok(colors) =
                                            extract_dominant_colors_from_bytes(&jpeg)
                                    {
                                        dominant_colors = colors;
                                    }
                                    Some(
                                        embedder
                                            .embed_image_bytes(&jpeg, "image/jpeg")
                                            .with_context(|| {
                                                format!("failed to embed transcoded image {filename}")
                                            })?,
                                    )
                                } else {
                                    return Err(primary_err).with_context(|| {
                                        format!("failed to embed image {filename} ({mime})")
                                    });
                                }
                            }
                        }
                    }
                } else {
                    let fallback_text = ocr_text.as_deref().unwrap_or(filename);
                    Some(embedder.embed_document(filename, fallback_text)?)
                };

                let excerpt = ocr_text
                    .as_deref()
                    .and_then(|s| truncate_excerpt(s, EXCERPT_MAX_CHARS));

                segments.push(SegmentInput {
                    segment_kind: "image".to_string(),
                    modality: FileModality::Image,
                    loc: None,
                    loc_end: None,
                    excerpt,
                    body_text: None,
                    ocr_text,
                    vec,
                });
            }

            FileModality::Pdf => {
                let pages = extract_pdf_pages(&df.path, MAX_PDF_PAGES).unwrap_or_default();
                for page in pages {
                    let page_num = page.page_number as f64;
                    let text_trimmed = page.text.trim();

                    if let Some(jpeg) = page.rendered_jpeg.as_deref()
                        && self.media_model_ready
                    {
                        let vec = embedder.embed_image_bytes(jpeg, "image/jpeg")?;
                        let scanned_ocr = if self.cfg.enable_ocr {
                            self.ocr_session.ocr_image_bytes(jpeg, "jpg")
                        } else {
                            None
                        };
                        let combined_excerpt = if !text_trimmed.is_empty() {
                            truncate_excerpt(text_trimmed, EXCERPT_MAX_CHARS)
                        } else {
                            scanned_ocr
                                .as_deref()
                                .and_then(|s| truncate_excerpt(s, EXCERPT_MAX_CHARS))
                        };
                        segments.push(SegmentInput {
                            segment_kind: "pdf_page_visual".to_string(),
                            modality: FileModality::Pdf,
                            loc: Some(page_num),
                            loc_end: Some(page_num),
                            excerpt: combined_excerpt,
                            body_text: if text_trimmed.is_empty() {
                                None
                            } else {
                                Some(text_trimmed.to_string())
                            },
                            ocr_text: scanned_ocr,
                            vec: Some(vec),
                        });
                    } else if !text_trimmed.is_empty() {
                        for chunk in chunk_text(text_trimmed, 1200, 120) {
                            let vec = embedder.embed_document(filename, &chunk.text)?;
                            segments.push(SegmentInput {
                                segment_kind: "pdf_page".to_string(),
                                modality: FileModality::Pdf,
                                loc: Some(page_num),
                                loc_end: Some(page_num),
                                excerpt: truncate_excerpt(&chunk.text, EXCERPT_MAX_CHARS),
                                body_text: Some(chunk.text),
                                ocr_text: None,
                                vec: Some(vec),
                            });
                        }
                    }
                }
                if segments.is_empty() {
                    let vec = embedder.embed_document(filename, filename)?;
                    segments.push(SegmentInput {
                        segment_kind: "filename_fallback".to_string(),
                        modality: FileModality::Pdf,
                        loc: Some(1.0),
                        loc_end: None,
                        excerpt: Some(filename.to_string()),
                        body_text: Some(filename.to_string()),
                        ocr_text: None,
                        vec: Some(vec),
                    });
                }
            }

            FileModality::Document | FileModality::Code | FileModality::WebClip => {
                let is_legacy_doc = df
                    .path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("doc") || e.eq_ignore_ascii_case("rtf"));
                let text = if is_legacy_doc {
                    extract_legacy_doc_text(&df.path, MAX_TEXT_EXTRACT_BYTES)
                        .ok()
                        .flatten()
                        .unwrap_or_else(|| {
                            extract_text_file(&df.path, MAX_TEXT_EXTRACT_BYTES).unwrap_or_default()
                        })
                } else {
                    extract_text_file(&df.path, MAX_TEXT_EXTRACT_BYTES)?
                };
                let chunks = chunk_text(&text, 1200, 160);
                for chunk in chunks {
                    let vec = embedder.embed_document(filename, &chunk.text)?;
                    let loc = if df.modality == FileModality::Code {
                        Some(line_number_at_char_offset(&text, chunk.char_offset))
                    } else {
                        Some((chunk.index + 1) as f64)
                    };
                    segments.push(SegmentInput {
                        segment_kind: "text_chunk".to_string(),
                        modality: df.modality,
                        loc,
                        loc_end: None,
                        excerpt: truncate_excerpt(&chunk.text, EXCERPT_MAX_CHARS),
                        body_text: Some(chunk.text),
                        ocr_text: None,
                        vec: Some(vec),
                    });
                }
                if segments.is_empty() {
                    let vec = embedder.embed_document(filename, filename)?;
                    segments.push(SegmentInput {
                        segment_kind: "filename_fallback".to_string(),
                        modality: df.modality,
                        loc: None,
                        loc_end: None,
                        excerpt: Some(filename.to_string()),
                        body_text: Some(filename.to_string()),
                        ocr_text: None,
                        vec: Some(vec),
                    });
                }
            }

            FileModality::Audio => {
                if self.cfg.enable_media_audio_video && self.media_model_ready {
                    let windows = extract_audio_windows(
                        &df.path,
                        DEFAULT_AUDIO_WINDOW_SECS,
                        MAX_AUDIO_WINDOWS,
                    )
                    .unwrap_or_default();
                    for win in windows {
                        let vec = embedder.embed_audio_bytes(&win.wav_bytes, "audio/wav")?;
                        segments.push(SegmentInput {
                            segment_kind: "audio_window".to_string(),
                            modality: FileModality::Audio,
                            loc: Some(win.start_secs),
                            loc_end: Some(win.end_secs),
                            excerpt: None,
                            body_text: None,
                            ocr_text: None,
                            vec: Some(vec),
                        });
                    }
                }
                if segments.is_empty() {
                    let vec = embedder.embed_document(filename, filename)?;
                    segments.push(SegmentInput {
                        segment_kind: "filename_fallback".to_string(),
                        modality: FileModality::Audio,
                        loc: Some(0.0),
                        loc_end: None,
                        excerpt: Some(filename.to_string()),
                        body_text: Some(filename.to_string()),
                        ocr_text: None,
                        vec: Some(vec),
                    });
                }
            }

            FileModality::Video => {
                if self.cfg.enable_media_audio_video && self.media_model_ready {
                    let frames = extract_video_keyframes(
                        &df.path,
                        DEFAULT_VIDEO_KEYFRAME_INTERVAL_SECS,
                        MAX_VIDEO_KEYFRAMES,
                    )
                    .unwrap_or_default();
                    for (idx, frame) in frames.iter().enumerate() {
                        if idx == 0
                            && dominant_colors.is_empty()
                            && let Ok(colors) = extract_dominant_colors_from_bytes(&frame.jpeg_bytes)
                        {
                            dominant_colors = colors;
                        }
                        let vec = embedder.embed_image_bytes(&frame.jpeg_bytes, "image/jpeg")?;
                        segments.push(SegmentInput {
                            segment_kind: "video_keyframe".to_string(),
                            modality: FileModality::Video,
                            loc: Some(frame.timestamp_secs),
                            loc_end: Some(frame.timestamp_secs + DEFAULT_VIDEO_KEYFRAME_INTERVAL_SECS),
                            excerpt: None,
                            body_text: None,
                            ocr_text: None,
                            vec: Some(vec),
                        });
                    }

                    let audio_windows = extract_audio_windows(
                        &df.path,
                        DEFAULT_AUDIO_WINDOW_SECS,
                        MAX_VIDEO_AUDIO_WINDOWS,
                    )
                    .unwrap_or_default();
                    for win in audio_windows {
                        let vec = embedder.embed_audio_bytes(&win.wav_bytes, "audio/wav")?;
                        segments.push(SegmentInput {
                            segment_kind: "video_audio_window".to_string(),
                            modality: FileModality::Video,
                            loc: Some(win.start_secs),
                            loc_end: Some(win.end_secs),
                            excerpt: None,
                            body_text: None,
                            ocr_text: None,
                            vec: Some(vec),
                        });
                    }
                }
                if segments.is_empty() {
                    let vec = embedder.embed_document(filename, filename)?;
                    segments.push(SegmentInput {
                        segment_kind: "filename_fallback".to_string(),
                        modality: FileModality::Video,
                        loc: Some(0.0),
                        loc_end: None,
                        excerpt: Some(filename.to_string()),
                        body_text: Some(filename.to_string()),
                        ocr_text: None,
                        vec: Some(vec),
                    });
                }
            }
        }

        let upsert = FileUpsert {
            path: path_str.to_string(),
            filename: filename.to_string(),
            folder_root: df.folder_root.clone(),
            modality: df.modality,
            mtime: df.mtime,
            size: df.size,
            content_hash,
            dominant_colors,
            width,
            height,
        };
        self.store.upsert_file_with_segments(&upsert, &segments)?;
        Ok(())
    }
}

// ============================================================================
// Tauri IPC Commands
// ============================================================================

#[tauri::command]
pub async fn ai_get_config(state: State<'_, AiModuleState>) -> Result<AiConfig, String> {
    Ok(state.0.config.read().clone())
}

#[tauri::command]
pub async fn ai_set_config(
    app: AppHandle,
    config: AiConfig,
    state: State<'_, AiModuleState>,
) -> Result<AiConfig, String> {
    let sanitized = sanitize_config(config);
    save_config_atomic(&state.0.paths.config_path, &sanitized)?;

    let was_enabled;
    let custom_llama_changed;
    let idle_enabled_now;
    {
        let mut guard = state.0.config.write();
        was_enabled = guard.enabled;
        custom_llama_changed = guard.custom_llama_path != sanitized.custom_llama_path;
        idle_enabled_now = guard.idle_unload_secs == 0 && sanitized.idle_unload_secs > 0;
        *guard = sanitized.clone();
    }

    if !sanitized.enabled {
        // Immediate full teardown on disable: cancel indexing/download, kill llama-server,
        // release vectors, and drop SQLite handle so disabled state returns to zero overhead.
        if was_enabled {
            info!(
                "AI module disabled; cancelling jobs, shutting down llama-server, releasing vectors"
            );
        }
        state.shutdown_on_app_exit();
    } else {
        if custom_llama_changed
            && let Some(active) = state.0.runtime.lock().as_mut()
        {
            active.llama_info_cache = None;
            active.shutdown_llama();
            if let Some(llama) = active.llama.as_ref() {
                llama.set_custom_llama_path(sanitized.custom_llama_path.clone());
            }
        }
        if idle_enabled_now {
            state.ensure_idle_reaper();
        }
        if sanitized.auto_watch_folders {
            state.ensure_auto_watcher(app);
        } else {
            state.stop_auto_watcher();
        }
    }

    Ok(sanitized)
}

#[tauri::command]
pub async fn ai_get_status(
    app: AppHandle,
    state: State<'_, AiModuleState>,
) -> Result<AiModuleStatus, String> {
    let cfg = state.0.config.read().clone();
    if cfg.enabled && cfg.auto_watch_folders {
        state.ensure_auto_watcher(app);
    }
    let is_downloading = state.0.is_downloading.load(Ordering::Acquire);
    let is_indexing = state.0.is_indexing.load(Ordering::Acquire);
    let (is_paused, control_current_file) = state
        .0
        .index_control
        .lock()
        .as_ref()
        .map(|ctrl| {
            let snap = ctrl.snapshot();
            (snap.is_paused, snap.current_file)
        })
        .unwrap_or((false, None));
    let current_file = control_current_file.or_else(|| state.0.current_file.lock().clone());

    // Strict default-OFF invariant: when disabled, never open SQLite, never load vectors,
    // never spawn threads, and never touch or probe llama-server.
    if !cfg.enabled {
        return Ok(AiModuleStatus {
            enabled: false,
            text_model_ready: false,
            media_model_ready: false,
            text_model_bytes: 0,
            media_model_bytes: 0,
            llama_server_found: false,
            llama_server_path: None,
            llama_server_version: None,
            runtime_mode: "stopped",
            is_downloading,
            is_indexing,
            is_paused,
            current_file,
            stats: IndexStats::default(),
            folders: Vec::new(),
        });
    }

    let state_cloned = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let model_status = inspect_models(&state_cloned.0.paths.models_dir);
        let db_exists = state_cloned.0.paths.index_db_path.exists();

        let (llama_info, runtime_mode, stats, folders) =
            state_cloned.with_active(|active, paths| {
                let llama_info =
                    active.detect_llama_cached(paths, cfg.custom_llama_path.as_deref());
                let mode = active.runtime_mode();

                let (stats, folders) = if db_exists {
                    match active.ensure_store(&paths.index_db_path) {
                        Ok(store) => (
                            store.stats().unwrap_or_default(),
                            store.folder_summaries().unwrap_or_default(),
                        ),
                        Err(err) => {
                            warn!("Failed to read AI index stats: {err}");
                            (IndexStats::default(), Vec::new())
                        }
                    }
                } else {
                    (IndexStats::default(), Vec::new())
                };

                Ok((llama_info, mode, stats, folders))
            })?;

        Ok(AiModuleStatus {
            enabled: true,
            text_model_ready: model_status.text_model_ready,
            media_model_ready: model_status.media_model_ready,
            text_model_bytes: model_status.text_model_bytes,
            media_model_bytes: model_status.media_model_bytes,
            llama_server_found: llama_info.found,
            llama_server_path: llama_info
                .path
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            llama_server_version: llama_info.version,
            runtime_mode: runtime_mode_str(runtime_mode),
            is_downloading,
            is_indexing,
            is_paused,
            current_file,
            stats,
            folders,
        })
    })
    .await
    .map_err(|e| format!("Failed to collect AI status: {e}"))?
}

#[tauri::command]
pub async fn ai_download_models(
    app: AppHandle,
    mirror: ModelMirror,
    include_media: bool,
    state: State<'_, AiModuleState>,
) -> Result<(), String> {
    if state
        .0
        .is_downloading
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("Model download is already in progress".to_string());
    }

    let cancel = Arc::new(AtomicBool::new(false));
    *state.0.download_cancel.lock() = Some(Arc::clone(&cancel));
    let state_cloned = state.inner().clone();
    let models_dir = state.0.paths.models_dir.clone();
    let rt_mirror = to_runtime_mirror(mirror);

    std::thread::Builder::new()
        .name("velo-ai-model-download".to_string())
        .spawn(move || {
            if let Err(err) = std::fs::create_dir_all(&models_dir) {
                error!("Failed to create AI models directory: {err}");
                let _ = app.emit(
                    EVENT_DOWNLOAD_PROGRESS,
                    serde_json::json!({
                        "file_name": "",
                        "downloaded_bytes": 0,
                        "total_bytes": 0,
                        "overall_downloaded": 0,
                        "overall_total": 0,
                        "speed_bps": 0,
                        "stage": "error",
                        "done": true,
                        "error": format!("Failed to create models directory: {err}"),
                    }),
                );
            } else {
                let app_for_cb = app.clone();
                let res = download_models(
                    &models_dir,
                    rt_mirror,
                    include_media,
                    cancel,
                    move |progress| {
                        let _ = app_for_cb.emit(EVENT_DOWNLOAD_PROGRESS, &progress);
                    },
                );
                if let Err(err) = res {
                    warn!("AI model download ended with error: {err}");
                    let _ = app.emit(
                        EVENT_DOWNLOAD_PROGRESS,
                        serde_json::json!({
                            "file_name": "",
                            "downloaded_bytes": 0,
                            "total_bytes": 0,
                            "overall_downloaded": 0,
                            "overall_total": 0,
                            "speed_bps": 0,
                            "stage": "error",
                            "done": true,
                            "error": err.to_string(),
                        }),
                    );
                }
            }
            *state_cloned.0.download_cancel.lock() = None;
            state_cloned
                .0
                .is_downloading
                .store(false, Ordering::Release);
        })
        .map_err(|e| {
            *state.0.download_cancel.lock() = None;
            state.0.is_downloading.store(false, Ordering::Release);
            format!("Failed to start model download thread: {e}")
        })?;

    Ok(())
}

#[tauri::command]
pub async fn ai_cancel_download(state: State<'_, AiModuleState>) -> Result<(), String> {
    if let Some(cancel) = state.0.download_cancel.lock().as_ref() {
        cancel.store(true, Ordering::Release);
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_delete_models(state: State<'_, AiModuleState>) -> Result<(), String> {
    if state.0.is_downloading.load(Ordering::Acquire) {
        return Err("Cannot delete models while a download is in progress".to_string());
    }
    if state.0.is_indexing.load(Ordering::Acquire) {
        return Err("Cannot delete models while indexing is in progress".to_string());
    }

    let state_cloned = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Shut down llama-server before removing model files so no open mmap/fd lingers.
        if let Some(active) = state_cloned.0.runtime.lock().as_mut() {
            active.shutdown_llama();
        }
        delete_models(&state_cloned.0.paths.models_dir)
            .map(|_| ())
            .map_err(|e| format!("Failed to delete AI models: {e}"))
    })
    .await
    .map_err(|e| format!("Delete models task failed: {e}"))?
}

#[derive(Debug, Clone, Serialize)]
pub struct AiImportModelsResponse {
    pub cancelled: bool,
    pub imported_text: bool,
    pub imported_media: bool,
    pub imported_files: Vec<String>,
    pub errors: Vec<String>,
    pub models_dir: String,
}

#[tauri::command]
pub async fn ai_import_models(
    app_handle: AppHandle,
    state: State<'_, AiModuleState>,
) -> Result<AiImportModelsResponse, String> {
    if state.0.is_downloading.load(Ordering::Acquire) {
        return Err("正在下载模型，请先取消下载后再导入本地文件".to_string());
    }
    if state.0.is_indexing.load(Ordering::Acquire) {
        return Err("正在建立索引，请先暂停或取消索引后再导入模型".to_string());
    }

    let (tx, rx) = bounded::<Result<Vec<PathBuf>, String>>(1);

    app_handle
        .run_on_main_thread(move || {
            let result = objc2::rc::autoreleasepool(|_| {
                let Some(mtm) = MainThreadMarker::new() else {
                    return Err("Model file picker must run on the main thread".to_string());
                };
                let panel = NSOpenPanel::openPanel(mtm);
                panel.setCanChooseDirectories(false);
                panel.setCanChooseFiles(true);
                panel.setAllowsMultipleSelection(true);
                panel.setCanCreateDirectories(false);

                if panel.runModal() == NSModalResponseOK {
                    let urls = panel.URLs();
                    let paths = urls
                        .to_vec()
                        .into_iter()
                        .filter_map(|url| url.path().map(|p| PathBuf::from(p.to_string())))
                        .collect::<Vec<_>>();
                    Ok(paths)
                } else {
                    Ok(Vec::new())
                }
            });
            let _ = tx.send(result);
        })
        .map_err(|e| format!("无法打开模型文件选择器: {e:?}"))?;

    let picked = tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .map_err(|e| format!("等待文件选择结果失败: {e:?}"))?
    })
    .await
    .map_err(|e| format!("文件选择任务异常: {e}"))??;

    let models_dir = state.0.paths.models_dir.clone();
    let models_dir_str = models_dir.to_string_lossy().to_string();

    if picked.is_empty() {
        return Ok(AiImportModelsResponse {
            cancelled: true,
            imported_text: false,
            imported_media: false,
            imported_files: Vec::new(),
            errors: Vec::new(),
            models_dir: models_dir_str,
        });
    }

    let state_cloned = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(active) = state_cloned.0.runtime.lock().as_mut() {
            active.shutdown_llama();
        }
        let report = import_model_files(&models_dir, &picked)
            .map_err(|e| format!("导入本地模型失败: {e}"))?;
        Ok(AiImportModelsResponse {
            cancelled: false,
            imported_text: report.imported_text,
            imported_media: report.imported_media,
            imported_files: report.imported_files,
            errors: report.errors,
            models_dir: models_dir_str,
        })
    })
    .await
    .map_err(|e| format!("导入模型任务异常: {e}"))?
}

#[tauri::command]
pub async fn ai_open_models_dir(state: State<'_, AiModuleState>) -> Result<String, String> {
    let models_dir = state.0.paths.models_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&models_dir)
            .map_err(|e| format!("创建模型目录失败: {e}"))?;
        let status = Command::new("open")
            .arg("--")
            .arg(&models_dir)
            .status()
            .map_err(|e| format!("打开模型目录失败: {e}"))?;
        if !status.success() {
            return Err(format!("open 退出码异常: {status}"));
        }
        Ok(models_dir.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("打开模型目录任务异常: {e}"))?
}

#[tauri::command]
pub async fn ai_pick_folders(app_handle: AppHandle) -> Result<Vec<String>, String> {
    let (tx, rx) = bounded::<Result<Vec<String>, String>>(1);

    app_handle
        .run_on_main_thread(move || {
            let result = objc2::rc::autoreleasepool(|_| {
                let Some(mtm) = MainThreadMarker::new() else {
                    return Err("Folder picker must run on the main thread".to_string());
                };
                let panel = NSOpenPanel::openPanel(mtm);
                panel.setCanChooseDirectories(true);
                panel.setCanChooseFiles(false);
                panel.setAllowsMultipleSelection(true);
                panel.setCanCreateDirectories(false);

                if panel.runModal() == NSModalResponseOK {
                    let urls = panel.URLs();
                    let paths = urls
                        .to_vec()
                        .into_iter()
                        .filter_map(|url| url.path().map(|p| p.to_string()))
                        .collect::<Vec<_>>();
                    Ok(paths)
                } else {
                    Ok(Vec::new())
                }
            });
            let _ = tx.send(result);
        })
        .map_err(|e| format!("Failed to dispatch multi-folder picker: {e:?}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .map_err(|e| format!("Failed to receive multi-folder picker result: {e:?}"))?
    })
    .await
    .map_err(|e| format!("Multi-folder picker task failed: {e}"))?
}

fn start_index_job(
    app: AppHandle,
    folders: Option<Vec<String>>,
    force_reindex: bool,
    state: AiModuleState,
) -> Result<(), String> {
    let cfg = state.require_enabled_config()?;
    let target_folders =
        sanitize_folder_list(folders.unwrap_or_else(|| cfg.indexed_folders.clone()));
    if target_folders.is_empty() {
        return Err("No folders selected for AI indexing".to_string());
    }

    let model_status = inspect_models(&state.0.paths.models_dir);
    if !model_status.text_model_ready {
        return Err("Text embedding model is not downloaded".to_string());
    }

    if state
        .0
        .is_indexing
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("AI indexing is already in progress".to_string());
    }

    let control = Arc::new(IndexWorkerControl::new());
    *state.0.index_control.lock() = Some(Arc::clone(&control));
    *state.0.current_file.lock() = None;

    let media_ready = model_status.media_model_ready;
    let state_cloned = state.clone();
    let target_mode = if media_ready {
        RuntimeMode::Multimodal
    } else {
        RuntimeMode::QueryTextOnly
    };

    std::thread::Builder::new()
        .name("velo-ai-indexer".to_string())
        .spawn(move || {
            let _exit_guard = IndexingExitGuard {
                state: state_cloned.clone(),
            };

            let discovered = scan_folders(
                &target_folders,
                &cfg.excluded_patterns,
                &cfg.code_folders,
                cfg.enable_media_audio_video,
            );
            let total = discovered.len();

            let store = match state_cloned
                .with_active(|active, paths| active.ensure_store(&paths.index_db_path))
            {
                Ok(s) => s,
                Err(err) => {
                    emit_index_progress(
                        &app,
                        IndexProgressSnapshot {
                            is_indexing: false,
                            is_paused: false,
                            processed: 0,
                            total,
                            current_file: None,
                            error: Some(err),
                        },
                    );
                    return;
                }
            };

            // Fast incremental pre-filter BEFORE spawning 1GB Multimodal llama-server:
            // skip already-indexed unchanged files so up-to-date passes complete in ~5ms!
            let mut item_paths = Vec::with_capacity(discovered.len());
            let mut files_by_path = HashMap::with_capacity(discovered.len());
            for df in discovered {
                let path_str = df.path.to_string_lossy().into_owned();
                let should_process = force_reindex
                    || store
                        .needs_reindex(&path_str, df.mtime, df.size)
                        .unwrap_or(true);
                if should_process {
                    item_paths.push(path_str.clone());
                    files_by_path.insert(path_str, df);
                }
            }

            if item_paths.is_empty() {
                if let Err(err) = store.prune_deleted_under(&target_folders) {
                    warn!("Failed to prune deleted files under AI index roots: {err}");
                }
                emit_index_progress(
                    &app,
                    IndexProgressSnapshot {
                        is_indexing: false,
                        is_paused: false,
                        processed: total,
                        total,
                        current_file: None,
                        error: None,
                    },
                );
                return;
            }

            let llama = match state_cloned.ensure_llama_for_mode(&cfg, target_mode) {
                Ok(rt) => rt,
                Err(err) => {
                    emit_index_progress(
                        &app,
                        IndexProgressSnapshot {
                            is_indexing: false,
                            is_paused: false,
                            processed: 0,
                            total: item_paths.len(),
                            current_file: None,
                            error: Some(err),
                        },
                    );
                    return;
                }
            };

            let sink = VeloIndexWorkSink {
                files_by_path,
                store: Arc::clone(&store),
                cfg: cfg.clone(),
                media_model_ready: media_ready,
                force_reindex,
                control: Arc::clone(&control),
                state: state_cloned.clone(),
                ocr_session: VisionOcrSession::new(),
            };

            let state_for_cb = state_cloned.clone();
            let app_for_cb = app.clone();
            let _final_snap = control.run_batch(item_paths, llama.as_ref(), &sink, move |snap| {
                *state_for_cb.0.current_file.lock() = snap.current_file.clone();
                emit_index_progress(&app_for_cb, snap);
            });

            if !control.is_cancelled()
                && let Err(err) = store.prune_deleted_under(&target_folders)
            {
                warn!("Failed to prune deleted files under AI index roots: {err}");
            }
        })
        .map_err(|e| {
            state.0.is_indexing.store(false, Ordering::Release);
            *state.0.index_control.lock() = None;
            format!("Failed to start AI indexer thread: {e}")
        })?;

    Ok(())
}

#[tauri::command]
pub async fn ai_start_index(
    app: AppHandle,
    folders: Option<Vec<String>>,
    force_reindex: Option<bool>,
    state: State<'_, AiModuleState>,
) -> Result<(), String> {
    start_index_job(
        app,
        folders,
        force_reindex.unwrap_or(false),
        state.inner().clone(),
    )
}

#[tauri::command]
pub async fn ai_pause_index(state: State<'_, AiModuleState>) -> Result<(), String> {
    if let Some(control) = state.0.index_control.lock().as_ref() {
        // `IndexWorkerControl::run_batch` tears down Multimodal `llama-server` cleanly
        // right after the current file finishes and before parking at 0% CPU, avoiding
        // mid-flight HTTP aborts on healthy files.
        control.pause();
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_resume_index(state: State<'_, AiModuleState>) -> Result<(), String> {
    if let Some(control) = state.0.index_control.lock().as_ref() {
        control.resume();
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_cancel_index(state: State<'_, AiModuleState>) -> Result<(), String> {
    if let Some(control) = state.0.index_control.lock().as_ref() {
        control.cancel();
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_clear_index(state: State<'_, AiModuleState>) -> Result<(), String> {
    if state.0.is_indexing.load(Ordering::Acquire) {
        if let Some(control) = state.0.index_control.lock().as_ref() {
            control.cancel();
        }
        return Err("Indexing is stopping; please retry clearing in a moment".to_string());
    }

    let state_cloned = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state_cloned.with_active(|active, paths| {
            if paths.index_db_path.exists() {
                let store = active.ensure_store(&paths.index_db_path)?;
                store
                    .clear_all()
                    .map_err(|e| format!("Failed to clear AI index: {e}"))?;
            }
            active.release_vectors();
            Ok(())
        })
    })
    .await
    .map_err(|e| format!("Clear AI index task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_search(
    request: AiSearchRequest,
    state: State<'_, AiModuleState>,
) -> Result<AiSearchResponse, String> {
    let cfg = state.require_enabled_config()?;
    let state_cloned = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        let total_start = Instant::now();
        let mut req = request;
        if req.limit == 0 {
            req.limit = DEFAULT_SEARCH_LIMIT;
        }
        if req.mrl_dim.is_none() {
            req.mrl_dim = Some(cfg.mrl_dim);
        }

        // Compute query vector lazily — pure color/keyword/similar_to_path searches
        // never boot llama-server.
        let embed_start = Instant::now();
        let query_vec: Option<Vec<f32>> = if let Some(b64) = req.query_image_base64.as_deref() {
            let image_bytes = general_purpose::STANDARD
                .decode(b64.trim())
                .map_err(|e| format!("Invalid query image base64: {e}"))?;
            if image_bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
                return Err("Query image exceeds 25 MiB limit".to_string());
            }
            let mime = detect_image_mime(&image_bytes);
            let llama = state_cloned.ensure_llama_for_mode(&cfg, RuntimeMode::Multimodal)?;
            let vec = llama
                .embed_image_bytes(&image_bytes, mime)
                .map_err(|e| format!("Failed to embed query image: {e}"))?;
            Some(vec)
        } else if req.similar_to_path.is_some() {
            // HybridSearcher uses stored file vector directly without re-encoding.
            None
        } else if !req.query.trim().is_empty() {
            let model_status = inspect_models(&state_cloned.0.paths.models_dir);
            if model_status.text_model_ready {
                match state_cloned.ensure_llama_for_mode(&cfg, RuntimeMode::QueryTextOnly) {
                    Ok(llama) => {
                        let q = req.query.trim();
                        let embed_res = if req.code_only {
                            llama.embed_code_query(q)
                        } else {
                            llama.embed_text_query(q)
                        };
                        match embed_res {
                            Ok(vec) => Some(vec),
                            Err(err) => {
                                warn!(
                                    "Query embedding failed ({err}); falling back to keyword search"
                                );
                                None
                            }
                        }
                    }
                    Err(err) => {
                        warn!(
                            "Semantic runtime unavailable ({err}); falling back to keyword search"
                        );
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };
        let embed_ms = embed_start.elapsed().as_millis() as u64;

        let search_start = Instant::now();
        let searcher =
            state_cloned.with_active(|active, paths| active.ensure_searcher(&paths.index_db_path))?;
        if !searcher.vectors_loaded() {
            searcher
                .load_vectors()
                .map_err(|e| format!("Failed to load AI vector buffer: {e}"))?;
        }
        state_cloned.touch_activity();
        let mut response = searcher
            .search(&req, query_vec.as_deref())
            .map_err(|e| format!("AI search failed: {e}"))?;
        let search_ms = search_start.elapsed().as_millis() as u64;

        state_cloned.ensure_idle_reaper();

        response.embed_ms = embed_ms;
        response.search_ms = search_ms;
        response.elapsed_ms = total_start.elapsed().as_millis() as u64;
        Ok(response)
    })
    .await
    .map_err(|e| format!("AI search task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_find_similar(
    path: String,
    color_hex: Option<String>,
    limit: Option<usize>,
    state: State<'_, AiModuleState>,
) -> Result<AiSearchResponse, String> {
    if path.trim().is_empty() {
        return Err("Reference path cannot be empty".to_string());
    }
    let request = AiSearchRequest {
        color_hex,
        similar_to_path: Some(path),
        limit: limit.unwrap_or(DEFAULT_SEARCH_LIMIT),
        ..AiSearchRequest::default()
    };
    ai_search(request, state).await
}

#[tauri::command]
pub async fn ai_search_clipboard_image(
    app: AppHandle,
    limit: Option<usize>,
    color_hex: Option<String>,
    state: State<'_, AiModuleState>,
) -> Result<AiSearchResponse, String> {
    let cfg = state.require_enabled_config()?;
    let model_status = inspect_models(&state.0.paths.models_dir);
    if !model_status.media_model_ready {
        return Err(
            "Multimodal vision/audio model is required for clipboard image search".to_string(),
        );
    }

    let image_bytes = read_clipboard_image_bytes_async(app).await?;
    let state_cloned = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        let total_start = Instant::now();
        let embed_start = Instant::now();
        let mime = detect_image_mime(&image_bytes);
        let llama = state_cloned.ensure_llama_for_mode(&cfg, RuntimeMode::Multimodal)?;
        let query_vec = llama
            .embed_image_bytes(&image_bytes, mime)
            .map_err(|e| format!("Failed to embed clipboard image: {e}"))?;
        let embed_ms = embed_start.elapsed().as_millis() as u64;

        let req = AiSearchRequest {
            color_hex,
            query_image_base64: Some("clipboard".to_string()),
            mrl_dim: Some(cfg.mrl_dim),
            limit: limit.unwrap_or(DEFAULT_SEARCH_LIMIT),
            ..AiSearchRequest::default()
        };

        let search_start = Instant::now();
        let searcher =
            state_cloned.with_active(|active, paths| active.ensure_searcher(&paths.index_db_path))?;
        if !searcher.vectors_loaded() {
            searcher
                .load_vectors()
                .map_err(|e| format!("Failed to load AI vector buffer: {e}"))?;
        }
        state_cloned.touch_activity();
        let mut response = searcher
            .search(&req, Some(&query_vec))
            .map_err(|e| format!("Clipboard image search failed: {e}"))?;
        let search_ms = search_start.elapsed().as_millis() as u64;

        state_cloned.ensure_idle_reaper();

        response.embed_ms = embed_ms;
        response.search_ms = search_ms;
        response.elapsed_ms = total_start.elapsed().as_millis() as u64;
        Ok(response)
    })
    .await
    .map_err(|e| format!("Clipboard image search task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_open_hit(
    path: String,
    loc: Option<f64>,
    modality: FileModality,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_hit_impl(&path, loc, modality))
        .await
        .map_err(|e| format!("Open AI hit task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_browse_assets(
    request: AiBrowseRequest,
    state: State<'_, AiModuleState>,
) -> Result<AiBrowseResponse, String> {
    let _cfg = state.require_enabled_config()?;
    let state_cloned = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        if !state_cloned.0.paths.index_db_path.exists() {
            return Ok(AiBrowseResponse {
                hits: Vec::new(),
                total: 0,
                has_more: false,
                elapsed_ms: 0,
            });
        }
        let store =
            state_cloned.with_active(|active, paths| active.ensure_store(&paths.index_db_path))?;
        state_cloned.touch_activity();
        browse_assets(&store, &request).map_err(|e| format!("AI browse assets failed: {e}"))
    })
    .await
    .map_err(|e| format!("AI browse assets task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_get_library_insights(
    state: State<'_, AiModuleState>,
) -> Result<AiLibraryInsights, String> {
    let _cfg = state.require_enabled_config()?;
    let state_cloned = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        if !state_cloned.0.paths.index_db_path.exists() {
            return Ok(AiLibraryInsights {
                total_files: 0,
                indexed_files: 0,
                failed_files: 0,
                vector_count: 0,
                modality_counts: Vec::new(),
                color_cloud: Vec::new(),
                subfolders: Vec::new(),
                recent_failures: Vec::new(),
                top_tags: Vec::new(),
                starred_count: 0,
            });
        }
        let store =
            state_cloned.with_active(|active, paths| active.ensure_store(&paths.index_db_path))?;
        state_cloned.touch_activity();
        library_insights(&store).map_err(|e| format!("AI library insights failed: {e}"))
    })
    .await
    .map_err(|e| format!("AI library insights task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_get_similar_clusters(
    request: AiClusterRequest,
    state: State<'_, AiModuleState>,
) -> Result<AiClustersResponse, String> {
    let _cfg = state.require_enabled_config()?;
    let state_cloned = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        if !state_cloned.0.paths.index_db_path.exists() {
            return Ok(AiClustersResponse {
                clusters: Vec::new(),
                total_clustered_files: 0,
                total_evaluated_files: 0,
                elapsed_ms: 0,
            });
        }
        let store =
            state_cloned.with_active(|active, paths| active.ensure_store(&paths.index_db_path))?;
        state_cloned.touch_activity();
        cluster_similar_files(&store, &request)
            .map_err(|e| format!("AI similar clustering failed: {e}"))
    })
    .await
    .map_err(|e| format!("AI similar clustering task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_get_visual_map(
    request: AiVisualMapRequest,
    state: State<'_, AiModuleState>,
) -> Result<AiVisualMapResponse, String> {
    let _cfg = state.require_enabled_config()?;
    let state_cloned = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        if !state_cloned.0.paths.index_db_path.exists() {
            return Ok(AiVisualMapResponse {
                points: Vec::new(),
                edges: Vec::new(),
                total_candidates: 0,
                elapsed_ms: 0,
            });
        }
        let store =
            state_cloned.with_active(|active, paths| active.ensure_store(&paths.index_db_path))?;
        state_cloned.touch_activity();
        compute_visual_map(&store, &request).map_err(|e| format!("AI visual map failed: {e}"))
    })
    .await
    .map_err(|e| format!("AI visual map task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_retry_failed(
    app: AppHandle,
    state: State<'_, AiModuleState>,
) -> Result<usize, String> {
    let cfg = state.require_enabled_config()?;
    if state.0.is_indexing.load(Ordering::Acquire) {
        return Err("AI indexing is already in progress".to_string());
    }

    let state_cloned = state.inner().clone();
    let (reset_count, fallback_folders) = tauri::async_runtime::spawn_blocking(move || {
        if !state_cloned.0.paths.index_db_path.exists() {
            return Ok::<(usize, Vec<String>), String>((0, Vec::new()));
        }
        let store =
            state_cloned.with_active(|active, paths| active.ensure_store(&paths.index_db_path))?;
        let reset = store
            .reset_failed_files()
            .map_err(|e| format!("Failed to reset failed AI files: {e}"))?;
        let summary_folders = if reset > 0 {
            store
                .folder_summaries()
                .unwrap_or_default()
                .into_iter()
                .map(|s| s.path)
                .collect()
        } else {
            Vec::new()
        };
        Ok((reset, summary_folders))
    })
    .await
    .map_err(|e| format!("AI retry failed task failed: {e}"))??;

    if reset_count > 0 {
        let target_folders = if !cfg.indexed_folders.is_empty() {
            cfg.indexed_folders
        } else {
            fallback_folders
        };
        if !target_folders.is_empty() {
            start_index_job(app, Some(target_folders), false, state.inner().clone())?;
        }
    }

    Ok(reset_count)
}

#[tauri::command]
pub async fn ai_set_annotation(
    path: String,
    tags: Vec<String>,
    note: Option<String>,
    starred: bool,
    state: State<'_, AiModuleState>,
) -> Result<FileAnnotation, String> {
    let _cfg = state.require_enabled_config()?;
    is_valid_safe_absolute_path(&path)?;

    let state_cloned = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store =
            state_cloned.with_active(|active, paths| active.ensure_store(&paths.index_db_path))?;
        store
            .set_file_annotation(&path, tags, note, starred)
            .map_err(|e| format!("保存标注失败: {e}"))
    })
    .await
    .map_err(|e| format!("AI annotation task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_batch_add_tag(
    paths: Vec<String>,
    tag: String,
    state: State<'_, AiModuleState>,
) -> Result<usize, String> {
    let _cfg = state.require_enabled_config()?;
    for p in &paths {
        is_valid_safe_absolute_path(p)?;
    }

    let state_cloned = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store =
            state_cloned.with_active(|active, paths| active.ensure_store(&paths.index_db_path))?;
        store
            .batch_add_tag(&paths, &tag)
            .map_err(|e| format!("批量打标签失败: {e}"))
    })
    .await
    .map_err(|e| format!("AI batch tag task failed: {e}"))?
}

#[tauri::command]
pub async fn ai_list_tags(state: State<'_, AiModuleState>) -> Result<Vec<TagCount>, String> {
    let _cfg = state.require_enabled_config()?;

    let state_cloned = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !state_cloned.0.paths.index_db_path.exists() {
            return Ok(Vec::new());
        }
        let store =
            state_cloned.with_active(|active, paths| active.ensure_store(&paths.index_db_path))?;
        store
            .list_all_tags()
            .map_err(|e| format!("读取标签列表失败: {e}"))
    })
    .await
    .map_err(|e| format!("AI list tags task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_off_state_never_creates_dirs_or_runtime() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("velo-ai-bridge-test-{unique}"));
        assert!(!root.exists());

        let state = AiModuleState::with_paths(AiPaths::from_root(root.clone()));
        assert!(!state.0.config.read().enabled);
        assert!(state.0.runtime.lock().is_none());
        assert!(!root.exists(), "default-OFF must not create directories");
        assert!(state.require_enabled_config().is_err());

        // Shutdown on idle disabled state must be a safe no-op.
        state.shutdown_on_app_exit();
        assert!(!root.exists());
    }

    #[test]
    fn sanitize_config_preserves_manual_resident_and_normalizes_dims() {
        let cfg = sanitize_config(AiConfig {
            mrl_dim: 999,
            idle_unload_secs: 0,
            custom_llama_path: Some("   ".to_string()),
            ..AiConfig::default()
        });
        assert_eq!(cfg.mrl_dim, 768);
        assert_eq!(cfg.idle_unload_secs, 0);
        assert_eq!(cfg.custom_llama_path, None);

        let clamped = sanitize_config(AiConfig {
            mrl_dim: 256,
            idle_unload_secs: 3,
            ..AiConfig::default()
        });
        assert_eq!(clamped.mrl_dim, 256);
        assert_eq!(clamped.idle_unload_secs, MIN_IDLE_UNLOAD_SECS);
    }

    #[test]
    fn safe_path_and_mime_helpers_validate_inputs() {
        assert!(is_valid_safe_absolute_path("").is_err());
        assert!(is_valid_safe_absolute_path("relative/path.png").is_err());
        assert!(is_valid_safe_absolute_path("/tmp/bad\0path.png").is_err());
        assert_eq!(
            detect_image_mime(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
            "image/png"
        );
        assert_eq!(detect_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(detect_image_mime(b"II*\0rest"), "image/tiff");
    }

    #[test]
    fn paused_or_cancelled_sink_does_not_mark_file_failed() {
        struct FailingEmbedder;
        impl EmbedderBackend for FailingEmbedder {
            fn embed_text_query(&self, _: &str) -> AnyResult<Vec<f32>> {
                Err(anyhow!("aborted"))
            }
            fn embed_code_query(&self, _: &str) -> AnyResult<Vec<f32>> {
                Err(anyhow!("aborted"))
            }
            fn embed_document(&self, _: &str, _: &str) -> AnyResult<Vec<f32>> {
                Err(anyhow!("aborted"))
            }
            fn embed_image_bytes(&self, _: &[u8], _: &str) -> AnyResult<Vec<f32>> {
                Err(anyhow!("aborted"))
            }
            fn embed_audio_bytes(&self, _: &[u8], _: &str) -> AnyResult<Vec<f32>> {
                Err(anyhow!("aborted"))
            }
            fn mode(&self) -> RuntimeMode {
                RuntimeMode::Stopped
            }
            fn shutdown(&self) {}
        }

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("velo-ai-sink-test-{unique}"));
        let sample = root.join("note.txt");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&sample, "hello enamel").unwrap();

        let state = AiModuleState::with_paths(AiPaths::from_root(root.clone()));
        state.0.config.write().enabled = true;
        let store = Arc::new(IndexStore::open_in_memory().unwrap());
        let control = Arc::new(IndexWorkerControl::new());
        assert!(control.try_begin(1));
        control.pause();

        let path_str = sample.to_string_lossy().into_owned();
        let mut map = HashMap::new();
        map.insert(
            path_str.clone(),
            DiscoveredFile {
                path: sample.clone(),
                folder_root: root.to_string_lossy().into_owned(),
                modality: FileModality::Document,
                mtime: 1,
                size: 12,
            },
        );

        let sink = VeloIndexWorkSink {
            files_by_path: map,
            store: Arc::clone(&store),
            cfg: AiConfig {
                enabled: true,
                ..AiConfig::default()
            },
            media_model_ready: false,
            force_reindex: true,
            control: Arc::clone(&control),
            state,
            ocr_session: VisionOcrSession::new(),
        };

        assert!(sink.process_item(&path_str, &FailingEmbedder).is_ok());
        assert_eq!(store.stats().unwrap().failed_files, 0);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn failed_sink_records_full_error_chain_and_resets_cleanly() {
        use std::sync::atomic::AtomicUsize;

        struct NestedFailingEmbedder {
            image_calls: AtomicUsize,
        }
        impl EmbedderBackend for NestedFailingEmbedder {
            fn embed_text_query(&self, _: &str) -> AnyResult<Vec<f32>> {
                Err(anyhow!("root cause"))
            }
            fn embed_code_query(&self, _: &str) -> AnyResult<Vec<f32>> {
                Err(anyhow!("root cause"))
            }
            fn embed_document(&self, _: &str, _: &str) -> AnyResult<Vec<f32>> {
                Err(anyhow!("root text cause")).context("outer doc wrapper")
            }
            fn embed_image_bytes(&self, _: &[u8], _: &str) -> AnyResult<Vec<f32>> {
                self.image_calls.fetch_add(1, Ordering::Relaxed);
                Err(anyhow!("llama-server HTTP 500: tokenize error"))
                    .context("multimodal request failed")
            }
            fn embed_audio_bytes(&self, _: &[u8], _: &str) -> AnyResult<Vec<f32>> {
                Err(anyhow!("root cause"))
            }
            fn mode(&self) -> RuntimeMode {
                RuntimeMode::Multimodal
            }
            fn shutdown(&self) {}
        }

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("velo-ai-fail-detail-{unique}"));
        std::fs::create_dir_all(&root).unwrap();
        let sample = root.join("enamel.webp");
        // Minimal valid WebP RIFF header + small RGB payload via `velo_ai` / raw bytes (failure happens in embedder).
        std::fs::write(&sample, b"RIFF\x10\x00\x00\x00WEBPVP8 ").unwrap();

        let state = AiModuleState::with_paths(AiPaths::from_root(root.clone()));
        state.0.config.write().enabled = true;
        let store = Arc::new(IndexStore::open_in_memory().unwrap());
        let control = Arc::new(IndexWorkerControl::new());
        assert!(control.try_begin(1));

        let path_str = sample.to_string_lossy().into_owned();
        let mut map = HashMap::new();
        map.insert(
            path_str.clone(),
            DiscoveredFile {
                path: sample.clone(),
                folder_root: root.to_string_lossy().into_owned(),
                modality: FileModality::Image,
                mtime: 42,
                size: 16,
            },
        );

        let sink = VeloIndexWorkSink {
            files_by_path: map,
            store: Arc::clone(&store),
            cfg: AiConfig {
                enabled: true,
                enable_ocr: false,
                ..AiConfig::default()
            },
            media_model_ready: true,
            force_reindex: true,
            control: Arc::clone(&control),
            state,
            ocr_session: VisionOcrSession::new(),
        };

        let embedder = NestedFailingEmbedder {
            image_calls: AtomicUsize::new(0),
        };
        assert!(sink.process_item(&path_str, &embedder).is_err());
        assert_eq!(
            embedder.image_calls.load(Ordering::Relaxed),
            1,
            "HTTP/runtime errors must not trigger a redundant sips transcode + second embed"
        );
        let failures = store.list_recent_failures(5).unwrap();
        assert_eq!(failures.len(), 1);
        assert!(
            failures[0].error.contains("llama-server HTTP 500: tokenize error"),
            "expected full cause chain in error_detail, got: {}",
            failures[0].error
        );
        assert_eq!(store.reset_failed_files().unwrap(), 1);
        assert_eq!(store.stats().unwrap().failed_files, 0);
        assert!(store.needs_reindex(&path_str, 42, 16).unwrap());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    #[ignore = "Requires locally downloaded EmbeddingGemma 2 models, llama-server, and real enamel .webp samples"]
    fn live_end_to_end_enamel_visual_studio_smoke() {
        struct CleanupGuard {
            tmp_root: PathBuf,
            llama: Arc<LlamaRuntime>,
        }
        impl Drop for CleanupGuard {
            fn drop(&mut self) {
                self.llama.terminate();
                let _ = std::fs::remove_dir_all(&self.tmp_root);
            }
        }

        let default_paths = AiPaths::default_paths();
        let model_status = inspect_models(&default_paths.models_dir);
        assert!(
            model_status.text_model_ready && model_status.media_model_ready,
            "Both text and mmproj EmbeddingGemma 2 models must be downloaded in {}",
            default_paths.models_dir.display()
        );

        let photo_dir = PathBuf::from("/Users/jason/Desktop/图片");
        let sample_names = [
            "2.[景之蓝]包富贵的✨这支发簪配旗袍真的很绝❗️(2025年08月15日16时51分39秒).webp",
            "5.[景之蓝]中式美学｜祥云发簪，让好运缀在青丝间～(2025年08月13日17时37分12秒).webp",
            "4.[景之蓝]好看的胸针挑花眼💫(2025年10月05日18时27分46秒).webp",
            "6.[景之蓝]胸针合集｜小预算❗️且有温度的教师节礼物🎁(2025年09月03日16时26分28秒).webp",
            "16.绿度母.webp",
            "17.白度母.webp",
            "4.[景之蓝]紫蝶🦋秋天第一条项链❗️绝了～(2025年09月18日19时54分12秒).webp",
            "3.[景之蓝]万万没想到！双11耳钉活动这么简单直接❗️(2025年10月24日19时57分25秒).webp",
            "1.[景之蓝]非遗珐琅婚嫁礼｜伏羲龙凤玉盘太🉑了✨(2026年05月02日10时48分22秒).webp",
            "2.[景之蓝]非遗珐琅婚嫁礼｜伏羲龙凤玉盘太🉑了✨(2026年05月02日10时48分22秒).webp",
        ];

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let tmp_root = std::env::temp_dir().join(format!("velo-ai-live-e2e-{unique}"));
        std::fs::create_dir_all(&tmp_root).unwrap();
        let tmp_db = tmp_root.join("index.sqlite");

        // Strictly read-only models from default_paths.models_dir; temporary SQLite DB in /tmp!
        let llama = Arc::new(LlamaRuntime::with_app_bin_dir(
            default_paths.models_dir.clone(),
            None,
            Some(default_paths.app_bin_dir.clone()),
        ));
        let _guard = CleanupGuard {
            tmp_root: tmp_root.clone(),
            llama: Arc::clone(&llama),
        };

        let store = Arc::new(IndexStore::open(&tmp_db).unwrap());
        let state = AiModuleState::with_paths(AiPaths {
            config_path: tmp_root.join("config.json"),
            models_dir: default_paths.models_dir.clone(),
            index_db_path: tmp_db.clone(),
            app_bin_dir: default_paths.app_bin_dir.clone(),
        });
        state.0.config.write().enabled = true;
        let control = Arc::new(IndexWorkerControl::new());
        assert!(control.try_begin(sample_names.len()));

        let mut files_by_path = HashMap::new();
        let mut paths_list = Vec::new();
        for name in &sample_names {
            let p = photo_dir.join(name);
            assert!(p.is_file(), "missing real test photo: {}", p.display());
            let meta = std::fs::metadata(&p).unwrap();
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let p_str = p.to_string_lossy().into_owned();
            files_by_path.insert(
                p_str.clone(),
                DiscoveredFile {
                    path: p,
                    folder_root: photo_dir.to_string_lossy().into_owned(),
                    modality: FileModality::Image,
                    mtime,
                    size: meta.len(),
                },
            );
            paths_list.push(p_str);
        }

        let sink = VeloIndexWorkSink {
            files_by_path,
            store: Arc::clone(&store),
            cfg: AiConfig {
                enabled: true,
                enable_ocr: false,
                ..AiConfig::default()
            },
            media_model_ready: true,
            force_reindex: true,
            control: Arc::clone(&control),
            state,
            ocr_session: VisionOcrSession::new(),
        };

        // 1. Index all 10 real .webp photos via VeloIndexWorkSink + real EmbeddingGemma 2.
        let t_index = Instant::now();
        for p in &paths_list {
            sink.process_item(p, llama.as_ref())
                .unwrap_or_else(|e| panic!("failed to index {p}: {e:#}"));
        }
        let index_elapsed = t_index.elapsed();

        let stats = store.stats().unwrap();
        println!(
            "[LIVE E2E] Indexed {} files in {:.2}s (failed={}, vectors={})",
            stats.indexed_files,
            index_elapsed.as_secs_f64(),
            stats.failed_files,
            stats.vector_count
        );
        assert_eq!(stats.indexed_files, sample_names.len());
        assert_eq!(stats.failed_files, 0);
        assert_eq!(stats.vector_count, sample_names.len());

        let primary_vecs = store.load_primary_file_vectors().unwrap();
        assert_eq!(primary_vecs.len(), sample_names.len());
        for pv in &primary_vecs {
            assert_eq!(pv.vec.len(), velo_ai::EMBEDDING_DIM);
            assert!(pv.vec.iter().all(|v| v.is_finite()));
            let norm: f32 = pv.vec.iter().map(|v| v * v).sum::<f32>().sqrt();
            assert!((norm - 1.0).abs() < 0.02, "non-unit norm {norm} for {}", pv.filename);
            assert!(
                !pv.dominant_colors.is_empty(),
                "expected Lab dominant colors for {}",
                pv.filename
            );
            assert!(pv.width.is_some() && pv.height.is_some());
        }

        // 2. Semantic retrieval (pure visual cosine + production HybridSearcher)
        let searcher = HybridSearcher::new(Arc::clone(&store));
        searcher.load_vectors().unwrap();

        let queries = [
            ("发簪", "发簪"),
            ("胸针", "胸针"),
            ("绿度母", "绿度母"),
        ];
        for (query, expected_substr) in queries {
            let qvec = llama.embed_text_query(query).unwrap();
            assert_eq!(qvec.len(), velo_ai::EMBEDDING_DIM);

            // Pure cosine ranking (no filename/FTS boost)
            let mut pure_ranked: Vec<(&str, f32)> = primary_vecs
                .iter()
                .map(|pv| {
                    let dot: f32 = pv.vec.iter().zip(&qvec).map(|(a, b)| a * b).sum();
                    (pv.filename.as_str(), dot)
                })
                .collect();
            pure_ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
            let pure_top3: Vec<String> = pure_ranked
                .iter()
                .take(3)
                .map(|(name, cos)| format!("{name} ({cos:.4})"))
                .collect();
            println!("[LIVE E2E] Pure cosine top-3 for \"{query}\": {}", pure_top3.join(" | "));
            assert!(
                pure_ranked
                    .iter()
                    .take(3)
                    .any(|(name, _)| name.contains(expected_substr)),
                "Pure visual cosine top-3 for '{query}' missed '{expected_substr}': {pure_top3:?}"
            );

            // Production hybrid ranking
            let req = AiSearchRequest {
                query: query.to_string(),
                modalities: vec![FileModality::Image],
                mrl_dim: Some(768),
                limit: 5,
                ..AiSearchRequest::default()
            };
            let res = searcher.search(&req, Some(&qvec)).unwrap();
            let hybrid_top3: Vec<String> = res
                .hits
                .iter()
                .take(3)
                .map(|h| {
                    format!(
                        "{} (score={:.3}, cos={:.4})",
                        h.filename,
                        h.score,
                        h.cosine.unwrap_or(0.0)
                    )
                })
                .collect();
            println!("[LIVE E2E] Hybrid top-3 for \"{query}\": {}", hybrid_top3.join(" | "));
            assert!(
                res.hits
                    .iter()
                    .take(3)
                    .any(|h| h.filename.contains(expected_substr)),
                "Hybrid top-3 for '{query}' missed '{expected_substr}': {hybrid_top3:?}"
            );
        }

        // 3. Browse assets
        let browse = browse_assets(&store, &AiBrowseRequest::default()).unwrap();
        assert_eq!(browse.total, sample_names.len());
        assert_eq!(browse.hits.len(), sample_names.len());

        // 4. Library insights & real enamel Color Cloud
        let insights = library_insights(&store).unwrap();
        println!(
            "[LIVE E2E] Color Cloud ({} clusters): {}",
            insights.color_cloud.len(),
            insights
                .color_cloud
                .iter()
                .map(|c| format!("{} {} ({}x)", c.label, c.hex, c.count))
                .collect::<Vec<_>>()
                .join(", ")
        );
        assert_eq!(insights.indexed_files, sample_names.len());
        assert_eq!(insights.failed_files, 0);
        assert!(!insights.color_cloud.is_empty());

        // 5. Visual similarity clustering
        let clusters = cluster_similar_files(
            &store,
            &AiClusterRequest {
                threshold: Some(0.75),
                min_size: Some(2),
                max_clusters: Some(20),
                modalities: Vec::new(),
                folders: Vec::new(),
            },
        )
        .unwrap();
        println!(
            "[LIVE E2E] Clusters (threshold=0.75): {} clusters, {}/{} files clustered ({}ms)",
            clusters.clusters.len(),
            clusters.total_clustered_files,
            clusters.total_evaluated_files,
            clusters.elapsed_ms
        );
        for c in &clusters.clusters {
            println!(
                "  - [{}] avg_sim={:.4} members={:?}",
                c.title,
                c.avg_similarity,
                c.members.iter().map(|m| m.filename.as_str()).collect::<Vec<_>>()
            );
        }
        assert_eq!(clusters.total_evaluated_files, sample_names.len());
        assert!(!clusters.clusters.is_empty(), "expected at least one real enamel cluster");

        // 6. 2D semantic constellation map with focus_path = 16.绿度母.webp
        let focus_tara = photo_dir.join("16.绿度母.webp").to_string_lossy().into_owned();
        let vmap = compute_visual_map(
            &store,
            &AiVisualMapRequest {
                modalities: Vec::new(),
                folders: Vec::new(),
                limit: Some(100),
                focus_path: Some(focus_tara),
                neighbor_k: Some(4),
            },
        )
        .unwrap();
        println!(
            "[LIVE E2E] Visual Map: {} points, {} edges ({}ms); nearest to 绿度母: {:?}",
            vmap.points.len(),
            vmap.edges.len(),
            vmap.elapsed_ms,
            vmap.edges
                .iter()
                .map(|e| format!(
                    "{} ({:.4})",
                    Path::new(&e.target_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(&e.target_path),
                    e.similarity
                ))
                .collect::<Vec<_>>()
        );
        assert_eq!(vmap.points.len(), sample_names.len());
        assert_eq!(vmap.edges.len(), 4);
        assert!(
            vmap.points
                .iter()
                .all(|pt| pt.x.is_finite() && pt.y.is_finite() && (0.0..=1.0).contains(&pt.x) && (0.0..=1.0).contains(&pt.y))
        );

        llama.terminate();
    }
}
