import type { Kernel, Unsubscribe } from "@mira/kernel";
import {
  STATUS_CONTRIBUTION_POINT,
  type PowerChangeReason,
  type PowerConfig,
  type PowerConfigPatch,
  type PowerState,
  type PowerStatusSnapshot,
  type StatusItem,
  type StatusItemContributor,
} from "@mira/ui-api";
import { AppError } from "../errors.ts";
import { MEMORY_FLUSH_STATE_TOPIC, type MemoryService } from "../memory-service.ts";
import {
  DEFAULT_POWER_GRACE_SECONDS,
  DEFAULT_POWER_KEEP_RUNNING,
  DEFAULT_POWER_MAX_HOLD_MINUTES,
  DEFAULT_POWER_PREVENT_SLEEP,
  MAX_POWER_GRACE_SECONDS,
  MAX_POWER_MAX_HOLD_MINUTES,
  MIN_POWER_GRACE_SECONDS,
  MIN_POWER_MAX_HOLD_MINUTES,
  type MiraConfigStore,
  type StoredPowerConfig,
} from "../mira-config.ts";
import {
  SESSION_ACTIVITY_TOPIC,
  SESSION_QUEUE_UPDATED_TOPIC,
  SESSION_UPDATED_TOPIC,
  type SessionService,
} from "../session-service.ts";
import { createPlatformSleepInhibitor, type SleepInhibitor } from "./inhibitor.ts";

export const POWER_CHANGED_TOPIC = "power.changed";
export const RUNTIME_BACKGROUND_ACTIVITY_TOPIC = "runtime.background_activity";
export const POWER_STATUS_ITEM_ID = "power.sleep";

export interface PowerClock {
  readonly now: () => number;
  readonly setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface PowerServiceOptions {
  readonly sessions?: SessionService;
  readonly memory?: MemoryService;
  readonly configStore?: MiraConfigStore;
  readonly inhibitor?: SleepInhibitor;
  readonly clock?: PowerClock;
  readonly warn?: (message: string) => void;
}

function formatDurationShort(totalSeconds: number): string {
  const secs = Math.max(0, Math.ceil(totalSeconds));
  if (secs < 60) {
    return `${secs}s`;
  }
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

function resolveEffectivePowerConfig(stored?: StoredPowerConfig): PowerConfig {
  const keepRunning =
    typeof stored?.keepRunning === "boolean"
      ? stored.keepRunning
      : DEFAULT_POWER_KEEP_RUNNING;
  const preventSleep =
    typeof stored?.preventSleep === "boolean"
      ? stored.preventSleep
      : DEFAULT_POWER_PREVENT_SLEEP;
  const graceSeconds =
    typeof stored?.graceSeconds === "number" &&
    Number.isInteger(stored.graceSeconds) &&
    stored.graceSeconds >= MIN_POWER_GRACE_SECONDS &&
    stored.graceSeconds <= MAX_POWER_GRACE_SECONDS
      ? stored.graceSeconds
      : DEFAULT_POWER_GRACE_SECONDS;
  const maxHoldMinutes =
    typeof stored?.maxHoldMinutes === "number" &&
    Number.isInteger(stored.maxHoldMinutes) &&
    stored.maxHoldMinutes >= MIN_POWER_MAX_HOLD_MINUTES &&
    stored.maxHoldMinutes <= MAX_POWER_MAX_HOLD_MINUTES
      ? stored.maxHoldMinutes
      : DEFAULT_POWER_MAX_HOLD_MINUTES;

  return {
    keepRunning,
    preventSleep,
    graceSeconds,
    maxHoldMinutes,
  };
}

export class PowerService {
  private readonly kernel: Kernel;
  private readonly explicitSessions?: SessionService;
  private readonly explicitMemory?: MemoryService;
  private readonly explicitConfigStore?: MiraConfigStore;
  private readonly inhibitor: SleepInhibitor;
  private readonly clock: PowerClock;
  private readonly warn: (msg: string) => void;

  private config: PowerConfig;
  private state: PowerState = "idle";
  private assertionHeld = false;
  private holdStartedAt?: number;
  private graceStartedAt?: number;
  private graceEndsAt?: number;
  private maxHoldExhausted = false;
  private lastReason: PowerChangeReason = "init";
  private disposed = false;
  private emittingConfigUpdate = false;

  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private assertionOp: Promise<void> = Promise.resolve();

  private readonly backgroundActivities = new Map<string, number>();
  private readonly unsubs: Unsubscribe[] = [];
  private removeStatusContribution?: Unsubscribe;

  constructor(kernel: Kernel, options: PowerServiceOptions = {}) {
    this.kernel = kernel;
    this.explicitSessions = options.sessions;
    this.explicitMemory = options.memory;
    this.explicitConfigStore = options.configStore;
    this.inhibitor = options.inhibitor ?? createPlatformSleepInhibitor();
    this.clock = options.clock ?? {
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h),
    };
    this.warn = options.warn ?? ((msg) => console.warn(msg));

    this.config = resolveEffectivePowerConfig(this.getConfigStore()?.read().power);

    if (!kernel.services.has("power")) {
      kernel.services.register("power", this, "core");
    }

    this.bindEvents();
    this.registerStatusContributor();
    this.evaluate();
  }

  private getConfigStore(): MiraConfigStore | undefined {
    return (
      this.explicitConfigStore ??
      this.kernel.services.tryGet<MiraConfigStore>("mira.config.store")
    );
  }

  private getSessions(): SessionService | undefined {
    return (
      this.explicitSessions ??
      this.kernel.services.tryGet<SessionService>("sessions")
    );
  }

  private getMemory(): MemoryService | undefined {
    return (
      this.explicitMemory ??
      this.kernel.services.tryGet<MemoryService>("memory")
    );
  }

  private registerStatusContributor(): void {
    const contributor: StatusItemContributor = {
      id: POWER_STATUS_ITEM_ID,
      provide: (): StatusItem | null => {
        const snap = this.getStatus();
        if (snap.state === "idle") {
          return null;
        }
        if (snap.state === "grace") {
          const remaining = formatDurationShort(snap.graceRemainingSeconds);
          return {
            id: POWER_STATUS_ITEM_ID,
            group: "left",
            priority: 50,
            icon: "coffee",
            text: `Preventing sleep (${remaining})`,
            tooltip: `Keeping system awake for ${remaining} after tasks finished`,
            command: { id: "power.get" },
          };
        }
        return {
          id: POWER_STATUS_ITEM_ID,
          group: "left",
          priority: 50,
          icon: "coffee",
          text: "Preventing sleep",
          tooltip: "Keeping system awake while tasks are running",
          command: { id: "power.get" },
        };
      },
    };
    this.removeStatusContribution = this.kernel.contributions.add(
      STATUS_CONTRIBUTION_POINT,
      contributor,
      "core:power",
    );
  }

  private bindEvents(): void {
    this.unsubs.push(
      this.kernel.events.on(SESSION_UPDATED_TOPIC, () => {
        this.evaluate();
      }),
    );
    this.unsubs.push(
      this.kernel.events.on(SESSION_QUEUE_UPDATED_TOPIC, () => {
        this.evaluate();
      }),
    );
    this.unsubs.push(
      this.kernel.events.on(SESSION_ACTIVITY_TOPIC, () => {
        this.evaluate();
      }),
    );
    this.unsubs.push(
      this.kernel.events.on(MEMORY_FLUSH_STATE_TOPIC, () => {
        this.evaluate();
      }),
    );
    this.unsubs.push(
      this.kernel.events.on(RUNTIME_BACKGROUND_ACTIVITY_TOPIC, (raw) => {
        const payload = raw as
          | { readonly sourceId?: unknown; readonly activeCount?: unknown }
          | undefined;
        if (
          payload &&
          typeof payload.sourceId === "string" &&
          payload.sourceId.trim().length > 0 &&
          typeof payload.activeCount === "number" &&
          Number.isFinite(payload.activeCount)
        ) {
          this.setBackgroundActivity(payload.sourceId, payload.activeCount);
        }
      }),
    );
    this.unsubs.push(
      this.kernel.events.on("config.updated", (raw) => {
        if (this.emittingConfigUpdate) {
          return;
        }
        const payload = raw as { readonly key?: string } | undefined;
        if (payload?.key === "power") {
          const store = this.getConfigStore();
          if (!store) {
            return;
          }
          const fresh = resolveEffectivePowerConfig(store.read().power);
          this.applyConfigChange(fresh, false);
        }
      }),
    );
    this.unsubs.push(
      this.kernel.events.on("unattended.changed", () => {
        this.evaluate();
      }),
    );
    this.unsubs.push(
      this.kernel.events.on("autopilot.updated", () => {
        this.evaluate();
      }),
    );
    this.unsubs.push(
      this.kernel.events.on("config.layered.updated", () => {
        this.evaluate();
      }),
    );
  }

  private isUnattendedPreventingSleep(): boolean {
    const unattended = this.kernel.services.tryGet<{
      shouldPreventSleep?(): boolean;
    }>("unattended");
    return unattended?.shouldPreventSleep?.() === true;
  }

  private hasActiveAutopilot(): boolean {
    const autopilot = this.kernel.services.tryGet<{
      hasActiveRuns?(): boolean;
    }>("autopilot");
    return autopilot?.hasActiveRuns?.() === true;
  }

  /**
   * Reports running subagents or background jobs from any runtime or plugin
   * without branching on runtime id.
   */
  setBackgroundActivity(sourceId: string, activeCount: number): void {
    const key = sourceId.trim();
    if (!key) {
      return;
    }
    const normalized = Math.max(0, Math.floor(activeCount));
    if (normalized === 0) {
      this.backgroundActivities.delete(key);
    } else {
      this.backgroundActivities.set(key, normalized);
    }
    this.evaluate();
  }

  /** Returns `true` when Core currently has any active work. */
  isBusy(): boolean {
    if (this.getSessions()?.hasBusySessions()) {
      return true;
    }
    if (this.getMemory()?.isFlushing()) {
      return true;
    }
    if (this.hasActiveAutopilot()) {
      return true;
    }
    for (const count of this.backgroundActivities.values()) {
      if (count > 0) {
        return true;
      }
    }
    return false;
  }

  getConfig(): PowerConfig {
    return { ...this.config };
  }

  getStatus(): PowerStatusSnapshot {
    const now = this.clock.now();
    const graceRemainingSeconds =
      this.state === "grace" && this.graceEndsAt !== undefined
        ? Math.max(0, Math.ceil((this.graceEndsAt - now) / 1000))
        : 0;
    const heldSeconds =
      this.state !== "idle" && this.holdStartedAt !== undefined
        ? Math.max(0, Math.floor((now - this.holdStartedAt) / 1000))
        : 0;

    return {
      config: { ...this.config },
      state: this.state,
      graceRemainingSeconds,
      heldSeconds,
      ...(this.state === "grace" && this.graceEndsAt !== undefined
        ? { graceEndsAt: this.graceEndsAt }
        : {}),
      ...(this.state !== "idle" && this.holdStartedAt !== undefined
        ? { holdStartedAt: this.holdStartedAt }
        : {}),
      supported: this.inhibitor.supported,
      ...(this.inhibitor.unsupportedReason
        ? { unsupportedReason: this.inhibitor.unsupportedReason }
        : {}),
      maxHoldReached: this.maxHoldExhausted,
      reason: this.lastReason,
      updatedAt: now,
    };
  }

  /** Wait for any in-flight acquire/release promise (useful for tests & shutdown). */
  async flush(): Promise<void> {
    await this.assertionOp;
  }

  async updateConfig(patch: PowerConfigPatch): Promise<PowerStatusSnapshot> {
    if (
      patch.keepRunning !== undefined &&
      typeof patch.keepRunning !== "boolean"
    ) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32004,
        'Parameter "keepRunning" must be a boolean',
      );
    }
    if (
      patch.preventSleep !== undefined &&
      typeof patch.preventSleep !== "boolean"
    ) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32004,
        'Parameter "preventSleep" must be a boolean',
      );
    }
    if (patch.graceSeconds !== undefined) {
      if (
        typeof patch.graceSeconds !== "number" ||
        !Number.isInteger(patch.graceSeconds) ||
        patch.graceSeconds < MIN_POWER_GRACE_SECONDS ||
        patch.graceSeconds > MAX_POWER_GRACE_SECONDS
      ) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32004,
          `Parameter "graceSeconds" must be an integer between ${MIN_POWER_GRACE_SECONDS} and ${MAX_POWER_GRACE_SECONDS}`,
        );
      }
    }
    if (patch.maxHoldMinutes !== undefined) {
      if (
        typeof patch.maxHoldMinutes !== "number" ||
        !Number.isInteger(patch.maxHoldMinutes) ||
        patch.maxHoldMinutes < MIN_POWER_MAX_HOLD_MINUTES ||
        patch.maxHoldMinutes > MAX_POWER_MAX_HOLD_MINUTES
      ) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32004,
          `Parameter "maxHoldMinutes" must be an integer between ${MIN_POWER_MAX_HOLD_MINUTES} and ${MAX_POWER_MAX_HOLD_MINUTES}`,
        );
      }
    }

    const next: PowerConfig = {
      keepRunning: patch.keepRunning ?? this.config.keepRunning,
      preventSleep: patch.preventSleep ?? this.config.preventSleep,
      graceSeconds: patch.graceSeconds ?? this.config.graceSeconds,
      maxHoldMinutes: patch.maxHoldMinutes ?? this.config.maxHoldMinutes,
    };

    const store = this.getConfigStore();
    if (store) {
      store.update((cur) => {
        const isAllDefault =
          next.keepRunning === DEFAULT_POWER_KEEP_RUNNING &&
          next.preventSleep === DEFAULT_POWER_PREVENT_SLEEP &&
          next.graceSeconds === DEFAULT_POWER_GRACE_SECONDS &&
          next.maxHoldMinutes === DEFAULT_POWER_MAX_HOLD_MINUTES;
        return {
          ...cur,
          power: isAllDefault ? undefined : next,
        };
      });
    }

    this.applyConfigChange(next, true);
    await this.flush();
    return this.getStatus();
  }

  private applyConfigChange(next: PowerConfig, emitConfigEvent: boolean): void {
    const prev = this.config;
    const changed =
      prev.keepRunning !== next.keepRunning ||
      prev.preventSleep !== next.preventSleep ||
      prev.graceSeconds !== next.graceSeconds ||
      prev.maxHoldMinutes !== next.maxHoldMinutes;

    this.config = next;

    if (emitConfigEvent) {
      this.emittingConfigUpdate = true;
      try {
        this.kernel.events.emit("config.updated", {
          key: "power",
          value: next,
        });
      } finally {
        this.emittingConfigUpdate = false;
      }
    }

    if (!next.preventSleep) {
      this.maxHoldExhausted = false;
      if (this.state !== "idle" || this.assertionHeld) {
        this.transitionToIdle("config");
        return;
      }
      if (changed) {
        this.emitChanged("config");
      }
      return;
    }

    // preventSleep is true: handle hot updates to graceSeconds & maxHoldMinutes
    if (this.state === "grace" && prev.graceSeconds !== next.graceSeconds) {
      this.clearGraceTimer();
      if (next.graceSeconds === 0) {
        this.transitionToIdle("config");
        return;
      }
      const now = this.clock.now();
      const base = this.graceStartedAt ?? now;
      const newEndsAt = base + next.graceSeconds * 1000;
      if (newEndsAt <= now) {
        this.transitionToIdle("grace-expired");
        return;
      }
      this.graceEndsAt = newEndsAt;
      this.graceTimer = this.clock.setTimeout(() => {
        this.onGraceExpired();
      }, newEndsAt - now);
    }

    if (
      this.state !== "idle" &&
      prev.maxHoldMinutes !== next.maxHoldMinutes &&
      this.holdStartedAt !== undefined
    ) {
      this.clearMaxHoldTimer();
      const now = this.clock.now();
      const newMaxEnd = this.holdStartedAt + next.maxHoldMinutes * 60_000;
      if (newMaxEnd <= now) {
        this.onMaxHoldExpired();
        return;
      }
      this.maxHoldTimer = this.clock.setTimeout(() => {
        this.onMaxHoldExpired();
      }, newMaxEnd - now);
    }

    // If preventSleep was just enabled while already busy, evaluate() will transition to holding.
    const stateBeforeEval = this.state;
    this.evaluate();
    if (changed && this.state === stateBeforeEval) {
      this.emitChanged("config");
    }
  }

  evaluate(): void {
    if (this.disposed) {
      return;
    }
    const busy = this.isBusy();

    // Once all tasks become idle, clear maxHoldExhausted so future work can acquire again.
    if (!busy && this.maxHoldExhausted) {
      this.maxHoldExhausted = false;
    }

    const effectivePreventSleep =
      this.config.preventSleep || this.isUnattendedPreventingSleep();

    if (!effectivePreventSleep) {
      if (this.state !== "idle" || this.assertionHeld) {
        this.transitionToIdle("config");
      }
      return;
    }

    if (!this.inhibitor.supported) {
      if (this.state !== "idle") {
        this.transitionToIdle("unsupported");
      }
      return;
    }

    if (busy) {
      if (this.state === "idle") {
        if (this.maxHoldExhausted) {
          return;
        }
        this.enterHolding();
      } else if (this.state === "grace") {
        // Cancel grace countdown and return to holding, REUSING existing assertion!
        this.clearGraceTimer();
        this.graceStartedAt = undefined;
        this.graceEndsAt = undefined;
        this.state = "holding";
        this.emitChanged("busy");
      }
      return;
    }

    // Not busy
    if (this.state === "holding") {
      if (this.config.graceSeconds <= 0) {
        this.transitionToIdle("idle");
      } else {
        this.enterGrace();
      }
    }
  }

  private enterHolding(): void {
    const now = this.clock.now();
    this.clearGraceTimer();
    this.clearMaxHoldTimer();
    this.state = "holding";
    this.holdStartedAt = now;
    this.graceStartedAt = undefined;
    this.graceEndsAt = undefined;

    const maxHoldMs = this.config.maxHoldMinutes * 60_000;
    this.maxHoldTimer = this.clock.setTimeout(() => {
      this.onMaxHoldExpired();
    }, maxHoldMs);

    this.enqueueAcquire();
    this.emitChanged("busy");
  }

  private enterGrace(): void {
    const now = this.clock.now();
    const graceMs = this.config.graceSeconds * 1000;
    this.clearGraceTimer();
    this.state = "grace";
    this.graceStartedAt = now;
    this.graceEndsAt = now + graceMs;

    this.graceTimer = this.clock.setTimeout(() => {
      this.onGraceExpired();
    }, graceMs);

    this.emitChanged("grace");
  }

  private onGraceExpired(): void {
    this.graceTimer = null;
    if (this.disposed || this.state !== "grace") {
      return;
    }
    this.transitionToIdle("grace-expired");
  }

  private onMaxHoldExpired(): void {
    this.maxHoldTimer = null;
    if (this.disposed || this.state === "idle") {
      return;
    }
    this.clearGraceTimer();
    this.state = "idle";
    this.holdStartedAt = undefined;
    this.graceStartedAt = undefined;
    this.graceEndsAt = undefined;
    if (this.isBusy()) {
      this.maxHoldExhausted = true;
    }
    this.enqueueRelease();
    this.emitChanged("max-hold");
  }

  private transitionToIdle(reason: PowerChangeReason): void {
    this.clearGraceTimer();
    this.clearMaxHoldTimer();
    this.state = "idle";
    this.holdStartedAt = undefined;
    this.graceStartedAt = undefined;
    this.graceEndsAt = undefined;
    this.enqueueRelease();
    this.emitChanged(reason);
  }

  private enqueueAcquire(): void {
    if (this.assertionHeld) {
      return;
    }
    this.assertionHeld = true;
    this.assertionOp = this.assertionOp
      .then(async () => {
        if (this.disposed || this.state === "idle") {
          this.assertionHeld = false;
          return;
        }
        try {
          await this.inhibitor.acquire("Mira is running active tasks");
        } catch (err: unknown) {
          this.warn(
            `[power] Sleep inhibitor acquire failed (fail open): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          this.assertionHeld = false;
          if (!this.disposed && (this.state as PowerState) !== "idle") {
            this.clearGraceTimer();
            this.clearMaxHoldTimer();
            this.state = "idle";
            this.holdStartedAt = undefined;
            this.graceStartedAt = undefined;
            this.graceEndsAt = undefined;
            this.emitChanged("unsupported");
          }
          return;
        }

        if (!this.inhibitor.supported) {
          this.assertionHeld = false;
          if (!this.disposed && (this.state as PowerState) !== "idle") {
            this.clearGraceTimer();
            this.clearMaxHoldTimer();
            this.state = "idle";
            this.holdStartedAt = undefined;
            this.graceStartedAt = undefined;
            this.graceEndsAt = undefined;
            this.emitChanged("unsupported");
          }
        }
      })
      .catch(() => {
        // Keep promise chain healthy (fail open).
      });
  }

  private enqueueRelease(): void {
    if (!this.assertionHeld) {
      return;
    }
    this.assertionHeld = false;
    this.assertionOp = this.assertionOp
      .then(async () => {
        try {
          await this.inhibitor.release();
        } catch (err: unknown) {
          this.warn(
            `[power] Sleep inhibitor release failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      })
      .catch(() => {
        // Keep promise chain healthy.
      });
  }

  private clearGraceTimer(): void {
    if (this.graceTimer !== null) {
      this.clock.clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  private clearMaxHoldTimer(): void {
    if (this.maxHoldTimer !== null) {
      this.clock.clearTimeout(this.maxHoldTimer);
      this.maxHoldTimer = null;
    }
  }

  private emitChanged(reason: PowerChangeReason): void {
    this.lastReason = reason;
    if (this.disposed) {
      return;
    }
    this.kernel.events.emit(POWER_CHANGED_TOPIC, this.getStatus());
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
    this.removeStatusContribution?.();
    this.removeStatusContribution = undefined;
    this.clearGraceTimer();
    this.clearMaxHoldTimer();
    this.state = "idle";
    this.holdStartedAt = undefined;
    this.graceStartedAt = undefined;
    this.graceEndsAt = undefined;
    this.enqueueRelease();
    await this.assertionOp;
  }
}
