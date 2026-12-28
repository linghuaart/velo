use crossbeam_channel::bounded;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSModalResponseOK, NSOpenPanel};
use objc2_foundation::{NSFileManager, NSString, NSURL};
use serde::Serialize;
use std::{
    collections::HashSet,
    io::Read,
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
    process::Command,
    time::Duration,
};

const PROTECTED_PATHS: &[&str] = &[
    "/",
    "/System",
    "/Applications",
    "/Users",
    "/Volumes",
    "/Library",
    "/private",
    "/bin",
    "/sbin",
    "/usr",
    "/etc",
    "/var",
];

const TERMINALS: &[(&str, &str, &str)] = &[
    ("ghostty", "Ghostty", "/Applications/Ghostty.app"),
    ("iterm", "iTerm", "/Applications/iTerm.app"),
    ("warp", "Warp", "/Applications/Warp.app"),
    (
        "terminal",
        "Terminal",
        "/System/Applications/Utilities/Terminal.app",
    ),
];

const EDITORS: &[(&str, &str, &str)] = &[
    ("cursor", "Cursor", "/Applications/Cursor.app"),
    (
        "vscode",
        "Visual Studio Code",
        "/Applications/Visual Studio Code.app",
    ),
    ("zed", "Zed", "/Applications/Zed.app"),
    ("xcode", "Xcode", "/Applications/Xcode.app"),
    (
        "sublime",
        "Sublime Text",
        "/Applications/Sublime Text.app",
    ),
];

const FDA_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles";
const FDA_LEGACY_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";
const FDA_MODERN_EXTENSION_PATH: &str =
    "/System/Library/ExtensionKit/Extensions/SecurityPrivacyExtension.appex";
const FDA_REOPEN_DELAY_MS: u64 = 420;
const MAX_AI_CONTEXT_FILES: usize = 10;
const DEFAULT_AI_FILE_MAX_BYTES: usize = 16_384;
const MIN_AI_FILE_MAX_BYTES: usize = 512;
const MAX_AI_FILE_MAX_BYTES: usize = 65_536;
const CLOUD_PLACEHOLDER_SEGMENTS: &[&str] = &["library/cloudstorage", "mobile documents"];
#[cfg(target_os = "macos")]
const O_NONBLOCK: i32 = 0x0004;
#[cfg(target_os = "macos")]
const SF_DATALESS: u32 = 0x4000_0000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiFileSnippet {
    pub path: String,
    pub content: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashFailure {
    pub path: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashResult {
    pub trashed: Vec<String>,
    pub failed: Vec<TrashFailure>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorInfo {
    pub id: String,
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickScopeInfo {
    pub id: String,
    pub label: String,
    pub path: String,
    pub kind: String, // "desktop" | "downloads" | "documents" | "wechat" | "feishu" | "wecom" | "applications"
}

#[derive(Debug, Clone)]
pub(crate) struct ValidatedTrashTarget {
    pub path: PathBuf,
    pub dev: u64,
    pub ino: u64,
}

fn normalize_path_for_compare(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let trimmed = if raw.len() > 1 {
        raw.trim_end_matches('/')
    } else {
        raw.as_ref()
    };
    if trimmed.is_empty() {
        "/".to_string()
    } else {
        trimmed.to_lowercase()
    }
}

fn is_direct_volume_mount(path: &Path) -> bool {
    path.parent()
        .map(|parent| normalize_path_for_compare(parent) == "/volumes")
        .unwrap_or(false)
}

fn collect_protected_identities() -> (HashSet<String>, HashSet<(u64, u64)>) {
    let mut protected_paths = HashSet::new();
    let mut protected_inodes = HashSet::new();

    let mut register = |p: &Path| {
        protected_paths.insert(normalize_path_for_compare(p));
        if let Ok(meta) = std::fs::symlink_metadata(p) {
            protected_inodes.insert((meta.dev(), meta.ino()));
        }
        if let Ok(canonical) = std::fs::canonicalize(p) {
            protected_paths.insert(normalize_path_for_compare(&canonical));
            if let Ok(meta) = std::fs::symlink_metadata(&canonical) {
                protected_inodes.insert((meta.dev(), meta.ino()));
            }
        }
    };

    for protected in PROTECTED_PATHS {
        register(Path::new(protected));
    }

    if let Some(home) = std::env::var_os("HOME") {
        let home_path = PathBuf::from(home);
        if home_path.is_absolute() {
            register(&home_path);
        }
    }

    (protected_paths, protected_inodes)
}

pub(crate) fn validate_trash_path_checked(raw: &str) -> Result<ValidatedTrashTarget, String> {
    if raw.trim().is_empty() {
        return Err("Path cannot be empty".to_string());
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(format!("Path must be absolute: {raw}"));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(format!("Refusing to trash path containing '..': {raw}"));
    }

    let Some(file_name) = path.file_name() else {
        return Err(format!("Refusing to trash protected system path: {raw}"));
    };
    let Some(parent) = path.parent() else {
        return Err(format!("Refusing to trash protected system path: {raw}"));
    };

    let canonical_parent = std::fs::canonicalize(parent)
        .map_err(|e| format!("Parent path does not exist or cannot be resolved: {raw} ({e})"))?;
    let safe_target = canonical_parent.join(file_name);

    let initial_meta = std::fs::symlink_metadata(&safe_target)
        .map_err(|_| format!("Path does not exist: {raw}"))?;
    let dev = initial_meta.dev();
    let ino = initial_meta.ino();

    let (protected_paths, protected_inodes) = collect_protected_identities();
    let target_key = normalize_path_for_compare(&safe_target);
    if protected_paths.contains(&target_key)
        || protected_inodes.contains(&(dev, ino))
        || is_direct_volume_mount(&safe_target)
    {
        return Err(format!("Refusing to trash protected system path: {raw}"));
    }

    Ok(ValidatedTrashTarget {
        path: safe_target,
        dev,
        ino,
    })
}

#[cfg(test)]
pub(crate) fn validate_trash_path(raw: &str) -> Result<PathBuf, String> {
    validate_trash_path_checked(raw).map(|target| target.path)
}

pub(crate) fn resolve_terminal_directory(path: &Path) -> Result<PathBuf, String> {
    if path.as_os_str().is_empty() {
        return Err("Path cannot be empty".to_string());
    }
    if !path.exists() {
        return Err(format!("Path does not exist: {}", path.display()));
    }
    if path.is_dir() {
        Ok(path.to_path_buf())
    } else {
        path.parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .ok_or_else(|| format!("Cannot determine parent directory for {}", path.display()))
    }
}

pub(crate) fn map_editor_id(id: &str) -> Option<&'static str> {
    match id.trim().to_ascii_lowercase().as_str() {
        "cursor" => Some("Cursor"),
        "vscode" => Some("Visual Studio Code"),
        "zed" => Some("Zed"),
        "xcode" => Some("Xcode"),
        "sublime" => Some("Sublime Text"),
        _ => None,
    }
}

fn trash_single_path(path: &str) -> Result<(), String> {
    let validated = validate_trash_path_checked(path)?;
    let current_meta = std::fs::symlink_metadata(&validated.path)
        .map_err(|e| format!("Path is no longer accessible: {path} ({e})"))?;
    if current_meta.dev() != validated.dev || current_meta.ino() != validated.ino {
        return Err(format!(
            "Path changed during validation; refusing to trash: {path}"
        ));
    }
    let validated_str = validated.path.to_string_lossy();

    objc2::rc::autoreleasepool(|_| {
        let ns_path = NSString::from_str(&validated_str);
        let url = NSURL::fileURLWithPath(&ns_path);
        let fm = NSFileManager::defaultManager();
        fm.trashItemAtURL_resultingItemURL_error(&url, None)
            .map_err(|err| err.localizedDescription().to_string())
    })
}

fn launch_open_app(app_name: &str, target: &Path) -> Result<(), String> {
    let output = Command::new("open")
        .arg("-a")
        .arg(app_name)
        .arg("--")
        .arg(target)
        .output()
        .map_err(|e| format!("Failed to launch {app_name}: {e}"))?;

    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if stderr.is_empty() {
            Err(format!(
                "{app_name} exited with status {}",
                output.status
            ))
        } else {
            Err(format!("Failed to open with {app_name}: {stderr}"))
        }
    }
}

fn detect_preferred_terminal() -> &'static str {
    TERMINALS
        .iter()
        .find(|(_, _, app_path)| Path::new(app_path).exists())
        .map(|(_, app_name, _)| *app_name)
        .unwrap_or("Terminal")
}

fn detect_preferred_editor() -> Option<&'static str> {
    EDITORS
        .iter()
        .find(|(_, _, app_path)| Path::new(app_path).exists())
        .map(|(_, app_name, _)| *app_name)
}

pub(crate) fn resolve_initial_directory(initial_path: Option<&str>) -> Option<PathBuf> {
    let trimmed = initial_path?.trim();
    if trimmed.is_empty() {
        return None;
    }

    let path = if trimmed == "~" {
        PathBuf::from(std::env::var_os("HOME")?)
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        PathBuf::from(std::env::var_os("HOME")?).join(rest)
    } else if trimmed.starts_with('~') {
        return None;
    } else {
        PathBuf::from(trimmed)
    };

    path.is_dir().then_some(path)
}

#[tauri::command]
pub async fn pick_folder(
    app_handle: tauri::AppHandle,
    initial_path: Option<String>,
) -> Result<Option<String>, String> {
    let initial_dir = resolve_initial_directory(initial_path.as_deref());
    let (tx, rx) = bounded::<Result<Option<String>, String>>(1);

    app_handle
        .run_on_main_thread(move || {
            let result = objc2::rc::autoreleasepool(|_| {
                let Some(mtm) = MainThreadMarker::new() else {
                    return Err("Folder picker must run on the main thread".to_string());
                };
                let panel = NSOpenPanel::openPanel(mtm);
                panel.setCanChooseDirectories(true);
                panel.setCanChooseFiles(false);
                panel.setAllowsMultipleSelection(false);
                panel.setCanCreateDirectories(false);
                if let Some(dir) = initial_dir {
                    let ns_dir = NSString::from_str(&dir.to_string_lossy());
                    let dir_url = NSURL::fileURLWithPath(&ns_dir);
                    panel.setDirectoryURL(Some(&dir_url));
                }

                if panel.runModal() == NSModalResponseOK {
                    Ok(panel
                        .URL()
                        .and_then(|url| url.path())
                        .map(|path| path.to_string()))
                } else {
                    Ok(None)
                }
            });
            let _ = tx.send(result);
        })
        .map_err(|e| format!("Failed to dispatch folder picker: {e:?}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .map_err(|e| format!("Failed to receive folder picker result: {e:?}"))?
    })
    .await
    .map_err(|e| format!("Folder picker task failed: {e}"))?
}

#[tauri::command]
pub async fn move_to_trash(paths: Vec<String>) -> Result<TrashResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut trashed = Vec::new();
        let mut failed = Vec::new();
        for path in paths {
            match trash_single_path(&path) {
                Ok(()) => trashed.push(path),
                Err(error) => failed.push(TrashFailure { path, error }),
            }
        }
        TrashResult { trashed, failed }
    })
    .await
    .map_err(|e| format!("Trash task failed: {e}"))
}

#[tauri::command]
pub async fn open_in_terminal(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir_path = resolve_terminal_directory(Path::new(&path))?;
        let app_name = detect_preferred_terminal();
        launch_open_app(app_name, &dir_path)
    })
    .await
    .map_err(|e| format!("Open in terminal task failed: {e}"))?
}

#[tauri::command]
pub async fn open_in_editor(path: String, editor: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if path.trim().is_empty() {
            return Err("Path cannot be empty".to_string());
        }
        let target = Path::new(&path);
        if !target.exists() {
            return Err(format!("Path does not exist: {path}"));
        }
        let app_name = match editor {
            Some(id) => map_editor_id(&id)
                .ok_or_else(|| format!("Unsupported editor identifier: {id}"))?,
            None => detect_preferred_editor()
                .ok_or_else(|| "No supported editor found in /Applications".to_string())?,
        };
        launch_open_app(app_name, target)
    })
    .await
    .map_err(|e| format!("Open in editor task failed: {e}"))?
}

#[tauri::command]
pub async fn get_available_editors() -> Vec<EditorInfo> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut result = Vec::new();
        for (id, name, app_path) in EDITORS {
            if Path::new(app_path).exists() {
                result.push(EditorInfo {
                    id: (*id).to_string(),
                    name: (*name).to_string(),
                    kind: "editor".to_string(),
                });
            }
        }
        for (id, name, app_path) in TERMINALS {
            if Path::new(app_path).exists() {
                result.push(EditorInfo {
                    id: (*id).to_string(),
                    name: (*name).to_string(),
                    kind: "terminal".to_string(),
                });
            }
        }
        result
    })
    .await
    .unwrap_or_default()
}

pub(crate) fn find_app_bundle_path(exe_path: &Path) -> Option<PathBuf> {
    exe_path
        .ancestors()
        .find(|ancestor| {
            ancestor
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
        })
        .map(Path::to_path_buf)
}

#[tauri::command]
pub async fn get_app_bundle_path() -> Option<String> {
    let exe_path = std::env::current_exe().ok()?;
    find_app_bundle_path(&exe_path)
        .filter(|path| path.is_dir())
        .map(|path| path.to_string_lossy().into_owned())
}

fn push_scope_if_exists(
    scopes: &mut Vec<QuickScopeInfo>,
    id: &str,
    label: &str,
    kind: &str,
    candidates: &[PathBuf],
) {
    if let Some(found) = candidates.iter().find(|path| path.is_dir()) {
        scopes.push(QuickScopeInfo {
            id: id.to_string(),
            label: label.to_string(),
            path: found.to_string_lossy().into_owned(),
            kind: kind.to_string(),
        });
    }
}

pub(crate) fn collect_quick_scopes(
    home: Option<&Path>,
    applications_dir: &Path,
) -> Vec<QuickScopeInfo> {
    let mut scopes = Vec::new();
    if let Some(home) = home {
        push_scope_if_exists(
            &mut scopes,
            "desktop",
            "桌面",
            "desktop",
            &[home.join("Desktop")],
        );
        push_scope_if_exists(
            &mut scopes,
            "downloads",
            "下载",
            "downloads",
            &[home.join("Downloads")],
        );
        push_scope_if_exists(
            &mut scopes,
            "documents",
            "文稿",
            "documents",
            &[home.join("Documents")],
        );
        push_scope_if_exists(
            &mut scopes,
            "wechat",
            "微信文件",
            "wechat",
            &[
                home.join("Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files"),
                home.join(
                    "Library/Containers/com.tencent.xinWeChat/Data/Library/Application Support/com.tencent.xinWeChat",
                ),
            ],
        );
        push_scope_if_exists(
            &mut scopes,
            "wecom",
            "企业微信",
            "wecom",
            &[home.join("Library/Containers/com.tencent.WeWorkMac/Data/Documents/Profiles")],
        );
        push_scope_if_exists(
            &mut scopes,
            "feishu",
            "飞书文件",
            "feishu",
            &[
                home.join("Library/Application Support/LarkShell"),
                home.join("Downloads/Lark"),
            ],
        );
    }

    push_scope_if_exists(
        &mut scopes,
        "applications",
        "应用程序",
        "applications",
        &[applications_dir.to_path_buf()],
    );

    scopes
}

#[tauri::command]
pub async fn get_quick_scopes() -> Vec<QuickScopeInfo> {
    tauri::async_runtime::spawn_blocking(|| {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        collect_quick_scopes(home.as_deref(), Path::new("/Applications"))
    })
    .await
    .unwrap_or_default()
}

fn run_open_url(url: &str) -> Result<(), String> {
    let status = Command::new("open")
        .arg(url)
        .status()
        .map_err(|e| format!("Failed to invoke open for {url}: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("open exited with status {status} for {url}"))
    }
}

pub(crate) fn select_fda_settings_url(has_modern_extension: bool) -> &'static str {
    if has_modern_extension {
        FDA_SETTINGS_URL
    } else {
        FDA_LEGACY_URL
    }
}

#[tauri::command]
pub async fn open_full_disk_access_settings() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        let url = select_fda_settings_url(Path::new(FDA_MODERN_EXTENSION_PATH).exists());
        run_open_url(url)?;
        if url == FDA_SETTINGS_URL {
            std::thread::sleep(Duration::from_millis(FDA_REOPEN_DELAY_MS));
            let _ = run_open_url(FDA_SETTINGS_URL);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Open Full Disk Access settings task failed: {e}"))?
}

pub(crate) fn is_cloud_placeholder_path(path: &Path) -> bool {
    let raw = path.to_string_lossy().to_ascii_lowercase();
    CLOUD_PLACEHOLDER_SEGMENTS
        .iter()
        .any(|segment| raw.contains(segment))
}

#[cfg(target_os = "macos")]
fn is_dataless_file(meta: &std::fs::Metadata) -> bool {
    use std::os::macos::fs::MetadataExt as MacMetadataExt;
    meta.st_flags() & SF_DATALESS != 0
}

#[cfg(not(target_os = "macos"))]
fn is_dataless_file(_meta: &std::fs::Metadata) -> bool {
    false
}

fn read_single_file_for_ai_context(raw_path: &str, max_bytes: usize) -> Option<AiFileSnippet> {
    if raw_path.trim().is_empty() {
        return None;
    }
    let path = Path::new(raw_path);
    if !path.is_absolute() || is_cloud_placeholder_path(path) {
        return None;
    }

    let canonical_path = std::fs::canonicalize(path).ok()?;
    if is_cloud_placeholder_path(&canonical_path) {
        return None;
    }

    let pre_meta = std::fs::symlink_metadata(&canonical_path).ok()?;
    if !pre_meta.file_type().is_file() || is_dataless_file(&pre_meta) {
        return None;
    }

    let mut open_opts = std::fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(O_NONBLOCK);
    }
    let mut file = open_opts.open(&canonical_path).ok()?;
    let opened_meta = file.metadata().ok()?;
    if !opened_meta.is_file() || is_dataless_file(&opened_meta) {
        return None;
    }

    let mut buf = Vec::with_capacity(max_bytes.saturating_add(1).min(65_537));
    file.by_ref()
        .take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .ok()?;

    if buf.contains(&0) {
        return None;
    }

    let truncated = buf.len() > max_bytes;
    let content = if truncated {
        let slice = &buf[..max_bytes];
        match std::str::from_utf8(slice) {
            Ok(text) => text.to_string(),
            Err(err) if err.error_len().is_none() => {
                std::str::from_utf8(&slice[..err.valid_up_to()])
                    .ok()?
                    .to_string()
            }
            Err(_) => return None,
        }
    } else {
        String::from_utf8(buf).ok()?
    };

    Some(AiFileSnippet {
        path: raw_path.to_string(),
        content,
        truncated,
    })
}

pub(crate) fn read_files_for_ai_context_sync(
    paths: &[String],
    max_bytes_per_file: Option<usize>,
) -> Vec<AiFileSnippet> {
    let limit = max_bytes_per_file
        .unwrap_or(DEFAULT_AI_FILE_MAX_BYTES)
        .clamp(MIN_AI_FILE_MAX_BYTES, MAX_AI_FILE_MAX_BYTES);

    paths
        .iter()
        .take(MAX_AI_CONTEXT_FILES)
        .filter_map(|path| read_single_file_for_ai_context(path, limit))
        .collect()
}

#[tauri::command]
pub async fn read_files_for_ai_context(
    paths: Vec<String>,
    max_bytes_per_file: Option<usize>,
) -> Result<Vec<AiFileSnippet>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_files_for_ai_context_sync(&paths, max_bytes_per_file)
    })
    .await
    .map_err(|e| format!("Read files for AI context task failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let unique = format!(
                "velo-trash-test-{}-{}-{}",
                label,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            );
            let dir = std::env::temp_dir().join(unique);
            std::fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn rejects_empty_relative_parent_dir_and_protected_trash_paths() {
        assert!(validate_trash_path("").is_err());
        assert!(validate_trash_path("   ").is_err());
        assert!(validate_trash_path("relative/path").is_err());
        assert!(validate_trash_path("/").is_err());
        assert!(validate_trash_path("/.").is_err());
        assert!(validate_trash_path("/System").is_err());
        assert!(validate_trash_path("/System/").is_err());
        assert!(validate_trash_path("/SYSTEM").is_err());
        assert!(validate_trash_path("/Applications").is_err());
        assert!(validate_trash_path("/applications").is_err());
        assert!(validate_trash_path("/Users").is_err());
        assert!(validate_trash_path("/users").is_err());
        assert!(validate_trash_path("/Volumes").is_err());
        assert!(validate_trash_path("/volumes").is_err());
        assert!(validate_trash_path("/Library").is_err());
        assert!(validate_trash_path("/private").is_err());
        assert!(validate_trash_path("/bin").is_err());
        assert!(validate_trash_path("/sbin").is_err());
        assert!(validate_trash_path("/usr").is_err());
        assert!(validate_trash_path("/etc").is_err());
        assert!(validate_trash_path("/var").is_err());
        assert!(validate_trash_path("/Users/./").is_err());
        assert!(validate_trash_path("/Applications/foo/..").is_err());
        assert!(validate_trash_path("/tmp/foo/../bar").is_err());
        assert!(is_direct_volume_mount(Path::new("/Volumes/Macintosh HD")));
        assert!(is_direct_volume_mount(Path::new("/volumes/External")));
        assert!(!is_direct_volume_mount(Path::new(
            "/Volumes/External/folder"
        )));

        if Path::new("/Volumes/Macintosh HD").symlink_metadata().is_ok() {
            let err = validate_trash_path("/Volumes/Macintosh HD").unwrap_err();
            assert!(
                err.contains("protected"),
                "expected protected error for volume mount, got: {err}"
            );
        }

        if let Some(home) = std::env::var_os("HOME") {
            let home_path = PathBuf::from(home);
            if home_path.symlink_metadata().is_ok() {
                let err = validate_trash_path(&home_path.to_string_lossy()).unwrap_err();
                assert!(
                    err.contains("protected"),
                    "expected protected error for HOME, got: {err}"
                );
                let lower_home = home_path.to_string_lossy().to_lowercase();
                if Path::new(&lower_home).symlink_metadata().is_ok() {
                    let err = validate_trash_path(&lower_home).unwrap_err();
                    assert!(
                        err.contains("protected"),
                        "expected protected error for lowercase HOME, got: {err}"
                    );
                }
            }
        }
    }

    #[test]
    fn allows_regular_file_and_symlink_in_tempdir_without_following_target() {
        let dir = TempDirGuard::new("allow");
        let file = dir.0.join("sample.txt");
        std::fs::write(&file, "hello").expect("write temp file");
        let link = dir.0.join("link_to_users");
        std::os::unix::fs::symlink("/Users", &link).expect("create symlink");

        let canonical_dir = std::fs::canonicalize(&dir.0).expect("canonicalize tempdir");
        let validated_file = validate_trash_path(&file.to_string_lossy())
            .expect("normal temp file should be allowed");
        assert_eq!(validated_file, canonical_dir.join("sample.txt"));

        let validated_link = validate_trash_path(&link.to_string_lossy())
            .expect("symlink in tempdir pointing to protected dir should validate symlink itself");
        assert_eq!(validated_link, canonical_dir.join("link_to_users"));
    }

    #[test]
    fn resolves_terminal_directory_for_dir_and_file() {
        let temp_dir = std::env::temp_dir();
        assert_eq!(
            resolve_terminal_directory(&temp_dir).unwrap(),
            temp_dir
        );

        let cargo_toml = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert_eq!(
            resolve_terminal_directory(&cargo_toml).unwrap(),
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        );

        assert!(resolve_terminal_directory(Path::new("/nonexistent/velo/path")).is_err());
    }

    #[test]
    fn resolves_initial_directory_only_for_existing_dirs() {
        let temp_dir = std::env::temp_dir();
        assert_eq!(
            resolve_initial_directory(Some(&temp_dir.to_string_lossy())),
            Some(temp_dir)
        );
        assert_eq!(resolve_initial_directory(None), None);
        assert_eq!(resolve_initial_directory(Some("   ")), None);
        assert_eq!(
            resolve_initial_directory(Some("/nonexistent/velo/folder")),
            None
        );
        assert_eq!(resolve_initial_directory(Some("~someone/Documents")), None);

        let cargo_toml = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert_eq!(
            resolve_initial_directory(Some(&cargo_toml.to_string_lossy())),
            None
        );

        if let Some(home) = std::env::var_os("HOME") {
            let home_path = PathBuf::from(home);
            if home_path.is_dir() {
                assert_eq!(resolve_initial_directory(Some("~")), Some(home_path));
            }
        }
    }

    #[test]
    fn maps_known_editor_ids_case_insensitively() {
        assert_eq!(map_editor_id("cursor"), Some("Cursor"));
        assert_eq!(map_editor_id("VSCODE"), Some("Visual Studio Code"));
        assert_eq!(map_editor_id(" zed "), Some("Zed"));
        assert_eq!(map_editor_id("xcode"), Some("Xcode"));
        assert_eq!(map_editor_id("sublime"), Some("Sublime Text"));
        assert_eq!(map_editor_id("vim"), None);
        assert_eq!(map_editor_id(""), None);
    }

    #[test]
    fn finds_enclosing_app_bundle_path_and_returns_none_for_dev_binary() {
        assert_eq!(
            find_app_bundle_path(Path::new("/Applications/Velo.app/Contents/MacOS/Velo")),
            Some(PathBuf::from("/Applications/Velo.app"))
        );
        assert_eq!(
            find_app_bundle_path(Path::new(
                "/Users/dev/target/debug/cardinal"
            )),
            None
        );
        assert_eq!(
            find_app_bundle_path(Path::new("/Users/dev/Applications/MyApp.APP/Contents/MacOS/app")),
            Some(PathBuf::from("/Users/dev/Applications/MyApp.APP"))
        );
    }

    #[test]
    fn collects_only_existing_quick_scopes_with_wechat_fallback() {
        let temp = TempDirGuard::new("quick-scopes");
        let fake_home = temp.0.join("home");
        let fake_apps = temp.0.join("Applications");
        std::fs::create_dir_all(fake_home.join("Desktop")).unwrap();
        let wechat_legacy = fake_home.join(
            "Library/Containers/com.tencent.xinWeChat/Data/Library/Application Support/com.tencent.xinWeChat",
        );
        std::fs::create_dir_all(&wechat_legacy).unwrap();
        std::fs::create_dir_all(&fake_apps).unwrap();

        let scopes = collect_quick_scopes(Some(&fake_home), &fake_apps);
        let ids: Vec<&str> = scopes.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["desktop", "wechat", "applications"]);
        assert_eq!(scopes[0].label, "桌面");
        assert_eq!(scopes[1].label, "微信文件");
        assert_eq!(scopes[1].path, wechat_legacy.to_string_lossy());
        assert_eq!(scopes[2].label, "应用程序");

        // Primary xwechat_files takes precedence over legacy path
        let wechat_new =
            fake_home.join("Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files");
        std::fs::create_dir_all(&wechat_new).unwrap();
        let scopes_new = collect_quick_scopes(Some(&fake_home), &fake_apps);
        let wechat_scope = scopes_new.iter().find(|s| s.id == "wechat").unwrap();
        assert_eq!(wechat_scope.path, wechat_new.to_string_lossy());
    }

    #[test]
    fn validates_full_disk_access_settings_urls() {
        assert_eq!(
            FDA_SETTINGS_URL,
            "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles"
        );
        assert_eq!(
            FDA_LEGACY_URL,
            "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        );
        assert_eq!(select_fda_settings_url(true), FDA_SETTINGS_URL);
        assert_eq!(select_fda_settings_url(false), FDA_LEGACY_URL);
        assert!(FDA_SETTINGS_URL.starts_with("x-apple.systempreferences:"));
        assert!(FDA_SETTINGS_URL.ends_with("?Privacy_AllFiles"));
        assert!(FDA_LEGACY_URL.starts_with("x-apple.systempreferences:"));
        assert!(FDA_LEGACY_URL.ends_with("?Privacy_AllFiles"));
    }

    #[test]
    fn cloud_placeholder_check_is_case_insensitive_and_blocks_symlinked_parent() {
        assert!(is_cloud_placeholder_path(Path::new(
            "/Users/alice/library/cloudstorage/iCloud/a.txt"
        )));
        assert!(is_cloud_placeholder_path(Path::new(
            "/Users/alice/LIBRARY/CLOUDSTORAGE/Box/b.txt"
        )));
        assert!(is_cloud_placeholder_path(Path::new(
            "/Users/alice/mobile documents/com~apple~CloudDocs/c.txt"
        )));
        assert!(is_cloud_placeholder_path(Path::new(
            "/Users/alice/MOBILE DOCUMENTS/d.txt"
        )));
        assert!(!is_cloud_placeholder_path(Path::new(
            "/Users/alice/Documents/local.txt"
        )));

        let temp = TempDirGuard::new("ai-ctx-cloud-parent");
        let cloud_dir = temp.0.join("Library/CloudStorage/iCloud");
        std::fs::create_dir_all(&cloud_dir).unwrap();
        let cloud_file = cloud_dir.join("secret.txt");
        std::fs::write(&cloud_file, "should skip").unwrap();

        let parent_link = temp.0.join("local_alias");
        std::os::unix::fs::symlink(&cloud_dir, &parent_link).unwrap();
        let through_parent_link = parent_link.join("secret.txt");

        let snippets = read_files_for_ai_context_sync(
            &[through_parent_link.to_string_lossy().into_owned()],
            None,
        );
        assert!(snippets.is_empty());
    }

    #[test]
    fn read_files_for_ai_context_reads_text_and_handles_truncation() {
        let temp = TempDirGuard::new("ai-ctx-text");
        let short_file = temp.0.join("short.rs");
        std::fs::write(&short_file, "fn main() {}\n").unwrap();

        // Write > 512 bytes with a multi-byte UTF-8 character straddling the 512-byte boundary
        let long_file = temp.0.join("long.txt");
        let mut long_content = "a".repeat(511);
        long_content.push('中'); // 3 bytes: offsets 511..514
        long_content.push_str("tail");
        std::fs::write(&long_file, &long_content).unwrap();

        let paths = vec![
            short_file.to_string_lossy().into_owned(),
            long_file.to_string_lossy().into_owned(),
        ];
        // Request below minimum clamp (100 -> clamped to 512)
        let snippets = read_files_for_ai_context_sync(&paths, Some(100));
        assert_eq!(snippets.len(), 2);

        assert_eq!(snippets[0].content, "fn main() {}\n");
        assert!(!snippets[0].truncated);

        assert!(snippets[1].truncated);
        assert_eq!(snippets[1].content.len(), 511);
        assert!(snippets[1].content.chars().all(|c| c == 'a'));
    }

    #[test]
    fn read_files_for_ai_context_skips_binary_dir_fifo_and_cloud_paths() {
        let temp = TempDirGuard::new("ai-ctx-skip");
        let good_file = temp.0.join("ok.txt");
        std::fs::write(&good_file, "clean utf8").unwrap();

        let binary_file = temp.0.join("blob.bin");
        std::fs::write(&binary_file, b"hello\0world").unwrap();

        let invalid_utf8_file = temp.0.join("latin1.txt");
        std::fs::write(&invalid_utf8_file, b"bad\xff\xfebytes").unwrap();

        let subdir = temp.0.join("folder");
        std::fs::create_dir(&subdir).unwrap();

        let fifo_path = temp.0.join("pipe.fifo");
        let status = Command::new("mkfifo")
            .arg(&fifo_path)
            .status()
            .expect("mkfifo should succeed on macOS");
        assert!(status.success());

        let cloud_dir = temp.0.join("Library/CloudStorage/iCloud");
        std::fs::create_dir_all(&cloud_dir).unwrap();
        let cloud_file = cloud_dir.join("note.txt");
        std::fs::write(&cloud_file, "should skip").unwrap();

        let mobile_dir = temp.0.join("Mobile Documents/com~apple~CloudDocs");
        std::fs::create_dir_all(&mobile_dir).unwrap();
        let mobile_file = mobile_dir.join("doc.txt");
        std::fs::write(&mobile_file, "should skip").unwrap();

        let symlink_to_good = temp.0.join("link_good.txt");
        std::os::unix::fs::symlink(&good_file, &symlink_to_good).unwrap();

        let symlink_to_cloud = temp.0.join("link_cloud.txt");
        std::os::unix::fs::symlink(&cloud_file, &symlink_to_cloud).unwrap();

        let symlink_to_dir = temp.0.join("link_dir");
        std::os::unix::fs::symlink(&subdir, &symlink_to_dir).unwrap();

        let paths = vec![
            binary_file.to_string_lossy().into_owned(),
            invalid_utf8_file.to_string_lossy().into_owned(),
            subdir.to_string_lossy().into_owned(),
            fifo_path.to_string_lossy().into_owned(),
            cloud_file.to_string_lossy().into_owned(),
            mobile_file.to_string_lossy().into_owned(),
            symlink_to_cloud.to_string_lossy().into_owned(),
            symlink_to_dir.to_string_lossy().into_owned(),
            good_file.to_string_lossy().into_owned(),
            symlink_to_good.to_string_lossy().into_owned(),
        ];

        let snippets = read_files_for_ai_context_sync(&paths, None);
        let returned_paths: Vec<&str> = snippets.iter().map(|s| s.path.as_str()).collect();
        assert_eq!(
            returned_paths,
            vec![
                good_file.to_string_lossy().as_ref(),
                symlink_to_good.to_string_lossy().as_ref(),
            ]
        );
        assert!(is_cloud_placeholder_path(&cloud_file));
        assert!(is_cloud_placeholder_path(&mobile_file));
    }

    #[test]
    fn read_files_for_ai_context_caps_at_ten_paths() {
        let temp = TempDirGuard::new("ai-ctx-cap");
        let mut paths = Vec::new();
        for i in 0..15 {
            let file = temp.0.join(format!("f{i}.txt"));
            std::fs::write(&file, format!("content-{i}")).unwrap();
            paths.push(file.to_string_lossy().into_owned());
        }

        let snippets = read_files_for_ai_context_sync(&paths, Some(1024));
        assert_eq!(snippets.len(), MAX_AI_CONTEXT_FILES);
        assert_eq!(snippets[0].content, "content-0");
        assert_eq!(snippets[9].content, "content-9");
    }
}
