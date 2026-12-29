export const USAGE_RANGES = ["today", "7d", "30d"] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];

export const DEFAULT_USAGE_RANGE: UsageRange = "7d";
export const DEFAULT_USAGE_LIMIT = 10;
export const MAX_USAGE_LIMIT = 50;

export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly knownCostUsd: number;
  readonly unpricedTokens: number;
  readonly unpricedEvents: number;
  readonly eventsCount: number;
  readonly backgroundEvents: number;
}

export interface UsageDayBucket extends UsageTotals {
  readonly day: string;
}

export interface UsageProjectRow extends UsageTotals {
  readonly projectCwd: string;
  readonly sessionCount: number;
}

export interface UsageModelRow extends UsageTotals {
  readonly modelSource: string;
  readonly model: string;
  readonly sessionCount: number;
}

export interface UsageSessionRow extends UsageTotals {
  readonly sessionId: string;
  readonly title?: string;
  readonly projectCwd: string;
  readonly deleted: boolean;
  readonly lastEventAt?: number;
}

export interface UsageBackfillStatus {
  readonly done: boolean;
  readonly cursorSeq: number;
  readonly highWatermarkSeq: number;
  readonly progress: number;
  readonly processedEvents: number;
}

export interface UsageOverview {
  readonly range: UsageRange;
  readonly fromDay: string;
  readonly toDay: string;
  readonly timezone: string;
  readonly completeSinceDay: string;
  readonly earliestDataDay?: string;
  readonly backfill: UsageBackfillStatus;
  readonly totals: UsageTotals;
  readonly days: readonly UsageDayBucket[];
  readonly projects: readonly UsageProjectRow[];
  readonly models: readonly UsageModelRow[];
  readonly sessions: readonly UsageSessionRow[];
  readonly limit: number;
  readonly totalProjectCount: number;
  readonly totalModelCount: number;
  readonly totalSessionCount: number;
}

export function isUsageRange(value: unknown): value is UsageRange {
  return (
    typeof value === "string" &&
    (USAGE_RANGES as readonly string[]).includes(value)
  );
}

/** Formats a known USD cost amount consistently across Core, CLI, and desktop UI. */
export function formatUsageUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  if (amount < 1) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(2)}`;
}
