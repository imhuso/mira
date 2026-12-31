import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GITHUB_TOKEN_SECRET_ID = "github-issues:token";
import { FLOW_TRIGGER_POINT } from "@mira/flow-api";
import {
  ISSUE_BOARD_PAGE_ID,
  ISSUE_BOARD_PLUGIN_ID,
  ISSUE_BOARD_SERVICE_ID,
  ISSUE_PROVIDER_POINT,
  ISSUE_SOURCE_KIND,
  type IssueClaimWriteInput,
  type IssueClaimWriteResult,
  type IssueStartCheckInput,
  type IssueStartCheckResult,
} from "@mira/issue-api";
import { definePlugin, type DisposeFn, type PluginManifest } from "@mira/kernel";
import {
  ENCODING_GUARD_SERVICE,
  type EncodingGuardService,
  HOOK_EXTENSION_POINT,
  TOOL_EXTENSION_POINT,
  TOOL_URL_SCHEME_POINT,
} from "@mira/tool-api";
import {
  createGithubIssueProvider,
  GITHUB_ISSUE_PROVIDER_ID,
  githubIssueKey,
  parseGithubIssueKey,
} from "./provider.ts";
import { isNonCompletedGithubCloseReason } from "./dependencies.ts";
import { createPullRequestMergedHub } from "./pr-trigger.ts";
import { GITHUB_ISSUE_PROMPT_LOCALES } from "./locales.ts";
import {
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  CHANGE_CHECK_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  UI_CONTENT_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  parseLeadingSkillBlock,
  type AutomationSourceContribution,
  type ChangeCheck,
  type ChangeSubject,
  type ChangeVerdict,
  type CommandDefinition,
  type PluginAction,
  type PluginBadge,
  type PluginLaunchPromptMode,
  type PluginLaunchSelectField,
  type PluginListItem,
  type PluginListItemStatusIcon,
  type PluginPageContribution,
  type PluginTone,
  type PromptDisplayComment,
  type PromptDisplayIssue,
  type PromptDisplaySkill,
  type UiLanguage,
  type UserPromptDisplay,
  type PluginViewBlock,
  SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
  type SessionDeliveryPrChecker,
  type SessionDeliveryPrInfo,
  type SessionPullRequestLink,
  type SessionPullRequestState,
  type SessionSourceBinding,
  isValidTeamShape,
  type TeamShape,
  VALID_TEAM_SHAPES,
} from "@mira/ui-api";
import { z } from "zod";
import {
  formatClaimMessage,
  formatParentIssueReason,
  formatHoldDuration,
  GithubClaimEngine,
  claimKindOf,
  isClaimLeaseExpired,
  openSubIssueCount,
  type ParsedRepo,
  parseClaimMessage,
  parsePathsInput,
  resolveGitCommonClaimsDir,
  resolveRootSessionId,
  type AcquireClaimInput,
  type ClaimConflictCode,
  type ClaimOperationResult,
  type HandoverClaimInput,
  type IssueClaimRecord,
  type PathOverlapConflict,
  type PathOverlapReport,
  type ReleaseClaimInput,
  type RenewClaimInput,
  type StatusLabelSyncResult,
  trimTrailingChars,
} from "./claims.ts";
import {
  createGithubClaimGuardHook,
  evaluateDeliveryTargetGuard,
  extractIssuesFromTaskPayload,
  extractLinkedIssuesFromText,
  findGhPrCommands,
  findGitPushCommands,
  GITHUB_CLAIM_GUARD_HOOK_ID,
  hasGhApiMergeCommand,
  MERGE_GATE_BLOCK_GUIDANCE,
} from "./guard.ts";
import {
  allConfiguredReviewLabels,
  buildDeliveryTargetPromptInstruction,
  CLAIM_MODES,
  DEFAULT_BLOCKING_LABELS_CSV,
  DEFAULT_CLAIM_LEASE_MINUTES,
  DEFAULT_CLAIM_MODE,
  DEFAULT_CLAIM_REF_PREFIX,
  DEFAULT_REVIEW_LABEL_MAP_CSV,
  DEFAULT_STATUS_LABEL_MAP_CSV,
  DELIVERY_TARGETS,
  deliveryTargetFieldSchema,
  findMatchingBlockingLabel,
  formatDeliveryTargetBadge,
  formatDeliveryTargetLabel,
  LIFECYCLE_STAGES,
  normalizeClaimRefPrefix,
  parseCsvLabels,
  parseDeliveryTarget,
  parseReviewLabelMap,
  parseStatusLabelMap,
  RELEASE_MODES,
  REPO_POLICY_KEYS,
  repoPolicyOverrideSchema,
  START_CLAIM_POLICIES,
  synthesizeWorkflowPolicy,
  TRUSTED_AUTHOR_MODES,
  type ClaimMode,
  type DeliveryTarget,
  type GithubIssueWorkflowPolicy,
  type IssueLifecycleStage,
  type ReleaseMode,
  type RepoPolicyOverride,
  type RepoPolicyOverrideKey,
  type ReviewLabelMap,
  type StartClaimPolicy,
  type StatusLabelMap,
  type TrustedAuthorMode,
} from "./policy.ts";
import {
  collectTrustedMaintainerLogins,
  evaluateExternalIssueGate,
  extractRawSpecBlock,
  extractTrustedSpec,
  filterTrustedComments,
  hashSpecContent,
  isBotLoginFormat,
  isTrustedAuthor,
  LEGACY_AUTO_START_LABEL,
  MIRA_SPEC_BEGIN,
  MIRA_SPEC_END,
  migrateLegacyAutomationConfig,
  normalizeLogin,
  parseExternalReviewOutput,
  renderSpecBlock,
  TRUSTED_AUTHOR_ASSOCIATIONS,
  upsertSpecBlockInBody,
  type BotLoginInput,
  type ExternalIssueGateDecision,
  type ExternalReviewResult,
  type ExternalReviewRisk,
  type ExternalReviewScope,
  type ExternalReviewVerdict,
  type ParsedSpecBlock,
  type StoredIssueReviewState,
} from "./external-review.ts";
import { hasRequiredComment } from "./required-comment.ts";
import {
  createGithubIssuesToolProvider,
  GITHUB_CLAIM_TOOL_DEFINITION,
  GITHUB_ISSUES_TOOL_PROVIDER_ID,
  GITHUB_OVERLAP_TOOL_DEFINITION,
} from "./tools.ts";
import {
  createGithubContentContribution,
  GITHUB_CONTENT_CONTRIBUTION_ID,
  GITHUB_CONTENT_PATTERNS,
} from "./content-renderer.ts";
import { createGithubUrlSchemeHandlers } from "./url-schemes.ts";
import { defaultTranslate, type PluginTranslator } from "./i18n.ts";
import {
  CACHE_HIT_HEADER,
  GithubClient,
  type GithubRequestPriority,
  type TokenProvider,
} from "./github-client.ts";
import {
  buildChangeGateNotice,
  CHANGE_GATE_COMMENT_MARKER,
  checkMigrationOrder,
  describeFailedFindings,
  parseMigrationVersion,
  formatGithubApprovedMergeComment,
  formatGithubChangeVerdictComment,
} from "./change-gate.ts";
import {
  buildGithubPermissionGuidance,
  formatCiPermissionGateHint,
  formatPreflightReport,
  isRateLimitedResponse,
  type PreflightReport,
  redactSecrets,
  runGithubCredentialPreflight,
} from "./preflight.ts";

export {
  buildGithubPermissionGuidance,
  formatCiPermissionGateHint,
  formatPreflightReport,
  isRateLimitedResponse,
  redactSecrets,
  runGithubCredentialPreflight,
};
export type { PreflightReport };

export {
  describeFailedFindings,
  formatGithubApprovedMergeComment,
  formatGithubChangeVerdictComment,
};

export {
  buildDeliveryTargetPromptInstruction,
  CLAIM_MODES,
  DEFAULT_BLOCKING_LABELS_CSV,
  DEFAULT_CLAIM_REF_PREFIX,
  DEFAULT_STATUS_LABEL_MAP_CSV,
  DELIVERY_TARGETS,
  deliveryTargetFieldSchema,
  evaluateDeliveryTargetGuard,
  extractIssuesFromTaskPayload,
  extractLinkedIssuesFromText,
  findGhPrCommands,
  findGitPushCommands,
  formatClaimMessage,
  formatDeliveryTargetBadge,
  formatDeliveryTargetLabel,
  formatHoldDuration,
  GITHUB_CLAIM_GUARD_HOOK_ID,
  GITHUB_CLAIM_TOOL_DEFINITION,
  GITHUB_CONTENT_CONTRIBUTION_ID,
  GITHUB_CONTENT_PATTERNS,
  GITHUB_ISSUES_TOOL_PROVIDER_ID,
  GITHUB_OVERLAP_TOOL_DEFINITION,
  GithubClaimEngine,
  hasGhApiMergeCommand,
  LIFECYCLE_STAGES,
  MERGE_GATE_BLOCK_GUIDANCE,
  normalizeClaimRefPrefix,
  parseClaimMessage,
  parseCsvLabels,
  parseDeliveryTarget,
  parsePathsInput,
  parseStatusLabelMap,
  resolveGitCommonClaimsDir,
  resolveRootSessionId,
  START_CLAIM_POLICIES,
  synthesizeWorkflowPolicy,
  normalizeLogin,
  isBotLoginFormat,
  collectTrustedMaintainerLogins,
  isTrustedAuthor,
  filterTrustedComments,
  extractRawSpecBlock,
  extractTrustedSpec,
  renderSpecBlock,
  upsertSpecBlockInBody,
  parseExternalReviewOutput,
  evaluateExternalIssueGate,
  migrateLegacyAutomationConfig,
  MIRA_SPEC_BEGIN,
  MIRA_SPEC_END,
  LEGACY_AUTO_START_LABEL,
  TRUSTED_AUTHOR_ASSOCIATIONS,
  TRUSTED_AUTHOR_MODES,
  RELEASE_MODES,
  DEFAULT_REVIEW_LABEL_MAP_CSV,
  parseReviewLabelMap,
  allConfiguredReviewLabels,
  type BotLoginInput,
  type ExternalIssueGateDecision,
  type ExternalReviewResult,
  type ExternalReviewRisk,
  type ExternalReviewScope,
  type ExternalReviewVerdict,
  type ParsedSpecBlock,
  type ReleaseMode,
  type ReviewLabelMap,
  type StoredIssueReviewState,
  type TrustedAuthorMode,
  type AcquireClaimInput,
  type ClaimConflictCode,
  type ClaimMode,
  type ClaimOperationResult,
  type DeliveryTarget,
  type GithubIssueWorkflowPolicy,
  type HandoverClaimInput,
  type IssueClaimRecord,
  type IssueLifecycleStage,
  type PathOverlapConflict,
  type PathOverlapReport,
  type ReleaseClaimInput,
  type RepoPolicyOverride,
  type RepoPolicyOverrideKey,
  type StartClaimPolicy,
  type StatusLabelMap,
  type StatusLabelSyncResult,
};

export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const GITHUB_ISSUES_PAGE_ID = "github.issues";
export const DEFAULT_TRIAGE_MARKER = "<!-- mira-issue-triage -->";

/** Skip reasons a start command reports to the automation run record. */
type IssueStartSkipReason =
  | "claim_conflict"
  | "unauthorized"
  | "pending_review"
  | "already_claimed"
  | "branch_or_pr_exists"
  | "parent_issue"
  | "missing_required_comment"
  | "not_ready";
export const DEFAULT_TRIAGE_LABELS = ["来源:反馈", "待确认"] as const;
export const DEFAULT_TRIAGE_ASK_TIMEOUT_SECONDS = 60;

export const githubIssuesSettingsSchema = z.object({
  repo: z
    .string()
    .default("")
    .describe("Target GitHub repository in owner/repo format (e.g. acme/demo)"),
  token: z
    .string()
    .default("")
    .describe(
      "GitHub Personal Access Token (optional for private repos; falls back to GITHUB_TOKEN / GH_TOKEN or local gh CLI login when empty)",
    ),
  labels: z
    .string()
    .default("")
    .describe("Optional comma-separated label filter"),
  state: z
    .enum(["open", "closed", "all"])
    .default("open")
    .describe("Issue state to sync"),
  defaultWorkspace: z
    .string()
    .default("")
    .describe("Default workspace directory when starting an issue (uses the active workspace if empty)"),
  defaultModel: z
    .string()
    .default("")
    .describe("Default lead model in provider/model[:effort] format; leave unset to auto-match from the dynamic lead candidate pool in Team Mode, or follow the Default Thread model"),
  defaultTeamMode: z
    .boolean()
    .default(true)
    .describe("Enable Team Mode by default when starting GitHub Issue sessions"),
  useWorktree: z
    .boolean()
    .default(true)
    .describe("Automatically create an isolated Git Worktree branch when starting an issue"),
  defaultPermissionMode: z
    .enum(["review", "default", "auto", "turbo"])
    .default("turbo")
    .describe("Default permission mode when starting work (defaults to turbo; destructive commands remain guarded)"),
  defaultDeliveryTarget: deliveryTargetFieldSchema
    .default("auto")
    .describe(
      "Default delivery target: auto merges only after hard rules, independent review, and your merge habit pass; pr opens the PR without merging",
    ),
  promptMode: z
    .enum(["minimal", "full"])
    .default("minimal")
    .describe("Default prompt mode: minimal sends only the issue number; full includes body and comments"),
  autoStartPrompt: z
    .string()
    .default("开工")
    .describe("Default instruction sent to the agent during Smart Start (empty falls back to the built-in default so project skills and workflows pick one or more issues)"),
  syncIntervalMinutes: z
    .number()
    .int()
    .min(0)
    .max(1440)
    .default(3)
    .describe("Auto-sync interval in minutes (0 for manual sync only; unchanged results consume no GitHub quota; pauses below 20% quota)"),
  apiBaseUrl: z
    .string()
    .default(DEFAULT_GITHUB_API_URL)
    .describe("GitHub REST API base URL"),
  claimMode: z
    .enum(CLAIM_MODES)
    .default(DEFAULT_CLAIM_MODE)
    .describe("Issue claim lock mode: remote uses shared atomic Git refs (refs/claims/issue-<number>), local prevents collisions on this machine only, off disables claim locks"),
  claimRefPrefix: z
    .string()
    .default(DEFAULT_CLAIM_REF_PREFIX)
    .describe("Git ref prefix for remote claim locks (maps to refs/<prefix><number>, default claims/issue-)"),
  claimLeaseMinutes: z
    .number()
    .int()
    .min(5)
    .max(1440)
    .default(DEFAULT_CLAIM_LEASE_MINUTES)
    .describe("Claim lease duration in minutes (default 60; active Mira sessions auto-renew below half remaining; expired leases require --takeover)"),
  autoClaimOnStart: z
    .boolean()
    .default(true)
    .describe("Enable claim coordination on single/batch start and auto-release when merged or marked done"),
  startClaimPolicy: z
    .enum(START_CLAIM_POLICIES)
    .default("adaptive")
    .describe(
      "Start claim policy: adaptive/auto acquire atomically before starting, check-only checks conflicts and lets the agent acquire, off skips prechecks and auto-claiming",
    ),
  maxActiveClaimsPerSession: z
    .number()
    .int()
    .min(0)
    .max(50)
    .default(0)
    .describe("Max concurrent active claims per session (0 means unlimited)"),
  claimBudgetMinutes: z
    .number()
    .int()
    .min(0)
    .max(10080)
    .default(0)
    .describe("Per-issue claim duration budget in minutes (0 means unlimited; prompts for a decision when exceeded under the claim guard)"),
  enforceClaimGuard: z
    .boolean()
    .default(false)
    .describe("Verify issue claim ownership and time budget before dispatching coder subagents or running gh pr create/merge"),
  checkBlockedDependencies: z
    .boolean()
    .default(true)
    .describe("Verify native GitHub blockedBy open dependencies before claiming or remotely starting an issue"),
  skipParentIssues: z
    .boolean()
    .default(true)
    .describe("Auto-start skips tracking parent issues with open native sub-issues; manual start refuses them unless an explicit reason is provided"),
  requiredCommentHeading: z
    .string()
    .default("")
    .describe("Required heading text in a trusted comment before an issue may start (empty disables this check)"),
  requiredCommentPrompt: z
    .string()
    .default("")
    .describe("Instructions for the read-only session autopilot launches when the required comment is missing (empty skips without starting a session)"),
  blockingLabels: z
    .string()
    .default(DEFAULT_BLOCKING_LABELS_CSV)
    .describe("Comma-separated label patterns treated as blocked/on-hold; matching issues are unavailable and block auto-claiming"),
  overlapBaseBranch: z
    .string()
    .default("")
    .describe("Base branch for changed-path overlap checks (e.g. main or dev; empty detects the repository default branch)"),
  syncStatusLabels: z
    .boolean()
    .default(false)
    .describe("Automatically sync GitHub lifecycle status labels (in progress, review, blocked, clear on done/closed)"),
  statusLabelMap: z
    .string()
    .default(DEFAULT_STATUS_LABEL_MAP_CSV)
    .describe("Lifecycle status label map (ready=...,in_progress=...,review=...,blocked=...)"),
  credentialPreflight: z
    .boolean()
    .default(true)
    .describe("Check GitHub credential permissions with read-only requests on settings changes and first project open; `mira github preflight` still works when off"),
  trustedAuthors: z
    .enum(TRUSTED_AUTHOR_MODES)
    .default("association")
    .describe("Trusted author policy: association trusts OWNER/MEMBER/COLLABORATOR, association+extra adds extra accounts, none sends everything to read-only review"),
  trustedAuthorExtras: z
    .string()
    .default("")
    .describe("Comma-separated extra trusted GitHub logins (only used when trustedAuthors=association+extra)"),
  releaseMode: z
    .enum(RELEASE_MODES)
    .default("strict")
    .describe("Release mode for reviewed external issues: strict adds pending label for manual confirmation; relaxed auto-releases low-risk small changes"),
  reviewLabelMap: z
    .string()
    .default(DEFAULT_REVIEW_LABEL_MAP_CSV)
    .describe("External issue review label map (pending=...,invalid=...,duplicate=...,harmful=...)"),
  reviewCloseOnReject: z
    .boolean()
    .default(false)
    .describe("Automatically close external issues judged invalid, duplicate, or harmful"),
});

export type GithubIssuesSettings = z.output<typeof githubIssuesSettingsSchema>;

export type IssueWorkStatus = "open" | "in_progress" | "done";
export type IssueSessionMode = "work" | "triage";

export interface SyncedGithubComment {
  readonly id: string;
  readonly author: string;
  readonly authorAssociation?: string;
  readonly body: string;
  readonly createdAt: string;
  readonly url?: string;
}

export interface SyncedGithubPullRequest {
  readonly number: number;
  readonly url: string;
  readonly title?: string;
  readonly state: SessionPullRequestState;
  readonly branch?: string;
  readonly mergedAt?: string;
  readonly updatedAt: number;
}

export interface SyncedGithubIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: "open" | "closed";
  readonly stateReason?: string;
  readonly closedAt?: string;
  readonly completedAt?: string;
  readonly completionKey?: string;
  readonly url: string;
  readonly author: string;
  readonly authorAssociation?: string;
  readonly labels: readonly string[];
  readonly assignees?: readonly string[];
  readonly createdAt?: string;
  readonly updatedAt: string;
  readonly commentsCount?: number;
  readonly commentsList?: readonly SyncedGithubComment[];
  readonly commentsSyncedAt?: number;
  readonly workStatus: IssueWorkStatus;
  readonly sessionId?: string;
  readonly sessionMode?: IssueSessionMode;
  readonly sessionIds?: readonly string[];
  readonly pullRequest?: SyncedGithubPullRequest;
  readonly workspaceCwd?: string;
  readonly projectCwd?: string;
  readonly selectedModel?: { readonly provider: string; readonly id: string };
  readonly thinkingLevel?: string;
  readonly teamMode?: boolean;
  readonly useWorktree?: boolean;
  readonly worktreeBranch?: string;
  readonly permissionMode?: string;
  readonly deliveryTarget?: DeliveryTarget;
}

/**
 * Extract candidate change-path prefixes from an Issue body for overlap checks.
 * Accepts backticked code and plain `dir/sub/...` tokens; only tokens whose first
 * segment is a real top-level directory of the repository checkout are kept.
 */
export function parseIssueBodyCandidatePaths(
  body: string,
  cwd: string | undefined,
): string[] {
  if (!body || !cwd) return [];
  let topLevel: Set<string>;
  try {
    if (!fs.statSync(cwd).isDirectory()) return [];
    topLevel = new Set(
      fs
        .readdirSync(cwd, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
    );
  } catch {
    return [];
  }
  if (topLevel.size === 0) return [];
  const selected: string[] = [];
  // File names are at most 255 characters, which also keeps the scan linear.
  const tokenPattern = /(?:\.\/)?[A-Za-z0-9_.@-]{1,255}(?:\/[A-Za-z0-9_.@*-]{1,255})+/g;
  for (const match of body.matchAll(tokenPattern)) {
    let token = match[0].trim();
    token = token.replace(/^\.\//, "");
    token = token.replace(/\/\*\*?$/, "");
    token = trimTrailingChars(trimTrailingChars(token, ".,;:"), "/");
    if (!token) continue;
    const segments = token.split("/");
    if (segments.length < 2) continue;
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
      continue;
    }
    if (!topLevel.has(segments[0]!)) continue;
    selected.push(token);
  }
  return parsePathsInput(selected);
}

interface GithubApiPullRequestResponse {
  readonly number: number;
  readonly title?: string | null;
  readonly body?: string | null;
  readonly html_url: string;
  readonly state?: string;
  readonly draft?: boolean;
  readonly merged?: boolean;
  readonly merged_at?: string | null;
  readonly head?: { readonly ref?: string } | null;
}

interface GithubApiIssueResponse {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null;
  readonly state?: string;
  readonly state_reason?: string | null;
  readonly closed_at?: string | null;
  readonly html_url: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly comments?: number;
  readonly user?: { readonly login?: string } | null;
  readonly author_association?: string;
  readonly assignees?: readonly { readonly login?: string }[] | null;
  readonly labels?: readonly (string | { readonly name?: string })[];
  readonly pull_request?: unknown;
}

interface GithubApiCommentResponse {
  readonly id: number | string;
  readonly body?: string | null;
  readonly html_url?: string;
  readonly created_at?: string;
  readonly author_association?: string;
  readonly user?: { readonly login?: string } | null;
}

export function isReopenTransition(
  prev: Pick<SyncedGithubIssue, "state" | "workStatus" | "stateReason"> | undefined,
  remoteState: "open" | "closed",
  remoteStateReason: string | undefined,
): boolean {
  if (remoteState !== "open" || !prev) return false;
  if (prev.state === "closed") return true;
  // GitHub keeps state_reason="reopened" for as long as the issue stays open; reset only once.
  return (
    prev.workStatus === "done" &&
    remoteStateReason?.toLowerCase() === "reopened" &&
    prev.stateReason?.toLowerCase() !== "reopened"
  );
}

export function computeCompletionTransition(
  prev: SyncedGithubIssue | undefined,
  next: {
    readonly state: "open" | "closed";
    readonly stateReason?: string;
    readonly closedAt?: string;
    readonly workStatus: IssueWorkStatus;
    readonly pullRequest?: SyncedGithubPullRequest;
    readonly updatedAt: string;
  },
): { readonly completedAt?: string; readonly completionKey?: string } {
  const nextNotPlanned =
    next.state === "closed" && isNonCompletedGithubCloseReason(next.stateReason);
  const nextDone = !nextNotPlanned && (next.workStatus === "done" || next.state === "closed");
  if (!nextDone) {
    return {};
  }
  const prevNotPlanned =
    prev?.state === "closed" && isNonCompletedGithubCloseReason(prev.stateReason);
  const prevDone =
    Boolean(prev) &&
    !prevNotPlanned &&
    (prev!.workStatus === "done" || prev!.state === "closed");
  if (prevDone && prev?.completedAt && prev?.completionKey) {
    return { completedAt: prev.completedAt, completionKey: prev.completionKey };
  }
  const mergedAt =
    next.pullRequest?.state === "merged" ? next.pullRequest.mergedAt : undefined;
  if (mergedAt && next.pullRequest) {
    return {
      completedAt: mergedAt,
      completionKey: `pr:${next.pullRequest.number}:${mergedAt}`,
    };
  }
  if (next.state === "closed" && next.closedAt) {
    return {
      completedAt: next.closedAt,
      completionKey: `closed:${next.closedAt}`,
    };
  }
  if (next.pullRequest?.state === "merged") {
    return {
      completedAt: next.updatedAt,
      completionKey: `pr:${next.pullRequest.number}:${next.updatedAt}`,
    };
  }
  return {
    completedAt: next.updatedAt,
    completionKey: `done:${next.updatedAt}`,
  };
}

/** Initial title of an auto-start session; replaced by `#N title` once it claims an issue. */
const AUTO_START_TITLE_PREFIX = "智能开工";

interface LiveSessionSnapshot {
  readonly id: string;
  readonly parentSessionId?: string;
  readonly cwd: string;
  readonly projectCwd?: string;
  readonly title?: string;
  readonly status: "idle" | "running" | "error" | "disposed";
  readonly archived?: boolean;
  readonly model?: { readonly provider?: string; readonly id: string };
  readonly thinkingLevel?: string;
  readonly permissionMode?: string;
  readonly teamMode?: boolean;
  readonly worktree?: {
    readonly enabled: boolean;
    readonly path?: string;
    readonly branch?: string;
  };
  readonly outcome?: {
    readonly state?: string;
    readonly summary?: string;
  };
  readonly recap?: {
    readonly text?: string;
  };
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly lastActiveAt?: number;
  readonly activity?: { readonly state?: string };
  readonly waitingAgentNames?: readonly string[];
}

/** Grace window: a prior claim session active within this window is still considered working. */
export const ACTIVE_PRIOR_SESSION_GRACE_MS = 10 * 60_000;

const ACTIVE_PRIOR_SESSION_ACTIVITY_KEYS: Readonly<Record<string, string>> = {
  thinking: "session.activity.thinking",
  tool: "session.activity.tool",
  stalled: "session.activity.stalled",
  waiting_agents: "session.activity.waiting_agents",
  waiting_input: "session.activity.waiting_input",
  waiting_approval: "session.activity.waiting_approval",
};

const SETTLED_OUTCOME_STATES: ReadonlySet<string> = new Set(["done", "can_close"]);

/**
 * Liveness check for the session holding a prior issue claim. Auto-handover at
 * start time is only allowed when this returns `active: false`; an active prior
 * session must be continued or explicitly taken over with `--force-claim`.
 */
export function isPriorClaimSessionActive(
  snap: LiveSessionSnapshot | undefined,
  now: number = Date.now(),
  t: PluginTranslator = defaultTranslate,
): { readonly active: boolean; readonly reason?: string } {
  if (!snap) return { active: false, reason: t("session.state.missing") };
  if (snap.status === "disposed") return { active: false, reason: t("session.state.disposed") };
  if (snap.archived === true) return { active: false, reason: t("session.state.archived") };
  if (snap.status === "running") return { active: true, reason: t("session.state.running") };
  const activityState = snap.activity?.state;
  if (activityState) {
    const activityKey = ACTIVE_PRIOR_SESSION_ACTIVITY_KEYS[activityState];
    if (activityKey) return { active: true, reason: t(activityKey) };
  }
  if ((snap.waitingAgentNames?.length ?? 0) > 0) {
    return { active: true, reason: t("session.state.activeAgents") };
  }
  const outcomeState = snap.outcome?.state;
  if (outcomeState && !SETTLED_OUTCOME_STATES.has(outcomeState)) {
    return { active: true, reason: t("session.state.unsettled") };
  }
  if (
    typeof snap.lastActiveAt === "number" &&
    now - snap.lastActiveAt < ACTIVE_PRIOR_SESSION_GRACE_MS
  ) {
    return { active: true, reason: t("session.state.recent") };
  }
  return { active: false };
}

/**
 * Whether a bound triage session is idle enough that a re-triggered triage may
 * start alongside it. Running / waiting-for-answer (ask or approval) / agents
 * in flight / unsettled outcomes still block; unlike the claim liveness check
 * there is no recent-activity grace, so a settled session stops blocking right
 * away. Missing snapshots are not considered idle (caller decides).
 */
export function isIdleTriageRetriggerSession(
  snap: LiveSessionSnapshot | undefined,
): boolean {
  if (!snap) return false;
  if (snap.status === "disposed" || snap.archived === true) return true;
  if (snap.status === "running") return false;
  const activityState = snap.activity?.state;
  if (activityState && ACTIVE_PRIOR_SESSION_ACTIVITY_KEYS[activityState]) {
    return false;
  }
  if ((snap.waitingAgentNames?.length ?? 0) > 0) return false;
  const outcomeState = snap.outcome?.state;
  if (outcomeState && !SETTLED_OUTCOME_STATES.has(outcomeState)) {
    return false;
  }
  return true;
}

/** Above this share of the context window a triage session is not continued. */
const TRIAGE_CONTINUE_MAX_CONTEXT_RATIO = 0.75;

/**
 * Whether delivering a reply now would interrupt the triage session. A settled
 * `needs_user` / `blocked` outcome does not count: the reply may be exactly what it needs.
 */
function isTriageSessionBusy(snap: LiveSessionSnapshot): boolean {
  const activityState = snap.activity?.state;
  return (
    snap.status === "running" ||
    Boolean(activityState && ACTIVE_PRIOR_SESSION_ACTIVITY_KEYS[activityState]) ||
    (snap.waitingAgentNames?.length ?? 0) > 0 ||
    snap.outcome?.state === "background"
  );
}

/**
 * Claim worktree/branch fields derived from the worktree the session is
 * actually bound to. Never invents a branch for a worktree that does not exist
 * yet: without a bound worktree path only the fallback cwd (repo root) is
 * recorded, with no branch.
 */
function resolveBoundSessionWorktree(
  snap: Pick<LiveSessionSnapshot, "worktree"> | undefined,
  fallbackCwd: string,
): { readonly worktree: string; readonly branch?: string } {
  const boundPath = snap?.worktree?.path?.trim();
  if (boundPath) {
    const boundBranch = snap?.worktree?.branch?.trim();
    return { worktree: boundPath, ...(boundBranch ? { branch: boundBranch } : {}) };
  }
  return { worktree: fallbackCwd };
}

interface ScopedAppLike {
  uiLanguage?(): UiLanguage;
  readonly sessions: {
    list?(options?: { readonly includeArchived?: boolean }): readonly LiveSessionSnapshot[];
    get?(sessionId: string): LiveSessionSnapshot | undefined;
    start(options: {
      readonly cwd: string;
      readonly prompt: string;
      readonly display?: UserPromptDisplay;
      readonly title?: string;
      readonly model?: { readonly provider: string; readonly id: string };
      readonly thinkingLevel?: string;
      readonly permissionMode?: string;
      readonly teamMode?: boolean;
      readonly rigor?: "strict";
      readonly shape?: TeamShape;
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
      readonly worktree?: boolean;
      readonly worktreeBranch?: string;
      readonly routingContext?: string;
      readonly leadGoverned?: boolean;
      readonly operatorInitiated?: boolean;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }): Promise<{ readonly id: string; readonly cwd: string; readonly projectCwd?: string }>;
    deliver?(sessionId: string, text: string): Promise<void>;
    getContextUsage?(
      sessionId: string,
    ): Promise<{ readonly usedTokens: number; readonly windowTokens: number } | undefined>;
    setModel?(
      sessionId: string,
      model: { readonly provider?: string; readonly id: string } | null,
      thinkingLevel?: string,
      options?: { readonly operatorInitiated?: boolean },
    ): Promise<void>;
    setThinkingLevel?(sessionId: string, level: string): Promise<unknown>;
    setPermissionMode?(
      sessionId: string,
      mode: "review" | "default" | "auto" | "turbo",
    ): Promise<unknown>;
    setTeamMode?(sessionId: string, enabled: boolean): Promise<unknown>;
    setWorktree?(sessionId: string, enabled: boolean): Promise<unknown>;
    reportWorktree?(sessionId: string, worktreePath: string): Promise<void>;
    abort?(
      sessionId: string,
      options?: {
        readonly cascade?: boolean;
        readonly jobs?: boolean;
        readonly wait?: boolean;
      },
    ): Promise<void>;
    setOutcome?(
      sessionId: string,
      outcome: {
        readonly state: "done" | "needs_user" | "blocked" | "background" | "can_close";
        readonly summary: string;
        readonly userTodo?: readonly string[];
      },
    ): void;
    archive?(sessionId: string): Promise<unknown>;
    unarchive?(sessionId: string): unknown;
    updateMetadata?(
      sessionId: string,
      patch: Readonly<Record<string, unknown>>,
    ): Promise<unknown>;
    setTitle?(sessionId: string, title: string): Promise<unknown>;
    /** Shows an in-session approval card; resolves once the user allows or denies it. */
    requestInteractiveApproval?(
      sessionId: string,
      input: {
        readonly action: string;
        readonly detail?: Readonly<Record<string, unknown>>;
      },
    ): Promise<{ readonly kind: "allow" } | { readonly kind: "deny"; readonly reason?: string }>;
  };
  readonly workspaces: {
    getDefault(): Promise<{ readonly path: string } | undefined>;
    list?(): Promise<readonly { readonly path: string }[]>;
  };
  readonly views: {
    invalidate(pageId?: string): void;
  };
  readonly commands?: {
    invoke<TResult = unknown>(
      id: string,
      input?: Record<string, unknown>,
    ): Promise<TResult>;
  };
  readonly events?: {
    on<T = unknown>(topic: string, handler: (payload: T) => void): DisposeFn;
  };
  readonly changeGate?: {
    evaluate(subject: ChangeSubject): Promise<ChangeVerdict>;
    get(key: string, revision?: string): Promise<ChangeVerdict | undefined>;
  };
  readonly team?: {
    checkMergeReadiness(input: {
      readonly cwd?: string;
      readonly headSha?: string;
      readonly files: readonly string[];
      readonly patch?: string;
      readonly labels?: readonly string[];
      readonly sessionId?: string;
    }): Promise<{
      readonly ok: boolean;
      readonly level: string;
      readonly triggers: readonly string[];
      readonly required: readonly string[];
      readonly missing: readonly {
        readonly kind: string;
        readonly roles: readonly string[];
        readonly command: string;
        readonly reason: string;
      }[];
      readonly blockedReason?: string;
    }>;
  };
  readonly storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set<T = unknown>(key: string, value: T): Promise<void>;
    list?(prefix?: string): Promise<readonly string[]>;
  };
  notify(notice: {
    readonly title?: string;
    readonly message: string;
    readonly tone?: "default" | "brand" | "success" | "warning" | "danger";
    readonly navigate?:
      | { readonly kind: "session"; readonly sessionId: string; readonly cwd?: string }
      | { readonly kind: "page"; readonly pageId: string; readonly itemId?: string }
      | { readonly kind: "plugin-settings"; readonly pluginId: string }
      | { readonly kind: "url"; readonly url: string };
    readonly channelText?: string;
    readonly externalOnly?: boolean;
    readonly skipInboxAlert?: boolean;
    readonly alertKey?: string;
    readonly resolveOnSessionDone?: boolean;
  }): void;
  every(
    jobId: string,
    intervalMs: number,
    fn: () => void | Promise<void>,
  ): DisposeFn;
}

interface AppHostLike {
  forPlugin(pluginId: string): ScopedAppLike;
}

export interface GithubIssuesPluginOptions {
  readonly fetchImpl?: typeof fetch;
  /** Test-only hook: allow `autoPreflight` to run even when `fetchImpl` is injected. */
  readonly allowAutoPreflightInTests?: boolean;
}

const STORAGE_ISSUES_KEY = "issues";
const STORAGE_LAST_SYNC_KEY = "lastSyncAt";

const VALID_PERMISSIONS = new Set(["review", "default", "auto", "turbo"]);

const VALID_EFFORT_LEVELS = new Set([
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function parseModelSpec(raw: unknown): {
  readonly model?: { readonly provider: string; readonly id: string };
  readonly thinkingLevel?: string;
} {
  if (typeof raw !== "string") {
    const model = parseModelArg(raw);
    return model ? { model } : {};
  }
  let trimmed = raw.trim();
  if (!trimmed) return {};
  let thinkingLevel: string | undefined;
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const suffix = trimmed.slice(lastColon + 1).trim().toLowerCase();
    if (VALID_EFFORT_LEVELS.has(suffix)) {
      thinkingLevel = suffix;
      trimmed = trimmed.slice(0, lastColon).trim();
    }
  }
  const model = parseModelArg(trimmed);
  return {
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

function isValidPermission(
  val: unknown,
): val is "review" | "default" | "auto" | "turbo" {
  return typeof val === "string" && VALID_PERMISSIONS.has(val);
}

/**
 * Lead-model governance rejections must reach the caller with their
 * structured `code` / `data` intact so an external agent can read the error and
 * retry without a `model` argument — never flatten them into a plain message.
 */
const LEAD_GOVERNANCE_ERROR_CODES: ReadonlySet<string> = new Set([
  "LEAD_MODEL_NOT_ALLOWED",
  "NO_LEAD_CANDIDATE_AVAILABLE",
]);

function isLeadGovernanceRejection(err: unknown): boolean {
  const code = (err as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && LEAD_GOVERNANCE_ERROR_CODES.has(code);
}

/**
 * Operator marker: only the desktop launch/configure payload sets
 * `operatorInitiated` (see contract `launch-payload`). CLI and automation
 * invocations never carry it — they are always treated as non-user operations,
 * because a CLI caller cannot be told apart from an external agent.
 */
function readOperatorInitiated(
  payload: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return payload?.operatorInitiated === true;
}

function parseModelArg(
  raw: unknown,
): { readonly provider: string; readonly id: string } | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const slash = trimmed.indexOf("/");
    if (slash > 0 && slash < trimmed.length - 1) {
      return {
        provider: trimmed.slice(0, slash).trim(),
        id: trimmed.slice(slash + 1).trim(),
      };
    }
    return undefined;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as { provider?: unknown; id?: unknown };
    if (
      typeof rec.provider === "string" &&
      typeof rec.id === "string" &&
      rec.provider.trim() &&
      rec.id.trim()
    ) {
      return { provider: rec.provider.trim(), id: rec.id.trim() };
    }
  }
  return undefined;
}

function formatCompactModelName(model?: {
  readonly provider?: string;
  readonly id: string;
}): string | undefined {
  if (!model?.id) return undefined;
  const base = model.id.includes("/")
    ? (model.id.split("/").pop() ?? model.id)
    : model.id;
  const cleaned = base.replace(/-202\d{5}$/, "");
  return cleaned.length > 22 ? `${cleaned.slice(0, 20)}…` : cleaned;
}

function formatShortDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!match) return iso.slice(0, 10);
  return `${match[2]}-${match[3]}`;
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return formatShortDate(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatAuthorAssociation(
  assoc?: string,
  t: PluginTranslator = defaultTranslate,
): string | undefined {
  switch (assoc) {
    case "OWNER":
      return t("author.assoc.OWNER");
    case "MEMBER":
      return t("author.assoc.MEMBER");
    case "COLLABORATOR":
      return t("author.assoc.COLLABORATOR");
    case "CONTRIBUTOR":
      return t("author.assoc.CONTRIBUTOR");
    default:
      return undefined;
  }
}

export function parseRepoSlug(
  raw: string,
): { readonly owner: string; readonly repo: string } | null {
  const trimmed = raw
    .trim()
    .replace(/^git@github\.com:/i, "")
    .replace(/^ssh:\/\/git@github\.com\//i, "")
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "");
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  return { owner: parts[0]!, repo: parts[1]! };
}

export interface ParsedGithubPrUrl {
  readonly owner: string;
  readonly repo: string;
  readonly slug: string;
  readonly number: number;
  readonly url: string;
}

const GITHUB_PR_URL_RE =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/[^\s)"'<>`.,;!?]*)?/gi;

export function parseGithubPrUrl(raw: string): ParsedGithubPrUrl | null {
  const match = new RegExp(GITHUB_PR_URL_RE.source, "i").exec(raw.trim());
  if (!match) return null;
  const owner = match[1]!;
  const repo = match[2]!;
  const num = Number.parseInt(match[3]!, 10);
  if (!Number.isInteger(num) || num <= 0) return null;
  return {
    owner,
    repo,
    slug: `${owner}/${repo}`,
    number: num,
    url: `https://github.com/${owner}/${repo}/pull/${num}`,
  };
}

export function extractGithubPrUrlsFromText(
  text: string,
  expectedRepoSlug?: string,
): readonly ParsedGithubPrUrl[] {
  if (!text) return [];
  const expectedLower = expectedRepoSlug?.trim().toLowerCase();
  const seen = new Set<string>();
  const matches: ParsedGithubPrUrl[] = [];
  const re = new RegExp(GITHUB_PR_URL_RE.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const owner = m[1]!;
    const repo = m[2]!;
    const num = Number.parseInt(m[3]!, 10);
    if (!Number.isInteger(num) || num <= 0) continue;
    const slug = `${owner}/${repo}`;
    if (expectedLower && slug.toLowerCase() !== expectedLower) continue;
    const canonical = `https://github.com/${owner}/${repo}/pull/${num}`;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    matches.push({ owner, repo, slug, number: num, url: canonical });
  }
  return matches;
}

export function extractPrNumberHintFromText(text?: string): number | null {
  if (!text) return null;
  const urlMatch = parseGithubPrUrl(text);
  if (urlMatch) return urlMatch.number;
  const refMatch = /\bPR\s*#(\d+)\b/i.exec(text);
  if (refMatch) {
    const num = Number.parseInt(refMatch[1]!, 10);
    if (Number.isInteger(num) && num > 0) return num;
  }
  return null;
}

export function extractIssueNumberFromSessionTitle(title?: string): {
  readonly number: number;
  readonly cleanTitle: string;
} | null {
  if (!title) return null;
  const match = /^#(\d+)\s+(\S.*)$/.exec(title.trim());
  if (!match) return null;
  const num = Number.parseInt(match[1]!, 10);
  if (!Number.isInteger(num) || num <= 0) return null;
  return { number: num, cleanTitle: match[2]!.trim() };
}

function extractTextFragments(value: unknown, depth = 0): string {
  if (depth > 4 || value === null || value === undefined) return "";
  if (typeof value === "string") return value.slice(0, 8000);
  if (Array.isArray(value)) {
    return value
      .slice(0, 20)
      .map((item) => extractTextFragments(item, depth + 1))
      .filter(Boolean)
      .join("\n")
      .slice(0, 8000);
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ["stdout", "stderr", "text", "output", "content", "message", "url"]) {
      if (key in rec) {
        const chunk = extractTextFragments(rec[key], depth + 1);
        if (chunk) parts.push(chunk);
      }
    }
    return parts.join("\n").slice(0, 8000);
  }
  return "";
}

function normalizeGithubPrState(
  raw: GithubApiPullRequestResponse,
): SessionPullRequestState {
  if (raw.merged || raw.merged_at) return "merged";
  if (raw.state === "closed") return "closed";
  if (raw.draft) return "draft";
  return "open";
}

function formatPrStateLabel(
  state: SessionPullRequestState,
  t: PluginTranslator = defaultTranslate,
): string {
  switch (state) {
    case "merged":
      return t("pr.state.merged");
    case "draft":
      return t("pr.state.draft");
    case "closed":
      return t("pr.state.closed");
    default:
      return t("pr.state.open");
  }
}

function formatPrBadgeLabel(
  pr: SyncedGithubPullRequest,
  t: PluginTranslator = defaultTranslate,
): string {
  if (pr.state === "open") return `PR #${pr.number}`;
  return `PR #${pr.number} · ${formatPrStateLabel(pr.state, t)}`;
}

function prStateTone(state: SessionPullRequestState): PluginTone {
  switch (state) {
    case "merged":
      return "success";
    case "open":
      return "brand";
    case "closed":
      return "danger";
    default:
      return "default";
  }
}

function buildSessionSourceBinding(
  issue: SyncedGithubIssue,
  repoSlug: string,
  modeOverride?: IssueSessionMode,
  useIssueBoard = false,
): SessionSourceBinding {
  const effectiveMode =
    modeOverride ??
    issue.sessionMode ??
    (issue.workStatus === "in_progress" ? "work" : undefined);
  const issueKey = githubIssueKey(repoSlug, issue.number);
  return {
    pluginId: useIssueBoard ? ISSUE_BOARD_PLUGIN_ID : "github-issues",
    pageId: useIssueBoard ? ISSUE_BOARD_PAGE_ID : GITHUB_ISSUES_PAGE_ID,
    itemId: `${GITHUB_ISSUE_PROVIDER_ID}:${issueKey}`,
    kind: ISSUE_SOURCE_KIND,
    repo: repoSlug,
    number: issue.number,
    label: `#${issue.number}`,
    title: issue.title,
    url: issue.url,
    workStatus: issue.workStatus,
    ...(effectiveMode ? { mode: effectiveMode } : {}),
  };
}

function buildSessionPullRequestLink(
  pr: SyncedGithubPullRequest,
  repoSlug?: string,
  issueNumbers?: readonly number[],
): SessionPullRequestLink {
  return {
    number: pr.number,
    url: pr.url,
    ...(pr.title ? { title: pr.title } : {}),
    state: pr.state,
    ...(repoSlug ? { repo: repoSlug } : {}),
    ...(pr.branch ? { branch: pr.branch } : {}),
    ...(issueNumbers && issueNumbers.length > 0 ? { issueNumbers } : {}),
    updatedAt: pr.updatedAt,
  };
}

function buildDeliveryTargetSelectField(
  defaultValue: DeliveryTarget,
  showInConfigure = false,
  t: PluginTranslator = defaultTranslate,
): PluginLaunchSelectField {
  return {
    key: "deliveryTarget",
    label: t("launch.deliveryTarget.label"),
    hint: t("launch.deliveryTarget.hint"),
    defaultValue,
    showInConfigure,
    options: [
      { value: "auto", label: t("launch.deliveryTarget.auto") },
      { value: "pr", label: t("launch.deliveryTarget.pr") },
    ],
  };
}

function buildSessionMetadataForIssues(
  issues: readonly SyncedGithubIssue[],
  repoSlug: string,
  deliveryTarget?: DeliveryTarget,
  options?: {
    readonly mode?: IssueSessionMode;
    readonly unattended?: boolean;
    readonly useIssueBoard?: boolean;
  },
): Record<string, unknown> {
  const effectiveRepo = repoSlug || "GitHub";
  const sources = issues.map((issue) =>
    buildSessionSourceBinding(
      issue,
      effectiveRepo,
      options?.mode,
      options?.useIssueBoard ?? false,
    ),
  );
  const prGroups = new Map<
    string,
    { pr: SyncedGithubPullRequest; issueNums: number[] }
  >();
  for (const issue of issues) {
    if (!issue.pullRequest) continue;
    const key = `${effectiveRepo.toLowerCase()}#${issue.pullRequest.number}`;
    const existing = prGroups.get(key);
    if (existing) {
      if (!existing.issueNums.includes(issue.number)) {
        existing.issueNums.push(issue.number);
      }
      if ((issue.pullRequest.updatedAt ?? 0) >= (existing.pr.updatedAt ?? 0)) {
        existing.pr = issue.pullRequest;
      }
    } else {
      prGroups.set(key, { pr: issue.pullRequest, issueNums: [issue.number] });
    }
  }
  const pullRequests = [...prGroups.values()].map(({ pr, issueNums }) =>
    buildSessionPullRequestLink(
      pr,
      repoSlug ? repoSlug : undefined,
      issueNums,
    ),
  );
  const issueLabels = Array.from(
    new Set(issues.flatMap((i) => i.labels.map((l) => l.trim()).filter(Boolean))),
  );
  const issueKeys = issues.map((i) => githubIssueKey(effectiveRepo, i.number));
  return {
    ...(issues.length > 0
      ? {
          issueId: `${GITHUB_ISSUE_PROVIDER_ID}:${issueKeys[0]}`,
          issueIds: issues.map(
            (i) => `${GITHUB_ISSUE_PROVIDER_ID}:${githubIssueKey(effectiveRepo, i.number)}`,
          ),
          issueProviderId: GITHUB_ISSUE_PROVIDER_ID,
          issueKey: issueKeys[0],
          issueKeys,
          issueTitle: issues[0]!.title,
        }
      : {}),
    ...(sources[0] ? { source: sources[0] } : {}),
    sources,
    issueNumbers: issues.map((i) => i.number),
    ...(issueLabels.length > 0 ? { issueLabels } : {}),
    ...(deliveryTarget ? { deliveryTarget } : {}),
    ...(options?.mode ? { mode: options.mode } : {}),
    ...(options?.unattended !== undefined
      ? { unattended: options.unattended }
      : {}),
    // Explicit undefined clears stale keys: session metadata is shallow-merged.
    pullRequest: pullRequests[0],
    pullRequests: pullRequests.length > 0 ? pullRequests : undefined,
  };
}

export function resolveTriagePromptFilePath(
  cwd: string,
  promptFile: string,
  t: PluginTranslator = defaultTranslate,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly message: string } {
  const trimmed = promptFile.trim();
  if (!trimmed) {
    return { ok: false, message: t("triage.promptFile.empty") };
  }
  if (path.isAbsolute(trimmed)) {
    return { ok: false, message: t("triage.promptFile.absolute") };
  }
  const repoRoot = path.resolve(cwd);
  const resolved = path.resolve(repoRoot, trimmed);
  const rel = path.relative(repoRoot, resolved);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, message: t("triage.promptFile.outside", { path: trimmed }) };
  }
  if (!fs.existsSync(resolved)) {
    return { ok: false, message: t("triage.promptFile.notFound", { path: trimmed }) };
  }
  try {
    const realRoot = fs.realpathSync(repoRoot);
    const realTarget = fs.realpathSync(resolved);
    const realRel = path.relative(realRoot, realTarget);
    if (!realRel || realRel === "." || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return { ok: false, message: t("triage.promptFile.symlinkOutside", { path: trimmed }) };
    }
    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) {
      return { ok: false, message: t("triage.promptFile.notFile", { path: trimmed }) };
    }
    return { ok: true, path: realTarget };
  } catch (err) {
    return {
      ok: false,
      message: t("triage.promptFile.readError", {
        error: err instanceof Error ? err.message : String(err),
      }),
    };
  }
}

export function renderTriagePromptTemplate(
  template: string,
  vars: {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly marker: string;
  },
): string {
  return template
    .replaceAll("{{issue.number}}", String(vars.number))
    .replaceAll("{{issue.title}}", vars.title)
    .replaceAll("{{issue.url}}", vars.url)
    .replaceAll("{{marker}}", vars.marker);
}

export function buildDefaultTriagePrompt(
  issue: Pick<SyncedGithubIssue, "number" | "title" | "url">,
  marker: string = DEFAULT_TRIAGE_MARKER,
  language: UiLanguage = "zh",
): string {
  return GITHUB_ISSUE_PROMPT_LOCALES[language]
    .defaultTriageLines({
      number: issue.number,
      title: issue.title,
      url: issue.url,
      marker,
    })
    .join("\n");
}

export function buildTriageReplyPrompt(
  issue: Pick<SyncedGithubIssue, "number" | "title" | "url">,
  replyCommentId: string,
  marker: string = DEFAULT_TRIAGE_MARKER,
  language: UiLanguage = "zh",
): string {
  const replyUrl = `${issue.url}#issuecomment-${replyCommentId}`;
  return GITHUB_ISSUE_PROMPT_LOCALES[language]
    .triageReplyLines({
      number: issue.number,
      title: issue.title,
      replyUrl,
      marker,
    })
    .join("\n");
}

export function buildExternalReviewPrompt(
  issue: Pick<
    SyncedGithubIssue,
    "number" | "title" | "body" | "author" | "authorAssociation"
  >,
  repoSlug: string,
  language: UiLanguage = "zh",
): string {
  const ref = `${repoSlug}#${issue.number} ${issue.title}`;
  const association = issue.authorAssociation ?? "NONE";
  return GITHUB_ISSUE_PROMPT_LOCALES[language]
    .externalReviewLines({
      ref,
      author: issue.author,
      association,
      body: issue.body.trim(),
    })
    .join("\n");
}

export function buildTriageStartCommand(
  issueNumber: number,
  opts: {
    readonly modelSpec?: string;
    readonly teamMode?: boolean;
    readonly rigor?: "strict";
    readonly shape?: TeamShape;
    /** Triage session ID: on start, its triage lock is upgraded to a work lock in place. */
    readonly fromTriage?: string;
  },
): string {
  const parts = ["mira", "github", "start", String(issueNumber)];
  if (opts.fromTriage?.trim()) {
    parts.push("--from-triage", opts.fromTriage.trim());
  }
  if (opts.modelSpec?.trim()) {
    parts.push("--model", opts.modelSpec.trim());
  }
  if (typeof opts.teamMode === "boolean") {
    parts.push("--team-mode", opts.teamMode ? "true" : "false");
  }
  if (opts.rigor === "strict") {
    parts.push("--rigor", "strict");
  }
  if (opts.shape) {
    parts.push("--shape", opts.shape);
  }
  return parts.join(" ");
}

export function buildTriageAskStartInstruction(
  issue: Pick<SyncedGithubIssue, "number" | "title" | "url">,
  askTimeoutSeconds: number,
  startCommand: string,
  language: UiLanguage = "zh",
): string {
  return GITHUB_ISSUE_PROMPT_LOCALES[language]
    .triageAskStartLines({
      number: issue.number,
      title: issue.title,
      url: issue.url,
      askTimeoutSeconds,
      startCommand,
    })
    .join("\n");
}

function extractMentionedBoundIssues(
  text: string,
  boundSet: ReadonlySet<number>,
): number[] {
  const matched = new Set<number>();
  for (const n of extractLinkedIssuesFromText(text)) {
    if (boundSet.has(n)) matched.add(n);
  }
  if (matched.size > 0) return [...matched];
  for (const m of text.matchAll(/(?:^|[^\w/])(?:issue-|#)(\d{1,7})\b/gi)) {
    const num = Number(m[1]);
    if (Number.isInteger(num) && boundSet.has(num)) {
      matched.add(num);
    }
  }
  return [...matched];
}

function resolveGitConfigPath(cwd: string): string | null {
  let dir = path.resolve(cwd);
  while (true) {
    const dotGit = path.join(dir, ".git");
    if (fs.existsSync(dotGit)) {
      try {
        const stat = fs.statSync(dotGit);
        if (stat.isDirectory()) {
          const cfg = path.join(dotGit, "config");
          return fs.existsSync(cfg) ? cfg : null;
        }
        if (stat.isFile()) {
          const content = fs.readFileSync(dotGit, "utf8").trim();
          const match = /^gitdir:\s*(.+)$/im.exec(content);
          if (match?.[1]) {
            const gitDir = path.resolve(dir, match[1].trim());
            const commonDirFile = path.join(gitDir, "commondir");
            if (fs.existsSync(commonDirFile)) {
              const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
              if (relCommon) {
                const cfg = path.join(path.resolve(gitDir, relCommon), "config");
                if (fs.existsSync(cfg)) return cfg;
              }
            }
            const cfg = path.join(gitDir, "config");
            return fs.existsSync(cfg) ? cfg : null;
          }
        }
      } catch {
        return null;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readOriginUrlFromGitConfig(configPath: string): string | null {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    let inOriginSection = false;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
      if (trimmed.startsWith("[")) {
        inOriginSection = /^\[remote\s+"origin"\]$/i.test(trimmed);
        continue;
      }
      if (inOriginSection) {
        const eq = trimmed.indexOf("=");
        if (eq > 0 && trimmed.slice(0, eq).trim().toLowerCase() === "url") {
          return trimmed.slice(eq + 1).trim();
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function detectGithubRepoFromCwd(
  cwd?: string,
): { readonly owner: string; readonly repo: string } | null {
  if (!cwd || !fs.existsSync(cwd)) return null;
  try {
    const configPath = resolveGitConfigPath(cwd);
    if (!configPath) return null;
    const out = readOriginUrlFromGitConfig(configPath);
    if (!out || !/github\.com[:/]/i.test(out)) return null;
    return parseRepoSlug(out);
  } catch {
    return null;
  }
}

async function tryExecGitAsync(
  cwd: string,
  args: readonly string[],
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

export async function detectGithubRepoFromCwdAsync(
  cwd?: string,
): Promise<{ readonly owner: string; readonly repo: string } | null> {
  const trimmed = cwd?.trim();
  if (!trimmed || !fs.existsSync(trimmed)) return null;

  const syncDetected = detectGithubRepoFromCwd(trimmed);
  if (syncDetected) return syncDetected;

  const remoteUrl = (
    await tryExecGitAsync(trimmed, ["remote", "get-url", "origin"])
  )?.trim();
  if (remoteUrl && /github\.com[:/]/i.test(remoteUrl)) {
    const parsed = parseRepoSlug(remoteUrl);
    if (parsed) return parsed;
  }

  const commonDir = (
    await tryExecGitAsync(trimmed, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])
  )?.trim();
  if (commonDir) {
    const commonConfig = path.join(commonDir, "config");
    if (fs.existsSync(commonConfig)) {
      const originUrl = readOriginUrlFromGitConfig(commonConfig);
      if (originUrl && /github\.com[:/]/i.test(originUrl)) {
        const parsed = parseRepoSlug(originUrl);
        if (parsed) return parsed;
      }
    }
  }

  return null;
}

export function redactRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
    return trimmed;
  } catch {
    return trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/, "$1");
  }
}

async function diagnoseGithubRepoDetectionFailure(
  cwd: string,
  t: PluginTranslator = defaultTranslate,
): Promise<string> {
  if (!fs.existsSync(cwd)) {
    return t("repo.diag.missing");
  }
  try {
    if (!fs.statSync(cwd).isDirectory()) {
      return t("repo.diag.notDir");
    }
  } catch {
    return t("repo.diag.noAccess");
  }

  let originUrl: string | null = null;
  const configPath = resolveGitConfigPath(cwd);
  if (configPath) {
    originUrl = readOriginUrlFromGitConfig(configPath);
  }
  if (!originUrl) {
    originUrl =
      (await tryExecGitAsync(cwd, ["remote", "get-url", "origin"]))?.trim() ||
      null;
  }
  if (!originUrl) {
    const commonDir = (
      await tryExecGitAsync(cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ])
    )?.trim();
    if (commonDir) {
      const commonConfig = path.join(commonDir, "config");
      if (fs.existsSync(commonConfig)) {
        originUrl = readOriginUrlFromGitConfig(commonConfig);
      }
    } else if (!configPath) {
      return t("repo.diag.notGit");
    }
  }

  if (!originUrl) {
    return t("repo.diag.noOrigin");
  }
  return t("repo.diag.invalidOrigin", { url: redactRemoteUrl(originUrl) });
}

export type RepoCwdCandidateSource = "explicit" | "workspace";

export interface RepoCwdCandidatesInput {
  readonly explicitCwd?: string;
  readonly defaultWorkspaceCwd?: string;
}

export interface PickedRepoCwd<
  T = { readonly owner: string; readonly repo: string },
> {
  readonly cwd: string;
  readonly source: RepoCwdCandidateSource;
  readonly repo: T;
}

export async function pickRepoCwdCandidate<
  T = { readonly owner: string; readonly repo: string },
>(
  input: RepoCwdCandidatesInput,
  detectRepo: (cwd: string) => T | null | Promise<T | null> =
    detectGithubRepoFromCwdAsync as unknown as (cwd: string) => Promise<T | null>,
): Promise<PickedRepoCwd<T> | null> {
  const ordered: Array<{
    readonly cwd?: string;
    readonly source: RepoCwdCandidateSource;
  }> = [
    { cwd: input.explicitCwd, source: "explicit" },
    { cwd: input.defaultWorkspaceCwd, source: "workspace" },
  ];
  const seen = new Set<string>();
  for (const item of ordered) {
    const trimmed = typeof item.cwd === "string" ? item.cwd.trim() : "";
    if (!trimmed) continue;
    const key = path.resolve(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    const repo = await detectRepo(trimmed);
    if (repo) {
      return { cwd: trimmed, source: item.source, repo };
    }
    if (item.source === "explicit") {
      return null;
    }
  }
  return null;
}

function formatPrRepoContext(
  repoSlug: string,
  cwd: string | undefined,
  fromConfigFallback: boolean,
  t: PluginTranslator = defaultTranslate,
): string {
  const cwdLabel = cwd?.trim() || t("common.notSpecified");
  return fromConfigFallback
    ? t("repo.context.fromConfigFallback", { slug: repoSlug, cwd: cwdLabel })
    : t("repo.context.base", { slug: repoSlug, cwd: cwdLabel });
}

function formatPrApiError(
  actionLabel: string,
  statusDetail: string,
  repoSlug: string,
  cwd: string | undefined,
  fromConfigFallback: boolean,
  t: PluginTranslator = defaultTranslate,
): string {
  return t("repo.error.withContext", {
    action: actionLabel,
    status: statusDetail,
    context: formatPrRepoContext(repoSlug, cwd, fromConfigFallback, t),
  });
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "") || DEFAULT_GITHUB_API_URL;
}

function formatFetchError(
  err: unknown,
  apiBaseUrl: string,
  t: PluginTranslator = defaultTranslate,
): string {
  const detail = err instanceof Error ? err.message : String(err);
  const hint =
    apiBaseUrl !== DEFAULT_GITHUB_API_URL
      ? t("network.hintCustom")
      : t("network.hintDefault");
  return t("network.fetchFailed", { apiBaseUrl, detail, hint });
}

export function buildIssueRoutingContext(
  issue: SyncedGithubIssue,
  repoSlug: string,
  extraPrompt?: string,
): string {
  const parts = [
    `GitHub Issue: ${repoSlug}#${issue.number} ${issue.title}`,
  ];
  if (issue.labels.length > 0) {
    parts.push(`Labels: ${issue.labels.join(", ")}`);
  }
  if (issue.body.trim()) {
    parts.push(`Summary: ${issue.body.trim().slice(0, 900)}`);
  }
  if (extraPrompt?.trim()) {
    parts.push(`User notes: ${extraPrompt.trim().slice(0, 300)}`);
  }
  return parts.join("\n");
}

interface StartSlashRegistry {
  getStartPrompt?(workspaceCwd?: string): string | undefined;
  getStartSkillPrompt?(
    workspaceCwd?: string,
  ): Promise<{
    readonly prompt?: string;
    readonly missing?: string;
    readonly skill?: { readonly name: string; readonly description?: string };
  }>;
}

export interface StartSkillResolution {
  readonly block?: string;
  readonly skill?: PromptDisplaySkill;
}

/**
 * Resolves the project's configured start skill (`commands.startSkill`) into a
 * prompt block and display metadata. A missing skill never blocks starting work;
 * it is logged and the session falls back to skill matching.
 */
export async function resolveStartSkill(
  registry: StartSlashRegistry | undefined,
  cwd: string,
): Promise<StartSkillResolution> {
  if (!registry?.getStartSkillPrompt) return {};
  try {
    const result = await registry.getStartSkillPrompt(cwd);
    if (result.missing) {
      console.warn(
        `[github-issues] Start skill "${result.missing}" not found or disabled; skipping injection`,
      );
    }
    const block = result.prompt;
    const skill: PromptDisplaySkill | undefined = result.skill
      ? {
          name: result.skill.name,
          ...(result.skill.description ? { description: result.skill.description } : {}),
        }
      : block
        ? parseLeadingSkillBlock(block)?.skill
        : undefined;
    return {
      ...(block ? { block } : {}),
      ...(skill ? { skill } : {}),
    };
  } catch (err) {
    console.warn(
      `[github-issues] Failed to read start skill; skipping injection: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {};
  }
}

/**
 * Resolves the project's configured start skill (`commands.startSkill`) into a
 * prompt block prepended to start-work prompts. A missing skill never blocks
 * starting work; it is logged and the session falls back to skill matching.
 */
export async function resolveStartSkillBlock(
  registry: StartSlashRegistry | undefined,
  cwd: string,
): Promise<string | undefined> {
  return (await resolveStartSkill(registry, cwd)).block;
}

export function buildGithubIssueDisplay(
  target: SyncedGithubIssue,
  repoSlug: string,
  options?: {
    readonly trustedSpec?: ParsedSpecBlock;
    readonly policy?: Pick<GithubIssueWorkflowPolicy, "trustedAuthors" | "trustedAuthorExtras">;
    readonly botLogin?: BotLoginInput;
  },
): PromptDisplayIssue {
  const body = options?.trustedSpec
    ? options.trustedSpec.content
    : (target.body ?? "").trim();
  let comments: PromptDisplayComment[] | undefined;
  if (!options?.trustedSpec && target.commentsList && target.commentsList.length > 0) {
    const baseComments = options?.policy
      ? filterTrustedComments(target.commentsList, options.policy, options.botLogin)
      : target.commentsList;
    const recent = baseComments
      .filter((c) => c.body.trim().length > 0)
      .slice(-5)
      .map((c) => ({
        author: c.author,
        body: c.body.trim(),
        ...(c.createdAt ? { createdAt: c.createdAt } : {}),
      }));
    if (recent.length > 0) {
      comments = recent;
    }
  }
  return {
    key: `${repoSlug}#${target.number}`,
    number: `#${target.number}`,
    title: target.title,
    labels: [...target.labels],
    url: target.url,
    providerLabel: "GitHub",
    body,
    ...(comments ? { comments } : {}),
  };
}

export function buildIssuePrompt(
  issue: SyncedGithubIssue,
  repoSlug: string,
  mode: PluginLaunchPromptMode = "minimal",
  includeRepoInMinimal = false,
  options?: {
    /** When present, this is a reviewed external issue: ONLY inject the trusted spec. */
    readonly trustedSpec?: ParsedSpecBlock;
    /** When present for a trusted-author issue, filter comments down to trusted authors only. */
    readonly policy?: Pick<GithubIssueWorkflowPolicy, "trustedAuthors" | "trustedAuthorExtras">;
    readonly botLogin?: BotLoginInput;
    readonly language?: UiLanguage;
  },
): string {
  const t = GITHUB_ISSUE_PROMPT_LOCALES[options?.language ?? "zh"];
  const header = [
    `#${issue.number} ${issue.title}`,
    t.repositoryLine(repoSlug),
    t.linkLine(issue.url),
  ];
  if (options?.trustedSpec) {
    return [
      ...header,
      "",
      t.externalSpecHeading,
      t.externalSpecNote,
      "",
      options.trustedSpec.content,
    ].join("\n");
  }
  if (mode === "minimal") {
    const issueRef =
      includeRepoInMinimal && parseRepoSlug(repoSlug)
        ? `${repoSlug}#${issue.number}`
        : `#${issue.number}`;
    return t.minimalIssuePrompt(issueRef);
  }
  const lines = header;
  if (issue.labels.length > 0) {
    lines.push(`${t.labelsPrefix}${issue.labels.join(", ")}`);
  }
  lines.push("", issue.body.trim() || t.noDescription);
  if (issue.commentsList && issue.commentsList.length > 0) {
    const baseComments = options?.policy
      ? filterTrustedComments(issue.commentsList, options.policy, options.botLogin)
      : issue.commentsList;
    const recentComments = baseComments
      .filter((c) => c.body.trim().length > 0)
      .slice(-5);
    if (recentComments.length > 0) {
      lines.push("", t.relatedCommentsHeading);
      for (const c of recentComments) {
        lines.push(`- @${c.author}: ${c.body.trim()}`);
      }
    }
  }
  return lines.join("\n");
}

export function parseIssueNumberList(raw: unknown): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const pushNum = (val: unknown) => {
    if (typeof val === "number") {
      if (Number.isInteger(val) && val > 0 && !seen.has(val)) {
        seen.add(val);
        out.push(val);
      }
      return;
    }
    if (typeof val === "string") {
      const tokens = val
        .split(/[\s,，、]+/)
        .map((s) => s.trim().replace(/^#/, ""))
        .filter(Boolean);
      for (const tok of tokens) {
        const num = Number.parseInt(tok, 10);
        if (Number.isInteger(num) && num > 0 && String(num) === tok && !seen.has(num)) {
          seen.add(num);
          out.push(num);
        }
      }
    }
  };
  if (Array.isArray(raw)) {
    for (const item of raw) pushNum(item);
  } else {
    pushNum(raw);
  }
  return out;
}

export function buildBatchRoutingContext(
  issues: readonly SyncedGithubIssue[],
  repoSlug: string,
  extraPrompt?: string,
): string {
  const parts = [
    `GitHub Batch Issues (${repoSlug}, ${issues.length} total): ${issues.map((i) => `#${i.number} ${i.title}`).join("; ")}`,
  ];
  const labels = Array.from(new Set(issues.flatMap((i) => i.labels))).slice(0, 12);
  if (labels.length > 0) {
    parts.push(`Labels: ${labels.join(", ")}`);
  }
  if (extraPrompt?.trim()) {
    parts.push(`User notes: ${extraPrompt.trim().slice(0, 300)}`);
  }
  return parts.join("\n");
}

export function buildBatchIssuesPrompt(
  issues: readonly SyncedGithubIssue[],
  repoSlug: string,
  mode: PluginLaunchPromptMode = "minimal",
  includeRepoInMinimal = false,
  language: UiLanguage = "zh",
): string {
  const t = GITHUB_ISSUE_PROMPT_LOCALES[language];
  const useFullRef = includeRepoInMinimal && Boolean(parseRepoSlug(repoSlug));
  const formatRef = (num: number) => (useFullRef ? `${repoSlug}#${num}` : `#${num}`);

  if (mode === "minimal") {
    const refs = issues.map((i) => formatRef(i.number)).join(t.listSeparator);
    const lines = [t.minimalBatchHeading(refs), ""];
    for (const issue of issues) {
      const labelSuffix =
        issue.labels.length > 0 ? ` [${issue.labels.join(", ")}]` : "";
      lines.push(`- ${formatRef(issue.number)} ${issue.title}${labelSuffix}`);
    }
    return lines.join("\n");
  }

  const sections = issues.map((issue) =>
    buildIssuePrompt(issue, repoSlug, "full", false, { language }),
  );
  return [
    t.fullBatchHeading(issues.length, repoSlug),
    "",
    sections.join("\n\n---\n\n"),
  ].join("\n");
}

export function buildAutoStartRoutingContext(
  readyIssues: readonly SyncedGithubIssue[],
  repoSlug: string,
  basePrompt: string,
  extraPrompt?: string,
): string {
  const parts = [
    `GitHub Smart Start (${repoSlug}, ${readyIssues.length} ready issues)`,
    `Instruction: ${basePrompt.slice(0, 200)}`,
  ];
  if (readyIssues.length > 0) {
    parts.push(
      `Candidates: ${readyIssues
        .slice(0, 10)
        .map((i) => `#${i.number} ${i.title}`)
        .join("; ")}`,
    );
  }
  if (extraPrompt?.trim()) {
    parts.push(`User notes: ${extraPrompt.trim().slice(0, 300)}`);
  }
  return parts.join("\n");
}

const DEFAULT_AUTO_START_INSTRUCTION =
  GITHUB_ISSUE_PROMPT_LOCALES.zh.defaultAutoStartInstruction;

/** A customized instruction is sent verbatim; the built-in default follows the interface language. */
export function resolveAutoStartInstruction(
  configured: string,
  language: UiLanguage = "zh",
): string {
  const instruction = configured.trim() || DEFAULT_AUTO_START_INSTRUCTION;
  return instruction === DEFAULT_AUTO_START_INSTRUCTION
    ? GITHUB_ISSUE_PROMPT_LOCALES[language].defaultAutoStartInstruction
    : instruction;
}

export function buildAutoStartPrompt(
  basePrompt: string,
  readyIssues: readonly SyncedGithubIssue[],
  repoSlug: string,
  mode: PluginLaunchPromptMode = "minimal",
  language: UiLanguage = "zh",
): string {
  const t = GITHUB_ISSUE_PROMPT_LOCALES[language];
  const cleanBase = resolveAutoStartInstruction(basePrompt, language);
  if (mode === "minimal" || readyIssues.length === 0) {
    return cleanBase;
  }
  const lines = [
    cleanBase,
    "",
    t.autoStartReadyHeading(repoSlug, readyIssues.length),
  ];
  for (const issue of readyIssues.slice(0, 20)) {
    const labelSuffix =
      issue.labels.length > 0 ? ` [${issue.labels.join(", ")}]` : "";
    lines.push(`- #${issue.number} ${issue.title}${labelSuffix}`);
  }
  if (readyIssues.length > 20) {
    lines.push(t.autoStartMoreLine(readyIssues.length - 20));
  }
  return lines.join("\n");
}

const BLOCKING_LABEL_PATTERNS = parseCsvLabels(DEFAULT_BLOCKING_LABELS_CSV);

export type IssueReadiness = "ready" | "in_progress" | "done" | "unavailable";
export type IssueUnavailableKind = "closed" | "blocked";

export function classifyIssueReadiness(
  issue: SyncedGithubIssue,
  customBlockingPatterns?: readonly string[],
  t: PluginTranslator = defaultTranslate,
): {
  readonly readiness: IssueReadiness;
  readonly reason?: string;
} {
  if (issue.workStatus === "in_progress") {
    return { readiness: "in_progress", reason: t("readiness.in_progress") };
  }
  if (issue.workStatus === "done") {
    return { readiness: "done", reason: t("readiness.done") };
  }
  if (issue.state === "closed") {
    return { readiness: "unavailable", reason: t("readiness.closed") };
  }
  const patterns = customBlockingPatterns ?? BLOCKING_LABEL_PATTERNS;
  const blockingLabel = findMatchingBlockingLabel(issue.labels, patterns);
  if (blockingLabel) {
    return { readiness: "unavailable", reason: blockingLabel };
  }
  return { readiness: "ready" };
}

function resolveUnavailableKind(issue: SyncedGithubIssue): IssueUnavailableKind {
  if (issue.state === "closed") return "closed";
  return "blocked";
}

export function createGithubIssuesPlugin(
  options: GithubIssuesPluginOptions = {},
): PluginManifest<typeof githubIssuesSettingsSchema> {
  // Every GitHub request goes through one client so ETag caching, quota tracking,
  // priority gating and rate-limit cool-down apply uniformly.
  let tokenProvider: TokenProvider | undefined;
  let translate: PluginTranslator = defaultTranslate;
  const githubClient = new GithubClient({
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    tokenProvider: async (repoSlug) => tokenProvider?.(repoSlug),
    t: (key, params) => translate(key, params),
  });
  const fetchFn = githubClient.fetcher("user");
  const backgroundFetchFn = githubClient.fetcher("background");

  return definePlugin({
    id: "github-issues",
    name: en.name,
    description: en.description,
    version: "0.1.0",
    author: "Mira",
    builtin: true,
    essential: false,
    api: "^1.1",
    requires: ["app"],
    extensionPoints: [
      ISSUE_PROVIDER_POINT,
      UI_PAGE_CONTRIBUTION_POINT,
      UI_CONTENT_CONTRIBUTION_POINT,
      COMMAND_CONTRIBUTION_POINT,
      AUTOMATION_SOURCE_CONTRIBUTION_POINT,
      TOOL_EXTENSION_POINT,
      TOOL_URL_SCHEME_POINT,
      HOOK_EXTENSION_POINT,
      FLOW_TRIGGER_POINT,
      "settings.section:github-app-identity",
      "settings.section:github-preflight",
    ],
    readme: pluginReadme,
    locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
    settings: githubIssuesSettingsSchema,
    apply(ctx) {
      translate = (key, params) => ctx.t(key, params);
      const app = ctx.service<AppHostLike>("app").forPlugin("github-issues");
      const issueBoardActive = (): boolean =>
        ctx.tryService<unknown>(ISSUE_BOARD_SERVICE_ID) !== undefined;
      const issuesCache = new Map<string, SyncedGithubIssue[]>();
      const syncAtCache = new Map<string, number>();
      const claimPolicyCache = new Map<
        string,
        { readonly prefix: string; readonly leaseMinutes?: number }
      >();
      interface SessionBoundIssueEntry {
        readonly repoSlug?: string;
        readonly issueNumber: number;
        readonly current: boolean;
      }
      const sessionBindingIndex = new Map<string, SessionBoundIssueEntry[]>();
      const streamTextBuffer = new Map<string, string>();
      const lastSessionStatus = new Map<string, string>();
      /** Triage sessions being continued: their previous "ended" state must not release the claim. */
      const continuingTriageSessions = new Set<string>();
      interface ActiveExternalReviewSession {
        readonly repoSlug: string;
        readonly issueNumber: number;
        applied: boolean;
        applying?: Promise<void>;
      }
      const activeExternalReviewSessions = new Map<string, ActiveExternalReviewSession>();
      const reviewStreamTextBuffer = new Map<string, string>();
      const resolveExternalReviewTarget = (
        sessionId: string,
      ): ActiveExternalReviewSession | undefined => {
        const existing = activeExternalReviewSessions.get(sessionId);
        if (existing) return existing;
        const meta = app.sessions.get?.(sessionId)?.metadata;
        const ext =
          meta && typeof meta.externalReview === "object" && meta.externalReview !== null
            ? (meta.externalReview as Record<string, unknown>)
            : undefined;
        const repoSlug =
          typeof ext?.repoSlug === "string" && ext.repoSlug.trim()
            ? ext.repoSlug.trim()
            : undefined;
        const issueNumber =
          typeof ext?.issueNumber === "number" &&
          Number.isInteger(ext.issueNumber) &&
          ext.issueNumber > 0
            ? ext.issueNumber
            : undefined;
        if (!repoSlug || !issueNumber) return undefined;
        const recovered: ActiveExternalReviewSession = {
          repoSlug,
          issueNumber,
          applied: false,
        };
        activeExternalReviewSessions.set(sessionId, recovered);
        return recovered;
      };
      let submitExternalReviewVerdictFn: (
        sessionId: string,
        result: ExternalReviewResult,
      ) => Promise<{
        readonly ok: boolean;
        readonly message: string;
        readonly data?: Readonly<Record<string, unknown>>;
      }> = async () => ({
        ok: false,
        message: ctx.t("externalReview.submit.notReady"),
      });
      const BOT_LOGIN_CACHE_TTL_MS = 5 * 60_000;
      const botLoginCache = new Map<
        string,
        { readonly logins: readonly string[]; readonly expiresAt: number }
      >();
      const personalViewerLoginCache = new Map<
        string,
        { readonly login: string | undefined; readonly expiresAt: number }
      >();
      const invalidateBotLoginCache = () => {
        botLoginCache.clear();
        personalViewerLoginCache.clear();
      };
      /** Last lease-renewal attempt per `sessionId:issue`. */
      const lastClaimRenewalAttempt = new Map<string, number>();
      const CLAIM_RENEWAL_THROTTLE_MS = 60_000;
      /** Last verified self-owned claim timestamp per `sessionId:issue` (throttles hot tool-loop `getClaim` checks). */
      const lastSelfClaimVerifiedAt = new Map<string, number>();
      const SELF_CLAIM_VERIFY_THROTTLE_MS = 15_000;
      /** Last synced `worktreePath|branch` per `sessionId:issue` to avoid redundant `getClaim` on unchanged `session.updated` ticks. */
      const lastSyncedClaimWorktree = new Map<string, string>();
      /** `sessionId:issue` pairs already paused for colliding with another live session. */
      const pausedClaimCollisions = new Set<string>();
      const disposers: DisposeFn[] = [];
      let stopPoll: DisposeFn | null = null;
      let invalidateTimer: ReturnType<typeof setTimeout> | null = null;

      const scheduleViewInvalidate = () => {
        if (invalidateTimer) return;
        invalidateTimer = setTimeout(() => {
          invalidateTimer = null;
          app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
        }, 120);
      };

      const indexIssueBindings = (
        issues: readonly SyncedGithubIssue[],
        repoSlug?: string,
      ) => {
        const normSlug = (repoSlug ?? "").toLowerCase();
        for (const [sid, list] of sessionBindingIndex.entries()) {
          const kept = list.filter(
            (e) => (e.repoSlug ?? "").toLowerCase() !== normSlug,
          );
          if (kept.length > 0) {
            sessionBindingIndex.set(sid, kept);
          } else {
            sessionBindingIndex.delete(sid);
          }
        }
        const upsert = (sid: string, issueNumber: number, current: boolean) => {
          const list = sessionBindingIndex.get(sid) ?? [];
          const existingIdx = list.findIndex(
            (e) =>
              e.issueNumber === issueNumber &&
              (e.repoSlug ?? "").toLowerCase() === normSlug,
          );
          if (existingIdx >= 0) {
            if (current && !list[existingIdx]!.current) {
              const copy = [...list];
              copy[existingIdx] = { repoSlug, issueNumber, current: true };
              sessionBindingIndex.set(sid, copy);
            }
            return;
          }
          sessionBindingIndex.set(sid, [
            ...list,
            { repoSlug, issueNumber, current },
          ]);
        };
        for (const issue of issues) {
          if (issue.sessionId) {
            upsert(issue.sessionId, issue.number, true);
          }
          if (issue.sessionIds) {
            for (const sid of issue.sessionIds) {
              if (sid && sid !== issue.sessionId) {
                upsert(sid, issue.number, false);
              }
            }
          }
        }
      };

      const getBindingsForSession = (
        sessionId: string,
      ): readonly SessionBoundIssueEntry[] => {
        const list = sessionBindingIndex.get(sessionId);
        if (!list || list.length === 0) return [];
        const currentOnly = list.filter((e) => e.current);
        return currentOnly.length > 0 ? currentOnly : list;
      };

      const hasLiveSessionLookup = typeof app.sessions.get === "function";
      const secretsService = ctx.tryService<{
        get(refOrId: string): Promise<string | undefined>;
        set(id: string, value: string): Promise<string>;
      }>("secrets");
      let cachedSecretToken = "";
      let initialSecretTokenLoaded = !secretsService;
      let onSecretTokenUpdated: ((isInitialLoad: boolean) => void) | undefined;
      const refreshSecretToken = () => {
        if (!secretsService) return;
        const ref = ctx.config.token.trim().startsWith("secret:")
          ? ctx.config.token.trim()
          : GITHUB_TOKEN_SECRET_ID;
        void secretsService
          .get(ref)
          .then((val) => {
            const next = val?.trim() ?? "";
            const isInitialLoad = !initialSecretTokenLoaded;
            initialSecretTokenLoaded = true;
            if (next !== cachedSecretToken) {
              cachedSecretToken = next;
              onSecretTokenUpdated?.(isInitialLoad);
            }
          })
          .catch(() => {
            initialSecretTokenLoaded = true;
          });
      };
      refreshSecretToken();

      let lastWorkspaceCwd: string | undefined;
      const repoLocks = new Map<string, Promise<unknown>>();
      const withRepoLock = <T>(
        repoSlug: string | undefined,
        fn: () => Promise<T>,
      ): Promise<T> => {
        const lockKey = (repoSlug ?? "__default__").toLowerCase();
        const prev = repoLocks.get(lockKey) ?? Promise.resolve();
        const run = prev.then(fn, fn);
        const cleanup = run.finally(() => {
          if (repoLocks.get(lockKey) === cleanup) {
            repoLocks.delete(lockKey);
          }
        });
        repoLocks.set(lockKey, cleanup);
        return run;
      };

      const resolveRepoForCwd = (
        workspaceCwd?: string,
      ): { readonly owner: string; readonly repo: string; readonly slug: string } | null => {
        const effectiveCwd = workspaceCwd ?? lastWorkspaceCwd;
        const detected = detectGithubRepoFromCwd(effectiveCwd);
        if (detected) {
          if (workspaceCwd) lastWorkspaceCwd = workspaceCwd;
          return { ...detected, slug: `${detected.owner}/${detected.repo}` };
        }
        const fallback = parseRepoSlug(ctx.config.repo);
        if (fallback) {
          return { ...fallback, slug: `${fallback.owner}/${fallback.repo}` };
        }
        return null;
      };

      /**
       * The working directory for an issue session must belong to the
       * issue's repository. An explicit `--cwd` wins (the repo was resolved from
       * it); otherwise the first candidate whose git remote matches the repo is
       * used, and a directory that is not a GitHub checkout is accepted only when
       * no matching one exists. Candidates belonging to another repo are never used.
       */
      const resolveIssueWorkspaceCwd = async (
        repo: { readonly slug: string } | null,
        workspaceOverride: string | undefined,
        ...preferred: readonly (string | undefined)[]
      ): Promise<{ readonly cwd: string } | { readonly error: string }> => {
        const override = workspaceOverride?.trim();
        if (override) return { cwd: override };
        const candidates: (string | undefined)[] = [
          ...preferred,
          lastWorkspaceCwd,
          ctx.config.defaultWorkspace,
          (await app.workspaces.getDefault().catch(() => undefined))?.path,
        ];
        if (repo) {
          const listed = await app.workspaces.list?.().catch(() => undefined);
          for (const w of listed ?? []) candidates.push(w.path);
        }
        const seen = new Set<string>();
        let neutral: string | undefined;
        let foreignSlug: string | undefined;
        for (const raw of candidates) {
          const cwd = raw?.trim();
          if (!cwd || seen.has(cwd)) continue;
          seen.add(cwd);
          if (!repo) return { cwd };
          const detected = detectGithubRepoFromCwd(cwd);
          if (!detected) {
            neutral ??= cwd;
            continue;
          }
          const slug = `${detected.owner}/${detected.repo}`;
          if (slug.toLowerCase() === repo.slug.toLowerCase()) return { cwd };
          foreignSlug ??= slug;
        }
        if (neutral) return { cwd: neutral };
        return {
          error: foreignSlug
            ? ctx.t("workspace.foreignSlug", {
                repo: repo?.slug ?? "",
                foreign: foreignSlug,
              })
            : ctx.t("workspace.noneOpen"),
        };
      };

      /**
       * An unarchived root session already working on the same issue
       * blocks a second start; continuing it or `--force-claim` is required.
       */
      const findActiveIssueSession = (
        repoSlug: string,
        issueNumber: number,
      ): { readonly id: string; readonly reason?: string } | undefined => {
        const wanted = repoSlug.toLowerCase();
        for (const snap of app.sessions.list?.({ includeArchived: false }) ?? []) {
          if (snap.parentSessionId || snap.archived || snap.status === "disposed") continue;
          const meta = snap.metadata as
            | {
                source?: unknown;
                sources?: unknown;
                mode?: unknown;
                issueProviderId?: unknown;
                issueKey?: unknown;
              }
            | undefined;
          if (meta?.mode === "triage") continue;
          const rawSources: unknown[] = Array.isArray(meta?.sources)
            ? meta.sources
            : meta?.source
              ? [meta.source]
              : [];
          const topLevelKey =
            meta?.issueProviderId === GITHUB_ISSUE_PROVIDER_ID &&
            typeof meta.issueKey === "string"
              ? parseGithubIssueKey(meta.issueKey)
              : undefined;
          const topLevelMatches =
            topLevelKey?.issueNumber === issueNumber &&
            topLevelKey.slug.toLowerCase() === wanted;
          const matches = rawSources.some((raw) => {
            if (!raw || typeof raw !== "object") return false;
            const source = raw as {
              pluginId?: unknown;
              kind?: unknown;
              repo?: unknown;
              number?: unknown;
              mode?: unknown;
            };
            const isGithubIssueSource =
              source.pluginId === "github-issues" ||
              source.kind === "github-issue" ||
              (source.pluginId === ISSUE_BOARD_PLUGIN_ID &&
                source.kind === ISSUE_SOURCE_KIND);
            if (!isGithubIssueSource || source.mode === "triage") return false;
            if (
              typeof source.repo === "string" &&
              typeof source.number === "number"
            ) {
              return (
                source.repo.toLowerCase() === wanted &&
                source.number === issueNumber
              );
            }
            return topLevelMatches;
          });
          if (!matches && !(rawSources.length === 0 && topLevelMatches)) continue;
          const liveness = isPriorClaimSessionActive(snap, Date.now(), ctx.t);
          if (liveness.active) {
            return { id: snap.id, ...(liveness.reason ? { reason: liveness.reason } : {}) };
          }
        }
        return undefined;
      };

      const storageKeyFor = (base: string, repoSlug?: string): string =>
        repoSlug ? `${base}:${repoSlug.toLowerCase()}` : base;

      const STORAGE_POLICY_KEY = "policy";
      const policyOverrideCache = new Map<string, RepoPolicyOverride>();

      const loadRepoPolicyOverride = async (
        repoSlug?: string,
      ): Promise<RepoPolicyOverride> => {
        if (!repoSlug) return {};
        const key = storageKeyFor(STORAGE_POLICY_KEY, repoSlug);
        const cached = policyOverrideCache.get(key);
        if (cached) return cached;
        const stored = await app.storage.get<unknown>(key);
        const parsed = repoPolicyOverrideSchema.safeParse(stored ?? {});
        const normalized = parsed.success ? parsed.data : {};
        policyOverrideCache.set(key, normalized);
        return normalized;
      };

      const saveRepoPolicyOverride = async (
        repoSlug: string,
        override: RepoPolicyOverride,
      ): Promise<void> => {
        const key = storageKeyFor(STORAGE_POLICY_KEY, repoSlug);
        const cleaned: Record<string, unknown> = {};
        for (const k of REPO_POLICY_KEYS) {
          if (override[k] !== undefined) {
            cleaned[k] = override[k];
          }
        }
        const validated = repoPolicyOverrideSchema.parse(cleaned);
        policyOverrideCache.set(key, validated);
        await app.storage.set(key, validated);
        app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
      };

      const getEffectivePolicyWithMeta = async (repoSlug?: string) => {
        const repoOverride = await loadRepoPolicyOverride(repoSlug);
        return {
          ...synthesizeWorkflowPolicy(ctx.config, repoOverride),
          repoOverride,
        };
      };

      const getEffectivePolicy = async (
        repoSlug?: string,
      ): Promise<GithubIssueWorkflowPolicy> => {
        const { policy } = await getEffectivePolicyWithMeta(repoSlug);
        claimPolicyCache.set((repoSlug ?? "default").toLowerCase(), {
          prefix: policy.claimRefPrefix,
          ...(typeof policy.claimLeaseMinutes === "number"
            ? { leaseMinutes: policy.claimLeaseMinutes }
            : {}),
        });
        return policy;
      };

      const reviewStateKey = (repoSlug: string, issueNumber: number): string =>
        `review:${repoSlug.toLowerCase()}:${issueNumber}`;

      const loadIssueReviewState = async (
        repoSlug: string,
        issueNumber: number,
      ): Promise<StoredIssueReviewState | undefined> => {
        const raw = await app.storage.get<StoredIssueReviewState>(
          reviewStateKey(repoSlug, issueNumber),
        );
        return raw && typeof raw === "object" ? raw : undefined;
      };

      const saveIssueReviewState = async (
        repoSlug: string,
        issueNumber: number,
        state: StoredIssueReviewState,
      ): Promise<void> => {
        await app.storage.set(reviewStateKey(repoSlug, issueNumber), state);
      };

      /**
       * Drop tracking parents (open native sub-issues) from an automatic pick
       * list. Query failures keep the issue, same as the blockedBy pre-flight.
       */
      const excludeParentIssues = async <T extends { readonly number: number }>(
        parsed: ParsedRepo | null | undefined,
        policy: GithubIssueWorkflowPolicy,
        candidates: readonly T[],
      ): Promise<{ readonly kept: T[]; readonly skipped: string[] }> => {
        if (!parsed || !policy.skipParentIssues || candidates.length === 0) {
          return { kept: [...candidates], skipped: [] };
        }
        const parents = await claimEngine.findParentIssues(
          parsed,
          candidates.map((i) => i.number),
        );
        const kept: T[] = [];
        const skipped: string[] = [];
        for (const item of candidates) {
          const summary = parents.get(item.number);
          if (summary) skipped.push(formatParentIssueReason(item.number, summary, ctx.t));
          else kept.push(item);
        }
        return { kept, skipped };
      };

      let ghCliTokenCache:
        | { readonly token: string; readonly expiresAt: number }
        | undefined;
      let ghCliTokenInflight: Promise<string> | null = null;

      const warmGhCliToken = (): void => {
        if (options.fetchImpl || ghCliTokenInflight) return;
        const now = Date.now();
        if (ghCliTokenCache && ghCliTokenCache.expiresAt > now) return;
        ghCliTokenInflight = execFileAsync("gh", ["auth", "token"], {
          encoding: "utf8",
          timeout: 3_000,
        })
          .then(({ stdout }) => {
            const out = stdout.trim();
            ghCliTokenCache = { token: out, expiresAt: Date.now() + 5 * 60_000 };
            return out;
          })
          .catch(() => {
            ghCliTokenCache = { token: "", expiresAt: Date.now() + 60_000 };
            return "";
          })
          .finally(() => {
            ghCliTokenInflight = null;
          });
      };

      const resolveFallbackGhCliToken = (): string => {
        if (options.fetchImpl) return "";
        const now = Date.now();
        if (ghCliTokenCache && ghCliTokenCache.expiresAt > now) {
          return ghCliTokenCache.token;
        }
        warmGhCliToken();
        return ghCliTokenCache?.token ?? "";
      };

      /** Await a pending `gh auth token` lookup so the first request is never anonymous. */
      const ensureGhCliToken = async (): Promise<void> => {
        resolveFallbackGhCliToken();
        if (ghCliTokenInflight) await ghCliTokenInflight;
      };

      tokenProvider = async (repoSlug) => {
        // GitHub App installation token (separate quota) first, but only when the
        // target repository is known to be covered by the installation; requests
        // without a repo keep the personal chain. Resolved per call because Core
        // registers the service after this plugin activates.
        const appToken = repoSlug
          ? await ctx
              .tryService<{ token(repoSlug?: string): Promise<string | undefined> }>(
                "github.app",
              )
              ?.token(repoSlug)
          : undefined;
        if (appToken) return appToken;
        await ensureGhCliToken();
        const rawConfigToken = ctx.config.token.trim();
        const configToken = rawConfigToken.startsWith("secret:")
          ? cachedSecretToken
          : rawConfigToken;
        return (
          configToken ||
          cachedSecretToken ||
          process.env.GITHUB_TOKEN?.trim() ||
          process.env.GH_TOKEN?.trim() ||
          resolveFallbackGhCliToken()
        );
      };

      const resolvePersonalAuthToken = async (): Promise<string> => {
        await ensureGhCliToken();
        const rawConfigToken = ctx.config.token.trim();
        const configToken = rawConfigToken.startsWith("secret:")
          ? cachedSecretToken
          : rawConfigToken;
        return (
          configToken ||
          cachedSecretToken ||
          process.env.GITHUB_TOKEN?.trim() ||
          process.env.GH_TOKEN?.trim() ||
          resolveFallbackGhCliToken() ||
          ""
        );
      };

      const resolveEffectiveBotLogins = async (
        repoSlug?: string,
      ): Promise<readonly string[]> => {
        const cacheKey = (repoSlug ?? "").trim().toLowerCase();
        const now = Date.now();
        const cached = botLoginCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
          return cached.logins;
        }

        const appSvc = ctx.tryService<{
          token?(repoSlug?: string): Promise<string | undefined>;
          botLogin?(repoSlug?: string): Promise<string | undefined>;
          status?(): Promise<{
            readonly configured?: boolean;
            readonly slug?: string;
            readonly botLogin?: string;
            readonly repositories?: readonly string[];
          }>;
        }>("github.app");

        const logins: string[] = [];
        const pushUnique = (value?: string) => {
          const trimmed = value?.trim();
          if (!trimmed) return;
          if (!logins.includes(trimmed)) {
            logins.push(trimmed);
          }
        };

        let repoCoveredByApp = false;
        if (appSvc?.botLogin) {
          const repoBot = await appSvc.botLogin(repoSlug).catch(() => undefined);
          if (repoBot?.trim()) {
            pushUnique(repoBot);
            repoCoveredByApp = true;
          }
        }

        // Always trust the configured GitHub App bot even when the current repository
        // falls back to a personal token.
        if (appSvc?.status) {
          const st = await appSvc.status().catch(() => undefined);
          if (st?.configured) {
            const configuredBot =
              st.botLogin?.trim() ||
              (st.slug?.trim() ? `${st.slug.trim()}[bot]` : undefined);
            pushUnique(configuredBot);
            if (!repoCoveredByApp && !appSvc.botLogin) {
              const coversRepo =
                !repoSlug || !appSvc.token
                  ? true
                  : Boolean(await appSvc.token(repoSlug).catch(() => undefined));
              const repoAllowed =
                !repoSlug ||
                !Array.isArray(st.repositories) ||
                st.repositories.some(
                  (r) => r.trim().toLowerCase() === cacheKey,
                );
              if (coversRepo && repoAllowed && configuredBot) {
                repoCoveredByApp = true;
              }
            }
          }
        }

        if (!repoCoveredByApp) {
          const personalToken = await resolvePersonalAuthToken();
          if (personalToken) {
            const digest = crypto
              .createHash("sha256")
              .update(personalToken)
              .digest("hex");
            const viewerHit = personalViewerLoginCache.get(digest);
            if (viewerHit && viewerHit.expiresAt > now) {
              pushUnique(viewerHit.login);
            } else {
              let personalLogin: string | undefined;
              try {
                const apiBase = normalizeBaseUrl(ctx.config.apiBaseUrl);
                const res = await fetchFn(`${apiBase}/user`, {
                  headers: {
                    ...buildGithubHeaders(),
                    Authorization: `Bearer ${personalToken}`,
                  },
                });
                if (res.ok) {
                  const data = (await res.json()) as { login?: unknown };
                  if (typeof data.login === "string" && data.login.trim()) {
                    personalLogin = data.login.trim();
                  }
                }
              } catch {
                // Best-effort: personal token may lack user read scope or network may fail.
              }
              personalViewerLoginCache.set(digest, {
                login: personalLogin,
                expiresAt: now + BOT_LOGIN_CACHE_TTL_MS,
              });
              pushUnique(personalLogin);
            }
          }
        }

        botLoginCache.set(cacheKey, {
          logins,
          expiresAt: now + BOT_LOGIN_CACHE_TTL_MS,
        });
        return logins;
      };

      /** Authorization is attached by {@link GithubClient} via the token provider. */
      const buildGithubHeaders = (): Record<string, string> => ({
        Accept: "application/vnd.github+json",
        "User-Agent": "mira-github-issues-plugin",
      });

      const prMergedHub = createPullRequestMergedHub({
        resolveRepo: (cwd) => resolveRepoForCwd(cwd),
        getApiBaseUrl: () => normalizeBaseUrl(ctx.config.apiBaseUrl),
        buildHeaders: buildGithubHeaders,
        fetchImpl: fetchFn,
      });
      ctx.contribute(FLOW_TRIGGER_POINT, prMergedHub.trigger);

      const resolveLiveLinkedPrState = async (
        repo: ParsedRepo,
        depNum: number,
      ): Promise<"open" | "draft" | "merged" | "closed" | undefined> => {
        const cachedIssues = await loadIssues(repo.slug);
        const fullDep = cachedIssues.find((i) => i.number === depNum);
        if (!fullDep || !fullDep.pullRequest?.number) {
          return undefined;
        }
        const refreshed = await fetchPullRequestForIssue(repo, fullDep);
        return refreshed ? refreshed.state : undefined;
      };

      const claimEngine = new GithubClaimEngine({
        fetchImpl: fetchFn,
        getApiBaseUrl: () => ctx.config.apiBaseUrl,
        buildHeaders: buildGithubHeaders,
        storage: app.storage,
        t: (key, params) => ctx.t(key, params),
        resolveLinkedPrState: async (repo, depNum) =>
          resolveLiveLinkedPrState(repo, depNum),
        ...(hasLiveSessionLookup
          ? { getSession: (id: string) => app.sessions.get?.(id) }
          : {}),
      });

      const parseRepoFromSlug = (slug?: string) => {
        if (!slug) return null;
        const s = parseRepoSlug(slug);
        return s ? { ...s, slug: `${s.owner}/${s.repo}` } : null;
      };

      const loadIssues = async (repoSlug?: string): Promise<SyncedGithubIssue[]> => {
        const key = storageKeyFor(STORAGE_ISSUES_KEY, repoSlug);
        const stored = await app.storage.get<SyncedGithubIssue[]>(key);
        if (Array.isArray(stored)) {
          if (issuesCache.get(key) !== stored) {
            issuesCache.set(key, stored);
            indexIssueBindings(stored, repoSlug);
          }
        }
        const syncKey = storageKeyFor(STORAGE_LAST_SYNC_KEY, repoSlug);
        const storedSyncAt = await app.storage.get<number>(syncKey);
        if (typeof storedSyncAt === "number") {
          syncAtCache.set(syncKey, storedSyncAt);
        }
        return issuesCache.get(key) ?? [];
      };

      const providerWatchers = new Set<() => void>();
      const notifyProviderWatchers = (): void => {
        if (providerWatchers.size === 0) return;
        for (const listener of [...providerWatchers]) {
          try {
            listener();
          } catch {
            // Watcher errors never break storage writes.
          }
        }
      };

      const saveIssues = async (
        issues: SyncedGithubIssue[],
        repoSlug?: string,
        syncedAt?: number,
      ): Promise<void> => {
        const key = storageKeyFor(STORAGE_ISSUES_KEY, repoSlug);
        issuesCache.set(key, issues);
        indexIssueBindings(issues, repoSlug);
        await app.storage.set(key, issues);
        if (syncedAt !== undefined) {
          const syncKey = storageKeyFor(STORAGE_LAST_SYNC_KEY, repoSlug);
          syncAtCache.set(syncKey, syncedAt);
          await app.storage.set(syncKey, syncedAt);
        }
        app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
        notifyProviderWatchers();
      };

      const syncSessionMetadataForSession = async (
        sessionId: string | undefined,
        fallbackRepoSlug?: string,
      ): Promise<void> => {
        if (!sessionId || !app.sessions.updateMetadata) return;
        const live = app.sessions.get?.(sessionId);
        if (hasLiveSessionLookup && (!live || live.status === "disposed")) return;

        const bindings = getBindingsForSession(sessionId).filter((b) => b.current);
        const effectiveRepo =
          bindings[0]?.repoSlug ?? fallbackRepoSlug ?? ctx.config.repo.trim();
        const allIssues = await loadIssues(effectiveRepo || undefined);
        const currentBound = allIssues.filter((i) => i.sessionId === sessionId);
        if (currentBound.length === 0) return;

        // Preserve stable ordering from existing session metadata (`issueNumbers`), appending newly claimed ones at the end.
        const prevOrderRaw = Array.isArray(live?.metadata?.issueNumbers)
          ? live.metadata.issueNumbers
              .map((n) => Number(n))
              .filter((n) => Number.isInteger(n) && n > 0)
          : [];
        const orderIndex = new Map<number, number>(
          prevOrderRaw.map((num, idx) => [num, idx]),
        );
        const orderedIssues = [...currentBound].sort((a, b) => {
          const ia = orderIndex.get(a.number);
          const ib = orderIndex.get(b.number);
          if (ia !== undefined && ib !== undefined) return ia - ib;
          if (ia !== undefined) return -1;
          if (ib !== undefined) return 1;
          return a.number - b.number;
        });

        const isTriageSession =
          currentBound.length > 0 &&
          currentBound.every((i) => i.sessionMode === "triage");

        try {
          await app.sessions.updateMetadata(
            sessionId,
            buildSessionMetadataForIssues(
              orderedIssues,
              effectiveRepo || "GitHub",
              undefined,
              isTriageSession
                ? { mode: "triage", unattended: false, useIssueBoard: issueBoardActive() }
                : { mode: "work", useIssueBoard: issueBoardActive() },
            ),
          );
        } catch {
          // Best-effort metadata sync; never break issue workflow.
        }
      };

      const bindClaimedIssueToSession = async (
        repo: { readonly owner: string; readonly repo: string; readonly slug: string },
        issueNumber: number,
        rawSessionId: string | undefined,
        claim?: IssueClaimRecord,
      ): Promise<void> => {
        const rootSessionId =
          claimEngine.resolveSessionOwnerId(rawSessionId) ?? rawSessionId?.trim();
        if (
          !rootSessionId ||
          rootSessionId === "cli" ||
          rootSessionId === "cli-session" ||
          rootSessionId === "manual-ui" ||
          rootSessionId.startsWith("pending-")
        ) {
          return;
        }
        const live = app.sessions.get?.(rootSessionId);
        if (hasLiveSessionLookup && (!live || live.status === "disposed")) {
          return;
        }

        let createdPlaceholder = false;
        await withRepoLock(repo.slug, async () => {
          const issues = await loadIssues(repo.slug);
          const target = issues.find((i) => i.number === issueNumber);
          const effectiveWorktreeBranch =
            claim?.branch ?? live?.worktree?.branch ?? target?.worktreeBranch;
          const effectiveWorkspaceCwd =
            claim?.worktree ?? live?.cwd ?? target?.workspaceCwd;
          const effectiveProjectCwd =
            live?.projectCwd ?? live?.cwd ?? target?.projectCwd;

          if (target) {
            const patched: SyncedGithubIssue = {
              ...target,
              workStatus: "in_progress",
              sessionId: rootSessionId,
              ...(effectiveWorkspaceCwd ? { workspaceCwd: effectiveWorkspaceCwd } : {}),
              ...(effectiveProjectCwd ? { projectCwd: effectiveProjectCwd } : {}),
              ...(live?.worktree !== undefined
                ? { useWorktree: live.worktree.enabled }
                : {}),
              ...(effectiveWorktreeBranch
                ? { worktreeBranch: effectiveWorktreeBranch }
                : {}),
              ...(live?.teamMode !== undefined ? { teamMode: live.teamMode } : {}),
              ...(live?.permissionMode ? { permissionMode: live.permissionMode } : {}),
            };
            await saveIssues(
              issues.map((i) => (i.number === issueNumber ? patched : i)),
              repo.slug,
            );
          } else {
            createdPlaceholder = true;
            const placeholder: SyncedGithubIssue = {
              number: issueNumber,
              title: `Issue #${issueNumber}`,
              body: "",
              state: "open",
              url: `https://github.com/${repo.slug}/issues/${issueNumber}`,
              author: "unknown",
              labels: [],
              updatedAt: new Date().toISOString(),
              workStatus: "in_progress",
              sessionId: rootSessionId,
              ...(effectiveWorkspaceCwd ? { workspaceCwd: effectiveWorkspaceCwd } : {}),
              ...(effectiveProjectCwd ? { projectCwd: effectiveProjectCwd } : {}),
              ...(live?.worktree !== undefined
                ? { useWorktree: live.worktree.enabled }
                : {}),
              ...(effectiveWorktreeBranch
                ? { worktreeBranch: effectiveWorktreeBranch }
                : {}),
              ...(live?.teamMode !== undefined ? { teamMode: live.teamMode } : {}),
              ...(live?.permissionMode ? { permissionMode: live.permissionMode } : {}),
            };
            await saveIssues([placeholder, ...issues], repo.slug);
          }
        });

        await syncSessionMetadataForSession(rootSessionId, repo.slug);
        if (claim?.worktree && claim.kind !== "triage") {
          await app.sessions.reportWorktree?.(rootSessionId, claim.worktree).catch(() => {});
        }

        // Auto-start sessions open before the agent has picked an issue; once the first
        // issue is claimed, title the session after it like a direct issue start.
        if (
          (live?.title?.startsWith(AUTO_START_TITLE_PREFIX) ||
            live?.title?.startsWith(ctx.t("autoStart.title")) ||
            live?.title?.startsWith("Auto-start") ||
            live?.title?.startsWith("Smart Start")) &&
          app.sessions.setTitle
        ) {
          const claimed = (await loadIssues(repo.slug)).find((i) => i.number === issueNumber);
          await app.sessions
            .setTitle(rootSessionId, `#${issueNumber} ${claimed?.title ?? ""}`.trim())
            .catch(() => {});
        }

        if (createdPlaceholder) {
          void syncIssueDetail(
            issueNumber,
            live?.projectCwd ?? live?.cwd,
          ).catch(() => {});
        }
      };

      const fetchPullRequestForIssue = async (
        parsed: { readonly owner: string; readonly repo: string; readonly slug: string },
        issue: SyncedGithubIssue,
      ): Promise<SyncedGithubPullRequest | null> => {
        const headers = buildGithubHeaders();
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        if (issue.pullRequest?.number) {
          try {
            const res = await fetchFn(
              `${apiBaseUrl}/repos/${parsed.owner}/${parsed.repo}/pulls/${issue.pullRequest.number}`,
              { method: "GET", headers },
            );
            if (!res.ok) return null;
            const raw = (await res.json()) as GithubApiPullRequestResponse;
            if (!raw?.number || !raw?.html_url) return null;
            return {
              number: raw.number,
              url: raw.html_url,
              ...(raw.title ? { title: raw.title } : {}),
              state: normalizeGithubPrState(raw),
              ...(raw.head?.ref ? { branch: raw.head.ref } : issue.pullRequest.branch ? { branch: issue.pullRequest.branch } : {}),
              ...(raw.merged_at ? { mergedAt: raw.merged_at } : {}),
              updatedAt: Date.now(),
            };
          } catch {
            return null;
          }
        }
        const liveSession = issue.sessionId
          ? app.sessions.get?.(issue.sessionId)
          : undefined;
        const branch = liveSession?.worktree?.branch ?? issue.worktreeBranch;
        if (!branch) return null;
        try {
          const params = new URLSearchParams({
            head: `${parsed.owner}:${branch}`,
            state: "all",
            per_page: "5",
          });
          const res = await fetchFn(
            `${apiBaseUrl}/repos/${parsed.owner}/${parsed.repo}/pulls?${params.toString()}`,
            { method: "GET", headers },
          );
          if (!res.ok) return null;
          const list = (await res.json()) as GithubApiPullRequestResponse[];
          if (!Array.isArray(list) || list.length === 0) return null;
          const siblingBindings = issue.sessionId
            ? getBindingsForSession(issue.sessionId).filter((b) => b.current)
            : [];
          const boundSet =
            siblingBindings.length > 1
              ? new Set(siblingBindings.map((b) => b.issueNumber))
              : null;
          const eligible = boundSet
            ? list.filter((p) => {
                const mentioned = extractMentionedBoundIssues(
                  `${p.title ?? ""}\n${p.body ?? ""}\n${p.head?.ref ?? ""}`,
                  boundSet,
                );
                return mentioned.length === 0 || mentioned.includes(issue.number);
              })
            : list;
          if (eligible.length === 0) return null;
          const chosen =
            eligible.find((p) => p.state === "open") ??
            eligible.find((p) => p.merged || p.merged_at) ??
            eligible[0]!;
          if (!chosen?.number || !chosen?.html_url) return null;
          return {
            number: chosen.number,
            url: chosen.html_url,
            ...(chosen.title ? { title: chosen.title } : {}),
            state: normalizeGithubPrState(chosen),
            ...(chosen.head?.ref ? { branch: chosen.head.ref } : { branch }),
            ...(chosen.merged_at ? { mergedAt: chosen.merged_at } : {}),
            updatedAt: Date.now(),
          };
        } catch {
          return null;
        }
      };

      /** `<slug>#<issue>#<pr>` whose review status label GitHub has confirmed. */
      const reviewLabelSynced = new Set<string>();

      const attachPullRequestToIssue = async (
        issueNumber: number,
        pr: SyncedGithubPullRequest,
        repoSlug?: string,
        opts?: { readonly notify?: boolean },
      ): Promise<SyncedGithubIssue | null> => {
        const lockedRes = await withRepoLock(repoSlug, async () => {
          const issues = await loadIssues(repoSlug);
          const found = issues.find((i) => i.number === issueNumber);
          if (!found) return null;

          const prevPr = found.pullRequest;
          const isNewPr = !prevPr || prevPr.number !== pr.number;
          const becameMerged = prevPr?.state !== "merged" && pr.state === "merged";
          const nextWorkStatus: IssueWorkStatus =
            becameMerged ? "done" : found.workStatus;

          const mergedPr: SyncedGithubPullRequest = {
            number: pr.number,
            url: pr.url,
            ...(pr.title ?? prevPr?.title ? { title: pr.title ?? prevPr?.title } : {}),
            state: pr.state,
            ...(pr.branch ?? prevPr?.branch ?? found.worktreeBranch
              ? { branch: pr.branch ?? prevPr?.branch ?? found.worktreeBranch }
              : {}),
            ...(pr.mergedAt ?? prevPr?.mergedAt
              ? { mergedAt: pr.mergedAt ?? prevPr?.mergedAt }
              : {}),
            updatedAt: pr.updatedAt,
          };

          const nextCompletion = computeCompletionTransition(found, {
            state: found.state,
            ...(found.stateReason ? { stateReason: found.stateReason } : {}),
            ...(found.closedAt ? { closedAt: found.closedAt } : {}),
            workStatus: nextWorkStatus,
            pullRequest: mergedPr,
            updatedAt: found.updatedAt,
          });
          const unchanged =
            prevPr &&
            prevPr.number === mergedPr.number &&
            prevPr.url === mergedPr.url &&
            prevPr.title === mergedPr.title &&
            prevPr.state === mergedPr.state &&
            prevPr.branch === mergedPr.branch &&
            prevPr.mergedAt === mergedPr.mergedAt &&
            found.workStatus === nextWorkStatus &&
            found.completedAt === nextCompletion.completedAt &&
            found.completionKey === nextCompletion.completionKey;

          const { completedAt: _ca, completionKey: _ck, ...foundBase } = found;
          const updatedIssue: SyncedGithubIssue = {
            ...foundBase,
            workStatus: nextWorkStatus,
            ...(nextCompletion.completedAt ? { completedAt: nextCompletion.completedAt } : {}),
            ...(nextCompletion.completionKey ? { completionKey: nextCompletion.completionKey } : {}),
            pullRequest: mergedPr,
          };

          if (!unchanged) {
            const nextIssues = issues.map((i) =>
              i.number === issueNumber ? updatedIssue : i,
            );
            await saveIssues(nextIssues, repoSlug);
          }

          return { target: found, updatedIssue, mergedPr, isNewPr, becameMerged };
        });

        if (!lockedRes) return null;
        const { target, updatedIssue, mergedPr, isNewPr, becameMerged } = lockedRes;

        await syncSessionMetadataForSession(target.sessionId, repoSlug);

        const parsedRepo =
          parseRepoFromSlug(repoSlug) ?? resolveRepoForCwd(target.projectCwd);
        if (parsedRepo) {
          const policy = await getEffectivePolicy(parsedRepo.slug);
          if (becameMerged) {
            prMergedHub.notifyMerged({
              slug: parsedRepo.slug,
              number: mergedPr.number,
              url: mergedPr.url,
              ...(mergedPr.title ? { title: mergedPr.title } : {}),
              ...(mergedPr.branch ? { branch: mergedPr.branch } : {}),
              ...(mergedPr.mergedAt ? { mergedAt: mergedPr.mergedAt } : {}),
              issueNumber,
              ...(target.projectCwd ?? target.workspaceCwd
                ? { cwd: target.projectCwd ?? target.workspaceCwd }
                : {}),
              at: mergedPr.updatedAt,
            });
            if (
              policy.claimMode !== "off" &&
              policy.startClaimPolicy !== "off"
            ) {
              const releaseCwd = target.workspaceCwd ?? target.projectCwd;
              void releaseLegacyClaim({
                  repo: parsedRepo,
                  issueNumber,
                  sessionId: target.sessionId,
                  policy,
                  ...(releaseCwd ? { cwd: releaseCwd } : {}),
                })
                .then(() => scheduleViewInvalidate())
                .catch(() => {});
            }
            if (policy.syncStatusLabels) {
              void claimEngine
                .syncIssueStatusLabel({
                  repo: parsedRepo,
                  issueNumber,
                  stage: "clear",
                  policy,
                })
                .catch(() => {});
            }
          } else if (
            policy.syncStatusLabels &&
            (mergedPr.state === "open" || mergedPr.state === "draft") &&
            !reviewLabelSynced.has(`${parsedRepo.slug}#${issueNumber}#${mergedPr.number}`)
          ) {
            // Retried on every attach until GitHub confirms the write: a single
            // fire-and-forget attempt on the first sighting can be lost.
            const syncKey = `${parsedRepo.slug}#${issueNumber}#${mergedPr.number}`;
            void claimEngine
              .syncIssueStatusLabel({
                repo: parsedRepo,
                issueNumber,
                stage: "review",
                policy,
              })
              .then((r) => {
                if (r.ok) reviewLabelSynced.add(syncKey);
              })
              .catch(() => {});
          }
        }

        if (opts?.notify !== false) {
          if (isNewPr) {
            const stopSuffix =
              target.deliveryTarget === "pr"
                ? ctx.t("pr.notify.stopSuffix")
                : "";
            app.notify({
              title: ctx.t("pr.notify.createdTitle"),
              message: ctx.t("pr.notify.createdMessage", {
                number: target.number,
                prNumber: mergedPr.number,
                stopSuffix,
              }),
              tone: "success",
              navigate: { kind: "url", url: mergedPr.url },
              channelText: ctx.t("pr.notify.createdChannel", {
                number: target.number,
                title: target.title,
                prNumber: mergedPr.number,
                stopSuffix,
                url: mergedPr.url,
              }),
            });
          } else if (becameMerged) {
            app.notify({
              title: ctx.t("pr.notify.mergedTitle"),
              message: ctx.t("pr.notify.mergedMessage", {
                prNumber: mergedPr.number,
                number: target.number,
              }),
              tone: "success",
              navigate: { kind: "url", url: mergedPr.url },
              channelText: ctx.t("pr.notify.mergedChannel", {
                prNumber: mergedPr.number,
                number: target.number,
                title: target.title,
                url: mergedPr.url,
              }),
            });
          }
        }

        return updatedIssue;
      };

      const refreshIssuePullRequest = async (
        issueNumber: number,
        repoSlug?: string,
        workspaceCwd?: string,
        opts?: { readonly notify?: boolean },
      ): Promise<SyncedGithubPullRequest | null> => {
        const parsed = repoSlug
          ? (() => {
              const s = parseRepoSlug(repoSlug);
              return s ? { ...s, slug: `${s.owner}/${s.repo}` } : null;
            })()
          : resolveRepoForCwd(workspaceCwd);
        if (!parsed) return null;
        const issues = await loadIssues(parsed.slug);
        const target = issues.find((i) => i.number === issueNumber);
        if (!target) return null;
        const fetched = await fetchPullRequestForIssue(parsed, target);
        if (!fetched) return target.pullRequest ?? null;
        await attachPullRequestToIssue(issueNumber, fetched, parsed.slug, opts);
        return fetched;
      };

      const syncIssues = async (
        workspaceCwd?: string,
        priority: GithubRequestPriority = "user",
        options?: { readonly signal?: AbortSignal },
      ): Promise<{
        readonly ok: boolean;
        readonly count: number;
        readonly message: string;
      }> => {
        const signal = options?.signal;
        if (signal?.aborted) {
          throw new Error("Poll aborted");
        }
        const parsed = resolveRepoForCwd(workspaceCwd);
        if (!parsed) {
          return {
            ok: false,
            count: 0,
            message: ctx.t("common.repoNotDetectedWithConfig"),
          };
        }

        const headers = buildGithubHeaders();
        const request = priority === "background" ? backgroundFetchFn : fetchFn;
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const rawList: GithubApiIssueResponse[] = [];
        const MAX_SYNC_PAGES = 3;
        const TARGET_ISSUES = 50;
        let reachedEnd = false;
        for (let page = 1; page <= MAX_SYNC_PAGES; page++) {
          if (signal?.aborted) {
            throw new Error("Poll aborted");
          }
          const params = new URLSearchParams({
            state: ctx.config.state,
            per_page: "100",
            page: String(page),
            sort: "updated",
            direction: "desc",
          });
          if (ctx.config.labels.trim()) {
            params.set("labels", ctx.config.labels.trim());
          }
          const url = `${apiBaseUrl}/repos/${parsed.owner}/${parsed.repo}/issues?${params.toString()}`;
          // Page 1 is sorted by `updated desc`, so any change surfaces there. The
          // client sends If-None-Match; a 304 is served from its ETag cache (marked
          // with CACHE_HIT_HEADER) and costs no rate-limit quota.
          let res: Response;
          try {
            res = await request(url, {
              method: "GET",
              headers,
              ...(signal ? { signal } : {}),
            });
          } catch (err) {
            if (signal?.aborted) {
              throw err;
            }
            const existing = await loadIssues(parsed.slug);
            return {
              ok: false,
              count: existing.length,
              message: formatFetchError(err, apiBaseUrl, ctx.t),
            };
          }
          if (page === 1 && res.headers.get(CACHE_HIT_HEADER) === "hit") {
            const existing = await loadIssues(parsed.slug);
            const now = Date.now();
            const syncKey = storageKeyFor(STORAGE_LAST_SYNC_KEY, parsed.slug);
            syncAtCache.set(syncKey, now);
            await app.storage.set(syncKey, now);
            return {
              ok: true,
              count: existing.length,
              message: ctx.t("sync.noChange", {
                slug: parsed.slug,
                count: existing.length,
              }),
            };
          }
          if (!res.ok) {
            const existing = await loadIssues(parsed.slug);
            const detail = (await res.text().catch(() => "")).trim().slice(0, 200);
            return {
              ok: false,
              count: existing.length,
              message: ctx.t("sync.failed", {
                status: res.status,
                detail: detail ? `: ${detail}` : "",
              }),
            };
          }
          // Background auto-sync refused by the quota guard surfaces as the !res.ok
          // branch above; the timer simply retries on its next tick.
          const pageItems = (await res.json()) as GithubApiIssueResponse[];
          rawList.push(...pageItems);
          const nonPrCount = rawList.filter((it) => !it.pull_request).length;
          reachedEnd = pageItems.length < 100;
          if (nonPrCount >= TARGET_ISSUES || reachedEnd) {
            break;
          }
        }

        // Re-read existing issues inside the per-repo serial lock right before
        // merging & saving so concurrent work bindings or PR attachments written
        // during network fetch are never lost.
        const syncedCount = await withRepoLock(parsed.slug, async () => {
          const existing = await loadIssues(parsed.slug);
          const existingByNumber = new Map<number, SyncedGithubIssue>(
            existing.map((i) => [i.number, i]),
          );
          const synced: SyncedGithubIssue[] = [];
          for (const item of rawList) {
            if (item.pull_request) continue;
            const prev = existingByNumber.get(item.number);
            const labels = (item.labels ?? [])
              .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
              .filter(Boolean);
            const assignees = (item.assignees ?? [])
              .map((a) => a.login ?? "")
              .filter(Boolean);
            const remoteState: "open" | "closed" =
              item.state === "closed" ? "closed" : "open";
            const remoteStateReason =
              typeof item.state_reason === "string" && item.state_reason.trim()
                ? item.state_reason.trim()
                : undefined;
            const remoteClosedAt =
              remoteState === "closed" && typeof item.closed_at === "string" && item.closed_at.trim()
                ? item.closed_at.trim()
                : undefined;
            const reopenedRemotely = isReopenTransition(
              prev,
              remoteState,
              remoteStateReason,
            );
            const workStatus: IssueWorkStatus =
              remoteState === "closed" && prev?.workStatus === "in_progress"
                ? "done"
                : reopenedRemotely
                  ? "open"
                  : (prev?.workStatus ?? (remoteState === "closed" ? "done" : "open"));
            const commentsCount =
              typeof item.comments === "number"
                ? item.comments
                : prev?.commentsCount;
            const nextUpdatedAt = item.updated_at ?? new Date().toISOString();
            const nextCompletion = computeCompletionTransition(prev, {
              state: remoteState,
              ...(remoteStateReason ? { stateReason: remoteStateReason } : {}),
              ...(remoteClosedAt ? { closedAt: remoteClosedAt } : {}),
              workStatus,
              ...(prev?.pullRequest ? { pullRequest: prev.pullRequest } : {}),
              updatedAt: nextUpdatedAt,
            });
            const keepCachedComments =
              commentsCount === 0
                ? true
                : Boolean(
                    prev?.commentsList &&
                      prev.updatedAt === nextUpdatedAt &&
                      (commentsCount === undefined ||
                        prev.commentsList.length === commentsCount),
                  );
            synced.push({
              number: item.number,
              title: item.title,
              body: item.body ?? "",
              state: remoteState,
              ...(remoteStateReason ? { stateReason: remoteStateReason } : {}),
              ...(remoteClosedAt ? { closedAt: remoteClosedAt } : {}),
              ...(nextCompletion.completedAt ? { completedAt: nextCompletion.completedAt } : {}),
              ...(nextCompletion.completionKey ? { completionKey: nextCompletion.completionKey } : {}),
              url: item.html_url,
              author: item.user?.login ?? "unknown",
              ...(item.author_association
                ? { authorAssociation: item.author_association }
                : prev?.authorAssociation
                  ? { authorAssociation: prev.authorAssociation }
                  : {}),
              labels,
              ...(assignees.length > 0 ? { assignees } : {}),
              ...(item.created_at ? { createdAt: item.created_at } : {}),
              updatedAt: nextUpdatedAt,
              ...(commentsCount !== undefined ? { commentsCount } : {}),
              ...(commentsCount === 0
                ? { commentsList: [] }
                : keepCachedComments && prev?.commentsList
                  ? {
                      commentsList: prev.commentsList,
                      ...(prev.commentsSyncedAt
                        ? { commentsSyncedAt: prev.commentsSyncedAt }
                        : {}),
                    }
                  : {}),
              workStatus,
              ...(prev?.sessionId ? { sessionId: prev.sessionId } : {}),
              ...(prev?.sessionMode ? { sessionMode: prev.sessionMode } : {}),
              ...(prev?.sessionIds && prev.sessionIds.length > 0
                ? { sessionIds: prev.sessionIds }
                : {}),
              ...(prev?.pullRequest ? { pullRequest: prev.pullRequest } : {}),
              ...(prev?.workspaceCwd ? { workspaceCwd: prev.workspaceCwd } : {}),
              ...(prev?.projectCwd ? { projectCwd: prev.projectCwd } : {}),
              ...(prev?.selectedModel ? { selectedModel: prev.selectedModel } : {}),
              ...(prev?.thinkingLevel ? { thinkingLevel: prev.thinkingLevel } : {}),
              ...(prev?.useWorktree !== undefined ? { useWorktree: prev.useWorktree } : {}),
              ...(prev?.worktreeBranch ? { worktreeBranch: prev.worktreeBranch } : {}),
              ...(prev?.permissionMode ? { permissionMode: prev.permissionMode } : {}),
              ...(prev?.teamMode !== undefined ? { teamMode: prev.teamMode } : {}),
            });
          }

          const syncedNumbers = new Set(synced.map((i) => i.number));
          // Preserve locally tracked issues (bound to a session or PR) even when
          // GitHub closes them and `state=open` omits them from the remote page.
          for (const prev of existing) {
            if (syncedNumbers.has(prev.number)) continue;
            if (!prev.sessionId && !prev.pullRequest) continue;
            // Missing from a partial listing does not mean closed.
            const closedRemotely = ctx.config.state === "open" && reachedEnd;
            const nextState = closedRemotely ? ("closed" as const) : prev.state;
            const nextWorkStatus =
              closedRemotely && prev.workStatus === "in_progress"
                ? ("done" as const)
                : prev.workStatus;
            const nextCompletion = computeCompletionTransition(prev, {
              state: nextState,
              ...(prev.stateReason ? { stateReason: prev.stateReason } : {}),
              ...(prev.closedAt ? { closedAt: prev.closedAt } : {}),
              workStatus: nextWorkStatus,
              ...(prev.pullRequest ? { pullRequest: prev.pullRequest } : {}),
              updatedAt: prev.updatedAt,
            });
            const { completedAt: _ca, completionKey: _ck, ...prevBase } = prev;
            synced.push({
              ...prevBase,
              state: nextState,
              workStatus: nextWorkStatus,
              ...(nextCompletion.completedAt ? { completedAt: nextCompletion.completedAt } : {}),
              ...(nextCompletion.completionKey ? { completionKey: nextCompletion.completionKey } : {}),
            });
          }

          await saveIssues(synced, parsed.slug, Date.now());
          return synced.length;
        });
        return {
          ok: true,
          count: syncedCount,
          message: ctx.t("sync.succeeded", {
            slug: parsed.slug,
            count: syncedCount,
          }),
        };
      };

      const syncIssueDetail = async (
        issueNumber: number,
        workspaceCwd?: string,
      ): Promise<{
        readonly ok: boolean;
        readonly issue?: SyncedGithubIssue;
        readonly message: string;
      }> => {
        const parsed = resolveRepoForCwd(workspaceCwd);
        if (!parsed) {
          return {
            ok: false,
            message: ctx.t("common.repoNotDetected"),
          };
        }
        const issues = await loadIssues(parsed.slug);
        let current = issues.find((i) => i.number === issueNumber);
        const headers = buildGithubHeaders();
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const base = `${apiBaseUrl}/repos/${parsed.owner}/${parsed.repo}/issues/${issueNumber}`;

        // Always re-read the issue: title, body, labels and state may have changed.
        let fetched: Response | string;
        try {
          fetched = await fetchFn(base, { method: "GET", headers });
        } catch (err) {
          fetched = formatFetchError(err, apiBaseUrl, ctx.t);
        }
        const rawIssue =
          typeof fetched !== "string" && fetched.ok
            ? ((await fetched.json()) as GithubApiIssueResponse)
            : undefined;
        if (rawIssue?.pull_request) {
          return { ok: false, message: ctx.t("sync.isPullRequest", { number: issueNumber }) };
        }
        let remote:
          | Pick<SyncedGithubIssue, "title" | "body" | "state" | "stateReason" | "closedAt" | "labels" | "assignees" | "updatedAt">
          | undefined;
        if (rawIssue?.number === issueNumber) {
          const assignees = (rawIssue.assignees ?? []).map((a) => a.login ?? "").filter(Boolean);
          const remoteState: "open" | "closed" = rawIssue.state === "closed" ? "closed" : "open";
          const remoteStateReason =
            typeof rawIssue.state_reason === "string" && rawIssue.state_reason.trim()
              ? rawIssue.state_reason.trim()
              : undefined;
          const remoteClosedAt =
            remoteState === "closed" && typeof rawIssue.closed_at === "string" && rawIssue.closed_at.trim()
              ? rawIssue.closed_at.trim()
              : undefined;
          remote = {
            title: rawIssue.title,
            body: rawIssue.body ?? "",
            state: remoteState,
            stateReason: remoteStateReason,
            closedAt: remoteClosedAt,
            labels: (rawIssue.labels ?? [])
              .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
              .filter(Boolean),
            assignees: assignees.length > 0 ? assignees : undefined,
            updatedAt: rawIssue.updated_at ?? new Date().toISOString(),
          };
          current = current
            ? { ...current, ...remote }
            : {
                ...remote,
                number: rawIssue.number,
                url: rawIssue.html_url,
                author: rawIssue.user?.login ?? "unknown",
                ...(rawIssue.created_at ? { createdAt: rawIssue.created_at } : {}),
                workStatus: remote.state === "closed" ? "done" : "open",
              };
        }
        if (!current) {
          return {
            ok: false,
            message:
              typeof fetched === "string"
                ? fetched
                : ctx.t("sync.fetchIssueFailed", {
                    number: issueNumber,
                    status: fetched.status,
                  }),
          };
        }

        // GitHub returns the oldest comments first, so the newest ones are on the last page.
        const commentsList: SyncedGithubComment[] = [];
        for (let page = 1, more = true; more; page++) {
          let commentsRes: Response;
          try {
            commentsRes = await fetchFn(`${base}/comments?per_page=100&page=${page}`, {
              method: "GET",
              headers,
            });
          } catch (err) {
            return {
              ok: false,
              issue: current,
              message: formatFetchError(err, apiBaseUrl, ctx.t),
            };
          }
          if (!commentsRes.ok) {
            return {
              ok: false,
              issue: current,
              message: ctx.t("sync.fetchCommentsFailed", {
                number: issueNumber,
                status: commentsRes.status,
              }),
            };
          }
          const rawComments = (await commentsRes.json()) as GithubApiCommentResponse[];
          if (!Array.isArray(rawComments)) break;
          for (const c of rawComments) {
            commentsList.push({
              id: String(c.id),
              author: c.user?.login ?? "unknown",
              ...(c.author_association ? { authorAssociation: c.author_association } : {}),
              body: c.body ?? "",
              createdAt: c.created_at ?? new Date().toISOString(),
              ...(c.html_url ? { url: c.html_url } : {}),
            });
          }
          more = rawComments.length === 100;
        }

        const fetchedPr = await fetchPullRequestForIssue(parsed, current);
        const nextPr = fetchedPr ?? current.pullRequest;
        const becameMerged =
          fetchedPr !== null &&
          current.pullRequest?.state !== "merged" &&
          fetchedPr.state === "merged";
        const fetchedIssue = current;
        // Merge into the latest list under the repo lock: several details can sync at once.
        const enriched = await withRepoLock(parsed.slug, async () => {
          const latest = await loadIssues(parsed.slug);
          const existing = latest.find((i) => i.number === issueNumber);
          const reopenedRemotely = remote
            ? isReopenTransition(existing, remote.state, remote.stateReason)
            : false;
          const nextWorkStatus: IssueWorkStatus =
            becameMerged ||
            (remote?.state === "closed" && existing?.workStatus === "in_progress")
              ? "done"
              : reopenedRemotely
                ? "open"
                : (existing ?? fetchedIssue).workStatus;
          const mergedBase = {
            ...(existing ?? fetchedIssue),
            ...remote,
            workStatus: nextWorkStatus,
            ...(nextPr ? { pullRequest: nextPr } : {}),
            commentsCount: commentsList.length,
            commentsList,
            commentsSyncedAt: Date.now(),
          };
          const nextCompletion = computeCompletionTransition(existing, {
            state: mergedBase.state,
            ...(mergedBase.stateReason ? { stateReason: mergedBase.stateReason } : {}),
            ...(mergedBase.closedAt ? { closedAt: mergedBase.closedAt } : {}),
            workStatus: mergedBase.workStatus,
            ...(nextPr ? { pullRequest: nextPr } : {}),
            updatedAt: mergedBase.updatedAt,
          });
          const { completedAt: _ca, completionKey: _ck, ...cleanBase } = mergedBase;
          const merged: SyncedGithubIssue = {
            ...cleanBase,
            ...(nextCompletion.completedAt ? { completedAt: nextCompletion.completedAt } : {}),
            ...(nextCompletion.completionKey ? { completionKey: nextCompletion.completionKey } : {}),
          };
          await saveIssues(
            existing
              ? latest.map((i) => (i.number === issueNumber ? merged : i))
              : [merged, ...latest],
            parsed.slug,
          );
          return merged;
        });
        if (becameMerged && nextPr) {
          prMergedHub.notifyMerged({
            slug: parsed.slug,
            number: nextPr.number,
            url: nextPr.url,
            ...(nextPr.title ? { title: nextPr.title } : {}),
            ...(nextPr.branch ? { branch: nextPr.branch } : {}),
            ...(nextPr.mergedAt ? { mergedAt: nextPr.mergedAt } : {}),
            issueNumber,
            ...(workspaceCwd ?? enriched.projectCwd
              ? { cwd: workspaceCwd ?? enriched.projectCwd }
              : {}),
            at: nextPr.updatedAt,
          });
        }
        if (enriched.sessionId) {
          await syncSessionMetadataForSession(enriched.sessionId, parsed.slug);
        }
        return {
          ok: true,
          issue: enriched,
          message: ctx.t("sync.detailSucceeded", {
            number: issueNumber,
            count: commentsList.length,
          }),
        };
      };

      /** Returns why the issue may not start yet, or undefined once it has the required comment. */
      const findMissingComment = async (
        target: SyncedGithubIssue,
        policy: GithubIssueWorkflowPolicy,
        repoSlug: string,
        cwd?: string,
      ): Promise<
        | { readonly code: "missing_required_comment" | "not_ready"; readonly message: string }
        | undefined
      > => {
        const heading = policy.requiredCommentHeading;
        if (!heading) return undefined;
        const botLogins = await resolveEffectiveBotLogins(repoSlug);
        if (hasRequiredComment(target, policy, botLogins)) return undefined;
        // The cached comments may predate the required one; read them again before refusing.
        const synced = await syncIssueDetail(target.number, cwd).catch(() => undefined);
        if (!synced?.ok || !synced.issue) {
          return {
            code: "not_ready",
            message: ctx.t("requiredComment.readFailed", {
              number: target.number,
              heading,
            }),
          };
        }
        if (hasRequiredComment(synced.issue, policy, botLogins)) return undefined;
        return {
          code: "missing_required_comment",
          message: ctx.t("requiredComment.missing", {
            number: target.number,
            heading,
          }),
        };
      };

      const excludeMissingComment = async (
        parsed: ParsedRepo | null | undefined,
        policy: GithubIssueWorkflowPolicy,
        candidates: readonly SyncedGithubIssue[],
        cwd?: string,
      ): Promise<{ readonly kept: SyncedGithubIssue[]; readonly skipped: string[] }> => {
        if (!parsed || !policy.requiredCommentHeading) {
          return { kept: [...candidates], skipped: [] };
        }
        const kept: SyncedGithubIssue[] = [];
        const skipped: string[] = [];
        for (const item of candidates) {
          const missing = await findMissingComment(item, policy, parsed.slug, cwd);
          if (missing) skipped.push(missing.message);
          else kept.push(item);
        }
        return { kept, skipped };
      };

      const resolveDefaultUseWorktree = async (
        cwd?: string,
      ): Promise<boolean> => {
        const invoke = app.commands?.invoke;
        if (invoke) {
          const targetCwd =
            cwd?.trim() ||
            ctx.config.defaultWorkspace.trim() ||
            (await app.workspaces.getDefault().catch(() => undefined))?.path;
          if (targetCwd) {
            try {
              const wtCfg = await invoke<{
                readonly defaultUseWorktree?: boolean;
                readonly defaultUseWorktreeSource?: "default" | "global" | "project";
              }>("git.worktree.config.get", { cwd: targetCwd });
              if (
                typeof wtCfg?.defaultUseWorktree === "boolean" &&
                (wtCfg.defaultUseWorktreeSource === "project" ||
                  wtCfg.defaultUseWorktreeSource === "global")
              ) {
                return wtCfg.defaultUseWorktree;
              }
            } catch {
              // Fall through to global config / plugin setting when cwd is not available.
            }
          }
          try {
            const globalRes = await invoke<{
              readonly value?: unknown;
              readonly customized?: boolean;
            }>("config.get", { key: "defaultUseWorktree" });
            if (typeof globalRes?.value === "boolean" && globalRes.value === false) {
              return false;
            }
          } catch {
            // Ignore when command is unavailable in isolated unit tests.
          }
        }
        return ctx.config.useWorktree;
      };

      const canAutoHandoverPreviousIssueSession = async (
        repo: { readonly owner: string; readonly repo: string; readonly slug: string },
        issue: SyncedGithubIssue,
        existingClaim: IssueClaimRecord,
        policy: GithubIssueWorkflowPolicy,
      ): Promise<boolean> => {
        const prevIds = issue.sessionIds ?? [];
        if (!prevIds.includes(existingClaim.sessionId)) {
          return false;
        }
        if (policy.claimMode === "local") {
          return true;
        }
        const lookupCwd = issue.workspaceCwd ?? issue.projectCwd;
        const stored = await claimEngine.getStoredToken(repo.slug, issue.number, {
          ...(lookupCwd ? { cwd: lookupCwd } : {}),
          sessionId: existingClaim.sessionId,
        });
        return stored?.ownerToken === existingClaim.ownerToken;
      };

      // `adaptive` (default) and `auto` both acquire the shared lease before work.
      const resolveEffectiveStartClaimMode = (
        policy: GithubIssueWorkflowPolicy,
      ): "off" | "check-only" | "auto" => {
        if (policy.claimMode === "off" || policy.startClaimPolicy === "off") {
          return "off";
        }
        return policy.startClaimPolicy === "check-only" ? "check-only" : "auto";
      };

      /**
       * Live fact check before dispatch: a branch (local/remote), a
       * worktree, or an open PR referencing the issue means someone already works
       * on it, whatever tool started it. Branch `ownBranch` (the one Mira itself
       * recorded for this issue) is ignored. Lookup failures fail open.
       */
      const findExistingIssueWork = async (
        parsed: { readonly owner: string; readonly repo: string },
        issueNumber: number,
        cwd: string,
        ownBranch: string | undefined,
      ): Promise<string | null> => {
        const matchers = [
          new RegExp(`(^|[/_-])issue-?${issueNumber}($|[^0-9])`, "i"),
          new RegExp(`(^|/)${issueNumber}-`),
        ];
        const matchesBranch = (name: string): boolean => {
          const short = name.replace(/^refs\/heads\//, "");
          if (!short || short.endsWith("/HEAD")) return false;
          if (ownBranch && (short === ownBranch || short.endsWith(`/${ownBranch}`))) {
            return false;
          }
          return matchers.some((re) => re.test(short));
        };
        const refs = await tryExecGitAsync(cwd, [
          "for-each-ref",
          "--format=%(refname:short)",
          "refs/heads",
          "refs/remotes",
        ]);
        const branchHit = refs
          ?.split("\n")
          .map((l) => l.trim())
          .find((l) => l && matchesBranch(l));
        if (branchHit) return ctx.t("existingWork.branch", { name: branchHit });
        const worktrees = await tryExecGitAsync(cwd, ["worktree", "list", "--porcelain"]);
        if (worktrees) {
          let currentPath = "";
          for (const line of worktrees.split("\n")) {
            if (line.startsWith("worktree ")) currentPath = line.slice("worktree ".length);
            if (line.startsWith("branch ") && matchesBranch(line.slice("branch ".length))) {
              return ctx.t("existingWork.worktree", { path: currentPath });
            }
          }
        }
        try {
          const res = await fetchFn(
            `${normalizeBaseUrl(ctx.config.apiBaseUrl)}/repos/${parsed.owner}/${parsed.repo}/pulls?state=open&per_page=100`,
            { method: "GET", headers: buildGithubHeaders() },
          );
          if (res.ok) {
            const list = (await res.json()) as GithubApiPullRequestResponse[];
            if (Array.isArray(list)) {
              const mention = new RegExp(`#${issueNumber}(?![0-9])`);
              const hit = list.find(
                (p) =>
                  (p.head?.ref ? matchesBranch(p.head.ref) : false) ||
                  mention.test(`${p.title ?? ""}\n${p.body ?? ""}`),
              );
              if (hit) return ctx.t("existingWork.openPr", { number: hit.number });
            }
          }
        } catch {
          // Fail open: the claim lease remains the primary guard.
        }
        return null;
      };

      const startWorkOnIssue = async (
        issueNumber: number,
        workspaceOverride?: string,
        launch?: {
          readonly model?: { readonly provider: string; readonly id: string } | null;
          readonly thinkingLevel?: string;
          readonly teamMode?: boolean;
          readonly rigor?: "strict";
          readonly shape?: TeamShape;
          readonly worktree?: boolean;
          readonly worktreeBranch?: string;
          readonly permissionMode?: string;
          readonly promptMode?: PluginLaunchPromptMode;
          readonly deliveryTarget?: DeliveryTarget;
          readonly extraPrompt?: string;
          readonly silentNotify?: boolean;
          readonly forceClaim?: boolean;
          /** Explicitly take over an expired claim lease (logged as `takeover-from`). */
          readonly takeover?: boolean;
          /** ID of the triage session that requested work: its triage lock is upgraded directly to a work lock. */
          readonly fromTriage?: string;
          readonly paths?: readonly string[];
          readonly allowOverlap?: string;
          readonly ignoreBlocked?: string;
          /** Explicit justification to start a parent issue with open sub-issues. */
          readonly ignoreParent?: string;
          /** Desktop launch payload marker; CLI never sets it. */
          readonly operatorInitiated?: boolean;
        },
      ) => {
        const parsed = resolveRepoForCwd(workspaceOverride);
        const repoSlug = parsed?.slug ?? (ctx.config.repo.trim() || "GitHub");
        const issues = await loadIssues(parsed?.slug);
        const target = issues.find((i) => i.number === issueNumber);
        if (!target) {
          return {
            ok: false,
            message: ctx.t("common.issueNotFound", { number: issueNumber }),
            tone: "danger" as const,
          };
        }

        const resolvedCwd = await resolveIssueWorkspaceCwd(
          parsed,
          workspaceOverride,
          target.projectCwd,
        );
        if ("error" in resolvedCwd) {
          return { ok: false, message: resolvedCwd.error, tone: "warning" as const };
        }
        const { cwd } = resolvedCwd;

        const policy = await getEffectivePolicy(parsed?.slug);
        const storedReview = await loadIssueReviewState(repoSlug, issueNumber);
        const botLogins = await resolveEffectiveBotLogins(parsed?.slug ?? repoSlug);
        const repoOwner = parsed?.owner ?? parseRepoSlug(repoSlug)?.owner;
        const trustedMaintainers = collectTrustedMaintainerLogins(issues, policy, repoOwner);
        const externalGate = evaluateExternalIssueGate(
          target,
          target.commentsList ?? [],
          policy,
          {
            storedReview,
            ...(botLogins.length > 0 ? { botLogin: botLogins } : {}),
            ...(repoOwner ? { repoOwner } : {}),
            trustedMaintainers,
            t: ctx.t,
          },
        );
        if (!externalGate.allowed) {
          return {
            ok: false,
            skipped: true,
            skipReason: externalGate.skipReason,
            message: externalGate.message,
            tone: "warning" as const,
          };
        }
        const startClaimMode = resolveEffectiveStartClaimMode(policy);
        const shouldCheckBeforeStart =
          Boolean(parsed) && startClaimMode !== "off";
        let autoHandoverFromPrevBound = false;

        if (parsed && policy.skipParentIssues && !launch?.ignoreParent) {
          const subIssues = await claimEngine.fetchSubIssuesSummary(
            parsed,
            issueNumber,
          );
          if (subIssues && openSubIssueCount(subIssues) > 0) {
            return {
              ok: false,
              skipped: true,
              skipReason: "parent_issue" as const,
              message: ctx.t("start.parentIssue", {
                reason: formatParentIssueReason(issueNumber, subIssues, ctx.t),
              }),
              tone: "warning" as const,
            };
          }
        }

        const missingComment = parsed
          ? await findMissingComment(target, policy, parsed.slug, cwd)
          : undefined;
        if (missingComment) {
          return {
            ok: false,
            skipped: true,
            skipReason: missingComment.code,
            message: missingComment.message,
            tone: "warning" as const,
          };
        }

        if (shouldCheckBeforeStart && parsed) {
          const currentClaimRes = await claimEngine.getClaim(
            parsed,
            issueNumber,
            policy,
            { fresh: true },
          );
          if (!currentClaimRes.ok) {
            return {
              ok: false,
              message: ctx.t("start.claimCheckFailed", {
                number: issueNumber,
                error: currentClaimRes.error ?? ctx.t("common.unknownError"),
              }),
              tone: "danger" as const,
            };
          }
          const leaseTakeover =
            Boolean(launch?.takeover) &&
            Boolean(currentClaimRes.claim) &&
            isClaimLeaseExpired(currentClaimRes.claim!);
          // Triage session concluded to start work: its triage lock is CAS-upgraded to a work lock in place without releasing
          const fromOwnTriage =
            Boolean(launch?.fromTriage) &&
            Boolean(currentClaimRes.claim) &&
            claimKindOf(currentClaimRes.claim!) === "triage" &&
            currentClaimRes.claim!.sessionId === launch?.fromTriage;
          if (fromOwnTriage) {
            autoHandoverFromPrevBound = true;
          } else if (currentClaimRes.claim && !launch?.forceClaim && !leaseTakeover) {
            const canHandover = await canAutoHandoverPreviousIssueSession(
              parsed,
              target,
              currentClaimRes.claim,
              policy,
            );
            const prevSnap = app.sessions.get?.(currentClaimRes.claim.sessionId);
            const prevDisposed = prevSnap?.status === "disposed";
            if (!canHandover && !prevDisposed) {
              const c = currentClaimRes.claim;
              const expired = isClaimLeaseExpired(c);
              const toolNote = c.tool
                ? ctx.t("start.toolNote", {
                    tool: c.tool,
                    host: c.host ? `@${c.host}` : "",
                  })
                : "";
              return {
                ok: false,
                skipped: true,
                skipReason: "already_claimed" as const,
                existingSessionId: c.sessionId,
                message: expired
                  ? ctx.t("start.claimExpired", {
                      number: issueNumber,
                      holder: c.holderLabel,
                      sessionId: c.sessionId,
                      toolNote,
                    })
                  : ctx.t("start.claimHeld", {
                      number: issueNumber,
                      holder: c.holderLabel,
                      sessionId: c.sessionId,
                      toolNote,
                      duration: formatHoldDuration(c.since, Date.now(), ctx.t),
                      expiry: c.expiresAt
                        ? ctx.t("claims.leaseUntil", { expiresAt: c.expiresAt })
                        : "",
                    }),
                tone: "warning" as const,
              };
            }
            if (canHandover) {
              // Never auto-take over a lock whose session is still working;
              // that would run two sessions on the same issue in parallel.
              const liveness = isPriorClaimSessionActive(prevSnap, Date.now(), ctx.t);
              if (liveness.active) {
                const c = currentClaimRes.claim;
                // Intentionally no `sessionId` / `navigate` / `data.sessionId`:
                // the id here is the prior session and must not be attributed
                // to this start run (e.g. by automation run tracking).
                return {
                  ok: false,
                  skipped: true,
                  skipReason: "claim_conflict" as const,
                  existingSessionId: c.sessionId,
                  message: ctx.t("start.claimActive", {
                    number: issueNumber,
                    holder: c.holderLabel,
                    sessionId: c.sessionId,
                    reason: liveness.reason ?? ctx.t("common.stillWorking"),
                  }),
                  tone: "warning" as const,
                };
              }
            }
            autoHandoverFromPrevBound = true;
          }

          if (
            !launch?.forceClaim &&
            !launch?.ignoreBlocked &&
            policy.checkBlockedDependencies &&
            policy.claimMode === "remote"
          ) {
            const blockers = await claimEngine.fetchOpenBlockers(
              parsed,
              issueNumber,
              { body: target.body },
            );
            if (blockers.length > 0) {
              const summary = blockers
                .map((b) => `#${b.number}${b.title ? ` ${b.title}` : ""}`)
                .join(ctx.t("common.listSeparator"));
              return {
                ok: false,
                message: ctx.t("start.blockedDependency", {
                  number: issueNumber,
                  summary,
                }),
                tone: "warning" as const,
              };
            }
          }

          const candidatePaths = parsePathsInput(launch?.paths);
          if (
            candidatePaths.length > 0 &&
            !launch?.forceClaim &&
            !launch?.allowOverlap
          ) {
            const overlap = await claimEngine.checkPathOverlap({
              repo: parsed,
              prefixes: candidatePaths,
              cwd,
              baseBranch: policy.overlapBaseBranch || undefined,
            });
            if (overlap.hasOverlap) {
              const sources = overlap.conflicts
                .map((c) => c.label)
                .join(ctx.t("common.semicolon"));
              return {
                ok: false,
                message: ctx.t("start.pathOverlap", {
                  number: issueNumber,
                  sources,
                }),
                tone: "warning" as const,
              };
            }
          }
        }

        // The claim lock alone does not catch a second start while
        // the first session is still working (e.g. claim not yet written or
        // released early); the live session list is the backstop.
        if (parsed && !launch?.forceClaim && !launch?.takeover && !launch?.fromTriage) {
          const active = findActiveIssueSession(parsed.slug, issueNumber);
          if (active) {
            return {
              ok: false,
              skipped: true,
              skipReason: "claim_conflict" as const,
              existingSessionId: active.id,
              message: ctx.t("start.activeSession", {
                number: issueNumber,
                sessionId: active.id,
                reason: active.reason ?? ctx.t("common.stillWorking"),
              }),
              tone: "warning" as const,
            };
          }
        }

        if (parsed && !launch?.forceClaim && !autoHandoverFromPrevBound) {
          const existingWork = await findExistingIssueWork(
            parsed,
            issueNumber,
            cwd,
            target.worktreeBranch,
          );
          if (existingWork) {
            return {
              ok: false,
              skipped: true,
              skipReason: "branch_or_pr_exists" as const,
              message: ctx.t("start.existingWork", {
                number: issueNumber,
                existingWork,
              }),
              tone: "warning" as const,
            };
          }
        }

        const teamMode =
          typeof launch?.teamMode === "boolean"
            ? launch.teamMode
            : ctx.config.defaultTeamMode;
        const useWorktree =
          typeof launch?.worktree === "boolean"
            ? launch.worktree
            : await resolveDefaultUseWorktree(cwd);
        const worktreeBranch =
          launch?.worktreeBranch?.trim() || `issue-${target.number}`;
        const permissionMode = isValidPermission(launch?.permissionMode)
          ? launch.permissionMode
          : ctx.config.defaultPermissionMode;
        const effectivePromptMode: PluginLaunchPromptMode =
          launch?.promptMode === "full" || launch?.promptMode === "minimal"
            ? launch.promptMode
            : ctx.config.promptMode;
        const effectiveDeliveryTarget: DeliveryTarget =
          launch?.deliveryTarget ?? policy.deliveryTarget;
        const promptLanguage = app.uiLanguage?.();
        const deliveryInstruction = buildDeliveryTargetPromptInstruction(
          effectiveDeliveryTarget,
          promptLanguage,
        );
        const cwdRepo = detectGithubRepoFromCwd(cwd);
        const cwdSlug = cwdRepo ? `${cwdRepo.owner}/${cwdRepo.repo}` : undefined;
        const includeRepoInMinimal = Boolean(
          parsed?.slug &&
            (!cwdSlug || cwdSlug.toLowerCase() !== parsed.slug.toLowerCase()),
        );
        const basePrompt = buildIssuePrompt(
          target,
          repoSlug,
          effectivePromptMode,
          includeRepoInMinimal,
          {
            ...(promptLanguage ? { language: promptLanguage } : {}),
            ...(!externalGate.trusted && externalGate.spec
              ? { trustedSpec: externalGate.spec }
              : { policy, ...(botLogins.length > 0 ? { botLogin: botLogins } : {}) }),
          },
        );
        const slashRegistry = ctx.tryService<StartSlashRegistry>("commands.slash");
        const projectStartPrompt =
          effectivePromptMode === "full"
            ? slashRegistry?.getStartPrompt?.(cwd)?.trim()
            : undefined;
        const combinedBase = projectStartPrompt
          ? `${projectStartPrompt}\n\n${basePrompt}`
          : basePrompt;
        const startSkill = await resolveStartSkill(slashRegistry, cwd);
        const startSkillBlock = startSkill.block;
        const prompt = [
          ...(startSkillBlock ? [startSkillBlock] : []),
          combinedBase,
          ...(deliveryInstruction ? [deliveryInstruction] : []),
          ...(launch?.extraPrompt?.trim() ? [launch.extraPrompt.trim()] : []),
        ].join("\n\n");

        const configuredDefaultSpec = parseModelSpec(ctx.config.defaultModel);
        const resolvedLaunchModel =
          launch?.model === null
            ? undefined
            : (launch?.model ?? configuredDefaultSpec.model);
        const resolvedLaunchThinking =
          launch?.thinkingLevel ??
          (launch?.model ? undefined : configuredDefaultSpec.thinkingLevel);

        const shouldAcquireOnStart =
          Boolean(parsed) &&
          (startClaimMode === "auto" ||
            (startClaimMode === "check-only" &&
              Boolean(launch?.forceClaim || autoHandoverFromPrevBound)));

        // Acquire the claim lock BEFORE creating/starting the model session so
        // lock contention never spawns a stray session or burns tokens.
        const provisionalSessionId = `pending-${crypto.randomUUID().slice(0, 8)}`;
        let provisionalOwnerToken: string | undefined;
        if (shouldAcquireOnStart && parsed) {
          const preClaimRes = await acquireLegacyClaim({
            repo: parsed,
            issueNumber,
            sessionId: provisionalSessionId,
            policy,
            // The session (and its worktree) does not exist yet: record only the
            // repo root; branch/worktree are bound once the session reports them.
            worktree: cwd,
            ...(launch?.paths ? { paths: launch.paths } : {}),
            ...(launch?.allowOverlap ? { allowOverlap: launch.allowOverlap } : {}),
            ...(launch?.ignoreBlocked ? { ignoreBlocked: launch.ignoreBlocked } : {}),
            ...(launch?.ignoreParent ? { ignoreParent: launch.ignoreParent } : {}),
            ignoreLabels: true,
            force: Boolean(launch?.forceClaim || autoHandoverFromPrevBound),
            ...(launch?.takeover ? { takeover: true } : {}),
            cwd,
          });
          if (!preClaimRes.ok) {
            const held =
              preClaimRes.code === "ALREADY_CLAIMED" || preClaimRes.code === "LEASE_EXPIRED";
            return {
              ok: false,
              ...(held ? { skipped: true, skipReason: "already_claimed" as const } : {}),
              message: ctx.t("start.claimFailed", { message: preClaimRes.message }),
              tone: "warning" as const,
            };
          }
          if (preClaimRes.takenOverFrom) {
            const prev = preClaimRes.takenOverFrom;
            app.notify({
              title: ctx.t("start.takeoverTitle"),
              message: ctx.t("start.takeoverMessage", {
                number: issueNumber,
                holder: prev.holderLabel,
                sessionId: prev.sessionId,
              }),
              tone: "warning",
            });
          }
          provisionalOwnerToken = preClaimRes.claim?.ownerToken;
        }

        let session: { readonly id: string; readonly cwd: string; readonly projectCwd?: string };
        try {
          const trimmedExtraPrompt = launch?.extraPrompt?.trim();
          session = await app.sessions.start({
            cwd,
            title: `#${target.number} ${target.title}`,
            prompt,
            display: {
              kind: "start-work",
              ...(startSkill.skill ? { skills: [startSkill.skill] } : {}),
              issues: [
                buildGithubIssueDisplay(target, repoSlug, {
                  ...(!externalGate.trusted && externalGate.spec
                    ? { trustedSpec: externalGate.spec }
                    : { policy, ...(botLogins.length > 0 ? { botLogin: botLogins } : {}) }),
                }),
              ],
              ...(trimmedExtraPrompt ? { extraPrompt: trimmedExtraPrompt } : {}),
            },
            ...(!resolvedLaunchModel
              ? {
                  routingContext: buildIssueRoutingContext(
                    target,
                    repoSlug,
                    launch?.extraPrompt,
                  ),
                }
              : {}),
            ...(resolvedLaunchModel ? { model: resolvedLaunchModel } : {}),
            ...(resolvedLaunchThinking
              ? { thinkingLevel: resolvedLaunchThinking }
              : {}),
            ...(permissionMode ? { permissionMode } : {}),
            teamMode,
            ...(launch?.rigor === "strict" ||
            target.labels.some((l) => {
              const norm = l.trim().toLowerCase();
              return norm === "风险:高" || norm === "risk:high";
            })
              ? { rigor: "strict" as const }
              : {}),
            ...(launch?.shape ? { shape: launch.shape } : {}),
            ...(launch?.operatorInitiated ? { operatorInitiated: true } : {}),
            rigorPredictionInput: {
              text: [target.title, target.body, prompt, launch?.extraPrompt]
                .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
                .join("\n\n"),
              ...(launch?.paths && launch.paths.length > 0 ? { files: launch.paths } : {}),
              ...(target.labels.length > 0 ? { labels: target.labels } : {}),
              source: "github-start" as const,
            },
            ...(useWorktree
              ? {
                  worktree: true,
                  worktreeBranch,
                }
              : {}),
            metadata: {
              ...buildSessionMetadataForIssues(
                [target],
                repoSlug,
                effectiveDeliveryTarget,
                { mode: "work", useIssueBoard: issueBoardActive() },
              ),
              ...(launch?.fromTriage ? { fromTriage: launch.fromTriage } : {}),
            },
          });
        } catch (err) {
          if (shouldAcquireOnStart && parsed) {
            await releaseLegacyClaim({
                repo: parsed,
                issueNumber,
                sessionId: provisionalSessionId,
                ...(provisionalOwnerToken ? { ownerToken: provisionalOwnerToken } : {}),
                policy,
                force: true,
                cwd,
              })
              .catch(() => {});
          }
          // Lead-model governance rejections stay structured.
          if (isLeadGovernanceRejection(err)) throw err;
          const reason = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            message: ctx.t("start.failed", { reason }),
            tone: "danger" as const,
          };
        }

        if (shouldAcquireOnStart && parsed) {
          const bindRes = await handoverLegacyClaim({
            repo: parsed,
            issueNumber,
            sessionId: session.id,
            policy,
            ...(provisionalOwnerToken ? { fromToken: provisionalOwnerToken } : {}),
            // Only trust the worktree the session is actually bound to. When the
            // agent has not created it yet, record the repo root without a branch;
            // the `session.updated` sync fills in path/branch later.
            ...resolveBoundSessionWorktree(
              app.sessions.get?.(session.id),
              session.cwd,
            ),
            ...(launch?.paths ? { paths: launch.paths } : {}),
            force: true,
            cwd,
          });
          if (!bindRes.ok) {
            await releaseLegacyClaim({
                repo: parsed,
                issueNumber,
                sessionId: provisionalSessionId,
                ...(provisionalOwnerToken ? { ownerToken: provisionalOwnerToken } : {}),
                policy,
                force: true,
                cwd,
              })
              .catch(() => {});
            await app.sessions.abort?.(session.id).catch(() => {});
            await app.sessions.archive?.(session.id).catch(() => {});
            return {
              ok: false,
              message: ctx.t("start.bindFailed", { message: bindRes.message }),
              tone: "warning" as const,
            };
          }
          if (policy.syncStatusLabels) {
            void claimEngine
              .syncIssueStatusLabel({
                repo: parsed,
                issueNumber,
                stage: "in_progress",
                policy,
              })
              .catch(() => {});
          }
        }

        await withRepoLock(parsed?.slug, async () => {
          const latestIssues = await loadIssues(parsed?.slug);
          const latestTarget = latestIssues.find((i) => i.number === issueNumber) ?? target;
          const prevSessionIds =
            latestTarget.sessionIds ??
            (latestTarget.sessionId ? [latestTarget.sessionId] : []);
          const nextSessionIds = prevSessionIds.includes(session.id)
            ? prevSessionIds
            : [...prevSessionIds, session.id];

          const updated = latestIssues.map((item) =>
            item.number === issueNumber
              ? {
                  ...item,
                  workStatus: "in_progress" as const,
                  sessionId: session.id,
                  sessionMode: "work" as const,
                  sessionIds: nextSessionIds,
                  workspaceCwd: session.cwd,
                  projectCwd: session.projectCwd ?? cwd,
                  ...(resolvedLaunchModel
                    ? { selectedModel: resolvedLaunchModel }
                    : { selectedModel: undefined }),
                  ...(resolvedLaunchThinking
                    ? { thinkingLevel: resolvedLaunchThinking }
                    : { thinkingLevel: undefined }),
                  teamMode,
                  useWorktree,
                  ...(useWorktree ? { worktreeBranch } : { worktreeBranch: undefined }),
                  ...(permissionMode
                    ? { permissionMode }
                    : { permissionMode: undefined }),
                  deliveryTarget: effectiveDeliveryTarget,
                }
              : item,
          );
          await saveIssues(updated, parsed?.slug);
        });

        if (!launch?.silentNotify) {
          app.notify({
            title: ctx.t("start.notifyTitle"),
            message: `#${target.number} ${target.title}`,
            tone: "success",
            navigate: { kind: "session", sessionId: session.id, cwd },
            channelText: ctx.t("start.notifyChannel", {
              number: target.number,
              title: target.title,
              repo: repoSlug,
              url: target.url,
            }),
            externalOnly: true,
          });
        }

        return {
          ok: true,
          // Top-level session id: the automation action contract (AutomationCommandActionResult).
          sessionId: session.id,
          message: ctx.t("start.started", { number: target.number }),
          tone: "success" as const,
          navigate: {
            kind: "session" as const,
            sessionId: session.id,
            cwd: session.projectCwd ?? cwd,
          },
          data: {
            issueNumber: target.number,
            sessionId: session.id,
            deliveryTarget: effectiveDeliveryTarget,
          },
        };
      };

      const triageIssue = async (
        issueNumber: number,
        workspaceOverride?: string,
        launch?: {
          readonly modelRaw?: string;
          readonly model?: { readonly provider: string; readonly id: string } | null;
          readonly thinkingLevel?: string;
          readonly teamMode?: boolean;
          readonly rigor?: "strict";
          readonly shape?: TeamShape;
          readonly permissionMode?: string;
          readonly extraPrompt?: string;
          readonly promptFile?: string;
          readonly marker?: string;
          readonly askStart?: boolean;
          readonly askTimeoutSeconds?: number;
        },
      ) => {
        if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
          return {
            ok: false,
            message: ctx.t("common.invalidIssueNumberValue", { value: String(issueNumber) }),
            tone: "danger" as const,
          };
        }

        const parsed = resolveRepoForCwd(workspaceOverride);
        const repoSlug = parsed?.slug ?? (ctx.config.repo.trim() || "GitHub");
        const issues = await loadIssues(parsed?.slug);
        let target = issues.find((i) => i.number === issueNumber);
        if (!target) {
          const detailRes = await syncIssueDetail(issueNumber, workspaceOverride);
          if (detailRes.ok && detailRes.issue) {
            target = detailRes.issue;
          }
        }
        if (!target) {
          return {
            ok: false,
            message: ctx.t("common.issueNotFound", { number: issueNumber }),
            tone: "danger" as const,
          };
        }

        const resolvedCwd = await resolveIssueWorkspaceCwd(
          parsed,
          workspaceOverride,
          target.projectCwd,
        );
        if ("error" in resolvedCwd) {
          return { ok: false, message: resolvedCwd.error, tone: "warning" as const };
        }
        const { cwd } = resolvedCwd;

        const marker =
          typeof launch?.marker === "string" && launch.marker.trim()
            ? launch.marker.trim()
            : DEFAULT_TRIAGE_MARKER;
        const askStart = launch?.askStart !== false;
        const rawTimeout = launch?.askTimeoutSeconds;
        let askTimeoutSeconds = DEFAULT_TRIAGE_ASK_TIMEOUT_SECONDS;
        if (rawTimeout !== undefined) {
          if (
            typeof rawTimeout !== "number" ||
            !Number.isInteger(rawTimeout) ||
            rawTimeout < 10 ||
            rawTimeout > 3600
          ) {
            return {
              ok: false,
              message: ctx.t("triage.invalidTimeout"),
              tone: "danger" as const,
            };
          }
          askTimeoutSeconds = rawTimeout;
        }

        let basePrompt: string;
        if (typeof launch?.promptFile === "string" && launch.promptFile.trim()) {
          const resolvedFile = resolveTriagePromptFilePath(cwd, launch.promptFile, ctx.t);
          if (!resolvedFile.ok) {
            return {
              ok: false,
              message: resolvedFile.message,
              tone: "danger" as const,
            };
          }
          let fileContent: string;
          try {
            fileContent = fs.readFileSync(resolvedFile.path, "utf8").trim();
          } catch (err) {
            return {
              ok: false,
              message: ctx.t("triage.readFileFailed", {
                error: err instanceof Error ? err.message : String(err),
              }),
              tone: "danger" as const,
            };
          }
          basePrompt = renderTriagePromptTemplate(fileContent, {
            number: target.number,
            title: target.title,
            url: target.url,
            marker,
          });
        } else {
          basePrompt = buildDefaultTriagePrompt(target, marker, app.uiLanguage?.());
        }

        const explicitModelSpec = launch?.modelRaw?.trim()
          ? parseModelSpec(launch.modelRaw)
          : undefined;
        const configuredDefaultSpec = parseModelSpec(ctx.config.defaultModel);
        const resolvedLaunchModel =
          launch?.model === null
            ? undefined
            : (explicitModelSpec?.model ??
              launch?.model ??
              configuredDefaultSpec.model);
        const resolvedLaunchThinking =
          explicitModelSpec?.thinkingLevel ??
          launch?.thinkingLevel ??
          (explicitModelSpec?.model || launch?.model
            ? undefined
            : configuredDefaultSpec.thinkingLevel);

        const teamMode =
          typeof launch?.teamMode === "boolean" ? launch.teamMode : undefined;
        const rigor = launch?.rigor === "strict" ? ("strict" as const) : undefined;
        const shape = launch?.shape;
        const permissionMode = isValidPermission(launch?.permissionMode)
          ? launch.permissionMode
          : ctx.config.defaultPermissionMode;

        const formattedModelSpec = resolvedLaunchModel
          ? `${resolvedLaunchModel.provider}/${resolvedLaunchModel.id}${
              resolvedLaunchThinking ? `:${resolvedLaunchThinking}` : ""
            }`
          : undefined;

        const promptParts: string[] = [basePrompt];
        if (launch?.extraPrompt?.trim()) {
          promptParts.push(launch.extraPrompt.trim());
        }
        if (askStart) {
          const startCmd = buildTriageStartCommand(target.number, {
            // The triage session's shell injects the root session ID so start can upgrade the triage lock to a work lock in place
            fromTriage: '"$MIRA_SESSION_ID"',
            ...(formattedModelSpec ? { modelSpec: formattedModelSpec } : {}),
            ...(teamMode !== undefined ? { teamMode } : {}),
            ...(rigor ? { rigor } : {}),
            ...(shape ? { shape } : {}),
          });
          promptParts.push(
            buildTriageAskStartInstruction(
              target,
              askTimeoutSeconds,
              startCmd,
              app.uiLanguage?.(),
            ),
          );
        }
        // Claim the triage lock before triage: the first session to acquire it handles the issue; others skip and write nothing to the Issue
        const policy = parsed ? await getEffectivePolicy(parsed.slug) : undefined;
        const claimTriage = Boolean(parsed && policy && policy.claimMode !== "off");
        const provisionalSessionId = `pending-${crypto.randomUUID().slice(0, 8)}`;
        let provisionalOwnerToken: string | undefined;
        if (claimTriage && parsed && policy) {
          const preClaimRes = await acquireLegacyClaim({
            repo: parsed,
            issueNumber,
            sessionId: provisionalSessionId,
            policy,
            kind: "triage",
            worktree: cwd,
            cwd,
          });
          if (!preClaimRes.ok) {
            const held =
              preClaimRes.code === "ALREADY_CLAIMED" || preClaimRes.code === "LEASE_EXPIRED";
            return {
              ok: false,
              ...(held ? { skipped: true, skipReason: "already_claimed" as const } : {}),
              message: ctx.t("triage.claimFailed", { message: preClaimRes.message }),
              tone: "warning" as const,
            };
          }
          provisionalOwnerToken = preClaimRes.claim?.ownerToken;
        }
        const releaseProvisional = async () => {
          if (!claimTriage || !parsed || !policy) return;
          await releaseLegacyClaim({
              repo: parsed,
              issueNumber,
              sessionId: provisionalSessionId,
              ...(provisionalOwnerToken ? { ownerToken: provisionalOwnerToken } : {}),
              policy,
              force: true,
              cwd,
            })
            .catch(() => {});
        };

        const prompt = promptParts.join("\n\n");

        let session: {
          readonly id: string;
          readonly cwd: string;
          readonly projectCwd?: string;
        };
        try {
          session = await app.sessions.start({
            cwd,
            title: ctx.t("triage.sessionTitle", {
              number: target.number,
              title: target.title,
            }),
            prompt,
            ...(resolvedLaunchModel ? { model: resolvedLaunchModel } : {}),
            ...(resolvedLaunchThinking
              ? { thinkingLevel: resolvedLaunchThinking }
              : {}),
            ...(permissionMode ? { permissionMode } : {}),
            ...(teamMode !== undefined ? { teamMode } : {}),
            ...(rigor ? { rigor } : {}),
            ...(shape ? { shape } : {}),
            worktree: false,
            metadata: buildSessionMetadataForIssues([target], repoSlug, undefined, {
              mode: "triage",
              unattended: false,
              useIssueBoard: issueBoardActive(),
            }),
          });
        } catch (err) {
          await releaseProvisional();
          // Lead-model governance rejections stay structured.
          if (isLeadGovernanceRejection(err)) throw err;
          const reason = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            message: ctx.t("triage.startFailed", { reason }),
            tone: "danger" as const,
          };
        }

        if (claimTriage && parsed && policy) {
          const bindRes = await handoverLegacyClaim({
            repo: parsed,
            issueNumber,
            sessionId: session.id,
            policy,
            ...(provisionalOwnerToken ? { fromToken: provisionalOwnerToken } : {}),
            worktree: session.cwd,
            kind: "triage",
            force: true,
            cwd,
          });
          if (!bindRes.ok) {
            await releaseProvisional();
            await app.sessions.abort?.(session.id).catch(() => {});
            await app.sessions.archive?.(session.id).catch(() => {});
            return {
              ok: false,
              message: ctx.t("triage.bindFailed", { message: bindRes.message }),
              tone: "warning" as const,
            };
          }
        }

        lastSessionStatus.set(session.id, "running");

        await withRepoLock(parsed?.slug, async () => {
          const latestIssues = await loadIssues(parsed?.slug);
          const latestTarget =
            latestIssues.find((i) => i.number === issueNumber) ?? target;
          const prevSessionIds =
            latestTarget.sessionIds ??
            (latestTarget.sessionId ? [latestTarget.sessionId] : []);
          const nextSessionIds = prevSessionIds.includes(session.id)
            ? prevSessionIds
            : [...prevSessionIds, session.id];

          const updated = latestIssues.map((item) =>
            item.number === issueNumber
              ? {
                  ...item,
                  sessionId: session.id,
                  sessionMode: "triage" as const,
                  sessionIds: nextSessionIds,
                  workspaceCwd: session.cwd,
                  projectCwd: session.projectCwd ?? cwd,
                }
              : item,
          );
          await saveIssues(updated, parsed?.slug);
        });

        return {
          ok: true,
          sessionId: session.id,
          message: ctx.t("triage.started", { number: target.number }),
          tone: "success" as const,
          navigate: {
            kind: "session" as const,
            sessionId: session.id,
            cwd: session.projectCwd ?? cwd,
          },
          data: {
            issueNumber: target.number,
            sessionId: session.id,
            mode: "triage" as const,
          },
        };
      };

      /**
       * Delivers a reporter's reply to the session that triaged the issue before. Returns
       * `fallback` when a new session has to be started instead. Throws when delivery fails,
       * so that an automation keeps the reply for its next run.
       */
      const continueTriageSession = async (
        issueNumber: number,
        workspaceOverride: string | undefined,
        replyCommentId: string,
        marker: string | undefined,
      ): Promise<
        | { readonly result: Readonly<Record<string, unknown>> }
        | { readonly fallback: string; readonly previousSessionId?: string }
      > => {
        const parsed = resolveRepoForCwd(workspaceOverride);
        const target = parsed
          ? (await loadIssues(parsed.slug)).find((i) => i.number === issueNumber)
          : undefined;
        const { deliver } = app.sessions;
        if (!parsed || !target || !deliver) {
          return { fallback: ctx.t("triage.continue.noOriginal") };
        }
        const boundIds = target.sessionIds ?? (target.sessionId ? [target.sessionId] : []);
        const session = boundIds
          .map((id) => app.sessions.get?.(id))
          .findLast(
            (snap) =>
              snap &&
              snap.status !== "disposed" &&
              snap.metadata?.mode === "triage" &&
              !snap.metadata.externalReview,
          );
        if (!session) {
          const previousSessionId = boundIds.at(-1);
          return {
            fallback: ctx.t("triage.continue.gone"),
            ...(previousSessionId ? { previousSessionId } : {}),
          };
        }
        const sessionId = session.id;
        const wasArchived = session.archived === true;
        const previousReplyId = session.metadata?.triageReplyId;
        const succeeded = (message: string) => ({
          result: {
            ok: true,
            sessionId,
            message,
            tone: "success",
            navigate: {
              kind: "session",
              sessionId,
              cwd: session.projectCwd ?? session.cwd,
            },
            data: { issueNumber, sessionId, mode: "triage", continued: true },
          },
        });
        const skipped = (skipReason: "overlap" | "already_claimed", message: string) => ({
          result: { ok: false, skipped: true, skipReason, message, tone: "warning" },
        });
        if (previousReplyId === replyCommentId) {
          return succeeded(ctx.t("triage.continue.alreadyDelivered", { number: issueNumber }));
        }
        if (continuingTriageSessions.has(sessionId) || isTriageSessionBusy(session)) {
          return skipped("overlap", ctx.t("triage.continue.busy", { number: issueNumber }));
        }

        continuingTriageSessions.add(sessionId);
        try {
          const usage = await app.sessions.getContextUsage?.(sessionId);
          if (
            usage &&
            usage.usedTokens >= usage.windowTokens * TRIAGE_CONTINUE_MAX_CONTEXT_RATIO
          ) {
            return { fallback: ctx.t("triage.continue.lowContext"), previousSessionId: sessionId };
          }

          const policy = await getEffectivePolicy(parsed.slug);
          const cwd = session.projectCwd ?? session.cwd;
          let ownerToken: string | undefined;
          if (policy.claimMode !== "off") {
            const claimed = await acquireLegacyClaim({
              repo: parsed,
              issueNumber,
              sessionId,
              policy,
              kind: "triage",
              worktree: session.cwd,
              cwd,
            });
            if (!claimed.ok || !claimed.claim || claimKindOf(claimed.claim) === "work") {
              return skipped(
                "already_claimed",
                ctx.t("triage.continue.claimFailed", { message: claimed.message }),
              );
            }
            ownerToken = claimed.claim.ownerToken;
            if (isClaimLeaseExpired(claimed.claim)) {
              await renewLegacyClaim({ repo: parsed, issueNumber, sessionId, policy, cwd });
            }
          }
          const releaseClaim = async () => {
            if (!ownerToken) return;
            await releaseLegacyClaim({
              repo: parsed,
              issueNumber,
              sessionId,
              ownerToken,
              policy,
              cwd,
            }).catch(() => {});
          };
          const setBinding = (bound: boolean) =>
            withRepoLock(parsed.slug, async () => {
              const latest = await loadIssues(parsed.slug);
              await saveIssues(
                latest.map((item) => {
                  if (item.number !== issueNumber) return item;
                  if (bound) return { ...item, sessionId, sessionMode: "triage" as const };
                  const { sessionId: _sid, sessionMode: _mode, ...rest } = item;
                  return rest;
                }),
                parsed.slug,
              );
            });

          if (wasArchived) {
            try {
              await app.sessions.unarchive?.(sessionId);
            } catch {
              await releaseClaim();
              return { fallback: ctx.t("triage.continue.cannotRestore"), previousSessionId: sessionId };
            }
          }
          try {
            // Bind and record the reply before the turn starts: a crash must not deliver it twice,
            // and a turn that ends quickly must find its binding to clean up.
            await setBinding(true);
            await app.sessions.updateMetadata?.(sessionId, { triageReplyId: replyCommentId });
            await deliver(
              sessionId,
              buildTriageReplyPrompt(target, replyCommentId, marker, app.uiLanguage?.()),
            );
          } catch (err) {
            await app.sessions
              .updateMetadata?.(sessionId, { triageReplyId: previousReplyId })
              .catch(() => {});
            await setBinding(false).catch(() => {});
            await releaseClaim();
            if (wasArchived) await app.sessions.archive?.(sessionId).catch(() => {});
            if (err instanceof Error && "code" in err && err.code === "SESSION_BUSY") {
              return skipped("overlap", ctx.t("triage.continue.busy", { number: issueNumber }));
            }
            throw err;
          }
          return succeeded(ctx.t("triage.continue.resumed", { number: issueNumber }));
        } finally {
          continuingTriageSessions.delete(sessionId);
        }
      };

      /** Records on a newly started session why the original one was not continued. */
      const recordTriageFallback = async (
        result: unknown,
        replyCommentId: string,
        fallback:
          | { readonly fallback: string; readonly previousSessionId?: string }
          | undefined,
      ): Promise<unknown> => {
        const started = result as {
          readonly ok?: boolean;
          readonly sessionId?: string;
          readonly message?: string;
        } | null;
        if (!fallback || !started?.ok || !started.sessionId) return result;
        await app.sessions
          .updateMetadata?.(started.sessionId, {
            triageReplyId: replyCommentId,
            triageFallback: {
              reason: fallback.fallback,
              ...(fallback.previousSessionId
                ? { previousSessionId: fallback.previousSessionId }
                : {}),
            },
          })
          .catch(() => {});
        return {
          ...started,
          message: ctx.t("triage.continue.fallback", {
            message: started.message ?? "",
            reason: fallback.fallback,
          }),
        };
      };

      const startAutoWork = async (
        workspaceOverride?: string,
        launch?: {
          readonly model?: { readonly provider: string; readonly id: string } | null;
          readonly thinkingLevel?: string;
          readonly teamMode?: boolean;
          readonly rigor?: "strict";
          readonly shape?: TeamShape;
          readonly worktree?: boolean;
          readonly worktreeBranch?: string;
          readonly permissionMode?: string;
          readonly promptMode?: PluginLaunchPromptMode;
          readonly deliveryTarget?: DeliveryTarget;
          readonly extraPrompt?: string;
          /** Desktop launch payload marker; CLI never sets it. */
          readonly operatorInitiated?: boolean;
        },
      ) => {
        const parsed = resolveRepoForCwd(workspaceOverride);
        const repoSlug = parsed?.slug ?? (ctx.config.repo.trim() || "GitHub");
        const issues = parsed ? await loadIssues(parsed.slug) : [];
        const candidateIssues = issues.filter(
          (i) => classifyIssueReadiness(i, undefined, ctx.t).readiness === "ready",
        );
        const autoPolicy = await getEffectivePolicy(parsed?.slug);
        // Claim before work: never offer issues whose shared lease is held.
        const heldClaims =
          parsed && candidateIssues.length > 0 && autoPolicy.claimMode !== "off"
            ? await claimEngine.listClaims(parsed, autoPolicy, { fresh: true })
            : null;
        const unclaimedIssues = heldClaims?.ok
          ? candidateIssues.filter((i) => !heldClaims.claims.has(i.number))
          : candidateIssues;
        const parentFilter = await excludeParentIssues(
          parsed,
          autoPolicy,
          unclaimedIssues,
        );
        const commentFilter = await excludeMissingComment(
          parsed,
          autoPolicy,
          parentFilter.kept,
          workspaceOverride,
        );
        const readyIssues = commentFilter.kept;
        if (commentFilter.skipped.length > 0 && readyIssues.length === 0) {
          return {
            ok: false,
            skipped: true,
            skipReason: "missing_required_comment" as const,
            message: ctx.t("autoStart.skippedMissingComment", {
              reasons: commentFilter.skipped.join(ctx.t("common.semicolon")),
            }),
            tone: "warning" as const,
          };
        }
        if (unclaimedIssues.length > 0 && readyIssues.length === 0) {
          return {
            ok: false,
            skipped: true,
            skipReason: "parent_issue" as const,
            message: ctx.t("autoStart.skippedParents", {
              reasons: parentFilter.skipped.join(ctx.t("common.semicolon")),
            }),
            tone: "warning" as const,
          };
        }
        if (candidateIssues.length > 0 && readyIssues.length === 0) {
          return {
            ok: false,
            skipped: true,
            skipReason: "already_claimed" as const,
            message: ctx.t("autoStart.skippedClaimed", {
              count: candidateIssues.length,
            }),
            tone: "warning" as const,
          };
        }

        const resolvedCwd = await resolveIssueWorkspaceCwd(parsed, workspaceOverride);
        if ("error" in resolvedCwd) {
          return { ok: false, message: resolvedCwd.error, tone: "warning" as const };
        }
        const { cwd } = resolvedCwd;

        const teamMode =
          typeof launch?.teamMode === "boolean"
            ? launch.teamMode
            : ctx.config.defaultTeamMode;
        const useWorktree =
          typeof launch?.worktree === "boolean"
            ? launch.worktree
            : await resolveDefaultUseWorktree(cwd);
        const worktreeBranch = launch?.worktreeBranch?.trim() || undefined;
        const permissionMode = isValidPermission(launch?.permissionMode)
          ? launch.permissionMode
          : ctx.config.defaultPermissionMode;
        const effectivePromptMode: PluginLaunchPromptMode =
          launch?.promptMode === "full" || launch?.promptMode === "minimal"
            ? launch.promptMode
            : ctx.config.promptMode;
        const claimInstruction =
          autoPolicy.claimMode === "off"
            ? undefined
            : ctx.t("autoStart.claimInstruction", {
                tool: resolveClaimToolName(),
              });
        const effectiveDeliveryTarget: DeliveryTarget =
          launch?.deliveryTarget ?? autoPolicy.deliveryTarget;
        const promptLanguage = app.uiLanguage?.();
        const deliveryInstruction = buildDeliveryTargetPromptInstruction(
          effectiveDeliveryTarget,
          promptLanguage,
        );

        const basePrompt = buildAutoStartPrompt(
          ctx.config.autoStartPrompt,
          readyIssues,
          repoSlug,
          effectivePromptMode,
          promptLanguage,
        );
        const startSkill = await resolveStartSkill(
          ctx.tryService<StartSlashRegistry>("commands.slash"),
          cwd,
        );
        const startSkillBlock = startSkill.block;
        const prompt = [
          ...(startSkillBlock ? [startSkillBlock] : []),
          basePrompt,
          ...(claimInstruction ? [claimInstruction] : []),
          ...(deliveryInstruction ? [deliveryInstruction] : []),
          ...(launch?.extraPrompt?.trim() ? [launch.extraPrompt.trim()] : []),
        ].join("\n\n");

        const configuredDefaultSpec = parseModelSpec(ctx.config.defaultModel);
        const resolvedLaunchModel =
          launch?.model === null
            ? undefined
            : (launch?.model ?? configuredDefaultSpec.model);
        const resolvedLaunchThinking =
          launch?.thinkingLevel ??
          (launch?.model ? undefined : configuredDefaultSpec.thinkingLevel);

        let session: { readonly id: string; readonly cwd: string; readonly projectCwd?: string };
        try {
          const trimmedExtraPrompt = launch?.extraPrompt?.trim();
          session = await app.sessions.start({
            cwd,
            title: ctx.t("autoStart.titleWithRepo", {
              slug: parsed?.repo ?? repoSlug,
            }),
            prompt,
            display: {
              kind: "start-work",
              ...(startSkill.skill ? { skills: [startSkill.skill] } : {}),
              issues: readyIssues.slice(0, 20).map((item) => buildGithubIssueDisplay(item, repoSlug)),
              ...(trimmedExtraPrompt ? { extraPrompt: trimmedExtraPrompt } : {}),
            },
            ...(!resolvedLaunchModel
              ? {
                  routingContext: buildAutoStartRoutingContext(
                    readyIssues,
                    repoSlug,
                    resolveAutoStartInstruction(
                      ctx.config.autoStartPrompt,
                      promptLanguage,
                    ),
                    launch?.extraPrompt,
                  ),
                }
              : {}),
            ...(resolvedLaunchModel ? { model: resolvedLaunchModel } : {}),
            ...(resolvedLaunchThinking
              ? { thinkingLevel: resolvedLaunchThinking }
              : {}),
            ...(permissionMode ? { permissionMode } : {}),
            teamMode,
            ...(launch?.rigor === "strict" ? { rigor: "strict" as const } : {}),
            ...(launch?.shape ? { shape: launch.shape } : {}),
            ...(launch?.operatorInitiated ? { operatorInitiated: true } : {}),
            rigorPredictionInput: {
              text: [
                prompt,
                launch?.extraPrompt,
                ...readyIssues.slice(0, 10).map((i) => `${i.title}\n${i.body ?? ""}`),
              ]
                .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
                .join("\n\n"),
              ...(readyIssues.some((i) => i.labels.length > 0)
                ? {
                    labels: Array.from(
                      new Set(readyIssues.slice(0, 10).flatMap((i) => i.labels)),
                    ),
                  }
                : {}),
              source: "github-auto-start" as const,
            },
            ...(useWorktree
              ? {
                  worktree: true,
                  ...(worktreeBranch ? { worktreeBranch } : {}),
                }
              : {}),
            metadata: {
              source: {
                pluginId: "github-issues",
                pageId: GITHUB_ISSUES_PAGE_ID,
                itemId: "auto",
                kind: "github-auto-start",
                repo: repoSlug,
                label: ctx.t("autoStart.title"),
                title: parsed
                  ? ctx.t("autoStart.titleWithRepo", { slug: parsed.slug })
                  : ctx.t("autoStart.title"),
              },
              deliveryTarget: effectiveDeliveryTarget,
            },
          });
        } catch (err) {
          // Lead-model governance rejections stay structured.
          if (isLeadGovernanceRejection(err)) throw err;
          const reason = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            message: ctx.t("autoStart.failed", { reason }),
            tone: "danger" as const,
          };
        }

        app.notify({
          title: ctx.t("autoStart.notifyTitle"),
          message: ctx.t("autoStart.notifyMessage", {
            repo: repoSlug,
            count: readyIssues.length,
          }),
          tone: "success",
          navigate: { kind: "session", sessionId: session.id, cwd },
          channelText: ctx.t("autoStart.notifyChannel", {
            repo: repoSlug,
            count: readyIssues.length,
          }),
          externalOnly: true,
        });

        return {
          ok: true,
          message:
            parentFilter.skipped.length > 0
              ? ctx.t("autoStart.startedWithExcluded", {
                  reasons: parentFilter.skipped.join(ctx.t("common.semicolon")),
                })
              : ctx.t("autoStart.started"),
          tone: "success" as const,
          navigate: {
            kind: "session" as const,
            sessionId: session.id,
            cwd: session.projectCwd ?? cwd,
          },
          data: {
            mode: "auto",
            repo: repoSlug,
            readyCount: readyIssues.length,
            sessionId: session.id,
            deliveryTarget: effectiveDeliveryTarget,
          },
        };
      };

      const startBatchWorkOnIssues = async (
        issueNumbersInput: readonly number[],
        workspaceOverride?: string,
        launch?: {
          readonly mode?: "team-session" | "per-issue";
          readonly limit?: number;
          readonly label?: string;
          readonly model?: { readonly provider: string; readonly id: string } | null;
          readonly thinkingLevel?: string;
          readonly teamMode?: boolean;
          readonly rigor?: "strict";
          readonly shape?: TeamShape;
          readonly worktree?: boolean;
          readonly worktreeBranch?: string;
          readonly permissionMode?: string;
          readonly promptMode?: PluginLaunchPromptMode;
          readonly deliveryTarget?: DeliveryTarget;
          readonly extraPrompt?: string;
          /** Desktop launch payload marker; CLI never sets it. */
          readonly operatorInitiated?: boolean;
        },
      ) => {
        const parsed = resolveRepoForCwd(workspaceOverride);
        const repoSlug = parsed?.slug ?? (ctx.config.repo.trim() || "GitHub");
        const issues = await loadIssues(parsed?.slug);
        const mode: "team-session" | "per-issue" =
          launch?.mode === "per-issue" ? "per-issue" : "team-session";

        let targetIssues: SyncedGithubIssue[];
        if (issueNumbersInput.length > 0) {
          const byNum = new Map(issues.map((i) => [i.number, i]));
          const found: SyncedGithubIssue[] = [];
          const missing: number[] = [];
          for (const num of issueNumbersInput) {
            const match = byNum.get(num);
            if (match) {
              found.push(match);
            } else {
              missing.push(num);
            }
          }
          if (found.length === 0) {
            return {
              ok: false,
              message: ctx.t("batch.missingIssues", {
                numbers: missing.map((n) => `#${n}`).join(ctx.t("common.listSeparator")),
              }),
              tone: "danger" as const,
            };
          }
          targetIssues = found;
        } else {
          const labelFilter = launch?.label?.trim().toLowerCase();
          const readyCandidates = issues.filter((issue) => {
            if (classifyIssueReadiness(issue, undefined, ctx.t).readiness !== "ready") return false;
            if (
              labelFilter &&
              !issue.labels.some((l) => l.toLowerCase() === labelFilter)
            ) {
              return false;
            }
            return true;
          });
          const autoPickPolicy = await getEffectivePolicy(parsed?.slug);
          const parentFilter = await excludeParentIssues(
            parsed,
            autoPickPolicy,
            readyCandidates,
          );
          const commentFilter = await excludeMissingComment(
            parsed,
            autoPickPolicy,
            parentFilter.kept,
            workspaceOverride,
          );
          const pickable = commentFilter.kept;
          const limit =
            typeof launch?.limit === "number" &&
            Number.isInteger(launch.limit) &&
            launch.limit > 0
              ? launch.limit
              : pickable.length;
          targetIssues = pickable.slice(0, limit);
          if (targetIssues.length === 0 && commentFilter.skipped.length > 0) {
            return {
              ok: false,
              skipped: true,
              skipReason: "missing_required_comment" as const,
              message: ctx.t("batch.skippedMissingComment", {
                reasons: commentFilter.skipped.join(ctx.t("common.semicolon")),
              }),
              tone: "warning" as const,
            };
          }
          if (targetIssues.length === 0 && parentFilter.skipped.length > 0) {
            return {
              ok: false,
              skipped: true,
              skipReason: "parent_issue" as const,
              message: ctx.t("batch.skippedParents", {
                reasons: parentFilter.skipped.join(ctx.t("common.semicolon")),
              }),
              tone: "warning" as const,
            };
          }
          if (targetIssues.length === 0) {
            return {
              ok: false,
              message: labelFilter
                ? ctx.t("batch.noReadyWithLabel", { label: launch?.label ?? "" })
                : ctx.t("batch.noReady"),
              tone: "warning" as const,
            };
          }
        }

        if (mode === "per-issue") {
          const started: Array<{ readonly issueNumber: number; readonly sessionId: string; readonly cwd?: string }> = [];
          const failed: Array<{
            readonly issueNumber: number;
            readonly message: string;
            readonly skipReason?: IssueStartSkipReason;
          }> = [];

          for (const item of targetIssues) {
            const res = await startWorkOnIssue(item.number, workspaceOverride, {
              model: launch?.model,
              thinkingLevel: launch?.thinkingLevel,
              teamMode: launch?.teamMode,
              rigor: launch?.rigor,
              shape: launch?.shape,
              worktree: launch?.worktree,
              permissionMode: launch?.permissionMode,
              promptMode: launch?.promptMode,
              deliveryTarget: launch?.deliveryTarget,
              extraPrompt: launch?.extraPrompt,
              silentNotify: true,
            });
            if (res.ok && res.data?.sessionId) {
              started.push({
                issueNumber: item.number,
                sessionId: res.data.sessionId,
                cwd: res.navigate?.kind === "session" ? res.navigate.cwd : undefined,
              });
            } else {
              failed.push({
                issueNumber: item.number,
                message: res.message,
                ...("skipReason" in res && res.skipReason
                  ? { skipReason: res.skipReason }
                  : {}),
              });
            }
          }

          if (started.length === 0) {
            const firstSkipReason = failed[0]?.skipReason;
            const allSkipped =
              firstSkipReason !== undefined && failed.every((f) => f.skipReason);
            return {
              ok: false,
              ...(allSkipped
                ? { skipped: true, skipReason: firstSkipReason }
                : {}),
              message: allSkipped
                ? ctx.t("batch.perIssueAllSkipped", {
                    message: failed[0]?.message ?? ctx.t("common.unknownError"),
                  })
                : ctx.t("batch.perIssueAllFailed", {
                    message: failed[0]?.message ?? ctx.t("common.unknownError"),
                  }),
              tone: allSkipped ? ("warning" as const) : ("danger" as const),
              data: { mode, started, failed },
            };
          }

          const startedNums = started
            .map((s) => `#${s.issueNumber}`)
            .join(ctx.t("common.listSeparator"));
          app.notify({
            title: ctx.t("batch.notifyTitle"),
            message: ctx.t("batch.notifyMessage", {
              count: started.length,
              numbers: startedNums,
            }),
            tone: "success",
            channelText: ctx.t("batch.notifyChannel", {
              count: started.length,
              numbers: startedNums,
              repo: repoSlug,
            }),
            externalOnly: true,
          });

          const first = started[0]!;
          const summaryMsg =
            failed.length > 0
              ? ctx.t("batch.perIssueSummaryWithFailed", {
                  started: started.length,
                  numbers: startedNums,
                  failed: failed.length,
                })
              : ctx.t("batch.perIssueSummary", {
                  started: started.length,
                  numbers: startedNums,
                });

          return {
            ok: true,
            message: summaryMsg,
            tone: failed.length > 0 ? ("warning" as const) : ("success" as const),
            navigate: {
              kind: "session" as const,
              sessionId: first.sessionId,
              ...(first.cwd ? { cwd: first.cwd } : {}),
            },
            data: { mode, started, failed },
          };
        }

        // mode === "team-session": single lead/team session coordinating all selected issues
        const resolvedCwd = await resolveIssueWorkspaceCwd(
          parsed,
          workspaceOverride,
          targetIssues[0]?.projectCwd,
        );
        if ("error" in resolvedCwd) {
          return { ok: false, message: resolvedCwd.error, tone: "warning" as const };
        }
        const { cwd } = resolvedCwd;

        const teamMode =
          typeof launch?.teamMode === "boolean" ? launch.teamMode : true;
        const useWorktree =
          typeof launch?.worktree === "boolean"
            ? launch.worktree
            : await resolveDefaultUseWorktree(cwd);
        const worktreeBranch = launch?.worktreeBranch?.trim() || undefined;
        const permissionMode = isValidPermission(launch?.permissionMode)
          ? launch.permissionMode
          : ctx.config.defaultPermissionMode;
        const effectivePromptMode: PluginLaunchPromptMode =
          launch?.promptMode === "full" || launch?.promptMode === "minimal"
            ? launch.promptMode
            : ctx.config.promptMode;

        const batchPolicy = await getEffectivePolicy(parsed?.slug);
        const batchCommentFilter = await excludeMissingComment(parsed, batchPolicy, targetIssues, cwd);
        if (batchCommentFilter.skipped.length > 0) {
          return {
            ok: false,
            skipped: true,
            skipReason: "missing_required_comment" as const,
            message: ctx.t("batch.teamSkippedMissingComment", {
              reasons: batchCommentFilter.skipped.join(ctx.t("common.semicolon")),
            }),
            tone: "warning" as const,
          };
        }
        const effectiveDeliveryTarget: DeliveryTarget =
          launch?.deliveryTarget ?? batchPolicy.deliveryTarget;
        const promptLanguage = app.uiLanguage?.();
        const deliveryInstruction = buildDeliveryTargetPromptInstruction(
          effectiveDeliveryTarget,
          promptLanguage,
        );
        const cwdRepo = detectGithubRepoFromCwd(cwd);
        const cwdSlug = cwdRepo ? `${cwdRepo.owner}/${cwdRepo.repo}` : undefined;
        const includeRepoInMinimal = Boolean(
          parsed?.slug &&
            (!cwdSlug || cwdSlug.toLowerCase() !== parsed.slug.toLowerCase()),
        );
        const basePrompt = buildBatchIssuesPrompt(
          targetIssues,
          repoSlug,
          effectivePromptMode,
          includeRepoInMinimal,
          promptLanguage,
        );
        const slashRegistry = ctx.tryService<StartSlashRegistry>("commands.slash");
        const projectStartPrompt =
          effectivePromptMode === "full"
            ? slashRegistry?.getStartPrompt?.(cwd)?.trim()
            : undefined;
        const combinedBase = projectStartPrompt
          ? `${projectStartPrompt}\n\n${basePrompt}`
          : basePrompt;
        const startSkill = await resolveStartSkill(slashRegistry, cwd);
        const startSkillBlock = startSkill.block;
        const prompt = [
          ...(startSkillBlock ? [startSkillBlock] : []),
          combinedBase,
          ...(deliveryInstruction ? [deliveryInstruction] : []),
          ...(launch?.extraPrompt?.trim() ? [launch.extraPrompt.trim()] : []),
        ].join("\n\n");

        const configuredDefaultSpec = parseModelSpec(ctx.config.defaultModel);
        const resolvedLaunchModel =
          launch?.model === null
            ? undefined
            : (launch?.model ?? configuredDefaultSpec.model);
        const resolvedLaunchThinking =
          launch?.thinkingLevel ??
          (launch?.model ? undefined : configuredDefaultSpec.thinkingLevel);

        const shortRefs =
          targetIssues.length <= 3
            ? targetIssues.map((i) => `#${i.number}`).join(" ")
            : ctx.t("batch.shortRefsMore", {
                refs: targetIssues
                  .slice(0, 2)
                  .map((i) => `#${i.number}`)
                  .join(" "),
                count: targetIssues.length,
              });
        const sessionTitle = ctx.t("batch.sessionTitle", { refs: shortRefs });

        const batchStartClaimMode = resolveEffectiveStartClaimMode(batchPolicy);
        const shouldCheckBatchBeforeStart =
          Boolean(parsed) && batchStartClaimMode !== "off";
        const batchHandoverSet = new Set<number>();

        if (shouldCheckBatchBeforeStart && parsed) {
          const claimConflicts: string[] = [];
          // Prior sessions that still hold the lock and are working; never auto-taken over.
          const activeHolderSessionIds: string[] = [];
          let claimQueryFailures = 0;
          for (const item of targetIssues) {
            const check = await claimEngine.getClaim(parsed, item.number, batchPolicy, {
              fresh: true,
            });
            if (!check.ok) {
              claimQueryFailures += 1;
              claimConflicts.push(
                ctx.t("batch.conflictQueryFailed", {
                  number: item.number,
                  error: check.error ?? ctx.t("common.unknownError"),
                }),
              );
              continue;
            }
            if (check.claim) {
              const canHandover = await canAutoHandoverPreviousIssueSession(
                parsed,
                item,
                check.claim,
                batchPolicy,
              );
              const prevSnap = app.sessions.get?.(check.claim.sessionId);
              if (!canHandover && prevSnap?.status !== "disposed") {
                claimConflicts.push(
                  ctx.t("batch.conflictHeld", {
                    number: item.number,
                    holder: check.claim.holderLabel,
                    sessionId: check.claim.sessionId,
                  }),
                );
              } else {
                const liveness = canHandover
                  ? isPriorClaimSessionActive(prevSnap, Date.now(), ctx.t)
                  : { active: false };
                if (liveness.active) {
                  claimConflicts.push(
                    ctx.t("batch.conflictActive", {
                      number: item.number,
                      holder: check.claim.holderLabel,
                      sessionId: check.claim.sessionId,
                      reason: liveness.reason ?? ctx.t("common.stillWorking"),
                    }),
                  );
                  activeHolderSessionIds.push(check.claim.sessionId);
                } else {
                  batchHandoverSet.add(item.number);
                }
              }
            }
          }
          if (claimConflicts.length > 0) {
            const allConflictsAreActiveHolders =
              activeHolderSessionIds.length === claimConflicts.length;
            const skipReason: IssueStartSkipReason | undefined =
              allConflictsAreActiveHolders
                ? "claim_conflict"
                : claimQueryFailures === 0
                  ? "already_claimed"
                  : undefined;
            // No `sessionId` / `navigate` here: those ids belong to prior sessions.
            const joinedConflicts = claimConflicts.join(ctx.t("common.semicolon"));
            return {
              ok: false,
              ...(skipReason ? { skipped: true, skipReason } : {}),
              ...(allConflictsAreActiveHolders
                ? { existingSessionIds: [...new Set(activeHolderSessionIds)] }
                : {}),
              message: allConflictsAreActiveHolders
                ? ctx.t("batch.conflictsSkipped", { conflicts: joinedConflicts })
                : ctx.t("batch.conflicts", { conflicts: joinedConflicts }),
              tone: "warning" as const,
            };
          }
        }

        const batchLabels = Array.from(
          new Set(targetIssues.flatMap((i) => i.labels.map((l) => l.trim()).filter(Boolean))),
        );
        const batchHasRiskLabel = batchLabels.some((l) => {
          const norm = l.toLowerCase();
          return norm === "风险:高" || norm === "risk:high";
        });
        const batchPredictionText = [
          prompt,
          launch?.extraPrompt,
          ...targetIssues.map((i) => `#${i.number} ${i.title}\n${i.body ?? ""}`),
        ]
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          .join("\n\n");

        let session: { readonly id: string; readonly cwd: string; readonly projectCwd?: string };
        try {
          const trimmedExtraPrompt = launch?.extraPrompt?.trim();
          session = await app.sessions.start({
            cwd,
            title: sessionTitle,
            prompt,
            display: {
              kind: "start-work",
              ...(startSkill.skill ? { skills: [startSkill.skill] } : {}),
              issues: targetIssues.map((item) => buildGithubIssueDisplay(item, repoSlug)),
              ...(trimmedExtraPrompt ? { extraPrompt: trimmedExtraPrompt } : {}),
            },
            ...(!resolvedLaunchModel
              ? {
                  routingContext: buildBatchRoutingContext(
                    targetIssues,
                    repoSlug,
                    launch?.extraPrompt,
                  ),
                }
              : {}),
            ...(resolvedLaunchModel ? { model: resolvedLaunchModel } : {}),
            ...(resolvedLaunchThinking
              ? { thinkingLevel: resolvedLaunchThinking }
              : {}),
            ...(permissionMode ? { permissionMode } : {}),
            teamMode,
            ...(launch?.rigor === "strict" || batchHasRiskLabel
              ? { rigor: "strict" as const }
              : {}),
            ...(launch?.shape ? { shape: launch.shape } : {}),
            ...(launch?.operatorInitiated ? { operatorInitiated: true } : {}),
            rigorPredictionInput: {
              text: batchPredictionText,
              ...(batchLabels.length > 0 ? { labels: batchLabels } : {}),
              source: "github-start-batch" as const,
            },
            ...(useWorktree
              ? {
                  worktree: true,
                  ...(worktreeBranch ? { worktreeBranch } : {}),
                }
              : {}),
            metadata: buildSessionMetadataForIssues(
              targetIssues,
              repoSlug,
              effectiveDeliveryTarget,
              { useIssueBoard: issueBoardActive() },
            ),
          });
        } catch (err) {
          // Lead-model governance rejections stay structured.
          if (isLeadGovernanceRejection(err)) throw err;
          const reason = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            message: ctx.t("batch.teamFailed", { reason }),
            tone: "danger" as const,
          };
        }

        if (shouldCheckBatchBeforeStart && parsed) {
          const maxCap = Math.max(
            targetIssues.length,
            batchPolicy.maxActiveClaimsPerSession,
          );
          const acquiredIssues: number[] = [];
          for (const item of targetIssues) {
            if (
              batchStartClaimMode !== "auto" &&
              !batchHandoverSet.has(item.number)
            ) {
              continue;
            }
            const claimRes = await acquireLegacyClaim({
              repo: parsed,
              issueNumber: item.number,
              sessionId: session.id,
              policy: batchPolicy,
              // Bound worktree only; never pair the repo root with a planned branch.
              ...resolveBoundSessionWorktree(
                app.sessions.get?.(session.id),
                session.cwd,
              ),
              ignoreLabels: true,
              maxBatchOverride: maxCap,
              force: batchHandoverSet.has(item.number),
              cwd,
            });
            if (!claimRes.ok) {
              for (const num of acquiredIssues) {
                await releaseLegacyClaim({
                    repo: parsed,
                    issueNumber: num,
                    sessionId: session.id,
                    policy: batchPolicy,
                    cwd,
                  })
                  .catch(() => {});
              }
              await app.sessions.abort?.(session.id).catch(() => {});
              await app.sessions.archive?.(session.id).catch(() => {});
              return {
                ok: false,
                message: ctx.t("batch.claimFailed", {
                  number: item.number,
                  message: claimRes.message,
                }),
                tone: "warning" as const,
              };
            }
            acquiredIssues.push(item.number);
            if (batchPolicy.syncStatusLabels) {
              void claimEngine
                .syncIssueStatusLabel({
                  repo: parsed,
                  issueNumber: item.number,
                  stage: "in_progress",
                  policy: batchPolicy,
                })
                .catch(() => {});
            }
          }
        }

        const targetSet = new Set(targetIssues.map((i) => i.number));
        const updated = issues.map((item) => {
          if (!targetSet.has(item.number)) return item;
          const prevSessionIds =
            item.sessionIds ?? (item.sessionId ? [item.sessionId] : []);
          const nextSessionIds = prevSessionIds.includes(session.id)
            ? prevSessionIds
            : [...prevSessionIds, session.id];
          return {
            ...item,
            workStatus: "in_progress" as const,
            sessionId: session.id,
            sessionMode: "work" as const,
            sessionIds: nextSessionIds,
            workspaceCwd: session.cwd,
            projectCwd: session.projectCwd ?? cwd,
            ...(resolvedLaunchModel
              ? { selectedModel: resolvedLaunchModel }
              : { selectedModel: undefined }),
            ...(resolvedLaunchThinking
              ? { thinkingLevel: resolvedLaunchThinking }
              : { thinkingLevel: undefined }),
            teamMode,
            useWorktree,
            ...(useWorktree && worktreeBranch
              ? { worktreeBranch }
              : { worktreeBranch: undefined }),
            ...(permissionMode
              ? { permissionMode }
              : { permissionMode: undefined }),
            deliveryTarget: effectiveDeliveryTarget,
          };
        });
        await saveIssues(updated, parsed?.slug);

        const numList = targetIssues
          .map((i) => `#${i.number}`)
          .join(ctx.t("common.listSeparator"));
        app.notify({
          title: ctx.t("batch.teamNotifyTitle"),
          message: ctx.t("batch.teamNotifyMessage", {
            count: targetIssues.length,
            numbers: numList,
          }),
          tone: "success",
          navigate: { kind: "session", sessionId: session.id, cwd },
          channelText: ctx.t("batch.teamNotifyChannel", {
            count: targetIssues.length,
            numbers: numList,
            repo: repoSlug,
          }),
          externalOnly: true,
        });

        return {
          ok: true,
          message: ctx.t("batch.teamStarted", {
            count: targetIssues.length,
            numbers: numList,
          }),
          tone: "success" as const,
          navigate: {
            kind: "session" as const,
            sessionId: session.id,
            cwd: session.projectCwd ?? cwd,
          },
          data: {
            mode,
            issueNumbers: targetIssues.map((i) => i.number),
            sessionId: session.id,
            deliveryTarget: effectiveDeliveryTarget,
          },
        };
      };

      const configureIssueSession = async (
        issueNumber: number,
        workspaceOverride?: string,
        patch?: {
          readonly model?: { readonly provider: string; readonly id: string } | null;
          readonly thinkingLevel?: string;
          readonly teamMode?: boolean;
          readonly rigor?: "strict";
          readonly shape?: TeamShape;
          readonly worktree?: boolean;
          readonly permissionMode?: string;
          /** Desktop configure payload marker; CLI never sets it. */
          readonly operatorInitiated?: boolean;
          readonly deliveryTarget?: DeliveryTarget;
        },
      ) => {
        const parsed = resolveRepoForCwd(workspaceOverride);
        const issues = await loadIssues(parsed?.slug);
        const target = issues.find((i) => i.number === issueNumber);
        if (!target) {
          return {
            ok: false,
            message: ctx.t("common.issueNotFound", { number: issueNumber }),
            tone: "danger" as const,
          };
        }
        if (!target.sessionId) {
          return {
            ok: false,
            message: ctx.t("configure.notLinked", { number: issueNumber }),
            tone: "warning" as const,
          };
        }

        const live = app.sessions.get?.(target.sessionId);
        if (hasLiveSessionLookup && (!live || live.status === "disposed")) {
          return {
            ok: false,
            message: ctx.t("configure.sessionClosed"),
            tone: "warning" as const,
          };
        }

        try {
          if (patch?.model !== undefined && app.sessions.setModel) {
            await app.sessions.setModel(
              target.sessionId,
              patch.model,
              patch.thinkingLevel,
              patch.operatorInitiated ? { operatorInitiated: true } : undefined,
            );
          } else if (
            patch?.thinkingLevel &&
            app.sessions.setThinkingLevel
          ) {
            await app.sessions.setThinkingLevel(
              target.sessionId,
              patch.thinkingLevel,
            );
          }
          if (
            typeof patch?.worktree === "boolean" &&
            app.sessions.setWorktree &&
            (!live?.worktree?.path || patch.worktree === live.worktree.enabled)
          ) {
            if (live && live.worktree?.enabled !== patch.worktree) {
              await app.sessions.setWorktree(target.sessionId, patch.worktree);
            } else if (!live) {
              await app.sessions.setWorktree(target.sessionId, patch.worktree);
            }
          }
          if (
            typeof patch?.teamMode === "boolean" &&
            app.sessions.setTeamMode
          ) {
            await app.sessions.setTeamMode(target.sessionId, patch.teamMode);
          }
          if (
            isValidPermission(patch?.permissionMode) &&
            app.sessions.setPermissionMode
          ) {
            await app.sessions.setPermissionMode(
              target.sessionId,
              patch.permissionMode,
            );
          }
          if (patch?.deliveryTarget && app.sessions.updateMetadata) {
            await app.sessions.updateMetadata(target.sessionId, {
              deliveryTarget: patch.deliveryTarget,
            });
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          // Lead-model governance rejections stay structured.
          if (isLeadGovernanceRejection(err)) throw err;
          return {
            ok: false,
            message: ctx.t("configure.failed", { detail }),
            tone: "danger" as const,
          };
        }

        const updated = issues.map((item) =>
          item.number === issueNumber ||
          (Boolean(target.sessionId) && item.sessionId === target.sessionId)
            ? {
                ...item,
                ...(patch?.model
                  ? { selectedModel: patch.model }
                  : patch?.model === null
                    ? { selectedModel: undefined }
                    : {}),
                ...(patch?.thinkingLevel
                  ? { thinkingLevel: patch.thinkingLevel }
                  : {}),
                ...(typeof patch?.teamMode === "boolean"
                  ? { teamMode: patch.teamMode }
                  : {}),
                ...(typeof patch?.worktree === "boolean"
                  ? { useWorktree: patch.worktree }
                  : {}),
                ...(isValidPermission(patch?.permissionMode)
                  ? { permissionMode: patch.permissionMode }
                  : {}),
                ...(patch?.deliveryTarget
                  ? { deliveryTarget: patch.deliveryTarget }
                  : {}),
              }
            : item,
        );
        await saveIssues(updated, parsed?.slug);

        return {
          ok: true,
          message: ctx.t("configure.updated", { number: issueNumber }),
          tone: "success" as const,
          data: { issueNumber, sessionId: target.sessionId },
        };
      };

      const markIssueStatus = async (
        issueNumber: number,
        nextStatus: "done" | "open",
        workspaceOverride?: string,
      ) => {
        const parsed = resolveRepoForCwd(workspaceOverride);
        const issues = await loadIssues(parsed?.slug);
        const target = issues.find((i) => i.number === issueNumber);
        if (!target) {
          return {
            ok: false,
            message: ctx.t("common.issueNotFound", { number: issueNumber }),
            tone: "danger" as const,
          };
        }
        const updated = issues.map((item) => {
          if (item.number !== issueNumber) return item;
          if (nextStatus === "open") {
            const {
              closedAt: _closedAt,
              completedAt: _completedAt,
              completionKey: _completionKey,
              ...rest
            } = item;
            return { ...rest, workStatus: nextStatus };
          }
          const nextCompletion = computeCompletionTransition(item, {
            state: item.state,
            ...(item.stateReason ? { stateReason: item.stateReason } : {}),
            ...(item.closedAt ? { closedAt: item.closedAt } : {}),
            workStatus: nextStatus,
            ...(item.pullRequest ? { pullRequest: item.pullRequest } : {}),
            updatedAt: new Date().toISOString(),
          });
          return {
            ...item,
            workStatus: nextStatus,
            ...(nextCompletion.completedAt ? { completedAt: nextCompletion.completedAt } : {}),
            ...(nextCompletion.completionKey ? { completionKey: nextCompletion.completionKey } : {}),
          };
        });
        await saveIssues(updated, parsed?.slug);
        await syncSessionMetadataForSession(target.sessionId, parsed?.slug);
        if (parsed) {
          const policy = await getEffectivePolicy(parsed.slug);
          if (
            policy.claimMode !== "off" &&
            policy.startClaimPolicy !== "off"
          ) {
            const releaseCwd = target.workspaceCwd ?? target.projectCwd;
            await releaseLegacyClaim({
                repo: parsed,
                issueNumber,
                sessionId: target.sessionId,
                policy,
                ...(releaseCwd ? { cwd: releaseCwd } : {}),
              })
              .catch(() => {});
          }
          if (policy.syncStatusLabels) {
            void claimEngine
              .syncIssueStatusLabel({
                repo: parsed,
                issueNumber,
                stage: nextStatus === "done" ? "clear" : "ready",
                policy,
              })
              .catch(() => {});
          }
        }
        if (nextStatus === "done") {
          app.notify({
            title: ctx.t("status.notifyTitle"),
            message: `#${target.number} ${target.title}`,
            tone: "success",
            navigate: { kind: "url", url: target.url },
            channelText: ctx.t("status.notifyChannel", {
              number: target.number,
              title: target.title,
              url: target.url,
            }),
            externalOnly: true,
          });
        }
        return {
          ok: true,
          message:
            nextStatus === "done"
              ? ctx.t("status.markedDone", { number: issueNumber })
              : ctx.t("status.reopened", { number: issueNumber }),
          tone: "success" as const,
        };
      };

      const scheduleAutoSync = () => {
        if (stopPoll) {
          stopPoll();
          stopPoll = null;
        }
        const mins = ctx.config.syncIntervalMinutes;
        if (mins > 0) {
          stopPoll = app.every("github-auto-sync", mins * 60_000, async () => {
            if (resolveRepoForCwd(lastWorkspaceCwd)) {
              // Background priority: refused when quota is low; skipped until next tick.
              await syncIssues(lastWorkspaceCwd, "background");
            }
          });
        }
      };

      scheduleAutoSync();
      ctx.onConfig(() => {
        refreshSecretToken();
        scheduleAutoSync();
        app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
      });

      const handleCapturedPrUrl = async (
        bindings: readonly SessionBoundIssueEntry[],
        prMatch: ParsedGithubPrUrl,
      ) => {
        if (bindings.length === 0) return;
        const effectiveSlug = bindings[0]!.repoSlug ?? prMatch.slug;
        const issues = await loadIssues(effectiveSlug);
        const boundIssues = bindings
          .map((b) => issues.find((i) => i.number === b.issueNumber))
          .filter((i): i is SyncedGithubIssue => Boolean(i));
        if (boundIssues.length === 0) return;

        // Any PR URL appearing in tool output / replies (docs examples, other
        // PRs being discussed) is only a candidate: attach it only when the PR
        // itself is verifiably about a bound issue (branch match or mention).
        let fetchedRaw: GithubApiPullRequestResponse | null = null;
        const parsedRepo =
          parseRepoFromSlug(effectiveSlug) ?? parseRepoFromSlug(prMatch.slug);
        if (parsedRepo) {
          try {
            const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
            const res = await fetchFn(
              `${apiBaseUrl}/repos/${parsedRepo.owner}/${parsedRepo.repo}/pulls/${prMatch.number}`,
              { method: "GET", headers: buildGithubHeaders() },
            );
            if (res.ok) {
              const raw = (await res.json()) as GithubApiPullRequestResponse;
              if (raw?.number && raw?.html_url) {
                fetchedRaw = raw;
              }
            }
          } catch {
            // Best-effort PR lookup; fall back to issues already linked to this PR.
          }
        }

        const boundSet = new Set(boundIssues.map((i) => i.number));
        const matchedSet = new Set<number>(
          boundIssues
            .filter((i) => i.pullRequest?.number === prMatch.number)
            .map((i) => i.number),
        );
        if (fetchedRaw) {
          for (const n of extractMentionedBoundIssues(
            `${fetchedRaw.title ?? ""}\n${fetchedRaw.body ?? ""}\n${fetchedRaw.head?.ref ?? ""}`,
            boundSet,
          )) {
            matchedSet.add(n);
          }
          const headRef = fetchedRaw.head?.ref;
          if (headRef) {
            for (const i of boundIssues) {
              const liveBranch = i.sessionId
                ? app.sessions.get?.(i.sessionId)?.worktree?.branch
                : undefined;
              if (headRef === liveBranch || headRef === i.worktreeBranch) {
                matchedSet.add(i.number);
              }
            }
          }
        }
        const targetIssues = boundIssues.filter((i) => matchedSet.has(i.number));
        if (targetIssues.length === 0) return;

        for (const target of targetIssues) {
          const alreadySame = target.pullRequest?.number === prMatch.number;
          const liveSession = target.sessionId
            ? app.sessions.get?.(target.sessionId)
            : undefined;
          const resolvedBranch =
            fetchedRaw?.head?.ref ??
            liveSession?.worktree?.branch ??
            target.worktreeBranch;
          await attachPullRequestToIssue(
            target.number,
            {
              number: prMatch.number,
              url: fetchedRaw?.html_url ?? prMatch.url,
              ...(fetchedRaw?.title
                ? { title: fetchedRaw.title }
                : target.pullRequest?.number === prMatch.number &&
                    target.pullRequest.title
                  ? { title: target.pullRequest.title }
                  : {}),
              state: fetchedRaw
                ? normalizeGithubPrState(fetchedRaw)
                : target.pullRequest?.number === prMatch.number
                  ? target.pullRequest.state
                  : "open",
              ...(resolvedBranch ? { branch: resolvedBranch } : {}),
              updatedAt: Date.now(),
            },
            effectiveSlug,
            { notify: !alreadySame },
          );
          if (!alreadySame && !fetchedRaw) {
            // Best-effort hydrate PR title & draft/merged state from GitHub API.
            void refreshIssuePullRequest(
              target.number,
              effectiveSlug,
              undefined,
              { notify: false },
            );
          }
        }
      };

      if (app.events) {
        disposers.push(
          app.events.on<LiveSessionSnapshot>("session.updated", (summary) => {
            if (!summary?.id) return;
            const prevStatus = lastSessionStatus.get(summary.id);
            const reviewEntry = resolveExternalReviewTarget(summary.id);
            if (reviewEntry) {
              lastSessionStatus.set(summary.id, summary.status);
              const hasInFlightBackgroundWork =
                (summary.waitingAgentNames?.length ?? 0) > 0 ||
                summary.activity?.state === "waiting_agents" ||
                summary.outcome?.state === "background";
              const reviewEnded =
                summary.status === "disposed" ||
                summary.archived === true ||
                (summary.status === "idle" &&
                  !hasInFlightBackgroundWork &&
                  (prevStatus === "running" || Boolean(summary.outcome?.state)));
              if (reviewEnded) {
                if (reviewEntry.applied) {
                  if (summary.status === "disposed" || summary.archived === true) {
                    activeExternalReviewSessions.delete(summary.id);
                    reviewStreamTextBuffer.delete(summary.id);
                  }
                } else if (!reviewEntry.applying) {
                  reviewEntry.applying = (async () => {
                    const buffered = reviewStreamTextBuffer.get(summary.id) ?? "";
                    const outcomeText = summary.outcome?.summary ?? "";
                    const parsedVerdict =
                      parseExternalReviewOutput(buffered) ??
                      parseExternalReviewOutput(outcomeText);
                    if (parsedVerdict) {
                      const appliedRes = await submitExternalReviewVerdictFn(
                        summary.id,
                        parsedVerdict,
                      );
                      if (appliedRes.ok && !summary.outcome?.state) {
                        app.sessions.setOutcome?.(summary.id, {
                          state: "done",
                          summary: appliedRes.message,
                        });
                      }
                    } else if (
                      !summary.outcome?.state ||
                      summary.outcome.state === "done"
                    ) {
                      app.sessions.setOutcome?.(summary.id, {
                        state: "needs_user",
                        summary: ctx.t("externalReview.outcome.missingVerdictSummary", {
                          number: reviewEntry.issueNumber,
                        }),
                        userTodo: [
                          ctx.t("externalReview.outcome.missingVerdictTodo", {
                            number: reviewEntry.issueNumber,
                          }),
                        ],
                      });
                    }
                    if (summary.status === "disposed" || summary.archived === true) {
                      activeExternalReviewSessions.delete(summary.id);
                      reviewStreamTextBuffer.delete(summary.id);
                    }
                  })()
                    .catch(() => {})
                    .finally(() => {
                      reviewEntry.applying = undefined;
                    });
                }
              }
            }

            const bindings = getBindingsForSession(summary.id);
            if (bindings.length === 0) return;

            lastSessionStatus.set(summary.id, summary.status);
            scheduleViewInvalidate();

            const primaryRepoSlug = bindings[0]?.repoSlug;
            const primaryKey = storageKeyFor(STORAGE_ISSUES_KEY, primaryRepoSlug);
            const cachedPrimary = issuesCache.get(primaryKey);
            const boundNumsSet = new Set(bindings.map((b) => b.issueNumber));
            const isTriageSession =
              summary.metadata?.mode === "triage" ||
              Boolean(
                cachedPrimary?.some(
                  (i) =>
                    boundNumsSet.has(i.number) &&
                    i.sessionId === summary.id &&
                    i.sessionMode === "triage",
                ),
              );

            if (isTriageSession) {
              const hasInFlightBackgroundWork =
                (summary.waitingAgentNames?.length ?? 0) > 0 ||
                summary.activity?.state === "waiting_agents" ||
                summary.outcome?.state === "background";
              const triageEnded =
                summary.status === "disposed" ||
                summary.archived === true ||
                (summary.status === "idle" &&
                  !hasInFlightBackgroundWork &&
                  Boolean(summary.outcome?.state));
              if (triageEnded) {
                // The cleanup below is async: skip it once the session works on a new reply.
                const resumed = () =>
                  continuingTriageSessions.has(summary.id) ||
                  app.sessions.get?.(summary.id)?.status === "running";
                // Triage ended: release the lock if this session still holds the triage lock; leave upgraded work locks untouched
                const triageRepo =
                  parseRepoFromSlug(primaryRepoSlug) ??
                  resolveRepoForCwd(summary.projectCwd ?? summary.cwd);
                if (triageRepo) {
                  void (async () => {
                    const policy = await getEffectivePolicy(triageRepo.slug);
                    if (policy.claimMode === "off") return;
                    const ownerId =
                      claimEngine.resolveSessionOwnerId(summary.id) ?? summary.id;
                    for (const binding of bindings) {
                      const res = await claimEngine.getClaim(
                        triageRepo,
                        binding.issueNumber,
                        policy,
                        { fresh: true },
                      );
                      const claim = res.ok ? res.claim : null;
                      if (
                        !claim ||
                        claim.sessionId !== ownerId ||
                        claimKindOf(claim) !== "triage" ||
                        resumed()
                      ) {
                        continue;
                      }
                      await releaseLegacyClaim({
                        repo: triageRepo,
                        issueNumber: binding.issueNumber,
                        sessionId: summary.id,
                        ownerToken: claim.ownerToken,
                        policy,
                        cwd: summary.projectCwd ?? summary.cwd,
                      });
                    }
                  })().catch(() => {});
                }
                const reposToRestore = new Set<string | undefined>(
                  bindings.map((b) => b.repoSlug),
                );
                for (const repoSlug of reposToRestore) {
                  void withRepoLock(repoSlug, async () => {
                    const currentIssues = await loadIssues(repoSlug);
                    if (resumed()) return;
                    let changed = false;
                    const restored = currentIssues.map((item) => {
                      if (
                        item.sessionId !== summary.id ||
                        item.sessionMode !== "triage"
                      ) {
                        return item;
                      }
                      changed = true;
                      const {
                        sessionId: _sid,
                        sessionMode: _sm,
                        ...rest
                      } = item;
                      return rest;
                    });
                    if (changed) {
                      await saveIssues(restored, repoSlug);
                    }
                  }).catch(() => {});
                }
              } else if (summary.status === "running" || summary.status === "idle") {
                // Triage in progress: renew this session's triage lock with a 30-minute lease
                const triageRepo =
                  parseRepoFromSlug(primaryRepoSlug) ??
                  resolveRepoForCwd(summary.projectCwd ?? summary.cwd);
                if (triageRepo) {
                  void (async () => {
                    const policy = await getEffectivePolicy(triageRepo.slug);
                    if (policy.claimMode === "off") return;
                    for (const binding of bindings) {
                      const key = `${summary.id}:${binding.issueNumber}`;
                      const now = Date.now();
                      if (now - (lastClaimRenewalAttempt.get(key) ?? 0) < CLAIM_RENEWAL_THROTTLE_MS) {
                        continue;
                      }
                      lastClaimRenewalAttempt.set(key, now);
                      await renewLegacyClaim({
                        repo: triageRepo,
                        issueNumber: binding.issueNumber,
                        sessionId: summary.id,
                        policy,
                        cwd: summary.projectCwd ?? summary.cwd,
                      });
                    }
                  })().catch(() => {});
                }
              }
              return;
            }

            // Persist detected worktree branch changes back to bound issues & active claims.
            const liveBranch = summary.worktree?.branch;
            const liveWorktreePath = summary.worktree?.path;
            if (liveBranch) {
              const cached = cachedPrimary;
              if (cached) {
                const boundNums = boundNumsSet;
                let changed = false;
                const next = cached.map((i) => {
                  if (!boundNums.has(i.number)) return i;
                  // Keep dedicated per-issue sub-worktree branches intact in multi-issue sessions.
                  if (
                    bindings.length > 1 &&
                    i.worktreeBranch &&
                    i.worktreeBranch !== liveBranch
                  ) {
                    return i;
                  }
                  if (i.worktreeBranch === liveBranch) return i;
                  changed = true;
                  return { ...i, worktreeBranch: liveBranch };
                });
                if (changed) {
                  void saveIssues(next, primaryRepoSlug);
                }
              }
            }
            // Claim sync trusts only the session-bound worktree: a branch without a
            // bound path would pair the branch with the repo root, and `summary.cwd`
            // is never used as the claim worktree (it may drift).
            if (liveWorktreePath) {
              const wtSig = `${liveWorktreePath}|${liveBranch ?? ""}`;
              const unsyncedBindings = bindings.filter(
                (b) =>
                  lastSyncedClaimWorktree.get(`${summary.id}:${b.issueNumber}`) !==
                  wtSig,
              );
              const parsedRepo =
                unsyncedBindings.length > 0
                  ? (parseRepoFromSlug(primaryRepoSlug) ??
                    resolveRepoForCwd(summary.projectCwd ?? summary.cwd))
                  : undefined;
              if (parsedRepo) {
                void (async () => {
                  const policy = await getEffectivePolicy(parsedRepo.slug);
                  if (policy.claimMode === "off") return;
                  for (const binding of unsyncedBindings) {
                    const wtKey = `${summary.id}:${binding.issueNumber}`;
                    const existing = await claimEngine.getClaim(
                      parsedRepo,
                      binding.issueNumber,
                      policy,
                    );
                    if (
                      existing.ok &&
                      existing.claim &&
                      existing.claim.sessionId === summary.id &&
                      !(
                        bindings.length > 1 &&
                        existing.claim.branch &&
                        liveBranch &&
                        existing.claim.branch !== liveBranch
                      ) &&
                      ((liveBranch && existing.claim.branch !== liveBranch) ||
                        (liveWorktreePath &&
                          existing.claim.worktree !== liveWorktreePath))
                    ) {
                      await handoverLegacyClaim({
                        repo: parsedRepo,
                        issueNumber: binding.issueNumber,
                        sessionId: summary.id,
                        policy,
                        fromToken: existing.claim.ownerToken,
                        worktree: liveWorktreePath,
                        ...(liveBranch ? { branch: liveBranch } : {}),
                        cwd: liveWorktreePath,
                        force: true,
                      });
                    }
                    if (existing.ok && existing.claim) {
                      lastSyncedClaimWorktree.set(wtKey, wtSig);
                    }
                  }
                })().catch(() => {});
              }
            }

            // Lease renewal + collision pause: an active session renews its own
            // lease; a second live session bound to an issue someone else is working on pauses.
            if (summary.status === "running" || summary.status === "idle") {
              const nowPre = Date.now();
              const dueBindings = bindings.filter((b) => {
                const key = `${summary.id}:${b.issueNumber}`;
                const renewalFresh =
                  nowPre - (lastClaimRenewalAttempt.get(key) ?? 0) <
                  CLAIM_RENEWAL_THROTTLE_MS;
                if (summary.status === "idle" && renewalFresh) {
                  return false;
                }
                const selfVerifiedFresh =
                  nowPre - (lastSelfClaimVerifiedAt.get(key) ?? 0) <
                  SELF_CLAIM_VERIFY_THROTTLE_MS;
                return !(renewalFresh && selfVerifiedFresh);
              });
              const parsedRepo =
                dueBindings.length > 0
                  ? (parseRepoFromSlug(primaryRepoSlug) ??
                    resolveRepoForCwd(summary.projectCwd ?? summary.cwd))
                  : undefined;
              if (parsedRepo) {
                void (async () => {
                  const policy = await getEffectivePolicy(parsedRepo.slug);
                  if (policy.claimMode === "off") return;
                  const ownerId = claimEngine.resolveSessionOwnerId(summary.id) ?? summary.id;
                  for (const binding of dueBindings) {
                    const key = `${summary.id}:${binding.issueNumber}`;
                    const res = await claimEngine.getClaim(
                      parsedRepo,
                      binding.issueNumber,
                      policy,
                    );
                    const claim = res.ok ? res.claim : null;
                    if (!claim) continue;
                    if (claim.sessionId === ownerId) {
                      const now = Date.now();
                      lastSelfClaimVerifiedAt.set(key, now);
                      if (now - (lastClaimRenewalAttempt.get(key) ?? 0) < CLAIM_RENEWAL_THROTTLE_MS) {
                        continue;
                      }
                      lastClaimRenewalAttempt.set(key, now);
                      await renewLegacyClaim({
                        repo: parsedRepo,
                        issueNumber: binding.issueNumber,
                        sessionId: summary.id,
                        policy,
                        cwd: summary.worktree?.path ?? summary.projectCwd ?? summary.cwd,
                      });
                      continue;
                    }
                    lastSelfClaimVerifiedAt.delete(key);
                    const holder = app.sessions.get?.(claim.sessionId);
                    if (
                      summary.status !== "running" ||
                      pausedClaimCollisions.has(key) ||
                      !isPriorClaimSessionActive(holder, Date.now(), ctx.t).active
                    ) {
                      continue;
                    }
                    // This session handed its claim to the holder via `--from-triage`.
                    const handedOverBy = holder?.metadata?.fromTriage;
                    if (
                      typeof handedOverBy === "string" &&
                      (claimEngine.resolveSessionOwnerId(handedOverBy) ?? handedOverBy) === ownerId
                    ) {
                      continue;
                    }
                    pausedClaimCollisions.add(key);
                    const message = ctx.t("collision.message", {
                      number: binding.issueNumber,
                      holder: claim.holderLabel,
                      sessionId: claim.sessionId,
                    });
                    await app.sessions.abort?.(summary.id);
                    app.sessions.setOutcome?.(summary.id, {
                      state: "needs_user",
                      summary: ctx.t("collision.summary", {
                        number: binding.issueNumber,
                        sessionId: claim.sessionId,
                      }),
                      userTodo: [
                        ctx.t("collision.todo", {
                          number: binding.issueNumber,
                          sessionId: summary.id,
                        }),
                      ],
                    });
                    app.notify({
                      title: ctx.t("collision.notifyTitle"),
                      message,
                      tone: "warning",
                      alertKey: `claim-collision:${summary.id}:${parsedRepo.slug}#${binding.issueNumber}`,
                      resolveOnSessionDone: true,
                      navigate: {
                        kind: "session",
                        sessionId: summary.id,
                        cwd: summary.projectCwd ?? summary.cwd,
                      },
                    });
                  }
                })().catch(() => {});
              }
            }

            // When a bound session finishes a turn (running -> idle), check for PR updates across all bound issues.
            if (prevStatus === "running" && summary.status === "idle") {
              for (const binding of bindings) {
                void refreshIssuePullRequest(
                  binding.issueNumber,
                  binding.repoSlug,
                  summary.projectCwd ?? summary.cwd,
                  { notify: true },
                );
              }
            }
          }),
        );

        const activeToolNameByCallKey = new Map<string, string>();
        const NON_PR_FILE_TOOLS = new Set([
          "read",
          "grep",
          "glob",
          "ls",
          "find_files",
          "write",
          "edit",
          "ast_edit",
        ]);

        disposers.push(
          app.events.on<{
            readonly sessionId?: string;
            readonly event?: Record<string, unknown>;
          }>("session.event", (payload) => {
            const sid = payload?.sessionId;
            const ev = payload?.event;
            if (!sid || !ev || typeof ev.type !== "string") return;
            if (ev.type === "tool.start") {
              if (typeof ev.id === "string" && typeof ev.name === "string") {
                if (activeToolNameByCallKey.size >= 512) {
                  const oldest = activeToolNameByCallKey.keys().next().value;
                  if (oldest !== undefined) activeToolNameByCallKey.delete(oldest);
                }
                activeToolNameByCallKey.set(`${sid}:${ev.id}`, ev.name);
              }
              return;
            }
            if (
              ev.type !== "tool.end" &&
              ev.type !== "text.delta" &&
              ev.type !== "turn.end"
            ) {
              return;
            }
            let finishedToolName: string | undefined;
            if (ev.type === "tool.end" && typeof ev.id === "string") {
              const callKey = `${sid}:${ev.id}`;
              finishedToolName = activeToolNameByCallKey.get(callKey);
              activeToolNameByCallKey.delete(callKey);
              if (finishedToolName && NON_PR_FILE_TOOLS.has(finishedToolName)) {
                return;
              }
            }
            const ownerSid = claimEngine.resolveSessionOwnerId(sid) ?? sid;
            if (
              ev.type === "text.delta" &&
              typeof ev.text === "string" &&
              ev.text.length > 0 &&
              resolveExternalReviewTarget(ownerSid)
            ) {
              const combinedReview = `${reviewStreamTextBuffer.get(ownerSid) ?? ""}${ev.text}`.slice(
                -16_000,
              );
              reviewStreamTextBuffer.set(ownerSid, combinedReview);
            }
            const bindings = getBindingsForSession(ownerSid);
            if (bindings.length === 0) return;

            if (ev.type === "text.delta") {
              if (typeof ev.text === "string" && ev.text.length > 0) {
                const combined = `${streamTextBuffer.get(sid) ?? ""}${ev.text}`.slice(-4000);
                streamTextBuffer.set(sid, combined);
              }
              return;
            }

            const ownerLive = app.sessions.get?.(ownerSid);
            if (ownerLive?.metadata?.mode === "triage") {
              if (ev.type === "turn.end") {
                streamTextBuffer.delete(sid);
              }
              return;
            }
            const firstRepoKey = storageKeyFor(
              STORAGE_ISSUES_KEY,
              bindings[0]?.repoSlug,
            );
            const firstCached = issuesCache.get(firstRepoKey);
            if (
              firstCached &&
              bindings.every((b) => {
                const found = firstCached.find((i) => i.number === b.issueNumber);
                return found?.sessionId === ownerSid && found?.sessionMode === "triage";
              })
            ) {
              if (ev.type === "turn.end") {
                streamTextBuffer.delete(sid);
              }
              return;
            }

            let textToScan = "";
            if (ev.type === "tool.end") {
              textToScan = extractTextFragments(ev.output);
            } else if (ev.type === "turn.end") {
              textToScan = streamTextBuffer.get(sid) ?? "";
              streamTextBuffer.delete(sid);
              if (!textToScan) return;
            }

            if (!textToScan) return;
            const matches = extractGithubPrUrlsFromText(
              textToScan,
              bindings[0]?.repoSlug,
            );
            if (matches.length === 0) return;
            const uniqueByUrl = new Map<string, ParsedGithubPrUrl>();
            for (const m of matches) {
              uniqueByUrl.set(m.url, m);
            }
            for (const prMatch of uniqueByUrl.values()) {
              void handleCapturedPrUrl(bindings, prMatch);
            }
          }),
        );
      }

      const backfillLegacySessionBindings = async () => {
        if (!app.sessions.updateMetadata) return;
        // 1. Backfill metadata onto live sessions already bound in stored issues (including multi-issue sessions).
        const syncedSessions = new Set<string>();
        for (const [key, list] of issuesCache.entries()) {
          const repoSlug = key.startsWith(`${STORAGE_ISSUES_KEY}:`)
            ? key.slice(`${STORAGE_ISSUES_KEY}:`.length)
            : undefined;
          for (const issue of list) {
            if (!issue.sessionId || syncedSessions.has(issue.sessionId)) continue;
            syncedSessions.add(issue.sessionId);
            const live = app.sessions.get?.(issue.sessionId);
            if (!live || live.status === "disposed") continue;
            const boundCount = list.filter(
              (i) => i.sessionId === issue.sessionId,
            ).length;
            const metaSources = Array.isArray(live.metadata?.sources)
              ? live.metadata.sources
              : [];
            if (
              !live.metadata?.source ||
              metaSources.length !== boundCount ||
              (issue.pullRequest && !live.metadata?.pullRequest)
            ) {
              await syncSessionMetadataForSession(issue.sessionId, repoSlug);
            }
          }
        }

        // 2. Recover legacy `#<num> <title>` sessions created before bidirectional binding
        //    (or whose closed issue was previously pruned on `state=open` sync).
        const allSessions = app.sessions.list?.({ includeArchived: false }) ?? [];
        const detectedRepoByCwd = new Map<string, ReturnType<typeof detectGithubRepoFromCwd>>();
        const dirtyListsByRepo = new Map<string, SyncedGithubIssue[]>();
        const syncedLegacySessionIds: Array<{ sessionId: string; repoSlug: string }> = [];

        for (const sess of allSessions) {
          if (sess.status === "disposed") continue;
          if (sess.metadata?.source) continue;
          const parsedTitle = extractIssueNumberFromSessionTitle(sess.title);
          if (!parsedTitle) continue;
          const lookupCwd = sess.projectCwd ?? sess.cwd;
          let repo = detectedRepoByCwd.get(lookupCwd);
          if (repo === undefined && !detectedRepoByCwd.has(lookupCwd)) {
            repo = detectGithubRepoFromCwd(lookupCwd);
            detectedRepoByCwd.set(lookupCwd, repo);
          }
          if (!repo) continue;
          const repoSlug = `${repo.owner}/${repo.repo}`;
          const issues = dirtyListsByRepo.get(repoSlug) ?? (await loadIssues(repoSlug));
          let issue = issues.find((i) => i.number === parsedTitle.number);

          const summaryText = [sess.outcome?.summary, sess.recap?.text]
            .filter(Boolean)
            .join("\n");
          const prNumHint = extractPrNumberHintFromText(summaryText);
          const looksMerged = /已合并|\bmerged\b/i.test(summaryText);
          const inferredPr: SyncedGithubPullRequest | undefined =
            issue?.pullRequest ??
            (prNumHint
              ? {
                  number: prNumHint,
                  url: `https://github.com/${repoSlug}/pull/${prNumHint}`,
                  state: looksMerged ? "merged" : "open",
                  ...(sess.worktree?.branch ? { branch: sess.worktree.branch } : {}),
                  updatedAt: Date.now(),
                }
              : undefined);

          if (issue) {
            const prevIds = issue.sessionIds ?? (issue.sessionId ? [issue.sessionId] : []);
            const nextIds = prevIds.includes(sess.id) ? prevIds : [...prevIds, sess.id];
            const patched: SyncedGithubIssue = {
              ...issue,
              sessionId: issue.sessionId ?? sess.id,
              sessionIds: nextIds,
              ...(inferredPr ? { pullRequest: inferredPr } : {}),
              ...(sess.worktree?.branch && !issue.worktreeBranch
                ? { worktreeBranch: sess.worktree.branch }
                : {}),
              ...(sess.projectCwd && !issue.projectCwd
                ? { projectCwd: sess.projectCwd }
                : {}),
            };
            dirtyListsByRepo.set(
              repoSlug,
              issues.map((i) => (i.number === patched.number ? patched : i)),
            );
          } else {
            const isDone =
              sess.outcome?.state === "done" ||
              sess.outcome?.state === "can_close" ||
              looksMerged;
            issue = {
              number: parsedTitle.number,
              title: parsedTitle.cleanTitle,
              body: "",
              state: isDone ? "closed" : "open",
              url: `https://github.com/${repoSlug}/issues/${parsedTitle.number}`,
              author: "unknown",
              labels: [],
              updatedAt: new Date().toISOString(),
              workStatus: isDone ? "done" : "in_progress",
              sessionId: sess.id,
              sessionIds: [sess.id],
              workspaceCwd: sess.cwd,
              projectCwd: sess.projectCwd ?? sess.cwd,
              ...(sess.worktree?.branch
                ? { useWorktree: true, worktreeBranch: sess.worktree.branch }
                : {}),
              ...(inferredPr ? { pullRequest: inferredPr } : {}),
            };
            dirtyListsByRepo.set(repoSlug, [...issues, issue]);
          }

          syncedLegacySessionIds.push({ sessionId: sess.id, repoSlug });
        }

        for (const [repoSlug, nextList] of dirtyListsByRepo.entries()) {
          await saveIssues(nextList, repoSlug);
        }
        for (const { sessionId, repoSlug } of syncedLegacySessionIds) {
          await syncSessionMetadataForSession(sessionId, repoSlug);
        }
      };

      const hydrateAllStoredBindings = async () => {
        if (typeof app.storage.list === "function") {
          try {
            const keys = await app.storage.list(STORAGE_ISSUES_KEY);
            for (const key of keys) {
              const repoSlug = key.startsWith(`${STORAGE_ISSUES_KEY}:`)
                ? key.slice(`${STORAGE_ISSUES_KEY}:`.length)
                : undefined;
              await loadIssues(repoSlug);
            }
          } catch {
            await loadIssues();
          }
        } else {
          await loadIssues();
        }
        await backfillLegacySessionBindings();
      };

      ctx.onDispose(() => {
        if (stopPoll) {
          stopPoll();
          stopPoll = null;
        }
        if (invalidateTimer) {
          clearTimeout(invalidateTimer);
          invalidateTimer = null;
        }
        for (const dispose of disposers) {
          dispose();
        }
        disposers.length = 0;
        streamTextBuffer.clear();
        lastSessionStatus.clear();
        tokenProvider = undefined;
        githubClient.reset();
      });

      const page: PluginPageContribution = {
        id: GITHUB_ISSUES_PAGE_ID,
        pluginId: "github-issues",
        slot: UI_PAGE_CONTRIBUTION_POINT,
        scope: "project",
        title: "GitHub Issues",
        description: ctx.t("ui.pageDescription"),
        icon: "github",
        order: 20,
        async render(viewCtx) {
          const parsed = resolveRepoForCwd(viewCtx.workspaceCwd);
          const issues = await loadIssues(parsed?.slug);
          const pagePolicy = await getEffectivePolicy(parsed?.slug);
          const activeClaimsRes =
            parsed && pagePolicy.claimMode !== "off"
              ? await claimEngine.listClaims(parsed, pagePolicy)
              : { ok: true, claims: new Map<number, IssueClaimRecord>() };
          const activeClaimsMap = activeClaimsRes.claims;
          const lastSyncAt = syncAtCache.get(
            storageKeyFor(STORAGE_LAST_SYNC_KEY, parsed?.slug),
          );
          const projectLabel = viewCtx.workspaceCwd
            ? path.basename(viewCtx.workspaceCwd)
            : undefined;

          const classified = issues.map((issue) => ({
            issue,
            ...classifyIssueReadiness(issue, pagePolicy.blockingLabels, ctx.t),
          }));
          const readyList = classified.filter((c) => c.readiness === "ready");
          const activeList = classified.filter((c) => c.readiness === "in_progress");
          const doneList = classified.filter((c) => c.readiness === "done");
          const unavailableList = classified.filter((c) => c.readiness === "unavailable");

          const rawTab = viewCtx.filter || "ready";
          const activeTab: "all" | "ready" | "in_progress" | "done" | "unavailable" =
            rawTab === "all" ||
            rawTab === "in_progress" ||
            rawTab === "done" ||
            rawTab === "unavailable"
              ? rawTab
              : "ready";
          const q = (viewCtx.query ?? "").trim().toLowerCase();
          const matchesQuery = (item: SyncedGithubIssue) => {
            if (!q) return true;
            return (
              item.title.toLowerCase().includes(q) ||
              `#${item.number}`.includes(q) ||
              item.labels.some((l) => l.toLowerCase().includes(q)) ||
              item.body.toLowerCase().includes(q)
            );
          };

          const pageDefaultUseWorktree = await resolveDefaultUseWorktree(
            viewCtx.workspaceCwd,
          );

          const toListItem = (entry: (typeof classified)[number]): PluginListItem => {
            const { issue: item, readiness, reason } = entry;
            const liveSession = item.sessionId
              ? app.sessions.get?.(item.sessionId)
              : undefined;
            const sessionAlive = item.sessionId
              ? hasLiveSessionLookup
                ? Boolean(liveSession && liveSession.status !== "disposed")
                : true
              : false;

            const configuredDefaultSpec = parseModelSpec(ctx.config.defaultModel);
            const effectiveModel =
              liveSession?.model ??
              item.selectedModel ??
              configuredDefaultSpec.model;
            const effectiveModelKey =
              item.selectedModel?.provider && item.selectedModel.id
                ? `${item.selectedModel.provider}/${item.selectedModel.id}`
                : configuredDefaultSpec.model
                  ? `${configuredDefaultSpec.model.provider}/${configuredDefaultSpec.model.id}`
                  : "";
            const effectiveThinkingLevel =
              liveSession?.thinkingLevel ??
              item.thinkingLevel ??
              configuredDefaultSpec.thinkingLevel;
            const effectiveTeamMode =
              liveSession?.teamMode !== undefined
                ? liveSession.teamMode
                : (item.teamMode ?? ctx.config.defaultTeamMode);
            const effectiveWorktree =
              liveSession?.worktree !== undefined
                ? liveSession.worktree.enabled
                : (item.useWorktree ?? pageDefaultUseWorktree);
            const activeWorktreeBranch =
              liveSession?.worktree?.branch ??
              (effectiveWorktree ? item.worktreeBranch : undefined);
            const effectivePermission =
              liveSession?.permissionMode ??
              item.permissionMode ??
              ctx.config.defaultPermissionMode;
            const effectiveDeliveryTarget: DeliveryTarget =
              parseDeliveryTarget(liveSession?.metadata?.deliveryTarget) ??
              item.deliveryTarget ??
              pagePolicy.deliveryTarget;
            const sessionTargetCwd =
              liveSession?.projectCwd ??
              item.projectCwd ??
              item.workspaceCwd ??
              viewCtx.workspaceCwd;

            const defaultLaunchOptions = {
              mode: "launch" as const,
              title: `#${item.number} ${item.title}`,
              ...(effectiveModelKey ? { currentModel: effectiveModelKey } : {}),
              ...(effectiveThinkingLevel
                ? { currentThinkingLevel: effectiveThinkingLevel }
                : {}),
              defaultTeamMode: ctx.config.defaultTeamMode,
              defaultWorktree: pageDefaultUseWorktree,
              defaultBranch: `issue-${item.number}`,
              defaultPermissionMode: effectivePermission,
              defaultPromptMode: ctx.config.promptMode,
              minimalPromptLabel: `Issue #${item.number}`,
              extraFields: [
                buildDeliveryTargetSelectField(pagePolicy.deliveryTarget, true, ctx.t),
              ],
              confirmLabel: ctx.t("ui.launch.confirmStart"),
            };

            const actions: PluginAction[] = [];
            const detailActions: PluginAction[] = [];
            const badges: PluginBadge[] = [];
            let statusTone: PluginTone = "default";
            let statusIcon: PluginListItemStatusIcon = "open";
            let statusLabel = ctx.t("ui.status.ready");
            let statusPulse = false;

            if (readiness === "in_progress") {
              if (sessionAlive && item.sessionId) {
                const isRunning = liveSession?.status === "running";
                const isError = liveSession?.status === "error";
                statusTone = isError ? "danger" : "brand";
                statusIcon = "in_progress";
                statusPulse = Boolean(isRunning);
                statusLabel = isRunning
                  ? ctx.t("ui.status.running")
                  : isError
                    ? ctx.t("ui.status.sessionError")
                    : liveSession?.archived
                      ? ctx.t("ui.status.archived")
                      : ctx.t("ui.status.inProgress");

                const isActiveSession = Boolean(
                  viewCtx.activeSessionId &&
                    item.sessionId &&
                    viewCtx.activeSessionId === item.sessionId,
                );
                if (isActiveSession) {
                  badges.push({ label: ctx.t("ui.badge.currentSession"), tone: "brand" });
                }
                const sharedSessionCount = issues.filter(
                  (other) => other.sessionId === item.sessionId,
                ).length;
                if (sharedSessionCount > 1) {
                  badges.push({ label: ctx.t("ui.badge.teamCount", { count: sharedSessionCount }) });
                }
                // Status is conveyed by the row glyph; worktree/delivery live in the detail view.
                if (isError) {
                  badges.push({ label: statusLabel, tone: "danger" });
                }
                const shortModel = formatCompactModelName(effectiveModel);
                if (shortModel) {
                  badges.push({ label: shortModel });
                }

                const openSessionAction: PluginAction = {
                  id: "open-session",
                  label: isActiveSession ? ctx.t("ui.badge.currentSession") : ctx.t("ui.action.enterSession"),
                  icon: "terminal",
                  variant: isActiveSession ? "default" : "primary",
                  payload: {
                    issueNumber: item.number,
                    sessionId: item.sessionId,
                    ...(sessionTargetCwd ? { cwd: sessionTargetCwd } : {}),
                  },
                };
                const configureAction: PluginAction = {
                  id: "configure-session",
                  label: ctx.t("ui.action.sessionParams"),
                  tooltip: ctx.t("ui.action.sessionParamsTooltip"),
                  icon: "sliders",
                  iconOnly: true,
                  variant: "ghost",
                  payload: {
                    issueNumber: item.number,
                    sessionId: item.sessionId,
                  },
                  launchOptions: {
                    mode: "configure",
                    sessionId: item.sessionId,
                    title: `#${item.number} ${item.title}`,
                    currentModel: effectiveModelKey,
                    ...(effectiveThinkingLevel
                      ? { currentThinkingLevel: effectiveThinkingLevel }
                      : {}),
                    defaultTeamMode: effectiveTeamMode,
                    defaultWorktree: effectiveWorktree,
                    worktreeLocked: Boolean(
                      liveSession?.worktree?.path ||
                        liveSession?.status === "running" ||
                        liveSession?.activity?.state === "waiting_agents" ||
                        liveSession?.waitingAgentNames?.length,
                    ),
                    ...(liveSession?.worktree?.branch
                      ? { activeWorktreeBranch: liveSession.worktree.branch }
                      : {}),
                    defaultBranch: item.worktreeBranch ?? `issue-${item.number}`,
                    defaultPermissionMode: effectivePermission,
                    extraFields: [
                      buildDeliveryTargetSelectField(
                        effectiveDeliveryTarget,
                        true,
                        ctx.t,
                      ),
                    ],
                    allowRestart: true,
                    restartActionId: "start-work",
                    confirmLabel: ctx.t("ui.action.saveSettings"),
                  },
                };
                const markDoneAction: PluginAction = {
                  id: "mark-done",
                  label: ctx.t("ui.action.done"),
                  tooltip: ctx.t("ui.action.doneTooltip"),
                  icon: "check",
                  iconOnly: true,
                  variant: "ghost",
                  payload: { issueNumber: item.number },
                };

                actions.push(openSessionAction, configureAction, markDoneAction);
                detailActions.push(
                  {
                    ...configureAction,
                    iconOnly: false,
                    variant: "ghost",
                  },
                  {
                    ...markDoneAction,
                    label: ctx.t("ui.action.markDone"),
                    iconOnly: false,
                    variant: "ghost",
                  },
                  openSessionAction,
                );
              } else {
                // Bound session was closed/disposed externally — let user restart cleanly!
                statusTone = "warning";
                statusIcon = "paused";
                statusLabel = ctx.t("ui.status.sessionClosed");
                badges.push({ label: ctx.t("ui.status.sessionClosed"), tone: "warning" });
                const restartAction: PluginAction = {
                  id: "start-work",
                  label: ctx.t("ui.action.restart"),
                  icon: "play",
                  variant: "default",
                  payload: { issueNumber: item.number },
                  launchOptions: {
                    ...defaultLaunchOptions,
                    confirmLabel: ctx.t("ui.action.restart"),
                  },
                };
                const markDoneAction: PluginAction = {
                  id: "mark-done",
                  label: ctx.t("ui.action.done"),
                  tooltip: ctx.t("ui.action.doneTooltip"),
                  icon: "check",
                  iconOnly: true,
                  variant: "ghost",
                  payload: { issueNumber: item.number },
                };
                actions.push(restartAction, markDoneAction);
                detailActions.push(
                  { ...markDoneAction, label: ctx.t("ui.action.markDone"), iconOnly: false, variant: "ghost" },
                  { ...restartAction, variant: "primary" },
                );
              }
            } else if (readiness === "ready") {
              statusTone = "success";
              statusIcon = "open";
              statusLabel = ctx.t("ui.status.ready");
              if (item.sessionMode === "triage" && sessionAlive && item.sessionId) {
                const isRunning = liveSession?.status === "running";
                statusPulse = Boolean(isRunning);
                badges.push({
                  label: isRunning ? ctx.t("ui.status.triaging") : ctx.t("ui.status.triageLinked"),
                  tone: "brand",
                });
                const openTriageSession: PluginAction = {
                  id: "open-session",
                  label: ctx.t("ui.action.viewTriage"),
                  icon: "terminal",
                  variant: "ghost",
                  payload: {
                    issueNumber: item.number,
                    sessionId: item.sessionId,
                    ...(sessionTargetCwd ? { cwd: sessionTargetCwd } : {}),
                  },
                };
                actions.push(openTriageSession);
                detailActions.push(openTriageSession);
              }
              for (const label of item.labels.slice(0, 2)) {
                badges.push({ label });
              }
              const startAction: PluginAction = {
                id: "start-work",
                label: ctx.t("ui.action.start"),
                icon: "play",
                variant: "default",
                payload: { issueNumber: item.number },
                launchOptions: defaultLaunchOptions,
              };
              actions.push(startAction);
              detailActions.push({
                ...startAction,
                label: ctx.t("ui.action.start"),
                variant: "primary",
              });
            } else if (readiness === "done") {
              statusTone = "success";
              statusIcon = "done";
              statusLabel = ctx.t("ui.status.done");
              for (const label of item.labels.slice(0, 1)) {
                badges.push({ label });
              }
              if (sessionAlive && item.sessionId) {
                const openDoneSession: PluginAction = {
                  id: "open-session",
                  label: ctx.t("ui.action.session"),
                  tooltip: ctx.t("ui.action.sessionTooltip"),
                  icon: "terminal",
                  variant: "ghost",
                  payload: {
                    issueNumber: item.number,
                    sessionId: item.sessionId,
                    ...(sessionTargetCwd ? { cwd: sessionTargetCwd } : {}),
                  },
                };
                actions.push(openDoneSession);
                detailActions.push(openDoneSession);
              }
              detailActions.push(
                {
                  id: "reopen-issue",
                  label: ctx.t("ui.action.reopen"),
                  icon: "rotate-ccw",
                  variant: "ghost",
                  payload: { issueNumber: item.number },
                },
                {
                  id: "start-work",
                  label: ctx.t("ui.action.restart"),
                  icon: "play",
                  variant: "default",
                  payload: { issueNumber: item.number },
                  launchOptions: {
                    ...defaultLaunchOptions,
                    confirmLabel: ctx.t("ui.action.restart"),
                  },
                },
              );
            } else {
              const subkind = resolveUnavailableKind(item);
              if (subkind === "blocked") {
                statusTone = "warning";
                statusIcon = "paused";
                statusLabel = reason
                  ? ctx.t("ui.status.blockedWithReason", { reason })
                  : ctx.t("ui.status.blocked");
                if (item.sessionMode === "triage" && sessionAlive && item.sessionId) {
                  const isRunning = liveSession?.status === "running";
                  statusPulse = Boolean(isRunning);
                  badges.push({
                    label: isRunning ? ctx.t("ui.status.triaging") : ctx.t("ui.status.triageLinked"),
                    tone: "brand",
                  });
                  const openTriageSession: PluginAction = {
                    id: "open-session",
                    label: ctx.t("ui.action.viewTriage"),
                    icon: "terminal",
                    variant: "ghost",
                    payload: {
                      issueNumber: item.number,
                      sessionId: item.sessionId,
                      ...(sessionTargetCwd ? { cwd: sessionTargetCwd } : {}),
                    },
                  };
                  actions.push(openTriageSession);
                  detailActions.push(openTriageSession);
                }
                badges.push({
                  label: statusLabel,
                  tone: "warning",
                });
                const otherLabel = item.labels.find((l) => l !== reason);
                if (otherLabel) {
                  badges.push({ label: otherLabel });
                }
                detailActions.push({
                  id: "start-work",
                  label: ctx.t("ui.action.startAnyway"),
                  icon: "play",
                  variant: "default",
                  payload: { issueNumber: item.number },
                  launchOptions: {
                    ...defaultLaunchOptions,
                    confirmLabel: ctx.t("ui.action.startAnyway"),
                  },
                });
              } else {
                // Closed on GitHub
                statusTone = "default";
                statusIcon = "closed";
                statusLabel = ctx.t("ui.status.closed");
                for (const label of item.labels.slice(0, 1)) {
                  badges.push({ label });
                }
                detailActions.push({
                  id: "start-work",
                  label: ctx.t("ui.action.restart"),
                  icon: "play",
                  variant: "ghost",
                  payload: { issueNumber: item.number },
                  launchOptions: {
                    ...defaultLaunchOptions,
                    confirmLabel: ctx.t("ui.action.restart"),
                  },
                });
              }
            }

            if (item.pullRequest) {
              badges.push({
                label: formatPrBadgeLabel(item.pullRequest, ctx.t),
                tone: prStateTone(item.pullRequest.state),
              });
              const openPrAction: PluginAction = {
                id: "open-pr",
                label: `PR #${item.pullRequest.number}`,
                tooltip: ctx.t("ui.action.openPrTooltip", {
                  prNumber: item.pullRequest.number,
                  titlePart: item.pullRequest.title
                    ? ctx.t("ui.action.openPrTooltipTitle", { title: item.pullRequest.title })
                    : "",
                }),
                icon: "git-pull-request",
                variant: "default",
                payload: {
                  issueNumber: item.number,
                  url: item.pullRequest.url,
                },
              };
              // The row already shows a PR status badge; keep the row action compact.
              actions.unshift({ ...openPrAction, iconOnly: true, variant: "ghost" });
              detailActions.unshift({
                ...openPrAction,
                label: ctx.t("ui.action.openPr", { prNumber: item.pullRequest.number }),
              });
            }

            if (parsed) {
              const itemClaim = activeClaimsMap.get(item.number);
              const rootViewSessionId = claimEngine.resolveSessionOwnerId(
                viewCtx.activeSessionId,
              );
              const ownedByIssueSession = Boolean(
                itemClaim && item.sessionId && itemClaim.sessionId === item.sessionId,
              );
              const ownedByActiveSession = Boolean(
                itemClaim &&
                  rootViewSessionId &&
                  itemClaim.sessionId === rootViewSessionId,
              );

              if (
                itemClaim &&
                (!ownedByIssueSession ||
                  (Boolean(rootViewSessionId) && !ownedByActiveSession))
              ) {
                badges.push({
                  label: ownedByActiveSession
                    ? ctx.t("ui.badge.claimedByCurrent")
                    : ctx.t("ui.badge.claimedByOther", { holder: itemClaim.holderLabel }),
                  tone: ownedByActiveSession ? "brand" : "warning",
                });
              }

              if (itemClaim) {
                if (!ownedByActiveSession) {
                  detailActions.push(
                    {
                      id: "claim-handover",
                      label: ctx.t("ui.action.takeoverClaim"),
                      tooltip: ctx.t("ui.action.takeoverClaimTooltip", {
                        number: item.number,
                        holder: itemClaim.holderLabel,
                      }),
                      icon: "arrow-right-left",
                      variant: "default",
                      payload: { issueNumber: item.number, force: true },
                      confirm: {
                        title: ctx.t("ui.action.takeoverClaimTitle", { number: item.number }),
                        description: ctx.t("ui.action.takeoverClaimDesc", {
                          holder: itemClaim.holderLabel,
                          sessionId: itemClaim.sessionId,
                          duration: formatHoldDuration(itemClaim.since, undefined, ctx.t),
                        }),
                        confirmLabel: ctx.t("ui.action.takeoverClaimConfirm"),
                      },
                    },
                    {
                      id: "claim-release",
                      label: ctx.t("ui.action.forceReleaseClaim"),
                      tooltip: ctx.t("ui.action.forceReleaseClaimTooltip"),
                      icon: "unlock",
                      variant: "danger",
                      payload: { issueNumber: item.number, force: true },
                      confirm: {
                        title: ctx.t("ui.action.forceReleaseClaimTitle", { number: item.number }),
                        description: ctx.t("ui.action.forceReleaseClaimDesc", {
                          holder: itemClaim.holderLabel,
                          sessionId: itemClaim.sessionId,
                        }),
                        confirmLabel: ctx.t("ui.action.forceReleaseClaim"),
                      },
                    },
                  );
                } else {
                  detailActions.push({
                    id: "claim-release",
                    label: ctx.t("ui.action.releaseClaim"),
                    tooltip: ctx.t("ui.action.releaseClaimTooltip"),
                    icon: "unlock",
                    variant: "ghost",
                    payload: { issueNumber: item.number },
                    confirm: {
                      title: ctx.t("ui.action.releaseClaimTitle", { number: item.number }),
                      description: ctx.t("ui.action.releaseClaimDesc"),
                      confirmLabel: ctx.t("ui.action.release"),
                    },
                  });
                }
              } else if (
                pagePolicy.claimMode !== "off" &&
                item.state === "open" &&
                readiness !== "done"
              ) {
                detailActions.push({
                  id: "claim-acquire",
                  label: ctx.t("ui.action.acquireClaim"),
                  tooltip: ctx.t("ui.action.acquireClaimTooltip"),
                  icon: "lock",
                  variant: "ghost",
                  payload: { issueNumber: item.number },
                });
              }

              detailActions.push({
                id: "sync-issue",
                label: ctx.t("ui.action.syncDetail"),
                tooltip: ctx.t("ui.action.syncDetailTooltip"),
                icon: "refresh-cw",
                iconOnly: true,
                variant: "ghost",
                payload: { issueNumber: item.number },
              });
            }

            const detailBlocks: PluginViewBlock[] = [];
            const itemClaim = activeClaimsMap.get(item.number);

            if ((sessionAlive && item.sessionId) || item.pullRequest || itemClaim) {
              const shortModel = formatCompactModelName(effectiveModel);
              const sessionEntries: {
                readonly label: string;
                readonly value: string;
                readonly tone?: PluginTone;
                readonly mono?: boolean;
                readonly url?: string;
              }[] = [
                ...(sessionAlive && item.sessionId
                  ? [
                      {
                        label: ctx.t("ui.detail.currentStatus"),
                        value: statusLabel,
                      },
                    ]
                  : []),
                ...(itemClaim
                  ? [
                      {
                        label: ctx.t("ui.detail.claimLock"),
                        value: ctx.t("ui.detail.claimLockValue", {
                          mode:
                            itemClaim.mode === "remote"
                              ? ctx.t("ui.detail.lockMode.remote")
                              : ctx.t("ui.detail.lockMode.local"),
                          holder: itemClaim.holderLabel,
                          sessionId: itemClaim.sessionId,
                          duration: formatHoldDuration(itemClaim.since, undefined, ctx.t),
                        }),
                        tone:
                          item.sessionId && itemClaim.sessionId === item.sessionId
                            ? ("brand" as const)
                            : ("warning" as const),
                      },
                    ]
                  : []),
                ...(item.pullRequest
                  ? [
                      {
                        label: "Pull Request",
                        value: `#${item.pullRequest.number}${item.pullRequest.title ? ` ${item.pullRequest.title}` : ""} (${formatPrStateLabel(item.pullRequest.state, ctx.t)})`,
                        tone: prStateTone(item.pullRequest.state),
                        url: item.pullRequest.url,
                      },
                    ]
                  : []),
                ...(sessionAlive && shortModel
                  ? [{ label: ctx.t("ui.detail.model"), value: shortModel, mono: true }]
                  : []),
                ...(sessionAlive && effectiveWorktree
                  ? [
                      {
                        label: ctx.t("ui.detail.worktreeBranch"),
                        value: activeWorktreeBranch ?? `issue-${item.number}`,
                        mono: true,
                      },
                    ]
                  : []),
              ];
              detailBlocks.push({
                type: "key-value",
                title:
                  sessionAlive && item.sessionId
                    ? ctx.t("ui.detail.sectionSession")
                    : ctx.t("ui.detail.sectionDelivery"),
                entries: sessionEntries,
              });
            }

            detailBlocks.push({
              type: "markdown",
              content: item.body.trim(),
              emptyMessage: ctx.t("ui.detail.emptyBody"),
            });

            const commentCount = item.commentsList?.length ?? item.commentsCount ?? 0;
            const commentsPendingHydration =
              (item.commentsCount ?? 0) > 0 && item.commentsList === undefined;

            if (commentCount > 0 || (item.commentsList && item.commentsList.length > 0)) {
              detailBlocks.push({
                type: "comments",
                title: ctx.t("ui.detail.discussionTitle", { count: commentCount }),
                loading: commentsPendingHydration,
                emptyMessage: commentsPendingHydration
                  ? ctx.t("ui.detail.commentsLoading")
                  : ctx.t("ui.detail.commentsEmpty"),
                ...(parsed
                  ? {
                      actions: [
                        {
                          id: "sync-issue",
                          label: ctx.t("ui.action.refreshComments"),
                          tooltip: ctx.t("ui.action.refreshCommentsTooltip"),
                          icon: "refresh-cw",
                          iconOnly: true,
                          variant: "ghost",
                          payload: { issueNumber: item.number },
                        },
                      ],
                    }
                  : {}),
                items: (item.commentsList ?? []).map((c) => {
                  const assocBadge = formatAuthorAssociation(c.authorAssociation, ctx.t);
                  return {
                    id: c.id,
                    author: `@${c.author}`,
                    timestamp: formatDateTime(c.createdAt),
                    ...(assocBadge ? { badge: assocBadge } : {}),
                    body: c.body,
                    ...(c.url ? { url: c.url } : {}),
                  };
                }),
              });
            }

            const detailBadges: PluginBadge[] = [
              ...item.labels.map((label) => ({ label })),
              ...(item.assignees ?? []).map((login) => ({
                label: `@${login}`,
              })),
            ];

            const subtitleParts = [
              parsed ? `${parsed.slug}#${item.number}` : `#${item.number}`,
              `@${item.author}`,
              formatDateTime(item.updatedAt),
            ];

            return {
              id: String(item.number),
              numberBadge: `#${item.number}`,
              statusTone,
              statusIcon,
              statusLabel,
              ...(statusPulse ? { statusPulse: true } : {}),
              title: item.title,
              meta: `@${item.author} · ${formatShortDate(item.updatedAt)}`,
              ...(commentCount > 0 ? { commentCount } : {}),
              url: item.url,
              ...(badges.length > 0 ? { badges } : {}),
              ...(actions.length > 0 ? { actions } : {}),
              detailSubtitle: subtitleParts.join(" · "),
              ...(detailBadges.length > 0 ? { detailBadges } : {}),
              detail: detailBlocks,
              ...(detailActions.length > 0 ? { detailActions } : {}),
              ...(commentsPendingHydration && parsed
                ? {
                    onSelectAction: {
                      id: "sync-issue",
                      label: ctx.t("ui.action.syncComments"),
                      silent: true,
                      payload: { issueNumber: item.number, silent: true },
                    },
                  }
                : {}),
            };
          };

          const pageDefaultSpec = parseModelSpec(ctx.config.defaultModel);
          const pageDefaultModelRef = pageDefaultSpec.model
            ? `${pageDefaultSpec.model.provider}/${pageDefaultSpec.model.id}`
            : undefined;
          const pageDefaultThinking = pageDefaultSpec.thinkingLevel;

          const blocks: PluginViewBlock[] = [];

          if (!parsed) {
            blocks.push({
              type: "notice",
              tone: "warning",
              title: ctx.t("ui.empty.noRepoTitle"),
              message: ctx.t("ui.empty.noRepoMessage"),
              actions: [
                {
                  id: "open-settings",
                  label: ctx.t("ui.action.openSettings"),
                  icon: "settings",
                  variant: "primary",
                },
              ],
            });
          } else if (issues.length === 0) {
            blocks.push({
              type: "empty",
              icon: "github",
              title: ctx.t("ui.empty.noIssuesTitle"),
              description: ctx.t("ui.empty.noIssuesDesc", { slug: parsed.slug }),
              actions: [
                {
                  id: "sync",
                  label: ctx.t("ui.action.syncNow"),
                  icon: "refresh-cw",
                  variant: "primary",
                },
              ],
            });
          } else if (activeTab === "all") {
            const groups = [
              { title: ctx.t("ui.group.ready"), list: readyList },
              { title: ctx.t("ui.group.inProgress"), list: activeList },
              { title: ctx.t("ui.group.done"), list: doneList },
              { title: ctx.t("ui.group.unavailable"), list: unavailableList },
            ];
            for (const group of groups) {
              const items = group.list
                .filter((e) => matchesQuery(e.issue))
                .map(toListItem);
              if (items.length > 0) {
                blocks.push({
                  type: "list",
                  title: `${group.title} (${items.length})`,
                  items,
                });
              }
            }
            if (blocks.length === 0) {
              blocks.push({
                type: "list",
                emptyMessage: q ? ctx.t("ui.list.emptyMatch") : ctx.t("ui.list.empty"),
                items: [],
              });
            }
          } else if (activeTab === "ready") {
            const readyItems = readyList
              .filter((e) => matchesQuery(e.issue))
              .map(toListItem);
            blocks.push({
              type: "list",
              emptyMessage: q
                ? ctx.t("ui.list.emptyReadyMatch")
                : ctx.t("ui.list.emptyReady"),
              items: readyItems,
              selectable: readyItems.length > 0,
              bulkActions: [
                {
                  id: "start-batch-team",
                  label: ctx.t("ui.bulk.teamLabel"),
                  tooltip: ctx.t("ui.bulk.teamTooltip"),
                  icon: "rocket",
                  variant: "primary",
                  launchOptions: {
                    title: ctx.t("ui.bulk.teamTitle"),
                    ...(pageDefaultModelRef ? { currentModel: pageDefaultModelRef } : {}),
                    ...(pageDefaultThinking ? { currentThinkingLevel: pageDefaultThinking } : {}),
                    defaultTeamMode: true,
                    defaultWorktree: pageDefaultUseWorktree,
                    defaultPermissionMode: ctx.config.defaultPermissionMode,
                    defaultPromptMode: ctx.config.promptMode,
                    minimalPromptLabel: ctx.t("ui.bulk.teamMinimalPrompt"),
                    extraFields: [
                      buildDeliveryTargetSelectField(pagePolicy.deliveryTarget, false, ctx.t),
                    ],
                    confirmLabel: ctx.t("ui.bulk.teamConfirm"),
                  },
                },
                {
                  id: "start-batch-separate",
                  label: ctx.t("ui.bulk.separateLabel"),
                  tooltip: ctx.t("ui.bulk.separateTooltip"),
                  icon: "git-branch",
                  variant: "default",
                  launchOptions: {
                    title: ctx.t("ui.bulk.separateTitle"),
                    ...(pageDefaultModelRef ? { currentModel: pageDefaultModelRef } : {}),
                    ...(pageDefaultThinking ? { currentThinkingLevel: pageDefaultThinking } : {}),
                    defaultTeamMode: ctx.config.defaultTeamMode,
                    defaultWorktree: pageDefaultUseWorktree,
                    hideBranchInput: true,
                    defaultPermissionMode: ctx.config.defaultPermissionMode,
                    defaultPromptMode: ctx.config.promptMode,
                    minimalPromptLabel: ctx.t("ui.bulk.separateMinimalPrompt"),
                    extraFields: [
                      buildDeliveryTargetSelectField(pagePolicy.deliveryTarget, false, ctx.t),
                    ],
                    confirmLabel: ctx.t("ui.bulk.separateConfirm"),
                  },
                },
              ],
            });
          } else if (activeTab === "in_progress") {
            const activeItems = activeList
              .filter((e) => matchesQuery(e.issue))
              .map(toListItem);
            blocks.push({
              type: "list",
              emptyMessage: q
                ? ctx.t("ui.list.emptyInProgressMatch")
                : ctx.t("ui.list.emptyInProgress"),
              items: activeItems,
            });
          } else if (activeTab === "done") {
            const doneItems = doneList
              .filter((e) => matchesQuery(e.issue))
              .map(toListItem);
            blocks.push({
              type: "list",
              emptyMessage: q
                ? ctx.t("ui.list.emptyDoneMatch")
                : ctx.t("ui.list.emptyDone"),
              items: doneItems,
            });
          } else {
            const filteredUnavail = unavailableList.filter((e) =>
              matchesQuery(e.issue),
            );
            const blockedItems = filteredUnavail
              .filter((e) => resolveUnavailableKind(e.issue) === "blocked")
              .map(toListItem);
            const closedItems = filteredUnavail
              .filter((e) => resolveUnavailableKind(e.issue) === "closed")
              .map(toListItem);

            if (blockedItems.length > 0) {
              blocks.push({
                type: "list",
                title: ctx.t("ui.group.blocked", { count: blockedItems.length }),
                items: blockedItems,
              });
            }
            if (closedItems.length > 0) {
              blocks.push({
                type: "list",
                title: ctx.t("ui.group.closed", { count: closedItems.length }),
                items: closedItems,
              });
            }
            if (blocks.length === 0) {
              blocks.push({
                type: "list",
                emptyMessage: q
                  ? ctx.t("ui.list.emptyUnavailableMatch")
                  : ctx.t("ui.list.emptyUnavailable"),
                items: [],
              });
            }
          }

          return {
            title: parsed ? parsed.slug : (projectLabel ?? "GitHub Issues"),
            subtitle: parsed
              ? lastSyncAt
                ? ctx.t("ui.header.syncedAt", {
                    time: new Date(lastSyncAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
                  })
                : undefined
              : ctx.t("ui.header.noRepo"),
            ...(parsed
              ? { externalUrl: `https://github.com/${parsed.slug}/issues` }
              : {}),
            updatedAt: lastSyncAt,
            headerActions: [
              {
                id: "start-auto",
                label: ctx.t("autoStart.title"),
                tooltip: ctx.t("ui.header.smartStartTooltip"),
                icon: "rocket",
                variant: "primary",
                launchOptions: {
                  title: parsed
                    ? ctx.t("ui.header.smartStartTitleWithRepo", {
                        slug: parsed.slug,
                        count: readyList.length,
                      })
                    : ctx.t("ui.header.smartStartTitle"),
                  ...(pageDefaultModelRef ? { currentModel: pageDefaultModelRef } : {}),
                  ...(pageDefaultThinking ? { currentThinkingLevel: pageDefaultThinking } : {}),
                  defaultTeamMode: ctx.config.defaultTeamMode,
                  defaultWorktree: pageDefaultUseWorktree,
                  defaultPermissionMode: ctx.config.defaultPermissionMode,
                  defaultPromptMode: ctx.config.promptMode,
                  minimalPromptLabel: resolveAutoStartInstruction(
                    ctx.config.autoStartPrompt,
                    app.uiLanguage?.(),
                  ),
                  extraFields: [
                    buildDeliveryTargetSelectField(pagePolicy.deliveryTarget, false, ctx.t),
                  ],
                  confirmLabel: ctx.t("ui.header.smartStartConfirm"),
                },
              },
              {
                id: "sync",
                label: ctx.t("ui.action.sync"),
                icon: "refresh-cw",
                variant: "default",
                disabled: !parsed,
              },
              {
                id: "open-settings",
                label: ctx.t("ui.action.settings"),
                tooltip: ctx.t("ui.action.settingsTooltip"),
                icon: "settings",
                iconOnly: true,
                variant: "ghost",
              },
            ],
            ...(parsed
              ? {
                  filters: {
                    searchPlaceholder: ctx.t("ui.filter.searchPlaceholder"),
                    activeTab,
                    tabs: [
                      { value: "all", label: ctx.t("ui.filter.all"), count: issues.length },
                      { value: "ready", label: ctx.t("ui.group.ready"), count: readyList.length },
                      { value: "in_progress", label: ctx.t("ui.group.inProgress"), count: activeList.length },
                      { value: "done", label: ctx.t("ui.group.done"), count: doneList.length },
                      { value: "unavailable", label: ctx.t("ui.group.unavailable"), count: unavailableList.length },
                    ],
                  },
                }
              : {}),
            blocks,
          };
        },
        async onAction(actionId, payload, viewCtx) {
          if (actionId === "open-settings") {
            return {
              ok: true,
              refresh: false,
              navigate: { kind: "plugin-settings", pluginId: "github-issues" },
            };
          }
          if (actionId === "sync") {
            const res = await syncIssues(viewCtx.workspaceCwd);
            return {
              ok: res.ok,
              message: res.message,
              tone: res.ok ? "success" : "danger",
            };
          }
          if (actionId === "sync-issue") {
            const num = Number(payload.issueNumber);
            if (!Number.isInteger(num) || num <= 0) {
              return { ok: false, message: ctx.t("common.invalidIssueNumber"), tone: "danger" };
            }
            const silent = Boolean(payload.silent);
            const res = await syncIssueDetail(num, viewCtx.workspaceCwd);
            return {
              ok: res.ok,
              ...(silent && res.ok
                ? {}
                : {
                    message: res.message,
                    tone: res.ok ? "success" : "warning",
                  }),
            };
          }
          if (actionId === "start-auto") {
            const model =
              payload.model === null ? null : parseModelArg(payload.model);
            const deliveryTarget = parseDeliveryTarget(
              payload.deliveryTarget ?? payload.delivery,
            );
            return startAutoWork(viewCtx.workspaceCwd, {
              ...(readOperatorInitiated(payload) ? { operatorInitiated: true } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(typeof payload.thinkingLevel === "string" &&
              payload.thinkingLevel.trim()
                ? { thinkingLevel: payload.thinkingLevel.trim() }
                : {}),
              ...(typeof payload.teamMode === "boolean"
                ? { teamMode: payload.teamMode }
                : {}),
              ...(typeof payload.worktree === "boolean"
                ? { worktree: payload.worktree }
                : {}),
              ...(typeof payload.worktreeBranch === "string"
                ? { worktreeBranch: payload.worktreeBranch }
                : {}),
              ...(typeof payload.permissionMode === "string" &&
              payload.permissionMode.trim()
                ? { permissionMode: payload.permissionMode.trim() }
                : {}),
              ...(payload.promptMode === "minimal" || payload.promptMode === "full"
                ? { promptMode: payload.promptMode }
                : {}),
              ...(deliveryTarget ? { deliveryTarget } : {}),
              ...(typeof payload.extraPrompt === "string"
                ? { extraPrompt: payload.extraPrompt }
                : {}),
            });
          }
          if (actionId === "start-batch-team" || actionId === "start-batch-separate") {
            const nums = parseIssueNumberList(
              payload.selectedIds ?? payload.issueNumbers ?? payload.numbers,
            );
            if (nums.length === 0) {
              return { ok: false, message: ctx.t("ui.actionError.selectOne"), tone: "warning" };
            }
            const model =
              payload.model === null ? null : parseModelArg(payload.model);
            const deliveryTarget = parseDeliveryTarget(
              payload.deliveryTarget ?? payload.delivery,
            );
            return startBatchWorkOnIssues(nums, viewCtx.workspaceCwd, {
              ...(readOperatorInitiated(payload) ? { operatorInitiated: true } : {}),
              mode: actionId === "start-batch-separate" ? "per-issue" : "team-session",
              ...(model !== undefined ? { model } : {}),
              ...(typeof payload.thinkingLevel === "string" &&
              payload.thinkingLevel.trim()
                ? { thinkingLevel: payload.thinkingLevel.trim() }
                : {}),
              ...(typeof payload.teamMode === "boolean"
                ? { teamMode: payload.teamMode }
                : {}),
              ...(typeof payload.worktree === "boolean"
                ? { worktree: payload.worktree }
                : {}),
              ...(typeof payload.worktreeBranch === "string"
                ? { worktreeBranch: payload.worktreeBranch }
                : {}),
              ...(typeof payload.permissionMode === "string" &&
              payload.permissionMode.trim()
                ? { permissionMode: payload.permissionMode.trim() }
                : {}),
              ...(payload.promptMode === "minimal" || payload.promptMode === "full"
                ? { promptMode: payload.promptMode }
                : {}),
              ...(deliveryTarget ? { deliveryTarget } : {}),
              ...(typeof payload.extraPrompt === "string"
                ? { extraPrompt: payload.extraPrompt }
                : {}),
            });
          }
          if (actionId === "start-work") {
            const num = Number(payload.issueNumber);
            if (!Number.isInteger(num) || num <= 0) {
              return { ok: false, message: ctx.t("common.invalidIssueNumber"), tone: "danger" };
            }
            const model =
              payload.model === null ? null : parseModelArg(payload.model);
            const deliveryTarget = parseDeliveryTarget(
              payload.deliveryTarget ?? payload.delivery,
            );
            return startWorkOnIssue(num, viewCtx.workspaceCwd, {
              ...(readOperatorInitiated(payload) ? { operatorInitiated: true } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(typeof payload.thinkingLevel === "string" &&
              payload.thinkingLevel.trim()
                ? { thinkingLevel: payload.thinkingLevel.trim() }
                : {}),
              ...(typeof payload.teamMode === "boolean"
                ? { teamMode: payload.teamMode }
                : {}),
              ...(typeof payload.worktree === "boolean"
                ? { worktree: payload.worktree }
                : {}),
              ...(typeof payload.worktreeBranch === "string"
                ? { worktreeBranch: payload.worktreeBranch }
                : {}),
              ...(typeof payload.permissionMode === "string" &&
              payload.permissionMode.trim()
                ? { permissionMode: payload.permissionMode.trim() }
                : {}),
              ...(payload.promptMode === "minimal" || payload.promptMode === "full"
                ? { promptMode: payload.promptMode }
                : {}),
              ...(deliveryTarget ? { deliveryTarget } : {}),
              ...(typeof payload.extraPrompt === "string"
                ? { extraPrompt: payload.extraPrompt }
                : {}),
              ...(payload.forceClaim === true ? { forceClaim: true } : {}),
            });
          }
          if (
            actionId === "claim-acquire" ||
            actionId === "claim-handover" ||
            actionId === "claim-release"
          ) {
            const num = Number(payload.issueNumber);
            if (!Number.isInteger(num) || num <= 0) {
              return { ok: false, message: ctx.t("common.invalidIssueNumber"), tone: "danger" };
            }
            const parsed = resolveRepoForCwd(viewCtx.workspaceCwd);
            if (!parsed) {
              return {
                ok: false,
                message: ctx.t("common.repoNotDetected"),
                tone: "warning",
              };
            }
            const policy = await getEffectivePolicy(parsed.slug);
            const issues = await loadIssues(parsed.slug);
            const target = issues.find((i) => i.number === num);
            const ownerSessionId =
              claimEngine.resolveSessionOwnerId(viewCtx.activeSessionId) ??
              target?.sessionId ??
              "manual-ui";

            if (actionId === "claim-acquire") {
              const res = await acquireLegacyClaim({
                repo: parsed,
                issueNumber: num,
                sessionId: ownerSessionId,
                policy,
                ...(target ? { issueLabels: target.labels } : {}),
                ...(viewCtx.workspaceCwd ? { worktree: viewCtx.workspaceCwd, cwd: viewCtx.workspaceCwd } : {}),
              });
              if (res.ok) {
                await bindClaimedIssueToSession(
                  parsed,
                  num,
                  ownerSessionId,
                  res.claim,
                );
              }
              app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
              return {
                ok: res.ok,
                message: res.message,
                tone: res.ok ? "success" : "warning",
              };
            }
            if (actionId === "claim-handover") {
              const res = await handoverLegacyClaim({
                repo: parsed,
                issueNumber: num,
                sessionId: ownerSessionId,
                policy,
                ...(viewCtx.workspaceCwd
                  ? { worktree: viewCtx.workspaceCwd, cwd: viewCtx.workspaceCwd }
                  : {}),
                force: payload.force === true,
              });
              if (res.ok) {
                await bindClaimedIssueToSession(
                  parsed,
                  num,
                  ownerSessionId,
                  res.claim,
                );
              }
              app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
              return {
                ok: res.ok,
                message: res.message,
                tone: res.ok ? "success" : "warning",
              };
            }
            const res = await releaseLegacyClaim({
              repo: parsed,
              issueNumber: num,
              sessionId: ownerSessionId,
              policy,
              ...(viewCtx.workspaceCwd ? { cwd: viewCtx.workspaceCwd } : {}),
              force: payload.force === true,
            });
            app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
            return {
              ok: res.ok,
              message: res.message,
              tone: res.ok ? "success" : "warning",
            };
          }
          if (actionId === "configure-session") {
            const num = Number(payload.issueNumber);
            if (!Number.isInteger(num) || num <= 0) {
              return { ok: false, message: ctx.t("common.invalidIssueNumber"), tone: "danger" };
            }
            const model = parseModelArg(payload.model);
            const deliveryTarget = parseDeliveryTarget(
              payload.deliveryTarget ?? payload.delivery,
            );
            return configureIssueSession(num, viewCtx.workspaceCwd, {
              ...(readOperatorInitiated(payload) ? { operatorInitiated: true } : {}),
              ...(model ? { model } : payload.model === null ? { model: null } : {}),
              ...(typeof payload.thinkingLevel === "string" &&
              payload.thinkingLevel.trim()
                ? { thinkingLevel: payload.thinkingLevel.trim() }
                : {}),
              ...(typeof payload.teamMode === "boolean"
                ? { teamMode: payload.teamMode }
                : {}),
              ...(typeof payload.worktree === "boolean"
                ? { worktree: payload.worktree }
                : {}),
              ...(typeof payload.permissionMode === "string" &&
              payload.permissionMode.trim()
                ? { permissionMode: payload.permissionMode.trim() }
                : {}),
              ...(deliveryTarget ? { deliveryTarget } : {}),
            });
          }
          if (actionId === "open-session") {
            const sessionId = String(payload.sessionId ?? "").trim();
            if (!sessionId) {
              return { ok: false, message: ctx.t("ui.actionError.noSession"), tone: "warning" };
            }
            const live = app.sessions.get?.(sessionId);
            if (hasLiveSessionLookup && (!live || live.status === "disposed")) {
              return {
                ok: false,
                message: ctx.t("ui.actionError.sessionClosed"),
                tone: "warning",
              };
            }
            if (live?.archived) {
              app.sessions.unarchive?.(sessionId);
            }
            const resolvedCwd =
              live?.projectCwd ??
              (typeof payload.cwd === "string" && payload.cwd.trim()
                ? payload.cwd.trim()
                : undefined) ??
              live?.cwd ??
              viewCtx.workspaceCwd;
            return {
              ok: true,
              refresh: Boolean(live?.archived),
              navigate: {
                kind: "session",
                sessionId,
                ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
              },
            };
          }
          if (actionId === "open-pr") {
            const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "";
            if (!rawUrl) {
              return { ok: false, message: ctx.t("ui.actionError.noPr"), tone: "warning" };
            }
            return {
              ok: true,
              refresh: false,
              navigate: { kind: "url", url: rawUrl },
            };
          }
          if (actionId === "mark-done") {
            const num = Number(payload.issueNumber);
            return markIssueStatus(num, "done", viewCtx.workspaceCwd);
          }
          if (actionId === "reopen-issue") {
            const num = Number(payload.issueNumber);
            return markIssueStatus(num, "open", viewCtx.workspaceCwd);
          }
          return {
            ok: false,
            message: ctx.t("ui.actionError.unknown", { actionId }),
            tone: "warning",
          };
        },
      };

      // Legacy `github.issues` ui.page removed; desktop renders the unified native Issues view.
      void page;

      const syncCmd: CommandDefinition = {
        id: "github.sync",
        domain: "github",
        action: "sync",
        kind: "command",
        cwdFromShell: true,
        description: "Sync issues from a project's GitHub remote or configured repo",
        inputSchema: {
          type: "object",
          properties: {
            cwd: {
              type: "string",
              format: "local-path",
              description: "Optional project directory to detect GitHub remote",
            },
          },
        },
        handler: (p) =>
          syncIssues(typeof p.cwd === "string" ? p.cwd : undefined),
      };

      const listCmd: CommandDefinition = {
        id: "github.issues",
        domain: "github",
        action: "issues",
        kind: "query",
        cwdFromShell: true,
        description: "List locally synced GitHub issues",
        inputSchema: {
          type: "object",
          properties: {
            cwd: {
              type: "string",
              format: "local-path",
              description: "Optional project directory to detect GitHub remote",
            },
            status: {
              type: "string",
              enum: ["open", "in_progress", "done"],
              description: "Optional local work status filter",
            },
          },
        },
        handler: async (p) => {
          const parsed = resolveRepoForCwd(
            typeof p.cwd === "string" ? p.cwd : undefined,
          );
          const all = await loadIssues(parsed?.slug);
          const status = typeof p.status === "string" ? p.status : undefined;
          return status ? all.filter((i) => i.workStatus === status) : all;
        },
      };

      const resolveClaimToolName = (): "issue_claim" | "github_issue_claim" =>
        issueBoardActive() ? "issue_claim" : "github_issue_claim";

      interface BridgeClaimRecord {
        readonly issueId: string;
        readonly providerId: string;
        readonly key: string;
        readonly refKey: string;
        readonly refName: string;
        readonly mode: "git-ref" | "local";
        readonly ownerToken: string;
        readonly sessionId: string;
        readonly holder: string;
        readonly host: string;
        readonly acquiredAt: string;
        readonly since?: string;
        readonly expiresAt: string;
        readonly worktree?: string;
        readonly branch?: string;
        readonly paths?: readonly string[];
        readonly takeoverFrom?: string;
        readonly kind?: "work" | "triage";
        readonly commitSha?: string;
        readonly objectType?: "commit" | "tag";
        readonly tool?: string;
      }

      interface BridgeClaimService {
        claim(input: Record<string, unknown>): Promise<{
          readonly ok: boolean;
          readonly message: string;
          readonly code?: string;
          readonly claim?: BridgeClaimRecord;
          readonly previousClaim?: BridgeClaimRecord;
          readonly conflictHolder?: BridgeClaimRecord;
          readonly takenOverFrom?: BridgeClaimRecord;
          readonly extra?: Readonly<Record<string, unknown>>;
          readonly mode?: string;
        }>;
        release(input: Record<string, unknown>): Promise<{
          readonly ok: boolean;
          readonly message: string;
          readonly code?: string;
          readonly claim?: BridgeClaimRecord;
          readonly previousClaim?: BridgeClaimRecord;
          readonly conflictHolder?: BridgeClaimRecord;
          readonly extra?: Readonly<Record<string, unknown>>;
        }>;
        getClaim(input: Record<string, unknown>): Promise<BridgeClaimRecord | undefined>;
        listClaims(input: Record<string, unknown>): Promise<BridgeClaimRecord[]>;
        mirrorProviderClaim(input: Record<string, unknown>): Promise<void>;
      }

      const issueBoardClaimService = (): BridgeClaimService | undefined => {
        if (!issueBoardActive()) return undefined;
        const svc = ctx.tryService<BridgeClaimService>("issue.board");
        return svc && typeof svc.claim === "function" ? svc : undefined;
      };

      const mirrorLegacyClaimToIssueBoard = async (
        repo: ParsedRepo,
        issueNumber: number,
        claim: IssueClaimRecord | undefined,
        cwd?: string,
      ): Promise<void> => {
        const svc = issueBoardClaimService();
        if (!svc || !claim) return;
        const cached = claimPolicyCache.get(repo.slug.toLowerCase());
        const prefix = cached?.prefix ?? DEFAULT_CLAIM_REF_PREFIX;
        const refKey = `${prefix}${issueNumber}`;
        const key = githubIssueKey(repo.slug, issueNumber);
        try {
          await svc.mirrorProviderClaim({
            issueId: `github:${key}`,
            providerId: "github",
            key,
            refKey,
            refName: `refs/${refKey}`,
            cwd: cwd ?? claim.worktree ?? "",
            claim: snapshotFromLegacyClaim(claim),
          });
        } catch {
          // The legacy store remains usable on its own; mirroring is best-effort.
        }
      };

      const removeLegacyClaimFromIssueBoard = async (
        repo: ParsedRepo,
        issueNumber: number,
        cwd?: string,
      ): Promise<void> => {
        const svc = issueBoardClaimService();
        if (!svc) return;
        const key = githubIssueKey(repo.slug, issueNumber);
        try {
          await svc.mirrorProviderClaim({
            issueId: `github:${key}`,
            providerId: "github",
            key,
            ...(cwd ? { cwd } : {}),
            remove: true,
          });
        } catch {
          // Mirror cleanup is best-effort.
        }
      };

      const acquireLegacyClaim = async (
        input: AcquireClaimInput,
      ): Promise<ClaimOperationResult> => {
        const res = await claimEngine.acquireClaim(input);
        if (res.ok) {
          await mirrorLegacyClaimToIssueBoard(
            input.repo,
            input.issueNumber,
            res.claim,
            input.cwd ?? input.worktree,
          );
        }
        return res;
      };

      const handoverLegacyClaim = async (
        input: HandoverClaimInput,
      ): Promise<ClaimOperationResult> => {
        const res = await claimEngine.handoverClaim(input);
        if (res.ok) {
          await mirrorLegacyClaimToIssueBoard(
            input.repo,
            input.issueNumber,
            res.claim,
            input.cwd ?? input.worktree,
          );
        }
        return res;
      };

      const renewLegacyClaim = async (
        input: RenewClaimInput,
      ): Promise<ClaimOperationResult> => {
        const res = await claimEngine.renewClaim(input);
        if (res.ok && res.renewed === true && res.claim) {
          await mirrorLegacyClaimToIssueBoard(
            input.repo,
            input.issueNumber,
            res.claim,
            input.cwd,
          );
        }
        return res;
      };

      const releaseLegacyClaim = async (
        input: ReleaseClaimInput,
      ): Promise<ClaimOperationResult> => {
        const res = await claimEngine.releaseClaim(input);
        if (res.ok) {
          await removeLegacyClaimFromIssueBoard(
            input.repo,
            input.issueNumber,
            input.cwd,
          );
        }
        return res;
      };

      const legacyClaimFromBridge = (
        claim: BridgeClaimRecord,
        repoSlug: string,
        issueNumber: number,
      ): IssueClaimRecord => ({
        issueNumber,
        repoSlug,
        mode: claim.mode === "git-ref" ? "remote" : "local",
        ownerToken: claim.ownerToken,
        holderLabel: claim.holder,
        sessionId: claim.sessionId,
        ...(claim.worktree ? { worktree: claim.worktree } : {}),
        ...(claim.branch ? { branch: claim.branch } : {}),
        ...(claim.paths && claim.paths.length > 0 ? { paths: claim.paths } : {}),
        acquiredAt: claim.acquiredAt,
        since: claim.since ?? claim.acquiredAt,
        ...(claim.commitSha ? { commitSha: claim.commitSha } : {}),
        ...(claim.objectType ? { objectType: claim.objectType } : {}),
        tool: claim.tool ?? "mira",
        ...(claim.host ? { host: claim.host } : {}),
        expiresAt: claim.expiresAt,
        ...(claim.takeoverFrom ? { takeoverFrom: claim.takeoverFrom } : {}),
        kind: claim.kind ?? "work",
      });

      const snapshotFromLegacyClaim = (claim: IssueClaimRecord) => ({
        ownerToken: claim.ownerToken,
        sessionId: claim.sessionId,
        holder: claim.holderLabel,
        ...(claim.host ? { host: claim.host } : {}),
        mode: claim.mode === "remote" ? ("git-ref" as const) : ("local" as const),
        acquiredAt: claim.acquiredAt,
        since: claim.since,
        ...(claim.expiresAt ? { expiresAt: claim.expiresAt } : {}),
        ...(claim.worktree ? { worktree: claim.worktree } : {}),
        ...(claim.branch ? { branch: claim.branch } : {}),
        ...(claim.paths && claim.paths.length > 0 ? { paths: [...claim.paths] } : {}),
        ...(claim.takeoverFrom ? { takeoverFrom: claim.takeoverFrom } : {}),
        ...(claim.kind ? { kind: claim.kind } : {}),
        ...(claim.commitSha ? { commitSha: claim.commitSha } : {}),
        ...(claim.objectType ? { objectType: claim.objectType } : {}),
        ...(claim.tool ? { tool: claim.tool } : {}),
      });

      const legacyClaimCode = (code: string | undefined): string => {
        if (!code) return "REMOTE_ERROR";
        if (code === "claim_error") return "REMOTE_ERROR";
        if (code === "already_claimed") return "ALREADY_CLAIMED";
        if (code === "not_owner") return "NOT_OWNER";
        if (code === "not_claimed") return "NOT_CLAIMED";
        if (code === "lease_expired") return "LEASE_EXPIRED";
        if (code === "claim_changed") return "CLAIM_CHANGED";
        if (code === "claim_cas_unavailable") return "CLAIM_CAS_UNAVAILABLE";
        if (code === "claims_disabled") return "CLAIMS_DISABLED";
        return code.toUpperCase();
      };

      const claimServiceCwd = async (cwd: string | undefined): Promise<string> => {
        const work = await forwardGithubWorkspace(cwd);
        if (work) return work.cwd;
        const trimmed = cwd?.trim();
        if (trimmed) return trimmed;
        return ctx.config.defaultWorkspace ?? process.cwd();
      };

      const legacySnapshotToRecord = (
        snapshot: {
          readonly ownerToken: string;
          readonly sessionId: string;
          readonly holder: string;
          readonly host?: string;
          readonly mode: "git-ref" | "local";
          readonly acquiredAt: string;
          readonly since?: string;
          readonly expiresAt?: string;
          readonly worktree?: string;
          readonly branch?: string;
          readonly paths?: readonly string[];
          readonly takeoverFrom?: string;
          readonly kind?: "work" | "triage";
          readonly commitSha?: string;
          readonly objectType?: "commit" | "tag";
          readonly tool?: string;
        },
        repoSlug: string,
        issueNumber: number,
      ): IssueClaimRecord => ({
        issueNumber,
        repoSlug,
        mode: snapshot.mode === "git-ref" ? "remote" : "local",
        ownerToken: snapshot.ownerToken,
        holderLabel: snapshot.holder,
        sessionId: snapshot.sessionId,
        ...(snapshot.worktree ? { worktree: snapshot.worktree } : {}),
        ...(snapshot.branch ? { branch: snapshot.branch } : {}),
        ...(snapshot.paths && snapshot.paths.length > 0
          ? { paths: snapshot.paths }
          : {}),
        acquiredAt: snapshot.acquiredAt,
        since: snapshot.since ?? snapshot.acquiredAt,
        ...(snapshot.commitSha ? { commitSha: snapshot.commitSha } : {}),
        ...(snapshot.objectType ? { objectType: snapshot.objectType } : {}),
        tool: snapshot.tool ?? "mira",
        ...(snapshot.host ? { host: snapshot.host } : {}),
        ...(snapshot.expiresAt ? { expiresAt: snapshot.expiresAt } : {}),
        ...(snapshot.takeoverFrom ? { takeoverFrom: snapshot.takeoverFrom } : {}),
        ...(snapshot.kind ? { kind: snapshot.kind } : {}),
      });

      const invokeIssueBoard = async <T>(
        commandId: string,
        params: Record<string, unknown>,
      ): Promise<T | undefined> => {
        if (!issueBoardActive()) return undefined;
        const invoke = app.commands?.invoke;
        if (!invoke) return undefined;
        try {
          return await invoke<T>(commandId, params);
        } catch {
          return undefined;
        }
      };

      const forwardGithubWorkspace = async (
        cwd: string | undefined,
      ): Promise<{ readonly cwd: string; readonly slug: string } | undefined> => {
        if (!issueBoardActive()) return undefined;
        const parsed = resolveRepoForCwd(cwd);
        if (!parsed) return undefined;
        const work = await resolveIssueWorkspaceCwd(parsed, cwd);
        if ("error" in work) return undefined;
        return { cwd: work.cwd, slug: parsed.slug };
      };

      const forwardGithubTarget = async (
        cwd: string | undefined,
        issueNumber: number,
      ): Promise<{ readonly cwd: string; readonly id: string; readonly key: string } | undefined> => {
        if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
          return undefined;
        }
        const workspace = await forwardGithubWorkspace(cwd);
        if (!workspace) return undefined;
        const key = `${workspace.slug}#${issueNumber}`;
        return { cwd: workspace.cwd, id: `github:${key}`, key };
      };

      const startCmd: CommandDefinition = {
        id: "github.start",
        domain: "github",
        action: "start",
        kind: "command",
        cwdFromShell: true,
        automationAction: true,
        safeguardOverrides: [
          "ignoreBlocked",
          "ignoreParent",
          "takeover",
          "forceClaim",
          "allowOverlap",
          "fromTriage",
        ],
        description: "Start a Mira session for a synced GitHub issue",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            cwd: { type: "string", format: "local-path", description: "Optional workspace path override" },
            model: {
              type: "string",
              format: "model-ref",
              description: "Optional model reference (provider/model[:effort]); restricted to the lead candidate pool; single-run override is disabled by default; omit to let Mira choose from the candidate pool",
            },
            teamMode: {
              type: "boolean",
              description: "Enable or disable Team Mode for the session (default follows plugin defaultTeamMode)",
            },
            rigor: {
              type: "string",
              enum: ["strict"],
              description: "Optional upward-only rigor raise (strict)",
            },
            shape: {
              type: "string",
              enum: VALID_TEAM_SHAPES,
              description: "Optional explicit team shape (solo | delegate | boost | swarm | milestone)",
            },
            worktree: {
              type: "boolean",
              description: "Whether to use an isolated git worktree branch",
            },
            branch: {
              type: "string",
              description: "Suggested git worktree branch name",
            },
            permission: {
              type: "string",
              format: "permission-mode",
              enum: ["review", "default", "auto", "turbo"],
              description: "Session permission mode override",
            },
            promptMode: {
              type: "string",
              enum: ["minimal", "full"],
              description:
                "Issue prompt verbosity: minimal sends concise GitHub Issue #<number> reference (default); full attaches body & recent comments",
            },
            delivery: {
              type: "string",
              enum: [...DELIVERY_TARGETS],
              description:
                "Delivery target: `auto` (merge only when rules, judge, and your merge habit all pass; else stop at PR) or `pr` (open PR only). Legacy values are mapped.",
            },
            deliveryTarget: {
              type: "string",
              enum: [...DELIVERY_TARGETS],
              description: "Alias for --delivery",
            },
            prompt: {
              type: "string",
              format: "multiline",
              description: "Optional extra instructions appended to the issue prompt",
            },
            forceClaim: {
              type: "boolean",
              description:
                "Force take over an existing claim lock held by another session or host",
            },
            takeover: {
              type: "boolean",
              description:
                "Explicitly take over an expired claim lease (recorded as takeover-from and notified)",
            },
            fromTriage: {
              type: "string",
              description:
                "Triage session id whose triage claim converts in place to the work claim",
            },
            paths: {
              type: "string",
              description:
                "Optional comma-separated file/directory prefixes to check overlap before starting",
            },
            allowOverlap: {
              type: "string",
              description:
                "Explicit justification to proceed when paths overlap with shared files",
            },
            ignoreBlocked: {
              type: "string",
              description:
                "Explicit justification to proceed when open blockedBy dependencies exist",
            },
            ignoreParent: {
              type: "string",
              description:
                "Explicit justification to start a parent issue that still has open native sub-issues",
            },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const modelSpec = parseModelSpec(p.model);
          const rawTeamMode = p.teamMode ?? p["team-mode"];
          const teamMode =
            typeof rawTeamMode === "boolean"
              ? rawTeamMode
              : rawTeamMode === "true"
                ? true
                : rawTeamMode === "false"
                  ? false
                  : undefined;
          const rigor = p.rigor === "strict" ? ("strict" as const) : undefined;
          const rawShape = typeof p.shape === "string" ? p.shape.trim() : undefined;
          const shape = isValidTeamShape(rawShape) ? rawShape : undefined;
          const worktree =
            typeof p.worktree === "boolean"
              ? p.worktree
              : p.worktree === "true"
                ? true
                : p.worktree === "false"
                  ? false
                  : undefined;
          const promptMode =
            p.promptMode === "minimal" || p.promptMode === "full"
              ? p.promptMode
              : undefined;
          const deliveryTarget = parseDeliveryTarget(
            p.deliveryTarget ?? p["delivery-target"] ?? p.delivery,
          );
          const rawForceClaim = p.forceClaim ?? p["force-claim"];
          const forceClaim =
            rawForceClaim === true || rawForceClaim === "true";
          const takeover = p.takeover === true || p.takeover === "true";
          const fromTriageRaw = p.fromTriage ?? p["from-triage"];
          // Legacy `requireAutoLabel` parameter from older automations is silently ignored.
          const paths = p.paths !== undefined ? parsePathsInput(p.paths) : undefined;
          const allowOverlapRaw = p.allowOverlap ?? p["allow-overlap"];
          const ignoreBlockedRaw = p.ignoreBlocked ?? p["ignore-blocked"];
          const ignoreParentRaw = p.ignoreParent ?? p["ignore-parent"];
          if (!rigor && !shape) {
            const target = await forwardGithubTarget(cwd, num);
            if (target) {
              const forwarded = await invokeIssueBoard<unknown>("issue.start", {
                cwd: target.cwd,
                provider: "github",
                id: target.id,
                mode: "single",
                ...(typeof p.model === "string" && p.model.trim()
                  ? { model: p.model.trim() }
                  : {}),
                ...(teamMode !== undefined ? { teamMode } : {}),
                ...(worktree !== undefined ? { worktree } : {}),
                ...(typeof p.permission === "string"
                  ? { permissionMode: p.permission }
                  : {}),
                ...(promptMode ? { promptMode } : {}),
                ...(deliveryTarget ? { deliveryTarget } : {}),
                ...(typeof p.prompt === "string" ? { prompt: p.prompt } : {}),
                ...(typeof p.branch === "string" ? { branch: p.branch } : {}),
                ...(forceClaim ? { forceClaim: true } : {}),
                ...(takeover ? { takeover: true } : {}),
                ...(typeof fromTriageRaw === "string" && fromTriageRaw.trim()
                  ? { fromTriage: fromTriageRaw.trim() }
                  : {}),
                ...(paths && paths.length > 0 ? { paths } : {}),
                ...(typeof allowOverlapRaw === "string" && allowOverlapRaw.trim()
                  ? { allowOverlap: allowOverlapRaw.trim() }
                  : {}),
                ...(typeof ignoreBlockedRaw === "string" &&
                ignoreBlockedRaw.trim()
                  ? { ignoreBlocked: true }
                  : {}),
                ...(typeof ignoreParentRaw === "string" &&
                ignoreParentRaw.trim()
                  ? { ignoreParent: true }
                  : {}),
              });
              if (forwarded !== undefined) return forwarded;
            }
          }
          return startWorkOnIssue(num, cwd, {
            ...(modelSpec.model ? { model: modelSpec.model } : {}),
            ...(modelSpec.thinkingLevel
              ? { thinkingLevel: modelSpec.thinkingLevel }
              : {}),
            ...(teamMode !== undefined ? { teamMode } : {}),
            ...(rigor ? { rigor } : {}),
            ...(shape ? { shape } : {}),
            ...(worktree !== undefined ? { worktree } : {}),
            ...(typeof p.branch === "string" ? { worktreeBranch: p.branch } : {}),
            ...(typeof p.permission === "string"
              ? { permissionMode: p.permission }
              : {}),
            ...(promptMode ? { promptMode } : {}),
            ...(deliveryTarget ? { deliveryTarget } : {}),
            ...(typeof p.prompt === "string" ? { extraPrompt: p.prompt } : {}),
            ...(forceClaim ? { forceClaim: true } : {}),
            ...(takeover ? { takeover: true } : {}),
            ...(typeof fromTriageRaw === "string" && fromTriageRaw.trim()
              ? { fromTriage: fromTriageRaw.trim() }
              : {}),
            ...(paths && paths.length > 0 ? { paths } : {}),
            ...(typeof allowOverlapRaw === "string" && allowOverlapRaw.trim()
              ? { allowOverlap: allowOverlapRaw.trim() }
              : {}),
            ...(typeof ignoreBlockedRaw === "string" && ignoreBlockedRaw.trim()
              ? { ignoreBlocked: ignoreBlockedRaw.trim() }
              : {}),
            ...(typeof ignoreParentRaw === "string" && ignoreParentRaw.trim()
              ? { ignoreParent: ignoreParentRaw.trim() }
              : {}),
          });
        },
      };

      const triageCmd: CommandDefinition = {
        id: "github.triage",
        domain: "github",
        action: "triage",
        kind: "command",
        cwdFromShell: true,
        automationAction: true,
        description:
          "Start a triage session for a GitHub issue under a 30-minute triage claim (skipped when the issue is already claimed), without creating a worktree",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            cwd: { type: "string", format: "local-path", description: "Optional repository path override" },
            model: {
              type: "string",
              format: "model-ref",
              description: "Optional model reference (provider/model[:effort]); restricted to the lead candidate pool; single-run override is disabled by default; omit to let Mira choose from the candidate pool",
            },
            teamMode: {
              type: "boolean",
              description: "Enable or disable Team Mode for the triage session",
            },
            rigor: {
              type: "string",
              enum: ["strict"],
              description: "Optional upward-only rigor raise (strict)",
            },
            shape: {
              type: "string",
              enum: VALID_TEAM_SHAPES,
              description: "Optional explicit team shape (solo | delegate | boost | swarm | milestone)",
            },
            permission: {
              type: "string",
              format: "permission-mode",
              enum: ["review", "default", "auto", "turbo"],
              description: "Session permission mode override",
            },
            prompt: {
              type: "string",
              format: "multiline",
              description: "Optional extra instructions appended to the triage prompt",
            },
            promptFile: {
              type: "string",
              description:
                "Optional repo-relative prompt template file (supports {{issue.number}}, {{issue.title}}, {{issue.url}}, {{marker}})",
            },
            marker: {
              type: "string",
              description: `Optional triage comment marker (default ${DEFAULT_TRIAGE_MARKER})`,
            },
            askStart: {
              type: "boolean",
              description:
                "Whether to ask the user if work should start immediately after triage (default true)",
            },
            askTimeoutSeconds: {
              type: "integer",
              description:
                "Timeout in seconds before the post-triage ask defaults to not starting (10-3600, default 60)",
            },
            replyCommentId: {
              type: "string",
              description:
                "Optional ID of a new reply comment: continue the session that triaged the issue before instead of starting a new one. In automations use {{item.data.replyCommentId}}; empty starts a new session",
            },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const modelRaw = typeof p.model === "string" ? p.model : undefined;
          const modelSpec = parseModelSpec(p.model);
          const rawTeamMode = p.teamMode ?? p["team-mode"];
          const teamMode =
            typeof rawTeamMode === "boolean"
              ? rawTeamMode
              : rawTeamMode === "true"
                ? true
                : rawTeamMode === "false"
                  ? false
                  : undefined;
          const rigor = p.rigor === "strict" ? ("strict" as const) : undefined;
          const rawShape = typeof p.shape === "string" ? p.shape.trim() : undefined;
          const shape = isValidTeamShape(rawShape) ? rawShape : undefined;
          const rawPromptFile = p.promptFile ?? p["prompt-file"];
          const promptFile =
            typeof rawPromptFile === "string" && rawPromptFile.trim()
              ? rawPromptFile.trim()
              : undefined;
          const rawAskStart = p.askStart ?? p["ask-start"];
          const askStart =
            typeof rawAskStart === "boolean"
              ? rawAskStart
              : rawAskStart === "true"
                ? true
                : rawAskStart === "false"
                  ? false
                  : undefined;
          const rawAskTimeout = p.askTimeoutSeconds ?? p["ask-timeout-seconds"];
          const askTimeoutSeconds =
            rawAskTimeout !== undefined && rawAskTimeout !== ""
              ? Number(rawAskTimeout)
              : undefined;
          const replyCommentId = String(p.replyCommentId ?? p["reply-comment-id"] ?? "").trim();
          if (replyCommentId && !/^\d+$/.test(replyCommentId)) {
            return {
              ok: false,
              message: ctx.t("triage.invalidCommentId", { id: replyCommentId }),
              tone: "danger" as const,
            };
          }
          const continuation = replyCommentId
            ? await continueTriageSession(
                num,
                cwd,
                replyCommentId,
                typeof p.marker === "string" && p.marker.trim() ? p.marker.trim() : undefined,
              )
            : undefined;
          if (continuation && "result" in continuation) return continuation.result;
          if (
            !rigor &&
            !shape &&
            !promptFile &&
            askStart === undefined &&
            askTimeoutSeconds === undefined
          ) {
            const target = await forwardGithubTarget(cwd, num);
            if (target) {
              const forwarded = await invokeIssueBoard<unknown>("issue.triage", {
                cwd: target.cwd,
                provider: "github",
                id: target.id,
                ...(typeof p.model === "string" && p.model.trim()
                  ? { model: p.model.trim() }
                  : {}),
                ...(teamMode !== undefined ? { teamMode } : {}),
                ...(typeof p.permission === "string"
                  ? { permissionMode: p.permission }
                  : {}),
                ...(typeof p.prompt === "string" ? { prompt: p.prompt } : {}),
                ...(typeof p.marker === "string" && p.marker.trim()
                  ? { marker: p.marker.trim() }
                  : {}),
              });
              if (forwarded !== undefined) {
                return recordTriageFallback(forwarded, replyCommentId, continuation);
              }
            }
          }
          const started = await triageIssue(num, cwd, {
            ...(modelRaw ? { modelRaw } : {}),
            ...(modelSpec.model ? { model: modelSpec.model } : {}),
            ...(modelSpec.thinkingLevel
              ? { thinkingLevel: modelSpec.thinkingLevel }
              : {}),
            ...(teamMode !== undefined ? { teamMode } : {}),
            ...(rigor ? { rigor } : {}),
            ...(shape ? { shape } : {}),
            ...(typeof p.permission === "string"
              ? { permissionMode: p.permission }
              : {}),
            ...(typeof p.prompt === "string" ? { extraPrompt: p.prompt } : {}),
            ...(promptFile ? { promptFile } : {}),
            ...(typeof p.marker === "string" && p.marker.trim()
              ? { marker: p.marker.trim() }
              : {}),
            ...(askStart !== undefined ? { askStart } : {}),
            ...(askTimeoutSeconds !== undefined ? { askTimeoutSeconds } : {}),
          });
          return recordTriageFallback(started, replyCommentId, continuation);
        },
      };

      const startAutoCmd: CommandDefinition = {
        id: "github.start-auto",
        domain: "github",
        action: "start-auto",
        kind: "command",
        destructive: true,
        cwdFromShell: true,
        description:
          "Start a Mira session without picking a specific issue so the agent selects one or more issues automatically",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string", format: "local-path", description: "Optional workspace path override" },
            model: {
              type: "string",
              description: "Optional model reference (provider/model); restricted to the lead candidate pool; single-run override is disabled by default; omit to let Mira choose from the candidate pool",
            },
            teamMode: {
              type: "boolean",
              description: "Enable or disable Team Mode for the session",
            },
            worktree: {
              type: "boolean",
              description: "Whether to use an isolated git worktree branch (default follows plugin useWorktree, which defaults to true)",
            },
            branch: {
              type: "string",
              description: "Optional git worktree branch name",
            },
            permission: {
              type: "string",
              enum: ["review", "default", "auto", "turbo"],
              description: "Session permission mode override",
            },
            promptMode: {
              type: "string",
              enum: ["minimal", "full"],
              description:
                "minimal sends the concise auto-start prompt (default); full attaches the current ready issue list",
            },
            delivery: {
              type: "string",
              enum: [...DELIVERY_TARGETS],
              description:
                "Delivery target: `auto` (merge only when rules, judge, and your merge habit all pass; else stop at PR) or `pr` (open PR only). Legacy values are mapped.",
            },
            deliveryTarget: {
              type: "string",
              enum: [...DELIVERY_TARGETS],
              description: "Alias for --delivery",
            },
            prompt: {
              type: "string",
              description: "Optional extra instructions appended to the auto-start prompt",
            },
          },
        },
        handler: async (p) => {
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const model = parseModelArg(p.model);
          const rawTeamMode = p.teamMode ?? p["team-mode"];
          const teamMode =
            typeof rawTeamMode === "boolean"
              ? rawTeamMode
              : rawTeamMode === "true"
                ? true
                : rawTeamMode === "false"
                  ? false
                  : undefined;
          const worktree =
            typeof p.worktree === "boolean"
              ? p.worktree
              : p.worktree === "true"
                ? true
                : p.worktree === "false"
                  ? false
                  : undefined;
          const rawPromptMode = p.promptMode ?? p["prompt-mode"];
          const promptMode =
            rawPromptMode === "minimal" || rawPromptMode === "full"
              ? rawPromptMode
              : undefined;
          const deliveryTarget = parseDeliveryTarget(
            p.deliveryTarget ?? p["delivery-target"] ?? p.delivery,
          );
          {
            const workspace = await forwardGithubWorkspace(cwd);
            if (workspace) {
              const forwarded = await invokeIssueBoard<unknown>("issue.start", {
                cwd: workspace.cwd,
                provider: "github",
                mode: "smart",
                ...(typeof p.model === "string" && p.model.trim()
                  ? { model: p.model.trim() }
                  : {}),
                ...(teamMode !== undefined ? { teamMode } : {}),
                ...(worktree !== undefined ? { worktree } : {}),
                ...(typeof p.permission === "string"
                  ? { permissionMode: p.permission }
                  : {}),
                ...(promptMode ? { promptMode } : {}),
                ...(deliveryTarget ? { deliveryTarget } : {}),
                ...(typeof p.prompt === "string" ? { prompt: p.prompt } : {}),
                ...(typeof p.branch === "string" ? { branch: p.branch } : {}),
              });
              if (forwarded !== undefined) return forwarded;
            }
          }
          return startAutoWork(cwd, {
            ...(model ? { model } : {}),
            ...(teamMode !== undefined ? { teamMode } : {}),
            ...(worktree !== undefined ? { worktree } : {}),
            ...(typeof p.branch === "string" ? { worktreeBranch: p.branch } : {}),
            ...(typeof p.permission === "string"
              ? { permissionMode: p.permission }
              : {}),
            ...(promptMode ? { promptMode } : {}),
            ...(deliveryTarget ? { deliveryTarget } : {}),
            ...(typeof p.prompt === "string" ? { extraPrompt: p.prompt } : {}),
          });
        },
      };

      const startBatchCmd: CommandDefinition = {
        id: "github.start-batch",
        domain: "github",
        action: "start-batch",
        kind: "command",
        destructive: true,
        cwdFromShell: true,
        description:
          "Start work on a batch of GitHub issues (either in one coordinated team session or one session per issue)",
        positionalArgs: ["numbers"],
        inputSchema: {
          type: "object",
          properties: {
            numbers: {
              type: "string",
              description:
                "Comma-separated issue numbers (e.g. 12,15,18). Omit to pick from ready issues using --limit/--label",
            },
            mode: {
              type: "string",
              enum: ["team-session", "per-issue"],
              description:
                "Batch execution mode: team-session (single coordinated session, default) or per-issue (separate session per issue)",
            },
            limit: {
              type: "integer",
              description: "Maximum number of ready issues to pick when numbers are omitted",
            },
            label: {
              type: "string",
              description: "Optional label filter when auto-picking ready issues",
            },
            cwd: { type: "string", format: "local-path", description: "Optional workspace path override" },
            model: {
              type: "string",
              description: "Optional model reference (provider/model); restricted to the lead candidate pool; single-run override is disabled by default; omit to let Mira choose from the candidate pool",
            },
            teamMode: {
              type: "boolean",
              description: "Enable or disable Team Mode",
            },
            rigor: {
              type: "string",
              enum: ["strict"],
              description: "Optional upward-only rigor raise (strict)",
            },
            shape: {
              type: "string",
              enum: VALID_TEAM_SHAPES,
              description: "Optional explicit team shape",
            },
            worktree: {
              type: "boolean",
              description: "Whether to use isolated git worktree branches",
            },
            branch: {
              type: "string",
              description: "Optional branch name (only used in team-session mode)",
            },
            permission: {
              type: "string",
              enum: ["review", "default", "auto", "turbo"],
              description: "Session permission mode override",
            },
            promptMode: {
              type: "string",
              enum: ["minimal", "full"],
              description: "Issue prompt verbosity (minimal or full)",
            },
            delivery: {
              type: "string",
              enum: [...DELIVERY_TARGETS],
              description:
                "Delivery target: `auto` (merge only when rules, judge, and your merge habit all pass; else stop at PR) or `pr` (open PR only). Legacy values are mapped.",
            },
            deliveryTarget: {
              type: "string",
              enum: [...DELIVERY_TARGETS],
              description: "Alias for --delivery",
            },
            prompt: {
              type: "string",
              description: "Optional extra instructions appended to the batch prompt",
            },
          },
        },
        handler: async (p) => {
          const nums = parseIssueNumberList(p.numbers);
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const mode =
            p.mode === "per-issue" ? "per-issue" : "team-session";
          const limitNum = p.limit !== undefined ? Number(p.limit) : undefined;
          const limit =
            limitNum !== undefined && Number.isInteger(limitNum) && limitNum > 0
              ? limitNum
              : undefined;
          const label = typeof p.label === "string" ? p.label : undefined;
          const modelSpec = parseModelSpec(p.model);
          const rawTeamMode = p.teamMode ?? p["team-mode"];
          const teamMode =
            typeof rawTeamMode === "boolean"
              ? rawTeamMode
              : rawTeamMode === "true"
                ? true
                : rawTeamMode === "false"
                  ? false
                  : undefined;
          const worktree =
            typeof p.worktree === "boolean"
              ? p.worktree
              : p.worktree === "true"
                ? true
                : p.worktree === "false"
                  ? false
                  : undefined;
          const rawPromptMode = p.promptMode ?? p["prompt-mode"];
          const promptMode =
            rawPromptMode === "minimal" || rawPromptMode === "full"
              ? rawPromptMode
              : undefined;
          const deliveryTarget = parseDeliveryTarget(
            p.deliveryTarget ?? p["delivery-target"] ?? p.delivery,
          );
          const rigor = p.rigor === "strict" ? ("strict" as const) : undefined;
          const shape = isValidTeamShape(p.shape) ? p.shape : undefined;
          if (!rigor && !shape) {
            const workspace = await forwardGithubWorkspace(cwd);
            if (workspace) {
              const ids = nums.map((num) => `github:${workspace.slug}#${num}`);
              const forwarded = await invokeIssueBoard<unknown>("issue.start", {
                cwd: workspace.cwd,
                provider: "github",
                mode: "batch",
                batchMode: mode,
                ...(ids.length > 0 ? { ids } : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(label ? { label } : {}),
                ...(typeof p.model === "string" && p.model.trim()
                  ? { model: p.model.trim() }
                  : {}),
                ...(teamMode !== undefined ? { teamMode } : {}),
                ...(worktree !== undefined ? { worktree } : {}),
                ...(typeof p.branch === "string" ? { branch: p.branch } : {}),
                ...(typeof p.permission === "string"
                  ? { permissionMode: p.permission }
                  : {}),
                ...(promptMode ? { promptMode } : {}),
                ...(deliveryTarget ? { deliveryTarget } : {}),
                ...(typeof p.prompt === "string" ? { prompt: p.prompt } : {}),
              });
              if (forwarded !== undefined) return forwarded;
            }
          }
          return startBatchWorkOnIssues(nums, cwd, {
            mode,
            ...(limit !== undefined ? { limit } : {}),
            ...(label ? { label } : {}),
            ...(modelSpec.model ? { model: modelSpec.model } : {}),
            ...(modelSpec.thinkingLevel
              ? { thinkingLevel: modelSpec.thinkingLevel }
              : {}),
            ...(teamMode !== undefined ? { teamMode } : {}),
            ...(rigor ? { rigor } : {}),
            ...(shape ? { shape } : {}),
            ...(worktree !== undefined ? { worktree } : {}),
            ...(typeof p.branch === "string" ? { worktreeBranch: p.branch } : {}),
            ...(typeof p.permission === "string"
              ? { permissionMode: p.permission }
              : {}),
            ...(promptMode ? { promptMode } : {}),
            ...(deliveryTarget ? { deliveryTarget } : {}),
            ...(typeof p.prompt === "string" ? { extraPrompt: p.prompt } : {}),
          });
        },
      };

      const configureCmd: CommandDefinition = {
        id: "github.configure",
        domain: "github",
        action: "configure",
        kind: "command",
        cwdFromShell: true,
        description:
          "Update model, worktree mode, or permission mode for an in-progress GitHub issue session",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
            model: {
              type: "string",
              description: "Model reference (provider/model); restricted to the lead candidate pool; single-run override is disabled by default; omit to let Mira choose from the candidate pool",
            },
            teamMode: {
              type: "boolean",
              description: "Enable or disable Team Mode for the session",
            },
            worktree: {
              type: "boolean",
              description: "Enable or disable Agent worktree mode (before worktree creation)",
            },
            permission: {
              type: "string",
              enum: ["review", "default", "auto", "turbo"],
              description: "Session permission mode",
            },
            delivery: {
              type: "string",
              enum: [...DELIVERY_TARGETS],
              description:
                "Session delivery target: `auto` or `pr`. Legacy values are mapped.",
            },
            deliveryTarget: {
              type: "string",
              enum: [...DELIVERY_TARGETS],
              description: "Alias for --delivery",
            },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const model = parseModelArg(p.model);
          const rawTeamMode = p.teamMode ?? p["team-mode"];
          const teamMode =
            typeof rawTeamMode === "boolean"
              ? rawTeamMode
              : rawTeamMode === "true"
                ? true
                : rawTeamMode === "false"
                  ? false
                  : undefined;
          const worktree =
            typeof p.worktree === "boolean"
              ? p.worktree
              : p.worktree === "true"
                ? true
                : p.worktree === "false"
                  ? false
                  : undefined;
          const deliveryTarget = parseDeliveryTarget(
            p.deliveryTarget ?? p["delivery-target"] ?? p.delivery,
          );
          return configureIssueSession(num, cwd, {
            ...(model ? { model } : {}),
            ...(teamMode !== undefined ? { teamMode } : {}),
            ...(worktree !== undefined ? { worktree } : {}),
            ...(typeof p.permission === "string"
              ? { permissionMode: p.permission }
              : {}),
            ...(deliveryTarget ? { deliveryTarget } : {}),
          });
        },
      };

      const doneCmd: CommandDefinition = {
        id: "github.done",
        domain: "github",
        action: "done",
        kind: "command",
        cwdFromShell: true,
        description: "Mark a synced GitHub issue as locally completed",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
          },
        },
        handler: async (p) =>
          markIssueStatus(
            Number(p.number),
            "done",
            typeof p.cwd === "string" ? p.cwd : undefined,
          ),
      };

      const reopenCmd: CommandDefinition = {
        id: "github.reopen",
        domain: "github",
        action: "reopen",
        kind: "command",
        cwdFromShell: true,
        description: "Move a completed GitHub issue back to ready-to-start",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
          },
        },
        handler: async (p) =>
          markIssueStatus(
            Number(p.number),
            "open",
            typeof p.cwd === "string" ? p.cwd : undefined,
          ),
      };

      const showCmd: CommandDefinition = {
        id: "github.show",
        domain: "github",
        action: "show",
        kind: "query",
        cwdFromShell: true,
        description:
          "Inspect a GitHub issue with full Markdown body and optional synced comments",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            cwd: {
              type: "string",
              format: "local-path",
              description: "Optional project directory to detect GitHub remote",
            },
            sync: {
              type: "boolean",
              description: "Fetch fresh issue details and comments from GitHub",
            },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const shouldSync =
            p.sync === true || p.sync === "true";
          if (shouldSync) {
            const res = await syncIssueDetail(num, cwd);
            if (res.issue) return res.issue;
            throw new Error(res.message);
          }
          const parsed = resolveRepoForCwd(cwd);
          const all = await loadIssues(parsed?.slug);
          const found = all.find((i) => i.number === num);
          if (found) return found;
          const fetched = await syncIssueDetail(num, cwd);
          if (fetched.issue) return fetched.issue;
          throw new Error(fetched.message);
        },
      };

      const prCmd: CommandDefinition = {
        id: "github.pr",
        domain: "github",
        action: "pr",
        kind: "command",
        cwdFromShell: true,
        description:
          "Inspect, sync, manually link, or unlink a Pull Request for a synced GitHub issue",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            cwd: {
              type: "string",
              format: "local-path",
              description: "Optional project directory to detect GitHub remote",
            },
            link: {
              type: "string",
              description: "Optional GitHub Pull Request URL to bind manually",
            },
            unlink: {
              type: "boolean",
              description: "Remove the Pull Request currently linked to the issue",
            },
            sync: {
              type: "boolean",
              description: "Refresh Pull Request status from GitHub API",
            },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwd);
          const linkRaw = typeof p.link === "string" ? p.link.trim() : "";
          if (linkRaw) {
            const parsedPr = parseGithubPrUrl(linkRaw);
            if (!parsedPr) {
              return {
                ok: false,
                message: ctx.t("pr.invalidUrl"),
                tone: "danger" as const,
              };
            }
            const repoSlug = parsed?.slug ?? parsedPr.slug;
            const attached = await attachPullRequestToIssue(
              num,
              {
                number: parsedPr.number,
                url: parsedPr.url,
                state: "open",
                updatedAt: Date.now(),
              },
              repoSlug,
              { notify: false },
            );
            if (!attached) {
              return {
                ok: false,
                message: ctx.t("common.issueNotFound", { number: num }),
                tone: "danger" as const,
              };
            }
            const refreshed = await refreshIssuePullRequest(num, repoSlug, cwd, {
              notify: false,
            });
            return {
              ok: true,
              issueNumber: num,
              pullRequest: refreshed ?? attached.pullRequest,
              message: ctx.t("pr.linked", { prNumber: parsedPr.number, number: num }),
            };
          }
          const shouldUnlink = p.unlink === true || p.unlink === "true";
          if (shouldUnlink) {
            const repoSlug = parsed?.slug;
            const removed = await withRepoLock(repoSlug, async () => {
              const issues = await loadIssues(repoSlug);
              const found = issues.find((i) => i.number === num);
              if (!found) return null;
              const { pullRequest: prev, ...rest } = found;
              if (prev) {
                await saveIssues(
                  issues.map((i) => (i.number === num ? rest : i)),
                  repoSlug,
                );
              }
              return { issue: rest, prev };
            });
            if (!removed) {
              return {
                ok: false,
                message: ctx.t("common.issueNotFound", { number: num }),
                tone: "danger" as const,
              };
            }
            for (const sid of removed.issue.sessionIds ??
              (removed.issue.sessionId ? [removed.issue.sessionId] : [])) {
              await syncSessionMetadataForSession(sid, repoSlug);
            }
            app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
            return {
              ok: true,
              issueNumber: num,
              pullRequest: null,
              message: removed.prev
                ? ctx.t("pr.unlinked", { number: num, prNumber: removed.prev.number })
                : ctx.t("pr.noneLinked", { number: num }),
            };
          }
          const shouldSync = p.sync === true || p.sync === "true";
          if (shouldSync) {
            const refreshed = await refreshIssuePullRequest(num, parsed?.slug, cwd, {
              notify: false,
            });
            return {
              ok: Boolean(refreshed),
              issueNumber: num,
              pullRequest: refreshed ?? null,
              message: refreshed
                ? ctx.t("pr.synced", {
                    number: num,
                    prNumber: refreshed.number,
                    state: formatPrStateLabel(refreshed.state, ctx.t),
                  })
                : ctx.t("pr.notDetected", { number: num }),
            };
          }
          const all = await loadIssues(parsed?.slug);
          const found = all.find((i) => i.number === num);
          if (!found) {
            return { ok: false, message: ctx.t("common.issueNotFound", { number: num }) };
          }
          return {
            ok: Boolean(found.pullRequest),
            issueNumber: num,
            sessionId: found.sessionId ?? null,
            pullRequest: found.pullRequest ?? null,
            message: found.pullRequest
              ? ctx.t("pr.alreadyLinked", {
                  number: num,
                  prNumber: found.pullRequest.number,
                  url: found.pullRequest.url,
                })
              : ctx.t("pr.noneLinked", { number: num }),
          };
        },
      };

      const coerceOptBool = (val: unknown): boolean | undefined => {
        if (typeof val === "boolean") return val;
        if (val === "true" || val === "1") return true;
        if (val === "false" || val === "0") return false;
        return undefined;
      };

      const claimStatusCmd: CommandDefinition = {
        id: "github.claim.status",
        domain: "github",
        action: "claim.status",
        aliases: ["claims"],
        kind: "query",
        cwdFromShell: true,
        description:
          "Inspect the claim lock of a specific GitHub issue or list all active claims in the repository",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          properties: {
            number: {
              type: "integer",
              description: "Optional GitHub issue number (omit to list all active claims)",
            },
            cwd: {
              type: "string",
              format: "local-path",
              description: "Optional project directory to detect GitHub remote",
            },
          },
        },
        handler: async (p) => {
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwd);
          if (!parsed) {
            return { ok: false, message: ctx.t("common.repoNotDetected") };
          }
          const policy = await getEffectivePolicy(parsed.slug);
          const num =
            p.number !== undefined ? Number(p.number) : undefined;
          const bridgeService = issueBoardClaimService();
          if (bridgeService) {
            const serviceCwd = await claimServiceCwd(cwd);
            if (num !== undefined && Number.isInteger(num) && num > 0) {
              try {
                const claim = await bridgeService.getClaim({
                  cwd: serviceCwd,
                  id: `github:${parsed.slug}#${num}`,
                  provider: "github",
                });
                return {
                  ok: true,
                  repo: parsed.slug,
                  claimMode: policy.claimMode,
                  issueNumber: num,
                  claimed: Boolean(claim),
                  claim: claim
                    ? legacyClaimFromBridge(claim, parsed.slug, num)
                    : null,
                };
              } catch (error) {
                return {
                  ok: false,
                  repo: parsed.slug,
                  claimMode: policy.claimMode,
                  issueNumber: num,
                  claimed: false,
                  claim: null,
                  error: error instanceof Error ? error.message : String(error),
                };
              }
            }
            try {
              const active = await bridgeService.listClaims({
                cwd: serviceCwd,
                provider: "github",
              });
              const claims = active
                .filter((claim) => {
                  const key = parseGithubIssueKey(claim.key);
                  return (
                    key !== undefined &&
                    key.slug.toLowerCase() === parsed.slug.toLowerCase()
                  );
                })
                .flatMap((claim) => {
                  const key = parseGithubIssueKey(claim.key);
                  return key
                    ? [
                        legacyClaimFromBridge(
                          claim,
                          parsed.slug,
                          key.issueNumber,
                        ),
                      ]
                    : [];
                })
                .sort((a, b) => a.issueNumber - b.issueNumber);
              return {
                ok: true,
                repo: parsed.slug,
                claimMode: policy.claimMode,
                count: claims.length,
                claims,
              };
            } catch (error) {
              return {
                ok: false,
                repo: parsed.slug,
                claimMode: policy.claimMode,
                count: 0,
                claims: [],
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }
          if (num !== undefined && Number.isInteger(num) && num > 0) {
            const res = await claimEngine.getClaim(parsed, num, policy, {
              fresh: true,
            });
            return {
              ok: res.ok,
              repo: parsed.slug,
              claimMode: policy.claimMode,
              issueNumber: num,
              claimed: Boolean(res.claim),
              claim: res.claim,
              ...(res.error ? { error: res.error } : {}),
            };
          }
          const listed = await claimEngine.listClaims(parsed, policy, {
            fresh: true,
          });
          const claims = [...listed.claims.values()].sort(
            (a, b) => a.issueNumber - b.issueNumber,
          );
          return {
            ok: listed.ok,
            repo: parsed.slug,
            claimMode: policy.claimMode,
            count: claims.length,
            claims,
            ...(listed.error ? { error: listed.error } : {}),
          };
        },
      };

      const claimAcquireCmd: CommandDefinition = {
        id: "github.claim.acquire",
        domain: "github",
        action: "claim.acquire",
        kind: "command",
        cwdFromShell: true,
        description:
          "Atomically acquire a claim lock on a GitHub issue for a session",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            session: {
              type: "string",
              description: "Owner session identifier (defaults to cli)",
            },
            cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
            worktree: {
              type: "string",
              format: "local-path",
              description: "Optional active git worktree directory",
            },
            branch: {
              type: "string",
              description: "Optional git branch name",
            },
            paths: {
              type: "string",
              description:
                "Optional comma-separated file/directory prefixes to check overlap before claiming",
            },
            allowOverlap: {
              type: "string",
              description: "Justification to proceed when shared paths overlap",
            },
            ignoreBlocked: {
              type: "string",
              description: "Justification to proceed when open blockers exist",
            },
            ignoreParent: {
              type: "string",
              description: "Justification to claim a parent issue with open sub-issues",
            },
            force: {
              type: "boolean",
              description: "Force reclaim when explicitly instructed",
            },
            takeover: {
              type: "boolean",
              description:
                "Explicitly take over an expired claim lease (recorded as takeover-from and notified)",
            },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwd);
          if (!parsed) {
            return { ok: false, message: ctx.t("common.repoNotDetected") };
          }
          const policy = await getEffectivePolicy(parsed.slug);
          const issues = await loadIssues(parsed.slug);
          const found = issues.find((i) => i.number === num);
          const sessionId =
            typeof p.session === "string" && p.session.trim()
              ? p.session.trim()
              : found?.sessionId ?? "cli";
          const allowOverlapRaw = p.allowOverlap ?? p["allow-overlap"];
          const ignoreBlockedRaw = p.ignoreBlocked ?? p["ignore-blocked"];
          const ignoreParentRaw = p.ignoreParent ?? p["ignore-parent"];
          const bridgeService = issueBoardClaimService();
          if (bridgeService) {
            const serviceCwd = await claimServiceCwd(cwd);
            const paths =
              p.paths !== undefined ? parsePathsInput(p.paths) : undefined;
            const worktree =
              typeof p.worktree === "string" && p.worktree.trim()
                ? p.worktree.trim()
                : cwd;
            try {
              const res = await bridgeService.claim({
                cwd: serviceCwd,
                id: `github:${parsed.slug}#${num}`,
                provider: "github",
                sessionId,
                ...(paths && paths.length > 0 ? { paths } : {}),
                ...(worktree ? { worktree } : {}),
                ...(typeof p.branch === "string" && p.branch.trim()
                  ? { branch: p.branch.trim() }
                  : {}),
                ...(typeof allowOverlapRaw === "string" && allowOverlapRaw.trim()
                  ? { allowOverlap: allowOverlapRaw.trim() }
                  : {}),
                ...(typeof ignoreBlockedRaw === "string" && ignoreBlockedRaw.trim()
                  ? { ignoreBlocked: ignoreBlockedRaw.trim() }
                  : {}),
                ...(typeof ignoreParentRaw === "string" && ignoreParentRaw.trim()
                  ? { ignoreParent: ignoreParentRaw.trim() }
                  : {}),
                ...(coerceOptBool(p.force) ? { force: true } : {}),
                ...(coerceOptBool(p.takeover) ? { takeover: true } : {}),
              });
              if (!res.ok || !res.claim) {
                const holder = res.conflictHolder ?? res.claim ?? res.previousClaim;
                return {
                  ok: false,
                  code: legacyClaimCode(res.code),
                  message: res.message,
                  ...(holder
                    ? {
                        conflictHolder: legacyClaimFromBridge(
                          holder,
                          parsed.slug,
                          num,
                        ),
                      }
                    : {}),
                  ...(res.extra ?? {}),
                };
              }
              const legacyClaim = legacyClaimFromBridge(
                res.claim,
                parsed.slug,
                num,
              );
              await bindClaimedIssueToSession(
                parsed,
                num,
                sessionId,
                legacyClaim,
              );
              app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
              const takenOverFrom = res.takenOverFrom
                ? legacyClaimFromBridge(res.takenOverFrom, parsed.slug, num)
                : res.claim.takeoverFrom && res.previousClaim
                  ? legacyClaimFromBridge(res.previousClaim, parsed.slug, num)
                  : undefined;
              if (takenOverFrom) {
                app.notify({
                  title: ctx.t("start.takeoverTitle"),
                  message: ctx.t("start.takeoverMessage", {
                    number: num,
                    holder: takenOverFrom.holderLabel,
                    sessionId: takenOverFrom.sessionId,
                  }),
                  tone: "warning",
                });
              }
              return {
                ok: true,
                mode: legacyClaim.mode,
                message: res.message,
                claim: legacyClaim,
                ...(takenOverFrom ? { takenOverFrom } : {}),
              };
            } catch (error) {
              return {
                ok: false,
                code: "REMOTE_ERROR",
                message: error instanceof Error ? error.message : String(error),
              };
            }
          }
          const res = await acquireLegacyClaim({
            repo: parsed,
            issueNumber: num,
            sessionId,
            policy,
            ...(found ? { issueLabels: found.labels } : {}),
            ...(typeof p.worktree === "string" && p.worktree.trim()
              ? { worktree: p.worktree.trim() }
              : cwd
                ? { worktree: cwd }
                : {}),
            ...(typeof p.branch === "string" && p.branch.trim()
              ? { branch: p.branch.trim() }
              : {}),
            ...(p.paths !== undefined ? { paths: parsePathsInput(p.paths) } : {}),
            ...(typeof allowOverlapRaw === "string" && allowOverlapRaw.trim()
              ? { allowOverlap: allowOverlapRaw.trim() }
              : {}),
            ...(typeof ignoreBlockedRaw === "string" && ignoreBlockedRaw.trim()
              ? { ignoreBlocked: ignoreBlockedRaw.trim() }
              : {}),
            ...(typeof ignoreParentRaw === "string" && ignoreParentRaw.trim()
              ? { ignoreParent: ignoreParentRaw.trim() }
              : {}),
            ...(coerceOptBool(p.force) ? { force: true } : {}),
            ...(coerceOptBool(p.takeover) ? { takeover: true } : {}),
            ...(cwd ? { cwd } : {}),
          });
          if (res.ok) {
            await bindClaimedIssueToSession(parsed, num, sessionId, res.claim);
            app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
            if (res.takenOverFrom) {
              app.notify({
                title: ctx.t("start.takeoverTitle"),
                message: ctx.t("start.takeoverMessage", {
                  number: num,
                  holder: res.takenOverFrom.holderLabel,
                  sessionId: res.takenOverFrom.sessionId,
                }),
                tone: "warning",
              });
            }
          }
          return res;
        },
      };

      const claimHandoverCmd: CommandDefinition = {
        id: "github.claim.handover",
        domain: "github",
        action: "claim.handover",
        kind: "command",
        cwdFromShell: true,
        description:
          "Atomically transfer an existing GitHub issue claim lock to another session or worktree",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            session: {
              type: "string",
              description: "Target session identifier receiving the claim",
            },
            fromToken: {
              type: "string",
              description: "Optional previous owner token when handing over manually",
            },
            cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
            worktree: {
              type: "string",
              format: "local-path",
              description: "Updated git worktree directory",
            },
            branch: {
              type: "string",
              description: "Updated git branch name",
            },
            force: {
              type: "boolean",
              description: "Force takeover without matching previous token",
            },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwd);
          if (!parsed) {
            return { ok: false, message: ctx.t("common.repoNotDetected") };
          }
          const policy = await getEffectivePolicy(parsed.slug);
          const issues = await loadIssues(parsed.slug);
          const found = issues.find((i) => i.number === num);
          const sessionId =
            typeof p.session === "string" && p.session.trim()
              ? p.session.trim()
              : found?.sessionId ?? "cli";
          const fromTokenRaw = p.fromToken ?? p["from-token"];
          const bridgeService = issueBoardClaimService();
          if (bridgeService) {
            const serviceCwd = await claimServiceCwd(cwd);
            const force = coerceOptBool(p.force) === true;
            let fromToken =
              typeof fromTokenRaw === "string" && fromTokenRaw.trim()
                ? fromTokenRaw.trim()
                : undefined;
            if (!fromToken && !force) {
              const current = await bridgeService
                .getClaim({
                  cwd: serviceCwd,
                  id: `github:${parsed.slug}#${num}`,
                  provider: "github",
                })
                .catch(() => undefined);
              if (current) {
                const lookupCwd =
                  cwd ??
                  (typeof p.worktree === "string" && p.worktree.trim()
                    ? p.worktree.trim()
                    : undefined) ??
                  current.worktree;
                const stored = await claimEngine.getStoredToken(parsed.slug, num, {
                  ...(lookupCwd ? { cwd: lookupCwd } : {}),
                  sessionId: current.sessionId,
                });
                fromToken = stored?.ownerToken;
                if (!fromToken) {
                  const legacyCurrent = legacyClaimFromBridge(
                    current,
                    parsed.slug,
                    num,
                  );
                  return {
                    ok: false,
                    code: "NOT_OWNER",
                    message: ctx.t("claims.notOwnerHandover", {
                      number: num,
                      holder: legacyCurrent.holderLabel,
                      sessionId: legacyCurrent.sessionId,
                    }),
                    conflictHolder: legacyCurrent,
                  };
                }
              }
            }
            try {
              const res = await bridgeService.claim({
                cwd: serviceCwd,
                id: `github:${parsed.slug}#${num}`,
                provider: "github",
                sessionId,
                handover: true,
                ...(fromToken ? { fromToken } : {}),
                ...(typeof p.worktree === "string" && p.worktree.trim()
                  ? { worktree: p.worktree.trim() }
                  : {}),
                ...(typeof p.branch === "string" && p.branch.trim()
                  ? { branch: p.branch.trim() }
                  : {}),
                ...(force ? { force: true } : {}),
              });
              if (!res.ok || !res.claim) {
                const legacyConflict =
                  res.conflictHolder ?? res.claim ?? res.previousClaim;
                return {
                  ok: false,
                  code: legacyClaimCode(res.code),
                  message: res.message,
                  ...(legacyConflict
                    ? {
                        conflictHolder: legacyClaimFromBridge(
                          legacyConflict,
                          parsed.slug,
                          num,
                        ),
                      }
                    : {}),
                  ...(res.extra ?? {}),
                };
              }
              const legacyClaim = legacyClaimFromBridge(
                res.claim,
                parsed.slug,
                num,
              );
              await bindClaimedIssueToSession(
                parsed,
                num,
                sessionId,
                legacyClaim,
              );
              app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
              return {
                ok: true,
                mode: legacyClaim.mode,
                message: res.message,
                claim: legacyClaim,
              };
            } catch (error) {
              return {
                ok: false,
                code: "REMOTE_ERROR",
                message: error instanceof Error ? error.message : String(error),
              };
            }
          }
          const res = await handoverLegacyClaim({
            repo: parsed,
            issueNumber: num,
            sessionId,
            policy,
            ...(typeof fromTokenRaw === "string" && fromTokenRaw.trim()
              ? { fromToken: fromTokenRaw.trim() }
              : {}),
            ...(typeof p.worktree === "string" && p.worktree.trim()
              ? { worktree: p.worktree.trim() }
              : {}),
            ...(typeof p.branch === "string" && p.branch.trim()
              ? { branch: p.branch.trim() }
              : {}),
            ...(cwd ? { cwd } : {}),
            ...(coerceOptBool(p.force) ? { force: true } : {}),
          });
          if (res.ok) {
            await bindClaimedIssueToSession(parsed, num, sessionId, res.claim);
            app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
          }
          return res;
        },
      };

      const claimReleaseCmd: CommandDefinition = {
        id: "github.claim.release",
        domain: "github",
        action: "claim.release",
        kind: "command",
        cwdFromShell: true,
        description: "Release a held GitHub issue claim lock",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            session: {
              type: "string",
              description: "Optional owner session identifier",
            },
            token: {
              type: "string",
              description: "Optional owner token",
            },
            cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
            force: {
              type: "boolean",
              description: "Force release regardless of current owner",
            },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwd);
          if (!parsed) {
            return { ok: false, message: ctx.t("common.repoNotDetected") };
          }
          const policy = await getEffectivePolicy(parsed.slug);
          const issues = await loadIssues(parsed.slug);
          const found = issues.find((i) => i.number === num);
          const sessionId =
            typeof p.session === "string" && p.session.trim()
              ? p.session.trim()
              : found?.sessionId;
          const bridgeService = issueBoardClaimService();
          if (bridgeService) {
            const serviceCwd = await claimServiceCwd(cwd);
            try {
              const res = await bridgeService.release({
                cwd: serviceCwd,
                id: `github:${parsed.slug}#${num}`,
                provider: "github",
                ...(sessionId ? { sessionId } : {}),
                ...(typeof p.token === "string" && p.token.trim()
                  ? { token: p.token.trim() }
                  : {}),
                ...(coerceOptBool(p.force) ? { force: true } : {}),
              });
              if (res.ok) {
                app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
                return {
                  ok: true,
                  message: res.message,
                };
              }
              const conflict =
                res.conflictHolder ?? res.claim ?? res.previousClaim;
              return {
                ok: false,
                code: legacyClaimCode(res.code),
                message: res.message,
                ...(conflict
                  ? {
                      conflictHolder: legacyClaimFromBridge(
                        conflict,
                        parsed.slug,
                        num,
                      ),
                    }
                  : {}),
                ...(res.extra ?? {}),
              };
            } catch (error) {
              return {
                ok: false,
                code: "REMOTE_ERROR",
                message: error instanceof Error ? error.message : String(error),
              };
            }
          }
          const res = await releaseLegacyClaim({
            repo: parsed,
            issueNumber: num,
            ...(sessionId ? { sessionId } : {}),
            ...(typeof p.token === "string" && p.token.trim()
              ? { ownerToken: p.token.trim() }
              : {}),
            policy,
            ...(cwd ? { cwd } : {}),
            ...(coerceOptBool(p.force) ? { force: true } : {}),
          });
          if (res.ok) {
            app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
          }
          return res;
        },
      };

      const overlapCmd: CommandDefinition = {
        id: "github.overlap",
        domain: "github",
        action: "overlap",
        kind: "query",
        cwdFromShell: true,
        description:
          "Check candidate file/directory prefixes against open Pull Requests and local git worktrees",
        positionalArgs: ["paths"],
        inputSchema: {
          type: "object",
          required: ["paths"],
          properties: {
            paths: {
              type: "string",
              description: "Comma-separated file or directory path prefixes",
            },
            exclude: {
              type: "string",
              description: "Optional worktree path to exclude",
            },
            cwd: { type: "string", format: "local-path", description: "Optional repository path" },
          },
        },
        handler: async (p) => {
          const cwd =
            typeof p.cwd === "string" && p.cwd.trim()
              ? p.cwd.trim()
              : (await app.workspaces.getDefault().catch(() => undefined))?.path;
          const parsed = resolveRepoForCwd(cwd);
          const policy = await getEffectivePolicy(parsed?.slug);
          const prefixes = parsePathsInput(p.paths);
          const excludeWorktree =
            typeof p.exclude === "string" && p.exclude.trim()
              ? p.exclude.trim()
              : cwd;
          return claimEngine.checkPathOverlap({
            repo: parsed,
            prefixes,
            cwd,
            excludeWorktree,
            baseBranch: policy.overlapBaseBranch || undefined,
          });
        },
      };

      const statusLabelCmd: CommandDefinition = {
        id: "github.status-label",
        domain: "github",
        action: "status-label",
        kind: "command",
        cwdFromShell: true,
        description:
          "Synchronize or clear lifecycle status labels on a GitHub issue (`ready`, `in_progress`, `review`, `blocked`, `clear`)",
        positionalArgs: ["number", "stage"],
        inputSchema: {
          type: "object",
          required: ["number", "stage"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            stage: {
              type: "string",
              enum: ["ready", "in_progress", "review", "blocked", "clear"],
              description: "Target lifecycle stage or `clear`",
            },
            cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const rawStage = String(p.stage ?? "")
            .trim()
            .toLowerCase()
            .replace(/-/g, "_");
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwd);
          if (!parsed) {
            return { ok: false, message: ctx.t("common.repoNotDetected") };
          }
          if (
            rawStage !== "ready" &&
            rawStage !== "in_progress" &&
            rawStage !== "review" &&
            rawStage !== "blocked" &&
            rawStage !== "clear"
          ) {
            return {
              ok: false,
              message: ctx.t("statusLabel.invalidStage", { stage: String(p.stage) }),
            };
          }
          const policy = await getEffectivePolicy(parsed.slug);
          const res = await claimEngine.syncIssueStatusLabel({
            repo: parsed,
            issueNumber: num,
            stage: rawStage,
            policy,
          });
          if (res.ok && res.labels) {
            const issues = await loadIssues(parsed.slug);
            const exists = issues.some((i) => i.number === num);
            if (exists) {
              await saveIssues(
                issues.map((i) =>
                  i.number === num ? { ...i, labels: res.labels! } : i,
                ),
                parsed.slug,
              );
            }
          }
          return res;
        },
      };

      const policyGetCmd: CommandDefinition = {
        id: "github.policy.get",
        domain: "github",
        action: "policy.get",
        aliases: ["policy"],
        kind: "query",
        cwdFromShell: true,
        description:
          "Inspect synthesized issue claim & lifecycle workflow policy (global defaults + repository overrides)",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string", format: "local-path", description: "Optional repository path" },
          },
        },
        handler: async (p) => {
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwd);
          const { policy, overriddenKeys, repoOverride } =
            await getEffectivePolicyWithMeta(parsed?.slug);
          return {
            repo: parsed?.slug ?? null,
            policy,
            overriddenKeys,
            repoOverride,
          };
        },
      };

      const policySetCmd: CommandDefinition = {
        id: "github.policy.set",
        domain: "github",
        action: "policy.set",
        kind: "command",
        cwdFromShell: true,
        description:
          "Set per-repository issue claim, overlap, guard, or status-label policy overrides",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string", format: "local-path", description: "Optional repository path" },
            claimMode: {
              type: "string",
              enum: ["local", "remote", "off"],
              description: "Claim lock mode (`local`, `remote`, `off`)",
            },
            claimRefPrefix: {
              type: "string",
              description: "Remote Git ref prefix (e.g. claims/issue-)",
            },
            autoClaimOnStart: {
              type: "boolean",
              description: "Auto-coordinate claim on start and release on completion",
            },
            startClaimPolicy: {
              type: "string",
              enum: ["adaptive", "check-only", "auto", "off"],
              description:
                "Claim behavior when starting an issue (`adaptive`, `check-only`, `auto`, `off`)",
            },
            maxActiveClaimsPerSession: {
              type: "integer",
              description: "Max concurrent active claims per session (0 = unlimited)",
            },
            claimBudgetMinutes: {
              type: "integer",
              description: "Claim duration budget in minutes (0 = unlimited)",
            },
            claimLeaseMinutes: {
              type: "integer",
              description:
                "Shared claim lease duration in minutes (5-1440); active sessions renew at half-life",
            },
            enforceClaimGuard: {
              type: "boolean",
              description: "Enforce claim ownership & budget guard before subagent/PR",
            },
            checkBlockedDependencies: {
              type: "boolean",
              description: "Check GitHub native blockedBy dependencies before claiming",
            },
            requiredCommentHeading: {
              type: "string",
              description:
                "Refuse to start issues until a trusted author posts a comment with a heading containing this text (empty: no check)",
            },
            requiredCommentPrompt: {
              type: "string",
              format: "multiline",
              description:
                "Instructions for the read-only session Autopilot starts to write a missing required comment (empty: only skip)",
            },
            skipParentIssues: {
              type: "boolean",
              description:
                "Skip parent issues that still have open native sub-issues on automatic start (manual start needs --ignore-parent)",
            },
            blockingLabels: {
              type: "string",
              description: "Comma-separated blocking/restricted label patterns",
            },
            overlapBaseBranch: {
              type: "string",
              description: "Base branch for path overlap comparisons (e.g. main or dev)",
            },
            syncStatusLabels: {
              type: "boolean",
              description: "Automatically sync GitHub status labels on transitions",
            },
            statusLabelMap: {
              type: "string",
              description:
                "Status label mapping (ready=...,in_progress=...,review=...,blocked=...)",
            },
            deliveryTarget: {
              type: "string",
              enum: [...DELIVERY_TARGETS],
              description:
                "Default delivery target for this repository: `auto` or `pr`. Legacy values are mapped.",
            },
            trustedAuthors: {
              type: "string",
              enum: [...TRUSTED_AUTHOR_MODES],
              description:
                "Trusted author mode (`association`, `association+extra`, `none`)",
            },
            trustedAuthorExtras: {
              type: "string",
              description:
                "Comma-separated extra trusted GitHub logins (used with `association+extra`)",
            },
            releaseMode: {
              type: "string",
              enum: [...RELEASE_MODES],
              description:
                "Release mode for reviewed external issues (`strict` or `relaxed`)",
            },
            reviewLabelMap: {
              type: "string",
              description:
                "Review label mapping (pending=...,invalid=...,duplicate=...,harmful=...)",
            },
            reviewCloseOnReject: {
              type: "boolean",
              description:
                "Automatically close external issues judged invalid/duplicate/harmful",
            },
          },
        },
        handler: async (p) => {
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwd);
          if (!parsed) {
            throw new Error(ctx.t("common.targetRepoNotDetected"));
          }
          const current = await loadRepoPolicyOverride(parsed.slug);
          const patch: Record<string, unknown> = { ...current };

          const claimModeRaw = p.claimMode ?? p["claim-mode"];
          if (
            claimModeRaw === "local" ||
            claimModeRaw === "remote" ||
            claimModeRaw === "off"
          ) {
            patch.claimMode = claimModeRaw;
          }
          const refPrefixRaw = p.claimRefPrefix ?? p["claim-ref-prefix"];
          if (typeof refPrefixRaw === "string" && refPrefixRaw.trim()) {
            patch.claimRefPrefix = normalizeClaimRefPrefix(refPrefixRaw);
          }
          const autoClaim = coerceOptBool(
            p.autoClaimOnStart ?? p["auto-claim-on-start"],
          );
          if (autoClaim !== undefined) patch.autoClaimOnStart = autoClaim;

          const startPolicyRaw =
            p.startClaimPolicy ?? p["start-claim-policy"];
          if (
            startPolicyRaw === "adaptive" ||
            startPolicyRaw === "check-only" ||
            startPolicyRaw === "auto" ||
            startPolicyRaw === "off"
          ) {
            patch.startClaimPolicy = startPolicyRaw;
          }

          const maxRaw =
            p.maxActiveClaimsPerSession ?? p["max-active-claims-per-session"];
          if (maxRaw !== undefined) {
            patch.maxActiveClaimsPerSession = Number(maxRaw);
          }
          const budgetRaw = p.claimBudgetMinutes ?? p["claim-budget-minutes"];
          if (budgetRaw !== undefined) {
            patch.claimBudgetMinutes = Number(budgetRaw);
          }
          const leaseRaw = p.claimLeaseMinutes ?? p["claim-lease-minutes"];
          if (leaseRaw !== undefined) {
            patch.claimLeaseMinutes = Number(leaseRaw);
          }
          const guardBool = coerceOptBool(
            p.enforceClaimGuard ?? p["enforce-claim-guard"],
          );
          if (guardBool !== undefined) patch.enforceClaimGuard = guardBool;

          const blockedBool = coerceOptBool(
            p.checkBlockedDependencies ?? p["check-blocked-dependencies"],
          );
          if (blockedBool !== undefined) {
            patch.checkBlockedDependencies = blockedBool;
          }
          const parentBool = coerceOptBool(
            p.skipParentIssues ?? p["skip-parent-issues"],
          );
          if (parentBool !== undefined) patch.skipParentIssues = parentBool;
          const commentHeadingRaw =
            p.requiredCommentHeading ?? p["required-comment-heading"];
          if (typeof commentHeadingRaw === "string") {
            patch.requiredCommentHeading = commentHeadingRaw.trim();
          }
          const commentPromptRaw =
            p.requiredCommentPrompt ?? p["required-comment-prompt"];
          if (typeof commentPromptRaw === "string") {
            patch.requiredCommentPrompt = commentPromptRaw.trim();
          }
          const blockingRaw = p.blockingLabels ?? p["blocking-labels"];
          if (typeof blockingRaw === "string") {
            patch.blockingLabels = blockingRaw;
          }
          const baseBranchRaw = p.overlapBaseBranch ?? p["overlap-base-branch"];
          if (typeof baseBranchRaw === "string") {
            patch.overlapBaseBranch = baseBranchRaw.trim();
          }
          const syncLabelsBool = coerceOptBool(
            p.syncStatusLabels ?? p["sync-status-labels"],
          );
          if (syncLabelsBool !== undefined) {
            patch.syncStatusLabels = syncLabelsBool;
          }
          const labelMapRaw = p.statusLabelMap ?? p["status-label-map"];
          if (typeof labelMapRaw === "string") {
            patch.statusLabelMap = labelMapRaw;
          }
          const deliveryTargetRaw = parseDeliveryTarget(
            p.deliveryTarget ?? p["delivery-target"] ?? p.delivery,
          );
          if (deliveryTargetRaw) {
            patch.deliveryTarget = deliveryTargetRaw;
          }
          const trustedAuthorsRaw =
            p.trustedAuthors ?? p["trusted-authors"];
          if (
            trustedAuthorsRaw === "association" ||
            trustedAuthorsRaw === "association+extra" ||
            trustedAuthorsRaw === "none"
          ) {
            patch.trustedAuthors = trustedAuthorsRaw;
          }
          const trustedAuthorExtrasRaw =
            p.trustedAuthorExtras ?? p["trusted-author-extras"];
          if (typeof trustedAuthorExtrasRaw === "string") {
            patch.trustedAuthorExtras = trustedAuthorExtrasRaw;
          }
          const releaseModeRaw = p.releaseMode ?? p["release-mode"];
          if (releaseModeRaw === "strict" || releaseModeRaw === "relaxed") {
            patch.releaseMode = releaseModeRaw;
          }
          const reviewLabelMapRaw =
            p.reviewLabelMap ?? p["review-label-map"];
          if (typeof reviewLabelMapRaw === "string") {
            patch.reviewLabelMap = reviewLabelMapRaw;
          }
          const reviewCloseOnReject = coerceOptBool(
            p.reviewCloseOnReject ?? p["review-close-on-reject"],
          );
          if (reviewCloseOnReject !== undefined) {
            patch.reviewCloseOnReject = reviewCloseOnReject;
          }

          await saveRepoPolicyOverride(
            parsed.slug,
            repoPolicyOverrideSchema.parse(patch),
          );
          const { policy, overriddenKeys, repoOverride } =
            await getEffectivePolicyWithMeta(parsed.slug);
          return {
            ok: true,
            repo: parsed.slug,
            policy,
            overriddenKeys,
            repoOverride,
          };
        },
      };

      const policyResetCmd: CommandDefinition = {
        id: "github.policy.reset",
        domain: "github",
        action: "policy.reset",
        kind: "command",
        destructive: true,
        cwdFromShell: true,
        description:
          "Reset per-repository workflow policy overrides back to global plugin defaults",
        positionalArgs: ["key"],
        inputSchema: {
          type: "object",
          properties: {
            key: {
              type: "string",
              description:
                "Optional single policy field name to reset (omit to reset all repository overrides)",
            },
            cwd: { type: "string", format: "local-path", description: "Optional repository path" },
          },
        },
        handler: async (p) => {
          const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwd);
          if (!parsed) {
            throw new Error(ctx.t("common.targetRepoNotDetectedCwd"));
          }
          const key = typeof p.key === "string" ? p.key.trim() : "";
          if (!key) {
            await saveRepoPolicyOverride(parsed.slug, {});
          } else {
            const current = { ...(await loadRepoPolicyOverride(parsed.slug)) };
            delete (current as Record<string, unknown>)[key];
            await saveRepoPolicyOverride(parsed.slug, current);
          }
          const { policy, overriddenKeys, repoOverride } =
            await getEffectivePolicyWithMeta(parsed.slug);
          return {
            ok: true,
            repo: parsed.slug,
            policy,
            overriddenKeys,
            repoOverride,
          };
        },
      };

      const toolProvider = createGithubIssuesToolProvider({
        engine: claimEngine,
        resolveRepo: resolveRepoForCwd,
        getEffectivePolicy,
        issueBoardActive,
        async getIssueLabels(repoSlug, issueNumber) {
          const list = await loadIssues(repoSlug);
          return list.find((i) => i.number === issueNumber)?.labels;
        },
        async onClaimMutated(repo, issueNumber, action, claim, sessionId) {
          if (action === "acquire" || action === "handover") {
            await bindClaimedIssueToSession(repo, issueNumber, sessionId, claim);
          }
          const policy = await getEffectivePolicy(repo.slug);
          if (policy.syncStatusLabels) {
            if (action === "acquire") {
              void claimEngine
                .syncIssueStatusLabel({
                  repo,
                  issueNumber,
                  stage: "in_progress",
                  policy,
                })
                .catch(() => {});
            } else if (action === "release") {
              const list = await loadIssues(repo.slug);
              const item = list.find((i) => i.number === issueNumber);
              if (item && item.state === "open" && item.workStatus !== "done") {
                void claimEngine
                  .syncIssueStatusLabel({
                    repo,
                    issueNumber,
                    stage: "ready",
                    policy,
                  })
                  .catch(() => {});
              }
            }
          }
          app.views.invalidate(GITHUB_ISSUES_PAGE_ID);
        },
        submitExternalReviewVerdict(sessionId, result) {
          return submitExternalReviewVerdictFn(sessionId, result);
        },
      });

      // Read-only credential preflight. Results are cached per repo and
      // never contain credentials: only status codes, messages and permission headers.
      const preflightCache = new Map<string, PreflightReport>();
      // Concurrent requests for the same repo + language + priority share one in-flight run
      // (settings page mount, auto preflight and manual re-check can overlap).
      const preflightInflight = new Map<string, Promise<PreflightReport>>();
      // In-memory dedup set for autoPreflight missing-permission notifications:
      // keyed by repo + in-memory credential digest + sorted missing item ids.
      // Never persisted to disk or written to logs.
      const notifiedPreflightMissing = new Set<string>();
      // Bumped when credentials change so stale in-flight runs never repopulate the cache.
      let preflightGeneration = 0;
      const hashCredentialInMemory = (value: string): string =>
        value ? crypto.createHash("sha256").update(value).digest("hex") : "";
      const safeResolvePreflightRepoSlug = (cwd?: string): string | undefined => {
        try {
          return resolveRepoForCwd(cwd)?.slug;
        } catch (err) {
          console.warn(
            `[github-issues] preflight repo resolve skipped: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
          );
          return undefined;
        }
      };
      const executePreflight = async (
        slug: string,
        lang?: "zh" | "en",
        priority: "user" | "background" = "user",
      ): Promise<PreflightReport> => {
        const parsedSlug = parseRepoSlug(slug);
        if (!parsedSlug) {
          throw new Error(ctx.t("preflight.invalidRepoFormat", { slug }));
        }
        const generation = preflightGeneration;
        await ensureGithubAuthReady();
        const appCoversRepo = Boolean(
          await ctx
            .tryService<{ token(repoSlug?: string): Promise<string | undefined> }>("github.app")
            ?.token(`${parsedSlug.owner}/${parsedSlug.repo}`)
            .catch(() => undefined),
        );
        const report = await runGithubCredentialPreflight({
          owner: parsedSlug.owner,
          repo: parsedSlug.repo,
          apiBaseUrl: normalizeBaseUrl(ctx.config.apiBaseUrl),
          fetchFn: priority === "background" ? backgroundFetchFn : fetchFn,
          headers: buildGithubHeaders(),
          appCoversRepo,
          ...(lang ? { lang } : { t: ctx.t }),
        });
        const hasRateLimited = report.items.some((i) => i.reason === "rate_limited");
        if (generation === preflightGeneration && !hasRateLimited) {
          preflightCache.set(report.repo.toLowerCase(), report);
        }
        return report;
      };
      const runPreflightFor = (
        slug: string,
        lang?: "zh" | "en",
        priority: "user" | "background" = "user",
      ): Promise<PreflightReport> => {
        const normalizedSlug = slug.toLowerCase();
        const effectiveLang = lang ?? (ctx.t("preflight.lang") as "zh" | "en");
        if (priority === "background") {
          const userPending = preflightInflight.get(`${normalizedSlug}|${effectiveLang}|user`);
          if (userPending) return userPending;
        }
        const key = `${normalizedSlug}|${effectiveLang}|${priority}`;
        const pending = preflightInflight.get(key);
        if (pending) return pending;
        const run = executePreflight(slug, lang, priority).finally(() => {
          if (preflightInflight.get(key) === run) preflightInflight.delete(key);
        });
        preflightInflight.set(key, run);
        return run;
      };

      /** Automatic, best-effort preflight: never throws, never blocks startup. */
      const autoPreflight = (slug: string | undefined): void => {
        if (
          !slug ||
          !ctx.config.credentialPreflight ||
          (options.fetchImpl && !options.allowAutoPreflightInTests)
        ) {
          return;
        }
        const generation = preflightGeneration;
        void runPreflightFor(slug, undefined, "background")
          .then(async (report) => {
            if (generation !== preflightGeneration) return;
            const missing = report.items.filter((i) => i.state === "missing_permission");
            if (missing.length === 0) return;
            const activeToken = (await tokenProvider?.(report.repo).catch(() => undefined)) ?? "";
            if (generation !== preflightGeneration) return;
            const credDigest = `${report.credentialKind}:${hashCredentialInMemory(activeToken)}`;
            const missingKey = missing
              .map((i) => i.id)
              .sort()
              .join(",");
            const dedupKey = `${report.repo.toLowerCase()}|${credDigest}|${missingKey}`;
            if (notifiedPreflightMissing.has(dedupKey)) return;
            notifiedPreflightMissing.add(dedupKey);
            console.warn(`[github-issues] preflight ${report.repo}: ${redactSecrets(missing.map((i) => i.id).join(","))}`);
            app.notify({
              title: ctx.t("preflight.notifyTitle"),
              message: ctx.t("preflight.notifyMessage", {
                repo: report.repo,
                labels: missing.map((i) => i.label).join(ctx.t("common.listSeparator")),
              }),
              tone: "warning",
              navigate: { kind: "plugin-settings", pluginId: "github-issues" },
            });
          })
          .catch((err: unknown) => {
            console.warn(
              `[github-issues] preflight skipped: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
            );
          });
      };

      const invalidatePreflightCache = (retriggerAuto = true): void => {
        preflightGeneration += 1;
        preflightCache.clear();
        preflightInflight.clear();
        if (retriggerAuto) {
          autoPreflight(safeResolvePreflightRepoSlug());
        }
      };

      const preflightCmd: CommandDefinition = {
        id: "github.preflight",
        domain: "github",
        action: "preflight",
        kind: "query",
        description:
          "Read-only check of the GitHub permissions Mira's own credential has on a repository (repo, issues, pull requests, contents, checks, commit statuses), with fix-it guidance",
        cwdFromShell: true,
        inputSchema: {
          type: "object",
          properties: {
            repo: { type: "string", description: "owner/repo (defaults to the cwd repository or plugin setting)" },
            cwd: { type: "string", format: "local-path", description: "Workspace path used to detect the repository" },
            lang: { type: "string", enum: ["zh", "en"], description: "Output language" },
            cached: { type: "boolean", description: "Return the last cached result when available" },
          },
        },
        handler: async (p) => {
          const explicit = typeof p.repo === "string" ? p.repo.trim() : "";
          const slug =
            explicit ||
            safeResolvePreflightRepoSlug(typeof p.cwd === "string" ? p.cwd : undefined);
          if (!slug) {
            throw new Error(ctx.t("common.targetRepoNotDetectedRepo"));
          }
          const explicitLang: UiLanguage | undefined =
            typeof p.lang === "string" && p.lang in GITHUB_ISSUE_PROMPT_LOCALES
              ? (p.lang as UiLanguage)
              : undefined;
          const expectedLang: UiLanguage =
            explicitLang ?? (ctx.t("preflight.lang") as UiLanguage);
          if (p.cached === true) {
            // Reuse the cached report only when it was rendered in the requested
            // language; otherwise (or with no cache yet) run once now.
            const hit = preflightCache.get(slug.toLowerCase());
            if (hit && hit.lang === expectedLang) return hit;
          }
          return runPreflightFor(slug, explicitLang, "user");
        },
      };


      const ensureGithubAuthReady = async (): Promise<void> => {
        if (options.fetchImpl) return;
        warmGhCliToken();
        if (ghCliTokenInflight) {
          await ghCliTokenInflight.catch(() => {});
        }
      };

      const computePreflightConfigKey = (): string =>
        `${ctx.config.repo}|${hashCredentialInMemory(ctx.config.token)}|${hashCredentialInMemory(cachedSecretToken)}|${ctx.config.apiBaseUrl}`;
      let lastPreflightConfigKey = computePreflightConfigKey();
      const handlePreflightConfigChange = (): void => {
        const key = computePreflightConfigKey();
        if (key === lastPreflightConfigKey) return;
        lastPreflightConfigKey = key;
        invalidateBotLoginCache();
        invalidatePreflightCache(true);
      };
      onSecretTokenUpdated = (isInitialLoad) => {
        if (isInitialLoad) {
          lastPreflightConfigKey = computePreflightConfigKey();
          return;
        }
        invalidateBotLoginCache();
        handlePreflightConfigChange();
      };
      autoPreflight(safeResolvePreflightRepoSlug());
      ctx.onConfig(handlePreflightConfigChange);
      if (app.events) {
        disposers.push(
          app.events.on("github.app.updated", () => {
            invalidateBotLoginCache();
            invalidatePreflightCache(true);
          }),
        );
      }
      const fetchPrHeadInfo = async (
        repo: { readonly owner: string; readonly repo: string; readonly slug: string },
        prNumber?: number,
        checkoutDir?: string,
      ): Promise<{
        readonly prNumber: number;
        readonly headSha: string;
        readonly baseRef?: string;
      } | null> => {
        await ensureGithubAuthReady();
        let resolvedPrNum = prNumber;
        if (resolvedPrNum === undefined && !options.fetchImpl) {
          try {
            const { stdout } = await execFileAsync(
              "gh",
              ["pr", "view", "--json", "number,headRefOid,baseRefName"],
              {
                cwd: checkoutDir || undefined,
                encoding: "utf8",
                timeout: 10_000,
              },
            );
            const parsed = JSON.parse(stdout) as {
              readonly number?: number;
              readonly headRefOid?: string;
              readonly baseRefName?: string;
            };
            if (
              typeof parsed.number === "number" &&
              Number.isInteger(parsed.number) &&
              parsed.number > 0 &&
              typeof parsed.headRefOid === "string" &&
              parsed.headRefOid.trim()
            ) {
              return {
                prNumber: parsed.number,
                headSha: parsed.headRefOid.trim(),
                ...(parsed.baseRefName ? { baseRef: parsed.baseRefName } : {}),
              };
            }
          } catch {
            return null;
          }
        }
        if (resolvedPrNum === undefined) return null;

        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        try {
          const res = await fetchFn(
            `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/pulls/${resolvedPrNum}`,
            { method: "GET", headers: buildGithubHeaders() },
          );
          if (!res.ok) return null;
          const json = (await res.json()) as {
            readonly head?: { readonly sha?: string };
            readonly base?: { readonly ref?: string };
          };
          const sha = json.head?.sha?.trim();
          if (!sha) return null;
          const baseRef = json.base?.ref?.trim();
          return { prNumber: resolvedPrNum, headSha: sha, ...(baseRef ? { baseRef } : {}) };
        } catch {
          return null;
        }
      };

      const resolveMergeGateRepoContext = async (
        explicitCwd?: string,
      ): Promise<{
        readonly owner: string;
        readonly repo: string;
        readonly slug: string;
        readonly cwd: string;
        readonly fromConfigFallback: boolean;
      }> => {
        const trimmedExplicit =
          typeof explicitCwd === "string" && explicitCwd.trim()
            ? explicitCwd.trim()
            : undefined;
        const defaultWorkspaceCwd = (await app.workspaces.getDefault())?.path;

        const picked = await pickRepoCwdCandidate(
          {
            explicitCwd: trimmedExplicit,
            defaultWorkspaceCwd,
          },
          detectGithubRepoFromCwdAsync,
        );
        if (picked) {
          return {
            owner: picked.repo.owner,
            repo: picked.repo.repo,
            slug: `${picked.repo.owner}/${picked.repo.repo}`,
            cwd: picked.cwd,
            fromConfigFallback: false,
          };
        }

        if (trimmedExplicit) {
          const reason = await diagnoseGithubRepoDetectionFailure(trimmedExplicit, ctx.t);
          throw new Error(
            ctx.t("repo.error.cwdDetectFailed", { cwd: trimmedExplicit, reason }),
          );
        }

        const fallback = parseRepoSlug(ctx.config.repo);
        if (fallback) {
          const fallbackCwd =
            typeof defaultWorkspaceCwd === "string" && defaultWorkspaceCwd.trim()
              ? defaultWorkspaceCwd.trim()
              : "";
          return {
            owner: fallback.owner,
            repo: fallback.repo,
            slug: `${fallback.owner}/${fallback.repo}`,
            cwd: fallbackCwd,
            fromConfigFallback: true,
          };
        }

        throw new Error(ctx.t("common.targetRepoNotDetectedPath"));
      };

      const buildChangeSubjectFromPr = async (
        repo: { readonly owner: string; readonly repo: string; readonly slug: string },
        prNumber: number,
        cwd: string,
        fromConfigFallback = false,
      ): Promise<{
        readonly subject: ChangeSubject;
        readonly prUrl?: string;
      }> => {
        await ensureGithubAuthReady();
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const headers = buildGithubHeaders();

        // 1. Fetch PR metadata
        const prRes = await fetchFn(
          `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/pulls/${prNumber}`,
          { method: "GET", headers },
        );
        if (!prRes.ok) {
          throw new Error(
            formatPrApiError(
              ctx.t("mergeGate.fetchPrFailed", { prNumber }),
              `HTTP ${prRes.status}`,
              repo.slug,
              cwd,
              fromConfigFallback,
              ctx.t,
            ),
          );
        }
        const prJson = (await prRes.json()) as {
          readonly title?: string;
          readonly body?: string | null;
          readonly html_url?: string;
          readonly head?: { readonly sha?: string };
          readonly labels?: readonly { readonly name?: string }[];
        };

        const headSha = prJson.head?.sha?.trim();
        if (!headSha) {
          throw new Error(
            ctx.t("mergeGate.fetchHeadShaFailed", {
              prNumber,
              context: formatPrRepoContext(repo.slug, cwd, fromConfigFallback, ctx.t),
            }),
          );
        }

        // 2. Fetch PR changed files
        const filesRes = await fetchFn(
          `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/pulls/${prNumber}/files?per_page=100`,
          { method: "GET", headers },
        );
        if (!filesRes.ok) {
          throw new Error(
            formatPrApiError(
              ctx.t("mergeGate.fetchFilesFailed", { prNumber }),
              `HTTP ${filesRes.status}`,
              repo.slug,
              cwd,
              fromConfigFallback,
              ctx.t,
            ),
          );
        }
        const filesJson = (await filesRes.json()) as ReadonlyArray<{
          readonly filename?: string;
          readonly additions?: number;
          readonly deletions?: number;
          readonly patch?: string;
        }>;
        const files = (Array.isArray(filesJson) ? filesJson : []).map((f) => ({
          path: String(f.filename ?? ""),
          additions: Number(f.additions ?? 0),
          deletions: Number(f.deletions ?? 0),
          ...(typeof f.patch === "string" ? { patch: f.patch } : {}),
        }));

        // 3. Fetch unified diff
        const diffRes = await fetchFn(
          `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/pulls/${prNumber}`,
          {
            method: "GET",
            headers: {
              ...headers,
              Accept: "application/vnd.github.v3.diff",
            },
          },
        );
        if (!diffRes.ok) {
          throw new Error(
            formatPrApiError(
              ctx.t("mergeGate.fetchDiffFailed", { prNumber }),
              `HTTP ${diffRes.status}`,
              repo.slug,
              cwd,
              fromConfigFallback,
              ctx.t,
            ),
          );
        }
        const diffText = await diffRes.text();

        const prBody = typeof prJson.body === "string" ? prJson.body : "";
        const labels = (prJson.labels ?? [])
          .map((l) => (typeof l?.name === "string" ? l.name.trim() : ""))
          .filter(Boolean);

        const subject: ChangeSubject = {
          key: `github:${repo.slug}#${prNumber}`,
          revision: headSha,
          cwd,
          title: prJson.title ?? `PR #${prNumber}`,
          ...(prBody ? { description: prBody } : {}),
          files,
          diff: diffText,
          labels,
        };

        return {
          subject,
          ...(prJson.html_url ? { prUrl: prJson.html_url } : {}),
        };
      };

      const upsertChangeGatePrComment = async (
        repo: { readonly owner: string; readonly repo: string; readonly slug?: string },
        prNumber: number,
        body: string,
        cwd?: string,
        fromConfigFallback = false,
      ): Promise<{
        readonly action: "created" | "updated" | "skipped";
        readonly url?: string;
        readonly error?: string;
      }> => {
        const repoSlug = repo.slug ?? `${repo.owner}/${repo.repo}`;
        const encodingGuard = ctx.tryService<EncodingGuardService>(ENCODING_GUARD_SERVICE);
        const garbled = encodingGuard?.scan(body, "text") ?? [];
        if (encodingGuard && garbled.length > 0) {
          const error = encodingGuard.format(
            garbled,
            ctx.t("mergeGate.commentLabel", { prNumber }),
          );
          console.warn(`[github-issues] ${error}`);
          return { action: "skipped", error };
        }
        await ensureGithubAuthReady();
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const headers = {
          ...buildGithubHeaders(),
          "Content-Type": "application/json",
        };
        try {
          let existingCommentId: number | string | undefined;
          const listRes = await fetchFn(
            `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/issues/${prNumber}/comments?per_page=100`,
            { method: "GET", headers: buildGithubHeaders() },
          );
          if (listRes.ok) {
            const comments = (await listRes.json()) as ReadonlyArray<{
              readonly id?: number | string;
              readonly body?: string | null;
            }>;
            const found = (Array.isArray(comments) ? comments : []).find(
              (c) =>
                typeof c.body === "string" &&
                c.body.includes(CHANGE_GATE_COMMENT_MARKER),
            );
            if (found?.id !== undefined) {
              existingCommentId = found.id;
            }
          }

          if (existingCommentId !== undefined) {
            const patchRes = await fetchFn(
              `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/issues/comments/${existingCommentId}`,
              {
                method: "PATCH",
                headers,
                body: JSON.stringify({ body }),
              },
            );
            if (!patchRes.ok) {
              return {
                action: "skipped",
                error: formatPrApiError(
                  ctx.t("mergeGate.updateCommentFailed", { prNumber }),
                  `HTTP ${patchRes.status}`,
                  repoSlug,
                  cwd,
                  fromConfigFallback,
                  ctx.t,
                ),
              };
            }
            const updated = (await patchRes.json()) as { readonly html_url?: string };
            return {
              action: "updated",
              ...(updated.html_url ? { url: updated.html_url } : {}),
            };
          }

          const postRes = await fetchFn(
            `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/issues/${prNumber}/comments`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ body }),
            },
          );
          if (!postRes.ok) {
            return {
              action: "skipped",
              error: formatPrApiError(
                ctx.t("mergeGate.postCommentFailed", { prNumber }),
                `HTTP ${postRes.status}`,
                repoSlug,
                cwd,
                fromConfigFallback,
                ctx.t,
              ),
            };
          }
          const created = (await postRes.json()) as { readonly html_url?: string };
          return {
            action: "created",
            ...(created.html_url ? { url: created.html_url } : {}),
          };
        } catch (err) {
          return {
            action: "skipped",
            error: err instanceof Error ? err.message : String(err),
          };
        }
      };

      const resolveRepoMergeMethod = async (repo: {
        readonly owner: string;
        readonly repo: string;
      }): Promise<"squash" | "merge" | "rebase"> => {
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        try {
          const res = await fetchFn(
            `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}`,
            { method: "GET", headers: buildGithubHeaders() },
          );
          if (!res.ok) return "squash";
          const json = (await res.json()) as {
            readonly allow_squash_merge?: boolean;
            readonly allow_merge_commit?: boolean;
            readonly allow_rebase_merge?: boolean;
          };
          if (json.allow_squash_merge === false) {
            if (json.allow_merge_commit !== false) return "merge";
            if (json.allow_rebase_merge !== false) return "rebase";
          }
        } catch {
          // Fall back to squash if repo settings cannot be queried
        }
        return "squash";
      };

      const mergeGateCmd: CommandDefinition = {
        id: "github.merge-gate",
        domain: "github",
        action: "merge-gate",
        kind: "command",
        description:
          "Evaluate a Pull Request against the high-risk merge rules (sensitive paths, destructive SQL, blocking labels), upsert a single PR verdict comment, and notify when it is blocked",
        positionalArgs: ["prNumber"],
        cwdFromShell: true,
        inputSchema: {
          type: "object",
          required: ["prNumber"],
          properties: {
            prNumber: {
              type: "integer",
              description: "Pull Request number to evaluate",
            },
            cwd: {
              type: "string",
              format: "local-path",
              description: "Optional repository path (used to detect repo and project policy)",
            },
          },
        },
        handler: async (p) => {
          const prNumber = parsePrNumbersParam(p, "mira github merge-gate 123")[0]!;
          const resolved = await resolveMergeGateRepoContext(
            typeof p.cwd === "string" ? p.cwd : undefined,
          );
          if (!app.changeGate) {
            throw new Error(ctx.t("mergeGate.serviceUnavailable"));
          }
          const { subject, prUrl } = await buildChangeSubjectFromPr(
            resolved,
            prNumber,
            resolved.cwd,
            resolved.fromConfigFallback,
          );
          const verdict = await app.changeGate.evaluate(subject);
          const rigor = app.team
            ? await app.team.checkMergeReadiness({
                cwd: resolved.cwd,
                headSha: subject.revision,
                files: subject.files.map((f) => f.path),
                patch: subject.diff,
                labels: subject.labels,
              })
            : undefined;
          const commentResult = await upsertChangeGatePrComment(
            resolved,
            prNumber,
            formatGithubChangeVerdictComment(verdict, prNumber, ctx.t),
            resolved.cwd,
            resolved.fromConfigFallback,
          );

          const targetUrl = prUrl ?? `https://github.com/${resolved.slug}/pull/${prNumber}`;
          const invokerSessionId =
            typeof p.invokerSessionId === "string" ? p.invokerSessionId.trim() : "";
          const notice = buildChangeGateNotice(verdict, prNumber, targetUrl, ctx.t);
          if (notice) {
            // Read-only evaluation notice should not create a non-actionable Inbox alert:
            // actionable merge approval lives in the interactive card raised by `merge-gate request`.
            app.notify({
              ...notice,
              skipInboxAlert: true,
              navigate: invokerSessionId
                ? { kind: "session", sessionId: invokerSessionId }
                : { kind: "url", url: targetUrl },
            });
          }

          const canMerge = verdict.allowed && (rigor?.ok ?? true);
          return {
            ok: true,
            allowed: verdict.allowed,
            canMerge,
            message: !verdict.allowed
              ? ctx.t("mergeGate.blockedHighRisk", { prNumber })
              : rigor && !rigor.ok
                ? rigor.blockedReason ?? ctx.t("mergeGate.blockedRigor", { prNumber })
                : ctx.t("mergeGate.allowed", { prNumber }),
            verdict,
            ...(rigor ? { rigor } : {}),
            commentAction: commentResult.action,
            ...(commentResult.url ? { commentUrl: commentResult.url } : {}),
            ...(commentResult.error ? { commentError: commentResult.error } : {}),
          };
        },
      };

      const parsePrNumbersParam = (p: Record<string, unknown>, example: string): number[] => {
        const raw = p.prNumbers ?? p.prs ?? p.prNumber ?? p.pr ?? p.number;
        const parts: unknown[] = Array.isArray(raw)
          ? raw
          : typeof raw === "string"
            ? raw.split(/[\s,]+/).filter(Boolean)
            : raw !== undefined && raw !== null
              ? [raw]
              : [];
        const seen = new Set<number>();
        const out: number[] = [];
        for (const item of parts) {
          const prStr =
            typeof item === "string" ? item.replace(/^#/, "").trim() : String(item ?? "");
          const n = Number(prStr);
          if (!Number.isInteger(n) || n <= 0) {
            throw new Error(ctx.t("mergeGate.invalidPrNumber", { example }));
          }
          if (!seen.has(n)) {
            seen.add(n);
            out.push(n);
          }
        }
        if (out.length === 0) {
          throw new Error(ctx.t("mergeGate.invalidPrNumber", { example }));
        }
        return out;
      };

      interface ResolvedMergeGateRepo {
        readonly owner: string;
        readonly repo: string;
        readonly slug: string;
        readonly cwd: string;
        readonly fromConfigFallback: boolean;
      }

      /**
       * Ensure the PR's current `expectedHeadSha` has a ChangeGate verdict. When missing
       * (never evaluated or newly pushed commit), run the evaluation and upsert the PR comment.
       */
      const ensureCurrentHeadVerdict = async (
        resolved: ResolvedMergeGateRepo,
        prNumber: number,
        expectedHeadSha: string,
      ): Promise<ChangeVerdict> => {
        if (!app.changeGate) throw new Error(ctx.t("mergeGate.serviceUnavailable"));
        const key = `github:${resolved.slug}#${prNumber}`;
        const existing = await app.changeGate.get(key, expectedHeadSha);
        if (existing) return existing;
        const { subject } = await buildChangeSubjectFromPr(
          resolved,
          prNumber,
          resolved.cwd,
          resolved.fromConfigFallback,
        );
        if (subject.revision !== expectedHeadSha) {
          throw new Error(
            ctx.t("mergeGate.headChangedDuringCheck", {
              prNumber,
              before: expectedHeadSha.slice(0, 8),
              current: subject.revision.slice(0, 8),
            }),
          );
        }
        const verdict = await app.changeGate.evaluate(subject);
        await upsertChangeGatePrComment(
          resolved,
          prNumber,
          formatGithubChangeVerdictComment(verdict, prNumber, ctx.t),
          resolved.cwd,
          resolved.fromConfigFallback,
        );
        return verdict;
      };

      interface OpenPrMergeSnapshot {
        readonly prNumber: number;
        readonly title: string;
        readonly headSha: string;
        readonly headRef?: string;
        readonly headRepoFullName?: string;
        readonly htmlUrl: string;
      }

      type PrMergeInspection =
        | { readonly state: "open"; readonly pr: OpenPrMergeSnapshot }
        | { readonly state: "merged"; readonly prNumber: number; readonly htmlUrl: string };

      const fetchPrForMerge = async (
        resolved: ResolvedMergeGateRepo,
        prNumber: number,
      ): Promise<PrMergeInspection> => {
        await ensureGithubAuthReady();
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const prRes = await fetchFn(
          `${apiBaseUrl}/repos/${resolved.owner}/${resolved.repo}/pulls/${prNumber}`,
          { method: "GET", headers: buildGithubHeaders() },
        );
        if (!prRes.ok) {
          throw new Error(
            formatPrApiError(
              ctx.t("mergeGate.fetchPrFailed", { prNumber }),
              `HTTP ${prRes.status}`,
              resolved.slug,
              resolved.cwd,
              resolved.fromConfigFallback,
              ctx.t,
            ),
          );
        }
        const prJson = (await prRes.json()) as {
          readonly title?: string;
          readonly state?: string;
          readonly merged?: boolean;
          readonly merged_at?: string | null;
          readonly html_url?: string;
          readonly head?: {
            readonly sha?: string;
            readonly ref?: string;
            readonly repo?: { readonly full_name?: string } | null;
          } | null;
        };
        const htmlUrl = prJson.html_url ?? `https://github.com/${resolved.slug}/pull/${prNumber}`;
        if (prJson.merged || prJson.merged_at) {
          return { state: "merged", prNumber, htmlUrl };
        }
        if (prJson.state && prJson.state !== "open") {
          throw new Error(ctx.t("mergeGate.prClosed", { prNumber }));
        }
        const headSha = prJson.head?.sha?.trim();
        if (!headSha) {
          throw new Error(
            ctx.t("mergeGate.missingHeadSha", {
              prNumber,
              context: formatPrRepoContext(resolved.slug, resolved.cwd, resolved.fromConfigFallback, ctx.t),
            }),
          );
        }
        const headRef = prJson.head?.ref?.trim();
        const headRepoFullName = prJson.head?.repo?.full_name?.trim();
        return {
          state: "open",
          pr: {
            prNumber,
            title: (prJson.title ?? "").trim(),
            headSha,
            ...(headRef ? { headRef } : {}),
            ...(headRepoFullName ? { headRepoFullName } : {}),
            htmlUrl,
          },
        };
      };

      /**
       * Merge a user-approved PR through the GitHub API pinned to the approved head sha.
       * HTTP 409 means the head moved after approval: report it so the caller asks again.
       */
      const mergePrPinnedSha = async (
        resolved: ResolvedMergeGateRepo,
        pr: OpenPrMergeSnapshot,
        verdict: ChangeVerdict,
      ) => {
        const { prNumber, headSha } = pr;
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const headers = buildGithubHeaders();
        const repoPath = `${apiBaseUrl}/repos/${resolved.owner}/${resolved.repo}`;
        const mergeMethod = await resolveRepoMergeMethod(resolved);

        let mergeCommitSha: string | undefined;
        let mergeRes: Response | undefined;
        let networkError: string | undefined;
        try {
          mergeRes = await fetchFn(`${repoPath}/pulls/${prNumber}/merge`, {
            method: "PUT",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ sha: headSha, merge_method: mergeMethod }),
          });
        } catch (err) {
          networkError = err instanceof Error ? err.message : String(err);
        }

        if (!mergeRes) {
          // No HTTP status (timeout / connection reset): GitHub may already have merged.
          const unknownMsg = ctx.t("mergeGate.mergeNoResponse", {
            prNumber,
            error: networkError ?? ctx.t("common.networkError"),
            url: pr.htmlUrl,
          });
          let after:
            | {
                readonly merged?: boolean;
                readonly merged_at?: string | null;
                readonly merge_commit_sha?: string | null;
                readonly head?: { readonly sha?: string } | null;
              }
            | undefined;
          try {
            const check = await fetchFn(`${repoPath}/pulls/${prNumber}`, { method: "GET", headers });
            if (check.ok) after = (await check.json()) as typeof after;
          } catch {
            after = undefined;
          }
          if (!after) throw new Error(unknownMsg);
          if (!(after.merged || after.merged_at)) {
            throw new Error(
              ctx.t("mergeGate.mergeFailedConfirmed", {
                prNumber,
                error: networkError ?? ctx.t("common.networkError"),
              }),
            );
          }
          if (after.head?.sha?.trim() !== headSha) throw new Error(unknownMsg);
          mergeCommitSha = after.merge_commit_sha ?? undefined;
        } else if (mergeRes.status === 409) {
          return { headChanged: true as const };
        } else if (!mergeRes.ok) {
          let detail = "";
          try {
            const errBody: unknown = await mergeRes.json();
            if (errBody && typeof errBody === "object" && "message" in errBody) {
              detail = String(errBody.message ?? "");
            }
          } catch {
            // Ignore non-JSON error body
          }
          throw new Error(
            formatPrApiError(
              mergeRes.status === 405
                ? ctx.t("mergeGate.mergeNotAllowed", { prNumber })
                : ctx.t("mergeGate.mergeFailed", { prNumber }),
              `HTTP ${mergeRes.status}${detail ? `: ${detail}` : ""}`,
              resolved.slug,
              resolved.cwd,
              resolved.fromConfigFallback,
              ctx.t,
            ),
          );
        } else {
          const json = (await mergeRes.json().catch(() => ({}))) as { readonly sha?: string };
          mergeCommitSha = json.sha;
        }

        let branchDeleted = false;
        if (
          pr.headRef &&
          pr.headRef !== "main" &&
          pr.headRef !== "master" &&
          (!pr.headRepoFullName ||
            pr.headRepoFullName.toLowerCase() === resolved.slug.toLowerCase())
        ) {
          try {
            const delRes = await fetchFn(
              `${repoPath}/git/refs/heads/${encodeURIComponent(pr.headRef)}`,
              { method: "DELETE", headers },
            );
            branchDeleted = delRes.ok;
          } catch {
            branchDeleted = false;
          }
        }

        const commentResult = await upsertChangeGatePrComment(
          resolved,
          prNumber,
          formatGithubApprovedMergeComment(
            verdict,
            prNumber,
            {
              mergeMethod,
              ...(mergeCommitSha ? { mergedSha: mergeCommitSha } : {}),
              ...(pr.headRef ? { branchName: pr.headRef } : {}),
              branchDeleted,
            },
            ctx.t,
          ),
          resolved.cwd,
          resolved.fromConfigFallback,
        );

        prMergedHub.notifyMerged({
          slug: resolved.slug,
          number: prNumber,
          url: pr.htmlUrl,
          ...(pr.title ? { title: pr.title } : {}),
          ...(pr.headRef ? { branch: pr.headRef } : {}),
          ...(resolved.cwd ? { cwd: resolved.cwd } : {}),
        });

        return {
          headChanged: false as const,
          mergeMethod,
          mergeCommitSha,
          branchDeleted,
          commentAction: commentResult.action,
          commentError: commentResult.error,
        };
      };

      /**
       * Agent-callable: PRs that hit no high-risk rule are handed back for `gh pr merge`;
       * high-risk PRs get an in-session approval card that only the user can answer. On approval
       * the PR is merged pinned to the approved commit; a new commit (HTTP 409) asks again.
       */
      const mergeGateRequestCmd: CommandDefinition = {
        id: "github.merge-gate.request",
        domain: "github",
        action: "merge-gate.request",
        kind: "command",
        description:
          "Ask the user to approve merging high-risk Pull Requests via an in-session approval card and merge each approved PR pinned to the approved commit; PRs without high-risk findings are returned for a plain `gh pr merge`",
        positionalArgs: ["prNumbers"],
        cwdFromShell: true,
        inputSchema: {
          type: "object",
          required: ["prNumbers"],
          properties: {
            prNumbers: {
              type: "array",
              items: { type: "integer" },
              description: "One or more Pull Request numbers (e.g. `331` or `331 334`)",
            },
            cwd: { type: "string", format: "local-path", description: "Optional repository path (used to detect repo)" },
          },
        },
        handler: async (p, caller) => {
          if (caller && caller.kind !== "local") {
            throw new Error(
              ctx.t("mergeGate.requestLocalOnly", { kind: caller.kind }),
            );
          }
          const sessionId =
            typeof p.invokerSessionId === "string" ? p.invokerSessionId.trim() : "";
          if (!sessionId) {
            throw new Error(ctx.t("mergeGate.requestSessionRequired"));
          }
          const requestApproval = app.sessions.requestInteractiveApproval;
          if (!requestApproval) throw new Error(ctx.t("mergeGate.requestUnsupported"));
          const prNumbers = parsePrNumbersParam(p, "mira github merge-gate request 331 334");
          const resolved = await resolveMergeGateRepoContext(
            typeof p.cwd === "string" ? p.cwd : undefined,
          );

          const results: Record<string, unknown>[] = [];
          for (const prNumber of prNumbers) {
            // Loops only when the PR head moved after approval (HTTP 409): re-check and ask again.
            for (;;) {
              const inspection = await fetchPrForMerge(resolved, prNumber);
              if (inspection.state === "merged") {
                results.push({
                  prNumber,
                  status: "already_merged",
                  message: ctx.t("mergeGate.requestAlreadyMerged", { prNumber }),
                  url: inspection.htmlUrl,
                });
                break;
              }
              const { pr } = inspection;
              if (app.team) {
                const { subject: rigorSubject } = await buildChangeSubjectFromPr(
                  resolved,
                  prNumber,
                  resolved.cwd,
                  resolved.fromConfigFallback,
                );
                const rigor = await app.team.checkMergeReadiness({
                  cwd: resolved.cwd,
                  headSha: pr.headSha,
                  files: rigorSubject.files.map((f) => f.path),
                  patch: rigorSubject.diff,
                  labels: rigorSubject.labels,
                  sessionId,
                });
                if (!rigor.ok) {
                  results.push({
                    prNumber,
                    status: "blocked_rigor",
                    message:
                      rigor.blockedReason ??
                      ctx.t("mergeGate.blockedRigor", { prNumber }),
                    rigor,
                    url: pr.htmlUrl,
                  });
                  break;
                }
              }
              const verdict = await ensureCurrentHeadVerdict(resolved, prNumber, pr.headSha);
              if (verdict.allowed) {
                results.push({
                  prNumber,
                  status: "allowed",
                  canMergeWithGh: true,
                  message: ctx.t("mergeGate.requestAllowed", { prNumber }),
                  url: pr.htmlUrl,
                });
                break;
              }
              const rules = describeFailedFindings(verdict, ctx.t);
              const decision = await requestApproval(sessionId, {
                action: ctx.t("mergeGate.requestAction", { prNumber }),
                detail: {
                  kind: "merge-approval",
                  userOnly: true,
                  ruleId: "merge-gate.high-risk",
                  repo: resolved.slug,
                  prNumber,
                  headSha: pr.headSha,
                  rules,
                  htmlUrl: pr.htmlUrl,
                  summary: ctx.t("mergeGate.requestSummary", {
                    prNumber,
                    titlePart: pr.title
                      ? ctx.t("mergeGate.requestTitlePart", { title: pr.title })
                      : "",
                    count: rules.length,
                    sha: pr.headSha.slice(0, 8),
                  }),
                },
              });
              if (decision.kind === "deny") {
                results.push({
                  prNumber,
                  status: "denied",
                  message: ctx.t("mergeGate.requestDenied", { prNumber }),
                  ...(decision.reason ? { reason: decision.reason } : {}),
                  url: pr.htmlUrl,
                });
                break;
              }
              const merged = await mergePrPinnedSha(resolved, pr, verdict);
              if (merged.headChanged) continue;
              results.push({
                prNumber,
                status: "merged",
                message: ctx.t("mergeGate.requestMerged", { prNumber }),
                revision: pr.headSha,
                mergeMethod: merged.mergeMethod,
                ...(merged.mergeCommitSha ? { mergeCommitSha: merged.mergeCommitSha } : {}),
                ...(pr.headRef ? { branch: pr.headRef } : {}),
                branchDeleted: merged.branchDeleted,
                commentAction: merged.commentAction,
                ...(merged.commentError ? { commentError: merged.commentError } : {}),
                url: pr.htmlUrl,
              });
              break;
            }
          }
          return results.length === 1 ? { ok: true, ...results[0] } : { ok: true, results };
        },
      };

      const claimGuardHook = createGithubClaimGuardHook({
        engine: claimEngine,
        resolveRepo: resolveRepoForCwd,
        getEffectivePolicy,
        getClaimToolName: resolveClaimToolName,
        t: (key, params) => ctx.t(key, params),
        async getClaim(repo, issueNumber, policy, options, cwd) {
          const svc = issueBoardClaimService();
          if (!svc) {
            return claimEngine.getClaim(repo, issueNumber, policy, options);
          }
          try {
            const serviceCwd =
              cwd?.trim() ??
              ctx.config.defaultWorkspace ??
              process.cwd();
            const claim = await svc.getClaim({
              cwd: serviceCwd,
              id: `github:${repo.slug}#${issueNumber}`,
              provider: "github",
            });
            return {
              ok: true,
              claim: claim
                ? legacyClaimFromBridge(claim, repo.slug, issueNumber)
                : null,
            };
          } catch (error) {
            return {
              ok: false,
              claim: null,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        },
        getSessionCwd(sessionId) {
          const snap = app.sessions.get?.(sessionId);
          return snap?.projectCwd ?? snap?.cwd;
        },
        async getSessionDeliveryTarget(rootSessionId) {
          const snap = app.sessions.get?.(rootSessionId);
          const explicit = parseDeliveryTarget(snap?.metadata?.deliveryTarget);
          if (explicit) return explicit;
          // No launch-time target (secretary dispatch, plain sessions): the repo policy target
          // applies, so `auto` merges still pass through the merge gate.
          const repo = resolveRepoForCwd(snap?.projectCwd ?? snap?.cwd);
          if (!repo) return undefined;
          return (await getEffectivePolicy(repo.slug)).deliveryTarget;
        },
        async verifyMergeGateApproval({ repo, prNumber, checkoutDir, sessionId }) {
          // Hook rejection reasons are model-facing and must stay single-source English.
          const guidance = defaultTranslate("guard.mergeGateBlockGuidance");
          if (!app.changeGate) {
            return {
              allow: false,
              ruleId: "delivery-target.auto.no-service",
              reason: defaultTranslate("guard.auto.noService", { guidance }),
            };
          }
          const headInfo = await fetchPrHeadInfo(repo, prNumber, checkoutDir);
          if (!headInfo) {
            return {
              allow: false,
              ruleId: "delivery-target.auto.no-head-sha",
              reason: defaultTranslate("guard.auto.noHeadSha", { guidance }),
            };
          }
          const key = `github:${repo.slug}#${headInfo.prNumber}`;
          const snap = sessionId ? app.sessions.get?.(sessionId) : undefined;
          const cwd = checkoutDir ?? snap?.projectCwd ?? snap?.cwd ?? process.cwd();
          let subjectForRigor: ChangeSubject | undefined;
          let verdict = await app.changeGate.get(key, headInfo.headSha);
          if (!verdict) {
            // Never evaluated for this commit: evaluate now so low-risk PRs merge without a detour.
            const { subject } = await buildChangeSubjectFromPr(repo, headInfo.prNumber, cwd);
            subjectForRigor = subject;
            if (subject.revision !== headInfo.headSha) {
              return {
                allow: false,
                ruleId: "delivery-target.auto.head-changed",
                reason: defaultTranslate("guard.auto.headChanged", {
                  prNumber: headInfo.prNumber,
                }),
              };
            }
            verdict = await app.changeGate.evaluate(subject);
            await upsertChangeGatePrComment(
              repo,
              headInfo.prNumber,
              formatGithubChangeVerdictComment(verdict, headInfo.prNumber, ctx.t),
              cwd,
              false,
            );
          }
          if (app.team) {
            if (!subjectForRigor) {
              const built = await buildChangeSubjectFromPr(repo, headInfo.prNumber, cwd).catch(
                () => undefined,
              );
              subjectForRigor = built?.subject;
            }
            if (!subjectForRigor) {
              return {
                allow: false,
                ruleId: "delivery-target.rigor.unavailable",
                reason: defaultTranslate("guard.auto.rigorUnavailable", {
                  prNumber: headInfo.prNumber,
                }),
              };
            }
            const rigor = await app.team.checkMergeReadiness({
              cwd,
              headSha: headInfo.headSha,
              files: subjectForRigor.files.map((f) => f.path),
              patch: subjectForRigor.diff,
              labels: subjectForRigor.labels,
              ...(sessionId ? { sessionId } : {}),
            });
            if (!rigor.ok) {
              return {
                allow: false,
                ruleId: "delivery-target.rigor.missing",
                reason:
                  rigor.blockedReason ??
                  defaultTranslate("guard.auto.rigorMissing", {
                    prNumber: headInfo.prNumber,
                  }),
              };
            }
          }
          if (verdict.allowed) {
            return { allow: true };
          }
          const rules = describeFailedFindings(verdict, defaultTranslate);
          return {
            allow: false,
            ruleId: "delivery-target.auto.high-risk",
            reason: defaultTranslate("guard.auto.highRisk", {
              prNumber: headInfo.prNumber,
              rules: rules.join(defaultTranslate("common.semicolon")),
              guidance,
            }),
          };
        },
        getBoundIssuesForSession(rootSessionId) {
          const nums: number[] = [];
          for (const entry of getBindingsForSession(rootSessionId)) {
            if (!nums.includes(entry.issueNumber)) {
              nums.push(entry.issueNumber);
            }
          }
          const snap = app.sessions.get?.(rootSessionId);
          const metaList = snap?.metadata?.issueNumbers;
          if (Array.isArray(metaList)) {
            for (const n of metaList) {
              const num = Number(n);
              if (Number.isInteger(num) && num > 0 && !nums.includes(num)) {
                nums.push(num);
              }
            }
          }
          return nums;
        },
        async fetchPrBody(repo, prNumber) {
          const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
          try {
            const res = await fetchFn(
              `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/pulls/${prNumber}`,
              { method: "GET", headers: buildGithubHeaders() },
            );
            if (!res.ok) return null;
            const json = (await res.json()) as { readonly body?: string | null };
            return typeof json.body === "string" ? json.body : null;
          } catch {
            return null;
          }
        },
      });

      ctx.contribute(TOOL_EXTENSION_POINT, toolProvider);
      ctx.contribute(HOOK_EXTENSION_POINT, claimGuardHook);

      const patchLocalIssue = async (
        slug: string | undefined,
        issueNumber: number,
        patch: Record<string, unknown>,
      ): Promise<void> => {
        await withRepoLock(slug, async () => {
          const issues = await loadIssues(slug);
          let found = false;
          const next = issues.map((item) => {
            if (item.number !== issueNumber) return item;
            found = true;
            return { ...item, ...patch } as SyncedGithubIssue;
          });
          if (found) {
            await saveIssues(next, slug);
          }
        });
      };

      const precheckIssueStartForProvider = async (args: {
        readonly repo: { readonly owner: string; readonly repo: string; readonly slug: string };
        readonly issueNumber: number;
        readonly cwd: string;
        readonly input: IssueStartCheckInput;
      }): Promise<IssueStartCheckResult | undefined> => {
        const { repo, issueNumber, cwd, input } = args;
        const policy = await getEffectivePolicy(repo.slug);
        const issues = await loadIssues(repo.slug);
        let target = issues.find((item) => item.number === issueNumber);
        if (!target) {
          const detail = await syncIssueDetail(issueNumber, cwd).catch(
            () => ({ ok: false as const, message: ctx.t("common.syncFailed") }),
          );
          target = "issue" in detail ? detail.issue : undefined;
        }
        if (!target || input.action === "triage") {
          return { ok: true };
        }
        const storedReview = await loadIssueReviewState(repo.slug, issueNumber);
        const botLogins = await resolveEffectiveBotLogins(repo.slug);
        const trustedMaintainers = collectTrustedMaintainerLogins(
          issues,
          policy,
          repo.owner,
        );
        const externalGate = evaluateExternalIssueGate(
          target,
          target.commentsList ?? [],
          policy,
          {
            storedReview,
            ...(botLogins.length > 0 ? { botLogin: botLogins } : {}),
            repoOwner: repo.owner,
            trustedMaintainers,
            t: ctx.t,
          },
        );
        if (!externalGate.allowed) {
          return {
            ok: false,
            code: String(externalGate.skipReason ?? "external_review"),
            message: externalGate.message,
          };
        }
        if (policy.skipParentIssues && !input.ignoreParent) {
          const subIssues = await claimEngine.fetchSubIssuesSummary(repo, issueNumber);
          if (subIssues && openSubIssueCount(subIssues) > 0) {
            return {
              ok: false,
              code: "parent_issue",
              message: ctx.t("start.parentIssue", {
                reason: formatParentIssueReason(issueNumber, subIssues, ctx.t),
              }),
            };
          }
        }
        if (
          !input.ignoreBlocked &&
          !input.forceClaim &&
          policy.checkBlockedDependencies
        ) {
          const blockers = await claimEngine.fetchOpenBlockers(repo, issueNumber, {
            body: target.body,
          });
          if (blockers.length > 0) {
            const summary = blockers
              .map((b) => `#${b.number}${b.title ? ` ${b.title}` : ""}`)
              .join(ctx.t("common.listSeparator"));
            return {
              ok: false,
              code: "blocked_dependency",
              blockers: blockers.map((b) => ({
                id: String(b.number),
                ...(b.title ? { title: b.title } : {}),
              })),
              message: ctx.t("start.blockedDependency", { number: issueNumber, summary }),
            };
          }
        }
        const candidatePaths = parsePathsInput(input.paths);
        if (
          candidatePaths.length > 0 &&
          !input.forceClaim &&
          !input.allowOverlap
        ) {
          const overlap = await claimEngine.checkPathOverlap({
            repo,
            prefixes: candidatePaths,
            cwd,
            baseBranch: policy.overlapBaseBranch || undefined,
          });
          if (overlap.hasOverlap) {
            const sources = overlap.conflicts
              .map((c) => c.label)
              .join(ctx.t("common.semicolon"));
            return {
              ok: false,
              code: "path_overlap",
              message: ctx.t("start.pathOverlap", { number: issueNumber, sources }),
            };
          }
        }
        if (!input.forceClaim && !input.takeover && !input.fromTriage) {
          const active = findActiveIssueSession(repo.slug, issueNumber);
          if (active) {
            return {
              ok: false,
              code: "active_session",
              message: ctx.t("start.activeSession", {
                number: issueNumber,
                sessionId: active.id,
                reason: active.reason ?? ctx.t("common.stillWorking"),
              }),
            };
          }
        }
        if (!input.forceClaim) {
          const existingWork = await findExistingIssueWork(
            repo,
            issueNumber,
            cwd,
            target.worktreeBranch,
          );
          if (existingWork) {
            return {
              ok: false,
              code: "branch_or_pr_exists",
              message: ctx.t("start.existingWork", { number: issueNumber, existingWork }),
            };
          }
        }
        return { ok: true };
      };

      ctx.contribute(
        ISSUE_PROVIDER_POINT,
        createGithubIssueProvider({
          t: (key, params) => ctx.t(key, params),
          async checkRequiredComment({ repo, issueNumber, cwd }) {
            const policy = await getEffectivePolicy(repo.slug);
            if (!policy.requiredCommentHeading) return undefined;
            const known = (await loadIssues(repo.slug)).find((i) => i.number === issueNumber);
            const target = known ?? (await syncIssueDetail(issueNumber, cwd)).issue;
            if (!target) {
              return {
                ok: false,
                code: "not_ready",
                message: ctx.t("requiredComment.unavailable", { number: issueNumber }),
              };
            }
            const missing = await findMissingComment(target, policy, repo.slug, cwd);
            if (!missing) return undefined;
            return {
              ok: false,
              ...missing,
              ...(missing.code === "missing_required_comment" && policy.requiredCommentPrompt
                ? { preparePrompt: policy.requiredCommentPrompt }
                : {}),
            };
          },
          resolveRepo(cwd) {
            const parsed = resolveRepoForCwd(cwd);
            return parsed
              ? { owner: parsed.owner, repo: parsed.repo, slug: parsed.slug }
              : null;
          },
          getApiBaseUrl() {
            return normalizeBaseUrl(ctx.config.apiBaseUrl);
          },
          buildHeaders() {
            return buildGithubHeaders();
          },
          fetchImpl: fetchFn,
          async loadIssues(slug) {
            return loadIssues(slug);
          },
          getLastSyncAt(slug) {
            const ts = syncAtCache.get(storageKeyFor(STORAGE_LAST_SYNC_KEY, slug));
            return typeof ts === "number" ? new Date(ts).toISOString() : undefined;
          },
          async syncIssues(cwd) {
            return syncIssues(cwd);
          },
          async syncIssueDetail(issueNumber, cwd) {
            return syncIssueDetail(issueNumber, cwd);
          },
          async markIssueStatus(issueNumber, status, cwd) {
            return markIssueStatus(issueNumber, status, cwd);
          },
          patchLocalIssue,
          async getPolicy(slug) {
            const policy = await getEffectivePolicy(slug);
            return {
              blockingLabels: policy.blockingLabels,
              claimMode: policy.claimMode,
              ...(typeof policy.claimLeaseMinutes === "number"
                ? { claimLeaseMinutes: policy.claimLeaseMinutes }
                : {}),
            };
          },
          async loadClaim(scope, key) {
            const parsed = parseGithubIssueKey(key);
            const repo = parsed ? parseRepoFromSlug(parsed.slug) : null;
            if (!parsed || !repo) return undefined;
            const policy = await getEffectivePolicy(repo.slug);
            const res = await claimEngine.getClaim(
              repo,
              parsed.issueNumber,
              policy,
              { fresh: true },
            );
            if (!res.ok) return undefined;
            return res.claim ? snapshotFromLegacyClaim(res.claim) : null;
          },
          async listClaims(scope) {
            const repo = resolveRepoForCwd(scope.cwd);
            if (!repo) return undefined;
            const policy = await getEffectivePolicy(repo.slug);
            const res = await claimEngine.listClaims(repo, policy, {
              fresh: true,
            });
            if (!res.ok) return undefined;
            return [...res.claims.values()].map((claim) => ({
              key: githubIssueKey(repo.slug, claim.issueNumber),
              claim: snapshotFromLegacyClaim(claim),
            }));
          },
          async writeClaim(
            scope,
            key,
            input: IssueClaimWriteInput,
          ): Promise<IssueClaimWriteResult> {
            const parsed = parseGithubIssueKey(key);
            const repo = parsed ? parseRepoFromSlug(parsed.slug) : null;
            if (!parsed || !repo) {
              return {
                ok: false,
                code: "REMOTE_ERROR",
                message: ctx.t("common.invalidGithubIssueId"),
              };
            }
            const issueNumber = parsed.issueNumber;
            const policy = await getEffectivePolicy(repo.slug);
            const cwd = input.cwd ?? scope.cwd;
            const asWriteResult = (
              res: ClaimOperationResult,
            ): IssueClaimWriteResult => {
              const extra: Record<string, unknown> = {};
              if (res.blockers !== undefined) extra.blockers = res.blockers;
              if (res.subIssues !== undefined) extra.subIssues = res.subIssues;
              if (res.overlap !== undefined) extra.overlap = res.overlap;
              if (res.renewed !== undefined) extra.renewed = res.renewed;
              return {
                ok: res.ok,
                message: res.message,
                ...(res.code ? { code: res.code } : {}),
                ...(res.claim
                  ? { claim: snapshotFromLegacyClaim(res.claim) }
                  : {}),
                ...(res.conflictHolder
                  ? {
                      conflictHolder: snapshotFromLegacyClaim(
                        res.conflictHolder,
                      ),
                    }
                  : {}),
                ...(res.takenOverFrom
                  ? {
                      takenOverFrom: snapshotFromLegacyClaim(res.takenOverFrom),
                    }
                  : {}),
                ...(Object.keys(extra).length > 0 ? { extra } : {}),
              };
            };
            if (input.action === "release") {
              return asWriteResult(
                await claimEngine.releaseClaim({
                  repo,
                  issueNumber,
                  policy,
                  cwd,
                  ...(input.sessionId ? { sessionId: input.sessionId } : {}),
                  ...(input.ownerToken
                    ? { ownerToken: input.ownerToken }
                    : {}),
                  ...(input.force === true ? { force: true } : {}),
                  ...(input.compareAndDelete === true
                    ? { compareAndDelete: true }
                    : {}),
                  ...(input.expectedCommitSha
                    ? { expectedCommitSha: input.expectedCommitSha }
                    : {}),
                  ...(input.expectedOwnerToken
                    ? { expectedOwnerToken: input.expectedOwnerToken }
                    : {}),
                  ...(input.expectedSessionId
                    ? { expectedSessionId: input.expectedSessionId }
                    : {}),
                  ...(input.expectedExpiresAt
                    ? { expectedExpiresAt: input.expectedExpiresAt }
                    : {}),
                }),
              );
            }
            if (input.action === "bind") {
              const targetSession =
                input.targetSessionId ?? input.sessionId ?? "cli";
              const expectedSessionId =
                input.expectedSessionId ??
                (input.targetSessionId ? input.sessionId : undefined);
              const fromToken =
                input.fromToken ?? input.expectedOwnerToken ?? input.ownerToken;
              const res = await claimEngine.handoverClaim({
                repo,
                issueNumber,
                policy,
                sessionId: targetSession,
                cwd,
                ...(fromToken ? { fromToken } : {}),
                ...(expectedSessionId ? { expectedSessionId } : {}),
                ...(input.expectedCommitSha
                  ? { expectedCommitSha: input.expectedCommitSha }
                  : {}),
                ...(input.worktree ? { worktree: input.worktree } : {}),
                ...(input.branch ? { branch: input.branch } : {}),
                ...(input.paths ? { paths: input.paths } : {}),
                ...(input.kind ? { kind: input.kind } : {}),
              });
              if (res.ok && res.claim) {
                await bindClaimedIssueToSession(
                  repo,
                  issueNumber,
                  res.claim.sessionId,
                  res.claim,
                ).catch(() => {});
              }
              return asWriteResult(res);
            }
            if (input.action === "handover") {
              const sessionId = input.sessionId ?? "cli";
              const res = await claimEngine.handoverClaim({
                repo,
                issueNumber,
                policy,
                sessionId,
                cwd,
                ...(input.fromToken ? { fromToken: input.fromToken } : {}),
                ...(input.worktree ? { worktree: input.worktree } : {}),
                ...(input.branch ? { branch: input.branch } : {}),
                ...(input.paths ? { paths: input.paths } : {}),
                ...(input.force === true ? { force: true } : {}),
                ...(input.kind ? { kind: input.kind } : {}),
              });
              if (res.ok && res.claim) {
                await bindClaimedIssueToSession(
                  repo,
                  issueNumber,
                  res.claim.sessionId,
                  res.claim,
                ).catch(() => {});
              }
              return asWriteResult(res);
            }
            const issues = await loadIssues(parsed.slug).catch(() => []);
            const found = issues.find((item) => item.number === issueNumber);
            const sessionId = input.sessionId ?? "cli";
            const res = await claimEngine.acquireClaim({
              repo,
              issueNumber,
              policy,
              sessionId,
              cwd,
              ...(found ? { issueLabels: found.labels } : {}),
              ...(input.worktree
                ? { worktree: input.worktree }
                : cwd
                  ? { worktree: cwd }
                  : {}),
              ...(input.branch ? { branch: input.branch } : {}),
              ...(input.paths ? { paths: input.paths } : {}),
              ...(input.allowOverlap
                ? { allowOverlap: input.allowOverlap }
                : {}),
              ...(input.ignoreBlocked
                ? { ignoreBlocked: input.ignoreBlocked }
                : {}),
              ...(input.ignoreParent
                ? { ignoreParent: input.ignoreParent }
                : {}),
              ...(input.force === true ? { force: true } : {}),
              ...(input.takeover === true ? { takeover: true } : {}),
              ...(input.kind ? { kind: input.kind } : {}),
            });
            if (res.ok && res.claim) {
              await bindClaimedIssueToSession(
                repo,
                issueNumber,
                res.claim.sessionId,
                res.claim,
              ).catch(() => {});
            }
            return asWriteResult(res);
          },
          async mirrorClaim(scope, key, input) {
            const parsed = parseGithubIssueKey(key);
            if (!parsed) return;
            if (input.action === "release") {
              await claimEngine.removeStoredClaimRecord(
                parsed.slug,
                parsed.issueNumber,
              );
              await claimEngine.clearStoredClaimToken(
                parsed.slug,
                parsed.issueNumber,
                {
                  cwd: input.previous?.worktree ?? scope.cwd,
                  sessionIds: [
                    input.previous?.sessionId,
                    input.claim?.sessionId,
                  ],
                },
              );
              return;
            }
            if (!input.claim) return;
            const record = legacySnapshotToRecord(
              input.claim,
              parsed.slug,
              parsed.issueNumber,
            );
            await claimEngine.upsertStoredClaimRecord(parsed.slug, record);
            if (record.mode === "remote") {
              await claimEngine.setStoredClaimToken(
                parsed.slug,
                parsed.issueNumber,
                {
                  ownerToken: record.ownerToken,
                  sessionId: record.sessionId,
                },
                {
                  cwd: record.worktree ?? scope.cwd,
                  ...(input.previous?.sessionId
                    ? { previousSessionId: input.previous.sessionId }
                    : {}),
                },
              );
            }
            const boundRepo = parseRepoFromSlug(parsed.slug);
            if (boundRepo) {
              await bindClaimedIssueToSession(
                boundRepo,
                parsed.issueNumber,
                input.claim.sessionId,
                record,
              ).catch(() => {});
            }
          },
          precheckStart: precheckIssueStartForProvider,
          async resolveDependencies({ repo, issueNumber, body, fresh, signal }) {
            const cachedIssues = await loadIssues(repo.slug);
            return claimEngine.resolveDependencies(repo, issueNumber, {
              ...(body !== undefined ? { body } : {}),
              cachedIssues,
              ...(fresh !== undefined ? { fresh } : {}),
              ...(signal ? { signal } : {}),
              resolveLinkedPrState: async (depNum, cached) => {
                if (!fresh) return cached?.pullRequest?.state;
                return resolveLiveLinkedPrState(repo, depNum);
              },
            });
          },
          watch(_scope, onChange) {
            providerWatchers.add(onChange);
            return () => {
              providerWatchers.delete(onChange);
            };
          },
          claimRef(key) {
            const parsed = parseGithubIssueKey(key);
            if (!parsed) return undefined;
            const cached = claimPolicyCache.get(parsed.slug.toLowerCase());
            const prefix = cached?.prefix ?? DEFAULT_CLAIM_REF_PREFIX;
            const refKey = `${prefix}${parsed.issueNumber}`;
            return { refKey, refName: `refs/${refKey}` };
          },
          claimLeaseMinutes(action) {
            for (const entry of claimPolicyCache.values()) {
              if (
                typeof entry.leaseMinutes === "number" &&
                entry.leaseMinutes > 0
              ) {
                return entry.leaseMinutes;
              }
            }
            return action === "triage" ? 30 : undefined;
          },
          async onSessionStarted(started) {
            const repo = started.repo;
            if (started.mode === "triage") {
              await withRepoLock(repo.slug, async () => {
                const latest = await loadIssues(repo.slug);
                const target = latest.find(
                  (item) => item.number === started.issueNumber,
                );
                if (!target) return;
                const prevSessionIds =
                  target.sessionIds ??
                  (target.sessionId ? [target.sessionId] : []);
                const nextSessionIds = prevSessionIds.includes(started.sessionId)
                  ? prevSessionIds
                  : [...prevSessionIds, started.sessionId];
                await saveIssues(
                  latest.map((item) =>
                    item.number === started.issueNumber
                      ? {
                          ...item,
                          sessionId: started.sessionId,
                          sessionMode: "triage" as const,
                          sessionIds: nextSessionIds,
                          workspaceCwd: started.cwd,
                        }
                      : item,
                  ),
                  repo.slug,
                );
              });
              await syncSessionMetadataForSession(started.sessionId, repo.slug);
              return;
            }
            await bindClaimedIssueToSession(
              repo,
              started.issueNumber,
              started.sessionId,
            );
            await patchLocalIssue(repo.slug, started.issueNumber, {
              sessionMode: "work",
              ...(started.worktree !== undefined
                ? { useWorktree: started.worktree }
                : {}),
              ...(started.branch ? { worktreeBranch: started.branch } : {}),
            });
          },
        }),
      );

      // Fact-based delivery — look up the PR for a pushed, unmerged branch.
      // Abstain (undefined) for non-GitHub remotes; throw on lookup failure so Core
      // fails closed instead of treating "couldn't check" as "no PR".
      const deliveryPrChecker: SessionDeliveryPrChecker = {
        id: "github-issues.pr",
        async check(input) {
          const remote = input.remoteUrl ? parseRepoSlug(input.remoteUrl) : null;
          if (!remote || !/github\.com[/:]/i.test(input.remoteUrl ?? "")) {
            return undefined;
          }
          await ensureGhCliToken();
          const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
          const head = encodeURIComponent(`${remote.owner}:${input.branch}`);
          const res = await fetchFn(
            `${apiBaseUrl}/repos/${remote.owner}/${remote.repo}/pulls?state=all&head=${head}&per_page=20`,
            { method: "GET", headers: buildGithubHeaders() },
          );
          if (!res.ok) {
            throw new Error(`GitHub PR lookup failed (HTTP ${res.status})`);
          }
          const pulls = (await res.json()) as ReadonlyArray<{
            readonly number: number;
            readonly html_url?: string;
            readonly title?: string;
            readonly state: "open" | "closed";
            readonly draft?: boolean;
            readonly merged_at?: string | null;
            readonly head?: { readonly sha?: string };
          }>;
          const toInfo = (p: (typeof pulls)[number]): SessionDeliveryPrInfo => ({
            number: p.number,
            ...(p.html_url ? { url: p.html_url } : {}),
            ...(p.title ? { title: p.title } : {}),
            state: p.merged_at ? "merged" : p.state === "open" ? "open" : "closed",
            ...(p.draft ? { draft: true } : {}),
            provider: "github",
            ...(p.head?.sha ? { headSha: p.head.sha } : {}),
          });
          const pickLive = (infos: readonly SessionDeliveryPrInfo[]) =>
            infos.find((p) => p.state === "merged") ??
            infos.find((p) => p.state === "open");
          const byBranch = pulls.map(toInfo);
          const live = pickLive(byBranch);
          if (live) return live;
          // The branch may have been pushed under another name: match by HEAD commit.
          if (input.headSha) {
            const shaRes = await fetchFn(
              `${apiBaseUrl}/repos/${remote.owner}/${remote.repo}/commits/${input.headSha}/pulls?per_page=20`,
              { method: "GET", headers: buildGithubHeaders() },
            );
            // 404 / 422: GitHub does not know this commit, i.e. it was never pushed.
            if (!shaRes.ok && shaRes.status !== 404 && shaRes.status !== 422) {
              throw new Error(`GitHub PR lookup failed (HTTP ${shaRes.status})`);
            }
            if (shaRes.ok) {
              const byCommit = ((await shaRes.json()) as typeof pulls)
                .map(toInfo)
                .filter((p) => p.headSha === input.headSha);
              const match = pickLive(byCommit);
              if (match) return match;
            }
          }
          return byBranch[0] ?? null;
        },
      };
      ctx.contribute(
        SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
        deliveryPrChecker,
      );

      const migrationOrderCheck: ChangeCheck = {
        id: "github-issues.migration-order",
        async evaluate(subject) {
          const source = "check:migration-order";
          const paths = subject.files.map((f) => f.path);
          if (!paths.some((p) => parseMigrationVersion(p))) {
            return { source, passed: true, reason: ctx.t("migrationCheck.noneAdded") };
          }
          const m = /^github:([^/]+)\/([^#]+)#(\d+)$/.exec(subject.key);
          if (!m) return { source, passed: true, reason: ctx.t("migrationCheck.notGithubPr") };
          const [, owner, repoName, pr] = m;
          await ensureGithubAuthReady();
          const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
          const headers = buildGithubHeaders();
          const prRes = await fetchFn(
            `${apiBaseUrl}/repos/${owner}/${repoName}/pulls/${pr}`,
            { method: "GET", headers },
          );
          if (!prRes.ok) {
            throw new Error(ctx.t("migrationCheck.fetchBaseFailed", { status: prRes.status }));
          }
          const prJson = (await prRes.json()) as { readonly base?: { readonly ref?: string } };
          const baseRef = prJson.base?.ref;
          if (!baseRef) throw new Error(ctx.t("migrationCheck.noBaseRef"));
          const treeRes = await fetchFn(
            `${apiBaseUrl}/repos/${owner}/${repoName}/git/trees/${encodeURIComponent(baseRef)}?recursive=1`,
            { method: "GET", headers },
          );
          if (!treeRes.ok) {
            throw new Error(ctx.t("migrationCheck.fetchTreeFailed", { status: treeRes.status }));
          }
          const tree = (await treeRes.json()) as {
            readonly tree?: ReadonlyArray<{ readonly path?: string; readonly type?: string }>;
          };
          const basePaths = (tree.tree ?? [])
            .filter((e) => e.type === "blob" && typeof e.path === "string")
            .map((e) => e.path!);
          const violations = checkMigrationOrder(paths, basePaths);
          if (violations.length === 0) {
            return { source, passed: true, reason: ctx.t("migrationCheck.allHigher", { baseRef }) };
          }
          return {
            source,
            passed: false,
            reason: violations
              .map((v) =>
                ctx.t("migrationCheck.violation", {
                  path: v.path,
                  version: v.version,
                  baseMax: v.baseMax,
                  baseRef,
                }),
              )
              .join(ctx.t("common.semicolon")),
          };
        },
      };
      ctx.contribute(CHANGE_CHECK_CONTRIBUTION_POINT, migrationOrderCheck);

      ctx.contribute(COMMAND_CONTRIBUTION_POINT, syncCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, listCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, showCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, startCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, triageCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, startAutoCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, startBatchCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, configureCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, prCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, doneCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, reopenCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, claimStatusCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, claimAcquireCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, claimHandoverCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, claimReleaseCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, overlapCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, statusLabelCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, policyGetCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, policySetCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, policyResetCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, mergeGateCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, mergeGateRequestCmd);
      const githubReviewApi = async (
        apiPath: string,
        init: { readonly method: string; readonly body?: string },
      ): Promise<{ readonly ok: boolean; readonly status: number }> => {
        const baseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const headers: Record<string, string> = {
          ...buildGithubHeaders(),
          ...(init.body ? { "Content-Type": "application/json" } : {}),
        };
        try {
          const res = await fetchFn(`${baseUrl}${apiPath}`, {
            method: init.method,
            headers,
            ...(init.body ? { body: init.body } : {}),
          });
          return { ok: res.ok, status: res.status };
        } catch {
          return { ok: false, status: 0 };
        }
      };

      const applyExternalReviewVerdict = async (
        repo: ParsedRepo,
        target: SyncedGithubIssue,
        policy: GithubIssueWorkflowPolicy,
        result: ExternalReviewResult,
      ) => {
        const now = Date.now();
        if (result.verdict === "accepted") {
          const block = renderSpecBlock(result, ctx.t);
          const parsedSpec = extractRawSpecBlock(block, "body");
          const specHash = parsedSpec?.hash ?? hashSpecContent(block);
          const nextBody = upsertSpecBlockInBody(target.body, block);
          let specLocation: "body" | "comment" = "body";

          const editRes = await githubReviewApi(
            `/repos/${repo.owner}/${repo.repo}/issues/${target.number}`,
            {
              method: "PATCH",
              body: JSON.stringify({ body: nextBody }),
            },
          );
          if (!editRes.ok) {
            specLocation = "comment";
            await githubReviewApi(
              `/repos/${repo.owner}/${repo.repo}/issues/${target.number}/comments`,
              {
                method: "POST",
                body: JSON.stringify({ body: block }),
              },
            );
          }

          const autoRelease =
            policy.releaseMode === "relaxed" &&
            result.risk === "low" &&
            result.scope === "small";
          const addedLabels: string[] = [];
          if (!autoRelease && policy.reviewLabels.pending) {
            await githubReviewApi(
              `/repos/${repo.owner}/${repo.repo}/issues/${target.number}/labels`,
              {
                method: "POST",
                body: JSON.stringify({ labels: [policy.reviewLabels.pending] }),
              },
            );
            addedLabels.push(policy.reviewLabels.pending);
          }

          await saveIssueReviewState(repo.slug, target.number, {
            specHash,
            verdict: "accepted",
            ...(result.risk ? { risk: result.risk } : {}),
            ...(result.scope ? { scope: result.scope } : {}),
            reviewedAt: now,
            ...(autoRelease ? { approvedAt: now, approvedBy: "relaxed-policy" } : {}),
          });

          // Reflect updated body/labels in local cache immediately.
          await withRepoLock(repo.slug, async () => {
            const list = await loadIssues(repo.slug);
            const updated = list.map((it) => {
              if (it.number !== target.number) return it;
              const nextLabels = Array.from(new Set([...it.labels, ...addedLabels]));
              return {
                ...it,
                ...(specLocation === "body" ? { body: nextBody } : {}),
                labels: nextLabels,
              };
            });
            await saveIssues(updated, repo.slug);
          });

          return {
            ok: true,
            issueNumber: target.number,
            verdict: result.verdict,
            specLocation,
            specHash,
            autoReleased: autoRelease,
            labelsAdded: addedLabels,
          };
        }

        const rejectLabel = policy.reviewLabels[result.verdict];
        const addedLabels: string[] = [];
        if (rejectLabel) {
          await githubReviewApi(
            `/repos/${repo.owner}/${repo.repo}/issues/${target.number}/labels`,
            {
              method: "POST",
              body: JSON.stringify({ labels: [rejectLabel] }),
            },
          );
          addedLabels.push(rejectLabel);
        }
        const dupNote =
          result.verdict === "duplicate" && result.duplicateOf
            ? ctx.t("externalReview.comment.duplicateNote", { number: result.duplicateOf })
            : "";
        await githubReviewApi(
          `/repos/${repo.owner}/${repo.repo}/issues/${target.number}/comments`,
          {
            method: "POST",
            body: JSON.stringify({
              body: ctx.t("externalReview.comment.verdictBody", {
                verdict: result.verdict,
                dupNote,
                summary: result.summary,
              }),
            }),
          },
        );
        if (policy.reviewCloseOnReject) {
          await githubReviewApi(
            `/repos/${repo.owner}/${repo.repo}/issues/${target.number}`,
            {
              method: "PATCH",
              body: JSON.stringify({ state: "closed" }),
            },
          );
        }
        await saveIssueReviewState(repo.slug, target.number, {
          verdict: result.verdict,
          reviewedAt: now,
        });
        await withRepoLock(repo.slug, async () => {
          const list = await loadIssues(repo.slug);
          const updated = list.map((it) =>
            it.number === target.number
              ? {
                  ...it,
                  labels: Array.from(new Set([...it.labels, ...addedLabels])),
                  ...(policy.reviewCloseOnReject ? { state: "closed" as const } : {}),
                }
              : it,
          );
          await saveIssues(updated, repo.slug);
        });
        return {
          ok: true,
          issueNumber: target.number,
          verdict: result.verdict,
          labelsAdded: addedLabels,
          closed: policy.reviewCloseOnReject,
        };
      };

      submitExternalReviewVerdictFn = async (sessionId, result) => {
        const entry = resolveExternalReviewTarget(sessionId);
        if (!entry) {
          return {
            ok: false,
            message: ctx.t("externalReview.submit.notReviewSession"),
          };
        }
        if (entry.applied) {
          return {
            ok: true,
            message: ctx.t("externalReview.submit.alreadyApplied", { number: entry.issueNumber }),
          };
        }
        const repo = parseRepoFromSlug(entry.repoSlug);
        if (!repo) {
          return {
            ok: false,
            message: ctx.t("externalReview.submit.invalidRepo", { repo: entry.repoSlug }),
          };
        }
        const issues = await loadIssues(repo.slug);
        const target = issues.find((i) => i.number === entry.issueNumber);
        if (!target) {
          return {
            ok: false,
            message: ctx.t("externalReview.submit.issueNotFound", { number: entry.issueNumber }),
          };
        }
        const policy = await getEffectivePolicy(repo.slug);
        const applied = await applyExternalReviewVerdict(repo, target, policy, result);
        entry.applied = true;
        return {
          ok: true,
          message:
            result.verdict === "accepted"
              ? ctx.t("externalReview.submit.appliedAccepted", { number: target.number })
              : ctx.t("externalReview.submit.appliedRejected", {
                  number: target.number,
                  verdict: result.verdict,
                }),
          data: applied,
        };
      };

      const reviewCmd: CommandDefinition = {
        id: "github.review",
        domain: "github",
        action: "review",
        kind: "command",
        cwdFromShell: true,
        description:
          "Start a read-only review session (no write tools, no worktree) for an external GitHub issue, or record a structured review verdict directly",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            cwd: { type: "string", format: "local-path", description: "Optional repository path override" },
            model: { type: "string", description: "Optional model reference; restricted to the lead candidate pool; single-run override is disabled by default; omit to let Mira choose from the candidate pool" },
            verdict: {
              type: "string",
              enum: ["accepted", "invalid", "duplicate", "harmful"],
              description: "Optional structured verdict to apply directly without spawning a session",
            },
            summary: { type: "string", description: "Summary when applying a direct verdict" },
            goal: { type: "string", description: "Normalized goal when verdict=accepted" },
            risk: { type: "string", enum: ["low", "medium", "high"] },
            scope: { type: "string", enum: ["small", "medium", "large"] },
            duplicateOf: { type: "integer", description: "Duplicate target issue number" },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwdOverride = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwdOverride);
          if (!parsed) {
            throw new Error(ctx.t("common.targetRepoNotDetected"));
          }
          const issues = await loadIssues(parsed.slug);
          const target = issues.find((i) => i.number === num);
          if (!target) {
            return {
              ok: false,
              message: ctx.t("common.issueNotFound", { number: num }),
              tone: "danger" as const,
            };
          }
          const policy = await getEffectivePolicy(parsed.slug);

          const directVerdict = p.verdict;
          if (
            directVerdict === "accepted" ||
            directVerdict === "invalid" ||
            directVerdict === "duplicate" ||
            directVerdict === "harmful"
          ) {
            const summary =
              typeof p.summary === "string" && p.summary.trim()
                ? p.summary.trim()
                : target.title;
            const duplicateOf =
              typeof p.duplicateOf === "number" && Number.isInteger(p.duplicateOf)
                ? p.duplicateOf
                : undefined;
            const result: ExternalReviewResult = {
              verdict: directVerdict,
              summary,
              ...(typeof p.goal === "string" && p.goal.trim() ? { goal: p.goal.trim() } : {}),
              ...(p.risk === "low" || p.risk === "medium" || p.risk === "high"
                ? { risk: p.risk }
                : {}),
              ...(p.scope === "small" || p.scope === "medium" || p.scope === "large"
                ? { scope: p.scope }
                : {}),
              ...(duplicateOf ? { duplicateOf } : {}),
            };
            return applyExternalReviewVerdict(parsed, target, policy, result);
          }

          const resolvedCwd = await resolveIssueWorkspaceCwd(
            parsed,
            cwdOverride,
            target.projectCwd,
          );
          if ("error" in resolvedCwd) {
            return { ok: false, message: resolvedCwd.error, tone: "warning" as const };
          }
          const { cwd } = resolvedCwd;

          const reviewPrompt = buildExternalReviewPrompt(
            target,
            parsed.slug,
            app.uiLanguage?.(),
          );

          const modelSpec = parseModelSpec(p.model);
          const session = await app.sessions.start({
            cwd,
            title: ctx.t("externalReview.review.sessionTitle", {
              number: target.number,
              title: target.title,
            }),
            prompt: reviewPrompt,
            ...(modelSpec.model ? { model: modelSpec.model } : {}),
            ...(modelSpec.thinkingLevel ? { thinkingLevel: modelSpec.thinkingLevel } : {}),
            permissionMode: "review",
            teamMode: false,
            worktree: false,
            metadata: {
              ...buildSessionMetadataForIssues([target], parsed.slug, undefined, {
                mode: "triage",
                unattended: false,
                useIssueBoard: issueBoardActive(),
              }),
              externalReview: {
                repoSlug: parsed.slug,
                issueNumber: target.number,
              },
            },
          });
          activeExternalReviewSessions.set(session.id, {
            repoSlug: parsed.slug,
            issueNumber: target.number,
            applied: false,
          });
          return {
            ok: true,
            sessionId: session.id,
            issueNumber: target.number,
            permissionMode: "review",
            worktree: false,
            message: ctx.t("externalReview.review.started", { sessionId: session.id }),
          };
        },
      };

      const reviewApproveCmd: CommandDefinition = {
        id: "github.review.approve",
        domain: "github",
        action: "review.approve",
        kind: "command",
        cwdFromShell: true,
        description:
          "Confirm a reviewed external GitHub issue for auto-start (removes the pending confirmation label and records approval)",
        positionalArgs: ["number"],
        inputSchema: {
          type: "object",
          required: ["number"],
          properties: {
            number: { type: "integer", description: "GitHub issue number" },
            cwd: { type: "string", format: "local-path", description: "Optional repository path override" },
          },
        },
        handler: async (p) => {
          const num = Number(p.number);
          const cwdOverride = typeof p.cwd === "string" ? p.cwd : undefined;
          const parsed = resolveRepoForCwd(cwdOverride);
          if (!parsed) {
            throw new Error(ctx.t("common.targetRepoNotDetected"));
          }
          const policy = await getEffectivePolicy(parsed.slug);
          const pendingLabel = policy.reviewLabels.pending.trim();
          if (pendingLabel) {
            await githubReviewApi(
              `/repos/${parsed.owner}/${parsed.repo}/issues/${num}/labels/${encodeURIComponent(pendingLabel)}`,
              { method: "DELETE" },
            ).catch(() => {});
          }
          const prev = (await loadIssueReviewState(parsed.slug, num)) ?? {};
          const approvedAt = Date.now();
          await saveIssueReviewState(parsed.slug, num, {
            ...prev,
            approvedAt,
            approvedBy: "maintainer",
          });
          await withRepoLock(parsed.slug, async () => {
            const list = await loadIssues(parsed.slug);
            const updated = list.map((it) =>
              it.number === num
                ? {
                    ...it,
                    labels: it.labels.filter(
                      (l) => l.trim().toLowerCase() !== pendingLabel.toLowerCase(),
                    ),
                  }
                : it,
            );
            await saveIssues(updated, parsed.slug);
          });
          return {
            ok: true,
            repo: parsed.slug,
            issueNumber: num,
            approvedAt,
            message: ctx.t("externalReview.review.approved", { number: num }),
          };
        },
      };

      ctx.contribute(COMMAND_CONTRIBUTION_POINT, reviewCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, reviewApproveCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, preflightCmd);

      const githubNewIssuesSourceSchema = z.object({
        labels: z
          .array(z.string())
          .default([])
          .describe("Optional label allowlist (empty by default; ingests all issues and filters by exclude labels and trusted author policy)"),
        excludeLabels: z
          .array(z.string())
          .default([])
          .describe("Exclude issues carrying any of these labels"),
        assignee: z
          .string()
          .optional()
          .describe("Only include issues assigned to this login"),
        authors: z
          .array(z.string())
          .default([])
          .describe("(Deprecated; automatically migrated to repository trustedAuthors policy)"),
      });

      const githubNewIssuesSource: AutomationSourceContribution = {
        id: "github.issues.new",
        get title() {
          return ctx.t("automation.new.title");
        },
        get description() {
          return ctx.t("automation.new.description");
        },
        scope: "project",
        configSchema: githubNewIssuesSourceSchema,
        async poll({ config, cwd, signal }) {
          if (signal.aborted) {
            throw new Error("Poll aborted");
          }
          const rawConfig = (config ?? {}) as Record<string, unknown>;
          const migration = migrateLegacyAutomationConfig(rawConfig, undefined, ctx.t);
          const parsedCfg = githubNewIssuesSourceSchema.parse({
            ...rawConfig,
            ...(migration.changed ? { labels: [...migration.labels] } : {}),
          });
          const syncRes = await syncIssues(cwd, "user", { signal });
          if (!syncRes.ok) {
            throw new Error(syncRes.message || "GitHub Issue sync failed");
          }
          if (signal.aborted) {
            throw new Error("Poll aborted");
          }
          const repo = resolveRepoForCwd(cwd);
          if (!repo) {
            return { items: [] };
          }
          const allIssues = await loadIssues(repo.slug);
          const basePolicy = await getEffectivePolicy(repo.slug);
          const sourcePolicy: GithubIssueWorkflowPolicy =
            migration.migratedTrustedAuthors
              ? {
                  ...basePolicy,
                  trustedAuthors: migration.migratedTrustedAuthors,
                  ...(migration.migratedExtraAuthors
                    ? {
                        trustedAuthorExtras: Array.from(
                          new Set([
                            ...basePolicy.trustedAuthorExtras,
                            ...migration.migratedExtraAuthors.map((x) =>
                              x.toLowerCase(),
                            ),
                          ]),
                        ),
                      }
                    : {}),
                }
              : basePolicy;
          const claimsMap =
            sourcePolicy.claimMode !== "off"
              ? (await claimEngine.listClaims(repo, sourcePolicy, { signal })).claims
              : new Map<number, IssueClaimRecord>();
          if (signal.aborted) {
            throw new Error("Poll aborted");
          }
          const allowLabels = parsedCfg.labels
            .map((l) => l.trim().toLowerCase())
            .filter(Boolean);
          const excludeLabels = new Set(
            [
              ...parsedCfg.excludeLabels,
              ...allConfiguredReviewLabels(sourcePolicy.reviewLabels),
            ]
              .map((l) => l.trim().toLowerCase())
              .filter(Boolean),
          );
          const requiredAssignee = parsedCfg.assignee?.trim().toLowerCase();

          const botLogins = await resolveEffectiveBotLogins(repo.slug);
          const trustedMaintainers = collectTrustedMaintainerLogins(
            allIssues,
            sourcePolicy,
            repo.owner,
          );
          const matched: SyncedGithubIssue[] = [];
          for (const issue of allIssues) {
            if (issue.state !== "open") continue;
            if (issue.workStatus !== "open") continue;
            if (issue.sessionId) {
              // A binding to a session that no longer exists (disposed/deleted) must not
              // block re-pickup; github.start already treats such sessions as free.
              const bound = app.sessions.get?.(issue.sessionId);
              if (!hasLiveSessionLookup || (bound && bound.status !== "disposed")) {
                continue;
              }
            }
            if (claimsMap.has(issue.number)) continue;
            if (
              classifyIssueReadiness(issue, sourcePolicy.blockingLabels, ctx.t)
                .readiness !== "ready"
            ) {
              continue;
            }

            const issueLabelsLower = issue.labels.map((l) => l.toLowerCase());
            if (issueLabelsLower.some((l) => excludeLabels.has(l))) {
              continue;
            }
            if (
              requiredAssignee &&
              !(issue.assignees ?? []).some(
                (a) => a.toLowerCase() === requiredAssignee,
              )
            ) {
              continue;
            }
            if (
              allowLabels.length > 0 &&
              !issueLabelsLower.some((l) => allowLabels.includes(l))
            ) {
              continue;
            }

            const storedReview = await loadIssueReviewState(repo.slug, issue.number);
            const gate = evaluateExternalIssueGate(
              issue,
              issue.commentsList ?? [],
              sourcePolicy,
              {
                storedReview,
                ...(botLogins.length > 0 ? { botLogin: botLogins } : {}),
                repoOwner: repo.owner,
                trustedMaintainers,
                t: ctx.t,
              },
            );
            if (!gate.allowed) continue;

            const candidatePaths = parseIssueBodyCandidatePaths(issue.body, cwd);
            if (candidatePaths.length > 0) {
              const overlap = await claimEngine.checkPathOverlap({
                repo,
                prefixes: candidatePaths,
                cwd,
                baseBranch: sourcePolicy.overlapBaseBranch || undefined,
              });
              if (overlap.hasOverlap) continue;
            }

            matched.push(issue);
          }

          return {
            items: matched.map((issue) => ({
              key: `${repo.slug}#${issue.number}`,
              title: `#${issue.number} ${issue.title}`,
              url: issue.url,
              data: {
                number: issue.number,
                title: issue.title,
                labels: issue.labels,
                url: issue.url,
                author: issue.author,
                authorAssociation: issue.authorAssociation ?? "",
              },
            })),
          };
        },
      };

      ctx.contribute(AUTOMATION_SOURCE_CONTRIBUTION_POINT, githubNewIssuesSource);

      const githubTriageIssuesSourceSchema = z.object({
        labels: z
          .array(z.string())
          .default([...DEFAULT_TRIAGE_LABELS])
          .describe("Labels that must all match (default: 来源:反馈, 待确认)"),
        excludeLabels: z
          .array(z.string())
          .default([])
          .describe("Exclude issues carrying any of these labels"),
        marker: z
          .string()
          .default(DEFAULT_TRIAGE_MARKER)
          .describe("Triage comment marker (issues with a comment containing this marker are skipped)"),
        retriggerMarker: z
          .string()
          .default("")
          .describe(
            "Optional retrigger marker (empty by default). When set, triage comments match at the start of the body, and a reply starting with this marker after the latest triage comment triggers triage again (appending that comment ID to the item key)",
          ),
      });

      const hasTriageMarkerComment = async (
        repo: { readonly owner: string; readonly repo: string; readonly slug: string },
        issue: SyncedGithubIssue,
        marker: string,
        signal: AbortSignal,
      ): Promise<boolean> => {
        if (!marker) return false;
        if (issue.commentsCount === 0) return false;
        await ensureGhCliToken();
        const headers = buildGithubHeaders();
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const MAX_COMMENT_PAGES = 5;
        for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
          if (signal.aborted) {
            throw new Error("Poll aborted");
          }
          const url = `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/issues/${issue.number}/comments?per_page=100&page=${page}`;
          const res = await fetchFn(url, { method: "GET", headers, signal });
          if (!res.ok) {
            throw new Error(
              ctx.t("automation.fetchCommentsFailed", {
                number: issue.number,
                status: res.status,
              }),
            );
          }
          const rawComments = (await res.json()) as GithubApiCommentResponse[];
          if (!Array.isArray(rawComments) || rawComments.length === 0) {
            return false;
          }
          if (
            rawComments.some(
              (c) => typeof c.body === "string" && c.body.includes(marker),
            )
          ) {
            return true;
          }
          if (rawComments.length < 100) {
            return false;
          }
        }
        return false;
      };

      const TRIAGE_COMMENTS_PER_PAGE = 100;
      const TRIAGE_COMMENT_MAX_PAGES = 50;

      /** Paginate through all Issue comments (GitHub returns them oldest first). */
      const fetchAllTriageComments = async (
        repo: { readonly owner: string; readonly repo: string },
        issue: SyncedGithubIssue,
        signal: AbortSignal,
      ): Promise<GithubApiCommentResponse[]> => {
        if (issue.commentsCount === 0) return [];
        await ensureGhCliToken();
        const headers = buildGithubHeaders();
        const apiBaseUrl = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const all: GithubApiCommentResponse[] = [];
        for (let page = 1; page <= TRIAGE_COMMENT_MAX_PAGES; page++) {
          if (signal.aborted) {
            throw new Error("Poll aborted");
          }
          const url = `${apiBaseUrl}/repos/${repo.owner}/${repo.repo}/issues/${issue.number}/comments?per_page=${TRIAGE_COMMENTS_PER_PAGE}&page=${page}`;
          const res = await fetchFn(url, { method: "GET", headers, signal });
          if (!res.ok) {
            throw new Error(
              ctx.t("automation.fetchCommentsFailed", {
                number: issue.number,
                status: res.status,
              }),
            );
          }
          const rawComments = (await res.json()) as GithubApiCommentResponse[];
          if (!Array.isArray(rawComments) || rawComments.length === 0) break;
          all.push(...rawComments);
          if (rawComments.length < TRIAGE_COMMENTS_PER_PAGE) break;
        }
        return all;
      };

      const compareTriageComments = (
        a: GithubApiCommentResponse,
        b: GithubApiCommentResponse,
      ): number => {
        const timeA = a.created_at ? Date.parse(a.created_at) || 0 : 0;
        const timeB = b.created_at ? Date.parse(b.created_at) || 0 : 0;
        if (timeA !== timeB) return timeA - timeB;
        return (Number(a.id) || 0) - (Number(b.id) || 0);
      };

      /**
       * Triage state after `retriggerMarker` is configured: triage markers are recognized
       * at the start of the body (quotes do not count). The latest marker comment is the
       * baseline; retrigger only when a comment after the baseline starts with
       * `retriggerMarker`, and return the ID of the latest such comment.
       */
      const resolveTriageRetriggerState = (
        comments: readonly GithubApiCommentResponse[],
        marker: string,
        retriggerMarker: string,
      ): { readonly triaged: boolean; readonly retriggerCommentId?: string } => {
        if (!marker) return { triaged: false };
        let latestMarker: GithubApiCommentResponse | undefined;
        for (const comment of comments) {
          if (
            typeof comment.body !== "string" ||
            !comment.body.trimStart().startsWith(marker)
          ) {
            continue;
          }
          if (!latestMarker || compareTriageComments(comment, latestMarker) > 0) {
            latestMarker = comment;
          }
        }
        if (!latestMarker) return { triaged: false };
        let latestRetrigger: GithubApiCommentResponse | undefined;
        for (const comment of comments) {
          if (compareTriageComments(comment, latestMarker) <= 0) continue;
          if (
            typeof comment.body !== "string" ||
            !comment.body.trimStart().startsWith(retriggerMarker)
          ) {
            continue;
          }
          if (
            !latestRetrigger ||
            compareTriageComments(comment, latestRetrigger) > 0
          ) {
            latestRetrigger = comment;
          }
        }
        return latestRetrigger
          ? { triaged: true, retriggerCommentId: String(latestRetrigger.id) }
          : { triaged: true };
      };

      const githubTriageIssuesSource: AutomationSourceContribution = {
        id: "github.issues.triage",
        get title() {
          return ctx.t("automation.triage.title");
        },
        get description() {
          return ctx.t("automation.triage.description");
        },
        scope: "project",
        configSchema: githubTriageIssuesSourceSchema,
        async poll({ config, cwd, signal }) {
          if (signal.aborted) {
            throw new Error("Poll aborted");
          }
          const parsedCfg = githubTriageIssuesSourceSchema.parse(config ?? {});
          const syncRes = await syncIssues(cwd, "user", { signal });
          if (!syncRes.ok) {
            throw new Error(syncRes.message || "GitHub Issue sync failed");
          }
          if (signal.aborted) {
            throw new Error("Poll aborted");
          }
          const repo = resolveRepoForCwd(cwd);
          if (!repo) {
            return { items: [] };
          }
          const allIssues = await loadIssues(repo.slug);
          const sourcePolicy = await getEffectivePolicy(repo.slug);
          const claimsMap =
            sourcePolicy.claimMode !== "off"
              ? (await claimEngine.listClaims(repo, sourcePolicy, { signal })).claims
              : new Map<number, IssueClaimRecord>();
          if (signal.aborted) {
            throw new Error("Poll aborted");
          }
          const requiredLabels = parsedCfg.labels
            .map((l) => l.trim().toLowerCase())
            .filter(Boolean);
          const excludeLabels = new Set(
            parsedCfg.excludeLabels
              .map((l) => l.trim().toLowerCase())
              .filter(Boolean),
          );
          const marker = parsedCfg.marker.trim();
          const retriggerMarker = parsedCfg.retriggerMarker.trim();

          const candidates = allIssues.filter((issue) => {
            if (issue.state !== "open") return false;
            if (issue.workStatus === "in_progress" || issue.workStatus === "done") {
              return false;
            }
            // Session-binding check comes after the comment check: when retriggerMarker is
            // configured, retriggering is blocked only by bound sessions other than idle triage sessions.
            // Skip work locks and unexpired triage locks; expired triage locks can be taken over.
            const held = claimsMap.get(issue.number);
            if (
              held &&
              (claimKindOf(held) === "work" || !isClaimLeaseExpired(held))
            ) {
              return false;
            }

            const issueLabelsLower = new Set(
              issue.labels.map((l) => l.trim().toLowerCase()).filter(Boolean),
            );
            for (const ex of excludeLabels) {
              if (issueLabelsLower.has(ex)) return false;
            }
            for (const req of requiredLabels) {
              if (!issueLabelsLower.has(req)) return false;
            }
            return true;
          });

          const matched: Array<{
            readonly issue: SyncedGithubIssue;
            readonly retriggerCommentId?: string;
          }> = [];
          for (const candidate of candidates) {
            if (signal.aborted) {
              throw new Error("Poll aborted");
            }
            let retriggerCommentId: string | undefined;
            if (retriggerMarker) {
              const comments = await fetchAllTriageComments(repo, candidate, signal);
              const triageState = resolveTriageRetriggerState(
                comments,
                marker,
                retriggerMarker,
              );
              if (triageState.triaged) {
                if (!triageState.retriggerCommentId) continue;
                retriggerCommentId = triageState.retriggerCommentId;
              }
            } else if (marker) {
              const alreadyTriaged = await hasTriageMarkerComment(
                repo,
                candidate,
                marker,
                signal,
              );
              if (alreadyTriaged) continue;
            }

            if (candidate.sessionId) {
              if (!hasLiveSessionLookup) continue;
              const bound = app.sessions.get?.(candidate.sessionId);
              if (bound && bound.status !== "disposed") {
                const idleTriageRetrigger =
                  retriggerCommentId !== undefined &&
                  candidate.sessionMode === "triage" &&
                  isIdleTriageRetriggerSession(bound);
                if (!idleTriageRetrigger) continue;
              }
            }

            matched.push(
              retriggerCommentId
                ? { issue: candidate, retriggerCommentId }
                : { issue: candidate },
            );
          }

          return {
            items: matched.map(({ issue, retriggerCommentId }) => ({
              key: retriggerCommentId
                ? `${repo.slug}#${issue.number}@${retriggerCommentId}`
                : `${repo.slug}#${issue.number}`,
              title: `#${issue.number} ${issue.title}`,
              url: issue.url,
              data: {
                number: issue.number,
                title: issue.title,
                labels: issue.labels,
                url: issue.url,
                author: issue.author,
                authorAssociation: issue.authorAssociation ?? "",
                marker,
                replyCommentId: retriggerCommentId ?? "",
              },
            })),
          };
        },
      };

      ctx.contribute(AUTOMATION_SOURCE_CONTRIBUTION_POINT, githubTriageIssuesSource);
      ctx.contribute(
        UI_CONTENT_CONTRIBUTION_POINT,
        createGithubContentContribution({
          pageId: GITHUB_ISSUES_PAGE_ID,
          resolveRepoForCwd,
          loadIssues,
          getApiBaseUrl: () => ctx.config.apiBaseUrl,
          buildHeaders: buildGithubHeaders,
          fetchImpl: fetchFn,
        }),
      );
      for (const schemeHandler of createGithubUrlSchemeHandlers({
        resolveRepoForCwd,
        getApiBaseUrl: () => ctx.config.apiBaseUrl,
        buildHeaders: buildGithubHeaders,
        fetchImpl: fetchFn,
      })) {
        ctx.contribute(TOOL_URL_SCHEME_POINT, schemeHandler);
      }

      void hydrateAllStoredBindings();
    },
  });
}

export const githubIssuesPlugin = createGithubIssuesPlugin();
export default githubIssuesPlugin;
