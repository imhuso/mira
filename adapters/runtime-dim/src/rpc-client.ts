import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";

export const DIM_PROTOCOL_VERSION = 4;
export const DIM_MIN_PROTOCOL_VERSION = 3;

export const DIM_REQUIRED_FEATURES: readonly string[] = [
  "session.create",
  "session.submit",
  "session.stop",
  "session.history",
  "session.model.update",
  "session.permission.get",
  "session.permission.update",
];

export interface DimRpcErrorPayload {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export class DimRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(payload: DimRpcErrorPayload) {
    super(payload.message);
    this.name = "DimRpcError";
    this.code = payload.code;
    this.data = payload.data;
  }
}

export interface DimHelloResult {
  readonly protocolVersion: number;
  readonly serverVersion?: string;
  readonly features?: readonly string[];
}

export interface DimRpcNotification {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface DimServerLaunchConfig {
  readonly command: string;
  readonly prefixArgs?: readonly string[];
  readonly homeDir: string;
  readonly socketPath: string;
  readonly modelConfigPath?: string;
  readonly env?: Readonly<Record<string, string>>;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class DimAppServerClient {
  private child?: ChildProcess;
  private socket?: net.Socket;
  private readBuf = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationListeners = new Set<
    (notice: DimRpcNotification) => void
  >();
  private readonly reconnectListeners = new Set<() => Promise<void> | void>();
  private readonly disconnectListeners = new Set<() => void>();
  private readonly disconnectFailedListeners = new Set<(reason: string) => void>();
  private connectPromise?: Promise<DimHelloResult>;
  private helloResult?: DimHelloResult;
  private featureSet = new Set<string>();
  private launchConfig?: DimServerLaunchConfig;
  private intentionallyClosed = false;
  private reconnecting = false;

  get isConnected(): boolean {
    return this.socket !== undefined && !this.socket.destroyed && this.helloResult !== undefined;
  }

  get hello(): DimHelloResult | undefined {
    return this.helloResult;
  }

  get features(): ReadonlySet<string> {
    return this.featureSet;
  }

  onNotification(listener: (notice: DimRpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onReconnected(listener: () => Promise<void> | void): () => void {
    this.reconnectListeners.add(listener);
    return () => {
      this.reconnectListeners.delete(listener);
    };
  }

  onDisconnectFailed(listener: (reason: string) => void): () => void {
    this.disconnectFailedListeners.add(listener);
    return () => {
      this.disconnectFailedListeners.delete(listener);
    };
  }

  onDisconnected(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  async connect(config: DimServerLaunchConfig): Promise<DimHelloResult> {
    this.launchConfig = config;
    this.intentionallyClosed = false;
    if (this.isConnected && this.helloResult) {
      return this.helloResult;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.doConnect(config).finally(() => {
      this.connectPromise = undefined;
    });
    return this.connectPromise;
  }

  private async doConnect(config: DimServerLaunchConfig): Promise<DimHelloResult> {
    fs.mkdirSync(path.dirname(config.socketPath), {
      recursive: true,
      mode: 0o700,
    });
    fs.mkdirSync(config.homeDir, { recursive: true, mode: 0o700 });

    // Try connecting to an already-running socket first; otherwise spawn app-server.
    let sock = await this.tryOpenSocket(config.socketPath);
    try {
      if (!sock) {
        await this.spawnServer(config);
        sock = await this.openSocketWithRetry(config.socketPath, 8000);
      }

      this.attachSocket(sock);

      const hello = (await this.request(
        "hello",
        {
          protocolVersion: DIM_PROTOCOL_VERSION,
          clientKind: "other",
          clientName: "mira",
        },
        10_000,
      )) as DimHelloResult;

      if (
        typeof hello?.protocolVersion !== "number" ||
        hello.protocolVersion < DIM_MIN_PROTOCOL_VERSION
      ) {
        throw new Error(
          `Dim App Server protocol v${String(hello?.protocolVersion)} is below minimum supported v${DIM_MIN_PROTOCOL_VERSION}`,
        );
      }

      const features = new Set<string>(
        Array.isArray(hello.features)
          ? hello.features.filter((f): f is string => typeof f === "string")
          : [],
      );
      const missing = DIM_REQUIRED_FEATURES.filter((f) => !features.has(f));
      if (missing.length > 0) {
        throw new Error(
          `Dim App Server is missing required features: ${missing.join(", ")}`,
        );
      }

      this.helloResult = hello;
      this.featureSet = features;
      return hello;
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    }
  }

  private async spawnServer(config: DimServerLaunchConfig): Promise<void> {
    // Clean stale socket file if present
    try {
      if (fs.existsSync(config.socketPath)) {
        fs.rmSync(config.socketPath, { force: true });
      }
    } catch {
      // Ignore
    }

    const args: string[] = [
      ...(config.prefixArgs ?? []),
      "app-server",
      ...(config.modelConfigPath
        ? ["--model-config", config.modelConfigPath]
        : ["--mock-model"]),
      "--home",
      config.homeDir,
      "--unix",
      config.socketPath,
      "--no-ws",
    ];

    const child = spawn(config.command, args, {
      env: {
        ...process.env,
        ...(config.env ?? {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2000);
    });

    await new Promise<void>((resolve, reject) => {
      let stdoutBuf = "";
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        child.stdout?.off("data", onStdout);
        // Keep draining stdout after readiness so the OS pipe buffer never fills and deadlocks the daemon.
        child.stdout?.resume();
        stdoutBuf = "";
      };
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          if (this.child === child) {
            this.child = undefined;
          }
          reject(
            new Error(
              `Timed out waiting for Dim App Server to start${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
            ),
          );
        }
      }, 15_000);

      const onStdout = (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        if (!settled && stdoutBuf.includes("\n")) {
          settled = true;
          cleanup();
          resolve();
        }
      };

      child.stdout?.on("data", onStdout);

      child.once("error", (err) => {
        if (this.child === child) {
          this.child = undefined;
        }
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      });

      child.once("exit", (code, signal) => {
        if (this.child === child) {
          this.child = undefined;
        }
        if (!settled) {
          settled = true;
          cleanup();
          reject(
            new Error(
              `Dim App Server exited early (code=${String(code)}, signal=${String(signal)})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
            ),
          );
        }
      });
    });
  }

  private tryOpenSocket(socketPath: string): Promise<net.Socket | null> {
    if (!fs.existsSync(socketPath)) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const sock = net.createConnection(socketPath);
      const timer = setTimeout(() => {
        sock.destroy();
        resolve(null);
      }, 1000);
      sock.once("connect", () => {
        clearTimeout(timer);
        resolve(sock);
      });
      sock.once("error", () => {
        clearTimeout(timer);
        sock.destroy();
        resolve(null);
      });
    });
  }

  private async openSocketWithRetry(
    socketPath: string,
    timeoutMs: number,
  ): Promise<net.Socket> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const sock = await this.tryOpenSocket(socketPath);
      if (sock) {
        return sock;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out connecting to Dim socket at ${socketPath}`);
  }

  private attachSocket(sock: net.Socket): void {
    this.socket = sock;
    this.readBuf = "";
    const decoder = new StringDecoder("utf8");

    sock.on("data", (chunk: Buffer) => {
      this.readBuf += decoder.write(chunk);
      let start = 0;
      while (true) {
        const nl = this.readBuf.indexOf("\n", start);
        if (nl < 0) {
          break;
        }
        const line = this.readBuf.slice(start, nl).trim();
        start = nl + 1;
        if (!line) {
          continue;
        }
        this.handleLine(line);
      }
      if (start > 0) {
        this.readBuf =
          start >= this.readBuf.length ? "" : this.readBuf.slice(start);
      }
      if (this.readBuf.length > 32 * 1024 * 1024) {
        const overflowSize = this.readBuf.length;
        this.readBuf = "";
        sock.destroy(
          new Error(`Dim RPC read buffer exceeded limit (${overflowSize} chars)`),
        );
      }
    });

    const handleDisconnect = () => {
      if (this.socket !== sock) {
        return;
      }
      this.socket = undefined;
      this.helloResult = undefined;
      this.rejectAllPending(new Error("Dim App Server connection closed"));
      for (const listener of this.disconnectListeners) {
        try {
          listener();
        } catch {
          // Ignore listener errors
        }
      }
      if (!this.intentionallyClosed && this.launchConfig) {
        void this.scheduleReconnect();
      }
    };

    sock.on("close", handleDisconnect);
    sock.on("error", () => {
      // Handled by close
    });
  }

  private async scheduleReconnect(): Promise<void> {
    if (this.reconnecting || this.intentionallyClosed || !this.launchConfig) {
      return;
    }
    this.reconnecting = true;
    try {
      const delays = [150, 400, 1000, 2000];
      for (const delay of delays) {
        if (this.intentionallyClosed || !this.launchConfig) {
          return;
        }
        await new Promise((r) => setTimeout(r, delay));
        if (this.intentionallyClosed || !this.launchConfig) {
          return;
        }
        try {
          await this.connect(this.launchConfig);
          for (const listener of this.reconnectListeners) {
            await Promise.resolve(listener()).catch(() => {});
          }
          return;
        } catch {
          // Retry next backoff
        }
      }
      if (!this.intentionallyClosed) {
        const reason = "Dim App Server disconnected and failed to reconnect";
        for (const listener of this.disconnectFailedListeners) {
          try {
            listener(reason);
          } catch {
            // ignore
          }
        }
      }
    } finally {
      this.reconnecting = false;
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const req = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(req.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Partial<DimRpcErrorPayload>;
        req.reject(
          new DimRpcError({
            code: typeof errObj.code === "number" ? errObj.code : -32000,
            message:
              typeof errObj.message === "string"
                ? errObj.message
                : "Dim RPC error",
            data: errObj.data,
          }),
        );
      } else {
        req.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method === "string") {
      const notice: DimRpcNotification = {
        method: msg.method,
        params:
          msg.params && typeof msg.params === "object"
            ? (msg.params as Record<string, unknown>)
            : undefined,
      };
      for (const listener of this.notificationListeners) {
        try {
          listener(notice);
        } catch {
          // Isolate notification listener failures
        }
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<unknown> {
    if (!this.socket || this.socket.destroyed) {
      if (this.launchConfig && !this.intentionallyClosed) {
        await this.connect(this.launchConfig);
      }
    }
    const sock = this.socket;
    if (!sock || sock.destroyed) {
      throw new Error("Dim App Server is not connected");
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Dim RPC request "${method}" timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      sock.write(`${payload}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  /**
   * Simulates or forces a socket drop without stopping the daemon (useful for
   * testing auto-reconnect & re-attach behavior).
   */
  forceDisconnectSocket(): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }

  async close(): Promise<void> {
    this.intentionallyClosed = true;
    const sock = this.socket;
    this.socket = undefined;
    this.helloResult = undefined;
    this.rejectAllPending(new Error("Dim App Server client closed"));

    if (sock && !sock.destroyed) {
      try {
        sock.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method: "daemon.shutdown", params: { force: true } })}\n`,
        );
      } catch {
        // Ignore write error on close
      }
      sock.destroy();
    }

    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      let sentSigterm = false;
      try {
        sentSigterm = child.kill("SIGTERM");
      } catch {
        sentSigterm = false;
      }
      if (sentSigterm) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore
            }
            resolve();
          }, 2500);
          timer.unref?.();
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }

    if (this.launchConfig?.socketPath) {
      try {
        fs.rmSync(this.launchConfig.socketPath, { force: true });
      } catch {
        // Ignore
      }
    }
  }
}
