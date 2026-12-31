import { timingSafeEqual } from "node:crypto";
import type { CdpConnection, CdpEventMessage } from "./cdp-pipe.ts";

export const BROWSER_HOST_WS_PATH = "/browser-host";
export const BROWSER_HOST_PROTOCOL_VERSION = 1;
export const BROWSER_HOST_AUTH_CLOSE_CODE = 4401;
export const BROWSER_HOST_BAD_REQUEST_CLOSE_CODE = 4400;
export const BROWSER_HOST_AUTH_TIMEOUT_MS = 5_000;
export const DEFAULT_BROWSER_HOST_CDP_TIMEOUT_MS = 10_000;

export interface BrowserHostSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface BrowserHostCapabilities {
  readonly nativeView: boolean;
  readonly persistentContexts: boolean;
  readonly popupTabs: boolean;
}

export const DEFAULT_LEGACY_BROWSER_HOST_CAPABILITIES: BrowserHostCapabilities = {
  nativeView: true,
  persistentContexts: false,
  popupTabs: false,
};

function parseBrowserHostCapabilities(raw: unknown): BrowserHostCapabilities {
  if (raw === undefined || raw === null) {
    return DEFAULT_LEGACY_BROWSER_HOST_CAPABILITIES;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { nativeView: false, persistentContexts: false, popupTabs: false };
  }
  const rec = raw as Record<string, unknown>;
  return {
    nativeView: rec.nativeView === true,
    persistentContexts: rec.persistentContexts === true,
    popupTabs: rec.popupTabs === true,
  };
}

export interface BrowserHostStatus {
  readonly connected: boolean;
  readonly protocolVersion?: number;
  readonly connectedAt?: number;
  readonly capabilities?: BrowserHostCapabilities;
}

interface PendingCommand {
  readonly method: string;
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const WS_OPEN = 1;

export function isBrowserHostUrlTokenForbidden(rawUrl: string): boolean {
  try {
    return new URL(rawUrl, "http://127.0.0.1").searchParams.has("token");
  } catch {
    return false;
  }
}

export function verifyBrowserHostToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || provided.length === 0 || expected.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * CDP connection backed by an authenticated desktop shell WebSocket
 * (`/browser-host`), where the host bridges embedded browser views to Core
 * without opening any unauthenticated TCP debug port.
 */
export class CdpBrowserHostConnection implements CdpConnection {
  readonly kind = "browser-host" as const;
  readonly managedExternally = true;
  readonly capabilities: BrowserHostCapabilities;
  readonly supportsNativeView: boolean;
  readonly supportsPersistentContexts: boolean;
  readonly supportsPopupTabs: boolean;
  private socket: BrowserHostSocketLike | null;
  private nextId = 1;
  private closed = false;
  private readonly defaultTimeoutMs: number;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly eventListeners = new Set<(ev: CdpEventMessage) => void>();
  private readonly closeListeners = new Set<() => void>();

  constructor(
    socket: BrowserHostSocketLike,
    options?: {
      readonly defaultTimeoutMs?: number;
      readonly capabilities?: BrowserHostCapabilities;
    },
  ) {
    this.socket = socket;
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_BROWSER_HOST_CDP_TIMEOUT_MS;
    this.capabilities = options?.capabilities ?? DEFAULT_LEGACY_BROWSER_HOST_CAPABILITIES;
    this.supportsNativeView = this.capabilities.nativeView;
    this.supportsPersistentContexts = this.capabilities.persistentContexts;
    this.supportsPopupTabs = this.capabilities.popupTabs;
  }

  isConnected(): boolean {
    return !this.closed && Boolean(this.socket && this.socket.readyState === WS_OPEN);
  }

  handleMessage(raw: string | Uint8Array): void {
    if (this.closed) return;
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let msg: {
      id?: unknown;
      method?: unknown;
      params?: unknown;
      sessionId?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string; data?: string };
    };
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const detail = msg.error.data
          ? `${msg.error.message ?? "CDP error"} (${msg.error.data})`
          : (msg.error.message ?? "CDP error");
        p.reject(new Error(detail));
      } else {
        p.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === "string") {
      const ev: CdpEventMessage = {
        method: msg.method,
        ...(msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
          ? { params: msg.params as Record<string, unknown> }
          : {}),
        ...(typeof msg.sessionId === "string" ? { sessionId: msg.sessionId } : {}),
      };
      for (const fn of this.eventListeners) {
        try {
          fn(ev);
        } catch {
          // isolate listener errors
        }
      }
    }
  }

  handleClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket = null;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error(`Browser host disconnected while waiting for "${p.method}"`));
    }
    for (const fn of this.closeListeners) {
      try {
        fn();
      } catch {
        // isolate listener errors
      }
    }
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    options?: { readonly sessionId?: string; readonly timeoutMs?: number },
  ): Promise<T> {
    if (!this.isConnected() || !this.socket) {
      return Promise.reject(new Error(`Browser host is not connected ("${method}")`));
    }
    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const sock = this.socket;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      try {
        sock.send(
          JSON.stringify(
            options?.sessionId
              ? { id, method, params, sessionId: options.sessionId }
              : { id, method, params },
          ),
        );
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
        this.handleClosed();
      }
    });
  }

  onEvent(listener: (ev: CdpEventMessage) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** Immediately closes the transport without waiting for `Browser.close` (used on replacement). */
  forceClose(reason = "Replaced by new connection"): void {
    const sock = this.socket;
    this.handleClosed();
    if (sock) {
      try {
        sock.close(1000, reason);
      } catch {
        // ignore
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.isConnected()) {
      await this.send("Browser.close", {}, { timeoutMs: 1_500 }).catch(() => {});
    }
    const sock = this.socket;
    this.handleClosed();
    if (sock) {
      try {
        sock.close(1000, "Closed by Core");
      } catch {
        // ignore
      }
    }
  }
}

export interface BrowserHostSocketSession {
  onMessage(raw: string | Uint8Array): Promise<void>;
  onClose(): void;
}

export interface BrowserHostRegistryOptions {
  readonly authTimeoutMs?: number;
  readonly defaultCommandTimeoutMs?: number;
}

/**
 * Tracks the currently authenticated desktop shell browser host connection.
 * When disconnected or absent, callers fall back to self-launched Chrome.
 */
export class BrowserHostRegistry {
  private active: CdpBrowserHostConnection | null = null;
  private connectedAt: number | undefined;
  private protocolVersion: number | undefined;
  private readonly authTimeoutMs: number;
  private readonly defaultCommandTimeoutMs: number;
  private readonly statusListeners = new Set<(status: BrowserHostStatus) => void>();

  constructor(options: BrowserHostRegistryOptions = {}) {
    this.authTimeoutMs = options.authTimeoutMs ?? BROWSER_HOST_AUTH_TIMEOUT_MS;
    this.defaultCommandTimeoutMs =
      options.defaultCommandTimeoutMs ?? DEFAULT_BROWSER_HOST_CDP_TIMEOUT_MS;
  }

  getActiveConnection(): CdpBrowserHostConnection | null {
    if (this.active && !this.active.isConnected()) {
      this.active = null;
      this.connectedAt = undefined;
      this.protocolVersion = undefined;
    }
    return this.active;
  }

  getStatus(): BrowserHostStatus {
    const conn = this.getActiveConnection();
    if (!conn) return { connected: false };
    return {
      connected: true,
      ...(this.protocolVersion !== undefined ? { protocolVersion: this.protocolVersion } : {}),
      ...(this.connectedAt !== undefined ? { connectedAt: this.connectedAt } : {}),
      capabilities: conn.capabilities,
    };
  }

  onStatusChange(listener: (status: BrowserHostStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private emitStatus(): void {
    const status = this.getStatus();
    for (const fn of this.statusListeners) {
      try {
        fn(status);
      } catch {
        // isolate listener errors
      }
    }
  }

  /**
   * Binds a freshly upgraded `/browser-host` WebSocket. The first frame must be
   * `{ type: "auth", token, protocolVersion? }` within `authTimeoutMs`.
   */
  attachSocket(
    socket: BrowserHostSocketLike,
    verifyToken: (token: string) => boolean | Promise<boolean>,
  ): BrowserHostSocketSession {
    let settled = false;
    let conn: CdpBrowserHostConnection | null = null;
    let authTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          socket.close(BROWSER_HOST_AUTH_CLOSE_CODE, "Authentication timeout");
        } catch {
          // ignore
        }
      }
    }, this.authTimeoutMs);
    authTimer.unref?.();

    const clearAuthTimer = () => {
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
    };

    return {
      onMessage: async (raw: string | Uint8Array) => {
        if (conn) {
          conn.handleMessage(raw);
          return;
        }
        if (settled) return;

        const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          settled = true;
          clearAuthTimer();
          socket.close(BROWSER_HOST_BAD_REQUEST_CLOSE_CODE, "Expected JSON auth frame");
          return;
        }

        if (parsed.type !== "auth" || typeof parsed.token !== "string") {
          settled = true;
          clearAuthTimer();
          socket.close(
            BROWSER_HOST_BAD_REQUEST_CLOSE_CODE,
            "First frame must be { type: 'auth', token }",
          );
          return;
        }

        if (
          parsed.protocolVersion !== undefined &&
          parsed.protocolVersion !== BROWSER_HOST_PROTOCOL_VERSION
        ) {
          settled = true;
          clearAuthTimer();
          socket.close(
            BROWSER_HOST_BAD_REQUEST_CLOSE_CODE,
            `Unsupported protocolVersion (expected ${BROWSER_HOST_PROTOCOL_VERSION})`,
          );
          return;
        }

        const ok = await Promise.resolve(verifyToken(parsed.token)).catch(() => false);
        if (settled) return;
        clearAuthTimer();
        if (!ok) {
          settled = true;
          socket.close(BROWSER_HOST_AUTH_CLOSE_CODE, "Unauthorized");
          return;
        }

        settled = true;
        const capabilities = parseBrowserHostCapabilities(parsed.capabilities);
        const previous = this.active;
        const nextConn = new CdpBrowserHostConnection(socket, {
          defaultTimeoutMs: this.defaultCommandTimeoutMs,
          capabilities,
        });
        conn = nextConn;
        this.active = nextConn;
        this.connectedAt = Date.now();
        this.protocolVersion = BROWSER_HOST_PROTOCOL_VERSION;

        nextConn.onClose(() => {
          if (this.active === nextConn) {
            this.active = null;
            this.connectedAt = undefined;
            this.protocolVersion = undefined;
            this.emitStatus();
          }
        });

        try {
          socket.send(
            JSON.stringify({
              type: "auth_ok",
              protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
            }),
          );
        } catch {
          nextConn.handleClosed();
          return;
        }

        if (previous && previous !== nextConn) {
          previous.forceClose("Replaced by new browser host connection");
        }
        this.emitStatus();
      },
      onClose: () => {
        settled = true;
        clearAuthTimer();
        conn?.handleClosed();
      },
    };
  }

  async dispose(): Promise<void> {
    const cur = this.active;
    this.active = null;
    this.connectedAt = undefined;
    this.protocolVersion = undefined;
    if (cur) {
      await cur.close().catch(() => {});
    }
    this.statusListeners.clear();
  }
}
