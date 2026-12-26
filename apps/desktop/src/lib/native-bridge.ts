/**
 * Native shell bridge (iOS hybrid shell).
 *
 * Contract (must stay identical to `apps/ios/Sources/MiraUI/MiraShell/NativeBridge.swift`):
 * - Bootstrap: `window.__MIRA_NATIVE__` injected before page load via `WKUserScript`.
 * - Web → Native: `window.webkit.messageHandlers.mira.postMessage(message)`.
 * - Native → Web: Swift creates `window.__MIRA_NATIVE_EVENTS__` (with early-event
 *   buffering queue `_queue`) and dispatches via `window.__MIRA_NATIVE_EVENTS__.emit(event)`.
 *   `installNativeDispatch()` subscribes via `window.__MIRA_NATIVE_EVENTS__.on(dispatchNativeEvent)`
 *   to flush any events emitted before JS mounted, and also exposes `window.__miraNativeDispatch`.
 */

export type NativePlatform = "ios";

export interface NativeSafeAreaInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/** Injected by the native shell before the page loads. */
export interface MiraNativeBootstrap {
  readonly wsUrl: string;
  readonly token: string;
  readonly platform: NativePlatform;
  readonly deviceId: string;
  readonly safeAreaInsets?: NativeSafeAreaInsets;
}

export type NativeHapticKind =
  | "approve"
  | "reject"
  | "send"
  | "light"
  | "medium"
  | "success"
  | "warning"
  | "error"
  | "selection";

/** Web → native messages. */
export type WebToNativeMessage =
  | { readonly type: "openPairing" }
  | { readonly type: "haptic"; readonly kind: NativeHapticKind }
  | { readonly type: "share"; readonly text: string }
  | { readonly type: "openExternal"; readonly url: string }
  | { readonly type: "badge"; readonly count: number };

/**
 * Native → Web connection states. Must stay aligned with `MiraAppStore.swift`.
 * Only `"online" | "changed" | "reconnecting"` should trigger an immediate WS reconnect.
 */
export type NativeConnectionState =
  | "online"
  | "offline"
  | "connected"
  | "reconnecting"
  | "changed";

export function shouldReconnectOnNativeConnection(state: NativeConnectionState): boolean {
  return state === "online" || state === "changed" || state === "reconnecting";
}

/** Native → Web events. */
export type NativeToWebEvent =
  | { readonly type: "navigate"; readonly route: string }
  | { readonly type: "connection"; readonly state: NativeConnectionState }
  | { readonly type: "tokenRevoked" };

interface WebkitMessageHandler {
  postMessage(message: unknown): void;
}

/** Event bus injected by Swift `NativeBridgeScriptBuilder.bootstrapScript` at document start. */
export interface NativeEventBus {
  on(fn: (event: unknown) => void): () => void;
  emit?(event: unknown): void;
}

interface NativeWindow {
  __MIRA_NATIVE__?: unknown;
  __MIRA_NATIVE_EVENTS__?: NativeEventBus;
  __miraNativeDispatch?: (event: unknown) => void;
  webkit?: { messageHandlers?: { mira?: WebkitMessageHandler } };
}

function nativeWindow(): NativeWindow | null {
  return typeof window === "undefined" ? null : (window as unknown as NativeWindow);
}

/** Returns the validated native bootstrap, or null outside the native shell. */
export function getNativeBootstrap(): MiraNativeBootstrap | null {
  const raw = nativeWindow()?.__MIRA_NATIVE__;
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.wsUrl !== "string" || v.wsUrl.length === 0) return null;
  if (typeof v.token !== "string") return null;
  return {
    wsUrl: v.wsUrl,
    token: v.token,
    platform: "ios",
    deviceId: typeof v.deviceId === "string" ? v.deviceId : "",
    ...(v.safeAreaInsets && typeof v.safeAreaInsets === "object"
      ? { safeAreaInsets: v.safeAreaInsets as NativeSafeAreaInsets }
      : {}),
  };
}

export function isNativeShell(): boolean {
  return getNativeBootstrap() !== null;
}

export function getNativePlatform(): NativePlatform | null {
  return getNativeBootstrap()?.platform ?? null;
}

/** Sends a message to the native shell; silent no-op outside it. */
export function postToNative(message: WebToNativeMessage): void {
  const handler = nativeWindow()?.webkit?.messageHandlers?.mira;
  if (!handler) return;
  try {
    handler.postMessage(message);
  } catch {
    // Native side unavailable; ignore.
  }
}

export const nativeBridge = {
  openPairing: () => postToNative({ type: "openPairing" }),
  haptic: (kind: NativeHapticKind) => postToNative({ type: "haptic", kind }),
  share: (text: string) => postToNative({ type: "share", text }),
  openExternal: (url: string) => postToNative({ type: "openExternal", url }),
  badge: (count: number) =>
    postToNative({ type: "badge", count: Math.max(0, Math.floor(count)) }),
} as const;

const nativeListeners = new Set<(event: NativeToWebEvent) => void>();
/** Events received before any subscriber (e.g. a cold-start deep link). */
const pendingNativeEvents: NativeToWebEvent[] = [];

export function parseNativeEvent(raw: unknown): NativeToWebEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  switch (v.type) {
    case "navigate":
      return typeof v.route === "string" ? { type: "navigate", route: v.route } : null;
    case "connection":
      return v.state === "online" ||
        v.state === "offline" ||
        v.state === "connected" ||
        v.state === "reconnecting" ||
        v.state === "changed"
        ? { type: "connection", state: v.state }
        : null;
    case "tokenRevoked":
      return { type: "tokenRevoked" };
    default:
      return null;
  }
}

let tokenRevoked = false;

/** Set once the native shell reports the device token was revoked. */
export function isNativeTokenRevoked(): boolean {
  return tokenRevoked;
}

export function dispatchNativeEvent(raw: unknown): void {
  const event = parseNativeEvent(raw);
  if (!event) return;
  if (event.type === "tokenRevoked") tokenRevoked = true;
  if (nativeListeners.size === 0) {
    pendingNativeEvents.push(event);
    return;
  }
  for (const listener of nativeListeners) listener(event);
}

/** Subscribe to native → Web events. Returns an unsubscribe function. */
export function onNativeEvent(handler: (event: NativeToWebEvent) => void): () => void {
  nativeListeners.add(handler);
  if (pendingNativeEvents.length > 0) {
    const queued = pendingNativeEvents.splice(0);
    for (const event of queued) handler(event);
  }
  return () => {
    nativeListeners.delete(handler);
  };
}

let unsubscribeNativeEventBus: (() => void) | null = null;

/**
 * Installs the native → Web event receiver:
 * 1. Subscribes to Swift's `window.__MIRA_NATIVE_EVENTS__` bus (flushing any early queued events).
 * 2. Exposes `window.__miraNativeDispatch` as a direct dispatch entry point.
 */
export function installNativeDispatch(): void {
  const w = nativeWindow();
  if (!w) return;
  w.__miraNativeDispatch = dispatchNativeEvent;
  if (unsubscribeNativeEventBus) {
    unsubscribeNativeEventBus();
    unsubscribeNativeEventBus = null;
  }
  const bus = w.__MIRA_NATIVE_EVENTS__;
  if (bus && typeof bus.on === "function") {
    const off = bus.on(dispatchNativeEvent);
    unsubscribeNativeEventBus = typeof off === "function" ? off : null;
  }
}

installNativeDispatch();
