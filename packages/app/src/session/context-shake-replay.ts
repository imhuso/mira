import type { PromptCacheRetention } from "@mira/runtime-api";
import {
  decideSmartShake,
  LONG_CACHE_TTL_MS,
  SHORT_CACHE_TTL_MS,
  SMART_SHAKE_COOLDOWN_TURNS,
  type PromptCacheStateKind,
  type PromptCacheStateReason,
  type SmartShakeDecisionReason,
} from "./smart-shake.ts";

export interface ReplayUsageSample {
  readonly timestamp: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly contextTokens: number;
  readonly costUsd?: number;
}

export interface ReplayModelPrices {
  readonly inputPerMTok?: number;
  readonly outputPerMTok?: number;
  readonly cacheReadPerMTok?: number;
  readonly cacheWritePerMTok?: number;
}

export interface ReplaySessionInput {
  readonly sessionId: string;
  readonly provider?: string;
  readonly model?: string;
  readonly retention?: PromptCacheRetention;
  readonly prices?: ReplayModelPrices;
  readonly samples: readonly ReplayUsageSample[];
}

export interface ContextShakeReplayOptions {
  /** Assumed fraction of active context removed on each shake (1-90, default 25). */
  readonly cutPercent?: number;
}

export interface ContextShakeReplayTotals {
  readonly totalCostUsd: number;
  readonly requestCount: number;
  readonly requests: number;
}

export interface ContextShakeReplaySummary {
  readonly sessions: number;
  readonly cutPercent: number;
  readonly shakeCount: number;
  readonly unpricedRequests: number;
  readonly assumptions: readonly string[];
  readonly baseline: ContextShakeReplayTotals;
  readonly policy: ContextShakeReplayTotals;
  readonly savedUsd: number;
  readonly savedPercent: number;
  readonly byReason: Readonly<Partial<Record<SmartShakeDecisionReason, number>>>;
}

export const DEFAULT_REPLAY_CUT_PERCENT = 25;
export const MIN_REPLAY_CUT_PERCENT = 1;
export const MAX_REPLAY_CUT_PERCENT = 90;

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function roundPct(value: number): number {
  return Math.round(value * 100) / 100;
}

function positiveFinite(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function computeBaselineRequestCost(
  sample: ReplayUsageSample,
  prices: ReplayModelPrices | undefined,
): { readonly costUsd: number; readonly unpriced: boolean } {
  const inputRate = positiveFinite(prices?.inputPerMTok);
  const outputRate = positiveFinite(prices?.outputPerMTok);
  const cacheReadRate = positiveFinite(prices?.cacheReadPerMTok);
  const cacheWriteRate = positiveFinite(prices?.cacheWritePerMTok);
  const hasAnyPrice =
    inputRate > 0 || outputRate > 0 || cacheReadRate > 0 || cacheWriteRate > 0;

  if (hasAnyPrice) {
    const computed =
      (Math.max(0, sample.inputTokens) * inputRate +
        Math.max(0, sample.outputTokens) * outputRate +
        Math.max(0, sample.cacheReadTokens) * cacheReadRate +
        Math.max(0, sample.cacheWriteTokens) * cacheWriteRate) /
      1_000_000;
    if (computed > 0) {
      return { costUsd: computed, unpriced: false };
    }
    if (
      typeof sample.costUsd === "number" &&
      Number.isFinite(sample.costUsd) &&
      sample.costUsd >= 0
    ) {
      return { costUsd: sample.costUsd, unpriced: false };
    }
    return { costUsd: 0, unpriced: false };
  }

  if (
    typeof sample.costUsd === "number" &&
    Number.isFinite(sample.costUsd) &&
    sample.costUsd >= 0
  ) {
    return { costUsd: sample.costUsd, unpriced: true };
  }
  return { costUsd: 0, unpriced: true };
}

/**
 * Pure offline replay over recorded session usage events, comparing observed baseline
 * cost/requests against the cache-aware smart-shake policy under the assumption that
 * subsequent model steps remain unchanged.
 */
export function simulateContextShakeReplay(
  sessions: readonly ReplaySessionInput[],
  options?: ContextShakeReplayOptions,
): ContextShakeReplaySummary {
  const rawCut = options?.cutPercent ?? DEFAULT_REPLAY_CUT_PERCENT;
  const cutPercent = Math.min(
    MAX_REPLAY_CUT_PERCENT,
    Math.max(MIN_REPLAY_CUT_PERCENT, Math.round(rawCut)),
  );
  const cutRatio = cutPercent / 100;

  let baselineCost = 0;
  let policyCost = 0;
  let requestCount = 0;
  let shakeCount = 0;
  let unpricedRequests = 0;
  const byReason: Partial<Record<SmartShakeDecisionReason, number>> = {};

  for (const session of sessions) {
    const ttlMs =
      session.retention === "long" ? LONG_CACHE_TTL_MS : SHORT_CACHE_TTL_MS;
    const cacheReadRate = positiveFinite(session.prices?.cacheReadPerMTok);
    const cacheWriteRate = positiveFinite(session.prices?.cacheWritePerMTok);

    let lastTimestamp: number | undefined;
    let prevRawContext = 0;
    let activeReductionTokens = 0;
    let lastShakeTurnIdx = -Infinity;
    let turnIdx = 0;
    let currentTurnRequests = 0;
    const historyTurnRequests: number[] = [];

    const ordered = [...session.samples].sort((a, b) => a.timestamp - b.timestamp);

    for (const sample of ordered) {
      requestCount += 1;
      const base = computeBaselineRequestCost(sample, session.prices);
      baselineCost += base.costUsd;
      if (base.unpriced) {
        unpricedRequests += 1;
      }

      // Reset carried reduction if a real compaction/rewind shrank context markedly.
      if (prevRawContext > 0 && sample.contextTokens < prevRawContext * 0.6) {
        activeReductionTokens = 0;
      }

      const elapsedMs =
        lastTimestamp !== undefined
          ? Math.max(0, sample.timestamp - lastTimestamp)
          : undefined;
      const isNewTurnBoundary =
        elapsedMs !== undefined && elapsedMs >= 20_000;
      if (isNewTurnBoundary && currentTurnRequests > 0) {
        historyTurnRequests.push(currentTurnRequests);
        if (historyTurnRequests.length > 10) {
          historyTurnRequests.shift();
        }
        currentTurnRequests = 0;
        turnIdx += 1;
      }
      currentTurnRequests += 1;

      let cacheState: PromptCacheStateKind;
      let cacheReason: PromptCacheStateReason;
      if (
        lastTimestamp === undefined ||
        sample.cacheReadTokens + sample.cacheWriteTokens <= 0
      ) {
        cacheState = "invalid";
        cacheReason = "no_cache";
      } else if (elapsedMs !== undefined && elapsedMs >= ttlMs) {
        cacheState = "expired";
        cacheReason = "expired";
      } else {
        cacheState = "valid";
        cacheReason = "valid";
      }

      const effectiveContextBefore = Math.max(
        0,
        sample.contextTokens - activeReductionTokens,
      );
      const freedEstimate = Math.round(effectiveContextBefore * cutRatio);
      const cooldownRemainingTurns =
        Number.isFinite(lastShakeTurnIdx)
          ? Math.max(0, SMART_SHAKE_COOLDOWN_TURNS - (turnIdx - lastShakeTurnIdx))
          : 0;

      const decision = decideSmartShake({
        mode: "enabled",
        contextTokens: effectiveContextBefore,
        freedTokensEstimate: freedEstimate,
        cacheState,
        cacheReason,
        prices:
          cacheReadRate > 0 || cacheWriteRate > 0
            ? {
                ...(cacheReadRate > 0 ? { cacheReadPerMTok: cacheReadRate } : {}),
                ...(cacheWriteRate > 0 ? { cacheWritePerMTok: cacheWriteRate } : {}),
              }
            : undefined,
        historyRequestCounts: historyTurnRequests,
        cooldownRemainingTurns,
      });

      if (decision.reason) {
        byReason[decision.reason] = (byReason[decision.reason] ?? 0) + 1;
      }

      let reqPolicyCost = base.costUsd;

      if (decision.wouldShake) {
        shakeCount += 1;
        lastShakeTurnIdx = turnIdx;
        const nextReduction = activeReductionTokens + freedEstimate;
        if (cacheState === "valid") {
          // Breaking an active cache forces a rewrite of the post-shake remaining prefix.
          if (cacheReadRate > 0 && cacheWriteRate > cacheReadRate) {
            const remainingAfterShake = Math.max(
              0,
              effectiveContextBefore - freedEstimate,
            );
            const rewritePenalty =
              (remainingAfterShake * (cacheWriteRate - cacheReadRate)) /
              1_000_000;
            const immediateReadSaving =
              (Math.min(sample.cacheReadTokens, nextReduction) * cacheReadRate) /
              1_000_000;
            reqPolicyCost = Math.max(
              0,
              base.costUsd + rewritePenalty - immediateReadSaving,
            );
          }
        } else {
          // Cache was already expired/invalid: reduce write (or read) tokens by total reduction.
          const writeSaved =
            cacheWriteRate > 0
              ? (Math.min(sample.cacheWriteTokens, nextReduction) *
                  cacheWriteRate) /
                1_000_000
              : 0;
          const readSaved =
            cacheReadRate > 0
              ? (Math.min(sample.cacheReadTokens, nextReduction) *
                  cacheReadRate) /
                1_000_000
              : 0;
          reqPolicyCost = Math.max(0, base.costUsd - writeSaved - readSaved);
        }
        activeReductionTokens = nextReduction;
      } else if (activeReductionTokens > 0) {
        const readSaved =
          cacheReadRate > 0
            ? (Math.min(sample.cacheReadTokens, activeReductionTokens) *
                cacheReadRate) /
              1_000_000
            : 0;
        const writeSaved =
          cacheWriteRate > 0
            ? (Math.min(sample.cacheWriteTokens, activeReductionTokens) *
                cacheWriteRate) /
              1_000_000
            : 0;
        reqPolicyCost = Math.max(0, base.costUsd - readSaved - writeSaved);
      }

      policyCost += reqPolicyCost;
      lastTimestamp = sample.timestamp;
      prevRawContext = sample.contextTokens;
    }
  }

  const baselineTotal = roundUsd(baselineCost);
  const policyTotal = roundUsd(policyCost);
  const savedUsd = roundUsd(baselineTotal - policyTotal);
  const savedPercent =
    baselineTotal > 0 ? roundPct((savedUsd / baselineTotal) * 100) : 0;

  return {
    sessions: sessions.length,
    cutPercent,
    shakeCount,
    unpricedRequests,
    assumptions: [
      "Assumes the model executes the exact same sequence and count of subsequent requests after context shaking (optimistic upper bound; real runs may add extra read-back steps).",
      `Assumes each triggered shake frees ${cutPercent}% of effective context tokens and respects the ${SMART_SHAKE_COOLDOWN_TURNS}-turn cooldown.`,
    ],
    baseline: {
      totalCostUsd: baselineTotal,
      requestCount,
      requests: requestCount,
    },
    policy: {
      totalCostUsd: policyTotal,
      requestCount,
      requests: requestCount,
    },
    savedUsd,
    savedPercent,
    byReason,
  };
}
