use serde::{Deserialize, Serialize};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(target_os = "macos")]
use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

pub const TRAY_ID: &str = "mira-main-tray";
const SESSION_ITEM_PREFIX: &str = "tray:session:";
const GRACE_ITEM_PREFIX: &str = "tray:grace:";

#[cfg(target_os = "macos")]
#[derive(Clone)]
pub struct MacOsTraySnapshot {
    pub labels: TrayLabels,
    pub active_items: Vec<TraySessionEntry>,
    pub unattended_on: bool,
    pub power: Option<TrayPowerPayload>,
}

#[derive(Clone)]
pub struct ShellState {
    pub explicit_quit: Arc<AtomicBool>,
    /// ⌘Q is physically held (macOS local key monitor).
    #[cfg(target_os = "macos")]
    pub cmd_q_held: Arc<AtomicBool>,
    /// Hold-to-quit finished while ⌘Q was still held: windows are hidden and
    /// the process exits once the shortcut is released.
    #[cfg(target_os = "macos")]
    pub quit_on_release: Arc<AtomicBool>,
    pub keep_running: Arc<AtomicBool>,
    #[cfg(target_os = "macos")]
    pub macos_tray_snapshot: Arc<Mutex<MacOsTraySnapshot>>,
    #[cfg(target_os = "macos")]
    pub last_tooltip: Arc<Mutex<Option<String>>>,
    #[cfg(target_os = "macos")]
    pub last_app_menu_labels: Arc<Mutex<Option<(String, String, String)>>>,
}

impl Default for ShellState {
    fn default() -> Self {
        Self {
            explicit_quit: Arc::new(AtomicBool::new(false)),
            #[cfg(target_os = "macos")]
            cmd_q_held: Arc::new(AtomicBool::new(false)),
            #[cfg(target_os = "macos")]
            quit_on_release: Arc::new(AtomicBool::new(false)),
            keep_running: Arc::new(AtomicBool::new(true)),
            #[cfg(target_os = "macos")]
            macos_tray_snapshot: Arc::new(Mutex::new(MacOsTraySnapshot {
                labels: default_tray_labels(),
                active_items: Vec::new(),
                unattended_on: false,
                power: None,
            })),
            #[cfg(target_os = "macos")]
            last_tooltip: Arc::new(Mutex::new(None)),
            #[cfg(target_os = "macos")]
            last_app_menu_labels: Arc::new(Mutex::new(None)),
        }
    }
}

impl ShellState {
    pub fn request_quit<R: Runtime>(&self, app_handle: &AppHandle<R>) {
        self.explicit_quit.store(true, Ordering::SeqCst);
        app_handle.exit(0);
    }

    /// Quit triggered by holding ⌘Q. Exiting while the keys are still down
    /// would make macOS deliver the auto-repeating ⌘Q to the next frontmost
    /// app and quit it too. So the windows disappear immediately, Mira stays
    /// the active app and keeps swallowing ⌘Q, and the process exits on release.
    pub fn request_hold_quit<R: Runtime>(&self, app_handle: &AppHandle<R>) {
        #[cfg(target_os = "macos")]
        if self.cmd_q_held.load(Ordering::SeqCst) {
            if self.quit_on_release.swap(true, Ordering::SeqCst) {
                return;
            }
            for window in app_handle.webview_windows().values() {
                let _ = window.hide();
            }
            // Fallback in case the release event is never observed.
            let shell = self.clone();
            let handle = app_handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(5));
                if shell.quit_on_release.load(Ordering::SeqCst) {
                    shell.request_quit(&handle);
                }
            });
            return;
        }
        self.request_quit(app_handle);
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraySessionEntry {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayLabels {
    pub status_line: String,
    #[serde(default)]
    pub power_submenu_label: Option<String>,
    #[serde(default)]
    pub power_status_line: Option<String>,
    #[serde(default)]
    pub allow_sleep: Option<String>,
    #[serde(default)]
    pub keep_running_label: Option<String>,
    #[serde(default)]
    pub prevent_sleep_label: Option<String>,
    #[serde(default)]
    pub grace_submenu_label: Option<String>,
    #[serde(default)]
    pub grace_immediate: Option<String>,
    #[serde(default)]
    pub grace_2m: Option<String>,
    #[serde(default)]
    pub grace_5m: Option<String>,
    #[serde(default)]
    pub grace_15m: Option<String>,
    #[serde(default)]
    pub grace_30m: Option<String>,
    #[serde(default)]
    pub grace_custom: Option<String>,
    #[serde(default)]
    pub unattended_label: Option<String>,
    pub show_window: String,
    pub new_thread: String,
    pub open_folder: String,
    pub command_palette: String,
    pub settings: String,
    #[serde(default)]
    pub close_window: Option<String>,
    pub quit: String,
    pub tooltip: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayPowerPayload {
    pub keep_running: bool,
    pub prevent_sleep: bool,
    pub grace_seconds: u32,
    pub supported: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraySyncPayload {
    pub labels: TrayLabels,
    pub active_items: Vec<TraySessionEntry>,
    #[serde(default)]
    pub keep_running: Option<bool>,
    #[serde(default)]
    pub unattended_on: Option<bool>,
    #[serde(default)]
    pub power: Option<TrayPowerPayload>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayActionPayload {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grace_seconds: Option<u32>,
}

#[derive(Clone, Serialize)]
pub struct QuitKeyDownPayload {
    pub repeat: bool,
}

/// Shown until the window loads and pushes labels in the user's language.
pub fn default_tray_labels() -> TrayLabels {
    TrayLabels {
        status_line: "Mira · Ready".into(),
        power_submenu_label: None,
        power_status_line: None,
        allow_sleep: None,
        keep_running_label: None,
        prevent_sleep_label: None,
        grace_submenu_label: None,
        grace_immediate: None,
        grace_2m: None,
        grace_5m: None,
        grace_15m: None,
        grace_30m: None,
        grace_custom: None,
        unattended_label: Some("Unattended Mode".into()),
        show_window: "Show Mira".into(),
        new_thread: "New Thread".into(),
        open_folder: "Open Folder…".into(),
        command_palette: "Command Palette…".into(),
        settings: "Settings…".into(),
        close_window: Some("Close Window".into()),
        quit: "Quit Mira".into(),
        tooltip: "Mira".into(),
    }
}

#[cfg(target_os = "macos")]
static FOCUS_PULSE_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[cfg(target_os = "macos")]
fn activate_macos_app_main_thread() {
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
    use objc2_foundation::MainThreadMarker;

    if let Some(mtm) = MainThreadMarker::new() {
        let app = NSApplication::sharedApplication(mtm);
        if app.activationPolicy() != NSApplicationActivationPolicy::Regular {
            app.setActivationPolicy(NSApplicationActivationPolicy::Regular);
            crate::apply_macos_app_icon();
        }
        app.unhide(None);
        app.activate();
        #[allow(deprecated)]
        app.activateIgnoringOtherApps(true);
    }
}

#[cfg(target_os = "macos")]
fn order_window_front_regardless<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;

    if let Ok(raw) = window.ns_window() {
        let ns_win = raw as *const AnyObject;
        if !ns_win.is_null() {
            unsafe {
                let _: () = msg_send![ns_win, orderFrontRegardless];
            }
        }
    }
}

/// Hides the main window into the system tray without terminating the app.
/// On macOS, switches the activation policy to `Accessory` so the app does not
/// remain visible in the Dock or Cmd-Tab switcher while closed to the menu bar.
pub fn hide_main_window_to_tray<R: Runtime>(app_handle: &AppHandle<R>) {
    #[cfg(target_os = "macos")]
    {
        // Cancel any in-flight focus pulse so it cannot re-show the window after close.
        FOCUS_PULSE_GEN.fetch_add(1, Ordering::SeqCst);
    }

    if let Some(window) = app_handle.get_webview_window("main") {
        let _ = window.hide();
    }

    #[cfg(target_os = "macos")]
    {
        let _ = app_handle.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }
}

/// Flushes persisted window bounds and either hides the main window to the
/// system tray (when `keep_running` is enabled) or quits the app.
pub fn close_or_hide_main_window<R: Runtime>(
    app_handle: &AppHandle<R>,
    shell: &ShellState,
) {
    if let Some(ws) = app_handle.try_state::<crate::window_state::WindowStateManager>() {
        ws.flush_now();
    }
    if shell.keep_running.load(Ordering::SeqCst) {
        hide_main_window_to_tray(app_handle);
    } else {
        shell.request_quit(app_handle);
    }
}

pub fn show_and_focus_main_window<R: Runtime>(app_handle: &AppHandle<R>) {
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(window) = app_handle.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }

    #[cfg(target_os = "macos")]
    {
        // On macOS 14+, WindowServer's cooperative activation ignores a single
        // immediate `activateIgnoringOtherApps` when another app (e.g. an IDE's
        // built-in browser handling a warm 2ms local jump link) just processed a
        // mouse click or commits its 303 redirect 15ms later. Briefly elevating
        // to floating window level + re-activating on the AppKit main thread
        // after click/redirect settlement reliably brings Mira to the front
        // while restoring normal window level afterward.
        let gen = FOCUS_PULSE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let h_now = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            activate_macos_app_main_thread();
            let _ = h_now.show();
            if let Some(window) = h_now.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_always_on_top(true);
                let _ = window.set_focus();
                order_window_front_regardless(&window);
            }
        });

        let h_bg = app_handle.clone();
        std::thread::spawn(move || {
            for &(sleep_ms, is_final) in &[(90_u64, false), (220_u64, true)] {
                std::thread::sleep(std::time::Duration::from_millis(sleep_ms));
                if FOCUS_PULSE_GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                let h_step = h_bg.clone();
                let _ = h_bg.run_on_main_thread(move || {
                    if FOCUS_PULSE_GEN.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    activate_macos_app_main_thread();
                    let _ = h_step.show();
                    if let Some(window) = h_step.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.unminimize();
                        if is_final {
                            let _ = window.set_always_on_top(false);
                        }
                        let _ = window.set_focus();
                        order_window_front_regardless(&window);
                    }
                });
            }
        });
    }
}

fn emit_tray_action<R: Runtime>(
    app_handle: &AppHandle<R>,
    kind: &str,
    session_id: Option<String>,
) {
    show_and_focus_main_window(app_handle);
    let _ = app_handle.emit(
        "tray:action",
        TrayActionPayload {
            kind: kind.to_string(),
            session_id,
            grace_seconds: None,
        },
    );
}

fn emit_background_tray_action<R: Runtime>(
    app_handle: &AppHandle<R>,
    kind: &str,
    grace_seconds: Option<u32>,
) {
    let _ = app_handle.emit(
        "tray:action",
        TrayActionPayload {
            kind: kind.to_string(),
            session_id: None,
            grace_seconds,
        },
    );
}

pub fn handle_menu_action<R: Runtime>(
    app_handle: &AppHandle<R>,
    shell: &ShellState,
    id: &str,
) {
    if let Some(session_id) = id.strip_prefix(SESSION_ITEM_PREFIX) {
        emit_tray_action(app_handle, "select-session", Some(session_id.to_string()));
        return;
    }

    if let Some(secs_raw) = id.strip_prefix(GRACE_ITEM_PREFIX) {
        if let Ok(secs) = secs_raw.parse::<u32>() {
            emit_background_tray_action(app_handle, "set-power-grace", Some(secs));
        }
        return;
    }

    match id {
        "tray:show" => show_and_focus_main_window(app_handle),
        "tray:new_thread" | "app_menu:new_thread" => {
            emit_tray_action(app_handle, "new-thread", None);
        }
        "tray:open_folder" | "app_menu:open_folder" => {
            emit_tray_action(app_handle, "open-folder", None);
        }
        "tray:command_palette" => {
            emit_tray_action(app_handle, "command-palette", None);
        }
        "tray:settings" | "app_menu:settings" => {
            emit_tray_action(app_handle, "open-settings", None);
        }
        "app_menu:close_window" => {
            if let Some(popout) = app_handle.get_webview_window(crate::BROWSER_POPOUT_LABEL) {
                if popout.is_focused().unwrap_or(false) {
                    let _ = popout.close();
                    let _ = app_handle.emit("mira://browser-popout-state", false);
                    return;
                }
            }
            emit_background_tray_action(app_handle, "close-window", None);
        }
        "tray:allow_sleep" => {
            emit_background_tray_action(app_handle, "allow-sleep", None);
        }
        "tray:toggle_keep_running" => {
            emit_background_tray_action(app_handle, "toggle-keep-running", None);
        }
        "tray:toggle_prevent_sleep" => {
            emit_background_tray_action(app_handle, "toggle-prevent-sleep", None);
        }
        "tray:toggle_unattended" => {
            emit_background_tray_action(app_handle, "toggle-unattended", None);
        }
        "tray:quit" | "app_menu:quit" => {
            shell.request_quit(app_handle);
        }
        _ => {}
    }
}

#[allow(dead_code)]
pub fn build_tray_menu<R: Runtime>(
    app_handle: &AppHandle<R>,
    labels: &TrayLabels,
    active_items: &[TraySessionEntry],
    unattended_on: bool,
    power: Option<&TrayPowerPayload>,
) -> tauri::Result<Menu<R>> {
    let status_item = MenuItem::with_id(
        app_handle,
        "tray:status",
        &labels.status_line,
        false,
        None::<&str>,
    )?;
    let mut builder = MenuBuilder::new(app_handle).item(&status_item);

    let mut session_items = Vec::with_capacity(active_items.len().min(6));
    for entry in active_items.iter().take(6) {
        let item_id = format!("{SESSION_ITEM_PREFIX}{}", entry.id);
        let item = MenuItem::with_id(app_handle, item_id, &entry.label, true, None::<&str>)?;
        session_items.push(item);
    }
    for item in &session_items {
        builder = builder.item(item);
    }

    if let Some(ref unatt_label) = labels.unattended_label {
        let sep_unatt = PredefinedMenuItem::separator(app_handle)?;
        let unatt_item = CheckMenuItem::with_id(
            app_handle,
            "tray:toggle_unattended",
            unatt_label,
            true,
            unattended_on,
            None::<&str>,
        )?;
        builder = builder.item(&sep_unatt).item(&unatt_item);
    }

    if labels.power_status_line.is_some() || labels.allow_sleep.is_some() || power.is_some() {
        let sep_power = PredefinedMenuItem::separator(app_handle)?;
        builder = builder.item(&sep_power);

        let submenu_title = labels
            .power_submenu_label
            .as_deref()
            .unwrap_or("运行与休眠");
        let mut power_sub = SubmenuBuilder::new(app_handle, submenu_title);

        if let Some(ref power_text) = labels.power_status_line {
            let power_status_item = MenuItem::with_id(
                app_handle,
                "tray:power_status",
                power_text,
                false,
                None::<&str>,
            )?;
            power_sub = power_sub.item(&power_status_item);
        }
        if let Some(ref allow_text) = labels.allow_sleep {
            let allow_item = MenuItem::with_id(
                app_handle,
                "tray:allow_sleep",
                allow_text,
                true,
                None::<&str>,
            )?;
            power_sub = power_sub.item(&allow_item);
        }
        if let Some(p) = power {
            if labels.power_status_line.is_some() || labels.allow_sleep.is_some() {
                power_sub = power_sub.separator();
            }
            if let Some(ref keep_label) = labels.keep_running_label {
                let keep_item = CheckMenuItem::with_id(
                    app_handle,
                    "tray:toggle_keep_running",
                    keep_label,
                    true,
                    p.keep_running,
                    None::<&str>,
                )?;
                power_sub = power_sub.item(&keep_item);
            }
            if let Some(ref prevent_label) = labels.prevent_sleep_label {
                let prevent_item = CheckMenuItem::with_id(
                    app_handle,
                    "tray:toggle_prevent_sleep",
                    prevent_label,
                    p.supported,
                    p.supported && p.prevent_sleep,
                    None::<&str>,
                )?;
                power_sub = power_sub.item(&prevent_item);
            }
            if let Some(ref grace_title) = labels.grace_submenu_label {
                let presets: [(u32, Option<&String>); 5] = [
                    (0, labels.grace_immediate.as_ref()),
                    (120, labels.grace_2m.as_ref()),
                    (300, labels.grace_5m.as_ref()),
                    (900, labels.grace_15m.as_ref()),
                    (1800, labels.grace_30m.as_ref()),
                ];
                let mut grace_sub = SubmenuBuilder::new(app_handle, grace_title);
                let mut matched_preset = false;
                for (secs, maybe_label) in presets {
                    if let Some(text) = maybe_label {
                        let checked = p.grace_seconds == secs;
                        if checked {
                            matched_preset = true;
                        }
                        let item = CheckMenuItem::with_id(
                            app_handle,
                            format!("{GRACE_ITEM_PREFIX}{secs}"),
                            text,
                            p.supported && p.prevent_sleep,
                            checked,
                            None::<&str>,
                        )?;
                        grace_sub = grace_sub.item(&item);
                    }
                }
                if !matched_preset {
                    if let Some(ref custom_text) = labels.grace_custom {
                        let custom_item = CheckMenuItem::with_id(
                            app_handle,
                            format!("{GRACE_ITEM_PREFIX}{}", p.grace_seconds),
                            custom_text,
                            false,
                            true,
                            None::<&str>,
                        )?;
                        grace_sub = grace_sub.item(&custom_item);
                    }
                }
                let built_grace = grace_sub.build()?;
                power_sub = power_sub.separator().item(&built_grace);
            }
        }
        let built_power = power_sub.build()?;
        builder = builder.item(&built_power);
    }

    let sep1 = PredefinedMenuItem::separator(app_handle)?;
    let show_item = MenuItem::with_id(
        app_handle,
        "tray:show",
        &labels.show_window,
        true,
        None::<&str>,
    )?;
    let new_thread_item = MenuItem::with_id(
        app_handle,
        "tray:new_thread",
        &labels.new_thread,
        true,
        Some("CmdOrCtrl+N"),
    )?;
    let open_folder_item = MenuItem::with_id(
        app_handle,
        "tray:open_folder",
        &labels.open_folder,
        true,
        Some("CmdOrCtrl+O"),
    )?;
    let palette_item = MenuItem::with_id(
        app_handle,
        "tray:command_palette",
        &labels.command_palette,
        true,
        Some("CmdOrCtrl+K"),
    )?;
    let sep2 = PredefinedMenuItem::separator(app_handle)?;
    let settings_item = MenuItem::with_id(
        app_handle,
        "tray:settings",
        &labels.settings,
        true,
        Some("CmdOrCtrl+,"),
    )?;
    let sep3 = PredefinedMenuItem::separator(app_handle)?;
    let quit_item = MenuItem::with_id(
        app_handle,
        "tray:quit",
        &labels.quit,
        true,
        None::<&str>,
    )?;

    builder
        .item(&sep1)
        .item(&show_item)
        .item(&new_thread_item)
        .item(&open_folder_item)
        .item(&palette_item)
        .item(&sep2)
        .item(&settings_item)
        .item(&sep3)
        .item(&quit_item)
        .build()
}

/// Builds a custom macOS application menu that preserves standard Edit/Window
/// accelerators while omitting `Cmd+Q` on the Quit item so keyboard `⌘Q` flows
/// into the Hold-to-Quit progress indicator instead of terminating immediately.
#[cfg(target_os = "macos")]
pub fn build_macos_app_menu<R: Runtime>(
    app_handle: &AppHandle<R>,
    labels: &TrayLabels,
) -> tauri::Result<Menu<R>> {
    let settings_item = MenuItem::with_id(
        app_handle,
        "app_menu:settings",
        &labels.settings,
        true,
        Some("CmdOrCtrl+,"),
    )?;
    let quit_item = MenuItem::with_id(
        app_handle,
        "app_menu:quit",
        &labels.quit,
        true,
        None::<&str>,
    )?;

    let app_submenu = SubmenuBuilder::new(app_handle, "Mira")
        .about(None)
        .separator()
        .item(&settings_item)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&quit_item)
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app_handle, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let close_window_label = labels
        .close_window
        .as_deref()
        .unwrap_or("Close Window");
    let close_window_item = MenuItem::with_id(
        app_handle,
        "app_menu:close_window",
        close_window_label,
        true,
        Some("CmdOrCtrl+W"),
    )?;

    let window_submenu = SubmenuBuilder::new(app_handle, "Window")
        .minimize()
        .maximize()
        .separator()
        .item(&close_window_item)
        .build()?;

    MenuBuilder::new(app_handle)
        .item(&app_submenu)
        .item(&edit_submenu)
        .item(&window_submenu)
        .build()
}

/// Renders a crisp 44x44 (@2x Retina) monochrome template icon matching Mira's
/// four-point star + companion dot mark so macOS automatically tints it for
/// light and dark menu bars.
fn build_macos_template_icon() -> Image<'static> {
    const SIZE: usize = 44;
    const SAMPLES: usize = 4;
    let mut rgba = vec![0u8; SIZE * SIZE * 4];

    // Normalized coordinates [0, 1] aligned with `apps/desktop/src-tauri/icons/icon.svg`
    // (content bounds [100..924]):
    // - Four-point concave star centered at (0.62, 0.39), radius 0.32
    // - Companion dot centered at (0.26, 0.75), radius 0.082
    // - Three subtle dotted-arc beads connecting dot -> star along the cubic curve
    let star_cx = 0.62_f32;
    let star_cy = 0.39_f32;
    let star_r = 0.32_f32;
    let dot_cx = 0.26_f32;
    let dot_cy = 0.75_f32;
    let dot_r = 0.082_f32;
    let arc_dots: [(f32, f32, f32); 3] = [
        (0.285, 0.59, 0.032),
        (0.355, 0.485, 0.032),
        (0.455, 0.425, 0.032),
    ];

    for y in 0..SIZE {
        for x in 0..SIZE {
            let mut hits = 0usize;
            for sy in 0..SAMPLES {
                for sx in 0..SAMPLES {
                    let u = (x as f32 + (sx as f32 + 0.5) / SAMPLES as f32) / SIZE as f32;
                    let v = (y as f32 + (sy as f32 + 0.5) / SAMPLES as f32) / SIZE as f32;

                    // Astroid / superellipse four-point star matching icon.svg concavity
                    let dx = ((u - star_cx) / star_r).abs();
                    let dy = ((v - star_cy) / star_r).abs();
                    let in_star = dx <= 1.0
                        && dy <= 1.0
                        && (dx.powf(0.54) + dy.powf(0.54)) <= 1.0;

                    let ddx = u - dot_cx;
                    let ddy = v - dot_cy;
                    let in_dot = (ddx * ddx + ddy * ddy) <= (dot_r * dot_r);

                    let in_arc = arc_dots.iter().any(|&(ax, ay, ar)| {
                        let adx = u - ax;
                        let ady = v - ay;
                        (adx * adx + ady * ady) <= (ar * ar)
                    });

                    if in_star || in_dot || in_arc {
                        hits += 1;
                    }
                }
            }

            let alpha = ((hits * 255 + (SAMPLES * SAMPLES) / 2) / (SAMPLES * SAMPLES)) as u8;
            let idx = (y * SIZE + x) * 4;
            rgba[idx] = 0;
            rgba[idx + 1] = 0;
            rgba[idx + 2] = 0;
            rgba[idx + 3] = alpha;
        }
    }

    Image::new_owned(rgba, SIZE as u32, SIZE as u32)
}

#[cfg(target_os = "macos")]
fn build_macos_tray_muda_menu(
    labels: &TrayLabels,
    active_items: &[TraySessionEntry],
    unattended_on: bool,
    power: Option<&TrayPowerPayload>,
) -> muda::Result<muda::Menu> {
    use muda::accelerator::{Accelerator, Code, Modifiers};
    use muda::{CheckMenuItem as MudaCheck, Menu as MudaMenu, MenuItem as MudaItem, PredefinedMenuItem as MudaSep, Submenu as MudaSubmenu};

    let menu = MudaMenu::new();
    let status_item = MudaItem::with_id("tray:status", &labels.status_line, false, None);
    menu.append(&status_item)?;

    for entry in active_items.iter().take(6) {
        let item_id = format!("{SESSION_ITEM_PREFIX}{}", entry.id);
        let item = MudaItem::with_id(item_id, &entry.label, true, None);
        menu.append(&item)?;
    }

    if let Some(ref unatt_label) = labels.unattended_label {
        menu.append(&MudaSep::separator())?;
        let unatt_item = MudaCheck::with_id(
            "tray:toggle_unattended",
            unatt_label,
            true,
            unattended_on,
            None,
        );
        menu.append(&unatt_item)?;
    }

    if labels.power_status_line.is_some() || labels.allow_sleep.is_some() || power.is_some() {
        menu.append(&MudaSep::separator())?;

        let submenu_title = labels
            .power_submenu_label
            .as_deref()
            .unwrap_or("运行与休眠");
        let power_sub = MudaSubmenu::new(submenu_title, true);

        if let Some(ref power_text) = labels.power_status_line {
            let power_status_item = MudaItem::with_id("tray:power_status", power_text, false, None);
            power_sub.append(&power_status_item)?;
        }
        if let Some(ref allow_text) = labels.allow_sleep {
            let allow_item = MudaItem::with_id("tray:allow_sleep", allow_text, true, None);
            power_sub.append(&allow_item)?;
        }
        if let Some(p) = power {
            if labels.power_status_line.is_some() || labels.allow_sleep.is_some() {
                power_sub.append(&MudaSep::separator())?;
            }
            if let Some(ref keep_label) = labels.keep_running_label {
                let keep_item = MudaCheck::with_id(
                    "tray:toggle_keep_running",
                    keep_label,
                    true,
                    p.keep_running,
                    None,
                );
                power_sub.append(&keep_item)?;
            }
            if let Some(ref prevent_label) = labels.prevent_sleep_label {
                let prevent_item = MudaCheck::with_id(
                    "tray:toggle_prevent_sleep",
                    prevent_label,
                    p.supported,
                    p.supported && p.prevent_sleep,
                    None,
                );
                power_sub.append(&prevent_item)?;
            }
            if let Some(ref grace_title) = labels.grace_submenu_label {
                let presets: [(u32, Option<&String>); 5] = [
                    (0, labels.grace_immediate.as_ref()),
                    (120, labels.grace_2m.as_ref()),
                    (300, labels.grace_5m.as_ref()),
                    (900, labels.grace_15m.as_ref()),
                    (1800, labels.grace_30m.as_ref()),
                ];
                let grace_sub = MudaSubmenu::new(grace_title, true);
                let mut matched_preset = false;
                for (secs, maybe_label) in presets {
                    if let Some(text) = maybe_label {
                        let checked = p.grace_seconds == secs;
                        if checked {
                            matched_preset = true;
                        }
                        let item = MudaCheck::with_id(
                            format!("{GRACE_ITEM_PREFIX}{secs}"),
                            text,
                            p.supported && p.prevent_sleep,
                            checked,
                            None,
                        );
                        grace_sub.append(&item)?;
                    }
                }
                if !matched_preset {
                    if let Some(ref custom_text) = labels.grace_custom {
                        let custom_item = MudaCheck::with_id(
                            format!("{GRACE_ITEM_PREFIX}{}", p.grace_seconds),
                            custom_text,
                            false,
                            true,
                            None,
                        );
                        grace_sub.append(&custom_item)?;
                    }
                }
                power_sub.append(&MudaSep::separator())?;
                power_sub.append(&grace_sub)?;
            }
        }
        menu.append(&power_sub)?;
    }

    menu.append(&MudaSep::separator())?;
    menu.append(&MudaItem::with_id("tray:show", &labels.show_window, true, None))?;
    menu.append(&MudaItem::with_id(
        "tray:new_thread",
        &labels.new_thread,
        true,
        Some(Accelerator::new(Modifiers::META, Code::KeyN)),
    ))?;
    menu.append(&MudaItem::with_id(
        "tray:open_folder",
        &labels.open_folder,
        true,
        Some(Accelerator::new(Modifiers::META, Code::KeyO)),
    ))?;
    menu.append(&MudaItem::with_id(
        "tray:command_palette",
        &labels.command_palette,
        true,
        Some(Accelerator::new(Modifiers::META, Code::KeyK)),
    ))?;
    menu.append(&MudaSep::separator())?;
    menu.append(&MudaItem::with_id(
        "tray:settings",
        &labels.settings,
        true,
        Some(Accelerator::new(Modifiers::META, Code::Comma)),
    ))?;
    menu.append(&MudaSep::separator())?;
    menu.append(&MudaItem::with_id("tray:quit", &labels.quit, true, None))?;

    Ok(menu)
}

/// Anchors the native macOS tray `NSMenu` directly to the live `NSStatusBarButton`
/// bounds via `popUpMenuPositioningItem:atLocation:inView:`.
///
/// This avoids `tray-icon`'s `statusItem.setMenu + performClick` workaround, which
/// suffers from horizontal offset drift on macOS Sequoia/Tahoe when neighboring
/// menu bar items dynamically resize.
#[cfg(target_os = "macos")]
fn popup_macos_tray_menu<R: Runtime>(tray: &tauri::tray::TrayIcon<R>, shell: &ShellState) {
    use muda::ContextMenu;
    use objc2_app_kit::NSMenu;
    use objc2_foundation::{MainThreadMarker, NSPoint};

    let snapshot = shell
        .macos_tray_snapshot
        .lock()
        .expect("macos tray snapshot lock poisoned")
        .clone();

    let _ = tray.with_inner_tray_icon(move |inner| {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let Some(ns_status_item) = inner.ns_status_item() else {
            return;
        };
        let Some(button) = ns_status_item.button(mtm) else {
            return;
        };
        let Ok(muda_menu) = build_macos_tray_muda_menu(
            &snapshot.labels,
            &snapshot.active_items,
            snapshot.unattended_on,
            snapshot.power.as_ref(),
        ) else {
            return;
        };
        let ptr = muda_menu.ns_menu().cast::<NSMenu>();
        if ptr.is_null() {
            return;
        }
        let ns_menu = unsafe { &*ptr };
        let bounds = button.bounds();
        let anchor = NSPoint::new(0.0, bounds.size.height + 4.0);
        button.highlight(true);
        let _ = ns_menu.popUpMenuPositioningItem_atLocation_inView(None, anchor, Some(&button));
        button.highlight(false);
        // Keep `muda_menu` alive until after `popUpMenuPositioningItem` returns.
        drop(muda_menu);
    });
}

pub fn setup_tray_and_menus<R: Runtime>(
    app_handle: &AppHandle<R>,
    shell: ShellState,
) -> tauri::Result<()> {
    let initial_labels = default_tray_labels();

    #[cfg(target_os = "macos")]
    {
        let app_menu = build_macos_app_menu(app_handle, &initial_labels)?;
        app_handle.set_menu(app_menu)?;
        *shell
            .last_app_menu_labels
            .lock()
            .expect("app menu labels lock poisoned") = Some((
            initial_labels.settings.clone(),
            initial_labels.quit.clone(),
            initial_labels
                .close_window
                .clone()
                .unwrap_or_else(|| "Close Window".into()),
        ));
        *shell
            .macos_tray_snapshot
            .lock()
            .expect("macos tray snapshot lock poisoned") = MacOsTraySnapshot {
            labels: initial_labels.clone(),
            active_items: Vec::new(),
            unattended_on: false,
            power: None,
        };
        *shell
            .last_tooltip
            .lock()
            .expect("tooltip lock poisoned") = Some(initial_labels.tooltip.clone());
    }

    let menu_shell = shell.clone();
    app_handle.on_menu_event(move |handle, event| {
        handle_menu_action(handle, &menu_shell, event.id().as_ref());
    });

    #[cfg(not(target_os = "macos"))]
    let tray_menu = build_tray_menu(app_handle, &initial_labels, &[], false, None)?;

    let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(&initial_labels.tooltip)
        .show_menu_on_left_click(false);

    #[cfg(not(target_os = "macos"))]
    {
        tray_builder = tray_builder.menu(&tray_menu);
    }

    #[cfg(target_os = "macos")]
    {
        tray_builder = tray_builder.icon_templated(build_macos_template_icon());
    }

    #[cfg(not(target_os = "macos"))]
    if let Some(default_icon) = app_handle.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(default_icon);
    }

    #[cfg(target_os = "macos")]
    let event_shell = shell.clone();

    tray_builder
        .on_tray_icon_event(move |tray, event| {
            #[cfg(not(target_os = "macos"))]
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_and_focus_main_window(tray.app_handle());
            }
            #[cfg(target_os = "macos")]
            if let TrayIconEvent::Click {
                button: MouseButton::Left | MouseButton::Right,
                button_state: MouseButtonState::Down,
                ..
            } = event
            {
                popup_macos_tray_menu(tray, &event_shell);
            }
        })
        .build(app_handle)?;

    Ok(())
}

/// Installs an in-process AppKit `NSEvent` local monitor for `⌘Q`.
///
/// Why this is needed on macOS:
/// 1. Consuming `⌘Q` `KeyDown` prevents macOS from playing `NSBeep()` when `⌘Q`
///    is unbound from the native menu bar.
/// 2. `WKWebView` suppresses DOM `keyup` for letter keys while `Command` is held;
///    monitoring `NSEventType::KeyUp` and `NSEventType::FlagsChanged` in-process
///    detects releasing either `Q` or `⌘` immediately without requiring any
///    macOS Accessibility / Input Monitoring permissions.
#[cfg(target_os = "macos")]
pub fn install_macos_cmd_q_monitor(app_handle: AppHandle, shell: ShellState) {
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSEventType};

    let is_q_key = |event: &NSEvent| -> bool {
        event
            .charactersIgnoringModifiers()
            .map(|s| s.to_string().eq_ignore_ascii_case("q"))
            .unwrap_or(false)
    };

    let cmd_q_active = shell.cmd_q_held.clone();
    let quit_pending = shell.quit_on_release.clone();
    let released = move |app_handle: &AppHandle| {
        if shell.quit_on_release.load(Ordering::SeqCst) {
            shell.request_quit(app_handle);
        } else {
            let _ = app_handle.emit("app:quit-key-up", ());
        }
    };
    let mask = NSEventMask::KeyDown | NSEventMask::KeyUp | NSEventMask::FlagsChanged;

    let block = RcBlock::new(move |event_ptr: NonNull<NSEvent>| -> *mut NSEvent {
        let event = unsafe { event_ptr.as_ref() };
        let event_type = event.r#type();
        let flags = event.modifierFlags() & NSEventModifierFlags::DeviceIndependentFlagsMask;

        if event_type == NSEventType::KeyDown {
            let only_command = flags.contains(NSEventModifierFlags::Command)
                && !flags.contains(NSEventModifierFlags::Control)
                && !flags.contains(NSEventModifierFlags::Option)
                && !flags.contains(NSEventModifierFlags::Shift);

            if only_command && is_q_key(event) {
                let repeat = event.isARepeat();
                if !repeat && !quit_pending.load(Ordering::SeqCst) {
                    show_and_focus_main_window(&app_handle);
                }
                cmd_q_active.store(true, Ordering::SeqCst);
                let _ = app_handle.emit("app:quit-key-down", QuitKeyDownPayload { repeat });
                return std::ptr::null_mut();
            }

            if cmd_q_active.swap(false, Ordering::SeqCst) {
                released(&app_handle);
            }
        } else if event_type == NSEventType::KeyUp {
            if is_q_key(event) && cmd_q_active.swap(false, Ordering::SeqCst) {
                released(&app_handle);
                if flags.contains(NSEventModifierFlags::Command) {
                    return std::ptr::null_mut();
                }
            }
        } else if event_type == NSEventType::FlagsChanged
            && !flags.contains(NSEventModifierFlags::Command)
            && cmd_q_active.swap(false, Ordering::SeqCst)
        {
            released(&app_handle);
        }

        event_ptr.as_ptr()
    });

    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &block) };
    // Keep the local monitor registered for the entire lifetime of the process.
    std::mem::forget(monitor);
}

#[tauri::command]
pub fn sync_tray_state(
    app_handle: AppHandle,
    shell: State<'_, ShellState>,
    payload: TraySyncPayload,
) -> Result<(), String> {
    if let Some(keep_running) = payload.keep_running {
        shell.keep_running.store(keep_running, Ordering::SeqCst);
    } else if let Some(ref p) = payload.power {
        shell.keep_running.store(p.keep_running, Ordering::SeqCst);
    }

    #[cfg(not(target_os = "macos"))]
    if let Some(tray) = app_handle.tray_by_id(TRAY_ID) {
        let menu = build_tray_menu(
            &app_handle,
            &payload.labels,
            &payload.active_items,
            payload.unattended_on.unwrap_or(false),
            payload.power.as_ref(),
        )
        .map_err(|e| e.to_string())?;
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
        tray.set_tooltip(Some(&payload.labels.tooltip))
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "macos")]
    {
        *shell
            .macos_tray_snapshot
            .lock()
            .expect("macos tray snapshot lock poisoned") = MacOsTraySnapshot {
            labels: payload.labels.clone(),
            active_items: payload.active_items,
            unattended_on: payload.unattended_on.unwrap_or(false),
            power: payload.power,
        };

        let tooltip_changed = {
            let mut last = shell.last_tooltip.lock().expect("tooltip lock poisoned");
            if last.as_deref() != Some(payload.labels.tooltip.as_str()) {
                *last = Some(payload.labels.tooltip.clone());
                true
            } else {
                false
            }
        };
        if tooltip_changed {
            if let Some(tray) = app_handle.tray_by_id(TRAY_ID) {
                let _ = tray.set_tooltip(Some(&payload.labels.tooltip));
            }
        }

        let app_menu_changed = {
            let mut last = shell
                .last_app_menu_labels
                .lock()
                .expect("app menu labels lock poisoned");
            let next_triple = (
                payload.labels.settings.clone(),
                payload.labels.quit.clone(),
                payload
                    .labels
                    .close_window
                    .clone()
                    .unwrap_or_else(|| "Close Window".into()),
            );
            if last.as_ref() != Some(&next_triple) {
                *last = Some(next_triple);
                true
            } else {
                false
            }
        };
        if app_menu_changed {
            if let Ok(app_menu) = build_macos_app_menu(&app_handle, &payload.labels) {
                let _ = app_handle.set_menu(app_menu);
            }
        }
    }

    Ok(())
}

#[tauri::command]
pub fn set_keep_running(keep_running: bool, shell: State<'_, ShellState>) {
    shell.keep_running.store(keep_running, Ordering::SeqCst);
}

#[tauri::command]
pub fn close_main_window(app_handle: AppHandle, shell: State<'_, ShellState>) {
    close_or_hide_main_window(&app_handle, &shell);
}

#[tauri::command]
pub fn quit_app(app_handle: AppHandle, shell: State<'_, ShellState>) {
    shell.request_quit(&app_handle);
}

/// Completion of the hold-to-quit gesture.
#[tauri::command]
pub fn hold_quit_app(app_handle: AppHandle, shell: State<'_, ShellState>) {
    shell.request_hold_quit(&app_handle);
}
