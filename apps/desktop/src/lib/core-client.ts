export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** Core reports a session that no longer exists with the `SESSION_NOT_FOUND` business code. */
export function isSessionNotFoundError(err: unknown): boolean {
  if (!(err instanceof RpcError)) return false;
  return (err.data as { readonly code?: unknown } | null | undefined)?.code === "SESSION_NOT_FOUND";
}

import type {
  CommandMetadata,
  UiClient,
  UiCommand,
  UiEvent,
  UiQuery,
  UiUnsubscribe,
} from "@mira/ui-api";
import { getNativeBootstrap } from "./native-bridge.ts";
import { invoke, isDesktopShell } from "./shell/index.ts";

export interface CoreBootstrapInfo {
  readonly wsUrl: string;
  readonly token?: string;
  readonly sidecarStartupMs?: number;
}

export type ConnectionState = "connecting" | "connected" | "disconnected";

export interface ReconnectScheduleInfo {
  readonly attempt: number;
  readonly nextRetryAt: number | null;
}


export interface CoreProviderCatalogItem {
  readonly key: string;
  readonly providerId: string;
  readonly label: string;
  readonly source: "runtime" | "plugin";
  readonly runtimeId?: string;
  readonly runtimeLabel?: string;
  readonly accountSignIn?: boolean;
  readonly requiresApiKey?: boolean;
  readonly added: boolean;
  readonly pluginId?: string;
}

export interface CoreProviderCatalogResult {
  readonly items: readonly CoreProviderCatalogItem[];
}

export interface CoreAttachProviderInput {
  readonly key: string;
  readonly apiKey?: string;
}

export interface CoreDetachProviderInput {
  readonly key: string;
}
export interface CoreWsClientOptions {
  readonly requestTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly autoReconnect?: boolean;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly webSocketFactory?: (url: string) => WebSocket;
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_INITIAL_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 15_000;

/**
 * `true` when the shared `<App/>` runs outside a desktop shell (iPhone /
 * browser over `/app/*`). Hide affordances that act on the Mac's screen or that
 * the remote scope denies.
 */
export function isRemoteShell(): boolean {
  return !isDesktopShell();
}

export async function discoverCoreBootstrap(): Promise<CoreBootstrapInfo> {
  if (isDesktopShell()) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const info = await invoke<{
        ws_url: string | null;
        token: string | null;
        startup_ms: number | null;
      }>("get_core_info");
      if (info.ws_url) {
        return {
          wsUrl: info.ws_url,
          ...(info.token ? { token: info.token } : {}),
          ...(info.startup_ms !== null
            ? { sidecarStartupMs: info.startup_ms }
            : {}),
        };
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error("Timed out waiting for Mira Core sidecar to become ready");
  }

  const native = getNativeBootstrap();
  if (native) {
    return { wsUrl: native.wsUrl, ...(native.token ? { token: native.token } : {}) };
  }

  const envUrl = import.meta.env.VITE_CORE_WS_URL as string | undefined;
  const envToken = import.meta.env.VITE_CORE_TOKEN as string | undefined;
  return {
    wsUrl: envUrl && envUrl.length > 0 ? envUrl : "ws://127.0.0.1:4318/ws",
    ...(envToken && envToken.length > 0 ? { token: envToken } : {}),
  };
}

function buildAuthenticatedUrl(wsUrl: string, token?: string): string {
  if (!token) {
    return wsUrl;
  }
  try {
    const parsed = new URL(wsUrl);
    if (!parsed.searchParams.has("token")) {
      parsed.searchParams.set("token", token);
    }
    return parsed.toString();
  } catch {
    const sep = wsUrl.includes("?") ? "&" : "?";
    return `${wsUrl}${sep}token=${encodeURIComponent(token)}`;
  }
}

export class CoreWsClient implements UiClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly eventListeners = new Set<(event: UiEvent) => void>();
  private readonly topicListeners = new Map<string, Set<(event: UiEvent<any>) => void>>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private focusedSessionIds: readonly string[] | null = null;
  private lastSentFocusSignature: string | null = null;
  private readonly reconnectListeners = new Set<() => void>();
  private readonly reconnectScheduleListeners = new Set<
    (info: ReconnectScheduleInfo) => void
  >();
  private readonly registeredCommands = new Map<string, CommandMetadata>();
  private state: ConnectionState = "disconnected";
  private reconnectAttempt = 0;

  private readonly requestTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly autoReconnect: boolean;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly webSocketFactory: (url: string) => WebSocket;

  private lastWsUrl: string | null = null;
  private lastToken: string | undefined;
  private manualDisconnect = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastEventSeq = 0;
  private missedEvents = 0;

  constructor(options: CoreWsClientOptions = {}) {
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.autoReconnect = options.autoReconnect ?? true;
    this.initialReconnectDelayMs =
      options.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_MS;
    this.maxReconnectDelayMs =
      options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS;
    this.reconnectDelayMs = this.initialReconnectDelayMs;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url));
  }

  getLastEventSeq(): number {
    return this.lastEventSeq;
  }

  getMissedEventCount(): number {
    return this.missedEvents;
  }

  /**
   * Returns the `/browser-stream` binary WebSocket endpoint (without token in URL)
   * and the opaque token to transmit in the first `{ type: "auth" }` frame.
   */
  getBrowserStreamEndpoint(): {
    readonly streamWsUrl: string;
    readonly token?: string;
  } | null {
    if (!this.lastWsUrl) return null;
    try {
      const parsed = new URL(this.lastWsUrl);
      parsed.search = "";
      parsed.pathname = parsed.pathname.replace(/\/ws\/?$/, "/browser-stream");
      if (!parsed.pathname.endsWith("/browser-stream")) {
        parsed.pathname = "/browser-stream";
      }
      return {
        streamWsUrl: parsed.toString(),
        ...(this.lastToken ? { token: this.lastToken } : {}),
      };
    } catch {
      return null;
    }
  }

  /** Core's sandboxed host page for HTML artifacts; `null` before the first connection. */
  getArtifactFrameUrl(): string | null {
    if (!this.lastWsUrl) return null;
    try {
      const { protocol, host } = new URL(this.lastWsUrl);
      return `${protocol === "wss:" ? "https:" : "http:"}//${host}/artifact-frame`;
    } catch {
      return null;
    }
  }

  onEvent(handler: (event: UiEvent) => void): () => void {
    this.eventListeners.add(handler);
    return () => {
      this.eventListeners.delete(handler);
    };
  }

  onReconnect(handler: () => void): () => void {
    this.reconnectListeners.add(handler);
    return () => {
      this.reconnectListeners.delete(handler);
    };
  }

  onReconnectSchedule(
    handler: (info: ReconnectScheduleInfo) => void,
  ): () => void {
    this.reconnectScheduleListeners.add(handler);
    return () => {
      this.reconnectScheduleListeners.delete(handler);
    };
  }

  private emitReconnectSchedule(info: ReconnectScheduleInfo): void {
    for (const listener of this.reconnectScheduleListeners) {
      listener(info);
    }
  }

  subscribe<TPayload = unknown>(
    topic: string,
    handler: (event: UiEvent<TPayload>) => void,
  ): UiUnsubscribe {
    if (topic === "*") {
      return this.onEvent(handler as (event: UiEvent) => void);
    }
    let bucket = this.topicListeners.get(topic);
    if (!bucket) {
      bucket = new Set();
      this.topicListeners.set(topic, bucket);
    }
    const typed = handler as (event: UiEvent<any>) => void;
    bucket.add(typed);
    return () => {
      const current = this.topicListeners.get(topic);
      if (!current) return;
      current.delete(typed);
      if (current.size === 0) {
        this.topicListeners.delete(topic);
      }
    };
  }

  /**
   * Informs Core which session IDs this UI client is actively viewing so Core
   * suppresses unfocused background/subagent token delta storms over WebSocket.
   */
  setFocusedSessions(sessionIds: readonly string[] | null): void {
    if (sessionIds === null) {
      this.focusedSessionIds = null;
      if (this.lastSentFocusSignature === null) {
        return;
      }
      this.lastSentFocusSignature = null;
      this.sendFocusFrame(null);
      return;
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const id of sessionIds) {
      if (typeof id === "string" && id.length > 0 && !seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    unique.sort();
    const signature = unique.join("\0");
    this.focusedSessionIds = unique;
    if (signature === this.lastSentFocusSignature && this.ws?.readyState === WebSocket.OPEN) {
      return;
    }
    this.sendFocusFrame(unique, signature);
  }

  private sendFocusFrame(
    sessionIds: readonly string[] | null,
    signature: string | null = null,
  ): void {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return;
    }
    this.lastSentFocusSignature = signature;
    try {
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: this.nextId++,
          method: "events.setFocus",
          params: { sessionIds },
        }),
      );
    } catch {
      // Socket closed mid-send; will re-sync on reconnect
    }
  }

  listCommands(): readonly CommandMetadata[] {
    return [...this.registeredCommands.values()];
  }

  async refreshCommands(): Promise<readonly CommandMetadata[]> {
    const list = await this.invokeRpc<CommandMetadata[]>("commands.list");
    this.registeredCommands.clear();
    for (const cmd of list) {
      this.registeredCommands.set(cmd.id, cmd);
    }
    return list;
  }

  dispatch<TPayload = unknown, TResult = unknown>(
    command: UiCommand<TPayload>,
  ): Promise<TResult> {
    const unregistered = this.unregisteredError(command.name);
    if (unregistered) return Promise.reject(unregistered);
    return this.invokeRpc<TResult>(command.name, command.payload);
  }

  query<TParams = unknown, TResult = unknown>(
    query: UiQuery<TParams>,
  ): Promise<TResult> {
    const unregistered = this.unregisteredError(query.name);
    if (unregistered) return Promise.reject(unregistered);
    return this.invokeRpc<TResult>(query.name, query.params);
  }

  async modelProviderCatalog(): Promise<CoreProviderCatalogResult> {
    const raw = await this.query<
      undefined,
      CoreProviderCatalogResult | readonly CoreProviderCatalogItem[]
    >({
      name: "model.provider.catalog",
    });
    if (Array.isArray(raw)) {
      return { items: raw };
    }
    if (raw && "items" in raw && Array.isArray(raw.items)) {
      return { items: raw.items };
    }
    return { items: [] };
  }

  modelProviderAttach(payload: CoreAttachProviderInput): Promise<unknown> {
    return this.dispatch<CoreAttachProviderInput>({
      name: "model.provider.attach",
      payload,
    });
  }

  modelProviderDetach(payload: CoreDetachProviderInput): Promise<unknown> {
    return this.dispatch<CoreDetachProviderInput>({
      name: "model.provider.detach",
      payload,
    });
  }

  /**
   * Unknown commands fail through the returned promise, never synchronously:
   * callers use `.catch()`, and a synchronous throw inside a React effect
   * unmounts the whole tree (white screen).
   */
  private unregisteredError(name: string): Error | null {
    if (name === "commands.list") return null;
    if (this.registeredCommands.size > 0 && !this.registeredCommands.has(name)) {
      return new Error(`Command "${name}" is not in the Core command registry`);
    }
    return null;
  }

  onStateChange(handler: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(handler);
    handler(this.state);
    return () => {
      this.stateListeners.delete(handler);
    };
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private startHeartbeat(socket: WebSocket): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) {
        this.stopHeartbeat();
        return;
      }
      void this.invokeRpc("core.info").catch(() => {
        if (this.ws === socket) {
          socket.close();
        }
      });
    }, this.heartbeatIntervalMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.autoReconnect || this.manualDisconnect || !this.lastWsUrl) {
      return;
    }
    if (this.reconnectTimer !== null) {
      return;
    }
    const delay = this.reconnectDelayMs;
    this.reconnectAttempt += 1;
    this.reconnectDelayMs = Math.min(
      this.reconnectDelayMs * 2,
      this.maxReconnectDelayMs,
    );
    this.emitReconnectSchedule({
      attempt: this.reconnectAttempt,
      nextRetryAt: Date.now() + delay,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualDisconnect || !this.lastWsUrl) {
        return;
      }
      this.emitReconnectSchedule({
        attempt: this.reconnectAttempt,
        nextRetryAt: null,
      });
      void (async () => {
        if (isDesktopShell()) {
          try {
            const info = await invoke<{
              ws_url: string | null;
              token: string | null;
            }>("get_core_info");
            if (info.ws_url) {
              this.lastWsUrl = info.ws_url;
              this.lastToken = info.token ?? undefined;
            }
          } catch {
            // Fall back to last known wsUrl/token.
          }
        }
        if (this.manualDisconnect || !this.lastWsUrl) {
          return;
        }
        await this.openSocket(this.lastWsUrl, this.lastToken, true);
      })().catch(() => {
        this.scheduleReconnect();
      });
    }, delay);
  }

  private rejectAllPending(reason: string): void {
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  async connect(wsUrl: string, token?: string): Promise<void> {
    this.disconnect();
    this.manualDisconnect = false;
    this.lastWsUrl = wsUrl;
    this.lastToken = token;
    this.reconnectDelayMs = this.initialReconnectDelayMs;
    this.reconnectAttempt = 0;
    this.emitReconnectSchedule({ attempt: 0, nextRetryAt: null });
    this.lastEventSeq = 0;
    this.missedEvents = 0;

    await this.openSocket(wsUrl, token, false);
  }

  private openSocket(
    wsUrl: string,
    token: string | undefined,
    isReconnect: boolean,
  ): Promise<void> {
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.setState("connecting");

    const targetUrl = buildAuthenticatedUrl(wsUrl, token);

    return new Promise<void>((resolve, reject) => {
      const socket = this.webSocketFactory(targetUrl);
      this.ws = socket;

      let settled = false;

      socket.onopen = () => {
        if (this.ws !== socket) {
          socket.close();
          return;
        }
        settled = true;
        this.reconnectDelayMs = this.initialReconnectDelayMs;
        this.reconnectAttempt = 0;
        this.emitReconnectSchedule({ attempt: 0, nextRetryAt: null });
        this.setState("connected");
        this.startHeartbeat(socket);
        if (this.focusedSessionIds !== null) {
          this.sendFocusFrame(
            this.focusedSessionIds,
            this.focusedSessionIds.join("\0"),
          );
        }
        resolve();
        if (isReconnect) {
          for (const listener of this.reconnectListeners) {
            listener();
          }
        }
      };

      socket.onerror = () => {
        if (this.ws !== socket) {
          return;
        }
        if (!settled) {
          settled = true;
          this.setState("disconnected");
          reject(new Error(`Failed to connect to Mira Core at ${wsUrl}`));
        }
      };

      socket.onclose = () => {
        // Ignore stale close events from replaced sockets so we never clobber
        // pending requests or state belonging to a newer connection.
        if (this.ws !== socket) {
          return;
        }
        this.ws = null;
        this.stopHeartbeat();
        this.setState("disconnected");
        this.rejectAllPending("WebSocket closed before response arrived");
        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket closed before opening (${wsUrl})`));
        }
        this.scheduleReconnect();
      };

      socket.onmessage = (ev) => {
        if (this.ws !== socket) {
          return;
        }
        try {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (msg.method === "event" && msg.params) {
            const uiEvent = msg.params as UiEvent;
            if (typeof uiEvent.seq === "number") {
              if (uiEvent.seq <= this.lastEventSeq) {
                return;
              }
              if (this.lastEventSeq > 0 && uiEvent.seq > this.lastEventSeq + 1) {
                this.missedEvents += uiEvent.seq - this.lastEventSeq - 1;
              }
              this.lastEventSeq = uiEvent.seq;
            }
            for (const listener of this.eventListeners) {
              listener(uiEvent);
            }
            const topicBucket = this.topicListeners.get(uiEvent.topic);
            if (topicBucket) {
              for (const listener of topicBucket) {
                listener(uiEvent);
              }
            }
            return;
          }
          if (typeof msg.id === "number") {
            const pending = this.pending.get(msg.id);
            if (!pending) {
              return;
            }
            clearTimeout(pending.timer);
            this.pending.delete(msg.id);
            if (msg.error && typeof msg.error === "object") {
              const errObj = msg.error as {
                message?: string;
                code?: number;
                data?: unknown;
              };
              pending.reject(
                new RpcError(
                  errObj.message ?? "RPC error",
                  errObj.code,
                  errObj.data,
                ),
              );
            } else {
              pending.resolve(msg.result);
            }
          }
        } catch {
          // Ignore malformed frames
        }
      };
    });
  }

  private invokeRpc<T = unknown>(method: string, params?: unknown): Promise<T> {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Not connected to Mira Core"));
    }
    const id = this.nextId++;
    const effectiveTimeoutMs =
      // Runtime packages can be hundreds of MB.
      method === "runtime.install" &&
      this.requestTimeoutMs >= DEFAULT_REQUEST_TIMEOUT_MS
        ? Math.max(this.requestTimeoutMs, 1_800_000)
        : (method === "model.provider.login" ||
              // Git clone / fetch may take minutes.
              method === "plugin.add" ||
              method === "plugin.update") &&
            this.requestTimeoutMs >= DEFAULT_REQUEST_TIMEOUT_MS
        ? Math.max(this.requestTimeoutMs, 630_000)
        : method === "mcp.login" &&
            this.requestTimeoutMs >= DEFAULT_REQUEST_TIMEOUT_MS
          ? Math.max(this.requestTimeoutMs, 330_000)
          : (method === "model.provider.refresh" ||
                method === "model.health.probe" ||
                // Measures every candidate on disk.
                method === "storage.preview") &&
              this.requestTimeoutMs >= DEFAULT_REQUEST_TIMEOUT_MS
            ? Math.max(this.requestTimeoutMs, 120_000)
            : this.requestTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(
            new Error(
              `RPC request "${method}" timed out after ${effectiveTimeoutMs}ms`,
            ),
          );
        }
      }, effectiveTimeoutMs);

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
      );
    });
  }

  /**
   * Skips the backoff wait and reconnects immediately (e.g. native shell
   * reports a network change). No-op while connected or after `disconnect()`.
   */
  reconnectNow(): void {
    if (this.manualDisconnect || !this.lastWsUrl) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.state === "connecting" && this.reconnectTimer === null) return;
    this.clearReconnectTimer();
    this.reconnectDelayMs = this.initialReconnectDelayMs;
    void this.openSocket(this.lastWsUrl, this.lastToken, true).catch(() => {
      this.scheduleReconnect();
    });
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      prev.close();
    }
    this.rejectAllPending("WebSocket disconnected");
    this.setState("disconnected");
  }
}
