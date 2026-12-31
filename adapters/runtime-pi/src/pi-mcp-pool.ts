import * as crypto from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import type { McpExtensionOptions } from "@earendil-works/pi-coding-agent";
import {
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  StdioTransport,
  StreamableHttpTransport,
  type AuthProvider,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpTransport,
  type McpTransportCloseListener,
  type McpTransportErrorListener,
  type McpTransportMessageListener,
  type McpTransportSendOptions,
} from "@earendil-works/pi-mcp";

/** Default idle duration (90s) before a shared stdio MCP child process hibernates. */
export const DEFAULT_STDIO_MCP_IDLE_TIMEOUT_MS = 90_000;
/** Default timeout (15s) for re-initializing a woken physical stdio MCP process. */
export const DEFAULT_STDIO_MCP_HANDSHAKE_TIMEOUT_MS = 15_000;

type TransportFactory = NonNullable<McpExtensionOptions["createTransport"]>;
type PiMcpEntryParam = Parameters<TransportFactory>[0];

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (
    value.startsWith("~/") ||
    (process.platform === "win32" && value.startsWith("~\\"))
  ) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function resolveSimpleConfigValue(raw: string): string {
  if (raw.startsWith("$") && raw.length > 1 && !raw.startsWith("${")) {
    const envName = raw.slice(1);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
      return process.env[envName] ?? "";
    }
  }
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k: string) => {
    return process.env[k] ?? "";
  });
}

function hasNonEmptyCursor(params: unknown): boolean {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return false;
  }
  const cursor = (params as Record<string, unknown>).cursor;
  return typeof cursor === "string" && cursor.length > 0;
}

interface InFlightClientCall {
  readonly client: PooledVirtualStdioTransport;
  readonly originalId: JsonRpcId;
  readonly method: string;
  readonly params: unknown;
}

interface InFlightServerCall {
  readonly originalServerId: JsonRpcId;
  readonly clientId: number;
}

interface ResolvedStdioSpec {
  readonly key: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env?: Record<string, string>;
}

class SharedStdioPoolBucket {
  readonly spec: ResolvedStdioSpec;
  private readonly idleTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly onEmpty?: (bucket: SharedStdioPoolBucket) => void;
  private readonly virtualClients = new Map<number, PooledVirtualStdioTransport>();
  private nextVirtualClientId = 1;

  private physical: StdioTransport | null = null;
  private physicalStarting: Promise<StdioTransport> | null = null;
  private physicalInitialized = false;
  private physicalHandshaking: Promise<void> | null = null;
  private protocolVersion?: string;

  private savedInitializeParams: unknown;
  private cachedInitializeResult: unknown;
  private hasCachedInitialize = false;
  private cachedToolsListResult: unknown;
  private hasCachedToolsList = false;

  private readonly inFlightByMuxId = new Map<string, InFlightClientCall>();
  private readonly inFlightServerByMuxId = new Map<string, InFlightServerCall>();
  private nextServerMuxSeq = 1;
  private internalReqWaiters = new Map<
    string,
    {
      readonly resolve: (msg: JsonRpcResponse) => void;
      readonly reject: (err: Error) => void;
    }
  >();

  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    spec: ResolvedStdioSpec,
    idleTimeoutMs: number,
    handshakeTimeoutMs = DEFAULT_STDIO_MCP_HANDSHAKE_TIMEOUT_MS,
    onEmpty?: (bucket: SharedStdioPoolBucket) => void,
  ) {
    this.spec = spec;
    this.idleTimeoutMs = Math.max(250, idleTimeoutMs);
    this.handshakeTimeoutMs = Math.max(50, handshakeTimeoutMs);
    this.onEmpty = onEmpty;
  }

  createVirtualTransport(): McpTransport {
    const clientId = this.nextVirtualClientId++;
    const virtual = new PooledVirtualStdioTransport(this, clientId);
    this.virtualClients.set(clientId, virtual);
    return virtual;
  }

  get isPhysicalAlive(): boolean {
    return this.physical !== null && this.physical.pid !== undefined;
  }

  get physicalPid(): number | undefined {
    return this.physical?.pid;
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
    (this.physical as McpTransport | null)?.setProtocolVersion?.(version);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private touchIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || !this.physical) return;
    if (this.inFlightByMuxId.size > 0 || this.internalReqWaiters.size > 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (
        this.inFlightByMuxId.size === 0 &&
        this.internalReqWaiters.size === 0
      ) {
        void this.hibernatePhysical();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  async hibernatePhysical(): Promise<void> {
    this.clearIdleTimer();
    const current = this.physical;
    this.physical = null;
    this.physicalStarting = null;
    this.physicalInitialized = false;
    this.physicalHandshaking = null;
    const reason = new Error(
      this.disposed
        ? "MCP stdio pool is disposed"
        : "MCP stdio process hibernated during handshake",
    );
    for (const waiter of this.internalReqWaiters.values()) {
      waiter.reject(reason);
    }
    this.internalReqWaiters.clear();
    this.inFlightServerByMuxId.clear();
    if (current) {
      await current.close().catch(() => {});
    }
  }

  async detachVirtualClient(clientId: number): Promise<void> {
    this.virtualClients.delete(clientId);
    const prefix = `${clientId}:`;
    for (const muxId of [...this.inFlightByMuxId.keys()]) {
      if (muxId.startsWith(prefix)) {
        this.inFlightByMuxId.delete(muxId);
      }
    }
    for (const [muxServerId, call] of [...this.inFlightServerByMuxId.entries()]) {
      if (call.clientId === clientId) {
        this.inFlightServerByMuxId.delete(muxServerId);
      }
    }
    if (this.virtualClients.size === 0) {
      await this.hibernatePhysical();
      if (this.virtualClients.size === 0) {
        this.onEmpty?.(this);
      }
    } else {
      this.touchIdleTimer();
    }
  }

  private async ensurePhysicalStarted(): Promise<StdioTransport> {
    if (this.disposed) {
      throw new Error("MCP stdio pool is disposed");
    }
    if (this.physical) {
      return this.physical;
    }
    if (this.physicalStarting) {
      return this.physicalStarting;
    }

    const startTask = (async () => {
      const transport = new StdioTransport({
        command: this.spec.command,
        ...(this.spec.args ? { args: this.spec.args } : {}),
        cwd: this.spec.cwd,
        ...(this.spec.env ? { env: this.spec.env } : {}),
        stderr: "pipe",
      });
      if (this.protocolVersion) {
        (transport as McpTransport).setProtocolVersion?.(this.protocolVersion);
      }
      transport.onMessage((msg) => this.handlePhysicalMessage(transport, msg));
      transport.onError((err) => this.handlePhysicalError(transport, err));
      transport.onClose(() => this.handlePhysicalClose(transport));
      await transport.start();
      if (this.disposed || this.virtualClients.size === 0) {
        await transport.close().catch(() => {});
        throw new Error(
          this.disposed
            ? "MCP stdio pool is disposed"
            : "MCP stdio pool bucket has no active virtual clients",
        );
      }
      this.physical = transport;
      return transport;
    })().finally(() => {
      this.physicalStarting = null;
    });

    this.physicalStarting = startTask;
    return startTask;
  }

  private async ensurePhysicalReadyForRpc(): Promise<StdioTransport> {
    const transport = await this.ensurePhysicalStarted();
    if (this.physicalInitialized || !this.hasCachedInitialize) {
      return transport;
    }
    if (this.physicalHandshaking) {
      await this.physicalHandshaking;
      if (this.physical && this.physicalInitialized) {
        return this.physical;
      }
      return this.ensurePhysicalReadyForRpc();
    }

    const handshakeTask = (async () => {
      const internalId = `__mira_pool_init_${Date.now()}_${this.nextServerMuxSeq++}__`;
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
      const respPromise = new Promise<JsonRpcResponse>((resolve, reject) => {
        handshakeTimer = setTimeout(() => {
          this.internalReqWaiters.delete(internalId);
          reject(
            new Error(
              `MCP re-initialize handshake timed out after ${this.handshakeTimeoutMs}ms`,
            ),
          );
        }, this.handshakeTimeoutMs);
        handshakeTimer.unref?.();
        this.internalReqWaiters.set(internalId, {
          resolve: (msg) => {
            if (handshakeTimer !== undefined) {
              clearTimeout(handshakeTimer);
              handshakeTimer = undefined;
            }
            resolve(msg);
          },
          reject: (err) => {
            if (handshakeTimer !== undefined) {
              clearTimeout(handshakeTimer);
              handshakeTimer = undefined;
            }
            reject(err);
          },
        });
      });
      // Suppress spurious unhandledRejection if hibernatePhysical() rejects while transport.send() is still pending.
      respPromise.catch(() => {});
      try {
        await transport.send({
          jsonrpc: "2.0",
          id: internalId,
          method: "initialize",
          params: this.savedInitializeParams ?? {
            protocolVersion: this.protocolVersion ?? "2024-11-05",
            capabilities: {},
            clientInfo: { name: "pi", version: "1.0.0" },
          },
        });
        const resp = await respPromise;
        if ("error" in resp) {
          throw new Error(resp.error.message || "MCP re-initialize failed");
        }
        if (this.disposed || this.physical !== transport) {
          throw new Error("MCP stdio process closed during re-initialize");
        }
        await transport.send({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        });
        if (this.disposed || this.physical !== transport) {
          throw new Error("MCP stdio process closed during re-initialize");
        }
        this.physicalInitialized = true;
      } catch (err) {
        if (handshakeTimer !== undefined) {
          clearTimeout(handshakeTimer);
          handshakeTimer = undefined;
        }
        this.internalReqWaiters.delete(internalId);
        if (this.physical === transport) {
          this.physical = null;
          this.physicalInitialized = false;
        }
        await transport.close().catch(() => {});
        throw err;
      }
    })().finally(() => {
      if (this.physicalHandshaking === handshakeTask) {
        this.physicalHandshaking = null;
      }
    });

    this.physicalHandshaking = handshakeTask;
    await handshakeTask;
    return transport;
  }

  async sendFromVirtual(
    client: PooledVirtualStdioTransport,
    message: JsonRpcMessage,
    options?: McpTransportSendOptions,
  ): Promise<void> {
    if (options?.signal?.aborted) {
      return;
    }

    // 1. Client reply to a server-initiated request (e.g. `roots/list` or `ping`)
    if (isJsonRpcResponse(message)) {
      const key = String(message.id);
      const serverCall = this.inFlightServerByMuxId.get(key);
      if (serverCall && this.physical) {
        this.inFlightServerByMuxId.delete(key);
        await this.physical.send({
          ...message,
          id: serverCall.originalServerId,
        });
      }
      return;
    }

    // 2. Client request (checked BEFORE notification because JsonRpcNotification lacks `id`)
    if (isJsonRpcRequest(message)) {
      const req: JsonRpcRequest = message;
      // Fast 0ms in-memory handshake & tool discovery for 2nd..Nth sessions (or after hibernation)
      if (req.method === "initialize") {
        if (this.savedInitializeParams === undefined && req.params !== undefined) {
          this.savedInitializeParams = req.params;
        }
        if (this.hasCachedInitialize) {
          const result = this.cachedInitializeResult;
          queueMicrotask(() => {
            client.deliver({
              jsonrpc: "2.0",
              id: req.id,
              result,
            });
          });
          return;
        }
      } else if (
        req.method === "tools/list" &&
        !hasNonEmptyCursor(req.params) &&
        this.hasCachedToolsList
      ) {
        const result = this.cachedToolsListResult;
        queueMicrotask(() => {
          client.deliver({
            jsonrpc: "2.0",
            id: req.id,
            result,
          });
        });
        return;
      }

      this.clearIdleTimer();
      const transport =
        req.method === "initialize"
          ? await this.ensurePhysicalStarted()
          : await this.ensurePhysicalReadyForRpc();

      const muxId = `${client.clientId}:${String(req.id)}`;
      this.inFlightByMuxId.set(muxId, {
        client,
        originalId: req.id,
        method: req.method,
        params: req.params,
      });
      const muxed: JsonRpcRequest = {
        ...req,
        id: muxId,
      };
      try {
        await transport.send(muxed);
      } catch (err) {
        this.inFlightByMuxId.delete(muxId);
        this.touchIdleTimer();
        throw err;
      }
      return;
    }

    // 3. Client notification
    if (isJsonRpcNotification(message)) {
      if (message.method === "notifications/initialized") {
        if (this.physical && !this.physicalInitialized) {
          this.physicalInitialized = true;
          await this.physical.send(message);
          this.touchIdleTimer();
        }
        return;
      }
      if (message.method === "notifications/cancelled") {
        if (!this.physical) return;
        const params =
          message.params && typeof message.params === "object"
            ? (message.params as Record<string, unknown>)
            : undefined;
        const reqId = params?.requestId;
        const muxReqId =
          typeof reqId === "string" || typeof reqId === "number"
            ? `${client.clientId}:${reqId}`
            : reqId;
        try {
          await this.physical.send({
            ...message,
            ...(params ? { params: { ...params, requestId: muxReqId } } : {}),
          });
        } finally {
          if (typeof muxReqId === "string" && this.inFlightByMuxId.delete(muxReqId)) {
            this.touchIdleTimer();
          }
        }
        return;
      }
      if (this.physical) {
        await this.physical.send(message);
      }
      return;
    }
  }

  private handlePhysicalMessage(
    source: StdioTransport,
    message: JsonRpcMessage,
  ): void {
    if (source !== this.physical) return;

    if (isJsonRpcResponse(message)) {
      const idStr = String(message.id);
      const internal = this.internalReqWaiters.get(idStr);
      if (internal) {
        this.internalReqWaiters.delete(idStr);
        internal.resolve(message);
        this.touchIdleTimer();
        return;
      }

      const pending = this.inFlightByMuxId.get(idStr);
      if (!pending) {
        return;
      }
      this.inFlightByMuxId.delete(idStr);

      if ("result" in message) {
        if (pending.method === "initialize") {
          this.cachedInitializeResult = message.result;
          this.hasCachedInitialize = true;
          if (pending.params !== undefined) {
            this.savedInitializeParams = pending.params;
          }
        } else if (
          pending.method === "tools/list" &&
          !hasNonEmptyCursor(pending.params)
        ) {
          this.cachedToolsListResult = message.result;
          this.hasCachedToolsList = true;
        }
      }

      this.touchIdleTimer();
      pending.client.deliver({
        ...message,
        id: pending.originalId,
      });
      return;
    }

    if (isJsonRpcRequest(message)) {
      const srvReq: JsonRpcRequest = message;
      // Route server-to-client requests (e.g. `roots/list`, `ping`) to an active virtual client
      const activeTarget =
        [...this.inFlightByMuxId.values()][0]?.client ??
        this.virtualClients.values().next().value;
      if (!activeTarget) return;
      const muxServerId = `__srv_${this.nextServerMuxSeq++}__`;
      this.inFlightServerByMuxId.set(muxServerId, {
        originalServerId: srvReq.id,
        clientId: activeTarget.clientId,
      });
      activeTarget.deliver({
        ...srvReq,
        id: muxServerId,
      });
      return;
    }

    if (isJsonRpcNotification(message)) {
      if (message.method === "notifications/tools/list_changed") {
        this.hasCachedToolsList = false;
        this.cachedToolsListResult = undefined;
      }
      for (const vc of this.virtualClients.values()) {
        vc.deliver(message);
      }
    }
  }

  private handlePhysicalError(source: StdioTransport, err: Error): void {
    if (source !== this.physical) return;
    const affectedClients = new Set<PooledVirtualStdioTransport>();
    for (const call of this.inFlightByMuxId.values()) {
      affectedClients.add(call.client);
    }
    if (affectedClients.size > 0) {
      for (const vc of affectedClients) {
        vc.deliverError(err);
      }
    } else if (!this.hasCachedInitialize) {
      for (const vc of this.virtualClients.values()) {
        vc.deliverError(err);
      }
    }
  }

  private handlePhysicalClose(source: StdioTransport): void {
    if (source !== this.physical) return;
    this.clearIdleTimer();
    this.physical = null;
    this.physicalInitialized = false;
    this.physicalHandshaking = null;

    for (const waiter of this.internalReqWaiters.values()) {
      waiter.reject(new Error("MCP stdio process exited during handshake"));
    }
    this.internalReqWaiters.clear();
    this.inFlightServerByMuxId.clear();

    const affectedClients = new Set<PooledVirtualStdioTransport>();
    for (const call of this.inFlightByMuxId.values()) {
      affectedClients.add(call.client);
    }
    this.inFlightByMuxId.clear();

    if (affectedClients.size > 0) {
      for (const vc of affectedClients) {
        vc.forceDisconnect();
      }
    } else if (!this.hasCachedInitialize) {
      for (const vc of this.virtualClients.values()) {
        vc.forceDisconnect();
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.hibernatePhysical();
    for (const vc of [...this.virtualClients.values()]) {
      vc.forceDisconnect();
    }
    this.virtualClients.clear();
  }
}

class PooledVirtualStdioTransport implements McpTransport {
  readonly clientId: number;
  private readonly bucket: SharedStdioPoolBucket;
  private readonly messageListeners = new Set<McpTransportMessageListener>();
  private readonly errorListeners = new Set<McpTransportErrorListener>();
  private readonly closeListeners = new Set<McpTransportCloseListener>();
  private closed = false;

  constructor(bucket: SharedStdioPoolBucket, clientId: number) {
    this.bucket = bucket;
    this.clientId = clientId;
  }

  async start(): Promise<void> {
    if (this.closed) {
      throw new Error("Transport is closed");
    }
  }

  async send(
    message: JsonRpcMessage,
    options?: McpTransportSendOptions,
  ): Promise<void> {
    if (this.closed) {
      throw new Error("Transport is closed");
    }
    await this.bucket.sendFromVirtual(this, message, options);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.bucket.detachVirtualClient(this.clientId);
    this.fireClose();
  }

  setProtocolVersion(version: string): void {
    this.bucket.setProtocolVersion(version);
  }

  onMessage(listener: McpTransportMessageListener): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onError(listener: McpTransportErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  onClose(listener: McpTransportCloseListener): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  deliver(message: JsonRpcMessage): void {
    if (this.closed) return;
    for (const listener of [...this.messageListeners]) {
      listener(message);
    }
  }

  deliverError(error: Error): void {
    if (this.closed) return;
    for (const listener of [...this.errorListeners]) {
      listener(error);
    }
  }

  forceDisconnect(): void {
    if (this.closed) return;
    this.closed = true;
    void this.bucket.detachVirtualClient(this.clientId);
    this.fireClose();
  }

  private fireClose(): void {
    for (const listener of [...this.closeListeners]) {
      listener();
    }
    this.messageListeners.clear();
    this.errorListeners.clear();
    this.closeListeners.clear();
  }
}

/**
 * Adapter-internal shared stdio MCP process pool (`adapters/runtime-pi` only).
 *
 * - Multiplexes sessions sharing the same `(command, args, cwd, env)` onto at
 *   most ONE physical `StdioTransport` child process.
 * - Caches initial `initialize` + `tools/list` results so 2nd..Nth sessions
 *   register direct MCP tools in 0ms without spawning processes or mutating
 *   tool schemas (preserving 100% Anthropic Prompt Cache prefix stability).
 * - Automatically hibernates idle physical stdio child processes after
 *   `idleTimeoutMs` (default 90s) of zero tool/resource RPCs, and transparently
 *   wakes + replays handshake on the next real MCP call.
 */
export class PiSharedStdioMcpPool {
  private readonly idleTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly buckets = new Map<string, SharedStdioPoolBucket>();

  constructor(options?: {
    readonly idleTimeoutMs?: number;
    readonly handshakeTimeoutMs?: number;
  }) {
    this.idleTimeoutMs =
      options?.idleTimeoutMs ?? DEFAULT_STDIO_MCP_IDLE_TIMEOUT_MS;
    this.handshakeTimeoutMs =
      options?.handshakeTimeoutMs ?? DEFAULT_STDIO_MCP_HANDSHAKE_TIMEOUT_MS;
  }

  readonly createTransport: TransportFactory = (
    entry: PiMcpEntryParam,
    cwd: string,
    authProvider: AuthProvider | undefined,
  ): McpTransport => {
    const config = entry.config;
    if ("url" in config) {
      const resolvedHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(config.headers ?? {})) {
        resolvedHeaders[k] = resolveSimpleConfigValue(v);
      }
      return new StreamableHttpTransport({
        url: config.url,
        ...(Object.keys(resolvedHeaders).length > 0
          ? { headers: resolvedHeaders }
          : {}),
        ...(authProvider ? { authProvider } : {}),
      });
    }

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(config.env ?? {})) {
      env[key] = resolveSimpleConfigValue(value);
    }
    const command = expandHome(config.command);
    const args = config.args?.map(expandHome);
    const resolvedCwd = path.resolve(cwd, expandHome(config.cwd ?? "."));
    const sortedEnvEntries = Object.entries(env).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    const key = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          command,
          args: args ?? [],
          cwd: resolvedCwd,
          env: sortedEnvEntries,
        }),
      )
      .digest("hex");

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new SharedStdioPoolBucket(
        {
          key,
          command,
          ...(args ? { args } : {}),
          cwd: resolvedCwd,
          ...(sortedEnvEntries.length > 0 ? { env } : {}),
        },
        this.idleTimeoutMs,
        this.handshakeTimeoutMs,
        (emptyBucket) => {
          if (this.buckets.get(key) === emptyBucket) {
            this.buckets.delete(key);
          }
        },
      );
      this.buckets.set(key, bucket);
    }
    return bucket.createVirtualTransport();
  };

  getBucketCount(): number {
    return this.buckets.size;
  }

  getActivePhysicalProcessCount(): number {
    let count = 0;
    for (const bucket of this.buckets.values()) {
      if (bucket.isPhysicalAlive) {
        count += 1;
      }
    }
    return count;
  }

  async dispose(): Promise<void> {
    await Promise.allSettled(
      [...this.buckets.values()].map((b) => b.dispose()),
    );
    this.buckets.clear();
  }
}
