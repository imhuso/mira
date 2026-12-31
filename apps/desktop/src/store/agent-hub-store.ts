import {
  classifyAgentsAttention,
  isUserAttention,
  type AgentAttention,
  type AttentionSessionLike,
  type TeamPlanManifest,
  type TeamPlanView,
  type TeamTimelineEvent,
  type TeamTimelineResult,
} from "@mira/ui-api";
import { create } from "zustand";
import {
  collectScopeSessionIds,
  resolveHubOpenState,
  resolveRootSessionId,
  sessionParentLookup,
  type AgentHubFilter,
  type AgentHubScope,
} from "./agent-hub-scope.ts";
import {
  agentNeedsApproval,
  type AgentQueueHolder,
  type AgentQueueInfo,
} from "../lib/agent-queue.ts";
import type { AgentModelSwitchView, AgentTerminationView } from "../lib/agent-reasons.ts";
import type { HeavyTaskWaitInfo } from "../lib/heavy-wait.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { getCoreClient, useSessionStore } from "./session-store.ts";

let refreshAllSeq = 0;

export type AgentStatusView =
  | "queued"
  | "running"
  | "waiting_approval"
  | "idle"
  | "aborted"
  | "expired"
  | "failed"
  | "killed";

export interface AgentIsolationView {
  readonly mode: "worktree";
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly applyPolicy: "patch" | "retain" | "auto";
  readonly status:
    | "active"
    | "patch_ready"
    | "retained"
    | "applied"
    | "discarded"
    | "conflict"
    | "no_changes";
  readonly patchPath?: string;
  readonly patchSummary?: string;
  readonly changedFiles?: readonly string[];
  readonly linesAdded?: number;
  readonly linesRemoved?: number;
  readonly error?: string;
}

export interface AgentVerdictView {
  readonly outcome: "pass" | "changes_requested" | "fail";
  readonly kind: "gate" | "review";
  readonly commit?: string;
  readonly treeHash?: string;
  readonly findings: readonly {
    readonly file?: string;
    readonly line?: number;
    readonly problem: string;
    readonly severity?: string;
  }[];
  readonly role: string;
  readonly vendor?: string;
  readonly servedModel?: string;
  readonly at: number;
}

export type AgentFailureReasonView =
  | "capability"
  | "permission"
  | "quota_model"
  | "timeout"
  | "task_failed";

export type { AgentQueueHolder, AgentQueueInfo };

export interface AgentRecordView {
  readonly id: string;
  readonly name: string;
  readonly parentSessionId: string;
  readonly threadId?: string;
  readonly childSessionId?: string;
  readonly role: string;
  readonly model?: string;
  readonly servedModel?: string;
  readonly servedModels?: readonly string[];
  readonly thinkingLevel?: string;
  readonly status: AgentStatusView;
  readonly queue?: AgentQueueInfo;
  /** Set while this teammate's command waits for a heavy-task slot. */
  readonly heavyWait?: HeavyTaskWaitInfo;
  readonly assignment: string;
  readonly context?: string;
  readonly isolation?: AgentIsolationView;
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
  readonly verdict?: AgentVerdictView;
  readonly error?: string;
  readonly depth: number;
  /** True when an external proxy/early reply returned before final delivery landed. */
  readonly reportedEarly?: boolean;
  /** Optional explicit delivery lifecycle state from Core contract. */
  readonly deliveryState?: "pending" | "reported_early" | "delivered";
  /** True when watchdog or runtime marks the teammate as stalled. */
  readonly stalled?: boolean;
  readonly stalledAt?: number;
  readonly stalledSince?: number;
  readonly stallReason?: string;
  readonly stalledReason?: string;
  /** Chinese reason for the lead's context; render `reasonCode` via i18n instead. */
  readonly reasonText?: string;
  /** Machine-readable reason code + params rendered through `agentHub.reasonCode.*`. */
  readonly reasonCode?: string;
  readonly reasonParams?: { readonly minutes?: number; readonly error?: string };
  /** Who ended this teammate and why; missing on older records. */
  readonly termination?: AgentTerminationView;
  /** Set when the requested model was automatically replaced at dispatch. */
  readonly modelSwitch?: AgentModelSwitchView;
  /** Structured interruption/abort reason or code when status is aborted/failed. */
  readonly interruptReason?: string;
  readonly abortReason?: string;
  readonly continuable?: boolean;
  readonly inPlaceRecoverable?: boolean;
  /** Timestamp when a non-active failed item was dismissed/superseded from pending attention. */
  readonly dismissedAt?: number;
  /** Structured cause of a failed run; render through `agentHub.failureReason.*`. */
  readonly failureReason?: AgentFailureReasonView;
  /** Successor agent id, or the literal `"lead"` when the lead handled the work itself. */
  readonly takenOverBy?: string;
  readonly takenOverAt?: number;
}

export interface TeamAlertView {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly parentSessionId: string;
  readonly role: string;
  readonly rule: string;
  readonly severity: "warning" | "error";
  readonly enforced: boolean;
  readonly message: string;
  readonly suggestion: string;
  readonly timestamp: number;
}

export interface TeamStepView {
  readonly id: string;
  readonly label: string;
  readonly kind: "role" | "gate";
  readonly role?: string;
  readonly gateKind?: string;
  readonly status: "pending" | "running" | "passed" | "blocked" | "skipped";
  readonly agentId?: string;
  readonly childSessionId?: string;
  readonly summary?: string;
  readonly reason?: string;
}

export interface TeamRunView {
  readonly id: string;
  readonly flowId: string;
  readonly cwd: string;
  readonly goal: string;
  readonly parentSessionId?: string;
  readonly agentIds?: readonly string[];
  readonly status: "running" | "waiting_gate" | "completed" | "blocked" | "aborted";
  readonly currentStepIndex: number;
  readonly steps: readonly TeamStepView[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type TeamModeSource = "user" | "project" | "auto";

export interface TeamModeStateView {
  readonly sessionId: string;
  readonly mode: "off" | "on";
  readonly tier: "light" | "full";
  readonly guardEnabled: boolean;
  readonly manualOverride: boolean;
  readonly configErrors: readonly string[];
  readonly escalationReason?: string;
  /** Origin of the current team mode state. */
  readonly source?: string;
  readonly origin?: string;
  readonly activatedBy?: string;
  /** True when explicitly requested by user (launch/user/user_intent); lead cannot auto-disable. */
  readonly userLocked?: boolean;
  readonly lockedByUser?: boolean;
}

export interface TeamRoleOptionView {
  readonly name: string;
  readonly label: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly resolvedModelRef?: string;
  readonly resolvedModelLabel?: string;
}

export interface TeamBatchInfoView {
  readonly found: boolean;
  readonly path?: string;
  readonly workId?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly updatedAt?: number;
  readonly items?: readonly { readonly text: string; readonly done: boolean }[];
}

export interface AgentIsolationDiffPreview {
  readonly agentId: string;
  readonly name: string;
  readonly isolationStatus: string;
  readonly branch: string;
  readonly headDiverged: boolean;
  readonly headDivergedReason?: string;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly patch: string;
  readonly files: readonly {
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
    readonly secret: boolean;
    readonly outOfScope: boolean;
  }[];
  readonly outOfScopeFiles: readonly string[];
  readonly secretFiles: readonly string[];
}

export type { AgentHubFilter } from "./agent-hub-scope.ts";

export function isAgentActiveStatus(status: AgentStatusView): boolean {
  return status === "running" || status === "queued" || status === "waiting_approval";
}

export function isAgentReportedEarly(
  agent?:
    | Pick<AgentRecordView, "status" | "reportedEarly" | "deliveryState" | "yieldData">
    | null,
): boolean {
  if (!agent) return false;
  if (agent.deliveryState === "delivered" || agent.reportedEarly === false) {
    return false;
  }
  if (agent.reportedEarly === true || agent.deliveryState === "reported_early") {
    return true;
  }
  if (
    agent.yieldData &&
    typeof agent.yieldData === "object" &&
    !Array.isArray(agent.yieldData) &&
    (agent.yieldData as Record<string, unknown>).reportedEarly === true
  ) {
    return true;
  }
  return false;
}

/**
 * True when an expired or killed teammate had already formally delivered its
 * yield result without error before its background session was released.
 */
export function isAgentRetiredAfterCompletion(
  agent?:
    | Pick<
        AgentRecordView,
        "status" | "yieldData" | "reportedEarly" | "deliveryState" | "error"
      >
    | null,
): boolean {
  if (!agent) return false;
  if (agent.status !== "expired" && agent.status !== "killed") return false;
  if (agent.yieldData === undefined) return false;
  if (isAgentReportedEarly(agent)) return false;
  if (typeof agent.error === "string" && agent.error.trim().length > 0) {
    return false;
  }
  return true;
}

export function isAgentEffectivelyActive(
  agent?:
    | Pick<AgentRecordView, "status" | "reportedEarly" | "deliveryState" | "yieldData">
    | null,
): boolean {
  // An idle agent that ended without formal delivery is finished (needs verification),
  // not running: it will never progress on its own.
  return agent ? isAgentActiveStatus(agent.status) : false;
}

export function isStallAlert(
  alert?: Pick<TeamAlertView, "rule"> | null,
): boolean {
  if (!alert) return false;
  const r = alert.rule.toLowerCase();
  return r === "stall" || r === "stalled" || r === "externalwait" || r === "external_wait";
}

export function isAgentStalled(
  agent?:
    | Pick<
        AgentRecordView,
        "status" | "stalled" | "reportedEarly" | "deliveryState" | "yieldData"
      >
    | null,
  alert?: Pick<TeamAlertView, "rule"> | null,
): boolean {
  if (!agent || !isAgentEffectivelyActive(agent)) return false;
  if (agent.stalled === true) return true;
  if (isStallAlert(alert)) return true;
  return false;
}

export function resolveTeamModeSource(
  state?: Partial<TeamModeStateView> | null,
  fallbackSource?: string,
): TeamModeSource {
  const raw = (
    state?.source ??
    state?.origin ??
    state?.activatedBy ??
    fallbackSource ??
    ""
  )
    .trim()
    .toLowerCase();
  if (
    raw === "user" ||
    raw === "launch" ||
    raw === "manual" ||
    raw === "explicit" ||
    raw === "intent" ||
    raw === "user_intent"
  ) {
    return "user";
  }
  if (
    raw === "project" ||
    raw === "project_default" ||
    raw === "config" ||
    raw === "profile" ||
    raw === "default"
  ) {
    return "project";
  }
  if (
    raw === "auto" ||
    raw === "lead" ||
    raw === "lead_auto" ||
    raw === "tool"
  ) {
    return "auto";
  }
  if (state?.userLocked || state?.lockedByUser || state?.manualOverride) return "user";
  if (state?.escalationReason) return "auto";
  return "project";
}

export function isDismissedAttentionAgent(
  agent?: Pick<AgentRecordView, "dismissedAt"> | null,
): boolean {
  return Boolean(
    agent && typeof agent.dismissedAt === "number" && agent.dismissedAt > 0,
  );
}

export function isDismissibleFailedAgent(
  agent?:
    | Pick<
        AgentRecordView,
        | "status"
        | "dismissedAt"
        | "isolation"
        | "reportedEarly"
        | "deliveryState"
        | "yieldData"
      >
    | null,
): boolean {
  if (!agent) return false;
  if (agent.status !== "failed") return false;
  if (isDismissedAttentionAgent(agent)) return false;
  if (isAgentEffectivelyActive(agent)) return false;
  if (
    agent.isolation?.status === "patch_ready" ||
    agent.isolation?.status === "conflict"
  ) {
    return false;
  }
  return true;
}

export { isUserAttention, type AgentAttention };

export function agentUrgencyRank(
  agent: AgentRecordView,
  attention?: AgentAttention,
): number {
  if (attention?.owner === "user") {
    if (attention.reason === "approval") return 0;
    if (attention.reason === "stalled" || attention.reason === "hard_cap") return 1;
    if (
      attention.reason === "conflict" ||
      attention.reason === "failed" ||
      attention.reason === "failed_capability"
    ) {
      return 2;
    }
    return 3;
  }
  if (agentNeedsApproval(agent)) return 0;
  if (attention?.owner === "lead") {
    if (attention.reason === "stalled" || attention.reason === "hard_cap") return 4;
    if (
      attention.reason === "conflict" ||
      attention.reason === "failed" ||
      attention.reason === "failed_capability"
    ) {
      return 5;
    }
    return 6;
  }
  if (isAgentReportedEarly(agent)) return 4;
  if (agent.status === "running") return 5;
  if (agent.status === "queued" || agent.queue) return 6;
  if (agent.status === "aborted") return 7;
  if (agent.status === "failed") return 8;
  if (agent.status === "idle") return 9;
  return 10;
}

export interface AgentActivityEntry {
  readonly text: string;
  readonly at: number;
}

export interface AgentIndexes {
  readonly agentById: Readonly<Record<string, AgentRecordView>>;
  readonly agentByChildSession: Readonly<Record<string, AgentRecordView>>;
  readonly agentsByParent: Readonly<Record<string, readonly AgentRecordView[]>>;
  readonly attentionByAgentId: ReadonlyMap<string, AgentAttention>;
  readonly attentionCountByRootSession: Readonly<Record<string, number>>;
  readonly runningAgentsCount: number;
  readonly attentionAgentsCount: number;
}

const EMPTY_ATTENTION_MAP: ReadonlyMap<string, AgentAttention> = new Map();

function reuseAttentionMapIfEqual(
  next: Map<string, AgentAttention>,
  prev?: ReadonlyMap<string, AgentAttention>,
): ReadonlyMap<string, AgentAttention> {
  if (!prev) return next.size === 0 ? EMPTY_ATTENTION_MAP : next;
  if (prev.size !== next.size) {
    return next.size === 0 ? EMPTY_ATTENTION_MAP : next;
  }
  for (const [id, att] of next) {
    const prevAtt = prev.get(id);
    if (
      !prevAtt ||
      prevAtt.owner !== att.owner ||
      prevAtt.reason !== att.reason
    ) {
      return next;
    }
  }
  return prev;
}

function countUserAttentionInMap(
  attentionByAgentId: ReadonlyMap<string, AgentAttention>,
): number {
  let count = 0;
  for (const att of attentionByAgentId.values()) {
    if (isUserAttention(att)) count += 1;
  }
  return count;
}

function resolveRootParentSessionId(
  parentSessionId: string,
  agentByChildSession: Readonly<Record<string, AgentRecordView>>,
): string {
  let cur = parentSessionId;
  let hops = 0;
  while (cur && agentByChildSession[cur] && hops < 16) {
    const next = agentByChildSession[cur]!.parentSessionId;
    if (!next || next === cur) break;
    cur = next;
    hops += 1;
  }
  return cur;
}

function buildAttentionCountByRootSession(
  attentionByAgentId: ReadonlyMap<string, AgentAttention>,
  agentById: Readonly<Record<string, AgentRecordView>>,
  agentByChildSession: Readonly<Record<string, AgentRecordView>>,
  prev?: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  let keysCount = 0;
  for (const [agentId, att] of attentionByAgentId) {
    if (!isUserAttention(att)) continue;
    const a = agentById[agentId];
    if (!a) continue;
    const rootId = resolveRootParentSessionId(
      a.parentSessionId,
      agentByChildSession,
    );
    if (!(rootId in counts)) {
      counts[rootId] = 1;
      keysCount += 1;
    } else {
      counts[rootId] = counts[rootId]! + 1;
    }
  }
  if (prev) {
    const prevKeys = Object.keys(prev);
    if (prevKeys.length === keysCount) {
      let same = true;
      for (let i = 0; i < prevKeys.length; i++) {
        const k = prevKeys[i]!;
        if (prev[k] !== counts[k]) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
  }
  return counts;
}

function resolveCurrentSessionsById(
  sessionsById?: Readonly<Record<string, AttentionSessionLike | undefined>>,
): Readonly<Record<string, AttentionSessionLike | undefined>> {
  return sessionsById ?? useSessionStore.getState().sessionsById;
}

export function buildAgentIndexes(
  agents: readonly AgentRecordView[],
  alerts: readonly TeamAlertView[],
  prevAttentionByRoot?: Readonly<Record<string, number>>,
  sessionsById?: Readonly<Record<string, AttentionSessionLike | undefined>>,
  prevAttentionByAgentId?: ReadonlyMap<string, AgentAttention>,
): AgentIndexes {
  const agentById: Record<string, AgentRecordView> = Object.create(null);
  const agentByChildSession: Record<string, AgentRecordView> = Object.create(null);
  const agentsByParent: Record<string, AgentRecordView[]> = Object.create(null);
  const flatAgents: AgentRecordView[] = [];
  let runningAgentsCount = 0;

  for (const a of agents) {
    flatAgents.push(a);
    agentById[a.id] = a;
    if (a.childSessionId) {
      agentByChildSession[a.childSessionId] = a;
    }
    const bucket = agentsByParent[a.parentSessionId];
    if (bucket) {
      bucket.push(a);
    } else {
      agentsByParent[a.parentSessionId] = [a];
    }
    if (isAgentEffectivelyActive(a)) {
      runningAgentsCount += 1;
    }
  }

  const rawAttentionMap = classifyAgentsAttention(flatAgents, {
    alerts,
    sessionsById: resolveCurrentSessionsById(sessionsById),
    agentByChildSession,
    agentsByParent,
  });
  const attentionByAgentId = reuseAttentionMapIfEqual(
    rawAttentionMap,
    prevAttentionByAgentId,
  );
  const attentionAgentsCount = countUserAttentionInMap(attentionByAgentId);
  const attentionCountByRootSession = buildAttentionCountByRootSession(
    attentionByAgentId,
    agentById,
    agentByChildSession,
    prevAttentionByRoot,
  );

  return {
    agentById,
    agentByChildSession,
    agentsByParent,
    attentionByAgentId,
    attentionCountByRootSession,
    runningAgentsCount,
    attentionAgentsCount,
  };
}

/** Running / attention / total counts for one session and its descendant sessions. */
export function countSessionScopeAgents(
  agents: readonly AgentRecordView[],
  alerts: readonly TeamAlertView[],
  rootSessionId: string | null | undefined,
  sessionsById?: Readonly<Record<string, AttentionSessionLike | undefined>>,
  attentionByAgentId?: ReadonlyMap<string, AgentAttention>,
): { readonly running: number; readonly attention: number; readonly total: number } {
  if (!rootSessionId) return { running: 0, attention: 0, total: 0 };
  const scope = collectScopeSessionIds(rootSessionId, agents);
  const attentionMap =
    attentionByAgentId ??
    classifyAgentsAttention(agents, {
      alerts,
      sessionsById: resolveCurrentSessionsById(sessionsById),
    });
  let running = 0;
  let attention = 0;
  let total = 0;
  for (const a of agents) {
    if (!scope.has(a.parentSessionId)) continue;
    total += 1;
    if (isAgentEffectivelyActive(a)) running += 1;
    if (isUserAttention(attentionMap.get(a.id))) attention += 1;
  }
  return { running, attention, total };
}

function didAgentAttentionInputsChange(
  prev: AgentRecordView,
  next: AgentRecordView,
): boolean {
  return (
    prev.status !== next.status ||
    Boolean(prev.queue) !== Boolean(next.queue) ||
    prev.stalled !== next.stalled ||
    prev.dismissedAt !== next.dismissedAt ||
    prev.takenOverBy !== next.takenOverBy ||
    prev.failureReason !== next.failureReason ||
    prev.endedAt !== next.endedAt ||
    prev.isolation?.status !== next.isolation?.status ||
    prev.parentSessionId !== next.parentSessionId ||
    prev.childSessionId !== next.childSessionId
  );
}

function collectAffectedParentSessionIds(
  prev: AgentRecordView | undefined,
  rec: AgentRecordView,
  agentsByParent: Readonly<Record<string, readonly AgentRecordView[]>>,
): Set<string> {
  const affected = new Set<string>();
  if (rec.parentSessionId) affected.add(rec.parentSessionId);
  if (prev?.parentSessionId) affected.add(prev.parentSessionId);

  const queue: string[] = [];
  if (rec.childSessionId) queue.push(rec.childSessionId);
  if (prev?.childSessionId && prev.childSessionId !== rec.childSessionId) {
    queue.push(prev.childSessionId);
  }
  while (queue.length > 0) {
    const sid = queue.pop()!;
    if (affected.has(sid)) continue;
    affected.add(sid);
    const children = agentsByParent[sid];
    if (!children) continue;
    for (const child of children) {
      if (child.childSessionId && !affected.has(child.childSessionId)) {
        queue.push(child.childSessionId);
      }
    }
  }
  return affected;
}

export function upsertAgentInState(
  state: Pick<
    AgentHubState,
    | "agents"
    | "alerts"
    | "agentById"
    | "agentByChildSession"
    | "agentsByParent"
    | "runningAgentsCount"
    | "attentionAgentsCount"
  > & {
    readonly attentionByAgentId?: ReadonlyMap<string, AgentAttention>;
    readonly attentionCountByRootSession?: Readonly<Record<string, number>>;
  },
  rec: AgentRecordView,
  sessionsById?: Readonly<Record<string, AttentionSessionLike | undefined>>,
): Pick<
  AgentHubState,
  | "agents"
  | "agentById"
  | "agentByChildSession"
  | "agentsByParent"
  | "attentionByAgentId"
  | "attentionCountByRootSession"
  | "runningAgentsCount"
  | "attentionAgentsCount"
> {
  const prev = state.agentById[rec.id];
  if (prev === rec) {
    return {
      agents: state.agents,
      agentById: state.agentById,
      agentByChildSession: state.agentByChildSession,
      agentsByParent: state.agentsByParent,
      attentionByAgentId: state.attentionByAgentId ?? EMPTY_ATTENTION_MAP,
      attentionCountByRootSession: state.attentionCountByRootSession ?? {},
      runningAgentsCount: state.runningAgentsCount,
      attentionAgentsCount: state.attentionAgentsCount,
    };
  }

  const nextAgents = prev
    ? state.agents.map((a) => (a.id === rec.id ? rec : a))
    : [...state.agents, rec];

  const nextById: Record<string, AgentRecordView> = {
    ...state.agentById,
    [rec.id]: rec,
  };

  let nextByChild = state.agentByChildSession;
  if (
    prev?.childSessionId !== rec.childSessionId ||
    (rec.childSessionId !== undefined &&
      state.agentByChildSession[rec.childSessionId] !== rec)
  ) {
    const copy: Record<string, AgentRecordView> = { ...state.agentByChildSession };
    if (prev?.childSessionId && prev.childSessionId !== rec.childSessionId) {
      delete copy[prev.childSessionId];
    }
    if (rec.childSessionId) {
      copy[rec.childSessionId] = rec;
    }
    nextByChild = copy;
  }

  const nextByParent: Record<string, readonly AgentRecordView[]> = {
    ...state.agentsByParent,
  };
  if (prev && prev.parentSessionId !== rec.parentSessionId) {
    const oldBucket = state.agentsByParent[prev.parentSessionId];
    if (oldBucket) {
      nextByParent[prev.parentSessionId] = oldBucket.filter((a) => a.id !== rec.id);
    }
  }
  const parentBucket = nextByParent[rec.parentSessionId];
  if (parentBucket) {
    const idx = parentBucket.findIndex((a) => a.id === rec.id);
    if (idx >= 0) {
      const updated = parentBucket.slice();
      updated[idx] = rec;
      nextByParent[rec.parentSessionId] = updated;
    } else {
      nextByParent[rec.parentSessionId] = [...parentBucket, rec];
    }
  } else {
    nextByParent[rec.parentSessionId] = [rec];
  }

  const wasRunning = prev ? isAgentEffectivelyActive(prev) : false;
  const nowRunning = isAgentEffectivelyActive(rec);
  const runningAgentsCount =
    state.runningAgentsCount + (nowRunning ? 1 : 0) - (wasRunning ? 1 : 0);

  // Fast path: non-attention progress ticks (requestCount, tokens, lastActivityAt, ...)
  // cannot alter any teammate's attention owner/reason -> keep exact map references.
  if (
    prev !== undefined &&
    !didAgentAttentionInputsChange(prev, rec) &&
    state.attentionByAgentId !== undefined &&
    state.attentionCountByRootSession !== undefined
  ) {
    return {
      agents: nextAgents,
      agentById: nextById,
      agentByChildSession: nextByChild,
      agentsByParent: nextByParent,
      attentionByAgentId: state.attentionByAgentId,
      attentionCountByRootSession: state.attentionCountByRootSession,
      runningAgentsCount: Math.max(0, runningAgentsCount),
      attentionAgentsCount: state.attentionAgentsCount,
    };
  }

  const resolvedSessions = resolveCurrentSessionsById(sessionsById);

  if (state.attentionByAgentId === undefined) {
    const fullMap = classifyAgentsAttention(nextAgents, {
      alerts: state.alerts,
      sessionsById: resolvedSessions,
      agentByChildSession: nextByChild,
      agentsByParent: nextByParent,
    });
    const attentionByAgentId =
      fullMap.size === 0 ? EMPTY_ATTENTION_MAP : fullMap;
    return {
      agents: nextAgents,
      agentById: nextById,
      agentByChildSession: nextByChild,
      agentsByParent: nextByParent,
      attentionByAgentId,
      attentionCountByRootSession: buildAttentionCountByRootSession(
        attentionByAgentId,
        nextById,
        nextByChild,
        state.attentionCountByRootSession,
      ),
      runningAgentsCount: Math.max(0, runningAgentsCount),
      attentionAgentsCount: countUserAttentionInMap(attentionByAgentId),
    };
  }

  // Reclassify only affected parent/descendant buckets (siblings & children of `rec`),
  // so sibling phase flips update accurately without scanning unrelated sessions.
  const affectedParentIds = collectAffectedParentSessionIds(
    prev,
    rec,
    nextByParent,
  );
  const affectedAgents: AgentRecordView[] = [];
  for (const pid of affectedParentIds) {
    const bucket = nextByParent[pid];
    if (!bucket) continue;
    for (const a of bucket) affectedAgents.push(a);
  }

  const reclassified = classifyAgentsAttention(affectedAgents, {
    alerts: state.alerts,
    sessionsById: resolvedSessions,
    agentByChildSession: nextByChild,
    agentsByParent: nextByParent,
  });

  let mapChanged = false;
  let userCountDelta = 0;
  for (const a of affectedAgents) {
    const before = state.attentionByAgentId.get(a.id);
    const after = reclassified.get(a.id);
    if (before?.owner !== after?.owner || before?.reason !== after?.reason) {
      mapChanged = true;
      if (isUserAttention(before)) userCountDelta -= 1;
      if (isUserAttention(after)) userCountDelta += 1;
    }
  }

  const topologyChanged =
    state.attentionCountByRootSession === undefined ||
    prev?.parentSessionId !== rec.parentSessionId ||
    prev?.childSessionId !== rec.childSessionId;

  if (!mapChanged && !topologyChanged) {
    return {
      agents: nextAgents,
      agentById: nextById,
      agentByChildSession: nextByChild,
      agentsByParent: nextByParent,
      attentionByAgentId: state.attentionByAgentId,
      attentionCountByRootSession: state.attentionCountByRootSession!,
      runningAgentsCount: Math.max(0, runningAgentsCount),
      attentionAgentsCount: state.attentionAgentsCount,
    };
  }

  let nextAttentionMap: ReadonlyMap<string, AgentAttention> =
    state.attentionByAgentId;
  if (mapChanged) {
    const cloned = new Map(state.attentionByAgentId);
    for (const a of affectedAgents) {
      const after = reclassified.get(a.id);
      if (after) cloned.set(a.id, after);
      else cloned.delete(a.id);
    }
    nextAttentionMap = cloned.size === 0 ? EMPTY_ATTENTION_MAP : cloned;
  }

  const attentionAgentsCount = Math.max(
    0,
    state.attentionAgentsCount + userCountDelta,
  );
  const attentionCountByRootSession =
    userCountDelta !== 0 || topologyChanged || mapChanged
      ? buildAttentionCountByRootSession(
          nextAttentionMap,
          nextById,
          nextByChild,
          state.attentionCountByRootSession,
        )
      : state.attentionCountByRootSession!;

  return {
    agents: nextAgents,
    agentById: nextById,
    agentByChildSession: nextByChild,
    agentsByParent: nextByParent,
    attentionByAgentId: nextAttentionMap,
    attentionCountByRootSession,
    runningAgentsCount: Math.max(0, runningAgentsCount),
    attentionAgentsCount,
  };
}

function recomputeHubAttention(
  state: Pick<
    AgentHubState,
    | "agents"
    | "alerts"
    | "agentById"
    | "agentByChildSession"
    | "agentsByParent"
    | "attentionByAgentId"
    | "attentionCountByRootSession"
    | "attentionAgentsCount"
  >,
  sessionsById: Readonly<Record<string, AttentionSessionLike | undefined>>,
): Pick<
  AgentHubState,
  "attentionByAgentId" | "attentionCountByRootSession" | "attentionAgentsCount"
> {
  const rawMap = classifyAgentsAttention(state.agents, {
    alerts: state.alerts,
    sessionsById,
    agentByChildSession: state.agentByChildSession,
    agentsByParent: state.agentsByParent,
  });
  const attentionByAgentId = reuseAttentionMapIfEqual(
    rawMap,
    state.attentionByAgentId,
  );
  if (attentionByAgentId === state.attentionByAgentId) {
    return {
      attentionByAgentId: state.attentionByAgentId,
      attentionCountByRootSession: state.attentionCountByRootSession,
      attentionAgentsCount: state.attentionAgentsCount,
    };
  }
  const attentionAgentsCount = countUserAttentionInMap(attentionByAgentId);
  const attentionCountByRootSession = buildAttentionCountByRootSession(
    attentionByAgentId,
    state.agentById,
    state.agentByChildSession,
    state.attentionCountByRootSession,
  );
  return {
    attentionByAgentId,
    attentionCountByRootSession,
    attentionAgentsCount,
  };
}

const DIRECT_WORKING_SESSION_ACTIVITIES: ReadonlySet<string> = new Set([
  "thinking",
  "tool",
  "waiting_input",
  "waiting_approval",
]);

function didSessionAttentionInputsChange(
  prev: AttentionSessionLike | undefined,
  next: AttentionSessionLike | undefined,
): boolean {
  if (prev === next) return false;
  if (!prev || !next) return true;
  if (
    prev.status !== next.status ||
    prev.archived !== next.archived ||
    prev.parentSessionId !== next.parentSessionId ||
    prev.interrupted !== next.interrupted ||
    prev.lastError !== next.lastError ||
    prev.outcome?.state !== next.outcome?.state
  ) {
    return true;
  }
  const prevAct = prev.activity?.state;
  const nextAct = next.activity?.state;
  if (prevAct !== nextAct) {
    if (
      !(
        prevAct &&
        nextAct &&
        DIRECT_WORKING_SESSION_ACTIVITIES.has(prevAct) &&
        DIRECT_WORKING_SESSION_ACTIVITIES.has(nextAct)
      )
    ) {
      return true;
    }
  }
  if (prev.status === "idle" || next.status === "idle") {
    if (
      prev.lastActiveAt !== next.lastActiveAt ||
      prev.activity?.lastEventAt !== next.activity?.lastEventAt ||
      prev.outcome?.updatedAt !== next.outcome?.updatedAt
    ) {
      return true;
    }
  }
  return false;
}

function didTrackedLeadSessionsChange(
  state: Pick<AgentHubState, "agentsByParent" | "agentByChildSession">,
  prevById: Readonly<Record<string, AttentionSessionLike | undefined>>,
  nextById: Readonly<Record<string, AttentionSessionLike | undefined>>,
): boolean {
  const checked = new Set<string>();
  for (const parentId of Object.keys(state.agentsByParent)) {
    let cur: string | undefined = parentId;
    for (let hops = 0; cur && hops < 16; hops++) {
      if (checked.has(cur)) break;
      checked.add(cur);
      if (didSessionAttentionInputsChange(prevById[cur], nextById[cur])) {
        return true;
      }
      const nextParent: string | undefined =
        state.agentByChildSession[cur]?.parentSessionId ??
        nextById[cur]?.parentSessionId ??
        prevById[cur]?.parentSessionId ??
        undefined;
      if (!nextParent || nextParent === cur) break;
      cur = nextParent;
    }
  }
  return false;
}

interface AgentHubState {
  readonly agents: readonly AgentRecordView[];
  readonly agentById: Readonly<Record<string, AgentRecordView>>;
  readonly agentByChildSession: Readonly<Record<string, AgentRecordView>>;
  readonly agentsByParent: Readonly<Record<string, readonly AgentRecordView[]>>;
  readonly attentionByAgentId: ReadonlyMap<string, AgentAttention>;
  readonly attentionCountByRootSession: Readonly<Record<string, number>>;
  readonly activityByAgentId: Readonly<Record<string, AgentActivityEntry>>;
  readonly runningAgentsCount: number;
  readonly attentionAgentsCount: number;
  readonly alerts: readonly TeamAlertView[];
  readonly teamRuns: readonly TeamRunView[];
  readonly roleLabels: Readonly<
    Record<
      string,
      string | { readonly name: string; readonly label?: string; readonly labels?: Readonly<Record<string, string>> }
    >
  >;
  readonly availableRoles: readonly TeamRoleOptionView[];
  readonly teamModeBySession: Readonly<Record<string, TeamModeStateView>>;
  readonly batchBySession: Readonly<Record<string, TeamBatchInfoView>>;
  readonly planBySession: Readonly<Record<string, TeamPlanManifest | null>>;
  readonly timelineBySession: Readonly<Record<string, readonly TeamTimelineEvent[]>>;
  readonly agentHubShortcut: string;
  readonly hubOpen: boolean;
  readonly hubFilter: AgentHubFilter;
  readonly hubScope: AgentHubScope;
  readonly loading: boolean;
  readonly error: string | null;

  /** `scope` pins the range (global entries such as the inbox pass `"all"`). */
  openHub: (filter?: AgentHubFilter, options?: { readonly scope?: AgentHubScope }) => void;
  closeHub: () => void;
  toggleHub: () => void;
  setHubFilter: (filter: AgentHubFilter) => void;
  setHubScope: (scope: AgentHubScope) => void;
  refreshAll: (activeSessionId?: string | null, cwd?: string) => Promise<void>;
  fetchSessionTeamState: (sessionId: string, cwd?: string) => Promise<void>;
  refreshTeamTimeline: (sessionId?: string) => Promise<void>;
  subscribeCoreEvents: () => () => void;

  sendMessage: (agentId: string, text: string) => Promise<void>;
  spawnFollowUpAgent: (params: {
    readonly sessionId: string;
    readonly task: string;
    readonly role?: string;
    readonly name?: string;
    readonly supersedesAgentId?: string;
  }) => Promise<void>;
  dismissAgent: (agentId: string) => Promise<{ readonly dismissedCount: number }>;
  dismissAllFailedAgents: (options?: {
    readonly sessionId?: string;
  }) => Promise<{ readonly dismissedCount: number }>;
  stopAgent: (agentId: string) => Promise<void>;
  stopAllAgents: (options?: {
    readonly sessionId?: string;
    readonly agentIds?: readonly string[];
  }) => Promise<{ readonly stoppedCount: number }>;
  killAgent: (agentId: string) => Promise<void>;
  killAllAgents: (options?: {
    readonly sessionId?: string;
    readonly activeOnly?: boolean;
  }) => Promise<{ readonly killedCount: number }>;
  redispatchAgent: (
    agentId: string,
    overrides?: {
      readonly role?: string;
      readonly model?: string;
      readonly effort?: string;
      readonly prompt?: string;
      readonly inPlace?: boolean;
    },
  ) => Promise<void>;
  /** Asks the lead to handle a teammate's work instead of redispatching it directly. */
  tellLeadAgent: (agentId: string, note?: string) => Promise<void>;
  switchAgentModel: (
    agentId: string,
    model: string,
    options?: {
      readonly effort?: string;
      readonly continueTurn?: boolean;
      readonly prompt?: string;
    },
  ) => Promise<void>;
  applyIsolation: (agentId: string) => Promise<{ readonly ok: boolean; readonly message?: string }>;
  discardIsolation: (agentId: string) => Promise<{ readonly ok: boolean; readonly message?: string }>;
  previewIsolationDiff: (agentId: string) => Promise<AgentIsolationDiffPreview>;
  passGate: (runId: string, stepId: string) => Promise<void>;
  blockGate: (runId: string, stepId: string, reason?: string) => Promise<void>;
  abortTeamRun: (runId: string) => Promise<void>;
  startTeamRun: (cwd: string, goal: string, parentSessionId?: string | null) => Promise<void>;
  setTeamMode: (
    sessionId: string,
    mode: "on" | "off",
    cwd?: string,
  ) => Promise<void>;
  setTeamGuard: (sessionId: string, enabled: boolean, cwd?: string) => Promise<void>;
}

/** Opening range + filter from the current session's teammates. */
function resolveHubOpenFor(
  s: Pick<
    AgentHubState,
    | "agents"
    | "alerts"
    | "agentByChildSession"
    | "attentionByAgentId"
    | "attentionAgentsCount"
    | "hubFilter"
  >,
  filter: AgentHubFilter | undefined,
): { readonly scope: AgentHubScope; readonly filter: AgentHubFilter } {
  const sess = useSessionStore.getState();
  const rootSessionId = resolveRootSessionId(
    sess.activeSessionId,
    sessionParentLookup(sess.sessionsById, s.agentByChildSession),
  );
  const own = countSessionScopeAgents(
    s.agents,
    s.alerts,
    rootSessionId,
    sess.sessionsById,
    s.attentionByAgentId,
  );
  return resolveHubOpenState(filter, s.hubFilter, {
    hasRootSession: rootSessionId !== null,
    sessionTotal: own.total,
    sessionAttention: own.attention,
    globalAttention: s.attentionAgentsCount,
  });
}

export const useAgentHubStore = create<AgentHubState>((set, get) => ({
  agents: [],
  agentById: {},
  agentByChildSession: {},
  agentsByParent: {},
  attentionByAgentId: EMPTY_ATTENTION_MAP,
  attentionCountByRootSession: {},
  activityByAgentId: {},
  runningAgentsCount: 0,
  attentionAgentsCount: 0,
  alerts: [],
  teamRuns: [],
  roleLabels: {},
  availableRoles: [],
  teamModeBySession: {},
  batchBySession: {},
  planBySession: {},
  timelineBySession: {},
  agentHubShortcut: "Alt+A",
  hubOpen: false,
  hubFilter: "all",
  hubScope: "session",
  loading: false,
  error: null,

  openHub: (filter, options) =>
    set((s) => {
      const next = resolveHubOpenFor(s, filter);
      return {
        hubOpen: true,
        hubFilter: next.filter,
        hubScope: options?.scope ?? next.scope,
      };
    }),
  closeHub: () => set({ hubOpen: false }),
  toggleHub: () =>
    set((s) => {
      if (s.hubOpen) return { hubOpen: false };
      const next = resolveHubOpenFor(s, undefined);
      return { hubOpen: true, hubFilter: next.filter, hubScope: next.scope };
    }),
  setHubFilter: (hubFilter) => set({ hubFilter }),
  setHubScope: (hubScope) => set({ hubScope }),

  async refreshAll(activeSessionId, cwd) {
    const seq = ++refreshAllSeq;
    set({ loading: true, error: null });
    try {
      const client = getCoreClient();
      const [agentsRes, alertsRes, runsRes, rolesRes, kbRes] = await Promise.all([
        client
          .query<Record<string, unknown>, AgentRecordView[]>({
            name: "agents.list",
            params: { all: true },
          })
          .catch(() => []),
        client
          .query<Record<string, unknown>, TeamAlertView[]>({
            name: "team.alerts.list",
            params: {},
          })
          .catch(() => []),
        client
          .query<Record<string, unknown>, TeamRunView[]>({
            name: "team.list",
            params: {},
          })
          .catch(() => []),
        client
          .query<
            Record<string, unknown>,
            Array<{
              readonly name: string;
              readonly label?: string;
              readonly labels?: Readonly<Record<string, string>>;
              readonly resolvedModelRef?: string;
              readonly resolvedModelLabel?: string;
            }>
          >({
            name: "team.roles",
            params: cwd ? { cwd } : {},
          })
          .catch(() => []),
        client
          .query<Record<string, unknown>, { readonly binding?: string }>({
            name: "keybindings.get",
            params: { action: "agentHub" },
          })
          .catch(() => ({ binding: "Alt+A" })),
      ]);

      // A newer refresh owns the global lists, but team state is keyed by session
      // and the newer call may name another session or none.
      if (seq !== refreshAllSeq) {
        if (activeSessionId) {
          await get().fetchSessionTeamState(activeSessionId, cwd);
        }
        return;
      }

      const roleLabels: Record<
        string,
        {
          readonly name: string;
          readonly label?: string;
          readonly labels?: Readonly<Record<string, string>>;
        }
      > = {};
      const availableRoles: TeamRoleOptionView[] = [];
      if (Array.isArray(rolesRes)) {
        for (const r of rolesRes) {
          if (r?.name) {
            const explicitLabel =
              r.label && r.label.toLowerCase() !== r.name.toLowerCase()
                ? r.label
                : undefined;
            if (explicitLabel || r.labels) {
              roleLabels[r.name] = {
                name: r.name,
                ...(explicitLabel ? { label: explicitLabel } : {}),
                ...(r.labels ? { labels: r.labels } : {}),
              };
            }
            availableRoles.push({
              name: r.name,
              label: explicitLabel || r.name,
              ...(r.labels ? { labels: r.labels } : {}),
              ...(r.resolvedModelRef ? { resolvedModelRef: r.resolvedModelRef } : {}),
              ...(r.resolvedModelLabel
                ? { resolvedModelLabel: r.resolvedModelLabel }
                : {}),
            });
          }
        }
      }

      const nextAgents = Array.isArray(agentsRes) ? agentsRes : [];
      const nextAlerts = Array.isArray(alertsRes) ? alertsRes : [];
      const indexes = buildAgentIndexes(
        nextAgents,
        nextAlerts,
        get().attentionCountByRootSession,
        useSessionStore.getState().sessionsById,
        get().attentionByAgentId,
      );

      set({
        agents: nextAgents,
        alerts: nextAlerts,
        ...indexes,
        teamRuns: Array.isArray(runsRes) ? runsRes : [],
        roleLabels,
        availableRoles,
        ...(kbRes?.binding ? { agentHubShortcut: kbRes.binding } : {}),
        loading: false,
      });

      if (activeSessionId) {
        await get().fetchSessionTeamState(activeSessionId, cwd);
      }
    } catch (err) {
      if (seq !== refreshAllSeq) {
        return;
      }
      set({
        loading: false,
        error: formatUserError(err),
      });
    }
  },

  async fetchSessionTeamState(sessionId, cwd) {
    try {
      const client = getCoreClient();
      const [modeRes, batchRes, planRes, timelineRes] = await Promise.all([
        client
          .query<Record<string, unknown>, TeamModeStateView>({
            name: "team.mode.get",
            params: { sessionId, ...(cwd ? { cwd } : {}) },
          })
          .catch(() => undefined),
        client
          .query<Record<string, unknown>, TeamBatchInfoView>({
            name: "team.batch.get",
            params: { sessionId, ...(cwd ? { cwd } : {}) },
          })
          .catch(() => undefined),
        client
          .query<Record<string, unknown>, TeamPlanView>({
            name: "team.plan.get",
            params: { sessionId, ...(cwd ? { cwd } : {}) },
          })
          .catch(() => undefined),
        client
          .query<Record<string, unknown>, TeamTimelineResult>({
            name: "team.timeline.get",
            params: { sessionId },
          })
          .catch(() => null),
      ]);
      set((s) => {
        const planKey = planRes?.sessionId || sessionId;
        const timelineKey = timelineRes?.sessionId || sessionId;
        return {
          teamModeBySession: modeRes
            ? { ...s.teamModeBySession, [sessionId]: modeRes }
            : s.teamModeBySession,
          batchBySession: batchRes
            ? { ...s.batchBySession, [sessionId]: batchRes }
            : s.batchBySession,
          planBySession:
            planRes !== undefined
              ? {
                  ...s.planBySession,
                  [sessionId]: planRes.plan ?? null,
                  ...(planKey !== sessionId
                    ? { [planKey]: planRes.plan ?? null }
                    : {}),
                }
              : s.planBySession,
          timelineBySession:
            timelineRes && Array.isArray(timelineRes.events)
              ? {
                  ...s.timelineBySession,
                  [sessionId]: timelineRes.events,
                  ...(timelineKey !== sessionId
                    ? { [timelineKey]: timelineRes.events }
                    : {}),
                }
              : s.timelineBySession,
        };
      });
    } catch {
      // ignore transient errors
    }
  },

  async refreshTeamTimeline(sessionId) {
    try {
      const client = getCoreClient();
      const res = await client
        .query<Record<string, unknown>, TeamTimelineResult>({
          name: "team.timeline.get",
          params: sessionId ? { sessionId } : {},
        })
        .catch(() => null);
      if (!res || !Array.isArray(res.events)) return;
      set((s) => {
        const next: Record<string, readonly TeamTimelineEvent[]> = {
          ...s.timelineBySession,
        };
        if (sessionId) {
          next[sessionId] = res.events;
        }
        if (res.sessionId) {
          next[res.sessionId] = res.events;
        }
        return { timelineBySession: next };
      });
    } catch {
      // ignore transient errors
    }
  },

  subscribeCoreEvents() {
    const client = getCoreClient();
    const unsubs: Array<() => void> = [];
    const hiddenSessionIds = new Set<string>();
    const pendingActivity = new Map<string, AgentActivityEntry>();
    let activityFlushTimer: ReturnType<typeof setTimeout> | null = null;
    const timelineRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

    const scheduleTimelineRefresh = (sid: string) => {
      if (!sid || hiddenSessionIds.has(sid)) return;
      const prev = timelineRefreshTimers.get(sid);
      if (prev !== undefined) clearTimeout(prev);
      timelineRefreshTimers.set(
        sid,
        setTimeout(() => {
          timelineRefreshTimers.delete(sid);
          if (!hiddenSessionIds.has(sid)) {
            void get().refreshTeamTimeline(sid);
          }
        }, 120),
      );
    };

    const pendingAgentProgress = new Map<string, AgentRecordView>();
    let agentProgressFlushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushAgentProgress = () => {
      if (agentProgressFlushTimer !== null) {
        clearTimeout(agentProgressFlushTimer);
        agentProgressFlushTimer = null;
      }
      if (pendingAgentProgress.size === 0) return;
      const batch = [...pendingAgentProgress.values()];
      pendingAgentProgress.clear();
      set((s) => {
        let cur: Pick<
          AgentHubState,
          | "agents"
          | "alerts"
          | "agentById"
          | "agentByChildSession"
          | "agentsByParent"
          | "attentionByAgentId"
          | "attentionCountByRootSession"
          | "runningAgentsCount"
          | "attentionAgentsCount"
        > = s;
        for (const rec of batch) {
          cur = { ...cur, ...upsertAgentInState(cur, rec) };
        }
        const { alerts: _alerts, ...rest } = cur;
        return rest;
      });
    };

    const flushActivity = () => {
      activityFlushTimer = null;
      if (pendingActivity.size === 0) return;
      const batch = [...pendingActivity.entries()];
      pendingActivity.clear();
      set((s) => {
        const next: Record<string, AgentActivityEntry> = { ...s.activityByAgentId };
        for (const [id, entry] of batch) {
          next[id] = entry;
        }
        return { activityByAgentId: next };
      });
    };

    unsubs.push(
      client.subscribe<AgentRecordView>("agent.updated", (ev) => {
        const rec = ev.payload;
        if (!rec?.id) return;
        if (
          hiddenSessionIds.has(rec.parentSessionId) ||
          (rec.childSessionId && hiddenSessionIds.has(rec.childSessionId))
        ) {
          pendingAgentProgress.delete(rec.id);
          return;
        }
        const prev =
          pendingAgentProgress.get(rec.id) ?? get().agentById[rec.id];
        const isProgressOnlyTick =
          prev !== undefined &&
          !didAgentAttentionInputsChange(prev, rec) &&
          prev.servedModel === rec.servedModel;
        if (isProgressOnlyTick) {
          pendingAgentProgress.set(rec.id, rec);
          if (agentProgressFlushTimer === null) {
            agentProgressFlushTimer = setTimeout(flushAgentProgress, 64);
          }
          return;
        }
        pendingAgentProgress.delete(rec.id);
        if (pendingAgentProgress.size > 0) {
          flushAgentProgress();
        }
        // R13: stall notifications come only from Core `NotificationService`.
        set((s) => upsertAgentInState(s, rec));
      }),
    );

    unsubs.push(
      client.subscribe<{
        readonly agentId: string;
        readonly activity: string;
        readonly timestamp: number;
      }>("agent.activity", (ev) => {
        const p = ev.payload;
        if (!p?.agentId) return;
        pendingActivity.set(p.agentId, {
          text: p.activity,
          at: p.timestamp,
        });
        if (activityFlushTimer === null) {
          activityFlushTimer = setTimeout(flushActivity, 120);
        }
      }),
    );

    unsubs.push(
      client.subscribe<TeamAlertView>("team.alert", (ev) => {
        const alert = ev.payload;
        if (!alert?.id) return;
        if (hiddenSessionIds.has(alert.parentSessionId)) return;
        set((s) => {
          const nextAlerts = [
            alert,
            ...s.alerts.filter((a) => a.id !== alert.id),
          ].slice(0, 100);
          const nextAttention = recomputeHubAttention(
            { ...s, alerts: nextAlerts },
            useSessionStore.getState().sessionsById,
          );
          return {
            alerts: nextAlerts,
            ...nextAttention,
          };
        });
      }),
    );

    unsubs.push(
      client.subscribe<TeamRunView>("team.updated", (ev) => {
        const run = ev.payload;
        if (!run?.id) return;
        set((s) => {
          const exists = s.teamRuns.some((r) => r.id === run.id);
          return {
            teamRuns: exists
              ? s.teamRuns.map((r) => (r.id === run.id ? run : r))
              : [run, ...s.teamRuns].slice(0, 200),
          };
        });
      }),
    );

    unsubs.push(
      client.subscribe<{
        readonly sessionId: string;
        readonly plan: TeamPlanManifest | null;
      }>("team.plan.updated", (ev) => {
        const p = ev.payload;
        if (!p?.sessionId) return;
        set((s) => ({
          planBySession: {
            ...s.planBySession,
            [p.sessionId]: p.plan ?? null,
          },
        }));
        scheduleTimelineRefresh(p.sessionId);
      }),
    );

    unsubs.push(
      client.subscribe<{
        readonly sessionId?: string;
        readonly event?: TeamTimelineEvent;
      }>("team.timeline.updated", (ev) => {
        const p = ev.payload;
        const sid = p?.sessionId;
        if (!sid || hiddenSessionIds.has(sid)) return;
        const incoming = p?.event;
        if (
          incoming &&
          typeof incoming.at === "number" &&
          typeof incoming.kind === "string"
        ) {
          set((s) => {
            const existing = s.timelineBySession[sid] ?? [];
            const tail =
              existing.length > 0 ? existing[existing.length - 1] : undefined;
            if (
              tail &&
              tail.at === incoming.at &&
              tail.kind === incoming.kind &&
              tail.from === incoming.from &&
              tail.ref === incoming.ref &&
              tail.summary === incoming.summary
            ) {
              return s;
            }
            const nextEvents =
              existing.length >= 500
                ? [...existing.slice(existing.length - 499), incoming]
                : [...existing, incoming];
            return {
              timelineBySession: {
                ...s.timelineBySession,
                [sid]: nextEvents,
              },
            };
          });
        }
        scheduleTimelineRefresh(sid);
      }),
    );

    unsubs.push(
      client.subscribe<TeamModeStateView>("team.mode.updated", (ev) => {
        const st = ev.payload;
        if (!st?.sessionId) return;
        set((s) => ({
          teamModeBySession: {
            ...s.teamModeBySession,
            [st.sessionId]: st,
          },
        }));
      }),
    );

    unsubs.push(
      client.subscribe<{
        readonly id: string;
        readonly archived?: boolean;
        readonly status?: string;
        readonly parentSessionId?: string;
      }>("session.updated", (ev) => {
        const summary = ev.payload;
        if (!summary?.id) return;
        const isHidden =
          summary.archived === true || summary.status === "disposed";
        if (isHidden) {
          hiddenSessionIds.add(summary.id);
          set((s) => {
            // Cascade eviction through any nested child sessions in-memory
            let added = true;
            while (added) {
              added = false;
              for (const a of s.agents) {
                if (
                  hiddenSessionIds.has(a.parentSessionId) &&
                  a.childSessionId &&
                  !hiddenSessionIds.has(a.childSessionId)
                ) {
                  hiddenSessionIds.add(a.childSessionId);
                  added = true;
                }
              }
            }
            const nextAgents = s.agents.filter(
              (a) =>
                !hiddenSessionIds.has(a.parentSessionId) &&
                (!a.childSessionId || !hiddenSessionIds.has(a.childSessionId)),
            );
            const nextAlerts = s.alerts.filter(
              (al) => !hiddenSessionIds.has(al.parentSessionId),
            );
            const nextRuns = s.teamRuns.filter(
              (r) => !r.parentSessionId || !hiddenSessionIds.has(r.parentSessionId),
            );
            const withoutHidden = <T>(
              record: Readonly<Record<string, T>>,
            ): Record<string, T> => {
              let changed = false;
              const next: Record<string, T> = {};
              for (const [id, value] of Object.entries(record)) {
                if (hiddenSessionIds.has(id)) changed = true;
                else next[id] = value;
              }
              return changed ? next : (record as Record<string, T>);
            };
            const nextModes = withoutHidden(s.teamModeBySession);
            const nextPlans = withoutHidden(s.planBySession);
            const nextBatches = withoutHidden(s.batchBySession);
            const nextTimelines = withoutHidden(s.timelineBySession);
            const mapsChanged =
              nextModes !== s.teamModeBySession ||
              nextPlans !== s.planBySession ||
              nextBatches !== s.batchBySession ||
              nextTimelines !== s.timelineBySession;
            if (
              nextAgents.length === s.agents.length &&
              nextAlerts.length === s.alerts.length &&
              nextRuns.length === s.teamRuns.length &&
              !mapsChanged
            ) {
              return s;
            }
            const indexes = buildAgentIndexes(
              nextAgents,
              nextAlerts,
              s.attentionCountByRootSession,
              useSessionStore.getState().sessionsById,
              s.attentionByAgentId,
            );
            return {
              agents: nextAgents,
              alerts: nextAlerts,
              teamRuns: nextRuns,
              teamModeBySession: nextModes,
              planBySession: nextPlans,
              batchBySession: nextBatches,
              timelineBySession: nextTimelines,
              ...indexes,
            };
          });
        } else if (hiddenSessionIds.has(summary.id)) {
          hiddenSessionIds.delete(summary.id);
          if (!summary.parentSessionId) {
            void get().refreshAll();
          }
        }
      }),
    );

    return () => {
      if (activityFlushTimer !== null) {
        clearTimeout(activityFlushTimer);
        activityFlushTimer = null;
      }
      for (const timer of timelineRefreshTimers.values()) {
        clearTimeout(timer);
      }
      timelineRefreshTimers.clear();
      if (agentProgressFlushTimer !== null) {
        clearTimeout(agentProgressFlushTimer);
        agentProgressFlushTimer = null;
      }
      pendingActivity.clear();
      pendingAgentProgress.clear();
      for (const u of unsubs) u();
    };
  },

  async sendMessage(agentId, text) {
    await getCoreClient().dispatch({
      name: "agents.message",
      payload: { id: agentId, text },
    });
  },

  async spawnFollowUpAgent(params) {
    await getCoreClient().dispatch({
      name: "agents.spawn",
      payload: {
        sessionId: params.sessionId,
        task: params.task,
        ...(params.role ? { role: params.role } : {}),
        ...(params.name ? { name: params.name } : {}),
        ...(params.supersedesAgentId
          ? { supersedesAgentId: params.supersedesAgentId }
          : {}),
      },
    });
  },

  async dismissAgent(agentId) {
    const res = await getCoreClient().dispatch<
      { readonly id: string },
      { readonly dismissedCount?: number; readonly agents?: readonly AgentRecordView[] }
    >({
      name: "agents.dismiss",
      payload: { id: agentId },
    });
    if (Array.isArray(res?.agents)) {
      set((s) => {
        let cur: Pick<
          AgentHubState,
          | "agents"
          | "alerts"
          | "agentById"
          | "agentByChildSession"
          | "agentsByParent"
          | "attentionByAgentId"
          | "attentionCountByRootSession"
          | "runningAgentsCount"
          | "attentionAgentsCount"
        > = s;
        for (const rec of res.agents!) {
          cur = { ...cur, ...upsertAgentInState(cur, rec) };
        }
        const { alerts: _alerts, ...rest } = cur;
        return rest;
      });
    }
    return { dismissedCount: res?.dismissedCount ?? 0 };
  },

  async dismissAllFailedAgents(options) {
    const res = await getCoreClient().dispatch<
      { readonly all: true; readonly sessionId?: string },
      { readonly dismissedCount?: number; readonly agents?: readonly AgentRecordView[] }
    >({
      name: "agents.dismiss",
      payload: {
        all: true,
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      },
    });
    if (Array.isArray(res?.agents) && res.agents.length > 0) {
      set((s) => {
        let cur: Pick<
          AgentHubState,
          | "agents"
          | "alerts"
          | "agentById"
          | "agentByChildSession"
          | "agentsByParent"
          | "attentionByAgentId"
          | "attentionCountByRootSession"
          | "runningAgentsCount"
          | "attentionAgentsCount"
        > = s;
        for (const rec of res.agents!) {
          cur = { ...cur, ...upsertAgentInState(cur, rec) };
        }
        const { alerts: _alerts, ...rest } = cur;
        return rest;
      });
    }
    return { dismissedCount: res?.dismissedCount ?? 0 };
  },

  async stopAgent(agentId) {
    await getCoreClient().dispatch({
      name: "agents.stop",
      payload: { id: agentId },
    });
  },

  async stopAllAgents(options) {
    const res = await getCoreClient().dispatch<
      {
        readonly sessionId?: string;
        readonly agentIds?: readonly string[];
      },
      { readonly stoppedCount?: number }
    >({
      name: "agents.stopAll",
      payload: {
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options?.agentIds && options.agentIds.length > 0
          ? { agentIds: options.agentIds }
          : {}),
      },
    });
    return { stoppedCount: res?.stoppedCount ?? 0 };
  },

  async killAgent(agentId) {
    await getCoreClient().dispatch({
      name: "agents.kill",
      payload: { id: agentId },
    });
  },

  async killAllAgents(options) {
    const res = await getCoreClient().dispatch<
      {
        readonly sessionId?: string;
        readonly activeOnly?: boolean;
      },
      { readonly killedCount?: number }
    >({
      name: "agents.killAll",
      payload: {
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options?.activeOnly ? { activeOnly: true } : {}),
      },
    });
    return { killedCount: res?.killedCount ?? 0 };
  },

  async redispatchAgent(agentId, overrides) {
    await getCoreClient().dispatch({
      name: "agents.redispatch",
      payload: { id: agentId, ...overrides },
    });
  },

  async tellLeadAgent(agentId, note) {
    await getCoreClient().dispatch({
      name: "agents.tellLead",
      payload: { id: agentId, ...(note ? { note } : {}) },
    });
  },

  async switchAgentModel(agentId, model, options) {
    await getCoreClient().dispatch({
      name: "agents.switchModel",
      payload: {
        id: agentId,
        model,
        ...(options?.effort ? { effort: options.effort } : {}),
        ...(options?.continueTurn ? { continue: true } : {}),
        ...(options?.prompt ? { prompt: options.prompt } : {}),
      },
    });
  },

  async applyIsolation(agentId) {
    return getCoreClient().dispatch<
      { id: string; action: "apply" },
      { ok: boolean; message?: string }
    >({
      name: "agents.isolation",
      payload: { id: agentId, action: "apply" },
    });
  },

  async discardIsolation(agentId) {
    return getCoreClient().dispatch<
      { id: string; action: "discard" },
      { ok: boolean; message?: string }
    >({
      name: "agents.isolation",
      payload: { id: agentId, action: "discard" },
    });
  },

  async previewIsolationDiff(agentId) {
    return getCoreClient().dispatch<
      { id: string; action: "diff" },
      AgentIsolationDiffPreview
    >({
      name: "agents.isolation",
      payload: { id: agentId, action: "diff" },
    });
  },

  async passGate(runId, stepId) {
    await getCoreClient().dispatch({
      name: "team.gate.pass",
      payload: { id: runId, stepId },
    });
  },

  async blockGate(runId, stepId, reason) {
    await getCoreClient().dispatch({
      name: "team.gate.block",
      payload: { id: runId, stepId, ...(reason ? { reason } : {}) },
    });
  },

  async abortTeamRun(runId) {
    await getCoreClient().dispatch({
      name: "team.abort",
      payload: { id: runId },
    });
  },

  async startTeamRun(cwd, goal, parentSessionId) {
    await getCoreClient().dispatch({
      name: "team.start",
      payload: {
        cwd,
        goal,
        autoDispatch: true,
        ...(parentSessionId ? { parentSessionId } : {}),
      },
    });
  },

  async setTeamMode(sessionId, mode, cwd) {
    await getCoreClient().dispatch({
      name: "team.mode.set",
      payload: { sessionId, mode, ...(cwd ? { cwd } : {}) },
    });
  },

  async setTeamGuard(sessionId, enabled, cwd) {
    await getCoreClient().dispatch({
      name: "team.guard",
      payload: { sessionId, action: enabled ? "on" : "off", ...(cwd ? { cwd } : {}) },
    });
  },
}));

/**
 * Stable map of teammate attention classifications (entries with `owner: "none"` omitted).
 * Shared across banners, filters, badges, and outcome threads so all counts agree.
 */
export function useAgentAttentionMap(): ReadonlyMap<string, AgentAttention> {
  return useAgentHubStore((s) => s.attentionByAgentId);
}

// Keep teammate attention counts in sync whenever a lead session's status/activity/outcome
// changes in `useSessionStore`, while skipping streaming ticks (`sessionsById` ref unchanged)
// and routine `thinking <-> tool` oscillations.
useSessionStore.subscribe((nextSess, prevSess) => {
  if (nextSess.sessionsById === prevSess.sessionsById) return;
  const hub = useAgentHubStore.getState();
  if (hub.agents.length === 0) return;
  if (!didTrackedLeadSessionsChange(hub, prevSess.sessionsById, nextSess.sessionsById)) {
    return;
  }
  useAgentHubStore.setState((s) => {
    const nextAttention = recomputeHubAttention(s, nextSess.sessionsById);
    if (
      nextAttention.attentionByAgentId === s.attentionByAgentId &&
      nextAttention.attentionAgentsCount === s.attentionAgentsCount &&
      nextAttention.attentionCountByRootSession === s.attentionCountByRootSession
    ) {
      return s;
    }
    return nextAttention;
  });
});
