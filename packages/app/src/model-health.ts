import type { ModelUsageReport } from "@mira/model-api";
import type { Store } from "@mira/store-api";
import { MAX_HEURISTIC_QUOTA_COOLDOWN_MS } from "./rate-limit-retry.ts";

export type ModelHealthScope = "provider" | "model";

export type ModelHealthKind =
  | "quota-exhausted"
  | "auth-or-region"
  | "rate-limit"
  | "upstream-down"
  | "manual-pause";

export type ModelHealthState = "cooling" | "half-open" | "paused";

export type ModelHealthResetSource = "error" | "usage" | "heuristic" | "manual";

export interface ModelHealthEntry {
  /** Canonical key: `<provider>` for provider scope, `<provider>/<modelId>` for model scope. */
  readonly key: string;
  readonly scope: ModelHealthScope;
  readonly provider: string;
  readonly modelId?: string;
  readonly kind: ModelHealthKind;
  readonly state: ModelHealthState;
  readonly reason: string;
  readonly since: number;
  /** Epoch ms when cooling transitions to half-open or manual pause expires. Undefined = until manually cleared. */
  readonly until?: number;
  readonly consecutiveFailures: number;
  readonly resetSource?: ModelHealthResetSource;
  /** True while a single half-open probe request is in flight. */
  readonly probing?: boolean;
}

interface StoredModelHealthEntry {
  readonly key: string;
  readonly scope: ModelHealthScope;
  readonly provider: string;
  readonly modelId?: string;
  readonly kind: ModelHealthKind;
  readonly reason: string;
  readonly since: number;
  readonly until?: number;
  readonly consecutiveFailures: number;
  readonly resetSource?: ModelHealthResetSource;
}

interface MutableEntry {
  key: string;
  scope: ModelHealthScope;
  provider: string;
  modelId?: string;
  kind: ModelHealthKind;
  reason: string;
  since: number;
  until?: number;
  consecutiveFailures: number;
  resetSource?: ModelHealthResetSource;
  probingUntil?: number;
}

export const MODEL_HEALTH_KV_KEY = "model-health:entries";
export const MODEL_HEALTH_UPDATED_TOPIC = "model.health.updated";

/** Default cooldown for auth/region errors (6 hours) unless cleared by credential update or manual clear. */
export const AUTH_OR_REGION_COOLDOWN_MS = 6 * 3_600_000;
/** Sliding window for counting repeated transient / rate-limit failures across sessions. */
const FAILURE_WINDOW_MS = 60_000;
/** Number of transient / rate-limit failures within FAILURE_WINDOW_MS before tripping global cooldown. */
const TRANSIENT_TRIP_THRESHOLD = 3;
/** Safety timeout for an in-flight half-open probe so a crashed turn cannot lock the target forever. */
const PROBE_LEASE_MS = 5 * 60_000;
/** Drop stale auto-cooldown entries that have been expired for more than 24h without traffic. */
const STALE_EXPIRED_TTL_MS = 24 * 3_600_000;

/** Failures of the account itself; at most one of them is the current cause. */
const ACCOUNT_FAILURE_KINDS: Partial<Record<ModelHealthKind, true>> = {
  "quota-exhausted": true,
  "auth-or-region": true,
};

const RATE_LIMIT_COOLDOWN_STEPS_MS = [30_000, 60_000, 120_000, 300_000] as const;
const UPSTREAM_COOLDOWN_STEPS_MS = [120_000, 300_000, 900_000] as const;

export interface ParsedModelHealthTarget {
  readonly key: string;
  readonly scope: ModelHealthScope;
  readonly provider: string;
  readonly modelId?: string;
}

export function parseModelHealthTarget(target: string): ParsedModelHealthTarget {
  const trimmed = target.trim();
  if (!trimmed) {
    throw new Error("Target must be a non-empty provider or provider/model identifier.");
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) {
    return { key: trimmed, scope: "provider", provider: trimmed };
  }
  const provider = trimmed.slice(0, slashIdx).trim();
  const modelId = trimmed.slice(slashIdx + 1).trim();
  if (!provider || !modelId) {
    throw new Error(`Invalid target "${target}": expected "<provider>" or "<provider>/<model>".`);
  }
  return {
    key: `${provider}/${modelId}`,
    scope: "model",
    provider,
    modelId,
  };
}

export function formatHealthTargetKey(provider: string, modelId?: string): string {
  return modelId ? `${provider}/${modelId}` : provider;
}

export interface RecordFailureInput {
  readonly provider: string;
  readonly modelId?: string;
  readonly scope?: ModelHealthScope;
  readonly kind: Exclude<ModelHealthKind, "manual-pause">;
  readonly reason: string;
  /** Explicit cooldown expiry (epoch ms). Required for quota-exhausted if known; computed otherwise. */
  readonly until?: number;
  readonly resetSource?: ModelHealthResetSource;
  readonly now?: number;
}

export interface RecordFailureResult {
  /** True when the target newly entered cooldown or its cause changed; a failed re-probe is not new. */
  readonly enteredCooldown: boolean;
  /** The active health entry if the failure tripped or updated a cooldown. */
  readonly entry?: ModelHealthEntry;
}

export class ModelHealthRegistry {
  private readonly entries = new Map<string, MutableEntry>();
  /** Sliding failure timestamps per target key for rate-limit / upstream-down circuit tripping. */
  private readonly recentFailures = new Map<string, number[]>();
  private readonly onChange?: (entries: readonly ModelHealthEntry[]) => void;
  private store?: Store;
  private loaded = false;

  constructor(options?: {
    readonly store?: Store;
    readonly onChange?: (entries: readonly ModelHealthEntry[]) => void;
  }) {
    this.store = options?.store;
    this.onChange = options?.onChange;
  }

  attachStore(store: Store | undefined): void {
    this.store = store;
  }

  async loadFromStore(now: number = Date.now()): Promise<void> {
    if (this.loaded || !this.store) return;
    this.loaded = true;
    try {
      const saved = await this.store.kv.get<readonly StoredModelHealthEntry[]>(MODEL_HEALTH_KV_KEY);
      if (!Array.isArray(saved)) return;
      let dirty = false;
      for (const raw of saved) {
        if (!raw || typeof raw.key !== "string" || typeof raw.provider !== "string") {
          dirty = true;
          continue;
        }
        if (raw.kind === "manual-pause") {
          if (raw.until !== undefined && raw.until <= now) {
            dirty = true;
            continue;
          }
        } else if (raw.until !== undefined && raw.until + STALE_EXPIRED_TTL_MS <= now) {
          dirty = true;
          continue;
        }
        if (!this.entries.has(raw.key)) {
          // Entries saved before guessed resets were capped may block until next month.
          const maxUntil =
            raw.kind !== "manual-pause" && raw.resetSource === "heuristic"
              ? now + MAX_HEURISTIC_QUOTA_COOLDOWN_MS
              : Number.POSITIVE_INFINITY;
          if (typeof raw.until === "number" && raw.until > maxUntil) dirty = true;
          this.entries.set(raw.key, {
            key: raw.key,
            scope: raw.scope === "model" && raw.modelId ? "model" : "provider",
            provider: raw.provider,
            ...(raw.modelId ? { modelId: raw.modelId } : {}),
            kind: raw.kind,
            reason: raw.reason ?? "",
            since: typeof raw.since === "number" ? raw.since : now,
            ...(typeof raw.until === "number"
              ? { until: Math.min(raw.until, maxUntil) }
              : {}),
            consecutiveFailures:
              typeof raw.consecutiveFailures === "number" && raw.consecutiveFailures > 0
                ? raw.consecutiveFailures
                : 1,
            ...(raw.resetSource ? { resetSource: raw.resetSource } : {}),
          });
        }
      }
      if (dirty) {
        this.persist();
      }
    } catch {
      // Best-effort hydration; stay functional in memory.
    }
  }

  private persist(): void {
    if (!this.store) return;
    const payload: StoredModelHealthEntry[] = [];
    for (const entry of this.entries.values()) {
      payload.push({
        key: entry.key,
        scope: entry.scope,
        provider: entry.provider,
        ...(entry.modelId ? { modelId: entry.modelId } : {}),
        kind: entry.kind,
        reason: entry.reason,
        since: entry.since,
        ...(entry.until !== undefined ? { until: entry.until } : {}),
        consecutiveFailures: entry.consecutiveFailures,
        ...(entry.resetSource ? { resetSource: entry.resetSource } : {}),
      });
    }
    void this.store.kv.set(MODEL_HEALTH_KV_KEY, payload).catch(() => undefined);
  }

  private emitChange(now: number = Date.now()): void {
    this.persist();
    if (this.onChange) {
      this.onChange(this.list(now));
    }
  }

  private toPublicEntry(entry: MutableEntry, now: number): ModelHealthEntry {
    const probing = entry.probingUntil !== undefined && entry.probingUntil > now;
    let state: ModelHealthState;
    if (entry.kind === "manual-pause") {
      state = "paused";
    } else if (entry.until !== undefined && now >= entry.until) {
      state = "half-open";
    } else {
      state = "cooling";
    }
    return {
      key: entry.key,
      scope: entry.scope,
      provider: entry.provider,
      ...(entry.modelId ? { modelId: entry.modelId } : {}),
      kind: entry.kind,
      state,
      reason: entry.reason,
      since: entry.since,
      ...(entry.until !== undefined ? { until: entry.until } : {}),
      consecutiveFailures: entry.consecutiveFailures,
      ...(entry.resetSource ? { resetSource: entry.resetSource } : {}),
      ...(probing ? { probing: true } : {}),
    };
  }

  private pruneExpired(now: number): boolean {
    let changed = false;
    for (const [key, entry] of this.entries) {
      if (entry.probingUntil !== undefined && entry.probingUntil <= now) {
        entry.probingUntil = undefined;
      }
      if (entry.kind === "manual-pause") {
        if (entry.until !== undefined && entry.until <= now) {
          this.entries.delete(key);
          changed = true;
        }
      } else if (entry.until !== undefined && entry.until + STALE_EXPIRED_TTL_MS <= now) {
        this.entries.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Records a model/provider failure and updates cooldown state according to error kind.
   */
  recordFailure(input: RecordFailureInput): RecordFailureResult {
    const now = input.now ?? Date.now();
    this.pruneExpired(now);

    const scope: ModelHealthScope =
      input.scope === "model" && input.modelId ? "model" : "provider";
    const modelId = scope === "model" ? input.modelId : undefined;
    const key = formatHealthTargetKey(input.provider, modelId);

    const existing = this.entries.get(key);
    // Never overwrite a manual pause with an automatic failure.
    if (existing && existing.kind === "manual-pause") {
      return { enteredCooldown: false, entry: this.toPublicEntry(existing, now) };
    }

    // Transient / short rate-limit errors require consecutive failures within the sliding window,
    // UNLESS the target was already in half-open probe state (in which case re-open immediately).
    const isThresholdKind = input.kind === "rate-limit" || input.kind === "upstream-down";
    const wasHalfOpen =
      existing !== undefined && existing.until !== undefined && now >= existing.until;

    if (isThresholdKind && !wasHalfOpen && !existing) {
      const timestamps = (this.recentFailures.get(key) ?? []).filter(
        (ts) => now - ts <= FAILURE_WINDOW_MS,
      );
      timestamps.push(now);
      this.recentFailures.set(key, timestamps);
      if (timestamps.length < TRANSIENT_TRIP_THRESHOLD) {
        return { enteredCooldown: false };
      }
      this.recentFailures.delete(key);
    }

    const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
    let until = input.until;
    let resetSource = input.resetSource;

    if (until === undefined || until <= now) {
      if (input.kind === "auth-or-region") {
        until = now + AUTH_OR_REGION_COOLDOWN_MS;
        resetSource ??= "heuristic";
      } else if (input.kind === "rate-limit") {
        const idx = Math.min(consecutiveFailures - 1, RATE_LIMIT_COOLDOWN_STEPS_MS.length - 1);
        until = now + RATE_LIMIT_COOLDOWN_STEPS_MS[idx]!;
        resetSource ??= "heuristic";
      } else if (input.kind === "upstream-down") {
        const idx = Math.min(consecutiveFailures - 1, UPSTREAM_COOLDOWN_STEPS_MS.length - 1);
        until = now + UPSTREAM_COOLDOWN_STEPS_MS[idx]!;
        resetSource ??= "heuristic";
      } else {
        // quota-exhausted without explicit until: escalate gently if re-failing after half-open.
        const stepMs = Math.min(4 * 3_600_000, 1_800_000 * 2 ** Math.min(3, consecutiveFailures - 1));
        until = now + stepMs;
        resetSource ??= "heuristic";
      }
    }

    const wasActiveCooling =
      existing !== undefined && existing.until !== undefined && existing.until > now;
    // Quota and sign-in failures exclude each other, and a stated reset beats a guessed one:
    // in both cases the previous expiry no longer applies.
    const supersedes =
      existing !== undefined &&
      (existing.kind !== input.kind
        ? ACCOUNT_FAILURE_KINDS[existing.kind] && ACCOUNT_FAILURE_KINDS[input.kind]
        : existing.resetSource === "heuristic" &&
          (resetSource === "error" || resetSource === "usage"));
    const keepsPreviousUntil =
      wasActiveCooling && !supersedes && existing.until! > until;
    const effectiveUntil = keepsPreviousUntil ? existing.until! : until;
    if (keepsPreviousUntil) resetSource = existing.resetSource;
    const enteredCooldown = existing === undefined || existing.kind !== input.kind;

    const updated: MutableEntry = {
      key,
      scope,
      provider: input.provider,
      ...(modelId ? { modelId } : {}),
      kind: input.kind,
      reason: input.reason,
      since: existing?.since ?? now,
      until: effectiveUntil,
      consecutiveFailures,
      ...(resetSource ? { resetSource } : {}),
      probingUntil: undefined,
    };
    this.entries.set(key, updated);
    this.emitChange(now);
    return {
      enteredCooldown,
      entry: this.toPublicEntry(updated, now),
    };
  }

  /**
   * Manually pauses a provider or `provider/model` for `durationMs` (or indefinitely if omitted).
   */
  pause(input: {
    readonly target: string;
    readonly durationMs?: number;
    readonly reason?: string;
    readonly now?: number;
  }): ModelHealthEntry {
    const now = input.now ?? Date.now();
    this.pruneExpired(now);
    const parsed = parseModelHealthTarget(input.target);
    const until =
      typeof input.durationMs === "number" &&
      Number.isFinite(input.durationMs) &&
      input.durationMs > 0
        ? now + Math.ceil(input.durationMs)
        : undefined;
    const entry: MutableEntry = {
      key: parsed.key,
      scope: parsed.scope,
      provider: parsed.provider,
      ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
      kind: "manual-pause",
      reason: input.reason?.trim() || "Manually paused",
      since: now,
      ...(until !== undefined ? { until } : {}),
      consecutiveFailures: 0,
      resetSource: "manual",
    };
    this.entries.set(parsed.key, entry);
    this.recentFailures.delete(parsed.key);
    this.emitChange(now);
    return this.toPublicEntry(entry, now);
  }

  /**
   * Clears a specific target (`provider` or `provider/model`), or all entries when `target` is omitted.
   * Clearing a `provider` target also clears any `provider/*` model-scoped entries under it.
   */
  clear(target?: string, now: number = Date.now()): number {
    this.pruneExpired(now);
    if (!target || !target.trim()) {
      const count = this.entries.size;
      if (count === 0) return 0;
      this.entries.clear();
      this.recentFailures.clear();
      this.emitChange(now);
      return count;
    }
    const parsed = parseModelHealthTarget(target);
    let removed = 0;
    if (parsed.scope === "provider") {
      for (const [key, entry] of this.entries) {
        if (entry.provider === parsed.provider) {
          this.entries.delete(key);
          this.recentFailures.delete(key);
          removed++;
        }
      }
    } else if (this.entries.delete(parsed.key)) {
      this.recentFailures.delete(parsed.key);
      removed = 1;
    }
    if (removed > 0) {
      this.emitChange(now);
    }
    return removed;
  }

  /**
   * Clears automatic cooldowns for `provider` matching `kinds` (never clears `manual-pause`).
   */
  clearProviderAutoCooldowns(
    provider: string,
    kinds?: readonly Exclude<ModelHealthKind, "manual-pause">[],
    now: number = Date.now(),
  ): number {
    this.pruneExpired(now);
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.provider !== provider || entry.kind === "manual-pause") continue;
      if (kinds && !kinds.includes(entry.kind)) continue;
      this.entries.delete(key);
      this.recentFailures.delete(key);
      removed++;
    }
    if (removed > 0) {
      this.emitChange(now);
    }
    return removed;
  }

  /**
   * Records a successful response on `(provider, modelId)` and clears any automatic cooldown
   * or half-open probe for both the model and its provider (preserves `manual-pause`).
   */
  recordSuccess(provider: string, modelId?: string, now: number = Date.now()): boolean {
    let changed = false;
    const keys = modelId ? [formatHealthTargetKey(provider, modelId), provider] : [provider];
    for (const key of keys) {
      this.recentFailures.delete(key);
      const entry = this.entries.get(key);
      if (entry && entry.kind !== "manual-pause") {
        this.entries.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.emitChange(now);
    }
    return changed;
  }

  /**
   * Reconciles `model.usage` telemetry with active `quota-exhausted` entries for `provider`:
   * - If usage windows report remaining capacity (> 0%) and none are exhausted, clears `quota-exhausted`.
   * - If a window is exhausted with an explicit `resetsAt`, refines existing `quota-exhausted` until.
   *
   * A report fetched for `modelId` only speaks for that model: a gateway's
   * sibling route reporting healthy usage must not clear another route's quota entry.
   * Provider-scoped entries follow a model report only when the id is not a gateway route
   * (`group/x`), whose upstream account is separate from the provider's.
   */
  reconcileUsage(
    provider: string,
    report: ModelUsageReport | null | undefined,
    now: number = Date.now(),
    modelId?: string,
  ): boolean {
    if (!report?.windows?.length) return false;
    this.pruneExpired(now);

    const modelKey = modelId ? formatHealthTargetKey(provider, modelId) : undefined;
    const includeProviderScope = !modelId || !modelId.includes("/");
    const quotaEntries = [...this.entries.values()].filter(
      (e) =>
        e.provider === provider &&
        e.kind === "quota-exhausted" &&
        (!modelKey ||
          e.key === modelKey ||
          (includeProviderScope && e.scope === "provider")),
    );
    if (quotaEntries.length === 0) return false;

    const primaryWindows = report.windows.filter((w) => !w.aside);
    const windows = primaryWindows.length > 0 ? primaryWindows : report.windows;
    const exhaustedWindows = windows.filter(
      (w) =>
        w.status === "exhausted" ||
        w.usedPercent >= 100 ||
        (w.remainingPercent !== undefined && w.remainingPercent <= 0),
    );

    let changed = false;
    if (exhaustedWindows.length === 0) {
      // Usage telemetry confirms quota is available again (e.g. reset credit applied or window rolled).
      for (const entry of quotaEntries) {
        this.entries.delete(entry.key);
        changed = true;
      }
    } else {
      const earliestResetAt = exhaustedWindows
        .map((w) => w.resetsAt)
        .filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > now)
        .sort((a, b) => a - b)[0];
      if (earliestResetAt !== undefined) {
        for (const entry of quotaEntries) {
          // Usage reset telemetry: a half-open entry whose error hint has already
          // lapsed must re-cool to the real reset, and a later usage reset overrides a short hint.
          const preferUsage =
            entry.resetSource !== "error" ||
            entry.until === undefined ||
            entry.until <= now ||
            earliestResetAt > entry.until;
          if (
            preferUsage &&
            (entry.until !== earliestResetAt || entry.resetSource !== "usage")
          ) {
            entry.until = earliestResetAt;
            entry.resetSource = "usage";
            changed = true;
          }
        }
      }
    }

    if (changed) {
      this.emitChange(now);
    }
    return changed;
  }

  /**
   * Pure read-only lookup for `(provider, modelId?)`.
   * Checks exact `provider/model` first, then `provider`.
   */
  inspect(provider: string, modelId?: string, now: number = Date.now()): ModelHealthEntry | undefined {
    const pruned = this.pruneExpired(now);
    if (pruned) this.emitChange(now);

    const modelEntry = modelId ? this.entries.get(formatHealthTargetKey(provider, modelId)) : undefined;
    const providerEntry = this.entries.get(provider);

    if (!modelEntry && !providerEntry) return undefined;
    if (modelEntry && !providerEntry) return this.toPublicEntry(modelEntry, now);
    if (!modelEntry && providerEntry) return this.toPublicEntry(providerEntry, now);

    // Both exist: prefer actively blocking entry (paused > cooling > half-open).
    const mPub = this.toPublicEntry(modelEntry!, now);
    const pPub = this.toPublicEntry(providerEntry!, now);
    const rank = (s: ModelHealthState): number =>
      s === "paused" ? 3 : s === "cooling" ? 2 : 1;
    return rank(pPub.state) > rank(mPub.state) ? pPub : mPub;
  }

  /**
   * Returns true if automatic dispatch/fallback should skip `(provider, modelId?)`:
   * - `paused`: always blocked
   * - `cooling`: blocked while `now < until`
   * - `half-open`: blocked ONLY if another probe is already in flight
   */
  isBlocked(provider: string, modelId?: string, now: number = Date.now()): boolean {
    const entry = this.inspect(provider, modelId, now);
    if (!entry) return false;
    if (entry.state === "paused" || entry.state === "cooling") return true;
    return Boolean(entry.probing);
  }

  /**
   * Claims the single half-open probe slot if `(provider, modelId?)` is currently half-open
   * and not already being probed. Returns true when a probe lease was acquired.
   */
  acquireProbeIfHalfOpen(provider: string, modelId?: string, now: number = Date.now()): boolean {
    this.pruneExpired(now);
    const keys = modelId ? [formatHealthTargetKey(provider, modelId), provider] : [provider];
    let acquired = false;
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry || entry.kind === "manual-pause") continue;
      if (entry.until !== undefined && now >= entry.until) {
        if (entry.probingUntil !== undefined && entry.probingUntil > now) {
          return false;
        }
        entry.probingUntil = now + PROBE_LEASE_MS;
        acquired = true;
      }
    }
    return acquired;
  }

  /** Releases an in-flight probe lease (e.g. if a turn was aborted before getting a response). */
  releaseProbe(provider: string, modelId?: string): void {
    const keys = modelId ? [formatHealthTargetKey(provider, modelId), provider] : [provider];
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry) entry.probingUntil = undefined;
    }
  }

  /** Lists all active health entries sorted by newest first. */
  list(now: number = Date.now()): readonly ModelHealthEntry[] {
    const pruned = this.pruneExpired(now);
    if (pruned) this.persist();
    return [...this.entries.values()]
      .map((e) => this.toPublicEntry(e, now))
      .sort((a, b) => b.since - a.since);
  }
}
