import type {
  UsageBackfillStatus,
  UsageBackfillStepResult,
  UsageDayBucket,
  UsageModelRow,
  UsageOverview,
  UsageProjectRow,
  UsageQueryOptions,
  UsageRange,
  UsageSessionRow,
  UsageStore,
  UsageTotals,
} from "@mira/store-api";

export interface UsageSqlStatement {
  get(...params: Array<string | number | null | Uint8Array>): Record<string, unknown> | undefined;
  all(...params: Array<string | number | null | Uint8Array>): Record<string, unknown>[];
  run(...params: Array<string | number | null | Uint8Array>): {
    changes: number;
    lastInsertRowid: number | bigint;
  };
}

export interface UsageSqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): UsageSqlStatement;
}

export const USAGE_TABLES_DDL = `
  CREATE TABLE IF NOT EXISTS usage_daily (
    day TEXT NOT NULL,
    session_id TEXT NOT NULL,
    project_cwd TEXT NOT NULL DEFAULT '',
    model_source TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    unpriced_tokens INTEGER NOT NULL DEFAULT 0,
    unpriced_events INTEGER NOT NULL DEFAULT 0,
    events_count INTEGER NOT NULL DEFAULT 0,
    background_events INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, session_id, project_cwd, model_source, model)
  );

  CREATE TABLE IF NOT EXISTS usage_sessions (
    session_id TEXT PRIMARY KEY,
    title TEXT,
    project_cwd TEXT NOT NULL DEFAULT '',
    parent_session_id TEXT,
    deleted_at INTEGER,
    last_event_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS usage_counted_events (
    event_id TEXT PRIMARY KEY,
    seq INTEGER,
    counted_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_usage_counted_events_counted_at
    ON usage_counted_events (counted_at);

  CREATE TABLE IF NOT EXISTS usage_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

export const USAGE_EXPECTED_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  usage_daily: [
    "day",
    "session_id",
    "project_cwd",
    "model_source",
    "model",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "reasoning_tokens",
    "cost_usd",
    "unpriced_tokens",
    "unpriced_events",
    "events_count",
    "background_events",
  ],
  usage_sessions: [
    "session_id",
    "title",
    "project_cwd",
    "parent_session_id",
    "deleted_at",
    "last_event_at",
  ],
  usage_counted_events: ["event_id", "seq", "counted_at"],
  usage_meta: ["key", "value"],
};

export interface UsageMigrationIndexSpec {
  readonly name: string;
  readonly table: string;
  readonly requiredColumns: readonly string[];
  readonly sql: string;
}

export const USAGE_MIGRATION_INDEXES: readonly UsageMigrationIndexSpec[] = [
  {
    name: "idx_event_log_usage_seq",
    table: "event_log",
    requiredColumns: ["seq", "type", "event_kind"],
    sql: "CREATE INDEX IF NOT EXISTS idx_event_log_usage_seq ON event_log (seq) WHERE type = 'session.event' AND event_kind = 'usage'",
  },
  {
    name: "idx_usage_counted_events_counted_at",
    table: "usage_counted_events",
    requiredColumns: ["counted_at"],
    sql: "CREATE INDEX IF NOT EXISTS idx_usage_counted_events_counted_at ON usage_counted_events (counted_at)",
  },
];

const DEFAULT_USAGE_LIMIT = 10;
const MAX_USAGE_LIMIT = 50;

export const USAGE_META_HIGH_WATERMARK = "backfill_high_watermark_seq";
export const USAGE_META_CURSOR_SEQ = "backfill_cursor_seq";
export const USAGE_META_BACKFILL_DONE = "backfill_done";
export const USAGE_META_BACKFILL_PROCESSED = "backfill_processed";
export const USAGE_META_COMPLETE_SINCE_DAY = "complete_since_day";
export const USAGE_META_RECORDED_TIMEZONE = "recorded_timezone";

const UNKNOWN_DIMENSION = "unknown";

const ZERO_USAGE_TOTALS: UsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  knownCostUsd: 0,
  unpricedTokens: 0,
  unpricedEvents: 0,
  eventsCount: 0,
  backgroundEvents: 0,
};

/** Formats an epoch timestamp as a local calendar date (`YYYY-MM-DD`). */
export function formatLocalDay(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function localTimezoneName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  } catch {
    return "local";
  }
}

/** Shifts a `YYYY-MM-DD` local calendar date by `deltaDays` without DST drift. */
function shiftLocalDay(day: string, deltaDays: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y!, (m ?? 1) - 1, (d ?? 1) + deltaDays, 12, 0, 0, 0);
  return formatLocalDay(date.getTime());
}

function enumerateDays(fromDay: string, toDay: string): string[] {
  const out: string[] = [];
  let cursor = fromDay;
  while (cursor <= toDay && out.length < 366) {
    out.push(cursor);
    cursor = shiftLocalDay(cursor, 1);
  }
  return out;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRoutingGroupModelId(modelId: string | undefined): boolean {
  return Boolean(
    modelId && (modelId.startsWith("group/") || modelId.startsWith("auto/")),
  );
}

interface SessionFallbackMeta {
  readonly title?: string;
  readonly projectCwd: string;
  readonly parentSessionId?: string;
  readonly provider?: string;
  readonly modelId?: string;
  readonly servedModelId?: string;
  readonly servedModelVia?: string;
}

interface ParsedUsageMeta {
  readonly projectCwd?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly title?: string;
}

interface ParsedUsageEvent {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly costUsd?: number;
  readonly background: boolean;
  readonly usageMeta?: ParsedUsageMeta;
}

function parseUsageEventPayload(raw: unknown): ParsedUsageEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const event = rec.event;
  if (!event || typeof event !== "object") return null;
  const ev = event as Record<string, unknown>;
  if (ev.type !== "usage") return null;
  const tokensRaw = ev.tokens;
  if (!tokensRaw || typeof tokensRaw !== "object") return null;
  const t = tokensRaw as Record<string, unknown>;

  const inputTokens = nonNegInt(t.inputTokens);
  const outputTokens = nonNegInt(t.outputTokens);
  const cacheReadTokens = nonNegInt(t.cacheReadTokens);
  const cacheWriteTokens = nonNegInt(t.cacheWriteTokens);
  const reasoningTokens = nonNegInt(t.reasoningTokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

  const costUsd =
    typeof ev.cost === "number" && Number.isFinite(ev.cost) && ev.cost >= 0
      ? ev.cost
      : undefined;

  let usageMeta: ParsedUsageMeta | undefined;
  const metaRaw = rec.usageMeta;
  if (metaRaw && typeof metaRaw === "object") {
    const m = metaRaw as Record<string, unknown>;
    usageMeta = {
      projectCwd: cleanString(m.projectCwd),
      provider: cleanString(m.provider),
      model: cleanString(m.model),
      title: cleanString(m.title),
    };
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    ...(costUsd !== undefined ? { costUsd } : {}),
    totalTokens,
    background: ev.background === true,
    ...(usageMeta ? { usageMeta } : {}),
  };
}

function parseSessionSummaryJson(raw: unknown): SessionFallbackMeta | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const modelObj =
      parsed.model && typeof parsed.model === "object"
        ? (parsed.model as Record<string, unknown>)
        : undefined;
    const servedObj =
      parsed.servedModel && typeof parsed.servedModel === "object"
        ? (parsed.servedModel as Record<string, unknown>)
        : undefined;
    return {
      title: cleanString(parsed.title),
      projectCwd: cleanString(parsed.projectCwd) ?? cleanString(parsed.cwd) ?? "",
      parentSessionId: cleanString(parsed.parentSessionId),
      provider: cleanString(modelObj?.provider),
      modelId: cleanString(modelObj?.id),
      servedModelId: cleanString(servedObj?.id),
      servedModelVia: cleanString(servedObj?.via),
    };
  } catch {
    return null;
  }
}

/**
 * Initializes `usage_meta` once using `INSERT OR IGNORE` so repeated migrations
 * or partial-repair retries never reset the backfill watermark or completeness date.
 */
export function initUsageMeta(db: UsageSqlDatabase, nowMs = Date.now()): void {
  const existing = db
    .prepare("SELECT value FROM usage_meta WHERE key = ?")
    .get(USAGE_META_HIGH_WATERMARK);
  if (existing && typeof existing.value === "string") {
    return;
  }
  const maxSeqRow = db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log").get();
  const highWatermark = nonNegInt(Number(maxSeqRow?.max_seq ?? 0));
  const today = formatLocalDay(nowMs);
  const tz = localTimezoneName();

  const insertIgnore = db.prepare(
    "INSERT OR IGNORE INTO usage_meta (key, value) VALUES (?, ?)",
  );
  insertIgnore.run(USAGE_META_HIGH_WATERMARK, String(highWatermark));
  insertIgnore.run(USAGE_META_CURSOR_SEQ, "0");
  insertIgnore.run(USAGE_META_BACKFILL_DONE, highWatermark === 0 ? "1" : "0");
  insertIgnore.run(USAGE_META_BACKFILL_PROCESSED, "0");
  insertIgnore.run(USAGE_META_COMPLETE_SINCE_DAY, today);
  insertIgnore.run(USAGE_META_RECORDED_TIMEZONE, tz);
}

function rowToTotals(row: Record<string, unknown> | undefined): UsageTotals {
  if (!row) return ZERO_USAGE_TOTALS;
  const inputTokens = nonNegInt(Number(row.input_tokens ?? 0));
  const outputTokens = nonNegInt(Number(row.output_tokens ?? 0));
  const cacheReadTokens = nonNegInt(Number(row.cache_read_tokens ?? 0));
  const cacheWriteTokens = nonNegInt(Number(row.cache_write_tokens ?? 0));
  const reasoningTokens = nonNegInt(Number(row.reasoning_tokens ?? 0));
  const knownCostUsdRaw = Number(row.cost_usd ?? 0);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    knownCostUsd:
      Number.isFinite(knownCostUsdRaw) && knownCostUsdRaw > 0 ? knownCostUsdRaw : 0,
    unpricedTokens: nonNegInt(Number(row.unpriced_tokens ?? 0)),
    unpricedEvents: nonNegInt(Number(row.unpriced_events ?? 0)),
    eventsCount: nonNegInt(Number(row.events_count ?? 0)),
    backgroundEvents: nonNegInt(Number(row.background_events ?? 0)),
  };
}

export class SqliteUsageStore implements UsageStore {
  private readonly db: UsageSqlDatabase;
  private readonly decodePayload: (raw: unknown) => string;
  private readonly now: () => number;
  private readonly getMetaStmt: UsageSqlStatement;
  private readonly setMetaStmt: UsageSqlStatement;
  private readonly insertCountedStmt: UsageSqlStatement;
  private readonly upsertDailyStmt: UsageSqlStatement;
  private readonly upsertSessionStmt: UsageSqlStatement;
  private readonly updateSessionKvStmt: UsageSqlStatement;
  private readonly markSessionDeletedStmt: UsageSqlStatement;
  private readonly getSessionKvStmt: UsageSqlStatement;
  private readonly selectBackfillBatchStmt: UsageSqlStatement;
  private readonly latestResolvedModelStmt: UsageSqlStatement;
  private highWatermarkCache: number | null = null;

  constructor(
    db: UsageSqlDatabase,
    decodePayload: (raw: unknown) => string,
    now: () => number = Date.now,
  ) {
    this.db = db;
    this.decodePayload = decodePayload;
    this.now = now;
    this.getMetaStmt = db.prepare("SELECT value FROM usage_meta WHERE key = ?");
    this.setMetaStmt = db.prepare(
      "INSERT OR REPLACE INTO usage_meta (key, value) VALUES (?, ?)",
    );
    this.insertCountedStmt = db.prepare(
      "INSERT OR IGNORE INTO usage_counted_events (event_id, seq, counted_at) VALUES (?, ?, ?)",
    );
    this.upsertDailyStmt = db.prepare(`
      INSERT INTO usage_daily (
        day, session_id, project_cwd, model_source, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
        cost_usd, unpriced_tokens, unpriced_events, events_count, background_events
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(day, session_id, project_cwd, model_source, model) DO UPDATE SET
        input_tokens = usage_daily.input_tokens + excluded.input_tokens,
        output_tokens = usage_daily.output_tokens + excluded.output_tokens,
        cache_read_tokens = usage_daily.cache_read_tokens + excluded.cache_read_tokens,
        cache_write_tokens = usage_daily.cache_write_tokens + excluded.cache_write_tokens,
        reasoning_tokens = usage_daily.reasoning_tokens + excluded.reasoning_tokens,
        cost_usd = usage_daily.cost_usd + excluded.cost_usd,
        unpriced_tokens = usage_daily.unpriced_tokens + excluded.unpriced_tokens,
        unpriced_events = usage_daily.unpriced_events + excluded.unpriced_events,
        events_count = usage_daily.events_count + 1,
        background_events = usage_daily.background_events + excluded.background_events
    `);
    this.upsertSessionStmt = db.prepare(`
      INSERT INTO usage_sessions (
        session_id, title, project_cwd, parent_session_id, deleted_at, last_event_at
      ) VALUES (?, ?, ?, ?, NULL, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        title = CASE WHEN excluded.title IS NOT NULL AND excluded.title != '' THEN excluded.title ELSE usage_sessions.title END,
        project_cwd = CASE WHEN excluded.project_cwd != '' THEN excluded.project_cwd ELSE usage_sessions.project_cwd END,
        parent_session_id = COALESCE(excluded.parent_session_id, usage_sessions.parent_session_id),
        last_event_at = MAX(COALESCE(usage_sessions.last_event_at, 0), COALESCE(excluded.last_event_at, 0))
    `);
    this.updateSessionKvStmt = db.prepare(`
      UPDATE usage_sessions
      SET title = CASE WHEN ? != '' THEN ? ELSE title END,
          project_cwd = CASE WHEN ? != '' THEN ? ELSE project_cwd END,
          parent_session_id = CASE WHEN ? != '' THEN ? ELSE parent_session_id END,
          deleted_at = NULL
      WHERE session_id = ?
    `);
    this.markSessionDeletedStmt = db.prepare(
      "UPDATE usage_sessions SET deleted_at = COALESCE(deleted_at, ?) WHERE session_id = ?",
    );
    this.getSessionKvStmt = db.prepare(
      "SELECT value_json FROM kv_entries WHERE key = ?",
    );
    this.selectBackfillBatchStmt = db.prepare(`
      SELECT seq, id, timestamp, stream_id, payload_json
      FROM event_log
      WHERE seq > ? AND seq <= ?
        AND type = 'session.event'
        AND event_kind = 'usage'
      ORDER BY seq ASC
      LIMIT ?
    `);
    this.latestResolvedModelStmt = db.prepare(`
      SELECT payload_json
      FROM event_log
      WHERE stream_id = ?
        AND type = 'session.event'
        AND event_kind = 'model.resolved'
        AND seq < ?
      ORDER BY seq DESC
      LIMIT 1
    `);

    // Ensure meta exists if the DB was created directly on v26.
    initUsageMeta(this.db, this.now());
  }

  private readMetaString(key: string, fallback = ""): string {
    const row = this.getMetaStmt.get(key);
    return typeof row?.value === "string" ? row.value : fallback;
  }

  private readMetaNumber(key: string): number {
    const parsed = Number(this.readMetaString(key, "0"));
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  }

  private getHighWatermark(): number {
    if (this.highWatermarkCache === null) {
      this.highWatermarkCache = this.readMetaNumber(USAGE_META_HIGH_WATERMARK);
    }
    return this.highWatermarkCache;
  }

  private lookupSessionMeta(
    sessionId: string,
    cache?: Map<string, SessionFallbackMeta | null>,
  ): SessionFallbackMeta | null {
    if (cache?.has(sessionId)) {
      return cache.get(sessionId) ?? null;
    }
    const row = this.getSessionKvStmt.get(`session:${sessionId}`);
    const parsed = parseSessionSummaryJson(row?.value_json);
    cache?.set(sessionId, parsed);
    return parsed;
  }

  private lookupHistoricalServedModel(
    sessionId: string,
    beforeSeq: number,
  ): string | undefined {
    const row = this.latestResolvedModelStmt.get(sessionId, beforeSeq);
    if (!row || row.payload_json === undefined) return undefined;
    try {
      const parsed = JSON.parse(this.decodePayload(row.payload_json)) as {
        event?: { servedModel?: unknown };
      };
      return cleanString(parsed.event?.servedModel);
    } catch {
      return undefined;
    }
  }

  private applyUsageRow(
    row: {
      readonly seq: number;
      readonly id: string;
      readonly timestamp: number;
      readonly streamId: string;
      readonly payload: unknown;
    },
    sessionCache?: Map<string, SessionFallbackMeta | null>,
  ): boolean {
    const parsed = parseUsageEventPayload(row.payload);
    if (!parsed) return false;

    const inserted = this.insertCountedStmt.run(row.id, row.seq, this.now());
    if (Number(inserted.changes ?? 0) === 0) {
      return false;
    }

    const sessionMeta = this.lookupSessionMeta(row.streamId, sessionCache);
    const meta = parsed.usageMeta;
    const projectCwd = meta?.projectCwd ?? sessionMeta?.projectCwd ?? "";
    const modelSource = meta?.provider ?? sessionMeta?.provider ?? UNKNOWN_DIMENSION;
    let model = meta?.model;
    if (!model && sessionMeta) {
      if (
        sessionMeta.servedModelId &&
        sessionMeta.modelId &&
        sessionMeta.servedModelVia === sessionMeta.modelId
      ) {
        model = sessionMeta.servedModelId;
      } else if (
        isRoutingGroupModelId(sessionMeta.modelId) ||
        Boolean(sessionMeta.servedModelId)
      ) {
        model =
          this.lookupHistoricalServedModel(row.streamId, row.seq) ??
          sessionMeta.modelId;
      } else {
        model = sessionMeta.modelId;
      }
    }
    const resolvedModel = model ?? UNKNOWN_DIMENSION;
    const title = meta?.title ?? sessionMeta?.title ?? null;

    const ts =
      typeof row.timestamp === "number" && Number.isFinite(row.timestamp)
        ? row.timestamp
        : this.now();
    const day = formatLocalDay(ts);
    // Truly free models and unpriced models are indistinguishable from usage events alone, so treat zero-cost non-empty usage as unpriced instead of showing $0.00.
    const isUnpriced =
      parsed.costUsd === undefined ||
      (parsed.costUsd === 0 && parsed.totalTokens > 0);
    const knownCost = isUnpriced ? 0 : parsed.costUsd!;
    const unpricedTokens = isUnpriced ? parsed.totalTokens : 0;
    const unpricedEvents = isUnpriced ? 1 : 0;

    this.upsertDailyStmt.run(
      day,
      row.streamId,
      projectCwd,
      modelSource,
      resolvedModel,
      parsed.inputTokens,
      parsed.outputTokens,
      parsed.cacheReadTokens,
      parsed.cacheWriteTokens,
      parsed.reasoningTokens,
      knownCost,
      unpricedTokens,
      unpricedEvents,
      parsed.background ? 1 : 0,
    );
    this.upsertSessionStmt.run(
      row.streamId,
      title,
      projectCwd,
      sessionMeta?.parentSessionId ?? null,
      ts,
    );
    return true;
  }

  /**
   * Single live write hook, invoked inside the same SQLite transaction as `INSERT INTO event_log`.
   * Only processes rows strictly above the upgrade watermark so live writes and backfill are disjoint.
   */
  recordInsertedEvent(row: {
    readonly seq: number;
    readonly id: string;
    readonly type: string;
    readonly timestamp: number;
    readonly streamId: string | null;
    readonly payload: unknown;
    readonly eventKind: string | null;
  }): boolean {
    if (
      row.type !== "session.event" ||
      row.eventKind !== "usage" ||
      !row.streamId
    ) {
      return false;
    }
    if (row.seq <= this.getHighWatermark()) {
      return false;
    }
    return this.applyUsageRow({
      seq: row.seq,
      id: row.id,
      timestamp: row.timestamp,
      streamId: row.streamId,
      payload: row.payload,
    });
  }

  /** Refreshes the saved display title/project for sessions already present in `usage_sessions`. */
  onSessionKvSet(key: string, serializedValue: string): void {
    if (!key.startsWith("session:")) return;
    const sessionId = key.slice(8);
    if (!sessionId) return;
    const meta = parseSessionSummaryJson(serializedValue);
    if (!meta) return;
    const title = meta.title ?? "";
    const projectCwd = meta.projectCwd ?? "";
    const parentId = meta.parentSessionId ?? "";
    this.updateSessionKvStmt.run(
      title,
      title,
      projectCwd,
      projectCwd,
      parentId,
      parentId,
      sessionId,
    );
  }

  /** Marks a session as deleted without removing its accumulated daily usage or saved title. */
  markSessionDeleted(sessionId: string, deletedAt = this.now()): void {
    if (!sessionId) return;
    this.markSessionDeletedStmt.run(deletedAt, sessionId);
  }

  /**
   * Prunes old event-id deduplication markers only after historical backfill has completed.
   * Daily rollup rows and saved session metadata are never pruned.
   */
  pruneCountedEvents(cutoffMs: number): number {
    if (this.readMetaString(USAGE_META_BACKFILL_DONE, "0") !== "1") {
      return 0;
    }
    const res = this.db
      .prepare("DELETE FROM usage_counted_events WHERE counted_at < ?")
      .run(cutoffMs);
    return Number(res.changes ?? 0);
  }

  getBackfillStatus(): UsageBackfillStatus {
    const highWatermarkSeq = this.readMetaNumber(USAGE_META_HIGH_WATERMARK);
    const cursorSeq = this.readMetaNumber(USAGE_META_CURSOR_SEQ);
    const done = this.readMetaString(USAGE_META_BACKFILL_DONE, "1") === "1";
    const processedEvents = this.readMetaNumber(USAGE_META_BACKFILL_PROCESSED);
    const progress =
      done || highWatermarkSeq <= 0
        ? 1
        : Math.max(0, Math.min(1, cursorSeq / highWatermarkSeq));
    return { done, cursorSeq, highWatermarkSeq, progress, processedEvents };
  }

  private getEarliestDataDay(): string | undefined {
    const row = this.db
      .prepare("SELECT MIN(day) AS day FROM usage_daily")
      .get();
    return cleanString(row?.day);
  }

  backfillStep(maxRows: number): UsageBackfillStepResult {
    const limit = Math.max(1, Math.min(5_000, Math.floor(maxRows)));
    const timezone = localTimezoneName();
    const completeSinceDay =
      this.readMetaString(USAGE_META_COMPLETE_SINCE_DAY) ||
      formatLocalDay(this.now());

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const doneBefore =
        this.readMetaString(USAGE_META_BACKFILL_DONE, "0") === "1";
      const highWatermarkSeq = this.readMetaNumber(USAGE_META_HIGH_WATERMARK);
      const cursorBefore = this.readMetaNumber(USAGE_META_CURSOR_SEQ);
      const processedBefore = this.readMetaNumber(USAGE_META_BACKFILL_PROCESSED);

      if (doneBefore || cursorBefore >= highWatermarkSeq) {
        if (!doneBefore) {
          this.setMetaStmt.run(USAGE_META_BACKFILL_DONE, "1");
          this.setMetaStmt.run(USAGE_META_CURSOR_SEQ, String(highWatermarkSeq));
        }
        this.db.exec("COMMIT");
        const earliestDataDay = this.getEarliestDataDay();
        return {
          done: true,
          cursorSeq: highWatermarkSeq,
          highWatermarkSeq,
          progress: 1,
          processedEvents: processedBefore,
          ingestedEvents: 0,
          completeSinceDay,
          ...(earliestDataDay ? { earliestDataDay } : {}),
          timezone,
        };
      }

      const rows = this.selectBackfillBatchStmt.all(
        cursorBefore,
        highWatermarkSeq,
        limit,
      );
      const sessionCache = new Map<string, SessionFallbackMeta | null>();
      let ingestedEvents = 0;

      for (const row of rows) {
        const streamId = typeof row.stream_id === "string" ? row.stream_id : "";
        if (!streamId) continue;
        let payload: unknown;
        try {
          payload = JSON.parse(this.decodePayload(row.payload_json));
        } catch {
          continue;
        }
        const ok = this.applyUsageRow(
          {
            seq: Number(row.seq),
            id: String(row.id),
            timestamp: Number(row.timestamp),
            streamId,
            payload,
          },
          sessionCache,
        );
        if (ok) ingestedEvents += 1;
      }

      const done =
        rows.length < limit ||
        Number(rows.at(-1)!.seq) >= highWatermarkSeq;
      const nextCursor = done
        ? highWatermarkSeq
        : Number(rows.at(-1)!.seq);
      const processedEvents = processedBefore + rows.length;

      this.setMetaStmt.run(USAGE_META_CURSOR_SEQ, String(nextCursor));
      this.setMetaStmt.run(USAGE_META_BACKFILL_PROCESSED, String(processedEvents));
      if (done) {
        this.setMetaStmt.run(USAGE_META_BACKFILL_DONE, "1");
      }
      this.db.exec("COMMIT");

      const earliestDataDay = this.getEarliestDataDay();
      const progress =
        done || highWatermarkSeq <= 0
          ? 1
          : Math.max(0, Math.min(1, nextCursor / highWatermarkSeq));
      return {
        done,
        cursorSeq: nextCursor,
        highWatermarkSeq,
        progress,
        processedEvents,
        ingestedEvents,
        completeSinceDay,
        ...(earliestDataDay ? { earliestDataDay } : {}),
        timezone,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back.
      }
      throw err;
    }
  }

  getOverview(options?: UsageQueryOptions): UsageOverview {
    const range: UsageRange =
      options?.range === "today" ||
      options?.range === "7d" ||
      options?.range === "30d"
        ? options.range
        : "7d";
    const limit =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(MAX_USAGE_LIMIT, Math.floor(options.limit)))
        : DEFAULT_USAGE_LIMIT;
    const nowMs =
      typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
        ? options.nowMs
        : this.now();
    const toDay = formatLocalDay(nowMs);
    const spanBack = range === "today" ? 0 : range === "7d" ? 6 : 29;
    const fromDay = shiftLocalDay(toDay, -spanBack);
    const timezone = localTimezoneName();
    const completeSinceDay =
      this.readMetaString(USAGE_META_COMPLETE_SINCE_DAY) || toDay;
    const earliestDataDay = this.getEarliestDataDay();
    const backfill = this.getBackfillStatus();

    const totalExpr =
      "SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens)";
    const sumCols = `
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
      COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
      COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
      COALESCE(SUM(cost_usd), 0) AS cost_usd,
      COALESCE(SUM(unpriced_tokens), 0) AS unpriced_tokens,
      COALESCE(SUM(unpriced_events), 0) AS unpriced_events,
      COALESCE(SUM(events_count), 0) AS events_count,
      COALESCE(SUM(background_events), 0) AS background_events
    `;

    const totalsRow = this.db
      .prepare(
        `SELECT ${sumCols} FROM usage_daily WHERE day >= ? AND day <= ?`,
      )
      .get(fromDay, toDay);
    const totals = rowToTotals(totalsRow);

    const dayRows = this.db
      .prepare(
        `SELECT day, ${sumCols}
         FROM usage_daily
         WHERE day >= ? AND day <= ?
         GROUP BY day
         ORDER BY day ASC`,
      )
      .all(fromDay, toDay);
    const dayMap = new Map<string, UsageTotals>();
    for (const r of dayRows) {
      dayMap.set(String(r.day), rowToTotals(r));
    }
    const days: UsageDayBucket[] = enumerateDays(fromDay, toDay).map((day) => ({
      day,
      ...(dayMap.get(day) ?? ZERO_USAGE_TOTALS),
    }));

    const projectRows = this.db
      .prepare(
        `SELECT project_cwd, COUNT(DISTINCT session_id) AS session_count, ${sumCols}
         FROM usage_daily
         WHERE day >= ? AND day <= ?
         GROUP BY project_cwd
         ORDER BY ${totalExpr} DESC, project_cwd ASC
         LIMIT ?`,
      )
      .all(fromDay, toDay, limit);
    const projects: UsageProjectRow[] = projectRows.map((r) => ({
      projectCwd: typeof r.project_cwd === "string" ? r.project_cwd : "",
      sessionCount: nonNegInt(Number(r.session_count ?? 0)),
      ...rowToTotals(r),
    }));
    const totalProjectCount = nonNegInt(
      Number(
        this.db
          .prepare(
            "SELECT COUNT(DISTINCT project_cwd) AS cnt FROM usage_daily WHERE day >= ? AND day <= ?",
          )
          .get(fromDay, toDay)?.cnt ?? 0,
      ),
    );

    const modelRows = this.db
      .prepare(
        `SELECT model_source, model, COUNT(DISTINCT session_id) AS session_count, ${sumCols}
         FROM usage_daily
         WHERE day >= ? AND day <= ?
         GROUP BY model_source, model
         ORDER BY ${totalExpr} DESC, model_source ASC, model ASC
         LIMIT ?`,
      )
      .all(fromDay, toDay, limit);
    const models: UsageModelRow[] = modelRows.map((r) => ({
      modelSource:
        typeof r.model_source === "string" ? r.model_source : UNKNOWN_DIMENSION,
      model: typeof r.model === "string" ? r.model : UNKNOWN_DIMENSION,
      sessionCount: nonNegInt(Number(r.session_count ?? 0)),
      ...rowToTotals(r),
    }));
    const totalModelCount = nonNegInt(
      Number(
        this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM (
               SELECT 1 FROM usage_daily
               WHERE day >= ? AND day <= ?
               GROUP BY model_source, model
             )`,
          )
          .get(fromDay, toDay)?.cnt ?? 0,
      ),
    );

    const sessionRows = this.db
      .prepare(
        `SELECT
           d.session_id,
           s.title AS title,
           COALESCE(NULLIF(s.project_cwd, ''), MAX(d.project_cwd)) AS project_cwd,
           s.deleted_at AS deleted_at,
           s.last_event_at AS last_event_at,
           k.key AS live_kv_key,
           SUM(d.input_tokens) AS input_tokens,
           SUM(d.output_tokens) AS output_tokens,
           SUM(d.cache_read_tokens) AS cache_read_tokens,
           SUM(d.cache_write_tokens) AS cache_write_tokens,
           SUM(d.reasoning_tokens) AS reasoning_tokens,
           SUM(d.cost_usd) AS cost_usd,
           SUM(d.unpriced_tokens) AS unpriced_tokens,
           SUM(d.unpriced_events) AS unpriced_events,
           SUM(d.events_count) AS events_count,
           SUM(d.background_events) AS background_events
         FROM usage_daily d
         LEFT JOIN usage_sessions s ON s.session_id = d.session_id
         LEFT JOIN kv_entries k ON k.key = 'session:' || d.session_id
         WHERE d.day >= ? AND d.day <= ?
         GROUP BY d.session_id
         ORDER BY SUM(d.input_tokens + d.output_tokens + d.cache_read_tokens + d.cache_write_tokens) DESC, d.session_id ASC
         LIMIT ?`,
      )
      .all(fromDay, toDay, limit);
    const sessions: UsageSessionRow[] = sessionRows.map((r) => {
      const title = cleanString(r.title);
      const lastEventAt =
        typeof r.last_event_at === "number" && Number.isFinite(r.last_event_at)
          ? r.last_event_at
          : undefined;
      return {
        sessionId: String(r.session_id),
        ...(title ? { title } : {}),
        projectCwd: typeof r.project_cwd === "string" ? r.project_cwd : "",
        deleted: r.deleted_at !== null && r.deleted_at !== undefined ? true : r.live_kv_key === null || r.live_kv_key === undefined,
        ...(lastEventAt !== undefined ? { lastEventAt } : {}),
        ...rowToTotals(r),
      };
    });
    const totalSessionCount = nonNegInt(
      Number(
        this.db
          .prepare(
            "SELECT COUNT(DISTINCT session_id) AS cnt FROM usage_daily WHERE day >= ? AND day <= ?",
          )
          .get(fromDay, toDay)?.cnt ?? 0,
      ),
    );

    return {
      range,
      fromDay,
      toDay,
      timezone,
      completeSinceDay,
      ...(earliestDataDay ? { earliestDataDay } : {}),
      backfill,
      totals,
      days,
      projects,
      models,
      sessions,
      limit,
      totalProjectCount,
      totalModelCount,
      totalSessionCount,
    };
  }
}
