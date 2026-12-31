import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  DEFAULT_STORAGE_RETENTION_POLICY,
  isAgentFailureReason,
  type AgentDirectFixState,
  type AgentFailureReason,
  type AgentModelSwitchRecord,
  type AgentProgressPatch,
  type AgentQuery,
  type AgentRecord,
  type AgentStatus,
  type AgentStore,
  type AgentTerminationRecord,
  type AgentVerdict,
  type AutomationAction,
  type AutomationDailyTokenUsage,
  type AutomationPolicy,
  type AutomationQuery,
  type AutomationRecord,
  type AutomationRunItem,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationRunTrigger,
  type AutomationScope,
  type AutomationSeenRecord,
  type AutomationSeenStatus,
  type AutomationSkipReason,
  type AutomationSourceRef,
  type AutomationState,
  type AutomationMetadata,
  type AutomationStore,
  type AutomationTokenBreakdown,
  type AutopilotEventKind,
  type AutopilotEventQuery,
  type AutopilotEventRecord,
  type AutopilotIssueSnapshotRecord,
  type AutopilotItemRecord,
  type AutopilotItemState,
  type AutopilotMode,
  type AutopilotRunRecord,
  type AutopilotStoppedReason,
  type AutopilotStore,
  type AutopilotUserWaitRecord,
  type AutomationTrigger,
  type CommandUsageRecord,
  type CommandUsageStore,
  type DeviceQuery,
  type DeviceRecord,
  type DeviceStore,
  type EventAppendInput,
  type EventCompressionProgress,
  type EventLog,
  type EventQuery,
  type ExternalSqliteQueryFn,
  type ExternalSqliteReader,
  type ExternalSqliteRow,
  type InboxInsertInput,
  type InboxKind,
  type InboxRecord,
  type InboxStore,
  type KvStore,
  type PromptHistoryRecord,
  type PromptHistoryRecordInput,
  type PromptHistorySearchOptions,
  type PromptHistoryStore,
  type SecretaryAuditRecord,
  type SecretaryDispatchRecord,
  type SecretaryNoteRecord,
  type SecretaryGrantRecord,
  type SecretaryProposalRecord,
  type SecretaryStore,
  type SessionSearchDocument,
  type SessionSearchHit,
  type SessionSearchStore,
  type StorageCompactResult,
  type StoragePruneResult,
  type StorageRetentionPolicy,
  type Store,
  type StoredDeviceApnsEnv,
  type StoredDevicePlatform,
  type StoredDeviceScopeTier,
  type StoredEvent,
  type StoredSecretaryDispatchStatus,
  type StoredSecretaryProposalKind,
  type StoredSecretaryProposalStatus,
  type UnattendedAlertKind,
  type UnattendedClearLedgerOptions,
  type UnattendedDecider,
  type UnattendedDeciderKind,
  type UnattendedDecisionEnrichPatch,
  type UnattendedDecisionSeenFilter,
  type UnattendedDecisionStatus,
  type UnattendedDeliveryInfo,
  type UnattendedDeliveryState,
  type UnattendedLedgerEntry,
  type UnattendedLedgerFoldPatch,
  type UnattendedLedgerKind,
  type UnattendedLedgerQuery,
  type UnattendedLedgerSource,
  type UnattendedOptionItem,
  type UnattendedReverseAtomicResult,
  type UnattendedStateRecord,
  type UnattendedStore,
  type UsageStore,
} from "@mira/store-api";
import {
  SqliteUsageStore,
  USAGE_EXPECTED_TABLE_COLUMNS,
  USAGE_MIGRATION_INDEXES,
  USAGE_TABLES_DDL,
  initUsageMeta,
} from "./usage-store.ts";

/**
 * Newest data format this build can read. A build that writes data older builds cannot
 * read must store its own format number as `min_reader_version` in `store_meta`.
 * Additive schema changes must not, so that rolling back to an older build keeps working.
 */
const STORE_READER_VERSION = 26;

/** Marks an event payload stored as raw-deflate compressed JSON. */
const COMPRESSED_PAYLOAD_MAGIC = [0x4d, 0x5a, 0x01] as const;

/** First data format with compressed event payloads. */
const COMPRESSED_PAYLOAD_FORMAT = 26;
const COMPRESS_MIN_BYTES = 256;

/** Compresses a payload when that makes it smaller; short payloads stay plain JSON. */
function encodeEventPayloadJson(json: string): string | Uint8Array {
  if (json.length < COMPRESS_MIN_BYTES) return json;
  const packed = Buffer.concat([
    Buffer.from(COMPRESSED_PAYLOAD_MAGIC),
    deflateRawSync(json),
  ]);
  return packed.length < Buffer.byteLength(json) ? packed : json;
}

/** Returns the JSON text of an `event_log.payload_json` value, compressed or not. */
export function decodeEventPayloadJson(raw: unknown): string {
  if (!(raw instanceof Uint8Array)) {
    return String(raw);
  }
  return COMPRESSED_PAYLOAD_MAGIC.every((byte, i) => raw[i] === byte)
    ? inflateRawSync(raw.subarray(COMPRESSED_PAYLOAD_MAGIC.length)).toString("utf8")
    : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
}

const SQLITE_BUSY_TIMEOUT_MS = 5000;
const WAL_MODE_BACKOFF_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function isSqliteBusyError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const code = "code" in err ? (err as { code?: unknown }).code : undefined;
    if (typeof code === "string") {
      const baseCode = code.split("_").slice(0, 2).join("_");
      if (baseCode === "SQLITE_BUSY" || baseCode === "SQLITE_LOCKED") {
        return true;
      }
    }
    const errcode =
      "errcode" in err ? (err as { errcode?: unknown }).errcode : undefined;
    if (typeof errcode === "number") {
      const base = errcode & 0xff;
      if (base === 5 || base === 6) {
        return true;
      }
    }
  }
  return /database is locked|database is busy/i.test(formatMigrationError(err));
}

function enableWalJournalMode(db: LowLevelDatabase): void {
  // SQLite acquires SHARED before upgrading to RESERVED/EXCLUSIVE during
  // `PRAGMA journal_mode = WAL`. When two connections switch at once, SQLite
  // returns SQLITE_BUSY immediately (skipping busy_timeout) to break the
  // deadlock. Re-check `journal_mode` and retry only that lock-upgrade error
  // within a single busy-timeout budget.
  const deadline = Date.now() + SQLITE_BUSY_TIMEOUT_MS;
  let delayMs = 15;
  while (true) {
    const current = String(
      db.prepare("PRAGMA journal_mode").get()?.journal_mode ?? "",
    ).toLowerCase();
    if (current === "wal") {
      return;
    }
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (err) {
      if (!isSqliteBusyError(err) || Date.now() >= deadline) {
        throw err;
      }
      const remaining = Math.max(1, deadline - Date.now());
      const jitter = Math.floor(Math.random() * 15);
      Atomics.wait(
        WAL_MODE_BACKOFF_BUFFER,
        0,
        0,
        Math.min(remaining, delayMs + jitter),
      );
      delayMs = Math.min(delayMs * 2, 150);
    }
  }
}

/** Refuses a database whose data this build cannot read, before anything is changed in it. */
function assertReadableStore(db: LowLevelDatabase, filename: string): void {
  const hasMeta = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_meta'")
    .get();
  if (!hasMeta) return;
  const required = Number(
    db.prepare("SELECT value FROM store_meta WHERE key = 'min_reader_version'").get()
      ?.value ?? 0,
  );
  if (required > STORE_READER_VERSION) {
    throw new Error(
      `${filename} was written by a newer version of Mira (data format ${required}, this version reads up to ${STORE_READER_VERSION}). Update Mira to open it.`,
    );
  }
}

export function defaultMiraSqlitePath(): string {
  const explicit = process.env.MIRA_STORE_PATH?.trim();
  if (explicit) {
    return explicit;
  }
  const miraHome = process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  return path.join(miraHome, "state.sqlite");
}

export const DEFAULT_MIRA_SQLITE_PATH = defaultMiraSqlitePath();

export interface SqliteStoreOptions {
  /** Path to SQLite database file, or ":memory:" for ephemeral in-memory storage. */
  readonly filename?: string;
}

type SqlParam = string | number | null | Uint8Array;

interface LowLevelStatement {
  get(...params: SqlParam[]): Record<string, unknown> | undefined;
  all(...params: SqlParam[]): Record<string, unknown>[];
  run(...params: SqlParam[]): { changes: number; lastInsertRowid: number | bigint };
}

interface LowLevelDatabase {
  exec(sql: string): void;
  prepare(sql: string): LowLevelStatement;
  close(): void;
}

function openLowLevelDatabase(filename: string): LowLevelDatabase {
  if (filename !== ":memory:") {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
  }

  const req = createRequire(import.meta.url);
  if ("Bun" in globalThis) {
    const bunSqlite = req("bun:sqlite") as {
      Database: new (path: string) => {
        exec(sql: string): void;
        prepare(sql: string): {
          get(...params: SqlParam[]): Record<string, unknown> | null;
          all(...params: SqlParam[]): Record<string, unknown>[];
          run(...params: SqlParam[]): {
            changes: number;
            lastInsertRowid: number | bigint;
          };
          finalize?(): void;
        };
        close(): void;
      };
    };
    const db = new bunSqlite.Database(filename);
    const stmtCache = new Map<
      string,
      { readonly raw: { finalize?(): void }; readonly wrapped: LowLevelStatement }
    >();
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        const cached = stmtCache.get(sql);
        if (cached) {
          // Refresh insertion order for LRU eviction.
          stmtCache.delete(sql);
          stmtCache.set(sql, cached);
          return cached.wrapped;
        }
        // Use `db.prepare` instead of `db.query` so dynamic SQL statements are not
        // pinned permanently inside bun:sqlite's internal statement cache.
        const stmt = db.prepare(sql);
        const wrapped: LowLevelStatement = {
          get: (...params) => stmt.get(...params) ?? undefined,
          all: (...params) => stmt.all(...params),
          run: (...params) => stmt.run(...params),
        };
        if (stmtCache.size >= 256) {
          const oldest = stmtCache.keys().next().value;
          // Drop from cache without finalizing because callers may still hold
          // the wrapped statement in long-lived fields (e.g. store constructors).
          if (oldest !== undefined) stmtCache.delete(oldest);
        }
        stmtCache.set(sql, { raw: stmt, wrapped });
        return wrapped;
      },
      close: () => {
        for (const entry of stmtCache.values()) {
          try {
            entry.raw.finalize?.();
          } catch {
            // ignore already-finalized statements on close
          }
        }
        stmtCache.clear();
        db.close();
      },
    };
  }

  const nodeSqlite = req("node:sqlite") as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        get(...params: SqlParam[]): Record<string, unknown> | undefined;
        all(...params: SqlParam[]): Record<string, unknown>[];
        run(...params: SqlParam[]): {
          changes: number | bigint;
          lastInsertRowid: number | bigint;
        };
      };
      close(): void;
    };
  };
  const db = new nodeSqlite.DatabaseSync(filename);
  const stmtCache = new Map<string, LowLevelStatement>();
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const cached = stmtCache.get(sql);
      if (cached) {
        return cached;
      }
      const stmt = db.prepare(sql);
      const wrapped: LowLevelStatement = {
        get: (...params) => stmt.get(...params),
        all: (...params) => stmt.all(...params),
        run: (...params) => {
          const res = stmt.run(...params);
          return {
            changes: Number(res.changes),
            lastInsertRowid: res.lastInsertRowid,
          };
        },
      };
      if (stmtCache.size >= 256) {
        const oldest = stmtCache.keys().next().value;
        if (oldest !== undefined) stmtCache.delete(oldest);
      }
      stmtCache.set(sql, wrapped);
      return wrapped;
    },
    close: () => {
      stmtCache.clear();
      db.close();
    },
  };
}

class SqliteKvStore implements KvStore {
  private static readonly MAX_CACHE_ENTRIES = 4096;
  private static readonly MAX_CACHE_BYTES = 16 * 1024 * 1024;
  private static readonly LARGE_PROMPT_BLOB_SKIP_BYTES = 8 * 1024;
  private readonly getStmt: LowLevelStatement;
  private readonly setStmt: LowLevelStatement;
  private readonly deleteStmt: LowLevelStatement;
  private readonly listAllStmt: LowLevelStatement;
  private readonly listPrefixStmt: LowLevelStatement;
  private readonly listAllEntriesStmt: LowLevelStatement;
  private readonly listPrefixEntriesStmt: LowLevelStatement;
  private readonly hooks: {
    readonly onSet?: (key: string, serialized: string) => void;
    readonly onDelete?: (key: string) => void;
  };
  private cacheBytes = 0;
  private readonly cache = new Map<
    string,
    | { readonly present: false; readonly approxBytes: number }
    | {
        readonly present: true;
        readonly parsed: true;
        readonly value: unknown;
        readonly approxBytes: number;
      }
    | {
        readonly present: true;
        readonly parsed: false;
        readonly rawJson: string;
        readonly approxBytes: number;
      }
  >();

  constructor(
    db: LowLevelDatabase,
    hooks: {
      readonly onSet?: (key: string, serialized: string) => void;
      readonly onDelete?: (key: string) => void;
    } = {},
  ) {
    this.hooks = hooks;
    this.getStmt = db.prepare("SELECT value_json FROM kv_entries WHERE key = ?");
    this.setStmt = db.prepare(
      `INSERT INTO kv_entries (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    );
    this.deleteStmt = db.prepare("DELETE FROM kv_entries WHERE key = ?");
    this.listAllStmt = db.prepare("SELECT key FROM kv_entries ORDER BY key ASC");
    this.listPrefixStmt = db.prepare(
      "SELECT key FROM kv_entries WHERE key >= ? AND key < ? ORDER BY key ASC",
    );
    this.listAllEntriesStmt = db.prepare(
      "SELECT key, value_json FROM kv_entries ORDER BY key ASC",
    );
    this.listPrefixEntriesStmt = db.prepare(
      "SELECT key, value_json FROM kv_entries WHERE key >= ? AND key < ? ORDER BY key ASC",
    );
  }

  private putCache(
    key: string,
    entry:
      | { readonly present: false; readonly approxBytes: number }
      | {
          readonly present: true;
          readonly parsed: true;
          readonly value: unknown;
          readonly approxBytes: number;
        }
      | {
          readonly present: true;
          readonly parsed: false;
          readonly rawJson: string;
          readonly approxBytes: number;
        },
  ): void {
    const prev = this.cache.get(key);
    if (prev) {
      this.cacheBytes = Math.max(0, this.cacheBytes - prev.approxBytes);
      this.cache.delete(key);
    }
    if (
      key.startsWith("prompt_blob:") &&
      entry.approxBytes > SqliteKvStore.LARGE_PROMPT_BLOB_SKIP_BYTES
    ) {
      return;
    }
    if (entry.approxBytes > SqliteKvStore.MAX_CACHE_BYTES / 4) {
      return;
    }
    while (
      this.cache.size >= SqliteKvStore.MAX_CACHE_ENTRIES ||
      (this.cache.size > 0 &&
        this.cacheBytes + entry.approxBytes > SqliteKvStore.MAX_CACHE_BYTES)
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldest) {
        this.cacheBytes = Math.max(0, this.cacheBytes - oldest.approxBytes);
      }
    }
    this.cache.set(key, entry);
    this.cacheBytes += entry.approxBytes;
  }

  invalidateCacheKey(key: string): void {
    const prev = this.cache.get(key);
    if (prev) {
      this.cacheBytes = Math.max(0, this.cacheBytes - prev.approxBytes);
      this.cache.delete(key);
    }
  }

  clearCache(): void {
    this.cache.clear();
    this.cacheBytes = 0;
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.cache.delete(key);
      if (!cached.present) {
        this.cache.set(key, cached);
        return undefined;
      }
      if (cached.parsed) {
        this.cache.set(key, cached);
        return cached.value as T;
      }
      const parsed = JSON.parse(cached.rawJson) as T;
      const hydrated = {
        present: true,
        parsed: true,
        value: parsed,
        approxBytes: cached.approxBytes,
      } as const;
      this.cache.set(key, hydrated);
      return parsed;
    }
    const row = this.getStmt.get(key);
    if (!row || typeof row.value_json !== "string") {
      this.putCache(key, { present: false, approxBytes: key.length * 2 + 32 });
      return undefined;
    }
    const parsed = JSON.parse(row.value_json) as T;
    this.putCache(key, {
      present: true,
      parsed: true,
      value: parsed,
      approxBytes: (key.length + row.value_json.length) * 2 + 64,
    });
    return parsed;
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    const serialized = JSON.stringify(value) ?? "null";
    this.setStmt.run(key, serialized, Date.now());
    if (key.startsWith("session:")) {
      this.hooks.onSet?.(key, serialized);
    }
    this.putCache(key, {
      present: true,
      parsed: false,
      rawJson: serialized,
      approxBytes: (key.length + serialized.length) * 2 + 64,
    });
  }

  async delete(key: string): Promise<boolean> {
    this.invalidateCacheKey(key);
    const res = this.deleteStmt.run(key);
    if (res.changes > 0 && key.startsWith("session:")) {
      this.hooks.onDelete?.(key);
    }
    return res.changes > 0;
  }

  async list(prefix?: string): Promise<readonly string[]> {
    if (!prefix) {
      return this.listAllStmt.all().map((r) => String(r.key));
    }
    // Compute exclusive upper bound for UTF-16/UTF-8 prefix scan without LIKE wildcards.
    const lastCode = prefix.charCodeAt(prefix.length - 1);
    const upper =
      prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
    return this.listPrefixStmt
      .all(prefix, upper)
      .map((r) => String(r.key))
      .filter((k) => k.startsWith(prefix));
  }

  async listEntries<T = unknown>(
    prefix?: string,
  ): Promise<readonly { readonly key: string; readonly value: T }[]> {
    const rows = !prefix
      ? this.listAllEntriesStmt.all()
      : (() => {
          const lastCode = prefix.charCodeAt(prefix.length - 1);
          const upper =
            prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
          return this.listPrefixEntriesStmt.all(prefix, upper);
        })();
    const out: Array<{ readonly key: string; readonly value: T }> = [];
    for (const r of rows) {
      const key = String(r.key);
      if (prefix && !key.startsWith(prefix)) continue;
      if (typeof r.value_json !== "string") continue;
      try {
        const parsed = JSON.parse(r.value_json) as T;
        this.putCache(key, {
          present: true,
          parsed: true,
          value: parsed,
          approxBytes: (key.length + r.value_json.length) * 2 + 64,
        });
        out.push({ key, value: parsed });
      } catch {
        // Ignore corrupted JSON entry
      }
    }
    return out;
  }
}

function extractEventKind(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as { event?: unknown; type?: unknown };
  if (obj.event && typeof obj.event === "object") {
    const innerType = (obj.event as { type?: unknown }).type;
    if (typeof innerType === "string" && innerType.length > 0) {
      return innerType;
    }
  }
  if (typeof obj.type === "string" && obj.type.length > 0) {
    return obj.type;
  }
  return null;
}

class SqliteEventLog implements EventLog {
  /** Off until the host allows it, because older builds cannot read compressed payloads. */
  compressPayloads = false;
  private readonly db: LowLevelDatabase;
  private readonly insertStmt: LowLevelStatement;
  private readonly deleteFromSeqStmt: LowLevelStatement;
  private readonly nonEmptyStreamsStmt: LowLevelStatement;
  private readonly onUsageEventInserted?: (row: {
    readonly seq: number;
    readonly id: string;
    readonly type: string;
    readonly timestamp: number;
    readonly streamId: string | null;
    readonly payload: unknown;
    readonly eventKind: string | null;
  }) => void;

  constructor(
    db: LowLevelDatabase,
    onUsageEventInserted?: (row: {
      readonly seq: number;
      readonly id: string;
      readonly type: string;
      readonly timestamp: number;
      readonly streamId: string | null;
      readonly payload: unknown;
      readonly eventKind: string | null;
    }) => void,
  ) {
    this.db = db;
    this.onUsageEventInserted = onUsageEventInserted;
    this.insertStmt = db.prepare(
      `INSERT INTO event_log (id, type, timestamp, stream_id, payload_json, event_kind)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.deleteFromSeqStmt = db.prepare(
      "DELETE FROM event_log WHERE stream_id = ? AND seq >= ?",
    );
    this.nonEmptyStreamsStmt = db.prepare(
      "SELECT DISTINCT stream_id FROM event_log WHERE stream_id IS NOT NULL",
    );
  }

  encodePayload(json: string): string | Uint8Array {
    return this.compressPayloads ? encodeEventPayloadJson(json) : json;
  }

  async append<TPayload = unknown>(
    event: EventAppendInput<TPayload>,
  ): Promise<StoredEvent<TPayload>> {
    const id = event.id ?? randomUUID();
    const timestamp = event.timestamp ?? Date.now();
    const streamId = event.streamId ?? null;
    const payloadJson = JSON.stringify(event.payload) ?? "null";
    const eventKind = extractEventKind(event.payload);
    const isUsageEvent =
      event.type === "session.event" &&
      eventKind === "usage" &&
      streamId !== null &&
      this.onUsageEventInserted !== undefined;

    let seq: number;
    if (isUsageEvent) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const res = this.insertStmt.run(
          id,
          event.type,
          timestamp,
          streamId,
          this.encodePayload(payloadJson),
          eventKind,
        );
        seq = Number(res.lastInsertRowid);
        this.onUsageEventInserted?.({
          seq,
          id,
          type: event.type,
          timestamp,
          streamId,
          payload: event.payload,
          eventKind,
        });
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    } else {
      const res = this.insertStmt.run(
        id,
        event.type,
        timestamp,
        streamId,
        this.encodePayload(payloadJson),
        eventKind,
      );
      seq = Number(res.lastInsertRowid);
    }
    return {
      seq,
      id,
      type: event.type,
      timestamp,
      ...(event.streamId !== undefined ? { streamId: event.streamId } : {}),
      payload: event.payload,
    };
  }

  async appendBatch<TPayload = unknown>(
    events: readonly EventAppendInput<TPayload>[],
  ): Promise<readonly StoredEvent<TPayload>[]> {
    if (events.length === 0) return [];
    if (events.length === 1) {
      return [await this.append(events[0]!)];
    }
    const out: StoredEvent<TPayload>[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const event of events) {
        const id = event.id ?? randomUUID();
        const timestamp = event.timestamp ?? Date.now();
        const streamId = event.streamId ?? null;
        const payloadJson = JSON.stringify(event.payload) ?? "null";
        const eventKind = extractEventKind(event.payload);
        const res = this.insertStmt.run(
          id,
          event.type,
          timestamp,
          streamId,
          this.encodePayload(payloadJson),
          eventKind,
        );
        const seq = Number(res.lastInsertRowid);
        if (
          event.type === "session.event" &&
          eventKind === "usage" &&
          streamId !== null &&
          this.onUsageEventInserted !== undefined
        ) {
          this.onUsageEventInserted({
            seq,
            id,
            type: event.type,
            timestamp,
            streamId,
            payload: event.payload,
            eventKind,
          });
        }
        out.push({
          seq,
          id,
          type: event.type,
          timestamp,
          ...(event.streamId !== undefined ? { streamId: event.streamId } : {}),
          payload: event.payload,
        });
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
    return out;
  }

  async read<TPayload = unknown>(
    query?: EventQuery,
  ): Promise<readonly StoredEvent<TPayload>[]> {
    const clauses: string[] = [];
    const params: SqlParam[] = [];

    if (query?.streamId !== undefined) {
      clauses.push("stream_id = ?");
      params.push(query.streamId);
    }
    if (query?.type !== undefined) {
      clauses.push("type = ?");
      params.push(query.type);
    }
    if (query?.eventKinds && query.eventKinds.length > 0) {
      if (query.eventKinds.length === 1) {
        clauses.push("event_kind = ?");
        params.push(query.eventKinds[0]!);
      } else {
        clauses.push(
          `event_kind IN (${query.eventKinds.map(() => "?").join(",")})`,
        );
        for (const k of query.eventKinds) {
          params.push(k);
        }
      }
    }
    if (query?.afterSeq !== undefined) {
      clauses.push("seq > ?");
      params.push(query.afterSeq);
    }
    if (query?.beforeSeq !== undefined) {
      clauses.push("seq < ?");
      params.push(query.beforeSeq);
    }
    if (query?.sinceTimestamp !== undefined) {
      clauses.push("timestamp >= ?");
      params.push(query.sinceTimestamp);
    }

    let sql =
      "SELECT seq, id, type, timestamp, stream_id, payload_json FROM event_log";
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }
    sql += query?.order === "desc" ? " ORDER BY seq DESC" : " ORDER BY seq ASC";

    if (query?.limit !== undefined && query.limit > 0) {
      sql += " LIMIT ?";
      params.push(Math.floor(query.limit));
    }

    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params);
    return rows.map((r) => {
      const streamId =
        typeof r.stream_id === "string" ? r.stream_id : undefined;
      return {
        seq: Number(r.seq),
        id: String(r.id),
        type: String(r.type),
        timestamp: Number(r.timestamp),
        ...(streamId !== undefined ? { streamId } : {}),
        payload: JSON.parse(decodeEventPayloadJson(r.payload_json)) as TPayload,
      };
    });
  }

  async listNonEmptyStreams(): Promise<ReadonlySet<string>> {
    const rows = this.nonEmptyStreamsStmt.all();
    const out = new Set<string>();
    for (const r of rows) {
      if (typeof r.stream_id === "string") {
        out.add(r.stream_id);
      }
    }
    return out;
  }

  async deleteFromSeq(streamId: string, fromSeqInclusive: number): Promise<number> {
    if (!streamId) {
      return 0;
    }
    const res = this.deleteFromSeqStmt.run(
      streamId,
      Math.max(0, Math.floor(fromSeqInclusive)),
    );
    return res.changes;
  }
}

class SqliteInboxStore implements InboxStore {
  private readonly db: LowLevelDatabase;
  private readonly insertStmt: LowLevelStatement;
  private readonly listPendingStmt: LowLevelStatement;
  private readonly listAllForSessionStmt: LowLevelStatement;
  private readonly listAllPendingStmt: LowLevelStatement;
  private readonly markDeliveredStmt: LowLevelStatement;
  private readonly deleteByIdStmt: LowLevelStatement;
  private readonly incrementAttemptStmt: LowLevelStatement;
  private readonly clearPendingStmt: LowLevelStatement;
  private readonly clearAllStmt: LowLevelStatement;

  constructor(db: LowLevelDatabase) {
    this.db = db;
    this.insertStmt = db.prepare(
      `INSERT INTO session_inbox (id, session_id, kind, source_id, payload_json, created_at, delivered_at, attempt)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0)`,
    );
    this.listPendingStmt = db.prepare(
      `SELECT id, session_id, kind, source_id, payload_json, created_at, delivered_at, attempt
       FROM session_inbox
       WHERE session_id = ? AND delivered_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    );
    this.listAllForSessionStmt = db.prepare(
      `SELECT id, session_id, kind, source_id, payload_json, created_at, delivered_at, attempt
       FROM session_inbox
       WHERE session_id = ?
       ORDER BY created_at ASC, id ASC`,
    );
    this.listAllPendingStmt = db.prepare(
      `SELECT id, session_id, kind, source_id, payload_json, created_at, delivered_at, attempt
       FROM session_inbox
       WHERE delivered_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    );
    this.markDeliveredStmt = db.prepare(
      `UPDATE session_inbox SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL`,
    );
    this.deleteByIdStmt = db.prepare(
      `DELETE FROM session_inbox WHERE id = ?`,
    );
    this.incrementAttemptStmt = db.prepare(
      `UPDATE session_inbox SET attempt = attempt + 1 WHERE id = ?`,
    );
    this.clearPendingStmt = db.prepare(
      `DELETE FROM session_inbox WHERE session_id = ? AND delivered_at IS NULL`,
    );
    this.clearAllStmt = db.prepare(
      `DELETE FROM session_inbox WHERE session_id = ?`,
    );
  }

  private mapRow(row: Record<string, unknown>): InboxRecord {
    let payload: Record<string, unknown> = {};
    if (typeof row.payload_json === "string") {
      try {
        const parsed = JSON.parse(row.payload_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }
    }
    const deliveredAt =
      typeof row.delivered_at === "number" ? row.delivered_at : undefined;
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      kind: String(row.kind) as InboxKind,
      sourceId: String(row.source_id),
      payload,
      createdAt: Number(row.created_at),
      ...(deliveredAt !== undefined ? { deliveredAt } : {}),
      attempt: Number(row.attempt ?? 0),
    };
  }

  async insert(item: InboxInsertInput): Promise<InboxRecord> {
    const id = item.id ?? `inbox_${randomUUID()}`;
    const createdAt = item.createdAt ?? Date.now();
    const payloadJson = JSON.stringify(item.payload ?? {}) ?? "{}";
    this.insertStmt.run(
      id,
      item.sessionId,
      item.kind,
      item.sourceId,
      payloadJson,
      createdAt,
    );
    return {
      id,
      sessionId: item.sessionId,
      kind: item.kind,
      sourceId: item.sourceId,
      payload: item.payload,
      createdAt,
      attempt: 0,
    };
  }

  async list(
    sessionId: string,
    options?: { readonly includeDelivered?: boolean },
  ): Promise<readonly InboxRecord[]> {
    const rows = options?.includeDelivered
      ? this.listAllForSessionStmt.all(sessionId)
      : this.listPendingStmt.all(sessionId);
    return rows.map((r) => this.mapRow(r));
  }

  async listAllPending(): Promise<readonly InboxRecord[]> {
    return this.listAllPendingStmt.all().map((r) => this.mapRow(r));
  }

  async markDelivered(
    ids: readonly string[],
    deliveredAt = Date.now(),
  ): Promise<number> {
    if (ids.length === 0) return 0;
    if (ids.length === 1) {
      return this.markDeliveredStmt.run(deliveredAt, ids[0]!).changes;
    }
    let updated = 0;
    this.db.exec("BEGIN");
    try {
      for (const id of ids) {
        const res = this.markDeliveredStmt.run(deliveredAt, id);
        updated += res.changes;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      safeRollbackTransaction(this.db);
      throw err;
    }
    return updated;
  }

  async delete(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    if (ids.length === 1) {
      return this.deleteByIdStmt.run(ids[0]!).changes;
    }
    let removed = 0;
    this.db.exec("BEGIN");
    try {
      for (const id of ids) {
        const res = this.deleteByIdStmt.run(id);
        removed += res.changes;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      safeRollbackTransaction(this.db);
      throw err;
    }
    return removed;
  }

  async incrementAttempt(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    if (ids.length === 1) {
      this.incrementAttemptStmt.run(ids[0]!);
      return;
    }
    this.db.exec("BEGIN");
    try {
      for (const id of ids) {
        this.incrementAttemptStmt.run(id);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      safeRollbackTransaction(this.db);
      throw err;
    }
  }

  async clear(
    sessionId: string,
    options?: { readonly includeDelivered?: boolean },
  ): Promise<number> {
    const res = options?.includeDelivered
      ? this.clearAllStmt.run(sessionId)
      : this.clearPendingStmt.run(sessionId);
    return res.changes;
  }
}

class SqliteAgentStore implements AgentStore {
  private readonly db: LowLevelDatabase;
  private readonly upsertStmt: LowLevelStatement;
  private readonly updateProgressStmt: LowLevelStatement;
  private readonly getStmt: LowLevelStatement;
  private readonly getByChildStmt: LowLevelStatement;
  private readonly deleteStmt: LowLevelStatement;

  constructor(db: LowLevelDatabase) {
    this.db = db;
    this.upsertStmt = db.prepare(
      `INSERT INTO agents (
        id, name, parent_session_id, child_session_id, thread_id, role, model, served_model, served_models_json, thinking_level,
        status, assignment, context, solution_space, output_schema, isolation_json,
        pending_spec_json,
        request_count, request_budget, tokens, cost, lines_added, lines_removed,
        continuation_count, started_at, ended_at, last_activity_at, last_activity,
        yield_json, error, dismissed_at, review_state_json, depth
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        parent_session_id = excluded.parent_session_id,
        child_session_id = excluded.child_session_id,
        thread_id = excluded.thread_id,
        role = excluded.role,
        model = excluded.model,
        served_model = excluded.served_model,
        served_models_json = excluded.served_models_json,
        thinking_level = excluded.thinking_level,
        status = excluded.status,
        assignment = excluded.assignment,
        context = excluded.context,
        solution_space = excluded.solution_space,
        output_schema = excluded.output_schema,
        isolation_json = excluded.isolation_json,
        pending_spec_json = excluded.pending_spec_json,
        request_count = excluded.request_count,
        request_budget = excluded.request_budget,
        tokens = excluded.tokens,
        cost = excluded.cost,
        lines_added = excluded.lines_added,
        lines_removed = excluded.lines_removed,
        continuation_count = excluded.continuation_count,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        last_activity_at = excluded.last_activity_at,
        last_activity = excluded.last_activity,
        yield_json = excluded.yield_json,
        error = excluded.error,
        dismissed_at = excluded.dismissed_at,
        review_state_json = excluded.review_state_json,
        depth = excluded.depth`,
    );
    this.updateProgressStmt = db.prepare(
      `UPDATE agents
       SET request_count = ?,
           tokens = ?,
           cost = ?,
           lines_added = ?,
           lines_removed = ?,
           last_activity_at = ?,
           last_activity = ?
       WHERE id = ?`,
    );
    this.getStmt = db.prepare("SELECT * FROM agents WHERE id = ?");
    this.getByChildStmt = db.prepare(
      "SELECT * FROM agents WHERE child_session_id = ?",
    );
    this.deleteStmt = db.prepare("DELETE FROM agents WHERE id = ?");
  }

  private parseJson(raw: unknown): unknown {
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  private mapRow(row: Record<string, unknown>): AgentRecord {
    const outputSchema = this.parseJson(row.output_schema);
    const isolation = this.parseJson(row.isolation_json);
    const pendingSpec = this.parseJson(row.pending_spec_json);
    const yieldData = this.parseJson(row.yield_json);
    const reviewState = this.parseJson(row.review_state_json);
    let reviews: string[] | undefined;
    let reviewedTargets: string[] | undefined;
    let directFix: Record<string, AgentDirectFixState> | undefined;
    let verdict: AgentVerdict | undefined;
    let termination: AgentTerminationRecord | undefined;
    let failureReason: AgentFailureReason | undefined;
    let takenOverBy: string | undefined;
    let takenOverAt: number | undefined;
    let modelSwitch: AgentModelSwitchRecord | undefined;
    if (reviewState && typeof reviewState === "object" && !Array.isArray(reviewState)) {
      const rs = reviewState as Record<string, unknown>;
      if (
        Array.isArray(rs.reviews) &&
        rs.reviews.length > 0 &&
        rs.reviews.every((s) => typeof s === "string")
      ) {
        reviews = rs.reviews as string[];
      }
      if (
        Array.isArray(rs.reviewedTargets) &&
        rs.reviewedTargets.length > 0 &&
        rs.reviewedTargets.every((s) => typeof s === "string")
      ) {
        reviewedTargets = rs.reviewedTargets as string[];
      }
      if (rs.directFix && typeof rs.directFix === "object" && !Array.isArray(rs.directFix)) {
        const validMap: Record<string, AgentDirectFixState> = {};
        for (const [k, v] of Object.entries(rs.directFix as Record<string, unknown>)) {
          if (
            k &&
            v &&
            typeof v === "object" &&
            !Array.isArray(v) &&
            typeof (v as Record<string, unknown>).rounds === "number" &&
            typeof (v as Record<string, unknown>).lastAt === "number"
          ) {
            validMap[k] = v as AgentDirectFixState;
          }
        }
        if (Object.keys(validMap).length > 0) {
          directFix = validMap;
        }
      }
      if (rs.verdict && typeof rs.verdict === "object" && !Array.isArray(rs.verdict)) {
        const v = rs.verdict as Record<string, unknown>;
        if (
          (v.outcome === "pass" ||
            v.outcome === "changes_requested" ||
            v.outcome === "fail") &&
          (v.kind === "gate" || v.kind === "review") &&
          typeof v.role === "string" &&
          typeof v.at === "number" &&
          Array.isArray(v.findings)
        ) {
          verdict = v as unknown as AgentVerdict;
        }
      }
      if (rs.termination && typeof rs.termination === "object" && !Array.isArray(rs.termination)) {
        const t = rs.termination as Record<string, unknown>;
        if (
          (t.by === "user" || t.by === "lead" || t.by === "watch" || t.by === "system") &&
          typeof t.trigger === "string" &&
          typeof t.at === "number"
        ) {
          const trimmedReason = typeof t.reason === "string" ? t.reason.trim() : "";
          termination = {
            by: t.by,
            trigger: t.trigger,
            ...(typeof t.value === "string" || typeof t.value === "number"
              ? { value: t.value }
              : {}),
            ...(trimmedReason ? { reason: trimmedReason } : {}),
            at: t.at,
          };
        }
      }
      if (rs.modelSwitch && typeof rs.modelSwitch === "object" && !Array.isArray(rs.modelSwitch)) {
        const ms = rs.modelSwitch as Record<string, unknown>;
        if (
          ms.reason === "cross_vendor" &&
          typeof ms.to === "string" &&
          typeof ms.at === "number" &&
          Array.isArray(ms.conflicts)
        ) {
          const conflicts = ms.conflicts
            .filter(
              (c): c is { vendor: string; authors: string[] } =>
                Boolean(c) &&
                typeof c === "object" &&
                !Array.isArray(c) &&
                typeof (c as Record<string, unknown>).vendor === "string" &&
                Array.isArray((c as Record<string, unknown>).authors) &&
                ((c as Record<string, unknown>).authors as unknown[]).every(
                  (a) => typeof a === "string",
                ),
            )
            .map((c) => ({ vendor: c.vendor, authors: [...c.authors] }));
          modelSwitch = {
            ...(typeof ms.from === "string" ? { from: ms.from } : {}),
            ...(typeof ms.fromResolved === "string" ? { fromResolved: ms.fromResolved } : {}),
            to: ms.to,
            ...(typeof ms.toResolved === "string" ? { toResolved: ms.toResolved } : {}),
            ...(typeof ms.toVendor === "string" ? { toVendor: ms.toVendor } : {}),
            reason: "cross_vendor",
            conflicts,
            at: ms.at,
          };
        }
      }
      if (isAgentFailureReason(rs.failureReason)) {
        failureReason = rs.failureReason;
      }
      if (typeof rs.takenOverBy === "string" && rs.takenOverBy.length > 0) {
        takenOverBy = rs.takenOverBy;
      }
      if (typeof rs.takenOverAt === "number" && Number.isFinite(rs.takenOverAt)) {
        takenOverAt = rs.takenOverAt;
      }
    }
    return {
      id: String(row.id),
      name: String(row.name),
      parentSessionId: String(row.parent_session_id),
      ...(typeof row.child_session_id === "string"
        ? { childSessionId: row.child_session_id }
        : {}),
      ...(typeof row.thread_id === "string" && row.thread_id.length > 0
        ? { threadId: row.thread_id }
        : {}),
      role: String(row.role),
      ...(typeof row.model === "string" ? { model: row.model } : {}),
      ...(typeof row.served_model === "string"
        ? { servedModel: row.served_model }
        : {}),
      ...(() => {
        const list = this.parseJson(row.served_models_json);
        return Array.isArray(list) && list.every((m) => typeof m === "string")
          ? { servedModels: list as string[] }
          : {};
      })(),
      ...(typeof row.thinking_level === "string"
        ? { thinkingLevel: row.thinking_level }
        : {}),
      status: String(row.status) as AgentStatus,
      assignment: String(row.assignment ?? ""),
      ...(typeof row.context === "string" ? { context: row.context } : {}),
      ...(typeof row.solution_space === "string"
        ? { solutionSpace: row.solution_space }
        : {}),
      ...(outputSchema && typeof outputSchema === "object"
        ? { outputSchema: outputSchema as Record<string, unknown> }
        : {}),
      ...(isolation && typeof isolation === "object"
        ? { isolation: isolation as Record<string, unknown> }
        : {}),
      ...(pendingSpec && typeof pendingSpec === "object" && !Array.isArray(pendingSpec)
        ? { pendingSpec: pendingSpec as Record<string, unknown> }
        : {}),
      requestCount: Number(row.request_count ?? 0),
      ...(typeof row.request_budget === "number"
        ? { requestBudget: row.request_budget }
        : {}),
      tokens: Number(row.tokens ?? 0),
      cost: Number(row.cost ?? 0),
      linesAdded: Number(row.lines_added ?? 0),
      linesRemoved: Number(row.lines_removed ?? 0),
      continuationCount: Number(row.continuation_count ?? 0),
      startedAt: Number(row.started_at ?? 0),
      ...(typeof row.ended_at === "number" ? { endedAt: row.ended_at } : {}),
      lastActivityAt: Number(row.last_activity_at ?? 0),
      ...(typeof row.last_activity === "string"
        ? { lastActivity: row.last_activity }
        : {}),
      ...(yieldData !== undefined ? { yieldData } : {}),
      ...(typeof row.error === "string" ? { error: row.error } : {}),
      ...(failureReason ? { failureReason } : {}),
      ...(takenOverBy ? { takenOverBy } : {}),
      ...(takenOverAt !== undefined ? { takenOverAt } : {}),
      ...(typeof row.dismissed_at === "number"
        ? { dismissedAt: row.dismissed_at }
        : {}),
      ...(reviews ? { reviews } : {}),
      ...(reviewedTargets ? { reviewedTargets } : {}),
      ...(directFix ? { directFix } : {}),
      ...(verdict ? { verdict } : {}),
      ...(termination ? { termination } : {}),
      ...(modelSwitch ? { modelSwitch } : {}),
      depth: Number(row.depth ?? 1),
    };
  }

  async updateProgress(patch: AgentProgressPatch): Promise<boolean> {
    const res = this.updateProgressStmt.run(
      patch.requestCount,
      patch.tokens,
      patch.cost,
      patch.linesAdded,
      patch.linesRemoved,
      patch.lastActivityAt,
      patch.lastActivity ?? null,
      patch.id,
    );
    return res.changes > 0;
  }

  async upsert(r: AgentRecord): Promise<void> {
    const pendingSpec = (
      r as AgentRecord & { readonly pendingSpec?: Readonly<Record<string, unknown>> }
    ).pendingSpec;
    const reviewStateObj: Record<string, unknown> = {};
    if (r.reviews && r.reviews.length > 0) {
      reviewStateObj.reviews = r.reviews;
    }
    if (r.reviewedTargets && r.reviewedTargets.length > 0) {
      reviewStateObj.reviewedTargets = r.reviewedTargets;
    }
    if (r.directFix && Object.keys(r.directFix).length > 0) {
      reviewStateObj.directFix = r.directFix;
    }
    if (r.verdict) {
      reviewStateObj.verdict = r.verdict;
    }
    if (r.termination) {
      reviewStateObj.termination = r.termination;
    }
    if (r.failureReason) {
      reviewStateObj.failureReason = r.failureReason;
    }
    if (typeof r.takenOverBy === "string" && r.takenOverBy.length > 0) {
      reviewStateObj.takenOverBy = r.takenOverBy;
    }
    if (typeof r.takenOverAt === "number" && Number.isFinite(r.takenOverAt)) {
      reviewStateObj.takenOverAt = r.takenOverAt;
    }
    if (r.modelSwitch) {
      reviewStateObj.modelSwitch = r.modelSwitch;
    }
    const reviewStateJson =
      Object.keys(reviewStateObj).length > 0 ? JSON.stringify(reviewStateObj) : null;
    this.upsertStmt.run(
      r.id,
      r.name,
      r.parentSessionId,
      r.childSessionId ?? null,
      r.threadId ?? null,
      r.role,
      r.model ?? null,
      r.servedModel ?? null,
      r.servedModels?.length ? JSON.stringify(r.servedModels) : null,
      r.thinkingLevel ?? null,
      r.status,
      r.assignment,
      r.context ?? null,
      r.solutionSpace ?? null,
      r.outputSchema !== undefined ? JSON.stringify(r.outputSchema) : null,
      r.isolation !== undefined ? JSON.stringify(r.isolation) : null,
      pendingSpec !== undefined ? JSON.stringify(pendingSpec) : null,
      r.requestCount,
      r.requestBudget ?? null,
      r.tokens,
      r.cost,
      r.linesAdded,
      r.linesRemoved,
      r.continuationCount,
      r.startedAt,
      r.endedAt ?? null,
      r.lastActivityAt,
      r.lastActivity ?? null,
      r.yieldData !== undefined ? JSON.stringify(r.yieldData) : null,
      r.error ?? null,
      r.dismissedAt ?? null,
      reviewStateJson,
      r.depth,
    );
  }

  async get(id: string): Promise<AgentRecord | undefined> {
    const row = this.getStmt.get(id);
    return row ? this.mapRow(row) : undefined;
  }

  async getByChildSessionId(
    childSessionId: string,
  ): Promise<AgentRecord | undefined> {
    const row = this.getByChildStmt.get(childSessionId);
    return row ? this.mapRow(row) : undefined;
  }

  async list(query?: AgentQuery): Promise<readonly AgentRecord[]> {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (query?.parentSessionId) {
      clauses.push("parent_session_id = ?");
      params.push(query.parentSessionId);
    }
    if (query?.status) {
      const statuses = Array.isArray(query.status) ? query.status : [query.status];
      if (statuses.length > 0) {
        clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        params.push(...statuses);
      }
    }
    let sql = "SELECT * FROM agents";
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }
    sql += " ORDER BY started_at ASC, id ASC";
    return this.db.prepare(sql).all(...params).map((r) => this.mapRow(r));
  }

  async delete(id: string): Promise<boolean> {
    return this.deleteStmt.run(id).changes > 0;
  }
}

function normalizeSessionIdSearchCandidate(
  raw: string,
): { readonly candidate: string; readonly hadHashPrefix: boolean } | null {
  let s = raw.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith("`") && s.endsWith("`")) ||
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  let hadHashPrefix = false;
  if (s.startsWith("#")) {
    hadHashPrefix = true;
    s = s.slice(1).trim();
  }
  if (!s || /\s/.test(s)) {
    return null;
  }
  const lower = s.toLowerCase();
  // Avoid triggering `LOWER(session_id) LIKE '%...%'` full-table scans on
  // ordinary words (e.g. "sqlite", "cache"); only treat queries as session ID
  // candidates when explicitly `#`-prefixed, very short exact lookups (<3 ASCII),
  // or shaped like an ID (ASCII containing digits, `-`, or `_`).
  if (!hadHashPrefix) {
    if (!/^[a-z0-9_-]+$/.test(lower)) {
      return null;
    }
    if (lower.length >= 3 && !/[0-9_-]/.test(lower)) {
      return null;
    }
  }
  return { candidate: lower, hadHashPrefix };
}

function matchSessionIdSearchRank(
  sessionId: string,
  rawQuery: string,
): 0 | 1 | 2 | null {
  const parsed = normalizeSessionIdSearchCandidate(rawQuery);
  if (!parsed) return null;
  const { candidate, hadHashPrefix } = parsed;
  const sid = sessionId.trim().toLowerCase();
  if (!sid) return null;
  if (sid === candidate) return 0;

  const qCompact = candidate.replace(/-/g, "");
  const sidCompact = sid.replace(/-/g, "");
  if (qCompact.length >= 8 && sidCompact === qCompact) {
    return 0;
  }

  const isHexUuid = /^[0-9a-f-]{16,}$/.test(sid);
  const minPrefixLen = hadHashPrefix ? 3 : isHexUuid ? 4 : 3;
  if (candidate.length >= minPrefixLen && sid.startsWith(candidate)) {
    return 1;
  }

  const minSubLen = hadHashPrefix ? 3 : 4;
  if (candidate.length >= minSubLen && sid.includes(candidate)) {
    return 2;
  }
  if (qCompact.length >= 8 && sidCompact.includes(qCompact)) {
    return 2;
  }
  return null;
}

function buildFtsMatchQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((tok) => tok.replace(/"/g, "").trim())
    .filter((tok) => tok.length > 0);
  if (tokens.length === 0) {
    return null;
  }
  return tokens.map((tok) => `"${tok}"*`).join(" AND ");
}

function buildExcerpt(text: string, query: string, maxLen = 140): string | undefined {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  const lower = clean.toLowerCase();
  const qLower = query.trim().toLowerCase();
  const idx = qLower ? lower.indexOf(qLower) : -1;
  if (idx === -1) {
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  }
  const start = Math.max(0, idx - 40);
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function buildTrigramMatchQuery(query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed) {
    return null;
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  // FTS5 trigram tokenizer indexes 3-character sequences; every term must have
  // at least 3 code points so trigram MATCH is guaranteed to match substrings.
  for (const part of parts) {
    if (Array.from(part).length < 3) {
      return null;
    }
  }
  return parts.map((p) => `"${p.replace(/"/g, '""')}"`).join(" ");
}

class SqliteSessionSearchStore implements SessionSearchStore {
  private readonly db: LowLevelDatabase;
  private readonly ftsEnabled: boolean;
  private readonly trigramEnabled: boolean;
  private readonly upsertDocStmt: LowLevelStatement;
  private readonly touchDocMetaStmt: LowLevelStatement;
  private readonly deleteDocStmt: LowLevelStatement;
  private readonly getDocMetaStmt: LowLevelStatement;
  private readonly getDocStateStmt: LowLevelStatement;
  private readonly getDocRowIdStmt: LowLevelStatement;
  private readonly deleteFtsExternalStmt?: LowLevelStatement;
  private readonly insertFtsStmt?: LowLevelStatement;
  private readonly deleteTrigramExternalStmt?: LowLevelStatement;
  private readonly insertTrigramStmt?: LowLevelStatement;
  private readonly searchIdExactStmt: LowLevelStatement;
  private readonly searchIdLikeStmt: LowLevelStatement;
  private readonly searchIdCompactLikeStmt: LowLevelStatement;
  private readonly searchFtsStmt?: LowLevelStatement;
  private readonly searchTrigramStmt?: LowLevelStatement;
  private readonly searchLikeFallbackStmt: LowLevelStatement;

  constructor(
    db: LowLevelDatabase,
    ftsEnabled: boolean,
    trigramEnabled = false,
  ) {
    this.db = db;
    this.ftsEnabled = ftsEnabled;
    this.trigramEnabled = trigramEnabled;
    this.upsertDocStmt = db.prepare(
      `INSERT INTO session_search_docs (session_id, cwd, project_cwd, title, recap, content, updated_at, last_indexed_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         cwd = excluded.cwd,
         project_cwd = excluded.project_cwd,
         title = excluded.title,
         recap = excluded.recap,
         content = excluded.content,
         updated_at = excluded.updated_at,
         last_indexed_seq = MAX(session_search_docs.last_indexed_seq, excluded.last_indexed_seq)`,
    );
    this.touchDocMetaStmt = db.prepare(
      `UPDATE session_search_docs
       SET project_cwd = ?,
           updated_at = ?,
           last_indexed_seq = MAX(last_indexed_seq, ?)
       WHERE session_id = ?`,
    );
    this.getDocMetaStmt = db.prepare(
      "SELECT rowid, title, recap, content, cwd FROM session_search_docs WHERE session_id = ?",
    );
    this.getDocStateStmt = db.prepare(
      "SELECT last_indexed_seq, content FROM session_search_docs WHERE session_id = ?",
    );
    this.getDocRowIdStmt = db.prepare(
      "SELECT rowid FROM session_search_docs WHERE session_id = ?",
    );
    this.deleteDocStmt = db.prepare(
      "DELETE FROM session_search_docs WHERE session_id = ?",
    );
    this.searchIdExactStmt = db.prepare(
      `SELECT session_id, updated_at
       FROM session_search_docs
       WHERE LOWER(session_id) = ?
       LIMIT ?`,
    );
    this.searchIdLikeStmt = db.prepare(
      `SELECT session_id, updated_at
       FROM session_search_docs
       WHERE LOWER(session_id) LIKE ? ESCAPE '\\'
       ORDER BY updated_at DESC
       LIMIT 200`,
    );
    this.searchIdCompactLikeStmt = db.prepare(
      `SELECT session_id, updated_at
       FROM session_search_docs
       WHERE LOWER(session_id) LIKE ? ESCAPE '\\'
          OR REPLACE(LOWER(session_id), '-', '') LIKE ? ESCAPE '\\'
       ORDER BY updated_at DESC
       LIMIT 200`,
    );
    this.searchLikeFallbackStmt = db.prepare(
      `SELECT session_id,
              title,
              recap,
              content,
              updated_at,
              CASE WHEN LOWER(title) LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END AS title_priority
       FROM session_search_docs
       WHERE LOWER(title) LIKE ? ESCAPE '\\'
          OR LOWER(recap) LIKE ? ESCAPE '\\'
          OR LOWER(content) LIKE ? ESCAPE '\\'
          OR LOWER(cwd) LIKE ? ESCAPE '\\'
       ORDER BY title_priority ASC, updated_at DESC
       LIMIT ?`,
    );
    if (ftsEnabled) {
      this.deleteFtsExternalStmt = db.prepare(
        `INSERT INTO session_fts (session_fts, rowid, session_id, title, recap, content, cwd)
         VALUES ('delete', ?, ?, ?, ?, ?, ?)`,
      );
      this.insertFtsStmt = db.prepare(
        `INSERT INTO session_fts (rowid, session_id, title, recap, content, cwd)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      this.searchFtsStmt = db.prepare(
        `SELECT d.session_id,
                bm25(session_fts, 10.0, 5.0, 1.0, 2.0) AS score,
                d.title,
                d.recap,
                d.content
         FROM session_fts
         JOIN session_search_docs d ON d.rowid = session_fts.rowid
         WHERE session_fts MATCH ?
         ORDER BY score ASC
         LIMIT ?`,
      );
    }
    if (trigramEnabled) {
      this.deleteTrigramExternalStmt = db.prepare(
        `INSERT INTO session_fts_trigram (session_fts_trigram, rowid, session_id, title, recap, cwd)
         VALUES ('delete', ?, ?, ?, ?, ?)`,
      );
      this.insertTrigramStmt = db.prepare(
        `INSERT INTO session_fts_trigram (rowid, session_id, title, recap, cwd)
         VALUES (?, ?, ?, ?, ?)`,
      );
      this.searchTrigramStmt = db.prepare(
        `SELECT d.session_id,
                bm25(session_fts_trigram, 10.0, 5.0, 2.0) AS score,
                d.title,
                d.recap,
                d.content
         FROM session_fts_trigram
         JOIN session_search_docs d ON d.rowid = session_fts_trigram.rowid
         WHERE session_fts_trigram MATCH ?
         ORDER BY score ASC
         LIMIT ?`,
      );
    }
  }

  async getDocState(
    sessionId: string,
  ): Promise<{ readonly lastIndexedSeq: number; readonly content: string } | undefined> {
    const row = this.getDocStateStmt.get(sessionId);
    if (!row) return undefined;
    const seq = Number(row.last_indexed_seq ?? 0);
    return {
      lastIndexedSeq: Number.isFinite(seq) && seq > 0 ? seq : 0,
      content: typeof row.content === "string" ? row.content : "",
    };
  }

  async upsert(doc: SessionSearchDocument): Promise<void> {
    const lastIndexedSeq =
      typeof doc.lastIndexedSeq === "number" && Number.isFinite(doc.lastIndexedSeq)
        ? Math.max(0, Math.floor(doc.lastIndexedSeq))
        : 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prevRow = this.getDocMetaStmt.get(doc.sessionId);
      const prevRowId =
        prevRow && typeof prevRow.rowid === "number" ? prevRow.rowid : undefined;
      // Fast path: when indexed text columns (`title`, `recap`, `content`, `cwd`)
      // are unchanged, skip DELETE + full re-tokenization across dual FTS5 + trigram tables.
      if (
        prevRowId !== undefined &&
        prevRow?.title === doc.title &&
        prevRow?.recap === doc.recap &&
        prevRow?.content === doc.content &&
        prevRow?.cwd === doc.cwd
      ) {
        this.touchDocMetaStmt.run(
          doc.projectCwd ?? null,
          doc.updatedAt,
          lastIndexedSeq,
          doc.sessionId,
        );
        this.db.exec("COMMIT");
        return;
      }

      if (prevRowId !== undefined && prevRow) {
        const prevTitle = String(prevRow.title ?? "");
        const prevRecap = String(prevRow.recap ?? "");
        const prevContent = String(prevRow.content ?? "");
        const prevCwd = String(prevRow.cwd ?? "");
        if (this.ftsEnabled && this.deleteFtsExternalStmt) {
          this.deleteFtsExternalStmt.run(
            prevRowId,
            doc.sessionId,
            prevTitle,
            prevRecap,
            prevContent,
            prevCwd,
          );
        }
        if (this.trigramEnabled && this.deleteTrigramExternalStmt) {
          this.deleteTrigramExternalStmt.run(
            prevRowId,
            doc.sessionId,
            prevTitle,
            prevRecap,
            prevCwd,
          );
        }
      }

      this.upsertDocStmt.run(
        doc.sessionId,
        doc.cwd,
        doc.projectCwd ?? null,
        doc.title,
        doc.recap,
        doc.content,
        doc.updatedAt,
        lastIndexedSeq,
      );
      const needsRowId = this.ftsEnabled || this.trigramEnabled;
      const curRowId = needsRowId
        ? (() => {
            const row = this.getDocRowIdStmt.get(doc.sessionId);
            return row && typeof row.rowid === "number" ? row.rowid : prevRowId;
          })()
        : undefined;
      if (this.ftsEnabled && this.insertFtsStmt && curRowId !== undefined) {
        this.insertFtsStmt.run(
          curRowId,
          doc.sessionId,
          doc.title,
          doc.recap,
          doc.content,
          doc.cwd,
        );
      }
      if (
        this.trigramEnabled &&
        this.insertTrigramStmt &&
        curRowId !== undefined
      ) {
        this.insertTrigramStmt.run(
          curRowId,
          doc.sessionId,
          doc.title,
          doc.recap,
          doc.cwd,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      safeRollbackTransaction(this.db);
      throw err;
    }
  }

  private removeOneInTransaction(sessionId: string): boolean {
    const prevRow = this.getDocMetaStmt.get(sessionId);
    const prevRowId =
      prevRow && typeof prevRow.rowid === "number" ? prevRow.rowid : undefined;
    if (prevRowId !== undefined && prevRow) {
      const prevTitle = String(prevRow.title ?? "");
      const prevRecap = String(prevRow.recap ?? "");
      const prevContent = String(prevRow.content ?? "");
      const prevCwd = String(prevRow.cwd ?? "");
      if (this.ftsEnabled && this.deleteFtsExternalStmt) {
        this.deleteFtsExternalStmt.run(
          prevRowId,
          sessionId,
          prevTitle,
          prevRecap,
          prevContent,
          prevCwd,
        );
      }
      if (this.trigramEnabled && this.deleteTrigramExternalStmt) {
        this.deleteTrigramExternalStmt.run(
          prevRowId,
          sessionId,
          prevTitle,
          prevRecap,
          prevCwd,
        );
      }
    }
    const res = this.deleteDocStmt.run(sessionId);
    return res.changes > 0;
  }

  removeManySync(sessionIds: readonly string[]): number {
    if (sessionIds.length === 0) return 0;
    let removed = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const sessionId of sessionIds) {
        if (this.removeOneInTransaction(sessionId)) {
          removed += 1;
        }
      }
      this.db.exec("COMMIT");
      return removed;
    } catch (err) {
      safeRollbackTransaction(this.db);
      throw err;
    }
  }

  async remove(sessionId: string): Promise<boolean> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const removed = this.removeOneInTransaction(sessionId);
      this.db.exec("COMMIT");
      return removed;
    } catch (err) {
      safeRollbackTransaction(this.db);
      throw err;
    }
  }

  async search(
    query: string,
    options?: { readonly limit?: number },
  ): Promise<readonly SessionSearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      return [];
    }
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)));
    const hits: SessionSearchHit[] = [];
    const seen = new Set<string>();

    const idCandidate = normalizeSessionIdSearchCandidate(trimmed);
    if (idCandidate) {
      const idRows: Array<{ sessionId: string; rank: 0 | 1 | 2; updatedAt: number }> = [];
      if (idCandidate.candidate.length < 3) {
        const exactRows = this.searchIdExactStmt.all(
          idCandidate.candidate,
          limit,
        );
        for (const row of exactRows) {
          const sessionId = String(row.session_id);
          idRows.push({
            sessionId,
            rank: 0,
            updatedAt: Number(row.updated_at ?? 0),
          });
        }
      } else {
        const escapedId = idCandidate.candidate.replace(/[%_\\]/g, "\\$&");
        const compactId = idCandidate.candidate.replace(/-/g, "");
        const escapedCompact = compactId.replace(/[%_\\]/g, "\\$&");
        const candidateRows =
          compactId.length >= 8
            ? this.searchIdCompactLikeStmt.all(
                `%${escapedId}%`,
                `%${escapedCompact}%`,
              )
            : this.searchIdLikeStmt.all(`%${escapedId}%`);
        for (const row of candidateRows) {
          const sessionId = String(row.session_id);
          const idRank = matchSessionIdSearchRank(sessionId, trimmed);
          if (idRank !== null) {
            idRows.push({
              sessionId,
              rank: idRank,
              updatedAt: Number(row.updated_at ?? 0),
            });
          }
        }
      }

      idRows.sort((a, b) => a.rank - b.rank || b.updatedAt - a.updatedAt);
      for (const item of idRows) {
        if (seen.has(item.sessionId)) continue;
        seen.add(item.sessionId);
        hits.push({
          sessionId: item.sessionId,
          rank: -1000 + item.rank,
        });
        if (hits.length >= limit) {
          return hits;
        }
      }
    }

    if (this.ftsEnabled && this.searchFtsStmt) {
      const matchQuery = buildFtsMatchQuery(trimmed);
      if (matchQuery) {
        try {
          const rows = this.searchFtsStmt.all(matchQuery, limit);
          for (const row of rows) {
            const sessionId = String(row.session_id);
            if (seen.has(sessionId)) continue;
            seen.add(sessionId);
            const snippet =
              buildExcerpt(String(row.recap ?? ""), trimmed) ??
              buildExcerpt(String(row.content ?? ""), trimmed) ??
              buildExcerpt(String(row.title ?? ""), trimmed);
            hits.push({
              sessionId,
              rank: Number(row.score ?? 0),
              ...(snippet ? { snippet } : {}),
            });
          }
        } catch {
          // Fall through to trigram / LIKE search if FTS query fails
        }
      }
    }

    // Substring search for CJK queries or when unicode61 FTS returned no hits.
    // Prefer the FTS5 trigram index (O(log N)) whenever every term has >= 3 chars,
    // falling back to LIKE only for 1-2 char queries or when trigram is unavailable.
    const hasCjk = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(
      trimmed,
    );
    if (hits.length === 0 || hasCjk) {
      const trigramQuery =
        this.trigramEnabled && this.searchTrigramStmt
          ? buildTrigramMatchQuery(trimmed)
          : null;
      let matchedViaTrigram = false;
      if (trigramQuery && this.searchTrigramStmt) {
        try {
          const rows = this.searchTrigramStmt.all(trigramQuery, limit);
          for (const row of rows) {
            const sessionId = String(row.session_id);
            if (seen.has(sessionId)) continue;
            seen.add(sessionId);
            matchedViaTrigram = true;
            const snippet =
              buildExcerpt(String(row.recap ?? ""), trimmed) ??
              buildExcerpt(String(row.content ?? ""), trimmed) ??
              buildExcerpt(String(row.title ?? ""), trimmed);
            hits.push({
              sessionId,
              rank: Number(row.score ?? 0),
              ...(snippet ? { snippet } : {}),
            });
          }
          if (hits.length > limit) {
            hits.length = limit;
          }
        } catch {
          matchedViaTrigram = false;
        }
      }
      // Since `session_fts_trigram` indexes metadata (`title`, `recap`, `cwd`) to
      // avoid multi-hundred-MB transcript trigram bloat, fall back to LIKE when
      // trigram did not match and either no hits exist yet or the query contains CJK
      // (which unicode61 cannot segment inside continuous strings).
      if (!matchedViaTrigram && (hits.length === 0 || hasCjk)) {
        const escaped = trimmed.toLowerCase().replace(/[%_\\]/g, "\\$&");
        const pattern = `%${escaped}%`;
        const rows = this.searchLikeFallbackStmt.all(
          pattern,
          pattern,
          pattern,
          pattern,
          pattern,
          limit,
        );
        const titleHits: SessionSearchHit[] = [];
        const bodyHits: SessionSearchHit[] = [];
        let fallbackRank = hits.length + 1;
        for (const row of rows) {
          const sessionId = String(row.session_id);
          if (seen.has(sessionId)) continue;
          seen.add(sessionId);
          const snippet =
            buildExcerpt(String(row.recap ?? ""), trimmed) ??
            buildExcerpt(String(row.content ?? ""), trimmed) ??
            buildExcerpt(String(row.title ?? ""), trimmed);
          const hit: SessionSearchHit = {
            sessionId,
            rank: fallbackRank++,
            ...(snippet ? { snippet } : {}),
          };
          if (Number(row.title_priority) === 0) {
            titleHits.push(hit);
          } else {
            bodyHits.push(hit);
          }
        }
        if (titleHits.length > 0) {
          hits.unshift(...titleHits);
        }
        if (bodyHits.length > 0) {
          hits.push(...bodyHits);
        }
        if (hits.length > limit) {
          hits.length = limit;
        }
      }
    }

    return hits;
  }
}

class SqlitePromptHistoryStore implements PromptHistoryStore {
  private readonly db: LowLevelDatabase;
  private readonly upsertStmt: LowLevelStatement;
  private readonly getByNormStmt: LowLevelStatement;
  private readonly countStmt: LowLevelStatement;

  constructor(db: LowLevelDatabase) {
    this.db = db;
    this.upsertStmt = db.prepare(
      `INSERT INTO prompt_history (id, text, text_norm, cwd, cwd_key, count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(text_norm, cwd_key) DO UPDATE SET
         text = excluded.text,
         count = prompt_history.count + excluded.count,
         updated_at = MAX(prompt_history.updated_at, excluded.updated_at)`,
    );
    this.getByNormStmt = db.prepare(
      `SELECT id, text, cwd, count, created_at, updated_at
       FROM prompt_history
       WHERE text_norm = ? AND cwd_key = ?`,
    );
    this.countStmt = db.prepare("SELECT COUNT(*) AS cnt FROM prompt_history");
  }

  private mapRow(row: Record<string, unknown>): PromptHistoryRecord {
    return {
      id: String(row.id),
      text: String(row.text),
      ...(typeof row.cwd === "string" && row.cwd.length > 0
        ? { cwd: row.cwd }
        : {}),
      count: Number(row.count ?? 1),
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  async record(
    input: PromptHistoryRecordInput,
    options?: { readonly maxEntries?: number },
  ): Promise<PromptHistoryRecord> {
    const trimmed = input.text.trim();
    const norm = trimmed.replace(/\s+/g, " ");
    const cwd = input.cwd?.trim() || undefined;
    const cwdKey = cwd ?? "";
    const now = input.updatedAt ?? Date.now();
    const createdAt = input.createdAt ?? now;
    const deltaCount = Math.max(1, Math.floor(input.count ?? 1));
    const id = randomUUID();

    this.upsertStmt.run(
      id,
      trimmed,
      norm,
      cwd ?? null,
      cwdKey,
      deltaCount,
      createdAt,
      now,
    );

    if (options?.maxEntries && options.maxEntries > 0) {
      const total = Number(this.countStmt.get()?.cnt ?? 0);
      if (total > options.maxEntries) {
        await this.prune(options.maxEntries);
      }
    }

    const row = this.getByNormStmt.get(norm, cwdKey);
    if (!row) {
      return {
        id,
        text: trimmed,
        ...(cwd ? { cwd } : {}),
        count: deltaCount,
        createdAt,
        updatedAt: now,
      };
    }
    return this.mapRow(row);
  }

  async search(
    options?: PromptHistorySearchOptions,
  ): Promise<readonly PromptHistoryRecord[]> {
    const query = options?.query?.trim();
    const cwd = options?.cwd?.trim();
    const limit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 50)));
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));

    const clauses: string[] = [];
    const params: SqlParam[] = [];

    if (query) {
      const escaped = query.toLowerCase().replace(/[%_\\]/g, "\\$&");
      clauses.push("LOWER(text) LIKE ? ESCAPE '\\'");
      params.push(`%${escaped}%`);
    }

    let sql = "SELECT id, text, cwd, count, created_at, updated_at FROM prompt_history";
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }

    if (cwd) {
      sql += " ORDER BY CASE WHEN cwd = ? THEN 0 ELSE 1 END ASC, updated_at DESC, count DESC";
      params.push(cwd);
    } else {
      sql += " ORDER BY updated_at DESC, count DESC";
    }

    sql += " LIMIT ? OFFSET ?";
    params.push(limit, offset);

    return this.db.prepare(sql).all(...params).map((r) => this.mapRow(r));
  }

  async count(): Promise<number> {
    const row = this.countStmt.get();
    return Number(row?.cnt ?? 0);
  }

  async prune(maxEntries: number): Promise<number> {
    const keep = Math.max(1, Math.floor(maxEntries));
    const res = this.db
      .prepare(
        `DELETE FROM prompt_history
         WHERE id NOT IN (
           SELECT id FROM prompt_history
           ORDER BY updated_at DESC, count DESC
           LIMIT ?
         )`,
      )
      .run(keep);
    return res.changes;
  }

  async deleteByCwd(cwd: string): Promise<number> {
    const trimmed = cwd.trim();
    if (!trimmed) {
      return 0;
    }
    const res = this.db
      .prepare("DELETE FROM prompt_history WHERE cwd_key = ?")
      .run(trimmed);
    return res.changes;
  }
}

class SqliteCommandUsageStore implements CommandUsageStore {
  private readonly upsertStmt: LowLevelStatement;
  private readonly getStmt: LowLevelStatement;
  private readonly listStmt: LowLevelStatement;

  constructor(db: LowLevelDatabase) {
    this.upsertStmt = db.prepare(
      `INSERT INTO command_usage (name, count, last_used_at)
       VALUES (?, 1, ?)
       ON CONFLICT(name) DO UPDATE SET
         count = command_usage.count + 1,
         last_used_at = MAX(command_usage.last_used_at, excluded.last_used_at)`,
    );
    this.getStmt = db.prepare(
      "SELECT name, count, last_used_at FROM command_usage WHERE name = ?",
    );
    this.listStmt = db.prepare(
      "SELECT name, count, last_used_at FROM command_usage ORDER BY count DESC, last_used_at DESC",
    );
  }

  private mapRow(row: Record<string, unknown>): CommandUsageRecord {
    return {
      name: String(row.name),
      count: Number(row.count ?? 0),
      lastUsedAt: Number(row.last_used_at ?? 0),
    };
  }

  async record(name: string, usedAt = Date.now()): Promise<CommandUsageRecord> {
    const normalized = name.trim().toLowerCase();
    this.upsertStmt.run(normalized, usedAt);
    const row = this.getStmt.get(normalized);
    return row
      ? this.mapRow(row)
      : { name: normalized, count: 1, lastUsedAt: usedAt };
  }

  async get(name: string): Promise<CommandUsageRecord | undefined> {
    const row = this.getStmt.get(name.trim().toLowerCase());
    return row ? this.mapRow(row) : undefined;
  }

  async list(): Promise<readonly CommandUsageRecord[]> {
    return this.listStmt.all().map((r) => this.mapRow(r));
  }
}

interface StoredUnattendedLedgerPayload {
  readonly topic?: string;
  readonly choice?: string;
  readonly basis?: string;
  readonly point?: string;
  readonly question?: string;
  readonly options?: readonly UnattendedOptionItem[];
  readonly recommend?: string;
  readonly resume?: string;
  readonly scene?: string;
  readonly issue?: string;
  readonly occurrences?: number;
  readonly inputFingerprint?: string;
  readonly toolName?: string;
  readonly foldedApprovalIds?: readonly string[];
}

function parseDeciderKind(raw: unknown): UnattendedDeciderKind | undefined {
  return raw === "user" ||
    raw === "secretary" ||
    raw === "external" ||
    raw === "session"
    ? raw
    : undefined;
}

function parseDecisionStatus(raw: unknown): UnattendedDecisionStatus | undefined {
  return raw === "active" || raw === "reversed" || raw === "withdrawn"
    ? raw
    : undefined;
}

function parseDeliveryState(raw: unknown): UnattendedDeliveryState | undefined {
  return raw === "pending" || raw === "delivered" || raw === "undelivered"
    ? raw
    : undefined;
}

class SqliteUnattendedStore implements UnattendedStore {
  private readonly db: LowLevelDatabase;
  private readonly upsertStateStmt: LowLevelStatement;
  private readonly getStateStmt: LowLevelStatement;
  private readonly listStatesStmt: LowLevelStatement;
  private readonly deleteStateStmt: LowLevelStatement;
  private readonly insertLedgerStmt: LowLevelStatement;
  private readonly insertLedgerIgnoreStmt: LowLevelStatement;
  private readonly getLedgerStmt: LowLevelStatement;
  private readonly getLedgerByEventKeyStmt: LowLevelStatement;
  private readonly resolveLedgerStmt: LowLevelStatement;
  private readonly forceClearRepoStmt: LowLevelStatement;
  private readonly protectedClearRepoStmt: LowLevelStatement;

  constructor(db: LowLevelDatabase) {
    this.db = db;
    this.upsertStateStmt = db.prepare(
      `INSERT INTO unattended_state (
         scope, batch_id, repo_root, active, note, alert, started_at, auto_continue_count, no_tool_turns, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET
         batch_id = excluded.batch_id,
         repo_root = excluded.repo_root,
         active = excluded.active,
         note = excluded.note,
         alert = excluded.alert,
         started_at = excluded.started_at,
         auto_continue_count = excluded.auto_continue_count,
         no_tool_turns = excluded.no_tool_turns,
         updated_at = excluded.updated_at`,
    );
    this.getStateStmt = db.prepare("SELECT * FROM unattended_state WHERE scope = ?");
    this.listStatesStmt = db.prepare("SELECT * FROM unattended_state ORDER BY updated_at DESC");
    this.deleteStateStmt = db.prepare("DELETE FROM unattended_state WHERE scope = ?");
    const insertColumns = `id, code, batch_id, repo_root, session_id, kind, summary, detail, payload_json, source, resolved, resolved_choice, resolved_note, created_at, resolved_at,
         event_key, decider_kind, decider_id, decider_label, reversible, irreversible_reason, status, reverses_id, reversed_by_id,
         delivery_state, delivery_attempts, delivery_error, delivery_session_id, delivery_updated_at, seen_at`;
    const insertPlaceholders =
      "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?";
    this.insertLedgerStmt = db.prepare(
      `INSERT INTO unattended_ledger (${insertColumns}) VALUES (${insertPlaceholders})`,
    );
    this.insertLedgerIgnoreStmt = db.prepare(
      `INSERT OR IGNORE INTO unattended_ledger (${insertColumns}) VALUES (${insertPlaceholders})`,
    );
    this.getLedgerStmt = db.prepare("SELECT * FROM unattended_ledger WHERE id = ?");
    this.getLedgerByEventKeyStmt = db.prepare(
      "SELECT * FROM unattended_ledger WHERE event_key = ?",
    );
    this.resolveLedgerStmt = db.prepare(
      "UPDATE unattended_ledger SET resolved = 1, resolved_choice = ?, resolved_note = ?, resolved_at = ? WHERE id = ? AND resolved = 0",
    );
    this.forceClearRepoStmt = db.prepare(
      "DELETE FROM unattended_ledger WHERE repo_root = ?",
    );
    this.protectedClearRepoStmt = db.prepare(
      `DELETE FROM unattended_ledger
       WHERE repo_root = ?
         AND id NOT IN (
           WITH RECURSIVE protected_ids(id) AS (
             SELECT id
             FROM unattended_ledger
             WHERE repo_root = ?
               AND (
                 (kind = 'decision' AND seen_at IS NULL AND COALESCE(decider_kind, 'session') != 'user')
                 OR (kind = 'decision' AND reverses_id IS NOT NULL AND COALESCE(status, 'active') = 'active' AND delivery_state IN ('pending', 'undelivered'))
               )
             UNION
             SELECT l.reverses_id
             FROM unattended_ledger l
             JOIN protected_ids p ON l.id = p.id
             WHERE l.reverses_id IS NOT NULL
             UNION
             SELECT l.reversed_by_id
             FROM unattended_ledger l
             JOIN protected_ids p ON l.id = p.id
             WHERE l.reversed_by_id IS NOT NULL
           )
           SELECT id FROM protected_ids
         )`,
    );
  }

  private mapStateRow(row: Record<string, unknown>): UnattendedStateRecord {
    return {
      scope: String(row.scope),
      ...(typeof row.batch_id === "string" ? { batchId: row.batch_id } : {}),
      ...(typeof row.repo_root === "string" ? { repoRoot: row.repo_root } : {}),
      on: Number(row.active) === 1,
      ...(typeof row.note === "string" ? { note: row.note } : {}),
      ...(row.alert === "stalled" || row.alert === "approval_needed"
        ? { alert: row.alert as UnattendedAlertKind }
        : {}),
      ...(typeof row.started_at === "number" ? { startedAt: row.started_at } : {}),
      autoContinueCount: Number(row.auto_continue_count ?? 0),
      noToolTurns: Number(row.no_tool_turns ?? 0),
      updatedAt: Number(row.updated_at),
    };
  }

  private mapLedgerRow(row: Record<string, unknown>): UnattendedLedgerEntry {
    let payload: StoredUnattendedLedgerPayload | undefined;
    if (typeof row.payload_json === "string" && row.payload_json.length > 0) {
      try {
        payload = JSON.parse(row.payload_json) as StoredUnattendedLedgerPayload;
      } catch {
        payload = undefined;
      }
    }
    const kind = String(row.kind) as UnattendedLedgerKind;
    const deciderKind = parseDeciderKind(row.decider_kind);
    const decider: UnattendedDecider | undefined =
      deciderKind !== undefined
        ? {
            kind: deciderKind,
            ...(typeof row.decider_id === "string" && row.decider_id.length > 0
              ? { id: row.decider_id }
              : {}),
            ...(typeof row.decider_label === "string" && row.decider_label.length > 0
              ? { label: row.decider_label }
              : {}),
          }
        : kind === "decision"
          ? { kind: "session" }
          : undefined;
    const status: UnattendedDecisionStatus | undefined =
      parseDecisionStatus(row.status) ?? (kind === "decision" ? "active" : undefined);
    const reversible: boolean | undefined =
      row.reversible === 1 ? true : row.reversible === 0 ? false : undefined;
    const deliveryState = parseDeliveryState(row.delivery_state);
    const delivery: UnattendedDeliveryInfo | undefined =
      deliveryState !== undefined
        ? {
            state: deliveryState,
            attempts: Number(row.delivery_attempts ?? 0),
            ...(typeof row.delivery_error === "string" && row.delivery_error.length > 0
              ? { error: row.delivery_error }
              : {}),
            ...(typeof row.delivery_session_id === "string" &&
            row.delivery_session_id.length > 0
              ? { sessionId: row.delivery_session_id }
              : {}),
            ...(typeof row.delivery_updated_at === "number"
              ? { updatedAt: row.delivery_updated_at }
              : {}),
          }
        : undefined;
    return {
      id: String(row.id),
      ...(typeof row.code === "string" ? { code: row.code } : {}),
      ...(typeof row.batch_id === "string" ? { batchId: row.batch_id } : {}),
      repoRoot: String(row.repo_root),
      sessionId: String(row.session_id),
      kind,
      summary: String(row.summary),
      ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
      ...(typeof payload?.topic === "string" ? { topic: payload.topic } : {}),
      ...(typeof payload?.choice === "string" ? { choice: payload.choice } : {}),
      ...(typeof payload?.basis === "string" ? { basis: payload.basis } : {}),
      ...(decider ? { decider } : {}),
      ...(typeof row.event_key === "string" && row.event_key.length > 0
        ? { eventKey: row.event_key }
        : {}),
      ...(reversible !== undefined ? { reversible } : {}),
      ...(typeof row.irreversible_reason === "string" &&
      row.irreversible_reason.length > 0
        ? { irreversibleReason: row.irreversible_reason }
        : {}),
      ...(status ? { status } : {}),
      ...(typeof row.reverses_id === "string" && row.reverses_id.length > 0
        ? { reversesId: row.reverses_id }
        : {}),
      ...(typeof row.reversed_by_id === "string" && row.reversed_by_id.length > 0
        ? { reversedById: row.reversed_by_id }
        : {}),
      ...(delivery ? { delivery } : {}),
      ...(typeof row.seen_at === "number" ? { seenAt: row.seen_at } : {}),
      ...(typeof payload?.point === "string" ? { point: payload.point } : {}),
      ...(typeof payload?.question === "string" ? { question: payload.question } : {}),
      ...(Array.isArray(payload?.options) ? { options: payload.options } : {}),
      ...(typeof payload?.recommend === "string" ? { recommend: payload.recommend } : {}),
      ...(typeof payload?.resume === "string" ? { resume: payload.resume } : {}),
      ...(typeof payload?.scene === "string" ? { scene: payload.scene } : {}),
      ...(typeof payload?.issue === "string" ? { issue: payload.issue } : {}),
      ...(typeof payload?.occurrences === "number" ? { occurrences: payload.occurrences } : {}),
      ...(typeof payload?.inputFingerprint === "string"
        ? { inputFingerprint: payload.inputFingerprint }
        : {}),
      ...(typeof payload?.toolName === "string" ? { toolName: payload.toolName } : {}),
      ...(Array.isArray(payload?.foldedApprovalIds)
        ? {
            foldedApprovalIds: payload.foldedApprovalIds.filter(
              (v): v is string => typeof v === "string",
            ),
          }
        : {}),
      source: String(row.source) as UnattendedLedgerSource,
      resolved: Number(row.resolved) === 1,
      ...(typeof row.resolved_choice === "string"
        ? { resolvedChoice: row.resolved_choice }
        : {}),
      ...(typeof row.resolved_note === "string" ? { resolvedNote: row.resolved_note } : {}),
      createdAt: Number(row.created_at),
      ...(typeof row.resolved_at === "number" ? { resolvedAt: row.resolved_at } : {}),
    };
  }

  private buildInsertParams(entry: UnattendedLedgerEntry): SqlParam[] {
    const payloadObj: StoredUnattendedLedgerPayload = {
      ...(entry.topic !== undefined ? { topic: entry.topic } : {}),
      ...(entry.choice !== undefined ? { choice: entry.choice } : {}),
      ...(entry.basis !== undefined ? { basis: entry.basis } : {}),
      ...(entry.point !== undefined ? { point: entry.point } : {}),
      ...(entry.question !== undefined ? { question: entry.question } : {}),
      ...(entry.options !== undefined ? { options: entry.options } : {}),
      ...(entry.recommend !== undefined ? { recommend: entry.recommend } : {}),
      ...(entry.resume !== undefined ? { resume: entry.resume } : {}),
      ...(entry.scene !== undefined ? { scene: entry.scene } : {}),
      ...(entry.issue !== undefined ? { issue: entry.issue } : {}),
      ...(entry.occurrences !== undefined ? { occurrences: entry.occurrences } : {}),
      ...(entry.inputFingerprint !== undefined
        ? { inputFingerprint: entry.inputFingerprint }
        : {}),
      ...(entry.toolName !== undefined ? { toolName: entry.toolName } : {}),
      ...(entry.foldedApprovalIds && entry.foldedApprovalIds.length > 0
        ? { foldedApprovalIds: entry.foldedApprovalIds }
        : {}),
    };
    const payloadJson =
      Object.keys(payloadObj).length > 0 ? JSON.stringify(payloadObj) : null;
    const decider =
      entry.decider ?? (entry.kind === "decision" ? { kind: "session" as const } : undefined);
    const status =
      entry.status ?? (entry.kind === "decision" ? ("active" as const) : undefined);
    return [
      entry.id,
      entry.code ?? null,
      entry.batchId ?? null,
      entry.repoRoot,
      entry.sessionId,
      entry.kind,
      entry.summary,
      entry.detail ?? null,
      payloadJson,
      entry.source,
      entry.resolved ? 1 : 0,
      entry.resolvedChoice ?? null,
      entry.resolvedNote ?? null,
      entry.createdAt,
      entry.resolvedAt ?? null,
      entry.eventKey ?? null,
      decider?.kind ?? null,
      decider?.id ?? null,
      decider?.label ?? null,
      entry.reversible === true ? 1 : entry.reversible === false ? 0 : null,
      entry.irreversibleReason ?? null,
      status ?? null,
      entry.reversesId ?? null,
      entry.reversedById ?? null,
      entry.delivery?.state ?? null,
      entry.delivery?.attempts ?? null,
      entry.delivery?.error ?? null,
      entry.delivery?.sessionId ?? null,
      entry.delivery?.updatedAt ?? null,
      entry.seenAt ?? null,
    ];
  }

  async upsertState(record: UnattendedStateRecord): Promise<void> {
    this.upsertStateStmt.run(
      record.scope,
      record.batchId ?? null,
      record.repoRoot ?? null,
      record.on ? 1 : 0,
      record.note ?? null,
      record.alert ?? null,
      record.startedAt ?? null,
      record.autoContinueCount,
      record.noToolTurns,
      record.updatedAt,
    );
  }

  async getState(scope: string): Promise<UnattendedStateRecord | undefined> {
    const row = this.getStateStmt.get(scope);
    return row ? this.mapStateRow(row) : undefined;
  }

  async listStates(): Promise<readonly UnattendedStateRecord[]> {
    return this.listStatesStmt.all().map((r) => this.mapStateRow(r));
  }

  async deleteState(scope: string): Promise<boolean> {
    return this.deleteStateStmt.run(scope).changes > 0;
  }

  async insertLedger(entry: UnattendedLedgerEntry): Promise<UnattendedLedgerEntry> {
    this.insertLedgerStmt.run(...this.buildInsertParams(entry));
    return entry;
  }

  async insertLedgerIfAbsentByEventKey(
    entry: UnattendedLedgerEntry,
  ): Promise<{ readonly entry: UnattendedLedgerEntry; readonly inserted: boolean }> {
    if (!entry.eventKey) {
      await this.insertLedger(entry);
      return { entry, inserted: true };
    }
    const res = this.insertLedgerIgnoreStmt.run(...this.buildInsertParams(entry));
    if (res.changes > 0) {
      return { entry, inserted: true };
    }
    const existing = this.getLedgerByEventKeyStmt.get(entry.eventKey);
    if (existing) {
      return { entry: this.mapLedgerRow(existing), inserted: false };
    }
    // Primary key collision (should not happen with UUIDs)
    const byId = this.getLedgerStmt.get(entry.id);
    if (byId) {
      return { entry: this.mapLedgerRow(byId), inserted: false };
    }
    this.insertLedgerStmt.run(...this.buildInsertParams(entry));
    return { entry, inserted: true };
  }

  async getLedgerByEventKey(
    eventKey: string,
  ): Promise<UnattendedLedgerEntry | undefined> {
    const row = this.getLedgerByEventKeyStmt.get(eventKey);
    return row ? this.mapLedgerRow(row) : undefined;
  }

  async enrichDecisionByEventKey(
    eventKey: string,
    patch: UnattendedDecisionEnrichPatch,
  ): Promise<UnattendedLedgerEntry | undefined> {
    const row = this.getLedgerByEventKeyStmt.get(eventKey);
    if (!row || row.kind !== "decision") return undefined;
    let payload: Record<string, unknown> = {};
    if (typeof row.payload_json === "string" && row.payload_json.length > 0) {
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        payload = {};
      }
    }
    if (patch.basis !== undefined) {
      payload.basis = patch.basis;
    }
    const nextDetail =
      patch.detail !== undefined
        ? patch.detail
        : typeof row.detail === "string"
          ? row.detail
          : null;
    // Only allow tightening reversibility to false; never loosen false -> true.
    let nextReversible: number | null =
      row.reversible === 1 ? 1 : row.reversible === 0 ? 0 : null;
    let nextIrreversibleReason: string | null =
      typeof row.irreversible_reason === "string" ? row.irreversible_reason : null;
    if (patch.reversible === false) {
      nextReversible = 0;
      if (patch.irreversibleReason?.trim()) {
        nextIrreversibleReason = patch.irreversibleReason.trim();
      } else if (!nextIrreversibleReason) {
        nextIrreversibleReason = "决策已标记为不可撤回";
      }
    }
    this.db
      .prepare(
        `UPDATE unattended_ledger
         SET detail = ?, payload_json = ?, reversible = ?, irreversible_reason = ?
         WHERE id = ?`,
      )
      .run(
        nextDetail,
        Object.keys(payload).length > 0 ? JSON.stringify(payload) : null,
        nextReversible,
        nextIrreversibleReason,
        String(row.id),
      );
    const updated = this.getLedgerStmt.get(String(row.id));
    return updated ? this.mapLedgerRow(updated) : undefined;
  }

  async reverseDecisionAtomic(
    originalId: string,
    nextStatus: "reversed" | "withdrawn",
    reversalEntry: UnattendedLedgerEntry,
    seenAt = Date.now(),
  ): Promise<UnattendedReverseAtomicResult> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const origRow = this.getLedgerStmt.get(originalId);
      if (!origRow) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "not_found" };
      }
      const original = this.mapLedgerRow(origRow);
      if (original.kind !== "decision") {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "not_decision", entry: original };
      }
      if (original.reversible === false) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "irreversible", entry: original };
      }
      const cas = this.db
        .prepare(
          `UPDATE unattended_ledger
           SET status = ?, reversed_by_id = ?, seen_at = COALESCE(seen_at, ?)
           WHERE id = ?
             AND kind = 'decision'
             AND COALESCE(status, 'active') = 'active'`,
        )
        .run(nextStatus, reversalEntry.id, seenAt, originalId);
      if (cas.changes !== 1) {
        const latest = this.getLedgerStmt.get(originalId);
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          reason: "already_reversed",
          entry: latest ? this.mapLedgerRow(latest) : original,
        };
      }
      this.insertLedgerStmt.run(...this.buildInsertParams(reversalEntry));
      const updatedOrig = this.getLedgerStmt.get(originalId);
      const insertedRev = this.getLedgerStmt.get(reversalEntry.id);
      this.db.exec("COMMIT");
      return {
        ok: true,
        original: updatedOrig ? this.mapLedgerRow(updatedOrig) : original,
        reversal: insertedRev ? this.mapLedgerRow(insertedRev) : reversalEntry,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction already aborted
      }
      throw err;
    }
  }

  async claimDeliveryAttempt(
    id: string,
    updatedAt = Date.now(),
  ): Promise<{ readonly claimed: boolean; readonly entry?: UnattendedLedgerEntry }> {
    const res = this.db
      .prepare(
        `UPDATE unattended_ledger
         SET delivery_state = 'pending',
             delivery_attempts = COALESCE(delivery_attempts, 0) + 1,
             delivery_error = NULL,
             delivery_updated_at = ?
         WHERE id = ?
           AND delivery_state = 'undelivered'
           AND COALESCE(status, 'active') = 'active'`,
      )
      .run(updatedAt, id);
    const row = this.getLedgerStmt.get(id);
    return {
      claimed: res.changes === 1,
      ...(row ? { entry: this.mapLedgerRow(row) } : {}),
    };
  }

  async updateDeliveryState(
    id: string,
    state: UnattendedDeliveryState,
    opts?: {
      readonly error?: string;
      readonly sessionId?: string;
      readonly updatedAt?: number;
    },
  ): Promise<UnattendedLedgerEntry | undefined> {
    const updatedAt = opts?.updatedAt ?? Date.now();
    this.db
      .prepare(
        `UPDATE unattended_ledger
         SET delivery_state = ?,
             delivery_error = ?,
             delivery_session_id = COALESCE(?, delivery_session_id),
             delivery_updated_at = ?
         WHERE id = ?`,
      )
      .run(
        state,
        state === "delivered" ? null : (opts?.error ?? null),
        opts?.sessionId ?? null,
        updatedAt,
        id,
      );
    const row = this.getLedgerStmt.get(id);
    return row ? this.mapLedgerRow(row) : undefined;
  }

  async markPendingDeliveriesUndelivered(
    error: string,
    updatedAt = Date.now(),
  ): Promise<number> {
    return this.db
      .prepare(
        `UPDATE unattended_ledger
         SET delivery_state = 'undelivered',
             delivery_error = COALESCE(delivery_error, ?),
             delivery_updated_at = ?
         WHERE delivery_state = 'pending'`,
      )
      .run(error, updatedAt).changes;
  }

  async markDecisionsSeen(
    filter: UnattendedDecisionSeenFilter,
    seenAt = Date.now(),
  ): Promise<{ readonly updatedCount: number; readonly updatedIds: readonly string[] }> {
    const clauses: string[] = ["kind = 'decision'", "seen_at IS NULL"];
    const params: SqlParam[] = [];
    if (filter.ids && filter.ids.length > 0) {
      const placeholders = filter.ids.map(() => "?").join(", ");
      clauses.push(`id IN (${placeholders})`);
      params.push(...filter.ids);
    }
    if (filter.repoRoot) {
      clauses.push("repo_root = ?");
      params.push(filter.repoRoot);
    }
    if (filter.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.deciderKind) {
      clauses.push("COALESCE(decider_kind, 'session') = ?");
      params.push(filter.deciderKind);
    }
    if (filter.status) {
      clauses.push("COALESCE(status, 'active') = ?");
      params.push(filter.status);
    }
    const whereSql = clauses.join(" AND ");
    const matching = this.db
      .prepare(`SELECT id FROM unattended_ledger WHERE ${whereSql}`)
      .all(...params)
      .map((r) => String(r.id));
    if (matching.length === 0) {
      return { updatedCount: 0, updatedIds: [] };
    }
    const ph = matching.map(() => "?").join(", ");
    this.db
      .prepare(`UPDATE unattended_ledger SET seen_at = ? WHERE id IN (${ph}) AND seen_at IS NULL`)
      .run(seenAt, ...matching);
    return { updatedCount: matching.length, updatedIds: matching };
  }

  async getLedger(id: string): Promise<UnattendedLedgerEntry | undefined> {
    const row = this.getLedgerStmt.get(id);
    return row ? this.mapLedgerRow(row) : undefined;
  }

  async updateLedgerOccurrences(
    id: string,
    occurrences: number,
    patch?: UnattendedLedgerFoldPatch,
  ): Promise<boolean> {
    const row = this.getLedgerStmt.get(id);
    if (!row) return false;
    let payload: Record<string, unknown> = {};
    if (typeof row.payload_json === "string" && row.payload_json.length > 0) {
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        payload = {};
      }
    }
    payload.occurrences = occurrences;
    if (patch?.point !== undefined) payload.point = patch.point;
    if (patch?.question !== undefined) payload.question = patch.question;
    if (patch?.resume !== undefined) payload.resume = patch.resume;
    if (patch?.scene !== undefined) payload.scene = patch.scene;
    if (patch?.inputFingerprint !== undefined) {
      payload.inputFingerprint = patch.inputFingerprint;
    }
    if (patch?.toolName !== undefined) payload.toolName = patch.toolName;
    if (patch?.foldedApprovalIds !== undefined) {
      payload.foldedApprovalIds = patch.foldedApprovalIds;
    }
    const nextSummary =
      patch?.summary ?? (typeof row.summary === "string" ? row.summary : "");
    const nextDetail =
      patch?.detail !== undefined
        ? patch.detail
        : typeof row.detail === "string"
          ? row.detail
          : null;
    const sql = patch?.clearSeenAt
      ? "UPDATE unattended_ledger SET summary = ?, detail = ?, payload_json = ?, seen_at = NULL WHERE id = ?"
      : "UPDATE unattended_ledger SET summary = ?, detail = ?, payload_json = ? WHERE id = ?";
    const res = this.db
      .prepare(sql)
      .run(nextSummary, nextDetail, JSON.stringify(payload), id);
    return res.changes > 0;
  }

  async listLedger(
    query?: UnattendedLedgerQuery,
  ): Promise<readonly UnattendedLedgerEntry[]> {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (query?.repoRoot) {
      clauses.push("repo_root = ?");
      params.push(query.repoRoot);
    }
    if (query?.sessionId) {
      clauses.push("session_id = ?");
      params.push(query.sessionId);
    }
    if (query?.batchId) {
      clauses.push("batch_id = ?");
      params.push(query.batchId);
    }
    if (query?.kind) {
      clauses.push("kind = ?");
      params.push(query.kind);
    }
    if (!query?.includeResolved) {
      clauses.push("resolved = 0");
    }
    if (query?.deciderKind) {
      clauses.push("COALESCE(decider_kind, 'session') = ?");
      params.push(query.deciderKind);
    }
    if (query?.status) {
      clauses.push("COALESCE(status, 'active') = ?");
      params.push(query.status);
    }
    if (query?.unseenOnly) {
      clauses.push("seen_at IS NULL");
    }
    let sql = "SELECT * FROM unattended_ledger";
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }
    sql += " ORDER BY created_at ASC, id ASC";
    return this.db.prepare(sql).all(...params).map((r) => this.mapLedgerRow(r));
  }

  async resolveLedger(
    id: string,
    note?: string,
    resolvedAt = Date.now(),
    choice?: string,
  ): Promise<boolean> {
    return (
      this.resolveLedgerStmt.run(choice ?? null, note ?? null, resolvedAt, id)
        .changes > 0
    );
  }

  async clearLedgerForRepo(
    repoRoot: string,
    options?: UnattendedClearLedgerOptions,
  ): Promise<number> {
    if (options?.force === true) {
      return this.forceClearRepoStmt.run(repoRoot).changes;
    }
    return this.protectedClearRepoStmt.run(repoRoot, repoRoot).changes;
  }
}

class SqliteAutomationStore implements AutomationStore {
  private readonly db: LowLevelDatabase;
  private readonly upsertStmt: LowLevelStatement;
  private readonly getStmt: LowLevelStatement;
  private readonly deleteStmt: LowLevelStatement;
  private readonly deleteRunsByAutoStmt: LowLevelStatement;
  private readonly deleteSeenByAutoStmt: LowLevelStatement;
  private readonly deleteTokenDaysByAutoStmt: LowLevelStatement;
  private readonly upsertRunStmt: LowLevelStatement;
  private readonly getRunStmt: LowLevelStatement;
  private readonly hasSeenStmt: LowLevelStatement;
  private readonly listSeenStmt: LowLevelStatement;
  private readonly markSeenStmt: LowLevelStatement;
  private readonly deleteSeenOneStmt: LowLevelStatement;
  private readonly addDailyTokensStmt: LowLevelStatement;
  private readonly getDailyTokensStmt: LowLevelStatement;
  private readonly listDailyTokensStmt: LowLevelStatement;

  constructor(db: LowLevelDatabase) {
    this.db = db;
    this.upsertStmt = db.prepare(
      `INSERT INTO automations (
         id, name, description, scope_kind, project_id, cwd, enabled,
         trigger_json, source_json, action_json, policy_json, state_json,
         metadata_json, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         scope_kind = excluded.scope_kind,
         project_id = excluded.project_id,
         cwd = excluded.cwd,
         enabled = excluded.enabled,
         trigger_json = excluded.trigger_json,
         source_json = excluded.source_json,
         action_json = excluded.action_json,
         policy_json = excluded.policy_json,
         state_json = excluded.state_json,
         metadata_json = excluded.metadata_json,
         updated_at = excluded.updated_at`,
    );
    this.getStmt = db.prepare(`SELECT * FROM automations WHERE id = ?`);
    this.deleteStmt = db.prepare(`DELETE FROM automations WHERE id = ?`);
    this.deleteRunsByAutoStmt = db.prepare(
      `DELETE FROM automation_runs WHERE automation_id = ?`,
    );
    this.deleteSeenByAutoStmt = db.prepare(
      `DELETE FROM automation_seen WHERE automation_id = ?`,
    );
    this.deleteTokenDaysByAutoStmt = db.prepare(
      `DELETE FROM automation_token_days WHERE automation_id = ?`,
    );
    this.upsertRunStmt = db.prepare(
      `INSERT INTO automation_runs (
         id, automation_id, trigger, status, skip_reason, skip_count,
         started_at, finished_at, items_json, session_ids_json,
         tokens, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, error
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         skip_reason = excluded.skip_reason,
         skip_count = excluded.skip_count,
         finished_at = excluded.finished_at,
         items_json = excluded.items_json,
         session_ids_json = excluded.session_ids_json,
         tokens = excluded.tokens,
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         cache_read_tokens = excluded.cache_read_tokens,
         cache_write_tokens = excluded.cache_write_tokens,
         error = excluded.error`,
    );
    this.getRunStmt = db.prepare(`SELECT * FROM automation_runs WHERE id = ?`);
    this.hasSeenStmt = db.prepare(
      `SELECT 1 AS found FROM automation_seen WHERE automation_id = ? AND item_key = ?`,
    );
    this.listSeenStmt = db.prepare(
      `SELECT automation_id, item_key, first_seen_at, run_id, status
       FROM automation_seen
       WHERE automation_id = ?
       ORDER BY first_seen_at DESC, item_key ASC`,
    );
    this.markSeenStmt = db.prepare(
      `INSERT INTO automation_seen (automation_id, item_key, first_seen_at, run_id, status)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(automation_id, item_key) DO UPDATE SET
         run_id = excluded.run_id,
         status = excluded.status`,
    );
    this.deleteSeenOneStmt = db.prepare(
      `DELETE FROM automation_seen WHERE automation_id = ? AND item_key = ?`,
    );
    this.addDailyTokensStmt = db.prepare(
      `INSERT INTO automation_token_days (
         automation_id, day, tokens, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
       )
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(automation_id, day) DO UPDATE SET
         tokens = automation_token_days.tokens + excluded.tokens,
         input_tokens = automation_token_days.input_tokens + excluded.input_tokens,
         output_tokens = automation_token_days.output_tokens + excluded.output_tokens,
         cache_read_tokens = automation_token_days.cache_read_tokens + excluded.cache_read_tokens,
         cache_write_tokens = automation_token_days.cache_write_tokens + excluded.cache_write_tokens`,
    );
    this.getDailyTokensStmt = db.prepare(
      `SELECT tokens, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
       FROM automation_token_days WHERE automation_id = ? AND day = ?`,
    );
    this.listDailyTokensStmt = db.prepare(
      `SELECT automation_id, tokens, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
       FROM automation_token_days WHERE day = ?`,
    );
  }

  private mapAutomation(row: Record<string, unknown>): AutomationRecord {
    const scopeKind = String(row.scope_kind);
    const scope: AutomationScope =
      scopeKind === "project" &&
      typeof row.project_id === "string" &&
      typeof row.cwd === "string"
        ? { kind: "project", projectId: row.project_id, cwd: row.cwd }
        : { kind: "global" };
    const trigger = JSON.parse(String(row.trigger_json)) as AutomationTrigger;
    const source =
      typeof row.source_json === "string" && row.source_json.length > 0
        ? (JSON.parse(row.source_json) as AutomationSourceRef)
        : undefined;
    const action = JSON.parse(String(row.action_json)) as AutomationAction;
    const policy = JSON.parse(String(row.policy_json)) as AutomationPolicy;
    const state = JSON.parse(String(row.state_json)) as AutomationState;
    const metadata =
      typeof row.metadata_json === "string" && row.metadata_json.length > 0
        ? (JSON.parse(row.metadata_json) as AutomationMetadata)
        : undefined;
    return {
      id: String(row.id),
      name: String(row.name),
      ...(typeof row.description === "string"
        ? { description: row.description }
        : {}),
      scope,
      enabled: Number(row.enabled) !== 0,
      trigger,
      ...(source ? { source } : {}),
      action,
      policy,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      state,
      ...(metadata ? { metadata } : {}),
    };
  }

  private mapRun(row: Record<string, unknown>): AutomationRunRecord {
    const items =
      typeof row.items_json === "string"
        ? (JSON.parse(row.items_json) as AutomationRunItem[])
        : [];
    const sessionIds =
      typeof row.session_ids_json === "string"
        ? (JSON.parse(row.session_ids_json) as string[])
        : [];
    return {
      id: String(row.id),
      automationId: String(row.automation_id),
      trigger: String(row.trigger) as AutomationRunTrigger,
      status: String(row.status) as AutomationRunStatus,
      ...(typeof row.skip_reason === "string"
        ? { skipReason: row.skip_reason as AutomationSkipReason }
        : {}),
      ...(typeof row.skip_count === "number"
        ? { skipCount: Number(row.skip_count) }
        : {}),
      startedAt: Number(row.started_at),
      ...(typeof row.finished_at === "number"
        ? { finishedAt: Number(row.finished_at) }
        : {}),
      items,
      sessionIds,
      ...(typeof row.tokens === "number" && Number.isFinite(row.tokens)
        ? { tokens: Number(row.tokens) }
        : {}),
      ...(typeof row.input_tokens === "number" && Number.isFinite(row.input_tokens)
        ? { inputTokens: Number(row.input_tokens) }
        : {}),
      ...(typeof row.output_tokens === "number" && Number.isFinite(row.output_tokens)
        ? { outputTokens: Number(row.output_tokens) }
        : {}),
      ...(typeof row.cache_read_tokens === "number" &&
      Number.isFinite(row.cache_read_tokens)
        ? { cacheReadTokens: Number(row.cache_read_tokens) }
        : {}),
      ...(typeof row.cache_write_tokens === "number" &&
      Number.isFinite(row.cache_write_tokens)
        ? { cacheWriteTokens: Number(row.cache_write_tokens) }
        : {}),
      ...(typeof row.error === "string" ? { error: row.error } : {}),
    };
  }

  async upsert(record: AutomationRecord): Promise<void> {
    this.upsertStmt.run(
      record.id,
      record.name,
      record.description ?? null,
      record.scope.kind,
      record.scope.kind === "project" ? record.scope.projectId : null,
      record.scope.kind === "project" ? record.scope.cwd : null,
      record.enabled ? 1 : 0,
      JSON.stringify(record.trigger),
      record.source ? JSON.stringify(record.source) : null,
      JSON.stringify(record.action),
      JSON.stringify(record.policy),
      JSON.stringify(record.state),
      record.metadata ? JSON.stringify(record.metadata) : null,
      record.createdAt,
      record.updatedAt,
    );
  }

  async get(id: string): Promise<AutomationRecord | undefined> {
    const row = this.getStmt.get(id);
    return row ? this.mapAutomation(row) : undefined;
  }

  async list(query?: AutomationQuery): Promise<readonly AutomationRecord[]> {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (query?.projectId !== undefined) {
      clauses.push("project_id = ?");
      params.push(query.projectId);
    }
    if (query?.enabled !== undefined) {
      clauses.push("enabled = ?");
      params.push(query.enabled ? 1 : 0);
    }
    let sql = "SELECT * FROM automations";
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }
    sql += " ORDER BY created_at ASC, id ASC";
    return this.db
      .prepare(sql)
      .all(...params)
      .map((row) => this.mapAutomation(row));
  }

  async delete(id: string): Promise<boolean> {
    this.db.exec("BEGIN");
    try {
      this.deleteRunsByAutoStmt.run(id);
      this.deleteSeenByAutoStmt.run(id);
      this.deleteTokenDaysByAutoStmt.run(id);
      const res = this.deleteStmt.run(id);
      this.db.exec("COMMIT");
      return res.changes > 0;
    } catch (err) {
      safeRollbackTransaction(this.db);
      throw err;
    }
  }

  async upsertRun(run: AutomationRunRecord): Promise<void> {
    this.upsertRunStmt.run(
      run.id,
      run.automationId,
      run.trigger,
      run.status,
      run.skipReason ?? null,
      run.skipCount ?? null,
      run.startedAt,
      run.finishedAt ?? null,
      JSON.stringify(run.items),
      JSON.stringify(run.sessionIds),
      Math.max(0, Math.floor(run.tokens ?? 0)),
      Math.max(0, Math.floor(run.inputTokens ?? 0)),
      Math.max(0, Math.floor(run.outputTokens ?? 0)),
      Math.max(0, Math.floor(run.cacheReadTokens ?? 0)),
      Math.max(0, Math.floor(run.cacheWriteTokens ?? 0)),
      run.error ?? null,
    );
  }

  async getRun(runId: string): Promise<AutomationRunRecord | undefined> {
    const row = this.getRunStmt.get(runId);
    return row ? this.mapRun(row) : undefined;
  }

  async listRuns(
    automationId: string,
    options?: { readonly limit?: number },
  ): Promise<readonly AutomationRunRecord[]> {
    const limit =
      options?.limit !== undefined && options.limit > 0
        ? Math.floor(options.limit)
        : 50;
    const rows = this.db
      .prepare(
        `SELECT * FROM automation_runs
         WHERE automation_id = ?
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
      )
      .all(automationId, limit);
    return rows.map((row) => this.mapRun(row));
  }

  async pruneRuns(automationId: string, keepCount: number): Promise<number> {
    const keep = Math.max(0, Math.floor(keepCount));
    const res = this.db
      .prepare(
        `DELETE FROM automation_runs
         WHERE automation_id = ?
           AND id NOT IN (
             SELECT id FROM automation_runs
             WHERE automation_id = ?
             ORDER BY started_at DESC, id DESC
             LIMIT ?
           )`,
      )
      .run(automationId, automationId, keep);
    return res.changes;
  }

  async countRunsSince(
    automationId: string,
    sinceMs: number,
    statuses?: readonly AutomationRunStatus[],
    excludeTriggers?: readonly AutomationRunTrigger[],
  ): Promise<number> {
    const params: SqlParam[] = [automationId, sinceMs];
    let sql =
      "SELECT COUNT(*) AS cnt FROM automation_runs WHERE automation_id = ? AND started_at >= ?";
    if (statuses && statuses.length > 0) {
      const placeholders = statuses.map(() => "?").join(", ");
      sql += ` AND status IN (${placeholders})`;
      for (const s of statuses) {
        params.push(s);
      }
    }
    if (excludeTriggers && excludeTriggers.length > 0) {
      const placeholders = excludeTriggers.map(() => "?").join(", ");
      sql += ` AND trigger NOT IN (${placeholders})`;
      for (const t of excludeTriggers) {
        params.push(t);
      }
    }
    const row = this.db.prepare(sql).get(...params);
    return row ? Number(row.cnt) : 0;
  }

  async hasSeen(automationId: string, itemKey: string): Promise<boolean> {
    const row = this.hasSeenStmt.get(automationId, itemKey);
    return Boolean(row);
  }

  async listSeen(automationId: string): Promise<readonly AutomationSeenRecord[]> {
    return this.listSeenStmt.all(automationId).map((row) => ({
      automationId: String(row.automation_id),
      itemKey: String(row.item_key),
      firstSeenAt: Number(row.first_seen_at),
      ...(typeof row.run_id === "string" ? { runId: row.run_id } : {}),
      status: String(row.status) as AutomationSeenStatus,
    }));
  }

  async markSeen(record: AutomationSeenRecord): Promise<void> {
    this.markSeenStmt.run(
      record.automationId,
      record.itemKey,
      record.firstSeenAt,
      record.runId ?? null,
      record.status,
    );
  }

  async deleteSeen(automationId: string, itemKey?: string): Promise<number> {
    if (itemKey !== undefined) {
      return this.deleteSeenOneStmt.run(automationId, itemKey).changes;
    }
    return this.deleteSeenByAutoStmt.run(automationId).changes;
  }

  async addDailyTokens(
    automationId: string,
    day: string,
    deltaTokens: number,
    breakdown?: Partial<AutomationTokenBreakdown>,
  ): Promise<number> {
    const delta = Math.max(0, Math.floor(deltaTokens));
    const inputDelta = Math.max(0, Math.floor(breakdown?.inputTokens ?? 0));
    const outputDelta = Math.max(0, Math.floor(breakdown?.outputTokens ?? 0));
    const cacheReadDelta = Math.max(0, Math.floor(breakdown?.cacheReadTokens ?? 0));
    const cacheWriteDelta = Math.max(0, Math.floor(breakdown?.cacheWriteTokens ?? 0));
    if (
      delta > 0 ||
      inputDelta > 0 ||
      outputDelta > 0 ||
      cacheReadDelta > 0 ||
      cacheWriteDelta > 0
    ) {
      this.addDailyTokensStmt.run(
        automationId,
        day,
        delta,
        inputDelta,
        outputDelta,
        cacheReadDelta,
        cacheWriteDelta,
      );
    }
    return this.getDailyTokens(automationId, day);
  }

  async getDailyTokens(automationId: string, day: string): Promise<number> {
    const row = this.getDailyTokensStmt.get(automationId, day);
    return row ? Number(row.tokens) : 0;
  }

  async listDailyTokens(day: string): Promise<Readonly<Record<string, number>>> {
    const out: Record<string, number> = {};
    for (const row of this.listDailyTokensStmt.all(day)) {
      out[String(row.automation_id)] = Number(row.tokens);
    }
    return out;
  }

  async getDailyTokenUsage(
    automationId: string,
    day: string,
  ): Promise<AutomationDailyTokenUsage> {
    const row = this.getDailyTokensStmt.get(automationId, day);
    if (!row) {
      return {
        tokens: 0,
        breakdown: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
    }
    return {
      tokens: Number(row.tokens ?? 0),
      breakdown: {
        inputTokens: Number(row.input_tokens ?? 0),
        outputTokens: Number(row.output_tokens ?? 0),
        cacheReadTokens: Number(row.cache_read_tokens ?? 0),
        cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
      },
    };
  }

  async listDailyTokenUsage(
    day: string,
  ): Promise<Readonly<Record<string, AutomationDailyTokenUsage>>> {
    const out: Record<string, AutomationDailyTokenUsage> = {};
    for (const row of this.listDailyTokensStmt.all(day)) {
      out[String(row.automation_id)] = {
        tokens: Number(row.tokens ?? 0),
        breakdown: {
          inputTokens: Number(row.input_tokens ?? 0),
          outputTokens: Number(row.output_tokens ?? 0),
          cacheReadTokens: Number(row.cache_read_tokens ?? 0),
          cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
        },
      };
    }
    return out;
  }
}

class SqliteDeviceStore implements DeviceStore {
  private readonly upsertStmt: LowLevelStatement;
  private readonly getStmt: LowLevelStatement;
  private readonly getByHashStmt: LowLevelStatement;
  private readonly listAllStmt: LowLevelStatement;
  private readonly listActiveStmt: LowLevelStatement;
  private readonly touchStmt: LowLevelStatement;
  private readonly revokeStmt: LowLevelStatement;
  private readonly deleteStmt: LowLevelStatement;

  constructor(db: LowLevelDatabase) {
    this.upsertStmt = db.prepare(`
      INSERT INTO devices (
        id, name, platform, token_hash, scopes, push_token, apns_env, created_at, last_seen_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        platform = excluded.platform,
        token_hash = excluded.token_hash,
        scopes = excluded.scopes,
        push_token = excluded.push_token,
        apns_env = excluded.apns_env,
        last_seen_at = excluded.last_seen_at,
        revoked_at = excluded.revoked_at
    `);
    this.getStmt = db.prepare("SELECT * FROM devices WHERE id = ?");
    this.getByHashStmt = db.prepare("SELECT * FROM devices WHERE token_hash = ?");
    this.listAllStmt = db.prepare(
      "SELECT * FROM devices ORDER BY (revoked_at IS NOT NULL) ASC, last_seen_at DESC, created_at DESC",
    );
    this.listActiveStmt = db.prepare(
      "SELECT * FROM devices WHERE revoked_at IS NULL ORDER BY last_seen_at DESC, created_at DESC",
    );
    this.touchStmt = db.prepare(
      "UPDATE devices SET last_seen_at = ? WHERE id = ?",
    );
    this.revokeStmt = db.prepare(
      "UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    );
    this.deleteStmt = db.prepare("DELETE FROM devices WHERE id = ?");
  }

  private mapRow(row: Record<string, unknown>): DeviceRecord {
    const apnsRaw =
      typeof row.apns_env === "string" && row.apns_env.length > 0
        ? (row.apns_env as StoredDeviceApnsEnv)
        : undefined;
    const pushRaw =
      typeof row.push_token === "string" && row.push_token.length > 0
        ? row.push_token
        : undefined;
    const revokedRaw =
      typeof row.revoked_at === "number" ? Number(row.revoked_at) : undefined;
    return {
      id: String(row.id),
      name: String(row.name),
      platform: String(row.platform) as StoredDevicePlatform,
      tokenHash: String(row.token_hash),
      scopes: (
        row.scopes === "full"
          ? "full"
          : row.scopes === "browser-control"
            ? "browser-control"
            : "operate"
      ) as StoredDeviceScopeTier,
      ...(pushRaw ? { pushToken: pushRaw } : {}),
      ...(apnsRaw ? { apnsEnv: apnsRaw } : {}),
      createdAt: Number(row.created_at),
      lastSeenAt: Number(row.last_seen_at),
      ...(revokedRaw !== undefined ? { revokedAt: revokedRaw } : {}),
    };
  }

  async upsert(record: DeviceRecord): Promise<void> {
    this.upsertStmt.run(
      record.id,
      record.name,
      record.platform,
      record.tokenHash,
      record.scopes,
      record.pushToken ?? null,
      record.apnsEnv ?? null,
      record.createdAt,
      record.lastSeenAt,
      record.revokedAt ?? null,
    );
  }

  async get(id: string): Promise<DeviceRecord | undefined> {
    const row = this.getStmt.get(id);
    return row ? this.mapRow(row) : undefined;
  }

  async getByTokenHash(tokenHash: string): Promise<DeviceRecord | undefined> {
    const row = this.getByHashStmt.get(tokenHash);
    return row ? this.mapRow(row) : undefined;
  }

  async list(query?: DeviceQuery): Promise<readonly DeviceRecord[]> {
    const rows = query?.includeRevoked
      ? this.listAllStmt.all()
      : this.listActiveStmt.all();
    const mapped = rows.map((r) => this.mapRow(r));
    if (query?.withPushTokenOnly) {
      return mapped.filter((d) => Boolean(d.pushToken));
    }
    return mapped;
  }

  async touchLastSeen(id: string, timestamp: number): Promise<void> {
    this.touchStmt.run(timestamp, id);
  }

  async revoke(id: string, revokedAt: number): Promise<boolean> {
    const res = this.revokeStmt.run(revokedAt, id);
    return res.changes > 0;
  }

  async delete(id: string): Promise<boolean> {
    const res = this.deleteStmt.run(id);
    return res.changes > 0;
  }
}

class SqliteSecretaryStore implements SecretaryStore {
  private readonly db: LowLevelDatabase;
  private readonly insertProposalStmt: LowLevelStatement;
  private readonly getProposalStmt: LowLevelStatement;
  private readonly getProposalByDedupeKeyStmt: LowLevelStatement;
  private readonly getProposalByResultSessionIdStmt: LowLevelStatement;
  private readonly transitionProposalStmt: LowLevelStatement;
  private readonly upsertDispatchStmt: LowLevelStatement;
  private readonly getDispatchStmt: LowLevelStatement;
  private readonly deleteDispatchStmt: LowLevelStatement;
  private readonly upsertGrantStmt: LowLevelStatement;
  private readonly getGrantStmt: LowLevelStatement;
  private readonly deleteGrantStmt: LowLevelStatement;
  private readonly insertAuditStmt: LowLevelStatement;

  constructor(db: LowLevelDatabase) {
    this.db = db;
    this.insertProposalStmt = db.prepare(`
      INSERT INTO secretary_proposals (
        id, secretary_id, kind, payload_json, status, origin_session_id,
        external_dedupe_key, external_submitter_key, created_at, decided_at, result_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.getProposalStmt = db.prepare(
      "SELECT * FROM secretary_proposals WHERE id = ?",
    );
    this.getProposalByDedupeKeyStmt = db.prepare(
      "SELECT * FROM secretary_proposals WHERE external_dedupe_key = ? LIMIT 1",
    );
    this.getProposalByResultSessionIdStmt = db.prepare(
      "SELECT * FROM secretary_proposals WHERE json_extract(result_json, '$.sessionId') = ? ORDER BY created_at DESC LIMIT 1",
    );
    this.transitionProposalStmt = db.prepare(`
      UPDATE secretary_proposals
      SET status = ?,
          decided_at = COALESCE(?, decided_at),
          result_json = COALESCE(?, result_json)
      WHERE id = ? AND status = ?
    `);
    this.upsertDispatchStmt = db.prepare(`
      INSERT INTO secretary_dispatches (
        session_id, secretary_id, origin, origin_session_id, project_id, project_name, cwd,
        goal, auto_continue_count, max_continues, status, last_outcome, last_report_key,
        created_at, updated_at, reported_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        secretary_id = excluded.secretary_id,
        origin = excluded.origin,
        origin_session_id = COALESCE(excluded.origin_session_id, secretary_dispatches.origin_session_id),
        project_id = COALESCE(excluded.project_id, secretary_dispatches.project_id),
        project_name = COALESCE(excluded.project_name, secretary_dispatches.project_name),
        cwd = excluded.cwd,
        goal = excluded.goal,
        auto_continue_count = excluded.auto_continue_count,
        max_continues = excluded.max_continues,
        status = excluded.status,
        last_outcome = excluded.last_outcome,
        last_report_key = excluded.last_report_key,
        updated_at = excluded.updated_at,
        reported_at = excluded.reported_at
    `);
    this.getDispatchStmt = db.prepare(
      "SELECT * FROM secretary_dispatches WHERE session_id = ?",
    );
    this.deleteDispatchStmt = db.prepare(
      "DELETE FROM secretary_dispatches WHERE session_id = ?",
    );
    this.upsertGrantStmt = db.prepare(`
      INSERT INTO secretary_grants (session_id, secretary_id, granted_by, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        secretary_id = excluded.secretary_id,
        granted_by = excluded.granted_by,
        created_at = excluded.created_at
    `);
    this.getGrantStmt = db.prepare(
      "SELECT * FROM secretary_grants WHERE session_id = ?",
    );
    this.deleteGrantStmt = db.prepare(
      "DELETE FROM secretary_grants WHERE session_id = ?",
    );
    this.insertAuditStmt = db.prepare(`
      INSERT INTO secretary_audit (
        id, secretary_id, origin_session_id, action, target_id, status, detail_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  private parseJsonObj(raw: unknown): Readonly<Record<string, unknown>> | undefined {
    if (typeof raw !== "string" || !raw.trim()) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore invalid JSON
    }
    return undefined;
  }

  private mapProposal(row: Record<string, unknown>): SecretaryProposalRecord {
    const origin =
      typeof row.origin_session_id === "string" && row.origin_session_id
        ? row.origin_session_id
        : undefined;
    const externalDedupeKey =
      typeof row.external_dedupe_key === "string" && row.external_dedupe_key
        ? row.external_dedupe_key
        : undefined;
    const externalSubmitterKey =
      typeof row.external_submitter_key === "string" && row.external_submitter_key
        ? row.external_submitter_key
        : undefined;
    const decidedAt =
      typeof row.decided_at === "number" ? Number(row.decided_at) : undefined;
    const result = this.parseJsonObj(row.result_json);
    return {
      id: String(row.id),
      secretaryId: String(row.secretary_id || "default"),
      kind: String(row.kind) as StoredSecretaryProposalKind,
      payload: this.parseJsonObj(row.payload_json) ?? {},
      status: String(row.status) as StoredSecretaryProposalStatus,
      ...(origin ? { originSessionId: origin } : {}),
      ...(externalDedupeKey ? { externalDedupeKey } : {}),
      ...(externalSubmitterKey ? { externalSubmitterKey } : {}),
      createdAt: Number(row.created_at),
      ...(decidedAt !== undefined ? { decidedAt } : {}),
      ...(result ? { result } : {}),
    };
  }

  private mapDispatch(row: Record<string, unknown>): SecretaryDispatchRecord {
    const origin =
      typeof row.origin_session_id === "string" && row.origin_session_id
        ? row.origin_session_id
        : undefined;
    const projectId =
      typeof row.project_id === "string" && row.project_id
        ? row.project_id
        : undefined;
    const projectName =
      typeof row.project_name === "string" && row.project_name
        ? row.project_name
        : undefined;
    const lastOutcome =
      typeof row.last_outcome === "string" && row.last_outcome
        ? row.last_outcome
        : undefined;
    const lastReportKey =
      typeof row.last_report_key === "string" && row.last_report_key
        ? row.last_report_key
        : undefined;
    const reportedAt =
      typeof row.reported_at === "number" ? Number(row.reported_at) : undefined;
    return {
      sessionId: String(row.session_id),
      secretaryId: String(row.secretary_id || "default"),
      origin: String(row.origin) === "grant" ? "grant" : "dispatch",
      ...(origin ? { originSessionId: origin } : {}),
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
      cwd: String(row.cwd),
      goal: String(row.goal),
      autoContinueCount: Number(row.auto_continue_count ?? 0),
      maxContinues: Number(row.max_continues ?? 10),
      status: String(row.status) as StoredSecretaryDispatchStatus,
      ...(lastOutcome ? { lastOutcome } : {}),
      ...(lastReportKey ? { lastReportKey } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      ...(reportedAt !== undefined ? { reportedAt } : {}),
    };
  }

  private mapGrant(row: Record<string, unknown>): SecretaryGrantRecord {
    return {
      sessionId: String(row.session_id),
      secretaryId: String(row.secretary_id || "default"),
      grantedBy: String(row.granted_by),
      createdAt: Number(row.created_at),
    };
  }

  private mapAudit(row: Record<string, unknown>): SecretaryAuditRecord {
    const origin =
      typeof row.origin_session_id === "string" && row.origin_session_id
        ? row.origin_session_id
        : undefined;
    const targetId =
      typeof row.target_id === "string" && row.target_id
        ? row.target_id
        : undefined;
    const detail = this.parseJsonObj(row.detail_json);
    return {
      id: String(row.id),
      secretaryId: String(row.secretary_id || "default"),
      ...(origin ? { originSessionId: origin } : {}),
      action: String(row.action),
      ...(targetId ? { targetId } : {}),
      status: String(row.status),
      ...(detail ? { detail } : {}),
      createdAt: Number(row.created_at),
    };
  }

  async insertProposal(record: SecretaryProposalRecord): Promise<void> {
    this.insertProposalStmt.run(
      record.id,
      record.secretaryId,
      record.kind,
      JSON.stringify(record.payload),
      record.status,
      record.originSessionId ?? null,
      record.externalDedupeKey ?? null,
      record.externalSubmitterKey ?? null,
      record.createdAt,
      record.decidedAt ?? null,
      record.result ? JSON.stringify(record.result) : null,
    );
  }

  async getProposal(id: string): Promise<SecretaryProposalRecord | undefined> {
    const row = this.getProposalStmt.get(id);
    return row ? this.mapProposal(row) : undefined;
  }

  async getProposalByDedupeKey(
    dedupeKey: string,
  ): Promise<SecretaryProposalRecord | undefined> {
    if (!dedupeKey) return undefined;
    const row = this.getProposalByDedupeKeyStmt.get(dedupeKey);
    return row ? this.mapProposal(row) : undefined;
  }

  async countProposalsBySubmitter(
    submitterKey: string,
    options?: {
      readonly status?: StoredSecretaryProposalStatus;
      readonly sinceCreatedAt?: number;
    },
  ): Promise<number> {
    if (!submitterKey) return 0;
    const clauses: string[] = ["external_submitter_key = ?"];
    const params: SqlParam[] = [submitterKey];
    if (options?.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    if (options?.sinceCreatedAt !== undefined) {
      clauses.push("created_at >= ?");
      params.push(options.sinceCreatedAt);
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM secretary_proposals WHERE ${clauses.join(" AND ")}`)
      .get(...params);
    return Number(row?.cnt ?? 0);
  }

  async getProposalByResultSessionId(
    sessionId: string,
  ): Promise<SecretaryProposalRecord | undefined> {
    if (!sessionId) return undefined;
    const row = this.getProposalByResultSessionIdStmt.get(sessionId);
    return row ? this.mapProposal(row) : undefined;
  }

  async listProposals(query?: {
    readonly secretaryId?: string;
    readonly status?: StoredSecretaryProposalStatus;
    readonly limit?: number;
  }): Promise<readonly SecretaryProposalRecord[]> {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (query?.secretaryId) {
      clauses.push("secretary_id = ?");
      params.push(query.secretaryId);
    }
    if (query?.status) {
      clauses.push("status = ?");
      params.push(query.status);
    }
    const limit = Math.max(1, Math.min(500, Math.floor(query?.limit ?? 100)));
    let sql = "SELECT * FROM secretary_proposals";
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }
    sql += " ORDER BY created_at DESC LIMIT ?";
    params.push(limit);
    return this.db.prepare(sql).all(...params).map((r) => this.mapProposal(r));
  }

  async transitionProposalStatus(
    id: string,
    expectedStatus: StoredSecretaryProposalStatus,
    nextStatus: StoredSecretaryProposalStatus,
    patch?: {
      readonly decidedAt?: number;
      readonly result?: Readonly<Record<string, unknown>>;
    },
  ): Promise<boolean> {
    const res = this.transitionProposalStmt.run(
      nextStatus,
      patch?.decidedAt ?? null,
      patch?.result ? JSON.stringify(patch.result) : null,
      id,
      expectedStatus,
    );
    return res.changes > 0;
  }

  async upsertDispatch(record: SecretaryDispatchRecord): Promise<void> {
    this.upsertDispatchStmt.run(
      record.sessionId,
      record.secretaryId,
      record.origin,
      record.originSessionId ?? null,
      record.projectId ?? null,
      record.projectName ?? null,
      record.cwd,
      record.goal,
      record.autoContinueCount,
      record.maxContinues,
      record.status,
      record.lastOutcome ?? null,
      record.lastReportKey ?? null,
      record.createdAt,
      record.updatedAt,
      record.reportedAt ?? null,
    );
  }

  async getDispatch(sessionId: string): Promise<SecretaryDispatchRecord | undefined> {
    const row = this.getDispatchStmt.get(sessionId);
    return row ? this.mapDispatch(row) : undefined;
  }

  async deleteDispatch(sessionId: string): Promise<boolean> {
    const res = this.deleteDispatchStmt.run(sessionId);
    return res.changes > 0;
  }

  async listDispatches(query?: {
    readonly secretaryId?: string;
    readonly status?: StoredSecretaryDispatchStatus;
    readonly limit?: number;
  }): Promise<readonly SecretaryDispatchRecord[]> {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (query?.secretaryId) {
      clauses.push("secretary_id = ?");
      params.push(query.secretaryId);
    }
    if (query?.status) {
      clauses.push("status = ?");
      params.push(query.status);
    }
    const limit = Math.max(1, Math.min(500, Math.floor(query?.limit ?? 100)));
    let sql = "SELECT * FROM secretary_dispatches";
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }
    sql += " ORDER BY updated_at DESC, created_at DESC LIMIT ?";
    params.push(limit);
    return this.db.prepare(sql).all(...params).map((r) => this.mapDispatch(r));
  }

  async upsertGrant(record: SecretaryGrantRecord): Promise<void> {
    this.upsertGrantStmt.run(
      record.sessionId,
      record.secretaryId,
      record.grantedBy,
      record.createdAt,
    );
  }

  async getGrant(sessionId: string): Promise<SecretaryGrantRecord | undefined> {
    const row = this.getGrantStmt.get(sessionId);
    return row ? this.mapGrant(row) : undefined;
  }

  async listGrants(secretaryId?: string): Promise<readonly SecretaryGrantRecord[]> {
    if (secretaryId) {
      return this.db
        .prepare(
          "SELECT * FROM secretary_grants WHERE secretary_id = ? ORDER BY created_at DESC",
        )
        .all(secretaryId)
        .map((r) => this.mapGrant(r));
    }
    return this.db
      .prepare("SELECT * FROM secretary_grants ORDER BY created_at DESC")
      .all()
      .map((r) => this.mapGrant(r));
  }

  async deleteGrant(sessionId: string): Promise<boolean> {
    const res = this.deleteGrantStmt.run(sessionId);
    return res.changes > 0;
  }

  async upsertNote(record: SecretaryNoteRecord): Promise<void> {
    this.db
      .prepare(`
        INSERT INTO secretary_notes (
          id, secretary_id, kind, cwd, project_name, text, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind,
          cwd = excluded.cwd,
          project_name = excluded.project_name,
          text = excluded.text,
          updated_at = excluded.updated_at
      `)
      .run(
        record.id,
        record.secretaryId,
        record.kind,
        record.cwd ?? null,
        record.projectName ?? null,
        record.text,
        record.createdAt,
        record.updatedAt,
      );
  }

  async listNotes(secretaryId: string): Promise<readonly SecretaryNoteRecord[]> {
    return this.db
      .prepare(
        "SELECT * FROM secretary_notes WHERE secretary_id = ? ORDER BY created_at, rowid",
      )
      .all(secretaryId)
      .map((row) => ({
        id: String(row.id),
        secretaryId: String(row.secretary_id),
        kind: row.kind === "task" ? "task" : "requirement",
        ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
        ...(typeof row.project_name === "string" ? { projectName: row.project_name } : {}),
        text: String(row.text),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      }));
  }

  async deleteNote(id: string): Promise<boolean> {
    return this.db.prepare("DELETE FROM secretary_notes WHERE id = ?").run(id).changes > 0;
  }

  async insertAudit(record: SecretaryAuditRecord): Promise<void> {
    this.insertAuditStmt.run(
      record.id,
      record.secretaryId,
      record.originSessionId ?? null,
      record.action,
      record.targetId ?? null,
      record.status,
      record.detail ? JSON.stringify(record.detail) : null,
      record.createdAt,
    );
  }

  async listAudit(query?: {
    readonly secretaryId?: string;
    readonly since?: number;
    readonly limit?: number;
  }): Promise<readonly SecretaryAuditRecord[]> {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (query?.secretaryId) {
      clauses.push("secretary_id = ?");
      params.push(query.secretaryId);
    }
    if (query?.since !== undefined && Number.isFinite(query.since)) {
      clauses.push("created_at >= ?");
      params.push(query.since);
    }
    const limit = Math.max(1, Math.min(500, Math.floor(query?.limit ?? 100)));
    let sql = "SELECT * FROM secretary_audit";
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }
    sql += " ORDER BY created_at DESC LIMIT ?";
    params.push(limit);
    return this.db.prepare(sql).all(...params).map((r) => this.mapAudit(r));
  }
}

function parseAutopilotMode(raw: unknown): AutopilotMode {
  return raw === "rolling" ? "rolling" : "batch";
}

function parseAutopilotStoppedReason(raw: unknown): AutopilotStoppedReason | undefined {
  return raw === "user" ||
    raw === "no_items" ||
    raw === "failure_rate" ||
    raw === "target_reached" ||
    raw === "drained"
    ? raw
    : undefined;
}

function parseAutopilotItemState(raw: unknown): AutopilotItemState {
  switch (raw) {
    case "merged":
    case "completed":
    case "pr_open":
    case "failed":
    case "taken_over":
    case "skipped":
    case "stopped":
    case "running":
      return raw;
    default:
      return "running";
  }
}

interface BackfillEventRow {
  readonly seq: number;
  readonly kind: string;
  readonly batch: number;
  readonly issueId?: string;
  readonly payloadJson?: string;
  readonly createdAt: number;
}

function batchStartedListsIssueRunning(
  payloadJson: string | undefined,
  issueId: string,
): boolean {
  if (!payloadJson) return false;
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const items = (parsed as { items?: unknown }).items;
    if (!Array.isArray(items)) return false;
    return items.some(
      (entry) =>
        Boolean(entry) &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        (entry as { issueId?: unknown }).issueId === issueId &&
        (entry as { state?: unknown }).state === "running",
    );
  } catch {
    return false;
  }
}

function parseAutopilotTimeline(raw: unknown): Pick<AutopilotItemRecord, "timeline"> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const timeline = parsed.filter(
      (entry): entry is NonNullable<AutopilotItemRecord["timeline"]>[number] =>
        typeof entry?.kind === "string" && typeof entry.at === "number" && entry.at > 0,
    );
    return timeline.length > 0 ? { timeline } : {};
  } catch {
    return {};
  }
}

/**
 * One-time idempotent backfill of `autopilot_items.started_at` from `autopilot_events` (v22).
 * Only considers events belonging to the item's own run segment bounded by `autopilot_stopped`
 * events, leaving ambiguous/unmatched/skipped rows as NULL.
 */
function backfillAutopilotItemStartedAt(db: LowLevelDatabase): void {
  const pendingRows = db
    .prepare(
      `SELECT cwd, batch, issue_id, finished_at FROM autopilot_items
       WHERE started_at IS NULL AND state != 'skipped'
       ORDER BY cwd ASC, batch ASC, issue_id ASC`,
    )
    .all();
  if (pendingRows.length === 0) return;

  const byCwd = new Map<
    string,
    Array<{
      readonly batch: number;
      readonly issueId: string;
      readonly finishedAt?: number;
    }>
  >();
  for (const row of pendingRows) {
    const cwd = String(row.cwd);
    const batch = Number(row.batch);
    const issueId = String(row.issue_id);
    if (!cwd || !Number.isInteger(batch) || !issueId) continue;
    const finishedAt =
      typeof row.finished_at === "number" && Number.isFinite(row.finished_at)
        ? row.finished_at
        : undefined;
    let list = byCwd.get(cwd);
    if (!list) {
      list = [];
      byCwd.set(cwd, list);
    }
    list.push({ batch, issueId, ...(finishedAt !== undefined ? { finishedAt } : {}) });
  }

  const getRunStmt = db.prepare("SELECT enabled, mode FROM autopilot_runs WHERE cwd = ?");
  const listEventsStmt = db.prepare(
    `SELECT seq, kind, batch, issue_id, payload_json, created_at
     FROM autopilot_events
     WHERE cwd = ? AND kind IN ('item_started', 'batch_started', 'autopilot_stopped')
     ORDER BY seq ASC`,
  );
  const updateStartedAtStmt = db.prepare(
    `UPDATE autopilot_items SET started_at = ?
     WHERE cwd = ? AND batch = ? AND issue_id = ? AND started_at IS NULL`,
  );

  for (const [cwd, items] of byCwd) {
    const runRow = getRunStmt.get(cwd);
    if (!runRow) continue;
    const enabled = Number(runRow.enabled) === 1;
    const mode = parseAutopilotMode(runRow.mode);

    const rawEvents = listEventsStmt.all(cwd);
    if (rawEvents.length === 0) continue;

    const closedSegments: BackfillEventRow[][] = [];
    let currentSegment: BackfillEventRow[] = [];
    for (const ev of rawEvents) {
      const kind = String(ev.kind);
      const parsedEv: BackfillEventRow = {
        seq: Number(ev.seq),
        kind,
        batch: Number(ev.batch),
        ...(typeof ev.issue_id === "string" ? { issueId: ev.issue_id } : {}),
        ...(typeof ev.payload_json === "string" ? { payloadJson: ev.payload_json } : {}),
        createdAt: Number(ev.created_at),
      };
      if (kind === "autopilot_stopped") {
        closedSegments.push(currentSegment);
        currentSegment = [];
      } else {
        currentSegment.push(parsedEv);
      }
    }

    let segment: BackfillEventRow[] | undefined;
    if (enabled) {
      segment = currentSegment;
    } else {
      if (closedSegments.length === 0 || currentSegment.length > 0) {
        continue;
      }
      segment = closedSegments[closedSegments.length - 1];
    }
    if (!segment || segment.length === 0) continue;

    // Detect unrecorded run restarts (batch number going backwards within a single segment).
    let maxBatch = -Infinity;
    let ambiguousSegment = false;
    for (const ev of segment) {
      if (Number.isInteger(ev.batch) && ev.batch > 0) {
        if (ev.batch < maxBatch) {
          ambiguousSegment = true;
          break;
        }
        maxBatch = ev.batch;
      }
    }
    if (ambiguousSegment) continue;

    // Count batch_started per batch and item_started per (batch, issueId) in this segment.
    // A single run emits each at most once (see autopilot-service.ts), so duplicates indicate
    // an ambiguous boundary (e.g. unrecorded restart or trimmed autopilot_stopped/batch_started).
    const batchStartedCounts = new Map<number, number>();
    const itemStartedCounts = new Map<string, number>();
    for (const ev of segment) {
      if (ev.kind === "batch_started" && Number.isInteger(ev.batch) && ev.batch > 0) {
        batchStartedCounts.set(ev.batch, (batchStartedCounts.get(ev.batch) ?? 0) + 1);
      } else if (ev.kind === "item_started" && ev.issueId) {
        const key = `${ev.batch}\0${ev.issueId}`;
        itemStartedCounts.set(key, (itemStartedCounts.get(key) ?? 0) + 1);
      }
    }

    for (const item of items) {
      if (
        (batchStartedCounts.get(item.batch) ?? 0) > 1 ||
        (itemStartedCounts.get(`${item.batch}\0${item.issueId}`) ?? 0) > 1
      ) {
        continue;
      }
      let startedAt: number | undefined;
      for (const ev of segment) {
        if (
          ev.kind === "item_started" &&
          ev.batch === item.batch &&
          ev.issueId === item.issueId &&
          Number.isFinite(ev.createdAt) &&
          ev.createdAt > 0
        ) {
          startedAt = ev.createdAt;
          break;
        }
      }
      if (startedAt === undefined && mode === "batch") {
        for (const ev of segment) {
          if (
            ev.kind === "batch_started" &&
            ev.batch === item.batch &&
            Number.isFinite(ev.createdAt) &&
            ev.createdAt > 0 &&
            batchStartedListsIssueRunning(ev.payloadJson, item.issueId)
          ) {
            startedAt = ev.createdAt;
            break;
          }
        }
      }
      if (
        startedAt !== undefined &&
        (item.finishedAt === undefined || startedAt <= item.finishedAt)
      ) {
        updateStartedAtStmt.run(startedAt, cwd, item.batch, item.issueId);
      }
    }
  }
}

class SqliteAutopilotStore implements AutopilotStore {
  private readonly db: LowLevelDatabase;
  private readonly saveRunStmt: LowLevelStatement;
  private readonly getRunStmt: LowLevelStatement;
  private readonly listRunsStmt: LowLevelStatement;
  private readonly saveItemStmt: LowLevelStatement;
  private readonly deleteItemStmt: LowLevelStatement;
  private readonly listItemsStmt: LowLevelStatement;
  private readonly listItemsByBatchStmt: LowLevelStatement;
  private readonly deleteItemsStmt: LowLevelStatement;
  private readonly latestEventSeqStmt: LowLevelStatement;
  private readonly insertEventStmt: LowLevelStatement;
  private readonly listEventsStmt: LowLevelStatement;
  private readonly listActionableEventsStmt: LowLevelStatement;

  constructor(db: LowLevelDatabase) {
    this.db = db;
    this.saveRunStmt = db.prepare(
      `INSERT INTO autopilot_runs (
         cwd, enabled, mode, batch_size, current_batch, driver_id, driver_label,
         driver_epoch, driver_switched,
         confirm_batches, pending_batch_approval_json, queued_ids_json, stopped_reason, paused_automation_ids_json,
         consecutive_high_failure_batches, waiting_for_session, target_count, ids_only, draining, queue_hold_json, updated_at,
         driver_watch_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cwd) DO UPDATE SET
         enabled = excluded.enabled,
         mode = excluded.mode,
         batch_size = excluded.batch_size,
         current_batch = excluded.current_batch,
         driver_id = excluded.driver_id,
         driver_label = excluded.driver_label,
         driver_epoch = excluded.driver_epoch,
         driver_switched = excluded.driver_switched,
         confirm_batches = excluded.confirm_batches,
         pending_batch_approval_json = excluded.pending_batch_approval_json,
         queued_ids_json = excluded.queued_ids_json,
         stopped_reason = excluded.stopped_reason,
         paused_automation_ids_json = excluded.paused_automation_ids_json,
         consecutive_high_failure_batches = excluded.consecutive_high_failure_batches,
         waiting_for_session = excluded.waiting_for_session,
         target_count = excluded.target_count,
         ids_only = excluded.ids_only,
         draining = excluded.draining,
         queue_hold_json = excluded.queue_hold_json,
         driver_watch_json = excluded.driver_watch_json,
         updated_at = excluded.updated_at`,
    );
    this.getRunStmt = db.prepare("SELECT * FROM autopilot_runs WHERE cwd = ?");
    this.listRunsStmt = db.prepare("SELECT * FROM autopilot_runs ORDER BY updated_at DESC");
    this.saveItemStmt = db.prepare(
      `INSERT INTO autopilot_items (
         cwd, batch, issue_id, title, session_id, model, model_reason,
         state, skip_reason, skip_blockers_json, retries, started_at, finished_at, issue_snapshot_json, user_wait_json,
         timeline_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cwd, batch, issue_id) DO UPDATE SET
         title = excluded.title,
         session_id = excluded.session_id,
         model = excluded.model,
         model_reason = excluded.model_reason,
         state = excluded.state,
         skip_reason = excluded.skip_reason,
         skip_blockers_json = excluded.skip_blockers_json,
         retries = excluded.retries,
         started_at = excluded.started_at,
         finished_at = excluded.finished_at,
         issue_snapshot_json = excluded.issue_snapshot_json,
         user_wait_json = excluded.user_wait_json,
         timeline_json = excluded.timeline_json`,
    );
    this.deleteItemStmt = db.prepare(
      "DELETE FROM autopilot_items WHERE cwd = ? AND batch = ? AND issue_id = ?",
    );
    this.listItemsStmt = db.prepare(
      "SELECT * FROM autopilot_items WHERE cwd = ? ORDER BY batch ASC, issue_id ASC",
    );
    this.listItemsByBatchStmt = db.prepare(
      "SELECT * FROM autopilot_items WHERE cwd = ? AND batch = ? ORDER BY issue_id ASC",
    );
    this.deleteItemsStmt = db.prepare("DELETE FROM autopilot_items WHERE cwd = ?");
    this.latestEventSeqStmt = db.prepare(
      "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM autopilot_events WHERE cwd = ?",
    );
    this.insertEventStmt = db.prepare(
      `INSERT INTO autopilot_events (
         cwd, seq, kind, actionable, batch, issue_id, session_id, title, payload_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.listEventsStmt = db.prepare(
      "SELECT * FROM autopilot_events WHERE cwd = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
    );
    this.listActionableEventsStmt = db.prepare(
      "SELECT * FROM autopilot_events WHERE cwd = ? AND seq > ? AND actionable = 1 ORDER BY seq ASC LIMIT ?",
    );
  }

  private mapRunRow(row: Record<string, unknown>): AutopilotRunRecord {
    let pausedAutomationIds: string[] = [];
    if (typeof row.paused_automation_ids_json === "string") {
      try {
        const parsed: unknown = JSON.parse(row.paused_automation_ids_json);
        if (Array.isArray(parsed)) {
          pausedAutomationIds = parsed.filter((v): v is string => typeof v === "string");
        }
      } catch {
        pausedAutomationIds = [];
      }
    }
    let pendingBatchApproval: AutopilotRunRecord["pendingBatchApproval"];
    if (typeof row.pending_batch_approval_json === "string" && row.pending_batch_approval_json) {
      try {
        const parsed: unknown = JSON.parse(row.pending_batch_approval_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as { nextBatch?: unknown; candidates?: unknown };
          const nextBatch = Number(rec.nextBatch);
          if (Number.isInteger(nextBatch) && nextBatch >= 1 && Array.isArray(rec.candidates)) {
            const candidates = rec.candidates
              .filter(
                (c): c is { issueId: string; title: string } =>
                  Boolean(c) &&
                  typeof c === "object" &&
                  typeof (c as { issueId?: unknown }).issueId === "string" &&
                  typeof (c as { title?: unknown }).title === "string",
              )
              .map((c) => ({ issueId: c.issueId, title: c.title }));
            pendingBatchApproval = { nextBatch, candidates };
          }
        }
      } catch {
        pendingBatchApproval = undefined;
      }
    }
    let queuedIds: string[] | undefined;
    if (typeof row.queued_ids_json === "string" && row.queued_ids_json) {
      try {
        const parsed: unknown = JSON.parse(row.queued_ids_json);
        if (Array.isArray(parsed)) {
          const valid = parsed.filter(
            (v): v is string => typeof v === "string" && v.trim().length > 0,
          );
          if (valid.length > 0) queuedIds = valid;
        }
      } catch {
        queuedIds = undefined;
      }
    }
    let queueHold: AutopilotRunRecord["queueHold"];
    if (typeof row.queue_hold_json === "string" && row.queue_hold_json) {
      try {
        const parsed: unknown = JSON.parse(row.queue_hold_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as { since?: unknown; batchRemaining?: unknown };
          const since = Number(rec.since);
          if (Number.isFinite(since) && since > 0) {
            const batchRemaining =
              typeof rec.batchRemaining === "number" &&
              Number.isInteger(rec.batchRemaining) &&
              rec.batchRemaining > 0
                ? rec.batchRemaining
                : undefined;
            queueHold = {
              since,
              ...(batchRemaining !== undefined ? { batchRemaining } : {}),
            };
          }
        }
      } catch {
        queueHold = undefined;
      }
    }
    const stoppedReason = parseAutopilotStoppedReason(row.stopped_reason);
    let driverWatch: AutopilotRunRecord["driverWatch"];
    if (typeof row.driver_watch_json === "string" && row.driver_watch_json) {
      try {
        const parsed: unknown = JSON.parse(row.driver_watch_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          driverWatch = parsed as AutopilotRunRecord["driverWatch"];
        }
      } catch {
        driverWatch = undefined;
      }
    }
    return {
      cwd: String(row.cwd),
      ...(driverWatch ? { driverWatch } : {}),
      enabled: Number(row.enabled) === 1,
      mode: parseAutopilotMode(row.mode),
      batchSize: Number(row.batch_size),
      currentBatch: Number(row.current_batch),
      ...(typeof row.driver_id === "string" && row.driver_id ? { driverId: row.driver_id } : {}),
      ...(typeof row.driver_label === "string" && row.driver_label
        ? { driverLabel: row.driver_label }
        : {}),
      driverEpoch:
        typeof row.driver_epoch === "number" &&
        Number.isInteger(row.driver_epoch) &&
        row.driver_epoch >= 1
          ? row.driver_epoch
          : 1,
      ...(Number(row.driver_switched ?? 0) === 1 ? { driverSwitched: true } : {}),
      ...(Number(row.confirm_batches ?? 0) === 1 ? { confirmBatches: true } : {}),
      ...(pendingBatchApproval ? { pendingBatchApproval } : {}),
      ...(queuedIds ? { queuedIds } : {}),
      ...(typeof row.target_count === "number" ? { targetCount: row.target_count } : {}),
      ...(Number(row.ids_only ?? 0) === 1 ? { idsOnly: true } : {}),
      ...(Number(row.draining ?? 0) === 1 ? { draining: true } : {}),
      ...(queueHold ? { queueHold } : {}),
      ...(stoppedReason ? { stoppedReason } : {}),
      pausedAutomationIds,
      consecutiveHighFailureBatches: Number(row.consecutive_high_failure_batches ?? 0),
      ...(Number(row.waiting_for_session ?? 0) === 1 ? { waitingForSession: true } : {}),
      updatedAt: Number(row.updated_at),
    };
  }

  private mapItemRow(row: Record<string, unknown>): AutopilotItemRecord {
    let userWait: AutopilotUserWaitRecord | undefined;
    if (typeof row.user_wait_json === "string" && row.user_wait_json) {
      try {
        const parsed: unknown = JSON.parse(row.user_wait_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as {
            since?: unknown;
            fingerprint?: unknown;
            reminderCount?: unknown;
            lastRemindedAt?: unknown;
          };
          const since = Number(rec.since);
          const reminderCount = Number(rec.reminderCount ?? 0);
          if (
            Number.isFinite(since) &&
            since > 0 &&
            typeof rec.fingerprint === "string" &&
            rec.fingerprint.length > 0 &&
            Number.isInteger(reminderCount) &&
            reminderCount >= 0
          ) {
            const lastRemindedAt =
              typeof rec.lastRemindedAt === "number" &&
              Number.isFinite(rec.lastRemindedAt) &&
              rec.lastRemindedAt > 0
                ? rec.lastRemindedAt
                : undefined;
            userWait = {
              since,
              fingerprint: rec.fingerprint,
              reminderCount,
              ...(lastRemindedAt !== undefined ? { lastRemindedAt } : {}),
            };
          }
        }
      } catch {
        userWait = undefined;
      }
    }
    let blockers: AutopilotItemRecord["blockers"];
    if (typeof row.skip_blockers_json === "string" && row.skip_blockers_json) {
      try {
        const parsed: unknown = JSON.parse(row.skip_blockers_json);
        if (Array.isArray(parsed) && parsed.length > 0) {
          blockers = parsed as AutopilotItemRecord["blockers"];
        }
      } catch {
        // Ignore malformed legacy blocker JSON.
      }
    }
    return {
      cwd: String(row.cwd),
      batch: Number(row.batch),
      issueId: String(row.issue_id),
      title: String(row.title),
      ...(typeof row.session_id === "string" ? { sessionId: row.session_id } : {}),
      ...(typeof row.model === "string" ? { model: row.model } : {}),
      ...(typeof row.model_reason === "string" ? { modelReason: row.model_reason } : {}),
      state: parseAutopilotItemState(row.state),
      ...(typeof row.skip_reason === "string" ? { skipReason: row.skip_reason } : {}),
      ...(blockers ? { blockers } : {}),
      retries: Number(row.retries ?? 0),
      ...(typeof row.started_at === "number" &&
      Number.isFinite(row.started_at) &&
      row.started_at > 0
        ? { startedAt: row.started_at }
        : {}),
      ...(typeof row.finished_at === "number" ? { finishedAt: row.finished_at } : {}),
      ...(typeof row.issue_snapshot_json === "string"
        ? { issueSnapshot: JSON.parse(row.issue_snapshot_json) as AutopilotIssueSnapshotRecord }
        : {}),
      ...(userWait ? { userWait } : {}),
      ...parseAutopilotTimeline(row.timeline_json),
    };
  }

  async saveRun(record: AutopilotRunRecord): Promise<void> {
    this.saveRunStmt.run(
      record.cwd,
      record.enabled ? 1 : 0,
      record.mode,
      record.batchSize,
      record.currentBatch,
      record.driverId ?? null,
      record.driverLabel ?? null,
      record.driverEpoch ?? null,
      record.driverSwitched ? 1 : 0,
      record.confirmBatches ? 1 : 0,
      record.pendingBatchApproval ? JSON.stringify(record.pendingBatchApproval) : null,
      record.queuedIds && record.queuedIds.length > 0
        ? JSON.stringify(record.queuedIds)
        : null,
      record.stoppedReason ?? null,
      JSON.stringify(record.pausedAutomationIds),
      record.consecutiveHighFailureBatches,
      record.waitingForSession ? 1 : 0,
      record.targetCount ?? null,
      record.idsOnly ? 1 : 0,
      record.draining ? 1 : 0,
      record.queueHold ? JSON.stringify(record.queueHold) : null,
      record.updatedAt,
      record.driverWatch ? JSON.stringify(record.driverWatch) : null,
    );
  }

  async getRun(cwd: string): Promise<AutopilotRunRecord | undefined> {
    const row = this.getRunStmt.get(cwd);
    return row ? this.mapRunRow(row) : undefined;
  }

  async listRuns(): Promise<readonly AutopilotRunRecord[]> {
    return this.listRunsStmt.all().map((row) => this.mapRunRow(row));
  }

  async deleteItem(cwd: string, batch: number, issueId: string): Promise<number> {
    const res = this.deleteItemStmt.run(cwd, batch, issueId);
    return Number(res.changes);
  }

  async saveItem(record: AutopilotItemRecord): Promise<void> {
    this.saveItemStmt.run(
      record.cwd,
      record.batch,
      record.issueId,
      record.title,
      record.sessionId ?? null,
      record.model ?? null,
      record.modelReason ?? null,
      record.state,
      record.skipReason ?? null,
      record.blockers && record.blockers.length > 0 ? JSON.stringify(record.blockers) : null,
      record.retries,
      record.startedAt ?? null,
      record.finishedAt ?? null,
      record.issueSnapshot ? JSON.stringify(record.issueSnapshot) : null,
      record.userWait ? JSON.stringify(record.userWait) : null,
      record.timeline?.length ? JSON.stringify(record.timeline) : null,
    );
  }

  async listItems(cwd: string, batch?: number): Promise<readonly AutopilotItemRecord[]> {
    const rows =
      batch === undefined
        ? this.listItemsStmt.all(cwd)
        : this.listItemsByBatchStmt.all(cwd, batch);
    return rows.map((row) => this.mapItemRow(row));
  }

  async deleteItems(cwd: string): Promise<number> {
    return this.deleteItemsStmt.run(cwd).changes;
  }

  private mapEventRow(row: Record<string, unknown>): AutopilotEventRecord {
    let payload: Record<string, unknown> | undefined;
    if (typeof row.payload_json === "string" && row.payload_json) {
      try {
        const parsed: unknown = JSON.parse(row.payload_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = undefined;
      }
    }
    return {
      seq: Number(row.seq),
      cwd: String(row.cwd),
      kind: String(row.kind) as AutopilotEventKind,
      actionable: Number(row.actionable) === 1,
      batch: Number(row.batch),
      ...(typeof row.issue_id === "string" ? { issueId: row.issue_id } : {}),
      ...(typeof row.session_id === "string" ? { sessionId: row.session_id } : {}),
      ...(typeof row.title === "string" ? { title: row.title } : {}),
      ...(payload ? { payload } : {}),
      createdAt: Number(row.created_at),
    };
  }

  async latestEventSeq(cwd: string): Promise<number> {
    const row = this.latestEventSeqStmt.get(cwd);
    return Number(row?.max_seq ?? 0);
  }

  async appendEvent(
    input: Omit<AutopilotEventRecord, "seq">,
  ): Promise<AutopilotEventRecord> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.latestEventSeqStmt.get(input.cwd);
      const nextSeq = Number(row?.max_seq ?? 0) + 1;
      this.insertEventStmt.run(
        input.cwd,
        nextSeq,
        input.kind,
        input.actionable ? 1 : 0,
        input.batch,
        input.issueId ?? null,
        input.sessionId ?? null,
        input.title ?? null,
        input.payload ? JSON.stringify(input.payload) : null,
        input.createdAt,
      );
      this.db.exec("COMMIT");
      return {
        seq: nextSeq,
        ...input,
      };
    } catch (err) {
      safeRollbackTransaction(this.db);
      throw err;
    }
  }

  async listEvents(
    cwd: string,
    options?: AutopilotEventQuery,
  ): Promise<readonly AutopilotEventRecord[]> {
    const after = Math.max(0, Math.floor(options?.after ?? 0));
    const limit = Math.min(Math.max(1, Math.floor(options?.limit ?? 100)), 500);
    const kinds = options?.kinds?.filter((k): k is AutopilotEventKind => typeof k === "string" && k.length > 0);
    if (kinds && kinds.length > 0) {
      const uniqueKinds = [...new Set(kinds)];
      const placeholders = uniqueKinds.map(() => "?").join(", ");
      const actionableClause = options?.actionableOnly ? " AND actionable = 1" : "";
      const stmt = this.db.prepare(
        `SELECT * FROM autopilot_events WHERE cwd = ? AND seq > ?${actionableClause} AND kind IN (${placeholders}) ORDER BY seq ASC LIMIT ?`,
      );
      const rows = stmt.all(cwd, after, ...uniqueKinds, limit);
      return rows.map((row) => this.mapEventRow(row));
    }
    const rows = options?.actionableOnly
      ? this.listActionableEventsStmt.all(cwd, after, limit)
      : this.listEventsStmt.all(cwd, after, limit);
    return rows.map((row) => this.mapEventRow(row));
  }
}

export class SqliteStore implements Store {
  readonly kv: KvStore;
  readonly events: EventLog;
  readonly inbox: InboxStore;
  readonly agents: AgentStore;
  readonly sessionSearch: SessionSearchStore;
  readonly promptHistory: PromptHistoryStore;
  readonly commandUsage: CommandUsageStore;
  readonly unattended: UnattendedStore;
  readonly automations: AutomationStore;
  readonly autopilot: AutopilotStore;
  readonly devices: DeviceStore;
  readonly secretary: SecretaryStore;
  readonly usage: UsageStore;
  readonly externalSqlite: ExternalSqliteReader = createExternalSqliteReader();
  readonly filename: string;
  private readonly db: LowLevelDatabase;
  private readonly eventLog: SqliteEventLog;
  private readonly usageStore: SqliteUsageStore;
  private closed = false;

  constructor(options: SqliteStoreOptions = {}) {
    this.filename = options.filename ?? defaultMiraSqlitePath();
    this.db = openLowLevelDatabase(this.filename);
    try {
      // Set busy_timeout before assertReadableStore() so the very first read
      // waits instead of failing immediately with SQLITE_BUSY when another
      // process holds a lock. busy_timeout is connection-local and never writes
      // to the database, so unreadable stores are still refused untouched.
      this.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
      assertReadableStore(this.db, this.filename);
      this.db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA cache_size = -16384;
      PRAGMA temp_store = MEMORY;
      PRAGMA mmap_size = 33554432;
      PRAGMA journal_size_limit = 67108864;
      `);
      const autoVacuum = Number(
        this.db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum ?? 0,
      );
      if (autoVacuum !== 2) {
        this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      }
      if (this.filename !== ":memory:") {
        enableWalJournalMode(this.db);
      }
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_entries (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS event_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        stream_id TEXT,
        payload_json TEXT NOT NULL,
        event_kind TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_event_log_stream_seq
        ON event_log (stream_id, seq);
      CREATE INDEX IF NOT EXISTS idx_event_log_stream_type_seq
        ON event_log (stream_id, type, seq);

      CREATE TABLE IF NOT EXISTS session_inbox (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        attempt INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_session_inbox_session_pending
        ON session_inbox (session_id, delivered_at, created_at);

      CREATE INDEX IF NOT EXISTS idx_session_inbox_delivered_created
        ON session_inbox (delivered_at, created_at);

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        child_session_id TEXT,
        thread_id TEXT,
        role TEXT NOT NULL,
        model TEXT,
        served_model TEXT,
        served_models_json TEXT,
        thinking_level TEXT,
        status TEXT NOT NULL,
        assignment TEXT NOT NULL,
        context TEXT,
        solution_space TEXT,
        output_schema TEXT,
        isolation_json TEXT,
        pending_spec_json TEXT,
        request_count INTEGER NOT NULL DEFAULT 0,
        request_budget INTEGER,
        tokens INTEGER NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        lines_added INTEGER NOT NULL DEFAULT 0,
        lines_removed INTEGER NOT NULL DEFAULT 0,
        continuation_count INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        last_activity_at INTEGER NOT NULL,
        last_activity TEXT,
        yield_json TEXT,
        error TEXT,
        dismissed_at INTEGER,
        review_state_json TEXT,
        depth INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_agents_parent_status
        ON agents (parent_session_id, status, started_at);
      CREATE INDEX IF NOT EXISTS idx_agents_child_session
        ON agents (child_session_id);
      CREATE INDEX IF NOT EXISTS idx_agents_status_started
        ON agents (status, started_at);

      CREATE TABLE IF NOT EXISTS session_search_docs (
        session_id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        project_cwd TEXT,
        title TEXT NOT NULL DEFAULT '',
        recap TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        last_indexed_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_session_search_updated
        ON session_search_docs (updated_at DESC);

      CREATE TABLE IF NOT EXISTS prompt_history (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        text_norm TEXT NOT NULL,
        cwd TEXT,
        cwd_key TEXT NOT NULL DEFAULT '',
        count INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(text_norm, cwd_key)
      );

      CREATE INDEX IF NOT EXISTS idx_prompt_history_updated
        ON prompt_history (updated_at DESC, count DESC);
      CREATE INDEX IF NOT EXISTS idx_prompt_history_cwd
        ON prompt_history (cwd, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_prompt_history_cwd_key
        ON prompt_history (cwd_key, updated_at DESC);

      CREATE TABLE IF NOT EXISTS command_usage (
        name TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS unattended_state (
        scope TEXT PRIMARY KEY,
        batch_id TEXT,
        repo_root TEXT,
        active INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        alert TEXT,
        started_at INTEGER,
        auto_continue_count INTEGER NOT NULL DEFAULT 0,
        no_tool_turns INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS unattended_ledger (
        id TEXT PRIMARY KEY,
        code TEXT,
        batch_id TEXT,
        repo_root TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        detail TEXT,
        payload_json TEXT,
        source TEXT NOT NULL DEFAULT 'lead',
        resolved INTEGER NOT NULL DEFAULT 0,
        resolved_choice TEXT,
        resolved_note TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        event_key TEXT,
        decider_kind TEXT,
        decider_id TEXT,
        decider_label TEXT,
        reversible INTEGER,
        irreversible_reason TEXT,
        status TEXT,
        reverses_id TEXT,
        reversed_by_id TEXT,
        delivery_state TEXT,
        delivery_attempts INTEGER,
        delivery_error TEXT,
        delivery_session_id TEXT,
        delivery_updated_at INTEGER,
        seen_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_unattended_ledger_repo
        ON unattended_ledger (repo_root, resolved, created_at);
      CREATE INDEX IF NOT EXISTS idx_unattended_ledger_session
        ON unattended_ledger (session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_unattended_ledger_kind
        ON unattended_ledger (kind, created_at);
      CREATE INDEX IF NOT EXISTS idx_unattended_ledger_open
        ON unattended_ledger (resolved, kind, created_at)
        WHERE resolved = 0;
      CREATE INDEX IF NOT EXISTS idx_event_log_timestamp
        ON event_log (timestamp);

      CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        scope_kind TEXT NOT NULL,
        project_id TEXT,
        cwd TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger_json TEXT NOT NULL,
        source_json TEXT,
        action_json TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        state_json TEXT NOT NULL,
        metadata_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_automations_project
        ON automations (project_id, enabled, created_at);

      CREATE TABLE IF NOT EXISTS automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        skip_reason TEXT,
        skip_count INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        items_json TEXT NOT NULL DEFAULT '[]',
        session_ids_json TEXT NOT NULL DEFAULT '[]',
        tokens INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_automation_runs_auto_started
        ON automation_runs (automation_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS automation_token_days (
        automation_id TEXT NOT NULL,
        day TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (automation_id, day)
      );

      CREATE INDEX IF NOT EXISTS idx_automation_token_days_day
        ON automation_token_days (day);

      CREATE TABLE IF NOT EXISTS automation_seen (
        automation_id TEXT NOT NULL,
        item_key TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        run_id TEXT,
        status TEXT NOT NULL,
        PRIMARY KEY (automation_id, item_key)
      );

      CREATE INDEX IF NOT EXISTS idx_automation_seen_auto
        ON automation_seen (automation_id, first_seen_at DESC);

      CREATE INDEX IF NOT EXISTS idx_automation_seen_first_seen_at
        ON automation_seen (first_seen_at);

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL DEFAULT 'operate',
        push_token TEXT,
        apns_env TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS secretary_proposals (
        id TEXT PRIMARY KEY,
        secretary_id TEXT NOT NULL DEFAULT 'default',
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        origin_session_id TEXT,
        external_dedupe_key TEXT,
        external_submitter_key TEXT,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        result_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_secretary_proposals_status_created
        ON secretary_proposals (secretary_id, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS secretary_dispatches (
        session_id TEXT PRIMARY KEY,
        secretary_id TEXT NOT NULL DEFAULT 'default',
        origin TEXT NOT NULL DEFAULT 'dispatch',
        origin_session_id TEXT,
        project_id TEXT,
        project_name TEXT,
        cwd TEXT NOT NULL,
        goal TEXT NOT NULL,
        auto_continue_count INTEGER NOT NULL DEFAULT 0,
        max_continues INTEGER NOT NULL DEFAULT 10,
        status TEXT NOT NULL,
        last_outcome TEXT,
        last_report_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        reported_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_secretary_dispatches_status_updated
        ON secretary_dispatches (secretary_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS secretary_grants (
        session_id TEXT PRIMARY KEY,
        secretary_id TEXT NOT NULL DEFAULT 'default',
        granted_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_secretary_grants_secretary_created
        ON secretary_grants (secretary_id, created_at);

      CREATE TABLE IF NOT EXISTS secretary_notes (
        id TEXT PRIMARY KEY,
        secretary_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        cwd TEXT,
        project_name TEXT,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_secretary_notes_secretary_created
        ON secretary_notes (secretary_id, created_at);

      CREATE TABLE IF NOT EXISTS secretary_audit (
        id TEXT PRIMARY KEY,
        secretary_id TEXT NOT NULL DEFAULT 'default',
        origin_session_id TEXT,
        action TEXT NOT NULL,
        target_id TEXT,
        status TEXT NOT NULL,
        detail_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_secretary_audit_created
        ON secretary_audit (secretary_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_secretary_audit_created_at
        ON secretary_audit (created_at);

      CREATE TABLE IF NOT EXISTS autopilot_runs (
        cwd TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL,
        mode TEXT NOT NULL,
        batch_size INTEGER NOT NULL,
        current_batch INTEGER NOT NULL,
        driver_id TEXT,
        driver_label TEXT,
        driver_epoch INTEGER,
        driver_switched INTEGER NOT NULL DEFAULT 0,
        confirm_batches INTEGER NOT NULL DEFAULT 0,
        pending_batch_approval_json TEXT,
        queued_ids_json TEXT,
        stopped_reason TEXT,
        paused_automation_ids_json TEXT NOT NULL DEFAULT '[]',
        consecutive_high_failure_batches INTEGER NOT NULL DEFAULT 0,
        waiting_for_session INTEGER NOT NULL DEFAULT 0,
        target_count INTEGER,
        ids_only INTEGER NOT NULL DEFAULT 0,
        draining INTEGER NOT NULL DEFAULT 0,
        queue_hold_json TEXT,
        driver_watch_json TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS autopilot_items (
        cwd TEXT NOT NULL,
        batch INTEGER NOT NULL,
        issue_id TEXT NOT NULL,
        title TEXT NOT NULL,
        session_id TEXT,
        model TEXT,
        model_reason TEXT,
        state TEXT NOT NULL,
        skip_reason TEXT,
        skip_blockers_json TEXT,
        retries INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        finished_at INTEGER,
        issue_snapshot_json TEXT,
        user_wait_json TEXT,
        timeline_json TEXT,
        PRIMARY KEY (cwd, batch, issue_id)
      );

      CREATE TABLE IF NOT EXISTS autopilot_events (
        cwd TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        actionable INTEGER NOT NULL DEFAULT 0,
        batch INTEGER NOT NULL,
        issue_id TEXT,
        session_id TEXT,
        title TEXT,
        payload_json TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (cwd, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_autopilot_events_cwd_actionable
        ON autopilot_events (cwd, actionable, seq);

      CREATE INDEX IF NOT EXISTS idx_autopilot_events_created_at
        ON autopilot_events (created_at);
      ${USAGE_TABLES_DDL}
    `);

      runSqliteSchemaMigrations(this.db, this.filename);

      const ftsEnabled = ensureExternalFtsTable(this.db, {
        name: "session_fts",
        matches: (sql) => /content\s*=\s*['"]?session_search_docs['"]?/i.test(sql),
        createSql: `
          DROP TABLE IF EXISTS session_fts;
          CREATE VIRTUAL TABLE session_fts USING fts5(
            session_id UNINDEXED,
            title,
            recap,
            content,
            cwd,
            content = 'session_search_docs',
            content_rowid = 'rowid',
            tokenize = 'unicode61'
          );
          INSERT INTO session_fts(session_fts) VALUES('rebuild');
        `,
      });
      const trigramEnabled = ensureExternalFtsTable(this.db, {
        name: "session_fts_trigram",
        matches: (sql) =>
          /content\s*=\s*['"]?session_search_docs['"]?/i.test(sql) &&
          !/\bcontent\s*,/i.test(sql),
        createSql: `
          DROP TABLE IF EXISTS session_fts_trigram;
          CREATE VIRTUAL TABLE session_fts_trigram USING fts5(
            session_id UNINDEXED,
            title,
            recap,
            cwd,
            content = 'session_search_docs',
            content_rowid = 'rowid',
            tokenize = 'trigram'
          );
          INSERT INTO session_fts_trigram(session_fts_trigram) VALUES('rebuild');
        `,
      });

      this.usageStore = new SqliteUsageStore(this.db, decodeEventPayloadJson);
      this.usage = this.usageStore;
      this.kv = new SqliteKvStore(this.db, {
        onSet: (key, serialized) => this.usageStore.onSessionKvSet(key, serialized),
        onDelete: (key) => this.usageStore.markSessionDeleted(key.slice(8)),
      });
      this.eventLog = new SqliteEventLog(this.db, (row) => {
        this.usageStore.recordInsertedEvent(row);
      });
      this.events = this.eventLog;
      this.inbox = new SqliteInboxStore(this.db);
      this.agents = new SqliteAgentStore(this.db);
      this.sessionSearch = new SqliteSessionSearchStore(
        this.db,
        ftsEnabled,
        trigramEnabled,
      );
      this.promptHistory = new SqlitePromptHistoryStore(this.db);
      this.commandUsage = new SqliteCommandUsageStore(this.db);
      this.unattended = new SqliteUnattendedStore(this.db);
      this.automations = new SqliteAutomationStore(this.db);
      this.autopilot = new SqliteAutopilotStore(this.db);
      this.devices = new SqliteDeviceStore(this.db);
      this.secretary = new SqliteSecretaryStore(this.db);
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // Ignore close error while propagating startup failure
      }
      throw err;
    }
  }

  /**
   * Safe background/startup storage hygiene:
   * - Prunes delivered `session_inbox` rows older than 7 days
   * - Prunes terminal `agents` rows older than 14 days
   * - Prunes archived subagent `event_log` transcripts older than 48h
   * - Tiered pruning for archived root sessions older than 14 days (drops thinking/usage
   *   telemetry, trims oversized tool payloads to summaries, trims archived search docs,
   *   while preserving all user prompts and assistant text turns)
   * - Prunes orphan `event_log` streams via DISTINCT stream_id diff (no full-table scan)
   * - Garbage-collects unreferenced `prompt_blob:*`, `prefix_snapshot_blob:*` & orphan per-session KV keys
   * - Enforces retention TTLs on `autopilot_events`, `secretary_*`, `automation_seen`, and
   *   resolved `unattended_ledger` entries
   * - Reclaims freelist pages in batches, checkpoints WAL, and runs `PRAGMA optimize`
   */
  pruneStaleData(
    nowMs = Date.now(),
    policy?: StorageRetentionPolicy,
  ): StoragePruneResult {
    if (this.closed) {
      return {
        inboxDeleted: 0,
        agentsDeleted: 0,
        orphanEventsDeleted: 0,
        archivedRootEventsPruned: 0,
        archivedToolPayloadsTrimmed: 0,
        staleKvDeleted: 0,
        staleLogsDeleted: 0,
        subagentSessionsDeleted: 0,
        subagentTranscriptEventsDeleted: 0,
      };
    }
    const effectivePolicy = policy ?? DEFAULT_STORAGE_RETENTION_POLICY;
    const subagentSessionsRule = effectivePolicy.subagentSessions;
    const subagentTranscriptsRule = effectivePolicy.subagentTranscripts;
    const archivedTranscriptsRule = effectivePolicy.archivedTranscripts;

    const dayMs = 24 * 60 * 60 * 1000;
    const inboxCutoff = nowMs - 7 * dayMs;
    const archivedChildEventCutoff = nowMs - subagentTranscriptsRule.days * dayMs;
    const archivedRootTierCutoff = nowMs - archivedTranscriptsRule.days * dayMs;
    const agentsCutoff = nowMs - subagentSessionsRule.days * dayMs;
    const orphanCutoff = nowMs - dayMs;
    const log30dCutoff = nowMs - 30 * dayMs;
    const seen90dCutoff = nowMs - 90 * dayMs;

    const auxSessionKvPrefixes = [
      "status.usage:",
      "session.todo:",
      "session.plan:",
      "team_mode:",
      "team_rigor:",
      "team_plan:",
      "team_events:",
      "team-alert:",
      "agent:silence_watch:",
      "smart_shake_decisions:",
      "cache_inv:",
      "cache_fp:",
    ] as const;

    let inboxDeleted = 0;
    let agentsDeleted = 0;
    let orphanEventsDeleted = 0;
    let archivedRootEventsPruned = 0;
    let archivedToolPayloadsTrimmed = 0;
    let staleKvDeleted = 0;
    let staleLogsDeleted = 0;
    let subagentSessionsDeleted = 0;
    let subagentTranscriptEventsDeleted = 0;
    let kvMutated = false;
    const usageBackfillPending = !this.usageStore.getBackfillStatus().done;
    try {
      const r1 = this.db
        .prepare(
          "DELETE FROM session_inbox WHERE delivered_at IS NOT NULL AND delivered_at < ?",
        )
        .run(inboxCutoff);
      inboxDeleted = Number(r1.changes ?? 0);

      const delKvStmt = this.db.prepare("DELETE FROM kv_entries WHERE key = ?");
      const deleteSessionAuxKv = (sid: string): void => {
        for (const prefix of auxSessionKvPrefixes) {
          const ch = Number(delKvStmt.run(`${prefix}${sid}`).changes ?? 0);
          if (ch > 0) {
            kvMutated = true;
            staleKvDeleted += ch;
          }
        }
      };

      const searchDocsToRemove: string[] = [];

      if (subagentSessionsRule.enabled && !usageBackfillPending) {
        // Collect child_session_id values of expired terminal agents before deleting them
        // so their `session:<childId>` KV summary, usage snapshot, and FTS docs are
        // cascade-cleaned (allowing their `event_log` stream to be reclaimed below).
        const staleAgentChildren = this.db
          .prepare(
            `SELECT child_session_id
             FROM agents
             WHERE status IN ('expired', 'failed', 'killed', 'aborted', 'idle')
               AND COALESCE(ended_at, last_activity_at, started_at) < ?
               AND child_session_id IS NOT NULL`,
          )
          .all(agentsCutoff)
          .map((row) =>
            typeof row.child_session_id === "string"
              ? row.child_session_id.trim()
              : "",
          )
          .filter(Boolean);

        const isProtectedArchivedChildStmt =
          staleAgentChildren.length > 0 && !subagentTranscriptsRule.enabled
            ? this.db.prepare(
                `SELECT 1
                 FROM kv_entries
                 WHERE key = ?
                   AND json_extract(value_json, '$.archived') = 1
                   AND json_extract(value_json, '$.parentSessionId') IS NOT NULL
                   AND EXISTS (SELECT 1 FROM event_log e WHERE e.stream_id = ?)`,
              )
            : undefined;

        this.db.exec("BEGIN IMMEDIATE");
        try {
          const r2 = this.db
            .prepare(
              `DELETE FROM agents
               WHERE status IN ('expired', 'failed', 'killed', 'aborted', 'idle')
                 AND COALESCE(ended_at, last_activity_at, started_at) < ?`,
            )
            .run(agentsCutoff);
          agentsDeleted = Number(r2.changes ?? 0);

          for (const cid of staleAgentChildren) {
            if (isProtectedArchivedChildStmt?.get(`session:${cid}`, cid)) {
              // Preserve the archived child's KV summary while `subagentTranscripts`
              // is disabled so its `event_log` stream is never swept as an orphan
              // on this run or any subsequent prune pass.
              continue;
            }
            if (delKvStmt.run(`session:${cid}`).changes > 0) {
              kvMutated = true;
              subagentSessionsDeleted += 1;
              this.usageStore.markSessionDeleted(cid, nowMs);
            }
            deleteSessionAuxKv(cid);
            searchDocsToRemove.push(cid);
          }

          // Also clean up historical leaked subagent child KV summaries (>24h old) whose
          // `agents` row was previously pruned or whose parent session no longer exists.
          // When `subagentTranscripts` is disabled, skip archived child summaries that
          // still own `event_log` rows so those transcripts are never swept as orphans.
          const orphanChildSql = subagentTranscriptsRule.enabled
            ? `SELECT substr(key, 9) AS sid
               FROM kv_entries
               WHERE key >= 'session:' AND key < 'session;'
                 AND updated_at < ?
                 AND json_extract(value_json, '$.parentSessionId') IS NOT NULL
                 AND (
                   NOT EXISTS (
                     SELECT 1 FROM kv_entries p
                     WHERE p.key = 'session:' || json_extract(kv_entries.value_json, '$.parentSessionId')
                   )
                   OR NOT EXISTS (
                     SELECT 1 FROM agents a
                     WHERE a.child_session_id = substr(kv_entries.key, 9)
                   )
                 )`
            : `SELECT substr(key, 9) AS sid
               FROM kv_entries
               WHERE key >= 'session:' AND key < 'session;'
                 AND updated_at < ?
                 AND json_extract(value_json, '$.parentSessionId') IS NOT NULL
                 AND NOT (
                   json_extract(value_json, '$.archived') = 1
                   AND EXISTS (
                     SELECT 1 FROM event_log e
                     WHERE e.stream_id = substr(kv_entries.key, 9)
                   )
                 )
                 AND (
                   NOT EXISTS (
                     SELECT 1 FROM kv_entries p
                     WHERE p.key = 'session:' || json_extract(kv_entries.value_json, '$.parentSessionId')
                   )
                   OR NOT EXISTS (
                     SELECT 1 FROM agents a
                     WHERE a.child_session_id = substr(kv_entries.key, 9)
                   )
                 )`;
          const orphanChildRows = this.db
            .prepare(orphanChildSql)
            .all(orphanCutoff)
            .map((row) => (typeof row.sid === "string" ? row.sid : ""))
            .filter(Boolean);

          for (const cid of orphanChildRows) {
            if (delKvStmt.run(`session:${cid}`).changes > 0) {
              kvMutated = true;
              subagentSessionsDeleted += 1;
              this.usageStore.markSessionDeleted(cid, nowMs);
            }
            deleteSessionAuxKv(cid);
            searchDocsToRemove.push(cid);
          }

          this.db.exec("COMMIT");
        } catch (err) {
          safeRollbackTransaction(this.db);
          throw err;
        }
      }

      if (
        searchDocsToRemove.length > 0 &&
        this.sessionSearch instanceof SqliteSessionSearchStore
      ) {
        this.sessionSearch.removeManySync(searchDocsToRemove);
      }

      if (subagentTranscriptsRule.enabled && !usageBackfillPending) {
        // Reclaim heavy subagent `event_log` transcripts for archived child sessions
        // whose archive age exceeds the configured retention period (default 48 hours).
        const archivedOldChildRows = this.db
          .prepare(
            `SELECT substr(key, 9) AS sid
             FROM kv_entries
             WHERE key >= 'session:' AND key < 'session;'
               AND json_extract(value_json, '$.archived') = 1
               AND json_extract(value_json, '$.parentSessionId') IS NOT NULL
               AND COALESCE(json_extract(value_json, '$.archivedAt'), updated_at) < ?
               AND NOT EXISTS (
                 SELECT 1 FROM agents a
                 WHERE a.child_session_id = substr(kv_entries.key, 9)
                   AND a.status IN ('queued', 'running', 'waiting_approval')
               )`,
          )
          .all(archivedChildEventCutoff)
          .map((row) => (typeof row.sid === "string" ? row.sid : ""))
          .filter(Boolean);

        if (archivedOldChildRows.length > 0) {
          const delStreamStmt = this.db.prepare(
            "DELETE FROM event_log WHERE stream_id = ?",
          );
          this.db.exec("BEGIN IMMEDIATE");
          try {
            for (const cid of archivedOldChildRows) {
              const deleted = Number(delStreamStmt.run(cid).changes ?? 0);
              orphanEventsDeleted += deleted;
              subagentTranscriptEventsDeleted += deleted;
            }
            this.db.exec("COMMIT");
          } catch (err) {
            safeRollbackTransaction(this.db);
            throw err;
          }
        }
      }

      if (archivedTranscriptsRule.enabled) {
        // Tiered pruning for root sessions archived past the retention threshold (default 14 days):
        // keep user prompts & assistant text turns intact; drop thinking/usage telemetry
        // and compact >2.5 KB tool inputs/outputs down to a 1 KB summary.
        const archivedOldRootIds = this.db
          .prepare(
            `SELECT substr(key, 9) AS sid
             FROM kv_entries
             WHERE key >= 'session:' AND key < 'session;'
               AND json_extract(value_json, '$.archived') = 1
               AND json_extract(value_json, '$.parentSessionId') IS NULL
               AND COALESCE(json_extract(value_json, '$.archivedAt'), updated_at) < ?`,
          )
          .all(archivedRootTierCutoff)
          .map((row) => (typeof row.sid === "string" ? row.sid : ""))
          .filter(Boolean);

        if (archivedOldRootIds.length > 0) {
          const delTelemetryStmt = this.db.prepare(
            usageBackfillPending
              ? `DELETE FROM event_log
                 WHERE stream_id = ?
                   AND type = 'session.event'
                   AND event_kind IN (
                     'thinking.delta', 'status.update'
                   )`
              : `DELETE FROM event_log
                 WHERE stream_id = ?
                   AND type = 'session.event'
                   AND event_kind IN (
                     'thinking.delta', 'usage', 'model.resolved', 'status.update'
                   )`,
          );
          const selectHeavyToolStmt = this.db.prepare(
            `SELECT seq, payload_json
             FROM event_log
             WHERE stream_id = ?
               AND type = 'session.event'
               AND event_kind IN ('tool.start', 'tool.end')
               AND (typeof(payload_json) = 'blob' OR length(payload_json) > 2500)`,
          );
          const updatePayloadStmt = this.db.prepare(
            "UPDATE event_log SET payload_json = ? WHERE seq = ?",
          );
          const selectLongSearchDocStmt = this.db.prepare(
            `SELECT rowid, session_id, title, recap, content, cwd, project_cwd, updated_at
             FROM session_search_docs
             WHERE session_id = ? AND length(content) > 4096`,
          );
          let searchDocsTrimmed = false;
          const truncateArchivedText = (val: unknown, limit = 1024): unknown => {
            if (typeof val === "string" && val.length > limit) {
              return `${val.slice(0, limit)}\n… [archived summary truncated: ${val.length} chars]`;
            }
            if (val && typeof val === "object") {
              const raw = JSON.stringify(val);
              if (raw.length > limit) {
                return `${raw.slice(0, limit)}… [archived summary truncated: ${raw.length} chars]`;
              }
            }
            return val;
          };

          this.db.exec("BEGIN IMMEDIATE");
          try {
            for (const rid of archivedOldRootIds) {
              archivedRootEventsPruned += Number(
                delTelemetryStmt.run(rid).changes ?? 0,
              );
              const heavyRows = selectHeavyToolStmt.all(rid);
              for (const row of heavyRows) {
                try {
                  const json = decodeEventPayloadJson(row.payload_json);
                  if (json.length <= 2500) continue;
                  const parsed = JSON.parse(json) as {
                    event?: Record<string, unknown>;
                  };
                  const ev = parsed?.event;
                  if (!ev) continue;
                  let changed = false;
                  if (ev.type === "tool.end" && "output" in ev) {
                    const next = truncateArchivedText(ev.output, 1024);
                    if (next !== ev.output) {
                      ev.output = next;
                      changed = true;
                    }
                  } else if (ev.type === "tool.start" && "input" in ev) {
                    const next = truncateArchivedText(ev.input, 1024);
                    if (next !== ev.input) {
                      ev.input = next;
                      changed = true;
                    }
                  }
                  if (changed) {
                    updatePayloadStmt.run(
                      this.eventLog.encodePayload(JSON.stringify(parsed)),
                      Number(row.seq),
                    );
                    archivedToolPayloadsTrimmed += 1;
                  }
                } catch {
                  // Skip malformed historical payloads
                }
              }

              const longDoc = selectLongSearchDocStmt.get(rid);
              if (longDoc && typeof longDoc.content === "string") {
                const trimmedContent = longDoc.content.slice(0, 4096);
                this.db
                  .prepare(
                    "UPDATE session_search_docs SET content = ? WHERE session_id = ?",
                  )
                  .run(trimmedContent, rid);
                searchDocsTrimmed = true;
              }
            }
            if (searchDocsTrimmed) {
              try {
                this.db.exec("INSERT INTO session_fts(session_fts) VALUES('rebuild');");
              } catch {
                // ignore if FTS disabled
              }
            }
            this.db.exec("COMMIT");
          } catch (err) {
            safeRollbackTransaction(this.db);
            console.warn("[store-sqlite] pruneStaleData archived root tier failed:", err);
          }
        }
      }

      // Strip legacy inline `$.systemPrompt` from archived sessions only when the
      // corresponding archived-transcript retention rule is enabled.
      if (archivedTranscriptsRule.enabled) {
        const stripRootPromptRes = this.db
          .prepare(
            `UPDATE kv_entries
             SET value_json = json_remove(value_json, '$.systemPrompt')
             WHERE key >= 'session:' AND key < 'session;'
               AND json_extract(value_json, '$.archived') = 1
               AND json_extract(value_json, '$.parentSessionId') IS NULL
               AND json_type(value_json, '$.systemPrompt') IS NOT NULL`,
          )
          .run();
        if (Number(stripRootPromptRes.changes ?? 0) > 0) {
          kvMutated = true;
        }
      }
      if (subagentTranscriptsRule.enabled) {
        const stripChildPromptRes = this.db
          .prepare(
            `UPDATE kv_entries
             SET value_json = json_remove(value_json, '$.systemPrompt')
             WHERE key >= 'session:' AND key < 'session;'
               AND json_extract(value_json, '$.archived') = 1
               AND json_extract(value_json, '$.parentSessionId') IS NOT NULL
               AND json_type(value_json, '$.systemPrompt') IS NOT NULL`,
          )
          .run();
        if (Number(stripChildPromptRes.changes ?? 0) > 0) {
          kvMutated = true;
        }
      }

      // Collect existing session IDs once for both orphan stream cleanup and blob GC.
      const sessionRows = this.db
        .prepare(
          `SELECT substr(key, 9) AS sid,
                  json_extract(value_json, '$.promptBlobKey') AS blob_key,
                  json_extract(value_json, '$.prefixSnapshotBlobKey') AS prefix_blob_key
           FROM kv_entries
           WHERE key >= 'session:' AND key < 'session;'`,
        )
        .all();
      const existingSessionIds = new Set<string>();
      const referencedBlobKeys = new Set<string>();
      for (const row of sessionRows) {
        if (typeof row.sid === "string" && row.sid) {
          existingSessionIds.add(row.sid);
        }
        if (typeof row.blob_key === "string" && row.blob_key) {
          referencedBlobKeys.add(row.blob_key);
        }
        if (typeof row.prefix_blob_key === "string" && row.prefix_blob_key) {
          referencedBlobKeys.add(row.prefix_blob_key);
        }
      }

      // When subagentSessions pruning is disabled, also protect any child_session_id
      // referenced by an `agents` row from being swept as an orphan stream or aux KV.
      const protectedChildIds = new Set<string>();
      if (!subagentSessionsRule.enabled) {
        const agentChildRows = this.db
          .prepare(
            "SELECT child_session_id FROM agents WHERE child_session_id IS NOT NULL",
          )
          .all();
        for (const row of agentChildRows) {
          if (typeof row.child_session_id === "string") {
            const trimmed = row.child_session_id.trim();
            if (trimmed) {
              protectedChildIds.add(trimmed);
            }
          }
        }
      }

      // Batch orphan stream, blob GC, orphan aux KV, and TTL log deletes in a single transaction.
      this.db.exec("BEGIN IMMEDIATE");
      try {
        // Orphan `event_log` cleanup via DISTINCT stream_id diff (O(sessions) instead of full scan).
        if (existingSessionIds.size > 0 && !usageBackfillPending) {
          const distinctStreams = this.db
            .prepare(
              "SELECT DISTINCT stream_id FROM event_log WHERE stream_id IS NOT NULL",
            )
            .all();
          const delOrphanStreamStmt = this.db.prepare(
            "DELETE FROM event_log WHERE stream_id = ? AND timestamp < ?",
          );
          for (const row of distinctStreams) {
            const sid = typeof row.stream_id === "string" ? row.stream_id : "";
            if (!sid || existingSessionIds.has(sid) || protectedChildIds.has(sid)) {
              continue;
            }
            orphanEventsDeleted += Number(
              delOrphanStreamStmt.run(sid, orphanCutoff).changes ?? 0,
            );
            deleteSessionAuxKv(sid);
          }

          // Garbage-collect unreferenced blob entries older than 24h.
          const blobRows = this.db
            .prepare(
              `SELECT key
               FROM kv_entries
               WHERE ((key >= 'prompt_blob:' AND key < 'prompt_blob;')
                   OR (key >= 'prefix_snapshot_blob:' AND key < 'prefix_snapshot_blob;'))
                 AND updated_at < ?`,
            )
            .all(orphanCutoff);
          for (const row of blobRows) {
            const key = typeof row.key === "string" ? row.key : "";
            if (!key || referencedBlobKeys.has(key)) continue;
            const ch = Number(delKvStmt.run(key).changes ?? 0);
            if (ch > 0) {
              kvMutated = true;
              staleKvDeleted += ch;
            }
          }
        }

        // Clean up orphan aux KV entries whose session no longer exists (>24h old).
        if (existingSessionIds.size > 0) {
          for (const prefix of auxSessionKvPrefixes) {
            const lastCode = prefix.charCodeAt(prefix.length - 1);
            const upper = prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
            const rows = this.db
              .prepare(
                `SELECT key FROM kv_entries
                 WHERE key >= ? AND key < ? AND updated_at < ?`,
              )
              .all(prefix, upper, orphanCutoff);
            for (const row of rows) {
              const key = typeof row.key === "string" ? row.key : "";
              if (!key.startsWith(prefix)) continue;
              const sid = key.slice(prefix.length);
              if (!sid || existingSessionIds.has(sid) || protectedChildIds.has(sid)) {
                continue;
              }
              const ch = Number(delKvStmt.run(key).changes ?? 0);
              if (ch > 0) {
                kvMutated = true;
                staleKvDeleted += ch;
              }
            }
          }
        }

        // Retention TTLs for previously unbounded log/audit/tracking tables.
        staleLogsDeleted += Number(
          this.db
            .prepare("DELETE FROM autopilot_events WHERE created_at < ?")
            .run(log30dCutoff).changes ?? 0,
        );
        staleLogsDeleted += Number(
          this.db
            .prepare("DELETE FROM secretary_audit WHERE created_at < ?")
            .run(log30dCutoff).changes ?? 0,
        );
        staleLogsDeleted += Number(
          this.db
            .prepare(
              `DELETE FROM secretary_proposals
               WHERE status != 'pending'
                 AND COALESCE(decided_at, created_at) < ?`,
            )
            .run(log30dCutoff).changes ?? 0,
        );
        staleLogsDeleted += Number(
          this.db
            .prepare(
              `DELETE FROM secretary_dispatches
               WHERE status NOT IN ('running', 'needs-user', 'stalled')
                 AND updated_at < ?`,
            )
            .run(log30dCutoff).changes ?? 0,
        );
        staleLogsDeleted += Number(
          this.db
            .prepare("DELETE FROM automation_seen WHERE first_seen_at < ?")
            .run(seen90dCutoff).changes ?? 0,
        );
        staleLogsDeleted += this.usageStore.pruneCountedEvents(seen90dCutoff);
        staleLogsDeleted += Number(
          this.db
            .prepare(
              `DELETE FROM unattended_ledger
               WHERE id NOT IN (
                 WITH RECURSIVE kept(id) AS (
                   SELECT id
                   FROM unattended_ledger
                   WHERE resolved = 0
                     OR COALESCE(resolved_at, created_at) >= ?
                     OR (kind = 'decision' AND seen_at IS NULL AND COALESCE(decider_kind, 'session') != 'user')
                     OR (kind = 'decision' AND reverses_id IS NOT NULL AND COALESCE(status, 'active') = 'active' AND delivery_state IN ('pending', 'undelivered'))
                   UNION
                   SELECT l.reverses_id
                   FROM unattended_ledger l
                   JOIN kept k ON l.id = k.id
                   WHERE l.reverses_id IS NOT NULL
                   UNION
                   SELECT l.reversed_by_id
                   FROM unattended_ledger l
                   JOIN kept k ON l.id = k.id
                   WHERE l.reversed_by_id IS NOT NULL
                 )
                 SELECT id FROM kept
               )`,
            )
            .run(log30dCutoff).changes ?? 0,
        );
        this.db.exec("COMMIT");
      } catch (err) {
        safeRollbackTransaction(this.db);
        throw err;
      }

      const freelistRow = this.db.prepare("PRAGMA freelist_count").get();
      const freelistCount =
        freelistRow && typeof freelistRow.freelist_count === "number"
          ? freelistRow.freelist_count
          : 0;
      let truncatedWal = false;
      if (freelistCount > 0) {
        const avRow = this.db.prepare("PRAGMA auto_vacuum").get();
        const autoVacuumMode =
          avRow && typeof avRow.auto_vacuum === "number" ? avRow.auto_vacuum : 0;
        if (autoVacuumMode === 0 && freelistCount >= 1024) {
          this.db.exec(
            "PRAGMA auto_vacuum = INCREMENTAL; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);",
          );
          truncatedWal = true;
        } else if (autoVacuumMode === 2) {
          let remaining = freelistCount;
          for (let batch = 0; batch < 64 && remaining > 0; batch += 1) {
            this.db.exec("PRAGMA incremental_vacuum(8192);");
            const nextRow = this.db.prepare("PRAGMA freelist_count").get();
            const nextRemaining =
              nextRow && typeof nextRow.freelist_count === "number"
                ? nextRow.freelist_count
                : 0;
            if (nextRemaining >= remaining) {
              break;
            }
            remaining = nextRemaining;
          }
          if (freelistCount >= 512) {
            this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
            truncatedWal = true;
          }
        }
      }
      if (!truncatedWal) {
        this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
      }
      this.db.exec("PRAGMA optimize;");
    } catch (err) {
      // Best-effort maintenance; never fail startup or shutdown, but surface failures.
      console.warn("[store-sqlite] pruneStaleData failed:", err);
    } finally {
      if (kvMutated && this.kv instanceof SqliteKvStore) {
        this.kv.clearCache();
      }
    }
    this.shrinkMemory();
    return {
      inboxDeleted,
      agentsDeleted,
      orphanEventsDeleted,
      ...(archivedRootEventsPruned > 0 ? { archivedRootEventsPruned } : {}),
      ...(archivedToolPayloadsTrimmed > 0 ? { archivedToolPayloadsTrimmed } : {}),
      ...(staleKvDeleted > 0 ? { staleKvDeleted } : {}),
      ...(staleLogsDeleted > 0 ? { staleLogsDeleted } : {}),
      ...(subagentSessionsDeleted > 0 ? { subagentSessionsDeleted } : {}),
      ...(subagentTranscriptEventsDeleted > 0
        ? { subagentTranscriptEventsDeleted }
        : {}),
    };
  }

  private readMetaNumber(key: string): number {
    return Number(
      this.db.prepare("SELECT value FROM store_meta WHERE key = ?").get(key)?.value ?? 0,
    );
  }

  private writeMetaNumber(key: string, value: number): void {
    this.db
      .prepare("INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)")
      .run(key, String(value));
  }

  /** Free space inside and between pages, whichever build left it there. */
  private measureUnusedBytes(): number {
    try {
      const row = this.db.prepare("SELECT sum(unused) AS bytes FROM dbstat").get();
      return Number(row?.bytes ?? 0) + this.reclaimableBytes();
    } catch {
      // Some SQLite builds have no dbstat table.
      return this.reclaimableBytes();
    }
  }

  compressEvents(maxRows: number): EventCompressionProgress {
    if (this.closed) {
      return { done: true, progress: 1, savedBytes: 0, looseBytes: 0 };
    }
    if (!this.eventLog.compressPayloads) {
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
      this.writeMetaNumber("min_reader_version", COMPRESSED_PAYLOAD_FORMAT);
      this.eventLog.compressPayloads = true;
    }
    const rows = this.db
      .prepare(
        "SELECT seq, payload_json FROM event_log WHERE seq > ? ORDER BY seq LIMIT ?",
      )
      .all(this.readMetaNumber("compressed_through_seq"), maxRows);
    let savedBytes = this.readMetaNumber("saved_bytes");
    if (rows.length > 0) {
      const update = this.db.prepare(
        "UPDATE event_log SET payload_json = ? WHERE seq = ?",
      );
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of rows) {
          if (typeof row.payload_json !== "string") continue;
          const packed = encodeEventPayloadJson(row.payload_json);
          if (typeof packed === "string") continue;
          update.run(packed, Number(row.seq));
          savedBytes += Buffer.byteLength(row.payload_json) - packed.byteLength;
        }
        this.writeMetaNumber("compressed_through_seq", Number(rows.at(-1)!.seq));
        this.writeMetaNumber("saved_bytes", savedBytes);
        this.db.exec("COMMIT");
      } catch (err) {
        safeRollbackTransaction(this.db);
        throw err;
      }
      this.db.prepare("PRAGMA incremental_vacuum(256)").all();
    }
    if (rows.length < maxRows) {
      // Even a freshly compacted database has some unused space; only count what came after.
      const looseBytes = Math.max(
        0,
        this.measureUnusedBytes() - this.readMetaNumber("unused_after_compaction"),
      );
      return { done: true, progress: 1, savedBytes, looseBytes };
    }
    const lastSeq = Number(
      this.db.prepare("SELECT max(seq) AS seq FROM event_log").get()?.seq ?? 0,
    );
    const progress = lastSeq > 0 ? Number(rows.at(-1)!.seq) / lastSeq : 1;
    return { done: false, progress, savedBytes, looseBytes: 0 };
  }

  reclaimableBytes(): number {
    if (this.closed) {
      return 0;
    }
    try {
      const freelistRow = this.db.prepare("PRAGMA freelist_count").get();
      const pageSizeRow = this.db.prepare("PRAGMA page_size").get();
      const freelistCount =
        freelistRow && typeof freelistRow.freelist_count === "number"
          ? freelistRow.freelist_count
          : 0;
      const pageSize =
        pageSizeRow && typeof pageSizeRow.page_size === "number"
          ? pageSizeRow.page_size
          : 0;
      return Math.max(0, freelistCount * pageSize);
    } catch {
      return 0;
    }
  }

  private measureDbBytes(): number {
    if (this.filename === ":memory:") {
      return 0;
    }
    let total = 0;
    for (const candidate of [this.filename, `${this.filename}-wal`]) {
      try {
        total += fs.statSync(candidate).size;
      } catch {
        // file may not exist
      }
    }
    return total;
  }

  compactStorage(options?: {
    readonly vacuum?: boolean;
    readonly nowMs?: number;
    readonly prune?: boolean;
    readonly policy?: StorageRetentionPolicy;
  }): StorageCompactResult {
    if (this.closed) {
      return {
        beforeBytes: 0,
        afterBytes: 0,
        reclaimedBytes: 0,
        vacuumed: false,
        pruned: {
          inboxDeleted: 0,
          agentsDeleted: 0,
          orphanEventsDeleted: 0,
        },
      };
    }
    const beforeBytes = this.measureDbBytes();
    const shouldPrune = options?.prune ?? true;
    const pruned: StoragePruneResult = shouldPrune
      ? this.pruneStaleData(options?.nowMs ?? Date.now(), options?.policy)
      : {
          inboxDeleted: 0,
          agentsDeleted: 0,
          orphanEventsDeleted: 0,
        };
    let vacuumed = false;
    try {
      if (options?.vacuum) {
        this.db.exec("VACUUM;");
        vacuumed = true;
        if (this.eventLog.compressPayloads) {
          this.writeMetaNumber("unused_after_compaction", this.measureUnusedBytes());
        }
      } else {
        const avRow = this.db.prepare("PRAGMA auto_vacuum").get();
        const autoVacuumMode =
          avRow && typeof avRow.auto_vacuum === "number" ? avRow.auto_vacuum : 0;
        if (autoVacuumMode === 2) {
          this.db.exec("PRAGMA incremental_vacuum;");
        }
      }
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      this.db.exec("PRAGMA optimize;");
    } catch {
      // Best-effort compaction
    }
    this.shrinkMemory();
    const afterBytes = this.measureDbBytes();
    return {
      beforeBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      vacuumed,
      pruned,
    };
  }

  shrinkMemory(): void {
    if (this.closed) {
      return;
    }
    try {
      this.db.exec("PRAGMA shrink_memory;");
    } catch {
      // Ignore shrink_memory errors on unsupported drivers
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.db.exec("PRAGMA optimize;");
    } catch {
      // Ignore optimize failure on close
    }
    this.db.close();
  }
}

// Bump whenever a migration below changes; v16 drops redundant indexes and migrates FTS5 to external-content.
const SCHEMA_USER_VERSION = 27;

const EXPECTED_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  kv_entries: ["key", "value_json", "updated_at"],
  event_log: [
    "seq",
    "id",
    "type",
    "timestamp",
    "stream_id",
    "payload_json",
    "event_kind",
  ],
  session_inbox: [
    "id",
    "session_id",
    "kind",
    "source_id",
    "payload_json",
    "created_at",
    "delivered_at",
    "attempt",
  ],
  agents: [
    "id",
    "name",
    "parent_session_id",
    "child_session_id",
    "thread_id",
    "role",
    "model",
    "served_model",
    "served_models_json",
    "thinking_level",
    "status",
    "assignment",
    "context",
    "solution_space",
    "output_schema",
    "isolation_json",
    "pending_spec_json",
    "request_count",
    "request_budget",
    "tokens",
    "cost",
    "lines_added",
    "lines_removed",
    "continuation_count",
    "started_at",
    "ended_at",
    "last_activity_at",
    "last_activity",
    "yield_json",
    "error",
    "dismissed_at",
    "review_state_json",
    "depth",
  ],
  session_search_docs: [
    "session_id",
    "cwd",
    "project_cwd",
    "title",
    "recap",
    "content",
    "updated_at",
    "last_indexed_seq",
  ],
  prompt_history: [
    "id",
    "text",
    "text_norm",
    "cwd",
    "cwd_key",
    "count",
    "created_at",
    "updated_at",
  ],
  command_usage: ["name", "count", "last_used_at"],
  unattended_state: [
    "scope",
    "batch_id",
    "repo_root",
    "active",
    "note",
    "alert",
    "started_at",
    "auto_continue_count",
    "no_tool_turns",
    "updated_at",
  ],
  unattended_ledger: [
    "id",
    "code",
    "batch_id",
    "repo_root",
    "session_id",
    "kind",
    "summary",
    "detail",
    "payload_json",
    "source",
    "resolved",
    "resolved_choice",
    "resolved_note",
    "created_at",
    "resolved_at",
    "event_key",
    "decider_kind",
    "decider_id",
    "decider_label",
    "reversible",
    "irreversible_reason",
    "status",
    "reverses_id",
    "reversed_by_id",
    "delivery_state",
    "delivery_attempts",
    "delivery_error",
    "delivery_session_id",
    "delivery_updated_at",
    "seen_at",
  ],
  automations: [
    "id",
    "name",
    "description",
    "scope_kind",
    "project_id",
    "cwd",
    "enabled",
    "trigger_json",
    "source_json",
    "action_json",
    "policy_json",
    "state_json",
    "metadata_json",
    "created_at",
    "updated_at",
  ],
  automation_runs: [
    "id",
    "automation_id",
    "trigger",
    "status",
    "skip_reason",
    "skip_count",
    "started_at",
    "finished_at",
    "items_json",
    "session_ids_json",
    "tokens",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "error",
  ],
  automation_token_days: [
    "automation_id",
    "day",
    "tokens",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
  ],
  automation_seen: [
    "automation_id",
    "item_key",
    "first_seen_at",
    "run_id",
    "status",
  ],
  devices: [
    "id",
    "name",
    "platform",
    "token_hash",
    "scopes",
    "push_token",
    "apns_env",
    "created_at",
    "last_seen_at",
    "revoked_at",
  ],
  secretary_proposals: [
    "id",
    "secretary_id",
    "kind",
    "payload_json",
    "status",
    "origin_session_id",
    "external_dedupe_key",
    "external_submitter_key",
    "created_at",
    "decided_at",
    "result_json",
  ],
  secretary_dispatches: [
    "session_id",
    "secretary_id",
    "origin",
    "origin_session_id",
    "project_id",
    "project_name",
    "cwd",
    "goal",
    "auto_continue_count",
    "max_continues",
    "status",
    "last_outcome",
    "last_report_key",
    "created_at",
    "updated_at",
    "reported_at",
  ],
  secretary_grants: ["session_id", "secretary_id", "granted_by", "created_at"],
  secretary_notes: [
    "id",
    "secretary_id",
    "kind",
    "cwd",
    "project_name",
    "text",
    "created_at",
    "updated_at",
  ],
  secretary_audit: [
    "id",
    "secretary_id",
    "origin_session_id",
    "action",
    "target_id",
    "status",
    "detail_json",
    "created_at",
  ],
  autopilot_runs: [
    "cwd",
    "enabled",
    "mode",
    "batch_size",
    "current_batch",
    "driver_id",
    "driver_label",
    "driver_epoch",
    "driver_switched",
    "confirm_batches",
    "pending_batch_approval_json",
    "queued_ids_json",
    "stopped_reason",
    "paused_automation_ids_json",
    "consecutive_high_failure_batches",
    "waiting_for_session",
    "target_count",
    "ids_only",
    "draining",
    "queue_hold_json",
    "driver_watch_json",
    "updated_at",
  ],
  autopilot_items: [
    "cwd",
    "batch",
    "issue_id",
    "title",
    "session_id",
    "model",
    "model_reason",
    "state",
    "skip_reason",
    "skip_blockers_json",
    "retries",
    "started_at",
    "finished_at",
    "issue_snapshot_json",
    "user_wait_json",
    "timeline_json",
  ],
  autopilot_events: [
    "cwd",
    "seq",
    "kind",
    "actionable",
    "batch",
    "issue_id",
    "session_id",
    "title",
    "payload_json",
    "created_at",
  ],
  ...USAGE_EXPECTED_TABLE_COLUMNS,
};

const ADDITIVE_COLUMN_MIGRATIONS: Readonly<
  Record<string, readonly (readonly [string, string])[]>
> = {
  agents: [
    ["pending_spec_json", "TEXT"],
    ["served_model", "TEXT"],
    ["served_models_json", "TEXT"],
    ["dismissed_at", "INTEGER"],
    ["thread_id", "TEXT"],
    ["review_state_json", "TEXT"],
  ],
  unattended_state: [
    ["batch_id", "TEXT"],
    ["alert", "TEXT"],
  ],
  unattended_ledger: [
    ["code", "TEXT"],
    ["batch_id", "TEXT"],
    ["payload_json", "TEXT"],
    ["resolved_choice", "TEXT"],
    // v23: unified delegated decision ledger & reversal tracking
    ["event_key", "TEXT"],
    ["decider_kind", "TEXT"],
    ["decider_id", "TEXT"],
    ["decider_label", "TEXT"],
    ["reversible", "INTEGER"],
    ["irreversible_reason", "TEXT"],
    ["status", "TEXT"],
    ["reverses_id", "TEXT"],
    ["reversed_by_id", "TEXT"],
    ["delivery_state", "TEXT"],
    ["delivery_attempts", "INTEGER"],
    ["delivery_error", "TEXT"],
    ["delivery_session_id", "TEXT"],
    ["delivery_updated_at", "INTEGER"],
    ["seen_at", "INTEGER"],
  ],
  automation_runs: [
    ["tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["input_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["output_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["cache_read_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["cache_write_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ],
  automations: [["metadata_json", "TEXT"]],
  automation_token_days: [
    ["input_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["output_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["cache_read_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["cache_write_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ],
  secretary_proposals: [
    ["external_dedupe_key", "TEXT"],
    ["external_submitter_key", "TEXT"],
  ],
  secretary_dispatches: [["origin", "TEXT NOT NULL DEFAULT 'dispatch'"]],
  autopilot_runs: [
    ["waiting_for_session", "INTEGER NOT NULL DEFAULT 0"],
    ["driver_id", "TEXT"],
    ["driver_label", "TEXT"],
    ["confirm_batches", "INTEGER NOT NULL DEFAULT 0"],
    ["pending_batch_approval_json", "TEXT"],
    ["queued_ids_json", "TEXT"],
    ["target_count", "INTEGER"],
    ["ids_only", "INTEGER NOT NULL DEFAULT 0"],
    ["draining", "INTEGER NOT NULL DEFAULT 0"],
    ["queue_hold_json", "TEXT"],
    ["driver_epoch", "INTEGER"],
    ["driver_watch_json", "TEXT"],
    ["driver_switched", "INTEGER NOT NULL DEFAULT 0"],
  ],
  autopilot_items: [
    ["issue_snapshot_json", "TEXT"],
    ["user_wait_json", "TEXT"],
    ["timeline_json", "TEXT"],
    ["skip_blockers_json", "TEXT"],
    ["started_at", "INTEGER"],
  ],
  event_log: [["event_kind", "TEXT"]],
  session_search_docs: [["last_indexed_seq", "INTEGER NOT NULL DEFAULT 0"]],
};

interface MigrationIndexSpec {
  readonly name: string;
  readonly table: string;
  readonly requiredColumns: readonly string[];
  readonly sql: string;
}

const MIGRATION_INDEXES: readonly MigrationIndexSpec[] = [
  {
    name: "idx_unattended_ledger_batch",
    table: "unattended_ledger",
    requiredColumns: ["batch_id", "created_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_unattended_ledger_batch ON unattended_ledger (batch_id, created_at)",
  },
  {
    name: "idx_unattended_ledger_event_key",
    table: "unattended_ledger",
    requiredColumns: ["event_key"],
    sql: "CREATE UNIQUE INDEX IF NOT EXISTS idx_unattended_ledger_event_key ON unattended_ledger (event_key) WHERE event_key IS NOT NULL",
  },
  {
    name: "idx_unattended_ledger_decider",
    table: "unattended_ledger",
    requiredColumns: ["decider_kind", "status", "created_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_unattended_ledger_decider ON unattended_ledger (decider_kind, status, created_at)",
  },
  {
    name: "idx_unattended_ledger_seen",
    table: "unattended_ledger",
    requiredColumns: ["kind", "seen_at", "created_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_unattended_ledger_seen ON unattended_ledger (kind, seen_at, created_at)",
  },
  {
    name: "idx_unattended_ledger_links",
    table: "unattended_ledger",
    requiredColumns: ["reverses_id", "reversed_by_id"],
    sql: "CREATE INDEX IF NOT EXISTS idx_unattended_ledger_links ON unattended_ledger (reverses_id, reversed_by_id)",
  },
  {
    name: "idx_event_log_stream_kind_seq",
    table: "event_log",
    requiredColumns: ["stream_id", "event_kind", "seq"],
    sql: "CREATE INDEX IF NOT EXISTS idx_event_log_stream_kind_seq ON event_log (stream_id, event_kind, seq)",
  },
  {
    name: "idx_secretary_proposals_external_dedupe",
    table: "secretary_proposals",
    requiredColumns: ["external_dedupe_key"],
    sql: "CREATE UNIQUE INDEX IF NOT EXISTS idx_secretary_proposals_external_dedupe ON secretary_proposals (external_dedupe_key) WHERE external_dedupe_key IS NOT NULL",
  },
  {
    name: "idx_secretary_proposals_external_submitter",
    table: "secretary_proposals",
    requiredColumns: ["external_submitter_key", "status", "created_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_secretary_proposals_external_submitter ON secretary_proposals (external_submitter_key, status, created_at DESC) WHERE external_submitter_key IS NOT NULL",
  },
  {
    name: "idx_autopilot_events_created_at",
    table: "autopilot_events",
    requiredColumns: ["created_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_autopilot_events_created_at ON autopilot_events (created_at)",
  },
  {
    name: "idx_secretary_audit_created_at",
    table: "secretary_audit",
    requiredColumns: ["created_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_secretary_audit_created_at ON secretary_audit (created_at)",
  },
  {
    name: "idx_automation_seen_first_seen_at",
    table: "automation_seen",
    requiredColumns: ["first_seen_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_automation_seen_first_seen_at ON automation_seen (first_seen_at)",
  },
  {
    name: "idx_secretary_notes_secretary_created",
    table: "secretary_notes",
    requiredColumns: ["secretary_id", "created_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_secretary_notes_secretary_created ON secretary_notes (secretary_id, created_at)",
  },
  {
    name: "idx_secretary_grants_secretary_created",
    table: "secretary_grants",
    requiredColumns: ["secretary_id", "created_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_secretary_grants_secretary_created ON secretary_grants (secretary_id, created_at)",
  },
  {
    name: "idx_unattended_ledger_delivery_state",
    table: "unattended_ledger",
    requiredColumns: ["delivery_state"],
    sql: "CREATE INDEX IF NOT EXISTS idx_unattended_ledger_delivery_state ON unattended_ledger (delivery_state)",
  },
  ...USAGE_MIGRATION_INDEXES,
];

interface MigrationStepFailure {
  readonly step: string;
  readonly message: string;
}

interface SchemaIssues {
  readonly missingTables: readonly string[];
  readonly missingColumns: readonly { readonly table: string; readonly columns: readonly string[] }[];
  readonly legacyAutopilotItems: boolean;
  readonly missingIndexes: readonly string[];
}

function formatMigrationError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hintForMigrationErrors(messages: readonly string[]): string {
  const combined = messages.join(" ").toLowerCase();
  const hints: string[] = [];
  if (combined.includes("readonly") || combined.includes("read-only")) {
    hints.push(
      "The database file or its directory appears to be read-only. Make it writable and restart Mira.",
    );
  }
  if (combined.includes("full") || combined.includes("nospc")) {
    hints.push("Disk space appears to be full. Free up space and restart Mira.");
  }
  if (combined.includes("busy") || combined.includes("locked")) {
    hints.push(
      "The database is locked by another process. Close other Mira instances using it and restart Mira.",
    );
  }
  return hints.join(" ");
}

function listTableColumnNames(db: LowLevelDatabase, table: string): Set<string> {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((c) => String(c.name)),
  );
}

function readUserVersion(db: LowLevelDatabase): number {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
}

const DB_WIDE_SQLITE_CODES = new Set([
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_READONLY",
  "SQLITE_IOERR",
  "SQLITE_CORRUPT",
  "SQLITE_FULL",
  "SQLITE_NOTADB",
]);

const DB_WIDE_SQLITE_ERRNOS = new Set([5, 6, 8, 10, 11, 13, 26]);

function isDbWideMigrationError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const code = "code" in err ? (err as { code?: unknown }).code : undefined;
    if (typeof code === "string") {
      const baseCode = code.split("_").slice(0, 2).join("_");
      if (DB_WIDE_SQLITE_CODES.has(code) || DB_WIDE_SQLITE_CODES.has(baseCode)) {
        return true;
      }
    }
    const errcode =
      "errcode" in err ? (err as { errcode?: unknown }).errcode : undefined;
    if (typeof errcode === "number" && DB_WIDE_SQLITE_ERRNOS.has(errcode & 0xff)) {
      return true;
    }
  }
  return /readonly|read-only|disk is full|database is locked|database is busy|disk i\/o error|malformed|not a database/i.test(
    formatMigrationError(err),
  );
}

function inspectSchemaIssues(db: LowLevelDatabase): SchemaIssues {
  const catalogRows = db
    .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'index')")
    .all();
  const tables = new Set<string>();
  const indexes = new Set<string>();
  for (const row of catalogRows) {
    const name = String(row.name);
    if (row.type === "table") {
      tables.add(name);
    } else if (row.type === "index") {
      indexes.add(name);
    }
  }

  const missingTables: string[] = [];
  const missingColumns: { table: string; columns: string[] }[] = [];
  let legacyAutopilotItems = false;

  for (const [table, expectedCols] of Object.entries(EXPECTED_TABLE_COLUMNS)) {
    if (!tables.has(table)) {
      missingTables.push(table);
      continue;
    }
    const existing = listTableColumnNames(db, table);
    if (table === "autopilot_items" && existing.has("issue_number")) {
      legacyAutopilotItems = true;
    }
    const absent = expectedCols.filter((colName) => !existing.has(colName));
    if (absent.length > 0) {
      missingColumns.push({ table, columns: absent });
    }
  }

  const missingIndexes = MIGRATION_INDEXES.map((spec) => spec.name).filter(
    (name) => !indexes.has(name),
  );

  return { missingTables, missingColumns, legacyAutopilotItems, missingIndexes };
}

function hasCriticalSchemaIssues(issues: SchemaIssues): boolean {
  return (
    issues.missingTables.length > 0 ||
    issues.missingColumns.length > 0 ||
    issues.legacyAutopilotItems
  );
}

function hasAnySchemaIssues(issues: SchemaIssues): boolean {
  return hasCriticalSchemaIssues(issues) || issues.missingIndexes.length > 0;
}

function formatSchemaIssues(issues: SchemaIssues): string {
  const parts: string[] = [];
  if (issues.missingTables.length > 0) {
    parts.push(`missing tables: ${issues.missingTables.join(", ")}`);
  }
  if (issues.legacyAutopilotItems) {
    parts.push("autopilot_items still uses legacy issue_number schema");
  }
  for (const entry of issues.missingColumns) {
    parts.push(`${entry.table} missing columns: ${entry.columns.join(", ")}`);
  }
  if (issues.missingIndexes.length > 0) {
    parts.push(`missing indexes: ${issues.missingIndexes.join(", ")}`);
  }
  return parts.join("; ");
}

function buildMigrationFailureMessage(
  filename: string,
  fromVersion: number,
  failedSteps: readonly MigrationStepFailure[],
  issues: SchemaIssues,
): string {
  const action =
    fromVersion < SCHEMA_USER_VERSION
      ? `Failed to upgrade database ${filename} from schema version ${fromVersion} to ${SCHEMA_USER_VERSION}`
      : `Failed to repair database ${filename} (schema version ${SCHEMA_USER_VERSION})`;
  const stepDetail =
    failedSteps.length > 0
      ? ` (failed steps: ${failedSteps.map((s) => `${s.step}: ${s.message}`).join("; ")})`
      : "";
  const issueDetail = hasAnySchemaIssues(issues)
    ? ` Schema check failed: ${formatSchemaIssues(issues)}.`
    : "";
  const hint = hintForMigrationErrors(failedSteps.map((s) => s.message));
  return `${action}${stepDetail}.${issueDetail} Your existing data was not deleted or reset.${hint ? ` ${hint}` : ""}`;
}

function warnMigrationFailures(
  filename: string,
  fromVersion: number,
  failedSteps: readonly MigrationStepFailure[],
  issues: SchemaIssues,
): void {
  const stepDetail = failedSteps.map((s) => `${s.step}: ${s.message}`).join("; ");
  const issueDetail = hasAnySchemaIssues(issues)
    ? ` Incomplete schema: ${formatSchemaIssues(issues)}.`
    : "";
  const hint = hintForMigrationErrors(failedSteps.map((s) => s.message));
  const versionNote =
    fromVersion < SCHEMA_USER_VERSION
      ? ` Keeping schema version at ${fromVersion} so it will be retried on the next start.`
      : " Missing items will be retried on the next start.";
  console.warn(
    `[mira store-sqlite] Database migration for ${filename} did not finish (${stepDetail}).${issueDetail}${versionNote} Your existing data was not deleted or reset.${hint ? ` ${hint}` : ""}`,
  );
}

function safeRollbackTransaction(db: LowLevelDatabase): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    // SQLite may have already rolled back on a fatal error (e.g. SQLITE_FULL/IOERR)
  }
}

function backfillMissingEventKinds(db: LowLevelDatabase): void {
  db.exec(`
    UPDATE event_log
    SET event_kind = COALESCE(
      json_extract(payload_json, '$.event.type'),
      json_extract(payload_json, '$.type')
    )
    WHERE event_kind IS NULL AND typeof(payload_json) = 'text' AND json_valid(payload_json)
  `);
  const blobRows = db
    .prepare(
      "SELECT seq, payload_json FROM event_log WHERE event_kind IS NULL AND typeof(payload_json) = 'blob'",
    )
    .all();
  if (blobRows.length === 0) return;
  const updateStmt = db.prepare(
    "UPDATE event_log SET event_kind = ? WHERE seq = ? AND event_kind IS NULL",
  );
  for (const row of blobRows) {
    try {
      const parsed: unknown = JSON.parse(decodeEventPayloadJson(row.payload_json));
      const kind = extractEventKind(parsed);
      if (kind) {
        updateStmt.run(kind, Number(row.seq));
      }
    } catch {
      // Skip corrupted historical blob payload
    }
  }
}

function runSqliteSchemaMigrations(db: LowLevelDatabase, filename: string): void {
  const initialVersion = readUserVersion(db);
  // Leave databases from newer schema versions untouched (incompatible data formats
  // are already refused by assertReadableStore).
  if (initialVersion > SCHEMA_USER_VERSION) {
    return;
  }

  const initialIssues = inspectSchemaIssues(db);
  if (initialVersion === SCHEMA_USER_VERSION && !hasAnySchemaIssues(initialIssues)) {
    return;
  }

  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (err) {
    const failure: MigrationStepFailure = {
      step: "begin_transaction",
      message: formatMigrationError(err),
    };
    if (hasCriticalSchemaIssues(initialIssues)) {
      throw new Error(
        buildMigrationFailureMessage(filename, initialVersion, [failure], initialIssues),
      );
    }
    warnMigrationFailures(filename, initialVersion, [failure], initialIssues);
    return;
  }

  let txnActive = true;
  let savepointCounter = 0;
  const failedSteps: MigrationStepFailure[] = [];

  const runStep = (step: string, fn: () => void): boolean => {
    if (!txnActive) return false;
    const spName = `mira_mig_${++savepointCounter}`;
    try {
      db.exec(`SAVEPOINT ${spName}`);
    } catch (err) {
      failedSteps.push({ step, message: formatMigrationError(err) });
      txnActive = false;
      return false;
    }
    try {
      fn();
      db.exec(`RELEASE SAVEPOINT ${spName}`);
      return true;
    } catch (err) {
      failedSteps.push({ step, message: formatMigrationError(err) });
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
      } catch (rollbackErr) {
        const msg = formatMigrationError(rollbackErr);
        if (/no such savepoint|no transaction is active/i.test(msg)) {
          txnActive = false;
        }
      }
      if (isDbWideMigrationError(err)) {
        txnActive = false;
      }
      return false;
    }
  };

  let lockedVersion = initialVersion;
  try {
    // Re-check inside BEGIN IMMEDIATE so concurrent startups serialize cleanly
    // and the second process observes the completed upgrade as a no-op.
    lockedVersion = readUserVersion(db);
    if (lockedVersion > SCHEMA_USER_VERSION) {
      db.exec("COMMIT");
      txnActive = false;
      return;
    }

    const lockedIssues = inspectSchemaIssues(db);
    const isVersionUpgrade = lockedVersion < SCHEMA_USER_VERSION;
    if (!isVersionUpgrade && !hasAnySchemaIssues(lockedIssues)) {
      db.exec("COMMIT");
      txnActive = false;
      return;
    }

    // 1. Rebuild legacy autopilot_items (issue_number -> issue_id) atomically before
    // additive columns are checked. Uses a distinct temp table name so a leftover
    // `autopilot_items_v8` from a pre-fix interrupted upgrade never blocks retry.
    if (lockedIssues.legacyAutopilotItems) {
      runStep("autopilot_items_v8", () => {
        db.exec(`
          CREATE TABLE autopilot_items_v8_tmp (
            cwd TEXT NOT NULL,
            batch INTEGER NOT NULL,
            issue_id TEXT NOT NULL,
            title TEXT NOT NULL,
            session_id TEXT,
            model TEXT,
            model_reason TEXT,
            state TEXT NOT NULL,
            skip_reason TEXT,
            retries INTEGER NOT NULL DEFAULT 0,
            finished_at INTEGER,
            PRIMARY KEY (cwd, batch, issue_id)
          );
          INSERT INTO autopilot_items_v8_tmp (
            cwd, batch, issue_id, title, session_id, model, model_reason,
            state, skip_reason, retries, finished_at
          )
          SELECT
            cwd, batch, 'github:' || CAST(issue_number AS TEXT), title, session_id, model, model_reason,
            state, skip_reason, retries, finished_at
          FROM autopilot_items;
          DROP TABLE autopilot_items;
          ALTER TABLE autopilot_items_v8_tmp RENAME TO autopilot_items;
        `);
      });
    }

    // 2. Additive column migrations for every migrated table.
    let startedAtJustAdded = false;
    const postColumnSets = new Map<string, Set<string>>();

    for (const [table, cols] of Object.entries(ADDITIVE_COLUMN_MIGRATIONS)) {
      if (!txnActive) break;
      if (lockedIssues.missingTables.includes(table)) continue;

      if (table === "event_log") {
        const beforeCols = listTableColumnNames(db, table);
        if (!beforeCols.has("event_kind")) {
          runStep("event_log", () => {
            db.exec("ALTER TABLE event_log ADD COLUMN event_kind TEXT");
            backfillMissingEventKinds(db);
          });
        }
        postColumnSets.set(table, listTableColumnNames(db, table));
        continue;
      }

      const existingCols = listTableColumnNames(db, table);
      if (table === "autopilot_items" && existingCols.has("issue_number")) {
        // Legacy rebuild failed; do not layer v8+ columns onto the old table shape.
        postColumnSets.set(table, existingCols);
        continue;
      }

      const missingCols = cols.filter(([colName]) => !existingCols.has(colName));
      if (missingCols.length > 0) {
        const ok = runStep(table, () => {
          for (const [colName, colType] of missingCols) {
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colType}`);
          }
        });
        if (ok && table === "autopilot_items") {
          startedAtJustAdded = missingCols.some(([name]) => name === "started_at");
        }
      }
      postColumnSets.set(table, listTableColumnNames(db, table));
    }

    // 3. Indexes introduced by migrations (each isolated so one index conflict,
    // such as duplicate event_key rows, does not block unrelated indexes).
    for (const spec of MIGRATION_INDEXES) {
      if (!txnActive) break;
      const colSet = postColumnSets.get(spec.table);
      if (!colSet) continue;
      if (!spec.requiredColumns.every((col) => colSet.has(col))) continue;
      if (!isVersionUpgrade && !lockedIssues.missingIndexes.includes(spec.name)) {
        continue;
      }
      runStep(spec.name, () => {
        db.exec(spec.sql);
      });
    }

    // 4. Historical data backfills and redundant index cleanup.
    if (
      txnActive &&
      isVersionUpgrade &&
      !lockedIssues.missingTables.includes("unattended_ledger") &&
      !failedSteps.some((f) => f.step === "unattended_ledger")
    ) {
      runStep("unattended_ledger_incidents", () => {
        // Migrate historical stall / auto-continue-cap blockers to `incident`
        db.exec(
          `UPDATE unattended_ledger
           SET kind = 'incident', resolved = 1, resolved_at = COALESCE(resolved_at, created_at)
           WHERE kind = 'blocker'
             AND (
               summary LIKE '%判定停滞%'
               OR summary LIKE '%连续%轮无工具调用%'
               OR summary LIKE '%自动续跑已达上限%'
               OR summary LIKE '%已达上限%轮%'
             )`,
        );
      });
    }

    const autopilotItemsCols = postColumnSets.get("autopilot_items");
    if (
      txnActive &&
      autopilotItemsCols?.has("started_at") &&
      !autopilotItemsCols.has("issue_number") &&
      (isVersionUpgrade || startedAtJustAdded)
    ) {
      runStep("autopilot_items_started_at_backfill", () => {
        backfillAutopilotItemStartedAt(db);
      });
    }

    if (txnActive && isVersionUpgrade) {
      runStep("drop_redundant_indexes", () => {
        db.exec(`
          DROP INDEX IF EXISTS idx_event_log_type_seq;
          DROP INDEX IF EXISTS idx_devices_token_hash;
          DROP INDEX IF EXISTS idx_autopilot_items_cwd_batch;
          DROP INDEX IF EXISTS idx_usage_daily_day;
          DROP INDEX IF EXISTS idx_usage_daily_day_session;
        `);
      });
    }

    if (
      txnActive &&
      !lockedIssues.missingTables.includes("usage_meta") &&
      !failedSteps.some((f) => f.step === "usage_meta")
    ) {
      runStep("usage_meta_init", () => {
        initUsageMeta(db);
      });
    }

    if (!txnActive) {
      safeRollbackTransaction(db);
      const postAbortIssues = inspectSchemaIssues(db);
      throw new Error(
        buildMigrationFailureMessage(
          filename,
          lockedVersion,
          failedSteps,
          postAbortIssues,
        ),
      );
    }

    const postIssues = inspectSchemaIssues(db);
    if (hasCriticalSchemaIssues(postIssues)) {
      safeRollbackTransaction(db);
      txnActive = false;
      throw new Error(
        buildMigrationFailureMessage(filename, lockedVersion, failedSteps, postIssues),
      );
    }

    if (isVersionUpgrade && failedSteps.length === 0 && !hasAnySchemaIssues(postIssues)) {
      runStep("user_version", () => {
        db.exec(`PRAGMA user_version = ${SCHEMA_USER_VERSION};`);
      });
    }

    if (!txnActive) {
      safeRollbackTransaction(db);
      const postAbortIssues = inspectSchemaIssues(db);
      throw new Error(
        buildMigrationFailureMessage(
          filename,
          lockedVersion,
          failedSteps,
          postAbortIssues,
        ),
      );
    }

    db.exec("COMMIT");
    txnActive = false;

    if (failedSteps.length > 0) {
      warnMigrationFailures(filename, lockedVersion, failedSteps, postIssues);
    }
  } catch (err) {
    if (txnActive) {
      safeRollbackTransaction(db);
      txnActive = false;
    }
    if (err instanceof Error && /^Failed to (upgrade|repair) database /.test(err.message)) {
      throw err;
    }
    const postIssues = inspectSchemaIssues(db);
    const failures: MigrationStepFailure[] =
      failedSteps.length > 0
        ? failedSteps
        : [{ step: "commit", message: formatMigrationError(err) }];
    throw new Error(
      buildMigrationFailureMessage(filename, lockedVersion, failures, postIssues),
    );
  }
}

function ensureExternalFtsTable(
  db: LowLevelDatabase,
  options: {
    readonly name: string;
    readonly matches: (sql: string) => boolean;
    readonly createSql: string;
  },
): boolean {
  const readSql = (): string => {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(options.name);
    return typeof row?.sql === "string" ? row.sql : "";
  };

  try {
    if (options.matches(readSql())) {
      return true;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-check after acquiring the write lock so concurrent startups do not rebuild twice.
      if (!options.matches(readSql())) {
        db.exec(options.createSql);
      }
      db.exec("COMMIT");
    } catch (err) {
      safeRollbackTransaction(db);
      throw err;
    }
    return true;
  } catch (err) {
    const msg = formatMigrationError(err);
    if (!/no such module:\s*fts5/i.test(msg)) {
      console.warn(
        `[mira store-sqlite] FTS5 index migration for ${options.name} failed (falling back to LIKE search; will retry on next start): ${msg}`,
      );
    }
    return false;
  }
}

export function createExternalSqliteReader(): ExternalSqliteReader {
  return {
    query<T>(dbPath: string, fn: (query: ExternalSqliteQueryFn) => T): T {
      const req = createRequire(import.meta.url);
      if ("Bun" in globalThis) {
        const bunSqlite = req("bun:sqlite") as {
          Database: new (
            filename: string,
            opts?: { readonly?: boolean },
          ) => {
            prepare(sql: string): {
              all(...params: unknown[]): ExternalSqliteRow[];
              finalize?(): void;
            };
            close(): void;
          };
        };
        const db = new bunSqlite.Database(dbPath, { readonly: true });
        try {
          return fn((sql, params = []) => {
            const stmt = db.prepare(sql);
            try {
              return stmt.all(...params);
            } finally {
              try {
                stmt.finalize?.();
              } catch {
                // ignore already-finalized statement
              }
            }
          });
        } finally {
          db.close();
        }
      }

      const nodeSqlite = req("node:sqlite") as {
        DatabaseSync: new (
          filename: string,
          opts?: { readOnly?: boolean },
        ) => {
          prepare(sql: string): {
            all(...params: unknown[]): ExternalSqliteRow[];
          };
          close(): void;
        };
      };
      const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        return fn((sql, params = []) => db.prepare(sql).all(...params));
      } finally {
        db.close();
      }
    },
  };
}

export function createSqliteStore(options?: SqliteStoreOptions): SqliteStore {
  return new SqliteStore(options);
}
