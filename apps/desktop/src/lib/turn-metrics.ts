import type { ModelInfo, ModelRef } from "@mira/runtime-api";
import type { ChatMessage, DesktopModelEntry } from "../store/session/types.ts";

export type TurnModelInfo = ModelInfo & {
  readonly pricing?: {
    readonly inputPerMTok?: number;
    readonly outputPerMTok?: number;
  };
};

function hasPositivePricing(m?: TurnModelInfo): boolean {
  if (!m) return false;
  if (
    m.cost &&
    ((m.cost.input ?? 0) > 0 ||
      (m.cost.output ?? 0) > 0 ||
      (m.cost.cacheRead ?? 0) > 0 ||
      (m.cost.cacheWrite ?? 0) > 0)
  ) {
    return true;
  }
  return Boolean(
    m.pricing &&
      ((m.pricing.inputPerMTok ?? 0) > 0 || (m.pricing.outputPerMTok ?? 0) > 0),
  );
}

export function parseModelRefString(
  raw?: string,
): ModelRef | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  return slash > 0
    ? { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) }
    : { id: trimmed };
}

/**
 * Resolves the best matching model entry for a turn, preferring a routed
 * `servedModel` when it matches a known model (especially with pricing),
 * and falling back to the session's active model.
 */
export function resolveTurnModelInfo(
  modelEntries: readonly DesktopModelEntry[],
  activeModelRef?: ModelRef | null,
  servedModel?: string,
): DesktopModelEntry | undefined {
  const activeMatch = activeModelRef
    ? modelEntries.find(
        (m) =>
          m.id === activeModelRef.id &&
          (!activeModelRef.provider || m.provider === activeModelRef.provider),
      )
    : undefined;

  if (servedModel) {
    const normalized = servedModel.trim().toLowerCase();
    const tail = normalized.includes("/")
      ? normalized.slice(normalized.lastIndexOf("/") + 1)
      : normalized;
    const exactServed = modelEntries.find((m) => {
      const id = m.id.toLowerCase();
      const ref = m.ref.toLowerCase();
      return id === normalized || ref === normalized || id.endsWith(`/${normalized}`);
    });
    if (exactServed && (hasPositivePricing(exactServed) || !hasPositivePricing(activeMatch))) {
      return exactServed;
    }
    const tailServed = modelEntries.find((m) => {
      const id = m.id.toLowerCase();
      const idTail = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
      return idTail === tail && hasPositivePricing(m);
    });
    if (tailServed) {
      return tailServed;
    }
  }

  return activeMatch;
}

export interface TurnCostSummary {
  readonly usd: number;
  readonly estimated: boolean;
}

export interface TurnMetricsSummary {
  readonly durationMs?: number;
  readonly ttftMs?: number;
  readonly thinkingDurationMs?: number;
  readonly toolDurationMs?: number;
  readonly generationDurationMs?: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly allTokensTotal: number;
  /** Accumulated upstream (input + cacheRead + cacheWrite) across all steps. */
  readonly upstreamTokens: number;
  /** Largest single-step upstream in the turn (absent for legacy turns). */
  readonly peakUpstreamTokens?: number;
  readonly cacheHitPercent?: number;
  readonly tokensPerSecond?: number;
  readonly cost?: TurnCostSummary;
  readonly steps: number;
  readonly toolCallCount: number;
  readonly changedFileCount: number;
  readonly contextTokens?: number;
  readonly contextWindow?: number;
  readonly contextPercent?: number;
  readonly hasAnyMetric: boolean;
}

/**
 * Merges overlapping `[start, end]` intervals and returns total covered duration in ms.
 * Prevents double-counting wall-clock time when multiple tool calls execute in parallel.
 */
export function mergeIntervalDurationMs(
  intervals: readonly (readonly [number, number])[],
): number {
  const valid = intervals
    .filter(
      ([s, e]) =>
        Number.isFinite(s) && Number.isFinite(e) && s > 0 && e > s,
    )
    .sort((a, b) => a[0] - b[0]);
  if (valid.length === 0) return 0;

  let total = 0;
  let curStart = valid[0]![0];
  let curEnd = valid[0]![1];
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i]!;
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

export function computeTurnMetricsSummary(
  message: ChatMessage,
  modelInfo?: TurnModelInfo,
): TurnMetricsSummary | null {
  const m = message.turnMetrics;
  if (!m) return null;

  const durationMs =
    typeof m.endedAt === "number" &&
    typeof m.startedAt === "number" &&
    m.endedAt >= m.startedAt &&
    m.startedAt > 0
      ? m.endedAt - m.startedAt
      : undefined;

  const ttftMs =
    typeof m.firstTokenAt === "number" &&
    typeof m.startedAt === "number" &&
    m.firstTokenAt >= m.startedAt &&
    m.startedAt > 0 &&
    (m.endedAt === undefined || m.firstTokenAt <= m.endedAt)
      ? m.firstTokenAt - m.startedAt
      : undefined;

  const toolIntervals: [number, number][] = [];
  for (const tc of message.toolCalls) {
    if (
      typeof tc.startedAt === "number" &&
      typeof tc.endedAt === "number" &&
      tc.endedAt > tc.startedAt
    ) {
      toolIntervals.push([tc.startedAt, tc.endedAt]);
    }
  }
  const toolDurationRaw = mergeIntervalDurationMs(toolIntervals);
  const toolDurationMs = toolDurationRaw > 0 ? toolDurationRaw : undefined;

  const thinkingIntervals: [number, number][] = [];
  for (const seg of message.segments ?? []) {
    if (
      seg.kind === "thinking" &&
      typeof seg.startedAt === "number" &&
      typeof seg.endedAt === "number" &&
      seg.endedAt > seg.startedAt
    ) {
      thinkingIntervals.push([seg.startedAt, seg.endedAt]);
    }
  }
  const thinkingDurationRaw = mergeIntervalDurationMs(thinkingIntervals);
  const thinkingDurationMs =
    thinkingDurationRaw > 0 ? thinkingDurationRaw : undefined;
  const generationDurationRaw =
    durationMs !== undefined
      ? Math.max(
          0,
          durationMs -
            (ttftMs ?? 0) -
            (toolDurationMs ?? 0) -
            (thinkingDurationMs ?? 0),
        )
      : undefined;
  const generationDurationMs =
    generationDurationRaw !== undefined &&
    (ttftMs !== undefined ||
      toolDurationMs !== undefined ||
      thinkingDurationMs !== undefined) &&
    generationDurationRaw > 0
      ? generationDurationRaw
      : undefined;

  const inputTokens = Math.max(0, m.inputTokens);
  const outputTokens = Math.max(0, m.outputTokens);
  const cacheReadTokens = Math.max(0, m.cacheReadTokens);
  const cacheWriteTokens = Math.max(0, m.cacheWriteTokens);
  const reasoningTokens = Math.max(0, m.reasoningTokens);
  const totalTokens = inputTokens + outputTokens;
  const allTokensTotal =
    inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const upstreamTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  const peakUpstreamTokens =
    typeof m.peakUpstreamTokens === "number" && m.peakUpstreamTokens > 0
      ? m.peakUpstreamTokens
      : undefined;

  const cacheDenom = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitPercent =
    cacheReadTokens > 0 && cacheDenom > 0
      ? Math.round((cacheReadTokens / cacheDenom) * 100)
      : undefined;

  let tokensPerSecond: number | undefined;
  if (outputTokens > 0 && durationMs !== undefined && durationMs >= 100) {
    const decodeMs = Math.max(
      0,
      durationMs - (ttftMs ?? 0) - (toolDurationMs ?? 0),
    );
    const netGenMs = Math.max(0, durationMs - (toolDurationMs ?? 0));
    const denomMs =
      decodeMs >= 100 ? decodeMs : netGenMs >= 100 ? netGenMs : durationMs;
    const rate = outputTokens / (denomMs / 1000);
    if (Number.isFinite(rate) && rate > 0) {
      tokensPerSecond = rate;
    }
  }

  let cost: TurnCostSummary | undefined;
  if (typeof m.cost === "number" && Number.isFinite(m.cost) && m.cost > 0) {
    cost = { usd: m.cost, estimated: false };
  } else if (modelInfo) {
    const inputRate =
      modelInfo.cost?.input && modelInfo.cost.input > 0
        ? modelInfo.cost.input
        : (modelInfo.pricing?.inputPerMTok ?? 0);
    const outputRate =
      modelInfo.cost?.output && modelInfo.cost.output > 0
        ? modelInfo.cost.output
        : (modelInfo.pricing?.outputPerMTok ?? 0);
    const cacheReadRate =
      modelInfo.cost?.cacheRead && modelInfo.cost.cacheRead > 0
        ? modelInfo.cost.cacheRead
        : 0;
    const cacheWriteRate =
      modelInfo.cost?.cacheWrite && modelInfo.cost.cacheWrite > 0
        ? modelInfo.cost.cacheWrite
        : 0;
    if (
      inputRate > 0 ||
      outputRate > 0 ||
      cacheReadRate > 0 ||
      cacheWriteRate > 0
    ) {
      const est =
        (inputTokens * inputRate +
          outputTokens * outputRate +
          cacheReadTokens * cacheReadRate +
          cacheWriteTokens * cacheWriteRate) /
        1_000_000;
      if (Number.isFinite(est) && est > 0) {
        cost = { usd: est, estimated: true };
      }
    }
  }

  const contextTokens =
    typeof m.contextTokens === "number" && m.contextTokens > 0
      ? m.contextTokens
      : undefined;
  const contextWindow =
    typeof modelInfo?.contextWindow === "number" && modelInfo.contextWindow > 0
      ? modelInfo.contextWindow
      : undefined;
  const contextPercent =
    contextTokens !== undefined && contextWindow !== undefined
      ? Math.min(100, Math.round((contextTokens / contextWindow) * 100))
      : undefined;

  const hasAnyMetric =
    durationMs !== undefined ||
    totalTokens > 0 ||
    cacheReadTokens > 0 ||
    cost !== undefined;

  return {
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
    ...(toolDurationMs !== undefined ? { toolDurationMs } : {}),
    ...(generationDurationMs !== undefined ? { generationDurationMs } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    allTokensTotal,
    upstreamTokens,
    ...(peakUpstreamTokens !== undefined ? { peakUpstreamTokens } : {}),
    ...(cacheHitPercent !== undefined ? { cacheHitPercent } : {}),
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
    ...(cost !== undefined ? { cost } : {}),
    steps: m.steps,
    toolCallCount: message.toolCalls.length,
    changedFileCount: message.changedFiles.length,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(contextPercent !== undefined ? { contextPercent } : {}),
    hasAnyMetric,
  };
}

export function formatTurnDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(1)}s`;
  }
  let mins = Math.floor(totalSec / 60);
  let secs = Math.round(totalSec - mins * 60);
  if (secs === 60) {
    mins += 1;
    secs = 0;
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatTokensPerSecond(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return "";
  if (tps >= 100) return `${Math.round(tps)} tok/s`;
  return `${tps.toFixed(1)} tok/s`;
}

export function formatTurnCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}
