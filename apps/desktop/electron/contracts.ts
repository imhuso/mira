export const PACKAGED_SCHEME = "mira-app";
export const PACKAGED_HOST = "localhost";
export const PACKAGED_ORIGIN = `${PACKAGED_SCHEME}://${PACKAGED_HOST}`;

export const DEV_VITE_PORT = 1520;
export const DEV_ORIGIN = `http://localhost:${DEV_VITE_PORT}`;
export const DEV_MIRA_HOME_DIR_NAME = ".mira-electron-dev";
export const DEV_CORE_PORT = "43291";
export const DEV_APP_ID = "dev.mira.desktop.electron-dev";
export const PROD_APP_ID = "dev.mira.desktop";

export const BROWSER_POPOUT_LABEL = "browser-popout";
export const REPLACE_INSTANCE_ARG = "--replace-instance";

export const IPC_INVOKE_CHANNEL = "mira-shell:invoke";
export const IPC_EVENT_CHANNEL = "mira-shell:event";

/**
 * Exact 26-command allowlist matching `generate_handler!` in `apps/desktop/src-tauri/src/lib.rs`.
 */
export const SHELL_COMMANDS = [
  "get_core_info",
  "pick_project_folder",
  "pick_files",
  "pick_images",
  "read_clipboard_files",
  "classify_dropped_paths",
  "filter_directories",
  "reveal_path",
  "open_external_url",
  "send_native_notification",
  "focus_main_window",
  "is_window_focused",
  "get_display_refresh_rate_hz",
  "open_browser_popout_window",
  "close_browser_popout_window",
  "set_browser_popout_title",
  "is_browser_popout_open",
  "forward_browser_screenshot_to_main",
  "reopen_app",
  "set_window_theme",
  "take_pending_deep_links",
  "sync_tray_state",
  "set_keep_running",
  "close_main_window",
  "quit_app",
  "hold_quit_app",
] as const;

export type ShellCommandName = (typeof SHELL_COMMANDS)[number];

export const ALLOWED_COMMANDS: ReadonlySet<string> = new Set<string>(SHELL_COMMANDS);

export function isAllowedCommand(command: unknown): command is ShellCommandName {
  return typeof command === "string" && ALLOWED_COMMANDS.has(command);
}

/**
 * Exact event allowlist matching all `.emit(...)` calls in `apps/desktop/src-tauri/src/*.rs`.
 */
export const SHELL_EVENTS = [
  "core:ready",
  "core:crashed",
  "deeplink:open",
  "notification:clicked",
  "tray:action",
  "app:quit-key-down",
  "app:quit-key-up",
  "mira://browser-popout-state",
  "mira://browser-popout-select-tab",
  "mira://browser-attach-screenshot",
] as const;

export type ShellEventName = (typeof SHELL_EVENTS)[number];

export const ALLOWED_EVENTS: ReadonlySet<string> = new Set<string>(SHELL_EVENTS);

export function isAllowedEvent(event: unknown): event is ShellEventName {
  return typeof event === "string" && ALLOWED_EVENTS.has(event);
}

/**
 * Validates that an IPC sender URL strictly matches the expected shell origin.
 * Works identically in Electron (standard privileged scheme) and Node.js (where
 * non-special schemes report `origin === "null"`).
 */
export function isAllowedShellSenderUrl(rawUrl: string, expectedOrigin: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") {
    return false;
  }
  let parsed: URL;
  let expected: URL;
  try {
    parsed = new URL(rawUrl);
    expected = new URL(expectedOrigin);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (parsed.protocol !== expected.protocol) {
    return false;
  }
  if (parsed.protocol === `${PACKAGED_SCHEME}:`) {
    return parsed.hostname === expected.hostname && parsed.port === "";
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return parsed.origin === expected.origin;
  }
  return false;
}

export interface CoreInfo {
  readonly ws_url: string | null;
  readonly token: string | null;
  readonly startup_ms: number | null;
}

export interface CoreCrashedPayload {
  readonly code: number | null;
  readonly retry_in_ms: number;
}

export interface ClassifiedPaths {
  readonly directories: string[];
  readonly files: string[];
}

export interface NativeNotificationRequest {
  readonly sessionId?: string | null;
  readonly title: string;
  readonly subtitle?: string | null;
  readonly body: string;
  readonly threadId?: string | null;
  readonly sound?: boolean;
  readonly allowFallback?: boolean;
}

export interface TraySessionEntry {
  readonly id: string;
  readonly label: string;
}

export interface TrayLabels {
  readonly statusLine: string;
  readonly powerSubmenuLabel?: string | null;
  readonly powerStatusLine?: string | null;
  readonly allowSleep?: string | null;
  readonly keepRunningLabel?: string | null;
  readonly preventSleepLabel?: string | null;
  readonly graceSubmenuLabel?: string | null;
  readonly graceImmediate?: string | null;
  readonly grace2m?: string | null;
  readonly grace5m?: string | null;
  readonly grace15m?: string | null;
  readonly grace30m?: string | null;
  readonly graceCustom?: string | null;
  readonly unattendedLabel?: string | null;
  readonly showWindow: string;
  readonly newThread: string;
  readonly openFolder: string;
  readonly commandPalette: string;
  readonly settings: string;
  readonly closeWindow?: string | null;
  readonly quit: string;
  readonly tooltip: string;
}

export interface TrayPowerPayload {
  readonly keepRunning: boolean;
  readonly preventSleep: boolean;
  readonly graceSeconds: number;
  readonly supported: boolean;
}

export interface TraySyncPayload {
  readonly labels: TrayLabels;
  readonly activeItems: readonly TraySessionEntry[];
  readonly keepRunning?: boolean | null;
  readonly unattendedOn?: boolean | null;
  readonly power?: TrayPowerPayload | null;
}

export type TrayActionKind =
  | "select-session"
  | "new-thread"
  | "open-folder"
  | "command-palette"
  | "open-settings"
  | "close-window"
  | "allow-sleep"
  | "toggle-keep-running"
  | "toggle-prevent-sleep"
  | "toggle-unattended"
  | "set-power-grace";

export interface TrayActionPayload {
  readonly kind: TrayActionKind;
  readonly sessionId?: string;
  readonly graceSeconds?: number;
}

export interface QuitKeyDownPayload {
  readonly repeat: boolean;
}

export interface PersistedWindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized: boolean;
}

/** Renderer requests for the native browser view, and the view's events back. */
export const BROWSER_VIEW_CHANNEL = "mira:browser-view";
export const BROWSER_VIEW_EVENT_CHANNEL = "mira:browser-view-event";
/** Fixed window name allowed from shell windows solely for the transparent browser overlay portal. */
export const BROWSER_OVERLAY_WINDOW_NAME = "mira-browser-overlay";

export function isAllowedBrowserOverlayOpen(details: {
  readonly url: string;
  readonly frameName: string;
  readonly senderUrl: string;
  readonly referrerUrl?: string;
  readonly expectedOrigin: string;
  readonly isShellWindow: boolean;
  readonly transparentSupported: boolean;
}): boolean {
  if (
    !details.transparentSupported ||
    !details.isShellWindow ||
    details.frameName !== BROWSER_OVERLAY_WINDOW_NAME
  ) {
    return false;
  }
  if (details.url !== "about:blank" && details.url !== "") {
    return false;
  }
  if (!isAllowedShellSenderUrl(details.senderUrl, details.expectedOrigin)) {
    return false;
  }
  if (
    details.referrerUrl &&
    !isAllowedShellSenderUrl(details.referrerUrl, details.expectedOrigin)
  ) {
    return false;
  }
  return true;
}

export interface MiraShellApi {
  readonly kind: "electron";
  readonly overlayWindowName?: string;
  browserView(request: Record<string, unknown>): Promise<unknown>;
  onBrowserViewEvent(handler: (event: unknown) => void): () => void;
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  listen(event: string, handler: (payload: unknown) => void): () => void;
  pathForFile(file: File): string;
}
