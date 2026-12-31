import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import {
  resolveContextTokens,
  type ApprovalRequestId,
  type Decision,
  type ModelRef,
  type PermissionMode,
  type RuntimeSkillSpec,
} from "@mira/runtime-api";
import {
  isAgentFailureReason,
  type AgentDirectFixItem,
  type AgentDirectFixRoundSummary,
  type AgentDirectFixState,
  type AgentFailureReason,
  type AgentModelSwitchRecord,
  type AgentQuery,
  type AgentQueueWaitingTarget,
  type AgentRecord,
  type AgentStatus,
  type AgentStore,
  type AgentTerminationBy,
  type AgentTerminationRecord,
  type AgentVerdict,
  type HeavyTaskHolder,
  type HeavyTaskWaitInfo,
  type SessionAgentQueueItem,
  type SessionAgentQueueSummary,
  type Store,
} from "@mira/store-api";
import {
  detectReadOnlyBriefDemands,
  findCapableRoles,
  formatCapableRoleCandidates,
  formatFailureReasonLabel,
  formatLocalHHMM,
  NON_TRANSIENT_FAILURE_REASONS,
  normalizeTaskAssignment,
  parseAgentCapabilities,
  roleMissingCapabilities,
} from "./agent-capabilities.ts";
import {
  APPROVAL_GRANT_KV_PREFIX,
  APPROVAL_GRANT_USED_KV_PREFIX,
  HELD_APPROVAL_KV_PREFIX,
  SCHEDULER_STATE_KV_KEY,
  advanceFairState,
  computeAgentQueueSnapshot,
  computeCanonicalArgsHash,
  computeQueueInfoMap,
  countSessionAgents,
  createEmptySchedulerState,
  extractExactApprovalInput,
  fingerprintAgentQueueInfo,
  makeApprovalGrantUsedKey,
  reconcileFullSinceTimestamps,
  resolveTeamMaxConcurrent,
  selectNextCandidate,
  type AgentQueueSnapshot,
  type ApprovalGrantUsedMarker,
  type ApprovalRiskClassification,
  type PersistedSchedulerState,
  type SchedulerCandidate,
  type SchedulerHolder,
  type SchedulerSnapshot,
} from "./agent-scheduler.ts";
import {
  captureGitTargetSnapshot,
  collectWorkspaceChanges,
  doesProvidedCommitMatchHead,
  type GitTargetSnapshot,
  inferVerdictKindForRole,
  isMisplacedVerdictData,
  MISPLACED_VERDICT_ERROR,
  MISSING_VERDICT_WARNING,
  dirtyVerdictWarning,
  parseRawVerdictInput,
  resolveVerdictCommitInRepo,
  verdictMatchesCommit,
} from "./agent-verdict.ts";
import { publishSharedVerdictDetailed } from "./shared-verdicts.ts";
import {
  NON_AUTHOR_UTILITY_ROLES,
  collectSessionAuthorAttributions,
  formatVendorAuthorSummary,
  groupAuthorConflictsByVendor,
  parseModelStringToRef,
  pickCrossVendorVerifierModel,
  scoreCatalogVerifierCandidate,
  vendorOf,
  type AuthorCandidateAgent,
  type CommitAuthorAttribution,
} from "./model-vendor.ts";
import {
  MAX_PENDING_GIT_COMMIT_AGE_MS,
  MAX_PENDING_GIT_COMMIT_OBSERVATIONS,
  MAX_PENDING_GIT_COMMIT_POLLS,
  MAX_PENDING_GIT_COMMIT_POST_END_TTL_MS,
  PENDING_GIT_COMMIT_MIN_POLL_INTERVAL_MS,
  extractShellCommandInput,
  isBackgroundPendingOutput,
  isNoOpGitCommitOutput,
  isSameCommitSha,
  isSettledNonAuthoredReflogForPending,
  listAuthoredCommitsSinceBaseline,
  listAuthoredCommitsSinceBaselineSync,
  matchReflogEntryToPending,
  parseGitCommitCommand,
  readGitHeadSha,
  readGitHeadShaSync,
  readGitReflogSnapshot,
  readGitReflogSnapshotSync,
  resolveGitCommandTargetDir,
  resolveGitDirCanonical,
  resolveGitDirCanonicalSync,
  sliceNewReflogEntries,
  type PendingGitCommitObservation,
} from "./commit-attribution.ts";
import type { TeamPlanView } from "@mira/ui-api";
import { createScopedTranslator } from "./i18n/index.ts";
import agentEnCatalog from "./locales/en/agent.json";
import agentZhCnCatalog from "./locales/zh-CN/agent.json";
import {
  resolveSessionProjectRoot,
  type MiraConfigStore,
} from "./mira-config.ts";

const AGENT_LOCALE_CATALOGS = {
  en: agentEnCatalog,
  "zh-CN": agentZhCnCatalog,
} as const;
import { appendTeamStoredEvent } from "./team-events.ts";
import type { PromptTemplateRegistry } from "./config/index.ts";
import {
  applyAgentIsolation,
  batchHaveIsolatedChangesLandedInTargetCheckout,
  captureCheckoutDiffBaseline,
  cleanupWorktreeAndBranch,
  computeCheckoutDiffDelta,
  createAgentWorktree,
  createIsolationBoundaryHook,
  discardAgentIsolation,
  extractToolResultLineDelta,
  findLinkedGitWorktreeRoot,
  inspectLiveWorktreeMutation,
  inspectSanitizedAgentDiff,
  isMainGitCheckoutDir,
  isSameOrInsidePath,
  resolveReferencedExternalLinkedWorktree,
  snapshotWorktreeBeforeRemoval,
  finalizeAgentIsolation,
  isAgentIsolationInfo,
  shouldAutoIsolateDispatch,
  type AgentIsolationActionResult,
  type AgentIsolationApplyOptions,
  type AgentIsolationInfo,
  type CheckoutDiffBaseline,
  type SanitizedAgentDiffInspection,
} from "./agent-isolation.ts";
import type { GitService } from "./git-service.ts";
import { HOOK_EXTENSION_POINT } from "./hook-service.ts";
import { formatModelRefString, type ModelService } from "./model-service.ts";
import { readTeamParityConfig, type TeamParityConfig } from "./parity-config.ts";
import {
  assembleSubagentSystemPrompt,
  formatSubagentAssignmentPrompt,
  normalizeEffortToThinkingLevel,
  parseModelSpecString,
  READ_ONLY_TOOL_NAMES,
  stripSubagentAssignmentBoilerplate,
  RoleRegistry,
} from "./role-registry.ts";
import { SESSION_ASK_RESOLVED_TOPIC } from "./session-activity.ts";
import { isToolLessServedModel } from "./session/session-helpers.ts";
import { parseInternalUrl } from "./tools/internal-url-parse.ts";
import type { SessionInboxService } from "./session-inbox.ts";
import {
  hasCompleteAgentChildMetadata,
  MISSING_OUTCOME_FALLBACK_SUMMARY,
  SESSION_EVENT_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SESSION_UPDATED_TOPIC,
  type SessionOutcomeChangedPayload,
  type SessionRuntimeEventPayload,
  type PromptTurnOptions,
  type SystemNoticeKind,
  type SessionService,
  type SessionSummary,
  type SessionInboxNotice,
} from "./session-service.ts";
import { yieldDeliveryView } from "./yield-delivery.ts";
import { discoverAgentsMdFiles } from "./skill-loader.ts";
import { clampSubagentPermissionMode } from "./subagent-helpers.ts";
import { isDangerousApprovalRequest } from "./tool-permissions.ts";

export const AGENT_UPDATED_TOPIC = "agent.updated";
export const AGENT_ACTIVITY_TOPIC = "agent.activity";
const HEAVY_TASKS_CHANGED_TOPIC = "heavyTasks.changed";
/** Bounds simultaneous session-start handshakes without imposing a headcount cap. */
const MAX_CONCURRENT_START_HANDSHAKES = 8;

interface HeavyTaskSnapshotLike {
  readonly enabled?: boolean;
  readonly limit?: number;
  readonly holders?: readonly HeavyTaskHolder[];
  readonly waiting?: readonly {
    readonly sessionId: string;
    readonly command: string;
    readonly wait: HeavyTaskWaitInfo;
  }[];
}

interface HeavyTasksServiceLike {
  snapshot(): HeavyTaskSnapshotLike;
}

function fingerprintHeavyWaitInfo(info: HeavyTaskWaitInfo): string {
  return JSON.stringify({
    r: info.reason,
    s: info.since,
    l: info.limit,
    a: info.ahead,
    h: info.holders.map((h) => [
      h.sessionId ?? "",
      h.command,
      h.since,
      h.pid ?? 0,
    ]),
  });
}

/** Maximum retained `applied + idle` isolated worktrees per root session before LRU cleanup. */
export const MAX_RETAINED_APPLIED_WORKTREES = 6;
const SILENCE_WATCH_KV_PREFIX = "agent:silence_watch:";
const SILENCE_WATCH_MAX_FINGERPRINTS = 64;

/** Re-check interval while a subagent prompt waits for its child session's active turn. */
const CHILD_IDLE_POLL_MS = 250;
/** How often a session's unmerged subagent changes are checked against merged PRs. */
const MERGED_ISOLATION_CHECK_INTERVAL_MS = 5 * 60_000;
/** Delay before the inbox re-checks a child session once its subagent turn has settled. */
const INBOX_RESUME_DELAY_MS = 20;

/** The child session already runs a turn: the prompt must wait, it did not fail. */
function isSessionBusyError(err: unknown): boolean {
  const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  return code === "SESSION_BUSY" || /already has an active turn/i.test(msg);
}

/** The child session (or its runtime) is gone: a teardown, never a subagent failure. */
function isSessionDisposedError(err: unknown): boolean {
  if (err === undefined || err === null || err === "") return false;
  const code = typeof err === "object" && "code" in err ? err.code : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === "SESSION_DISPOSED" ||
    code === "SESSION_NOT_FOUND" ||
    /is (?:already )?disposed/i.test(msg)
  );
}

function isConcreteModelId(model?: string): model is string {
  const trimmed = model?.trim();
  if (!trimmed) return false;
  return !/(^|\/)(group|auto)\//.test(trimmed);
}

/**
 * Concrete model that served an agent. Runtimes that never emit `model.resolved`
 * (e.g. an external engine reached through a routing group) still pin the concrete
 * model on the child session, while the agent record only holds the group name.
 */
function resolveAgentServedModel(
  rec: Pick<AgentRecord, "model" | "servedModel">,
  childSession: { readonly model?: ModelRef; readonly servedModel?: { readonly id: string } } | undefined,
): string | undefined {
  const sessionModel = childSession?.model ? formatModelRefString(childSession.model) : undefined;
  return (
    rec.servedModel ??
    (childSession?.servedModel?.id?.trim() || undefined) ??
    [sessionModel, rec.model].find(isConcreteModelId)?.trim()
  );
}

export const TERMINAL_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set([
  "expired",
  "failed",
  "killed",
]);

export const CONTINUABLE_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set([
  "idle",
  "aborted",
]);

export const ACTIVE_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set([
  "queued",
  "running",
  "waiting_approval",
]);

export function isInformalYieldData(yieldData: unknown): boolean {
  if (!yieldData || typeof yieldData !== "object" || Array.isArray(yieldData)) {
    return false;
  }
  const rec = yieldData as Record<string, unknown>;
  return rec.informalDelivery === true || rec.reportedEarly === true;
}

export function isAgentReportedEarly(record: AgentRecord): boolean {
  return record.reportedEarly === true || isInformalYieldData(record.yieldData);
}

/**
 * Canonical completion check: an agent is formally completed only when
 * it ended in `idle` via explicit `yield` (not an early/informal proxy reply).
 */
export function isAgentCompleted(record: AgentRecord): boolean {
  return record.status === "idle" && !isAgentReportedEarly(record);
}

function sanitizeRuntimeErrorForChineseReason(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/^the operation was aborted\.?$/i.test(trimmed) || /^aborterror:?/i.test(trimmed)) {
    return "执行被中止";
  }
  if (/^interrupted$/i.test(trimmed)) {
    return "回合被中断";
  }
  if (/^aborted$/i.test(trimmed)) {
    return "回合被中止";
  }
  return trimmed;
}

type AgentReasonFields = Pick<AgentRecord, "reasonText" | "reasonCode" | "reasonParams">;

export function formatTerminationActorLabel(by: AgentTerminationBy): string {
  switch (by) {
    case "user":
      return "用户";
    case "lead":
      return "主控";
    case "watch":
    case "system":
      return "系统";
  }
}

export function formatTerminationReasonText(
  status: "killed" | "aborted",
  term: AgentTerminationRecord,
): string {
  const actor = formatTerminationActorLabel(term.by);
  const reasonPart = term.reason?.trim() ? `原因：${term.reason.trim()}` : "未填写原因";
  return status === "killed"
    ? `队员已被${actor}终止（${reasonPart}），无法继续，可改派新队员。`
    : `回合已被${actor}停止（${reasonPart}），可继续追问或改派。`;
}

/**
 * Canonical outcome reason for non-completed states: `reasonCode` +
 * `reasonParams` are rendered by UIs through i18n; `reasonText` is the Chinese line
 * placed in the lead's inbox context. Returns `{}` for formal completion.
 */
export function resolveAgentOutcomeReason(
  record: Pick<
    AgentRecord,
    "status" | "error" | "failureReason" | "reportedEarly" | "yieldData" | "termination"
  >,
  options?: {
    readonly reportedEarly?: boolean;
    readonly abortReason?: string;
  },
): AgentReasonFields {
  const early =
    options?.reportedEarly ??
    (record.reportedEarly === true || isInformalYieldData(record.yieldData));
  const rawError = record.error?.trim();
  const errorParams = rawError ? { reasonParams: { error: rawError } } : {};
  switch (record.status) {
    case "idle":
      return early
        ? {
            reasonCode: "reported_early",
            reasonText:
              "队员尚未正式交付（可能由外部代答提前返回），暂未计为完成；可继续追问或等待正式交付。",
          }
        : {};
    case "aborted": {
      if (options?.abortReason === "restart") {
        return {
          reasonCode: "aborted_restart",
          reasonText: "服务重启导致回合中断，可继续追问或改派。",
        };
      }
      if (record.termination) {
        return {
          reasonCode: "aborted",
          reasonText: formatTerminationReasonText("aborted", record.termination),
          ...errorParams,
        };
      }
      const clean = sanitizeRuntimeErrorForChineseReason(rawError);
      return {
        reasonCode: "aborted",
        reasonText: clean
          ? `回合被中断（原因：${clean}），可继续追问或改派。`
          : "回合被用户或系统中断，可继续追问或改派。",
        ...errorParams,
      };
    }
    case "failed": {
      const fr = record.failureReason;
      const reasonTag = fr
        ? `（${formatFailureReasonLabel(fr, "zh-CN")} / ${fr}）`
        : "";
      return {
        reasonCode: "failed",
        reasonText: `执行失败${reasonTag}：${sanitizeRuntimeErrorForChineseReason(rawError) ?? "未知错误"}`,
        ...errorParams,
      };
    }
    case "killed":
      return {
        reasonCode: "killed",
        reasonText: record.termination
          ? formatTerminationReasonText("killed", record.termination)
          : "队员已被终止，无法继续，可改派新队员。",
      };
    case "expired":
      return {
        reasonCode: "expired",
        reasonText: "队员空闲超时已回收，无法继续，可改派新队员。",
      };
    default:
      return {};
  }
}

/** Fields cleared whenever an agent leaves the stalled state. */
const CLEARED_STALL_FIELDS = {
  stalled: undefined,
  stalledAt: undefined,
  stallReason: undefined,
} as const;

export interface SpawnTaskSpec {
  readonly agent?: string;
  readonly name?: string;
  /** Optional outcome thread ID from `team://plan` (`threads[].id`, e.g. `"backend"`, `"logs"`). */
  readonly thread?: string;
  readonly task: string;
  readonly solutionSpace?: string;
  readonly effort?: string;
  readonly model?: string;
  /** Set only by user-issued commands (redispatch); lead tool calls never set it. */
  readonly operatorModel?: boolean;
  readonly isolated?: boolean;
  /** Run this task read-only (no edits, shell, or write tools), even on a writable role. */
  readonly readOnly?: boolean;
  /** Optional peer agent names or IDs assigned for review by this agent (`task.tasks[].reviews`). */
  readonly reviews?: readonly string[];
  /** Optional declared capabilities required from the target role (`write | exec | network | browser`). */
  readonly capabilities?: readonly string[];
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly permissionMode?: PermissionMode;
}

export interface SpawnAgentBatchInput {
  readonly parentSessionId: string;
  readonly cwd?: string;
  readonly context?: string;
  readonly tasks: readonly SpawnTaskSpec[];
  readonly signal?: AbortSignal;
  readonly blockingTimeoutSec?: number;
  /** Optional terminal/failed agent ID superseded by this follow-up spawn. */
  readonly supersedesAgentId?: string;
}

export interface SpawnAgentBatchResult {
  readonly batchId: string;
  readonly agents: readonly AgentRecord[];
  /** Agents whose dispatch was auto-isolated due to strict main-checkout protection. */
  readonly autoIsolatedAgentIds?: readonly string[];
  /** Non-fatal dispatch notices, e.g. a requested name already used by a settled sibling. */
  readonly warnings?: readonly string[];
}

/** `lastActivity` of an agent queued with automatic isolation. */
export const AUTO_ISOLATED_QUEUED_ACTIVITY =
  "Queued (auto-isolated: strict main-checkout protection)";

export interface AgentActivityPayload {
  readonly agentId: string;
  readonly name: string;
  readonly parentSessionId: string;
  readonly activity: string;
  readonly timestamp: number;
}

export interface AgentHistoryEntry {
  readonly kind: "user" | "assistant" | "tool" | "error";
  readonly text: string;
  readonly timestamp: number;
}

export interface AgentHistoryView {
  readonly agent: AgentRecord;
  readonly entries: readonly AgentHistoryEntry[];
  readonly formatted: string;
}

export interface AgentServiceOptions {
  readonly configStore?: MiraConfigStore;
  readonly idleSweepIntervalMs?: number;
  readonly getTeamConfig?: (cwd?: string, role?: string) => TeamParityConfig;
  readonly resolveContextWindow?: (model?: ModelRef) => Promise<number | undefined>;
}

class MemoryAgentStore implements AgentStore {
  private readonly map = new Map<string, AgentRecord>();

  async upsert(record: AgentRecord): Promise<void> {
    this.map.set(record.id, { ...record });
  }

  async get(id: string): Promise<AgentRecord | undefined> {
    return this.map.get(id);
  }

  async getByChildSessionId(
    childSessionId: string,
  ): Promise<AgentRecord | undefined> {
    for (const r of this.map.values()) {
      if (r.childSessionId === childSessionId) return r;
    }
    return undefined;
  }

  async list(query?: AgentQuery): Promise<readonly AgentRecord[]> {
    const statuses = query?.status
      ? Array.isArray(query.status)
        ? new Set(query.status)
        : new Set([query.status])
      : undefined;
    return [...this.map.values()]
      .filter((r) => {
        if (query?.parentSessionId && r.parentSessionId !== query.parentSessionId) {
          return false;
        }
        if (statuses && !statuses.has(r.status)) {
          return false;
        }
        return true;
      })
      .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  }

  async delete(id: string): Promise<boolean> {
    return this.map.delete(id);
  }
}

type PersistedAgentRecord = AgentRecord & {
  readonly pendingSpec?: Readonly<Record<string, unknown>>;
};

export interface HeldApprovalRecord {
  readonly agentId: string;
  readonly childSessionId: string;
  readonly parentSessionId?: string;
  readonly requestId: ApprovalRequestId;
  readonly action: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly toolName?: string;
  readonly args?: unknown;
  readonly argsHash: string;
  /** True only when `detail.input` was explicitly supplied and canonically JSON-serializable. */
  readonly argsExact?: boolean;
  /** Canonical realpath of the effective working directory for the original request (including per-call cwd). */
  readonly effectiveCwd?: string;
  /** Risk classification recorded at the original request; missing/unknown fails closed. */
  readonly riskClassification?: ApprovalRiskClassification;
  /** True when restored from `store.kv` (`state: "held"`) after a Core restart. */
  readonly restartRecovered?: boolean;
  readonly decision: Decision;
  readonly resolvedAt: number;
  readonly state: "held" | "dispatching";
}

export interface ApprovalRestartGrant {
  readonly agentId: string;
  readonly childSessionId: string;
  readonly toolName: string;
  readonly argsHash: string;
  /** Canonical realpath of the effective working directory bound to this grant. */
  readonly effectiveCwd: string;
  /** Risk classification captured at the original approval request. */
  readonly originalRiskClassification: ApprovalRiskClassification;
  readonly decision: Decision;
  readonly createdAt: number;
  readonly fromRequestId: ApprovalRequestId;
  /** Durable marker once this one-time grant has been consumed. */
  readonly used?: boolean;
  readonly usedAt?: number;
}

interface PendingSpawnSpec {
  readonly spec: SpawnTaskSpec;
  readonly cwd: string;
  readonly context?: string;
  readonly roleBody: string;
  readonly readOnly: boolean;
  readonly reviewsPeers?: boolean;
  readonly blocking: boolean;
  readonly askUser: boolean;
  readonly canSpawn: boolean;
  readonly spawns?: readonly string[] | "*";
  readonly model?: ModelRef;
  /** Model role key the model came from (e.g. `team_coder`); enables its fallback chain. */
  readonly modelRole?: string;
  readonly modelLabel?: string;
  readonly thinkingLevel?: string;
  readonly allowedTools?: readonly string[];
  readonly autoloadSkills?: readonly string[];
  readonly permissionMode: PermissionMode;
  readonly permissionCeiling?: PermissionMode;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** Isolation was enabled automatically because of strict main-checkout protection. */
  readonly autoIsolated?: boolean;
}

export interface SilenceWatchResult {
  readonly woken: boolean;
  readonly fingerprint?: string;
  readonly missing?: readonly string[];
}

interface PostTurnQueueItem {
  readonly text: string;
  readonly kind: "followup" | "budget" | "compaction";
}

export interface AgentVerdictRecordEntry {
  readonly agentId: string;
  readonly agentName: string;
  readonly parentSessionId: string;
  readonly role: string;
  readonly verdict: AgentVerdict;
}

interface AgentTurnRuntimeState {
  turnSeq: number;
  activeMonitors: number;
  steeringInFlight: boolean;
  textOut: string;
  yieldReceived: boolean;
  yieldError?: string;
  yieldFailureReason?: AgentFailureReason;
  yieldData?: unknown;
  verdict?: AgentVerdict;
  lastTurnEndReason?: "done" | "aborted" | "error" | "interrupted";
  lastTurnEndError?: string;
  lastTurnEndFailureReason?: AgentFailureReason;
  yieldRemindersSent: number;
  schemaRetries: number;
  softBudgetNotified: boolean;
  compactionNotified: boolean;
  /** Subagent called `yield` during the current turn (accepted or not). */
  yieldAttempted: boolean;
  /** Reviewer subagent dispatched or escalated a peer direct-fix (`agent://<author>/fix`) during this turn. */
  dispatchedDirectFix?: boolean;
  /** True when the current turn was started automatically by Core restart recovery. */
  isRestartResume?: boolean;
  /** True once the current turn has received any runtime progress event. */
  sawRuntimeProgress?: boolean;
  lastContextTokens: number;
  lastStreamActivityEmitAt: number;
  checkoutBaseline?: CheckoutDiffBaseline;
  postTurnQueue: PostTurnQueueItem[];
  pendingWaiters: Set<(record: AgentRecord) => void>;
  /** Deduplication keys (`agentId:continuationCount:turnSeq:status`) already delivered to parent inbox. */
  deliveredResultKeys: Set<string>;
}

const MAX_AGENT_NAME_CHARS = 32;

function sanitizeAgentName(raw: string | undefined, role: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/[\r\n\t/\\]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const base = cleaned || `${role}-${crypto.randomUUID().slice(0, 4)}`;
  return Array.from(base).slice(0, MAX_AGENT_NAME_CHARS).join("");
}

/** First `<base>-<n>` (n ≥ 2, truncated to the name limit) not in `taken`. */
function uniqueAgentName(base: string, taken: ReadonlySet<string>): string {
  for (let i = 2; i < 1000; i++) {
    const suffix = `-${i}`;
    const truncated = Array.from(base)
      .slice(0, MAX_AGENT_NAME_CHARS - suffix.length)
      .join("");
    const candidate = `${truncated}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 24)}-${crypto.randomUUID().slice(0, 6)}`;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return sec < 60 ? `${sec.toFixed(1)}s` : `${(sec / 60).toFixed(1)}m`;
}

export class AgentService {
  private readonly kernel: Kernel;
  private readonly sessions: SessionService;
  private readonly roles: RoleRegistry;
  private readonly inbox?: SessionInboxService;
  private readonly configStore?: MiraConfigStore;
  private readonly getTeamConfigOverride?: (
    cwd?: string,
    role?: string,
  ) => TeamParityConfig;
  private readonly resolveContextWindowOverride?: (
    model?: ModelRef,
  ) => Promise<number | undefined>;
  private readonly contextWindowCache = new Map<
    string,
    { at: number; value: number | undefined }
  >();
  private readonly fallbackStore = new MemoryAgentStore();
  private readonly cache = new Map<string, AgentRecord>();
  private readonly verdictPublishSeq = new Map<string, number>();
  private readonly childSessionIndex = new Map<string, string>();
  private readonly parentSessionIndex = new Map<string, Set<string>>();
  private readonly activeByParentIndex = new Map<string, Set<string>>();
  private readonly startingAgentIds = new Set<string>();
  private readonly blockingAgentIds = new Set<string>();
  private readonly isolationLocks = new Set<string>();
  private readonly reclaimingWorktrees = new Set<string>();
  private readonly worktreeReclaimTasks = new Map<string, Promise<void>>();
  private worktreeReclaimChain: Promise<void> = Promise.resolve();
  private readonly pendingSpecs = new Map<string, PendingSpawnSpec>();
  private readonly turnState = new Map<string, AgentTurnRuntimeState>();
  private readonly queueOrder: string[] = [];
  private schedulerState: PersistedSchedulerState = createEmptySchedulerState();
  private readonly heldApprovals = new Map<string, HeldApprovalRecord>();
  private readonly approvalGrants = new Map<string, ApprovalRestartGrant>();
  private readonly usedApprovalGrantKeys = new Set<string>();
  private readonly consumingApprovalGrantAgentIds = new Set<string>();
  private readonly heldApprovalRetryAfter = new Map<string, number>();
  private readonly heldApprovalRetryAttempts = new Map<string, number>();
  private readonly heldApprovalRetryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly pendingHoldRequestIds = new Set<string>();
  private readonly dispatchedApprovalIds = new Set<string>();
  private readonly projectInfoCache = new Map<
    string,
    { readonly projectKey: string; readonly projectName: string }
  >();
  private readonly lastQueueFingerprints = new Map<string, string>();
  private queueEmitTimer?: ReturnType<typeof setTimeout>;
  private readonly pendingQueueEmitIds = new Set<string>();
  private schedulerPersistChain: Promise<void> = Promise.resolve();
  private readonly updateThrottleTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly pendingFullUpsertIds = new Set<string>();
  private readonly unsubs: Unsubscribe[] = [];
  private readonly sweepTimer?: ReturnType<typeof setInterval>;
  private readonly waitingOnLead = new Map<
    string,
    {
      readonly agentId: string;
      readonly agentName: string;
      readonly parentSessionId: string;
      readonly question: string;
      readonly askedAt: number;
      readonly resolve?: (answer: string) => void;
    }
  >();
  private readonly remindedWaiters = new Set<string>();
  private readonly mergedIsolationCheckedAt = new Map<string, number>();
  private readonly mergedIsolationChecks = new Set<string>();
  private readonly deliveringFailureToParent = new Set<string>();
  private readonly deferredAuthorDeliveries = new Map<
    string,
    { readonly record: AgentRecord; readonly extraSection?: string }
  >();
  private readonly silenceNoticeFingerprints = new Map<string, Set<string>>();
  /** Roots whose silence check was deferred because the lead was busy; re-run on lead idle / sweep. */
  private readonly pendingSilenceChecks = new Set<string>();
  /** Roots whose silence check is paused while awaiting user input, decision, or unblock. */
  private readonly pausedOnUserSilenceChecks = new Set<string>();
  /** Roots whose silence watch is suppressed after an explicit full `stop_work` until new work starts. */
  private readonly silenceSuppressedRoots = new Set<string>();
  /** In-flight lead tool calls that mutate the workspace (cleared on `tool.end`). */
  private readonly pendingLeadMutatingTools = new Set<string>();
  private readonly silenceChecksInFlight = new Map<string, Promise<SilenceWatchResult>>();
  private readonly silenceRecheckRequested = new Set<string>();
  private readonly restartRecoveryByParent = new Map<
    string,
    {
      readonly resumed: readonly {
        readonly id: string;
        readonly name: string;
        readonly role: string;
      }[];
      readonly queued: readonly {
        readonly id: string;
        readonly name: string;
        readonly role: string;
      }[];
      readonly failed: readonly {
        readonly id: string;
        readonly name: string;
        readonly role: string;
        readonly error?: string;
      }[];
      readonly aborted: readonly {
        readonly id: string;
        readonly name: string;
        readonly role: string;
      }[];
    }
  >();
  private readonly authoredCommitsByRootSession = new Map<
    string,
    CommitAuthorAttribution[]
  >();
  private readonly pendingGitCommitTools = new Map<
    string,
    PendingGitCommitObservation
  >();
  private readonly heavyWaitByChildSession = new Map<string, HeavyTaskWaitInfo>();
  private readonly heavyWaitFingerprintByAgent = new Map<string, string>();
  private readonly startHandshakeQueue: Array<() => void> = [];
  private activeStartHandshakes = 0;
  private shuttingDown = false;
  private hydrating = false;

  constructor(
    kernel: Kernel,
    sessions: SessionService,
    roles: RoleRegistry,
    inbox?: SessionInboxService,
    options: AgentServiceOptions = {},
  ) {
    this.kernel = kernel;
    this.sessions = sessions;
    this.roles = roles;
    this.inbox = inbox;
    this.configStore =
      options.configStore ??
      kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    this.getTeamConfigOverride = options.getTeamConfig;
    this.resolveContextWindowOverride = options.resolveContextWindow;

    // Listen to child session runtime events for stats, activity, approvals, and turn ends
    this.unsubs.push(
      kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
        const payload = raw as SessionRuntimeEventPayload | undefined;
        if (!payload?.sessionId || !payload.event) return;
        this.handleSessionRuntimeEvent(payload);
      }),
    );

    // A child turn that failed and auto-resumed (rate-limit retry / model
    // fallback) continues the same task; track the continuation so its result is delivered.
    this.unsubs.push(
      sessions.onAutoContinuation((childSessionId, turn) => {
        const rec = this.getByChildSessionId(childSessionId);
        if (!rec || (rec.status !== "running" && rec.status !== "waiting_approval")) return;
        this.trackExternalTurn(childSessionId, turn, { reason: "Resuming after model error" });
      }),
    );

    // Propagate parent permission reductions to active child agents (T7) and
    // reconcile child agent state when a child session aborts/disconnects/disposes.
    this.unsubs.push(
      kernel.events.on(SESSION_UPDATED_TOPIC, (raw) => {
        const summary = raw as SessionSummary | undefined;
        if (!summary?.id) return;
        this.handleParentSessionUpdated(summary);
        this.handleChildSessionUpdated(summary);
        if (
          this.pausedOnUserSilenceChecks.has(summary.id) &&
          !this.isSilenceWatchPausedForUser(summary.id, summary)
        ) {
          this.scheduleSilenceResumeAfterUserStateChange(summary.id);
        }
        if (summary.status === "idle" && this.pendingSilenceChecks.has(summary.id)) {
          void this.checkSilenceWatch(summary.id).catch(() => {});
        }
      }),
    );

    this.unsubs.push(
      kernel.events.on<{ readonly sessionId: string }>(
        SESSION_ASK_RESOLVED_TOPIC,
        (payload) => {
          if (this.shuttingDown || !payload?.sessionId) return;
          this.scheduleSilenceResumeAfterUserStateChange(payload.sessionId);
        },
      ),
    );

    this.unsubs.push(
      kernel.events.on<SessionOutcomeChangedPayload>(
        SESSION_OUTCOME_CHANGED_TOPIC,
        (payload) => {
          if (this.shuttingDown || !payload?.sessionId) return;
          this.scheduleSilenceResumeAfterUserStateChange(payload.sessionId);
        },
      ),
    );

    // Release retained `applied + idle` worktrees when the lead ends the team batch.
    this.unsubs.push(
      kernel.events.on("team.mode.updated", (raw) => {
        const p = raw as { sessionId?: string; mode?: string } | undefined;
        if (p?.mode === "off" && p.sessionId && p.sessionId !== "default") {
          void this.cleanupAppliedIdleWorktrees(p.sessionId).catch(() => {});
        }
      }),
    );

    // Refresh concurrency slots & queue info immediately when team.maxConcurrent changes at runtime.
    this.unsubs.push(
      kernel.events.on<{ readonly key?: string; readonly cwd?: string }>(
        "config.updated",
        (payload) => {
          if (this.shuttingDown) return;
          const key = payload?.key ?? "";
          if (key === "team.maxConcurrent" || key === "team") {
            void this.handleConcurrencyLimitChanged(payload?.cwd);
          }
        },
      ),
    );

    // Track machine-wide heavy-task slot wait state per child session (computed, never persisted).
    this.unsubs.push(
      kernel.events.on<HeavyTaskSnapshotLike>(
        HEAVY_TASKS_CHANGED_TOPIC,
        (snapshot) => {
          if (this.shuttingDown) return;
          this.handleHeavyTasksChanged(snapshot);
        },
      ),
    );
    try {
      const initialHeavy = kernel.services
        .tryGet<HeavyTasksServiceLike>("heavyTasks")
        ?.snapshot();
      if (initialHeavy?.waiting?.length) {
        this.handleHeavyTasksChanged(initialHeavy);
      }
    } catch {
      // Optional service may not be registered yet.
    }

    // Transition waiting_approval -> running once approval is resolved (T7).
    // When AgentService holds the decision for a concurrency slot, premature or
    // duplicate events must NOT flip the status to running or bypass the slot cap.
    this.unsubs.push(
      kernel.events.on("agent.approval.resolved", (raw) => {
        const p = raw as { agentId?: string; requestId?: string } | undefined;
        if (!p?.agentId) return;
        if (p.requestId && this.dispatchedApprovalIds.has(p.requestId)) return;
        if (p.requestId && this.pendingHoldRequestIds.has(p.requestId)) return;
        if (this.heldApprovals.has(p.agentId)) return;
        const rec = this.cache.get(p.agentId);
        if (rec && rec.status === "waiting_approval") {
          void this.persist(
            {
              ...rec,
              status: "running",
              lastActivityAt: Date.now(),
              lastActivity: "Approval resolved",
            },
            true,
          ).then(() => this.emitQueueUpdatesIfChanged());
        }
      }),
    );

    const sweepMs = options.idleSweepIntervalMs ?? 30_000;
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.runMaintenanceSweep();
      }, sweepMs);
      this.sweepTimer.unref?.();
    }

    // Register T8 isolation boundary & strict main-checkout protection hook
    const existingHooks = kernel.contributions.getAll<{ readonly id?: string }>(
      HOOK_EXTENSION_POINT,
    );
    if (!existingHooks.some((h) => h?.id === "core.agent-isolation")) {
      kernel.contributions.add(
        HOOK_EXTENSION_POINT,
        createIsolationBoundaryHook({
          getAgentByChildSession: (sid) => this.getByChildSessionId(sid),
          getSessionCwd: (sid) => this.sessions.getSession(sid)?.cwd,
          getExpectedWriteDir: (agent) => {
            if (isAgentIsolationInfo(agent.isolation)) {
              return agent.isolation.worktreePath;
            }
            const childCwd = agent.childSessionId
              ? this.sessions.getSession(agent.childSessionId)?.cwd
              : undefined;
            if (childCwd && findLinkedGitWorktreeRoot(childCwd)) {
              return childCwd;
            }
            const parentSess = this.sessions.getSession(agent.parentSessionId);
            if (parentSess?.worktree?.path) {
              return parentSess.worktree.path;
            }
            if (parentSess?.cwd && findLinkedGitWorktreeRoot(parentSess.cwd)) {
              return parentSess.cwd;
            }
            const rootId = this.resolveRootSessionId(agent.parentSessionId);
            const rootSess = this.sessions.getSession(rootId);
            if (rootSess?.worktree?.path) {
              return rootSess.worktree.path;
            }
            if (rootSess?.cwd && findLinkedGitWorktreeRoot(rootSess.cwd)) {
              return rootSess.cwd;
            }
            return undefined;
          },
          configStore: this.configStore,
        }),
        "core",
      );
    }
  }

  dispose(): void {
    this.shuttingDown = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
    }
    for (const t of this.updateThrottleTimers.values()) {
      clearTimeout(t);
    }
    this.updateThrottleTimers.clear();
    if (this.queueEmitTimer) {
      clearTimeout(this.queueEmitTimer);
      this.queueEmitTimer = undefined;
    }
    for (const timer of this.heldApprovalRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.heldApprovalRetryTimers.clear();
    this.heldApprovalRetryAfter.clear();
    this.heldApprovalRetryAttempts.clear();
    this.pendingQueueEmitIds.clear();
    this.waitingOnLead.clear();
    this.pendingSilenceChecks.clear();
    this.pausedOnUserSilenceChecks.clear();
    this.silenceSuppressedRoots.clear();
    this.pendingLeadMutatingTools.clear();
    this.silenceRecheckRequested.clear();
    this.pendingGitCommitTools.clear();
    this.heavyWaitByChildSession.clear();
    this.heavyWaitFingerprintByAgent.clear();
    for (const resolve of this.startHandshakeQueue.splice(0)) {
      resolve();
    }
    for (const u of this.unsubs) {
      u();
    }
    this.unsubs.length = 0;
  }

  private getAgentStore(): AgentStore {
    const store = this.kernel.services.tryGet<Store>("store");
    return store?.agents ?? this.fallbackStore;
  }

  private readTeamConfig(cwd?: string, role?: string): TeamParityConfig {
    if (this.getTeamConfigOverride) {
      return this.getTeamConfigOverride(cwd, role);
    }
    return readTeamParityConfig(this.configStore, cwd, role);
  }

  /** Effective team parity config for a workspace/role (honors injected overrides in tests). */
  resolveTeamConfig(cwd?: string, role?: string): TeamParityConfig {
    return this.readTeamConfig(cwd, role);
  }

  isDirectFixEnabled(cwd?: string): boolean {
    return this.readTeamConfig(cwd).directFixEnabled !== false;
  }

  async canAgentReviewPeers(agent: AgentRecord, cwd?: string): Promise<boolean> {
    const roles = await this.roles.discoverRoles(
      cwd ?? this.sessions.getSession(agent.parentSessionId)?.cwd,
    );
    return roles.some((r) => r.name === agent.role && r.reviewsPeers === true);
  }

  private matchesPeerRef(
    ref: string,
    target: Pick<AgentRecord, "id" | "name">,
  ): boolean {
    const needle = ref.trim().toLowerCase();
    if (!needle) return false;
    return (
      target.id.trim().toLowerCase() === needle ||
      target.name.trim().toLowerCase() === needle
    );
  }

  hasReviewRelationship(reviewer: AgentRecord, target: AgentRecord): boolean {
    const latestReviewer = this.cache.get(reviewer.id) ?? reviewer;
    if (latestReviewer.reviews?.some((ref) => this.matchesPeerRef(ref, target))) {
      return true;
    }
    if (
      latestReviewer.reviewedTargets?.some((ref) =>
        this.matchesPeerRef(ref, target),
      )
    ) {
      return true;
    }
    return false;
  }

  async recordReviewedTarget(
    reviewerId: string,
    targetId: string,
  ): Promise<void> {
    if (!reviewerId || !targetId || reviewerId === targetId) return;
    const reviewer = this.cache.get(reviewerId);
    if (!reviewer) return;
    const existing = reviewer.reviewedTargets ?? [];
    if (existing.includes(targetId)) return;
    await this.persist(
      {
        ...reviewer,
        reviewedTargets: [...existing, targetId],
      },
      false,
    );
  }

  isAuthorWorkingCopyReclaimed(author: AgentRecord): boolean {
    const cur = this.cache.get(author.id) ?? author;
    if (TERMINAL_AGENT_STATUSES.has(cur.status)) {
      return true;
    }
    if (this.reclaimingWorktrees.has(cur.id)) {
      return true;
    }
    if (this.isolationLocks.has(cur.id)) {
      return false;
    }
    if (!cur.childSessionId && cur.status !== "queued") {
      return true;
    }
    if (cur.childSessionId) {
      const childSummary = this.sessions.getSession(cur.childSessionId);
      if (childSummary?.status === "disposed") {
        return true;
      }
    }
    if (
      isAgentIsolationInfo(cur.isolation) &&
      (cur.isolation.status === "discarded" ||
        !fs.existsSync(cur.isolation.worktreePath))
    ) {
      return true;
    }
    return false;
  }

  async recordDirectFixDispatched(
    authorId: string,
    reviewer: AgentRecord,
    items: readonly AgentDirectFixItem[],
    verify?: string,
  ): Promise<{ readonly round: number; readonly author: AgentRecord }> {
    const cur = this.cache.get(authorId);
    if (!cur) {
      throw new Error(`Agent "${authorId}" not found.`);
    }
    const now = Date.now();
    const prevMap = cur.directFix ?? {};
    const prev = prevMap[reviewer.id];
    const round = (prev?.rounds ?? 0) + 1;
    const summary: AgentDirectFixRoundSummary = {
      round,
      at: now,
      items: [...items],
      ...(verify ? { verify } : {}),
    };
    const nextState: AgentDirectFixState = {
      rounds: round,
      lastAt: now,
      pendingRecheck: true,
      reviewerName: reviewer.name,
      history: [...(prev?.history ?? []), summary],
    };
    const updated: AgentRecord = {
      ...cur,
      directFix: {
        ...prevMap,
        [reviewer.id]: nextState,
      },
    };
    this.ensureTurnState(reviewer.id).dispatchedDirectFix = true;
    await this.persist(updated, true);
    return { round, author: this.cache.get(authorId) ?? updated };
  }

  async markDirectFixEscalated(
    authorId: string,
    reviewer: AgentRecord,
  ): Promise<void> {
    this.ensureTurnState(reviewer.id).dispatchedDirectFix = true;
    const cur = this.cache.get(authorId);
    if (cur?.directFix?.[reviewer.id]) {
      const prev = cur.directFix[reviewer.id]!;
      await this.persist(
        {
          ...cur,
          directFix: {
            ...cur.directFix,
            [reviewer.id]: {
              ...prev,
              pendingRecheck: false,
            },
          },
        },
        true,
      );
    }
    const deferred = this.deferredAuthorDeliveries.get(authorId);
    if (deferred) {
      const latestAuthor = this.cache.get(authorId) ?? deferred.record;
      if (
        !ACTIVE_AGENT_STATUSES.has(latestAuthor.status) &&
        !this.hasOtherActiveReviewerForTarget(latestAuthor, reviewer.id)
      ) {
        this.deferredAuthorDeliveries.delete(authorId);
        await this.deliverResultToParent(latestAuthor, deferred.extraSection);
      }
    }
  }

  private hasOtherActiveReviewerForTarget(
    target: AgentRecord,
    excludeReviewerId: string,
  ): boolean {
    const siblings = this.listAgents({ sessionId: target.parentSessionId });
    return siblings.some(
      (sib) =>
        sib.id !== target.id &&
        sib.id !== excludeReviewerId &&
        ACTIVE_AGENT_STATUSES.has(sib.status) &&
        this.hasReviewRelationship(sib, target),
    );
  }

  private collectDeferredAuthorsForReviewer(
    reviewer: AgentRecord,
  ): Array<{ readonly latestTarget: AgentRecord; readonly extraSection?: string }> {
    if (this.deferredAuthorDeliveries.size === 0) return [];
    const siblings = this.listAgents({ sessionId: reviewer.parentSessionId });
    const out: Array<{
      readonly latestTarget: AgentRecord;
      readonly extraSection?: string;
    }> = [];
    for (const sib of siblings) {
      if (sib.id === reviewer.id) continue;
      const deferred = this.deferredAuthorDeliveries.get(sib.id);
      if (!deferred) continue;
      if (!this.hasReviewRelationship(reviewer, sib)) continue;
      const latestTarget = this.cache.get(sib.id) ?? deferred.record;
      if (ACTIVE_AGENT_STATUSES.has(latestTarget.status)) continue;
      if (this.hasOtherActiveReviewerForTarget(latestTarget, reviewer.id)) {
        continue;
      }
      this.deferredAuthorDeliveries.delete(sib.id);
      out.push({
        latestTarget,
        ...(deferred.extraSection ? { extraSection: deferred.extraSection } : {}),
      });
    }
    return out;
  }

  private async flushDeferredAuthorsForReviewer(
    reviewer: AgentRecord,
  ): Promise<void> {
    const pending = this.collectDeferredAuthorsForReviewer(reviewer);
    for (const item of pending) {
      await this.deliverResultToParent(item.latestTarget, item.extraSection);
    }
  }

  private getReviewTargets(rec: AgentRecord): AgentQueueWaitingTarget[] {
    if (!rec.reviews || rec.reviews.length === 0) return [];
    const siblingIds = this.parentSessionIndex.get(rec.parentSessionId);
    if (!siblingIds || siblingIds.size === 0) return [];
    const targets: AgentQueueWaitingTarget[] = [];
    for (const sibId of siblingIds) {
      if (sibId === rec.id) continue;
      const sib = this.cache.get(sibId);
      if (!sib) continue;
      if (!rec.reviews.some((ref) => this.matchesPeerRef(ref, sib))) continue;
      if (sib.status === "running" || this.startingAgentIds.has(sib.id)) {
        targets.push({ agentId: sib.id, name: sib.name });
        continue;
      }
      if (sib.status === "waiting_approval") {
        // An approval-waiting sibling has not finished yet either.
        targets.push({ agentId: sib.id, name: sib.name });
        continue;
      }
      if (sib.status === "queued") {
        const mutual =
          sib.reviews?.some((ref) => this.matchesPeerRef(ref, rec)) === true;
        if (!mutual) {
          targets.push({ agentId: sib.id, name: sib.name });
        }
      }
    }
    return targets;
  }

  /**
   * Lead-facing copy of an agent's yield payload, trimmed to the role's `replyMaxChars`.
   * The full payload stays in the record and is read via `agent://<id>`.
   */
  leadYieldView(record: AgentRecord): unknown {
    const cwd = this.sessions.getSession(record.parentSessionId)?.cwd;
    return yieldDeliveryView(
      record.yieldData,
      this.readTeamConfig(cwd, record.role).replyMaxChars,
      record.id,
    );
  }

  private ensureTurnState(agentId: string): AgentTurnRuntimeState {
    let st = this.turnState.get(agentId);
    if (!st) {
      st = {
        turnSeq: 0,
        activeMonitors: 0,
        steeringInFlight: false,
        textOut: "",
        yieldReceived: false,
        yieldRemindersSent: 0,
        schemaRetries: 0,
        softBudgetNotified: false,
        compactionNotified: false,
        yieldAttempted: false,
        dispatchedDirectFix: false,
        lastContextTokens: 0,
        lastStreamActivityEmitAt: 0,
        postTurnQueue: [],
        pendingWaiters: new Set(),
        deliveredResultKeys: new Set(),
      };
      this.turnState.set(agentId, st);
    }
    return st;
  }

  isBlockingAgent(agentId: string): boolean {
    return this.blockingAgentIds.has(agentId);
  }

  /**
   * Resolves a model's context window size using ModelService (cached for 30s),
   * falling back to 128k only if no model metadata declares `contextWindow`.
   */
  private async resolveModelContextWindow(model?: ModelRef): Promise<number> {
    const key = `${model?.provider ?? ""}/${model?.id ?? ""}`;
    const now = Date.now();
    if (this.resolveContextWindowOverride) {
      const overridden = await this.resolveContextWindowOverride(model);
      if (overridden && overridden > 0) {
        this.contextWindowCache.set(key, { at: now, value: overridden });
        return overridden;
      }
    }
    const cached = this.contextWindowCache.get(key);
    if (cached && now - cached.at < 30_000) {
      return cached.value ?? 128_000;
    }
    const modelsSvc = this.kernel.services.tryGet<ModelService>("models");
    if (modelsSvc) {
      try {
        const list = await modelsSvc.listModels();
        if (model) {
          const matched = list.find(
            (m) =>
              m.id === model.id &&
              (!model.provider || m.provider === model.provider),
          );
          if (matched?.contextWindow && matched.contextWindow > 0) {
            this.contextWindowCache.set(key, { at: now, value: matched.contextWindow });
            return matched.contextWindow;
          }
        }
        const tiers = await modelsSvc.getTiers();
        const defaultTier = tiers.find((t) => t.tier === "default");
        if (defaultTier?.model?.contextWindow && defaultTier.model.contextWindow > 0) {
          this.contextWindowCache.set(key, {
            at: now,
            value: defaultTier.model.contextWindow,
          });
          return defaultTier.model.contextWindow;
        }
      } catch {
        // Ignore model lookup errors
      }
    }
    this.contextWindowCache.set(key, { at: now, value: undefined });
    return 128_000;
  }

  private async loadAutoloadSkillContents(
    cwd: string,
    skillNames?: readonly string[],
  ): Promise<Array<{ readonly name: string; readonly content: string }>> {
    if (!skillNames || skillNames.length === 0) return [];
    const capSvc = this.kernel.services.tryGet<{
      resolveForSession?(cwd: string): Promise<{
        readonly skills: readonly RuntimeSkillSpec[];
      }>;
    }>("capabilities");
    if (!capSvc?.resolveForSession) return [];
    let resolvedSkills: readonly RuntimeSkillSpec[] = [];
    try {
      const caps = await capSvc.resolveForSession(cwd);
      resolvedSkills = caps.skills ?? [];
    } catch {
      return [];
    }
    if (resolvedSkills.length === 0) return [];
    const out: Array<{ readonly name: string; readonly content: string }> = [];
    const seenPaths = new Set<string>();
    for (const requested of skillNames) {
      const needle = requested.trim().toLowerCase();
      if (!needle) continue;
      const match = resolvedSkills.find(
        (s) =>
          s.name.toLowerCase() === needle ||
          path.basename(s.baseDir).toLowerCase() === needle,
      );
      if (!match?.filePath || seenPaths.has(match.filePath)) continue;
      seenPaths.add(match.filePath);
      try {
        const raw = fs.readFileSync(match.filePath, "utf8").trim();
        if (raw.length > 0) {
          out.push({ name: match.name, content: raw });
        }
      } catch {
        // Skip unreadable skill files
      }
    }
    return out;
  }

  private indexAgentRecord(record: AgentRecord): void {
    this.cache.set(record.id, record);
    if (record.childSessionId) {
      this.childSessionIndex.set(record.childSessionId, record.id);
    }
    let siblings = this.parentSessionIndex.get(record.parentSessionId);
    if (!siblings) {
      siblings = new Set<string>();
      this.parentSessionIndex.set(record.parentSessionId, siblings);
    }
    siblings.add(record.id);

    const isActive =
      record.status === "queued" ||
      record.status === "running" ||
      record.status === "waiting_approval";
    let activeSet = this.activeByParentIndex.get(record.parentSessionId);
    if (isActive) {
      if (!activeSet) {
        activeSet = new Set<string>();
        this.activeByParentIndex.set(record.parentSessionId, activeSet);
      }
      activeSet.add(record.id);
    } else if (activeSet) {
      activeSet.delete(record.id);
      if (activeSet.size === 0) {
        this.activeByParentIndex.delete(record.parentSessionId);
      }
    }
  }

  private async persist(
    incoming: AgentRecord,
    immediateEmit = true,
    progressOnly = false,
  ): Promise<void> {
    // Any new activity after the stall mark resumes the agent;
    // emit immediately so the UI turns back from warning to running at once.
    const resumed =
      incoming.stalled === true &&
      incoming.stalledAt !== undefined &&
      incoming.lastActivityAt > incoming.stalledAt;
    const baseRecord = resumed ? this.withStallCleared(incoming) : incoming;
    // Never persist computed `queue` or `heavyWait` metadata.
    const {
      queue: _droppedQueue,
      heavyWait: _droppedHeavyWait,
      ...persistable
    } = baseRecord;
    const record: AgentRecord = {
      ...persistable,
      inPlaceRecoverable: this.isAgentInPlaceRecoverable(persistable),
    };
    this.indexAgentRecord(record);
    const emitWithComputed = (rec: AgentRecord): void => {
      const scheduled =
        (rec.status === "queued" && this.queueOrder.includes(rec.id)) ||
        (rec.status === "waiting_approval" && this.heldApprovals.has(rec.id));
      const withQueue = scheduled ? this.attachQueueInfoToRecord(rec) : rec;
      const enriched = this.attachHeavyWaitToRecord(withQueue);
      this.kernel.events.emit(AGENT_UPDATED_TOPIC, enriched);
    };
    if (immediateEmit || resumed) {
      const existingTimer = this.updateThrottleTimers.get(record.id);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.updateThrottleTimers.delete(record.id);
      }
      this.pendingFullUpsertIds.delete(record.id);
      await this.getAgentStore().upsert(record);
      emitWithComputed(record);
    } else {
      if (!progressOnly) {
        this.pendingFullUpsertIds.add(record.id);
      }
      if (!this.updateThrottleTimers.has(record.id)) {
        const timer = setTimeout(() => {
          this.updateThrottleTimers.delete(record.id);
          const needsFull = this.pendingFullUpsertIds.delete(record.id);
          const latest = this.cache.get(record.id);
          if (latest) {
            const store = this.getAgentStore();
            if (!needsFull && typeof store.updateProgress === "function") {
              void store
                .updateProgress({
                  id: latest.id,
                  requestCount: latest.requestCount,
                  tokens: latest.tokens,
                  cost: latest.cost,
                  linesAdded: latest.linesAdded,
                  linesRemoved: latest.linesRemoved,
                  lastActivityAt: latest.lastActivityAt,
                  ...(latest.lastActivity !== undefined
                    ? { lastActivity: latest.lastActivity }
                    : {}),
                })
                .then((updated) => {
                  if (!updated) {
                    return store.upsert(latest);
                  }
                })
                .catch(() => {});
            } else {
              void store.upsert(latest).catch(() => {});
            }
            emitWithComputed(latest);
          }
        }, 300);
        this.updateThrottleTimers.set(record.id, timer);
      }
    }
  }

  private notifyWaiters(record: AgentRecord): void {
    const st = this.turnState.get(record.id);
    if (!st || st.pendingWaiters.size === 0) return;
    for (const resolve of st.pendingWaiters) {
      resolve(record);
    }
    st.pendingWaiters.clear();
  }

  findAgent(idOrNameOrChild: string, parentSessionId?: string): AgentRecord | undefined {
    const key = idOrNameOrChild.trim();
    if (!key) return undefined;
    const withComputed = (rec: AgentRecord): AgentRecord => {
      const withQueue = this.attachQueueInfoToRecord(rec);
      const enriched = this.attachHeavyWaitToRecord(withQueue);
      return {
        ...enriched,
        inPlaceRecoverable: this.isAgentInPlaceRecoverable(rec),
      };
    };
    const direct = this.cache.get(key);
    if (direct) return withComputed(direct);
    // Match by childSessionId via O(1) index
    const byChildId = this.childSessionIndex.get(key);
    if (byChildId) {
      const childRec = this.cache.get(byChildId);
      if (childRec) return withComputed(childRec);
    }
    // Match by name (preferring same parentSessionId via O(k) parent index)
    if (parentSessionId) {
      const siblingIds = this.parentSessionIndex.get(parentSessionId);
      if (siblingIds) {
        for (const id of siblingIds) {
          const r = this.cache.get(id);
          if (r && r.name === key) {
            return withComputed(r);
          }
        }
      }
    }
    for (const r of this.cache.values()) {
      if (r.name === key) return withComputed(r);
    }
    return undefined;
  }

  getByChildSessionId(childSessionId: string): AgentRecord | undefined {
    const id = this.childSessionIndex.get(childSessionId);
    if (id) {
      return this.cache.get(id);
    }
    return undefined;
  }

  countActiveSubagents(parentSessionId: string): number {
    return this.activeByParentIndex.get(parentSessionId)?.size ?? 0;
  }

  private resolveRootSessionSummary(
    parentSessionId: string,
  ): SessionSummary | undefined {
    if (!parentSessionId || parentSessionId === "default") return undefined;
    if (typeof this.sessions.getSession !== "function") return undefined;
    const visited = new Set<string>();
    let cur: string | undefined = parentSessionId;
    let lastFound: SessionSummary | undefined;
    while (cur && !visited.has(cur) && visited.size < 12) {
      visited.add(cur);
      const summary = this.sessions.getSession(cur);
      if (!summary || summary.status === "disposed") {
        return undefined;
      }
      lastFound = summary;
      cur =
        summary.parentSessionId ??
        this.getByChildSessionId(cur)?.parentSessionId;
    }
    return lastFound;
  }

  private isParentSessionHidden(
    parentSessionId: string,
    memo?: Map<string, boolean>,
  ): boolean {
    if (!parentSessionId || parentSessionId === "default") return false;
    const cached = memo?.get(parentSessionId);
    if (cached !== undefined) return cached;
    const fastLookup = (
      this.sessions as {
        readonly getSessionVisibilityFast?: (
          id: string,
        ) => { readonly hidden: boolean; readonly parentSessionId?: string } | undefined;
      }
    ).getSessionVisibilityFast;
    if (
      typeof fastLookup !== "function" &&
      typeof this.sessions.getSession !== "function"
    ) {
      return false;
    }
    const visited = new Set<string>();
    let cur: string | undefined = parentSessionId;
    let hidden = false;
    while (cur && !visited.has(cur) && visited.size < 12) {
      const curCached = memo?.get(cur);
      if (curCached !== undefined) {
        hidden = curCached;
        break;
      }
      visited.add(cur);
      if (typeof fastLookup === "function") {
        const fast = fastLookup.call(this.sessions, cur);
        if (!fast) {
          cur = this.getByChildSessionId(cur)?.parentSessionId;
          continue;
        }
        if (fast.hidden) {
          hidden = true;
          break;
        }
        cur =
          fast.parentSessionId ??
          this.getByChildSessionId(cur)?.parentSessionId;
      } else {
        const summary = this.sessions.getSession(cur);
        if (!summary) {
          cur = this.getByChildSessionId(cur)?.parentSessionId;
          continue;
        }
        if (summary.status === "disposed" || summary.archived === true) {
          hidden = true;
          break;
        }
        cur =
          summary.parentSessionId ??
          this.getByChildSessionId(cur)?.parentSessionId;
      }
    }
    memo?.set(parentSessionId, hidden);
    return hidden;
  }

  private hasUnmergedChanges(rec: AgentRecord): boolean {
    return isAgentIsolationInfo(rec.isolation) && rec.isolation.status === "patch_ready";
  }

  private hasPendingIsolationReview(rec: AgentRecord): boolean {
    return (
      isAgentIsolationInfo(rec.isolation) &&
      (rec.isolation.status === "patch_ready" ||
        rec.isolation.status === "conflict")
    );
  }

  listAgents(options?: {
    readonly sessionId?: string;
    readonly status?: AgentStatus | readonly AgentStatus[];
    readonly includeArchived?: boolean;
  }): readonly AgentRecord[] {
    const statuses = options?.status
      ? Array.isArray(options.status)
        ? new Set(options.status)
        : new Set([options.status])
      : undefined;
    const sid =
      options?.sessionId && options.sessionId !== "all"
        ? options.sessionId
        : undefined;
    const includeArchived = options?.includeArchived === true;
    const out: AgentRecord[] = [];
    if (sid) {
      const ids = this.parentSessionIndex.get(sid);
      if (!ids || ids.size === 0) return out;
      for (const id of ids) {
        const r = this.cache.get(id);
        if (!r) continue;
        if (statuses && !statuses.has(r.status)) continue;
        out.push(r);
      }
    } else {
      const hiddenMemo = includeArchived ? undefined : new Map<string, boolean>();
      for (const r of this.cache.values()) {
        if (statuses && !statuses.has(r.status)) continue;
        if (
          !includeArchived &&
          this.isParentSessionHidden(r.parentSessionId, hiddenMemo)
        ) {
          continue;
        }
        out.push(r);
      }
    }
    const hasQueuedCandidate = out.some(
      (r) => r.status === "queued" || (r.status === "waiting_approval" && this.heldApprovals.has(r.id)),
    );
    const queueMap = hasQueuedCandidate
      ? computeQueueInfoMap(this.buildSchedulerSnapshot())
      : undefined;
    return out
      .map((r) => {
        const queue = queueMap?.get(r.id);
        const heavyWait = this.getHeavyWaitForRecord(r);
        return {
          ...r,
          ...(queue ? { queue } : {}),
          ...(heavyWait ? { heavyWait } : {}),
          inPlaceRecoverable: this.isAgentInPlaceRecoverable(r),
        };
      })
      .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  }

  /**
   * Zero-FS lightweight candidate list for `AttentionService` (skips sorting all
   * historical terminal agents and skips `isAgentInPlaceRecoverable` `fs.existsSync`).
   * Includes active teammates (for sibling lead-phase resolution and stall/hardCap alerts),
   * unmerged/conflicted worktree patches, and non-dismissed/non-taken-over failures.
   */
  listAttentionCandidates(): readonly AgentRecord[] {
    const hiddenMemo = new Map<string, boolean>();
    const out: AgentRecord[] = [];
    for (const r of this.cache.values()) {
      const isoStatus =
        r.isolation &&
        typeof r.isolation === "object" &&
        typeof (r.isolation as { status?: unknown }).status === "string"
          ? (r.isolation as { status: string }).status
          : undefined;
      const hasUnmergedOrConflict =
        isoStatus === "conflict" || isoStatus === "patch_ready";
      const isActive = ACTIVE_AGENT_STATUSES.has(r.status);
      const isDismissed = r.dismissedAt !== undefined && r.dismissedAt > 0;
      const isTakenOver =
        typeof r.takenOverBy === "string" && r.takenOverBy.trim().length > 0;
      const isPendingFailed =
        r.status === "failed" && !isDismissed && !isTakenOver;

      if (!hasUnmergedOrConflict && !isActive && !isPendingFailed && r.stalled !== true) {
        continue;
      }
      if (this.isParentSessionHidden(r.parentSessionId, hiddenMemo)) continue;
      out.push(r);
    }
    return out;
  }

  getActiveSubagentCount(): number {
    const hiddenMemo = new Map<string, boolean>();
    let count = 0;
    for (const [parentId, ids] of this.activeByParentIndex) {
      if (ids.size === 0) continue;
      if (this.isParentSessionHidden(parentId, hiddenMemo)) {
        continue;
      }
      count += ids.size;
    }
    return count;
  }

  getRunningCount(): number {
    let count = 0;
    for (const ids of this.activeByParentIndex.values()) {
      for (const id of ids) {
        const r = this.cache.get(id);
        // `waiting_approval` frees its concurrency slot until resolved & resumed.
        if (r && r.status === "running") {
          count++;
        }
      }
    }
    return count;
  }

  private getSessionMeta(sessionId: string):
    | {
        readonly id: string;
        readonly cwd: string;
        readonly projectCwd?: string;
        readonly title?: string;
        readonly parentSessionId?: string;
      }
    | undefined {
    const fast = (
      this.sessions as unknown as {
        getSessionQueueMeta?: (id: string) =>
          | {
              readonly id: string;
              readonly cwd: string;
              readonly projectCwd: string;
              readonly title?: string;
              readonly parentSessionId?: string;
            }
          | undefined;
      }
    ).getSessionQueueMeta;
    if (typeof fast === "function") {
      return fast.call(this.sessions, sessionId);
    }
    return this.sessions.getSession(sessionId);
  }

  private resolveRootMeta(parentSessionId: string): {
    readonly id: string;
    readonly title?: string;
  } {
    let cur = parentSessionId;
    const visited = new Set<string>();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const meta = this.getSessionMeta(cur);
      const nextParent =
        meta?.parentSessionId ?? this.getByChildSessionId(cur)?.parentSessionId;
      if (!nextParent || visited.has(nextParent)) {
        return {
          id: meta?.id ?? cur,
          ...(meta?.title !== undefined ? { title: meta.title } : {}),
        };
      }
      cur = nextParent;
    }
    return { id: parentSessionId };
  }

  private resolveProjectInfo(
    rec: AgentRecord,
    cwdHint?: string,
  ): { readonly projectKey: string; readonly projectName: string } {
    const parentSess = this.getSessionMeta(rec.parentSessionId);
    const rawCwd =
      this.pendingSpecs.get(rec.id)?.cwd ??
      parentSess?.projectCwd ??
      parentSess?.cwd ??
      cwdHint ??
      "";
    if (!rawCwd) {
      return { projectKey: rec.parentSessionId, projectName: rec.parentSessionId };
    }
    const cached = this.projectInfoCache.get(rawCwd);
    if (cached) return cached;
    const rawKey =
      parentSess?.projectCwd && rawCwd === parentSess.projectCwd
        ? path.resolve(parentSess.projectCwd)
        : path.resolve(resolveSessionProjectRoot(rawCwd));
    // Canonicalize symlinks (e.g. macOS /var vs /private/var) so a linked git
    // worktree's realpathed main repo matches a session opened via a symlink.
    let key = rawKey;
    try {
      key = fs.realpathSync(rawKey);
    } catch {
      key = rawKey;
    }
    const info = {
      projectKey: key,
      projectName: path.basename(key) || key,
    };
    this.projectInfoCache.set(rawCwd, info);
    return info;
  }

  private resolveProjectKeyFromCwd(rawCwd: string): string {
    const cached = this.projectInfoCache.get(rawCwd);
    if (cached) return cached.projectKey;
    const rawKey = path.resolve(resolveSessionProjectRoot(rawCwd));
    let key = rawKey;
    try {
      key = fs.realpathSync(rawKey);
    } catch {
      key = rawKey;
    }
    return key;
  }

  /** True while `hydrateFromStore()` is still loading persisted teammates and queue state. */
  isHydrating(): boolean {
    return this.hydrating;
  }

  /**
   * Side-effect-light snapshot of global teammate queue pressure for a caller
   * project (`cwd`). Counts teammates genuinely waiting for a slot across all
   * projects (including held approval resumers), excluding those waiting only
   * on a review target or blocked by another project's own lower cap.
   */
  getQueueSnapshot(cwd?: string): AgentQueueSnapshot {
    const projectKey = cwd ? this.resolveProjectKeyFromCwd(cwd) : undefined;
    const snapshot = this.buildSchedulerSnapshot(cwd, { readOnly: true });
    return computeAgentQueueSnapshot(snapshot, projectKey);
  }

  private buildSchedulerSnapshot(
    cwdHint?: string,
    options?: { readonly readOnly?: boolean },
  ): SchedulerSnapshot & { readonly projectCaps: ReadonlyMap<string, number | null> } {
    const globalCap = resolveTeamMaxConcurrent(this.readTeamConfig().maxConcurrent);
    const projectCaps = new Map<string, number | null>();
    const projectCapMemo = new Map<string, number | null>();
    const getProjectCap = (projectKey: string, fallbackCwd?: string): number | null => {
      if (projectCapMemo.has(projectKey)) {
        const cached = projectCapMemo.get(projectKey) ?? null;
        projectCaps.set(projectKey, cached);
        return cached;
      }
      const cfgCwd = fallbackCwd || projectKey || cwdHint;
      const cap = resolveTeamMaxConcurrent(
        this.readTeamConfig(cfgCwd || undefined).maxConcurrent,
      );
      projectCapMemo.set(projectKey, cap);
      projectCaps.set(projectKey, cap);
      return cap;
    };

    const projectInUse = new Map<string, number>();
    const holders: SchedulerHolder[] = [];
    const holderSeen = new Set<string>();
    const addHolder = (r: AgentRecord): void => {
      if (holderSeen.has(r.id)) return;
      holderSeen.add(r.id);
      const { projectKey, projectName } = this.resolveProjectInfo(r, cwdHint);
      const rootMeta = this.resolveRootMeta(r.parentSessionId);
      const rootSessionId = rootMeta.id;
      const sessionTitle =
        rootMeta.title ??
        (rootSessionId === r.parentSessionId
          ? undefined
          : this.getSessionMeta(r.parentSessionId)?.title);
      projectInUse.set(projectKey, (projectInUse.get(projectKey) ?? 0) + 1);
      holders.push({
        agentId: r.id,
        name: r.name,
        role: r.role,
        parentSessionId: r.parentSessionId,
        rootSessionId,
        projectKey,
        projectName,
        ...(sessionTitle ? { sessionTitle } : {}),
      });
    };

    for (const ids of this.activeByParentIndex.values()) {
      for (const id of ids) {
        const r = this.cache.get(id);
        if (!r) continue;
        // `waiting_approval` does NOT hold a slot; only `running` or in-flight
        // `startingAgentIds` (including held approvals currently dispatching).
        if (r.status === "running" || this.startingAgentIds.has(id)) {
          addHolder(r);
        }
      }
    }
    holders.sort((a, b) => {
      const ra = this.cache.get(a.agentId);
      const rb = this.cache.get(b.agentId);
      return (ra?.startedAt ?? 0) - (rb?.startedAt ?? 0) || a.agentId.localeCompare(b.agentId);
    });

    const candidates: SchedulerCandidate[] = [];
    const seenCand = new Set<string>();

    // 1. Held approval resumers (`waiting_approval` with resolved decision waiting for a slot).
    const now = Date.now();
    for (const [agentId, held] of this.heldApprovals) {
      if (held.state === "dispatching" || this.startingAgentIds.has(agentId)) {
        continue;
      }
      if ((this.heldApprovalRetryAfter.get(agentId) ?? 0) > now) {
        continue;
      }
      const r = this.cache.get(agentId);
      if (r?.status !== "waiting_approval") continue;
      seenCand.add(agentId);
      const { projectKey } = this.resolveProjectInfo(r, cwdHint);
      const parentCwd = this.getSessionMeta(r.parentSessionId)?.cwd ?? cwdHint;
      const projectCap = getProjectCap(projectKey, parentCwd);
      candidates.push({
        agentId: r.id,
        name: r.name,
        role: r.role,
        parentSessionId: r.parentSessionId,
        rootSessionId: this.resolveRootMeta(r.parentSessionId).id,
        projectKey,
        projectCap,
        queueIndex: -1,
        queuedAt: held.resolvedAt,
        reviewsPeers: false,
        isResumer: true,
        resolvedAt: held.resolvedAt,
        waitingFor: [],
      });
    }

    // 2. Normal queued candidates in queueOrder.
    for (let i = 0; i < this.queueOrder.length; i++) {
      const id = this.queueOrder[i]!;
      if (seenCand.has(id) || this.startingAgentIds.has(id)) continue;
      const r = this.cache.get(id);
      if (!r || r.status !== "queued") continue;
      seenCand.add(id);
      const spec =
        this.pendingSpecs.get(r.id) ??
        ((r as PersistedAgentRecord).pendingSpec as unknown as PendingSpawnSpec | undefined);
      const { projectKey } = this.resolveProjectInfo(r, cwdHint);
      const cfgCwd =
        spec?.cwd ?? this.getSessionMeta(r.parentSessionId)?.cwd ?? cwdHint;
      const projectCap = getProjectCap(projectKey, cfgCwd);
      const waitingFor = this.getReviewTargets(r);
      candidates.push({
        agentId: r.id,
        name: r.name,
        role: r.role,
        parentSessionId: r.parentSessionId,
        rootSessionId: this.resolveRootMeta(r.parentSessionId).id,
        projectKey,
        projectCap,
        queueIndex: i,
        queuedAt: this.schedulerState.queuedAtByAgentId[r.id] ?? r.startedAt,
        reviewsPeers: spec?.reviewsPeers === true,
        isResumer: false,
        waitingFor,
      });
    }

    if (!options?.readOnly) {
      reconcileFullSinceTimestamps(this.schedulerState, {
        now: Date.now(),
        globalCap,
        totalInUse: holders.length,
        projectInUse,
        projectCaps,
      });
    }

    return {
      globalCap,
      totalInUse: holders.length,
      projectInUse,
      holders,
      candidates,
      fairState: this.schedulerState,
      projectCaps,
    };
  }

  private getHeavyWaitForRecord(rec: AgentRecord): HeavyTaskWaitInfo | undefined {
    if (!rec.childSessionId) return undefined;
    return this.heavyWaitByChildSession.get(rec.childSessionId);
  }

  private attachHeavyWaitToRecord(rec: AgentRecord): AgentRecord {
    const heavyWait = this.getHeavyWaitForRecord(rec);
    if (!heavyWait) {
      if (rec.heavyWait === undefined) return rec;
      const { heavyWait: _dropped, ...clean } = rec;
      return clean;
    }
    return { ...rec, heavyWait };
  }

  private handleHeavyTasksChanged(snapshot: HeavyTaskSnapshotLike | undefined): void {
    const nextByChild = new Map<string, HeavyTaskWaitInfo>();
    for (const entry of snapshot?.waiting ?? []) {
      if (!entry?.sessionId || !entry.wait) continue;
      if (!nextByChild.has(entry.sessionId)) {
        nextByChild.set(entry.sessionId, entry.wait);
      }
    }

    const affectedChildIds = new Set<string>([
      ...this.heavyWaitByChildSession.keys(),
      ...nextByChild.keys(),
    ]);

    this.heavyWaitByChildSession.clear();
    for (const [sid, info] of nextByChild) {
      this.heavyWaitByChildSession.set(sid, info);
    }

    const now = Date.now();
    for (const childSessionId of affectedChildIds) {
      const rec = this.getByChildSessionId(childSessionId);
      if (!rec) continue;
      const nextWait = nextByChild.get(childSessionId);
      const prevFp = this.heavyWaitFingerprintByAgent.get(rec.id);
      const nextFp = nextWait ? fingerprintHeavyWaitInfo(nextWait) : undefined;
      if (prevFp === nextFp) {
        continue;
      }

      let currentRec = rec;
      if (nextFp !== undefined) {
        this.heavyWaitFingerprintByAgent.set(rec.id, nextFp);
      } else {
        this.heavyWaitFingerprintByAgent.delete(rec.id);
        // Wait ended: restart the silence/stall/idle clock from now.
        const base =
          currentRec.stalled === true ? this.withStallCleared(currentRec) : currentRec;
        currentRec = {
          ...base,
          lastActivityAt: Math.max(base.lastActivityAt, now),
        };
        this.indexAgentRecord(currentRec);
        const store = this.getAgentStore();
        if (typeof store.updateProgress === "function") {
          void store
            .updateProgress({
              id: currentRec.id,
              requestCount: currentRec.requestCount,
              tokens: currentRec.tokens,
              cost: currentRec.cost,
              linesAdded: currentRec.linesAdded,
              linesRemoved: currentRec.linesRemoved,
              lastActivityAt: currentRec.lastActivityAt,
              ...(currentRec.lastActivity !== undefined
                ? { lastActivity: currentRec.lastActivity }
                : {}),
            })
            .catch(() => {});
        }
      }

      const withQueue = this.attachQueueInfoToRecord(currentRec);
      const enriched = this.attachHeavyWaitToRecord(withQueue);
      this.kernel.events.emit(AGENT_UPDATED_TOPIC, {
        ...enriched,
        inPlaceRecoverable: this.isAgentInPlaceRecoverable(currentRec),
      });
    }
  }

  private attachQueueInfoToRecord(rec: AgentRecord): AgentRecord {
    const needsQueue =
      rec.status === "queued" ||
      (rec.status === "waiting_approval" && this.heldApprovals.has(rec.id));
    if (!needsQueue) {
      if (rec.queue === undefined) return rec;
      const { queue: _dropped, ...clean } = rec;
      return clean;
    }
    const queueMap = computeQueueInfoMap(this.buildSchedulerSnapshot());
    const info = queueMap.get(rec.id);
    if (!info) return rec;
    return { ...rec, queue: info };
  }

  /**
   * Returns `agentQueue` summary for a session query (`session.list` / `session.get` / `session.status`).
   * Present only when that session has at least one queued teammate (including approval resumers).
   */
  getSessionAgentQueueSummary(
    parentSessionId: string,
  ): SessionAgentQueueSummary | undefined {
    const ids = this.activeByParentIndex.get(parentSessionId);
    if (!ids || ids.size === 0) return undefined;
    const activeRecords: AgentRecord[] = [];
    for (const id of ids) {
      const r = this.cache.get(id);
      if (r) activeRecords.push(r);
    }
    if (activeRecords.length === 0) return undefined;
    const isQueuedResumer = (r: AgentRecord): boolean => {
      const held = this.heldApprovals.get(r.id);
      return Boolean(held && held.state === "held");
    };
    const counts = countSessionAgents(activeRecords, isQueuedResumer);
    if (counts.queued === 0) return undefined;
    const queuedRecords = activeRecords.filter(
      (r) =>
        r.status === "queued" ||
        (r.status === "waiting_approval" && isQueuedResumer(r)),
    );
    const queueMap = computeQueueInfoMap(this.buildSchedulerSnapshot());
    const items: SessionAgentQueueItem[] = [];
    for (const r of queuedRecords) {
      const queue = queueMap.get(r.id);
      if (!queue) continue;
      items.push({
        agentId: r.id,
        name: r.name,
        role: r.role,
        queue,
      });
    }
    if (items.length === 0) return undefined;
    items.sort((a, b) => {
      const ar = a.queue.resuming ? 0 : 1;
      const br = b.queue.resuming ? 0 : 1;
      if (ar !== br) return ar - br;
      const aa = a.queue.ahead ?? Number.POSITIVE_INFINITY;
      const ba = b.queue.ahead ?? Number.POSITIVE_INFINITY;
      if (aa !== ba) return aa - ba;
      return a.queue.queuedAt - b.queue.queuedAt || a.agentId.localeCompare(b.agentId);
    });
    return {
      running: counts.running,
      waitingApproval: counts.waitingApproval,
      queued: items.length,
      items,
    };
  }

  private persistSchedulerState(): Promise<void> {
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store?.kv) return Promise.resolve();
    const snapshot: PersistedSchedulerState = {
      turnSeq: this.schedulerState.turnSeq,
      projectLastServed: { ...this.schedulerState.projectLastServed },
      rootLastServed: { ...this.schedulerState.rootLastServed },
      consecutiveVerifierStarts: {
        ...this.schedulerState.consecutiveVerifierStarts,
      },
      ...(this.schedulerState.fullSince !== undefined
        ? { fullSince: this.schedulerState.fullSince }
        : {}),
      projectFullSince: { ...this.schedulerState.projectFullSince },
      queueOrder: [...this.queueOrder],
      queuedAtByAgentId: { ...this.schedulerState.queuedAtByAgentId },
    };
    const next = this.schedulerPersistChain
      .catch(() => {})
      .then(() => store.kv.set(SCHEDULER_STATE_KV_KEY, snapshot))
      .catch(() => {});
    this.schedulerPersistChain = next;
    return next;
  }

  private emitQueueUpdatesIfChanged(immediate = false): void {
    const activeQueuedIds = new Set<string>();
    for (const id of this.queueOrder) {
      const r = this.cache.get(id);
      if (r && r.status === "queued" && !this.startingAgentIds.has(id)) {
        activeQueuedIds.add(id);
      }
    }
    for (const [id, held] of this.heldApprovals) {
      if (held.state !== "held" || this.startingAgentIds.has(id)) continue;
      const r = this.cache.get(id);
      if (r && r.status === "waiting_approval") {
        activeQueuedIds.add(id);
      }
    }
    for (const prevId of [...this.lastQueueFingerprints.keys()]) {
      if (!activeQueuedIds.has(prevId)) {
        this.lastQueueFingerprints.delete(prevId);
      }
    }
    if (activeQueuedIds.size === 0) return;

    const queueMap = computeQueueInfoMap(this.buildSchedulerSnapshot());
    const changedIds: string[] = [];
    for (const [agentId, info] of queueMap) {
      const fp = fingerprintAgentQueueInfo(info);
      if (this.lastQueueFingerprints.get(agentId) !== fp) {
        this.lastQueueFingerprints.set(agentId, fp);
        changedIds.push(agentId);
      }
    }
    if (changedIds.length === 0) return;

    if (immediate) {
      for (const agentId of changedIds) {
        const rec = this.cache.get(agentId);
        const info = queueMap.get(agentId);
        if (!rec || !info) continue;
        this.pendingQueueEmitIds.delete(agentId);
        const heavyWait = this.getHeavyWaitForRecord(rec);
        this.kernel.events.emit(AGENT_UPDATED_TOPIC, {
          ...rec,
          queue: info,
          ...(heavyWait ? { heavyWait } : {}),
          inPlaceRecoverable: this.isAgentInPlaceRecoverable(rec),
        });
      }
      return;
    }

    for (const id of changedIds) {
      this.pendingQueueEmitIds.add(id);
    }
    if (!this.queueEmitTimer) {
      this.queueEmitTimer = setTimeout(() => {
        this.queueEmitTimer = undefined;
        const ids = [...this.pendingQueueEmitIds];
        this.pendingQueueEmitIds.clear();
        if (ids.length === 0 || this.shuttingDown) return;
        const latestMap = computeQueueInfoMap(this.buildSchedulerSnapshot());
        for (const agentId of ids) {
          const rec = this.cache.get(agentId);
          const info = latestMap.get(agentId);
          if (!rec || !info) continue;
          this.lastQueueFingerprints.set(agentId, fingerprintAgentQueueInfo(info));
          const heavyWait = this.getHeavyWaitForRecord(rec);
          this.kernel.events.emit(AGENT_UPDATED_TOPIC, {
            ...rec,
            queue: info,
            ...(heavyWait ? { heavyWait } : {}),
            inPlaceRecoverable: this.isAgentInPlaceRecoverable(rec),
          });
        }
      }, 300);
      this.queueEmitTimer.unref?.();
    }
  }

  private markApprovalConsumed(reqId: ApprovalRequestId): void {
    this.dispatchedApprovalIds.add(reqId);
    if (this.dispatchedApprovalIds.size > 2048) {
      const first = this.dispatchedApprovalIds.values().next().value;
      if (first) this.dispatchedApprovalIds.delete(first);
    }
  }

  isApprovalHeld(reqId: ApprovalRequestId): boolean {
    if (this.dispatchedApprovalIds.has(reqId) || this.pendingHoldRequestIds.has(reqId)) {
      return true;
    }
    for (const held of this.heldApprovals.values()) {
      if (held.requestId === reqId) return true;
    }
    return false;
  }

  private clearHeldApprovalRetry(agentId: string): void {
    const timer = this.heldApprovalRetryTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.heldApprovalRetryTimers.delete(agentId);
    }
    this.heldApprovalRetryAfter.delete(agentId);
    this.heldApprovalRetryAttempts.delete(agentId);
  }

  private scheduleHeldApprovalRetry(agentId: string): void {
    if (this.shuttingDown) return;
    const prev = this.heldApprovalRetryAttempts.get(agentId) ?? 0;
    const attempt = prev + 1;
    this.heldApprovalRetryAttempts.set(agentId, attempt);
    const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));
    this.heldApprovalRetryAfter.set(agentId, Date.now() + delayMs);
    const existing = this.heldApprovalRetryTimers.get(agentId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.heldApprovalRetryTimers.delete(agentId);
      this.heldApprovalRetryAfter.delete(agentId);
      if (this.shuttingDown || !this.heldApprovals.has(agentId)) return;
      void this.promoteQueuedAgents();
    }, delayMs);
    timer.unref?.();
    this.heldApprovalRetryTimers.set(agentId, timer);
  }

  private async clearHeldApproval(agentId: string): Promise<void> {
    this.clearHeldApprovalRetry(agentId);
    const held = this.heldApprovals.get(agentId);
    if (held) {
      this.heldApprovals.delete(agentId);
      this.markApprovalConsumed(held.requestId);
    }
    this.lastQueueFingerprints.delete(agentId);
    const store = this.kernel.services.tryGet<Store>("store");
    if (store?.kv) {
      await store.kv.delete(`${HELD_APPROVAL_KV_PREFIX}${agentId}`).catch(() => {});
    }
  }

  private async clearApprovalGrant(
    agentId: string,
    opts?: { readonly includeUsed?: boolean },
  ): Promise<void> {
    this.approvalGrants.delete(agentId);
    const store = this.kernel.services.tryGet<Store>("store");
    if (opts?.includeUsed) {
      const usedPrefix = `${APPROVAL_GRANT_USED_KV_PREFIX}${agentId}:`;
      for (const k of [...this.usedApprovalGrantKeys]) {
        if (k.startsWith(usedPrefix)) this.usedApprovalGrantKeys.delete(k);
      }
      if (store?.kv) {
        if (typeof store.kv.delete === "function") {
          await store.kv
            .delete(`${APPROVAL_GRANT_KV_PREFIX}${agentId}`)
            .catch(() => {});
        }
        if (typeof store.kv.list === "function" && typeof store.kv.delete === "function") {
          const usedKeys = await store.kv
            .list(usedPrefix)
            .catch(() => [] as string[]);
          for (const uk of usedKeys) {
            await store.kv.delete(uk).catch(() => {});
          }
        }
      }
      return;
    }
    if (store?.kv && typeof store.kv.get === "function" && typeof store.kv.delete === "function") {
      const key = `${APPROVAL_GRANT_KV_PREFIX}${agentId}`;
      const existing = await store.kv
        .get<ApprovalRestartGrant>(key)
        .catch(() => undefined);
      if (existing?.used !== true) {
        await store.kv.delete(key).catch(() => {});
      }
    }
  }

  /**
   * Resolves the canonical realpath of the effective working directory for an
   * approval request (honoring per-call cwd arguments). Returns `undefined`
   * when missing or undeterminable (fail closed).
   */
  private resolveEffectiveApprovalCwd(
    childSessionId: string,
    detail?: Readonly<Record<string, unknown>>,
    input?: unknown,
  ): string | undefined {
    const sessionCwd = this.sessions.getSession(childSessionId)?.cwd?.trim();
    const cwdKeys = ["cwd", "Cwd", "workingDirectory", "workdir"] as const;
    const inputObj =
      input && typeof input === "object" && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : undefined;
    let rawOverride: unknown;
    let hasOverride = false;
    for (const source of [inputObj, detail]) {
      if (!source) continue;
      for (const k of cwdKeys) {
        if (Object.hasOwn(source, k) && source[k] !== undefined) {
          rawOverride = source[k];
          hasOverride = true;
          break;
        }
      }
      if (hasOverride) break;
    }
    let candidate: string | undefined;
    if (hasOverride) {
      if (typeof rawOverride !== "string" || rawOverride.trim().length === 0) {
        return undefined;
      }
      const trimmed = rawOverride.trim();
      if (path.isAbsolute(trimmed)) {
        candidate = path.resolve(trimmed);
      } else if (sessionCwd) {
        candidate = path.resolve(sessionCwd, trimmed);
      } else {
        return undefined;
      }
    } else if (sessionCwd) {
      candidate = path.resolve(sessionCwd);
    } else {
      return undefined;
    }
    try {
      return fs.realpathSync(candidate);
    } catch {
      return undefined;
    }
  }

  /**
   * Classifies whether an approval request required explicit human confirmation
   * (`high_risk`), is eligible for a one-time restart grant (`standard`), or
   * cannot be safely determined (`unknown` — fail closed).
   */
  private classifyApprovalRisk(
    sessionId: string,
    action: string,
    toolName: string,
    input: unknown,
    detail?: Readonly<Record<string, unknown>>,
  ): ApprovalRiskClassification {
    if (!sessionId || (!action.trim() && !toolName.trim())) {
      return "unknown";
    }
    if (
      typeof this.sessions.getSession === "function" &&
      !this.sessions.getSession(sessionId)
    ) {
      return "unknown";
    }
    if (
      detail?.hardGate === true ||
      detail?.userOnly === true ||
      detail?.forceUserApproval === true ||
      detail?.dangerous === true
    ) {
      return "high_risk";
    }
    const mergedDetail: Readonly<Record<string, unknown>> = {
      ...(detail ?? {}),
      ...(input !== undefined ? { input } : {}),
    };
    if (
      isDangerousApprovalRequest(action, detail) ||
      isDangerousApprovalRequest(toolName, mergedDetail)
    ) {
      return "high_risk";
    }
    const fn = (
      this.sessions as unknown as {
        isHardGatedApproval?: (sid: string, t: string, inp: unknown) => boolean;
      }
    ).isHardGatedApproval;
    if (typeof fn !== "function") {
      return "unknown";
    }
    try {
      return fn.call(this.sessions, sessionId, toolName, input)
        ? "high_risk"
        : "standard";
    } catch {
      return "unknown";
    }
  }

  /**
   * Holds a resolved forwarded approval decision (approved OR denied) until a
   * concurrency slot is available. Persists the decision to `store.kv` (including
   * tool name, exact args, and args hash) BEFORE returning to the caller.
   */
  async holdResolvedApproval(input: {
    readonly agentId: string;
    readonly childSessionId: string;
    readonly parentSessionId?: string;
    readonly requestId: ApprovalRequestId;
    readonly action: string;
    readonly detail?: Readonly<Record<string, unknown>>;
    readonly decision: Decision;
    readonly resolvedAt: number;
  }): Promise<{ readonly held: boolean; readonly duplicate?: boolean }> {
    if (
      this.dispatchedApprovalIds.has(input.requestId) ||
      this.pendingHoldRequestIds.has(input.requestId)
    ) {
      return {
        held: this.heldApprovals.get(input.agentId)?.requestId === input.requestId,
        duplicate: true,
      };
    }
    const existing = this.heldApprovals.get(input.agentId);
    if (existing?.requestId === input.requestId) {
      return { held: existing.state === "held", duplicate: true };
    }
    const rec = this.cache.get(input.agentId);
    if (!rec || rec.status !== "waiting_approval") {
      this.markApprovalConsumed(input.requestId);
      return { held: false, duplicate: true };
    }

    const detail = input.detail;
    const toolName =
      typeof detail?.toolName === "string" && detail.toolName.trim()
        ? detail.toolName.trim()
        : input.action.trim() || undefined;
    const exactInput = extractExactApprovalInput(detail);
    const args = exactInput.exact
      ? exactInput.input
      : detail && "args" in detail
        ? detail.args
        : detail && "arguments" in detail
          ? detail.arguments
          : detail;
    const argsHash = exactInput.exact
      ? (computeCanonicalArgsHash(exactInput.input) ??
        crypto
          .createHash("sha256")
          .update(JSON.stringify(args ?? null))
          .digest("hex"))
      : crypto
          .createHash("sha256")
          .update(JSON.stringify(args ?? null))
          .digest("hex");

    const effectiveCwd = this.resolveEffectiveApprovalCwd(
      input.childSessionId,
      detail,
      exactInput.exact ? exactInput.input : args,
    );
    const riskClassification = this.classifyApprovalRisk(
      input.childSessionId,
      input.action,
      toolName ?? "",
      exactInput.exact ? exactInput.input : args,
      detail,
    );

    const heldRecord: HeldApprovalRecord = {
      agentId: input.agentId,
      childSessionId: input.childSessionId,
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      requestId: input.requestId,
      action: input.action,
      ...(detail ? { detail } : {}),
      ...(toolName ? { toolName } : {}),
      ...(args !== undefined ? { args } : {}),
      argsHash,
      argsExact: exactInput.exact,
      ...(effectiveCwd !== undefined ? { effectiveCwd } : {}),
      riskClassification,
      decision: input.decision,
      resolvedAt: input.resolvedAt,
      state: "held",
    };

    this.pendingHoldRequestIds.add(input.requestId);
    try {
      const store = this.kernel.services.tryGet<Store>("store");
      if (store?.kv) {
        await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}${input.agentId}`, heldRecord);
      }
      // Guard against stop/kill racing with the KV write.
      const latest = this.cache.get(input.agentId);
      if (!latest || latest.status !== "waiting_approval") {
        await this.clearHeldApproval(input.agentId);
        this.markApprovalConsumed(input.requestId);
        return { held: false, duplicate: true };
      }
      this.heldApprovals.set(input.agentId, heldRecord);
      await this.persist(
        {
          ...latest,
          lastActivityAt: input.resolvedAt,
          lastActivity: "Approval resolved (waiting for slot)",
        },
        true,
      );
    } finally {
      this.pendingHoldRequestIds.delete(input.requestId);
    }

    await this.promoteQueuedAgents();
    this.emitQueueUpdatesIfChanged(true);
    return { held: this.heldApprovals.has(input.agentId) };
  }

  private async deliverHeldApproval(held: HeldApprovalRecord): Promise<void> {
    if (held.restartRecovered === true) {
      await this.resumeRestartHeldApproval(held);
      return;
    }
    const rec = this.cache.get(held.agentId);
    if (!rec || rec.status !== "waiting_approval") {
      await this.clearHeldApproval(held.agentId);
      return;
    }
    const origHeld: HeldApprovalRecord = { ...held, state: "held" };
    const dispatching: HeldApprovalRecord = { ...held, state: "dispatching" };
    const store = this.kernel.services.tryGet<Store>("store");
    if (store?.kv) {
      try {
        await store.kv.set(
          `${HELD_APPROVAL_KV_PREFIX}${held.agentId}`,
          dispatching,
        );
      } catch {
        // Fail closed: never deliver if persisting `dispatching` failed.
        if (this.heldApprovals.has(held.agentId)) {
          this.heldApprovals.set(held.agentId, origHeld);
          this.scheduleHeldApprovalRetry(held.agentId);
        }
        return;
      }
    }
    this.clearHeldApprovalRetry(held.agentId);
    const latest = this.cache.get(held.agentId);
    if (!latest || latest.status !== "waiting_approval") {
      await this.clearHeldApproval(held.agentId);
      return;
    }
    this.heldApprovals.set(held.agentId, dispatching);
    await this.persist(
      {
        ...latest,
        status: "running",
        lastActivityAt: Date.now(),
        lastActivity: "Approval resolved",
      },
      true,
    );
    try {
      await this.sessions.deliverForwardedApprovalResponse(
        dispatching.childSessionId,
        dispatching.requestId,
        dispatching.decision,
        {
          ...(dispatching.parentSessionId
            ? { parentSessionId: dispatching.parentSessionId }
            : {}),
          emitResolved: false,
        },
      );
      this.kernel.events.emit("agent.approval.resolved", {
        agentId: dispatching.agentId,
        childSessionId: dispatching.childSessionId,
        ...(dispatching.parentSessionId
          ? { parentSessionId: dispatching.parentSessionId }
          : {}),
        requestId: dispatching.requestId,
        decision: dispatching.decision,
      });
    } finally {
      await this.clearHeldApproval(dispatching.agentId);
    }
  }

  /**
   * Resumes a teammate whose held approval survived a Core restart.
   * Does NOT rerun the original assignment; instead resumes the existing child
   * session with the decision outcome and (for eligible exact non-hard-gated
   * approvals) installs a single-use exact grant bound to this agent, child
   * session, tool name, and canonical argument hash.
   */
  private inspectChildSessionResumability(
    rec: Pick<AgentRecord, "id" | "childSessionId">,
    childIdOverride?: string,
  ):
    | { readonly ok: true; readonly childId: string; readonly child: SessionSummary }
    | {
        readonly ok: false;
        readonly reason: "missing" | "incomplete_metadata";
        readonly childId?: string;
      } {
    const childId = childIdOverride ?? rec.childSessionId;
    if (!childId) {
      return { ok: false, reason: "missing" };
    }
    const child = this.sessions.getSession(childId);
    if (!child || child.status === "disposed") {
      return { ok: false, reason: "missing", childId };
    }
    if (!hasCompleteAgentChildMetadata(rec.id, child.metadata)) {
      return { ok: false, reason: "incomplete_metadata", childId };
    }
    return { ok: true, childId, child };
  }

  private formatRestartRestoreFailureError(
    agentId: string,
    reason: "missing" | "incomplete_metadata",
  ): string {
    if (reason === "incomplete_metadata") {
      return `Child session could not be restored after Core restart (role and permission restrictions are missing from the recovered session; history remains readable). Check whether any partial changes were left in the workspace, then run \`mira agents redispatch ${agentId}\` to start a fresh run with the original assignment.`;
    }
    return `Child session could not be restored after Core restart (persisted session record is missing). Check whether any partial changes were left in the workspace, then run \`mira agents redispatch ${agentId}\` to start a fresh run with the original assignment.`;
  }

  private async resumeRestartHeldApproval(held: HeldApprovalRecord): Promise<void> {
    const rec = this.cache.get(held.agentId);
    if (!rec || rec.status !== "waiting_approval") {
      await this.clearHeldApproval(held.agentId);
      await this.clearApprovalGrant(held.agentId);
      return;
    }
    const check = this.inspectChildSessionResumability(
      rec,
      rec.childSessionId ?? held.childSessionId,
    );
    if (!check.ok) {
      const errMsg = this.formatRestartRestoreFailureError(rec.id, check.reason);
      const failReason = resolveAgentOutcomeReason({
        status: "failed",
        error: errMsg,
      });
      await this.clearHeldApproval(held.agentId);
      await this.clearApprovalGrant(held.agentId);
      await this.persist(
        {
          ...rec,
          status: "failed",
          error: errMsg,
          failureReason: undefined,
          ...failReason,
          endedAt: Date.now(),
          lastActivityAt: Date.now(),
          lastActivity: "Failed to restore after restart",
        },
        true,
      );
      await this.deliverResultToParent(this.cache.get(rec.id)!);
      return;
    }
    const childId = check.childId;

    const usedKey = makeApprovalGrantUsedKey(held.agentId, held.requestId);
    if (this.usedApprovalGrantKeys.has(usedKey)) {
      await this.clearHeldApproval(held.agentId);
      return;
    }

    const store = this.kernel.services.tryGet<Store>("store");
    const origHeld: HeldApprovalRecord = { ...held, state: "held" };
    const dispatching: HeldApprovalRecord = { ...held, state: "dispatching" };
    if (store?.kv) {
      try {
        await store.kv.set(
          `${HELD_APPROVAL_KV_PREFIX}${held.agentId}`,
          dispatching,
        );
      } catch {
        // Fail closed: do NOT create grant or resume until `dispatching` is persisted.
        if (this.heldApprovals.has(held.agentId)) {
          this.heldApprovals.set(held.agentId, origHeld);
          this.scheduleHeldApprovalRetry(held.agentId);
        }
        return;
      }
    }
    this.clearHeldApprovalRetry(held.agentId);
    const latestRec = this.cache.get(held.agentId);
    if (!latestRec || latestRec.status !== "waiting_approval") {
      await this.clearHeldApproval(held.agentId);
      return;
    }
    this.heldApprovals.set(held.agentId, dispatching);

    const actionLabel = held.toolName || held.action || "tool";
    let grantCreated = false;
    if (held.decision.kind === "allow") {
      const currentRisk = this.classifyApprovalRisk(
        childId,
        held.action,
        actionLabel,
        held.args,
        held.detail,
      );
      const currentEffectiveCwd = this.resolveEffectiveApprovalCwd(
        childId,
        held.detail,
        held.args,
      );
      const originalRiskOk = held.riskClassification === "standard";
      const cwdOk =
        typeof held.effectiveCwd === "string" &&
        held.effectiveCwd.length > 0 &&
        currentEffectiveCwd !== undefined &&
        currentEffectiveCwd === held.effectiveCwd;
      if (
        held.argsExact === true &&
        Boolean(held.toolName) &&
        Boolean(held.argsHash) &&
        originalRiskOk &&
        currentRisk === "standard" &&
        cwdOk &&
        !this.usedApprovalGrantKeys.has(usedKey)
      ) {
        const grant: ApprovalRestartGrant = {
          agentId: latestRec.id,
          childSessionId: childId,
          toolName: held.toolName!,
          argsHash: held.argsHash,
          effectiveCwd: held.effectiveCwd!,
          originalRiskClassification: "standard",
          decision: { kind: "allow", scope: "once" },
          createdAt: Date.now(),
          fromRequestId: held.requestId,
        };
        try {
          if (store?.kv) {
            await store.kv.set(`${APPROVAL_GRANT_KV_PREFIX}${latestRec.id}`, grant);
          }
          this.approvalGrants.set(latestRec.id, grant);
          grantCreated = true;
        } catch {
          // Fail closed: proceed without a pre-approved grant.
          grantCreated = false;
        }
      }
    }

    const resumePrompt =
      held.decision.kind === "allow"
        ? grantCreated
          ? `Core restarted before your approved action "${actionLabel}" could execute. It was NOT run yet. Please issue the exact same action again now (it is pre-approved once for the exact same tool, arguments, and working directory) and continue completing your task, then deliver via \`yield\`.`
          : `Core restarted before your approved action "${actionLabel}" could execute. It was NOT run yet. Please issue the same action again now (approval will be confirmed again because exact arguments, working directory, or high-risk rules require verification) and continue completing your task, then deliver via \`yield\`.`
        : `Core restarted after your action "${actionLabel}" was denied.${
            held.decision.reason?.trim()
              ? ` Reason: ${held.decision.reason.trim()}`
              : ""
          } Do NOT retry that action. Continue completing your task using another approach, then deliver via \`yield\`.`;

    await this.persist(
      {
        ...latestRec,
        status: "running",
        lastActivityAt: Date.now(),
        lastActivity:
          held.decision.kind === "allow"
            ? "Resuming approved action after restart"
            : "Resuming after denied approval and restart",
      },
      true,
    );
    await this.clearHeldApproval(held.agentId);
    // Pass `runtimeText: undefined` so the original assignment is NOT rerun from scratch.
    this.runAgentTurn(latestRec.id, resumePrompt, undefined, {
      source: "system",
      noticeKind: "restart-resume",
    });
  }

  private async consumeApprovalGrantAndRespond(
    rec: AgentRecord,
    childSessionId: string,
    reqId: ApprovalRequestId,
    detailObj: Record<string, unknown>,
    grant: ApprovalRestartGrant,
    usedKey: string,
  ): Promise<void> {
    const store = this.kernel.services.tryGet<Store>("store");
    const usedAt = Date.now();
    const marker: ApprovalGrantUsedMarker = {
      agentId: rec.id,
      fromRequestId: grant.fromRequestId,
      childSessionId,
      toolName: grant.toolName,
      argsHash: grant.argsHash,
      effectiveCwd: grant.effectiveCwd,
      usedAt,
    };
    try {
      // Durably MARK the grant as used BEFORE responding to the runtime.
      // If writing the marker fails, ask the user and do NOT respond.
      if (store?.kv) {
        await store.kv.set(usedKey, marker);
        await store.kv.set(`${APPROVAL_GRANT_KV_PREFIX}${rec.id}`, {
          ...grant,
          used: true,
          usedAt,
        } satisfies ApprovalRestartGrant);
      }
    } catch {
      // Fail closed: fall back to normal user approval if durable mark failed.
      this.consumingApprovalGrantAgentIds.delete(rec.id);
      this.forwardApprovalRequestToUser(
        rec,
        childSessionId,
        reqId,
        detailObj,
        grant.toolName,
      );
      return;
    } finally {
      this.consumingApprovalGrantAgentIds.delete(rec.id);
    }
    const latest = this.cache.get(rec.id);
    if (
      !latest ||
      (latest.status !== "running" && latest.status !== "waiting_approval")
    ) {
      return;
    }
    try {
      await this.sessions.deliverForwardedApprovalResponse(
        childSessionId,
        reqId,
        grant.decision,
        {
          ...(rec.parentSessionId && rec.parentSessionId !== "default"
            ? { parentSessionId: rec.parentSessionId }
            : {}),
          emitResolved: true,
        },
      );
    } catch {
      // Runtime session closed or request already gone; grant stays marked used.
    }
  }

  private forwardApprovalRequestToUser(
    rec: AgentRecord,
    childSessionId: string,
    reqId: ApprovalRequestId,
    detailObj: Record<string, unknown>,
    action: string,
  ): void {
    const isDangerous = isDangerousApprovalRequest(action, detailObj);
    const updated: AgentRecord = {
      ...rec,
      status: "waiting_approval",
      lastActivityAt: Date.now(),
      lastActivity: `Waiting approval: ${action}`,
    };
    void this.persist(updated, true);

    if (rec.parentSessionId && rec.parentSessionId !== "default") {
      this.sessions.registerForwardedApproval(
        reqId,
        childSessionId,
        rec.id,
        rec.parentSessionId,
      );
      this.kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: rec.parentSessionId,
        event: {
          type: "approval.request",
          id: reqId,
          action,
          detail: {
            ...detailObj,
            sourceAgentId: rec.id,
            sourceAgentName: rec.name,
            sourceAgentRole: rec.role,
            childSessionId,
            ...(isDangerous ? { dangerous: true, forceUserApproval: true } : {}),
          },
        },
      } satisfies SessionRuntimeEventPayload);
    }
    // Entering `waiting_approval` frees the concurrency slot; promote waiting teammates.
    void this.promoteQueuedAgents();
  }

  getChildCostSummary(parentSessionId: string): {
    readonly tokens: number;
    readonly cost: number;
    readonly activeCount: number;
    readonly totalCount: number;
  } {
    let tokens = 0;
    let cost = 0;
    let activeCount = 0;
    let totalCount = 0;
    const ids = this.parentSessionIndex.get(parentSessionId);
    if (!ids || ids.size === 0) {
      return { tokens: 0, cost: 0, activeCount: 0, totalCount: 0 };
    }
    for (const id of ids) {
      const r = this.cache.get(id);
      if (!r) continue;
      totalCount++;
      tokens += r.tokens;
      cost += r.cost;
      if (ACTIVE_AGENT_STATUSES.has(r.status)) {
        activeCount++;
      }
    }
    return { tokens, cost, activeCount, totalCount };
  }

  /**
   * Registers that a subagent is currently waiting for a reply from the lead agent
   * (via `ask` or `write agent://lead`).
   */
  registerWaitingOnLead(entry: {
    readonly agentId: string;
    readonly agentName: string;
    readonly parentSessionId: string;
    readonly question: string;
    readonly resolve?: (answer: string) => void;
  }): void {
    this.remindedWaiters.delete(entry.agentId);
    this.waitingOnLead.set(entry.agentId, {
      ...entry,
      askedAt: Date.now(),
    });
  }

  listWaitingOnLead(parentSessionId: string): ReadonlyArray<{
    readonly agentId: string;
    readonly agentName: string;
    readonly question: string;
    readonly askedAt: number;
  }> {
    const out: Array<{
      readonly agentId: string;
      readonly agentName: string;
      readonly question: string;
      readonly askedAt: number;
    }> = [];
    for (const w of this.waitingOnLead.values()) {
      if (w.parentSessionId === parentSessionId) {
        out.push({
          agentId: w.agentId,
          agentName: w.agentName,
          question: w.question,
          askedAt: w.askedAt,
        });
      }
    }
    return out;
  }

  clearWaitingOnLead(agentId: string): void {
    this.waitingOnLead.delete(agentId);
    this.remindedWaiters.delete(agentId);
  }

  async spawn(input: SpawnAgentBatchInput): Promise<SpawnAgentBatchResult> {
    if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
      throw new Error("At least one task is required to spawn agents.");
    }

    const parent = this.sessions.getSession(input.parentSessionId);
    const cwd =
      input.cwd ??
      this.sessions.ensureValidCwd(input.parentSessionId) ??
      parent?.cwd ??
      process.cwd();
    const parentAgent = this.getByChildSessionId(input.parentSessionId);
    const nextDepth = parentAgent ? parentAgent.depth + 1 : 1;

    const baseTeamCfg = this.readTeamConfig(cwd);
    if (nextDepth > baseTeamCfg.maxDepth) {
      throw new Error(
        `Maximum subagent nesting depth (${baseTeamCfg.maxDepth}) exceeded (attempted depth ${nextDepth}).`,
      );
    }

    // If parent is itself a subagent, verify its role allows spawning each requested role
    let parentRoleSpawns: readonly string[] | "*" | undefined;
    if (parentAgent) {
      const parentRole = await this.roles.getRole(parentAgent.role, cwd);
      parentRoleSpawns = parentRole?.spawns;
      if (!parentRoleSpawns || (Array.isArray(parentRoleSpawns) && parentRoleSpawns.length === 0)) {
        throw new Error(
          `Role "${parentAgent.role}" is not permitted to spawn subagents.`,
        );
      }
    }
    this.clearSilenceWatchSuppression(input.parentSessionId);

    const parentPermission: PermissionMode = parent?.permissionMode ?? "default";
    const rootSessionIdForSpawn = this.resolveRootSessionId(input.parentSessionId);
    const teamModeSvc =
      this.kernel.services.tryGet<{
        readonly isTeamModeOn?: (sessionId?: string, cwdOverride?: string) => boolean;
        readonly getPlan?: (sessionId: string) => Promise<TeamPlanView>;
      }>("teamMode") ??
      this.kernel.services.tryGet<{
        readonly isTeamModeOn?: (sessionId?: string, cwdOverride?: string) => boolean;
        readonly getPlan?: (sessionId: string) => Promise<TeamPlanView>;
      }>("team.mode");
    const hasGitService = Boolean(this.kernel.services.tryGet<GitService>("git"));
    const teamModeOn = Boolean(teamModeSvc?.isTeamModeOn?.(rootSessionIdForSpawn, cwd));
    const teamModeOnForSpawn = hasGitService && teamModeOn;
    const batchId = `batch_${crypto.randomUUID().slice(0, 8)}`;
    const created: AgentRecord[] = [];
    const blockingIds: string[] = [];
    const autoIsolatedAgentIds: string[] = [];
    const warnings: string[] = [];
    // Atomic batch: every check that can reject a task (role, model, name,
    // cross-vendor verifier) runs before anything is persisted. One failure rejects
    // the whole batch and no agent is created.
    const batchFailure = (index: number, label: string | undefined, err: unknown): Error => {
      const reason = err instanceof Error ? err.message : String(err);
      const who = label ? ` "${label}"` : "";
      return new Error(
        `Task #${index + 1}${who} failed dispatch validation: ${reason} The whole batch was NOT dispatched (0 agents created); fix it and resend the whole batch.`,
      );
    };

    const discoveredRoles = await this.roles.discoverRoles(cwd).catch(() => []);
    const roleMetaByName = new Map(
      discoveredRoles.map((r) => [r.name.trim().toLowerCase(), r] as const),
    );

    // Phase 1a: resolve all task roles and check declared capabilities in parallel (no side effects).
    const preparedTasks = await Promise.all(
      input.tasks.map(async (taskSpec, index) => {
        try {
          const assignment = taskSpec.task?.trim();
          if (!assignment) {
            throw new Error("Each task entry must include a non-empty 'task' description.");
          }
          const declaredCapabilities = parseAgentCapabilities(taskSpec.capabilities);
          const resolved = await this.roles.resolveForDispatch({
            // A restricted parent with no explicit role dispatches its first allowed role.
            roleName:
              taskSpec.agent?.trim() ||
              (parentAgent && Array.isArray(parentRoleSpawns) ? parentRoleSpawns[0] : undefined),
            cwd,
            effort: taskSpec.effort,
            requestedModel: taskSpec.model,
            parentModel: parent?.model,
            outputSchemaOverride: taskSpec.outputSchema,
            ...(taskSpec.operatorModel ? { operatorInitiated: true } : {}),
          });
          if (
            parentAgent &&
            parentRoleSpawns !== "*" &&
            Array.isArray(parentRoleSpawns) &&
            !parentRoleSpawns.includes(resolved.role.name)
          ) {
            throw new Error(
              `Role "${parentAgent.role}" is not allowed to spawn "${resolved.role.name}" (allowed: ${parentRoleSpawns.join(", ")}).`,
            );
          }
          const effectiveReadOnly =
            resolved.role.readOnly ||
            taskSpec.readOnly === true ||
            parent?.metadata?.readOnly === true;
          if (declaredCapabilities && declaredCapabilities.length > 0) {
            const effectiveAllowedToolsForCheck =
              effectiveReadOnly && resolved.allowedTools
                ? resolved.allowedTools.filter((t) => READ_ONLY_TOOL_NAMES.includes(t))
                : resolved.allowedTools;
            const missing = roleMissingCapabilities(
              { ...resolved.role, readOnly: effectiveReadOnly },
              declaredCapabilities,
              effectiveAllowedToolsForCheck,
            );
            if (missing.length > 0) {
              const capableCandidates = findCapableRoles(
                discoveredRoles,
                declaredCapabilities,
                parentAgent ? parentRoleSpawns : undefined,
              );
              const capableList = formatCapableRoleCandidates(capableCandidates);
              throw new Error(
                `role "${resolved.role.name}" lacks required capabilities [${missing.join(", ")}] (declared: [${declaredCapabilities.join(", ")}]). Available roles satisfying all requirements: ${capableList}.`,
              );
            }
          }
          return { taskSpec, assignment, resolved, declaredCapabilities, effectiveReadOnly };
        } catch (err) {
          throw batchFailure(index, taskSpec.name?.trim(), err);
        }
      }),
    );

    // Parallel authors need a recorded shape first. Only the root lead can
    // write the plan, so nested dispatches and redispatches are not checked.
    if (teamModeOn && !parentAgent && !input.supersedesAgentId && teamModeSvc?.getPlan) {
      const isAuthorRole = (role: { readonly name: string; readonly readOnly?: boolean; readonly reviewsPeers?: boolean }) =>
        role.readOnly !== true &&
        role.reviewsPeers !== true &&
        !NON_AUTHOR_UTILITY_ROLES[role.name.toLowerCase()];
      const batchAuthors = preparedTasks.filter((t) =>
        isAuthorRole({ ...t.resolved.role, readOnly: t.effectiveReadOnly }),
      ).length;
      if (batchAuthors > 0) {
        const activeRoles = await Promise.all(
          [...this.cache.values()]
            .filter(
              (r) =>
                r.parentSessionId === input.parentSessionId && ACTIVE_AGENT_STATUSES.has(r.status),
            )
            .map((r) => this.roles.getRole(r.role, cwd)),
        );
        const authors = batchAuthors + activeRoles.filter((r) => r && isAuthorRole(r)).length;
        if (authors > 1 && !(await teamModeSvc.getPlan(rootSessionIdForSpawn)).plan?.shape) {
          throw new Error(
            `Dispatching ${authors} parallel authors requires a plan with a shape. Write team://plan first, e.g. {"shape":"swarm","goal":{"title":"..."},"threads":[...]}, then resend the whole batch (0 agents created).`,
          );
        }
      }
    }

    // Phase 1b: names. A name taken by a queued/running sibling, or repeated inside
    // this batch, rejects the batch; a name taken by a settled sibling gets a numeric
    // suffix and an explicit warning instead of a silent rename.
    const siblingsByName = new Map<string, AgentRecord>();
    for (const r of this.cache.values()) {
      if (r.parentSessionId === input.parentSessionId) siblingsByName.set(r.name, r);
    }
    const takenNames = new Set(siblingsByName.keys());
    const batchNames = new Set<string>();
    const named = preparedTasks.map((prepared, index) => {
      const { taskSpec, resolved } = prepared;
      const requested = taskSpec.name?.trim();
      const base = sanitizeAgentName(requested, resolved.role.name);
      if (requested && batchNames.has(base)) {
        throw batchFailure(
          index,
          requested,
          `name "${base}" appears more than once in this batch.`,
        );
      }
      const sibling = siblingsByName.get(base);
      if (sibling && sibling.id !== input.supersedesAgentId && ACTIVE_AGENT_STATUSES.has(sibling.status)) {
        throw batchFailure(
          index,
          requested,
          `name "${base}" is held by sibling ${sibling.id} which is still ${sibling.status}. Message it via agent://${base} to continue it, or pick a different name.`,
        );
      }
      const name = takenNames.has(base) ? uniqueAgentName(base, takenNames) : base;
      if (sibling && requested && sibling.id !== input.supersedesAgentId) {
        warnings.push(
          `Name "${base}" already belongs to sibling ${sibling.id} (${sibling.status}); the new agent is named "${name}". To continue the old agent, message agent://${base} or redispatch it instead.`,
        );
      }
      takenNames.add(name);
      batchNames.add(base);
      return { ...prepared, name };
    });

    // Phase 1b.2: duplicate in-flight work guard & non-transient failure retry guard.
    const parentSiblings = [...this.cache.values()].filter(
      (r) => r.parentSessionId === input.parentSessionId,
    );
    const batchRoleTaskKeys = new Set<string>();
    for (const [index, { assignment, resolved, name, declaredCapabilities, effectiveReadOnly }] of named.entries()) {
      const normTask = normalizeTaskAssignment(assignment);
      const roleLower = resolved.role.name.trim().toLowerCase();
      const batchKey = `${roleLower}\0${normTask}`;
      if (batchRoleTaskKeys.has(batchKey)) {
        throw batchFailure(
          index,
          name,
          `duplicate task for role "${resolved.role.name}" inside this batch.`,
        );
      }
      batchRoleTaskKeys.add(batchKey);

      const activeSameTask = parentSiblings.filter(
        (sib) =>
          sib.id !== input.supersedesAgentId &&
          ACTIVE_AGENT_STATUSES.has(sib.status) &&
          normalizeTaskAssignment(sib.assignment) === normTask,
      );
      if (activeSameTask.length > 0) {
        const formatInFlight = (list: readonly AgentRecord[]) =>
          list
            .map((a) => `${a.name} (${a.id}, ${a.role}, ${a.status})`)
            .join(", ");
        const sameRoleActive = activeSameTask.filter(
          (sib) => sib.role.trim().toLowerCase() === roleLower,
        );
        if (sameRoleActive.length > 0) {
          throw batchFailure(
            index,
            name,
            `the same task is already in progress under role "${resolved.role.name}": ${formatInFlight(sameRoleActive)}. Wait for it or message agent://${sameRoleActive[0]!.name} instead of dispatching a duplicate.`,
          );
        }
        warnings.push(
          `Another teammate is already working on the same task under a different role: ${formatInFlight(activeSameTask)}. Confirm this is an intentional role switch rather than duplicate work.`,
        );
      }

      if (effectiveReadOnly) {
        const demanded = detectReadOnlyBriefDemands(assignment);
        if (demanded.length > 0) {
          const capableCandidates = findCapableRoles(
            discoveredRoles,
            demanded,
            parentAgent ? parentRoleSpawns : undefined,
          );
          const capableList = formatCapableRoleCandidates(capableCandidates);
          warnings.push(
            `Role "${resolved.role.name}" (teammate "${name}") is read-only (no bash/shell and cannot write workspace files), but the brief appears to request [${demanded.join(", ")}]. If workspace writes or shell commands are required, dispatch a capable role instead (${capableList}) or declare capabilities: [${demanded.map((c) => JSON.stringify(c)).join(", ")}].`,
          );
        }
      }

      // Non-transient failure guard: block re-dispatching the exact same role + normalized
      // assignment when a prior attempt failed for capability / permission / task_failed.
      // Transient failures (`quota_model`, `timeout`) remain retryable as-is.
      const priorNonTransientFailure = parentSiblings.find(
        (sib) =>
          sib.status === "failed" &&
          sib.role.trim().toLowerCase() === roleLower &&
          normalizeTaskAssignment(sib.assignment) === normTask &&
          sib.failureReason !== undefined &&
          NON_TRANSIENT_FAILURE_REASONS.has(sib.failureReason),
      );
      if (priorNonTransientFailure) {
        const fr = priorNonTransientFailure.failureReason!;
        const extraRolesHint =
          fr === "capability"
            ? (() => {
                const requiredCaps =
                  declaredCapabilities && declaredCapabilities.length > 0
                    ? declaredCapabilities
                    : (["write"] as const);
                const capCandidates = findCapableRoles(
                  discoveredRoles,
                  requiredCaps,
                  parentAgent ? parentRoleSpawns : undefined,
                );
                return capCandidates.length > 0
                  ? ` Recommended capable roles: ${formatCapableRoleCandidates(capCandidates)}.`
                  : "";
              })()
            : "";
        const advice =
          fr === "capability"
            ? `Switch to a role with the required capabilities.${extraRolesHint}`
            : fr === "permission"
              ? "Switch roles or adjust the task/permissions before retrying."
              : "Add missing context, narrow the task brief, or switch roles before retrying.";
        throw batchFailure(
          index,
          name,
          `previous teammate "${priorNonTransientFailure.name}" (${priorNonTransientFailure.id}, role "${priorNonTransientFailure.role}") already failed on this exact task with non-transient failureReason="${fr}". Re-dispatching the same role and brief is blocked. ${advice}`,
        );
      }
    }

    // Phase 1c: cross-vendor verifier model.
    // Never skipped for review-class verifiers; checks ALL commit/change authors
    // (including coding teammates and lead commits) and falls back to available
    // catalog models when `team.verifier.models` is empty or same-vendor.
    const modelSvc = this.kernel.services.tryGet<{
      resolveModelTarget?: (ref: { readonly provider?: string; readonly id: string }) => Promise<string | undefined>;
      listModels?: (options?: {
        readonly runtimeId?: string;
        readonly includeUnavailable?: boolean;
      }) => Promise<
        readonly {
          readonly provider: string;
          readonly id: string;
          readonly ref?: string;
          readonly available?: boolean;
          readonly stale?: boolean;
        }[]
      >;
      isModelBlocked?: (provider: string, modelId: string) => boolean;
    }>("models");
    const effectiveCfg = this.kernel.services
      .tryGet<{
        getEffectiveConfig: (c?: string) => {
          team?: { verifier?: { models?: readonly string[] } };
          modelRoles?: Record<string, { readonly model?: string }>;
        };
      }>("config.layered")
      ?.getEffectiveConfig(cwd);
    const verifierModels = effectiveCfg?.team?.verifier?.models ?? [];
    const preferredRoleSpecs = new Set<string>(
      Object.values(effectiveCfg?.modelRoles ?? {})
        .map((entry) => (typeof entry?.model === "string" ? entry.model.trim() : ""))
        .filter((s) => s.includes("/")),
    );
    let cachedCatalogModels: string[] | undefined;
    const loadCatalogVerifierCandidates = async (): Promise<string[]> => {
      if (cachedCatalogModels) return cachedCatalogModels;
      if (!modelSvc?.listModels) {
        cachedCatalogModels = [];
        return cachedCatalogModels;
      }
      try {
        const listed = await modelSvc.listModels({
          includeUnavailable: false,
        });
        const seenSpecs = new Set<string>();
        const candidates: string[] = [];
        for (const m of listed) {
          if (m.available === false || m.stale === true) continue;
          if (modelSvc.isModelBlocked?.(m.provider, m.id) === true) continue;
          if (
            /\b(embed|embedding|rerank|reranker|tts|whisper|asr|moderation|dall-e|imagen|flux|stable-diffusion)\b/i.test(
              m.id,
            )
          ) {
            continue;
          }
          const spec = (m.ref || `${m.provider}/${m.id}`).trim();
          if (!spec || seenSpecs.has(spec)) continue;
          seenSpecs.add(spec);
          candidates.push(spec);
        }
        candidates.sort(
          (a, b) =>
            scoreCatalogVerifierCandidate(a, preferredRoleSpecs) -
            scoreCatalogVerifierCandidate(b, preferredRoleSpecs),
        );
        cachedCatalogModels = candidates;
      } catch {
        cachedCatalogModels = [];
      }
      return cachedCatalogModels;
    };

    const rootSessionId = this.resolveRootSessionId(input.parentSessionId);
    const finalModels: (ModelRef | undefined)[] = [];
    const finalModelSwitches: (AgentModelSwitchRecord | undefined)[] = [];
    for (const [index, { taskSpec, resolved, name }] of named.entries()) {
      let effectiveResolvedModel = resolved.model;
      let modelSwitch: AgentModelSwitchRecord | undefined;
      if (
        resolved.role.reviewsPeers === true &&
        taskSpec.readOnly !== true &&
        parent?.metadata?.readOnly !== true &&
        inferVerdictKindForRole(resolved.role.name) === "review"
      ) {
        const batchPeers: AuthorCandidateAgent[] = named
          .filter((_, peerIdx) => peerIdx !== index)
          .map((n) => {
            const peerModel = n.resolved.model ?? parent?.model;
            return {
              name: n.name,
              role: n.resolved.role.name,
              ...(peerModel ? { model: formatModelRefString(peerModel) } : {}),
              readOnly: n.effectiveReadOnly,
              reviewsPeers: n.resolved.role.reviewsPeers === true && n.taskSpec.readOnly !== true && parent?.metadata?.readOnly !== true,
            };
          });
        const sessionAgents = this.listAgents({ sessionId: rootSessionId });
        const authoredCommits = this.getAuthoredCommits(rootSessionId, { cwd });
        const leadModel =
          parent?.servedModel?.id.trim() ||
          (parent?.model ? formatModelRefString(parent.model) : undefined);

        const rawAuthors = collectSessionAuthorAttributions({
          authoredCommits,
          sessionAgents,
          batchPeers,
          reviewTargets: taskSpec.reviews,
          targetCwd: cwd,
          getRoleMeta: (roleName) => roleMetaByName.get(roleName.toLowerCase()),
          leadModel,
        });

        const candidateModel = resolved.model ?? parent?.model;
        const resolutionErrors: string[] = [];
        const resolvedCache = new Map<string, string | undefined>();
        const resolveGroupTarget = async (
          spec: string | ModelRef | undefined,
          quiet = false,
        ): Promise<string | undefined> => {
          if (!spec) return undefined;
          const label = typeof spec === "string" ? spec : formatModelRefString(spec);
          if (vendorOf(label)) return undefined;
          if (resolvedCache.has(label)) return resolvedCache.get(label);
          const ref = typeof spec === "string" ? parseModelStringToRef(spec) : spec;
          if (!ref) return undefined;
          if (!modelSvc?.resolveModelTarget) {
            if (!quiet) {
              resolutionErrors.push(
                `cannot resolve group ${label}: no model service can resolve routing groups`,
              );
            }
            resolvedCache.set(label, undefined);
            return undefined;
          }
          try {
            const target = await modelSvc.resolveModelTarget(ref);
            resolvedCache.set(label, target);
            return target;
          } catch (err) {
            if (!quiet) {
              resolutionErrors.push(
                `resolving group ${label} failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            resolvedCache.set(label, undefined);
            return undefined;
          }
        };

        const resolvedAuthors: CommitAuthorAttribution[] = [];
        for (const author of rawAuthors) {
          const resolvedModel = await resolveGroupTarget(author.servedModel);
          const vendor = author.vendor ?? vendorOf(resolvedModel ?? author.servedModel);
          resolvedAuthors.push({
            ...author,
            ...(resolvedModel ? { resolvedModel } : {}),
            ...(vendor ? { vendor } : {}),
          });
        }
        const candidateResolvedModel = await resolveGroupTarget(candidateModel);
        const verifierResolvedModels: Record<string, string | undefined> = {};
        for (const vm of verifierModels) {
          const trimmed = vm.trim();
          if (trimmed && !vendorOf(trimmed)) {
            verifierResolvedModels[trimmed] = await resolveGroupTarget(trimmed);
          }
        }

        const catalogModels = await loadCatalogVerifierCandidates();
        const catalogResolvedModels: Record<string, string | undefined> = {};
        for (const cm of catalogModels) {
          if (!vendorOf(cm)) {
            catalogResolvedModels[cm] = await resolveGroupTarget(cm, true);
          }
        }

        const pick = pickCrossVendorVerifierModel({
          authors: resolvedAuthors,
          ...(candidateModel ? { candidateModel } : {}),
          ...(candidateResolvedModel ? { candidateResolvedModel } : {}),
          verifierModels,
          verifierResolvedModels,
          catalogModels,
          catalogResolvedModels,
        });
        if (!pick.ok) {
          const detail =
            resolutionErrors.length > 0
              ? `\n模型解析详情：${resolutionErrors.join("；")}`
              : "";
          throw batchFailure(index, name, `${pick.error}${detail}`);
        }
        if (pick.fallback) {
          const detail =
            resolutionErrors.length > 0 ? ` Model resolution: ${resolutionErrors.join("; ")}.` : "";
          warnings.push(
            `No model from another vendor is available, so reviewer "${name}" runs on ${pick.modelString ?? "the default model"} (${pick.vendor ? `same vendor as an author: ${pick.vendor}` : "vendor not identified"}). Its verdict counts for merge; do not request lower_rigor or re-dispatch for this. Mention it in the delivery summary.${detail}`,
          );
        }
        if (pick.switched && pick.model) {
          effectiveResolvedModel = pick.model;
          const fromStr = candidateModel ? formatModelRefString(candidateModel) : undefined;
          const toStr = pick.modelString ?? formatModelRefString(pick.model);
          const toResolved =
            verifierResolvedModels[toStr] ?? catalogResolvedModels[toStr];
          const conflicts = groupAuthorConflictsByVendor(resolvedAuthors);
          modelSwitch = {
            ...(fromStr ? { from: fromStr } : {}),
            ...(candidateResolvedModel && candidateResolvedModel !== fromStr
              ? { fromResolved: candidateResolvedModel }
              : {}),
            to: toStr,
            ...(toResolved && toResolved !== toStr ? { toResolved } : {}),
            ...(pick.vendor ? { toVendor: pick.vendor } : {}),
            reason: "cross_vendor",
            conflicts,
            at: Date.now(),
          };
          const fromDesc = fromStr
            ? candidateResolvedModel && candidateResolvedModel !== fromStr
              ? `${fromStr}（解析为 ${candidateResolvedModel}）`
              : fromStr
            : "(未指定)";
          const toDesc =
            toResolved && toResolved !== toStr
              ? `${toStr}（解析为 ${toResolved}${pick.vendor ? `，厂商 ${pick.vendor}` : ""}）`
              : pick.vendor
                ? `${toStr}（厂商 ${pick.vendor}）`
                : toStr;
          const conflictDesc = formatVendorAuthorSummary(conflicts);
          warnings.push(
            `评审队员 "${name}" 的模型已按跨厂商规则自动更换：原模型 ${fromDesc} → 实际模型 ${toDesc}。原因：评审优先选用与作者不同厂商的模型，属正常规则、并非渠道故障，无需终止重派。冲突作者与厂商：${conflictDesc}。`,
          );
        }
      }
      finalModels.push(effectiveResolvedModel);
      finalModelSwitches.push(modelSwitch);
    }

    // Phase 2: persist and queue. Nothing below rejects a task.
    for (const [index, { taskSpec, assignment, resolved, name, effectiveReadOnly }] of named.entries()) {
      const effectiveResolvedModel = finalModels[index];
      const modelSwitch = finalModelSwitches[index];
      const roleTeamCfg = this.readTeamConfig(cwd, resolved.role.name);
      const effectivePermission = clampSubagentPermissionMode(
        taskSpec.permissionMode,
        parentPermission,
      );

      const id = `agent_${crypto.randomUUID().slice(0, 8)}`;
      const now = Date.now();
      const forcedReadOnly =
        taskSpec.readOnly === true || parent?.metadata?.readOnly === true;
      const canSpawn =
        !forcedReadOnly &&
        Boolean(
          resolved.role.spawns &&
            (resolved.role.spawns === "*" || resolved.role.spawns.length > 0),
        ) &&
        nextDepth < roleTeamCfg.maxDepth;

      // Auto-isolate writable roles by default when team mode is active (regardless of
      // `strictMainCheckout` or external worktree mentions), or when `strictMainCheckout`
      // protects a main checkout in non-team mode, unless `isolated: false` was passed.
      const autoIsolated = shouldAutoIsolateDispatch({
        cwd,
        readOnly: effectiveReadOnly,
        ...(taskSpec.isolated !== undefined ? { isolated: taskSpec.isolated } : {}),
        teamModeOn: teamModeOnForSpawn,
        ...(this.configStore ? { configStore: this.configStore } : {}),
        taskText: assignment,
        ...(input.context ? { contextText: input.context } : {}),
      });
      const effectiveSpec: SpawnTaskSpec = autoIsolated
        ? { ...taskSpec, isolated: true }
        : taskSpec;

      const reviewsPeers = !forcedReadOnly && resolved.role.reviewsPeers === true;

      const pendingSpecObj: PendingSpawnSpec = {
        spec: effectiveSpec,
        ...(autoIsolated ? { autoIsolated: true } : {}),
        cwd,
        ...(input.context ? { context: input.context } : {}),
        roleBody: resolved.role.body,
        readOnly: effectiveReadOnly,
        ...(reviewsPeers ? { reviewsPeers: true } : {}),
        blocking: resolved.role.blocking,
        askUser: resolved.role.askUser === true,
        canSpawn,
        ...(canSpawn && resolved.role.spawns !== undefined ? { spawns: resolved.role.spawns } : {}),
        ...(effectiveResolvedModel ? { model: effectiveResolvedModel } : {}),
        ...(resolved.modelRoleKey ? { modelRole: resolved.modelRoleKey } : {}),
        ...(resolved.modelLabel ? { modelLabel: resolved.modelLabel } : {}),
        ...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
        ...(resolved.allowedTools ? { allowedTools: resolved.allowedTools } : {}),
        ...(resolved.role.autoloadSkills ? { autoloadSkills: resolved.role.autoloadSkills } : {}),
        permissionMode: effectivePermission,
        ...(taskSpec.permissionMode ? { permissionCeiling: taskSpec.permissionMode } : {}),
        ...(resolved.outputSchema ? { outputSchema: resolved.outputSchema } : {}),
      };

      const inheritedThreadId =
        input.supersedesAgentId && input.tasks.length === 1
          ? this.findAgent(input.supersedesAgentId, input.parentSessionId)?.threadId
          : undefined;
      const explicitThreadId = taskSpec.thread?.trim() || inheritedThreadId;

      const record: PersistedAgentRecord = {
        id,
        name,
        parentSessionId: input.parentSessionId,
        ...(explicitThreadId ? { threadId: explicitThreadId } : {}),
        role: resolved.role.name,
        ...(effectiveResolvedModel ? { model: formatModelRefString(effectiveResolvedModel) } : {}),
        ...(modelSwitch ? { modelSwitch } : {}),
        ...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
        status: "queued",
        assignment,
        ...(input.context ? { context: input.context } : {}),
        ...(taskSpec.solutionSpace ? { solutionSpace: taskSpec.solutionSpace } : {}),
        ...(taskSpec.reviews && taskSpec.reviews.length > 0
          ? { reviews: [...taskSpec.reviews] }
          : {}),
        ...(resolved.outputSchema ? { outputSchema: resolved.outputSchema } : {}),
        pendingSpec: pendingSpecObj as unknown as Readonly<Record<string, unknown>>,
        requestCount: 0,
        ...(roleTeamCfg.agentSoftRequestBudget !== undefined
          ? { requestBudget: roleTeamCfg.agentSoftRequestBudget }
          : {}),
        tokens: 0,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: now,
        lastActivityAt: now,
        lastActivity: autoIsolated ? AUTO_ISOLATED_QUEUED_ACTIVITY : "Queued",
        depth: nextDepth,
      };

      this.pendingSpecs.set(id, pendingSpecObj);

      await (
        this.sessions as unknown as {
          persistSessionChain?: (
            sessionId: string,
            options?: { readonly markHasAgents?: boolean },
          ) => Promise<void>;
        }
      ).persistSessionChain?.(input.parentSessionId, { markHasAgents: true });
      await this.persist(record, true);
      void (
        teamModeSvc as {
          appendDispatchBrief?: (
            sessionId: string,
            entry: { agent: string; role: string; brief: string; at?: number },
          ) => Promise<void>;
        } | undefined
      )
        ?.appendDispatchBrief?.(rootSessionIdForSpawn, {
          agent: name,
          role: resolved.role.name,
          brief: assignment,
          at: now,
        })
        ?.catch(() => {});
      this.queueOrder.push(id);
      this.schedulerState.queuedAtByAgentId[id] = now;
      created.push(record);
      if (autoIsolated) autoIsolatedAgentIds.push(id);
      if (resolved.role.blocking) {
        blockingIds.push(id);
        this.blockingAgentIds.add(id);
      }
    }

    await this.persistSchedulerState();
    await this.promoteQueuedAgents(cwd);

    if (input.supersedesAgentId) {
      const prev = this.findAgent(input.supersedesAgentId, input.parentSessionId);
      if (prev) {
        const now = Date.now();
        const replacement = created[0];
        if (prev.childSessionId && !ACTIVE_AGENT_STATUSES.has(prev.status)) {
          await this.sessions.releaseRuntimeSession(prev.childSessionId).catch(() => {});
        }
        const shouldDismiss =
          !ACTIVE_AGENT_STATUSES.has(prev.status) &&
          !prev.dismissedAt &&
          !this.hasPendingIsolationReview(prev);
        const shouldMarkTakeover = Boolean(replacement && !prev.takenOverBy);
        if (shouldDismiss || shouldMarkTakeover) {
          await this.persist(
            {
              ...prev,
              ...(shouldDismiss ? { dismissedAt: now } : {}),
              ...(shouldMarkTakeover && replacement
                ? { takenOverBy: replacement.id, takenOverAt: replacement.startedAt }
                : {}),
            },
            true,
          );
        }
      }
    } else if (created.length > 0) {
      // Auto-supersede prior terminal/aborted siblings matched by threadId, normalized task
      // (including role switches, e.g. reviewer -> coder), or same-role retry base name.
      const createdIds = new Set(created.map((c) => c.id));
      const parentSiblingIds = this.parentSessionIndex.get(input.parentSessionId);
      const priorCandidates: AgentRecord[] = [];
      if (parentSiblingIds) {
        for (const sid of parentSiblingIds) {
          if (createdIds.has(sid)) continue;
          const prev = this.cache.get(sid);
          if (
            prev &&
            (prev.status === "failed" ||
              prev.status === "aborted" ||
              prev.status === "killed" ||
              prev.status === "expired")
          ) {
            priorCandidates.push(prev);
          }
        }
      }
      if (priorCandidates.length > 0) {
        const now = Date.now();
        for (const prev of priorCandidates) {
          const prevNorm = normalizeTaskAssignment(prev.assignment);
          const replacement = created.find(
            (next) =>
              (Boolean(prev.threadId) &&
                Boolean(next.threadId) &&
                prev.threadId === next.threadId) ||
              normalizeTaskAssignment(next.assignment) === prevNorm ||
              (next.role === prev.role &&
                isLikelyReplacementAgentName(prev.name, next.name)),
          );
          if (!replacement) continue;
          if (prev.threadId && !replacement.threadId) {
            const latestNext = this.cache.get(replacement.id) ?? replacement;
            if (!latestNext.threadId) {
              await this.persist(
                { ...latestNext, threadId: prev.threadId },
                true,
              );
            }
          }
          const shouldDismiss =
            prev.status === "failed" &&
            !prev.dismissedAt &&
            !this.hasPendingIsolationReview(prev);
          if (shouldDismiss && prev.childSessionId) {
            await this.sessions
              .releaseRuntimeSession(prev.childSessionId)
              .catch(() => {});
          }
          const shouldMarkTakeover = !prev.takenOverBy;
          if (shouldDismiss || shouldMarkTakeover) {
            await this.persist(
              {
                ...prev,
                ...(shouldDismiss ? { dismissedAt: now } : {}),
                ...(shouldMarkTakeover
                  ? { takenOverBy: replacement.id, takenOverAt: replacement.startedAt }
                  : {}),
              },
              true,
            );
          }
        }
      }
    }

    // If any spawned role has `blocking: true`, wait until those agents settle
    // with abort signal & timeout protection so synchronous `task` never deadlocks.
    if (blockingIds.length > 0) {
      const timeoutSec =
        input.blockingTimeoutSec && input.blockingTimeoutSec > 0
          ? input.blockingTimeoutSec
          : baseTeamCfg.waitTimeoutSec;
      const timeoutMs = Math.max(1000, Math.round(timeoutSec * 1000));
      try {
        await Promise.all(
          blockingIds.map((id) =>
            this.awaitAgentSettled(id, {
              signal: input.signal,
              timeoutMs,
              stopOnCancel: true,
            }),
          ),
        );
      } finally {
        for (const id of blockingIds) {
          this.blockingAgentIds.delete(id);
        }
      }
    }

    return {
      batchId,
      agents: created.map((c) => this.cache.get(c.id) ?? c),
      ...(autoIsolatedAgentIds.length > 0 ? { autoIsolatedAgentIds } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  private awaitAgentSettled(
    agentId: string,
    options?: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly stopOnCancel?: boolean;
    },
  ): Promise<AgentRecord> {
    const current = this.cache.get(agentId);
    if (!current || !ACTIVE_AGENT_STATUSES.has(current.status)) {
      return Promise.resolve(current!);
    }
    const st = this.ensureTurnState(agentId);
    return new Promise<AgentRecord>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        options?.signal?.removeEventListener("abort", onAbort);
        st.pendingWaiters.delete(onSettle);
      };

      const onSettle = (rec: AgentRecord) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(rec);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (options?.stopOnCancel) {
          void this.stop(agentId, {
            by: "system",
            trigger: "blocking_cancel",
            reason: "等待同步队员时被取消，系统自动停止",
          }).catch(() => {});
        }
        reject(new Error(`Blocking subagent "${agentId}" wait was aborted.`));
      };

      if (options?.signal?.aborted) {
        onAbort();
        return;
      }

      options?.signal?.addEventListener("abort", onAbort, { once: true });

      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          if (options?.stopOnCancel) {
            void this.stop(agentId, {
              by: "system",
              trigger: "blocking_timeout",
              reason: "等待超时，系统自动停止",
            }).catch(() => {});
          }
          reject(
            new Error(
              `Blocking subagent "${agentId}" timed out after ${Math.round(options.timeoutMs! / 1000)}s.`,
            ),
          );
        }, options.timeoutMs);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }

      st.pendingWaiters.add(onSettle);
    });
  }

  private async handleConcurrencyLimitChanged(cwdHint?: string): Promise<void> {
    await this.promoteQueuedAgents(cwdHint);
    this.emitQueueUpdatesIfChanged(true);
  }

  private async promoteQueuedAgents(cwdHint?: string): Promise<void> {
    if (
      this.shuttingDown ||
      // Upgrade drain: queued teammates & held approvals start on the new Core.
      this.sessions.isDraining()
    ) {
      return;
    }
    // Purge stale/non-queued entries up front in a single linear pass.
    let orderChanged = false;
    let writeIdx = 0;
    for (let i = 0; i < this.queueOrder.length; i++) {
      const id = this.queueOrder[i]!;
      const rec = this.cache.get(id);
      if (rec?.status === "queued" && !this.startingAgentIds.has(id)) {
        this.queueOrder[writeIdx++] = id;
      } else {
        orderChanged = true;
      }
    }
    if (writeIdx !== this.queueOrder.length) {
      this.queueOrder.length = writeIdx;
    }
    if (this.queueOrder.length === 0 && this.heldApprovals.size === 0) {
      if (orderChanged) {
        await this.persistSchedulerState();
      }
      return;
    }

    const startBatch: Array<
      | { readonly kind: "resume"; readonly held: HeldApprovalRecord }
      | { readonly kind: "spawn"; readonly rec: AgentRecord }
    > = [];
    const prevFullSince = this.schedulerState.fullSince;
    const prevProjectFullSince = { ...this.schedulerState.projectFullSince };
    let fairChanged = orderChanged;

    // Build ONE snapshot per pass and update occupancy + remaining candidates
    // in place synchronously before any `await` (avoids O(N²) rebuilds with ~100 teammates).
    const baseSnapshot = this.buildSchedulerSnapshot(cwdHint);
    let workingTotalInUse = baseSnapshot.totalInUse;
    const workingProjectInUse = new Map(baseSnapshot.projectInUse);
    let workingCandidates = [...baseSnapshot.candidates];
    const pickedQueuedIds = new Set<string>();

    while (workingCandidates.length > 0) {
      const chosen = selectNextCandidate({
        globalCap: baseSnapshot.globalCap,
        totalInUse: workingTotalInUse,
        projectInUse: workingProjectInUse,
        holders: baseSnapshot.holders,
        candidates: workingCandidates,
        fairState: this.schedulerState,
      });
      if (!chosen) break;

      if (chosen.isResumer) {
        const held = this.heldApprovals.get(chosen.agentId);
        if (!held || held.state === "dispatching") {
          break;
        }
        this.startingAgentIds.add(chosen.agentId);
        workingTotalInUse += 1;
        workingProjectInUse.set(
          chosen.projectKey,
          (workingProjectInUse.get(chosen.projectKey) ?? 0) + 1,
        );
        workingCandidates = workingCandidates.filter(
          (c) => c.agentId !== chosen.agentId,
        );
        startBatch.push({ kind: "resume", held });
        continue;
      }

      const rec = this.cache.get(chosen.agentId);
      if (!rec || rec.status !== "queued") {
        break;
      }
      pickedQueuedIds.add(rec.id);
      delete this.schedulerState.queuedAtByAgentId[rec.id];
      this.startingAgentIds.add(rec.id);
      advanceFairState(this.schedulerState, chosen);
      fairChanged = true;
      workingTotalInUse += 1;
      workingProjectInUse.set(
        chosen.projectKey,
        (workingProjectInUse.get(chosen.projectKey) ?? 0) + 1,
      );
      workingCandidates = workingCandidates.filter(
        (c) => c.agentId !== chosen.agentId,
      );
      startBatch.push({ kind: "spawn", rec });
    }

    if (pickedQueuedIds.size > 0) {
      let nextLen = 0;
      for (let i = 0; i < this.queueOrder.length; i++) {
        const id = this.queueOrder[i]!;
        if (!pickedQueuedIds.has(id)) {
          this.queueOrder[nextLen++] = id;
        }
      }
      this.queueOrder.length = nextLen;
    }

    // Recompute continuous-full timestamps once after reserving this batch.
    reconcileFullSinceTimestamps(this.schedulerState, {
      now: Date.now(),
      globalCap: baseSnapshot.globalCap,
      totalInUse: workingTotalInUse,
      projectInUse: workingProjectInUse,
      projectCaps: baseSnapshot.projectCaps,
    });
    if (
      prevFullSince !== this.schedulerState.fullSince ||
      JSON.stringify(prevProjectFullSince) !==
        JSON.stringify(this.schedulerState.projectFullSince)
    ) {
      fairChanged = true;
    }

    if (fairChanged) {
      await this.persistSchedulerState();
    }

    if (startBatch.length === 0) {
      this.emitQueueUpdatesIfChanged();
      return;
    }

    this.emitQueueUpdatesIfChanged();

    await Promise.allSettled(
      startBatch.map(async (item) => {
        if (item.kind === "resume") {
          try {
            await this.deliverHeldApproval(item.held);
          } finally {
            this.startingAgentIds.delete(item.held.agentId);
          }
          return;
        }
        try {
          await this.runWithStartHandshakeSlot(() =>
            this.startQueuedAgent(item.rec),
          );
        } finally {
          this.startingAgentIds.delete(item.rec.id);
        }
      }),
    );

    this.emitQueueUpdatesIfChanged();
  }

  private async runWithStartHandshakeSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeStartHandshakes >= MAX_CONCURRENT_START_HANDSHAKES) {
      await new Promise<void>((resolve) => {
        this.startHandshakeQueue.push(resolve);
      });
    }
    if (this.shuttingDown) {
      return undefined as T;
    }
    this.activeStartHandshakes++;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.shuttingDown) {
        return undefined as T;
      }
      return await fn();
    } finally {
      this.activeStartHandshakes--;
      const next = this.startHandshakeQueue.shift();
      if (next) next();
    }
  }

  private async startQueuedAgent(record: AgentRecord): Promise<void> {
    const initial = this.cache.get(record.id);
    if (initial?.status !== "queued") {
      return;
    }
    let pending = this.pendingSpecs.get(record.id);
    if (!pending) {
      const persistedSpec = (record as PersistedAgentRecord).pendingSpec;
      if (persistedSpec && typeof persistedSpec === "object") {
        pending = persistedSpec as unknown as PendingSpawnSpec;
        this.pendingSpecs.set(record.id, pending);
      }
    }
    const parent = this.sessions.getSession(record.parentSessionId);
    const cwd =
      pending?.cwd ??
      this.sessions.ensureValidCwd(record.parentSessionId) ??
      parent?.cwd ??
      process.cwd();
    const runtimeId = parent?.runtimeId;

    // If recovered from SQLite after Core restart while queued without persisted spec, re-resolve role metadata
    if (!pending) {
      try {
        const resolved = await this.roles.resolveForDispatch({
          roleName: record.role,
          cwd,
          parentModel: parent?.model,
          ...(record.outputSchema ? { outputSchemaOverride: record.outputSchema } : {}),
        });
        const roleTeamCfg = this.readTeamConfig(cwd, resolved.role.name);
        const parentReadOnly = parent?.metadata?.readOnly === true;
        const recoveredReadOnly = resolved.role.readOnly || parentReadOnly;
        const recoveredCanSpawn =
          !parentReadOnly &&
          Boolean(
            resolved.role.spawns &&
              (resolved.role.spawns === "*" || resolved.role.spawns.length > 0),
          ) &&
          record.depth < roleTeamCfg.maxDepth;
        pending = {
          spec: {
            agent: record.role,
            name: record.name,
            task: record.assignment,
            ...(record.solutionSpace ? { solutionSpace: record.solutionSpace } : {}),
          },
          cwd,
          ...(record.context ? { context: record.context } : {}),
          roleBody: resolved.role.body,
          readOnly: recoveredReadOnly,
          ...(!parentReadOnly && resolved.role.reviewsPeers === true ? { reviewsPeers: true } : {}),
          blocking: resolved.role.blocking,
          askUser: resolved.role.askUser === true,
          canSpawn: recoveredCanSpawn,
          ...(recoveredCanSpawn && resolved.role.spawns !== undefined
            ? { spawns: resolved.role.spawns }
            : {}),
          ...(resolved.model ? { model: resolved.model } : {}),
          ...(resolved.modelLabel ? { modelLabel: resolved.modelLabel } : {}),
          ...(resolved.modelRoleKey ? { modelRole: resolved.modelRoleKey } : {}),
          ...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
          ...(resolved.allowedTools ? { allowedTools: resolved.allowedTools } : {}),
          ...(resolved.role.autoloadSkills ? { autoloadSkills: resolved.role.autoloadSkills } : {}),
          permissionMode: parent?.permissionMode ?? "default",
          ...(resolved.outputSchema ? { outputSchema: resolved.outputSchema } : {}),
        };
        this.pendingSpecs.set(record.id, pending);
      } catch {
        // Proceed with basic defaults if role file disappeared
      }
    }

    const roleTeamCfg = this.readTeamConfig(cwd, record.role);

    // T8: Create isolated git worktree when `isolated: true`
    let effectiveCwd = cwd;
    let activeRecord = record;
    if (pending?.spec.isolated === true) {
      const git = this.kernel.services.tryGet<GitService>("git");
      if (!git) {
        const failed: AgentRecord = {
          ...record,
          status: "failed",
          error: "GitService is unavailable; cannot create isolated worktree.",
          endedAt: Date.now(),
          lastActivityAt: Date.now(),
          lastActivity: "Failed: git service unavailable",
        };
        await this.persist(failed, true);
        this.notifyWaiters(failed);
        await this.flushDeferredAuthorsForReviewer(failed);
        await this.deliverResultToParent(failed);
        await this.promoteQueuedAgents(cwd);
        this.scheduleSilenceWatchForParent(failed.parentSessionId);
        return;
      }
      try {
        const createdIso = await createAgentWorktree({
          git,
          cwd,
          agentId: record.id,
          agentName: record.name,
          isolationRoot: roleTeamCfg.isolationRoot,
          applyPolicy: roleTeamCfg.isolationApply,
        });
        const isolation = pending?.autoIsolated
          ? { ...createdIso, autoIsolated: true }
          : createdIso;
        effectiveCwd = isolation.worktreePath;
        this.sessions.registerWriteRoot(activeRecord.parentSessionId, effectiveCwd);
        activeRecord = {
          ...record,
          isolation: isolation as unknown as Readonly<Record<string, unknown>>,
          lastActivityAt: Date.now(),
          lastActivity: pending?.autoIsolated
            ? `Prepared isolated worktree (${isolation.branch}; auto-isolated)`
            : `Prepared isolated worktree (${isolation.branch})`,
        };
        await this.persist(activeRecord, true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const failed: AgentRecord = {
          ...record,
          status: "failed",
          error: msg,
          endedAt: Date.now(),
          lastActivityAt: Date.now(),
          lastActivity: `Isolation failed: ${msg.slice(0, 70)}`,
        };
        await this.persist(failed, true);
        this.notifyWaiters(failed);
        await this.flushDeferredAuthorsForReviewer(failed);
        await this.deliverResultToParent(failed);
        await this.promoteQueuedAgents(cwd);
        this.scheduleSilenceWatchForParent(failed.parentSessionId);
        return;
      }
    }

    // Gather active sibling peers directly from in-memory index (avoids O(N^2) queue/FS work per start)
    const peers: Array<{ readonly id: string; readonly name: string; readonly role: string }> = [];
    const siblingIds = this.parentSessionIndex.get(activeRecord.parentSessionId);
    if (siblingIds) {
      for (const id of siblingIds) {
        if (id === activeRecord.id) continue;
        const a = this.cache.get(id);
        if (a && !TERMINAL_AGENT_STATUSES.has(a.status)) {
          peers.push({ id: a.id, name: a.name, role: a.role });
        }
      }
    }

    const contextFiles = discoverAgentsMdFiles(effectiveCwd).map((f) => ({
      path: f.path,
      content: f.content,
    }));

    const autoloadSkillContents = await this.loadAutoloadSkillContents(
      effectiveCwd,
      pending?.autoloadSkills,
    );
    const prompts = this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
    const collaborationHeader = prompts?.show("team.subagent", effectiveCwd).content;
    const promptLang = prompts?.resolveLanguage();

    const READ_ONLY_STRIPPED_BUILTINS = new Set([
      "bash",
      "write",
      "edit",
      "ast_edit",
      "eval",
      "debug",
      "browser",
    ]);
    const effectiveAllowedTools = pending?.allowedTools
      ? pending.readOnly &&
        pending.reviewsPeers &&
        !pending.allowedTools.includes("write")
        ? [...pending.allowedTools, "write"]
        : pending.allowedTools
      : undefined;

    const promptAllowedTools =
      pending?.readOnly && effectiveAllowedTools
        ? effectiveAllowedTools.filter(
            (t) =>
              !READ_ONLY_STRIPPED_BUILTINS.has(t) ||
              (t === "write" && pending.reviewsPeers),
          )
        : effectiveAllowedTools;

    const subagentAvailableTools =
      pending?.readOnly || promptAllowedTools
        ? Array.from(
            new Set([
              ...(promptAllowedTools ?? READ_ONLY_TOOL_NAMES),
              "yield",
              ...(pending?.readOnly && pending?.reviewsPeers ? ["write"] : []),
              ...(pending?.canSpawn ? ["task"] : []),
              ...(pending?.askUser ? ["ask"] : []),
            ]),
          )
        : undefined;

    // Keep the subagent systemPrompt strictly role-static (no per-instance agentName,
    // peers, sharedContext, solutionSpace, or outputSchema) so concurrent/sequential
    // subagents of the same role in the same workspace share 100% of their prefix cache.
    const systemPrompt = assembleSubagentSystemPrompt({
      roleName: activeRecord.role,
      roleBody: pending?.roleBody,
      cwd: effectiveCwd,
      readOnly: pending?.readOnly,
      ...(promptLang ? { lang: promptLang } : {}),
      ...(subagentAvailableTools ? { availableTools: subagentAvailableTools } : {}),
      contextFiles,
      ...(autoloadSkillContents.length > 0 ? { autoloadSkillContents } : {}),
      ...(collaborationHeader ? { collaborationHeader } : {}),
      ...(roleTeamCfg.replyMaxChars !== undefined
        ? { deliveryBudgetChars: roleTeamCfg.replyMaxChars }
        : {}),
    });

    const effectiveModelRef = pending?.model ?? parent?.model;
    const prewarmedContextWindow = await this.resolveModelContextWindow(effectiveModelRef);
    let compactionThresholdPercent: number | undefined;
    if (roleTeamCfg.agentCompactionThreshold !== undefined) {
      if (roleTeamCfg.agentCompactionThreshold > 100) {
        compactionThresholdPercent = Math.min(
          95,
          Math.max(
            50,
            Math.round(
              (roleTeamCfg.agentCompactionThreshold / prewarmedContextWindow) * 100,
            ),
          ),
        );
      } else {
        compactionThresholdPercent = roleTeamCfg.agentCompactionThreshold;
      }
    }

    try {
      const isAutoIso =
        isAgentIsolationInfo(activeRecord.isolation) &&
        activeRecord.isolation.autoIsolated === true;
      if ((!activeRecord.isolation || isAutoIso) && pending?.readOnly !== true) {
        const baseLookupDir = parent?.cwd ?? cwd;
        const refExtWt =
          resolveReferencedExternalLinkedWorktree(activeRecord.assignment, baseLookupDir) ??
          resolveReferencedExternalLinkedWorktree(activeRecord.context, baseLookupDir);
        const targetDiffCwd = activeRecord.isolation ? refExtWt : (refExtWt ?? effectiveCwd);
        if (targetDiffCwd) {
          const stForBaseline = this.ensureTurnState(activeRecord.id);
          if (!stForBaseline.checkoutBaseline) {
            stForBaseline.checkoutBaseline =
              await captureCheckoutDiffBaseline(targetDiffCwd).catch(() => undefined);
          }
        }
      }
      const inheritedWriteRoots = this.sessions.getAllowedWriteRoots(
        activeRecord.parentSessionId,
      );
      let inheritedUntrustedOrigin = false;
      {
        const seenAncestors = new Set<string>();
        let curSess = parent;
        while (curSess && !seenAncestors.has(curSess.id)) {
          seenAncestors.add(curSess.id);
          if (curSess.metadata?.untrustedOrigin === true) {
            inheritedUntrustedOrigin = true;
            break;
          }
          curSess = curSess.parentSessionId
            ? this.sessions.getSession(curSess.parentSessionId)
            : undefined;
        }
      }
      const staticPromptCwd = activeRecord.isolation
        ? [
            parent?.projectCwd,
            parent?.worktree?.repoRoot,
            parent?.cwd,
            cwd,
          ]
            .find((p): p is string => typeof p === "string" && p.trim().length > 0)
            ?.trim()
        : effectiveCwd.trim() || undefined;
      const modelSvcForRuntime = this.kernel.services.tryGet<{
        resolveRuntimeIdForModel?: (
          model: { readonly provider?: string; readonly id: string },
          preferredRuntimeId?: string,
        ) => string | undefined;
        resolveExecutionPlan?: (
          model: { readonly provider?: string; readonly id: string },
          options?: { readonly preferredRuntimeId?: string },
        ) => Promise<{
          readonly target: { readonly provider?: string; readonly id: string };
          readonly runtimeId?: string;
        }>;
      }>("models");
      const childPlan =
        effectiveModelRef && modelSvcForRuntime?.resolveExecutionPlan
          ? await modelSvcForRuntime
              .resolveExecutionPlan(effectiveModelRef, {
                preferredRuntimeId: runtimeId,
              })
              .catch(() => undefined)
          : undefined;
      const childRuntimeId =
        childPlan?.runtimeId ??
        (effectiveModelRef
          ? modelSvcForRuntime?.resolveRuntimeIdForModel?.(
              effectiveModelRef,
              runtimeId,
            )
          : undefined) ??
        runtimeId;
      const child = await this.sessions.createSession({
        cwd: effectiveCwd,
        ...(inheritedWriteRoots.length > 0
          ? { allowedWriteRoots: inheritedWriteRoots }
          : {}),
        // AGENTS.md and role-declared autoloadSkills are already embedded into
        // `systemPrompt` above; avoid injecting unsolicited global skill catalogs.
        contextFiles: [],
        skills: [],
        ...(childRuntimeId ? { runtimeId: childRuntimeId } : {}),
        ...(effectiveModelRef ? { model: effectiveModelRef } : {}),
        ...(pending?.modelRole ? { modelRole: pending.modelRole } : {}),
        ...(pending?.thinkingLevel
          ? { thinkingLevel: pending.thinkingLevel as import("@mira/runtime-api").ThinkingLevel }
          : {}),
        permissionMode: pending?.permissionMode ?? parent?.permissionMode ?? "default",
        ...(compactionThresholdPercent !== undefined
          ? {
              compaction: {
                enabled: true,
                thresholdPercent: compactionThresholdPercent,
                keepRecentTokens: 16_000,
              },
            }
          : {}),
        systemPrompt,
        metadata: {
          parentSessionId: activeRecord.parentSessionId,
          agentId: activeRecord.id,
          agentName: activeRecord.name,
          role: activeRecord.role,
          isSubagent: true,
          readOnly: pending?.readOnly === true,
          reviewsPeers: pending?.reviewsPeers === true,
          blocking: pending?.blocking === true,
          canSpawn: pending?.canSpawn === true,
          askUser: pending?.askUser === true,
          ...(inheritedUntrustedOrigin ? { untrustedOrigin: true } : {}),
          ...(effectiveAllowedTools ? { allowedTools: effectiveAllowedTools } : {}),
          ...(pending?.permissionCeiling ? { permissionCeiling: pending.permissionCeiling } : {}),
          ...(activeRecord.isolation ? { isolatedWorktree: effectiveCwd } : {}),
          ...(staticPromptCwd ? { promptCwd: staticPromptCwd } : {}),
          depth: activeRecord.depth,
        },
      });

      const latestAfterCreate = this.cache.get(activeRecord.id);
      if (
        !latestAfterCreate ||
        latestAfterCreate.status === "aborted" ||
        TERMINAL_AGENT_STATUSES.has(latestAfterCreate.status)
      ) {
        await this.sessions.releaseRuntimeSession(child.id).catch(() => {});
        if (latestAfterCreate?.status === "killed") {
          await this.cleanupIsolatedWorktree(activeRecord);
        }
        return;
      }

      this.pendingSpecs.delete(activeRecord.id);
      const { pendingSpec: _clearedSpec, ...cleanRecord } =
        activeRecord as PersistedAgentRecord;
      const updated: PersistedAgentRecord = {
        ...cleanRecord,
        childSessionId: child.id,
        status: "running",
        lastActivityAt: Date.now(),
        lastActivity: "Starting task",
      };
      await this.persist(updated, true);
      const displayPrompt = activeRecord.assignment.trim();
      const isolatedWorktreeCwd =
        parent?.cwd && path.resolve(effectiveCwd) !== path.resolve(parent.cwd)
          ? effectiveCwd
          : undefined;
      const runtimePrompt = formatSubagentAssignmentPrompt({
        assignment: activeRecord.assignment,
        agentName: activeRecord.name,
        ...(isolatedWorktreeCwd ? { workingDirectory: isolatedWorktreeCwd } : {}),
        ...(peers.length > 0 ? { peers } : {}),
        sharedContext: activeRecord.context,
        solutionSpace: activeRecord.solutionSpace,
        outputSchema: activeRecord.outputSchema,
        ...(pending?.reviewsPeers === true ? { reviewsPeers: true } : {}),
      });
      const visibleText = displayPrompt || runtimePrompt;
      this.runAgentTurn(
        updated.id,
        visibleText,
        runtimePrompt !== visibleText ? runtimePrompt : undefined,
      );
    } catch (err) {
      await this.cleanupIsolatedWorktree(activeRecord);
      this.pendingSpecs.delete(record.id);
      const { pendingSpec: _clearedSpec, ...cleanRecord } =
        record as PersistedAgentRecord;
      const msg = err instanceof Error ? err.message : String(err);
      const failed: PersistedAgentRecord = {
        ...cleanRecord,
        status: "failed",
        error: msg,
        endedAt: Date.now(),
        lastActivityAt: Date.now(),
        lastActivity: `Failed: ${msg.slice(0, 80)}`,
      };
      await this.persist(failed, true);
      this.notifyWaiters(failed);
      await this.flushDeferredAuthorsForReviewer(failed);
      await this.deliverResultToParent(failed);
      await this.promoteQueuedAgents(cwd);
      this.scheduleSilenceWatchForParent(failed.parentSessionId);
    }
  }

  private runAgentTurn(
    agentId: string,
    promptText: string,
    runtimeText?: string,
    notice?: { readonly source: "system"; readonly noticeKind: SystemNoticeKind },
  ): void {
    const rec = this.cache.get(agentId);
    if (!rec?.childSessionId) return;
    const childSessionId = rec.childSessionId;
    const st = this.ensureTurnState(agentId);
    const mySeq = ++st.turnSeq;
    st.textOut = "";
    st.yieldReceived = false;
    st.yieldError = undefined;
    st.yieldFailureReason = undefined;
    st.yieldData = undefined;
    st.verdict = undefined;
    st.dispatchedDirectFix = false;
    st.lastTurnEndReason = undefined;
    st.lastTurnEndError = undefined;
    st.lastTurnEndFailureReason = undefined;
    st.yieldRemindersSent = 0;
    st.schemaRetries = 0;
    st.isRestartResume = notice?.noticeKind === "restart-resume";
    st.sawRuntimeProgress = false;

    void this.monitorTurnLifecycle(
      agentId,
      mySeq,
      this.promptChildWhenAvailable(
        agentId,
        mySeq,
        childSessionId,
        promptText,
        runtimeText || notice ? { ...(runtimeText ? { runtimeText } : {}), ...notice } : undefined,
      ).then(() => undefined),
    );
  }

  /**
   * True while this child session's subagent turn is still being settled by AgentService
   * (monitor awaiting the turn, steer hand-off, queued post-turn prompts). The session is
   * already idle at that point, but an inbox turn started now would race the follow-up /
   * yield reminder into SESSION_BUSY and wipe the yielded result.
   */
  isChildTurnPending(childSessionId: string): boolean {
    const rec = this.getByChildSessionId(childSessionId);
    if (!rec || rec.status !== "running") return false;
    const st = this.turnState.get(rec.id);
    if (!st) return false;
    return st.activeMonitors > 0 || st.steeringInFlight || st.postTurnQueue.length > 0;
  }

  /**
   * Prompts the child session, waiting out any turn it is already running (user follow-up,
   * inbox delivery, rate-limit continuation) instead of failing with SESSION_BUSY.
   * Resolves false without prompting once the turn was superseded (`turnSeq` moved on),
   * the agent ended, or Core is shutting down.
   */
  private async promptChildWhenAvailable(
    agentId: string,
    expectedSeq: number,
    childSessionId: string,
    text: string,
    options?: PromptTurnOptions,
  ): Promise<boolean> {
    const superseded = (): boolean => {
      if (this.shuttingDown || this.ensureTurnState(agentId).turnSeq !== expectedSeq) {
        return true;
      }
      const rec = this.cache.get(agentId);
      return !rec || TERMINAL_AGENT_STATUSES.has(rec.status) || rec.status === "aborted";
    };
    for (;;) {
      if (superseded()) return false;
      const sess = this.sessions.getSession(childSessionId);
      if (!sess || sess.status === "disposed") {
        throw new Error(`Session "${childSessionId}" is already disposed`);
      }
      if (sess.status === "running" || this.sessions.isSteering(childSessionId)) {
        await this.waitForChildSessionIdle(childSessionId, superseded);
        continue;
      }
      try {
        await this.sessions.prompt(childSessionId, { text }, options);
        return true;
      } catch (err) {
        if (!isSessionBusyError(err)) throw err;
        await this.waitForChildSessionIdle(childSessionId, superseded);
      }
    }
  }

  private waitForChildSessionIdle(
    childSessionId: string,
    cancelled: () => boolean,
  ): Promise<void> {
    const settled = (): boolean => {
      if (cancelled()) return true;
      const sess = this.sessions.getSession(childSessionId);
      return (
        !sess ||
        (sess.status !== "running" && !this.sessions.isSteering(childSessionId))
      );
    };
    if (settled()) return Promise.resolve();
    // Executor form: the package's TS lib target predates Promise.withResolvers.
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done || !settled()) return;
        done = true;
        unsubscribe();
        clearInterval(poll);
        resolve();
      };
      const unsubscribe = this.kernel.events.on(SESSION_UPDATED_TOPIC, (raw) => {
        const summary = raw as SessionSummary | undefined;
        if (summary?.id === childSessionId) finish();
      });
      // Steering and shutdown flip without a session update; poll as the backstop.
      const poll = setInterval(finish, CHILD_IDLE_POLL_MS);
      poll.unref?.();
    });
  }

  private isChildSessionGone(childSessionId: string | undefined): boolean {
    if (!childSessionId) return false;
    const child = this.sessions.getSession(childSessionId);
    return !child || child.status === "disposed";
  }

  /**
   * Tracks a turn started on a child subagent session by an inbox delivery
   * (e.g. depth-2 subagent result or background bash job notification) so its
   * final output is collected and delivered upstream.
   */
  trackInboxTurn(childSessionId: string, turnPromise: Promise<void>): void {
    this.trackExternalTurn(childSessionId, turnPromise, {
      reason: "Processing inbox delivery",
      allowFailed: false,
    });
  }

  /**
   * Re-attaches AgentService lifecycle tracking to a turn started directly on a
   * child subagent session (e.g. user clicking Continue/Retry or sending a
   * follow-up prompt in the subagent tab) so agent status stays synchronized
   * and final output is delivered back to the parent session.
   */
  trackExternalTurn(
    childSessionId: string,
    turnPromise: Promise<void>,
    options?: {
      readonly reason?: string;
      readonly allowFailed?: boolean;
    },
  ): boolean {
    if (this.shuttingDown) return false;
    const rec = this.getByChildSessionId(childSessionId);
    if (!rec) return false;
    if (rec.status === "killed" || rec.status === "expired") {
      return false;
    }
    if (rec.status === "failed" && options?.allowFailed !== true) {
      return false;
    }
    if (!this.inspectChildSessionResumability(rec, childSessionId).ok) {
      return false;
    }
    const st = this.ensureTurnState(rec.id);
    const mySeq = ++st.turnSeq;
    st.textOut = "";
    st.yieldReceived = false;
    st.yieldError = undefined;
    st.yieldFailureReason = undefined;
    st.yieldData = undefined;
    st.verdict = undefined;
    st.dispatchedDirectFix = false;
    st.lastTurnEndReason = undefined;
    st.lastTurnEndError = undefined;
    st.lastTurnEndFailureReason = undefined;
    st.yieldRemindersSent = 0;
    st.schemaRetries = 0;
    st.isRestartResume = false;
    st.sawRuntimeProgress = false;

    const wasEnded =
      rec.status === "idle" ||
      rec.status === "aborted" ||
      rec.status === "failed";
    let nextIsolation = rec.isolation;
    if (
      isAgentIsolationInfo(rec.isolation) &&
      rec.isolation.status !== "active" &&
      rec.isolation.status !== "discarded" &&
      fs.existsSync(rec.isolation.worktreePath)
    ) {
      nextIsolation = {
        ...rec.isolation,
        status: "active",
        error: undefined,
      } as unknown as Readonly<Record<string, unknown>>;
    }
    const updated: AgentRecord = {
      ...rec,
      status: "running",
      ...(nextIsolation !== rec.isolation ? { isolation: nextIsolation } : {}),
      endedAt: undefined,
      error: undefined,
      continuationCount: wasEnded
        ? rec.continuationCount + 1
        : rec.continuationCount,
      lastActivityAt: Date.now(),
      lastActivity: options?.reason ?? "Continuing turn",
    };
    void this.persist(updated, true);
    void this.monitorTurnLifecycle(rec.id, mySeq, turnPromise);
    return true;
  }

  /**
   * Resolves structured `failureReason` without parsing natural-language error text:
   * 1) explicit `yield` or runtime `turn.end` `failureReason`;
   * 2) structured `ModelService` health state (`quota-exhausted` / blocked) -> `"quota_model"`;
   * 3) fallback `"task_failed"`.
   */
  private resolveFailureReason(
    rec: Pick<AgentRecord, "model" | "servedModel" | "childSessionId" | "failureReason">,
    explicitReason?: AgentFailureReason,
  ): AgentFailureReason {
    if (explicitReason && isAgentFailureReason(explicitReason)) {
      return explicitReason;
    }
    if (rec.failureReason && isAgentFailureReason(rec.failureReason)) {
      return rec.failureReason;
    }
    const modelsSvc = this.kernel.services.tryGet<ModelService>("models");
    if (modelsSvc) {
      const childModel = rec.childSessionId
        ? this.sessions.getSession(rec.childSessionId)?.model
        : undefined;
      const parsedRef =
        childModel ??
        (rec.servedModel ? parseModelStringToRef(rec.servedModel) : undefined) ??
        (rec.model ? parseModelStringToRef(rec.model) : undefined);
      if (parsedRef?.provider) {
        const quotaExhausted = Boolean(
          modelsSvc.getProviderQuotaExhaustion?.(parsedRef.provider),
        );
        const modelBlocked =
          typeof modelsSvc.isModelBlocked === "function"
            ? modelsSvc.isModelBlocked(parsedRef.provider, parsedRef.id)
            : false;
        if (quotaExhausted || modelBlocked) {
          return "quota_model";
        }
      }
    }
    return "task_failed";
  }

  private async monitorTurnLifecycle(
    agentId: string,
    mySeq: number,
    turnPromise: Promise<void>,
  ): Promise<void> {
    const st = this.ensureTurnState(agentId);
    st.activeMonitors++;
    try {
      await turnPromise;
      if (this.shuttingDown || st.turnSeq !== mySeq) return;
      await this.finalizeTurnAfterPrompt(agentId, mySeq);
    } catch (err) {
      if (this.shuttingDown || st.turnSeq !== mySeq) return;
      const latest = this.cache.get(agentId);
      if (
        !latest ||
        TERMINAL_AGENT_STATUSES.has(latest.status) ||
        latest.status === "aborted"
      ) {
        return;
      }
      if (
        latest.childSessionId &&
        this.sessions.hasPendingAutoContinuation(latest.childSessionId)
      ) {
        return;
      }
      if (isSessionDisposedError(err)) {
        // Child torn down under the turn: keep a yielded result, otherwise end as aborted.
        st.lastTurnEndReason = st.yieldReceived ? "done" : "aborted";
        st.lastTurnEndError = undefined;
        await this.finalizeTurnAfterPrompt(agentId, mySeq);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (
        st.isRestartResume &&
        !st.sawRuntimeProgress &&
        this.inspectChildSessionResumability(latest).ok
      ) {
        console.error(
          "[agent-service] Restart resume failed before turn started; leaving agent aborted/recoverable:",
          {
            agentId: latest.id,
            childSessionId: latest.childSessionId,
            error: msg,
          },
        );
        const now = Date.now();
        const abortedReason = resolveAgentOutcomeReason(
          { status: "aborted" },
          { abortReason: "restart" },
        );
        const abortedRec: AgentRecord = {
          ...latest,
          status: "aborted",
          error: undefined,
          failureReason: undefined,
          termination: {
            by: "system",
            trigger: "restart",
            reason: "Core restarted",
            at: now,
          },
          ...abortedReason,
          ...CLEARED_STALL_FIELDS,
          endedAt: now,
          lastActivityAt: now,
          lastActivity: "Interrupted by Core restart",
        };
        this.waitingOnLead.delete(abortedRec.id);
        this.deferredAuthorDeliveries.delete(abortedRec.id);
        await this.persist(abortedRec, true);
        if (abortedRec.childSessionId && !this.isAgentInPlaceRecoverable(abortedRec)) {
          await this.sessions
            .releaseRuntimeSession(abortedRec.childSessionId)
            .catch(() => {});
        }
        this.notifyWaiters(abortedRec);
        await this.flushDeferredAuthorsForReviewer(abortedRec);
        await this.deliverResultToParent(abortedRec);
        await this.promoteQueuedAgents();
        this.scheduleSilenceWatchForParent(abortedRec.parentSessionId);
        return;
      }
      const errFailureReason =
        err &&
        typeof err === "object" &&
        "failureReason" in err &&
        isAgentFailureReason((err as { failureReason?: unknown }).failureReason)
          ? (err as { failureReason: AgentFailureReason }).failureReason
          : undefined;
      const failureReason = this.resolveFailureReason(
        latest,
        st.yieldError
          ? (st.yieldFailureReason ?? "task_failed")
          : (st.lastTurnEndFailureReason ?? errFailureReason),
      );
      const failReason = resolveAgentOutcomeReason({
        status: "failed",
        error: msg,
        failureReason,
      });
      const failed: AgentRecord = {
        ...latest,
        status: "failed",
        error: msg,
        failureReason,
        ...failReason,
        endedAt: Date.now(),
        lastActivityAt: Date.now(),
        lastActivity: `Failed: ${msg.slice(0, 80)}`,
      };
      this.deliveringFailureToParent.add(failed.id);
      this.deferredAuthorDeliveries.delete(failed.id);
      try {
        await this.persist(failed, true);
        if (latest.childSessionId && !this.isAgentInPlaceRecoverable(failed)) {
          await this.sessions
            .releaseRuntimeSession(latest.childSessionId)
            .catch(() => {});
        }
        this.notifyWaiters(failed);
        await this.flushDeferredAuthorsForReviewer(failed);
        await this.deliverResultToParent(failed);
      } finally {
        this.deliveringFailureToParent.delete(failed.id);
      }
      await this.promoteQueuedAgents();
      this.scheduleSilenceWatchForParent(failed.parentSessionId);
    } finally {
      st.activeMonitors = Math.max(0, st.activeMonitors - 1);
      this.resumeInboxAfterChildTurn(agentId);
    }
  }

  /** Inbox items held back by `isChildTurnPending` go out as soon as the turn settled. */
  private resumeInboxAfterChildTurn(agentId: string): void {
    const inbox = this.inbox ?? this.kernel.services.tryGet<SessionInboxService>("inbox");
    if (this.shuttingDown || !inbox) return;
    const childSessionId = this.cache.get(agentId)?.childSessionId;
    if (!childSessionId || this.isChildTurnPending(childSessionId)) return;
    const child = this.sessions.getSession(childSessionId);
    if (child?.status === "idle" && !child.archived) {
      inbox.scheduleDelivery(childSessionId, INBOX_RESUME_DELAY_MS);
    }
  }

  /**
   * Routes a follow-up message or system notice (soft budget / compaction) to a
   * running subagent without racing `finalizeTurnAfterPrompt`:
   * - If the runtime supports steer and the child session is actively running,
   *   steers the turn and transfers lifecycle ownership to the steered turn.
   * - Otherwise enqueues into `AgentService`'s unified `postTurnQueue` which is
   *   drained serially inside `finalizeTurnAfterPrompt` before `yield` reminders.
   */
  /**
   * Queues a system budget/compaction prompt into `postTurnQueue` so
   * `finalizeTurnAfterPrompt` executes it serially right after an aborted turn,
   * avoiding `SESSION_BUSY` races against `SessionService`.
   */
  enqueueSystemPostTurnPrompt(
    agentId: string,
    text: string,
    kind: "budget" | "compaction" = "budget",
  ): void {
    const st = this.ensureTurnState(agentId);
    st.postTurnQueue.push({ text, kind });
  }

  private enqueueOrSteerRunningAgent(
    rec: AgentRecord,
    text: string,
    kind: PostTurnQueueItem["kind"],
  ): void {
    if (!rec.childSessionId) return;
    const childSessionId = rec.childSessionId;
    const st = this.ensureTurnState(rec.id);

    if (
      kind === "followup" &&
      !st.steeringInFlight &&
      rec.status === "running" &&
      this.sessions.supportsSteer(childSessionId) &&
      this.sessions.getSession(childSessionId)?.status === "running"
    ) {
      st.steeringInFlight = true;
      const nextSeq = ++st.turnSeq;
      st.yieldReceived = false;
      st.yieldError = undefined;
      st.lastTurnEndReason = undefined;
      st.lastTurnEndError = undefined;
      st.yieldRemindersSent = 0;
      st.isRestartResume = false;
      st.sawRuntimeProgress = false;
      void (async () => {
        try {
          const { turn } = await this.sessions.steerSession(childSessionId, {
            input: { text },
          });
          st.steeringInFlight = false;
          await this.monitorTurnLifecycle(rec.id, nextSeq, turn);
        } catch (err) {
          st.steeringInFlight = false;
          if (st.turnSeq !== nextSeq) return;
          const latest = this.cache.get(rec.id);
          if (
            !latest ||
            TERMINAL_AGENT_STATUSES.has(latest.status) ||
            latest.status === "aborted"
          ) {
            return;
          }
          console.error("[agent-service] Failed to steer running subagent:", {
            agentId: rec.id,
            childSessionId,
            kind,
            error: err instanceof Error ? err.message : String(err),
          });
          st.postTurnQueue.push({ text, kind });
          st.activeMonitors++;
          try {
            await this.finalizeTurnAfterPrompt(rec.id, nextSeq);
          } finally {
            st.activeMonitors = Math.max(0, st.activeMonitors - 1);
          }
        }
      })();
      return;
    }

    if (
      kind !== "followup" &&
      st.postTurnQueue.some((item) => item.kind === kind)
    ) {
      return;
    }
    st.postTurnQueue.push({ text, kind });
  }

  private async finalizeTurnAfterPrompt(
    agentId: string,
    expectedSeq?: number,
  ): Promise<void> {
    if (this.shuttingDown) return;
    const latest = this.cache.get(agentId);
    if (!latest) return;
    const st = this.ensureTurnState(agentId);
    if (expectedSeq !== undefined && st.turnSeq !== expectedSeq) {
      return;
    }
    if (
      latest.status === "idle" ||
      latest.status === "killed" ||
      latest.status === "expired" ||
      latest.status === "aborted"
    ) {
      this.notifyWaiters(latest);
      await this.promoteQueuedAgents();
      return;
    }
    // The failed turn already has an automatic continuation scheduled
    // (rate-limit retry or role model fallback, whether error arrived via turn.end or thrown prompt).
    // Stay running; the continuation is tracked as a new turn.
    if (
      latest.childSessionId &&
      this.sessions.hasPendingAutoContinuation(latest.childSessionId)
    ) {
      return;
    }

    // If the subagent already yielded structured output, drop stale soft-budget/compaction notices.
    // A context notice is also moot once the subagent tried to yield this turn (even if rejected):
    // the yield reminder below covers redelivery without an extra "write a handoff" round.
    if (st.postTurnQueue.length > 0 && (st.yieldReceived || st.yieldAttempted)) {
      st.postTurnQueue = st.postTurnQueue.filter(
        (item) => item.kind === "followup" || (item.kind === "budget" && !st.yieldReceived),
      );
    }
    const yieldRejectedThisTurn = st.yieldAttempted && !st.yieldReceived;
    st.yieldAttempted = false;

    // The child session was disposed under us: nothing more can be prompted. A yielded
    // result is still delivered; otherwise the agent ends as aborted, never failed.
    const childGone = this.isChildSessionGone(latest.childSessionId);
    if (childGone) {
      st.postTurnQueue = [];
      st.lastTurnEndError = undefined;
      st.lastTurnEndReason = st.yieldReceived ? "done" : "aborted";
    }

    // Drain any queued follow-ups / budget / compaction notices serially BEFORE
    // sending yield reminders or finalizing to idle.
    if (
      st.postTurnQueue.length > 0 &&
      latest.status === "running" &&
      latest.childSessionId &&
      !latest.error
    ) {
      // Do not send soft budget/compaction prompts to a child session that already aborted/interrupted externally
      const childManuallyAborted =
        (st.lastTurnEndReason === "aborted" || st.lastTurnEndReason === "interrupted") &&
        this.sessions.wasManualAbort(latest.childSessionId);
      if (childManuallyAborted && !st.postTurnQueue.some((q) => q.kind === "budget")) {
        st.postTurnQueue = [];
      } else if (
        (st.lastTurnEndReason === "aborted" || st.lastTurnEndReason === "interrupted") &&
        !st.postTurnQueue.some((q) => q.kind === "budget" || q.kind === "followup")
      ) {
        st.postTurnQueue = [];
      }
    }

    if (
      st.postTurnQueue.length > 0 &&
      latest.status === "running" &&
      latest.childSessionId &&
      !latest.error
    ) {
      const nextItem = st.postTurnQueue.shift()!;
      const prevYieldReceived = st.yieldReceived;
      const prevEndReason = st.lastTurnEndReason;
      if (nextItem.kind === "followup") {
        st.yieldReceived = false;
        st.yieldError = undefined;
        st.yieldFailureReason = undefined;
        st.yieldRemindersSent = 0;
      }
      st.lastTurnEndReason = undefined;
      st.lastTurnEndError = undefined;
      st.lastTurnEndFailureReason = undefined;
      try {
        const prompted = await this.promptChildWhenAvailable(
          agentId,
          expectedSeq ?? st.turnSeq,
          latest.childSessionId,
          nextItem.text,
          nextItem.kind === "compaction"
            ? { source: "system", noticeKind: "context-handoff" }
            : nextItem.kind === "budget"
              ? { source: "system", noticeKind: "budget-reminder" }
              : undefined,
        );
        if (!prompted) {
          // Superseded by a newer turn: hand the item to that turn's finalization.
          st.postTurnQueue.unshift(nextItem);
          return;
        }
        if (this.shuttingDown || (expectedSeq !== undefined && st.turnSeq !== expectedSeq)) {
          return;
        }
        return this.finalizeTurnAfterPrompt(agentId, expectedSeq);
      } catch (err) {
        if (this.shuttingDown || (expectedSeq !== undefined && st.turnSeq !== expectedSeq)) {
          return;
        }
        if (isSessionDisposedError(err)) {
          // The queued prompt never ran: restore the yield it would have reset.
          st.yieldReceived = prevYieldReceived;
          st.lastTurnEndReason = prevYieldReceived ? "done" : (prevEndReason ?? "aborted");
          return this.finalizeTurnAfterPrompt(agentId, expectedSeq);
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        st.lastTurnEndReason = "error";
        st.lastTurnEndError = errMsg;
        console.error("[agent-service] Post-turn queued prompt failed:", {
          agentId,
          kind: nextItem.kind,
          error: errMsg,
        });
      }
    }

    // If the child turn ended via abort or interruption without yielding, mark as aborted
    // immediately instead of sending yield reminders or falsely reporting "Completed (idle)".
    if (
      !st.yieldReceived &&
      (st.lastTurnEndReason === "aborted" || st.lastTurnEndReason === "interrupted")
    ) {
      const now = Date.now();
      const curRec = this.cache.get(agentId) ?? latest;
      const abortedReason = resolveAgentOutcomeReason(
        {
          status: "aborted",
          ...(st.lastTurnEndError ? { error: st.lastTurnEndError } : {}),
        },
        { abortReason: st.lastTurnEndReason },
      );
      const abortedRec: AgentRecord = {
        ...curRec,
        status: "aborted",
        ...(st.lastTurnEndError ? { error: st.lastTurnEndError } : {}),
        ...abortedReason,
        ...CLEARED_STALL_FIELDS,
        endedAt: now,
        lastActivityAt: now,
        lastActivity:
          st.lastTurnEndReason === "interrupted" ? "Interrupted" : "Aborted",
      };
      this.waitingOnLead.delete(agentId);
      this.deferredAuthorDeliveries.delete(abortedRec.id);
      await this.persist(abortedRec, true);
      if (abortedRec.childSessionId) {
        await this.sessions
          .releaseRuntimeSession(abortedRec.childSessionId)
          .catch(() => {});
      }
      this.notifyWaiters(abortedRec);
      await this.flushDeferredAuthorsForReviewer(abortedRec);
      await this.deliverResultToParent(abortedRec);
      await this.promoteQueuedAgents();
      this.scheduleSilenceWatchForParent(abortedRec.parentSessionId);
      return;
    }

    const parent = this.sessions.getSession(latest.parentSessionId);
    const teamCfg = this.readTeamConfig(parent?.cwd, latest.role);

    // If the subagent didn't call `yield` (and didn't dispatch a direct-fix turn), remind up to `team.yield.reminderMax` times
    if (
      !st.yieldReceived &&
      !st.dispatchedDirectFix &&
      latest.status === "running" &&
      latest.childSessionId &&
      !childGone &&
      st.yieldRemindersSent < teamCfg.yieldReminderMax &&
      !latest.error &&
      st.lastTurnEndReason !== "error"
    ) {
      st.yieldRemindersSent++;
      const prompts = this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
      // A rejected `yield` is not a missing one: telling the model it "ended without calling
      // yield" makes it conclude the tool is unavailable and fall back to plain text.
      const reminder = yieldRejectedThisTurn
        ? "Your last `yield` call was rejected (see its tool result). The `yield` tool is available: call it again with a corrected payload — if it was too long, put full details in a file and pass a short summary with the path."
        : prompts?.show("team.yieldReminder", parent?.cwd).content.trim() ||
          "You ended your turn without calling `yield`. Please call `yield` now with `{ data: <structured result> }` (or `{ error: <reason> }` if blocked) to deliver your work.";
      st.lastTurnEndReason = undefined;
      st.lastTurnEndError = undefined;
      try {
        const prompted = await this.promptChildWhenAvailable(
          agentId,
          expectedSeq ?? st.turnSeq,
          latest.childSessionId,
          reminder,
          { source: "system", noticeKind: "yield-reminder" },
        );
        if (
          !prompted ||
          this.shuttingDown ||
          (expectedSeq !== undefined && st.turnSeq !== expectedSeq)
        ) {
          return;
        }
        if (!st.yieldReceived || st.postTurnQueue.length > 0) {
          return this.finalizeTurnAfterPrompt(agentId, expectedSeq);
        }
      } catch (err) {
        if (this.shuttingDown || (expectedSeq !== undefined && st.turnSeq !== expectedSeq)) {
          return;
        }
        if (isSessionDisposedError(err)) {
          st.lastTurnEndReason = st.yieldReceived ? "done" : "aborted";
          st.lastTurnEndError = undefined;
          return this.finalizeTurnAfterPrompt(agentId, expectedSeq);
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        st.lastTurnEndReason = "error";
        st.lastTurnEndError = errMsg;
        console.error("[agent-service] Yield reminder prompt failed:", {
          agentId,
          error: errMsg,
        });
      }
    }

    if (expectedSeq !== undefined && st.turnSeq !== expectedSeq) {
      return;
    }

    const now = Date.now();
    let cur = this.cache.get(agentId) ?? latest;
    if (cur.status === "killed" || cur.status === "aborted") {
      this.notifyWaiters(cur);
      await this.promoteQueuedAgents();
      return;
    }
    if (
      st.yieldReceived &&
      !st.yieldError &&
      isSessionDisposedError(cur.error ?? st.lastTurnEndError)
    ) {
      // Teardown noise recorded after a successful yield: the delivered result stands.
      cur = { ...cur, error: undefined };
      st.lastTurnEndReason = "done";
      st.lastTurnEndError = undefined;
    }

    if (st.yieldError || cur.error || st.lastTurnEndReason === "error") {
      const errMsg = st.yieldError ?? cur.error ?? st.lastTurnEndError ?? "Agent failed";
      const failureReason = this.resolveFailureReason(
        cur,
        st.yieldError
          ? (st.yieldFailureReason ?? "task_failed")
          : st.lastTurnEndFailureReason,
      );
      const failReason = resolveAgentOutcomeReason({
        status: "failed",
        error: errMsg,
        failureReason,
      });
      const failed: AgentRecord = {
        ...cur,
        status: "failed",
        error: errMsg,
        failureReason,
        ...failReason,
        ...CLEARED_STALL_FIELDS,
        endedAt: now,
        lastActivityAt: now,
        lastActivity: `Failed: ${errMsg.slice(0, 80)}`,
      };
      this.deferredAuthorDeliveries.delete(failed.id);
      await this.persist(failed, true);
      if (cur.childSessionId && !this.isAgentInPlaceRecoverable(failed)) {
        await this.sessions
          .releaseRuntimeSession(cur.childSessionId)
          .catch(() => {});
      }
      this.notifyWaiters(failed);
      await this.flushDeferredAuthorsForReviewer(failed);
      await this.deliverResultToParent(failed);
      await this.promoteQueuedAgents();
      this.scheduleSilenceWatchForParent(failed.parentSessionId);
      return;
    }

    const wasDirectFixTurn = st.dispatchedDirectFix === true;
    st.dispatchedDirectFix = false;
    const reportedEarly = !st.yieldReceived && !wasDirectFixTurn;
    const yieldData = st.yieldReceived
      ? st.yieldData
      : wasDirectFixTurn
        ? cur.yieldData
        : {
            informalDelivery: true,
            reportedEarly: true,
            summary: st.textOut.trim() || "(no response)",
          };

    // T8: Finalize isolated worktree diff / patch / auto-apply
    let isolationUpdate: AgentRecord["isolation"] = cur.isolation;
    let linesAdded = cur.linesAdded;
    let linesRemoved = cur.linesRemoved;
    let isolationDeliverySection: string | undefined;
    if (isAgentIsolationInfo(cur.isolation)) {
      const git = this.kernel.services.tryGet<GitService>("git");
      if (git) {
        const finalized = await finalizeAgentIsolation({
          git,
          record: cur,
          configStore: this.configStore,
        }).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          isolationDeliverySection = `### Isolation Merge Summary\n- Error finalizing isolated worktree: ${msg}\n- Recovery: inspect \`${(cur.isolation as { worktreePath?: string })?.worktreePath ?? ""}\` or run \`mira agents isolation ${cur.id} discard\`.`;
          return null;
        });
        if (finalized) {
          isolationUpdate = finalized.isolation as unknown as Readonly<Record<string, unknown>>;
          isolationDeliverySection = finalized.deliverySection;
          const unusedAutoIsoScratch =
            cur.isolation.autoIsolated === true &&
            finalized.isolation.status === "no_changes";
          if (unusedAutoIsoScratch) {
            const extDelta = st.checkoutBaseline
              ? await computeCheckoutDiffDelta(st.checkoutBaseline).catch(
                  () => undefined,
                )
              : undefined;
            if (extDelta && (extDelta.linesAdded > 0 || extDelta.linesRemoved > 0)) {
              linesAdded = extDelta.linesAdded;
              linesRemoved = extDelta.linesRemoved;
            }
          } else {
            linesAdded = finalized.linesAdded;
            linesRemoved = finalized.linesRemoved;
          }
          if (
            finalized.isolation.status === "applied" &&
            cur.isolation.status !== "applied"
          ) {
            const t = createScopedTranslator(
              AGENT_LOCALE_CATALOGS,
              this.configStore?.read().language,
            );
            await appendTeamStoredEvent(
              this.kernel,
              this.resolveRootSessionId(cur.parentSessionId),
              {
                at: now,
                kind: "applied",
                from: cur.name,
                summary: t("event.autoMerged", {
                  added: linesAdded,
                  removed: linesRemoved,
                }),
                ref: `agent://${cur.name}/files`,
              },
            );
          }
        }
      }
    } else if (st.checkoutBaseline) {
      const delta = await computeCheckoutDiffDelta(st.checkoutBaseline).catch(
        () => undefined,
      );
      if (
        delta &&
        (delta.linesAdded > 0 ||
          delta.linesRemoved > 0 ||
          !isMainGitCheckoutDir(st.checkoutBaseline.cwd))
      ) {
        linesAdded = delta.linesAdded;
        linesRemoved = delta.linesRemoved;
      }
    }

    const childSession = cur.childSessionId
      ? this.sessions.getSession(cur.childSessionId)
      : undefined;
    const resolvedServedModel = resolveAgentServedModel(cur, childSession);
    const resolvedServedModels =
      cur.servedModels?.length
        ? cur.servedModels
        : resolvedServedModel
          ? [resolvedServedModel]
          : undefined;

    if (st.checkoutBaseline) {
      const baselineDir = st.checkoutBaseline.cwd;
      await this.flushPendingGitCommitsAsync(baselineDir);
      const childMeta = childSession?.metadata as Record<string, unknown> | undefined;
      const roleLower = cur.role.trim().toLowerCase();
      let isReadOnlyOrVerifier =
        childMeta?.readOnly === true ||
        childMeta?.reviewsPeers === true ||
        Boolean(st.verdict) ||
        Boolean(cur.verdict) ||
        Boolean(NON_AUTHOR_UTILITY_ROLES[roleLower]);
      if (!isReadOnlyOrVerifier && roleLower) {
        const discoveredRoles = await this.roles
          .discoverRoles(parent?.cwd ?? baselineDir)
          .catch(() => []);
        const roleMeta = discoveredRoles.find(
          (r) => r.name.trim().toLowerCase() === roleLower,
        );
        if (roleMeta?.readOnly === true || roleMeta?.reviewsPeers === true) {
          isReadOnlyOrVerifier = true;
        }
      }

      if (!isReadOnlyOrVerifier) {
        const afterHead = await readGitHeadSha(baselineDir);
        const beforeHead = st.checkoutBaseline.headCommit || undefined;
        if (afterHead && afterHead !== beforeHead) {
          const rootId = this.resolveRootSessionId(cur.parentSessionId);
          const modelForCommit = resolvedServedModel ?? cur.model;
          const gitDir = await resolveGitDirCanonical(baselineDir);
          const hasOtherPending = this.hasOtherPendingGitCommit(gitDir, cur.name);
          if (!hasOtherPending) {
            const commits = await listAuthoredCommitsSinceBaseline(
              baselineDir,
              beforeHead,
              afterHead,
            );
            for (const commit of commits) {
              if (await this.hasAnyCommitAttributionAsync(rootId, commit, baselineDir)) {
                continue;
              }
              this.recordAuthoredCommit(rootId, {
                commit,
                actor: cur.name,
                role: cur.role,
                ...(modelForCommit ? { servedModel: modelForCommit } : {}),
                cwd: baselineDir,
                source: "inferred",
              });
            }
          }
        }
      }
    }

    let idleRec: AgentRecord = {
      ...cur,
      ...(resolvedServedModel ? { servedModel: resolvedServedModel } : {}),
      ...(resolvedServedModels ? { servedModels: resolvedServedModels } : {}),
      status: "idle",
      failureReason: undefined,
      ...(yieldData !== undefined ? { yieldData } : {}),
      ...(st.verdict ? { verdict: st.verdict } : cur.verdict ? { verdict: cur.verdict } : {}),
      reportedEarly: reportedEarly ? true : undefined,
      reasonText: undefined,
      reasonCode: undefined,
      reasonParams: undefined,
      ...(reportedEarly
        ? resolveAgentOutcomeReason({ status: "idle", reportedEarly: true })
        : {}),
      ...CLEARED_STALL_FIELDS,
      ...(isolationUpdate ? { isolation: isolationUpdate } : {}),
      linesAdded,
      linesRemoved,
      endedAt: now,
      lastActivityAt: now,
      lastActivity: wasDirectFixTurn
        ? "Sent direct-fix request"
        : reportedEarly
          ? "Ended without delivery"
          : "Delivered",
    };
    await this.persist(idleRec, true);
    this.notifyWaiters(idleRec);

    if (wasDirectFixTurn) {
      await this.promoteQueuedAgents(parent?.cwd);
      return;
    }

    if (reportedEarly || idleRec.error) {
      this.deferredAuthorDeliveries.delete(idleRec.id);
      await this.flushDeferredAuthorsForReviewer(idleRec);
      await this.deliverResultToParent(idleRec, isolationDeliverySection);
      await this.promoteQueuedAgents(parent?.cwd);
      this.scheduleSilenceWatchForParent(idleRec.parentSessionId);
      return;
    }

    // 1. If this agent is a reviewer finishing an approved `idle` turn, fold any
    //    deferred target author deliveries into ONE combined approval report for Lead.
    const reviewedDeferred = this.collectDeferredAuthorsForReviewer(idleRec);
    if (reviewedDeferred.length > 0) {
      const reviewedSections = reviewedDeferred.map(
        ({ latestTarget, extraSection }) => {
          const lines = [
            `### Reviewed target \`${latestTarget.name}\` (\`agent://${latestTarget.id}\`)`,
            `- Role: ${latestTarget.role} · Status: ${latestTarget.status} · Full output: \`read agent://${latestTarget.id}\``,
          ];
          if (extraSection?.trim()) {
            lines.push("", extraSection.trim());
          }
          return lines.join("\n");
        },
      );
      isolationDeliverySection = [
        ...(isolationDeliverySection?.trim()
          ? [isolationDeliverySection.trim()]
          : []),
        ...reviewedSections,
      ].join("\n\n");
    }

    // 2. If this author has pending direct-fix recheck(s), clear `pendingRecheck` and wake reviewer(s).
    const pendingRecheckEntries = idleRec.directFix
      ? Object.entries(idleRec.directFix).filter(
          ([, fixState]) => fixState?.pendingRecheck === true,
        )
      : [];
    if (pendingRecheckEntries.length > 0 && idleRec.directFix) {
      const clearedMap: Record<string, AgentDirectFixState> = {
        ...idleRec.directFix,
      };
      for (const [revId, fixState] of pendingRecheckEntries) {
        clearedMap[revId] = { ...fixState, pendingRecheck: false };
      }
      idleRec = {
        ...idleRec,
        directFix: clearedMap,
      };
      await this.persist(idleRec, true);

      const t = createScopedTranslator(
        AGENT_LOCALE_CATALOGS,
        this.configStore?.read().language,
      );
      const rootId = this.resolveRootSessionId(idleRec.parentSessionId);
      let wokenReviewerCount = 0;
      for (const [revId] of pendingRecheckEntries) {
        const reviewer = this.cache.get(revId);
        if (!reviewer || this.isAuthorWorkingCopyReclaimed(reviewer)) {
          continue;
        }
        try {
          await appendTeamStoredEvent(this.kernel, rootId, {
            at: now,
            kind: "recheck",
            from: idleRec.name,
            to: reviewer.name,
            summary: t("event.submittedFixRecheck", {
              author: idleRec.name,
              reviewer: reviewer.name,
            }),
            ref: `agent://${idleRec.name}`,
          });
          await this.message(
            reviewer.id,
            `\`${idleRec.name}\` submitted fixes; please recheck \`agent://${idleRec.name}/diff\` and deliver via \`yield\` if approved (or write \`agent://${idleRec.name}/fix\` if defects remain).`,
            {
              parentSessionId: idleRec.parentSessionId,
              fromAgentId: idleRec.id,
              preserveDirectFix: true,
            },
          );
          wokenReviewerCount += 1;
        } catch {
          // Reviewer became un-continuable in a race; continue checking remaining reviewers
        }
      }

      if (wokenReviewerCount > 0 && this.isDirectFixEnabled(parent?.cwd)) {
        this.deferredAuthorDeliveries.set(idleRec.id, {
          record: idleRec,
          ...(isolationDeliverySection
            ? { extraSection: isolationDeliverySection }
            : {}),
        });
        await this.promoteQueuedAgents(parent?.cwd);
        return;
      }
    }

    // 3. If direct-fix is enabled and an active/queued sibling explicitly lists this author in `reviews`,
    //    hold intermediate parent delivery until the reviewer approves (or escalates/fails).
    if (this.isDirectFixEnabled(parent?.cwd)) {
      const hasActiveAssignedReviewer = this.listAgents({
        sessionId: idleRec.parentSessionId,
      }).some(
        (rev) =>
          rev.id !== idleRec.id &&
          ACTIVE_AGENT_STATUSES.has(rev.status) &&
          rev.reviews?.some((ref) => this.matchesPeerRef(ref, idleRec)) === true,
      );
      if (hasActiveAssignedReviewer) {
        this.deferredAuthorDeliveries.set(idleRec.id, {
          record: idleRec,
          ...(isolationDeliverySection
            ? { extraSection: isolationDeliverySection }
            : {}),
        });
        await this.promoteQueuedAgents(parent?.cwd);
        return;
      }
    }

    this.deferredAuthorDeliveries.delete(idleRec.id);
    await this.deliverResultToParent(idleRec, isolationDeliverySection);
    await this.promoteQueuedAgents(parent?.cwd);
    this.scheduleSilenceWatchForParent(idleRec.parentSessionId);
  }

  private scheduleSilenceWatchForParent(parentSessionId: string): void {
    if (this.shuttingDown || !this.inbox) return;
    const rootId = this.resolveRootSessionId(parentSessionId);
    if (!rootId || rootId === "default") return;
    void this.checkSilenceWatch(rootId).catch(() => {});
  }

  /**
   * Synchronous check for whether any descendant teammate of `sessionId` is active
   * (`queued` / `running` / `waiting_approval`).
   */
  hasActiveDescendantAgents(sessionId: string): boolean {
    const rootId = this.resolveRootSessionId(sessionId);
    if (!rootId || rootId === "default") return false;
    return this.collectDescendantAgents(rootId).some(
      (a) =>
        ACTIVE_AGENT_STATUSES.has(a.status) ||
        this.getHeavyWaitForRecord(a) !== undefined,
    );
  }

  private checkSilenceLeadEligibility(rootSessionId: string):
    | {
        readonly ok: true;
        readonly leadSession: SessionSummary;
        readonly descendants: readonly AgentRecord[];
        readonly boundWorktreePath?: string;
        readonly boundWorktreeMissing: boolean;
      }
    | { readonly ok: false } {
    if (!this.inbox || !rootSessionId || rootSessionId === "default") {
      return { ok: false };
    }
    if (this.silenceSuppressedRoots.has(rootSessionId)) {
      this.pendingSilenceChecks.delete(rootSessionId);
      this.pausedOnUserSilenceChecks.delete(rootSessionId);
      return { ok: false };
    }
    const leadSession = this.sessions.getSession(rootSessionId);
    if (!leadSession || leadSession.status === "disposed" || leadSession.archived) {
      this.pausedOnUserSilenceChecks.delete(rootSessionId);
      return { ok: false };
    }
    // The lead model cannot invoke Mira tools (native CLI bridge): it can neither dispatch
    // qa/reviewers nor submit verdicts, so a rigor-completeness reminder would only loop.
    if (isToolLessServedModel(leadSession.servedModel)) {
      this.pendingSilenceChecks.delete(rootSessionId);
      return { ok: false };
    }
    // Never wake or burn fingerprints while the session is awaiting the user
    // (pending ask / decision card, waiting_approval, or needs_user / blocked outcome).
    if (this.isSilenceWatchPausedForUser(rootSessionId, leadSession)) {
      this.pendingSilenceChecks.delete(rootSessionId);
      this.pausedOnUserSilenceChecks.add(rootSessionId);
      return { ok: false };
    }
    if (leadSession.status === "running") {
      this.pausedOnUserSilenceChecks.delete(rootSessionId);
      this.pendingSilenceChecks.add(rootSessionId);
      return { ok: false };
    }
    if (leadSession.status !== "idle") {
      return { ok: false };
    }
    this.pendingSilenceChecks.delete(rootSessionId);
    this.pausedOnUserSilenceChecks.delete(rootSessionId);
    // A lead the user stopped manually is never woken by the watch.
    if (
      leadSession.interruptReason === "user" ||
      this.sessions.wasManualAbort(rootSessionId) ||
      this.inbox.isPaused(rootSessionId)
    ) {
      return { ok: false };
    }
    // Work already landed (PR merged / delivered) or session wrapped up: rigor gaps are moot,
    // a notice would only confuse the user into thinking the task is unfinished.
    if (
      leadSession.delivery?.state === "delivered" ||
      leadSession.delivery?.pr?.state === "merged" ||
      leadSession.outcome?.state === "can_close"
    ) {
      return { ok: false };
    }
    const boundWorktreePath = leadSession.worktree?.path?.trim() || undefined;
    const boundWorktreeMissing =
      Boolean(boundWorktreePath) && !fs.existsSync(boundWorktreePath!);
    if (
      leadSession.outcome?.state === "done" &&
      (boundWorktreeMissing ||
        (leadSession.delivery?.archivable === true &&
          leadSession.delivery?.state === "none"))
    ) {
      return { ok: false };
    }
    const descendants = this.collectDescendantAgents(rootSessionId);
    if (
      this.heavyWaitByChildSession.has(rootSessionId) ||
      descendants.some(
        (a) =>
          ACTIVE_AGENT_STATUSES.has(a.status) ||
          this.getHeavyWaitForRecord(a) !== undefined,
      )
    ) {
      return { ok: false };
    }
    // If the session's dedicated worktree was deleted (e.g. after PR merge cleanup) and no
    // unmerged coding subagent worktrees remain on disk, never fall back to checking the main
    // checkout HEAD (which may carry unrelated commits merged by others).
    if (boundWorktreeMissing) {
      const hasLiveSubagentWorktree = descendants.some(
        (a) =>
          isAgentIsolationInfo(a.isolation) &&
          a.isolation.status !== "discarded" &&
          a.isolation.status !== "applied" &&
          a.isolation.status !== "no_changes" &&
          Boolean(a.isolation.worktreePath) &&
          fs.existsSync(a.isolation.worktreePath),
      );
      if (!hasLiveSubagentWorktree) {
        return { ok: false };
      }
    }
    return {
      ok: true,
      leadSession,
      descendants,
      ...(boundWorktreePath ? { boundWorktreePath } : {}),
      boundWorktreeMissing,
    };
  }

  /**
   * Silence watch: when all agents under `rootSessionId` and the lead session itself
   * are idle, checks merge rigor readiness on the workspace; if required verdicts are missing,
   * wakes the lead once per `(rootSessionId, headSha|treeHash, missingKinds)` fingerprint.
   *
   * Triggered on teammate delivery, on lead turn end / idle, and by the maintenance
   * sweep. A check that finds the lead running is deferred (not dropped); concurrent calls
   * for the same root share one evaluation, and a call arriving mid-evaluation re-runs it once.
   */
  checkSilenceWatch(rootSessionId: string): Promise<SilenceWatchResult> {
    const inFlight = this.silenceChecksInFlight.get(rootSessionId);
    if (inFlight) {
      this.silenceRecheckRequested.add(rootSessionId);
      return inFlight;
    }
    const run = (async () => {
      try {
        let result: SilenceWatchResult;
        let woken = false;
        do {
          this.silenceRecheckRequested.delete(rootSessionId);
          result = await this.evaluateSilenceWatch(rootSessionId);
          woken ||= result.woken;
        } while (this.silenceRecheckRequested.has(rootSessionId) && !this.shuttingDown);
        return woken === result.woken ? result : { ...result, woken };
      } finally {
        this.silenceChecksInFlight.delete(rootSessionId);
        this.silenceRecheckRequested.delete(rootSessionId);
      }
    })();
    this.silenceChecksInFlight.set(rootSessionId, run);
    return run;
  }

  /**
   * Suppresses silence watch for `sessionId`'s root after an explicit full stop
   * so stopped work never wakes the lead until new work dispatches or mutates files.
   */
  suppressSilenceWatch(sessionId?: string): void {
    if (!sessionId || sessionId === "all" || sessionId === "default") return;
    const rootId = this.resolveRootSessionId(sessionId);
    if (!rootId || rootId === "default") return;
    this.silenceSuppressedRoots.add(rootId);
    this.pendingSilenceChecks.delete(rootId);
    this.pausedOnUserSilenceChecks.delete(rootId);
  }

  /** Lifts a prior full-stop silence-watch suppression when new work starts. */
  clearSilenceWatchSuppression(sessionId?: string): void {
    if (!sessionId || sessionId === "all" || sessionId === "default") return;
    const rootId = this.resolveRootSessionId(sessionId);
    if (!rootId || rootId === "default") return;
    this.silenceSuppressedRoots.delete(rootId);
  }

  private async evaluateSilenceWatch(rootSessionId: string): Promise<SilenceWatchResult> {
    const initial = this.checkSilenceLeadEligibility(rootSessionId);
    if (!initial.ok) {
      return { woken: false };
    }
    const { leadSession, descendants, boundWorktreePath, boundWorktreeMissing } = initial;

    const cwd =
      boundWorktreePath && !boundWorktreeMissing ? boundWorktreePath : leadSession.cwd;
    type SilenceTeamModeLike = {
      getStatus?: (
        sessionId: string,
        cwd?: string,
      ) => { readonly mode?: string };
      getRigorStatus?: (options?: {
        readonly sessionId?: string;
        readonly cwd?: string;
      }) => {
        readonly raised?: string;
        readonly predictedLevel?: string;
        readonly deliveryTarget?: "auto" | "pr";
      };
      checkSessionRigorReadiness?: (
        sessionId: string,
        options?: { readonly cwd?: string },
      ) => Promise<{
        readonly ok: boolean;
        readonly level: string;
        readonly hasChanges: boolean;
        readonly headSha?: string;
        readonly treeHash?: string;
        readonly deliveryTarget?: "auto" | "pr";
        readonly missing: readonly {
          readonly kind: string;
          readonly roles: readonly string[];
          readonly command: string;
          readonly reason: string;
        }[];
        readonly blockedReason?: string;
        readonly targets: readonly {
          readonly label: string;
          readonly headSha?: string;
          readonly treeHash?: string;
          readonly readiness: {
            readonly ok: boolean;
            readonly missing: readonly { readonly kind: string }[];
          };
        }[];
      }>;
      checkMergeReadiness?: (input: {
        readonly cwd?: string;
        readonly headSha?: string;
        readonly files: readonly string[];
        readonly patch?: string;
        readonly sessionId?: string;
      }) => Promise<{
        readonly ok: boolean;
        readonly level: string;
        readonly missing: readonly {
          readonly kind: string;
          readonly roles: readonly string[];
          readonly command: string;
          readonly reason: string;
        }[];
        readonly blockedReason?: string;
      }>;
    };

    const teamModeSvc =
      this.kernel.services.tryGet<SilenceTeamModeLike>("teamMode") ??
      this.kernel.services.tryGet<SilenceTeamModeLike>("team.mode");
    if (!teamModeSvc?.checkSessionRigorReadiness && !teamModeSvc?.checkMergeReadiness) {
      return { woken: false };
    }

    const metaDeliveryTarget =
      typeof leadSession.metadata?.deliveryTarget === "string"
        ? leadSession.metadata.deliveryTarget.trim().toLowerCase()
        : undefined;
    const rigorStatus = teamModeSvc.getRigorStatus?.({ sessionId: rootSessionId, cwd });
    const deliveryTarget =
      rigorStatus?.deliveryTarget ??
      (metaDeliveryTarget === "pr" || metaDeliveryTarget === "auto"
        ? metaDeliveryTarget
        : undefined);
    const hasStrictSignal =
      rigorStatus?.raised === "strict" || rigorStatus?.predictedLevel === "strict";

    if (descendants.length === 0 && deliveryTarget !== "pr" && !hasStrictSignal) {
      return { woken: false };
    }

    let level: string;
    let missing: readonly {
      readonly kind: string;
      readonly roles: readonly string[];
      readonly command: string;
      readonly reason: string;
    }[];
    let fingerprint: string;

    if (teamModeSvc.checkSessionRigorReadiness) {
      const readiness = await teamModeSvc.checkSessionRigorReadiness(rootSessionId, { cwd });
      if (!readiness.hasChanges || readiness.ok || readiness.missing.length === 0) {
        return { woken: false };
      }
      if (descendants.length === 0) {
        const teamStatus = teamModeSvc.getStatus?.(rootSessionId, cwd);
        if (readiness.level !== "strict" && teamStatus?.mode !== "on") {
          return { woken: false };
        }
      }
      level = readiness.level;
      missing = readiness.missing;
      const failedTargets = readiness.targets.filter(
        (t) => !t.readiness.ok && t.readiness.missing.length > 0,
      );
      if (failedTargets.length === 1 && failedTargets[0]!.label === "workspace") {
        const only = failedTargets[0]!;
        const versionKey = only.treeHash ?? only.headSha ?? "none";
        const kinds = Array.from(new Set(only.readiness.missing.map((m) => m.kind))).sort();
        fingerprint = `${versionKey}:${kinds.join(",")}`;
      } else if (failedTargets.length > 0) {
        fingerprint = [...failedTargets]
          .sort((a, b) => a.label.localeCompare(b.label))
          .map((t) => {
            const ver = t.treeHash ?? t.headSha ?? "none";
            const kinds = Array.from(new Set(t.readiness.missing.map((m) => m.kind))).sort();
            return `${t.label}@${ver}:${kinds.join(",")}`;
          })
          .join("|");
      } else {
        const versionKey = readiness.treeHash ?? readiness.headSha ?? "none";
        const kinds = Array.from(new Set(readiness.missing.map((m) => m.kind))).sort();
        fingerprint = `${versionKey}:${kinds.join(",")}`;
      }
    } else {
      const snapshot = await captureGitTargetSnapshot(cwd);
      if (!snapshot.isGitRepo) {
        return { woken: false };
      }
      const { files, patch } = await collectWorkspaceChanges(cwd);
      if (files.length === 0) {
        return { woken: false };
      }
      const readiness = await teamModeSvc.checkMergeReadiness!({
        cwd,
        ...(snapshot.headCommit ? { headSha: snapshot.headCommit } : {}),
        files,
        ...(patch ? { patch } : {}),
        sessionId: rootSessionId,
      });
      if (readiness.ok || readiness.missing.length === 0) {
        return { woken: false };
      }
      level = readiness.level;
      missing = readiness.missing;
      const versionKey = snapshot.treeHash ?? snapshot.headCommit ?? "none";
      const kinds = Array.from(new Set(readiness.missing.map((m) => m.kind))).sort();
      fingerprint = `${versionKey}:${kinds.join(",")}`;
    }

    const missingKinds = Array.from(new Set(missing.map((m) => m.kind))).sort();
    const seen = await this.loadSilenceFingerprints(rootSessionId);
    if (seen.has(fingerprint)) {
      return { woken: false, fingerprint, missing: missingKinds };
    }
    // Synchronous recheck right before consuming the fingerprint and enqueueing.
    // No await between this recheck and `seen.add(fingerprint)`.
    const recheck = this.checkSilenceLeadEligibility(rootSessionId);
    if (!recheck.ok) {
      return { woken: false };
    }
    seen.add(fingerprint);
    await this.saveSilenceFingerprints(rootSessionId, seen);

    const englishMissing = missing.map((m) => {
      const rolesText = m.roles.length > 0 ? m.roles.join(", ") : "none available";
      const reason =
        m.roles.length > 0
          ? `Missing ${m.kind} verdict (eligible roles: ${rolesText})`
          : `Missing ${m.kind} verdict and all eligible roles are disabled`;
      const command =
        m.roles.length > 0
          ? `Dispatch ${m.roles[0]} to verify the current changes and submit verdict: { outcome: "pass", findings: [] } via yield (do not substitute read-only roles such as scout).`
          : `All eligible roles for ${m.kind} are disabled. Ask the user to re-enable them via \`mira config unset team.guard.forbidRoles\` before dispatching.`;
      return { kind: m.kind, roles: [...m.roles], reason, command };
    });
    const lines = englishMissing.map((m) => `- ${m.reason}. Action: ${m.command}`);
    const message =
      deliveryTarget === "pr"
        ? `Silence watch reminder (delivery=pr): all teammates in this session are idle, but PR delivery does not waive rigor (${level}) verification. Do not offload verification to human review. Missing verdicts:\n${lines.join("\n")}\nCall \`read("team://rigor")\` to inspect the actual changes and missing items, dispatch the required verifiers (\`qa\` / reviewer) and wait for \`pass\` via top-level \`yield\` \`verdict\` before reporting PR delivery; if an exemption is truly needed, call \`team_mode\` (action: "lower_rigor") for user approval.`
        : `Silence watch reminder: all teammates in this session are idle, but rigor (${level}) still requires the following verdicts:\n${lines.join("\n")}`;
    await this.inbox!.enqueue({
      sessionId: rootSessionId,
      kind: "system.notice",
      sourceId: `silence:${fingerprint}`,
      payload: {
        title:
          deliveryTarget === "pr"
            ? "Silence watch: missing rigor verdicts for PR delivery"
            : "Silence watch: missing rigor verdicts",
        message,
        level,
        ...(deliveryTarget ? { deliveryTarget } : {}),
        missing: englishMissing,
        notice: {
          code: "silenceWatch",
          agents: [],
          params: {
            level,
            ...(deliveryTarget ? { deliveryTarget } : {}),
            missing: missing.map((m) => ({ kind: m.kind, roles: [...m.roles] })),
          },
        },
      },
    });
    return { woken: true, fingerprint, missing: missingKinds };
  }

  /**
   * Revalidates a pending `silence:<fingerprint>` inbox notice before delivery.
   * Returns `"keep"` if the notice still holds, `"withdraw"` if stale (active teammate,
   * verdicts now complete, or work already delivered), or `"defer"` if the lead is
   * running / awaiting user and the notice should remain pending.
   */
  async revalidateSilenceNotice(
    sessionId: string,
    _fingerprint: string,
  ): Promise<"keep" | "withdraw" | "defer"> {
    const rootSessionId = this.resolveRootSessionId(sessionId);
    if (!rootSessionId || rootSessionId === "default") {
      return "withdraw";
    }
    const leadSession = this.sessions.getSession(rootSessionId);
    if (!leadSession || leadSession.status === "disposed" || leadSession.archived) {
      return "withdraw";
    }
    if (isToolLessServedModel(leadSession.servedModel)) {
      return "withdraw";
    }
    if (this.silenceSuppressedRoots.has(rootSessionId)) {
      return "withdraw";
    }
    if (this.isSilenceWatchPausedForUser(rootSessionId, leadSession)) {
      this.pausedOnUserSilenceChecks.add(rootSessionId);
      return "defer";
    }
    if (leadSession.status === "running") {
      this.pendingSilenceChecks.add(rootSessionId);
      return "defer";
    }
    if (
      leadSession.status !== "idle" ||
      leadSession.interruptReason === "user" ||
      this.sessions.wasManualAbort(rootSessionId) ||
      this.inbox?.isPaused(rootSessionId)
    ) {
      return "defer";
    }
    if (
      leadSession.delivery?.state === "delivered" ||
      leadSession.delivery?.pr?.state === "merged" ||
      leadSession.outcome?.state === "can_close"
    ) {
      return "withdraw";
    }
    const boundWorktreePath = leadSession.worktree?.path?.trim() || undefined;
    const boundWorktreeMissing =
      Boolean(boundWorktreePath) && !fs.existsSync(boundWorktreePath!);
    if (
      leadSession.outcome?.state === "done" &&
      (boundWorktreeMissing ||
        (leadSession.delivery?.archivable === true &&
          leadSession.delivery?.state === "none"))
    ) {
      return "withdraw";
    }
    const descendants = this.collectDescendantAgents(rootSessionId);
    if (descendants.some((a) => ACTIVE_AGENT_STATUSES.has(a.status))) {
      return "withdraw";
    }
    if (boundWorktreeMissing) {
      const hasLiveSubagentWorktree = descendants.some(
        (a) =>
          isAgentIsolationInfo(a.isolation) &&
          a.isolation.status !== "discarded" &&
          a.isolation.status !== "applied" &&
          a.isolation.status !== "no_changes" &&
          Boolean(a.isolation.worktreePath) &&
          fs.existsSync(a.isolation.worktreePath),
      );
      if (!hasLiveSubagentWorktree) {
        return "withdraw";
      }
    }

    const cwd =
      boundWorktreePath && !boundWorktreeMissing ? boundWorktreePath : leadSession.cwd;
    type RevalidateTeamModeLike = {
      checkSessionRigorReadiness?: (
        sessionId: string,
        options?: { readonly cwd?: string },
      ) => Promise<{
        readonly ok: boolean;
        readonly hasChanges: boolean;
        readonly missing: readonly unknown[];
      }>;
      checkMergeReadiness?: (input: {
        readonly cwd?: string;
        readonly headSha?: string;
        readonly files: readonly string[];
        readonly patch?: string;
        readonly sessionId?: string;
      }) => Promise<{
        readonly ok: boolean;
        readonly missing: readonly unknown[];
      }>;
    };
    const teamModeSvc =
      this.kernel.services.tryGet<RevalidateTeamModeLike>("teamMode") ??
      this.kernel.services.tryGet<RevalidateTeamModeLike>("team.mode");
    if (teamModeSvc?.checkSessionRigorReadiness) {
      const readiness = await teamModeSvc.checkSessionRigorReadiness(rootSessionId, { cwd });
      if (!readiness.hasChanges || readiness.ok || readiness.missing.length === 0) {
        return "withdraw";
      }
    } else if (teamModeSvc?.checkMergeReadiness) {
      const snapshot = await captureGitTargetSnapshot(cwd);
      if (!snapshot.isGitRepo) {
        return "withdraw";
      }
      const { files, patch } = await collectWorkspaceChanges(cwd);
      if (files.length === 0) {
        return "withdraw";
      }
      const readiness = await teamModeSvc.checkMergeReadiness({
        cwd,
        ...(snapshot.headCommit ? { headSha: snapshot.headCommit } : {}),
        files,
        ...(patch ? { patch } : {}),
        sessionId: rootSessionId,
      });
      if (readiness.ok || readiness.missing.length === 0) {
        return "withdraw";
      }
    }

    // Synchronous post-check after async readiness evaluation.
    const latestLead = this.sessions.getSession(rootSessionId);
    if (!latestLead || latestLead.status === "disposed" || latestLead.archived) {
      return "withdraw";
    }
    if (this.isSilenceWatchPausedForUser(rootSessionId, latestLead)) {
      this.pausedOnUserSilenceChecks.add(rootSessionId);
      return "defer";
    }
    if (latestLead.status === "running") {
      this.pendingSilenceChecks.add(rootSessionId);
      return "defer";
    }
    if (this.hasActiveDescendantAgents(rootSessionId)) {
      return "withdraw";
    }
    return "keep";
  }

  /**
   * Releases a withdrawn silence-watch fingerprint from both memory and persisted kv
   * so a genuine later gap can notify again.
   */
  async releaseSilenceFingerprint(
    sessionId: string,
    fingerprint: string,
  ): Promise<void> {
    const rootSessionId = this.resolveRootSessionId(sessionId);
    if (!rootSessionId || rootSessionId === "default" || !fingerprint) return;
    const cached = this.silenceNoticeFingerprints.get(rootSessionId);
    if (cached) {
      if (!cached.delete(fingerprint)) return;
      await this.saveSilenceFingerprints(rootSessionId, cached);
      return;
    }
    const loaded = await this.loadSilenceFingerprints(rootSessionId);
    if (!loaded.delete(fingerprint)) return;
    await this.saveSilenceFingerprints(rootSessionId, loaded);
  }

  private async loadSilenceFingerprints(rootSessionId: string): Promise<Set<string>> {
    const cached = this.silenceNoticeFingerprints.get(rootSessionId);
    if (cached) return cached;
    const loaded = new Set<string>();
    const store = this.kernel.services.tryGet<Store>("store");
    if (store?.kv) {
      try {
        const raw = await store.kv.get<unknown>(`${SILENCE_WATCH_KV_PREFIX}${rootSessionId}`);
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (typeof item === "string" && item.length > 0) {
              loaded.add(item);
            }
          }
        }
      } catch {
        // Ignore kv read errors; fall back to in-memory set.
      }
    }
    this.silenceNoticeFingerprints.set(rootSessionId, loaded);
    return loaded;
  }

  private async saveSilenceFingerprints(
    rootSessionId: string,
    seen: Set<string>,
  ): Promise<void> {
    const list = [...seen];
    const bounded =
      list.length > SILENCE_WATCH_MAX_FINGERPRINTS
        ? list.slice(list.length - SILENCE_WATCH_MAX_FINGERPRINTS)
        : list;
    if (bounded.length !== list.length) {
      seen.clear();
      for (const item of bounded) seen.add(item);
    }
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store?.kv) return;
    try {
      await store.kv.set(`${SILENCE_WATCH_KV_PREFIX}${rootSessionId}`, bounded);
    } catch {
      // Ignore kv write errors; in-memory set remains authoritative for current process.
    }
  }

  private isSilenceWatchPausedForUser(
    rootSessionId: string,
    leadSession: SessionSummary,
  ): boolean {
    const activityState = leadSession.activity?.state;
    if (activityState === "waiting_input" || activityState === "waiting_approval") {
      return true;
    }
    const outcome = leadSession.outcome;
    const isMissingOutcomeFallback =
      outcome?.source === "fallback" &&
      outcome.state === "needs_user" &&
      outcome.summary === MISSING_OUTCOME_FALLBACK_SUMMARY;
    if (
      !isMissingOutcomeFallback &&
      (outcome?.state === "needs_user" || outcome?.state === "blocked")
    ) {
      return true;
    }
    const asks = this.kernel.services.tryGet<{
      listPending?: (sessionId?: string) => readonly unknown[];
    }>("asks");
    if ((asks?.listPending?.(rootSessionId)?.length ?? 0) > 0) {
      return true;
    }
    return false;
  }

  private scheduleSilenceResumeAfterUserStateChange(sessionId: string): void {
    const rootId = this.resolveRootSessionId(sessionId);
    if (!rootId || rootId === "default" || !this.pausedOnUserSilenceChecks.has(rootId)) {
      return;
    }
    queueMicrotask(() => {
      if (this.shuttingDown || !this.pausedOnUserSilenceChecks.has(rootId)) return;
      const lead = this.sessions.getSession(rootId);
      if (!lead || lead.status === "disposed" || lead.archived) {
        this.pausedOnUserSilenceChecks.delete(rootId);
        return;
      }
      if (this.isSilenceWatchPausedForUser(rootId, lead)) {
        return;
      }
      this.pausedOnUserSilenceChecks.delete(rootId);
      if (lead.status === "running") {
        this.pendingSilenceChecks.add(rootId);
      } else if (lead.status === "idle") {
        void this.checkSilenceWatch(rootId).catch(() => {});
      }
    });
  }

  private normalizeWorkspacePath(raw?: string): string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    try {
      return fs.realpathSync(trimmed);
    } catch {
      return path.resolve(trimmed);
    }
  }

  private collectSessionWorkspacePaths(
    sessionId: string | undefined,
    extraCwd?: string,
  ): Set<string> {
    const paths = new Set<string>();
    const add = (p?: string) => {
      const norm = this.normalizeWorkspacePath(p);
      if (norm) paths.add(norm);
    };
    add(extraCwd);
    if (sessionId) {
      const sess = this.sessions.getSession(sessionId);
      add(sess?.cwd);
      add(sess?.projectCwd);
      add(sess?.worktree?.repoRoot);
      add(sess?.worktree?.path);
    }
    return paths;
  }

  private recordMatchesWorkspacePaths(
    rec: AgentRecord,
    targetPaths: ReadonlySet<string>,
  ): boolean {
    if (targetPaths.size === 0) return true;
    const recPaths = this.collectSessionWorkspacePaths(rec.parentSessionId);
    const recRoot = this.resolveRootSessionId(rec.parentSessionId);
    if (recRoot && recRoot !== rec.parentSessionId) {
      for (const p of this.collectSessionWorkspacePaths(recRoot)) {
        recPaths.add(p);
      }
    }
    if (rec.childSessionId) {
      for (const p of this.collectSessionWorkspacePaths(rec.childSessionId)) {
        recPaths.add(p);
      }
    }
    if (isAgentIsolationInfo(rec.isolation)) {
      const isoRepo = this.normalizeWorkspacePath(rec.isolation.repoRoot);
      const isoWt = this.normalizeWorkspacePath(rec.isolation.worktreePath);
      if (isoRepo) recPaths.add(isoRepo);
      if (isoWt) recPaths.add(isoWt);
    }
    if (recPaths.size === 0) return false;
    for (const candidate of recPaths) {
      if (targetPaths.has(candidate)) return true;
    }
    return false;
  }

  /**
   * Lists structured verification verdicts recorded on agents, filtered by session or cwd,
   * plus optional cross-session verdicts in the same workspace recorded against the exact
   * same commit/tree. Returned newest first (`verdict.at` descending).
   */
  listVerdicts(filter?: {
    readonly sessionId?: string;
    readonly cwd?: string;
    readonly includeCrossSessionCommit?: {
      readonly headSha: string;
      readonly headTreeHash?: string;
    };
  }): readonly AgentVerdictRecordEntry[] {
    const targetRootId = filter?.sessionId
      ? this.resolveRootSessionId(filter.sessionId)
      : undefined;
    const targetWorkspacePaths = this.collectSessionWorkspacePaths(
      targetRootId ?? filter?.sessionId,
      filter?.cwd,
    );
    const crossCommit = filter?.includeCrossSessionCommit;
    const out: AgentVerdictRecordEntry[] = [];
    for (const rec of this.cache.values()) {
      if (!rec.verdict) continue;
      const recRoot = this.resolveRootSessionId(rec.parentSessionId);
      if (targetRootId) {
        const sameSession =
          rec.parentSessionId === filter?.sessionId || recRoot === targetRootId;
        if (!sameSession) {
          if (
            !crossCommit?.headSha ||
            !verdictMatchesCommit(
              rec.verdict,
              crossCommit.headSha,
              crossCommit.headTreeHash,
            )
          ) {
            continue;
          }
          const recHasSessionInMemory = Boolean(
            this.sessions.getSession(rec.parentSessionId) ||
              (recRoot ? this.sessions.getSession(recRoot) : undefined),
          );
          if (
            targetWorkspacePaths.size > 0 &&
            (recHasSessionInMemory || isAgentIsolationInfo(rec.isolation)) &&
            !this.recordMatchesWorkspacePaths(rec, targetWorkspacePaths)
          ) {
            continue;
          }
        } else if (filter?.cwd && !crossCommit) {
          const parentCwd = this.sessions.getSession(rec.parentSessionId)?.cwd;
          const childCwd = rec.childSessionId
            ? this.sessions.getSession(rec.childSessionId)?.cwd
            : undefined;
          const matched =
            (parentCwd && path.resolve(parentCwd) === path.resolve(filter.cwd)) ||
            (childCwd && path.resolve(childCwd) === path.resolve(filter.cwd)) ||
            this.recordMatchesWorkspacePaths(rec, targetWorkspacePaths);
          if (!matched) continue;
        }
      } else if (filter?.cwd) {
        if (!this.recordMatchesWorkspacePaths(rec, targetWorkspacePaths)) {
          continue;
        }
      }
      out.push({
        agentId: rec.id,
        agentName: rec.name,
        parentSessionId: rec.parentSessionId,
        role: rec.role,
        verdict: rec.verdict,
      });
    }
    out.sort((a, b) => b.verdict.at - a.verdict.at);
    return out;
  }

  /**
   * Working copies a verdict may be bound to, most likely first: the reviewed peer's isolated
   * worktree or session cwd (`reviews`, then `reviewedTargets`), the lead session's working
   * copy, then the reviewer's own worktree/cwd. Without a declared
   * `commit` the first entry is the target; with one, the first entry whose HEAD matches wins,
   * so a verdict on a commit that lives only in the reviewer's or an author's worktree
   * is not rejected against the lead checkout's HEAD.
   */
  private resolveVerdictTargetCwds(rec: AgentRecord, childSessionId: string): string[] {
    const out: string[] = [];
    const add = (cwd: string | undefined): void => {
      if (cwd && !out.includes(cwd)) out.push(cwd);
    };
    const refs = [
      ...(rec.reviews ?? []),
      ...(rec.reviewedTargets ?? []),
    ];
    for (const ref of refs) {
      const peer = this.findAgent(ref, rec.parentSessionId);
      if (!peer) continue;
      if (isAgentIsolationInfo(peer.isolation) && peer.isolation.worktreePath) {
        // Finished isolations without pending changes (no_changes/applied/discarded) leave a
        // worktree frozen at its base commit or removed; prefer originCwd in those states.
        const stale =
          peer.isolation.status === "no_changes" ||
          peer.isolation.status === "applied" ||
          peer.isolation.status === "discarded";
        if (!stale && fs.existsSync(peer.isolation.worktreePath)) add(peer.isolation.worktreePath);
        else add(peer.isolation.originCwd);
      } else if (peer.childSessionId) {
        add(this.sessions.getSession(peer.childSessionId)?.cwd);
      }
    }
    add(this.sessions.getSession(rec.parentSessionId)?.cwd);
    if (isAgentIsolationInfo(rec.isolation) && rec.isolation.worktreePath) {
      add(rec.isolation.worktreePath);
    }
    add(this.sessions.getSession(childSessionId)?.cwd);
    return out;
  }

  /**
   * Called by the `yield` tool (T4) to record structured output or failure.
   */
  async recordYield(
    childSessionId: string,
    payload: {
      readonly data?: unknown;
      readonly error?: string;
      readonly failureReason?: AgentFailureReason;
      readonly verdict?: unknown;
      readonly incrementalFields?: readonly string[];
    },
  ): Promise<{ readonly ok: boolean; readonly error?: string; readonly warning?: string }> {
    const rec = this.getByChildSessionId(childSessionId);
    if (!rec) {
      return { ok: false, error: "Not a subagent session." };
    }
    const st = this.ensureTurnState(rec.id);

    if (payload.error && payload.error.trim().length > 0) {
      const failureReason: AgentFailureReason =
        payload.failureReason && isAgentFailureReason(payload.failureReason)
          ? payload.failureReason
          : "task_failed";
      st.yieldReceived = true;
      st.yieldError = payload.error.trim();
      st.yieldFailureReason = failureReason;
      await this.persist(
        {
          ...rec,
          error: st.yieldError,
          failureReason,
          lastActivityAt: Date.now(),
          lastActivity: `Yielded error (${failureReason}): ${st.yieldError.slice(0, 60)}`,
        },
        false,
      );
      return { ok: true };
    }

    let builtVerdict: AgentVerdict | undefined;
    let verdictCwd: string | undefined;
    let warning: string | undefined;
    if (payload.verdict === undefined) {
      // The verdict channel is the top-level argument only; a verdict-shaped value in
      // `data` would otherwise be silently dropped and never reach merge readiness.
      const isFinal = !payload.incrementalFields || payload.incrementalFields.length === 0;
      if (
        isFinal &&
        (await this.canAgentReviewPeers(rec, this.sessions.getSession(rec.parentSessionId)?.cwd))
      ) {
        if (isMisplacedVerdictData(payload.data)) {
          return { ok: false, error: MISPLACED_VERDICT_ERROR };
        }
        if (!st.verdict) warning = MISSING_VERDICT_WARNING;
      }
    } else {
      const parentCwd = this.sessions.getSession(rec.parentSessionId)?.cwd;
      const canReview = await this.canAgentReviewPeers(rec, parentCwd);
      if (!canReview) {
        return {
          ok: false,
          error: `Role "${rec.role}" is not a peer-review/qa role (reviewsPeers) and cannot submit a structured verdict.`,
        };
      }
      const parsed = parseRawVerdictInput(payload.verdict);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const candidateCwds = this.resolveVerdictTargetCwds(rec, childSessionId);
      let targetCwd = candidateCwds[0];
      let snapshot: GitTargetSnapshot = targetCwd
        ? await captureGitTargetSnapshot(targetCwd)
        : { isGitRepo: false };
      if (parsed.verdict.commit) {
        const declared = parsed.verdict.commit;
        const matches = (s: GitTargetSnapshot): boolean =>
          s.isGitRepo && !!s.headCommit && doesProvidedCommitMatchHead(declared, s.headCommit);
        const firstSnapshot = snapshot;
        const others: string[] = [];
        if (!matches(snapshot)) {
          for (const cwd of candidateCwds.slice(1)) {
            const snap = await captureGitTargetSnapshot(cwd);
            if (matches(snap)) {
              targetCwd = cwd;
              snapshot = snap;
              break;
            }
            if (snap.isGitRepo && snap.headCommit) {
              others.push(`${snap.headCommit.slice(0, 12)} (${cwd})`);
            }
          }
        }
        if (!matches(snapshot) && firstSnapshot.isGitRepo && targetCwd) {
          const resolved = await resolveVerdictCommitInRepo(targetCwd, declared);
          if (resolved) {
            targetCwd = resolved.cwd;
            snapshot = resolved.snapshot;
          }
        }
        if (!matches(snapshot)) {
          if (!firstSnapshot.isGitRepo || !firstSnapshot.headCommit) {
            return {
              ok: false,
              error: `Verdict commit "${declared}" cannot be verified because the target directory is not a git repository with a HEAD commit.`,
            };
          }
          const alsoChecked = others.length > 0 ? ` Other working copies checked: ${others.join(", ")}.` : "";
          return {
            ok: false,
            error: `Verdict commit "${declared}" does not match current HEAD "${firstSnapshot.headCommit.slice(0, 12)}" (${firstSnapshot.headCommit}) or any worktree/branch/PR head in this repository.${alsoChecked} Re-verify against the current commit and submit again.`,
          };
        }
      }
      verdictCwd = targetCwd;
      if (snapshot.isGitRepo && !snapshot.clean) {
        warning = dirtyVerdictWarning(snapshot, parsed.verdict.commit);
      }
      const childSession = this.sessions.getSession(childSessionId);
      const servedModel = resolveAgentServedModel(rec, childSession) ?? rec.model;
      const verdictVendor = vendorOf(servedModel);
      builtVerdict = {
        outcome: parsed.verdict.outcome,
        kind: inferVerdictKindForRole(rec.role),
        ...(snapshot.isGitRepo && snapshot.clean && snapshot.headCommit
          ? { commit: snapshot.headCommit }
          : {}),
        ...(snapshot.isGitRepo && !snapshot.clean && snapshot.treeHash
          ? { treeHash: snapshot.treeHash }
          : {}),
        findings: parsed.verdict.findings,
        role: rec.role,
        ...(verdictVendor ? { vendor: verdictVendor } : {}),
        ...(servedModel ? { servedModel } : {}),
        at: Date.now(),
      };
    }

    let mergedData: unknown = payload.data;
    if (
      payload.incrementalFields &&
      payload.incrementalFields.length > 0 &&
      st.yieldData &&
      typeof st.yieldData === "object" &&
      !Array.isArray(st.yieldData) &&
      payload.data &&
      typeof payload.data === "object" &&
      !Array.isArray(payload.data)
    ) {
      mergedData = {
        ...(st.yieldData as Record<string, unknown>),
        ...(payload.data as Record<string, unknown>),
      };
    }

    st.yieldReceived = true;
    st.yieldData = mergedData;
    if (builtVerdict) {
      st.verdict = builtVerdict;
    }
    await this.persist(
      {
        ...rec,
        yieldData: mergedData,
        failureReason: undefined,
        ...(builtVerdict ? { verdict: builtVerdict } : {}),
        reportedEarly: false,
        ...(rec.reasonCode === "reported_early"
          ? { reasonCode: undefined, reasonText: undefined }
          : {}),
        lastActivityAt: Date.now(),
        lastActivity: builtVerdict
          ? `Delivered verdict: ${builtVerdict.outcome}`
          : "Delivered structured output",
      },
      false,
    );

    // Publish so other hosts' merge checks see it.
    // Best effort and detached: the local record stays authoritative for Mira itself.
    if (builtVerdict && verdictCwd) {
      const published = builtVerdict;
      const nextSeq = (this.verdictPublishSeq.get(rec.id) ?? 0) + 1;
      this.verdictPublishSeq.set(rec.id, nextSeq);
      const slot =
        nextSeq > 1
          ? `${rec.id}-r${nextSeq}`
          : rec.verdict
            ? `${rec.id}-${published.at.toString(36)}`
            : undefined;
      void publishSharedVerdictDetailed(verdictCwd, published, {
        id: rec.id,
        ...(slot ? { slot } : {}),
        name: rec.name ?? rec.id,
        tool: "mira",
      }).then((res) => {
        if (res.status === "failed") {
          console.warn(`[agents] shared verdict not published for ${rec.id}: ${res.reason}`);
        }
      });
    }

    if (builtVerdict?.outcome === "pass") {
      const teamModeSvc =
        this.kernel.services.tryGet<{
          passGuardGate?: (sessionId: string, gateName: string) => void;
        }>("teamMode") ??
        this.kernel.services.tryGet<{
          passGuardGate?: (sessionId: string, gateName: string) => void;
        }>("team.mode");
      if (teamModeSvc?.passGuardGate) {
        const rootSid = this.resolveRootSessionId(rec.parentSessionId);
        if (builtVerdict.kind === "review") {
          teamModeSvc.passGuardGate(rec.parentSessionId, "review");
          teamModeSvc.passGuardGate(rec.parentSessionId, "reviewFirstGate");
          if (rootSid !== rec.parentSessionId) {
            teamModeSvc.passGuardGate(rootSid, "review");
            teamModeSvc.passGuardGate(rootSid, "reviewFirstGate");
          }
        } else if (builtVerdict.kind === "gate") {
          teamModeSvc.passGuardGate(rec.parentSessionId, "qa");
          if (rootSid !== rec.parentSessionId) {
            teamModeSvc.passGuardGate(rootSid, "qa");
          }
        }
      }
    }

    return warning ? { ok: true, warning } : { ok: true };
  }

  async markStalled(
    agentId: string,
    stall: {
      readonly code: "stalled" | "stalled_external_wait";
      readonly minutes: number;
      readonly reasonText: string;
    },
  ): Promise<AgentRecord | undefined> {
    const rec = this.cache.get(agentId);
    if (!rec || (rec.status !== "running" && rec.status !== "waiting_approval")) {
      return undefined;
    }
    if (this.getHeavyWaitForRecord(rec)) {
      return rec;
    }
    const updated: AgentRecord = {
      ...rec,
      stalled: true,
      stalledAt: Date.now(),
      stallReason: stall.reasonText,
      reasonText: stall.reasonText,
      reasonCode: stall.code,
      reasonParams: { minutes: stall.minutes },
    };
    await this.persist(updated, true);
    return updated;
  }

  /**
   * Clears the stalled marker once the agent shows new activity.
   * Returns the record to persist; callers spread their own activity fields on top.
   */
  private withStallCleared(rec: AgentRecord): AgentRecord {
    if (rec.stalled !== true) return rec;
    return {
      ...rec,
      ...CLEARED_STALL_FIELDS,
      reasonText: undefined,
      reasonCode: undefined,
      reasonParams: undefined,
    };
  }

  private computeResultDeliveryKey(record: AgentRecord): {
    readonly turnSeq: number;
    readonly deliveryKey: string;
  } {
    const turnSeq = this.turnState.get(record.id)?.turnSeq ?? 0;
    const deliveryKey = `${record.id}:c${record.continuationCount}:t${turnSeq}:${record.status}`;
    return { turnSeq, deliveryKey };
  }

  private async deliverResultToParent(
    record: AgentRecord,
    extraSection?: string,
  ): Promise<void> {
    if (!this.inbox) return;
    if (!record.parentSessionId || record.parentSessionId === "default") return;
    const parentSession = this.sessions.getSession(record.parentSessionId);
    if (parentSession?.status === "disposed") return;

    const st = this.ensureTurnState(record.id);
    const { turnSeq, deliveryKey } = this.computeResultDeliveryKey(record);
    if (st.deliveredResultKeys.has(deliveryKey)) {
      return;
    }
    st.deliveredResultKeys.add(deliveryKey);

    const durationMs =
      record.endedAt !== undefined
        ? Math.max(0, record.endedAt - record.startedAt)
        : Math.max(0, Date.now() - record.startedAt);

    const reportedEarly = isAgentReportedEarly(record);
    const completed = isAgentCompleted(record);
    const continuable = CONTINUABLE_AGENT_STATUSES.has(record.status);
    const inPlaceRecoverable = this.isAgentInPlaceRecoverable(record);
    const reason: Pick<AgentRecord, "reasonText" | "reasonCode" | "reasonParams"> =
      record.reasonCode
        ? {
            reasonCode: record.reasonCode,
            ...(record.reasonText ? { reasonText: record.reasonText } : {}),
            ...(record.reasonParams ? { reasonParams: record.reasonParams } : {}),
          }
        : resolveAgentOutcomeReason(record, { reportedEarly });
    const reasonText = reason.reasonText;

    let body: string;
    if (record.status === "failed") {
      const baseErr = reasonText ?? `Error: ${record.error ?? "Unknown error"}`;
      if (record.failureReason) {
        const language = this.configStore?.read().language;
        const t = createScopedTranslator(AGENT_LOCALE_CATALOGS, language);
        const label = formatFailureReasonLabel(record.failureReason, language);
        body = t("delivery.failureReason", {
          reason: record.failureReason,
          label,
          error: baseErr,
        });
      } else {
        body = baseErr;
      }
    } else if (record.status === "aborted") {
      const partial = this.turnState.get(record.id)?.textOut.trim();
      const reasonLine =
        reasonText ?? "回合被用户或系统中断，可继续追问或改派。";
      body = partial
        ? `${reasonLine}\n\n中断前部分输出：\n${partial}`
        : reasonLine;
    } else if (record.status === "killed" || record.status === "expired") {
      body = reasonText ?? "(no output)";
    } else if (record.yieldData !== undefined) {
      if (reportedEarly) {
        const summary =
          typeof record.yieldData === "object" && record.yieldData !== null
            ? String((record.yieldData as Record<string, unknown>).summary ?? "")
            : String(record.yieldData);
        body = `${reasonText}\n\n${summary}`.trim();
      } else {
        const view = this.leadYieldView(record);
        body =
          typeof view === "string"
            ? view
            : `\`\`\`json\n${JSON.stringify(view, null, 2)}\n\`\`\``;
      }
    } else {
      body = "(no output)";
    }

    if (extraSection && extraSection.trim().length > 0) {
      body = `${body}\n\n${extraSection.trim()}`;
    }

    // Attach host-verified browser facts via an independent envelope field
    let hostFacts: import("@mira/ui-api").BrowserHostFacts | undefined;
    if (record.childSessionId) {
      const browserSvc = this.kernel.services.tryGet<
        import("./browser/index.ts").BrowserService
      >("browser");
      if (browserSvc) {
        try {
          hostFacts = await browserSvc.finalizeAgentHostFacts(record.childSessionId);
          // Close the subagent's tabs once finalState is captured, except explicitly chosen
          // profiles; leave manual/taken-over tabs open for the user!
          if (
            hostFacts &&
            (hostFacts.contextKind !== "named" || hostFacts.profile === "default")
          ) {
            const ownedTabs = browserSvc.listTabs({ sessionId: record.childSessionId });
            for (const t of ownedTabs) {
              if (t.controlState === "agent" || t.controlState === "idle") {
                await browserSvc.closeTab(t.id);
              }
            }
          }
        } catch {
          // best-effort hostFacts finalization
        }
      }
    }

    if (hostFacts) {
      const hostFactsBlock = [
        "[Host-Verified Browser Facts — authoritative over subagent text on conflict]",
        "```json",
        JSON.stringify(hostFacts, null, 2),
        "```",
      ].join("\n");
      body = `${body}\n\n${hostFactsBlock}`;
    }

    const statusLabel =
      record.status === "idle"
        ? reportedEarly
          ? "Reported Early"
          : "Completed"
        : record.status === "failed"
          ? "Failed"
          : record.status === "killed"
            ? "Killed"
            : record.status === "expired"
              ? "Expired"
              : "Aborted";

    try {
      await this.inbox.enqueue({
        sessionId: record.parentSessionId,
        kind: "agent.result",
        sourceId: record.id,
        payload: {
          title: `${statusLabel}: ${record.name} (${record.role})`,
          name: record.name,
          agentId: record.id,
          ...(record.childSessionId ? { childSessionId: record.childSessionId } : {}),
          role: record.role,
          ...(record.model ? { model: record.model } : {}),
          status: record.status,
          reportedEarly,
          completed,
          ...(reasonText ? { reasonText } : {}),
          ...(record.failureReason ? { failureReason: record.failureReason } : {}),
          ...(reason.reasonCode ? { reasonCode: reason.reasonCode } : {}),
          ...(reason.reasonParams ? { reasonParams: reason.reasonParams } : {}),
          ...(record.termination ? { termination: record.termination } : {}),
          ...(record.modelSwitch ? { modelSwitch: record.modelSwitch } : {}),
          durationMs,
          continuable,
          inPlaceRecoverable,
          refUrl: `agent://${record.id}`,
          turnSeq,
          continuationCount: record.continuationCount,
          deliveryKey,
          ...(hostFacts ? { hostFacts } : {}),
          body,
        },
      });
    } catch (err) {
      st.deliveredResultKeys.delete(deliveryKey);
      console.error("[agent-service] Failed to enqueue agent result to parent inbox:", {
        agentId: record.id,
        parentSessionId: record.parentSessionId,
        status: record.status,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async message(
    idOrName: string,
    text: string,
    options?: {
      readonly parentSessionId?: string;
      readonly fromAgentId?: string;
      readonly preserveDirectFix?: boolean;
    },
  ): Promise<AgentRecord> {
    const rec = this.findAgent(idOrName, options?.parentSessionId);
    if (!rec) {
      throw new Error(`Agent "${idOrName}" not found.`);
    }
    const t = createScopedTranslator(
      AGENT_LOCALE_CATALOGS,
      this.configStore?.read().language,
    );
    if (this.isolationLocks.has(rec.id)) {
      throw new Error(t("error.mergingInProgress"));
    }
    if (this.reclaimingWorktrees.has(rec.id)) {
      throw new Error(t("error.reclaimingWorktree"));
    }
    if (TERMINAL_AGENT_STATUSES.has(rec.status)) {
      if (rec.status !== "failed" || !this.isAgentInPlaceRecoverable(rec)) {
        if (rec.status === "failed") {
          if (!rec.childSessionId) {
            throw new Error(
              `Agent "${rec.name}" (${rec.id}) is in terminal state "failed" and cannot be continued in-place because it has no child session. Run \`mira agents redispatch ${rec.id}\` or spawn a new agent instead; transcript remains readable via history://${rec.id}.`,
            );
          }
          const failedChildCheck = this.inspectChildSessionResumability(rec);
          if (!failedChildCheck.ok) {
            throw new Error(
              t(
                failedChildCheck.reason === "incomplete_metadata"
                  ? "error.cannotContinueMissingRestrictions"
                  : "error.cannotContinueFailedMissingSession",
                { name: rec.name, id: rec.id },
              ),
            );
          }
          if (isAgentIsolationInfo(rec.isolation)) {
            if (rec.isolation.status === "discarded") {
              throw new Error(t("error.worktreeDiscarded"));
            }
            if (!fs.existsSync(rec.isolation.worktreePath)) {
              throw new Error(t("error.worktreeCleanedUp"));
            }
          }
          throw new Error(
            t("error.cannotContinueFailedRuntime", { name: rec.name, id: rec.id }),
          );
        }
        throw new Error(
          `Agent "${rec.name}" (${rec.id}) is in terminal state "${rec.status}" and cannot be continued. Run \`mira agents redispatch ${rec.id}\` or spawn a new agent instead; transcript remains readable via history://${rec.id}.`,
        );
      }
    }

    const cleanText = text.trim();
    if (!cleanText) {
      throw new Error("Message text must not be empty.");
    }

    // If this agent was waiting on the lead via `ask`, deliver the answer directly!
    const waiting = this.waitingOnLead.get(rec.id);
    if (waiting?.resolve) {
      this.waitingOnLead.delete(rec.id);
      const updated: AgentRecord = {
        ...rec,
        continuationCount: rec.continuationCount + 1,
        lastActivityAt: Date.now(),
        lastActivity: "Received answer from lead",
      };
      await this.persist(updated, true);
      waiting.resolve(cleanText);
      return updated;
    }

    const nextCount = rec.continuationCount + 1;
    const prefix = options?.fromAgentId
      ? `[Message from peer agent ${options.fromAgentId}]\n\n`
      : "";
    const formattedText = `${prefix}${cleanText}`;

    if (rec.status === "queued") {
      const updated: AgentRecord = {
        ...rec,
        assignment: `${rec.assignment}\n\n${formattedText}`,
        continuationCount: nextCount,
        lastActivityAt: Date.now(),
      };
      await this.persist(updated, true);
      return updated;
    }

    if (rec.status === "aborted" && !rec.childSessionId) {
      if (!options?.fromAgentId) {
        this.clearSilenceWatchSuppression(rec.parentSessionId);
      }
      const requeued: AgentRecord = {
        ...rec,
        status: "queued",
        endedAt: undefined,
        error: undefined,
        failureReason: undefined,
        termination: undefined,
        reasonText: undefined,
        reasonCode: undefined,
        reasonParams: undefined,
        dismissedAt: undefined,
        assignment: `${rec.assignment}\n\n${formattedText}`,
        continuationCount: nextCount,
        lastActivityAt: Date.now(),
        lastActivity: "Queued",
      };
      await this.persist(requeued, true);
      if (!options?.fromAgentId) {
        await appendTeamStoredEvent(
          this.kernel,
          this.resolveRootSessionId(rec.parentSessionId),
          {
            at: Date.now(),
            kind: "resumed",
            from: "lead",
            to: rec.name,
            summary: t("event.resumed", {
              name: rec.name,
              snippet: cleanText.replace(/\s+/g, " ").slice(0, 96),
            }),
            ref: `agent://${rec.name}`,
          },
        );
      }
      if (!this.queueOrder.includes(requeued.id)) {
        this.queueOrder.push(requeued.id);
        this.schedulerState.queuedAtByAgentId[requeued.id] = requeued.lastActivityAt;
        await this.persistSchedulerState();
      }
      await this.promoteQueuedAgents();
      return this.cache.get(requeued.id) ?? requeued;
    }

    if (!rec.childSessionId) {
      throw new Error(`Agent "${rec.name}" has no active child session.`);
    }
    const childCheck = this.inspectChildSessionResumability(rec);
    if (!childCheck.ok) {
      throw new Error(
        t(
          childCheck.reason === "incomplete_metadata"
            ? "error.cannotContinueMissingRestrictions"
            : "error.cannotContinueMissingSession",
          {
            name: rec.name,
            id: rec.id,
          },
        ),
      );
    }

    if (rec.status === "running" || rec.status === "waiting_approval") {
      const updated: AgentRecord = {
        ...rec,
        continuationCount: nextCount,
        lastActivityAt: Date.now(),
        lastActivity: "Queued follow-up message",
      };
      await this.persist(updated, true);
      this.enqueueOrSteerRunningAgent(updated, formattedText, "followup");
      return updated;
    }

    // Guard isolated worktree state before resuming an idle/aborted agent.
    let nextIsolation = rec.isolation;
    if (isAgentIsolationInfo(rec.isolation)) {
      if (rec.isolation.status === "discarded") {
        throw new Error(t("error.worktreeDiscarded"));
      }
      if (!fs.existsSync(rec.isolation.worktreePath)) {
        throw new Error(t("error.worktreeCleanedUp"));
      }
      if (rec.isolation.status !== "active") {
        nextIsolation = {
          ...rec.isolation,
          status: "active",
          error: undefined,
        } as unknown as Readonly<Record<string, unknown>>;
      }
    }

    // idle, aborted, or in-place recoverable failed -> resume running!
    // Note: ordinary `message()` follow-ups from lead or peers preserve `directFix`
    // and `reviewedTargets`; clearing happens only in `redispatch()` and new dispatches.
    if (!options?.fromAgentId) {
      this.clearSilenceWatchSuppression(rec.parentSessionId);
    }
    const resumed: AgentRecord = {
      ...rec,
      status: "running",
      ...(nextIsolation !== rec.isolation ? { isolation: nextIsolation } : {}),
      yieldData: undefined,
      endedAt: undefined,
      error: undefined,
      failureReason: undefined,
      termination: undefined,
      reasonText: undefined,
      reasonCode: undefined,
      reasonParams: undefined,
      dismissedAt: undefined,
      ...CLEARED_STALL_FIELDS,
      continuationCount: nextCount,
      lastActivityAt: Date.now(),
      lastActivity: "Continuing task",
    };
    await this.persist(resumed, true);
    if (!options?.fromAgentId) {
      await appendTeamStoredEvent(
        this.kernel,
        this.resolveRootSessionId(rec.parentSessionId),
        {
          at: Date.now(),
          kind: "resumed",
          from: "lead",
          to: resumed.name,
          summary: t("event.continued", {
            name: resumed.name,
            snippet: cleanText.replace(/\s+/g, " ").slice(0, 96),
          }),
          ref: `agent://${resumed.name}`,
        },
      );
    }
    this.runAgentTurn(resumed.id, formattedText);
    return resumed;
  }

  collectDescendantAgents(parentSessionId?: string): AgentRecord[] {
    if (!parentSessionId || parentSessionId === "all") {
      return [...this.cache.values()].sort(
        (a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id),
      );
    }
    const collected: AgentRecord[] = [];
    const seenAgentIds = new Set<string>();
    const seenSessionIds = new Set<string>([parentSessionId]);
    const queue: string[] = [parentSessionId];

    while (queue.length > 0) {
      const currentParentSid = queue.shift()!;
      for (const rec of this.cache.values()) {
        if (rec.parentSessionId !== currentParentSid || seenAgentIds.has(rec.id)) {
          continue;
        }
        seenAgentIds.add(rec.id);
        collected.push(rec);
        if (rec.childSessionId && !seenSessionIds.has(rec.childSessionId)) {
          seenSessionIds.add(rec.childSessionId);
          queue.push(rec.childSessionId);
        }
      }
    }

    return collected.sort(
      (a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id),
    );
  }

  private async recordTermination(
    rec: AgentRecord,
    now: number,
    options?: {
      readonly by?: AgentTerminationBy;
      readonly trigger?: string;
      readonly value?: string | number;
      readonly reason?: string;
      readonly notifyParent?: boolean;
    },
  ): Promise<AgentTerminationRecord> {
    const trimmedReason = options?.reason?.trim();
    const term: AgentTerminationRecord = {
      by: options?.by ?? "user",
      trigger: options?.trigger ?? "manual",
      ...(options?.value !== undefined ? { value: options.value } : {}),
      ...(trimmedReason ? { reason: trimmedReason } : {}),
      at: now,
    };
    const parentCwd = this.sessions.getSession(rec.parentSessionId)?.cwd;
    const isVerifier = await this.canAgentReviewPeers(rec, parentCwd).catch(() => false);
    if (!isVerifier) return term;

    const rootId = this.resolveRootSessionId(rec.parentSessionId);
    const kind = inferVerdictKindForRole(rec.role);
    const actor = formatTerminationActorLabel(term.by);
    const reasonDesc = term.reason
      ? `原因：${term.reason}`
      : term.value !== undefined
        ? `触发：${term.trigger}=${String(term.value)}`
        : "未填写原因";
    const summary = `核验员 ${rec.name}（${rec.role}）已被${actor}终止（${reasonDesc}），严谨度仍缺 ${kind} 结论，请补派合格核验员`;

    await appendTeamStoredEvent(this.kernel, rootId, {
      at: now,
      kind: "escalate",
      from: rec.name,
      summary,
      ref: `agent://${rec.name}`,
    }).catch(() => {});

    if (
      options?.notifyParent !== false &&
      this.inbox &&
      rec.parentSessionId &&
      rec.parentSessionId !== "default"
    ) {
      const enReasonDesc = term.reason
        ? `reason: ${term.reason}`
        : term.value !== undefined
          ? `trigger: ${term.trigger}=${String(term.value)}`
          : "no reason provided";
      const enMessage = `Verifier ${rec.name} (${rec.role}) was terminated by ${term.by} (${enReasonDesc}). Rigor still requires a ${kind} verdict; dispatch a qualified verifier (do not substitute read-only roles such as scout).`;
      await this.inbox
        .enqueue({
          sessionId: rec.parentSessionId,
          kind: "system.notice",
          sourceId: `verifier-terminated:${rec.id}`,
          payload: {
            title: "Verifier terminated — replacement required",
            message: enMessage,
            agentId: rec.id,
            agentName: rec.name,
            role: rec.role,
            termination: term,
            missingKind: kind,
            notice: {
              code: "verifierTerminated",
              agents: [{ id: rec.id, name: rec.name, role: rec.role }],
              params: { missingKind: kind },
            },
          },
        })
        .catch(() => {});
    }
    return term;
  }

  private async recordUserAgentAction(params: {
    readonly rootSessionId: string;
    readonly action:
      | "redispatch"
      | "stop"
      | "stopAll"
      | "switchModel"
      | "kill"
      | "killAll";
    readonly targets: readonly Pick<AgentRecord, "id" | "name" | "role">[];
    readonly resultAgent?: Pick<AgentRecord, "id" | "name" | "role" | "model">;
    readonly model?: string;
    readonly inPlace?: boolean;
    readonly continued?: boolean;
    readonly at?: number;
  }): Promise<void> {
    const { rootSessionId, action, targets, resultAgent } = params;
    if (!rootSessionId || rootSessionId === "default" || targets.length === 0) {
      return;
    }
    const rootSess = this.sessions.getSession(rootSessionId);
    if (rootSess?.status === "disposed") {
      return;
    }
    const at = params.at ?? Date.now();
    const hhmm = formatLocalHHMM(at);
    const t = createScopedTranslator(
      AGENT_LOCALE_CATALOGS,
      this.configStore?.read().language,
    );
    const primary = targets[0]!;
    const formatTargetList = (
      list: readonly Pick<AgentRecord, "name" | "role">[],
    ): string => {
      const shown = list.slice(0, 3).map((a) => `${a.name}(${a.role})`);
      const suffix =
        list.length > 3
          ? t("userAction.moreTargets", {
              more: list.length - 3,
              total: list.length,
            })
          : "";
      return `${shown.join(t("userAction.listSeparator"))}${suffix}`;
    };

    let summary: string;
    switch (action) {
      case "redispatch":
        if (params.inPlace) {
          const modelPart = params.model
            ? t("userAction.modelSuffix", { model: params.model })
            : "";
          summary = t("userAction.redispatchInPlace", {
            time: hhmm,
            name: primary.name,
            role: primary.role,
            modelPart,
          });
        } else if (resultAgent) {
          summary = t("userAction.redispatchToResult", {
            time: hhmm,
            name: primary.name,
            role: primary.role,
            resultRole: resultAgent.role,
            resultName: resultAgent.name,
            resultId: resultAgent.id,
          });
        } else {
          summary = t("userAction.redispatch", {
            time: hhmm,
            name: primary.name,
            role: primary.role,
          });
        }
        break;
      case "stop":
        summary = t("userAction.stop", {
          time: hhmm,
          name: primary.name,
          role: primary.role,
        });
        break;
      case "stopAll":
        summary = t("userAction.stopAll", {
          time: hhmm,
          count: targets.length,
          targets: formatTargetList(targets),
        });
        break;
      case "switchModel": {
        const continuedPart = params.continued
          ? t("userAction.continuedSuffix")
          : "";
        summary = t("userAction.switchModel", {
          time: hhmm,
          name: primary.name,
          role: primary.role,
          model: params.model ?? t("userAction.unknownModel"),
          continuedPart,
        });
        break;
      }
      case "kill":
        summary = t("userAction.kill", {
          time: hhmm,
          name: primary.name,
          role: primary.role,
        });
        break;
      case "killAll":
        summary = t("userAction.killAll", {
          time: hhmm,
          count: targets.length,
          targets: formatTargetList(targets),
        });
        break;
    }

    const refTarget = resultAgent ?? primary;
    const refUrl = `agent://${primary.name}`;

    if (this.inbox) {
      await this.inbox
        .enqueue({
          sessionId: rootSessionId,
          kind: "system.notice",
          sourceId: `user-action:${action}:${primary.id}:${at}`,
          payload: {
            nonWaking: true,
            priority: "low",
            actor: "user",
            action,
            at,
            localTime: hhmm,
            agentId: primary.id,
            agentName: primary.name,
            role: primary.role,
            ...(resultAgent
              ? {
                  resultAgentId: resultAgent.id,
                  resultAgentName: resultAgent.name,
                  resultRole: resultAgent.role,
                }
              : {}),
            refUrl: `agent://${refTarget.id}`,
            title: summary,
            body: summary,
          },
          createdAt: at,
        })
        .catch(() => {});
    }

    await appendTeamStoredEvent(this.kernel, rootSessionId, {
      at,
      kind: "user_action",
      from: "user",
      to: primary.name,
      summary,
      ref: refUrl,
    }).catch(() => {});
  }

  async notifyLead(
    idOrName: string,
    note?: string,
  ): Promise<{ readonly ok: true }> {
    const rec = this.findAgent(idOrName);
    if (!rec) {
      throw new Error(`Agent "${idOrName}" not found.`);
    }
    const rootSessionId = this.resolveRootSessionId(rec.parentSessionId);
    if (!rootSessionId || rootSessionId === "default") {
      throw new Error(`Parent lead session "${rootSessionId}" is not available.`);
    }
    const rootSess = this.sessions.getSession(rootSessionId);
    if (!rootSess || rootSess.status === "disposed") {
      throw new Error(`Parent lead session "${rootSessionId}" is not available.`);
    }
    const t = createScopedTranslator(
      AGENT_LOCALE_CATALOGS,
      this.configStore?.read().language,
    );
    const trimmedNote = note?.trim();
    const takeoverLabel = (() => {
      if (!rec.takenOverBy) return "";
      if (rec.takenOverBy === "lead") {
        return t("notifyLead.takenOverByLead");
      }
      const taker = this.findAgent(rec.takenOverBy);
      const takerDesc = taker
        ? `${taker.name} (${taker.role}, ${taker.id})`
        : rec.takenOverBy;
      return t("notifyLead.takenOverByAgent", { taker: takerDesc });
    })();
    const reasonLabel = rec.failureReason
      ? t("notifyLead.failureReasonPart", { reason: rec.failureReason })
      : "";
    const title = t("notifyLead.title", {
      name: rec.name,
      role: rec.role,
    });
    const body = trimmedNote
      ? t("notifyLead.bodyWithNote", {
          name: rec.name,
          role: rec.role,
          status: rec.status,
          reasonLabel,
          takeoverLabel,
          note: trimmedNote,
        })
      : t("notifyLead.body", {
          name: rec.name,
          role: rec.role,
          status: rec.status,
          reasonLabel,
          takeoverLabel,
        });

    const at = Date.now();
    if (this.inbox) {
      await this.inbox.enqueue({
        sessionId: rootSessionId,
        kind: "agent.message",
        sourceId: `tell-lead:${rec.id}:${at}`,
        payload: {
          title,
          body,
          name: rec.name,
          agentId: rec.id,
          agentName: rec.name,
          role: rec.role,
          status: rec.status,
          ...(rec.failureReason ? { failureReason: rec.failureReason } : {}),
          ...(rec.takenOverBy ? { takenOverBy: rec.takenOverBy } : {}),
          refUrl: `agent://${rec.id}`,
          fromUser: true,
        },
        createdAt: at,
      });
    } else {
      const res = this.sessions.enqueuePrompt(
        rootSessionId,
        { text: body },
        { source: "user" },
      );
      if (!res.queued) {
        void res.turn.catch(() => {});
      }
    }

    const hhmm = formatLocalHHMM(at);
    await appendTeamStoredEvent(this.kernel, rootSessionId, {
      at,
      kind: "user_action",
      from: "user",
      to: rec.name,
      summary: trimmedNote
        ? t("notifyLead.eventSummaryWithNote", {
            time: hhmm,
            name: rec.name,
            role: rec.role,
            note: trimmedNote.slice(0, 80),
          })
        : t("notifyLead.eventSummary", {
            time: hhmm,
            name: rec.name,
            role: rec.role,
          }),
      ref: `agent://${rec.name}`,
    }).catch(() => {});

    return { ok: true };
  }

  async tellLead(
    idOrName: string,
    note?: string,
  ): Promise<{ readonly ok: true }> {
    return this.notifyLead(idOrName, note);
  }

  async stop(
    idOrName: string,
    termination?: {
      readonly by?: AgentTerminationBy;
      readonly trigger?: string;
      readonly value?: string | number;
      readonly reason?: string;
      readonly origin?: "user" | "lead" | "system";
    },
  ): Promise<AgentRecord> {
    const rec = this.findAgent(idOrName);
    if (!rec) {
      throw new Error(`Agent "${idOrName}" not found.`);
    }
    if (!ACTIVE_AGENT_STATUSES.has(rec.status)) {
      return rec;
    }
    const qIdx = this.queueOrder.indexOf(rec.id);
    if (qIdx >= 0) {
      this.queueOrder.splice(qIdx, 1);
    }
    delete this.schedulerState.queuedAtByAgentId[rec.id];
    await this.clearHeldApproval(rec.id);
    await this.clearApprovalGrant(rec.id);
    const st = this.turnState.get(rec.id);
    if (st) {
      st.postTurnQueue.length = 0;
    }
    const now = Date.now();
    const termRecord = await this.recordTermination(rec, now, {
      by: termination?.by ?? "user",
      trigger: termination?.trigger ?? "stop",
      ...(termination?.value !== undefined ? { value: termination.value } : {}),
      ...(termination?.reason ? { reason: termination.reason } : {}),
    });
    const aborted: AgentRecord = {
      ...rec,
      status: "aborted",
      ...resolveAgentOutcomeReason({ status: "aborted", termination: termRecord }),
      termination: termRecord,
      endedAt: now,
      lastActivityAt: now,
      lastActivity: "Stopped",
    };
    await this.persist(aborted, true);
    if (rec.childSessionId) {
      await this.sessions
        .abort(rec.childSessionId, {
          cascade: true,
          cascadeTermination: {
            by: termRecord.by,
            trigger: "parent_stopped",
            reason: termRecord.reason
              ? `上级队员「${rec.name}」已被停止（${termRecord.reason}）`
              : `上级队员「${rec.name}」已被停止`,
          },
        })
        .catch(() => {});
      // Wait briefly for child session to settle out of "running" so immediate follow-up `message()` won't hit SESSION_BUSY
      const deadline = Date.now() + 500;
      while (
        Date.now() < deadline &&
        this.sessions.getSession(rec.childSessionId)?.status === "running"
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    this.waitingOnLead.delete(rec.id);
    this.notifyWaiters(aborted);
    await this.flushDeferredAuthorsForReviewer(aborted);
    if (termination?.origin === "user") {
      await this.recordUserAgentAction({
        rootSessionId: this.resolveRootSessionId(rec.parentSessionId),
        action: "stop",
        targets: [aborted],
        at: now,
      });
    }
    await this.promoteQueuedAgents();
    this.scheduleSilenceWatchForParent(aborted.parentSessionId);
    return aborted;
  }

  /**
   * Read-only preview returning the exact active agents that `stopAll` will stop
   * (recursive descendant expansion including archived parents, matching seed IDs/names).
   */
  previewStopAllTargets(options?: {
    readonly sessionId?: string;
    readonly agentIds?: readonly string[];
  }): AgentRecord[] {
    const idFilter =
      options?.agentIds && options.agentIds.length > 0
        ? new Set(options.agentIds)
        : undefined;
    const allDescendants = this.collectDescendantAgents(options?.sessionId);
    let targetPool: AgentRecord[];
    if (!idFilter) {
      targetPool = allDescendants;
    } else {
      // Match seed agents by id or name, then expand to all their nested descendants
      // (even if a matched parent agent is already idle/aborted).
      const matchedIds = new Set<string>();
      const sessionQueue: string[] = [];
      const seenSessions = new Set<string>();
      for (const rec of allDescendants) {
        if (idFilter.has(rec.id) || idFilter.has(rec.name)) {
          matchedIds.add(rec.id);
          if (rec.childSessionId && !seenSessions.has(rec.childSessionId)) {
            seenSessions.add(rec.childSessionId);
            sessionQueue.push(rec.childSessionId);
          }
        }
      }
      while (sessionQueue.length > 0) {
        const parentSid = sessionQueue.shift()!;
        for (const rec of allDescendants) {
          if (rec.parentSessionId !== parentSid || matchedIds.has(rec.id)) continue;
          matchedIds.add(rec.id);
          if (rec.childSessionId && !seenSessions.has(rec.childSessionId)) {
            seenSessions.add(rec.childSessionId);
            sessionQueue.push(rec.childSessionId);
          }
        }
      }
      targetPool = allDescendants.filter((rec) => matchedIds.has(rec.id));
    }
    return targetPool.filter((rec) => ACTIVE_AGENT_STATUSES.has(rec.status));
  }

  /**
   * Read-only preview returning the exact agents that `killAll` will terminate
   * (recursive descendant expansion including archived parents, respecting `activeOnly`).
   */
  previewKillAllTargets(options?: {
    readonly sessionId?: string;
    readonly activeOnly?: boolean;
  }): AgentRecord[] {
    const activeOnly = options?.activeOnly === true;
    return this.collectDescendantAgents(options?.sessionId).filter(
      (rec) =>
        rec.status !== "killed" &&
        (!activeOnly || ACTIVE_AGENT_STATUSES.has(rec.status)),
    );
  }

  async stopAll(options?: {
    readonly sessionId?: string;
    readonly agentIds?: readonly string[];
    readonly origin?: "user" | "lead" | "system";
    /** Suppresses parent wake-ups (deferred flushes, verifier-terminated notice, silence watch on full stop). */
    readonly suppressWakeups?: boolean;
    readonly termination?: {
      readonly by?: AgentTerminationBy;
      readonly trigger?: string;
      readonly value?: string | number;
      readonly reason?: string;
    };
  }): Promise<{
    readonly stoppedCount: number;
    readonly agents: readonly AgentRecord[];
  }> {
    const idFilter =
      options?.agentIds && options.agentIds.length > 0
        ? new Set(options.agentIds)
        : undefined;
    const isFullStop = !idFilter;
    const suppressWakeups = options?.suppressWakeups === true;
    const candidates = this.previewStopAllTargets({
      ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options?.agentIds ? { agentIds: options.agentIds } : {}),
    });
    const isSubagentSession = Boolean(
      options?.sessionId && this.getByChildSessionId(options.sessionId),
    );
    if (suppressWakeups && isFullStop) {
      if (!isSubagentSession) {
        this.suppressSilenceWatch(options?.sessionId);
      }
      const allDescendants = this.collectDescendantAgents(options?.sessionId);
      for (const rec of allDescendants) {
        this.waitingOnLead.delete(rec.id);
        this.remindedWaiters.delete(rec.id);
        this.deferredAuthorDeliveries.delete(rec.id);
      }
    }
    if (candidates.length === 0) {
      return { stoppedCount: 0, agents: [] };
    }

    const targetIdSet = new Set(candidates.map((r) => r.id));
    for (let i = this.queueOrder.length - 1; i >= 0; i--) {
      if (targetIdSet.has(this.queueOrder[i]!)) {
        this.queueOrder.splice(i, 1);
      }
    }
    for (const id of targetIdSet) {
      delete this.schedulerState.queuedAtByAgentId[id];
      await this.clearHeldApproval(id);
      await this.clearApprovalGrant(id);
    }

    const now = Date.now();
    const abortedRecords: AgentRecord[] = [];
    for (const rec of candidates) {
      const st = this.turnState.get(rec.id);
      if (st) {
        st.postTurnQueue.length = 0;
      }
      this.waitingOnLead.delete(rec.id);
      this.remindedWaiters.delete(rec.id);
      this.deferredAuthorDeliveries.delete(rec.id);
      const termRecord = await this.recordTermination(rec, now, {
        by: options?.termination?.by ?? "user",
        trigger: options?.termination?.trigger ?? "stop_all",
        ...(options?.termination?.value !== undefined
          ? { value: options.termination.value }
          : {}),
        ...(options?.termination?.reason ? { reason: options.termination.reason } : {}),
        notifyParent: !suppressWakeups,
      });
      const aborted: AgentRecord = {
        ...rec,
        status: "aborted",
        ...CLEARED_STALL_FIELDS,
        ...resolveAgentOutcomeReason({ status: "aborted", termination: termRecord }),
        termination: termRecord,
        endedAt: now,
        lastActivityAt: now,
        lastActivity: "Stopped",
      };
      await this.persist(aborted, true);
      abortedRecords.push(aborted);
    }

    const childSessionIds = candidates
      .map((r) => r.childSessionId)
      .filter((sid): sid is string => Boolean(sid));
    if (childSessionIds.length > 0) {
      await Promise.allSettled(
        childSessionIds.map((sid) =>
          this.sessions.abort(sid, { cascade: false }),
        ),
      );
      const deadline = Date.now() + 500;
      while (
        Date.now() < deadline &&
        childSessionIds.some(
          (sid) => this.sessions.getSession(sid)?.status === "running",
        )
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    for (const aborted of abortedRecords) {
      this.notifyWaiters(aborted);
      if (!suppressWakeups) {
        await this.flushDeferredAuthorsForReviewer(aborted);
      }
    }
    if (options?.origin === "user") {
      const byRoot = new Map<string, AgentRecord[]>();
      for (const aborted of abortedRecords) {
        const rootId = this.resolveRootSessionId(aborted.parentSessionId);
        const list = byRoot.get(rootId) ?? [];
        list.push(aborted);
        byRoot.set(rootId, list);
      }
      for (const [rootId, list] of byRoot) {
        await this.recordUserAgentAction({
          rootSessionId: rootId,
          action: "stopAll",
          targets: list,
          at: now,
        });
      }
    }
    await this.promoteQueuedAgents();
    if (!suppressWakeups || !isFullStop || isSubagentSession) {
      for (const parentId of new Set(abortedRecords.map((a) => a.parentSessionId))) {
        this.scheduleSilenceWatchForParent(parentId);
      }
    }
    return { stoppedCount: abortedRecords.length, agents: abortedRecords };
  }

  async inspectIsolationDiff(idOrName: string): Promise<SanitizedAgentDiffInspection> {
    const rec = this.findAgent(idOrName);
    if (!rec) {
      throw new Error(`Agent "${idOrName}" not found.`);
    }
    const t = createScopedTranslator(
      AGENT_LOCALE_CATALOGS,
      this.configStore?.read().language,
    );
    const inspected = await inspectSanitizedAgentDiff(rec);
    if (!inspected) {
      throw new Error(t("error.notIsolated", { name: rec.name, id: rec.id }));
    }
    return inspected;
  }

  async handleIsolation(
    idOrName: string,
    action: "apply" | "discard" | "status",
    applyOptions?: AgentIsolationApplyOptions,
  ): Promise<AgentIsolationActionResult> {
    const rec = this.findAgent(idOrName);
    if (!rec) {
      throw new Error(`Agent "${idOrName}" not found.`);
    }
    if (!isAgentIsolationInfo(rec.isolation)) {
      throw new Error(`Agent "${rec.name}" (${rec.id}) does not use an isolated worktree.`);
    }
    if (action === "status") {
      return {
        ok: true,
        action: "status",
        agentId: rec.id,
        isolation: rec.isolation,
        message: `Isolation status: ${rec.isolation.status} (${rec.isolation.branch})`,
      };
    }

    const t = createScopedTranslator(
      AGENT_LOCALE_CATALOGS,
      this.configStore?.read().language,
    );
    if (action === "apply" && ACTIVE_AGENT_STATUSES.has(rec.status)) {
      throw new Error(
        t("error.activeCannotMerge", { name: rec.name, status: rec.status }),
      );
    }
    if (this.isolationLocks.has(rec.id)) {
      throw new Error(t("error.mergingInProgress"));
    }
    if (this.reclaimingWorktrees.has(rec.id)) {
      throw new Error(t("error.reclaimingWorktreeRetry"));
    }

    const git = this.kernel.services.tryGet<GitService>("git");
    if (!git) {
      throw new Error("GitService is unavailable.");
    }

    this.isolationLocks.add(rec.id);
    let result: AgentIsolationActionResult;
    let parentSid = rec.parentSessionId;
    try {
      const latest = this.cache.get(rec.id) ?? rec;
      parentSid = latest.parentSessionId;
      if (action === "apply" && ACTIVE_AGENT_STATUSES.has(latest.status)) {
        throw new Error(
          t("error.activeCannotMerge", {
            name: latest.name,
            status: latest.status,
          }),
        );
      }

      result =
        action === "apply"
          ? await applyAgentIsolation({
              git,
              record: latest,
              configStore: this.configStore,
              ...(applyOptions ? { applyOptions } : {}),
            })
          : await discardAgentIsolation({ git, record: latest });

      const now = Date.now();
      const resolvedPatch =
        action === "discard" || (action === "apply" && result.ok);
      const updated: AgentRecord = {
        ...latest,
        isolation: result.isolation as unknown as Readonly<Record<string, unknown>>,
        ...(result.isolation.linesAdded !== undefined
          ? { linesAdded: result.isolation.linesAdded }
          : {}),
        ...(result.isolation.linesRemoved !== undefined
          ? { linesRemoved: result.isolation.linesRemoved }
          : {}),
        ...(resolvedPatch && latest.status === "failed" && !latest.dismissedAt
          ? { dismissedAt: now }
          : {}),
        lastActivityAt: now,
        lastActivity:
          action === "apply"
            ? result.ok
              ? "Isolation patch applied"
              : "Isolation apply conflict"
            : "Isolation discarded",
      };
      await this.persist(updated, true);
    } finally {
      this.isolationLocks.delete(rec.id);
    }
    if (action === "apply" && result.ok) {
      const appliedRec = this.cache.get(rec.id) ?? rec;
      const added = result.isolation.linesAdded ?? appliedRec.linesAdded;
      const removed = result.isolation.linesRemoved ?? appliedRec.linesRemoved;
      await appendTeamStoredEvent(
        this.kernel,
        this.resolveRootSessionId(parentSid),
        {
          at: Date.now(),
          kind: "applied",
          from: appliedRec.name,
          summary: t("event.merged", { added, removed }),
          ref: `agent://${appliedRec.name}/files`,
        },
      );
      await this.enforceRetainedAppliedWorktreeCap(parentSid);
    }
    return result;
  }

  resolveRootSessionId(sessionId: string): string {
    let cur = sessionId;
    const visited = new Set<string>([cur]);
    while (true) {
      const parentAgent = this.getByChildSessionId(cur);
      if (!parentAgent?.parentSessionId || visited.has(parentAgent.parentSessionId)) {
        return cur;
      }
      cur = parentAgent.parentSessionId;
      visited.add(cur);
    }
  }

  private scheduleWorktreeReclaim(
    git: GitService,
    agentId: string,
    isolation: AgentIsolationInfo,
  ): Promise<void> {
    const existing = this.worktreeReclaimTasks.get(agentId);
    if (existing) return existing;
    this.reclaimingWorktrees.add(agentId);
    const next = this.worktreeReclaimChain
      .catch(() => {})
      .then(async () => {
        await cleanupWorktreeAndBranch(git, isolation);
      });
    this.worktreeReclaimChain = next.catch(() => {});
    const tracked = next.finally(() => {
      this.reclaimingWorktrees.delete(agentId);
      this.worktreeReclaimTasks.delete(agentId);
    });
    this.worktreeReclaimTasks.set(agentId, tracked);
    return tracked;
  }

  private async enforceRetainedAppliedWorktreeCap(
    sessionId: string,
    maxRetained = MAX_RETAINED_APPLIED_WORKTREES,
  ): Promise<number> {
    const git = this.kernel.services.tryGet<GitService>("git");
    if (!git) return 0;
    const rootId = this.resolveRootSessionId(sessionId);
    const retained = this.collectDescendantAgents(rootId)
      .filter(
        (a) =>
          a.status === "idle" &&
          !this.isolationLocks.has(a.id) &&
          !this.reclaimingWorktrees.has(a.id) &&
          isAgentIsolationInfo(a.isolation) &&
          (a.isolation.status === "applied" || a.isolation.status === "no_changes") &&
          fs.existsSync(a.isolation.worktreePath) &&
          this.findLiveAgentsInsideWorktree(a.id, a.isolation.worktreePath).length === 0,
      )
      .sort(
        (a, b) =>
          (a.endedAt ?? a.lastActivityAt) - (b.endedAt ?? b.lastActivityAt) ||
          a.startedAt - b.startedAt,
      );

    const excess = retained.length - Math.max(0, maxRetained);
    if (excess <= 0) return 0;

    const tasks: Promise<void>[] = [];
    let cleaned = 0;
    for (const victim of retained.slice(0, excess)) {
      if (!isAgentIsolationInfo(victim.isolation)) continue;
      if (this.isolationLocks.has(victim.id) || this.reclaimingWorktrees.has(victim.id)) {
        continue;
      }
      tasks.push(this.scheduleWorktreeReclaim(git, victim.id, victim.isolation));
      cleaned += 1;
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
    return cleaned;
  }

  /** Cleans up all retained `applied + idle` worktrees under a session tree (e.g. when team batch ends). */
  async cleanupAppliedIdleWorktrees(sessionId: string): Promise<number> {
    const cleaned = await this.enforceRetainedAppliedWorktreeCap(sessionId, 0);
    const rootId = this.resolveRootSessionId(sessionId);
    const inflight = this.collectDescendantAgents(rootId)
      .map((a) => this.worktreeReclaimTasks.get(a.id))
      .filter((t): t is Promise<void> => t !== undefined);
    if (inflight.length > 0) {
      await Promise.allSettled(inflight);
    }
    return cleaned;
  }

  async kill(
    idOrName: string,
    termination?: {
      readonly by?: AgentTerminationBy;
      readonly trigger?: string;
      readonly value?: string | number;
      readonly reason?: string;
      readonly origin?: "user" | "lead" | "system";
    },
  ): Promise<AgentRecord> {
    const rec = this.findAgent(idOrName);
    if (!rec) {
      throw new Error(`Agent "${idOrName}" not found.`);
    }
    if (rec.status === "killed") return rec;
    const now = Date.now();
    const termRecord = await this.recordTermination(rec, now, {
      by: termination?.by ?? "user",
      trigger: termination?.trigger ?? "kill",
      ...(termination?.value !== undefined ? { value: termination.value } : {}),
      ...(termination?.reason ? { reason: termination.reason } : {}),
    });
    const killed: AgentRecord = {
      ...rec,
      status: "killed",
      ...resolveAgentOutcomeReason({ status: "killed", termination: termRecord }),
      termination: termRecord,
      ...CLEARED_STALL_FIELDS,
      endedAt: now,
      lastActivityAt: now,
      lastActivity: "Killed",
    };
    await this.persist(killed, true);
    this.waitingOnLead.delete(rec.id);
    await this.clearHeldApproval(rec.id);
    await this.clearApprovalGrant(rec.id);
    delete this.schedulerState.queuedAtByAgentId[rec.id];
    const qIdx = this.queueOrder.indexOf(rec.id);
    if (qIdx >= 0) {
      this.queueOrder.splice(qIdx, 1);
    }
    if (rec.childSessionId) {
      await this.sessions
        .abort(rec.childSessionId, {
          cascade: true,
          cascadeTermination: {
            by: termRecord.by,
            trigger: "parent_killed",
            reason: termRecord.reason
              ? `上级队员「${rec.name}」已被终止（${termRecord.reason}）`
              : `上级队员「${rec.name}」已被终止`,
          },
        })
        .catch(() => {});
      await this.sessions.releaseRuntimeSession(rec.childSessionId).catch(() => {});
    }
    this.deferredAuthorDeliveries.delete(rec.id);
    await this.cleanupIsolatedWorktree(rec);
    this.notifyWaiters(killed);
    await this.flushDeferredAuthorsForReviewer(killed);
    // R6: idle/aborted/failed agents already delivered their terminal card.
    if (ACTIVE_AGENT_STATUSES.has(rec.status)) {
      await this.deliverResultToParent(killed);
    }
    if (termination?.origin === "user") {
      await this.recordUserAgentAction({
        rootSessionId: this.resolveRootSessionId(rec.parentSessionId),
        action: "kill",
        targets: [killed],
        at: now,
      });
    }
    await this.promoteQueuedAgents();
    this.scheduleSilenceWatchForParent(killed.parentSessionId);
    return killed;
  }

  async killAll(options?: {
    readonly sessionId?: string;
    readonly activeOnly?: boolean;
    /** False when the parent session is being disposed: no terminal cards (R7). */
    readonly deliverToParent?: boolean;
    readonly origin?: "user" | "lead" | "system";
    readonly termination?: {
      readonly by?: AgentTerminationBy;
      readonly trigger?: string;
      readonly value?: string | number;
      readonly reason?: string;
    };
  }): Promise<{
    readonly killedCount: number;
    readonly agents: readonly AgentRecord[];
  }> {
    const candidates = this.previewKillAllTargets({
      ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options?.activeOnly !== undefined ? { activeOnly: options.activeOnly } : {}),
    });
    if (candidates.length === 0) {
      return { killedCount: 0, agents: [] };
    }

    const targetIdSet = new Set(candidates.map((r) => r.id));
    for (let i = this.queueOrder.length - 1; i >= 0; i--) {
      if (targetIdSet.has(this.queueOrder[i]!)) {
        this.queueOrder.splice(i, 1);
      }
    }
    for (const id of targetIdSet) {
      delete this.schedulerState.queuedAtByAgentId[id];
      await this.clearHeldApproval(id);
      await this.clearApprovalGrant(id);
    }

    const now = Date.now();
    const killedRecords: AgentRecord[] = [];
    const deliverIds = new Set<string>();
    for (const rec of candidates) {
      const st = this.turnState.get(rec.id);
      if (st) {
        st.postTurnQueue.length = 0;
      }
      this.waitingOnLead.delete(rec.id);
      this.pendingSpecs.delete(rec.id);
      const termRecord = await this.recordTermination(rec, now, {
        by:
          options?.termination?.by ??
          (options?.deliverToParent === false ? "system" : "user"),
        trigger:
          options?.termination?.trigger ??
          (options?.deliverToParent === false ? "session_dispose" : "kill_all"),
        ...(options?.termination?.value !== undefined
          ? { value: options.termination.value }
          : {}),
        ...(options?.termination?.reason
          ? { reason: options.termination.reason }
          : options?.deliverToParent === false
            ? { reason: "父会话已释放，系统自动终止" }
            : {}),
        notifyParent: options?.deliverToParent !== false,
      });
      const killed: AgentRecord = {
        ...rec,
        status: "killed",
        ...resolveAgentOutcomeReason({ status: "killed", termination: termRecord }),
        termination: termRecord,
        ...CLEARED_STALL_FIELDS,
        endedAt: now,
        lastActivityAt: now,
        lastActivity: "Killed",
      };
      await this.persist(killed, true);
      killedRecords.push(killed);
      // R6: only agents still in flight owe the lead a terminal card.
      if (options?.deliverToParent !== false && ACTIVE_AGENT_STATUSES.has(rec.status)) {
        deliverIds.add(rec.id);
      }
    }

    await Promise.allSettled(
      candidates.map(async (rec) => {
        if (rec.childSessionId) {
          await this.sessions
            .abort(rec.childSessionId, { cascade: false })
            .catch(() => {});
          await this.sessions
            .releaseRuntimeSession(rec.childSessionId)
            .catch(() => {});
        }
        await this.cleanupIsolatedWorktree(rec);
      }),
    );

    for (const killed of killedRecords) {
      this.deferredAuthorDeliveries.delete(killed.id);
      this.notifyWaiters(killed);
      if (options?.deliverToParent !== false) {
        await this.flushDeferredAuthorsForReviewer(killed);
      }
      if (deliverIds.has(killed.id)) {
        await this.deliverResultToParent(killed);
      }
    }
    if (options?.origin === "user") {
      const byRoot = new Map<string, AgentRecord[]>();
      for (const killed of killedRecords) {
        const rootId = this.resolveRootSessionId(killed.parentSessionId);
        const list = byRoot.get(rootId) ?? [];
        list.push(killed);
        byRoot.set(rootId, list);
      }
      for (const [rootId, list] of byRoot) {
        await this.recordUserAgentAction({
          rootSessionId: rootId,
          action: "killAll",
          targets: list,
          at: now,
        });
      }
    }
    await this.promoteQueuedAgents();
    if (options?.deliverToParent !== false) {
      for (const parentId of new Set(killedRecords.map((k) => k.parentSessionId))) {
        this.scheduleSilenceWatchForParent(parentId);
      }
    }
    return { killedCount: killedRecords.length, agents: killedRecords };
  }

  async dismiss(options?: {
    readonly id?: string;
    readonly sessionId?: string;
    readonly all?: boolean;
  }): Promise<{
    readonly dismissedCount: number;
    readonly agents: readonly AgentRecord[];
  }> {
    const now = Date.now();
    const targetId = options?.id?.trim();
    if (targetId) {
      const rec = this.findAgent(targetId, options?.sessionId);
      if (!rec) {
        throw new Error(`Agent "${targetId}" not found.`);
      }
      if (ACTIVE_AGENT_STATUSES.has(rec.status)) {
        throw new Error(
          `Agent "${rec.name}" (${rec.id}) is currently active; stop it or resolve its approval before dismissing.`,
        );
      }
      if (this.hasPendingIsolationReview(rec)) {
        throw new Error(
          `Agent "${rec.name}" (${rec.id}) has unreviewed isolated changes; apply or discard its patch first.`,
        );
      }
      if (rec.dismissedAt !== undefined && rec.dismissedAt > 0) {
        return { dismissedCount: 0, agents: [rec] };
      }
      const updated: AgentRecord = {
        ...rec,
        dismissedAt: now,
      };
      await this.clearApprovalGrant(rec.id);
      await this.persist(updated, true);
      if (rec.childSessionId) {
        await this.sessions
          .releaseRuntimeSession(rec.childSessionId)
          .catch(() => {});
      }
      return { dismissedCount: 1, agents: [updated] };
    }

    const sid =
      options?.sessionId && options.sessionId !== "all"
        ? options.sessionId
        : undefined;
    const pool = sid
      ? this.collectDescendantAgents(sid)
      : this.listAgents({ includeArchived: false });
    const candidates = pool.filter(
      (rec) =>
        rec.status === "failed" &&
        !rec.dismissedAt &&
        !ACTIVE_AGENT_STATUSES.has(rec.status) &&
        !this.hasPendingIsolationReview(rec),
    );
    if (candidates.length === 0) {
      return { dismissedCount: 0, agents: [] };
    }
    const updatedList: AgentRecord[] = [];
    for (const rec of candidates) {
      const updated: AgentRecord = {
        ...rec,
        dismissedAt: now,
      };
      await this.clearApprovalGrant(rec.id);
      await this.persist(updated, true);
      if (rec.childSessionId) {
        await this.sessions
          .releaseRuntimeSession(rec.childSessionId)
          .catch(() => {});
      }
      updatedList.push(updated);
    }
    return { dismissedCount: updatedList.length, agents: updatedList };
  }

  async purgeBySession(sessionId: string): Promise<number> {
    if (!sessionId || sessionId === "all") return 0;
    const targets = this.collectDescendantAgents(sessionId);
    if (targets.length === 0) return 0;
    const targetIds = new Set(targets.map((t) => t.id));
    for (let i = this.queueOrder.length - 1; i >= 0; i--) {
      if (targetIds.has(this.queueOrder[i]!)) {
        this.queueOrder.splice(i, 1);
      }
    }
    const store = this.getAgentStore();
    for (const rec of targets) {
      const timer = this.updateThrottleTimers.get(rec.id);
      if (timer) {
        clearTimeout(timer);
        this.updateThrottleTimers.delete(rec.id);
      }
      this.cache.delete(rec.id);
      if (rec.childSessionId) {
        this.childSessionIndex.delete(rec.childSessionId);
      }
      const pSet = this.parentSessionIndex.get(rec.parentSessionId);
      if (pSet) {
        pSet.delete(rec.id);
        if (pSet.size === 0) this.parentSessionIndex.delete(rec.parentSessionId);
      }
      const aSet = this.activeByParentIndex.get(rec.parentSessionId);
      if (aSet) {
        aSet.delete(rec.id);
        if (aSet.size === 0) this.activeByParentIndex.delete(rec.parentSessionId);
      }
      this.pendingSpecs.delete(rec.id);
      this.waitingOnLead.delete(rec.id);
      this.remindedWaiters.delete(rec.id);
      this.deferredAuthorDeliveries.delete(rec.id);
      this.turnState.delete(rec.id);
      this.blockingAgentIds.delete(rec.id);
      delete this.schedulerState.queuedAtByAgentId[rec.id];
      await this.clearHeldApproval(rec.id);
      await this.clearApprovalGrant(rec.id, { includeUsed: true });
      await store.delete(rec.id).catch(() => false);
    }
    return targets.length;
  }

  /**
   * Capability-gated check for whether an agent can switch model/effort and
   * continue in-place on its existing `childSessionId` preserving full prior
   * conversation history. Zero runtime ID hardcoding in L4.
   */
  isAgentInPlaceRecoverable(rec: AgentRecord): boolean {
    if (!rec.childSessionId) return false;
    if (this.reclaimingWorktrees.has(rec.id)) return false;
    if (
      rec.status !== "idle" &&
      rec.status !== "aborted" &&
      rec.status !== "failed"
    ) {
      return false;
    }
    const fastChild = (
      this.sessions as unknown as {
        getSessionRuntimeFast?: (id: string) =>
          | {
              readonly status: string;
              readonly runtimeId: string;
              readonly metadata?: Readonly<Record<string, unknown>>;
            }
          | undefined;
      }
    ).getSessionRuntimeFast?.(rec.childSessionId);
    const child = fastChild ?? this.sessions.getSession(rec.childSessionId);
    if (!child || child.status === "disposed") return false;
    if (!hasCompleteAgentChildMetadata(rec.id, child.metadata)) return false;
    const caps = this.sessions.getRuntimeCapabilities?.(child.runtimeId);
    if (!caps || !caps.modelSwitching || !caps.resumeAfterFailure) {
      return false;
    }
    if (isAgentIsolationInfo(rec.isolation)) {
      if (rec.isolation.status === "discarded") return false;
      if (!fs.existsSync(rec.isolation.worktreePath)) return false;
    }
    return true;
  }

  private resolveContinuationIsolation(
    rec: AgentRecord,
  ): AgentRecord["isolation"] {
    if (!isAgentIsolationInfo(rec.isolation)) return rec.isolation;
    const t = createScopedTranslator(
      AGENT_LOCALE_CATALOGS,
      this.configStore?.read().language,
    );
    if (this.reclaimingWorktrees.has(rec.id)) {
      throw new Error(t("error.reclaimingWorktree"));
    }
    if (rec.isolation.status === "discarded") {
      throw new Error(t("error.worktreeDiscarded"));
    }
    if (!fs.existsSync(rec.isolation.worktreePath)) {
      throw new Error(t("error.worktreeCleanedUp"));
    }
    if (rec.isolation.status !== "active") {
      return {
        ...rec.isolation,
        status: "active",
        error: undefined,
      } as unknown as Readonly<Record<string, unknown>>;
    }
    return rec.isolation;
  }

  /**
   * Switches an agent's model (and optional thinking effort) in-place on its
   * existing `childSessionId`, optionally continuing immediately while
   * preserving full conversation history.
   */
  async switchModel(
    idOrName: string,
    modelSpec: string,
    options?: {
      readonly effort?: string;
      readonly continueTurn?: boolean;
      readonly prompt?: string;
      readonly origin?: "user" | "lead" | "system";
    },
  ): Promise<AgentRecord> {
    const rec = this.findAgent(idOrName);
    if (!rec) {
      throw new Error(`Agent "${idOrName}" not found.`);
    }
    const trimmedModel = modelSpec.trim();
    if (!trimmedModel) {
      throw new Error('A non-empty "model" is required.');
    }
    const t = createScopedTranslator(
      AGENT_LOCALE_CATALOGS,
      this.configStore?.read().language,
    );
    if (this.isolationLocks.has(rec.id)) {
      throw new Error(t("error.mergingInProgress"));
    }
    if (this.reclaimingWorktrees.has(rec.id)) {
      throw new Error(t("error.reclaimingWorktree"));
    }
    if (!rec.childSessionId) {
      throw new Error(t("error.noActiveChildSession", { name: rec.name }));
    }
    const childCheck = this.inspectChildSessionResumability(rec);
    if (!childCheck.ok) {
      throw new Error(
        t("error.cannotSwitchModelMissingRestrictions", {
          name: rec.name,
          id: rec.id,
          model: trimmedModel,
        }),
      );
    }
    if (ACTIVE_AGENT_STATUSES.has(rec.status)) {
      if (options?.continueTurn) {
        await this.stop(rec.id, {
          by: "user",
          trigger: "model_switch",
          reason: "切换模型前自动停止当前回合",
        });
      } else {
        const child = this.sessions.getSession(rec.childSessionId);
        const caps = this.sessions.getRuntimeCapabilities?.(child?.runtimeId);
        if (!caps?.modelSwitching || !caps?.modelSwitchInTurn) {
          throw new Error(
            t("error.runtimeNoInTurnModelSwitch", { name: rec.name }),
          );
        }
      }
    }
    const latest = this.cache.get(rec.id) ?? rec;
    if (!ACTIVE_AGENT_STATUSES.has(latest.status) && !this.isAgentInPlaceRecoverable(latest)) {
      throw new Error(
        t("error.cannotSwitchModelInPlace", {
          name: latest.name,
          status: latest.status,
          id: latest.id,
          model: trimmedModel,
        }),
      );
    }

    const parent = this.sessions.getSession(latest.parentSessionId);
    const cwd =
      parent?.cwd ??
      this.sessions.getSession(latest.childSessionId!)?.cwd ??
      process.cwd();
    const modelsSvc = this.kernel.services.tryGet<ModelService>("models");
    let resolvedModel: ModelRef | undefined;
    let resolvedThinking = normalizeEffortToThinkingLevel(
      options?.effort ?? latest.thinkingLevel,
    );
    if (modelsSvc?.resolveModelSpec) {
      const specRes = await modelsSvc.resolveModelSpec(trimmedModel, cwd);
      if (!specRes?.model) {
        throw new Error(`Requested model "${trimmedModel}" is not available.`);
      }
      resolvedModel = specRes.model;
      if (!options?.effort && specRes.thinkingLevel) {
        resolvedThinking = specRes.thinkingLevel;
      }
    } else {
      const parsed = parseModelSpecString(trimmedModel);
      if (parsed.roleName) {
        const viaRole = await this.roles.resolveForDispatch({
          roleName: latest.role,
          cwd,
          effort: options?.effort ?? latest.thinkingLevel,
          requestedModel: trimmedModel,
          parentModel: parent?.model,
          operatorInitiated: true,
        });
        resolvedModel = viaRole.model;
        resolvedThinking = viaRole.thinkingLevel ?? resolvedThinking;
      } else {
        resolvedModel = parsed.modelRef;
        if (!options?.effort && parsed.thinkingLevel) {
          resolvedThinking = parsed.thinkingLevel;
        }
      }
    }
    if (!resolvedModel) {
      throw new Error(`Could not resolve model "${trimmedModel}".`);
    }

    await this.sessions.setModel(
      latest.childSessionId!,
      resolvedModel,
      resolvedThinking,
    );
    const updatedChild = this.sessions.getSession(latest.childSessionId!);
    const nextModelStr = formatModelRefString(resolvedModel);
    const nextEffort = updatedChild?.thinkingLevel ?? resolvedThinking;

    if (!options?.continueTurn) {
      const now = Date.now();
      const switched: AgentRecord = {
        ...latest,
        model: nextModelStr,
        servedModel: undefined,
        modelSwitch: undefined,
        ...(nextEffort ? { thinkingLevel: nextEffort } : {}),
        lastActivityAt: now,
        lastActivity: `Switched model to ${nextModelStr}`,
      };
      await this.persist(switched, true);
      if (options?.origin === "user") {
        await this.recordUserAgentAction({
          rootSessionId: this.resolveRootSessionId(latest.parentSessionId),
          action: "switchModel",
          targets: [switched],
          model: nextModelStr,
          continued: false,
          at: now,
        });
      }
      return this.cache.get(switched.id) ?? switched;
    }

    const nextIsolation = this.resolveContinuationIsolation(latest);
    const customPrompt = options.prompt?.trim();
    const resumePrompt =
      customPrompt && customPrompt.length > 0
        ? customPrompt
        : "Your previous turn was interrupted or failed before delivery. The model has been switched — continue directly from your existing progress without redoing completed steps, and deliver the verified final result via `yield`.";

    const resumed: AgentRecord = {
      ...latest,
      model: nextModelStr,
      servedModel: undefined,
      modelSwitch: undefined,
      ...(nextEffort ? { thinkingLevel: nextEffort } : {}),
      status: "running",
      ...(nextIsolation !== latest.isolation ? { isolation: nextIsolation } : {}),
      yieldData: undefined,
      endedAt: undefined,
      error: undefined,
      failureReason: undefined,
      termination: undefined,
      reasonText: undefined,
      reasonCode: undefined,
      reasonParams: undefined,
      dismissedAt: undefined,
      ...CLEARED_STALL_FIELDS,
      continuationCount: latest.continuationCount + 1,
      lastActivityAt: Date.now(),
      lastActivity: `Resumed on ${nextModelStr}`,
    };
    await this.persist(resumed, true);
    if (options?.origin === "user") {
      await this.recordUserAgentAction({
        rootSessionId: this.resolveRootSessionId(latest.parentSessionId),
        action: "switchModel",
        targets: [resumed],
        model: nextModelStr,
        continued: true,
      });
    } else {
      await appendTeamStoredEvent(
        this.kernel,
        this.resolveRootSessionId(latest.parentSessionId),
        {
          at: Date.now(),
          kind: "resumed",
          from: "lead",
          to: resumed.name,
          summary: t("event.resumedInPlaceOnModel", {
            name: resumed.name,
            model: nextModelStr,
          }),
          ref: `agent://${resumed.name}`,
        },
      );
    }
    this.runAgentTurn(resumed.id, resumePrompt);
    return this.cache.get(resumed.id) ?? resumed;
  }

  async redispatch(
    idOrName: string,
    overrides?: {
      readonly role?: string;
      readonly model?: string;
      readonly effort?: string;
      readonly prompt?: string;
      readonly inPlace?: boolean;
      readonly origin?: "user" | "lead" | "system";
    },
  ): Promise<AgentRecord> {
    const prev = this.findAgent(idOrName);
    if (!prev) {
      throw new Error(`Agent "${idOrName}" not found.`);
    }
    const t = createScopedTranslator(
      AGENT_LOCALE_CATALOGS,
      this.configStore?.read().language,
    );
    if (overrides?.inPlace === true) {
      const roleChanged =
        Boolean(overrides.role?.trim()) &&
        overrides.role!.trim().toLowerCase() !== prev.role.trim().toLowerCase();
      if (roleChanged) {
        throw new Error(t("error.cannotRecoverInPlaceRoleChange"));
      }
      if (
        prev.status === "failed" &&
        prev.failureReason !== undefined &&
        NON_TRANSIENT_FAILURE_REASONS.has(prev.failureReason) &&
        !overrides.prompt?.trim()
      ) {
        throw new Error(
          t("error.nonTransientInPlaceBlocked", {
            name: prev.name,
            id: prev.id,
            role: prev.role,
            reason: prev.failureReason,
          }),
        );
      }
    }
    this.clearSilenceWatchSuppression(prev.parentSessionId);
    if (ACTIVE_AGENT_STATUSES.has(prev.status)) {
      await this.stop(prev.id, {
        by:
          overrides?.origin === "lead"
            ? "lead"
            : overrides?.origin === "system"
              ? "system"
              : "user",
        trigger: "redispatch",
        reason: "重新派发前自动停止旧回合",
      });
    }
    await this.clearApprovalGrant(prev.id);
    const latestPrev = this.cache.get(prev.id) ?? prev;
    if (overrides?.inPlace === true) {
      if (!this.isAgentInPlaceRecoverable(latestPrev)) {
        throw new Error(
          t("error.cannotRecoverInPlaceRuntime", { name: latestPrev.name }),
        );
      }
      if (latestPrev.directFix || latestPrev.reviewedTargets) {
        await this.persist(
          {
            ...latestPrev,
            directFix: undefined,
            reviewedTargets: undefined,
          },
          false,
        );
      }
      const cleanedPrev = this.cache.get(latestPrev.id) ?? latestPrev;
      const targetModel = overrides.model?.trim() || cleanedPrev.model;
      if (targetModel) {
        const result = await this.switchModel(cleanedPrev.id, targetModel, {
          ...(overrides.effort ? { effort: overrides.effort } : {}),
          continueTurn: true,
          ...(overrides.prompt ? { prompt: overrides.prompt } : {}),
        });
        if (overrides.origin === "user") {
          await this.recordUserAgentAction({
            rootSessionId: this.resolveRootSessionId(cleanedPrev.parentSessionId),
            action: "redispatch",
            targets: [cleanedPrev],
            resultAgent: result,
            model: result.model ?? targetModel,
            inPlace: true,
          });
        }
        return result;
      }
      const nextIsolation = this.resolveContinuationIsolation(cleanedPrev);
      const resumePrompt =
        overrides.prompt?.trim() ||
        "Continue directly from your existing progress and deliver the verified final result via `yield`.";
      const resumed: AgentRecord = {
        ...cleanedPrev,
        directFix: undefined,
        reviewedTargets: undefined,
        status: "running",
        ...(nextIsolation !== cleanedPrev.isolation
          ? { isolation: nextIsolation }
          : {}),
        yieldData: undefined,
        endedAt: undefined,
        error: undefined,
        failureReason: undefined,
        termination: undefined,
        reasonText: undefined,
        reasonCode: undefined,
        reasonParams: undefined,
        dismissedAt: undefined,
        ...CLEARED_STALL_FIELDS,
        continuationCount: cleanedPrev.continuationCount + 1,
        lastActivityAt: Date.now(),
        lastActivity: "Resumed in-place",
      };
      await this.persist(resumed, true);
      if (overrides.origin === "user") {
        await this.recordUserAgentAction({
          rootSessionId: this.resolveRootSessionId(cleanedPrev.parentSessionId),
          action: "redispatch",
          targets: [cleanedPrev],
          resultAgent: resumed,
          inPlace: true,
        });
      } else {
        await appendTeamStoredEvent(
          this.kernel,
          this.resolveRootSessionId(cleanedPrev.parentSessionId),
          {
            at: Date.now(),
            kind: "resumed",
            from: "lead",
            to: resumed.name,
            summary: t("event.resumedInPlace", { name: resumed.name }),
            ref: `agent://${resumed.name}`,
          },
        );
      }
      this.runAgentTurn(resumed.id, resumePrompt);
      return this.cache.get(resumed.id) ?? resumed;
    }
    const extraPrompt = overrides?.prompt?.trim();
    const nextAssignment = extraPrompt
      ? prev.assignment
        ? `${prev.assignment}\n\n${extraPrompt}`
        : extraPrompt
      : prev.assignment;
    const batch = await this.spawn({
      parentSessionId: prev.parentSessionId,
      ...(prev.context ? { context: prev.context } : {}),
      supersedesAgentId: prev.id,
      tasks: [
        {
          agent: overrides?.role ?? prev.role,
          name: prev.name,
          ...(prev.threadId ? { thread: prev.threadId } : {}),
          task: nextAssignment,
          ...(prev.solutionSpace ? { solutionSpace: prev.solutionSpace } : {}),
          ...(prev.reviews && prev.reviews.length > 0
            ? { reviews: prev.reviews }
            : {}),
          ...(overrides?.effort ? { effort: overrides.effort } : {}),
          ...(overrides?.model ? { model: overrides.model, operatorModel: true } : {}),
          ...(prev.outputSchema ? { outputSchema: prev.outputSchema } : {}),
        },
      ],
    });
    const spawnedAgent = batch.agents[0]!;
    if (overrides?.origin === "user") {
      await this.recordUserAgentAction({
        rootSessionId: this.resolveRootSessionId(prev.parentSessionId),
        action: "redispatch",
        targets: [prev],
        resultAgent: spawnedAgent,
        ...(spawnedAgent.model ? { model: spawnedAgent.model } : {}),
        inPlace: false,
      });
    }
    return spawnedAgent;
  }

  private readonly historyCacheByChildSession = new Map<
    string,
    { lastSeq: number; entries: AgentHistoryEntry[] }
  >();

  async getHistory(idOrName: string): Promise<AgentHistoryView> {
    const rec = this.findAgent(idOrName);
    if (!rec) {
      throw new Error(`Agent "${idOrName}" not found.`);
    }
    let entries: AgentHistoryEntry[] = [];
    if (rec.childSessionId) {
      const store = this.kernel.services.tryGet<Store>("store");
      if (store) {
        const cached = this.historyCacheByChildSession.get(rec.childSessionId);
        const stored = await store.events.read({
          streamId: rec.childSessionId,
          ...(cached ? { afterSeq: cached.lastSeq } : {}),
        });
        const working = cached ? cached.entries : [];
        let lastSeq = cached ? cached.lastSeq : 0;
        let assistantBuf: string[] | null = null;
        let assistantTs = 0;
        const flushAssistant = () => {
          if (!assistantBuf || assistantBuf.length === 0) return;
          const combined = assistantBuf.join("");
          assistantBuf = null;
          const prev = working[working.length - 1];
          if (prev?.kind === "assistant") {
            working[working.length - 1] = {
              ...prev,
              text: prev.text + combined,
            };
          } else {
            working.push({
              kind: "assistant",
              text: combined,
              timestamp: assistantTs,
            });
          }
        };
        for (const ev of stored) {
          if (ev.seq > lastSeq) lastSeq = ev.seq;
          if (ev.type === "session.user_prompt") {
            flushAssistant();
            const p = ev.payload as { text?: string };
            working.push({
              kind: "user",
              text: stripSubagentAssignmentBoilerplate(String(p?.text ?? "")).slice(
                0,
                500,
              ),
              timestamp: ev.timestamp,
            });
          } else if (ev.type === SESSION_EVENT_TOPIC) {
            const p = ev.payload as SessionRuntimeEventPayload | undefined;
            const re = p?.event;
            if (!re) continue;
            if (re.type === "tool.start") {
              flushAssistant();
              working.push({
                kind: "tool",
                text: `${re.name}(${JSON.stringify(re.input ?? {}).slice(0, 140)})`,
                timestamp: ev.timestamp,
              });
            } else if (re.type === "thinking.delta" && re.text) {
              for (const rawLine of re.text.split("\n")) {
                const stepMatch = /^\s*([✓✗])\s+(.+)$/.exec(rawLine.trim());
                if (stepMatch?.[2]) {
                  flushAssistant();
                  working.push({
                    kind: "tool",
                    text: `${stepMatch[1]} ${stepMatch[2].trim()}`.slice(0, 140),
                    timestamp: ev.timestamp,
                  });
                }
              }
            } else if (re.type === "text.delta" && re.text.trim()) {
              if (!assistantBuf) {
                assistantBuf = [re.text];
                assistantTs = ev.timestamp;
              } else {
                assistantBuf.push(re.text);
              }
            } else if (re.type === "turn.end" && re.reason === "error") {
              flushAssistant();
              working.push({
                kind: "error",
                text: re.error ?? "Turn error",
                timestamp: ev.timestamp,
              });
            }
          }
        }
        flushAssistant();
        if (!cached) {
          if (this.historyCacheByChildSession.size >= 64) {
            const oldest = this.historyCacheByChildSession.keys().next().value;
            if (oldest !== undefined) {
              this.historyCacheByChildSession.delete(oldest);
            }
          }
          this.historyCacheByChildSession.set(rec.childSessionId, {
            lastSeq,
            entries: working,
          });
        } else {
          cached.lastSeq = lastSeq;
        }
        entries = working;
      }
    }

    const lines: string[] = [
      `# Agent History: ${rec.name} (${rec.id})`,
      `- Role: ${rec.role} · Status: ${rec.status}${rec.model ? ` · Model: ${rec.model}` : ""}`,
      `- Duration: ${formatDuration((rec.endedAt ?? Date.now()) - rec.startedAt)} · Requests: ${rec.requestCount} · Tokens: ${rec.tokens}`,
      "",
    ];
    for (const e of entries) {
      if (e.kind === "tool") {
        lines.push(`- [tool] ${e.text}`);
      } else if (e.kind === "assistant") {
        lines.push(`\n${e.text.trim()}\n`);
      } else if (e.kind === "error") {
        lines.push(`- [error] ${e.text}`);
      }
    }
    if (rec.yieldData !== undefined) {
      lines.push("## Yield Output", "```json", JSON.stringify(rec.yieldData, null, 2), "```");
    }

    return {
      agent: rec,
      entries,
      formatted: lines.join("\n").trim(),
    };
  }

  /**
   * Reconciles any active (`running` / `waiting_approval`) child agents whose
   * underlying `SessionService` session has already disconnected, errored,
   * aborted, or been disposed while no `AgentService` turn monitor is active.
   * Returns any agents reconciled during this pass so `waitForFirst` can return
   * immediately instead of blocking until timeout.
   */
  private async reconcileOrphanedActiveAgents(
    parentSessionId?: string,
  ): Promise<readonly AgentRecord[]> {
    if (this.shuttingDown) {
      return [];
    }
    const reconciled: AgentRecord[] = [];
    // Include agents under archived/disposed parents: their stale `running`
    // records still count toward `maxConcurrent` in `getRunningCount()`.
    const candidates = this.listAgents({
      ...(parentSessionId ? { sessionId: parentSessionId } : {}),
      status: ["running", "waiting_approval"],
      includeArchived: true,
    });

    for (const rec of candidates) {
      if (this.startingAgentIds.has(rec.id)) continue;
      const st = this.turnState.get(rec.id);
      if ((st?.activeMonitors ?? 0) > 0 || st?.steeringInFlight) continue;

      const childSummary = rec.childSessionId
        ? this.sessions.getSession(rec.childSessionId)
        : undefined;
      if (
        childSummary?.status === "running" ||
        (rec.childSessionId && this.sessions.hasPendingAutoContinuation(rec.childSessionId)) ||
        (this.heldApprovals.has(rec.id) &&
          childSummary &&
          childSummary.status !== "disposed" &&
          childSummary.status !== "error")
      ) {
        continue;
      }

      const now = Date.now();
      const isFailure =
        !childSummary ||
        childSummary.status === "error" ||
        childSummary.status === "disposed";
      const errMsg = !childSummary
        ? "Child session disconnected or no longer exists"
        : childSummary.status === "disposed"
          ? "Child session was disposed"
          : childSummary.lastError;
      const nextStatus: AgentStatus = isFailure ? "failed" : "aborted";
      const updated: AgentRecord = {
        ...rec,
        status: nextStatus,
        ...(errMsg ? { error: errMsg } : {}),
        endedAt: now,
        lastActivityAt: now,
        lastActivity: isFailure
          ? `Disconnected: ${(errMsg ?? "session closed").slice(0, 64)}`
          : "Stopped",
      };
      this.waitingOnLead.delete(rec.id);
      this.deferredAuthorDeliveries.delete(updated.id);
      await this.persist(updated, true);
      this.notifyWaiters(updated);
      await this.flushDeferredAuthorsForReviewer(updated);
      await this.deliverResultToParent(updated);
      reconciled.push(updated);
    }

    if (reconciled.length > 0) {
      await this.promoteQueuedAgents();
      for (const parentId of new Set(reconciled.map((r) => r.parentSessionId))) {
        this.scheduleSilenceWatchForParent(parentId);
      }
    }
    return reconciled;
  }

  async waitForFirst(
    parentSessionId: string,
    options?: {
      readonly agentIds?: readonly string[];
      readonly timeoutSec?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly timedOut: boolean;
    readonly agent?: AgentRecord;
    readonly message?: string;
  }> {
    const parent = this.sessions.getSession(parentSessionId);
    const teamCfg = this.readTeamConfig(parent?.cwd);
    const timeoutSec =
      options?.timeoutSec && options.timeoutSec > 0
        ? options.timeoutSec
        : teamCfg.waitTimeoutSec;
    const filter = options?.agentIds?.length
      ? new Set(options.agentIds)
      : undefined;

    // Immediately reconcile any orphaned/disconnected child sessions before waiting
    const justReconciled = await this.reconcileOrphanedActiveAgents(parentSessionId);
    const matchingReconciled = justReconciled.find(
      (a) => !filter || filter.has(a.id) || filter.has(a.name),
    );
    if (matchingReconciled) {
      return { timedOut: false, agent: matchingReconciled };
    }

    const allForSession = this.listAgents({ sessionId: parentSessionId }).filter(
      (a) => !filter || filter.has(a.id) || filter.has(a.name),
    );
    const inFlight = allForSession.filter((a) => ACTIVE_AGENT_STATUSES.has(a.status));

    if (inFlight.length === 0) {
      const settledTail = allForSession
        .slice(-6)
        .map((a) => `${a.name} [${a.status}]`)
        .join(", ");
      return {
        timedOut: false,
        message: settledTail
          ? `No in-flight agents to wait for (settled: ${settledTail}).`
          : "No in-flight agents to wait for.",
      };
    }

    let healthTimer: ReturnType<typeof setInterval> | undefined;
    try {
      healthTimer = setInterval(() => {
        void this.reconcileOrphanedActiveAgents(parentSessionId).catch(() => {});
      }, 1000);
      healthTimer.unref?.();

      const winner = await Promise.race<AgentRecord | null>([
        ...inFlight.map((a) => this.awaitAgentSettled(a.id)),
        new Promise<null>((resolve) => {
          const timer = setTimeout(
            () => resolve(null),
            Math.round(timeoutSec * 1000),
          );
          options?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve(null);
            },
            { once: true },
          );
        }),
      ]);

      if (!winner) {
        return {
          timedOut: true,
          message: `Timed out after ${timeoutSec}s waiting for in-flight agents.`,
        };
      }
      return { timedOut: false, agent: winner };
    } finally {
      if (healthTimer) {
        clearInterval(healthTimer);
      }
    }
  }

  /**
   * Periodic housekeeping: expire idle agents, release slots held by orphaned
   * `running` records (child session gone/settled with no live monitor), then
   * retry the queue. Without this, a queued agent only dequeues on another
   * agent's state transition and can stay queued forever.
   */
  async runMaintenanceSweep(now = Date.now()): Promise<void> {
    if (this.shuttingDown) return;
    if (
      this.cache.size === 0 &&
      this.pendingSilenceChecks.size === 0 &&
      this.pausedOnUserSilenceChecks.size === 0
    ) {
      return;
    }
    let hasActionableAgent = false;
    for (const rec of this.cache.values()) {
      if (
        rec.status === "queued" ||
        rec.status === "running" ||
        rec.status === "waiting_approval" ||
        rec.status === "idle" ||
        rec.status === "failed" ||
        this.hasUnmergedChanges(rec)
      ) {
        hasActionableAgent = true;
        break;
      }
    }
    if (
      !hasActionableAgent &&
      this.pendingSilenceChecks.size === 0 &&
      this.pausedOnUserSilenceChecks.size === 0
    ) {
      return;
    }
    try {
      await this.sweepExpiredIdleAgents(now);
      await this.reconcileOrphanedActiveAgents();
      await this.promoteQueuedAgents();
      this.emitQueueUpdatesIfChanged();
      this.checkMergedIsolations(now);
      for (const rootId of [...this.pendingSilenceChecks]) {
        await this.checkSilenceWatch(rootId);
      }
      for (const rootId of [...this.pausedOnUserSilenceChecks]) {
        const lead = this.sessions.getSession(rootId);
        if (!lead || lead.status === "disposed" || lead.archived) {
          this.pausedOnUserSilenceChecks.delete(rootId);
          continue;
        }
        if (!this.isSilenceWatchPausedForUser(rootId, lead)) {
          this.pausedOnUserSilenceChecks.delete(rootId);
          await this.checkSilenceWatch(rootId);
        }
      }
    } catch (err) {
      console.error("[agent-service] Maintenance sweep failed:", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async sweepExpiredIdleAgents(now = Date.now()): Promise<readonly AgentRecord[]> {
    const expired: AgentRecord[] = [];
    for (const rec of this.cache.values()) {
      if (this.getHeavyWaitForRecord(rec)) {
        continue;
      }
      if (rec.status === "failed" && rec.childSessionId) {
        const parent = this.sessions.getSession(rec.parentSessionId);
        const teamCfg = this.readTeamConfig(parent?.cwd, rec.role);
        if (now - rec.lastActivityAt >= teamCfg.agentIdleTtlMs) {
          await this.sessions.releaseRuntimeSession(rec.childSessionId).catch(() => {});
        }
        continue;
      }
      if (rec.status !== "idle") continue;
      const parent = this.sessions.getSession(rec.parentSessionId);
      const teamCfg = this.readTeamConfig(parent?.cwd, rec.role);
      if (now - rec.lastActivityAt >= teamCfg.agentIdleTtlMs) {
        const updated: AgentRecord = {
          ...rec,
          status: "expired",
          ...resolveAgentOutcomeReason({ status: "expired" }),
          ...CLEARED_STALL_FIELDS,
          lastActivityAt: now,
          lastActivity: "Expired after idle TTL",
        };
        this.deferredAuthorDeliveries.delete(updated.id);
        await this.persist(updated, true);
        if (rec.childSessionId) {
          await this.sessions.releaseRuntimeSession(rec.childSessionId).catch(() => {});
        }
        await this.cleanupIsolatedWorktree(rec);
        await this.flushDeferredAuthorsForReviewer(updated);
        // R6: a formally completed idle agent already delivered its card; only an
        // early/informal reply still owes the lead a final outcome.
        if (isAgentReportedEarly(rec)) {
          await this.deliverResultToParent(updated);
        }
        expired.push(updated);
      }
    }
    return expired;
  }

  /**
   * Consumes and formats the restart recovery brief for a parent/lead session
   * so `SessionService.triggerAutoResume()` can tell the lead immediately which
   * subagents were auto-resumed, queued, aborted, or failed across Core restart.
   */
  consumeRestartRecoveryBrief(parentSessionId: string): string | undefined {
    const summary = this.restartRecoveryByParent.get(parentSessionId);
    if (!summary) return undefined;
    this.restartRecoveryByParent.delete(parentSessionId);

    const sections: string[] = [];
    if (summary.resumed.length > 0) {
      const parentSummary = this.sessions.getSession(parentSessionId);
      const prompts = this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
      const restoredHeader =
        prompts?.show("team.restored", parentSummary?.cwd).content.trim() ||
        "The following subagents were automatically resumed after restart — do NOT re-dispatch them (use `wait` or inspect `agent://<id>`):";
      sections.push(
        `${restoredHeader}\n${summary.resumed
          .map((a) => `- ${a.name} (\`${a.id}\`, role: ${a.role})`)
          .join("\n")}`,
      );
    }
    if (summary.queued.length > 0) {
      sections.push(
        `The following subagents remain queued and will start automatically as concurrency slots free up — do NOT re-dispatch them:\n${summary.queued
          .map((a) => `- ${a.name} (\`${a.id}\`, role: ${a.role})`)
          .join("\n")}`,
      );
    }
    if (summary.aborted.length > 0) {
      sections.push(
        `The following subagents were interrupted by the restart and NOT automatically resumed (team.restoreOnRestart=false). Inspect their status or re-dispatch/continue as needed:\n${summary.aborted
          .map((a) => `- ${a.name} (\`${a.id}\`, role: ${a.role})`)
          .join("\n")}`,
      );
    }
    if (summary.failed.length > 0) {
      sections.push(
        `The following subagents failed to restore after restart:\n${summary.failed
          .map(
            (a) =>
              `- ${a.name} (\`${a.id}\`, role: ${a.role})${a.error ? `: ${a.error}` : ""}`,
          )
          .join("\n")}`,
      );
    }
    if (sections.length === 0) return undefined;
    return [
      "[Core Restart Recovery — Subagent Status]",
      ...sections,
    ].join("\n\n");
  }

  /**
   * Hydrates persisted agents from SQLite on Core startup and recovers any
   * `running` or `queued` agents according to `team.restoreOnRestart` (T6).
   */
  /** With `resumeWork: false`, records are only loaded: teammates stay as persisted for the next Core. */
  async hydrateFromStore(options: { readonly resumeWork?: boolean } = {}): Promise<void> {
    this.hydrating = true;
    try {
      await this.hydrateFromStoreInner(options.resumeWork !== false);
    } finally {
      this.hydrating = false;
    }
  }

  private async hydrateFromStoreInner(resumeWork: boolean): Promise<void> {
    const rows = await this.getAgentStore().list();
    const storeForKv = this.kernel.services.tryGet<Store>("store");
    const persistedSched = await storeForKv?.kv
      ?.get<Partial<PersistedSchedulerState>>(SCHEDULER_STATE_KV_KEY)
      .catch(() => undefined);
    if (persistedSched && typeof persistedSched === "object") {
      this.schedulerState = {
        turnSeq:
          typeof persistedSched.turnSeq === "number" && Number.isFinite(persistedSched.turnSeq)
            ? persistedSched.turnSeq
            : 0,
        projectLastServed:
          persistedSched.projectLastServed && typeof persistedSched.projectLastServed === "object"
            ? { ...persistedSched.projectLastServed }
            : {},
        rootLastServed:
          persistedSched.rootLastServed && typeof persistedSched.rootLastServed === "object"
            ? { ...persistedSched.rootLastServed }
            : {},
        consecutiveVerifierStarts:
          persistedSched.consecutiveVerifierStarts &&
          typeof persistedSched.consecutiveVerifierStarts === "object"
            ? { ...persistedSched.consecutiveVerifierStarts }
            : {},
        ...(typeof persistedSched.fullSince === "number" &&
        Number.isFinite(persistedSched.fullSince)
          ? { fullSince: persistedSched.fullSince }
          : {}),
        projectFullSince:
          persistedSched.projectFullSince && typeof persistedSched.projectFullSince === "object"
            ? { ...persistedSched.projectFullSince }
            : {},
        queueOrder: Array.isArray(persistedSched.queueOrder)
          ? persistedSched.queueOrder.filter((id): id is string => typeof id === "string")
          : [],
        queuedAtByAgentId:
          persistedSched.queuedAtByAgentId && typeof persistedSched.queuedAtByAgentId === "object"
            ? { ...persistedSched.queuedAtByAgentId }
            : {},
      };
    } else {
      this.schedulerState = createEmptySchedulerState();
    }
    this.queueOrder.length = 0;
    this.heldApprovals.clear();
    this.approvalGrants.clear();
    this.usedApprovalGrantKeys.clear();
    this.consumingApprovalGrantAgentIds.clear();
    for (const timer of this.heldApprovalRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.heldApprovalRetryTimers.clear();
    this.heldApprovalRetryAfter.clear();
    this.heldApprovalRetryAttempts.clear();

    // Load durable used markers, persisted held approvals, and discard any unconsumed grants
    // from an earlier process. A used grant must NEVER be restored or reused after restart.
    const persistedHeldByAgent = new Map<string, HeldApprovalRecord>();
    if (storeForKv?.kv) {
      const usedKeys = await storeForKv.kv
        .list(APPROVAL_GRANT_USED_KV_PREFIX)
        .catch(() => [] as string[]);
      for (const key of usedKeys) {
        this.usedApprovalGrantKeys.add(key);
      }
      const heldKeys = await storeForKv.kv
        .list(HELD_APPROVAL_KV_PREFIX)
        .catch(() => [] as string[]);
      for (const key of heldKeys) {
        const held = await storeForKv.kv
          .get<HeldApprovalRecord>(key)
          .catch(() => undefined);
        if (held && typeof held === "object" && typeof held.agentId === "string") {
          persistedHeldByAgent.set(held.agentId, held);
        }
      }
      const grantKeys = await storeForKv.kv
        .list(APPROVAL_GRANT_KV_PREFIX)
        .catch(() => [] as string[]);
      for (const key of grantKeys) {
        const g = await storeForKv.kv
          .get<ApprovalRestartGrant>(key)
          .catch(() => undefined);
        if (g?.used === true && typeof g.agentId === "string" && typeof g.fromRequestId === "string") {
          this.usedApprovalGrantKeys.add(
            makeApprovalGrantUsedKey(g.agentId, g.fromRequestId),
          );
          // Keep the durable used marker until teammate removal.
          continue;
        }
        await storeForKv.kv.delete(key).catch(() => {});
      }
    }

    const toResumeByParent = new Map<string, AgentRecord[]>();
    const queuedByParent = new Map<string, AgentRecord[]>();
    const recoveredQueuedIds = new Set<string>();
    const recoveredHeldByParent = new Map<string, AgentRecord[]>();

    for (const raw of rows) {
      const early = isAgentReportedEarly(raw);
      const r: AgentRecord =
        early && (raw.reportedEarly !== true || !raw.reasonCode)
          ? {
              ...raw,
              reportedEarly: true,
              ...resolveAgentOutcomeReason(raw, { reportedEarly: true }),
            }
          : raw;
      if (
        (r.status === "queued" ||
          r.status === "running" ||
          r.status === "waiting_approval") &&
        this.isParentSessionHidden(r.parentSessionId)
      ) {
        await this.clearHeldApproval(r.id);
        await this.clearApprovalGrant(r.id);
        const stoppedHidden: AgentRecord = {
          ...r,
          status: "aborted",
          ...CLEARED_STALL_FIELDS,
          endedAt: Date.now(),
          lastActivity: "Stopped (session archived)",
        };
        await this.persist(stoppedHidden, false);
        continue;
      }
      this.indexAgentRecord(r);
      if (r.status === "queued") {
        const persistedSpec = (r as PersistedAgentRecord).pendingSpec;
        if (persistedSpec && typeof persistedSpec === "object") {
          this.pendingSpecs.set(r.id, persistedSpec as unknown as PendingSpawnSpec);
        }
        recoveredQueuedIds.add(r.id);
        const qList = queuedByParent.get(r.parentSessionId) ?? [];
        qList.push(r);
        queuedByParent.set(r.parentSessionId, qList);
      } else if (r.status === "waiting_approval") {
        const held = persistedHeldByAgent.get(r.id);
        const heldAlreadyUsed =
          held !== undefined &&
          this.usedApprovalGrantKeys.has(
            makeApprovalGrantUsedKey(r.id, held.requestId),
          );
        if (held?.state === "held" && !heldAlreadyUsed) {
          // Decision was NOT passed to the runtime before restart: keep it at the
          // front of the queue with original resolvedAt order and `queue.resuming: true`.
          this.heldApprovals.set(r.id, { ...held, restartRecovered: true });
          const hList = recoveredHeldByParent.get(r.parentSessionId) ?? [];
          hList.push(r);
          recoveredHeldByParent.set(r.parentSessionId, hList);
        } else {
          // No held decision, `state === "dispatching"`, or already marked used:
          // create NO grant and fall back to existing recovery behavior.
          if (held) {
            await this.clearHeldApproval(r.id);
          }
          const list = toResumeByParent.get(r.parentSessionId) ?? [];
          list.push(r);
          toResumeByParent.set(r.parentSessionId, list);
        }
      } else if (r.status === "running") {
        const list = toResumeByParent.get(r.parentSessionId) ?? [];
        list.push(r);
        toResumeByParent.set(r.parentSessionId, list);
      }
    }

    // Restore queueOrder strictly from persisted order, appending any legacy
    // queued records (not present in schedulerState.queueOrder) in FIFO order.
    const seenOrder = new Set<string>();
    for (const id of this.schedulerState.queueOrder) {
      if (recoveredQueuedIds.has(id) && !seenOrder.has(id)) {
        seenOrder.add(id);
        this.queueOrder.push(id);
      }
    }
    const missingQueued = [...recoveredQueuedIds]
      .filter((id) => !seenOrder.has(id))
      .map((id) => this.cache.get(id)!)
      .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    for (const rec of missingQueued) {
      this.queueOrder.push(rec.id);
    }
    if (!resumeWork) return;

    // Reconcile historical failed teammates whose unarchived root session already
    // executed subsequent turn(s) cleanly without leaving the failure unresolved.
    const pendingInboxByRoot = new Map<string, Set<string>>();
    for (const rec of [...this.cache.values()]) {
      if (
        rec.status !== "failed" ||
        rec.dismissedAt !== undefined ||
        this.hasPendingIsolationReview(rec)
      ) {
        continue;
      }
      const root = this.resolveRootSessionSummary(rec.parentSessionId);
      const rootCleanlyProgressed =
        root !== undefined &&
        !root.lastError &&
        !root.interrupted &&
        (root.outcome === undefined ||
          (root.outcome.state !== "needs_user" &&
            root.outcome.state !== "blocked"));
      if (
        !root ||
        root.archived ||
        !rootCleanlyProgressed
      ) {
        continue;
      }
      const failedAt = rec.endedAt ?? rec.lastActivityAt;
      const rootDoneAt = root.lastActiveAt ?? 0;
      if (rootDoneAt <= failedAt + 1_000) continue;
      if (this.inbox) {
        let pendingSources = pendingInboxByRoot.get(root.id);
        if (!pendingSources) {
          const pendingItems = await this.inbox.list(root.id).catch(() => []);
          pendingSources = new Set(pendingItems.map((i) => i.sourceId));
          pendingInboxByRoot.set(root.id, pendingSources);
        }
        if (pendingSources.has(rec.id)) continue;
      }
      await this.persist(
        {
          ...rec,
          dismissedAt: rootDoneAt,
          ...(rec.takenOverBy
            ? {}
            : { takenOverBy: "lead", takenOverAt: rootDoneAt }),
        },
        false,
      );
    }

    // Reconcile historical `patch_ready` isolated teammates whose changed files
    // already landed in their root session's dedicated feature worktree.
    const rootsWithPatchReady = new Set<string>();
    for (const rec of this.cache.values()) {
      if (isAgentIsolationInfo(rec.isolation) && rec.isolation.status === "patch_ready") {
        const root = this.resolveRootSessionSummary(rec.parentSessionId);
        if (root && !root.archived) {
          rootsWithPatchReady.add(root.id);
        }
      }
    }
    for (const rootId of rootsWithPatchReady) {
      await this.reconcileExternallyAppliedIsolations(rootId).catch(() => {});
    }

    const globalCfg = this.readTeamConfig();
    if (!globalCfg.restoreOnRestart) {
      const allToAbort = new Map<string, AgentRecord[]>();
      for (const [pid, list] of toResumeByParent) {
        allToAbort.set(pid, [...list]);
      }
      for (const [pid, list] of recoveredHeldByParent) {
        allToAbort.set(pid, [...(allToAbort.get(pid) ?? []), ...list]);
      }
      for (const [parentSessionId, agents] of allToAbort) {
        const abortedItems: { id: string; name: string; role: string }[] = [];
        for (const a of agents) {
          await this.clearHeldApproval(a.id);
          await this.clearApprovalGrant(a.id);
          await this.persist(
            {
              ...a,
              status: "aborted",
              endedAt: Date.now(),
              lastActivity: "Interrupted by Core restart (restoreOnRestart=false)",
            },
            true,
          );
          abortedItems.push({ id: a.id, name: a.name, role: a.role });
        }
        if (abortedItems.length > 0) {
          this.restartRecoveryByParent.set(parentSessionId, {
            resumed: [],
            queued: [],
            failed: [],
            aborted: abortedItems,
          });
          if (!this.sessions.willAutoResume(parentSessionId) && this.inbox) {
            try {
              await this.inbox.enqueue({
                sessionId: parentSessionId,
                kind: "system.notice",
                sourceId: "core-recovery",
                payload: {
                  title: "Agents interrupted by restart",
                  notice: {
                    code: "agentsInterrupted",
                    agents: abortedItems.map((a) => ({ ...a, state: "aborted" })),
                  },
                  body: `The following subagents were interrupted by Core restart (team.restoreOnRestart=false):\n${abortedItems
                    .map((a) => `- ${a.name} (${a.id}, role: ${a.role})`)
                    .join("\n")}`,
                },
              });
            } catch (err) {
              console.error("[agent-service] Failed to enqueue core-recovery notice to inbox:", {
                parentSessionId,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
      }
      return;
    }

    if (toResumeByParent.size > 0) {
      await this.kernel.services
        .tryGet<ModelService>("models")
        ?.refreshAllProviders()
        .catch(() => {});
    }

    const affectedParents = new Set<string>([
      ...toResumeByParent.keys(),
      ...queuedByParent.keys(),
    ]);

    for (const parentSessionId of affectedParents) {
      const agents = toResumeByParent.get(parentSessionId) ?? [];
      const queuedAgents = queuedByParent.get(parentSessionId) ?? [];
      const resumedItems: { id: string; name: string; role: string }[] = [];
      const failedItems: { id: string; name: string; role: string; error?: string }[] = [];
      const queuedItems = queuedAgents.map((a) => ({
        id: a.id,
        name: a.name,
        role: a.role,
      }));

      for (const a of agents) {
        const check = this.inspectChildSessionResumability(a);
        if (!check.ok) {
          const errMsg = this.formatRestartRestoreFailureError(a.id, check.reason);
          const failReason = resolveAgentOutcomeReason({
            status: "failed",
            error: errMsg,
          });
          await this.persist(
            {
              ...a,
              status: "failed",
              error: errMsg,
              failureReason: undefined,
              ...failReason,
              endedAt: Date.now(),
              lastActivityAt: Date.now(),
              lastActivity: "Failed to restore after restart",
            },
            true,
          );
          failedItems.push({ id: a.id, name: a.name, role: a.role, error: errMsg });
          await this.deliverResultToParent(this.cache.get(a.id)!);
          continue;
        }
        resumedItems.push({ id: a.id, name: a.name, role: a.role });
        await this.persist(
          {
            ...a,
            status: "running",
            lastActivityAt: Date.now(),
            lastActivity: "Resuming after Core restart",
          },
          true,
        );
        const visibleResumePrompt =
          "Core restarted while you were working. Review your progress and continue completing your assigned task, then deliver via `yield`.";
        const childSession = check.child;
        const parentSession = this.sessions.getSession(a.parentSessionId);
        const isolatedWorktreeCwd = isAgentIsolationInfo(a.isolation)
          ? a.isolation.worktreePath
          : childSession?.cwd &&
              parentSession?.cwd &&
              path.resolve(childSession.cwd) !== path.resolve(parentSession.cwd)
            ? childSession.cwd
            : undefined;
        const reviewsPeers = a.outputSchema
          ? await this.canAgentReviewPeers(a, parentSession?.cwd).catch(() => false)
          : false;
        const assignmentContext = formatSubagentAssignmentPrompt({
          assignment: a.assignment,
          agentName: a.name,
          ...(isolatedWorktreeCwd ? { workingDirectory: isolatedWorktreeCwd } : {}),
          sharedContext: a.context,
          solutionSpace: a.solutionSpace,
          outputSchema: a.outputSchema,
          ...(reviewsPeers ? { reviewsPeers: true } : {}),
        });
        const resumeRuntimePrompt = assignmentContext.trim()
          ? `${visibleResumePrompt}\n\n---\n\n${assignmentContext}`
          : undefined;
        this.runAgentTurn(
          a.id,
          visibleResumePrompt,
          resumeRuntimePrompt,
          { source: "system", noticeKind: "restart-resume" },
        );
      }

      if (
        resumedItems.length > 0 ||
        queuedItems.length > 0 ||
        failedItems.length > 0
      ) {
        this.restartRecoveryByParent.set(parentSessionId, {
          resumed: resumedItems,
          queued: queuedItems,
          failed: failedItems,
          aborted: [],
        });
      }

      // If the parent lead session will auto-resume, SessionService.triggerAutoResume()
      // will embed the recovery brief directly into its continuation prompt (avoiding
      // both race conditions and duplicate inbox noise). Otherwise notify via inbox.
      if (
        (resumedItems.length > 0 || queuedItems.length > 0) &&
        !this.sessions.willAutoResume(parentSessionId) &&
        this.inbox
      ) {
        try {
          const parentSummary = this.sessions.getSession(parentSessionId);
          const prompts = this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
          const restoredHeader =
            prompts?.show("team.restored", parentSummary?.cwd).content.trim() ||
            "The following agents have been automatically resumed after restart — do not re-dispatch them:";
          const lines = [
            ...resumedItems.map((a) => `- ${a.name} (${a.id}, role: ${a.role})`),
            ...queuedItems.map(
              (a) => `- ${a.name} (${a.id}, role: ${a.role}) [queued]`,
            ),
          ];
          await this.inbox.enqueue({
            sessionId: parentSessionId,
            kind: "system.notice",
            sourceId: "core-recovery",
            payload: {
              title: "Agents resumed after restart",
              body: `${restoredHeader}\n${lines.join("\n")}`,
              notice: {
                code: "agentsResumed",
                agents: [
                  ...resumedItems.map((a) => ({ ...a, state: "running" })),
                  ...queuedItems.map((a) => ({ ...a, state: "queued" })),
                ],
              },
            },
          });
        } catch (err) {
          console.error("[agent-service] Failed to enqueue core-recovery notice to inbox:", {
            parentSessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    await this.promoteQueuedAgents();
  }

  /**
   * Records a git commit authored by either the lead session (`actor: "lead"`) or
   * a teammate (`actor: rec.name`), used for multi-author cross-vendor verifier
   * routing and merge-readiness audit.
   *
   * Explicit tool observations always override prior checkout-range inferences,
   * while inferred records never overwrite or append to an existing attribution.
   */
  recordAuthoredCommit(rootSessionId: string, entry: CommitAuthorAttribution): void {
    const rootId = this.resolveRootSessionId(rootSessionId) || rootSessionId.trim();
    const commitSha = entry.commit?.trim();
    if (!rootId || !commitSha) return;
    const source: "explicit" | "inferred" = entry.source ?? "explicit";
    const derivedVendor =
      entry.vendor ?? vendorOf(entry.resolvedModel ?? entry.servedModel);
    const normalized: CommitAuthorAttribution = {
      actor: entry.actor,
      ...(entry.role ? { role: entry.role } : {}),
      commit: commitSha,
      ...(entry.servedModel ? { servedModel: entry.servedModel } : {}),
      ...(entry.resolvedModel ? { resolvedModel: entry.resolvedModel } : {}),
      ...(derivedVendor ? { vendor: derivedVendor } : {}),
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      source,
    };
    const existing = this.authoredCommitsByRootSession.get(rootId) ?? [];
    const idx = existing.findIndex((e) => isSameCommitSha(e.commit, commitSha));
    if (idx >= 0) {
      const prev = existing[idx]!;
      const prevSource: "explicit" | "inferred" = prev.source ?? "explicit";
      const longerSha =
        (prev.commit?.length ?? 0) >= commitSha.length ? prev.commit : commitSha;

      if (prevSource === "explicit" && source === "inferred") {
        return;
      }
      if (prevSource === "inferred" && source === "explicit") {
        const sameActor =
          prev.actor.trim().toLowerCase() === normalized.actor.trim().toLowerCase();
        existing[idx] = {
          ...normalized,
          ...(longerSha ? { commit: longerSha } : {}),
          ...(normalized.servedModel
            ? { servedModel: normalized.servedModel }
            : sameActor && prev.servedModel
              ? { servedModel: prev.servedModel }
              : {}),
          ...(normalized.vendor
            ? { vendor: normalized.vendor }
            : sameActor && prev.vendor
              ? { vendor: prev.vendor }
              : {}),
          source: "explicit",
        };
        this.authoredCommitsByRootSession.set(rootId, existing);
        return;
      }

      // Same confidence level: keep the first-recorded actor and only backfill missing metadata.
      const sameActor =
        prev.actor.trim().toLowerCase() === normalized.actor.trim().toLowerCase();
      existing[idx] = {
        ...prev,
        ...(longerSha ? { commit: longerSha } : {}),
        ...(prev.servedModel
          ? {}
          : sameActor && normalized.servedModel
            ? { servedModel: normalized.servedModel }
            : {}),
        ...(prev.resolvedModel
          ? {}
          : sameActor && normalized.resolvedModel
            ? { resolvedModel: normalized.resolvedModel }
            : {}),
        ...(prev.vendor
          ? {}
          : sameActor && normalized.vendor
            ? { vendor: normalized.vendor }
            : {}),
        ...(prev.cwd ? {} : normalized.cwd ? { cwd: normalized.cwd } : {}),
        source: prevSource,
      };
      this.authoredCommitsByRootSession.set(rootId, existing);
      return;
    }
    const next = [...existing, normalized];
    if (next.length > 200) {
      next.splice(0, next.length - 200);
    }
    this.authoredCommitsByRootSession.set(rootId, next);
  }

  private hasAnyCommitAttribution(
    rootSessionId: string,
    commitSha: string,
    cwd?: string,
  ): boolean {
    const entries = this.authoredCommitsByRootSession.get(rootSessionId);
    if (entries?.some((e) => isSameCommitSha(e.commit, commitSha))) {
      return true;
    }
    return this.hasExplicitCommitAttributionInRepo(commitSha, cwd);
  }

  private async hasAnyCommitAttributionAsync(
    rootSessionId: string,
    commitSha: string,
    cwd?: string,
  ): Promise<boolean> {
    const entries = this.authoredCommitsByRootSession.get(rootSessionId);
    if (entries?.some((e) => isSameCommitSha(e.commit, commitSha))) {
      return true;
    }
    return this.hasExplicitCommitAttributionInRepoAsync(commitSha, cwd);
  }

  private async hasExplicitCommitAttributionInRepoAsync(
    commitSha: string,
    cwdOrGitDir?: string,
  ): Promise<boolean> {
    const targetGitDir = cwdOrGitDir
      ? await resolveGitDirCanonical(cwdOrGitDir)
      : undefined;
    for (const entries of this.authoredCommitsByRootSession.values()) {
      for (const entry of entries) {
        if ((entry.source ?? "explicit") !== "explicit") continue;
        if (!isSameCommitSha(entry.commit, commitSha)) continue;
        if (targetGitDir && entry.cwd) {
          if ((await resolveGitDirCanonical(entry.cwd)) !== targetGitDir) continue;
        }
        return true;
      }
    }
    return false;
  }

  private hasExplicitCommitAttributionInRepo(
    commitSha: string,
    cwdOrGitDir?: string,
  ): boolean {
    const targetGitDir = cwdOrGitDir
      ? resolveGitDirCanonicalSync(cwdOrGitDir)
      : undefined;
    for (const entries of this.authoredCommitsByRootSession.values()) {
      for (const entry of entries) {
        if ((entry.source ?? "explicit") !== "explicit") continue;
        if (!isSameCommitSha(entry.commit, commitSha)) continue;
        if (targetGitDir && entry.cwd) {
          if (resolveGitDirCanonicalSync(entry.cwd) !== targetGitDir) continue;
        }
        return true;
      }
    }
    return false;
  }

  private hasOtherPendingGitCommit(gitDir: string, currentActor: string): boolean {
    const actorLower = currentActor.trim().toLowerCase();
    for (const pending of this.pendingGitCommitTools.values()) {
      if (pending.gitDir !== gitDir) continue;
      if (pending.actor.trim().toLowerCase() !== actorLower) {
        return true;
      }
    }
    return false;
  }

  private async flushPendingGitCommitsAsync(
    cwd?: string,
    rootSessionId?: string,
    forceRemoveIds?: ReadonlySet<string>,
  ): Promise<void> {
    if (this.pendingGitCommitTools.size === 0) return;
    const now = Date.now();
    const targetGitDir = cwd ? await resolveGitDirCanonical(cwd) : undefined;
    const groups = new Map<string, PendingGitCommitObservation[]>();

    for (const [key, pending] of this.pendingGitCommitTools.entries()) {
      const expiredByAge = now - pending.startedAt > MAX_PENDING_GIT_COMMIT_AGE_MS;
      const expiredAfterEnd =
        pending.toolEndedAt !== undefined &&
        (now - pending.toolEndedAt > MAX_PENDING_GIT_COMMIT_POST_END_TTL_MS ||
          pending.pollCount >= MAX_PENDING_GIT_COMMIT_POLLS);
      if (expiredByAge || expiredAfterEnd) {
        this.pendingGitCommitTools.delete(key);
        continue;
      }
      if (targetGitDir && rootSessionId) {
        if (pending.gitDir !== targetGitDir && pending.rootSessionId !== rootSessionId) {
          continue;
        }
      } else if (targetGitDir) {
        if (pending.gitDir !== targetGitDir) continue;
      } else if (rootSessionId) {
        if (pending.rootSessionId !== rootSessionId) continue;
      }
      const list = groups.get(pending.gitDir) ?? [];
      list.push(pending);
      groups.set(pending.gitDir, list);
    }

    for (const [gitDir, pendingList] of groups.entries()) {
      const sampleDir = pendingList[0]?.dir;
      if (!sampleDir) continue;
      const snapshot = await readGitReflogSnapshot(sampleDir, 120);
      const matchedBefore = new Map<string, number>();
      const settledNonAuthored = new Set<string>();
      for (const p of pendingList) {
        matchedBefore.set(p.key, p.matchedCommitCount);
      }

      if (snapshot && snapshot.entries.length > 0) {
        const entryCandidates = new Map<
          number,
          { entry: (typeof snapshot.entries)[number]; candidates: PendingGitCommitObservation[] }
        >();
        for (const p of pendingList) {
          const newEntries = sliceNewReflogEntries(snapshot, {
            beforeReflogLength: p.beforeReflogLength,
            ...(p.beforeReflogHead ? { beforeReflogHead: p.beforeReflogHead } : {}),
          });
          if (isSettledNonAuthoredReflogForPending(newEntries, p)) {
            settledNonAuthored.add(p.key);
            continue;
          }
          for (const entry of newEntries) {
            if (!entry.isAuthored) continue;
            const slot = entryCandidates.get(entry.index);
            if (slot) {
              slot.candidates.push(p);
            } else {
              entryCandidates.set(entry.index, { entry, candidates: [p] });
            }
          }
        }

        const ordered = Array.from(entryCandidates.values()).sort(
          (a, b) => b.entry.index - a.entry.index,
        );
        for (const { entry, candidates } of ordered) {
          if (await this.hasExplicitCommitAttributionInRepoAsync(entry.sha, gitDir)) {
            continue;
          }
          const result = matchReflogEntryToPending(entry, candidates);
          if (result.status === "matched") {
            const owner = result.candidate;
            this.recordAuthoredCommit(owner.rootSessionId, {
              commit: entry.sha,
              actor: owner.actor,
              role: owner.role,
              ...(owner.servedModel ? { servedModel: owner.servedModel } : {}),
              cwd: owner.dir,
              source: "explicit",
            });
            owner.matchedCommitCount += 1;
          }
        }
      } else {
        for (const p of pendingList) {
          const afterHead = await readGitHeadSha(p.dir);
          if (!afterHead || afterHead === p.beforeHead) continue;
          const commits = await listAuthoredCommitsSinceBaseline(
            p.dir,
            p.beforeHead,
            afterHead,
          );
          if (commits.length === 0) continue;
          if (pendingList.length > 1) continue;
          for (const commit of commits) {
            if (await this.hasExplicitCommitAttributionInRepoAsync(commit, gitDir)) {
              continue;
            }
            this.recordAuthoredCommit(p.rootSessionId, {
              commit,
              actor: p.actor,
              role: p.role,
              ...(p.servedModel ? { servedModel: p.servedModel } : {}),
              cwd: p.dir,
              source: "explicit",
            });
            p.matchedCommitCount += 1;
          }
        }
      }

      for (const p of pendingList) {
        const gainedMatch = p.matchedCommitCount > (matchedBefore.get(p.key) ?? 0);
        if (forceRemoveIds?.has(p.key) || settledNonAuthored.has(p.key)) {
          this.pendingGitCommitTools.delete(p.key);
          continue;
        }
        if (p.toolEndedAt !== undefined) {
          if (p.matchedCommitCount > 0 && !p.sawBackgroundHint) {
            this.pendingGitCommitTools.delete(p.key);
            continue;
          }
          if (!gainedMatch && now - p.lastPolledAt >= PENDING_GIT_COMMIT_MIN_POLL_INTERVAL_MS) {
            p.pollCount += 1;
            p.lastPolledAt = now;
            if (p.pollCount >= MAX_PENDING_GIT_COMMIT_POLLS) {
              this.pendingGitCommitTools.delete(p.key);
            }
          }
        }
      }
    }
  }

  private flushPendingGitCommits(
    cwd?: string,
    rootSessionId?: string,
    forceRemoveIds?: ReadonlySet<string>,
  ): void {
    if (this.pendingGitCommitTools.size === 0) return;
    const now = Date.now();
    const targetGitDir = cwd ? resolveGitDirCanonicalSync(cwd) : undefined;
    const groups = new Map<string, PendingGitCommitObservation[]>();

    for (const [key, pending] of this.pendingGitCommitTools.entries()) {
      const expiredByAge = now - pending.startedAt > MAX_PENDING_GIT_COMMIT_AGE_MS;
      const expiredAfterEnd =
        pending.toolEndedAt !== undefined &&
        (now - pending.toolEndedAt > MAX_PENDING_GIT_COMMIT_POST_END_TTL_MS ||
          pending.pollCount >= MAX_PENDING_GIT_COMMIT_POLLS);
      if (expiredByAge || expiredAfterEnd) {
        this.pendingGitCommitTools.delete(key);
        continue;
      }
      if (targetGitDir && rootSessionId) {
        if (pending.gitDir !== targetGitDir && pending.rootSessionId !== rootSessionId) {
          continue;
        }
      } else if (targetGitDir) {
        if (pending.gitDir !== targetGitDir) continue;
      } else if (rootSessionId) {
        if (pending.rootSessionId !== rootSessionId) continue;
      }
      const list = groups.get(pending.gitDir) ?? [];
      list.push(pending);
      groups.set(pending.gitDir, list);
    }

    for (const [gitDir, pendingList] of groups.entries()) {
      const sampleDir = pendingList[0]?.dir;
      if (!sampleDir) continue;
      const snapshot = readGitReflogSnapshotSync(sampleDir, 120);
      const matchedBefore = new Map<string, number>();
      const settledNonAuthored = new Set<string>();
      for (const p of pendingList) {
        matchedBefore.set(p.key, p.matchedCommitCount);
      }

      if (snapshot && snapshot.entries.length > 0) {
        // Compute new reflog entries per pending observation, preserving chronological order.
        const entryCandidates = new Map<
          number,
          { entry: (typeof snapshot.entries)[number]; candidates: PendingGitCommitObservation[] }
        >();
        for (const p of pendingList) {
          const newEntries = sliceNewReflogEntries(snapshot, {
            beforeReflogLength: p.beforeReflogLength,
            ...(p.beforeReflogHead ? { beforeReflogHead: p.beforeReflogHead } : {}),
          });
          if (isSettledNonAuthoredReflogForPending(newEntries, p)) {
            settledNonAuthored.add(p.key);
            continue;
          }
          for (const entry of newEntries) {
            if (!entry.isAuthored) continue;
            const slot = entryCandidates.get(entry.index);
            if (slot) {
              slot.candidates.push(p);
            } else {
              entryCandidates.set(entry.index, { entry, candidates: [p] });
            }
          }
        }

        // Oldest-first (highest HEAD@{index} first).
        const ordered = Array.from(entryCandidates.values()).sort(
          (a, b) => b.entry.index - a.entry.index,
        );
        for (const { entry, candidates } of ordered) {
          if (this.hasExplicitCommitAttributionInRepo(entry.sha, gitDir)) {
            continue;
          }
          const result = matchReflogEntryToPending(entry, candidates);
          if (result.status === "matched") {
            const owner = result.candidate;
            this.recordAuthoredCommit(owner.rootSessionId, {
              commit: entry.sha,
              actor: owner.actor,
              role: owner.role,
              ...(owner.servedModel ? { servedModel: owner.servedModel } : {}),
              cwd: owner.dir,
              source: "explicit",
            });
            owner.matchedCommitCount += 1;
          }
        }
      } else {
        // Fallback when reflog is unavailable: match only unambiguous single pending observation.
        for (const p of pendingList) {
          const afterHead = readGitHeadShaSync(p.dir);
          if (!afterHead || afterHead === p.beforeHead) continue;
          const commits = listAuthoredCommitsSinceBaselineSync(
            p.dir,
            p.beforeHead,
            afterHead,
          );
          if (commits.length === 0) continue;
          if (pendingList.length > 1) continue;
          for (const commit of commits) {
            if (this.hasExplicitCommitAttributionInRepo(commit, gitDir)) {
              continue;
            }
            this.recordAuthoredCommit(p.rootSessionId, {
              commit,
              actor: p.actor,
              role: p.role,
              ...(p.servedModel ? { servedModel: p.servedModel } : {}),
              cwd: p.dir,
              source: "explicit",
            });
            p.matchedCommitCount += 1;
          }
        }
      }

      for (const p of pendingList) {
        const gainedMatch = p.matchedCommitCount > (matchedBefore.get(p.key) ?? 0);
        if (forceRemoveIds?.has(p.key) || settledNonAuthored.has(p.key)) {
          this.pendingGitCommitTools.delete(p.key);
          continue;
        }
        if (p.toolEndedAt !== undefined) {
          if (p.matchedCommitCount > 0 && !p.sawBackgroundHint) {
            this.pendingGitCommitTools.delete(p.key);
            continue;
          }
          if (!gainedMatch && now - p.lastPolledAt >= PENDING_GIT_COMMIT_MIN_POLL_INTERVAL_MS) {
            p.pollCount += 1;
            p.lastPolledAt = now;
            if (p.pollCount >= MAX_PENDING_GIT_COMMIT_POLLS) {
              this.pendingGitCommitTools.delete(p.key);
            }
          }
        }
      }
    }
  }

  /**
   * Returns commits authored during `sessionId`'s team/lead session, filtered to
   * commits reachable from `headSha` (or `HEAD`) when `cwd` is a valid git checkout
   * whose history contains `headSha`.
   */
  getAuthoredCommits(
    sessionId: string,
    options?: { readonly cwd?: string; readonly headSha?: string },
  ): readonly CommitAuthorAttribution[] {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    if (!rootId) return [];
    this.flushPendingGitCommits(options?.cwd, rootId);
    const entries = this.authoredCommitsByRootSession.get(rootId);
    if (!entries || entries.length === 0) return [];
    if (options?.cwd) {
      const ancestors = readGitAncestorShasSync(
        options.cwd,
        options.headSha?.trim() || "HEAD",
      );
      if (ancestors && ancestors.length > 0) {
        const ancestorSet = new Set(ancestors);
        return entries.filter((e) => {
          const sha = e.commit?.trim();
          if (!sha) return true;
          if (ancestorSet.has(sha)) return true;
          return ancestors.some((full) => full.startsWith(sha) || sha.startsWith(full));
        });
      }
    }
    return [...entries];
  }

  /**
   * Returns commit author attributions recorded across any root session in the
   * same workspace whose commit SHA matches `commitSha`.
   */
  getAuthoredCommitsForCommit(
    commitSha: string,
    cwd?: string,
  ): readonly CommitAuthorAttribution[] {
    const normalizedSha = commitSha.trim().toLowerCase();
    if (!normalizedSha) return [];
    this.flushPendingGitCommits(cwd);
    const targetPaths = this.collectSessionWorkspacePaths(undefined, cwd);
    const out: CommitAuthorAttribution[] = [];
    for (const [rootId, entries] of this.authoredCommitsByRootSession.entries()) {
      if (targetPaths.size > 0 && this.sessions.getSession(rootId)) {
        const rootPaths = this.collectSessionWorkspacePaths(rootId);
        let overlaps = false;
        for (const p of rootPaths) {
          if (targetPaths.has(p)) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) continue;
      }
      for (const entry of entries) {
        if (isSameCommitSha(entry.commit, normalizedSha)) {
          out.push(entry);
        }
      }
    }
    return out;
  }

  private observeGitCommitToolEvent(
    payload: SessionRuntimeEventPayload,
    rec: AgentRecord | undefined,
  ): void {
    const ev = payload.event;
    const rootId = rec
      ? this.resolveRootSessionId(rec.parentSessionId)
      : this.resolveRootSessionId(payload.sessionId);

    if (ev.type === "tool.start") {
      // Opportunistically sweep any previously backgrounded commits for this session.
      void this.flushPendingGitCommitsAsync(undefined, rootId).catch(() => {});
      const extracted = extractShellCommandInput(ev.name, ev.input);
      if (!extracted) return;
      const parsed = parseGitCommitCommand(ev.name, extracted.cmdText);
      if (!parsed) return;

      const sess = this.sessions.getSession(payload.sessionId);
      const iso = rec?.isolation;
      const isolatedDir =
        typeof iso === "object" && iso !== null
          ? "worktreePath" in iso && typeof iso.worktreePath === "string"
            ? iso.worktreePath
            : "dir" in iso && typeof iso.dir === "string"
              ? iso.dir
              : undefined
          : undefined;
      const baseDir = isolatedDir || sess?.cwd;
      const targetDir = resolveGitCommandTargetDir(
        extracted.cmdText,
        baseDir,
        extracted.explicitCwd,
      );
      if (!targetDir) return;
      const gitDir = resolveGitDirCanonicalSync(targetDir);
      const reflogSnap = readGitReflogSnapshotSync(targetDir, 120);
      const beforeHead = reflogSnap?.headSha ?? readGitHeadShaSync(targetDir);
      const sessModel =
        sess?.servedModel?.id.trim() ||
        (sess?.model ? formatModelRefString(sess.model) : undefined);
      const actor = rec ? rec.name : "lead";
      const role = rec ? rec.role : "lead";
      const servedModel = rec
        ? (resolveAgentServedModel(rec, sess) ?? rec.model ?? sessModel)
        : sessModel;
      const sessMeta = sess?.metadata as Record<string, unknown> | undefined;
      const isReadOnlyOrVerifier = rec
        ? sessMeta?.readOnly === true ||
          sessMeta?.reviewsPeers === true ||
          Boolean(rec.verdict) ||
          Boolean(NON_AUTHOR_UTILITY_ROLES[rec.role.trim().toLowerCase()])
        : false;
      const now = Date.now();
      const key = `${payload.sessionId}:${ev.id}`;
      this.pendingGitCommitTools.set(key, {
        key,
        sessionId: payload.sessionId,
        rootSessionId: rootId,
        actor,
        role,
        ...(servedModel ? { servedModel } : {}),
        isReadOnlyOrVerifier,
        dir: targetDir,
        gitDir,
        beforeHead,
        ...(reflogSnap?.entries[0]
          ? {
              beforeReflogHead: {
                sha: reflogSnap.entries[0].sha,
                action: reflogSnap.entries[0].action,
              },
            }
          : {}),
        beforeReflogLength: reflogSnap?.totalCount ?? 0,
        cmdText: extracted.cmdText,
        parsed,
        startedAt: now,
        lastPolledAt: now,
        pollCount: 0,
        matchedCommitCount: 0,
      });
      if (this.pendingGitCommitTools.size > MAX_PENDING_GIT_COMMIT_OBSERVATIONS) {
        const oldestKey = this.pendingGitCommitTools.keys().next().value;
        if (oldestKey !== undefined) {
          this.pendingGitCommitTools.delete(oldestKey);
        }
      }
      return;
    }

    if (ev.type === "tool.end") {
      const key = `${payload.sessionId}:${ev.id}`;
      const pending = this.pendingGitCommitTools.get(key);
      if (!pending) {
        void this.flushPendingGitCommitsAsync(undefined, rootId).catch(() => {});
        return;
      }
      if (ev.error) {
        this.pendingGitCommitTools.delete(key);
        void this.flushPendingGitCommitsAsync(pending.dir, rootId).catch(() => {});
        return;
      }
      const now = Date.now();
      pending.toolEndedAt = now;
      pending.lastPolledAt = now;
      const isBg = isBackgroundPendingOutput(ev.output);
      if (isBg) {
        pending.sawBackgroundHint = true;
      }
      const isNoOp = isNoOpGitCommitOutput(ev.output);
      const forceRemove = isNoOp ? new Set([key]) : undefined;
      void this.flushPendingGitCommitsAsync(pending.dir, rootId, forceRemove).catch(() => {});
      return;
    }

    if (ev.type === "turn.end") {
      void this.flushPendingGitCommitsAsync(undefined, rootId).catch(() => {});
    }
  }

  private handleSessionRuntimeEvent(payload: SessionRuntimeEventPayload): void {
    if (this.shuttingDown) return;
    const rec = this.getByChildSessionId(payload.sessionId);
    this.observeGitCommitToolEvent(payload, rec);
    if (!rec) {
      // Lift full-stop silence-watch suppression once the lead mutates workspace files.
      if (payload.event.type === "file.changed") {
        this.clearSilenceWatchSuppression(payload.sessionId);
      } else if (payload.event.type === "tool.start") {
        const lowerName = payload.event.name.toLowerCase();
        const isWorkspaceWrite =
          lowerName === "edit" ||
          lowerName === "ast_edit" ||
          lowerName === "multi_edit" ||
          lowerName === "apply_patch" ||
          lowerName === "eval" ||
          (lowerName === "write" &&
            !parseInternalUrl(
              typeof (payload.event.input as { path?: unknown } | undefined)?.path === "string"
                ? (payload.event.input as { path: string }).path
                : "",
            ));
        if (isWorkspaceWrite) {
          this.pendingLeadMutatingTools.add(`${payload.sessionId}:${payload.event.id}`);
        }
      } else if (payload.event.type === "tool.end") {
        const callKey = `${payload.sessionId}:${payload.event.id}`;
        if (this.pendingLeadMutatingTools.delete(callKey) && !payload.event.error) {
          this.clearSilenceWatchSuppression(payload.sessionId);
        }
      }
      // The lead's turn end is a silence-watch trigger. Status is still "running" while
      // this event fires, so mark the root pending; the idle update (or sweep) runs the check.
      // A manual stop clears the pending mark so the watch never wakes a stopped lead.
      if (payload.event.type === "turn.end" && this.inbox) {
        if (payload.event.reason === "done") {
          if (!this.silenceSuppressedRoots.has(payload.sessionId)) {
            this.pendingSilenceChecks.add(payload.sessionId);
          }
        } else if (
          payload.event.reason === "aborted" ||
          payload.event.reason === "interrupted"
        ) {
          this.pendingSilenceChecks.delete(payload.sessionId);
          this.pausedOnUserSilenceChecks.delete(payload.sessionId);
        }
      }
      // T5 stalled-waiters check: when a lead session finishes a turn with no other
      // in-flight agents while teammates are waiting on a reply from the lead.
      if (payload.event.type === "turn.end" && payload.event.reason === "done") {
        void this.autoDismissSettledFailuresAfterLeadTurn(
          payload.sessionId,
          Date.now(),
        ).catch(() => {});
        void this.reconcileExternallyAppliedIsolations(payload.sessionId).catch(
          () => {},
        );
        void this.reconcileMergedIsolations(
          this.resolveRootSessionId(payload.sessionId),
        ).catch(() => {});
      }
      if (
        payload.event.type === "turn.end" &&
        payload.event.reason === "done" &&
        this.inbox
      ) {
        const waiting = this.listWaitingOnLead(payload.sessionId);
        if (waiting.length > 0) {
          const otherActive = this.listAgents({
            sessionId: payload.sessionId,
          }).filter(
            (a) =>
              ACTIVE_AGENT_STATUSES.has(a.status) &&
              !this.waitingOnLead.has(a.id),
          );
          if (otherActive.length === 0) {
            const unreminded = waiting.filter(
              (w) => !this.remindedWaiters.has(w.agentId),
            );
            if (unreminded.length > 0) {
              for (const w of unreminded) {
                this.remindedWaiters.add(w.agentId);
              }
              const listText = unreminded
                .map(
                  (w) =>
                    `- **${w.agentName}** (\`agent://${w.agentId}\`): ${w.question}`,
                )
                .join("\n");
              const leadSummary = this.sessions.getSession(payload.sessionId);
              const prompts = this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
              const waitingHeader =
                prompts?.show("team.waitingOnLead", leadSummary?.cwd).content.trim() ||
                "The following subagent(s) are waiting for your response. Reply using `write agent://<id>`:";
              void this.inbox
                .enqueue({
                  sessionId: payload.sessionId,
                  kind: "system.notice",
                  sourceId: "stalled-waiters",
                  payload: {
                    title: `${unreminded.length} teammate(s) waiting for your reply`,
                    body: `${waitingHeader}\n\n${listText}`,
                    notice: {
                      code: "agentsWaitingOnLead",
                      agents: unreminded.map((w) => ({
                        id: w.agentId,
                        name: w.agentName,
                        detail: w.question,
                      })),
                    },
                  },
                })
                .catch((err: unknown) => {
                  console.error("[agent-service] Failed to enqueue stalled-waiters notice:", {
                    sessionId: payload.sessionId,
                    error: err instanceof Error ? err.message : String(err),
                  });
                });
            }
          }
        }
      }
      return;
    }
    const ev = payload.event;
    const st = this.ensureTurnState(rec.id);
    if (
      ev.type === "thinking.delta" ||
      ev.type === "text.delta" ||
      ev.type === "tool.start" ||
      ev.type === "tool.end" ||
      ev.type === "usage"
    ) {
      st.sawRuntimeProgress = true;
    }

    if (ev.type === "thinking.delta") {
      const now = Date.now();
      let stepLabel: string | undefined;
      let completedUpstreamSteps = 0;
      for (const rawLine of ev.text.split("\n")) {
        const match = /^\s*([▸✓✗])\s+(.+)$/.exec(rawLine.trim());
        if (match?.[1] && match[2]) {
          stepLabel = formatAcpActivityStep(match[1], match[2]);
          if (match[1] === "✓" || match[1] === "✗") {
            completedUpstreamSteps += 1;
          }
        }
      }
      const nextActivity =
        stepLabel ??
        (rec.lastActivity === "Starting task" ? "Thinking..." : rec.lastActivity);
      if (
        completedUpstreamSteps > 0 ||
        stepLabel !== undefined ||
        nextActivity !== rec.lastActivity ||
        now - rec.lastActivityAt >= 5_000
      ) {
        const nextRequestCount = rec.requestCount + completedUpstreamSteps;
        const updated: AgentRecord = {
          ...rec,
          ...(completedUpstreamSteps > 0 ? { requestCount: nextRequestCount } : {}),
          lastActivityAt: now,
          ...(nextActivity ? { lastActivity: nextActivity } : {}),
        };
        void this.persist(updated, false, true);
        if (
          stepLabel !== undefined &&
          now - st.lastStreamActivityEmitAt >= 1_000
        ) {
          st.lastStreamActivityEmitAt = now;
          this.kernel.events.emit(AGENT_ACTIVITY_TOPIC, {
            agentId: rec.id,
            name: rec.name,
            parentSessionId: rec.parentSessionId,
            activity: stepLabel,
            timestamp: now,
          } satisfies AgentActivityPayload);
        }
        if (
          completedUpstreamSteps > 0 &&
          updated.requestBudget !== undefined &&
          updated.requestCount >= updated.requestBudget &&
          !st.softBudgetNotified &&
          rec.childSessionId
        ) {
          st.softBudgetNotified = true;
          this.enqueueOrSteerRunningAgent(
            updated,
            `Budget notice: you have reached the soft request budget (${updated.requestBudget} tool requests). Please wrap up your current work and call \`yield\` soon.`,
            "budget",
          );
        }
      }
      return;
    }

    if (ev.type === "text.delta") {
      st.textOut += ev.text;
      const now = Date.now();
      const nextActivity =
        rec.lastActivity === "Starting task" || rec.lastActivity === "Thinking..."
          ? "Generating response..."
          : rec.lastActivity;
      if (nextActivity !== rec.lastActivity || now - rec.lastActivityAt >= 5_000) {
        const updated: AgentRecord = {
          ...rec,
          lastActivityAt: now,
          ...(nextActivity ? { lastActivity: nextActivity } : {}),
        };
        void this.persist(updated, false, true);
      }
      return;
    }

    if (ev.type === "model.resolved") {
      const nextServed = ev.servedModel.trim();
      const currentRec = this.cache.get(rec.id) ?? rec;
      if (nextServed && currentRec.servedModel !== nextServed) {
        // Keep the switch history (A → B → A); legacy rows only carry the latest servedModel.
        const history =
          currentRec.servedModels ?? (currentRec.servedModel ? [currentRec.servedModel] : []);
        const nextHistory =
          history[history.length - 1] === nextServed ? history : [...history, nextServed];
        void this.persist(
          {
            ...currentRec,
            servedModel: nextServed,
            servedModels: nextHistory,
          },
          true,
        );
      }
      return;
    }

    if (ev.type === "tool.start") {
      if (ev.name === "yield") st.yieldAttempted = true;
      const activity = `Running ${ev.name}`;
      const updated: AgentRecord = {
        ...rec,
        requestCount: rec.requestCount + 1,
        lastActivityAt: Date.now(),
        lastActivity: activity,
      };
      void this.persist(updated, false, true);
      this.kernel.events.emit(AGENT_ACTIVITY_TOPIC, {
        agentId: rec.id,
        name: rec.name,
        parentSessionId: rec.parentSessionId,
        activity,
        timestamp: Date.now(),
      } satisfies AgentActivityPayload);

      // T6 soft request budget reminder (serialized with yield / steer on one queue)
      if (
        updated.requestBudget !== undefined &&
        updated.requestCount >= updated.requestBudget &&
        !st.softBudgetNotified &&
        rec.childSessionId
      ) {
        st.softBudgetNotified = true;
        this.enqueueOrSteerRunningAgent(
          updated,
          `Budget notice: you have reached the soft request budget (${updated.requestBudget} tool requests). Please wrap up your current work and call \`yield\` soon.`,
          "budget",
        );
      }
      return;
    }

    if (ev.type === "tool.end") {
      if (!ev.error) {
        const delta = extractToolResultLineDelta(ev.output);
        if (delta.linesAdded > 0 || delta.linesRemoved > 0) {
          const currentRec = this.cache.get(rec.id) ?? rec;
          void this.persist(
            {
              ...currentRec,
              linesAdded: currentRec.linesAdded + delta.linesAdded,
              linesRemoved: currentRec.linesRemoved + delta.linesRemoved,
              lastActivityAt: Date.now(),
            },
            false,
            true,
          );
        }
      }
      return;
    }

    if (ev.type === "approval.request") {
      const detailObj =
        ev.detail && typeof ev.detail === "object" && !Array.isArray(ev.detail)
          ? (ev.detail as Record<string, unknown>)
          : { raw: ev.detail };
      const reqToolName =
        typeof detailObj.toolName === "string" && detailObj.toolName.trim()
          ? detailObj.toolName.trim()
          : ev.action.trim();
      const grant = this.approvalGrants.get(rec.id);
      if (grant && !grant.used && !this.consumingApprovalGrantAgentIds.has(rec.id)) {
        const usedKey = makeApprovalGrantUsedKey(rec.id, grant.fromRequestId);
        if (!this.usedApprovalGrantKeys.has(usedKey)) {
          const exactInput = extractExactApprovalInput(detailObj);
          const hash = exactInput.exact
            ? computeCanonicalArgsHash(exactInput.input)
            : undefined;
          const reqEffectiveCwd = this.resolveEffectiveApprovalCwd(
            payload.sessionId,
            detailObj,
            exactInput.exact ? exactInput.input : undefined,
          );
          const reissueRisk = exactInput.exact
            ? this.classifyApprovalRisk(
                payload.sessionId,
                ev.action,
                reqToolName,
                exactInput.input,
                detailObj,
              )
            : "unknown";
          if (
            grant.agentId === rec.id &&
            grant.childSessionId === payload.sessionId &&
            reqToolName === grant.toolName &&
            exactInput.exact &&
            hash !== undefined &&
            hash === grant.argsHash &&
            reqEffectiveCwd !== undefined &&
            grant.effectiveCwd.length > 0 &&
            reqEffectiveCwd === grant.effectiveCwd &&
            grant.originalRiskClassification === "standard" &&
            reissueRisk === "standard"
          ) {
            // Atomic check-and-mark before any await so concurrent identical requests
            // cannot both consume the same one-time grant.
            this.approvalGrants.delete(rec.id);
            this.consumingApprovalGrantAgentIds.add(rec.id);
            this.usedApprovalGrantKeys.add(usedKey);
            void this.consumeApprovalGrantAndRespond(
              rec,
              payload.sessionId,
              ev.id,
              detailObj,
              grant,
              usedKey,
            );
            return;
          }
        }
      }
      this.forwardApprovalRequestToUser(
        rec,
        payload.sessionId,
        ev.id,
        detailObj,
        ev.action,
      );
      return;
    }

    if (ev.type === "retry.start") {
      const currentRec = this.cache.get(rec.id) ?? rec;
      const updated: AgentRecord = {
        ...currentRec,
        error: undefined,
        lastActivityAt: Date.now(),
        lastActivity: `Retrying (attempt ${ev.attempt}${ev.maxAttempts ? `/${ev.maxAttempts}` : ""})...`,
      };
      void this.persist(updated, false, true);
      return;
    }

    if (ev.type === "model.fallback") {
      const currentRec = this.cache.get(rec.id) ?? rec;
      const updated: AgentRecord = {
        ...currentRec,
        error: undefined,
        lastActivityAt: Date.now(),
        lastActivity: `Switched model to ${ev.to}`,
      };
      void this.persist(updated, false, true);
      return;
    }

    if (ev.type === "usage") {
      const addedTokens =
        (ev.tokens.inputTokens ?? 0) + (ev.tokens.outputTokens ?? 0);
      // Context size of the latest request = prompt side only (output is not yet in context).
      // Prefer explicit `contextTokens` when the runtime aggregates multi-step turn totals.
      const latestContextTokens = resolveContextTokens(ev.tokens);
      st.lastContextTokens = latestContextTokens;
      const addedCost = ev.cost ?? 0;
      const updated: AgentRecord = {
        ...rec,
        tokens: rec.tokens + addedTokens,
        cost: rec.cost + addedCost,
        lastActivityAt: Date.now(),
      };
      void this.persist(updated, false, true);

      // T6 per-role compaction threshold handoff reminder (real context window)
      const parent = this.sessions.getSession(rec.parentSessionId);
      const childSession = rec.childSessionId
        ? this.sessions.getSession(rec.childSessionId)
        : undefined;
      const teamCfg = this.readTeamConfig(parent?.cwd, rec.role);
      const threshold = teamCfg.agentCompactionThreshold;
      if (
        threshold !== undefined &&
        !st.compactionNotified &&
        rec.childSessionId
      ) {
        if (threshold > 100) {
          // Absolute token threshold
          if (latestContextTokens >= threshold) {
            st.compactionNotified = true;
            this.enqueueOrSteerRunningAgent(
              updated,
              `Context threshold notice: your context usage (${latestContextTokens} tokens) has reached the ${threshold} token threshold. Please write a concise handoff summary or call \`yield\` to deliver your current progress before compaction.`,
              "compaction",
            );
          }
        } else {
          // Percentage threshold against real model contextWindow (using pre-warmed cache synchronously)
          const modelRef = childSession?.model ?? parent?.model;
          const cacheKey = `${modelRef?.provider ?? ""}/${modelRef?.id ?? ""}`;
          const cachedWindow = this.contextWindowCache.get(cacheKey)?.value;
          const contextWindow =
            cachedWindow && cachedWindow > 0 ? cachedWindow : 128_000;
          const pct = (latestContextTokens / contextWindow) * 100;
          if (pct >= threshold) {
            st.compactionNotified = true;
            this.enqueueOrSteerRunningAgent(
              updated,
              `Context threshold notice: your context usage (${Math.round(pct)}%, ${latestContextTokens}/${contextWindow} tokens) is approaching ${threshold}%. Please write a concise handoff summary or call \`yield\` to deliver your current progress before compaction.`,
              "compaction",
            );
          } else if (!this.contextWindowCache.has(cacheKey)) {
            void this.resolveModelContextWindow(modelRef);
          }
        }
      }
      return;
    }

    if (ev.type === "turn.end") {
      if (st.steeringInFlight && ev.reason === "aborted") {
        return;
      }
      // Remove any unused one-time restart approval grant when the resumed turn ends.
      if (this.approvalGrants.has(rec.id)) {
        void this.clearApprovalGrant(rec.id);
      }
      if (ev.reason === "error" && isSessionDisposedError(ev.error)) {
        // The runtime was torn down under the turn: not a subagent failure.
        st.lastTurnEndReason = st.yieldReceived ? "done" : "aborted";
        st.lastTurnEndError = undefined;
        return;
      }
      st.lastTurnEndReason = ev.reason;
      if (ev.error) {
        st.lastTurnEndError = ev.error;
      }
      if (ev.reason === "error") {
        const structuredReason = isAgentFailureReason(ev.failureReason)
          ? ev.failureReason
          : undefined;
        st.lastTurnEndFailureReason = structuredReason;
        const currentRec = this.cache.get(rec.id) ?? rec;
        const updated: AgentRecord = {
          ...currentRec,
          error: ev.error ?? "Subagent turn failed",
          ...(structuredReason ? { failureReason: structuredReason } : {}),
          lastActivityAt: Date.now(),
        };
        void this.persist(updated, false);
      }
    }
  }

  private handleChildSessionUpdated(childSummary: SessionSummary): void {
    if (this.shuttingDown) return;
    const rec = this.getByChildSessionId(childSummary.id);
    if (!rec || (rec.status !== "running" && rec.status !== "waiting_approval")) {
      return;
    }
    if (childSummary.status === "running") {
      return;
    }
    // Give active monitorTurnLifecycle a brief microtask/turn window to finalize naturally first;
    // if no monitor is driving this child session, reconcile immediately so parent `wait` wakes up.
    const checkTimer = setTimeout(() => {
      const latest = this.cache.get(rec.id);
      if (
        !latest ||
        (latest.status !== "running" && latest.status !== "waiting_approval")
      ) {
        return;
      }
      const st = this.turnState.get(latest.id);
      if (
        this.startingAgentIds.has(latest.id) ||
        (st?.activeMonitors ?? 0) > 0 ||
        st?.steeringInFlight
      ) {
        return;
      }
      void this.reconcileOrphanedActiveAgents(latest.parentSessionId).catch(() => {});
    }, 30);
    checkTimer.unref?.();
  }

  /**
   * Removes a terminated agent's isolated worktree (guards):
   * - kept as-is when another live agent works inside it (e.g. a successor dispatched with
   *   `cwd` pointing at the checkout), and the lead is told who still uses it;
   * - otherwise every commit and uncommitted change is saved to a patch under
   *   `~/.mira/patches/` before removal, and the lead is told where it went.
   */
  private async cleanupIsolatedWorktree(rec: AgentRecord): Promise<void> {
    if (!isAgentIsolationInfo(rec.isolation)) return;
    const inflightReclaim = this.worktreeReclaimTasks.get(rec.id);
    if (inflightReclaim) {
      await inflightReclaim.catch(() => {});
    }
    if (rec.isolation.status === "discarded") {
      return;
    }
    const git = this.kernel.services.tryGet<GitService>("git");
    if (!git) return;
    const worktreePath = rec.isolation.worktreePath;
    if (rec.isolation.status === "applied") {
      if (
        fs.existsSync(worktreePath) &&
        this.findLiveAgentsInsideWorktree(rec.id, worktreePath).length === 0
      ) {
        await cleanupWorktreeAndBranch(git, rec.isolation);
      }
      return;
    }
    if (rec.isolation.status === "no_changes") {
      if (
        !fs.existsSync(worktreePath) ||
        this.findLiveAgentsInsideWorktree(rec.id, worktreePath).length > 0
      ) {
        return;
      }
      const live = await inspectLiveWorktreeMutation(rec.isolation);
      if (!live.mutated) {
        await cleanupWorktreeAndBranch(git, rec.isolation);
        return;
      }
      if (
        live.branchRenamed ||
        this.hasActiveAgentsInRepo(rec.id, rec.isolation.repoRoot)
      ) {
        if (live.branchRenamed) {
          await this.notifyLeadAboutWorktree(rec, {
            title: `Isolated worktree kept: ${rec.name}`,
            body: `The isolated worktree of ${rec.name} (${rec.id}) at ${worktreePath} was NOT removed because its branch was renamed or new work landed in it after idle settlement.`,
            notice: {
              code: "worktreeKeptChanged",
              agents: [{ id: rec.id, name: rec.name, role: rec.role }],
              params: { path: worktreePath },
            },
          });
        }
        return;
      }
      // Fall through to snapshotWorktreeBeforeRemoval + discardAgentIsolation + lead notice
    }
    const users = this.findLiveAgentsInsideWorktree(rec.id, worktreePath);
    if (users.length > 0) {
      await this.notifyLeadAboutWorktree(rec, {
        title: `Isolated worktree kept: ${rec.name}`,
        body: `The isolated worktree of ${rec.name} (${rec.id}) was NOT removed because other running agents still work inside it: ${users
          .map((u) => `${u.name} (${u.id})`)
          .join(", ")}.\nPath: ${worktreePath}\nRemove it manually once they finish (\`git worktree remove\`).`,
        notice: {
          code: "worktreeKeptInUse",
          agents: [{ id: rec.id, name: rec.name, role: rec.role }],
          params: { path: worktreePath, users: users.map((u) => u.name) },
        },
      });
      return;
    }
    await this.recordRemovedHead(git, rec.id, rec.isolation);
    const patchPath = await snapshotWorktreeBeforeRemoval({
      record: rec,
      ...(this.configStore ? { configStore: this.configStore } : {}),
    }).catch(() => undefined);
    await discardAgentIsolation({ git, record: rec }).catch(() => {});
    if (patchPath) {
      await this.notifyLeadAboutWorktree(rec, {
        title: `Isolated worktree removed: ${rec.name}`,
        body: `The isolated worktree of ${rec.name} (${rec.id}) at ${worktreePath} had unsaved changes. They were saved to ${patchPath} before removal (restore with \`git apply ${patchPath}\`). Any Issue claim pointing at this directory must be handed over again.`,
        notice: {
          code: "worktreeRemoved",
          agents: [{ id: rec.id, name: rec.name, role: rec.role }],
          params: { path: worktreePath, patchPath },
        },
      });
    }
  }

  /** Keeps the HEAD of a clean worktree about to be removed; its PR may be merged later. */
  private async recordRemovedHead(
    git: GitService,
    agentId: string,
    isolation: AgentIsolationInfo,
  ): Promise<void> {
    if (isolation.status !== "patch_ready") return;
    const { exists, gitError, dirty, untracked, headSha, branch } = await git.worktreeInspect(
      isolation.worktreePath,
    );
    const latest = this.cache.get(agentId);
    if (
      !exists ||
      gitError ||
      dirty ||
      untracked ||
      !headSha ||
      headSha === (isolation.diffBaseCommit ?? isolation.baseCommit) ||
      !latest ||
      !this.hasUnmergedChanges(latest)
    ) {
      return;
    }
    const removedHead = { sha: headSha, ...(branch ? { branch } : {}) };
    await this.persist({ ...latest, isolation: { ...latest.isolation, removedHead } }, true);
  }

  /** Other non-terminal agents whose working directory is inside `worktreePath`. */
  private findLiveAgentsInsideWorktree(
    ownerId: string,
    worktreePath: string,
  ): readonly AgentRecord[] {
    const out: AgentRecord[] = [];
    for (const other of this.cache.values()) {
      if (other.id === ownerId || !ACTIVE_AGENT_STATUSES.has(other.status)) continue;
      const otherCwd =
        (other.childSessionId ? this.sessions.getSession(other.childSessionId)?.cwd : undefined) ??
        this.pendingSpecs.get(other.id)?.cwd;
      if (otherCwd && isSameOrInsidePath(otherCwd, worktreePath)) out.push(other);
    }
    return out;
  }

  /** True when another active agent operates on the same git repository. */
  private hasActiveAgentsInRepo(ownerId: string, repoRoot: string): boolean {
    for (const other of this.cache.values()) {
      if (other.id === ownerId || !ACTIVE_AGENT_STATUSES.has(other.status)) continue;
      if (
        isAgentIsolationInfo(other.isolation) &&
        path.resolve(other.isolation.repoRoot) === path.resolve(repoRoot)
      ) {
        return true;
      }
      const otherCwd =
        (other.childSessionId ? this.sessions.getSession(other.childSessionId)?.cwd : undefined) ??
        this.pendingSpecs.get(other.id)?.cwd ??
        this.sessions.getSession(other.parentSessionId)?.cwd;
      if (otherCwd && isSameOrInsidePath(otherCwd, repoRoot)) {
        return true;
      }
    }
    return false;
  }

  private async notifyLeadAboutWorktree(
    rec: AgentRecord,
    payload: {
      readonly title: string;
      readonly body: string;
      readonly notice: SessionInboxNotice;
    },
  ): Promise<void> {
    if (!this.inbox) return;
    await this.inbox
      .enqueue({
        sessionId: rec.parentSessionId,
        kind: "system.notice",
        sourceId: `worktree:${rec.id}`,
        payload,
      })
      .catch(() => {});
  }

  private handleParentSessionUpdated(parentSummary: SessionSummary): void {
    // Keep active child agents in sync with parent session permission mode via O(k) active index,
    // while honoring any explicit permission ceiling configured on the subagent.
    const activeChildAgentIds = this.activeByParentIndex.get(parentSummary.id);
    if (activeChildAgentIds && activeChildAgentIds.size > 0) {
      for (const agentId of activeChildAgentIds) {
        const rec = this.cache.get(agentId);
        if (
          !rec ||
          rec.parentSessionId !== parentSummary.id ||
          !rec.childSessionId ||
          !ACTIVE_AGENT_STATUSES.has(rec.status)
        ) {
          continue;
        }
        const child = this.sessions.getSession(rec.childSessionId);
        if (!child) continue;
        const meta = this.sessions.getSessionMetadata(rec.childSessionId);
        const ceiling = meta?.permissionCeiling as PermissionMode | undefined;
        const nextMode = ceiling
          ? clampSubagentPermissionMode(ceiling, parentSummary.permissionMode)
          : parentSummary.permissionMode;
        if (child.permissionMode !== nextMode) {
          void this.sessions
            .setPermissionMode(rec.childSessionId, nextMode)
            .catch(() => {});
        }
      }
    }

    if (parentSummary.archived === true) {
      const siblingIds = this.parentSessionIndex.get(parentSummary.id);
      if (siblingIds) {
        for (const agentId of siblingIds) {
          if (this.approvalGrants.has(agentId)) {
            void this.clearApprovalGrant(agentId);
          }
        }
      }
    }

    if (
      parentSummary.outcome?.state === "done" ||
      parentSummary.outcome?.state === "can_close" ||
      parentSummary.delivery?.state === "pr_open" ||
      parentSummary.delivery?.state === "delivered"
    ) {
      void this.reconcileExternallyAppliedIsolations(parentSummary.id).catch(
        () => {},
      );
    }
  }

  private async reconcileExternallyAppliedIsolations(
    sessionId: string,
  ): Promise<void> {
    if (!sessionId || sessionId === "default" || this.shuttingDown) return;
    const root = this.resolveRootSessionSummary(sessionId) ?? this.sessions.getSession(sessionId);
    const targetCwd = root?.worktree?.path ?? root?.cwd;
    if (!targetCwd) return;
    const descendants = this.collectDescendantAgents(root?.id ?? sessionId);
    const candidates: Array<{
      readonly rec: AgentRecord;
      readonly isolation: import("./agent-isolation.ts").AgentIsolationInfo;
    }> = [];
    for (const cand of descendants) {
      if (!isAgentIsolationInfo(cand.isolation)) continue;
      if (cand.isolation.status !== "patch_ready") continue;
      if (ACTIVE_AGENT_STATUSES.has(cand.status)) continue;
      candidates.push({ rec: cand, isolation: cand.isolation });
    }
    if (candidates.length === 0) return;

    const landedFlags = await batchHaveIsolatedChangesLandedInTargetCheckout(
      candidates.map((c) => c.isolation),
      targetCwd,
    );
    for (let i = 0; i < candidates.length; i++) {
      if (!landedFlags[i] || this.shuttingDown) continue;
      const cand = candidates[i]!.rec;
      const latest = this.cache.get(cand.id);
      if (
        !latest ||
        !isAgentIsolationInfo(latest.isolation) ||
        latest.isolation.status !== "patch_ready"
      ) {
        continue;
      }
      await this.markIsolationApplied(latest, latest.isolation);
    }
  }

  private async markIsolationApplied(
    rec: AgentRecord,
    isolation: AgentIsolationInfo,
  ): Promise<void> {
    const applied = { ...isolation, status: "applied" as const };
    await this.persist(
      { ...rec, isolation: applied as unknown as Readonly<Record<string, unknown>> },
      true,
    );
  }

  /** Starts due merge checks: a PR can also be merged while its session is idle. */
  private checkMergedIsolations(now: number): void {
    const roots = new Set<string>();
    for (const rec of this.cache.values()) {
      if (this.hasUnmergedChanges(rec)) {
        roots.add(this.resolveRootSessionId(rec.parentSessionId));
      }
    }
    for (const rootId of this.mergedIsolationCheckedAt.keys()) {
      if (!roots.has(rootId)) this.mergedIsolationCheckedAt.delete(rootId);
    }
    for (const rootId of roots) {
      const checkedAt = this.mergedIsolationCheckedAt.get(rootId);
      if (checkedAt !== undefined && now - checkedAt < MERGED_ISOLATION_CHECK_INTERVAL_MS) continue;
      void this.reconcileMergedIsolations(rootId, now).catch(() => {});
    }
  }

  /**
   * Settles isolated changes that were delivered through their own merged PR instead of
   * `agents.isolation apply`. Uses the network, so it must not run on every session update.
   */
  private async reconcileMergedIsolations(rootId: string, now = Date.now()): Promise<void> {
    if (this.shuttingDown || this.mergedIsolationChecks.has(rootId)) return;
    const root = this.sessions.getSession(rootId);
    if (!root || root.archived) return;
    const candidates = this.collectDescendantAgents(rootId).flatMap((rec) =>
      isAgentIsolationInfo(rec.isolation) &&
      this.hasUnmergedChanges(rec) &&
      !ACTIVE_AGENT_STATUSES.has(rec.status)
        ? [{ id: rec.id, isolation: rec.isolation }]
        : [],
    );
    if (candidates.length === 0) return;
    this.mergedIsolationChecks.add(rootId);
    this.mergedIsolationCheckedAt.set(rootId, now);
    try {
      const merged = await this.sessions.findMergedWorktrees(
        candidates.map(({ isolation }) => ({
          repoRoot: isolation.repoRoot,
          worktreePath: isolation.worktreePath,
          baseCommit: isolation.diffBaseCommit ?? isolation.baseCommit,
          ...(isolation.removedHead ? { removedHead: isolation.removedHead } : {}),
        })),
      );
      for (const [i, { id, isolation }] of candidates.entries()) {
        const latest = this.cache.get(id);
        if (
          !merged[i] ||
          this.shuttingDown ||
          !latest ||
          // The agent was resumed, or its changes were applied or discarded meanwhile.
          latest.isolation !== (isolation as unknown) ||
          ACTIVE_AGENT_STATUSES.has(latest.status) ||
          this.isolationLocks.has(id)
        ) {
          continue;
        }
        await this.markIsolationApplied(latest, isolation);
      }
    } finally {
      this.mergedIsolationChecks.delete(rootId);
    }
  }

  private async autoDismissSettledFailuresAfterLeadTurn(
    sessionId: string,
    turnEndedAt: number,
  ): Promise<void> {
    if (!sessionId || sessionId === "default" || this.shuttingDown) return;
    const descendants = this.collectDescendantAgents(sessionId);
    if (descendants.length === 0) return;
    const candidates = descendants.filter(
      (a) =>
        a.status === "failed" &&
        !a.dismissedAt &&
        !this.deliveringFailureToParent.has(a.id) &&
        !this.hasPendingIsolationReview(a) &&
        (a.endedAt ?? a.lastActivityAt) <= turnEndedAt,
    );
    if (candidates.length === 0) return;

    let pendingSources = new Set<string>();
    if (this.inbox) {
      const pendingItems = await this.inbox.list(sessionId).catch(() => []);
      pendingSources = new Set(pendingItems.map((i) => i.sourceId));
    }
    if (this.shuttingDown) return;

    for (const cand of candidates) {
      if (pendingSources.has(cand.id) || this.deliveringFailureToParent.has(cand.id)) {
        continue;
      }
      const latest = this.cache.get(cand.id);
      if (
        !latest ||
        latest.status !== "failed" ||
        latest.dismissedAt !== undefined ||
        this.hasPendingIsolationReview(latest)
      ) {
        continue;
      }
      await this.persist(
        {
          ...latest,
          dismissedAt: turnEndedAt,
          ...(latest.takenOverBy
            ? {}
            : { takenOverBy: "lead", takenOverAt: turnEndedAt }),
        },
        true,
      );
      if (latest.childSessionId) {
        await this.sessions.releaseRuntimeSession(latest.childSessionId).catch(() => {});
      }
    }
  }
}

function normalizeAgentRetryBaseName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/(?:[-_#\s]+(?:v?\d+|retry|重试))$/u, "")
    .trim();
}

function isLikelyReplacementAgentName(prevName: string, nextName: string): boolean {
  const a = normalizeAgentRetryBaseName(prevName);
  const b = normalizeAgentRetryBaseName(nextName);
  return a.length > 0 && a === b;
}

const ACP_ACTIVITY_FILE_ABS_RE = /^File\s+(.+?):\s+((?:\/|~\/|[A-Za-z]:\\).+)$/;
const ACP_ACTIVITY_RUN_JSON_RE = /^(Run\s+[A-Za-z0-9_.:-]+):\s*[[{].*$/;
const ACP_ACTIVITY_WORKTREE_ABS_RE = /\/(?:Users|home)\/[^/\s'"]+\/\.mira\/worktrees\/[^/\s'"]+\/[^/\s'"]+\//g;
const ACP_ACTIVITY_WORKTREE_REL_RE = /(?:\.\.\/)+\.mira\/worktrees\/[^/\s'"]+\/[^/\s'"]+\//g;
const ACP_ACTIVITY_HOME_ABS_RE = /\/(?:Users|home)\/[^/\s'"]+\//g;

/** Cleans verbose ACP step lines (`▸ File ../../.mira/worktrees/...: /Users/...`) for concise activity summaries. */
export function formatAcpActivityStep(symbol: string, rawBody: string): string {
  let body = rawBody.trim();
  const fileMatch = ACP_ACTIVITY_FILE_ABS_RE.exec(body);
  if (fileMatch?.[1] && fileMatch[2]) {
    const rel = fileMatch[1].trim().replace(ACP_ACTIVITY_WORKTREE_REL_RE, "");
    const abs = fileMatch[2]
      .trim()
      .replace(ACP_ACTIVITY_WORKTREE_ABS_RE, "")
      .replace(ACP_ACTIVITY_HOME_ABS_RE, "~/");
    const chosen =
      (rel.endsWith("...") || rel.startsWith("../")) && !abs.endsWith("...")
        ? abs
        : abs.length > rel.length && rel.endsWith("...")
          ? abs
          : rel;
    body = `File ${chosen}`;
  } else {
    const runJsonMatch = ACP_ACTIVITY_RUN_JSON_RE.exec(body);
    if (runJsonMatch?.[1]) {
      body = runJsonMatch[1];
    } else {
      body = body
        .replace(ACP_ACTIVITY_WORKTREE_ABS_RE, "")
        .replace(ACP_ACTIVITY_WORKTREE_REL_RE, "")
        .replace(ACP_ACTIVITY_HOME_ABS_RE, "~/");
    }
  }
  return `${symbol} ${body}`.slice(0, 100);
}

function readGitAncestorShasSync(
  dir: string,
  ref: string,
): string[] | undefined {
  try {
    const res = spawnSync(
      "git",
      ["-C", dir, "rev-list", "--max-count=250", ref],
      {
        encoding: "utf8",
        timeout: 1500,
      },
    );
    if (res.status !== 0) return undefined;
    const list = (res.stdout ?? "")
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => /^[0-9a-f]{7,40}$/i.test(s));
    return list.length > 0 ? list : undefined;
  } catch {
    return undefined;
  }
}
