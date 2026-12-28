use crate::commands::SearchState;
use crossbeam_channel::bounded;
use parking_lot::Mutex;
use std::sync::{
    LazyLock,
    atomic::{AtomicBool, Ordering},
};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Position, Runtime,
    Size, WebviewWindow,
};
use tracing::{error, info, warn};

const LAUNCHER_LOGICAL_WIDTH: f64 = 760.0;
const LAUNCHER_LOGICAL_HEIGHT: f64 = 520.0;
const DEFAULT_WORKBENCH_LOGICAL_WIDTH: f64 = 1180.0;
const DEFAULT_WORKBENCH_LOGICAL_HEIGHT: f64 = 740.0;

static IS_LAUNCHER_WINDOW: AtomicBool = AtomicBool::new(false);
static SAVED_WORKBENCH_BOUNDS: LazyLock<Mutex<Option<(PhysicalSize<u32>, PhysicalPosition<i32>)>>> =
    LazyLock::new(|| Mutex::new(None));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowToggle {
    Hidden,
    Shown,
    Failed,
}

pub fn activate_window<R: Runtime>(window: &WebviewWindow<R>) {
    if let Ok(true) = window.is_minimized()
        && let Err(err) = window.unminimize()
    {
        error!(?err, "Failed to unminimize window");
    }

    if let Ok(false) = window.is_visible()
        && let Err(err) = window.show()
    {
        error!(?err, "Failed to show window");
    }

    if let Err(err) = window.set_focus() {
        error!(?err, "Failed to focus window");
    }
}

pub fn hide_window<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    if let Err(err) = window.hide() {
        error!(?err, "Failed to hide window");
        return false;
    }
    true
}

pub fn trigger_quick_launch<R: Runtime>(window: &WebviewWindow<R>) {
    activate_window(window);

    if let Err(err) = window.emit("quick_launch", ()) {
        error!(?err, "Failed to emit quick launch event");
    }
}

pub fn toggle_window<R: Runtime>(window: &WebviewWindow<R>) -> WindowToggle {
    let is_visible = window.is_visible().unwrap_or(true);
    let is_minimized = window.is_minimized().unwrap_or(false);
    let is_focused = window.is_focused().unwrap_or(false);

    if is_visible && !is_minimized && is_focused {
        if hide_window(window) {
            WindowToggle::Hidden
        } else {
            WindowToggle::Failed
        }
    } else {
        trigger_quick_launch(window);
        WindowToggle::Shown
    }
}

pub fn is_main_window_foreground(app_handle: &AppHandle) -> bool {
    let Some(window) = app_handle.get_webview_window("main") else {
        return false;
    };

    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(false);

    visible && focused && !minimized
}

pub fn activate_main_window_impl(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        activate_window(&window);
        info!("Main window activated via command");
        if let Some(state) = app.try_state::<SearchState>() {
            let _ = state.update_window_state_tx.try_send(());
        }
    } else {
        warn!("Activate requested but main window is unavailable");
    }
}

pub fn hide_main_window_impl(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        hide_window(&window);
        info!("Main window hidden via command");
        if let Some(state) = app.try_state::<SearchState>() {
            let _ = state.update_window_state_tx.try_send(());
        }
    }
}

pub fn toggle_main_window_impl(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if matches!(toggle_window(&window), WindowToggle::Hidden) {
            info!("Main window hidden via command");
        } else {
            info!("Main window shown via command");
        }
        if let Some(state) = app.try_state::<SearchState>() {
            let _ = state.update_window_state_tx.try_send(());
        }
    } else {
        warn!("Toggle requested but main window is unavailable");
    }
}

pub(crate) fn compute_launcher_position(
    work_x: i32,
    work_y: i32,
    work_width: i32,
    work_height: i32,
    target_width: i32,
    target_height: i32,
) -> (i32, i32) {
    let x = work_x + (work_width - target_width).max(0) / 2;
    let y = work_y + ((work_height - target_height).max(0) as f64 * 0.20).round() as i32;
    (x, y)
}

fn apply_layout_window_mode<R: Runtime>(
    window: &WebviewWindow<R>,
    mode: &str,
) -> Result<(), String> {
    match mode {
        "launcher" => {
            if !IS_LAUNCHER_WINDOW.swap(true, Ordering::SeqCst)
                && let (Ok(size), Ok(pos)) = (window.inner_size(), window.outer_position())
            {
                *SAVED_WORKBENCH_BOUNDS.lock() = Some((size, pos));
            }
            window
                .set_size(Size::Logical(LogicalSize::new(
                    LAUNCHER_LOGICAL_WIDTH,
                    LAUNCHER_LOGICAL_HEIGHT,
                )))
                .map_err(|e| format!("Failed to resize window for launcher mode: {e}"))?;

            if let Ok(Some(monitor)) = window.current_monitor() {
                let scale = monitor.scale_factor();
                let area = monitor.work_area();
                let target_w = (LAUNCHER_LOGICAL_WIDTH * scale).round() as i32;
                let target_h = (LAUNCHER_LOGICAL_HEIGHT * scale).round() as i32;
                let (x, y) = compute_launcher_position(
                    area.position.x,
                    area.position.y,
                    area.size.width as i32,
                    area.size.height as i32,
                    target_w,
                    target_h,
                );
                let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
            }
            Ok(())
        }
        "workbench" => {
            if !IS_LAUNCHER_WINDOW.swap(false, Ordering::SeqCst) {
                return Ok(());
            }
            let saved = SAVED_WORKBENCH_BOUNDS.lock().take();
            if let Some((size, pos)) = saved {
                window
                    .set_size(Size::Physical(size))
                    .map_err(|e| format!("Failed to restore workbench size: {e}"))?;
                let _ = window.set_position(Position::Physical(pos));
            } else {
                window
                    .set_size(Size::Logical(LogicalSize::new(
                        DEFAULT_WORKBENCH_LOGICAL_WIDTH,
                        DEFAULT_WORKBENCH_LOGICAL_HEIGHT,
                    )))
                    .map_err(|e| format!("Failed to set default workbench size: {e}"))?;
                let _ = window.center();
            }
            Ok(())
        }
        other => Err(format!("Unsupported layout window mode: {other}")),
    }
}

pub async fn set_layout_window_mode_impl(app: AppHandle, mode: String) -> Result<(), String> {
    if mode != "launcher" && mode != "workbench" {
        return Err(format!("Unsupported layout window mode: {mode}"));
    }
    let app_handle = app.clone();
    let (tx, rx) = bounded::<Result<(), String>>(1);
    app.run_on_main_thread(move || {
        let res = match app_handle.get_webview_window("main") {
            Some(window) => apply_layout_window_mode(&window, &mode),
            None => Err("Main window is unavailable".to_string()),
        };
        let _ = tx.send(res);
    })
    .map_err(|e| format!("Failed to dispatch layout window mode change: {e:?}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .map_err(|e| format!("Failed to receive layout window mode result: {e:?}"))?
    })
    .await
    .map_err(|e| format!("Layout window mode task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_launcher_position_centers_horizontally_at_upper_fifth() {
        let (x, y) = compute_launcher_position(0, 38, 1920, 1042, 760, 520);
        assert_eq!(x, (1920 - 760) / 2);
        assert_eq!(y, 38 + ((1042 - 520) as f64 * 0.20).round() as i32);

        // Smaller monitor clamps gracefully instead of negative offset
        let (sx, sy) = compute_launcher_position(100, 50, 600, 400, 760, 520);
        assert_eq!(sx, 100);
        assert_eq!(sy, 50);
    }
}
