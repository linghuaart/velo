use crate::{
    DEFAULT_SYSTEM_IGNORE_PATH, LOGIC_START, LogicStartConfig,
    lifecycle::load_app_state,
    quicklook::{
        QuickLookItemInput, close_preview_panel, toggle_preview_panel, update_preview_panel,
    },
    search_activity,
    sort::{SortEntry, SortStatePayload, rank_entries_smart, sort_entries},
    window_controls::{
        activate_main_window_impl, hide_main_window_impl, set_layout_window_mode_impl,
        toggle_main_window_impl,
    },
};
use anyhow::{Result, anyhow};
use base64::{Engine as _, engine::general_purpose};
use camino::{Utf8Path as Path, Utf8PathBuf as PathBuf};
use crossbeam_channel::{Sender, bounded};
#[cfg(test)]
use fswalk::NodeFileType;
use objc2::{
    rc::{Retained, autoreleasepool},
    runtime::ProtocolObject,
};
use objc2_app_kit::{NSPasteboard, NSPasteboardItem, NSPasteboardTypeString, NSPasteboardWriting};
use objc2_foundation::{NSArray, NSString, NSURL};
use parking_lot::Mutex;
use search_cache::{
    SearchOptions, SearchOutcome, SearchQuery, SearchResultNode, SlabIndex, SlabNodeMetadata,
};
use search_cancel::CancellationToken;
use serde::{Deserialize, Serialize};
use std::{cell::LazyCell, process::Command, sync::Arc};
use tauri::{ActivationPolicy, AppHandle, State};
use tracing::{error, info, warn};

#[derive(Debug, Clone)]
pub struct WatchConfigUpdate {
    pub watch_root: String,
    pub ignore_paths: Vec<String>,
    pub include_paths: Vec<String>,
    pub scan_cancellation_token: CancellationToken,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptionsPayload {
    #[serde(default)]
    pub case_insensitive: bool,
    #[serde(default = "default_true")]
    pub pinyin_enabled: bool,
    #[serde(default)]
    pub clean_mode: bool,
}

impl Default for SearchOptionsPayload {
    fn default() -> Self {
        Self {
            case_insensitive: false,
            pinyin_enabled: true,
            clean_mode: false,
        }
    }
}

impl From<SearchOptionsPayload> for SearchOptions {
    fn from(
        SearchOptionsPayload {
            case_insensitive,
            pinyin_enabled,
            clean_mode,
        }: SearchOptionsPayload,
    ) -> Self {
        SearchOptions {
            case_insensitive,
            pinyin_enabled,
            clean_mode,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SearchJob {
    pub query: SearchQuery,
    pub options: SearchOptionsPayload,
    pub cancellation_token: CancellationToken,
    pub result_tx: Sender<Result<SearchOutcome>>,
}

#[derive(Debug, Clone)]
pub struct NodeInfoRequest {
    pub slab_indices: Vec<SlabIndex>,
    pub response_tx: Sender<Vec<SearchResultNode>>,
}

#[derive(Debug, Clone)]
pub struct ResultsSummaryRequest {
    pub total_count: usize,
    pub sampled: bool,
    pub slab_indices: Vec<SlabIndex>,
    pub response_tx: Sender<ResultsSummaryPayload>,
}

#[derive(Debug, Clone, Copy)]
pub struct RescanRequest {
    pub token: CancellationToken,
    pub cold_delete_db: bool,
}

#[derive(Default)]
pub(crate) struct SortedViewCache {
    slab_indices: Vec<SlabIndex>,
    nodes: Arc<Vec<SearchResultNode>>,
}

pub(crate) type SharedSortedViewCache = Arc<Mutex<Option<SortedViewCache>>>;

pub(crate) fn clear_sorted_view_cache(cache: &SharedSortedViewCache) {
    *cache.lock() = None;
}

pub(crate) fn validate_cold_delete_db_path(db_path: &std::path::Path) -> Result<(), String> {
    let is_velo_db = db_path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name == "velo.db");
    if !is_velo_db {
        return Err(format!(
            "Refusing to remove unexpected cache path: {}",
            db_path.display()
        ));
    }
    Ok(())
}

pub struct SearchState {
    search_tx: Sender<SearchJob>,
    node_info_tx: Sender<NodeInfoRequest>,
    summary_tx: Sender<ResultsSummaryRequest>,
    icon_viewport_tx: Sender<(u64, Vec<SlabIndex>)>,
    rescan_tx: Sender<RescanRequest>,
    watch_config_tx: Sender<WatchConfigUpdate>,
    sorted_view_cache: SharedSortedViewCache,
    pub(crate) update_window_state_tx: Sender<()>,
}

impl SearchState {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        search_tx: Sender<SearchJob>,
        node_info_tx: Sender<NodeInfoRequest>,
        summary_tx: Sender<ResultsSummaryRequest>,
        icon_viewport_tx: Sender<(u64, Vec<SlabIndex>)>,
        rescan_tx: Sender<RescanRequest>,
        watch_config_tx: Sender<WatchConfigUpdate>,
        sorted_view_cache: SharedSortedViewCache,
        update_window_state_tx: Sender<()>,
    ) -> Self {
        Self {
            search_tx,
            node_info_tx,
            summary_tx,
            icon_viewport_tx,
            rescan_tx,
            watch_config_tx,
            sorted_view_cache,
            update_window_state_tx,
        }
    }

    fn request_nodes(&self, slab_indices: Vec<SlabIndex>) -> Vec<SearchResultNode> {
        if slab_indices.is_empty() {
            return Vec::new();
        }

        let (response_tx, response_rx) = bounded::<Vec<SearchResultNode>>(1);
        if let Err(e) = self.node_info_tx.send(NodeInfoRequest {
            slab_indices,
            response_tx,
        }) {
            error!("Failed to send node info request: {e:?}");
            return Vec::new();
        }

        response_rx.recv().unwrap_or_else(|e| {
            error!("Failed to receive node info results: {e:?}");
            Vec::new()
        })
    }

    fn fetch_sorted_nodes(&self, slab_indices: &[SlabIndex]) -> Arc<Vec<SearchResultNode>> {
        if slab_indices.is_empty() {
            return Arc::new(Vec::new());
        }

        let mut cache_guard = self.sorted_view_cache.lock();
        if let Some(cached) = cache_guard
            .as_ref()
            .filter(|cache| cache.slab_indices == slab_indices)
            .map(|cache| Arc::clone(&cache.nodes))
        {
            return cached;
        }

        let nodes = Arc::new(self.request_nodes(slab_indices.to_vec()));
        *cache_guard = Some(SortedViewCache {
            slab_indices: slab_indices.to_vec(),
            nodes: Arc::clone(&nodes),
        });
        nodes
    }
}

/// Normalizes user-provided path input into an absolute path string.
///
/// Expands a leading `~` component using the current `HOME` directory and rejects
/// non-absolute paths (including relative paths and unsupported `~user` forms).
/// Returns `Some` absolute path string when valid, otherwise `None`.
fn normalize_path_input(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let path = Path::new(trimmed);
    let mut expanded = PathBuf::new();
    let home = LazyCell::new(|| {
        std::env::var_os("HOME").and_then(|h| h.to_string_lossy().into_owned().into())
    });

    for (index, component) in path.into_iter().enumerate() {
        if index == 0 && component == "~" {
            expanded.push(home.as_deref()?);
        } else {
            expanded.push(component);
        }
    }

    let resolved = expanded.into_string();
    if resolved.starts_with('/') {
        Some(resolved)
    } else {
        None
    }
}

pub(crate) fn normalize_watch_config(
    watch_root: &str,
    ignore_paths: Vec<String>,
    include_paths: Vec<String>,
    fallback_watch_root: Option<&str>,
) -> Option<(String, Vec<String>, Vec<String>)> {
    let watch_root = normalize_path_input(watch_root)
        .or_else(|| fallback_watch_root.and_then(normalize_path_input))?;
    let mut ignore_paths = ignore_paths
        .into_iter()
        .filter_map(|path| {
            let normalized = normalize_path_input(&path);
            if normalized.is_none() {
                warn!("Ignoring invalid ignore path: {path:?}");
            }
            normalized
        })
        .collect::<Vec<_>>();
    if !ignore_paths
        .iter()
        .any(|path| path == DEFAULT_SYSTEM_IGNORE_PATH)
    {
        ignore_paths.push(DEFAULT_SYSTEM_IGNORE_PATH.to_string());
    }
    let include_paths = include_paths
        .into_iter()
        .filter_map(|path| {
            let normalized = normalize_path_input(&path);
            if normalized.is_none() {
                warn!("Ignoring invalid include path: {path:?}");
            }
            normalized
        })
        .collect::<Vec<_>>();
    Some((watch_root, ignore_paths, include_paths))
}

#[derive(Serialize)]
pub struct NodeInfo {
    pub path: String,
    pub metadata: Option<NodeInfoMetadata>,
    pub icon: Option<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub results: Vec<SlabIndex>,
    pub highlights: Vec<String>,
    pub status_code: u8,
    pub noise_hidden_count: usize,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResultsSummaryPayload {
    pub total_count: usize,
    pub file_count: usize,
    pub dir_count: usize,
    pub known_size_bytes: u64,
    pub metadata_known_count: usize,
    pub sampled: bool,
}

impl SearchResponse {
    pub const OK: u8 = 0;
    pub const CANCELLED: u8 = 1;
}

#[derive(Serialize)]
pub struct NodeInfoMetadata {
    pub r#type: u8,
    pub size: i64,
    pub ctime: u32,
    pub mtime: u32,
}

impl NodeInfoMetadata {
    pub fn from_metadata(metadata: SlabNodeMetadata<'_>) -> Self {
        Self {
            r#type: metadata.r#type() as u8,
            size: metadata.size(),
            ctime: metadata.ctime().map(|x| x.get()).unwrap_or_default(),
            mtime: metadata.mtime().map(|x| x.get()).unwrap_or_default(),
        }
    }
}

#[tauri::command]
pub async fn close_quicklook(app_handle: AppHandle) {
    let app_handle_cloned = app_handle.clone();
    if let Err(e) = app_handle.run_on_main_thread(move || {
        close_preview_panel(app_handle_cloned);
    }) {
        error!("Failed to dispatch quicklook action: {e:?}");
    }
}

#[tauri::command]
pub async fn update_quicklook(app_handle: AppHandle, items: Vec<QuickLookItemInput>) {
    let app_handle_cloned = app_handle.clone();
    if let Err(e) = app_handle.run_on_main_thread(move || {
        update_preview_panel(app_handle_cloned, items);
    }) {
        error!("Failed to dispatch quicklook action: {e:?}");
    }
}

#[tauri::command]
pub async fn toggle_quicklook(app_handle: AppHandle, items: Vec<QuickLookItemInput>) {
    let app_handle_cloned = app_handle.clone();
    if let Err(e) = app_handle.run_on_main_thread(move || {
        toggle_preview_panel(app_handle_cloned, items);
    }) {
        error!("Failed to dispatch quicklook action: {e:?}");
    }
}

#[tauri::command]
pub async fn search(
    directory_query: Option<String>,
    query: Option<String>,
    options: Option<SearchOptionsPayload>,
    state: State<'_, SearchState>,
) -> Result<SearchResponse, String> {
    search_activity::note_search_activity();

    let options = options.unwrap_or_default();
    let cancellation_token = CancellationToken::new_search();
    let (result_tx, result_rx) = bounded(1);
    if let Err(e) = state.search_tx.send(SearchJob {
        query: SearchQuery {
            directory_query,
            query,
        },
        options,
        cancellation_token,
        result_tx,
    }) {
        error!("Failed to send search request: {e:?}");
        return Err(format!("Failed to send search request: {e:?}"));
    }

    match result_rx.recv() {
        Ok(res) => res,
        Err(e) => {
            error!("Failed to receive search result: {e:?}");
            return Err(format!("Failed to receive search result: {e:?}"));
        }
    }
    .map(
        |SearchOutcome {
             nodes,
             highlights,
             noise_hidden_count,
         }| {
            let (status_code, results) = match nodes {
                Some(list) => (SearchResponse::OK, list),
                None => {
                    let version = cancellation_token.version();
                    info!("Search {version} was cancelled");
                    (SearchResponse::CANCELLED, vec![])
                }
            };
            SearchResponse {
                results,
                highlights,
                status_code,
                noise_hidden_count,
            }
        },
    )
    .map_err(|e| format!("Failed to process search result: {e:?}"))
}

const MAX_RESULTS_SUMMARY_INSPECT: usize = 50_000;

#[cfg(test)]
fn summarize_result_nodes(total_count: usize, nodes: &[SearchResultNode]) -> ResultsSummaryPayload {
    let sampled = total_count > MAX_RESULTS_SUMMARY_INSPECT;
    let mut file_count = 0usize;
    let mut dir_count = 0usize;
    let mut known_size_bytes = 0u64;
    let mut metadata_known_count = 0usize;

    for node in nodes {
        if let Some(meta) = node.metadata.as_ref() {
            metadata_known_count += 1;
            if meta.r#type() == NodeFileType::Dir {
                dir_count += 1;
            } else {
                file_count += 1;
                let size = meta.size();
                if size > 0 {
                    known_size_bytes = known_size_bytes.saturating_add(size as u64);
                }
            }
        }
    }

    ResultsSummaryPayload {
        total_count,
        file_count,
        dir_count,
        known_size_bytes,
        metadata_known_count,
        sampled,
    }
}

#[tauri::command(async)]
pub fn get_results_summary(
    results: Vec<SlabIndex>,
    state: State<'_, SearchState>,
) -> ResultsSummaryPayload {
    let total_count = results.len();
    if total_count == 0 {
        return ResultsSummaryPayload::default();
    }

    let sampled = total_count > MAX_RESULTS_SUMMARY_INSPECT;
    let slab_indices = if sampled {
        results[..MAX_RESULTS_SUMMARY_INSPECT].to_vec()
    } else {
        results
    };
    let (response_tx, response_rx) = bounded::<ResultsSummaryPayload>(1);
    if let Err(e) = state.summary_tx.send(ResultsSummaryRequest {
        total_count,
        sampled,
        slab_indices,
        response_tx,
    }) {
        error!("Failed to send results summary request: {e:?}");
        return ResultsSummaryPayload {
            total_count,
            sampled,
            ..Default::default()
        };
    }

    response_rx.recv().unwrap_or_else(|e| {
        error!("Failed to receive results summary: {e:?}");
        ResultsSummaryPayload {
            total_count,
            sampled,
            ..Default::default()
        }
    })
}

#[tauri::command(async)]
pub fn get_nodes_info(
    results: Vec<SlabIndex>,
    include_icons: Option<bool>,
    state: State<'_, SearchState>,
) -> Vec<NodeInfo> {
    if results.is_empty() {
        return Vec::new();
    }

    let include_icons = include_icons.unwrap_or(true);
    let nodes = state.request_nodes(results);

    nodes
        .into_iter()
        .map(|SearchResultNode { path, metadata }| {
            let path = path.to_string_lossy().into_owned();
            let icon = if include_icons {
                fs_icon::icon_of_path_ns(&path).map(|data| {
                    format!(
                        "data:image/png;base64,{}",
                        general_purpose::STANDARD.encode(data)
                    )
                })
            } else {
                None
            };
            NodeInfo {
                path,
                icon,
                metadata: metadata.as_ref().map(NodeInfoMetadata::from_metadata),
            }
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheInfoPayload {
    pub db_path: String,
    pub db_exists: bool,
    pub db_size_bytes: u64,
    pub last_modified: Option<i64>,
}

pub(crate) fn inspect_cache_file(path: Option<&std::path::Path>) -> CacheInfoPayload {
    let Some(path) = path else {
        return CacheInfoPayload {
            db_path: String::new(),
            db_exists: false,
            db_size_bytes: 0,
            last_modified: None,
        };
    };

    let db_path = path.to_string_lossy().into_owned();
    match std::fs::metadata(path) {
        Ok(meta) => {
            let last_modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64);
            CacheInfoPayload {
                db_path,
                db_exists: true,
                db_size_bytes: meta.len(),
                last_modified,
            }
        }
        Err(_) => CacheInfoPayload {
            db_path,
            db_exists: false,
            db_size_bytes: 0,
            last_modified: None,
        },
    }
}

#[tauri::command(async)]
pub fn get_sorted_view(
    results: Vec<SlabIndex>,
    sort: Option<SortStatePayload>,
    state: State<'_, SearchState>,
) -> Vec<SlabIndex> {
    if results.is_empty() || sort.is_none() {
        return results;
    }

    let sort_state = sort.expect("checked above");
    let nodes = state.fetch_sorted_nodes(&results);
    let mut entries: Vec<SortEntry> = results
        .into_iter()
        .zip(nodes.iter().cloned())
        .map(|(slab_index, node)| SortEntry::new(slab_index, node))
        .collect();

    sort_entries(&mut entries, &sort_state);

    entries.into_iter().map(|entry| entry.slab_index).collect()
}

#[tauri::command(async)]
pub fn get_smart_ranked_view(
    results: Vec<SlabIndex>,
    query: String,
    frecency_scores: std::collections::HashMap<String, f64>,
    limit: Option<usize>,
    state: State<'_, SearchState>,
) -> Vec<SlabIndex> {
    let max_items = limit.unwrap_or(5000);
    if results.is_empty() || results.len() > max_items {
        return results;
    }

    let nodes = state.fetch_sorted_nodes(&results);
    let mut entries: Vec<SortEntry> = results
        .into_iter()
        .zip(nodes.iter().cloned())
        .map(|(slab_index, node)| SortEntry::new(slab_index, node))
        .collect();

    let home_dir = std::env::var("HOME").ok();
    let now_unix_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    rank_entries_smart(
        &mut entries,
        &query,
        home_dir.as_deref(),
        &frecency_scores,
        now_unix_secs,
    );

    entries.into_iter().map(|entry| entry.slab_index).collect()
}

#[tauri::command(async)]
pub fn update_icon_viewport(id: u64, viewport: Vec<SlabIndex>, state: State<'_, SearchState>) {
    if let Err(e) = state.icon_viewport_tx.send((id, viewport)) {
        error!("Failed to send icon viewport update: {e:?}");
    }
}

#[tauri::command]
pub async fn get_app_status() -> String {
    load_app_state().as_str().to_string()
}

#[tauri::command]
pub async fn get_cache_info() -> CacheInfoPayload {
    inspect_cache_file(crate::DB_PATH.get().map(std::path::PathBuf::as_path))
}

#[tauri::command]
pub async fn rebuild_cache_cold(state: State<'_, SearchState>) -> Result<(), String> {
    if let Some(db_path) = crate::DB_PATH.get() {
        validate_cold_delete_db_path(db_path)?;
    }

    state
        .rescan_tx
        .send(RescanRequest {
            token: CancellationToken::new_scan(),
            cold_delete_db: true,
        })
        .map_err(|e| format!("Failed to request cold rescan: {e:?}"))?;

    Ok(())
}

#[tauri::command(async)]
pub fn trigger_rescan(state: State<'_, SearchState>) {
    if let Err(e) = state.rescan_tx.send(RescanRequest {
        token: CancellationToken::new_scan(),
        cold_delete_db: false,
    }) {
        error!("Failed to request rescan: {e:?}");
    }
}

#[tauri::command(async)]
pub fn set_watch_config(
    watch_root: String,
    ignore_paths: Vec<String>,
    include_paths: Option<Vec<String>>,
    state: State<'_, SearchState>,
) {
    let Some((watch_root, ignore_paths, include_paths)) = normalize_watch_config(
        &watch_root,
        ignore_paths,
        include_paths.unwrap_or_default(),
        None,
    ) else {
        warn!("Ignoring invalid watch_root: {watch_root:?}");
        return;
    };

    if let Err(e) = state.watch_config_tx.send(WatchConfigUpdate {
        watch_root,
        ignore_paths,
        include_paths,
        scan_cancellation_token: CancellationToken::new_scan(),
    }) {
        error!("Failed to request watch config change: {e:?}");
    }
}

#[tauri::command]
pub async fn open_in_finder(path: String) {
    if let Err(e) = Command::new("open").arg("-R").arg("--").arg(&path).spawn() {
        error!("Failed to reveal path in Finder: {e}");
    }
}

#[tauri::command]
pub async fn open_path(path: String) {
    if let Err(e) = Command::new("open").arg("--").arg(&path).spawn() {
        error!("Failed to open path: {e}");
    }
}

#[tauri::command]
pub async fn start_logic(
    watch_root: String,
    ignore_paths: Vec<String>,
    include_paths: Option<Vec<String>>,
) {
    if let Some(sender) = LOGIC_START.get() {
        let _ = sender.try_send(LogicStartConfig {
            watch_root,
            ignore_paths,
            include_paths: include_paths.unwrap_or_default(),
        });
    }
}

#[tauri::command]
pub async fn hide_main_window(app: AppHandle) {
    hide_main_window_impl(&app);
}

#[tauri::command]
pub async fn activate_main_window(app: AppHandle) {
    activate_main_window_impl(&app);
}

#[tauri::command]
pub async fn toggle_main_window(app: AppHandle) {
    toggle_main_window_impl(&app);
}

#[tauri::command]
pub async fn set_layout_window_mode(app: AppHandle, mode: String) -> Result<(), String> {
    set_layout_window_mode_impl(app, mode).await
}

#[tauri::command]
pub async fn set_tray_activation_policy(app: AppHandle, enabled: bool) {
    let app_handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || {
        let policy = if enabled {
            ActivationPolicy::Accessory
        } else {
            ActivationPolicy::Regular
        };
        if let Err(e) = app_handle.set_activation_policy(policy) {
            error!("Failed to set activation policy: {e:?}");
        }
        activate_main_window_impl(&app_handle);
    }) {
        error!("Failed to dispatch activation policy update: {e:?}");
    }
}

#[tauri::command]
pub async fn copy_files_to_clipboard(paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }

    if let Err(err) = copy_files_to_clipboard_impl(paths) {
        error!("Failed to copy files to clipboard: {err:?}");
    }
}

fn copy_files_to_clipboard_impl(paths: Vec<String>) -> Result<()> {
    autoreleasepool(|_| unsafe {
        let pasteboard = NSPasteboard::generalPasteboard();
        pasteboard.clearContents();

        let urls: Vec<Retained<NSURL>> = paths
            .iter()
            .map(|path| NSURL::fileURLWithPath(&NSString::from_str(path)))
            .collect();

        let path_strings = NSPasteboardItem::new();
        {
            let ns_path = NSString::from_str(&paths.join(" "));
            path_strings.setString_forType(&ns_path, NSPasteboardTypeString);
        }

        let objects: Vec<&ProtocolObject<dyn NSPasteboardWriting>> = urls
            .iter()
            .map(|url| ProtocolObject::from_ref(&**url))
            .chain(Some(ProtocolObject::from_ref(&*path_strings)))
            .collect();
        let array = NSArray::from_slice(&objects);
        if pasteboard.writeObjects(&array) {
            Ok(())
        } else {
            Err(anyhow!("NSPasteboard.writeObjects failed"))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_rejects_empty_input() {
        assert_eq!(normalize_path_input(""), None);
        assert_eq!(normalize_path_input("   "), None);
    }

    #[test]
    fn normalize_accepts_absolute_paths() {
        assert_eq!(normalize_path_input("/"), Some("/".to_string()));
        assert_eq!(
            normalize_path_input(" /var/log "),
            Some("/var/log".to_string())
        );
    }

    #[test]
    fn normalize_expands_tilde_when_home_available() {
        let Ok(home) = std::env::var("HOME") else {
            return;
        };
        assert_eq!(normalize_path_input("~"), Some(home.clone()));
        assert_eq!(
            normalize_path_input("~/Documents"),
            Some(format!("{home}/Documents"))
        );
    }

    #[test]
    fn search_options_payload_defaults_pinyin_enabled_true() {
        let default_payload = SearchOptionsPayload::default();
        assert!(!default_payload.case_insensitive);
        assert!(default_payload.pinyin_enabled);
        assert!(!default_payload.clean_mode);

        let empty: SearchOptionsPayload = serde_json::from_str("{}").unwrap();
        assert!(!empty.case_insensitive);
        assert!(empty.pinyin_enabled);
        assert!(!empty.clean_mode);

        let ci_only: SearchOptionsPayload =
            serde_json::from_str(r#"{"caseInsensitive": true}"#).unwrap();
        assert!(ci_only.case_insensitive);
        assert!(ci_only.pinyin_enabled);
        assert!(!ci_only.clean_mode);

        let disabled: SearchOptionsPayload = serde_json::from_str(
            r#"{"caseInsensitive": true, "pinyinEnabled": false, "cleanMode": true}"#,
        )
        .unwrap();
        let converted = SearchOptions::from(disabled);
        assert!(converted.case_insensitive);
        assert!(!converted.pinyin_enabled);
        assert!(converted.clean_mode);
    }

    #[test]
    fn summarize_result_nodes_counts_files_dirs_sizes_and_sampled_flag() {
        use fswalk::NodeMetadata;
        use search_cache::SlabNodeMetadataCompact;

        let nodes = vec![
            SearchResultNode {
                path: std::path::PathBuf::from("/a"),
                metadata: SlabNodeMetadataCompact::some(NodeMetadata {
                    r#type: NodeFileType::Dir,
                    size: 4096,
                    ctime: None,
                    mtime: None,
                }),
            },
            SearchResultNode {
                path: std::path::PathBuf::from("/a/f1.txt"),
                metadata: SlabNodeMetadataCompact::some(NodeMetadata {
                    r#type: NodeFileType::File,
                    size: 1200,
                    ctime: None,
                    mtime: None,
                }),
            },
            SearchResultNode {
                path: std::path::PathBuf::from("/a/f2.txt"),
                metadata: SlabNodeMetadataCompact::none(),
            },
        ];

        let summary = summarize_result_nodes(3, &nodes);
        assert_eq!(summary.total_count, 3);
        assert_eq!(summary.dir_count, 1);
        assert_eq!(summary.file_count, 1);
        assert_eq!(summary.known_size_bytes, 1200);
        assert_eq!(summary.metadata_known_count, 2);
        assert!(!summary.sampled);

        let sampled_summary = summarize_result_nodes(50_001, &nodes);
        assert!(sampled_summary.sampled);
        assert_eq!(sampled_summary.total_count, 50_001);
    }

    #[test]
    fn normalize_rejects_relative_paths_and_tilde_users() {
        assert_eq!(normalize_path_input("relative/path"), None);
        assert_eq!(normalize_path_input("./relative"), None);
        assert_eq!(normalize_path_input("~someone"), None);
        assert_eq!(normalize_path_input("~someone/Documents"), None);
    }

    #[test]
    fn validate_cold_delete_db_path_checks_filename() {
        assert!(validate_cold_delete_db_path(std::path::Path::new("/tmp/app/velo.db")).is_ok());
        assert!(validate_cold_delete_db_path(std::path::Path::new("/tmp/app/other.db")).is_err());
        assert!(validate_cold_delete_db_path(std::path::Path::new("/tmp/app")).is_err());
    }
}
