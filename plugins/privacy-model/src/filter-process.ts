import { type ChildProcess, spawn } from "node:child_process";
import type { ModelSpan } from "./classifier.ts";

/** The model takes over 1 GB; it is let go after this long without a request. */
const IDLE_MS = 10 * 60_000;
/** Loading reads 1.6 GB from disk and builds the GPU kernels. */
const LOAD_TIMEOUT_MS = 3 * 60_000;
const REPLY_TIMEOUT_MS = 60_000;
/** Longest piece read at once, and how much of it the next piece reads again, in characters. */
const PIECE = 4_000;
const OVERLAP = 400;

interface Pending {
  readonly text: Buffer;
  readonly resolve: (spans: readonly ModelSpan[]) => void;
  readonly reject: (err: Error) => void;
  aborted: boolean;
  cleanup?: () => void;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted.");
  err.name = "AbortError";
  return err;
}

interface Running {
  readonly child: ChildProcess;
  received: Buffer;
  loaded: boolean;
}

/**
 * Runs the Privacy Filter program. It answers strictly in order, one binary reply per request:
 * `u32 count, count × (u32 length, UTF-8 bytes)` in, and out `u32 0`, then per text `u32 count`
 * and `i32 start, i32 end` (byte offsets), `f32 score, u8 length, label`; or `u32 1, u32 length`
 * and an error. Little-endian throughout.
 */
export class FilterProcess {
  private running: Running | undefined;
  private queue: Pending[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly program: string,
    private readonly modelFile: string,
  ) {}

  async find(text: string, signal?: AbortSignal): Promise<readonly ModelSpan[]> {
    const spans: ModelSpan[] = [];
    for (const { start, end } of pieces(text)) {
      signal?.throwIfAborted();
      for (const span of await this.ask(text.slice(start, end), signal)) {
        spans.push({ ...span, start: span.start + start, end: span.end + start });
      }
    }
    return mergeOverlaps(spans);
  }

  stop(reason = "model stopped"): void {
    clearTimeout(this.timer);
    this.running?.child.kill();
    this.running = undefined;
    const { queue } = this;
    this.queue = [];
    for (const pending of queue) {
      pending.cleanup?.();
      if (!pending.aborted) pending.reject(new Error(reason));
    }
  }

  private ask(piece: string, signal?: AbortSignal): Promise<readonly ModelSpan[]> {
    if (signal?.aborted) {
      return Promise.reject(abortError(signal));
    }
    const running = (this.running ??= this.start());
    const text = Buffer.from(piece, "utf8");
    const header = Buffer.alloc(8);
    header.writeUInt32LE(1, 0);
    header.writeUInt32LE(text.length, 4);
    return new Promise((resolve, reject) => {
      const pending: Pending = { text, resolve, reject, aborted: false };
      if (signal) {
        const onAbort = () => {
          if (pending.aborted) return;
          pending.aborted = true;
          pending.cleanup = undefined;
          reject(abortError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.queue.push(pending);
      if (this.queue.length === 1) this.arm(running);
      try {
        running.child.stdin!.write(Buffer.concat([header, text]));
      } catch (err) {
        this.stop(err instanceof Error ? err.message : String(err));
      }
    });
  }

  /** Restarts the one timer: a deadline while a reply is due, else the idle stop. */
  private arm(running: Running): void {
    clearTimeout(this.timer);
    if (this.queue.length === 0) {
      this.timer = setTimeout(() => this.stop(), IDLE_MS);
      this.timer.unref();
      return;
    }
    const limit = running.loaded ? REPLY_TIMEOUT_MS : LOAD_TIMEOUT_MS;
    this.timer = setTimeout(() => this.stop("model did not answer in time"), limit);
    this.timer.unref();
  }

  private start(): Running {
    const child = spawn(this.program, [this.modelFile], {
      stdio: ["pipe", "pipe", "ignore"],
      // Otherwise Metal keeps waking an idle process.
      env: { ...process.env, GGML_METAL_NO_RESIDENCY: "1" },
    });
    const running: Running = { child, received: Buffer.alloc(0), loaded: false };
    const lost = () => {
      if (this.running === running) this.stop("model process ended");
    };
    child.on("error", lost);
    child.on("exit", lost);
    child.stdin!.on("error", lost);
    child.stdout!.on("data", (chunk: Buffer) => {
      if (this.running !== running) return;
      running.received = Buffer.concat([running.received, chunk]);
      this.read(running);
    });
    return running;
  }

  private read(running: Running): void {
    if (!running.loaded) {
      const newline = running.received.indexOf(10);
      if (newline < 0) return;
      let hello: { error?: string };
      try {
        hello = JSON.parse(running.received.toString("utf8", 0, newline)) as { error?: string };
      } catch {
        this.stop("model returned invalid handshake");
        return;
      }
      if (hello?.error) {
        this.stop(hello.error);
        return;
      }
      running.received = running.received.subarray(newline + 1);
      running.loaded = true;
      this.arm(running);
    }
    while (this.queue.length > 0) {
      const reply = parseReply(running.received, this.queue[0]!.text);
      if (!reply) return;
      running.received = running.received.subarray(reply.size);
      const pending = this.queue.shift()!;
      pending.cleanup?.();
      this.arm(running);
      if (pending.aborted) continue;
      if (reply.error !== undefined) pending.reject(new Error(reply.error));
      else pending.resolve(reply.spans);
    }
  }
}

interface Reply {
  readonly size: number;
  readonly spans: readonly ModelSpan[];
  readonly error?: string;
}

/** The first reply in `data`, or `undefined` while it is incomplete. */
export function parseReply(data: Buffer, text: Buffer): Reply | undefined {
  if (data.length < 8) return undefined;
  const status = data.readUInt32LE(0);
  const count = data.readUInt32LE(4);
  let at = 8;
  if (status !== 0) {
    if (data.length < at + count) return undefined;
    return { size: at + count, spans: [], error: data.toString("utf8", at, at + count) };
  }
  const chars = (offset: number) => text.toString("utf8", 0, offset).length;
  const spans: ModelSpan[] = [];
  for (let i = 0; i < count; i++) {
    if (data.length < at + 13) return undefined;
    const labelEnd = at + 13 + data.readUInt8(at + 12);
    if (data.length < labelEnd) return undefined;
    spans.push({
      start: chars(data.readInt32LE(at)),
      end: chars(data.readInt32LE(at + 4)),
      score: data.readFloatLE(at + 8),
      label: data.toString("utf8", at + 13, labelEnd),
    });
    at = labelEnd;
  }
  return { size: at, spans };
}

/** Cuts a long text into overlapping pieces, after a line end where there is one. */
export function pieces(text: string): { readonly start: number; readonly end: number }[] {
  const out: { start: number; end: number }[] = [];
  // Never between the two halves of a surrogate pair.
  const whole = (at: number) => (/[\uDC00-\uDFFF]/.test(text[at] ?? "") ? at - 1 : at);
  for (let start = 0; start < text.length; ) {
    if (text.length - start <= PIECE) {
      out.push({ start, end: text.length });
      break;
    }
    const newline = text.lastIndexOf("\n", start + PIECE - 1);
    const end = newline > start + PIECE / 2 ? newline + 1 : whole(start + PIECE);
    out.push({ start, end });
    start = whole(end - OVERLAP);
  }
  return out;
}

/** Joins what two overlapping pieces both found. */
export function mergeOverlaps(spans: readonly ModelSpan[]): readonly ModelSpan[] {
  const merged: ModelSpan[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const i = merged.findLastIndex((m) => m.label === span.label);
    const last = merged[i];
    if (last && span.start < last.end) {
      merged[i] = {
        ...last,
        end: Math.max(last.end, span.end),
        score: Math.max(last.score, span.score),
      };
    } else {
      merged.push(span);
    }
  }
  return merged;
}
