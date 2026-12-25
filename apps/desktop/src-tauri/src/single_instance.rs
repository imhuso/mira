use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const REPLACE_INSTANCE_ARG: &str = "--replace-instance";

const LOCK_FILE_NAME: &str = "desktop.lock";
const INFO_FILE_NAME: &str = "desktop.json";
const MAX_PAYLOAD_BYTES: u64 = 64 * 1024;
const SOCKET_IO_TIMEOUT: Duration = Duration::from_millis(500);
const NOTIFY_RETRY_COUNT: usize = 12;
const NOTIFY_RETRY_INTERVAL: Duration = Duration::from_millis(50);
const REPLACE_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const REPLACE_POLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivationRequest {
    pub deep_links: Vec<String>,
    pub focus: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DesktopInstanceFile {
    pid: u32,
    port: u16,
    token: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct ActivationPayload {
    token: String,
    #[serde(rename = "deepLinks", default)]
    deep_links: Vec<String>,
    #[serde(default = "default_focus")]
    focus: bool,
}

fn default_focus() -> bool {
    true
}

type ActivationCallback = Box<dyn Fn(ActivationRequest) + Send + Sync + 'static>;

struct CallbackSlot {
    callback: Option<ActivationCallback>,
    pending: Vec<ActivationRequest>,
}

struct GuardInner {
    lock_file: Option<File>,
    info_path: PathBuf,
    listen_addr: SocketAddr,
    token: String,
}

/// Process-wide single-instance guard scoped to `<MIRA_HOME>/run/`.
///
/// Holding this guard keeps an exclusive OS lock on `desktop.lock` and listens on a
/// loopback TCP port recorded in `desktop.json` so secondary launches can focus the
/// existing window and forward startup deep links before exiting.
#[derive(Clone)]
pub struct SingleInstanceGuard {
    inner: Arc<Mutex<Option<GuardInner>>>,
    shutting_down: Arc<AtomicBool>,
    callback_slot: Arc<Mutex<CallbackSlot>>,
}

pub enum AcquireOutcome {
    /// Current process owns the single-instance lock for this `MIRA_HOME`.
    Primary(SingleInstanceGuard),
    /// Another instance already owns the lock; activation was forwarded if reachable.
    Secondary { notified: bool },
}

#[derive(Debug, PartialEq, Eq)]
pub struct ParsedLaunchArgs {
    pub replace_instance: bool,
    pub deep_links: Vec<String>,
    pub focus: bool,
}

pub fn parse_launch_args<I, S>(args: I) -> ParsedLaunchArgs
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut replace_instance = false;
    let mut minimized = false;
    let mut deep_links = Vec::new();

    for raw in args {
        let trimmed = raw.as_ref().trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == REPLACE_INSTANCE_ARG {
            replace_instance = true;
        } else if trimmed == "--minimized" || trimmed == "--hidden" {
            minimized = true;
        } else if trimmed.len() <= 4096
            && !trimmed.chars().any(char::is_control)
            && crate::is_supported_deep_link(trimmed)
        {
            deep_links.push(trimmed.to_string());
        }
    }

    let focus = !minimized || !deep_links.is_empty();
    ParsedLaunchArgs {
        replace_instance,
        deep_links,
        focus,
    }
}

fn generate_instance_token() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    let a = RandomState::new().build_hasher().finish();
    let b = RandomState::new().build_hasher().finish();
    format!("{a:016x}{b:016x}")
}

#[cfg(unix)]
fn try_acquire_lock_file(lock_path: &Path) -> std::io::Result<Option<File>> {
    use std::os::unix::io::AsRawFd;

    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)?;

    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc == 0 {
        return Ok(Some(file));
    }

    let err = std::io::Error::last_os_error();
    match err.raw_os_error() {
        Some(code) if code == libc::EWOULDBLOCK || code == libc::EAGAIN => Ok(None),
        _ => Err(err),
    }
}

#[cfg(windows)]
fn try_acquire_lock_file(lock_path: &Path) -> std::io::Result<Option<File>> {
    use std::os::windows::fs::OpenOptionsExt;

    match OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .open(lock_path)
    {
        Ok(file) => Ok(Some(file)),
        Err(err) => {
            // ERROR_SHARING_VIOLATION (32) / ERROR_LOCK_VIOLATION (33)
            if matches!(err.raw_os_error(), Some(32) | Some(33))
                || err.kind() == std::io::ErrorKind::PermissionDenied
            {
                Ok(None)
            } else {
                Err(err)
            }
        }
    }
}

#[cfg(not(any(unix, windows)))]
fn try_acquire_lock_file(lock_path: &Path) -> std::io::Result<Option<File>> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)?;
    Ok(Some(file))
}

fn write_instance_file(info_path: &Path, info: &DesktopInstanceFile) -> std::io::Result<()> {
    let payload = serde_json::to_string(info)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let tmp_path = info_path.with_extension(format!("json.{}.tmp", std::process::id()));

    {
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = f.set_permissions(fs::Permissions::from_mode(0o600));
        }
        f.write_all(payload.as_bytes())?;
        f.flush()?;
    }

    if fs::rename(&tmp_path, info_path).is_err() {
        // On Windows, `rename` fails if the target already exists.
        let _ = fs::remove_file(info_path);
        if let Err(err) = fs::rename(&tmp_path, info_path) {
            let _ = fs::remove_file(&tmp_path);
            fs::write(info_path, payload.as_bytes())?;
            return Err(err).or(Ok(()));
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(info_path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn read_instance_file(info_path: &Path) -> Option<DesktopInstanceFile> {
    let raw = fs::read_to_string(info_path).ok()?;
    let parsed: DesktopInstanceFile = serde_json::from_str(&raw).ok()?;
    if parsed.port == 0 || parsed.token.is_empty() {
        return None;
    }
    Some(parsed)
}

fn send_activation_once(info: &DesktopInstanceFile, req: &ActivationRequest) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], info.port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, SOCKET_IO_TIMEOUT) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(SOCKET_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(SOCKET_IO_TIMEOUT));

    let payload = ActivationPayload {
        token: info.token.clone(),
        deep_links: req.deep_links.clone(),
        focus: req.focus,
    };
    let Ok(mut serialized) = serde_json::to_string(&payload) else {
        return false;
    };
    serialized.push('\n');

    if stream.write_all(serialized.as_bytes()).is_err() {
        return false;
    }
    let _ = stream.flush();

    let mut reply = String::new();
    let mut reader = BufReader::new(stream.take(64));
    if reader.read_line(&mut reply).is_ok() && reply.trim() == "OK" {
        return true;
    }
    false
}

fn notify_existing_instance(info_path: &Path, req: &ActivationRequest) -> bool {
    for attempt in 0..NOTIFY_RETRY_COUNT {
        if let Some(info) = read_instance_file(info_path) {
            if send_activation_once(&info, req) {
                return true;
            }
        }
        if attempt + 1 < NOTIFY_RETRY_COUNT {
            std::thread::sleep(NOTIFY_RETRY_INTERVAL);
        }
    }
    false
}

fn handle_client_stream(
    mut stream: TcpStream,
    expected_token: &str,
    shutting_down: &AtomicBool,
    callback_slot: &Mutex<CallbackSlot>,
) {
    let _ = stream.set_read_timeout(Some(SOCKET_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(SOCKET_IO_TIMEOUT));

    let mut line = String::new();
    {
        let mut reader = BufReader::new((&stream).take(MAX_PAYLOAD_BYTES));
        if reader.read_line(&mut line).is_err() {
            return;
        }
    }

    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }

    let Ok(payload) = serde_json::from_str::<ActivationPayload>(trimmed) else {
        return;
    };
    if payload.token != expected_token {
        return;
    }

    let _ = stream.write_all(b"OK\n");
    let _ = stream.flush();

    if shutting_down.load(Ordering::SeqCst) {
        return;
    }

    let deep_links: Vec<String> = payload
        .deep_links
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 4096
                && !s.chars().any(char::is_control)
                && crate::is_supported_deep_link(s)
        })
        .collect();

    let req = ActivationRequest {
        deep_links,
        focus: payload.focus,
    };

    let mut slot = callback_slot.lock().expect("activation callback lock poisoned");
    if let Some(ref cb) = slot.callback {
        cb(req);
    } else {
        slot.pending.push(req);
    }
}

/// Acquires the single-instance lock scoped to `run_dir` (`<MIRA_HOME>/run`).
///
/// When `launch.replace_instance` is true (used by `reopen_app`), waits briefly for
/// the outgoing instance to release its lock before falling back to activation.
pub fn acquire_in_dir(run_dir: &Path, launch: &ParsedLaunchArgs) -> std::io::Result<AcquireOutcome> {
    fs::create_dir_all(run_dir)?;
    let lock_path = run_dir.join(LOCK_FILE_NAME);
    let info_path = run_dir.join(INFO_FILE_NAME);

    let deadline = if launch.replace_instance {
        Some(Instant::now() + REPLACE_WAIT_TIMEOUT)
    } else {
        None
    };

    let lock_file = loop {
        match try_acquire_lock_file(&lock_path)? {
            Some(file) => break file,
            None => {
                if let Some(limit) = deadline {
                    if Instant::now() < limit {
                        std::thread::sleep(REPLACE_POLL_INTERVAL);
                        continue;
                    }
                }
                let req = ActivationRequest {
                    deep_links: launch.deep_links.clone(),
                    focus: launch.focus,
                };
                let notified = notify_existing_instance(&info_path, &req);
                return Ok(AcquireOutcome::Secondary { notified });
            }
        }
    };

    let listener = TcpListener::bind("127.0.0.1:0")?;
    let listen_addr = listener.local_addr()?;
    let token = generate_instance_token();

    let info = DesktopInstanceFile {
        pid: std::process::id(),
        port: listen_addr.port(),
        token: token.clone(),
    };
    let _ = write_instance_file(&info_path, &info);

    let shutting_down = Arc::new(AtomicBool::new(false));
    let callback_slot = Arc::new(Mutex::new(CallbackSlot {
        callback: None,
        pending: Vec::new(),
    }));

    let thread_shutdown = shutting_down.clone();
    let thread_slot = callback_slot.clone();
    let thread_token = token.clone();
    std::thread::spawn(move || {
        for incoming in listener.incoming() {
            if thread_shutdown.load(Ordering::SeqCst) {
                break;
            }
            if let Ok(stream) = incoming {
                handle_client_stream(stream, &thread_token, &thread_shutdown, &thread_slot);
            }
        }
    });

    Ok(AcquireOutcome::Primary(SingleInstanceGuard {
        inner: Arc::new(Mutex::new(Some(GuardInner {
            lock_file: Some(lock_file),
            info_path,
            listen_addr,
            token,
        }))),
        shutting_down,
        callback_slot,
    }))
}

/// Acquires the single-instance lock for the active `<MIRA_HOME>/run` directory.
///
/// Returns `Ok(None)` only if `<MIRA_HOME>` cannot be resolved (fail-open so the app
/// never refuses to launch in exotic environments).
pub fn acquire_for_current_home(launch: &ParsedLaunchArgs) -> Option<AcquireOutcome> {
    let run_dir = crate::resolve_mira_home_dir()?.join("run");
    match acquire_in_dir(&run_dir, launch) {
        Ok(outcome) => Some(outcome),
        Err(err) => {
            eprintln!("[mira:desktop] Single-instance lock unavailable ({err}); continuing");
            None
        }
    }
}

impl SingleInstanceGuard {
    /// Registers the handler invoked when a secondary instance forwards focus/deep links.
    /// Any activation requests that arrived before setup finished are flushed immediately.
    pub fn set_on_activate<F>(&self, handler: F)
    where
        F: Fn(ActivationRequest) + Send + Sync + 'static,
    {
        let pending = {
            let mut slot = self
                .callback_slot
                .lock()
                .expect("activation callback lock poisoned");
            slot.callback = Some(Box::new(handler));
            std::mem::take(&mut slot.pending)
        };

        if !pending.is_empty() {
            let slot = self
                .callback_slot
                .lock()
                .expect("activation callback lock poisoned");
            if let Some(ref cb) = slot.callback {
                for req in pending {
                    cb(req);
                }
            }
        }
    }

    /// Releases the OS lock, removes `desktop.json` if still owned by this instance,
    /// and wakes the listener thread to stop. Idempotent.
    pub fn release(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let taken = {
            let mut guard = self.inner.lock().expect("single-instance lock poisoned");
            guard.take()
        };

        if let Some(mut state) = taken {
            if let Some(current) = read_instance_file(&state.info_path) {
                if current.token == state.token {
                    let _ = fs::remove_file(&state.info_path);
                }
            }
            // Drop lock file explicitly before unblocking listener.
            drop(state.lock_file.take());
            // Wake blocking `TcpListener::incoming()` so the thread exits promptly.
            let _ = TcpStream::connect_timeout(&state.listen_addr, Duration::from_millis(100));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn temp_run_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mira-single-instance-test-{name}-{}-{}",
            std::process::id(),
            generate_instance_token()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn parse_launch_args_handles_replace_minimized_and_deep_links() {
        let plain = parse_launch_args(Vec::<&str>::new());
        assert_eq!(
            plain,
            ParsedLaunchArgs {
                replace_instance: false,
                deep_links: vec![],
                focus: true,
            }
        );

        let minimized = parse_launch_args(["--minimized"]);
        assert!(!minimized.focus);
        assert!(!minimized.replace_instance);

        let with_link = parse_launch_args(["--minimized", "mira://session/123", "ignored"]);
        assert!(with_link.focus);
        assert_eq!(with_link.deep_links, vec!["mira://session/123"]);

        let replace = parse_launch_args(["--replace-instance", "mira-dev://settings"]);
        assert!(replace.replace_instance);
        assert!(replace.focus);
        assert_eq!(replace.deep_links, vec!["mira-dev://settings"]);
    }

    #[test]
    fn secondary_instance_is_blocked_and_forwards_activation_to_primary() {
        let run_dir = temp_run_dir("forward");
        let primary_args = parse_launch_args(Vec::<&str>::new());

        let primary = match acquire_in_dir(&run_dir, &primary_args).expect("primary acquire") {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::Secondary { .. } => panic!("expected primary instance"),
        };

        let (tx, rx) = mpsc::channel();
        primary.set_on_activate(move |req| {
            let _ = tx.send(req);
        });

        let secondary_args = parse_launch_args(["mira://session/abc"]);
        match acquire_in_dir(&run_dir, &secondary_args).expect("secondary acquire") {
            AcquireOutcome::Primary(_) => panic!("expected secondary instance to be blocked"),
            AcquireOutcome::Secondary { notified } => assert!(notified),
        }

        let received = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("primary should receive forwarded activation");
        assert_eq!(
            received,
            ActivationRequest {
                deep_links: vec!["mira://session/abc".to_string()],
                focus: true,
            }
        );

        primary.release();
        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn distinct_mira_homes_can_run_concurrently() {
        let prod_dir = temp_run_dir("prod");
        let dev_dir = temp_run_dir("dev");
        let args = parse_launch_args(Vec::<&str>::new());

        let prod_guard = match acquire_in_dir(&prod_dir, &args).expect("prod acquire") {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::Secondary { .. } => panic!("prod should be primary"),
        };
        let dev_guard = match acquire_in_dir(&dev_dir, &args).expect("dev acquire") {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::Secondary { .. } => panic!("dev should also be primary"),
        };

        prod_guard.release();
        dev_guard.release();
        let _ = fs::remove_dir_all(&prod_dir);
        let _ = fs::remove_dir_all(&dev_dir);
    }

    #[test]
    fn release_allows_replacement_instance_to_take_over() {
        let run_dir = temp_run_dir("replace");
        let args = parse_launch_args(Vec::<&str>::new());

        let primary = match acquire_in_dir(&run_dir, &args).expect("primary acquire") {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::Secondary { .. } => panic!("expected primary"),
        };

        let dir_clone = run_dir.clone();
        let replacer = std::thread::spawn(move || {
            let replace_args = parse_launch_args([REPLACE_INSTANCE_ARG]);
            acquire_in_dir(&dir_clone, &replace_args).expect("replace acquire")
        });

        std::thread::sleep(Duration::from_millis(120));
        primary.release();

        let new_primary = match replacer.join().expect("join replacer") {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::Secondary { .. } => panic!("replacement should acquire primary lock"),
        };

        new_primary.release();
        let _ = fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn rejects_activation_with_wrong_token() {
        let run_dir = temp_run_dir("bad-token");
        let args = parse_launch_args(Vec::<&str>::new());

        let primary = match acquire_in_dir(&run_dir, &args).expect("primary acquire") {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::Secondary { .. } => panic!("expected primary"),
        };

        let (tx, rx) = mpsc::channel();
        primary.set_on_activate(move |req| {
            let _ = tx.send(req);
        });

        let mut forged = read_instance_file(&run_dir.join(INFO_FILE_NAME)).expect("instance file");
        forged.token = "forged-token".to_string();
        let accepted = send_activation_once(
            &forged,
            &ActivationRequest {
                deep_links: vec!["mira://session/evil".to_string()],
                focus: true,
            },
        );
        assert!(!accepted);
        assert!(rx.recv_timeout(Duration::from_millis(150)).is_err());

        primary.release();
        let _ = fs::remove_dir_all(&run_dir);
    }
}
