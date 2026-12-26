import type {
  ExpectedPrefixResetReason,
  PromptCacheOutboundFingerprint,
} from "@mira/runtime-api";
import type { SmartShakeMode } from "../mira-config.ts";

export const SMART_SHAKE_DECISIONS_KV_PREFIX = "smart_shake_decisions:";
export const MAX_SMART_SHAKE_DECISION_RECORDS = 200;

export const MIN_CONTEXT_TOKENS = 100_000;
export const MIN_FREED_TOKENS = 20_000;
export const MIN_FREED_RATIO = 0.15;
export const SAFETY_MARGIN = 1.25;
export const SMART_SHAKE_COOLDOWN_TURNS = 3;
export const SHORT_CACHE_TTL_MS = 5 * 60_000;
export const LONG_CACHE_TTL_MS = 60 * 60_000;

export type PromptCacheStateKind = "valid" | "expired" | "invalid";

export type PromptCacheStateReason =
  | "valid"
  | "no_cache"
  | "model_changed"
  | "prefix_reset"
  | "privacy_changed"
  | "expired";

export type SmartShakeDecisionOutcome = "shaken" | "would_shake" | "skipped";

export type SmartShakeDecisionReason =
  | "below_threshold"
  | "nothing_to_shake"
  | "freed_too_small"
  | "cooldown"
  | "price_missing"
  | "not_profitable"
  | "cache_invalid"
  | "cache_expired"
  | "cache_valid_profitable";

export interface SmartShakePrices {
  readonly cacheReadPerMTok?: number;
  readonly cacheWritePerMTok?: number;
}

export interface ClassifyPromptCacheStateInput {
  readonly fingerprint?: PromptCacheOutboundFingerprint;
  readonly provider?: string;
  readonly model?: string;
  readonly pendingPrefixReset?: ExpectedPrefixResetReason;
  readonly currentPrivacyPolicyHash?: string;
  readonly now: number;
}

export interface PromptCacheStateClassification {
  readonly state: PromptCacheStateKind;
  readonly reason: PromptCacheStateReason;
  readonly elapsedMs?: number;
  readonly ttlMs?: number;
}

export interface DecideSmartShakeInput {
  readonly mode: SmartShakeMode;
  readonly contextTokens: number;
  readonly freedTokensEstimate: number;
  readonly cacheState: PromptCacheStateKind;
  readonly cacheReason: PromptCacheStateReason;
  readonly prices?: SmartShakePrices;
  readonly historyRequestCounts?: readonly number[];
  readonly cooldownRemainingTurns: number;
}

export interface SmartShakeDecisionResult {
  readonly action: "none" | "skip" | "record" | "shake";
  readonly shouldRecord: boolean;
  readonly wouldShake: boolean;
  readonly reason?: SmartShakeDecisionReason;
  readonly expectedRemainingRequests: number;
  readonly prices?: SmartShakePrices;
  readonly estimatedCostUsd?: number;
  readonly estimatedBenefitUsd?: number;
  readonly netUsd?: number;
}

/**
 * Persisted value-free decision telemetry for cache-aware smart context shaking.
 * Never contains prompt text, tool arguments/outputs, file contents, or secrets.
 */
export interface SmartShakeDecisionRecord {
  readonly timestamp: number;
  readonly mode: SmartShakeMode;
  readonly decision: SmartShakeDecisionOutcome;
  readonly wouldShake: boolean;
  readonly executed: boolean;
  readonly reason: SmartShakeDecisionReason;
  readonly cacheState: PromptCacheStateKind;
  readonly cacheReason: PromptCacheStateReason;
  readonly provider?: string;
  readonly model?: string;
  readonly servedModel?: string;
  readonly contextTokens: number;
  readonly freedTokensEstimate: number;
  readonly freedTokensActual?: number;
  readonly expectedRemainingRequests?: number;
  readonly cacheReadPerMTok?: number;
  readonly cacheWritePerMTok?: number;
  readonly estimatedCostUsd?: number;
  readonly estimatedBenefitUsd?: number;
  readonly netUsd?: number;
  readonly cooldownRemainingTurns?: number;
}

const VALID_MODES: ReadonlySet<string> = new Set<SmartShakeMode>([
  "off",
  "record",
  "enabled",
]);

const VALID_DECISIONS: ReadonlySet<string> = new Set<SmartShakeDecisionOutcome>([
  "shaken",
  "would_shake",
  "skipped",
]);

const VALID_REASONS: ReadonlySet<string> = new Set<SmartShakeDecisionReason>([
  "below_threshold",
  "nothing_to_shake",
  "freed_too_small",
  "cooldown",
  "price_missing",
  "not_profitable",
  "cache_invalid",
  "cache_expired",
  "cache_valid_profitable",
]);

const VALID_CACHE_STATES: ReadonlySet<string> = new Set<PromptCacheStateKind>([
  "valid",
  "expired",
  "invalid",
]);

const VALID_CACHE_REASONS: ReadonlySet<string> = new Set<PromptCacheStateReason>([
  "valid",
  "no_cache",
  "model_changed",
  "prefix_reset",
  "privacy_changed",
  "expired",
]);

const SAFE_ID_RE = /^[\w.:/@+-]{1,128}$/;

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function safeNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function safeOptionalUsd(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? roundUsd(value)
    : undefined;
}

function safeOptionalPositiveRate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Number(value.toPrecision(12))
    : undefined;
}

function safeOptionalId(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ID_RE.test(value) ? value : undefined;
}

/**
 * Classifies whether the session's prompt cache is currently valid, expired, or already
 * invalidated before sending the next request.
 */
export function classifyPromptCacheState(
  input: ClassifyPromptCacheStateInput,
): PromptCacheStateClassification {
  const fp = input.fingerprint;
  if (!fp || (fp.cacheReadTokens ?? 0) + (fp.cacheWriteTokens ?? 0) <= 0) {
    return { state: "invalid", reason: "no_cache" };
  }

  const provider = input.provider?.trim();
  const model = input.model?.trim();
  if (
    (provider && fp.provider && provider !== fp.provider) ||
    (model && fp.model && model !== fp.model)
  ) {
    return { state: "invalid", reason: "model_changed" };
  }

  if (input.pendingPrefixReset) {
    return { state: "invalid", reason: "prefix_reset" };
  }

  if (
    input.currentPrivacyPolicyHash !== undefined &&
    fp.privacyPolicyHash !== undefined &&
    input.currentPrivacyPolicyHash !== fp.privacyPolicyHash
  ) {
    return { state: "invalid", reason: "privacy_changed" };
  }

  const ttlMs =
    fp.retention === "long" ? LONG_CACHE_TTL_MS : SHORT_CACHE_TTL_MS;
  const elapsedMs = Math.max(0, input.now - fp.lastCacheTouchAt);
  if (elapsedMs >= ttlMs) {
    return { state: "expired", reason: "expired", elapsedMs, ttlMs };
  }

  return { state: "valid", reason: "valid", elapsedMs, ttlMs };
}

/**
 * Conservatively estimates how many model requests remain in the upcoming turn
 * from recent completed turns (at most last 5 positive counts, ascending lower-median).
 */
export function estimateRemainingRequests(
  historyCounts: readonly number[] | undefined,
): number {
  if (!historyCounts || historyCounts.length === 0) {
    return 1;
  }
  const positive = historyCounts
    .filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
    .slice(-5);
  if (positive.length === 0) {
    return 1;
  }
  const sorted = [...positive].sort((a, b) => a - b);
  const idx = Math.floor((sorted.length - 1) / 2);
  return Math.max(1, Math.floor(sorted[idx]!));
}

/**
 * Pure policy decision for cache-aware, cost-justified context shaking.
 */
export function decideSmartShake(
  input: DecideSmartShakeInput,
): SmartShakeDecisionResult {
  const expectedRemainingRequests = estimateRemainingRequests(
    input.historyRequestCounts,
  );
  if (input.mode === "off") {
    return {
      action: "none",
      shouldRecord: false,
      wouldShake: false,
      expectedRemainingRequests,
    };
  }

  const contextTokens = Math.max(
    0,
    Number.isFinite(input.contextTokens) ? input.contextTokens : 0,
  );
  const freedTokens = Math.max(
    0,
    Number.isFinite(input.freedTokensEstimate) ? input.freedTokensEstimate : 0,
  );
  const cooldown = Math.max(
    0,
    Number.isFinite(input.cooldownRemainingTurns)
      ? Math.floor(input.cooldownRemainingTurns)
      : 0,
  );
  const cacheRead = input.prices?.cacheReadPerMTok;
  const cacheWrite = input.prices?.cacheWritePerMTok;
  const hasCacheRead =
    typeof cacheRead === "number" && Number.isFinite(cacheRead) && cacheRead > 0;
  const hasValidBreakEvenPrices =
    hasCacheRead &&
    typeof cacheWrite === "number" &&
    Number.isFinite(cacheWrite) &&
    cacheWrite > cacheRead;
  const sanitizedPrices: SmartShakePrices | undefined =
    hasCacheRead || (typeof cacheWrite === "number" && Number.isFinite(cacheWrite))
      ? {
          ...(hasCacheRead ? { cacheReadPerMTok: cacheRead } : {}),
          ...(typeof cacheWrite === "number" && Number.isFinite(cacheWrite) && cacheWrite >= 0
            ? { cacheWritePerMTok: cacheWrite }
            : {}),
        }
      : undefined;

  if (contextTokens <= MIN_CONTEXT_TOKENS) {
    return {
      action: "skip",
      shouldRecord: true,
      wouldShake: false,
      reason: "below_threshold",
      expectedRemainingRequests,
      ...(sanitizedPrices ? { prices: sanitizedPrices } : {}),
    };
  }

  if (freedTokens <= 0) {
    return {
      action: "skip",
      shouldRecord: true,
      wouldShake: false,
      reason: "nothing_to_shake",
      expectedRemainingRequests,
      ...(sanitizedPrices ? { prices: sanitizedPrices } : {}),
    };
  }

  const minRequiredFreed = Math.max(
    MIN_FREED_TOKENS,
    contextTokens * MIN_FREED_RATIO,
  );
  if (freedTokens < minRequiredFreed) {
    return {
      action: "skip",
      shouldRecord: true,
      wouldShake: false,
      reason: "freed_too_small",
      expectedRemainingRequests,
      ...(sanitizedPrices ? { prices: sanitizedPrices } : {}),
    };
  }

  if (cooldown > 0) {
    return {
      action: "skip",
      shouldRecord: true,
      wouldShake: false,
      reason: "cooldown",
      expectedRemainingRequests,
      ...(sanitizedPrices ? { prices: sanitizedPrices } : {}),
    };
  }

  if (input.cacheState === "expired" || input.cacheState === "invalid") {
    const reason: SmartShakeDecisionReason =
      input.cacheState === "expired" ? "cache_expired" : "cache_invalid";
    const estimatedBenefitUsd = hasCacheRead
      ? roundUsd((expectedRemainingRequests * freedTokens * cacheRead) / 1_000_000)
      : undefined;
    return {
      action: input.mode === "enabled" ? "shake" : "record",
      shouldRecord: true,
      wouldShake: true,
      reason,
      expectedRemainingRequests,
      ...(sanitizedPrices ? { prices: sanitizedPrices } : {}),
      estimatedCostUsd: 0,
      ...(estimatedBenefitUsd !== undefined
        ? { estimatedBenefitUsd, netUsd: estimatedBenefitUsd }
        : {}),
    };
  }

  // Cache is valid: require explicit pricing and a conservative payback margin.
  if (!hasValidBreakEvenPrices) {
    return {
      action: "skip",
      shouldRecord: true,
      wouldShake: false,
      reason: "price_missing",
      expectedRemainingRequests,
      ...(sanitizedPrices ? { prices: sanitizedPrices } : {}),
    };
  }

  const remainingTokens = Math.max(0, contextTokens - freedTokens);
  const benefitRaw =
    (expectedRemainingRequests * freedTokens * cacheRead) / 1_000_000;
  const costRaw = (remainingTokens * (cacheWrite - cacheRead)) / 1_000_000;
  const estimatedBenefitUsd = roundUsd(benefitRaw);
  const estimatedCostUsd = roundUsd(costRaw);
  const netUsd = roundUsd(benefitRaw - costRaw);

  if (benefitRaw > costRaw * SAFETY_MARGIN) {
    return {
      action: input.mode === "enabled" ? "shake" : "record",
      shouldRecord: true,
      wouldShake: true,
      reason: "cache_valid_profitable",
      expectedRemainingRequests,
      ...(sanitizedPrices ? { prices: sanitizedPrices } : {}),
      estimatedCostUsd,
      estimatedBenefitUsd,
      netUsd,
    };
  }

  return {
    action: "skip",
    shouldRecord: true,
    wouldShake: false,
    reason: "not_profitable",
    expectedRemainingRequests,
    ...(sanitizedPrices ? { prices: sanitizedPrices } : {}),
    estimatedCostUsd,
    estimatedBenefitUsd,
    netUsd,
  };
}

/**
 * Whitelist-only sanitizer for persisted smart-shake decision records.
 * Strips any unexpected fields or unsafe strings so raw prompt text/secrets never reach KV.
 */
export function sanitizeSmartShakeDecisionRecord(
  raw: unknown,
): SmartShakeDecisionRecord {
  const rec =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const mode: SmartShakeMode =
    typeof rec.mode === "string" && VALID_MODES.has(rec.mode)
      ? (rec.mode as SmartShakeMode)
      : "record";
  const decision: SmartShakeDecisionOutcome =
    typeof rec.decision === "string" && VALID_DECISIONS.has(rec.decision)
      ? (rec.decision as SmartShakeDecisionOutcome)
      : "skipped";
  const reason: SmartShakeDecisionReason =
    typeof rec.reason === "string" && VALID_REASONS.has(rec.reason)
      ? (rec.reason as SmartShakeDecisionReason)
      : "below_threshold";
  const cacheState: PromptCacheStateKind =
    typeof rec.cacheState === "string" && VALID_CACHE_STATES.has(rec.cacheState)
      ? (rec.cacheState as PromptCacheStateKind)
      : "invalid";
  const cacheReason: PromptCacheStateReason =
    typeof rec.cacheReason === "string" && VALID_CACHE_REASONS.has(rec.cacheReason)
      ? (rec.cacheReason as PromptCacheStateReason)
      : "no_cache";

  const provider = safeOptionalId(rec.provider);
  const model = safeOptionalId(rec.model);
  const servedModel = safeOptionalId(rec.servedModel);
  const freedTokensActual =
    rec.freedTokensActual !== undefined
      ? safeNonNegativeInt(rec.freedTokensActual)
      : undefined;
  const expectedRemainingRequests =
    typeof rec.expectedRemainingRequests === "number" &&
    Number.isFinite(rec.expectedRemainingRequests) &&
    rec.expectedRemainingRequests >= 1
      ? Math.floor(rec.expectedRemainingRequests)
      : undefined;
  const cacheReadPerMTok = safeOptionalPositiveRate(rec.cacheReadPerMTok);
  const cacheWritePerMTok = safeOptionalPositiveRate(rec.cacheWritePerMTok);
  const estimatedCostUsd = safeOptionalUsd(rec.estimatedCostUsd);
  const estimatedBenefitUsd = safeOptionalUsd(rec.estimatedBenefitUsd);
  const netUsd = safeOptionalUsd(rec.netUsd);
  const cooldownRemainingTurns =
    typeof rec.cooldownRemainingTurns === "number" &&
    Number.isFinite(rec.cooldownRemainingTurns) &&
    rec.cooldownRemainingTurns >= 0
      ? Math.floor(rec.cooldownRemainingTurns)
      : undefined;

  return {
    timestamp:
      typeof rec.timestamp === "number" && Number.isFinite(rec.timestamp)
        ? Math.floor(rec.timestamp)
        : Date.now(),
    mode,
    decision,
    wouldShake: rec.wouldShake === true,
    executed: rec.executed === true,
    reason,
    cacheState,
    cacheReason,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(servedModel ? { servedModel } : {}),
    contextTokens: safeNonNegativeInt(rec.contextTokens),
    freedTokensEstimate: safeNonNegativeInt(rec.freedTokensEstimate),
    ...(freedTokensActual !== undefined ? { freedTokensActual } : {}),
    ...(expectedRemainingRequests !== undefined
      ? { expectedRemainingRequests }
      : {}),
    ...(cacheReadPerMTok !== undefined ? { cacheReadPerMTok } : {}),
    ...(cacheWritePerMTok !== undefined ? { cacheWritePerMTok } : {}),
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    ...(estimatedBenefitUsd !== undefined ? { estimatedBenefitUsd } : {}),
    ...(netUsd !== undefined ? { netUsd } : {}),
    ...(cooldownRemainingTurns !== undefined ? { cooldownRemainingTurns } : {}),
  };
}
