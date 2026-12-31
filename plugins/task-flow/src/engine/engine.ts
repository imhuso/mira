import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import {
  FLOW_CONDITION_POINT,
  FLOW_TRIGGER_POINT,
  type FlowChangedEvent,
  type FlowConditionContribution,
  type FlowConditionResult,
  type FlowListFilter,
  type FlowOccurrence,
  type FlowRuleDetail,
  type FlowRuleInput,
  type FlowRuleView,
  type FlowService,
  type FlowTriggerContribution,
} from "@mira/flow-api";
import { validateAgainstSchema } from "./schema.ts";
import {
  appendLog,
  isActiveStatus,
  isFinishedStatus,
  isKeyHandled,
  listAllRules,
  loadHandled,
  loadLog,
  loadRecentRuns,
  loadRule,
  pruneFinishedRules,
  recordHandledKeys,
  recordRecentRun,
  saveRule,
} from "./store.ts";
import { renderTemplateArgs } from "./template.ts";
import {
  RULE_KEY_PREFIX,
  toRuleView,
  type EngineCommandMetadata,
  type EngineNotice,
  type FlowEngineOptions,
  type FlowReasonCode,
  type PersistedFlowRule,
  type PersistedRunState,
  type QueuedOccurrence,
} from "./types.ts";

const DEFAULT_CHECK_INTERVAL_MS = 60_000;
const DEFAULT_DRAIN_RETRY_MS = 5_000;
const DEFAULT_EVALUATION_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BACKOFF_MS: readonly number[] = [30_000, 120_000];
const DEFAULT_MAX_LOG_ENTRIES = 200;
const DEFAULT_MAX_FINISHED_RULES = 200;
const DEFAULT_MAX_HANDLED_KEYS = 500;
const DEFAULT_MAX_PENDING = 100;
const DEFAULT_SCAN_OVERLAP_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RATE_LIMIT_MAX_RUNS = 10;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_RECENT_RUN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RECENT_RUNS = 1000;

interface CausalContext {
  readonly ruleId: string;
  readonly chain: readonly string[];
}

interface ActionCheckResult {
  readonly ok: boolean;
  readonly missing?: boolean;
  readonly reason?: string;
}

interface ConditionEvalOutcome {
  readonly result: FlowConditionResult;
  readonly isTransientError: boolean;
  readonly reasonCode?: FlowReasonCode;
}

interface HeldOccurrence {
  readonly queued: QueuedOccurrence;
  readonly result: FlowConditionResult;
  readonly isTransientError: boolean;
  readonly reasonCode?: FlowReasonCode;
}

class RuleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleValidationError";
  }
}

function normalizeCwd(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  let end = cwd.length;
  while (end > 0 && cwd.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === 0 ? cwd : cwd.slice(0, end);
}

function extractConditionParams(
  entry: { readonly type: string } & Record<string, unknown>,
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (k === "type") continue;
    Object.defineProperty(params, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return params;
}

function extractActionFailure(
  result: unknown,
): { readonly summary: string; readonly detail: string } | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return undefined;
  }
  const r = result as Record<string, unknown>;
  if (r.ok === false) {
    const skipReason =
      typeof r.skipReason === "string" && r.skipReason.trim()
        ? r.skipReason.trim()
        : undefined;
    const message =
      typeof r.message === "string" && r.message.trim()
        ? r.message.trim()
        : typeof r.error === "string" && r.error.trim()
          ? r.error.trim()
          : undefined;
    if (r.skipped === true) {
      const summary =
        skipReason && message
          ? `Skipped (${skipReason}): ${message}`
          : skipReason
            ? `Skipped (${skipReason})`
            : message
              ? `Skipped: ${message}`
              : "Action skipped";
      return {
        summary,
        detail: message ?? skipReason ?? "Action skipped",
      };
    }
    const detail = message ?? "Action returned ok: false";
    return { summary: detail, detail };
  }
  return undefined;
}

function uniqueStrings(items: readonly string[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item && !out.includes(item)) {
      out.push(item);
    }
  }
  return out;
}

function hasIntersection(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const set = new Set(a);
  return b.some((item) => set.has(item));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function withAbortTimeout<T>(
  timeoutMs: number,
  label: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class FlowEngine implements FlowService {
  private readonly opts: FlowEngineOptions;
  private readonly now: () => number;
  private readonly checkIntervalMs: number;
  private readonly drainRetryMs: number;
  private readonly evaluationTimeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryBackoffMs: readonly number[];
  private readonly maxLogEntries: number;
  private readonly maxFinishedRules: number;
  private readonly maxHandledKeys: number;
  private readonly maxPending: number;
  private readonly scanOverlapMs: number;
  private readonly rateLimitMaxRuns: number;
  private readonly rateLimitWindowMs: number;
  private readonly recentRunTtlMs: number;
  private readonly maxRecentRuns: number;
  private readonly headless: boolean;

  private readonly causalStorage = new AsyncLocalStorage<CausalContext>();
  private readonly ruleLocks = new Map<string, Promise<void>>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private periodicStop?: () => void;
  private contribUnsub?: () => void;
  private contribCoalesceTimer?: ReturnType<typeof setTimeout>;
  private drainRetryTimer?: ReturnType<typeof setTimeout>;
  private needsRecovery = false;
  private needsStartupCatchUp = false;
  private needsContribCatchUp = false;
  private contribSyncInFlight = false;
  private contribSyncPending = false;
  private startPromise?: Promise<void>;
  private started = false;
  private disposed = false;

  constructor(options: FlowEngineOptions) {
    this.opts = options;
    this.now = options.clock ? () => options.clock!.now() : () => Date.now();
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.drainRetryMs = options.drainRetryMs ?? DEFAULT_DRAIN_RETRY_MS;
    this.evaluationTimeoutMs =
      options.evaluationTimeoutMs ?? DEFAULT_EVALUATION_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
    this.maxLogEntries = options.maxLogEntries ?? DEFAULT_MAX_LOG_ENTRIES;
    this.maxFinishedRules = options.maxFinishedRules ?? DEFAULT_MAX_FINISHED_RULES;
    this.maxHandledKeys = options.maxHandledKeys ?? DEFAULT_MAX_HANDLED_KEYS;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.scanOverlapMs = options.scanOverlapMs ?? DEFAULT_SCAN_OVERLAP_MS;
    this.rateLimitMaxRuns = options.rateLimitMaxRuns ?? DEFAULT_RATE_LIMIT_MAX_RUNS;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    this.recentRunTtlMs = options.recentRunTtlMs ?? DEFAULT_RECENT_RUN_TTL_MS;
    this.maxRecentRuns = options.maxRecentRuns ?? DEFAULT_MAX_RECENT_RUNS;
    this.headless = options.headless === true;
  }

  private isDraining(): boolean {
    return this.opts.isDraining?.() === true;
  }

  private reportError(err: unknown): void {
    if (this.opts.onError) {
      try {
        this.opts.onError(err);
      } catch {
        // Never allow error reporter to throw.
      }
      return;
    }
    console.warn("[task-flow]", errorMessage(err));
  }

  start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.startPromise) {
      this.startPromise = this.runStart().catch((err) => {
        this.startPromise = undefined;
        throw err;
      });
    }
    return this.startPromise;
  }

  private async runStart(): Promise<void> {
    if (this.headless) {
      this.started = true;
      return;
    }

    if (!this.isDraining()) {
      await this.recoverInterruptedRules();
    } else {
      this.needsRecovery = true;
    }

    if (this.opts.onContributionsChange && !this.contribUnsub) {
      this.contribUnsub = this.opts.onContributionsChange((point) => {
        if (this.disposed) return;
        if (
          point === FLOW_TRIGGER_POINT ||
          point === FLOW_CONDITION_POINT ||
          point === "command"
        ) {
          this.scheduleContributionsChanged();
        }
      });
    }

    this.started = true;
    if (!this.isDraining()) {
      if (this.needsRecovery) {
        const recovered = await this.recoverInterruptedRules();
        if (recovered) {
          this.needsRecovery = false;
        }
      }
      if (this.disposed || this.isDraining()) {
        if (!this.disposed) {
          this.needsStartupCatchUp = true;
          this.scheduleDrainCatchUp();
        }
        return;
      }
      await this.syncSubscriptionsAndTimers();
      await this.check();
    } else {
      this.needsStartupCatchUp = true;
      this.scheduleDrainCatchUp();
    }
  }

  private async recoverInterruptedRules(): Promise<boolean> {
    const rules = await listAllRules(this.opts.storage);
    for (const rule of rules) {
      if (this.disposed || this.isDraining()) {
        this.needsRecovery = true;
        return false;
      }
      if (rule.status === "running" || rule.activeRun?.state === "dispatching") {
        try {
          await this.withRuleLock(rule.id, () => this.recoverInterruptedRule(rule.id));
        } catch (err) {
          this.reportError(err);
        }
      }
    }
    return true;
  }

  private scheduleDrainCatchUp(): void {
    if (this.disposed || this.headless || this.drainRetryTimer !== undefined) return;
    this.drainRetryTimer = setTimeout(() => {
      this.drainRetryTimer = undefined;
      if (this.disposed || this.headless) return;
      if (this.isDraining()) {
        this.scheduleDrainCatchUp();
        return;
      }
      void this.runDeferredDrainWork().catch((err) => {
        this.reportError(err);
        if (!this.disposed && !this.headless) {
          this.scheduleDrainCatchUp();
        }
      });
    }, this.drainRetryMs);
    this.drainRetryTimer.unref?.();
  }

  private async runDeferredDrainWork(): Promise<void> {
    if (this.disposed || this.headless || this.isDraining()) {
      if (
        !this.disposed &&
        !this.headless &&
        (this.needsRecovery || this.needsStartupCatchUp || this.needsContribCatchUp)
      ) {
        this.scheduleDrainCatchUp();
      }
      return;
    }
    try {
      if (this.needsRecovery) {
        const recovered = await this.recoverInterruptedRules();
        if (recovered) {
          this.needsRecovery = false;
        } else {
          this.scheduleDrainCatchUp();
          return;
        }
      }
      if (this.disposed || this.isDraining()) {
        this.scheduleDrainCatchUp();
        return;
      }
      const doStartup = this.needsStartupCatchUp;
      const doContrib = this.needsContribCatchUp;
      if (doStartup || doContrib) {
        await this.syncSubscriptionsAndTimers();
        await this.check();
        this.needsStartupCatchUp = false;
        this.needsContribCatchUp = false;
      }
    } catch (err) {
      this.reportError(err);
      if (!this.disposed && !this.headless) {
        this.scheduleDrainCatchUp();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopPeriodicTimer();
    if (this.contribCoalesceTimer !== undefined) {
      clearTimeout(this.contribCoalesceTimer);
      this.contribCoalesceTimer = undefined;
    }
    if (this.drainRetryTimer !== undefined) {
      clearTimeout(this.drainRetryTimer);
      this.drainRetryTimer = undefined;
    }
    for (const unsub of this.subscriptions.values()) {
      try {
        unsub();
      } catch {
        // Ignore teardown errors from third-party triggers.
      }
    }
    this.subscriptions.clear();
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    try {
      this.contribUnsub?.();
    } catch {
      // Ignore teardown errors.
    }
    this.contribUnsub = undefined;
  }

  private findTrigger(id: string): FlowTriggerContribution | undefined {
    return this.opts.getTriggers().find((t) => t.id === id);
  }

  private findCondition(id: string): FlowConditionContribution | undefined {
    return this.opts.getConditions().find((c) => c.id === id);
  }

  private findCommand(id: string): EngineCommandMetadata | undefined {
    return this.opts.listCommands().find((c) => c.id === id);
  }

  private withRuleLock<T>(ruleId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.ruleLocks.get(ruleId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.ruleLocks.set(ruleId, tail);
    void tail.finally(() => {
      if (this.ruleLocks.get(ruleId) === tail) {
        this.ruleLocks.delete(ruleId);
      }
    });
    return next;
  }

  private emitChange(
    action: FlowChangedEvent["action"],
    rule: PersistedFlowRule,
  ): void {
    this.opts.onChange?.({
      ruleId: rule.id,
      action,
      rule: toRuleView(rule),
      timestamp: this.now(),
    });
  }

  private notify(notice: Omit<EngineNotice, "ruleId" | "ruleName">, rule: PersistedFlowRule): void {
    this.opts.onNotify?.({
      ...notice,
      ruleId: rule.id,
      ...(rule.name ? { ruleName: rule.name } : {}),
    });
  }

  private fillScopeCwd(
    commandId: string,
    args: Record<string, unknown> | undefined,
    scopeCwd: string | undefined,
  ): Record<string, unknown> {
    const argMap = { ...(args ?? {}) };
    const trimmed = scopeCwd?.trim();
    if (!trimmed || argMap.cwd !== undefined) {
      return argMap;
    }
    const cmd = this.findCommand(commandId);
    const hasCwdProp =
      cmd?.inputSchema.properties !== undefined &&
      Object.hasOwn(cmd.inputSchema.properties, "cwd");
    const cwdIsOverride =
      cmd?.safeguardOverrides?.includes("cwd") === true;
    if (hasCwdProp && !cwdIsOverride) {
      argMap.cwd = trimmed;
    }
    return argMap;
  }

  private validateActionSpec(
    commandId: string,
    args: Record<string, unknown> | undefined,
    options: { readonly allowPlaceholders: boolean; readonly atCreate: boolean; readonly scopeCwd?: string },
  ): ActionCheckResult {
    const cmd = this.findCommand(commandId);
    if (!cmd) {
      if (options.atCreate) {
        return { ok: false, missing: true, reason: `Unknown action command "${commandId}"` };
      }
      return { ok: false, missing: true, reason: `Waiting for action command "${commandId}"` };
    }
    if (cmd.automationAction !== true) {
      return {
        ok: false,
        reason: `Command "${commandId}" cannot be used as an action (automationAction is not true)`,
      };
    }

    const argMap = this.fillScopeCwd(commandId, args, options.scopeCwd);
    const props = cmd.inputSchema.properties ?? {};
    const overrides = new Set(cmd.safeguardOverrides ?? []);

    for (const key of Object.keys(argMap)) {
      if (argMap[key] === undefined) continue;
      if (overrides.has(key)) {
        return {
          ok: false,
          reason: `Action "${commandId}" cannot set safeguard override field "${key}"`,
        };
      }
      if (!Object.hasOwn(props, key)) {
        return {
          ok: false,
          reason: `Action "${commandId}" received unknown argument "${key}" (not in inputSchema.properties)`,
        };
      }
    }

    const schemaErrors = validateAgainstSchema(argMap, cmd.inputSchema, `action("${commandId}").args`, {
      allowPlaceholders: options.allowPlaceholders,
    });
    if (schemaErrors.length > 0) {
      return { ok: false, reason: schemaErrors.join("; ") };
    }
    return { ok: true };
  }

  private validateRuleInput(input: FlowRuleInput): void {
    if (!input || typeof input !== "object") {
      throw new RuleValidationError("Rule input must be an object");
    }
    if (typeof input.on !== "string" || !input.on.trim()) {
      throw new RuleValidationError("Rule trigger (on) must be a non-empty string");
    }
    const trigger = this.findTrigger(input.on);
    if (!trigger) {
      throw new RuleValidationError(`Unknown trigger "${input.on}"`);
    }
    const triggerErrors = validateAgainstSchema(
      input.onParams ?? {},
      trigger.paramsSchema,
      "onParams",
    );
    if (triggerErrors.length > 0) {
      throw new RuleValidationError(
        `Invalid trigger params for "${input.on}": ${triggerErrors.join("; ")}`,
      );
    }

    if (input.when !== undefined) {
      if (!Array.isArray(input.when)) {
        throw new RuleValidationError("Rule conditions (when) must be an array");
      }
      for (let i = 0; i < input.when.length; i++) {
        const entry = input.when[i];
        if (!entry || typeof entry !== "object" || typeof entry.type !== "string" || !entry.type.trim()) {
          throw new RuleValidationError(`Condition when[${i}] requires a non-empty type string`);
        }
        const cond = this.findCondition(entry.type);
        if (!cond) {
          throw new RuleValidationError(`Unknown condition "${entry.type}"`);
        }
        const condErrors = validateAgainstSchema(
          extractConditionParams(entry),
          cond.paramsSchema,
          `when[${i}](${entry.type})`,
        );
        if (condErrors.length > 0) {
          throw new RuleValidationError(
            `Invalid condition params for "${entry.type}": ${condErrors.join("; ")}`,
          );
        }
      }
    }

    if (!Array.isArray(input.do) || input.do.length === 0) {
      throw new RuleValidationError("Rule actions (do) must be a non-empty array");
    }
    for (let i = 0; i < input.do.length; i++) {
      const action = input.do[i];
      if (!action || typeof action !== "object" || typeof action.command !== "string" || !action.command.trim()) {
        throw new RuleValidationError(`Action do[${i}] requires a non-empty command string`);
      }
      if (action.args !== undefined && (typeof action.args !== "object" || action.args === null || Array.isArray(action.args))) {
        throw new RuleValidationError(`Action do[${i}].args must be an object`);
      }
      const check = this.validateActionSpec(action.command, action.args, {
        allowPlaceholders: true,
        atCreate: true,
        scopeCwd: input.scope?.cwd,
      });
      if (!check.ok) {
        throw new RuleValidationError(check.reason ?? `Invalid action "${action.command}"`);
      }
    }
  }

  private async ensureStarted(): Promise<void> {
    if (!this.started && !this.disposed) {
      await this.start();
    }
  }

  private async boundPending(
    ruleId: string,
    pending: readonly QueuedOccurrence[],
    now: number,
  ): Promise<QueuedOccurrence[]> {
    const next = [...pending];
    while (next.length > this.maxPending) {
      const dropIndex = next.findIndex((q) => !q.synthetic);
      const targetIndex = dropIndex >= 0 ? dropIndex : 0;
      const [dropped] = next.splice(targetIndex, 1);
      if (dropped) {
        await appendLog(
          this.opts.storage,
          ruleId,
          {
            at: now,
            kind: "evaluation",
            outcome: "dropped",
            reason: `Pending queue limit (${this.maxPending}) exceeded; dropped oldest occurrence`,
            occurrenceKey: dropped.occurrence.key,
          },
          this.maxLogEntries,
        );
      }
    }
    return next;
  }

  async create(input: FlowRuleInput): Promise<FlowRuleView> {
    await this.ensureStarted();
    this.validateRuleInput(input);

    const id = `flow_${crypto.randomUUID().slice(0, 12)}`;
    const now = this.now();
    const rule: PersistedFlowRule = {
      id,
      ...(input.name !== undefined ? { name: input.name } : {}),
      on: input.on,
      ...(input.onParams !== undefined ? { onParams: input.onParams } : {}),
      ...(input.when !== undefined ? { when: input.when } : {}),
      do: input.do,
      once: input.once ?? true,
      ...(input.checkNow !== undefined ? { checkNow: input.checkNow } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      status: "waiting",
      createdAt: now,
      updatedAt: now,
      baselineAt: now,
      lastScanAt: now,
      pending: [],
      runTimestamps: [],
    };

    if (!this.headless && !this.isDraining()) {
      const trigger = this.findTrigger(rule.on);
      if (trigger?.scan) {
        try {
          const scanScope = rule.scope ?? {};
          const scanParams = rule.onParams ?? {};
          const existing = await withAbortTimeout(
            this.evaluationTimeoutMs,
            `baseline scan "${rule.on}"`,
            (signal) =>
              trigger.scan!({
                scope: scanScope,
                params: scanParams,
                since: 0,
                signal,
              }),
          );
          if (existing.length > 0) {
            await recordHandledKeys(
              this.opts.storage,
              id,
              existing.map((o) => ({ key: o.key, at: o.at })),
              this.maxHandledKeys,
            );
          }
        } catch {
          // baselineAt = now still prevents historical occurrences from firing.
        }
      }
    }

    const withSynthetic: PersistedFlowRule =
      input.checkNow
        ? {
            ...rule,
            pending: [
              {
                occurrence: {
                  key: `checkNow:${id}:${now}`,
                  at: now,
                  summary: "Initial check after rule creation",
                  data: {},
                  refs: [],
                },
                synthetic: true,
                causalChain: [],
              },
            ],
          }
        : rule;

    await saveRule(this.opts.storage, withSynthetic);
    await appendLog(
      this.opts.storage,
      id,
      {
        at: now,
        kind: "evaluation",
        outcome: "created",
        reason: input.checkNow ? "Rule created with checkNow" : "Rule created",
      },
      this.maxLogEntries,
    );
    this.emitChange("created", withSynthetic);

    if (!this.headless) {
      if (this.isDraining()) {
        this.needsStartupCatchUp = true;
        this.scheduleDrainCatchUp();
      } else {
        this.subscribeRule(withSynthetic);
        this.ensurePeriodicTimer();
        if (input.checkNow) {
          await this.withRuleLock(id, () => this.evaluateRule(id, { skipScan: true }));
        }
      }
    }

    const latest = await loadRule(this.opts.storage, id);
    return toRuleView(latest ?? withSynthetic);
  }

  async list(filter?: FlowListFilter): Promise<readonly FlowRuleView[]> {
    await this.ensureStarted();
    const all = await listAllRules(this.opts.storage);
    const normFilterCwd = normalizeCwd(filter?.cwd);
    return all
      .filter((r) => {
        if (!filter?.includeFinished && isFinishedStatus(r.status)) {
          return false;
        }
        if (filter?.tag && !r.tags?.includes(filter.tag)) {
          return false;
        }
        if (normFilterCwd && normalizeCwd(r.scope?.cwd) !== normFilterCwd) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(toRuleView);
  }

  async get(id: string): Promise<FlowRuleDetail | undefined> {
    await this.ensureStarted();
    const rule = await loadRule(this.opts.storage, id);
    if (!rule) return undefined;
    const log = await loadLog(this.opts.storage, id);
    return { rule: toRuleView(rule), log };
  }

  async cancel(id: string): Promise<FlowRuleView> {
    await this.ensureStarted();
    const preCheck = await loadRule(this.opts.storage, id);
    if (!preCheck) {
      throw new Error(`Rule "${id}" not found`);
    }
    if (preCheck.status === "running" || preCheck.activeRun?.state === "dispatching") {
      throw new Error(`Rule "${id}" is currently running and cannot be cancelled`);
    }
    return this.withRuleLock(id, async () => {
      const rule = await loadRule(this.opts.storage, id);
      if (!rule) {
        throw new Error(`Rule "${id}" not found`);
      }
      if (rule.status === "running" || rule.activeRun?.state === "dispatching") {
        throw new Error(`Rule "${id}" is currently running and cannot be cancelled`);
      }
      if (rule.status === "done" || rule.status === "cancelled") {
        return toRuleView(rule);
      }
      const now = this.now();
      const next: PersistedFlowRule = {
        ...rule,
        status: "cancelled",
        reason: "Cancelled by user",
        reasonCode: "cancelled",
        reasonDetail: undefined,
        updatedAt: now,
        pending: [],
        activeRun: undefined,
        failedProgress: undefined,
      };
      await saveRule(this.opts.storage, next);
      await appendLog(
        this.opts.storage,
        id,
        {
          at: now,
          kind: "evaluation",
          outcome: "cancelled",
          reason: "Cancelled by user",
        },
        this.maxLogEntries,
      );
      this.unsubscribeRule(id);
      this.clearRetryTimer(id);
      await pruneFinishedRules(this.opts.storage, this.maxFinishedRules);
      this.emitChange("cancelled", next);
      await this.maybeStopPeriodicTimer();
      return toRuleView(next);
    });
  }

  async run(id: string): Promise<FlowRuleView> {
    await this.ensureStarted();
    if (this.headless) {
      throw new Error("Cannot run a flow rule in a headless process");
    }
    if (this.isDraining()) {
      throw new Error("Cannot run a flow rule while Core is draining");
    }
    const preCheck = await loadRule(this.opts.storage, id);
    if (!preCheck) {
      throw new Error(`Rule "${id}" not found`);
    }
    if (preCheck.status === "running" || preCheck.activeRun?.state === "dispatching") {
      throw new Error(`Rule "${id}" is already running`);
    }
    return this.withRuleLock(id, async () => {
      if (this.isDraining()) {
        throw new Error("Cannot run a flow rule while Core is draining");
      }
      const rule = await loadRule(this.opts.storage, id);
      if (!rule) {
        throw new Error(`Rule "${id}" not found`);
      }
      if (rule.status === "running" || rule.activeRun?.state === "dispatching") {
        throw new Error(`Rule "${id}" is already running`);
      }
      if (rule.status === "done") {
        throw new Error(`Rule "${id}" has already completed`);
      }
      if (rule.status === "cancelled") {
        throw new Error(`Rule "${id}" is cancelled`);
      }
      if (rule.status === "failed" && !rule.once) {
        throw new Error(`Repeating rule "${id}" is stopped; create a new rule to restart`);
      }

      const now = this.now();
      let activeRun: PersistedRunState;

      if (rule.status === "failed" && rule.failedProgress) {
        activeRun = {
          runId: `run_${crypto.randomUUID().slice(0, 12)}`,
          occurrence: rule.failedProgress.occurrence,
          userTriggered: true,
          startedAt: now,
          nextActionIndex: rule.failedProgress.nextActionIndex,
          attempt: 1,
          producedRefs: rule.failedProgress.producedRefs,
          causalChain: [],
          state: "dispatching",
        };
      } else if (rule.activeRun) {
        activeRun = {
          ...rule.activeRun,
          userTriggered: true,
          attempt: 1,
          nextRetryAt: undefined,
          state: "dispatching",
        };
      } else {
        const queued = rule.pending[0];
        const occurrence: FlowOccurrence = queued
          ? queued.occurrence
          : {
              key: `manual:${id}:${now}:${crypto.randomUUID().slice(0, 8)}`,
              at: now,
              summary: "Manual run requested by user",
              data: {},
              refs: [],
            };
        activeRun = {
          runId: `run_${crypto.randomUUID().slice(0, 12)}`,
          occurrence,
          synthetic: queued?.synthetic ?? true,
          userTriggered: true,
          startedAt: now,
          nextActionIndex: 0,
          attempt: 1,
          producedRefs: [],
          causalChain: [],
          state: "dispatching",
        };
      }

      this.clearRetryTimer(id);
      const pending = rule.pending.filter((q) => q.occurrence.key !== activeRun.occurrence.key);
      await recordHandledKeys(
        this.opts.storage,
        id,
        [{ key: activeRun.occurrence.key, at: activeRun.occurrence.at }],
        this.maxHandledKeys,
      );

      const claimed: PersistedFlowRule = {
        ...rule,
        status: "running",
        reason: "Running (requested by user)",
        reasonCode: undefined,
        reasonDetail: undefined,
        waitingFor: undefined,
        updatedAt: now,
        lastCheckedAt: now,
        pending,
        activeRun,
        failedProgress: undefined,
      };
      await saveRule(this.opts.storage, claimed);
      this.emitChange("running", claimed);

      const result = await this.executeActiveRun(claimed);
      return toRuleView(result);
    });
  }

  async check(id?: string): Promise<void> {
    await this.ensureStarted();
    if (this.headless || this.disposed || this.isDraining()) return;

    if (id) {
      await this.withRuleLock(id, () => this.evaluateRule(id));
      await this.maybeStopPeriodicTimer();
      return;
    }

    const keys = await this.opts.storage.list(RULE_KEY_PREFIX);
    for (const key of keys) {
      if (this.disposed || this.isDraining()) return;
      const ruleId = key.slice(RULE_KEY_PREFIX.length);
      if (!ruleId) continue;
      try {
        await this.withRuleLock(ruleId, async () => {
          const rule = await loadRule(this.opts.storage, ruleId);
          if (!rule || !isActiveStatus(rule.status)) return;
          await this.evaluateRule(ruleId);
        });
      } catch (err) {
        this.reportError(err);
      }
    }
    await this.maybeStopPeriodicTimer();
  }

  private scheduleContributionsChanged(): void {
    if (this.disposed) return;
    if (this.contribSyncInFlight) {
      this.contribSyncPending = true;
      return;
    }
    if (this.contribCoalesceTimer !== undefined) {
      return;
    }
    this.contribCoalesceTimer = setTimeout(() => {
      this.contribCoalesceTimer = undefined;
      if (this.disposed) return;
      void this.runCoalescedContributionsChanged();
    }, 0);
    this.contribCoalesceTimer.unref?.();
  }

  private async runCoalescedContributionsChanged(): Promise<void> {
    if (this.disposed) return;
    if (this.isDraining()) {
      this.needsContribCatchUp = true;
      this.scheduleDrainCatchUp();
      return;
    }
    this.contribSyncInFlight = true;
    try {
      do {
        this.contribSyncPending = false;
        await this.syncSubscriptionsAndTimers();
        await this.check();
      } while (this.contribSyncPending && !this.disposed && !this.isDraining());
    } catch (err) {
      this.reportError(err);
    } finally {
      this.contribSyncInFlight = false;
    }
  }

  private async syncSubscriptionsAndTimers(): Promise<void> {
    if (this.headless || this.disposed) return;
    const rules = await listAllRules(this.opts.storage);
    const activeIds = new Set<string>();
    for (const rule of rules) {
      if (isActiveStatus(rule.status)) {
        activeIds.add(rule.id);
        this.subscribeRule(rule);
        if (rule.activeRun?.state === "retry_wait" && rule.activeRun.nextRetryAt !== undefined) {
          this.scheduleRetryTimer(rule.id, rule.activeRun.nextRetryAt);
        }
      }
    }
    for (const existingId of [...this.subscriptions.keys()]) {
      if (!activeIds.has(existingId)) {
        this.unsubscribeRule(existingId);
      }
    }
    if (activeIds.size > 0) {
      this.ensurePeriodicTimer();
    } else {
      this.stopPeriodicTimer();
    }
  }

  private subscribeRule(rule: PersistedFlowRule): void {
    if (this.headless || this.disposed) return;
    if (this.subscriptions.has(rule.id)) return;
    const trigger = this.findTrigger(rule.on);
    if (!trigger?.subscribe) return;

    try {
      const unsub = trigger.subscribe({
        scope: rule.scope ?? {},
        params: rule.onParams ?? {},
        emit: (occ) => {
          if (this.disposed || this.isDraining()) return;
          const ambient = this.causalStorage.getStore();
          const causalChain = ambient ? uniqueStrings(ambient.chain) : [];
          void this.withRuleLock(rule.id, () =>
            this.handleLiveOccurrence(rule.id, occ, causalChain),
          ).catch((err) => this.reportError(err));
        },
      });
      if (typeof unsub === "function") {
        this.subscriptions.set(rule.id, unsub);
      }
    } catch (err) {
      this.reportError(err);
    }
  }

  private unsubscribeRule(id: string): void {
    const unsub = this.subscriptions.get(id);
    if (!unsub) return;
    this.subscriptions.delete(id);
    try {
      unsub();
    } catch {
      // Ignore unsubscribe errors.
    }
  }

  private ensurePeriodicTimer(): void {
    if (this.headless || this.disposed || this.periodicStop) return;
    const tick = () => {
      if (this.disposed || this.isDraining()) return;
      void this.check().catch((err) => this.reportError(err));
    };
    if (this.opts.schedulePeriodic) {
      this.periodicStop = this.opts.schedulePeriodic(tick, this.checkIntervalMs);
      return;
    }
    const timer = setInterval(tick, this.checkIntervalMs);
    timer.unref?.();
    this.periodicStop = () => clearInterval(timer);
  }

  private stopPeriodicTimer(): void {
    if (!this.periodicStop) return;
    const stop = this.periodicStop;
    this.periodicStop = undefined;
    try {
      stop();
    } catch {
      // Ignore teardown errors.
    }
  }

  private async maybeStopPeriodicTimer(): Promise<void> {
    if (!this.periodicStop) return;
    try {
      const rules = await listAllRules(this.opts.storage);
      const hasActive = rules.some((r) => isActiveStatus(r.status));
      if (!hasActive) {
        this.stopPeriodicTimer();
      }
    } catch (err) {
      this.reportError(err);
    }
  }

  private scheduleRetryTimer(ruleId: string, nextRetryAt: number): void {
    this.clearRetryTimer(ruleId);
    if (this.headless || this.disposed) return;
    const delay = Math.max(0, nextRetryAt - this.now());
    const timer = setTimeout(() => {
      this.retryTimers.delete(ruleId);
      if (this.disposed || this.isDraining()) return;
      void this.withRuleLock(ruleId, () =>
        this.evaluateRule(ruleId, { skipScan: true }),
      ).catch((err) => this.reportError(err));
    }, delay);
    timer.unref?.();
    this.retryTimers.set(ruleId, timer);
  }

  private clearRetryTimer(ruleId: string): void {
    const timer = this.retryTimers.get(ruleId);
    if (!timer) return;
    clearTimeout(timer);
    this.retryTimers.delete(ruleId);
  }

  private async recoverInterruptedRule(ruleId: string): Promise<void> {
    const rule = await loadRule(this.opts.storage, ruleId);
    if (!rule) return;
    if (rule.status !== "running" && rule.activeRun?.state !== "dispatching") {
      return;
    }
    const now = this.now();
    const reason = "Interrupted while running (outcome unknown)";
    const active = rule.activeRun;

    await appendLog(
      this.opts.storage,
      rule.id,
      {
        at: now,
        kind: "run",
        outcome: "interrupted",
        reason,
        ...(active ? { occurrenceKey: active.occurrence.key, attempt: active.attempt } : {}),
        ...(active?.occurrence.refs ? { refs: active.occurrence.refs } : {}),
      },
      this.maxLogEntries,
    );

    if (!rule.once) {
      // Repeating rule stays active; only the interrupted occurrence is given up.
      const continuing: PersistedFlowRule = {
        ...rule,
        status: "waiting",
        reason,
        reasonCode: "interrupted",
        reasonDetail: undefined,
        updatedAt: now,
        activeRun: undefined,
      };
      await saveRule(this.opts.storage, continuing);
      this.clearRetryTimer(rule.id);
      this.notify({ kind: "interrupted", reasonCode: "interrupted", reason }, continuing);
      this.emitChange("updated", continuing);
      return;
    }

    const next: PersistedFlowRule = {
      ...rule,
      status: "failed",
      reason,
      reasonCode: "interrupted",
      reasonDetail: undefined,
      updatedAt: now,
      activeRun: undefined,
      ...(active
        ? {
            failedProgress: {
              occurrence: active.occurrence,
              nextActionIndex: active.nextActionIndex,
              producedRefs: active.producedRefs,
              interrupted: true,
              failedAt: now,
            },
          }
        : {}),
    };
    await saveRule(this.opts.storage, next);
    this.unsubscribeRule(rule.id);
    this.clearRetryTimer(rule.id);
    await pruneFinishedRules(this.opts.storage, this.maxFinishedRules);
    this.notify({ kind: "interrupted", reasonCode: "interrupted", reason }, next);
    this.emitChange("failed", next);
  }

  private async handleLiveOccurrence(
    ruleId: string,
    occurrence: FlowOccurrence,
    ambientChain: readonly string[],
  ): Promise<void> {
    if (this.headless || this.disposed || this.isDraining()) return;
    const rule = await loadRule(this.opts.storage, ruleId);
    if (!rule || !isActiveStatus(rule.status)) return;

    const handled = await loadHandled(this.opts.storage, ruleId);
    if (isKeyHandled(handled, occurrence.key, occurrence.at, false)) return;
    if (occurrence.at < rule.baselineAt) return;
    if (rule.pending.some((q) => q.occurrence.key === occurrence.key)) return;
    if (rule.activeRun?.occurrence.key === occurrence.key) return;

    const causalChain = await this.buildCausalChain(occurrence, ambientChain);
    const bounded = await this.boundPending(
      ruleId,
      [...rule.pending, { occurrence, causalChain }],
      this.now(),
    );
    const updated: PersistedFlowRule = {
      ...rule,
      pending: bounded,
      updatedAt: this.now(),
    };
    await saveRule(this.opts.storage, updated);
    await this.evaluateRule(ruleId, { skipScan: true });
  }

  private async buildCausalChain(
    occurrence: FlowOccurrence,
    ambientChain: readonly string[],
  ): Promise<string[]> {
    const chain = [...ambientChain];
    const refs = occurrence.refs ?? [];
    if (refs.length > 0) {
      const recentRuns = await loadRecentRuns(
        this.opts.storage,
        this.now(),
        this.recentRunTtlMs,
      );
      for (const rec of recentRuns) {
        if (hasIntersection(refs, rec.refs)) {
          chain.push(...rec.chain, rec.ruleId);
        }
      }
    }
    return uniqueStrings(chain);
  }

  private async evaluateConditions(
    rule: PersistedFlowRule,
    occurrence: FlowOccurrence,
  ): Promise<ConditionEvalOutcome> {
    const conditions = rule.when ?? [];
    if (conditions.length === 0) {
      return {
        result: { status: "met", reason: "No conditions" },
        isTransientError: false,
      };
    }

    for (const entry of conditions) {
      const cond = this.findCondition(entry.type);
      if (!cond) {
        return {
          result: {
            status: "waiting",
            reason: `Waiting for condition "${entry.type}"`,
          },
          isTransientError: true,
          reasonCode: "contribution_missing",
        };
      }
      try {
        const res = await withAbortTimeout(
          this.evaluationTimeoutMs,
          `condition "${entry.type}"`,
          (signal) =>
            cond.evaluate({
              scope: rule.scope ?? {},
              params: extractConditionParams(entry),
              occurrence,
              signal,
            }),
        );
        if (res.status !== "met") {
          return { result: res, isTransientError: false };
        }
      } catch (err) {
        return {
          result: {
            status: "waiting",
            reason: `Condition "${entry.type}" error: ${errorMessage(err)}`,
          },
          isTransientError: true,
          reasonCode: "condition_error",
        };
      }
    }
    return {
      result: { status: "met", reason: "All conditions met" },
      isTransientError: false,
    };
  }

  private async evaluateRule(
    ruleId: string,
    options: { readonly skipScan?: boolean } = {},
  ): Promise<void> {
    if (this.headless || this.disposed || this.isDraining()) return;
    let rule = await loadRule(this.opts.storage, ruleId);
    if (!rule || !isActiveStatus(rule.status)) return;

    const now = this.now();
    const trigger = this.findTrigger(rule.on);
    if (!trigger) {
      const reason = `Waiting for trigger "${rule.on}"`;
      const next: PersistedFlowRule = {
        ...rule,
        status: "waiting",
        reason,
        reasonCode: "contribution_missing",
        reasonDetail: undefined,
        lastCheckedAt: now,
        updatedAt: rule.reason === reason ? rule.updatedAt : now,
      };
      await saveRule(this.opts.storage, next);
      await appendLog(
        this.opts.storage,
        rule.id,
        { at: now, kind: "evaluation", outcome: "waiting", reason },
        this.maxLogEntries,
      );
      if (rule.reason !== reason || rule.status !== "waiting") {
        this.emitChange("updated", next);
      }
      return;
    }

    this.subscribeRule(rule);

    // 1. Scan for missed or late-discovered occurrences (24h overlap, bounded by baselineAt).
    if (!options.skipScan && trigger.scan) {
      const scanScope = rule.scope ?? {};
      const scanParams = rule.onParams ?? {};
      const scanOn = rule.on;
      const since = Math.max(
        rule.baselineAt,
        (rule.lastScanAt ?? rule.baselineAt) - this.scanOverlapMs,
      );
      try {
        const scanned = await withAbortTimeout(
          this.evaluationTimeoutMs,
          `scan "${scanOn}"`,
          (signal) =>
            trigger.scan!({
              scope: scanScope,
              params: scanParams,
              since,
              signal,
            }),
        );
        const handled = await loadHandled(this.opts.storage, rule.id);
        const pendingKeys = new Set(rule.pending.map((q) => q.occurrence.key));
        const activeKey = rule.activeRun?.occurrence.key;
        const added: QueuedOccurrence[] = [];

        for (const occ of scanned) {
          if (isKeyHandled(handled, occ.key, occ.at, false)) continue;
          if (occ.at < rule.baselineAt) continue;
          if (pendingKeys.has(occ.key) || activeKey === occ.key) continue;
          pendingKeys.add(occ.key);
          const causalChain = await this.buildCausalChain(occ, []);
          added.push({ occurrence: occ, causalChain });
        }

        const mergedPending =
          added.length > 0
            ? await this.boundPending(rule.id, [...rule.pending, ...added], now)
            : rule.pending;

        rule = {
          ...rule,
          pending: mergedPending,
          lastScanAt: now,
          lastCheckedAt: now,
        };
        await saveRule(this.opts.storage, rule);
        if (
          added.length === 0 &&
          mergedPending.length === 0 &&
          !rule.activeRun
        ) {
          await appendLog(
            this.opts.storage,
            rule.id,
            {
              at: now,
              kind: "evaluation",
              outcome: "waiting",
              reason: `Scan "${scanOn}" found no new occurrences`,
            },
            this.maxLogEntries,
          );
        }
      } catch (err) {
        const reason = `Scan "${scanOn}" error: ${errorMessage(err)}`;
        // Preserve lastBlockedNotifiedReason and lastScanAt across transient scan errors.
        rule = {
          ...rule,
          status: "waiting",
          reason,
          reasonCode: "scan_error",
          reasonDetail: undefined,
          lastCheckedAt: now,
          updatedAt: now,
        };
        await saveRule(this.opts.storage, rule);
        await appendLog(
          this.opts.storage,
          rule.id,
          { at: now, kind: "evaluation", outcome: "waiting", reason },
          this.maxLogEntries,
        );
        return;
      }
    }

    // 2. Continue an active retry_wait run first (re-evaluating conditions before retrying).
    if (rule.activeRun?.state === "retry_wait") {
      if (rule.activeRun.nextRetryAt !== undefined && rule.activeRun.nextRetryAt > now) {
        this.scheduleRetryTimer(rule.id, rule.activeRun.nextRetryAt);
        return;
      }
      const evalOut = await this.evaluateConditions(rule, rule.activeRun.occurrence);
      const condRes = evalOut.result;
      await appendLog(
        this.opts.storage,
        rule.id,
        {
          at: this.now(),
          kind: "evaluation",
          outcome: condRes.status,
          reason: condRes.reason,
          occurrenceKey: rule.activeRun.occurrence.key,
          attempt: rule.activeRun.attempt,
          ...(rule.activeRun.occurrence.refs ? { refs: rule.activeRun.occurrence.refs } : {}),
        },
        this.maxLogEntries,
      );

      if (condRes.status === "waiting" || condRes.status === "blocked") {
        await this.applySingleHold(rule, evalOut, {
          ...rule.activeRun,
          nextRetryAt: undefined,
        });
        return;
      }
      if (condRes.status === "unmet") {
        if (condRes.final === true) {
          await this.endRuleFinalUnmet(rule, condRes.reason);
          return;
        }
        const next: PersistedFlowRule = {
          ...rule,
          status: "waiting",
          reason: condRes.reason,
          reasonCode: undefined,
          reasonDetail: undefined,
          waitingFor: undefined,
          lastBlockedNotifiedReason: undefined,
          activeRun: undefined,
          lastCheckedAt: this.now(),
          updatedAt: this.now(),
        };
        await saveRule(this.opts.storage, next);
        this.emitChange("updated", next);
        rule = next;
      } else {
        this.clearRetryTimer(rule.id);
        const dispatching: PersistedFlowRule = {
          ...rule,
          status: "running",
          reason: `Retrying action ${rule.activeRun.nextActionIndex + 1} (attempt ${rule.activeRun.attempt}/${this.maxAttempts})`,
          reasonCode: undefined,
          reasonDetail: undefined,
          waitingFor: undefined,
          lastBlockedNotifiedReason: undefined,
          lastCheckedAt: this.now(),
          updatedAt: this.now(),
          activeRun: {
            ...rule.activeRun,
            nextRetryAt: undefined,
            state: "dispatching",
          },
        };
        await saveRule(this.opts.storage, dispatching);
        this.emitChange("running", dispatching);
        const afterRetry = await this.executeActiveRun(dispatching);
        if (afterRetry.once || !isActiveStatus(afterRetry.status) || afterRetry.activeRun) {
          return;
        }
        rule = afterRetry;
      }
    }

    // 3. Evaluate EVERY pending occurrence so a waiting/blocked entry never head-of-line blocks later ones.
    const queue = [...rule.pending];
    const holds: HeldOccurrence[] = [];

    for (let i = 0; i < queue.length; i++) {
      if (this.disposed || this.isDraining() || !isActiveStatus(rule.status)) {
        return;
      }
      const queued = queue[i]!;
      const occ = queued.occurrence;

      if (queued.causalChain.includes(rule.id)) {
        const reason = `Cycle detected in causal chain: ${[...queued.causalChain, rule.id].join(" -> ")}`;
        await this.stopRuleForSafety(rule, "cycle", reason, occ);
        return;
      }

      const evalOut = await this.evaluateConditions(rule, occ);
      const condRes = evalOut.result;
      await appendLog(
        this.opts.storage,
        rule.id,
        {
          at: this.now(),
          kind: "evaluation",
          outcome: condRes.status,
          reason: condRes.reason,
          occurrenceKey: occ.key,
          ...(occ.refs ? { refs: occ.refs } : {}),
        },
        this.maxLogEntries,
      );

      if (condRes.status === "waiting" || condRes.status === "blocked") {
        holds.push({
          queued,
          result: condRes,
          isTransientError: evalOut.isTransientError,
          reasonCode: evalOut.reasonCode,
        });
        continue;
      }

      if (condRes.status === "unmet") {
        await recordHandledKeys(
          this.opts.storage,
          rule.id,
          [{ key: occ.key, at: occ.at }],
          this.maxHandledKeys,
        );
        if (condRes.final === true) {
          await this.endRuleFinalUnmet(rule, condRes.reason);
          return;
        }
        continue;
      }

      // Rate breaker backstop: max 10 new runs in 10 minutes per rule.
      const runNow = this.now();
      const recentTimestamps = rule.runTimestamps.filter(
        (ts) => ts >= runNow - this.rateLimitWindowMs,
      );
      if (recentTimestamps.length >= this.rateLimitMaxRuns) {
        const reason = `Rate limit exceeded: more than ${this.rateLimitMaxRuns} runs in ${Math.round(this.rateLimitWindowMs / 60_000)} minutes`;
        await this.stopRuleForSafety(rule, "rate_limited", reason, occ);
        return;
      }

      // Persist handled key BEFORE claim: a crash between these two writes happens before any dispatch,
      // so pending is intentionally NOT skipped by handled key — running once after restart avoids losing the event.
      await recordHandledKeys(
        this.opts.storage,
        rule.id,
        [{ key: occ.key, at: occ.at }],
        this.maxHandledKeys,
      );
      const remainingAfterThis = [
        ...holds.map((h) => h.queued),
        ...queue.slice(i + 1),
      ];
      const activeRun: PersistedRunState = {
        runId: `run_${crypto.randomUUID().slice(0, 12)}`,
        occurrence: occ,
        ...(queued.synthetic ? { synthetic: true } : {}),
        userTriggered: false,
        startedAt: runNow,
        nextActionIndex: 0,
        attempt: 1,
        producedRefs: [],
        causalChain: queued.causalChain,
        state: "dispatching",
      };
      const claimed: PersistedFlowRule = {
        ...rule,
        status: "running",
        reason: "Running actions",
        reasonCode: undefined,
        reasonDetail: undefined,
        waitingFor: undefined,
        lastBlockedNotifiedReason: undefined,
        pending: remainingAfterThis,
        activeRun,
        runTimestamps: [...recentTimestamps, runNow],
        lastCheckedAt: runNow,
        updatedAt: runNow,
      };
      await saveRule(this.opts.storage, claimed);
      this.emitChange("running", claimed);

      rule = await this.executeActiveRun(claimed);
      if (rule.once || !isActiveStatus(rule.status) || rule.activeRun) {
        return;
      }
    }

    // Derive final rule status from held occurrences (blocked wins over waiting).
    if (!isActiveStatus(rule.status)) {
      return;
    }

    const heldPending = holds.map((h) => h.queued);
    const blockedHold = holds.find((h) => h.result.status === "blocked");
    const checkNow = this.now();

    if (blockedHold) {
      const shouldNotify =
        blockedHold.result.reason !== rule.lastBlockedNotifiedReason;
      const next: PersistedFlowRule = {
        ...rule,
        pending: heldPending,
        status: "blocked",
        reason: blockedHold.result.reason,
        reasonCode: undefined,
        reasonDetail: undefined,
        waitingFor: blockedHold.result.waitingFor,
        lastBlockedNotifiedReason: blockedHold.result.reason,
        lastCheckedAt: checkNow,
        updatedAt: checkNow,
      };
      await saveRule(this.opts.storage, next);
      if (shouldNotify) {
        this.notify({ kind: "blocked", reason: blockedHold.result.reason }, next);
      }
      this.emitChange("updated", next);
      return;
    }

    if (holds.length > 0) {
      const primary = holds[0]!;
      const hasGenuineWaiting = holds.some((h) => !h.isTransientError);
      const next: PersistedFlowRule = {
        ...rule,
        pending: heldPending,
        status: "waiting",
        reason: primary.result.reason,
        reasonCode: primary.reasonCode,
        reasonDetail: undefined,
        waitingFor: primary.result.waitingFor,
        // Clear blocked notice dedupe only on a genuine waiting result, not transient errors.
        lastBlockedNotifiedReason: hasGenuineWaiting
          ? undefined
          : rule.lastBlockedNotifiedReason,
        lastCheckedAt: checkNow,
        updatedAt: checkNow,
      };
      await saveRule(this.opts.storage, next);
      this.emitChange("updated", next);
      return;
    }

    if (queue.length === 0 && rule.reasonCode === "interrupted") {
      // Keep the interrupted notice visible until a new occurrence is evaluated or run.
      const next: PersistedFlowRule = {
        ...rule,
        lastCheckedAt: checkNow,
      };
      await saveRule(this.opts.storage, next);
      return;
    }

    const next: PersistedFlowRule = {
      ...rule,
      pending: [],
      status: "waiting",
      reason: undefined,
      reasonCode: undefined,
      reasonDetail: undefined,
      waitingFor: undefined,
      lastBlockedNotifiedReason: undefined,
      lastCheckedAt: checkNow,
      updatedAt: checkNow,
    };
    await saveRule(this.opts.storage, next);
    if (rule.status !== "waiting" || rule.pending.length > 0) {
      this.emitChange("updated", next);
    }
  }

  private async applySingleHold(
    rule: PersistedFlowRule,
    evalOut: ConditionEvalOutcome,
    activeRun: PersistedRunState | undefined,
  ): Promise<void> {
    const now = this.now();
    const condRes = evalOut.result;
    const isBlocked = condRes.status === "blocked";
    const shouldNotify =
      isBlocked && condRes.reason !== rule.lastBlockedNotifiedReason;

    const next: PersistedFlowRule = {
      ...rule,
      status: isBlocked ? "blocked" : "waiting",
      reason: condRes.reason,
      reasonCode: isBlocked ? undefined : evalOut.reasonCode,
      reasonDetail: undefined,
      waitingFor: condRes.waitingFor,
      lastBlockedNotifiedReason: isBlocked
        ? condRes.reason
        : evalOut.isTransientError
          ? rule.lastBlockedNotifiedReason
          : undefined,
      activeRun,
      lastCheckedAt: now,
      updatedAt: now,
    };
    await saveRule(this.opts.storage, next);
    if (shouldNotify) {
      this.notify({ kind: "blocked", reason: condRes.reason }, next);
    }
    this.emitChange("updated", next);
  }

  private async endRuleFinalUnmet(
    rule: PersistedFlowRule,
    reason: string,
  ): Promise<void> {
    const now = this.now();
    const ended: PersistedFlowRule = {
      ...rule,
      status: "cancelled",
      reason,
      reasonCode: undefined,
      reasonDetail: undefined,
      waitingFor: undefined,
      lastBlockedNotifiedReason: undefined,
      pending: [],
      activeRun: undefined,
      failedProgress: undefined,
      updatedAt: now,
      lastCheckedAt: now,
    };
    await saveRule(this.opts.storage, ended);
    this.unsubscribeRule(rule.id);
    this.clearRetryTimer(rule.id);
    await pruneFinishedRules(this.opts.storage, this.maxFinishedRules);
    this.emitChange("cancelled", ended);
  }

  private async stopRuleForSafety(
    rule: PersistedFlowRule,
    kind: "cycle" | "rate_limited",
    reason: string,
    occurrence: FlowOccurrence,
  ): Promise<void> {
    const now = this.now();
    const next: PersistedFlowRule = {
      ...rule,
      status: "failed",
      reason,
      reasonCode: kind,
      reasonDetail: undefined,
      waitingFor: undefined,
      pending: [],
      activeRun: undefined,
      updatedAt: now,
      lastCheckedAt: now,
    };
    await saveRule(this.opts.storage, next);
    await appendLog(
      this.opts.storage,
      rule.id,
      {
        at: now,
        kind: "run",
        outcome: kind,
        reason,
        occurrenceKey: occurrence.key,
        ...(occurrence.refs ? { refs: occurrence.refs } : {}),
      },
      this.maxLogEntries,
    );
    this.unsubscribeRule(rule.id);
    this.clearRetryTimer(rule.id);
    await pruneFinishedRules(this.opts.storage, this.maxFinishedRules);
    this.notify(
      {
        kind,
        reasonCode: kind,
        reason,
        ...(kind === "rate_limited"
          ? {
              detail: {
                maxRuns: this.rateLimitMaxRuns,
                windowMinutes: Math.round(this.rateLimitWindowMs / 60_000),
              },
            }
          : {}),
      },
      next,
    );
    this.emitChange("failed", next);
  }

  private async executeActiveRun(
    initialRule: PersistedFlowRule,
  ): Promise<PersistedFlowRule> {
    let rule = initialRule;
    let active = rule.activeRun;
    if (!active) return rule;

    const templateContext: Record<string, unknown> = {
      key: active.occurrence.key,
      at: active.occurrence.at,
      summary: active.occurrence.summary,
      data: active.occurrence.data,
      refs: active.occurrence.refs ?? [],
    };
    const nextChain = uniqueStrings([...active.causalChain, rule.id]);

    for (let idx = active.nextActionIndex; idx < rule.do.length; idx++) {
      const action = rule.do[idx]!;
      const now = this.now();

      const rawCheck = this.validateActionSpec(action.command, action.args, {
        allowPlaceholders: true,
        atCreate: false,
        scopeCwd: rule.scope?.cwd,
      });
      if (!rawCheck.ok) {
        if (rawCheck.missing) {
          return this.holdForMissingAction(rule, active, rawCheck.reason!);
        }
        return this.failImmediately(rule, active, action.command, rawCheck.reason!);
      }

      const renderedArgs = this.fillScopeCwd(
        action.command,
        renderTemplateArgs(action.args, templateContext),
        rule.scope?.cwd,
      );
      const renderedCheck = this.validateActionSpec(action.command, renderedArgs, {
        allowPlaceholders: false,
        atCreate: false,
        scopeCwd: rule.scope?.cwd,
      });
      if (!renderedCheck.ok) {
        if (renderedCheck.missing) {
          return this.holdForMissingAction(rule, active, renderedCheck.reason!);
        }
        return this.failImmediately(rule, active, action.command, renderedCheck.reason!);
      }

      active = {
        ...active,
        nextActionIndex: idx,
        state: "dispatching",
        nextRetryAt: undefined,
      };
      rule = {
        ...rule,
        status: "running",
        activeRun: active,
        updatedAt: now,
      };
      await saveRule(this.opts.storage, rule);

      let dispatchError: string | undefined;
      let dispatchErrorDetail: string | undefined;
      let produced: string[] = [];

      try {
        const res = await this.causalStorage.run(
          { ruleId: rule.id, chain: nextChain },
          () => this.opts.dispatchCommand(action.command, renderedArgs),
        );
        const failure = extractActionFailure(res);
        if (failure) {
          dispatchError = failure.summary;
          dispatchErrorDetail = failure.detail;
        } else {
          produced = uniqueStrings([
            ...(this.opts.extractProducedRefs?.(res) ?? []),
          ]);
        }
      } catch (err) {
        const msg = errorMessage(err);
        dispatchError = msg;
        dispatchErrorDetail = msg;
      }

      const finishNow = this.now();

      if (dispatchError !== undefined) {
        return this.handleActionFailure(
          rule,
          active,
          action.command,
          dispatchError,
          dispatchErrorDetail ?? dispatchError,
          finishNow,
        );
      }

      const allProduced = uniqueStrings([...active.producedRefs, ...produced]);
      if (produced.length > 0) {
        await recordRecentRun(
          this.opts.storage,
          { ruleId: rule.id, refs: produced, chain: nextChain, at: finishNow },
          this.recentRunTtlMs,
          this.maxRecentRuns,
        );
      }

      await appendLog(
        this.opts.storage,
        rule.id,
        {
          at: finishNow,
          kind: "run",
          outcome: "ok",
          reason: `Action "${action.command}" completed`,
          occurrenceKey: active.occurrence.key,
          action: action.command,
          attempt: active.attempt,
          ...(produced.length > 0 ? { refs: produced } : {}),
        },
        this.maxLogEntries,
      );

      active = {
        ...active,
        nextActionIndex: idx + 1,
        attempt: 1,
        lastError: undefined,
        nextRetryAt: undefined,
        producedRefs: allProduced,
      };
      rule = {
        ...rule,
        activeRun: active,
        updatedAt: finishNow,
      };
      await saveRule(this.opts.storage, rule);
    }

    const doneNow = this.now();
    if (rule.once) {
      const doneRule: PersistedFlowRule = {
        ...rule,
        status: "done",
        reason: "Completed",
        reasonCode: undefined,
        reasonDetail: undefined,
        waitingFor: undefined,
        lastBlockedNotifiedReason: undefined,
        pending: [],
        activeRun: undefined,
        failedProgress: undefined,
        updatedAt: doneNow,
      };
      await saveRule(this.opts.storage, doneRule);
      this.unsubscribeRule(doneRule.id);
      this.clearRetryTimer(doneRule.id);
      await pruneFinishedRules(this.opts.storage, this.maxFinishedRules);
      this.emitChange("done", doneRule);
      return doneRule;
    }

    const repeatingNext: PersistedFlowRule = {
      ...rule,
      status: "waiting",
      reason: undefined,
      reasonCode: undefined,
      reasonDetail: undefined,
      waitingFor: undefined,
      lastBlockedNotifiedReason: undefined,
      activeRun: undefined,
      failedProgress: undefined,
      updatedAt: doneNow,
    };
    await saveRule(this.opts.storage, repeatingNext);
    this.emitChange("updated", repeatingNext);
    return repeatingNext;
  }

  private async holdForMissingAction(
    rule: PersistedFlowRule,
    active: PersistedRunState,
    reason: string,
  ): Promise<PersistedFlowRule> {
    const now = this.now();
    const next: PersistedFlowRule = {
      ...rule,
      status: "waiting",
      reason,
      reasonCode: "contribution_missing",
      reasonDetail: undefined,
      activeRun: {
        ...active,
        state: "retry_wait",
        nextRetryAt: undefined,
      },
      updatedAt: now,
      lastCheckedAt: now,
    };
    await saveRule(this.opts.storage, next);
    await appendLog(
      this.opts.storage,
      rule.id,
      {
        at: now,
        kind: "evaluation",
        outcome: "waiting",
        reason,
        occurrenceKey: active.occurrence.key,
      },
      this.maxLogEntries,
    );
    this.emitChange("updated", next);
    return next;
  }

  private async failImmediately(
    rule: PersistedFlowRule,
    active: PersistedRunState,
    command: string,
    reason: string,
  ): Promise<PersistedFlowRule> {
    const now = this.now();
    await appendLog(
      this.opts.storage,
      rule.id,
      {
        at: now,
        kind: "run",
        outcome: "failed",
        reason,
        occurrenceKey: active.occurrence.key,
        action: command,
        attempt: active.attempt,
      },
      this.maxLogEntries,
    );
    if (rule.once) {
      const failed: PersistedFlowRule = {
        ...rule,
        status: "failed",
        reason,
        reasonCode: "action_invalid",
        reasonDetail: undefined,
        activeRun: undefined,
        updatedAt: now,
      };
      await saveRule(this.opts.storage, failed);
      this.unsubscribeRule(failed.id);
      this.clearRetryTimer(failed.id);
      await pruneFinishedRules(this.opts.storage, this.maxFinishedRules);
      this.notify(
        {
          kind: "failed",
          reasonCode: "action_invalid",
          reason,
          detail: { command },
        },
        failed,
      );
      this.emitChange("failed", failed);
      return failed;
    }
    const next: PersistedFlowRule = {
      ...rule,
      status: "waiting",
      reason,
      reasonCode: "action_invalid",
      reasonDetail: undefined,
      activeRun: undefined,
      updatedAt: now,
    };
    await saveRule(this.opts.storage, next);
    this.notify(
      {
        kind: "failed",
        reasonCode: "action_invalid",
        reason,
        detail: { command },
      },
      next,
    );
    this.emitChange("updated", next);
    return next;
  }

  private async handleActionFailure(
    rule: PersistedFlowRule,
    active: PersistedRunState,
    command: string,
    reason: string,
    reasonDetail: string,
    now: number,
  ): Promise<PersistedFlowRule> {
    const canRetry = active.attempt < this.maxAttempts;

    if (canRetry) {
      const backoffIdx = Math.min(active.attempt - 1, this.retryBackoffMs.length - 1);
      const delayMs = this.retryBackoffMs[backoffIdx] ?? 30_000;
      const nextRetryAt = now + delayMs;
      await appendLog(
        this.opts.storage,
        rule.id,
        {
          at: now,
          kind: "run",
          outcome: "retry",
          reason: `${reason} (attempt ${active.attempt}/${this.maxAttempts}, retrying in ${Math.round(delayMs / 1000)}s)`,
          occurrenceKey: active.occurrence.key,
          action: command,
          attempt: active.attempt,
        },
        this.maxLogEntries,
      );
      const waitingRetry: PersistedFlowRule = {
        ...rule,
        status: "waiting",
        reason: `Retrying "${command}" after error: ${reason}`,
        reasonCode: undefined,
        reasonDetail,
        activeRun: {
          ...active,
          attempt: active.attempt + 1,
          nextRetryAt,
          lastError: reason,
          state: "retry_wait",
        },
        updatedAt: now,
      };
      await saveRule(this.opts.storage, waitingRetry);
      this.scheduleRetryTimer(rule.id, nextRetryAt);
      this.emitChange("updated", waitingRetry);
      return waitingRetry;
    }

    const finalReason = `Action "${command}" failed after ${active.attempt} attempts: ${reason}`;
    await appendLog(
      this.opts.storage,
      rule.id,
      {
        at: now,
        kind: "run",
        outcome: "failed",
        reason: finalReason,
        occurrenceKey: active.occurrence.key,
        action: command,
        attempt: active.attempt,
      },
      this.maxLogEntries,
    );

    if (rule.once) {
      const failed: PersistedFlowRule = {
        ...rule,
        status: "failed",
        reason: finalReason,
        reasonCode: "attempts_exhausted",
        reasonDetail,
        activeRun: undefined,
        failedProgress: {
          occurrence: active.occurrence,
          nextActionIndex: active.nextActionIndex,
          producedRefs: active.producedRefs,
          interrupted: false,
          failedAt: now,
        },
        updatedAt: now,
      };
      await saveRule(this.opts.storage, failed);
      this.unsubscribeRule(failed.id);
      this.clearRetryTimer(failed.id);
      await pruneFinishedRules(this.opts.storage, this.maxFinishedRules);
      this.notify(
        {
          kind: "failed",
          reasonCode: "attempts_exhausted",
          reason: finalReason,
          detail: { command, attempts: active.attempt },
        },
        failed,
      );
      this.emitChange("failed", failed);
      return failed;
    }

    const continuing: PersistedFlowRule = {
      ...rule,
      status: "waiting",
      reason: finalReason,
      reasonCode: "attempts_exhausted",
      reasonDetail,
      activeRun: undefined,
      updatedAt: now,
    };
    await saveRule(this.opts.storage, continuing);
    this.notify(
      {
        kind: "failed",
        reasonCode: "attempts_exhausted",
        reason: finalReason,
        detail: { command, attempts: active.attempt },
      },
      continuing,
    );
    this.emitChange("updated", continuing);
    return continuing;
  }
}
