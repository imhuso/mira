import { randomUUID } from "node:crypto";
import * as os from "node:os";
import type {
  AutomationCommandActionResult,
  PromptDisplayComment,
  PromptDisplayIssue,
  PromptDisplaySkill,
  UiLanguage,
  UserPromptDisplay,
} from "@mira/ui-api";
import type {
  IssueBlockerRef,
  IssueDetail,
  IssueProvider,
  IssueScope,
} from "@mira/issue-api";
import type { ClaimEngine, ClaimErrorCode, ClaimRecord, ClaimTarget } from "./claims.ts";
import {
  acquireClaimWithBridge,
  bindSessionWithBridge,
  claimTargetForIssue,
  inspectRawClaimSnapshot,
  loadRawClaimSnapshot,
  reclaimExpiredPlaceholderClaimWithBridge,
  releaseClaimWithBridge,
  type BridgedClaimResult,
} from "./claim-bridge.ts";
import type { InFlightStartTracker } from "./claim-reclaim.ts";
import type { IssueBoardSettings } from "./config.ts";
import { ISSUE_BOARD_DEFAULT_LIMIT, ISSUE_BOARD_PAGE_ID } from "./config.ts";
import { checkIssuePathOverlap } from "./paths.ts";
import type { IssueProviderSource } from "./registry.ts";

/** Formats a provider-local key as a concise display tag (`owner/repo#2349` -> `#2349`). */
export function formatIssueKeyLabel(key: string): string {
  const trimmed = key.trim();
  const hashIdx = trimmed.lastIndexOf("#");
  if (hashIdx >= 0 && hashIdx < trimmed.length - 1) {
    return `#${trimmed.slice(hashIdx + 1)}`;
  }
  return trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
}

export type IssueStartMode = "single" | "batch" | "smart";
export type IssuePromptMode = "minimal" | "full";
export type IssuePermissionMode = "review" | "default" | "auto" | "turbo";
export type IssueBatchMode = "per-issue" | "team-session";

const VALID_THINKING_LEVELS: Record<string, true> = {
  none: true,
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

const VALID_PERMISSION_MODES: Record<string, true> = {
  review: true,
  default: true,
  auto: true,
  turbo: true,
};

export type IssueSkipReason =
  | "no_items"
  | "already_claimed"
  | "claim_conflict"
  | "claim_expired"
  | "claim_bind_failed"
  | "blocked_by_dependencies"
  | "blocking_label"
  | "branch_or_pr_exists"
  | "parent_issue"
  | "missing_required_comment"
  | "pending_review"
  | "unauthorized"
  | "issue_done"
  | "not_ready"
  | "path_overlap";

export interface IssueStartInput {
  readonly cwd: string;
  readonly provider?: string;
  readonly id?: string;
  readonly ids?: readonly string[];
  readonly mode?: IssueStartMode;
  readonly model?: string | { readonly provider: string; readonly id: string } | null;
  readonly thinkingLevel?: string;
  readonly teamMode?: boolean;
  readonly worktree?: boolean;
  readonly permissionMode?: string;
  readonly promptMode?: IssuePromptMode;
  readonly limit?: number;
  readonly ignoreBlocked?: boolean;
  readonly ignoreParent?: boolean;
  /** Skip issues that are no longer in the ready state. */
  readonly requireReady?: boolean;
  readonly takeover?: boolean;
  readonly forceClaim?: boolean;
  readonly batchMode?: IssueBatchMode;
  readonly label?: string;
  readonly query?: string;
  readonly fromTriage?: string;
  readonly paths?: readonly string[];
  readonly allowOverlap?: string;
  readonly deliveryTarget?: string;
  readonly extraPrompt?: string;
  readonly branch?: string;
  /** Desktop launch payload marker; CLI never sets it. */
  readonly operatorInitiated?: boolean;
}

export interface IssueTriageInput {
  readonly cwd: string;
  readonly provider?: string;
  readonly id: string;
  readonly model?: string | { readonly provider: string; readonly id: string } | null;
  readonly thinkingLevel?: string;
  readonly teamMode?: boolean;
  readonly permissionMode?: string;
  readonly promptMode?: IssuePromptMode;
  readonly extraPrompt?: string;
  readonly marker?: string;
  /** Desktop launch payload marker; CLI never sets it. */
  readonly operatorInitiated?: boolean;
}

function mapCheckStartCodeToSkipReason(code: string | undefined): IssueSkipReason {
  if (code === "issue_done") return "issue_done";
  if (code === "path_overlap") return "path_overlap";
  if (code === "branch_or_pr_exists") return "branch_or_pr_exists";
  if (code === "parent_issue") return "parent_issue";
  if (code === "missing_required_comment") return "missing_required_comment";
  if (code === "not_ready") return "not_ready";
  if (code === "pending_review" || code === "external_review") return "pending_review";
  if (code === "unauthorized") return "unauthorized";
  if (code === "active_session" || code === "already_claimed") return "already_claimed";
  if (code === "lease_expired" || code === "claim_expired") return "claim_expired";
  if (code === "blocking_label") return "blocking_label";
  if (code === "blocked_dependency" || code === "blocked_by_dependencies") {
    return "blocked_by_dependencies";
  }
  return "claim_conflict";
}

function mapClaimCodeToSkipReason(code: ClaimErrorCode | undefined): IssueSkipReason {
  if (code === "already_claimed") return "already_claimed";
  if (code === "lease_expired") return "claim_expired";
  if (code === "path_overlap") return "path_overlap";
  if (code === "blocking_label") return "blocking_label";
  if (code === "blocked_dependency") {
    return "blocked_by_dependencies";
  }
  if (code === "parent_issue") return "parent_issue";
  if (code === "issue_done") return "issue_done";
  return "claim_conflict";
}

function normalizeBlockerRefs(raw: unknown): IssueBlockerRef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: IssueBlockerRef[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      out.push({ id: entry.trim() });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as { id?: unknown; number?: unknown; title?: unknown };
    const id =
      typeof obj.id === "string" && obj.id.trim()
        ? obj.id.trim()
        : typeof obj.number === "number" && Number.isFinite(obj.number)
          ? String(obj.number)
          : typeof obj.number === "string" && obj.number.trim()
            ? obj.number.trim()
            : "";
    if (!id) continue;
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : undefined;
    out.push({ id, ...(title ? { title } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function formatBlockerList(blockers: readonly IssueBlockerRef[]): string {
  return blockers
    .map((blocker) =>
      blocker.title
        ? `${formatIssueKeyLabel(blocker.id)} ${blocker.title}`
        : formatIssueKeyLabel(blocker.id),
    )
    .join("、");
}

const NON_RETRYABLE_BIND_CODES: ReadonlySet<ClaimErrorCode> = new Set([
  "not_owner",
  "not_claimed",
  "already_claimed",
  "claim_changed",
  "claims_disabled",
]);

const DEFAULT_BIND_RETRY_DELAYS_MS: readonly number[] = [100, 250];

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tryReclaimBeforeCheckStart(
  context: IssueStartContext,
  provider: IssueProvider,
  scope: IssueScope,
  detail: IssueDetail,
  target: ClaimTarget,
  placeholderSessionId: string,
): Promise<void> {
  if (target.mechanism === "none") return;
  try {
    const rawClaim = await loadRawClaimSnapshot(
      context.claims,
      provider,
      scope,
      detail.ref.key,
      target,
    );
    if (!rawClaim) return;
    const isInFlight =
      context.inFlightStarts?.isInFlight(
        detail.id,
        rawClaim.sessionId,
        placeholderSessionId,
      ) === true;
    await reclaimExpiredPlaceholderClaimWithBridge(
      context.claims,
      provider,
      scope,
      detail.ref.key,
      target,
      rawClaim,
      { isInFlight },
    );
  } catch {
    // Reclaim is best-effort; subsequent checkStart/acquire will report the real state.
  }
}

async function bindSessionWithRetry(
  context: IssueStartContext,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
  sessionId: string,
  expectedClaim: ClaimRecord,
): Promise<BridgedClaimResult> {
  const retryDelays = context.bindRetryDelaysMs ?? DEFAULT_BIND_RETRY_DELAYS_MS;
  let lastResult: BridgedClaimResult = {
    ok: false,
    mode: target.mechanism,
    code: "claim_error",
    message: "绑定认领锁失败",
  };
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    lastResult = await bindSessionWithBridge(
      context.claims,
      provider,
      scope,
      key,
      target,
      sessionId,
      expectedClaim,
    );
    if (lastResult.ok) {
      return lastResult;
    }
    if (lastResult.code && NON_RETRYABLE_BIND_CODES.has(lastResult.code)) {
      return lastResult;
    }
    if (attempt < retryDelays.length) {
      await delayMs(retryDelays[attempt] ?? 0);
    }
  }
  return lastResult;
}

interface StopSessionRollbackResult {
  readonly stopped: boolean;
  readonly archived: boolean;
  readonly error?: string;
}

interface ReleaseClaimRollbackResult {
  readonly ok: boolean;
  readonly released: boolean;
  readonly reassigned?: boolean;
  readonly message?: string;
}

interface BindFailureRollbackEntry {
  readonly key: string;
  readonly provider: IssueProvider;
  readonly scope: IssueScope;
  readonly target: ClaimTarget;
  readonly placeholderSessionId: string;
  readonly placeholderOwnerToken: string;
  readonly boundOwnerToken?: string;
}

async function stopSessionAfterBindFailure(
  context: IssueStartContext,
  sessionId: string,
): Promise<StopSessionRollbackResult> {
  const abortFn = context.app.sessions.abort;
  if (typeof abortFn !== "function") {
    return {
      stopped: false,
      archived: false,
      error: "当前宿主缺少停止会话能力（abort 缺失）",
    };
  }
  const retryDelays =
    context.stopRetryDelaysMs ?? context.bindRetryDelaysMs ?? DEFAULT_BIND_RETRY_DELAYS_MS;
  let lastErr: string | undefined;
  let stopped = false;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      await abortFn(sessionId, {
        cascade: true,
        jobs: true,
        wait: true,
      });
      const snap = context.app.sessions.get(sessionId);
      if (snap?.status === "running") {
        lastErr = "中止后会话仍处于运行状态";
      } else {
        stopped = true;
        break;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    if (attempt < retryDelays.length) {
      await delayMs(retryDelays[attempt] ?? 0);
    }
  }
  if (!stopped) {
    return {
      stopped: false,
      archived: false,
      error: lastErr ?? "停止会话失败",
    };
  }
  let archived = false;
  if (typeof context.app.sessions.archive === "function") {
    try {
      await context.app.sessions.archive(sessionId);
      archived = true;
    } catch {
      // Session is already stopped; archive failure does not count as stop failure.
      archived = false;
    }
  }
  return { stopped: true, archived };
}

async function releaseOwnedClaim(
  context: IssueStartContext,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
  owner: { readonly ownerToken: string; readonly sessionId: string },
): Promise<ReleaseClaimRollbackResult> {
  if (target.mechanism === "none") {
    return { ok: true, released: false };
  }
  try {
    const res = await releaseClaimWithBridge(
      context.claims,
      provider,
      scope,
      key,
      target,
      {
        ownerToken: owner.ownerToken,
        sessionId: owner.sessionId,
      },
    );
    if (res.ok) {
      return { ok: true, released: true };
    }
    return {
      ok: false,
      released: false,
      message: res.message || "释放认领锁失败",
    };
  } catch (err) {
    return {
      ok: false,
      released: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Releases a claim after bind failure by re-reading its actual state first:
 * - Still our placeholder lock -> release with placeholder sessionId + ownerToken;
 * - Already bound to the just-stopped `targetSessionId` (e.g. lost confirmation) -> release with
 *   the refreshed `ownerToken` + `targetSessionId`;
 * - Reassigned to someone else -> leave untouched;
 * - Re-read failed -> fall back to releasing with our known credentials (never `force: true`)
 *   and report the real failure if that also fails.
 */
async function releaseClaimAfterBindFailure(
  context: IssueStartContext,
  entry: BindFailureRollbackEntry,
  targetSessionId: string,
): Promise<ReleaseClaimRollbackResult> {
  if (entry.target.mechanism === "none") {
    return { ok: true, released: false };
  }
  const inspected = await inspectRawClaimSnapshot(
    context.claims,
    entry.provider,
    entry.scope,
    entry.key,
    entry.target,
  );
  if (inspected.ok) {
    const latest = inspected.claim;
    if (!latest) {
      await context.claims.remove(entry.target.issueId).catch(() => undefined);
      return { ok: true, released: true };
    }
    if (
      latest.sessionId === entry.placeholderSessionId &&
      latest.ownerToken === entry.placeholderOwnerToken
    ) {
      return releaseOwnedClaim(
        context,
        entry.provider,
        entry.scope,
        entry.key,
        entry.target,
        {
          ownerToken: entry.placeholderOwnerToken,
          sessionId: entry.placeholderSessionId,
        },
      );
    }
    if (latest.sessionId === targetSessionId) {
      return releaseOwnedClaim(
        context,
        entry.provider,
        entry.scope,
        entry.key,
        entry.target,
        {
          ownerToken: latest.ownerToken,
          sessionId: targetSessionId,
        },
      );
    }
    // Owned by another actor/session now — never touch it.
    return {
      ok: true,
      released: false,
      reassigned: true,
      message: "认领锁已归他人持有，未改动新锁",
    };
  }

  const fallback = entry.boundOwnerToken
    ? { ownerToken: entry.boundOwnerToken, sessionId: targetSessionId }
    : { ownerToken: entry.placeholderOwnerToken, sessionId: entry.placeholderSessionId };
  const released = await releaseOwnedClaim(
    context,
    entry.provider,
    entry.scope,
    entry.key,
    entry.target,
    fallback,
  );
  if (!released.ok) {
    return {
      ok: false,
      released: false,
      message: released.message || inspected.message,
    };
  }
  return released;
}

async function rollbackAfterBindFailure(
  context: IssueStartContext,
  options: {
    readonly prefix: string;
    readonly bindMessage: string;
    readonly sessionId: string;
    readonly entries: readonly BindFailureRollbackEntry[];
  },
): Promise<{ readonly message: string }> {
  const stopRes = await stopSessionAfterBindFailure(context, options.sessionId);
  if (!stopRes.stopped) {
    // Do NOT release claims while the session may still be running, to prevent concurrent edits.
    return {
      message: `${options.prefix}：${options.bindMessage}；停止会话 ${options.sessionId} 失败（${stopRes.error ?? "未知原因"}），请手动停止会话 ${options.sessionId}，为防并发冲突暂未释放认领锁`,
    };
  }

  const failedReleases: string[] = [];
  let releasedCount = 0;
  let reassignedCount = 0;
  for (const entry of options.entries) {
    const res = await releaseClaimAfterBindFailure(context, entry, options.sessionId);
    if (!res.ok) {
      failedReleases.push(`#${entry.key}（${res.message ?? "释放失败"}）`);
    } else if (res.released) {
      releasedCount += 1;
    } else if (res.reassigned) {
      reassignedCount += 1;
    }
  }

  if (failedReleases.length > 0) {
    return {
      message: `${options.prefix}（已停止会话 ${options.sessionId}，但认领锁未能释放：${failedReleases.join("；")}）：${options.bindMessage}`,
    };
  }
  if (releasedCount === 0 && reassignedCount > 0) {
    return {
      message: `${options.prefix}（已停止会话 ${options.sessionId}，认领锁已归他人持有未改动）：${options.bindMessage}`,
    };
  }
  return {
    message: `${options.prefix}（已停止会话 ${options.sessionId} 并释放认领锁）：${options.bindMessage}`,
  };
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

export function isLeadGovernanceRejection(err: unknown): boolean {
  const code = (err as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && LEAD_GOVERNANCE_ERROR_CODES.has(code);
}

/**
 * Operator marker: only the desktop page-action payload sets
 * `operatorInitiated` (see contract `launch-payload`). CLI and automation
 * invocations never carry it — they are always treated as non-user operations,
 * because a CLI caller cannot be told apart from an external agent.
 */
export function readOperatorInitiated(
  payload: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return payload?.operatorInitiated === true;
}

export interface StartedIssueResult {
  readonly id: string;
  readonly title: string;
  readonly sessionId: string;
  readonly providerId: string;
  readonly key: string;
}

export interface SkippedIssueResult {
  readonly id: string;
  readonly title?: string;
  readonly skipReason: IssueSkipReason;
  readonly blockers?: readonly IssueBlockerRef[];
  readonly message: string;
}

export interface IssueStartData {
  readonly [key: string]: unknown;
  readonly mode: IssueStartMode;
  readonly started: readonly StartedIssueResult[];
  readonly skipped: readonly SkippedIssueResult[];
}

export interface IssueStartResult extends AutomationCommandActionResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly skipReason?: string;
  readonly blockers?: readonly IssueBlockerRef[];
  readonly message: string;
  readonly tone?: "success" | "info" | "warning" | "danger";
  readonly sessionId?: string;
  readonly sessionIds?: readonly string[];
  readonly data: IssueStartData;
  readonly navigate?: { readonly kind: "session"; readonly sessionId: string };
}

export interface StartSkillResolution {
  readonly block?: string;
  readonly skill?: PromptDisplaySkill;
}

export function buildIssueBoardDisplayIssue(
  detail: IssueDetail,
  providerLabel: string,
): PromptDisplayIssue {
  const comments: PromptDisplayComment[] = detail.comments
    .filter((comment) => comment.body.trim().length > 0)
    .slice(-10)
    .map((comment) => ({
      author: comment.author,
      body: comment.body.trim(),
      ...(comment.createdAt ? { createdAt: comment.createdAt } : {}),
    }));
  return {
    key: detail.ref.key,
    number: formatIssueKeyLabel(detail.ref.key),
    title: detail.title,
    labels: [...detail.labels],
    ...(detail.url ? { url: detail.url } : {}),
    providerLabel,
    body: detail.body.trim(),
    ...(comments.length > 0 ? { comments } : {}),
  };
}

export interface PluginSessionLike {
  readonly id: string;
}

export interface ScopedIssueApp {
  readonly sessions: {
    get(sessionId: string):
      | {
          readonly id: string;
          readonly status?: string;
          readonly parentSessionId?: string;
          readonly metadata?: Readonly<Record<string, unknown>>;
        }
      | undefined;
    list(options?: { readonly includeArchived?: boolean }): readonly { readonly id: string; readonly status?: string }[];
    start(options: {
      readonly cwd: string;
      readonly prompt: string;
      readonly display?: UserPromptDisplay;
      /** Text used to pick the lead model instead of the full prompt. */
      readonly routingContext?: string;
      readonly title?: string;
      readonly model?: { readonly provider: string; readonly id: string };
      readonly thinkingLevel?: string;
      readonly permissionMode?: string;
      readonly teamMode?: boolean;
      readonly worktree?: boolean;
      readonly worktreeBranch?: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
      readonly rigorPredictionInput?: {
        readonly text?: string;
        readonly labels?: readonly string[];
        readonly source?: string;
      };
      readonly leadGoverned?: boolean;
      readonly operatorInitiated?: boolean;
    }): Promise<PluginSessionLike>;
    abort?(
      sessionId: string,
      options?: {
        readonly cascade?: boolean;
        readonly jobs?: boolean;
        readonly wait?: boolean;
      },
    ): Promise<void>;
    archive?(sessionId: string): Promise<unknown>;
    reportWorktree?(sessionId: string, worktreePath: string): Promise<void>;
  };
  uiLanguage?(): UiLanguage;
  readonly views: {
    invalidate(pageId?: string): void;
  };
  readonly storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set<T = unknown>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<void>;
  };
  readonly workspaces?: {
    getDefault(): Promise<{ readonly path: string } | undefined>;
    list(): Promise<readonly { readonly path: string }[]>;
  };
  readonly commands?: {
    invoke<TResult = unknown>(
      id: string,
      input?: Record<string, unknown>,
    ): Promise<TResult>;
  };
  notify?(notice: {
    readonly title?: string;
    readonly message: string;
    readonly tone?: "success" | "info" | "warning" | "danger";
    readonly alertKey?: string;
    readonly skipInboxAlert?: boolean;
  }): void;
}

export interface IssueStartContext {
  readonly source: IssueProviderSource;
  readonly claims: ClaimEngine;
  readonly app: ScopedIssueApp;
  readonly settings: () => IssueBoardSettings;
  readonly holderName: () => string;
  /** Resolves the project's configured start skill as a prompt block and metadata. */
  readonly startSkill?: (cwd: string) => Promise<StartSkillResolution | undefined>;
  readonly inFlightStarts?: InFlightStartTracker;
  /** Retry backoff delays (ms) when binding a placeholder claim to a started session. */
  readonly bindRetryDelaysMs?: readonly number[];
  /** Retry backoff delays (ms) when stopping a started session after bind failure. */
  readonly stopRetryDelaysMs?: readonly number[];
  readonly onClaimChanged?: (provider: IssueProvider, scope: IssueScope, key: string, claim: boolean, holder: string) => Promise<void>;
}

interface ParsedModelSpec {
  readonly model?: { readonly provider: string; readonly id: string };
  readonly thinkingLevel?: string;
}

export function parseIssueModelSpec(raw: unknown): ParsedModelSpec {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const candidate = raw as { provider?: unknown; id?: unknown };
    const provider = typeof candidate.provider === "string" ? candidate.provider.trim() : "";
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    if (provider && id) {
      return { model: { provider, id } };
    }
    return {};
  }
  if (typeof raw !== "string") {
    return {};
  }
  let trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  let thinkingLevel: string | undefined;
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const suffix = trimmed.slice(lastColon + 1).trim().toLowerCase();
    if (VALID_THINKING_LEVELS[suffix]) {
      thinkingLevel = suffix;
      trimmed = trimmed.slice(0, lastColon).trim();
    }
  }
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    return { ...(thinkingLevel ? { thinkingLevel } : {}) };
  }
  return {
    model: {
      provider: trimmed.slice(0, slash).trim(),
      id: trimmed.slice(slash + 1).trim(),
    },
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

const EMPTY_BODY: Readonly<Record<UiLanguage, string>> = {
  zh: "（需求正文为空，请根据标题理解需求。）",
  en: "(The issue body is empty; work from the title.)",
};

function appendExtraPrompt(
  prompt: string,
  extraPrompt: string | undefined,
  language: UiLanguage = "zh",
): string {
  const extra = extraPrompt?.trim();
  if (!extra) return prompt;
  const heading = language === "en" ? "## Additional requirements" : "## 补充要求";
  return `${prompt}\n\n${heading}\n\n${extra}`;
}

export function buildIssuePrompt(
  detail: IssueDetail,
  options: {
    readonly promptMode: IssuePromptMode;
    readonly providerLabel: string;
    readonly cwd: string;
  },
  language: UiLanguage = "zh",
): string {
  const en = language === "en";
  const separator = en ? ", " : "、";
  const lines: string[] = [
    en
      ? `Please work on issue #${detail.ref.key}: ${detail.title}`
      : `请处理需求 #${detail.ref.key}：${detail.title}`,
    "",
    en
      ? `Source: ${options.providerLabel} (ID ${detail.id})`
      : `来源：${options.providerLabel}（编号 ${detail.id}）`,
    en ? `Project directory: ${options.cwd}` : `项目目录：${options.cwd}`,
  ];
  if (detail.labels.length > 0) {
    lines.push(`${en ? "Labels: " : "标签："}${detail.labels.join(separator)}`);
  }
  if (detail.parent) {
    lines.push(`${en ? "Parent issue: " : "上级需求："}${detail.parent}`);
  }
  if (detail.blockedBy.length > 0) {
    lines.push(`${en ? "Depends on: " : "依赖需求："}${detail.blockedBy.join(separator)}`);
  }
  const body = detail.body.trim() || EMPTY_BODY[language];
  if (options.promptMode === "minimal") {
    lines.push("", body);
  } else {
    lines.push("", en ? "## Issue body" : "## 需求正文", "", body);
    if (detail.comments.length > 0) {
      const recent = detail.comments.slice(-10);
      lines.push("", en ? "## Recent comments" : "## 最近评论");
      for (const comment of recent) {
        lines.push("", `### ${comment.author}${comment.createdAt ? ` · ${comment.createdAt}` : ""}`, "", comment.body.trim());
      }
    }
  }
  lines.push(
    "",
    ...(en
      ? [
          "## How to work",
          "",
          "- Learn the project conventions and related code before implementing; do not change anything unrelated to the issue.",
          "- Run the relevant checks and tests when done and confirm the results.",
          `- Add a comment to the issue explaining what you did and how you verified it, then update its status with the issue command (e.g. #${detail.ref.key}).`,
          "- If the repository has a remote, commit and push your changes; otherwise just keep the commit.",
        ]
      : [
          "## 工作方式",
          "",
          "- 先了解项目约定和相关代码，再开始实现；不要改动与需求无关的内容。",
          "- 完成后运行相关检查与测试，确认结果。",
          `- 在需求下追加评论说明做了什么、如何验证；然后用需求命令更新状态（例如 #${detail.ref.key}）。`,
          "- 如果仓库配置了远端，提交并推送你的改动；没有远端就保留提交即可。",
        ]),
  );
  return lines.join("\n");
}

export function buildIssueTriagePrompt(
  detail: IssueDetail,
  options: {
    readonly providerLabel: string;
    readonly cwd: string;
    readonly marker: string;
  },
  language: UiLanguage = "zh",
): string {
  const body = detail.body.trim() || EMPTY_BODY[language];
  if (language === "en") {
    return [
      `Please triage issue #${detail.ref.key}: ${detail.title}`,
      "",
      `Source: ${options.providerLabel} (ID ${detail.id})`,
      `Project directory: ${options.cwd}`,
      ...(detail.url ? [`Link: ${detail.url}`] : []),
      "",
      "## Triage scope",
      "",
      "- Read the issue body and existing comments; confirm the goal, acceptance criteria, dependencies, and risks.",
      "- Do not modify source code or create a worktree; only extend the issue description or add a triage comment when needed.",
      `- The triage conclusion must contain the marker ${options.marker}; update labels, dependencies, or status if necessary.`,
      "",
      "## Issue body",
      "",
      body,
    ].join("\n");
  }
  return [
    `请对需求 #${detail.ref.key} 做分诊评估：${detail.title}`,
    "",
    `来源：${options.providerLabel}（编号 ${detail.id}）`,
    `项目目录：${options.cwd}`,
    ...(detail.url ? [`链接：${detail.url}`] : []),
    "",
    "## 分诊范围",
    "",
    "- 阅读需求正文和已有评论，确认需求目标、验收标准、依赖关系和风险。",
    "- 不要修改源码，不要创建 worktree；只在需要时补充需求描述或追加分诊评论。",
    `- 分诊结论需包含标记 ${options.marker}，必要时更新标签、依赖或状态。`,
    "",
    "## 需求正文",
    "",
    body,
  ].join("\n");
}

export interface ResolvedIssueStartOptions {
  readonly mode: IssueStartMode;
  readonly model?: { readonly provider: string; readonly id: string };
  readonly thinkingLevel?: string;
  readonly teamMode: boolean;
  readonly worktree: boolean;
  readonly permissionMode: IssuePermissionMode;
  readonly promptMode: IssuePromptMode;
  readonly batchMode: IssueBatchMode;
  /** Desktop page-action marker; CLI paths never set it. */
  readonly operatorInitiated: boolean;
}

function resolveStartOptions(
  input: IssueStartInput,
  settings: IssueBoardSettings,
): ResolvedIssueStartOptions {
  const mode: IssueStartMode =
    input.mode === "single" || input.mode === "batch" || input.mode === "smart"
      ? input.mode
      : "single";
  const parsed = parseIssueModelSpec(input.model === undefined ? settings.defaultModel : input.model);
  const explicitThinking = input.thinkingLevel?.trim().toLowerCase();
  const thinkingLevel =
    explicitThinking && VALID_THINKING_LEVELS[explicitThinking]
      ? explicitThinking
      : parsed.thinkingLevel;
  const rawPermission = input.permissionMode?.trim().toLowerCase();
  const permissionMode =
    rawPermission && VALID_PERMISSION_MODES[rawPermission]
      ? (rawPermission as IssuePermissionMode)
      : settings.defaultPermissionMode;
  return {
    mode,
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    teamMode: typeof input.teamMode === "boolean" ? input.teamMode : settings.defaultTeamMode,
    worktree: typeof input.worktree === "boolean" ? input.worktree : settings.defaultWorktree,
    permissionMode,
    promptMode: input.promptMode === "minimal" || input.promptMode === "full" ? input.promptMode : settings.defaultPromptMode,
    batchMode: input.batchMode === "team-session" ? "team-session" : "per-issue",
    operatorInitiated: input.operatorInitiated === true,
  };
}

export function resolveClaimSessionId(
  app: ScopedIssueApp | undefined,
  sessionId: string,
): string {
  const trimmed = sessionId.trim();
  if (!trimmed || !app) {
    return trimmed;
  }
  let current = trimmed;
  const visited = new Set<string>([current]);
  while (true) {
    const snap = app.sessions.get(current);
    const parent =
      typeof snap?.parentSessionId === "string" ? snap.parentSessionId.trim() : "";
    if (!parent || visited.has(parent)) {
      return current;
    }
    visited.add(parent);
    current = parent;
  }
}

export function defaultHolderName(settings: IssueBoardSettings): string {
  const configured = settings.authorName.trim();
  if (configured) {
    return configured;
  }
  try {
    const username = os.userInfo().username.trim();
    if (username) {
      return username;
    }
  } catch {
    // Fall back to a generic local name.
  }
  return "本机用户";
}

export async function startIssues(
  context: IssueStartContext,
  input: IssueStartInput,
): Promise<IssueStartResult> {
  const settings = context.settings();
  const options = resolveStartOptions(input, settings);
  const cwd = input.cwd?.trim();
  if (!cwd) {
    throw new Error("缺少项目目录");
  }
  const scope: IssueScope = { cwd };
  const rawIds: string[] = [];
  const pushRaw = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) {
      rawIds.push(value.trim());
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) {
          rawIds.push(item.trim());
        }
      }
    }
  };
  pushRaw(input.ids);
  pushRaw(input.id);
  const requestedLimit =
    input.limit && input.limit > 0
      ? Math.floor(input.limit)
      : options.mode === "single"
        ? 1
        : ISSUE_BOARD_DEFAULT_LIMIT;
  let dedupedIds = [...new Set(rawIds)];
  if (dedupedIds.length === 0 && options.mode !== "single") {
    const filter = {
      status: "ready" as const,
      ...(input.label ? { label: input.label } : {}),
      ...(input.query ? { query: input.query } : {}),
    };
    try {
      const candidates = await context.source.listIssues(
        scope,
        input.provider,
        filter,
      );
      dedupedIds = candidates
        .map((summary) => summary.id)
        .filter((id) => typeof id === "string" && id.length > 0);
    } catch {
      dedupedIds = [];
    }
  }
  if (dedupedIds.length === 0) {
    const held = (
      await context.source
        .listIssues(scope, input.provider, { status: "blocked" })
        .catch(() => [])
    ).filter((issue) => issue.blockingLabel);
    const heldText = held
      .slice(0, 5)
      .map((issue) => `#${issue.ref.key.split("#").pop()}（${issue.blockingLabel}）`)
      .join("、");
    return {
      ok: false,
      skipped: true,
      skipReason: "no_items",
      message:
        held.length > 0
          ? `没有可开工的需求，${held.length} 个被标签拦下：${heldText}${held.length > 5 ? " 等" : ""}`
          : "没有可开工的需求",
      tone: "info",
      data: { mode: options.mode, started: [], skipped: [] },
    };
  }
  const targetIds =
    options.mode === "single"
      ? dedupedIds.slice(0, 1)
      : dedupedIds.slice(0, requestedLimit);
  if (
    options.mode === "batch" &&
    options.batchMode === "team-session" &&
    targetIds.length > 1
  ) {
    return startTeamSessionBatch(context, {
      scope,
      providerId: input.provider,
      targetIds,
      options,
      input,
      holder: context.holderName(),
    });
  }

  const started: StartedIssueResult[] = [];
  const skipped: SkippedIssueResult[] = [];
  const holder = context.holderName();
  const startSkill = await context.startSkill?.(scope.cwd);
  const startSkillBlock = startSkill?.block;

  for (const rawId of targetIds) {
    let provider: IssueProvider;
    let resolvedScope: IssueScope;
    let detail: IssueDetail;
    try {
      const target = await context.source.resolveProvider(scope, input.provider, rawId);
      // Labels, body and state may have changed since the issue was queued.
      await target.provider.sync?.(scope).catch(() => undefined);
      const resolved = await context.source.getIssue(scope, input.provider, rawId);
      provider = resolved.provider;
      resolvedScope = resolved.scope;
      detail = resolved.detail;
    } catch (err) {
      skipped.push({
        id: rawId,
        skipReason: "no_items",
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (detail.status === "done") {
      skipped.push({
        id: detail.id,
        title: detail.title,
        skipReason: "issue_done",
        message: `需求 #${detail.ref.key} 已完成，无需再开工`,
      });
      continue;
    }
    if (input.requireReady === true && detail.status !== "ready") {
      skipped.push({
        id: detail.id,
        title: detail.title,
        skipReason: "not_ready",
        message: `需求 #${detail.ref.key} 当前不可开工，已跳过`,
      });
      continue;
    }
    if (detail.blockedBy.length > 0 && input.ignoreBlocked !== true) {
      const unfinished: IssueBlockerRef[] = [];
      for (const blockerId of detail.blockedBy) {
        try {
          const blocker = await context.source.getIssue(resolvedScope, provider.id, blockerId);
          if (blocker.detail.status !== "done") {
            unfinished.push({
              id: blocker.detail.ref.key,
              ...(blocker.detail.title ? { title: blocker.detail.title } : {}),
            });
          }
        } catch {
          unfinished.push({ id: blockerId });
        }
      }
      if (unfinished.length > 0) {
        skipped.push({
          id: detail.id,
          title: detail.title,
          skipReason: "blocked_by_dependencies",
          blockers: unfinished,
          message: `需求 #${detail.ref.key} 还有未完成的依赖：${formatBlockerList(unfinished)}`,
        });
        continue;
      }
    }

    if (!input.forceClaim && !input.allowOverlap) {
      const overlap = await checkIssuePathOverlap({
        key: detail.ref.key,
        body: detail.body,
        cwd: resolvedScope.cwd,
        ...(input.paths ? { explicitPaths: input.paths } : {}),
      });
      if (!overlap.ok) {
        skipped.push({
          id: detail.id,
          title: detail.title,
          skipReason: "path_overlap",
          message: overlap.message,
        });
        continue;
      }
    }

    const target = await claimTargetForIssue(provider, resolvedScope, detail);
    const placeholderSessionId = `starting-${randomUUID()}`;
    const branch = `issue-${provider.id}-${detail.ref.key}`;
    const leaveInFlight = context.inFlightStarts?.enter(detail.id, placeholderSessionId);
    try {
      await tryReclaimBeforeCheckStart(
        context,
        provider,
        resolvedScope,
        detail,
        target,
        placeholderSessionId,
      );
      let claimsDisabled = false;
      if (provider.checkStart) {
        const checked = await provider.checkStart(resolvedScope, detail.ref.key, {
          action: "start",
          mode: options.mode,
          cwd: resolvedScope.cwd,
          sessionId: placeholderSessionId,
          ...(input.ignoreBlocked ? { ignoreBlocked: true } : {}),
          ...(input.ignoreParent ? { ignoreParent: true } : {}),
          ...(input.forceClaim ? { forceClaim: true } : {}),
          ...(input.takeover ? { takeover: true } : {}),
          ...(input.paths ? { paths: input.paths } : {}),
          ...(input.allowOverlap ? { allowOverlap: input.allowOverlap } : {}),
          ...(input.fromTriage ? { fromTriage: input.fromTriage } : {}),
        }).catch(() => undefined);
        if (checked && !checked.ok) {
          const skipReason = mapCheckStartCodeToSkipReason(checked.code);
          const blockers = normalizeBlockerRefs(checked.blockers);
          skipped.push({
            id: detail.id,
            title: detail.title,
            skipReason,
            ...(blockers ? { blockers } : {}),
            message: checked.message ?? `需求 #${detail.ref.key} 未通过开工检查`,
          });
          continue;
        }
        claimsDisabled = checked?.claimsDisabled === true;
      }
      const claimResult = claimsDisabled
        ? undefined
        : await acquireClaimWithBridge(
            context.claims,
            provider,
            resolvedScope,
            detail.ref.key,
            target,
            {
              sessionId: placeholderSessionId,
              holder,
              worktree: options.worktree ? branch : undefined,
              branch: options.worktree ? branch : undefined,
              ...(input.paths ? { paths: input.paths } : {}),
              ...(input.takeover === true ? { takeover: true } : {}),
              ...(input.forceClaim === true || Boolean(input.fromTriage)
                ? { force: true }
                : {}),
              leaseMinutes: provider.claimLeaseMinutes?.("work"),
              kind: "work",
            },
          );
      if (claimResult && !claimResult.ok) {
        const skipReason = mapClaimCodeToSkipReason(claimResult.code);
        const blockers = normalizeBlockerRefs(claimResult.extra?.blockers);
        skipped.push({
          id: detail.id,
          title: detail.title,
          skipReason,
          ...(blockers ? { blockers } : {}),
          message: claimResult.message,
        });
        continue;
      }
      if (claimResult?.claim && provider.capabilities.edit) {
        try {
          await provider.update?.(resolvedScope, detail.ref.key, { assignee: holder });
        } catch {
          // Assignee display is best-effort; the claim itself already succeeded.
        }
      }

      const language = context.app.uiLanguage?.();
      const prompt = buildIssuePrompt(
        detail,
        {
          promptMode: options.promptMode,
          providerLabel: provider.label,
          cwd: resolvedScope.cwd,
        },
        language,
      );
      const fullPrompt = appendExtraPrompt(prompt, input.extraPrompt, language);
      const shortLabel = formatIssueKeyLabel(detail.ref.key);
      const title = `${shortLabel} ${detail.title}`;
      let sessionId: string;
      try {
        const extraPrompt = input.extraPrompt?.trim();
        const session = await context.app.sessions.start({
          cwd: resolvedScope.cwd,
          prompt: startSkillBlock ? `${startSkillBlock}\n\n${fullPrompt}` : fullPrompt,
          ...(startSkillBlock ? { routingContext: fullPrompt } : {}),
          display: {
            kind: "start-work",
            ...(startSkill?.skill ? { skills: [startSkill.skill] } : {}),
            issues: [buildIssueBoardDisplayIssue(detail, provider.label)],
            ...(extraPrompt ? { extraPrompt } : {}),
          },
          title,
          ...(options.model ? { model: options.model } : {}),
          ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
          ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
          teamMode: options.teamMode,
          ...(options.operatorInitiated ? { operatorInitiated: true } : {}),
          ...(options.worktree
            ? { worktree: true, worktreeBranch: branch }
            : {}),
          metadata: {
            issueId: detail.id,
            issueProviderId: detail.ref.providerId,
            issueKey: detail.ref.key,
            issueTitle: detail.title,
            ...(input.fromTriage ? { fromTriage: input.fromTriage } : {}),
            source: {
              pluginId: "issue-board",
              pageId: ISSUE_BOARD_PAGE_ID,
              itemId: detail.id,
              kind: "issue",
              label: shortLabel,
              title: detail.title,
            },
          },
          rigorPredictionInput: {
            text: `${title}\n${detail.body}`,
            labels: [...detail.labels],
            source: options.mode === "single" ? "opening" : "github-start-batch",
          },
        });
        sessionId = session.id;
      } catch (err) {
        if (claimResult?.claim) {
          await releaseOwnedClaim(context, provider, resolvedScope, detail.ref.key, target, {
            ownerToken: claimResult.claim.ownerToken,
            sessionId: placeholderSessionId,
          });
        }
        // Lead-model governance rejections stay structured.
        if (isLeadGovernanceRejection(err)) throw err;
        skipped.push({
          id: detail.id,
          title: detail.title,
          skipReason: "claim_conflict",
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (claimResult?.claim) {
        const bound = await bindSessionWithRetry(
          context,
          provider,
          resolvedScope,
          detail.ref.key,
          target,
          sessionId,
          claimResult.claim,
        );
        if (!bound.ok) {
          const rollback = await rollbackAfterBindFailure(context, {
            prefix: "认领锁绑定会话失败",
            bindMessage: bound.message,
            sessionId,
            entries: [
              {
                key: detail.ref.key,
                provider,
                scope: resolvedScope,
                target,
                placeholderSessionId,
                placeholderOwnerToken: claimResult.claim.ownerToken,
              },
            ],
          });
          skipped.push({
            id: detail.id,
            title: detail.title,
            skipReason: "claim_bind_failed",
            message: rollback.message,
          });
          continue;
        }
      }
      if (provider.onSessionStarted) {
        await provider
          .onSessionStarted(resolvedScope, detail.ref.key, {
            sessionId,
            cwd: resolvedScope.cwd,
            worktree: options.worktree,
            branch: options.worktree ? branch : undefined,
            mode: "work",
            ...(input.fromTriage ? { fromTriage: input.fromTriage } : {}),
          })
          .catch(() => undefined);
      }
      if (provider.capabilities.edit && detail.status !== "in_progress") {
        try {
          await provider.update?.(resolvedScope, detail.ref.key, { status: "in_progress" });
        } catch {
          // Status transition is best-effort after the session is already running.
        }
      }
      started.push({
        id: detail.id,
        title: detail.title,
        sessionId,
        providerId: detail.ref.providerId,
        key: detail.ref.key,
      });
    } finally {
      leaveInFlight?.();
    }
  }

  if (started.length > 0) {
    context.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
  }
  const sessionIds = started.map((item) => item.sessionId);
  const firstSkip = skipped[0];
  const data: IssueStartData = { mode: options.mode, started, skipped };
  if (started.length === 0) {
    const detailedSkip = firstSkip?.skipReason ?? "no_items";
    const allIssueDone =
      skipped.length > 0 && skipped.every((item) => item.skipReason === "issue_done");
    const skipReason = detailedSkip === "issue_done" ? "no_items" : detailedSkip;
    const message =
      skipped.length === 1 && firstSkip
        ? firstSkip.message
        : `没有新开工的会话（跳过 ${skipped.length} 项）`;
    const tone: "danger" | "warning" | "info" =
      skipReason === "claim_bind_failed"
        ? "danger"
        : allIssueDone
          ? "info"
          : "warning";
    if (options.mode === "single" && firstSkip) {
      context.app.notify?.({
        title: allIssueDone ? "无需开工" : "无法开工",
        message,
        tone,
        ...(allIssueDone
          ? { skipInboxAlert: true }
          : { alertKey: `start-blocked:${firstSkip.id}:${detailedSkip}` }),
      });
    }
    return {
      ok: false,
      skipped: true,
      skipReason,
      ...(firstSkip?.blockers && firstSkip.blockers.length > 0
        ? { blockers: firstSkip.blockers }
        : {}),
      message,
      tone,
      data,
    };
  }
  const message =
    started.length === 1
      ? `已开工需求 ${formatIssueKeyLabel(started[0]!.key)}`
      : `已开工 ${started.length} 个需求${skipped.length > 0 ? `，跳过 ${skipped.length} 个` : ""}`;
  const singleSessionId = started.length === 1 ? started[0]!.sessionId : undefined;
  return {
    ok: true,
    message,
    tone: "success",
    ...(sessionIds.length > 0 ? { sessionIds } : {}),
    ...(singleSessionId ? { sessionId: singleSessionId } : {}),
    data,
    ...(singleSessionId
      ? { navigate: { kind: "session" as const, sessionId: singleSessionId } }
      : {}),
  };
}

async function startTeamSessionBatch(
  context: IssueStartContext,
  args: {
    readonly scope: IssueScope;
    readonly providerId: string | undefined;
    readonly targetIds: readonly string[];
    readonly options: ResolvedIssueStartOptions;
    readonly input: IssueStartInput;
    readonly holder: string;
  },
): Promise<IssueStartResult> {
  const { scope, providerId, targetIds, options, input, holder } = args;
  const skipped: SkippedIssueResult[] = [];
  const pending: {
    readonly provider: IssueProvider;
    readonly resolvedScope: IssueScope;
    readonly detail: IssueDetail;
    readonly target: ClaimTarget;
    readonly placeholderSessionId: string;
    readonly claim?: ClaimRecord;
    readonly branch?: string;
    readonly claimsDisabled?: boolean;
  }[] = [];
  const inFlightReleases: (() => void)[] = [];

  try {
    for (const rawId of targetIds) {
      let provider: IssueProvider;
      let resolvedScope: IssueScope;
      let detail: IssueDetail;
      try {
        const resolved = await context.source.getIssue(scope, providerId, rawId);
        provider = resolved.provider;
        resolvedScope = resolved.scope;
        detail = resolved.detail;
      } catch (err) {
        skipped.push({
          id: rawId,
          skipReason: "no_items",
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      if (detail.status === "done") {
        skipped.push({
          id: detail.id,
          title: detail.title,
          skipReason: "issue_done",
          message: `需求 #${detail.ref.key} 已完成，无需再开工`,
        });
        continue;
      }
      if (detail.blockedBy.length > 0 && input.ignoreBlocked !== true) {
        const unfinished: IssueBlockerRef[] = [];
        for (const blockerId of detail.blockedBy) {
          try {
            const blocker = await context.source.getIssue(
              resolvedScope,
              provider.id,
              blockerId,
            );
            if (blocker.detail.status !== "done") {
              unfinished.push({
                id: blocker.detail.ref.key,
                ...(blocker.detail.title ? { title: blocker.detail.title } : {}),
              });
            }
          } catch {
            unfinished.push({ id: blockerId });
          }
        }
        if (unfinished.length > 0) {
          skipped.push({
            id: detail.id,
            title: detail.title,
            skipReason: "blocked_by_dependencies",
            blockers: unfinished,
            message: `需求 #${detail.ref.key} 还有未完成的依赖：${formatBlockerList(unfinished)}`,
          });
          continue;
        }
      }
      if (!input.forceClaim && !input.allowOverlap) {
        const overlap = await checkIssuePathOverlap({
          key: detail.ref.key,
          body: detail.body,
          cwd: resolvedScope.cwd,
          ...(input.paths ? { explicitPaths: input.paths } : {}),
        });
        if (!overlap.ok) {
          skipped.push({
            id: detail.id,
            title: detail.title,
            skipReason: "path_overlap",
            message: overlap.message,
          });
          continue;
        }
      }

      const target = await claimTargetForIssue(provider, resolvedScope, detail);
      const placeholderSessionId = `starting-${randomUUID()}`;
      const branch = options.worktree
        ? input.branch?.trim() || `issue-${provider.id}-${detail.ref.key}`
        : undefined;
      const leaveInFlight = context.inFlightStarts?.enter(detail.id, placeholderSessionId);
      let keepInFlight = false;
      try {
        await tryReclaimBeforeCheckStart(
          context,
          provider,
          resolvedScope,
          detail,
          target,
          placeholderSessionId,
        );
        let claimsDisabled = false;
        if (provider.checkStart) {
          const checked = await provider
            .checkStart(resolvedScope, detail.ref.key, {
              action: "start",
              mode: "batch",
              cwd: resolvedScope.cwd,
              sessionId: placeholderSessionId,
              ...(input.ignoreBlocked ? { ignoreBlocked: true } : {}),
              ...(input.ignoreParent ? { ignoreParent: true } : {}),
              ...(input.forceClaim ? { forceClaim: true } : {}),
              ...(input.takeover ? { takeover: true } : {}),
              ...(input.paths ? { paths: input.paths } : {}),
              ...(input.allowOverlap ? { allowOverlap: input.allowOverlap } : {}),
              ...(input.fromTriage ? { fromTriage: input.fromTriage } : {}),
            })
            .catch(() => undefined);
          if (checked && !checked.ok) {
            const blockers = normalizeBlockerRefs(checked.blockers);
            skipped.push({
              id: detail.id,
              title: detail.title,
              skipReason: mapCheckStartCodeToSkipReason(checked.code),
              ...(blockers ? { blockers } : {}),
              message: checked.message ?? `需求 #${detail.ref.key} 未通过开工检查`,
            });
            continue;
          }
          claimsDisabled = checked?.claimsDisabled === true;
        }
        const claimResult = claimsDisabled
          ? undefined
          : await acquireClaimWithBridge(
              context.claims,
              provider,
              resolvedScope,
              detail.ref.key,
              target,
              {
                sessionId: placeholderSessionId,
                holder,
                ...(branch ? { worktree: branch, branch } : {}),
                ...(input.paths ? { paths: input.paths } : {}),
                ...(input.takeover === true ? { takeover: true } : {}),
                ...(input.forceClaim === true || Boolean(input.fromTriage)
                  ? { force: true }
                  : {}),
                leaseMinutes: provider.claimLeaseMinutes?.("work"),
                kind: "work",
              },
            );
        if (claimResult && !claimResult.ok) {
          const blockers = normalizeBlockerRefs(claimResult.extra?.blockers);
          skipped.push({
            id: detail.id,
            title: detail.title,
            skipReason: mapClaimCodeToSkipReason(claimResult.code),
            ...(blockers ? { blockers } : {}),
            message: claimResult.message,
          });
          continue;
        }
        keepInFlight = true;
        if (leaveInFlight) {
          inFlightReleases.push(leaveInFlight);
        }
        pending.push({
          provider,
          resolvedScope,
          detail,
          target,
          placeholderSessionId,
          ...(claimResult?.claim ? { claim: claimResult.claim } : {}),
          ...(branch ? { branch } : {}),
          ...(claimsDisabled ? { claimsDisabled: true } : {}),
        });
      } finally {
        if (!keepInFlight) {
          leaveInFlight?.();
        }
      }
    }

    if (pending.length === 0) {
      const firstSkip = skipped[0];
      const detailedSkip = firstSkip?.skipReason ?? "no_items";
      const allIssueDone =
        skipped.length > 0 && skipped.every((item) => item.skipReason === "issue_done");
      const skipReason = detailedSkip === "issue_done" ? "no_items" : detailedSkip;
      return {
        ok: false,
        skipped: true,
        skipReason,
        ...(firstSkip?.blockers && firstSkip.blockers.length > 0
          ? { blockers: firstSkip.blockers }
          : {}),
        message:
          skipped.length === 1 && firstSkip
            ? firstSkip.message
            : `没有新开工的会话（跳过 ${skipped.length} 项）`,
        tone: allIssueDone ? "info" : "warning",
        data: { mode: "batch", started: [], skipped },
      };
    }

    const first = pending[0]!;
    const provider = first.provider;
    const resolvedScope = first.resolvedScope;
    for (const item of pending) {
      if (item.provider.capabilities.edit) {
        await item.provider
          .update?.(item.resolvedScope, item.detail.ref.key, { assignee: holder })
          .catch(() => undefined);
      }
    }
    const language = context.app.uiLanguage?.();
    const prompt = pending
      .map((item) =>
        buildIssuePrompt(
          item.detail,
          {
            promptMode: options.promptMode,
            providerLabel: item.provider.label,
            cwd: item.resolvedScope.cwd,
          },
          language,
        ),
      )
      .join("\n\n---\n\n");
    const fullBatchPrompt = appendExtraPrompt(prompt, input.extraPrompt, language);
    const keysLabel = pending.map((item) => formatIssueKeyLabel(item.detail.ref.key)).join("、");
    const title = `批量开工 ${keysLabel}`;
    const branch =
      options.worktree && first.branch
        ? input.branch?.trim() ||
          `issue-${provider.id}-batch-${pending
            .map((item) => item.detail.ref.key)
            .join("-")
            .replace(/[^A-Za-z0-9._-]+/g, "-")
            .slice(0, 80)}`
        : undefined;
    const sourceEntries = pending.map((item) => ({
      pluginId: "issue-board",
      pageId: ISSUE_BOARD_PAGE_ID,
      itemId: item.detail.id,
      kind: "issue",
      label: formatIssueKeyLabel(item.detail.ref.key),
      title: item.detail.title,
    }));
    const startSkill = await context.startSkill?.(resolvedScope.cwd);
    const startSkillBlock = startSkill?.block;
    const extraPrompt = input.extraPrompt?.trim();
    let sessionId: string;
    try {
      const session = await context.app.sessions.start({
        cwd: resolvedScope.cwd,
        prompt: startSkillBlock ? `${startSkillBlock}\n\n${fullBatchPrompt}` : fullBatchPrompt,
        ...(startSkillBlock ? { routingContext: fullBatchPrompt } : {}),
        display: {
          kind: "start-work",
          ...(startSkill?.skill ? { skills: [startSkill.skill] } : {}),
          issues: pending.map((item) =>
            buildIssueBoardDisplayIssue(item.detail, item.provider.label),
          ),
          ...(extraPrompt ? { extraPrompt } : {}),
        },
        title,
        ...(options.model ? { model: options.model } : {}),
        ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
        ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
        teamMode: options.teamMode,
        ...(options.operatorInitiated ? { operatorInitiated: true } : {}),
        ...(options.worktree ? { worktree: true, ...(branch ? { worktreeBranch: branch } : {}) } : {}),
        metadata: {
          issueId: first.detail.id,
          issueIds: pending.map((item) => item.detail.id),
          issueProviderId: first.detail.ref.providerId,
          issueKey: first.detail.ref.key,
          issueKeys: pending.map((item) => item.detail.ref.key),
          issueTitle: first.detail.title,
          ...(input.fromTriage ? { fromTriage: input.fromTriage } : {}),
          source: sourceEntries[0],
          sources: sourceEntries,
        },
        rigorPredictionInput: {
          text: `${title}\n${pending.map((item) => item.detail.body).join("\n")}`,
          labels: [...new Set(pending.flatMap((item) => [...item.detail.labels]))],
          source: "github-start-batch",
        },
      });
      sessionId = session.id;
    } catch (err) {
      for (const item of pending) {
        if (item.claimsDisabled || !item.claim) {
          continue;
        }
        await releaseOwnedClaim(
          context,
          item.provider,
          item.resolvedScope,
          item.detail.ref.key,
          item.target,
          {
            ownerToken: item.claim.ownerToken,
            sessionId: item.placeholderSessionId,
          },
        );
      }
      // Lead-model governance rejections stay structured.
      if (isLeadGovernanceRejection(err)) throw err;
      return {
        ok: false,
        skipped: true,
        skipReason: "claim_conflict",
        message: err instanceof Error ? err.message : String(err),
        tone: "danger",
        data: { mode: "batch", started: [], skipped },
      };
    }

    // Bind every pending claim first; if any single issue fails to bind, stop the shared
    // session (whose prompt already includes every pending issue) and release every claim
    // we own across the batch without running onSessionStarted or marking in_progress.
    const boundClaims = new Map<string, ClaimRecord>();
    for (const item of pending) {
      if (item.claimsDisabled || !item.claim) {
        continue;
      }
      const bound = await bindSessionWithRetry(
        context,
        item.provider,
        item.resolvedScope,
        item.detail.ref.key,
        item.target,
        sessionId,
        item.claim,
      );
      if (!bound.ok) {
        const entries: BindFailureRollbackEntry[] = [];
        for (const rollbackItem of pending) {
          if (rollbackItem.claimsDisabled || !rollbackItem.claim) {
            continue;
          }
          const boundRecord = boundClaims.get(rollbackItem.detail.id);
          entries.push({
            key: rollbackItem.detail.ref.key,
            provider: rollbackItem.provider,
            scope: rollbackItem.resolvedScope,
            target: rollbackItem.target,
            placeholderSessionId: rollbackItem.placeholderSessionId,
            placeholderOwnerToken: rollbackItem.claim.ownerToken,
            ...(boundRecord ? { boundOwnerToken: boundRecord.ownerToken } : {}),
          });
        }
        const rollback = await rollbackAfterBindFailure(context, {
          prefix: `需求 #${item.detail.ref.key} 认领锁绑定会话失败`,
          bindMessage: bound.message,
          sessionId,
          entries,
        });
        skipped.push({
          id: item.detail.id,
          title: item.detail.title,
          skipReason: "claim_bind_failed",
          message: rollback.message,
        });
        return {
          ok: false,
          skipped: true,
          skipReason: "claim_bind_failed",
          message: rollback.message,
          tone: "danger",
          data: { mode: "batch", started: [], skipped },
        };
      }
      boundClaims.set(item.detail.id, bound.claim ?? { ...item.claim, sessionId });
    }

    const started: StartedIssueResult[] = [];
    for (const item of pending) {
      if (item.provider.onSessionStarted) {
        await item.provider
          .onSessionStarted(item.resolvedScope, item.detail.ref.key, {
            sessionId,
            cwd: item.resolvedScope.cwd,
            worktree: options.worktree,
            branch,
            mode: "work",
            ...(input.fromTriage ? { fromTriage: input.fromTriage } : {}),
          })
          .catch(() => undefined);
      }
      if (item.provider.capabilities.edit && item.detail.status !== "in_progress") {
        await item.provider
          .update?.(item.resolvedScope, item.detail.ref.key, { status: "in_progress" })
          .catch(() => undefined);
      }
      started.push({
        id: item.detail.id,
        title: item.detail.title,
        sessionId,
        providerId: item.detail.ref.providerId,
        key: item.detail.ref.key,
      });
    }
    context.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
    return {
      ok: true,
      message: `已开工 ${started.length} 个需求（同一会话）${skipped.length > 0 ? `，跳过 ${skipped.length} 个` : ""}`,
      tone: "success",
      sessionId,
      sessionIds: [sessionId],
      data: { mode: "batch", started, skipped },
      navigate: { kind: "session", sessionId },
    };
  } finally {
    for (const release of inFlightReleases) {
      release();
    }
  }
}

export async function triageIssue(
  context: IssueStartContext,
  input: IssueTriageInput,
): Promise<IssueStartResult> {
  const settings = context.settings();
  const resolvedOptions = resolveStartOptions(
    {
      cwd: input.cwd,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
      ...(input.teamMode !== undefined ? { teamMode: input.teamMode } : {}),
      worktree: false,
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.promptMode ? { promptMode: input.promptMode } : {}),
      ...(input.operatorInitiated ? { operatorInitiated: true } : {}),
    },
    settings,
  );
  const cwd = input.cwd?.trim();
  if (!cwd) {
    throw new Error("缺少项目目录");
  }
  const scope: IssueScope = { cwd };
  let provider: IssueProvider;
  let resolvedScope: IssueScope;
  let detail: IssueDetail;
  try {
    const resolved = await context.source.getIssue(scope, input.provider, input.id);
    provider = resolved.provider;
    resolvedScope = resolved.scope;
    detail = resolved.detail;
  } catch (err) {
    return {
      ok: false,
      skipped: true,
      skipReason: "no_items",
      message: err instanceof Error ? err.message : String(err),
      tone: "warning",
      data: { mode: "single", started: [], skipped: [] },
    };
  }
  if (detail.status === "done") {
    return {
      ok: false,
      skipped: true,
      skipReason: "issue_done",
      message: `需求 #${detail.ref.key} 已完成，无需分诊`,
      tone: "info",
      data: { mode: "single", started: [], skipped: [] },
    };
  }
  const holder = context.holderName();
  const placeholderSessionId = `triage-${randomUUID()}`;
  const target = await claimTargetForIssue(provider, resolvedScope, detail);
  const leaveInFlight = context.inFlightStarts?.enter(detail.id, placeholderSessionId);
  try {
    await tryReclaimBeforeCheckStart(
      context,
      provider,
      resolvedScope,
      detail,
      target,
      placeholderSessionId,
    );
    let claimsDisabled = false;
    if (provider.checkStart) {
      const checked = await provider
        .checkStart(resolvedScope, detail.ref.key, {
          action: "triage",
          cwd: resolvedScope.cwd,
          sessionId: placeholderSessionId,
        })
        .catch(() => undefined);
      if (checked && !checked.ok) {
        const skipReason = mapCheckStartCodeToSkipReason(checked.code);
        const blockers = normalizeBlockerRefs(checked.blockers);
        const message = checked.message ?? `需求 #${detail.ref.key} 未通过分诊检查`;
        const skippedItem: SkippedIssueResult = {
          id: detail.id,
          title: detail.title,
          skipReason,
          ...(blockers ? { blockers } : {}),
          message,
        };
        return {
          ok: false,
          skipped: true,
          skipReason,
          ...(blockers ? { blockers } : {}),
          message,
          tone: "warning",
          data: { mode: "single", started: [], skipped: [skippedItem] },
        };
      }
      claimsDisabled = checked?.claimsDisabled === true;
    }
    const claimResult = claimsDisabled
      ? undefined
      : await acquireClaimWithBridge(
          context.claims,
          provider,
          resolvedScope,
          detail.ref.key,
          target,
          {
            sessionId: placeholderSessionId,
            holder,
            leaseMinutes: provider.claimLeaseMinutes?.("triage") ?? 30,
            kind: "triage",
          },
        );
    if (claimResult && !claimResult.ok) {
      const skipReason = mapClaimCodeToSkipReason(claimResult.code);
      const blockers = normalizeBlockerRefs(claimResult.extra?.blockers);
      const skippedItem: SkippedIssueResult = {
        id: detail.id,
        title: detail.title,
        skipReason,
        ...(blockers ? { blockers } : {}),
        message: claimResult.message,
      };
      return {
        ok: false,
        skipped: true,
        skipReason,
        ...(blockers ? { blockers } : {}),
        message: claimResult.message,
        tone: "warning",
        data: { mode: "single", started: [], skipped: [skippedItem] },
      };
    }
    const marker = input.marker?.trim() || "mira-triage";
    const language = context.app.uiLanguage?.();
    const triagePrompt = appendExtraPrompt(
      buildIssueTriagePrompt(
        detail,
        { providerLabel: provider.label, cwd: resolvedScope.cwd, marker },
        language,
      ),
      input.extraPrompt,
      language,
    );
    const shortLabel = formatIssueKeyLabel(detail.ref.key);
    const title = `分诊 ${shortLabel} ${detail.title}`;
    let sessionId: string;
    try {
      const session = await context.app.sessions.start({
        cwd: resolvedScope.cwd,
        prompt: triagePrompt,
        title,
        ...(resolvedOptions.model ? { model: resolvedOptions.model } : {}),
        ...(resolvedOptions.thinkingLevel ? { thinkingLevel: resolvedOptions.thinkingLevel } : {}),
        ...(resolvedOptions.permissionMode
          ? { permissionMode: resolvedOptions.permissionMode }
          : {}),
        teamMode: resolvedOptions.teamMode,
        ...(resolvedOptions.operatorInitiated ? { operatorInitiated: true } : {}),
        worktree: false,
        metadata: {
          issueId: detail.id,
          issueProviderId: detail.ref.providerId,
          issueKey: detail.ref.key,
          issueTitle: detail.title,
          mode: "triage",
          source: {
            pluginId: "issue-board",
            pageId: ISSUE_BOARD_PAGE_ID,
            itemId: detail.id,
            kind: "issue",
            label: shortLabel,
            title: detail.title,
          },
        },
        rigorPredictionInput: {
          text: `${title}\n${detail.body}`,
          labels: [...detail.labels],
          source: "github-issue-triage",
        },
      });
      sessionId = session.id;
    } catch (err) {
      if (claimResult?.claim) {
        await releaseOwnedClaim(context, provider, resolvedScope, detail.ref.key, target, {
          ownerToken: claimResult.claim.ownerToken,
          sessionId: placeholderSessionId,
        });
      }
      // Lead-model governance rejections stay structured.
      if (isLeadGovernanceRejection(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        skipped: true,
        skipReason: "claim_conflict",
        message,
        tone: "danger",
        data: {
          mode: "single",
          started: [],
          skipped: [
            {
              id: detail.id,
              title: detail.title,
              skipReason: "claim_conflict",
              message,
            },
          ],
        },
      };
    }
    if (claimResult?.claim) {
      const bound = await bindSessionWithRetry(
        context,
        provider,
        resolvedScope,
        detail.ref.key,
        target,
        sessionId,
        claimResult.claim,
      );
      if (!bound.ok) {
        const rollback = await rollbackAfterBindFailure(context, {
          prefix: "分诊认领锁绑定会话失败",
          bindMessage: bound.message,
          sessionId,
          entries: [
            {
              key: detail.ref.key,
              provider,
              scope: resolvedScope,
              target,
              placeholderSessionId,
              placeholderOwnerToken: claimResult.claim.ownerToken,
            },
          ],
        });
        return {
          ok: false,
          skipped: true,
          skipReason: "claim_bind_failed",
          message: rollback.message,
          tone: "danger",
          data: {
            mode: "single",
            started: [],
            skipped: [
              {
                id: detail.id,
                title: detail.title,
                skipReason: "claim_bind_failed",
                message: rollback.message,
              },
            ],
          },
        };
      }
    }
    if (provider.onSessionStarted) {
      await provider
        .onSessionStarted(resolvedScope, detail.ref.key, {
          sessionId,
          cwd: resolvedScope.cwd,
          worktree: false,
          mode: "triage",
        })
        .catch(() => undefined);
    }
    context.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
    const started: StartedIssueResult[] = [
      {
        id: detail.id,
        title: detail.title,
        sessionId,
        providerId: detail.ref.providerId,
        key: detail.ref.key,
      },
    ];
    return {
      ok: true,
      message: `已开始分诊需求 #${detail.ref.key}`,
      tone: "success",
      sessionId,
      sessionIds: [sessionId],
      data: { mode: "single", started, skipped: [] },
      navigate: { kind: "session", sessionId },
    };
  } finally {
    leaveInFlight?.();
  }
}
