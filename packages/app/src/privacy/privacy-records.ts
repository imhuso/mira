import * as fs from "node:fs";
import * as path from "node:path";

const KEEP_DAYS = 30;
const KEEP_BYTES = 50 * 1024 * 1024;
const KEEP_CONTEXTS = 200;
const PRUNE_EVERY_MS = 3_600_000;
const DAY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
/** Vendor prefixes that say which key it is without giving any of it away. */
const KEY_PREFIX_RE = /^(?:sk-(?:proj-|ant-|or-)?|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA|AIza)/;

/** One distinct value of a request, described without the value. */
export interface PrivacyRecordValue {
  /** The stand-in the vendor received, e.g. `{{EMAIL_ab12cd34}}`. */
  readonly ref: string;
  readonly kind: string;
  readonly action: "mask" | "warn" | "block";
  /** A key's vendor prefix or the first character; empty for short values. */
  readonly head: string;
  readonly length: number;
  /** Places in the request. */
  readonly count: number;
}

export interface PrivacyRecord {
  /** Unique; later records are larger. */
  readonly id: number;
  readonly time: string;
  readonly provider: string;
  readonly model: string;
  readonly project: string;
  readonly sessionId?: string;
  /** Error code when the request was held back and nothing was sent. */
  readonly held?: string;
  readonly values: readonly PrivacyRecordValue[];
}

export interface PrivacyRecordQuery {
  readonly before?: number;
  readonly limit: number;
  readonly kind?: string;
  readonly provider?: string;
  readonly held?: boolean;
}

export function valueHint(value: string): string {
  if (value.length < 8) return "";
  const prefix = KEY_PREFIX_RE.exec(value)?.[0];
  if (prefix && value.length >= prefix.length + 8) return prefix;
  return String.fromCodePoint(value.codePointAt(0)!);
}

function localDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * What masking did, request by request: one JSON line each in a file per day. Values are never
 * written. The masked text around them is kept in memory only, for the latest records.
 */
export class PrivacyRecordStore {
  private lastId = 0;
  private prunedAt = 0;
  private readonly contexts = new Map<number, ReadonlyMap<string, string>>();

  constructor(
    private readonly dir: string,
    private readonly now: () => Date,
  ) {}

  /** Never throws: keeping the record must not break a request. */
  add(record: Omit<PrivacyRecord, "id" | "time">, contexts: ReadonlyMap<string, string>): void {
    const now = this.now();
    const id = Math.max(now.getTime() * 1000, this.lastId + 1);
    this.lastId = id;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (Math.abs(now.getTime() - this.prunedAt) > PRUNE_EVERY_MS) this.prune(now);
      const line = JSON.stringify({ id, time: now.toISOString(), ...record });
      fs.appendFileSync(path.join(this.dir, `${localDay(now)}.jsonl`), `${line}\n`, { mode: 0o600 });
    } catch (err) {
      console.warn("[privacy] Failed to save a masking record:", (err as Error).message);
      return;
    }
    if (contexts.size === 0) return;
    this.contexts.set(id, contexts);
    if (this.contexts.size > KEEP_CONTEXTS) {
      this.contexts.delete(this.contexts.keys().next().value!);
    }
  }

  /** Newest first. */
  list(query: PrivacyRecordQuery): { readonly records: readonly PrivacyRecord[]; readonly more: boolean } {
    const records: PrivacyRecord[] = [];
    for (const file of this.files().reverse()) {
      const lines = fs.readFileSync(path.join(this.dir, file), "utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue;
        let record: PrivacyRecord;
        try {
          record = JSON.parse(lines[i]!) as PrivacyRecord;
        } catch {
          continue; // A line cut short by a crash.
        }
        if (query.before !== undefined && record.id >= query.before) continue;
        if (query.provider && record.provider !== query.provider) continue;
        if (query.held && !record.held) continue;
        if (query.kind && !record.values.some((v) => v.kind === query.kind)) continue;
        if (records.length === query.limit) return { records, more: true };
        records.push(record);
      }
    }
    return { records, more: false };
  }

  contextOf(id: number, ref: string): string | undefined {
    return this.contexts.get(id)?.get(ref);
  }

  clear(): void {
    this.contexts.clear();
    for (const file of this.files()) fs.rmSync(path.join(this.dir, file), { force: true });
  }

  /** Oldest first. */
  private files(): string[] {
    try {
      return fs.readdirSync(this.dir).filter((f) => DAY_FILE_RE.test(f)).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  private prune(now: Date): void {
    this.prunedAt = now.getTime();
    const oldest = new Date(now);
    oldest.setDate(oldest.getDate() - (KEEP_DAYS - 1));
    const since = localDay(oldest);
    let total = 0;
    for (const file of this.files().reverse()) {
      const full = path.join(this.dir, file);
      total += fs.statSync(full).size;
      if (file.slice(0, 10) < since || total > KEEP_BYTES) fs.rmSync(full, { force: true });
    }
  }
}
