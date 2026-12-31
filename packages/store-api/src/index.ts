export interface KvStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(prefix?: string): Promise<readonly string[]>;
  /** Optional batch prefix scan returning both keys and parsed values in a single query. */
  listEntries?<T = unknown>(
    prefix?: string,
  ): Promise<readonly { readonly key: string; readonly value: T }[]>;
}

export interface StoredEvent<TPayload = unknown> {
  readonly seq: number;
  readonly id: string;
  readonly type: string;
  readonly timestamp: number;
  readonly streamId?: string;
  readonly payload: TPayload;
}

export interface EventAppendInput<TPayload = unknown> {
  readonly id?: string;
  readonly type: string;
  readonly timestamp?: number;
  readonly streamId?: string;
  readonly payload: TPayload;
}

export interface EventQuery {
  readonly streamId?: string;
  readonly type?: string;
  /** Optional filter matching the inner runtime event kind (`payload.event.type` or `payload.type`). */
  readonly eventKinds?: readonly string[];
  readonly afterSeq?: number;
  readonly beforeSeq?: number;
  readonly sinceTimestamp?: number;
  readonly order?: "asc" | "desc";
  readonly limit?: number;
}

export interface EventLog {
  append<TPayload = unknown>(
    event: EventAppendInput<TPayload>,
  ): Promise<StoredEvent<TPayload>>;
  /** Optional batched append executed inside a single transaction. */
  appendBatch?<TPayload = unknown>(
    events: readonly EventAppendInput<TPayload>[],
  ): Promise<readonly StoredEvent<TPayload>[]>;
  read<TPayload = unknown>(
    query?: EventQuery,
  ): Promise<readonly StoredEvent<TPayload>[]>;
  /**
   * Deletes all events belonging to `streamId` whose monotonic `seq` is greater
   * than or equal to `fromSeqInclusive`. Returns the number of deleted rows.
   */
  deleteFromSeq(streamId: string, fromSeqInclusive: number): Promise<number>;
  /** Optional batch lookup returning the set of streamIds that have at least one stored event. */
  listNonEmptyStreams?(): Promise<ReadonlySet<string>>;
}

export type InboxKind =
  | "agent.result"
  | "agent.message"
  | "agent.progress"
  | "agent.cc"
  | "job.finished"
  | "job.notify"
  | "schedule.result"
  | "secretary.update"
  | "system.notice";

export interface InboxRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: InboxKind;
  readonly sourceId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly deliveredAt?: number;
  readonly attempt: number;
}

export interface InboxInsertInput {
  readonly id?: string;
  readonly sessionId: string;
  readonly kind: InboxKind;
  readonly sourceId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt?: number;
}

export interface InboxStore {
  insert(item: InboxInsertInput): Promise<InboxRecord>;
  list(
    sessionId: string,
    options?: { readonly includeDelivered?: boolean },
  ): Promise<readonly InboxRecord[]>;
  listAllPending(): Promise<readonly InboxRecord[]>;
  markDelivered(ids: readonly string[], deliveredAt?: number): Promise<number>;
  /** Permanently withdraws/deletes specific inbox items by id (e.g. stale silence notices). */
  delete?(ids: readonly string[]): Promise<number>;
  incrementAttempt(ids: readonly string[]): Promise<void>;
  clear(
    sessionId: string,
    options?: { readonly includeDelivered?: boolean },
  ): Promise<number>;
}

export type AgentStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "idle"
  | "aborted"
  | "expired"
  | "failed"
  | "killed";

export type AgentDirectFixSeverity = "P0" | "P1" | "P2";

export interface AgentDirectFixItem {
  readonly file: string;
  readonly line?: number;
  readonly problem: string;
  readonly expected: string;
  readonly severity: AgentDirectFixSeverity;
}

export interface AgentDirectFixRoundSummary {
  readonly round: number;
  readonly at: number;
  readonly items: readonly AgentDirectFixItem[];
  readonly verify?: string;
}

export interface AgentDirectFixState {
  readonly rounds: number;
  readonly lastAt: number;
  readonly pendingRecheck?: boolean;
  readonly reviewerName?: string;
  readonly history?: readonly AgentDirectFixRoundSummary[];
}

export type AgentVerdictOutcome = "pass" | "changes_requested" | "fail";

export type AgentVerdictKind = "gate" | "review";

export interface AgentVerdictFinding {
  readonly file?: string;
  readonly line?: number;
  readonly problem: string;
  readonly severity?: string;
}

export interface AgentVerdict {
  readonly outcome: AgentVerdictOutcome;
  readonly kind: AgentVerdictKind;
  readonly commit?: string;
  readonly treeHash?: string;
  readonly findings: readonly AgentVerdictFinding[];
  readonly role: string;
  readonly vendor?: string;
  readonly servedModel?: string;
  readonly at: number;
}

export type AgentTerminationBy = "user" | "lead" | "watch" | "system";

export const AGENT_FAILURE_REASONS = [
  "capability",
  "permission",
  "quota_model",
  "timeout",
  "task_failed",
] as const;

export type AgentFailureReason = (typeof AGENT_FAILURE_REASONS)[number];

export function isAgentFailureReason(value: unknown): value is AgentFailureReason {
  return (
    typeof value === "string" &&
    (AGENT_FAILURE_REASONS as readonly string[]).includes(value)
  );
}

export interface AgentTerminationRecord {
  readonly by: AgentTerminationBy;
  readonly trigger: string;
  readonly value?: string | number;
  /** Optional raw termination reason provided by user/lead/system (trimmed, omitted when empty). */
  readonly reason?: string;
  readonly at: number;
}

export interface AgentModelSwitchConflict {
  readonly vendor: string;
  readonly authors: readonly string[];
}

export interface AgentModelSwitchRecord {
  /** Original requested/role model ref string (e.g. `magpie/group/x`). */
  readonly from?: string;
  /** Concrete target model resolved from `from` when `from` was a routing group. */
  readonly fromResolved?: string;
  /** Effective model ref string selected after switching. */
  readonly to: string;
  /** Concrete target model resolved from `to` when `to` was a routing group. */
  readonly toResolved?: string;
  /** Vendor of the effective model after switching. */
  readonly toVendor?: string;
  readonly reason: "cross_vendor";
  /** Conflicting authors grouped by vendor (deduplicated actor names; lead is `"lead"`). */
  readonly conflicts: readonly AgentModelSwitchConflict[];
  readonly at: number;
}

export type AgentQueueReason =
  | "global_capacity"
  | "project_capacity"
  | "waiting_review_target";

export interface AgentQueueWaitingTarget {
  readonly agentId: string;
  readonly name: string;
}

export interface AgentQueueHolder {
  readonly agentId: string;
  readonly name: string;
  readonly role: string;
  readonly parentSessionId: string;
  readonly rootSessionId: string;
  readonly sessionTitle?: string;
  readonly projectName?: string;
}

export interface AgentQueueTuningHint {
  readonly configKey: "team.maxConcurrent";
  readonly showAt: number;
}

export interface HeavyTaskHolder {
  readonly sessionId?: string;
  readonly sessionTitle?: string;
  readonly projectName?: string;
  readonly command: string;
  readonly since: number;
  readonly pid?: number;
}

export interface HeavyTaskWaitInfo {
  readonly reason: "heavy_slot";
  readonly since: number;
  readonly limit: number;
  readonly ahead: number;
  readonly holders: readonly HeavyTaskHolder[];
}

export interface AgentQueueInfo {
  readonly reason: AgentQueueReason;
  readonly resuming?: true;
  readonly queuedAt: number;
  readonly inUse: number;
  /** Effective concurrency cap for this scope, or `null` when unlimited. */
  readonly limit: number | null;
  readonly totalQueued: number;
  readonly ahead?: number;
  readonly waitingFor?: readonly AgentQueueWaitingTarget[];
  readonly holders: readonly AgentQueueHolder[];
  readonly tuning?: AgentQueueTuningHint;
}

export interface SessionAgentQueueItem {
  readonly agentId: string;
  readonly name: string;
  readonly role: string;
  readonly queue: AgentQueueInfo;
}

export interface SessionAgentQueueSummary {
  readonly running: number;
  readonly waitingApproval: number;
  readonly queued: number;
  readonly items: readonly SessionAgentQueueItem[];
}

export interface AgentRecord {
  readonly id: string;
  readonly name: string;
  readonly parentSessionId: string;
  readonly childSessionId?: string;
  /** Optional outcome thread ID from `team://plan` bound to this agent (e.g. `"backend"`, `"logs"`). */
  readonly threadId?: string;
  readonly role: string;
  readonly model?: string;
  /**
   * Latest upstream model identity that actually served this agent (resolved by a routing gateway
   * or concrete direct model). Updated when follow-up/continuation turns route to a different model;
   * for frozen verification provenance, prefer `verdict.servedModel` and `verdict.vendor`.
   */
  readonly servedModel?: string;
  /** Ordered models served during this agent's run (oldest first, consecutive duplicates collapsed). */
  readonly servedModels?: readonly string[];
  readonly thinkingLevel?: string;
  readonly status: AgentStatus;
  readonly assignment: string;
  readonly context?: string;
  readonly solutionSpace?: string;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly isolation?: Readonly<Record<string, unknown>>;
  readonly requestCount: number;
  readonly requestBudget?: number;
  readonly tokens: number;
  readonly cost: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly continuationCount: number;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly lastActivityAt: number;
  readonly lastActivity?: string;
  readonly yieldData?: unknown;
  readonly error?: string;
  /** Structured failure category recorded when `status === "failed"`. */
  readonly failureReason?: AgentFailureReason;
  /** ID of the replacement agent that took over this work, or `"lead"` when handled directly by the lead. */
  readonly takenOverBy?: string;
  /** Timestamp (ms) when `takenOverBy` was recorded. */
  readonly takenOverAt?: number;
  /** True when the subagent ended its turn without calling `yield` (informal / early proxy reply); not counted as completed. */
  readonly reportedEarly?: boolean;
  /** True while TeamWatchService considers the running/waiting agent stalled; cleared on next activity. */
  readonly stalled?: boolean;
  readonly stalledAt?: number;
  readonly stallReason?: string;
  /** Chinese reason for the lead's context (inbox body); UIs render `reasonCode` via i18n instead. */
  readonly reasonText?: string;
  /**
   * Machine-readable reason for non-completed / stalled states. UIs map it to
   * localized copy; never parse `reasonText`.
   */
  readonly reasonCode?: AgentReasonCode;
  /** Parameters for `reasonCode` copy (e.g. `minutes` for stalls); `error` is raw detail for tooltips/logs only. */
  readonly reasonParams?: AgentReasonParams;
  /** Timestamp when a non-active attention item (e.g. `failed`) was dismissed or superseded so it no longer counts as pending attention, while preserving its historical status. */
  readonly dismissedAt?: number;
  /** Computed runtime-capability flag indicating whether this agent can switch model and continue in-place preserving its conversation history. */
  readonly inPlaceRecoverable?: boolean;
  /** Peer agent names or IDs explicitly assigned for review by this agent (`task.tasks[].reviews`). */
  readonly reviews?: readonly string[];
  /** Peer agent IDs whose `/diff` or `/files` were inspected by this agent during the current assignment lifecycle. */
  readonly reviewedTargets?: readonly string[];
  /** Per-reviewer direct-fix round counter and recheck state stored on the target author record (`reviewerAgentId -> state`). */
  readonly directFix?: Readonly<Record<string, AgentDirectFixState>>;
  /** Structured verification verdict submitted via `yield` by a review/qa (`reviewsPeers`) role. */
  readonly verdict?: AgentVerdict;
  /** Structured termination record written when an agent is killed or stopped. */
  readonly termination?: AgentTerminationRecord;
  /** Computed queue state (never persisted) on `queued` agents and `waiting_approval` agents waiting for a slot to deliver a resolved decision. */
  readonly queue?: AgentQueueInfo;
  /** Computed heavy-task slot wait state (never persisted), matched by `childSessionId`. */
  readonly heavyWait?: HeavyTaskWaitInfo;
  /** Structured record written when a verifier's model was automatically switched (e.g. cross-vendor rule). */
  readonly modelSwitch?: AgentModelSwitchRecord;
  readonly depth: number;
}

export type AgentReasonCode =
  | "reported_early"
  | "aborted"
  | "aborted_restart"
  | "failed"
  | "killed"
  | "expired"
  | "stalled"
  | "stalled_external_wait";

export interface AgentReasonParams {
  readonly minutes?: number;
  readonly error?: string;
}

export interface AgentQuery {
  readonly parentSessionId?: string;
  readonly status?: AgentStatus | readonly AgentStatus[];
}

export interface AgentProgressPatch {
  readonly id: string;
  readonly requestCount: number;
  readonly tokens: number;
  readonly cost: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly lastActivityAt: number;
  readonly lastActivity?: string;
}

export interface AgentStore {
  upsert(record: AgentRecord): Promise<void>;
  updateProgress?(patch: AgentProgressPatch): Promise<boolean>;
  get(id: string): Promise<AgentRecord | undefined>;
  getByChildSessionId(childSessionId: string): Promise<AgentRecord | undefined>;
  list(query?: AgentQuery): Promise<readonly AgentRecord[]>;
  delete(id: string): Promise<boolean>;
}

export interface SessionSearchDocument {
  readonly sessionId: string;
  readonly cwd: string;
  readonly projectCwd?: string;
  readonly title: string;
  readonly recap: string;
  readonly content: string;
  readonly updatedAt: number;
  /** Last event_log `seq` already incorporated into `content`, persisted for incremental resume after restart. */
  readonly lastIndexedSeq?: number;
}

export interface SessionSearchHit {
  readonly sessionId: string;
  readonly rank: number;
  readonly snippet?: string;
}

export interface SessionSearchDocState {
  readonly lastIndexedSeq: number;
  readonly content: string;
}

export interface SessionSearchStore {
  upsert(doc: SessionSearchDocument): Promise<void>;
  remove(sessionId: string): Promise<boolean>;
  search(
    query: string,
    options?: { readonly limit?: number },
  ): Promise<readonly SessionSearchHit[]>;
  /** Optional lookup of persisted incremental indexing cursor + content for a session. */
  getDocState?(sessionId: string): Promise<SessionSearchDocState | undefined>;
}

export interface PromptHistoryRecord {
  readonly id: string;
  readonly text: string;
  readonly cwd?: string;
  readonly count: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PromptHistoryRecordInput {
  readonly text: string;
  readonly cwd?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly count?: number;
}

export interface PromptHistorySearchOptions {
  readonly query?: string;
  readonly cwd?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface PromptHistoryStore {
  record(
    input: PromptHistoryRecordInput,
    options?: { readonly maxEntries?: number },
  ): Promise<PromptHistoryRecord>;
  search(
    options?: PromptHistorySearchOptions,
  ): Promise<readonly PromptHistoryRecord[]>;
  count(): Promise<number>;
  prune(maxEntries: number): Promise<number>;
  deleteByCwd?(cwd: string): Promise<number>;
}

export interface CommandUsageRecord {
  readonly name: string;
  readonly count: number;
  readonly lastUsedAt: number;
}

export interface CommandUsageStore {
  record(name: string, usedAt?: number): Promise<CommandUsageRecord>;
  get(name: string): Promise<CommandUsageRecord | undefined>;
  list(): Promise<readonly CommandUsageRecord[]>;
}

/**
 * Unattended ledger entry kind:
 * - `"decision"`: autonomous decision made while user was away
 * - `"blocker"`: pending item requiring human decision / confirmation
 * - `"incident"`: runtime failure / stall / auto-continue cap (visible in ledger, report, and briefing, never enters pending decisions)
 */
export type UnattendedLedgerKind = "decision" | "blocker" | "incident";
export type UnattendedLedgerSource = "lead" | "subagent" | "ask" | "system" | "user";
export type UnattendedAlertKind = "stalled" | "approval_needed";

export type UnattendedDeciderKind = "user" | "secretary" | "external" | "session";

export interface UnattendedDecider {
  readonly kind: UnattendedDeciderKind;
  readonly id?: string;
  readonly label?: string;
}

export type UnattendedDecisionStatus = "active" | "reversed" | "withdrawn";

export type UnattendedDeliveryState = "pending" | "delivered" | "undelivered";

export interface UnattendedDeliveryInfo {
  readonly state: UnattendedDeliveryState;
  readonly attempts: number;
  readonly error?: string;
  readonly sessionId?: string;
  readonly updatedAt?: number;
}

export interface UnattendedOptionItem {
  readonly label: string;
  readonly consequence?: string;
}

export interface UnattendedLedgerEntry {
  readonly id: string;
  readonly code?: string;
  readonly batchId?: string;
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly kind: UnattendedLedgerKind;
  readonly summary: string;
  readonly detail?: string;
  /** Structured decision fields */
  readonly topic?: string;
  readonly choice?: string;
  readonly basis?: string;
  /** Who made this delegated/reversal decision. */
  readonly decider?: UnattendedDecider;
  /** Stable deduplication key matching the pendingId (`ask:<id>` / `approval:<id>`). */
  readonly eventKey?: string;
  /** Whether this decision can be reversed; `undefined` means unknown (e.g. legacy rows). */
  readonly reversible?: boolean;
  readonly irreversibleReason?: string;
  /** Lifecycle status for decisions (`active` | `reversed` | `withdrawn`). */
  readonly status?: UnattendedDecisionStatus;
  /** Entry ID that this reversal decision reverses. */
  readonly reversesId?: string;
  /** Entry ID of the reversal decision that superseded this entry. */
  readonly reversedById?: string;
  /** Delivery tracking for user reversal decisions sent back to the session. */
  readonly delivery?: UnattendedDeliveryInfo;
  /** Timestamp (epoch ms) when the user explicitly marked this decision as seen. */
  readonly seenAt?: number;
  /** Structured blocker fields */
  readonly point?: string;
  readonly question?: string;
  readonly options?: readonly UnattendedOptionItem[];
  readonly recommend?: string;
  readonly resume?: string;
  readonly scene?: string;
  readonly issue?: string;
  /** Number of times this deduplicated entry was hit (defaults to 1 when omitted). */
  readonly occurrences?: number;
  /** Canonical SHA-256 fingerprint of the full tool call input for hard-gate single-use authorization. */
  readonly inputFingerprint?: string;
  /** Canonical tool name for hard-gate single-use authorization. */
  readonly toolName?: string;
  /** Approval request IDs already folded into an auto-allow summary entry (dedup guard). */
  readonly foldedApprovalIds?: readonly string[];
  readonly source: UnattendedLedgerSource;
  readonly resolved: boolean;
  readonly resolvedChoice?: string;
  readonly resolvedNote?: string;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}

export interface UnattendedLedgerQuery {
  readonly repoRoot?: string;
  readonly sessionId?: string;
  readonly batchId?: string;
  readonly kind?: UnattendedLedgerKind;
  readonly includeResolved?: boolean;
  readonly deciderKind?: UnattendedDeciderKind;
  readonly status?: UnattendedDecisionStatus;
  readonly unseenOnly?: boolean;
}

export interface UnattendedStateRecord {
  readonly scope: string;
  readonly batchId?: string;
  readonly repoRoot?: string;
  readonly on: boolean;
  readonly note?: string;
  readonly alert?: UnattendedAlertKind;
  readonly startedAt?: number;
  readonly autoContinueCount: number;
  readonly noToolTurns: number;
  readonly updatedAt: number;
}

export interface UnattendedLedgerFoldPatch {
  readonly summary?: string;
  readonly detail?: string;
  readonly point?: string;
  readonly question?: string;
  readonly resume?: string;
  readonly scene?: string;
  readonly inputFingerprint?: string;
  readonly toolName?: string;
  readonly foldedApprovalIds?: readonly string[];
  /** When true, clears `seenAt` so newly folded activity is surfaced as unseen again. */
  readonly clearSeenAt?: boolean;
}

export interface UnattendedDecisionEnrichPatch {
  readonly basis?: string;
  readonly detail?: string;
  /** Only tightening (`true`/`undefined` -> `false`) is honored; never loosened. */
  readonly reversible?: boolean;
  readonly irreversibleReason?: string;
}

export interface UnattendedDecisionSeenFilter {
  readonly ids?: readonly string[];
  readonly repoRoot?: string;
  readonly sessionId?: string;
  readonly deciderKind?: UnattendedDeciderKind;
  readonly status?: UnattendedDecisionStatus;
  readonly all?: boolean;
}

export type UnattendedReverseAtomicResult =
  | {
      readonly ok: true;
      readonly original: UnattendedLedgerEntry;
      readonly reversal: UnattendedLedgerEntry;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "not_decision" | "already_reversed" | "irreversible";
      readonly entry?: UnattendedLedgerEntry;
    };

export interface UnattendedClearLedgerOptions {
  /** When true (explicit project removal by user), purge even protected unseen/undelivered rows. */
  readonly force?: boolean;
}

export interface UnattendedStore {
  upsertState(record: UnattendedStateRecord): Promise<void>;
  getState(scope: string): Promise<UnattendedStateRecord | undefined>;
  listStates(): Promise<readonly UnattendedStateRecord[]>;
  deleteState(scope: string): Promise<boolean>;
  insertLedger(entry: UnattendedLedgerEntry): Promise<UnattendedLedgerEntry>;
  insertLedgerIfAbsentByEventKey?(
    entry: UnattendedLedgerEntry,
  ): Promise<{ readonly entry: UnattendedLedgerEntry; readonly inserted: boolean }>;
  getLedgerByEventKey?(eventKey: string): Promise<UnattendedLedgerEntry | undefined>;
  enrichDecisionByEventKey?(
    eventKey: string,
    patch: UnattendedDecisionEnrichPatch,
  ): Promise<UnattendedLedgerEntry | undefined>;
  reverseDecisionAtomic?(
    originalId: string,
    nextStatus: "reversed" | "withdrawn",
    reversalEntry: UnattendedLedgerEntry,
    seenAt?: number,
  ): Promise<UnattendedReverseAtomicResult>;
  claimDeliveryAttempt?(
    id: string,
    updatedAt?: number,
  ): Promise<{ readonly claimed: boolean; readonly entry?: UnattendedLedgerEntry }>;
  updateDeliveryState?(
    id: string,
    state: UnattendedDeliveryState,
    opts?: {
      readonly error?: string;
      readonly sessionId?: string;
      readonly updatedAt?: number;
    },
  ): Promise<UnattendedLedgerEntry | undefined>;
  markPendingDeliveriesUndelivered?(
    error: string,
    updatedAt?: number,
  ): Promise<number>;
  markDecisionsSeen?(
    filter: UnattendedDecisionSeenFilter,
    seenAt?: number,
  ): Promise<{ readonly updatedCount: number; readonly updatedIds: readonly string[] }>;
  updateLedgerOccurrences?(
    id: string,
    occurrences: number,
    patch?: UnattendedLedgerFoldPatch,
  ): Promise<boolean>;
  getLedger(id: string): Promise<UnattendedLedgerEntry | undefined>;
  listLedger(query?: UnattendedLedgerQuery): Promise<readonly UnattendedLedgerEntry[]>;
  resolveLedger(
    id: string,
    note?: string,
    resolvedAt?: number,
    choice?: string,
  ): Promise<boolean>;
  clearLedgerForRepo(
    repoRoot: string,
    options?: UnattendedClearLedgerOptions,
  ): Promise<number>;
}

export type AutopilotMode = "batch" | "rolling";

export type AutopilotStoppedReason =
  | "user"
  | "no_items"
  | "failure_rate"
  | "target_reached"
  | "drained";

export type AutopilotItemState =
  | "running"
  | "merged"
  | "completed"
  | "pr_open"
  | "failed"
  | "taken_over"
  | "skipped"
  | "stopped";

export type AutopilotEventKind =
  | "ask_pending"
  | "approval_pending"
  | "batch_approval_pending"
  | "session_stalled"
  | "session_interrupted"
  | "session_failed"
  | "session_blocked"
  | "issue_on_hold"
  | "pr_open"
  | "item_pr_merged"
  | "item_started"
  | "item_merged"
  | "item_completed"
  | "item_progress"
  | "issue_updated"
  | "user_interjected"
  | "item_taken_over"
  | "item_reattached"
  | "batch_started"
  | "batch_completed"
  | "intake_paused"
  | "intake_resumed"
  | "dispatch_held"
  | "dispatch_resumed"
  | "driver_changed"
  | "autopilot_standby"
  | "autopilot_stopped";

export interface AutopilotQueueHoldRecord {
  /** Timestamp (ms) when the current dispatch hold began. */
  readonly since: number;
  /** Batch mode only: how many issues are still owed to the current batch. */
  readonly batchRemaining?: number;
}

export interface AutopilotPendingBatchCandidateRecord {
  readonly issueId: string;
  readonly title: string;
}

export interface AutopilotPendingBatchApprovalRecord {
  readonly nextBatch: number;
  readonly candidates: readonly AutopilotPendingBatchCandidateRecord[];
}

/** External-driver liveness and automatic takeovers. */
export interface AutopilotDriverWatchRecord {
  readonly lastActivityAt?: number;
  /** Last event seq handed to the external driver. */
  readonly cursor?: number;
  /** Set once the user was told the secretary cannot take over the pending items. */
  readonly unavailableNotified?: boolean;
  readonly takeovers?: readonly AutopilotDriverTakeoverRecord[];
}

export interface AutopilotDriverTakeoverRecord {
  readonly at: number;
  readonly fromDriverId: string;
  readonly fromDriverLabel: string;
  readonly toDriverId: string;
  readonly idleMs: number;
  readonly pendingCount: number;
}

export interface AutopilotRunRecord {
  readonly cwd: string;
  readonly enabled: boolean;
  readonly mode: AutopilotMode;
  readonly batchSize: number;
  readonly currentBatch: number;
  readonly driverId?: string;
  readonly driverLabel?: string;
  /** Monotonic per-cwd driver generation; never reset, survives stop/start/restart. */
  readonly driverEpoch?: number;
  /** True once a driver switch happened during the current run; reset on start. */
  readonly driverSwitched?: boolean;
  readonly driverWatch?: AutopilotDriverWatchRecord;
  readonly confirmBatches?: boolean;
  readonly pendingBatchApproval?: AutopilotPendingBatchApprovalRecord;
  readonly queuedIds?: readonly string[];
  /** Issues to deliver before stopping; absent means no limit. */
  readonly targetCount?: number;
  /** The run is limited to explicitly requested ids and never polls the board. */
  readonly idsOnly?: boolean;
  /** Finish work in flight without starting anything new, then stop. */
  readonly draining?: boolean;
  /** Dispatch held because the global teammate queue is long. */
  readonly queueHold?: AutopilotQueueHoldRecord;
  readonly stoppedReason?: AutopilotStoppedReason;
  readonly pausedAutomationIds: readonly string[];
  readonly consecutiveHighFailureBatches: number;
  readonly waitingForSession?: boolean;
  readonly updatedAt: number;
}

/** Last known issue content, kept so a restart does not repeat change notices. */
export interface AutopilotIssueSnapshotRecord {
  readonly status: "open" | "blocked" | "closed";
  readonly contentHash: string;
  readonly lastCommentAt: number;
  readonly checkedAt: number;
  /** Time ranges in which the session wrote to the tracker; `null` end means still running. */
  readonly ownWrites: readonly (readonly [start: number, end: number | null])[];
  /** The session was paused because the issue was closed or blocked. */
  readonly held?: boolean;
}

/**
 * Persisted user-wait metadata for a running autopilot item so `since` and
 * the reminder schedule survive Core restarts if the session raises an
 * equivalent `userOnly` ask/approval again.
 */
export interface AutopilotUserWaitRecord {
  /** Epoch ms when the current user-wait began. */
  readonly since: number;
  /** Stable fingerprint of the pending `userOnly` request (for restart matching). */
  readonly fingerprint: string;
  /** Number of reminder notifications already sent during this wait. */
  readonly reminderCount: number;
  /** Epoch ms of the most recent reminder notification, if any. */
  readonly lastRemindedAt?: number;
}

export interface AutopilotBlockerRef {
  readonly id: string;
  readonly title?: string;
}

/** Moments Core observed on an item that cannot be derived from its start and finish times. */
export interface AutopilotTimelineRecord {
  /** `closed_undelivered`: the session was closed before it delivered anything. */
  readonly kind: "waiting" | "resumed" | "pr_opened" | "pr_merged" | "closed_undelivered";
  readonly at: number;
}

export interface AutopilotItemRecord {
  readonly cwd: string;
  readonly batch: number;
  readonly issueId: string;
  readonly title: string;
  readonly sessionId?: string;
  readonly model?: string;
  readonly modelReason?: string;
  readonly state: AutopilotItemState;
  readonly skipReason?: string;
  readonly blockers?: readonly AutopilotBlockerRef[];
  readonly retries: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly issueSnapshot?: AutopilotIssueSnapshotRecord;
  readonly userWait?: AutopilotUserWaitRecord;
  readonly timeline?: readonly AutopilotTimelineRecord[];
}

export interface AutopilotEventRecord {
  readonly seq: number;
  readonly cwd: string;
  readonly kind: AutopilotEventKind;
  readonly actionable: boolean;
  readonly batch: number;
  readonly issueId?: string;
  readonly sessionId?: string;
  readonly title?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export interface AutopilotEventQuery {
  readonly after?: number;
  readonly actionableOnly?: boolean;
  readonly kinds?: readonly AutopilotEventKind[];
  readonly limit?: number;
}

export interface AutopilotStore {
  saveRun(record: AutopilotRunRecord): Promise<void>;
  getRun(cwd: string): Promise<AutopilotRunRecord | undefined>;
  listRuns(): Promise<readonly AutopilotRunRecord[]>;
  saveItem(record: AutopilotItemRecord): Promise<void>;
  deleteItem(cwd: string, batch: number, issueId: string): Promise<number>;
  listItems(cwd: string, batch?: number): Promise<readonly AutopilotItemRecord[]>;
  deleteItems(cwd: string): Promise<number>;
  appendEvent?(input: Omit<AutopilotEventRecord, "seq">): Promise<AutopilotEventRecord>;
  listEvents?(
    cwd: string,
    options?: AutopilotEventQuery,
  ): Promise<readonly AutopilotEventRecord[]>;
  latestEventSeq?(cwd: string): Promise<number>;
}

export type AutomationScope =
  | { readonly kind: "global" }
  | { readonly kind: "project"; readonly projectId: string; readonly cwd: string };

export type AutomationTrigger =
  | { readonly kind: "interval"; readonly everySeconds: number }
  | { readonly kind: "cron"; readonly expr: string; readonly timezone?: string }
  | { readonly kind: "once"; readonly at: number }
  | {
      readonly kind: "event";
      readonly topic: string;
      readonly filter?: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "manual" };

export type AutomationPermissionMode = "review" | "default" | "auto" | "turbo";

/** Team options any entry point can set when it starts a new session. Unset fields keep the project default. */
export interface SessionLaunchOptions {
  /** `true` turns team mode on and locks it for the user; `false` turns it off for this session. */
  readonly teamMode?: boolean;
  /** Upward-only rigor raise. */
  readonly rigor?: "strict";
  readonly shape?: "solo" | "delegate" | "boost" | "swarm" | "milestone";
}

export type AutomationAction =
  | {
      readonly kind: "prompt";
      readonly prompt: string;
      readonly session: "new" | { readonly reuse: string };
      readonly model?: string;
      readonly permissionMode?: AutomationPermissionMode;
      readonly worktree?: boolean;
      /** Only valid with `session: "new"`. */
      readonly launch?: SessionLaunchOptions;
    }
  | {
      readonly kind: "command";
      readonly command: string;
      readonly args: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "notify";
      readonly channel?: string;
      readonly message: string;
    };

export type AutomationNotifyEvent = "started" | "finished" | "failed";

export interface AutomationActiveWindow {
  readonly from: string;
  readonly to: string;
  readonly weekdays?: readonly number[];
}

export interface AutomationPolicy {
  readonly overlap: "skip" | "queue" | "parallel";
  readonly catchUp: "skip" | "once";
  readonly jitterSeconds: number;
  readonly maxItemsPerRun: number;
  readonly maxActiveSessions: number;
  readonly runTimeoutMinutes: number;
  readonly maxConsecutiveFailures: number;
  readonly maxRunsPerDay?: number;
  readonly maxTokensPerRun?: number;
  readonly maxTokensPerDay?: number;
  readonly budgetWarnRatio?: number;
  readonly activeWindow?: AutomationActiveWindow;
  readonly baseline?: "skip-existing" | "process-existing";
  readonly notify: {
    readonly channel?: string;
    readonly on: readonly AutomationNotifyEvent[];
  };
}

export type AutomationPausedReason = "failures" | "budget" | "manual" | "autopilot";

/** What switched an automation on or off. `system` is an in-process caller with no better label. */
export type AutomationEnabledChangeSource =
  | "desktop"
  | "mobile"
  | "attention"
  | "cli"
  | "chat"
  | "agent"
  | "autopilot"
  | "failures"
  | "budget"
  | "once"
  | "system";

export interface AutomationEnabledChangeOrigin {
  readonly source: AutomationEnabledChangeSource;
  /** Device or chat channel the change came from. */
  readonly actor?: string;
  /** Agent session that made the change. */
  readonly sessionId?: string;
  readonly reason?: string;
}

export interface AutomationEnabledChange extends AutomationEnabledChangeOrigin {
  readonly at: number;
  /** Whether the automation could run after the change; a budget pause counts as disabled. */
  readonly enabled: boolean;
}

export interface AutomationState {
  readonly nextRunAt?: number;
  readonly lastRunId?: string;
  readonly consecutiveFailures: number;
  readonly pausedReason?: AutomationPausedReason;
  /** Most recent enable/disable changes, newest first. Absent until the first recorded change. */
  readonly enabledChanges?: readonly AutomationEnabledChange[];
  readonly sourceCursor?: unknown;
  readonly baselineDone: boolean;
  /** Timestamp (ms) when a one-shot automation completed successfully; drives collapse & TTL cleanup. */
  readonly completedAt?: number;
}

export interface AutomationSourceRef {
  readonly id: string;
  readonly config: Readonly<Record<string, unknown>>;
}

/** Free-form ownership tags attached to an automation (e.g. session reminders). */
export interface AutomationMetadata {
  /** Set when the automation is a `remind_me` reminder bound to (and delivered back into) this session. */
  readonly ownerSessionId?: string;
  /**
   * Set by Core on one-shot commands that undo a temporary change. They use no model, so neither
   * the global pause nor the daily token budget holds them back.
   */
  readonly alwaysRun?: boolean;
}

export interface AutomationRecord {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly scope: AutomationScope;
  readonly enabled: boolean;
  readonly trigger: AutomationTrigger;
  readonly source?: AutomationSourceRef;
  readonly action: AutomationAction;
  readonly policy: AutomationPolicy;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly state: AutomationState;
  readonly metadata?: AutomationMetadata;
}

export type AutomationRunTrigger =
  | "schedule"
  | "catchup"
  | "manual"
  | "event"
  | "dryRun";

export type AutomationRunStatus =
  | "running"
  | "ok"
  | "skipped"
  | "error"
  | "timeout"
  | "cancelled";

/**
 * Every reason an automation run may end as `skipped`. Kept as a runtime list so consumers can
 * validate a reason reported by a command result without re-listing the union by hand.
 */
export const AUTOMATION_SKIP_REASONS = [
  "no_items",
  "overlap",
  "active_sessions_full",
  "outside_window",
  "paused",
  "quota_exceeded",
  "budget_exceeded",
  "claim_conflict",
  "claim_expired",
  "claim_bind_failed",
  "blocked_by_dependencies",
  "blocking_label",
  "unauthorized",
  "pending_review",
  "already_claimed",
  "branch_or_pr_exists",
  "parent_issue",
  "missing_required_comment",
  "path_overlap",
  "not_ready",
] as const;

export type AutomationSkipReason = (typeof AUTOMATION_SKIP_REASONS)[number];

export interface AutomationRunItem {
  readonly key: string;
  readonly title: string;
  readonly url?: string;
  readonly sessionId?: string;
  readonly outcome?: string;
  /** Reason this run was skipped; skipped items are not counted as processed. */
  readonly skipReason?: AutomationSkipReason;
  /** 未完成的前置需求列表（如依赖阻塞跳过时）。 */
  readonly blockers?: readonly { readonly id: string; readonly title?: string }[];
  readonly error?: string;
}

export interface AutomationRunRecord {
  readonly id: string;
  readonly automationId: string;
  readonly trigger: AutomationRunTrigger;
  readonly status: AutomationRunStatus;
  readonly skipReason?: AutomationSkipReason;
  readonly skipCount?: number;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly items: readonly AutomationRunItem[];
  readonly sessionIds: readonly string[];
  readonly tokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly error?: string;
}

export interface AutomationTokenBreakdown {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export interface AutomationDailyTokenUsage {
  readonly tokens: number;
  readonly breakdown: AutomationTokenBreakdown;
}

export const GLOBAL_AUTOMATION_BUDGET_ID = "*";

export type AutomationSeenStatus = "acted" | "baseline" | "skipped_limit";

export interface AutomationSeenRecord {
  readonly automationId: string;
  readonly itemKey: string;
  readonly firstSeenAt: number;
  readonly runId?: string;
  readonly status: AutomationSeenStatus;
}

export interface AutomationQuery {
  readonly projectId?: string;
  readonly enabled?: boolean;
  readonly includeCompleted?: boolean;
}

export interface AutomationStore {
  upsert(record: AutomationRecord): Promise<void>;
  get(id: string): Promise<AutomationRecord | undefined>;
  list(query?: AutomationQuery): Promise<readonly AutomationRecord[]>;
  delete(id: string): Promise<boolean>;
  upsertRun(run: AutomationRunRecord): Promise<void>;
  getRun(runId: string): Promise<AutomationRunRecord | undefined>;
  listRuns(
    automationId: string,
    options?: { readonly limit?: number },
  ): Promise<readonly AutomationRunRecord[]>;
  pruneRuns(automationId: string, keepCount: number): Promise<number>;
  /** Counts runs started at or after `sinceMs`, optionally filtered by status and excluding triggers. */
  countRunsSince(
    automationId: string,
    sinceMs: number,
    statuses?: readonly AutomationRunStatus[],
    excludeTriggers?: readonly AutomationRunTrigger[],
  ): Promise<number>;
  hasSeen(automationId: string, itemKey: string): Promise<boolean>;
  listSeen(automationId: string): Promise<readonly AutomationSeenRecord[]>;
  markSeen(record: AutomationSeenRecord): Promise<void>;
  deleteSeen(automationId: string, itemKey?: string): Promise<number>;
  addDailyTokens(
    automationId: string,
    day: string,
    deltaTokens: number,
    breakdown?: Partial<AutomationTokenBreakdown>,
  ): Promise<number>;
  getDailyTokens(automationId: string, day: string): Promise<number>;
  listDailyTokens(day: string): Promise<Readonly<Record<string, number>>>;
  getDailyTokenUsage(
    automationId: string,
    day: string,
  ): Promise<AutomationDailyTokenUsage>;
  listDailyTokenUsage(
    day: string,
  ): Promise<Readonly<Record<string, AutomationDailyTokenUsage>>>;
}

export type StoredDevicePlatform = "ios" | "macos" | "cli" | "other";
export type StoredDeviceScopeTier = "operate" | "browser-control" | "full";
export type StoredDeviceApnsEnv = "production" | "sandbox";

export interface DeviceRecord {
  readonly id: string;
  readonly name: string;
  readonly platform: StoredDevicePlatform;
  readonly tokenHash: string;
  readonly scopes: StoredDeviceScopeTier;
  readonly pushToken?: string;
  readonly apnsEnv?: StoredDeviceApnsEnv;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly revokedAt?: number;
}

export interface DeviceQuery {
  readonly includeRevoked?: boolean;
  readonly withPushTokenOnly?: boolean;
}

export interface DeviceStore {
  upsert(record: DeviceRecord): Promise<void>;
  get(id: string): Promise<DeviceRecord | undefined>;
  getByTokenHash(tokenHash: string): Promise<DeviceRecord | undefined>;
  list(query?: DeviceQuery): Promise<readonly DeviceRecord[]>;
  touchLastSeen(id: string, timestamp: number): Promise<void>;
  revoke(id: string, revokedAt: number): Promise<boolean>;
  delete(id: string): Promise<boolean>;
}

export type StoredSecretaryProposalKind =
  | "session_create"
  | "session_supplement"
  | "automation_run"
  | "profile_update";

export type StoredSecretaryProposalStatus =
  | "pending"
  | "executing"
  | "completed"
  | "failed"
  | "rejected"
  | "expired";

export interface SecretaryProposalRecord {
  readonly id: string;
  readonly secretaryId: string;
  readonly kind: StoredSecretaryProposalKind;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: StoredSecretaryProposalStatus;
  readonly originSessionId?: string;
  /** Optional dedupe key for external-intake proposals (unique when set). */
  readonly externalDedupeKey?: string;
  /** Optional submitter key (`<channelId>:<peerId>:<senderKey>`) for quota counting. */
  readonly externalSubmitterKey?: string;
  readonly createdAt: number;
  readonly decidedAt?: number;
  readonly result?: Readonly<Record<string, unknown>>;
}

export type StoredSecretaryDispatchStatus =
  | "running"
  | "needs-user"
  | "completed"
  | "blocked"
  | "failed"
  | "stalled"
  | "interrupted";

export type SecretaryDispatchOrigin = "dispatch" | "grant";

export interface SecretaryDispatchRecord {
  readonly sessionId: string;
  readonly secretaryId: string;
  readonly origin: SecretaryDispatchOrigin;
  readonly originSessionId?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly cwd: string;
  readonly goal: string;
  readonly autoContinueCount: number;
  readonly maxContinues: number;
  readonly status: StoredSecretaryDispatchStatus;
  readonly lastOutcome?: string;
  readonly lastReportKey?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly reportedAt?: number;
}

export interface SecretaryGrantRecord {
  readonly sessionId: string;
  readonly secretaryId: string;
  readonly grantedBy: string;
  readonly createdAt: number;
}

export interface SecretaryAuditRecord {
  readonly id: string;
  readonly secretaryId: string;
  readonly originSessionId?: string;
  readonly action: string;
  readonly targetId?: string;
  readonly status: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

/** `requirement`: a limit set by the user. `task`: work in progress and its next step. */
export type SecretaryNoteKind = "requirement" | "task";

export interface SecretaryNoteRecord {
  readonly id: string;
  readonly secretaryId: string;
  readonly kind: SecretaryNoteKind;
  /** Project path; absent when the note applies to every project. */
  readonly cwd?: string;
  readonly projectName?: string;
  readonly text: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SecretaryStore {
  insertProposal(record: SecretaryProposalRecord): Promise<void>;
  getProposal(id: string): Promise<SecretaryProposalRecord | undefined>;
  listProposals(query?: {
    readonly secretaryId?: string;
    readonly status?: StoredSecretaryProposalStatus;
    readonly limit?: number;
  }): Promise<readonly SecretaryProposalRecord[]>;
  /** Optional exact lookup by external-intake dedupe key (not bounded by `listProposals` limit). */
  getProposalByDedupeKey?(
    dedupeKey: string,
  ): Promise<SecretaryProposalRecord | undefined>;
  /** Optional exact counts for an external-intake submitter (not bounded by `listProposals` limit). */
  countProposalsBySubmitter?(
    submitterKey: string,
    options?: {
      readonly status?: StoredSecretaryProposalStatus;
      readonly sinceCreatedAt?: number;
    },
  ): Promise<number>;
  /** Optional lookup of the latest proposal whose `result.sessionId` matches `sessionId`. */
  getProposalByResultSessionId?(
    sessionId: string,
  ): Promise<SecretaryProposalRecord | undefined>;
  /**
   * Atomically transitions a proposal from `expectedStatus` to `nextStatus`.
   * Returns `true` strictly when one row matched and transitioned (`changes === 1`).
   */
  transitionProposalStatus(
    id: string,
    expectedStatus: StoredSecretaryProposalStatus,
    nextStatus: StoredSecretaryProposalStatus,
    patch?: {
      readonly decidedAt?: number;
      readonly result?: Readonly<Record<string, unknown>>;
    },
  ): Promise<boolean>;

  upsertDispatch(record: SecretaryDispatchRecord): Promise<void>;
  getDispatch(sessionId: string): Promise<SecretaryDispatchRecord | undefined>;
  deleteDispatch(sessionId: string): Promise<boolean>;
  listDispatches(query?: {
    readonly secretaryId?: string;
    readonly status?: StoredSecretaryDispatchStatus;
    readonly limit?: number;
  }): Promise<readonly SecretaryDispatchRecord[]>;

  upsertGrant(record: SecretaryGrantRecord): Promise<void>;
  getGrant(sessionId: string): Promise<SecretaryGrantRecord | undefined>;
  listGrants(secretaryId?: string): Promise<readonly SecretaryGrantRecord[]>;
  deleteGrant(sessionId: string): Promise<boolean>;

  upsertNote(record: SecretaryNoteRecord): Promise<void>;
  /** Oldest first. */
  listNotes(secretaryId: string): Promise<readonly SecretaryNoteRecord[]>;
  deleteNote(id: string): Promise<boolean>;

  insertAudit(record: SecretaryAuditRecord): Promise<void>;
  listAudit(query?: {
    readonly secretaryId?: string;
    readonly since?: number;
    readonly limit?: number;
  }): Promise<readonly SecretaryAuditRecord[]>;
}

export interface StorageRetentionRule {
  readonly enabled: boolean;
  readonly days: number;
}

export interface StorageRetentionPolicy {
  readonly subagentSessions: StorageRetentionRule;
  readonly subagentTranscripts: StorageRetentionRule;
  readonly archivedTranscripts: StorageRetentionRule;
}

export const DEFAULT_STORAGE_RETENTION_POLICY: StorageRetentionPolicy = {
  subagentSessions: { enabled: true, days: 14 },
  subagentTranscripts: { enabled: true, days: 2 },
  archivedTranscripts: { enabled: true, days: 14 },
};

export interface StoragePruneResult {
  readonly inboxDeleted: number;
  readonly agentsDeleted: number;
  readonly orphanEventsDeleted: number;
  readonly archivedRootEventsPruned?: number;
  readonly archivedToolPayloadsTrimmed?: number;
  readonly staleKvDeleted?: number;
  readonly staleLogsDeleted?: number;
  readonly subagentSessionsDeleted?: number;
  readonly subagentTranscriptEventsDeleted?: number;
}

export interface StorageCompactResult {
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly reclaimedBytes: number;
  readonly vacuumed: boolean;
  readonly pruned: StoragePruneResult;
}

export interface EventCompressionProgress {
  /** True when every stored event has been looked at. */
  readonly done: boolean;
  /** Share of stored events looked at so far, from 0 to 1. */
  readonly progress: number;
  /** Bytes saved by compressing older events. */
  readonly savedBytes: number;
  /** Bytes a full compaction would return to the disk. Measured only when `done`, otherwise 0. */
  readonly looseBytes: number;
}

export type UsageRange = "today" | "7d" | "30d";

export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  /** Sum of input, output, cacheRead, and cacheWrite tokens (`reasoningTokens` is already inside `outputTokens`). */
  readonly totalTokens: number;
  /** Sum of known costs in USD only. Never includes events without a known price. */
  readonly knownCostUsd: number;
  /** Sum of input, output, cacheRead, and cacheWrite tokens from events without a known price. */
  readonly unpricedTokens: number;
  /** Number of events without a known price. */
  readonly unpricedEvents: number;
  readonly eventsCount: number;
  readonly backgroundEvents: number;
}

export interface UsageDayBucket extends UsageTotals {
  /** Local calendar date (`YYYY-MM-DD`). */
  readonly day: string;
}

export interface UsageProjectRow extends UsageTotals {
  readonly projectCwd: string;
  readonly sessionCount: number;
}

export interface UsageModelRow extends UsageTotals {
  readonly modelSource: string;
  readonly model: string;
  readonly sessionCount: number;
}

export interface UsageSessionRow extends UsageTotals {
  readonly sessionId: string;
  readonly title?: string;
  readonly projectCwd: string;
  readonly deleted: boolean;
  readonly lastEventAt?: number;
}

export interface UsageBackfillStatus {
  readonly done: boolean;
  readonly cursorSeq: number;
  readonly highWatermarkSeq: number;
  /** Progress ratio in `[0, 1]` based on sequence range while running, `1` when done. */
  readonly progress: number;
  readonly processedEvents: number;
}

export interface UsageBackfillStepResult extends UsageBackfillStatus {
  readonly ingestedEvents: number;
  readonly completeSinceDay: string;
  readonly earliestDataDay?: string;
  readonly timezone: string;
}

export interface UsageQueryOptions {
  readonly range?: UsageRange;
  readonly limit?: number;
  readonly nowMs?: number;
}

export interface UsageOverview {
  readonly range: UsageRange;
  /** Inclusive local `YYYY-MM-DD` start date. */
  readonly fromDay: string;
  /** Inclusive local `YYYY-MM-DD` end date. */
  readonly toDay: string;
  /** Current local IANA timezone used when bucketing new events. */
  readonly timezone: string;
  /** Local `YYYY-MM-DD` date from which daily aggregates are complete. */
  readonly completeSinceDay: string;
  /** Earliest local `YYYY-MM-DD` present in stored daily usage, if any. */
  readonly earliestDataDay?: string;
  readonly backfill: UsageBackfillStatus;
  readonly totals: UsageTotals;
  /** One entry per calendar day in `[fromDay, toDay]`, ascending, zero-filled for quiet days. */
  readonly days: readonly UsageDayBucket[];
  readonly projects: readonly UsageProjectRow[];
  readonly models: readonly UsageModelRow[];
  readonly sessions: readonly UsageSessionRow[];
  readonly limit: number;
  readonly totalProjectCount: number;
  readonly totalModelCount: number;
  readonly totalSessionCount: number;
}

export interface UsageStore {
  /** Processes up to `maxRows` historical `usage` events up to the upgrade watermark. */
  backfillStep(maxRows: number): UsageBackfillStepResult;
  getBackfillStatus(): UsageBackfillStatus;
  getOverview(options?: UsageQueryOptions): UsageOverview;
}

export type ExternalSqliteRow = Readonly<Record<string, unknown>>;

export type ExternalSqliteQueryFn = (
  sql: string,
  params?: readonly unknown[],
) => readonly ExternalSqliteRow[];

export interface ExternalSqliteReader {
  /**
   * Opens an external SQLite database file read-only, runs `fn` with a query
   * helper, and closes the database before returning.
   */
  query<T>(dbPath: string, fn: (query: ExternalSqliteQueryFn) => T): T;
}

export interface Store {
  readonly kv: KvStore;
  readonly events: EventLog;
  readonly inbox?: InboxStore;
  readonly agents?: AgentStore;
  readonly sessionSearch?: SessionSearchStore;
  readonly promptHistory?: PromptHistoryStore;
  readonly commandUsage?: CommandUsageStore;
  readonly unattended?: UnattendedStore;
  readonly automations?: AutomationStore;
  readonly autopilot?: AutopilotStore;
  readonly devices?: DeviceStore;
  readonly secretary?: SecretaryStore;
  readonly usage?: UsageStore;
  /** Optional read-only reader for querying external SQLite databases (e.g. history/ledger imports). */
  readonly externalSqlite?: ExternalSqliteReader;
  /** Optional background storage hygiene hook for reclaiming expired inbox, terminal agent, and orphan event rows. */
  pruneStaleData?(
    nowMs?: number,
    policy?: StorageRetentionPolicy,
  ): StoragePruneResult;
  /** Optional on-demand compaction hook (prune + incremental/full vacuum + WAL truncate). */
  compactStorage?(options?: {
    readonly vacuum?: boolean;
    readonly nowMs?: number;
    readonly prune?: boolean;
    readonly policy?: StorageRetentionPolicy;
  }): StorageCompactResult;
  /**
   * Optional event compression. The first call also turns it on for new events; every call
   * compresses up to `maxRows` older ones and continues where the last call stopped.
   * Call it only when any build the user may roll back to can read compressed events.
   */
  compressEvents?(maxRows: number): EventCompressionProgress;
  /** Optional read-only estimate of reclaimable bytes from SQLite freelist pages. */
  reclaimableBytes?(): number;
  /** Optional hint for SQLite-backed stores to release non-essential page cache memory when idle. */
  shrinkMemory?(): void;
  close(): Promise<void>;
}
