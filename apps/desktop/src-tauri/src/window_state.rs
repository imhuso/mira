use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Position,
    Size, WebviewWindow,
};

pub const DEFAULT_WINDOW_WIDTH: f64 = 1240.0;
pub const DEFAULT_WINDOW_HEIGHT: f64 = 820.0;
pub const MIN_WINDOW_WIDTH: f64 = 840.0;
pub const MIN_WINDOW_HEIGHT: f64 = 580.0;
/// Symmetric safety bounds used only when clamping persisted/corrupted window state
/// without known monitor bounds. Never passed to `window.set_max_size`, so portrait
/// (e.g. 1440x2560), 5K/6K, and ultrawide displays can enter native fullscreen freely.
pub const MAX_WINDOW_WIDTH: f64 = 8192.0;
pub const MAX_WINDOW_HEIGHT: f64 = 8192.0;

const STATE_FILE_NAME: &str = "window-state.json";
const SAVE_DEBOUNCE: Duration = Duration::from_millis(300);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedWindowState {
    pub width: f64,
    pub height: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    #[serde(default)]
    pub maximized: bool,
}

impl Default for PersistedWindowState {
    fn default() -> Self {
        Self {
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            x: None,
            y: None,
            maximized: false,
        }
    }
}

#[derive(Clone)]
pub struct WindowStateManager {
    state_path: Option<PathBuf>,
    state: Arc<Mutex<PersistedWindowState>>,
    dirty: Arc<Mutex<bool>>,
    restoring: Arc<AtomicBool>,
    save_tx: Arc<Mutex<Option<mpsc::Sender<()>>>>,
}

impl Default for WindowStateManager {
    fn default() -> Self {
        Self {
            state_path: None,
            state: Arc::new(Mutex::new(PersistedWindowState::default())),
            dirty: Arc::new(Mutex::new(false)),
            restoring: Arc::new(AtomicBool::new(false)),
            save_tx: Arc::new(Mutex::new(None)),
        }
    }
}

/// Finds the logical work area `(mw, mh)` of the monitor with the largest overlap
/// with `(x, y, width, height)`, requiring at least `100x60` logical pixels of
/// visible overlap.
pub fn find_target_monitor_bounds(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    monitors: &[(f64, f64, f64, f64)],
) -> Option<(f64, f64)> {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return None;
    }
    let min_visible_w = 100.0_f64.min(width);
    let min_visible_h = 60.0_f64.min(height);
    monitors
        .iter()
        .filter_map(|&(mx, my, mw, mh)| {
            if !mx.is_finite() || !my.is_finite() || !mw.is_finite() || !mh.is_finite() {
                return None;
            }
            let overlap_w = (x + width).min(mx + mw) - x.max(mx);
            let overlap_h = (y + height).min(my + mh) - y.max(my);
            if overlap_w >= min_visible_w && overlap_h >= min_visible_h {
                Some((overlap_w * overlap_h, (mw, mh)))
            } else {
                None
            }
        })
        .max_by(|(a, _), (b, _)| a.total_cmp(b))
        .map(|(_, bounds)| bounds)
}

/// Clamps a logical window size to at least `MIN_WINDOW_*` and at most the target
/// monitor's logical work area when known (never shrinking below `MIN_WINDOW_*`),
/// falling back to `MAX_WINDOW_*` safety bounds when monitor bounds are unknown.
pub fn clamp_window_size(
    width: f64,
    height: f64,
    monitor_logical_bounds: Option<(f64, f64)>,
) -> (f64, f64) {
    let raw_w = if width.is_finite() && width > 0.0 {
        width
    } else {
        DEFAULT_WINDOW_WIDTH
    };
    let raw_h = if height.is_finite() && height > 0.0 {
        height
    } else {
        DEFAULT_WINDOW_HEIGHT
    };

    let (eff_max_w, eff_max_h) = match monitor_logical_bounds {
        Some((mon_w, mon_h)) if mon_w.is_finite() && mon_h.is_finite() => (
            mon_w.max(MIN_WINDOW_WIDTH),
            mon_h.max(MIN_WINDOW_HEIGHT),
        ),
        _ => (MAX_WINDOW_WIDTH, MAX_WINDOW_HEIGHT),
    };

    let clamped_w = raw_w.clamp(MIN_WINDOW_WIDTH, eff_max_w).round();
    let clamped_h = raw_h.clamp(MIN_WINDOW_HEIGHT, eff_max_h).round();
    (clamped_w, clamped_h)
}

fn load_state_from_path(path: &Path) -> Option<PersistedWindowState> {
    let content = fs::read_to_string(path).ok()?;
    let mut parsed: PersistedWindowState = serde_json::from_str(&content).ok()?;
    let (w, h) = clamp_window_size(parsed.width, parsed.height, None);
    parsed.width = w;
    parsed.height = h;
    Some(parsed)
}

fn write_state_to_path(path: &Path, state: &PersistedWindowState) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(state)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, json)?;
    fs::rename(&tmp_path, path)?;
    Ok(())
}

fn current_monitor_logical_work_area(window: &WebviewWindow) -> Option<(f64, f64)> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())?;
    let scale = monitor.scale_factor();
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let work_area = monitor.work_area().size;
    let logical: LogicalSize<f64> = work_area.to_logical(scale);
    Some((logical.width, logical.height))
}

fn available_monitor_logical_work_areas(window: &WebviewWindow) -> Vec<(f64, f64, f64, f64)> {
    let Ok(monitors) = window.available_monitors() else {
        return Vec::new();
    };
    monitors
        .into_iter()
        .filter_map(|m| {
            let scale = m.scale_factor();
            if !scale.is_finite() || scale <= 0.0 {
                return None;
            }
            let wa = m.work_area();
            let pos: LogicalPosition<f64> = wa.position.to_logical(scale);
            let size: LogicalSize<f64> = wa.size.to_logical(scale);
            Some((pos.x, pos.y, size.width, size.height))
        })
        .collect()
}

impl WindowStateManager {
    pub fn resolve_state_path(app_handle: &AppHandle) -> Option<PathBuf> {
        app_handle
            .path()
            .app_data_dir()
            .ok()
            .map(|dir| dir.join(STATE_FILE_NAME))
    }

    pub fn for_app(app_handle: &AppHandle) -> Self {
        let state_path = Self::resolve_state_path(app_handle);
        let initial = state_path
            .as_deref()
            .and_then(load_state_from_path)
            .unwrap_or_default();
        Self {
            state_path,
            state: Arc::new(Mutex::new(initial)),
            dirty: Arc::new(Mutex::new(false)),
            restoring: Arc::new(AtomicBool::new(false)),
            save_tx: Arc::new(Mutex::new(None)),
        }
    }

    /// Applies minimum size constraints (leaving max size unconstrained for
    /// portrait/high-DPI fullscreen) and restores the persisted window size &
    /// multi-monitor-validated position (if any), showing the window unless
    /// `show_window` is `false` (e.g. silent tray launch via `--minimized`).
    pub fn restore_main_window(&self, window: &WebviewWindow, show_window: bool) {
        self.restoring.store(true, Ordering::SeqCst);

        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(
            MIN_WINDOW_WIDTH,
            MIN_WINDOW_HEIGHT,
        ))));
        let _ = window.set_max_size(None::<Size>);

        let saved = self
            .state
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let (sanitized_w, sanitized_h) = clamp_window_size(saved.width, saved.height, None);
        let monitors = available_monitor_logical_work_areas(window);
        let target_monitor_bounds = match (saved.x, saved.y) {
            (Some(x), Some(y)) => {
                find_target_monitor_bounds(x, y, sanitized_w, sanitized_h, &monitors)
            }
            _ => None,
        };
        let monitor_bounds =
            target_monitor_bounds.or_else(|| current_monitor_logical_work_area(window));
        let (width, height) = clamp_window_size(saved.width, saved.height, monitor_bounds);

        if let Ok(mut guard) = self.state.lock() {
            guard.width = width;
            guard.height = height;
        }

        if let (Some(x), Some(y), Some(_)) = (saved.x, saved.y, target_monitor_bounds) {
            let _ = window.set_position(Position::Logical(LogicalPosition::new(x, y)));
            let _ = window.set_size(Size::Logical(LogicalSize::new(width, height)));
        } else {
            let _ = window.set_size(Size::Logical(LogicalSize::new(width, height)));
            let _ = window.center();
        }

        if saved.maximized {
            let _ = window.maximize();
        }

        if show_window {
            let _ = window.show();
        }
        self.restoring.store(false, Ordering::SeqCst);
    }

    /// Records a move event in logical pixels and schedules a debounced save.
    pub fn on_moved(&self, window: &WebviewWindow, physical_pos: PhysicalPosition<i32>) {
        if self.restoring.load(Ordering::SeqCst) {
            return;
        }
        if window.is_minimized().unwrap_or(false)
            || window.is_fullscreen().unwrap_or(false)
            || window.is_maximized().unwrap_or(false)
        {
            return;
        }
        let scale = window.scale_factor().unwrap_or(1.0);
        let safe_scale = if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        };
        let logical: LogicalPosition<f64> = physical_pos.to_logical(safe_scale);
        let x = logical.x.round();
        let y = logical.y.round();
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        let changed = {
            let Ok(mut guard) = self.state.lock() else {
                return;
            };
            if guard.x == Some(x) && guard.y == Some(y) {
                false
            } else {
                guard.x = Some(x);
                guard.y = Some(y);
                true
            }
        };
        if changed {
            if let Ok(mut dirty) = self.dirty.lock() {
                *dirty = true;
            }
            self.schedule_debounced_save();
        }
    }

    /// Records a resize event in logical pixels and schedules a debounced save.
    pub fn on_resized(&self, window: &WebviewWindow, physical_size: PhysicalSize<u32>) {
        if self.restoring.load(Ordering::SeqCst) {
            return;
        }
        if physical_size.width == 0 || physical_size.height == 0 {
            return;
        }
        if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
            return;
        }

        let is_maximized = window.is_maximized().unwrap_or(false);
        let changed = {
            let Ok(mut guard) = self.state.lock() else {
                return;
            };
            if is_maximized {
                if guard.maximized {
                    false
                } else {
                    guard.maximized = true;
                    true
                }
            } else {
                let scale = window.scale_factor().unwrap_or(1.0);
                let safe_scale = if scale.is_finite() && scale > 0.0 {
                    scale
                } else {
                    1.0
                };
                let logical: LogicalSize<f64> = physical_size.to_logical(safe_scale);
                let (w, h) = clamp_window_size(logical.width, logical.height, None);
                let prev = guard.clone();
                guard.width = w;
                guard.height = h;
                guard.maximized = false;
                *guard != prev
            }
        };

        if changed {
            if let Ok(mut dirty) = self.dirty.lock() {
                *dirty = true;
            }
            self.schedule_debounced_save();
        }
    }

    fn schedule_debounced_save(&self) {
        let Ok(mut tx_guard) = self.save_tx.lock() else {
            return;
        };
        if let Some(tx) = tx_guard.as_ref() {
            if tx.send(()).is_ok() {
                return;
            }
        }
        let (tx, rx) = mpsc::channel::<()>();
        let _ = tx.send(());
        *tx_guard = Some(tx);
        drop(tx_guard);

        let manager = self.clone();
        std::thread::spawn(move || {
            while rx.recv().is_ok() {
                loop {
                    match rx.recv_timeout(SAVE_DEBOUNCE) {
                        Ok(()) => continue,
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            manager.flush_if_dirty();
                            break;
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    }
                }
            }
        });
    }

    pub fn flush_if_dirty(&self) {
        let should_save = self
            .dirty
            .lock()
            .map(|mut dirty| {
                let was_dirty = *dirty;
                *dirty = false;
                was_dirty
            })
            .unwrap_or(false);
        if should_save {
            self.flush_now();
        }
    }

    pub fn flush_now(&self) {
        let Some(path) = self.state_path.as_deref() else {
            return;
        };
        let snapshot = match self.state.lock() {
            Ok(guard) => guard.clone(),
            Err(_) => return,
        };
        if let Ok(mut dirty) = self.dirty.lock() {
            *dirty = false;
        }
        if let Err(err) = write_state_to_path(path, &snapshot) {
            eprintln!("[mira:desktop] Failed to persist window state: {err}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_state_path(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("mira-window-state-{label}-{nanos}.json"))
    }

    #[test]
    fn clamps_below_minimum_to_min_bounds() {
        assert_eq!(
            clamp_window_size(400.0, 300.0, None),
            (MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
        );
    }

    #[test]
    fn clamps_above_maximum_to_max_bounds() {
        assert_eq!(
            clamp_window_size(12000.0, 9500.0, None),
            (MAX_WINDOW_WIDTH, MAX_WINDOW_HEIGHT)
        );
    }

    #[test]
    fn preserves_tall_portrait_window_dimensions() {
        assert_eq!(
            clamp_window_size(1440.0, 2560.0, Some((1440.0, 2560.0))),
            (1440.0, 2560.0)
        );
        assert_eq!(
            clamp_window_size(1440.0, 2500.0, None),
            (1440.0, 2500.0)
        );
    }

    #[test]
    fn clamps_to_monitor_work_area_when_smaller_than_max() {
        assert_eq!(
            clamp_window_size(2000.0, 1200.0, Some((1512.0, 940.0))),
            (1512.0, 940.0)
        );
    }

    #[test]
    fn never_clamps_below_minimum_even_on_tiny_monitor() {
        assert_eq!(
            clamp_window_size(1000.0, 700.0, Some((640.0, 480.0))),
            (MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
        );
    }

    #[test]
    fn falls_back_to_default_on_non_finite_or_zero_values() {
        assert_eq!(
            clamp_window_size(f64::NAN, -10.0, None),
            (DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT)
        );
        assert_eq!(
            clamp_window_size(0.0, f64::INFINITY, None),
            (DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT)
        );
    }

    #[test]
    fn round_trips_persisted_state_and_clamps_on_load() {
        let path = temp_state_path("roundtrip");
        let saved = PersistedWindowState {
            width: 1480.0,
            height: 920.0,
            x: Some(120.0),
            y: Some(80.0),
            maximized: false,
        };
        write_state_to_path(&path, &saved).expect("write should succeed");
        let loaded = load_state_from_path(&path).expect("load should succeed");
        assert_eq!(loaded, saved);

        // Out-of-bounds manual edits are clamped safely on load.
        fs::write(&path, r#"{"width": 120, "height": 9999, "maximized": true}"#)
            .expect("overwrite should succeed");
        let clamped = load_state_from_path(&path).expect("clamped load should succeed");
        assert_eq!(
            clamped,
            PersistedWindowState {
                width: MIN_WINDOW_WIDTH,
                height: MAX_WINDOW_HEIGHT,
                x: None,
                y: None,
                maximized: true,
            }
        );

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn validates_position_visibility_and_selects_target_monitor() {
        let portrait_left = (-1440.0, -560.0, 1440.0, 2560.0);
        let main_landscape = (0.0, 0.0, 2560.0, 1440.0);
        let monitors = vec![portrait_left, main_landscape];

        assert_eq!(
            find_target_monitor_bounds(100.0, 100.0, 1200.0, 800.0, &monitors),
            Some((2560.0, 1440.0))
        );
        // Window saved on the left portrait display resolves portrait work area,
        // so its 2400px height is not truncated to the main landscape display's 1440px.
        assert_eq!(
            find_target_monitor_bounds(-1400.0, -400.0, 1360.0, 2400.0, &monitors),
            Some((1440.0, 2560.0))
        );
        // Window straddling two monitors resolves the one with larger overlap area.
        assert_eq!(
            find_target_monitor_bounds(-1000.0, 100.0, 1200.0, 800.0, &monitors),
            Some((1440.0, 2560.0))
        );
        // Completely off-screen (e.g. disconnected external monitor) -> rejected
        assert_eq!(
            find_target_monitor_bounds(5000.0, 100.0, 1200.0, 800.0, &monitors),
            None
        );
        assert_eq!(
            find_target_monitor_bounds(-3000.0, 100.0, 1200.0, 800.0, &monitors),
            None
        );
    }

    #[test]
    fn ignores_corrupted_state_file() {
        let path = temp_state_path("corrupt");
        fs::write(&path, "not valid json {{{").expect("write should succeed");
        assert!(load_state_from_path(&path).is_none());
        let _ = fs::remove_file(&path);
    }
}
