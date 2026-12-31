import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ISSUE_PROVIDER_POINT,
  extractRepoIssueNumbersFromMetadata,
  isIssueSessionMetadata,
  type IssueProvider,
} from "@mira/issue-api";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { ModelUsageReport } from "@mira/model-api";
import {
  resolveContextTokens,
  type AgentRuntime,
  type ApprovalRequestId,
  type Decision,
  type ExecSlotAcquirer,
  type ExpectedPrefixResetReason,
  type ModelInfo,
  type ModelRef,
  type OutboundPrivacyFilter,
  type OutboundPrivacyPass,
  type PermissionMode,
  type PromptCacheInvalidationReason,
  type PromptCacheInvalidationRecord,
  type PromptCacheOutboundFingerprint,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimeRewindPosition,
  type RuntimeSession,
  type RuntimeSessionTool,
  type ServedModelInfo,
  type SessionCompactionConfig,
  type SessionOptions,
  type SessionPromptCacheConfig,
  type SessionShakeSpillInput,
  type SessionShakeTarget,
  type ThinkingLevel,
  type ToolPermissionEvaluator,
  type TurnContext,
  type UserInput,
} from "@mira/runtime-api";
import type {
  StorageKeepReason,
  StorageSessionRef,
  StorageSessionState,
} from "@mira/storage-api";
import type {
  AgentReasonCode,
  AgentReasonParams,
  SessionAgentQueueSummary,
  SessionLaunchOptions,
  AgentModelSwitchRecord,
  AgentTerminationRecord,
  Store,
  StoredEvent,
} from "@mira/store-api";
import {
  formatUserPromptDisplaySummary,
  isUserPromptDisplay,
  SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
  SESSION_NOTE_MAX_LENGTH,
  comparePinnedOrder,
  mergePinnedOrder,
  resolvePinToTop,
  type SessionActivity,
  type SessionInterruptedBy,
  type SessionDeliveryChangedPayload,
  type SessionDeliveryPrCheckInput,
  type SessionDeliveryPrChecker,
  type SessionDeliveryPrInfo,
  type SessionDeliveryRequirement,
  type SessionDeliveryForeignChanges,
  type SessionDeliveryState,
  type SessionDeliveryStatus,
  type SessionPendingWork,
  type SessionDeliveryTarget,
  type SessionNote,
  type SessionNoteAuthor,
  type SessionOutcome,
  type SessionPromptSuggestion,
  type SessionRecap,
  type UserPromptDisplay,
  type ApprovalEffects,
} from "@mira/ui-api";
import type { ModelExecutionPlan } from "./model-redirects.ts";
import {
  buildPrefixUpdateNotice,
  buildSessionPrefixSnapshot,
  CACHE_FINGERPRINT_KV_PREFIX,
  CACHE_INVALIDATION_KV_PREFIX,
  isValidSessionPrefixSnapshot,
  MAX_CACHE_INVALIDATION_RECORDS,
  prefixSnapshotBlobKey,
  reconcileMcpServersWithSnapshot,
  reconcileToolsWithSnapshot,
  sanitizeCacheFingerprint,
  sanitizeCacheInvalidationRecord,
  type PrefixUpdateNoticeResult,
  type SessionPrefixKnownState,
  type SessionPrefixSnapshot,
} from "./session/prefix-snapshot.ts";
import {
  classifyPromptCacheState,
  decideSmartShake,
  MAX_SMART_SHAKE_DECISION_RECORDS,
  MIN_CONTEXT_TOKENS,
  sanitizeSmartShakeDecisionRecord,
  SMART_SHAKE_COOLDOWN_TURNS,
  SMART_SHAKE_DECISIONS_KV_PREFIX,
  type SmartShakeDecisionOutcome,
  type SmartShakeDecisionReason,
  type SmartShakeDecisionRecord,
  type SmartShakePrices,
} from "./session/smart-shake.ts";
import {
  simulateContextShakeReplay,
  type ContextShakeReplaySummary,
  type ReplayModelPrices,
  type ReplaySessionInput,
  type ReplayUsageSample,
} from "./session/context-shake-replay.ts";
import { AttachmentService } from "./attachment-service.ts";
import { isUserOnlyRequest } from "./user-only-guard.ts";
import { prepareShellInput } from "./powershell-analysis.ts";
import type { LayeredConfigService } from "./config/layered-config-service.ts";
import {
  BUILTIN_PROMPT_TEMPLATES,
  resolvePromptLanguage,
  type PromptTemplateRegistry,
} from "./config/prompt-registry.ts";
import { createScopedTranslator } from "./i18n/index.ts";
import sessionEnCatalog from "./locales/en/session.json";
import sessionZhCnCatalog from "./locales/zh-CN/session.json";

const SESSION_LOCALE_CATALOGS = {
  en: sessionEnCatalog,
  "zh-CN": sessionZhCnCatalog,
} as const;
import {
  GitService,
  WORKTREE_RETAIN_REASONS,
  WORKTREE_TRASH_DIR,
  type GitDefaultBranch,
  type GitSnapshotResult,
  type GitWorktreeEntry,
  type GitWorktreeInspectResult,
  type GitWorktreeListResult,
  type WorktreeRetainReason,
} from "./git-service.ts";
import {
  buildAgentWorktreeInstruction,
  DEFAULT_CONTINUE_PROMPT,
  DEFAULT_CONTINUE_PROMPT_ZH,
  DEFAULT_TITLE_SYSTEM_PROMPT,
  INTERRUPTED_TOOL_ERROR,
  parseLeadRouterJsonDecision,
  PROMPT_SUGGESTION_SYSTEM_PROMPT,
  sanitizeGeneratedTitle,
  sanitizePromptSuggestion,
  SESSION_ACTIVITY_CHANGED_TOPIC,
  SESSION_ACTIVITY_TOPIC,
  SESSION_APPROVAL_RESOLVED_TOPIC,
  SESSION_CHECKPOINT_TOPIC,
  SESSION_COMPACTED_TOPIC,
  SESSION_EVENT_TOPIC,
  SESSION_MOVED_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SESSION_PROMPT_SUGGESTION_UPDATED_TOPIC,
  SESSION_DELIVERY_CHANGED_TOPIC,
  SESSION_NOTE_UPDATED_TOPIC,
  SESSION_QUEUE_UPDATED_TOPIC,
  SESSION_RECAP_UPDATED_TOPIC,
  SESSION_ROLLBACK_UNDONE_TOPIC,
  SESSION_ROLLED_BACK_TOPIC,
  SESSION_SHAKEN_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  finalizeStoppedWork,
  formatAvailableRolesDescription,
  isToolExcludedForSubagentRole,
  isToolLessServedModel,
  stripSubagentAssignmentBoilerplate,
  type WorkStoppedInboxFilterItem,
} from "./session/session-helpers.ts";
import { buildDeliveryContinuePrompt } from "./session/delivery-prompt.ts";
import {
  bashCommandOf,
  extractGitWorktreeAddPaths,
  extractNamedPaths,
  isLinkedWorktreeDir,
  worktreeMatchesIssue,
} from "./session/worktree-ownership.ts";
import {
  formatUserShellRunForModel,
  formatUserShellRunsForContext,
  USER_SHELL_SERVICE_NAME,
  type UserShellService,
} from "./user-shell-service.ts";
export {
  buildAgentWorktreeInstruction,
  DEFAULT_CONTINUE_PROMPT,
  DEFAULT_CONTINUE_PROMPT_ZH,
  DEFAULT_TITLE_SYSTEM_PROMPT,
  INTERRUPTED_TOOL_ERROR,
  parseLeadRouterJsonDecision,
  sanitizeGeneratedTitle,
  sanitizePromptSuggestion,
  SESSION_ACTIVITY_CHANGED_TOPIC,
  SESSION_ACTIVITY_TOPIC,
  SESSION_APPROVAL_RESOLVED_TOPIC,
  SESSION_CHECKPOINT_TOPIC,
  SESSION_COMPACTED_TOPIC,
  SESSION_EVENT_TOPIC,
  SESSION_MOVED_TOPIC,
  SESSION_DELIVERY_CHANGED_TOPIC,
  type SessionDeliveryChangedPayload,
  SESSION_NOTE_UPDATED_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SESSION_PROMPT_SUGGESTION_UPDATED_TOPIC,
  SESSION_QUEUE_UPDATED_TOPIC,
  SESSION_RECAP_UPDATED_TOPIC,
  SESSION_ROLLBACK_UNDONE_TOPIC,
  SESSION_ROLLED_BACK_TOPIC,
  SESSION_SHAKEN_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
};

/** Outcomes that say the work is finished, as opposed to waiting on something. */
const FINISHED_OUTCOME_STATES: ReadonlySet<SessionOutcome["state"]> = new Set([
  "done",
  "can_close",
]);

export const MISSING_OUTCOME_FALLBACK_SUMMARY =
  "本轮已结束但未汇报结果：可继续该会话让它补充汇报，或确认无误后归档";
import {
  deriveStableMcpSessionKey,
  LocalMcpBridgeServer,
  MIRA_READ_RESOURCE_TOOL_NAME,
  MIRA_WRITE_RESOURCE_TOOL_NAME,
  selectToolsForExternalMcpBridge,
  type RegisteredMcpSession,
} from "./mcp-bridge-server.ts";
const NOTIFICATION_SERVICE_KEY = "notifications";

const SHELL_TOOL_NAMES: Readonly<Record<string, true>> = {
  bash: true,
  shell: true,
  exec: true,
  exec_command: true,
  run_command: true,
};
/**
 * Shell commands that can modify the workspace. Deliberately broad;
 * a false positive only keeps the conservative delivery check.
 */
const SHELL_WRITE_PATTERN =
  /(?:^|[\s;&|(])(?:rm|mv|cp|mkdir|touch|tee|patch|ln|truncate|install)\s|\b(?:sed|perl)\s+-[a-zA-Z]*i|\bgit\s+(?:add|commit|checkout|switch|reset|restore|merge|rebase|cherry-pick|revert|stash|apply|am|rm|mv|clean|pull|push|tag)\b|\b(?:bun|npm|pnpm|yarn|nr)\s+(?:i|install|add|remove|run|update|upgrade|x)\b|\bbunx?\b.*\bwrite\b|(?:^|[^0-9&>])>{1,2}\s*(?!\s*\/dev\/null\b|&)/;
/** Quoted literals are arguments, not shell syntax (e.g. `--search "merged:>=…"`). */
const SHELL_QUOTED_LITERAL = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
/** Commands that execute a quoted string as shell code; their quotes must stay visible. */
const SHELL_NESTED_EXEC = /\b(?:sh|bash|zsh|eval|xargs|ssh)\b|\s-c\s/;

/** File-writing tool names; matches `toolClass: "workspace-write"` builtins. */
const FILE_WRITE_TOOL_NAMES: Readonly<Record<string, true>> = {
  write: true,
  write_file: true,
  write_to_file: true,
  edit: true,
  edit_file: true,
  replace_file_content: true,
  multi_replace_file_content: true,
  ast_edit: true,
  apply_patch: true,
  multiedit: true,
  multi_edit: true,
  notebook_edit: true,
};

function isWorkspaceWritingShellCall(toolName: string, input: unknown): boolean {
  if (!SHELL_TOOL_NAMES[toolName.trim().toLowerCase()]) return false;
  const inputObj =
    input && typeof input === "object"
      ? (input as Readonly<Record<string, unknown>>)
      : undefined;
  const command =
    typeof inputObj?.command === "string"
      ? inputObj.command
      : typeof inputObj?.CommandLine === "string"
        ? inputObj.CommandLine
        : undefined;
  if (typeof command !== "string") return true;
  const scanned = SHELL_NESTED_EXEC.test(command)
    ? command
    : command.replace(SHELL_QUOTED_LITERAL, "''");
  return SHELL_WRITE_PATTERN.test(scanned);
}

/**
 * Backfill: whether a persisted runtime event proves the session wrote
 * to the workspace (a `file.changed`, a file-writing tool, or a writing shell command).
 */
export function isWorkspaceWriteEvent(event: unknown): event is WriteEventLike {
  if (!event || typeof event !== "object") return false;
  const ev = event as { type?: unknown; name?: unknown; input?: unknown };
  if (ev.type === "file.changed") return true;
  if (ev.type !== "tool.start" || typeof ev.name !== "string") return false;
  if (FILE_WRITE_TOOL_NAMES[ev.name.trim().toLowerCase()]) return true;
  return isWorkspaceWritingShellCall(ev.name, ev.input);
}

/** Dirty-file signature snapshot used to bracket opaque shell writes. */
interface DirtyFileSnapshot {
  readonly topLevel: string;
  /** Absolute path -> content signature (kind/size/mtime); deleted paths are `missing`. */
  readonly signatures: ReadonlyMap<string, string>;
}

interface PendingOpaqueWriteSnapshot {
  readonly cwd: string;
  readonly before: Promise<DirtyFileSnapshot | undefined>;
}

interface SessionNotificationSink {
  notify(input: {
    readonly source: string;
    readonly title: string;
    readonly message: string;
    readonly tone?: string;
    readonly level?: string;
    readonly skipInboxAlert?: boolean;
    readonly code?: string;
    readonly navigate?: Readonly<Record<string, unknown>>;
    readonly systemEvent?: string;
    readonly attentionKind?: string;
    readonly attentionId?: string;
  }): Promise<unknown>;
  recordEvent?(input: {
    readonly source: string;
    readonly category: "notification" | "runtime" | "channel" | "automation" | "session" | "autopilot";
    readonly level?: "needs-user" | "error" | "stalled" | "budget" | "info";
    readonly tone?: "default" | "brand" | "success" | "warning" | "danger";
    readonly title?: string;
    readonly message: string;
    readonly navigate?:
      | { readonly kind: "session"; readonly sessionId: string }
      | { readonly kind: "url"; readonly url: string }
      | { readonly kind: "page"; readonly pageId: string; readonly itemId?: string };
    readonly details?: Readonly<Record<string, unknown>>;
    readonly read?: boolean;
  }): unknown;
}
import {
  expandHomePath,
  isValidPermissionMode,
  isValidThinkingLevel,
  normalizeModelReasoningLevels,
  resolveCompactionConfig,
  resolveDefaultWorktreeDir,
  resolveEffectiveHardGates,
  resolveLinkedWorktreeMainRepoRoot,
  resolveMiraTmpDir,
  resolvePromptCacheConfig,
  resolveSessionExperienceConfig,
  resolveSessionProjectRoot,
  resolveThinkingLevelForModel,
  resolveWorktreeCleanupConfig,
  type MiraConfigStore,
  type SmartShakeMode,
  type ResolvedSessionExperienceConfig,
} from "./mira-config.ts";
import { RuntimeService } from "./runtime-service.ts";
import { defaultSessionFileLedger } from "./tools/file-ledger.ts";
import { defaultOutputSpillStore } from "./tools/spill-store.ts";
import { extractEditTargetPaths } from "./tools/edit-tool.ts";
import { defaultWorkspaceFileIndex } from "./tools/workspace-index.ts";
import {
  deriveSessionActivityState,
  transitionSessionActivity,
  type SessionInterruptReason,
} from "./session-activity.ts";
import { parseInterruptedBy } from "./session-interrupt.ts";
import {
  buildExtractiveRecap,
  buildSearchableContent,
  extractSessionTurns,
  isSessionWaitingForMove,
  matchSessionIdQueryRank,
  resolveTitleSystemPrompt,
  type TitleSystemPromptResolution,
} from "./session-recap-helpers.ts";
import {
  classifyModelError,
  computeRetryBackoffMs,
  GROUP_OTHER_RETRY_MAX_ATTEMPTS,
  GROUP_TRANSIENT_RETRY_MAX_ATTEMPTS,
  inferFailureScope,
  isCredentialReloginError,
  isGroupModelRef,
  isPermanentModelError,
  isPrivacyHoldMessage,
  parseErrorResetAt,
  quotaExhaustedUntil,
  TRANSIENT_RETRY_MAX_ATTEMPTS,
} from "./rate-limit-retry.ts";
import type {
  ModelHealthEntry,
  RecordFailureInput,
  RecordFailureResult,
} from "./model-health.ts";
import {
  checkApprovedModelOverride,
  type ApprovedModelEntry,
} from "./config/index.ts";
import {
  readLeadCandidatesLayeredConfig,
  readLeadModelOverrideParityConfig,
  readModelFallbackConfig,
} from "./parity-config.ts";
import {
  isGlobPatternConfinedForUntrusted,
  isReadPathConfinedToWorktree,
  isWritePathConfinedToWorktree,
} from "./secretary/external-intake-guard.ts";
import {
  type CustomHardGateRule,
  discoverGitWorktreeWriteRoots,
  type HardGateCategory,
  isDangerousApprovalRequest,
  isHardGated,
  matchCustomHardGate,
  matchHardGate,
  requiresApprovalForToolClass,
  SECRET_READ_CONFIG_GUIDANCE_EN,
} from "./tool-permissions.ts";
import {
  runExclusiveInTask,
  SANDBOX_SERVICE_NAME,
  type SandboxService,
} from "./sandbox-service.ts";
import { DEFAULT_BASH_TIMEOUT_SEC, MAX_BASH_TIMEOUT_SEC } from "./tools/bash-tool.ts";
import { findUntrustedRepoProblem } from "./untrusted-worktree.ts";
import { createCoreTranslator } from "./i18n/index.ts";
import {
  REPORT_OUTCOME_TOOL_DEFINITION,
  restoreOutcomeDecision,
  SESSION_OUTCOME_PROMPT_RULE,
} from "./tools/report-outcome-tool.ts";
import {
  detectTeamModeIntent,
  LEAD_VIRTUAL_URL_ONLY_TOOLS,
  TEAM_MODE_UPDATED_TOPIC,
  type TeamModeSource,
  type TeamModeState,
  type TeamModeValue,
  type TeamTierValue,
} from "./team-mode-intent.ts";
import {
  PLAN_MODE_STRIPPED_TOOLS,
  PLAN_MODE_TOOL_NAMES,
  SESSION_PLAN_UPDATED_TOPIC,
  type PlanState,
  type PlanSuggestion,
} from "./plan-mode-types.ts";
import { parseInternalUrl } from "./tools/internal-url-parse.ts";
import {
  countOpenTodos,
  SESSION_TODO_UPDATED_TOPIC,
  TODO_KV_PREFIX,
  type TodoItem,
} from "./tools/todo-tool.ts";
import {
  realpathLoose,
  type WriteEventLike,
  resolveWrittenPath,
  writtenPathsFromEvent,
} from "./session-written-paths.ts";

/** Cap on file names carried in a delivery status (counts stay exact). */
const DELIVERY_FILE_LIST_CAP = 50;

function toForeignChanges(
  files: readonly string[],
): SessionDeliveryForeignChanges | undefined {
  if (files.length === 0) return undefined;
  return { count: files.length, files: files.slice(0, DELIVERY_FILE_LIST_CAP) };
}
import { shouldSuggestTeamMode } from "./team-classifier.ts";
import {
  buildCoreToolPolicy,
  hasCoreToolPolicyHeading,
  syncAvailableToolsInPolicyPrompt,
} from "./tools/tool-policy.ts";

/** Provider errors that a different model cannot fix; never trigger the fallback chain. */
const CONTEXT_OVERFLOW_ERROR_RE =
  /context (?:length|window)|maximum context|too many tokens|prompt is too long/i;

function formatModelKey(model: ModelRef): string {
  return model.provider ? `${model.provider}/${model.id}` : model.id;
}

/** Hard-gate categories advertised to the model each turn via `turnContext`. */
const HARD_GATE_CATEGORIES = [
  "protected-branch",
  "publish-release-deploy",
  "secret-read",
  "remote-db-mutation",
  "outside-delete",
] as const satisfies readonly HardGateCategory[];

const ASK_REQUEST_TOPIC = "session.ask.request";
const ASK_RESOLVED_TOPIC = "session.ask.resolved";
const AGENTS_UPDATED_TOPIC = "session.agents.updated";
const AGENT_UPDATED_TOPIC_NAME = "agent.updated";
const DEFAULT_CONTINUE_WAIT_TIMEOUT_MS = 120_000;
/** Minimum time a session stays on its fallback model before the primary may be retried. */
const FALLBACK_MIN_HOLD_MS = 10 * 60_000;
/** Cap for escalated fallback hold when a reverted primary immediately fails again. */
const FALLBACK_MAX_HOLD_MS = 60 * 60_000;
const READ_ONLY_TOOL_SET = new Set<string>([
  "read",
  "grep",
  "glob",
  "lsp",
  "web_search",
  "todo",
  "wait",
  "yield",
  "ask",
  "stop_work",
]);

interface RoleDescriptorLike {
  readonly name: string;
  readonly description: string;
  readonly modelDescription?: string;
  readonly readOnly?: boolean;
  readonly blocking?: boolean;
  readonly tools?: readonly string[];
  readonly spawns?: readonly string[] | "*";
  readonly disabled?: boolean;
  readonly error?: string;
  readonly forbiddenByGuard?: boolean;
}

interface RoleRegistryLike {
  discoverRoles(cwd?: string): Promise<readonly RoleDescriptorLike[]>;
}

interface AgentServiceLike {
  listAgents(options?: {
    readonly sessionId?: string;
  }): ReadonlyArray<{
    readonly status: string;
    readonly name?: string;
    readonly childSessionId?: string;
    readonly lastActivityAt?: number;
    readonly stalled?: boolean;
  }>;
  collectDescendantAgents?(
    parentSessionId?: string,
  ): ReadonlyArray<{ readonly childSessionId?: string }>;
  countActiveSubagents?(parentSessionId: string): number;
  getSessionAgentQueueSummary?(
    parentSessionId: string,
  ): SessionAgentQueueSummary | undefined;
  holdResolvedApproval?(input: {
    readonly agentId: string;
    readonly childSessionId: string;
    readonly parentSessionId?: string;
    readonly requestId: ApprovalRequestId;
    readonly action: string;
    readonly detail?: Readonly<Record<string, unknown>>;
    readonly decision: Decision;
    readonly resolvedAt: number;
  }): Promise<{ readonly held: boolean; readonly duplicate?: boolean }>;
  isApprovalHeld?(requestId: ApprovalRequestId): boolean;
  getByChildSessionId?(
    childSessionId: string,
  ): { readonly id: string; readonly status: string } | undefined;
  stopAll?(options?: {
    readonly sessionId?: string;
    readonly suppressWakeups?: boolean;
    readonly termination?: {
      readonly by?: "user" | "lead" | "watch" | "system";
      readonly trigger?: string;
      readonly value?: string | number;
      readonly reason?: string;
    };
  }): Promise<{
    readonly stoppedCount: number;
    readonly agents?: ReadonlyArray<{ readonly id: string }>;
  }>;
  killAll?(options?: {
    readonly sessionId?: string;
    readonly activeOnly?: boolean;
    readonly deliverToParent?: boolean;
    readonly termination?: {
      readonly by?: "user" | "lead" | "watch" | "system";
      readonly trigger?: string;
      readonly value?: string | number;
      readonly reason?: string;
    };
  }): Promise<{ readonly killedCount: number }>;
  purgeBySession?(sessionId: string): Promise<number>;
}

interface BashJobManagerLike {
  hasCommandRunningSince?(cutoff: number): boolean;
  listJobs(sessionId?: string): ReadonlyArray<{ readonly status: string }>;
  killJobsInSessions?(
    sessionIds: ReadonlySet<string>,
    options?: { readonly includeServices?: boolean },
  ): { readonly stoppedJobs: ReadonlyArray<{ readonly id: string }> };
}

const CONTEXT_HANDOFF_HEADING = "## Context Handoff Summary";
const CONTEXT_HANDOFF_CONTINUE_PROMPT =
  "Context was handed off to a fresh window (see the Context Handoff Summary in your instructions). Continue the task from where it stopped; do not ask the user whether to continue.";

interface AskManagerLike {
  listPending(sessionId?: string): ReadonlyArray<unknown>;
  answer?(
    sessionId: string,
    askId: string,
    payload: { readonly cancelled?: boolean },
  ): boolean;
  supersedeForUserMessage?(sessionId: string): number;
  cancelForSession?(
    sessionId: string,
    options?: { readonly includeSubagentAsks?: boolean },
  ): number;
}

export type SessionStatus = "idle" | "running" | "error" | "disposed";
export type PermissionSource = "settings" | "session";
export type ThinkingSource = "settings" | "session";

const IGNORED_ERROR_REPEAT_LOG_MS = 10_000;
let lastIgnoredError = { line: "", loggedAt: 0, suppressed: 0 };

/** Logs a tolerated error; an identical line repeated in a row is logged at most once per 10s. */
function logIgnoredError(op: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  const line = `[session-service] ignored error in ${op}: ${detail}`;
  const now = Date.now();
  if (
    line === lastIgnoredError.line &&
    now - lastIgnoredError.loggedAt < IGNORED_ERROR_REPEAT_LOG_MS
  ) {
    lastIgnoredError.suppressed += 1;
    return;
  }
  if (lastIgnoredError.suppressed > 0) {
    console.debug(
      `${lastIgnoredError.line} (repeated ${lastIgnoredError.suppressed} more times)`,
    );
  }
  lastIgnoredError = { line, loggedAt: now, suppressed: 0 };
  console.debug(line);
}

function ignoreError(op: string): (err: unknown) => void {
  return (err: unknown) => {
    logIgnoredError(op, err);
  };
}

const DELIVERY_CHECK_CONCURRENCY = 4;

/**
 * Delivery states with nothing left only on this machine (work is pushed or in a PR).
 * Only these may be reclassified as `superseded` / `orphanedPrs` by `cleanSessions`.
 */
const CLEAN_NO_LOCAL_WORK_STATES: ReadonlySet<SessionDeliveryState> = new Set<
  SessionDeliveryState
>(["pr_open", "no_pr"]);

interface CleanMetadataPullRequest {
  readonly url: string;
  readonly state: string;
  readonly issueNumbers: readonly number[];
}

function toPositiveIntList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/** Read `metadata.pullRequests` (falling back to `metadata.pullRequest`). */
function readMetadataPullRequests(
  metadata: Readonly<Record<string, unknown>> | undefined,
): CleanMetadataPullRequest[] {
  const parse = (raw: unknown): CleanMetadataPullRequest | undefined => {
    if (!raw || typeof raw !== "object") return undefined;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.url !== "string" || !rec.url.trim()) return undefined;
    return {
      url: rec.url.trim(),
      state: typeof rec.state === "string" ? rec.state : "open",
      issueNumbers: toPositiveIntList(rec.issueNumbers),
    };
  };
  const list = Array.isArray(metadata?.pullRequests)
    ? (metadata.pullRequests as unknown[])
        .map(parse)
        .filter((pr): pr is CleanMetadataPullRequest => pr !== undefined)
    : [];
  if (list.length > 0) return list;
  const single = parse(metadata?.pullRequest);
  return single ? [single] : [];
}

/**
 * Check whether session metadata records at least one PR and all of them are
 * already merged (used when a root session on the shared default branch did its
 * actual work on a child worktree/PR branch).
 */
function readMergedMetadataPr(
  metadata: Readonly<Record<string, unknown>> | undefined,
): { readonly allMerged: boolean; readonly pr?: SessionDeliveryPrInfo } {
  const prs = readMetadataPullRequests(metadata);
  if (prs.length === 0 || !prs.every((pr) => pr.state === "merged")) {
    return { allMerged: false };
  }
  const rawList = Array.isArray(metadata?.pullRequests)
    ? (metadata.pullRequests as unknown[])
    : metadata?.pullRequest !== undefined
      ? [metadata.pullRequest]
      : [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const num = typeof rec.number === "number" && Number.isInteger(rec.number) && rec.number > 0
      ? rec.number
      : undefined;
    if (num !== undefined) {
      return {
        allMerged: true,
        pr: {
          number: num,
          state: "merged",
          ...(typeof rec.url === "string" && rec.url.trim() ? { url: rec.url.trim() } : {}),
          ...(typeof rec.title === "string" && rec.title.trim() ? { title: rec.title.trim() } : {}),
        },
      };
    }
  }
  return { allMerged: true };
}

function readOpenMetadataPr(
  metadata: Readonly<Record<string, unknown>> | undefined,
  defaultBranch?: string,
): SessionDeliveryPrInfo | undefined {
  const rawList = Array.isArray(metadata?.pullRequests)
    ? (metadata.pullRequests as unknown[])
    : metadata?.pullRequest !== undefined
      ? [metadata.pullRequest]
      : [];
  let latestOpen: SessionDeliveryPrInfo | undefined;
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const st =
      typeof rec.state === "string" ? rec.state.trim().toLowerCase() : "";
    if (st !== "open") continue;
    const num =
      typeof rec.number === "number" &&
      Number.isInteger(rec.number) &&
      rec.number > 0
        ? rec.number
        : undefined;
    if (num === undefined) continue;
    const prBranch =
      typeof rec.branch === "string" ? rec.branch.trim() : undefined;
    if (defaultBranch && prBranch && prBranch === defaultBranch) continue;
    latestOpen = {
      number: num,
      state: "open",
      ...(typeof rec.url === "string" && rec.url.trim()
        ? { url: rec.url.trim() }
        : {}),
      ...(typeof rec.title === "string" && rec.title.trim()
        ? { title: rec.title.trim() }
        : {}),
    };
  }
  return latestOpen;
}

function hasMatchingMetadataPrBranch(
  metadata: Readonly<Record<string, unknown>> | undefined,
  currentBranch: string | undefined,
): boolean {
  if (!currentBranch) return false;
  const rawList = Array.isArray(metadata?.pullRequests)
    ? (metadata.pullRequests as unknown[])
    : metadata?.pullRequest !== undefined
      ? [metadata.pullRequest]
      : [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const prBranch =
      typeof rec.branch === "string" ? rec.branch.trim() : undefined;
    if (prBranch && prBranch === currentBranch) return true;
  }
  return false;
}

function hasDistinctMetadataPrBranch(
  metadata: Readonly<Record<string, unknown>> | undefined,
  currentBranch: string | undefined,
): boolean {
  if (!currentBranch) return false;
  const rawList = Array.isArray(metadata?.pullRequests)
    ? (metadata.pullRequests as unknown[])
    : metadata?.pullRequest !== undefined
      ? [metadata.pullRequest]
      : [];
  if (rawList.length === 0) return false;
  let sawBranch = false;
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const prBranch =
      typeof rec.branch === "string" ? rec.branch.trim() : undefined;
    if (!prBranch) continue;
    sawBranch = true;
    if (prBranch === currentBranch) return false;
  }
  return sawBranch;
}

const CLEAN_ARCHIVE_CONCURRENCY = 4;
const DEFERRED_ARCHIVE_SETTLE_MS = 30_000;
const WORKTREE_CLEANUP_CONCURRENCY = 4;

interface BatchWorktreeCleanupContext {
  readonly managedCheckerByRepo: Map<
    string,
    Promise<(candidatePath: string) => boolean>
  >;
  readonly worktreeListByRepo: Map<
    string,
    Promise<GitWorktreeListResult | null>
  >;
  readonly sharedInspectByRepo: Map<
    string,
    Promise<{
      readonly defaultBranch?: { readonly ref: string; readonly localName: string };
      readonly remoteUrl?: string;
    }>
  >;
  readonly originDefaultByRepo: OriginDefaultByRepo;
}

/** One fetch of origin's default branch per repository, shared by a batch or scan. */
type OriginDefaultByRepo = Map<string, Promise<GitDefaultBranch | undefined>>;

function createBatchWorktreeCleanupContext(): BatchWorktreeCleanupContext {
  return {
    managedCheckerByRepo: new Map(),
    worktreeListByRepo: new Map(),
    sharedInspectByRepo: new Map(),
    originDefaultByRepo: new Map(),
  };
}

/** Overall limit for the fetch and PR lookup that may prove a worktree's commits are merged. */
const WORKTREE_MERGE_CHECK_TIMEOUT_MS = 5_000;

interface WorktreeMergeCheck {
  readonly signal: AbortSignal;
  readonly originDefaultByRepo: OriginDefaultByRepo;
}

interface CleanWorktree {
  readonly inspected: GitWorktreeInspectResult;
  readonly headSha: string;
  readonly defaultBranch: GitDefaultBranch;
}

function createWorktreeMergeCheck(
  originDefaultByRepo: OriginDefaultByRepo = new Map(),
): WorktreeMergeCheck {
  return {
    signal: AbortSignal.timeout(WORKTREE_MERGE_CHECK_TIMEOUT_MS),
    originDefaultByRepo,
  };
}

/** Resolves to `undefined` when `promise` rejects or `signal` aborts first. */
function settleBefore<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve) => {
    const onAbort = () => resolve(undefined);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise
      .then(resolve, onAbort)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function readWorktreeRetained(value: unknown): SessionWorktreeRetainedInfo | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = value as Readonly<Record<string, unknown>>;
  const reason = WORKTREE_RETAIN_REASONS.find((known) => known === raw.reason);
  if (typeof raw.path !== "string" || !raw.path || !reason) return undefined;
  return {
    path: raw.path,
    ...(typeof raw.branch === "string" && raw.branch ? { branch: raw.branch } : {}),
    reason,
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

/** How far each state has progressed; `-1` = never satisfies a requirement except `none`. */
const DELIVERY_STATE_RANK: Readonly<Record<SessionDeliveryState, number>> = {
  unknown: -1,
  uncommitted: 0,
  unpushed: 0,
  no_pr: 1,
  pr_open: 2,
  delivered: 3,
  none: 3,
};

const DELIVERY_REQUIREMENT_RANK: Readonly<
  Record<SessionDeliveryRequirement, number>
> = {
  none: -Infinity,
  pushed: 1,
  pr: 2,
  merged: 3,
};

/** Apply a per-session requirement override on top of the project-default verdict. */
export function applyDeliveryRequirement(
  raw: SessionDeliveryStatus,
  requires: SessionDeliveryRequirement | undefined,
): SessionDeliveryStatus {
  if (!requires) return raw;
  const archivable =
    DELIVERY_STATE_RANK[raw.state] >= DELIVERY_REQUIREMENT_RANK[requires];
  const { reason: _reason, ...rest } = raw;
  return {
    ...rest,
    requires,
    archivable,
    ...(!archivable && raw.reason ? { reason: raw.reason } : {}),
  };
}

function hasMergedPr(delivery: SessionDeliveryStatus | undefined): boolean {
  return delivery?.state === "delivered" && delivery.pr?.state === "merged";
}

function deliveryFingerprint(d: SessionDeliveryStatus): string {
  return [
    d.state,
    d.archivable,
    d.requires ?? "",
    d.reason ?? "",
    d.branch ?? "",
    d.unpushedCommits ?? 0,
    d.pr ? `${d.pr.number}:${d.pr.state}` : "",
    (d.uncommittedFiles ?? []).join(","),
    d.foreignChanges?.count ?? 0,
  ].join("|");
}

export interface SessionWorktreeState {
  readonly enabled: boolean;
  readonly repoRoot: string;
  readonly projectWorktreeDir: string;
  readonly path?: string;
  readonly branch?: string;
  readonly suggestedBranch?: string;
}

export interface CreateSessionOptions extends SessionOptions, SessionLaunchOptions {
  /**
   * When true, worktree creation is deferred to the Agent upon starting the
   * session rather than eagerly creating a worktree on disk before a prompt.
   */
  readonly worktree?: boolean;
  /**
   * Optional suggested branch / slug passed to `<mira_worktree_instruction>`
   * without polluting the visible user prompt.
   */
  readonly worktreeBranch?: string;
  /** Optional deterministic opening rigor prediction inputs. */
  readonly rigorPredictionInput?: {
    readonly text?: string;
    readonly files?: readonly string[];
    readonly labels?: readonly string[];
    readonly source?:
      | "opening"
      | "github-start"
      | "github-start-batch"
      | "github-auto-start"
      | "github-issue-triage"
      | "session-create";
  };
  /**
   * Optional pre-flight lead model routing request when starting work (`modelSource: "auto"`).
   * `context` is read only by the fast router model and never injected into conversation history.
   */
  readonly preflightRouting?: {
    readonly enabled: boolean;
    readonly context?: string;
    readonly teamMode?: boolean;
  };
  /** Optional explicit runtime ID override for this session. */
  readonly runtimeId?: string;
  /**
   * When true, `createSession` fails synchronously before creating any worktree,
   * runtime session, or persisted session record if no available model can be resolved.
   */
  readonly requireAvailableModel?: boolean;
  /**
   * When true and no explicit model or `default` tier is configured (e.g. a non-team
   * launch with `defaultModel=null`), falls back to the first runtime-available
   * `session.leadCandidates` entry instead of failing with `NO_MODEL_CONFIGURED`.
   */
  readonly fallbackToLeadCandidates?: boolean;
  /**
   * Model role key (e.g. `team_coder`) the session model was resolved from. Enables
   * that role's `retry.fallbackChains` when the model fails with a provider error.
   */
  readonly modelRole?: string;
  /**
   * When true, this root session is governed by `session.leadCandidates` and
   * `session.leadModelOverride` for creation, runtime fallback, and mid-session `setModel`.
   * Persisted on the session so restarts preserve governance.
   */
  readonly leadGoverned?: boolean;
  /**
   * User-initiated model choice from desktop UI: bypasses `session.leadModelOverride.enabled`
   * while still enforcing membership in enabled `session.leadCandidates` or
   * `session.leadModelOverride.allow`. CLI paths must leave this unset/false.
   */
  readonly operatorInitiated?: boolean;
}

export interface SessionTeamModeBrief {
  readonly mode: TeamModeValue;
  readonly tier: TeamTierValue;
  readonly guardEnabled: boolean;
  readonly userLocked: boolean;
  readonly source: TeamModeSource;
}

export type ModelSource = "auto" | "explicit";

export interface SessionLeadRoutingInfo {
  readonly mode: "default" | "preflight" | "fallback";
  readonly routerModel?: string;
  readonly reason?: string;
  readonly candidateCount: number;
  /** `session.leadCandidates[].model` of the chosen candidate; its own fallbacks apply on failure. */
  readonly candidate?: string;
  /** Enabled candidates skipped because their provider hit a hard quota. */
  readonly quotaSkipped?: readonly string[];
}

export interface SessionWorktreeRetainedInfo {
  readonly path: string;
  readonly branch?: string;
  readonly reason: WorktreeRetainReason;
}

export interface SessionDisposeResult {
  readonly ok: true;
  readonly worktreeRemoved?: boolean;
  readonly worktreeBranchDeleted?: boolean;
  readonly worktreeRetained?: SessionWorktreeRetainedInfo;
  readonly releasedRuntimeBytes?: number;
}

export interface WorktreePruneItem {
  readonly repoRoot: string;
  readonly path: string;
  readonly branch?: string;
  readonly sessionId?: string;
  readonly managed: boolean;
  readonly orphan: boolean;
  readonly action: "removed" | "would_remove" | "retained";
  readonly branchDeleted?: boolean;
  readonly retainReason?: WorktreeRetainReason;
  readonly error?: string;
}

export interface WorktreePruneResult {
  readonly dryRun: boolean;
  readonly scanned: number;
  readonly removed: number;
  readonly retained: number;
  readonly prunedRepos: readonly string[];
  readonly items: readonly WorktreePruneItem[];
}

export interface SessionNoteUpdatedPayload {
  readonly sessionId: string;
  readonly note: SessionNote | null;
}

export interface SetSessionNoteResult {
  readonly sessionId: string;
  readonly note: SessionNote;
  readonly updated: boolean;
  readonly reason?: "user_note_exists";
}

export interface SessionSummary {
  readonly id: string;
  readonly runtimeId: string;
  readonly runtimeSessionId?: string;
  readonly cwd: string;
  readonly projectCwd?: string;
  readonly worktree?: SessionWorktreeState;
  readonly worktreeRetained?: SessionWorktreeRetainedInfo;
  readonly status: SessionStatus;
  readonly model?: ModelRef;
  readonly modelSource?: ModelSource;
  /** Original logical model when redirected via `models.redirects`. */
  readonly routedFromModel?: ModelRef;
  /** Actual upstream model identity resolved for the current session model (e.g. via routing group). */
  readonly servedModel?: ServedModelInfo;
  /** Pre-flight lead candidate routing metadata when selected from `session.leadCandidates`. */
  readonly leadRouting?: SessionLeadRoutingInfo;
  /** Whether this root session is governed by `session.leadCandidates`. */
  readonly leadGoverned?: boolean;
  readonly thinkingLevel?: ThinkingLevel;
  readonly thinkingSource?: ThinkingSource;
  readonly permissionMode: PermissionMode;
  readonly permissionSource: PermissionSource;
  readonly createdAt: number;
  readonly lastError?: string;
  readonly interrupted?: boolean;
  readonly interruptReason?: SessionInterruptReason;
  /** Set only with `interruptReason: "user"`, when the caller that stopped it is known. */
  readonly interruptedBy?: SessionInterruptedBy;
  readonly activity?: SessionActivity;
  readonly outcome?: SessionOutcome;
  /** Last fact-based delivery check; refreshed on turn end and before archive. */
  readonly delivery?: SessionDeliveryStatus;
  /** Session-level delivery requirement override. */
  readonly deliveryRequires?: SessionDeliveryRequirement;
  /** Open todos / pending reminder of a root session; absent when there are none. */
  readonly pendingWork?: SessionPendingWork;
  readonly recap?: SessionRecap;
  readonly promptSuggestion?: SessionPromptSuggestion;
  /** Plain-text session note. */
  readonly note?: SessionNote;
  readonly lastActiveAt?: number;
  readonly searchSnippet?: string;
  readonly title?: string;
  readonly pinned?: boolean;
  readonly sortOrder?: number;
  readonly archived?: boolean;
  readonly archivedAt?: number;
  readonly forkedFromTurn?: number;
  readonly parentSessionId?: string;
  readonly teamMode?: boolean;
  readonly teamModeState?: SessionTeamModeBrief;
  readonly waitingAgentNames?: readonly string[];
  /** Present only when this session has queued teammates (including approval resumers). */
  readonly agentQueue?: SessionAgentQueueSummary;
  /**
   * The first user message mentioned team mode but the intent was unclear
   * (discussion / question). Team mode stays off and unlocked; the UI shows a one-click
   * "turn on team mode" hint that calls `team.mode.set`. Only present while mode is off.
   */
  readonly teamModeSuggested?: boolean;
  /** Session plan mode state. */
  readonly planState?: PlanState;
  /** Pending model suggestion to enter plan mode. */
  readonly planSuggestion?: PlanSuggestion;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /**
   * Whether this session ever ran a file-writing tool. `false` exempts it
   * from delivery checks; absent (legacy sessions) is backfilled from event history.
   */
  readonly wroteFiles?: boolean;
}

interface PersistedSessionSummary extends SessionSummary {
  readonly systemPrompt?: string;
  /** Content-addressed reference (`prompt_blob:<sha256>`) deduplicating identical system prompts across sessions. */
  readonly systemPromptBlobKey?: string;
  /** Content-addressed reference (`prefix_snapshot_blob:<sha256>`) for pinned contextFiles/skills/tools. */
  readonly prefixSnapshotBlobKey?: string;
  /** Value-free digest map of the last context/skills/tool-description state accepted by the model. */
  readonly prefixKnownState?: SessionPrefixKnownState;
  /** Pending intentional prefix snapshot refresh (compaction, handoff, model-switch, cwd-move). */
  readonly pendingPrefixSnapshotRefresh?: ExpectedPrefixResetReason;
  /** Model role whose fallback chain applies. */
  readonly modelRole?: string;
  /** Matched `session.leadCandidates[].model` spec for governed lead sessions. */
  readonly governedLeadCandidate?: string;
  /** Prompts waiting to be sent; survive a Core restart. */
  readonly queuedPrompts?: readonly QueuedPromptItem[];
  /** Mid-turn additions accepted by the runtime but not yet consumed; survive a Core restart. */
  readonly pendingTurnAdditions?: readonly QueuedPromptItem[];
  /** Underlying runtime transcript ID when distinct from Mira's canonical session ID (e.g. after context handoff). */
  readonly runtimeSessionId?: string;
  /** Pending context handoff flag so a restart before the next turn still opens a fresh runtime transcript. */
  readonly freshRuntimeOnNextStart?: boolean;
  /** Last directory known to the model before a move or missing-cwd recovery; cleared once delivered. */
  readonly movedFromCwd?: string;
  /** Pending summary rebuild flag when runtime transcript recovery fell back to a fresh session. */
  readonly needsContextRebuild?: boolean;
  /** True when `projectCwd` was explicitly set by the user (update or cross-project reorder). */
  readonly projectCwdExplicit?: boolean;
  /** Whether `<mira_worktree_instruction>` has already been delivered to this session. */
  readonly worktreeInstructionSent?: boolean;
  /**
   * Per opaque shell tool-call id, the paths its before/after dirty-file
   * snapshot proved it wrote (inside a shared checkout). Tool calls absent here are
   * conservatively treated as unresolved opaque writes when replaying events.
   */
  readonly opaqueWriteResolutions?: Readonly<Record<string, readonly string[]>>;
}

export interface SessionAnnotationPatch {
  readonly title?: string;
  readonly pinned?: boolean;
  readonly sortOrder?: number;
  readonly projectCwd?: string;
  readonly archived?: boolean;
  readonly lastActiveAt?: number;
  /** Shallow-merged into `session.metadata` (keys set to `undefined` are removed). */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * How to interpret an annotation patch.
 *
 * Only the user-facing `session.update` / `session.reorder` commands represent a
 * user choice; every automatic caller (plugin session start, secretary dispatch,
 * automation, autopilot) keeps the project `createSession` resolved.
 */
export interface SessionAnnotationOptions {
  /**
   * Whether `patch.projectCwd` is the user's explicit project choice, so later
   * moves (`session.move`, worktree relocation, missing-cwd recovery) keep it.
   * Defaults to `false`: an automatic assignment must never pin the project.
   */
  readonly projectCwdExplicit?: boolean;
  /**
   * Persist and emit the summary even when the patch changes nothing. Plugin
   * session starts use it so the session appears in the sidebar (under the
   * project `createSession` resolved) before its first turn ends.
   */
  readonly persistWhenUnchanged?: boolean;
}

export interface ReorderSessionsOptions {
  readonly sessionIds: readonly string[];
  readonly movedSessionId?: string;
  /** User-facing `session.reorder` target project; marks `projectCwd` explicit once it really changes. */
  readonly projectCwd?: string;
  readonly pinned?: boolean;
}

export interface ArchiveSessionOptions {
  readonly force?: boolean;
  /**
   * For archiving nobody asked for by hand: while the session or a subagent is still
   * working, wait for it to finish. A new user message cancels the wait.
   */
  readonly whenSettled?: boolean;
}

export interface InspectSessionDeliveryOptions {
  /** Override `session.delivery.archiveOnPrOpen` config for this check. */
  readonly archiveOnPrOpen?: boolean;
  /**
   * Also inspect git for a pure-conversation session so the result carries
   * `foreignChanges` (display only). Archive / clean decisions never need it.
   */
  readonly withForeignChanges?: boolean;
}

export interface CleanSkippedDetail {
  readonly sessionId: string;
  readonly title: string;
  readonly reason: StorageKeepReason;
  readonly detail?: string;
  readonly lastUsedAt?: number;
}

export interface CleanFailedItem {
  readonly sessionId: string;
  readonly error: string;
}

export interface CleanSessionsOptions {
  readonly projectCwd?: string;
  readonly mode?: "archive" | "dispose";
  readonly keepRecent?: number;
  readonly olderThanDays?: number;
  /** Exact age threshold in milliseconds; takes precedence over `olderThanDays` when set. */
  readonly olderThanMs?: number;
  /** Optional clock override (ms since epoch) for deterministic age checks. */
  readonly now?: number;
  readonly excludeSessionIds?: readonly string[];
  readonly includePinned?: boolean;
  readonly includeArchived?: boolean;
  /** Only clean sessions that are currently archived (non-archived sessions are skipped as `not_archived`). */
  readonly archivedOnly?: boolean;
  /** Target root sessions (default `"roots"`) or finished child subagent sessions (`"subagents"`). */
  readonly targetKind?: "roots" | "subagents";
  /** Also clean sessions with undelivered or pending follow-up work (default: false). */
  readonly includeUndelivered?: boolean;
  readonly dryRun?: boolean;
  /**
   * Explicit allowlist of root session ids. When provided, only these sessions are
   * considered (pinned and busy sessions are still skipped). Lets the UI archive
   * exactly what the user ticked in a preview, never sessions created afterwards.
   */
  readonly sessionIds?: readonly string[];
}

export interface CleanSessionsResult {
  readonly ok: true;
  readonly mode: "archive" | "dispose";
  readonly dryRun: boolean;
  readonly cleanedCount: number;
  readonly sessionIds: readonly string[];
  readonly skippedPinnedCount: number;
  readonly skippedActiveCount: number;
  readonly skippedUndeliveredCount: number;
  /** Sessions kept because of undelivered or pending follow-up work. */
  readonly skippedUndelivered: readonly CleanSkippedUndelivered[];
  /** Per-session skip details with normalized storage keep reasons. */
  readonly skippedDetails?: readonly CleanSkippedDetail[];
  /** Per-session failures during dispose (one failure never aborts the rest). */
  readonly failedItems?: readonly CleanFailedItem[];
  /** Dry-run classification of candidate root sessions by delivery. */
  readonly groups?: CleanSessionGroups;
  /** Non-dry-run archive mode: root session ids actually archived in this run. */
  readonly archivedSessionIds?: readonly string[];
  /** Non-dry-run archive mode: archived count per classification group. */
  readonly archivedCounts?: CleanArchivedCounts;
}

export interface CleanSessionGroups {
  readonly archivable: readonly string[];
  readonly needsWrapUp: readonly string[];
  readonly undetermined: readonly string[];
  /** Same issue taken over by a newer live session; no unfinished local work. */
  readonly superseded: readonly string[];
  /** Metadata PR still open but no live session is pushing it forward. */
  readonly orphanedPrs: readonly string[];
  /** Nothing left to deliver, but open todos or a pending reminder remain. */
  readonly pendingWork: readonly string[];
}

export interface CleanArchivedCounts {
  readonly archivable: number;
  readonly superseded: number;
  readonly orphanedPrs: number;
}

export interface UnarchiveSessionsResult {
  readonly ok: true;
  readonly restoredCount: number;
  readonly failedCount: number;
  readonly restored: readonly string[];
  readonly failed: readonly { readonly sessionId: string; readonly error: string }[];
}

export interface CleanSkippedUndelivered {
  readonly sessionId: string;
  readonly title: string;
  readonly state: SessionDeliveryState;
  readonly reasons: readonly string[];
}

export interface SessionUsageEventMeta {
  readonly projectCwd?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly title?: string;
}

export interface SessionRuntimeEventPayload {
  readonly sessionId: string;
  readonly event: RuntimeEvent;
  /**
   * Checkout root the session was writing in when the event happened.
   * Keeps historical relative paths tied to that root after the session's cwd moves.
   */
  readonly cwd?: string;
  /** Point-in-time attribution attached to `usage` events for daily rollup accuracy. */
  readonly usageMeta?: SessionUsageEventMeta;
}

export interface SessionCheckpointInfo {
  readonly turnIndex: number;
  readonly cwd: string;
  readonly gitSnapshotSha?: string;
  readonly gitHeadSha?: string;
  readonly gitBranch?: string;
  readonly canRestoreFiles: boolean;
}

/**
 * Git baseline recorded for a session's workspace, used by team rigor and
 * silence-watch so pre-existing commits before the session started are not treated
 * as uncommitted/unverified work authored by the new session.
 */
export interface SessionRigorBaseline {
  readonly openingGitHeadSha?: string;
  readonly openingCwd?: string;
  readonly prBaseBranch?: string;
  readonly prBaseRef?: string;
}

const OPENING_GIT_HEX_40_RE = /^[0-9a-f]{40}$/i;

function readPackedGitRefShaSync(dotGitDir: string, refPath: string): string | undefined {
  try {
    const packed = fs.readFileSync(path.join(dotGitDir, "packed-refs"), "utf8");
    for (const rawLine of packed.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const spaceIdx = line.indexOf(" ");
      if (spaceIdx <= 0) continue;
      const sha = line.slice(0, spaceIdx).trim();
      const name = line.slice(spaceIdx + 1).trim();
      if (name === refPath && OPENING_GIT_HEX_40_RE.test(sha)) {
        return sha;
      }
    }
  } catch {
    // ignore missing packed-refs
  }
  return undefined;
}

function readGitHeadShaFastSync(cwd: string): string | undefined {
  let current = path.resolve(cwd);
  for (;;) {
    const dotGitCandidate = path.join(current, ".git");
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(dotGitCandidate);
    } catch {
      st = undefined;
    }
    if (st) {
      try {
        let gitDir = dotGitCandidate;
        let commonGitDir = dotGitCandidate;
        if (st.isFile()) {
          const gitfileText = fs.readFileSync(dotGitCandidate, "utf8").trim();
          const match = /^gitdir:\s*(.+)$/i.exec(gitfileText);
          if (!match?.[1]) return undefined;
          gitDir = path.resolve(current, match[1].trim());
          commonGitDir = gitDir;
          try {
            const commondirRel = fs
              .readFileSync(path.join(gitDir, "commondir"), "utf8")
              .trim();
            if (commondirRel) {
              commonGitDir = path.resolve(gitDir, commondirRel);
            }
          } catch {
            // standalone gitdir without commondir
          }
        }
        const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
        if (OPENING_GIT_HEX_40_RE.test(headRaw)) {
          return headRaw;
        }
        const refMatch = /^ref:\s*(.+)$/i.exec(headRaw);
        if (!refMatch?.[1]) return undefined;
        const refRel = refMatch[1].trim();
        for (const baseDir of [gitDir, commonGitDir]) {
          try {
            const refSha = fs.readFileSync(path.join(baseDir, refRel), "utf8").trim();
            if (OPENING_GIT_HEX_40_RE.test(refSha)) {
              return refSha;
            }
          } catch {
            // try packed-refs next
          }
          const packedSha = readPackedGitRefShaSync(baseDir, refRel);
          if (packedSha) return packedSha;
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function isExistingDirectory(dir: string | undefined): boolean {
  if (!dir) return false;
  try {
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Returns the nearest existing Git repository root that encloses `cwd`
 * (used when a nested worktree directory was deleted and no fallback was
 * recorded on the session).
 */
function findEnclosingGitRepo(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  let current = path.resolve(cwd);
  for (;;) {
    if (isExistingDirectory(current)) {
      try {
        if (fs.existsSync(path.join(current, ".git"))) {
          return current;
        }
      } catch {
        // Ignore unreadable directories.
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function readNonEmptyTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractSessionMetadataPrBase(
  metadata: Readonly<Record<string, unknown>> | undefined,
): { readonly prBaseBranch?: string; readonly prBaseRef?: string } {
  if (!metadata) return {};

  let prBaseRef =
    readNonEmptyTrimmedString(metadata.prBaseRef) ??
    readNonEmptyTrimmedString(metadata.prBaseSha);
  let prBaseBranch = readNonEmptyTrimmedString(metadata.prBaseBranch);

  const candidates: Record<string, unknown>[] = [];
  if (Array.isArray(metadata.pullRequests)) {
    const prs = metadata.pullRequests.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
    const openPr = prs.find(
      (pr) => typeof pr.state === "string" && pr.state.trim().toLowerCase() === "open",
    );
    if (openPr) candidates.push(openPr);
    candidates.push(...prs);
  }
  if (
    metadata.pullRequest &&
    typeof metadata.pullRequest === "object" &&
    !Array.isArray(metadata.pullRequest)
  ) {
    candidates.push(metadata.pullRequest as Record<string, unknown>);
  }

  for (const pr of candidates) {
    if (!prBaseRef) {
      prBaseRef =
        readNonEmptyTrimmedString(pr.baseRefOid) ??
        readNonEmptyTrimmedString(pr.baseSha) ??
        readNonEmptyTrimmedString(pr.baseCommit);
    }
    if (!prBaseBranch) {
      prBaseBranch =
        readNonEmptyTrimmedString(pr.baseRefName) ??
        readNonEmptyTrimmedString(pr.baseBranch) ??
        (typeof pr.base === "string"
          ? readNonEmptyTrimmedString(pr.base)
          : pr.base && typeof pr.base === "object" && !Array.isArray(pr.base) && "ref" in pr.base
            ? readNonEmptyTrimmedString(pr.base.ref)
            : undefined);
    }
    if (prBaseRef || prBaseBranch) break;
  }

  return {
    ...(prBaseBranch ? { prBaseBranch } : {}),
    ...(prBaseRef ? { prBaseRef } : {}),
  };
}

/** Structured system notice so UIs can localize title and list instead of showing the lead-facing English text. */
export interface SessionInboxNoticeAgent {
  readonly id: string;
  readonly name: string;
  readonly role?: string;
  readonly state?: "running" | "queued" | "aborted";
  readonly detail?: string;
}

export interface SessionInboxNoticeParamsMap {
  readonly contextHandoff: {
    readonly usageTokens: number;
    readonly thresholdTokens?: number;
    readonly usagePercent?: number;
    readonly thresholdPercent?: number;
    readonly contextWindow?: number;
  };
  readonly agentStalled: {
    readonly minutes: number;
    readonly limitMinutes: number;
  };
  readonly agentWaitingExternal: {
    readonly minutes: number;
    readonly limitMinutes: number;
  };
  readonly silenceWatch: {
    readonly level: string;
    readonly deliveryTarget?: string;
    readonly missing: readonly {
      readonly kind: string;
      readonly roles: readonly string[];
    }[];
  };
  readonly verifierTerminated: {
    readonly missingKind: string;
  };
  readonly watchAlert: {
    readonly rule: string;
    readonly enforced: boolean;
    readonly count?: number;
    readonly limit?: number;
  };
  readonly browserReady: { readonly reason?: string };
  readonly browserClosed: { readonly reason?: string };
  readonly browserTakenOver: { readonly reason?: string };
  readonly browserHandedBack: { readonly reason?: string };
  readonly issueUpdated: {
    readonly issueId: string;
    readonly contentChanged: boolean;
    readonly commentAuthors: readonly string[];
  };
  readonly contractUpdated: {
    readonly id: string;
    readonly version: string | number;
    readonly previousVersion: string | number;
  };
  readonly decisionResolved: SessionInboxDecisionParams;
  readonly decisionChanged: SessionInboxDecisionParams;
  readonly decisionWithdrawn: SessionInboxDecisionParams;
  readonly proposalAccepted: SessionInboxProposalParams;
  readonly proposalRejected: SessionInboxProposalParams;
  readonly worktreeKeptChanged: { readonly path: string };
  readonly worktreeKeptInUse: { readonly path: string; readonly users: readonly string[] };
  readonly worktreeRemoved: { readonly path: string; readonly patchPath: string };
}

export interface SessionInboxDecisionParams {
  readonly question: string;
  readonly choice?: string;
  readonly previousChoice?: string;
  readonly note?: string;
}

export interface SessionInboxProposalParams {
  readonly proposal: string;
  readonly summary: string;
  readonly reason?: string;
}

type SessionInboxEventCode = Exclude<
  keyof SessionInboxNoticeParamsMap,
  | "contextHandoff"
  | "agentStalled"
  | "agentWaitingExternal"
  | "silenceWatch"
  | "verifierTerminated"
  | "watchAlert"
>;

export type SessionInboxNotice =
  | {
      readonly [Code in SessionInboxEventCode]: {
        readonly code: Code;
        readonly agents: readonly SessionInboxNoticeAgent[];
        readonly params: SessionInboxNoticeParamsMap[Code];
      };
    }[SessionInboxEventCode]
  | {
      readonly code: "agentsResumed" | "agentsInterrupted" | "agentsWaitingOnLead";
      readonly agents: readonly SessionInboxNoticeAgent[];
      readonly params?: never;
    }
  | {
      readonly code: "contextHandoff";
      readonly agents: readonly SessionInboxNoticeAgent[];
      readonly params: SessionInboxNoticeParamsMap["contextHandoff"];
    }
  | {
      readonly code: "agentStalled" | "agentWaitingExternal";
      readonly agents: readonly SessionInboxNoticeAgent[];
      readonly params: SessionInboxNoticeParamsMap["agentStalled"];
    }
  | {
      readonly code: "silenceWatch";
      readonly agents: readonly SessionInboxNoticeAgent[];
      readonly params: SessionInboxNoticeParamsMap["silenceWatch"];
    }
  | {
      readonly code: "verifierTerminated";
      readonly agents: readonly SessionInboxNoticeAgent[];
      readonly params: SessionInboxNoticeParamsMap["verifierTerminated"];
    }
  | {
      readonly code: "watchAlert";
      readonly agents: readonly SessionInboxNoticeAgent[];
      readonly params: SessionInboxNoticeParamsMap["watchAlert"];
    };

export interface SessionInboxDeliveryItemMeta {
  readonly id: string;
  readonly kind: string;
  readonly sourceId: string;
  readonly title: string;
  readonly name?: string;
  readonly status?: string;
  readonly role?: string;
  readonly model?: string;
  readonly durationMs?: number;
  readonly agentId?: string;
  readonly childSessionId?: string;
  readonly refUrl?: string;
  readonly truncated?: boolean;
  readonly originalChars?: number;
  readonly reportedEarly?: boolean;
  readonly completed?: boolean;
  /** Chinese reason for the lead's context; UIs render `reasonCode` + `reasonParams` via i18n. */
  readonly reasonText?: string;
  readonly reasonCode?: AgentReasonCode;
  readonly reasonParams?: AgentReasonParams;
  readonly termination?: AgentTerminationRecord;
  readonly modelSwitch?: AgentModelSwitchRecord;
  readonly continuable?: boolean;
  readonly stalled?: boolean;
  readonly notice?: SessionInboxNotice;
  /** Background command behind a `job.*` item, so UIs need not parse `body`. */
  readonly job?: { readonly command: string; readonly exitCode?: number };
  readonly summary?: string;
  readonly body?: string;
}

export interface SessionInboxDeliveryMeta {
  readonly mergedCount: number;
  readonly items: readonly SessionInboxDeliveryItemMeta[];
}

/**
 * Origin of a prompt turn: `user` (typed by a person or CLI), `inbox`
 * (background report delivery) or `system` (internal nudge such as a subagent
 * delivery reminder). Non-user prompts never title sessions and render as
 * compact notices instead of user bubbles.
 */
export type PromptSource = "user" | "inbox" | "system";

/**
 * Sub-kind for `source: "system"` continuation prompts: UIs fold
 * consecutive system continuations into one expandable counted row and never
 * render the raw prompt text as a user bubble.
 */
export type SystemNoticeKind =
  | "unattended-resume"
  | "yield-reminder"
  | "context-handoff"
  | "restart-resume"
  | "reminder"
  | "budget-reminder"
  | "outcome-reminder"
  | "cwd-moved";

interface MissingOutcomeTurnInfo {
  readonly source: PromptSource;
  readonly noticeKind?: SystemNoticeKind;
  readonly programmatic: boolean;
  readonly away: boolean;
  readonly replied: boolean;
}

export interface PromptTurnOrigin {
  readonly source?: PromptSource;
  readonly noticeKind?: SystemNoticeKind;
  readonly inboxMeta?: SessionInboxDeliveryMeta;
  readonly programmatic?: boolean;
  readonly display?: UserPromptDisplay;
}

export interface ResolvedRetryTurn {
  readonly turnIndex: number;
  readonly promptText: string;
  readonly attachments?: UserInput["attachments"];
  readonly origin?: PromptTurnOrigin;
}

function isPromptSource(value: unknown): value is PromptSource {
  return value === "user" || value === "inbox" || value === "system";
}

function extractTurnOrigin(
  src?: {
    readonly source?: unknown;
    readonly noticeKind?: unknown;
    readonly inboxMeta?: unknown;
    readonly programmatic?: unknown;
    readonly display?: unknown;
  },
): PromptTurnOrigin | undefined {
  if (!src || typeof src !== "object") return undefined;
  const source = isPromptSource(src.source) ? src.source : undefined;
  const noticeKind =
    source === "system" &&
    typeof src.noticeKind === "string" &&
    src.noticeKind.length > 0
      ? (src.noticeKind as SystemNoticeKind)
      : undefined;
  const inboxMeta =
    src.inboxMeta &&
    typeof src.inboxMeta === "object" &&
    !Array.isArray(src.inboxMeta)
      ? (src.inboxMeta as SessionInboxDeliveryMeta)
      : undefined;
  const programmatic = src.programmatic === true ? true : undefined;
  const display = isUserPromptDisplay(src.display) ? src.display : undefined;
  if (!source && !noticeKind && !inboxMeta && !programmatic && !display) {
    return undefined;
  }
  return {
    ...(source ? { source } : {}),
    ...(noticeKind ? { noticeKind } : {}),
    ...(inboxMeta ? { inboxMeta } : {}),
    ...(programmatic ? { programmatic } : {}),
    ...(display ? { display } : {}),
  };
}

export interface PromptTurnOptions {
  readonly source?: PromptSource;
  readonly noticeKind?: SystemNoticeKind;
  readonly inboxMeta?: SessionInboxDeliveryMeta;
  /**
   * True when the turn was initiated programmatically (e.g. automation prompt action,
   * plugin-started Issue session, or secretary dispatch) rather than typed interactively
   * by a human. Such turns still use `source: "user"` for bubble rendering, but must not
   * be treated as an interactive human Q&A that suppresses missing-outcome alerts.
   */
  readonly programmatic?: boolean;
  /** Optional explicit team mode toggle sent with the prompt (e.g. Composer toggle on first turn). */
  readonly teamMode?: boolean;
  /**
   * Optional full prompt sent to the underlying runtime while keeping `input.text`
   * as the clean user-visible prompt stored in events, checkpoints, and UI streams
   * (e.g. implicit subagent output schema and contract wrappers).
   */
  readonly runtimeText?: string;
  /** Optional structured display metadata for rich user prompt rendering and safe summaries. */
  readonly display?: UserPromptDisplay;
}

export interface SessionUserPromptPayload {
  readonly sessionId: string;
  readonly text: string;
  readonly attachments?: UserInput["attachments"];
  readonly checkpoint?: SessionCheckpointInfo;
  readonly source?: PromptSource;
  readonly programmatic?: boolean;
  readonly noticeKind?: SystemNoticeKind;
  readonly inboxMeta?: SessionInboxDeliveryMeta;
  readonly display?: UserPromptDisplay;
  /** True when this user message was added into an already running turn without aborting it. */
  readonly addedToTurn?: boolean;
  /** Correlation ID for `addedToTurn` entries (used for deduplication across live events and replay). */
  readonly messageId?: string;
  /** Model selected when the turn started; a later `model.fallback` in the turn supersedes it. */
  readonly model?: ModelRef;
}

export interface SessionCheckpointEventPayload {
  readonly sessionId: string;
  readonly turnIndex: number;
  readonly canRestoreFiles: boolean;
  readonly attachments?: UserInput["attachments"];
}

export interface SessionRolledBackEventPayload {
  readonly sessionId: string;
  readonly turnIndex: number;
  readonly promptText: string;
  readonly attachments?: UserInput["attachments"];
  readonly filesRestored: boolean;
  readonly rewindMode?: "in-place" | "fork";
  readonly forkedFromTurn?: number;
  /** Turns removed: the target turn and every turn after it. */
  readonly droppedTurns: number;
  /** Token for `session.rollbackUndo`; absent when this rollback cannot be undone. */
  readonly undoToken?: string;
}

export interface SessionRollbackUndonePayload {
  readonly sessionId: string;
}

export interface QueuedPromptItem {
  readonly id: string;
  readonly text: string;
  readonly attachments?: UserInput["attachments"];
  /** Expanded prompt sent to the runtime; `text` keeps the user-visible raw input. */
  readonly runtimeText?: string;
  readonly source?: PromptSource;
  readonly noticeKind?: SystemNoticeKind;
  readonly inboxMeta?: SessionInboxDeliveryMeta;
  readonly programmatic?: boolean;
  readonly display?: UserPromptDisplay;
  readonly createdAt: number;
}

export interface SessionQueueUpdatedPayload {
  readonly sessionId: string;
  readonly queue: readonly QueuedPromptItem[];
}

export interface AddToTurnResult {
  readonly accepted: true;
  readonly status: "added" | "queued" | "handled" | "started";
  readonly messageId?: string;
  readonly queueId?: string;
  readonly position?: number;
  readonly deduped?: boolean;
}

interface PendingTurnAddition {
  readonly id: string;
  readonly messageId: string;
  readonly input: UserInput;
  readonly options?: PromptTurnOptions;
  readonly requestId?: string;
  readonly createdAt: number;
  accepted?: boolean;
  settled?: boolean;
  commitWhenIdle?: boolean;
  inFlight?: boolean;
  emitsConsumedEvent?: boolean;
  turnEndedWhileInFlight?: boolean;
  turnEndedReason?: "done" | "aborted" | "error" | "interrupted";
  turn?: Promise<void>;
}

export interface RollbackSessionOptions {
  readonly turnIndex: number;
  readonly restoreFiles?: boolean;
  /**
   * Leave subagents, background jobs and queued prompts alone. For callers that only take back or
   * resend a turn; a rewind otherwise stops the work that belongs to the abandoned turns.
   */
  readonly keepWork?: boolean;
}

export interface RollbackSessionResult {
  readonly ok: true;
  readonly sessionId: string;
  readonly turnIndex: number;
  readonly promptText: string;
  readonly attachments?: UserInput["attachments"];
  readonly filesRestored: boolean;
  readonly rewindMode?: "in-place" | "fork";
  readonly forkedFromTurn?: number;
  readonly droppedTurns: number;
  readonly undoToken?: string;
  /** Unsent user prompts taken out of the queue, oldest first. */
  readonly takenQueue?: readonly QueuedPromptItem[];
}

export interface EditSessionOptions {
  readonly turnIndex: number;
  readonly text: string;
  readonly attachments?: UserInput["attachments"];
  readonly restoreFiles?: boolean;
}

export interface EditSessionResult {
  readonly ok: true;
  readonly sessionId: string;
  readonly turnIndex: number;
  readonly filesRestored: boolean;
  readonly undoToken?: string;
  /** Unsent user prompts taken out of the queue, oldest first. */
  readonly takenQueue?: readonly QueuedPromptItem[];
}

export interface RollbackUndoResult {
  readonly ok: true;
  readonly sessionId: string;
  readonly filesRestored: boolean;
}

import { AppError, type AppErrorCode } from "./errors.ts";
import { getAutoContinueGuard } from "./auto-continue-guard.ts";

export { AppError, type AppErrorCode };

interface ManagedCheckpointRecord {
  readonly promptText: string;
  readonly attachments?: UserInput["attachments"];
  readonly origin?: PromptTurnOrigin;
  readonly eventSeq?: number;
  readonly info: SessionCheckpointInfo;
}

/**
 * Metadata of the most recently rolled-back turn, kept regardless of whether the rollback is
 * undoable (including fork-mode rollbacks) so a follow-up `session.prompt` with `retryTurnIndex`
 * can verify the retried content and restore its original source/inboxMeta.
 */
interface LastRolledBackTurnRecord {
  readonly turnIndex: number;
  readonly promptText: string;
  readonly attachments?: UserInput["attachments"];
  readonly origin?: PromptTurnOrigin;
}

/**
 * What a rollback removed, kept in memory so `session.rollbackUndo` can put it back. One per session;
 * dropped when the next prompt starts (except the resend `session.edit` itself starts), on dispose,
 * or on Core restart.
 */
interface RollbackUndoStash {
  readonly token: string;
  /** Seq the removed events started at; anything at or after it when undoing came later and is dropped. */
  readonly fromSeq: number;
  readonly events: readonly StoredEvent[];
  readonly checkpoints: readonly ManagedCheckpointRecord[];
  readonly runtimePosition?: RuntimeRewindPosition;
  /** Runtime session ref before the rollback, kept referenced while undo is available. */
  readonly previousRuntimeRef?: StorageSessionRef;
  /** Workspace before a file-restoring rollback, so undo can return the files too. */
  readonly files?: {
    readonly cwd: string;
    readonly snapshotSha: string;
    readonly headSha?: string;
    readonly branch?: string;
  };
  readonly hasActivity: boolean;
  readonly title?: string;
  readonly prefixKnownState?: SessionPrefixKnownState;
  /** Set by `session.edit`: its own resend must not drop the stash. */
  keepOnNextPrompt: boolean;
}

export interface PendingApprovalRecord {
  readonly id: ApprovalRequestId;
  readonly sessionId: string;
  readonly action: string;
  readonly detail?: unknown;
  readonly createdAt: number;
}

/**
 * Approval cards only the user may decide (e.g. high-risk merges): unattended
 * mode never settles them and `session.respond` refuses agent-shell or IM callers.
 */
export function isUserOnlyApprovalDetail(detail: unknown): boolean {
  return isUserOnlyRequest({ detail });
}

interface SecretaryTurnModelService {
  prepareTurnModel?(
    sessionId: string,
    turn: {
      readonly source?: PromptSource;
      readonly inboxMeta?: SessionInboxDeliveryMeta;
    },
  ): Promise<void>;
}

interface ManagedSession {
  readonly id: string;
  runtimeId: string;
  runtimeSessionId?: string;
  runtimeSession?: RuntimeSession;
  mcpBridgeKey?: string;
  mcpBridgeSession?: RegisteredMcpSession;
  mcpBridgeDisposer?: () => void;
  cwd: string;
  projectCwd: string;
  /** True when `projectCwd` was explicitly set by the user (`session.update` or cross-project `session.reorder`). */
  projectCwdExplicit?: boolean;
  systemPrompt?: string;
  worktree?: SessionWorktreeState;
  worktreeRetained?: SessionWorktreeRetainedInfo;
  worktreeInstructionSent?: boolean;
  /** Baseline worktree paths snapshotted before the root/child turn began. */
  worktreeBaseline?: ReadonlySet<string>;
  /**
   * Worktrees that appeared at a path named by this session's own bash commands (or, in
   * worktree mode, its child agents'): ownership evidence for binding. Cleared on bind.
   */
  ownedWorktreeAddPaths?: Set<string>;
  /** Paths named by a running bash command that were not worktrees when it started, by tool call. */
  pendingWorktreePaths?: Map<string, readonly string[]>;
  /** Worktrees reported for this session, e.g. by an issue claim. Cleared on bind. */
  reportedWorktreePaths?: Set<string>;
  allowedWriteRoots?: Set<string>;
  /** Set by context handoff: next runtime start creates a fresh runtime session (summary only, no resumed history). */
  freshRuntimeOnNextStart?: boolean;
  /** True while an automatic context handoff is pending/running. */
  contextHandoffPending?: boolean;
  /** Resolves when the exclusive context handoff compaction phase finishes. */
  contextHandoffInProgress?: Promise<void>;
  /** Internal resolver for `contextHandoffInProgress`. */
  contextHandoffRelease?: () => void;
  /** Set when the user explicitly calls `abort()` while a context handoff is pending or running. */
  contextHandoffAbortedByUser?: boolean;
  /**
   * Turn-end settlement skipped when a handoff claimed the phase directly from
   * an ending turn. Replayed once if the handoff settles back to `idle` without
   * starting a follow-up turn; cleared on new turn start, abort, or dispose.
   */
  pendingHandoffSettlement?: {
    readonly missingOutcomeTurn?: MissingOutcomeTurnInfo;
  };
  /** True strictly while `runtimeSession.prompt()` is actively streaming a turn. */
  activeRuntimeTurn?: boolean;
  /** Set when the session model actually changes; the next turn checks occupancy against the new window before sending. */
  pendingModelSwitchCompaction?: boolean;
  /** Most recently observed context token count (usage or compaction) for the active model. */
  lastObservedContextTokens?: number;
  memoryContextInjected?: boolean;
  readonly createdAt: number;
  status: SessionStatus;
  model?: ModelRef;
  modelSource: ModelSource;
  /** Model role whose fallback chain applies (see `CreateSessionOptions.modelRole`). */
  modelRole?: string;
  /** Whether this root session is governed by `session.leadCandidates`. */
  leadGoverned?: boolean;
  /** Matched `session.leadCandidates[].model` spec for governed lead fallback. */
  governedLeadCandidate?: string;
  /** Models already tried for the current failing turn chain; cleared on success or a new user prompt. */
  fallbackTried?: Set<string>;
  /** Active fallback state remembered until the primary model's cooldown expires. */
  activeFallback?: {
    readonly originalModel: ModelRef;
    readonly originalThinkingLevel?: ThinkingLevel;
    readonly role: string;
    readonly switchedAt: number;
    /**
     * Earliest time the primary may be retried. A single 429 does not trip the health
     * circuit, so without this the next turn would bounce straight back to the failing primary.
     */
    readonly holdUntil: number;
    /**
     * Whether the primary had a health entry when the session switched away. Only then does the
     * entry disappearing prove recovery; otherwise `holdUntil` is the only guard.
     */
    readonly hadHealthEntry: boolean;
  };
  /** Canonical key of the primary model just reverted to by `maybeRevertFallbackModel`. */
  lastRevertedPrimaryKey?: string;
  /** Consecutive revert-then-re-fail count per primary model key, used to exponentially lengthen `holdUntil`. */
  fallbackRevertFailures?: Map<string, number>;
  servedModel?: ServedModelInfo;
  /** Original logical model when redirected via `models.redirects`. */
  routedFromModel?: ModelRef;
  /** Remaining fallback models expanded from a redirected routing group. */
  expandedFallbacks?: readonly ModelRef[];
  leadRouting?: SessionLeadRoutingInfo;
  thinkingLevel?: ThinkingLevel;
  thinkingSource: ThinkingSource;
  permissionMode: PermissionMode;
  permissionSource: PermissionSource;
  lastError?: string;
  interrupted?: boolean;
  interruptReason?: SessionInterruptReason;
  /** Source of the latest abort; meaningful only while `interruptReason` is `"user"`. */
  interruptedBy?: SessionInterruptedBy;
  activity: SessionActivity;
  outcome?: SessionOutcome;
  /**
   * Reported finished outcome set aside while background notices run turns,
   * with the lowest number of agents/jobs seen running when such a turn began.
   */
  carriedOutcome?: { readonly outcome: SessionOutcome; readonly workload: number };
  delivery?: SessionDeliveryStatus;
  deliveryRequires?: SessionDeliveryRequirement;
  deliveryRefresh?: Promise<SessionDeliveryStatus>;
  /** Unfinished checklist items, mirrored from `session.todo.updated`. */
  openTodos?: number;
  missingOutcomeNotified?: boolean;
  errorNotified?: boolean;
  recap?: SessionRecap;
  promptSuggestion?: SessionPromptSuggestion;
  promptSuggestionSeq?: number;
  lastAutoShakeTurnIndex?: number;
  lastAutoCompactTurnIndex?: number;
  autoCompactConsecutiveFailures?: number;
  autoCompactBackoffUntilTurn?: number;
  note?: SessionNote;
  lastActiveAt?: number;
  lastAssistantText?: string;
  movedFromCwd?: string;
  /** Set when `recoverMissingCwd` moves a session while a runtime handle is still attached. */
  runtimeCwdStale?: boolean;
  runningToolName?: string;
  runningToolStartedAt?: number;
  lastApprovalAction?: string;
  lastAskTitle?: string;
  isStalled?: boolean;
  stallDetail?: string;
  stalledAt?: number;
  lastStalledAt?: number;
  stallMinutes?: number;
  stallToolName?: string;
  needsContextRebuild?: boolean;
  /** Set when team mode, model, or tool config changes so the runtime tool surface refreshes. */
  toolsDirty?: boolean;
  /** First-turn intent was unclear (low confidence) → UI one-click hint, not persisted. */
  teamModeSuggested?: boolean;
  /** True when the caller supplied an explicit `opts.tools` list at creation time. */
  hasExplicitTools?: boolean;
  title?: string;
  customTitle?: boolean;
  /** True while `title` is only a provisional fallback (truncated first prompt / attachment / shell cmd) awaiting AI summarization. */
  provisionalTitle?: boolean;
  /** Monotonic sequence guarding concurrent or superseded auto-title generations. */
  titleGenerationSeq?: number;
  hasActivity: boolean;
  /** True when this session owns teammates (including queued teammates before any child session exists). */
  hasAgents?: boolean;
  /**
   * True when this child session was backfilled from `store.agents` (now or in an older version)
   * and lacks complete role/permission restriction metadata. History stays readable; must not run.
   */
  incompleteAgentChild?: boolean;
  pinned: boolean;
  sortOrder?: number;
  archived: boolean;
  archivedAt?: number;
  forkedFromTurn?: number;
  parentSessionId?: string;
  metadata?: Readonly<Record<string, unknown>>;
  wroteFiles?: boolean;
  /** Real absolute paths this session provably wrote (in memory). */
  writtenPaths?: Set<string>;
  /**
   * Checkouts where this session ran an opaque write command whose paths
   * remain unknown. Scoped to the actual root so a moved session does not claim files
   * in the checkout it fell back to.
   */
  opaqueWriteRoots?: Set<string>;
  /** Opaque shell tool calls resolved by a before/after dirty snapshot. */
  opaqueWriteResolutions?: Map<string, readonly string[]>;
  /** Opaque shell tool calls currently running with a pre-command snapshot. */
  pendingOpaqueWriteSnapshots?: Map<string, PendingOpaqueWriteSnapshot>;
  /** Background tool.end snapshot resolutions awaiting their pre-snapshot. */
  opaqueWriteFinishes?: Set<Promise<void>>;
  /** `writtenPaths` already merged from the persisted event history. */
  writtenPathsBackfilled?: boolean;
  activePrompt?: Promise<void>;
  /** Origin of the turn held in `activePrompt` (inbox never steers into a user turn). */
  activePromptSource?: PromptSource;
  steeringInProgress?: boolean;
  steeringCount?: number;
  steerChain?: Promise<void>;
  manualAbort?: boolean;
  readonly pendingApprovals: Set<ApprovalRequestId>;
  readonly pendingApprovalDetails: Map<ApprovalRequestId, PendingApprovalRecord>;
  readonly pendingAsks: Set<string>;
  readonly queuedPrompts: QueuedPromptItem[];
  pendingTurnAdditions?: PendingTurnAddition[];
  addToTurnInFlight?: Map<string, Promise<AddToTurnResult>>;
  addToTurnInFlightBySig?: Map<string, Promise<AddToTurnResult>>;
  addToTurnRecentResults?: Map<string, AddToTurnResult>;
  committedAddToTurnIds?: Set<string>;
  addToTurnCommitHook?: (entry: PendingTurnAddition) => Promise<void>;
  runtimeCompacting?: boolean;
  activeCompactionCount?: number;
  checkpointsLoaded?: boolean;
  readonly checkpoints: ManagedCheckpointRecord[];
  rollbackUndo?: RollbackUndoStash;
  lastRolledBackTurn?: LastRolledBackTurnRecord;
  /** Optional lazy KV key for `prompt_blob:<sha256>` so hydrated sessions avoid preloading all blobs into RAM at startup. */
  systemPromptBlobKey?: string;
  /** Pinned prompt-prefix snapshot (contextFiles, skills, tools, MCP server order). */
  prefixSnapshot?: SessionPrefixSnapshot;
  /** Optional lazy KV key for `prefix_snapshot_blob:<sha256>`. */
  prefixSnapshotBlobKey?: string;
  /** Old snapshot blob keys retired when this session replaced its snapshot; pruned after new summary persists. */
  retiredPrefixSnapshotBlobKeys?: Set<string>;
  /** Value-free digest map of what the model last received for incremental update notices. */
  prefixKnownState?: SessionPrefixKnownState;
  /** Pending intentional snapshot refresh (compaction, handoff, model-switch, cwd-move). */
  pendingPrefixSnapshotRefresh?: ExpectedPrefixResetReason;
  /** Last persisted outbound prefix fingerprint (hashes/lengths/tokens only). */
  cacheFingerprint?: PromptCacheOutboundFingerprint;
  cacheFingerprintLoaded?: boolean;
  /** In-memory cache of persisted cache-invalidation records for this session. */
  cacheInvalidations?: PromptCacheInvalidationRecord[];
  cacheInvalidationsLoaded?: boolean;
  /** In-memory cache of persisted smart-shake decision records for this session. */
  smartShakeDecisions?: SmartShakeDecisionRecord[];
  smartShakeDecisionsLoaded?: boolean;
  /** Turn index when smart context shake last executed for this session. */
  lastSmartShakeTurnIndex?: number;
  /** Model request (`usage` event) count accumulated in the currently running turn. */
  currentTurnModelRequests?: number;
  /** Recent completed turns' model request counts (newest last, capped at 10). */
  recentTurnModelRequestCounts?: number[];
  openingGitHeadSha?: string;
  openingCwd?: string;
}

interface SessionModelServiceLike {
  assertModelAvailable?(
    model: ModelRef,
    options?: { readonly runtimeId?: string },
  ): Promise<void>;
  resolveRuntimeIdForModel?(
    model: ModelRef,
    preferredRuntimeId?: string,
  ): string | undefined;
  resolveExecutionPlan?(
    model: ModelRef,
    options?: {
      readonly preferredRuntimeId?: string;
      readonly ignoreHealth?: boolean;
      readonly excludeTargets?: ReadonlySet<string>;
    },
  ): Promise<ModelExecutionPlan>;
  recordRecentModel?(modelRef: string): void;
  markProviderQuotaExhausted?(
    provider: string,
    reason: string,
    until: number,
    options?: {
      readonly modelId?: string;
      readonly scope?: "provider" | "model";
      readonly resetSource?: "error" | "usage" | "heuristic";
    },
  ): boolean;
  recordModelFailure?(input: RecordFailureInput): RecordFailureResult;
  recordModelSuccess?(provider: string, modelId?: string, now?: number): boolean;
  inspectModelHealth?(provider: string, modelId?: string, now?: number): ModelHealthEntry | undefined;
  isModelBlocked?(provider: string, modelId?: string, now?: number): boolean;
  getProviderUsage?(
    providerId: string,
    ctx?: { readonly modelId?: string; readonly servedModelId?: string },
    options?: { readonly forceRefresh?: boolean; readonly timeoutMs?: number; readonly ttlMs?: number },
  ): Promise<ModelUsageReport | null>;
  acquireHalfOpenProbe?(provider: string, modelId?: string, now?: number): boolean;
  releaseHalfOpenProbe?(provider: string, modelId?: string): void;
  lookupUsageResetAt?(provider: string, modelId?: string, now?: number): Promise<number | undefined>;
  resolveRoleFallbackCandidates?(
    role: string,
    cwd?: string,
  ): Promise<
    readonly {
      readonly spec: string;
      readonly model: ModelRef;
      readonly thinkingLevel?: ThinkingLevel;
    }[]
  >;
  resolveModelFallbackCandidates?(
    failingModel: ModelRef,
    role?: string,
    cwd?: string,
  ): Promise<
    readonly {
      readonly spec: string;
      readonly model: ModelRef;
      readonly thinkingLevel?: ThinkingLevel;
    }[]
  >;
  resolveLeadFallbackCandidates?(
    candidateModel: string,
    cwd?: string,
  ): Promise<
    | readonly {
        readonly spec: string;
        readonly model: ModelRef;
        readonly thinkingLevel?: ThinkingLevel;
      }[]
    | undefined
  >;
  resolveGovernedLeadFallbackCandidates?(
    failingModel: ModelRef,
    preferredCandidateSpec?: string,
    cwd?: string,
  ): Promise<
    readonly {
      readonly spec: string;
      readonly model: ModelRef;
      readonly thinkingLevel?: ThinkingLevel;
    }[]
  >;
  listModels?(options?: {
    readonly provider?: string;
    readonly includeUnavailable?: boolean;
  }): Promise<readonly ModelInfo[]>;
  listProviders?(): Promise<
    readonly {
      readonly id: string;
      readonly baseUrl?: string;
    }[]
  >;
  getTiers?(
    cwd?: string,
    options?: { readonly runtimeId?: string },
  ): Promise<
    readonly {
      readonly tier: string;
      readonly available: boolean;
      readonly configured?: string;
      readonly model?: ModelInfo;
      readonly thinkingLevel?: ThinkingLevel;
    }[]
  >;
  getLeadCandidates?(
    cwd?: string,
    options?: { readonly runtimeId?: string },
  ): Promise<{
    readonly candidates: readonly {
      readonly model: string;
      readonly when?: string;
      readonly enabled?: boolean;
      readonly resolvedModel?: ModelRef;
      readonly resolvedModelDisplayName?: string;
      readonly thinkingLevel?: ThinkingLevel;
      readonly available: boolean;
      readonly quotaExhausted?: boolean;
      readonly health?: Pick<ModelHealthEntry, "kind">;
      readonly fallbacks?: readonly {
        readonly model: string;
        readonly available: boolean;
      }[];
    }[];
    readonly routerRole: string;
    readonly routerConfiguredModel?: string;
    readonly routerModel?: string;
    readonly routerTimeoutMs: number;
  }>;
}

export interface SessionCompactedEventPayload {
  readonly sessionId: string;
  readonly automatic?: boolean;
  readonly summary?: string;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  /** True when runtime transcript resume failed and context was degraded to a recovered summary. */
  readonly degraded?: boolean;
}

export interface SessionActivityChangedPayload {
  readonly sessionId: string;
  readonly activity: SessionActivity;
  readonly parentSessionId?: string;
}

export interface SessionOutcomeChangedPayload {
  readonly sessionId: string;
  readonly outcome: SessionOutcome | null;
  /** An already announced outcome was put back after a background notice turn; do not notify again. */
  readonly restored?: boolean;
}

export interface SessionShakenEventPayload {
  readonly sessionId: string;
  readonly target: SessionShakeTarget;
  readonly shakenCount: number;
  readonly freedChars: number;
  readonly freedTokens: number;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly automatic?: boolean;
  readonly stillAboveThreshold?: boolean;
  readonly nextMethod?: string;
}

export interface SessionApprovalResolvedPayload {
  readonly requestId: ApprovalRequestId;
  readonly sessionId: string;
  readonly status: "allowed" | "denied" | "expired";
  readonly decision?: Decision;
  readonly parentSessionId?: string;
  readonly childSessionId?: string;
}

export interface SessionPromptSuggestionUpdatedPayload {
  readonly sessionId: string;
  readonly suggestion: SessionPromptSuggestion | null;
}

function readChronologicalTail(
  rows: readonly StoredEvent[],
  cap?: number,
  beforeSeq?: number,
): readonly StoredEvent[] {
  let ordered =
    rows.length > 1 && rows[0]!.seq > rows[rows.length - 1]!.seq
      ? [...rows].reverse()
      : rows;
  if (beforeSeq !== undefined) {
    ordered = ordered.filter((e) => e.seq < beforeSeq);
  }
  if (cap !== undefined && cap > 0 && ordered.length > cap) {
    ordered = ordered.slice(-cap);
  }
  return ordered;
}

const SESSION_KV_PREFIX = "session:";
const PROMPT_BLOB_KV_PREFIX = "prompt_blob:";
const DELTA_FLUSH_INTERVAL_MS = 1200;
const DELTA_FLUSH_CHAR_THRESHOLD = 2048;
const STALL_CHECK_INTERVAL_MS = 30_000;
/**
 * Wall-clock gap larger than this between consecutive stall-monitor ticks
 * indicates the host slept (timers pause while wall clock advances).
 */
const STALL_SLEEP_GAP_MS = Math.max(2 * STALL_CHECK_INTERVAL_MS, 90_000);

const DEFAULT_HARD_GATE_ONCE_TTL_MS = 10 * 60_000;
/** Default approval timeout for scheduled (automation) or unattended sessions before auto-deny-and-continue. */
export const DEFAULT_SCHEDULED_APPROVAL_TIMEOUT_MS = 5 * 60_000;
/** Approval timeout for teammates of an interactive session; long enough for a present user to answer. */
export const DEFAULT_TEAMMATE_APPROVAL_TIMEOUT_MS = 10 * 60_000;

export interface SessionServiceOptions {
  readonly scheduledApprovalTimeoutMs?: number;
  readonly teammateApprovalTimeoutMs?: number;
  readonly persistDebounceEnabled?: boolean;
}

/**
 * Checks whether a persisted/hydrated child session carries the complete role
 * and permission restriction metadata written when a subagent starts.
 * Sessions backfilled from the `agents` table (including those persisted by
 * older versions) lack these fields and must never be resumed automatically or
 * in-place, though their history remains readable.
 */
export function hasCompleteAgentChildMetadata(
  agentId: string,
  metadata?: Readonly<Record<string, unknown>>,
): boolean {
  return Boolean(
    metadata &&
      metadata.agentId === agentId &&
      metadata.isSubagent === true &&
      typeof metadata.readOnly === "boolean",
  );
}

function canonicalizeForFingerprint(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeForFingerprint);
  }
  const rec = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(rec).sort()) {
    const v = rec[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeForFingerprint(v);
    }
  }
  return sorted;
}

/**
 * Computes a deterministic SHA-256 fingerprint over the normalized tool name and full
 * canonicalized tool input (no truncation), used to bind a one-time hard-gate grant.
 */
export function computeHardGateInputFingerprint(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): string {
  const normalizedTool = toolName.trim().toLowerCase();
  const payload = JSON.stringify({
    tool: normalizedTool,
    input: canonicalizeForFingerprint(input),
  });
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Dispose hook the `inbox` service implements (`SessionInboxService implements` it), declared
 * here so session-service stays free of a session-inbox import cycle and renames fail typecheck.
 */
export interface SessionInboxDisposeHandler {
  handleDisposedSession(
    sessionId: string,
    parentSessionId?: string,
  ): Promise<{ readonly cleaned: number; readonly rerouted: number }>;
}

interface SessionInboxHandoffHandler {
  hasDeliverablePending?(sessionId: string): Promise<boolean>;
  deliver?(
    sessionId: string,
    options?: { readonly force?: boolean },
  ): Promise<{
    readonly delivered: boolean;
    readonly count: number;
    readonly reason?: string;
  }>;
  markUserAborted?(sessionId: string): void;
}

/** Tools whose path arguments are checked against the session worktree. */
const UNTRUSTED_ORIGIN_CONFINED_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "write",
  "edit",
]);

/**
 * Tools that take no workspace path and only reach this session's own state, plus `bash`, which
 * runs in the sandbox or refuses. Any Core tool in neither set (web access, `eval`, `debug`, the
 * browser, language servers, `ast_edit`, memory, reminders, other sessions) and every tool that
 * Core did not contribute itself is withheld from sessions seeded from untrusted content.
 */
const UNTRUSTED_ORIGIN_PASSTHROUGH_TOOLS: ReadonlySet<string> = new Set([
  "bash",
  "task",
  "ask",
  "todo",
  "wait",
  "stop_work",
  "yield",
  "report_outcome",
  "enter_plan_mode",
  "plan_write",
  "exit_plan_mode",
]);

const UNTRUSTED_BASH_TOOL = {
  description:
    "Run one foreground shell command in a sandbox: only this worktree and a temporary directory are writable, `.git` is read-only, there is no network, and every process ends with the command. If commands are refused, make the changes with the file tools and report that no checks were run.",
  inputSchema: {
    type: "object",
    required: ["command"],
    properties: {
      command: { type: "string" },
      timeout: {
        type: "number",
        description: `Timeout in seconds (default ${DEFAULT_BASH_TIMEOUT_SEC}, max ${MAX_BASH_TIMEOUT_SEC}).`,
      },
    },
  },
} as const;

/** Returns why an `edit` call would leave the worktree, or `undefined` when every target is inside. */
async function findUnconfinedEditTarget(
  worktreeRoot: string,
  args: Readonly<Record<string, unknown>>,
): Promise<string | undefined> {
  for (const key of ["path", "file_path", "filePath", "target_file"]) {
    const raw = args[key];
    if (typeof raw !== "string" || !raw.trim()) continue;
    const check = isWritePathConfinedToWorktree(worktreeRoot, raw.trim());
    if (!check.ok) return check.reason;
  }
  let targets: readonly string[];
  try {
    targets = extractEditTargetPaths(args, worktreeRoot);
  } catch {
    return "Edit input could not be parsed.";
  }
  if (targets.length === 0) return "Path is empty or invalid.";
  for (const target of targets) {
    const check = isWritePathConfinedToWorktree(worktreeRoot, target);
    if (!check.ok) return check.reason;
    if (fs.existsSync(target)) continue;
    // `edit` resolves a missing path to a unique suffix match, which may be a symlink.
    const resolved = await defaultWorkspaceFileIndex.resolveTargetPath(
      worktreeRoot,
      path.relative(path.resolve(worktreeRoot), target),
    );
    if (resolved.kind !== "unique-suffix" || !resolved.absPath) continue;
    const resolvedCheck = isWritePathConfinedToWorktree(worktreeRoot, resolved.absPath);
    if (!resolvedCheck.ok) return resolvedCheck.reason;
  }
  return undefined;
}

function hasUnsafeArchiveInnerPath(rawPath: string): boolean {
  const archiveSep = rawPath.indexOf("!/");
  if (archiveSep <= 0) return false;
  let inner = rawPath.slice(archiveSep + 2).trim();
  const selectorMatch = /:([0-9,\-]+|raw|outline|symbols)$/i.exec(inner);
  if (selectorMatch && selectorMatch.index > 0) {
    inner = inner.slice(0, selectorMatch.index);
  }
  const slash = inner.replace(/\\/g, "/");
  return slash.startsWith("/") || slash.split("/").includes("..");
}

function stripUntrustedReadDecorators(rawPath: string): string {
  const archiveSep = rawPath.indexOf("!/");
  let working = (archiveSep > 0 ? rawPath.slice(0, archiveSep) : rawPath).trim();
  if (/:raw$/i.test(working)) {
    working = working.slice(0, -4);
  } else if (/:(?:outline|symbols)$/i.test(working)) {
    working = working.replace(/:(?:outline|symbols)$/i, "");
  }
  const selectorMatch = /:([0-9,\-]+)$/.exec(working);
  if (selectorMatch && selectorMatch.index > 1) {
    working = working.slice(0, selectorMatch.index);
  }
  return working;
}

function splitUntrustedTargets(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (!trimmed.includes(";") || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return [trimmed];
  }
  return trimmed
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function confineToolsForUntrustedOrigin(
  tools: SessionOptions["tools"],
  getWorktreeRoot: () => string,
): SessionOptions["tools"] {
  if (!tools) return tools;
  return tools
    .filter((tool) => {
      const lower = tool.name.trim().toLowerCase();
      return (
        tool.origin === "core" &&
        (UNTRUSTED_ORIGIN_CONFINED_TOOLS.has(lower) ||
          UNTRUSTED_ORIGIN_PASSTHROUGH_TOOLS.has(lower))
      );
    })
    .map((tool) => {
      const lower = tool.name.trim().toLowerCase();
      if (lower === "bash") return { ...tool, ...UNTRUSTED_BASH_TOOL };
      if (!UNTRUSTED_ORIGIN_CONFINED_TOOLS.has(lower)) {
        return tool;
      }
      return {
        ...tool,
        execute: (call, ctx) => runExclusiveInTask(getWorktreeRoot(), async () => {
          const worktreeRoot = getWorktreeRoot();
          const args = call.arguments ?? {};
          const deny = (reason: string) => ({
            content: [{ type: "text" as const, text: reason }],
            isError: true as const,
          });
          if (lower === "read") {
            const rawPath = typeof args.path === "string" ? args.path : "";
            const targets = splitUntrustedTargets(rawPath);
            if (targets.length === 0) {
              return deny("Path is empty or invalid.");
            }
            for (const target of targets) {
              if (hasUnsafeArchiveInnerPath(target)) {
                return deny("Archive entry path escapes this session's worktree.");
              }
              const cleaned = stripUntrustedReadDecorators(target);
              const check = isReadPathConfinedToWorktree(worktreeRoot, cleaned);
              if (!check.ok) return deny(check.reason);
            }
          } else if (lower === "grep" || lower === "glob") {
            const rawPath = typeof args.path === "string" ? args.path : "";
            const targets = rawPath.trim() ? splitUntrustedTargets(rawPath) : ["."];
            for (const target of targets) {
              const check = isReadPathConfinedToWorktree(worktreeRoot, target);
              if (!check.ok) return deny(check.reason);
            }
            if (lower === "glob") {
              const rawPat = typeof args.pattern === "string" ? args.pattern.trim() : "";
              const pats = rawPat
                .split(";")
                .map((s) => s.trim())
                .filter(Boolean);
              if (pats.length === 0 || pats.some((p) => !isGlobPatternConfinedForUntrusted(p))) {
                return deny("Glob pattern escapes this session's worktree.");
              }
            } else if (typeof args.glob === "string" && args.glob.trim()) {
              const globs = args.glob
                .split(/[;,]/)
                .map((s) => s.trim())
                .filter(Boolean);
              if (globs.some((g) => !isGlobPatternConfinedForUntrusted(g))) {
                return deny("Grep glob pattern escapes this session's worktree.");
              }
            }
          } else if (lower === "edit") {
            const reason = await findUnconfinedEditTarget(worktreeRoot, args);
            if (reason) return deny(reason);
          } else if (lower === "write") {
            const rawPath = typeof args.path === "string" ? args.path : "";
            const check = isWritePathConfinedToWorktree(worktreeRoot, rawPath);
            if (!check.ok) return deny(check.reason);
          }
          return tool.execute(call, {
            ...ctx,
            cwd: worktreeRoot,
            metadata: {
              ...(ctx?.metadata ?? {}),
              untrustedOrigin: true,
            },
          });
        }),
      };
    });
}

export class SessionService {
  private readonly kernel: Kernel;
  private readonly runtimeServiceName: string;
  private readonly sessions = new Map<string, ManagedSession>();
  /** True once `disposeAll()` begins graceful Core shutdown so aborted live turns still persist as `"restart"`. */
  private shuttingDown = false;

  private isSessionDisposed(managed: ManagedSession): boolean {
    return managed.status === "disposed";
  }
  /** O(1) parent -> child session IDs index to avoid O(N) descendant scans across 1,000+ historical sessions. */
  private readonly childSessionIdsByParent = new Map<string, Set<string>>();
  /** Last observed `.git/worktrees` entry signature per deferred worktree state to avoid redundant `git worktree list` spawns after ordinary `bash` calls. */
  private readonly checkedGitWorktreesSig = new WeakMap<object, string>();
  /** Root sessions with an in-flight `autoArchiveOnMerged` archive. */
  private readonly autoArchivingSessionIds = new Set<string>();
  /** Finished sessions waiting for running or pending work to clear before auto-archive. */
  private readonly autoArchiveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Sessions whose next queued prompt or restart resume has not started its turn yet. */
  private readonly startingQueuedPrompts = new Set<string>();
  /** Archives waiting for running work to finish (`whenSettled`). */
  private readonly deferredArchives = new Map<
    string,
    { readonly options: ArchiveSessionOptions; timer?: ReturnType<typeof setTimeout> }
  >();
  private readonly hardGateOnceGrants = new Map<
    string,
    Array<{
      readonly toolName: string;
      readonly fingerprint: string;
      readonly grantedAt: number;
      readonly ttlMs: number;
    }>
  >();
  private readonly rateLimitRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly rateLimitRetryCounts = new Map<string, number>();
  /** Sessions whose model-fallback continuation is scheduled but not yet dispatched. */
  private readonly pendingFallbackResumes = new Set<string>();
  private readonly autoContinuationListeners = new Set<
    (sessionId: string, turn: Promise<void>) => void
  >();
  private readonly pendingAutoResumeIds = new Set<string>();
  private readonly eventUnsubs: Unsubscribe[] = [];
  private stallCheckTimer?: ReturnType<typeof setInterval>;
  private lastStallMonitorTickAt?: number;
  private readonly forwardedApprovals = new Map<
    ApprovalRequestId,
    {
      readonly childSessionId: string;
      readonly agentId: string;
      readonly parentSessionId?: string;
    }
  >();
  private readonly coreApprovals = new Map<
    ApprovalRequestId,
    { readonly sessionId: string; readonly resolve: (decision: Decision) => void }
  >();
  private readonly inFlightApprovalResponses = new Set<ApprovalRequestId>();
  private readonly approvalTimeoutTimers = new Map<
    ApprovalRequestId,
    { readonly sessionId: string; readonly timer: ReturnType<typeof setTimeout> }
  >();
  private scheduledApprovalTimeoutMs: number;
  private readonly teammateApprovalTimeoutMs: number;
  private readonly contextWindowCache = new Map<
    string,
    { readonly at: number; readonly value: number }
  >();
  private ownedMcpBridge?: LocalMcpBridgeServer;
  private idleRuntimeSweepTimer?: ReturnType<typeof setInterval>;
  private lastIdleGcAt = 0;
  private worktreeCleanupStartupTimer?: ReturnType<typeof setTimeout>;
  private worktreeCleanupIntervalTimer?: ReturnType<typeof setInterval>;
  /** True if startup `hydrateFromStore()` failed to load or parse any persisted session record (sticky, S3). */
  private sessionHydrationFailed = false;
  /**
   * Result of the latest `checkPersistedSessionsHealthy()` run (`undefined` before the first check).
   * Non-sticky: a later healthy check clears a transient post-startup failure.
   */
  private lastPersistedCheckHealthy: boolean | undefined = undefined;
  /**
   * Runtime refs (`${runtimeId}\0${runtimeSessionId}`) owned by non-disposed persisted `session:*`
   * records not currently in `this.sessions`, rebuilt on every healthy check.
   */
  private persistedOnlyRuntimeRefs = new Set<string>();
  /**
   * Session IDs of non-disposed persisted `session:*` records observed during the latest
   * healthy check (excluding sessions permanently disposed in this process), rebuilt on every check.
   */
  private persistedSessionIds = new Set<string>();
  /**
   * Session IDs permanently disposed (`!keepPersisted`) in this process so a stale or failed-delete
   * persisted KV record never blocks releasing the session's own runtime files.
   */
  private readonly disposedSessionIds = new Set<string>();
  /** Runtime refs currently undergoing async disposal or runtime rebind so storage never treats them as orphan. */
  private readonly disposingRuntimeRefs = new Set<string>();

  constructor(
    kernel: Kernel,
    runtimeServiceName = "runtime",
    options?: SessionServiceOptions,
  ) {
    this.kernel = kernel;
    this.runtimeServiceName = runtimeServiceName;
    this.scheduledApprovalTimeoutMs =
      options?.scheduledApprovalTimeoutMs ?? DEFAULT_SCHEDULED_APPROVAL_TIMEOUT_MS;
    this.teammateApprovalTimeoutMs =
      options?.teammateApprovalTimeoutMs ?? DEFAULT_TEAMMATE_APPROVAL_TIMEOUT_MS;
    this.persistDebounceEnabled =
      options?.persistDebounceEnabled ??
      (process.env.NODE_ENV !== "test" && !process.env.VITEST);
    if (!kernel.services.has("sessions")) {
      kernel.services.register("sessions", this, "core");
    }
    this.bindActivityListeners();
    this.startStallMonitor();
    this.startIdleRuntimeSweeper();
    this.startWorktreeCleanupScheduler();
  }

  setScheduledApprovalTimeoutMs(ms: number): void {
    this.scheduledApprovalTimeoutMs = Number.isFinite(ms) && ms >= 0 ? ms : 0;
  }

  private startWorktreeCleanupScheduler(): void {
    const STARTUP_DELAY_MS = 60_000;
    const INTERVAL_MS = 24 * 60 * 60 * 1000;
    const runScheduled = () => {
      const policy = resolveWorktreeCleanupConfig(this.getConfigStore()?.read());
      if (policy.archivedDays <= 0) {
        return;
      }
      void this.pruneWorktrees({
        dryRun: false,
        respectArchivedAge: true,
      })
        .then((result) => {
          const storageSvc = this.kernel.services.tryGet<{
            recordScheduledWorktreePrune?(res: WorktreePruneResult): void;
          }>("storage");
          storageSvc?.recordScheduledWorktreePrune?.(result);
        })
        .catch(ignoreError("worktreeCleanup.scheduledScan"));
    };
    const startupTimer = setTimeout(() => {
      this.worktreeCleanupStartupTimer = undefined;
      runScheduled();
    }, STARTUP_DELAY_MS);
    if (typeof startupTimer.unref === "function") {
      startupTimer.unref();
    }
    this.worktreeCleanupStartupTimer = startupTimer;

    const intervalTimer = setInterval(runScheduled, INTERVAL_MS);
    if (typeof intervalTimer.unref === "function") {
      intervalTimer.unref();
    }
    this.worktreeCleanupIntervalTimer = intervalTimer;
  }

  private startIdleRuntimeSweeper(): void {
    const SWEEP_INTERVAL_MS = 30_000;
    const timer = setInterval(() => {
      void this.sweepIdleRuntimeSessions();
    }, SWEEP_INTERVAL_MS);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.idleRuntimeSweepTimer = timer;
  }

  async sweepIdleRuntimeSessions(
    idleTtlMs = 3 * 60_000,
    now = Date.now(),
    childIdleTtlMs = Math.min(idleTtlMs, 30_000),
    maxHeldIdleRootSessions = 6,
  ): Promise<number> {
    let released = 0;
    const heldRootCandidates: Array<{
      readonly id: string;
      readonly lastTouch: number;
    }> = [];
    for (const managed of this.sessions.values()) {
      if (
        !managed.runtimeSession ||
        managed.status === "running" ||
        managed.status === "disposed" ||
        managed.activePrompt ||
        managed.contextHandoffPending ||
        managed.contextHandoffInProgress ||
        managed.steeringInProgress ||
        managed.queuedPrompts.length > 0 ||
        managed.pendingApprovals.size > 0 ||
        managed.pendingAsks.size > 0
      ) {
        continue;
      }
      const effectiveTtlMs = managed.archived
        ? 0
        : managed.parentSessionId
          ? childIdleTtlMs
          : idleTtlMs;
      const lastTouch =
        managed.lastActiveAt ??
        managed.activity.lastEventAt ??
        managed.createdAt;
      if (now - lastTouch < effectiveTtlMs) {
        continue;
      }
      // Runtime-scheduled background work (e.g. prompt-cache keep-alive) outlives
      // the idle TTL for root sessions; archived sessions and finished child
      // subagent sessions never keep their runtime past their short idle TTL.
      const holdUntil =
        managed.archived || managed.parentSessionId
          ? undefined
          : managed.runtimeSession.backgroundHoldUntil?.();
      if (holdUntil !== undefined && holdUntil > now) {
        heldRootCandidates.push({ id: managed.id, lastTouch });
        continue;
      }
      await this.releaseRuntimeSession(managed.id);
      released += 1;
    }

    // LRU bound on concurrently held idle root runtimes so opening 15-20 tabs
    // never pins unbounded heavy runtime instances in memory simultaneously.
    if (
      maxHeldIdleRootSessions >= 0 &&
      heldRootCandidates.length > maxHeldIdleRootSessions
    ) {
      heldRootCandidates.sort((a, b) => b.lastTouch - a.lastTouch);
      for (
        let i = heldRootCandidates.length - 1;
        i >= maxHeldIdleRootSessions;
        i--
      ) {
        await this.releaseRuntimeSession(heldRootCandidates[i]!.id);
        released += 1;
      }
    }

    defaultWorkspaceFileIndex.pruneExpired(now);

    // When idle runtimes were released and no live runtimes remain, hint Bun/JSC
    // and SQLite to reclaim native memory (throttled to at most once every 5 min).
    if (released > 0 && now - this.lastIdleGcAt >= 5 * 60_000) {
      let hasLiveRuntime = false;
      for (const managed of this.sessions.values()) {
        if (managed.runtimeSession) {
          hasLiveRuntime = true;
          break;
        }
      }
      if (!hasLiveRuntime) {
        this.lastIdleGcAt = now;
        try {
          this.getStore()?.shrinkMemory?.();
        } catch {
          // best-effort
        }
        try {
          const bunGlobal = (globalThis as { Bun?: { gc?: (sync?: boolean) => void } }).Bun;
          bunGlobal?.gc?.(true);
        } catch {
          // best-effort
        }
      }
    }
    return released;
  }

  private bindActivityListeners(): void {
    this.eventUnsubs.push(
      this.kernel.events.on<{
        readonly sessionId?: string;
        readonly askId?: string;
        readonly title?: string;
      }>(ASK_REQUEST_TOPIC, (payload) => {
        const sid = payload?.sessionId;
        const askId = payload?.askId;
        if (!sid || !askId) return;
        const managed = this.sessions.get(sid);
        if (!managed) return;
        managed.pendingAsks.add(askId);
        managed.lastAskTitle = payload?.title;
        this.refreshActivity(managed, Date.now(), true);
        this.emitActivityChanged(sid);
        const alreadySameReportedOutcome =
          managed.outcome?.source === "reported" && managed.outcome.askId === askId;
        const alreadyActiveReportedDecision =
          managed.outcome?.source === "reported" &&
          typeof managed.outcome.askId === "string" &&
          managed.pendingAsks.has(managed.outcome.askId);
        // Immediately reflect needs_user fallback outcome when an ask is opened on a main session,
        // without clobbering an active reported decision ask (e.g. restored on restart, a subagent
        // ask arriving alongside it, or `report_outcome` opening a replacement decision ask).
        if (
          !alreadySameReportedOutcome &&
          !alreadyActiveReportedDecision &&
          !managed.parentSessionId &&
          this.getSessionExperienceConfig(managed.cwd).outcome.enabled
        ) {
          this.setSessionOutcome(sid, {
            state: "needs_user",
            summary: payload?.title
              ? `等待回答：${payload.title}`
              : "等待用户输入",
            source: "fallback",
            updatedAt: Date.now(),
          });
        }
        if (!alreadySameReportedOutcome && !managed.parentSessionId) {
          this.notifySessionAttention(
            managed,
            "approval",
            "需要你的回复",
            payload?.title
              ? `会话「${managed.title || managed.id}」正在等待回答：${payload.title}`
              : `会话「${managed.title || managed.id}」正在等待用户输入`,
            {
              kind: "ask",
              ...(payload?.askId ? { id: `ask:${payload.askId}` } : {}),
            },
          );
        }
      }),
    );
    this.eventUnsubs.push(
      this.kernel.events.on<{
        readonly sessionId?: string;
        readonly askId?: string;
        readonly cancelled?: boolean;
      }>(ASK_RESOLVED_TOPIC, (payload) => {
        const sid = payload?.sessionId;
        const askId = payload?.askId;
        if (!sid || !askId) return;
        const managed = this.sessions.get(sid);
        if (!managed) return;
        managed.pendingAsks.delete(askId);
        if (managed.pendingAsks.size === 0) {
          managed.lastAskTitle = undefined;
          if (
            payload?.cancelled !== true &&
            managed.outcome?.source === "fallback" &&
            managed.outcome.state === "needs_user"
          ) {
            this.setSessionOutcome(sid, null);
          }
        }
        this.refreshActivity(managed, Date.now(), true);
      }),
    );
    this.eventUnsubs.push(
      this.kernel.events.on<{ readonly sessionId?: string }>(
        AGENTS_UPDATED_TOPIC,
        (payload) => {
          const sid = payload?.sessionId;
          if (!sid) return;
          const managed = this.sessions.get(sid);
          if (!managed) return;
          this.refreshActivity(managed, Date.now(), false);
        },
      ),
    );
    this.eventUnsubs.push(
      this.kernel.events.on<{ readonly parentSessionId?: string }>(
        AGENT_UPDATED_TOPIC_NAME,
        (payload) => {
          const sid = payload?.parentSessionId;
          if (!sid) return;
          const managed = this.sessions.get(sid);
          if (!managed) return;
          this.refreshActivity(managed, Date.now(), false);
        },
      ),
    );
    this.eventUnsubs.push(
      this.kernel.events.on<{ readonly sessionId?: string }>(
        TEAM_MODE_UPDATED_TOPIC,
        (payload) => {
          const sid = payload?.sessionId;
          if (!sid) return;
          const managed = this.sessions.get(sid);
          if (!managed || managed.parentSessionId) return;
          managed.toolsDirty = true;
          managed.teamModeSuggested = undefined;
        },
      ),
    );
    this.eventUnsubs.push(
      this.kernel.events.on<{ readonly sessionId?: string }>(
        SESSION_PLAN_UPDATED_TOPIC,
        (payload) => {
          const sid = payload?.sessionId;
          if (!sid) return;
          const managed = this.sessions.get(sid);
          if (!managed || managed.parentSessionId) return;
          managed.toolsDirty = true;
          this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
        },
      ),
    );
    this.eventUnsubs.push(
      this.kernel.events.on<{
        readonly sessionId: string;
        readonly items: readonly TodoItem[];
      }>(SESSION_TODO_UPDATED_TOPIC, ({ sessionId, items }) => {
        const managed = this.sessions.get(sessionId);
        if (!managed) return;
        const openTodos = countOpenTodos(items);
        if (openTodos === (managed.openTodos ?? 0)) return;
        managed.openTodos = openTodos;
        this.emitPendingWorkChanged(managed);
      }),
      this.kernel.events.on<{
        readonly metadata?: { readonly ownerSessionId?: unknown };
      }>("automation.updated", (payload) => {
        const owner = payload?.metadata?.ownerSessionId;
        const managed = typeof owner === "string" ? this.sessions.get(owner) : undefined;
        if (managed) this.emitPendingWorkChanged(managed);
      }),
    );
    this.eventUnsubs.push(
      this.kernel.events.on<{ readonly key?: string }>(
        "config.updated",
        (payload) => {
          const key = payload?.key ?? "";
          if (key === "promptCache" || key.startsWith("promptCache.")) {
            for (const managed of this.sessions.values()) {
              if (managed.runtimeSession?.setPromptCacheConfig) {
                void managed.runtimeSession.setPromptCacheConfig(
                  this.buildRuntimePromptCacheConfig(
                    managed.cwd,
                    Boolean(managed.parentSessionId),
                  ),
                );
              }
            }
          }
          if (!key.startsWith("tools.") && !key.startsWith("plan.")) return;
          for (const managed of this.sessions.values()) {
            if (!managed.parentSessionId && !managed.hasExplicitTools) {
              managed.toolsDirty = true;
            }
          }
        },
      ),
    );
    this.eventUnsubs.push(
      this.kernel.events.on("capability.updated", () => {
        for (const managed of this.sessions.values()) {
          if (!managed.parentSessionId && !managed.hasExplicitTools) {
            managed.toolsDirty = true;
          }
        }
      }),
    );
  }

  private startStallMonitor(): void {
    if (this.stallCheckTimer) return;
    this.lastStallMonitorTickAt = Date.now();
    this.stallCheckTimer = setInterval(() => {
      this.handleStallMonitorTick(Date.now());
    }, STALL_CHECK_INTERVAL_MS);
    if (typeof this.stallCheckTimer.unref === "function") {
      this.stallCheckTimer.unref();
    }
  }

  private clearStallState(managed: ManagedSession): void {
    managed.isStalled = false;
    managed.stallDetail = undefined;
    managed.stalledAt = undefined;
    managed.stallMinutes = undefined;
    managed.stallToolName = undefined;
  }

  /**
   * Advances the stall monitor by one tick. If wall-clock time jumped far
   * beyond the interval (computer sleep/wake), shifts active sessions'
   * `lastEventAt` forward so time spent asleep does not count toward stalling.
   * Public so unit tests can simulate sleep/wake deterministically.
   */
  handleStallMonitorTick(now = Date.now()): readonly string[] {
    const prevTick = this.lastStallMonitorTickAt;
    this.lastStallMonitorTickAt = now;
    if (prevTick !== undefined && now - prevTick > STALL_SLEEP_GAP_MS) {
      // Pause across the entire missed interval so short stallMinutes (e.g. 1m)
      // cannot falsely fire immediately upon waking from sleep.
      const sleepMs = Math.max(0, now - prevTick);
      if (sleepMs > 0) {
        for (const managed of this.sessions.values()) {
          if (managed.status !== "running" || managed.isStalled) continue;
          const shifted = Math.min(now, managed.activity.lastEventAt + sleepMs);
          if (shifted > managed.activity.lastEventAt) {
            managed.activity = {
              ...managed.activity,
              lastEventAt: shifted,
            };
          }
        }
      }
    }
    return this.checkStalledSessions(now);
  }

  private getLayeredConfig(): LayeredConfigService | undefined {
    return this.kernel.services.tryGet<LayeredConfigService>("config.layered");
  }

  getSessionExperienceConfig(cwd?: string): ResolvedSessionExperienceConfig {
    const layered = this.getLayeredConfig();
    if (layered) {
      const eff = layered.getEffectiveConfig(cwd);
      return {
        outcome: { enabled: eff.session.outcome.enabled },
        stallMinutes: eff.session.stallMinutes,
        autoResume: eff.session.autoResume,
        continueShortcut: eff.session.continueShortcut,
      };
    }
    const store = this.getConfigStore();
    return resolveSessionExperienceConfig(store ? store.read() : {});
  }

  private countActiveSubagents(sessionId: string): number {
    const agents = this.kernel.services.tryGet<AgentServiceLike>("agents");
    if (agents) {
      try {
        if (typeof agents.countActiveSubagents === "function") {
          return agents.countActiveSubagents(sessionId);
        }
        return agents
          .listAgents({ sessionId })
          .filter(
            (a) =>
              a.status === "queued" ||
              a.status === "running" ||
              a.status === "waiting_approval",
          ).length;
      } catch {
        return 0;
      }
    }
    return 0;
  }

  private countRunningBashJobs(sessionId: string): number {
    const bashJobs =
      this.kernel.services.tryGet<BashJobManagerLike>("bashJobs") ??
      this.kernel.services.tryGet<BashJobManagerLike>("bash.jobs");
    if (!bashJobs) return 0;
    try {
      return bashJobs
        .listJobs(sessionId)
        .filter((j) => j.status === "queued" || j.status === "running").length;
    } catch {
      return 0;
    }
  }

  private countPendingAsks(managed: ManagedSession): number {
    const asks = this.kernel.services.tryGet<AskManagerLike>("asks");
    if (asks) {
      try {
        const live = asks.listPending(managed.id).length;
        if (live > managed.pendingAsks.size) {
          return live;
        }
      } catch {
        // ignore
      }
    }
    return managed.pendingAsks.size;
  }

  /** Approvals raised by this session's teammates, oldest first. */
  private listTeammateApprovals(parentSessionId: string): PendingApprovalRecord[] {
    const records: PendingApprovalRecord[] = [];
    for (const [reqId, entry] of this.forwardedApprovals) {
      if (entry.parentSessionId !== parentSessionId) continue;
      const rec = this.sessions.get(entry.childSessionId)?.pendingApprovalDetails.get(reqId);
      if (rec) records.push(rec);
    }
    return records.sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * A session that reported completion and whose PR is merged must not stay in progress
   * because a leftover teammate waits for an approval: deny it so the teammate can end.
   */
  private denyLeftoverApprovalsIfDelivered(managed: ManagedSession): void {
    const outcome = managed.outcome;
    if (
      managed.status !== "idle" ||
      outcome?.source !== "reported" ||
      !FINISHED_OUTCOME_STATES.has(outcome.state) ||
      managed.delivery?.state !== "delivered" ||
      managed.delivery.pr?.state !== "merged"
    ) {
      return;
    }
    for (const rec of this.listTeammateApprovals(managed.id)) {
      void this.respond(managed.id, rec.id, {
        kind: "deny",
        automatic: true,
        reason:
          "The lead session already reported completion and its pull request is merged. Skip this action and finish now.",
      }).catch(ignoreError("approval.leftoverAutoDeny"));
    }
  }

  private refreshActivity(
    managed: ManagedSession,
    now = Date.now(),
    touchEventTime = true,
  ): void {
    const teammateApprovals = this.listTeammateApprovals(managed.id);
    const derived = deriveSessionActivityState({
      status: managed.status,
      interrupted: managed.interrupted,
      interruptReason: managed.interruptReason,
      pendingApprovalsCount: managed.pendingApprovals.size,
      pendingAsksCount: this.countPendingAsks(managed),
      activeAgentsCount: this.countActiveSubagents(managed.id),
      teammateApprovalsCount: teammateApprovals.length,
      teammateApprovalDetail: teammateApprovals[0]?.action,
      runningToolName: managed.runningToolName,
      isStalled: managed.isStalled,
      stallDetail: managed.stallDetail,
      approvalDetail: managed.lastApprovalAction,
      askDetail: managed.lastAskTitle,
    });
    const prevState = managed.activity.state;
    const { activity, changed } = transitionSessionActivity(
      managed.activity,
      derived,
      now,
      touchEventTime,
    );
    managed.activity = activity;
    if (touchEventTime) {
      managed.lastActiveAt = Math.max(managed.lastActiveAt ?? 0, now);
      // Any later activity (a resolved error, a merge, a cleanup turn) can settle
      // the recap's "pending action"; drop it so a stale to-do never resurfaces.
      // The next idle reopen regenerates it from the current transcript.
      managed.recap = undefined;
    }
    if (changed) {
      if (
        prevState === "waiting_input" ||
        prevState === "waiting_approval" ||
        activity.state === "waiting_input" ||
        activity.state === "waiting_approval"
      ) {
        this.persistSessionSummary(managed);
      }
      const payload: SessionActivityChangedPayload = {
        sessionId: managed.id,
        activity,
        ...(managed.parentSessionId
          ? { parentSessionId: managed.parentSessionId }
          : {}),
      };
      this.kernel.events.emit(SESSION_ACTIVITY_CHANGED_TOPIC, payload);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
      this.scheduleDeferredArchive(managed);
    }
  }

  private notifySessionAttention(
    managed: ManagedSession,
    tone: "warning" | "danger" | "approval",
    title: string,
    message: string,
    attention?: {
      readonly kind: "approval" | "ask" | "outcome" | "stalled";
      readonly id?: string;
    },
    options?: {
      readonly externalOnly?: boolean;
      readonly level?: "needs-user" | "error" | "stalled" | "budget" | "info";
    },
  ): void {
    const notifications = this.kernel.services.tryGet<{
      notify(input: {
        readonly source: string;
        readonly title: string;
        readonly message: string;
        readonly tone: "warning" | "danger";
        readonly level?: "needs-user" | "error" | "stalled" | "budget" | "info";
        readonly navigate: {
          readonly kind: "session";
          readonly sessionId: string;
          readonly cwd: string;
        };
        readonly externalOnly: boolean;
        readonly attentionKind?: string;
        readonly attentionId?: string;
      }): Promise<unknown>;
    }>("notifications");
    if (!notifications) return;
    void notifications
      .notify({
        source: "session",
        title,
        message,
        tone: tone === "approval" ? "warning" : tone,
        level:
          options?.level ??
          (tone === "danger"
            ? "error"
            : tone === "approval"
              ? "needs-user"
              : "stalled"),
        navigate: { kind: "session", sessionId: managed.id, cwd: managed.cwd },
        externalOnly: options?.externalOnly ?? true,
        ...(attention
          ? {
              attentionKind: attention.kind,
              ...(attention.id ? { attentionId: attention.id } : {}),
            }
          : {}),
      })
      .catch(() => {});
  }

  private getScheduledOrUnattendedContext(managed: ManagedSession): {
    readonly scheduled: boolean;
    readonly unattended: boolean;
    readonly automationName?: string;
  } {
    let scheduled = false;
    let automationName: string | undefined;
    const visited = new Set<string>();
    let cur: ManagedSession | undefined = managed;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      const autoId = cur.metadata?.automationId;
      if (typeof autoId === "string" && autoId.trim().length > 0) {
        scheduled = true;
        if (
          typeof cur.metadata?.automationName === "string" &&
          cur.metadata.automationName.trim().length > 0
        ) {
          automationName = cur.metadata.automationName.trim();
        }
        break;
      }
      cur = cur.parentSessionId ? this.sessions.get(cur.parentSessionId) : undefined;
    }
    const unattendedSvc = this.kernel.services.tryGet<{
      isActiveForSession?: (sessionId: string) => boolean;
    }>("unattended");
    const unattended = Boolean(unattendedSvc?.isActiveForSession?.(managed.id));
    return {
      scheduled,
      unattended,
      ...(automationName ? { automationName } : {}),
    };
  }

  private summarizeApprovalAction(action: string, detail: unknown): string {
    const raw =
      detail && typeof detail === "object"
        ? (detail as { readonly toolName?: unknown; readonly input?: unknown })
        : undefined;
    const tool =
      typeof raw?.toolName === "string" && raw.toolName.trim().length > 0
        ? raw.toolName.trim()
        : action;
    const input =
      raw?.input && typeof raw.input === "object"
        ? (raw.input as Readonly<Record<string, unknown>>)
        : undefined;
    const snippetRaw =
      typeof input?.command === "string"
        ? input.command
        : typeof input?.CommandLine === "string"
          ? input.CommandLine
          : typeof input?.path === "string"
            ? input.path
            : typeof input?.Path === "string"
              ? input.Path
              : typeof input?.file_path === "string"
                ? input.file_path
                : typeof input?.TargetFile === "string"
                  ? input.TargetFile
                  : undefined;
    if (!snippetRaw) return tool;
    const compact = snippetRaw.replace(/\s+/g, " ").trim();
    const truncated = compact.length > 100 ? `${compact.slice(0, 97)}...` : compact;
    return `${tool} (${truncated})`;
  }

  private clearApprovalTimeout(reqId: ApprovalRequestId): void {
    const entry = this.approvalTimeoutTimers.get(reqId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.approvalTimeoutTimers.delete(reqId);
  }

  private clearApprovalTimeoutsForSession(sessionId: string): void {
    for (const [reqId, entry] of this.approvalTimeoutTimers) {
      if (entry.sessionId === sessionId) {
        clearTimeout(entry.timer);
        this.approvalTimeoutTimers.delete(reqId);
      }
    }
  }

  private scheduleApprovalTimeout(
    sessionId: string,
    reqId: ApprovalRequestId,
    action: string,
    timeoutMs: number,
  ): void {
    if (timeoutMs <= 0) return;
    this.clearApprovalTimeout(reqId);
    const timer = setTimeout(() => {
      this.approvalTimeoutTimers.delete(reqId);
      void this.handleApprovalTimeout(sessionId, reqId, action, timeoutMs);
    }, timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.approvalTimeoutTimers.set(reqId, { sessionId, timer });
  }

  private async handleApprovalTimeout(
    sessionId: string,
    reqId: ApprovalRequestId,
    action: string,
    timeoutMs: number,
  ): Promise<void> {
    const managed = this.sessions.get(sessionId);
    const stillPending =
      Boolean(managed?.pendingApprovals.has(reqId)) ||
      this.coreApprovals.has(reqId) ||
      this.forwardedApprovals.has(reqId);
    if (!stillPending) return;

    const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
    const reason = `Approval request for "${action}" got no answer within ${timeoutSec}s (timed out) and was automatically denied. Do not request the same action again. Skip this action or choose a non-privileged alternative (avoid writing to /tmp or paths outside the workspace) and continue with the remaining work.`;

    try {
      await this.respond(sessionId, reqId, { kind: "deny", reason, automatic: true });
    } catch (err) {
      logIgnoredError("approval.timeoutAutoDeny", err);
      // Fallback: ensure pending approval state never stays stuck in waiting_approval.
      if (managed?.pendingApprovals.delete(reqId)) {
        managed.pendingApprovalDetails.delete(reqId);
        if (managed.pendingApprovals.size === 0) {
          managed.lastApprovalAction = undefined;
        }
        this.refreshActivity(managed, Date.now(), true);
        this.emitActivityChanged(sessionId);
      }
      this.kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
        requestId: reqId,
        sessionId,
        status: "denied",
        decision: { kind: "deny", reason, automatic: true },
      } satisfies SessionApprovalResolvedPayload);
    }

    if (managed && managed.status !== "disposed") {
      const label = managed.title || managed.id;
      this.notifySessionAttention(
        managed,
        "warning",
        "审批超时已自动拒绝并继续",
        `会话「${label}」的审批「${action}」已超时（${timeoutSec}s），已自动拒绝并继续执行。`,
        undefined,
        { externalOnly: false, level: "info" },
      );
    }
  }

  private handleApprovalRequested(
    managed: ManagedSession,
    reqId: ApprovalRequestId,
    action: string,
    detail: unknown,
  ): void {
    const ctx = this.getScheduledOrUnattendedContext(managed);
    if (ctx.scheduled || ctx.unattended) {
      const summary = this.summarizeApprovalAction(action, detail);
      const label = managed.title || ctx.automationName || managed.id;
      const timeoutMs = this.scheduledApprovalTimeoutMs;
      const timeoutHint =
        timeoutMs > 0
          ? `（${timeoutMs >= 60_000 ? `${Math.round(timeoutMs / 60_000)} 分钟` : `${Math.max(1, Math.round(timeoutMs / 1000))} 秒`}后将自动拒绝并继续）`
          : "";
      this.notifySessionAttention(
        managed,
        "approval",
        ctx.scheduled ? "定时任务等待审批" : "无人值守会话等待审批",
        `会话「${label}」请求审批：${summary}${timeoutHint}`,
        {
          kind: "approval",
          id: `approval:${reqId}`,
        },
        { externalOnly: false, level: "needs-user" },
      );
      this.scheduleApprovalTimeout(managed.id, reqId, action, timeoutMs);
      return;
    }

    if (managed.parentSessionId) {
      this.scheduleApprovalTimeout(managed.id, reqId, action, this.teammateApprovalTimeoutMs);
    } else {
      this.notifySessionAttention(
        managed,
        "approval",
        "等待操作审批",
        `会话「${managed.title || managed.id}」请求审批：${action}`,
        {
          kind: "approval",
          id: `approval:${reqId}`,
        },
      );
    }
  }

  /**
   * Scans active sessions and marks any running session that has emitted no
   * progress events for `session.stallMinutes` as `stalled` (E2).
   * Public so unit tests can invoke deterministically with a synthetic clock.
   */
  checkStalledSessions(now = Date.now()): readonly string[] {
    const newlyStalled: string[] = [];
    let waitingHeavySessionIds: Set<string> | null | undefined;
    const getWaitingHeavySessionIds = (): Set<string> | null => {
      if (waitingHeavySessionIds !== undefined) {
        return waitingHeavySessionIds;
      }
      const heavyTasks = this.kernel.services.tryGet<{
        snapshot(): {
          readonly waiting: readonly { readonly sessionId: string }[];
        };
      }>("heavyTasks");
      waitingHeavySessionIds = heavyTasks
        ? new Set(heavyTasks.snapshot().waiting.map((w) => w.sessionId))
        : null;
      return waitingHeavySessionIds;
    };
    const agents = this.kernel.services.tryGet<AgentServiceLike>("agents");

    for (const managed of this.sessions.values()) {
      if (managed.status !== "running") continue;
      if (managed.contextHandoffInProgress) continue;
      const stallMinutes = this.getSessionExperienceConfig(managed.cwd).stallMinutes;
      const stallThresholdMs = stallMinutes * 60_000;
      if (
        managed.pendingApprovals.size > 0 ||
        this.countPendingAsks(managed) > 0 ||
        this.listTeammateApprovals(managed.id).length > 0
      ) {
        continue;
      }
      if (
        managed.runtimeCompacting ||
        (managed.activeCompactionCount ?? 0) > 0 ||
        this.hasPendingAutoContinuation(managed.id) ||
        getWaitingHeavySessionIds()?.has(managed.id)
      ) {
        // Compaction, retry waits, and heavy-task slot waits do not count as stalled;
        // keep the stall clock pinned to `now` so it restarts fresh when the wait ends.
        if (now > managed.activity.lastEventAt) {
          this.refreshActivity(managed, now, true);
        }
        continue;
      }
      const waitingHeavy = getWaitingHeavySessionIds();
      let descendantWaitingApproval = false;
      let descendantWaitingHeavy = false;
      let latestProgressAt: number | undefined;
      if (agents) {
        const visited = new Set<string>([managed.id]);
        const queue: string[] = [managed.id];
        while (queue.length > 0) {
          const parentId = queue.shift()!;
          const childAgents = agents.listAgents({ sessionId: parentId });
          for (const agent of childAgents) {
            if (agent.status === "waiting_approval") {
              descendantWaitingApproval = true;
              break;
            }
            if (
              agent.status === "running" &&
              agent.childSessionId &&
              waitingHeavy?.has(agent.childSessionId)
            ) {
              descendantWaitingHeavy = true;
            }
            if (
              agent.status === "running" &&
              agent.stalled !== true &&
              typeof agent.lastActivityAt === "number" &&
              Number.isFinite(agent.lastActivityAt) &&
              (latestProgressAt === undefined ||
                agent.lastActivityAt > latestProgressAt)
            ) {
              latestProgressAt = agent.lastActivityAt;
            }
            if (agent.childSessionId && !visited.has(agent.childSessionId)) {
              visited.add(agent.childSessionId);
              queue.push(agent.childSessionId);
            }
          }
          if (descendantWaitingApproval) break;
        }
      }
      if (descendantWaitingApproval) {
        if (managed.isStalled) {
          this.clearStallState(managed);
          this.refreshActivity(managed, now, true);
        }
        continue;
      }
      if (descendantWaitingHeavy) {
        // A descendant waiting for a heavy-task slot does not count as stalled;
        // clear any stale stall and pin the clock so it restarts fresh when the wait ends.
        if (managed.isStalled) {
          this.clearStallState(managed);
          this.refreshActivity(managed, now, true);
        } else if (now > managed.activity.lastEventAt) {
          this.refreshActivity(managed, now, true);
        }
        continue;
      }
      if (managed.isStalled) {
        const stalledAt = managed.stalledAt ?? managed.activity.lastEventAt;
        if (latestProgressAt !== undefined && latestProgressAt > stalledAt) {
          this.clearStallState(managed);
          this.refreshActivity(managed, Math.min(now, latestProgressAt), true);
        }
        continue;
      }
      let effectiveLastEventAt = managed.activity.lastEventAt;
      if (latestProgressAt !== undefined) {
        effectiveLastEventAt = Math.max(
          effectiveLastEventAt,
          Math.min(now, latestProgressAt),
        );
      }
      const idleMs = now - effectiveLastEventAt;
      if (idleMs >= stallThresholdMs) {
        const quietMinutes =
          idleMs >= 60_000
            ? Math.floor(idleMs / 60_000)
            : Math.round(stallMinutes * 10) / 10;
        const stalledAt = Math.max(now, (managed.lastStalledAt ?? 0) + 1);
        const t = createScopedTranslator(
          SESSION_LOCALE_CATALOGS,
          this.getConfigStore()?.read().language,
        );
        const runningToolName = managed.runningToolName?.trim() || undefined;
        managed.isStalled = true;
        managed.stalledAt = stalledAt;
        managed.lastStalledAt = stalledAt;
        managed.stallMinutes = quietMinutes;
        managed.stallToolName = runningToolName;
        managed.stallDetail = runningToolName
          ? t("notification.stalledDetailWithTool", {
              minutes: quietMinutes,
              tool: runningToolName,
            })
          : t("notification.stalledDetail", { minutes: quietMinutes });
        this.refreshActivity(managed, now, false);
        newlyStalled.push(managed.id);
        if (!managed.parentSessionId) {
          this.notifySessionAttention(
            managed,
            "warning",
            t("notification.stalledTitle"),
            t("notification.stalledMessage", {
              session: managed.title || managed.id,
              detail: managed.stallDetail,
            }),
            {
              kind: "stalled",
              id: `stalled:${managed.id}:${stalledAt}`,
            },
          );
        }
      }
    }
    return newlyStalled;
  }

  getSessionStatus(sessionId: string): {
    readonly sessionId: string;
    readonly status: SessionStatus;
    readonly activity: SessionActivity;
    readonly outcome?: SessionOutcome;
    readonly interrupted: boolean;
    readonly interruptReason?: SessionInterruptReason;
    readonly interruptedBy?: SessionInterruptedBy;
    readonly parentSessionId?: string;
    readonly agentQueue?: SessionAgentQueueSummary;
  } {
    const managed = this.requireSession(sessionId);
    this.refreshActivity(managed, Date.now(), false);
    const agentQueue = this.getSessionAgentQueueSummary(managed.id);
    return {
      sessionId: managed.id,
      status: managed.status,
      activity: managed.activity,
      ...(managed.outcome ? { outcome: managed.outcome } : {}),
      interrupted: Boolean(managed.interrupted),
      ...(managed.interruptReason
        ? { interruptReason: managed.interruptReason }
        : {}),
      ...(managed.interruptReason === "user" && managed.interruptedBy
        ? { interruptedBy: managed.interruptedBy }
        : {}),
      ...(managed.parentSessionId
        ? { parentSessionId: managed.parentSessionId }
        : {}),
      ...(agentQueue ? { agentQueue } : {}),
    };
  }

  private getSessionAgentQueueSummary(
    sessionId: string,
  ): SessionAgentQueueSummary | undefined {
    return this.kernel.services
      .tryGet<AgentServiceLike>("agents")
      ?.getSessionAgentQueueSummary?.(sessionId);
  }

  /** Lightweight raw session lookup for scheduler queue computation (never calls `toSummary`). */
  getSessionQueueMeta(sessionId: string):
    | {
        readonly id: string;
        readonly cwd: string;
        readonly projectCwd: string;
        readonly title?: string;
        readonly parentSessionId?: string;
      }
    | undefined {
    const managed = this.sessions.get(sessionId);
    if (!managed) return undefined;
    return {
      id: managed.id,
      cwd: managed.cwd,
      projectCwd: managed.projectCwd,
      ...(managed.title !== undefined ? { title: managed.title } : {}),
      ...(managed.parentSessionId !== undefined
        ? { parentSessionId: managed.parentSessionId }
        : {}),
    };
  }

  /** Evaluates Mira's hard-gate rules against a session's current policy (fails closed if missing). */
  isHardGatedApproval(
    sessionId: string,
    toolName: string,
    input: unknown,
  ): boolean {
    const managed = this.sessions.get(sessionId);
    if (!managed) return true;
    const inputObj =
      input && typeof input === "object" && !Array.isArray(input)
        ? (input as Readonly<Record<string, unknown>>)
        : {};
    const customHardGates = this.getCustomHardGates(managed.cwd);
    const sessionBranches = this.getSessionBranches(managed.id);
    return matchHardGate({
      toolName,
      input: inputObj,
      cwd: managed.cwd,
      allowedWriteRoots: this.getAllowedWriteRoots(managed.id),
      ...(sessionBranches.length > 0 ? { sessionBranches } : {}),
      ...(customHardGates.length > 0 ? { customHardGates } : {}),
    }).gated;
  }

  private emitPendingWorkChanged(managed: ManagedSession): void {
    if (managed.parentSessionId || managed.status === "disposed") return;
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
  }

  private getPendingWork(managed: ManagedSession): SessionPendingWork | undefined {
    if (managed.parentSessionId) return undefined;
    const openTodos = managed.openTodos ?? 0;
    const reminder =
      this.kernel.services
        .tryGet<{ hasPendingReminder?(sessionId: string): boolean }>("automations")
        ?.hasPendingReminder?.(managed.id) === true;
    return openTodos > 0 || reminder ? { openTodos, reminder } : undefined;
  }

  private async readOpenTodoCounts(store: Store): Promise<ReadonlyMap<string, number>> {
    const entries = store.kv.listEntries
      ? await store.kv.listEntries<TodoItem[]>(TODO_KV_PREFIX)
      : await Promise.all(
          (await store.kv.list(TODO_KV_PREFIX)).map(async (key) => ({
            key,
            value: await store.kv.get<TodoItem[]>(key),
          })),
        );
    const counts = new Map<string, number>();
    for (const { key, value } of entries) {
      if (Array.isArray(value)) {
        counts.set(key.slice(TODO_KV_PREFIX.length), countOpenTodos(value));
      }
    }
    return counts;
  }

  getSessionOutcome(sessionId: string): SessionOutcome | null {
    const managed = this.requireSession(sessionId);
    return managed.outcome ?? null;
  }

  private supersedePendingAsks(sessionId: string): void {
    this.kernel.services
      .tryGet<AskManagerLike>("asks")
      ?.supersedeForUserMessage?.(sessionId);
  }

  private cancelPendingAsksForSession(
    sessionId: string,
    options?: { readonly includeSubagentAsks?: boolean },
  ): void {
    this.kernel.services
      .tryGet<AskManagerLike>("asks")
      ?.cancelForSession?.(sessionId, options);
  }

  private cancelPendingAskById(sessionId: string, askId: string): void {
    this.kernel.services
      .tryGet<AskManagerLike>("asks")
      ?.answer?.(sessionId, askId, { cancelled: true });
  }

  setSessionOutcome(
    sessionId: string,
    outcome: SessionOutcome | null,
    options?: { readonly restored?: boolean },
  ): void {
    const managed = this.requireSession(sessionId);
    const prevAskId = managed.outcome?.askId;
    const nextAskId = outcome?.askId;
    managed.outcome = outcome ?? undefined;
    if (prevAskId && prevAskId !== nextAskId) {
      this.cancelPendingAskById(sessionId, prevAskId);
    }
    // A real report re-arms the missing-outcome reminder so a later genuine omission alerts once more.
    if (outcome?.source === "reported") managed.missingOutcomeNotified = false;
    if (outcome?.source !== "fallback") managed.carriedOutcome = undefined;
    this.persistSessionSummary(managed);
    const payload: SessionOutcomeChangedPayload = {
      sessionId: managed.id,
      outcome: outcome ?? null,
      ...(options?.restored ? { restored: true } : {}),
    };
    this.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, payload);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    this.maybeAutoArchive(managed);
  }

  getSessionNote(sessionId: string): SessionNote | null {
    const managed = this.requireSession(sessionId);
    return managed.note ?? null;
  }

  setSessionNote(
    sessionId: string,
    text: string,
    author: SessionNoteAuthor = "user",
  ): SetSessionNoteResult {
    const managed = this.requireSession(sessionId);
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      throw new AppError(
        "INVALID_SETTING",
        -32602,
        "Session note cannot be empty (use session.note.clear to remove it)",
      );
    }
    const charCount = Array.from(trimmed).length;
    if (charCount > SESSION_NOTE_MAX_LENGTH) {
      throw new AppError(
        "INVALID_SETTING",
        -32602,
        `Session note exceeds maximum length of ${SESSION_NOTE_MAX_LENGTH} characters (got ${charCount})`,
      );
    }
    if (author === "agent" && managed.note?.author === "user") {
      return {
        sessionId: managed.id,
        note: managed.note,
        updated: false,
        reason: "user_note_exists",
      };
    }
    const note: SessionNote = {
      text: trimmed,
      author,
      updatedAt: Date.now(),
    };
    managed.note = note;
    this.persistSessionSummary(managed);
    void this.syncSearchIndex(managed);
    const payload: SessionNoteUpdatedPayload = {
      sessionId: managed.id,
      note,
    };
    this.kernel.events.emit(SESSION_NOTE_UPDATED_TOPIC, payload);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    return {
      sessionId: managed.id,
      note,
      updated: true,
    };
  }

  clearSessionNote(sessionId: string): {
    readonly sessionId: string;
    readonly cleared: boolean;
  } {
    const managed = this.requireSession(sessionId);
    if (!managed.note) {
      return { sessionId: managed.id, cleared: false };
    }
    managed.note = undefined;
    this.persistSessionSummary(managed);
    void this.syncSearchIndex(managed);
    const payload: SessionNoteUpdatedPayload = {
      sessionId: managed.id,
      note: null,
    };
    this.kernel.events.emit(SESSION_NOTE_UPDATED_TOPIC, payload);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    return { sessionId: managed.id, cleared: true };
  }

  private applyFallbackOutcomeIfNeeded(managed: ManagedSession): void {
    if (managed.parentSessionId) return;
    if (!this.getSessionExperienceConfig(managed.cwd).outcome.enabled) return;
    if (managed.outcome && managed.outcome.source === "reported") return;

    const now = Date.now();
    if (
      managed.pendingApprovals.size > 0 ||
      this.countPendingAsks(managed) > 0
    ) {
      this.setSessionOutcome(managed.id, {
        state: "needs_user",
        summary:
          managed.pendingApprovals.size > 0
            ? "等待审批操作"
            : managed.lastAskTitle
              ? `等待回答：${managed.lastAskTitle}`
              : "等待用户输入",
        source: "fallback",
        updatedAt: now,
      });
      return;
    }

    const activeAgents = this.countActiveSubagents(managed.id);
    const runningJobs = this.countRunningBashJobs(managed.id);
    // A notice turn that started no new work leaves the reported result standing.
    const carried = managed.carriedOutcome;
    if (
      carried &&
      managed.status === "idle" &&
      activeAgents + runningJobs <= carried.workload
    ) {
      this.setSessionOutcome(managed.id, carried.outcome, { restored: true });
      return;
    }
    if (activeAgents > 0 || runningJobs > 0) {
      const parts: string[] = [];
      if (activeAgents > 0) parts.push(`${activeAgents} 个后台代理`);
      if (runningJobs > 0) parts.push(`${runningJobs} 个后台作业`);
      this.setSessionOutcome(managed.id, {
        state: "background",
        summary: `后台运行中：${parts.join("、")}`,
        source: "fallback",
        updatedAt: now,
      });
    }
  }

  /**
   * Whether a finished turn of this root session is expected to end with report_outcome:
   * automation / GitHub Issue sessions, sessions dispatched by the secretary, and
   * unattended auto-resume turns while the user is away. Secretary sessions are the
   * user's own conversation entry and never require a report (this also covers legacy
   * secretary sessions that were mistakenly tagged with an automationId).
   */
  private requiresOutcomeReport(managed: ManagedSession, turn: MissingOutcomeTurnInfo): boolean {
    const meta = managed.metadata;
    if (meta?.role === "secretary") return false;
    if (!this.getSessionExperienceConfig(managed.cwd).outcome.enabled) return false;
    // Native CLI bridges run their own tool loop; report_outcome is synthesized by the
    // bridge at best. Holding the session to a tool it cannot call only produces stalls.
    if (isToolLessServedModel(managed.servedModel)) return false;
    if (turn.noticeKind === "outcome-reminder") return true;
    // The user asked interactively while present and got a direct answer: nothing left unreported.
    // Programmatic turns (automation, issue start, secretary dispatch) still require a report.
    if (turn.source === "user" && !turn.programmatic && !turn.away && turn.replied) return false;
    if (this.isAutomationOrIssueSession(managed)) return true;
    if (typeof meta?.dispatchedBySecretary === "string" && meta.dispatchedBySecretary.trim()) {
      return true;
    }
    return turn.away && turn.source === "system" && turn.noticeKind === "unattended-resume";
  }

  private getNonPrIssueProviderIds(): ReadonlySet<string> | undefined {
    const providers =
      this.kernel.contributions.getAll<IssueProvider>(ISSUE_PROVIDER_POINT);
    let excluded: Set<string> | undefined;
    for (const provider of providers) {
      if (provider?.capabilities?.delivery !== "pr") {
        excluded ??= new Set<string>();
        excluded.add(provider.id);
      }
    }
    return excluded;
  }

  private readMetadataIssueNumbers(
    metadata: Readonly<Record<string, unknown>> | undefined,
  ): number[] {
    return extractRepoIssueNumbersFromMetadata(metadata, {
      excludeProviderIds: this.getNonPrIssueProviderIds(),
    });
  }

  private isAutomationOrIssueSession(managed: ManagedSession): boolean {
    const meta = managed.metadata;
    if (!meta) return false;
    if (typeof meta.automationId === "string" && meta.automationId.trim().length > 0) {
      return true;
    }
    return isIssueSessionMetadata(meta);
  }

  /** The session is asked once to report its own result before the user is bothered about it. */
  private shouldRemindOutcome(managed: ManagedSession, turn: MissingOutcomeTurnInfo): boolean {
    return (
      turn.noticeKind !== "outcome-reminder" &&
      !managed.parentSessionId &&
      !managed.outcome &&
      !managed.carriedOutcome &&
      !managed.archived &&
      !managed.manualAbort &&
      !managed.steeringInProgress &&
      !this.draining &&
      managed.queuedPrompts.length === 0 &&
      managed.pendingApprovals.size === 0 &&
      this.countPendingAsks(managed) === 0 &&
      this.countActiveSubagents(managed.id) === 0 &&
      this.countRunningBashJobs(managed.id) === 0 &&
      this.requiresOutcomeReport(managed, turn)
    );
  }

  private sendOutcomeReminder(managed: ManagedSession, turn: MissingOutcomeTurnInfo): void {
    const text =
      "Your last turn ended without a reported result. Check the actual state, then: if everything is finished, call `report_outcome` with `done`; if work remains, finish it first and then report; if only the user can unblock it, report `needs_user` or `blocked` and say exactly what is needed. Do not repeat a conclusion you already gave.";
    // The turn end kept the session `running` so nobody acted on a gap between the two turns.
    managed.status = "idle";
    try {
      this.beginPrompt(
        managed.id,
        { text },
        { source: "system", noticeKind: "outcome-reminder" },
      ).catch(ignoreError("outcomeReminder"));
    } catch (err) {
      logIgnoredError("outcomeReminder", err);
      this.handleMissingOutcomeIfNeeded(managed, turn);
      this.refreshActivity(managed, Date.now(), true);
      this.persistSessionSummary(managed);
      this.emitActivityChanged(managed.id);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    }
  }

  private handleMissingOutcomeIfNeeded(managed: ManagedSession, turn: MissingOutcomeTurnInfo): void {
    if (managed.parentSessionId) return;
    if (managed.status !== "idle") return;
    if (!this.requiresOutcomeReport(managed, turn)) return;
    if (managed.outcome) return;

    const now = Date.now();
    this.setSessionOutcome(managed.id, {
      state: "needs_user",
      summary: MISSING_OUTCOME_FALLBACK_SUMMARY,
      source: "fallback",
      updatedAt: now,
    });

    // Notify once per session; a reported outcome re-arms it (see setSessionOutcome).
    if (managed.missingOutcomeNotified) return;
    managed.missingOutcomeNotified = true;
    const notifications = this.kernel.services.tryGet<SessionNotificationSink>(
      NOTIFICATION_SERVICE_KEY,
    );
    if (!notifications) return;
    void notifications
      .notify({
        source: "core",
        title: managed.title ? `${managed.title} · 未汇报结果` : "会话未汇报结果",
        message: "会话本轮已结束但未汇报结果：可继续该会话让它补充汇报，或确认无误后归档。",
        tone: "warning",
        level: "needs-user",
        code: "session.missing_outcome",
        navigate: { kind: "session", sessionId: managed.id },
        systemEvent: "needsInput",
        attentionKind: "outcome",
        attentionId: `outcome:${managed.id}`,
      })
      .catch(ignoreError("notifyMissingOutcome"));
  }

  private notifyRootSessionErrorOnce(
    managed: ManagedSession,
    errorMessage?: string,
  ): void {
    if (managed.parentSessionId) return;
    if (managed.errorNotified) return;
    managed.errorNotified = true;
    const notifications = this.kernel.services.tryGet<SessionNotificationSink>(
      NOTIFICATION_SERVICE_KEY,
    );
    if (!notifications) return;
    const rawDetail =
      errorMessage?.trim() || managed.lastError?.trim() || "Session entered error state";
    const detail =
      rawDetail.length > 300 ? `${rawDetail.slice(0, 299).trimEnd()}…` : rawDetail;
    void notifications
      .notify({
        source: "core",
        title: managed.title ? `${managed.title} · 执行出错` : "会话执行出错",
        message: detail,
        tone: "danger",
        level: "error",
        code: "session.error",
        navigate: { kind: "session", sessionId: managed.id },
        systemEvent: "error",
      })
      .catch(ignoreError("notifyRootSessionError"));
  }

  countSessionsForRuntime(runtimeId: string): number {
    let count = 0;
    for (const managed of this.sessions.values()) {
      if (managed.runtimeId === runtimeId && managed.hasActivity && managed.status !== "disposed") {
        count += 1;
      }
    }
    return count;
  }

  hasActiveTurnsForRuntime(runtimeId: string): boolean {
    for (const managed of this.sessions.values()) {
      if (
        managed.runtimeId === runtimeId &&
        (managed.status === "running" || managed.activePrompt !== undefined)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns `true` when at least one non-disposed session is actively running
   * (excluding sessions currently paused waiting for user approval) or has
   * queued prompts waiting to be sent.
   */
  hasBusySessions(): boolean {
    for (const managed of this.sessions.values()) {
      if (this.disposedSessionIds.has(managed.id)) {
        continue;
      }
      if (managed.queuedPrompts.length > 0) {
        return true;
      }
      const isRunning =
        managed.status === "running" || managed.activePrompt !== undefined;
      if (
        isRunning &&
        managed.pendingApprovals.size === 0 &&
        this.countPendingAsks(managed) === 0 &&
        managed.runningToolName !== "ask"
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Upgrade drain: while set, Core starts no new turns — user prompts
   * are queued (persisted), and automations, teammate promotion and inbox delivery
   * hold back until the new Core takes over.
   */
  isDraining(): boolean {
    return this.draining;
  }

  setDraining(draining: boolean): void {
    this.draining = draining;
  }

  /**
   * Whether any turn is mid-flight and worth letting finish before a cutover.
   * Unlike `hasBusySessions()`, queued prompts (persisted) and leads parked in
   * the `wait` tool (they only resume when teammates report) do not count.
   */
  hasRunningTurns(): boolean {
    for (const managed of this.sessions.values()) {
      if (this.disposedSessionIds.has(managed.id)) {
        continue;
      }
      const isRunning =
        managed.status === "running" || managed.activePrompt !== undefined;
      if (
        isRunning &&
        managed.pendingApprovals.size === 0 &&
        this.countPendingAsks(managed) === 0 &&
        managed.runningToolName !== "wait" &&
        managed.runningToolName !== "ask"
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Whether a shell command has been running for at least `minMs`, such as a test suite whose
   * result a restart would throw away. Covers Mira's bash jobs and runtimes with their own shell.
   */
  hasLongRunningCommands(minMs: number): boolean {
    const cutoff = Date.now() - minMs;
    const bashJobs = this.kernel.services.tryGet<BashJobManagerLike>("bashJobs");
    if (bashJobs?.hasCommandRunningSince?.(cutoff)) return true;
    for (const managed of this.sessions.values()) {
      if (
        !this.disposedSessionIds.has(managed.id) &&
        managed.status === "running" &&
        managed.runningToolName === "run_command" &&
        managed.pendingApprovals.size === 0 &&
        (managed.runningToolStartedAt ?? Infinity) <= cutoff
      ) {
        return true;
      }
    }
    return false;
  }

  private emitActivityChanged(sessionId: string): void {
    this.kernel.events.emit(SESSION_ACTIVITY_TOPIC, { sessionId });
  }

  async waitForIdleRuntime(runtimeId: string): Promise<void> {
    while (true) {
      const pending: Promise<void>[] = [];
      for (const managed of this.sessions.values()) {
        if (managed.runtimeId === runtimeId) {
          if (managed.activePrompt) {
            pending.push(managed.activePrompt);
          }
          if (managed.contextHandoffInProgress) {
            pending.push(managed.contextHandoffInProgress);
          }
        }
      }
      if (pending.length === 0) {
        return;
      }
      await Promise.allSettled(pending);
    }
  }

  private bindToolsToCanonicalSession(
    getSessionId: () => string | undefined,
    tools: SessionOptions["tools"],
  ): SessionOptions["tools"] {
    if (!tools) return undefined;
    return tools.map((tool) => ({
      ...tool,
      execute: (call, ctx) => {
        const canonicalId = getSessionId();
        const managed = canonicalId ? this.sessions.get(canonicalId) : undefined;
        // Self-heal a deleted working directory (e.g. a cleaned-up worktree)
        // before handing the tool its cwd, so tools never keep failing on a
        // path that no longer exists.
        if (managed) {
          this.recoverMissingCwd(managed);
        }
        const liveCwd = managed?.cwd;
        const untrusted = managed ? this.isUntrustedOriginSession(managed) : false;
        return tool.execute(call, {
          ...ctx,
          ...(canonicalId ? { sessionId: canonicalId } : {}),
          ...(liveCwd ? { cwd: liveCwd } : {}),
          ...(untrusted
            ? { metadata: { ...(ctx?.metadata ?? {}), untrustedOrigin: true } }
            : {}),
        });
      },
    }));
  }

  private lookupManagedSession(sessionId: string): ManagedSession | undefined {
    const direct = this.sessions.get(sessionId);
    if (direct) return direct;
    for (const candidate of this.sessions.values()) {
      if (candidate.runtimeSessionId === sessionId) {
        return candidate;
      }
    }
    return undefined;
  }

  private getMcpBridge(): LocalMcpBridgeServer {
    const shared = this.kernel.services.tryGet<LocalMcpBridgeServer>("mcp.bridge");
    if (shared) {
      return shared;
    }
    if (!this.ownedMcpBridge) {
      this.ownedMcpBridge = new LocalMcpBridgeServer();
    }
    return this.ownedMcpBridge;
  }

  private async prepareMcpServersWithToolsBridge(
    runtime: AgentRuntime,
    cwd: string,
    mcpServers: SessionOptions["mcpServers"],
    tools: SessionOptions["tools"],
    stableSessionKey?: string,
  ): Promise<{
    readonly mcpServers: SessionOptions["mcpServers"];
    readonly bridge?: RegisteredMcpSession;
    readonly bridgedTools?: readonly RuntimeSessionTool[];
  }> {
    const caps = runtime.capabilities();
    if (caps.inProcessTools !== false || !caps.mcp || !tools || tools.length === 0) {
      return { mcpServers };
    }
    const bridgedTools = selectToolsForExternalMcpBridge(tools, caps);
    if (bridgedTools.length === 0) {
      return { mcpServers, bridgedTools };
    }
    const bridge = await this.getMcpBridge().registerSession(
      cwd,
      bridgedTools,
      stableSessionKey ? { sessionKey: stableSessionKey } : undefined,
    );
    const merged = [...(mcpServers ?? []), bridge.spec];
    return { mcpServers: merged, bridge, bridgedTools };
  }

  private getRuntimeService(): RuntimeService {
    return (
      this.kernel.services.tryGet<RuntimeService>("runtimes") ??
      new RuntimeService(this.kernel, {
        runtimeServiceName: this.runtimeServiceName,
      })
    );
  }

  private getRuntime(): AgentRuntime {
    const rt = this.getRuntimeService().getActiveRuntime();
    if (!rt) {
      return this.kernel.services.get<AgentRuntime>(this.runtimeServiceName);
    }
    return rt;
  }

  private getModelService(): SessionModelServiceLike | undefined {
    return this.kernel.services.tryGet<SessionModelServiceLike>("models");
  }

  private getConfigStore(): MiraConfigStore | undefined {
    return this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
  }

  private getGitService(): GitService {
    return (
      this.kernel.services.tryGet<GitService>("git") ??
      new GitService(() => this.getConfigStore())
    );
  }

  private getAttachmentService(): AttachmentService {
    return (
      this.kernel.services.tryGet<AttachmentService>("attachments") ??
      new AttachmentService()
    );
  }

  private async resolveWorktreeState(cwd: string): Promise<SessionWorktreeState> {
    const targetCwd = resolveSessionProjectRoot(cwd);
    const git = this.getGitService();
    const { isRepo, repoRoot } = await git.resolveRepoRoot(targetCwd);
    if (!isRepo) {
      throw new AppError(
        "GIT_NOT_REPO",
        -32004,
        `"${cwd}" is not inside a git repository`,
        { cwd },
      );
    }
    const cfg = await git.getWorktreeConfig(repoRoot);
    return {
      enabled: true,
      repoRoot: cfg.repoRoot,
      projectWorktreeDir: cfg.projectWorktreeDir,
    };
  }

  /**
   * Bind the session to the worktree it works in.
   *
   * Adoption rules (conservative — a wrong binding is worse than none, since the
   * bound path/branch is propagated to external claim locks via `session.updated`):
   * - Worktrees reported for the session (`reportedWorktreePaths`) are eligible anywhere in
   *   the repository. All others must be inside `projectWorktreeDir`.
   * - Without ownership evidence, only worktrees absent from `baselinePaths` (snapshot
   *   taken at turn start) count.
   * - With worktree mode off, only ownership evidence or a report binds, and never when the
   *   session already runs inside a linked worktree.
   * - Candidates already referenced by another active session (via `worktree.path` or `cwd`)
   *   are excluded so concurrent turns cannot adopt another session's worktree.
   * - A candidate matching `suggestedBranch` wins.
   * - Otherwise a candidate is adopted only with evidence: it appeared at a path named by
   *   this session's own bash commands (`ownedWorktreeAddPaths`), it was reported, or its
   *   directory / branch names one of the session's `metadata.issueNumbers`.
   *   Being the only new worktree is not evidence — a sibling
   *   session starting at the same time may have created it. More than one owned
   *   candidate is ambiguous → no binding.
   * - Binding is one-shot: once `worktree.path` is set it is immutable here; later turns
   *   never rebind. Only explicit user actions (move / rollback / missing-cwd recovery)
   *   may change it elsewhere.
   */
  private async detectAgentCreatedWorktree(
    managed: ManagedSession,
    baselinePaths: ReadonlySet<string>,
  ): Promise<void> {
    const initial = managed.worktree;
    // One-shot binding guard: an already bound worktree must never be rewritten.
    if (initial?.path) {
      return;
    }
    const hasEvidence = Boolean(
      managed.ownedWorktreeAddPaths?.size || managed.reportedWorktreePaths?.size,
    );
    if (
      !initial?.enabled &&
      (!hasEvidence || resolveLinkedWorktreeMainRepoRoot(managed.cwd) !== undefined)
    ) {
      return;
    }
    try {
      const wt = initial ?? (await this.resolveWorktreeState(managed.cwd));
      // Fast zero-subprocess guard when `wt.repoRoot` is a real main git checkout
      // (`.git` is a directory): if `.git/worktrees` has the exact same set of
      // linked worktree entries as our last check, no `git worktree add` occurred.
      let observedSig: string | undefined;
      try {
        const dotGit = path.join(wt.repoRoot, ".git");
        if (fs.existsSync(dotGit) && fs.statSync(dotGit).isDirectory()) {
          const wtRegistryDir = path.join(dotGit, "worktrees");
          observedSig = fs.existsSync(wtRegistryDir)
            ? fs.readdirSync(wtRegistryDir).sort().join("\0")
            : "";
          if (!hasEvidence && this.checkedGitWorktreesSig.get(wt) === observedSig) {
            return;
          }
        }
      } catch {
        observedSig = undefined;
      }

      const list = await this.getGitService().worktreeList(wt.repoRoot);
      if (observedSig !== undefined) {
        this.checkedGitWorktreesSig.set(wt, observedSig);
      }
      // Re-check after the await: a concurrent detection (bash tool.end vs turn end)
      // may have bound already, or the worktree state may have been replaced.
      if (managed.worktree !== initial) {
        return;
      }
      // Compare real paths so symlinked bases (e.g. macOS /var → /private/var) still match.
      const targetDir = this.safeRealpath(wt.projectWorktreeDir);
      const isInsideTargetDir = (entryPath: string): boolean => {
        const rel = path.relative(targetDir, this.safeRealpath(entryPath));
        return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
      };
      const realSet = (paths: Iterable<string> | undefined): ReadonlySet<string> =>
        new Set([...(paths ?? [])].map((p) => this.safeRealpath(p)));
      const ownedReal = realSet(managed.ownedWorktreeAddPaths);
      const reportedReal = realSet(managed.reportedWorktreePaths);
      const available = list.worktrees.filter(
        (entry) =>
          !entry.isMain &&
          !entry.branch?.trim().startsWith("mira/agent-") &&
          !this.isWorktreeUsedByOthers(entry.path, managed),
      );
      const ownedEntries = available.filter((entry) => {
        const entryReal = this.safeRealpath(entry.path);
        return (
          reportedReal.has(entryReal) ||
          (ownedReal.has(entryReal) && isInsideTargetDir(entry.path))
        );
      });
      const candidates = initial?.enabled
        ? available.filter(
            (entry) =>
              !baselinePaths.has(path.resolve(entry.path)) && isInsideTargetDir(entry.path),
          )
        : [];
      const suggested = wt.suggestedBranch?.trim();
      const issueMatch = suggested
        ? /(?:^|\/)issue-(\d+)$/i.exec(suggested)
        : null;
      const issueNum = issueMatch?.[1];
      const matchesSuggestedEntry = (
        entry: (typeof list.worktrees)[number],
      ): boolean => {
        if (!suggested) return false;
        const branch = entry.branch?.trim() ?? "";
        if (branch === suggested) return true;
        const dirBase = path.basename(entry.path);
        const matchesDirBase =
          dirBase === suggested ||
          (Boolean(issueNum) &&
            (dirBase === `issue-${issueNum}` ||
              dirBase.startsWith(`issue-${issueNum}-`) ||
              dirBase.startsWith(`${issueNum}-`)));
        const matchesIssueToken =
          Boolean(issueNum) &&
          new RegExp(`(?:^|[^0-9])${issueNum}(?:[^0-9]|$)`).test(branch);
        return matchesDirBase || matchesIssueToken;
      };
      let created: (typeof candidates)[number] | undefined;
      if (suggested) {
        const exactBranchMatches = candidates.filter(
          (entry) => entry.branch?.trim() === suggested,
        );
        if (exactBranchMatches.length === 1) {
          created = exactBranchMatches[0];
        } else if (exactBranchMatches.length === 0) {
          // Support concurrent multi-session startups where 2+ sessions each create
          // `<projectWorktreeDir>/issue-<N>` on `fix/<N>-<slug>` in the same window.
          const specificMatches = candidates.filter(matchesSuggestedEntry);
          if (specificMatches.length === 1) {
            created = specificMatches[0];
          } else if (specificMatches.length === 0 && Boolean(issueNum)) {
            // Also recover binding across a Core restart if `<projectWorktreeDir>/issue-<N>`
            // was created right before restart (so it already sits in `baselinePaths`) and
            // is unclaimed by any other session.
            const existingMatches = list.worktrees.filter(
              (entry) =>
                !entry.isMain &&
                !entry.branch?.trim().startsWith("mira/agent-") &&
                isInsideTargetDir(entry.path) &&
                path.basename(entry.path) === `issue-${issueNum}` &&
                !this.isWorktreeUsedByOthers(entry.path, managed),
            );
            if (existingMatches.length === 1) {
              created = existingMatches[0];
            }
          }
        }
      }
      if (!created) {
        const issues = this.readMetadataIssueNumbers(managed.metadata);
        const matches = new Set(ownedEntries);
        if (!suggested) {
          for (const entry of candidates) {
            const dirBase = path.basename(entry.path);
            const branch = entry.branch?.trim() ?? "";
            if (issues.some((n) => worktreeMatchesIssue(dirBase, branch, n))) {
              matches.add(entry);
            }
          }
        }
        created = matches.size === 1 ? [...matches][0] : undefined;
      }
      if (!created) {
        return;
      }
      await this.applyWorktreeBinding(managed, wt, created);
    } catch (err: unknown) {
      logIgnoredError("git-worktree-inspect", err);
    }
  }

  /** Whether a session outside `managed`'s own agent tree works in this worktree. */
  private isWorktreeUsedByOthers(worktreePath: string, managed: ManagedSession): boolean {
    const root = this.resolveRootManagedSession(managed);
    return this.findReferencingSessions(worktreePath, managed.id).some(
      (s) => this.resolveRootManagedSession(s) !== root,
    );
  }

  /** The single place that moves a session into a worktree; everything else follows its state. */
  private async applyWorktreeBinding(
    managed: ManagedSession,
    state: SessionWorktreeState,
    entry: { readonly path: string; readonly branch?: string },
  ): Promise<void> {
    const { path: _path, branch: _branch, ...base } = state;
    managed.worktree = {
      ...base,
      enabled: true,
      path: entry.path,
      ...(entry.branch ? { branch: entry.branch } : {}),
    };
    managed.worktreeBaseline = undefined;
    managed.ownedWorktreeAddPaths = undefined;
    managed.pendingWorktreePaths = undefined;
    managed.reportedWorktreePaths = undefined;
    managed.cwd = entry.path;
    this.registerWriteRoot(managed.id, entry.path);
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    // An inspection already in flight still looks at the previous directory.
    void Promise.resolve(managed.deliveryRefresh).then(() => {
      if (managed.status !== "disposed") this.refreshSessionDeliveryInBackground(managed);
    });
    await managed.runtimeSession
      ?.setAllowedWriteRoots?.([state.projectWorktreeDir, entry.path])
      .catch(ignoreError("worktree.bind.setAllowedWriteRoots"));
  }

  /** Run binding detection for the session a turn belongs to: itself, or its root for a child agent. */
  private async detectWorktreeForTurn(
    managed: ManagedSession,
    root: ManagedSession | undefined,
    baseline: ReadonlySet<string>,
    turnEnded: boolean,
  ): Promise<void> {
    if (managed.worktree?.enabled && !managed.worktree.path) {
      await this.detectAgentCreatedWorktree(managed, baseline);
    } else if (root && root !== managed) {
      if (root.worktree?.enabled && !root.worktree.path && root.worktreeBaseline) {
        await this.detectAgentCreatedWorktree(root, root.worktreeBaseline);
      }
    } else if (turnEnded && !managed.worktree) {
      // With the mode off, wait for the turn to end: a lead that prepares one worktree
      // per agent must stay unbound instead of adopting the first one.
      await this.detectAgentCreatedWorktree(managed, baseline);
    }
  }

  /**
   * Record that a session works in an existing worktree, e.g. the one named in its issue
   * claim. Binds when that is unambiguous: right away, or at the end of the running turn.
   */
  async reportSessionWorktree(sessionId: string, worktreePath: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || !path.isAbsolute(worktreePath) || !isLinkedWorktreeDir(worktreePath)) {
      return;
    }
    const managed = this.resolveRootManagedSession(session);
    if (managed.status === "disposed" || managed.worktree?.path) return;
    // The directory the session was opened in says nothing about where it isolates its work.
    if (this.sameDirectoryPath(managed.cwd, worktreePath)) return;
    (managed.reportedWorktreePaths ??= new Set()).add(path.resolve(worktreePath));
    if (managed.status !== "running") {
      await this.detectAgentCreatedWorktree(managed, managed.worktreeBaseline ?? new Set());
    }
  }

  /** Bind a session to an existing worktree of its repository on explicit request. */
  async bindSessionWorktree(sessionId: string, worktreePath: string): Promise<SessionSummary> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError("SESSION_DISPOSED", -32003, `Session "${sessionId}" is disposed`, {
        sessionId,
      });
    }
    if (managed.parentSessionId) {
      throw new AppError(
        "SESSION_NOT_ROOT",
        -32004,
        "Agent sessions follow the worktree of their lead session",
        { sessionId },
      );
    }
    const state = await this.resolveWorktreeState(managed.cwd);
    const targetReal = this.safeRealpath(worktreePath);
    const { worktrees } = await this.getGitService().worktreeList(state.repoRoot);
    const entry = worktrees.find(
      (w) => !w.isMain && !w.prunable && this.safeRealpath(w.path) === targetReal,
    );
    if (!entry) {
      throw new AppError(
        "GIT_WORKTREE_FAILED",
        -32004,
        `"${worktreePath}" is not a linked worktree of ${state.repoRoot}`,
        { sessionId, path: worktreePath },
      );
    }
    const current = managed.worktree?.path;
    if (current && this.safeRealpath(current) === targetReal) {
      return this.toSummary(managed);
    }
    // The agent may bind its first worktree mid-turn; moving to another one must not
    // pull the directory away from running work.
    if (current) this.assertWorktreeSwitchable(managed);
    if (this.isWorktreeUsedByOthers(entry.path, managed)) {
      throw new AppError(
        "WORKTREE_IN_USE",
        -32002,
        `Worktree "${entry.path}" is used by another session`,
        { sessionId, path: entry.path },
      );
    }
    await this.applyWorktreeBinding(managed, state, entry);
    return this.toSummary(managed);
  }

  /** Refuse worktree changes while the session's turn or any of its agents is running. */
  private assertWorktreeSwitchable(managed: ManagedSession): void {
    if (managed.status === "running") {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${managed.id}" already has an active turn`,
        { sessionId: managed.id },
      );
    }
    const activeAgents = this.countActiveSubagents(managed.id);
    if (activeAgents > 0) {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${managed.id}" still has ${activeAgents} running agent(s)`,
        { sessionId: managed.id, activeAgents },
      );
    }
  }

  /**
   * The session that bash commands of `managed` provide worktree evidence for: itself, or for
   * a child agent the root session, which only counts its agents' commands in worktree mode.
   */
  private worktreeEvidenceTarget(
    managed: ManagedSession,
    root: ManagedSession | undefined,
  ): ManagedSession | undefined {
    if (managed.worktree?.enabled && !managed.worktree.path) return managed;
    if (root && root !== managed) {
      return root.worktree?.enabled && !root.worktree.path ? root : undefined;
    }
    return managed.worktree ? undefined : managed;
  }

  /**
   * Remember paths a starting bash command names that are not worktrees yet. An explicit
   * `git worktree add` target also counts when it only appeared during this turn, because a
   * runtime may report the command after it already ran.
   */
  private recordWorktreeAddEvidence(
    managed: ManagedSession,
    root: ManagedSession | undefined,
    toolId: string,
    input: unknown,
  ): void {
    const target = this.worktreeEvidenceTarget(managed, root);
    if (!target) return;
    const bash = bashCommandOf(input);
    if (!bash) return;
    const cwd = bash.cwd ? path.resolve(managed.cwd, bash.cwd) : managed.cwd;
    const added = new Set(extractGitWorktreeAddPaths(bash.command, cwd));
    const baseline = target.worktreeBaseline;
    const fresh = [...new Set([...added, ...extractNamedPaths(bash.command)])].filter(
      (p) =>
        !isLinkedWorktreeDir(p) ||
        (added.has(p) && baseline !== undefined && !baseline.has(this.safeRealpath(p))),
    );
    (managed.pendingWorktreePaths ??= new Map()).set(toolId, fresh);
  }

  /**
   * Turn paths that became worktrees while their command ran into ownership evidence, whether
   * the command was `git worktree add` or a script. Without `toolId`, settles all of them.
   * Returns whether a shell command was settled.
   */
  private settleWorktreeAddEvidence(
    managed: ManagedSession,
    root: ManagedSession | undefined,
    toolId?: string,
  ): boolean {
    const pending = managed.pendingWorktreePaths;
    if (!pending || (toolId !== undefined && !pending.has(toolId))) return false;
    const paths = toolId === undefined ? [...pending.values()].flat() : (pending.get(toolId) ?? []);
    if (toolId === undefined) managed.pendingWorktreePaths = undefined;
    else pending.delete(toolId);
    const target = this.worktreeEvidenceTarget(managed, root);
    if (target) {
      for (const p of paths) {
        if (isLinkedWorktreeDir(p)) (target.ownedWorktreeAddPaths ??= new Set()).add(p);
      }
    }
    return true;
  }

  private resolveRootManagedSession(managed: ManagedSession): ManagedSession {
    let cur = managed;
    const visited = new Set<string>([cur.id]);
    while (cur.parentSessionId) {
      if (visited.has(cur.parentSessionId)) break;
      const parent = this.sessions.get(cur.parentSessionId);
      if (!parent) break;
      visited.add(parent.id);
      cur = parent;
    }
    return cur;
  }

  /**
   * Structured per-turn runtime context. Rebuilt from
   * current values on every `beginPrompt` without touching the system prompt or
   * user-visible chat events. Runtimes persist `<turn_context>` append-only into
   * the LLM transcript (emitting a new block only on the initial turn, after
   * compaction/rewind, or when values actually change) so already-sent message
   * prefixes stay byte-for-byte identical and prompt caches remain valid.
   */
  private buildTurnContext(
    managed: ManagedSession,
    secretaryTurnCtx: Readonly<Record<string, string | undefined>> | undefined,
  ): TurnContext {
    const away = this.isPresenceAway();
    const toolLess = isToolLessServedModel(managed.servedModel);
    const teamSvc = managed.parentSessionId
      ? undefined
      : this.kernel.services.tryGet<{
          getStatus?(
            sessionId?: string,
            cwd?: string,
          ): { readonly mode: string; readonly userLocked: boolean };
          getTurnContext?(
            sessionId: string,
            cwd?: string,
          ): Readonly<Record<string, string | undefined>>;
        }>("teamMode");
    const teamStatus = teamSvc?.getStatus?.(managed.id, managed.cwd);
    const teamOn = teamStatus?.mode === "on";
    const planSvc = managed.parentSessionId
      ? undefined
      : this.kernel.services.tryGet<{
          getTurnContext?(sessionId: string): Readonly<Record<string, string | undefined>>;
        }>("planMode");
    const planTurnCtx = planSvc?.getTurnContext?.(managed.id) ?? {};
    if (
      managed.metadata?.externalIntake === true ||
      managed.metadata?.externalInvestigation === true
    ) {
      return {};
    }
    return {
      presence: away ? "away" : "present",
      // Read per turn so a Settings language change applies to an already-running session.
      reply_language: createScopedTranslator(
        SESSION_LOCALE_CATALOGS,
        this.kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read()?.language,
      )("replyLanguage"),
      permission_mode: away ? "turbo" : managed.permissionMode,
      ...(teamStatus
        ? { team_mode: toolLess ? "unavailable" : teamOn ? "on" : "off" }
        : {}),
      ...(teamStatus
        ? {
            team_mode_control: toolLess
              ? "disabled: this model cannot call Mira tools"
              : teamStatus.userLocked
                ? "locked by user; do not toggle"
                : "yours: call `team_mode` on/off yourself when the work changes shape (`raise_rigor` raises merge rigor; read `team://rigor` for readiness)",
          }
        : {}),
      ...(teamOn && !toolLess ? (teamSvc?.getTurnContext?.(managed.id, managed.cwd) ?? {}) : {}),
      ...planTurnCtx,
      ...secretaryTurnCtx,
      ...(toolLess
        ? {
            model_capability:
              "tool-less (native CLI bridge): Mira tools (task, agent://, team://, report_outcome, read(...)) cannot be invoked by the model; structured outcome is synthesized by the bridge. Do the work yourself, deliver as text, and never claim to have dispatched or reported through Mira tools.",
          }
        : {}),
      hard_gates: HARD_GATE_CATEGORIES,
      hard_gate_hint:
        "Never read ~/.mira/*, .env, or keychain, and never retry a denied hard gate with alternate commands (team/role/guard/delivery state is already in `team_state` and `read team://roles|sizing|guard`; for other Mira settings, use `mira config keys` / `mira config explain <key>`).",
      ...(away
        ? {
            away_policy:
              "User is away: do not ask or wait; decide reversible choices yourself and log them; hard-gated steps are recorded as pending and skipped while you continue other work.",
          }
        : {}),
    };
  }

  private isPresenceAway(): boolean {
    const presence = this.kernel.services.tryGet<{
      isAway?(): boolean;
      getState?(): { readonly status?: string };
    }>("presence");
    if (!presence) {
      return false;
    }
    if (typeof presence.isAway === "function") {
      return presence.isAway() === true;
    }
    return presence.getState?.()?.status === "away";
  }

  private getMiraWorktreeDirs(
    managed?: Pick<ManagedSession, "worktree">,
  ): readonly string[] {
    const dirs = new Set<string>();
    try {
      dirs.add(path.resolve(resolveDefaultWorktreeDir()));
    } catch {
      // ignore
    }
    try {
      const cfgDir = this.getConfigStore()?.read()?.worktreeDir?.trim();
      if (cfgDir) {
        dirs.add(path.resolve(expandHomePath(cfgDir)));
      }
    } catch {
      // ignore
    }
    if (managed?.worktree?.projectWorktreeDir) {
      dirs.add(path.resolve(managed.worktree.projectWorktreeDir));
    }
    return [...dirs];
  }

  /**
   * Registers an additional writable root (e.g. a newly created git worktree)
   * on the session and propagates it to its parent session so lead + subagents
   * share visibility of all session-scoped worktrees.
   */
  registerWriteRoot(sessionId: string, rootPath: string): void {
    const trimmed = rootPath.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    const visited = new Set<string>();
    let curId: string | undefined = sessionId;
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const managed = this.sessions.get(curId);
      if (!managed) break;
      if (!managed.allowedWriteRoots) {
        managed.allowedWriteRoots = new Set();
      }
      managed.allowedWriteRoots.add(resolved);
      curId = managed.parentSessionId;
    }
  }

  /**
   * Returns all registered writable roots for `sessionId`, inheriting parent
   * session roots when `sessionId` is a subagent.
   */
  getAllowedWriteRoots(sessionId: string): readonly string[] {
    const roots = new Set<string>();
    const visited = new Set<string>();
    let curId: string | undefined = sessionId;
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const managed = this.sessions.get(curId);
      if (!managed) break;
      if (managed.allowedWriteRoots) {
        for (const r of managed.allowedWriteRoots) roots.add(r);
      }
      if (managed.worktree?.projectWorktreeDir) {
        roots.add(path.resolve(managed.worktree.projectWorktreeDir));
      }
      if (managed.worktree?.path) {
        roots.add(path.resolve(managed.worktree.path));
      }
      if (managed.worktree?.repoRoot) {
        roots.add(path.resolve(managed.worktree.repoRoot));
      }
      curId = managed.parentSessionId;
    }
    return [...roots];
  }

  /**
   * Returns trusted worktree branch name(s) bound to `sessionId` and its ancestors.
   * Derived strictly from Core `managed.worktree?.branch` metadata —
   * never from git HEAD or command text.
   */
  getSessionBranches(sessionId: string): readonly string[] {
    const branches = new Set<string>();
    const visited = new Set<string>();
    let curId: string | undefined = sessionId;
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const managed = this.sessions.get(curId);
      if (!managed) break;
      const branch = managed.worktree?.branch?.trim();
      if (branch) {
        branches.add(branch);
      }
      curId = managed.parentSessionId;
    }
    return [...branches];
  }

  private collectSessionBranches(
    managed?: ManagedSession,
    parentSessionId?: string,
  ): readonly string[] {
    if (managed) {
      return this.getSessionBranches(managed.id);
    }
    if (parentSessionId) {
      return this.getSessionBranches(parentSessionId);
    }
    return [];
  }

  private collectSessionWriteRoots(
    cwd: string,
    managed?: ManagedSession,
    explicitRoots?: readonly string[],
    parentSessionId?: string,
    bypassCache = false,
  ): string[] {
    const roots = new Set<string>();
    if (explicitRoots) {
      for (const r of explicitRoots) {
        if (r && r.trim()) roots.add(path.resolve(r.trim()));
      }
    }
    if (managed) {
      for (const r of this.getAllowedWriteRoots(managed.id)) {
        roots.add(r);
      }
    } else if (parentSessionId) {
      for (const r of this.getAllowedWriteRoots(parentSessionId)) {
        roots.add(r);
      }
    }
    const discovered = discoverGitWorktreeWriteRoots(cwd, {
      miraWorktreeDirs: this.getMiraWorktreeDirs(managed),
      bypassCache,
    });
    for (const r of discovered) {
      roots.add(r);
    }
    // Always allow writing to Mira's own tmp directory (`<MIRA_HOME>/tmp`) so built-in
    // tasks and sessions can store scratch files without touching system `/tmp`.
    roots.add(path.resolve(resolveMiraTmpDir()));
    if (managed) {
      if (!managed.allowedWriteRoots) {
        managed.allowedWriteRoots = new Set();
      }
      for (const r of roots) {
        managed.allowedWriteRoots.add(r);
      }
    }
    return [...roots];
  }

  private getCustomHardGates(cwd?: string): readonly CustomHardGateRule[] {
    const configStore =
      this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    return resolveEffectiveHardGates(configStore, cwd);
  }

  private buildExecSlotAcquirer(
    getSessionId: () => string | undefined,
    fallbackCwd: string,
  ): ExecSlotAcquirer {
    type HeavyTasksAcquirerLike = {
      classify(command: string, cwd: string): boolean;
      acquire(input: {
        readonly sessionId: string;
        readonly command: string;
        readonly cwd: string;
        readonly signal?: AbortSignal;
        readonly onWait?: (info: unknown | null) => void;
      }): Promise<{ attachPid?(pid: number): void; release(): void }>;
    };
    return async (req) => {
      const heavyTasks =
        this.kernel.services.tryGet<HeavyTasksAcquirerLike>("heavyTasks");
      if (!heavyTasks) return undefined;
      const cwd = req.cwd || fallbackCwd;
      if (!heavyTasks.classify(req.command, cwd)) {
        return undefined;
      }
      const lease = await heavyTasks.acquire({
        sessionId: getSessionId() ?? "",
        command: req.command,
        cwd,
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.onWait ? { onWait: (info) => req.onWait?.(info) } : {}),
      });
      return {
        ...(lease.attachPid ? { attachPid: (pid: number) => lease.attachPid!(pid) } : {}),
        release: () => lease.release(),
      };
    };
  }

  private isUntrustedOriginSession(
    managed: ManagedSession | undefined,
    parentSessionId?: string,
    directMetadata?: Readonly<Record<string, unknown>>,
  ): boolean {
    if (directMetadata?.untrustedOrigin === true) {
      return true;
    }
    const seen = new Set<string>();
    let cur: ManagedSession | undefined =
      managed ?? (parentSessionId ? this.sessions.get(parentSessionId) : undefined);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.metadata?.untrustedOrigin === true) {
        return true;
      }
      cur = cur.parentSessionId ? this.sessions.get(cur.parentSessionId) : undefined;
    }
    return false;
  }

  /** Refuses sessions handling untrusted external content on runtimes whose native tools Core cannot confine. */
  private assertRuntimeConfinesUntrusted(
    capabilities: RuntimeCapabilities,
    runtimeId: string,
    metadata: Readonly<Record<string, unknown>> | undefined,
    untrustedOrigin: boolean,
  ): void {
    if (
      capabilities.inProcessTools !== false ||
      capabilities.untrustedSessionConfinement === true ||
      !(
        untrustedOrigin ||
        metadata?.externalIntake === true ||
        metadata?.externalInvestigation === true
      )
    ) {
      return;
    }
    throw new AppError(
      "CAPABILITY_UNSUPPORTED",
      -32010,
      `Runtime "${runtimeId}" cannot run sessions seeded from untrusted content: its native tools are not confined to the session worktree. Choose a model served by another runtime.`,
      { runtimeId, capability: "untrustedSessionConfinement" },
    );
  }

  private buildToolPermissionEvaluator(
    getManaged: () => ManagedSession | undefined,
    fallbackCwd: string,
    initialRoots?: readonly string[],
    parentSessionId?: string,
  ): ToolPermissionEvaluator {
    const evaluate: ToolPermissionEvaluator = (req) => {
      const managed = getManaged();
      const effectiveCwd = managed?.cwd ?? req.cwd ?? fallbackCwd;
      const effectiveParentId = managed?.parentSessionId ?? parentSessionId;
      const presenceAway = req.away ?? this.isPresenceAway();
      // Sessions seeded from untrusted content (or their subagents) never inherit
      // away/`turbo` bypass or `auto` mode, regardless of presence: cap mode at
      // `default` while preserving stricter `review`.
      const untrustedOrigin = this.isUntrustedOriginSession(
        managed,
        effectiveParentId,
      );
      if (
        untrustedOrigin &&
        managed &&
        req.toolName.trim().toLowerCase() === "bash" &&
        this.kernel.services
          .tryGet<SandboxService>(SANDBOX_SERVICE_NAME)
          ?.refusesCommands(managed.id)
      ) {
        // The tool refuses the command, so there is nothing for the owner to approve.
        return false;
      }
      const away = presenceAway && !untrustedOrigin;
      const mode =
        untrustedOrigin && (req.mode === "turbo" || req.mode === "auto")
          ? "default"
          : req.mode;
      const baseExplicit = [
        ...(initialRoots ?? []),
        ...req.allowedWriteRoots,
      ];
      const mergedRoots = this.collectSessionWriteRoots(
        effectiveCwd,
        managed,
        baseExplicit,
        effectiveParentId,
        false,
      );
      const customHardGates = this.getCustomHardGates(effectiveCwd);
      if (
        managed &&
        req.toolClass === "read-only" &&
        this.kernel.services
          .tryGet<{ isInvestigationTool?: (sessionId: string, toolName: string) => boolean }>(
            "secretary",
          )
          ?.isInvestigationTool?.(managed.id, req.toolName)
      ) {
        // These tools confine themselves; the path gates would match the session's own workspace.
        // The user's own rules still apply.
        return (
          matchCustomHardGate({ toolName: req.toolName, input: req.input, customHardGates }) !==
            null && !this.consumeHardGateOnce(managed.id, req.toolName, req.input)
        );
      }
      const sessionBranches = this.collectSessionBranches(
        managed,
        effectiveParentId,
      );
      // A session-wide "always allow" grant never covers sessions seeded from untrusted content.
      const toolAllowlisted = untrustedOrigin ? false : req.toolAllowlisted;
      let needsApproval = requiresApprovalForToolClass({
        ...req,
        toolAllowlisted,
        mode,
        cwd: effectiveCwd,
        allowedWriteRoots: mergedRoots,
        away,
        sessionBranches,
      });
      if (
        !needsApproval &&
        customHardGates.length > 0 &&
        (away || mode !== "turbo") &&
        isHardGated({
          toolName: req.toolName,
          input: req.input,
          cwd: effectiveCwd,
          allowedWriteRoots: mergedRoots,
          toolClass: req.toolClass,
          sessionBranches,
          customHardGates,
        })
      ) {
        needsApproval = true;
      }
      if (
        needsApproval &&
        (req.toolClass === "workspace-write" || req.toolClass === "exec")
      ) {
        // Lazily refresh git worktree list on miss so newly created worktrees
        // are recognized immediately on the first tool call.
        const refreshedRoots = this.collectSessionWriteRoots(
          effectiveCwd,
          managed,
          baseExplicit,
          effectiveParentId,
          true,
        );
        if (
          refreshedRoots.length !== mergedRoots.length ||
          refreshedRoots.some((r, idx) => r !== mergedRoots[idx])
        ) {
          needsApproval = requiresApprovalForToolClass({
            ...req,
            toolAllowlisted,
            mode,
            cwd: effectiveCwd,
            allowedWriteRoots: refreshedRoots,
            away,
            sessionBranches,
          });
          if (
            !needsApproval &&
            customHardGates.length > 0 &&
            (away || mode !== "turbo") &&
            isHardGated({
              toolName: req.toolName,
              input: req.input,
              cwd: effectiveCwd,
              allowedWriteRoots: refreshedRoots,
              toolClass: req.toolClass,
              sessionBranches,
              customHardGates,
            })
          ) {
            needsApproval = true;
          }
        }
      }
      if (
        needsApproval &&
        managed &&
        isHardGated({
          toolName: req.toolName,
          input: req.input,
          cwd: effectiveCwd,
          allowedWriteRoots: this.getAllowedWriteRoots(managed.id),
          toolClass: req.toolClass,
          sessionBranches,
          ...(customHardGates.length > 0 ? { customHardGates } : {}),
        }) &&
        this.consumeHardGateOnce(managed.id, req.toolName, req.input)
      ) {
        needsApproval = false;
      }
      return needsApproval;
    };
    evaluate.prepare = prepareShellInput;
    return evaluate;
  }

  /**
   * Grants a single-use hard-gate bypass bound to an exact canonicalized input fingerprint
   * and TTL (「放行一次」from user-initiated unattended hard-gate blocker resolution).
   */
  grantHardGateOnce(
    sessionId: string,
    toolName: string,
    fingerprint: string,
    ttlMs = DEFAULT_HARD_GATE_ONCE_TTL_MS,
  ): void {
    const normalizedTool = toolName.trim().toLowerCase();
    const fp = fingerprint.trim();
    if (!sessionId || !normalizedTool || !fp) return;
    const list = this.hardGateOnceGrants.get(sessionId) ?? [];
    list.push({
      toolName: normalizedTool,
      fingerprint: fp,
      grantedAt: Date.now(),
      ttlMs: Math.max(1, ttlMs),
    });
    this.hardGateOnceGrants.set(sessionId, list);
  }

  private consumeHardGateOnce(
    sessionId: string,
    toolName: string,
    input: Readonly<Record<string, unknown>>,
    now = Date.now(),
  ): boolean {
    const list = this.hardGateOnceGrants.get(sessionId);
    if (!list || list.length === 0) return false;
    // Prune expired grants first
    for (let i = list.length - 1; i >= 0; i--) {
      const g = list[i]!;
      if (now - g.grantedAt > g.ttlMs) {
        list.splice(i, 1);
      }
    }
    if (list.length === 0) {
      this.hardGateOnceGrants.delete(sessionId);
      return false;
    }
    const normalizedTool = toolName.trim().toLowerCase();
    const actualFingerprint = computeHardGateInputFingerprint(normalizedTool, input);
    const idx = list.findIndex(
      (g) => g.toolName === normalizedTool && g.fingerprint === actualFingerprint,
    );
    if (idx === -1) return false;
    list.splice(idx, 1);
    if (list.length === 0) {
      this.hardGateOnceGrants.delete(sessionId);
    }
    return true;
  }

  private clearRateLimitRetry(
    sessionId: string,
    options?: { readonly emitEnd?: boolean; readonly keepCount?: boolean },
  ): boolean {
    const timer = this.rateLimitRetryTimers.get(sessionId);
    const hadTimer = Boolean(timer);
    if (timer) {
      clearTimeout(timer);
      this.rateLimitRetryTimers.delete(sessionId);
    }
    const prevAttempt = this.rateLimitRetryCounts.get(sessionId) ?? 1;
    if (!options?.keepCount) {
      this.rateLimitRetryCounts.delete(sessionId);
    }
    if (hadTimer && options?.emitEnd !== false) {
      this.kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId,
        event: {
          type: "retry.end",
          attempt: prevAttempt,
          succeeded: false,
        },
      } satisfies SessionRuntimeEventPayload);
    }
    return hadTimer;
  }

  /**
   * Whether a failed turn has an automatic continuation (rate-limit retry or
   * role model fallback) scheduled but not yet started. Observers that settle on turn end
   * (e.g. subagent lifecycle) must wait for the continuation instead of reporting failure.
   */
  hasPendingAutoContinuation(sessionId: string): boolean {
    return this.rateLimitRetryTimers.has(sessionId) || this.pendingFallbackResumes.has(sessionId);
  }

  /** Subscribes to automatic continuation turns (rate-limit retry / model fallback) as they start. */
  onAutoContinuation(listener: (sessionId: string, turn: Promise<void>) => void): Unsubscribe {
    this.autoContinuationListeners.add(listener);
    return () => {
      this.autoContinuationListeners.delete(listener);
    };
  }

  private notifyAutoContinuation(sessionId: string, turn: Promise<void>): void {
    for (const listener of this.autoContinuationListeners) {
      try {
        listener(sessionId, turn);
      } catch (err: unknown) {
        logIgnoredError("autoContinuationListener", err);
      }
    }
  }

  /**
   * Handles post-turn provider errors:
   * - Transient error (rate limit, 503 overload / high demand): waits `resetAfterMs` (or webhook-style jittered exponential backoff) up to
   *   `TRANSIENT_RETRY_MAX_ATTEMPTS` Core-level attempts (bounded so Core × runtime internal retries do not multiply excessively),
   *   keeps session status `"running"` during the wait so automations/subagents do not
   *   settle early, emits `retry.start` / `retry.end`, and dispatches a system continuation
   *   notice (preserving `runtimeText` for subagents) instead of duplicating user input.
   * - Quota exhaustion (`insufficient_quota` / `You exceeded your current quota`): never
   *   retries blindly; annotates `managed.lastError` with localized actionable guidance.
   */
  private formatReloginDisplayError(
    managed: ManagedSession,
    errorMessage: string,
  ): string {
    const t = createScopedTranslator(
      SESSION_LOCALE_CATALOGS,
      this.getConfigStore()?.read().language,
    );
    const stripped = errorMessage
      .replace(/\s*Run\s+\/login\s+to\s+sign\s+in\s+again\.?\s*$/i, "")
      .trim();
    const base = stripped || errorMessage.trim();
    const provider = managed.model?.provider?.trim();
    const providerSuffix = provider ? ` ${provider}` : "";
    return t("error.relogin", { base, providerSuffix });
  }

  /**
   * Recovers a failed turn: same-model retry, then the fallback chain, then waiting for a usage
   * reset. Subagents with a fallback chain try the backup before backing off on a rate-limited
   * model, so a 429 moves them to another model instead of exhausting retries.
   */
  private async recoverFromTurnError(
    managed: ManagedSession,
    errorMessage: string,
    originalInput: UserInput,
    originalRuntimeText: string | undefined,
    alreadyRecordedGlobalFailure: boolean,
  ): Promise<{ readonly recovered: boolean; readonly displayError: string }> {
    const classified = classifyModelError(errorMessage);
    const preferFallback =
      this.hasAutomaticFallbackRole(managed) &&
      ((Boolean(managed.parentSessionId) && classified.kind === "rate-limit") ||
        (isGroupModelRef(managed.model) &&
          (classified.kind === "rate-limit" || classified.kind === "transient")));
    let retryResult = this.maybeHandleRateLimitOrQuotaError(
      managed,
      errorMessage,
      originalInput,
      originalRuntimeText,
      alreadyRecordedGlobalFailure,
      preferFallback,
    );
    const switched =
      !retryResult.scheduled &&
      (await this.maybeSwitchToFallbackModel(managed, errorMessage, originalRuntimeText).catch(
        (err: unknown) => {
          logIgnoredError("maybeSwitchToFallbackModel", err);
          return false;
        },
      ));
    if (!switched && preferFallback) {
      retryResult = this.maybeHandleRateLimitOrQuotaError(
        managed,
        errorMessage,
        originalInput,
        originalRuntimeText,
        true,
      );
    }
    const waitingUsageReset =
      !retryResult.scheduled &&
      !switched &&
      this.maybeScheduleUsageResetWait(managed, errorMessage, originalRuntimeText);
    return {
      recovered: retryResult.scheduled || switched || waitingUsageReset,
      displayError: retryResult.displayError,
    };
  }

  private maybeHandleRateLimitOrQuotaError(
    managed: ManagedSession,
    errorMessage: string,
    _originalInput: UserInput,
    originalRuntimeText?: string,
    alreadyRecordedGlobalFailure = false,
    skipLocalRetry = false,
  ): { readonly scheduled: boolean; readonly displayError: string } {
    const classified = classifyModelError(errorMessage);
    const configStore = this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    const t = createScopedTranslator(
      SESSION_LOCALE_CATALOGS,
      configStore?.read().language,
    );

    if (classified.kind === "quota-exhausted") {
      if (!alreadyRecordedGlobalFailure) {
        this.recordGlobalModelFailure(managed, "quota-exhausted", errorMessage);
      }
      const displayError = t("error.quotaExhausted", { error: errorMessage });
      return { scheduled: false, displayError };
    }
    if (classified.kind === "auth-or-region") {
      if (!alreadyRecordedGlobalFailure) {
        this.recordGlobalModelFailure(managed, "auth-or-region", errorMessage);
      }
      const displayError = classified.requiresRelogin
        ? this.formatReloginDisplayError(managed, errorMessage)
        : errorMessage;
      return { scheduled: false, displayError };
    }
    const isRetryableTransient =
      classified.kind === "rate-limit" || classified.kind === "transient";
    const isRetryableGroupOther =
      classified.kind === "other" &&
      isGroupModelRef(managed.model) &&
      !CONTEXT_OVERFLOW_ERROR_RE.test(errorMessage) &&
      !isPermanentModelError(errorMessage);
    if (!isRetryableTransient && !isRetryableGroupOther) {
      return { scheduled: false, displayError: errorMessage };
    }
    if (isRetryableTransient && !alreadyRecordedGlobalFailure) {
      const tripped = this.recordGlobalModelFailure(
        managed,
        classified.kind === "rate-limit" ? "rate-limit" : "upstream-down",
        errorMessage,
      );
      // If consecutive failures tripped the global circuit breaker and this session has fallback
      // routing available, skip local retry loops and hand straight to the fallback chain.
      if (tripped && this.hasAutomaticFallbackRole(managed)) {
        return { scheduled: false, displayError: errorMessage };
      }
    }
    if (skipLocalRetry) {
      return { scheduled: false, displayError: errorMessage };
    }
    // Webhook-style exponential backoff; provider reset hints take precedence.
    // Gateway routing groups (`group/*`) already tried healthy upstream members per call,
    // so bound Core retries tightly to prevent multiplicative failure storms.
    const maxAttempts = isRetryableTransient
      ? isGroupModelRef(managed.model)
        ? GROUP_TRANSIENT_RETRY_MAX_ATTEMPTS
        : TRANSIENT_RETRY_MAX_ATTEMPTS
      : GROUP_OTHER_RETRY_MAX_ATTEMPTS;
    const prevCount = this.rateLimitRetryCounts.get(managed.id) ?? 0;
    if (prevCount >= maxAttempts || managed.manualAbort || managed.status === "disposed") {
      return { scheduled: false, displayError: errorMessage };
    }
    const attempt = prevCount + 1;
    this.rateLimitRetryCounts.set(managed.id, attempt);
    const resetAfterMs =
      classified.kind === "rate-limit" || classified.kind === "transient"
        ? classified.resetAfterMs
        : undefined;
    const delayMs = resetAfterMs ?? computeRetryBackoffMs(attempt);
    const fallbackCfg = readModelFallbackConfig(configStore, managed.cwd);
    if (fallbackCfg.maxDelayMs > 0 && delayMs > fallbackCfg.maxDelayMs) {
      return { scheduled: false, displayError: errorMessage };
    }

    // Keep session in running state during retry wait so automations/subagents do not settle as failed early
    managed.status = "running";
    managed.lastError = undefined;

    this.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: managed.id,
      event: {
        type: "retry.start",
        attempt,
        maxAttempts,
        delayMs,
        reason: errorMessage,
      },
    } satisfies SessionRuntimeEventPayload);

    const continuationText =
      classified.kind === "rate-limit"
        ? "The previous turn hit a provider rate limit and is now resuming. Please continue from where you left off."
        : "The previous turn hit a temporary upstream or network error and is now resuming. Please continue from where you left off.";
    const continuationInput: UserInput = {
      text: continuationText,
    };

    const dispatchRetry = (busyRetried: boolean): void => {
      this.rateLimitRetryTimers.delete(managed.id);
      const current = this.sessions.get(managed.id);
      if (!current || current.status === "disposed" || current.manualAbort) {
        this.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: managed.id,
          event: { type: "retry.end", attempt, succeeded: false },
        } satisfies SessionRuntimeEventPayload);
        return;
      }
      if (current.contextHandoffInProgress) {
        void current.contextHandoffInProgress.finally(() => {
          dispatchRetry(busyRetried);
        });
        return;
      }
      if (!current.activePrompt && !current.contextHandoffInProgress && current.status === "running") {
        current.status = "idle";
      }
      try {
        this.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: managed.id,
          event: {
            type: "retry.end",
            attempt,
            succeeded: true,
          },
        } satisfies SessionRuntimeEventPayload);
        const turn = this.beginPrompt(managed.id, continuationInput, {
          source: "system",
          noticeKind: "restart-resume",
          ...(originalRuntimeText ? { runtimeText: originalRuntimeText } : {}),
        });
        this.notifyAutoContinuation(managed.id, turn);
        void turn.catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          const cur = this.sessions.get(managed.id);
          if (cur && cur.status !== "disposed") {
            cur.status = "error";
            cur.lastError = msg;
            this.notifyRootSessionErrorOnce(cur, msg);
            this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(cur));
          }
        });
      } catch (err) {
        const isBusy =
          err instanceof AppError && err.code === "SESSION_BUSY";
        if (isBusy && !busyRetried) {
          const retryTimer = setTimeout(() => dispatchRetry(true), 1_500);
          if (typeof retryTimer.unref === "function") retryTimer.unref();
          this.rateLimitRetryTimers.set(managed.id, retryTimer);
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        current.status = "error";
        current.lastError = msg;
        this.notifyRootSessionErrorOnce(current, msg);
        this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(current));
      }
    };

    const prevTimer = this.rateLimitRetryTimers.get(managed.id);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => dispatchRetry(false), delayMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.rateLimitRetryTimers.set(managed.id, timer);
    return { scheduled: true, displayError: errorMessage };
  }

  private hasAutomaticFallbackRole(managed: ManagedSession): boolean {
    const cfg = readModelFallbackConfig(this.getConfigStore(), managed.cwd);
    if (!cfg.enabled) return false;
    if (managed.leadGoverned) return true;
    if (managed.routedFromModel || managed.expandedFallbacks?.length) return true;
    const isAutoRoot = managed.modelSource === "auto" && !managed.parentSessionId;
    const role = managed.modelRole ?? (isAutoRoot ? "default" : undefined);
    if (role) return true;
    if (managed.model?.provider && managed.model.id) {
      const { chains } = cfg;
      return Boolean(
        chains[`${managed.model.provider}/${managed.model.id}`]?.length ||
          chains[`${managed.model.provider}/*`]?.length,
      );
    }
    return false;
  }

  /**
   * Records provider/model failures in the global ModelHealthRegistry so
   * concurrent & future sessions skip cooling targets until reset, and alerts once per window.
   * Returns `true` if the failure placed the target into an active cooldown.
   */
  private recordGlobalModelFailure(
    managed: ManagedSession,
    kind: "quota-exhausted" | "auth-or-region" | "rate-limit" | "upstream-down",
    errorMessage: string,
  ): boolean {
    const provider = managed.model?.provider;
    const modelId = managed.model?.id;
    const modelSvc = this.getModelService();
    if (!provider || !modelSvc) return false;

    const now = Date.now();
    const scope = inferFailureScope(
      errorMessage,
      kind === "upstream-down" ? "transient" : kind,
      modelId,
    );
    const parsedResetAt = kind === "quota-exhausted" ? parseErrorResetAt(errorMessage, now) : undefined;
    const until =
      kind === "quota-exhausted"
        ? quotaExhaustedUntil(errorMessage, now)
        : undefined;
    const resetSource: "error" | "heuristic" | undefined =
      kind === "quota-exhausted"
        ? parsedResetAt !== undefined
          ? "error"
          : "heuristic"
        : undefined;

    let entered = false;
    let entryUntil = until;
    if (modelSvc.recordModelFailure) {
      const res = modelSvc.recordModelFailure({
        provider,
        ...(modelId ? { modelId } : {}),
        scope,
        kind,
        reason: errorMessage,
        ...(until !== undefined ? { until } : {}),
        ...(resetSource ? { resetSource } : {}),
        now,
      });
      entered = res.enteredCooldown;
      entryUntil = res.entry?.until ?? until;
      // When quota reset wasn't stated in the error text, asynchronously refine `until` via `model.usage`.
      if (kind === "quota-exhausted" && parsedResetAt === undefined && modelSvc.lookupUsageResetAt) {
        void modelSvc.lookupUsageResetAt(provider, modelId, now).catch(() => undefined);
      }
      if (!res.entry) return false;
    } else if (kind === "quota-exhausted" && modelSvc.markProviderQuotaExhausted && until !== undefined) {
      entered = modelSvc.markProviderQuotaExhausted(provider, errorMessage, until, {
        ...(modelId ? { modelId } : {}),
        scope,
        resetSource,
      });
    } else {
      return false;
    }

    if (entered && (kind === "quota-exhausted" || kind === "auth-or-region")) {
      const t = createScopedTranslator(
        SESSION_LOCALE_CATALOGS,
        this.getConfigStore()?.read().language,
      );
      const targetLabel = scope === "model" && modelId ? `${provider}/${modelId}` : provider;
      const untilText =
        entryUntil !== undefined
          ? new Date(entryUntil).toLocaleString(t("dateLocale"))
          : "";
      const isAuth = kind === "auth-or-region";
      const requiresRelogin = isAuth && isCredentialReloginError(errorMessage);
      const loginCmd = `mira model provider login ${provider}`;
      const title = requiresRelogin
        ? t("notification.modelReloginTitle", { target: targetLabel })
        : isAuth
          ? t("notification.modelUnavailableTitle", { target: targetLabel })
          : t("notification.modelQuotaTitle", { target: targetLabel });
      const message = requiresRelogin
        ? untilText
          ? t("notification.modelReloginMessageUntil", {
              target: targetLabel,
              loginCmd,
              until: untilText,
            })
          : t("notification.modelReloginMessage", {
              target: targetLabel,
              loginCmd,
            })
        : isAuth
          ? untilText
            ? t("notification.modelUnavailableMessageUntil", {
                target: targetLabel,
                until: untilText,
              })
            : t("notification.modelUnavailableMessage", {
                target: targetLabel,
              })
          : untilText
            ? t("notification.modelQuotaMessageUntil", {
                target: targetLabel,
                until: untilText,
              })
            : t("notification.modelQuotaMessage", { target: targetLabel });
      void this.kernel.services
        .tryGet<SessionNotificationSink>(NOTIFICATION_SERVICE_KEY)
        ?.notify({
          source: "core",
          title,
          message,
          tone: "warning",
          level: "warning",
          code: isAuth ? "model.auth-or-region" : "model.quota-exhausted",
          navigate: { kind: "session", sessionId: managed.parentSessionId ?? managed.id },
        })
        .catch(ignoreError("notifyModelHealth"));
    }
    return true;
  }

  /**
   * Computes the minimum hold duration before a session may revert back to `primaryKey`.
   * When a recently reverted primary immediately fails again, escalate exponentially
   * (10m -> 20m -> 40m -> 60m) to avoid periodic collision loops.
   */
  private computeFallbackMinHoldMs(
    managed: ManagedSession,
    primaryKey: string,
    recordRevertReFailure: boolean,
  ): number {
    let failures = managed.fallbackRevertFailures?.get(primaryKey) ?? 0;
    if (recordRevertReFailure && managed.lastRevertedPrimaryKey === primaryKey) {
      failures += 1;
      managed.fallbackRevertFailures ??= new Map();
      managed.fallbackRevertFailures.set(primaryKey, failures);
      managed.lastRevertedPrimaryKey = undefined;
    }
    if (failures <= 0) {
      return FALLBACK_MIN_HOLD_MS;
    }
    return Math.min(FALLBACK_MAX_HOLD_MS, FALLBACK_MIN_HOLD_MS * 2 ** Math.min(3, failures));
  }

  /**
   * When a session previously fell back from its primary model due to cooldown and
   * `retry.fallbackRevertPolicy` is `"cooldown-expiry"`, automatically revert to the
   * original primary model once its cooldown has expired or cleared.
   */
  private async maybeRevertFallbackModel(managed: ManagedSession): Promise<void> {
    const active = managed.activeFallback;
    if (!active || !managed.model) return;
    const cfg = readModelFallbackConfig(this.getConfigStore(), managed.cwd);
    if (cfg.fallbackRevertPolicy !== "cooldown-expiry") return;
    // Revert only on positive evidence that the primary recovered; without a health source
    // the fallback turn would bounce straight back to the failing primary.
    const modelSvc = this.getModelService();
    const provider = active.originalModel.provider;
    if (!modelSvc?.isModelBlocked || !provider) return;
    if (modelSvc.isModelBlocked(provider, active.originalModel.id)) return;
    const stillTracked = modelSvc.inspectModelHealth?.(provider, active.originalModel.id);
    if (stillTracked?.kind === "quota-exhausted") {
      // A quota entry past its `until` (half-open) is not proof it came back: a gateway's short
      // guard expires long before the real reset. Once the minimum hold elapsed,
      // this fallback session actively confirms the primary: usage telemetry when available
      // clears a recovered quota entry, otherwise one half-open probe turn is allowed.
      if (Date.now() < active.holdUntil) return;
      const usage = await modelSvc.getProviderUsage?.(
        provider,
        active.originalModel.id ? { modelId: active.originalModel.id } : {},
        { timeoutMs: 800 },
      );
      if ((usage?.windows?.length ?? 0) > 0) {
        // Usage telemetry is authoritative: still exhausted (or not cleared) keeps the backup.
        if (modelSvc.inspectModelHealth?.(provider, active.originalModel.id)) return;
      }
    } else if ((stillTracked || !active.hadHealthEntry) && Date.now() < active.holdUntil) {
      // Other entries past their `until` hold until `holdUntil`; so does a switch that left no
      // entry (a single 429 does not trip the circuit), since nothing can later prove recovery.
      return;
    }

    const fromRef = formatModelKey(managed.model);
    const toRef = formatModelKey(active.originalModel);
    if (fromRef === toRef) {
      managed.activeFallback = undefined;
      return;
    }

    try {
      await this.setModel(
        managed.id,
        active.originalModel,
        active.originalThinkingLevel ?? managed.thinkingLevel,
        {
          preserveAuto: managed.modelSource === "auto",
          allowBeforeTurnStream: true,
          internalFallback: true,
        },
      );
    } catch (err: unknown) {
      logIgnoredError("revertFallbackModel.setModel", err);
      return;
    }

    managed.activeFallback = undefined;
    // Remember which primary we just reverted to so an immediate re-failure escalates holdUntil.
    managed.lastRevertedPrimaryKey = toRef;
    // The backups are usable again if the primary fails anew.
    managed.fallbackTried = undefined;
    const fallbackEvent: SessionRuntimeEventPayload = {
      sessionId: managed.id,
      event: {
        type: "model.fallback",
        from: fromRef,
        to: toRef,
        role: active.role,
        reason: "primary model cooldown expired; reverted to primary model",
        direction: "revert",
      },
    };
    this.kernel.events.emit(SESSION_EVENT_TOPIC, fallbackEvent);
    void this.getStore()
      ?.events.append({
        type: SESSION_EVENT_TOPIC,
        streamId: managed.id,
        payload: fallbackEvent,
      })
      .catch(ignoreError("events.append.revertModelFallback"));
  }

  /**
   * Resolves remaining usable fallback targets for a session whose model came from a
   * redirect rule or expanded provider routing group.
   */
  private async resolveRedirectFallbackCandidates(
    managed: ManagedSession,
    excludeKeys: ReadonlySet<string>,
  ): Promise<
    readonly {
      readonly spec: string;
      readonly model: ModelRef;
      readonly thinkingLevel?: ThinkingLevel;
    }[]
  > {
    const modelSvc = this.getModelService();
    const out: { readonly spec: string; readonly model: ModelRef }[] = [];
    const seen = new Set<string>(excludeKeys);
    const pushModel = (ref: ModelRef | undefined) => {
      if (!ref?.id) return;
      const key = formatModelKey(ref);
      if (seen.has(key)) return;
      if (ref.provider && modelSvc?.isModelBlocked?.(ref.provider, ref.id)) return;
      seen.add(key);
      out.push({ spec: key, model: ref });
    };

    if (managed.routedFromModel && modelSvc?.resolveExecutionPlan) {
      try {
        const plan = await modelSvc.resolveExecutionPlan(managed.routedFromModel, {
          preferredRuntimeId: managed.runtimeId,
          excludeTargets: excludeKeys,
        });
        pushModel(plan.target);
        for (const fb of plan.expandedFallbacks) {
          pushModel(fb);
        }
      } catch (err: unknown) {
        logIgnoredError("resolveRedirectFallbackCandidates", err);
      }
    }
    if (managed.expandedFallbacks?.length) {
      for (const fb of managed.expandedFallbacks) {
        pushModel(fb);
      }
    }
    return out;
  }

  /**
   * Before sending a turn on a session whose current model is already in global
   * cooldown/pause, proactively switch to the first healthy backup model so we avoid wasting a turn.
   */
  private async maybePreSwitchCooledModel(managed: ManagedSession): Promise<void> {
    if (!managed.model?.provider || !this.hasAutomaticFallbackRole(managed)) return;
    const modelSvc = this.getModelService();
    if (!modelSvc?.isModelBlocked?.(managed.model.provider, managed.model.id)) return;
    const healthEntry = modelSvc.inspectModelHealth?.(managed.model.provider, managed.model.id);
    const cfg = readModelFallbackConfig(this.getConfigStore(), managed.cwd);
    const isUsageLimit = healthEntry?.kind === "quota-exhausted";
    if (cfg.fallbackOn === "usage-limit" && !isUsageLimit) return;
    if (cfg.fallbackOn === "except-usage-limit" && isUsageLimit) return;

    const isAutoRoot = managed.modelSource === "auto" && !managed.parentSessionId;
    const role = managed.modelRole ?? (isAutoRoot ? "default" : undefined);

    const currentKey = formatModelKey(managed.model);
    const redirectCandidates = await this.resolveRedirectFallbackCandidates(
      managed,
      new Set([currentKey]),
    );

    let candidates: readonly {
      readonly spec: string;
      readonly model: ModelRef;
      readonly thinkingLevel?: ThinkingLevel;
    }[];
    if (managed.leadGoverned) {
      candidates = modelSvc.resolveGovernedLeadFallbackCandidates
        ? await modelSvc.resolveGovernedLeadFallbackCandidates(
            managed.model,
            managed.leadRouting?.candidate ?? managed.governedLeadCandidate,
            managed.cwd,
          )
        : [];
    } else {
      const leadCandidate =
        !managed.modelRole && isAutoRoot ? managed.leadRouting?.candidate : undefined;
      const leadFallbacks = leadCandidate
        ? await modelSvc.resolveLeadFallbackCandidates?.(leadCandidate, managed.cwd)
        : undefined;
      candidates =
        leadFallbacks ??
        (modelSvc.resolveModelFallbackCandidates
          ? await modelSvc.resolveModelFallbackCandidates(managed.model, role, managed.cwd)
          : role && modelSvc.resolveRoleFallbackCandidates
            ? await modelSvc.resolveRoleFallbackCandidates(role, managed.cwd)
            : []);
    }
    if (redirectCandidates.length > 0) {
      const seen = new Set(redirectCandidates.map((c) => formatModelKey(c.model)));
      candidates = [
        ...redirectCandidates,
        ...candidates.filter((c) => !seen.has(formatModelKey(c.model))),
      ];
    }
    const next = candidates[0];
    if (!next) return;

    const fromRef = formatModelKey(managed.model);
    const toRef = formatModelKey(next.model);
    if (fromRef === toRef) return;

    const originalModel = managed.model;
    const originalThinkingLevel = managed.thinkingLevel;
    try {
      await this.setModel(managed.id, next.model, next.thinkingLevel ?? managed.thinkingLevel, {
        preserveAuto: managed.modelSource === "auto",
        preserveActiveFallback: true,
        allowBeforeTurnStream: true,
        internalFallback: true,
      });
    } catch (err: unknown) {
      logIgnoredError("preSwitchCooledModel.setModel", err);
      return;
    }

    if (!managed.activeFallback) {
      const now = Date.now();
      const holdMs = this.computeFallbackMinHoldMs(managed, fromRef, false);
      managed.activeFallback = {
        originalModel,
        ...(originalThinkingLevel ? { originalThinkingLevel } : {}),
        role: role ?? fromRef,
        switchedAt: now,
        holdUntil: Math.max(now + holdMs, healthEntry?.until ?? 0),
        hadHealthEntry: healthEntry !== undefined,
      };
    }

    const reason = healthEntry?.reason
      ? `global cooldown (${healthEntry.kind}): ${healthEntry.reason}`
      : "global model cooldown";
    const fallbackEvent: SessionRuntimeEventPayload = {
      sessionId: managed.id,
      event: { type: "model.fallback", from: fromRef, to: toRef, role: role ?? fromRef, reason },
    };
    this.kernel.events.emit(SESSION_EVENT_TOPIC, fallbackEvent);
    void this.getStore()
      ?.events.append({
        type: SESSION_EVENT_TOPIC,
        streamId: managed.id,
        payload: fallbackEvent,
      })
      .catch(ignoreError("events.append.preSwitchModelFallback"));
  }

  /**
   * When `retry.waitForUsageReset` is enabled and no fallback succeeded, schedule a wall-clock
   * abortable wait for an authoritative provider reset timestamp.
   */
  private maybeScheduleUsageResetWait(
    managed: ManagedSession,
    errorMessage: string,
    originalRuntimeText?: string,
  ): boolean {
    if (managed.manualAbort || managed.status === "disposed") return false;
    const configStore = this.getConfigStore();
    const cfg = readModelFallbackConfig(configStore, managed.cwd);
    if (!cfg.waitForUsageReset) return false;
    const classified = classifyModelError(errorMessage);
    if (classified.kind !== "quota-exhausted") return false;
    const now = Date.now();
    const resetAt = parseErrorResetAt(errorMessage, now);
    if (resetAt === undefined || resetAt <= now) return false;

    const delayMs = resetAt - now;
    managed.status = "running";
    managed.lastError = undefined;
    this.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: managed.id,
      event: {
        type: "retry.start",
        attempt: 1,
        maxAttempts: 1,
        delayMs,
        reason: errorMessage,
      },
    } satisfies SessionRuntimeEventPayload);

    const continuationInput: UserInput = {
      text: "The provider usage window has reset and this turn is now resuming. Please continue from where you left off.",
    };

    const MAX_TIMEOUT_CHUNK_MS = 2_147_000_000;
    const scheduleChunk = (): void => {
      const current = this.sessions.get(managed.id);
      if (!current || current.status === "disposed" || current.manualAbort) {
        this.rateLimitRetryTimers.delete(managed.id);
        this.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: managed.id,
          event: { type: "retry.end", attempt: 1, succeeded: false },
        } satisfies SessionRuntimeEventPayload);
        return;
      }
      const remaining = resetAt - Date.now();
      if (remaining > 500) {
        const chunk = Math.min(remaining, MAX_TIMEOUT_CHUNK_MS);
        const timer = setTimeout(scheduleChunk, chunk);
        if (typeof timer.unref === "function") timer.unref();
        this.rateLimitRetryTimers.set(managed.id, timer);
        return;
      }
      this.rateLimitRetryTimers.delete(managed.id);
      if (current.contextHandoffInProgress) {
        void current.contextHandoffInProgress.finally(() => {
          scheduleChunk();
        });
        return;
      }
      if (!current.activePrompt && !current.contextHandoffInProgress && current.status === "running") {
        current.status = "idle";
      }
      this.kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: managed.id,
        event: { type: "retry.end", attempt: 1, succeeded: true },
      } satisfies SessionRuntimeEventPayload);
      try {
        const turn = this.beginPrompt(managed.id, continuationInput, {
          source: "system",
          noticeKind: "restart-resume",
          ...(originalRuntimeText ? { runtimeText: originalRuntimeText } : {}),
        });
        this.notifyAutoContinuation(managed.id, turn);
        void turn.catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          const cur = this.sessions.get(managed.id);
          if (cur && cur.status !== "disposed") {
            cur.status = "error";
            cur.lastError = msg;
            this.notifyRootSessionErrorOnce(cur, msg);
            this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(cur));
          }
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        current.status = "error";
        current.lastError = msg;
        this.notifyRootSessionErrorOnce(current, msg);
        this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(current));
      }
    };

    const prevTimer = this.rateLimitRetryTimers.get(managed.id);
    if (prevTimer) clearTimeout(prevTimer);
    scheduleChunk();
    return true;
  }

  /**
   * Role model fallback chain: after a turn fails with a provider error
   * (not a user abort or context overflow, and after any rate-limit retry is spent),
   * switches the session to the next untried available model from its role's
   * `retry.fallbackChains` entry, emits `model.fallback`, and resumes the turn.
   * Returns `true` when a continuation was scheduled.
   */
  private async maybeSwitchToFallbackModel(
    managed: ManagedSession,
    errorMessage: string,
    originalRuntimeText?: string,
  ): Promise<boolean> {
    if (managed.manualAbort || managed.status === "disposed" || !managed.model) {
      return false;
    }
    if (CONTEXT_OVERFLOW_ERROR_RE.test(errorMessage)) return false;
    // A privacy hold means nothing was sent; switching models cannot change that. Other
    // permanent errors (auth, region, model-not-found) still fail over as before.
    if (isPrivacyHoldMessage(errorMessage)) return false;
    const configStore = this.getConfigStore();
    const fallbackCfg = readModelFallbackConfig(configStore, managed.cwd);
    if (!fallbackCfg.enabled) return false;
    const classified = classifyModelError(errorMessage);
    const isUsageLimit = classified.kind === "quota-exhausted";
    if (fallbackCfg.fallbackOn === "usage-limit" && !isUsageLimit) return false;
    if (fallbackCfg.fallbackOn === "except-usage-limit" && isUsageLimit) return false;

    // Root sessions on the automatic default model fall back along the chosen lead candidate's
    // own list (`session.leadCandidates[].fallbacks`), else model/provider/role chains.
    const isAutoRoot = managed.modelSource === "auto" && !managed.parentSessionId;
    const role = managed.modelRole ?? (isAutoRoot ? "default" : undefined);
    const modelSvc = this.getModelService();
    if (!modelSvc) return false;

    const fromRef = formatModelKey(managed.model);
    const tried = managed.fallbackTried ?? new Set<string>();
    tried.add(fromRef);
    managed.fallbackTried = tried;

    const redirectCandidates = await this.resolveRedirectFallbackCandidates(managed, tried);

    let candidates: readonly {
      readonly spec: string;
      readonly model: ModelRef;
      readonly thinkingLevel?: ThinkingLevel;
    }[];
    if (managed.leadGoverned) {
      candidates = modelSvc.resolveGovernedLeadFallbackCandidates
        ? await modelSvc.resolveGovernedLeadFallbackCandidates(
            managed.model,
            managed.leadRouting?.candidate ?? managed.governedLeadCandidate,
            managed.cwd,
          )
        : [];
    } else {
      const leadCandidate =
        !managed.modelRole && isAutoRoot ? managed.leadRouting?.candidate : undefined;
      const leadFallbacks = leadCandidate
        ? await modelSvc.resolveLeadFallbackCandidates?.(leadCandidate, managed.cwd)
        : undefined;
      candidates =
        leadFallbacks ??
        (modelSvc.resolveModelFallbackCandidates
          ? await modelSvc.resolveModelFallbackCandidates(managed.model, role, managed.cwd)
          : role && modelSvc.resolveRoleFallbackCandidates
            ? await modelSvc.resolveRoleFallbackCandidates(role, managed.cwd)
            : []);
    }
    if (redirectCandidates.length > 0) {
      const seen = new Set(redirectCandidates.map((c) => formatModelKey(c.model)));
      candidates = [
        ...redirectCandidates,
        ...candidates.filter((c) => !seen.has(formatModelKey(c.model))),
      ];
    }
    if (candidates.length === 0) return false;
    const next = candidates.find((c) => !tried.has(formatModelKey(c.model)));
    // The session may have been aborted or disposed while candidates resolved.
    if (!next || managed.manualAbort || this.sessions.get(managed.id) !== managed) return false;
    const toRef = formatModelKey(next.model);
    tried.add(toRef);

    const originalModel = managed.model;
    const originalThinkingLevel = managed.thinkingLevel;
    try {
      await this.setModel(managed.id, next.model, next.thinkingLevel ?? managed.thinkingLevel, {
        preserveAuto: managed.modelSource === "auto",
        preserveActiveFallback: true,
        allowBeforeTurnStream: true,
        internalFallback: true,
      });
    } catch (err: unknown) {
      logIgnoredError("modelFallback.setModel", err);
      return false;
    }

    if (!managed.activeFallback) {
      const now = Date.now();
      const holdMs = this.computeFallbackMinHoldMs(managed, fromRef, true);
      const health =
        originalModel.provider && modelSvc.inspectModelHealth
          ? modelSvc.inspectModelHealth(originalModel.provider, originalModel.id)
          : undefined;
      managed.activeFallback = {
        originalModel,
        ...(originalThinkingLevel ? { originalThinkingLevel } : {}),
        role: role ?? fromRef,
        switchedAt: now,
        holdUntil: Math.max(
          now + holdMs,
          health?.until ?? 0,
          parseErrorResetAt(errorMessage, now) ?? 0,
        ),
        hadHealthEntry: health !== undefined,
      };
    }

    managed.status = "running";
    managed.lastError = undefined;
    const fallbackEvent: SessionRuntimeEventPayload = {
      sessionId: managed.id,
      event: { type: "model.fallback", from: fromRef, to: toRef, role: role ?? fromRef, reason: errorMessage },
    };
    this.kernel.events.emit(SESSION_EVENT_TOPIC, fallbackEvent);
    void this.getStore()
      ?.events.append({
        type: SESSION_EVENT_TOPIC,
        streamId: managed.id,
        payload: fallbackEvent,
      })
      .catch(ignoreError("events.append.modelFallback"));

    const continuationInput: UserInput = {
      text: `The previous turn failed on model ${fromRef} and has switched to backup model ${toRef}. Please continue from where you left off.`,
    };
    const fail = (cur: ManagedSession, err: unknown): void => {
      const msg = err instanceof Error ? err.message : String(err);
      cur.status = "error";
      cur.lastError = msg;
      this.notifyRootSessionErrorOnce(cur, msg);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(cur));
    };
    const dispatch = (attempt: number): void => {
      const current = this.sessions.get(managed.id);
      if (!current || current.status === "disposed" || current.manualAbort) {
        this.pendingFallbackResumes.delete(managed.id);
        return;
      }
      if ((current.activePrompt || current.contextHandoffInProgress) && attempt < 100) {
        // The failed turn or an active context handoff is still unwinding; resume once it has settled.
        setTimeout(() => dispatch(attempt + 1), 20).unref?.();
        return;
      }
      if (!current.activePrompt && !current.contextHandoffInProgress && current.status === "running") {
        current.status = "idle";
      }
      this.pendingFallbackResumes.delete(managed.id);
      try {
        const turn = this.beginPrompt(managed.id, continuationInput, {
          source: "system",
          noticeKind: "restart-resume",
          ...(originalRuntimeText ? { runtimeText: originalRuntimeText } : {}),
        });
        this.notifyAutoContinuation(managed.id, turn);
        void turn.catch((err: unknown) => {
          const cur = this.sessions.get(managed.id);
          if (cur && cur.status !== "disposed") fail(cur, err);
        });
      } catch (err: unknown) {
        fail(current, err);
      }
    };
    this.pendingFallbackResumes.add(managed.id);
    setTimeout(() => dispatch(0), 0).unref?.();
    return true;
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  private hasSessionAgents(managed: ManagedSession): boolean {
    if (managed.hasAgents) {
      return true;
    }
    if ((this.childSessionIdsByParent.get(managed.id)?.size ?? 0) > 0) {
      return true;
    }
    const agents = this.kernel.services.tryGet<AgentServiceLike>("agents");
    if (
      typeof agents?.listAgents === "function" &&
      agents.listAgents({ sessionId: managed.id }).length > 0
    ) {
      return true;
    }
    return false;
  }

  private shouldPersistSession(managed: ManagedSession): boolean {
    if (managed.status === "disposed") {
      return false;
    }
    return Boolean(
      managed.hasActivity ||
        managed.title ||
        managed.note ||
        managed.pinned ||
        managed.archived ||
        managed.status === "running" ||
        managed.status === "error" ||
        managed.checkpoints.length > 0 ||
        managed.parentSessionId ||
        managed.metadata?.isSubagent === true ||
        this.hasSessionAgents(managed),
    );
  }

  private readonly promptBlobKeyByContent = new Map<string, string>();
  private readonly persistedPromptBlobKeys = new Set<string>();
  private readonly persistedPrefixBlobKeys = new Set<string>();
  private readonly inFlightPrefixBlobWrites = new Map<string, Promise<void>>();

  /** Cleanup may have deleted shared blobs, so the next save has to write them again. */
  forgetPersistedBlobs(): void {
    this.persistedPromptBlobKeys.clear();
    this.persistedPrefixBlobKeys.clear();
  }

  private ensurePrefixSnapshotBlobStored(
    store: Store,
    snapshot: SessionPrefixSnapshot,
  ): string {
    const blobKey = prefixSnapshotBlobKey(snapshot);
    if (!this.persistedPrefixBlobKeys.has(blobKey)) {
      this.persistedPrefixBlobKeys.add(blobKey);
      const write = Promise.resolve(store.kv.set(blobKey, snapshot))
        .catch(ignoreError("kv.set.prefix_snapshot_blob"))
        .finally(() => {
          if (this.inFlightPrefixBlobWrites.get(blobKey) === write) {
            this.inFlightPrefixBlobWrites.delete(blobKey);
          }
        });
      this.inFlightPrefixBlobWrites.set(blobKey, write);
    }
    return blobKey;
  }

  private async ensurePrefixSnapshotBlobStoredAsync(
    store: Store,
    snapshot: SessionPrefixSnapshot,
  ): Promise<string> {
    const blobKey = prefixSnapshotBlobKey(snapshot);
    const inFlight = this.inFlightPrefixBlobWrites.get(blobKey);
    if (inFlight) {
      await inFlight;
      return blobKey;
    }
    if (!this.persistedPrefixBlobKeys.has(blobKey)) {
      this.persistedPrefixBlobKeys.add(blobKey);
      const write = Promise.resolve(store.kv.set(blobKey, snapshot))
        .catch(ignoreError("kv.set.prefix_snapshot_blob"))
        .finally(() => {
          if (this.inFlightPrefixBlobWrites.get(blobKey) === write) {
            this.inFlightPrefixBlobWrites.delete(blobKey);
          }
        });
      this.inFlightPrefixBlobWrites.set(blobKey, write);
      await write;
    }
    return blobKey;
  }

  private async ensurePrefixSnapshotLoaded(managed: ManagedSession): Promise<{
    readonly snapshot: SessionPrefixSnapshot | undefined;
    readonly missingBlob: boolean;
  }> {
    if (managed.prefixSnapshot) {
      return { snapshot: managed.prefixSnapshot, missingBlob: false };
    }
    const blobKey = managed.prefixSnapshotBlobKey;
    if (!blobKey) {
      return { snapshot: undefined, missingBlob: false };
    }
    const store = this.getStore();
    if (!store) {
      return { snapshot: undefined, missingBlob: true };
    }
    const fetched = await store.kv
      .get<unknown>(blobKey)
      .catch(() => undefined);
    if (isValidSessionPrefixSnapshot(fetched)) {
      managed.prefixSnapshot = fetched;
      this.persistedPrefixBlobKeys.add(blobKey);
      return { snapshot: fetched, missingBlob: false };
    }
    // Blob missing or corrupt: fall back gracefully to fresh resolution and log reason.
    logIgnoredError(
      "prefixSnapshot.blobMissing",
      new Error(
        `Prefix snapshot blob "${blobKey}" missing or corrupt for session "${managed.id}"; rebuilding from latest workspace context`,
      ),
    );
    managed.prefixSnapshotBlobKey = undefined;
    this.persistedPrefixBlobKeys.delete(blobKey);
    return { snapshot: undefined, missingBlob: true };
  }

  private async ensureCacheFingerprintLoaded(
    managed: ManagedSession,
  ): Promise<PromptCacheOutboundFingerprint | undefined> {
    if (managed.cacheFingerprintLoaded) {
      return managed.cacheFingerprint;
    }
    managed.cacheFingerprintLoaded = true;
    const store = this.getStore();
    if (!store) return managed.cacheFingerprint;
    const raw = await store.kv
      .get<PromptCacheOutboundFingerprint>(
        `${CACHE_FINGERPRINT_KV_PREFIX}${managed.id}`,
      )
      .catch(() => undefined);
    if (raw) {
      managed.cacheFingerprint = sanitizeCacheFingerprint(raw);
    }
    return managed.cacheFingerprint;
  }

  private recordCacheFingerprint(
    sessionId: string | undefined,
    fingerprint: PromptCacheOutboundFingerprint,
  ): void {
    if (!sessionId) return;
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.status === "disposed") return;
    const safe = sanitizeCacheFingerprint(fingerprint);
    if (!safe) return;
    managed.cacheFingerprint = safe;
    managed.cacheFingerprintLoaded = true;
    const store = this.getStore();
    if (store) {
      void store.kv
        .set(`${CACHE_FINGERPRINT_KV_PREFIX}${sessionId}`, safe)
        .catch(ignoreError("kv.set.cache_fp"));
    }
  }

  recordCacheInvalidation(
    sessionId: string | undefined,
    record: PromptCacheInvalidationRecord,
  ): void {
    if (!sessionId) return;
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.status === "disposed") return;
    const safe = sanitizeCacheInvalidationRecord(record);
    const store = this.getStore();
    const list = (managed.cacheInvalidations ??= []);
    list.push(safe);
    if (list.length > MAX_CACHE_INVALIDATION_RECORDS) {
      list.splice(0, list.length - MAX_CACHE_INVALIDATION_RECORDS);
    }
    if (managed.cacheInvalidationsLoaded || !store) {
      managed.cacheInvalidationsLoaded = true;
      if (store) {
        void store.kv
          .set(`${CACHE_INVALIDATION_KV_PREFIX}${sessionId}`, list)
          .catch(ignoreError("kv.set.cache_inv"));
      }
      return;
    }
    void store.kv
      .get<PromptCacheInvalidationRecord[]>(
        `${CACHE_INVALIDATION_KV_PREFIX}${sessionId}`,
      )
      .catch(() => undefined)
      .then((loaded) => {
        if (managed.status === "disposed") return;
        const base = Array.isArray(loaded)
          ? loaded.map(sanitizeCacheInvalidationRecord)
          : [];
        const buffered = managed.cacheInvalidations ?? [];
        const merged = [...base, ...buffered];
        if (merged.length > MAX_CACHE_INVALIDATION_RECORDS) {
          merged.splice(0, merged.length - MAX_CACHE_INVALIDATION_RECORDS);
        }
        managed.cacheInvalidations = merged;
        managed.cacheInvalidationsLoaded = true;
        return store.kv
          .set(`${CACHE_INVALIDATION_KV_PREFIX}${sessionId}`, merged)
          .catch(ignoreError("kv.set.cache_inv"));
      });
  }

  async getCacheInvalidations(
    sessionId: string,
    options?: {
      readonly limit?: number;
      readonly reason?: PromptCacheInvalidationReason;
    },
  ): Promise<{
    readonly sessionId: string;
    readonly total: number;
    readonly records: readonly PromptCacheInvalidationRecord[];
    readonly byReason: Readonly<Partial<Record<PromptCacheInvalidationReason, number>>>;
  }> {
    const managed = this.requireSession(sessionId);
    let records: PromptCacheInvalidationRecord[];
    if (managed.cacheInvalidationsLoaded) {
      records = managed.cacheInvalidations ?? [];
    } else {
      const store = this.getStore();
      const loaded = store
        ? await store.kv
            .get<PromptCacheInvalidationRecord[]>(
              `${CACHE_INVALIDATION_KV_PREFIX}${sessionId}`,
            )
            .catch(() => undefined)
        : undefined;
      const base = Array.isArray(loaded)
        ? loaded.map(sanitizeCacheInvalidationRecord)
        : [];
      const buffered = managed.cacheInvalidations ?? [];
      records = managed.cacheInvalidationsLoaded
        ? buffered
        : [...base, ...buffered];
      if (records.length > MAX_CACHE_INVALIDATION_RECORDS) {
        records.splice(0, records.length - MAX_CACHE_INVALIDATION_RECORDS);
      }
      managed.cacheInvalidations = records;
      managed.cacheInvalidationsLoaded = true;
    }
    const byReason: Partial<Record<PromptCacheInvalidationReason, number>> = {};
    for (const r of records) {
      byReason[r.reason] = (byReason[r.reason] ?? 0) + 1;
    }
    const filtered = options?.reason
      ? records.filter((r) => r.reason === options.reason)
      : records;
    const limit =
      typeof options?.limit === "number" &&
      Number.isFinite(options.limit) &&
      options.limit > 0
        ? Math.floor(options.limit)
        : undefined;
    const sliced = limit !== undefined ? filtered.slice(-limit) : filtered;
    return {
      sessionId,
      total: filtered.length,
      records: sliced,
      byReason,
    };
  }

  recordSmartShakeDecision(
    sessionId: string | undefined,
    record: SmartShakeDecisionRecord,
  ): void {
    if (!sessionId) return;
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.status === "disposed") return;
    const safe = sanitizeSmartShakeDecisionRecord(record);
    const store = this.getStore();
    const list = (managed.smartShakeDecisions ??= []);
    list.push(safe);
    if (list.length > MAX_SMART_SHAKE_DECISION_RECORDS) {
      list.splice(0, list.length - MAX_SMART_SHAKE_DECISION_RECORDS);
    }
    if (managed.smartShakeDecisionsLoaded || !store) {
      managed.smartShakeDecisionsLoaded = true;
      if (store) {
        void store.kv
          .set(`${SMART_SHAKE_DECISIONS_KV_PREFIX}${sessionId}`, list)
          .catch(ignoreError("kv.set.smart_shake_decisions"));
      }
      return;
    }
    void store.kv
      .get<SmartShakeDecisionRecord[]>(
        `${SMART_SHAKE_DECISIONS_KV_PREFIX}${sessionId}`,
      )
      .catch(() => undefined)
      .then((loaded) => {
        if (managed.status === "disposed") return;
        const base = Array.isArray(loaded)
          ? loaded.map(sanitizeSmartShakeDecisionRecord)
          : [];
        const buffered = managed.smartShakeDecisions ?? [];
        const merged = [...base, ...buffered];
        if (merged.length > MAX_SMART_SHAKE_DECISION_RECORDS) {
          merged.splice(0, merged.length - MAX_SMART_SHAKE_DECISION_RECORDS);
        }
        managed.smartShakeDecisions = merged;
        managed.smartShakeDecisionsLoaded = true;
        return store.kv
          .set(`${SMART_SHAKE_DECISIONS_KV_PREFIX}${sessionId}`, merged)
          .catch(ignoreError("kv.set.smart_shake_decisions"));
      });
  }

  async getContextShakeDecisions(
    sessionId: string,
    options?: {
      readonly limit?: number;
      readonly decision?: SmartShakeDecisionOutcome;
    },
  ): Promise<{
    readonly sessionId: string;
    readonly total: number;
    readonly records: readonly SmartShakeDecisionRecord[];
    readonly byDecision: Readonly<
      Partial<Record<SmartShakeDecisionOutcome, number>>
    >;
    readonly byReason: Readonly<Partial<Record<SmartShakeDecisionReason, number>>>;
  }> {
    const managed = this.requireSession(sessionId);
    let records: SmartShakeDecisionRecord[];
    if (managed.smartShakeDecisionsLoaded) {
      records = managed.smartShakeDecisions ?? [];
    } else {
      const store = this.getStore();
      const loaded = store
        ? await store.kv
            .get<SmartShakeDecisionRecord[]>(
              `${SMART_SHAKE_DECISIONS_KV_PREFIX}${sessionId}`,
            )
            .catch(() => undefined)
        : undefined;
      const base = Array.isArray(loaded)
        ? loaded.map(sanitizeSmartShakeDecisionRecord)
        : [];
      const buffered = managed.smartShakeDecisions ?? [];
      records = managed.smartShakeDecisionsLoaded
        ? buffered
        : [...base, ...buffered];
      if (records.length > MAX_SMART_SHAKE_DECISION_RECORDS) {
        records.splice(0, records.length - MAX_SMART_SHAKE_DECISION_RECORDS);
      }
      managed.smartShakeDecisions = records;
      managed.smartShakeDecisionsLoaded = true;
    }

    const byDecision: Partial<Record<SmartShakeDecisionOutcome, number>> = {};
    const byReason: Partial<Record<SmartShakeDecisionReason, number>> = {};
    for (const r of records) {
      byDecision[r.decision] = (byDecision[r.decision] ?? 0) + 1;
      byReason[r.reason] = (byReason[r.reason] ?? 0) + 1;
    }
    const filtered = options?.decision
      ? records.filter((r) => r.decision === options.decision)
      : records;
    const limit =
      typeof options?.limit === "number" &&
      Number.isFinite(options.limit) &&
      options.limit > 0
        ? Math.floor(options.limit)
        : undefined;
    const sliced = limit !== undefined ? filtered.slice(-limit) : filtered;
    return {
      sessionId,
      total: filtered.length,
      records: sliced,
      byDecision,
      byReason,
    };
  }

  async replayContextShake(options?: {
    readonly sessionIds?: readonly string[];
    readonly limit?: number;
    readonly cutPercent?: number;
  }): Promise<ContextShakeReplaySummary> {
    const store = this.getStore();
    const limit =
      typeof options?.limit === "number" &&
      Number.isFinite(options.limit) &&
      options.limit > 0
        ? Math.min(200, Math.floor(options.limit))
        : 20;

    let targetSessions: ManagedSession[];
    if (options?.sessionIds && options.sessionIds.length > 0) {
      const seen = new Set<string>();
      targetSessions = [];
      for (const rawId of options.sessionIds) {
        const id = rawId.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const found = this.sessions.get(id);
        if (found && found.status !== "disposed") {
          targetSessions.push(found);
        }
      }
    } else {
      targetSessions = [...this.sessions.values()]
        .filter((s) => s.status !== "disposed")
        .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
        .slice(0, limit);
    }

    const replayInputs: ReplaySessionInput[] = [];
    for (const managed of targetSessions) {
      const events = store
        ? await store.events
            .read({ streamId: managed.id, type: SESSION_EVENT_TOPIC })
            .catch(() => [])
        : [];
      const samples: ReplayUsageSample[] = [];
      for (const ev of events) {
        const payload = ev.payload as
          | { readonly event?: RuntimeEvent }
          | undefined;
        const inner = payload?.event;
        if (!inner || inner.type !== "usage" || !inner.tokens) continue;
        const tokens = inner.tokens;
        const contextTokens = resolveContextTokens(tokens);
        samples.push({
          timestamp: ev.timestamp,
          inputTokens: Math.max(0, tokens.inputTokens ?? 0),
          outputTokens: Math.max(0, tokens.outputTokens ?? 0),
          cacheReadTokens: Math.max(0, tokens.cacheReadTokens ?? 0),
          cacheWriteTokens: Math.max(0, tokens.cacheWriteTokens ?? 0),
          contextTokens,
          ...(typeof inner.cost === "number" && Number.isFinite(inner.cost)
            ? { costUsd: inner.cost }
            : {}),
        });
      }
      if (samples.length === 0) continue;

      const provider = managed.model?.provider;
      const effectiveModelId =
        managed.servedModel &&
        managed.model?.id &&
        managed.servedModel.via === managed.model.id
          ? managed.servedModel.id
          : managed.model?.id;
      const prices = await this.resolveModelReplayPrices(
        provider,
        effectiveModelId,
      );
      const fp = await this.ensureCacheFingerprintLoaded(managed);
      replayInputs.push({
        sessionId: managed.id,
        ...(provider ? { provider } : {}),
        ...(effectiveModelId ? { model: effectiveModelId } : {}),
        ...(fp?.retention ? { retention: fp.retention } : {}),
        ...(prices ? { prices } : {}),
        samples,
      });
    }

    return simulateContextShakeReplay(replayInputs, {
      ...(options?.cutPercent !== undefined
        ? { cutPercent: options.cutPercent }
        : {}),
    });
  }

  private async resolveProviderBaseUrl(
    providerId: string | undefined,
  ): Promise<string | undefined> {
    const trimmed = providerId?.trim();
    if (!trimmed) return undefined;
    const modelSvc = this.getModelService();
    if (!modelSvc?.listProviders) return undefined;
    try {
      const providers = await modelSvc.listProviders();
      const hit = providers.find((p) => p.id === trimmed);
      return hit?.baseUrl;
    } catch {
      return undefined;
    }
  }

  private async lookupModelInfo(
    provider: string | undefined,
    modelId: string | undefined,
  ): Promise<ModelInfo | undefined> {
    const targetId = modelId?.trim();
    if (!targetId) return undefined;
    const modelSvc = this.getModelService();
    if (!modelSvc?.listModels) return undefined;
    const trimmedProvider = provider?.trim();
    try {
      const models = await modelSvc.listModels(
        trimmedProvider ? { provider: trimmedProvider } : undefined,
      );
      const direct = models.find((m) => m.id === targetId);
      if (direct) return direct;
      // Handle `provider/modelId` servedModel format when provider matches.
      if (targetId.includes("/")) {
        const slash = targetId.indexOf("/");
        const servedProvider = targetId.slice(0, slash);
        const bareId = targetId.slice(slash + 1);
        const inSameList = models.find(
          (m) =>
            m.id === bareId && (!m.provider || m.provider === servedProvider),
        );
        if (inSameList) return inSameList;
        if (servedProvider && servedProvider !== trimmedProvider) {
          const servedModels = await modelSvc.listModels({
            provider: servedProvider,
          });
          return servedModels.find((m) => m.id === bareId || m.id === targetId);
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async resolveModelCachePrices(
    provider: string | undefined,
    modelId: string | undefined,
  ): Promise<SmartShakePrices | undefined> {
    const info = await this.lookupModelInfo(provider, modelId);
    if (!info?.cost) return undefined;
    const cacheRead = info.cost.cacheRead;
    const cacheWrite = info.cost.cacheWrite;
    const hasRead =
      typeof cacheRead === "number" && Number.isFinite(cacheRead) && cacheRead > 0;
    const hasWrite =
      typeof cacheWrite === "number" &&
      Number.isFinite(cacheWrite) &&
      cacheWrite > 0;
    if (!hasRead && !hasWrite) return undefined;
    return {
      ...(hasRead ? { cacheReadPerMTok: cacheRead } : {}),
      ...(hasWrite ? { cacheWritePerMTok: cacheWrite } : {}),
    };
  }

  private async resolveModelReplayPrices(
    provider: string | undefined,
    modelId: string | undefined,
  ): Promise<ReplayModelPrices | undefined> {
    const info = await this.lookupModelInfo(provider, modelId);
    if (!info?.cost) return undefined;
    const { input, output, cacheRead, cacheWrite } = info.cost;
    const hasAny =
      (typeof input === "number" && Number.isFinite(input) && input > 0) ||
      (typeof output === "number" && Number.isFinite(output) && output > 0) ||
      (typeof cacheRead === "number" &&
        Number.isFinite(cacheRead) &&
        cacheRead > 0) ||
      (typeof cacheWrite === "number" &&
        Number.isFinite(cacheWrite) &&
        cacheWrite > 0);
    if (!hasAny) return undefined;
    return {
      ...(typeof input === "number" && Number.isFinite(input)
        ? { inputPerMTok: input }
        : {}),
      ...(typeof output === "number" && Number.isFinite(output)
        ? { outputPerMTok: output }
        : {}),
      ...(typeof cacheRead === "number" && Number.isFinite(cacheRead)
        ? { cacheReadPerMTok: cacheRead }
        : {}),
      ...(typeof cacheWrite === "number" && Number.isFinite(cacheWrite)
        ? { cacheWritePerMTok: cacheWrite }
        : {}),
    };
  }

  private async maybeSmartShakeBeforeSend(
    managed: ManagedSession,
    turnIndex: number,
    pendingPrefixReset: ExpectedPrefixResetReason | undefined,
  ): Promise<void> {
    const compCfg = this.getCompactionConfig(managed.cwd);
    const mode = compCfg.smartShake.mode;
    if (mode === "off") return;

    const contextTokens = managed.lastObservedContextTokens ?? 0;
    if (contextTokens <= 0) return;

    if (contextTokens > MIN_CONTEXT_TOKENS) {
      const caps = this.getRuntimeCapabilities(managed.runtimeId);
      if (!caps.contextShake) return;
      if (!managed.runtimeSession || typeof managed.runtimeSession.shake !== "function") {
        return;
      }
    }

    const fp = await this.ensureCacheFingerprintLoaded(managed);
    const provider = managed.model?.provider;
    const requestedModelId = managed.model?.id;
    const servedModelId =
      managed.servedModel &&
      requestedModelId &&
      managed.servedModel.via === requestedModelId
        ? managed.servedModel.id
        : undefined;
    const effectiveModelId = servedModelId ?? requestedModelId;

    let currentPrivacyPolicyHash: string | undefined;
    const privacy = this.kernel.services.tryGet<OutboundPrivacyFilter>("privacy");
    if (privacy?.policyFingerprint && provider && requestedModelId) {
      try {
        const baseUrl = await this.resolveProviderBaseUrl(provider);
        currentPrivacyPolicyHash = privacy.policyFingerprint({
          providerId: provider,
          modelId: requestedModelId,
          ...(baseUrl ? { baseUrl } : {}),
        });
      } catch {
        currentPrivacyPolicyHash = undefined;
      }
    }

    const cache = classifyPromptCacheState({
      fingerprint: fp,
      provider,
      model: requestedModelId,
      pendingPrefixReset,
      currentPrivacyPolicyHash,
      now: Date.now(),
    });

    const cooldownRemainingTurns =
      managed.lastSmartShakeTurnIndex !== undefined
        ? Math.max(
            0,
            SMART_SHAKE_COOLDOWN_TURNS -
              (turnIndex - managed.lastSmartShakeTurnIndex),
          )
        : 0;

    // Avoid calling runtime preview when obvious skip gates already apply.
    if (contextTokens <= MIN_CONTEXT_TOKENS) {
      const skipped = decideSmartShake({
        mode,
        contextTokens,
        freedTokensEstimate: 0,
        cacheState: cache.state,
        cacheReason: cache.reason,
        historyRequestCounts: managed.recentTurnModelRequestCounts,
        cooldownRemainingTurns,
      });
      if (skipped.shouldRecord && skipped.reason) {
        this.recordSmartShakeDecision(managed.id, {
          timestamp: Date.now(),
          mode,
          decision: "skipped",
          wouldShake: false,
          executed: false,
          reason: skipped.reason,
          cacheState: cache.state,
          cacheReason: cache.reason,
          ...(provider ? { provider } : {}),
          ...(requestedModelId ? { model: requestedModelId } : {}),
          ...(servedModelId ? { servedModel: servedModelId } : {}),
          contextTokens,
          freedTokensEstimate: 0,
          expectedRemainingRequests: skipped.expectedRemainingRequests,
          cooldownRemainingTurns,
        });
      }
      return;
    }

    if (cooldownRemainingTurns > 0) {
      this.recordSmartShakeDecision(managed.id, {
        timestamp: Date.now(),
        mode,
        decision: "skipped",
        wouldShake: false,
        executed: false,
        reason: "cooldown",
        cacheState: cache.state,
        cacheReason: cache.reason,
        ...(provider ? { provider } : {}),
        ...(requestedModelId ? { model: requestedModelId } : {}),
        ...(servedModelId ? { servedModel: servedModelId } : {}),
        contextTokens,
        freedTokensEstimate: 0,
        cooldownRemainingTurns,
      });
      return;
    }

    const runtimeSession = managed.runtimeSession;
    if (!runtimeSession || typeof runtimeSession.shake !== "function") return;

    let freedTokensEstimate = 0;
    try {
      const previewRes = await runtimeSession.shake({
        target: "all",
        minResultChars: compCfg.shake.minResultChars,
        keepRecentTurns: compCfg.shake.keepRecentTurns,
        preview: true,
      });
      freedTokensEstimate = Math.max(0, previewRes.freedTokens ?? 0);
    } catch (err) {
      logIgnoredError("smartShake.preview", err);
      return;
    }

    const prices = await this.resolveModelCachePrices(provider, effectiveModelId);
    const decision = decideSmartShake({
      mode,
      contextTokens,
      freedTokensEstimate,
      cacheState: cache.state,
      cacheReason: cache.reason,
      prices,
      historyRequestCounts: managed.recentTurnModelRequestCounts,
      cooldownRemainingTurns,
    });
    if (!decision.shouldRecord || !decision.reason) return;

    if (decision.wouldShake && mode === "enabled") {
      try {
        const actual = await this.shakeSession(managed.id, {
          target: "all",
          automatic: true,
        });
        managed.lastObservedContextTokens = Math.max(
          0,
          contextTokens - actual.freedTokens,
        );
        managed.lastSmartShakeTurnIndex = turnIndex;
        this.recordSmartShakeDecision(managed.id, {
          timestamp: Date.now(),
          mode,
          decision: "shaken",
          wouldShake: true,
          executed: true,
          reason: decision.reason,
          cacheState: cache.state,
          cacheReason: cache.reason,
          ...(provider ? { provider } : {}),
          ...(requestedModelId ? { model: requestedModelId } : {}),
          ...(servedModelId ? { servedModel: servedModelId } : {}),
          contextTokens,
          freedTokensEstimate,
          freedTokensActual: actual.freedTokens,
          expectedRemainingRequests: decision.expectedRemainingRequests,
          ...(decision.prices?.cacheReadPerMTok !== undefined
            ? { cacheReadPerMTok: decision.prices.cacheReadPerMTok }
            : {}),
          ...(decision.prices?.cacheWritePerMTok !== undefined
            ? { cacheWritePerMTok: decision.prices.cacheWritePerMTok }
            : {}),
          ...(decision.estimatedCostUsd !== undefined
            ? { estimatedCostUsd: decision.estimatedCostUsd }
            : {}),
          ...(decision.estimatedBenefitUsd !== undefined
            ? { estimatedBenefitUsd: decision.estimatedBenefitUsd }
            : {}),
          ...(decision.netUsd !== undefined ? { netUsd: decision.netUsd } : {}),
          cooldownRemainingTurns,
        });
      } catch (err) {
        logIgnoredError("smartShake.execute", err);
      }
      return;
    }

    this.recordSmartShakeDecision(managed.id, {
      timestamp: Date.now(),
      mode,
      decision: decision.wouldShake ? "would_shake" : "skipped",
      wouldShake: decision.wouldShake,
      executed: false,
      reason: decision.reason,
      cacheState: cache.state,
      cacheReason: cache.reason,
      ...(provider ? { provider } : {}),
      ...(requestedModelId ? { model: requestedModelId } : {}),
      ...(servedModelId ? { servedModel: servedModelId } : {}),
      contextTokens,
      freedTokensEstimate,
      expectedRemainingRequests: decision.expectedRemainingRequests,
      ...(decision.prices?.cacheReadPerMTok !== undefined
        ? { cacheReadPerMTok: decision.prices.cacheReadPerMTok }
        : {}),
      ...(decision.prices?.cacheWritePerMTok !== undefined
        ? { cacheWritePerMTok: decision.prices.cacheWritePerMTok }
        : {}),
      ...(decision.estimatedCostUsd !== undefined
        ? { estimatedCostUsd: decision.estimatedCostUsd }
        : {}),
      ...(decision.estimatedBenefitUsd !== undefined
        ? { estimatedBenefitUsd: decision.estimatedBenefitUsd }
        : {}),
      ...(decision.netUsd !== undefined ? { netUsd: decision.netUsd } : {}),
      cooldownRemainingTurns,
    });
  }

  private hasInMemoryPrefixBlobReference(
    blobKey: string,
    excludeSessionId?: string,
  ): boolean {
    for (const other of this.sessions.values()) {
      if (
        (excludeSessionId !== undefined && other.id === excludeSessionId) ||
        other.status === "disposed"
      ) {
        continue;
      }
      // Archived child sessions omit `prefixSnapshotBlobKey` from persistence and never resume.
      if (other.archived && other.parentSessionId) {
        continue;
      }
      const otherKey =
        other.prefixSnapshotBlobKey ??
        (other.prefixSnapshot
          ? prefixSnapshotBlobKey(other.prefixSnapshot)
          : undefined);
      if (otherKey === blobKey) {
        return true;
      }
    }
    return false;
  }

  /**
   * Safely deletes an unreferenced `prefix_snapshot_blob:<sha256>` key after confirming:
   * 1) No live or archived in-memory session references it;
   * 2) No persisted `session:*` summary in `store.kv` (including unhydrated or archived sessions)
   *    references it (fail-closed if KV scan errors);
   * 3) Re-checking in-memory references right before deletion against concurrent session creation.
   */
  private async pruneOrphanPrefixSnapshotBlob(
    store: Store,
    blobKey: string | undefined,
    excludeSessionId?: string,
  ): Promise<void> {
    if (!blobKey) return;
    if (this.hasInMemoryPrefixBlobReference(blobKey, excludeSessionId)) {
      return;
    }
    try {
      const excludedKvKey =
        excludeSessionId !== undefined
          ? `${SESSION_KV_PREFIX}${excludeSessionId}`
          : undefined;
      if (store.kv.listEntries) {
        const persisted =
          await store.kv.listEntries<PersistedSessionSummary>(SESSION_KV_PREFIX);
        for (const entry of persisted) {
          if (excludedKvKey && entry.key === excludedKvKey) continue;
          if (entry.value?.prefixSnapshotBlobKey === blobKey) {
            return;
          }
        }
      } else {
        const keys = await store.kv.list(SESSION_KV_PREFIX);
        for (const key of keys) {
          if (excludedKvKey && key === excludedKvKey) continue;
          const summary = await store.kv.get<PersistedSessionSummary>(key);
          if (summary?.prefixSnapshotBlobKey === blobKey) {
            return;
          }
        }
      }
    } catch (err: unknown) {
      // Fail-closed: never delete a shared content-addressed blob if reference scan failed.
      logIgnoredError("prefixSnapshot.pruneRefScan", err);
      return;
    }
    if (this.hasInMemoryPrefixBlobReference(blobKey, excludeSessionId)) {
      return;
    }
    this.persistedPrefixBlobKeys.delete(blobKey);
    await store.kv
      .delete(blobKey)
      .catch(ignoreError("prefixSnapshot.blobDelete"));
  }

  private async drainRetiredPrefixSnapshotBlobs(
    store: Store,
    managed: ManagedSession,
  ): Promise<void> {
    const retired = managed.retiredPrefixSnapshotBlobKeys;
    if (!retired || retired.size === 0) return;
    const currentKey =
      managed.archived && managed.parentSessionId
        ? undefined
        : (managed.prefixSnapshotBlobKey ??
          (managed.prefixSnapshot
            ? prefixSnapshotBlobKey(managed.prefixSnapshot)
            : undefined));
    const candidates = [...retired].filter((k) => k !== currentKey);
    retired.clear();
    for (const oldKey of candidates) {
      await this.pruneOrphanPrefixSnapshotBlob(store, oldKey);
    }
  }

  private setSessionPrefixSnapshot(
    managed: ManagedSession,
    snapshot: SessionPrefixSnapshot,
  ): void {
    const previousKey =
      managed.prefixSnapshotBlobKey ??
      (managed.prefixSnapshot
        ? prefixSnapshotBlobKey(managed.prefixSnapshot)
        : undefined);
    managed.prefixSnapshot = snapshot;
    const store = this.getStore();
    const nextKey = store
      ? this.ensurePrefixSnapshotBlobStored(store, snapshot)
      : prefixSnapshotBlobKey(snapshot);
    managed.prefixSnapshotBlobKey = nextKey;
    if (previousKey && previousKey !== nextKey) {
      (managed.retiredPrefixSnapshotBlobKeys ??= new Set()).add(previousKey);
    }
    managed.retiredPrefixSnapshotBlobKeys?.delete(nextKey);
  }

  private buildCacheTelemetryCallbacks(
    getCanonicalSessionId: () => string | undefined,
  ): Pick<SessionOptions, "onCacheFingerprint" | "onCacheInvalidation"> {
    return {
      onCacheFingerprint: (fp) => {
        this.recordCacheFingerprint(getCanonicalSessionId(), fp);
      },
      onCacheInvalidation: (rec) => {
        this.recordCacheInvalidation(getCanonicalSessionId(), rec);
      },
    };
  }

  private ensurePromptBlobStored(store: Store, systemPrompt: string): string {
    let blobKey = this.promptBlobKeyByContent.get(systemPrompt);
    if (!blobKey) {
      const hash = createHash("sha256").update(systemPrompt).digest("hex");
      blobKey = `${PROMPT_BLOB_KV_PREFIX}${hash}`;
      if (this.promptBlobKeyByContent.size >= 256) {
        const oldest = this.promptBlobKeyByContent.keys().next().value;
        if (oldest !== undefined) {
          this.promptBlobKeyByContent.delete(oldest);
        }
      }
      this.promptBlobKeyByContent.set(systemPrompt, blobKey);
    }
    if (!this.persistedPromptBlobKeys.has(blobKey)) {
      this.persistedPromptBlobKeys.add(blobKey);
      void store.kv.set(blobKey, systemPrompt).catch(ignoreError("kv.set.prompt_blob"));
    }
    return blobKey;
  }

  private async ensureSystemPromptLoaded(
    managed: ManagedSession,
  ): Promise<string | undefined> {
    if (typeof managed.systemPrompt === "string") {
      return managed.systemPrompt;
    }
    const blobKey = managed.systemPromptBlobKey;
    if (!blobKey) return undefined;
    const store = this.getStore();
    if (!store) return undefined;
    const fetched = await store.kv
      .get<string>(blobKey)
      .catch(() => undefined);
    if (typeof fetched === "string") {
      managed.systemPrompt = fetched;
      this.persistedPromptBlobKeys.add(blobKey);
      this.promptBlobKeyByContent.set(fetched, blobKey);
      return fetched;
    }
    return undefined;
  }

  private readonly dirtySessionPersistIds = new Set<string>();
  private dirtySessionPersistTimer?: ReturnType<typeof setTimeout>;
  private readonly persistDebounceEnabled: boolean;

  private flushDirtySessionSummaries(): void {
    if (this.dirtySessionPersistTimer) {
      clearTimeout(this.dirtySessionPersistTimer);
      this.dirtySessionPersistTimer = undefined;
    }
    if (this.dirtySessionPersistIds.size === 0) return;
    const store = this.getStore();
    if (!store) {
      this.dirtySessionPersistIds.clear();
      return;
    }
    const ids = [...this.dirtySessionPersistIds];
    this.dirtySessionPersistIds.clear();
    for (const id of ids) {
      const managed = this.sessions.get(id);
      if (!managed || managed.status === "disposed") continue;
      if (!this.shouldPersistSession(managed)) {
        void store.kv
          .delete(`${SESSION_KV_PREFIX}${managed.id}`)
          .catch(ignoreError("kv.delete.session"));
        continue;
      }
      void store.kv
        .set(`${SESSION_KV_PREFIX}${managed.id}`, this.buildPersistedSummary(managed, store))
        .then(() => this.drainRetiredPrefixSnapshotBlobs(store, managed))
        .catch(ignoreError("kv.set.session"));
    }
  }

  private async flushDirtySessionSummariesAsync(): Promise<void> {
    if (this.dirtySessionPersistTimer) {
      clearTimeout(this.dirtySessionPersistTimer);
      this.dirtySessionPersistTimer = undefined;
    }
    if (this.dirtySessionPersistIds.size === 0) return;
    const ids = [...this.dirtySessionPersistIds];
    this.dirtySessionPersistIds.clear();
    for (const id of ids) {
      const managed = this.sessions.get(id);
      if (!managed || managed.status === "disposed") continue;
      await this.persistSessionSummaryAsync(managed);
    }
  }

  /**
   * Durably persists `sessionId` and every ancestor in its `parentSessionId`
   * chain, bypassing the running-session debounce window and awaiting prompt /
   * prefix-snapshot blobs. Used before recording queued/running teammates so
   * an abrupt SIGKILL never leaves an agent row without its session summaries.
   */
  async persistSessionChain(
    sessionId: string,
    options?: { readonly markHasAgents?: boolean },
  ): Promise<void> {
    const chain: ManagedSession[] = [];
    const visited = new Set<string>();
    let curId: string | undefined = sessionId;
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const managed = this.sessions.get(curId);
      if (!managed || managed.status === "disposed") break;
      chain.push(managed);
      curId = managed.parentSessionId;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const managed = chain[i]!;
      if (options?.markHasAgents || i > 0) {
        managed.hasAgents = true;
      }
      await this.persistSessionSummaryAsync(managed);
    }
  }

  private buildPersistedSummary(
    managed: ManagedSession,
    store?: Store,
  ): PersistedSessionSummary {
    const keepPrompt =
      managed.systemPrompt !== undefined &&
      managed.systemPrompt.length > 0 &&
      !(managed.archived && managed.parentSessionId);
    const keepLazyBlobKey =
      !keepPrompt &&
      typeof managed.systemPromptBlobKey === "string" &&
      managed.systemPromptBlobKey.length > 0 &&
      !(managed.archived && managed.parentSessionId);
    const useBlob = Boolean(keepPrompt && store && managed.systemPrompt!.length >= 256);
    const planModeSvc = managed.parentSessionId
      ? undefined
      : this.kernel.services.tryGet<{
          getState?(sessionId: string): PlanState;
        }>("planMode");
    const planState = managed.parentSessionId
      ? undefined
      : (planModeSvc?.getState?.(managed.id) ?? "off");
    return {
      id: managed.id,
      runtimeId: managed.runtimeId,
      ...(managed.runtimeSessionId && managed.runtimeSessionId !== managed.id
        ? { runtimeSessionId: managed.runtimeSessionId }
        : {}),
      cwd: managed.cwd,
      ...(managed.projectCwd !== managed.cwd
        ? { projectCwd: managed.projectCwd }
        : {}),
      ...(managed.worktree ? { worktree: managed.worktree } : {}),
      ...(managed.worktreeRetained
        ? { worktreeRetained: managed.worktreeRetained }
        : {}),
      status: managed.status,
      ...(managed.model ? { model: managed.model } : {}),
      modelSource: managed.modelSource,
      ...(managed.routedFromModel
        ? { routedFromModel: managed.routedFromModel }
        : {}),
      ...(managed.servedModel &&
      managed.model &&
      managed.servedModel.via === managed.model.id
        ? { servedModel: managed.servedModel }
        : {}),
      ...(managed.leadRouting ? { leadRouting: managed.leadRouting } : {}),
      ...(managed.leadGoverned ? { leadGoverned: true } : {}),
      ...(managed.thinkingLevel
        ? { thinkingLevel: managed.thinkingLevel }
        : {}),
      thinkingSource: managed.thinkingSource,
      permissionMode: managed.permissionMode,
      permissionSource: managed.permissionSource,
      createdAt: managed.createdAt,
      ...(managed.lastError !== undefined
        ? { lastError: managed.lastError }
        : {}),
      ...(managed.interrupted ? { interrupted: true } : {}),
      ...(managed.interruptReason
        ? { interruptReason: managed.interruptReason }
        : {}),
      ...(managed.interruptReason === "user" && managed.interruptedBy
        ? { interruptedBy: managed.interruptedBy }
        : {}),
      activity: managed.activity,
      ...(managed.outcome ? { outcome: managed.outcome } : {}),
      ...(managed.delivery ? { delivery: managed.delivery } : {}),
      ...(managed.deliveryRequires
        ? { deliveryRequires: managed.deliveryRequires }
        : {}),
      ...(managed.recap ? { recap: managed.recap } : {}),
      ...(managed.promptSuggestion
        ? { promptSuggestion: managed.promptSuggestion }
        : {}),
      ...(managed.note ? { note: managed.note } : {}),
      ...(managed.lastActiveAt !== undefined
        ? { lastActiveAt: managed.lastActiveAt }
        : {}),
      ...(managed.title !== undefined ? { title: managed.title } : {}),
      ...(managed.pinned ? { pinned: true } : {}),
      ...(managed.wroteFiles !== undefined
        ? { wroteFiles: managed.wroteFiles }
        : {}),
      ...(managed.sortOrder !== undefined
        ? { sortOrder: managed.sortOrder }
        : {}),
      ...(managed.archived
        ? {
            archived: true,
            ...(managed.archivedAt !== undefined
              ? { archivedAt: managed.archivedAt }
              : {}),
          }
        : {}),
      ...(managed.forkedFromTurn !== undefined
        ? { forkedFromTurn: managed.forkedFromTurn }
        : {}),
      ...(managed.parentSessionId
        ? { parentSessionId: managed.parentSessionId }
        : { planState }),
      ...(managed.metadata ? { metadata: managed.metadata } : {}),
      ...(keepPrompt
        ? useBlob
          ? {
              systemPromptBlobKey: this.ensurePromptBlobStored(
                store!,
                managed.systemPrompt!,
              ),
            }
          : { systemPrompt: managed.systemPrompt }
        : keepLazyBlobKey
          ? { systemPromptBlobKey: managed.systemPromptBlobKey }
          : {}),
      ...(!(managed.archived && managed.parentSessionId)
        ? managed.prefixSnapshot
          ? {
              prefixSnapshotBlobKey: store
                ? this.ensurePrefixSnapshotBlobStored(
                    store,
                    managed.prefixSnapshot,
                  )
                : (managed.prefixSnapshotBlobKey ??
                  prefixSnapshotBlobKey(managed.prefixSnapshot)),
            }
          : managed.prefixSnapshotBlobKey
            ? { prefixSnapshotBlobKey: managed.prefixSnapshotBlobKey }
            : {}
        : {}),
      ...(!(managed.archived && managed.parentSessionId) &&
      managed.prefixKnownState
        ? { prefixKnownState: managed.prefixKnownState }
        : {}),
      ...(!(managed.archived && managed.parentSessionId) &&
      managed.pendingPrefixSnapshotRefresh
        ? {
            pendingPrefixSnapshotRefresh:
              managed.pendingPrefixSnapshotRefresh,
          }
        : {}),
      ...(managed.queuedPrompts.length > 0
        ? { queuedPrompts: [...managed.queuedPrompts] }
        : {}),
      ...(() => {
        const acceptedPending = managed.pendingTurnAdditions?.filter(
          (e) =>
            e.accepted &&
            !e.settled &&
            !e.commitWhenIdle &&
            e.emitsConsumedEvent !== false,
        );
        if (!acceptedPending || acceptedPending.length === 0) return {};
        return {
          pendingTurnAdditions: acceptedPending.map((e) =>
            this.toQueuedPromptItem(e.messageId, e.input, e.options, e.createdAt),
          ),
        };
      })(),
      ...(managed.modelRole ? { modelRole: managed.modelRole } : {}),
      ...(managed.governedLeadCandidate
        ? { governedLeadCandidate: managed.governedLeadCandidate }
        : {}),
      ...(managed.freshRuntimeOnNextStart
        ? { freshRuntimeOnNextStart: true }
        : {}),
      ...(managed.movedFromCwd ? { movedFromCwd: managed.movedFromCwd } : {}),
      ...(managed.needsContextRebuild ? { needsContextRebuild: true } : {}),
      ...(managed.projectCwdExplicit ? { projectCwdExplicit: true } : {}),
      ...(managed.worktreeInstructionSent
        ? { worktreeInstructionSent: true }
        : {}),
      ...(managed.opaqueWriteResolutions && managed.opaqueWriteResolutions.size > 0
        ? { opaqueWriteResolutions: Object.fromEntries(managed.opaqueWriteResolutions) }
        : {}),
    };
  }

  private persistSessionSummary(managed: ManagedSession): void {
    const store = this.getStore();
    if (!store || managed.status === "disposed") {
      this.dirtySessionPersistIds.delete(managed.id);
      return;
    }
    if (!this.shouldPersistSession(managed)) {
      this.dirtySessionPersistIds.delete(managed.id);
      void store.kv
        .delete(`${SESSION_KV_PREFIX}${managed.id}`)
        .catch(ignoreError("kv.delete.session"));
      return;
    }
    // Coalesce high-frequency mid-turn writes into a 300ms dirty-set batch while running;
    // idle/error/archived/stopped transitions persist immediately for durability & test determinism.
    if (this.persistDebounceEnabled && managed.status === "running") {
      this.dirtySessionPersistIds.add(managed.id);
      if (!this.dirtySessionPersistTimer) {
        this.dirtySessionPersistTimer = setTimeout(() => {
          this.flushDirtySessionSummaries();
        }, 300);
        if (typeof this.dirtySessionPersistTimer.unref === "function") {
          this.dirtySessionPersistTimer.unref();
        }
      }
      return;
    }
    this.dirtySessionPersistIds.delete(managed.id);
    void store.kv
      .set(`${SESSION_KV_PREFIX}${managed.id}`, this.buildPersistedSummary(managed, store))
      .then(() => this.drainRetiredPrefixSnapshotBlobs(store, managed))
      .catch(ignoreError("kv.set.session"));
  }

  private async persistSessionSummaryAsync(managed: ManagedSession): Promise<void> {
    this.dirtySessionPersistIds.delete(managed.id);
    const store = this.getStore();
    if (!store || managed.status === "disposed") {
      return;
    }
    if (!this.shouldPersistSession(managed)) {
      await store.kv
        .delete(`${SESSION_KV_PREFIX}${managed.id}`)
        .catch(ignoreError("kv.delete.session"));
      return;
    }
    if (
      managed.systemPrompt !== undefined &&
      managed.systemPrompt.length >= 256 &&
      !(managed.archived && managed.parentSessionId)
    ) {
      const hash = createHash("sha256").update(managed.systemPrompt).digest("hex");
      const blobKey = `${PROMPT_BLOB_KV_PREFIX}${hash}`;
      if (!this.persistedPromptBlobKeys.has(blobKey)) {
        this.persistedPromptBlobKeys.add(blobKey);
        await store.kv.set(blobKey, managed.systemPrompt).catch(ignoreError("kv.set.prompt_blob"));
      }
      this.promptBlobKeyByContent.set(managed.systemPrompt, blobKey);
    }
    if (
      managed.prefixSnapshot &&
      !(managed.archived && managed.parentSessionId)
    ) {
      managed.prefixSnapshotBlobKey =
        await this.ensurePrefixSnapshotBlobStoredAsync(
          store,
          managed.prefixSnapshot,
        );
    }
    await store.kv
      .set(`${SESSION_KV_PREFIX}${managed.id}`, this.buildPersistedSummary(managed, store))
      .then(() => this.drainRetiredPrefixSnapshotBlobs(store, managed))
      .catch(ignoreError("kv.set.session"));
  }

  /**
   * Re-registers pending `openDecision` asks for all hydrated non-archived
   * sessions whose persisted `needs_user`/`blocked` outcome still carries
   * `askId` and ≥2 options. Safe to call multiple times (idempotent).
   */
  restorePendingOutcomeDecisions(): number {
    let restored = 0;
    for (const managed of this.sessions.values()) {
      if (managed.archived || managed.status === "running" || !managed.outcome) {
        continue;
      }
      if (restoreOutcomeDecision(this.kernel, managed.id, managed.outcome, this)) {
        restored += 1;
      }
    }
    return restored;
  }

  /**
   * Restores persisted session summaries from the configured `Store` service
   * after a Core restart. Underlying runtime sessions are lazily re-attached
   * when the user interacts with a restored session.
   */
  async hydrateFromStore(): Promise<void> {
    const store = this.getStore();
    if (!store) {
      return;
    }
    let allKeys: readonly string[] = [];
    try {
      allKeys = await store.kv.list(SESSION_KV_PREFIX);
    } catch (err) {
      this.sessionHydrationFailed = true;
      throw err;
    }
    let entries: Array<{
      readonly key: string;
      readonly summary: PersistedSessionSummary | undefined;
    }>;
    if (store.kv.listEntries) {
      try {
        entries = (
          await store.kv.listEntries<PersistedSessionSummary>(SESSION_KV_PREFIX)
        ).map((e) => ({ key: e.key, summary: e.value }));
      } catch (err) {
        this.sessionHydrationFailed = true;
        throw err;
      }
      const parsedKeys = new Set(entries.map((e) => e.key));
      for (const k of allKeys) {
        if (!parsedKeys.has(k)) {
          this.sessionHydrationFailed = true;
          break;
        }
      }
    } else {
      entries = await Promise.all(
        allKeys.map(async (key) => {
          try {
            return {
              key,
              summary: await store.kv.get<PersistedSessionSummary>(key),
            };
          } catch {
            this.sessionHydrationFailed = true;
            return { key, summary: undefined };
          }
        }),
      );
    }
    for (const { summary } of entries) {
      if (!summary || typeof summary.id !== "string") {
        this.sessionHydrationFailed = true;
        break;
      }
    }
    const openTodoCounts = await this.readOpenTodoCounts(store);
    const agentRows = store.agents ? await store.agents.list() : [];
    const agentByChildSessionId = new Map<string, (typeof agentRows)[number]>();
    const agentParentSessionIds = new Set<string>();
    const agentReferencedSessionIds = new Set<string>();
    for (const rec of agentRows) {
      if (rec.parentSessionId) {
        agentParentSessionIds.add(rec.parentSessionId);
        agentReferencedSessionIds.add(rec.parentSessionId);
      }
      if (rec.childSessionId) {
        agentByChildSessionId.set(rec.childSessionId, rec);
        agentReferencedSessionIds.add(rec.childSessionId);
      }
    }
    const summaryById = new Map<string, PersistedSessionSummary>();
    for (const { summary } of entries) {
      if (summary && typeof summary.id === "string") {
        summaryById.set(summary.id, summary);
      }
    }
    for (const seedId of [...agentReferencedSessionIds]) {
      let cur = summaryById.get(seedId)?.parentSessionId;
      const visited = new Set<string>([seedId]);
      while (cur && !visited.has(cur)) {
        visited.add(cur);
        agentParentSessionIds.add(cur);
        agentReferencedSessionIds.add(cur);
        cur = summaryById.get(cur)?.parentSessionId;
      }
    }

    // Point-probe `events.read({ streamId, limit: 1 })` only for the handful of
    // untitled active draft sessions (and missing child summaries) instead of
    // scanning 240k+ rows via `SELECT DISTINCT stream_id FROM event_log` on startup.
    const hasStreamEvents = async (streamId: string): Promise<boolean> =>
      (
        await store.events.read({
          streamId,
          limit: 1,
        })
      ).length > 0;

    const loaded: Array<{
      readonly summary: PersistedSessionSummary;
      readonly hasActivity: boolean;
      readonly hasEvents: boolean;
      readonly hasAgents: boolean;
      readonly linkedAgent?: (typeof agentRows)[number];
    }> = [];
    for (const { key, summary } of entries) {
      if (!summary || typeof summary.id !== "string") {
        continue;
      }
      if (summary.status === "disposed") {
        await store.kv.delete(key);
        continue;
      }
      const retainedForAgents =
        agentReferencedSessionIds.has(summary.id) ||
        Boolean(summary.parentSessionId);
      let hasEvents = false;
      if (
        !summary.title &&
        !summary.note &&
        !summary.pinned &&
        !summary.archived &&
        summary.status !== "running" &&
        summary.status !== "error"
      ) {
        const streamHasEvents = await hasStreamEvents(summary.id);
        if (!streamHasEvents && !retainedForAgents) {
          await store.kv.delete(key);
          continue;
        }
        hasEvents = streamHasEvents;
      } else if (
        retainedForAgents &&
        !summary.title &&
        summary.status !== "running" &&
        summary.status !== "error"
      ) {
        hasEvents = await hasStreamEvents(summary.id);
      }
      const linkedAgent = agentByChildSessionId.get(summary.id);
      loaded.push({
        summary,
        hasEvents,
        hasActivity: Boolean(
          hasEvents ||
            summary.title ||
            summary.status === "running" ||
            summary.status === "error",
        ),
        hasAgents: agentParentSessionIds.has(summary.id),
        ...(linkedAgent ? { linkedAgent } : {}),
      });
    }

    const searchIndexAlreadyHydrated = Boolean(
      await store.kv.get<number>("meta:searchIndexHydratedAt"),
    );
    loaded.sort((a, b) => a.summary.createdAt - b.summary.createdAt);
    for (const { summary, hasActivity, hasEvents, hasAgents, linkedAgent } of loaded) {
      if (this.sessions.has(summary.id)) {
        continue;
      }
      const wasRunning = summary.status === "running";
      const now = Date.now();
      const interrupted = Boolean(wasRunning || summary.interrupted);
      const interruptReason: SessionInterruptReason | undefined =
        summary.interruptReason === "user"
          ? "user"
          : wasRunning
            ? "restart"
            : summary.interruptReason === "restart" ||
                summary.interruptReason === "system"
              ? summary.interruptReason
              : undefined;
      const interruptedBy =
        interruptReason === "user" ? parseInterruptedBy(summary.interruptedBy) : undefined;
      const initialActivity: SessionActivity =
        interrupted
          ? {
              state: "interrupted",
              since: now,
              lastEventAt: now,
              ...(interruptReason ? { detail: interruptReason } : {}),
            }
          : (summary.activity ?? {
              state: "idle",
              since: summary.createdAt,
              lastEventAt: summary.createdAt,
            });
      const inlineSystemPrompt =
        typeof summary.systemPrompt === "string" && summary.systemPrompt.length > 0
          ? summary.systemPrompt
          : undefined;
      const lazyPromptBlobKey =
        !inlineSystemPrompt &&
        typeof summary.systemPromptBlobKey === "string" &&
        summary.systemPromptBlobKey.length > 0
          ? summary.systemPromptBlobKey
          : undefined;
      if (lazyPromptBlobKey) {
        this.persistedPromptBlobKeys.add(lazyPromptBlobKey);
      }
      const lazyPrefixSnapshotBlobKey =
        typeof summary.prefixSnapshotBlobKey === "string" &&
        summary.prefixSnapshotBlobKey.length > 0
          ? summary.prefixSnapshotBlobKey
          : undefined;
      if (lazyPrefixSnapshotBlobKey) {
        this.persistedPrefixBlobKeys.add(lazyPrefixSnapshotBlobKey);
      }
      const worktreeRetained = readWorktreeRetained(summary.worktreeRetained);
      const managed: ManagedSession = {
        id: summary.id,
        runtimeId: summary.runtimeId,
        ...(typeof summary.runtimeSessionId === "string" &&
        summary.runtimeSessionId.length > 0
          ? { runtimeSessionId: summary.runtimeSessionId }
          : {}),
        ...(summary.freshRuntimeOnNextStart === true
          ? { freshRuntimeOnNextStart: true }
          : {}),
        ...(typeof summary.movedFromCwd === "string" &&
        summary.movedFromCwd.length > 0
          ? { movedFromCwd: summary.movedFromCwd }
          : {}),
        ...(summary.needsContextRebuild === true
          ? { needsContextRebuild: true }
          : {}),
        cwd: summary.cwd,
        projectCwd: summary.projectCwd ?? summary.cwd,
        ...(summary.projectCwdExplicit === true
          ? { projectCwdExplicit: true }
          : {}),
        ...(summary.worktree ? { worktree: summary.worktree } : {}),
        ...(worktreeRetained ? { worktreeRetained } : {}),
        ...(summary.worktreeInstructionSent === true ||
        summary.worktree?.path ||
        (hasActivity && summary.worktree?.enabled)
          ? { worktreeInstructionSent: true }
          : {}),
        ...(hasActivity ? { memoryContextInjected: true } : {}),
        createdAt: summary.createdAt,
        status: wasRunning ? "idle" : summary.status,
        ...(summary.model ? { model: summary.model } : {}),
        modelSource:
          summary.modelSource === "explicit" ? "explicit" : "auto",
        ...(summary.routedFromModel &&
        typeof summary.routedFromModel.id === "string" &&
        summary.routedFromModel.id
          ? { routedFromModel: summary.routedFromModel }
          : {}),
        ...(typeof summary.modelRole === "string" && summary.modelRole
          ? { modelRole: summary.modelRole }
          : {}),
        ...(summary.leadGoverned === true ? { leadGoverned: true } : {}),
        ...(typeof summary.governedLeadCandidate === "string" &&
        summary.governedLeadCandidate
          ? { governedLeadCandidate: summary.governedLeadCandidate }
          : {}),
        ...(summary.servedModel &&
        summary.model &&
        summary.servedModel.via === summary.model.id
          ? { servedModel: summary.servedModel }
          : {}),
        ...(summary.leadRouting ? { leadRouting: summary.leadRouting } : {}),
        ...(isValidThinkingLevel(summary.thinkingLevel)
          ? { thinkingLevel: summary.thinkingLevel }
          : {}),
        thinkingSource:
          summary.thinkingSource === "session" ? "session" : "settings",
        permissionMode: isValidPermissionMode(summary.permissionMode)
          ? summary.permissionMode
          : this.getDefaultPermissionMode(),
        permissionSource:
          summary.permissionSource === "session" ? "session" : "settings",
        lastError: wasRunning ? undefined : summary.lastError,
        ...(interrupted ? { interrupted: true } : {}),
        ...(interruptReason ? { interruptReason } : {}),
        ...(interruptedBy ? { interruptedBy } : {}),
        activity: initialActivity,
        ...(summary.outcome ? { outcome: summary.outcome } : {}),
        ...(summary.delivery ? { delivery: summary.delivery } : {}),
        ...(summary.deliveryRequires
          ? { deliveryRequires: summary.deliveryRequires }
          : {}),
        ...(summary.recap ? { recap: summary.recap } : {}),
        openTodos: openTodoCounts.get(summary.id),
        ...(summary.promptSuggestion
          ? { promptSuggestion: summary.promptSuggestion }
          : {}),
        ...(summary.note &&
        typeof summary.note.text === "string" &&
        summary.note.text.trim().length > 0
          ? { note: summary.note }
          : {}),
        lastActiveAt: summary.lastActiveAt ?? summary.activity?.lastEventAt ?? summary.createdAt,
        title: summary.title,
        hasActivity,
        ...(hasAgents ? { hasAgents: true } : {}),
        ...(linkedAgent && !hasCompleteAgentChildMetadata(linkedAgent.id, summary.metadata)
          ? { incompleteAgentChild: true }
          : {}),
        pinned: Boolean(summary.pinned),
        // Orders of unpinned sessions are leftovers from manual sorting.
        ...(summary.pinned &&
        !summary.parentSessionId &&
        typeof summary.sortOrder === "number" &&
        Number.isFinite(summary.sortOrder)
          ? { sortOrder: summary.sortOrder }
          : {}),
        archived: Boolean(summary.archived),
        archivedAt: summary.archivedAt,
        ...(summary.parentSessionId
          ? { parentSessionId: summary.parentSessionId }
          : {}),
        ...(summary.metadata ? { metadata: summary.metadata } : {}),
        ...(typeof summary.wroteFiles === "boolean"
          ? { wroteFiles: summary.wroteFiles }
          : {}),
        ...(summary.opaqueWriteResolutions &&
        typeof summary.opaqueWriteResolutions === "object"
          ? {
              opaqueWriteResolutions: new Map(
                Object.entries(summary.opaqueWriteResolutions).filter(
                  (entry): entry is [string, readonly string[]] =>
                    Array.isArray(entry[1]) &&
                    entry[1].every((value) => typeof value === "string"),
                ),
              ),
            }
          : {}),
        ...(inlineSystemPrompt ? { systemPrompt: inlineSystemPrompt } : {}),
        ...(lazyPromptBlobKey ? { systemPromptBlobKey: lazyPromptBlobKey } : {}),
        ...(lazyPrefixSnapshotBlobKey
          ? { prefixSnapshotBlobKey: lazyPrefixSnapshotBlobKey }
          : {}),
        ...(summary.prefixKnownState &&
        typeof summary.prefixKnownState === "object"
          ? { prefixKnownState: summary.prefixKnownState }
          : {}),
        ...(summary.pendingPrefixSnapshotRefresh
          ? {
              pendingPrefixSnapshotRefresh:
                summary.pendingPrefixSnapshotRefresh,
            }
          : {}),
        checkpointsLoaded: false,
        pendingApprovals: new Set(),
      pendingApprovalDetails: new Map(),
        pendingAsks: new Set(),
        queuedPrompts: (() => {
          const validQueued = Array.isArray(summary.queuedPrompts)
            ? summary.queuedPrompts.filter(
                (q): q is QueuedPromptItem =>
                  typeof q?.id === "string" && typeof q.text === "string",
              )
            : [];
          const validPending = Array.isArray(summary.pendingTurnAdditions)
            ? summary.pendingTurnAdditions.filter(
                (q): q is QueuedPromptItem =>
                  typeof q?.id === "string" && typeof q.text === "string",
              )
            : [];
          if (validPending.length === 0) return validQueued;
          const seenIds = new Set(validQueued.map((q) => q.id));
          return [
            ...validPending.filter((q) => !seenIds.has(q.id)),
            ...validQueued,
          ];
        })(),
        checkpoints: [],
      };
      this.registerManagedSession(managed);
      // Skip synchronous `statSync` cwd probing for archived sessions at startup;
      // unarchiving or resuming them calls `recoverMissingCwd` on demand.
      if (!managed.archived) {
        this.recoverMissingCwd(managed, { emit: false });
      }
      if (wasRunning) {
        const wasPersistedWaitingForUser =
          summary.activity?.state === "waiting_input" ||
          summary.activity?.state === "waiting_approval";
        const { wasWaitingForUser } =
          await this.reconcileInterruptedSessionEvents(store, managed.id);
        const blockedOnUserBeforeRestart =
          wasPersistedWaitingForUser || wasWaitingForUser;
        if (
          blockedOnUserBeforeRestart &&
          !managed.parentSessionId &&
          !managed.outcome &&
          this.getSessionExperienceConfig(managed.cwd).outcome.enabled
        ) {
          managed.outcome = {
            state: "needs_user",
            summary:
              summary.activity?.state === "waiting_approval"
                ? "等待审批操作"
                : "等待用户输入",
            source: "fallback",
            updatedAt: now,
          };
        }
        this.persistSessionSummary(managed);
        if (
          !managed.parentSessionId &&
          interruptReason === "restart" &&
          !blockedOnUserBeforeRestart
        ) {
          this.pendingAutoResumeIds.add(managed.id);
        }
      } else if (
        hasEvents &&
        linkedAgent &&
        (linkedAgent.status === "running" ||
          linkedAgent.status === "waiting_approval")
      ) {
        await this.reconcileInterruptedSessionEvents(store, managed.id);
      }
      if (!managed.archived && managed.status !== "running" && managed.outcome) {
        restoreOutcomeDecision(this.kernel, managed.id, managed.outcome, this);
      }
      if (!searchIndexAlreadyHydrated || wasRunning) {
        void this.syncSearchIndex(managed);
      }
    }
    if (!searchIndexAlreadyHydrated && loaded.length > 0) {
      void store.kv.set("meta:searchIndexHydratedAt", Date.now()).catch((err) => {
        logIgnoredError("searchIndex.markHydrated", err);
      });
    }

    // Backfill historical subagent child sessions whose KV summaries were
    // previously removed on idle expiration/termination while their agent
    // record and event transcript remain in SQLite. Backfilled entries lack
    // role/permission restriction metadata and are marked incomplete so their
    // transcripts stay readable without ever being resumed unsafely.
    if (agentRows.length > 0) {
      const sortedAgents = [...agentRows].sort(
        (a, b) => a.depth - b.depth || a.startedAt - b.startedAt,
      );
      for (const rec of sortedAgents) {
        if (!rec.childSessionId || this.sessions.has(rec.childSessionId)) {
          continue;
        }
        const parent = this.sessions.get(rec.parentSessionId);
        if (!parent) {
          continue;
        }
        const hasEvents = await hasStreamEvents(rec.childSessionId);
        const parsedModel: ModelRef | undefined = rec.model
          ? (() => {
              const slash = rec.model.indexOf("/");
              if (slash > 0 && slash < rec.model.length - 1) {
                return {
                  provider: rec.model.slice(0, slash),
                  id: rec.model.slice(slash + 1),
                };
              }
              return { id: rec.model };
            })()
          : undefined;
        const lastTs = rec.lastActivityAt || rec.endedAt || rec.startedAt;
        const managed: ManagedSession = {
          id: rec.childSessionId,
          runtimeId: parent.runtimeId,
          cwd: parent.cwd,
          projectCwd: parent.projectCwd,
          ...(hasEvents ? { memoryContextInjected: true } : {}),
          createdAt: rec.startedAt,
          status: rec.status === "failed" ? "error" : "idle",
          ...(parsedModel ? { model: parsedModel } : {}),
          modelSource: parsedModel ? "explicit" : "auto",
          ...(isValidThinkingLevel(rec.thinkingLevel)
            ? { thinkingLevel: rec.thinkingLevel }
            : {}),
          thinkingSource: "settings",
          permissionMode: parent.permissionMode,
          permissionSource: "settings",
          ...(rec.error ? { lastError: rec.error } : {}),
          activity: {
            state: "idle",
            since: rec.endedAt ?? lastTs,
            lastEventAt: lastTs,
          },
          lastActiveAt: lastTs,
          title: rec.name || rec.role,
          hasActivity: hasEvents,
          incompleteAgentChild: true,
          pinned: false,
          archived: parent.archived,
          ...(parent.archivedAt !== undefined
            ? { archivedAt: parent.archivedAt }
            : {}),
          parentSessionId: rec.parentSessionId,
          checkpointsLoaded: false,
          pendingApprovals: new Set(),
          pendingApprovalDetails: new Map(),
          pendingAsks: new Set(),
          queuedPrompts: [],
          checkpoints: [],
        };
        this.registerManagedSession(managed);
        this.persistSessionSummary(managed);
      }
    }
  }

  private isSecretaryDisabled(): boolean {
    const secretarySvc = this.kernel.services.tryGet<{ isEnabled?: () => boolean }>(
      "secretary",
    );
    return Boolean(
      secretarySvc &&
        typeof secretarySvc.isEnabled === "function" &&
        !secretarySvc.isEnabled(),
    );
  }

  /**
   * Returns `true` when `sessionId` is scheduled to be automatically resumed by
   * `triggerAutoResume()` on Core startup.
   */
  willAutoResume(sessionId: string): boolean {
    if (!this.pendingAutoResumeIds.has(sessionId)) {
      return false;
    }
    const managed = this.sessions.get(sessionId);
    if (
      !managed ||
      managed.status === "disposed" ||
      managed.status === "running" ||
      managed.interruptReason !== "restart"
    ) {
      return false;
    }
    if (managed.metadata?.role === "secretary" && this.isSecretaryDisabled()) {
      return false;
    }
    return this.getSessionExperienceConfig(managed.cwd).autoResume === true;
  }

  /**
   * Automatically resumes main sessions that were interrupted by an unexpected
   * Core/desktop restart when `session.autoResume` is enabled (E2).
   * Sessions manually aborted by the user (`interruptReason === "user"`) are never resumed.
   */
  triggerAutoResume(): readonly string[] {
    // Restored signals emit no change event, so sessions already due are checked here. The
    // delay lets the resumes and queued prompts below start first.
    for (const managed of this.sessions.values()) {
      if (!this.isAutoArchiveDue(managed)) continue;
      // The saved activity may still wait for agents that ended with the previous process.
      this.refreshActivity(managed, Date.now(), false);
      this.scheduleAutoArchiveCheck(managed);
    }
    // Prompts queued before the restart (e.g. during an upgrade drain) start now on
    // sessions that are not about to auto-resume; resumed ones dequeue after their turn.
    for (const managed of this.sessions.values()) {
      if (
        managed.status === "disposed" ||
        managed.status === "running" ||
        managed.queuedPrompts.length === 0 ||
        this.willAutoResume(managed.id)
      ) {
        continue;
      }
      if (managed.metadata?.role === "secretary" && this.isSecretaryDisabled()) {
        continue;
      }
      const next = managed.queuedPrompts.shift()!;
      this.emitQueueUpdated(managed);
      void this.runQueuedPrompt(managed.id, next);
    }
    if (this.pendingAutoResumeIds.size === 0) {
      return [];
    }
    const ids = [...this.pendingAutoResumeIds];
    this.pendingAutoResumeIds.clear();

    const agentSvc = this.kernel.services.tryGet<{
      consumeRestartRecoveryBrief?(parentSessionId: string): string | undefined;
    }>("agents");

    const resumed: string[] = [];
    for (const id of ids) {
      const managed = this.sessions.get(id);
      if (!managed) continue;
      if (managed.metadata?.role === "secretary" && this.isSecretaryDisabled()) {
        continue;
      }
      if (!this.getSessionExperienceConfig(managed.cwd).autoResume) {
        continue;
      }
      if (
        !managed ||
        managed.status === "disposed" ||
        managed.status === "running" ||
        managed.interruptReason !== "restart"
      ) {
        continue;
      }
      // A tripped auto-continue breaker survives restart until a human resets it.
      if (getAutoContinueGuard(this.kernel)?.check(id, "restart-resume").allow === false) {
        continue;
      }
      resumed.push(id);
      const recoveryBrief = agentSvc?.consumeRestartRecoveryBrief?.(id);
      this.startingQueuedPrompts.add(id);
      void this.continueSession(id, {
        noticeKind: "restart-resume",
        ...(recoveryBrief ? { promptSuffix: recoveryBrief } : {}),
      })
        .finally(() => this.startingQueuedPrompts.delete(id))
        .then((res) =>
          res?.turn?.catch((err: unknown) => {
            logIgnoredError("session.autoResume.turn", err);
            const t = createScopedTranslator(
              SESSION_LOCALE_CATALOGS,
              this.getConfigStore()?.read().language,
            );
            const errMsg = err instanceof Error ? err.message : String(err);
            this.kernel.services
              .tryGet<SessionNotificationSink>(NOTIFICATION_SERVICE_KEY)
              ?.recordEvent?.({
                source: "session",
                category: "session",
                level: "error",
                tone: "danger",
                title: t("notification.autoResumeTurnFailedTitle"),
                message: t("notification.autoResumeTurnFailedMessage", {
                  id,
                  error: errMsg.slice(0, 180),
                }),
                navigate: { kind: "session", sessionId: id },
                details: { sessionId: id, event: "restart_resume_turn_failed", error: errMsg.slice(0, 240) },
                read: false,
              });
          }),
        )
        .catch((err: unknown) => {
          logIgnoredError("session.autoResume", err);
          const t = createScopedTranslator(
            SESSION_LOCALE_CATALOGS,
            this.getConfigStore()?.read().language,
          );
          const errMsg = err instanceof Error ? err.message : String(err);
          this.kernel.services
            .tryGet<SessionNotificationSink>(NOTIFICATION_SERVICE_KEY)
            ?.recordEvent?.({
              source: "session",
              category: "session",
              level: "error",
              tone: "danger",
              title: t("notification.autoResumeFailedTitle"),
              message: t("notification.autoResumeFailedMessage", {
                id,
                error: errMsg.slice(0, 180),
              }),
              navigate: { kind: "session", sessionId: id },
              details: { sessionId: id, event: "restart_resume_failed", error: errMsg.slice(0, 240) },
              read: false,
            });
        });
    }
    if (resumed.length > 0) {
      const t = createScopedTranslator(
        SESSION_LOCALE_CATALOGS,
        this.getConfigStore()?.read().language,
      );
      this.kernel.services
        .tryGet<SessionNotificationSink>(NOTIFICATION_SERVICE_KEY)
        ?.recordEvent?.({
          source: "session",
          category: "runtime",
          level: "info",
          tone: "brand",
          title: t("notification.autoResumedTitle"),
          message: t("notification.autoResumedMessage", {
            count: resumed.length,
          }),
          ...(resumed.length === 1
            ? { navigate: { kind: "session", sessionId: resumed[0]! } }
            : {}),
          details: {
            event: "restart_auto_resume",
            count: resumed.length,
            sessionIds: resumed.slice(0, 20),
          },
          read: true,
        });
    }
    return resumed;
  }

  /**
   * Appends synthetic closing events (`tool.end` with interrupted sentinel and
   * `turn.end { reason: "interrupted" }`) when a session was still `"running"`
   * across an unexpected Core/app termination so history replay accurately
   * reflects the interrupted turn instead of pretending it completed cleanly.
   */
  private async reconcileInterruptedSessionEvents(
    store: Store,
    sessionId: string,
  ): Promise<{ readonly wasWaitingForUser: boolean }> {
    try {
      const tailRaw = await store.events.read({
        streamId: sessionId,
        order: "desc",
        limit: 400,
      });
      if (tailRaw.length === 0) {
        return { wasWaitingForUser: false };
      }
      let events: readonly StoredEvent[] = readChronologicalTail(tailRaw, 400);
      if (
        tailRaw.length >= 400 &&
        !events.some(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload | undefined)?.addedToTurn !== true,
        )
      ) {
        events = readChronologicalTail(await store.events.read({ streamId: sessionId }));
      }

      let lastPromptIdx = -1;
      for (let i = events.length - 1; i >= 0; i--) {
        if (
          events[i]?.type === SESSION_USER_PROMPT_TOPIC &&
          (events[i]?.payload as SessionUserPromptPayload | undefined)?.addedToTurn !== true
        ) {
          lastPromptIdx = i;
          break;
        }
      }
      const turnSlice =
        lastPromptIdx !== -1 ? events.slice(lastPromptIdx + 1) : events;

      const openTools = new Map<string, string>();
      const openApprovals = new Set<string>();
      let hasTurnEnd = false;
      for (const row of turnSlice) {
        if (row.type !== SESSION_EVENT_TOPIC) {
          continue;
        }
        const ev = (row.payload as SessionRuntimeEventPayload | undefined)?.event;
        if (!ev) {
          continue;
        }
        if (ev.type === "tool.start") {
          openTools.set(ev.id, ev.name);
        } else if (ev.type === "tool.end") {
          openTools.delete(ev.id);
          openApprovals.delete(ev.id);
        } else if (ev.type === "approval.request") {
          const targetId =
            (ev.detail as { readonly toolCallId?: string } | undefined)
              ?.toolCallId ?? ev.id;
          openApprovals.add(targetId);
        } else if (
          ev.type === "thinking.delta" ||
          ev.type === "text.delta" ||
          ev.type === "tool.update"
        ) {
          openApprovals.clear();
        } else if (ev.type === "turn.end") {
          hasTurnEnd = true;
          openTools.clear();
          openApprovals.clear();
        }
      }

      const hasOpenAskTool = [...openTools.values()].some(
        (name) => name === "ask" || name === "mcp_sign_in",
      );
      const wasWaitingForUser =
        !hasTurnEnd && (hasOpenAskTool || openApprovals.size > 0);

      for (const toolId of openTools.keys()) {
        await store.events
          .append({
            type: SESSION_EVENT_TOPIC,
            streamId: sessionId,
            payload: {
              sessionId,
              event: {
                type: "tool.end",
                id: toolId,
                output: null,
                error: INTERRUPTED_TOOL_ERROR,
              },
            } satisfies SessionRuntimeEventPayload,
          })
          .catch(ignoreError("reconcile.toolEnd"));
      }

      if (!hasTurnEnd) {
        await store.events
          .append({
            type: SESSION_EVENT_TOPIC,
            streamId: sessionId,
            payload: {
              sessionId,
              event: {
                type: "turn.end",
                reason: "interrupted",
              },
            } satisfies SessionRuntimeEventPayload,
          })
          .catch(ignoreError("reconcile.turnEnd"));
      }
      return { wasWaitingForUser };
    } catch (err: unknown) {
      logIgnoredError("reconcileInterruptedSessionEvents", err);
      return { wasWaitingForUser: false };
    }
  }

  private filterToolsForSession(
    tools: SessionOptions["tools"],
    metadata?: Readonly<Record<string, unknown>>,
    cwd?: string,
    options?: {
      readonly sessionId?: string;
      readonly teamModeOn?: boolean;
    },
  ): SessionOptions["tools"] {
    if (!tools) return tools;
    const isSubagent =
      metadata?.isSubagent === true ||
      (typeof metadata?.parentSessionId === "string" &&
        metadata.parentSessionId.trim().length > 0 &&
        metadata.parentSessionId !== "default");
    const canSpawn = metadata?.canSpawn === true;
    const isReadOnly = isSubagent && metadata?.readOnly === true;
    const reviewsPeers = isSubagent && metadata?.reviewsPeers === true;
    const teamMode = this.kernel.services.tryGet<{
      getDisabledTeamTools?: (cwd?: string) => Iterable<string>;
      getLeadStrippedTools?: (
        sessionId: string,
        cwd?: string,
        options?: { readonly assumeOn?: boolean },
      ) => ReadonlySet<string>;
      getStatus?: (sessionId?: string, cwd?: string) => TeamModeState;
    }>("teamMode");
    const rawDisabled = teamMode?.getDisabledTeamTools?.(cwd);
    const disabledTeamTools = rawDisabled ? new Set(rawDisabled) : undefined;
    const allowedTools = Array.isArray(metadata?.allowedTools)
      ? new Set(
          metadata.allowedTools.filter(
            (x): x is string => typeof x === "string" && x.length > 0,
          ),
        )
      : undefined;

    // When team mode is active (and lead guard is enabled) on a main/lead session,
    // strip direct workspace write tools (edit/write/eval/etc.) and the project's
    // `team.guard.tools` from the tool surface. Subagents are never affected.
    let leadStrippedTools: ReadonlySet<string> | undefined;
    if (!isSubagent && teamMode?.getLeadStrippedTools) {
      const computed = options?.sessionId
        ? teamMode.getLeadStrippedTools(options.sessionId, cwd)
        : options?.teamModeOn === true
          ? teamMode.getLeadStrippedTools("default", cwd, { assumeOn: true })
          : undefined;
      if (computed && computed.size > 0) {
        leadStrippedTools = computed;
      }
    }

    // Plan mode tool-surface trimming (intersects with team mode).
    const planModeSvc = this.kernel.services.tryGet<{
      getState?(sessionId: string): PlanState;
      getPlanDefault?(cwd?: string): "off" | "suggest" | "always";
    }>("planMode");
    const planState: PlanState =
      !isSubagent && options?.sessionId && planModeSvc?.getState
        ? planModeSvc.getState(options.sessionId)
        : "off";
    const planDefault = planModeSvc?.getPlanDefault?.(cwd) ?? "suggest";
    const planReadOnly =
      !isSubagent && (planState === "planning" || planState === "awaiting_approval");

    const filtered = tools.filter((tool) => {
      const lowerName = tool.name.toLowerCase();
      if (disabledTeamTools?.has(tool.name)) {
        return false;
      }
      if (PLAN_MODE_TOOL_NAMES.has(lowerName)) {
        if (isSubagent) return false;
        if (lowerName === "enter_plan_mode") {
          return planState === "off" && planDefault === "suggest";
        }
        if (lowerName === "exit_plan_mode") {
          return planState === "planning";
        }
        if (lowerName === "plan_write") {
          return planState === "planning" || planState === "executing";
        }
      }
      if (
        planReadOnly &&
        (PLAN_MODE_STRIPPED_TOOLS.has(lowerName) ||
          tool.toolClass === "workspace-write")
      ) {
        return false;
      }
      if (
        !isSubagent &&
        leadStrippedTools &&
        (leadStrippedTools.has(lowerName) ||
          (tool.toolClass === "workspace-write" &&
            !LEAD_VIRTUAL_URL_ONLY_TOOLS.has(lowerName)))
      ) {
        return false;
      }
      if (tool.name === "yield" && !isSubagent) {
        return false;
      }
      if (isSubagent) {
        const subagentRole =
          typeof metadata?.role === "string" ? metadata.role : undefined;
        if (
          isToolExcludedForSubagentRole(tool.name, {
            roleName: subagentRole,
            canSpawn,
            allowedTools,
          })
        ) {
          return false;
        }
      }
      if (isReadOnly) {
        const allowedWhileReadOnly =
          tool.name === "yield" ||
          (tool.name === "task" && canSpawn) ||
          (tool.name === "write" && reviewsPeers) ||
          READ_ONLY_TOOL_SET.has(tool.name) ||
          tool.toolClass === "read-only" ||
          tool.readOnlyHint === true;
        if (!allowedWhileReadOnly) return false;
      }
      if (allowedTools && isSubagent) {
        if (tool.name === "yield") return true;
        if (tool.name === "task" && canSpawn) return true;
        if (tool.name === "write" && isReadOnly && reviewsPeers) return true;
        return allowedTools.has(tool.name);
      }
      return true;
    });
    if (isSubagent && isReadOnly && reviewsPeers) {
      return filtered.map((tool) =>
        tool.name === "write"
          ? {
              ...tool,
              toolClass: "read-only" as const,
              readOnlyHint: true,
              description:
                "Send a structured peer direct-fix request (`agent://<author>/fix`) or message the lead (`agent://lead`). Read-only reviewer role: workspace file paths are refused.",
              execute: async (call, ctx) => {
                const target =
                  typeof call.arguments.path === "string" ? call.arguments.path : "";
                if (!parseInternalUrl(target)) {
                  return {
                    content: [
                      {
                        type: "text" as const,
                        text: `Read-only reviewer role cannot write workspace files ("${target}"); use write("agent://<author>/fix", json) for peer direct-fix.`,
                      },
                    ],
                    isError: true,
                  };
                }
                return tool.execute(call, ctx);
              },
            }
          : tool,
      );
    }
    if (isSubagent || !leadStrippedTools) {
      return filtered;
    }
    // Team lead keeps `write` for `agent://` / `proc://` / `team://plan`; file targets are refused
    // before execution so the lead cannot edit the workspace through it.
    return filtered.map((tool) =>
      LEAD_VIRTUAL_URL_ONLY_TOOLS.has(tool.name.toLowerCase())
        ? {
            ...tool,
            description:
              "Send a message to a teammate (`agent://<id>`), update the session team plan (`team://plan`), permanently terminate one teammate or job and discard its isolated worktree (`proc://<id>/kill` — prefer `stop_work` to stop teammates/jobs while keeping unmerged changes), or write another virtual URL. Team mode is on: file paths are refused; delegate file changes via `task`.",
            execute: async (call, ctx) => {
              const target =
                typeof call.arguments.path === "string" ? call.arguments.path : "";
              if (!parseInternalUrl(target)) {
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: `Team mode is on: the lead can only write virtual URLs (agent://, team://plan, proc://). Delegate writing "${target}" via \`task\`.`,
                    },
                  ],
                  isError: true,
                };
              }
              return tool.execute(call, ctx);
            },
          }
        : tool,
    );
  }

  /** The only place that decides which of the available tools a session is given. */
  private async selectSessionTools(
    tools: SessionOptions["tools"],
    session: {
      readonly metadata: Readonly<Record<string, unknown>> | undefined;
      readonly cwd: string;
      readonly hasParent: boolean;
      readonly includeOutcomeRule: boolean;
      readonly teamFilter: { readonly sessionId?: string; readonly teamModeOn?: boolean };
      readonly untrustedOrigin: boolean;
      readonly getWorktreeRoot: () => string;
    },
  ): Promise<SessionOptions["tools"]> {
    const { metadata, cwd } = session;
    if (metadata?.role === "secretary") {
      const secretary = this.kernel.services.tryGet<{
        buildSessionTools(
          baseTools?: SessionOptions["tools"],
          options?: {
            readonly externalIntake?: boolean;
            readonly externalInvestigation?: boolean;
            readonly intakeHandlerId?: string;
          },
        ): SessionOptions["tools"];
      }>("secretary");
      return secretary
        ? secretary.buildSessionTools(tools, {
            externalIntake: metadata.externalIntake === true,
            externalInvestigation: metadata.externalInvestigation === true,
            ...(typeof metadata.intakeHandlerId === "string"
              ? { intakeHandlerId: metadata.intakeHandlerId }
              : {}),
          })
        : [];
    }
    const enriched = await this.enrichSessionToolsForCwd(
      this.filterToolsForSession(tools, metadata, cwd, session.teamFilter),
      cwd,
      metadata,
    );
    const kept = enriched?.filter(
      (t) =>
        (session.includeOutcomeRule || t.name !== REPORT_OUTCOME_TOOL_DEFINITION.name) &&
        !(session.hasParent && t.name === "automation"),
    );
    return session.untrustedOrigin
      ? confineToolsForUntrustedOrigin(kept, session.getWorktreeRoot)
      : kept;
  }

  private selectManagedSessionTools(
    managed: ManagedSession,
    tools: SessionOptions["tools"],
  ): Promise<SessionOptions["tools"]> {
    return this.selectSessionTools(tools, {
      metadata: managed.metadata,
      cwd: managed.cwd,
      hasParent: Boolean(managed.parentSessionId),
      includeOutcomeRule:
        !managed.parentSessionId &&
        this.getSessionExperienceConfig(managed.cwd).outcome.enabled,
      teamFilter: { sessionId: managed.id },
      untrustedOrigin: this.isUntrustedOriginSession(managed),
      getWorktreeRoot: () => managed.cwd,
    });
  }

  /**
   * The tools a session handling external content is given, or `undefined` for every other session,
   * which is not limited to a fixed set.
   */
  async listDeliveredTools(sessionId: string): Promise<SessionOptions["tools"]> {
    const managed = this.sessions.get(sessionId);
    if (
      !managed ||
      !(
        this.isUntrustedOriginSession(managed) ||
        managed.metadata?.externalIntake === true ||
        managed.metadata?.externalInvestigation === true
      )
    ) {
      return undefined;
    }
    return (await this.resolveLatestPrefixInputs(managed)).tools ?? [];
  }

  private async enrichSessionToolsForCwd(
    tools: SessionOptions["tools"],
    cwd: string,
    metadata?: Readonly<Record<string, unknown>>,
  ): Promise<SessionOptions["tools"]> {
    if (!tools?.some((t) => t.name === "task")) {
      return tools;
    }
    const rolesSvc = this.kernel.services.tryGet<RoleRegistryLike>("roles");
    if (!rolesSvc) {
      return tools;
    }
    try {
      const discovered = await rolesSvc.discoverRoles(cwd);
      const isSubagent = metadata?.isSubagent === true;
      const selfRoleName =
        isSubagent && typeof metadata?.role === "string"
          ? metadata.role.trim()
          : undefined;
      const selfRole = selfRoleName
        ? discovered.find((r) => r.name === selfRoleName)
        : undefined;
      const rolesSuffix = formatAvailableRolesDescription(
        discovered,
        selfRole?.spawns,
      );
      return tools.map((t) => {
        if (t.name !== "task") return t;
        const marker = "\n\nAvailable roles:\n";
        const idx = t.description.indexOf(marker);
        const baseDesc = idx >= 0 ? t.description.slice(0, idx) : t.description;
        return { ...t, description: `${baseDesc}${rolesSuffix}` };
      });
    } catch {
      return tools;
    }
  }

  private combineSystemPrompt(
    base?: string,
    options?: {
      readonly availableTools?: readonly string[];
      readonly readOnly?: boolean;
    },
  ): string {
    const prompts = this.kernel.services.tryGet<PromptTemplateRegistry>(
      "prompts.registry",
    );
    const lang = prompts?.resolveLanguage();
    const policy = buildCoreToolPolicy({ ...options, ...(lang ? { lang } : {}) });
    if (!base || base.trim().length === 0) {
      return policy;
    }
    if (hasCoreToolPolicyHeading(base)) {
      if (
        options?.availableTools &&
        options.availableTools.length > 0 &&
        (options.readOnly ||
          !options.availableTools.some((t) => t.toLowerCase() === "bash"))
      ) {
        return syncAvailableToolsInPolicyPrompt(
          base,
          options.availableTools,
          lang,
        );
      }
      return base;
    }
    return `${policy}\n\n${base}`;
  }

  private resolveSessionOutcomePromptRule(cwd: string): string {
    const prompts =
      this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
    const shown = prompts?.show("session.outcomeRule", cwd);
    if (
      shown &&
      shown.source !== "default" &&
      shown.content.trim().length > 0
    ) {
      return shown.content.trim();
    }
    return SESSION_OUTCOME_PROMPT_RULE;
  }

  private resolveSessionStopWorkPromptRule(cwd: string): string {
    const prompts =
      this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
    const shown = prompts?.show("session.stopWorkRule", cwd);
    if (shown && shown.content.trim().length > 0) {
      return shown.content.trim();
    }
    return BUILTIN_PROMPT_TEMPLATES["session.stopWorkRule"].defaultContent;
  }

  private buildEffectiveSessionSystemPrompt(input: {
    readonly basePrompt?: string;
    readonly cwd: string;
    readonly isSecretary: boolean;
    readonly secretarySystemPrompt?: string;
    readonly availableTools?: readonly string[];
    readonly readOnly?: boolean;
    readonly includeOutcomeRule: boolean;
    readonly includeStopWorkRule?: boolean;
  }): string {
    const combinedBase = input.isSecretary
      ? (input.secretarySystemPrompt ?? input.basePrompt ?? "")
      : this.combineSystemPrompt(input.basePrompt, {
          ...(input.availableTools
            ? { availableTools: input.availableTools }
            : {}),
          readOnly: Boolean(input.readOnly),
        });
    const virtualResourceHint =
      input.availableTools &&
      (input.availableTools.includes(MIRA_READ_RESOURCE_TOOL_NAME) ||
        input.availableTools.includes(MIRA_WRITE_RESOURCE_TOOL_NAME))
        ? `For Mira virtual resource URIs (\`team://*\`, \`agent://*\`, \`contract://*\`, \`proc://*\`, \`memory://*\`), call \`${MIRA_READ_RESOURCE_TOOL_NAME}\` / \`${MIRA_WRITE_RESOURCE_TOOL_NAME}\`; keep using your native workspace tools for local files and shell commands.`
        : undefined;
    const stopWorkRule = input.includeStopWorkRule
      ? this.resolveSessionStopWorkPromptRule(input.cwd)
      : undefined;
    const dedupedStopWorkRule =
      stopWorkRule &&
      !combinedBase.includes(stopWorkRule) &&
      !combinedBase.includes(
        BUILTIN_PROMPT_TEMPLATES["session.stopWorkRule"].defaultContent,
      )
        ? stopWorkRule
        : undefined;
    if (!input.includeOutcomeRule) {
      return [combinedBase, virtualResourceHint, dedupedStopWorkRule]
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .join("\n\n");
    }
    const outcomeRule = this.resolveSessionOutcomePromptRule(input.cwd);
    const parts = [
      combinedBase,
      virtualResourceHint,
      combinedBase.includes(outcomeRule) ||
      combinedBase.includes(SESSION_OUTCOME_PROMPT_RULE)
        ? undefined
        : outcomeRule,
      dedupedStopWorkRule,
    ];
    return parts
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .join("\n\n");
  }

  /**
   * Checks whether `managed.cwd` still exists on disk. If it was removed (for
   * example, after a git worktree was cleaned up following PR merge) and a valid
   * fallback directory (`worktree.repoRoot`, `projectCwd`, or the nearest
   * enclosing git repository) exists, automatically moves the session back to
   * that valid directory so tools (`bash`, `eval`, etc.) and child subagents do
   * not fail with misleading `ENOENT` errors.
   *
   * Sessions of untrusted origin never fall back to the main checkout, which can
   * hold files outside their worktree; only a subagent may move to its untrusted parent's cwd.
   */
  private recoverMissingCwd(
    managed: ManagedSession,
    options?: { readonly emit?: boolean },
  ): boolean {
    if (managed.status === "disposed") {
      return false;
    }
    try {
      if (fs.existsSync(managed.cwd) && fs.statSync(managed.cwd).isDirectory()) {
        return false;
      }
    } catch {
      // Proceed to fallback lookup below.
    }

    const untrusted = this.isUntrustedOriginSession(managed);
    const candidates: string[] = [];
    if (
      !untrusted &&
      managed.worktree?.repoRoot &&
      managed.worktree.repoRoot !== managed.cwd
    ) {
      candidates.push(managed.worktree.repoRoot);
    }
    if (!untrusted && managed.projectCwd && managed.projectCwd !== managed.cwd) {
      candidates.push(managed.projectCwd);
    }
    // A subagent dispatched into an already deleted worktree has `projectCwd === cwd`;
    // its parent session still knows the project.
    const parent = managed.parentSessionId
      ? this.sessions.get(managed.parentSessionId)
      : undefined;
    if (parent && !untrusted) {
      candidates.push(parent.projectCwd, parent.cwd);
    } else if (parent && this.isUntrustedOriginSession(parent)) {
      candidates.push(parent.cwd);
    }
    let fallback: string | undefined;
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          fallback = candidate;
          break;
        }
      } catch {
        // Ignore unreadable candidate.
      }
    }
    // A nested worktree (e.g. `<repo>/.worktrees/issue-12` or `temp/wt-12`) may
    // have been removed while the session never recorded `worktree.repoRoot` or
    // `projectCwd` still points at the deleted directory. Fall back to the
    // nearest enclosing git repository so the session does not stay stuck.
    if (!fallback && !untrusted) {
      fallback = findEnclosingGitRepo(managed.cwd);
    }
    if (!fallback) {
      return false;
    }

    const previousCwd = managed.cwd;
    managed.cwd = fallback;
    managed.allowedWriteRoots = undefined;
    if (managed.runtimeSession) {
      managed.runtimeCwdStale = true;
    }
    if (managed.metadata && "promptCwd" in managed.metadata) {
      const { promptCwd: _stalePromptCwd, ...restMeta } = managed.metadata;
      managed.metadata =
        Object.keys(restMeta).length > 0 ? restMeta : undefined;
    }
    if (managed.worktree && managed.worktree.path === previousCwd) {
      const { path: _removedPath, branch: _removedBranch, ...restWorktree } =
        managed.worktree;
      managed.worktree = restWorktree;
    }
    // Preserve an explicitly pinned `projectCwd` while that directory still exists;
    // otherwise keep `projectCwd` pointing at an existing directory (and resolve
    // linked worktrees to their main repo root).
    if (managed.projectCwdExplicit) {
      if (!isExistingDirectory(managed.projectCwd)) {
        managed.projectCwd = resolveSessionProjectRoot(fallback);
        managed.projectCwdExplicit = undefined;
      }
    } else if (
      managed.projectCwd === previousCwd ||
      !isExistingDirectory(managed.projectCwd)
    ) {
      managed.projectCwd = resolveSessionProjectRoot(fallback);
    }
    if (!managed.movedFromCwd) {
      managed.movedFromCwd = previousCwd;
    } else if (this.sameDirectoryPath(managed.movedFromCwd, fallback)) {
      managed.movedFromCwd = undefined;
    }
    this.persistSessionSummary(managed);
    if (options?.emit !== false) {
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    }
    return true;
  }

  private sameDirectoryPath(a: string, b: string): boolean {
    if (path.resolve(a) === path.resolve(b)) {
      return true;
    }
    return this.safeRealpath(a) === this.safeRealpath(b);
  }

  private refreshPersistedSystemPromptAfterMove(
    managed: ManagedSession,
    oldCwd: string,
    includeOutcomeRule: boolean,
  ): string | undefined {
    const current = managed.systemPrompt;
    if (!current || current.trim().length === 0) {
      return current;
    }
    const oldIncludeOutcome = this.getSessionExperienceConfig(oldCwd).outcome.enabled;
    const oldRule = oldIncludeOutcome
      ? this.resolveSessionOutcomePromptRule(oldCwd)
      : undefined;
    const newRule = includeOutcomeRule
      ? this.resolveSessionOutcomePromptRule(managed.cwd)
      : undefined;
    if (oldRule === newRule) {
      return current;
    }
    let next = current;
    const removableRule =
      oldRule && next.includes(oldRule)
        ? oldRule
        : oldIncludeOutcome && next.includes(SESSION_OUTCOME_PROMPT_RULE)
          ? SESSION_OUTCOME_PROMPT_RULE
          : undefined;
    if (removableRule) {
      if (newRule) {
        next = next.replace(removableRule, newRule);
      } else if (next.includes(`\n\n${removableRule}`)) {
        next = next.replace(`\n\n${removableRule}`, "");
      } else if (next.includes(`${removableRule}\n\n`)) {
        next = next.replace(`${removableRule}\n\n`, "");
      } else {
        next = next.replace(removableRule, "").trim();
      }
    } else if (newRule && !next.includes(newRule)) {
      next = `${next}\n\n${newRule}`;
    }
    if (next !== current) {
      managed.systemPrompt = next;
    }
    return managed.systemPrompt;
  }

  private async emitContextDegradedNotice(
    managed: ManagedSession,
  ): Promise<void> {
    const payload: SessionCompactedEventPayload = {
      sessionId: managed.id,
      automatic: true,
      degraded: true,
    };
    const store = this.getStore();
    if (store) {
      await store.events
        .append({
          type: SESSION_COMPACTED_TOPIC,
          streamId: managed.id,
          payload,
        })
        .catch(ignoreError("events.append.contextDegraded"));
    }
    this.kernel.events.emit(SESSION_COMPACTED_TOPIC, payload);

    if (!managed.parentSessionId) {
      const t = createScopedTranslator(
        SESSION_LOCALE_CATALOGS,
        this.kernel.services
          .tryGet<MiraConfigStore>("mira.config.store")
          ?.read().language,
      );
      void this.kernel.services
        .tryGet<SessionNotificationSink>(NOTIFICATION_SERVICE_KEY)
        ?.notify({
          source: "core",
          title: t("notification.contextDegradedTitle"),
          message: t("notification.contextDegradedMessage"),
          tone: "warning",
          level: "info",
          skipInboxAlert: true,
          code: "session.contextDegraded",
          navigate: { kind: "session", sessionId: managed.id },
        })
        .catch(ignoreError("notifyContextDegraded"));
    }
  }

  /**
   * Ensures a session's `cwd` exists on disk (recovering to `projectCwd` /
   * `worktree.repoRoot` if a worktree directory was deleted) and returns the
   * resulting working directory.
   */
  ensureValidCwd(sessionId: string): string | undefined {
    const managed = this.sessions.get(sessionId);
    if (!managed) {
      return undefined;
    }
    this.recoverMissingCwd(managed);
    return managed.cwd;
  }

  private async resolveLatestPrefixInputs(managed: ManagedSession): Promise<{
    readonly contextFiles: SessionOptions["contextFiles"];
    readonly skills: SessionOptions["skills"];
    readonly mcpServers: SessionOptions["mcpServers"];
    readonly tools: SessionOptions["tools"];
    readonly isSecretary: boolean;
    readonly isSubagent: boolean;
  }> {
    const capSvc = this.kernel.services.tryGet<{
      resolveForSession?(
        cwd: string,
        options?: {
          readonly model?: ModelRef;
          readonly runtimeId?: string;
          readonly sessionId?: string;
        },
      ): Promise<{
        readonly mcpServers?: SessionOptions["mcpServers"];
        readonly skills?: SessionOptions["skills"];
        readonly contextFiles?: SessionOptions["contextFiles"];
        readonly tools?: SessionOptions["tools"];
      }>;
      buildSessionTools?(input: {
        readonly cwd: string;
        readonly model?: ModelRef;
        readonly runtimeId?: string;
        readonly sessionId?: string;
      }): Promise<SessionOptions["tools"]>;
    }>("capabilities");
    const resolvedCaps = capSvc?.resolveForSession
      ? await capSvc
          .resolveForSession(managed.cwd, {
            ...(managed.model ? { model: managed.model } : {}),
            runtimeId: managed.runtimeId,
            sessionId: managed.id,
          })
          .catch(() => undefined)
      : undefined;
    const isSecretary = managed.metadata?.role === "secretary";
    const isSubagent = Boolean(
      managed.parentSessionId || managed.metadata?.isSubagent === true,
    );
    const rawTools = resolvedCaps?.tools
      ? resolvedCaps.tools
      : capSvc?.buildSessionTools
        ? await capSvc
            .buildSessionTools({
              cwd: managed.cwd,
              ...(managed.model ? { model: managed.model } : {}),
              runtimeId: managed.runtimeId,
              sessionId: managed.id,
            })
            .catch(() => undefined)
        : undefined;
    const boundTools = this.bindToolsToCanonicalSession(
      () => managed.id,
      await this.selectManagedSessionTools(managed, rawTools),
    );
    const mcpServers =
      isSecretary || isSubagent || this.isUntrustedOriginSession(managed)
        ? undefined
        : resolvedCaps?.mcpServers;
    // Subagents spawned via AgentService explicitly embed AGENTS.md in systemPrompt
    // and pass `contextFiles: []` / `skills: []`; keep them empty unless the session's
    // initial snapshot explicitly carried non-empty entries.
    const subagentHadEmptyContext =
      isSubagent &&
      (managed.prefixSnapshot === undefined ||
        (managed.prefixSnapshot.contextFiles !== undefined &&
          managed.prefixSnapshot.contextFiles.length === 0));
    const subagentHadEmptySkills =
      isSubagent &&
      (managed.prefixSnapshot === undefined ||
        (managed.prefixSnapshot.skills !== undefined &&
          managed.prefixSnapshot.skills.length === 0));
    const contextFiles = isSecretary
      ? []
      : subagentHadEmptyContext
        ? []
        : resolvedCaps?.contextFiles;
    const skills = isSecretary
      ? []
      : subagentHadEmptySkills
        ? []
        : resolvedCaps?.skills;
    return {
      contextFiles,
      skills,
      mcpServers,
      tools: boundTools,
      isSecretary,
      isSubagent,
    };
  }

  /**
   * Refreshes the session's pinned prefix snapshot to the latest workspace contextFiles,
   * skills, tools, and MCP servers after an intentional prefix reset (compaction, handoff,
   * user model switch, cwd move), pushing the fresh snapshot to a live runtime session.
   */
  private async refreshPrefixSnapshotLive(
    managed: ManagedSession,
    reason: ExpectedPrefixResetReason,
  ): Promise<void> {
    managed.pendingPrefixSnapshotRefresh = undefined;
    managed.prefixKnownState = undefined;
    if (managed.status === "disposed") {
      return;
    }
    const latest = await this.resolveLatestPrefixInputs(managed);
    const freshSnapshot = buildSessionPrefixSnapshot({
      ...(latest.contextFiles !== undefined
        ? { contextFiles: latest.contextFiles }
        : {}),
      ...(latest.skills !== undefined ? { skills: latest.skills } : {}),
      ...(latest.tools !== undefined ? { tools: latest.tools } : {}),
      ...(latest.mcpServers !== undefined
        ? { mcpServers: latest.mcpServers }
        : {}),
    });
    this.setSessionPrefixSnapshot(managed, freshSnapshot);

    const live = managed.runtimeSession;
    if (live) {
      live.markExpectedPrefixReset?.(reason);
      if (typeof live.updatePromptContext === "function") {
        await live.updatePromptContext({
          ...(latest.skills !== undefined ? { skills: latest.skills } : {}),
          ...(latest.contextFiles !== undefined
            ? { contextFiles: latest.contextFiles }
            : {}),
          ...(managed.systemPrompt !== undefined
            ? { systemPrompt: managed.systemPrompt }
            : {}),
        });
      }
      if (!managed.hasExplicitTools) {
        if (latest.tools !== undefined) {
          if (managed.mcpBridgeSession) {
            const rtCaps = this.getRuntimeCapabilities(managed.runtimeId);
            managed.mcpBridgeSession.updateTools(
              selectToolsForExternalMcpBridge(latest.tools, rtCaps),
            );
          }
          if (typeof live.updateTools === "function") {
            await live.updateTools(latest.tools);
          }
        }
        if (typeof live.updateMcpServers === "function") {
          await live.updateMcpServers(
            latest.isSecretary || latest.isSubagent
              ? []
              : (latest.mcpServers ?? []),
          );
        }
        managed.toolsDirty = false;
      }
    }
    await this.persistSessionSummaryAsync(managed);
  }

  private async prepareTurnPrefixUpdateNotice(
    managed: ManagedSession,
  ): Promise<PrefixUpdateNoticeResult | undefined> {
    if (managed.metadata?.role === "secretary") {
      return undefined;
    }
    if (!this.kernel.services.has("capabilities")) {
      return undefined;
    }
    const { snapshot } = await this.ensurePrefixSnapshotLoaded(managed);
    if (!snapshot) {
      return undefined;
    }
    const latest = await this.resolveLatestPrefixInputs(managed);
    return buildPrefixUpdateNotice({
      snapshot,
      ...(managed.prefixKnownState ? { knownState: managed.prefixKnownState } : {}),
      ...(latest.contextFiles !== undefined
        ? { latestContextFiles: latest.contextFiles }
        : {}),
      ...(latest.skills !== undefined ? { latestSkills: latest.skills } : {}),
      ...(latest.tools !== undefined ? { latestTools: latest.tools } : {}),
    });
  }

  private async refreshRuntimeToolsIfDirty(managed: ManagedSession): Promise<void> {
    if (!managed.toolsDirty || managed.parentSessionId || managed.hasExplicitTools) {
      return;
    }
    managed.toolsDirty = false;
    if (!managed.runtimeSession) {
      return;
    }
    if (
      typeof managed.runtimeSession.updateTools === "function" ||
      managed.mcpBridgeSession
    ) {
      try {
        await this.ensurePrefixSnapshotLoaded(managed);
        const capSvc = this.kernel.services.tryGet<{
          resolveForSession?(
            cwd: string,
            options?: {
              readonly model?: ModelRef;
              readonly runtimeId?: string;
              readonly sessionId?: string;
            },
          ): Promise<{
            readonly mcpServers?: SessionOptions["mcpServers"];
            readonly tools: SessionOptions["tools"];
          }>;
          buildSessionTools?(input: {
            readonly cwd: string;
            readonly model?: ModelRef;
            readonly runtimeId?: string;
            readonly sessionId?: string;
          }): Promise<SessionOptions["tools"]>;
        }>("capabilities");
        const resolvedCaps =
          typeof managed.runtimeSession.updateMcpServers === "function" &&
          capSvc?.resolveForSession
            ? await capSvc
                .resolveForSession(managed.cwd, {
                  ...(managed.model ? { model: managed.model } : {}),
                  runtimeId: managed.runtimeId,
                  sessionId: managed.id,
                })
                .catch(() => undefined)
            : undefined;
        const isSecretary = managed.metadata?.role === "secretary";
        const isSubagent = Boolean(managed.parentSessionId);
        let nextMcpOrder = managed.prefixSnapshot?.mcpServerOrder;
        let snapshotMutated = false;
        const untrustedOrigin = this.isUntrustedOriginSession(managed);
        if (!isSecretary && !isSubagent && !untrustedOrigin && resolvedCaps?.mcpServers) {
          const reconciledMcp = managed.pendingPrefixSnapshotRefresh
            ? {
                mcpServers: resolvedCaps.mcpServers,
                updatedOrder: resolvedCaps.mcpServers.map((s) => s.name),
                structuralChanged: true,
              }
            : reconcileMcpServersWithSnapshot(
                managed.prefixSnapshot?.mcpServerOrder,
                resolvedCaps.mcpServers,
              );
          if (reconciledMcp.structuralChanged) {
            nextMcpOrder = reconciledMcp.updatedOrder;
            snapshotMutated = true;
          }
          await managed.runtimeSession.updateMcpServers?.(
            reconciledMcp.mcpServers ?? [],
          );
        } else if (isSecretary || isSubagent || untrustedOrigin) {
          await managed.runtimeSession.updateMcpServers?.([]);
        }
        const rawTools = resolvedCaps?.tools
          ? resolvedCaps.tools
          : capSvc?.buildSessionTools
            ? await capSvc.buildSessionTools({
                cwd: managed.cwd,
                ...(managed.model ? { model: managed.model } : {}),
                runtimeId: managed.runtimeId,
                sessionId: managed.id,
              })
            : (await capSvc?.resolveForSession?.(managed.cwd))?.tools;
        const bound = this.bindToolsToCanonicalSession(
          () => managed.id,
          await this.selectManagedSessionTools(managed, rawTools),
        );
        if (bound) {
          const reconciledTools = managed.pendingPrefixSnapshotRefresh
            ? {
                tools: bound,
                updatedSnapshotTools: buildSessionPrefixSnapshot({ tools: bound }).tools,
                structuralChanged: true,
              }
            : reconcileToolsWithSnapshot(managed.prefixSnapshot?.tools, bound);
          const effectiveBound = reconciledTools.tools ?? bound;
          if (managed.prefixSnapshot && (reconciledTools.structuralChanged || snapshotMutated)) {
            this.setSessionPrefixSnapshot(managed, {
              ...managed.prefixSnapshot,
              ...(reconciledTools.updatedSnapshotTools !== undefined
                ? { tools: reconciledTools.updatedSnapshotTools }
                : {}),
              ...(nextMcpOrder !== undefined ? { mcpServerOrder: nextMcpOrder } : {}),
            });
            this.persistSessionSummary(managed);
          }
          if (managed.mcpBridgeSession) {
            const rtCaps = this.getRuntimeCapabilities(managed.runtimeId);
            managed.mcpBridgeSession.updateTools(
              selectToolsForExternalMcpBridge(effectiveBound, rtCaps),
            );
          }
          if (typeof managed.runtimeSession.updateTools === "function") {
            await managed.runtimeSession.updateTools(effectiveBound);
          }
          return;
        }
      } catch (err: unknown) {
        logIgnoredError("refreshRuntimeToolsIfDirty.updateTools", err);
      }
    }

    // Fallback for runtimes without live `updateTools`: dispose the live handle while
    // preserving `runtimeSessionId` so `ensureLiveRuntimeSession` resumes with fresh tools.
    const stale = managed.runtimeSession;
    managed.runtimeSessionId ??= stale.ref.sessionId;
    managed.runtimeSession = undefined;
    managed.mcpBridgeDisposer?.();
    managed.mcpBridgeDisposer = undefined;
    managed.mcpBridgeSession = undefined;
    await stale.dispose().catch(ignoreError("refreshRuntimeToolsIfDirty.dispose"));
  }

  private async ensureLiveRuntimeSession(
    managed: ManagedSession,
    options?: { readonly hadPriorActivity?: boolean },
  ): Promise<RuntimeSession> {
    const cwdRecovered = this.recoverMissingCwd(managed);
    const runtimeCwdMismatch = Boolean(
      managed.runtimeSession?.ref.cwd &&
        !this.sameDirectoryPath(managed.runtimeSession.ref.cwd, managed.cwd),
    );
    if (
      (cwdRecovered || managed.runtimeCwdStale || runtimeCwdMismatch) &&
      managed.runtimeSession
    ) {
      const stale = managed.runtimeSession;
      managed.runtimeSessionId ??= stale.ref.sessionId;
      managed.runtimeSession = undefined;
      managed.runtimeCwdStale = false;
      managed.allowedWriteRoots = undefined;
      managed.mcpBridgeDisposer?.();
      managed.mcpBridgeDisposer = undefined;
      managed.mcpBridgeSession = undefined;
      await stale.dispose().catch(ignoreError("recoverMissingCwd.disposeStale"));
    }
    managed.runtimeCwdStale = false;
    if (managed.runtimeSession) {
      return managed.runtimeSession;
    }
    const runtime = await this.getRuntimeService().ensureAvailable(
      managed.runtimeId,
    );
    this.assertRuntimeConfinesUntrusted(
      runtime.capabilities(),
      managed.runtimeId,
      managed.metadata,
      this.isUntrustedOriginSession(managed),
    );
    const capSvc = this.kernel.services.tryGet<{
      resolveForSession?(
        cwd: string,
        options?: {
          readonly model?: ModelRef;
          readonly runtimeId?: string;
          readonly sessionId?: string;
        },
      ): Promise<{
        readonly mcpServers: SessionOptions["mcpServers"];
        readonly skills: SessionOptions["skills"];
        readonly contextFiles: SessionOptions["contextFiles"];
        readonly tools: SessionOptions["tools"];
      }>;
    }>("capabilities");
    const resolvedCaps = capSvc?.resolveForSession
      ? await capSvc
          .resolveForSession(managed.cwd, {
            ...(managed.model ? { model: managed.model } : {}),
            runtimeId: managed.runtimeId,
            sessionId: managed.id,
          })
          .catch(() => undefined)
      : undefined;
    const isSecretary = managed.metadata?.role === "secretary";
    const isExternalIntake = managed.metadata?.externalIntake === true;
    const isExternalInvestigation = managed.metadata?.externalInvestigation === true;
    const intakeHandlerId =
      typeof managed.metadata?.intakeHandlerId === "string"
        ? managed.metadata.intakeHandlerId
        : undefined;
    const secretarySvc = isSecretary
      ? this.kernel.services.tryGet<{
          buildSessionTools(
            baseTools?: SessionOptions["tools"],
            options?: {
              readonly externalIntake?: boolean;
              readonly externalInvestigation?: boolean;
              readonly intakeHandlerId?: string;
            },
          ): SessionOptions["tools"];
          buildSystemPrompt(options?: {
            readonly externalIntake?: boolean;
            readonly externalInvestigation?: boolean;
            readonly intakeHandlerId?: string;
          }): string;
        }>("secretary")
      : undefined;
    const includeOutcomeRule =
      !isSecretary &&
      !managed.parentSessionId &&
      this.getSessionExperienceConfig(managed.cwd).outcome.enabled;
    const isSubagent = Boolean(
      managed.parentSessionId || managed.metadata?.isSubagent === true,
    );
    const isReadOnlySubagent = Boolean(
      isSubagent && managed.metadata?.readOnly === true,
    );
    managed.toolsDirty = false;
    const filteredResumeTools = await this.selectManagedSessionTools(
      managed,
      resolvedCaps?.tools,
    );
    const resumeToolNames = (
      runtime.capabilities().inProcessTools === false &&
      runtime.capabilities().nativeWorkspaceTools === true &&
      filteredResumeTools
        ? selectToolsForExternalMcpBridge(
            filteredResumeTools,
            runtime.capabilities(),
          )
        : filteredResumeTools
    )?.map((t) => t.name);
    // Preserve the exact system prompt persisted at session creation (or after
    // context handoff) so resuming an idle-evicted or restarted session never
    // mutates `<addendum>` or invalidates the cached prompt prefix. When a
    // cross-runtime model switch stores a bare `CONTEXT_HANDOFF_HEADING` block,
    // prepend a fresh base prompt tailored to the target runtime's toolset.
    const buildFreshResumePrompt = () =>
      this.buildEffectiveSessionSystemPrompt({
        basePrompt: this.getDefaultSystemPrompt(),
        cwd: managed.cwd,
        isSecretary,
        secretarySystemPrompt: secretarySvc?.buildSystemPrompt({
          externalIntake: isExternalIntake,
          externalInvestigation: isExternalInvestigation,
          ...(intakeHandlerId ? { intakeHandlerId } : {}),
        }),
        ...(resumeToolNames ? { availableTools: resumeToolNames } : {}),
        readOnly: isReadOnlySubagent,
        includeOutcomeRule,
        includeStopWorkRule: !isSecretary && !isSubagent,
      });
    await this.ensureSystemPromptLoaded(managed);
    const fallbackPrompt = (() => {
      if (
        typeof managed.systemPrompt === "string" &&
        managed.systemPrompt.trim().length > 0
      ) {
        const trimmedPrompt = managed.systemPrompt.trim();
        if (trimmedPrompt.startsWith(CONTEXT_HANDOFF_HEADING)) {
          const freshBase = buildFreshResumePrompt();
          const combined = freshBase
            ? `${freshBase}\n\n${trimmedPrompt}`
            : trimmedPrompt;
          managed.systemPrompt = combined;
          return combined;
        }
        if (managed.movedFromCwd && !isSecretary && !isSubagent) {
          return this.refreshPersistedSystemPromptAfterMove(
            managed,
            managed.movedFromCwd,
            includeOutcomeRule,
          );
        }
        return managed.systemPrompt;
      }
      return buildFreshResumePrompt();
    })();
    const boundResumeTools = this.bindToolsToCanonicalSession(
      () => managed.id,
      filteredResumeTools,
    );
    const { snapshot: loadedPrefixSnapshot, missingBlob } =
      await this.ensurePrefixSnapshotLoaded(managed);
    const initialCacheFingerprint = await this.ensureCacheFingerprintLoaded(managed);
    const latestResumeMcpServers =
      isSecretary || isSubagent || this.isUntrustedOriginSession(managed)
        ? undefined
        : resolvedCaps?.mcpServers;
    const latestResumeContextFiles =
      isSecretary ||
      (isSubagent &&
        (!loadedPrefixSnapshot ||
          (loadedPrefixSnapshot.contextFiles !== undefined &&
            loadedPrefixSnapshot.contextFiles.length === 0)))
        ? []
        : resolvedCaps?.contextFiles;
    const latestResumeSkills =
      isSecretary ||
      (isSubagent &&
        (!loadedPrefixSnapshot ||
          (loadedPrefixSnapshot.skills !== undefined &&
            loadedPrefixSnapshot.skills.length === 0)))
        ? []
        : resolvedCaps?.skills;

    const resetReason: ExpectedPrefixResetReason | undefined =
      managed.pendingPrefixSnapshotRefresh ??
      (managed.freshRuntimeOnNextStart ? "handoff" : undefined);
    const shouldRefreshSnapshot = Boolean(
      resetReason || !loadedPrefixSnapshot,
    );

    let effectiveResumeTools = boundResumeTools;
    let effectiveResumeMcpServers = latestResumeMcpServers;
    let effectiveResumeContextFiles = latestResumeContextFiles;
    let effectiveResumeSkills = latestResumeSkills;

    if (shouldRefreshSnapshot) {
      const freshSnapshot = buildSessionPrefixSnapshot({
        ...(effectiveResumeContextFiles !== undefined
          ? { contextFiles: effectiveResumeContextFiles }
          : {}),
        ...(effectiveResumeSkills !== undefined
          ? { skills: effectiveResumeSkills }
          : {}),
        ...(effectiveResumeTools !== undefined
          ? { tools: effectiveResumeTools }
          : {}),
        ...(effectiveResumeMcpServers !== undefined
          ? { mcpServers: effectiveResumeMcpServers }
          : {}),
      });
      this.setSessionPrefixSnapshot(managed, freshSnapshot);
      managed.pendingPrefixSnapshotRefresh = undefined;
      if (resetReason || missingBlob) {
        managed.prefixKnownState = undefined;
      }
      this.persistSessionSummary(managed);
    } else if (loadedPrefixSnapshot) {
      // Pin contextFiles & skills byte-for-byte from the session's snapshot so idle
      // eviction or Core restart never mutates the system prompt prefix.
      effectiveResumeContextFiles = loadedPrefixSnapshot.contextFiles;
      effectiveResumeSkills = loadedPrefixSnapshot.skills;

      const reconciledTools = reconcileToolsWithSnapshot(
        loadedPrefixSnapshot.tools,
        boundResumeTools,
      );
      effectiveResumeTools = reconciledTools.tools;

      const reconciledMcp = reconcileMcpServersWithSnapshot(
        loadedPrefixSnapshot.mcpServerOrder,
        latestResumeMcpServers,
      );
      effectiveResumeMcpServers = reconciledMcp.mcpServers;

      if (reconciledTools.structuralChanged || reconciledMcp.structuralChanged) {
        this.setSessionPrefixSnapshot(managed, {
          ...loadedPrefixSnapshot,
          ...(reconciledTools.updatedSnapshotTools !== undefined
            ? { tools: reconciledTools.updatedSnapshotTools }
            : {}),
          ...(reconciledMcp.updatedOrder !== undefined
            ? { mcpServerOrder: reconciledMcp.updatedOrder }
            : {}),
        });
        this.persistSessionSummary(managed);
      }
    }

    const stableBridgeKey =
      managed.mcpBridgeKey ?? deriveStableMcpSessionKey(managed.id);
    const bridged = await this.prepareMcpServersWithToolsBridge(
      runtime,
      managed.cwd,
      effectiveResumeMcpServers,
      effectiveResumeTools,
      stableBridgeKey,
    );
    managed.mcpBridgeDisposer?.();
    if (bridged.bridge) {
      managed.mcpBridgeKey = bridged.bridge.sessionKey;
    }
    managed.mcpBridgeSession = bridged.bridge;
    managed.mcpBridgeDisposer = bridged.bridge?.dispose;

    const resumeAllowedWriteRoots = this.collectSessionWriteRoots(
      managed.cwd,
      managed,
      managed.worktree?.enabled ? [managed.worktree.projectWorktreeDir] : undefined,
      managed.parentSessionId,
    );

    let effectiveResumeMetadata = managed.metadata;
    if (isSubagent) {
      const existingPromptCwd =
        typeof effectiveResumeMetadata?.promptCwd === "string"
          ? effectiveResumeMetadata.promptCwd.trim()
          : "";
      if (!existingPromptCwd) {
        const isIsolatedWorktree =
          typeof effectiveResumeMetadata?.isolatedWorktree === "string" &&
          effectiveResumeMetadata.isolatedWorktree.trim().length > 0;
        const fallbackPromptCwd = isIsolatedWorktree
          ? (managed.projectCwd ?? managed.cwd)
          : managed.cwd;
        if (fallbackPromptCwd) {
          effectiveResumeMetadata = {
            ...(effectiveResumeMetadata ?? {}),
            promptCwd: fallbackPromptCwd,
          };
          managed.metadata = effectiveResumeMetadata;
        }
      }
    }

    const sessionOpts: SessionOptions = {
      cwd: managed.cwd,
      ...(managed.model ? { model: managed.model } : {}),
      ...(managed.thinkingLevel ? { thinkingLevel: managed.thinkingLevel } : {}),
      ...(fallbackPrompt ? { systemPrompt: fallbackPrompt } : {}),
      ...(bridged.mcpServers !== undefined
        ? { mcpServers: bridged.mcpServers }
        : {}),
      ...(effectiveResumeSkills !== undefined
        ? { skills: effectiveResumeSkills }
        : {}),
      ...(effectiveResumeContextFiles !== undefined
        ? { contextFiles: effectiveResumeContextFiles }
        : {}),
      ...(effectiveResumeTools !== undefined ? { tools: effectiveResumeTools } : {}),
      ...(resumeAllowedWriteRoots.length > 0
        ? { allowedWriteRoots: resumeAllowedWriteRoots }
        : {}),
      ...(effectiveResumeMetadata ? { metadata: effectiveResumeMetadata } : {}),
      permissionMode: managed.permissionMode,
      evaluateToolPermission: this.buildToolPermissionEvaluator(
        () => managed,
        managed.cwd,
        resumeAllowedWriteRoots,
        managed.parentSessionId,
      ),
      acquireExecSlot: this.buildExecSlotAcquirer(() => managed.id, managed.cwd),
      compaction: this.getCompactionConfig(managed.cwd),
      promptCache: this.buildRuntimePromptCacheConfig(
        managed.cwd,
        Boolean(managed.parentSessionId),
      ),
      onBackgroundUsage: this.buildBackgroundUsageHandler(() => managed.id),
      ...(initialCacheFingerprint && !managed.freshRuntimeOnNextStart
        ? { initialCacheFingerprint }
        : {}),
      ...this.buildCacheTelemetryCallbacks(() => managed.id),
    };

    if (managed.freshRuntimeOnNextStart) {
      managed.freshRuntimeOnNextStart = false;
      const fresh = await runtime.createSession(sessionOpts);
      if (resetReason) {
        fresh.markExpectedPrefixReset?.(resetReason);
      }
      managed.runtimeSession = fresh;
      managed.runtimeSessionId = fresh.ref.sessionId;
      managed.needsContextRebuild = false;
      managed.movedFromCwd = undefined;
      await this.persistSessionSummaryAsync(managed);
      return fresh;
    }

    try {
      const resumed = await runtime.resumeSession(
        {
          runtimeId: managed.runtimeId,
          sessionId: managed.runtimeSessionId ?? managed.id,
          cwd: managed.cwd,
        },
        sessionOpts,
      );
      if (resetReason) {
        resumed.markExpectedPrefixReset?.(resetReason);
      }
      managed.runtimeSession = resumed;
      return resumed;
    } catch (err: unknown) {
      logIgnoredError("runtime.resumeSession", err);
      const recreated = await runtime.createSession(sessionOpts);
      if (resetReason) {
        recreated.markExpectedPrefixReset?.(resetReason);
      }
      managed.runtimeSession = recreated;
      managed.runtimeSessionId = recreated.ref.sessionId;
      const sessionHadPriorActivity =
        options?.hadPriorActivity ?? managed.hasActivity;
      if (sessionHadPriorActivity) {
        const shouldNotifyDegraded = !managed.needsContextRebuild;
        managed.needsContextRebuild = true;
        if (shouldNotifyDegraded) {
          await this.emitContextDegradedNotice(managed);
        }
      }
      await this.persistSessionSummaryAsync(managed);
      return recreated;
    }
  }

  /**
   * Builds a concise transcript summary from persisted SQLite events when the
   * underlying runtime could not restore its native disk session after a restart.
   */
  private async buildContextRecoveryPrefix(
    sessionId: string,
  ): Promise<string | undefined> {
    const store = this.getStore();
    if (!store) {
      return undefined;
    }
    try {
      const tailRaw = await store.events.read({
        streamId: sessionId,
        order: "desc",
        limit: 800,
      });
      if (tailRaw.length === 0) {
        return undefined;
      }
      const events = readChronologicalTail(tailRaw, 800);
      const turns: Array<{ user: string; assistant: string }> = [];
      let current: { user: string; assistant: string } | undefined;
      for (const row of events) {
        if (row.type === SESSION_USER_PROMPT_TOPIC) {
          const p = row.payload as SessionUserPromptPayload | undefined;
          const text = typeof p?.text === "string" ? p.text.trim() : "";
          if (current) {
            turns.push(current);
          }
          current = { user: text, assistant: "" };
        } else if (row.type === SESSION_EVENT_TOPIC && current) {
          const ev = (row.payload as SessionRuntimeEventPayload | undefined)?.event;
          if (ev?.type === "text.delta") {
            current.assistant += ev.text;
          }
        }
      }
      if (current) {
        turns.push(current);
      }
      // Drop the newly appended current turn (no assistant output yet at the very end)
      // if it matches the prompt being sent right now.
      const priorTurns = turns.slice(0, -1).slice(-6);
      if (priorTurns.length === 0) {
        return undefined;
      }
      const lines: string[] = [
        "<mira_recovered_context>",
        "Previous conversation history recovered after an unexpected session restart:",
      ];
      for (const turn of priorTurns) {
        if (turn.user) {
          lines.push(`User: ${turn.user.slice(0, 600)}`);
        }
        const reply = turn.assistant.trim();
        if (reply) {
          lines.push(`Assistant: ${reply.slice(0, 800)}`);
        }
      }
      lines.push("</mira_recovered_context>");
      return lines.join("\n");
    } catch (err: unknown) {
      logIgnoredError("buildContextRecoveryPrefix", err);
      return undefined;
    }
  }

  getDefaultPermissionMode(): PermissionMode {
    const mode = this.getConfigStore()?.read().permissionMode;
    return isValidPermissionMode(mode) ? mode : "default";
  }

  resolveConfiguredThinkingLevel(model?: ModelRef): ThinkingLevel | undefined {
    const cfg = this.getConfigStore()?.read();
    if (model) {
      const refStr = model.provider ? `${model.provider}/${model.id}` : model.id;
      const perModel =
        cfg?.models?.reasoningLevels?.[refStr] ??
        cfg?.models?.reasoningLevels?.[model.id];
      if (isValidThinkingLevel(perModel)) {
        return perModel;
      }
    }
    if (isValidThinkingLevel(cfg?.thinkingLevel)) {
      return cfg.thinkingLevel;
    }
    return undefined;
  }

  private async lookupModelOpenedThinkingLevels(
    model?: ModelRef,
  ): Promise<{ readonly found: boolean; readonly opened: readonly ThinkingLevel[] }> {
    if (!model) {
      return { found: false, opened: [] };
    }
    const modelSvc = this.getModelService();
    if (!modelSvc?.listModels) {
      return { found: false, opened: [] };
    }
    try {
      const list = await modelSvc.listModels({
        ...(model.provider ? { provider: model.provider } : {}),
        includeUnavailable: true,
      });
      const match = list.find(
        (m) =>
          m.id === model.id &&
          (!model.provider || !m.provider || m.provider === model.provider),
      );
      if (!match) {
        return { found: false, opened: [] };
      }
      return {
        found: true,
        opened: normalizeModelReasoningLevels(match.reasoningLevels),
      };
    } catch {
      return { found: false, opened: [] };
    }
  }

  private async resolveEffectiveThinkingForModel(
    model: ModelRef | undefined,
    desired: ThinkingLevel | undefined,
  ): Promise<ThinkingLevel | undefined> {
    const { found, opened } = await this.lookupModelOpenedThinkingLevels(model);
    if (!found) {
      return desired;
    }
    if (opened.length === 0) {
      return undefined;
    }
    return resolveThinkingLevelForModel(opened, desired);
  }

  getDefaultSystemPrompt(): string | undefined {
    const raw = this.getConfigStore()?.read().systemPrompt;
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
  }

  getPromptCacheConfig(cwd?: string): SessionPromptCacheConfig {
    const layered = this.getLayeredConfig();
    if (layered) {
      const eff = layered.getEffectiveConfig(cwd);
      return {
        retention: eff.promptCache.retention,
        warming: eff.promptCache.warming,
        idleMaxMinutes: eff.promptCache.idleMaxMinutes,
      };
    }
    return resolvePromptCacheConfig(this.getConfigStore()?.read() ?? {});
  }

  private buildRuntimePromptCacheConfig(
    cwd: string | undefined,
    isChildSession: boolean,
  ): SessionPromptCacheConfig {
    const base = this.getPromptCacheConfig(cwd);
    return isChildSession ? { ...base, idleWarming: false } : base;
  }

  private buildUsageEventMeta(managed: ManagedSession): SessionUsageEventMeta {
    const projectCwd = (managed.projectCwd || managed.cwd || "").trim();
    const provider = managed.model?.provider?.trim();
    const model =
      managed.servedModel &&
      managed.model?.id &&
      managed.servedModel.via === managed.model.id
        ? managed.servedModel.id.trim()
        : managed.model?.id?.trim();
    const title = managed.title?.trim();
    return {
      ...(projectCwd ? { projectCwd } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(title ? { title } : {}),
    };
  }

  private buildBackgroundUsageHandler(
    getSessionId: () => string | undefined,
  ): NonNullable<SessionOptions["onBackgroundUsage"]> {
    return ({ tokens, cost }) => {
      const sessionId = getSessionId();
      if (!sessionId) return;
      const managed = this.sessions.get(sessionId);
      if (!managed || managed.status === "disposed") return;
      const event: RuntimeEvent = {
        type: "usage",
        tokens,
        ...(cost !== undefined ? { cost } : {}),
        background: true,
      };
      const payload: SessionRuntimeEventPayload = {
        sessionId,
        event,
        usageMeta: this.buildUsageEventMeta(managed),
      };
      this.kernel.events.emit(SESSION_EVENT_TOPIC, payload);
      const store = this.getStore();
      if (store) {
        void store.events
          .append({
            type: SESSION_EVENT_TOPIC,
            streamId: sessionId,
            payload,
          })
          .catch((err: unknown) => {
            logIgnoredError("events.append.backgroundUsage", err);
          });
      }
    };
  }

  getCompactionConfig(cwd?: string): SessionCompactionConfig & {
    readonly methodOrder: readonly ("remote" | "handoff" | "shake" | "soft")[];
    readonly shake: { readonly minResultChars: number; readonly keepRecentTurns: number };
    readonly smartShake: { readonly mode: SmartShakeMode };
  } {
    const layered = this.getLayeredConfig();
    if (layered) {
      const eff = layered.getEffectiveConfig(cwd);
      return {
        enabled: eff.compaction.enabled,
        thresholdPercent: eff.compaction.thresholdPercent,
        keepRecentTokens: eff.compaction.keepRecentTokens,
        methodOrder: [...eff.compaction.methodOrder],
        shake: {
          minResultChars: eff.compaction.shake.minResultChars,
          keepRecentTurns: eff.compaction.shake.keepRecentTurns,
        },
        smartShake: {
          mode: eff.compaction.smartShake.mode,
        },
      };
    }
    const cfg = this.getConfigStore()?.read();
    const resolved = resolveCompactionConfig(cfg ?? {});
    const rawComp =
      cfg && typeof cfg.compaction === "object" && cfg.compaction !== null
        ? (cfg.compaction as Record<string, unknown>)
        : {};
    const methodOrder = Array.isArray(rawComp.methodOrder)
      ? (rawComp.methodOrder.filter(
          (m): m is "remote" | "handoff" | "shake" | "soft" =>
            m === "remote" || m === "handoff" || m === "shake" || m === "soft",
        ))
      : (["shake", "remote", "handoff", "soft"] as const);
    const rawShake =
      typeof rawComp.shake === "object" && rawComp.shake !== null
        ? (rawComp.shake as Record<string, unknown>)
        : {};
    return {
      ...resolved,
      methodOrder: methodOrder.length > 0 ? methodOrder : ["shake", "remote", "handoff", "soft"],
      shake: {
        minResultChars:
          typeof rawShake.minResultChars === "number" ? rawShake.minResultChars : 4000,
        keepRecentTurns:
          typeof rawShake.keepRecentTurns === "number" ? rawShake.keepRecentTurns : 2,
      },
      smartShake: {
        mode: resolved.smartShake.mode,
      },
    };
  }

  /**
   * Resolves the configured `default` model tier when the caller did not specify
   * an explicit model ("Auto" mode). Never silently falls back to an arbitrary model
   * when no default tier is configured or when the configured tier model is missing.
   */
  private async resolveDefaultTierModel(
    cwd?: string,
    runtimeId?: string,
  ): Promise<{ readonly model: ModelRef; readonly thinkingLevel?: ThinkingLevel } | undefined> {
    const modelSvc = this.getModelService();
    if (!modelSvc?.getTiers) {
      return undefined;
    }

    try {
      const tiers = await modelSvc.getTiers(
        cwd,
        runtimeId ? { runtimeId } : undefined,
      );
      const defaultTier = tiers.find((t) => t.tier === "default");
      if (defaultTier?.available && defaultTier.model) {
        const candidateModel: ModelRef = {
          id: defaultTier.model.id,
          ...(defaultTier.model.provider
            ? { provider: defaultTier.model.provider }
            : {}),
        };
        if (modelSvc.assertModelAvailable) {
          try {
            await modelSvc.assertModelAvailable(
              candidateModel,
              runtimeId ? { runtimeId } : undefined,
            );
          } catch {
            return undefined;
          }
        }
        return {
          model: candidateModel,
          ...(defaultTier.thinkingLevel
            ? { thinkingLevel: defaultTier.thinkingLevel }
            : {}),
        };
      }
    } catch (err: unknown) {
      logIgnoredError("resolveDefaultModel", err);
    }

    return undefined;
  }

  /**
   * If a session has no model yet, tries to bind the currently configured `default`
   * tier model before starting a prompt (e.g. after the user configures a default
   * model and retries an existing session). When in Team Mode and no `default` tier
   * is configured, falls back to the lead candidate pool.
   */
  async ensureSessionModel(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.status === "disposed" || managed.model) {
      return;
    }
    let resolved:
      | {
          readonly model: ModelRef;
          readonly thinkingLevel?: ThinkingLevel;
          readonly leadRouting?: SessionLeadRoutingInfo;
        }
      | undefined;
    if (managed.leadGoverned) {
      resolved = await this.selectLeadCandidateForTask(
        managed.cwd,
        "",
        this.isSessionTeamModeOn(managed),
        managed.runtimeId,
      );
      if (!resolved && this.getModelService()?.getLeadCandidates) {
        await this.throwNoLeadCandidateAvailable(managed.cwd, managed.runtimeId);
      }
    } else {
      resolved = await this.resolveDefaultTierModel(managed.cwd, managed.runtimeId);
      if (!resolved && !managed.parentSessionId && this.isSessionTeamModeOn(managed)) {
        resolved = await this.selectLeadCandidateForTask(
          managed.cwd,
          "",
          true,
          managed.runtimeId,
        );
      }
    }
    if (!resolved) {
      return;
    }
    if (managed.runtimeSession) {
      await managed.runtimeSession.setModel(resolved.model);
    }
    managed.model = resolved.model;
    if (resolved.leadRouting) {
      managed.leadRouting = resolved.leadRouting;
      if (managed.leadGoverned && resolved.leadRouting.candidate) {
        managed.governedLeadCandidate = resolved.leadRouting.candidate;
      }
    }
    managed.toolsDirty = true;
    if (managed.status !== "running") {
      await this.refreshRuntimeToolsIfDirty(managed);
    }
    if (!managed.thinkingLevel && resolved.thinkingLevel) {
      const effectiveThinking = await this.resolveEffectiveThinkingForModel(
        resolved.model,
        resolved.thinkingLevel,
      );
      if (effectiveThinking) {
        await managed.runtimeSession?.setThinkingLevel?.(effectiveThinking);
        managed.thinkingLevel = effectiveThinking;
      }
    }
    this.getModelService()?.recordRecentModel?.(
      resolved.model.provider
        ? `${resolved.model.provider}/${resolved.model.id}`
        : resolved.model.id,
    );
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
  }

  getRuntimeId(): string {
    return this.getRuntimeService().getConfiguredRuntimeId();
  }

  getRuntimeCapabilities(runtimeId?: string): RuntimeCapabilities {
    if (runtimeId) {
      const rt = this.getRuntimeService().get(runtimeId);
      if (rt) {
        return rt.capabilities();
      }
    }
    return this.getRuntime().capabilities();
  }

  /** Runtimes already reported as dropping `turnContext`; one warning per runtime per process. */
  private readonly turnContextWarned = new Set<string>();

  /**
   * Makes the per-turn context gap visible instead of silent: a runtime that does not declare
   * `turnContext` drops presence / permission / hard-gate hints for every turn.
   */
  private warnIfTurnContextUnsupported(runtimeId: string): void {
    if (this.turnContextWarned.has(runtimeId)) return;
    const caps = this.getRuntimeService().get(runtimeId)?.capabilities();
    if (!caps || caps.turnContext === true) return;
    this.turnContextWarned.add(runtimeId);
    console.warn(
      `[session-service] runtime "${runtimeId}" does not support per-turn context; presence, permission and hard-gate hints are not delivered to the model`,
    );
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    return this.getRuntime().listModels();
  }

  private parseLeadFallbackModelSpec(
    raw: string,
  ): { readonly model: ModelRef; readonly thinkingLevel?: ThinkingLevel } | undefined {
    let cleaned = raw.trim();
    if (!cleaned) return undefined;
    let thinkingLevel: ThinkingLevel | undefined;
    const lastColon = cleaned.lastIndexOf(":");
    if (lastColon > 0) {
      const suffix = cleaned.slice(lastColon + 1).trim();
      if (isValidThinkingLevel(suffix)) {
        thinkingLevel = suffix;
        cleaned = cleaned.slice(0, lastColon).trim();
      }
    }
    const slashIdx = cleaned.indexOf("/");
    if (slashIdx <= 0 || slashIdx >= cleaned.length - 1) {
      return undefined;
    }
    const provider = cleaned.slice(0, slashIdx).trim();
    const id = cleaned.slice(slashIdx + 1).trim();
    if (!provider || !id) return undefined;
    return {
      model: { provider, id },
      ...(thinkingLevel ? { thinkingLevel } : {}),
    };
  }

  /**
   * Selects the initial lead model for a start-work or team-mode session from
   * `session.leadCandidates` using the lightweight `fast` router model when >= 2
   * candidates are available. Verifies runtime availability with the same criteria
   * as execution and falls back across remaining candidates / per-candidate fallbacks
   * when a candidate is unavailable in the target runtime.
   */
  private async selectLeadCandidateForTask(
    cwd: string,
    taskContext: string,
    teamModeActive = false,
    runtimeId?: string,
  ): Promise<
    | {
        readonly model: ModelRef;
        readonly thinkingLevel?: ThinkingLevel;
        readonly leadRouting: SessionLeadRoutingInfo;
      }
    | undefined
  > {
    const modelSvc = this.getModelService();
    if (!modelSvc?.getLeadCandidates) return undefined;
    let leadView: Awaited<ReturnType<NonNullable<SessionModelServiceLike["getLeadCandidates"]>>>;
    try {
      leadView = await modelSvc.getLeadCandidates(
        cwd,
        runtimeId ? { runtimeId } : undefined,
      );
    } catch {
      return undefined;
    }
    const enabled = leadView.candidates.filter((c) => c.enabled !== false);
    const quotaSkipped = enabled.filter((c) => c.quotaExhausted).map((c) => c.model);

    interface EffectiveLeadCandidate {
      readonly model: string;
      readonly when?: string;
      readonly resolvedModel: ModelRef;
      readonly resolvedModelDisplayName?: string;
      readonly thinkingLevel?: ThinkingLevel;
      readonly fallbackModelSpec?: string;
    }

    const available: EffectiveLeadCandidate[] = [];
    for (const c of enabled) {
      if (c.available && c.resolvedModel) {
        available.push({
          model: c.model,
          ...(c.when ? { when: c.when } : {}),
          resolvedModel: c.resolvedModel,
          ...(c.resolvedModelDisplayName
            ? { resolvedModelDisplayName: c.resolvedModelDisplayName }
            : {}),
          ...(c.thinkingLevel ? { thinkingLevel: c.thinkingLevel } : {}),
        });
        continue;
      }
      // Primary candidate is unavailable or blocked: check its own fallbacks list.
      if (Array.isArray(c.fallbacks) && c.fallbacks.length > 0) {
        for (const fb of c.fallbacks) {
          if (!fb.available) continue;
          const parsedFb = this.parseLeadFallbackModelSpec(fb.model);
          if (parsedFb) {
            available.push({
              model: c.model,
              ...(c.when ? { when: c.when } : {}),
              resolvedModel: parsedFb.model,
              ...(parsedFb.thinkingLevel ?? c.thinkingLevel
                ? { thinkingLevel: parsedFb.thinkingLevel ?? c.thinkingLevel }
                : {}),
              fallbackModelSpec: fb.model,
            });
            break;
          }
        }
      }
    }
    if (available.length === 0) return undefined;

    const verifyAndPick = async (
      preferredIdx: number,
      baseInfo: Omit<SessionLeadRoutingInfo, "candidate" | "quotaSkipped" | "candidateCount">,
    ) => {
      const orderedIndices: number[] = [preferredIdx];
      for (let i = 0; i < available.length; i += 1) {
        if (i !== preferredIdx) orderedIndices.push(i);
      }
      for (const idx of orderedIndices) {
        const cand = available[idx]!;
        if (modelSvc.assertModelAvailable) {
          try {
            await modelSvc.assertModelAvailable(
              cand.resolvedModel,
              runtimeId ? { runtimeId } : undefined,
            );
          } catch {
            continue;
          }
        }
        const degraded = idx !== preferredIdx;
        return {
          model: cand.resolvedModel,
          ...(cand.thinkingLevel ? { thinkingLevel: cand.thinkingLevel } : {}),
          leadRouting: {
            ...baseInfo,
            ...(degraded ? { mode: "fallback" as const } : {}),
            candidateCount: available.length,
            candidate: cand.model,
            ...(quotaSkipped.length > 0 ? { quotaSkipped } : {}),
          },
        };
      }
      return undefined;
    };

    if (available.length === 1 || !taskContext.trim()) {
      return verifyAndPick(0, { mode: "default" });
    }

    const candidateLines = available.map((c, idx) => {
      const namePart = c.resolvedModelDisplayName
        ? `${c.model} (${c.resolvedModelDisplayName})`
        : c.model;
      const condPart =
        c.when ?? (idx === 0 ? "常规默认首选（未命中其他特定条件时选此项）" : "高阶或特定场景候选主控");
      return `${idx}: ${namePart} — 适用条件: ${condPart}`;
    });
    const routerSystemPrompt = [
      "你是轻量前置选模路由器，负责在启动任务前从用户的「主控候选模型列表」中选出最合适的 1 个主控模型。",
      "请结合任务摘要、复杂度、风险面以及每个候选的「适用条件」做出选择；若无明显匹配更后方候选的特征，优先选 0（默认首选）。",
      '只输出单行 JSON，禁止任何额外解释或代码块：{"index": <数字编号>, "reason": "<18字以内简短中文理由>"}',
    ].join("\n");
    const routerUserPrompt = [
      `团队模式: ${teamModeActive ? "开启（主控负责拆解规划与调度子代理）" : "标准（单会话或按需派发）"}`,
      "候选主控模型列表：",
      ...candidateLines,
      "",
      "本次开工任务摘要：",
      taskContext.trim().slice(0, 1400),
    ].join("\n");

    const timeoutMs = Math.max(200, leadView.routerTimeoutMs || 8000);
    const routerRes = await this.runRoleModelPrompt(
      leadView.routerRole || "fast",
      cwd,
      routerSystemPrompt,
      routerUserPrompt,
      undefined,
      timeoutMs,
      leadView.routerConfiguredModel,
    );
    const parsed = routerRes
      ? parseLeadRouterJsonDecision(routerRes.text, available.length)
      : null;
    if (parsed && available[parsed.index]) {
      return verifyAndPick(parsed.index, {
        mode: "preflight",
        ...(routerRes?.model ? { routerModel: routerRes.model } : {}),
        ...(parsed.reason ? { reason: parsed.reason } : {}),
      });
    }

    return verifyAndPick(0, { mode: "fallback" });
  }

  private async inspectLeadCandidatePool(
    cwd: string,
    runtimeId?: string,
  ): Promise<{
    readonly candidates: readonly {
      readonly model: string;
      readonly when?: string;
      readonly enabled: boolean;
      readonly available: boolean;
      readonly resolvedModel?: ModelRef;
      readonly thinkingLevel?: ThinkingLevel;
      readonly quotaExhausted?: boolean;
      readonly unavailableReason?: "disabled" | "quota" | "auth" | "cooling" | "missing";
      readonly unavailableReasonText?: string;
    }[];
    readonly hasModelService: boolean;
  }> {
    const modelSvc = this.getModelService();
    if (modelSvc?.getLeadCandidates) {
      const leadView = await modelSvc.getLeadCandidates(
        cwd,
        runtimeId ? { runtimeId } : undefined,
      );
      return {
        hasModelService: true,
        candidates: leadView.candidates.map((c) => {
          const enabled = c.enabled !== false;
          let unavailableReason:
            | "disabled"
            | "quota"
            | "auth"
            | "cooling"
            | "missing"
            | undefined;
          let unavailableReasonText: string | undefined;
          if (!enabled) {
            unavailableReason = "disabled";
            unavailableReasonText = "禁用";
          } else if (c.quotaExhausted) {
            unavailableReason = "quota";
            unavailableReasonText = "额度耗尽";
          } else if (!c.available && c.health) {
            const isAuth = c.health.kind === "auth-or-region";
            unavailableReason = isAuth ? "auth" : "cooling";
            unavailableReasonText = isAuth ? "登录失效或地区受限" : "冷却或暂停中";
          } else if (!c.available) {
            unavailableReason = "missing";
            unavailableReasonText = "模型不存在";
          }
          return {
            model: c.model,
            ...(c.when ? { when: c.when } : {}),
            enabled,
            available: enabled && c.available,
            ...(c.resolvedModel ? { resolvedModel: c.resolvedModel } : {}),
            ...(c.thinkingLevel ? { thinkingLevel: c.thinkingLevel } : {}),
            ...(c.quotaExhausted ? { quotaExhausted: true } : {}),
            ...(unavailableReason ? { unavailableReason } : {}),
            ...(unavailableReasonText ? { unavailableReasonText } : {}),
          };
        }),
      };
    }
    const layered = readLeadCandidatesLayeredConfig(this.getConfigStore(), cwd);
    return {
      hasModelService: false,
      candidates: layered.candidates.map((c) => {
        const enabled = c.enabled !== false;
        return {
          model: c.model,
          ...(c.when ? { when: c.when } : {}),
          enabled,
          available: enabled,
          ...(!enabled
            ? { unavailableReason: "disabled" as const, unavailableReasonText: "禁用" }
            : {}),
        };
      }),
    };
  }

  private async validateGovernedLeadModel(
    cwd: string,
    requestedModel: ModelRef,
    requestedThinkingLevel: ThinkingLevel | undefined,
    operatorInitiated: boolean,
    runtimeId?: string,
  ): Promise<{
    readonly model: ModelRef;
    readonly thinkingLevel?: ThinkingLevel;
    readonly matchedCandidateSpec?: string;
  }> {
    const overrideCfg = readLeadModelOverrideParityConfig(this.getConfigStore(), cwd);
    const pool = await this.inspectLeadCandidatePool(cwd, runtimeId);
    const enabledCandidates = pool.candidates.filter((c) => c.enabled);
    const approvedEntries: ApprovedModelEntry[] = enabledCandidates.map((c) => ({
      spec: c.model,
      ...(c.resolvedModel ? { resolvedModel: c.resolvedModel } : {}),
      ...(c.thinkingLevel ? { thinkingLevel: c.thinkingLevel } : {}),
      source: "candidate",
    }));

    const check = checkApprovedModelOverride({
      requested: requestedModel,
      ...(requestedThinkingLevel ? { requestedThinkingLevel } : {}),
      enabled: overrideCfg.enabled,
      operatorInitiated,
      approvedEntries,
      allow: overrideCfg.allow,
    });

    if (!check.allowed) {
      const requestedSpec =
        check.requestedSpec ??
        (requestedModel.provider
          ? `${requestedModel.provider}/${requestedModel.id}`
          : requestedModel.id);
      const candidateData = pool.candidates.map((c) => ({
        model: c.model,
        ...(c.when ? { when: c.when } : {}),
        enabled: c.enabled,
        available: c.available,
        ...(c.unavailableReason ? { unavailableReason: c.unavailableReason } : {}),
      }));
      const enabledModelsSummary = enabledCandidates
        .map((c) => `${c.model}${c.when ? `（${c.when}）` : ""}`)
        .join("、");

      if (check.reasonCode === "disabled") {
        throw new AppError(
          "LEAD_MODEL_NOT_ALLOWED",
          -32010,
          `单次指定主控模型（"${requestedSpec}"）默认关闭（session.leadModelOverride.enabled=false）。请省略 model 由 Mira 在候选列表里选；需要固定模型请先加进主控候选列表。${enabledModelsSummary ? ` 当前启用候选：${enabledModelsSummary}。` : ""}`,
          {
            reason: "override_disabled",
            requestedModel: requestedSpec,
            overrideEnabled: false,
            operatorInitiated: false,
            candidates: candidateData,
            allow: overrideCfg.allow,
            hint: "省略 model 由 Mira 在候选列表里选；需要固定模型请先加进主控候选列表。",
          },
        );
      }

      const disabledMatch = checkApprovedModelOverride({
        requested: requestedModel,
        enabled: true,
        approvedEntries: pool.candidates
          .filter((c) => !c.enabled)
          .map((c) => ({
            spec: c.model,
            ...(c.resolvedModel ? { resolvedModel: c.resolvedModel } : {}),
          })),
      }).allowed;

      throw new AppError(
        "LEAD_MODEL_NOT_ALLOWED",
        -32010,
        disabledMatch
          ? `主控模型 "${requestedSpec}" 在主控候选列表中已被禁用。请省略 model 由 Mira 在启用候选列表里选，或在设置中启用该候选。${enabledModelsSummary ? ` 当前启用候选：${enabledModelsSummary}。` : ""}`
          : `主控模型 "${requestedSpec}" 不在启用的主控候选列表或允许白名单（session.leadModelOverride.allow）中。请省略 model 由 Mira 在候选列表里选；需要固定模型请先加进主控候选列表。${enabledModelsSummary ? ` 当前启用候选：${enabledModelsSummary}。` : ""}`,
        {
          reason: disabledMatch ? "candidate_disabled" : "not_in_pool",
          requestedModel: requestedSpec,
          overrideEnabled: overrideCfg.enabled,
          operatorInitiated,
          candidates: candidateData,
          allow: overrideCfg.allow,
          hint: "省略 model 由 Mira 在候选列表里选；或改用启用候选列表中的模型，或将其加入 session.leadCandidates / session.leadModelOverride.allow。",
        },
      );
    }

    const resolvedModel: ModelRef =
      !requestedModel.provider && check.matchedEntry?.resolvedModel
        ? check.matchedEntry.resolvedModel
        : requestedModel;

    return {
      model: resolvedModel,
      ...(check.effectiveThinkingLevel
        ? { thinkingLevel: check.effectiveThinkingLevel }
        : {}),
      ...(check.matchedFrom === "approved" && check.matchedEntry
        ? { matchedCandidateSpec: check.matchedEntry.spec }
        : {}),
    };
  }

  private async throwNoLeadCandidateAvailable(
    cwd: string,
    runtimeId?: string,
  ): Promise<never> {
    const overrideCfg = readLeadModelOverrideParityConfig(this.getConfigStore(), cwd);
    const pool = await this.inspectLeadCandidatePool(cwd, runtimeId);
    const candidateData = pool.candidates.map((c) => {
      const reason =
        c.unavailableReason ??
        (!c.enabled ? ("disabled" as const) : ("missing" as const));
      const reasonText =
        c.unavailableReasonText ??
        (reason === "disabled"
          ? "禁用"
          : reason === "quota"
            ? "额度耗尽"
            : "模型不存在");
      return {
        model: c.model,
        ...(c.when ? { when: c.when } : {}),
        enabled: c.enabled,
        available: false,
        unavailableReason: reason,
        unavailableReasonText: reasonText,
      };
    });
    const enabledCandidates = candidateData.filter((c) => c.enabled);
    const detail =
      candidateData.length === 0
        ? "尚未配置主控候选（session.leadCandidates 为空）"
        : candidateData
            .map((c) => `${c.model}（${c.unavailableReasonText}）`)
            .join("、");
    throw new AppError(
      "NO_LEAD_CANDIDATE_AVAILABLE",
      -32011,
      `没有可用的主控候选：${detail}。请在设置→模型中启用或补充可用的主控候选。`,
      {
        candidates: candidateData,
        enabledCandidates,
        overrideEnabled: overrideCfg.enabled,
        hint: "请检查 session.leadCandidates，确保至少有一个启用且可用的主控候选模型。",
      },
    );
  }

  async createSession(opts: CreateSessionOptions): Promise<SessionSummary> {
    const runtimeService = this.getRuntimeService();
    const configuredRuntimeId = runtimeService.getConfiguredRuntimeId();
    let targetRuntimeId =
      opts.runtimeId?.trim() ||
      (opts.model
        ? this.getModelService()?.resolveRuntimeIdForModel?.(
            opts.model,
            configuredRuntimeId,
          )
        : undefined) ||
      configuredRuntimeId;
    let runtime = await runtimeService.ensureAvailable(targetRuntimeId);
    const capSvc = this.kernel.services.tryGet<{
      resolveForSession?(
        cwd: string,
        options?: {
          readonly model?: ModelRef;
          readonly runtimeId?: string;
        },
      ): Promise<{
        readonly mcpServers: SessionOptions["mcpServers"];
        readonly skills: SessionOptions["skills"];
        readonly contextFiles: SessionOptions["contextFiles"];
        readonly tools: SessionOptions["tools"];
        readonly permissionMode?: PermissionMode;
        readonly model?: ModelRef;
      }>;
      buildSessionTools?(listCtx?: {
        readonly cwd?: string;
        readonly model?: ModelRef;
        readonly runtimeId?: string;
      }): Promise<SessionOptions["tools"]>;
    }>("capabilities");
    let resolvedCaps = capSvc?.resolveForSession
      ? await capSvc.resolveForSession(opts.cwd, {
          ...(opts.model ? { model: opts.model } : {}),
          runtimeId: targetRuntimeId,
        })
      : undefined;

    const rawParentSessionId =
      typeof opts.metadata?.parentSessionId === "string" &&
      opts.metadata.parentSessionId.trim().length > 0 &&
      opts.metadata.parentSessionId !== "default"
        ? opts.metadata.parentSessionId.trim()
        : undefined;

    const modelSource: ModelSource = opts.model ? "explicit" : "auto";
    const teamModeSvc = this.kernel.services.tryGet<{
      readonly isTeamModeOn?: (
        sessionId?: string,
        cwdOverride?: string,
      ) => boolean;
      readonly getStatus?: (sessionId?: string, cwdOverride?: string) => TeamModeState;
      readonly setMode?: (input: {
        readonly sessionId?: string;
        readonly mode?: TeamModeValue;
        readonly tier?: TeamTierValue;
        readonly manual?: boolean;
        readonly actor?: "user" | "lead" | "system";
        readonly userLocked?: boolean;
        readonly source?: TeamModeSource;
        readonly cwd?: string;
      }) => Promise<TeamModeState>;
    }>("teamMode");
    const explicitTeamMode =
      typeof opts.teamMode === "boolean"
        ? opts.teamMode
        : opts.preflightRouting?.teamMode;
    const projectDefaultTeamOn =
      !rawParentSessionId &&
      teamModeSvc?.getStatus?.("default", opts.cwd || ".")?.mode === "on";
    const teamActiveForNewSession = Boolean(
      !rawParentSessionId &&
        (explicitTeamMode !== undefined ? explicitTeamMode : projectDefaultTeamOn),
    );

    const isSecretary = opts.metadata?.role === "secretary";
    const hasDispatchOriginMarker =
      (typeof opts.metadata?.dispatchSource === "string" &&
        opts.metadata.dispatchSource.trim().length > 0) ||
      opts.metadata?.leadGoverned === true ||
      opts.rigorPredictionInput?.source === "github-start" ||
      opts.rigorPredictionInput?.source === "github-start-batch" ||
      opts.rigorPredictionInput?.source === "github-auto-start";
    const isLeadGoverned =
      !rawParentSessionId &&
      !isSecretary &&
      (opts.leadGoverned === true ||
        (opts.leadGoverned !== false && hasDispatchOriginMarker));

    const modelSvc = this.getModelService();
    let governedExplicitThinking: ThinkingLevel | undefined;
    let governedLeadCandidate: string | undefined;
    let explicitOrCapModel: ModelRef | undefined = isLeadGoverned
      ? opts.model
      : (opts.model ?? resolvedCaps?.model);

    if (isLeadGoverned && opts.model) {
      const validated = await this.validateGovernedLeadModel(
        opts.cwd,
        opts.model,
        isValidThinkingLevel(opts.thinkingLevel) ? opts.thinkingLevel : undefined,
        opts.operatorInitiated === true,
        targetRuntimeId,
      );
      explicitOrCapModel = validated.model;
      governedExplicitThinking = validated.thinkingLevel;
      governedLeadCandidate = validated.matchedCandidateSpec;
    }

    let executionPlan: ModelExecutionPlan | undefined;
    if (explicitOrCapModel) {
      if (modelSvc?.resolveExecutionPlan) {
        executionPlan = await modelSvc.resolveExecutionPlan(explicitOrCapModel, {
          preferredRuntimeId: targetRuntimeId,
        });
        explicitOrCapModel = executionPlan.target;
        if (executionPlan.runtimeId && executionPlan.runtimeId !== targetRuntimeId) {
          targetRuntimeId = executionPlan.runtimeId;
          runtime = await runtimeService.ensureAvailable(targetRuntimeId);
          resolvedCaps = capSvc?.resolveForSession
            ? await capSvc.resolveForSession(opts.cwd, {
                model: explicitOrCapModel,
                runtimeId: targetRuntimeId,
              })
            : resolvedCaps;
        }
      }
      if (modelSvc?.assertModelAvailable) {
        // Preflight model availability BEFORE creating any worktree, runtime session,
        // or persisted session record so unavailable explicit models never leave orphan
        // `status=error` sessions behind.
        await modelSvc.assertModelAvailable(explicitOrCapModel, {
          runtimeId: targetRuntimeId,
        });
      }
    }

    // Model selection & fallback order (auto mode):
    // - Governed lead sessions (`isLeadGoverned`): MUST pick exclusively from enabled
    //   `session.leadCandidates` (never fall back to `models.tiers.default`); reject with
    //   `NO_LEAD_CANDIDATE_AVAILABLE` when none are usable.
    // - Non-governed Team mode or explicit `preflightRouting.enabled`: lead candidate pool first,
    //   then fall back to `models.tiers.default` if pool is empty or all unavailable.
    // - Ordinary manual non-team sessions: `models.tiers.default` first, then fall back to lead
    //   candidate pool only when `fallbackToLeadCandidates` is requested.
    const preferLeadCandidates =
      !explicitOrCapModel &&
      !rawParentSessionId &&
      (isLeadGoverned || Boolean(opts.preflightRouting?.enabled) || teamActiveForNewSession);
    let preflightRouted:
      | Awaited<ReturnType<SessionService["selectLeadCandidateForTask"]>>
      | undefined;
    let defaultTierResolved:
      | Awaited<ReturnType<SessionService["resolveDefaultTierModel"]>>
      | undefined;

    if (!explicitOrCapModel) {
      if (isLeadGoverned) {
        preflightRouted = await this.selectLeadCandidateForTask(
          opts.cwd,
          opts.preflightRouting?.context ?? "",
          teamActiveForNewSession,
          targetRuntimeId,
        );
        if (!preflightRouted && modelSvc?.getLeadCandidates) {
          await this.throwNoLeadCandidateAvailable(opts.cwd, targetRuntimeId);
        }
        if (preflightRouted?.leadRouting.candidate) {
          governedLeadCandidate = preflightRouted.leadRouting.candidate;
        }
      } else if (preferLeadCandidates) {
        preflightRouted = await this.selectLeadCandidateForTask(
          opts.cwd,
          opts.preflightRouting?.context ?? "",
          teamActiveForNewSession,
          targetRuntimeId,
        );
        if (!preflightRouted) {
          defaultTierResolved = await this.resolveDefaultTierModel(
            opts.cwd,
            targetRuntimeId,
          );
        }
      } else {
        defaultTierResolved = await this.resolveDefaultTierModel(
          opts.cwd,
          targetRuntimeId,
        );
        if (
          !defaultTierResolved &&
          !rawParentSessionId &&
          opts.fallbackToLeadCandidates
        ) {
          preflightRouted = await this.selectLeadCandidateForTask(
            opts.cwd,
            opts.preflightRouting?.context ?? "",
            teamActiveForNewSession,
            targetRuntimeId,
          );
        }
      }
    }
    let effectiveModel =
      explicitOrCapModel ??
      preflightRouted?.model ??
      defaultTierResolved?.model;

    if (!explicitOrCapModel && effectiveModel && modelSvc?.resolveExecutionPlan) {
      executionPlan = await modelSvc.resolveExecutionPlan(effectiveModel, {
        preferredRuntimeId: targetRuntimeId,
      });
      effectiveModel = executionPlan.target;
      if (executionPlan.runtimeId && executionPlan.runtimeId !== targetRuntimeId) {
        targetRuntimeId = executionPlan.runtimeId;
        runtime = await runtimeService.ensureAvailable(targetRuntimeId);
        resolvedCaps = capSvc?.resolveForSession
          ? await capSvc.resolveForSession(opts.cwd, {
              model: effectiveModel,
              runtimeId: targetRuntimeId,
            })
          : resolvedCaps;
      }
    }
    const routedFromModel = executionPlan?.redirected
      ? executionPlan.configured
      : undefined;
    const expandedFallbacks =
      executionPlan && executionPlan.expandedFallbacks.length > 0
        ? executionPlan.expandedFallbacks
        : undefined;

    if (opts.requireAvailableModel && !effectiveModel && modelSvc) {
      throw new AppError(
        "NO_MODEL_CONFIGURED",
        -32004,
        "没有可用模型，请在设置→模型里添加",
      );
    }

    // A team lead needs Mira's team tools, delivered in-process or over the MCP bridge.
    // Checked before any worktree or session record exists.
    const runtimeCaps = runtime.capabilities();
    if (
      opts.teamMode === true &&
      !rawParentSessionId &&
      runtimeCaps.inProcessTools === false &&
      !runtimeCaps.mcp
    ) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32010,
        `Runtime "${targetRuntimeId}" cannot run team mode: it supports neither in-process tools nor MCP`,
        { runtimeId: targetRuntimeId, capability: "teamMode" },
      );
    }
    const isUntrustedCreate = this.isUntrustedOriginSession(
      undefined,
      rawParentSessionId,
      opts.metadata,
    );
    this.assertRuntimeConfinesUntrusted(
      runtimeCaps,
      targetRuntimeId,
      opts.metadata,
      isUntrustedCreate,
    );

    const resolvedWorktree =
      opts.worktree === true ? await this.resolveWorktreeState(opts.cwd) : undefined;
    const requestedWorktreeBranch =
      resolvedWorktree && typeof opts.worktreeBranch === "string"
        ? opts.worktreeBranch.trim()
        : "";
    if (isUntrustedCreate && resolvedWorktree) {
      const problem = await findUntrustedRepoProblem(resolvedWorktree.repoRoot);
      if (problem) {
        const t = createCoreTranslator(this.getConfigStore()?.read()?.language);
        throw new AppError(
          "UNTRUSTED_REPO_UNSAFE",
          -32004,
          t(`git.untrustedRepo.${problem}`),
          { problem },
        );
      }
    }
    const eagerWorktree =
      resolvedWorktree && requestedWorktreeBranch.length > 0
        ? await this.getGitService().ensureWorktreeForBranch(
            resolvedWorktree.repoRoot,
            requestedWorktreeBranch,
            { untrusted: isUntrustedCreate },
          )
        : undefined;
    const effectiveSessionCwd = eagerWorktree ? eagerWorktree.path : opts.cwd;
    const worktreeState =
      resolvedWorktree && eagerWorktree
        ? {
            ...resolvedWorktree,
            path: eagerWorktree.path,
            branch: eagerWorktree.branch,
            suggestedBranch: requestedWorktreeBranch,
          }
        : resolvedWorktree && requestedWorktreeBranch
          ? { ...resolvedWorktree, suggestedBranch: requestedWorktreeBranch }
          : resolvedWorktree;
    if (
      eagerWorktree &&
      effectiveSessionCwd !== opts.cwd &&
      capSvc?.resolveForSession
    ) {
      resolvedCaps = await capSvc.resolveForSession(effectiveSessionCwd, {
        ...(effectiveModel ? { model: effectiveModel } : {}),
        runtimeId: targetRuntimeId,
      });
    }
    const hasExplicitThinking = isValidThinkingLevel(opts.thinkingLevel);
    const desiredThinking = hasExplicitThinking
      ? opts.thinkingLevel
      : (governedExplicitThinking ??
        preflightRouted?.thinkingLevel ??
        this.resolveConfiguredThinkingLevel(effectiveModel) ??
        defaultTierResolved?.thinkingLevel);
    const effectiveThinkingLevel = await this.resolveEffectiveThinkingForModel(
      effectiveModel,
      desiredThinking,
    );
    const thinkingSource: ThinkingSource =
      hasExplicitThinking && effectiveThinkingLevel !== undefined
        ? "session"
        : "settings";
    const hasExplicitPermission = isValidPermissionMode(opts.permissionMode);
    const permissionSource: PermissionSource = hasExplicitPermission
      ? "session"
      : "settings";
    const rawPermissionMode: PermissionMode = hasExplicitPermission
      ? opts.permissionMode!
      : resolvedCaps?.permissionMode && isValidPermissionMode(resolvedCaps.permissionMode)
        ? resolvedCaps.permissionMode
        : this.getDefaultPermissionMode();
    const permissionMode: PermissionMode =
      isUntrustedCreate &&
      (rawPermissionMode === "turbo" || rawPermissionMode === "auto")
        ? "default"
        : rawPermissionMode;

    const secretarySvc = isSecretary
      ? this.kernel.services.tryGet<{
          buildSessionTools(
            baseTools?: SessionOptions["tools"],
            options?: {
              readonly externalIntake?: boolean;
              readonly externalInvestigation?: boolean;
              readonly intakeHandlerId?: string;
            },
          ): SessionOptions["tools"];
          buildSystemPrompt(options?: {
            readonly externalIntake?: boolean;
            readonly externalInvestigation?: boolean;
            readonly intakeHandlerId?: string;
          }): string;
        }>("secretary")
      : undefined;
    const isSubagent = Boolean(rawParentSessionId);
    const isReadOnlySubagent = Boolean(
      rawParentSessionId && opts.metadata?.readOnly === true,
    );

    let effectiveMcpServers =
      isSecretary || isUntrustedCreate ? undefined : opts.mcpServers;
    if (!isSecretary && !isSubagent && !isUntrustedCreate && resolvedCaps?.mcpServers) {
      if (!opts.mcpServers) {
        effectiveMcpServers = resolvedCaps.mcpServers;
      } else {
        const merged = new Map(
          resolvedCaps.mcpServers.map((s) => [s.name, s] as const),
        );
        for (const explicit of opts.mcpServers) {
          merged.set(explicit.name, explicit);
        }
        effectiveMcpServers = [...merged.values()];
      }
    }

    const includeOutcomeRule =
      !isSecretary &&
      !rawParentSessionId &&
      this.getSessionExperienceConfig(opts.cwd).outcome.enabled;
    const effectiveSkills = isSecretary ? [] : (opts.skills ?? resolvedCaps?.skills);
    const effectiveContextFiles = isSecretary
      ? []
      : (opts.contextFiles ?? resolvedCaps?.contextFiles);
    const modelAdaptedTools =
      !opts.tools &&
      !opts.model &&
      effectiveModel &&
      capSvc?.buildSessionTools
        ? await capSvc.buildSessionTools({
            cwd: effectiveSessionCwd,
            model: effectiveModel,
            runtimeId: targetRuntimeId,
          })
        : resolvedCaps?.tools;
    const effectiveTools = await this.selectSessionTools(opts.tools ?? modelAdaptedTools, {
      metadata: opts.metadata,
      cwd: effectiveSessionCwd,
      hasParent: Boolean(opts.metadata?.parentSessionId),
      includeOutcomeRule,
      teamFilter: { teamModeOn: teamActiveForNewSession },
      untrustedOrigin: isUntrustedCreate,
      getWorktreeRoot: () =>
        (createdCanonicalId ? this.sessions.get(createdCanonicalId)?.cwd : undefined) ??
        effectiveSessionCwd,
    });
    const explicitAllowedWriteRoots = worktreeState
      ? [
          ...(opts.allowedWriteRoots ?? []),
          worktreeState.projectWorktreeDir,
        ]
      : opts.allowedWriteRoots;
    const effectiveAllowedWriteRoots = this.collectSessionWriteRoots(
      effectiveSessionCwd,
      undefined,
      explicitAllowedWriteRoots,
      rawParentSessionId,
    );

    const {
      worktree: _wtFlag,
      worktreeBranch: _wtBranch,
      teamMode: _teamModeFlag,
      rigor: _rigorFlag,
      rigorPredictionInput: _rigorPredInput,
      preflightRouting: _preflight,
      runtimeId: _runtimeIdFlag,
      requireAvailableModel: _requireAvailableModel,
      fallbackToLeadCandidates: _fallbackToLeadCandidates,
      systemPrompt: explicitPrompt,
      mcpServers: _mcpServersFlag,
      ...runtimeOpts
    } = opts;
    const baseSystemPrompt =
      typeof explicitPrompt === "string" && explicitPrompt.trim().length > 0
        ? explicitPrompt
        : this.getDefaultSystemPrompt();
    const createToolNames = (
      runtime.capabilities().inProcessTools === false &&
      runtime.capabilities().nativeWorkspaceTools === true &&
      effectiveTools
        ? selectToolsForExternalMcpBridge(effectiveTools, runtime.capabilities())
        : effectiveTools
    )?.map((t) => t.name);
    const effectiveSystemPrompt = this.buildEffectiveSessionSystemPrompt({
      basePrompt: isSecretary ? explicitPrompt : baseSystemPrompt,
      cwd: effectiveSessionCwd,
      isSecretary,
      secretarySystemPrompt: secretarySvc?.buildSystemPrompt({
        externalIntake: opts.metadata?.externalIntake === true,
        externalInvestigation: opts.metadata?.externalInvestigation === true,
        ...(typeof opts.metadata?.intakeHandlerId === "string"
          ? { intakeHandlerId: opts.metadata.intakeHandlerId }
          : {}),
      }),
      ...(createToolNames ? { availableTools: createToolNames } : {}),
      readOnly: isReadOnlySubagent,
      includeOutcomeRule,
      includeStopWorkRule: !isSecretary && !isSubagent,
    });
    let createdCanonicalId: string | undefined;
    const boundCreateTools = this.bindToolsToCanonicalSession(
      () => createdCanonicalId,
      effectiveTools,
    );
    const bridged = await this.prepareMcpServersWithToolsBridge(
      runtime,
      effectiveSessionCwd,
      effectiveMcpServers,
      boundCreateTools,
    );
    const initialProjectCwd =
      resolveLinkedWorktreeMainRepoRoot(opts.cwd) ?? opts.cwd;
    let effectiveCreateMetadata = isUntrustedCreate
      ? { ...(opts.metadata ?? {}), untrustedOrigin: true }
      : opts.metadata;
    if (isSubagent) {
      const existingPromptCwd =
        typeof effectiveCreateMetadata?.promptCwd === "string"
          ? effectiveCreateMetadata.promptCwd.trim()
          : "";
      if (!existingPromptCwd && opts.cwd) {
        effectiveCreateMetadata = {
          ...(effectiveCreateMetadata ?? {}),
          promptCwd: opts.cwd,
        };
      }
    }
    const runtimeSession = await runtime.createSession({
      ...runtimeOpts,
      cwd: effectiveSessionCwd,
      ...(effectiveCreateMetadata ? { metadata: effectiveCreateMetadata } : {}),
      ...(effectiveSystemPrompt !== undefined
        ? { systemPrompt: effectiveSystemPrompt }
        : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
      ...(bridged.mcpServers !== undefined
        ? { mcpServers: bridged.mcpServers }
        : {}),
      ...(effectiveSkills !== undefined ? { skills: effectiveSkills } : {}),
      ...(effectiveContextFiles !== undefined
        ? { contextFiles: effectiveContextFiles }
        : {}),
      ...(boundCreateTools !== undefined ? { tools: boundCreateTools } : {}),
      ...(effectiveAllowedWriteRoots.length > 0
        ? { allowedWriteRoots: effectiveAllowedWriteRoots }
        : {}),
      permissionMode,
      evaluateToolPermission: this.buildToolPermissionEvaluator(
        () =>
          createdCanonicalId ? this.sessions.get(createdCanonicalId) : undefined,
        effectiveSessionCwd,
        effectiveAllowedWriteRoots,
        rawParentSessionId,
      ),
      acquireExecSlot: this.buildExecSlotAcquirer(
        () => createdCanonicalId,
        effectiveSessionCwd,
      ),
      compaction: this.getCompactionConfig(opts.cwd),
      promptCache: this.buildRuntimePromptCacheConfig(
        opts.cwd,
        Boolean(rawParentSessionId),
      ),
      onBackgroundUsage: this.buildBackgroundUsageHandler(
        () => createdCanonicalId,
      ),
      ...this.buildCacheTelemetryCallbacks(() => createdCanonicalId),
    });
    const initialPrefixSnapshot = buildSessionPrefixSnapshot({
      ...(effectiveContextFiles !== undefined
        ? { contextFiles: effectiveContextFiles }
        : {}),
      ...(effectiveSkills !== undefined ? { skills: effectiveSkills } : {}),
      ...(boundCreateTools !== undefined ? { tools: boundCreateTools } : {}),
      ...(effectiveMcpServers !== undefined
        ? { mcpServers: effectiveMcpServers }
        : {}),
    });
    const openingGitHeadSha = !rawParentSessionId
      ? readGitHeadShaFastSync(effectiveSessionCwd)
      : undefined;
    const createdAt = Date.now();
    createdCanonicalId = runtimeSession.ref.sessionId;
    const managed: ManagedSession = {
      id: runtimeSession.ref.sessionId,
      runtimeId: runtimeSession.ref.runtimeId,
      runtimeSession,
      prefixSnapshot: initialPrefixSnapshot,
      prefixSnapshotBlobKey: (() => {
        const store = this.getStore();
        return store
          ? this.ensurePrefixSnapshotBlobStored(store, initialPrefixSnapshot)
          : prefixSnapshotBlobKey(initialPrefixSnapshot);
      })(),
      cacheFingerprintLoaded: true,
      cacheInvalidations: [],
      cacheInvalidationsLoaded: true,
      ...(bridged.bridge
        ? {
            mcpBridgeKey: bridged.bridge.sessionKey,
            mcpBridgeSession: bridged.bridge,
            mcpBridgeDisposer: bridged.bridge.dispose,
          }
        : {}),
      ...(rawParentSessionId ? { parentSessionId: rawParentSessionId } : {}),
      ...(effectiveCreateMetadata ? { metadata: effectiveCreateMetadata } : {}),
      cwd: effectiveSessionCwd,
      ...(openingGitHeadSha
        ? { openingGitHeadSha, openingCwd: effectiveSessionCwd }
        : {}),
      projectCwd: initialProjectCwd,
      ...(effectiveSystemPrompt ? { systemPrompt: effectiveSystemPrompt } : {}),
      ...(worktreeState ? { worktree: worktreeState } : {}),
      allowedWriteRoots: new Set(effectiveAllowedWriteRoots),
      createdAt,
      status: "idle",
      activity: {
        state: "idle",
        since: createdAt,
        lastEventAt: createdAt,
      },
      thinkingSource,
      ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
      permissionMode,
      permissionSource,
      hasActivity: false,
      pinned: false,
      wroteFiles: false,
      archived: false,
      checkpointsLoaded: true,
      pendingApprovals: new Set(),
      pendingApprovalDetails: new Map(),
      pendingAsks: new Set(),
      queuedPrompts: [],
      checkpoints: [],
      modelSource,
      ...(opts.modelRole ? { modelRole: opts.modelRole } : {}),
      ...(isLeadGoverned ? { leadGoverned: true } : {}),
      ...(governedLeadCandidate ? { governedLeadCandidate } : {}),
      ...(opts.tools !== undefined ? { hasExplicitTools: true } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(routedFromModel ? { routedFromModel } : {}),
      ...(expandedFallbacks ? { expandedFallbacks } : {}),
      ...(preflightRouted?.leadRouting && (opts.preflightRouting?.enabled || isLeadGoverned)
        ? { leadRouting: preflightRouted.leadRouting }
        : {}),
    };
    this.registerManagedSession(managed);
    this.kernel.services
      .tryGet<UserShellService>(USER_SHELL_SERVICE_NAME)
      ?.markFreshSession(managed.id);
    if (!rawParentSessionId && opts.shape) {
      managed.metadata = {
        ...(managed.metadata ?? {}),
        teamShape: opts.shape,
      };
      (teamModeSvc as { setSessionShape?: (sid: string, shape: string) => void } | undefined)
        ?.setSessionShape?.(managed.id, opts.shape);
    }
    if (!rawParentSessionId && opts.rigor === "strict") {
      (teamModeSvc as { raiseRigor?: (sid: string, to?: "strict") => unknown } | undefined)
        ?.raiseRigor?.(managed.id, "strict");
    }
    if (!rawParentSessionId && (opts.rigorPredictionInput || opts.rigor === "strict")) {
      (
        teamModeSvc as
          | {
              recordOpeningRigorPrediction?: (
                sid: string,
                input: {
                  readonly text?: string;
                  readonly files?: readonly string[];
                  readonly labels?: readonly string[];
                  readonly raised?: "strict";
                  readonly source?:
                    | "opening"
                    | "github-start"
                    | "github-start-batch"
                    | "github-auto-start"
                    | "github-issue-triage"
                    | "session-create";
                  readonly cwd?: string;
                },
              ) => unknown;
            }
          | undefined
      )?.recordOpeningRigorPrediction?.(managed.id, {
        ...(opts.rigorPredictionInput?.text ? { text: opts.rigorPredictionInput.text } : {}),
        ...(opts.rigorPredictionInput?.files
          ? { files: opts.rigorPredictionInput.files }
          : {}),
        ...(opts.rigorPredictionInput?.labels
          ? { labels: opts.rigorPredictionInput.labels }
          : {}),
        ...(opts.rigor === "strict" ? { raised: "strict" as const } : {}),
        source: opts.rigorPredictionInput?.source ?? "session-create",
        cwd: managed.cwd,
      });
    }
    if (!rawParentSessionId && typeof opts.teamMode === "boolean" && teamModeSvc?.setMode) {
      await teamModeSvc.setMode({
        sessionId: managed.id,
        mode: opts.teamMode ? "on" : "off",
        manual: true,
        actor: "user",
        userLocked: opts.teamMode,
        source: "launch",
        cwd: managed.cwd,
      });
    }
    if (effectiveModel && !managed.parentSessionId) {
      this.getModelService()?.recordRecentModel?.(
        effectiveModel.provider
          ? `${effectiveModel.provider}/${effectiveModel.id}`
          : effectiveModel.id,
      );
    }
    if (managed.parentSessionId || managed.metadata?.isSubagent === true) {
      await this.persistSessionChain(managed.id);
    } else {
      this.persistSessionSummary(managed);
    }
    const summary = this.toSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, summary);
    return summary;
  }

  private readonly searchIndexCursor = new Map<
    string,
    { lastSeq: number; content: string }
  >();
  private static readonly MAX_SEARCH_INDEX_CURSORS = 64;

  private setSearchIndexCursor(
    sessionId: string,
    entry: { lastSeq: number; content: string },
  ): void {
    // Refresh LRU order and bound memory (each entry holds up to 120KB).
    if (this.searchIndexCursor.has(sessionId)) {
      this.searchIndexCursor.delete(sessionId);
    } else if (
      this.searchIndexCursor.size >= SessionService.MAX_SEARCH_INDEX_CURSORS
    ) {
      const oldest = this.searchIndexCursor.keys().next().value;
      if (oldest !== undefined) {
        this.searchIndexCursor.delete(oldest);
      }
    }
    this.searchIndexCursor.set(sessionId, entry);
  }

  private async syncSearchIndex(managed: ManagedSession): Promise<void> {
    const store = this.getStore();
    if (!store?.sessionSearch || managed.status === "disposed") {
      return;
    }
    try {
      let prevCursor = this.searchIndexCursor.get(managed.id);
      if (!prevCursor && store.sessionSearch.getDocState) {
        const persistedState = await store.sessionSearch.getDocState(managed.id);
        if (persistedState && persistedState.lastIndexedSeq > 0) {
          prevCursor = {
            lastSeq: persistedState.lastIndexedSeq,
            content: persistedState.content,
          };
        }
      }
      const events = await store.events.read({
        streamId: managed.id,
        ...(prevCursor ? { afterSeq: prevCursor.lastSeq } : {}),
      });
      let content = prevCursor?.content ?? "";
      let lastSeq = prevCursor?.lastSeq ?? 0;
      const maxIndexedChars = managed.parentSessionId ? 8_000 : 32_000;
      if (events.length > 0) {
        const delta = buildSearchableContent(events);
        if (delta) {
          content = content ? `${content}\n${delta}` : delta;
          if (content.length > maxIndexedChars) {
            content = content.slice(-maxIndexedChars);
          }
        }
        lastSeq = events[events.length - 1]!.seq;
      }
      const rawTitle = managed.title?.trim() ?? "";
      const agentName =
        typeof managed.metadata?.agentName === "string"
          ? managed.metadata.agentName.trim()
          : "";
      const indexedTitle = !agentName
        ? rawTitle
        : !rawTitle
          ? agentName
          : rawTitle.toLowerCase().includes(agentName.toLowerCase())
            ? rawTitle
            : `${rawTitle} ${agentName}`;
      await store.sessionSearch.upsert({
        sessionId: managed.id,
        cwd: managed.cwd,
        projectCwd: managed.projectCwd,
        title: indexedTitle,
        recap: [managed.recap?.text, managed.note?.text].filter(Boolean).join("\n"),
        content,
        updatedAt: managed.lastActiveAt ?? managed.activity.lastEventAt ?? managed.createdAt,
        lastIndexedSeq: lastSeq,
      });
      // Advance the cursor only once the document is durably indexed so a failed
      // upsert is retried with the same delta instead of dropping it.
      this.setSearchIndexCursor(managed.id, { lastSeq, content });
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(
        `[session-service] searchIndex.upsert failed for session ${managed.id}: ${detail}`,
      );
    }
  }

  /**
   * Resolves `.mira/TITLE_SYSTEM.md` (with read-only compat fallback to `.omp/TITLE_SYSTEM.md`).
   */
  resolveTitlePrompt(cwd: string): TitleSystemPromptResolution {
    const configService =
      this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    return resolveTitleSystemPrompt(cwd, configService);
  }

  /**
   * Searches sessions across projects by session ID, title, leave recap, and transcript content (E5).
   * Uses SQLite FTS5 when available, falling back to in-memory substring matching.
   */
  async searchSessions(
    query: string,
    opts?: {
      readonly includeArchived?: boolean;
      readonly limit?: number;
      readonly hasNote?: boolean;
    },
  ): Promise<readonly SessionSummary[]> {
    const trimmed = query.trim();
    const includeArchived = opts?.includeArchived === true;
    const hasNote = opts?.hasNote;
    const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
    if (!trimmed) {
      return this.listSessions({ includeArchived, hasNote }).slice(0, limit);
    }

    const matchesHasNote = (managed: ManagedSession): boolean =>
      hasNote === undefined || Boolean(managed.note) === hasNote;

    const idMatches: Array<{
      readonly managed: ManagedSession;
      readonly rank: 0 | 1 | 2;
    }> = [];
    for (const managed of this.sessions.values()) {
      if (
        managed.status === "disposed" ||
        (!includeArchived && managed.archived) ||
        !matchesHasNote(managed)
      ) {
        continue;
      }
      const rank = matchSessionIdQueryRank(managed.id, trimmed);
      if (rank !== null) {
        idMatches.push({ managed, rank });
      }
    }
    idMatches.sort(
      (a, b) =>
        a.rank - b.rank ||
        (b.managed.lastActiveAt ?? b.managed.createdAt) -
          (a.managed.lastActiveAt ?? a.managed.createdAt),
    );

    const queryTokens = trimmed
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const matchesInMemory = (managed: ManagedSession): boolean => {
      if (queryTokens.length === 0) return false;
      const agentName =
        typeof managed.metadata?.agentName === "string"
          ? managed.metadata.agentName.trim()
          : "";
      const hay = [
        managed.title ?? "",
        agentName,
        managed.recap?.text ?? "",
        managed.note?.text ?? "",
        managed.cwd,
        managed.projectCwd,
      ]
        .join("\n")
        .toLowerCase();
      return queryTokens.every((token) => hay.includes(token));
    };

    const appendInMemoryMatches = (
      out: SessionSummary[],
      seen: Set<string>,
    ): void => {
      if (out.length >= limit) return;
      const candidates = [...this.sessions.values()].sort(
        (a, b) =>
          (b.lastActiveAt ?? b.createdAt) - (a.lastActiveAt ?? a.createdAt),
      );
      for (const managed of candidates) {
        if (
          seen.has(managed.id) ||
          managed.status === "disposed" ||
          (!includeArchived && managed.archived) ||
          !matchesHasNote(managed)
        ) {
          continue;
        }
        if (matchesInMemory(managed)) {
          seen.add(managed.id);
          out.push(this.toSummary(managed));
          if (out.length >= limit) break;
        }
      }
    };

    const store = this.getStore();
    if (store?.sessionSearch) {
      const hits = await store.sessionSearch.search(trimmed, { limit });
      const snippetById = new Map<string, string>();
      for (const hit of hits) {
        if (hit.snippet) {
          snippetById.set(hit.sessionId, hit.snippet);
        }
      }

      const results: SessionSummary[] = [];
      const seen = new Set<string>();
      for (const item of idMatches) {
        if (seen.has(item.managed.id)) continue;
        seen.add(item.managed.id);
        const summary = this.toSummary(item.managed);
        const snippet = snippetById.get(item.managed.id);
        results.push(snippet ? { ...summary, searchSnippet: snippet } : summary);
        if (results.length >= limit) {
          return results;
        }
      }

      for (const hit of hits) {
        if (seen.has(hit.sessionId)) continue;
        const managed = this.sessions.get(hit.sessionId);
        if (
          !managed ||
          managed.status === "disposed" ||
          (!includeArchived && managed.archived) ||
          !matchesHasNote(managed)
        ) {
          continue;
        }
        seen.add(hit.sessionId);
        const summary = this.toSummary(managed);
        results.push(
          hit.snippet ? { ...summary, searchSnippet: hit.snippet } : summary,
        );
        if (results.length >= limit) {
          break;
        }
      }

      appendInMemoryMatches(results, seen);
      return results;
    }

    const matched: SessionSummary[] = [];
    const seen = new Set<string>();
    for (const item of idMatches) {
      if (seen.has(item.managed.id)) continue;
      seen.add(item.managed.id);
      matched.push(this.toSummary(item.managed));
      if (matched.length >= limit) {
        return matched;
      }
    }
    appendInMemoryMatches(matched, seen);
    return matched;
  }

  /**
   * Generates and persists a 2-3 line "while you were away" recap when the session
   * has been idle for at least `session.recap.idleMinutes` (default 20), or when `force: true` (E5).
   */
  async generateRecap(
    sessionId: string,
    options?: { readonly force?: boolean },
  ): Promise<{
    readonly sessionId: string;
    readonly recap: SessionRecap | null;
    readonly generated: boolean;
    readonly reason?: string;
  }> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    // Leave recaps are for the user's main thread only; subagent sessions
    // report to their lead and never greet the user on return.
    if (managed.parentSessionId) {
      return { sessionId, recap: null, generated: false, reason: "subagent" };
    }

    const configService =
      this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    const effective = configService?.getEffectiveConfig(managed.projectCwd);
    const recapCfg = effective?.session.recap ?? {
      enabled: true,
      idleMinutes: 20,
      modelRole: "smol",
    };

    if (!recapCfg.enabled && !options?.force) {
      return {
        sessionId,
        recap: managed.recap ?? null,
        generated: false,
        reason: "disabled",
      };
    }

    const lastActive =
      managed.lastActiveAt ?? managed.activity.lastEventAt ?? managed.createdAt;
    const now = Date.now();
    const idleMs = Math.max(0, now - lastActive);
    const idleMinutesActual = Math.floor(idleMs / 60_000);

    if (!options?.force && idleMs < recapCfg.idleMinutes * 60_000) {
      return {
        sessionId,
        recap: managed.recap ?? null,
        generated: false,
        reason: "not_idle_enough",
      };
    }

    if (
      !options?.force &&
      managed.recap &&
      managed.recap.generatedAt >= lastActive
    ) {
      return {
        sessionId,
        recap: managed.recap,
        generated: false,
        reason: "cached",
      };
    }

    const store = this.getStore();
    const events = store
      ? readChronologicalTail(
          await store.events.read({ streamId: sessionId, order: "desc", limit: 600 }),
          600,
        )
      : [];
    const turns = extractSessionTurns(events);
    const extractive = buildExtractiveRecap({
      title: managed.title,
      turns,
      outcome: managed.outcome,
    });
    if (!extractive) {
      return {
        sessionId,
        recap: managed.recap ?? null,
        generated: false,
        reason: "no_content",
      };
    }

    const modelRoleRes = await this.runRoleModelPrompt(
      recapCfg.modelRole,
      managed.cwd,
      "Summarize the session activity in 2-3 concise lines for a user returning after being away. Focus on current goal, latest progress, and any pending action.",
      extractive,
    );

    const recap: SessionRecap = {
      text: modelRoleRes ? modelRoleRes.text : extractive,
      generatedAt: now,
      model: modelRoleRes ? modelRoleRes.model : "extractive",
      idleMinutes: idleMinutesActual,
    };

    managed.recap = recap;
    this.persistSessionSummary(managed);
    void this.syncSearchIndex(managed);
    const summary = this.toSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, summary);
    this.kernel.events.emit(SESSION_RECAP_UPDATED_TOPIC, {
      sessionId,
      recap,
    });
    return {
      sessionId,
      recap,
      generated: true,
    };
  }

  /**
   * Runs a lightweight, non-persisted single-turn prompt using a configured model role
   * (e.g. `smol` for away recap or title generation). Returns `null` when no role
   * model is configured or if the call fails, allowing callers to fall back cleanly.
   */
  private async runRoleModelPrompt(
    role: string,
    cwd: string,
    systemPrompt: string,
    userPrompt: string,
    fallbackModel?: ModelRef,
    timeoutMs?: number,
    explicitModelRefStr?: string,
  ): Promise<{ readonly text: string; readonly model: string } | null> {
    const layered = this.getLayeredConfig();
    const effective = layered?.getEffectiveConfig(cwd);
    const candidates: Array<{
      readonly model: ModelRef;
      readonly label: string;
      readonly fromRoleConfig: boolean;
    }> = [];
    const seen = new Set<string>();

    const pushRefStr = (
      refStr: string | undefined,
      fromRoleConfig: boolean,
    ): void => {
      if (!refStr?.includes("/")) return;
      let cleaned = refStr.trim();
      const lastColon = cleaned.lastIndexOf(":");
      if (lastColon > 0) {
        const suffix = cleaned.slice(lastColon + 1).trim();
        if (isValidThinkingLevel(suffix)) {
          cleaned = cleaned.slice(0, lastColon).trim();
        }
      }
      const slashIdx = cleaned.indexOf("/");
      if (slashIdx <= 0) return;
      const provider = cleaned.slice(0, slashIdx).trim();
      const id = cleaned.slice(slashIdx + 1).trim();
      if (!provider || !id) return;
      const key = `${provider}/${id}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ model: { provider, id }, label: key, fromRoleConfig });
    };

    if (explicitModelRefStr) {
      pushRefStr(explicitModelRefStr, true);
    }

    const modelSvc = this.getModelService();
    if (modelSvc?.getTiers) {
      try {
        const tiers = await modelSvc.getTiers(cwd);
        const roleTier = tiers.find((t) => t.tier === role && t.available && t.model);
        if (roleTier?.model) {
          pushRefStr(
            roleTier.model.provider
              ? `${roleTier.model.provider}/${roleTier.model.id}`
              : roleTier.model.id,
            true,
          );
        }
        pushRefStr(effective?.modelRoles?.[role]?.model, true);
        if (role !== "fast") {
          const fastTier = tiers.find((t) => t.tier === "fast" && t.available && t.model);
          if (fastTier?.model) {
            pushRefStr(
              fastTier.model.provider
                ? `${fastTier.model.provider}/${fastTier.model.id}`
                : fastTier.model.id,
              true,
            );
          }
          pushRefStr(effective?.modelRoles?.fast?.model, true);
        }
        if (role === "smol") {
          const tinyTier = tiers.find((t) => t.tier === "tiny" && t.available && t.model);
          if (tinyTier?.model) {
            pushRefStr(
              tinyTier.model.provider
                ? `${tinyTier.model.provider}/${tinyTier.model.id}`
                : tinyTier.model.id,
              true,
            );
          }
          pushRefStr(effective?.modelRoles?.tiny?.model, true);
        }
      } catch {
        pushRefStr(effective?.modelRoles?.[role]?.model, true);
      }
    } else {
      pushRefStr(effective?.modelRoles?.[role]?.model, true);
    }

    if (fallbackModel) {
      const key = fallbackModel.provider
        ? `${fallbackModel.provider}/${fallbackModel.id}`
        : fallbackModel.id;
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push({ model: fallbackModel, label: key, fromRoleConfig: false });
      }
    }

    if (candidates.length === 0) {
      return null;
    }
    const runtime = this.getRuntime();
    if (!runtime || (!runtime.complete && !runtime.createSession)) {
      return null;
    }

    const availableModels: readonly ModelInfo[] = modelSvc?.listModels
      ? await modelSvc.listModels().catch(() => [])
      : typeof runtime.listModels === "function"
        ? await runtime.listModels().catch(() => [])
        : [];

    for (const candidate of candidates) {
      const matchedInfo = availableModels.find(
        (m) =>
          m.id === candidate.model.id &&
          (!candidate.model.provider ||
            !m.provider ||
            m.provider === candidate.model.provider),
      );
      if (
        candidate.fromRoleConfig &&
        availableModels.length > 0 &&
        !matchedInfo
      ) {
        continue;
      }
      const fastThinkingLevel = (["none", "off", "minimal", "low"] as const).find(
        (lvl) => matchedInfo?.reasoningLevels?.includes(lvl),
      );

      let tmpSession: RuntimeSession | undefined;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        const auxHash = createHash("sha1")
          .update(systemPrompt)
          .digest("hex")
          .slice(0, 12);
        const affinityKey = `aux:${role}:${auxHash}`;

        if (typeof runtime.complete === "function") {
          const ac = new AbortController();
          let timedOut = false;
          const runComplete = runtime.complete({
            model: candidate.model,
            prompt: userPrompt,
            systemPrompt,
            ...(fastThinkingLevel ? { thinkingLevel: fastThinkingLevel } : {}),
            affinityKey,
            cwd,
            signal: ac.signal,
          });
          const completed =
            timeoutMs && timeoutMs > 0
              ? await Promise.race([
                  runComplete,
                  new Promise<null>((resolve) => {
                    timeoutHandle = setTimeout(() => {
                      timedOut = true;
                      ac.abort();
                      resolve(null);
                    }, timeoutMs);
                  }),
                ])
              : await runComplete;
          const trimmed = completed?.text?.trim() ?? "";
          if (!timedOut && trimmed) {
            return { text: trimmed, model: candidate.label };
          }
          continue;
        }

        tmpSession = await runtime.createSession({
          cwd,
          model: candidate.model,
          ...(fastThinkingLevel ? { thinkingLevel: fastThinkingLevel } : {}),
          permissionMode: "review",
          ephemeral: true,
          affinityKey,
          systemPrompt,
          tools: [],
          mcpServers: [],
          skills: [],
          contextFiles: [],
        });
        let out = "";
        let turnError = false;
        let timedOut = false;
        const collectStream = async () => {
          for await (const ev of tmpSession!.prompt({ text: userPrompt })) {
            if (ev.type === "text.delta") {
              out += ev.text;
            } else if (ev.type === "turn.end" && ev.reason === "error") {
              turnError = true;
            }
          }
        };
        if (timeoutMs && timeoutMs > 0) {
          await Promise.race([
            collectStream(),
            new Promise<void>((resolve) => {
              timeoutHandle = setTimeout(() => {
                timedOut = true;
                void tmpSession?.abort().catch(() => {});
                resolve();
              }, timeoutMs);
            }),
          ]);
        } else {
          await collectStream();
        }
        const trimmed = out.trim();
        if (!timedOut && !turnError && trimmed) {
          return { text: trimmed, model: candidate.label };
        }
      } catch {
        // Try next candidate
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        if (tmpSession) {
          await tmpSession.dispose().catch(ignoreError("runRoleModelPrompt.dispose"));
        }
      }
    }
    return null;
  }

  /**
   * Fetches, clears, or generates a concise next-prompt suggestion for a session.
   */
  async suggestNextPrompt(
    sessionId: string,
    options?: { readonly force?: boolean; readonly clear?: boolean },
  ): Promise<{
    readonly sessionId: string;
    readonly suggestion: SessionPromptSuggestion | null;
    readonly generated: boolean;
    readonly reason?: "disabled" | "cleared" | "cached" | "running" | "no_content" | "model_unavailable";
  }> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }

    if (options?.clear) {
      this.inflightPromptSuggestions.delete(sessionId);
      managed.promptSuggestionSeq = (managed.promptSuggestionSeq ?? 0) + 1;
      if (managed.promptSuggestion !== undefined) {
        managed.promptSuggestion = undefined;
        this.persistSessionSummary(managed);
        this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
      }
      this.kernel.events.emit(SESSION_PROMPT_SUGGESTION_UPDATED_TOPIC, {
        sessionId,
        suggestion: null,
      } satisfies SessionPromptSuggestionUpdatedPayload);
      return {
        sessionId,
        suggestion: null,
        generated: false,
        reason: "cleared",
      };
    }

    const configService =
      this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    const effective = configService?.getEffectiveConfig(managed.projectCwd);
    const suggestionCfg = effective?.session.promptSuggestion ?? {
      enabled: true,
      modelRole: "smol",
    };

    if (!suggestionCfg.enabled && !options?.force) {
      return {
        sessionId,
        suggestion: managed.promptSuggestion ?? null,
        generated: false,
        reason: "disabled",
      };
    }

    if (!options?.force && managed.promptSuggestion) {
      return {
        sessionId,
        suggestion: managed.promptSuggestion,
        generated: false,
        reason: "cached",
      };
    }

    if (managed.status === "running") {
      return {
        sessionId,
        suggestion: null,
        generated: false,
        reason: "running",
      };
    }

    const existingInflight = this.inflightPromptSuggestions.get(sessionId);
    if (existingInflight) {
      const joined = await existingInflight;
      if (joined) {
        return {
          sessionId,
          suggestion: joined,
          generated: true,
        };
      }
    }

    const store = this.getStore();
    const events = store
      ? readChronologicalTail(
          await store.events.read({ streamId: sessionId, order: "desc", limit: 600 }),
          600,
        )
      : [];
    const turns = extractSessionTurns(events);
    const lastTurn = turns[turns.length - 1];
    const userText = lastTurn?.user?.trim() ?? "";
    const assistantText =
      lastTurn?.assistant?.trim() ?? managed.lastAssistantText?.trim() ?? "";
    if (!userText && !assistantText) {
      return {
        sessionId,
        suggestion: managed.promptSuggestion ?? null,
        generated: false,
        reason: "no_content",
      };
    }

    const suggestion = await this.computeAndStorePromptSuggestion(
      managed,
      userText,
      assistantText,
      suggestionCfg.modelRole,
      options?.force ? managed.model : undefined,
    );
    if (!suggestion) {
      return {
        sessionId,
        suggestion: null,
        generated: false,
        reason: "model_unavailable",
      };
    }
    return {
      sessionId,
      suggestion,
      generated: true,
    };
  }

  private async maybeGeneratePromptSuggestion(
    managed: ManagedSession,
    userText: string,
    assistantText: string,
  ): Promise<void> {
    if (
      managed.parentSessionId ||
      managed.status !== "idle" ||
      managed.queuedPrompts.length > 0 ||
      assistantText.trim().length === 0 ||
      this.isPresenceAway() ||
      Boolean(managed.metadata?.automationId)
    ) {
      return;
    }
    const configService =
      this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    const effective = configService?.getEffectiveConfig(managed.projectCwd);
    const suggestionCfg = effective?.session.promptSuggestion ?? {
      enabled: true,
      modelRole: "smol",
    };
    if (!suggestionCfg.enabled) {
      return;
    }
    await this.computeAndStorePromptSuggestion(
      managed,
      userText,
      assistantText,
      suggestionCfg.modelRole,
    );
  }

  private readonly inflightPromptSuggestions = new Map<
    string,
    Promise<SessionPromptSuggestion | null>
  >();

  private computeAndStorePromptSuggestion(
    managed: ManagedSession,
    userText: string,
    assistantText: string,
    modelRole: string,
    fallbackModel?: ModelRef,
  ): Promise<SessionPromptSuggestion | null> {
    const existing = this.inflightPromptSuggestions.get(managed.id);
    if (existing && !fallbackModel) {
      return existing;
    }
    const task = this.runPromptSuggestionComputation(
      managed,
      userText,
      assistantText,
      modelRole,
      fallbackModel,
    ).finally(() => {
      if (this.inflightPromptSuggestions.get(managed.id) === task) {
        this.inflightPromptSuggestions.delete(managed.id);
      }
    });
    this.inflightPromptSuggestions.set(managed.id, task);
    return task;
  }

  private async runPromptSuggestionComputation(
    managed: ManagedSession,
    userText: string,
    assistantText: string,
    modelRole: string,
    fallbackModel?: ModelRef,
  ): Promise<SessionPromptSuggestion | null> {
    const seq = (managed.promptSuggestionSeq ?? 0) + 1;
    managed.promptSuggestionSeq = seq;

    const userExcerpt = userText.trim().slice(0, 800);
    const assistantTrimmed = assistantText.trim();
    const assistantExcerpt =
      assistantTrimmed.length > 2200
        ? `…\n${assistantTrimmed.slice(-2200)}`
        : assistantTrimmed;

    const promptBody = [
      userExcerpt ? `User's last message:\n${userExcerpt}` : "",
      assistantExcerpt ? `Assistant's latest reply:\n${assistantExcerpt}` : "",
      "Predict the user's next short prompt:",
    ]
      .filter(Boolean)
      .join("\n\n");

    const res = await this.runRoleModelPrompt(
      modelRole,
      managed.cwd,
      PROMPT_SUGGESTION_SYSTEM_PROMPT,
      promptBody,
      fallbackModel,
    );

    if (
      managed.promptSuggestionSeq !== seq ||
      managed.status !== "idle" ||
      managed.queuedPrompts.length > 0
    ) {
      return null;
    }

    const cleaned = res ? sanitizePromptSuggestion(res.text) : null;
    if (!cleaned) {
      if (managed.promptSuggestion !== undefined) {
        managed.promptSuggestion = undefined;
        this.persistSessionSummary(managed);
        this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
        this.kernel.events.emit(SESSION_PROMPT_SUGGESTION_UPDATED_TOPIC, {
          sessionId: managed.id,
          suggestion: null,
        } satisfies SessionPromptSuggestionUpdatedPayload);
      }
      return null;
    }

    const suggestion: SessionPromptSuggestion = {
      text: cleaned,
      generatedAt: Date.now(),
      model: res?.model,
    };
    managed.promptSuggestion = suggestion;
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    this.kernel.events.emit(SESSION_PROMPT_SUGGESTION_UPDATED_TOPIC, {
      sessionId: managed.id,
      suggestion,
    } satisfies SessionPromptSuggestionUpdatedPayload);
    return suggestion;
  }

  private async maybeGenerateTitleWithSmol(
    managed: ManagedSession,
    userPrompt: string,
  ): Promise<void> {
    if (
      managed.customTitle ||
      !managed.provisionalTitle ||
      managed.parentSessionId ||
      managed.metadata?.role === "secretary" ||
      managed.status === "disposed"
    ) {
      return;
    }
    const seq = (managed.titleGenerationSeq ?? 0) + 1;
    managed.titleGenerationSeq = seq;
    const titlePromptRes = this.resolveTitlePrompt(managed.cwd);
    const titlePromptContent =
      titlePromptRes.content?.trim() || DEFAULT_TITLE_SYSTEM_PROMPT;
    // Fall back to the session's own model only when the runtime supports lightweight
    // `complete()` calls (avoids spawning an extra ephemeral session against heavy/stub runtimes).
    // Prefer `routedFromModel` when the session was routed to a non-default runtime whose
    // provider is not known to the primary runtime's `complete()` endpoint.
    const fallbackModel =
      typeof this.getRuntime()?.complete === "function"
        ? (managed.routedFromModel ?? managed.model)
        : undefined;
    const res = await this.runRoleModelPrompt(
      "smol",
      managed.cwd,
      titlePromptContent,
      userPrompt.slice(0, 2000),
      fallbackModel,
      15_000,
    );
    if (
      !res ||
      managed.customTitle ||
      !managed.provisionalTitle ||
      managed.titleGenerationSeq !== seq ||
      (managed.status as string) === "disposed"
    ) {
      return;
    }
    const cleaned = sanitizeGeneratedTitle(res.text);
    if (!cleaned) return;
    managed.title = cleaned;
    managed.customTitle = false;
    managed.provisionalTitle = false;
    this.persistSessionSummary(managed);
    void this.syncSearchIndex(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
  }

  /**
   * Moves an existing session to a new working directory (E6).
   * Re-anchors the underlying runtime session on the next turn so `pwd` and
   * file tools operate in the new directory. If the previous turn ended while
   * waiting for a directory move, automatically continues the session.
   */
  async moveSession(
    sessionId: string,
    targetCwd: string,
    options?: { readonly autoContinue?: boolean },
  ): Promise<{
    readonly ok: true;
    readonly sessionId: string;
    readonly previousCwd: string;
    readonly cwd: string;
    readonly autoContinued: boolean;
    readonly session: SessionSummary;
  }> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    // Any new prompt cancels a pending delayed rate-limit retry timer (and releases its waiting "running" status)
    if (this.rateLimitRetryTimers.has(sessionId)) {
      this.clearRateLimitRetry(sessionId);
      if (!managed.activePrompt && !managed.contextHandoffInProgress && managed.status === "running") {
        managed.status = "idle";
      }
    }
    if (managed.status === "running") {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${sessionId}" already has an active turn`,
        { sessionId },
      );
    }

    const trimmed = targetCwd.trim();
    if (!trimmed) {
      throw new AppError(
        "INVALID_CWD",
        -32004,
        "Target directory path cannot be empty",
        { cwd: targetCwd },
      );
    }
    const expanded =
      trimmed === "~" || trimmed.startsWith("~/")
        ? path.join(process.env.HOME ?? "", trimmed.slice(1))
        : trimmed;
    const resolvedCwd = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(managed.cwd, expanded);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedCwd);
    } catch {
      throw new AppError(
        "INVALID_CWD",
        -32004,
        `Directory does not exist: "${resolvedCwd}"`,
        { cwd: resolvedCwd },
      );
    }
    if (!stat.isDirectory()) {
      throw new AppError(
        "INVALID_CWD",
        -32004,
        `Path is not a directory: "${resolvedCwd}"`,
        { cwd: resolvedCwd },
      );
    }

    const previousCwd = managed.cwd;
    const changed = path.resolve(previousCwd) !== resolvedCwd;

    if (changed) {
      if (managed.runtimeSession) {
        // Preserve `runtimeSessionId` so the next turn resumes the original
        // transcript in the new directory instead of discarding history.
        managed.runtimeSessionId ??= managed.runtimeSession.ref.sessionId;
        try {
          await managed.runtimeSession.dispose();
        } catch (err: unknown) {
          logIgnoredError("move.disposeRuntime", err);
        }
        managed.runtimeSession = undefined;
      }
      managed.mcpBridgeDisposer?.();
      managed.mcpBridgeDisposer = undefined;
      managed.mcpBridgeSession = undefined;
      managed.allowedWriteRoots = undefined;

      managed.cwd = resolvedCwd;
      if (managed.metadata && "promptCwd" in managed.metadata) {
        const { promptCwd: _stalePromptCwd, ...restMeta } = managed.metadata;
        managed.metadata =
          Object.keys(restMeta).length > 0 ? restMeta : undefined;
      }
      if (!managed.projectCwdExplicit) {
        managed.projectCwd = resolveSessionProjectRoot(resolvedCwd);
      }
      managed.worktree = undefined;
      managed.worktreeInstructionSent = false;
      managed.pendingPrefixSnapshotRefresh = "cwd-move";
      managed.prefixKnownState = undefined;
      if (!managed.movedFromCwd) {
        managed.movedFromCwd = previousCwd;
      } else if (this.sameDirectoryPath(managed.movedFromCwd, resolvedCwd)) {
        managed.movedFromCwd = undefined;
      }
      await this.persistSessionSummaryAsync(managed);
      void this.syncSearchIndex(managed);
    }

    const summary = this.toSummary(managed);
    this.kernel.events.emit(SESSION_MOVED_TOPIC, {
      sessionId,
      previousCwd,
      cwd: resolvedCwd,
    });
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, summary);

    const shouldAutoContinue =
      changed &&
      options?.autoContinue !== false &&
      isSessionWaitingForMove({
        outcome: managed.outcome,
        lastAssistantText: managed.lastAssistantText,
      });

    if (shouldAutoContinue) {
      const res = await this.continueSession(sessionId, {
        noticeKind: "cwd-moved",
        prompt: createScopedTranslator(
          SESSION_LOCALE_CATALOGS,
          this.getConfigStore()?.read().language,
        )("cwdMovedPrompt", { from: previousCwd, to: resolvedCwd }),
      });
      void res.turn.catch(ignoreError("move.autoContinue"));
    }

    return {
      ok: true,
      sessionId,
      previousCwd,
      cwd: resolvedCwd,
      autoContinued: shouldAutoContinue,
      session: this.toSummary(managed),
    };
  }

  listSessions(opts?: {
    includeArchived?: boolean;
    hasNote?: boolean;
    rootsOnly?: boolean;
    limit?: number;
  }): readonly SessionSummary[] {
    const includeArchived = opts?.includeArchived === true;
    const hasNote = opts?.hasNote;
    const rootsOnly = opts?.rootsOnly === true;
    const candidates: ManagedSession[] = [];
    for (const managed of this.sessions.values()) {
      if (!includeArchived && managed.archived) {
        continue;
      }
      if (rootsOnly && managed.parentSessionId) {
        continue;
      }
      if (hasNote !== undefined && Boolean(managed.note) !== hasNote) {
        continue;
      }
      candidates.push(managed);
    }
    candidates.sort((a, b) => {
      const aAt = a.lastActiveAt ?? a.createdAt;
      const bAt = b.lastActiveAt ?? b.createdAt;
      if (bAt !== aAt) return bAt - aAt;
      return b.createdAt - a.createdAt;
    });
    const sliced =
      opts?.limit !== undefined && opts.limit > 0 && candidates.length > opts.limit
        ? candidates.slice(0, Math.floor(opts.limit))
        : candidates;
    const teamModeCwdCache = new Map<string, unknown>();
    return sliced.map((managed) => this.toSummary(managed, teamModeCwdCache));
  }

  private registerManagedSession(managed: ManagedSession): void {
    this.disposedSessionIds.delete(managed.id);
    this.sessions.set(managed.id, managed);
    if (managed.parentSessionId) {
      let bucket = this.childSessionIdsByParent.get(managed.parentSessionId);
      if (!bucket) {
        bucket = new Set<string>();
        this.childSessionIdsByParent.set(managed.parentSessionId, bucket);
      }
      bucket.add(managed.id);
    }
  }

  private unregisterManagedSession(sessionId: string): void {
    const existing = this.sessions.get(sessionId);
    if (existing?.parentSessionId) {
      const bucket = this.childSessionIdsByParent.get(existing.parentSessionId);
      if (bucket) {
        bucket.delete(sessionId);
        if (bucket.size === 0) {
          this.childSessionIdsByParent.delete(existing.parentSessionId);
        }
      }
    }
    this.sessions.delete(sessionId);
  }

  /**
   * Zero-FS O(1) workload summary for telemetry/perf polling (avoids building
   * full SessionSummary objects and reading team profiles per session).
   */
  countArchivedRootSessions(): number {
    let count = 0;
    for (const managed of this.sessions.values()) {
      if (managed.archived && !managed.parentSessionId && managed.status !== "disposed") {
        count += 1;
      }
    }
    return count;
  }

  getWorkloadCounts(): {
    readonly totalSessions: number;
    readonly runningSessions: number;
    readonly queuedPrompts: number;
    readonly liveRuntimeSessions: number;
  } {
    let totalSessions = 0;
    let runningSessions = 0;
    let queuedPrompts = 0;
    let liveRuntimeSessions = 0;
    for (const managed of this.sessions.values()) {
      if (managed.runtimeSession) {
        liveRuntimeSessions += 1;
      }
      if (managed.archived) continue;
      if (!managed.parentSessionId) {
        totalSessions += 1;
        if (managed.status === "running") {
          runningSessions += 1;
        }
      }
      queuedPrompts += managed.queuedPrompts.length;
    }
    return {
      totalSessions,
      runningSessions,
      queuedPrompts,
      liveRuntimeSessions,
    };
  }

  /**
   * Zero-FS lightweight visibility lookup for AgentService / StatusService checks.
   */
  getSessionVisibilityFast(sessionId: string): {
    readonly hidden: boolean;
    readonly parentSessionId?: string;
  } | undefined {
    const managed = this.sessions.get(sessionId);
    if (!managed) return undefined;
    return {
      hidden: managed.status === "disposed" || managed.archived === true,
      ...(managed.parentSessionId ? { parentSessionId: managed.parentSessionId } : {}),
    };
  }

  /**
   * Zero-FS O(1) runtime metadata lookup for subagent recoverability checks
   * (avoids full `toSummary()` + `TeamModeService.getStatus` `fs.statSync`).
   */
  getSessionRuntimeFast(sessionId: string): {
    readonly status: SessionSummary["status"];
    readonly runtimeId: string;
    readonly metadata?: SessionSummary["metadata"];
  } | undefined {
    const managed = this.sessions.get(sessionId);
    if (!managed) return undefined;
    return {
      status: managed.status,
      runtimeId: managed.runtimeId,
      ...(managed.metadata ? { metadata: managed.metadata } : {}),
    };
  }

  /**
   * Zero-FS O(1) session metadata lookup for `AttentionService`.
   */
  getAttentionSessionMeta(sessionId: string): {
    readonly id: string;
    readonly title?: string;
    readonly cwd: string;
    readonly projectCwd?: string;
    readonly archived?: boolean;
    readonly parentSessionId?: string;
    readonly status: SessionSummary["status"];
    readonly activity?: SessionSummary["activity"];
    readonly outcome?: SessionSummary["outcome"];
    readonly lastError?: string;
    readonly interrupted?: SessionSummary["interrupted"];
    readonly lastActiveAt?: number;
    readonly createdAt: number;
    readonly metadata?: SessionSummary["metadata"];
    readonly stallInfo?: {
      readonly stalledAt: number;
      readonly minutes?: number;
      readonly toolName?: string;
    };
  } | undefined {
    const managed = this.sessions.get(sessionId);
    if (!managed) return undefined;
    return {
      id: managed.id,
      ...(managed.title ? { title: managed.title } : {}),
      cwd: managed.cwd,
      ...(managed.projectCwd ? { projectCwd: managed.projectCwd } : {}),
      ...(managed.archived ? { archived: true } : {}),
      ...(managed.parentSessionId ? { parentSessionId: managed.parentSessionId } : {}),
      status: managed.status,
      ...(managed.activity ? { activity: managed.activity } : {}),
      ...(managed.outcome ? { outcome: managed.outcome } : {}),
      ...(managed.lastError ? { lastError: managed.lastError } : {}),
      ...(managed.interrupted ? { interrupted: managed.interrupted } : {}),
      ...(managed.lastActiveAt !== undefined ? { lastActiveAt: managed.lastActiveAt } : {}),
      createdAt: managed.createdAt,
      ...(managed.metadata ? { metadata: managed.metadata } : {}),
      ...(managed.isStalled && managed.stalledAt !== undefined
        ? {
            stallInfo: {
              stalledAt: managed.stalledAt,
              ...(managed.stallMinutes !== undefined
                ? { minutes: managed.stallMinutes }
                : {}),
              ...(managed.stallToolName
                ? { toolName: managed.stallToolName }
                : {}),
            },
          }
        : {}),
    };
  }

  /**
   * Zero-FS fast candidate scan for `AttentionService`: returns only active root
   * sessions that currently need user outcome attention (`needs_user` / `blocked`),
   * failed (`error` / `lastError` without interruption), or stalled while running,
   * skipping archived/child sessions and avoiding 1,000+ `toSummary()` /
   * `TeamModeService.getStatus` calls.
   */
  listAttentionSessionCandidates(): ReadonlyArray<
    NonNullable<ReturnType<SessionService["getAttentionSessionMeta"]>>
  > {
    const out: Array<
      NonNullable<ReturnType<SessionService["getAttentionSessionMeta"]>>
    > = [];
    for (const managed of this.sessions.values()) {
      if (
        managed.archived ||
        managed.parentSessionId ||
        managed.status === "disposed"
      ) {
        continue;
      }
      if (managed.status === "running") {
        if (!managed.isStalled) continue;
        const meta = this.getAttentionSessionMeta(managed.id);
        if (meta) out.push(meta);
        continue;
      }
      const needsOutcome =
        managed.outcome?.state === "needs_user" ||
        managed.outcome?.state === "blocked";
      const isFailed =
        managed.status === "error" ||
        (Boolean(managed.lastError) && !managed.interrupted);
      if (!needsOutcome && !isFailed) {
        continue;
      }
      const meta = this.getAttentionSessionMeta(managed.id);
      if (meta) out.push(meta);
    }
    return out;
  }

  async getHistoryPage(
    sessionId: string,
    opts?: {
      readonly afterSeq?: number;
      readonly beforeSeq?: number;
      readonly limit?: number;
      readonly tailLimit?: number;
      readonly maxToolOutputChars?: number;
    },
  ): Promise<{
    readonly events: readonly StoredEvent[];
    readonly hasMore: boolean;
    readonly earliestSeq: number | null;
  }> {
    const managed = this.requireSession(sessionId);
    const store = this.getStore();
    if (!store) {
      return { events: [], hasMore: false, earliestSeq: null };
    }

    let rawEvents: readonly StoredEvent[];
    let hasMore = false;

    if (opts?.tailLimit !== undefined && opts.tailLimit > 0 && opts.afterSeq === undefined) {
      const cap = Math.max(1, Math.floor(opts.tailLimit));
      const rawFetched = await store.events.read({
        streamId: sessionId,
        ...(opts.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
        order: "desc",
        limit: cap + 1,
      });
      const chronologicalWindow = readChronologicalTail(
        rawFetched,
        cap + 1,
        opts.beforeSeq,
      );
      if (chronologicalWindow.length > cap) {
        hasMore = true;
        const chronological = chronologicalWindow.slice(-cap);
        // Snap forward to the first complete turn boundary (`session.user_prompt`) when present
        // so prepending older pages with `beforeSeq = earliestSeq` never splits or duplicates a turn.
        const firstPromptIdx = chronological.findIndex(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload | undefined)?.addedToTurn !== true,
        );
        rawEvents =
          firstPromptIdx > 0 ? chronological.slice(firstPromptIdx) : chronological;
      } else {
        rawEvents = chronologicalWindow;
      }
    } else {
      rawEvents = await store.events.read({
        streamId: sessionId,
        ...(opts?.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}),
        ...(opts?.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
      });
    }

    const maxToolChars =
      opts?.maxToolOutputChars !== undefined && opts.maxToolOutputChars > 0
        ? Math.floor(opts.maxToolOutputChars)
        : undefined;
    const isSubagent = Boolean(managed.parentSessionId);

    const events =
      !isSubagent && maxToolChars === undefined
        ? rawEvents
        : rawEvents.map((row) => {
            if (isSubagent && row.type === SESSION_USER_PROMPT_TOPIC) {
              const payload = row.payload as Record<string, unknown> | undefined;
              if (!payload || typeof payload.text !== "string") return row;
              const cleaned = stripSubagentAssignmentBoilerplate(payload.text);
              if (cleaned === payload.text) return row;
              return { ...row, payload: { ...payload, text: cleaned } };
            }
            if (maxToolChars !== undefined && row.type === SESSION_EVENT_TOPIC) {
              const payload = row.payload as
                | { sessionId?: string; event?: Record<string, unknown> }
                | undefined;
              const ev = payload?.event;
              if (
                ev?.type === "tool.end" &&
                typeof ev.output === "string" &&
                ev.output.length > maxToolChars
              ) {
                const omitted = ev.output.length - maxToolChars;
                return {
                  ...row,
                  payload: {
                    ...payload,
                    event: {
                      ...ev,
                      output: `${ev.output.slice(0, maxToolChars)}\n… [truncated ${omitted} chars]`,
                    },
                  },
                };
              }
            }
            return row;
          });

    const earliestSeq = events.length > 0 ? events[0]!.seq : null;
    return { events, hasMore, earliestSeq };
  }

  async getHistory(
    sessionId: string,
    opts?: {
      readonly afterSeq?: number;
      readonly beforeSeq?: number;
      readonly limit?: number;
      readonly tailLimit?: number;
      readonly maxToolOutputChars?: number;
    },
  ): Promise<readonly StoredEvent[]> {
    const page = await this.getHistoryPage(sessionId, opts);
    return page.events;
  }

  async updateSession(
    sessionId: string,
    patch: SessionAnnotationPatch,
    options?: SessionAnnotationOptions,
  ): Promise<SessionSummary> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }

    if (patch.archived === true && !managed.archived) {
      await this.archiveSession(sessionId);
    } else if (patch.archived === false && managed.archived) {
      this.unarchiveSession(sessionId);
    }

    let changed = false;
    if (patch.title !== undefined) {
      const trimmed = patch.title.trim();
      const nextTitle = trimmed.length > 0 ? trimmed : undefined;
      managed.customTitle = nextTitle !== undefined;
      managed.provisionalTitle = false;
      managed.titleGenerationSeq = (managed.titleGenerationSeq ?? 0) + 1;
      if (managed.title !== nextTitle) {
        managed.title = nextTitle;
        changed = true;
      }
    }
    let newlyPinned = false;
    if (patch.pinned !== undefined && managed.pinned !== patch.pinned) {
      managed.pinned = patch.pinned;
      newlyPinned = patch.pinned;
      changed = true;
    }
    // Only pinned root sessions have an order; everything else sorts automatically.
    let nextSortOrder: number | undefined;
    if (managed.pinned && !managed.parentSessionId) {
      if (patch.sortOrder !== undefined && Number.isFinite(patch.sortOrder)) {
        nextSortOrder = patch.sortOrder;
      } else {
        nextSortOrder = newlyPinned ? this.takeTopPinOrder(managed) : managed.sortOrder;
      }
    }
    if (managed.sortOrder !== nextSortOrder) {
      managed.sortOrder = nextSortOrder;
      changed = true;
    }
    if (patch.projectCwd !== undefined) {
      const nextProjectCwd = patch.projectCwd.trim();
      if (nextProjectCwd.length > 0) {
        if (managed.projectCwd !== nextProjectCwd) {
          managed.projectCwd = nextProjectCwd;
          changed = true;
        }
        // Only an explicit user choice survives later moves; automatic callers
        // (plugin start, secretary, automation, autopilot) never pin the project.
        if (options?.projectCwdExplicit === true && !managed.projectCwdExplicit) {
          managed.projectCwdExplicit = true;
          changed = true;
        }
      }
    }
    if (
      patch.lastActiveAt !== undefined &&
      Number.isFinite(patch.lastActiveAt) &&
      managed.lastActiveAt !== patch.lastActiveAt
    ) {
      managed.lastActiveAt = patch.lastActiveAt;
      changed = true;
    }
    let metadataChanged = false;
    if (patch.metadata !== undefined) {
      const nextMeta: Record<string, unknown> = { ...(managed.metadata ?? {}) };
      for (const [k, v] of Object.entries(patch.metadata)) {
        if (v === undefined) {
          delete nextMeta[k];
        } else {
          nextMeta[k] = v;
        }
      }
      const nextKeys = Object.keys(nextMeta);
      const prevJson = JSON.stringify(managed.metadata ?? {});
      const nextJson = JSON.stringify(nextMeta);
      if (prevJson !== nextJson) {
        managed.metadata = nextKeys.length > 0 ? nextMeta : undefined;
        changed = true;
        metadataChanged = true;
      }
    }

    const summary = this.toSummary(managed);
    if (changed || options?.persistWhenUnchanged === true) {
      this.persistSessionSummary(managed);
      void this.syncSearchIndex(managed);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, summary);
      if (
        metadataChanged &&
        managed.delivery &&
        !managed.delivery.archivable &&
        readMergedMetadataPr(managed.metadata).allMerged
      ) {
        this.refreshSessionDeliveryInBackground(managed);
      }
    }
    return summary;
  }

  /** Pinned root sessions (archived ones included) in display order. */
  private pinnedRootSessions(): ManagedSession[] {
    return [...this.sessions.values()]
      .filter((s) => s.pinned && !s.parentSessionId && s.status !== "disposed")
      .sort(comparePinnedOrder);
  }

  private saveReorderedSession(managed: ManagedSession): void {
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
  }

  /** Order that puts `managed` ahead of every other pin, tidying old missing/duplicate orders first. */
  private takeTopPinOrder(managed: ManagedSession): number {
    const others = this.pinnedRootSessions().filter((s) => s.id !== managed.id);
    const { top, normalized } = resolvePinToTop(others);
    for (const other of others) {
      const order = normalized.get(other.id);
      if (order === undefined) continue;
      other.sortOrder = order;
      this.saveReorderedSession(other);
    }
    return top;
  }

  /**
   * Applies a global pinned order. Unpinned ids are ignored (they always sort
   * automatically) and pins missing from `sessionIds` keep their relative place.
   * Returns every session the caller mentioned plus everything that changed.
   */
  reorderSessions(options: ReorderSessionsOptions): readonly SessionSummary[] {
    const findLive = (id: string): ManagedSession | undefined => {
      const found = this.sessions.get(id);
      return found && found.status !== "disposed" ? found : undefined;
    };
    const mentioned = [...new Set(options.sessionIds.map((id) => id.trim()))].flatMap(
      (id) => findLive(id) ?? [],
    );
    const moved = options.movedSessionId ? findLive(options.movedSessionId.trim()) : undefined;
    const nextProjectCwd = options.projectCwd?.trim();
    const changed = new Set<ManagedSession>();
    let newlyPinned = false;

    if (moved) {
      if (nextProjectCwd && !this.sameDirectoryPath(moved.projectCwd, nextProjectCwd)) {
        moved.projectCwd = nextProjectCwd;
        moved.projectCwdExplicit = true;
        changed.add(moved);
      }
      if (typeof options.pinned === "boolean" && moved.pinned !== options.pinned) {
        moved.pinned = options.pinned;
        moved.sortOrder = undefined;
        newlyPinned = options.pinned && !moved.parentSessionId;
        changed.add(moved);
      }
    }

    const requestedIds = mentioned
      .filter((s) => s.pinned && !s.parentSessionId)
      .map((s) => s.id);
    if (moved && newlyPinned && !requestedIds.includes(moved.id)) {
      moved.sortOrder = this.takeTopPinOrder(moved);
    }
    if (requestedIds.length > 0) {
      const currentIds = this.pinnedRootSessions().map((s) => s.id);
      mergePinnedOrder(currentIds, requestedIds, moved?.id).forEach((id, order) => {
        const managed = this.sessions.get(id);
        if (!managed || managed.sortOrder === order) return;
        managed.sortOrder = order;
        changed.add(managed);
      });
    }

    for (const managed of changed) {
      this.saveReorderedSession(managed);
    }
    return [...new Set([...mentioned, ...changed])].map((s) => this.toSummary(s));
  }

  private collectDescendantSessions(
    rootSessionId: string,
    options?: { readonly includeDisposed?: boolean },
  ): ManagedSession[] {
    const descendants: ManagedSession[] = [];
    const seen = new Set<string>([rootSessionId]);
    const queue: string[] = [rootSessionId];
    const includeDisposed = options?.includeDisposed === true;
    for (let head = 0; head < queue.length; head++) {
      const parentId = queue[head]!;
      const childIds = this.childSessionIdsByParent.get(parentId);
      if (!childIds) continue;
      for (const childId of childIds) {
        if (seen.has(childId)) continue;
        const candidate = this.sessions.get(childId);
        if (!candidate || (!includeDisposed && candidate.status === "disposed")) {
          continue;
        }
        seen.add(candidate.id);
        descendants.push(candidate);
        queue.push(candidate.id);
      }
    }
    return descendants;
  }

  /**
   * Fact-based delivery check: inspects git + registered PR checkers live,
   * applies the session's requirement override, caches the result on the session and
   * emits `session.delivery.changed` when it differs. Callers deciding to archive must
   * use this (never the cached summary value).
   */
  async inspectSessionDelivery(
    sessionId: string,
    options?: InspectSessionDeliveryOptions,
  ): Promise<SessionDeliveryStatus> {
    const managed = this.requireSession(sessionId);
    const tree = [managed, ...this.collectDescendantSessions(managed.id)];
    await this.ensureWroteFilesKnown(tree);
    const readOnly = this.isReadOnlySessionTree(managed);
    let raw: SessionDeliveryStatus;
    if (readOnly && !options?.withForeignChanges) {
      raw = this.readOnlyDelivery(managed);
    } else {
      try {
        raw = await this.computeRawSessionDelivery(managed, options);
      } catch (err: unknown) {
        // A pure conversation never blocks archiving, even when git is unavailable.
        if (!readOnly) throw err;
        logIgnoredError("delivery.readOnlyInspect", err);
        raw = this.readOnlyDelivery(managed);
      }
      if (readOnly && raw.state !== "none") raw = this.readOnlyDelivery(managed);
    }
    const delivery = applyDeliveryRequirement(raw, managed.deliveryRequires);
    this.storeSessionDelivery(managed, delivery);
    return delivery;
  }

  /**
   * The session tree is read-only unless some session in it
   * provably wrote files. Historical sessions without write tracking (`wroteFiles`
   * undefined) do not block the exemption.
   */
  private isReadOnlySessionTree(managed: ManagedSession): boolean {
    if (managed.wroteFiles === true) return false;
    return this.collectDescendantSessions(managed.id).every(
      (child) => child.wroteFiles !== true,
    );
  }

  /**
   * Split the checkout's changed files into the ones this session tree
   * wrote and everyone else's. Explicit writes and shared-checkout opaque shell
   * commands bracketed by before/after dirty snapshots yield exact
   * paths. A shared checkout still carrying an unresolved opaque write (legacy
   * events, backfill, failed snapshot) conservatively counts every changed file as
   * the session's own; isolated worktrees keep the same conservative reading.
   */
  private async attributeChangedFiles(
    managed: ManagedSession,
    changedFiles: readonly string[],
    topLevel: string,
    shared: boolean,
  ): Promise<{
    ownFiles: string[];
    foreignFiles: string[];
    writtenOwnFiles: string[];
    opaque: boolean;
  }> {
    if (changedFiles.length === 0) {
      return { ownFiles: [], foreignFiles: [], writtenOwnFiles: [], opaque: false };
    }
    const tree = [managed, ...this.collectDescendantSessions(managed.id)];
    await this.ensureWrittenPathsKnown(tree);
    const root = realpathLoose(path.resolve(topLevel));
    const writtenOwnFiles: string[] = [];
    const foreignFiles: string[] = [];
    for (const file of changedFiles) {
      const abs = realpathLoose(path.join(root, file));
      const own = tree.some((s) => s.writtenPaths?.has(abs));
      (own ? writtenOwnFiles : foreignFiles).push(file);
    }
    // Only treat opaque shell writes recorded in this checkout as owning its dirty
    // files; writes from another worktree (or a removed one) do not contaminate it.
    // A pending snapshot (command never finished) is unresolved.
    if (this.hasOpaqueWriteInCheckout(tree, root)) {
      return {
        ownFiles: [...changedFiles],
        foreignFiles: [],
        writtenOwnFiles,
        opaque: true,
      };
    }
    return {
      ownFiles: writtenOwnFiles,
      foreignFiles,
      writtenOwnFiles,
      opaque: false,
    };
  }

  private hasOpaqueWriteInCheckout(
    tree: readonly ManagedSession[],
    root: string,
  ): boolean {
    const rootPrefix = `${root}${path.sep}`;
    return tree.some((s) => {
      const opaqueRoots: string[] = [];
      for (const dir of s.opaqueWriteRoots ?? []) {
        opaqueRoots.push(realpathLoose(path.resolve(dir)));
      }
      for (const pending of s.pendingOpaqueWriteSnapshots?.values() ?? []) {
        opaqueRoots.push(realpathLoose(path.resolve(pending.cwd)));
      }
      return opaqueRoots.some(
        (dir) => dir === root || dir.startsWith(rootPrefix),
      );
    });
  }

  /**
   * Decide whether a non-default branch currently checked out in a shared main
   * checkout actually belongs to this session tree. Without this guard, a session
   * that only wrote temp/ignored/unrelated files on the default branch gets blamed
   * for whichever unrelated feature branch (and PR) is later checked out there.
   */
  private async sessionTreeOwnsSharedBranch(
    managed: ManagedSession,
    branch: string,
    targetPath: string,
    topLevel: string,
    defaultBranchRef: string | undefined,
  ): Promise<boolean> {
    if (hasMatchingMetadataPrBranch(managed.metadata, branch)) return true;
    if (!defaultBranchRef) return true;
    const tree = [managed, ...this.collectDescendantSessions(managed.id)];
    await this.ensureWrittenPathsKnown(tree);
    const root = realpathLoose(path.resolve(topLevel));
    if (this.hasOpaqueWriteInCheckout(tree, root)) return true;
    const rootPrefix = `${root}${path.sep}`;
    const hasWriteInCheckout = tree.some((s) => {
      for (const p of s.writtenPaths ?? []) {
        if (p === root || p.startsWith(rootPrefix)) return true;
      }
      return false;
    });
    if (!hasWriteInCheckout) return false;
    const branchFiles = await this.getGitService().branchChangedFiles(
      targetPath,
      defaultBranchRef,
    );
    if (branchFiles === undefined) return true;
    for (const file of branchFiles) {
      const abs = realpathLoose(path.join(root, file));
      if (tree.some((s) => s.writtenPaths?.has(abs))) return true;
    }
    return false;
  }

  private readOnlyDelivery(managed: ManagedSession): SessionDeliveryStatus {
    const path = managed.worktree?.path || managed.cwd;
    return {
      sessionId: managed.id,
      target: "none",
      state: "none",
      archivable: true,
      shared: false,
      ...(path ? { path } : {}),
      checkedAt: Date.now(),
    };
  }

  /**
   * Sessions persisted before write tracking existed have no
   * `wroteFiles`. Derive it once from the persisted runtime events and persist the result
   * so later checks are cheap. Without a store the flag stays unknown (conservative).
   */
  private async ensureWroteFilesKnown(
    sessions: readonly ManagedSession[],
  ): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    for (const target of sessions) {
      if (target.wroteFiles !== undefined) continue;
      let wrote: boolean;
      try {
        const rows = await store.events.read({
          streamId: target.id,
          type: SESSION_EVENT_TOPIC,
          eventKinds: ["file.changed", "tool.start"],
        });
        wrote = rows.some((row) =>
          isWorkspaceWriteEvent(
            (row.payload as SessionRuntimeEventPayload | undefined)?.event,
          ),
        );
      } catch (err: unknown) {
        logIgnoredError("delivery.backfillWroteFiles", err);
        continue;
      }
      // A live turn may have recorded a write while we were reading.
      if (target.wroteFiles !== undefined) continue;
      target.wroteFiles = wrote;
      this.persistSessionSummary(target);
    }
  }

  private markSessionWrote(managed: ManagedSession): void {
    if (managed.wroteFiles === true) return;
    managed.wroteFiles = true;
    this.persistSessionSummary(managed);
  }

  private addResolvedWrittenPaths(
    managed: ManagedSession,
    paths: readonly string[],
  ): void {
    if (paths.length === 0) return;
    managed.writtenPaths ??= new Set();
    for (const abs of paths) managed.writtenPaths.add(abs);
  }

  private addOpaqueWriteRoot(managed: ManagedSession, cwd: string): void {
    managed.opaqueWriteRoots ??= new Set();
    managed.opaqueWriteRoots.add(realpathLoose(path.resolve(cwd)));
  }

  /**
   * Replay root for a persisted write event. Prefer the root recorded
   * on the event; otherwise only a still-bound worktree path is reliable. Once
   * `recoverMissingCwd` strips `worktree.path`, legacy relative paths must degrade
   * to unresolved instead of resolving against the fallback (main) checkout.
   */
  private replayWriteRoot(
    managed: ManagedSession,
    eventCwd: string | undefined,
  ): string | undefined {
    if (typeof eventCwd === "string" && eventCwd.length > 0) return eventCwd;
    // A subdirectory cwd keeps `worktree.path` after the worktree is deleted;
    // a vanished root must stay unresolved too.
    if (managed.worktree) {
      const root = managed.worktree.path;
      return root && fs.existsSync(root) ? root : undefined;
    }
    return managed.cwd || os.homedir();
  }

  /**
   * Replay: remember which paths a persisted write event touched, or mark
   * the session opaque in its recorded checkout. Opened tool calls resolved by a
   * shared-checkout dirty snapshot replay as their exact paths instead of opaque
   * writes. Legacy events without `cwd` whose worktree is gone are skipped.
   */
  private recordWrittenPaths(
    managed: ManagedSession,
    event: WriteEventLike,
    eventCwd: string | undefined,
  ): void {
    const written = writtenPathsFromEvent(event, isWorkspaceWritingShellCall);
    const root = this.replayWriteRoot(managed, eventCwd);
    if (written.opaque) {
      const resolution =
        event.type === "tool.start" && typeof event.id === "string"
          ? managed.opaqueWriteResolutions?.get(event.id)
          : undefined;
      if (resolution) {
        this.addResolvedWrittenPaths(managed, resolution);
        return;
      }
      if (root) this.addOpaqueWriteRoot(managed, root);
      return;
    }
    if (written.paths.length === 0 || !root) return;
    this.addResolvedWrittenPaths(
      managed,
      written.paths.map((raw) => realpathLoose(resolveWrittenPath(raw, root))),
    );
  }

  /**
   * Live write-event tracking. Explicit paths are recorded immediately; opaque
   * shell calls on a shared checkout snapshot the dirty file set asynchronously
   * before the command runs and resolve their exact paths on `tool.end`.
   * The pre-command snapshot is registered as pending without awaiting so the
   * push-based runtime event loop is never blocked or serialized across
   * concurrent tools; the event loop stays free while git status runs.
   */
  private recordLiveWriteEvent(managed: ManagedSession, event: WriteEventLike): void {
    const written = writtenPathsFromEvent(event, isWorkspaceWritingShellCall);
    const cwd = managed.worktree?.path || managed.cwd || os.homedir();
    if (!written.opaque) {
      if (written.paths.length === 0) return;
      this.addResolvedWrittenPaths(
        managed,
        written.paths.map((raw) => realpathLoose(resolveWrittenPath(raw, cwd))),
      );
      return;
    }
    if (
      event.type === "tool.start" &&
      typeof event.id === "string" &&
      this.isSharedCheckoutForWriteTracking(managed)
    ) {
      const before = this.takeDirtyFileSnapshot(cwd).catch(() => undefined);
      (managed.pendingOpaqueWriteSnapshots ??= new Map()).set(event.id, {
        cwd,
        before,
      });
      return;
    }
    this.addOpaqueWriteRoot(managed, cwd);
  }

  private isSharedCheckoutForWriteTracking(managed: ManagedSession): boolean {
    const worktreePath = managed.worktree?.path;
    const repoRoot = managed.worktree?.repoRoot;
    if (!worktreePath || !repoRoot) return true;
    return (
      realpathLoose(path.resolve(worktreePath)) ===
      realpathLoose(path.resolve(repoRoot))
    );
  }

  /** Bracket an opaque shell command's dirty file set with signatures. */
  private async takeDirtyFileSnapshot(
    cwd: string,
  ): Promise<DirtyFileSnapshot | undefined> {
    let result;
    try {
      result = await this.getGitService().dirtyFilesSnapshot(cwd);
    } catch {
      return undefined;
    }
    if (!result) return undefined;
    const signatures = new Map<string, string>();
    for (const file of result.files) {
      const abs = realpathLoose(path.join(result.topLevel, file));
      let signature: string;
      try {
        const st = await fs.promises.lstat(abs, { bigint: true });
        const kind = st.isFile()
          ? "f"
          : st.isSymbolicLink()
            ? "l"
            : st.isDirectory()
              ? "d"
              : "o";
        signature = `${kind}:${st.size}:${st.mtimeNs}`;
      } catch {
        signature = "missing";
      }
      signatures.set(abs, signature);
    }
    return { topLevel: result.topLevel, signatures };
  }

  /**
   * On `tool.end`, diff the checkout's dirty files against the
   * pre-command snapshot. Newly dirty or changed paths belong to this session;
   * untouched pre-existing dirty files stay foreign. A failed post-snapshot
   * falls back to the conservative opaque reading. Runs off the event loop in
   * the background and awaits the pre-command snapshot internally so a fast
   * tool.end can arrive before its pre-snapshot completed.
   */
  private scheduleFinishOpaqueWriteSnapshot(
    managed: ManagedSession,
    toolId: string,
  ): void {
    const finishes = (managed.opaqueWriteFinishes ??= new Set());
    const entry = managed.pendingOpaqueWriteSnapshots?.get(toolId);
    const task = this.finishOpaqueWriteSnapshot(managed, toolId).catch(
      (err: unknown) => {
        logIgnoredError("session.opaqueWriteSnapshot", err);
        if (entry) {
          const pending = managed.pendingOpaqueWriteSnapshots;
          if (pending?.get(toolId) === entry) {
            pending.delete(toolId);
            if (pending.size === 0) {
              managed.pendingOpaqueWriteSnapshots = undefined;
            }
          }
          this.addOpaqueWriteRoot(managed, entry.cwd);
        }
        this.persistSessionSummary(managed);
      },
    );
    finishes.add(task);
    const cleanup = () => {
      finishes.delete(task);
      if (finishes.size === 0 && managed.opaqueWriteFinishes === finishes) {
        managed.opaqueWriteFinishes = undefined;
      }
    };
    void task.then(cleanup, cleanup);
  }

  private async finishOpaqueWriteSnapshot(
    managed: ManagedSession,
    toolId: string,
  ): Promise<void> {
    const pending = managed.pendingOpaqueWriteSnapshots;
    const entry = pending?.get(toolId);
    if (!pending || !entry) return;
    // Keep the pending entry registered across both awaits: a concurrent delivery
    // check must fall back to conservative opaque ownership until the resolution
    // is recorded.
    const before = await entry.before;
    if (pending.get(toolId) !== entry) return;
    if (!before) {
      pending.delete(toolId);
      if (pending.size === 0) managed.pendingOpaqueWriteSnapshots = undefined;
      this.addOpaqueWriteRoot(managed, entry.cwd);
      this.persistSessionSummary(managed);
      return;
    }
    const after = await this.takeDirtyFileSnapshot(entry.cwd);
    if (pending.get(toolId) !== entry) return;
    pending.delete(toolId);
    if (pending.size === 0) managed.pendingOpaqueWriteSnapshots = undefined;
    if (!after) {
      this.addOpaqueWriteRoot(managed, entry.cwd);
      this.persistSessionSummary(managed);
      return;
    }
    const ownPaths: string[] = [];
    for (const [abs, signature] of after.signatures) {
      if (before.signatures.get(abs) !== signature) ownPaths.push(abs);
    }
    (managed.opaqueWriteResolutions ??= new Map()).set(toolId, ownPaths);
    this.addResolvedWrittenPaths(managed, ownPaths);
    this.persistSessionSummary(managed);
  }

  /** Await background tool.end snapshot resolutions that have started. */
  private async settlePendingOpaqueWriteFinishes(
    managed: ManagedSession,
  ): Promise<void> {
    while (managed.opaqueWriteFinishes?.size) {
      await Promise.allSettled([...managed.opaqueWriteFinishes]);
    }
  }

  /**
   * Merge the persisted event history into `writtenPaths` once per session
   * so sessions restored from disk (or written before this tracking) are attributed.
   */
  private async ensureWrittenPathsKnown(
    sessions: readonly ManagedSession[],
  ): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    for (const target of sessions) {
      if (target.writtenPathsBackfilled || target.wroteFiles === false) continue;
      try {
        const rows = await store.events.read({
          streamId: target.id,
          type: SESSION_EVENT_TOPIC,
          eventKinds: ["file.changed", "tool.start"],
        });
        for (const row of rows) {
          const payload = row.payload as SessionRuntimeEventPayload | undefined;
          const event = payload?.event;
          if (!isWorkspaceWriteEvent(event)) continue;
          this.recordWrittenPaths(
            target,
            event,
            typeof payload?.cwd === "string" ? payload.cwd : undefined,
          );
        }
        target.writtenPathsBackfilled = true;
      } catch (err: unknown) {
        logIgnoredError("delivery.backfillWrittenPaths", err);
      }
    }
  }

  /**
   * What the session tree did at or after `since` (ms), read from
   * persisted events: whether any turn was prompted, and which workspace paths
   * were written. Paths are relative to the session checkout when inside it,
   * absolute otherwise; `opaque` means a shell write with unknown paths.
   */
  async activitySince(
    sessionId: string,
    since: number,
  ): Promise<{
    readonly prompted: boolean;
    readonly writtenPaths: readonly string[];
    readonly opaque: boolean;
  }> {
    const managed = this.requireSession(sessionId);
    const store = this.getStore();
    if (!store) return { prompted: false, writtenPaths: [], opaque: false };
    const root = realpathLoose(managed.worktree?.path || managed.cwd || os.homedir());
    const promptRows = await store.events.read({
      streamId: managed.id,
      type: SESSION_USER_PROMPT_TOPIC,
      sinceTimestamp: since,
    });
    const prompted = promptRows.some((row) => row.timestamp >= since);
    const written = new Set<string>();
    let opaque = false;
    for (const target of [managed, ...this.collectDescendantSessions(managed.id)]) {
      const rows = await store.events.read({
        streamId: target.id,
        type: SESSION_EVENT_TOPIC,
        eventKinds: ["file.changed", "tool.start"],
        sinceTimestamp: since,
      });
      for (const row of rows) {
        if (row.timestamp < since) continue;
        const payload = row.payload as SessionRuntimeEventPayload | undefined;
        const event = payload?.event;
        if (!isWorkspaceWriteEvent(event)) continue;
        const res = writtenPathsFromEvent(event, isWorkspaceWritingShellCall);
        const eventRoot = this.replayWriteRoot(
          target,
          typeof payload?.cwd === "string" ? payload.cwd : undefined,
        );
        if (!eventRoot) continue;
        if (res.opaque) {
          const resolvedEventRoot = realpathLoose(path.resolve(eventRoot));
          if (
            resolvedEventRoot === root ||
            resolvedEventRoot.startsWith(`${root}${path.sep}`)
          ) {
            opaque = true;
          }
          continue;
        }
        for (const raw of res.paths) {
          const abs = realpathLoose(resolveWrittenPath(raw, eventRoot));
          const rel = path.relative(root, abs);
          written.add(rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : abs);
        }
      }
    }
    return { prompted, writtenPaths: [...written].sort(), opaque };
  }

  getCachedSessionDelivery(sessionId: string): SessionDeliveryStatus | null {
    return this.requireSession(sessionId).delivery ?? null;
  }

  async setSessionDeliveryRequirement(
    sessionId: string,
    requires: SessionDeliveryRequirement | null,
  ): Promise<SessionDeliveryStatus> {
    const managed = this.requireSession(sessionId);
    if (managed.parentSessionId) {
      throw new AppError(
        "SESSION_NOT_ROOT",
        -32011,
        "Delivery requirements apply to top-level sessions only",
        { sessionId },
      );
    }
    managed.deliveryRequires = requires ?? undefined;
    this.persistSessionSummary(managed);
    return this.inspectSessionDelivery(sessionId);
  }

  /** Ask the session to finish the outstanding delivery steps reported by the live check. */
  async continueSessionDelivery(sessionId: string): Promise<SessionDeliveryStatus> {
    const delivery = await this.inspectSessionDelivery(sessionId);
    if (delivery.archivable) return delivery;
    const managed = this.requireSession(sessionId);
    if (managed.status === "running") {
      throw new AppError(
        "SESSION_BUSY",
        -32012,
        "Session is still running; wait for the current turn to finish",
        { sessionId },
      );
    }
    await this.beginPrompt(sessionId, {
      text: buildDeliveryContinuePrompt(
        delivery,
        resolvePromptLanguage(this.getConfigStore()?.read().language),
      ),
    });
    return delivery;
  }

  /** Trigger a non-overlapping background delivery refresh for a session. */
  refreshDelivery(sessionId: string): void {
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.status === "disposed") return;
    this.refreshSessionDeliveryInBackground(managed);
  }

  /** Background refresh used after turns end; never overlaps per session. */
  private refreshSessionDeliveryInBackground(managed: ManagedSession): void {
    if (managed.parentSessionId || managed.archived) return;
    if (managed.deliveryRefresh) return;
    const run = this.inspectSessionDelivery(managed.id, { withForeignChanges: true })
      .catch((err: unknown) => {
        logIgnoredError("refreshSessionDelivery", err);
        return managed.delivery as SessionDeliveryStatus;
      })
      .finally(() => {
        managed.deliveryRefresh = undefined;
      });
    managed.deliveryRefresh = run;
  }

  private storeSessionDelivery(
    managed: ManagedSession,
    delivery: SessionDeliveryStatus,
  ): void {
    const prev = managed.delivery;
    // Keep the moment this session first became delivered. A later check
    // that still reports `delivered` must not move it, otherwise work registered after
    // delivery (post-merge deploys, production checks) would look older than delivery.
    const deliveredAt =
      delivery.state !== "delivered"
        ? undefined
        : prev?.state === "delivered"
          ? (prev.deliveredAt ?? prev.checkedAt)
          : delivery.checkedAt;
    const next =
      deliveredAt === undefined ? delivery : { ...delivery, deliveredAt };
    managed.delivery = next;
    this.denyLeftoverApprovalsIfDelivered(managed);
    if (prev && deliveryFingerprint(prev) === deliveryFingerprint(next)) {
      return;
    }
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: managed.id,
      delivery: next,
    } satisfies SessionDeliveryChangedPayload);
    if (!hasMergedPr(prev)) {
      this.maybeAutoArchive(managed);
    }
    if (next.shared && next.dirty === false && next.path) {
      this.refreshStaleSharedUncommittedSessions(managed.id, next.path);
    }
  }

  /**
   * When a shared checkout becomes clean, re-check sibling idle root sessions
   * that are still stuck on a stale `uncommitted` delivery snapshot for that
   * same checkout so foreign edits cleaned up later don't leave them flagged.
   */
  private refreshStaleSharedUncommittedSessions(
    sourceSessionId: string,
    checkoutPath: string,
  ): void {
    const cleanReal = this.safeRealpath(checkoutPath);
    for (const other of this.sessions.values()) {
      if (other.id === sourceSessionId) continue;
      if (other.parentSessionId || other.archived) continue;
      if (other.status === "running" || other.status === "disposed") continue;
      const d = other.delivery;
      if (!d || d.state !== "uncommitted" || !d.shared || !d.path) continue;
      if (this.safeRealpath(d.path) !== cleanReal) continue;
      this.refreshSessionDeliveryInBackground(other);
    }
  }

  /** Both signals that the work is finished, for a session automatic archiving may touch. */
  private isAutoArchiveDue(managed: ManagedSession): boolean {
    if (
      managed.parentSessionId ||
      managed.pinned ||
      managed.archived ||
      managed.status === "disposed" ||
      managed.outcome?.state !== "can_close" ||
      !hasMergedPr(managed.delivery)
    ) {
      return false;
    }
    try {
      return (
        this.getLayeredConfig()?.getEffectiveConfig(managed.projectCwd).session.delivery
          .autoArchiveOnMerged === true
      );
    } catch (err) {
      logIgnoredError("autoArchiveOnMerged.config", err);
      return false;
    }
  }

  private isAutoArchiveBlocked(managed: ManagedSession): boolean {
    if (this.getSessionBusyReason(managed) || this.getPendingWork(managed)?.reminder) {
      return true;
    }
    return [managed, ...this.collectDescendantSessions(managed.id)].some(
      (s) =>
        this.startingQueuedPrompts.has(s.id) ||
        this.hasPendingAutoContinuation(s.id) ||
        s.contextHandoffInProgress !== undefined ||
        (s.pendingTurnAdditions?.length ?? 0) > 0,
    );
  }

  /**
   * `session.delivery.autoArchiveOnMerged`: archives a root session once its PR is merged and
   * its outcome is `can_close`, whichever comes last. While anything is still running, queued
   * or waiting for the user, it is checked again later.
   */
  private maybeAutoArchive(managed: ManagedSession): void {
    if (this.autoArchivingSessionIds.has(managed.id)) return;
    this.cancelAutoArchiveCheck(managed.id);
    if (this.shuttingDown || !this.isAutoArchiveDue(managed)) return;
    if (this.isAutoArchiveBlocked(managed)) {
      this.scheduleAutoArchiveCheck(managed);
      return;
    }
    this.autoArchivingSessionIds.add(managed.id);
    queueMicrotask(() => {
      void this.autoArchive(managed)
        .catch((err: unknown) => {
          logIgnoredError("autoArchiveOnMerged", err);
          return false;
        })
        .then((recheck) => {
          this.autoArchivingSessionIds.delete(managed.id);
          if (recheck) this.maybeAutoArchive(managed);
        });
    });
  }

  private cancelAutoArchiveCheck(sessionId: string): void {
    clearTimeout(this.autoArchiveTimers.get(sessionId));
    this.autoArchiveTimers.delete(sessionId);
  }

  private scheduleAutoArchiveCheck(managed: ManagedSession): void {
    this.cancelAutoArchiveCheck(managed.id);
    const timer = setTimeout(() => this.maybeAutoArchive(managed), DEFERRED_ARCHIVE_SETTLE_MS);
    timer.unref?.();
    this.autoArchiveTimers.set(managed.id, timer);
  }

  /** Returns true when something started meanwhile, so the session must be checked again. */
  private async autoArchive(managed: ManagedSession): Promise<boolean> {
    const delivery = await this.inspectSessionDelivery(managed.id);
    if (this.shuttingDown || !delivery.archivable || !this.isAutoArchiveDue(managed)) {
      return false;
    }
    if (this.isAutoArchiveBlocked(managed)) return true;
    // Delivery was checked just now: `force` skips a second check that would open a gap here.
    await this.archiveSessionInternal(managed.id, { force: true });
    return false;
  }

  private async computeRawSessionDelivery(
    managed: ManagedSession,
    options?: InspectSessionDeliveryOptions,
  ): Promise<SessionDeliveryStatus> {
    const checkedAt = Date.now();
    const archiveOnPrOpen =
      typeof options?.archiveOnPrOpen === "boolean"
        ? options.archiveOnPrOpen
        : (this.getLayeredConfig()?.getEffectiveConfig(managed.projectCwd)
            .session.delivery.archiveOnPrOpen ?? false);

    const targetPath = managed.worktree?.path || managed.cwd;
    if (!targetPath) {
      return {
        sessionId: managed.id,
        target: "none",
        state: "none",
        archivable: true,
        shared: false,
        checkedAt,
      };
    }

    let pathExists = false;
    try {
      pathExists =
        fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory();
    } catch {
      pathExists = false;
    }
    if (!pathExists) {
      return {
        sessionId: managed.id,
        target: "none",
        state: "none",
        archivable: true,
        shared: false,
        path: targetPath,
        ...(managed.worktree?.repoRoot
          ? { repoRoot: managed.worktree.repoRoot }
          : {}),
        checkedAt,
      };
    }

    const git = this.getGitService();
    let repoRoot = managed.worktree?.repoRoot;
    try {
      const resolved = await git.resolveRepoRoot(targetPath);
      if (!resolved.isRepo) {
        return {
          sessionId: managed.id,
          target: "none",
          state: "none",
          archivable: true,
          shared: false,
          path: targetPath,
          checkedAt,
        };
      }
      repoRoot = repoRoot || resolved.repoRoot;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        sessionId: managed.id,
        target: managed.worktree?.path ? "worktree" : "repo",
        state: "unknown",
        archivable: false,
        shared: !managed.worktree?.path,
        path: targetPath,
        ...(repoRoot ? { repoRoot } : {}),
        reason: `Failed to resolve git repository: ${errMsg}`,
        error: errMsg,
        checkedAt,
      };
    }

    const targetReal = this.safeRealpath(targetPath);
    const repoReal = this.safeRealpath(repoRoot);
    let target: SessionDeliveryTarget = "repo";
    if (managed.worktree?.path && targetReal !== repoReal) {
      target = "worktree";
    } else if (targetReal !== repoReal) {
      try {
        const wtList = await git.worktreeList(repoRoot);
        const entry = wtList.worktrees.find(
          (e) => this.safeRealpath(e.path) === targetReal,
        );
        if (entry && !entry.isMain) {
          target = "worktree";
        }
      } catch {
        // Fall back to repo target if worktreeList fails.
      }
    }

    const shared = target === "repo";

    let inspected;
    try {
      inspected = await git.worktreeInspect(targetPath);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        sessionId: managed.id,
        target,
        state: "unknown",
        archivable: false,
        shared,
        path: targetPath,
        repoRoot,
        reason: `Failed to inspect git worktree: ${errMsg}`,
        error: errMsg,
        checkedAt,
      };
    }

    if (!inspected.exists) {
      return {
        sessionId: managed.id,
        target: "none",
        state: "none",
        archivable: true,
        shared: false,
        path: targetPath,
        repoRoot,
        checkedAt,
      };
    }

    if (inspected.gitError) {
      return {
        sessionId: managed.id,
        target,
        state: "unknown",
        archivable: false,
        shared,
        path: targetPath,
        repoRoot,
        reason: `Failed to inspect git status: ${inspected.gitError}`,
        error: inspected.gitError,
        checkedAt,
      };
    }

    const branch = inspected.branch ?? managed.worktree?.branch;
    const defaultBranch = inspected.defaultBranch;
    const baseFacts = {
      sessionId: managed.id,
      target,
      shared,
      path: targetPath,
      repoRoot,
      ...(branch ? { branch } : {}),
      ...(defaultBranch ? { defaultBranch } : {}),
      dirty: inspected.dirty,
      untracked: inspected.untracked,
      unpushedCommits: inspected.unpushedCommits,
      merged: inspected.merged,
      remoteExists: inspected.remoteExists,
      checkedAt,
    };

    // Only dirty files this session tree wrote count as its own work;
    // everything else in the checkout is reported as foreign and never blocks.
    const { ownFiles, foreignFiles, writtenOwnFiles, opaque } =
      await this.attributeChangedFiles(
        managed,
        inspected.changedFiles ?? [],
        inspected.topLevel ?? targetPath,
        shared,
      );
    const foreignChanges = toForeignChanges(foreignFiles);
    const base = {
      ...baseFacts,
      ...(foreignChanges ? { foreignChanges } : {}),
    };
    const ownDirty = ownFiles.length > 0;

    // A session tree that never wrote files is a pure
    // conversation; it only carries the foreign-changes hint.
    if (this.isReadOnlySessionTree(managed)) {
      return { ...base, state: "none", archivable: true };
    }

    type PrLookupResult = Awaited<ReturnType<SessionService["lookupDeliveryPr"]>>;
    const queryPrCheckers = (): Promise<PrLookupResult> =>
      this.lookupDeliveryPr({
        repoRoot,
        worktreePath: targetPath,
        // Only queried off the default branch, where `branch` is always set.
        branch: branch ?? "HEAD",
        ...(inspected.headSha ? { headSha: inspected.headSha } : {}),
        ...(defaultBranch ? { defaultBranch } : {}),
        ...(inspected.remoteUrl ? { remoteUrl: inspected.remoteUrl } : {}),
      });

    // Merged wins. A feature branch whose PR is already merged is
    // delivered even when its checkout is dirty or shared with other live writers.
    const onDefaultBranch =
      !branch || (defaultBranch !== undefined && branch === defaultBranch);
    let prLookupCache: PrLookupResult | undefined;
    if (ownDirty && !onDefaultBranch) {
      prLookupCache = await queryPrCheckers();
      if (!("error" in prLookupCache) && prLookupCache.pr?.state === "merged") {
        return {
          ...base,
          state: "delivered",
          archivable: true,
          pr: prLookupCache.pr,
        };
      }
    }

    // Shared default-branch checkout where the session's tracked PR(s) are all
    // merged and no written path hits the dirty files: don't blame foreign dirty
    // files on an unresolved opaque shell command (e.g. cleanup chore).
    if (
      ownDirty &&
      onDefaultBranch &&
      shared &&
      opaque &&
      writtenOwnFiles.length === 0
    ) {
      const mergedMeta = readMergedMetadataPr(managed.metadata);
      if (mergedMeta.allMerged) {
        const mergedForeign = toForeignChanges(inspected.changedFiles ?? []);
        return {
          ...baseFacts,
          ...(mergedForeign ? { foreignChanges: mergedForeign } : {}),
          state: "delivered",
          archivable: true,
          ...(mergedMeta.pr ? { pr: mergedMeta.pr } : {}),
        };
      }
    }

    if (ownDirty) {
      return {
        ...base,
        state: "uncommitted",
        archivable: false,
        uncommittedFiles: ownFiles.slice(0, DELIVERY_FILE_LIST_CAP),
        reason: `${ownFiles.length} file(s) written by this session are not committed`,
      };
    }

    if (onDefaultBranch) {
      if (inspected.unpushedCommits > 0) {
        return {
          ...base,
          state: "unpushed",
          archivable: false,
          reason: `Branch "${branch ?? "HEAD"}" has ${inspected.unpushedCommits} unpushed commit(s)`,
        };
      }
      const openMeta = readOpenMetadataPr(managed.metadata, defaultBranch);
      if (openMeta) {
        return {
          ...base,
          state: "pr_open",
          archivable: archiveOnPrOpen,
          pr: openMeta,
          ...(!archiveOnPrOpen
            ? { reason: `PR #${openMeta.number} is still open` }
            : {}),
        };
      }
      const mergedMeta = readMergedMetadataPr(managed.metadata);
      if (mergedMeta.allMerged && mergedMeta.pr) {
        return {
          ...base,
          state: "delivered",
          archivable: true,
          pr: mergedMeta.pr,
        };
      }
      return {
        ...base,
        state: "none",
        archivable: true,
      };
    }

    // Shared checkout sitting on an unrelated non-default branch (e.g. another
    // developer/session checked out `feat/other` in main repoRoot) while this
    // session's tracked PR lives on its own distinct feature branch (`fix/2727-...`):
    // attribute delivery to this session's tracked PR instead of the foreign branch.
    if (shared && !onDefaultBranch && hasDistinctMetadataPrBranch(managed.metadata, branch)) {
      const openMeta = readOpenMetadataPr(managed.metadata, defaultBranch);
      if (openMeta) {
        return {
          ...base,
          state: "pr_open",
          archivable: archiveOnPrOpen,
          pr: openMeta,
          ...(!archiveOnPrOpen
            ? { reason: `PR #${openMeta.number} is still open` }
            : {}),
        };
      }
      const mergedMeta = readMergedMetadataPr(managed.metadata);
      if (mergedMeta.allMerged && mergedMeta.pr) {
        return {
          ...base,
          state: "delivered",
          archivable: true,
          pr: mergedMeta.pr,
        };
      }
    }

    // Shared checkout sitting on a non-default branch without this session's own
    // dirty files: only attribute the branch (and its PR) when this session tree
    // has ownership evidence (matching metadata PR, unresolved opaque write, or
    // written paths intersecting the branch diff).
    if (
      shared &&
      !onDefaultBranch &&
      branch &&
      !(await this.sessionTreeOwnsSharedBranch(
        managed,
        branch,
        targetPath,
        inspected.topLevel ?? targetPath,
        inspected.defaultBranchRef,
      ))
    ) {
      return { ...base, state: "none", archivable: true };
    }

    if (inspected.merged) {
      return {
        ...base,
        state: "delivered",
        archivable: true,
      };
    }

    // Clean branch with no commits of its own: nothing was produced to deliver,
    // so it is neither "delivered" nor "unpushed".
    if (inspected.noOwnCommits) {
      return { ...base, state: "none", archivable: true };
    }

    // Squash/rebase merges leave the branch locally unmerged, and the host deletes
    // the remote branch afterwards: a missing remote is only "unpushed" when no
    // merged PR exists for this branch. The commits may also have been pushed under a
    // different branch name: a PR whose head is exactly HEAD proves they are.
    if (!inspected.remoteExists || inspected.unpushedCommits > 0) {
      prLookupCache ??= await queryPrCheckers();
      const pr = "error" in prLookupCache ? undefined : prLookupCache.pr;
      const headMatches =
        pr?.headSha !== undefined && pr.headSha === inspected.headSha;
      if (pr?.state === "merged" && (headMatches || !inspected.remoteExists)) {
        return { ...base, state: "delivered", archivable: true, pr };
      }
      if (pr?.state === "open" && headMatches) {
        return {
          ...base,
          state: "pr_open",
          archivable: archiveOnPrOpen,
          pr,
          ...(!archiveOnPrOpen ? { reason: `PR #${pr.number} is still open` } : {}),
        };
      }
    }

    if (inspected.unpushedCommits > 0 || !inspected.remoteExists) {
      return {
        ...base,
        state: "unpushed",
        archivable: false,
        reason: !inspected.remoteExists
          ? `Branch "${branch}" has not been pushed to remote`
          : `Branch "${branch}" has ${inspected.unpushedCommits} unpushed commit(s)`,
      };
    }

    // Branch is clean, pushed, and not locally merged into the default branch.
    // Query registered PR checkers (e.g. github-issues plugin).
    const prLookup = prLookupCache ?? (await queryPrCheckers());
    if ("error" in prLookup) {
      return {
        ...base,
        state: "unknown",
        archivable: false,
        reason: `PR checker "${prLookup.checkerId}" failed: ${prLookup.error}`,
        error: prLookup.error,
      };
    }
    const bestPr = prLookup.pr;

    if (bestPr) {
      if (bestPr.state === "merged") {
        return {
          ...base,
          state: "delivered",
          archivable: true,
          pr: bestPr,
        };
      }
      if (bestPr.state === "open") {
        return {
          ...base,
          state: "pr_open",
          archivable: archiveOnPrOpen,
          pr: bestPr,
          ...(!archiveOnPrOpen
            ? { reason: `PR #${bestPr.number} is still open` }
            : {}),
        };
      }
      return {
        ...base,
        state: "no_pr",
        archivable: false,
        pr: bestPr,
        reason: `PR #${bestPr.number} was closed without merging`,
      };
    }

    const state: SessionDeliveryState = "no_pr";
    return {
      ...base,
      state,
      archivable: false,
      reason: `Branch "${branch}" is pushed but has no pull request`,
    };
  }

  /** Queries registered PR checkers; a merged PR wins, then open, then any other. */
  private async lookupDeliveryPr(
    input: Parameters<SessionDeliveryPrChecker["check"]>[0],
  ): Promise<
    | { readonly pr: SessionDeliveryPrInfo | undefined }
    | { readonly checkerId: string; readonly error: string }
  > {
    const checkers = this.kernel.contributions.getAll<SessionDeliveryPrChecker>(
      SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
    );
    let bestPr: SessionDeliveryPrInfo | undefined;
    for (const checker of checkers) {
      if (!checker || typeof checker.check !== "function") continue;
      let result: SessionDeliveryPrInfo | null | undefined;
      try {
        result = await checker.check(input);
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return { checkerId: checker.id, error: errMsg };
      }
      if (result) {
        if (result.state === "merged") {
          bestPr = result;
          break;
        }
        if (result.state === "open" && bestPr?.state !== "open") {
          bestPr = result;
        } else if (!bestPr) {
          bestPr = result;
        }
      }
    }
    return { pr: bestPr };
  }

  async archiveSession(
    sessionId: string,
    options?: ArchiveSessionOptions,
  ): Promise<SessionSummary> {
    if (options?.whenSettled) {
      const managed = this.requireSession(sessionId);
      if (!managed.archived && this.hasRunningWork(managed)) {
        this.cancelDeferredArchive(sessionId);
        this.deferredArchives.set(sessionId, { options });
        this.scheduleDeferredArchive(managed);
        return this.toSummary(managed);
      }
    }
    return this.archiveSessionInternal(sessionId, options);
  }

  private hasRunningWork(managed: ManagedSession): boolean {
    return [managed, ...this.collectDescendantSessions(managed.id)].some(
      (s) => s.status === "running" || this.countActiveSubagents(s.id) > 0,
    );
  }

  private cancelDeferredArchive(sessionId: string): void {
    clearTimeout(this.deferredArchives.get(sessionId)?.timer);
    this.deferredArchives.delete(sessionId);
  }

  /** Waits a moment after work ends: a finished subagent's result starts another turn. */
  private scheduleDeferredArchive(managed: ManagedSession): void {
    const pending = this.deferredArchives.get(managed.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      if (this.deferredArchives.get(managed.id) !== pending) return;
      if (this.hasRunningWork(managed)) {
        // A nested subagent may finish without changing this session's own activity.
        this.scheduleDeferredArchive(managed);
        return;
      }
      this.deferredArchives.delete(managed.id);
      if (managed.archived || managed.status === "disposed") return;
      void this.archiveSession(managed.id, pending.options).catch((err: unknown) =>
        logIgnoredError("deferredArchive", err),
      );
    }, DEFERRED_ARCHIVE_SETTLE_MS);
    pending.timer.unref?.();
  }

  private async archiveSessionInternal(
    sessionId: string,
    options?: ArchiveSessionOptions,
    batchCtx?: BatchWorktreeCleanupContext,
  ): Promise<SessionSummary> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    const descendants = this.collectDescendantSessions(sessionId);
    if (managed.archived && descendants.every((child) => child.archived)) {
      return this.toSummary(managed);
    }
    if (!options?.force) {
      const delivery = await this.inspectSessionDelivery(sessionId);
      if (!delivery.archivable) {
        throw new AppError(
          "SESSION_UNDELIVERED",
          -32010,
          delivery.reason ??
            `Session "${sessionId}" has undelivered work (${delivery.state}). Pass force=true to archive anyway.`,
          { sessionId, delivery },
        );
      }
    }
    const now = Date.now();
    const agents = this.kernel.services.tryGet<AgentServiceLike>("agents");
    if (agents?.stopAll) {
      await agents
        .stopAll({
          sessionId,
          termination: {
            by: "system",
            trigger: "session_archive",
            reason: "会话已归档",
          },
        })
        .catch(ignoreError("archive.stopAgents"));
    }
    const targets: ManagedSession[] = [managed, ...descendants];
    for (const target of targets) {
      this.clearCoreApprovalsForSession(target.id, "Session archived");
      this.cancelPendingAsksForSession(target.id);
      target.pendingApprovals.clear();
      target.pendingApprovalDetails.clear();
      this.clearForwardedApprovalsForChild(target.id);
      const active = target.activePrompt;
      if (active) {
        try {
          await target.runtimeSession?.abort();
        } catch (err: unknown) {
          logIgnoredError("archive.abort", err);
        }
        await active.catch(ignoreError("archive.awaitActiveTurn"));
      }
      const handoff = target.contextHandoffInProgress;
      if (handoff) {
        try {
          await target.runtimeSession?.abort();
        } catch (err: unknown) {
          logIgnoredError("archive.abortHandoff", err);
        }
        await handoff.catch(ignoreError("archive.awaitHandoff"));
      }
      if (target.runtimeSession || target.mcpBridgeDisposer) {
        try {
          await target.runtimeSession?.dispose();
        } catch (err: unknown) {
          logIgnoredError("archive.disposeRuntime", err);
        } finally {
          target.runtimeSession = undefined;
          target.mcpBridgeDisposer?.();
          target.mcpBridgeDisposer = undefined;
          target.mcpBridgeSession = undefined;
          if (target.status === "running") {
            target.status = "idle";
          }
        }
      }
    }
    for (const target of targets) {
      if (target.archived) continue;
      target.archived = true;
      target.archivedAt = now;
      this.cancelAutoArchiveCheck(target.id);
      target.interrupted = undefined;
      target.interruptReason = undefined;
      this.clearStallState(target);
      if (target.parentSessionId) {
        const droppedKey =
          target.prefixSnapshotBlobKey ??
          (target.prefixSnapshot
            ? prefixSnapshotBlobKey(target.prefixSnapshot)
            : undefined);
        if (droppedKey) {
          (target.retiredPrefixSnapshotBlobKeys ??= new Set()).add(droppedKey);
        }
      }
      defaultSessionFileLedger.invalidateSession(target.id);
      this.hardGateOnceGrants.delete(target.id);
      this.persistSessionSummary(target);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(target));
    }
    const mergeCheck = createWorktreeMergeCheck(batchCtx?.originDefaultByRepo);
    // The root and its subagents usually share one worktree.
    const byWorktree = new Map<string, ManagedSession[]>();
    for (const target of targets) {
      const key = this.safeRealpath(
        target.worktree?.path && target.worktree.repoRoot ? target.worktree.path : target.cwd,
      );
      const group = byWorktree.get(key);
      if (group) group.push(target);
      else byWorktree.set(key, [target]);
    }
    await mapWithConcurrency(
      [...byWorktree],
      WORKTREE_CLEANUP_CONCURRENCY,
      async ([worktreePath, group]) => {
        const cleanup = await this.cleanupSessionWorktree(
          group[0]!,
          "archive",
          batchCtx,
          mergeCheck,
        );
        const sharers = new Set([...group, ...this.findReferencingSessions(worktreePath)]);
        if (cleanup.retained) {
          this.recordWorktreeRetained(sharers, cleanup.retained, cleanup.error);
        } else if (cleanup.goneFrom) {
          this.recordWorktreeGone(sharers, worktreePath, cleanup.goneFrom);
        }
      },
    );
    return this.toSummary(managed);
  }

  private normalizeCleanupProjectPath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) return ".";
    if (trimmed === "~") return os.homedir();
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return path.resolve(os.homedir(), trimmed.slice(2));
    }
    return path.resolve(trimmed);
  }

  /** Root sessions that are neither disposed nor archived (clean classification scope). */
  private listLiveRootSessionsForClean(): ManagedSession[] {
    const out: ManagedSession[] = [];
    for (const s of this.sessions.values()) {
      if (s.status === "disposed" || s.archived || s.parentSessionId) continue;
      out.push(s);
    }
    return out;
  }

  /**
   * Superseded: another newer live (unarchived) root session works on at least one of
   * this session's `metadata.issueNumbers`.
   */
  private isSupersededForClean(
    candidate: ManagedSession,
    liveRoots: readonly ManagedSession[],
  ): boolean {
    const issues = this.readMetadataIssueNumbers(candidate.metadata);
    if (issues.length === 0) return false;
    return liveRoots.some(
      (other) =>
        other.id !== candidate.id &&
        other.createdAt > candidate.createdAt &&
        this.readMetadataIssueNumbers(other.metadata).some((n) => issues.includes(n)),
    );
  }

  /**
   * Orphaned PR: this session's metadata still lists an open/draft PR, the session is
   * idle (already filtered by the caller) and no other live root session references
   * the same PR or any of its issues.
   */
  private isOrphanedPrForClean(
    candidate: ManagedSession,
    liveRoots: readonly ManagedSession[],
  ): boolean {
    const openPrs = readMetadataPullRequests(candidate.metadata).filter(
      (pr) => pr.state === "open" || pr.state === "draft",
    );
    if (openPrs.length === 0) return false;
    const urls = new Set(openPrs.map((pr) => pr.url));
    const issues = new Set<number>(this.readMetadataIssueNumbers(candidate.metadata));
    for (const pr of openPrs) for (const n of pr.issueNumbers) issues.add(n);
    return !liveRoots.some((other) => {
      if (other.id === candidate.id) return false;
      if (
        readMetadataPullRequests(other.metadata).some((pr) => urls.has(pr.url))
      ) {
        return true;
      }
      return this.readMetadataIssueNumbers(other.metadata).some((n) => issues.has(n));
    });
  }

  /** True if startup hydration failed or the latest persisted-session health check failed (S3). */
  hasSessionLoadFailure(): boolean {
    return (
      this.sessionHydrationFailed || this.lastPersistedCheckHealthy === false
    );
  }

  private isValidPersistedSessionSummary(
    val: unknown,
  ): val is PersistedSessionSummary {
    return (
      val !== null &&
      typeof val === "object" &&
      typeof (val as { readonly id?: unknown }).id === "string" &&
      (val as { readonly id: string }).id.length > 0
    );
  }

  /**
   * Re-checks persisted session KV records so corruption introduced after startup is also detected,
   * and rebuilds persisted-only runtime references and persisted session IDs from the current store.
   * Only startup `hydrateFromStore()` failures are sticky; post-startup failures recover on a later
   * healthy check. Concurrent creates/deletes between `kv.list` and `kv.listEntries` are re-verified
   * per suspicious key via `kv.get` (and `kv.list(key)` when `get` returns `undefined`).
   */
  async checkPersistedSessionsHealthy(): Promise<boolean> {
    if (this.sessionHydrationFailed) {
      this.lastPersistedCheckHealthy = false;
      return false;
    }
    const store = this.getStore();
    if (!store) {
      this.persistedOnlyRuntimeRefs = new Set();
      this.persistedSessionIds = new Set();
      this.lastPersistedCheckHealthy = true;
      return true;
    }

    const verifySuspiciousKey = async (
      key: string,
    ): Promise<
      | { readonly ok: true; readonly summary?: PersistedSessionSummary }
      | { readonly ok: false }
    > => {
      let reread: PersistedSessionSummary | undefined;
      try {
        reread = await store.kv.get<PersistedSessionSummary>(key);
      } catch {
        return { ok: false };
      }
      if (reread !== undefined) {
        return this.isValidPersistedSessionSummary(reread)
          ? { ok: true, summary: reread }
          : { ok: false };
      }
      // `kv.get(key)` returned `undefined`: if `key` is no longer in `kv.list` it was
      // concurrently deleted; if `kv.list` still contains it, the record is unreadable/corrupt.
      const stillListed = await store.kv.list(key);
      if (stillListed.includes(key)) {
        return { ok: false };
      }
      return { ok: true };
    };

    try {
      const allKeys = await store.kv.list(SESSION_KV_PREFIX);
      const validSummaries = new Map<string, PersistedSessionSummary>();
      if (store.kv.listEntries) {
        const entries =
          await store.kv.listEntries<PersistedSessionSummary>(SESSION_KV_PREFIX);
        const entryByKey = new Map(entries.map((e) => [e.key, e.value]));
        const keysToCheck = new Set<string>(allKeys);
        for (const e of entries) {
          keysToCheck.add(e.key);
        }
        for (const k of keysToCheck) {
          const val = entryByKey.get(k);
          if (this.isValidPersistedSessionSummary(val)) {
            validSummaries.set(k, val);
            continue;
          }
          const verified = await verifySuspiciousKey(k);
          if (!verified.ok) {
            this.lastPersistedCheckHealthy = false;
            return false;
          }
          if (verified.summary) {
            validSummaries.set(k, verified.summary);
          }
        }
      } else {
        for (const k of allKeys) {
          const verified = await verifySuspiciousKey(k);
          if (!verified.ok) {
            this.lastPersistedCheckHealthy = false;
            return false;
          }
          if (verified.summary) {
            validSummaries.set(k, verified.summary);
          }
        }
      }

      const nextPersistedOnlyRefs = new Set<string>();
      const nextPersistedSessionIds = new Set<string>();
      for (const summary of validSummaries.values()) {
        if (summary.status === "disposed") {
          continue;
        }
        if (this.disposedSessionIds.has(summary.id)) {
          continue;
        }
        nextPersistedSessionIds.add(summary.id);
        const live = this.sessions.get(summary.id);
        if (live && live.status !== "disposed") {
          continue;
        }
        const rtSid =
          typeof summary.runtimeSessionId === "string" &&
          summary.runtimeSessionId.length > 0
            ? summary.runtimeSessionId
            : summary.id;
        if (
          typeof summary.runtimeId === "string" &&
          summary.runtimeId.length > 0
        ) {
          nextPersistedOnlyRefs.add(`${summary.runtimeId}\0${rtSid}`);
        }
      }

      this.persistedOnlyRuntimeRefs = nextPersistedOnlyRefs;
      this.persistedSessionIds = nextPersistedSessionIds;
      this.lastPersistedCheckHealthy = true;
      return true;
    } catch {
      this.lastPersistedCheckHealthy = false;
      return false;
    }
  }

  /**
   * Returns `true` unless `sessionId` is known to be permanently gone: returns `true` when
   * persisted-session health is unknown/unhealthy (S3), when the session is still registered
   * in `this.sessions` (any status, including in-progress `keepPersisted` or permanent dispose),
   * or when a non-disposed persisted record is tracked.
   */
  hasPersistedOrLiveSession(sessionId: string): boolean {
    if (!sessionId) {
      return true;
    }
    if (this.sessionHydrationFailed || this.lastPersistedCheckHealthy !== true) {
      return true;
    }
    if (this.disposedSessionIds.has(sessionId)) {
      return false;
    }
    if (this.sessions.has(sessionId)) {
      return true;
    }
    return this.persistedSessionIds.has(sessionId);
  }

  /**
   * Determines whether a runtime session file is still referenced by any non-disposed session,
   * persisted-only session record, live runtime handle, rollback undo stash, or in-flight
   * runtime disposal/rebind.
   * Returns `"unknown"` unless startup hydration succeeded and the latest persisted-session
   * health check passed (`lastPersistedCheckHealthy === true`) (S3).
   */
  getSessionStateForStorage(ref: StorageSessionRef): StorageSessionState {
    if (this.sessionHydrationFailed || this.lastPersistedCheckHealthy !== true) {
      return "unknown";
    }
    const runtimeId = ref.runtimeId;
    const runtimeSessionId = ref.runtimeSessionId;
    if (!runtimeId || !runtimeSessionId) {
      return "unknown";
    }
    const refKey = `${runtimeId}\0${runtimeSessionId}`;
    if (this.disposingRuntimeRefs.has(refKey)) {
      return "referenced";
    }
    if (this.persistedOnlyRuntimeRefs.has(refKey)) {
      return "referenced";
    }
    for (const managed of this.sessions.values()) {
      if (this.disposedSessionIds.has(managed.id)) {
        continue;
      }
      if (
        managed.runtimeId === runtimeId &&
        (managed.runtimeSessionId ?? managed.id) === runtimeSessionId
      ) {
        return "referenced";
      }
      const liveRef = managed.runtimeSession?.ref;
      if (
        liveRef &&
        liveRef.runtimeId === runtimeId &&
        liveRef.sessionId === runtimeSessionId
      ) {
        return "referenced";
      }
      const undo = managed.rollbackUndo;
      if (undo) {
        if (
          undo.previousRuntimeRef &&
          undo.previousRuntimeRef.runtimeId === runtimeId &&
          undo.previousRuntimeRef.runtimeSessionId === runtimeSessionId
        ) {
          return "referenced";
        }
        if (managed.runtimeId === runtimeId && managed.id === runtimeSessionId) {
          return "referenced";
        }
        const pos = undo.runtimePosition as
          | { readonly sessionId?: unknown }
          | undefined;
        if (
          pos &&
          typeof pos === "object" &&
          typeof pos.sessionId === "string" &&
          managed.runtimeId === runtimeId &&
          pos.sessionId === runtimeSessionId
        ) {
          return "referenced";
        }
      }
    }
    return "unreferenced";
  }

  /** Collects deduplicated runtime session refs for a session and all of its descendants. */
  collectRuntimeRefsForSessionTree(sessionId: string): readonly StorageSessionRef[] {
    const managed = this.sessions.get(sessionId);
    if (!managed) {
      return [];
    }
    const seen = new Set<string>();
    const out: StorageSessionRef[] = [];
    const addRef = (runtimeId: string | undefined, runtimeSessionId: string | undefined) => {
      if (!runtimeId || !runtimeSessionId) return;
      const key = `${runtimeId}\0${runtimeSessionId}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ runtimeId, runtimeSessionId });
    };
    const nodes = [managed, ...this.collectDescendantSessions(sessionId)];
    for (const node of nodes) {
      addRef(node.runtimeId, node.runtimeSessionId ?? node.id);
      if (node.runtimeSession?.ref) {
        addRef(node.runtimeSession.ref.runtimeId, node.runtimeSession.ref.sessionId);
      }
      if (node.rollbackUndo?.previousRuntimeRef) {
        addRef(
          node.rollbackUndo.previousRuntimeRef.runtimeId,
          node.rollbackUndo.previousRuntimeRef.runtimeSessionId,
        );
      }
    }
    return out;
  }

  private collectAncestorSessions(sessionId: string): ManagedSession[] {
    const ancestors: ManagedSession[] = [];
    const visited = new Set<string>([sessionId]);
    let cur = this.sessions.get(sessionId)?.parentSessionId;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const parent = this.sessions.get(cur);
      if (!parent) break;
      ancestors.push(parent);
      cur = parent.parentSessionId;
    }
    return ancestors;
  }

  private isSessionPinnedTree(managed: ManagedSession): boolean {
    if (managed.pinned) return true;
    for (const ancestor of this.collectAncestorSessions(managed.id)) {
      if (ancestor.pinned) return true;
    }
    for (const child of this.collectDescendantSessions(managed.id)) {
      if (child.pinned) return true;
    }
    return false;
  }

  private getSessionIsolationBlock(managed: ManagedSession): string | undefined {
    const agentSvc = this.kernel.services.tryGet<{
      listAgents?(): readonly {
        readonly parentSessionId?: string;
        readonly childSessionId?: string;
        readonly isolation?: Readonly<Record<string, unknown>>;
      }[];
    }>("agents");
    if (!agentSvc?.listAgents) return undefined;
    const subtreeIds = new Set<string>([
      managed.id,
      ...this.collectDescendantSessions(managed.id).map((c) => c.id),
    ]);
    for (const rec of agentSvc.listAgents()) {
      const isoStatus =
        rec.isolation && typeof rec.isolation.status === "string"
          ? rec.isolation.status
          : undefined;
      if (isoStatus !== "active" && isoStatus !== "patch_ready") {
        continue;
      }
      if (
        (rec.childSessionId && subtreeIds.has(rec.childSessionId)) ||
        (rec.parentSessionId && subtreeIds.has(rec.parentSessionId))
      ) {
        return `subagent isolation is ${isoStatus}`;
      }
    }
    return undefined;
  }

  private getSessionBusyReason(
    managed: ManagedSession,
    options?: { readonly checkAncestors?: boolean },
  ): { readonly reason: StorageKeepReason; readonly detail?: string } | undefined {
    const unattendedSvc = this.kernel.services.tryGet<{
      hasPendingAttentionForSession?(sessionId: string): boolean;
    }>("unattended");
    const secretarySvc = this.kernel.services.tryGet<{
      hasPendingSwitchTarget?(sessionId: string): boolean;
    }>("secretary");
    const autopilotSvc = this.kernel.services.tryGet<{
      isSessionManaged?(sessionId: string): boolean;
    }>("autopilot");

    const checkNode = (
      node: ManagedSession,
    ): { readonly reason: StorageKeepReason; readonly detail?: string } | undefined => {
      if (
        node.status === "running" ||
        node.activePrompt ||
        node.activity.state === "thinking" ||
        node.activity.state === "tool" ||
        node.activity.state === "stalled" ||
        this.countActiveSubagents(node.id) > 0 ||
        this.countRunningBashJobs(node.id) > 0
      ) {
        return { reason: "running" };
      }
      if (secretarySvc?.hasPendingSwitchTarget?.(node.id)) {
        return { reason: "waiting", detail: "pending secretary switch" };
      }
      if (autopilotSvc?.isSessionManaged?.(node.id)) {
        return { reason: "in_use", detail: "managed by autopilot" };
      }
      if (
        node.queuedPrompts.length > 0 ||
        node.pendingApprovals.size > 0 ||
        this.countPendingAsks(node) > 0 ||
        node.activity.state === "waiting_approval" ||
        node.activity.state === "waiting_input" ||
        node.activity.state === "waiting_agents" ||
        node.outcome?.state === "needs_user" ||
        node.outcome?.state === "blocked" ||
        node.outcome?.state === "background" ||
        unattendedSvc?.hasPendingAttentionForSession?.(node.id)
      ) {
        return { reason: "waiting" };
      }
      return undefined;
    };

    const selfBusy = checkNode(managed);
    if (selfBusy) return selfBusy;

    for (const child of this.collectDescendantSessions(managed.id)) {
      const childBusy = checkNode(child);
      if (childBusy) return childBusy;
    }

    if (options?.checkAncestors) {
      for (const ancestor of this.collectAncestorSessions(managed.id)) {
        const ancestorBusy = checkNode(ancestor);
        if (ancestorBusy) return ancestorBusy;
      }
    }

    const isoDetail = this.getSessionIsolationBlock(managed);
    if (isoDetail) {
      return { reason: "undelivered", detail: isoDetail };
    }
    return undefined;
  }

  private getSubagentEligibilityBlock(
    managed: ManagedSession,
  ): { readonly reason: StorageKeepReason; readonly detail?: string; readonly endedAt?: number } | undefined {
    const agentSvc = this.kernel.services.tryGet<{
      listAgents?(): readonly {
        readonly childSessionId?: string;
        readonly status?: string;
        readonly endedAt?: number;
        readonly lastActivityAt?: number;
        readonly isolation?: Readonly<Record<string, unknown>>;
      }[];
    }>("agents");
    const allAgents = agentSvc?.listAgents?.() ?? [];
    const byChildId = new Map(
      allAgents
        .filter((a) => typeof a.childSessionId === "string" && a.childSessionId.length > 0)
        .map((a) => [a.childSessionId!, a]),
    );
    const ancestors = this.collectAncestorSessions(managed.id);
    const rootAncestor =
      ancestors.length > 0 ? ancestors[ancestors.length - 1] : undefined;
    const isRootArchived = Boolean(
      rootAncestor &&
        !rootAncestor.parentSessionId &&
        rootAncestor.archived === true,
    );

    const checkOne = (
      child: ManagedSession,
    ): { readonly reason: StorageKeepReason; readonly detail?: string } | undefined => {
      const rec = byChildId.get(child.id);
      if (!rec) {
        return { reason: "unknown", detail: "no agent record for child session" };
      }
      const status = rec.status;
      if (status === "queued" || status === "running") {
        return { reason: "running", detail: `subagent status is ${status}` };
      }
      if (status === "waiting_approval") {
        return { reason: "waiting", detail: "subagent is waiting for approval" };
      }
      if (status === "idle" || status === "aborted") {
        if (!isRootArchived) {
          return { reason: "in_use", detail: `subagent is continuable (${status})` };
        }
      } else if (status !== "expired" && status !== "failed" && status !== "killed") {
        return { reason: "unknown", detail: `unrecognized subagent status: ${String(status)}` };
      }
      const isoStatus =
        rec.isolation && typeof rec.isolation.status === "string"
          ? rec.isolation.status
          : undefined;
      if (isoStatus === "active" || isoStatus === "patch_ready") {
        return { reason: "undelivered", detail: `subagent isolation is ${isoStatus}` };
      }
      return undefined;
    };

    const selfBlock = checkOne(managed);
    if (selfBlock) return selfBlock;
    for (const desc of this.collectDescendantSessions(managed.id)) {
      const descBlock = checkOne(desc);
      if (descBlock) return descBlock;
    }
    return undefined;
  }

  private getPendingWorkWithDescendants(
    managed: ManagedSession,
  ): { readonly openTodos: number; readonly reminder: boolean } | undefined {
    const automations = this.kernel.services.tryGet<{
      hasPendingReminder?(sessionId: string): boolean;
    }>("automations");
    let openTodos = managed.openTodos ?? 0;
    let reminder = automations?.hasPendingReminder?.(managed.id) === true;
    for (const child of this.collectDescendantSessions(managed.id)) {
      openTodos += child.openTodos ?? 0;
      if (automations?.hasPendingReminder?.(child.id) === true) {
        reminder = true;
      }
    }
    return openTodos > 0 || reminder ? { openTodos, reminder } : undefined;
  }

  private resolveSessionLastUsedAt(managed: ManagedSession, targetKind: "roots" | "subagents"): number {
    if (targetKind === "subagents") {
      const agentSvc = this.kernel.services.tryGet<{
        listAgents?(): readonly {
          readonly childSessionId?: string;
          readonly endedAt?: number;
        }[];
      }>("agents");
      const rec = agentSvc?.listAgents?.().find((a) => a.childSessionId === managed.id);
      if (typeof rec?.endedAt === "number" && Number.isFinite(rec.endedAt)) {
        return rec.endedAt;
      }
    }
    return managed.archivedAt ?? managed.lastActiveAt ?? managed.createdAt;
  }

  private recheckSessionSyncForDispose(
    sessionId: string,
    opts: {
      readonly archivedOnly: boolean;
      readonly includePinned: boolean;
      readonly includeUndelivered: boolean;
      readonly targetKind: "roots" | "subagents";
      readonly cutoffAt?: number;
    },
  ):
    | { readonly ok: true; readonly managed: ManagedSession }
    | { readonly ok: false; readonly reason: StorageKeepReason; readonly detail?: string } {
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.status === "disposed") {
      return { ok: false, reason: "already_gone" };
    }
    if (opts.targetKind === "subagents") {
      if (!managed.parentSessionId) {
        return { ok: false, reason: "changed", detail: "not a subagent session" };
      }
      const subBlock = this.getSubagentEligibilityBlock(managed);
      if (subBlock) {
        return { ok: false, reason: subBlock.reason, detail: subBlock.detail };
      }
    } else if (managed.parentSessionId) {
      return { ok: false, reason: "changed", detail: "not a root session" };
    }
    if (opts.archivedOnly && !managed.archived) {
      return { ok: false, reason: "not_archived" };
    }
    if (!opts.includePinned && this.isSessionPinnedTree(managed)) {
      return { ok: false, reason: "pinned" };
    }
    const busy = this.getSessionBusyReason(managed, {
      checkAncestors: opts.targetKind === "subagents",
    });
    if (busy) {
      return { ok: false, reason: busy.reason, detail: busy.detail };
    }
    if (!opts.includeUndelivered) {
      const pendingWork = this.getPendingWorkWithDescendants(managed);
      if (pendingWork) {
        return pendingWork.openTodos > 0
          ? {
              ok: false,
              reason: "open_todos",
              detail: `${pendingWork.openTodos} unfinished todo item(s)`,
            }
          : { ok: false, reason: "waiting", detail: "pending reminder" };
      }
    }
    if (opts.cutoffAt !== undefined) {
      const lastUsed = this.resolveSessionLastUsedAt(managed, opts.targetKind);
      if (lastUsed > opts.cutoffAt) {
        return { ok: false, reason: "too_recent" };
      }
    }
    return { ok: true, managed };
  }

  private isSessionBusyForCleanup(managed: ManagedSession): boolean {
    return this.getSessionBusyReason(managed) !== undefined;
  }

  private async selectCleanTargets(options?: CleanSessionsOptions): Promise<{
    readonly mode: "archive" | "dispose";
    readonly targets: ManagedSession[];
    readonly skippedPinnedCount: number;
    readonly skippedActiveCount: number;
    readonly skippedUndelivered: CleanSkippedUndelivered[];
    readonly skippedDetails: CleanSkippedDetail[];
    readonly groups: CleanSessionGroups;
    readonly groupOf: Map<string, keyof CleanArchivedCounts>;
  }> {
    const mode = options?.mode === "dispose" ? "dispose" : "archive";
    const dryRun = options?.dryRun === true;
    const includePinned = options?.includePinned === true;
    const archivedOnly = options?.archivedOnly === true;
    const targetKind = options?.targetKind === "subagents" ? "subagents" : "roots";
    const includeArchived =
      archivedOnly || targetKind === "subagents"
        ? true
        : mode === "dispose"
          ? options?.includeArchived === true
          : false;
    const includeUndelivered = options?.includeUndelivered === true;
    const now = options?.now ?? Date.now();
    const keepRecent =
      typeof options?.keepRecent === "number" &&
      Number.isFinite(options.keepRecent) &&
      options.keepRecent > 0
        ? Math.floor(options.keepRecent)
        : 0;
    const olderThanMs =
      typeof options?.olderThanMs === "number" &&
      Number.isFinite(options.olderThanMs) &&
      options.olderThanMs > 0
        ? options.olderThanMs
        : typeof options?.olderThanDays === "number" &&
            Number.isFinite(options.olderThanDays) &&
            options.olderThanDays > 0
          ? options.olderThanDays * 24 * 60 * 60 * 1000
          : undefined;
    const cutoffAt = olderThanMs !== undefined ? now - olderThanMs : undefined;
    const excludedIds = new Set(
      (options?.excludeSessionIds ?? []).filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      ),
    );
    const allowlist = Array.isArray(options?.sessionIds)
      ? new Set(
          options.sessionIds.filter(
            (id): id is string =>
              typeof id === "string" && id.trim().length > 0,
          ),
        )
      : undefined;
    const targetProjectPath =
      options?.projectCwd && options.projectCwd.trim().length > 0
        ? this.normalizeCleanupProjectPath(options.projectCwd)
        : undefined;

    let skippedPinnedCount = 0;
    let skippedActiveCount = 0;
    const skippedDetails: CleanSkippedDetail[] = [];
    const eligible: ManagedSession[] = [];

    const pushSkipped = (
      managed: ManagedSession,
      reason: StorageKeepReason,
      detail?: string,
    ) => {
      skippedDetails.push({
        sessionId: managed.id,
        title: managed.title ?? "",
        reason,
        ...(detail ? { detail } : {}),
        lastUsedAt: this.resolveSessionLastUsedAt(managed, targetKind),
      });
    };

    for (const managed of this.sessions.values()) {
      if (this.disposedSessionIds.has(managed.id)) {
        continue;
      }
      if (targetKind === "roots" && managed.parentSessionId) {
        continue;
      }
      if (targetKind === "subagents" && !managed.parentSessionId) {
        continue;
      }
      if (targetProjectPath !== undefined) {
        const sessProjPath = this.normalizeCleanupProjectPath(
          managed.projectCwd || managed.cwd,
        );
        if (sessProjPath !== targetProjectPath) {
          continue;
        }
      }
      if (allowlist && !allowlist.has(managed.id)) {
        continue;
      }
      if (excludedIds.has(managed.id)) {
        continue;
      }
      if (archivedOnly) {
        if (!managed.archived) {
          if (allowlist?.has(managed.id)) {
            pushSkipped(managed, "not_archived");
          }
          continue;
        }
      } else if (managed.archived && !includeArchived) {
        continue;
      }
      if (targetKind === "subagents") {
        const subBlock = this.getSubagentEligibilityBlock(managed);
        if (subBlock) {
          if (subBlock.reason === "running" || subBlock.reason === "waiting") {
            skippedActiveCount++;
          }
          pushSkipped(managed, subBlock.reason, subBlock.detail);
          continue;
        }
      }
      if (this.isSessionPinnedTree(managed) && !includePinned) {
        skippedPinnedCount++;
        pushSkipped(managed, "pinned");
        continue;
      }
      const busy = this.getSessionBusyReason(managed, {
        checkAncestors: targetKind === "subagents",
      });
      if (busy) {
        skippedActiveCount++;
        pushSkipped(managed, busy.reason, busy.detail);
        continue;
      }
      eligible.push(managed);
    }

    // Sort newest first so `keepRecent` preserves the N most recently active sessions
    eligible.sort((a, b) => {
      const aAt = this.resolveSessionLastUsedAt(a, targetKind);
      const bAt = this.resolveSessionLastUsedAt(b, targetKind);
      if (bAt !== aAt) return bAt - aAt;
      return b.createdAt - a.createdAt;
    });

    const afterKeep = keepRecent > 0 ? eligible.slice(keepRecent) : eligible;
    const candidateTargets: ManagedSession[] = [];
    for (const m of afterKeep) {
      const lastUsed = this.resolveSessionLastUsedAt(m, targetKind);
      if (cutoffAt !== undefined && lastUsed > cutoffAt) {
        pushSkipped(m, "too_recent");
        continue;
      }
      candidateTargets.push(m);
    }

    const skippedUndelivered: CleanSkippedUndelivered[] = [];
    const targets: ManagedSession[] = [];
    const groups = {
      archivable: [] as string[],
      needsWrapUp: [] as string[],
      undetermined: [] as string[],
      superseded: [] as string[],
      orphanedPrs: [] as string[],
      pendingWork: [] as string[],
    };
    const groupOf = new Map<string, keyof CleanArchivedCounts>();

    if (targetKind === "subagents") {
      for (const candidate of candidateTargets) {
        const pendingWork = this.getPendingWorkWithDescendants(candidate);
        if (pendingWork && !includeUndelivered) {
          const reason: StorageKeepReason =
            pendingWork.openTodos > 0 ? "open_todos" : "waiting";
          const detail =
            pendingWork.openTodos > 0
              ? `${pendingWork.openTodos} unfinished todo item(s)`
              : "pending reminder";
          pushSkipped(candidate, reason, detail);
          skippedUndelivered.push({
            sessionId: candidate.id,
            title: candidate.title ?? "",
            state: "none",
            reasons: [detail],
          });
          continue;
        }
        targets.push(candidate);
      }
    } else if (includeUndelivered && !dryRun) {
      targets.push(...candidateTargets);
    } else {
      // Live re-check (never the cached summary) with bounded parallelism: each check
      // spawns git and possibly a PR lookup.
      const deliveries = await mapWithConcurrency(
        candidateTargets,
        DELIVERY_CHECK_CONCURRENCY,
        (candidate) => this.inspectSessionDelivery(candidate.id),
      );
      const liveRoots = this.listLiveRootSessionsForClean();
      candidateTargets.forEach((candidate, i) => {
        const delivery = deliveries[i]!;
        let group: keyof CleanSessionGroups;
        if (delivery.archivable || delivery.state === "none") {
          group = "archivable";
        } else if (
          CLEAN_NO_LOCAL_WORK_STATES.has(delivery.state) &&
          this.isSupersededForClean(candidate, liveRoots)
        ) {
          group = "superseded";
        } else if (
          CLEAN_NO_LOCAL_WORK_STATES.has(delivery.state) &&
          this.isOrphanedPrForClean(candidate, liveRoots)
        ) {
          group = "orphanedPrs";
        } else if (delivery.state === "unknown") {
          group = "undetermined";
        } else {
          group = "needsWrapUp";
        }
        const pendingWork = this.getPendingWorkWithDescendants(candidate);
        if (pendingWork && group !== "needsWrapUp" && group !== "undetermined") {
          group = "pendingWork";
        }
        groups[group].push(candidate.id);
        const cleanable =
          !pendingWork &&
          (delivery.archivable ||
            (mode === "archive" &&
              (group === "superseded" || group === "orphanedPrs")));
        if (cleanable || includeUndelivered) {
          if (
            group === "archivable" ||
            group === "superseded" ||
            group === "orphanedPrs"
          ) {
            groupOf.set(candidate.id, group);
          }
          targets.push(candidate);
          return;
        }
        const reasons = [
          ...(delivery.archivable ? [] : [delivery.reason ?? delivery.state]),
          ...(pendingWork?.openTodos
            ? [`${pendingWork.openTodos} unfinished todo item(s)`]
            : []),
          ...(pendingWork?.reminder ? ["pending reminder"] : []),
        ];
        skippedUndelivered.push({
          sessionId: candidate.id,
          title: candidate.title ?? "",
          state: delivery.state,
          reasons,
        });
        const keepReason: StorageKeepReason =
          pendingWork?.openTodos
            ? "open_todos"
            : pendingWork?.reminder
              ? "waiting"
              : delivery.state === "unknown"
                ? "unknown"
                : "undelivered";
        pushSkipped(candidate, keepReason, reasons.join("; ") || undefined);
      });
    }

    return {
      mode,
      targets,
      skippedPinnedCount,
      skippedActiveCount,
      skippedUndelivered,
      skippedDetails,
      groups,
      groupOf,
    };
  }

  async cleanSessions(
    options?: CleanSessionsOptions,
    hooks?: {
      /** Synchronous guard invoked after target selection and before the first archive/dispose. */
      readonly beforeExecute?: (targetIds: readonly string[]) => void;
    },
  ): Promise<CleanSessionsResult> {
    const dryRun = options?.dryRun === true;
    const archivedOnly = options?.archivedOnly === true;
    const includePinned = options?.includePinned === true;
    const includeUndelivered = options?.includeUndelivered === true;
    const targetKind = options?.targetKind === "subagents" ? "subagents" : "roots";
    const now = options?.now ?? Date.now();
    const olderThanMs =
      typeof options?.olderThanMs === "number" &&
      Number.isFinite(options.olderThanMs) &&
      options.olderThanMs > 0
        ? options.olderThanMs
        : typeof options?.olderThanDays === "number" &&
            Number.isFinite(options.olderThanDays) &&
            options.olderThanDays > 0
          ? options.olderThanDays * 24 * 60 * 60 * 1000
          : undefined;
    const cutoffAt = olderThanMs !== undefined ? now - olderThanMs : undefined;

    const {
      mode,
      targets,
      skippedPinnedCount: initialSkippedPinned,
      skippedActiveCount: initialSkippedActive,
      skippedUndelivered,
      skippedDetails,
      groups,
      groupOf,
    } = await this.selectCleanTargets(options);

    let skippedPinnedCount = initialSkippedPinned;
    let skippedActiveCount = initialSkippedActive;
    const sessionIds: string[] = [];
    const failedItems: CleanFailedItem[] = [];
    const archivedSessionIds: string[] = [];
    const archivedCounts = { archivable: 0, superseded: 0, orphanedPrs: 0 };

    if (dryRun) {
      for (const t of targets) {
        sessionIds.push(t.id);
      }
    } else {
      hooks?.beforeExecute?.(targets.map((m) => m.id));
      if (mode === "dispose") {
        for (const target of targets) {
          if (!includeUndelivered && targetKind === "roots") {
            const delivery = await this.inspectSessionDelivery(target.id);
            if (!delivery.archivable && delivery.state !== "none") {
              const reason: StorageKeepReason =
                delivery.state === "unknown" ? "unknown" : "undelivered";
              const detail = delivery.reason ?? delivery.state;
              skippedDetails.push({
                sessionId: target.id,
                title: target.title ?? "",
                reason,
                detail,
              });
              skippedUndelivered.push({
                sessionId: target.id,
                title: target.title ?? "",
                state: delivery.state,
                reasons: [detail],
              });
              continue;
            }
          }
          // Synchronous re-check right before starting removal, with NO await in between (S2).
          const syncCheck = this.recheckSessionSyncForDispose(target.id, {
            archivedOnly,
            includePinned,
            includeUndelivered,
            targetKind,
            cutoffAt,
          });
          if (!syncCheck.ok) {
            if (syncCheck.reason === "pinned") skippedPinnedCount++;
            else if (
              syncCheck.reason === "running" ||
              syncCheck.reason === "waiting" ||
              syncCheck.reason === "in_use"
            ) {
              skippedActiveCount++;
            }
            skippedDetails.push({
              sessionId: target.id,
              title: target.title ?? "",
              reason: syncCheck.reason,
              ...(syncCheck.detail ? { detail: syncCheck.detail } : {}),
            });
            continue;
          }
          // Claim disposed synchronously on the target and its descendants before any await
          // inside disposeSession so neither root nor child can be pinned/prompted mid-dispose.
          const claimed: Array<{
            readonly managed: ManagedSession;
            readonly prevStatus: ManagedSession["status"];
          }> = [
            { managed: syncCheck.managed, prevStatus: syncCheck.managed.status },
            ...this.collectDescendantSessions(target.id).map((child) => ({
              managed: child,
              prevStatus: child.status,
            })),
          ];
          for (const entry of claimed) {
            entry.managed.status = "disposed";
          }
          try {
            await this.disposeSession(target.id);
            sessionIds.push(target.id);
          } catch (err) {
            for (const entry of claimed) {
              if (this.sessions.get(entry.managed.id) === entry.managed) {
                entry.managed.status = entry.prevStatus;
              }
            }
            failedItems.push({
              sessionId: target.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } else {
        const batchCtx = createBatchWorktreeCleanupContext();
        await mapWithConcurrency(
          targets,
          CLEAN_ARCHIVE_CONCURRENCY,
          async (target) => {
            await this.archiveSessionInternal(
              target.id,
              { force: true },
              batchCtx,
            );
          },
        );
        for (const target of targets) {
          sessionIds.push(target.id);
          archivedSessionIds.push(target.id);
          archivedCounts[groupOf.get(target.id) ?? "archivable"]++;
        }
      }
    }

    return {
      ok: true,
      mode,
      dryRun,
      cleanedCount: sessionIds.length,
      sessionIds,
      skippedPinnedCount,
      skippedActiveCount,
      skippedUndeliveredCount: skippedUndelivered.length,
      skippedUndelivered,
      skippedDetails,
      ...(failedItems.length > 0 ? { failedItems } : {}),
      ...(dryRun ? { groups } : {}),
      ...(!dryRun && mode === "archive"
        ? { archivedSessionIds, archivedCounts }
        : {}),
    };
  }

  unarchiveSession(sessionId: string): SessionSummary {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    const descendants = this.collectDescendantSessions(sessionId);
    if (!managed.archived && descendants.every((child) => !child.archived)) {
      return this.toSummary(managed);
    }
    const targets: ManagedSession[] = [managed, ...descendants];
    for (const target of targets) {
      if (!target.archived) continue;
      target.archived = false;
      target.archivedAt = undefined;
      target.worktreeRetained = undefined;
      this.recoverMissingCwd(target, { emit: false });
      this.persistSessionSummary(target);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(target));
    }
    return this.toSummary(managed);
  }

  /** Batch restore (toast undo after clean). Each id cascades to its descendants. */
  unarchiveSessions(sessionIds: readonly string[]): UnarchiveSessionsResult {
    const restored: string[] = [];
    const failed: { sessionId: string; error: string }[] = [];
    const seen = new Set<string>();
    for (const raw of sessionIds) {
      if (typeof raw !== "string") continue;
      const sessionId = raw.trim();
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);
      try {
        this.unarchiveSession(sessionId);
        restored.push(sessionId);
      } catch (err) {
        failed.push({
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      ok: true,
      restoredCount: restored.length,
      failedCount: failed.length,
      restored,
      failed,
    };
  }

  /** Reconnects one MCP server of a live session; returns the tool names now offered to the model. */
  async reconnectMcpServer(sessionId: string, name: string): Promise<readonly string[]> {
    const runtimeSession = this.requireSession(sessionId).runtimeSession;
    return (await runtimeSession?.reconnectMcpServer?.(name)) ?? [];
  }

  getSession(sessionId: string): SessionSummary | undefined {
    const managed = this.lookupManagedSession(sessionId);
    return managed ? this.toSummary(managed) : undefined;
  }

  getLastAssistantText(sessionId: string): string | undefined {
    return this.lookupManagedSession(sessionId)?.lastAssistantText;
  }

  notifySessionUpdated(sessionId: string): void {
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.status === "disposed") {
      return;
    }
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
  }

  private async ensureCheckpointsLoaded(managed: ManagedSession): Promise<void> {
    if (managed.checkpointsLoaded) {
      return;
    }
    managed.checkpointsLoaded = true;
    const store = this.getStore();
    if (!store || managed.checkpoints.length > 0) {
      return;
    }
    let rows: readonly StoredEvent<SessionUserPromptPayload>[];
    try {
      rows = await store.events.read<SessionUserPromptPayload>({
        streamId: managed.id,
        type: SESSION_USER_PROMPT_TOPIC,
      });
    } catch (err: unknown) {
      // Retry on the next turn instead of numbering turns from an empty history.
      managed.checkpointsLoaded = false;
      throw err;
    }
    let turnIdx = 0;
    for (const row of rows) {
      const payload = row.payload;
      if (payload?.addedToTurn === true) {
        continue;
      }
      const persisted = payload?.checkpoint;
      const origin = extractTurnOrigin(payload);
      managed.checkpoints.push({
        promptText: typeof payload?.text === "string" ? payload.text : "",
        ...(Array.isArray(payload?.attachments) && payload.attachments.length > 0
          ? { attachments: payload.attachments }
          : {}),
        ...(origin ? { origin } : {}),
        eventSeq: row.seq,
        info: {
          turnIndex: turnIdx++,
          cwd: persisted?.cwd ?? managed.cwd,
          ...(persisted?.gitSnapshotSha
            ? { gitSnapshotSha: persisted.gitSnapshotSha }
            : {}),
          ...(persisted?.gitHeadSha ? { gitHeadSha: persisted.gitHeadSha } : {}),
          ...(persisted?.gitBranch ? { gitBranch: persisted.gitBranch } : {}),
          canRestoreFiles: Boolean(
            persisted?.canRestoreFiles && persisted?.gitSnapshotSha,
          ),
        },
      });
    }
  }

  /**
   * Resolves a 0-based turn being retried so `session.prompt` can validate the retried text &
   * attachments and restore the original turn's origin without trusting client-supplied fields.
   * Prefers `lastRolledBackTurn` (when `session.rollback` just removed the turn) and falls back
   * to the loaded checkpoints (e.g. when the runtime does not support rewind).
   */
  async resolveRetryTurn(
    sessionId: string,
    turnIndex: number,
  ): Promise<ResolvedRetryTurn | undefined> {
    const managed = this.requireSession(sessionId);
    const idx = Math.floor(turnIndex);
    if (!Number.isFinite(idx) || idx < 0) {
      return undefined;
    }
    if (
      managed.lastRolledBackTurn &&
      managed.lastRolledBackTurn.turnIndex === idx
    ) {
      const rolled = managed.lastRolledBackTurn;
      return {
        turnIndex: rolled.turnIndex,
        promptText: rolled.promptText,
        ...(rolled.attachments ? { attachments: rolled.attachments } : {}),
        ...(rolled.origin ? { origin: rolled.origin } : {}),
      };
    }
    await this.ensureCheckpointsLoaded(managed);
    const cp = managed.checkpoints[idx];
    if (!cp) {
      return undefined;
    }
    return {
      turnIndex: idx,
      promptText: cp.promptText,
      ...(cp.attachments ? { attachments: cp.attachments } : {}),
      ...(cp.origin ? { origin: cp.origin } : {}),
    };
  }

  async getSessionRigorBaseline(
    sessionId: string,
  ): Promise<SessionRigorBaseline | undefined> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return undefined;
    await this.ensureCheckpointsLoaded(managed);
    const firstCheckpoint = managed.checkpoints[0];
    const openingGitHeadSha =
      firstCheckpoint?.info.gitHeadSha ??
      managed.openingGitHeadSha ??
      (managed.checkpoints.length === 0 && !managed.hasActivity
        ? readGitHeadShaFastSync(managed.cwd)
        : undefined);
    const openingCwd = firstCheckpoint?.info.cwd ?? managed.openingCwd;
    const prBase = extractSessionMetadataPrBase(managed.metadata);
    return {
      ...(openingGitHeadSha ? { openingGitHeadSha } : {}),
      ...(openingCwd ? { openingCwd } : {}),
      ...prBase,
    };
  }

  private assertNotIncompleteAgentChild(managed: ManagedSession): void {
    if (!managed.parentSessionId) return;
    const agents = this.kernel.services.tryGet<AgentServiceLike>("agents");
    const linked = agents?.getByChildSessionId?.(managed.id);
    const isIncomplete =
      managed.incompleteAgentChild === true ||
      Boolean(linked && !hasCompleteAgentChildMetadata(linked.id, managed.metadata));
    if (!isIncomplete) return;
    const nextStep = linked?.id
      ? ` Check whether any partial changes were left in the workspace, then run \`mira agents redispatch ${linked.id}\` to start fresh.`
      : " Check whether any partial changes were left in the workspace, then re-dispatch the teammate.";
    throw new AppError(
      "AGENT_SESSION_INCOMPLETE",
      -32005,
      `Subagent session "${managed.id}" is missing role and permission restrictions and cannot be resumed in-place (history remains readable).${nextStep}`,
      { sessionId: managed.id, ...(linked ? { agentId: linked.id } : {}) },
    );
  }

  /**
   * Synchronously validates session existence & idle state, transitions to
   * "running", and starts streaming RuntimeEvents on the kernel event bus.
   * Returns a promise that settles when the turn completes.
   */
  beginPrompt(
    sessionId: string,
    input: UserInput,
    options?: PromptTurnOptions,
  ): Promise<void> {
    const managed = this.requireSession(sessionId);
    // Turn origin facts used by the missing-outcome check when the turn ends.
    const turnSource: PromptSource = options?.source ?? "user";
    const turnNoticeKind = options?.noticeKind;
    const turnProgrammatic = options?.programmatic === true;
    const turnAwayAtStart = this.isPresenceAway();
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    this.assertNotIncompleteAgentChild(managed);
    if (managed.metadata?.role === "secretary" && this.isSecretaryDisabled()) {
      throw new AppError(
        "SECRETARY_DISABLED",
        -32054,
        "Secretary plugin is disabled. Enable the secretary plugin to continue.",
      );
    }
    // A fresh user prompt restarts the fallback chain from the session's current model.
    if (turnSource === "user") {
      managed.fallbackTried = undefined;
    }
    // Any turn moves on from a rewound state (undoing would discard it), except the resend that
    // `session.edit` starts itself.
    if (managed.rollbackUndo?.keepOnNextPrompt) {
      managed.rollbackUndo.keepOnNextPrompt = false;
    } else {
      managed.rollbackUndo = undefined;
    }
    managed.lastRolledBackTurn = undefined;
    // Any new prompt cancels a pending delayed rate-limit retry timer (and releases its waiting "running" status)
    if (this.rateLimitRetryTimers.has(sessionId)) {
      this.clearRateLimitRetry(sessionId);
      if (!managed.activePrompt && !managed.contextHandoffInProgress && managed.status === "running") {
        managed.status = "idle";
      }
    }
    if (managed.status === "running") {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${sessionId}" already has an active turn`,
        { sessionId },
      );
    }
    managed.pendingHandoffSettlement = undefined;

    const runtimeService = this.getRuntimeService();
    if (!managed.hasActivity) {
      const configuredId = runtimeService.getConfiguredRuntimeId();
      const desiredRuntimeId =
        (managed.model
          ? this.getModelService()?.resolveRuntimeIdForModel?.(
              managed.model,
              configuredId,
            )
          : undefined) || configuredId;
      if (managed.runtimeId !== desiredRuntimeId) {
        const previousRuntimeSession = managed.runtimeSession;
        managed.runtimeSession = undefined;
        managed.mcpBridgeDisposer?.();
        managed.mcpBridgeDisposer = undefined;
        managed.mcpBridgeSession = undefined;
        managed.runtimeId = desiredRuntimeId;
        if (previousRuntimeSession) {
          void previousRuntimeSession
            .dispose()
            .catch(ignoreError("beginPrompt.disposeUnusedRuntime"));
        }
      }
    }
    if (!runtimeService.has(managed.runtimeId)) {
      throw new AppError(
        "RUNTIME_UNAVAILABLE",
        -32004,
        `Runtime "${managed.runtimeId}" is not available or has been disabled`,
        { sessionId, runtimeId: managed.runtimeId },
      );
    }

    // Sending a new prompt in an archived session automatically restores it (and its root tree) to active.
    if (managed.archived) {
      let root: ManagedSession = managed;
      const visitedAncestors = new Set<string>([root.id]);
      while (
        root.parentSessionId &&
        !visitedAncestors.has(root.parentSessionId)
      ) {
        visitedAncestors.add(root.parentSessionId);
        const parent = this.sessions.get(root.parentSessionId);
        if (!parent) break;
        root = parent;
      }
      this.unarchiveSession(root.id);
    }

    const modelSvc = this.getModelService();
    if (modelSvc && !managed.model) {
      throw new AppError(
        "NO_MODEL_CONFIGURED",
        -32004,
        "没有可用模型，请在设置→模型里添加",
        { sessionId },
      );
    }

    const enrichedAttachments = this.getAttachmentService().enrichPromptAttachments(
      input.text,
      managed.cwd,
      input.attachments,
    );
    const effectiveInput: UserInput = enrichedAttachments
      ? { text: input.text, attachments: enrichedAttachments }
      : { text: input.text };

    const validDisplay =
      options?.display && isUserPromptDisplay(options.display)
        ? options.display
        : undefined;
    const displayTitleSummary = validDisplay
      ? formatUserPromptDisplaySummary(validDisplay).trim()
      : "";

    const hadPriorActivity = managed.hasActivity;
    managed.hasActivity = true;
    if (!managed.title && (options?.source ?? "user") === "user") {
      const trimmedText = displayTitleSummary || effectiveInput.text.trim();
      if (trimmedText.length > 0) {
        managed.title = trimmedText.slice(0, 64);
        managed.customTitle = false;
        managed.provisionalTitle = true;
      } else if (enrichedAttachments && enrichedAttachments.length > 0) {
        const first = enrichedAttachments[0]!;
        const label =
          first.name ?? (first.path ? path.basename(first.path) : "Image");
        managed.title =
          enrichedAttachments.length > 1
            ? `${label} (+${enrichedAttachments.length - 1})`
            : label;
        managed.customTitle = false;
        managed.provisionalTitle = true;
      }
    }

    managed.status = "running";
    managed.lastError = undefined;
    managed.interrupted = undefined;
    managed.interruptReason = undefined;
    managed.runningToolName = undefined;
    managed.lastApprovalAction = undefined;
    this.clearStallState(managed);
    managed.promptSuggestionSeq = (managed.promptSuggestionSeq ?? 0) + 1;
    if (managed.promptSuggestion !== undefined) {
      managed.promptSuggestion = undefined;
      this.kernel.events.emit(SESSION_PROMPT_SUGGESTION_UPDATED_TOPIC, {
        sessionId: managed.id,
        suggestion: null,
      } satisfies SessionPromptSuggestionUpdatedPayload);
    }
    const prevOutcome = managed.outcome;
    const prevOutcomeAskId = prevOutcome?.askId;
    const carriedOutcome =
      prevOutcome?.source === "reported"
        ? FINISHED_OUTCOME_STATES.has(prevOutcome.state) && !prevOutcomeAskId
          ? prevOutcome
          : undefined
        : managed.carriedOutcome?.outcome;
    managed.carriedOutcome =
      turnSource !== "user" && carriedOutcome
        ? {
            outcome: carriedOutcome,
            workload: Math.min(
              managed.carriedOutcome?.workload ?? Number.POSITIVE_INFINITY,
              this.countActiveSubagents(sessionId) + this.countRunningBashJobs(sessionId),
            ),
          }
        : undefined;
    if (managed.outcome !== undefined) {
      managed.outcome = undefined;
      this.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
        sessionId: managed.id,
        outcome: null,
      } satisfies SessionOutcomeChangedPayload);
    }
    if (turnSource === "user") {
      this.cancelDeferredArchive(sessionId);
      this.supersedePendingAsks(sessionId);
    } else if (prevOutcomeAskId) {
      this.cancelPendingAskById(sessionId, prevOutcomeAskId);
    }
    const promptNow = Date.now();
    managed.lastActiveAt = Math.max(managed.lastActiveAt ?? 0, promptNow);
    this.refreshActivity(managed, promptNow, true);
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));

    const smolTitleInput = displayTitleSummary || effectiveInput.text;
    if (
      !managed.customTitle &&
      managed.provisionalTitle === true &&
      !managed.parentSessionId &&
      managed.metadata?.role !== "secretary" &&
      turnSource === "user" &&
      !options?.programmatic &&
      smolTitleInput.trim().length > 0
    ) {
      void this.maybeGenerateTitleWithSmol(managed, smolTitleInput).catch(
        ignoreError("maybeGenerateTitleWithSmol"),
      );
    }

    const store = this.getStore();
    let thinkingBuf = "";
    let textBuf = "";
    let lastPersistedServedModelKey: string | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let flushChain: Promise<void> = Promise.resolve();

    const clearDeltaFlushTimer = (): void => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
    };

    const compactPersistedToolPayload = (
      value: unknown,
      maxChars = 16_384,
    ): unknown => {
      const headChars = Math.floor(maxChars * 0.75);
      const tailChars = maxChars - headChars;
      if (typeof value === "string") {
        if (value.length <= maxChars) return value;
        const head = value.slice(0, headChars);
        const tail = value.slice(-tailChars);
        return `${head}\n…[truncated ${value.length - maxChars} chars]…\n${tail}`;
      }
      if (value && typeof value === "object") {
        try {
          const serialized = JSON.stringify(value);
          if (serialized.length <= maxChars) {
            return value;
          }
          const head = serialized.slice(0, headChars);
          const tail = serialized.slice(-tailChars);
          return `${head}\n…[truncated ${serialized.length - maxChars} chars]…\n${tail}`;
        } catch {
          return value;
        }
      }
      return value;
    };

    const pendingNonStructuralPayloads: SessionRuntimeEventPayload[] = [];

    const appendPersistedBatch = async (
      extraPayloads?: readonly SessionRuntimeEventPayload[],
      extraRawItems?: readonly {
        readonly type: string;
        readonly streamId: string;
        readonly payload: unknown;
      }[],
    ): Promise<void> => {
      if (!store) return;
      const batch: Array<{
        readonly type: string;
        readonly streamId: string;
        readonly payload: unknown;
      }> = [];
      if (thinkingBuf.length > 0) {
        const text = thinkingBuf;
        thinkingBuf = "";
        batch.push({
          type: SESSION_EVENT_TOPIC,
          streamId: sessionId,
          payload: {
            sessionId,
            event: { type: "thinking.delta", text },
          },
        });
      }
      if (textBuf.length > 0) {
        const text = textBuf;
        textBuf = "";
        batch.push({
          type: SESSION_EVENT_TOPIC,
          streamId: sessionId,
          payload: {
            sessionId,
            event: { type: "text.delta", text },
          },
        });
      }
      if (pendingNonStructuralPayloads.length > 0) {
        for (const nonStructural of pendingNonStructuralPayloads.splice(0)) {
          batch.push({
            type: SESSION_EVENT_TOPIC,
            streamId: sessionId,
            payload: nonStructural,
          });
        }
      }
      if (extraPayloads) {
        for (const extra of extraPayloads) {
          batch.push({
            type: SESSION_EVENT_TOPIC,
            streamId: sessionId,
            payload: extra,
          });
        }
      }
      if (extraRawItems) {
        for (const raw of extraRawItems) {
          batch.push(raw);
        }
      }
      if (batch.length === 0) return;
      if (typeof store.events.appendBatch === "function") {
        await store.events
          .appendBatch(batch)
          .catch(ignoreError("events.appendBatch.runtimeEvent"));
      } else {
        for (const item of batch) {
          await store.events
            .append(item)
            .catch(ignoreError("events.append.runtimeEvent"));
        }
      }
    };

    const appendNonStructuralPayload = (
      nonStructuralPayload: SessionRuntimeEventPayload,
    ): Promise<void> => {
      if (!store) return flushChain;
      pendingNonStructuralPayloads.push(nonStructuralPayload);
      if (pendingNonStructuralPayloads.length >= 16) {
        return flushDeltaBuffers();
      }
      scheduleDeltaFlush();
      return flushChain;
    };

    const flushDeltaBuffers = (
      ...extraPayloads: SessionRuntimeEventPayload[]
    ): Promise<void> => {
      clearDeltaFlushTimer();
      if (!store) {
        return flushChain;
      }
      const next = flushChain.then(() =>
        appendPersistedBatch(
          extraPayloads.length > 0 ? extraPayloads : undefined,
        ),
      );
      flushChain = next.catch(() => {});
      return next;
    };

    const flushDeltaBuffersAndAppend = (
      type: string,
      payload: unknown,
    ): Promise<void> => {
      clearDeltaFlushTimer();
      if (!store) {
        return flushChain;
      }
      const next = flushChain.then(() =>
        appendPersistedBatch(undefined, [{ type, streamId: sessionId, payload }]),
      );
      flushChain = next.catch(() => {});
      return next;
    };

    const scheduleDeltaFlush = (): void => {
      if (!store) return;
      if (thinkingBuf.length + textBuf.length >= DELTA_FLUSH_CHAR_THRESHOLD) {
        void flushDeltaBuffers();
        return;
      }
      if (flushTimer === undefined) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          void flushDeltaBuffers();
        }, DELTA_FLUSH_INTERVAL_MS);
      }
    };

    let currentTurnRun: Promise<void> | undefined;
    const run = (async () => {
      const turnPrepStartedAt = Date.now();
      const turnPrepPhases: Record<string, number> = {};
      const recordTurnPrepPhase = (name: string, startedAt: number): void => {
        const elapsed = Date.now() - startedAt;
        if (elapsed > 0) {
          turnPrepPhases[name] = (turnPrepPhases[name] ?? 0) + elapsed;
        }
      };
      let endedWithError: string | undefined;
      let endedReason: "done" | "aborted" | "error" | "interrupted" | undefined;
      let sawTurnEnd = false;
      let outcomeReminderTurn: MissingOutcomeTurnInfo | undefined;
      let preRecordedHardCooldown = false;

      // The secretary may run driver turns on its own model.
      if (managed.metadata?.role === "secretary") {
        await this.kernel.services
          .tryGet<SecretaryTurnModelService>("secretary")
          ?.prepareTurnModel?.(sessionId, {
            source: turnSource,
            ...(options?.inboxMeta ? { inboxMeta: options.inboxMeta } : {}),
          })
          .catch((err: unknown) => logIgnoredError("secretary.turnModel", err));
      }

      const snapshotStartedAt = Date.now();
      await this.ensureCheckpointsLoaded(managed);
      const turnIndex = managed.checkpoints.length;
      // Subagents do not expose UI rollback checkpoints (and isolated subagents already
      // run in their own git worktree), so skip expensive pre-turn git snapshots for them.
      const snap = managed.parentSessionId
        ? { isRepo: false as const }
        : await this.getGitService()
            .createSnapshot(managed.cwd, { sessionId, turnIndex })
            .catch((err: unknown) => {
              logIgnoredError("git.createSnapshot", err);
              return { isRepo: false as const };
            });
      recordTurnPrepPhase("snapshot", snapshotStartedAt);
      const checkpointInfo: SessionCheckpointInfo = {
        turnIndex,
        cwd: managed.cwd,
        ...(snap.isRepo && snap.snapshotSha
          ? { gitSnapshotSha: snap.snapshotSha }
          : {}),
        ...(snap.isRepo && snap.headSha ? { gitHeadSha: snap.headSha } : {}),
        ...(snap.isRepo && snap.branch ? { gitBranch: snap.branch } : {}),
        canRestoreFiles: Boolean(snap.isRepo && snap.snapshotSha),
      };

      const promptPayload: SessionUserPromptPayload = {
        sessionId,
        text: effectiveInput.text,
        ...(effectiveInput.attachments
          ? { attachments: effectiveInput.attachments }
          : {}),
        checkpoint: checkpointInfo,
        ...(options?.source ? { source: options.source } : {}),
        ...(options?.programmatic ? { programmatic: true } : {}),
        ...(options?.source === "system" && options.noticeKind
          ? { noticeKind: options.noticeKind }
          : {}),
        ...(options?.inboxMeta ? { inboxMeta: options.inboxMeta } : {}),
        ...(validDisplay ? { display: validDisplay } : {}),
        ...(managed.model ? { model: managed.model } : {}),
      };

      let promptSeq: number | undefined;
      if (store) {
        const storePromptStartedAt = Date.now();
        const storedPrompt = await store.events
          .append({
            type: SESSION_USER_PROMPT_TOPIC,
            streamId: sessionId,
            payload: promptPayload,
          })
          .catch((err: unknown) => {
            logIgnoredError("events.append.prompt", err);
            return undefined;
          });
        promptSeq = storedPrompt?.seq;
        recordTurnPrepPhase("storePrompt", storePromptStartedAt);
      }

      const turnOrigin = extractTurnOrigin(options);
      managed.checkpoints.push({
        promptText: effectiveInput.text,
        ...(effectiveInput.attachments
          ? { attachments: effectiveInput.attachments }
          : {}),
        ...(turnOrigin ? { origin: turnOrigin } : {}),
        ...(promptSeq !== undefined ? { eventSeq: promptSeq } : {}),
        info: checkpointInfo,
      });
      this.kernel.events.emit(SESSION_USER_PROMPT_TOPIC, promptPayload);
      this.kernel.events.emit(SESSION_CHECKPOINT_TOPIC, {
        sessionId,
        turnIndex,
        canRestoreFiles: checkpointInfo.canRestoreFiles,
        ...(effectiveInput.attachments
          ? { attachments: effectiveInput.attachments }
          : {}),
      } satisfies SessionCheckpointEventPayload);

      const baselineWorktrees = new Set<string>();
      const rootForWorktree = managed.parentSessionId
        ? this.resolveRootManagedSession(managed)
        : undefined;
      const memContextPromise: Promise<string> | undefined =
        !managed.parentSessionId &&
        !managed.memoryContextInjected &&
        managed.metadata?.externalIntake !== true &&
        managed.metadata?.externalInvestigation !== true
          ? (() => {
              managed.memoryContextInjected = true;
              const memSvc = this.kernel.services.tryGet<{
                contextForSession?(session: {
                  readonly sessionId?: string;
                  readonly cwd?: string;
                  readonly firstMessage?: string;
                }): Promise<string>;
              }>("memory");
              if (!memSvc?.contextForSession) {
                return undefined;
              }
              const rawPromise = memSvc
                .contextForSession({
                  sessionId: managed.id,
                  cwd: managed.projectCwd,
                  firstMessage: effectiveInput.text,
                })
                .catch((err: unknown) => {
                  logIgnoredError("memory.contextForSession", err);
                  return "";
                });
              if (turnProgrammatic || turnSource !== "user") {
                return rawPromise;
              }
              // Bound interactive Turn-0 memory wait so a slow remote endpoint never stalls TTFT for 60s.
              let memTimer: ReturnType<typeof setTimeout> | undefined;
              return Promise.race([
                rawPromise,
                new Promise<string>((resolve) => {
                  memTimer = setTimeout(() => resolve(""), 2_500);
                }),
              ]).finally(() => {
                if (memTimer !== undefined) clearTimeout(memTimer);
              });
            })()
          : undefined;
      try {
        const teamModeStartedAt = Date.now();
        // Before the first turn (or when prompt carries an explicit `teamMode` toggle),
        // activate/deactivate team mode so tool-surface trimming & lead routing apply on turn 0.
        if (!managed.parentSessionId && (options?.source ?? "user") === "user") {
          const teamModeSvc = this.kernel.services.tryGet<{
            getStatus?(sessionId?: string, cwdOverride?: string): TeamModeState;
            setMode?(input: {
              readonly sessionId?: string;
              readonly mode?: TeamModeValue;
              readonly manual?: boolean;
              readonly tier?: TeamTierValue;
              readonly actor?: "user" | "lead" | "system";
              readonly userLocked?: boolean;
              readonly source?: TeamModeSource;
              readonly cwd?: string;
            }): Promise<TeamModeState>;
          }>("teamMode");

          if (teamModeSvc?.setMode) {
            if (typeof options?.teamMode === "boolean") {
              await teamModeSvc.setMode({
                sessionId: managed.id,
                mode: options.teamMode ? "on" : "off",
                manual: true,
                actor: "user",
                userLocked: options.teamMode,
                source: options.teamMode ? "launch" : "user",
                cwd: managed.cwd,
              });
            } else if (
              turnIndex === 0 &&
              effectiveInput.text.trim().length > 0
            ) {
              const curStatus = teamModeSvc.getStatus?.(managed.id, managed.cwd);
              if (curStatus && curStatus.mode === "off" && !curStatus.manualOverride) {
                // Explicit user wording ("用 / 不用团队模式") locks the mode
                // (`user_intent`); otherwise a deterministic + fast-model
                // classifier picks the tier before the first turn.
                const intent = detectTeamModeIntent(effectiveInput.text);
                if (intent.matched) {
                  await teamModeSvc.setMode({
                    sessionId: managed.id,
                    mode: "on",
                    manual: true,
                    actor: "user",
                    userLocked: true,
                    source: "user_intent",
                    cwd: managed.cwd,
                  });
                } else if (intent.negated) {
                  await teamModeSvc.setMode({
                    sessionId: managed.id,
                    mode: "off",
                    manual: true,
                    actor: "user",
                    source: "user_intent",
                    cwd: managed.cwd,
                  });
                } else if (intent.confidence === "low" || shouldSuggestTeamMode(effectiveInput.text)) {
                  managed.teamModeSuggested = true;
                  this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
                }
              }
            }
          }
        }

        if (!managed.parentSessionId && this.isSessionTeamModeOn(managed)) {
          const teamModeForLead = this.kernel.services.tryGet<{
            getSessionSizingHint?(sessionId: string): unknown;
            ensureSessionLeadContext?(
              sessionId: string,
              options?: {
                readonly prompt?: string;
                readonly cwd?: string;
                readonly issue?: number;
              },
            ): Promise<unknown>;
            ensureSessionSizingHint?(
              sessionId: string,
              options?: {
                readonly prompt?: string;
                readonly cwd?: string;
                readonly issue?: number;
              },
            ): Promise<unknown>;
          }>("teamMode");
          const promptSource = options?.source ?? "user";
          const shouldEvaluateSizingPrompt =
            promptSource === "user" && !options?.programmatic;
          const hasLockedSizingHint =
            turnIndex > 0 && Boolean(teamModeForLead?.getSessionSizingHint?.(managed.id));
          if (!hasLockedSizingHint) {
            const sizingOptions = {
              ...(shouldEvaluateSizingPrompt ? { prompt: effectiveInput.text } : {}),
              cwd: managed.cwd,
            };
            if (teamModeForLead?.ensureSessionLeadContext) {
              await teamModeForLead.ensureSessionLeadContext(managed.id, sizingOptions);
            } else {
              await teamModeForLead?.ensureSessionSizingHint?.(managed.id, sizingOptions);
            }
          }
        }

        // If this is the very first turn of a Team-Mode main session in Auto model mode
        // that did not already run preflight routing at creation time, select the best
        // lead model from `session.leadCandidates` using the first prompt.
        if (
          turnIndex === 0 &&
          !managed.parentSessionId &&
          managed.modelSource === "auto" &&
          !managed.leadRouting &&
          (options?.source ?? "user") === "user" &&
          effectiveInput.text.trim().length > 0
        ) {
          if (this.isSessionTeamModeOn(managed)) {
            const routed = await this.selectLeadCandidateForTask(
              managed.cwd,
              effectiveInput.text,
              true,
              managed.runtimeId,
            );
            if (routed) {
              managed.leadRouting = routed.leadRouting;
              const routedPlan = modelSvc?.resolveExecutionPlan
                ? await modelSvc.resolveExecutionPlan(routed.model, {
                    preferredRuntimeId: managed.runtimeId,
                  })
                : undefined;
              const targetRoutedModel = routedPlan ? routedPlan.target : routed.model;
              managed.routedFromModel = routedPlan?.redirected
                ? routedPlan.configured
                : undefined;
              managed.expandedFallbacks =
                routedPlan && routedPlan.expandedFallbacks.length > 0
                  ? routedPlan.expandedFallbacks
                  : undefined;
              const sameModel =
                managed.model?.provider === targetRoutedModel.provider &&
                managed.model?.id === targetRoutedModel.id;
              if (!sameModel) {
                const rebound = await this.rebindSessionRuntimeForModel(
                  managed,
                  targetRoutedModel,
                  { allowBeforeTurnStream: true },
                );
                managed.model = targetRoutedModel;
                managed.toolsDirty = true;
                if (!rebound) {
                  await managed.runtimeSession?.setModel(targetRoutedModel);
                }
              }
              const nextEffort = await this.resolveEffectiveThinkingForModel(
                targetRoutedModel,
                routed.thinkingLevel ??
                  this.resolveConfiguredThinkingLevel(targetRoutedModel),
              );
              if (nextEffort && nextEffort !== managed.thinkingLevel) {
                managed.thinkingLevel = nextEffort;
                await managed.runtimeSession?.setThinkingLevel?.(nextEffort);
              }
              this.persistSessionSummary(managed);
              this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
            }
          }
        }

        // If `plan.default === "always"`, enter planning on the first user turn.
        if (
          turnIndex === 0 &&
          !managed.parentSessionId &&
          (options?.source ?? "user") === "user" &&
          effectiveInput.text.trim().length > 0
        ) {
          const planModeSvc = this.kernel.services.tryGet<{
            getState?(sessionId: string): PlanState;
            getPlanDefault?(cwd?: string): "off" | "suggest" | "always";
            setEnabled?(sessionId: string, enabled: boolean): Promise<unknown>;
          }>("planMode");
          if (
            planModeSvc?.getState?.(managed.id) === "off" &&
            planModeSvc?.getPlanDefault?.(managed.cwd) === "always"
          ) {
            await planModeSvc.setEnabled?.(managed.id, true);
          }
        }

        recordTurnPrepPhase("teamMode", teamModeStartedAt);

        const runtimePrepStartedAt = Date.now();
        if (managed.model && modelSvc?.assertModelAvailable) {
          await modelSvc.assertModelAvailable(managed.model, {
            runtimeId: managed.runtimeId,
          });
        }
        await this.refreshRuntimeToolsIfDirty(managed);
        let runtimeSession = await this.ensureLiveRuntimeSession(managed, {
          hadPriorActivity,
        });
        recordTurnPrepPhase("runtime", runtimePrepStartedAt);

        let runtimeInput: UserInput =
          options?.runtimeText !== undefined
            ? { ...effectiveInput, text: options.runtimeText }
            : effectiveInput;
        if (turnSource !== "inbox" && !managed.parentSessionId) {
          const inboxStartedAt = Date.now();
          const inboxSvc = this.kernel.services.tryGet<{
            drainNonWakingForTurn?(sessionId: string): Promise<string | undefined>;
          }>("inbox");
          if (inboxSvc?.drainNonWakingForTurn) {
            const reminderBlock = await inboxSvc
              .drainNonWakingForTurn(sessionId)
              .catch(() => undefined);
            if (reminderBlock) {
              runtimeInput = {
                ...runtimeInput,
                text: `${runtimeInput.text}\n\n${reminderBlock}`,
              };
            }
          }
          recordTurnPrepPhase("inbox", inboxStartedAt);
        }
        const worktreeStartedAt = Date.now();
        if (managed.worktree?.enabled && !managed.worktree.path) {
          // Refresh projectWorktreeDir in case settings were changed right before sending.
          try {
            const refreshed = await this.resolveWorktreeState(
              resolveSessionProjectRoot(managed.cwd),
            );
            managed.worktree = { ...managed.worktree, ...refreshed };
            await runtimeSession.setAllowedWriteRoots?.([
              refreshed.projectWorktreeDir,
            ]);
          } catch (err: unknown) {
            logIgnoredError("prompt.refreshWorktree", err);
          }

          try {
            const existing = await this.getGitService().worktreeList(
              managed.worktree.repoRoot,
            );
            for (const w of existing.worktrees) {
              baselineWorktrees.add(path.resolve(w.path));
            }
            managed.worktreeBaseline = new Set(baselineWorktrees);
          } catch (err: unknown) {
            logIgnoredError("prompt.baselineWorktrees", err);
          }

          if (!managed.worktreeInstructionSent) {
            managed.worktreeInstructionSent = true;
            this.persistSessionSummary(managed);
            runtimeInput = {
              ...runtimeInput,
              text: `${buildAgentWorktreeInstruction(managed.worktree)}\n\n${runtimeInput.text}`,
            };
          }
        }

        if (
          rootForWorktree &&
          rootForWorktree !== managed &&
          rootForWorktree.worktree?.enabled &&
          !rootForWorktree.worktree.path &&
          !rootForWorktree.worktreeBaseline
        ) {
          try {
            const existing = await this.getGitService().worktreeList(
              rootForWorktree.worktree.repoRoot,
            );
            rootForWorktree.worktreeBaseline = new Set(
              existing.worktrees.map((w) => path.resolve(w.path)),
            );
          } catch (err: unknown) {
            logIgnoredError("prompt.rootBaselineWorktrees", err);
          }
        }

        recordTurnPrepPhase("worktree", worktreeStartedAt);

        // Presence / permission / team mode / hard gates travel
        // as structured runtime turnContext (kept out of UI chat events and system prompt;
        // persisted append-only by the runtime only when changed so cached prefixes never shift).
        // Only secretary sessions wait here; every other session reaches its runtime without delay.
        const secretaryTurnCtx =
          managed.metadata?.role === "secretary"
            ? await this.kernel.services
                .tryGet<{
                  getTurnContext?(
                    sessionId: string,
                  ): Promise<Readonly<Record<string, string | undefined>>>;
                }>("secretary")
                ?.getTurnContext?.(managed.id)
            : undefined;
        runtimeInput = {
          ...runtimeInput,
          turnContext: this.buildTurnContext(managed, secretaryTurnCtx),
        };
        this.warnIfTurnContextUnsupported(managed.runtimeId);

        let latestContextTokens = 0;
        let sawCompactionEnd = false;

        if (memContextPromise) {
          const memWaitStartedAt = Date.now();
          const memoryContext = await memContextPromise;
          recordTurnPrepPhase("memory", memWaitStartedAt);
          if (memoryContext.trim().length > 0) {
            runtimeInput = {
              ...runtimeInput,
              text: `${memoryContext.trim()}\n\n${runtimeInput.text}`,
            };
          }
        }

        const contextPrepStartedAt = Date.now();
        if (managed.needsContextRebuild) {
          managed.needsContextRebuild = false;
          const recoveredContext = await this.buildContextRecoveryPrefix(managed.id);
          const moveNotice = managed.movedFromCwd
            ? `[Session working directory moved from ${managed.movedFromCwd} to ${managed.cwd}]`
            : undefined;
          managed.movedFromCwd = undefined;
          this.persistSessionSummary(managed);
          const prefixParts = [recoveredContext, moveNotice].filter(Boolean);
          if (prefixParts.length > 0) {
            runtimeInput = {
              ...runtimeInput,
              text: `${prefixParts.join("\n\n")}\n\n${runtimeInput.text}`,
            };
          }
        } else if (managed.movedFromCwd) {
          const moveNotice = `[Session working directory moved from ${managed.movedFromCwd} to ${managed.cwd}]`;
          managed.movedFromCwd = undefined;
          this.persistSessionSummary(managed);
          runtimeInput = {
            ...runtimeInput,
            text: `${moveNotice}\n\n${runtimeInput.text}`,
          };
        }

        const userShellSvc =
          this.kernel.services.tryGet<UserShellService>(USER_SHELL_SERVICE_NAME);
        if (
          userShellSvc &&
          userShellSvc.hasPendingContextRunsOrUnhydrated(managed.id)
        ) {
          const pendingShellRuns = await userShellSvc.consumePendingContextRuns(
            managed.id,
          );
          if (pendingShellRuns.length > 0) {
            if (typeof runtimeSession.recordUserShellExecution === "function") {
              for (const run of pendingShellRuns) {
                const formatted = formatUserShellRunForModel(run);
                await runtimeSession.recordUserShellExecution({
                  command: run.command,
                  output: formatted.cleanOutput,
                  exitCode: run.exitCode,
                  cancelled: run.cancelled,
                  truncated: formatted.truncated,
                  excludeFromContext: false,
                });
              }
            } else {
              const shellPrefix = formatUserShellRunsForContext(pendingShellRuns);
              if (shellPrefix) {
                runtimeInput = {
                  ...runtimeInput,
                  text: `${shellPrefix}\n\n${runtimeInput.text}`,
                };
              }
            }
          }
        }

        recordTurnPrepPhase("context", contextPrepStartedAt);

        const modelPrepStartedAt = Date.now();
        // A continuation resumes the failed turn on the model just chosen for it; only a new
        // turn may go back to the primary.
        if (turnNoticeKind !== "restart-resume") {
          await this.maybeRevertFallbackModel(managed);
        }
        await this.maybePreSwitchCooledModel(managed);
        await this.maybeCompactAfterModelSwitchBeforeSend(managed);
        if (managed.runtimeSession !== runtimeSession) {
          runtimeSession = await this.ensureLiveRuntimeSession(managed);
        }
        const pendingPrefixResetBeforeRefresh =
          managed.pendingPrefixSnapshotRefresh;
        if (managed.pendingPrefixSnapshotRefresh) {
          await this.refreshPrefixSnapshotLive(
            managed,
            managed.pendingPrefixSnapshotRefresh,
          );
          if (managed.runtimeSession) {
            runtimeSession = managed.runtimeSession;
          }
        }
        const smartShakeMode = this.getCompactionConfig(managed.cwd).smartShake.mode;
        const observedForSmartShake = managed.lastObservedContextTokens ?? 0;
        if (smartShakeMode !== "off" && observedForSmartShake > 0) {
          if (
            observedForSmartShake > MIN_CONTEXT_TOKENS &&
            this.getRuntimeCapabilities(managed.runtimeId).contextShake &&
            typeof managed.runtimeSession?.shake === "function"
          ) {
            await this.maybeSmartShakeBeforeSend(
              managed,
              turnIndex,
              pendingPrefixResetBeforeRefresh,
            );
            if (managed.runtimeSession && managed.runtimeSession !== runtimeSession) {
              runtimeSession = managed.runtimeSession;
            }
          } else if (observedForSmartShake <= MIN_CONTEXT_TOKENS) {
            void this.maybeSmartShakeBeforeSend(
              managed,
              turnIndex,
              pendingPrefixResetBeforeRefresh,
            ).catch(ignoreError("smartShake.belowThreshold"));
          }
        }
        managed.currentTurnModelRequests = 0;
        const pendingPrefixNotice =
          managed.metadata?.role !== "secretary" &&
          this.kernel.services.has("capabilities")
            ? await this.prepareTurnPrefixUpdateNotice(managed)
            : undefined;
        if (pendingPrefixNotice) {
          runtimeInput = {
            ...runtimeInput,
            text: `${runtimeInput.text}\n\n${pendingPrefixNotice.block}`,
          };
        }
        recordTurnPrepPhase("modelPrep", modelPrepStartedAt);
        const turnPrepTotalMs = Date.now() - turnPrepStartedAt;
        if (turnPrepTotalMs >= 3_000) {
          const phases = Object.entries(turnPrepPhases)
            .map(([k, v]) => `${k}=${v}ms`)
            .join(" ");
          console.warn(
            `[session-service] slow turn prep session=${sessionId} turn=${turnIndex} totalMs=${turnPrepTotalMs}${phases ? ` ${phases}` : ""}`,
          );
        }
        let prefixNoticeCommitted = false;
        const commitPendingPrefixNotice = () => {
          if (!pendingPrefixNotice || prefixNoticeCommitted) return;
          prefixNoticeCommitted = true;
          managed.prefixKnownState = pendingPrefixNotice.nextKnownState;
          this.persistSessionSummary(managed);
        };
        const turnHealthModel = managed.model;
        const turnAcquiredProbe = Boolean(
          turnHealthModel?.provider &&
            this.getModelService()?.acquireHalfOpenProbe?.(
              turnHealthModel.provider,
              turnHealthModel.id,
            ),
        );

        let assistantTurnText = "";
        const latestStepsByToolId = new Map<
          string,
          readonly import("@mira/runtime-api").ToolProgressStep[]
        >();
        const inFlightToolIds = new Set<string>();
        const deferredAddedCommits: PendingTurnAddition[] = [];
        const commitAddedPromptNow = async (
          entry: PendingTurnAddition,
        ): Promise<void> => {
          if (entry.settled) return;
          const committedIds = (managed.committedAddToTurnIds ??= new Set());
          if (committedIds.has(entry.messageId)) {
            entry.settled = true;
            return;
          }
          entry.settled = true;
          committedIds.add(entry.messageId);
          if (committedIds.size > 500) {
            const oldest = committedIds.values().next().value;
            if (oldest !== undefined) committedIds.delete(oldest);
          }
          if (managed.pendingTurnAdditions) {
            const idx = managed.pendingTurnAdditions.indexOf(entry);
            if (idx >= 0) managed.pendingTurnAdditions.splice(idx, 1);
          }
          const addedPayload: SessionUserPromptPayload = {
            sessionId,
            text: entry.input.text,
            ...(entry.input.attachments
              ? { attachments: entry.input.attachments }
              : {}),
            addedToTurn: true,
            messageId: entry.messageId,
            ...(entry.options?.source ? { source: entry.options.source } : {}),
            ...(entry.options?.programmatic ? { programmatic: true } : {}),
            ...(entry.options?.display ? { display: entry.options.display } : {}),
            ...(managed.model ? { model: managed.model } : {}),
          };
          if (this.isSessionDisposed(managed)) {
            return;
          }
          await flushDeltaBuffersAndAppend(
            SESSION_USER_PROMPT_TOPIC,
            addedPayload,
          );
          if (this.isSessionDisposed(managed)) {
            return;
          }
          this.persistSessionSummary(managed);
          this.kernel.events.emit(SESSION_USER_PROMPT_TOPIC, addedPayload);
        };
        const flushDeferredAddedCommits = async (): Promise<void> => {
          if (deferredAddedCommits.length === 0) return;
          const batch = deferredAddedCommits.splice(0);
          for (const entry of batch) {
            await commitAddedPromptNow(entry);
          }
        };
        managed.addToTurnCommitHook = async (entry) => {
          if (entry.settled) return;
          if (inFlightToolIds.size > 0) {
            entry.commitWhenIdle = true;
            if (!deferredAddedCommits.includes(entry)) {
              deferredAddedCommits.push(entry);
            }
            return;
          }
          await commitAddedPromptNow(entry);
        };
        managed.activeRuntimeTurn = true;
        try {
        for await (const event of runtimeSession.prompt(runtimeInput)) {
          if (managed.status === "disposed") {
            break;
          }
          if (event.type === "input.consumed") {
            const entry = managed.pendingTurnAdditions?.find(
              (e) => e.messageId === event.messageId && !e.settled,
            );
            if (entry) {
              if (inFlightToolIds.size > 0) {
                entry.commitWhenIdle = true;
                if (!deferredAddedCommits.includes(entry)) {
                  deferredAddedCommits.push(entry);
                }
              } else {
                await commitAddedPromptNow(entry);
              }
            }
            continue;
          }
          const eventNow = Date.now();
          if (managed.isStalled) {
            this.clearStallState(managed);
          }
          if (event.type === "text.delta") {
            commitPendingPrefixNotice();
            assistantTurnText += event.text;
            if (
              managed.activity.state === "thinking" &&
              eventNow - managed.activity.lastEventAt < 250
            ) {
              managed.lastActiveAt = eventNow;
            } else {
              this.refreshActivity(managed, eventNow, true);
            }
          } else if (event.type === "thinking.delta") {
            commitPendingPrefixNotice();
            if (
              managed.activity.state === "thinking" &&
              eventNow - managed.activity.lastEventAt < 250
            ) {
              managed.lastActiveAt = eventNow;
            } else {
              this.refreshActivity(managed, eventNow, true);
            }
          } else if (event.type === "tool.start") {
            inFlightToolIds.add(event.id);
            commitPendingPrefixNotice();
            managed.runningToolName = event.name;
            managed.runningToolStartedAt = eventNow;
            this.recordWorktreeAddEvidence(managed, rootForWorktree, event.id, event.input);
            if (isWorkspaceWriteEvent(event)) {
              this.markSessionWrote(managed);
              this.recordLiveWriteEvent(managed, event);
            }
            this.refreshActivity(managed, eventNow, true);
          } else if (event.type === "file.changed") {
            this.markSessionWrote(managed);
            this.recordLiveWriteEvent(managed, event);
          } else if (event.type === "tool.update") {
            if (eventNow - managed.activity.lastEventAt < 250) {
              managed.lastActiveAt = eventNow;
            } else {
              this.refreshActivity(managed, eventNow, true);
            }
          }
          let effectiveApprovalDetail: unknown;
          if (event.type === "tool.end") {
            inFlightToolIds.delete(event.id);
            this.scheduleFinishOpaqueWriteSnapshot(managed, event.id);
            if (managed.runningToolName) {
              managed.runningToolName = undefined;
            }
            if (managed.pendingApprovals.delete(event.id)) {
              managed.pendingApprovalDetails.delete(event.id);
              if (managed.pendingApprovals.size === 0) {
                managed.lastApprovalAction = undefined;
              }
              this.kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
                requestId: event.id,
                sessionId,
                status: "expired",
              } satisfies SessionApprovalResolvedPayload);
            }
            this.refreshActivity(managed, eventNow, true);
          } else if (event.type === "approval.request") {
            effectiveApprovalDetail = event.detail;
            const rawDetail =
              event.detail && typeof event.detail === "object"
                ? (event.detail as Record<string, unknown>)
                : undefined;
            const gateToolName =
              typeof rawDetail?.toolName === "string"
                ? rawDetail.toolName
                : event.action;
            const gateInput =
              rawDetail?.input && typeof rawDetail.input === "object"
                ? (rawDetail.input as Readonly<Record<string, unknown>>)
                : {};
            const customHardGates = this.getCustomHardGates(managed.cwd);
            const sessionBranches = this.getSessionBranches(managed.id);
            const hardGate = matchHardGate({
              toolName: gateToolName,
              input: gateInput,
              cwd: managed.cwd,
              allowedWriteRoots: this.getAllowedWriteRoots(managed.id),
              ...(sessionBranches.length > 0 ? { sessionBranches } : {}),
              ...(customHardGates.length > 0 ? { customHardGates } : {}),
            });
            const effects: ApprovalEffects = {
              // Review mode and untrusted work ask every time, so a session grant changes nothing.
              ...(managed.permissionMode === "review" ||
              this.isUntrustedOriginSession(managed)
                ? { approvalGrant: "request" as const }
                : {}),
              ...(this.getRuntimeCapabilities(managed.runtimeId)
                .approvalDenyReason
                ? {}
                : { approvalNoteDropped: true as const }),
            };
            if (Object.keys(effects).length > 0) {
              effectiveApprovalDetail = { ...(rawDetail ?? {}), ...effects };
            }
            if (hardGate.gated) {
              effectiveApprovalDetail = {
                ...(rawDetail ?? {}),
                ...effects,
                userOnly: true,
                hardGate: true,
                ...(hardGate.category
                  ? { hardGateCategory: hardGate.category }
                  : {}),
                ...(hardGate.reason ? { hardGateReason: hardGate.reason } : {}),
                ...(hardGate.ruleId ? { hardGateRuleId: hardGate.ruleId } : {}),
              };
            }
            managed.pendingApprovals.add(event.id);
            managed.pendingApprovalDetails.set(event.id, {
              id: event.id,
              sessionId,
              action: event.action,
              ...(effectiveApprovalDetail !== undefined
                ? { detail: effectiveApprovalDetail }
                : {}),
              createdAt: eventNow,
            });
            managed.lastApprovalAction = event.action;
            this.refreshActivity(managed, eventNow, true);
            this.emitActivityChanged(sessionId);
            this.handleApprovalRequested(
              managed,
              event.id,
              event.action,
              effectiveApprovalDetail,
            );
          }
          if (event.type === "tool.update" && event.progress?.kind === "steps") {
            latestStepsByToolId.set(event.id, event.progress.steps);
          }
          const enrichedEvent =
            event.type === "tool.end" &&
            !event.steps &&
            latestStepsByToolId.has(event.id)
              ? {
                  ...event,
                  steps: latestStepsByToolId.get(event.id),
                }
              : event.type === "approval.request" &&
                  effectiveApprovalDetail !== event.detail
                ? {
                    ...event,
                    detail: effectiveApprovalDetail,
                  }
                : event;
          if (event.type === "tool.end") {
            latestStepsByToolId.delete(event.id);
          }
          if (event.type === "turn.end") {
            sawTurnEnd = true;
            endedReason = event.reason;
            if (event.reason === "error") {
              endedWithError = event.error ?? "Turn failed";
              if (!preRecordedHardCooldown) {
                const earlyClassified = classifyModelError(endedWithError);
                if (
                  earlyClassified.kind === "quota-exhausted" ||
                  earlyClassified.kind === "auth-or-region"
                ) {
                  this.recordGlobalModelFailure(
                    managed,
                    earlyClassified.kind,
                    endedWithError,
                  );
                  preRecordedHardCooldown = true;
                }
              }
            }
          }
          const payload: SessionRuntimeEventPayload = {
            sessionId,
            event: enrichedEvent,
            ...(isWorkspaceWriteEvent(enrichedEvent)
              ? {
                  cwd: managed.worktree?.path || managed.cwd || os.homedir(),
                }
              : {}),
            ...(enrichedEvent.type === "usage"
              ? { usageMeta: this.buildUsageEventMeta(managed) }
              : {}),
          };
          this.kernel.events.emit(SESSION_EVENT_TOPIC, payload);

          if (
            event.type === "tool.end" &&
            this.settleWorktreeAddEvidence(managed, rootForWorktree, event.id) &&
            !event.error
          ) {
            void this.detectWorktreeForTurn(managed, rootForWorktree, baselineWorktrees, false);
          }

          if (store) {
            if (event.type === "thinking.delta") {
              thinkingBuf += event.text;
              scheduleDeltaFlush();
            } else if (event.type === "text.delta") {
              textBuf += event.text;
              scheduleDeltaFlush();
            } else if (
              event.type === "tool.update" ||
              event.type === "compaction.start"
            ) {
              // Transient streaming progress; final state is persisted on tool.end / compaction.end.
            } else if (event.type === "model.resolved") {
              const key = `${event.servedModel}\0${event.via ?? ""}`;
              if (key !== lastPersistedServedModelKey) {
                lastPersistedServedModelKey = key;
                // Persist without prematurely fragmenting in-flight `thinkingBuf` / `textBuf`
                void appendNonStructuralPayload(payload);
              }
            } else if (event.type === "usage" || event.type === "file.changed") {
              // Message-level telemetry/changed-file metadata does not split thinking/text
              // segments; persist without shattering `thinkingBuf` into sub-500B rows.
              void appendNonStructuralPayload(payload);
            } else if (event.type === "tool.start") {
              const compactedStart =
                event.input !== undefined
                  ? {
                      ...enrichedEvent,
                      input: compactPersistedToolPayload(event.input, 16_384),
                    }
                  : enrichedEvent;
              await flushDeltaBuffers({
                ...payload,
                event: compactedStart,
              });
            } else if (event.type === "tool.end") {
              let compactedEvent = enrichedEvent;
              if ("output" in compactedEvent) {
                compactedEvent = {
                  ...compactedEvent,
                  output: compactPersistedToolPayload(
                    compactedEvent.output,
                    16_384,
                  ),
                };
              }
              if (
                "error" in compactedEvent &&
                typeof compactedEvent.error === "string"
              ) {
                compactedEvent = {
                  ...compactedEvent,
                  error: compactPersistedToolPayload(
                    compactedEvent.error,
                    8_192,
                  ) as string,
                };
              }
              await flushDeltaBuffers({
                ...payload,
                event: compactedEvent,
              });
            } else {
              await flushDeltaBuffers(payload);
            }
          }

          if (event.type === "tool.end" && inFlightToolIds.size === 0) {
            await flushDeferredAddedCommits();
          }

          if (event.type === "model.resolved") {
            this.applyServedModel(managed, event.servedModel, event.via);
          }

          if (event.type === "usage") {
            commitPendingPrefixNotice();
            managed.currentTurnModelRequests =
              (managed.currentTurnModelRequests ?? 0) + 1;
            const contextTokens = event.tokens
              ? resolveContextTokens(event.tokens)
              : 0;
            if (contextTokens > 0) {
              latestContextTokens = contextTokens;
              managed.lastObservedContextTokens = contextTokens;
            }
            if (managed.activity.state === "stalled") {
              this.refreshActivity(managed, eventNow, true);
            }
          }

          if (event.type === "compaction.start") {
            managed.runtimeCompacting = true;
            if (managed.activity.state === "stalled") {
              this.refreshActivity(managed, eventNow, true);
            }
          }

          if (event.type === "compaction.end") {
            managed.runtimeCompacting = false;
            if (managed.activity.state === "stalled") {
              this.refreshActivity(managed, eventNow, true);
            }
          }

          if (event.type === "compaction.end" && !event.error) {
            sawCompactionEnd = true;
            managed.pendingPrefixSnapshotRefresh = "compaction";
            managed.prefixKnownState = undefined;
            if (typeof event.tokensAfter === "number") {
              managed.lastObservedContextTokens = event.tokensAfter;
            }
            const autoPayload: SessionCompactedEventPayload = {
              sessionId,
              automatic: event.automatic ?? true,
              ...(event.summary ? { summary: event.summary } : {}),
              ...(event.tokensBefore !== undefined
                ? { tokensBefore: event.tokensBefore }
                : {}),
              ...(event.tokensAfter !== undefined
                ? { tokensAfter: event.tokensAfter }
                : {}),
            };
            this.kernel.events.emit(SESSION_COMPACTED_TOPIC, autoPayload);
          }

        }
        } finally {
          managed.activeRuntimeTurn = false;
          managed.runtimeCompacting = false;
          managed.addToTurnCommitHook = undefined;
          await flushDeferredAddedCommits();
        }
        if (endedReason === "done") {
          commitPendingPrefixNotice();
        }
        if ((managed.currentTurnModelRequests ?? 0) > 0) {
          const history = (managed.recentTurnModelRequestCounts ??= []);
          history.push(managed.currentTurnModelRequests!);
          if (history.length > 10) {
            history.splice(0, history.length - 10);
          }
        }
        managed.currentTurnModelRequests = 0;
        if (managed.pendingPrefixSnapshotRefresh === "compaction" && managed.status !== "disposed") {
          await this.refreshPrefixSnapshotLive(managed, "compaction").catch(
            ignoreError("compaction.refreshPrefixSnapshotLive"),
          );
        }
        await flushDeltaBuffers();
        await this.settlePendingOpaqueWriteFinishes(managed);
        this.settleWorktreeAddEvidence(managed, rootForWorktree);
        await this.detectWorktreeForTurn(managed, rootForWorktree, baselineWorktrees, true);
        if (managed.status !== "disposed") {
          managed.runningToolName = undefined;
          this.clearStallState(managed);
          this.clearPendingApprovalsForSession(managed, "Turn ended");
          managed.lastActiveAt = Date.now();
          if (assistantTurnText.trim().length > 0) {
            managed.lastAssistantText = assistantTurnText;
          }
          // A steer aborts the turn only to start the replacement prompt right away; that is
          // not an interruption (observers such as automations would settle the run early).
          // Only a genuine Core shutdown/restart (or boot load recovery) records `"restart"`;
          // other non-user runtime aborts/interruptions record `"system"`.
          if (endedReason === "aborted" && !managed.steeringInProgress) {
            managed.interrupted = true;
            managed.interruptReason = managed.manualAbort
              ? "user"
              : this.shuttingDown
                ? "restart"
                : "system";
          } else if (endedReason === "interrupted") {
            managed.interrupted = true;
            managed.interruptReason = this.shuttingDown ? "restart" : "system";
          } else if (endedReason === "done") {
            managed.interrupted = undefined;
            managed.interruptReason = undefined;
          }
          let handoffClaimedAtTurnEnd = false;
          if (endedWithError) {
            const retryResult = await this.recoverFromTurnError(
              managed,
              endedWithError,
              effectiveInput,
              options?.runtimeText,
              preRecordedHardCooldown,
            );
            if (retryResult.recovered) {
              managed.status = "running";
              managed.lastError = undefined;
              this.refreshActivity(managed, Date.now(), true);
              this.refreshSessionDeliveryInBackground(managed);
            } else {
              managed.status = "error";
              managed.lastError = retryResult.displayError;
              this.refreshActivity(managed, Date.now(), true);
              this.applyFallbackOutcomeIfNeeded(managed);
              this.refreshSessionDeliveryInBackground(managed);
              this.notifyRootSessionErrorOnce(managed, retryResult.displayError);
            }
          } else {
            const pendingHandoffBeforeAutoCompact =
              managed.contextHandoffPending === true &&
              !managed.contextHandoffInProgress &&
              !managed.steeringInProgress &&
              !managed.manualAbort &&
              !managed.contextHandoffAbortedByUser &&
              !managed.archived &&
              endedReason !== "aborted" &&
              endedReason !== "interrupted";
            if (
              !pendingHandoffBeforeAutoCompact &&
              latestContextTokens > 0 &&
              !managed.parentSessionId &&
              !sawCompactionEnd &&
              endedReason !== "aborted" &&
              endedReason !== "interrupted"
            ) {
              await this.maybeAutoCompactAtTurnBoundary(
                managed,
                latestContextTokens,
                turnIndex,
              );
            }
            const shouldClaimHandoffNow =
              managed.contextHandoffPending === true &&
              !managed.contextHandoffInProgress &&
              !managed.steeringInProgress &&
              !managed.manualAbort &&
              !managed.contextHandoffAbortedByUser &&
              !managed.archived &&
              endedReason !== "aborted" &&
              endedReason !== "interrupted";
            if (shouldClaimHandoffNow) {
              // Claim the exclusive handoff phase synchronously while still `running`,
              // before `status` can flip to `idle` or emit `SESSION_UPDATED_TOPIC`.
              handoffClaimedAtTurnEnd = this.claimContextHandoffPhase(managed);
              if (handoffClaimedAtTurnEnd) {
                managed.pendingHandoffSettlement = {};
              }
            }
            const missingOutcomeTurn: MissingOutcomeTurnInfo = {
              source: turnSource,
              noticeKind: turnNoticeKind,
              programmatic: turnProgrammatic,
              away: turnAwayAtStart || this.isPresenceAway(),
              replied: assistantTurnText.trim().length > 0,
            };
            if (
              endedReason === "done" &&
              !handoffClaimedAtTurnEnd &&
              this.shouldRemindOutcome(managed, missingOutcomeTurn)
            ) {
              // Stay `running`: an idle blip here would let listeners settle the session.
              outcomeReminderTurn = missingOutcomeTurn;
            } else if (!handoffClaimedAtTurnEnd) {
              managed.status = "idle";
              managed.lastError = undefined;
              this.refreshActivity(managed, Date.now(), true);
              this.applyFallbackOutcomeIfNeeded(managed);
              this.refreshSessionDeliveryInBackground(managed);
            }
            if (endedReason === "done") {
              if (managed.model?.provider) {
                this.getModelService()?.recordModelSuccess?.(
                  managed.model.provider,
                  managed.model.id,
                );
              }
              if (managed.model) {
                const succeededKey = formatModelKey(managed.model);
                managed.fallbackRevertFailures?.delete(succeededKey);
                if (managed.lastRevertedPrimaryKey === succeededKey) {
                  managed.lastRevertedPrimaryKey = undefined;
                }
              }
              this.rateLimitRetryCounts.delete(sessionId);
              managed.fallbackTried = undefined;
              if (handoffClaimedAtTurnEnd) {
                managed.pendingHandoffSettlement = { missingOutcomeTurn };
              } else if (!outcomeReminderTurn) {
                this.handleMissingOutcomeIfNeeded(managed, missingOutcomeTurn);
              }
            } else if (turnAcquiredProbe && turnHealthModel?.provider) {
              this.getModelService()?.releaseHalfOpenProbe?.(
                turnHealthModel.provider,
                turnHealthModel.id,
              );
            }
          }
          if (!handoffClaimedAtTurnEnd && !outcomeReminderTurn) {
            this.persistSessionSummary(managed);
            this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
          }
          void this.syncSearchIndex(managed);
          const isInteractiveUserTurn =
            (options?.source ?? "user") === "user" &&
            !options?.programmatic;
          if (
            !endedWithError &&
            endedReason !== "aborted" &&
            endedReason !== "interrupted" &&
            isInteractiveUserTurn &&
            !managed.parentSessionId &&
            managed.queuedPrompts.length === 0 &&
            assistantTurnText.trim().length > 0
          ) {
            void this.maybeGeneratePromptSuggestion(
              managed,
              effectiveInput.text,
              assistantTurnText,
            ).catch(ignoreError("maybeGeneratePromptSuggestion"));
          }
          if (
            !endedWithError &&
            !managed.parentSessionId &&
            !options?.programmatic &&
            assistantTurnText.trim().length > 0
          ) {
            const memSvc = this.kernel.services.tryGet<{
              recordCompletedTurn?(turn: {
                readonly sessionId: string;
                readonly cwd?: string;
                readonly userText: string;
                readonly assistantText: string;
              }): Promise<void>;
            }>("memory");
            if (memSvc?.recordCompletedTurn) {
              void memSvc
                .recordCompletedTurn({
                  sessionId: managed.id,
                  cwd: managed.projectCwd,
                  userText: effectiveInput.text,
                  assistantText: assistantTurnText,
                })
                .catch(ignoreError("memory.recordCompletedTurn"));
            }
          }
        }
      } catch (err: unknown) {
        const message =
          (err instanceof Error ? err.message : String(err)) || "Turn failed";
        await flushDeltaBuffers();
        await this.settlePendingOpaqueWriteFinishes(managed);
        this.settleWorktreeAddEvidence(managed, rootForWorktree);
        await this.detectWorktreeForTurn(managed, rootForWorktree, baselineWorktrees, true);
        if (managed.status !== "disposed") {
          if (!preRecordedHardCooldown && !managed.manualAbort) {
            const earlyClassified = classifyModelError(message);
            if (
              earlyClassified.kind === "quota-exhausted" ||
              earlyClassified.kind === "auth-or-region"
            ) {
              this.recordGlobalModelFailure(
                managed,
                earlyClassified.kind,
                message,
              );
              preRecordedHardCooldown = true;
            }
          }
          if (!sawTurnEnd) {
            const errorEventPayload: SessionRuntimeEventPayload = {
              sessionId,
              event: {
                type: "turn.end",
                reason: "error",
                error: message,
              },
            };
            this.kernel.events.emit(SESSION_EVENT_TOPIC, errorEventPayload);
            if (store) {
              await store.events
                .append({
                  type: SESSION_EVENT_TOPIC,
                  streamId: sessionId,
                  payload: errorEventPayload,
                })
                .catch(ignoreError("events.append.turnError"));
            }
          }
          managed.runningToolName = undefined;
          this.clearStallState(managed);
          this.clearPendingApprovalsForSession(managed, message);
          managed.lastActiveAt = Date.now();

          let recovered = false;
          let displayError = message;
          if (!managed.manualAbort) {
            const retryResult = await this.recoverFromTurnError(
              managed,
              message,
              effectiveInput,
              options?.runtimeText,
              preRecordedHardCooldown,
            );
            displayError = retryResult.displayError;
            recovered = retryResult.recovered;
          }

          if (recovered) {
            managed.status = "running";
            managed.lastError = undefined;
            this.refreshActivity(managed, Date.now(), true);
            this.refreshSessionDeliveryInBackground(managed);
            this.persistSessionSummary(managed);
            void this.syncSearchIndex(managed);
            this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
            return;
          }

          managed.status = "error";
          managed.lastError = displayError;
          this.refreshActivity(managed, Date.now(), true);
          this.applyFallbackOutcomeIfNeeded(managed);
          this.notifyRootSessionErrorOnce(managed, displayError);
          this.persistSessionSummary(managed);
          this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
        }
        throw err;
      } finally {
        clearDeltaFlushTimer();
        const clearedApprovals = this.clearPendingApprovalsForSession(
          managed,
          "Turn ended",
        );
        managed.activePrompt = undefined;
        managed.activePromptSource = undefined;
        if (clearedApprovals) {
          this.refreshActivity(managed, Date.now(), true);
        }
        this.emitActivityChanged(sessionId);
        // Drain any accepted mid-turn additions whose `input.consumed` never arrived
        // before this turn ended (for example, turn-end race or abort).
        let requeuedFromTurn = false;
        if (managed.pendingTurnAdditions && managed.pendingTurnAdditions.length > 0) {
          const remaining: PendingTurnAddition[] = [];
          const keep: PendingTurnAddition[] = [];
          for (const entry of managed.pendingTurnAdditions) {
            if (!entry.settled && entry.turn === currentTurnRun) {
              if (entry.inFlight) {
                entry.turnEndedWhileInFlight = true;
                entry.turnEndedReason = endedReason;
                keep.push(entry);
              } else if (entry.emitsConsumedEvent !== false) {
                entry.settled = true;
                remaining.push(entry);
              } else {
                keep.push(entry);
              }
            } else if (!entry.settled) {
              keep.push(entry);
            }
          }
          managed.pendingTurnAdditions = keep.length > 0 ? keep : undefined;
          if (remaining.length > 0 && managed.status !== "disposed") {
            const items = remaining.map((e) =>
              this.toQueuedPromptItem(e.messageId, e.input, e.options, e.createdAt),
            );
            managed.queuedPrompts.unshift(...items);
            requeuedFromTurn = true;
            this.emitQueueUpdated(managed);
            if (
              endedReason === "done" &&
              !managed.manualAbort &&
              !managed.steeringInProgress &&
              !managed.contextHandoffPending &&
              !managed.contextHandoffInProgress &&
              !this.draining
            ) {
              outcomeReminderTurn = undefined;
              managed.status = "idle";
            }
          }
        }
        if (outcomeReminderTurn && managed.status === "running") {
          this.sendOutcomeReminder(managed, outcomeReminderTurn);
        } else if (
          managed.status === "idle" &&
          !managed.steeringInProgress &&
          !managed.manualAbort &&
          !managed.contextHandoffPending &&
          !managed.contextHandoffInProgress &&
          (requeuedFromTurn
            ? endedReason === "done"
            : endedReason !== "aborted" && endedReason !== "interrupted") &&
          managed.queuedPrompts.length > 0 &&
          !this.draining
        ) {
          const next = managed.queuedPrompts.shift()!;
          this.emitQueueUpdated(managed);
          void this.runQueuedPrompt(managed.id, next);
        }
      }
    })();

    managed.manualAbort = false;
    currentTurnRun = run;
    managed.activePrompt = run;
    managed.activePromptSource = turnSource;
    // A failure while preparing the turn skips the turn's own cleanup. Without this,
    // everything waiting for `activePrompt` to clear would spin on the rejected promise.
    run.catch((err: unknown) => {
      if (managed.activePrompt !== run) return;
      managed.activePrompt = undefined;
      managed.activePromptSource = undefined;
      if (managed.status === "running") {
        managed.status = "error";
        managed.lastError =
          (err instanceof Error ? err.message : String(err)) || "Turn failed";
      }
      this.refreshActivity(managed, Date.now(), true);
      this.persistSessionSummary(managed);
      this.emitActivityChanged(sessionId);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    });
    this.emitActivityChanged(sessionId);
    return run;
  }

  private queueSeq = 0;
  private addToTurnSeq = 0;
  private draining = false;

  private toQueuedPromptItem(
    id: string,
    input: UserInput,
    options?: PromptTurnOptions,
    createdAt: number = Date.now(),
  ): QueuedPromptItem {
    const origin = extractTurnOrigin(options);
    return {
      id,
      text: input.text,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(options?.runtimeText !== undefined
        ? { runtimeText: options.runtimeText }
        : {}),
      ...(origin ?? {}),
      createdAt,
    };
  }

  private emitQueueUpdated(managed: ManagedSession): void {
    const payload: SessionQueueUpdatedPayload = {
      sessionId: managed.id,
      queue: [...managed.queuedPrompts],
    };
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_QUEUE_UPDATED_TOPIC, payload);
  }

  private async runQueuedPrompt(
    sessionId: string,
    item: QueuedPromptItem,
  ): Promise<void> {
    try {
      this.startingQueuedPrompts.add(sessionId);
      try {
        await this.ensureSessionModel(sessionId);
      } finally {
        this.startingQueuedPrompts.delete(sessionId);
      }
      const queuedOrigin = extractTurnOrigin(item);
      const promptOptions: PromptTurnOptions | undefined =
        queuedOrigin || item.runtimeText !== undefined
          ? {
              ...(queuedOrigin ?? {}),
              ...(item.runtimeText !== undefined
                ? { runtimeText: item.runtimeText }
                : {}),
            }
          : undefined;
      await this.beginPrompt(
        sessionId,
        {
          text: item.text,
          ...(item.attachments?.length ? { attachments: item.attachments } : {}),
        },
        promptOptions,
      );
    } catch (err: unknown) {
      if (err instanceof AppError && err.code === "SESSION_BUSY") {
        const live = this.sessions.get(sessionId);
        if (live && live.status !== "disposed") {
          live.queuedPrompts.unshift(item);
          this.emitQueueUpdated(live);
          return;
        }
      }
      logIgnoredError("session.runQueuedPrompt", err);
    }
  }

  getQueue(sessionId: string): readonly QueuedPromptItem[] {
    const managed = this.requireSession(sessionId);
    return [...managed.queuedPrompts];
  }

  enqueuePrompt(
    sessionId: string,
    input: UserInput,
    options?: PromptTurnOptions,
  ):
    | { readonly queued: false; readonly turn: Promise<void> }
    | {
        readonly queued: true;
        readonly item: QueuedPromptItem;
        readonly position: number;
      } {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    this.assertNotIncompleteAgentChild(managed);
    if (managed.metadata?.role === "secretary" && this.isSecretaryDisabled()) {
      throw new AppError(
        "SECRETARY_DISABLED",
        -32054,
        "Secretary plugin is disabled. Enable the secretary plugin to continue.",
      );
    }
    if (
      managed.status !== "running" &&
      managed.queuedPrompts.length === 0 &&
      !this.draining
    ) {
      const turn = this.beginPrompt(sessionId, input, options);
      return { queued: false, turn };
    }
    if ((options?.source ?? "user") === "user") {
      this.supersedePendingAsks(sessionId);
    }
    const origin = extractTurnOrigin(options);
    const item: QueuedPromptItem = {
      id: `q-${++this.queueSeq}-${Date.now()}`,
      text: input.text,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(options?.runtimeText !== undefined
        ? { runtimeText: options.runtimeText }
        : {}),
      ...(origin ?? {}),
      createdAt: Date.now(),
    };
    managed.queuedPrompts.push(item);
    this.emitQueueUpdated(managed);
    return {
      queued: true,
      item,
      position: managed.queuedPrompts.length,
    };
  }

  dequeuePrompt(
    sessionId: string,
    queueId?: string,
  ): {
    readonly removed: QueuedPromptItem | null;
    readonly queue: readonly QueuedPromptItem[];
  } {
    const managed = this.requireSession(sessionId);
    let removed: QueuedPromptItem | null = null;
    if (queueId) {
      const idx = managed.queuedPrompts.findIndex((q) => q.id === queueId);
      if (idx >= 0) {
        removed = managed.queuedPrompts.splice(idx, 1)[0] ?? null;
      }
    } else if (managed.queuedPrompts.length > 0) {
      removed = managed.queuedPrompts.pop() ?? null;
    }
    if (removed) {
      this.emitQueueUpdated(managed);
    }
    return {
      removed,
      queue: [...managed.queuedPrompts],
    };
  }

  /** Takes the user's own unsent prompts out of the queue; other queued prompts stay unless dropped. */
  private takeQueuedUserPrompts(
    managed: ManagedSession,
    options?: { readonly dropOthers?: boolean },
  ): readonly QueuedPromptItem[] {
    if (managed.queuedPrompts.length === 0) return [];
    const taken: QueuedPromptItem[] = [];
    const others: QueuedPromptItem[] = [];
    for (const item of managed.queuedPrompts) {
      const typedByUser = (item.source ?? "user") === "user" && !item.programmatic;
      (typedByUser ? taken : others).push(item);
    }
    const kept = options?.dropOthers ? [] : others;
    if (kept.length !== managed.queuedPrompts.length) {
      managed.queuedPrompts.splice(0, managed.queuedPrompts.length, ...kept);
      this.emitQueueUpdated(managed);
    }
    return taken;
  }

  /**
   * Immediately steers (force-pushes) a prompt on the session by aborting any
   * currently running turn, waiting for it to settle, and starting the target
   * prompt right away. Accepts either a new `input` or an existing `queueId`.
   */
  async steerSession(
    sessionId: string,
    opts: {
      readonly input?: UserInput;
      readonly queueId?: string;
      readonly promptOptions?: PromptTurnOptions;
    },
  ): Promise<{ readonly turn: Promise<void> }> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }

    let targetInput: UserInput | undefined = opts.input;
    let steerPromptOptions = opts.promptOptions;
    let dequeuedItem: QueuedPromptItem | null = null;
    if (opts.queueId) {
      const { removed } = this.dequeuePrompt(sessionId, opts.queueId);
      if (!removed) {
        throw new AppError(
          "QUEUED_PROMPT_NOT_FOUND",
          -32602,
          `Queued prompt "${opts.queueId}" not found`,
          { sessionId, queueId: opts.queueId },
        );
      }
      dequeuedItem = removed;
      targetInput = {
        text: removed.text,
        ...(removed.attachments?.length
          ? { attachments: removed.attachments }
          : {}),
      };
      const queuedOrigin = extractTurnOrigin(removed);
      if (queuedOrigin || removed.runtimeText !== undefined) {
        steerPromptOptions = {
          ...(queuedOrigin ?? {}),
          ...(removed.runtimeText !== undefined
            ? { runtimeText: removed.runtimeText }
            : {}),
          ...steerPromptOptions,
        };
      }
    }

    if (!targetInput) {
      throw new AppError(
        "QUEUED_PROMPT_NOT_FOUND",
        -32602,
        "Either input or queueId must be provided to steer",
        { sessionId },
      );
    }

    // Serialize concurrent `steerSession` calls per session and hold `steeringInProgress`
    // until all queued steers have started their replacement turn, preventing two callers
    // from awaiting the same old `activePrompt` and racing `beginPrompt`.
    managed.steeringCount = (managed.steeringCount ?? 0) + 1;
    managed.steeringInProgress = true;
    const prevSteer = managed.steerChain ?? Promise.resolve();
    const runSteer = prevSteer.then(async () => {
      let started = false;
      try {
        if (managed.status === "disposed") {
          throw new AppError(
            "SESSION_DISPOSED",
            -32003,
            `Session "${sessionId}" is disposed`,
            { sessionId },
          );
        }
        if ((steerPromptOptions?.source ?? "user") === "user") {
          this.supersedePendingAsks(sessionId);
        }
        while (
          managed.activePrompt ||
          managed.contextHandoffInProgress ||
          managed.status === "running"
        ) {
          if (this.isSessionDisposed(managed)) {
            throw new AppError(
              "SESSION_DISPOSED",
              -32003,
              `Session "${sessionId}" is disposed`,
              { sessionId },
            );
          }
          const handoff = managed.contextHandoffInProgress;
          if (handoff) {
            // Wait for in-progress handoff compaction to finish cleanly instead of
            // aborting compaction or losing the steered message to SESSION_BUSY.
            await handoff.catch(ignoreError("steer.awaitHandoff"));
            continue;
          }
          const active = managed.activePrompt;
          if (active) {
            try {
              await managed.runtimeSession?.abort();
            } catch (err: unknown) {
              logIgnoredError("steer.abort", err);
            }
            await active.catch(ignoreError("steer.awaitActiveTurn"));
            continue;
          }
          if (this.rateLimitRetryTimers.has(sessionId)) {
            this.clearRateLimitRetry(sessionId);
            if (
              !managed.activePrompt &&
              !managed.contextHandoffInProgress &&
              managed.status === "running"
            ) {
              managed.status = "idle";
            }
            break;
          }
          break;
        }
        await this.ensureSessionModel(sessionId);
        if (managed.contextHandoffInProgress) {
          await managed.contextHandoffInProgress.catch(
            ignoreError("steer.awaitHandoffAfterModel"),
          );
        }
        const turn = this.beginPrompt(sessionId, targetInput, steerPromptOptions);
        started = true;
        return { turn };
      } catch (err: unknown) {
        if (!started && dequeuedItem && managed.status !== "disposed") {
          managed.queuedPrompts.unshift(dequeuedItem);
          this.emitQueueUpdated(managed);
        }
        throw err;
      }
    });
    managed.steerChain = runSteer.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await runSteer;
    } finally {
      managed.steeringCount = Math.max(0, (managed.steeringCount ?? 1) - 1);
      managed.steeringInProgress = managed.steeringCount > 0;
      if (managed.steeringCount === 0) {
        managed.steerChain = undefined;
      }
    }
  }

  /** True while a steer is replacing the active turn (system continuations must stand down). */
  isSteering(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.steeringInProgress === true;
  }

  /**
   * Starts a prompt turn on the target session and awaits completion.
   */
  async prompt(
    sessionId: string,
    input: UserInput,
    options?: PromptTurnOptions,
  ): Promise<void> {
    await this.beginPrompt(sessionId, input, options);
  }

  wasManualAbort(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.manualAbort === true;
  }

  hasQueuedUserPrompts(sessionId: string): boolean {
    const managed = this.sessions.get(sessionId);
    return Boolean(managed && managed.queuedPrompts.length > 0);
  }

  /** True while the running turn was started by the user (an unanswered user question). */
  isUserTurnActive(sessionId: string): boolean {
    const managed = this.sessions.get(sessionId);
    return Boolean(managed?.activePrompt) && managed?.activePromptSource === "user";
  }

  /** True while this session holds the exclusive context handoff compaction phase. */
  isContextHandoffInProgress(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.contextHandoffInProgress !== undefined;
  }

  supportsSteer(sessionId: string): boolean {
    const managed = this.sessions.get(sessionId);
    if (!managed) return false;
    try {
      const rt = this.getRuntimeService().get(managed.runtimeId);
      return rt?.capabilities().steer === true;
    } catch {
      return false;
    }
  }

  supportsAddToTurn(sessionId: string): {
    readonly supported: boolean;
    readonly attachments: boolean;
    readonly runtimeId?: string;
  } {
    const managed = this.sessions.get(sessionId);
    if (!managed) return { supported: false, attachments: false };
    try {
      const rt = this.getRuntimeService().get(managed.runtimeId);
      const caps = rt?.capabilities();
      return {
        supported: caps?.addToTurn === true,
        attachments: caps?.addToTurnAttachments === true,
        runtimeId: managed.runtimeId,
      };
    } catch {
      return { supported: false, attachments: false, runtimeId: managed.runtimeId };
    }
  }

  /**
   * Adds a user message to the currently running turn without aborting the turn
   * or its current action. Throws `CAPABILITY_UNSUPPORTED` when the runtime does
   * not support adding mid-turn (or attachments mid-turn) instead of falling
   * back to interrupting. If the turn finishes before taking the message in,
   * the message is sent as the next turn (or kept queued if aborted/errored/
   * handoff/draining) so it is neither lost nor sent twice.
   */
  async addToTurn(
    sessionId: string,
    opts: {
      readonly input: UserInput;
      readonly requestId?: string;
      readonly promptOptions?: PromptTurnOptions;
    },
  ): Promise<AddToTurnResult & { readonly turn?: Promise<void> }> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    this.assertNotIncompleteAgentChild(managed);
    if (managed.metadata?.role === "secretary" && this.isSecretaryDisabled()) {
      throw new AppError(
        "SECRETARY_DISABLED",
        -32054,
        "Secretary plugin is disabled. Enable the secretary plugin to continue.",
      );
    }

    const reqId = opts.requestId?.trim() || undefined;
    const contentSig = reqId
      ? undefined
      : JSON.stringify({
          text: opts.input.text,
          attachments: opts.input.attachments ?? [],
        });
    if (reqId) {
      const cached = managed.addToTurnRecentResults?.get(reqId);
      if (cached) {
        return { ...cached, deduped: true };
      }
      const inFlight = managed.addToTurnInFlight?.get(reqId);
      if (inFlight) {
        const res = await inFlight;
        return { ...res, deduped: true };
      }
    } else if (contentSig) {
      const inFlight = managed.addToTurnInFlightBySig?.get(contentSig);
      if (inFlight) {
        const res = await inFlight;
        return { ...res, deduped: true };
      }
    }

    const execute = async (): Promise<
      AddToTurnResult & { readonly turn?: Promise<void> }
    > => {
      const rt = this.getRuntimeService().get(managed.runtimeId);
      if (!rt) {
        throw new AppError(
          "RUNTIME_UNAVAILABLE",
          -32004,
          `Runtime "${managed.runtimeId}" is not available or has been disabled`,
          { sessionId, runtimeId: managed.runtimeId },
        );
      }
      const caps = rt.capabilities();
      if (caps.addToTurn !== true) {
        throw new AppError(
          "CAPABILITY_UNSUPPORTED",
          -32004,
          `Runtime "${managed.runtimeId}" does not support adding a message to a running turn`,
          { capability: "addToTurn", runtimeId: managed.runtimeId },
        );
      }
      if (
        opts.input.attachments &&
        opts.input.attachments.length > 0 &&
        caps.addToTurnAttachments !== true
      ) {
        throw new AppError(
          "CAPABILITY_UNSUPPORTED",
          -32004,
          `Runtime "${managed.runtimeId}" does not support attachments when adding a message to a running turn`,
          { capability: "addToTurnAttachments", runtimeId: managed.runtimeId },
        );
      }

      const enrichedAttachments = this.getAttachmentService().enrichPromptAttachments(
        opts.input.text,
        managed.cwd,
        opts.input.attachments,
      );
      const effectiveInput: UserInput = enrichedAttachments
        ? { text: opts.input.text, attachments: enrichedAttachments }
        : { text: opts.input.text };
      const messageId = `add-${++this.addToTurnSeq}-${Date.now()}`;

      const enqueueFront = (id: string): AddToTurnResult => {
        const item = this.toQueuedPromptItem(
          id,
          effectiveInput,
          opts.promptOptions,
        );
        managed.queuedPrompts.unshift(item);
        this.emitQueueUpdated(managed);
        return {
          accepted: true,
          status: "queued",
          messageId: id,
          queueId: item.id,
          position: 1,
        };
      };

      const fallbackAsNextMessage = async (
        id: string,
      ): Promise<AddToTurnResult & { readonly turn?: Promise<void> }> => {
        if (this.isSessionDisposed(managed)) {
          throw new AppError(
            "SESSION_DISPOSED",
            -32003,
            `Session "${sessionId}" is disposed`,
            { sessionId },
          );
        }
        const canStartNow = () =>
          managed.status !== "running" &&
          !managed.activePrompt &&
          !managed.contextHandoffInProgress &&
          managed.queuedPrompts.length === 0 &&
          !this.draining;
        if (canStartNow()) {
          await this.ensureSessionModel(sessionId);
          if (this.isSessionDisposed(managed)) {
            throw new AppError(
              "SESSION_DISPOSED",
              -32003,
              `Session "${sessionId}" is disposed`,
              { sessionId },
            );
          }
          if (canStartNow()) {
            const turn = this.beginPrompt(
              sessionId,
              effectiveInput,
              opts.promptOptions,
            );
            return {
              accepted: true,
              status: "started",
              messageId: id,
              turn,
            };
          }
        }
        return enqueueFront(id);
      };

      if (
        managed.contextHandoffInProgress ||
        managed.contextHandoffPending ||
        managed.runtimeCompacting
      ) {
        return enqueueFront(messageId);
      }
      if (!managed.activePrompt || managed.status !== "running") {
        return fallbackAsNextMessage(messageId);
      }
      if (managed.manualAbort || !managed.activeRuntimeTurn || !managed.runtimeSession) {
        return enqueueFront(messageId);
      }
      const runtimeSession = managed.runtimeSession;
      if (typeof runtimeSession.addToTurn !== "function") {
        throw new AppError(
          "CAPABILITY_UNSUPPORTED",
          -32004,
          `Runtime "${managed.runtimeId}" does not support adding a message to a running turn`,
          { capability: "addToTurn", runtimeId: managed.runtimeId },
        );
      }

      const removePendingEntry = (target: PendingTurnAddition): void => {
        if (!managed.pendingTurnAdditions) return;
        const idx = managed.pendingTurnAdditions.indexOf(target);
        if (idx >= 0) managed.pendingTurnAdditions.splice(idx, 1);
        if (managed.pendingTurnAdditions.length === 0) {
          managed.pendingTurnAdditions = undefined;
        }
      };

      const settleAfterTurnEnd = (
        id: string,
        turnEndedReason: PendingTurnAddition["turnEndedReason"],
      ): Promise<AddToTurnResult & { readonly turn?: Promise<void> }> => {
        if (
          turnEndedReason === "done" &&
          !managed.manualAbort &&
          !managed.contextHandoffPending &&
          !managed.contextHandoffInProgress &&
          !this.draining
        ) {
          return fallbackAsNextMessage(id);
        }
        return Promise.resolve(enqueueFront(id));
      };

      const targetTurn = managed.activePrompt;
      const entry: PendingTurnAddition = {
        id: messageId,
        messageId,
        input: effectiveInput,
        options: opts.promptOptions,
        ...(reqId ? { requestId: reqId } : {}),
        createdAt: Date.now(),
        inFlight: true,
        turn: targetTurn,
      };
      (managed.pendingTurnAdditions ??= []).push(entry);

      const runtimeInput: UserInput =
        opts.promptOptions?.runtimeText !== undefined
          ? { ...effectiveInput, text: opts.promptOptions.runtimeText }
          : effectiveInput;

      let res: import("@mira/runtime-api").RuntimeAddToTurnResult;
      try {
        res = await runtimeSession.addToTurn(runtimeInput, { messageId });
      } catch (err: unknown) {
        entry.inFlight = false;
        if (!entry.settled) {
          entry.settled = true;
          removePendingEntry(entry);
        }
        throw err;
      }
      entry.inFlight = false;

      if (res.status === "handled") {
        entry.settled = true;
        removePendingEntry(entry);
        this.persistSessionSummary(managed);
        return { accepted: true, status: "handled", messageId };
      }

      if (res.status === "not_running") {
        if (entry.settled) {
          return { accepted: true, status: "queued", messageId };
        }
        entry.settled = true;
        removePendingEntry(entry);
        if (entry.turnEndedWhileInFlight) {
          return settleAfterTurnEnd(messageId, entry.turnEndedReason);
        }
        if (managed.activePrompt === targetTurn && managed.status === "running") {
          return enqueueFront(messageId);
        }
        return fallbackAsNextMessage(messageId);
      }

      // res.status === "queued"
      entry.emitsConsumedEvent = res.emitsConsumedEvent === true;
      if (entry.settled) {
        return { accepted: true, status: "queued", messageId };
      }
      if (res.emitsConsumedEvent) {
        if (entry.turnEndedWhileInFlight) {
          entry.settled = true;
          removePendingEntry(entry);
          return settleAfterTurnEnd(messageId, entry.turnEndedReason);
        }
        entry.accepted = true;
        this.persistSessionSummary(managed);
        return { accepted: true, status: "added", messageId };
      }

      // Runtime committed the addition without a correlated `input.consumed` event.
      entry.accepted = true;
      const commitHook = managed.addToTurnCommitHook;
      if (commitHook) {
        await commitHook(entry);
      } else {
        entry.settled = true;
        removePendingEntry(entry);
        if (!this.isSessionDisposed(managed)) {
          const committedIds = (managed.committedAddToTurnIds ??= new Set());
          if (!committedIds.has(entry.messageId)) {
            committedIds.add(entry.messageId);
            if (committedIds.size > 500) {
              const oldest = committedIds.values().next().value;
              if (oldest !== undefined) committedIds.delete(oldest);
            }
            const addedPayload: SessionUserPromptPayload = {
              sessionId,
              text: entry.input.text,
              ...(entry.input.attachments
                ? { attachments: entry.input.attachments }
                : {}),
              addedToTurn: true,
              messageId: entry.messageId,
              ...(entry.options?.source ? { source: entry.options.source } : {}),
              ...(entry.options?.programmatic ? { programmatic: true } : {}),
              ...(entry.options?.display ? { display: entry.options.display } : {}),
              ...(managed.model ? { model: managed.model } : {}),
            };
            const store = this.getStore();
            if (store) {
              await store.events
                .append({
                  type: SESSION_USER_PROMPT_TOPIC,
                  streamId: sessionId,
                  payload: addedPayload,
                })
                .catch(ignoreError("events.append.addedToTurnFallback"));
            }
            this.persistSessionSummary(managed);
            this.kernel.events.emit(SESSION_USER_PROMPT_TOPIC, addedPayload);
          }
        }
      }
      return { accepted: true, status: "added", messageId };
    };

    const runPromise = execute();
    if (reqId) {
      const inFlightMap = (managed.addToTurnInFlight ??= new Map());
      const publicPromise = runPromise.then(({ turn: _turn, ...rest }) => rest);
      void publicPromise.catch(() => {});
      inFlightMap.set(reqId, publicPromise);
      try {
        const fullResult = await runPromise;
        const { turn: _turn, ...publicResult } = fullResult;
        const recent = (managed.addToTurnRecentResults ??= new Map());
        recent.set(reqId, publicResult);
        if (recent.size > 200) {
          const oldest = recent.keys().next().value;
          if (oldest !== undefined) recent.delete(oldest);
        }
        return fullResult;
      } finally {
        inFlightMap.delete(reqId);
      }
    }
    if (contentSig) {
      const sigMap = (managed.addToTurnInFlightBySig ??= new Map());
      const publicPromise = runPromise.then(({ turn: _turn, ...rest }) => rest);
      void publicPromise.catch(() => {});
      sigMap.set(contentSig, publicPromise);
      try {
        return await runPromise;
      } finally {
        sigMap.delete(contentSig);
      }
    }
    return runPromise;
  }

  async abort(
    sessionId: string,
    options?: {
      readonly cascade?: boolean;
      readonly jobs?: boolean;
      readonly wait?: boolean;
      readonly waitTimeoutMs?: number;
      /** Take the user's unsent prompts out of the queue once the turn has settled. */
      readonly takeQueue?: boolean;
      /** Who stopped the session; omit when unknown. */
      readonly interruptedBy?: SessionInterruptedBy;
      readonly cascadeTermination?: {
        readonly by?: "user" | "lead" | "watch" | "system";
        readonly trigger?: string;
        readonly value?: string | number;
        readonly reason?: string;
      };
    },
  ): Promise<{
    readonly stoppedAgentsCount: number;
    readonly stoppedJobsCount: number;
    readonly takenQueue?: readonly QueuedPromptItem[];
  }> {
    const managed = this.requireSession(sessionId);
    const activeTurn = managed.activePrompt;
    managed.pendingHandoffSettlement = undefined;
    const hadPendingRetry = this.clearRateLimitRetry(sessionId);
    const hadHandoff = Boolean(
      managed.contextHandoffPending || managed.contextHandoffInProgress,
    );
    const wasRunning =
      managed.status === "running" ||
      Boolean(managed.activePrompt) ||
      hadPendingRetry ||
      hadHandoff;
    if (wasRunning) {
      // A follow-up abort without a source must not erase who stopped the turn first.
      if (options?.interruptedBy || !managed.manualAbort) {
        managed.interruptedBy = options?.interruptedBy;
      }
      managed.manualAbort = true;
      managed.interrupted = true;
      managed.interruptReason = "user";
    }
    if (hadHandoff) {
      managed.contextHandoffAbortedByUser = true;
      this.kernel.services
        .tryGet<SessionInboxHandoffHandler>("inbox")
        ?.markUserAborted?.(sessionId);
    }
    if (
      hadPendingRetry &&
      !managed.activePrompt &&
      !managed.contextHandoffInProgress &&
      managed.status === "running"
    ) {
      managed.status = "idle";
    }
    this.clearStallState(managed);
    this.clearPendingApprovalsForSession(managed, "Session aborted");
    this.cancelPendingAsksForSession(sessionId, {
      includeSubagentAsks: options?.cascade === true,
    });

    const agents = this.kernel.services.tryGet<AgentServiceLike>("agents");
    const isSubagent = Boolean(agents?.getByChildSessionId?.(sessionId));
    const isFullStop = options?.cascade === true && options?.jobs === true;

    let treeSessionIds: Set<string> | undefined;
    if (options?.jobs === true) {
      treeSessionIds = new Set<string>([sessionId]);
      const descendants = agents?.collectDescendantAgents?.(sessionId) ?? [];
      for (const d of descendants) {
        if (d.childSessionId) {
          treeSessionIds.add(d.childSessionId);
        }
      }
      const queue: string[] = [sessionId];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const s of this.sessions.values()) {
          if (s.parentSessionId === cur && !treeSessionIds.has(s.id)) {
            treeSessionIds.add(s.id);
            queue.push(s.id);
          }
        }
      }
    }

    const inbox = isFullStop
      ? this.kernel.services.tryGet<{
          holdDelivery?(sessionId: string): () => void;
          dropPendingByFilter(
            sessionId: string,
            predicate: (item: WorkStoppedInboxFilterItem) => boolean,
          ): Promise<number>;
        }>("inbox")
      : undefined;
    const releaseInboxHold = inbox?.holdDelivery?.(sessionId);

    let stoppedAgentsCount = 0;
    const stoppedAgentIds: string[] = [];
    let stoppedJobsCount = 0;
    const stoppedJobIds: string[] = [];
    try {
      if (options?.cascade === true) {
        if (agents?.stopAll) {
          const res = await agents
            .stopAll({
              sessionId,
              ...(isFullStop ? { suppressWakeups: true } : {}),
              termination: options.cascadeTermination ?? {
                by: "user",
                trigger: "session_abort",
                reason: "会话已被中止",
              },
            })
            .catch(() => ({
              stoppedCount: 0,
              agents: [] as ReadonlyArray<{ readonly id: string }>,
            }));
          stoppedAgentsCount += res.stoppedCount;
          if (Array.isArray(res.agents)) {
            for (const a of res.agents) {
              stoppedAgentIds.push(a.id);
            }
          }
        }
      }

      if (options?.jobs === true && treeSessionIds) {
        const bashJobs =
          this.kernel.services.tryGet<BashJobManagerLike>("bashJobs") ??
          this.kernel.services.tryGet<BashJobManagerLike>("bash.jobs");
        if (bashJobs?.killJobsInSessions) {
          const jobRes = bashJobs.killJobsInSessions(treeSessionIds, {
            includeServices: false,
          });
          stoppedJobsCount = jobRes.stoppedJobs.length;
          for (const job of jobRes.stoppedJobs) {
            stoppedJobIds.push(job.id);
          }
        }
      }

      if (isFullStop) {
        await finalizeStoppedWork({
          sessionId,
          scope: isSubagent ? "targets" : "all",
          stoppedAgentIds,
          stoppedJobIds,
          inbox,
          emitEvent: (topic, payload) => this.kernel.events.emit(topic, payload),
        });
      }
    } finally {
      releaseInboxHold?.();
    }

    this.refreshActivity(managed, Date.now(), true);
    await this.persistSessionSummaryAsync(managed);
    await managed.runtimeSession?.abort();
    if (options?.wait === true && activeTurn) {
      const waitTimeoutMs = Math.max(50, options.waitTimeoutMs ?? 5_000);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          activeTurn.catch(() => undefined),
          new Promise<void>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`Session "${sessionId}" did not stop within ${waitTimeoutMs}ms`));
            }, waitTimeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (managed.activePrompt === activeTurn || managed.status === "running") {
        throw new Error(`Session "${sessionId}" is still running after abort`);
      }
    }
    if (options?.takeQueue !== true) {
      return { stoppedAgentsCount, stoppedJobsCount };
    }
    // Messages added to the turn but not yet read return to the queue only when it settles.
    if (activeTurn) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        activeTurn.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2_000);
        }),
      ]);
      clearTimeout(timer);
    }
    return {
      stoppedAgentsCount,
      stoppedJobsCount,
      takenQueue: this.takeQueuedUserPrompts(managed),
    };
  }

  /** Stops the session's own turn, or the automatic retry it waits for, and lets it settle. */
  private async stopOwnTurn(managed: ManagedSession): Promise<void> {
    const active = managed.activePrompt;
    if (
      !active &&
      managed.status !== "running" &&
      !this.rateLimitRetryTimers.has(managed.id)
    ) {
      return;
    }
    try {
      await this.abort(managed.id);
    } catch (err: unknown) {
      logIgnoredError("stopOwnTurn.abort", err);
    }
    await active?.catch(ignoreError("stopOwnTurn.awaitActiveTurn"));
  }

  /**
   * Resumes an interrupted, stalled, or idle session with a continuation turn (E2).
   * Returns immediately with `skipped: true` when there is nothing to continue
   * (unless `force` or an explicit `prompt` is provided).
   */
  async continueSession(
    sessionId: string,
    options?: {
      readonly prompt?: string;
      readonly promptSuffix?: string;
      readonly wait?: boolean;
      readonly force?: boolean;
      readonly waitTimeoutMs?: number;
      /** Marks the continuation as a folded system notice (e.g. restart recovery). */
      readonly noticeKind?: SystemNoticeKind;
    },
  ): Promise<{
    readonly ok: true;
    readonly sessionId: string;
    readonly turn: Promise<void>;
    readonly skipped?: boolean;
    readonly reason?: "nothing_to_continue";
    readonly timedOut?: boolean;
    readonly error?: string;
  }> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    this.assertNotIncompleteAgentChild(managed);
    if (managed.metadata?.role === "secretary" && this.isSecretaryDisabled()) {
      throw new AppError(
        "SECRETARY_DISABLED",
        -32054,
        "Secretary plugin is disabled. Enable the secretary plugin to continue.",
      );
    }
    if (managed.contextHandoffInProgress) {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${sessionId}" is performing a context handoff`,
        { sessionId },
      );
    }

    const explicitPrompt =
      options?.prompt && options.prompt.trim().length > 0
        ? options.prompt.trim()
        : undefined;
    const userShellSvc =
      this.kernel.services.tryGet<UserShellService>(USER_SHELL_SERVICE_NAME);
    const hasPendingUserShell =
      userShellSvc && userShellSvc.hasPendingContextRunsOrUnhydrated(sessionId)
        ? (await userShellSvc.peekPendingContextRuns(sessionId)).length > 0
        : false;
    const hasContinuableState =
      managed.interrupted === true ||
      managed.isStalled === true ||
      managed.status === "error" ||
      managed.outcome?.state === "needs_user" ||
      managed.outcome?.state === "blocked" ||
      hasPendingUserShell;

    if (
      !explicitPrompt &&
      !options?.force &&
      managed.status === "idle" &&
      !hasContinuableState
    ) {
      return {
        ok: true,
        sessionId,
        skipped: true,
        reason: "nothing_to_continue",
        turn: Promise.resolve(),
      };
    }

    // If currently stalled while still marked running, abort the stalled turn first before continuing.
    if (managed.status === "running" && managed.isStalled) {
      this.supersedePendingAsks(sessionId);
      const active = managed.activePrompt;
      try {
        await managed.runtimeSession?.abort();
      } catch (err: unknown) {
        logIgnoredError("continue.abortStalled", err);
      }
      await active?.catch(ignoreError("continue.awaitStalledTurn"));
    }
    await this.ensureSessionModel(sessionId);
    const baseText = explicitPrompt ?? this.resolveContinuePrompt(managed);
    const suffix = options?.promptSuffix?.trim();
    const text = suffix ? `${baseText}\n\n${suffix}` : baseText;
    const turn = this.beginPrompt(
      sessionId,
      { text },
      options?.noticeKind
        ? { source: "system", noticeKind: options.noticeKind }
        : undefined,
    );
    if (managed.parentSessionId) {
      const agentSvc = this.kernel.services.tryGet<{
        trackExternalTurn?(
          childSessionId: string,
          turnPromise: Promise<void>,
          options?: { readonly reason?: string; readonly allowFailed?: boolean },
        ): boolean;
      }>("agents");
      agentSvc?.trackExternalTurn?.(sessionId, turn, {
        reason: "Continuing turn",
        allowFailed: true,
      });
    }
    if (options?.wait) {
      const waitTimeoutMs =
        options.waitTimeoutMs !== undefined && options.waitTimeoutMs > 0
          ? options.waitTimeoutMs
          : DEFAULT_CONTINUE_WAIT_TIMEOUT_MS;
      const waitOutcome = await this.awaitTurnTerminalWithTimeout(
        sessionId,
        turn,
        waitTimeoutMs,
      );
      return {
        ok: true,
        sessionId,
        turn,
        ...(waitOutcome.timedOut ? { timedOut: true } : {}),
        ...(waitOutcome.error ? { error: waitOutcome.error } : {}),
      };
    }
    return { ok: true, sessionId, turn };
  }

  private resolveContinuePrompt(managed: ManagedSession): string {
    const detail = this.kernel.services
      .tryGet<PromptTemplateRegistry>("prompts.registry")
      ?.show("session.continue", managed.cwd);
    if (detail?.customized && detail.content.trim().length > 0) {
      return detail.content.trim();
    }
    return createScopedTranslator(
      SESSION_LOCALE_CATALOGS,
      this.getConfigStore()?.read().language,
    )("continuePrompt");
  }

  private awaitTurnTerminalWithTimeout(
    sessionId: string,
    turn: Promise<void>,
    timeoutMs: number,
  ): Promise<{ readonly timedOut?: boolean; readonly error?: string }> {
    return new Promise((resolve) => {
      let settled = false;
      let lastTurnEndErr: { readonly error?: string } = {};
      const finish = (res: { readonly timedOut?: boolean; readonly error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubEvent();
        unsubUpdated();
        resolve(res);
      };

      const timer = setTimeout(() => {
        finish({
          timedOut: true,
          error: `Timed out after ${timeoutMs}ms waiting for continuation turn`,
        });
      }, timeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }

      const unsubEvent = this.kernel.events.on<SessionRuntimeEventPayload>(
        SESSION_EVENT_TOPIC,
        (payload) => {
          if (payload?.sessionId !== sessionId) return;
          if (payload.event?.type === "turn.end") {
            const turnEndErr =
              payload.event.reason === "error"
                ? { error: payload.event.error ?? "Turn ended with error" }
                : {};
            lastTurnEndErr = turnEndErr;
            // Allow beginPrompt's post-loop cleanup & finally block to mark status idle first.
            const graceTimer = setTimeout(() => {
              finish(turnEndErr);
            }, 50);
            if (typeof graceTimer.unref === "function") {
              graceTimer.unref();
            }
          }
        },
      );

      const unsubUpdated = this.kernel.events.on<SessionSummary>(
        SESSION_UPDATED_TOPIC,
        (summary) => {
          if (summary?.id !== sessionId) return;
          if (
            summary.status === "idle" ||
            summary.status === "error" ||
            summary.status === "disposed"
          ) {
            const res =
              summary.status === "error"
                ? { error: summary.lastError ?? "Session ended in error state" }
                : {};
            queueMicrotask(() => finish(res));
          }
        },
      );

      void turn.then(
        () => finish(lastTurnEndErr),
        (err: unknown) =>
          finish({ error: err instanceof Error ? err.message : String(err) }),
      );
    });
  }

  /** Latest observed context occupancy; undefined when the session never reported usage. */
  async getContextUsage(
    sessionId: string,
  ): Promise<{ readonly usedTokens: number; readonly windowTokens: number } | undefined> {
    const managed = this.requireSession(sessionId);
    let usedTokens = managed.lastObservedContextTokens;
    if (usedTokens === undefined) {
      // The in-memory value is lost on restart; the event log still has it.
      const [latest] =
        (await this.getStore()?.events.read<SessionRuntimeEventPayload>({
          streamId: managed.id,
          type: SESSION_EVENT_TOPIC,
          eventKinds: ["usage", "compaction.end"],
          order: "desc",
          limit: 1,
        })) ?? [];
      const event = latest?.payload.event;
      if (event?.type === "usage" && event.tokens) {
        usedTokens = resolveContextTokens(event.tokens);
      } else if (event?.type === "compaction.end") {
        usedTokens = event.tokensAfter;
      }
    }
    if (!usedTokens) return undefined;
    return { usedTokens, windowTokens: await this.resolveSessionContextWindow(managed) };
  }

  private async resolveSessionContextWindow(
    managed: ManagedSession,
  ): Promise<number> {
    const FALLBACK_CONTEXT_WINDOW = 128_000;
    const model = managed.model;
    const key = model
      ? `${model.provider}/${model.id}`
      : `default:${managed.cwd ?? ""}`;
    const now = Date.now();
    const cached = this.contextWindowCache.get(key);
    if (cached && now - cached.at < 30_000) {
      return cached.value;
    }
    const setContextWindowCache = (value: number): number => {
      if (this.contextWindowCache.has(key)) {
        this.contextWindowCache.delete(key);
      } else if (this.contextWindowCache.size >= 256) {
        const oldest = this.contextWindowCache.keys().next().value;
        if (oldest !== undefined) this.contextWindowCache.delete(oldest);
      }
      this.contextWindowCache.set(key, { at: now, value });
      return value;
    };
    try {
      const modelSvc = this.getModelService();
      if (model && modelSvc?.listModels) {
        const models = await modelSvc.listModels({ provider: model.provider });
        const matched = models.find(
          (m) => m.id === model.id && m.provider === model.provider,
        );
        if (matched?.contextWindow && matched.contextWindow > 0) {
          return setContextWindowCache(matched.contextWindow);
        }
      }
      if (modelSvc?.getTiers) {
        const tiers = await modelSvc.getTiers(managed.cwd);
        const defaultTier = tiers.find((t) => t.tier === "default");
        if (defaultTier?.model?.contextWindow && defaultTier.model.contextWindow > 0) {
          return setContextWindowCache(defaultTier.model.contextWindow);
        }
      }
    } catch {
      // Fall back to default window below.
    }
    return setContextWindowCache(FALLBACK_CONTEXT_WINDOW);
  }

  private async emitShakenEvent(
    sessionId: string,
    payload: SessionShakenEventPayload,
  ): Promise<void> {
    const store = this.getStore();
    if (store) {
      await store.events
        .append({
          type: SESSION_SHAKEN_TOPIC,
          streamId: sessionId,
          payload,
        })
        .catch(ignoreError("events.append.shaken"));
    }
    this.kernel.events.emit(SESSION_SHAKEN_TOPIC, payload);
  }

  /**
   * Marks a session as active and persists its summary when a user manually
   * runs a shell command before (or between) chat turns.
   */
  recordUserShellActivity(sessionId: string, command: string): void {
    const managed = this.lookupManagedSession(sessionId);
    if (!managed || managed.status === "disposed") {
      return;
    }
    const now = Date.now();
    managed.hasActivity = true;
    managed.lastActiveAt = Math.max(managed.lastActiveAt ?? 0, now);
    if (!managed.title) {
      const firstLine = command.split("\n")[0]?.trim() ?? command.trim();
      if (firstLine) {
        managed.title = `$ ${firstLine}`.slice(0, 64);
        managed.customTitle = false;
        managed.provisionalTitle = true;
      }
    }
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
  }

  /**
   * Losslessly trims bulky older tool results or images out of model context
   * without calling an LLM (E4). Only available when runtime declares `contextShake`.
   */
  async shakeSession(
    sessionId: string,
    options?: {
      readonly target?: SessionShakeTarget;
      readonly automatic?: boolean;
      readonly stillAboveThreshold?: boolean;
      readonly nextMethod?: string;
      readonly emitEvent?: boolean;
    },
  ): Promise<{
    readonly ok: true;
    readonly sessionId: string;
    readonly target: SessionShakeTarget;
    readonly shakenCount: number;
    readonly freedChars: number;
    readonly freedTokens: number;
    readonly tokensBefore?: number;
    readonly tokensAfter?: number;
    readonly automatic?: boolean;
    readonly stillAboveThreshold?: boolean;
    readonly nextMethod?: string;
  }> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    if (managed.contextHandoffInProgress) {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${sessionId}" is performing a context handoff`,
        { sessionId },
      );
    }
    // Shake only appends context edits outside the protected recent turns, so
    // it is safe mid-turn (same as OMP) and must not touch a pending rate-limit retry.
    const caps = this.getRuntimeCapabilities(managed.runtimeId);
    if (!caps.contextShake) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        `Runtime "${managed.runtimeId}" does not support context shake`,
        { capability: "contextShake", runtimeId: managed.runtimeId },
      );
    }
    const runtimeSession = await this.ensureLiveRuntimeSession(managed);
    if (typeof runtimeSession.shake !== "function") {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        `Runtime "${managed.runtimeId}" does not implement session.shake`,
        { capability: "contextShake", runtimeId: managed.runtimeId },
      );
    }
    const compCfg = this.getCompactionConfig(managed.cwd);
    const target: SessionShakeTarget =
      options?.target === "images" ? "images" : "all";
    const privacy = this.kernel.services.tryGet<OutboundPrivacyFilter>("privacy");
    const providerId = managed.model?.provider?.trim() ?? "";
    const modelId = managed.model?.id?.trim() ?? "";
    const baseUrl = providerId
      ? await this.resolveProviderBaseUrl(providerId)
      : undefined;
    const spillOriginal = async (
      input: SessionShakeSpillInput,
    ): Promise<string | undefined> => {
      let textToStore = input.text;
      if (privacy) {
        let pass: OutboundPrivacyPass | undefined;
        try {
          pass = privacy.begin({
            providerId: providerId || "unknown",
            modelId: modelId || "unknown",
            ...(baseUrl ? { baseUrl } : {}),
            ...(managed.cwd ? { cwd: managed.cwd } : {}),
            sessionId,
          });
        } catch {
          // Privacy policy refused -> never write plaintext to disk.
          return undefined;
        }
        if (pass) {
          try {
            const masked = await pass.mask([{ text: textToStore }]);
            if (!Array.isArray(masked) || typeof masked[0] !== "string") {
              return undefined;
            }
            textToStore = masked[0];
          } catch {
            // Privacy masking failed -> fail closed, never spill plaintext.
            return undefined;
          }
        }
      }
      try {
        const rec = defaultOutputSpillStore.registerSpill({
          label: `shaken ${input.toolName} output`,
          text: textToStore,
          sessionId,
        });
        return `proc://spill/${path.basename(rec.filePath)}`;
      } catch {
        return undefined;
      }
    };
    const res = await runtimeSession.shake({
      target,
      minResultChars: compCfg.shake.minResultChars,
      keepRecentTurns: compCfg.shake.keepRecentTurns,
      spillOriginal,
    });
    if (res.shakenCount > 0 && res.target === "all") {
      defaultSessionFileLedger.invalidateSession(sessionId);
    }
    const shakenPayload: SessionShakenEventPayload = {
      sessionId,
      target: res.target,
      shakenCount: res.shakenCount,
      freedChars: res.freedChars,
      freedTokens: res.freedTokens,
      ...(res.tokensBefore !== undefined ? { tokensBefore: res.tokensBefore } : {}),
      ...(res.tokensAfter !== undefined ? { tokensAfter: res.tokensAfter } : {}),
      ...(options?.automatic ? { automatic: true } : {}),
      ...(options?.stillAboveThreshold ? { stillAboveThreshold: true } : {}),
      ...(options?.nextMethod ? { nextMethod: options.nextMethod } : {}),
    };
    if (options?.emitEvent !== false) {
      await this.emitShakenEvent(sessionId, shakenPayload);
    }
    return {
      ok: true,
      ...shakenPayload,
    };
  }

  /**
   * When a session switched models, the next turn is sent with the new
   * model's context window. Before sending, compact once if the last observed context
   * occupancy is at or above `compaction.thresholdPercent` (and compaction is enabled).
   * The flag is cleared even when no compaction runs, and a failed compaction never
   * blocks the turn.
   */
  /**
   * Turn-boundary automatic compaction: runs synchronously before the session
   * transitions to `idle` and drains queued prompts / inbox turns, so compaction never
   * races with `SESSION_BUSY`. Includes turn-based cooldown and exponential failure
   * backoff to prevent compaction loops when context remains near or above threshold.
   */
  private async maybeAutoCompactAtTurnBoundary(
    managed: ManagedSession,
    observedContextTokens: number,
    completedTurnIdx: number,
  ): Promise<void> {
    const compCfg = this.getCompactionConfig(managed.cwd);
    if (!compCfg.enabled || observedContextTokens <= 0) return;
    if (
      managed.autoCompactBackoffUntilTurn !== undefined &&
      completedTurnIdx < managed.autoCompactBackoffUntilTurn
    ) {
      return;
    }
    const ctxWindow = await this.resolveSessionContextWindow(managed);
    if (ctxWindow <= 0) return;
    const usagePercent = (observedContextTokens / ctxWindow) * 100;
    if (usagePercent < compCfg.thresholdPercent) return;

    // Cooldown against back-to-back auto-compactions when context hovers near threshold.
    const AUTO_SHAKE_COOLDOWN_TURNS = 4;
    const shakeHardCeilingPercent = Math.min(93, compCfg.thresholdPercent + 6);
    if (
      compCfg.methodOrder[0] === "shake" &&
      managed.lastAutoShakeTurnIndex !== undefined &&
      completedTurnIdx - managed.lastAutoShakeTurnIndex < AUTO_SHAKE_COOLDOWN_TURNS &&
      usagePercent < shakeHardCeilingPercent
    ) {
      return;
    }
    const AUTO_COMPACT_COOLDOWN_TURNS = 3;
    const compactHardCeilingPercent = Math.min(93, compCfg.thresholdPercent + 15);
    if (
      managed.lastAutoCompactTurnIndex !== undefined &&
      completedTurnIdx - managed.lastAutoCompactTurnIndex <
        AUTO_COMPACT_COOLDOWN_TURNS &&
      usagePercent < compactHardCeilingPercent
    ) {
      return;
    }

    try {
      const res = await this.compactSessionByOrder(managed.id, undefined, {
        automatic: true,
        contextTokens: observedContextTokens,
        contextWindow: ctxWindow,
        thresholdPercent: compCfg.thresholdPercent,
        allowDuringActiveTurn: true,
      });
      managed.autoCompactConsecutiveFailures = 0;
      managed.autoCompactBackoffUntilTurn = undefined;
      managed.lastAutoCompactTurnIndex = completedTurnIdx;
      this.recordCompactionObservation(managed, observedContextTokens, res);
      if (res.ok && res.method === "shake" && !res.cascadedFromShake) {
        managed.lastAutoShakeTurnIndex = completedTurnIdx;
      }
    } catch (err: unknown) {
      const failures = (managed.autoCompactConsecutiveFailures ?? 0) + 1;
      managed.autoCompactConsecutiveFailures = failures;
      const backoffTurns = Math.min(8, 2 ** (failures - 1));
      managed.autoCompactBackoffUntilTurn = completedTurnIdx + backoffTurns;
      logIgnoredError("autoCompactByOrder", err);
    }
  }

  private async maybeCompactAfterModelSwitchBeforeSend(
    managed: ManagedSession,
  ): Promise<void> {
    if (!managed.pendingModelSwitchCompaction) return;
    managed.pendingModelSwitchCompaction = false;
    const compCfg = this.getCompactionConfig(managed.cwd);
    if (!compCfg.enabled) return;
    const observed = managed.lastObservedContextTokens ?? 0;
    if (observed <= 0) return;
    const contextWindow = await this.resolveSessionContextWindow(managed);
    if (contextWindow <= 0) return;
    const usagePercent = (observed / contextWindow) * 100;
    if (usagePercent < compCfg.thresholdPercent) return;
    try {
      const res = await this.compactSessionByOrder(managed.id, undefined, {
        automatic: true,
        contextTokens: observed,
        contextWindow,
        thresholdPercent: compCfg.thresholdPercent,
        allowDuringActiveTurn: true,
      });
      this.recordCompactionObservation(managed, observed, res);
    } catch (err: unknown) {
      logIgnoredError("modelSwitchCompaction", err);
    }
  }

  private recordCompactionObservation(
    managed: ManagedSession,
    previousTokens: number | undefined,
    result: {
      readonly method?: string;
      readonly tokensAfter?: number;
      readonly freedTokens?: number;
    },
  ): void {
    if (typeof result.tokensAfter === "number") {
      managed.lastObservedContextTokens = result.tokensAfter;
    } else if (result.method === "handoff") {
      managed.lastObservedContextTokens = undefined;
    } else if (
      typeof result.freedTokens === "number" &&
      previousTokens !== undefined
    ) {
      managed.lastObservedContextTokens = Math.max(
        0,
        previousTokens - result.freedTokens,
      );
    }
  }

  /**
   * Attempts compaction according to `compaction.methodOrder` (default:
   * `["shake", "remote", "handoff", "soft"]`) (E4).
   *
   * When triggered automatically with context window metadata, a `shake` pass
   * that reclaims tokens but leaves context still at or above threshold emits
   * a warning/event and cascades to the next preferred compaction method.
   */
  async compactSessionByOrder(
    sessionId: string,
    instructions?: string,
    options?: {
      readonly automatic?: boolean;
      readonly contextTokens?: number;
      readonly contextWindow?: number;
      readonly thresholdPercent?: number;
      /** Overrides `compaction.methodOrder` for this call (e.g. `["handoff"]`). */
      readonly methods?: readonly ("remote" | "handoff" | "shake" | "soft")[];
      /** Internal: pre-send compaction runs while the new turn is already marked running. */
      readonly allowDuringActiveTurn?: boolean;
    },
  ): Promise<{
    readonly ok: true;
    readonly sessionId: string;
    readonly method: string;
    readonly summary?: string;
    readonly tokensBefore?: number;
    readonly tokensAfter?: number;
    readonly freedChars?: number;
    readonly freedTokens?: number;
    readonly shakenFreedTokens?: number;
    readonly cascadedFromShake?: boolean;
  }> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    if (options?.allowDuringActiveTurn !== true) {
      if (this.rateLimitRetryTimers.has(sessionId)) {
        this.clearRateLimitRetry(sessionId);
        if (
          !managed.activePrompt &&
          !managed.contextHandoffInProgress &&
          managed.status === "running"
        ) {
          managed.status = "idle";
        }
      }
      if (
        managed.status === "running" ||
        managed.activePrompt ||
        managed.contextHandoffInProgress
      ) {
        throw new AppError(
          "SESSION_BUSY",
          -32002,
          `Session "${sessionId}" already has an active turn`,
          { sessionId },
        );
      }
    }
    const baseCompCfg = this.getCompactionConfig(managed.cwd);
    const compCfg = options?.methods?.length
      ? { ...baseCompCfg, methodOrder: options.methods }
      : baseCompCfg;
    const caps = this.getRuntimeCapabilities(managed.runtimeId);
    const automatic = options?.automatic === true;
    const contextTokens = options?.contextTokens ?? 0;
    const contextWindow =
      options?.contextWindow && options.contextWindow > 0
        ? options.contextWindow
        : automatic
          ? await this.resolveSessionContextWindow(managed)
          : 0;
    const thresholdPercent =
      options?.thresholdPercent ?? compCfg.thresholdPercent;
    const thresholdTokens =
      automatic && contextWindow > 0
        ? Math.round((contextWindow * thresholdPercent) / 100)
        : 0;

    let lastError: unknown;
    let shakenAttempted = false;
    let shakenFreedTokens = 0;
    let cascadedFromShake = false;

    const findNextMethodAfter = (idx: number): string | undefined => {
      for (let j = idx + 1; j < compCfg.methodOrder.length; j++) {
        const candidate = compCfg.methodOrder[j]!;
        if (candidate === "shake" && (!caps.contextShake || shakenAttempted)) {
          continue;
        }
        return candidate;
      }
      return undefined;
    };

    for (let i = 0; i < compCfg.methodOrder.length; i++) {
      const method = compCfg.methodOrder[i]!;

      if (method === "shake") {
        if (!caps.contextShake || shakenAttempted) continue;
        shakenAttempted = true;
        try {
          const res = await this.shakeSession(sessionId, {
            target: "all",
            automatic,
            emitEvent: false,
          });
          shakenFreedTokens += res.freedTokens;
          const estimatedAfter =
            contextTokens > 0
              ? Math.max(0, contextTokens - res.freedTokens)
              : (res.tokensAfter ?? 0);
          const stillAbove =
            thresholdTokens > 0 && estimatedAfter >= thresholdTokens;
          const nextMethod = stillAbove ? findNextMethodAfter(i) : undefined;

          if (res.shakenCount > 0 || res.freedTokens > 0) {
            await this.emitShakenEvent(sessionId, {
              sessionId,
              target: res.target,
              shakenCount: res.shakenCount,
              freedChars: res.freedChars,
              freedTokens: res.freedTokens,
              ...(res.tokensBefore !== undefined
                ? { tokensBefore: res.tokensBefore }
                : {}),
              ...(res.tokensAfter !== undefined
                ? { tokensAfter: res.tokensAfter }
                : {}),
              ...(automatic ? { automatic: true } : {}),
              ...(stillAbove && nextMethod
                ? { stillAboveThreshold: true, nextMethod }
                : {}),
            });
          }

          if ((res.shakenCount > 0 || res.freedTokens > 0) && (!stillAbove || !nextMethod)) {
            return {
              ok: true,
              sessionId,
              method: "shake",
              freedChars: res.freedChars,
              freedTokens: res.freedTokens,
              ...(res.tokensBefore !== undefined
                ? { tokensBefore: res.tokensBefore }
                : {}),
              ...(res.tokensAfter !== undefined
                ? { tokensAfter: res.tokensAfter }
                : {}),
            };
          }

          if (stillAbove && nextMethod) {
            cascadedFromShake = true;
            if (res.freedTokens > 0) {
              console.warn(
                `[session-service] Auto-shake reclaimed ~${res.freedTokens} tokens for session "${sessionId}" but context (~${estimatedAfter}/${contextWindow} tokens) is still above ${thresholdPercent}% threshold; trying next preferred compaction method "${nextMethod}".`,
              );
            }
          }
        } catch (err: unknown) {
          lastError = err;
        }
        continue;
      }

      if (method === "handoff") {
        try {
          if (this.isSessionDisposed(managed)) {
            throw new AppError(
              "SESSION_DISPOSED",
              -32003,
              `Session "${sessionId}" is disposed`,
              { sessionId },
            );
          }
          if (
            managed.contextHandoffAbortedByUser ||
            (managed.contextHandoffInProgress && managed.manualAbort)
          ) {
            throw new Error("Context handoff aborted by user");
          }
          const store = this.getStore();
          const events = store
            ? await store.events.read({ streamId: sessionId })
            : [];
          const turns = extractSessionTurns(events);
          let summary =
            buildExtractiveRecap({
              title: managed.title,
              turns,
              outcome: managed.outcome,
            }) ?? "";
          let emittedCompactedEvent = false;
          if (typeof managed.runtimeSession?.compact === "function") {
            try {
              const compacted = await this.compactSession(
                sessionId,
                instructions
                  ? `Create a concise handoff summary for a fresh context window: ${instructions}`
                  : "Create a concise handoff summary of goals, key decisions, modified files, and next steps for a fresh context window.",
                {
                  automatic,
                  allowDuringActiveTurn: options?.allowDuringActiveTurn === true,
                },
              );
              emittedCompactedEvent = true;
              if (compacted.summary) {
                summary = compacted.summary;
              }
            } catch (compactErr: unknown) {
              if (
                compactErr instanceof AppError &&
                (compactErr.code === "SESSION_BUSY" ||
                  compactErr.code === "SESSION_DISPOSED")
              ) {
                throw compactErr;
              }
              if (
                this.isSessionDisposed(managed) ||
                managed.contextHandoffAbortedByUser ||
                (managed.contextHandoffInProgress && managed.manualAbort)
              ) {
                throw compactErr;
              }
              // Fall back to extractive handoff summary
            }
          }
          if (this.isSessionDisposed(managed)) {
            throw new AppError(
              "SESSION_DISPOSED",
              -32003,
              `Session "${sessionId}" is disposed`,
              { sessionId },
            );
          }
          if (
            managed.contextHandoffAbortedByUser ||
            (managed.contextHandoffInProgress && managed.manualAbort)
          ) {
            throw new Error("Context handoff aborted by user");
          }
          if (!summary.trim()) {
            continue;
          }
          // Hard invariant: never dispose a runtime that is actively streaming a turn,
          // regardless of which path invoked handoff (automatic, manual, or pre-send).
          const activeTurnConflict =
            managed.activeRuntimeTurn === true ||
            (options?.allowDuringActiveTurn !== true &&
              (managed.activePrompt !== undefined || managed.status === "running"));
          if (activeTurnConflict) {
            throw new AppError(
              "SESSION_BUSY",
              -32002,
              `Cannot dispose runtime for handoff while session "${sessionId}" has an active turn`,
              { sessionId },
            );
          }
          if (managed.runtimeSession) {
            await managed.runtimeSession.dispose().catch(ignoreError("handoff.dispose"));
            managed.runtimeSession = undefined;
            managed.mcpBridgeDisposer?.();
            managed.mcpBridgeDisposer = undefined;
            managed.mcpBridgeSession = undefined;
          }
          // Fresh context window: the next turn starts a new runtime session
          // carrying only the handoff summary instead of resuming full history.
          managed.freshRuntimeOnNextStart = true;
          managed.pendingPrefixSnapshotRefresh = "handoff";
          managed.prefixKnownState = undefined;
          await this.ensureSystemPromptLoaded(managed);
          const handoffBlock = `${CONTEXT_HANDOFF_HEADING}\n\n${summary.trim()}`;
          const basePrompt = managed.systemPrompt
            ? managed.systemPrompt.split(`\n\n${CONTEXT_HANDOFF_HEADING}`)[0]!
            : this.getDefaultSystemPrompt();
          managed.systemPrompt =
            basePrompt && !basePrompt.startsWith(CONTEXT_HANDOFF_HEADING)
              ? `${basePrompt}\n\n${handoffBlock}`
              : handoffBlock;
          managed.systemPromptBlobKey = undefined;
          this.persistSessionSummary(managed);
          if (!emittedCompactedEvent) {
            const compactedPayload: SessionCompactedEventPayload = {
              sessionId,
              automatic,
              summary: summary.trim(),
              ...(contextTokens > 0 ? { tokensBefore: contextTokens } : {}),
            };
            if (store) {
              await store.events
                .append({
                  type: SESSION_COMPACTED_TOPIC,
                  streamId: sessionId,
                  payload: compactedPayload,
                })
                .catch(ignoreError("events.append.compacted"));
            }
            this.kernel.events.emit(SESSION_COMPACTED_TOPIC, compactedPayload);
          }
          return {
            ok: true,
            sessionId,
            method: "handoff",
            summary: summary.trim(),
            ...(shakenFreedTokens > 0 ? { shakenFreedTokens } : {}),
            ...(cascadedFromShake ? { cascadedFromShake: true } : {}),
          };
        } catch (err: unknown) {
          if (
            err instanceof AppError &&
            (err.code === "SESSION_BUSY" || err.code === "SESSION_DISPOSED")
          ) {
            throw err;
          }
          if (
            managed.contextHandoffAbortedByUser ||
            (managed.contextHandoffInProgress && managed.manualAbort)
          ) {
            throw err;
          }
          lastError = err;
          continue;
        }
      }

      if (method === "soft" && !shakenAttempted && caps.contextShake) {
        shakenAttempted = true;
        try {
          const res = await this.shakeSession(sessionId, {
            target: "all",
            automatic,
            emitEvent: false,
          });
          shakenFreedTokens += res.freedTokens;
          const estimatedAfter =
            contextTokens > 0
              ? Math.max(0, contextTokens - res.freedTokens)
              : (res.tokensAfter ?? 0);
          const stillAbove =
            thresholdTokens > 0 && estimatedAfter >= thresholdTokens;

          if (res.shakenCount > 0 || res.freedTokens > 0) {
            await this.emitShakenEvent(sessionId, {
              sessionId,
              target: res.target,
              shakenCount: res.shakenCount,
              freedChars: res.freedChars,
              freedTokens: res.freedTokens,
              ...(res.tokensBefore !== undefined
                ? { tokensBefore: res.tokensBefore }
                : {}),
              ...(res.tokensAfter !== undefined
                ? { tokensAfter: res.tokensAfter }
                : {}),
              ...(automatic ? { automatic: true } : {}),
              ...(stillAbove
                ? { stillAboveThreshold: true, nextMethod: "soft" }
                : {}),
            });
          }

          if ((res.shakenCount > 0 || res.freedTokens > 0) && !stillAbove) {
            return {
              ok: true,
              sessionId,
              method: "soft",
              freedChars: res.freedChars,
              freedTokens: res.freedTokens,
              ...(res.tokensBefore !== undefined
                ? { tokensBefore: res.tokensBefore }
                : {}),
              ...(res.tokensAfter !== undefined
                ? { tokensAfter: res.tokensAfter }
                : {}),
            };
          }
          if (stillAbove) {
            cascadedFromShake = true;
          }
        } catch (err: unknown) {
          lastError = err;
        }
      }

      // "remote" (and "soft" fallback) delegate to runtime native compaction
      try {
        const softNote =
          method === "soft"
            ? instructions
              ? `${instructions}\n(Keep recent turns intact; trim older tool outputs first.)`
              : "Keep recent turns intact; trim older tool outputs first."
            : instructions;
        const res = await this.compactSession(sessionId, softNote, {
          automatic,
          allowDuringActiveTurn: options?.allowDuringActiveTurn === true,
        });
        return {
          ok: true,
          sessionId,
          method,
          ...(res.summary ? { summary: res.summary } : {}),
          ...(res.tokensBefore !== undefined
            ? { tokensBefore: res.tokensBefore }
            : {}),
          ...(res.tokensAfter !== undefined
            ? { tokensAfter: res.tokensAfter }
            : {}),
          ...(shakenFreedTokens > 0 ? { shakenFreedTokens } : {}),
          ...(cascadedFromShake ? { cascadedFromShake: true } : {}),
        };
      } catch (err: unknown) {
        lastError = err;
      }
    }

    if (lastError instanceof Error) {
      throw lastError;
    }
    throw new AppError(
      "CAPABILITY_UNSUPPORTED",
      -32004,
      `No compaction method succeeded for session "${sessionId}"`,
      { sessionId },
    );
  }

  private claimContextHandoffPhase(managed: ManagedSession): boolean {
    if (managed.contextHandoffInProgress) {
      return true;
    }
    if (
      managed.status === "disposed" ||
      managed.archived ||
      !this.sessions.has(managed.id)
    ) {
      return false;
    }
    let release!: () => void;
    const inProgress = new Promise<void>((resolve) => {
      release = resolve;
    });
    managed.contextHandoffInProgress = inProgress;
    managed.contextHandoffRelease = release;
    managed.contextHandoffAbortedByUser = false;
    managed.manualAbort = false;
    managed.status = "running";
    managed.lastError = undefined;
    this.clearStallState(managed);
    const now = Date.now();
    managed.lastActiveAt = Math.max(managed.lastActiveAt ?? 0, now);
    this.refreshActivity(managed, now, true);
    this.persistSessionSummary(managed);
    this.emitActivityChanged(managed.id);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    return true;
  }

  private releaseContextHandoffPhase(
    managed: ManagedSession,
    options?: {
      readonly nextStatus?: SessionStatus;
      readonly emitUpdate?: boolean;
    },
  ): void {
    const release = managed.contextHandoffRelease;
    managed.contextHandoffInProgress = undefined;
    managed.contextHandoffRelease = undefined;
    if (
      managed.status !== "disposed" &&
      !managed.activePrompt &&
      managed.status === "running"
    ) {
      managed.status = options?.nextStatus ?? "idle";
    }
    if (options?.emitUpdate && managed.status !== "disposed") {
      const pendingSettlement = managed.pendingHandoffSettlement;
      if (pendingSettlement) {
        managed.pendingHandoffSettlement = undefined;
        if (
          managed.status === "idle" &&
          !managed.activePrompt &&
          !managed.archived &&
          this.sessions.has(managed.id) &&
          !managed.contextHandoffAbortedByUser &&
          !managed.manualAbort
        ) {
          const { missingOutcomeTurn } = pendingSettlement;
          if (missingOutcomeTurn && this.shouldRemindOutcome(managed, missingOutcomeTurn)) {
            release?.();
            this.sendOutcomeReminder(managed, missingOutcomeTurn);
            return;
          }
          this.applyFallbackOutcomeIfNeeded(managed);
          this.refreshSessionDeliveryInBackground(managed);
          if (pendingSettlement.missingOutcomeTurn) {
            this.handleMissingOutcomeIfNeeded(
              managed,
              pendingSettlement.missingOutcomeTurn,
            );
          }
        }
      }
      this.refreshActivity(managed, Date.now(), true);
      this.persistSessionSummary(managed);
      this.emitActivityChanged(managed.id);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    }
    release?.();
  }

  private startQueuedPromptFromHandoff(
    managed: ManagedSession,
    item: QueuedPromptItem,
  ): void {
    const queuedOrigin = extractTurnOrigin(item);
    const promptOptions: PromptTurnOptions | undefined =
      queuedOrigin || item.runtimeText !== undefined
        ? {
            ...(queuedOrigin ?? {}),
            ...(item.runtimeText !== undefined
              ? { runtimeText: item.runtimeText }
              : {}),
          }
        : undefined;
    try {
      const turn = this.beginPrompt(
        managed.id,
        {
          text: item.text,
          ...(item.attachments?.length
            ? { attachments: item.attachments }
            : {}),
        },
        promptOptions,
      );
      void turn.catch(ignoreError("contextHandoff.queuedTurn"));
    } catch (err: unknown) {
      if (err instanceof AppError && err.code === "SESSION_BUSY") {
        const live = this.sessions.get(managed.id);
        if (live && live.status !== "disposed") {
          live.queuedPrompts.unshift(item);
          this.emitQueueUpdated(live);
          return;
        }
      }
      logIgnoredError("contextHandoff.startQueuedPrompt", err);
    }
  }

  /**
   * When a root session hits its context hard gate, hand off to a
   * fresh context window carrying a handoff summary and keep working — no
   * blocker, no question. Runs in an exclusive `running` phase after active
   * turns settle so arriving prompts/inbox items queue instead of racing.
   * Returns `false` when the session is unknown/ineligible or a handoff is
   * already scheduled.
   */
  requestContextHandoff(sessionId: string, reason?: string): boolean {
    const managed = this.sessions.get(sessionId);
    if (
      !managed ||
      managed.parentSessionId ||
      managed.status === "disposed" ||
      managed.archived ||
      managed.contextHandoffPending ||
      managed.contextHandoffInProgress
    ) {
      return false;
    }
    managed.contextHandoffPending = true;
    managed.contextHandoffAbortedByUser = false;

    const canClaimImmediately =
      !managed.activePrompt &&
      !managed.steeringInProgress &&
      !managed.steerChain &&
      !this.pendingFallbackResumes.has(sessionId) &&
      !this.rateLimitRetryTimers.has(sessionId) &&
      managed.status !== "running";
    if (canClaimImmediately) {
      this.claimContextHandoffPhase(managed);
    }

    let ownsPending = true;
    let myRelease: (() => void) | undefined = managed.contextHandoffRelease;

    const releaseOwnership = (options?: {
      readonly nextStatus?: SessionStatus;
      readonly emitUpdate?: boolean;
    }): void => {
      if (ownsPending) {
        managed.contextHandoffPending = false;
        managed.contextHandoffAbortedByUser = false;
        ownsPending = false;
      }
      if (myRelease && managed.contextHandoffRelease === myRelease) {
        myRelease = undefined;
        this.releaseContextHandoffPhase(managed, options);
      }
    };

    void (async () => {
      try {
        while (true) {
          if (
            managed.status === "disposed" ||
            managed.archived ||
            !this.sessions.has(sessionId)
          ) {
            return;
          }
          if (managed.contextHandoffAbortedByUser || managed.manualAbort) {
            managed.interrupted = true;
            managed.interruptReason = "user";
            releaseOwnership({ nextStatus: "idle", emitUpdate: true });
            return;
          }
          if (managed.activePrompt) {
            await managed.activePrompt.catch(() => {});
            continue;
          }
          if (managed.steerChain) {
            await managed.steerChain.catch(() => {});
            continue;
          }
          if (this.pendingFallbackResumes.has(sessionId)) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 20);
              timer.unref?.();
            });
            continue;
          }
          if (managed.contextHandoffInProgress) {
            myRelease = managed.contextHandoffRelease;
            break;
          }
          if (this.rateLimitRetryTimers.has(sessionId)) {
            return;
          }
          if (managed.status === "running") {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 10);
              timer.unref?.();
            });
            continue;
          }
          if (!this.claimContextHandoffPhase(managed)) {
            return;
          }
          myRelease = managed.contextHandoffRelease;
          break;
        }

        let compacted = false;
        try {
          await this.compactSessionByOrder(sessionId, reason, {
            automatic: true,
            methods: ["handoff"],
            allowDuringActiveTurn: true,
          });
          compacted = true;
        } catch (err: unknown) {
          if (
            !managed.contextHandoffAbortedByUser &&
            !this.isSessionDisposed(managed)
          ) {
            logIgnoredError("contextHandoff.compact", err);
          }
        }

        const live = this.sessions.get(sessionId);
        if (!live || live !== managed || this.isSessionDisposed(managed) || managed.archived) {
          return;
        }

        if (managed.contextHandoffAbortedByUser || managed.manualAbort) {
          managed.interrupted = true;
          managed.interruptReason = "user";
          releaseOwnership({ nextStatus: "idle", emitUpdate: true });
          return;
        }

        if (managed.steeringInProgress) {
          // A steer call is waiting for this handoff to finish; yield directly to it.
          releaseOwnership({ nextStatus: "idle", emitUpdate: false });
          return;
        }

        const dispatchFirstQueued = async (): Promise<boolean> => {
          if (managed.queuedPrompts.length === 0 || this.draining) {
            return false;
          }
          await this.ensureSessionModel(sessionId);
          if (
            managed.status === "disposed" ||
            managed.archived ||
            !this.sessions.has(sessionId)
          ) {
            return true;
          }
          if (managed.contextHandoffAbortedByUser || managed.manualAbort) {
            managed.interrupted = true;
            managed.interruptReason = "user";
            releaseOwnership({ nextStatus: "idle", emitUpdate: true });
            return true;
          }
          if (managed.steeringInProgress) {
            releaseOwnership({ nextStatus: "idle", emitUpdate: false });
            return true;
          }
          if (managed.queuedPrompts.length === 0 || this.draining) {
            return false;
          }
          const next = managed.queuedPrompts.shift()!;
          this.emitQueueUpdated(managed);
          releaseOwnership({ nextStatus: "idle", emitUpdate: false });
          this.startQueuedPromptFromHandoff(managed, next);
          return true;
        };

        if (!compacted) {
          // Compaction failed: old runtime stays usable; drain queued messages if any,
          // otherwise settle to idle without sending the continue prompt.
          if (await dispatchFirstQueued()) {
            return;
          }
          releaseOwnership({ nextStatus: "idle", emitUpdate: true });
          return;
        }

        // Compaction succeeded: run queued prompts OR pending inbox delivery OR
        // CONTEXT_HANDOFF_CONTINUE_PROMPT — never both a queued/inbox message and
        // the continue prompt.
        if (await dispatchFirstQueued()) {
          return;
        }

        const inbox = this.kernel.services.tryGet<SessionInboxHandoffHandler>("inbox");
        const hasInbox =
          !this.draining && inbox?.hasDeliverablePending
            ? await inbox.hasDeliverablePending(sessionId).catch(() => false)
            : false;

        if (
          this.isSessionDisposed(managed) ||
          managed.archived ||
          !this.sessions.has(sessionId)
        ) {
          return;
        }
        if (managed.contextHandoffAbortedByUser || managed.manualAbort) {
          managed.interrupted = true;
          managed.interruptReason = "user";
          releaseOwnership({ nextStatus: "idle", emitUpdate: true });
          return;
        }
        if (managed.steeringInProgress) {
          releaseOwnership({ nextStatus: "idle", emitUpdate: false });
          return;
        }
        if (await dispatchFirstQueued()) {
          return;
        }

        if (hasInbox && inbox?.deliver) {
          releaseOwnership({ nextStatus: "idle", emitUpdate: false });
          void inbox
            .deliver(sessionId)
            .then((deliverRes) => {
              if (deliverRes.delivered || deliverRes.reason === "busy") {
                return;
              }
              const current = this.sessions.get(sessionId);
              if (
                !current ||
                current.status !== "idle" ||
                current.activePrompt ||
                current.contextHandoffInProgress ||
                current.contextHandoffPending ||
                current.manualAbort ||
                current.archived ||
                this.draining
              ) {
                return;
              }
              if (current.queuedPrompts.length > 0) {
                const next = current.queuedPrompts.shift()!;
                this.emitQueueUpdated(current);
                void this.runQueuedPrompt(sessionId, next);
                return;
              }
              void this.beginPrompt(
                sessionId,
                { text: CONTEXT_HANDOFF_CONTINUE_PROMPT },
                { source: "system" },
              ).catch(ignoreError("contextHandoff.continueAfterEmptyInbox"));
            })
            .catch(ignoreError("contextHandoff.inboxDeliver"));
          return;
        }

        if (this.draining) {
          releaseOwnership({ nextStatus: "idle", emitUpdate: true });
          return;
        }

        await this.ensureSessionModel(sessionId);
        if (
          this.isSessionDisposed(managed) ||
          managed.archived ||
          !this.sessions.has(sessionId)
        ) {
          return;
        }
        if (managed.contextHandoffAbortedByUser || managed.manualAbort) {
          managed.interrupted = true;
          managed.interruptReason = "user";
          releaseOwnership({ nextStatus: "idle", emitUpdate: true });
          return;
        }
        if (managed.steeringInProgress) {
          releaseOwnership({ nextStatus: "idle", emitUpdate: false });
          return;
        }
        if (await dispatchFirstQueued()) {
          return;
        }

        releaseOwnership({ nextStatus: "idle", emitUpdate: false });
        const turn = this.beginPrompt(
          sessionId,
          { text: CONTEXT_HANDOFF_CONTINUE_PROMPT },
          { source: "system" },
        );
        void turn.catch(ignoreError("contextHandoff.continueTurn"));
      } finally {
        releaseOwnership({
          nextStatus: "idle",
          emitUpdate: !this.isSessionDisposed(managed),
        });
      }
    })().catch(ignoreError("contextHandoff"));
    return true;
  }

  async compactSession(
    sessionId: string,
    instructions?: string,
    options?: {
      readonly automatic?: boolean;
      /** Internal: pre-send compaction runs while the new turn is already marked running. */
      readonly allowDuringActiveTurn?: boolean;
    },
  ): Promise<{
    readonly ok: true;
    readonly sessionId: string;
    readonly summary?: string;
    readonly tokensBefore?: number;
    readonly tokensAfter?: number;
  }> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    // Any new prompt cancels a pending delayed rate-limit retry timer (and releases its waiting "running" status)
    if (this.rateLimitRetryTimers.has(sessionId)) {
      this.clearRateLimitRetry(sessionId);
      if (!managed.activePrompt && !managed.contextHandoffInProgress && managed.status === "running") {
        managed.status = "idle";
      }
    }
    if (managed.status === "running" && options?.allowDuringActiveTurn !== true) {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${sessionId}" already has an active turn`,
        { sessionId },
      );
    }
    const runtimeSession = await this.ensureLiveRuntimeSession(managed);
    if (typeof runtimeSession.compact !== "function") {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        `Runtime "${managed.runtimeId}" does not support native context compaction`,
        { capability: "compact", runtimeId: managed.runtimeId },
      );
    }
    const memSvc = this.kernel.services.tryGet<{
      flushBufferedTurns?(sessionId: string, cwd?: string): Promise<void>;
    }>("memory");
    if (memSvc?.flushBufferedTurns) {
      await memSvc
        .flushBufferedTurns(managed.id, managed.projectCwd)
        .catch(ignoreError("memory.flushBufferedTurns"));
    }
    managed.activeCompactionCount = (managed.activeCompactionCount ?? 0) + 1;
    let res: Awaited<ReturnType<NonNullable<RuntimeSession["compact"]>>>;
    try {
      res = await runtimeSession.compact(instructions);
    } finally {
      managed.activeCompactionCount = Math.max(
        0,
        (managed.activeCompactionCount ?? 1) - 1,
      );
    }
    if (typeof res?.tokensAfter === "number") {
      managed.lastObservedContextTokens = res.tokensAfter;
    }
    await this.refreshPrefixSnapshotLive(managed, "compaction").catch(
      ignoreError("compactSession.refreshPrefixSnapshotLive"),
    );
    const compactedPayload: SessionCompactedEventPayload = {
      sessionId,
      automatic: options?.automatic === true,
      ...(res?.summary ? { summary: res.summary } : {}),
      ...(res?.tokensBefore !== undefined
        ? { tokensBefore: res.tokensBefore }
        : {}),
      ...(res?.tokensAfter !== undefined
        ? { tokensAfter: res.tokensAfter }
        : {}),
    };
    const store = this.getStore();
    if (store) {
      await store.events
        .append({
          type: SESSION_COMPACTED_TOPIC,
          streamId: sessionId,
          payload: compactedPayload,
        })
        .catch(ignoreError("events.append.compacted"));
    }
    this.kernel.events.emit(SESSION_COMPACTED_TOPIC, compactedPayload);
    return {
      ok: true,
      ...compactedPayload,
    };
  }

  /**
   * Rolls a session back to right before the 0-based `opts.turnIndex` user prompt,
   * truncating runtime context and persisted events, and optionally restoring
   * workspace files to that turn's pre-prompt Git snapshot. What it removes is stashed
   * in memory so {@link undoRollback} can put it back until the next turn starts.
   * Unless `opts.keepWork` is set, it also stops the session's subagents and background jobs, which
   * undoing does not restart, and hands back the user's queued prompts.
   */
  async rollbackSession(
    sessionId: string,
    opts: RollbackSessionOptions,
  ): Promise<RollbackSessionResult> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    if (managed.contextHandoffInProgress) {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${sessionId}" is performing a context handoff`,
        { sessionId },
      );
    }

    await this.stopOwnTurn(managed);

    await this.ensureCheckpointsLoaded(managed);
    const turnIndex = Math.floor(opts.turnIndex);
    if (
      !Number.isFinite(turnIndex) ||
      turnIndex < 0 ||
      turnIndex >= managed.checkpoints.length
    ) {
      throw new AppError(
        "INVALID_TURN_INDEX",
        -32602,
        `Turn index ${String(opts.turnIndex)} is out of range for session "${sessionId}"`,
        { sessionId, turnIndex: opts.turnIndex },
      );
    }

    const target = managed.checkpoints[turnIndex]!;
    const sessionRuntime = this.getRuntimeService().get(managed.runtimeId);
    const rewindMode = sessionRuntime
      ? sessionRuntime.capabilities().rewind
      : managed.runtimeSession?.rewindToTurn
        ? "in-place"
        : "none";
    const supportsRewind = rewindMode !== "none";
    if (!supportsRewind && opts.restoreFiles !== true) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        `Runtime "${managed.runtimeId}" does not support conversation rewind`,
        { capability: "rewind", runtimeId: managed.runtimeId },
      );
    }
    let takenQueue: readonly QueuedPromptItem[] = [];
    if (opts.keepWork !== true) {
      // Before files are restored, so nothing still running writes over them.
      await this.abort(sessionId, { cascade: true, jobs: true });
      takenQueue = this.takeQueuedUserPrompts(managed, { dropOthers: true });
    }
    let filesRestored = false;
    const droppedTurns = managed.checkpoints.length - turnIndex;
    const runtimePosition = managed.runtimeSession?.rewindPosition?.();
    // Undo needs an in-place rewind whose runtime position can be returned to (or no live runtime
    // session, whose context Core never touched).
    const undoable =
      rewindMode === "in-place" &&
      (!managed.runtimeSession ||
        (runtimePosition !== undefined &&
          typeof managed.runtimeSession.restoreRewindPosition === "function"));
    let filesBefore: RollbackUndoStash["files"];
    let worktreeRemoved = false;
    if (
      opts.restoreFiles === true &&
      target.info.canRestoreFiles &&
      target.info.gitSnapshotSha
    ) {
      const git = this.getGitService();
      if (undoable) {
        const before = await git
          .createSnapshot(target.info.cwd)
          .catch((err: unknown): GitSnapshotResult => {
            logIgnoredError("rollback.snapshotBefore", err);
            return { isRepo: false };
          });
        if (before.isRepo && before.snapshotSha) {
          filesBefore = {
            cwd: target.info.cwd,
            snapshotSha: before.snapshotSha,
            ...(before.headSha ? { headSha: before.headSha } : {}),
            ...(before.branch ? { branch: before.branch } : {}),
          };
        }
      }
      if (
        managed.worktree?.enabled &&
        managed.worktree.path &&
        path.resolve(target.info.cwd) !== path.resolve(managed.worktree.path)
      ) {
        await git
          .worktreeRemove(managed.worktree.repoRoot, managed.worktree.path)
          .catch(ignoreError("rollback.worktreeRemove"));
        worktreeRemoved = true;
        managed.cwd = target.info.cwd;
        managed.worktree = {
          enabled: true,
          repoRoot: managed.worktree.repoRoot,
          projectWorktreeDir: managed.worktree.projectWorktreeDir,
        };
        managed.worktreeInstructionSent = false;
      }

      await git.restoreSnapshot(target.info.cwd, {
        snapshotSha: target.info.gitSnapshotSha,
        ...(target.info.gitHeadSha ? { headSha: target.info.gitHeadSha } : {}),
        ...(target.info.gitBranch ? { branch: target.info.gitBranch } : {}),
      });
      filesRestored = true;
    }

    const rolledBackTurnRecord: LastRolledBackTurnRecord = {
      turnIndex,
      promptText: target.promptText,
      ...(target.attachments ? { attachments: target.attachments } : {}),
      ...(target.origin ? { origin: target.origin } : {}),
    };

    if (!supportsRewind) {
      managed.lastRolledBackTurn = rolledBackTurnRecord;
      managed.status = "idle";
      managed.lastError = undefined;
      managed.interrupted = undefined;
      managed.interruptReason = undefined;
      this.persistSessionSummary(managed);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
      return {
        ok: true,
        sessionId,
        turnIndex,
        promptText: target.promptText,
        ...(target.attachments ? { attachments: target.attachments } : {}),
        filesRestored,
        droppedTurns,
        ...(takenQueue.length > 0 ? { takenQueue } : {}),
      };
    }

    const prevRuntimeRefForUndo: StorageSessionRef = {
      runtimeId: managed.runtimeId,
      runtimeSessionId: managed.runtimeSessionId ?? managed.id,
    };
    if (managed.runtimeSession) {
      if (managed.runtimeSession.rewindToTurn) {
        const rewindRes = await managed.runtimeSession.rewindToTurn(turnIndex);
        if (rewindMode === "fork" && rewindRes?.forkedRef) {
          managed.runtimeSessionId = rewindRes.forkedRef.sessionId;
          managed.forkedFromTurn = turnIndex;
        }
      } else {
        await managed.runtimeSession
          .dispose()
          .catch(ignoreError("rollback.disposeRuntime"));
        managed.runtimeSession = undefined;
      }
    }

    const store = this.getStore();
    let removedEvents: readonly StoredEvent[] = [];
    if (store && target.eventSeq !== undefined) {
      if (undoable) {
        removedEvents = await store.events.read({
          streamId: sessionId,
          afterSeq: target.eventSeq - 1,
          order: "asc",
        });
      }
      await store.events.deleteFromSeq(sessionId, target.eventSeq);
    }
    const removedCheckpoints = managed.checkpoints.splice(turnIndex);
    managed.lastRolledBackTurn = rolledBackTurnRecord;
    const hadActivity = managed.hasActivity;
    const previousTitle = managed.title;
    if (managed.checkpoints.length === 0) {
      managed.hasActivity = false;
      if (!managed.customTitle) {
        managed.title = undefined;
        managed.provisionalTitle = false;
        managed.titleGenerationSeq = (managed.titleGenerationSeq ?? 0) + 1;
      }
    }
    // A rollback whose files cannot come back (file snapshot failed, or the worktree was removed)
    // is not offered as undoable.
    const canUndo =
      undoable &&
      target.eventSeq !== undefined &&
      !worktreeRemoved &&
      (!filesRestored || filesBefore !== undefined);
    const previousPrefixKnownState = managed.prefixKnownState;
    managed.prefixKnownState = undefined;
    managed.rollbackUndo = canUndo
      ? {
          token: crypto.randomUUID(),
          fromSeq: target.eventSeq!,
          events: removedEvents,
          checkpoints: removedCheckpoints,
          ...(runtimePosition ? { runtimePosition } : {}),
          previousRuntimeRef: prevRuntimeRefForUndo,
          ...(filesBefore ? { files: filesBefore } : {}),
          hasActivity: hadActivity,
          ...(previousTitle !== undefined ? { title: previousTitle } : {}),
          ...(previousPrefixKnownState
            ? { prefixKnownState: previousPrefixKnownState }
            : {}),
          keepOnNextPrompt: false,
        }
      : undefined;
    const undoToken = managed.rollbackUndo?.token;

    managed.carriedOutcome = undefined;
    managed.status = "idle";
    managed.lastError = undefined;
    managed.interrupted = undefined;
    managed.interruptReason = undefined;
    if (managed.outcome !== undefined) {
      managed.outcome = undefined;
      this.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
        sessionId: managed.id,
        outcome: null,
      } satisfies SessionOutcomeChangedPayload);
    }
    this.cancelPendingAsksForSession(sessionId);
    this.persistSessionSummary(managed);

    const effectiveRewindMode: "in-place" | "fork" =
      rewindMode === "fork" ? "fork" : "in-place";
    const forkedFromTurn =
      effectiveRewindMode === "fork" ? turnIndex : undefined;
    const rolledBackPayload: SessionRolledBackEventPayload = {
      sessionId,
      turnIndex,
      promptText: target.promptText,
      ...(target.attachments ? { attachments: target.attachments } : {}),
      filesRestored,
      rewindMode: effectiveRewindMode,
      ...(forkedFromTurn !== undefined ? { forkedFromTurn } : {}),
      droppedTurns,
      ...(undoToken ? { undoToken } : {}),
    };
    this.kernel.events.emit(SESSION_ROLLED_BACK_TOPIC, rolledBackPayload);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));

    return {
      ok: true,
      sessionId,
      turnIndex,
      promptText: target.promptText,
      ...(target.attachments ? { attachments: target.attachments } : {}),
      filesRestored,
      rewindMode: effectiveRewindMode,
      ...(forkedFromTurn !== undefined ? { forkedFromTurn } : {}),
      droppedTurns,
      ...(undoToken ? { undoToken } : {}),
      ...(takenQueue.length > 0 ? { takenQueue } : {}),
    };
  }

  /**
   * Undoes the latest rollback (or `session.edit`) while its stash lives: drops anything recorded
   * since (the edit's resend), writes the removed events and checkpoints back, returns the runtime to
   * its old position, and restores workspace files when the rollback restored them.
   */
  async undoRollback(
    sessionId: string,
    undoToken: string,
  ): Promise<RollbackUndoResult> {
    const managed = this.requireSession(sessionId);
    const stash = managed.rollbackUndo;
    if (!stash || stash.token !== undoToken || managed.status === "disposed") {
      throw new AppError(
        "ROLLBACK_UNDO_EXPIRED",
        -32010,
        `Nothing to undo for session "${sessionId}": the session has moved on since that rollback`,
        { sessionId },
      );
    }
    if (managed.contextHandoffInProgress) {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${sessionId}" is performing a context handoff`,
        { sessionId },
      );
    }
    // Claim it first so nothing below (the aborted resend settling) can reuse it.
    managed.rollbackUndo = undefined;
    managed.lastRolledBackTurn = undefined;

    await this.stopOwnTurn(managed);

    const turnIndex = stash.checkpoints[0]?.info.turnIndex ?? managed.checkpoints.length;
    managed.checkpoints.splice(turnIndex);

    const store = this.getStore();
    const seqMap = new Map<number, number>();
    if (store) {
      await store.events.deleteFromSeq(sessionId, stash.fromSeq);
      const inputs = stash.events.map((e) => ({
        id: e.id,
        type: e.type,
        timestamp: e.timestamp,
        streamId: sessionId,
        payload: e.payload,
      }));
      const written = store.events.appendBatch
        ? await store.events.appendBatch(inputs)
        : await Promise.all(inputs.map((input) => store.events.append(input)));
      written.forEach((row, idx) => {
        const old = stash.events[idx];
        if (old) seqMap.set(old.seq, row.seq);
      });
    }
    for (const cp of stash.checkpoints) {
      const eventSeq = cp.eventSeq !== undefined ? seqMap.get(cp.eventSeq) : undefined;
      const { eventSeq: _old, ...rest } = cp;
      managed.checkpoints.push(eventSeq !== undefined ? { ...rest, eventSeq } : rest);
    }

    if (stash.runtimePosition && managed.runtimeSession?.restoreRewindPosition) {
      await managed.runtimeSession.restoreRewindPosition(stash.runtimePosition);
    }

    let filesRestored = false;
    if (stash.files) {
      await this.getGitService().restoreSnapshot(stash.files.cwd, {
        snapshotSha: stash.files.snapshotSha,
        ...(stash.files.headSha ? { headSha: stash.files.headSha } : {}),
        ...(stash.files.branch ? { branch: stash.files.branch } : {}),
      });
      filesRestored = true;
    }

    managed.hasActivity = stash.hasActivity;
    managed.prefixKnownState = stash.prefixKnownState;
    if (!managed.customTitle && stash.title !== undefined) {
      managed.title = stash.title;
    }
    managed.status = "idle";
    managed.lastError = undefined;
    managed.interrupted = undefined;
    managed.interruptReason = undefined;
    if (managed.outcome !== undefined) {
      managed.outcome = undefined;
      this.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
        sessionId: managed.id,
        outcome: null,
      } satisfies SessionOutcomeChangedPayload);
    }
    this.cancelPendingAsksForSession(sessionId);
    this.persistSessionSummary(managed);

    const payload: SessionRollbackUndonePayload = { sessionId };
    this.kernel.events.emit(SESSION_ROLLBACK_UNDONE_TOPIC, payload);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    return { ok: true, sessionId, filesRestored };
  }

  /**
   * Edits a past user turn in place: rolls back to before it (stashed for undo, as a rollback) and
   * starts that turn again with the new text. The returned undo token undoes both steps.
   */
  async editSession(
    sessionId: string,
    opts: EditSessionOptions,
  ): Promise<EditSessionResult> {
    const rolled = await this.rollbackSession(sessionId, {
      turnIndex: opts.turnIndex,
      ...(opts.restoreFiles !== undefined ? { restoreFiles: opts.restoreFiles } : {}),
    });
    const managed = this.requireSession(sessionId);
    const origin =
      managed.lastRolledBackTurn?.turnIndex === rolled.turnIndex
        ? managed.lastRolledBackTurn.origin
        : managed.checkpoints[rolled.turnIndex]?.origin;
    if (managed.rollbackUndo) managed.rollbackUndo.keepOnNextPrompt = true;
    const turn = this.beginPrompt(
      sessionId,
      {
        text: opts.text,
        ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      },
      origin,
    );
    void turn.catch(() => {
      // Error is already reflected in session.updated status & lastError.
    });
    return {
      ok: true,
      sessionId,
      turnIndex: rolled.turnIndex,
      filesRestored: rolled.filesRestored,
      ...(rolled.undoToken ? { undoToken: rolled.undoToken } : {}),
      ...(rolled.takenQueue ? { takenQueue: rolled.takenQueue } : {}),
    };
  }

  private isSameModelRef(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
    if (!a || !b) return a === b;
    return (a.provider ?? "") === (b.provider ?? "") && a.id === b.id;
  }

  /**
   * Builds a concise, deterministic English handoff summary from Mira's canonical
   * session state (`store.events`, outcome, modified files, and prior handoff)
   * so switching models across different runtimes preserves continuity in-place
   * without replaying raw provider transcripts.
   */
  private async buildCrossRuntimeHandoffSummary(
    managed: ManagedSession,
    fromRuntimeId: string,
    toRuntimeId: string,
  ): Promise<string> {
    const store = this.getStore();
    const events = store
      ? await store.events.read({ streamId: managed.id }).catch(() => [])
      : [];
    const turns = extractSessionTurns(events);

    const changedFiles = new Set<string>();
    for (const ev of events) {
      if (ev.type !== SESSION_EVENT_TOPIC) continue;
      const payload = ev.payload as
        | { readonly event?: { readonly type?: string; readonly path?: string } }
        | undefined;
      if (
        payload?.event?.type === "file.changed" &&
        typeof payload.event.path === "string" &&
        payload.event.path.trim().length > 0
      ) {
        changedFiles.add(payload.event.path.trim());
      }
    }

    const sections: string[] = [
      `This conversation was handed off in-place from runtime \`${fromRuntimeId}\` to \`${toRuntimeId}\`. Continue seamlessly from the context below without asking the user to repeat prior details.`,
    ];

    if (managed.title?.trim()) {
      sections.push(`- Session title: ${managed.title.trim()}`);
    }
    if (managed.outcome?.summary?.trim()) {
      sections.push(`- Latest outcome: ${managed.outcome.summary.trim()}`);
    }
    if (managed.outcome?.userTodo?.length) {
      sections.push(`- Pending user items: ${managed.outcome.userTodo.join("; ")}`);
    }
    if (changedFiles.size > 0) {
      const fileList = [...changedFiles].slice(0, 20);
      const suffix =
        changedFiles.size > fileList.length
          ? ` (+${changedFiles.size - fileList.length} more)`
          : "";
      sections.push(`- Modified files: ${fileList.join(", ")}${suffix}`);
    }

    // Preserve a compact snippet of any earlier handoff block when switching
    // back and forth across runtimes multiple times.
    await this.ensureSystemPromptLoaded(managed);
    if (
      typeof managed.systemPrompt === "string" &&
      managed.systemPrompt.includes(CONTEXT_HANDOFF_HEADING)
    ) {
      const priorIdx = managed.systemPrompt.indexOf(CONTEXT_HANDOFF_HEADING);
      const priorBody = managed.systemPrompt
        .slice(priorIdx + CONTEXT_HANDOFF_HEADING.length)
        .trim();
      if (priorBody && turns.length === 0) {
        sections.push(
          `### Earlier Context\n${priorBody.slice(0, 2_000)}`,
        );
      }
    }

    if (turns.length > 0) {
      const recent = turns.slice(-6);
      const turnLines: string[] = [];
      for (let i = 0; i < recent.length; i++) {
        const t = recent[i]!;
        const idx = turns.length - recent.length + i + 1;
        const userText = t.user.trim().replace(/\s+/g, " ").slice(0, 400);
        const asstText = t.assistant.trim().replace(/\s+/g, " ").slice(0, 600);
        const parts: string[] = [];
        if (userText) parts.push(`User: ${userText}`);
        if (asstText) parts.push(`Assistant: ${asstText}`);
        if (parts.length > 0) {
          turnLines.push(`${idx}. ${parts.join(" | ")}`);
        }
      }
      if (turnLines.length > 0) {
        sections.push(`### Recent Conversation\n${turnLines.join("\n")}`);
      }
    } else if (managed.lastAssistantText?.trim()) {
      const fallbackText = managed.lastAssistantText
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, 800);
      sections.push(`### Latest Assistant Reply\n${fallbackText}`);
    }

    return sections.join("\n\n").slice(0, 6_000);
  }

  /**
   * Rebinds `managed` to the runtime owning `targetModel` when switching models
   * across different runtimes.
   *
   * - Validates target runtime and model availability BEFORE mutating state.
   * - Rejects cross-runtime switches while a turn stream is actively running.
   * - For sessions with existing history (`hasActivity === true`), generates a
   *   concise handoff summary and schedules `freshRuntimeOnNextStart` so the
   *   next turn opens seamlessly on the new runtime inside the same Mira session.
   */
  private async rebindSessionRuntimeForModel(
    managed: ManagedSession,
    targetModel: ModelRef,
    options?: { readonly allowBeforeTurnStream?: boolean },
  ): Promise<boolean> {
    const modelSvc = this.getModelService();
    if (!modelSvc?.resolveRuntimeIdForModel) {
      return false;
    }
    const nextRuntimeId = modelSvc.resolveRuntimeIdForModel(
      targetModel,
      managed.runtimeId,
    );
    if (!nextRuntimeId || nextRuntimeId === managed.runtimeId) {
      return false;
    }
    if (managed.contextHandoffInProgress) {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${managed.id}" is performing a context handoff`,
        { sessionId: managed.id },
      );
    }
    if (!options?.allowBeforeTurnStream && managed.status === "running") {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        `Cannot switch models across runtimes ("${managed.runtimeId}" → "${nextRuntimeId}") while a turn is running; wait for the turn to finish or abort first`,
        {
          capability: "crossRuntimeSwitchInTurn",
          fromRuntimeId: managed.runtimeId,
          toRuntimeId: nextRuntimeId,
        },
      );
    }

    // Preflight both target runtime and target model BEFORE mutating session state.
    await this.getRuntimeService().ensureAvailable(nextRuntimeId);
    if (modelSvc.assertModelAvailable) {
      await modelSvc.assertModelAvailable(targetModel, {
        runtimeId: nextRuntimeId,
      });
    }

    const previousRuntimeId = managed.runtimeId;
    if (managed.hasActivity) {
      const handoffSummary = await this.buildCrossRuntimeHandoffSummary(
        managed,
        previousRuntimeId,
        nextRuntimeId,
      );
      managed.systemPrompt = handoffSummary.trim()
        ? `${CONTEXT_HANDOFF_HEADING}\n\n${handoffSummary.trim()}`
        : undefined;
    } else if (managed.metadata?.role !== "secretary") {
      // Allow the new runtime to assemble its own tool-adapted system prompt.
      managed.systemPrompt = undefined;
    }

    const staleSession = managed.runtimeSession;
    const staleMcpDisposer = managed.mcpBridgeDisposer;
    const staleRefKey = staleSession?.ref
      ? `${staleSession.ref.runtimeId}\0${staleSession.ref.sessionId}`
      : undefined;
    if (staleRefKey) {
      this.disposingRuntimeRefs.add(staleRefKey);
    }
    managed.runtimeSession = undefined;
    managed.runtimeSessionId = undefined;
    managed.mcpBridgeDisposer = undefined;
    managed.mcpBridgeSession = undefined;
    managed.freshRuntimeOnNextStart = true;
    managed.pendingPrefixSnapshotRefresh = "handoff";
    managed.prefixKnownState = undefined;
    managed.runtimeId = nextRuntimeId;
    managed.servedModel = undefined;
    managed.pendingModelSwitchCompaction = false;
    try {
      if (staleSession) {
        await staleSession
          .dispose()
          .catch(ignoreError("setModel.rebindRuntime.dispose"));
      }
    } finally {
      if (staleRefKey) {
        this.disposingRuntimeRefs.delete(staleRefKey);
      }
    }
    staleMcpDisposer?.();
    return true;
  }

  async setModel(
    sessionId: string,
    model: ModelRef | null,
    thinkingLevel?: ThinkingLevel,
    options?: {
      readonly preserveAuto?: boolean;
      readonly preserveActiveFallback?: boolean;
      readonly allowBeforeTurnStream?: boolean;
      readonly operatorInitiated?: boolean;
      readonly internalFallback?: boolean;
    },
  ): Promise<void> {
    const managed = this.requireSession(sessionId);
    const previousModel = managed.model;
    if (!options?.preserveActiveFallback) {
      managed.activeFallback = undefined;
      if (!options?.internalFallback) {
        managed.lastRevertedPrimaryKey = undefined;
        managed.fallbackRevertFailures = undefined;
      }
    }
    const sessionRuntime = this.getRuntimeService().get(managed.runtimeId);
    if (!options?.allowBeforeTurnStream && managed.contextHandoffInProgress) {
      throw new AppError(
        "SESSION_BUSY",
        -32002,
        `Session "${sessionId}" is performing a context handoff`,
        { sessionId },
      );
    }
    if (
      !options?.allowBeforeTurnStream &&
      managed.status === "running" &&
      sessionRuntime &&
      !sessionRuntime.capabilities().modelSwitchInTurn
    ) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        `Runtime "${managed.runtimeId}" does not support switching models during an active turn`,
        { capability: "modelSwitchInTurn", runtimeId: managed.runtimeId },
      );
    }

    if (model === null) {
      if (managed.leadGoverned) {
        const routed = await this.selectLeadCandidateForTask(
          managed.cwd,
          "",
          this.isSessionTeamModeOn(managed),
          managed.runtimeId,
        );
        if (!routed && this.getModelService()?.getLeadCandidates) {
          await this.throwNoLeadCandidateAvailable(managed.cwd, managed.runtimeId);
        }
        managed.modelSource = "auto";
        managed.leadRouting = routed?.leadRouting;
        managed.governedLeadCandidate = routed?.leadRouting.candidate;
        if (routed) {
          const routedPlan = this.getModelService()?.resolveExecutionPlan
            ? await this.getModelService()!.resolveExecutionPlan!(routed.model, {
                preferredRuntimeId: managed.runtimeId,
              })
            : undefined;
          const resolvedAutoModel = routedPlan ? routedPlan.target : routed.model;
          const rebound = await this.rebindSessionRuntimeForModel(
            managed,
            resolvedAutoModel,
            options,
          );
          if (!rebound && managed.runtimeSession) {
            await managed.runtimeSession.setModel(resolvedAutoModel);
          }
          managed.model = resolvedAutoModel;
          managed.routedFromModel = routedPlan?.redirected
            ? routedPlan.configured
            : undefined;
          managed.expandedFallbacks =
            routedPlan && routedPlan.expandedFallbacks.length > 0
              ? routedPlan.expandedFallbacks
              : undefined;
          if (!rebound && !this.isSameModelRef(previousModel, resolvedAutoModel)) {
            managed.pendingModelSwitchCompaction = true;
            if (!options?.internalFallback) {
              managed.pendingPrefixSnapshotRefresh = "model-switch";
              managed.prefixKnownState = undefined;
            }
          }
          managed.toolsDirty = true;
          if (managed.status !== "running") {
            if (!rebound && managed.pendingPrefixSnapshotRefresh === "model-switch" && managed.runtimeSession) {
              await this.refreshPrefixSnapshotLive(managed, "model-switch");
            } else {
              await this.refreshRuntimeToolsIfDirty(managed);
            }
          }
          const desiredThinking = isValidThinkingLevel(thinkingLevel)
            ? thinkingLevel
            : (routed.thinkingLevel ?? this.resolveConfiguredThinkingLevel(resolvedAutoModel));
          const nextThinking = await this.resolveEffectiveThinkingForModel(
            resolvedAutoModel,
            desiredThinking,
          );
          if (nextThinking) {
            await managed.runtimeSession?.setThinkingLevel?.(nextThinking);
            managed.thinkingLevel = nextThinking;
            managed.thinkingSource = isValidThinkingLevel(thinkingLevel)
              ? "session"
              : "settings";
          } else {
            managed.thinkingLevel = undefined;
            managed.thinkingSource = "settings";
          }
        } else {
          managed.model = undefined;
        }
        if (managed.servedModel && managed.servedModel.via !== managed.model?.id) {
          managed.servedModel = undefined;
        }
        this.persistSessionSummary(managed);
        this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
        return;
      }

      managed.modelSource = "auto";
      managed.leadRouting = undefined;
      const resolvedDefault = await this.resolveDefaultTierModel(managed.cwd);
      if (resolvedDefault) {
        const defaultPlan = this.getModelService()?.resolveExecutionPlan
          ? await this.getModelService()!.resolveExecutionPlan!(resolvedDefault.model, {
              preferredRuntimeId: managed.runtimeId,
            })
          : undefined;
        const resolvedDefaultModel = defaultPlan ? defaultPlan.target : resolvedDefault.model;
        const rebound = await this.rebindSessionRuntimeForModel(
          managed,
          resolvedDefaultModel,
          options,
        );
        if (!rebound && managed.runtimeSession) {
          await managed.runtimeSession.setModel(resolvedDefaultModel);
        }
        managed.model = resolvedDefaultModel;
        managed.routedFromModel = defaultPlan?.redirected
          ? defaultPlan.configured
          : undefined;
        managed.expandedFallbacks =
          defaultPlan && defaultPlan.expandedFallbacks.length > 0
            ? defaultPlan.expandedFallbacks
            : undefined;
        if (!rebound && !this.isSameModelRef(previousModel, resolvedDefaultModel)) {
          managed.pendingModelSwitchCompaction = true;
          if (!options?.internalFallback) {
            managed.pendingPrefixSnapshotRefresh = "model-switch";
            managed.prefixKnownState = undefined;
          }
        }
        managed.toolsDirty = true;
        if (managed.status !== "running") {
          if (!rebound && managed.pendingPrefixSnapshotRefresh === "model-switch" && managed.runtimeSession) {
            await this.refreshPrefixSnapshotLive(managed, "model-switch");
          } else {
            await this.refreshRuntimeToolsIfDirty(managed);
          }
        }
        const desiredThinking = isValidThinkingLevel(thinkingLevel)
          ? thinkingLevel
          : (this.resolveConfiguredThinkingLevel(resolvedDefaultModel) ??
            resolvedDefault.thinkingLevel);
        const nextThinking = await this.resolveEffectiveThinkingForModel(
          resolvedDefaultModel,
          desiredThinking,
        );
        if (nextThinking) {
          await managed.runtimeSession?.setThinkingLevel?.(nextThinking);
          managed.thinkingLevel = nextThinking;
          managed.thinkingSource = isValidThinkingLevel(thinkingLevel)
            ? "session"
            : "settings";
        } else {
          managed.thinkingLevel = undefined;
          managed.thinkingSource = "settings";
        }
      } else {
        managed.model = undefined;
      }
      if (managed.servedModel && managed.servedModel.via !== managed.model?.id) {
        managed.servedModel = undefined;
      }
      this.persistSessionSummary(managed);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
      return;
    }

    let effectiveTargetModel = model;
    let governedCandidateThinking: ThinkingLevel | undefined;
    let matchedGovernedCandidateSpec: string | undefined;
    let updateGovernedCandidate = false;

    if (managed.leadGoverned && !options?.internalFallback) {
      const candidateRuntimeId =
        this.getModelService()?.resolveRuntimeIdForModel?.(
          model,
          managed.runtimeId,
        ) ?? managed.runtimeId;
      const validated = await this.validateGovernedLeadModel(
        managed.cwd,
        model,
        isValidThinkingLevel(thinkingLevel) ? thinkingLevel : undefined,
        options?.operatorInitiated === true,
        candidateRuntimeId,
      );
      effectiveTargetModel = validated.model;
      governedCandidateThinking = validated.thinkingLevel;
      matchedGovernedCandidateSpec = validated.matchedCandidateSpec;
      updateGovernedCandidate = true;
    }

    const modelSvc = this.getModelService();
    let setModelPlan: ModelExecutionPlan | undefined;
    if (!options?.internalFallback && modelSvc?.resolveExecutionPlan) {
      setModelPlan = await modelSvc.resolveExecutionPlan(effectiveTargetModel, {
        preferredRuntimeId: managed.runtimeId,
      });
      effectiveTargetModel = setModelPlan.target;
    }
    const rebound = await this.rebindSessionRuntimeForModel(
      managed,
      effectiveTargetModel,
      options,
    );
    if (!rebound && modelSvc?.assertModelAvailable) {
      await modelSvc.assertModelAvailable(effectiveTargetModel, {
        runtimeId: managed.runtimeId,
      });
    }
    if (!rebound && managed.runtimeSession) {
      await managed.runtimeSession.setModel(effectiveTargetModel);
    }
    managed.model = effectiveTargetModel;
    if (!options?.internalFallback) {
      managed.routedFromModel = setModelPlan?.redirected
        ? setModelPlan.configured
        : undefined;
      managed.expandedFallbacks =
        setModelPlan && setModelPlan.expandedFallbacks.length > 0
          ? setModelPlan.expandedFallbacks
          : undefined;
    }
    if (!rebound && !this.isSameModelRef(previousModel, effectiveTargetModel)) {
      managed.pendingModelSwitchCompaction = true;
      if (!options?.internalFallback) {
        managed.pendingPrefixSnapshotRefresh = "model-switch";
        managed.prefixKnownState = undefined;
      }
    }
    managed.toolsDirty = true;
    if (managed.status !== "running") {
      if (!rebound && managed.pendingPrefixSnapshotRefresh === "model-switch" && managed.runtimeSession) {
        await this.refreshPrefixSnapshotLive(managed, "model-switch");
      } else {
        await this.refreshRuntimeToolsIfDirty(managed);
      }
    }
    managed.modelSource = options?.preserveAuto ? "auto" : "explicit";
    if (!options?.preserveAuto) {
      managed.leadRouting = undefined;
    }
    if (updateGovernedCandidate) {
      managed.governedLeadCandidate = matchedGovernedCandidateSpec;
    }
    if (managed.servedModel && managed.servedModel.via !== effectiveTargetModel.id) {
      managed.servedModel = undefined;
    }
    const hasExplicitThinking = isValidThinkingLevel(thinkingLevel);
    const desiredThinking = hasExplicitThinking
      ? thinkingLevel
      : (governedCandidateThinking ??
        this.resolveConfiguredThinkingLevel(effectiveTargetModel));
    const nextThinking = await this.resolveEffectiveThinkingForModel(
      effectiveTargetModel,
      desiredThinking,
    );
    if (nextThinking) {
      await managed.runtimeSession?.setThinkingLevel?.(nextThinking);
      managed.thinkingLevel = nextThinking;
      managed.thinkingSource = hasExplicitThinking ? "session" : "settings";
    } else {
      managed.thinkingLevel = undefined;
      managed.thinkingSource = "settings";
    }
    modelSvc?.recordRecentModel?.(
      effectiveTargetModel.provider
        ? `${effectiveTargetModel.provider}/${effectiveTargetModel.id}`
        : effectiveTargetModel.id,
    );
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
  }

  async setThinkingLevel(
    sessionId: string,
    level: ThinkingLevel,
  ): Promise<SessionSummary> {
    if (!isValidThinkingLevel(level)) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        `Invalid thinking level "${String(level)}"`,
        { level },
      );
    }
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    let effectiveLevel: ThinkingLevel = level;
    if (managed.model) {
      const refStr = managed.model.provider
        ? `${managed.model.provider}/${managed.model.id}`
        : managed.model.id;
      const { found, opened } = await this.lookupModelOpenedThinkingLevels(
        managed.model,
      );
      if (found) {
        if (opened.length === 0) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Model "${refStr}" does not expose adjustable thinking effort levels`,
            { model: refStr, level },
          );
        }
        if (opened.includes(level)) {
          effectiveLevel = level;
        } else if (level === "off" && opened.includes("none")) {
          effectiveLevel = "none";
        } else if (level === "none" && opened.includes("off")) {
          effectiveLevel = "off";
        } else {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Model "${refStr}" only exposes thinking levels: ${opened.join(" | ")}`,
            { model: refStr, level, allowedLevels: opened },
          );
        }
      }
    }
    await managed.runtimeSession?.setThinkingLevel?.(effectiveLevel);
    managed.thinkingLevel = effectiveLevel;
    managed.thinkingSource = "session";
    if (managed.parentSessionId || managed.metadata?.isSubagent === true) {
      await this.persistSessionChain(managed.id);
    } else {
      this.persistSessionSummary(managed);
    }
    const summary = this.toSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, summary);
    return summary;
  }

  async syncThinkingPreferences(): Promise<void> {
    for (const managed of this.sessions.values()) {
      if (managed.status === "disposed" || managed.thinkingSource !== "settings") {
        continue;
      }
      const desired = this.resolveConfiguredThinkingLevel(managed.model);
      const next = await this.resolveEffectiveThinkingForModel(
        managed.model,
        desired,
      );
      if (managed.thinkingLevel === next) {
        continue;
      }
      if (next) {
        await managed.runtimeSession?.setThinkingLevel?.(next);
      }
      managed.thinkingLevel = next;
      this.persistSessionSummary(managed);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    }
  }

  async setPermissionMode(
    sessionId: string,
    mode: PermissionMode,
  ): Promise<SessionSummary> {
    if (!isValidPermissionMode(mode)) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        `Invalid permission mode "${String(mode)}"`,
        { mode },
      );
    }
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    const sessionRuntime = this.getRuntimeService().get(managed.runtimeId);
    if (
      sessionRuntime &&
      !sessionRuntime.capabilities().permissionModes.includes(mode)
    ) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        `Runtime "${managed.runtimeId}" does not support permission mode "${mode}"`,
        { capability: "permissionModes", runtimeId: managed.runtimeId, mode },
      );
    }
    await managed.runtimeSession?.setPermissionMode?.(mode);
    managed.permissionMode = mode;
    managed.permissionSource = "session";
    if (managed.parentSessionId || managed.metadata?.isSubagent === true) {
      await this.persistSessionChain(managed.id);
    } else {
      this.persistSessionSummary(managed);
    }
    const summary = this.toSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, summary);
    if (mode === "turbo") {
      await this.autoResolveNonDangerousPendingApprovals(sessionId, managed);
    }
    return summary;
  }

  private async autoResolveNonDangerousPendingApprovals(
    sessionId: string,
    managed: ManagedSession,
  ): Promise<void> {
    const pending = [...managed.pendingApprovalDetails.values()];
    for (const rec of pending) {
      if (this.coreApprovals.has(rec.id)) {
        continue;
      }
      if (isDangerousApprovalRequest(rec.action, rec.detail)) {
        continue;
      }
      await this.respond(sessionId, rec.id, { kind: "allow", scope: "once" }).catch(
        () => {},
      );
    }
  }

  async setWorktreeMode(
    sessionId: string,
    enabled: boolean,
  ): Promise<SessionSummary> {
    const managed = this.requireSession(sessionId);
    if (managed.status === "disposed") {
      throw new AppError(
        "SESSION_DISPOSED",
        -32003,
        `Session "${sessionId}" is disposed`,
        { sessionId },
      );
    }
    // Any new prompt cancels a pending delayed rate-limit retry timer (and releases its waiting "running" status)
    if (this.rateLimitRetryTimers.has(sessionId)) {
      this.clearRateLimitRetry(sessionId);
      if (!managed.activePrompt && !managed.contextHandoffInProgress && managed.status === "running") {
        managed.status = "idle";
      }
    }
    this.assertWorktreeSwitchable(managed);
    if (!enabled && managed.worktree?.path) {
      throw new AppError(
        "WORKTREE_IN_USE",
        -32002,
        `Session "${sessionId}" already works in worktree "${managed.worktree.path}"`,
        { sessionId, path: managed.worktree.path },
      );
    }
    if (enabled) {
      const state = await this.resolveWorktreeState(
        resolveSessionProjectRoot(managed.cwd),
      );
      managed.worktree = managed.worktree?.path
        ? { ...state, path: managed.worktree.path, ...(managed.worktree.branch ? { branch: managed.worktree.branch } : {}) }
        : state;
      await managed.runtimeSession?.setAllowedWriteRoots?.([
        state.projectWorktreeDir,
      ]);
    } else {
      managed.worktree = undefined;
      managed.worktreeBaseline = undefined;
      managed.ownedWorktreeAddPaths = undefined;
      managed.reportedWorktreePaths = undefined;
      managed.worktreeInstructionSent = false;
      await managed.runtimeSession?.setAllowedWriteRoots?.([]);
    }
    if (managed.parentSessionId || managed.metadata?.isSubagent === true) {
      await this.persistSessionChain(managed.id);
    } else {
      this.persistSessionSummary(managed);
    }
    const summary = this.toSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, summary);
    return summary;
  }

  async syncDefaultPermissionMode(mode: PermissionMode): Promise<void> {
    for (const managed of this.sessions.values()) {
      if (managed.status === "disposed" || managed.permissionSource !== "settings") {
        continue;
      }
      if (managed.permissionMode === mode) {
        continue;
      }
      await managed.runtimeSession?.setPermissionMode?.(mode);
      managed.permissionMode = mode;
      this.persistSessionSummary(managed);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
      if (mode === "turbo") {
        await this.autoResolveNonDangerousPendingApprovals(managed.id, managed);
      }
    }
  }

  getSessionMetadata(
    sessionId: string,
  ): Readonly<Record<string, unknown>> | undefined {
    return this.sessions.get(sessionId)?.metadata;
  }

  registerForwardedApproval(
    reqId: ApprovalRequestId,
    childSessionId: string,
    agentId: string,
    parentSessionId?: string,
  ): void {
    this.forwardedApprovals.set(reqId, {
      childSessionId,
      agentId,
      ...(parentSessionId ? { parentSessionId } : {}),
    });
    const parent = parentSessionId ? this.sessions.get(parentSessionId) : undefined;
    if (!parent) return;
    this.refreshActivity(parent, Date.now(), false);
    // Re-check delivery so a request raised after the work was merged settles as well.
    if (parent.outcome) this.refreshSessionDeliveryInBackground(parent);
  }

  private clearForwardedApprovalsForChild(childSessionId: string): void {
    const now = Date.now();
    for (const [reqId, entry] of this.forwardedApprovals) {
      if (entry.childSessionId !== childSessionId) {
        continue;
      }
      this.forwardedApprovals.delete(reqId);
      this.clearApprovalTimeout(reqId);
      if (entry.parentSessionId) {
        const parent = this.sessions.get(entry.parentSessionId);
        if (parent?.pendingApprovals.delete(reqId)) {
          parent.pendingApprovalDetails.delete(reqId);
          if (parent.pendingApprovals.size === 0) {
            parent.lastApprovalAction = undefined;
          }
          this.refreshActivity(parent, now, true);
          this.emitActivityChanged(entry.parentSessionId);
        } else if (parent) {
          this.refreshActivity(parent, now, false);
        }
      }
      this.kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
        requestId: reqId,
        sessionId: childSessionId,
        status: "expired",
        childSessionId,
        ...(entry.parentSessionId
          ? { parentSessionId: entry.parentSessionId }
          : {}),
      } satisfies SessionApprovalResolvedPayload);
    }
  }

  /**
   * Emits an interactive approval card for a Core tool action regardless of the
   * session's current permissionMode (e.g. creating/enabling automations).
   */
  requestInteractiveApproval(
    sessionId: string,
    input: {
      readonly action: string;
      readonly detail?: Readonly<Record<string, unknown>>;
    },
  ): Promise<Decision> {
    const managed = this.requireSession(sessionId);
    const id = `appr_${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    // Core actions read only allow or deny, unless the caller says otherwise.
    const detail: Readonly<Record<string, unknown>> = {
      approvalGrant: "request",
      approvalNoteDropped: true,
      ...input.detail,
    } satisfies ApprovalEffects & Record<string, unknown>;
    managed.pendingApprovals.add(id);
    managed.pendingApprovalDetails.set(id, {
      id,
      sessionId,
      action: input.action,
      detail,
      createdAt: now,
    });
    managed.lastApprovalAction = input.action;
    this.refreshActivity(managed, now, true);
    this.emitActivityChanged(sessionId);

    const promise = new Promise<Decision>((resolve) => {
      this.coreApprovals.set(id, { sessionId, resolve });
    });

    this.handleApprovalRequested(managed, id, input.action, detail);

    this.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId,
      event: {
        type: "approval.request",
        id,
        action: input.action,
        detail,
      },
    } satisfies SessionRuntimeEventPayload);

    return promise;
  }

  private enrichHardGateDenyDecision(
    target: ManagedSession | undefined,
    req: ApprovalRequestId,
    decision: Decision,
  ): Decision {
    if (decision.kind !== "deny" || decision.reason || !target) {
      return decision;
    }
    const pending = target.pendingApprovalDetails.get(req);
    const rawDetail =
      pending?.detail && typeof pending.detail === "object"
        ? (pending.detail as { readonly toolName?: unknown; readonly input?: unknown })
        : undefined;
    const toolName =
      typeof rawDetail?.toolName === "string"
        ? rawDetail.toolName
        : pending?.action;
    if (!toolName) return decision;
    const input =
      rawDetail?.input && typeof rawDetail.input === "object"
        ? (rawDetail.input as Readonly<Record<string, unknown>>)
        : {};
    const customHardGates = this.getCustomHardGates(target.cwd);
    const sessionBranches = this.getSessionBranches(target.id);
    const gate = matchHardGate({
      toolName,
      input,
      cwd: target.cwd,
      allowedWriteRoots: this.getAllowedWriteRoots(target.id),
      ...(sessionBranches.length > 0 ? { sessionBranches } : {}),
      ...(customHardGates.length > 0 ? { customHardGates } : {}),
    });
    if (!gate.gated || gate.category !== "secret-read") {
      return decision;
    }
    return {
      kind: "deny",
      reason: `User denied secret/credential read. Do not retry with alternate commands. ${SECRET_READ_CONFIG_GUIDANCE_EN}`,
    };
  }

  async respond(
    sessionId: string,
    req: ApprovalRequestId,
    decision: Decision,
  ): Promise<{ readonly settled: boolean }> {
    this.clearApprovalTimeout(req);
    const coreApproval = this.coreApprovals.get(req);
    if (coreApproval) {
      this.coreApprovals.delete(req);
      const target = this.sessions.get(coreApproval.sessionId);
      const effectiveDecision = this.enrichHardGateDenyDecision(
        target,
        req,
        decision,
      );
      if (target?.pendingApprovals.delete(req)) {
        target.pendingApprovalDetails.delete(req);
        if (target.pendingApprovals.size === 0) {
          target.lastApprovalAction = undefined;
        }
        this.refreshActivity(target, Date.now(), true);
        this.emitActivityChanged(coreApproval.sessionId);
      }
      coreApproval.resolve(effectiveDecision);
      this.kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
        requestId: req,
        sessionId: coreApproval.sessionId,
        status: effectiveDecision.kind === "allow" ? "allowed" : "denied",
        decision: effectiveDecision,
      } satisfies SessionApprovalResolvedPayload);
      return { settled: true };
    }
    const forwarded = this.forwardedApprovals.get(req);
    if (forwarded) {
      if (this.inFlightApprovalResponses.has(req)) {
        return { settled: false };
      }
      this.inFlightApprovalResponses.add(req);
      this.forwardedApprovals.delete(req);
      const parentSid =
        forwarded.parentSessionId ??
        (forwarded.childSessionId !== sessionId ? sessionId : undefined);
      const parent = parentSid ? this.sessions.get(parentSid) : undefined;
      const child = this.sessions.get(forwarded.childSessionId);
      const pendingRec = child?.pendingApprovalDetails.get(req);
      const parentPendingRec = parent?.pendingApprovalDetails.get(req);
      const hadParentPending = Boolean(parent?.pendingApprovals.has(req));
      const effectiveDecision = this.enrichHardGateDenyDecision(
        child ?? parent,
        req,
        decision,
      );
      try {
        if (parentSid) {
          if (parent?.pendingApprovals.delete(req)) {
            parent.pendingApprovalDetails.delete(req);
            if (parent.pendingApprovals.size === 0) {
              parent.lastApprovalAction = undefined;
            }
            this.refreshActivity(parent, Date.now(), true);
            this.emitActivityChanged(parentSid);
          } else if (parent) {
            this.refreshActivity(parent, Date.now(), false);
          }
        }
        const agentsSvc = this.kernel.services.tryGet<AgentServiceLike>("agents");
        if (agentsSvc?.holdResolvedApproval) {
          const detailRecord =
            pendingRec?.detail &&
            typeof pendingRec.detail === "object" &&
            !Array.isArray(pendingRec.detail)
              ? (pendingRec.detail as Readonly<Record<string, unknown>>)
              : undefined;
          const res = await agentsSvc.holdResolvedApproval({
            agentId: forwarded.agentId,
            childSessionId: forwarded.childSessionId,
            ...(parentSid ? { parentSessionId: parentSid } : {}),
            requestId: req,
            action: pendingRec?.action ?? "",
            ...(detailRecord ? { detail: detailRecord } : {}),
            decision: effectiveDecision,
            resolvedAt: Date.now(),
          });
          if (!res.duplicate) {
            this.kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
              requestId: req,
              sessionId: forwarded.childSessionId,
              status: effectiveDecision.kind === "allow" ? "allowed" : "denied",
              decision: effectiveDecision,
              ...(parentSid ? { parentSessionId: parentSid } : {}),
              childSessionId: forwarded.childSessionId,
            } satisfies SessionApprovalResolvedPayload);
          }
          return { settled: !res.duplicate };
        }
        await this.respondDirect(forwarded.childSessionId, req, effectiveDecision, {
          parentSessionId: parentSid,
          childSessionId: forwarded.childSessionId,
        });
        this.kernel.events.emit("agent.approval.resolved", {
          agentId: forwarded.agentId,
          childSessionId: forwarded.childSessionId,
          ...(parentSid ? { parentSessionId: parentSid } : {}),
          requestId: req,
          decision: effectiveDecision,
        });
        return { settled: true };
      } catch (err) {
        this.forwardedApprovals.set(req, forwarded);
        if (parent && hadParentPending) {
          parent.pendingApprovals.add(req);
          if (parentPendingRec) {
            parent.pendingApprovalDetails.set(req, parentPendingRec);
            parent.lastApprovalAction = parentPendingRec.action;
          }
          this.refreshActivity(parent, Date.now(), true);
          if (parentSid) this.emitActivityChanged(parentSid);
        }
        throw err;
      } finally {
        this.inFlightApprovalResponses.delete(req);
      }
    }
    const agentsSvc = this.kernel.services.tryGet<AgentServiceLike>("agents");
    if (agentsSvc?.isApprovalHeld?.(req)) {
      // Idempotent duplicate response for an approval already held or delivered.
      return { settled: false };
    }
    if (this.inFlightApprovalResponses.has(req)) {
      // Idempotent duplicate while another caller is concurrently settling this approval.
      return { settled: false };
    }
    const managed = this.sessions.get(sessionId);
    const wasPending = Boolean(managed?.pendingApprovals.has(req));
    const effectiveDecision = this.enrichHardGateDenyDecision(
      managed,
      req,
      decision,
    );
    if (!wasPending) {
      await this.respondDirect(sessionId, req, effectiveDecision);
      return { settled: false };
    }
    this.inFlightApprovalResponses.add(req);
    try {
      await this.respondDirect(sessionId, req, effectiveDecision);
      return { settled: true };
    } finally {
      this.inFlightApprovalResponses.delete(req);
    }
  }

  /**
   * Delivers a previously held forwarded approval decision directly to the child
   * runtime once a concurrency slot has been acquired by `AgentService`.
   */
  async deliverForwardedApprovalResponse(
    childSessionId: string,
    req: ApprovalRequestId,
    decision: Decision,
    options?: {
      readonly parentSessionId?: string;
      readonly emitResolved?: boolean;
    },
  ): Promise<void> {
    await this.respondDirect(childSessionId, req, decision, {
      ...(options?.parentSessionId
        ? { parentSessionId: options.parentSessionId }
        : {}),
      childSessionId,
      emitResolved: options?.emitResolved ?? false,
    });
  }

  private async respondDirect(
    sessionId: string,
    req: ApprovalRequestId,
    decision: Decision,
    forwardedContext?: {
      readonly parentSessionId?: string;
      readonly childSessionId?: string;
      readonly emitResolved?: boolean;
    },
  ): Promise<void> {
    const managed = this.requireSession(sessionId);
    const caps = this.getRuntimeCapabilities(managed.runtimeId);
    if (!caps.approvalCallback) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        `Runtime "${managed.runtimeId}" does not support approval callbacks`,
        { capability: "approvalCallback", runtimeId: managed.runtimeId },
      );
    }
    if (!managed.runtimeSession) {
      throw new AppError(
        "SESSION_NOT_FOUND",
        -32001,
        `Session "${sessionId}" has no active runtime approval pending`,
        { sessionId },
      );
    }
    await managed.runtimeSession.respond(req, decision);
    if (managed.pendingApprovals.delete(req)) {
      managed.pendingApprovalDetails.delete(req);
      if (managed.pendingApprovals.size === 0) {
        managed.lastApprovalAction = undefined;
      }
      this.refreshActivity(managed, Date.now(), true);
      this.emitActivityChanged(sessionId);
    }
    if (forwardedContext?.emitResolved !== false) {
      this.kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
        requestId: req,
        sessionId,
        status: decision.kind === "allow" ? "allowed" : "denied",
        decision,
        ...(forwardedContext?.parentSessionId
          ? { parentSessionId: forwardedContext.parentSessionId }
          : {}),
        ...(forwardedContext?.childSessionId
          ? { childSessionId: forwardedContext.childSessionId }
          : {}),
      } satisfies SessionApprovalResolvedPayload);
    }
  }

  listPendingApprovals(sessionId?: string): readonly PendingApprovalRecord[] {
    if (sessionId) {
      const managed = this.sessions.get(sessionId);
      if (!managed) return [];
      return [
        ...managed.pendingApprovalDetails.values(),
        ...this.listTeammateApprovals(sessionId),
      ].sort((a, b) => a.createdAt - b.createdAt);
    }
    const all: PendingApprovalRecord[] = [];
    for (const managed of this.sessions.values()) {
      for (const rec of managed.pendingApprovalDetails.values()) {
        all.push(rec);
      }
    }
    return all.sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Releases the underlying runtime session and MCP bridge resources while
   * keeping the session summary and persisted event transcript intact so
   * expired or terminated subagents remain inspectable in UI and CLI.
   */
  private clearCoreApprovalsForSession(sessionId: string, reason: string): void {
    const managed = this.sessions.get(sessionId);
    for (const [reqId, entry] of this.coreApprovals) {
      if (entry.sessionId !== sessionId) continue;
      this.coreApprovals.delete(reqId);
      this.clearApprovalTimeout(reqId);
      managed?.pendingApprovals.delete(reqId);
      managed?.pendingApprovalDetails.delete(reqId);
      entry.resolve({ kind: "deny", reason, automatic: true });
      this.kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
        requestId: reqId,
        sessionId,
        status: "expired",
      } satisfies SessionApprovalResolvedPayload);
    }
    if (managed && managed.pendingApprovals.size === 0) {
      managed.lastApprovalAction = undefined;
    }
  }

  private clearPendingApprovalsForSession(
    managed: ManagedSession,
    reason: string,
  ): boolean {
    const hadAny =
      managed.pendingApprovals.size > 0 || managed.pendingApprovalDetails.size > 0;
    this.clearCoreApprovalsForSession(managed.id, reason);
    this.clearApprovalTimeoutsForSession(managed.id);
    const remainingIds = [...managed.pendingApprovals];
    if (remainingIds.length > 0 || managed.pendingApprovalDetails.size > 0) {
      managed.pendingApprovals.clear();
      managed.pendingApprovalDetails.clear();
      managed.lastApprovalAction = undefined;
      for (const reqId of remainingIds) {
        this.kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
          requestId: reqId,
          sessionId: managed.id,
          status: "expired",
        } satisfies SessionApprovalResolvedPayload);
      }
    } else if (managed.pendingApprovals.size === 0) {
      managed.lastApprovalAction = undefined;
    }
    this.clearForwardedApprovalsForChild(managed.id);
    return hadAny;
  }

  async releaseRuntimeSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.status === "disposed") {
      return;
    }
    const clearedApprovals = this.clearPendingApprovalsForSession(
      managed,
      "Session runtime released",
    );
    if (clearedApprovals) {
      this.refreshActivity(managed, Date.now(), true);
    }
    while (managed.activePrompt || managed.contextHandoffInProgress) {
      if (this.isSessionDisposed(managed)) {
        return;
      }
      const handoff = managed.contextHandoffInProgress;
      if (handoff) {
        await handoff.catch(ignoreError("releaseRuntime.awaitHandoff"));
        continue;
      }
      const active = managed.activePrompt;
      if (active) {
        try {
          await managed.runtimeSession?.abort();
        } catch (err: unknown) {
          logIgnoredError("releaseRuntime.abort", err);
        }
        await active.catch(ignoreError("releaseRuntime.awaitActiveTurn"));
      }
    }
    if (this.isSessionDisposed(managed)) {
      return;
    }
    try {
      await managed.runtimeSession?.dispose();
    } catch (err: unknown) {
      logIgnoredError("releaseRuntime.dispose", err);
    } finally {
      managed.runtimeSession = undefined;
      managed.mcpBridgeDisposer?.();
      managed.mcpBridgeDisposer = undefined;
      managed.mcpBridgeSession = undefined;
      defaultSessionFileLedger.invalidateSession(sessionId);
      if (managed.status === "running") {
        managed.status = "idle";
      }
      this.persistSessionSummary(managed);
      this.emitActivityChanged(sessionId);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    }
  }

  async disposeSession(
    sessionId: string,
    options?: { readonly keepPersisted?: boolean },
  ): Promise<SessionDisposeResult> {
    const managed = this.sessions.get(sessionId);
    if (!managed) {
      return { ok: true };
    }
    // Capture own runtime refs before disposal mutates runtimeSession/rollbackUndo.
    const ownRuntimeRefs: StorageSessionRef[] = [];
    const ownRefKeys: string[] = [];
    const addOwnRef = (rtId: string | undefined, rtSid: string | undefined) => {
      if (!rtId || !rtSid) return;
      const key = `${rtId}\0${rtSid}`;
      if (ownRefKeys.includes(key)) return;
      ownRefKeys.push(key);
      ownRuntimeRefs.push({ runtimeId: rtId, runtimeSessionId: rtSid });
    };
    addOwnRef(managed.runtimeId, managed.runtimeSessionId ?? managed.id);
    if (managed.runtimeSession?.ref) {
      addOwnRef(managed.runtimeSession.ref.runtimeId, managed.runtimeSession.ref.sessionId);
    }
    if (managed.rollbackUndo) {
      if (managed.rollbackUndo.previousRuntimeRef) {
        addOwnRef(
          managed.rollbackUndo.previousRuntimeRef.runtimeId,
          managed.rollbackUndo.previousRuntimeRef.runtimeSessionId,
        );
      }
      addOwnRef(managed.runtimeId, managed.id);
      const pos = managed.rollbackUndo.runtimePosition as
        | { readonly sessionId?: unknown }
        | undefined;
      if (pos && typeof pos === "object" && typeof pos.sessionId === "string") {
        addOwnRef(managed.runtimeId, pos.sessionId);
      }
    }
    for (const k of ownRefKeys) {
      this.disposingRuntimeRefs.add(k);
    }
    let releasedRuntimeBytes = 0;

    if (!options?.keepPersisted) {
      const agents = this.kernel.services.tryGet<AgentServiceLike>("agents");
      if (agents?.killAll) {
        // The parent (and its descendants) is being torn down: never enqueue
        // terminal cards into an inbox that is about to be disposed (R7).
        await agents
          .killAll({
            sessionId,
            deliverToParent: false,
            termination: {
              by: "system",
              trigger: "dispose",
              reason: "Session disposed",
            },
          })
          .catch(() => {});
      }
      if (agents?.purgeBySession) {
        await agents.purgeBySession(sessionId).catch(() => {});
      }
      const descendants = this.collectDescendantSessions(sessionId, {
        includeDisposed: true,
      });
      for (const child of [...descendants].reverse()) {
        const childRes = await this.disposeSession(child.id, options);
        releasedRuntimeBytes += childRes.releasedRuntimeBytes ?? 0;
      }
    }
    managed.status = "disposed";
    this.cancelAutoArchiveCheck(sessionId);
    managed.pendingHandoffSettlement = undefined;
    this.clearStallState(managed);
    this.clearCoreApprovalsForSession(sessionId, "Session disposed");
    this.clearApprovalTimeoutsForSession(sessionId);
    if (!options?.keepPersisted) {
      this.cancelPendingAsksForSession(sessionId);
    }
    managed.pendingApprovals.clear();
    managed.pendingApprovalDetails.clear();
    this.clearForwardedApprovalsForChild(sessionId);
    this.emitActivityChanged(sessionId);

    const active = managed.activePrompt;
    if (active) {
      try {
        await managed.runtimeSession?.abort();
      } catch (err: unknown) {
        logIgnoredError("dispose.abort", err);
      }
      await active.catch(ignoreError("dispose.awaitActiveTurn"));
    }
    const handoff = managed.contextHandoffInProgress;
    if (handoff) {
      try {
        await managed.runtimeSession?.abort();
      } catch (err: unknown) {
        logIgnoredError("dispose.abortHandoff", err);
      }
      await handoff.catch(ignoreError("dispose.awaitHandoff"));
    }
    if (managed.pendingOpaqueWriteSnapshots?.size) {
      for (const pending of managed.pendingOpaqueWriteSnapshots.values()) {
        this.addOpaqueWriteRoot(managed, pending.cwd);
      }
      managed.pendingOpaqueWriteSnapshots = undefined;
    }
    await Promise.allSettled([...(managed.opaqueWriteFinishes ?? [])]);

    let cleanupResult: {
      readonly removed: boolean;
      readonly branchDeleted: boolean;
      readonly retained?: SessionWorktreeRetainedInfo;
      readonly error?: string;
    } = { removed: false, branchDeleted: false };

    try {
      await managed.runtimeSession?.dispose();
    } finally {
      managed.mcpBridgeDisposer?.();
      managed.mcpBridgeDisposer = undefined;
      managed.mcpBridgeSession = undefined;
      const bashJobs =
        this.kernel.services.tryGet<{
          disposeSessionJobs?(sessionId: string): number;
        }>("bashJobs") ??
        this.kernel.services.tryGet<{
          disposeSessionJobs?(sessionId: string): number;
        }>("bash.jobs");
      bashJobs?.disposeSessionJobs?.(sessionId);
      if (options?.keepPersisted) {
        this.persistedSessionIds.add(sessionId);
        for (const k of ownRefKeys) {
          this.persistedOnlyRuntimeRefs.add(k);
        }
      } else {
        this.disposedSessionIds.add(sessionId);
        this.persistedSessionIds.delete(sessionId);
        this.dirtySessionPersistIds.delete(sessionId);
      }
      this.unregisterManagedSession(sessionId);
      for (const k of ownRefKeys) {
        this.disposingRuntimeRefs.delete(k);
      }
      defaultSessionFileLedger.invalidateSession(sessionId);
      this.hardGateOnceGrants.delete(sessionId);
      this.clearRateLimitRetry(sessionId);
      this.searchIndexCursor.delete(sessionId);
      if (!options?.keepPersisted) {
        const inbox = this.kernel.services.tryGet<SessionInboxDisposeHandler>("inbox");
        if (inbox) {
          await inbox
            .handleDisposedSession(sessionId, managed.parentSessionId)
            .catch(ignoreError("dispose.inboxReroute"));
        }
        const store = this.getStore();
        if (store) {
          await store.kv
            .delete(`${SESSION_KV_PREFIX}${sessionId}`)
            .catch(ignoreError("dispose.kvDelete"));
          for (const auxPrefix of [
            "status.usage:",
            "session.todo:",
            "session.plan:",
            "team_mode:",
            "team_rigor:",
            "team_plan:",
            "team_events:",
            "team-alert:",
            "agent:silence_watch:",
            CACHE_INVALIDATION_KV_PREFIX,
            CACHE_FINGERPRINT_KV_PREFIX,
            SMART_SHAKE_DECISIONS_KV_PREFIX,
          ]) {
            await store.kv
              .delete(`${auxPrefix}${sessionId}`)
              .catch(ignoreError("dispose.auxKvDelete"));
          }
          const keysToPrune = new Set<string>();
          const currentBlobKey =
            managed.prefixSnapshotBlobKey ??
            (managed.prefixSnapshot
              ? prefixSnapshotBlobKey(managed.prefixSnapshot)
              : undefined);
          if (currentBlobKey) keysToPrune.add(currentBlobKey);
          for (const retiredKey of managed.retiredPrefixSnapshotBlobKeys ?? []) {
            keysToPrune.add(retiredKey);
          }
          managed.retiredPrefixSnapshotBlobKeys?.clear();
          for (const blobKey of keysToPrune) {
            await this.pruneOrphanPrefixSnapshotBlob(store, blobKey, sessionId);
          }
          await store.events
            .deleteFromSeq?.(sessionId, 0)
            ?.catch(ignoreError("dispose.eventsDelete"));
          await store.inbox
            ?.clear(sessionId, { includeDelivered: true })
            .catch(ignoreError("dispose.inboxClear"));
          await store.sessionSearch
            ?.remove(sessionId)
            .catch(ignoreError("dispose.searchRemove"));
        }
        await this.getGitService()
          .cleanupSessionSnapshots(managed.cwd, sessionId)
          .catch(ignoreError("dispose.cleanupSnapshots"));
        cleanupResult = await this.cleanupSessionWorktree(managed, "dispose");
        if (cleanupResult.retained) {
          this.logWorktreeRetained([managed], cleanupResult.retained, cleanupResult.error);
          managed.worktreeRetained = cleanupResult.retained;
        }
        const storageSvc = this.kernel.services.tryGet<{
          releaseSessionRefs?(refs: readonly StorageSessionRef[]): Promise<number>;
        }>("storage");
        if (storageSvc?.releaseSessionRefs && ownRuntimeRefs.length > 0) {
          releasedRuntimeBytes += await storageSvc
            .releaseSessionRefs(ownRuntimeRefs)
            .catch(() => 0);
        }
      }
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    }
    return {
      ok: true,
      ...(cleanupResult.removed ? { worktreeRemoved: true } : {}),
      ...(cleanupResult.branchDeleted ? { worktreeBranchDeleted: true } : {}),
      ...(cleanupResult.retained
        ? { worktreeRetained: cleanupResult.retained }
        : {}),
      ...(releasedRuntimeBytes > 0 ? { releasedRuntimeBytes } : {}),
    };
  }

  private readonly realpathCache = new Map<
    string,
    { readonly real: string; readonly at: number }
  >();

  private safeRealpath(targetPath: string): string {
    const resolved = path.resolve(expandHomePath(targetPath));
    const now = Date.now();
    const cached = this.realpathCache.get(resolved);
    if (cached && now - cached.at < 10_000) {
      return cached.real;
    }
    try {
      const real = fs.realpathSync(resolved);
      if (this.realpathCache.size >= 2048 && !this.realpathCache.has(resolved)) {
        const oldest = this.realpathCache.keys().next().value;
        if (oldest !== undefined) this.realpathCache.delete(oldest);
      }
      this.realpathCache.set(resolved, { real, at: now });
      return real;
    } catch {
      return realpathLoose(resolved);
    }
  }

  private hasSessionWorktreeOwnershipPath(
    s: ManagedSession,
    targetReal: string,
  ): boolean {
    if (s.ownedWorktreeAddPaths) {
      for (const p of s.ownedWorktreeAddPaths) {
        if (this.safeRealpath(p) === targetReal) return true;
      }
    }
    if (s.reportedWorktreePaths) {
      for (const p of s.reportedWorktreePaths) {
        if (this.safeRealpath(p) === targetReal) return true;
      }
    }
    if (s.pendingWorktreePaths) {
      for (const paths of s.pendingWorktreePaths.values()) {
        for (const p of paths) {
          if (this.safeRealpath(p) === targetReal) return true;
        }
      }
    }
    return false;
  }

  private findReferencingSessions(
    worktreePath: string,
    excludeSessionId?: string,
  ): ManagedSession[] {
    const targetReal = this.safeRealpath(worktreePath);
    const targetBase = path.basename(targetReal);
    const matches: ManagedSession[] = [];
    for (const s of this.sessions.values()) {
      if (s.status === "disposed" || s.id === excludeSessionId) {
        continue;
      }
      const sWtPath = s.worktree?.path
        ? this.safeRealpath(s.worktree.path)
        : undefined;
      const sCwd = s.cwd ? this.safeRealpath(s.cwd) : undefined;
      if (sWtPath === targetReal || sCwd === targetReal) {
        matches.push(s);
        continue;
      }
      if (!s.archived && this.hasSessionWorktreeOwnershipPath(s, targetReal)) {
        matches.push(s);
        continue;
      }
      // Protect an active (unarchived) session's expected `<projectWorktreeDir>/issue-<N>`
      // worktree even before one-shot `worktree.path` binding finishes (or across a Core
      // restart), so concurrent sibling sessions and scheduled `pruneWorktrees` never
      // steal or delete a live session's worktree.
      if (!s.archived && s.worktree?.enabled && !s.worktree.path) {
        const projReal = this.safeRealpath(s.worktree.projectWorktreeDir);
        const rel = path.relative(projReal, targetReal);
        const isDirectChild =
          Boolean(rel) &&
          !rel.startsWith("..") &&
          !path.isAbsolute(rel) &&
          !rel.includes(path.sep);
        if (isDirectChild) {
          const suggested = s.worktree.suggestedBranch?.trim();
          const suggestedBase = suggested
            ? path.basename(suggested)
            : undefined;
          const metaIssues = this.readMetadataIssueNumbers(s.metadata);
          const matchesSuggested =
            Boolean(suggestedBase) &&
            (targetBase === suggestedBase ||
              (suggestedBase!.startsWith("issue-") &&
                targetBase.startsWith(`${suggestedBase}-`)));
          const matchesMetaIssue = metaIssues.some(
            (n) =>
              targetBase === `issue-${n}` ||
              targetBase.startsWith(`issue-${n}-`) ||
              targetBase.startsWith(`${n}-`),
          );
          if (matchesSuggested || matchesMetaIssue) {
            matches.push(s);
          }
        }
      }
    }
    return matches;
  }

  /**
   * Proof that a clean worktree whose commits look unpushed is merged: its content is on the
   * freshly fetched default branch, or a merged PR ends at exactly its HEAD. Anything
   * uncertain (failed fetch or lookup, timeout, unknown PR head) yields `undefined`.
   */
  private async findWorktreeMergeEvidence(
    repoRoot: string,
    worktreePath: string,
    check: WorktreeMergeCheck,
  ): Promise<
    | { readonly inspected: GitWorktreeInspectResult; readonly approvedHeadSha: string }
    | undefined
  > {
    const clean = await this.inspectCleanWorktree(repoRoot, worktreePath, check);
    if (!clean) return undefined;
    const { inspected, headSha } = clean;
    const merged =
      inspected.unpushedCommits === 0 ||
      (await this.getGitService().isSquashMerged(worktreePath, inspected)) ||
      (await this.hasMergedPrAtHead(repoRoot, worktreePath, clean, check));
    return merged ? { inspected, approvedHeadSha: headSha } : undefined;
  }

  /**
   * Which of these worktrees are clean and have their commits merged into origin's default
   * branch or through a merged PR that ends at exactly their HEAD. Being pushed is not enough,
   * and neither is a HEAD still at `baseCommit`: its changes were never committed. For a
   * worktree that is gone, only a merged PR ending at its `removedHead` counts.
   */
  async findMergedWorktrees(
    worktrees: readonly {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly baseCommit: string;
      readonly removedHead?: { readonly sha: string; readonly branch?: string };
    }[],
  ): Promise<readonly boolean[]> {
    const originDefaultByRepo: OriginDefaultByRepo = new Map();
    const results: boolean[] = [];
    for (const { repoRoot, worktreePath, baseCommit, removedHead } of worktrees) {
      const check = createWorktreeMergeCheck(originDefaultByRepo);
      if (!fs.existsSync(worktreePath)) {
        results.push(
          removedHead !== undefined &&
            (await this.isRemovedHeadMerged(repoRoot, removedHead, check)),
        );
        continue;
      }
      const clean = await this.inspectCleanWorktree(repoRoot, worktreePath, check);
      results.push(
        clean !== undefined &&
          clean.headSha !== baseCommit &&
          (clean.inspected.merged ||
            (await this.getGitService().isSquashMerged(worktreePath, clean.inspected)) ||
            (await this.hasMergedPrAtHead(repoRoot, worktreePath, clean, check))),
      );
    }
    return results;
  }

  private async isRemovedHeadMerged(
    repoRoot: string,
    head: { readonly sha: string; readonly branch?: string },
    check: WorktreeMergeCheck,
  ): Promise<boolean> {
    const { defaultBranch, remoteUrl } =
      await this.getGitService().resolveSharedWorktreeInspectContext(repoRoot);
    if (!defaultBranch) return false;
    return this.isPrMergedAt(
      {
        repoRoot,
        worktreePath: repoRoot,
        branch: head.branch ?? "HEAD",
        headSha: head.sha,
        defaultBranch: defaultBranch.localName,
        ...(remoteUrl ? { remoteUrl } : {}),
      },
      check,
    );
  }

  /** Inspects a worktree against origin's fresh default branch; `undefined` unless it is clean. */
  private async inspectCleanWorktree(
    repoRoot: string,
    worktreePath: string,
    check: WorktreeMergeCheck,
  ): Promise<CleanWorktree | undefined> {
    const git = this.getGitService();
    const key = this.safeRealpath(repoRoot);
    let refresh = check.originDefaultByRepo.get(key);
    if (!refresh) {
      refresh = git.refreshOriginDefaultBranch(repoRoot, check.signal);
      check.originDefaultByRepo.set(key, refresh);
    }
    const defaultBranch = await settleBefore(refresh, check.signal);
    if (!defaultBranch) return undefined;

    const inspected = await git.worktreeInspect(worktreePath, { defaultBranch });
    const { headSha } = inspected;
    if (
      !inspected.exists ||
      inspected.gitError ||
      inspected.dirty ||
      inspected.untracked ||
      !headSha
    ) {
      return undefined;
    }
    return { inspected, headSha, defaultBranch };
  }

  private hasMergedPrAtHead(
    repoRoot: string,
    worktreePath: string,
    { inspected, headSha, defaultBranch }: CleanWorktree,
    check: WorktreeMergeCheck,
  ): Promise<boolean> {
    return this.isPrMergedAt(
      {
        repoRoot,
        worktreePath,
        branch: inspected.branch ?? "HEAD",
        headSha,
        defaultBranch: defaultBranch.localName,
        ...(inspected.remoteUrl ? { remoteUrl: inspected.remoteUrl } : {}),
      },
      check,
    );
  }

  private async isPrMergedAt(
    input: SessionDeliveryPrCheckInput & { readonly headSha: string },
    check: WorktreeMergeCheck,
  ): Promise<boolean> {
    const lookup = await settleBefore(this.lookupDeliveryPr(input), check.signal);
    if (!lookup || "error" in lookup) return false;
    return lookup.pr?.state === "merged" && lookup.pr.headSha === input.headSha;
  }

  private isRetainedFor(managed: ManagedSession, retained: SessionWorktreeRetainedInfo): boolean {
    const known = managed.worktreeRetained;
    return (
      known?.reason === retained.reason &&
      this.safeRealpath(known.path) === this.safeRealpath(retained.path)
    );
  }

  /** Logs why a worktree is kept, unless one of the sessions already carries that reason. */
  private logWorktreeRetained(
    sessions: readonly ManagedSession[],
    retained: SessionWorktreeRetainedInfo,
    error?: string,
  ): void {
    if (sessions.some((s) => this.isRetainedFor(s, retained))) return;
    console.debug(
      `[session-service] kept worktree ${retained.path}: ${retained.reason}${error ? ` (${error})` : ""}`,
    );
  }

  /** Records on the archived sessions of a worktree why cleanup kept it. */
  private recordWorktreeRetained(
    sessions: Iterable<ManagedSession>,
    retained: SessionWorktreeRetainedInfo,
    error?: string,
  ): void {
    const archived = [...sessions].filter((s) => s.archived && s.status !== "disposed");
    if (archived.length === 0) return;
    this.logWorktreeRetained(archived, retained, error);
    for (const s of archived) {
      if (this.isRetainedFor(s, retained)) continue;
      s.worktreeRetained = retained;
      this.persistSessionSummary(s);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(s));
    }
  }

  /** Updates the archived sessions of a worktree that no longer exists. */
  private recordWorktreeGone(
    sessions: Iterable<ManagedSession>,
    worktreePath: string,
    repoRoot: string,
  ): void {
    const pathReal = this.safeRealpath(worktreePath);
    for (const s of sessions) {
      if (!s.archived || s.status === "disposed") continue;
      const isProject = this.safeRealpath(s.projectCwd) === pathReal;
      if (!isProject && !s.worktreeRetained) continue;
      if (isProject) s.projectCwd = repoRoot;
      s.worktreeRetained = undefined;
      this.persistSessionSummary(s);
      this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(s));
    }
  }

  /** Updates the sessions of a worktree that a scan kept. */
  private recordScanRetained(
    entry: { readonly path: string; readonly branch?: string },
    reason: WorktreeRetainReason,
    options: { readonly due: boolean; readonly error?: string },
  ): void {
    const refs = this.findReferencingSessions(entry.path);
    // Still inside `archivedDays`: recording a reason would skip the rest of the wait.
    if (reason === "in_use" && refs.every((s) => s.archived)) return;
    this.recordWorktreeRetained(
      options.due ? refs : refs.filter((s) => s.worktreeRetained),
      {
        path: entry.path,
        ...(entry.branch ? { branch: entry.branch } : {}),
        reason,
      },
      options.error,
    );
  }

  private async cleanupSessionWorktree(
    managed: ManagedSession,
    trigger: "dispose" | "archive",
    batchCtx?: BatchWorktreeCleanupContext,
    mergeCheck?: WorktreeMergeCheck,
  ): Promise<{
    readonly removed: boolean;
    readonly branchDeleted: boolean;
    readonly retained?: SessionWorktreeRetainedInfo;
    /** Detail for `retained.reason === "remove_failed"`. */
    readonly error?: string;
    /** Repository of the worktree, set when the worktree no longer exists. */
    readonly goneFrom?: string;
  }> {
    let wtPath = managed.worktree?.path;
    let repoRoot = managed.worktree?.repoRoot;
    const policy = resolveWorktreeCleanupConfig(this.getConfigStore()?.read());
    if (trigger === "dispose" && !policy.onDispose) {
      return { removed: false, branchDeleted: false };
    }
    if (trigger === "archive" && !policy.onArchive) {
      return { removed: false, branchDeleted: false };
    }

    const git = this.getGitService();
    const getManagedChecker = (targetRepoRoot: string) => {
      if (!batchCtx) {
        return git.createManagedWorktreeChecker(targetRepoRoot);
      }
      const key = this.safeRealpath(targetRepoRoot);
      let pending = batchCtx.managedCheckerByRepo.get(key);
      if (!pending) {
        pending = git.createManagedWorktreeChecker(targetRepoRoot);
        batchCtx.managedCheckerByRepo.set(key, pending);
      }
      return pending;
    };
    const getWorktreeList = (targetRepoRoot: string) => {
      if (!batchCtx) {
        return git.worktreeList(targetRepoRoot).catch(() => null);
      }
      const key = this.safeRealpath(targetRepoRoot);
      let pending = batchCtx.worktreeListByRepo.get(key);
      if (!pending) {
        pending = git.worktreeList(targetRepoRoot).catch(() => null);
        batchCtx.worktreeListByRepo.set(key, pending);
      }
      return pending;
    };
    const getSharedInspectCtx = (targetRepoRoot: string) => {
      if (!batchCtx) {
        return git.resolveSharedWorktreeInspectContext(targetRepoRoot);
      }
      const key = this.safeRealpath(targetRepoRoot);
      let pending = batchCtx.sharedInspectByRepo.get(key);
      if (!pending) {
        pending = git.resolveSharedWorktreeInspectContext(targetRepoRoot);
        batchCtx.sharedInspectByRepo.set(key, pending);
      }
      return pending;
    };

    if ((!wtPath || !repoRoot) && managed.cwd) {
      try {
        const resolved = await git.resolveRepoRoot(managed.cwd);
        if (resolved.isRepo) {
          const isManagedCwd = await getManagedChecker(resolved.repoRoot);
          if (isManagedCwd(managed.cwd)) {
            wtPath = managed.cwd;
            repoRoot = resolved.repoRoot;
          }
        }
      } catch {
        // Not a git worktree; nothing to clean up.
      }
    }
    if (!wtPath || !repoRoot) {
      return { removed: false, branchDeleted: false };
    }

    const branch = managed.worktree?.branch;
    const gone = { removed: false, branchDeleted: false, goneFrom: repoRoot };
    const retain = (reason: WorktreeRetainReason, error?: string) => {
      // Another archive or scan may have removed it while this one was checking.
      if (reason !== "not_managed" && !fs.existsSync(wtPath)) return gone;
      return {
        removed: false,
        branchDeleted: false,
        retained: {
          path: wtPath,
          ...(branch ? { branch } : {}),
          reason,
        },
        ...(error ? { error } : {}),
      };
    };

    try {
      // Invariant 2: only delete Mira-managed worktree directories, never main checkout or user manual worktrees.
      const isManagedPath = await getManagedChecker(repoRoot);
      if (!isManagedPath(wtPath)) {
        return retain("not_managed");
      }

      // Invariant 3: never delete worktrees used by another running or active session.
      const others = this.findReferencingSessions(wtPath, managed.id);
      if (others.some((s) => this.isSessionBusyForCleanup(s))) {
        return retain("running");
      }
      if (others.some((s) => !s.archived)) {
        return retain("in_use");
      }

      // Respect git worktree lock and main checkout flags.
      const wtList = await getWorktreeList(repoRoot);
      const wtReal = this.safeRealpath(wtPath);
      const entry = wtList?.worktrees.find(
        (e) => this.safeRealpath(e.path) === wtReal,
      );
      if (entry?.isMain) {
        return retain("main_checkout");
      }
      if (entry?.locked) {
        return retain("locked");
      }

      // Invariant 1: check dirty, untracked, unpushed commits.
      const sharedInspectCtx = batchCtx
        ? await getSharedInspectCtx(repoRoot)
        : undefined;
      let inspected = await git.worktreeInspect(wtPath, sharedInspectCtx);
      if (!inspected.exists) {
        await git.worktreePrune(repoRoot).catch(ignoreError("worktreeCleanup.prune"));
        return gone;
      }
      if (inspected.dirty) {
        return retain("dirty");
      }
      if (inspected.untracked) {
        return retain("untracked");
      }
      let approvedHeadSha: string | undefined;
      if (
        inspected.unpushedCommits > 0 &&
        !(await git.isSquashMerged(wtPath, inspected))
      ) {
        const evidence =
          mergeCheck && (await this.findWorktreeMergeEvidence(repoRoot, wtPath, mergeCheck));
        if (!evidence) {
          return retain("unpushed");
        }
        ({ inspected, approvedHeadSha } = evidence);
      }

      // All safety invariants satisfied: remove worktree (and optionally branch per Invariant 4).
      const defaultBranch =
        inspected.defaultBranchRef && inspected.defaultBranch
          ? {
              ref: inspected.defaultBranchRef,
              localName: inspected.defaultBranch,
            }
          : sharedInspectCtx?.defaultBranch;
      const rmRes = await git.worktreeRemove(repoRoot, wtPath, {
        deleteBranch: policy.deleteBranch,
        branch: branch ?? inspected.branch,
        inspected,
        ...(defaultBranch ? { defaultBranch } : {}),
        ...(approvedHeadSha ? { approvedHeadSha } : {}),
        verifyCleanBeforeRemove: true,
        recheck: () => {
          // Restored while the checks above were running.
          if (trigger === "archive" && !managed.archived) {
            return "in_use";
          }
          const latestOthers = this.findReferencingSessions(wtPath, managed.id);
          if (latestOthers.some((s) => this.isSessionBusyForCleanup(s))) {
            return "running";
          }
          if (latestOthers.some((s) => !s.archived)) {
            return "in_use";
          }
          return undefined;
        },
      });
      if (!rmRes.removed) {
        return retain(
          (rmRes.skippedReason as WorktreeRetainReason | undefined) ?? "remove_failed",
          rmRes.error,
        );
      }
      return {
        removed: true,
        branchDeleted: rmRes.branchDeleted,
        goneFrom: repoRoot,
      };
    } catch (err: unknown) {
      // Invariant 5: fail-open — never block session archive/dispose.
      return retain("remove_failed", err instanceof Error ? err.message : String(err));
    }
  }

  async listWorktreesWithStatus(cwd: string): Promise<GitWorktreeListResult> {
    const git = this.getGitService();
    const [list, repoInfo] = await Promise.all([
      git.worktreeList(cwd),
      git.resolveRepoRoot(cwd),
    ]);
    const { isRepo, repoRoot } = repoInfo;
    if (!isRepo) {
      return list;
    }

    const [isManagedPath, sharedInspectCtx] = await Promise.all([
      git.createManagedWorktreeChecker(repoRoot),
      git.resolveSharedWorktreeInspectContext(repoRoot),
    ]);

    // Build realpath -> referencing active sessions index in O(S) once instead of O(W × S).
    const refsByRealPath = new Map<string, ManagedSession[]>();
    const addRef = (realPath: string, session: ManagedSession) => {
      const bucket = refsByRealPath.get(realPath);
      if (!bucket) {
        refsByRealPath.set(realPath, [session]);
      } else if (bucket[bucket.length - 1] !== session) {
        bucket.push(session);
      }
    };
    for (const s of this.sessions.values()) {
      if (s.status === "disposed") continue;
      const wtReal = s.worktree?.path ? this.safeRealpath(s.worktree.path) : undefined;
      const cwdReal = s.cwd ? this.safeRealpath(s.cwd) : undefined;
      if (wtReal) addRef(wtReal, s);
      if (cwdReal && cwdReal !== wtReal) addRef(cwdReal, s);
      if (!s.archived) {
        if (s.ownedWorktreeAddPaths) {
          for (const p of s.ownedWorktreeAddPaths) addRef(this.safeRealpath(p), s);
        }
        if (s.reportedWorktreePaths) {
          for (const p of s.reportedWorktreePaths) addRef(this.safeRealpath(p), s);
        }
        if (s.pendingWorktreePaths) {
          for (const paths of s.pendingWorktreePaths.values()) {
            for (const p of paths) addRef(this.safeRealpath(p), s);
          }
        }
      }
    }

    const enriched: GitWorktreeEntry[] = new Array(list.worktrees.length);
    const MAX_CONCURRENT_INSPECTS = 6;
    let cursor = 0;
    const worker = async () => {
      while (cursor < list.worktrees.length) {
        const idx = cursor++;
        const entry = list.worktrees[idx]!;
        if (entry.isMain) {
          enriched[idx] = {
            ...entry,
            managed: false,
            orphan: false,
          };
          continue;
        }
        const managed = isManagedPath(entry.path);
        const refs = refsByRealPath.get(this.safeRealpath(entry.path)) ?? [];
        const orphan = managed && refs.length === 0;
        let retainReason: WorktreeRetainReason | undefined;

        if (!managed) {
          retainReason = "not_managed";
        } else if (entry.locked) {
          retainReason = "locked";
        } else if (refs.some((s) => this.isSessionBusyForCleanup(s))) {
          retainReason = "running";
        } else if (refs.some((s) => !s.archived)) {
          retainReason = "in_use";
        } else {
          const inspected = await git.worktreeInspect(entry.path, sharedInspectCtx);
          if (inspected.exists) {
            if (inspected.dirty) {
              retainReason = "dirty";
            } else if (inspected.untracked) {
              retainReason = "untracked";
            } else if (
              inspected.unpushedCommits > 0 &&
              !(await git.isSquashMerged(entry.path, inspected))
            ) {
              retainReason = "unpushed";
            }
          }
        }

        enriched[idx] = {
          ...entry,
          managed,
          orphan,
          ...(retainReason ? { retainReason } : {}),
        };
      }
    };

    const workerCount = Math.min(MAX_CONCURRENT_INSPECTS, list.worktrees.length);
    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    return { worktrees: enriched };
  }

  private getManagedWorktreeBaseDirs(): string[] {
    const cfg = this.getConfigStore()?.read();
    const baseDirs = new Set<string>([resolveDefaultWorktreeDir()]);
    if (cfg?.worktreeDir?.trim()) {
      baseDirs.add(path.resolve(expandHomePath(cfg.worktreeDir.trim())));
    }
    return [...baseDirs];
  }

  /** Directories directly under `<managed worktree base>/<project>/` that carry a `.git` entry. */
  private listManagedWorktreeDirs(): string[] {
    const baseDirs = this.getManagedWorktreeBaseDirs();
    const dirs: string[] = [];
    for (const baseDir of baseDirs) {
      try {
        if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) {
          continue;
        }
        for (const projectEntry of fs.readdirSync(baseDir, { withFileTypes: true })) {
          if (!projectEntry.isDirectory() || projectEntry.name.startsWith(".")) {
            continue;
          }
          const projectDir = path.join(baseDir, projectEntry.name);
          for (const wtEntry of fs.readdirSync(projectDir, { withFileTypes: true })) {
            if (
              !wtEntry.isDirectory() ||
              wtEntry.name === WORKTREE_TRASH_DIR ||
              wtEntry.name.startsWith(".")
            ) {
              continue;
            }
            const wtDir = path.join(projectDir, wtEntry.name);
            if (fs.existsSync(path.join(wtDir, ".git"))) {
              dirs.push(wtDir);
            }
          }
        }
      } catch (err: unknown) {
        logIgnoredError("worktreePrune.scanManagedDirs", err);
      }
    }
    return dirs;
  }

  /**
   * Managed worktrees whose git metadata is gone (`.git` points at a missing directory). Git no
   * longer lists them and cannot tell whether they hold unsaved work, so they are only reported.
   */
  private findBrokenWorktrees(projectFilter?: string): WorktreePruneItem[] {
    const projectReal = projectFilter?.trim()
      ? this.safeRealpath(projectFilter.trim())
      : undefined;
    const items: WorktreePruneItem[] = [];
    for (const wtDir of this.listManagedWorktreeDirs()) {
      try {
        const gitFile = path.join(wtDir, ".git");
        if (!fs.statSync(gitFile).isFile()) continue;
        const target = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(gitFile, "utf8"))?.[1];
        if (!target) continue;
        const gitDir = path.resolve(wtDir, target);
        if (fs.existsSync(gitDir)) continue;
        // `<repo>/.git/worktrees/<name>` -> `<repo>`
        const repoRoot = path.dirname(path.dirname(path.dirname(gitDir)));
        if (projectReal && this.safeRealpath(repoRoot) !== projectReal) continue;
        const session = this.findReferencingSessions(wtDir)[0];
        items.push({
          repoRoot,
          path: wtDir,
          ...(session ? { sessionId: session.id } : {}),
          managed: true,
          orphan: !session,
          action: "retained",
          retainReason: "broken_metadata",
        });
      } catch (err: unknown) {
        logIgnoredError("worktreePrune.inspectBroken", err);
      }
    }
    return items;
  }

  private async collectKnownRepoRoots(projectFilter?: string): Promise<string[]> {
    const git = this.getGitService();
    const candidateDirs = new Set<string>();

    if (projectFilter && projectFilter.trim().length > 0) {
      candidateDirs.add(path.resolve(expandHomePath(projectFilter.trim())));
    } else {
      for (const s of this.sessions.values()) {
        if (s.worktree?.repoRoot) candidateDirs.add(s.worktree.repoRoot);
        if (s.projectCwd) candidateDirs.add(s.projectCwd);
        if (s.cwd) candidateDirs.add(s.cwd);
      }

      const store = this.getStore();
      if (store) {
        try {
          const keys = await store.kv.list("workspace:");
          for (const key of keys) {
            const rec = await store.kv.get<{ readonly path?: string }>(key);
            if (rec?.path) {
              candidateDirs.add(path.resolve(expandHomePath(rec.path)));
            }
          }
        } catch (err: unknown) {
          logIgnoredError("worktreePrune.listWorkspaces", err);
        }
      }

      // Also discover repos from Mira managed worktree directories on disk.
      for (const wtDir of this.listManagedWorktreeDirs()) {
        candidateDirs.add(wtDir);
      }
    }

    const repoRoots = new Map<string, string>();
    for (const dir of candidateDirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const resolved = await git.resolveRepoRoot(dir);
        if (resolved.isRepo) {
          const real = this.safeRealpath(resolved.repoRoot);
          if (!repoRoots.has(real)) {
            repoRoots.set(real, resolved.repoRoot);
          }
        }
      } catch {
        // Skip unreadable or non-git directories.
      }
    }
    return [...repoRoots.values()];
  }

  private checkWorktreeLiveReferencesSync(
    entry: { readonly path: string; readonly locked?: boolean },
    policy: { readonly archivedDays: number },
    now: number,
    respectArchivedAge: boolean,
  ): {
    readonly refs: ManagedSession[];
    readonly orphan: boolean;
    readonly retainReason?: WorktreeRetainReason;
  } {
    const refs = this.findReferencingSessions(entry.path);
    const orphan = refs.length === 0;
    const entryReal = this.safeRealpath(entry.path);
    const agentSvc = this.kernel.services.tryGet<{
      listAgents?(): readonly {
        readonly status?: string;
        readonly assignment?: string;
        readonly context?: string;
        readonly isolation?: Readonly<Record<string, unknown>>;
      }[];
    }>("agents");
    const referencedByActiveAgent =
      agentSvc?.listAgents?.().some((a) => {
        const activeStatus =
          a.status === "running" ||
          a.status === "queued" ||
          a.status === "waiting_approval";
        const isoPath =
          typeof a.isolation?.worktreePath === "string"
            ? this.safeRealpath(a.isolation.worktreePath)
            : undefined;
        const isoPending =
          a.isolation?.status === "active" ||
          a.isolation?.status === "patch_ready";
        if (isoPath === entryReal && (activeStatus || isoPending)) {
          return true;
        }
        if (
          activeStatus &&
          ((typeof a.assignment === "string" &&
            a.assignment.includes(entry.path)) ||
            (typeof a.context === "string" && a.context.includes(entry.path)))
        ) {
          return true;
        }
        return false;
      }) ?? false;

    const archivedCutoffMs = policy.archivedDays * 24 * 60 * 60 * 1000;
    let retainReason: WorktreeRetainReason | undefined;
    if (entry.locked) {
      retainReason = "locked";
    } else if (
      referencedByActiveAgent ||
      refs.some((s) => this.isSessionBusyForCleanup(s))
    ) {
      retainReason = "running";
    } else if (!orphan) {
      const allArchived = refs.every((s) => Boolean(s.archived));
      if (!allArchived) {
        retainReason = "in_use";
      } else if (respectArchivedAge) {
        if (policy.archivedDays <= 0) {
          retainReason = "in_use";
        } else {
          const allOldEnough = refs.every((s) => {
            // Archive cleanup already tried this worktree, so there is nothing to wait for.
            if (
              s.worktreeRetained &&
              this.safeRealpath(s.worktreeRetained.path) === entryReal
            ) {
              return true;
            }
            const archivedAt = s.archivedAt ?? s.lastActiveAt ?? s.createdAt;
            return now - archivedAt >= archivedCutoffMs;
          });
          if (!allOldEnough) {
            retainReason = "in_use";
          }
        }
      }
    }
    return { refs, orphan, retainReason };
  }

  async pruneWorktrees(options?: {
    readonly dryRun?: boolean;
    readonly project?: string;
    readonly now?: number;
    readonly respectArchivedAge?: boolean;
    /** Optional allowlist of worktree paths to inspect/remove (normalized via realpath). */
    readonly paths?: readonly string[];
  }): Promise<WorktreePruneResult> {
    const dryRun = options?.dryRun ?? false;
    const now = options?.now ?? Date.now();
    const respectArchivedAge = options?.respectArchivedAge ?? false;
    const git = this.getGitService();
    const policy = resolveWorktreeCleanupConfig(this.getConfigStore()?.read());
    const pathAllowlist = Array.isArray(options?.paths)
      ? new Set(options.paths.map((p) => this.safeRealpath(p)))
      : undefined;

    const repoRoots = await this.collectKnownRepoRoots(options?.project);
    const items: WorktreePruneItem[] = [];
    const prunedRepos: string[] = [];
    const originDefaultByRepo: OriginDefaultByRepo = new Map();
    let removed = 0;
    let retained = 0;

    for (const repoRoot of repoRoots) {
      let wtList: GitWorktreeListResult;
      try {
        wtList = await git.worktreeList(repoRoot);
      } catch (err: unknown) {
        logIgnoredError("worktreePrune.list", err);
        continue;
      }

      for (const entry of wtList.worktrees) {
        if (entry.isMain) {
          continue;
        }
        const entryReal = this.safeRealpath(entry.path);
        if (pathAllowlist && !pathAllowlist.has(entryReal)) {
          continue;
        }
        const managed = await git.isManagedWorktreePath(repoRoot, entry.path);
        // Invariant 2: never touch user manually created worktrees outside Mira managed dirs.
        if (!managed) {
          continue;
        }

        let liveCheck = this.checkWorktreeLiveReferencesSync(
          entry,
          policy,
          now,
          respectArchivedAge,
        );
        let retainReason = liveCheck.retainReason;
        const primarySession = liveCheck.refs[0];

        let inspected = await git.worktreeInspect(entry.path);
        let approvedHeadSha: string | undefined;
        if (!retainReason && inspected.exists) {
          if (inspected.dirty) {
            retainReason = "dirty";
          } else if (inspected.untracked) {
            retainReason = "untracked";
          } else if (
            inspected.unpushedCommits > 0 &&
            !(await git.isSquashMerged(entry.path, inspected))
          ) {
            const evidence =
              respectArchivedAge && !dryRun
                ? await this.findWorktreeMergeEvidence(
                    repoRoot,
                    entry.path,
                    createWorktreeMergeCheck(originDefaultByRepo),
                  )
                : undefined;
            if (evidence) {
              ({ inspected, approvedHeadSha } = evidence);
            } else {
              retainReason = "unpushed";
            }
          }
        }

        // Synchronous live-reference re-check right before starting removal (S2).
        if (!retainReason && !dryRun) {
          liveCheck = this.checkWorktreeLiveReferencesSync(
            entry,
            policy,
            now,
            respectArchivedAge,
          );
          retainReason = liveCheck.retainReason;
        }

        const orphan = liveCheck.orphan;
        // The daily scan got past the `archivedDays` wait and really tried this worktree.
        const due = respectArchivedAge && !liveCheck.retainReason;
        if (retainReason) {
          retained += 1;
          if (!dryRun) this.recordScanRetained(entry, retainReason, { due });
          items.push({
            repoRoot,
            path: entry.path,
            ...(entry.branch ? { branch: entry.branch } : {}),
            ...(primarySession ? { sessionId: primarySession.id } : {}),
            managed: true,
            orphan,
            action: "retained",
            retainReason,
          });
          continue;
        }

        if (dryRun) {
          items.push({
            repoRoot,
            path: entry.path,
            ...(entry.branch ? { branch: entry.branch } : {}),
            ...(primarySession ? { sessionId: primarySession.id } : {}),
            managed: true,
            orphan,
            action: "would_remove",
          });
          continue;
        }

        if (inspected.exists) {
          const defaultBranch =
            inspected.defaultBranchRef && inspected.defaultBranch
              ? {
                  ref: inspected.defaultBranchRef,
                  localName: inspected.defaultBranch,
                }
              : undefined;
          const rmRes = await git.worktreeRemove(repoRoot, entry.path, {
            deleteBranch: policy.deleteBranch,
            branch: entry.branch ?? inspected.branch,
            inspected,
            ...(defaultBranch ? { defaultBranch } : {}),
            ...(approvedHeadSha ? { approvedHeadSha } : {}),
            verifyCleanBeforeRemove: true,
            recheck: () => {
              const latest = this.checkWorktreeLiveReferencesSync(
                entry,
                policy,
                now,
                respectArchivedAge,
              );
              return latest.retainReason;
            },
          });
          // A concurrent archive may have removed it first.
          if (!rmRes.removed && fs.existsSync(entry.path)) {
            const reason =
              (rmRes.skippedReason as WorktreeRetainReason | undefined) ?? "remove_failed";
            retained += 1;
            this.recordScanRetained(entry, reason, {
              due,
              ...(rmRes.error ? { error: rmRes.error } : {}),
            });
            items.push({
              repoRoot,
              path: entry.path,
              ...(entry.branch ? { branch: entry.branch } : {}),
              ...(primarySession ? { sessionId: primarySession.id } : {}),
              managed: true,
              orphan,
              action: "retained",
              retainReason: reason,
              ...(rmRes.error ? { error: rmRes.error } : {}),
            });
            continue;
          }
          removed += 1;
          this.recordWorktreeGone(this.findReferencingSessions(entry.path), entry.path, repoRoot);
          items.push({
            repoRoot,
            path: entry.path,
            ...(entry.branch ? { branch: entry.branch } : {}),
            ...(primarySession ? { sessionId: primarySession.id } : {}),
            managed: true,
            orphan,
            action: "removed",
            branchDeleted: rmRes.branchDeleted,
          });
        } else {
          // Prunable missing worktree directory — git worktree prune cleans metadata below.
          removed += 1;
          this.recordWorktreeGone(this.findReferencingSessions(entry.path), entry.path, repoRoot);
          items.push({
            repoRoot,
            path: entry.path,
            ...(entry.branch ? { branch: entry.branch } : {}),
            ...(primarySession ? { sessionId: primarySession.id } : {}),
            managed: true,
            orphan,
            action: "removed",
            branchDeleted: false,
          });
        }
      }

      if (!dryRun) {
        const pruneRes = await git.worktreePrune(repoRoot);
        if (pruneRes.ok) {
          prunedRepos.push(repoRoot);
        }
      }
    }

    if (!pathAllowlist) {
      const broken = this.findBrokenWorktrees(options?.project);
      if (!dryRun) {
        for (const item of broken) {
          this.recordScanRetained(item, "broken_metadata", { due: false });
        }
      }
      items.push(...broken);
      retained += broken.length;
    }

    if (!dryRun) {
      // Removed by hand, together with their git metadata.
      for (const s of this.sessions.values()) {
        const known = s.worktreeRetained;
        if (known && !fs.existsSync(known.path)) {
          this.recordWorktreeGone([s], known.path, s.worktree?.repoRoot ?? s.projectCwd);
        }
      }
    }

    if (!dryRun && !pathAllowlist) {
      void git
        .sweepWorktreeTrash(this.getManagedWorktreeBaseDirs())
        .catch(ignoreError("worktreeCleanup.sweepTrash"));
    }

    return {
      dryRun,
      scanned: items.length,
      removed,
      retained,
      prunedRepos,
      items,
    };
  }

  async disposeAll(): Promise<void> {
    this.shuttingDown = true;
    for (const id of [...this.deferredArchives.keys()]) this.cancelDeferredArchive(id);
    for (const timer of this.autoArchiveTimers.values()) clearTimeout(timer);
    this.autoArchiveTimers.clear();
    await this.flushDirtySessionSummariesAsync();
    if (this.stallCheckTimer) {
      clearInterval(this.stallCheckTimer);
      this.stallCheckTimer = undefined;
    }
    this.lastStallMonitorTickAt = undefined;
    if (this.idleRuntimeSweepTimer) {
      clearInterval(this.idleRuntimeSweepTimer);
      this.idleRuntimeSweepTimer = undefined;
    }
    if (this.worktreeCleanupStartupTimer) {
      clearTimeout(this.worktreeCleanupStartupTimer);
      this.worktreeCleanupStartupTimer = undefined;
    }
    if (this.worktreeCleanupIntervalTimer) {
      clearInterval(this.worktreeCleanupIntervalTimer);
      this.worktreeCleanupIntervalTimer = undefined;
    }
    for (const entry of this.approvalTimeoutTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.approvalTimeoutTimers.clear();
    for (const unsub of this.eventUnsubs.splice(0)) {
      unsub();
    }
    const ids = [...this.sessions.keys()];
    await Promise.allSettled(
      ids.map((id) => this.disposeSession(id, { keepPersisted: true })),
    );
    if (this.ownedMcpBridge) {
      await this.ownedMcpBridge.close();
      this.ownedMcpBridge = undefined;
    }
  }

  /**
   * E11: Ask a read-only side question ("btw") using a snapshot of the current
   * session's context without mutating or writing back to the main session.
   */
  async btw(
    sessionId: string,
    question: string,
    options?: {
      readonly history?: readonly {
        readonly role: "user" | "assistant";
        readonly text: string;
      }[];
    },
  ): Promise<{
    readonly id: string;
    readonly sessionId: string;
    readonly question: string;
    readonly answer: string;
    readonly createdAt: number;
    readonly model?: ModelRef;
  }> {
    const trimmed = question.trim();
    if (!trimmed) {
      throw new AppError("INVALID_CONFIG_VALUE", -32602, "Question cannot be empty");
    }
    const managed = this.requireSession(sessionId);
    const runtime =
      this.getRuntimeService().get(managed.runtimeId) ?? this.getRuntime();

    // Build read-only snapshot from persisted session events (never mutates main session)
    const snapshotLines: string[] = [];
    const store = this.getStore();
    if (store) {
      try {
        const events = await store.events.read({ streamId: sessionId, limit: 120 });
        for (const ev of events) {
          if (ev.type === SESSION_USER_PROMPT_TOPIC) {
            const p = ev.payload as { text?: string } | undefined;
            if (p?.text) {
              snapshotLines.push(`User: ${p.text.slice(0, 1200)}`);
            }
          } else if (ev.type === SESSION_EVENT_TOPIC) {
            const p = ev.payload as SessionRuntimeEventPayload | undefined;
            if (p?.event?.type === "text.delta" && p.event.text) {
              snapshotLines.push(`Assistant: ${p.event.text.slice(0, 1500)}`);
            }
          }
        }
      } catch {
        // Best-effort snapshot
      }
    }

    const userShellSvc =
      this.kernel.services.tryGet<UserShellService>(USER_SHELL_SERVICE_NAME);
    if (userShellSvc) {
      const pendingShellRuns = await userShellSvc
        .peekPendingContextRuns(sessionId)
        .catch(() => []);
      if (pendingShellRuns.length > 0) {
        snapshotLines.push(
          `User shell executions:\n${formatUserShellRunsForContext(pendingShellRuns)}`,
        );
      }
    }

    const recentSnapshot = snapshotLines.slice(-24).join("\n\n").slice(-16_000);
    const systemPromptParts = [
      "You are answering a quick side question (btw) based on a read-only snapshot of the user's current session.",
      "Do not assume you can modify files or run commands; answer concisely, accurately, and directly.",
      `Working directory: ${managed.cwd}`,
    ];
    if (recentSnapshot) {
      systemPromptParts.push(`## Current Session Context Snapshot\n\n${recentSnapshot}`);
    }

    const priorTurns = (options?.history ?? [])
      .filter((h) => h.text.trim().length > 0)
      .slice(-12)
      .map((h) => `${h.role === "user" ? "User" : "Assistant"}: ${h.text.trim()}`)
      .join("\n\n");

    const promptText = priorTurns
      ? `${priorTurns}\n\nUser: ${trimmed}`
      : trimmed;

    const ephemeral = await runtime.createSession({
      cwd: managed.cwd,
      ...(managed.model ? { model: managed.model } : {}),
      ...(managed.thinkingLevel ? { thinkingLevel: managed.thinkingLevel } : {}),
      permissionMode: "review",
      ephemeral: true,
      affinityKey: `btw:${sessionId}`,
      systemPrompt: systemPromptParts.join("\n\n"),
      tools: [],
      mcpServers: [],
      skills: [],
      contextFiles: [],
    });

    let answer = "";
    try {
      for await (const event of ephemeral.prompt({ text: promptText })) {
        if (event.type === "text.delta" && event.text) {
          answer += event.text;
        } else if (event.type === "turn.end" && event.reason === "error") {
          throw new AppError(
            "RUNTIME_UNAVAILABLE",
            -32000,
            event.error ?? "Side question failed",
          );
        }
      }
    } finally {
      await ephemeral.dispose().catch(() => {});
    }

    return {
      id: `btw_${crypto.randomUUID().slice(0, 8)}`,
      sessionId,
      question: trimmed,
      answer: answer.trim(),
      createdAt: Date.now(),
      ...(managed.model ? { model: managed.model } : {}),
    };
  }

  private requireSession(sessionId: string): ManagedSession {
    const managed = this.lookupManagedSession(sessionId);
    if (!managed) {
      throw new AppError(
        "SESSION_NOT_FOUND",
        -32001,
        `Session "${sessionId}" not found`,
        { sessionId },
      );
    }
    return managed;
  }

  /**
   * Report the actual upstream model that answered a routed request (e.g. from
   * gateway routing logs when a protocol adapter does not expose response model
   * metadata on the stream). Enforces strict `via === currentModel.id` matching
   * so stale resolutions from a previous group never bleed across switches.
   */
  reportServedModel(
    sessionId: string,
    servedModel: string,
    via?: string,
  ): boolean {
    const managed = this.sessions.get(sessionId);
    if (!managed || managed.status === "disposed") {
      return false;
    }
    const updated = this.applyServedModel(managed, servedModel, via);
    if (updated && managed.servedModel) {
      const payload: SessionRuntimeEventPayload = {
        sessionId,
        event: {
          type: "model.resolved",
          servedModel: managed.servedModel.id,
          via: managed.servedModel.via,
        },
      };
      this.kernel.events.emit(SESSION_EVENT_TOPIC, payload);
    }
    return updated;
  }

  private applyServedModel(
    managed: ManagedSession,
    servedModel: string,
    via?: string,
  ): boolean {
    const served = servedModel.trim();
    const currentId = managed.model?.id;
    const currentFull =
      managed.model?.provider && currentId
        ? `${managed.model.provider}/${currentId}`
        : currentId;
    if (!served || !currentId || served === currentId || served === currentFull) {
      return false;
    }
    if (via && via.trim().length > 0 && via.trim() !== currentId) {
      return false;
    }
    if (
      managed.servedModel &&
      managed.servedModel.id === served &&
      managed.servedModel.via === currentId
    ) {
      return false;
    }
    managed.servedModel = { id: served, via: currentId };
    this.persistSessionSummary(managed);
    this.kernel.events.emit(SESSION_UPDATED_TOPIC, this.toSummary(managed));
    return true;
  }

  private toSummary(
    managed: ManagedSession,
    teamModeCwdCache?: Map<string, unknown>,
  ): SessionSummary {
    const pendingWork = this.getPendingWork(managed);
    const agentQueue = this.getSessionAgentQueueSummary(managed.id);
    return {
      ...(pendingWork ? { pendingWork } : {}),
      ...(agentQueue ? { agentQueue } : {}),
      id: managed.id,
      runtimeId: managed.runtimeId,
      ...(managed.runtimeSessionId && managed.runtimeSessionId !== managed.id
        ? { runtimeSessionId: managed.runtimeSessionId }
        : {}),
      cwd: managed.cwd,
      ...(managed.projectCwd !== managed.cwd
        ? { projectCwd: managed.projectCwd }
        : {}),
      ...(managed.worktree ? { worktree: managed.worktree } : {}),
      ...(managed.worktreeRetained
        ? { worktreeRetained: managed.worktreeRetained }
        : {}),
      status: managed.status,
      ...(managed.model ? { model: managed.model } : {}),
      modelSource: managed.modelSource,
      ...(managed.routedFromModel ? { routedFromModel: managed.routedFromModel } : {}),
      ...(managed.servedModel &&
      managed.model &&
      managed.servedModel.via === managed.model.id
        ? { servedModel: managed.servedModel }
        : {}),
      ...(managed.leadRouting ? { leadRouting: managed.leadRouting } : {}),
      ...(managed.leadGoverned ? { leadGoverned: true } : {}),
      ...(managed.thinkingLevel ? { thinkingLevel: managed.thinkingLevel } : {}),
      thinkingSource: managed.thinkingSource,
      permissionMode: managed.permissionMode,
      permissionSource: managed.permissionSource,
      createdAt: managed.createdAt,
      ...(managed.lastError !== undefined ? { lastError: managed.lastError } : {}),
      ...(managed.interrupted ? { interrupted: true } : {}),
      ...(managed.interruptReason
        ? { interruptReason: managed.interruptReason }
        : {}),
      ...(managed.interruptReason === "user" && managed.interruptedBy
        ? { interruptedBy: managed.interruptedBy }
        : {}),
      activity: managed.activity,
      ...(managed.outcome ? { outcome: managed.outcome } : {}),
      ...(managed.delivery ? { delivery: managed.delivery } : {}),
      ...(managed.deliveryRequires
        ? { deliveryRequires: managed.deliveryRequires }
        : {}),
      ...(managed.recap ? { recap: managed.recap } : {}),
      ...(managed.promptSuggestion
        ? { promptSuggestion: managed.promptSuggestion }
        : {}),
      ...(managed.note ? { note: managed.note } : {}),
      ...(managed.lastActiveAt !== undefined
        ? { lastActiveAt: managed.lastActiveAt }
        : {}),
      ...(managed.title !== undefined ? { title: managed.title } : {}),
      ...(managed.pinned ? { pinned: true } : {}),
      ...(managed.wroteFiles !== undefined
        ? { wroteFiles: managed.wroteFiles }
        : {}),
      ...(managed.sortOrder !== undefined
        ? { sortOrder: managed.sortOrder }
        : {}),
      ...(managed.archived
        ? {
            archived: true,
            ...(managed.archivedAt !== undefined
              ? { archivedAt: managed.archivedAt }
              : {}),
          }
        : {}),
      ...(managed.forkedFromTurn !== undefined
        ? { forkedFromTurn: managed.forkedFromTurn }
        : {}),
      ...(managed.parentSessionId
        ? { parentSessionId: managed.parentSessionId }
        : (() => {
            const teamState = this.getSessionTeamModeBrief(managed, teamModeCwdCache);
            const planModeSvc = this.kernel.services.tryGet<{
              getState?(sessionId: string): PlanState;
              getSuggestion?(sessionId: string): PlanSuggestion | undefined;
            }>("planMode");
            const planState = planModeSvc?.getState?.(managed.id) ?? "off";
            const planSuggestion =
              planState === "off"
                ? planModeSvc?.getSuggestion?.(managed.id)
                : undefined;
            const waitingNames =
              managed.activity.state === "waiting_agents" ||
              (managed.activity.state === "waiting_approval" && managed.status === "idle")
                ? this.getActiveSubagentNames(managed.id)
                : undefined;
            return {
              ...(teamState?.mode === "on" ? { teamMode: true } : {}),
              ...(teamState ? { teamModeState: teamState } : {}),
              ...(managed.teamModeSuggested && teamState?.mode !== "on"
                ? { teamModeSuggested: true }
                : {}),
              planState,
              ...(planSuggestion ? { planSuggestion } : {}),
              ...(waitingNames && waitingNames.length > 0
                ? { waitingAgentNames: waitingNames }
                : {}),
            };
          })()),
      ...(managed.metadata ? { metadata: managed.metadata } : {}),
    };
  }

  private getActiveSubagentNames(parentSessionId: string): readonly string[] {
    const agentsSvc = this.kernel.services.tryGet<AgentServiceLike>("agents");
    if (!agentsSvc?.listAgents) return [];
    const list = agentsSvc.listAgents({ sessionId: parentSessionId });
    const names: string[] = [];
    for (const a of list) {
      if (
        (a.status === "running" || a.status === "waiting_approval") &&
        typeof a.name === "string" &&
        a.name.trim().length > 0
      ) {
        names.push(a.name.trim());
      }
    }
    return names;
  }

  private getSessionTeamModeBrief(
    managed: ManagedSession,
    teamModeCwdCache?: Map<string, unknown>,
  ): SessionTeamModeBrief | undefined {
    if (managed.parentSessionId) {
      return undefined;
    }
    const teamMode = this.kernel.services.tryGet<{
      readonly getStatus?: (
        sessionId?: string,
        cwdOverride?: string,
        cwdCache?: Map<string, unknown>,
      ) => TeamModeState;
      readonly isTeamModeOn?: (
        sessionId?: string,
        cwdOverride?: string,
        cwdConfigCache?: Map<string, unknown>,
      ) => boolean;
    }>("teamMode");
    if (!teamMode) return undefined;
    if (typeof teamMode.getStatus === "function") {
      const st = teamMode.getStatus(
        managed.id,
        managed.cwd || ".",
        teamModeCwdCache,
      );
      return {
        mode: st.mode,
        tier: st.tier,
        guardEnabled: st.guardEnabled,
        userLocked: st.userLocked,
        source: st.source,
      };
    }
    const isOn = Boolean(
      teamMode.isTeamModeOn?.(managed.id, managed.cwd || ".", teamModeCwdCache),
    );
    return {
      mode: isOn ? "on" : "off",
      tier: "light",
      guardEnabled: true,
      userLocked: false,
      source: "default",
    };
  }

  private isSessionTeamModeOn(
    managed: ManagedSession,
    teamModeCwdCache?: Map<
      string,
      { readonly enabled: boolean; readonly defaultOn: boolean }
    >,
  ): boolean {
    if (managed.parentSessionId) {
      return false;
    }
    const teamMode = this.kernel.services.tryGet<{
      readonly isTeamModeOn?: (
        sessionId?: string,
        cwdOverride?: string,
        cwdConfigCache?: Map<
          string,
          { readonly enabled: boolean; readonly defaultOn: boolean }
        >,
      ) => boolean;
    }>("teamMode");
    return Boolean(
      teamMode?.isTeamModeOn?.(managed.id, managed.cwd || ".", teamModeCwdCache),
    );
  }
}
