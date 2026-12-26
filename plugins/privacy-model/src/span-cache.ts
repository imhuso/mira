import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ModelSpan } from "./classifier.ts";

const MAX_ENTRIES = 20_000;
const SAVE_MS = 30_000;
/** Raise when reading a text with the same model files can give other spans. */
const VERSION = 1;

/**
 * What the model found, by hash of the text, kept across restarts: conversations are sent whole
 * every turn, and reading all of them again after an update takes minutes. Holds positions and
 * labels only, never text.
 */
export class SpanCache {
  private entries: Map<string, readonly ModelSpan[]> | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly file: string,
    /** Identifies the model files; another model's results are never reused. */
    private readonly model: string,
  ) {}

  key(text: string): string {
    return createHash("sha256").update(`${VERSION}\0${this.model}\0`).update(text).digest("base64");
  }

  get(key: string): readonly ModelSpan[] | undefined {
    const entries = this.load();
    const spans = entries.get(key);
    if (spans) {
      // Most recently used last, so the oldest is dropped first.
      entries.delete(key);
      entries.set(key, spans);
    }
    return spans;
  }

  set(key: string, spans: readonly ModelSpan[]): void {
    const entries = this.load();
    if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    entries.set(key, spans);
    this.timer ??= setTimeout(() => this.save(), SAVE_MS).unref();
  }

  /** Writes what is not saved yet. */
  save(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const temp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temp, JSON.stringify([...this.load()]), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch (err) {
      console.warn("[privacy-model] Could not save results:", (err as Error).message);
    }
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.entries = new Map();
    fs.rmSync(this.file, { force: true });
  }

  private load(): Map<string, readonly ModelSpan[]> {
    if (!this.entries) {
      try {
        this.entries = new Map(JSON.parse(fs.readFileSync(this.file, "utf8")));
      } catch {
        // Missing or damaged: the model reads the texts again.
        this.entries = new Map();
      }
    }
    return this.entries;
  }
}
