/**
 * Generic rule-flow contract. Zero dependencies.
 *
 * Plugins contribute triggers to `FLOW_TRIGGER_POINT` and conditions to
 * `FLOW_CONDITION_POINT`. Actions are ordinary commands contributed to the
 * `command` extension point with `automationAction: true`.
 */
export const FLOW_TRIGGER_POINT = "flow.trigger";
export const FLOW_CONDITION_POINT = "flow.condition";
export const FLOW_SERVICE = "flow";
export const FLOW_CHANGED_TOPIC = "flow.changed";

/**
 * Minimal JSON Schema subset matching `@mira/ui-api`'s `JsonSchema` so this
 * contract package stays dependency-free.
 */
export interface FlowJsonSchema {
  readonly type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  readonly format?: string;
  readonly description?: string;
  readonly properties?: Readonly<Record<string, FlowJsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: FlowJsonSchema;
  readonly enum?: readonly (string | number | boolean)[];
  readonly default?: unknown;
  readonly additionalProperties?: boolean | FlowJsonSchema;
}

export interface FlowScope {
  readonly cwd?: string;
}

export interface FlowOccurrence {
  /**
   * Stable identifier: the same real-world event must yield the same key from
   * both live delivery and recovery scans. A later distinct repeat after a
   * reset must yield a new key.
   */
  readonly key: string;
  /** Epoch ms when the occurrence happened. */
  readonly at: number;
  readonly summary?: string;
  readonly data: Record<string, unknown>;
  /** Opaque ids this occurrence relates to, used for causal cycle detection. */
  readonly refs?: readonly string[];
}

export interface FlowTriggerSubscribeInput {
  readonly scope: FlowScope;
  readonly params: Record<string, unknown>;
  emit(occurrence: FlowOccurrence): void;
}

export interface FlowTriggerScanInput {
  readonly scope: FlowScope;
  readonly params: Record<string, unknown>;
  readonly since: number;
  readonly signal: AbortSignal;
}

export interface FlowTriggerContribution {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly paramsSchema: FlowJsonSchema;
  readonly dataSchema?: FlowJsonSchema;
  subscribe?(input: FlowTriggerSubscribeInput): () => void;
  /** Recover occurrences from current state (covers downtime and missed events). */
  scan?(input: FlowTriggerScanInput): Promise<readonly FlowOccurrence[]>;
}

export interface FlowConditionWaitingRef {
  readonly id: string;
  readonly title?: string;
  readonly state?: string;
}

/**
 * Condition outcome:
 * - `met`: continue evaluating / execute actions.
 * - `waiting`: keep the occurrence and re-check later.
 * - `unmet`: drop this occurrence.
 * - `blocked`: keep it, do not run, notify once per distinct reason, re-check later.
 */
export interface FlowConditionResult {
  readonly status: "met" | "waiting" | "unmet" | "blocked";
  readonly reason: string;
  /**
   * Only meaningful with `status: "unmet"`: the rule can never match again, so
   * the engine ends it as `cancelled` with `reason` shown as given (no notice).
   */
  readonly final?: boolean;
  readonly waitingFor?: readonly FlowConditionWaitingRef[];
}

export interface FlowConditionEvaluateInput {
  readonly scope: FlowScope;
  readonly params: Record<string, unknown>;
  readonly occurrence: FlowOccurrence;
  readonly signal: AbortSignal;
}

export interface FlowConditionContribution {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly paramsSchema: FlowJsonSchema;
  evaluate(input: FlowConditionEvaluateInput): Promise<FlowConditionResult>;
}

export interface FlowRuleConditionInput {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface FlowRuleActionInput {
  readonly command: string;
  readonly args?: Record<string, unknown>;
}

export interface FlowRuleInput {
  readonly name?: string;
  readonly on: string;
  readonly onParams?: Record<string, unknown>;
  readonly when?: readonly ({ readonly type: string } & Record<string, unknown>)[];
  readonly do: readonly FlowRuleActionInput[];
  /** Defaults to true. */
  readonly once?: boolean;
  /** Also evaluate right after creation with a synthetic occurrence. */
  readonly checkNow?: boolean;
  readonly scope?: FlowScope;
  /** Opaque labels for lookup by other plugins. */
  readonly tags?: readonly string[];
}

export type FlowRuleStatus =
  | "waiting"
  | "blocked"
  | "running"
  | "done"
  | "failed"
  | "cancelled";

export interface FlowRuleView extends FlowRuleInput {
  readonly id: string;
  readonly status: FlowRuleStatus;
  readonly reason?: string;
  /**
   * Optional stable code for engine-produced reasons (for example `interrupted`,
   * `cycle`, `rate_limited`, `attempts_exhausted`, `scan_error`, `condition_error`,
   * `contribution_missing`, `action_invalid`, `cancelled`).
   */
  readonly reasonCode?: string;
  /**
   * Raw message returned by a refused or failed action (without engine prefixes
   * such as `Skipped (code):` or attempt counts). Set while waiting for a retry
   * and when `reasonCode` is `attempts_exhausted`; omitted otherwise.
   */
  readonly reasonDetail?: string;
  readonly waitingFor?: FlowConditionResult["waitingFor"];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastCheckedAt?: number;
}

export interface FlowLogEntry {
  readonly at: number;
  readonly lastAt?: number;
  readonly count?: number;
  readonly kind: "evaluation" | "run";
  readonly outcome: string;
  readonly reason: string;
  readonly occurrenceKey?: string;
  readonly action?: string;
  readonly attempt?: number;
  readonly refs?: readonly string[];
}

export interface FlowListFilter {
  readonly tag?: string;
  readonly cwd?: string;
  readonly includeFinished?: boolean;
}

export interface FlowRuleDetail {
  readonly rule: FlowRuleView;
  readonly log: readonly FlowLogEntry[];
}

export interface FlowChangedEvent {
  readonly ruleId: string;
  readonly action: "created" | "updated" | "cancelled" | "running" | "done" | "failed";
  readonly rule: FlowRuleView;
  readonly timestamp: number;
}

export interface FlowService {
  create(input: FlowRuleInput): Promise<FlowRuleView>;
  list(filter?: FlowListFilter): Promise<readonly FlowRuleView[]>;
  get(id: string): Promise<FlowRuleDetail | undefined>;
  cancel(id: string): Promise<FlowRuleView>;
  /** User-requested run: skips conditions, normal dispatch, still at most once for a once-rule. */
  run(id: string): Promise<FlowRuleView>;
  check(id?: string): Promise<void>;
}
