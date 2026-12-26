mod notifications;
mod single_instance;
mod tray;
mod window_state;

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tray::ShellState;
use window_state::WindowStateManager;

#[cfg(unix)]
use std::os::unix::process::CommandExt;

const GRACEFUL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);
const INITIAL_BACKOFF: Duration = Duration::from_millis(500);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
const STABLE_UPTIME_THRESHOLD: Duration = Duration::from_secs(10);

#[derive(Default)]
struct CoreInner {
    ws_url: Option<String>,
    token: Option<String>,
    startup_ms: Option<u64>,
    child_pid: Option<u32>,
}

#[derive(Clone)]
struct CoreState {
    inner: Arc<Mutex<CoreInner>>,
    shutting_down: Arc<AtomicBool>,
    shutdown_signal: Arc<(Mutex<bool>, Condvar)>,
    exit_signal: Arc<(Mutex<bool>, Condvar)>,
}

impl Default for CoreState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(CoreInner::default())),
            shutting_down: Arc::new(AtomicBool::new(false)),
            shutdown_signal: Arc::new((Mutex::new(false), Condvar::new())),
            exit_signal: Arc::new((Mutex::new(true), Condvar::new())),
        }
    }
}

#[derive(Default)]
struct DeepLinkBuffer {
    ready: bool,
    pending: Vec<String>,
}

#[derive(Clone, Default)]
struct DeepLinkState {
    inner: Arc<Mutex<DeepLinkBuffer>>,
}

pub(crate) fn is_supported_deep_link(uri: &str) -> bool {
    let lower = uri.to_ascii_lowercase();
    lower.starts_with("mira://") || lower.starts_with("mira-dev://")
}

pub(crate) fn should_start_minimized_from_args<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut minimized = false;
    for arg in args {
        let trimmed = arg.as_ref().trim();
        if trimmed == "--minimized" || trimmed == "--hidden" {
            minimized = true;
        } else if !trimmed.is_empty()
            && trimmed.len() <= 4096
            && !trimmed.chars().any(char::is_control)
            && is_supported_deep_link(trimmed)
        {
            // Explicit startup deep links always reveal and focus the main window.
            return false;
        }
    }
    minimized
}

impl DeepLinkState {
    fn from_startup_args() -> Self {
        let mut pending = Vec::new();
        for arg in std::env::args().skip(1) {
            let trimmed = arg.trim();
            if trimmed.len() <= 4096
                && !trimmed.chars().any(char::is_control)
                && is_supported_deep_link(trimmed)
            {
                pending.push(trimmed.to_string());
            }
        }
        Self {
            inner: Arc::new(Mutex::new(DeepLinkBuffer {
                ready: false,
                pending,
            })),
        }
    }
}

fn dispatch_incoming_deep_links(
    app_handle: &AppHandle,
    state: &DeepLinkState,
    raw_urls: impl IntoIterator<Item = String>,
) {
    let valid: Vec<String> = raw_urls
        .into_iter()
        .map(|u| u.trim().to_string())
        .filter(|u| {
            !u.is_empty()
                && u.len() <= 4096
                && !u.chars().any(char::is_control)
                && is_supported_deep_link(u)
        })
        .collect();

    if valid.is_empty() {
        return;
    }

    tray::show_and_focus_main_window(app_handle);

    let emit_now = {
        let mut guard = state.inner.lock().expect("deeplink state lock poisoned");
        if guard.ready {
            true
        } else {
            guard.pending.extend(valid.iter().cloned());
            false
        }
    };

    if emit_now {
        for uri in valid {
            let _ = app_handle.emit("deeplink:open", uri);
        }
    }
}

pub(crate) fn parse_theme_mode_from_mira_config_yaml(raw: &str) -> Option<&'static str> {
    for line in raw.lines() {
        if line.is_empty() || line.starts_with(char::is_whitespace) {
            continue;
        }
        let Some(rest) = line.strip_prefix("theme:") else {
            continue;
        };
        let mut value_buf = String::with_capacity(rest.len());
        let mut in_single = false;
        let mut in_double = false;
        for ch in rest.chars() {
            match ch {
                '\'' if !in_double => {
                    in_single = !in_single;
                    value_buf.push(ch);
                }
                '"' if !in_single => {
                    in_double = !in_double;
                    value_buf.push(ch);
                }
                '#' if !in_single && !in_double => break,
                _ => value_buf.push(ch),
            }
        }
        let trimmed = value_buf.trim();
        let unquoted = if (trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2)
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2)
        {
            &trimmed[1..trimmed.len() - 1]
        } else {
            trimmed
        };
        return match unquoted.trim().to_ascii_lowercase().as_str() {
            "light" => Some("light"),
            "dark" => Some("dark"),
            "system" => Some("system"),
            _ => None,
        };
    }
    None
}

fn resolve_tauri_theme(mode: Option<&str>) -> Option<tauri::Theme> {
    match mode {
        Some("light") => Some(tauri::Theme::Light),
        Some("dark") => Some(tauri::Theme::Dark),
        _ => None,
    }
}

fn read_configured_tauri_theme() -> Option<tauri::Theme> {
    let config_path = resolve_mira_home_dir()?.join("config.yml");
    let raw = std::fs::read_to_string(config_path).ok()?;
    resolve_tauri_theme(parse_theme_mode_from_mira_config_yaml(&raw))
}

#[tauri::command]
fn set_window_theme(app_handle: AppHandle, theme: String) {
    let trimmed = theme.trim().to_ascii_lowercase();
    let target = match trimmed.as_str() {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        "system" => None,
        _ => return,
    };
    for window in app_handle.webview_windows().values() {
        let _ = window.set_theme(target);
    }
}

#[tauri::command]
fn take_pending_deep_links(state: State<'_, DeepLinkState>) -> Vec<String> {
    let mut guard = state.inner.lock().expect("deeplink state lock poisoned");
    guard.ready = true;
    std::mem::take(&mut guard.pending)
}

#[derive(Clone, Serialize)]
struct CoreInfo {
    ws_url: Option<String>,
    token: Option<String>,
    startup_ms: Option<u64>,
}

#[derive(Clone, Serialize)]
struct CoreCrashedPayload {
    code: Option<i32>,
    retry_in_ms: u64,
}

#[derive(Deserialize)]
struct CoreReadyLine {
    event: Option<String>,
    #[serde(rename = "wsUrl")]
    ws_url: Option<String>,
    token: Option<String>,
}

#[derive(Clone, Deserialize)]
struct CoreRunFile {
    pid: u32,
    host: String,
    port: u16,
    #[serde(rename = "wsUrl")]
    ws_url: String,
    token: String,
    #[serde(skip)]
    last_external_focus_at: u64,
}

#[derive(Deserialize)]
struct CoreHealthBody {
    status: Option<String>,
    pid: Option<u32>,
    #[serde(rename = "lastExternalFocusAt", default)]
    last_external_focus_at: u64,
}

fn resolve_user_home_dir() -> Option<PathBuf> {
    std::env::var("HOME")
        .ok()
        .or_else(|| std::env::var("USERPROFILE").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

pub(crate) fn resolve_mira_home_dir() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("MIRA_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    resolve_user_home_dir().map(|home| home.join(".mira"))
}

fn is_default_mira_home() -> bool {
    if let Ok(explicit_run) = std::env::var("MIRA_RUN_FILE") {
        if !explicit_run.trim().is_empty() {
            return false;
        }
    }
    let Some(user_home) = resolve_user_home_dir() else {
        return false;
    };
    let Some(mira_home) = resolve_mira_home_dir() else {
        return false;
    };
    let default_home = user_home.join(".mira");
    match (
        std::fs::canonicalize(&mira_home),
        std::fs::canonicalize(&default_home),
    ) {
        (Ok(a), Ok(b)) => a == b,
        _ => mira_home == default_home,
    }
}

fn resolve_core_run_file_path() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("MIRA_RUN_FILE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    resolve_mira_home_dir().map(|home| home.join("run").join("core.json"))
}

fn read_core_run_file(path: &Path) -> Option<CoreRunFile> {
    let raw = std::fs::read_to_string(path).ok()?;
    let parsed: CoreRunFile = serde_json::from_str(&raw).ok()?;
    if parsed.port == 0 || parsed.ws_url.is_empty() || parsed.token.is_empty() {
        return None;
    }
    Some(parsed)
}

struct CoreHealthProbe {
    last_external_focus_at: u64,
    pid: Option<u32>,
}

fn probe_core_http_health(host: &str, port: u16) -> Option<CoreHealthProbe> {
    let connect_host = if host.is_empty() || host == "0.0.0.0" {
        "127.0.0.1"
    } else if host == "::" {
        "::1"
    } else {
        host
    };
    // Core's event loop can stall briefly under load; a tight timeout here makes the
    // attach monitor misread a slow-but-alive Core as gone and force a reconnect.
    let timeout = Duration::from_millis(2_000);
    let Ok(mut addrs) = (connect_host, port).to_socket_addrs() else {
        return None;
    };
    let Some(addr) = addrs.next() else {
        return None;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return None;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let req = format!(
        "GET /health HTTP/1.1\r\nHost: {connect_host}:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return None;
    }
    let mut buf = [0u8; 512];
    let mut read_total = 0usize;
    while read_total < buf.len() {
        match stream.read(&mut buf[read_total..]) {
            Ok(0) => break,
            Ok(n) => read_total += n,
            Err(_) => break,
        }
    }
    if read_total == 0 {
        return None;
    }
    let resp = String::from_utf8_lossy(&buf[..read_total]);
    if !(resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200"))
        || !resp.contains("\"ok\"")
    {
        return None;
    }
    let parsed = resp
        .find('{')
        .and_then(|idx| serde_json::from_str::<CoreHealthBody>(&resp[idx..]).ok())
        .filter(|b| b.status.as_deref() == Some("ok"));
    Some(CoreHealthProbe {
        last_external_focus_at: parsed.as_ref().map(|b| b.last_external_focus_at).unwrap_or(0),
        pid: parsed.and_then(|b| b.pid),
    })
}

fn try_probe_running_core() -> Option<CoreRunFile> {
    let run_path = resolve_core_run_file_path()?;
    let mut info = read_core_run_file(&run_path)?;
    let probe = probe_core_http_health(&info.host, info.port)?;
    info.last_external_focus_at = probe.last_external_focus_at;
    Some(info)
}

#[cfg(target_os = "macos")]
const LAUNCHD_LABEL: &str = "app.mira.core";

#[cfg(target_os = "macos")]
fn launchd_plist_path() -> Option<PathBuf> {
    resolve_user_home_dir().map(|home| {
        home.join("Library")
            .join("LaunchAgents")
            .join(format!("{LAUNCHD_LABEL}.plist"))
    })
}

fn is_launchd_daemon_installed() -> bool {
    #[cfg(target_os = "macos")]
    {
        if !is_default_mira_home() {
            return false;
        }
        return launchd_plist_path().is_some_and(|p| p.is_file());
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(target_os = "macos")]
fn kickstart_launchd_daemon() {
    let uid = unsafe { libc::getuid() };
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{LAUNCHD_LABEL}");
    let status = Command::new("/bin/launchctl")
        .args(["kickstart", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if !status.is_ok_and(|s| s.success()) {
        if let Some(plist) = launchd_plist_path().filter(|p| p.is_file()) {
            let _ = Command::new("/bin/launchctl")
                .arg("bootstrap")
                .arg(&domain)
                .arg(&plist)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            let _ = Command::new("/bin/launchctl")
                .args(["kickstart", &target])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

fn try_kickstart_launchd_and_wait(
    shutting_down: &AtomicBool,
    shutdown_signal: &(Mutex<bool>, Condvar),
) -> Option<CoreRunFile> {
    #[cfg(target_os = "macos")]
    {
        kickstart_launchd_daemon();
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if shutting_down.load(Ordering::SeqCst) {
                return None;
            }
            if let Some(info) = try_probe_running_core() {
                return Some(info);
            }
            if !sleep_with_shutdown(shutting_down, shutdown_signal, Duration::from_millis(120)) {
                return None;
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (shutting_down, shutdown_signal);
    }
    None
}

#[tauri::command]
fn get_core_info(state: State<'_, CoreState>) -> CoreInfo {
    let current = {
        let guard = state.inner.lock().expect("core state lock poisoned");
        (
            guard.child_pid,
            CoreInfo {
                ws_url: guard.ws_url.clone(),
                token: guard.token.clone(),
                startup_ms: guard.startup_ms,
            },
        )
    };

    // In attach mode (no owned sidecar child), refresh from `run/core.json` if
    // the resident daemon restarted and rotated its ephemeral WebSocket token.
    if current.0.is_none() {
        if let Some(run_path) = resolve_core_run_file_path() {
            if let Some(fresh) = read_core_run_file(&run_path) {
                let needs_sync = current.1.ws_url.as_deref() != Some(fresh.ws_url.as_str())
                    || current.1.token.as_deref() != Some(fresh.token.as_str());
                if needs_sync && probe_core_http_health(&fresh.host, fresh.port).is_some() {
                    let mut guard = state.inner.lock().expect("core state lock poisoned");
                    if guard.child_pid.is_none() {
                        guard.ws_url = Some(fresh.ws_url.clone());
                        guard.token = Some(fresh.token.clone());
                    }
                    return CoreInfo {
                        ws_url: Some(fresh.ws_url),
                        token: Some(fresh.token),
                        startup_ms: current.1.startup_ms,
                    };
                }
            }
        }
    }

    current.1
}

/// Native folder picker for "Open folder". Returns `None` when cancelled.
#[tauri::command]
async fn pick_project_folder(window: tauri::WebviewWindow) -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .pick_folder()
        .await
        .map(|folder| folder.path().to_string_lossy().into_owned())
}

/// Native multi-file picker for Composer "+ -> Files". Returns empty Vec when cancelled.
#[tauri::command]
async fn pick_files(
    window: tauri::WebviewWindow,
    directory: Option<String>,
) -> Vec<String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_parent(&window);
    if let Some(dir) = directory {
        let p = std::path::Path::new(&dir);
        if p.is_dir() {
            dialog = dialog.set_directory(p);
        }
    }
    dialog
        .pick_files()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|f| f.path().to_string_lossy().into_owned())
        .collect()
}

/// Native multi-image picker for Composer "+ -> Images". Returns empty Vec when cancelled.
#[tauri::command]
async fn pick_images(
    window: tauri::WebviewWindow,
    directory: Option<String>,
) -> Vec<String> {
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .add_filter(
            "Images",
            &[
                "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico", "tif", "tiff",
            ],
        );
    if let Some(dir) = directory {
        let p = std::path::Path::new(&dir);
        if p.is_dir() {
            dialog = dialog.set_directory(p);
        }
    }
    dialog
        .pick_files()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|f| f.path().to_string_lossy().into_owned())
        .collect()
}

/// Reads copied file paths from the native OS clipboard (e.g. Finder ⌘C on macOS)
/// so pasted files resolve to their real paths instead of low-res Finder file icons.
#[tauri::command]
fn read_clipboard_files() -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL};
        use objc2_foundation::NSURL;

        let pb = NSPasteboard::generalPasteboard();
        let Some(items) = pb.pasteboardItems() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for item in items.iter() {
            let Some(url_str) = (unsafe { item.stringForType(NSPasteboardTypeFileURL) }) else {
                continue;
            };
            let Some(ns_url) = NSURL::URLWithString(&url_str) else {
                continue;
            };
            let resolved_url = ns_url.filePathURL().unwrap_or(ns_url);
            if let Some(path_ns) = resolved_url.path() {
                let p = path_ns.to_string();
                if !p.is_empty() && std::path::Path::new(&p).exists() {
                    out.push(p);
                }
            }
        }
        out
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

#[derive(Serialize)]
struct ClassifiedPaths {
    directories: Vec<String>,
    files: Vec<String>,
}

/// Splits drag-drop filesystem paths into existing directories vs existing regular files.
#[tauri::command]
fn classify_dropped_paths(paths: Vec<String>) -> ClassifiedPaths {
    let mut directories = Vec::new();
    let mut files = Vec::new();
    for path in paths {
        let p = std::path::Path::new(&path);
        if p.is_dir() {
            directories.push(path);
        } else if p.is_file() {
            files.push(path);
        }
    }
    ClassifiedPaths { directories, files }
}

/// Keeps only existing directories from a drag-drop payload; dropped files are not projects.
#[tauri::command]
fn filter_directories(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|path| std::path::Path::new(path).is_dir())
        .collect()
}

/// Spawns a short-lived helper command and reaps its exit status on a background
/// thread so macOS/Linux never accumulate `<defunct>` zombie processes.
pub(crate) fn spawn_and_reap(mut cmd: Command) -> Result<(), String> {
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(unix)]
static CACHED_LOGIN_PATH: OnceLock<Mutex<Option<String>>> = OnceLock::new();
#[cfg(unix)]
static SHELL_PATH_REFRESH_SPAWNED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
fn shell_path_cache_file() -> Option<PathBuf> {
    resolve_mira_home_dir().map(|home| home.join("run").join("shell-path.cache"))
}

#[cfg(unix)]
fn push_unique_paths(entries: &mut Vec<String>, raw: &str) {
    for seg in raw.split(':') {
        let s = seg.trim();
        if !s.is_empty() && !entries.iter().any(|e| e == s) {
            entries.push(s.to_string());
        }
    }
}

#[cfg(unix)]
fn probe_login_shell_path_blocking() -> String {
    let mut entries: Vec<String> = Vec::new();

    // Prefer non-interactive login shell (`-lc`) first to skip interactive prompt
    // plugins (oh-my-zsh, compinit, starship) that often stall 300ms-2000ms; fall back
    // to `-ilc` only if `-lc` produced no entries.
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    for flag in ["-lc", "-ilc"] {
        if !entries.is_empty() {
            break;
        }
        if let Ok(mut child) = Command::new(&shell)
            .args([flag, "printf %s \"$PATH\""])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut exited = false;
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => {
                        exited = true;
                        break;
                    }
                    Ok(None) => std::thread::sleep(Duration::from_millis(15)),
                    Err(_) => break,
                }
            }
            if !exited {
                let _ = child.kill();
                let _ = child.wait();
            } else if let Some(mut out) = child.stdout.take() {
                let mut buf = String::new();
                if std::io::Read::read_to_string(&mut out, &mut buf).is_ok() {
                    push_unique_paths(&mut entries, &buf);
                }
            }
        }
    }

    if let Ok(current) = std::env::var("PATH") {
        push_unique_paths(&mut entries, &current);
    }

    let home = std::env::var("HOME").unwrap_or_default();
    let fallbacks = [
        "/opt/homebrew/bin".to_string(),
        "/opt/homebrew/sbin".to_string(),
        "/usr/local/bin".to_string(),
        format!("{home}/.bun/bin"),
        format!("{home}/.cargo/bin"),
        format!("{home}/.local/bin"),
        "/usr/bin".to_string(),
        "/bin".to_string(),
    ];
    for dir in fallbacks {
        if !dir.is_empty() && !entries.iter().any(|e| e == &dir) {
            entries.push(dir);
        }
    }

    let resolved = entries.join(":");
    if let Some(cache_file) = shell_path_cache_file() {
        if let Some(parent) = cache_file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&cache_file, &resolved);
    }
    if let Ok(mut guard) = CACHED_LOGIN_PATH.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some(resolved.clone());
    }
    resolved
}

/// Resolves a rich `PATH` for the Core sidecar when launched from Finder/Dock
/// (where macOS/Linux GUI apps inherit a minimal system PATH lacking Homebrew,
/// bun, node, gh, rg, cargo, etc.).
#[cfg(unix)]
fn resolve_login_shell_path() -> String {
    let mem_cache = CACHED_LOGIN_PATH.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = mem_cache.lock() {
        if let Some(cached) = guard.as_ref() {
            return cached.clone();
        }
    }

    if let Some(cache_file) = shell_path_cache_file() {
        if let Ok(raw) = std::fs::read_to_string(&cache_file) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let cached = trimmed.to_string();
                if let Ok(mut guard) = mem_cache.lock() {
                    *guard = Some(cached.clone());
                }
                if !SHELL_PATH_REFRESH_SPAWNED.swap(true, Ordering::SeqCst) {
                    std::thread::spawn(|| {
                        let _ = probe_login_shell_path_blocking();
                    });
                }
                return cached;
            }
        }
    }

    SHELL_PATH_REFRESH_SPAWNED.store(true, Ordering::SeqCst);
    probe_login_shell_path_blocking()
}

/// Project context menu "Reveal in Finder": reveals the folder in the platform file manager.
#[tauri::command]
fn reveal_path(path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.chars().any(char::is_control) {
        return Err("Invalid path".to_string());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let lower = trimmed.to_ascii_lowercase();
        if lower.contains("://") || !std::path::Path::new(trimmed).exists() {
            return Err("Path does not exist".to_string());
        }
    }
    #[cfg(target_os = "macos")]
    let cmd = {
        let mut c = Command::new("open");
        c.arg("-R").arg(trimmed);
        c
    };
    #[cfg(target_os = "windows")]
    let cmd = {
        let mut c = Command::new("explorer");
        c.arg(format!("/select,{trimmed}"));
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(trimmed);
        c
    };
    spawn_and_reap(cmd)
}

/// Opens a validated external `http://`, `https://`, or `mailto:` URL in the system default browser.
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(char::is_control)
        || !(lower.starts_with("https://")
            || lower.starts_with("http://")
            || lower.starts_with("mailto:"))
    {
        return Err("Unsupported or unsafe external URL".to_string());
    }
    #[cfg(target_os = "macos")]
    let cmd = {
        let mut c = Command::new("open");
        c.arg(trimmed);
        c
    };
    #[cfg(target_os = "windows")]
    let cmd = {
        let mut c = Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler").arg(trimmed);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(trimmed);
        c
    };
    spawn_and_reap(cmd)
}

/// Label of the detached native OS browser viewport window.
pub const BROWSER_POPOUT_LABEL: &str = "browser-popout";

fn format_browser_popout_title(title: Option<&str>) -> String {
    match title.map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => format!("Mira Browser — {t}"),
        None => "Mira Browser".to_string(),
    }
}

fn sanitize_popout_tab_id(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect()
}

/// Opens (or brings to the front) an independent, freely-draggable native OS window
/// hosting the live browser viewport (`index.html?popout=browser`).
///
/// Must be `async` so Tauri runs it off the main UI thread — on Windows WebView2, calling
/// `WebviewWindowBuilder::build()` inside a synchronous `#[tauri::command]` deadlocks the
/// WebView2 message loop, leaving the popout window black and uncloseable.
#[tauri::command]
async fn open_browser_popout_window(
    app_handle: AppHandle,
    tab_id: Option<String>,
    title: Option<String>,
) -> Result<bool, String> {
    let win_title = format_browser_popout_title(title.as_deref());
    let clean_tab_id = tab_id
        .as_deref()
        .map(sanitize_popout_tab_id)
        .filter(|s| !s.is_empty());

    if let Some(existing) = app_handle.get_webview_window(BROWSER_POPOUT_LABEL) {
        let _ = existing.set_title(&win_title);
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        if let Some(tid) = clean_tab_id {
            let _ = app_handle.emit("mira://browser-popout-select-tab", tid);
        }
        let _ = app_handle.emit("mira://browser-popout-state", true);
        return Ok(true);
    }

    let app_url = match clean_tab_id {
        Some(ref tid) => format!("index.html?popout=browser&tabId={tid}"),
        None => "index.html?popout=browser".to_string(),
    };

    tauri::WebviewWindowBuilder::new(
        &app_handle,
        BROWSER_POPOUT_LABEL,
        tauri::WebviewUrl::App(app_url.into()),
    )
    .title(&win_title)
    .theme(read_configured_tauri_theme())
    .inner_size(1200.0, 820.0)
    .min_inner_size(480.0, 380.0)
    .resizable(true)
    .decorations(true)
    .focused(true)
    .build()
    .map_err(|e| e.to_string())?;

    let _ = app_handle.emit("mira://browser-popout-state", true);
    Ok(true)
}

/// Closes the detached browser OS window and docks the live viewport back into the main window sidebar.
///
/// Kept `async` to avoid re-entrant WebView2 teardown deadlocks on Windows when invoked from
/// inside the popout window itself.
#[tauri::command]
async fn close_browser_popout_window(app_handle: AppHandle) -> Result<bool, String> {
    if let Some(existing) = app_handle.get_webview_window(BROWSER_POPOUT_LABEL) {
        let _ = existing.close();
    }
    let _ = app_handle.emit("mira://browser-popout-state", false);
    tray::show_and_focus_main_window(&app_handle);
    Ok(false)
}

/// Updates the native OS titlebar of the detached browser window when the active tab changes.
#[tauri::command]
fn set_browser_popout_title(app_handle: AppHandle, title: Option<String>) {
    if let Some(existing) = app_handle.get_webview_window(BROWSER_POPOUT_LABEL) {
        let _ = existing.set_title(&format_browser_popout_title(title.as_deref()));
    }
}

/// Reports whether the detached browser OS window is currently open.
#[tauri::command]
fn is_browser_popout_open(app_handle: AppHandle) -> bool {
    app_handle.get_webview_window(BROWSER_POPOUT_LABEL).is_some()
}

/// Forwards a captured screenshot path from the detached browser window into the main window composer.
#[tauri::command]
fn forward_browser_screenshot_to_main(app_handle: AppHandle, path: String) {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return;
    }
    let _ = app_handle.emit("mira://browser-attach-screenshot", trimmed.to_string());
    tray::show_and_focus_main_window(&app_handle);
}

/// Brings the main window to the foreground (used when clicking a notification).
#[tauri::command]
fn focus_main_window(app_handle: AppHandle) {
    tray::show_and_focus_main_window(&app_handle);
}

/// Reports whether the main desktop window is currently focused and visible.
#[tauri::command]
fn is_window_focused(window: tauri::WebviewWindow) -> bool {
    let focused = window.is_focused().unwrap_or(false);
    let visible = window.is_visible().unwrap_or(false);
    focused && visible
}

/// Returns the current display's hardware refresh rate in Hz (e.g. 30, 60, 120),
/// so the Performance HUD calibrates FPS and jank thresholds to the active monitor
/// instead of hardcoding 60 Hz on 30 Hz external displays.
#[tauri::command]
async fn get_display_refresh_rate_hz(window: tauri::WebviewWindow) -> Option<u32> {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel::<Option<u32>>();
        let win = window.clone();
        if window
            .run_on_main_thread(move || {
                let hz = win.ns_window().ok().and_then(|raw| {
                    if raw.is_null() {
                        return None;
                    }
                    let ns_window = unsafe { &*(raw as *const objc2_app_kit::NSWindow) };
                    let screen = ns_window.screen()?;
                    let fps = screen.maximumFramesPerSecond();
                    if fps > 0 && fps <= 480 {
                        Some(fps as u32)
                    } else {
                        None
                    }
                });
                let _ = tx.send(hz);
            })
            .is_err()
        {
            return None;
        }
        rx.recv_timeout(std::time::Duration::from_millis(250))
            .ok()
            .flatten()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        None
    }
}

/// Relaunches a fresh desktop app instance (`open -n <Mira.app>` on macOS) and quits
/// the outdated window process without disturbing the resident Core daemon.
///
/// On Unix, waits for the outgoing PID to fully exit before spawning the replacement so
/// two WKWebView instances never contend on the same `localstorage.sqlite3` database.
#[tauri::command]
fn reopen_app(app_handle: AppHandle, shell: State<'_, ShellState>) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    // An update can finish while Mira only sits in the tray; do not pop up a window then.
    let start_hidden = app_handle
        .get_webview_window("main")
        .is_some_and(|w| !w.is_visible().unwrap_or(true) && !w.is_minimized().unwrap_or(false));
    #[cfg(unix)]
    {
        let current_pid = std::process::id();
        let target: PathBuf = {
            #[cfg(target_os = "macos")]
            {
                exe.ancestors()
                    .find(|ancestor| {
                        ancestor
                            .extension()
                            .and_then(|s| s.to_str())
                            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
                    })
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| exe.clone())
            }
            #[cfg(not(target_os = "macos"))]
            {
                exe.clone()
            }
        };
        #[cfg(target_os = "macos")]
        let is_bundle = target
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
        #[cfg(not(target_os = "macos"))]
        let is_bundle = false;

        let script = if is_bundle {
            r#"pid="$1"; target="$2"; shift 2; i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done; exec /usr/bin/open -n "$target" --args "$@""#
        } else {
            r#"pid="$1"; target="$2"; shift 2; i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done; exec "$target" "$@""#
        };

        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c")
            .arg(script)
            .arg("mira-reopen")
            .arg(current_pid.to_string())
            .arg(&target)
            .arg(single_instance::REPLACE_INSTANCE_ARG)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if start_hidden {
            cmd.arg("--minimized");
        }
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        spawn_and_reap(cmd)?;
    }
    #[cfg(not(unix))]
    {
        if let Some(guard) = app_handle.try_state::<single_instance::SingleInstanceGuard>() {
            guard.release();
        }
        let mut cmd = Command::new(&exe);
        cmd.arg(single_instance::REPLACE_INSTANCE_ARG);
        if start_hidden {
            cmd.arg("--minimized");
        }
        spawn_and_reap(cmd)?;
    }

    shell.request_quit(&app_handle);
    Ok(())
}

enum CoreLaunchSpec {
    CompiledBinary(PathBuf),
    DevBunEntry(PathBuf),
}

fn sidecar_binary_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "mira-core.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "mira-core"
    }
}

fn resolve_bundled_sidecar(app_handle: &AppHandle) -> Option<PathBuf> {
    let bin_name = sidecar_binary_name();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let sibling = exe_dir.join(bin_name);
            if sibling.is_file() {
                return Some(sibling);
            }
        }
    }
    if let Ok(res_dir) = app_handle.path().resource_dir() {
        let in_res = res_dir.join(bin_name);
        if in_res.is_file() {
            return Some(in_res);
        }
        let in_bins = res_dir.join("binaries").join(bin_name);
        if in_bins.is_file() {
            return Some(in_bins);
        }
    }
    None
}

fn resolve_dev_cli_entry() -> Option<PathBuf> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let candidate = manifest_dir
        .join("..")
        .join("..")
        .join("cli")
        .join("src")
        .join("index.ts");
    if candidate.exists() {
        return Some(candidate);
    }
    None
}

fn resolve_core_launch_spec(app_handle: &AppHandle) -> Option<CoreLaunchSpec> {
    if let Ok(explicit) = std::env::var("MIRA_CORE_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(CoreLaunchSpec::CompiledBinary(p));
            }
        }
    }

    if cfg!(debug_assertions) {
        if let Some(dev_entry) = resolve_dev_cli_entry() {
            return Some(CoreLaunchSpec::DevBunEntry(dev_entry));
        }
        if let Some(bundled) = resolve_bundled_sidecar(app_handle) {
            return Some(CoreLaunchSpec::CompiledBinary(bundled));
        }
    } else {
        if let Some(bundled) = resolve_bundled_sidecar(app_handle) {
            return Some(CoreLaunchSpec::CompiledBinary(bundled));
        }
        if let Some(dev_entry) = resolve_dev_cli_entry() {
            return Some(CoreLaunchSpec::DevBunEntry(dev_entry));
        }
    }

    None
}

#[cfg(unix)]
fn send_signal_to_process_group(pid: u32, signal: i32) {
    let pgid = -(pid as libc::pid_t);
    unsafe {
        // Signal the entire process group first; fall back to direct pid if needed.
        if libc::kill(pgid, signal) != 0 {
            let _ = libc::kill(pid as libc::pid_t, signal);
        }
    }
}

#[cfg(not(unix))]
fn terminate_process(pid: u32, force: bool) {
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T"]);
    if force {
        cmd.arg("/F");
    }
    let _ = cmd.status();
}

fn spawn_core_sidecar(app_handle: AppHandle, state: CoreState, launched_at: Instant) {
    std::thread::spawn(move || {
        let mut backoff = INITIAL_BACKOFF;
        let mut first_attempt = true;

        loop {
            if state.shutting_down.load(Ordering::SeqCst) {
                break;
            }

            // Attach-First Supervision:
            // 1) Probe `<MIRA_HOME>/run/core.json` -> `/health`; if healthy, attach without spawning.
            // 2) If unreachable and the macOS launchd daemon plist is installed (production home only),
            //    kickstart `gui/$UID/app.mira.core` and wait for readiness.
            // 3) Otherwise (dev instance `~/.mira-dev` or daemon uninstalled), fall back to sidecar mode.
            let attached_core = try_probe_running_core().or_else(|| {
                if is_launchd_daemon_installed() {
                    try_kickstart_launchd_and_wait(&state.shutting_down, &state.shutdown_signal)
                } else {
                    None
                }
            });

            if let Some(mut active) = attached_core {
                let elapsed_ms = if first_attempt {
                    first_attempt = false;
                    launched_at.elapsed().as_millis() as u64
                } else {
                    0
                };
                let info = CoreInfo {
                    ws_url: Some(active.ws_url.clone()),
                    token: Some(active.token.clone()),
                    startup_ms: Some(elapsed_ms),
                };
                {
                    let mut guard = state.inner.lock().expect("core state lock poisoned");
                    guard.child_pid = None;
                    guard.ws_url = Some(active.ws_url.clone());
                    guard.token = Some(active.token.clone());
                    guard.startup_ms = Some(elapsed_ms);
                }
                let mut seen_focus_at = active.last_external_focus_at;
                let _ = app_handle.emit("core:ready", info);
                backoff = INITIAL_BACKOFF;

                while sleep_with_shutdown(
                    &state.shutting_down,
                    &state.shutdown_signal,
                    Duration::from_millis(3000),
                ) {
                    if let Some(probe) = probe_core_http_health(&active.host, active.port) {
                        if probe.pid.is_none_or(|p| p == active.pid) {
                            if probe.last_external_focus_at > seen_focus_at {
                                seen_focus_at = probe.last_external_focus_at;
                                tray::show_and_focus_main_window(&app_handle);
                            }
                            continue;
                        }
                    }

                    if let Some(fresh) = try_probe_running_core() {
                        if fresh.last_external_focus_at > seen_focus_at {
                            seen_focus_at = fresh.last_external_focus_at;
                            tray::show_and_focus_main_window(&app_handle);
                        }
                        if fresh.token != active.token
                            || fresh.ws_url != active.ws_url
                            || fresh.pid != active.pid
                        {
                            seen_focus_at = fresh.last_external_focus_at;
                            active = fresh;
                            let updated = CoreInfo {
                                ws_url: Some(active.ws_url.clone()),
                                token: Some(active.token.clone()),
                                startup_ms: Some(0),
                            };
                            {
                                let mut guard =
                                    state.inner.lock().expect("core state lock poisoned");
                                guard.child_pid = None;
                                guard.ws_url = Some(active.ws_url.clone());
                                guard.token = Some(active.token.clone());
                            }
                            let _ = app_handle.emit("core:ready", updated);
                        }
                    } else {
                        // Give launchd / restart handoff a brief window to come back up quietly.
                        let mut recovered = false;
                        for _ in 0..10 {
                            if !sleep_with_shutdown(
                                &state.shutting_down,
                                &state.shutdown_signal,
                                Duration::from_millis(200),
                            ) {
                                break;
                            }
                            if let Some(fresh) = try_probe_running_core() {
                                // Same Core answered again (transient slow probe): keep the
                                // existing WebSocket. Only a real handoff needs `core:ready`.
                                let changed = fresh.token != active.token
                                    || fresh.ws_url != active.ws_url
                                    || fresh.pid != active.pid;
                                active = fresh;
                                if changed {
                                    let updated = CoreInfo {
                                        ws_url: Some(active.ws_url.clone()),
                                        token: Some(active.token.clone()),
                                        startup_ms: Some(0),
                                    };
                                    {
                                        let mut guard = state
                                            .inner
                                            .lock()
                                            .expect("core state lock poisoned");
                                        guard.child_pid = None;
                                        guard.ws_url = Some(active.ws_url.clone());
                                        guard.token = Some(active.token.clone());
                                    }
                                    let _ = app_handle.emit("core:ready", updated);
                                }
                                recovered = true;
                                break;
                            }
                        }
                        if !recovered {
                            let _ = app_handle.emit(
                                "core:crashed",
                                CoreCrashedPayload {
                                    code: None,
                                    retry_in_ms: INITIAL_BACKOFF.as_millis() as u64,
                                },
                            );
                            break;
                        }
                    }
                }
                continue;
            }

            let Some(launch_spec) = resolve_core_launch_spec(&app_handle) else {
                eprintln!(
                    "[mira:desktop] Could not locate bundled mira-core binary or apps/cli/src/index.ts"
                );
                return;
            };

            let spawn_started = if first_attempt {
                launched_at
            } else {
                Instant::now()
            };
            first_attempt = false;

            let mut cmd = match launch_spec {
                CoreLaunchSpec::CompiledBinary(bin_path) => Command::new(bin_path),
                CoreLaunchSpec::DevBunEntry(cli_entry) => {
                    let mut c = Command::new("bun");
                    c.arg(cli_entry);
                    c
                }
            };
            cmd.arg("serve")
                .arg("--watch-stdin")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit());

            if let Ok(mira_home) = std::env::var("MIRA_HOME") {
                let trimmed = mira_home.trim();
                if !trimmed.is_empty() {
                    cmd.env("MIRA_HOME", trimmed);
                }
            }
            if let Ok(core_port) = std::env::var("MIRA_CORE_PORT") {
                let trimmed = core_port.trim();
                if !trimmed.is_empty() {
                    cmd.env("MIRA_CORE_PORT", trimmed);
                }
            }
            if std::env::var_os("MIMALLOC_PURGE_DELAY").is_none() {
                cmd.env("MIMALLOC_PURGE_DELAY", "100");
            }
            if std::env::var_os("MIMALLOC_PURGE_DECOMMITS").is_none() {
                cmd.env("MIMALLOC_PURGE_DECOMMITS", "1");
            }

            #[cfg(unix)]
            {
                let merged_path = resolve_login_shell_path();
                if !merged_path.is_empty() {
                    cmd.env("PATH", merged_path);
                }
            }

            // Put sidecar in its own process group so shutdown cleans up child
            // runtime processes and avoids orphan processes.
            #[cfg(unix)]
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setpgid(0, 0) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }

            let mut child = match cmd.spawn() {
                Ok(child) => child,
                Err(err) => {
                    eprintln!("[mira:desktop] Failed to spawn Mira Core sidecar: {err}");
                    let retry_ms = backoff.as_millis() as u64;
                    let _ = app_handle.emit(
                        "core:crashed",
                        CoreCrashedPayload {
                            code: None,
                            retry_in_ms: retry_ms,
                        },
                    );
                    if !sleep_with_shutdown(&state.shutting_down, &state.shutdown_signal, backoff) {
                        break;
                    }
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                    continue;
                }
            };

            let pid = child.id();
            // Hold the write end of stdin open for the lifetime of the child.
            // If the Tauri host is force-killed (SIGKILL / crash), the OS closes
            // this pipe immediately, causing Core's `--watch-stdin` listener to
            // abort active turns, flush state, and exit cleanly without orphans.
            let _stdin_keepalive = child.stdin.take();
            {
                let mut exited = state.exit_signal.0.lock().expect("exit signal lock poisoned");
                *exited = false;
            }
            {
                let mut guard = state.inner.lock().expect("core state lock poisoned");
                guard.child_pid = Some(pid);
                guard.ws_url = None;
                guard.token = None;
                guard.startup_ms = None;
            }

            // Continuously drain stdout until EOF so Core never hits EPIPE/SIGPIPE.
            if let Some(stdout) = child.stdout.take() {
                let reader = BufReader::new(stdout);
                let mut ready_seen = false;
                for line in reader.lines().map_while(Result::ok) {
                    if line.trim_start().starts_with('{') {
                        if let Ok(parsed) = serde_json::from_str::<CoreReadyLine>(&line) {
                            if parsed.event.as_deref() == Some("ui.focus") {
                                tray::show_and_focus_main_window(&app_handle);
                                continue;
                            }
                            if !ready_seen && parsed.event.as_deref() == Some("core.ready") {
                                if let Some(ws_url) = parsed.ws_url {
                                    ready_seen = true;
                                    let elapsed_ms = spawn_started.elapsed().as_millis() as u64;
                                    let info = CoreInfo {
                                        ws_url: Some(ws_url.clone()),
                                        token: parsed.token.clone(),
                                        startup_ms: Some(elapsed_ms),
                                    };
                                    {
                                        let mut guard =
                                            state.inner.lock().expect("core state lock poisoned");
                                        guard.ws_url = Some(ws_url);
                                        guard.token = parsed.token;
                                        guard.startup_ms = Some(elapsed_ms);
                                    }
                                    let _ = app_handle.emit("core:ready", info);
                                    continue;
                                }
                            }
                        }
                    }
                    eprintln!("[mira:core] {line}");
                }
            }

            // Reap the child process to prevent zombies.
            let exit_status = child.wait();
            let uptime = spawn_started.elapsed();

            {
                let mut guard = state.inner.lock().expect("core state lock poisoned");
                guard.child_pid = None;
                guard.ws_url = None;
                guard.token = None;
            }
            {
                let mut exited = state.exit_signal.0.lock().expect("exit signal lock poisoned");
                *exited = true;
                state.exit_signal.1.notify_all();
            }

            if state.shutting_down.load(Ordering::SeqCst) {
                break;
            }

            // If the sidecar exited cleanly (e.g. `daemon.install` handoff to launchd),
            // re-check attach/launchd immediately without emitting a spurious crash banner.
            if exit_status.as_ref().is_ok_and(|s| s.success())
                && (try_probe_running_core().is_some() || is_launchd_daemon_installed())
            {
                backoff = INITIAL_BACKOFF;
                continue;
            }

            if uptime >= STABLE_UPTIME_THRESHOLD {
                backoff = INITIAL_BACKOFF;
            }

            let exit_code = exit_status.ok().and_then(|s| s.code());
            let retry_ms = backoff.as_millis() as u64;
            eprintln!(
                "[mira:desktop] Mira Core sidecar exited unexpectedly (code={exit_code:?}); restarting in {retry_ms}ms"
            );
            let _ = app_handle.emit(
                "core:crashed",
                CoreCrashedPayload {
                    code: exit_code,
                    retry_in_ms: retry_ms,
                },
            );

            if !sleep_with_shutdown(&state.shutting_down, &state.shutdown_signal, backoff) {
                break;
            }
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
    });
}

fn sleep_with_shutdown(
    shutting_down: &AtomicBool,
    shutdown_signal: &(Mutex<bool>, Condvar),
    duration: Duration,
) -> bool {
    if shutting_down.load(Ordering::SeqCst) {
        return false;
    }
    let (lock, cvar) = shutdown_signal;
    let Ok(guard) = lock.lock() else {
        return !shutting_down.load(Ordering::SeqCst);
    };
    if *guard || shutting_down.load(Ordering::SeqCst) {
        return false;
    }
    let _ = cvar.wait_timeout(guard, duration);
    !shutting_down.load(Ordering::SeqCst)
}

fn stop_core_sidecar(state: &CoreState) {
    state.shutting_down.store(true, Ordering::SeqCst);
    {
        let (lock, cvar) = &*state.shutdown_signal;
        if let Ok(mut guard) = lock.lock() {
            *guard = true;
            cvar.notify_all();
        }
    }

    let pid = {
        let guard = state.inner.lock().expect("core state lock poisoned");
        guard.child_pid
    };

    let Some(pid) = pid else {
        return;
    };

    // Graceful shutdown: send SIGTERM to the sidecar's process group first.
    #[cfg(unix)]
    send_signal_to_process_group(pid, libc::SIGTERM);
    #[cfg(not(unix))]
    terminate_process(pid, false);

    // Wait for supervisor thread to reap child within timeout.
    let (lock, cvar) = &*state.exit_signal;
    let guard = lock.lock().expect("exit signal lock poisoned");
    let (guard, timeout_res) = cvar
        .wait_timeout_while(guard, GRACEFUL_SHUTDOWN_TIMEOUT, |exited| !*exited)
        .expect("exit signal condvar wait failed");

    if !*guard || timeout_res.timed_out() {
        drop(guard);
        eprintln!("[mira:desktop] Core sidecar did not exit after SIGTERM; sending SIGKILL");
        #[cfg(unix)]
        send_signal_to_process_group(pid, libc::SIGKILL);
        #[cfg(not(unix))]
        terminate_process(pid, true);

        let guard = lock.lock().expect("exit signal lock poisoned");
        let _ = cvar.wait_timeout_while(guard, Duration::from_secs(1), |exited| !*exited);
    }

    // If the user installed the launchd daemon while a busy sidecar deferred its handoff
    // and then quit the desktop app, wake launchd now that the sidecar released `core.lock`.
    #[cfg(target_os = "macos")]
    if is_launchd_daemon_installed() {
        kickstart_launchd_daemon();
    }
}

/// Ensures the macOS Dock and Cmd-Tab switcher show Mira's official app icon
/// even when launched outside a signed `.app` bundle (e.g. `tauri dev`).
#[cfg(target_os = "macos")]
pub(crate) fn apply_macos_app_icon() {
    use objc2::AnyThread;
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::{MainThreadMarker, NSData};

    const ICON_PNG: &[u8] = include_bytes!("../../icons/icon.png");
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let data = NSData::with_bytes(ICON_PNG);
    if let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) {
        let app = NSApplication::sharedApplication(mtm);
        unsafe {
            app.setApplicationIconImage(Some(&image));
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let launched_at = Instant::now();
    let launch_args = single_instance::parse_launch_args(std::env::args().skip(1));
    let single_instance_guard = match single_instance::acquire_for_current_home(&launch_args) {
        Some(single_instance::AcquireOutcome::Secondary { notified }) => {
            if !notified {
                eprintln!(
                    "[mira:desktop] Another instance is already running for this MIRA_HOME; exiting"
                );
            }
            return;
        }
        Some(single_instance::AcquireOutcome::Primary(guard)) => Some(guard),
        None => None,
    };

    let core_state = CoreState::default();
    let setup_state = core_state.clone();
    let deeplink_state = DeepLinkState::from_startup_args();
    let setup_deeplink_state = deeplink_state.clone();
    let run_deeplink_state = deeplink_state.clone();
    let shell_state = ShellState::default();
    let setup_shell = shell_state.clone();
    let window_shell = shell_state.clone();
    let setup_single_instance = single_instance_guard.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(core_state.clone())
        .manage(deeplink_state)
        .manage(shell_state)
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            apply_macos_app_icon();

            let handle = app.handle().clone();
            notifications::install_notification_delegate(&handle);
            let start_minimized =
                should_start_minimized_from_args(std::env::args().skip(1));
            let window_state = WindowStateManager::for_app(&handle);
            app.manage(window_state.clone());
            if let Some(main_window) = app.get_webview_window("main") {
                let _ = main_window.set_theme(read_configured_tauri_theme());
                window_state.restore_main_window(&main_window, !start_minimized);
            }

            if let Err(err) = tray::setup_tray_and_menus(&handle, setup_shell.clone()) {
                eprintln!("[mira:desktop] Failed to initialize system tray: {err}");
            }
            if start_minimized {
                tray::hide_main_window_to_tray(&handle);
            }
            #[cfg(target_os = "macos")]
            tray::install_macos_cmd_q_monitor(handle.clone(), setup_shell.clone());

            if let Some(guard) = setup_single_instance.clone() {
                app.manage(guard.clone());
                let activate_handle = handle.clone();
                let activate_deeplink = setup_deeplink_state.clone();
                guard.set_on_activate(move |req| {
                    if !req.deep_links.is_empty() {
                        dispatch_incoming_deep_links(
                            &activate_handle,
                            &activate_deeplink,
                            req.deep_links,
                        );
                    } else if req.focus {
                        tray::show_and_focus_main_window(&activate_handle);
                    }
                });
            }

            spawn_core_sidecar(handle, setup_state.clone(), launched_at);
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::Resized(size) => {
                        let app_handle = window.app_handle();
                        if let (Some(webview_window), Some(ws)) = (
                            app_handle.get_webview_window("main"),
                            app_handle.try_state::<WindowStateManager>(),
                        ) {
                            ws.on_resized(&webview_window, *size);
                        }
                    }
                    WindowEvent::Moved(pos) => {
                        let app_handle = window.app_handle();
                        if let (Some(webview_window), Some(ws)) = (
                            app_handle.get_webview_window("main"),
                            app_handle.try_state::<WindowStateManager>(),
                        ) {
                            ws.on_moved(&webview_window, *pos);
                        }
                    }
                    WindowEvent::CloseRequested { api, .. } => {
                        if !window_shell.explicit_quit.load(Ordering::SeqCst) {
                            api.prevent_close();
                            tray::close_or_hide_main_window(window.app_handle(), &window_shell);
                        } else if let Some(ws) =
                            window.app_handle().try_state::<WindowStateManager>()
                        {
                            ws.flush_now();
                        }
                    }
                    WindowEvent::Destroyed => {
                        if let Some(ws) = window.app_handle().try_state::<WindowStateManager>() {
                            ws.flush_now();
                        }
                    }
                    _ => {}
                }
            } else if window.label() == BROWSER_POPOUT_LABEL
                && matches!(event, WindowEvent::Destroyed)
            {
                let _ = window
                    .app_handle()
                    .emit("mira://browser-popout-state", false);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_core_info,
            pick_project_folder,
            pick_files,
            pick_images,
            read_clipboard_files,
            classify_dropped_paths,
            filter_directories,
            reveal_path,
            open_external_url,
            notifications::send_native_notification,
            focus_main_window,
            is_window_focused,
            get_display_refresh_rate_hz,
            open_browser_popout_window,
            close_browser_popout_window,
            set_browser_popout_title,
            is_browser_popout_open,
            forward_browser_screenshot_to_main,
            reopen_app,
            set_window_theme,
            take_pending_deep_links,
            tray::sync_tray_state,
            tray::set_keep_running,
            tray::close_main_window,
            tray::quit_app,
            tray::hold_quit_app
        ])
        .build(tauri::generate_context!())
        .expect("error while building Mira desktop application");

    app.run(move |app_handle, event| match event {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
        RunEvent::Opened { urls } => {
            dispatch_incoming_deep_links(
                app_handle,
                &run_deeplink_state,
                urls.into_iter().map(|u| u.to_string()),
            );
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            tray::show_and_focus_main_window(app_handle);
        }
        RunEvent::Exit => {
            if let Some(guard) = app_handle.try_state::<single_instance::SingleInstanceGuard>() {
                guard.release();
            }
            if let Some(ws) = app_handle.try_state::<WindowStateManager>() {
                ws.flush_now();
            }
            let state = app_handle.state::<CoreState>();
            stop_core_sidecar(&state);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{
        format_browser_popout_title, parse_theme_mode_from_mira_config_yaml, resolve_tauri_theme,
        sanitize_popout_tab_id, should_start_minimized_from_args,
    };

    #[test]
    fn parses_top_level_theme_mode_from_mira_config_yaml() {
        assert_eq!(
            parse_theme_mode_from_mira_config_yaml("runtime: pi\ntheme: light\ncolorTheme: nord\n"),
            Some("light")
        );
        assert_eq!(
            parse_theme_mode_from_mira_config_yaml("theme: \"dark\"\n"),
            Some("dark")
        );
        assert_eq!(
            parse_theme_mode_from_mira_config_yaml("theme: 'system'\n"),
            Some("system")
        );
        assert_eq!(
            parse_theme_mode_from_mira_config_yaml("theme: light # user pref\n"),
            Some("light")
        );
        // Must ignore indented nested `theme:` keys
        assert_eq!(
            parse_theme_mode_from_mira_config_yaml("nested:\n  theme: dark\n"),
            None
        );
        // Invalid values and missing keys return None
        assert_eq!(
            parse_theme_mode_from_mira_config_yaml("theme: neon\n"),
            None
        );
        assert_eq!(
            parse_theme_mode_from_mira_config_yaml("# theme: light\ncolorTheme: nord\n"),
            None
        );
    }

    #[test]
    fn resolves_tauri_theme_from_mode() {
        assert_eq!(resolve_tauri_theme(Some("light")), Some(tauri::Theme::Light));
        assert_eq!(resolve_tauri_theme(Some("dark")), Some(tauri::Theme::Dark));
        assert_eq!(resolve_tauri_theme(Some("system")), None);
        assert_eq!(resolve_tauri_theme(None), None);
    }

    #[test]
    fn browser_popout_helpers_format_and_sanitize() {
        assert_eq!(format_browser_popout_title(None), "Mira Browser");
        assert_eq!(format_browser_popout_title(Some("   ")), "Mira Browser");
        assert_eq!(
            format_browser_popout_title(Some("Demo Admin")),
            "Mira Browser — Demo Admin"
        );
        assert_eq!(sanitize_popout_tab_id("tab-1_ok.2"), "tab-1_ok.2");
        assert_eq!(sanitize_popout_tab_id("tab-1&evil=1"), "tab-1evil1");
    }

    #[test]
    fn start_minimized_detects_minimized_flag_unless_deep_link_present() {
        assert!(!should_start_minimized_from_args(Vec::<&str>::new()));
        assert!(should_start_minimized_from_args(["--minimized"]));
        assert!(should_start_minimized_from_args(["--hidden"]));
        assert!(!should_start_minimized_from_args([
            "--minimized",
            "mira://session/abc"
        ]));
        assert!(!should_start_minimized_from_args([
            "mira-dev://settings/general",
            "--minimized"
        ]));
    }
}
