import type {
  PromptCacheRetention,
  SessionPromptCacheConfig,
} from "@mira/runtime-api";

export const DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS = {
  short: 300,
  long: 3600,
} as const;

/** Maximum total age (1 hour) of continuous warming during an active streaming turn. */
export const CACHE_WARMING_MAX_STREAMING_AGE_MS = 60 * 60_000;
/** Maximum total age (30 minutes) of idle keep-alive warming between turns. */
export const CACHE_WARMING_MAX_IDLE_AGE_MS = 10 * 60_000;
/** Minimum margin before cache expiry required to dispatch a refresh safely. */
export const CACHE_WARMING_EXPIRY_MARGIN_MS = 10_000;
/** Minimum prompt tokens worth keeping warm during an active streaming/tool turn (matches Anthropic cacheable prefix floor). */
export const CACHE_WARMING_MIN_PROMPT_TOKENS = 2_048;
/**
 * Minimum prompt tokens required to continue keep-alive warming once a turn has
 * settled into `"idle"`. Short conversations (<16K tokens) have negative
 * expected value under empirical idle continuation probabilities because up to
 * six keep-alive pings (+60% base input) cost more on average than rewriting a
 * small prefix on the minority of sessions that resume within 5-30 minutes.
 */
export const CACHE_WARMING_MIN_IDLE_PROMPT_TOKENS = 16_384;
/** Deferral delay (ms) when a timer fires before the in-flight streaming response itself has completed. */
export const CACHE_WARMING_INFLIGHT_DEFER_MS = 15_000;
/** Maximum streamed delta characters tolerated on a `maxTokens: 1` refresh before cutting off a non-compliant proxy. */
export const CACHE_WARMING_RUNAWAY_DELTA_CHARS = 64;
/** Prior output token estimate for a `maxTokens: 1` streaming refresh before first observation. */
const REPLAY_OUTPUT_PRIOR_TOKENS = 1;
/** Anthropic 5-minute cache write price relative to base input. */
const SHORT_CACHE_WRITE_MULTIPLIER = 1.25;
/** Anthropic 1-hour cache write price relative to base input. */
const LONG_CACHE_WRITE_MULTIPLIER = 2;

export type CacheWarmingPhase = "streaming" | "idle";
export type CacheWarmingMethod = "replay";

export interface CacheWarmerModelLike {
  readonly id: string;
  readonly provider: string;
  readonly api?: string;
  readonly reasoning?: boolean;
  readonly compat?: {
    readonly forceAdaptiveThinking?: boolean;
    readonly supportsLongCacheRetention?: boolean;
  };
  readonly promptCache?: {
    readonly short?: number;
    readonly long?: number;
  };
  readonly cost?: {
    readonly input?: number;
    readonly output?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  };
}

export interface CacheWarmerUsageLike {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h?: number;
  readonly totalTokens?: number;
}

export interface CacheWarmerAssistantMessageLike {
  readonly provider?: string;
  readonly model?: string;
  readonly responseModel?: string;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly usage?: CacheWarmerUsageLike;
}

export interface CacheWarmerStreamEventLike {
  readonly type: string;
  readonly delta?: string;
  readonly partial?: CacheWarmerAssistantMessageLike;
  readonly message?: CacheWarmerAssistantMessageLike;
  readonly error?: CacheWarmerAssistantMessageLike;
}

export interface CacheWarmerStreamLike
  extends AsyncIterable<CacheWarmerStreamEventLike> {
  result(): Promise<CacheWarmerAssistantMessageLike>;
}

export interface CacheWarmerRequestOptionsLike {
  readonly cacheRetention?: "short" | "long" | "none";
  readonly reasoning?: string;
  readonly toolChoice?: unknown;
  readonly maxTokens?: number;
  readonly disableContinuation?: boolean;
  readonly maxRetries?: number;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  readonly sessionId?: string;
  readonly [key: string]: unknown;
}

export interface CacheWarmRequest {
  readonly model: CacheWarmerModelLike;
  readonly context: unknown;
  readonly options: CacheWarmerRequestOptionsLike;
}

export interface CacheWarmingRefreshRecord {
  readonly phase: CacheWarmingPhase;
  readonly method: CacheWarmingMethod;
  readonly provider: string;
  readonly model: string;
  readonly responseModel?: string;
  readonly tier: PromptCacheRetention;
  readonly outcome: "hit" | "miss" | "error" | "aborted";
  readonly usage?: CacheWarmerUsageLike;
  /** Dollar cost of this refresh when explicit dollar pricing is available on the model. */
  readonly cost?: number;
  readonly stopReason?: string;
}

export interface CacheWarmingStatus {
  readonly state: "inactive" | "scheduled" | "refreshing";
  readonly reason?: string;
  readonly phase?: CacheWarmingPhase;
  readonly tier?: PromptCacheRetention;
  readonly nextWarmAt?: number;
  readonly spentCost?: number;
  readonly missCost?: number;
}

export interface PromptCacheWarmerDeps {
  readonly stream: (
    model: CacheWarmerModelLike,
    context: unknown,
    options: CacheWarmerRequestOptionsLike,
  ) => CacheWarmerStreamLike;
  readonly getPromptTokens: () => number;
  readonly getConfig: () => SessionPromptCacheConfig;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  readonly onRefreshEnd?: (record: CacheWarmingRefreshRecord) => void;
}

/**
 * Detects modern Claude models (Opus 4.6+, Sonnet 4.6+, Haiku 5+, Fable 5+, and
 * versionless modern Claude routing aliases such as `group/claude`,
 * `auto/claude`, or `group/team-reviewer-claude`) that use Anthropic adaptive
 * thinking (`thinking: { type: "adaptive" }` + `output_config.effort`) instead
 * of legacy `budget_tokens`.
 */
export function isClaudeAdaptiveThinkingModelId(modelId: string): boolean {
  const bare = modelId.trim().toLowerCase();
  if (!bare.includes("claude")) {
    return false;
  }
  if (
    /claude-(?:opus-(?:4[-.](?:[6-9]|\d{2})|[5-9])|sonnet-(?:4[-.](?:[6-9]|\d{2})|[5-9])|haiku-(?:[5-9])|fable-)/.test(
      bare,
    )
  ) {
    return true;
  }
  // Exclude legacy Claude 1/2/3/instant and pre-4.6 Claude 4.0-4.5 families
  // regardless of word order (`claude-sonnet-4-5` or `claude-4-5-sonnet`).
  if (
    /claude-(?:instant|[123](?:$|[-.])|(?:opus|sonnet|haiku)-4(?:$|[-.][0-5](?!\d))|4(?:$|[-.][0-5](?!\d)))/.test(
      bare,
    )
  ) {
    return false;
  }
  // Versionless modern Claude routing groups / aliases (e.g. `group/claude`,
  // `auto/claude`, `group/team-reviewer-claude`, `claude-code`).
  if (!/\d/.test(bare)) {
    return true;
  }
  return false;
}

/** Refresh at 90% of TTL while keeping at least 10 seconds before expiry. */
export function getCacheWarmingDelayMs(ttlMs: number): number | undefined {
  if (!Number.isFinite(ttlMs) || ttlMs <= CACHE_WARMING_EXPIRY_MARGIN_MS) {
    return undefined;
  }
  return Math.max(
    1,
    Math.floor(Math.min(ttlMs * 0.9, ttlMs - CACHE_WARMING_EXPIRY_MARGIN_MS)),
  );
}

/**
 * Whether replaying or pre-warming `model` preserves its prompt-cache key.
 * Legacy Anthropic budget-based thinking derives `budget_tokens` from
 * `max_tokens`, so lowering `max_tokens` would change the cache key.
 */
export function isPromptCacheWarmable(
  model: CacheWarmerModelLike,
  options: CacheWarmerRequestOptionsLike | undefined,
): boolean {
  if (model.api !== "anthropic-messages") {
    return false;
  }
  if (!options?.reasoning || options.reasoning === "off") {
    return true;
  }
  return model.compat?.forceAdaptiveThinking === true;
}

/**
 * Resolves the effective TTL (ms) for a request based on model `promptCache`
 * metadata (defaulting to 5m / 1h for `anthropic-messages`). An empty
 * `promptCache` declares that the model has no cache to keep warm.
 */
export function resolvePromptCacheTtlMs(
  model: CacheWarmerModelLike,
  retention: "short" | "long" | "none" | undefined,
): { readonly tier: PromptCacheRetention; readonly ttlMs: number } | undefined {
  if (retention === "none") {
    return undefined;
  }
  if (model.promptCache && Object.keys(model.promptCache).length === 0) {
    return undefined;
  }
  const supportsLong = model.compat?.supportsLongCacheRetention !== false;
  const tier: PromptCacheRetention =
    retention === "long" && supportsLong ? "long" : "short";
  const declaredSeconds = model.promptCache?.[tier];
  const fallbackSeconds =
    model.api === "anthropic-messages"
      ? DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS[tier]
      : undefined;
  const seconds = declaredSeconds ?? fallbackSeconds;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }
  return { tier, ttlMs: seconds * 1000 };
}

interface UnitRates {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
  readonly cacheReadPerMTok: number;
  readonly cacheWritePerMTok: number;
}

/**
 * Resolves per-MTok unit rates for ski-rental warming decisions.
 *
 * `cost.cacheWrite` is the 5-minute write price (PI convention; PI bills 1h
 * writes at `input * 2`). The 1h tier therefore never uses `cacheWrite`
 * verbatim: it is `2x` base input, and when a gateway marks the 5m write up
 * beyond Anthropic's `1.25x`, the same markup scales the 1h price
 * (`cacheWrite * 2 / 1.25`), so the long tier is never underestimated. When
 * only `cacheWrite` is priced, base input is derived as `cacheWrite / 1.25`.
 * When a gateway routing group omits dollar pricing entirely, falls back to
 * Anthropic's relative ratios (`input = 1`, `cacheRead = 0.1`, `cacheWrite =
 * 1.25` for 5m / `2.0` for 1h, `output = 5`) so comparisons stay scale-invariant.
 */
export function resolveCacheUnitRates(
  model: CacheWarmerModelLike,
  tier: PromptCacheRetention,
): UnitRates {
  const input = model.cost?.input ?? 0;
  const output = model.cost?.output ?? 0;
  const cacheRead = model.cost?.cacheRead ?? 0;
  const cacheWrite = model.cost?.cacheWrite ?? 0;

  if (input > 0 || cacheWrite > 0) {
    const baseInput =
      input > 0 ? input : cacheWrite / SHORT_CACHE_WRITE_MULTIPLIER;
    const shortWrite =
      cacheWrite > 0 ? cacheWrite : baseInput * SHORT_CACHE_WRITE_MULTIPLIER;
    return {
      inputPerMTok: baseInput,
      outputPerMTok: output > 0 ? output : baseInput * 5,
      cacheReadPerMTok: cacheRead > 0 ? cacheRead : baseInput * 0.1,
      cacheWritePerMTok:
        tier === "long"
          ? Math.max(
              baseInput * LONG_CACHE_WRITE_MULTIPLIER,
              (shortWrite * LONG_CACHE_WRITE_MULTIPLIER) /
                SHORT_CACHE_WRITE_MULTIPLIER,
            )
          : shortWrite,
    };
  }

  return {
    inputPerMTok: 1,
    outputPerMTok: 5,
    cacheReadPerMTok: 0.1,
    cacheWritePerMTok:
      tier === "long"
        ? LONG_CACHE_WRITE_MULTIPLIER
        : SHORT_CACHE_WRITE_MULTIPLIER,
  };
}

export function hasExplicitCacheDollarPricing(
  model: CacheWarmerModelLike,
): boolean {
  return (model.cost?.input ?? 0) > 0 || (model.cost?.cacheWrite ?? 0) > 0;
}

function computeUsageCost(
  rates: UnitRates,
  tokens: {
    readonly input?: number;
    readonly output?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  },
): number {
  return (
    ((tokens.input ?? 0) * rates.inputPerMTok +
      (tokens.output ?? 0) * rates.outputPerMTok +
      (tokens.cacheRead ?? 0) * rates.cacheReadPerMTok +
      (tokens.cacheWrite ?? 0) * rates.cacheWritePerMTok) /
    1_000_000
  );
}

function deltaLength(event: CacheWarmerStreamEventLike): number {
  switch (event.type) {
    case "text_delta":
    case "thinking_delta":
    case "toolcall_delta":
      return typeof event.delta === "string" ? event.delta.length : 0;
    default:
      return 0;
  }
}

interface ActiveWarmRun extends CacheWarmRequest {
  readonly isCurrent: () => boolean;
  tier: PromptCacheRetention;
  ttlMs: number;
  delayMs: number;
  readonly startedAt: number;
  /** When the agent settled; the 10-minute idle window counts from here. */
  idleSince?: number;
  touchedAt: number;
  nextWarmAt: number;
  phase: CacheWarmingPhase;
  readonly controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  spentCost: number;
  promptTokens: number;
  responseObserved: boolean;
}

/**
 * Keeps an Anthropic prompt-cache entry warm across long tool executions
 * (`"streaming"`) and user/inbox pauses (`"idle"`) using ski-rental cost
 * bounding:
 *
 * - Fires at 90% of the active TTL (4m30s for 5m entries, 54m for 1h entries).
 * - Replays the exact streaming request with `maxTokens: 1` (`stream: true`,
 *   `disableContinuation: true`, `maxRetries: 0`) so both direct Anthropic
 *   endpoints and Go-based gateways (`magpie` / `sub2api`) take the identical
 *   streaming wire path without mutating `system` or stripping `thinking`
 *   blocks, completing cleanly after 1 output token (with an automatic delta
 *   cutoff guard if a non-compliant proxy ignores `max_tokens: 1`).
 * - Stops when cumulative refresh spend reaches a single cache-miss rewrite
 *   cost (ski-rental), when a refresh misses (`cacheRead <= 0 || cacheWrite > 0`),
 *   when context/model/settings change, or when the safety window expires
 *   (30m idle counted from `agent_settled` / 1h streaming counted from the
 *   request — meaning 1h entries never waste idle pings).
 */
export class PromptCacheWarmer {
  private readonly deps: PromptCacheWarmerDeps;
  private readonly replayOutputStats = new Map<
    string,
    { replays: number; tokens: number }
  >();
  private run?: ActiveWarmRun;
  private inactiveReason = "waiting for first request";

  constructor(deps: PromptCacheWarmerDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private setTimer(
    fn: () => void,
    ms: number,
  ): ReturnType<typeof setTimeout> {
    if (this.deps.setTimer) {
      return this.deps.setTimer(fn, ms);
    }
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  }

  private clearTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
    if (!timer) return;
    if (this.deps.clearTimer) {
      this.deps.clearTimer(timer);
    } else {
      clearTimeout(timer);
    }
  }

  get status(): CacheWarmingStatus {
    if (!this.deps.getConfig().warming) {
      return { state: "inactive", reason: "cache warming disabled" };
    }
    const run = this.run;
    if (!run) {
      return { state: "inactive", reason: this.inactiveReason };
    }
    if (!run.isCurrent()) {
      return { state: "inactive", reason: "conversation context changed" };
    }
    const evalResult = this.evaluate(run);
    return {
      state: run.timer === undefined ? "refreshing" : "scheduled",
      phase: run.phase,
      tier: run.tier,
      nextWarmAt: run.nextWarmAt,
      spentCost: run.spentCost,
      missCost: evalResult.missCost,
    };
  }

  /**
   * Cache expiry (epoch ms) the warmer still intends to refresh before, so the
   * session must stay loaded until then. `undefined` once warming stopped or
   * the next decision would stop it (disabled, context changed, safety window,
   * ski-rental spend). Each hit moves it forward by one TTL; the idle safety
   * window and the spend bound keep the total hold finite.
   */
  get holdUntil(): number | undefined {
    const run = this.run;
    if (!run || !this.deps.getConfig().warming || !run.isCurrent()) {
      return undefined;
    }
    if (
      this.getWindowStopReason(run) !== undefined ||
      this.evaluate(run).action === "stop"
    ) {
      return undefined;
    }
    return run.touchedAt + run.ttlMs;
  }

  start(request: CacheWarmRequest, isCurrent: () => boolean): void {
    this.clearActiveRun();
    const cfg = this.deps.getConfig();
    if (!cfg.warming) {
      this.stop("cache warming disabled");
      return;
    }
    const effectiveRetention =
      request.options.cacheRetention ?? cfg.retention;
    const resolvedTtl = resolvePromptCacheTtlMs(
      request.model,
      effectiveRetention,
    );
    if (!resolvedTtl) {
      this.stop(
        effectiveRetention === "none"
          ? "request disabled prompt caching"
          : "cache lifetime unavailable",
      );
      return;
    }
    if (!isPromptCacheWarmable(request.model, request.options)) {
      this.stop("request cannot be replayed safely");
      return;
    }
    const delayMs = getCacheWarmingDelayMs(resolvedTtl.ttlMs);
    if (delayMs === undefined) {
      this.stop("cache lifetime unavailable");
      return;
    }
    const now = this.now();
    const run: ActiveWarmRun = {
      ...request,
      options: {
        ...request.options,
        cacheRetention: effectiveRetention,
      },
      isCurrent,
      tier: resolvedTtl.tier,
      ttlMs: resolvedTtl.ttlMs,
      delayMs,
      startedAt: now,
      touchedAt: now,
      nextWarmAt: 0,
      phase: "streaming",
      controller: new AbortController(),
      spentCost: 0,
      promptTokens: Math.max(0, this.deps.getPromptTokens()),
      responseObserved: false,
    };
    this.run = run;
    this.schedule(run);
  }

  /** Updates prompt token size and actual provider TTL tier once the real response arrives. */
  onResponse(message: CacheWarmerAssistantMessageLike): void {
    const run = this.run;
    if (!run) return;
    if (
      message.provider &&
      message.provider !== run.model.provider
    ) {
      return;
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      this.stop(
        message.stopReason === "aborted" ? "request aborted" : "request failed",
      );
      return;
    }
    run.responseObserved = true;
    const usage = message.usage;
    if (!usage) return;
    const totalPrompt =
      (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    if (totalPrompt > 0) {
      run.promptTokens = totalPrompt;
    }
    if ((usage.cacheRead ?? 0) <= 0 && (usage.cacheWrite ?? 0) <= 0) {
      this.stop("response wrote no prompt cache entry");
      return;
    }
    if ((usage.cacheWrite1h ?? 0) > 0 && run.tier !== "long") {
      const nextTtl = resolvePromptCacheTtlMs(run.model, "long");
      const nextDelay = nextTtl
        ? getCacheWarmingDelayMs(nextTtl.ttlMs)
        : undefined;
      if (nextTtl && nextDelay !== undefined && run.timer !== undefined) {
        this.clearTimer(run.timer);
        run.timer = undefined;
        run.tier = "long";
        run.ttlMs = nextTtl.ttlMs;
        run.delayMs = nextDelay;
        this.schedule(run);
      }
    }
  }

  onAgentSettled(): void {
    const run = this.run;
    if (!run) return;
    const cfg = this.deps.getConfig();
    if (!cfg.warming) {
      this.stop("cache warming disabled");
      return;
    }
    if (cfg.idleWarming === false || cfg.idleMaxMinutes === 0) {
      this.stop("idle cache warming disabled");
      return;
    }
    run.responseObserved = true;
    run.phase = "idle";
    run.idleSince ??= this.now();
    const idleReason = this.getWindowStopReason(run);
    if (idleReason) {
      this.stop(idleReason);
      return;
    }
    const evaluation = this.evaluate(run);
    if (evaluation.action === "stop") {
      this.stop(evaluation.stopReason ?? "warming stopped");
    }
  }

  onConfigChanged(): void {
    const run = this.run;
    if (!run) return;
    const cfg = this.deps.getConfig();
    if (!cfg.warming) {
      this.stop("cache warming disabled");
      return;
    }
    if (
      run.phase === "idle" &&
      (cfg.idleWarming === false || cfg.idleMaxMinutes === 0)
    ) {
      this.stop("idle cache warming disabled");
      return;
    }
    if (run.phase === "idle") {
      const idleReason = this.getWindowStopReason(run);
      if (idleReason) {
        this.stop(idleReason);
        return;
      }
    }
    if (
      run.options.cacheRetention &&
      run.options.cacheRetention !== "none" &&
      run.options.cacheRetention !== cfg.retention
    ) {
      this.stop("cache retention changed");
    }
  }

  cancel(): void {
    this.stop("inactive");
  }

  private clearActiveRun(): void {
    const run = this.run;
    if (!run) return;
    this.run = undefined;
    this.clearTimer(run.timer);
    run.timer = undefined;
    run.controller.abort();
  }

  private stop(reason: string): void {
    this.clearActiveRun();
    this.inactiveReason = reason;
  }

  private getWindowStopReason(run: ActiveWarmRun): string | undefined {
    const now = this.now();
    const configuredMinutes = this.deps.getConfig().idleMaxMinutes;
    const idleMaxMs =
      configuredMinutes === undefined
        ? CACHE_WARMING_MAX_IDLE_AGE_MS
        : configuredMinutes * 60_000;
    const idleLabel = `${idleMaxMs / 60_000}-minute idle safety limit reached`;
    const deadline =
      run.phase === "idle"
        ? (run.idleSince ?? now) + idleMaxMs
        : run.startedAt + CACHE_WARMING_MAX_STREAMING_AGE_MS;
    if (now >= deadline) {
      return run.phase === "idle"
        ? idleLabel
        : "one-hour streaming safety limit reached";
    }
    if (run.nextWarmAt > deadline) {
      return run.phase === "idle" && run.delayMs >= idleMaxMs
        ? `cache entry outlives the ${idleMaxMs / 60_000}-minute idle window`
        : run.phase === "idle"
          ? idleLabel
          : "one-hour streaming safety limit reached";
    }
    return undefined;
  }

  private schedule(run: ActiveWarmRun): void {
    const now = this.now();
    run.nextWarmAt = run.touchedAt + run.delayMs;
    const windowReason = this.getWindowStopReason(run);
    if (windowReason) {
      this.stop(windowReason);
      return;
    }
    const waitMs = Math.max(0, run.nextWarmAt - now);
    run.timer = this.setTimer(() => {
      void this.decideAndRefresh(run);
    }, waitMs);
  }

  private expectedReplayOutput(model: CacheWarmerModelLike): number {
    const stats = this.replayOutputStats.get(`${model.provider}/${model.id}`);
    return stats && stats.replays > 0
      ? stats.tokens / stats.replays
      : REPLAY_OUTPUT_PRIOR_TOKENS;
  }

  private observeReplayOutput(
    model: CacheWarmerModelLike,
    outputTokens: number,
  ): void {
    const key = `${model.provider}/${model.id}`;
    const prev = this.replayOutputStats.get(key) ?? { replays: 0, tokens: 0 };
    prev.replays += 1;
    prev.tokens += Math.max(0, outputTokens);
    this.replayOutputStats.set(key, prev);
  }

  private evaluate(run: ActiveWarmRun): {
    readonly action: "warm" | "stop";
    readonly method: CacheWarmingMethod;
    readonly warmCost: number;
    readonly missCost: number;
    readonly stopReason?: string;
  } {
    const promptTokens = Math.max(run.promptTokens, this.deps.getPromptTokens());
    const method: CacheWarmingMethod = "replay";
    if (run.phase === "streaming" && !run.responseObserved && promptTokens <= 0) {
      // Initial request is still streaming its very first response; keep the run
      // alive until `onResponse` reports actual prompt tokens instead of stopping early.
      return {
        action: "warm",
        method,
        warmCost: 0,
        missCost: 0,
      };
    }
    const minTokens =
      run.phase === "idle"
        ? CACHE_WARMING_MIN_IDLE_PROMPT_TOKENS
        : CACHE_WARMING_MIN_PROMPT_TOKENS;
    if (promptTokens < minTokens) {
      return {
        action: "stop",
        method,
        warmCost: 0,
        missCost: 0,
        stopReason:
          run.phase === "idle" && promptTokens >= CACHE_WARMING_MIN_PROMPT_TOKENS
            ? "prompt below idle cache warming threshold"
            : "prompt below cache warming threshold",
      };
    }
    const rates = resolveCacheUnitRates(run.model, run.tier);
    const hitCost = computeUsageCost(rates, { cacheRead: promptTokens });
    const writeCost = computeUsageCost(rates, { cacheWrite: promptTokens });
    const missCost = Math.max(0, writeCost - hitCost);
    const warmCost =
      hitCost +
      computeUsageCost(rates, {
        output: this.expectedReplayOutput(run.model),
      });
    if (warmCost >= missCost) {
      return {
        action: "stop",
        method,
        warmCost,
        missCost,
        stopReason: "refresh cost exceeds cache miss savings",
      };
    }
    if (run.spentCost + warmCost > missCost) {
      return {
        action: "stop",
        method,
        warmCost,
        missCost,
        stopReason: "refresh spend reached the cost of losing the cache",
      };
    }
    return {
      action: "warm",
      method,
      warmCost,
      missCost,
    };
  }

  private validateActiveRun(run: ActiveWarmRun): boolean {
    if (this.run !== run) return false;
    if (!this.deps.getConfig().warming) {
      this.stop("cache warming disabled");
      return false;
    }
    if (!run.isCurrent()) {
      this.stop("conversation context changed");
      return false;
    }
    const expiresAt = run.touchedAt + run.ttlMs;
    if (this.now() > expiresAt - CACHE_WARMING_EXPIRY_MARGIN_MS) {
      this.stop("cache expiry safety margin reached");
      return false;
    }
    return true;
  }

  private async decideAndRefresh(run: ActiveWarmRun): Promise<void> {
    run.timer = undefined;
    if (!this.validateActiveRun(run)) return;
    if (run.phase === "streaming" && !run.responseObserved) {
      // The primary request that armed this warmer is still actively streaming
      // tokens over the wire. Defer within the remaining expiry safety margin
      // rather than dispatching a concurrent replay on the same affinity lane.
      const now = this.now();
      const latestSafeAt =
        run.touchedAt + run.ttlMs - CACHE_WARMING_EXPIRY_MARGIN_MS;
      const remainingSafeMs = latestSafeAt - now;
      if (remainingSafeMs <= 0) {
        this.stop("cache expiry safety margin reached");
        return;
      }
      const deferMs = Math.min(CACHE_WARMING_INFLIGHT_DEFER_MS, remainingSafeMs);
      run.nextWarmAt = now + deferMs;
      const windowReason = this.getWindowStopReason(run);
      if (windowReason) {
        this.stop(windowReason);
        return;
      }
      run.timer = this.setTimer(() => {
        void this.decideAndRefresh(run);
      }, deferMs);
      return;
    }
    const evaluation = this.evaluate(run);
    if (evaluation.action === "stop") {
      this.stop(evaluation.stopReason ?? "warming stopped");
      return;
    }
    await this.sendRefresh(run, evaluation.method);
  }

  private async sendRefresh(
    run: ActiveWarmRun,
    method: CacheWarmingMethod,
  ): Promise<void> {
    let outcome: CacheWarmingRefreshRecord["outcome"] = "error";
    let usage: CacheWarmerUsageLike | undefined;
    let explicitDollarCost: number | undefined;
    let responseModel: string | undefined;
    let stopReason: string | undefined;
    const queuedAt = this.now();
    try {
      const result = await this.executeReplay(run);
      const sentAt = result.sentAt ?? queuedAt;
      const message = result.message;
      if (
        typeof message?.responseModel === "string" &&
        message.responseModel.trim().length > 0
      ) {
        responseModel = message.responseModel.trim();
      }

      if (message?.usage) {
        usage = message.usage;
        const rates = resolveCacheUnitRates(run.model, run.tier);
        const computedCost = computeUsageCost(rates, {
          input: usage.input,
          output: usage.output,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
        });
        run.spentCost += computedCost;
        if (hasExplicitCacheDollarPricing(run.model)) {
          explicitDollarCost = computedCost;
        }
        this.observeReplayOutput(run.model, usage.output);
      }

      if (this.run !== run || run.controller.signal.aborted) {
        outcome = "aborted";
        return;
      }

      if (!message || message.stopReason === "error") {
        stopReason = "refresh failed";
        this.stop(stopReason);
        return;
      }

      const cacheRead = message.usage?.cacheRead ?? 0;
      const cacheWrite = message.usage?.cacheWrite ?? 0;
      if (cacheRead <= 0 || cacheWrite > 0) {
        outcome = "miss";
        stopReason = "refresh missed the cache";
        this.stop(stopReason);
        return;
      }

      outcome = "hit";
      run.touchedAt = sentAt;
      const totalPrompt =
        (message.usage?.input ?? 0) + cacheRead + cacheWrite;
      if (totalPrompt > 0) {
        run.promptTokens = totalPrompt;
      }
      if (this.validateActiveRun(run)) {
        this.schedule(run);
      }
    } finally {
      this.deps.onRefreshEnd?.({
        phase: run.phase,
        method,
        provider: run.model.provider,
        model: run.model.id,
        ...(responseModel ? { responseModel } : {}),
        tier: run.tier,
        outcome,
        ...(usage ? { usage } : {}),
        ...(explicitDollarCost !== undefined ? { cost: explicitDollarCost } : {}),
        ...(stopReason ? { stopReason } : {}),
      });
    }
  }

  private async executeReplay(run: ActiveWarmRun): Promise<{
    readonly message?: CacheWarmerAssistantMessageLike;
    readonly sentAt?: number;
  }> {
    const cutoff = new AbortController();
    const sentAt = this.now();
    let stream: CacheWarmerStreamLike;
    try {
      stream = this.deps.stream(run.model, run.context, {
        ...run.options,
        maxTokens: 1,
        disableContinuation: true,
        maxRetries: 0,
        signal: AbortSignal.any([run.controller.signal, cutoff.signal]),
      });
    } catch {
      return { sentAt };
    }
    let partial: CacheWarmerAssistantMessageLike | undefined;
    let streamedChars = 0;
    try {
      for await (const event of stream) {
        if (event.type === "done") {
          return { sentAt, message: event.message };
        }
        if (event.type === "error") {
          if (event.error?.stopReason !== "aborted") {
            return { sentAt, message: event.error };
          }
          break;
        }
        if (event.partial) {
          partial = event.partial;
        }
        streamedChars += deltaLength(event);
        if (streamedChars > CACHE_WARMING_RUNAWAY_DELTA_CHARS) {
          cutoff.abort();
          break;
        }
      }
    } catch {
      // Stream aborted after acceptance still leaves usage on `partial`.
    }
    try {
      const finalMsg = await stream.result();
      if (!cutoff.signal.aborted && !run.controller.signal.aborted && finalMsg) {
        return { sentAt, message: finalMsg };
      }
    } catch {
      // Expected on deliberate cutoff abort.
    }
    return {
      sentAt,
      ...(partial ? { message: { ...partial, stopReason: "aborted" } } : {}),
    };
  }
}
