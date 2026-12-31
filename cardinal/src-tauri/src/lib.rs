mod ai_bridge;
mod background;
mod commands;
mod lifecycle;
mod preview;
mod project_intel;
mod quicklook;
mod search_activity;
mod sort;
mod velo_actions;
mod window_controls;

use ai_bridge::{
    AiModuleState, ai_batch_add_tag, ai_browse_assets, ai_cancel_download, ai_cancel_index,
    ai_clear_index, ai_delete_models, ai_download_models, ai_find_similar, ai_get_config,
    ai_get_library_insights, ai_get_similar_clusters, ai_get_status, ai_get_visual_map,
    ai_import_models, ai_list_tags, ai_open_hit, ai_open_models_dir, ai_pause_index,
    ai_pick_folders, ai_resume_index, ai_retry_failed, ai_search, ai_search_clipboard_image,
    ai_set_annotation, ai_set_config, ai_start_index,
};
use anyhow::Result;
use background::{
    BackgroundLoopChannels, IconPayload, build_search_cache, emit_status_bar_update,
    run_background_event_loop,
};
use cardinal_sdk::EventWatcher;
use commands::{
    NodeInfoRequest, RescanRequest, ResultsSummaryRequest, SearchJob, SearchState,
    SharedSortedViewCache, WatchConfigUpdate, activate_main_window, close_quicklook,
    copy_files_to_clipboard, get_app_status, get_cache_info, get_nodes_info, get_results_summary,
    get_smart_ranked_view, get_sorted_view, hide_main_window, normalize_watch_config,
    open_in_finder, open_path, rebuild_cache_cold, search, set_layout_window_mode,
    set_tray_activation_policy, set_watch_config, start_logic, toggle_main_window,
    toggle_quicklook, trigger_rescan, update_icon_viewport, update_quicklook,
};
use preview::{get_file_preview, get_thumbnails_batch};
use project_intel::resolve_git_projects;
use velo_actions::{
    copy_image_to_clipboard, get_app_bundle_path, get_available_editors, get_code_sign_info,
    get_quick_scopes, move_to_trash, open_full_disk_access_settings, open_in_editor,
    open_in_terminal, pick_folder,
};
use crossbeam_channel::{Receiver, RecvTimeoutError, Sender, bounded, unbounded};
use lifecycle::{
    APP_QUIT, AppLifecycleState, EXIT_REQUESTED, emit_app_state, load_app_state, update_app_state,
};
use once_cell::sync::OnceCell;
use parking_lot::Mutex;
use search_cache::{SearchCache, SlabIndex};
use search_cancel::CancellationToken;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Once, atomic::Ordering},
    time::Duration,
};
use tauri::{Emitter, Manager, RunEvent, WindowEvent};
use tracing::{info, level_filters::LevelFilter, warn};
use tracing_subscriber::EnvFilter;
use window_controls::{
    FDA_GUIDE_WINDOW_LABEL, activate_window, close_fda_guide_window, hide_window,
    open_fda_guide_window,
};

pub(crate) static DB_PATH: OnceCell<PathBuf> = OnceCell::new();
pub(crate) static LOGIC_START: OnceCell<Sender<LogicStartConfig>> = OnceCell::new();
pub(crate) const DEFAULT_SYSTEM_IGNORE_PATH: &str = "/System/Volumes/Data";
const FSE_LATENCY_SECS: f64 = 0.1;

#[derive(Debug, Clone)]
pub(crate) struct LogicStartConfig {
    pub watch_root: String,
    pub ignore_paths: Vec<String>,
    pub include_paths: Vec<String>,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() -> Result<()> {
    let builder = tracing_subscriber::fmt();
    if let Ok(filter) = EnvFilter::try_from_default_env() {
        builder.with_env_filter(filter).init();
    } else {
        builder.with_max_level(LevelFilter::INFO).init();
    }

    let (finish_tx, finish_rx) = bounded::<Sender<Option<SearchCache>>>(1);
    let (search_tx, search_rx) = unbounded::<SearchJob>();
    let (node_info_tx, node_info_rx) = unbounded::<NodeInfoRequest>();
    let (summary_tx, summary_rx) = unbounded::<ResultsSummaryRequest>();
    let (icon_viewport_tx, icon_viewport_rx) = unbounded::<(u64, Vec<SlabIndex>)>();
    let (rescan_tx, rescan_rx) = unbounded::<RescanRequest>();
    let sorted_view_cache: SharedSortedViewCache = Arc::new(Mutex::new(None));
    let (watch_config_tx, watch_config_rx) = unbounded::<WatchConfigUpdate>();
    let (icon_update_tx, icon_update_rx) = unbounded::<IconPayload>();
    let (update_window_state_tx, update_window_state_rx) = bounded::<()>(1);
    let (logic_start_tx, logic_start_rx) = bounded(1);
    LOGIC_START
        .set(logic_start_tx)
        .expect("LOGIC_START channel already initialized");

    let mut builder = tauri::Builder::default();
    #[cfg(not(feature = "dev"))]
    {
        builder = builder.plugin(tauri_plugin_prevent_default::init());
    }
    let update_window_state_tx_for_window = update_window_state_tx.clone();
    builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_macos_permissions::init())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_denylist(&[FDA_GUIDE_WINDOW_LABEL])
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }

            match event {
                WindowEvent::Focused(_) => {
                    let _ = update_window_state_tx_for_window.try_send(());
                }
                WindowEvent::CloseRequested { api, .. } => {
                    if EXIT_REQUESTED.load(Ordering::Relaxed) {
                        return;
                    }

                    api.prevent_close();

                    let Some(window) = window.get_webview_window("main") else {
                        warn!("Close requested but main window is unavailable");
                        return;
                    };

                    if hide_window(&window) {
                        let _ = update_window_state_tx_for_window.try_send(());
                        info!("Main window hidden; Cardinal keeps running in the background");
                    }
                }
                _ => {}
            }
        });

    let app = builder
        .manage(AiModuleState::new())
        .manage(SearchState::new(
            search_tx,
            node_info_tx,
            summary_tx,
            icon_viewport_tx.clone(),
            rescan_tx.clone(),
            watch_config_tx.clone(),
            sorted_view_cache.clone(),
            update_window_state_tx.clone(),
        ))
        .invoke_handler(tauri::generate_handler![
            search,
            get_nodes_info,
            get_results_summary,
            get_sorted_view,
            get_smart_ranked_view,
            update_icon_viewport,
            get_app_status,
            get_cache_info,
            rebuild_cache_cold,
            trigger_rescan,
            set_watch_config,
            open_in_finder,
            open_path,
            toggle_quicklook,
            close_quicklook,
            update_quicklook,
            start_logic,
            hide_main_window,
            activate_main_window,
            toggle_main_window,
            set_layout_window_mode,
            set_tray_activation_policy,
            copy_files_to_clipboard,
            copy_image_to_clipboard,
            get_file_preview,
            get_thumbnails_batch,
            move_to_trash,
            open_in_terminal,
            open_in_editor,
            get_available_editors,
            get_app_bundle_path,
            get_code_sign_info,
            get_quick_scopes,
            pick_folder,
            open_full_disk_access_settings,
            open_fda_guide_window,
            close_fda_guide_window,
            resolve_git_projects,
            ai_get_config,
            ai_set_config,
            ai_get_status,
            ai_download_models,
            ai_cancel_download,
            ai_delete_models,
            ai_import_models,
            ai_open_models_dir,
            ai_pick_folders,
            ai_start_index,
            ai_pause_index,
            ai_resume_index,
            ai_cancel_index,
            ai_clear_index,
            ai_search,
            ai_find_similar,
            ai_search_clipboard_image,
            ai_open_hit,
            ai_browse_assets,
            ai_get_library_insights,
            ai_get_similar_clusters,
            ai_get_visual_map,
            ai_retry_failed,
            ai_set_annotation,
            ai_batch_add_tag,
            ai_list_tags,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application");

    let db_path = DB_PATH
        .get_or_try_init(|| app.path().app_config_dir().map(|p| p.join("velo.db")))
        .expect("Failed to initialize database path");

    let app_handle = &app.handle().to_owned();
    let channels = BackgroundLoopChannels {
        finish_rx,
        search_rx,
        node_info_rx,
        summary_rx,
        icon_viewport_rx,
        rescan_rx,
        watch_config_rx,
        icon_update_tx,
        update_window_state_rx,
    };
    emit_app_state(app_handle);
    let icon_update_rx = &icon_update_rx;
    std::thread::scope(move |s| {
        s.spawn(|| {
            while let Ok(icon) = icon_update_rx.recv() {
                let mut icons = vec![icon];
                std::thread::sleep(Duration::from_millis(100));
                icons.extend(icon_update_rx.try_iter());
                info!("emitting {} icons", icons.len());
                app_handle.emit("icon_update", icons).unwrap();
            }
            info!("icon update thread exited");
        });

        let logic_start_rx = logic_start_rx;
        s.spawn(move || {
            let Some(config) = wait_for_logic_start(logic_start_rx) else {
                info!("Background thread quitting without Full Disk Access");
                return;
            };

            run_logic_thread(app_handle, db_path, channels, config, sorted_view_cache);
        });

        app.run(move |app_handle, event| match event {
            RunEvent::Exit => {
                APP_QUIT.store(true, Ordering::Relaxed);
                app_handle.state::<AiModuleState>().shutdown_on_app_exit();
                flush_cache_to_file_once(&finish_tx, db_path);
            }
            RunEvent::ExitRequested { api, code, .. } => {
                let already_requested = EXIT_REQUESTED.swap(true, Ordering::Relaxed);
                APP_QUIT.store(true, Ordering::Relaxed);
                if !already_requested {
                    info!(
                        "Exit requested (code: {:?}); flushing cache before shutdown",
                        code
                    );
                }

                app_handle.state::<AiModuleState>().shutdown_on_app_exit();
                flush_cache_to_file_once(&finish_tx, db_path);

                if code.is_none() {
                    api.prevent_exit();
                    app_handle.exit(0);
                }
            }
            RunEvent::Reopen { .. } => {
                // On macOS, clicking the Dock icon should bring the main window back even if the
                // app still "has windows" but they are hidden.
                if let Some(window) = app_handle.get_webview_window("main") {
                    activate_window(&window);
                } else {
                    warn!("Reopen requested but main window is unavailable");
                }
            }
            _ => {}
        });
    });

    Ok(())
}

fn run_logic_thread(
    app_handle: &tauri::AppHandle,
    db_path: &Path,
    channels: BackgroundLoopChannels,
    config: LogicStartConfig,
    sorted_view_cache: SharedSortedViewCache,
) {
    let Some((watch_root, ignore_paths, include_paths)) = normalize_watch_config(
        &config.watch_root,
        config.ignore_paths,
        config.include_paths,
        Some("/"),
    ) else {
        warn!("Invalid watch root in start config; skipping background startup");
        return;
    };
    let path = PathBuf::from(&watch_root);
    let ignore_paths: Vec<_> = ignore_paths.into_iter().map(PathBuf::from).collect();
    let include_paths: Vec<_> = include_paths.into_iter().map(PathBuf::from).collect();

    let mut cache = match SearchCache::try_read_persistent_cache(
        &path,
        db_path,
        &ignore_paths,
        &include_paths,
        &APP_QUIT,
    ) {
        Ok(cached) => {
            info!("Loaded existing cache");
            emit_status_bar_update(app_handle, cached.get_total_files(), 0, 0);
            cached
        }
        Err(e) => {
            info!("Walking filesystem: {:?}", e);
            if let Some(cache) = build_search_cache(
                app_handle,
                &watch_root,
                &ignore_paths,
                &include_paths,
                CancellationToken::new_scan(),
            ) {
                emit_status_bar_update(app_handle, cache.get_total_files(), 0, 0);
                cache
            } else if APP_QUIT.load(Ordering::Relaxed) {
                info!("Walk filesystem cancelled, app quitting");
                channels
                    .finish_rx
                    .recv()
                    .expect("Failed to receive finish signal")
                    .send(None)
                    .expect("Failed to send None cache");
                return;
            } else {
                info!("Initial scan cancelled by newer request, use noop cache");
                SearchCache::noop(
                    path.clone(),
                    ignore_paths.clone(),
                    include_paths.clone(),
                    &APP_QUIT,
                )
            }
        }
    };

    let event_watcher = if cache.is_noop() {
        info!("Using noop event watcher due to cancelled initial scan");
        EventWatcher::noop()
    } else {
        update_app_state(app_handle, AppLifecycleState::Updating);
        EventWatcher::spawn(
            watch_root.to_string(),
            cache.last_event_id(),
            FSE_LATENCY_SECS,
            cache.ignore_paths(),
            cache.include_paths(),
        )
        .1
    };

    info!("Started background processing thread");
    // TODO(ldm0): remove this watch_root, use cache's path instead
    run_background_event_loop(
        app_handle,
        cache,
        event_watcher,
        channels,
        watch_root.to_string(),
        FSE_LATENCY_SECS,
        db_path.to_path_buf(),
        sorted_view_cache,
    );

    info!("Background thread exited");
}

fn flush_cache_to_file_once(finish_tx: &Sender<Sender<Option<SearchCache>>>, db_path: &PathBuf) {
    static FLUSH_ONCE: Once = Once::new();
    if load_app_state() != AppLifecycleState::Ready {
        info!("App not fully initialized, skipping cache flush");
        return;
    }
    FLUSH_ONCE.call_once(move || {
        let (cache_tx, cache_rx) = bounded::<Option<SearchCache>>(1);
        if let Err(err) = finish_tx.send_timeout(cache_tx, Duration::from_secs(2)) {
            warn!("Failed to send finish signal for cache flush: {err}");
            return;
        }
        match cache_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Some(cache)) => {
                if let Err(err) = cache.flush_to_file(db_path) {
                    warn!("Failed to write cache to file {:?}: {err:?}", db_path);
                } else {
                    info!("Cache flushed successfully to {:?}", db_path);
                }
            }
            Ok(None) => {
                info!("Cancelled before data constructed, no cache to flush");
            }
            Err(RecvTimeoutError::Timeout) => {
                warn!("Timed out waiting for cache flush snapshot during exit");
            }
            Err(RecvTimeoutError::Disconnected) => {
                warn!("Cache flush reply channel disconnected during exit");
            }
        }
    });
}

fn wait_for_logic_start(rx: Receiver<LogicStartConfig>) -> Option<LogicStartConfig> {
    info!("Waiting for Full Disk Access signal from the frontend");
    loop {
        if APP_QUIT.load(Ordering::Relaxed) {
            return None;
        }

        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(config) => {
                info!(
                    "Received Full Disk Access grant, starting background processing (watch_root={}, ignore_paths={:?}, include_paths={:?})",
                    config.watch_root, config.ignore_paths, config.include_paths
                );
                return Some(config);
            }
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => {
                warn!("Full Disk Access channel disconnected before grant");
                return None;
            }
        }
    }
}
