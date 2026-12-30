use crossbeam_channel::bounded;
use objc2::{AnyThread, MainThreadMarker};
use objc2_app_kit::{
    NSImage, NSModalResponseOK, NSOpenPanel, NSPasteboard, NSPasteboardTypePNG,
    NSPasteboardTypeTIFF,
};
use objc2_foundation::{NSData, NSFileManager, NSString, NSURL};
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
const MAX_COPY_IMAGE_BYTES: u64 = 50 * 1024 * 1024;
const ALLOWED_IMAGE_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "tif", "heic", "heif", "ico", "icns",
    "avif",
];
const CLOUD_PLACEHOLDER_SEGMENTS: &[&str] = &["library/cloudstorage", "mobile documents"];
#[cfg(target_os = "macos")]
const O_NONBLOCK: i32 = 0x0004;
#[cfg(target_os = "macos")]
const SF_DATALESS: u32 = 0x4000_0000;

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

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CodeSignInfo {
    pub is_adhoc: bool,
    pub identity: Option<String>,
    pub team_id: Option<String>,
    pub bundle_path: Option<String>,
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

pub(crate) fn parse_codesign_output(output: &str) -> (bool, Option<String>, Option<String>) {
    let mut has_adhoc_signature = false;
    let mut identity: Option<String> = None;
    let mut team_id: Option<String> = None;

    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(value) = trimmed.strip_prefix("Signature=") {
            if value.trim() == "adhoc" {
                has_adhoc_signature = true;
            }
        } else if identity.is_none()
            && let Some(value) = trimmed.strip_prefix("Authority=")
        {
            let val = value.trim();
            if !val.is_empty() {
                identity = Some(val.to_string());
            }
        } else if team_id.is_none()
            && let Some(value) = trimmed.strip_prefix("TeamIdentifier=")
        {
            let val = value.trim();
            if !val.is_empty() && val != "not set" {
                team_id = Some(val.to_string());
            }
        }
    }

    let is_adhoc = has_adhoc_signature || identity.is_none();
    (is_adhoc, identity, team_id)
}

#[tauri::command]
pub async fn get_code_sign_info() -> CodeSignInfo {
    tauri::async_runtime::spawn_blocking(|| {
        let bundle_path = std::env::current_exe()
            .ok()
            .and_then(|exe| find_app_bundle_path(&exe))
            .filter(|path| path.is_dir());

        let Some(bundle) = bundle_path else {
            return CodeSignInfo {
                is_adhoc: true,
                identity: None,
                team_id: None,
                bundle_path: None,
            };
        };

        let bundle_str = bundle.to_string_lossy().into_owned();
        let Ok(output) = Command::new("codesign")
            .arg("-dv")
            .arg("--verbose=2")
            .arg(&bundle)
            .output()
        else {
            return CodeSignInfo {
                is_adhoc: true,
                identity: None,
                team_id: None,
                bundle_path: Some(bundle_str),
            };
        };

        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let (is_adhoc, identity, team_id) = parse_codesign_output(&combined);
        CodeSignInfo {
            is_adhoc,
            identity,
            team_id,
            bundle_path: Some(bundle_str),
        }
    })
    .await
    .unwrap_or(CodeSignInfo {
        is_adhoc: true,
        identity: None,
        team_id: None,
        bundle_path: None,
    })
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
pub(crate) fn is_dataless_file(meta: &std::fs::Metadata) -> bool {
    use std::os::macos::fs::MetadataExt as MacMetadataExt;
    meta.st_flags() & SF_DATALESS != 0
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn is_dataless_file(_meta: &std::fs::Metadata) -> bool {
    false
}

pub(crate) fn validate_copy_image_path(raw_path: &str) -> Result<(PathBuf, bool), String> {
    if raw_path.trim().is_empty() {
        return Err("Image path cannot be empty".to_string());
    }
    let path = Path::new(raw_path);
    if !path.is_absolute() {
        return Err(format!("Image path must be absolute: {raw_path}"));
    }
    if is_cloud_placeholder_path(path) {
        return Err(format!(
            "Refusing to read cloud placeholder path: {raw_path}"
        ));
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .ok_or_else(|| format!("Unsupported image file type: {raw_path}"))?;
    if !ALLOWED_IMAGE_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!("Unsupported image extension '.{ext}': {raw_path}"));
    }

    let canonical_path = std::fs::canonicalize(path)
        .map_err(|e| format!("Image path cannot be resolved: {raw_path} ({e})"))?;
    if is_cloud_placeholder_path(&canonical_path) {
        return Err(format!(
            "Refusing to read cloud placeholder path: {raw_path}"
        ));
    }

    let meta = std::fs::symlink_metadata(&canonical_path)
        .map_err(|e| format!("Image metadata unavailable: {raw_path} ({e})"))?;
    if !meta.file_type().is_file() {
        return Err(format!("Path is not a regular file: {raw_path}"));
    }
    if is_dataless_file(&meta) {
        return Err(format!(
            "Refusing to download dataless cloud file: {raw_path}"
        ));
    }
    if meta.len() > MAX_COPY_IMAGE_BYTES {
        return Err(format!(
            "Image exceeds 50 MiB limit ({} bytes): {raw_path}",
            meta.len()
        ));
    }

    Ok((canonical_path, ext == "png"))
}

fn read_image_bytes_bounded(canonical_path: &Path) -> Result<Vec<u8>, String> {
    let mut open_opts = std::fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(O_NONBLOCK);
    }
    let mut file = open_opts
        .open(canonical_path)
        .map_err(|e| format!("Failed to open image file: {e}"))?;
    let opened_meta = file
        .metadata()
        .map_err(|e| format!("Failed to inspect opened image file: {e}"))?;
    if !opened_meta.is_file() {
        return Err("Opened image path is not a regular file".to_string());
    }
    if is_dataless_file(&opened_meta) {
        return Err("Refusing to download dataless cloud image".to_string());
    }
    if opened_meta.len() > MAX_COPY_IMAGE_BYTES {
        return Err("Image exceeds 50 MiB limit".to_string());
    }

    let mut bytes = Vec::with_capacity((opened_meta.len() as usize).min(4 * 1024 * 1024));
    file.by_ref()
        .take(MAX_COPY_IMAGE_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read image bytes: {e}"))?;
    if bytes.len() as u64 > MAX_COPY_IMAGE_BYTES {
        return Err("Image exceeds 50 MiB limit".to_string());
    }
    if bytes.is_empty() {
        return Err("Image file is empty".to_string());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn copy_image_to_clipboard(
    app_handle: tauri::AppHandle,
    path: String,
) -> Result<(), String> {
    let (bytes, is_png) = tauri::async_runtime::spawn_blocking(move || {
        let (canonical_path, is_png) = validate_copy_image_path(&path)?;
        let bytes = read_image_bytes_bounded(&canonical_path)?;
        Ok::<_, String>((bytes, is_png))
    })
    .await
    .map_err(|e| format!("Read image task failed: {e}"))??;

    let (tx, rx) = bounded::<Result<(), String>>(1);
    app_handle
        .run_on_main_thread(move || {
            let res = objc2::rc::autoreleasepool(|_| unsafe {
                let ns_data = NSData::from_vec(bytes);
                let Some(image) = NSImage::initWithData(NSImage::alloc(), &ns_data) else {
                    return Err("Failed to decode image data".to_string());
                };
                let Some(tiff_data) = image.TIFFRepresentation() else {
                    return Err("Failed to encode image as TIFF".to_string());
                };
                let pasteboard = NSPasteboard::generalPasteboard();
                pasteboard.clearContents();
                if !pasteboard.setData_forType(Some(&tiff_data), NSPasteboardTypeTIFF) {
                    return Err("Failed to write TIFF image to pasteboard".to_string());
                }
                if is_png {
                    let _ = pasteboard.setData_forType(Some(&ns_data), NSPasteboardTypePNG);
                }
                Ok(())
            });
            let _ = tx.send(res);
        })
        .map_err(|e| format!("Failed to dispatch clipboard image copy: {e:?}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .map_err(|e| format!("Failed to receive clipboard image copy result: {e:?}"))?
    })
    .await
    .map_err(|e| format!("Clipboard image copy task failed: {e}"))?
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
    fn parses_codesign_output_for_adhoc_developer_id_and_self_signed() {
        let adhoc = "\
Executable=/Applications/Velo.app/Contents/MacOS/Velo
Identifier=com.velo.search
Format=app bundle with Mach-O thin (arm64)
CodeDirectory v=20400 size=1234 flags=0x2(adhoc) hashes=32+2 location=embedded
Signature=adhoc
TeamIdentifier=not set
";
        assert_eq!(parse_codesign_output(adhoc), (true, None, None));

        let dev_id = "\
Executable=/Applications/Velo.app/Contents/MacOS/Velo
Identifier=com.velo.search
Signature size=9051
Authority=Developer ID Application: Example Studio (ABCDE12345)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
TeamIdentifier=ABCDE12345
";
        assert_eq!(
            parse_codesign_output(dev_id),
            (
                false,
                Some("Developer ID Application: Example Studio (ABCDE12345)".to_string()),
                Some("ABCDE12345".to_string()),
            )
        );

        let local_self_signed = "\
Executable=/Applications/Velo.app/Contents/MacOS/Velo
Authority=Velo Local Sign
TeamIdentifier=not set
";
        assert_eq!(
            parse_codesign_output(local_self_signed),
            (false, Some("Velo Local Sign".to_string()), None)
        );

        let missing_authority = "\
Executable=/Applications/Velo.app/Contents/MacOS/Velo
TeamIdentifier=ABCDE12345
";
        assert_eq!(
            parse_codesign_output(missing_authority),
            (true, None, Some("ABCDE12345".to_string()))
        );

        assert_eq!(parse_codesign_output(""), (true, None, None));

        let adhoc_with_authority = "\
Signature=adhoc
Authority=Should Still Flag Adhoc
TeamIdentifier=not set
";
        assert_eq!(
            parse_codesign_output(adhoc_with_authority),
            (true, Some("Should Still Flag Adhoc".to_string()), None)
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
    fn validate_copy_image_path_enforces_ext_cloud_dir_and_size() {
        let temp = TempDirGuard::new("copy-image");
        let png_file = temp.0.join("shot.PNG");
        std::fs::write(&png_file, b"png-bytes").unwrap();
        let jpg_file = temp.0.join("photo.jpg");
        std::fs::write(&jpg_file, b"jpg-bytes").unwrap();
        let txt_file = temp.0.join("notes.txt");
        std::fs::write(&txt_file, b"text").unwrap();
        let subdir = temp.0.join("folder.png");
        std::fs::create_dir(&subdir).unwrap();
        let cloud_dir = temp.0.join("Library/CloudStorage/iCloud");
        std::fs::create_dir_all(&cloud_dir).unwrap();
        let cloud_img = cloud_dir.join("cloud.png");
        std::fs::write(&cloud_img, b"cloud").unwrap();
        let symlink_to_cloud = temp.0.join("alias.png");
        std::os::unix::fs::symlink(&cloud_img, &symlink_to_cloud).unwrap();

        let (resolved_png, is_png) =
            validate_copy_image_path(&png_file.to_string_lossy()).expect("png valid");
        assert!(is_png);
        assert_eq!(resolved_png, std::fs::canonicalize(&png_file).unwrap());

        let (_, is_jpg_png) =
            validate_copy_image_path(&jpg_file.to_string_lossy()).expect("jpg valid");
        assert!(!is_jpg_png);

        assert!(validate_copy_image_path("").is_err());
        assert!(validate_copy_image_path("relative/shot.png").is_err());
        assert!(validate_copy_image_path(&txt_file.to_string_lossy()).is_err());
        assert!(validate_copy_image_path(&subdir.to_string_lossy()).is_err());
        assert!(validate_copy_image_path(&cloud_img.to_string_lossy()).is_err());
        assert!(validate_copy_image_path(&symlink_to_cloud.to_string_lossy()).is_err());
        assert!(validate_copy_image_path(&temp.0.join("missing.png").to_string_lossy()).is_err());

        // Cloud placeholder check helper remains intact
        assert!(is_cloud_placeholder_path(Path::new(
            "/Users/alice/library/cloudstorage/iCloud/a.txt"
        )));
        assert!(is_cloud_placeholder_path(Path::new(
            "/Users/alice/mobile documents/com~apple~CloudDocs/c.txt"
        )));
        assert!(!is_cloud_placeholder_path(Path::new(
            "/Users/alice/Documents/local.txt"
        )));
    }
}
