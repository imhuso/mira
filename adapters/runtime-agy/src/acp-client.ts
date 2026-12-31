import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(err: JsonRpcErrorObject) {
    super(err.message);
    this.name = "AcpRpcError";
    this.code = err.code;
    this.data = err.data;
  }
}

export interface AcpClientOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultTimeoutMs?: number;
  readonly onStderr?: (line: string) => void;
}

export type AcpNotificationHandler = (method: string, params: unknown) => void;
export type AcpServerRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown> | unknown;

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

const MAX_STDOUT_BUFFER_CHARS = 32 * 1024 * 1024;
const MAX_STDERR_LINE_CHARS = 64 * 1024;

/**
 * Lightweight NDJSON JSON-RPC 2.0 client over stdio for communicating with an
 * official `agy acp` subprocess.
 */
export class AcpStdioClient {
  private readonly options: AcpClientOptions;
  private proc?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = "";
  private stderrBuffer = "";
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationHandlers = new Set<AcpNotificationHandler>();
  private readonly closeHandlers = new Set<(err?: Error) => void>();
  private serverRequestHandler?: AcpServerRequestHandler;
  private closed = false;

  constructor(options: AcpClientOptions) {
    this.options = options;
  }

  get isConnected(): boolean {
    return Boolean(this.proc && !this.closed && this.proc.exitCode === null);
  }

  get pid(): number | undefined {
    return this.proc && !this.closed && this.proc.exitCode === null
      ? this.proc.pid
      : undefined;
  }

  start(): void {
    if (this.proc && !this.closed) {
      return;
    }
    this.closed = false;
    this.buffer = "";
    this.stderrBuffer = "";
    const child = spawn(this.options.command, [...this.options.args], {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = child;

    child.stdin.on("error", (err) => {
      if (this.proc !== child) return;
      this.handleTransportClosed(err);
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.proc !== child) return;
      this.handleStdoutChunk(chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.proc !== child) return;
      this.handleStderrChunk(chunk);
    });
    child.stderr.on("end", () => {
      if (this.proc !== child) return;
      this.flushStderrBuffer();
    });

    child.on("error", (err) => {
      if (this.proc !== child) return;
      this.handleTransportClosed(err);
    });

    child.on("close", (code, signal) => {
      if (this.proc !== child) return;
      const reason =
        code === 0 || this.closed
          ? undefined
          : new Error(
              `ACP process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
            );
      this.handleTransportClosed(reason);
    });
  }

  onNotification(handler: AcpNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  onClose(handler: (err?: Error) => void): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  setServerRequestHandler(handler: AcpServerRequestHandler | undefined): void {
    this.serverRequestHandler = handler;
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.proc || this.closed || !this.proc.stdin.writable) {
      throw new Error(`ACP client is not connected (method: ${method})`);
    }
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.options.defaultTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer =
        effectiveTimeout && effectiveTimeout > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(
                new Error(`ACP request "${method}" timed out after ${effectiveTimeout}ms`),
              );
            }, effectiveTimeout)
          : undefined;
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        ...(timer ? { timer } : {}),
      });
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.proc || this.closed || !this.proc.stdin.writable) {
      return;
    }
    this.writeMessage({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const child = this.proc;
    this.proc = undefined;
    this.rejectAllPending(new Error("ACP client closed"));
    if (!child) {
      return;
    }
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    await this.terminateChild(child);
  }

  private terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 2_000);
      killTimer.unref?.();
      child.once("close", () => {
        clearTimeout(killTimer);
        resolve();
      });
      let sentSigterm = false;
      try {
        sentSigterm = child.kill("SIGTERM");
      } catch {
        sentSigterm = false;
      }
      if (!sentSigterm) {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.proc || this.closed || !this.proc.stdin.writable) {
      return;
    }
    try {
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (err) {
      this.handleTransportClosed(
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }

  private handleStdoutChunk(chunk: string): void {
    this.buffer += chunk;
    let start = 0;
    while (true) {
      const newlineIdx = this.buffer.indexOf("\n", start);
      if (newlineIdx === -1) {
        break;
      }
      const rawLine = this.buffer.slice(start, newlineIdx).trim();
      start = newlineIdx + 1;
      if (rawLine.length > 0) {
        this.handleLine(rawLine);
      }
    }
    if (start > 0) {
      this.buffer = start >= this.buffer.length ? "" : this.buffer.slice(start);
    }
    if (this.buffer.length > MAX_STDOUT_BUFFER_CHARS) {
      const overflowSize = this.buffer.length;
      this.buffer = "";
      const child = this.proc;
      if (child) {
        void this.terminateChild(child);
      }
      this.handleTransportClosed(
        new Error(`ACP stdout buffer exceeded limit (${overflowSize} chars)`),
      );
    }
  }

  private handleStderrChunk(chunk: string): void {
    if (!this.options.onStderr) return;
    this.stderrBuffer += chunk;
    let start = 0;
    while (true) {
      const newlineIdx = this.stderrBuffer.indexOf("\n", start);
      if (newlineIdx === -1) {
        break;
      }
      const trimmed = this.stderrBuffer.slice(start, newlineIdx).trim();
      start = newlineIdx + 1;
      if (trimmed) {
        this.options.onStderr(trimmed);
      }
    }
    if (start > 0) {
      this.stderrBuffer =
        start >= this.stderrBuffer.length ? "" : this.stderrBuffer.slice(start);
    }
    if (this.stderrBuffer.length > MAX_STDERR_LINE_CHARS) {
      const trimmed = this.stderrBuffer.trim();
      this.stderrBuffer = "";
      if (trimmed) {
        this.options.onStderr(trimmed);
      }
    }
  }

  private flushStderrBuffer(): void {
    if (!this.options.onStderr || !this.stderrBuffer) {
      this.stderrBuffer = "";
      return;
    }
    const trimmed = this.stderrBuffer.trim();
    this.stderrBuffer = "";
    if (trimmed) {
      this.options.onStderr(trimmed);
    }
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line);
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return;
      }
      parsed = value as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId =
      typeof parsed.id === "number" || typeof parsed.id === "string";
    const hasMethod = typeof parsed.method === "string";

    // Server -> Client RPC response
    if (hasId && !hasMethod) {
      const idNum = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
      const waiter = this.pending.get(idNum);
      if (!waiter) {
        return;
      }
      this.pending.delete(idNum);
      if (waiter.timer) {
        clearTimeout(waiter.timer);
      }
      if (parsed.error && typeof parsed.error === "object") {
        const errObj = parsed.error as Partial<JsonRpcErrorObject>;
        waiter.reject(
          new AcpRpcError({
            code: typeof errObj.code === "number" ? errObj.code : -32000,
            message:
              typeof errObj.message === "string"
                ? errObj.message
                : "ACP RPC error",
            ...(errObj.data !== undefined ? { data: errObj.data } : {}),
          }),
        );
      } else {
        waiter.resolve(parsed.result);
      }
      return;
    }

    // Server -> Client RPC request (e.g. session/request_permission)
    if (hasId && hasMethod) {
      const reqId = parsed.id;
      const method = parsed.method as string;
      const params = parsed.params;
      void this.dispatchServerRequest(reqId, method, params);
      return;
    }

    // Server -> Client notification (e.g. session/update)
    if (hasMethod) {
      const method = parsed.method as string;
      const params = parsed.params;
      for (const handler of this.notificationHandlers) {
        try {
          handler(method, params);
        } catch {
          // Isolate notification listener failures.
        }
      }
    }
  }

  private async dispatchServerRequest(
    id: unknown,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (!this.serverRequestHandler) {
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unhandled client method: ${method}` },
      });
      return;
    }
    try {
      const result = await this.serverRequestHandler(method, params);
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        result: result ?? {},
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message },
      });
    }
  }

  private handleTransportClosed(err?: Error): void {
    const wasClosed = this.closed;
    this.closed = true;
    this.proc = undefined;
    this.buffer = "";
    this.stderrBuffer = "";
    this.rejectAllPending(err ?? new Error("ACP connection closed"));
    if (!wasClosed) {
      for (const handler of this.closeHandlers) {
        try {
          handler(err);
        } catch {
          // ignore
        }
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      if (waiter.timer) {
        clearTimeout(waiter.timer);
      }
      waiter.reject(err);
    }
  }
}
