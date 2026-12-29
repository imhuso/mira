import { setTimeout as sleep } from "node:timers/promises";
import type { Kernel } from "@mira/kernel";
import type { Store, UsageOverview as StoreUsageOverview } from "@mira/store-api";
import {
  DEFAULT_USAGE_LIMIT,
  DEFAULT_USAGE_RANGE,
  MAX_USAGE_LIMIT,
  type UsageDayBucket,
  type UsageOverview,
  type UsageRange,
  type UsageTotals,
} from "@mira/ui-api";

type AssertTrue<T extends true> = T;
type AssertMutuallyAssignable<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;

/**
 * Compile-time parity guard ensuring zero-dependency `@mira/ui-api` usage types
 * stay identical to `@mira/store-api`.
 */
export type UsageApiParityCheck = AssertTrue<
  AssertMutuallyAssignable<StoreUsageOverview, UsageOverview>
>;

export const USAGE_SERVICE_NAME = "usage";
export const DEFAULT_USAGE_BACKFILL_BATCH_SIZE = 1000;
const USAGE_BACKFILL_STEP_PAUSE_MS = 10;

const ZERO_TOTALS: UsageTotals = {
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

function formatLocalDay(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function shiftLocalDay(day: string, deltaDays: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y!, (m ?? 1) - 1, (d ?? 1) + deltaDays, 12, 0, 0, 0);
  return formatLocalDay(date.getTime());
}

function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  } catch {
    return "local";
  }
}

function buildEmptyOverview(range: UsageRange, limit: number, nowMs: number): UsageOverview {
  const toDay = formatLocalDay(nowMs);
  const spanBack = range === "today" ? 0 : range === "7d" ? 6 : 29;
  const fromDay = shiftLocalDay(toDay, -spanBack);
  const days: UsageDayBucket[] = [];
  let cursor = fromDay;
  while (cursor <= toDay && days.length < 366) {
    days.push({ day: cursor, ...ZERO_TOTALS });
    cursor = shiftLocalDay(cursor, 1);
  }
  return {
    range,
    fromDay,
    toDay,
    timezone: localTimezone(),
    completeSinceDay: toDay,
    backfill: {
      done: true,
      cursorSeq: 0,
      highWatermarkSeq: 0,
      progress: 1,
      processedEvents: 0,
    },
    totals: ZERO_TOTALS,
    days,
    projects: [],
    models: [],
    sessions: [],
    limit,
    totalProjectCount: 0,
    totalModelCount: 0,
    totalSessionCount: 0,
  };
}

export interface UsageServiceOptions {
  readonly kernel: Kernel;
  readonly backfillBatchSize?: number;
  readonly backfillPauseMs?: number;
  readonly now?: () => number;
}

export class UsageService {
  private readonly kernel: Kernel;
  private readonly backfillBatchSize: number;
  private readonly backfillPauseMs: number;
  private readonly now: () => number;
  private backfillPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: UsageServiceOptions) {
    this.kernel = options.kernel;
    this.backfillBatchSize =
      options.backfillBatchSize !== undefined && options.backfillBatchSize > 0
        ? Math.floor(options.backfillBatchSize)
        : DEFAULT_USAGE_BACKFILL_BATCH_SIZE;
    this.backfillPauseMs =
      options.backfillPauseMs !== undefined && options.backfillPauseMs >= 0
        ? options.backfillPauseMs
        : USAGE_BACKFILL_STEP_PAUSE_MS;
    this.now = options.now ?? Date.now;
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  getOverview(options?: {
    readonly range?: UsageRange;
    readonly limit?: number;
  }): UsageOverview {
    const range: UsageRange = options?.range ?? DEFAULT_USAGE_RANGE;
    const limit =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(MAX_USAGE_LIMIT, Math.floor(options.limit)))
        : DEFAULT_USAGE_LIMIT;
    const nowMs = this.now();
    const store = this.getStore();
    if (!store?.usage) {
      return buildEmptyOverview(range, limit, nowMs);
    }
    return store.usage.getOverview({ range, limit, nowMs });
  }

  startBackfillInBackground(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const store = this.getStore();
    if (!store?.usage) return Promise.resolve();
    if (store.usage.getBackfillStatus().done) return Promise.resolve();
    this.backfillPromise ??= this.runBackfillLoop()
      .catch((err: unknown) => {
        console.warn("[usage] background history backfill failed (will retry next start):", err);
      })
      .finally(() => {
        this.backfillPromise = null;
      });
    return this.backfillPromise;
  }

  private async runBackfillLoop(): Promise<void> {
    const usageStore = this.getStore()?.usage;
    if (!usageStore) return;
    while (!this.disposed) {
      const step = usageStore.backfillStep(this.backfillBatchSize);
      if (step.done || this.disposed) {
        return;
      }
      if (this.backfillPauseMs > 0) {
        await sleep(this.backfillPauseMs, undefined, { ref: false });
      } else {
        await Promise.resolve();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
  }
}
