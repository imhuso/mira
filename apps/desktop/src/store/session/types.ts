import type { LocalizedPlugin } from "../../components/plugins/plugin-types.ts";
import type { ProviderAuthRecovery } from "../../lib/provider-auth-recovery.ts";
import type {
  Decision,
  ModelInfo,
  ModelRef,
  PermissionMode,
  RuntimeCapabilities,
  RuntimeInstallProgress,
  RuntimeSource,
  RuntimeState,
  ThinkingLevel,
  ToolProgress,
  ToolProgressStep,
  UserAttachment,
} from "@mira/runtime-api";
import type {
  SessionActivity,
  SessionInterruptedBy,
  SessionNote,
  SessionOutcome,
  SessionPendingWork,
  SessionPromptSuggestion,
  SessionRecap,
  UiEvent,
  UserPromptDisplay,
  UserShellRunSource,
  UserShellRunStatus,
} from "@mira/ui-api";
import type { ConnectionState } from "../../lib/core-client.ts";
import type {
  SessionDelivery,
  SkippedUndelivered,
  UnarchiveManyResult,
} from "../../lib/delivery.ts";

export type SessionStatus = "idle" | "running" | "error" | "disposed";

export interface SessionWorktreeSummary {
  readonly enabled: boolean;
  readonly repoRoot: string;
  readonly projectWorktreeDir: string;
  readonly path?: string;
  readonly branch?: string;
}

export interface SessionTeamModeBrief {
  readonly mode: "off" | "on";
  readonly tier: "light" | "full";
  readonly guardEnabled: boolean;
  readonly userLocked: boolean;
  readonly source: string;
}

export type PlanState = "off" | "planning" | "awaiting_approval" | "executing";

export interface PlanSuggestion {
  readonly reason: string;
  readonly suggestedAt: number;
}

export interface PlanComment {
  readonly id: string;
  readonly section: string;
  readonly text: string;
  readonly createdAt: number;
}

export interface PlanRevision {
  readonly version: number;
  readonly updatedAt: number;
  readonly summary?: string;
  readonly content: string;
}

export interface PlanSnapshot {
  readonly sessionId: string;
  readonly state: PlanState;
  readonly planPath: string;
  readonly content: string;
  readonly hasPlan: boolean;
  readonly suggestion?: PlanSuggestion;
  readonly comments: readonly PlanComment[];
  readonly revisions: readonly PlanRevision[];
  readonly approvedPermissionMode?: PermissionMode;
  readonly approvedAt?: number;
  readonly executionError?: string;
  readonly updatedAt: number;
}

export interface PlanExecutionReport {
  readonly sessionId: string;
  readonly state: PlanState;
  readonly started: boolean;
  readonly executionError?: string;
  readonly todos: { readonly done: number; readonly total: number };
  readonly plannedFiles: readonly string[];
  readonly writtenFiles: readonly string[];
  readonly outOfPlanFiles: readonly string[];
  readonly untouchedFiles: readonly string[];
  readonly opaqueWrites: boolean;
}

export interface SessionSummary {
  readonly id: string;
  readonly runtimeId: string;
  readonly cwd: string;
  readonly projectCwd?: string;
  readonly worktree?: SessionWorktreeSummary;
  readonly status: SessionStatus;
  readonly model?: ModelRef;
  readonly modelSource?: "auto" | "explicit";
  /** Original logical model when redirected via `models.redirects`. */
  readonly routedFromModel?: ModelRef;
  readonly servedModel?: { readonly id: string; readonly via: string };
  readonly leadRouting?: {
    readonly mode: "default" | "preflight" | "fallback";
    readonly routerModel?: string;
    readonly reason?: string;
    readonly candidateCount: number;
  };
  readonly thinkingLevel?: ThinkingLevel;
  readonly thinkingSource?: "settings" | "session";
  readonly createdAt: number;
  readonly lastError?: string;
  readonly interrupted?: boolean;
  readonly interruptReason?: "user" | "restart" | "system";
  readonly interruptedBy?: SessionInterruptedBy;
  readonly activity?: SessionActivity;
  readonly outcome?: SessionOutcome;
  readonly delivery?: SessionDelivery;
  /** Open todos / pending reminder; absent when there are none. */
  readonly pendingWork?: SessionPendingWork;
  readonly recap?: SessionRecap;
  readonly promptSuggestion?: SessionPromptSuggestion;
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
  readonly teamModeSource?: string;
  readonly teamModeState?: SessionTeamModeBrief;
  readonly waitingAgentNames?: readonly string[];
  /** First message mentioned team mode but the intent was unclear: show a one-click hint. */
  readonly teamModeSuggested?: boolean;
  /** Session plan mode state. */
  readonly planState?: PlanState;
  /** Model suggestion to enter plan mode. */
  readonly planSuggestion?: PlanSuggestion;
  readonly permissionMode?: PermissionMode;
  readonly permissionSource?: "settings" | "session";
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ToolCallItem {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: string;
  readonly status: "running" | "done" | "error" | "interrupted";
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly progress?: ToolProgress;
  readonly steps?: readonly ToolProgressStep[];
  readonly currentStepId?: string;
  readonly streamOutput?: string;
}

export type ApprovalScope = "once" | "session" | "always";

export interface ApprovalItem {
  readonly id: string;
  readonly sessionId: string;
  readonly action: string;
  readonly detail: unknown;
  readonly status: "pending" | "allowed" | "denied" | "expired";
  readonly scope?: ApprovalScope;
  readonly reason?: string;
  readonly timestamp: number;
  readonly submitting?: boolean;
  readonly error?: string;
}

export type AssistantSegment =
  | {
      readonly kind: "thinking";
      readonly id: string;
      readonly text: string;
      readonly startedAt?: number;
      readonly endedAt?: number;
    }
  | {
      readonly kind: "tools";
      readonly id: string;
      readonly toolIds: readonly string[];
    }
  | {
      readonly kind: "text";
      readonly id: string;
      readonly text: string;
    };

export interface MessageCheckpoint {
  readonly turnIndex: number;
  readonly canRestoreFiles: boolean;
}

export interface MessageCompaction {
  readonly automatic?: boolean;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly summary?: string;
  readonly degraded?: boolean;
}

/** Role fallback chain switch: the turn continued on `to` after `from` failed. */
export interface MessageModelFallback {
  readonly from: string;
  readonly to: string;
  readonly role?: string;
  /** Latest failure reason; repeats of the same switch overwrite it. */
  readonly reason: string;
  /** Direction of the switch; `"revert"` when returning to the primary model after cooldown. */
  readonly direction?: "fallback" | "revert";
  /** How many times this same from → to switch happened in the session (≥ 1). */
  readonly count: number;
  /** Timestamp of the latest repeat. */
  readonly lastAt?: number;
  /**
   * `group`: the routing group (e.g. magpie `group/team-coder-high`) itself moved
   * to another member; `from`/`to` are the members that actually served, `group` is the group id.
   * Absent: the runtime role chain switched `from` → `to`.
   */
  readonly scope?: "group";
  readonly group?: string;
  /** Model that actually served after the switch when `to` is a routing group. */
  readonly served?: string;
}

export interface MessageShaken {
  readonly target: "all" | "images";
  readonly shakenCount: number;
  readonly freedChars: number;
  readonly freedTokens: number;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly automatic?: boolean;
  readonly stillAboveThreshold?: boolean;
  readonly nextMethod?: string;
}

export interface MessageUserShell {
  readonly sessionId: string;
  readonly runId: string;
  readonly command: string;
  readonly cwd?: string;
  readonly status: UserShellRunStatus;
  readonly output: string;
  readonly exitCode: number | null;
  readonly durationMs?: number;
  readonly includeInContext: boolean;
  readonly sentToModel: boolean;
  readonly cancelled?: boolean;
  readonly truncated?: boolean;
  readonly blocked?: boolean;
  readonly ruleId?: string;
  readonly reason?: string;
  readonly source?: UserShellRunSource;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

/** Mirrors Core `SessionInboxNotice`: structured system notice rendered via i18n. */
export interface InboxNoticeView {
  readonly code: string;
  readonly agents: readonly {
    readonly id: string;
    readonly name: string;
    readonly role?: string;
    readonly state?: string;
    readonly detail?: string;
  }[];
  /** Values for the localized text; the shape depends on `code`. */
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface AgentReasonParamsView {
  readonly minutes?: number;
  readonly error?: string;
}

export interface InboxDeliveryItemMeta {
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
  /** Length of the item body before Core truncated it. */
  readonly originalChars?: number;
  readonly summary?: string;
  readonly body?: string;
  readonly reportedEarly?: boolean;
  readonly completed?: boolean;
  readonly deliveryState?: string;
  readonly continuable?: boolean;
  readonly inPlaceRecoverable?: boolean;
  readonly reasonText?: string;
  readonly error?: string;
  readonly interruptReason?: string;
  readonly abortReason?: string;
  readonly reason?: string;
  readonly reasonCode?: string;
  readonly reasonParams?: AgentReasonParamsView;
  readonly termination?: import("../../lib/agent-reasons.ts").AgentTerminationView;
  readonly modelSwitch?: import("../../lib/agent-reasons.ts").AgentModelSwitchView;
  readonly stalled?: boolean;
  readonly notice?: InboxNoticeView;
  /** Background command behind a `job.*` item. */
  readonly job?: { readonly command: string; readonly exitCode?: number };
}

export interface InboxDeliveryMeta {
  readonly mergedCount: number;
  readonly items: readonly InboxDeliveryItemMeta[];
}

/** Maximum number of per-step usage samples kept on a turn (most recent wins). */
export const MAX_TURN_STEP_SAMPLES = 40;

/** Usage reported by a single model call inside a turn. */
export interface TurnStepUsage {
  /** 1-based index of the model call inside the turn. */
  readonly step: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
}

export interface TurnMetrics {
  /** Timestamp (ms) when the turn started (user prompt or first assistant event). */
  readonly startedAt: number;
  /** Timestamp (ms) when the first thinking/text token delta arrived (for TTFT). */
  readonly firstTokenAt?: number;
  /** Timestamp (ms) when the turn ended (`turn.end`). */
  readonly endedAt?: number;
  /** Accumulated input tokens across all model calls in this turn. */
  readonly inputTokens: number;
  /** Accumulated output tokens across all model calls in this turn. */
  readonly outputTokens: number;
  /** Accumulated prompt-cache read tokens in this turn. */
  readonly cacheReadTokens: number;
  /** Accumulated prompt-cache write tokens in this turn. */
  readonly cacheWriteTokens: number;
  /** Accumulated reasoning tokens in this turn. */
  readonly reasoningTokens: number;
  /** Accumulated USD cost reported by the runtime/provider for this turn. */
  readonly cost?: number;
  /** Number of model calls (`usage` events) in this turn. */
  readonly steps: number;
  /** Effort reported by the turn's latest model call; absent for turns recorded without it. */
  readonly thinkingLevel?: ThinkingLevel;
  /** Context token snapshot from the last `usage` event in this turn. */
  readonly contextTokens?: number;
  /**
   * Per-model-call usage samples (only the most recent
   * `MAX_TURN_STEP_SAMPLES` steps are kept).
   */
  readonly stepUsages?: readonly TurnStepUsage[];
  /**
   * Largest single-step upstream (input + cacheRead + cacheWrite) seen in
   * this turn; unaffected by the sample window.
   */
  readonly peakUpstreamTokens?: number;
}

/** Kinds of Core system continuations; folded in the stream. */
export type SystemNoticeKind =
  | "unattended-resume"
  | "yield-reminder"
  | "context-handoff"
  | "restart-resume"
  | "reminder"
  | "budget-reminder"
  | "outcome-reminder"
  | "cwd-moved";

export interface ChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  /** True when added into a running turn without aborting it. */
  readonly addedToTurn?: boolean;
  /** Correlation ID for deduplicating `addedToTurn` entries across live events and replay. */
  readonly messageId?: string;
  /** `system`: internal nudge (e.g. delivery reminder) rendered as a compact notice. */
  readonly source?: "user" | "inbox" | "system";
  /** Sub-kind of a `system` continuation selecting its folded-row label. */
  readonly noticeKind?: SystemNoticeKind;
  readonly inboxMeta?: InboxDeliveryMeta;
  readonly text: string;
  readonly attachments?: readonly UserAttachment[];
  /** Structured view of a start-work prompt; `text` stays what was recorded for the turn. */
  readonly display?: UserPromptDisplay;
  /** Sent by Mira on the user's behalf rather than typed; gates parsing of older start prompts. */
  readonly programmatic?: boolean;
  readonly thinking: string;
  readonly toolCalls: readonly ToolCallItem[];
  readonly changedFiles: readonly string[];
  readonly segments?: readonly AssistantSegment[];
  readonly checkpoint?: MessageCheckpoint;
  readonly compaction?: MessageCompaction;
  readonly modelFallback?: MessageModelFallback;
  readonly shaken?: MessageShaken;
  readonly userShell?: MessageUserShell;
  readonly status: "streaming" | "done" | "aborted" | "error" | "interrupted";
  /** Model selected for this turn; absent on turns recorded before it was persisted. */
  readonly model?: ModelRef;
  /** Actual upstream model that answered this turn (e.g. `devin/swe-2-1`). */
  readonly servedModel?: string;
  /** Requested model / routing group id through which this turn was served. */
  readonly servedModelVia?: string;
  readonly turnMetrics?: TurnMetrics;
  readonly error?: string;
  readonly hasEvent?: boolean;
  readonly timestamp: number;
}

export interface PluginInfoRecord extends LocalizedPlugin {
  readonly state: string;
  readonly builtin?: boolean;
}

export interface DesktopRuntimeEntry {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly source: RuntimeSource;
  readonly state: RuntimeState;
  readonly version?: string;
  readonly requiredVersion?: string;
  readonly unavailableReason?: string;
  readonly capabilities: RuntimeCapabilities;
  readonly active: boolean;
  readonly supportsRestart: boolean;
  readonly supportsInstall: boolean;
  readonly supportsCustomPath: boolean;
  readonly customPath?: string;
  readonly sessionCount?: number;
  readonly installProgress?: RuntimeInstallProgress;
}

export function isDesktopRuntimeUsable(
  entry?: Pick<DesktopRuntimeEntry, "state">,
): boolean {
  return entry?.state === "ready" || entry?.state === "outdated";
}

/**
 * Runtimes reached only via model-owned routing (e.g. a vendor CLI engine used when one of its
 * models is picked) are never offered as the global default runtime.
 */
export function isModelRoutedOnlyRuntime(
  entry?: Pick<DesktopRuntimeEntry, "capabilities">,
): boolean {
  return entry?.capabilities?.modelRoutedOnly === true;
}

export interface DesktopModelEntry extends ModelInfo {
  readonly ref: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
  readonly source: "manual" | "runtime" | "plugin";
  readonly runtimeId?: string;
  readonly available: boolean;
  readonly stale?: boolean;
  readonly unavailableReason?: string;
  /** Disabled individually in settings while its provider remains enabled. */
  readonly disabled?: boolean;
  readonly pricing?: {
    readonly inputPerMTok?: number;
    readonly outputPerMTok?: number;
  };
}

export interface DesktopProviderView {
  readonly id: string;
  readonly key?: string;
  readonly runtimeId?: string;
  readonly label: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly source: "manual" | "runtime" | "plugin";
  readonly sourceLabel: string;
  readonly ownerPluginId: string;
  readonly readOnly: boolean;
  readonly enabled: boolean;
  readonly status: "ok" | "offline" | "auth_error" | "unsupported";
  readonly statusReason?: string;
  readonly statusCode?:
    | "runtime_unsupported"
    | "no_active_runtime"
    | "yielded_to_runtime";
  readonly statusRuntimeId?: string;
  readonly stale: boolean;
  readonly modelCount: number;
  readonly supportsModelRefresh?: boolean;
  readonly hasApiKey: boolean;
  /** The key is held in memory only and is lost when Mira closes. */
  readonly apiKeyNotPersisted?: boolean;
  readonly accountSignIn: boolean;
  readonly runtimeAuth?: boolean;
  readonly accountName?: string;
}

export interface DesktopProviderRefreshResult {
  readonly ok: boolean;
  readonly providerId: string;
  readonly status: DesktopProviderView["status"];
  readonly stale: boolean;
  readonly modelCount: number;
  readonly modelIdsChanged: boolean;
  readonly error?: string;
  /** Present when the provider was cooling down and its availability was re-checked. */
  readonly health?: {
    readonly recovered: readonly string[];
    readonly blocked: readonly DesktopModelHealthEntry[];
  };
}

export interface ProviderLoginState {
  readonly busy: boolean;
  readonly url?: string;
  readonly progress?: string;
  readonly deviceCode?: string;
  readonly error?: string;
  readonly rawError?: string;
  readonly recovery?: ProviderAuthRecovery;
}

export interface DesktopTierView {
  readonly tier: "fast" | "default" | "strong";
  readonly configured?: string;
  readonly model?: ModelInfo;
  readonly thinkingLevel?: ThinkingLevel;
  readonly available: boolean;
  readonly status: "ok" | "unconfigured";
  readonly missingModel?: string;
  readonly source?: "default" | "compat" | "global" | "project" | "local";
  readonly definedScopes?: readonly ("global" | "project" | "local")[];
  readonly hasCompatFallback?: boolean;
}

export type DesktopModelHealthKind =
  | "quota-exhausted"
  | "auth-or-region"
  | "rate-limit"
  | "upstream-down"
  | "manual-pause";

export type DesktopModelHealthState = "cooling" | "half-open" | "paused";

export interface DesktopModelHealthEntry {
  readonly key: string;
  readonly scope: "provider" | "model";
  readonly provider: string;
  readonly modelId?: string;
  readonly kind: DesktopModelHealthKind;
  readonly state: DesktopModelHealthState;
  readonly reason: string;
  readonly since: number;
  readonly until?: number;
  readonly consecutiveFailures: number;
  readonly resetSource?: "error" | "usage" | "heuristic" | "manual";
  readonly probing?: boolean;
}

export interface DesktopModelHealthProbeResult {
  readonly ok: boolean;
  readonly latencyMs?: number;
  readonly error?: string;
}

export interface DesktopLeadCandidateView {
  readonly model: string;
  readonly when?: string;
  readonly enabled?: boolean;
  readonly resolvedModel?: ModelRef;
  readonly resolvedModelDisplayName?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly available: boolean;
  readonly quotaExhausted?: boolean;
  readonly health?: DesktopModelHealthEntry;
  readonly fallbacks?: readonly {
    readonly model: string;
    readonly available: boolean;
    readonly health?: DesktopModelHealthEntry;
  }[];
}

export interface DesktopLeadCandidatesState {
  readonly candidates: readonly DesktopLeadCandidateView[];
  readonly source: "default" | "compat" | "global" | "project" | "local";
  readonly definedScopes: readonly ("global" | "project" | "local")[];
  readonly routerRole: string;
  readonly routerConfiguredModel?: string;
  readonly routerModel?: string;
  readonly routerModelDisplayName?: string;
  readonly routerThinkingLevel?: ThinkingLevel;
  readonly routerAvailable: boolean;
  readonly routerTimeoutMs: number;
}

export interface AddProviderPayload {
  readonly id?: string;
  readonly label?: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly models?: readonly ModelInfo[];
}

export interface UpdateModelPayload {
  /** `provider/model` of a manually added provider. */
  readonly ref: string;
  /** `0` restores the automatic value. */
  readonly contextWindow?: number;
  /** Empty restores the automatic levels. */
  readonly reasoningLevels?: readonly string[];
}

export interface UpdateProviderPayload {
  readonly id: string;
  readonly label?: string;
  readonly api?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly enabled?: boolean;
  readonly models?: readonly ModelInfo[];
}

export interface ValidateProviderPayload {
  readonly api: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
}

export interface ValidateProviderResult {
  readonly ok: boolean;
  readonly status: "ok" | "offline" | "auth_error" | "unsupported";
  readonly error?: string;
  readonly models?: readonly ModelInfo[];
}

export interface ProviderCatalogItem {
  readonly key: string;
  readonly providerId: string;
  readonly label: string;
  readonly source: "runtime" | "plugin";
  readonly runtimeId?: string;
  readonly runtimeLabel?: string;
  readonly accountSignIn?: boolean;
  readonly requiresApiKey?: boolean;
  readonly added: boolean;
  readonly pluginId?: string;
}

export interface ProviderCatalogResult {
  readonly items: readonly ProviderCatalogItem[];
}

export interface AttachProviderPayload {
  readonly key: string;
  readonly apiKey?: string;
}

export interface DetachProviderPayload {
  readonly key: string;
}

export interface SessionUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cost: number;
}

export interface QueuedPromptItem {
  readonly id: string;
  readonly text: string;
  readonly attachments?: readonly UserAttachment[];
  readonly createdAt: number;
}

export interface SessionRetryState {
  readonly attempt: number;
  readonly maxAttempts?: number;
  readonly delayMs?: number;
  readonly reason?: string;
  readonly startedAt: number;
}

export interface SessionHistoryCursor {
  readonly hasMore: boolean;
  readonly earliestSeq: number | null;
  readonly loadingOlder?: boolean;
}

export interface RollbackResult {
  readonly promptText: string;
  readonly attachments?: readonly UserAttachment[];
  /** Present when Core stashed the rewound turns and `session.rollbackUndo` can restore them. */
  readonly undoToken?: string;
  /** Number of turns removed (this turn and everything after it). */
  readonly droppedTurns: number;
  /** Queued messages that were never sent; the caller puts them back in the composer. */
  readonly takenQueue?: readonly QueuedPromptItem[];
}

export interface EditMessageResult {
  readonly undoToken?: string;
  readonly filesRestored: boolean;
}

export interface RollbackUndoResult {
  readonly filesRestored: boolean;
}

export interface DesktopModelRedirectRule {
  readonly from: string;
  /** One target, or several tried in order. */
  readonly to: string | readonly string[];
  readonly enabled?: boolean;
  readonly fallbackOnUnavailable?: boolean;
}

export interface SessionStoreState {
  connectionState: ConnectionState;
  /** Transport / bootstrap connection failure detail (never populated by ordinary RPC errors). */
  connectionError: string | null;
  /** Last non-transport session/turn RPC failure detail for callers that inspect it. */
  lastActionError: string | null;
  reconnectAttempt: number;
  nextRetryAt: number | null;
  wsUrl: string | null;
  sidecarStartupMs: number | null;
  connectedInMs: number | null;
  /**
   * Per-command permission from `commands.list`. Only ids with an
   * explicit `allowed: false` are stored; empty means everything is allowed.
   */
  deniedCommands: Readonly<Record<string, true>>;
  /** Ids returned by `commands.list`, used to hide unavailable entry points. */
  registeredCommands: Readonly<Record<string, true>>;
  apiVersion: string | null;
  runtimeId: string | null;
  capabilities: RuntimeCapabilities | null;
  runtimes: readonly DesktopRuntimeEntry[];
  runtimeInstallProgressById: Readonly<Record<string, RuntimeInstallProgress>>;
  plugins: readonly PluginInfoRecord[];
  models: readonly ModelInfo[];
  modelEntries: readonly DesktopModelEntry[];
  providers: readonly DesktopProviderView[];
  tiers: readonly DesktopTierView[];
  providerLoginById: Readonly<Record<string, ProviderLoginState>>;
  leadCandidates: DesktopLeadCandidatesState | null;
  modelHealthEntries: readonly DesktopModelHealthEntry[];
  modelRedirects: readonly DesktopModelRedirectRule[];
  recentModels: readonly string[];
  supportedApis: readonly string[];
  /** Humanized error from the last `refreshModels()` failure, `null` when all queries succeeded. */
  modelsError: string | null;
  sessions: readonly SessionSummary[];
  /** O(1) lookup map derived automatically from `sessions` on every store update. */
  sessionsById: Readonly<Record<string, SessionSummary>>;
  /** Parent-to-child session ID adjacency map; keeps reference identity unless parent topology changes. */
  childIdsByParent: Readonly<Record<string, readonly string[]>>;
  /** Total archived root sessions reported by Core without hydrating all archived summaries into RAM. */
  archivedSessionCount: number;
  activeSessionId: string | null;
  cwd: string;
  /** Worktree choice for the chat being composed; null follows the project's remembered choice. */
  pendingWorktreeMode: boolean | null;
  /** Remembered new-chat worktree choice by project path, as loaded from Core. */
  newSessionWorktreeByCwd: Readonly<Record<string, boolean>>;
  pendingTeamMode: boolean | null;
  pendingPermissionMode: PermissionMode | null;
  pendingThinkingLevel: ThinkingLevel | null;
  defaultThinkingLevel: ThinkingLevel;
  selectedModel: ModelRef | null;
  sessionTitles: Record<string, string>;
  messagesBySession: Record<string, readonly ChatMessage[]>;
  retryBySession: Record<string, SessionRetryState | undefined>;
  hasMessagesBySession: Readonly<Record<string, boolean>>;
  loadingHistoryBySession: Readonly<Record<string, boolean>>;
  historyCursorBySession: Readonly<Record<string, SessionHistoryCursor>>;
  /**
   * Monotonic dirty version per cached session whose live stream may have missed
   * events (e.g. unfocused under `events.setFocus` or WebSocket reconnect).
   * Selecting or re-hydrating a marked session triggers a silent `replace: true`
   * history resync from Core.
   */
  staleHistoryBySession: Readonly<Record<string, number>>;
  approvalsBySession: Record<string, readonly ApprovalItem[]>;
  queuedPromptsBySession: Record<string, readonly QueuedPromptItem[]>;
  submitting: boolean;
  usage: SessionUsage;
  usageBySession: Record<string, SessionUsage>;

  connect: (customWsUrl?: string) => Promise<void>;
  loadOlderHistory: (sessionId: string) => Promise<void>;
  setCwd: (cwd: string) => void;
  startNewThread: (cwd?: string) => void;
  /** Toggles the active session, or the new chat in `projectCwd` (which also remembers the choice). */
  setWorktreeMode: (enabled: boolean, projectCwd?: string) => Promise<void>;
  setNewSessionWorktree: (projectCwd: string, enabled: boolean) => void;
  setPendingTeamMode: (enabled: boolean | null) => void;
  setPendingPermissionMode: (mode: PermissionMode | null) => void;
  setSessionThinkingLevel: (
    level: ThinkingLevel,
    modelRefKey?: string,
  ) => Promise<void>;
  setSelectedModel: (
    model: ModelRef | null,
    thinkingLevel?: ThinkingLevel,
  ) => Promise<void>;
  refreshModels: () => Promise<void>;
  refreshRuntimes: () => Promise<void>;
  setGlobalRuntime: (id: string) => Promise<void>;
  restartRuntime: (id: string) => Promise<void>;
  installRuntime: (id: string) => Promise<void>;
  uninstallRuntime: (id: string, force?: boolean) => Promise<void>;
  setRuntimePath: (id: string, customPath?: string) => Promise<void>;
  addProvider: (input: AddProviderPayload) => Promise<DesktopProviderView>;
  updateProvider: (input: UpdateProviderPayload) => Promise<DesktopProviderView>;
  updateModel: (input: UpdateModelPayload) => Promise<void>;
  setProviderEnabled: (id: string, enabled: boolean) => Promise<void>;
  setModelEnabled: (ref: string, enabled: boolean) => Promise<void>;
  removeProvider: (id: string) => Promise<void>;
  fetchProviderCatalog: () => Promise<readonly ProviderCatalogItem[]>;
  attachProvider: (input: AttachProviderPayload) => Promise<void>;
  detachProvider: (key: string) => Promise<void>;
  testProvider: (id: string) => Promise<{ ok: boolean; error?: string }>;
  refreshProvider: (id: string) => Promise<DesktopProviderRefreshResult>;
  loginProvider: (id: string) => Promise<void>;
  logoutProvider: (id: string) => Promise<void>;
  cancelProviderLogin: (id: string) => Promise<void>;
  clearProviderLoginError: (id: string) => void;
  validateProvider: (
    input: ValidateProviderPayload,
  ) => Promise<ValidateProviderResult>;
  setModelTier: (
    tier: "fast" | "default" | "strong",
    modelRef: string,
  ) => Promise<void>;
  refreshModelHealth: () => Promise<void>;
  clearModelHealth: (params: {
    readonly target?: string;
    readonly all?: boolean;
  }) => Promise<void>;
  pauseModelHealth: (params: {
    readonly target: string;
    readonly duration?: string;
    readonly reason?: string;
  }) => Promise<void>;
  probeModelHealth: (target: string) => Promise<DesktopModelHealthProbeResult>;
  createSession: (
    cwd?: string,
    systemPrompt?: string,
    options?: {
      readonly worktree?: boolean;
      readonly teamMode?: boolean;
      readonly permissionMode?: PermissionMode;
      readonly thinkingLevel?: ThinkingLevel;
    },
  ) => Promise<SessionSummary | null>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  togglePinSession: (sessionId: string) => Promise<void>;
  /** Apply a new pinned order (all projects) and optionally pin / unpin one session. */
  reorderSessions: (options: {
    readonly sessionIds: readonly string[];
    readonly movedSessionId?: string;
    readonly pinned?: boolean;
  }) => Promise<void>;
  archiveSession: (
    sessionId: string,
    options?: {
      readonly force?: boolean;
      /** No toasts and no undo offer; a failure rejects so the caller can report it. */
      readonly silent?: boolean;
    },
  ) => Promise<{ readonly undelivered: SessionDelivery } | undefined>;
  /** Whether pressing the archive shortcut again right now should undo the last active-session archive. */
  canUndoRecentArchiveByShortcut: () => boolean;
  /** Undo the most recent active-session archive if its undo toast is still active. */
  undoRecentArchiveByShortcut: () => Promise<boolean>;
  unarchiveSession: (
    sessionId: string,
    options?: {
      readonly activate?: boolean;
      /** No error toast; a failure rejects so the caller can report it. */
      readonly silent?: boolean;
    },
  ) => Promise<boolean>;
  /** Batch restore archived sessions (undo for bulk tidy-up). */
  unarchiveSessions: (
    sessionIds: readonly string[],
  ) => Promise<UnarchiveManyResult>;
  /** Rejects when Core could not delete the session (it then stays listed); one already gone is fine. */
  disposeSession: (sessionId: string) => Promise<void>;
  cleanSessions: (options: {
    readonly projectCwd?: string;
    readonly mode?: "archive" | "dispose";
    readonly keepRecent?: number;
    readonly excludeSessionIds?: readonly string[];
    /** Explicit allow-list: only these root sessions are cleaned (pinned/busy still skipped). */
    readonly sessionIds?: readonly string[];
    readonly includePinned?: boolean;
    readonly includeUndelivered?: boolean;
  }) => Promise<{
    readonly cleanedCount: number;
    readonly sessionIds: readonly string[];
    readonly skippedUndelivered: readonly SkippedUndelivered[];
    /** Root + descendant ids actually archived (archive mode, newer Cores). */
    readonly archivedSessionIds: readonly string[];
  }>;
  abortSession: (
    sessionId: string,
    options?: {
      readonly cascade?: boolean;
      /** Also stop background jobs in the session tree. */
      readonly jobs?: boolean;
      /** Surface a failed abort to the caller instead of ignoring the race. */
      readonly throwOnError?: boolean;
      /** Take queued messages out of the queue; they are the resolved value. */
      readonly takeQueue?: boolean;
    },
  ) => Promise<readonly QueuedPromptItem[]>;
  selectSession: (sessionId: string) => void;
  upsertSessionSummary: (summary: SessionSummary) => void;
  prefetchSessionHistory: (sessionId: string) => void;
  /**
   * Sends to the active session. Without one, a session is created in `projectCwd`;
   * with neither, nothing is sent (threads always belong to a project).
   */
  sendPrompt: (
    text: string,
    systemPrompt?: string,
    projectCwd?: string,
    attachments?: readonly UserAttachment[],
  ) => Promise<void>;
  queuePrompt: (
    text: string,
    attachments?: readonly UserAttachment[],
  ) => Promise<void>;
  addToTurnPrompt: (options: {
    readonly sessionId?: string;
    readonly text?: string;
    readonly attachments?: readonly UserAttachment[];
    readonly requestId?: string;
  }) => Promise<void>;
  steerPrompt: (options: {
    readonly text?: string;
    readonly attachments?: readonly UserAttachment[];
    readonly queueId?: string;
  }) => Promise<void>;
  dequeuePrompt: (
    queueId?: string,
  ) => Promise<QueuedPromptItem | null>;
  compactActiveSession: (instructions?: string) => Promise<boolean>;
  shakeActiveSession: (target?: "all" | "images") => Promise<boolean>;
  continueActiveSession: (
    sessionId?: string,
    options?: { readonly force?: boolean },
  ) => Promise<void>;
  retryMessage: (sessionId: string, assistantMessageId: string) => Promise<void>;
  /** Aborts the lead's unresponsive turn, waits for it to settle, then resends its prompt. */
  retryUnresponsiveTurn: (sessionId: string, assistantMessageId: string) => Promise<void>;
  /**
   * Rewinds the conversation to just before `userMessageId` (Core `session.rollback`).
   * Returns the removed prompt so the caller can refill the composer, plus an `undoToken`
   * when the runtime supports undo. Never refills the composer nor disposes the session itself.
   * Also stops subagents and background jobs and empties the queue, unless `keepWork` is set.
   */
  rollbackToMessage: (
    sessionId: string,
    userMessageId: string,
    options?: { readonly restoreFiles?: boolean; readonly keepWork?: boolean },
  ) => Promise<RollbackResult | null>;
  /** Edit a past user message in place and resend from there (Core `session.edit`). */
  editMessage: (
    sessionId: string,
    userMessageId: string,
    input: {
      readonly text: string;
      readonly attachments?: readonly UserAttachment[];
      readonly restoreFiles?: boolean;
    },
  ) => Promise<EditMessageResult | null>;
  /** Undo the latest rollback/edit (Core `session.rollbackUndo`), then reload the history. Throws on failure. */
  undoRollback: (
    sessionId: string,
    undoToken: string,
  ) => Promise<RollbackUndoResult>;
  /** Re-fetches the persisted history of a session, replacing the local message list. */
  reloadSessionHistory: (sessionId: string) => Promise<void>;
  respondApproval: (
    sessionId: string,
    requestId: string,
    decision: Decision,
  ) => Promise<void>;
  setSessionNote: (sessionId: string, text: string) => Promise<boolean>;
  clearSessionNote: (sessionId: string) => Promise<boolean>;
  /** Stops the active session's turn and puts queued messages back in the composer. */
  abortActive: () => Promise<void>;
  /**
   * Esc Esc while running: abort and put queued messages back in the composer; if the turn has no
   * output yet, retract it into the composer too (with an undo toast when Core returns an undo token).
   */
  abortOrRetract: () => Promise<void>;
  handleUiEvent: (event: UiEvent) => void;
  flushPendingDeltas: () => void;
}

export type SessionStoreSet = (
  partial:
    | Partial<SessionStoreState>
    | ((state: SessionStoreState) => Partial<SessionStoreState>),
) => void;

export type SessionStoreGet = () => SessionStoreState;
