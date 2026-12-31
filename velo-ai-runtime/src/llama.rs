//! On-demand `llama-server` process manager and EmbeddingGemma 2 HTTP client.
//!
//! Verified against `/opt/homebrew/bin/llama-server` (version 1.1.0, build 12774):
//! - Endpoints: `GET /health`, `GET /props`, `POST /embedding`, `POST /embeddings`, `POST /v1/embeddings`
//! - Dynamic media marker: build 12774 randomizes `media_marker` per process unless
//!   `LLAMA_MEDIA_MARKER` is set, and exposes the active value at `GET /props` (`"media_marker"`).
//!   We read it from `GET /props` after `/health` (falling back to `<__media__>` if omitted)
//!   so randomized marker defense stays intact and requests never fail tokenization.
//! - Native multimodal prompt object keys: `prompt_string`, `multimodal_data`
//! - Flags: `-m`, `--mmproj`, `--no-mmproj`, `--embedding`, `--pooling mean`,
//!   `--embd-normalize 2`, `--host 127.0.0.1`, `--port`, `-ngl all`, `--flash-attn auto`,
//!   `--no-webui`, `--no-slots`, `-c`, `-b`, `-ub`, `-np 1`, `--no-warmup`, `--image-max-tokens`.

use crate::models::{MMPROJ_FILENAME, TEXT_MODEL_FILENAME, find_in_hf_cache};
use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use image::{ImageFormat, imageops::FilterType};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{Cursor, Read},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tracing::{debug, info, warn};
use ureq::Agent;

/// EmbeddingGemma 2 full output vector dimension.
pub const EMBEDDING_DIM: usize = 768;

/// Gemma 4 vision token budgets supported by EmbeddingGemma 2.
pub const IMAGE_TOKEN_BUDGETS: [u32; 5] = [70, 140, 280, 560, 1120];

/// Default image token budget for fast local multimodal indexing on Apple Silicon.
pub const DEFAULT_IMAGE_TOKEN_BUDGET: u32 = 280;

/// Pixel alignment per vision token (patch 16 × pooling 3 = 48 px).
pub const IMAGE_PATCH_ALIGN: u32 = 48;

/// Default startup readiness timeout when spawning `llama-server`.
pub const DEFAULT_STARTUP_TIMEOUT: Duration = Duration::from_secs(60);

/// Default per-request embedding timeout.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// Default fallback media marker if a `llama-server` build omits `media_marker` from `/props`.
pub const DEFAULT_MEDIA_MARKER: &str = "<__media__>";

/// Maximum bytes retained from `llama-server` stderr for diagnostic error messages.
const STDERR_TAIL_CAPACITY: usize = 8 * 1024;
/// Maximum bytes appended to an error string when reporting `llama-server` stderr.
const STDERR_ERROR_SNIPPET_BYTES: usize = 1536;

/// Strict memory lifecycle modes for `llama-server`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeMode {
    /// No `llama-server` process running (0 MB RAM).
    #[default]
    Stopped,
    /// Only `embeddinggemma-2-Q8_0.gguf` loaded (~250 MB RAM, `--no-mmproj`).
    #[serde(rename = "query_text")]
    QueryTextOnly,
    /// Text encoder + `mmproj-embeddinggemma-2-Q8_0.gguf` loaded (~1 GB RAM).
    Multimodal,
}

/// Detection result for the local `llama-server` executable.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LlamaServerInfo {
    pub found: bool,
    pub path: Option<PathBuf>,
    pub version: Option<String>,
}

/// Abstract embedding backend so runtime/worker/tests decouple cleanly from `llama-server`.
pub trait EmbedderBackend: Send + Sync {
    fn embed_text_query(&self, query: &str) -> Result<Vec<f32>>;
    fn embed_code_query(&self, query: &str) -> Result<Vec<f32>>;
    fn embed_document(&self, title: &str, content: &str) -> Result<Vec<f32>>;
    fn embed_image_bytes(&self, bytes: &[u8], mime_type: &str) -> Result<Vec<f32>>;
    fn embed_audio_bytes(&self, bytes: &[u8], mime_type: &str) -> Result<Vec<f32>>;
    fn mode(&self) -> RuntimeMode;
    fn shutdown(&self);
}

/// Official EmbeddingGemma 2 search query prompt prefix.
pub fn format_search_query(query: &str) -> String {
    format!("task: search result | query: {query}")
}

/// Official EmbeddingGemma 2 code retrieval prompt prefix.
pub fn format_code_query(query: &str) -> String {
    format!("task: code retrieval | query: {query}")
}

/// Official EmbeddingGemma 2 document prompt prefix.
pub fn format_document(title: &str, content: &str) -> String {
    format!("title: {title} | text: {content}")
}

/// Snaps an arbitrary token budget to the nearest supported Gemma 4 budget tier.
pub fn snap_token_budget(budget: u32) -> u32 {
    IMAGE_TOKEN_BUDGETS
        .iter()
        .copied()
        .min_by_key(|&tier| tier.abs_diff(budget))
        .unwrap_or(DEFAULT_IMAGE_TOKEN_BUDGET)
}

/// Computes 48px-aligned target dimensions whose token count `(w/48)*(h/48)` fits `token_budget`.
pub fn compute_gemma4_image_size(orig_w: u32, orig_h: u32, token_budget: u32) -> (u32, u32) {
    let budget = snap_token_budget(token_budget);
    let orig_w = orig_w.max(1);
    let orig_h = orig_h.max(1);

    let align = IMAGE_PATCH_ALIGN as f64;
    let max_pixels = (budget as f64) * align * align;
    let orig_pixels = (orig_w as f64) * (orig_h as f64);
    let scale = if orig_pixels > max_pixels {
        (max_pixels / orig_pixels).sqrt()
    } else {
        1.0
    };

    let scaled_w = (orig_w as f64) * scale;
    let scaled_h = (orig_h as f64) * scale;

    let mut tw = ((scaled_w / align).round() as u32).max(1);
    let mut th = ((scaled_h / align).round() as u32).max(1);

    while tw.saturating_mul(th) > budget {
        if tw == 1 && th == 1 {
            break;
        }
        let w_err = (tw as f64) - (scaled_w / align);
        let h_err = (th as f64) - (scaled_h / align);
        if (w_err >= h_err && tw > 1) || th == 1 {
            tw -= 1;
        } else {
            th -= 1;
        }
    }

    (tw * IMAGE_PATCH_ALIGN, th * IMAGE_PATCH_ALIGN)
}

/// Decodes an image, resizes it to the 48px-aligned EmbeddingGemma 2 token budget, and encodes JPEG.
pub fn resize_for_embeddinggemma(image_bytes: &[u8], token_budget: u32) -> Result<Vec<u8>> {
    let img = image::load_from_memory(image_bytes).context("failed to decode image bytes")?;
    let (tw, th) = compute_gemma4_image_size(img.width(), img.height(), token_budget);
    let resized = if img.width() == tw && img.height() == th {
        img
    } else {
        img.resize_exact(tw, th, FilterType::Triangle)
    };

    let mut out = Cursor::new(Vec::new());
    let rgb = resized.to_rgb8();
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
    rgb.write_with_encoder(encoder)
        .context("failed to encode resized image as JPEG")?;
    let _ = ImageFormat::Jpeg;
    Ok(out.into_inner())
}

/// Convenience wrapper resizing an image with [`DEFAULT_IMAGE_TOKEN_BUDGET`] (280 tokens).
pub fn resize_image_with_default_budget(image_bytes: &[u8]) -> Result<Vec<u8>> {
    resize_for_embeddinggemma(image_bytes, DEFAULT_IMAGE_TOKEN_BUDGET)
}

/// Validates finiteness, non-zero norm, and optional dimension, then L2-normalizes in place.
pub fn l2_normalize_checked(mut vec: Vec<f32>, expected_dim: Option<usize>) -> Result<Vec<f32>> {
    if vec.is_empty() {
        bail!("embedding vector is empty");
    }
    if let Some(dim) = expected_dim
        && vec.len() != dim
    {
        bail!("embedding dimension mismatch: expected {dim}, got {}", vec.len());
    }

    let mut sum_sq = 0.0f64;
    for &x in &vec {
        if !x.is_finite() {
            bail!("embedding vector contains non-finite value: {x}");
        }
        sum_sq += (x as f64) * (x as f64);
    }

    let norm = sum_sq.sqrt();
    if !norm.is_finite() || norm <= 1e-12 {
        bail!("embedding vector has zero or degenerate norm");
    }

    let inv = 1.0 / norm;
    for x in &mut vec {
        *x = ((*x as f64) * inv) as f32;
    }
    Ok(vec)
}

/// Detects `llama-server` using priority: `custom_path` -> `/opt/homebrew/bin` -> `/usr/local/bin` -> `PATH`.
pub fn detect_llama_server(custom_path: Option<&str>) -> LlamaServerInfo {
    detect_llama_server_with_app_bin(custom_path, None)
}

/// Detects `llama-server` including an optional app-support `bin` directory between `custom_path` and Homebrew.
pub fn detect_llama_server_with_app_bin(
    custom_path: Option<&str>,
    app_bin_dir: Option<&Path>,
) -> LlamaServerInfo {
    let mut candidates = Vec::new();

    if let Some(custom) = custom_path.map(str::trim).filter(|s| !s.is_empty()) {
        candidates.push(PathBuf::from(custom));
    }
    if let Some(bin_dir) = app_bin_dir {
        candidates.push(bin_dir.join("llama-server"));
    }
    candidates.push(PathBuf::from("/opt/homebrew/bin/llama-server"));
    candidates.push(PathBuf::from("/usr/local/bin/llama-server"));

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join("llama-server");
            if !candidates.contains(&p) {
                candidates.push(p);
            }
        }
    }

    for candidate in candidates {
        if !is_executable_file(&candidate) {
            continue;
        }
        if let Some(version) = probe_llama_version(&candidate) {
            return LlamaServerInfo {
                found: true,
                path: Some(candidate),
                version: Some(version),
            };
        }
    }

    LlamaServerInfo::default()
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn probe_llama_version(path: &Path) -> Option<String> {
    let mut child = Command::new(path)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output().ok()?;
                if !status.success() {
                    return None;
                }
                let combined = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                );
                let line = combined
                    .lines()
                    .map(str::trim)
                    .find(|l| !l.is_empty())
                    .unwrap_or("unknown");
                return Some(line.to_string());
            }
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Allocates an ephemeral free localhost TCP port on `127.0.0.1`.
pub fn find_free_localhost_port() -> Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .context("failed to bind ephemeral localhost port")?;
    let port = listener
        .local_addr()
        .context("failed to read ephemeral local_addr")?
        .port();
    Ok(port)
}

/// Builds verified `llama-server` CLI arguments for the requested [`RuntimeMode`].
pub fn build_llama_server_args(
    mode: RuntimeMode,
    text_model: &Path,
    mmproj_model: Option<&Path>,
    port: u16,
) -> Result<Vec<String>> {
    if mode == RuntimeMode::Stopped {
        bail!("cannot build llama-server args for RuntimeMode::Stopped");
    }

    let ctx_size = match mode {
        RuntimeMode::QueryTextOnly => "2048",
        RuntimeMode::Multimodal => "4096",
        RuntimeMode::Stopped => unreachable!(),
    };

    let mut args = vec![
        "-m".to_string(),
        text_model.to_string_lossy().into_owned(),
        "--embedding".to_string(),
        "--pooling".to_string(),
        "mean".to_string(),
        "--embd-normalize".to_string(),
        "2".to_string(),
        "--host".to_string(),
        "127.0.0.1".to_string(),
        "--port".to_string(),
        port.to_string(),
        "-ngl".to_string(),
        "all".to_string(),
        "--flash-attn".to_string(),
        "auto".to_string(),
        "--no-webui".to_string(),
        "--no-slots".to_string(),
        "--no-warmup".to_string(),
        "-c".to_string(),
        ctx_size.to_string(),
        "-b".to_string(),
        "2048".to_string(),
        "-ub".to_string(),
        "2048".to_string(),
        "-np".to_string(),
        "1".to_string(),
    ];

    match mode {
        RuntimeMode::QueryTextOnly => {
            args.push("--no-mmproj".to_string());
        }
        RuntimeMode::Multimodal => {
            let mmproj = mmproj_model
                .ok_or_else(|| anyhow!("Multimodal mode requires mmproj model path"))?;
            args.push("--mmproj".to_string());
            args.push(mmproj.to_string_lossy().into_owned());
            args.push("--image-max-tokens".to_string());
            args.push("560".to_string());
        }
        RuntimeMode::Stopped => unreachable!(),
    }

    Ok(args)
}

/// Builds the JSON payload for text embedding via `POST /embedding`.
pub fn build_text_embedding_payload(text: &str) -> Value {
    json!({
        "content": text
    })
}

/// Builds the JSON payload for multimodal embedding (image or audio) via `POST /embedding`
/// using the default fallback marker `<__media__>`.
///
/// Prefer [`build_multimodal_embedding_payload_with_marker`] with the live server's
/// `GET /props` `"media_marker"` value on `llama-server` build 12774+.
pub fn build_multimodal_embedding_payload(raw_bytes: &[u8]) -> Value {
    build_multimodal_embedding_payload_with_marker(raw_bytes, DEFAULT_MEDIA_MARKER)
}

/// Builds the JSON payload for multimodal embedding (image or audio) via `POST /embedding`
/// using the server's active `media_marker` (from `GET /props`).
pub fn build_multimodal_embedding_payload_with_marker(
    raw_bytes: &[u8],
    media_marker: &str,
) -> Value {
    let b64 = BASE64_STANDARD.encode(raw_bytes);
    json!({
        "content": {
            "prompt_string": media_marker,
            "multimodal_data": [b64]
        }
    })
}

/// Extracts the active `media_marker` string from a `llama-server` `GET /props` JSON body.
pub fn parse_props_media_marker(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    value
        .get("media_marker")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Parses an embedding vector from any supported `llama-server` response format:
/// - `[{ "embedding": [[f32, ...]] }]`
/// - `[{ "embedding": [f32, ...] }]`
/// - `{ "embedding": [[f32, ...]] }` / `{ "embedding": [f32, ...] }`
/// - `{ "data": [{ "embedding": [f32, ...] }] }`
pub fn parse_embedding_response(body: &str) -> Result<Vec<f32>> {
    let value: Value =
        serde_json::from_str(body).context("failed to parse llama-server embedding JSON")?;

    let emb_value = if let Some(arr) = value.as_array() {
        arr.first()
            .and_then(|item| item.get("embedding"))
            .ok_or_else(|| anyhow!("embedding array response missing 'embedding' field"))?
    } else if let Some(data) = value.get("data").and_then(|d| d.as_array()) {
        data.first()
            .and_then(|item| item.get("embedding"))
            .ok_or_else(|| anyhow!("OpenAI-style embedding response missing 'data[0].embedding'"))?
    } else {
        value
            .get("embedding")
            .ok_or_else(|| anyhow!("embedding response missing 'embedding' field"))?
    };

    extract_f32_vector(emb_value)
}

fn extract_f32_vector(val: &Value) -> Result<Vec<f32>> {
    let arr = val
        .as_array()
        .ok_or_else(|| anyhow!("'embedding' field is not a JSON array"))?;
    if arr.is_empty() {
        bail!("'embedding' array is empty");
    }

    let inner = if let Some(first_row) = arr[0].as_array() {
        first_row
    } else {
        arr
    };

    let mut out = Vec::with_capacity(inner.len());
    for item in inner {
        let num = item
            .as_f64()
            .ok_or_else(|| anyhow!("non-numeric element inside embedding array"))?;
        out.push(num as f32);
    }
    Ok(out)
}

#[derive(Clone, Default)]
struct StderrTail {
    buf: Arc<Mutex<VecDeque<u8>>>,
}

impl StderrTail {
    fn new() -> Self {
        Self {
            buf: Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_CAPACITY))),
        }
    }

    fn spawn_drain<R: Read + Send + 'static>(&self, mut reader: R) {
        let buf = Arc::clone(&self.buf);
        let _ = std::thread::Builder::new()
            .name("llama-server-stderr".to_string())
            .spawn(move || {
                let mut chunk = [0u8; 1024];
                loop {
                    match reader.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut guard = buf.lock();
                            for &byte in &chunk[..n] {
                                if guard.len() == STDERR_TAIL_CAPACITY {
                                    guard.pop_front();
                                }
                                guard.push_back(byte);
                            }
                        }
                    }
                }
            });
    }

    fn snippet(&self, max_bytes: usize) -> String {
        let guard = self.buf.lock();
        if guard.is_empty() {
            return String::new();
        }
        let skip = guard.len().saturating_sub(max_bytes);
        let bytes: Vec<u8> = guard.iter().copied().skip(skip).collect();
        String::from_utf8_lossy(&bytes).trim().to_string()
    }
}

enum EmbeddingRequest<'a> {
    Text(&'a str),
    Multimodal(&'a [u8]),
}

struct RunningProcess {
    child: Child,
    port: u16,
    mode: RuntimeMode,
    media_marker: String,
    stderr_tail: StderrTail,
}

impl RunningProcess {
    fn kill_and_reap(mut self) {
        let pid = self.child.id();
        if let Err(err) = self.child.kill() {
            debug!(pid, error = %err, "llama-server already exited before kill");
        }
        let _ = self.child.wait();
        info!(pid, mode = ?self.mode, "stopped llama-server cleanly");
    }

    fn format_with_stderr(&self, message: String) -> String {
        let tail = self.stderr_tail.snippet(STDERR_ERROR_SNIPPET_BYTES);
        if tail.is_empty() {
            message
        } else {
            format!("{message}\nllama-server stderr tail:\n{tail}")
        }
    }
}

/// Manages an on-demand localhost `llama-server` child process for EmbeddingGemma 2.
pub struct LlamaRuntime {
    model_dir: PathBuf,
    custom_llama_path: RwLock<Option<String>>,
    app_bin_dir: Option<PathBuf>,
    image_token_budget: AtomicU32,
    last_used_epoch_ms: AtomicU64,
    startup_timeout: Duration,
    request_timeout: Duration,
    /// Serializes slow spawn+health-check without ever blocking `mode()`, `shutdown()`, or `terminate()`.
    startup_lock: Mutex<()>,
    /// Bumped on every `shutdown()` / `terminate()` so an in-flight `wait_until_healthy` aborts within ~100ms.
    shutdown_gen: AtomicU64,
    /// Permanent teardown latch preventing in-flight workers from respawning `llama-server` after disable/exit.
    terminated: AtomicBool,
    process: Mutex<Option<RunningProcess>>,
    http_agent: Agent,
    health_agent: Agent,
}

impl LlamaRuntime {
    /// Creates a new stopped runtime bound to `model_dir` (zero memory / zero processes spawned).
    pub fn new(model_dir: impl Into<PathBuf>, custom_llama_path: Option<String>) -> Self {
        Self::with_app_bin_dir(model_dir, custom_llama_path, None)
    }

    /// Creates a runtime that also checks `app_bin_dir/llama-server` during auto-detection.
    pub fn with_app_bin_dir(
        model_dir: impl Into<PathBuf>,
        custom_llama_path: Option<String>,
        app_bin_dir: Option<PathBuf>,
    ) -> Self {
        let http_agent: Agent = Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(5)))
            .timeout_recv_body(Some(DEFAULT_REQUEST_TIMEOUT))
            .http_status_as_error(false)
            .build()
            .into();
        let health_agent: Agent = Agent::config_builder()
            .timeout_connect(Some(Duration::from_millis(300)))
            .timeout_recv_body(Some(Duration::from_millis(300)))
            .http_status_as_error(false)
            .build()
            .into();

        Self {
            model_dir: model_dir.into(),
            custom_llama_path: RwLock::new(custom_llama_path),
            app_bin_dir,
            image_token_budget: AtomicU32::new(DEFAULT_IMAGE_TOKEN_BUDGET),
            last_used_epoch_ms: AtomicU64::new(now_epoch_ms()),
            startup_timeout: DEFAULT_STARTUP_TIMEOUT,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            startup_lock: Mutex::new(()),
            shutdown_gen: AtomicU64::new(0),
            terminated: AtomicBool::new(false),
            process: Mutex::new(None),
            http_agent,
            health_agent,
        }
    }

    /// Permanently tears down this runtime instance, aborting any in-flight startup
    /// and rejecting any subsequent `ensure_mode` respawn attempts.
    pub fn terminate(&self) {
        self.terminated.store(true, Ordering::Release);
        self.shutdown();
    }

    /// Returns `true` if [`Self::terminate`] has been called on this runtime instance.
    pub fn is_terminated(&self) -> bool {
        self.terminated.load(Ordering::Acquire)
    }

    /// Updates the optional custom `llama-server` binary path.
    pub fn set_custom_llama_path(&self, custom_path: Option<String>) {
        *self.custom_llama_path.write() = custom_path;
    }

    /// Sets the Gemma 4 image token budget (snapped to `[70, 140, 280, 560, 1120]`).
    pub fn set_image_token_budget(&self, budget: u32) {
        self.image_token_budget
            .store(snap_token_budget(budget), Ordering::Relaxed);
    }

    /// Returns the active Gemma 4 image token budget.
    pub fn image_token_budget(&self) -> u32 {
        self.image_token_budget.load(Ordering::Relaxed)
    }

    /// Records activity to defer idle shutdown.
    pub fn mark_used(&self) {
        self.last_used_epoch_ms
            .store(now_epoch_ms(), Ordering::Relaxed);
    }

    /// Returns elapsed idle duration if a server process is currently running.
    pub fn idle_duration(&self) -> Option<Duration> {
        if self.mode() == RuntimeMode::Stopped {
            return None;
        }
        let last = self.last_used_epoch_ms.load(Ordering::Relaxed);
        let now = now_epoch_ms();
        Some(Duration::from_millis(now.saturating_sub(last)))
    }

    /// Shuts down `llama-server` if it has been idle for at least `idle_secs` seconds.
    ///
    /// Returns `true` if a running process was stopped. Passing `0` disables idle shutdown.
    pub fn check_idle_shutdown(&self, idle_secs: u64) -> bool {
        if idle_secs == 0 {
            return false;
        }
        let mut guard = self.process.lock();
        let Some(proc_ref) = guard.as_ref() else {
            return false;
        };
        let idle_ms = now_epoch_ms().saturating_sub(self.last_used_epoch_ms.load(Ordering::Relaxed));
        if idle_ms >= idle_secs.saturating_mul(1000) {
            info!(mode = ?proc_ref.mode, idle_ms, "idle threshold reached; shutting down llama-server");
            if let Some(proc) = guard.take() {
                proc.kill_and_reap();
            }
            return true;
        }
        false
    }

    /// Detects the configured `llama-server` binary.
    pub fn detect_server(&self) -> LlamaServerInfo {
        let custom = self.custom_llama_path.read().clone();
        detect_llama_server_with_app_bin(custom.as_deref(), self.app_bin_dir.as_deref())
    }

    /// Ensures `llama-server` is running in at least `target` mode and returns its localhost port.
    ///
    /// - `Stopped`: stops any running process and returns `0`.
    /// - `QueryTextOnly`: starts text-only (~250 MB) if stopped; reuses `Multimodal` if already running
    ///   (to avoid restart thrash while indexing); call [`Self::shutdown`] to tear down `Multimodal`.
    /// - `Multimodal`: upgrades from `QueryTextOnly` if needed by killing it cleanly first.
    pub fn ensure_mode(&self, target: RuntimeMode) -> Result<u16> {
        let (port, _marker, _stderr) = self.ensure_mode_session(target)?;
        Ok(port)
    }

    fn ensure_mode_session(&self, target: RuntimeMode) -> Result<(u16, String, StderrTail)> {
        if target == RuntimeMode::Stopped {
            self.shutdown();
            return Ok((0, DEFAULT_MEDIA_MARKER.to_string(), StderrTail::default()));
        }

        if self.terminated.load(Ordering::Acquire) {
            bail!("llama-server runtime has been terminated");
        }

        // Fast path: reuse an already-running compatible process without touching `startup_lock`.
        {
            let mut guard = self.process.lock();
            if let Some(existing) = guard.as_mut() {
                match existing.child.try_wait() {
                    Ok(None) => {
                        let compatible = existing.mode == target
                            || (target == RuntimeMode::QueryTextOnly
                                && existing.mode == RuntimeMode::Multimodal);
                        if compatible {
                            self.mark_used();
                            return Ok((
                                existing.port,
                                existing.media_marker.clone(),
                                existing.stderr_tail.clone(),
                            ));
                        }
                    }
                    Ok(Some(status)) => {
                        warn!(status = %status, "previous llama-server exited unexpectedly");
                        let _ = guard.take();
                    }
                    Err(err) => {
                        warn!(error = %err, "failed to poll previous llama-server status");
                        let _ = guard.take();
                    }
                }
            }
        }

        // Slow path: serialize spawn+health-check under `startup_lock` while keeping
        // `self.process` unlocked during `wait_until_healthy` so `mode()` and `shutdown()`
        // never block.
        let _startup_guard = self.startup_lock.lock();
        let start_gen = self.shutdown_gen.load(Ordering::Acquire);

        if self.terminated.load(Ordering::Acquire) {
            bail!("llama-server runtime has been terminated");
        }

        let old_proc = {
            let mut guard = self.process.lock();
            if let Some(existing) = guard.as_mut() {
                match existing.child.try_wait() {
                    Ok(None) => {
                        let compatible = existing.mode == target
                            || (target == RuntimeMode::QueryTextOnly
                                && existing.mode == RuntimeMode::Multimodal);
                        if compatible {
                            self.mark_used();
                            return Ok((
                                existing.port,
                                existing.media_marker.clone(),
                                existing.stderr_tail.clone(),
                            ));
                        }
                    }
                    Ok(Some(status)) => {
                        warn!(status = %status, "previous llama-server exited unexpectedly");
                    }
                    Err(err) => {
                        warn!(error = %err, "failed to poll previous llama-server status");
                    }
                }
            }
            guard.take()
        };
        if let Some(old) = old_proc {
            old.kill_and_reap();
        }

        let server_info = self.detect_server();
        let server_path = server_info.path.ok_or_else(|| {
            anyhow!("llama-server not found (install via `brew install llama.cpp` or set custom path)")
        })?;

        let text_model = self.resolve_model_path(TEXT_MODEL_FILENAME, crate::models::TEXT_MODEL_BYTES)?;
        let mmproj_model = if target == RuntimeMode::Multimodal {
            Some(self.resolve_model_path(MMPROJ_FILENAME, crate::models::MMPROJ_BYTES)?)
        } else {
            None
        };

        if self.terminated.load(Ordering::Acquire)
            || self.shutdown_gen.load(Ordering::Acquire) != start_gen
        {
            bail!("llama-server startup cancelled by shutdown");
        }

        let port = find_free_localhost_port()?;
        let args = build_llama_server_args(target, &text_model, mmproj_model.as_deref(), port)?;

        info!(
            server = %server_path.display(),
            mode = ?target,
            port,
            "starting on-demand llama-server"
        );

        let mut child = Command::new(&server_path)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .with_context(|| format!("failed to spawn {}", server_path.display()))?;

        let stderr_tail = StderrTail::new();
        if let Some(stderr) = child.stderr.take() {
            stderr_tail.spawn_drain(stderr);
        }

        let mut proc = RunningProcess {
            child,
            port,
            mode: target,
            media_marker: DEFAULT_MEDIA_MARKER.to_string(),
            stderr_tail: stderr_tail.clone(),
        };

        if let Err(err) = self.wait_until_healthy(&mut proc, start_gen) {
            let err_msg = proc.format_with_stderr(err.to_string());
            proc.kill_and_reap();
            bail!("{err_msg}");
        }

        if target == RuntimeMode::Multimodal {
            if let Some(marker) = self.fetch_media_marker(port) {
                debug!(marker = %marker, "fetched llama-server media_marker from /props");
                proc.media_marker = marker;
            } else {
                warn!("failed to read media_marker from /props; falling back to default {DEFAULT_MEDIA_MARKER}");
            }
        }
        let media_marker = proc.media_marker.clone();

        let aborted_proc = {
            let mut guard = self.process.lock();
            if self.terminated.load(Ordering::Acquire)
                || self.shutdown_gen.load(Ordering::Acquire) != start_gen
            {
                Some(proc)
            } else {
                self.mark_used();
                *guard = Some(proc);
                None
            }
        };

        if let Some(aborted) = aborted_proc {
            aborted.kill_and_reap();
            bail!("llama-server startup cancelled by shutdown");
        }
        Ok((port, media_marker, stderr_tail))
    }

    fn fetch_media_marker(&self, port: u16) -> Option<String> {
        let url = format!("http://127.0.0.1:{port}/props");
        let resp = self.health_agent.get(&url).call().ok()?;
        if resp.status().as_u16() != 200 {
            return None;
        }
        let body = resp.into_body().read_to_string().ok()?;
        parse_props_media_marker(&body)
    }

    fn resolve_model_path(&self, filename: &str, expected_bytes: u64) -> Result<PathBuf> {
        let direct = self.model_dir.join(filename);
        if std::fs::metadata(&direct)
            .map(|m| m.is_file() && m.len() == expected_bytes)
            .unwrap_or(false)
        {
            return Ok(direct);
        }
        if let Some(cached) = find_in_hf_cache(filename, expected_bytes) {
            return Ok(cached);
        }
        bail!("required model file not ready: {filename}")
    }

    fn wait_until_healthy(&self, proc: &mut RunningProcess, start_gen: u64) -> Result<()> {
        let url = format!("http://127.0.0.1:{}/health", proc.port);
        let deadline = Instant::now() + self.startup_timeout;

        while Instant::now() < deadline {
            if self.terminated.load(Ordering::Acquire)
                || self.shutdown_gen.load(Ordering::Acquire) != start_gen
            {
                bail!("llama-server startup cancelled by shutdown");
            }
            if let Ok(Some(status)) = proc.child.try_wait() {
                bail!("llama-server exited early with status {status} before becoming healthy");
            }
            if let Ok(resp) = self.health_agent.get(&url).call()
                && resp.status().as_u16() == 200
            {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(100));
        }

        bail!(
            "timed out after {}s waiting for llama-server /health on port {}",
            self.startup_timeout.as_secs(),
            proc.port
        )
    }

    fn post_embedding(&self, mode: RuntimeMode, request: EmbeddingRequest<'_>) -> Result<Vec<f32>> {
        let (port, media_marker, stderr_tail) = self.ensure_mode_session(mode)?;
        let payload = match request {
            EmbeddingRequest::Text(text) => build_text_embedding_payload(text),
            EmbeddingRequest::Multimodal(raw_bytes) => {
                build_multimodal_embedding_payload_with_marker(raw_bytes, &media_marker)
            }
        };
        let url = format!("http://127.0.0.1:{port}/embedding");
        let _ = self.request_timeout;

        let resp = self
            .http_agent
            .post(&url)
            .header("Content-Type", "application/json")
            .send_json(&payload)
            .map_err(|err| {
                let tail = stderr_tail.snippet(STDERR_ERROR_SNIPPET_BYTES);
                if tail.is_empty() {
                    anyhow!("POST {url} failed: {err}")
                } else {
                    anyhow!("POST {url} failed: {err}\nllama-server stderr tail:\n{tail}")
                }
            })?;

        let status = resp.status().as_u16();
        let body = resp
            .into_body()
            .read_to_string()
            .context("failed to read embedding response body")?;

        if status != 200 {
            let tail = stderr_tail.snippet(STDERR_ERROR_SNIPPET_BYTES);
            if tail.is_empty() {
                bail!("llama-server /embedding returned HTTP {status}: {body}");
            }
            bail!(
                "llama-server /embedding returned HTTP {status}: {body}\nllama-server stderr tail:\n{tail}"
            );
        }

        self.mark_used();
        let raw = parse_embedding_response(&body)?;
        l2_normalize_checked(raw, Some(EMBEDDING_DIM))
    }

    #[cfg(test)]
    fn attach_test_process(&self, child: Child, port: u16, mode: RuntimeMode) {
        let mut guard = self.process.lock();
        if let Some(old) = guard.take() {
            old.kill_and_reap();
        }
        *guard = Some(RunningProcess {
            child,
            port,
            mode,
            media_marker: DEFAULT_MEDIA_MARKER.to_string(),
            stderr_tail: StderrTail::default(),
        });
        self.mark_used();
    }

    #[cfg(test)]
    fn set_last_used_epoch_ms_for_test(&self, epoch_ms: u64) {
        self.last_used_epoch_ms.store(epoch_ms, Ordering::Relaxed);
    }
}

impl EmbedderBackend for LlamaRuntime {
    fn embed_text_query(&self, query: &str) -> Result<Vec<f32>> {
        let formatted = format_search_query(query);
        self.post_embedding(RuntimeMode::QueryTextOnly, EmbeddingRequest::Text(&formatted))
    }

    fn embed_code_query(&self, query: &str) -> Result<Vec<f32>> {
        let formatted = format_code_query(query);
        self.post_embedding(RuntimeMode::QueryTextOnly, EmbeddingRequest::Text(&formatted))
    }

    fn embed_document(&self, title: &str, content: &str) -> Result<Vec<f32>> {
        let formatted = format_document(title, content);
        self.post_embedding(RuntimeMode::QueryTextOnly, EmbeddingRequest::Text(&formatted))
    }

    fn embed_image_bytes(&self, bytes: &[u8], _mime_type: &str) -> Result<Vec<f32>> {
        let budget = self.image_token_budget();
        let resized_jpeg = resize_for_embeddinggemma(bytes, budget)?;
        self.post_embedding(RuntimeMode::Multimodal, EmbeddingRequest::Multimodal(&resized_jpeg))
    }

    fn embed_audio_bytes(&self, bytes: &[u8], _mime_type: &str) -> Result<Vec<f32>> {
        if bytes.is_empty() {
            bail!("audio bytes are empty");
        }
        self.post_embedding(RuntimeMode::Multimodal, EmbeddingRequest::Multimodal(bytes))
    }

    fn mode(&self) -> RuntimeMode {
        let mut guard = self.process.lock();
        if let Some(proc_ref) = guard.as_mut() {
            match proc_ref.child.try_wait() {
                Ok(None) => return proc_ref.mode,
                _ => {
                    let _ = guard.take();
                    return RuntimeMode::Stopped;
                }
            }
        }
        RuntimeMode::Stopped
    }

    fn shutdown(&self) {
        self.shutdown_gen.fetch_add(1, Ordering::AcqRel);
        let existing = self.process.lock().take();
        if let Some(proc) = existing {
            proc.kill_and_reap();
        }
    }
}

impl Drop for LlamaRuntime {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn official_prefixes_match_embeddinggemma_2_spec() {
        assert_eq!(
            format_search_query("蓝绿蝴蝶珐琅耳钉"),
            "task: search result | query: 蓝绿蝴蝶珐琅耳钉"
        );
        assert_eq!(
            format_code_query("lru cache eviction"),
            "task: code retrieval | query: lru cache eviction"
        );
        assert_eq!(
            format_document("报价单.pdf", "单价 120 元"),
            "title: 报价单.pdf | text: 单价 120 元"
        );
    }

    #[test]
    fn arg_builder_enforces_strict_memory_modes_and_localhost() {
        let text = Path::new("/models/embeddinggemma-2-Q8_0.gguf");
        let mm = Path::new("/models/mmproj-embeddinggemma-2-Q8_0.gguf");

        let q_args = build_llama_server_args(RuntimeMode::QueryTextOnly, text, None, 12345).unwrap();
        assert!(q_args.contains(&"--no-mmproj".to_string()));
        assert!(!q_args.contains(&"--mmproj".to_string()));
        assert!(q_args.contains(&"127.0.0.1".to_string()));
        assert!(q_args.contains(&"12345".to_string()));
        assert!(q_args.contains(&"--embedding".to_string()));
        assert!(q_args.contains(&"--pooling".to_string()));
        assert!(q_args.contains(&"mean".to_string()));
        assert!(q_args.contains(&"--no-webui".to_string()));
        assert!(q_args.contains(&"-ngl".to_string()));
        assert!(q_args.contains(&"all".to_string()));

        assert!(build_llama_server_args(RuntimeMode::Multimodal, text, None, 12345).is_err());
        let m_args =
            build_llama_server_args(RuntimeMode::Multimodal, text, Some(mm), 12346).unwrap();
        assert!(m_args.contains(&"--mmproj".to_string()));
        assert!(!m_args.contains(&"--no-mmproj".to_string()));
        assert!(m_args.contains(&"mmproj-embeddinggemma-2-Q8_0.gguf".to_string()) || m_args.iter().any(|a| a.ends_with("mmproj-embeddinggemma-2-Q8_0.gguf")));
    }

    #[test]
    fn image_budget_resizer_aligns_to_48px_and_respects_budget() {
        for &budget in &IMAGE_TOKEN_BUDGETS {
            for &(w, h) in &[(4000, 3000), (1920, 1080), (1080, 1920), (300, 300), (50, 2000)] {
                let (rw, rh) = compute_gemma4_image_size(w, h, budget);
                assert_eq!(rw % IMAGE_PATCH_ALIGN, 0);
                assert_eq!(rh % IMAGE_PATCH_ALIGN, 0);
                assert!(rw >= IMAGE_PATCH_ALIGN);
                assert!(rh >= IMAGE_PATCH_ALIGN);
                let tokens = (rw / IMAGE_PATCH_ALIGN) * (rh / IMAGE_PATCH_ALIGN);
                assert!(
                    tokens <= budget,
                    "({w}x{h}) -> ({rw}x{rh}) = {tokens} tokens > budget {budget}"
                );
            }
        }

        // End-to-end encode/resize test on synthetic image.
        let img = image::RgbImage::from_pixel(1600, 1200, image::Rgb([26, 127, 142]));
        let mut raw = Cursor::new(Vec::new());
        img.write_to(&mut raw, ImageFormat::Png).unwrap();
        let resized_jpeg = resize_for_embeddinggemma(raw.get_ref(), 280).unwrap();
        let decoded = image::load_from_memory(&resized_jpeg).unwrap();
        assert_eq!(decoded.width() % 48, 0);
        assert_eq!(decoded.height() % 48, 0);
        assert!((decoded.width() / 48) * (decoded.height() / 48) <= 280);
    }

    #[test]
    fn l2_normalize_validates_and_unit_scales() {
        let v = l2_normalize_checked(vec![3.0, 4.0], Some(2)).unwrap();
        assert!((v[0] - 0.6).abs() < 1e-6);
        assert!((v[1] - 0.8).abs() < 1e-6);

        assert!(l2_normalize_checked(vec![], None).is_err());
        assert!(l2_normalize_checked(vec![0.0, 0.0], None).is_err());
        assert!(l2_normalize_checked(vec![f32::NAN, 1.0], None).is_err());
        assert!(l2_normalize_checked(vec![1.0, 2.0], Some(768)).is_err());
    }

    #[test]
    fn parse_embedding_response_handles_all_formats() {
        let nested = r#"[{"index":0,"embedding":[[1.0,2.0,3.0]]}]"#;
        assert_eq!(parse_embedding_response(nested).unwrap(), vec![1.0, 2.0, 3.0]);

        let flat = r#"[{"index":0,"embedding":[4.0,5.0]}]"#;
        assert_eq!(parse_embedding_response(flat).unwrap(), vec![4.0, 5.0]);

        let single = r#"{"embedding":[6.0,7.0]}"#;
        assert_eq!(parse_embedding_response(single).unwrap(), vec![6.0, 7.0]);

        let openai = r#"{"data":[{"embedding":[8.0,9.0]}]}"#;
        assert_eq!(parse_embedding_response(openai).unwrap(), vec![8.0, 9.0]);
    }

    #[test]
    fn idle_reaper_kills_and_reaps_child_process() {
        let runtime = LlamaRuntime::new(tempfile::tempdir().unwrap().path(), None);
        let child = Command::new("/bin/sleep")
            .arg("60")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        runtime.attach_test_process(child, 59999, RuntimeMode::Multimodal);
        assert_eq!(runtime.mode(), RuntimeMode::Multimodal);

        // Freshly used -> must NOT shut down.
        assert!(!runtime.check_idle_shutdown(10));
        assert_eq!(runtime.mode(), RuntimeMode::Multimodal);

        // Simulate idle 15s -> must shut down cleanly.
        runtime.set_last_used_epoch_ms_for_test(now_epoch_ms().saturating_sub(15_000));
        assert!(runtime.check_idle_shutdown(10));
        assert_eq!(runtime.mode(), RuntimeMode::Stopped);
    }

    #[test]
    fn detects_local_homebrew_llama_server_when_installed() {
        let info = detect_llama_server(None);
        if Path::new("/opt/homebrew/bin/llama-server").exists() {
            assert!(info.found, "expected homebrew llama-server to be detected");
            assert!(info.version.is_some(), "expected --version output");
        }
    }

    #[test]
    fn shutdown_and_mode_do_not_block_during_slow_startup() {
        use std::sync::Arc;

        let runtime = Arc::new(LlamaRuntime::new(tempfile::tempdir().unwrap().path(), None));
        let start_gen = runtime.shutdown_gen.load(Ordering::Acquire);
        let port = find_free_localhost_port().unwrap();
        let child = Command::new("/bin/sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");

        let rt_bg = Arc::clone(&runtime);
        let handle = std::thread::spawn(move || {
            let mut proc = RunningProcess {
                child,
                port,
                mode: RuntimeMode::QueryTextOnly,
                media_marker: DEFAULT_MEDIA_MARKER.to_string(),
                stderr_tail: StderrTail::default(),
            };
            let res = rt_bg.wait_until_healthy(&mut proc, start_gen);
            if res.is_err() {
                proc.kill_and_reap();
            }
            res
        });

        std::thread::sleep(Duration::from_millis(120));

        // `mode()` and `shutdown()` must return immediately without waiting on 60s startup timeout.
        let t0 = Instant::now();
        assert_eq!(runtime.mode(), RuntimeMode::Stopped);
        runtime.shutdown();
        assert!(
            t0.elapsed() < Duration::from_millis(250),
            "mode()+shutdown() blocked for {:?}",
            t0.elapsed()
        );

        // `wait_until_healthy` must abort and reap the child quickly (not 60s).
        let wait_t0 = Instant::now();
        let res = handle.join().expect("wait thread panicked");
        assert!(res.is_err(), "expected startup wait to be cancelled");
        assert!(
            wait_t0.elapsed() < Duration::from_secs(2),
            "startup cancellation took too long: {:?}",
            wait_t0.elapsed()
        );
    }

    #[test]
    fn terminate_prevents_subsequent_ensure_mode_respawn() {
        let runtime = LlamaRuntime::new(tempfile::tempdir().unwrap().path(), None);
        assert!(!runtime.is_terminated());
        runtime.terminate();
        assert!(runtime.is_terminated());
        let err = runtime.ensure_mode(RuntimeMode::QueryTextOnly).unwrap_err();
        assert!(
            err.to_string().contains("terminated"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn parses_props_media_marker_and_builds_dynamic_payload() {
        let props = r#"{"media_marker":"<__media_AbCdEf1234__>","modalities":{"vision":true}}"#;
        let marker = parse_props_media_marker(props).expect("expected media_marker");
        assert_eq!(marker, "<__media_AbCdEf1234__>");
        assert_eq!(parse_props_media_marker(r#"{"media_marker":""}"#), None);
        assert_eq!(parse_props_media_marker(r#"{"other":true}"#), None);
        assert_eq!(parse_props_media_marker("not json"), None);

        let payload = build_multimodal_embedding_payload_with_marker(&[1, 2, 3], &marker);
        assert_eq!(payload["content"]["prompt_string"], marker);
        assert_eq!(payload["content"]["multimodal_data"][0], "AQID");

        let fallback = build_multimodal_embedding_payload(&[1, 2, 3]);
        assert_eq!(fallback["content"]["prompt_string"], DEFAULT_MEDIA_MARKER);
    }

    #[test]
    fn stderr_tail_caps_buffer_and_keeps_newest_bytes() {
        let tail = StderrTail::new();
        let data = vec![b'a'; STDERR_TAIL_CAPACITY + 50];
        let mut payload = data;
        payload.extend_from_slice(b"\nFINAL_ERR");
        tail.spawn_drain(Cursor::new(payload));

        let deadline = Instant::now() + Duration::from_secs(2);
        while !tail.snippet(64).contains("FINAL_ERR") && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }

        let snippet = tail.snippet(64);
        assert!(snippet.ends_with("FINAL_ERR"), "unexpected snippet: {snippet}");
        assert!(tail.buf.lock().len() <= STDERR_TAIL_CAPACITY);
    }

    #[test]
    fn resize_for_embeddinggemma_decodes_webp() {
        let img = image::RgbImage::from_pixel(640, 480, image::Rgb([40, 140, 120]));
        let mut raw_webp = Cursor::new(Vec::new());
        img.write_to(&mut raw_webp, ImageFormat::WebP).unwrap();

        let resized_jpeg = resize_for_embeddinggemma(raw_webp.get_ref(), 280).unwrap();
        let decoded = image::load_from_memory(&resized_jpeg).unwrap();
        assert_eq!(decoded.width() % IMAGE_PATCH_ALIGN, 0);
        assert_eq!(decoded.height() % IMAGE_PATCH_ALIGN, 0);
        assert!((decoded.width() / IMAGE_PATCH_ALIGN) * (decoded.height() / IMAGE_PATCH_ALIGN) <= 280);
    }

    /// Live end-to-end verification against downloaded EmbeddingGemma 2 models and real photos.
    /// Run explicitly with:
    /// `cargo test -p velo-ai-runtime -- --ignored live_multimodal_embedding --nocapture`
    #[test]
    #[ignore]
    fn live_multimodal_embedding_end_to_end() {
        let home = std::env::var("HOME").expect("HOME env var");
        let model_dir = PathBuf::from(&home)
            .join("Library/Application Support/com.velo.search/ai/models");
        let img_dir = PathBuf::from("/Users/jason/Desktop/图片");
        let hairpin_path =
            img_dir.join("2.[景之蓝]包富贵的✨这支发簪配旗袍真的很绝❗️(2025年08月15日16时51分39秒).webp");
        let brooch_path =
            img_dir.join("4.[景之蓝]好看的胸针挑花眼💫(2025年10月05日18时27分46秒).webp");
        let tara_path = img_dir.join("16.绿度母.webp");

        let runtime = LlamaRuntime::new(model_dir, None);
        let cosine = |a: &[f32], b: &[f32]| -> f32 {
            let dot: f32 = a.iter().zip(b.iter()).map(|(x, y)| x * y).sum();
            let na: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
            let nb: f32 = b.iter().map(|x| x * x).sum::<f32>().sqrt();
            dot / (na * nb)
        };

        let hp_vec = runtime
            .embed_image_bytes(&std::fs::read(&hairpin_path).unwrap(), "image/webp")
            .expect("embed hairpin webp");
        let br_vec = runtime
            .embed_image_bytes(&std::fs::read(&brooch_path).unwrap(), "image/webp")
            .expect("embed brooch webp");
        let tr_vec = runtime
            .embed_image_bytes(&std::fs::read(&tara_path).unwrap(), "image/webp")
            .expect("embed tara webp");

        let q_hp = runtime.embed_text_query("中式发簪头饰").expect("q_hp");
        let q_br = runtime.embed_text_query("蓝色珐琅胸针").expect("q_br");
        let q_tr = runtime.embed_text_query("绿度母佛像唐卡").expect("q_tr");

        let c_hp_tr = cosine(&hp_vec, &tr_vec);
        let c_hp_br = cosine(&hp_vec, &br_vec);
        let c_br_tr = cosine(&br_vec, &tr_vec);
        println!("IMG-IMG: cos(hairpin,tara)={c_hp_tr:.4} cos(hairpin,brooch)={c_hp_br:.4} cos(brooch,tara)={c_br_tr:.4}");
        println!(
            "q_hairpin -> hairpin={:.4} brooch={:.4} tara={:.4}",
            cosine(&q_hp, &hp_vec),
            cosine(&q_hp, &br_vec),
            cosine(&q_hp, &tr_vec)
        );
        println!(
            "q_brooch  -> hairpin={:.4} brooch={:.4} tara={:.4}",
            cosine(&q_br, &hp_vec),
            cosine(&q_br, &br_vec),
            cosine(&q_br, &tr_vec)
        );
        println!(
            "q_tara    -> hairpin={:.4} brooch={:.4} tara={:.4}",
            cosine(&q_tr, &hp_vec),
            cosine(&q_tr, &br_vec),
            cosine(&q_tr, &tr_vec)
        );

        assert_eq!(hp_vec.len(), EMBEDDING_DIM);
        assert!(
            c_hp_tr < 0.90,
            "expected hairpin and green tara images to be visually distinct, got {c_hp_tr:.4}"
        );
        assert!(
            cosine(&q_hp, &hp_vec) > cosine(&q_hp, &tr_vec),
            "expected q_hairpin to prefer hairpin over green tara"
        );
        assert!(
            cosine(&q_tr, &tr_vec) > cosine(&q_tr, &hp_vec)
                && cosine(&q_tr, &tr_vec) > cosine(&q_tr, &br_vec),
            "expected q_tara to rank green tara #1"
        );

        // Verify audio WAV embedding through the exact same live runtime path.
        let sr: u32 = 16000;
        let make_wav = |freq: f32| -> Vec<u8> {
            let num_samples = sr as usize;
            let data_len = (num_samples * 2) as u32;
            let mut buf = Vec::with_capacity(44 + data_len as usize);
            buf.extend_from_slice(b"RIFF");
            buf.extend_from_slice(&(36 + data_len).to_le_bytes());
            buf.extend_from_slice(b"WAVEfmt ");
            buf.extend_from_slice(&16u32.to_le_bytes());
            buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
            buf.extend_from_slice(&1u16.to_le_bytes()); // mono
            buf.extend_from_slice(&sr.to_le_bytes());
            buf.extend_from_slice(&(sr * 2).to_le_bytes());
            buf.extend_from_slice(&2u16.to_le_bytes());
            buf.extend_from_slice(&16u16.to_le_bytes());
            buf.extend_from_slice(b"data");
            buf.extend_from_slice(&data_len.to_le_bytes());
            for i in 0..num_samples {
                let s = (16000.0 * (2.0 * std::f32::consts::PI * freq * (i as f32) / (sr as f32)).sin()) as i16;
                buf.extend_from_slice(&s.to_le_bytes());
            }
            buf
        };
        let a440 = runtime
            .embed_audio_bytes(&make_wav(440.0), "audio/wav")
            .expect("embed 440Hz wav");
        let a880 = runtime
            .embed_audio_bytes(&make_wav(880.0), "audio/wav")
            .expect("embed 880Hz wav");
        let c_audio = cosine(&a440, &a880);
        println!(
            "AUDIO: dim={} cos(440Hz,880Hz)={c_audio:.4} cos(440Hz,hairpin)={:.4}",
            a440.len(),
            cosine(&a440, &hp_vec)
        );
        assert_eq!(a440.len(), EMBEDDING_DIM);
        assert!(c_audio < 0.999, "expected distinct audio vectors, got {c_audio:.4}");

        runtime.shutdown();
        assert_eq!(runtime.mode(), RuntimeMode::Stopped);
    }
}
