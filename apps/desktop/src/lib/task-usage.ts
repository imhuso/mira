/**
 * View model for Core's `session.taskUsage` result: one task's consumption
 * folded across the lead session and every descendant subagent session.
 */
export interface TaskUsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface TaskUsageEntry {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly title?: string;
  readonly agentName?: string;
  readonly role?: string;
  readonly totals: TaskUsageTotals;
}

export interface TaskUsage {
  readonly sessionId: string;
  readonly root: TaskUsageTotals;
  readonly descendants: TaskUsageTotals;
  readonly total: TaskUsageTotals;
  readonly descendantSessionCount: number;
  /** Per-session split, lead first; empty when Core predates the breakdown. */
  readonly sessions: readonly TaskUsageEntry[];
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseEntry(raw: unknown): TaskUsageEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const sessionId = optionalText(rec.sessionId);
  const totals = parseTotals(rec.totals);
  if (!sessionId || !totals) return null;
  const parentSessionId = optionalText(rec.parentSessionId);
  const title = optionalText(rec.title);
  const agentName = optionalText(rec.agentName);
  const role = optionalText(rec.role);
  return {
    sessionId,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(title ? { title } : {}),
    ...(agentName ? { agentName } : {}),
    ...(role ? { role } : {}),
    totals,
  };
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseTotals(raw: unknown): TaskUsageTotals | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  return {
    inputTokens: toNumber(rec.inputTokens),
    outputTokens: toNumber(rec.outputTokens),
    cacheReadTokens: toNumber(rec.cacheReadTokens),
    cacheWriteTokens: toNumber(rec.cacheWriteTokens),
    reasoningTokens: toNumber(rec.reasoningTokens),
    totalTokens: toNumber(rec.totalTokens),
    costUsd: toNumber(rec.costUsd),
  };
}

/** Strict-ish parser: returns null instead of trusting a malformed payload. */
export function parseTaskUsage(raw: unknown): TaskUsage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.sessionId !== "string" || rec.sessionId.length === 0) {
    return null;
  }
  const root = parseTotals(rec.root);
  const descendants = parseTotals(rec.descendants);
  const total = parseTotals(rec.total);
  if (!root || !descendants || !total) return null;
  return {
    sessionId: rec.sessionId,
    root,
    descendants,
    total,
    descendantSessionCount: toNumber(rec.descendantSessionCount),
    sessions: Array.isArray(rec.sessions)
      ? rec.sessions.flatMap((item) => parseEntry(item) ?? [])
      : [],
  };
}
