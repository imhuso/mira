import type { NotificationEventType, NotificationsConfig } from "@mira/ui-api";
import { invoke, isDesktopShell, listen } from "./shell/index.ts";

export const DEFAULT_NOTIFICATIONS_CONFIG: NotificationsConfig = {
  enabled: true,
  desktop: true,
  events: {
    needsInput: true,
    done: true,
    error: true,
    stalled: true,
    teamAlert: true,
  },
  suppressWhenFocused: true,
  mergeWindowSec: 30,
  sound: false,
  channels: [],
};

export interface NotificationDispatchRequest {
  readonly sessionId: string;
  readonly eventType: NotificationEventType;
  readonly title: string;
  readonly subtitle?: string;
  readonly body: string;
  readonly threadId?: string;
}

export interface NotificationDeliveryPayload {
  readonly sessionId: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly body: string;
  readonly threadId?: string;
  readonly sound: boolean;
}

export interface NotificationDispatcherDeps {
  readonly now?: () => number;
  readonly isWindowFocused?: () => Promise<boolean> | boolean;
  readonly getActiveSessionId?: () => string | null;
  readonly deliver?: (req: NotificationDeliveryPayload) => Promise<void> | void;
}

/**
 * Coordinates desktop system notifications with focus suppression and
 * per-session merge windows (E3). Pure enough to be unit tested directly.
 */
export class NotificationDispatcher {
  private config: NotificationsConfig = { ...DEFAULT_NOTIFICATIONS_CONFIG };
  private readonly lastSentBySession = new Map<
    string,
    { readonly at: number; readonly eventType: NotificationEventType }
  >();
  private readonly now: () => number;
  private readonly isWindowFocused: () => Promise<boolean> | boolean;
  private readonly getActiveSessionId: () => string | null;
  private readonly deliver: (
    req: NotificationDeliveryPayload,
  ) => Promise<void> | void;

  constructor(deps: NotificationDispatcherDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.isWindowFocused =
      deps.isWindowFocused ??
      (async () => {
        if (isDesktopShell()) {
          try {
            return await invoke<boolean>("is_window_focused");
          } catch {
            // fall through to document.hasFocus
          }
        }
        return typeof document !== "undefined" ? document.hasFocus() : false;
      });
    this.getActiveSessionId = deps.getActiveSessionId ?? (() => null);
    this.deliver = deps.deliver ?? defaultDeliverNotification;
  }

  getConfig(): NotificationsConfig {
    return this.config;
  }

  setConfig(next: NotificationsConfig): void {
    this.config = {
      enabled: next.enabled,
      desktop: next.desktop ?? true,
      events: { ...next.events },
      suppressWhenFocused: next.suppressWhenFocused,
      mergeWindowSec: next.mergeWindowSec,
      sound: next.sound,
      ...(Array.isArray(next.channels) ? { channels: [...next.channels] } : { channels: [] }),
    };
  }

  patchKey(key: string, value: unknown): void {
    if (key === "notifications.enabled" && typeof value === "boolean") {
      this.config = { ...this.config, enabled: value };
    } else if (key === "notifications.desktop" && typeof value === "boolean") {
      this.config = { ...this.config, desktop: value };
    } else if (
      key === "notifications.suppressWhenFocused" &&
      typeof value === "boolean"
    ) {
      this.config = { ...this.config, suppressWhenFocused: value };
    } else if (
      key === "notifications.mergeWindowSec" &&
      typeof value === "number" &&
      Number.isFinite(value)
    ) {
      this.config = { ...this.config, mergeWindowSec: Math.max(0, value) };
    } else if (key === "notifications.sound" && typeof value === "boolean") {
      this.config = { ...this.config, sound: value };
    } else if (key === "notifications.channels" && Array.isArray(value)) {
      this.config = {
        ...this.config,
        channels: value.filter((item): item is string => typeof item === "string"),
      };
    } else if (
      key.startsWith("notifications.events.") &&
      typeof value === "boolean"
    ) {
      const evKey = key.slice(
        "notifications.events.".length,
      ) as NotificationEventType;
      if (evKey in this.config.events) {
        this.config = {
          ...this.config,
          events: { ...this.config.events, [evKey]: value },
        };
      }
    }
  }

  async notify(req: NotificationDispatchRequest): Promise<boolean> {
    if (!this.config.enabled || this.config.desktop === false) {
      return false;
    }
    if (!this.config.events[req.eventType]) {
      return false;
    }
    if (this.config.suppressWhenFocused) {
      const focused = await this.isWindowFocused();
      if (focused && this.getActiveSessionId() === req.sessionId) {
        return false;
      }
    }

    const now = this.now();
    const mergeWindowMs = Math.max(0, this.config.mergeWindowSec) * 1000;
    const prev = this.lastSentBySession.get(req.sessionId);
    if (prev && mergeWindowMs > 0 && now - prev.at < mergeWindowMs) {
      return false;
    }

    this.lastSentBySession.set(req.sessionId, {
      at: now,
      eventType: req.eventType,
    });

    await this.deliver({
      sessionId: req.sessionId,
      title: req.title,
      ...(req.subtitle ? { subtitle: req.subtitle } : {}),
      body: req.body,
      ...(req.threadId ? { threadId: req.threadId } : {}),
      sound: this.config.sound,
    });
    return true;
  }

  resetSessionMerge(sessionId: string): void {
    this.lastSentBySession.delete(sessionId);
  }
}

let onNotificationClickHandler: ((sessionId: string) => void) | undefined;
let nativeClickListenerInstalled = false;

function ensureNativeClickListener(): void {
  if (nativeClickListenerInstalled || !isDesktopShell()) {
    return;
  }
  nativeClickListenerInstalled = true;
  void listen<string>("notification:clicked", (event) => {
    const sid = typeof event.payload === "string" ? event.payload.trim() : "";
    if (sid) {
      onNotificationClickHandler?.(sid);
    }
  }).catch(() => {
    nativeClickListenerInstalled = false;
  });
}

export function setNotificationClickHandler(
  handler: ((sessionId: string) => void) | undefined,
): void {
  onNotificationClickHandler = handler;
  if (handler) {
    ensureNativeClickListener();
  }
}

async function defaultDeliverNotification(
  req: NotificationDeliveryPayload,
): Promise<void> {
  if (isDesktopShell()) {
    ensureNativeClickListener();
    // Prefer native bundled OS notification center first so macOS renders
    // distinct `subtitle` + `threadIdentifier` grouping with Mira's app icon.
    const deliveredNative = await invoke<boolean>("send_native_notification", {
      req: {
        sessionId: req.sessionId,
        title: req.title,
        subtitle: req.subtitle,
        body: req.body,
        threadId: req.threadId,
        sound: req.sound,
        allowFallback: false,
      },
    }).catch(() => false);
    if (deliveredNative) {
      return;
    }
  }

  const webBody = req.subtitle ? `${req.subtitle}\n${req.body}` : req.body;
  if (typeof window !== "undefined" && "Notification" in window) {
    try {
      if (Notification.permission === "default") {
        await Notification.requestPermission().catch(() => "denied");
      }
      if (Notification.permission === "granted") {
        const n = new Notification(req.title, {
          body: webBody,
          icon: "/icon.png",
          silent: !req.sound,
          tag: `mira-session-${req.sessionId}`,
        });
        n.onclick = () => {
          if (isDesktopShell()) {
            void invoke("focus_main_window").catch(() => {});
          } else {
            window.focus();
          }
          onNotificationClickHandler?.(req.sessionId);
        };
        return;
      }
    } catch {
      // Fall back to Rust script/CLI notification command below.
    }
  }

  if (isDesktopShell()) {
    await invoke<boolean>("send_native_notification", {
      req: {
        sessionId: req.sessionId,
        title: req.title,
        subtitle: req.subtitle,
        body: req.body,
        threadId: req.threadId,
        sound: req.sound,
        allowFallback: true,
      },
    }).catch(() => false);
  }
}

let activeSessionGetter: () => string | null = () => null;

export function setNotificationActiveSessionGetter(
  getter: () => string | null,
): void {
  activeSessionGetter = getter;
}

export const desktopNotifications = new NotificationDispatcher({
  getActiveSessionId: () => activeSessionGetter(),
});
