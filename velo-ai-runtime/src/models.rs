//! EmbeddingGemma 2 Q8_0 model manager.
//!
//! Pins the exact Q8_0 artifacts from `ggml-org/embeddinggemma-2-GGUF` (explicitly NOT F16,
//! because Gemma activations can overflow float16). Supports HuggingFace and `hf-mirror.com`,
//! local HuggingFace cache detection, resumable HTTP Range downloads to `<file>.part`,
//! cooperative cancellation, SHA-256 verification before atomic rename, inspection, and cleanup.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{BufReader, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tracing::{debug, info, warn};
use ureq::Agent;

/// Pinned HuggingFace repository ID for EmbeddingGemma 2 GGUF weights.
pub const HF_REPO_ID: &str = "ggml-org/embeddinggemma-2-GGUF";

/// Pinned immutable commit revision on HuggingFace Hub.
pub const HF_REVISION: &str = "bfcd298762cc34d0357ece5ebdd31791a3a374d8";

/// Text encoder filename (Q8_0 — never F16 due to activation overflow).
pub const TEXT_MODEL_FILENAME: &str = "embeddinggemma-2-Q8_0.gguf";
/// Exact expected byte size of [`TEXT_MODEL_FILENAME`].
pub const TEXT_MODEL_BYTES: u64 = 309_855_456;
/// Exact expected SHA-256 hex digest of [`TEXT_MODEL_FILENAME`].
pub const TEXT_MODEL_SHA256: &str =
    "2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135";

/// Vision + Audio multimodal projector filename (Q8_0 — never F16).
pub const MMPROJ_FILENAME: &str = "mmproj-embeddinggemma-2-Q8_0.gguf";
/// Exact expected byte size of [`MMPROJ_FILENAME`].
pub const MMPROJ_BYTES: u64 = 554_821_024;
/// Exact expected SHA-256 hex digest of [`MMPROJ_FILENAME`].
pub const MMPROJ_SHA256: &str = "c4a8a52691ecef40618438928bdf9e68379b854e24166f292592353db0aab64f";

const DOWNLOAD_CHUNK_BYTES: usize = 64 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const RESPONSE_HEADER_TIMEOUT: Duration = Duration::from_secs(30);
const PER_READ_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_AUTO_RETRIES: usize = 10;

/// Download mirror source for pinned HuggingFace artifacts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelMirror {
    #[default]
    Huggingface,
    HfMirror,
}

impl ModelMirror {
    /// Returns the root origin URL without trailing slash.
    pub fn base_url(self) -> &'static str {
        match self {
            Self::Huggingface => "https://huggingface.co",
            Self::HfMirror => "https://hf-mirror.com",
        }
    }

    /// Returns the pinned `resolve/<rev>/<file>` download URL for `filename`.
    pub fn download_url(self, filename: &str) -> String {
        resolve_url(self.base_url(), filename)
    }
}

/// Pinned specification for one GGUF model artifact.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelSpec {
    pub filename: &'static str,
    pub expected_bytes: u64,
    pub expected_sha256: &'static str,
    pub is_multimodal: bool,
}

/// Pinned text encoder specification.
pub const TEXT_MODEL_SPEC: ModelSpec = ModelSpec {
    filename: TEXT_MODEL_FILENAME,
    expected_bytes: TEXT_MODEL_BYTES,
    expected_sha256: TEXT_MODEL_SHA256,
    is_multimodal: false,
};

/// Pinned vision + audio multimodal projector specification.
pub const MMPROJ_SPEC: ModelSpec = ModelSpec {
    filename: MMPROJ_FILENAME,
    expected_bytes: MMPROJ_BYTES,
    expected_sha256: MMPROJ_SHA256,
    is_multimodal: true,
};

/// Result of inspecting the local model directory and HuggingFace cache.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ModelInspection {
    pub text_model_ready: bool,
    pub media_model_ready: bool,
    pub text_model_path: Option<PathBuf>,
    pub media_model_path: Option<PathBuf>,
    pub text_model_bytes: u64,
    pub media_model_bytes: u64,
    pub text_part_bytes: u64,
    pub media_part_bytes: u64,
    pub found_in_hf_cache_text: bool,
    pub found_in_hf_cache_media: bool,
}

/// Progress snapshot emitted during model download and verification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadProgress {
    pub file_name: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub overall_downloaded: u64,
    pub overall_total: u64,
    pub speed_bps: u64,
    pub stage: String,
    pub done: bool,
    pub error: Option<String>,
}

/// Errors produced by model download/verification workflows.
#[derive(Debug, thiserror::Error)]
pub enum ModelError {
    #[error("download cancelled by user")]
    Cancelled,
    #[error("SHA-256 mismatch for {file}: expected {expected}, got {actual}")]
    ChecksumMismatch {
        file: String,
        expected: String,
        actual: String,
    },
    #[error("size mismatch for {file}: expected {expected} bytes, got {actual} bytes")]
    SizeMismatch {
        file: String,
        expected: u64,
        actual: u64,
    },
}

/// Builds a pinned download URL from an arbitrary base URL (used by mirrors and tests).
pub fn resolve_url(base_url: &str, filename: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    format!("{trimmed}/{HF_REPO_ID}/resolve/{HF_REVISION}/{filename}")
}

/// Returns the `<file>.part` temporary download path for `filename` inside `dir`.
pub fn part_path(dir: &Path, filename: &str) -> PathBuf {
    dir.join(format!("{filename}.part"))
}

/// Returns the default HuggingFace Hub cache directory (`~/.cache/huggingface/hub` or `HF_HUB_CACHE`).
pub fn default_hf_cache_root() -> Option<PathBuf> {
    if let Some(hub_cache) = std::env::var_os("HF_HUB_CACHE") {
        let p = PathBuf::from(hub_cache);
        if !p.as_os_str().is_empty() {
            return Some(p);
        }
    }
    if let Some(hf_home) = std::env::var_os("HF_HOME") {
        let p = PathBuf::from(hf_home);
        if !p.as_os_str().is_empty() {
            return Some(p.join("hub"));
        }
    }
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache/huggingface/hub"))
}

/// Searches the default HuggingFace Hub cache for a matching model file with exact byte size.
pub fn find_in_hf_cache(filename: &str, expected_bytes: u64) -> Option<PathBuf> {
    let root = default_hf_cache_root()?;
    find_in_hf_cache_under(&root, filename, expected_bytes)
}

/// Searches a specific HuggingFace Hub cache directory for a matching model file with exact byte size.
pub fn find_in_hf_cache_under(
    cache_root: &Path,
    filename: &str,
    expected_bytes: u64,
) -> Option<PathBuf> {
    let repo_dir_name = format!("models--{}", HF_REPO_ID.replace('/', "--"));
    let snapshots_dir = cache_root.join(repo_dir_name).join("snapshots");
    if !snapshots_dir.is_dir() {
        return None;
    }

    // Prefer the exact pinned revision first.
    let pinned_candidate = snapshots_dir.join(HF_REVISION).join(filename);
    if file_matches_size(&pinned_candidate, expected_bytes) {
        return Some(pinned_candidate);
    }

    // Fallback: inspect other snapshot directories, verifying exact size.
    let entries = fs::read_dir(&snapshots_dir).ok()?;
    for entry in entries.flatten() {
        let candidate = entry.path().join(filename);
        if file_matches_size(&candidate, expected_bytes) {
            return Some(candidate);
        }
    }
    None
}

fn file_matches_size(path: &Path, expected_bytes: u64) -> bool {
    fs::metadata(path)
        .map(|m| m.is_file() && m.len() == expected_bytes)
        .unwrap_or(false)
}

fn file_size_or_zero(path: &Path) -> u64 {
    fs::metadata(path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .unwrap_or(0)
}

/// Inspects `dir` (and local HuggingFace Hub cache) without performing expensive SHA-256 reads.
pub fn inspect_models(dir: &Path) -> ModelInspection {
    let text_direct = dir.join(TEXT_MODEL_FILENAME);
    let media_direct = dir.join(MMPROJ_FILENAME);
    let text_part = part_path(dir, TEXT_MODEL_FILENAME);
    let media_part = part_path(dir, MMPROJ_FILENAME);

    let (text_ready, text_path, text_bytes, hf_text) =
        inspect_one(&text_direct, TEXT_MODEL_FILENAME, TEXT_MODEL_BYTES);
    let (media_ready, media_path, media_bytes, hf_media) =
        inspect_one(&media_direct, MMPROJ_FILENAME, MMPROJ_BYTES);

    ModelInspection {
        text_model_ready: text_ready,
        media_model_ready: media_ready,
        text_model_path: text_path,
        media_model_path: media_path,
        text_model_bytes: text_bytes,
        media_model_bytes: media_bytes,
        text_part_bytes: file_size_or_zero(&text_part),
        media_part_bytes: file_size_or_zero(&media_part),
        found_in_hf_cache_text: hf_text,
        found_in_hf_cache_media: hf_media,
    }
}

fn inspect_one(direct: &Path, filename: &str, expected_bytes: u64) -> (bool, Option<PathBuf>, u64, bool) {
    if file_matches_size(direct, expected_bytes) {
        return (true, Some(direct.to_path_buf()), expected_bytes, false);
    }
    if let Some(cached) = find_in_hf_cache(filename, expected_bytes) {
        return (true, Some(cached), expected_bytes, true);
    }
    (false, None, file_size_or_zero(direct), false)
}

/// Computes lowercase hex SHA-256 digest of a file using streaming 128 KiB reads.
pub fn sha256_file(path: &Path) -> Result<String> {
    let file =
        File::open(path).with_context(|| format!("failed to open {} for SHA-256", path.display()))?;
    let mut reader = BufReader::with_capacity(128 * 1024, file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 128 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(hex)
}

/// Deletes pinned model files and any `.part` temporary files inside `dir`.
///
/// Returns the total number of bytes reclaimed.
pub fn delete_models(dir: &Path) -> Result<u64> {
    let mut reclaimed = 0u64;
    let targets = [
        dir.join(TEXT_MODEL_FILENAME),
        part_path(dir, TEXT_MODEL_FILENAME),
        dir.join(MMPROJ_FILENAME),
        part_path(dir, MMPROJ_FILENAME),
    ];

    for path in targets {
        match fs::metadata(&path) {
            Ok(meta) if meta.is_file() => {
                let len = meta.len();
                fs::remove_file(&path)
                    .with_context(|| format!("failed to remove {}", path.display()))?;
                reclaimed = reclaimed.saturating_add(len);
                info!(path = %path.display(), bytes = len, "deleted AI model artifact");
            }
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(err)
                    .with_context(|| format!("failed to inspect {}", path.display()));
            }
        }
    }

    Ok(reclaimed)
}

/// Result of importing user-downloaded `.gguf` files into the local model directory.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ImportModelsReport {
    pub imported_text: bool,
    pub imported_media: bool,
    pub imported_files: Vec<String>,
    pub errors: Vec<String>,
    pub inspection: ModelInspection,
}

/// Imports user-downloaded `.gguf` files into `dir` after matching exact byte size and
/// verifying SHA-256 against the pinned Q8_0 model specs.
///
/// Works even if a browser/download manager renamed the file (e.g. `embeddinggemma-2-Q8_0 (1).gguf`).
/// Uses hard links on the same volume for instant zero-copy import, falling back to an atomic copy.
pub fn import_model_files(dir: &Path, source_paths: &[PathBuf]) -> Result<ImportModelsReport> {
    import_model_files_with_specs(dir, source_paths, &[TEXT_MODEL_SPEC, MMPROJ_SPEC])
}

/// Spec-parameterized helper for [`import_model_files`] (also used by unit tests).
pub fn import_model_files_with_specs(
    dir: &Path,
    source_paths: &[PathBuf],
    specs: &[ModelSpec],
) -> Result<ImportModelsReport> {
    fs::create_dir_all(dir)
        .with_context(|| format!("failed to create model directory {}", dir.display()))?;

    let mut report = ImportModelsReport::default();

    for src in source_paths {
        let display_name = src
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("<unknown>")
            .to_string();

        let meta = match fs::metadata(src) {
            Ok(m) if m.is_file() => m,
            Ok(_) => {
                report
                    .errors
                    .push(format!("{display_name} 不是普通文件，已跳过"));
                continue;
            }
            Err(err) => {
                report
                    .errors
                    .push(format!("无法读取 {display_name}: {err}"));
                continue;
            }
        };

        let len = meta.len();
        let Some(spec) = specs.iter().find(|s| s.expected_bytes == len).copied() else {
            let lower = display_name.to_ascii_lowercase();
            let hint_spec = specs.iter().find(|s| {
                let base = s
                    .filename
                    .trim_end_matches(".gguf")
                    .to_ascii_lowercase();
                lower.contains(&base) || (s.is_multimodal && lower.contains("mmproj"))
            });
            if let Some(expected) = hint_spec {
                report.errors.push(format!(
                    "{display_name} 大小不匹配（当前 {len} 字节，期望 {} 字节），可能未下载完整",
                    expected.expected_bytes
                ));
            } else {
                report.errors.push(format!(
                    "未识别的模型文件：{display_name}（当前 {len} 字节；请导入 embeddinggemma-2-Q8_0.gguf 或 mmproj-embeddinggemma-2-Q8_0.gguf）"
                ));
            }
            continue;
        };

        let actual_sha = match sha256_file(src) {
            Ok(digest) => digest,
            Err(err) => {
                report
                    .errors
                    .push(format!("校验 {display_name} 失败: {err}"));
                continue;
            }
        };

        if actual_sha != spec.expected_sha256 {
            report.errors.push(format!(
                "{display_name} SHA-256 校验失败（文件可能已损坏或版本不匹配，请重新下载）"
            ));
            continue;
        }

        let dest = dir.join(spec.filename);
        let already_in_place = match (fs::canonicalize(src), fs::canonicalize(&dest)) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        };

        if !already_in_place {
            let stage_path = dir.join(format!("{}.import.tmp", spec.filename));
            let _ = fs::remove_file(&stage_path);

            // Try zero-copy hard link first (instant on the same APFS volume), then fall back to atomic copy.
            let install_res = if fs::hard_link(src, &stage_path).is_ok() {
                fs::rename(&stage_path, &dest)
            } else {
                fs::copy(src, &stage_path).and_then(|_| fs::rename(&stage_path, &dest))
            };

            if let Err(err) = install_res {
                let _ = fs::remove_file(&stage_path);
                report
                    .errors
                    .push(format!("写入 {} 失败: {err}", spec.filename));
                continue;
            }
        }

        let _ = fs::remove_file(part_path(dir, spec.filename));
        if spec.is_multimodal {
            report.imported_media = true;
        } else {
            report.imported_text = true;
        }
        report.imported_files.push(spec.filename.to_string());
        info!(
            source = %src.display(),
            dest = %dest.display(),
            bytes = spec.expected_bytes,
            "verified and imported local AI model artifact"
        );
    }

    report.inspection = inspect_models(dir);
    Ok(report)
}

/// Downloads the pinned EmbeddingGemma 2 Q8_0 model(s) from the chosen mirror into `dir`.
///
/// If a valid copy already exists in the local HuggingFace Hub cache, it is verified by SHA-256
/// and hardlinked (falling back to copy) into `dir` to avoid re-downloading hundreds of megabytes.
pub fn download_models<F>(
    dir: &Path,
    mirror: ModelMirror,
    include_media: bool,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> Result<ModelInspection>
where
    F: FnMut(DownloadProgress),
{
    let mut specs = vec![TEXT_MODEL_SPEC];
    if include_media {
        specs.push(MMPROJ_SPEC);
    }
    fs::create_dir_all(dir)
        .with_context(|| format!("failed to create model directory {}", dir.display()))?;

    let overall_total: u64 = specs.iter().map(|s| s.expected_bytes).sum();
    let mut completed_bytes: u64 = 0;
    let mut remaining_specs = Vec::new();

    for spec in &specs {
        if cancel.load(Ordering::Relaxed) {
            emit_cancelled(&mut on_progress, spec.filename, 0, spec.expected_bytes, completed_bytes, overall_total);
            return Err(ModelError::Cancelled.into());
        }

        let final_path = dir.join(spec.filename);
        if file_matches_size(&final_path, spec.expected_bytes) {
            on_progress(DownloadProgress {
                file_name: spec.filename.to_string(),
                downloaded_bytes: spec.expected_bytes,
                total_bytes: spec.expected_bytes,
                overall_downloaded: completed_bytes + spec.expected_bytes,
                overall_total,
                speed_bps: 0,
                stage: "already_ready".to_string(),
                done: false,
                error: None,
            });
            completed_bytes += spec.expected_bytes;
            continue;
        }

        if let Some(cached_path) = find_in_hf_cache(spec.filename, spec.expected_bytes) {
            info!(
                file = spec.filename,
                cached = %cached_path.display(),
                "found matching model in local HF cache; verifying SHA-256"
            );
            on_progress(DownloadProgress {
                file_name: spec.filename.to_string(),
                downloaded_bytes: spec.expected_bytes,
                total_bytes: spec.expected_bytes,
                overall_downloaded: completed_bytes + spec.expected_bytes,
                overall_total,
                speed_bps: 0,
                stage: "verifying_cache".to_string(),
                done: false,
                error: None,
            });
            let actual = sha256_file(&cached_path)?;
            if actual == spec.expected_sha256 {
                let target_tmp = part_path(dir, spec.filename);
                let _ = fs::remove_file(&target_tmp);
                if fs::hard_link(&cached_path, &final_path).is_err() {
                    fs::copy(&cached_path, &target_tmp)
                        .with_context(|| format!("failed to copy {} from HF cache", spec.filename))?;
                    fs::rename(&target_tmp, &final_path)?;
                }
                completed_bytes += spec.expected_bytes;
                continue;
            }
            warn!(
                file = spec.filename,
                expected = spec.expected_sha256,
                actual = %actual,
                "local HF cache file failed SHA-256; will download from mirror"
            );
        }

        remaining_specs.push(*spec);
    }

    if !remaining_specs.is_empty() {
        let mut adapter = |mut p: DownloadProgress| {
            p.overall_downloaded = completed_bytes.saturating_add(p.overall_downloaded);
            p.overall_total = overall_total;
            p.done = false;
            on_progress(p);
        };
        download_specs_from_base(dir, mirror.base_url(), &remaining_specs, cancel, &mut adapter)?;
    }

    on_progress(DownloadProgress {
        file_name: specs
            .last()
            .map(|s| s.filename.to_string())
            .unwrap_or_default(),
        downloaded_bytes: specs.last().map(|s| s.expected_bytes).unwrap_or(0),
        total_bytes: specs.last().map(|s| s.expected_bytes).unwrap_or(0),
        overall_downloaded: overall_total,
        overall_total,
        speed_bps: 0,
        stage: "completed".to_string(),
        done: true,
        error: None,
    });

    Ok(inspect_models(dir))
}

/// Downloads `specs` from `base_url` using resumable HTTP Range requests into `dir`.
///
/// Exposed publicly so integration tests can verify Range resume, 200 fallback, 416 recovery,
/// cooperative cancellation, SHA-256 verification, and atomic rename against a local HTTP server.
pub fn download_specs_from_base<F>(
    dir: &Path,
    base_url: &str,
    specs: &[ModelSpec],
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> Result<()>
where
    F: FnMut(DownloadProgress),
{
    fs::create_dir_all(dir)
        .with_context(|| format!("failed to create model directory {}", dir.display()))?;

    // IMPORTANT: `timeout_recv_body` caps the ENTIRE transfer duration (which kills slow 555 MB
    // downloads at 60s). Use `timeout_recv_response` for headers and `timeout_per_read` for idle
    // stall detection, leaving total body duration unbounded.
    let agent: Agent = Agent::config_builder()
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_recv_response(Some(RESPONSE_HEADER_TIMEOUT))
        .timeout_per_read(Some(PER_READ_TIMEOUT))
        .timeout_recv_body(None)
        .http_status_as_error(false)
        .build()
        .into();

    let overall_total: u64 = specs.iter().map(|s| s.expected_bytes).sum();
    let mut completed_overall: u64 = 0;

    for spec in specs {
        let final_path = dir.join(spec.filename);
        let tmp_path = part_path(dir, spec.filename);

        if file_matches_size(&final_path, spec.expected_bytes) {
            completed_overall = completed_overall.saturating_add(spec.expected_bytes);
            continue;
        }

        let url = resolve_url(base_url, spec.filename);
        let result = download_single_spec(
            &agent,
            &url,
            spec,
            &tmp_path,
            &final_path,
            completed_overall,
            overall_total,
            &cancel,
            &mut on_progress,
        );

        match result {
            Ok(()) => {
                completed_overall = completed_overall.saturating_add(spec.expected_bytes);
            }
            Err(err) => {
                let is_cancel = err
                    .downcast_ref::<ModelError>()
                    .is_some_and(|e| matches!(e, ModelError::Cancelled));
                let partial = file_size_or_zero(&tmp_path);
                if is_cancel {
                    emit_cancelled(
                        &mut on_progress,
                        spec.filename,
                        partial,
                        spec.expected_bytes,
                        completed_overall.saturating_add(partial),
                        overall_total,
                    );
                } else {
                    on_progress(DownloadProgress {
                        file_name: spec.filename.to_string(),
                        downloaded_bytes: partial,
                        total_bytes: spec.expected_bytes,
                        overall_downloaded: completed_overall.saturating_add(partial),
                        overall_total,
                        speed_bps: 0,
                        stage: "error".to_string(),
                        done: true,
                        error: Some(err.to_string()),
                    });
                }
                return Err(err);
            }
        }
    }

    on_progress(DownloadProgress {
        file_name: specs
            .last()
            .map(|s| s.filename.to_string())
            .unwrap_or_default(),
        downloaded_bytes: specs.last().map(|s| s.expected_bytes).unwrap_or(0),
        total_bytes: specs.last().map(|s| s.expected_bytes).unwrap_or(0),
        overall_downloaded: overall_total,
        overall_total,
        speed_bps: 0,
        stage: "completed".to_string(),
        done: true,
        error: None,
    });

    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn download_single_spec<F>(
    agent: &Agent,
    url: &str,
    spec: &ModelSpec,
    tmp_path: &Path,
    final_path: &Path,
    completed_overall: u64,
    overall_total: u64,
    cancel: &AtomicBool,
    on_progress: &mut F,
) -> Result<()>
where
    F: FnMut(DownloadProgress),
{
    let mut attempt_reset = false;
    let mut consecutive_failures: usize = 0;

    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(ModelError::Cancelled.into());
        }

        let mut existing = file_size_or_zero(tmp_path);
        if existing > spec.expected_bytes {
            warn!(
                file = spec.filename,
                existing,
                expected = spec.expected_bytes,
                "existing .part file larger than expected; removing and restarting"
            );
            let _ = fs::remove_file(tmp_path);
            existing = 0;
        }

        if existing < spec.expected_bytes {
            debug!(file = spec.filename, url, offset = existing, "starting download");
            let mut req = agent.get(url);
            if existing > 0 {
                req = req.header("Range", format!("bytes={existing}-"));
            }

            let response = match req.call() {
                Ok(resp) => resp,
                Err(err) => {
                    consecutive_failures += 1;
                    if consecutive_failures <= MAX_AUTO_RETRIES {
                        warn!(
                            file = spec.filename,
                            retry = consecutive_failures,
                            max = MAX_AUTO_RETRIES,
                            error = %err,
                            "HTTP request interrupted; auto-retrying with Range resume"
                        );
                        if !sleep_for_retry(
                            spec,
                            existing,
                            completed_overall,
                            overall_total,
                            consecutive_failures,
                            cancel,
                            on_progress,
                        ) {
                            return Err(ModelError::Cancelled.into());
                        }
                        continue;
                    }
                    return Err(err).with_context(|| {
                        format!(
                            "HTTP request failed for {url} after {MAX_AUTO_RETRIES} retries"
                        )
                    });
                }
            };
            let status = response.status().as_u16();

            if status == 416 && existing > 0 && !attempt_reset {
                warn!(file = spec.filename, "server returned 416; restarting from byte 0");
                let _ = fs::remove_file(tmp_path);
                attempt_reset = true;
                continue;
            }

            if matches!(status, 408 | 429 | 500 | 502 | 503 | 504) {
                consecutive_failures += 1;
                if consecutive_failures <= MAX_AUTO_RETRIES {
                    warn!(
                        file = spec.filename,
                        status,
                        retry = consecutive_failures,
                        "transient HTTP status; auto-retrying with Range resume"
                    );
                    if !sleep_for_retry(
                        spec,
                        existing,
                        completed_overall,
                        overall_total,
                        consecutive_failures,
                        cancel,
                        on_progress,
                    ) {
                        return Err(ModelError::Cancelled.into());
                    }
                    continue;
                }
                bail!("unexpected HTTP status {status} downloading {}", spec.filename);
            }

            let (mut file, mut downloaded) = match (status, existing) {
                (206, offset) if offset > 0 => {
                    let valid_range = response
                        .headers()
                        .get("content-range")
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.starts_with(&format!("bytes {offset}-")))
                        .unwrap_or(true);
                    if !valid_range {
                        warn!(
                            file = spec.filename,
                            offset, "unexpected Content-Range header; restarting from byte 0"
                        );
                        let _ = fs::remove_file(tmp_path);
                        attempt_reset = true;
                        continue;
                    }
                    let f = OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(tmp_path)
                        .with_context(|| format!("failed to open {} for append", tmp_path.display()))?;
                    (f, offset)
                }
                (200, _) => {
                    let f = File::create(tmp_path)
                        .with_context(|| format!("failed to create {}", tmp_path.display()))?;
                    (f, 0u64)
                }
                (code, _) => {
                    bail!("unexpected HTTP status {code} downloading {}", spec.filename);
                }
            };

            let start_instant = Instant::now();
            let start_bytes = downloaded;
            let mut last_emit = Instant::now() - PROGRESS_EMIT_INTERVAL;
            let mut buf = vec![0u8; DOWNLOAD_CHUNK_BYTES];
            let mut body_reader = response.into_body().into_reader();
            let mut stream_err: Option<std::io::Error> = None;

            on_progress(DownloadProgress {
                file_name: spec.filename.to_string(),
                downloaded_bytes: downloaded,
                total_bytes: spec.expected_bytes,
                overall_downloaded: completed_overall.saturating_add(downloaded),
                overall_total,
                speed_bps: 0,
                stage: "downloading".to_string(),
                done: false,
                error: None,
            });

            loop {
                if cancel.load(Ordering::Relaxed) {
                    let _ = file.flush();
                    return Err(ModelError::Cancelled.into());
                }

                match body_reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        file.write_all(&buf[..n])
                            .with_context(|| format!("write failed for {}", tmp_path.display()))?;
                        downloaded = downloaded.saturating_add(n as u64);

                        let now = Instant::now();
                        if now.duration_since(last_emit) >= PROGRESS_EMIT_INTERVAL
                            || downloaded >= spec.expected_bytes
                        {
                            let elapsed = now.duration_since(start_instant).as_secs_f64().max(0.001);
                            let speed = (downloaded.saturating_sub(start_bytes) as f64 / elapsed) as u64;
                            on_progress(DownloadProgress {
                                file_name: spec.filename.to_string(),
                                downloaded_bytes: downloaded,
                                total_bytes: spec.expected_bytes,
                                overall_downloaded: completed_overall.saturating_add(downloaded),
                                overall_total,
                                speed_bps: speed,
                                stage: "downloading".to_string(),
                                done: false,
                                error: None,
                            });
                            last_emit = now;
                        }
                    }
                    Err(err) => {
                        stream_err = Some(err);
                        break;
                    }
                }
            }

            file.flush()?;
            file.sync_all()?;

            if downloaded < spec.expected_bytes {
                let made_progress = downloaded > existing;
                if made_progress {
                    consecutive_failures = 1;
                } else {
                    consecutive_failures += 1;
                }

                if consecutive_failures <= MAX_AUTO_RETRIES {
                    warn!(
                        file = spec.filename,
                        downloaded,
                        expected = spec.expected_bytes,
                        retry = consecutive_failures,
                        stream_err = ?stream_err,
                        "download interrupted before EOF; auto-resuming via HTTP Range"
                    );
                    if !sleep_for_retry(
                        spec,
                        downloaded,
                        completed_overall,
                        overall_total,
                        consecutive_failures,
                        cancel,
                        on_progress,
                    ) {
                        return Err(ModelError::Cancelled.into());
                    }
                    continue;
                }

                if let Some(err) = stream_err {
                    return Err(err).with_context(|| {
                        format!(
                            "stream read failed for {} after {MAX_AUTO_RETRIES} retries",
                            spec.filename
                        )
                    });
                }
                return Err(ModelError::SizeMismatch {
                    file: spec.filename.to_string(),
                    expected: spec.expected_bytes,
                    actual: downloaded,
                }
                .into());
            }

            if downloaded > spec.expected_bytes {
                return Err(ModelError::SizeMismatch {
                    file: spec.filename.to_string(),
                    expected: spec.expected_bytes,
                    actual: downloaded,
                }
                .into());
            }
        }

        if cancel.load(Ordering::Relaxed) {
            return Err(ModelError::Cancelled.into());
        }

        on_progress(DownloadProgress {
            file_name: spec.filename.to_string(),
            downloaded_bytes: spec.expected_bytes,
            total_bytes: spec.expected_bytes,
            overall_downloaded: completed_overall.saturating_add(spec.expected_bytes),
            overall_total,
            speed_bps: 0,
            stage: "verifying".to_string(),
            done: false,
            error: None,
        });

        let actual_sha = sha256_file(tmp_path)?;
        if actual_sha != spec.expected_sha256 {
            let _ = fs::remove_file(tmp_path);
            return Err(ModelError::ChecksumMismatch {
                file: spec.filename.to_string(),
                expected: spec.expected_sha256.to_string(),
                actual: actual_sha,
            }
            .into());
        }

        fs::rename(tmp_path, final_path).with_context(|| {
            format!(
                "failed to atomically rename {} -> {}",
                tmp_path.display(),
                final_path.display()
            )
        })?;
        info!(file = spec.filename, bytes = spec.expected_bytes, "model verified and installed");
        return Ok(());
    }
}

#[allow(clippy::too_many_arguments)]
fn sleep_for_retry<F: FnMut(DownloadProgress)>(
    spec: &ModelSpec,
    downloaded: u64,
    completed_overall: u64,
    overall_total: u64,
    retry: usize,
    cancel: &AtomicBool,
    on_progress: &mut F,
) -> bool {
    on_progress(DownloadProgress {
        file_name: spec.filename.to_string(),
        downloaded_bytes: downloaded,
        total_bytes: spec.expected_bytes,
        overall_downloaded: completed_overall.saturating_add(downloaded),
        overall_total,
        speed_bps: 0,
        stage: format!("retrying ({retry}/{MAX_AUTO_RETRIES})"),
        done: false,
        error: None,
    });

    #[cfg(test)]
    let delay_ms: u64 = 50;
    #[cfg(not(test))]
    let delay_ms: u64 = (1000u64 << retry.saturating_sub(1).min(3)).min(8000);

    let deadline = Instant::now() + Duration::from_millis(delay_ms);
    while Instant::now() < deadline {
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    !cancel.load(Ordering::Relaxed)
}

fn emit_cancelled<F: FnMut(DownloadProgress)>(
    on_progress: &mut F,
    file_name: &str,
    downloaded_bytes: u64,
    total_bytes: u64,
    overall_downloaded: u64,
    overall_total: u64,
) {
    on_progress(DownloadProgress {
        file_name: file_name.to_string(),
        downloaded_bytes,
        total_bytes,
        overall_downloaded,
        overall_total,
        speed_bps: 0,
        stage: "cancelled".to_string(),
        done: true,
        error: Some("cancelled".to_string()),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader as StdBufReader},
        net::TcpListener,
        thread,
    };

    fn sha256_bytes(data: &[u8]) -> String {
        let digest = Sha256::digest(data);
        let mut s = String::with_capacity(64);
        for b in digest {
            use std::fmt::Write as _;
            let _ = write!(s, "{b:02x}");
        }
        s
    }

    fn spawn_range_server(
        payload: Vec<u8>,
        honor_range: bool,
        slow_chunk: bool,
    ) -> (String, Arc<AtomicBool>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock server");
        let addr = listener.local_addr().expect("local addr");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);

        let handle = thread::spawn(move || {
            for stream in listener.incoming() {
                if stop_bg.load(Ordering::Relaxed) {
                    break;
                }
                let Ok(mut stream) = stream else { break };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut reader = StdBufReader::new(stream.try_clone().expect("clone stream"));
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut range_start: Option<usize> = None;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("range:") {
                        if let Some(spec) = rest.trim().strip_prefix("bytes=") {
                            let start_str = spec.split('-').next().unwrap_or("0");
                            range_start = start_str.parse::<usize>().ok();
                        }
                    }
                }

                let (header, slice) = if honor_range {
                    if let Some(start) = range_start {
                        if start >= payload.len() {
                            (
                                format!(
                                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                    payload.len()
                                ),
                                &payload[0..0],
                            )
                        } else {
                            let end = payload.len() - 1;
                            let s = &payload[start..];
                            (
                                format!(
                                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    payload.len(),
                                    s.len()
                                ),
                                s,
                            )
                        }
                    } else {
                        (
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                payload.len()
                            ),
                            &payload[..],
                        )
                    }
                } else {
                    (
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            payload.len()
                        ),
                        &payload[..],
                    )
                };

                if stream.write_all(header.as_bytes()).is_err() {
                    continue;
                }
                if slow_chunk {
                    for chunk in slice.chunks(4096) {
                        if stream.write_all(chunk).is_err() {
                            break;
                        }
                        thread::sleep(Duration::from_millis(15));
                    }
                } else {
                    let _ = stream.write_all(slice);
                }
                let _ = stream.flush();
            }
        });

        (format!("http://{addr}"), stop, handle)
    }

    #[test]
    fn mirror_urls_use_pinned_revision_and_q8_filenames() {
        assert_eq!(
            ModelMirror::Huggingface.download_url(TEXT_MODEL_FILENAME),
            "https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/resolve/bfcd298762cc34d0357ece5ebdd31791a3a374d8/embeddinggemma-2-Q8_0.gguf"
        );
        assert_eq!(
            ModelMirror::HfMirror.download_url(MMPROJ_FILENAME),
            "https://hf-mirror.com/ggml-org/embeddinggemma-2-GGUF/resolve/bfcd298762cc34d0357ece5ebdd31791a3a374d8/mmproj-embeddinggemma-2-Q8_0.gguf"
        );
    }

    #[test]
    fn resumable_range_download_verifies_sha256_and_renames() {
        let dir = tempfile::tempdir().unwrap();
        let data: Vec<u8> = (0..131_072u32).map(|i| (i % 251) as u8).collect();
        let expected_sha = Box::leak(sha256_bytes(&data).into_boxed_str());
        let spec = ModelSpec {
            filename: "mock-model-Q8_0.gguf",
            expected_bytes: data.len() as u64,
            expected_sha256: expected_sha,
            is_multimodal: false,
        };

        // Pre-seed first 50,000 bytes in .part to prove HTTP Range resume works.
        fs::write(part_path(dir.path(), spec.filename), &data[..50_000]).unwrap();

        let (base_url, stop, handle) = spawn_range_server(data.clone(), true, false);
        let mut events = Vec::new();
        download_specs_from_base(
            dir.path(),
            &base_url,
            &[spec],
            Arc::new(AtomicBool::new(false)),
            |p| events.push(p),
        )
        .expect("resumable download succeeds");

        stop.store(true, Ordering::Relaxed);
        let _ = std::net::TcpStream::connect(base_url.trim_start_matches("http://"));
        let _ = handle.join();

        let final_bytes = fs::read(dir.path().join(spec.filename)).unwrap();
        assert_eq!(final_bytes, data);
        assert!(!part_path(dir.path(), spec.filename).exists());
        assert!(events.iter().any(|e| e.stage == "verifying"));
        assert!(events.last().unwrap().done);
    }

    #[test]
    fn checksum_mismatch_removes_part_and_fails() {
        let dir = tempfile::tempdir().unwrap();
        let data = vec![42u8; 8192];
        let spec = ModelSpec {
            filename: "corrupt-Q8_0.gguf",
            expected_bytes: data.len() as u64,
            expected_sha256: "0000000000000000000000000000000000000000000000000000000000000000",
            is_multimodal: false,
        };

        let (base_url, stop, handle) = spawn_range_server(data, false, false);
        let err = download_specs_from_base(
            dir.path(),
            &base_url,
            &[spec],
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
        .expect_err("must reject bad sha256");

        stop.store(true, Ordering::Relaxed);
        let _ = std::net::TcpStream::connect(base_url.trim_start_matches("http://"));
        let _ = handle.join();

        assert!(err.downcast_ref::<ModelError>().is_some());
        assert!(!part_path(dir.path(), spec.filename).exists());
        assert!(!dir.path().join(spec.filename).exists());
    }

    #[test]
    fn cancellation_stops_download_and_preserves_part_for_resume() {
        let dir = tempfile::tempdir().unwrap();
        let data = vec![7u8; 163_840];
        let expected_sha = Box::leak(sha256_bytes(&data).into_boxed_str());
        let spec = ModelSpec {
            filename: "cancel-Q8_0.gguf",
            expected_bytes: data.len() as u64,
            expected_sha256: expected_sha,
            is_multimodal: false,
        };

        let (base_url, stop, handle) = spawn_range_server(data, true, true);
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_trigger = Arc::clone(&cancel);
        let canceller = thread::spawn(move || {
            thread::sleep(Duration::from_millis(60));
            cancel_trigger.store(true, Ordering::Relaxed);
        });

        let mut last_stage = String::new();
        let err = download_specs_from_base(dir.path(), &base_url, &[spec], cancel, |p| {
            last_stage = p.stage;
        })
        .expect_err("must cancel cleanly");

        let _ = canceller.join();
        stop.store(true, Ordering::Relaxed);
        let _ = std::net::TcpStream::connect(base_url.trim_start_matches("http://"));
        let _ = handle.join();

        assert!(matches!(
            err.downcast_ref::<ModelError>(),
            Some(ModelError::Cancelled)
        ));
        assert_eq!(last_stage, "cancelled");
        assert!(part_path(dir.path(), spec.filename).exists());
        assert!(!dir.path().join(spec.filename).exists());
    }

    #[test]
    fn hf_cache_detection_and_delete_models() {
        let cache = tempfile::tempdir().unwrap();
        let snap = cache
            .path()
            .join("models--ggml-org--embeddinggemma-2-GGUF")
            .join("snapshots")
            .join(HF_REVISION);
        fs::create_dir_all(&snap).unwrap();
        let target = snap.join("tiny.gguf");
        fs::write(&target, vec![1u8; 128]).unwrap();

        assert_eq!(
            find_in_hf_cache_under(cache.path(), "tiny.gguf", 128),
            Some(target)
        );
        assert_eq!(find_in_hf_cache_under(cache.path(), "tiny.gguf", 999), None);

        let model_dir = tempfile::tempdir().unwrap();
        fs::write(model_dir.path().join(TEXT_MODEL_FILENAME), vec![2u8; 64]).unwrap();
        fs::write(part_path(model_dir.path(), MMPROJ_FILENAME), vec![3u8; 32]).unwrap();
        assert_eq!(delete_models(model_dir.path()).unwrap(), 96);
        assert!(!model_dir.path().join(TEXT_MODEL_FILENAME).exists());
        assert!(!part_path(model_dir.path(), MMPROJ_FILENAME).exists());
    }

    #[test]
    fn auto_retry_resumes_after_mid_stream_disconnect() {
        let dir = tempfile::tempdir().unwrap();
        let data: Vec<u8> = (0..98_304u32).map(|i| (i % 199) as u8).collect();
        let expected_sha = Box::leak(sha256_bytes(&data).into_boxed_str());
        let spec = ModelSpec {
            filename: "flaky-Q8_0.gguf",
            expected_bytes: data.len() as u64,
            expected_sha256: expected_sha,
            is_multimodal: false,
        };

        // Flaky server that drops the TCP connection after 32 KiB on the first request,
        // then honors HTTP Range on the second request.
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let payload = data.clone();
        let server = thread::spawn(move || {
            for attempt in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut reader = StdBufReader::new(stream.try_clone().unwrap());
                let mut req_line = String::new();
                let _ = reader.read_line(&mut req_line);
                let mut range_start: usize = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("range:") {
                        if let Some(spec) = rest.trim().strip_prefix("bytes=") {
                            range_start = spec
                                .split('-')
                                .next()
                                .and_then(|s| s.parse::<usize>().ok())
                                .unwrap_or(0);
                        }
                    }
                }

                if attempt == 0 {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&payload[..32_768]);
                    let _ = stream.flush();
                    // Abruptly close socket mid-stream!
                } else {
                    let end = payload.len() - 1;
                    let slice = &payload[range_start..];
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {range_start}-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len(),
                        slice.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(slice);
                    let _ = stream.flush();
                }
            }
        });

        let mut stages = Vec::new();
        download_specs_from_base(
            dir.path(),
            &format!("http://{addr}"),
            &[spec],
            Arc::new(AtomicBool::new(false)),
            |p| stages.push(p.stage),
        )
        .expect("auto-retry should seamlessly recover via Range resume");

        let _ = server.join();
        assert_eq!(fs::read(dir.path().join(spec.filename)).unwrap(), data);
        assert!(stages.iter().any(|s| s.starts_with("retrying")));
    }

    #[test]
    fn import_model_files_matches_renamed_and_rejects_corrupt() {
        let src_dir = tempfile::tempdir().unwrap();
        let dest_dir = tempfile::tempdir().unwrap();

        let text_bytes = vec![0x11u8; 2048];
        let media_bytes = vec![0x22u8; 4096];
        let bad_bytes = vec![0x33u8; 2048];
        let short_bytes = vec![0x11u8; 1024];

        let text_sha = Box::leak(sha256_bytes(&text_bytes).into_boxed_str());
        let media_sha = Box::leak(sha256_bytes(&media_bytes).into_boxed_str());
        let specs = [
            ModelSpec {
                filename: TEXT_MODEL_FILENAME,
                expected_bytes: text_bytes.len() as u64,
                expected_sha256: text_sha,
                is_multimodal: false,
            },
            ModelSpec {
                filename: MMPROJ_FILENAME,
                expected_bytes: media_bytes.len() as u64,
                expected_sha256: media_sha,
                is_multimodal: true,
            },
        ];

        // Renamed by browser download manager!
        let renamed_text = src_dir.path().join("embeddinggemma-2-Q8_0 (1).gguf");
        let renamed_media = src_dir.path().join("mmproj-embeddinggemma-2-Q8_0 (copy).gguf");
        let corrupt = src_dir.path().join("corrupt.gguf");
        let incomplete = src_dir.path().join("embeddinggemma-2-Q8_0.gguf.partial");
        fs::write(&renamed_text, &text_bytes).unwrap();
        fs::write(&renamed_media, &media_bytes).unwrap();
        fs::write(&corrupt, &bad_bytes).unwrap();
        fs::write(&incomplete, &short_bytes).unwrap();

        let report = import_model_files_with_specs(
            dest_dir.path(),
            &[renamed_text, renamed_media, corrupt, incomplete],
            &specs,
        )
        .unwrap();

        assert!(report.imported_text);
        assert!(report.imported_media);
        assert_eq!(report.imported_files.len(), 2);
        assert_eq!(report.errors.len(), 2);
        assert_eq!(
            fs::read(dest_dir.path().join(TEXT_MODEL_FILENAME)).unwrap(),
            text_bytes
        );
        assert_eq!(
            fs::read(dest_dir.path().join(MMPROJ_FILENAME)).unwrap(),
            media_bytes
        );
    }
}
