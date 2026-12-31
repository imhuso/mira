import type {
  FlowChangedEvent,
  FlowConditionContribution,
  FlowConditionResult,
  FlowJsonSchema,
  FlowOccurrence,
  FlowRuleActionInput,
  FlowRuleConditionInput,
  FlowRuleStatus,
  FlowRuleView,
  FlowScope,
  FlowTriggerContribution,
} from "@mira/flow-api";

export interface EngineStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<readonly string[]>;
}

export interface EngineCommandMetadata {
  readonly id: string;
  readonly description?: string;
  readonly inputSchema: FlowJsonSchema;
  readonly automationAction?: boolean;
  readonly safeguardOverrides?: readonly string[];
}

export type FlowReasonCode =
  | "interrupted"
  | "cycle"
  | "rate_limited"
  | "attempts_exhausted"
  | "scan_error"
  | "condition_error"
  | "contribution_missing"
  | "action_invalid"
  | "cancelled";

export interface EngineNotice {
  readonly kind: "blocked" | "failed" | "interrupted" | "cycle" | "rate_limited";
  readonly reasonCode?: FlowReasonCode;
  readonly ruleId: string;
  readonly ruleName?: string;
  readonly reason: string;
  readonly detail?: {
    readonly command?: string;
    readonly attempts?: number;
    readonly maxRuns?: number;
    readonly windowMinutes?: number;
  };
}

export interface EngineClock {
  now(): number;
}

export interface FlowEngineOptions {
  readonly storage: EngineStorage;
  readonly getTriggers: () => readonly FlowTriggerContribution[];
  readonly getConditions: () => readonly FlowConditionContribution[];
  readonly listCommands: () => readonly EngineCommandMetadata[];
  readonly dispatchCommand: (id: string, input: Record<string, unknown>) => Promise<unknown>;
  readonly extractProducedRefs?: (result: unknown) => readonly string[];
  readonly onChange?: (event: FlowChangedEvent) => void;
  readonly onNotify?: (notice: EngineNotice) => void;
  readonly schedulePeriodic?: (fn: () => void | Promise<void>, intervalMs: number) => () => void;
  readonly onContributionsChange?: (handler: (point: string) => void) => () => void;
  readonly headless?: boolean;
  readonly isDraining?: () => boolean;
  readonly onError?: (err: unknown) => void;
  readonly clock?: EngineClock;
  readonly checkIntervalMs?: number;
  readonly drainRetryMs?: number;
  readonly evaluationTimeoutMs?: number;
  readonly maxAttempts?: number;
  readonly retryBackoffMs?: readonly number[];
  readonly maxLogEntries?: number;
  readonly maxFinishedRules?: number;
  readonly maxHandledKeys?: number;
  readonly maxPending?: number;
  readonly scanOverlapMs?: number;
  readonly rateLimitMaxRuns?: number;
  readonly rateLimitWindowMs?: number;
  readonly recentRunTtlMs?: number;
  readonly maxRecentRuns?: number;
}

export interface QueuedOccurrence {
  readonly occurrence: FlowOccurrence;
  readonly synthetic?: boolean;
  readonly userTriggered?: boolean;
  readonly causalChain: readonly string[];
}

export interface PersistedRunState {
  readonly runId: string;
  readonly occurrence: FlowOccurrence;
  readonly synthetic?: boolean;
  readonly userTriggered: boolean;
  readonly startedAt: number;
  readonly nextActionIndex: number;
  /** 1-based attempt count for the current action. */
  readonly attempt: number;
  readonly nextRetryAt?: number;
  readonly lastError?: string;
  readonly producedRefs: readonly string[];
  readonly causalChain: readonly string[];
  readonly state: "dispatching" | "retry_wait";
}

export interface PersistedFailedProgress {
  readonly occurrence: FlowOccurrence;
  readonly nextActionIndex: number;
  readonly producedRefs: readonly string[];
  readonly interrupted: boolean;
  readonly failedAt: number;
}

export interface PersistedFlowRule {
  readonly id: string;
  readonly name?: string;
  readonly on: string;
  readonly onParams?: Record<string, unknown>;
  readonly when?: readonly FlowRuleConditionInput[];
  readonly do: readonly FlowRuleActionInput[];
  readonly once: boolean;
  readonly checkNow?: boolean;
  readonly scope?: FlowScope;
  readonly tags?: readonly string[];
  readonly status: FlowRuleStatus;
  readonly reason?: string;
  readonly reasonCode?: FlowReasonCode;
  readonly reasonDetail?: string;
  readonly waitingFor?: FlowConditionResult["waitingFor"];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastCheckedAt?: number;
  readonly lastScanAt?: number;
  readonly baselineAt: number;
  readonly lastBlockedNotifiedReason?: string;
  readonly pending: readonly QueuedOccurrence[];
  readonly activeRun?: PersistedRunState;
  readonly failedProgress?: PersistedFailedProgress;
  readonly runTimestamps: readonly number[];
}

export interface PersistedHandledKeys {
  readonly entries: readonly { readonly key: string; readonly at: number }[];
  /** Any non-synthetic occurrence strictly older than this timestamp is treated as already handled. */
  readonly floorAt?: number;
  /** Keys evicted at exact timestamp `floorAt` so ties never re-fire. */
  readonly floorKeys?: readonly string[];
}

export interface RecentRunRecord {
  readonly ruleId: string;
  readonly refs: readonly string[];
  readonly chain: readonly string[];
  readonly at: number;
}

export const RULE_KEY_PREFIX = "rule:";
export const LOG_KEY_PREFIX = "log:";
export const HANDLED_KEY_PREFIX = "handled:";
export const RECENT_RUNS_KEY = "meta:recent_runs";

export function toRuleView(rule: PersistedFlowRule): FlowRuleView {
  return {
    id: rule.id,
    ...(rule.name !== undefined ? { name: rule.name } : {}),
    on: rule.on,
    ...(rule.onParams !== undefined ? { onParams: rule.onParams } : {}),
    ...(rule.when !== undefined ? { when: rule.when } : {}),
    do: rule.do,
    once: rule.once,
    ...(rule.checkNow !== undefined ? { checkNow: rule.checkNow } : {}),
    ...(rule.scope !== undefined ? { scope: rule.scope } : {}),
    ...(rule.tags !== undefined ? { tags: rule.tags } : {}),
    status: rule.status,
    ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
    ...(rule.reasonCode !== undefined ? { reasonCode: rule.reasonCode } : {}),
    ...(rule.reasonDetail !== undefined ? { reasonDetail: rule.reasonDetail } : {}),
    ...(rule.waitingFor !== undefined ? { waitingFor: rule.waitingFor } : {}),
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
    ...(rule.lastCheckedAt !== undefined ? { lastCheckedAt: rule.lastCheckedAt } : {}),
  };
}
