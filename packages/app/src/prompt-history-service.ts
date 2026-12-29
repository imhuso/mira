import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import type {
  PromptHistoryRecord,
  PromptHistorySearchOptions,
  Store,
} from "@mira/store-api";
import {
  DEFAULT_HISTORY_EXCLUDE_PATTERNS,
  type HistoryConfig,
} from "./config/config-schema.ts";
import type { LayeredConfigService } from "./config/layered-config-service.ts";
import { isInboxDelivery } from "./session-inbox.ts";

interface PromptRecordResult {
  readonly recorded: boolean;
  readonly reason?: "disabled" | "empty" | "shortcut" | "excluded";
  readonly entry?: PromptHistoryRecord;
}

export interface PromptHistoryImportResult {
  readonly ok: boolean;
  readonly source: string;
  readonly sourcePath: string;
  readonly imported: number;
  readonly filtered: number;
  readonly skipped: number;
  readonly total: number;
  readonly error?: string;
}

/**
 * Compiles a regex string, translating leading PCRE-style `(?i)` inline flag
 * into JS RegExp `"i"` flag so patterns in `DEFAULT_HISTORY_EXCLUDE_PATTERNS`
 * work identically across platforms.
 */
export function compileHistoryExcludePattern(pattern: string): RegExp | null {
  const trimmed = pattern.trim();
  if (!trimmed) return null;
  let source = trimmed;
  let flags = "";
  if (source.startsWith("(?i)")) {
    source = source.slice(4);
    flags += "i";
  }
  try {
    return new RegExp(source, flags);
  } catch {
    return null;
  }
}

export function matchesHistoryExclude(
  text: string,
  patterns: readonly string[],
): boolean {
  for (const raw of patterns) {
    const re = compileHistoryExcludePattern(raw);
    if (re?.test(text)) {
      return true;
    }
  }
  return false;
}

export class PromptHistoryService {
  private readonly kernel: Kernel;
  private readonly configService?: LayeredConfigService;
  private readonly homeDir: string;
  private readonly memoryFallback: PromptHistoryRecord[] = [];
  private readonly recordedListeners = new Set<(text: string) => void>();

  constructor(
    kernel: Kernel,
    options?: {
      readonly configService?: LayeredConfigService;
      readonly homeDir?: string;
    },
  ) {
    this.kernel = kernel;
    this.configService = options?.configService;
    this.homeDir = options?.homeDir ?? os.homedir();
  }

  /** Called with each prompt the user sends that is kept in the history (not for imports). */
  onRecorded(listener: (text: string) => void): () => void {
    this.recordedListeners.add(listener);
    return () => {
      this.recordedListeners.delete(listener);
    };
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  private getHistoryConfig(cwd?: string): HistoryConfig {
    const cfgSvc =
      this.configService ??
      this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    if (cfgSvc) {
      return cfgSvc.getEffectiveConfig(cwd).history;
    }
    return {
      enabled: true,
      maxEntries: 20_000,
      exclude: [...DEFAULT_HISTORY_EXCLUDE_PATTERNS],
    };
  }

  private getContinueShortcut(cwd?: string): string {
    const cfgSvc =
      this.configService ??
      this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    return cfgSvc?.getEffectiveConfig(cwd).session.continueShortcut ?? ".";
  }

  async recordPrompt(text: string, cwd?: string): Promise<PromptRecordResult> {
    const result = await this.store(text, cwd);
    if (result.entry) {
      for (const listener of this.recordedListeners) listener(result.entry.text);
    }
    return result;
  }

  private async store(
    text: string,
    cwd?: string,
    options?: { readonly timestamp?: number; readonly count?: number },
  ): Promise<PromptRecordResult> {
    const trimmed = text.trim();
    if (!trimmed) {
      return { recorded: false, reason: "empty" };
    }
    const cfg = this.getHistoryConfig(cwd);
    if (!cfg.enabled) {
      return { recorded: false, reason: "disabled" };
    }
    const shortcut = this.getContinueShortcut(cwd);
    if (shortcut && trimmed === shortcut) {
      return { recorded: false, reason: "shortcut" };
    }
    if (isInboxDelivery(trimmed) || matchesHistoryExclude(trimmed, cfg.exclude)) {
      return { recorded: false, reason: "excluded" };
    }

    const store = this.getStore();
    const now = options?.timestamp ?? Date.now();
    if (store?.promptHistory) {
      const entry = await store.promptHistory.record(
        {
          text: trimmed,
          cwd,
          createdAt: now,
          updatedAt: now,
          count: options?.count ?? 1,
        },
        { maxEntries: cfg.maxEntries },
      );
      return { recorded: true, entry };
    }

    // In-memory fallback when no SQLite store is attached
    const norm = trimmed.replace(/\s+/g, " ");
    const cwdKey = cwd?.trim() ?? "";
    const existingIdx = this.memoryFallback.findIndex(
      (e) => e.text.replace(/\s+/g, " ") === norm && (e.cwd ?? "") === cwdKey,
    );
    if (existingIdx >= 0) {
      const prev = this.memoryFallback[existingIdx]!;
      const updated: PromptHistoryRecord = {
        ...prev,
        text: trimmed,
        count: prev.count + (options?.count ?? 1),
        updatedAt: Math.max(prev.updatedAt, now),
      };
      this.memoryFallback[existingIdx] = updated;
      return { recorded: true, entry: updated };
    }
    const entry: PromptHistoryRecord = {
      id: `mem-${now}-${this.memoryFallback.length + 1}`,
      text: trimmed,
      ...(cwd?.trim() ? { cwd: cwd.trim() } : {}),
      count: options?.count ?? 1,
      createdAt: now,
      updatedAt: now,
    };
    this.memoryFallback.push(entry);
    if (this.memoryFallback.length > cfg.maxEntries) {
      this.memoryFallback.sort((a, b) => b.updatedAt - a.updatedAt);
      this.memoryFallback.length = cfg.maxEntries;
    }
    return { recorded: true, entry };
  }

  async search(
    options?: PromptHistorySearchOptions,
  ): Promise<readonly PromptHistoryRecord[]> {
    const store = this.getStore();
    if (store?.promptHistory) {
      return store.promptHistory.search(options);
    }
    const query = options?.query?.trim().toLowerCase();
    const cwd = options?.cwd?.trim();
    const limit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 50)));
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    const filtered = this.memoryFallback.filter((e) =>
      query ? e.text.toLowerCase().includes(query) : true,
    );
    filtered.sort((a, b) => {
      if (cwd) {
        const aMatch = a.cwd === cwd ? 0 : 1;
        const bMatch = b.cwd === cwd ? 0 : 1;
        if (aMatch !== bMatch) return aMatch - bMatch;
      }
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return b.count - a.count;
    });
    return filtered.slice(offset, offset + limit);
  }

  /**
   * One-time read-only import from `~/.omp/agent/history.db` (or a custom path).
   */
  async importFromOmp(customPath?: string): Promise<PromptHistoryImportResult> {
    const sourcePath = customPath?.trim()
      ? path.resolve(customPath.trim())
      : path.join(this.homeDir, ".omp", "agent", "history.db");

    if (!fs.existsSync(sourcePath)) {
      return {
        ok: false,
        source: "omp",
        sourcePath,
        imported: 0,
        filtered: 0,
        skipped: 0,
        total: 0,
        error: `History database not found: ${sourcePath}`,
      };
    }

    let rows: Array<{
      readonly text: string;
      readonly cwd?: string;
      readonly timestamp?: number;
      readonly count?: number;
    }> = [];

    try {
      rows = readOmpHistorySqliteRows(sourcePath);
    } catch (err: unknown) {
      return {
        ok: false,
        source: "omp",
        sourcePath,
        imported: 0,
        filtered: 0,
        skipped: 0,
        total: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const cfg = this.getHistoryConfig();
    let imported = 0;
    let filtered = 0;
    let skipped = 0;

    for (const row of rows) {
      const trimmed = row.text.trim();
      if (!trimmed) {
        skipped++;
        continue;
      }
      if (matchesHistoryExclude(trimmed, cfg.exclude)) {
        filtered++;
        continue;
      }
      const res = await this.store(trimmed, row.cwd, {
        timestamp: row.timestamp,
        count: row.count,
      });
      if (res.recorded) {
        imported++;
      } else if (res.reason === "excluded") {
        filtered++;
      } else {
        skipped++;
      }
    }

    return {
      ok: true,
      source: "omp",
      sourcePath,
      imported,
      filtered,
      skipped,
      total: rows.length,
    };
  }
}

function readOmpHistorySqliteRows(dbPath: string): Array<{
  readonly text: string;
  readonly cwd?: string;
  readonly timestamp?: number;
  readonly count?: number;
}> {
  const req = createRequire(import.meta.url);
  let queryAll: (sql: string) => Record<string, unknown>[];
  let close: () => void;

  if ("Bun" in globalThis) {
    const bunSqlite = req("bun:sqlite") as {
      Database: new (
        filename: string,
        opts?: { readonly?: boolean },
      ) => {
        query(sql: string): { all(): Record<string, unknown>[] };
        close(): void;
      };
    };
    const db = new bunSqlite.Database(dbPath, { readonly: true });
    queryAll = (sql) => db.query(sql).all();
    close = () => db.close();
  } else {
    const nodeSqlite = req("node:sqlite") as {
      DatabaseSync: new (
        filename: string,
        opts?: { readOnly?: boolean },
      ) => {
        prepare(sql: string): { all(): Record<string, unknown>[] };
        close(): void;
      };
    };
    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    queryAll = (sql) => db.prepare(sql).all();
    close = () => db.close();
  }

  try {
    const tables = queryAll(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).map((r) => String(r.name));

    const preferredTables = ["history", "prompt_history", "prompts", "entries"];
    const targetTable =
      preferredTables.find((t) => tables.includes(t)) ?? tables[0];
    if (!targetTable) {
      return [];
    }

    const columns = queryAll(`PRAGMA table_info("${targetTable}")`).map((r) =>
      String(r.name),
    );
    const textCol = ["prompt", "text", "content", "input", "message"].find((c) =>
      columns.includes(c),
    );
    if (!textCol) {
      return [];
    }
    const cwdCol = ["cwd", "working_dir", "project_cwd", "dir"].find((c) =>
      columns.includes(c),
    );
    const tsCol = ["created_at", "updated_at", "timestamp", "ts", "time"].find(
      (c) => columns.includes(c),
    );
    const countCol = ["count", "uses", "frequency"].find((c) =>
      columns.includes(c),
    );

    const selectCols = [
      `"${textCol}" AS __text`,
      cwdCol ? `"${cwdCol}" AS __cwd` : "NULL AS __cwd",
      tsCol ? `"${tsCol}" AS __ts` : "NULL AS __ts",
      countCol ? `"${countCol}" AS __count` : "1 AS __count",
    ].join(", ");

    const rawRows = queryAll(`SELECT ${selectCols} FROM "${targetTable}"`);
    const out: Array<{
      readonly text: string;
      readonly cwd?: string;
      readonly timestamp?: number;
      readonly count?: number;
    }> = [];

    for (const r of rawRows) {
      const text = typeof r.__text === "string" ? r.__text : "";
      if (!text.trim()) continue;
      const cwd =
        typeof r.__cwd === "string" && r.__cwd.trim().length > 0
          ? r.__cwd.trim()
          : undefined;
      let ts: number | undefined;
      if (typeof r.__ts === "number" && Number.isFinite(r.__ts)) {
        // Handle unix seconds vs milliseconds
        ts = r.__ts < 1e12 ? r.__ts * 1000 : r.__ts;
      } else if (typeof r.__ts === "string" && r.__ts.trim()) {
        const parsed = Date.parse(r.__ts);
        if (Number.isFinite(parsed)) {
          ts = parsed;
        }
      }
      const count =
        typeof r.__count === "number" && Number.isFinite(r.__count) && r.__count > 0
          ? Math.floor(r.__count)
          : 1;
      out.push({
        text,
        ...(cwd ? { cwd } : {}),
        ...(ts !== undefined ? { timestamp: ts } : {}),
        count,
      });
    }
    return out;
  } finally {
    close();
  }
}
