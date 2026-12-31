import { BROWSER_VIEW_EVENT_CHANNEL } from "../contracts.ts";
import { type CdpBridgeEvent, ElectronCdpBridge } from "./cdp-bridge.ts";

export const BROWSER_HOST_WS_PATH = "/browser-host";
export const BROWSER_HOST_PROTOCOL_VERSION = 1;

const INITIAL_RECONNECT_MS = 250;
const MAX_RECONNECT_MS = 5_000;

export interface BrowserHostCoreInfo {
  readonly wsUrl: string;
  readonly token: string;
}

export interface BrowserHostContext {
  getMainWindow(): import("electron").BrowserWindow | null;
  getCoreInfo(): BrowserHostCoreInfo | null;
  onCoreReady(cb: () => void): () => void;
}

/**
 * Derives `<wsOrigin>/browser-host` from Core's RPC WebSocket URL without ever
 * embedding the auth token in query parameters.
 */
export function deriveBrowserHostWsUrl(coreWsUrl: string): string {
  const parsed = new URL(coreWsUrl);
  parsed.pathname = BROWSER_HOST_WS_PATH;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export class ElectronBrowserHostClient {
  readonly bridge: ElectronCdpBridge;
  private ws: WebSocket | null = null;
  private activeUrl: string | null = null;
  private activeToken: string | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = INITIAL_RECONNECT_MS;
  private readonly unsubCoreReady: () => void;

  constructor(private readonly ctx: BrowserHostContext) {
    this.bridge = new ElectronCdpBridge({
      getMainWindow: () => ctx.getMainWindow(),
      emitEvent: (ev: CdpBridgeEvent) => this.sendJson(ev),
      emitViewEvent: (window, ev) => {
        if (!window.isDestroyed()) window.webContents.send(BROWSER_VIEW_EVENT_CHANNEL, ev);
      },
    });
    this.unsubCoreReady = ctx.onCoreReady(() => {
      if (this.stopped) return;
      const info = this.ctx.getCoreInfo();
      if (this.ws && info?.wsUrl && info.token) {
        let nextUrl: string | null = null;
        try {
          nextUrl = deriveBrowserHostWsUrl(info.wsUrl);
        } catch {
          nextUrl = null;
        }
        if (nextUrl && (nextUrl !== this.activeUrl || info.token !== this.activeToken)) {
          const stale = this.ws;
          this.ws = null;
          this.activeUrl = null;
          this.activeToken = null;
          void this.bridge.closeAllTargets().catch(() => {});
          try {
            stale.close(1000, "Core rotated");
          } catch {
            // ignore
          }
        }
      }
      this.reconnectDelayMs = INITIAL_RECONNECT_MS;
      this.clearReconnectTimer();
      this.connectIfReady();
    });
    this.connectIfReady();
  }

  private sendJson(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(payload));
      } catch {
        // close handler will schedule reconnect
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(MAX_RECONNECT_MS, Math.round(delay * 2));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectIfReady();
    }, delay);
  }

  private connectIfReady(): void {
    if (this.stopped) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    const info = this.ctx.getCoreInfo();
    if (!info?.wsUrl || !info.token) return;

    let url: string;
    try {
      url = deriveBrowserHostWsUrl(info.wsUrl);
    } catch {
      return;
    }

    const sock = new WebSocket(url);
    this.ws = sock;
    this.activeUrl = url;
    this.activeToken = info.token;

    sock.addEventListener("open", () => {
      if (this.stopped || this.ws !== sock) {
        sock.close();
        return;
      }
      this.reconnectDelayMs = INITIAL_RECONNECT_MS;
      this.sendJson({
        type: "auth",
        token: info.token,
        protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
        capabilities: {
          nativeView: true,
          persistentContexts: true,
          popupTabs: true,
        },
      });
    });

    sock.addEventListener("message", (ev) => {
      if (this.stopped || this.ws !== sock) return;
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      let msg: {
        type?: unknown;
        id?: unknown;
        method?: unknown;
        params?: unknown;
        sessionId?: unknown;
      };
      try {
        msg = JSON.parse(raw) as typeof msg;
      } catch {
        return;
      }
      if (msg.type === "auth_ok") {
        console.info(`[mira:electron] browser-host connected url=${url}`);
        return;
      }
      if (typeof msg.id === "number" && typeof msg.method === "string") {
        const params =
          msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
            ? (msg.params as Record<string, unknown>)
            : {};
        const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined;
        void this.bridge
          .handleCommand(msg.method, params, sessionId)
          .then((result) => {
            this.sendJson({ id: msg.id, result });
          })
          .catch((err: unknown) => {
            this.sendJson({
              id: msg.id,
              error: {
                code: -32000,
                message: err instanceof Error ? err.message : String(err),
              },
            });
          });
      }
    });

    const handleDisconnect = (ev?: Event) => {
      if (this.ws === sock) {
        this.ws = null;
        this.activeUrl = null;
        this.activeToken = null;
        void this.bridge.closeAllTargets().catch(() => {});
        const closeCode =
          ev && "code" in ev && typeof (ev as CloseEvent).code === "number"
            ? (ev as CloseEvent).code
            : undefined;
        console.info(`[mira:electron] browser-host disconnected code=${String(closeCode ?? "")}`);
        // Wait for `onCoreReady` after explicit auth/protocol rejection instead of looping.
        if (!this.stopped && closeCode !== 4401 && closeCode !== 4400) {
          this.scheduleReconnect();
        }
      }
    };

    sock.addEventListener("close", handleDisconnect);
    // Do not clear `this.ws` or schedule reconnect on `error`: per the WebSocket
    // spec `close` follows with the authoritative close code (e.g. 4401 / 4400).
    sock.addEventListener("error", () => {});
  }

  stop(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.stopped = true;
    this.clearReconnectTimer();
    this.unsubCoreReady();
    const sock = this.ws;
    this.ws = null;
    this.activeUrl = null;
    this.activeToken = null;
    if (sock) {
      try {
        sock.close(1000, "Shell shutting down");
      } catch {
        // ignore
      }
    }
    return this.bridge.dispose().catch(() => {});
  }
}
