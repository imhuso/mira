import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Kernel } from "@mira/kernel";
import {
  STORAGE_AREA_EXTENSION_POINT,
  type StorageArea,
  type StorageCategory,
  type StorageContext,
  type StorageItem,
  type StorageKeepReason as StorageApiKeepReason,
  type StorageLabel as StorageApiLabel,
  type StorageSessionRef,
} from "@mira/storage-api";
import {
  DEFAULT_STORAGE_RETENTION_POLICY,
  type StorageCompactResult,
  type StoragePruneResult,
  type StorageRetentionPolicy,
  type Store,
} from "@mira/store-api";
import {
  STORAGE_OVERVIEW_UPDATED_TOPIC,
  STORAGE_RUN_UPDATED_TOPIC,
  compareReleaseVersions,
  type CallerContext,
  type StorageAreaView,
  type StorageCategoryView,
  type StorageHistoryResult,
  type StorageKeepReason as UiApiKeepReason,
  type StorageLabel as UiApiLabel,
  type StorageCompressionStatus,
  type StorageOverview,
  type StoragePolicy,
  type StoragePolicyFixedRule,
  type StoragePreview,
  type StoragePreviewCategory,
  type StorageRun,
  type StorageRunCategorySummary,
  type StorageRunIssue,
  type StorageRunPendingItem,
} from "@mira/ui-api";

type AssertTrue<T extends true> = T;
type AssertMutuallyAssignable<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;

/**
 * Compile-time parity guard: `@mira/ui-api` is zero-dependency and declares its own
 * copies of `StorageKeepReason` and `StorageLabel`. Typecheck fails if they ever
 * drift from `@mira/storage-api`.
 */
export type StorageApiUiApiParityCheck = [
  AssertTrue<AssertMutuallyAssignable<StorageApiKeepReason, UiApiKeepReason>>,
  AssertTrue<AssertMutuallyAssignable<StorageApiLabel, UiApiLabel>>,
  AssertTrue<
    AssertMutuallyAssignable<keyof StorageApiLabel, keyof UiApiLabel>
  >,
];
import type { BrowserService } from "../browser/browser-service.ts";
import {
  isStorageRetentionPolicyLoosened,
  resolveStorageConfig,
  type LayeredConfigService,
} from "../config/index.ts";
import type { DaemonService } from "../daemon/daemon-service.ts";
import { readVersionsSnapshot } from "../daemon/version-layout.ts";
import { AppError } from "../errors.ts";
import {
  inferMiraHomeDir,
  resolveWorktreeCleanupConfig,
  type MiraConfigStore,
} from "../mira-config.ts";
import type { SessionService, WorktreePruneResult } from "../session-service.ts";
import { assertUserOnlyAction } from "../unattended-attribution.ts";
import { createCoreStorageAreas } from "./core-areas.ts";
import {
  createStorageFs,
  isSameOrInside,
  measurePathSize,
  normalizeForCompare,
} from "./storage-fs.ts";

export const STORAGE_SERVICE_NAME = "storage";
export const STORAGE_HISTORY_KV_KEY = "storage:history";
export const MAX_STORAGE_HISTORY_RUNS = 50;
export const MAX_PREVIEW_ITEMS = 200;
export const MAX_PENDING_ITEMS = 200;
export const MAX_RUN_ISSUES = 200;
export const DEFAULT_PREVIEW_OLDER_THAN_DAYS = 30;
const DEFAULT_PLAN_TTL_MS = 15 * 60 * 1000;
const PROGRESS_PERSIST_INTERVAL_MS = 2_000;
const MAX_CACHED_PLANS_PER_GROUP = 20;
/** First release that reads compressed events. */
const COMPRESSED_EVENTS_SINCE = "0.1.18";
const COMPRESS_ROWS_PER_STEP = 100;
const COMPRESS_STEP_PAUSE_MS = 20;
const IDLE_CHECK_INTERVAL_MS = 5_000;
/** Then compact anyway: the pause is short, and a busy Core may never be idle. */
const IDLE_WAIT_LIMIT_MS = 30 * 60_000;
/** Below this, a full compaction is not worth blocking Core for a moment. */
const COMPACT_MIN_LOOSE_BYTES = 32 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

type PlanCallerGroup = "user" | "non_user";

export const STORAGE_FIXED_RETENTION_RULES: readonly StoragePolicyFixedRule[] = [
  { id: "deliveredInbox", days: 7 },
  { id: "orphanData", days: 1 },
  { id: "activityLogs", days: 30 },
  { id: "automationSeen", days: 90 },
];

export interface StoragePolicyPatch {
  readonly subagentSessions?: {
    readonly enabled?: boolean;
    readonly days?: number;
  };
  readonly subagentTranscripts?: {
    readonly enabled?: boolean;
    readonly days?: number;
  };
  readonly archivedTranscripts?: {
    readonly enabled?: boolean;
    readonly days?: number;
  };
}

export interface StorageServiceOptions {
  readonly kernel: Kernel;
  readonly sessions: SessionService;
  readonly configStore: MiraConfigStore;
  readonly configService: LayeredConfigService;
  readonly browser?: BrowserService;
  readonly daemon?: DaemonService;
  readonly miraHome?: string;
  readonly planTtlMs?: number;
  readonly now?: () => number;
}

interface ResolvedAreaEntry {
  readonly area: StorageArea;
  readonly isCore: boolean;
}

interface StoredPlanCategory {
  readonly id: string;
  readonly areaId: string;
  readonly label: { readonly en: string; readonly zh: string };
  readonly content: boolean;
  readonly allItems: readonly StorageItem[];
}

interface StoredCleanPlan {
  readonly planId: string;
  readonly callerGroup: PlanCallerGroup;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly olderThanDays: number;
  readonly requiresPermanentConfirmation: boolean;
  readonly categories: readonly StoredPlanCategory[];
}

interface ActiveRunState {
  run: StorageRun;
  plan?: StoredCleanPlan;
  controller?: AbortController;
  expiryTimer?: ReturnType<typeof setTimeout>;
  cancelRequested: boolean;
  executionPromise?: Promise<void>;
}

function stripPendingItems(run: StorageRun): StorageRun {
  if (!("pendingItems" in run) || run.pendingItems === undefined) {
    return run;
  }
  const { pendingItems: _dropped, ...rest } = run;
  return rest;
}

function isAbortError(err: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) {
    return false;
  }
  if (err !== undefined && err === signal.reason) {
    return true;
  }
  if (
    typeof err === "object" &&
    err !== null &&
    (err as { readonly name?: unknown }).name === "AbortError"
  ) {
    return true;
  }
  return false;
}

function isUserOnlyCaller(
  caller: CallerContext | undefined,
  invokerSessionId: string | undefined,
): boolean {
  try {
    assertUserOnlyAction(caller, invokerSessionId);
    return true;
  } catch {
    return false;
  }
}

function pruneResultToCounts(pruned: StoragePruneResult): Record<string, number> {
  const counts: Record<string, number> = {
    inboxDeleted: pruned.inboxDeleted,
    agentsDeleted: pruned.agentsDeleted,
    orphanEventsDeleted: pruned.orphanEventsDeleted,
  };
  if (pruned.archivedRootEventsPruned !== undefined) {
    counts.archivedRootEventsPruned = pruned.archivedRootEventsPruned;
  }
  if (pruned.archivedToolPayloadsTrimmed !== undefined) {
    counts.archivedToolPayloadsTrimmed = pruned.archivedToolPayloadsTrimmed;
  }
  if (pruned.staleKvDeleted !== undefined) {
    counts.staleKvDeleted = pruned.staleKvDeleted;
  }
  if (pruned.staleLogsDeleted !== undefined) {
    counts.staleLogsDeleted = pruned.staleLogsDeleted;
  }
  if (pruned.subagentSessionsDeleted !== undefined) {
    counts.subagentSessionsDeleted = pruned.subagentSessionsDeleted;
  }
  if (pruned.subagentTranscriptEventsDeleted !== undefined) {
    counts.subagentTranscriptEventsDeleted =
      pruned.subagentTranscriptEventsDeleted;
  }
  return counts;
}

function sumCounts(counts: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const v of Object.values(counts)) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      total += v;
    }
  }
  return total;
}

export class StorageService {
  private readonly kernel: Kernel;
  private readonly sessions: SessionService;
  private readonly configStore: MiraConfigStore;
  private readonly configService: LayeredConfigService;
  private readonly browser?: BrowserService;
  private readonly daemon?: DaemonService;
  private readonly miraHome: string;
  private readonly planTtlMs: number;
  private readonly nowFn: () => number;

  private cachedOverview: StorageOverview;
  private scanPromise: Promise<StorageOverview> | null = null;
  private scanController: AbortController | null = null;
  private readonly plans = new Map<string, StoredCleanPlan>();
  private activeRunState: ActiveRunState | null = null;
  private history: StorageRun[] = [];
  private disposed = false;
  private compression: Promise<void> | null = null;

  constructor(options: StorageServiceOptions) {
    this.kernel = options.kernel;
    this.sessions = options.sessions;
    this.configStore = options.configStore;
    this.configService = options.configService;
    this.browser = options.browser;
    this.daemon = options.daemon;
    this.miraHome = path.resolve(
      options.miraHome ?? inferMiraHomeDir(options.configStore.filePath),
    );
    this.planTtlMs = options.planTtlMs ?? DEFAULT_PLAN_TTL_MS;
    this.nowFn = options.now ?? (() => Date.now());
    this.cachedOverview = this.buildEmptyOverview(false);
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  private getActiveLogPaths(): ReadonlySet<string> {
    const out = new Set<string>();
    const logsDir = path.join(this.miraHome, "logs");
    out.add(normalizeForCompare(path.join(logsDir, "core.out.log")));
    out.add(normalizeForCompare(path.join(logsDir, "core.err.log")));
    if (this.daemon) {
      out.add(normalizeForCompare(this.daemon.stdoutLogPath));
      out.add(normalizeForCompare(this.daemon.stderrLogPath));
    }
    return out;
  }

  private getContributedAreas(): readonly StorageArea[] {
    return this.kernel.contributions.getAll<StorageArea>(
      STORAGE_AREA_EXTENSION_POINT,
    );
  }

  private resolveAllAreas(): {
    readonly entries: readonly ResolvedAreaEntry[];
    readonly coreAccountedRoots: readonly string[];
  } {
    const contributed = this.getContributedAreas();
    const contributedRoots: string[] = [];
    for (const area of contributed) {
      for (const r of area.roots) {
        if (typeof r === "string" && r.trim().length > 0) {
          contributedRoots.push(path.resolve(r));
        }
      }
    }

    const core = createCoreStorageAreas({
      miraHome: this.miraHome,
      sessions: this.sessions,
      getStore: () => this.getStore(),
      browser: this.browser,
      daemon: this.daemon,
      getContributedRoots: () => contributedRoots,
      estimateSessionBytes: (refs, ctx) => this.estimateSessionBytes(refs, ctx),
      getActiveLogPaths: () => this.getActiveLogPaths(),
    });

    const entries: ResolvedAreaEntry[] = [];
    const seenAreaIds = new Set<string>();
    const seenCategoryIds = new Set<string>();

    for (const area of core.areas) {
      seenAreaIds.add(area.id);
      for (const cat of area.categories) {
        seenCategoryIds.add(cat.id);
      }
      entries.push({ area, isCore: true });
    }

    for (const area of contributed) {
      if (!area || typeof area.id !== "string" || !area.id.trim()) continue;
      if (area.id === "other" || seenAreaIds.has(area.id)) continue;
      seenAreaIds.add(area.id);
      const filteredCategories = area.categories.filter((c) => {
        if (!c || typeof c.id !== "string" || !c.id.trim()) return false;
        if (seenCategoryIds.has(c.id)) return false;
        seenCategoryIds.add(c.id);
        return true;
      });
      entries.push({
        area: { ...area, categories: filteredCategories },
        isCore: false,
      });
    }

    return { entries, coreAccountedRoots: core.accountedRoots };
  }

  private buildAreaContext(
    area: StorageArea,
    now: number,
    olderThanMs: number,
    signal: AbortSignal,
  ): StorageContext {
    const activeLogs = this.getActiveLogPaths();
    const fsGuard = createStorageFs({
      miraHome: this.miraHome,
      allowedRoots: area.roots,
      isPathCurrentlyInUse: (realPath) =>
        activeLogs.has(normalizeForCompare(realPath)),
    });
    return {
      now,
      olderThanMs,
      signal,
      fs: fsGuard,
      sessionState: (ref) => this.sessions.getSessionStateForStorage(ref),
    };
  }

  private async estimateSessionBytes(
    refs: readonly StorageSessionRef[],
    parentCtx: StorageContext,
  ): Promise<number> {
    if (refs.length === 0) return 0;
    const contributed = this.getContributedAreas();
    let total = 0;
    for (const area of contributed) {
      if (typeof area.sessionBytes !== "function") continue;
      const areaCtx = this.buildAreaContext(
        area,
        parentCtx.now,
        parentCtx.olderThanMs,
        parentCtx.signal,
      );
      for (const ref of refs) {
        if (parentCtx.signal.aborted) return total;
        try {
          const bytes = await area.sessionBytes(ref, areaCtx);
          if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) {
            total += bytes;
          }
        } catch {
          // Best-effort estimate during preview.
        }
      }
    }
    return total;
  }

  /**
   * Called after a session (and its descendants) is permanently deleted.
   * Releases runtime files from contributed areas for refs that nothing else references.
   */
  async releaseSessionRefs(
    refs: readonly StorageSessionRef[],
  ): Promise<number> {
    if (refs.length === 0) return 0;
    const healthy = await this.sessions.checkPersistedSessionsHealthy();
    if (!healthy) {
      return 0;
    }
    const contributed = this.getContributedAreas();
    const now = this.nowFn();
    const signal = new AbortController().signal;
    let totalFreed = 0;

    for (const ref of refs) {
      if (this.sessions.getSessionStateForStorage(ref) !== "unreferenced") {
        continue;
      }
      for (const area of contributed) {
        if (typeof area.releaseSession !== "function") continue;
        const areaCtx = this.buildAreaContext(area, now, 0, signal);
        try {
          const res = await area.releaseSession(ref, areaCtx);
          if (res.status === "removed" && res.freedBytes > 0) {
            totalFreed += res.freedBytes;
          }
        } catch {
          // Never fail session disposal because a contributed area's releaseSession threw.
        }
      }
    }
    return totalFreed;
  }

  private buildEmptyOverview(scanning: boolean): StorageOverview {
    const { entries } = this.resolveAllAreas();
    const areas: StorageAreaView[] = entries.map((e) => ({
      id: e.area.id,
      label: e.area.label,
      bytes: null,
    }));
    areas.push({
      id: "other",
      label: { en: "Other", zh: "其他" },
      bytes: null,
    });
    const categories: StorageCategoryView[] = [];
    for (const e of entries) {
      for (const cat of e.area.categories) {
        categories.push({
          id: cat.id,
          areaId: e.area.id,
          label: cat.label,
          description: cat.description,
          content: cat.content,
          ageApplies: cat.ageApplies,
          reclaimableBytes: null,
          itemCount: null,
        });
      }
    }
    return {
      scanning,
      scannedAt: null,
      totalBytes: 0,
      reclaimableBytes: 0,
      areas,
      categories,
    };
  }

  /**
   * Hydrates cleanup history from SQLite KV. Runs left `"running"` (or `"awaiting_confirmation"`)
   * from a prior Core process are marked `"interrupted"`.
   */
  async hydrateFromStore(): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    const saved = await store.kv.get<unknown>(STORAGE_HISTORY_KV_KEY);
    if (!Array.isArray(saved)) {
      this.history = [];
      return;
    }
    let mutated = false;
    const now = this.nowFn();
    const loaded: StorageRun[] = [];
    for (const entry of saved) {
      if (!entry || typeof entry !== "object") continue;
      const run = entry as StorageRun;
      if (typeof run.id !== "string" || typeof run.state !== "string") continue;
      if (run.state === "running") {
        mutated = true;
        loaded.push({
          ...stripPendingItems(run),
          estimatedBytes:
            typeof run.estimatedBytes === "number" ? run.estimatedBytes : 0,
          state: "interrupted",
          finishedAt: run.finishedAt ?? now,
        });
      } else if (run.state === "awaiting_confirmation") {
        // An awaiting_confirmation run's plan lives only in memory and does not survive restart.
        mutated = true;
        loaded.push({
          ...stripPendingItems(run),
          estimatedBytes:
            typeof run.estimatedBytes === "number" ? run.estimatedBytes : 0,
          state: "cancelled",
          finishedAt: run.finishedAt ?? now,
        });
      } else {
        const cleaned = stripPendingItems(run);
        if (cleaned !== run) {
          mutated = true;
        }
        loaded.push({
          ...cleaned,
          estimatedBytes:
            typeof cleaned.estimatedBytes === "number"
              ? cleaned.estimatedBytes
              : 0,
        });
      }
    }
    this.history = loaded.slice(0, MAX_STORAGE_HISTORY_RUNS);
    if (mutated) {
      await this.persistHistory();
    }
  }

  private async persistHistory(): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    try {
      await store.kv.set(
        STORAGE_HISTORY_KV_KEY,
        this.history.slice(0, MAX_STORAGE_HISTORY_RUNS).map(stripPendingItems),
      );
    } catch {
      // Non-fatal history write error.
    }
  }

  private upsertHistoryRun(run: StorageRun): void {
    const idx = this.history.findIndex((r) => r.id === run.id);
    if (idx >= 0) {
      this.history[idx] = run;
    } else {
      this.history.unshift(run);
    }
    if (this.history.length > MAX_STORAGE_HISTORY_RUNS) {
      this.history.length = MAX_STORAGE_HISTORY_RUNS;
    }
  }

  // -------------------------------------------------------------------------
  // Overview (non-blocking background scan + cached snapshot)
  // -------------------------------------------------------------------------

  getOverview(options?: { readonly refresh?: boolean }): StorageOverview {
    const shouldRefresh =
      options?.refresh === true || this.cachedOverview.scannedAt === null;
    if (shouldRefresh && !this.scanPromise && !this.disposed) {
      this.cachedOverview = {
        ...this.cachedOverview,
        scanning: true,
      };
      this.kernel.events.emit(
        STORAGE_OVERVIEW_UPDATED_TOPIC,
        this.cachedOverview,
      );
      this.scanPromise = this.runOverviewScan().finally(() => {
        this.scanPromise = null;
        this.scanController = null;
      });
    }
    return this.cachedOverview;
  }

  /** Awaits the in-flight overview scan if one is running (useful for tests). */
  async waitForOverviewScan(): Promise<StorageOverview> {
    if (this.scanPromise) {
      return await this.scanPromise;
    }
    return this.cachedOverview;
  }

  private async runOverviewScan(): Promise<StorageOverview> {
    const controller = new AbortController();
    this.scanController = controller;
    const { signal } = controller;
    const now = this.nowFn();
    const defaultOlderThanMs = DEFAULT_PREVIEW_OLDER_THAN_DAYS * DAY_MS;

    await this.sessions.checkPersistedSessionsHealthy();

    const { entries, coreAccountedRoots } = this.resolveAllAreas();
    const areas: StorageAreaView[] = [];
    const categories: StorageCategoryView[] = [];
    const accountedPaths = new Set<string>();
    const addAccounted = (p: string) => {
      accountedPaths.add(normalizeForCompare(p));
      try {
        accountedPaths.add(normalizeForCompare(fs.realpathSync(p)));
      } catch {
        // Path may not exist yet.
      }
    };
    for (const root of coreAccountedRoots) {
      addAccounted(root);
    }

    for (const { area, isCore } of entries) {
      if (signal.aborted) break;
      if (!isCore) {
        for (const r of area.roots) {
          if (typeof r === "string" && r.trim()) {
            const abs = path.resolve(r);
            if (isSameOrInside(this.miraHome, abs)) {
              addAccounted(abs);
            } else {
              try {
                const realAbs = fs.realpathSync(abs);
                const realHome = fs.realpathSync(this.miraHome);
                if (isSameOrInside(realHome, realAbs)) {
                  addAccounted(abs);
                }
              } catch {
                // ignore
              }
            }
          }
        }
      }
      const areaCtx = this.buildAreaContext(
        area,
        now,
        defaultOlderThanMs,
        signal,
      );
      try {
        const usage = await area.usage(areaCtx);
        const bytes =
          typeof usage?.bytes === "number" &&
          Number.isFinite(usage.bytes) &&
          usage.bytes >= 0
            ? usage.bytes
            : 0;
        areas.push({
          id: area.id,
          label: area.label,
          bytes,
        });
      } catch (err) {
        areas.push({
          id: area.id,
          label: area.label,
          bytes: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      for (const cat of area.categories) {
        if (signal.aborted) break;
        try {
          const scanRes = await cat.scan(areaCtx);
          let catBytes = 0;
          for (const item of scanRes.items) {
            if (
              typeof item.bytes === "number" &&
              Number.isFinite(item.bytes) &&
              item.bytes > 0
            ) {
              catBytes += item.bytes;
            }
          }
          categories.push({
            id: cat.id,
            areaId: area.id,
            label: cat.label,
            description: cat.description,
            content: cat.content,
            ageApplies: cat.ageApplies,
            reclaimableBytes: catBytes,
            itemCount: scanRes.items.length,
          });
        } catch {
          categories.push({
            id: cat.id,
            areaId: area.id,
            label: cat.label,
            description: cat.description,
            content: cat.content,
            ageApplies: cat.ageApplies,
            reclaimableBytes: null,
            itemCount: null,
          });
        }
      }
    }

    // Remainder area `other`: measures everything in MIRA_HOME not accounted for by Core or contributed areas.
    let otherBytes: number | null = 0;
    let otherError: string | undefined;
    try {
      otherBytes = await measurePathSize(this.miraHome, signal, {
        excludePaths: accountedPaths,
      });
    } catch (err) {
      otherBytes = null;
      otherError = err instanceof Error ? err.message : String(err);
    }
    areas.push({
      id: "other",
      label: { en: "Other", zh: "其他" },
      bytes: otherBytes,
      ...(otherError ? { error: otherError } : {}),
    });

    const totalBytes = areas.reduce((sum, a) => sum + (a.bytes ?? 0), 0);
    const reclaimableBytes = categories.reduce(
      (sum, c) => sum + (c.reclaimableBytes ?? 0),
      0,
    );

    const { compression } = this.cachedOverview;
    const snapshot: StorageOverview = {
      ...(compression ? { compression } : {}),
      scanning: false,
      scannedAt: this.nowFn(),
      totalBytes,
      reclaimableBytes,
      areas,
      categories,
    };
    this.cachedOverview = snapshot;
    if (!this.disposed) {
      this.kernel.events.emit(STORAGE_OVERVIEW_UPDATED_TOPIC, snapshot);
    }
    return snapshot;
  }

  // -------------------------------------------------------------------------
  // Preview (mutates nothing, returns expiring fixed-list plan)
  // -------------------------------------------------------------------------

  async preview(options: {
    readonly categories: readonly string[];
    readonly olderThanDays?: number;
    readonly caller?: CallerContext;
    readonly invokerSessionId?: string;
  }): Promise<StoragePreview> {
    const olderThanDays =
      options.olderThanDays ?? DEFAULT_PREVIEW_OLDER_THAN_DAYS;
    if (
      typeof olderThanDays !== "number" ||
      !Number.isInteger(olderThanDays) ||
      olderThanDays < 0 ||
      olderThanDays > 3650
    ) {
      throw new AppError(
        "STORAGE_INVALID_PARAM",
        -32602,
        'Parameter "olderThanDays" must be an integer between 0 and 3650',
      );
    }

    const requestedIds = [...new Set(options.categories.map((c) => c.trim()).filter(Boolean))];
    if (requestedIds.length === 0) {
      throw new AppError(
        "STORAGE_INVALID_PARAM",
        -32602,
        'Parameter "categories" must be a non-empty list of category IDs',
      );
    }

    await this.sessions.checkPersistedSessionsHealthy();

    const { entries } = this.resolveAllAreas();
    const categoryLookup = new Map<
      string,
      { readonly area: StorageArea; readonly category: StorageCategory }
    >();
    for (const { area } of entries) {
      for (const cat of area.categories) {
        categoryLookup.set(cat.id, { area, category: cat });
      }
    }

    for (const id of requestedIds) {
      if (!categoryLookup.has(id)) {
        throw new AppError(
          "STORAGE_UNKNOWN_CATEGORY",
          -32602,
          `Unknown storage category "${id}"`,
          { categoryId: id },
        );
      }
    }

    const now = this.nowFn();
    const olderThanMs = olderThanDays * DAY_MS;
    const signal = new AbortController().signal;

    const previewCategories: StoragePreviewCategory[] = [];
    const planCategories: StoredPlanCategory[] = [];
    let totalItemCount = 0;
    let totalBytes = 0;
    let requiresPermanentConfirmation = false;

    for (const id of requestedIds) {
      const { area, category } = categoryLookup.get(id)!;
      if (category.content) {
        requiresPermanentConfirmation = true;
      }
      const ctx = this.buildAreaContext(area, now, olderThanMs, signal);
      try {
        const res = await category.scan(ctx);
        const catBytes = res.items.reduce(
          (sum, item) =>
            sum +
            (typeof item.bytes === "number" &&
            Number.isFinite(item.bytes) &&
            item.bytes > 0
              ? item.bytes
              : 0),
          0,
        );
        totalItemCount += res.items.length;
        totalBytes += catBytes;

        planCategories.push({
          id: category.id,
          areaId: area.id,
          label: category.label,
          content: category.content,
          // Fixed list: clean ONLY removes items listed here (S2).
          allItems: res.items.map((item) => ({ ...item })),
        });

        previewCategories.push({
          id: category.id,
          content: category.content,
          itemCount: res.items.length,
          bytes: catBytes,
          items: res.items.slice(0, MAX_PREVIEW_ITEMS),
          kept: res.kept.slice(0, MAX_PREVIEW_ITEMS),
          keptCount: res.kept.length,
        });
      } catch (err) {
        planCategories.push({
          id: category.id,
          areaId: area.id,
          label: category.label,
          content: category.content,
          allItems: [],
        });
        previewCategories.push({
          id: category.id,
          content: category.content,
          itemCount: 0,
          bytes: 0,
          items: [],
          kept: [],
          keptCount: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.pruneExpiredPlans(now);
    const callerGroup: PlanCallerGroup = isUserOnlyCaller(
      options.caller,
      options.invokerSessionId,
    )
      ? "user"
      : "non_user";
    const planId = `plan_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const expiresAt = now + this.planTtlMs;
    const plan: StoredCleanPlan = {
      planId,
      callerGroup,
      createdAt: now,
      expiresAt,
      olderThanDays,
      requiresPermanentConfirmation,
      categories: planCategories,
    };
    this.plans.set(planId, plan);
    let groupCount = 0;
    for (const existing of this.plans.values()) {
      if (existing.callerGroup === callerGroup) {
        groupCount++;
      }
    }
    if (groupCount > MAX_CACHED_PLANS_PER_GROUP) {
      for (const [id, existing] of this.plans) {
        if (existing.callerGroup !== callerGroup) continue;
        this.plans.delete(id);
        groupCount--;
        if (groupCount <= MAX_CACHED_PLANS_PER_GROUP) break;
      }
    }

    return {
      planId,
      createdAt: now,
      expiresAt,
      olderThanDays,
      itemCount: totalItemCount,
      bytes: totalBytes,
      requiresPermanentConfirmation,
      categories: previewCategories,
    };
  }

  private pruneExpiredPlans(now: number): void {
    for (const [id, plan] of this.plans) {
      if (now > plan.expiresAt) {
        this.plans.delete(id);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Clean / Confirm / Cancel / Run / History
  // -------------------------------------------------------------------------

  private expireAwaitingRunIfNeeded(now: number): boolean {
    const active = this.activeRunState;
    if (
      !active ||
      active.run.state !== "awaiting_confirmation" ||
      !active.plan
    ) {
      return false;
    }
    if (now <= active.plan.expiresAt) {
      return false;
    }
    if (active.expiryTimer) {
      clearTimeout(active.expiryTimer);
      active.expiryTimer = undefined;
    }
    const cancelled: StorageRun = {
      ...stripPendingItems(active.run),
      state: "cancelled",
      finishedAt: now,
    };
    active.run = cancelled;
    active.plan = undefined;
    this.activeRunState = null;
    this.upsertHistoryRun(cancelled);
    void this.persistHistory();
    if (!this.disposed) {
      this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, cancelled);
    }
    return true;
  }

  startClean(options: {
    readonly planId: string;
    readonly confirmPermanent?: boolean;
    readonly caller?: CallerContext;
    readonly invokerSessionId?: string;
  }): StorageRun {
    const now = this.nowFn();
    this.pruneExpiredPlans(now);
    this.expireAwaitingRunIfNeeded(now);

    const plan = this.plans.get(options.planId);
    if (!plan) {
      throw new AppError(
        "STORAGE_PLAN_EXPIRED",
        -32004,
        `Storage cleanup plan "${options.planId}" was not found or has expired; please run preview again`,
        { planId: options.planId },
      );
    }
    if (now > plan.expiresAt) {
      this.plans.delete(options.planId);
      throw new AppError(
        "STORAGE_PLAN_EXPIRED",
        -32004,
        `Storage cleanup plan "${options.planId}" has expired; please run preview again`,
        { planId: options.planId },
      );
    }

    if (
      this.activeRunState &&
      (this.activeRunState.run.state === "running" ||
        this.activeRunState.run.state === "awaiting_confirmation")
    ) {
      throw new AppError(
        "STORAGE_RUN_ACTIVE",
        -32002,
        `Another storage cleanup run ("${this.activeRunState.run.id}") is already ${this.activeRunState.run.state}`,
        { activeRunId: this.activeRunState.run.id },
      );
    }

    const total = plan.categories.reduce(
      (sum, c) => sum + c.allItems.length,
      0,
    );
    const estimatedBytes = plan.categories.reduce(
      (sum, c) =>
        sum +
        c.allItems.reduce(
          (catSum, item) =>
            catSum +
            (typeof item.bytes === "number" &&
            Number.isFinite(item.bytes) &&
            item.bytes > 0
              ? item.bytes
              : 0),
          0,
        ),
      0,
    );
    const initialCategories: StorageRunCategorySummary[] = plan.categories.map(
      (c) => ({
        id: c.id,
        label: c.label,
        removed: 0,
        skipped: 0,
        failed: 0,
        freedBytes: 0,
        total: c.allItems.length,
      }),
    );

    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

    if (plan.requiresPermanentConfirmation) {
      const userSurface = isUserOnlyCaller(
        options.caller,
        options.invokerSessionId,
      );
      if (!userSurface) {
        // S6: Non-interactive / agent / CLI / remote-chat caller gets awaiting_confirmation.
        this.plans.delete(options.planId);
        const pendingItems: StorageRunPendingItem[] = [];
        for (const cat of plan.categories) {
          for (const item of cat.allItems) {
            if (pendingItems.length >= MAX_PENDING_ITEMS) break;
            pendingItems.push({
              categoryId: cat.id,
              label: item.label,
              bytes: item.bytes,
              ...(item.lastUsedAt !== undefined
                ? { lastUsedAt: item.lastUsedAt }
                : {}),
            });
          }
          if (pendingItems.length >= MAX_PENDING_ITEMS) break;
        }
        const awaitingRun: StorageRun = {
          id: runId,
          trigger: "manual",
          state: "awaiting_confirmation",
          startedAt: now,
          total,
          processed: 0,
          removed: 0,
          skipped: 0,
          failed: 0,
          freedBytes: 0,
          estimatedBytes,
          olderThanDays: plan.olderThanDays,
          requiresPermanentConfirmation: true,
          pendingItems,
          categories: initialCategories,
          issues: [],
        };
        const delayMs = Math.max(1, plan.expiresAt - now);
        const expiryTimer = setTimeout(() => {
          this.expireAwaitingRunIfNeeded(this.nowFn());
        }, delayMs);
        expiryTimer.unref?.();
        this.activeRunState = {
          run: awaitingRun,
          plan,
          expiryTimer,
          cancelRequested: false,
        };
        this.upsertHistoryRun(awaitingRun);
        void this.persistHistory();
        this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, awaitingRun);
        return awaitingRun;
      }
      if (options.confirmPermanent !== true) {
        // S5: Even on an interactive user surface, permanent deletion requires explicit confirmPermanent=true.
        throw new AppError(
          "STORAGE_CONFIRMATION_REQUIRED",
          -32010,
          "Cleaning permanent session content requires confirmPermanent=true",
          { planId: options.planId },
        );
      }
    }

    this.plans.delete(options.planId);
    const runningRun: StorageRun = {
      id: runId,
      trigger: "manual",
      state: "running",
      startedAt: now,
      total,
      processed: 0,
      removed: 0,
      skipped: 0,
      failed: 0,
      freedBytes: 0,
      estimatedBytes,
      olderThanDays: plan.olderThanDays,
      requiresPermanentConfirmation: plan.requiresPermanentConfirmation,
      categories: initialCategories,
      issues: [],
    };
    const controller = new AbortController();
    const state: ActiveRunState = {
      run: runningRun,
      plan,
      controller,
      cancelRequested: false,
    };
    this.activeRunState = state;
    this.upsertHistoryRun(runningRun);
    void this.persistHistory();
    this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, runningRun);
    state.executionPromise = this.executeRun(state, plan);
    return runningRun;
  }

  confirmRun(options: {
    readonly runId: string;
    readonly caller?: CallerContext;
    readonly invokerSessionId?: string;
  }): StorageRun {
    // S6: Only desktop-ui or mobile-ui (without invokerSessionId) can approve awaiting_confirmation runs.
    assertUserOnlyAction(
      options.caller,
      options.invokerSessionId,
      "确认永久存储清理",
    );

    const now = this.nowFn();
    const activeBeforeExpiry = this.activeRunState;
    if (
      activeBeforeExpiry &&
      activeBeforeExpiry.run.id === options.runId &&
      activeBeforeExpiry.run.state === "awaiting_confirmation" &&
      activeBeforeExpiry.plan &&
      now > activeBeforeExpiry.plan.expiresAt
    ) {
      this.expireAwaitingRunIfNeeded(now);
      throw new AppError(
        "STORAGE_PLAN_EXPIRED",
        -32004,
        `Storage cleanup plan for run "${options.runId}" has expired; please run preview again`,
        { runId: options.runId },
      );
    }

    const active = this.activeRunState;
    if (
      !active ||
      active.run.id !== options.runId ||
      active.run.state !== "awaiting_confirmation" ||
      !active.plan
    ) {
      throw new AppError(
        "STORAGE_RUN_NOT_AWAITING",
        -32004,
        `Storage run "${options.runId}" is not awaiting confirmation`,
        { runId: options.runId },
      );
    }

    if (active.expiryTimer) {
      clearTimeout(active.expiryTimer);
      active.expiryTimer = undefined;
    }
    const plan = active.plan;
    const controller = new AbortController();
    active.controller = controller;
    active.cancelRequested = false;
    // Drop pendingItems once the run starts so history never keeps session titles.
    active.run = {
      ...stripPendingItems(active.run),
      state: "running",
    };
    this.upsertHistoryRun(active.run);
    void this.persistHistory();
    this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, active.run);
    active.executionPromise = this.executeRun(active, plan);
    return active.run;
  }

  cancelRun(runId: string): StorageRun {
    this.expireAwaitingRunIfNeeded(this.nowFn());
    const active = this.activeRunState;
    if (active && active.run.id === runId) {
      if (active.run.state === "awaiting_confirmation") {
        if (active.expiryTimer) {
          clearTimeout(active.expiryTimer);
          active.expiryTimer = undefined;
        }
        const cancelled: StorageRun = {
          ...stripPendingItems(active.run),
          state: "cancelled",
          finishedAt: this.nowFn(),
        };
        active.run = cancelled;
        active.plan = undefined;
        this.activeRunState = null;
        this.upsertHistoryRun(cancelled);
        void this.persistHistory();
        this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, cancelled);
        return cancelled;
      }
      if (active.run.state === "running") {
        active.cancelRequested = true;
        active.controller?.abort();
        return active.run;
      }
      return active.run;
    }

    const historic = this.history.find((r) => r.id === runId);
    if (!historic) {
      throw new AppError(
        "STORAGE_RUN_NOT_FOUND",
        -32004,
        `Storage run "${runId}" was not found`,
        { runId },
      );
    }
    return historic;
  }

  getRun(runId: string): StorageRun {
    this.expireAwaitingRunIfNeeded(this.nowFn());
    if (this.activeRunState?.run.id === runId) {
      return this.activeRunState.run;
    }
    const found = this.history.find((r) => r.id === runId);
    if (!found) {
      throw new AppError(
        "STORAGE_RUN_NOT_FOUND",
        -32004,
        `Storage run "${runId}" was not found`,
        { runId },
      );
    }
    return found;
  }

  /** Awaits completion of the current active run if it is running (useful for tests). */
  async waitForActiveRun(): Promise<StorageRun | null> {
    const active = this.activeRunState;
    if (!active) return null;
    if (active.executionPromise) {
      await active.executionPromise;
    }
    return active.run;
  }

  getHistory(options?: { readonly limit?: number }): StorageHistoryResult {
    this.expireAwaitingRunIfNeeded(this.nowFn());
    const rawLimit = options?.limit ?? MAX_STORAGE_HISTORY_RUNS;
    const limit = Math.max(
      1,
      Math.min(MAX_STORAGE_HISTORY_RUNS, Math.floor(rawLimit)),
    );
    return { runs: this.history.slice(0, limit) };
  }

  private async executeRun(
    state: ActiveRunState,
    plan: StoredCleanPlan,
  ): Promise<void> {
    const signal = state.controller?.signal ?? new AbortController().signal;
    const olderThanMs = plan.olderThanDays * DAY_MS;
    const catSummaries = state.run.categories.map((c) => ({ ...c }));
    const issues: StorageRunIssue[] = [...state.run.issues];
    let processed = 0;
    let removed = 0;
    let skipped = 0;
    let failed = 0;
    let freedBytes = 0;
    let lastPersistedAt = this.nowFn();
    let unexpectedFailure = false;

    const pushIssue = (issue: StorageRunIssue) => {
      if (issues.length < MAX_RUN_ISSUES) {
        issues.push(issue);
      }
    };

    const emitProgress = () => {
      state.run = {
        ...state.run,
        processed,
        removed,
        skipped,
        failed,
        freedBytes,
        categories: catSummaries.map((c) => ({ ...c })),
        issues: [...issues],
      };
      this.upsertHistoryRun(state.run);
      const now = this.nowFn();
      if (now - lastPersistedAt >= PROGRESS_PERSIST_INTERVAL_MS) {
        lastPersistedAt = now;
        void this.persistHistory();
      }
      if (!this.disposed) {
        this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, state.run);
      }
    };

    try {
      const { entries } = this.resolveAllAreas();
      const categoryLookup = new Map<
        string,
        { readonly area: StorageArea; readonly category: StorageCategory }
      >();
      for (const { area } of entries) {
        for (const cat of area.categories) {
          categoryLookup.set(cat.id, { area, category: cat });
        }
      }

      await this.sessions.checkPersistedSessionsHealthy();

      outer: for (let ci = 0; ci < plan.categories.length; ci++) {
        const planCat = plan.categories[ci]!;
        const catSummary = catSummaries[ci]!;
        const resolved = categoryLookup.get(planCat.id);

        for (const item of planCat.allItems) {
          if (state.cancelRequested || signal.aborted || this.disposed) {
            break outer;
          }
          if (!resolved) {
            skipped++;
            catSummary.skipped++;
            processed++;
            pushIssue({
              categoryId: planCat.id,
              label: item.label,
              outcome: "skipped",
              reason: "already_gone",
              detail: "category is no longer registered",
            });
            emitProgress();
            continue;
          }

          const ctx = this.buildAreaContext(
            resolved.area,
            this.nowFn(),
            olderThanMs,
            signal,
          );
          try {
            const res = await resolved.category.remove(item.id, ctx);
            if (res.status === "removed") {
              const bytes =
                typeof res.freedBytes === "number" &&
                Number.isFinite(res.freedBytes) &&
                res.freedBytes > 0
                  ? res.freedBytes
                  : 0;
              removed++;
              catSummary.removed++;
              freedBytes += bytes;
              catSummary.freedBytes += bytes;
            } else {
              skipped++;
              catSummary.skipped++;
              pushIssue({
                categoryId: planCat.id,
                label: item.label,
                outcome: "skipped",
                reason: res.reason,
                ...(res.detail ? { detail: res.detail } : {}),
              });
            }
          } catch (err) {
            // An abort triggered by cancel or Core shutdown ends the run cleanly
            // without counting the aborted item as failed or removed.
            if (
              (state.cancelRequested || this.disposed) &&
              isAbortError(err, signal)
            ) {
              break outer;
            }
            // S7 / C4: One failure never stops the rest of the run.
            failed++;
            catSummary.failed++;
            pushIssue({
              categoryId: planCat.id,
              label: item.label,
              outcome: "failed",
              reason: err instanceof Error ? err.message : String(err),
            });
          }
          processed++;
          emitProgress();
        }
      }
    } catch (err) {
      if (
        (state.cancelRequested || this.disposed) &&
        isAbortError(err, signal)
      ) {
        // Run aborted by cancel or Core shutdown; final state handled in finally.
      } else {
        unexpectedFailure = true;
        const errMsg = err instanceof Error ? err.message : String(err);
        const remaining = Math.max(1, state.run.total - processed);
        failed += remaining;
        for (let ci = 0; ci < plan.categories.length; ci++) {
          const catSummary = catSummaries[ci]!;
          const catDone =
            catSummary.removed + catSummary.skipped + catSummary.failed;
          const catRem = Math.max(0, catSummary.total - catDone);
          if (catRem > 0) {
            catSummary.failed += catRem;
          }
        }
        pushIssue({
          categoryId: plan.categories[0]?.id ?? "storage",
          label: "Storage cleanup",
          outcome: "failed",
          reason: errMsg,
        });
      }
    } finally {
      const finalState = state.cancelRequested
        ? "cancelled"
        : this.disposed
          ? "interrupted"
          : signal.aborted
            ? "cancelled"
            : "done";

      state.run = {
        ...state.run,
        state: finalState,
        finishedAt: this.nowFn(),
        processed,
        removed,
        skipped,
        failed,
        freedBytes,
        categories: catSummaries.map((c) => ({ ...c })),
        issues: [...issues],
      };
      this.upsertHistoryRun(state.run);
      await this.persistHistory();
      if (this.activeRunState === state) {
        this.activeRunState = null;
      }
      if (!this.disposed) {
        this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, state.run);
        if (!unexpectedFailure) {
          // Refresh cached overview in background after cleanup finishes.
          void this.getOverview({ refresh: true });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Automatic Policy (stored in global config.yml)
  // -------------------------------------------------------------------------

  getRetentionPolicy(): StorageRetentionPolicy {
    // Always read strictly from global config.yml; project/local/child config cannot override this.
    return resolveStorageConfig(this.configStore.read().storage).retention;
  }

  getPolicy(): StoragePolicy {
    const retention = this.getRetentionPolicy();
    const worktreesCfg = resolveWorktreeCleanupConfig(this.configStore.read());
    return {
      subagentSessions: retention.subagentSessions,
      subagentTranscripts: retention.subagentTranscripts,
      archivedTranscripts: retention.archivedTranscripts,
      defaults: DEFAULT_STORAGE_RETENTION_POLICY,
      fixedRules: STORAGE_FIXED_RETENTION_RULES,
      worktrees: { archivedDays: worktreesCfg.archivedDays },
    };
  }

  setPolicy(options: {
    readonly patch: StoragePolicyPatch;
    readonly caller?: CallerContext;
    readonly invokerSessionId?: string;
  }): StoragePolicy {
    const current = this.getRetentionPolicy();
    const mergeRule = (
      key: keyof StorageRetentionPolicy,
      incoming?: { readonly enabled?: boolean; readonly days?: number },
    ) => {
      const cur = current[key];
      if (!incoming) return cur;
      const enabled =
        incoming.enabled !== undefined ? incoming.enabled : cur.enabled;
      const days = incoming.days !== undefined ? incoming.days : cur.days;
      if (typeof enabled !== "boolean") {
        throw new AppError(
          "STORAGE_INVALID_PARAM",
          -32602,
          `Invalid "${key}.enabled": expected boolean`,
        );
      }
      if (
        typeof days !== "number" ||
        !Number.isInteger(days) ||
        days < 1 ||
        days > 3650
      ) {
        throw new AppError(
          "STORAGE_INVALID_PARAM",
          -32602,
          `Invalid "${key}.days": expected an integer between 1 and 3650`,
        );
      }
      return { enabled, days };
    };

    const next: StorageRetentionPolicy = {
      subagentSessions: mergeRule(
        "subagentSessions",
        options.patch.subagentSessions,
      ),
      subagentTranscripts: mergeRule(
        "subagentTranscripts",
        options.patch.subagentTranscripts,
      ),
      archivedTranscripts: mergeRule(
        "archivedTranscripts",
        options.patch.archivedTranscripts,
      ),
    };

    // S6: Loosening the policy (enabling deletion or shortening retention) is strictly user-only.
    if (isStorageRetentionPolicyLoosened(current, next)) {
      assertUserOnlyAction(
        options.caller,
        options.invokerSessionId,
        "扩大自动清理范围",
      );
    }

    const result = this.configService.set("storage.retention", next, {
      scope: "global",
    });
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: result.key,
      value: result.value,
      scope: result.scope,
    });
    return this.getPolicy();
  }

  // -------------------------------------------------------------------------
  // Automatic Prune / Compact / Scheduled Worktree History (C8, C9)
  // -------------------------------------------------------------------------

  runScheduledPrune(nowMs?: number): StoragePruneResult | undefined {
    const store = this.getStore();
    if (!store?.pruneStaleData) {
      return undefined;
    }
    const startedAt = this.nowFn();
    const policy = this.getRetentionPolicy();
    const pruned = store.pruneStaleData(nowMs ?? startedAt, policy);
    this.sessions.forgetPersistedBlobs();
    const counts = pruneResultToCounts(pruned);
    const total = sumCounts(counts);
    const run: StorageRun = {
      id: `auto_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      trigger: "automatic",
      state: "done",
      startedAt,
      finishedAt: this.nowFn(),
      total,
      processed: total,
      removed: total,
      skipped: 0,
      failed: 0,
      freedBytes: 0,
      estimatedBytes: 0,
      requiresPermanentConfirmation: false,
      categories: [],
      issues: [],
      counts,
    };
    this.upsertHistoryRun(run);
    void this.persistHistory();
    if (!this.disposed) {
      this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, run);
    }
    return pruned;
  }

  /** An automatic or manual rollback must land on a build that can read compressed events. */
  private canCompressEvents(): boolean {
    const { versions, pendingUpgrade } = readVersionsSnapshot(this.miraHome);
    return [
      ...versions.filter((v) => v.previous).map((v) => v.version),
      ...(pendingUpgrade ? [pendingUpgrade.fromVersion] : []),
    ].every((v) => compareReleaseVersions(v, COMPRESSED_EVENTS_SINCE) >= 0);
  }

  /**
   * Compresses stored events in small steps so Core stays responsive, then compacts the
   * database once while no session is running. Continues where it stopped after a restart.
   */
  compressEventsInBackground(): Promise<void> {
    this.compression ??= this.compressEvents()
      .catch((err: unknown) => {
        console.warn("[storage] event compression failed:", err);
      })
      .finally(() => {
        this.compression = null;
      });
    return this.compression;
  }

  private setCompressionStatus(status: StorageCompressionStatus): void {
    const previous = this.cachedOverview.compression;
    const percent = (value: number) => Math.floor(value * 100);
    if (
      previous?.state === status.state &&
      percent(previous.progress) === percent(status.progress)
    ) {
      return;
    }
    this.cachedOverview = { ...this.cachedOverview, compression: status };
    this.kernel.events.emit(STORAGE_OVERVIEW_UPDATED_TOPIC, this.cachedOverview);
  }

  private async compressEvents(): Promise<void> {
    const store = this.getStore();
    if (!store?.compressEvents || !this.canCompressEvents()) return;
    let progress = store.compressEvents(COMPRESS_ROWS_PER_STEP);
    const report = (state: StorageCompressionStatus["state"]) =>
      this.setCompressionStatus({
        state,
        progress: progress.progress,
        savedBytes: progress.savedBytes,
      });
    while (!progress.done) {
      report("running");
      await sleep(COMPRESS_STEP_PAUSE_MS, undefined, { ref: false });
      if (this.disposed) return;
      progress = store.compressEvents(COMPRESS_ROWS_PER_STEP);
    }
    if (progress.looseBytes >= COMPACT_MIN_LOOSE_BYTES) {
      const waitUntil = this.nowFn() + IDLE_WAIT_LIMIT_MS;
      while (this.sessions.hasRunningTurns() && this.nowFn() < waitUntil) {
        report("waiting");
        await sleep(IDLE_CHECK_INTERVAL_MS, undefined, { ref: false });
        if (this.disposed) return;
      }
      this.runDbCompact({ vacuum: true });
      if (this.cachedOverview.scannedAt !== null) this.getOverview({ refresh: true });
    }
    report("done");
  }

  runDbCompact(options?: {
    readonly vacuum?: boolean;
    readonly nowMs?: number;
  }): StorageCompactResult {
    const store = this.getStore();
    if (!store?.compactStorage) {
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
    const startedAt = this.nowFn();
    const policy = this.getRetentionPolicy();
    const result = store.compactStorage({
      vacuum: options?.vacuum ?? false,
      nowMs: options?.nowMs ?? startedAt,
      prune: true,
      policy,
    });
    this.sessions.forgetPersistedBlobs();
    const counts = pruneResultToCounts(result.pruned);
    const total = sumCounts(counts);
    const run: StorageRun = {
      id: `compact_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      trigger: "compact",
      state: "done",
      startedAt,
      finishedAt: this.nowFn(),
      total,
      processed: total,
      removed: total,
      skipped: 0,
      failed: 0,
      freedBytes: Math.max(0, result.reclaimedBytes),
      estimatedBytes: Math.max(0, result.reclaimedBytes),
      requiresPermanentConfirmation: false,
      categories: [],
      issues: [],
      counts,
    };
    this.upsertHistoryRun(run);
    void this.persistHistory();
    if (!this.disposed) {
      this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, run);
    }
    return result;
  }

  recordScheduledWorktreePrune(result: WorktreePruneResult): StorageRun {
    const now = this.nowFn();
    const run: StorageRun = {
      id: `auto_wt_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      trigger: "automatic",
      state: "done",
      startedAt: now,
      finishedAt: now,
      total: result.scanned,
      processed: result.scanned,
      removed: result.removed,
      skipped: result.retained,
      failed: 0,
      freedBytes: 0,
      estimatedBytes: 0,
      requiresPermanentConfirmation: false,
      categories: [],
      issues: [],
      counts: {
        worktreesScanned: result.scanned,
        worktreesRemoved: result.removed,
        worktreesRetained: result.retained,
      },
    };
    this.upsertHistoryRun(run);
    void this.persistHistory();
    if (!this.disposed) {
      this.kernel.events.emit(STORAGE_RUN_UPDATED_TOPIC, run);
    }
    return run;
  }

  dispose(): void {
    this.disposed = true;
    this.scanController?.abort();
    this.scanController = null;
    if (this.activeRunState?.expiryTimer) {
      clearTimeout(this.activeRunState.expiryTimer);
      this.activeRunState.expiryTimer = undefined;
    }
    if (this.activeRunState?.controller) {
      this.activeRunState.controller.abort();
    }
  }
}
