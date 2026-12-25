use serde::Deserialize;
use std::process::Command;
use tauri::AppHandle;

#[cfg(target_os = "macos")]
use std::collections::VecDeque;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(target_os = "macos")]
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "macos")]
use tauri::Emitter;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNotificationRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    pub body: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub sound: bool,
    #[serde(default)]
    pub allow_fallback: bool,
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use block2::{Block, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool, NSObject};
    use objc2::{define_class, msg_send, AnyThread};
    use objc2_foundation::{NSBundle, NSString};

    #[link(name = "UserNotifications", kind = "framework")]
    unsafe extern "C" {}

    const MAX_TRACKED_REQUESTS: usize = 128;
    // UNAuthorizationOptionBadge (1 << 0) | Sound (1 << 1) | Alert (1 << 2)
    const UN_AUTH_OPTIONS: usize = (1 << 0) | (1 << 1) | (1 << 2);
    // UNNotificationPresentationOptionSound (1 << 1) | List (1 << 3) | Banner (1 << 4)
    const UN_PRESENT_OPTIONS: usize = (1 << 1) | (1 << 3) | (1 << 4);

    static NEXT_REQUEST_SEQ: AtomicU64 = AtomicU64::new(1);
    static APP_HANDLE_CELL: OnceLock<AppHandle> = OnceLock::new();
    static REQUEST_SESSIONS: OnceLock<Mutex<VecDeque<(String, String)>>> = OnceLock::new();

    #[allow(dead_code)]
    struct RetainedDelegateHolder(Retained<MiraNotificationDelegate>);
    unsafe impl Send for RetainedDelegateHolder {}
    unsafe impl Sync for RetainedDelegateHolder {}

    // `UNUserNotificationCenter.delegate` is `weak` in Objective-C, so keep a strong
    // reference alive for the lifetime of the application.
    static DELEGATE_HOLDER: OnceLock<RetainedDelegateHolder> = OnceLock::new();

    fn session_map() -> &'static Mutex<VecDeque<(String, String)>> {
        REQUEST_SESSIONS.get_or_init(|| Mutex::new(VecDeque::new()))
    }

    fn record_request_session(request_id: &str, session_id: &str) {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(mut guard) = session_map().lock() {
            while guard.len() >= MAX_TRACKED_REQUESTS {
                guard.pop_front();
            }
            guard.push_back((request_id.to_string(), trimmed.to_string()));
        }
    }

    fn lookup_request_session(request_id: &str) -> Option<String> {
        let guard = session_map().lock().ok()?;
        guard
            .iter()
            .rev()
            .find(|(id, _)| id == request_id)
            .map(|(_, sid)| sid.clone())
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "MiraNotificationCenterDelegate"]
        #[ivars = ()]
        struct MiraNotificationDelegate;

        impl MiraNotificationDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &AnyObject,
                _notification: &AnyObject,
                completion: &Block<dyn Fn(usize)>,
            ) {
                completion.call((UN_PRESENT_OPTIONS,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_response(
                &self,
                _center: &AnyObject,
                response: &AnyObject,
                completion: &Block<dyn Fn()>,
            ) {
                unsafe {
                    let notification: Retained<AnyObject> = msg_send![response, notification];
                    let request: Retained<AnyObject> = msg_send![&notification, request];
                    let identifier: Retained<NSString> = msg_send![&request, identifier];
                    let req_id = identifier.to_string();

                    if let Some(app_handle) = APP_HANDLE_CELL.get() {
                        crate::tray::show_and_focus_main_window(app_handle);
                        if let Some(sid) = lookup_request_session(&req_id) {
                            let _ = app_handle.emit("notification:clicked", sid);
                        }
                    }
                }
                completion.call(());
            }
        }
    );

    impl MiraNotificationDelegate {
        fn new() -> Retained<Self> {
            let this = Self::alloc().set_ivars(());
            unsafe { msg_send![super(this), init] }
        }
    }

    /// `UNUserNotificationCenter` requires a bundled `.app` process with a non-empty
    /// `CFBundleIdentifier` (unbundled `tauri dev` binaries throw an ObjC exception).
    pub fn is_bundled_app() -> bool {
        let bundle = NSBundle::mainBundle();
        let path = bundle.bundlePath().to_string();
        if !path.ends_with(".app") {
            return false;
        }
        bundle
            .bundleIdentifier()
            .map(|id| !id.to_string().trim().is_empty())
            .unwrap_or(false)
    }

    pub fn install_delegate(app_handle: &AppHandle) {
        let _ = APP_HANDLE_CELL.set(app_handle.clone());
        if !is_bundled_app() {
            return;
        }
        DELEGATE_HOLDER.get_or_init(|| {
            let delegate = MiraNotificationDelegate::new();
            if let Some(center_cls) = AnyClass::get(c"UNUserNotificationCenter") {
                unsafe {
                    let center: Retained<AnyObject> =
                        msg_send![center_cls, currentNotificationCenter];
                    let _: () = msg_send![&center, setDelegate: &*delegate];
                }
            }
            RetainedDelegateHolder(delegate)
        });
    }

    pub fn try_deliver_user_notification(
        app_handle: &AppHandle,
        req: &NativeNotificationRequest,
    ) -> bool {
        if !is_bundled_app() {
            return false;
        }
        install_delegate(app_handle);

        let (Some(center_cls), Some(content_cls), Some(req_cls)) = (
            AnyClass::get(c"UNUserNotificationCenter"),
            AnyClass::get(c"UNMutableNotificationContent"),
            AnyClass::get(c"UNNotificationRequest"),
        ) else {
            return false;
        };

        let title = if req.title.trim().is_empty() {
            "Mira"
        } else {
            req.title.trim()
        };
        let subtitle = req
            .subtitle
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let body = req.body.trim();
        let thread_id = req
            .thread_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let seq = NEXT_REQUEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let request_id = format!("mira-notify-{seq}");
        if let Some(sid) = req.session_id.as_deref() {
            record_request_session(&request_id, sid);
        }

        unsafe {
            let content: Retained<AnyObject> = msg_send![content_cls, new];
            let ns_title = NSString::from_str(title);
            let _: () = msg_send![&content, setTitle: &*ns_title];

            if let Some(sub) = subtitle {
                let ns_sub = NSString::from_str(sub);
                let _: () = msg_send![&content, setSubtitle: &*ns_sub];
            }

            if !body.is_empty() {
                let ns_body = NSString::from_str(body);
                let _: () = msg_send![&content, setBody: &*ns_body];
            }

            if let Some(tid) = thread_id {
                let ns_tid = NSString::from_str(tid);
                let _: () = msg_send![&content, setThreadIdentifier: &*ns_tid];
            }

            if req.sound {
                if let Some(sound_cls) = AnyClass::get(c"UNNotificationSound") {
                    let default_sound: Retained<AnyObject> = msg_send![sound_cls, defaultSound];
                    let _: () = msg_send![&content, setSound: Some(&*default_sound)];
                }
            }

            let ns_req_id = NSString::from_str(&request_id);
            let un_req: Retained<AnyObject> = msg_send![
                req_cls,
                requestWithIdentifier: &*ns_req_id,
                content: &*content,
                trigger: Option::<&AnyObject>::None
            ];

            let center: Retained<AnyObject> = msg_send![center_cls, currentNotificationCenter];
            let center_for_block = center.clone();
            let req_for_block = un_req.clone();

            let auth_block = RcBlock::new(move |granted: Bool, _err: *mut AnyObject| {
                if !granted.as_bool() {
                    return;
                }
                let add_done = RcBlock::new(|_add_err: *mut AnyObject| {});
                let _: () = msg_send![
                    &center_for_block,
                    addNotificationRequest: &*req_for_block,
                    withCompletionHandler: &*add_done
                ];
            });

            let _: () = msg_send![
                &center,
                requestAuthorizationWithOptions: UN_AUTH_OPTIONS,
                completionHandler: &*auth_block
            ];
        }

        true
    }

    pub fn escape_applescript_string(raw: &str) -> String {
        raw.replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('\r', " ")
            .replace('\n', " ")
    }
}

pub fn install_notification_delegate(app_handle: &AppHandle) {
    #[cfg(target_os = "macos")]
    macos::install_delegate(app_handle);
    #[cfg(not(target_os = "macos"))]
    let _ = app_handle;
}

/// Sends a native OS notification with optional `subtitle` and `threadId`.
/// Returns `Ok(true)` when delivered directly by the native OS notification center.
#[tauri::command]
pub fn send_native_notification(
    app_handle: AppHandle,
    req: NativeNotificationRequest,
) -> Result<bool, String> {
    let title = req.title.trim();
    let body = req.body.trim();
    if title.is_empty() && body.is_empty() {
        return Ok(false);
    }

    #[cfg(target_os = "macos")]
    {
        if macos::try_deliver_user_notification(&app_handle, &req) {
            return Ok(true);
        }
        if !req.allow_fallback {
            return Ok(false);
        }
        let escaped_title =
            macos::escape_applescript_string(if title.is_empty() { "Mira" } else { title });
        let escaped_body = macos::escape_applescript_string(body);
        let subtitle_clause = req
            .subtitle
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|sub| {
                format!(
                    " subtitle \"{}\"",
                    macos::escape_applescript_string(sub)
                )
            })
            .unwrap_or_default();
        let sound_clause = if req.sound {
            " sound name \"default\""
        } else {
            ""
        };
        let script = format!(
            "display notification \"{escaped_body}\" with title \"{escaped_title}\"{subtitle_clause}{sound_clause}"
        );
        let mut cmd = Command::new("/usr/bin/osascript");
        cmd.arg("-e").arg(script);
        crate::spawn_and_reap(cmd)?;
        Ok(true)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = app_handle;
        let combined_body = match req
            .subtitle
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(sub) if !body.is_empty() => format!("{sub}\n{body}"),
            Some(sub) => sub.to_string(),
            None => body.to_string(),
        };
        let mut cmd = Command::new("notify-send");
        cmd.arg(if title.is_empty() { "Mira" } else { title })
            .arg(combined_body);
        let _ = crate::spawn_and_reap(cmd);
        Ok(true)
    }

    #[cfg(target_os = "windows")]
    {
        let _ = (app_handle, title, body, req.sound, req.allow_fallback);
        Ok(false)
    }
}
