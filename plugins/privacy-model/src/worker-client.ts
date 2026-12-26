import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ModelSpan } from "./classifier.ts";
import { mergeOverlaps, pieces } from "./filter-process.ts";

/** Handled at the top of `main` in `apps/cli/src/index.ts`. */
const PRIVACY_MODEL_WORKER_COMMAND = "__privacy-model-worker";
/** The model takes about 150 MB; it is let go after this long without a request. */
const IDLE_MS = 10 * 60_000;
/** First reply includes ONNX runtime & model load. */
const LOAD_TIMEOUT_MS = 3 * 60_000;
const REPLY_TIMEOUT_MS = 60_000;

interface QueuedPiece {
  readonly text: string;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (spans: readonly ModelSpan[]) => void;
  readonly reject: (err: Error) => void;
  onAbort?: () => void;
}

interface InflightPiece {
  readonly id: number;
  readonly item: QueuedPiece;
  aborted: boolean;
}

export interface ModelWorkerOptions {
  readonly idleMs?: number;
  readonly loadTimeoutMs?: number;
  readonly replyTimeoutMs?: number;
  readonly spawnWorker?: (dir: string) => ChildProcess;
}

function workerArgs(dir: string): string[] {
  // The compiled app has no source files on disk and re-enters itself through a subcommand.
  return import.meta.url.includes("/$bunfs/")
    ? [PRIVACY_MODEL_WORKER_COMMAND, dir]
    : [fileURLToPath(new URL("./worker-entry.ts", import.meta.url)), dir];
}

/**
 * Starts the model process on first use and restarts it after a crash, timeout, or idle stop.
 *
 * Keeps a client-side queue and sends only one piece at a time to the single-threaded worker:
 * aborted callers are dropped before reaching stdin, and long texts are split into overlapping
 * pieces so concurrent sessions interleave instead of blocking behind one large payload.
 */
export class ModelWorker {
  private child: ChildProcess | undefined;
  private loaded = false;
  private inflight: InflightPiece | undefined;
  private queue: QueuedPiece[] = [];
  private lastId = 0;
  private timer: NodeJS.Timeout | undefined;
  private readonly idleMs: number;
  private readonly loadTimeoutMs: number;
  private readonly replyTimeoutMs: number;
  private readonly spawnWorker: (dir: string) => ChildProcess;

  constructor(
    private readonly dir: string,
    options?: ModelWorkerOptions,
  ) {
    this.idleMs = options?.idleMs ?? IDLE_MS;
    this.loadTimeoutMs = options?.loadTimeoutMs ?? LOAD_TIMEOUT_MS;
    this.replyTimeoutMs = options?.replyTimeoutMs ?? REPLY_TIMEOUT_MS;
    this.spawnWorker =
      options?.spawnWorker ??
      ((dirPath) =>
        spawn(process.execPath, workerArgs(dirPath), {
          stdio: ["pipe", "pipe", "ignore"],
        }));
  }

  async find(text: string, signal?: AbortSignal): Promise<readonly ModelSpan[]> {
    signal?.throwIfAborted();
    const parts = pieces(text);
    if (parts.length <= 1) {
      return this.enqueuePiece(text, signal);
    }
    const spans: ModelSpan[] = [];
    for (const { start, end } of parts) {
      signal?.throwIfAborted();
      const pieceSpans = await this.enqueuePiece(text.slice(start, end), signal);
      for (const span of pieceSpans) {
        spans.push({ ...span, start: span.start + start, end: span.end + start });
      }
    }
    return mergeOverlaps(spans);
  }

  stop(reason = "model stopped"): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { child, inflight } = this;
    this.child = undefined;
    this.loaded = false;
    this.inflight = undefined;
    const queued = this.queue;
    this.queue = [];
    child?.kill();
    const err = new Error(reason);
    if (inflight && !inflight.aborted) {
      this.cleanupAbort(inflight.item);
      inflight.item.reject(err);
    }
    for (const item of queued) {
      this.cleanupAbort(item);
      item.reject(err);
    }
  }

  /**
   * Fails only the currently in-flight piece (fail-closed), tears down the unhealthy worker,
   * and resumes draining any remaining queued items on a fresh worker process.
   */
  private failInflight(reason: string): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { child, inflight } = this;
    this.child = undefined;
    this.loaded = false;
    this.inflight = undefined;
    child?.kill();
    if (inflight && !inflight.aborted) {
      this.cleanupAbort(inflight.item);
      inflight.item.reject(new Error(reason));
    }
    this.pump();
  }

  private enqueuePiece(text: string, signal?: AbortSignal): Promise<readonly ModelSpan[]> {
    signal?.throwIfAborted();
    return new Promise<readonly ModelSpan[]>((resolve, reject) => {
      const item: QueuedPiece = { text, signal, resolve, reject };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(item);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            this.cleanupAbort(item);
            reject(new Error("aborted"));
            this.arm();
            return;
          }
          if (this.inflight?.item === item && !this.inflight.aborted) {
            this.inflight.aborted = true;
            this.cleanupAbort(item);
            reject(new Error("aborted"));
          }
        };
        item.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.queue.push(item);
      this.pump();
    });
  }

  private cleanupAbort(item: QueuedPiece): void {
    if (item.signal && item.onAbort) {
      item.signal.removeEventListener("abort", item.onAbort);
      item.onAbort = undefined;
    }
  }

  private pump(): void {
    while (!this.inflight) {
      const next = this.queue.shift();
      if (!next) {
        this.arm();
        return;
      }
      if (next.signal?.aborted) {
        this.cleanupAbort(next);
        next.reject(new Error("aborted"));
        continue;
      }
      let child: ChildProcess;
      try {
        child = this.child ??= this.start();
      } catch (err) {
        this.child = undefined;
        this.loaded = false;
        this.cleanupAbort(next);
        next.reject(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      const id = ++this.lastId;
      this.inflight = { id, item: next, aborted: false };
      this.arm();
      try {
        child.stdin!.write(`${JSON.stringify({ id, text: next.text })}\n`);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.failInflight(reason || "model process write failed");
        return;
      }
      return;
    }
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.child) return;
    if (!this.inflight && this.queue.length === 0) {
      this.timer = setTimeout(() => this.stop(), this.idleMs);
      this.timer.unref?.();
      return;
    }
    if (this.inflight) {
      const limit = this.loaded ? this.replyTimeoutMs : this.loadTimeoutMs;
      this.timer = setTimeout(() => this.failInflight("model did not answer in time"), limit);
      this.timer.unref?.();
    }
  }

  private start(): ChildProcess {
    const child = this.spawnWorker(this.dir);
    this.loaded = false;
    const lost = () => {
      if (this.child !== child) return;
      if (this.inflight) {
        this.failInflight("model process ended");
      } else {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.child = undefined;
        this.loaded = false;
        this.pump();
      }
    };
    child.on("error", lost);
    child.on("exit", lost);
    child.stdin!.on("error", lost);
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (this.child !== child) return;
      let reply: {
        readonly id: number;
        readonly spans?: readonly ModelSpan[];
        readonly error?: string;
      };
      try {
        reply = JSON.parse(line) as typeof reply;
      } catch {
        this.failInflight("model returned invalid reply");
        return;
      }
      this.loaded = true;
      const inflight = this.inflight;
      if (inflight && inflight.id === reply.id) {
        this.inflight = undefined;
        if (!inflight.aborted) {
          this.cleanupAbort(inflight.item);
          if (reply.spans) inflight.item.resolve(reply.spans);
          else inflight.item.reject(new Error(reply.error ?? "model error"));
        }
      }
      this.pump();
    });
    return child;
  }
}
