use base64::{Engine as _, engine::general_purpose};
use crossbeam_channel::{Receiver, Sender, bounded};
use serde::Serialize;
use std::{
    fs::{self, File},
    io::Read,
    path::Path,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

const TEXT_PREVIEW_LIMIT: usize = 32 * 1024;
const UNKNOWN_TEXT_SNIFF_LIMIT: usize = 8 * 1024;
const UNKNOWN_TEXT_MAX_FILE_SIZE: u64 = 1024 * 1024;
const MAX_CHILD_COUNT: usize = 10_000;
const MAX_THUMBNAIL_BATCH: usize = 48;
const MAX_CONCURRENT_PREVIEW_JOBS: usize = 4;
const DEFAULT_THUMBNAIL_SIZE: f64 = 180.0;
const IMAGE_PREVIEW_THUMBNAIL_SIZE: f64 = 320.0;
const DEFAULT_PREVIEW_THUMBNAIL_SIZE: f64 = 240.0;

struct PreviewSemaphore {
    tx: Sender<()>,
    rx: Receiver<()>,
}

struct PreviewPermit<'a> {
    tx: &'a Sender<()>,
}

impl Drop for PreviewPermit<'_> {
    fn drop(&mut self) {
        let _ = self.tx.try_send(());
    }
}

impl PreviewSemaphore {
    fn new(limit: usize) -> Self {
        let (tx, rx) = bounded(limit);
        for _ in 0..limit {
            let _ = tx.send(());
        }
        Self { tx, rx }
    }

    fn acquire(&self) -> PreviewPermit<'_> {
        let _ = self.rx.recv();
        PreviewPermit { tx: &self.tx }
    }
}

static PREVIEW_SEMAPHORE: LazyLock<PreviewSemaphore> =
    LazyLock::new(|| PreviewSemaphore::new(MAX_CONCURRENT_PREVIEW_JOBS));

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewPayload {
    pub path: String,
    pub name: String,
    pub parent: String,
    pub extension: Option<String>,
    pub kind: String,
    pub size: u64,
    pub mtime: Option<i64>,
    pub ctime: Option<i64>,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub readonly: bool,
    pub tags: Vec<String>,
    pub image_dimensions: Option<(u32, u32)>,
    pub text_preview: Option<String>,
    pub text_truncated: bool,
    pub thumbnail_data_url: Option<String>,
    pub child_count: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailResult {
    pub path: String,
    pub data_url: Option<String>,
}

pub(crate) fn is_cloud_path(path: &str) -> bool {
    path.contains("OneDrive")
        || path.contains("com~apple~CloudDocs")
        || path.contains("Google Drive")
        || path.contains("Dropbox")
        || crate::velo_actions::is_cloud_placeholder_path(Path::new(path))
}

pub(crate) fn classify_extension(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "icns" | "tiff" | "tif"
        | "heic" | "heif" | "avif" | "svg" => Some("image"),
        "pdf" => Some("pdf"),
        "mp4" | "mov" | "mkv" | "avi" | "webm" | "m4v" | "flv" | "wmv" | "mpeg" | "mpg"
        | "3gp" => Some("video"),
        "mp3" | "wav" | "flac" | "aac" | "ogg" | "m4a" | "wma" | "aiff" | "aif" | "opus"
        | "mid" | "midi" => Some("audio"),
        "zip" | "tar" | "gz" | "tgz" | "bz2" | "tbz2" | "xz" | "txz" | "zst" | "7z" | "rar"
        | "dmg" | "iso" | "pkg" | "jar" | "war" | "whl" => Some("archive"),
        "txt" | "md" | "markdown" | "mdx" | "rst" | "org" | "log" | "csv" | "tsv" | "json"
        | "jsonc" | "jsonl" | "yaml" | "yml" | "toml" | "ini" | "cfg" | "conf" | "env"
        | "properties" | "xml" | "html" | "htm" | "xhtml" | "css" | "scss" | "sass" | "less"
        | "js" | "mjs" | "cjs" | "jsx" | "ts" | "mts" | "cts" | "tsx" | "rs" | "py" | "pyi"
        | "rb" | "go" | "java" | "kt" | "kts" | "swift" | "c" | "h" | "cc" | "cpp" | "cxx"
        | "hpp" | "hxx" | "m" | "mm" | "cs" | "fs" | "php" | "pl" | "pm" | "lua" | "r" | "jl"
        | "ex" | "exs" | "erl" | "clj" | "hs" | "ml" | "scala" | "sql" | "sh" | "bash" | "zsh"
        | "fish" | "ps1" | "bat" | "cmd" | "makefile" | "cmake" | "dockerfile" | "tf" | "hcl"
        | "nix" | "proto" | "graphql" | "gql" | "vue" | "svelte" | "astro" | "zig" | "nim"
        | "v" | "dart" | "gradle" | "lock" | "diff" | "patch" | "tex" | "bib" | "srt" | "vtt"
        | "plist" => Some("text"),
        _ => None,
    }
}

pub(crate) fn looks_like_text(sample: &[u8]) -> bool {
    !sample.contains(&0)
}

fn target_file_kind(path: &Path) -> (bool, bool) {
    let Ok(sym_meta) = fs::symlink_metadata(path) else {
        return (false, false);
    };
    let meta = if sym_meta.file_type().is_symlink() {
        match fs::metadata(path) {
            Ok(target_meta) => target_meta,
            Err(_) => return (false, false),
        }
    } else {
        sym_meta
    };
    (meta.file_type().is_file(), meta.file_type().is_dir())
}

fn classify_kind(
    is_dir: bool,
    is_regular_file: bool,
    ext: Option<&str>,
    path: &Path,
    size: u64,
    cloud: bool,
) -> String {
    if is_dir {
        return "directory".to_string();
    }
    if !is_regular_file {
        return "binary".to_string();
    }
    if let Some(kind) = ext.and_then(classify_extension) {
        return kind.to_string();
    }
    if !cloud && size <= UNKNOWN_TEXT_MAX_FILE_SIZE {
        if let Ok(file) = File::open(path) {
            let mut buf = Vec::with_capacity(UNKNOWN_TEXT_SNIFF_LIMIT.min(size as usize));
            if file
                .take(UNKNOWN_TEXT_SNIFF_LIMIT as u64)
                .read_to_end(&mut buf)
                .is_ok()
                && looks_like_text(&buf)
            {
                return "text".to_string();
            }
        }
    }
    "binary".to_string()
}

pub(crate) fn decode_text_preview(bytes: &[u8], file_size: u64) -> (Option<String>, bool) {
    let truncated = file_size > TEXT_PREVIEW_LIMIT as u64;
    if !looks_like_text(bytes) {
        return (None, false);
    }
    let slice = if truncated {
        trim_incomplete_utf8_tail(bytes)
    } else {
        bytes
    };
    match std::str::from_utf8(slice) {
        Ok(text) => (Some(text.to_string()), truncated),
        Err(_) => (Some(String::from_utf8_lossy(slice).into_owned()), truncated),
    }
}

fn trim_incomplete_utf8_tail(bytes: &[u8]) -> &[u8] {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes,
        Err(err) => {
            let valid_up_to = err.valid_up_to();
            if bytes.len().saturating_sub(valid_up_to) <= 3 && err.error_len().is_none() {
                &bytes[..valid_up_to]
            } else {
                bytes
            }
        }
    }
}

fn read_text_preview(path: &Path, file_size: u64) -> (Option<String>, bool) {
    let Ok(file) = File::open(path) else {
        return (None, false);
    };
    let mut buf = Vec::with_capacity(TEXT_PREVIEW_LIMIT.min(file_size as usize));
    if file
        .take(TEXT_PREVIEW_LIMIT as u64)
        .read_to_end(&mut buf)
        .is_err()
    {
        return (None, false);
    }
    decode_text_preview(&buf, file_size)
}

fn system_time_to_unix_secs(time: std::io::Result<SystemTime>) -> Option<i64> {
    let time = time.ok()?;
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_secs()).ok(),
        Err(err) => i64::try_from(err.duration().as_secs())
            .ok()
            .map(|secs| -secs),
    }
}

fn encode_png_data_url(bytes: &[u8]) -> String {
    format!(
        "data:image/png;base64,{}",
        general_purpose::STANDARD.encode(bytes)
    )
}

fn generate_thumbnail_data_url(path: &str, size: f64) -> Option<String> {
    if path.is_empty() {
        return None;
    }
    let (is_regular_file, is_dir) = target_file_kind(Path::new(path));
    let bytes = if is_cloud_path(path) || (!is_regular_file && !is_dir) {
        fs_icon::icon_of_path_ns_sized(path, size)
    } else {
        fs_icon::thumbnail_of_path_ql(path, size)
    }?;
    Some(encode_png_data_url(&bytes))
}

fn clamp_thumbnail_size(size: Option<f64>) -> f64 {
    let raw = size.unwrap_or(DEFAULT_THUMBNAIL_SIZE);
    if raw.is_finite() {
        raw.clamp(64.0, 320.0)
    } else {
        DEFAULT_THUMBNAIL_SIZE
    }
}

fn build_file_preview(path: String) -> Result<FilePreviewPayload, String> {
    if path.trim().is_empty() {
        return Err("Path cannot be empty".to_string());
    }
    let p = Path::new(&path);
    let sym_meta = fs::symlink_metadata(p).map_err(|e| format!("Failed to read metadata: {e}"))?;
    let is_symlink = sym_meta.file_type().is_symlink();
    let (meta, target_exists) = if is_symlink {
        match fs::metadata(p) {
            Ok(target_meta) => (target_meta, true),
            Err(_) => (sym_meta, false),
        }
    } else {
        (sym_meta, true)
    };

    let is_dir = target_exists && meta.file_type().is_dir();
    let is_regular_file = target_exists && meta.file_type().is_file();
    let size = meta.len();
    let mtime = system_time_to_unix_secs(meta.modified());
    let ctime = system_time_to_unix_secs(meta.created());
    let readonly = meta.permissions().readonly();
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.clone());
    let parent = p
        .parent()
        .map(|parent| parent.to_string_lossy().into_owned())
        .unwrap_or_default();
    let extension = if is_dir {
        None
    } else {
        p.extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
    };

    let cloud = is_cloud_path(&path);
    let kind = classify_kind(
        is_dir,
        is_regular_file,
        extension.as_deref(),
        p,
        size,
        cloud,
    );
    let tags = if is_regular_file || is_dir {
        file_tags::read_tags_from_path(p, false).unwrap_or_default()
    } else {
        Vec::new()
    };

    let (image_dimensions, text_preview, text_truncated, thumbnail_data_url, child_count) =
        if !is_regular_file && !is_dir {
            let thumb = fs_icon::icon_of_path_ns_sized(&path, DEFAULT_PREVIEW_THUMBNAIL_SIZE)
                .map(|bytes| encode_png_data_url(&bytes));
            (None, None, false, thumb, None)
        } else {
            match kind.as_str() {
                "text" => {
                    let (preview, truncated) = if cloud {
                        (None, false)
                    } else {
                        read_text_preview(p, size)
                    };
                    (None, preview, truncated, None, None)
                }
                "image" => {
                    let dimensions = if cloud {
                        None
                    } else {
                        fs_icon::image_dimension(&path).and_then(|(w, h)| {
                            if w > 0.0 && h > 0.0 && w.is_finite() && h.is_finite() {
                                Some((w.round() as u32, h.round() as u32))
                            } else {
                                None
                            }
                        })
                    };
                    let thumb = generate_thumbnail_data_url(&path, IMAGE_PREVIEW_THUMBNAIL_SIZE);
                    (dimensions, None, false, thumb, None)
                }
                "directory" => {
                    let count = fs::read_dir(p)
                        .ok()
                        .map(|entries| entries.take(MAX_CHILD_COUNT).count());
                    let thumb = generate_thumbnail_data_url(&path, DEFAULT_PREVIEW_THUMBNAIL_SIZE);
                    (None, None, false, thumb, count)
                }
                _ => {
                    let thumb = generate_thumbnail_data_url(&path, DEFAULT_PREVIEW_THUMBNAIL_SIZE);
                    (None, None, false, thumb, None)
                }
            }
        };

    Ok(FilePreviewPayload {
        path,
        name,
        parent,
        extension,
        kind,
        size,
        mtime,
        ctime,
        is_dir,
        is_symlink,
        readonly,
        tags,
        image_dimensions,
        text_preview,
        text_truncated,
        thumbnail_data_url,
        child_count,
    })
}

#[tauri::command]
pub async fn get_file_preview(path: String) -> Result<FilePreviewPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = PREVIEW_SEMAPHORE.acquire();
        build_file_preview(path)
    })
    .await
    .map_err(|e| format!("Preview task failed: {e}"))?
}

#[tauri::command]
pub async fn get_thumbnails_batch(paths: Vec<String>, size: Option<f64>) -> Vec<ThumbnailResult> {
    use rayon::prelude::*;

    let target_size = clamp_thumbnail_size(size);
    let capped: Vec<String> = paths.into_iter().take(MAX_THUMBNAIL_BATCH).collect();

    tauri::async_runtime::spawn_blocking(move || {
        let _permit = PREVIEW_SEMAPHORE.acquire();
        capped
            .into_par_iter()
            .map(|path| {
                let data_url = generate_thumbnail_data_url(&path, target_size);
                ThumbnailResult { path, data_url }
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_common_extensions() {
        assert_eq!(classify_extension("png"), Some("image"));
        assert_eq!(classify_extension("HEIC"), Some("image"));
        assert_eq!(classify_extension("pdf"), Some("pdf"));
        assert_eq!(classify_extension("mov"), Some("video"));
        assert_eq!(classify_extension("ts"), Some("text"));
        assert_eq!(classify_extension("rs"), Some("text"));
        assert_eq!(classify_extension("md"), Some("text"));
        assert_eq!(classify_extension("flac"), Some("audio"));
        assert_eq!(classify_extension("dmg"), Some("archive"));
        assert_eq!(classify_extension("unknownext123"), None);
    }

    #[test]
    fn detects_binary_nul_bytes() {
        assert!(looks_like_text(b"hello world\n"));
        assert!(looks_like_text(b""));
        assert!(!looks_like_text(b"hello\0world"));
        assert!(!looks_like_text(&[0x00]));
    }

    #[test]
    fn decodes_and_flags_truncated_text_cleanly() {
        let small = b"hello cardinal";
        let (preview, truncated) = decode_text_preview(small, small.len() as u64);
        assert_eq!(preview.as_deref(), Some("hello cardinal"));
        assert!(!truncated);

        let large_size = (TEXT_PREVIEW_LIMIT + 100) as u64;
        let mut buf = vec![b'a'; TEXT_PREVIEW_LIMIT - 1];
        // Append the first 2 bytes of a 3-byte UTF-8 sequence ('中' = E4 B8 AD)
        buf.extend_from_slice(&[0xE4, 0xB8]);
        let (preview, truncated) = decode_text_preview(&buf[..TEXT_PREVIEW_LIMIT], large_size);
        assert!(truncated);
        let text = preview.expect("truncated UTF-8 text should decode cleanly");
        assert_eq!(text.len(), TEXT_PREVIEW_LIMIT - 1);
        assert!(!text.contains('\u{FFFD}'));

        let (binary_preview, binary_truncated) = decode_text_preview(b"abc\0def", large_size);
        assert!(binary_preview.is_none());
        assert!(!binary_truncated);
    }

    #[test]
    fn detects_cloud_storage_paths() {
        assert!(is_cloud_path("/Users/alice/OneDrive/Docs/report.pdf"));
        assert!(is_cloud_path(
            "/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/notes.txt"
        ));
        assert!(is_cloud_path("/Users/alice/Google Drive/My Drive/file.png"));
        assert!(is_cloud_path("/Users/alice/Dropbox/archive.zip"));
        assert!(!is_cloud_path("/Users/alice/Desktop/project/main.rs"));
    }

    #[test]
    fn clamps_thumbnail_batch_size() {
        assert_eq!(clamp_thumbnail_size(None), DEFAULT_THUMBNAIL_SIZE);
        assert_eq!(clamp_thumbnail_size(Some(10.0)), 64.0);
        assert_eq!(clamp_thumbnail_size(Some(999.0)), 320.0);
        assert_eq!(clamp_thumbnail_size(Some(f64::NAN)), DEFAULT_THUMBNAIL_SIZE);
    }

    #[test]
    fn preview_returns_promptly_for_fifo_symlink_to_fifo_and_broken_symlink() {
        use std::path::PathBuf;
        use std::process::Command;
        use std::time::Duration;

        struct TempDirGuard(PathBuf);

        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let unique = format!(
            "velo-preview-fifo-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&dir).expect("create temp dir");
        let _guard = TempDirGuard(dir.clone());

        let fifo = dir.join("trap.txt");
        let status = Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("invoke mkfifo");
        assert!(status.success(), "mkfifo failed");

        let fifo_link = dir.join("link_trap.txt");
        std::os::unix::fs::symlink(&fifo, &fifo_link).expect("create symlink to fifo");

        let broken_link = dir.join("broken.txt");
        std::os::unix::fs::symlink(dir.join("missing.txt"), &broken_link)
            .expect("create broken symlink");

        for (target, expect_symlink) in [
            (fifo, false),
            (fifo_link, true),
            (broken_link, true),
        ] {
            let (tx, rx) = bounded(1);
            let target_str = target.to_string_lossy().into_owned();
            std::thread::spawn(move || {
                let _ = tx.send(build_file_preview(target_str));
            });

            let payload = rx
                .recv_timeout(Duration::from_secs(5))
                .expect("preview must not block on FIFO or broken symlink")
                .expect("preview should succeed safely");
            assert_eq!(payload.kind, "binary");
            assert!(payload.text_preview.is_none());
            assert!(!payload.is_dir);
            assert_eq!(payload.is_symlink, expect_symlink);
        }
    }
}
