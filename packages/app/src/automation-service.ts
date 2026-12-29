import { formatTokenCount } from "@mira/ui-api";
import * as crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  exportSettingsJsonSchema,
  type Kernel,
  type Unsubscribe,
} from "@mira/kernel";
import type { PermissionMode } from "@mira/runtime-api";
import {
  GLOBAL_AUTOMATION_BUDGET_ID,
  type AutomationMetadata,
  type AutomationAction,
  type AutomationActiveWindow,
  type AutomationDailyTokenUsage,
  type AutomationPolicy,
  type AutomationQuery,
  type AutomationRecord,
  type AutomationRunItem,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationRunTrigger,
  type AutomationScope,
  type AutomationSeenRecord,
  AUTOMATION_SKIP_REASONS,
  type AutomationSkipReason,
  type AutomationSourceRef,
  type AutomationStore,
  type AutomationTokenBreakdown,
  type AutomationTrigger,
  type Store,
} from "@mira/store-api";
import {
  type AttentionKind,
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  type AutomationActionDescriptorView,
  type AutomationSourceContribution,
  type AutomationSourceDescriptorView,
  type AutomationSourceItem,
  type CommandMetadata,
  extractAutomationActionSessionIds,
  type PluginNavigateTarget,
} from "@mira/ui-api";
import { Cron } from "croner";
import type { AgentService } from "./agent-service.ts";
import {
  COMMAND_AUTOMATION_SOURCE_ID,
  type CommandApprovalRequestDetail,
  CommandApprovalRequestStore,
  type CommandApprovalRequestView,
  DEFAULT_COMMAND_SOURCE_TIMEOUT_SEC,
  MAX_COMMAND_SOURCE_TIMEOUT_SEC,
  prepareCommandSourceConfig,
  registerBuiltinAutomationSources,
  sourceUnavailableMessage,
} from "./automation-command-source.ts";
import type { ChannelService } from "./channel-service.ts";
import { AppError } from "./errors.ts";
import {
  NOTIFICATION_SERVICE_NAME,
  type NotificationService,
} from "./notification-service.ts";
import {
  type AutomationBudgetWeights,
  computeProjectStorageId,
  DEFAULT_AUTOMATION_BUDGET_WEIGHTS,
  isEnglishUiLanguage,
  type MiraConfigStore,
  resolveAutomationBudgetWeights,
  resolveCanonicalProjectRoot,
} from "./mira-config.ts";
import { parseModelSpecString } from "./role-registry.ts";
import type { SessionInboxService } from "./session-inbox.ts";
import {
  SESSION_ACTIVITY_CHANGED_TOPIC,
  SESSION_EVENT_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SESSION_UPDATED_TOPIC,
  type SessionRuntimeEventPayload,
  type SessionService,
  type SessionSummary,
} from "./session-service.ts";
import type { UnattendedService } from "./unattended-service.ts";

export const AUTOMATION_UPDATED_TOPIC = "automation.updated";
export const AUTOMATION_COMMAND_APPROVAL_TOPIC = "automation.commandApproval.changed";
export const AUTOMATION_RUN_STARTED_TOPIC = "automation.run.started";
export const AUTOMATION_RUN_FINISHED_TOPIC = "automation.run.finished";
export const AUTOMATION_SOURCE_EXTENSION_POINT = AUTOMATION_SOURCE_CONTRIBUTION_POINT;
export const LEGACY_SCHEDULE_UPDATED_TOPIC = "schedule.updated";

const SCHEDULE_KV_PREFIX = "schedule:";
const MAX_SLEEP_MS = 60_000;
const CATCHUP_THRESHOLD_MS = 60_000;
const MAX_RUNS_PER_AUTOMATION = 200;
const MIN_INTERVAL_SECONDS = 60;
const SOURCE_POLL_TIMEOUT_MS = 30_000;
/** Completed one-shot automations are retained for 7 days before automatic cleanup. */
export const COMPLETED_ONCE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function isCompletedOnceAutomation(
  auto: Pick<AutomationRecord, "trigger" | "enabled" | "state" | "metadata">,
): boolean {
  return (
    !auto.metadata?.ownerSessionId &&
    auto.trigger.kind === "once" &&
    !auto.enabled &&
    typeof auto.state.completedAt === "number"
  );
}

/** User-facing explanations for a one-shot automation that came due but did not start. */
const ONCE_SKIP_REASON_TEXT: Readonly<
  Record<Exclude<AutomationSkipReason, "no_items">, { readonly en: string; readonly zh: string }>
> = {
  overlap: { en: "the previous run is still in progress", zh: "上一次运行还未结束" },
  active_sessions_full: { en: "too many sessions are already running", zh: "同时运行的会话已满" },
  outside_window: { en: "it was outside the allowed time window", zh: "不在允许的运行时段内" },
  paused: { en: "all automations are paused", zh: "所有自动化已暂停" },
  quota_exceeded: { en: "today's run limit was reached", zh: "已达今日运行次数上限" },
  budget_exceeded: { en: "today's token limit was reached", zh: "已达今日 token 上限" },
  claim_conflict: { en: "the issue is already being handled", zh: "该 Issue 已有会话在处理" },
  claim_expired: { en: "the previous claim on the issue has expired", zh: "该 Issue 的原认领已过期" },
  claim_bind_failed: { en: "the issue could not be claimed", zh: "认领该 Issue 失败" },
  blocked_by_dependencies: {
    en: "the issue has unfinished dependencies",
    zh: "该 Issue 还有未完成的依赖",
  },
  blocking_label: { en: "the issue has a hold label", zh: "该 Issue 带有暂缓处理的标签" },
  unauthorized: { en: "the issue is not authorized to start", zh: "该 Issue 未获授权开工" },
  pending_review: { en: "the issue is awaiting review", zh: "该 Issue 正在等待审核" },
  already_claimed: { en: "the issue is already claimed", zh: "该 Issue 已被认领" },
  branch_or_pr_exists: {
    en: "the issue already has a branch or pull request",
    zh: "该 Issue 已有分支或 PR",
  },
  parent_issue: { en: "the issue has open sub-issues", zh: "该 Issue 还有未完成的子 Issue" },
  missing_required_comment: {
    en: "the issue lacks the comment its project requires before starting",
    zh: "该 Issue 还缺本项目开工前要求的评论",
  },
  path_overlap: {
    en: "its files overlap with other work in progress",
    zh: "涉及的文件与进行中的工作重叠",
  },
  not_ready: { en: "the issue is not ready to start", zh: "该 Issue 当前不可开工" },
};

const TRANSIENT_SOURCE_POLL_ERROR_RE =
  /\b(poll timed out|timed?\s*out|timeout|etimedout|econnreset|econnrefused|enotfound|eai_again|ehostunreach|enetunreach|epipe|fetch failed|network|socket hang up|tls connect error|connection reset|bad gateway|service unavailable|gateway timeout|http\s*(?:408|502|503|504))\b|超时|网络|连接失败|连接重置/i;
const NON_TRANSIENT_SOURCE_POLL_ERROR_RE =
  /\b(invalid config|is not registered|unauthorized|forbidden|http\s*(?:400|401|403|404))\b|未检测到|未配置/i;

/**
 * Whether a failed automation run stopped during source polling before any item
 * or action session was dispatched.
 */
export function isSourcePollStageFailure(
  auto: Pick<AutomationRecord, "source">,
  run: Pick<AutomationRunRecord, "status" | "items" | "sessionIds"> | undefined,
): boolean {
  return Boolean(
    auto.source &&
      run &&
      (run.status === "error" || run.status === "timeout") &&
      run.items.length === 0 &&
      run.sessionIds.length === 0,
  );
}

/**
 * Whether a scheduled/event source-poll failure looks like a transient timeout or
 * network hiccup that should be silently retried on the next tick before alerting.
 */
export function isTransientSourcePollFailure(
  auto: Pick<AutomationRecord, "source">,
  run: Pick<AutomationRunRecord, "status" | "trigger" | "error" | "items" | "sessionIds"> | undefined,
): boolean {
  if (!run || !isSourcePollStageFailure(auto, run)) {
    return false;
  }
  if (run.trigger === "manual") {
    return false;
  }
  const err = run.error?.trim() ?? "";
  if (NON_TRANSIENT_SOURCE_POLL_ERROR_RE.test(err)) {
    return false;
  }
  return run.status === "timeout" || TRANSIENT_SOURCE_POLL_ERROR_RE.test(err);
}

/**
 * Whether a run proves the automation's source poll completed healthily
 * (either finishing an empty/full-slot poll or dispatching items into execution).
 */
export function isSourcePollHealthyRecoveryRun(
  run: Pick<AutomationRunRecord, "status" | "skipReason" | "items" | "sessionIds">,
): boolean {
  if (
    run.status === "skipped" &&
    (run.skipReason === "no_items" || run.skipReason === "active_sessions_full")
  ) {
    return true;
  }
  return run.status === "running" && (run.items.length > 0 || run.sessionIds.length > 0);
}

export type AutomationItem = AutomationSourceItem;
export type AutomationSourceDescriptor = AutomationSourceContribution;

export interface AutomationCwdMismatchWarning {
  readonly code: "automation.cwd_mismatch";
  readonly message: string;
  readonly scopeCwd: string;
  readonly actionCwd: string;
}

/** Delivery targets collapse to `auto` (merge when safe) | `pr`. */
function migrateDeliveryTarget(raw: unknown): "auto" | "pr" | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase().replace(/-/g, "_");
  if (!v) return undefined;
  return v === "auto" || v === "merge" || v === "merge_if_safe" ? "auto" : "pr";
}

/**
 * Rewrites persisted automations to the current shape: legacy delivery targets
 * become `auto` (merge*) or `pr` (everything else), and the removed
 * `action.unattended` flag is dropped (presence decides interruptions now).
 * Returns `undefined` when the record already matches.
 */
export function migrateAutomationRecord(
  rec: AutomationRecord,
): AutomationRecord | undefined {
  const action = rec.action;
  if (action.kind === "notify") return undefined;
  let changed = false;
  let next: Record<string, unknown> = { ...action };
  if ("unattended" in next) {
    delete next.unattended;
    changed = true;
  }
  if (action.kind === "command") {
    const args: Record<string, unknown> = { ...action.args };
    const legacyKey = "deliveryTarget" in args ? "deliveryTarget" : "delivery" in args ? "delivery" : undefined;
    if (legacyKey) {
      const target = migrateDeliveryTarget(args[legacyKey]);
      if (legacyKey !== "deliveryTarget" || target !== args.deliveryTarget) {
        delete args[legacyKey];
        if (target) args.deliveryTarget = target;
        next = { ...next, args };
        changed = true;
      }
    }
  }
  return changed ? { ...rec, action: next as AutomationAction } : undefined;
}

function extractCommandActionCwd(action: AutomationAction): string | undefined {
  if (action.kind !== "command") return undefined;
  const directCwd = (action as { readonly cwd?: unknown }).cwd;
  const argsCwd = action.args?.cwd;
  const raw =
    typeof directCwd === "string" && directCwd.trim().length > 0
      ? directCwd.trim()
      : typeof argsCwd === "string" && argsCwd.trim().length > 0
        ? argsCwd.trim()
        : undefined;
  if (!raw || raw.includes("{{")) return undefined;
  return raw;
}

/**
 * Skip reported by a command action that declined to start work (for example an issue already
 * claimed by another running session). Such commands return the standard result shape
 * `{ ok: false, skipped: true, skipReason, message }`; the automation then records the run as
 * skipped rather than failed and attributes it to no session.
 */
function extractSkipBlockers(
  res: Readonly<Record<string, unknown>>,
): readonly { readonly id: string; readonly title?: string }[] | undefined {
  const candidates: unknown[] = [res.blockers];
  if (res.data && typeof res.data === "object" && !Array.isArray(res.data)) {
    const skipped = (res.data as { skipped?: unknown }).skipped;
    if (Array.isArray(skipped) && skipped.length > 0 && skipped[0] && typeof skipped[0] === "object") {
      candidates.push((skipped[0] as { blockers?: unknown }).blockers);
    }
  }
  for (const raw of candidates) {
    if (!Array.isArray(raw) || raw.length === 0) continue;
    const out: { readonly id: string; readonly title?: string }[] = [];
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
      const title =
        typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : undefined;
      out.push({ id, ...(title ? { title } : {}) });
    }
    if (out.length > 0) return out;
  }
  return undefined;
}

function extractCommandSkip(
  res: unknown,
):
  | {
      readonly reason: AutomationSkipReason;
      readonly message: string;
      readonly blockers?: readonly { readonly id: string; readonly title?: string }[];
    }
  | undefined {
  if (!res || typeof res !== "object") return undefined;
  const r = res as Record<string, unknown>;
  if (r.ok !== false || r.skipped !== true) return undefined;
  if (typeof r.skipReason !== "string") return undefined;
  if (!(AUTOMATION_SKIP_REASONS as readonly string[]).includes(r.skipReason)) return undefined;
  const message =
    typeof r.message === "string" && r.message.trim().length > 0
      ? r.message
      : "Command skipped without starting work";
  const blockers = extractSkipBlockers(r);
  return {
    reason: r.skipReason as AutomationSkipReason,
    message,
    ...(blockers ? { blockers } : {}),
  };
}

function formatLocalDateYmd(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function resolveDotPath(root: Record<string, unknown>, pathExpr: string): unknown {
  const parts = pathExpr.trim().split(".").filter(Boolean);
  let cur: unknown = root;
  for (const seg of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export function renderAutomationTemplateString(
  template: string,
  vars: Record<string, unknown>,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, expr: string) => {
    const val = resolveDotPath(vars, expr);
    if (val === undefined || val === null) return "";
    if (typeof val === "object") return JSON.stringify(val);
    return String(val);
  });
}

export function renderAutomationTemplateValue(
  value: unknown,
  vars: Record<string, unknown>,
): unknown {
  if (typeof value === "string") {
    const exact = /^\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/.exec(value.trim());
    if (exact) {
      const resolved = resolveDotPath(vars, exact[1]!);
      return resolved !== undefined ? resolved : "";
    }
    return renderAutomationTemplateString(value, vars);
  }
  if (Array.isArray(value)) {
    return value.map((el) => renderAutomationTemplateValue(el, vars));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = renderAutomationTemplateValue(v, vars);
    }
    return out;
  }
  return value;
}

export interface AutomationClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

const defaultClock: AutomationClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

export interface LegacyScheduledTask {
  readonly id: string;
  readonly name: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly intervalSeconds: number;
  readonly enabled: boolean;
  readonly model?: { readonly id: string; readonly provider?: string };
  readonly createdAt: number;
  readonly lastRunAt?: number;
  readonly nextRunAt?: number;
  readonly lastStatus?: "ok" | "error";
  readonly lastSessionId?: string;
  readonly lastError?: string;
}

export const DEFAULT_BUDGET_WARN_RATIO = 0.8;

export const DEFAULT_AUTOMATION_POLICY: AutomationPolicy = {
  overlap: "skip",
  catchUp: "once",
  jitterSeconds: 0,
  maxItemsPerRun: 1,
  maxActiveSessions: 1,
  runTimeoutMinutes: 120,
  maxConsecutiveFailures: 3,
  baseline: "skip-existing",
  notify: { on: ["failed"] },
};

export type AutomationPolicyPatch = Omit<
  Partial<AutomationPolicy>,
  "maxRunsPerDay" | "maxTokensPerRun" | "maxTokensPerDay" | "budgetWarnRatio"
> & {
  readonly maxRunsPerDay?: number | null;
  readonly maxTokensPerRun?: number | null;
  readonly maxTokensPerDay?: number | null;
  readonly budgetWarnRatio?: number | null;
};

function sanitizePositiveIntPolicyField(
  raw: unknown,
  fieldName: string,
): number | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  console.warn(
    `[automation] policy.${fieldName} must be a finite number >= 1; ignoring`,
  );
  return undefined;
}

function sanitizeBudgetWarnRatio(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw < 1) {
    return raw;
  }
  console.warn(
    "[automation] policy.budgetWarnRatio must be a number between 0 and 1 (exclusive); ignoring",
  );
  return undefined;
}

export function normalizeAutomationPolicy(
  partial?: AutomationPolicyPatch | Readonly<Record<string, unknown>>,
): AutomationPolicy {
  const p = partial as Record<string, unknown> | undefined;
  const overlap =
    p?.overlap === "queue" || p?.overlap === "parallel" ? p.overlap : "skip";
  const catchUp = p?.catchUp === "skip" ? "skip" : "once";
  const jitterSeconds =
    typeof p?.jitterSeconds === "number" &&
    Number.isFinite(p.jitterSeconds) &&
    p.jitterSeconds >= 0
      ? Math.floor(p.jitterSeconds)
      : DEFAULT_AUTOMATION_POLICY.jitterSeconds;
  const maxItemsPerRun =
    typeof p?.maxItemsPerRun === "number" &&
    Number.isFinite(p.maxItemsPerRun) &&
    p.maxItemsPerRun >= 1
      ? Math.floor(p.maxItemsPerRun)
      : DEFAULT_AUTOMATION_POLICY.maxItemsPerRun;
  const maxActiveSessions =
    typeof p?.maxActiveSessions === "number" &&
    Number.isFinite(p.maxActiveSessions) &&
    p.maxActiveSessions >= 1
      ? Math.floor(p.maxActiveSessions)
      : DEFAULT_AUTOMATION_POLICY.maxActiveSessions;
  const runTimeoutMinutes =
    typeof p?.runTimeoutMinutes === "number" &&
    Number.isFinite(p.runTimeoutMinutes) &&
    p.runTimeoutMinutes >= 1
      ? Math.floor(p.runTimeoutMinutes)
      : DEFAULT_AUTOMATION_POLICY.runTimeoutMinutes;
  const maxConsecutiveFailures =
    typeof p?.maxConsecutiveFailures === "number" &&
    Number.isFinite(p.maxConsecutiveFailures) &&
    p.maxConsecutiveFailures >= 1
      ? Math.floor(p.maxConsecutiveFailures)
      : DEFAULT_AUTOMATION_POLICY.maxConsecutiveFailures;
  const maxRunsPerDay =
    typeof p?.maxRunsPerDay === "number" &&
    Number.isFinite(p.maxRunsPerDay) &&
    p.maxRunsPerDay >= 1
      ? Math.floor(p.maxRunsPerDay)
      : undefined;
  const maxTokensPerRun = sanitizePositiveIntPolicyField(
    p?.maxTokensPerRun,
    "maxTokensPerRun",
  );
  const maxTokensPerDay = sanitizePositiveIntPolicyField(
    p?.maxTokensPerDay,
    "maxTokensPerDay",
  );
  const budgetWarnRatio = sanitizeBudgetWarnRatio(p?.budgetWarnRatio);
  const baseline = p?.baseline === "process-existing" ? "process-existing" : "skip-existing";
  const rawNotify =
    p?.notify && typeof p.notify === "object"
      ? (p.notify as { on?: unknown; channel?: unknown })
      : undefined;
  const notifyOnRaw = Array.isArray(rawNotify?.on)
    ? rawNotify.on.filter(
        (v): v is "started" | "finished" | "failed" =>
          v === "started" || v === "finished" || v === "failed",
      )
    : DEFAULT_AUTOMATION_POLICY.notify.on;
  const notifyChannel =
    typeof rawNotify?.channel === "string" && rawNotify.channel.trim().length > 0
      ? rawNotify.channel.trim()
      : undefined;

  const activeWindow = normalizeActiveWindow(
    p?.activeWindow as AutomationActiveWindow | undefined,
  );

  return {
    overlap,
    catchUp,
    jitterSeconds,
    maxItemsPerRun,
    maxActiveSessions,
    runTimeoutMinutes,
    maxConsecutiveFailures,
    ...(maxRunsPerDay !== undefined ? { maxRunsPerDay } : {}),
    ...(maxTokensPerRun !== undefined ? { maxTokensPerRun } : {}),
    ...(maxTokensPerDay !== undefined ? { maxTokensPerDay } : {}),
    ...(budgetWarnRatio !== undefined ? { budgetWarnRatio } : {}),
    ...(activeWindow ? { activeWindow } : {}),
    baseline,
    notify: {
      ...(notifyChannel ? { channel: notifyChannel } : {}),
      on: notifyOnRaw,
    },
  };
}

function normalizeActiveWindow(win?: AutomationActiveWindow): AutomationActiveWindow | undefined {
  if (!win || typeof win.from !== "string" || typeof win.to !== "string") {
    return undefined;
  }
  const timeRe = /^([01]\d|2[0-4]):([0-5]\d)$/;
  if (!timeRe.test(win.from.trim()) || !timeRe.test(win.to.trim())) {
    return undefined;
  }
  const weekdays = Array.isArray(win.weekdays)
    ? win.weekdays.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : undefined;
  return {
    from: win.from.trim(),
    to: win.to.trim(),
    ...(weekdays && weekdays.length > 0 ? { weekdays } : {}),
  };
}

export function validateAutomationTrigger(trigger: AutomationTrigger): void {
  if (trigger.kind === "interval") {
    if (
      typeof trigger.everySeconds !== "number" ||
      !Number.isFinite(trigger.everySeconds) ||
      trigger.everySeconds < MIN_INTERVAL_SECONDS
    ) {
      throw new Error(`Interval trigger requires everySeconds >= ${MIN_INTERVAL_SECONDS}`);
    }
    return;
  }
  if (trigger.kind === "cron") {
    if (typeof trigger.expr !== "string" || trigger.expr.trim().length === 0) {
      throw new Error("Cron trigger requires a non-empty cron expression");
    }
    try {
      const job = new Cron(trigger.expr.trim(), {
        ...(trigger.timezone ? { timezone: trigger.timezone } : {}),
        paused: true,
      });
      job.stop();
    } catch (err) {
      throw new Error(
        `Invalid cron expression "${trigger.expr}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }
  if (trigger.kind === "once") {
    if (typeof trigger.at !== "number" || !Number.isFinite(trigger.at)) {
      throw new Error("Once trigger requires a valid timestamp (ms)");
    }
    return;
  }
  if (trigger.kind === "event") {
    if (typeof trigger.topic !== "string" || trigger.topic.trim().length === 0) {
      throw new Error("Event trigger requires a non-empty topic");
    }
    return;
  }
  if (trigger.kind === "manual") {
    return;
  }
  throw new Error("Unsupported automation trigger kind");
}

export function computeNextRunAt(
  trigger: AutomationTrigger,
  afterMs: number,
  jitterSeconds = 0,
): number | undefined {
  const jitterMs = jitterSeconds > 0 ? Math.floor(Math.random() * jitterSeconds * 1000) : 0;
  if (trigger.kind === "interval") {
    const everyMs = Math.max(MIN_INTERVAL_SECONDS, Math.floor(trigger.everySeconds)) * 1000;
    return afterMs + everyMs + jitterMs;
  }
  if (trigger.kind === "cron") {
    const job = new Cron(trigger.expr.trim(), {
      ...(trigger.timezone ? { timezone: trigger.timezone } : {}),
      paused: true,
    });
    const next = job.nextRun(new Date(afterMs));
    job.stop();
    return next ? next.getTime() + jitterMs : undefined;
  }
  if (trigger.kind === "once") {
    return trigger.at;
  }
  return undefined;
}

export function computeNextRuns(
  trigger: AutomationTrigger,
  count: number,
  afterMs = Date.now(),
): readonly number[] {
  const n = Math.max(0, Math.min(20, Math.floor(count)));
  if (n === 0) return [];
  if (trigger.kind === "manual" || trigger.kind === "event") {
    return [];
  }
  if (trigger.kind === "once") {
    return trigger.at >= afterMs ? [trigger.at] : [];
  }
  if (trigger.kind === "interval") {
    const everyMs = Math.max(MIN_INTERVAL_SECONDS, Math.floor(trigger.everySeconds)) * 1000;
    const out: number[] = [];
    for (let i = 1; i <= n; i++) {
      out.push(afterMs + everyMs * i);
    }
    return out;
  }
  if (trigger.kind === "cron") {
    const job = new Cron(trigger.expr.trim(), {
      ...(trigger.timezone ? { timezone: trigger.timezone } : {}),
      paused: true,
    });
    const dates = job.nextRuns(n, new Date(afterMs));
    job.stop();
    return dates.map((d) => d.getTime());
  }
  return [];
}

export function parseDurationToSeconds(raw: string | number): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new Error(`Invalid duration: ${raw}`);
    }
    return Math.floor(raw);
  }
  const trimmed = raw.trim().toLowerCase();
  const match =
    /^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)?$/.exec(
      trimmed,
    );
  if (!match) {
    throw new Error(`Invalid duration "${raw}" (expected e.g. 60s, 10m, 2h, 1d)`);
  }
  const value = Number(match[1]);
  const unit = match[2] ?? "s";
  if (unit.startsWith("d")) return Math.floor(value * 86_400);
  if (unit.startsWith("h")) return Math.floor(value * 3_600);
  if (unit.startsWith("m")) return Math.floor(value * 60);
  return Math.floor(value);
}

interface HeapEntry {
  readonly id: string;
  readonly nextRunAt: number;
}

class NextRunMinHeap {
  private readonly items: HeapEntry[] = [];

  get size(): number {
    return this.items.length;
  }

  peek(): HeapEntry | undefined {
    return this.items[0];
  }

  clear(): void {
    this.items.length = 0;
  }

  push(entry: HeapEntry): void {
    this.items.push(entry);
    this.siftUp(this.items.length - 1);
  }

  pop(): HeapEntry | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0]!;
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.items[i]!.nextRunAt >= this.items[parent]!.nextRunAt) break;
      const tmp = this.items[i]!;
      this.items[i] = this.items[parent]!;
      this.items[parent] = tmp;
      i = parent;
    }
  }

  private siftDown(index: number): void {
    let i = index;
    const n = this.items.length;
    while (true) {
      const left = i * 2 + 1;
      const right = left + 1;
      let smallest = i;
      if (left < n && this.items[left]!.nextRunAt < this.items[smallest]!.nextRunAt) {
        smallest = left;
      }
      if (right < n && this.items[right]!.nextRunAt < this.items[smallest]!.nextRunAt) {
        smallest = right;
      }
      if (smallest === i) break;
      const tmp = this.items[i]!;
      this.items[i] = this.items[smallest]!;
      this.items[smallest] = tmp;
      i = smallest;
    }
  }
}

export interface CreateAutomationInput {
  readonly name: string;
  readonly description?: string;
  readonly scope?: AutomationScope;
  readonly cwd?: string;
  readonly enabled?: boolean;
  readonly trigger: AutomationTrigger;
  readonly source?: AutomationSourceRef;
  readonly action: AutomationAction;
  readonly policy?: AutomationPolicyPatch;
  readonly metadata?: AutomationMetadata;
}

export interface CreateReminderInput {
  readonly sessionId: string;
  readonly prompt: string;
  /** ISO date or epoch ms. */
  readonly at?: string | number;
  /** Duration from now, e.g. `30m`, `2h`, `90s`. */
  readonly after?: string | number;
  /** 5-field cron expression for a repeating reminder. */
  readonly cron?: string;
  readonly timezone?: string;
  readonly label?: string;
}

export interface UpdateAutomationPatch {
  readonly name?: string;
  readonly description?: string | null;
  readonly scope?: AutomationScope;
  readonly enabled?: boolean;
  readonly trigger?: AutomationTrigger;
  readonly source?: AutomationSourceRef | null;
  readonly action?: AutomationAction;
  readonly policy?: AutomationPolicyPatch;
}

export function computeWeightedTokens(
  tokens: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  },
  weights: AutomationBudgetWeights = DEFAULT_AUTOMATION_BUDGET_WEIGHTS,
): number {
  const input =
    typeof tokens.inputTokens === "number" && Number.isFinite(tokens.inputTokens)
      ? Math.max(0, tokens.inputTokens)
      : 0;
  const output =
    typeof tokens.outputTokens === "number" && Number.isFinite(tokens.outputTokens)
      ? Math.max(0, tokens.outputTokens)
      : 0;
  const cacheRead =
    typeof tokens.cacheReadTokens === "number" && Number.isFinite(tokens.cacheReadTokens)
      ? Math.max(0, tokens.cacheReadTokens)
      : 0;
  const cacheWrite =
    typeof tokens.cacheWriteTokens === "number" && Number.isFinite(tokens.cacheWriteTokens)
      ? Math.max(0, tokens.cacheWriteTokens)
      : 0;
  return Math.max(
    0,
    Math.round(
      input +
        output +
        cacheWrite * weights.cacheWrite +
        cacheRead * weights.cacheRead,
    ),
  );
}

const EMPTY_TOKEN_BREAKDOWN: AutomationTokenBreakdown = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

export interface AutomationBudgetItemSnapshot {
  readonly id: string;
  readonly name: string;
  readonly used: number;
  readonly breakdown: AutomationTokenBreakdown;
  readonly limit?: number;
  readonly warnRatio: number;
  readonly paused: boolean;
}

export interface AutomationBudgetSnapshot {
  readonly day: string;
  readonly weights: AutomationBudgetWeights;
  readonly global: {
    readonly used: number;
    readonly breakdown: AutomationTokenBreakdown;
    readonly limit?: number;
  };
  readonly automations: readonly AutomationBudgetItemSnapshot[];
}

export function isWithinActiveWindow(win: AutomationActiveWindow, nowMs: number): boolean {
  const dt = new Date(nowMs);
  if (win.weekdays && win.weekdays.length > 0) {
    if (!win.weekdays.includes(dt.getDay())) {
      return false;
    }
  }
  const parseHm = (s: string): number => {
    const [h, m] = s.split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const cur = dt.getHours() * 60 + dt.getMinutes();
  const from = parseHm(win.from);
  const to = parseHm(win.to);
  if (from <= to) {
    return cur >= from && cur < to;
  }
  // Overnight window (e.g. 22:00 - 06:00)
  return cur >= from || cur < to;
}

function startOfLocalDayMs(nowMs: number): number {
  const dt = new Date(nowMs);
  dt.setHours(0, 0, 0, 0);
  return dt.getTime();
}

function matchesEventFilter(payload: unknown, filter?: Readonly<Record<string, unknown>>): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (!payload || typeof payload !== "object") return false;
  const rec = payload as Record<string, unknown>;
  for (const [key, expected] of Object.entries(filter)) {
    const actual = resolveDotPath(rec, key);
    if (actual !== expected) return false;
  }
  return true;
}

export interface AutomationRunOptions {
  readonly trigger?: AutomationRunTrigger;
  readonly dryRun?: boolean;
  readonly wait?: boolean;
  readonly eventPayload?: unknown;
}

export interface AutomationServiceOptions {
  readonly clock?: AutomationClock;
  readonly configStore?: MiraConfigStore;
  readonly getDefaultCwd?: () => Promise<string | undefined>;
  readonly dispatchCommand?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Command catalog used to list command actions and their owning plugins. */
  readonly commandCatalog?: AutomationCommandCatalog;
}

/** Read-only view over the command registry needed by automations. */
export interface AutomationCommandCatalog {
  list(): readonly CommandMetadata[];
  /** Owning plugin id of a command (`core` for built-ins). */
  ownerOf(id: string): string | undefined;
}

interface ActiveRunTracker {
  run: AutomationRunRecord;
  automation: AutomationRecord;
  readonly sessionIds: Set<string>;
  readonly pendingSessions: Set<string>;
  readonly attributedSessionIds: Set<string>;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  runBudgetExceeded: boolean;
  timeoutHandle?: ReturnType<typeof setTimeout>;
  dispatching: boolean;
  settled: boolean;
  readonly completionPromise: Promise<AutomationRunRecord>;
  resolveCompletion: (run: AutomationRunRecord) => void;
}

export class AutomationService {
  private readonly kernel: Kernel;
  private readonly sessions: SessionService;
  private readonly clock: AutomationClock;
  private readonly configStore?: MiraConfigStore;
  private readonly getDefaultCwd?: () => Promise<string | undefined>;
  private readonly dispatchCommand?: (
    command: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  private readonly commandCatalog?: AutomationCommandCatalog;
  /**
   * Sessions started by each automation (prompt and command actions alike). Entries are pruned
   * lazily when a session no longer runs, so the count reflects live work, not run bookkeeping.
   */
  private readonly automationSessions = new Map<string, Set<string>>();
  private automationSessionsRebuilt = false;

  private readonly automations = new Map<string, AutomationRecord>();
  private readonly memoryRuns = new Map<string, AutomationRunRecord[]>();
  private readonly memorySeen = new Map<string, Map<string, AutomationSeenRecord>>();
  private readonly memoryTokenDays = new Map<string, AutomationDailyTokenUsage>();
  private readonly budgetWarnedKeys = new Set<string>();
  private readonly budgetExceededNotifiedKeys = new Set<string>();
  private lastTrackedBudgetDay = "";
  private usageQueue: Promise<void> = Promise.resolve();
  private readonly activeRuns = new Map<string, ActiveRunTracker>();
  private readonly activeRunsByAutomation = new Map<string, Set<string>>();
  private readonly sessionToRunId = new Map<string, string>();
  private readonly queuedTrigger = new Map<string, AutomationRunTrigger>();
  private readonly heap = new NextRunMinHeap();
  private readonly unsubs: Unsubscribe[] = [];
  private readonly eventUnsubs = new Map<string, Unsubscribe>();

  private wakeTimer?: ReturnType<typeof setTimeout>;
  private started = false;
  private startedAt = 0;
  private pausedAllCache: boolean | undefined;
  private readonly commandApprovals: CommandApprovalRequestStore;

  constructor(kernel: Kernel, sessions: SessionService, options: AutomationServiceOptions = {}) {
    this.kernel = kernel;
    this.sessions = sessions;
    this.clock = options.clock ?? defaultClock;
    this.commandApprovals = new CommandApprovalRequestStore({
      now: () => this.clock.now(),
      onChange: (view) => this.kernel.events.emit(AUTOMATION_COMMAND_APPROVAL_TOPIC, view),
    });
    this.configStore = options.configStore;
    this.getDefaultCwd = options.getDefaultCwd;
    this.dispatchCommand = options.dispatchCommand;
    this.commandCatalog = options.commandCatalog;

    registerBuiltinAutomationSources(this.kernel);
    this.subscribeSessionEvents();
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  private getAutomationStore(): AutomationStore | undefined {
    return this.getStore()?.automations;
  }

  private getConfigStore(): MiraConfigStore | undefined {
    return this.configStore ?? this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
  }

  private subscribeSessionEvents(): void {
    const checkSession = (sessionId: string | undefined) => {
      if (!sessionId) return;
      const runId = this.sessionToRunId.get(sessionId);
      if (!runId) return;
      const tracker = this.activeRuns.get(runId);
      if (!tracker || tracker.settled) return;
      void this.evaluateTrackedSession(tracker, sessionId);
    };

    this.unsubs.push(
      this.kernel.events.on(SESSION_ACTIVITY_CHANGED_TOPIC, (payload) => {
        const rec = payload as { sessionId?: string } | undefined;
        checkSession(rec?.sessionId);
      }),
    );
    this.unsubs.push(
      this.kernel.events.on(SESSION_OUTCOME_CHANGED_TOPIC, (payload) => {
        const rec = payload as { sessionId?: string } | undefined;
        checkSession(rec?.sessionId);
      }),
    );
    this.unsubs.push(
      this.kernel.events.on(SESSION_UPDATED_TOPIC, (payload) => {
        const rec = payload as SessionSummary | undefined;
        checkSession(rec?.id);
        // A session's reminders die with it (archive / delete).
        if (rec?.id && (rec.archived || rec.status === "disposed")) {
          void this.removeRemindersOwnedBy(rec.id);
        }
      }),
    );
    this.unsubs.push(
      this.kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
        const payload = raw as SessionRuntimeEventPayload | undefined;
        if (!payload || typeof payload.sessionId !== "string" || !payload.event) {
          return;
        }
        if (payload.event.type === "usage") {
          this.handleUsageEvent(payload.sessionId, payload.event.tokens);
        }
      }),
    );
    this.unsubs.push(
      this.kernel.events.on("config.updated", (raw) => {
        const rec = raw as { key?: string } | undefined;
        if (rec?.key === "automation.paused") {
          this.pausedAllCache = undefined;
        } else if (rec?.key === "automations.maxTokensPerDay") {
          void this.reconcileBudgetPauses(this.clock.now());
        }
      }),
    );
  }

  private isEnglishLocale(): boolean {
    return isEnglishUiLanguage(this.getConfigStore()?.read()?.language);
  }

  private getGlobalMaxTokensPerDay(): number | undefined {
    const raw = this.getConfigStore()?.read()?.automations?.maxTokensPerDay;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
      return Math.floor(raw);
    }
    return undefined;
  }

  private getBudgetWeights(): AutomationBudgetWeights {
    return resolveAutomationBudgetWeights(
      this.getConfigStore()?.read()?.automations?.budgetWeights,
    );
  }

  private pruneDailyMemorySets(day: string): void {
    if (this.lastTrackedBudgetDay === day) {
      return;
    }
    this.lastTrackedBudgetDay = day;
    const prefix = `${day}::`;
    for (const k of this.budgetWarnedKeys) {
      if (!k.startsWith(prefix)) this.budgetWarnedKeys.delete(k);
    }
    for (const k of this.budgetExceededNotifiedKeys) {
      if (!k.startsWith(prefix)) this.budgetExceededNotifiedKeys.delete(k);
    }
  }

  private async addDailyTokens(
    automationId: string,
    day: string,
    deltaTokens: number,
    breakdown?: Partial<AutomationTokenBreakdown>,
  ): Promise<number> {
    const delta = Math.max(0, Math.floor(deltaTokens));
    const inputDelta = Math.max(0, Math.floor(breakdown?.inputTokens ?? 0));
    const outputDelta = Math.max(0, Math.floor(breakdown?.outputTokens ?? 0));
    const cacheReadDelta = Math.max(0, Math.floor(breakdown?.cacheReadTokens ?? 0));
    const cacheWriteDelta = Math.max(0, Math.floor(breakdown?.cacheWriteTokens ?? 0));
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      return autoStore.addDailyTokens(automationId, day, delta, {
        inputTokens: inputDelta,
        outputTokens: outputDelta,
        cacheReadTokens: cacheReadDelta,
        cacheWriteTokens: cacheWriteDelta,
      });
    }
    const key = `${automationId}::${day}`;
    const prev = this.memoryTokenDays.get(key) ?? {
      tokens: 0,
      breakdown: { ...EMPTY_TOKEN_BREAKDOWN },
    };
    const next: AutomationDailyTokenUsage = {
      tokens: prev.tokens + delta,
      breakdown: {
        inputTokens: prev.breakdown.inputTokens + inputDelta,
        outputTokens: prev.breakdown.outputTokens + outputDelta,
        cacheReadTokens: prev.breakdown.cacheReadTokens + cacheReadDelta,
        cacheWriteTokens: prev.breakdown.cacheWriteTokens + cacheWriteDelta,
      },
    };
    if (
      delta > 0 ||
      inputDelta > 0 ||
      outputDelta > 0 ||
      cacheReadDelta > 0 ||
      cacheWriteDelta > 0
    ) {
      this.memoryTokenDays.set(key, next);
    }
    return this.memoryTokenDays.get(key)?.tokens ?? 0;
  }

  private async getDailyTokens(automationId: string, day: string): Promise<number> {
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      return autoStore.getDailyTokens(automationId, day);
    }
    return this.memoryTokenDays.get(`${automationId}::${day}`)?.tokens ?? 0;
  }

  private async getDailyTokenUsage(
    automationId: string,
    day: string,
  ): Promise<AutomationDailyTokenUsage> {
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      return autoStore.getDailyTokenUsage(automationId, day);
    }
    return (
      this.memoryTokenDays.get(`${automationId}::${day}`) ?? {
        tokens: 0,
        breakdown: { ...EMPTY_TOKEN_BREAKDOWN },
      }
    );
  }

  private async listDailyTokenUsage(
    day: string,
  ): Promise<Readonly<Record<string, AutomationDailyTokenUsage>>> {
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      return autoStore.listDailyTokenUsage(day);
    }
    const suffix = `::${day}`;
    const out: Record<string, AutomationDailyTokenUsage> = {};
    for (const [k, v] of this.memoryTokenDays) {
      if (k.endsWith(suffix)) {
        out[k.slice(0, k.length - suffix.length)] = v;
      }
    }
    return out;
  }

  private resolveRunIdForSession(sessionId: string): string | undefined {
    const direct = this.sessionToRunId.get(sessionId);
    if (direct) {
      return direct;
    }
    const agents = this.kernel.services.tryGet<AgentService>("agents");
    if (!agents) {
      return undefined;
    }
    const visited = new Set<string>([sessionId]);
    const chain: string[] = [sessionId];
    let cur = sessionId;
    while (true) {
      const rec = agents.getByChildSessionId(cur);
      const parentId = rec?.parentSessionId;
      if (!parentId || visited.has(parentId)) {
        return undefined;
      }
      const hitRunId = this.sessionToRunId.get(parentId);
      if (hitRunId) {
        const tracker = this.activeRuns.get(hitRunId);
        if (!tracker || tracker.settled) {
          return undefined;
        }
        for (const sid of chain) {
          this.sessionToRunId.set(sid, hitRunId);
          tracker.attributedSessionIds.add(sid);
        }
        return hitRunId;
      }
      visited.add(parentId);
      chain.push(parentId);
      cur = parentId;
    }
  }

  private async notifyBudgetAlert(options: {
    readonly title: string;
    readonly message: string;
    readonly channelId?: string;
  }): Promise<void> {
    this.kernel.events.emit("app.notice", {
      title: options.title,
      message: options.message,
      tone: "warning",
    });
    const notifications = this.kernel.services.tryGet<NotificationService>(
      NOTIFICATION_SERVICE_NAME,
    );
    if (notifications) {
      try {
        await notifications.notify({
          source: "automation",
          title: options.title,
          message: options.message,
          tone: "warning",
          level: "budget",
          ...(options.channelId ? { overrideChannels: [options.channelId] } : {}),
        });
      } catch {
        // Best-effort unified notification dispatch
      }
    } else if (options.channelId) {
      const channels = this.kernel.services.tryGet<ChannelService>("channels");
      if (channels) {
        try {
          await channels.send(options.channelId, {
            text: `[${options.title}] ${options.message}`,
            lane: "activity",
          });
        } catch {
          // Best-effort channel notification
        }
      }
    }
  }

  private handleUsageEvent(
    sessionId: string,
    tokens: {
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly cacheReadTokens?: number;
      readonly cacheWriteTokens?: number;
      readonly reasoningTokens?: number;
    },
  ): void {
    const runId = this.resolveRunIdForSession(sessionId);
    if (!runId) {
      return;
    }
    const tracker = this.activeRuns.get(runId);
    if (!tracker || tracker.settled) {
      return;
    }

    const inputDelta = Math.max(0, Math.floor(tokens.inputTokens ?? 0));
    const outputDelta = Math.max(0, Math.floor(tokens.outputTokens ?? 0));
    const cacheReadDelta = Math.max(0, Math.floor(tokens.cacheReadTokens ?? 0));
    const cacheWriteDelta = Math.max(0, Math.floor(tokens.cacheWriteTokens ?? 0));
    const weights = this.getBudgetWeights();
    // reasoningTokens is already included in outputTokens across runtimes; do not add it again.
    const billableDelta = computeWeightedTokens(
      {
        inputTokens: inputDelta,
        outputTokens: outputDelta,
        cacheReadTokens: cacheReadDelta,
        cacheWriteTokens: cacheWriteDelta,
      },
      weights,
    );
    if (
      billableDelta === 0 &&
      inputDelta === 0 &&
      outputDelta === 0 &&
      cacheReadDelta === 0 &&
      cacheWriteDelta === 0
    ) {
      return;
    }

    tracker.tokens += billableDelta;
    tracker.inputTokens += inputDelta;
    tracker.outputTokens += outputDelta;
    tracker.cacheReadTokens += cacheReadDelta;
    tracker.cacheWriteTokens += cacheWriteDelta;
    tracker.run = {
      ...tracker.run,
      tokens: tracker.tokens,
      ...(tracker.inputTokens > 0 ? { inputTokens: tracker.inputTokens } : {}),
      ...(tracker.outputTokens > 0 ? { outputTokens: tracker.outputTokens } : {}),
      ...(tracker.cacheReadTokens > 0
        ? { cacheReadTokens: tracker.cacheReadTokens }
        : {}),
      ...(tracker.cacheWriteTokens > 0
        ? { cacheWriteTokens: tracker.cacheWriteTokens }
        : {}),
    };

    const currentAuto =
      this.automations.get(tracker.automation.id) ?? tracker.automation;
    const maxPerRun = currentAuto.policy.maxTokensPerRun;
    const triggerRunBudgetAbort =
      !tracker.runBudgetExceeded &&
      maxPerRun !== undefined &&
      tracker.tokens >= maxPerRun;
    if (triggerRunBudgetAbort) {
      tracker.runBudgetExceeded = true;
    }

    const breakdownDelta: AutomationTokenBreakdown = {
      inputTokens: inputDelta,
      outputTokens: outputDelta,
      cacheReadTokens: cacheReadDelta,
      cacheWriteTokens: cacheWriteDelta,
    };

    this.usageQueue = this.usageQueue
      .then(async () => {
        if (
          billableDelta > 0 ||
          inputDelta > 0 ||
          outputDelta > 0 ||
          cacheReadDelta > 0 ||
          cacheWriteDelta > 0
        ) {
          const day = formatLocalDateYmd(this.clock.now());
          this.pruneDailyMemorySets(day);
          const latestAuto =
            this.automations.get(tracker.automation.id) ?? tracker.automation;
          const nextAuto = await this.addDailyTokens(
            latestAuto.id,
            day,
            billableDelta,
            breakdownDelta,
          );
          const nextGlobal = await this.addDailyTokens(
            GLOBAL_AUTOMATION_BUDGET_ID,
            day,
            billableDelta,
            breakdownDelta,
          );

          const autoLimit = latestAuto.policy.maxTokensPerDay;
          const warnRatio =
            latestAuto.policy.budgetWarnRatio ?? DEFAULT_BUDGET_WARN_RATIO;
          if (autoLimit !== undefined) {
            const prevAuto = Math.max(0, nextAuto - billableDelta);
            const warnKey = `${day}::${latestAuto.id}`;
            if (
              !this.budgetWarnedKeys.has(warnKey) &&
              prevAuto / autoLimit < warnRatio &&
              nextAuto / autoLimit >= warnRatio
            ) {
              this.budgetWarnedKeys.add(warnKey);
              const pct = Math.min(999, Math.round((nextAuto / autoLimit) * 100));
              const en = this.isEnglishLocale();
              await this.notifyBudgetAlert({
                title: en
                  ? `Automation "${latestAuto.name}" token budget warning`
                  : `自动化「${latestAuto.name}」今日用量预警`,
                message: en
                  ? `Used ${formatTokenCount(nextAuto)} / ${formatTokenCount(autoLimit)} tokens today (${pct}%), approaching the daily limit.`
                  : `今日已消耗 ${formatTokenCount(nextAuto)} / ${formatTokenCount(autoLimit)} tokens（${pct}%），接近每日上限。`,
                channelId: latestAuto.policy.notify.channel,
              });
            }
          }

          const globalLimit = this.getGlobalMaxTokensPerDay();
          if (globalLimit !== undefined) {
            const prevGlobal = Math.max(0, nextGlobal - billableDelta);
            const globalWarnKey = `${day}::${GLOBAL_AUTOMATION_BUDGET_ID}`;
            if (
              !this.budgetWarnedKeys.has(globalWarnKey) &&
              prevGlobal / globalLimit < DEFAULT_BUDGET_WARN_RATIO &&
              nextGlobal / globalLimit >= DEFAULT_BUDGET_WARN_RATIO
            ) {
              this.budgetWarnedKeys.add(globalWarnKey);
              const pct = Math.min(
                999,
                Math.round((nextGlobal / globalLimit) * 100),
              );
              const en = this.isEnglishLocale();
              await this.notifyBudgetAlert({
                title: en
                  ? "Global automation token budget warning"
                  : "自动化全局今日用量预警",
                message: en
                  ? `All automations used ${formatTokenCount(nextGlobal)} / ${formatTokenCount(globalLimit)} tokens today (${pct}%), approaching the global daily limit.`
                  : `所有自动化今日累计消耗 ${formatTokenCount(nextGlobal)} / ${formatTokenCount(globalLimit)} tokens（${pct}%），接近全局每日上限。`,
              });
            }
          }
        }

        if (!tracker.settled) {
          await this.persistRun(tracker.run);
        }

        if (triggerRunBudgetAbort && maxPerRun !== undefined) {
          await this.handleRunBudgetExceeded(tracker, maxPerRun);
        }
      })
      .catch(() => {
        // Prevent a single ledger error from breaking future usage accounting
      });
  }

  private async handleRunBudgetExceeded(
    tracker: ActiveRunTracker,
    limit: number,
  ): Promise<void> {
    if (tracker.settled) {
      return;
    }
    const rootSessionsToAbort = [...tracker.pendingSessions];
    const extraAttributedSessions = [...tracker.attributedSessionIds].filter(
      (sid) => !tracker.pendingSessions.has(sid),
    );

    for (const sid of rootSessionsToAbort) {
      try {
        await this.sessions.abort(sid, {
          cascade: true,
          interruptedBy: { kind: "automation" },
        });
      } catch {
        // Best-effort abort
      }
    }
    for (const childSid of extraAttributedSessions) {
      try {
        if (this.sessions.getSession(childSid)?.status === "running") {
          await this.sessions.abort(childSid, {
            cascade: false,
            interruptedBy: { kind: "automation" },
          });
        }
      } catch {
        // Best-effort child abort
      }
    }

    const unattended = this.kernel.services.tryGet<UnattendedService>("unattended");
    if (unattended) {
      const en = this.isEnglishLocale();
      for (const sid of rootSessionsToAbort) {
        if (unattended.isActiveForSession(sid)) {
          try {
            await unattended.logEntry({
              sessionId: sid,
              kind: "blocker",
              source: "system",
              point: en ? "Per-run token budget exceeded" : "超出单次运行 token 上限",
              summary: en
                ? `Automation "${tracker.automation.name}" exceeded per-run token limit (${formatTokenCount(tracker.tokens)} / ${formatTokenCount(limit)} tokens)`
                : `自动化「${tracker.automation.name}」超出单次运行 token 上限（${formatTokenCount(tracker.tokens)} / ${formatTokenCount(limit)} tokens）`,
            });
          } catch {
            // Best-effort unattended ledger recording
          }
          if (!unattended.isGlobalOn()) {
            await unattended.set({ scope: sid, on: false }).catch(() => {});
          }
        }
      }
    }

    const latestAuto =
      this.automations.get(tracker.automation.id) ?? tracker.automation;
    const en = this.isEnglishLocale();
    await this.notifyBudgetAlert({
      title: en
        ? `Automation "${latestAuto.name}" stopped (token limit)`
        : `自动化「${latestAuto.name}」超出单次用量上限`,
      message: en
        ? `Run used ${formatTokenCount(tracker.tokens)} tokens (limit ${formatTokenCount(limit)}); sessions were stopped.`
        : `本次运行已消耗 ${formatTokenCount(tracker.tokens)} tokens（单次上限 ${formatTokenCount(limit)}），会话已自动中断。`,
      channelId: latestAuto.policy.notify.channel,
    });

    await this.finalizeRun(tracker, "error", "budget_run_exceeded", {
      skipUsageDrain: true,
    });
  }

  private async evaluateDailyBudgetGate(
    auto: AutomationRecord,
    day: string,
  ): Promise<
    | { readonly exceeded: false }
    | {
        readonly exceeded: true;
        readonly scope: "automation" | "global";
        readonly used: number;
        readonly limit: number;
      }
  > {
    if (auto.policy.maxTokensPerDay !== undefined) {
      const used = await this.getDailyTokens(auto.id, day);
      if (used >= auto.policy.maxTokensPerDay) {
        return {
          exceeded: true,
          scope: "automation",
          used,
          limit: auto.policy.maxTokensPerDay,
        };
      }
    }
    const globalLimit = this.getGlobalMaxTokensPerDay();
    if (globalLimit !== undefined) {
      const globalUsed = await this.getDailyTokens(
        GLOBAL_AUTOMATION_BUDGET_ID,
        day,
      );
      if (globalUsed >= globalLimit) {
        return {
          exceeded: true,
          scope: "global",
          used: globalUsed,
          limit: globalLimit,
        };
      }
    }
    return { exceeded: false };
  }

  private async reconcileBudgetPauses(nowMs: number): Promise<void> {
    const day = formatLocalDateYmd(nowMs);
    this.pruneDailyMemorySets(day);
    for (const auto of [...this.automations.values()]) {
      if (auto.state.pausedReason !== "budget") {
        continue;
      }
      const gate = await this.evaluateDailyBudgetGate(auto, day);
      if (!gate.exceeded) {
        const updated: AutomationRecord = {
          ...auto,
          updatedAt: nowMs,
          state: {
            ...auto.state,
            pausedReason: undefined,
          },
        };
        delete (updated.state as { pausedReason?: string }).pausedReason;
        await this.persistAutomation(updated);
      }
    }
  }

  async getBudget(id?: string): Promise<AutomationBudgetSnapshot> {
    await this.usageQueue;
    const now = this.clock.now();
    const day = formatLocalDateYmd(now);
    const weights = this.getBudgetWeights();
    if (id !== undefined) {
      const target = this.automations.get(id);
      if (!target) {
        throw new AppError(
          "SESSION_NOT_FOUND",
          -32004,
          `Automation "${id}" not found`,
          { id },
        );
      }
      const [usage, globalUsage] = await Promise.all([
        this.getDailyTokenUsage(target.id, day),
        this.getDailyTokenUsage(GLOBAL_AUTOMATION_BUDGET_ID, day),
      ]);
      const globalLimit = this.getGlobalMaxTokensPerDay();
      return {
        day,
        weights,
        global: {
          used: globalUsage.tokens,
          breakdown: globalUsage.breakdown,
          ...(globalLimit !== undefined ? { limit: globalLimit } : {}),
        },
        automations: [
          {
            id: target.id,
            name: target.name,
            used: usage.tokens,
            breakdown: usage.breakdown,
            ...(target.policy.maxTokensPerDay !== undefined
              ? { limit: target.policy.maxTokensPerDay }
              : {}),
            warnRatio:
              target.policy.budgetWarnRatio ?? DEFAULT_BUDGET_WARN_RATIO,
            paused: target.state.pausedReason === "budget",
          },
        ],
      };
    }

    const byId = await this.listDailyTokenUsage(day);
    const globalLimit = this.getGlobalMaxTokensPerDay();
    const all = this.list();
    const globalUsage = byId[GLOBAL_AUTOMATION_BUDGET_ID] ?? {
      tokens: 0,
      breakdown: { ...EMPTY_TOKEN_BREAKDOWN },
    };
    return {
      day,
      weights,
      global: {
        used: globalUsage.tokens,
        breakdown: globalUsage.breakdown,
        ...(globalLimit !== undefined ? { limit: globalLimit } : {}),
      },
      automations: all.map((auto) => {
        const usage = byId[auto.id] ?? {
          tokens: 0,
          breakdown: { ...EMPTY_TOKEN_BREAKDOWN },
        };
        return {
          id: auto.id,
          name: auto.name,
          used: usage.tokens,
          breakdown: usage.breakdown,
          ...(auto.policy.maxTokensPerDay !== undefined
            ? { limit: auto.policy.maxTokensPerDay }
            : {}),
          warnRatio: auto.policy.budgetWarnRatio ?? DEFAULT_BUDGET_WARN_RATIO,
          paused: auto.state.pausedReason === "budget",
        };
      }),
    };
  }

  isPausedAll(): boolean {
    if (this.pausedAllCache !== undefined) {
      return this.pausedAllCache;
    }
    const cfg = this.getConfigStore()?.read();
    this.pausedAllCache = cfg?.automation?.paused === true;
    return this.pausedAllCache;
  }

  async setPausedAll(paused: boolean): Promise<{ readonly paused: boolean }> {
    this.pausedAllCache = paused;
    const store = this.getConfigStore();
    if (store) {
      store.update((prev) => ({
        ...prev,
        automation: {
          ...(prev.automation ?? {}),
          paused,
        },
      }));
    }
    this.kernel.events.emit(AUTOMATION_UPDATED_TOPIC, {
      pausedAll: paused,
    });
    return { paused };
  }

  async hydrateFromStore(): Promise<void> {
    const store = this.getStore();
    const autoStore = store?.automations;

    if (autoStore) {
      const saved = await autoStore.list();
      for (const rec of saved) {
        const migrated = migrateAutomationRecord(rec);
        if (migrated) {
          await autoStore.upsert(migrated);
        }
        this.automations.set(rec.id, migrated ?? rec);
      }
    }

    // Restore per-automation session tracking from session metadata after a restart.
    this.rebuildAutomationSessions();

    // Idempotent migration from legacy `schedule:*` KV entries
    if (store) {
      const legacyEntries: { key: string; value: LegacyScheduledTask }[] = [];
      if (typeof store.kv.listEntries === "function") {
        const entries =
          await store.kv.listEntries<LegacyScheduledTask>(SCHEDULE_KV_PREFIX);
        for (const e of entries) {
          legacyEntries.push(e);
        }
      } else {
        const legacyKeys = await store.kv.list(SCHEDULE_KV_PREFIX);
        for (const key of legacyKeys) {
          const legacy = await store.kv.get<LegacyScheduledTask>(key);
          if (legacy) legacyEntries.push({ key, value: legacy });
        }
      }
      for (const { key, value: legacy } of legacyEntries) {
        if (!legacy || typeof legacy.id !== "string") {
          continue;
        }
        if (!this.automations.has(legacy.id)) {
          const migrated = this.convertLegacySchedule(legacy);
          this.automations.set(migrated.id, migrated);
          if (autoStore) {
            await autoStore.upsert(migrated);
          }
        }
        await store.kv.delete(key);
      }
    }

    await this.reconcilePersistedRunningRuns();
    // Owner archived or deleted while Core was down: its reminders are gone too.
    for (const auto of [...this.automations.values()]) {
      const owner = auto.metadata?.ownerSessionId;
      if (!owner) continue;
      const session = this.sessions.getSession(owner);
      if (!session || session.archived) {
        await this.remove(auto.id);
      }
    }
    await this.backfillCompletedOnceAutomations();
    await this.pruneCompletedOnce({
      now: this.clock.now(),
      maxAgeMs: COMPLETED_ONCE_RETENTION_MS,
    });

    this.rebuildHeap();
    this.syncAllEventSubscriptions();
    if (this.started) {
      this.scheduleNextWake();
    }
    // Sessions may already be listed without their reminders: refresh the owners.
    for (const auto of this.automations.values()) {
      if (auto.metadata?.ownerSessionId) {
        this.kernel.events.emit(AUTOMATION_UPDATED_TOPIC, auto);
      }
    }
  }

  /**
   * Re-attach or finalize any persisted `running` runs loaded from SQLite on
   * startup so a Core restart never leaves zombie `running` runs behind.
   */
  private async reconcilePersistedRunningRuns(): Promise<void> {
    const autoStore = this.getAutomationStore();
    if (!autoStore) return;
    for (const auto of this.automations.values()) {
      const runs = await autoStore.listRuns(auto.id, { limit: 20 });
      for (const run of runs) {
        if (run.status === "running") {
          await this.reconcileRunningRecord(run, /* deferMissingSessions */ true);
        }
      }
    }
  }

  /**
   * Ensures a `status === "running"` run is either actively tracked in memory
   * or finalized if all of its sessions have already completed.
   *
   * When `deferMissingSessions` is true (during initial hydration, while
   * SessionService may still be loading sessions from SQLite), sessions not
   * yet present in `sessions.getSession()` remain pending on the re-attached
   * tracker instead of being immediately treated as deleted.
   */
  private async reconcileRunningRecord(
    run: AutomationRunRecord,
    deferMissingSessions = false,
  ): Promise<AutomationRunRecord> {
    if (run.status !== "running") {
      return run;
    }

    let tracker = this.activeRuns.get(run.id);
    if (tracker) {
      for (const sid of [...tracker.pendingSessions]) {
        if (deferMissingSessions && !this.sessions.getSession(sid)) {
          continue;
        }
        await this.evaluateTrackedSession(tracker, sid);
      }
      return tracker.run;
    }

    const auto = this.automations.get(run.automationId);
    if (!auto || run.sessionIds.length === 0) {
      const finishedAt = this.clock.now();
      const cancelled: AutomationRunRecord = {
        ...run,
        status: "cancelled",
        finishedAt,
        error: "Interrupted by Core restart",
      };
      await this.persistRun(cancelled);
      this.kernel.events.emit(AUTOMATION_RUN_FINISHED_TOPIC, cancelled);
      if (auto) {
        this.kernel.events.emit(AUTOMATION_UPDATED_TOPIC, auto);
      }
      return cancelled;
    }

    let resolveCompletion!: (finalRun: AutomationRunRecord) => void;
    const completionPromise = new Promise<AutomationRunRecord>((resolve) => {
      resolveCompletion = resolve;
    });
    tracker = {
      run,
      automation: auto,
      sessionIds: new Set(run.sessionIds),
      pendingSessions: new Set(run.sessionIds),
      attributedSessionIds: new Set(run.sessionIds),
      tokens: run.tokens ?? 0,
      inputTokens: run.inputTokens ?? 0,
      outputTokens: run.outputTokens ?? 0,
      cacheReadTokens: run.cacheReadTokens ?? 0,
      cacheWriteTokens: run.cacheWriteTokens ?? 0,
      runBudgetExceeded: false,
      dispatching: false,
      settled: false,
      completionPromise,
      resolveCompletion,
    };
    this.activeRuns.set(run.id, tracker);
    let set = this.activeRunsByAutomation.get(auto.id);
    if (!set) {
      set = new Set();
      this.activeRunsByAutomation.set(auto.id, set);
    }
    set.add(run.id);
    for (const sid of run.sessionIds) {
      this.sessionToRunId.set(sid, run.id);
    }

    for (const sid of [...tracker.pendingSessions]) {
      if (deferMissingSessions && !this.sessions.getSession(sid)) {
        continue;
      }
      await this.evaluateTrackedSession(tracker, sid);
    }

    if (!tracker.settled) {
      const timeoutMs = auto.policy.runTimeoutMinutes * 60_000;
      const remainingMs = run.startedAt + timeoutMs - this.clock.now();
      if (remainingMs <= 0) {
        await this.handleRunTimeout(tracker);
      } else {
        tracker.timeoutHandle = this.clock.setTimeout(() => {
          void this.handleRunTimeout(tracker);
        }, remainingMs);
      }
    }

    return tracker.run;
  }

  private convertLegacySchedule(legacy: LegacyScheduledTask): AutomationRecord {
    const now = this.clock.now();
    const cwd = legacy.cwd.trim();
    const canonicalRoot = resolveCanonicalProjectRoot(cwd);
    const projectId = computeProjectStorageId(canonicalRoot);
    const everySeconds = Math.max(MIN_INTERVAL_SECONDS, Math.floor(legacy.intervalSeconds || 3600));
    const modelStr = legacy.model?.id
      ? legacy.model.provider
        ? `${legacy.model.provider}/${legacy.model.id}`
        : legacy.model.id
      : undefined;

    const trigger: AutomationTrigger = { kind: "interval", everySeconds };
    const nextRunAt = legacy.enabled
      ? (legacy.nextRunAt ?? computeNextRunAt(trigger, now))
      : undefined;

    return {
      id: legacy.id,
      name: legacy.name.trim(),
      scope: { kind: "project", projectId, cwd },
      enabled: legacy.enabled,
      trigger,
      action: {
        kind: "prompt",
        prompt: legacy.prompt.trim(),
        session: "new",
        ...(modelStr ? { model: modelStr } : {}),
      },
      policy: DEFAULT_AUTOMATION_POLICY,
      createdAt: legacy.createdAt || now,
      updatedAt: now,
      state: {
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        consecutiveFailures: 0,
        baselineDone: true,
      },
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.startedAt = this.clock.now();
    this.rebuildHeap();
    this.scheduleNextWake();
  }

  dispose(): void {
    this.started = false;
    if (this.wakeTimer !== undefined) {
      this.clock.clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
    }
    for (const tracker of this.activeRuns.values()) {
      if (tracker.timeoutHandle !== undefined) {
        this.clock.clearTimeout(tracker.timeoutHandle);
        tracker.timeoutHandle = undefined;
      }
    }
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
    for (const unsub of this.eventUnsubs.values()) {
      unsub();
    }
    this.eventUnsubs.clear();
  }

  private syncEventSubscription(auto: AutomationRecord): void {
    const prev = this.eventUnsubs.get(auto.id);
    if (prev) {
      prev();
      this.eventUnsubs.delete(auto.id);
    }
    if (
      !auto.enabled ||
      auto.trigger.kind !== "event" ||
      auto.trigger.topic.startsWith("automation.")
    ) {
      return;
    }
    const { topic, filter } = auto.trigger;
    const unsub = this.kernel.events.on(topic, (payload) => {
      if (!matchesEventFilter(payload, filter)) return;
      const latestAuto = this.automations.get(auto.id) ?? auto;
      if (
        latestAuto.action.kind === "command" &&
        latestAuto.action.command === "secretary.wake" &&
        this.isSecretaryDisabled()
      ) {
        return;
      }
      void this.triggerRun(auto.id, {
        trigger: "event",
        eventPayload: payload,
      });
    });
    this.eventUnsubs.set(auto.id, unsub);
  }

  private syncAllEventSubscriptions(): void {
    for (const unsub of this.eventUnsubs.values()) {
      unsub();
    }
    this.eventUnsubs.clear();
    for (const auto of this.automations.values()) {
      this.syncEventSubscription(auto);
    }
  }

  private rebuildHeap(): void {
    this.heap.clear();
    for (const auto of this.automations.values()) {
      if (auto.enabled && auto.state.nextRunAt !== undefined) {
        this.heap.push({ id: auto.id, nextRunAt: auto.state.nextRunAt });
      }
    }
  }

  private scheduleNextWake(): void {
    if (!this.started) return;
    if (this.wakeTimer !== undefined) {
      this.clock.clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
    }

    // Drop stale heap entries
    while (this.heap.size > 0) {
      const top = this.heap.peek()!;
      const auto = this.automations.get(top.id);
      if (
        !auto ||
        !auto.enabled ||
        auto.state.nextRunAt === undefined ||
        auto.state.nextRunAt !== top.nextRunAt
      ) {
        this.heap.pop();
        continue;
      }
      break;
    }

    const top = this.heap.peek();
    const hasBudgetPaused = Array.from(this.automations.values()).some(
      (a) => a.state.pausedReason === "budget",
    );
    let earliestCompletedExpiry: number | undefined;
    for (const auto of this.automations.values()) {
      if (isCompletedOnceAutomation(auto)) {
        const expiry = auto.state.completedAt! + COMPLETED_ONCE_RETENTION_MS;
        if (earliestCompletedExpiry === undefined || expiry < earliestCompletedExpiry) {
          earliestCompletedExpiry = expiry;
        }
      }
    }
    if (!top && !hasBudgetPaused && earliestCompletedExpiry === undefined) {
      return;
    }

    const now = this.clock.now();
    // While draining for an upgrade, due runs stay in the heap; poll slowly instead of spinning.
    let targetWakeAt: number | undefined;
    if (top && !this.sessions.isDraining()) {
      targetWakeAt = top.nextRunAt;
    }
    if (earliestCompletedExpiry !== undefined && !this.sessions.isDraining()) {
      targetWakeAt =
        targetWakeAt === undefined
          ? earliestCompletedExpiry
          : Math.min(targetWakeAt, earliestCompletedExpiry);
    }
    const delay =
      targetWakeAt !== undefined
        ? Math.min(MAX_SLEEP_MS, Math.max(0, targetWakeAt - now))
        : MAX_SLEEP_MS;
    this.wakeTimer = this.clock.setTimeout(() => {
      this.wakeTimer = undefined;
      void this.tick(this.clock.now()).finally(() => {
        this.scheduleNextWake();
      });
    }, delay);
    if (this.wakeTimer && typeof (this.wakeTimer as { unref?: () => void }).unref === "function") {
      (this.wakeTimer as { unref: () => void }).unref();
    }
  }

  async tick(now = this.clock.now()): Promise<void> {
    // Upgrade drain: leave due runs untouched; the new Core catches them up.
    if (this.sessions.isDraining()) return;
    await this.reconcileBudgetPauses(now);
    await this.pruneCompletedOnce({ now, maxAgeMs: COMPLETED_ONCE_RETENTION_MS });
    const due: AutomationRecord[] = [];
    const seenDue = new Set<string>();
    while (this.heap.size > 0) {
      const top = this.heap.peek()!;
      const auto = this.automations.get(top.id);
      if (
        !auto ||
        !auto.enabled ||
        auto.state.nextRunAt === undefined ||
        auto.state.nextRunAt !== top.nextRunAt
      ) {
        this.heap.pop();
        continue;
      }
      if (top.nextRunAt > now) {
        break;
      }
      this.heap.pop();
      if (seenDue.has(auto.id)) {
        continue;
      }
      seenDue.add(auto.id);
      due.push(auto);
    }

    for (const auto of due) {
      const scheduledAt = auto.state.nextRunAt!;
      const isMissed = scheduledAt < this.startedAt || now - scheduledAt > CATCHUP_THRESHOLD_MS;

      // Advance nextRunAt (or disable for once)
      let updated: AutomationRecord;
      if (auto.trigger.kind === "once") {
        updated = {
          ...auto,
          enabled: false,
          updatedAt: now,
          state: {
            ...auto.state,
            nextRunAt: undefined,
          },
        };
      } else {
        const nextRunAt = computeNextRunAt(auto.trigger, now, auto.policy.jitterSeconds);
        updated = {
          ...auto,
          updatedAt: now,
          state: {
            ...auto.state,
            ...(nextRunAt !== undefined ? { nextRunAt } : { nextRunAt: undefined }),
          },
        };
      }
      await this.persistAutomation(updated);

      if (isMissed && auto.policy.catchUp === "skip") {
        continue;
      }

      if (
        updated.action.kind === "command" &&
        updated.action.command === "secretary.wake" &&
        this.isSecretaryDisabled()
      ) {
        continue;
      }

      const runTrigger: AutomationRunTrigger = isMissed ? "catchup" : "schedule";
      void this.triggerRun(updated.id, { trigger: runTrigger });
    }
  }

  private isSecretaryDisabled(): boolean {
    const secretary = this.kernel.services.tryGet<{ isEnabled?: () => boolean }>("secretary");
    return Boolean(secretary && typeof secretary.isEnabled === "function" && !secretary.isEnabled());
  }

  private async persistAutomation(record: AutomationRecord): Promise<void> {
    this.automations.set(record.id, record);
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      await autoStore.upsert(record);
    }
    if (record.enabled && record.state.nextRunAt !== undefined) {
      this.heap.push({ id: record.id, nextRunAt: record.state.nextRunAt });
    }
    this.syncEventSubscription(record);
    this.scheduleNextWake();
    this.kernel.events.emit(AUTOMATION_UPDATED_TOPIC, record);
    this.kernel.events.emit(LEGACY_SCHEDULE_UPDATED_TOPIC, this.toLegacySchedule(record));
  }

  private async persistRun(run: AutomationRunRecord): Promise<void> {
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      await autoStore.upsertRun(run);
      await autoStore.pruneRuns(run.automationId, MAX_RUNS_PER_AUTOMATION);
      return;
    }
    const list = this.memoryRuns.get(run.automationId) ?? [];
    const idx = list.findIndex((r) => r.id === run.id);
    if (idx >= 0) {
      list[idx] = run;
    } else {
      list.unshift(run);
      if (list.length > MAX_RUNS_PER_AUTOMATION) {
        list.length = MAX_RUNS_PER_AUTOMATION;
      }
    }
    this.memoryRuns.set(run.automationId, list);
  }

  list(query?: AutomationQuery & { readonly cwd?: string }): readonly AutomationRecord[] {
    let projectId = query?.projectId;
    if (!projectId && query?.cwd) {
      projectId = computeProjectStorageId(resolveCanonicalProjectRoot(query.cwd));
    }
    return Array.from(this.automations.values())
      .filter((a) => {
        if (projectId !== undefined) {
          if (a.scope.kind !== "project" || a.scope.projectId !== projectId) {
            return false;
          }
        }
        if (query?.enabled !== undefined && a.enabled !== query.enabled) {
          return false;
        }
        if (query?.includeCompleted === false && isCompletedOnceAutomation(a)) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (a.enabled !== b.enabled) {
          return a.enabled ? -1 : 1;
        }
        return a.createdAt - b.createdAt;
      });
  }

  get(id: string): AutomationRecord | undefined {
    return this.automations.get(id);
  }

  /** Reminders (`remind_me`) owned by `sessionId`, soonest first. */
  listReminders(sessionId: string): readonly AutomationRecord[] {
    return Array.from(this.automations.values())
      .filter((a) => a.metadata?.ownerSessionId === sessionId)
      .sort(
        (a, b) =>
          (a.state.nextRunAt ?? Number.POSITIVE_INFINITY) -
          (b.state.nextRunAt ?? Number.POSITIVE_INFINITY),
      );
  }

  /** True while the session owns a reminder that has yet to fire: it is waiting, not stalled. */
  hasPendingReminder(sessionId: string): boolean {
    for (const a of this.automations.values()) {
      if (
        a.metadata?.ownerSessionId === sessionId &&
        a.enabled &&
        a.state.nextRunAt !== undefined
      ) {
        return true;
      }
    }
    return false;
  }

  /** Reminders of any session due within `[from, to)` (morning briefing). */
  listDueReminders(range: { readonly from: number; readonly to: number }): readonly AutomationRecord[] {
    return Array.from(this.automations.values())
      .filter(
        (a) =>
          a.metadata?.ownerSessionId !== undefined &&
          a.enabled &&
          a.state.nextRunAt !== undefined &&
          a.state.nextRunAt >= range.from &&
          a.state.nextRunAt < range.to,
      )
      .sort((a, b) => a.state.nextRunAt! - b.state.nextRunAt!);
  }

  /**
   * `remind_me`: a prompt automation delivered back into `sessionId`.
   * Exactly one of `at` (ISO date or epoch ms), `after` (duration like `30m`) or `cron`.
   */
  async createReminder(input: CreateReminderInput): Promise<AutomationRecord> {
    const sessionId = input.sessionId.trim();
    const session = this.sessions.getSession(sessionId);
    if (!session || session.status === "disposed" || session.archived) {
      throw new AppError("SESSION_NOT_FOUND", -32004, `Session "${sessionId}" not found or archived`, {
        sessionId,
      });
    }
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new AppError("REMINDER_INVALID", -32010, "Reminder prompt is required");
    }
    const given = [input.at, input.after, input.cron].filter(
      (v) => v !== undefined && String(v).trim().length > 0,
    );
    if (given.length !== 1) {
      throw new AppError(
        "REMINDER_INVALID",
        -32010,
        'Specify exactly one of "at", "after" or "cron"',
      );
    }
    const now = this.clock.now();
    let trigger: AutomationTrigger;
    if (input.cron !== undefined && input.cron.trim()) {
      const tz = input.timezone?.trim();
      trigger = { kind: "cron", expr: input.cron.trim(), ...(tz ? { timezone: tz } : {}) };
    } else if (input.after !== undefined && String(input.after).trim()) {
      let seconds: number;
      try {
        seconds = parseDurationToSeconds(input.after);
      } catch (err) {
        throw new AppError("REMINDER_INVALID", -32010, err instanceof Error ? err.message : String(err));
      }
      trigger = { kind: "once", at: now + seconds * 1000 };
    } else {
      const raw = input.at!;
      const at = typeof raw === "number" ? raw : /^\d+$/.test(raw.trim()) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(at)) {
        throw new AppError("REMINDER_INVALID", -32010, `Invalid "at" time: ${String(raw)}`);
      }
      if (at < now - CATCHUP_THRESHOLD_MS) {
        throw new AppError("REMINDER_INVALID", -32010, `"at" is in the past: ${new Date(at).toISOString()}`);
      }
      trigger = { kind: "once", at };
    }
    try {
      validateAutomationTrigger(trigger);
    } catch (err) {
      throw new AppError("REMINDER_INVALID", -32010, err instanceof Error ? err.message : String(err));
    }
    const label = input.label?.trim() || prompt.split(/\r?\n/)[0]!.slice(0, 60);
    return this.create({
      name: label,
      cwd: session.cwd,
      trigger,
      action: { kind: "prompt", prompt, session: { reuse: sessionId } },
      policy: { catchUp: "once", overlap: "queue", jitterSeconds: 0 },
      metadata: { ownerSessionId: sessionId },
    });
  }

  /** Cancels one reminder; refuses ids that are not reminders of `sessionId`. */
  async cancelReminder(sessionId: string, id: string): Promise<boolean> {
    const auto = this.automations.get(id);
    if (!auto || auto.metadata?.ownerSessionId !== sessionId) return false;
    return this.remove(id);
  }

  private async removeRemindersOwnedBy(sessionId: string): Promise<void> {
    for (const auto of this.listReminders(sessionId)) {
      await this.remove(auto.id);
    }
  }

  /** Idempotently marks legacy succeeded one-shot automations as completed on startup. */
  private async backfillCompletedOnceAutomations(): Promise<void> {
    const autoStore = this.getAutomationStore();
    for (const auto of [...this.automations.values()]) {
      if (
        auto.metadata?.ownerSessionId ||
        auto.trigger.kind !== "once" ||
        auto.enabled ||
        auto.state.completedAt !== undefined ||
        !auto.state.lastRunId ||
        (this.activeRunsByAutomation.get(auto.id)?.size ?? 0) > 0
      ) {
        continue;
      }
      const lastRun = autoStore
        ? await autoStore.getRun(auto.state.lastRunId)
        : (this.memoryRuns.get(auto.id) ?? []).find((r) => r.id === auto.state.lastRunId);
      if (!lastRun || lastRun.status !== "ok") {
        continue;
      }
      const completedAt = lastRun.finishedAt ?? auto.updatedAt;
      const updated: AutomationRecord = {
        ...auto,
        state: {
          ...auto.state,
          completedAt,
        },
      };
      this.automations.set(updated.id, updated);
      if (autoStore) {
        await autoStore.upsert(updated);
      }
    }
  }

  /** Removes completed one-shot automations older than `maxAgeMs` (default 0 = all completed). */
  async pruneCompletedOnce(options?: {
    readonly now?: number;
    readonly maxAgeMs?: number;
    readonly projectId?: string;
    readonly cwd?: string;
    readonly scope?: "global" | "project";
  }): Promise<{ readonly count: number; readonly removedIds: readonly string[] }> {
    const now = options?.now ?? this.clock.now();
    const maxAgeMs =
      typeof options?.maxAgeMs === "number" && Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0
        ? options.maxAgeMs
        : 0;
    let projectId = options?.projectId;
    if (!projectId && options?.cwd) {
      projectId = computeProjectStorageId(resolveCanonicalProjectRoot(options.cwd));
    }
    const candidates: string[] = [];
    for (const auto of this.automations.values()) {
      if (!isCompletedOnceAutomation(auto)) continue;
      if ((this.activeRunsByAutomation.get(auto.id)?.size ?? 0) > 0) continue;
      if (options?.scope === "global" && auto.scope.kind !== "global") continue;
      if (options?.scope === "project" && auto.scope.kind !== "project") continue;
      if (projectId !== undefined) {
        if (auto.scope.kind !== "project" || auto.scope.projectId !== projectId) continue;
      }
      if (now - auto.state.completedAt! < maxAgeMs) continue;
      candidates.push(auto.id);
    }
    const removedIds: string[] = [];
    for (const id of candidates) {
      if (await this.remove(id)) {
        removedIds.push(id);
      }
    }
    return { count: removedIds.length, removedIds };
  }

  /** A fired one-shot reminder has nothing left to do: delete it instead of keeping a disabled automation. */
  private async retireFiredReminder(automationId: string): Promise<void> {
    const latest = this.automations.get(automationId);
    if (
      latest?.metadata?.ownerSessionId &&
      latest.trigger.kind === "once" &&
      !latest.enabled
    ) {
      await this.remove(latest.id);
    }
  }

  private isRepoBoundSource(source?: AutomationSourceRef): boolean {
    if (!source?.id) return false;
    const contributed = this.kernel.contributions.getAll<AutomationSourceDescriptor>(
      AUTOMATION_SOURCE_EXTENSION_POINT,
    );
    const descriptor = contributed.find((s) => s.id === source.id);
    // Only the source descriptor decides repo binding; unregistered sources are not repo-bound.
    return descriptor?.scope === "project";
  }

  getCwdMismatchWarning(
    auto: Pick<AutomationRecord, "scope" | "action" | "source">,
  ): AutomationCwdMismatchWarning | undefined {
    if (auto.scope.kind !== "project") return undefined;
    if (!this.isRepoBoundSource(auto.source)) return undefined;
    const actionCwd = extractCommandActionCwd(auto.action);
    if (!actionCwd) return undefined;
    const scopeRoot = resolveCanonicalProjectRoot(auto.scope.cwd);
    const actionRoot = resolveCanonicalProjectRoot(actionCwd);
    if (scopeRoot === actionRoot) return undefined;
    return {
      code: "automation.cwd_mismatch",
      message: `Command action cwd (${actionCwd}) differs from project scope cwd (${auto.scope.cwd}) for repo-bound source "${auto.source?.id}"`,
      scopeCwd: auto.scope.cwd,
      actionCwd,
    };
  }

  /** A reused session already has its team settings, so launch options could only be ignored. */
  private assertLaunchOptionsApply(action: AutomationAction): void {
    if (action.kind === "prompt" && action.launch && action.session !== "new") {
      throw new AppError(
        "INVALID_PARAMS",
        -32602,
        "Launch options (teamMode, rigor, shape) only apply to a new session, not to a reused one",
      );
    }
  }

  private assertValidCommandCwd(
    scope: AutomationScope,
    action: AutomationAction,
    source?: AutomationSourceRef,
  ): void {
    const mismatch = this.getCwdMismatchWarning({ scope, action, source });
    if (mismatch) {
      throw new AppError("AUTOMATION_CWD_MISMATCH", -32010, mismatch.message, {
        code: mismatch.code,
        scopeCwd: mismatch.scopeCwd,
        actionCwd: mismatch.actionCwd,
      });
    }
  }

  listSources(): readonly AutomationSourceDescriptorView[] {
    const entries = this.kernel.contributions.getEntries<AutomationSourceDescriptor>(
      AUTOMATION_SOURCE_EXTENSION_POINT,
    );
    return entries.map(({ owner, item: s }) => {
      let jsonSchema: unknown = s.configSchema;
      if (
        s.configSchema &&
        typeof s.configSchema === "object" &&
        "_zod" in (s.configSchema as Record<string, unknown>)
      ) {
        try {
          jsonSchema = exportSettingsJsonSchema(
            s.configSchema as Parameters<typeof exportSettingsJsonSchema>[0],
          );
        } catch {
          jsonSchema = undefined;
        }
      }
      return {
        id: s.id,
        title: s.title,
        description: s.description,
        scope: s.scope,
        configSchema: jsonSchema,
        ...(s.unavailableReason ? { unavailableReason: s.unavailableReason } : {}),
        pluginId: owner,
      };
    });
  }

  /** Plugin that contributed a source (`core` for built-ins); undefined when not registered. */
  getSourcePluginId(sourceId: string | undefined): string | undefined {
    if (!sourceId) return undefined;
    const entries = this.kernel.contributions.getEntries<AutomationSourceDescriptor>(
      AUTOMATION_SOURCE_EXTENSION_POINT,
    );
    return entries.find((e) => e.item.id === sourceId)?.owner;
  }

  /** Why a source cannot run on this system; undefined when it can or is not registered. */
  getSourceUnavailableReason(sourceId: string | undefined): string | undefined {
    if (!sourceId) return undefined;
    return this.kernel.contributions
      .getAll<AutomationSourceContribution>(AUTOMATION_SOURCE_CONTRIBUTION_POINT)
      .find((s) => s.id === sourceId)?.unavailableReason;
  }

  assertSourceAvailable(sourceId: string | undefined): void {
    const reason = this.getSourceUnavailableReason(sourceId);
    if (reason) {
      throw new AppError("AUTOMATION_SOURCE_UNAVAILABLE", -32010, sourceUnavailableMessage(reason), {
        sourceId,
      });
    }
  }

  /** Plugin that provides an automation's action (`core` for built-in prompt/notify). */
  getActionPluginId(action: AutomationAction): string | undefined {
    if (action.kind !== "command") return "core";
    return this.commandCatalog?.ownerOf(action.command);
  }

  /**
   * Actions an automation can run: the built-in prompt/notify actions plus every command that
   * declares `automationAction`, each tagged with the plugin that provides it.
   */
  listActions(): readonly AutomationActionDescriptorView[] {
    const builtins: AutomationActionDescriptorView[] = [
      {
        kind: "prompt",
        id: "prompt",
        description: "Start a session with a prompt",
        pluginId: "core",
      },
      {
        kind: "notify",
        id: "notify",
        description: "Send a notification",
        pluginId: "core",
      },
    ];
    const commands = (this.commandCatalog?.list() ?? [])
      .filter((c) => c.automationAction === true)
      .map(
        (c): AutomationActionDescriptorView => ({
          kind: "command",
          id: c.id,
          description: c.description,
          pluginId: this.commandCatalog?.ownerOf(c.id) ?? "core",
          inputSchema: c.inputSchema,
        }),
      );
    return [...builtins, ...commands];
  }

  requestCommandApproval(
    rawConfig: Record<string, unknown>,
    cwd?: string,
  ): CommandApprovalRequestDetail {
    this.assertSourceAvailable(COMMAND_AUTOMATION_SOURCE_ID);
    return this.commandApprovals.request(rawConfig, cwd);
  }

  confirmCommandApproval(approvalRequestId: string): CommandApprovalRequestView {
    return this.commandApprovals.confirm(approvalRequestId);
  }

  getCommandApproval(approvalRequestId: string): CommandApprovalRequestView | undefined {
    return this.commandApprovals.get(approvalRequestId);
  }

  consumeCommandApproval(
    approvalRequestId: unknown,
    rawConfig: Record<string, unknown>,
    cwd?: string,
  ): void {
    this.commandApprovals.consume(approvalRequestId, rawConfig, cwd);
  }

  private normalizeSourceForSave(
    source: AutomationSourceRef | undefined,
    scope: AutomationScope,
  ): AutomationSourceRef | undefined {
    if (!source || source.id !== COMMAND_AUTOMATION_SOURCE_ID) return source;
    const scopeCwd = scope.kind === "project" ? scope.cwd : undefined;
    const locked = prepareCommandSourceConfig(source.config ?? {}, scopeCwd);
    return {
      id: source.id,
      config: locked,
    };
  }

  async create(input: CreateAutomationInput): Promise<AutomationRecord> {
    const name = input.name.trim();
    if (!name) {
      throw new Error("Automation name is required");
    }
    validateAutomationTrigger(input.trigger);
    this.assertSourceAvailable(input.source?.id);

    const now = this.clock.now();
    const enabled = input.enabled !== false;
    const policy = normalizeAutomationPolicy(input.policy);

    let scope: AutomationScope = input.scope ?? { kind: "global" };
    if (!input.scope && input.cwd && input.cwd.trim().length > 0) {
      const cwd = input.cwd.trim();
      const canonicalRoot = resolveCanonicalProjectRoot(cwd);
      scope = {
        kind: "project",
        projectId: computeProjectStorageId(canonicalRoot),
        cwd,
      };
    }

    this.assertValidCommandCwd(scope, input.action, input.source);
    this.assertLaunchOptionsApply(input.action);
    const normalizedSource = this.normalizeSourceForSave(input.source, scope);

    const nextRunAt = enabled
      ? computeNextRunAt(input.trigger, now, policy.jitterSeconds)
      : undefined;

    const record: AutomationRecord = {
      id: `auto_${crypto.randomUUID().slice(0, 8)}`,
      name,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      scope,
      enabled,
      trigger: input.trigger,
      ...(normalizedSource ? { source: normalizedSource } : {}),
      action: input.action,
      policy,
      createdAt: now,
      updatedAt: now,
      state: {
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        consecutiveFailures: 0,
        baselineDone: !input.source,
      },
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };

    await this.persistAutomation(record);
    return record;
  }

  async update(id: string, patch: UpdateAutomationPatch): Promise<AutomationRecord> {
    const existing = this.automations.get(id);
    if (!existing) {
      throw new Error(`Automation "${id}" not found`);
    }
    const now = this.clock.now();
    const trigger = patch.trigger ?? existing.trigger;
    if (patch.trigger) {
      validateAutomationTrigger(trigger);
    }
    const enabled = patch.enabled ?? existing.enabled;
    const policy = patch.policy
      ? normalizeAutomationPolicy({ ...existing.policy, ...patch.policy })
      : existing.policy;

    const triggerChanged = patch.trigger !== undefined;
    const enablingNow = !existing.enabled && enabled;
    let nextRunAt = existing.state.nextRunAt;
    if (!enabled) {
      nextRunAt = undefined;
    } else if (triggerChanged || enablingNow || nextRunAt === undefined) {
      nextRunAt = computeNextRunAt(trigger, now, policy.jitterSeconds);
    }

    const nextSource =
      patch.source === null
        ? undefined
        : patch.source !== undefined
          ? patch.source
          : existing.source;

    const nextDescription =
      patch.description === null
        ? undefined
        : patch.description !== undefined
          ? patch.description.trim() || undefined
          : existing.description;

    const nextScope = patch.scope ?? existing.scope;
    const nextAction = patch.action ?? existing.action;
    this.assertValidCommandCwd(nextScope, nextAction, nextSource);
    this.assertLaunchOptionsApply(nextAction);
    // A source that cannot run here may only stay attached, untouched, to a disabled automation.
    const unavailable = this.getSourceUnavailableReason(nextSource?.id) !== undefined;
    if (
      unavailable &&
      (enabled ||
        !isDeepStrictEqual(nextSource, existing.source) ||
        nextScope.kind !== existing.scope.kind ||
        (nextScope.kind === "project" &&
          existing.scope.kind === "project" &&
          nextScope.cwd !== existing.scope.cwd))
    ) {
      this.assertSourceAvailable(nextSource?.id);
    }
    const normalizedNextSource =
      !unavailable && (patch.source !== undefined || patch.scope !== undefined)
        ? this.normalizeSourceForSave(nextSource, nextScope)
        : nextSource;

    const updated: AutomationRecord = {
      ...existing,
      name: patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
      ...(nextDescription !== undefined ? { description: nextDescription } : {}),
      scope: nextScope,
      enabled,
      trigger,
      ...(normalizedNextSource ? { source: normalizedNextSource } : {}),
      action: nextAction,
      policy,
      updatedAt: now,
      state: {
        ...existing.state,
        ...(nextRunAt !== undefined ? { nextRunAt } : { nextRunAt: undefined }),
        ...(enablingNow ? { consecutiveFailures: 0, pausedReason: undefined } : {}),
        ...(enablingNow || triggerChanged ? { completedAt: undefined } : {}),
      },
    };

    // Ensure removed optional fields are not carried over
    if (nextDescription === undefined) {
      delete (updated as { description?: string }).description;
    }
    if (nextSource === undefined) {
      delete (updated as { source?: AutomationSourceRef }).source;
    }
    if (enablingNow || triggerChanged) {
      delete (updated.state as { completedAt?: number }).completedAt;
    }
    if (updated.state.pausedReason === "budget") {
      const gate = await this.evaluateDailyBudgetGate(
        updated,
        formatLocalDateYmd(now),
      );
      if (!gate.exceeded) {
        delete (updated.state as { pausedReason?: string }).pausedReason;
      }
    }

    await this.persistAutomation(updated);
    return updated;
  }

  async setEnabled(
    id: string,
    enabled: boolean,
    pausedReason: "manual" | "autopilot" = "manual",
  ): Promise<AutomationRecord> {
    const existing = this.automations.get(id);
    if (!existing) {
      throw new Error(`Automation "${id}" not found`);
    }
    if (enabled) this.assertSourceAvailable(existing.source?.id);
    const now = this.clock.now();
    const nextRunAt = enabled
      ? computeNextRunAt(existing.trigger, now, existing.policy.jitterSeconds)
      : undefined;

    const updated: AutomationRecord = {
      ...existing,
      enabled,
      updatedAt: now,
      state: {
        ...existing.state,
        ...(nextRunAt !== undefined ? { nextRunAt } : { nextRunAt: undefined }),
        ...(enabled
          ? { consecutiveFailures: 0, pausedReason: undefined, completedAt: undefined }
          : { pausedReason }),
      },
    };
    if (enabled) {
      delete (updated.state as { completedAt?: number }).completedAt;
    }
    await this.persistAutomation(updated);
    return updated;
  }

  async remove(id: string): Promise<boolean> {
    const ownerSessionId = this.automations.get(id)?.metadata?.ownerSessionId;
    const existed = this.automations.delete(id);
    if (!existed) return false;
    this.queuedTrigger.delete(id);
    const eventUnsub = this.eventUnsubs.get(id);
    if (eventUnsub) {
      eventUnsub();
      this.eventUnsubs.delete(id);
    }
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      await autoStore.delete(id);
    }
    this.memoryRuns.delete(id);
    this.memorySeen.delete(id);
    for (const k of this.memoryTokenDays.keys()) {
      if (k.startsWith(`${id}::`)) {
        this.memoryTokenDays.delete(k);
      }
    }
    this.scheduleNextWake();
    this.kernel.events.emit(AUTOMATION_UPDATED_TOPIC, {
      id,
      removed: true,
      ...(ownerSessionId !== undefined ? { metadata: { ownerSessionId } } : {}),
    });
    this.kernel.events.emit(LEGACY_SCHEDULE_UPDATED_TOPIC, { id, removed: true });
    return true;
  }

  async listRuns(
    automationId: string,
    options?: { readonly limit?: number },
  ): Promise<readonly AutomationRunRecord[]> {
    const autoStore = this.getAutomationStore();
    const rawRuns = autoStore
      ? await autoStore.listRuns(automationId, options)
      : (this.memoryRuns.get(automationId) ?? []).slice(0, options?.limit ?? 50);

    if (!rawRuns.some((r) => r.status === "running")) {
      return rawRuns;
    }

    const reconciled: AutomationRunRecord[] = [];
    for (const run of rawRuns) {
      if (run.status === "running") {
        reconciled.push(await this.reconcileRunningRecord(run, false));
      } else {
        reconciled.push(run);
      }
    }
    return reconciled;
  }

  async getRun(runId: string): Promise<AutomationRunRecord | undefined> {
    const active = this.activeRuns.get(runId);
    if (active) {
      return this.reconcileRunningRecord(active.run, false);
    }
    const autoStore = this.getAutomationStore();
    const found = autoStore
      ? await autoStore.getRun(runId)
      : (() => {
          for (const runs of this.memoryRuns.values()) {
            const match = runs.find((r) => r.id === runId);
            if (match) return match;
          }
          return undefined;
        })();
    if (found && found.status === "running") {
      return this.reconcileRunningRecord(found, false);
    }
    return found;
  }

  async resetSeen(automationId: string, itemKey?: string): Promise<number> {
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      return autoStore.deleteSeen(automationId, itemKey);
    }
    const map = this.memorySeen.get(automationId);
    if (!map) return 0;
    if (itemKey !== undefined) {
      return map.delete(itemKey) ? 1 : 0;
    }
    const count = map.size;
    map.clear();
    return count;
  }

  /** Records a session started on behalf of an automation (prompt or command action). */
  private registerAutomationSession(automationId: string, sessionId: string): void {
    let set = this.automationSessions.get(automationId);
    if (!set) {
      set = new Set();
      this.automationSessions.set(automationId, set);
    }
    set.add(sessionId);
  }

  /** Whether a session is still doing work (running, busy, or waiting on background jobs). */
  private isSessionLive(sessionId: string): boolean {
    const s = this.sessions.getSession(sessionId);
    if (!s || s.archived || s.status === "disposed") return false;
    if (s.status === "running") return true;
    const activity = s.activity?.state;
    if (activity !== undefined && activity !== "idle" && activity !== "interrupted") return true;
    return s.outcome?.state === "background";
  }

  /**
   * Rebuilds the automation → live sessions index from session metadata (`automationId`), so
   * concurrency limits survive a Core restart. Merges into the current index; safe to repeat.
   */
  private rebuildAutomationSessions(): void {
    this.automationSessionsRebuilt = true;
    let list: readonly { id: string; metadata?: Readonly<Record<string, unknown>> }[];
    try {
      list = this.sessions.listSessions();
    } catch {
      return;
    }
    for (const s of list) {
      const automationId = s.metadata?.automationId;
      if (typeof automationId === "string" && this.isSessionLive(s.id)) {
        this.registerAutomationSession(automationId, s.id);
      }
    }
  }

  /**
   * Sessions an automation currently keeps running. Sessions that no longer exist, were
   * archived, or finished (idle) are dropped; sessions a live run still awaits stay counted.
   */
  getActiveSessionIds(automationId: string): readonly string[] {
    if (!this.automationSessionsRebuilt) this.rebuildAutomationSessions();
    const pending = new Set<string>();
    for (const rid of this.activeRunsByAutomation.get(automationId) ?? []) {
      for (const sid of this.activeRuns.get(rid)?.pendingSessions ?? []) pending.add(sid);
    }
    const set = this.automationSessions.get(automationId);
    if (set) {
      for (const sid of set) {
        if (pending.has(sid)) continue;
        if (this.isSessionLive(sid)) {
          pending.add(sid);
        } else {
          set.delete(sid);
        }
      }
      if (set.size === 0) this.automationSessions.delete(automationId);
    }
    return [...pending];
  }

  countActiveSessionsForAutomation(automationId: string): number {
    return this.getActiveSessionIds(automationId).length;
  }

  private async recordSkippedRun(
    auto: AutomationRecord,
    trigger: AutomationRunTrigger,
    reason: AutomationSkipReason,
  ): Promise<AutomationRunRecord> {
    const now = this.clock.now();
    // Merge consecutive skipped+no_items runs
    if (reason === "no_items") {
      const recent = await this.listRuns(auto.id, { limit: 1 });
      const latest = recent[0];
      if (latest && latest.status === "skipped" && latest.skipReason === "no_items") {
        const merged: AutomationRunRecord = {
          ...latest,
          skipCount: (latest.skipCount ?? 1) + 1,
          finishedAt: now,
        };
        await this.persistRun(merged);
        this.kernel.events.emit(AUTOMATION_RUN_FINISHED_TOPIC, merged);
        return merged;
      }
    }

    const run: AutomationRunRecord = {
      id: `run_${crypto.randomUUID().slice(0, 8)}`,
      automationId: auto.id,
      trigger,
      status: "skipped",
      skipReason: reason,
      ...(reason === "no_items" ? { skipCount: 1 } : {}),
      startedAt: now,
      finishedAt: now,
      items: [],
      sessionIds: [],
    };
    await this.persistRun(run);
    this.kernel.events.emit(AUTOMATION_RUN_FINISHED_TOPIC, run);
    this.notifyOnceSkipped(auto, run);
    return run;
  }

  /** A one-shot never comes due again, so a scheduled run that did not start must be reported. */
  private notifyOnceSkipped(auto: AutomationRecord, run: AutomationRunRecord): void {
    const reason = run.skipReason;
    if (
      auto.trigger.kind !== "once" ||
      (run.trigger !== "schedule" && run.trigger !== "catchup") ||
      reason === undefined ||
      reason === "no_items" ||
      (reason === "overlap" && auto.policy.overlap === "queue")
    ) {
      return;
    }
    const en = this.isEnglishLocale();
    const text = ONCE_SKIP_REASON_TEXT[reason][en ? "en" : "zh"];
    void this.sendPolicyNotification(
      auto,
      "failed",
      en
        ? `The scheduled time arrived but the task did not start: ${text}. It will not retry automatically.`
        : `已到执行时间，但任务没有开始：${text}。不会自动重试。`,
      { code: "automation.onceSkipped", params: { name: auto.name, reason: text } },
    );
  }

  async runNow(id: string, options: AutomationRunOptions = {}): Promise<AutomationRunRecord> {
    return this.triggerRun(id, {
      trigger: options.dryRun ? "dryRun" : (options.trigger ?? "manual"),
      dryRun: options.dryRun,
      wait: options.wait ?? true,
    });
  }

  async triggerRun(id: string, options: AutomationRunOptions = {}): Promise<AutomationRunRecord> {
    const auto = this.automations.get(id);
    if (!auto) {
      throw new Error(`Automation "${id}" not found`);
    }

    const trigger: AutomationRunTrigger = options.dryRun ? "dryRun" : (options.trigger ?? "manual");
    const isScheduledTrigger =
      trigger === "schedule" || trigger === "catchup" || trigger === "event";

    // Gate 1: Global pause (only blocks non-manual triggers)
    if (isScheduledTrigger && this.isPausedAll() && !auto.metadata?.ownerSessionId) {
      return this.recordSkippedRun(auto, trigger, "paused");
    }

    const now = this.clock.now();

    // Gate 1b: Active window
    if (
      isScheduledTrigger &&
      auto.policy.activeWindow &&
      !isWithinActiveWindow(auto.policy.activeWindow, now)
    ) {
      return this.recordSkippedRun(auto, trigger, "outside_window");
    }

    // Gate 2: Overlap policy (checked & reserved BEFORE async countRunsToday to prevent concurrent race)
    const existingActive = this.activeRunsByAutomation.get(id);
    if (!options.dryRun && existingActive && existingActive.size > 0) {
      if (auto.policy.overlap === "skip") {
        return this.recordSkippedRun(auto, trigger, "overlap");
      }
      if (auto.policy.overlap === "queue") {
        this.queuedTrigger.set(id, trigger);
        return this.recordSkippedRun(auto, trigger, "overlap");
      }
      // overlap === "parallel": continue to maxActiveSessions check
    }

    // Gate 3: Active sessions limit (every action kind; command actions report their sessions)
    if (
      !options.dryRun &&
      this.countActiveSessionsForAutomation(id) >= auto.policy.maxActiveSessions
    ) {
      return this.recordSkippedRun(auto, trigger, "active_sessions_full");
    }

    const runId = `run_${crypto.randomUUID().slice(0, 8)}`;
    let activeSet = this.activeRunsByAutomation.get(auto.id);
    if (!activeSet) {
      activeSet = new Set();
      this.activeRunsByAutomation.set(auto.id, activeSet);
    }
    activeSet.add(runId);

    // Gate 1c: Max runs per day quota (checked while activeSet holds the reservation)
    if (isScheduledTrigger && auto.policy.maxRunsPerDay !== undefined) {
      const todayCount = await this.countRunsToday(auto.id, now);
      if (todayCount >= auto.policy.maxRunsPerDay) {
        activeSet.delete(runId);
        if (activeSet.size === 0) {
          this.activeRunsByAutomation.delete(auto.id);
        }
        return this.recordSkippedRun(auto, trigger, "quota_exceeded");
      }
    }

    // Gate 1d: Daily token budget (both scheduled and manual triggers; auto-recovers after midnight)
    if (!options.dryRun) {
      await this.usageQueue;
      const today = formatLocalDateYmd(now);
      this.pruneDailyMemorySets(today);
      let currentAuto = this.automations.get(auto.id) ?? auto;
      const gate = await this.evaluateDailyBudgetGate(currentAuto, today);
      if (!gate.exceeded && currentAuto.state.pausedReason === "budget") {
        const cleared: AutomationRecord = {
          ...currentAuto,
          updatedAt: now,
          state: { ...currentAuto.state },
        };
        delete (cleared.state as { pausedReason?: string }).pausedReason;
        await this.persistAutomation(cleared);
        currentAuto = cleared;
      }
      if (gate.exceeded) {
        activeSet.delete(runId);
        if (activeSet.size === 0) {
          this.activeRunsByAutomation.delete(auto.id);
        }
        if (
          currentAuto.enabled &&
          currentAuto.state.pausedReason !== "budget"
        ) {
          const pausedAuto: AutomationRecord = {
            ...currentAuto,
            updatedAt: now,
            state: {
              ...currentAuto.state,
              pausedReason: "budget",
            },
          };
          await this.persistAutomation(pausedAuto);
          currentAuto = pausedAuto;
        }
        const notifyKey = `${today}::${currentAuto.id}`;
        // A due one-shot does not resume tomorrow; recordSkippedRun sends its own notice.
        const isDueOnce = isScheduledTrigger && currentAuto.trigger.kind === "once";
        if (!isDueOnce && !this.budgetExceededNotifiedKeys.has(notifyKey)) {
          this.budgetExceededNotifiedKeys.add(notifyKey);
          const en = this.isEnglishLocale();
          if (gate.scope === "global") {
            await this.notifyBudgetAlert({
              title: en
                ? "Automations paused (global daily token limit)"
                : "已达所有自动化今日 token 上限",
              message: en
                ? `All automations used ${formatTokenCount(gate.used)} / ${formatTokenCount(gate.limit)} tokens today. "${currentAuto.name}" will resume automatically tomorrow.`
                : `所有自动化今日已累计使用 ${formatTokenCount(gate.used)} / ${formatTokenCount(gate.limit)} tokens，「${currentAuto.name}」已暂停新运行，明天自动恢复。`,
              channelId: currentAuto.policy.notify.channel,
            });
          } else {
            await this.notifyBudgetAlert({
              title: en
                ? `Automation "${currentAuto.name}" reached today's token limit`
                : `自动化「${currentAuto.name}」已达今日 token 上限`,
              message: en
                ? `Used ${formatTokenCount(gate.used)} / ${formatTokenCount(gate.limit)} tokens today. New runs will resume automatically tomorrow.`
                : `今日已使用 ${formatTokenCount(gate.used)} / ${formatTokenCount(gate.limit)} tokens，已暂停新运行，明天自动恢复。`,
              channelId: currentAuto.policy.notify.channel,
            });
          }
        }
        if (trigger === "manual") {
          const en = this.isEnglishLocale();
          const errMsg =
            gate.scope === "global"
              ? en
                ? `Global daily automation token limit exceeded (${formatTokenCount(gate.used)} / ${formatTokenCount(gate.limit)} tokens)`
                : `已达所有自动化每日 token 上限（${formatTokenCount(gate.used)} / ${formatTokenCount(gate.limit)} tokens）`
              : en
                ? `Automation "${currentAuto.name}" exceeded its daily token limit (${formatTokenCount(gate.used)} / ${formatTokenCount(gate.limit)} tokens)`
                : `自动化「${currentAuto.name}」已达今日 token 上限（${formatTokenCount(gate.used)} / ${formatTokenCount(gate.limit)} tokens）`;
          throw new AppError("AUTOMATION_BUDGET_EXCEEDED", -32020, errMsg, {
            id: currentAuto.id,
            reason: "budget_exceeded",
            scope: gate.scope,
            used: gate.used,
            limit: gate.limit,
          });
        }
        return this.recordSkippedRun(currentAuto, trigger, "budget_exceeded");
      }
    }

    let activeAuto = this.automations.get(auto.id) ?? auto;
    if (
      !options.dryRun &&
      trigger === "manual" &&
      activeAuto.metadata?.ownerSessionId &&
      activeAuto.trigger.kind === "once" &&
      activeAuto.enabled
    ) {
      // Disable before launching so a manual trigger retires the one-shot reminder
      // after completion and never fires a duplicate run if the original time passes.
      const disabledOnce: AutomationRecord = {
        ...activeAuto,
        enabled: false,
        updatedAt: now,
        state: {
          ...activeAuto.state,
          nextRunAt: undefined,
        },
      };
      await this.persistAutomation(disabledOnce);
      activeAuto = disabledOnce;
    }
    const initialRun: AutomationRunRecord = {
      id: runId,
      automationId: activeAuto.id,
      trigger,
      status: "running",
      startedAt: now,
      items: [],
      sessionIds: [],
    };

    let resolveCompletion!: (run: AutomationRunRecord) => void;
    const completionPromise = new Promise<AutomationRunRecord>((resolve) => {
      resolveCompletion = resolve;
    });

    const tracker: ActiveRunTracker = {
      run: initialRun,
      automation: activeAuto,
      sessionIds: new Set(),
      pendingSessions: new Set(),
      attributedSessionIds: new Set(),
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      runBudgetExceeded: false,
      dispatching: true,
      settled: false,
      completionPromise,
      resolveCompletion,
    };

    this.activeRuns.set(runId, tracker);

    await this.persistRun(initialRun);
    this.kernel.events.emit(AUTOMATION_RUN_STARTED_TOPIC, initialRun);

    // Timeout timer
    const timeoutMs = Math.max(1, auto.policy.runTimeoutMinutes) * 60_000;
    tracker.timeoutHandle = this.clock.setTimeout(() => {
      void this.handleRunTimeout(tracker);
    }, timeoutMs);
    if (
      tracker.timeoutHandle &&
      typeof (tracker.timeoutHandle as { unref?: () => void }).unref === "function"
    ) {
      (tracker.timeoutHandle as { unref: () => void }).unref();
    }

    // Execute action asynchronously
    if (!options.dryRun) {
      void this.sendPolicyNotification(auto, "started", `Run ${runId} started (${trigger})`, {
        code: "automation.runStarted",
        params: { name: auto.name },
      });
    }
    void this.executeRun(tracker, Boolean(options.dryRun), options.eventPayload);

    if (options.wait) {
      return tracker.completionPromise;
    }
    return tracker.run;
  }

  private async hasSeen(automationId: string, itemKey: string): Promise<boolean> {
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      return autoStore.hasSeen(automationId, itemKey);
    }
    return this.memorySeen.get(automationId)?.has(itemKey) ?? false;
  }

  private async markSeen(record: AutomationSeenRecord): Promise<void> {
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      await autoStore.markSeen(record);
      return;
    }
    let map = this.memorySeen.get(record.automationId);
    if (!map) {
      map = new Map();
      this.memorySeen.set(record.automationId, map);
    }
    map.set(record.itemKey, record);
  }

  private async getLastSuccessfulFinishedAt(automationId: string): Promise<number | undefined> {
    const runs = await this.listRuns(automationId, { limit: 20 });
    const okRun = runs.find((r) => r.status === "ok" && r.finishedAt !== undefined);
    return okRun?.finishedAt;
  }

  /**
   * Runs that use up today's `maxRunsPerDay`. A catch-up run makes up for a slot missed while
   * Core was down, usually on an earlier day, so it does not take today's scheduled run away.
   */
  private async countRunsToday(automationId: string, nowMs: number): Promise<number> {
    const startMs = startOfLocalDayMs(nowMs);
    const countedStatuses: readonly AutomationRunStatus[] = ["running", "ok", "error", "timeout"];
    const excludedTriggers: readonly AutomationRunTrigger[] = ["catchup"];
    const autoStore = this.getAutomationStore();
    if (autoStore) {
      return autoStore.countRunsSince(automationId, startMs, countedStatuses, excludedTriggers);
    }
    const list = this.memoryRuns.get(automationId) ?? [];
    return list.filter(
      (r) =>
        r.startedAt >= startMs &&
        countedStatuses.includes(r.status) &&
        !excludedTriggers.includes(r.trigger),
    ).length;
  }

  private async sendPolicyNotification(
    auto: AutomationRecord,
    eventKind: "started" | "finished" | "failed",
    message: string,
    options?: {
      readonly code?: string;
      readonly params?: Readonly<Record<string, string | number>>;
      readonly attentionKind?: AttentionKind;
      readonly attentionId?: string;
      readonly navigate?: PluginNavigateTarget;
    },
  ): Promise<void> {
    if (!auto.policy.notify.on.includes(eventKind)) {
      return;
    }
    const tone = eventKind === "failed" ? "warning" : eventKind === "finished" ? "success" : "info";
    this.kernel.events.emit("app.notice", {
      title: auto.name,
      message,
      tone,
    });
    const channelId = auto.policy.notify.channel;
    const notifications = this.kernel.services.tryGet<NotificationService>(
      NOTIFICATION_SERVICE_NAME,
    );
    if (notifications) {
      try {
        const pluginTone =
          eventKind === "failed"
            ? "danger"
            : eventKind === "finished"
              ? "success"
              : "default";
        await notifications.notify({
          source: "automation",
          title: auto.name,
          message,
          tone: pluginTone,
          level: eventKind === "failed" ? "error" : "info",
          ...(channelId ? { overrideChannels: [channelId] } : {}),
          ...(options?.code ? { code: options.code } : {}),
          ...(options?.params ? { params: options.params } : {}),
          ...(options?.attentionKind ? { attentionKind: options.attentionKind } : {}),
          ...(options?.attentionId ? { attentionId: options.attentionId } : {}),
          ...(options?.navigate ? { navigate: options.navigate } : {}),
        });
      } catch {
        // Best-effort unified notification dispatch
      }
    } else if (channelId) {
      const channels = this.kernel.services.tryGet<ChannelService>("channels");
      if (channels) {
        try {
          await channels.send(channelId, {
            text: `[${auto.name}] ${message}`,
            lane: "activity",
          });
        } catch {
          // Best-effort channel notification
        }
      }
    }
  }

  private buildTemplateVars(
    auto: AutomationRecord,
    run: AutomationRunRecord,
    nowMs: number,
    lastOkFinishedAt?: number,
    item?: AutomationItem,
    eventPayload?: unknown,
  ): Record<string, unknown> {
    return {
      automation: {
        id: auto.id,
        name: auto.name,
      },
      run: {
        id: run.id,
        trigger: run.trigger,
      },
      now: new Date(nowMs).toISOString(),
      today: formatLocalDateYmd(nowMs),
      lastRun: {
        finishedAt: lastOkFinishedAt !== undefined ? new Date(lastOkFinishedAt).toISOString() : "",
      },
      ...(item
        ? {
            item: {
              key: item.key,
              title: item.title,
              url: item.url ?? "",
              data: item.data,
            },
          }
        : {}),
      ...(eventPayload !== undefined ? { event: eventPayload } : {}),
    };
  }

  private async pollSourceWithTimeout(
    auto: AutomationRecord,
    cwd: string | undefined,
  ): Promise<{ readonly items: readonly AutomationItem[]; readonly cursor?: unknown }> {
    if (!auto.source) {
      return { items: [] };
    }
    const sources = this.kernel.contributions.getAll<AutomationSourceDescriptor>(
      AUTOMATION_SOURCE_EXTENSION_POINT,
    );
    const descriptor = sources.find((s) => s.id === auto.source!.id);
    if (!descriptor) {
      throw new Error(`Automation source "${auto.source.id}" is not registered`);
    }

    let validatedConfig: unknown = auto.source.config;
    const schema = descriptor.configSchema as
      | {
          safeParse?: (v: unknown) => {
            success: boolean;
            data?: unknown;
            error?: { message: string };
          };
        }
      | undefined;
    if (schema && typeof schema.safeParse === "function") {
      const parsed = schema.safeParse(auto.source.config);
      if (!parsed.success) {
        throw new Error(
          `Invalid config for source "${descriptor.id}": ${parsed.error?.message ?? "validation failed"}`,
        );
      }
      validatedConfig = parsed.data;
    }

    const pollTimeoutMs = (() => {
      if (descriptor.id === COMMAND_AUTOMATION_SOURCE_ID) {
        const rawSec = (validatedConfig as { timeoutSec?: unknown } | undefined)?.timeoutSec;
        const sec =
          typeof rawSec === "number" && Number.isFinite(rawSec)
            ? Math.min(MAX_COMMAND_SOURCE_TIMEOUT_SEC, Math.max(1, rawSec))
            : DEFAULT_COMMAND_SOURCE_TIMEOUT_SEC;
        return sec * 1000 + 5_000;
      }
      return SOURCE_POLL_TIMEOUT_MS;
    })();

    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const pollPromise = descriptor.poll({
        config: validatedConfig,
        ...(cwd ? { cwd } : {}),
        ...(auto.state.sourceCursor !== undefined ? { cursor: auto.state.sourceCursor } : {}),
        signal: controller.signal,
      });
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = this.clock.setTimeout(() => {
          controller.abort();
          reject(
            new Error(
              `Automation source "${descriptor.id}" poll timed out after ${pollTimeoutMs / 1000}s`,
            ),
          );
        }, pollTimeoutMs);
        if (
          timeoutHandle &&
          typeof (timeoutHandle as { unref?: () => void }).unref === "function"
        ) {
          (timeoutHandle as { unref: () => void }).unref();
        }
      });
      return await Promise.race([pollPromise, timeoutPromise]);
    } finally {
      if (timeoutHandle !== undefined) {
        this.clock.clearTimeout(timeoutHandle);
      }
    }
  }

  private async executeRun(
    tracker: ActiveRunTracker,
    dryRun: boolean,
    eventPayload?: unknown,
  ): Promise<void> {
    const { automation } = tracker;
    const now = this.clock.now();
    try {
      const lastOkFinishedAt = await this.getLastSuccessfulFinishedAt(automation.id);

      // Source polling branch
      if (automation.source) {
        const cwd =
          automation.scope.kind === "project"
            ? automation.scope.cwd
            : await this.resolveExecutionCwd(automation);
        const pollRes = await this.pollSourceWithTimeout(automation, cwd);
        if (tracker.settled) return;

        // First-run baseline (default: skip-existing)
        const baselineMode = automation.policy.baseline ?? "skip-existing";
        if (!dryRun && !automation.state.baselineDone && baselineMode === "skip-existing") {
          for (const item of pollRes.items) {
            await this.markSeen({
              automationId: automation.id,
              itemKey: item.key,
              firstSeenAt: now,
              runId: tracker.run.id,
              status: "baseline",
            });
          }
          const latest = this.automations.get(automation.id) ?? automation;
          await this.persistAutomation({
            ...latest,
            updatedAt: now,
            state: {
              ...latest.state,
              baselineDone: true,
              ...(pollRes.cursor !== undefined ? { sourceCursor: pollRes.cursor } : {}),
            },
          });
          tracker.run = {
            ...tracker.run,
            skipReason: "no_items",
          };
          await this.finalizeRun(tracker, "skipped");
          return;
        }

        // Filter out already-seen items
        const unseen: AutomationItem[] = [];
        for (const item of pollRes.items) {
          if (!(await this.hasSeen(automation.id, item.key))) {
            unseen.push(item);
          }
        }

        // Claim at most maxItemsPerRun items, further capped by the free active-session slots so
        // that a parallel automation never exceeds maxActiveSessions. Notify actions spawn no
        // sessions and are only bounded by maxItemsPerRun.
        const perRun = Math.max(1, automation.policy.maxItemsPerRun);
        const claimable =
          dryRun || automation.action.kind === "notify"
            ? perRun
            : Math.min(
                perRun,
                automation.policy.maxActiveSessions -
                  this.countActiveSessionsForAutomation(automation.id),
              );
        const limited = unseen.slice(0, Math.max(0, claimable));

        if (!dryRun && unseen.length > 0 && limited.length === 0) {
          // No free session slot: leave the items unseen (and the cursor untouched) so the next
          // run can claim them.
          tracker.run = {
            ...tracker.run,
            skipReason: "active_sessions_full",
          };
          await this.finalizeRun(tracker, "skipped");
          return;
        }

        if (dryRun) {
          tracker.run = {
            ...tracker.run,
            items: limited.map((it) => ({
              key: it.key,
              title: it.title,
              ...(it.url ? { url: it.url } : {}),
            })),
          };
          await this.finalizeRun(tracker, "ok");
          return;
        }

        // Persist updated cursor & baselineDone
        const latest = this.automations.get(automation.id) ?? automation;
        if (!latest.state.baselineDone || pollRes.cursor !== undefined) {
          await this.persistAutomation({
            ...latest,
            updatedAt: now,
            state: {
              ...latest.state,
              baselineDone: true,
              ...(pollRes.cursor !== undefined ? { sourceCursor: pollRes.cursor } : {}),
            },
          });
        }

        if (limited.length === 0) {
          tracker.run = {
            ...tracker.run,
            skipReason: "no_items",
          };
          await this.finalizeRun(tracker, "skipped");
          return;
        }

        const runItems: AutomationRunItem[] = limited.map((it) => ({
          key: it.key,
          title: it.title,
          ...(it.url ? { url: it.url } : {}),
        }));
        tracker.run = {
          ...tracker.run,
          items: runItems,
        };
        await this.persistRun(tracker.run);

        try {
          for (const item of limited) {
            if (tracker.settled) return;
            const vars = this.buildTemplateVars(
              automation,
              tracker.run,
              now,
              lastOkFinishedAt,
              item,
              eventPayload,
            );
            const actionResult = await this.executeActionOnce(tracker, vars, item);
            if (!tracker.settled && !actionResult.skipped) {
              await this.markSeen({
                automationId: automation.id,
                itemKey: item.key,
                firstSeenAt: now,
                runId: tracker.run.id,
                status: "acted",
              });
            }
          }
        } finally {
          tracker.dispatching = false;
        }

        // If no sessions remain pending, finalize based on item outcomes
        if (!tracker.settled && !tracker.runBudgetExceeded && tracker.pendingSessions.size === 0) {
          const anyError = tracker.run.items.some(
            (it) => it.error !== undefined || it.outcome === "failed" || it.outcome === "blocked",
          );
          const allSkipped =
            tracker.run.items.length > 0 &&
            tracker.run.items.every((it) => it.outcome === "skipped");
          await this.finalizeRun(
            tracker,
            anyError ? "error" : tracker.run.skipReason && allSkipped ? "skipped" : "ok",
            anyError ? "One or more automation items failed" : undefined,
          );
        }
        return;
      }

      // Direct action (no source)
      if (dryRun) {
        tracker.dispatching = false;
        await this.finalizeRun(tracker, "ok");
        return;
      }

      const vars = this.buildTemplateVars(
        automation,
        tracker.run,
        now,
        lastOkFinishedAt,
        undefined,
        eventPayload,
      );
      try {
        await this.executeActionOnce(tracker, vars);
      } finally {
        tracker.dispatching = false;
      }
      if (!tracker.settled && !tracker.runBudgetExceeded && tracker.pendingSessions.size === 0) {
        // A command that declined to act leaves a skip reason behind; report the run as skipped
        // so run history explains why nothing was started, instead of a misleading "ok".
        await this.finalizeRun(tracker, tracker.run.skipReason ? "skipped" : "ok");
      }
    } catch (err) {
      if (!tracker.runBudgetExceeded) {
        await this.finalizeRun(tracker, "error", err instanceof Error ? err.message : String(err));
      }
    }
  }

  private async executeActionOnce(
    tracker: ActiveRunTracker,
    vars: Record<string, unknown>,
    item?: AutomationItem,
  ): Promise<{ readonly skipped: boolean; readonly skipReason?: AutomationSkipReason }> {
    const { automation } = tracker;

    if (automation.action.kind === "prompt") {
      const renderedPrompt = renderAutomationTemplateString(automation.action.prompt, vars);
      await this.executePromptAction(
        tracker,
        { ...automation.action, prompt: renderedPrompt },
        item,
      );
      return { skipped: false };
    }

    if (automation.action.kind === "notify") {
      const renderedMsg = renderAutomationTemplateString(automation.action.message, vars);
      this.kernel.events.emit("app.notice", {
        title: automation.name,
        message: renderedMsg,
        tone: "info",
      });
      const notifications = this.kernel.services.tryGet<NotificationService>(
        NOTIFICATION_SERVICE_NAME,
      );
      if (notifications) {
        await notifications.notify({
          source: "automation",
          title: automation.name,
          message: renderedMsg,
          tone: "default",
          level: "needs-user",
          ...(automation.action.channel
            ? { overrideChannels: [automation.action.channel] }
            : {}),
        });
      } else if (automation.action.channel) {
        const channels = this.kernel.services.tryGet<ChannelService>("channels");
        if (channels) {
          await channels.send(automation.action.channel, {
            text: renderedMsg,
            lane: "activity",
          });
        }
      }
      return { skipped: false };
    }

    if (automation.action.kind === "command") {
      if (!this.dispatchCommand) {
        throw new Error("Command dispatcher is not configured");
      }
      const renderedArgs = renderAutomationTemplateValue(automation.action.args, vars) as Record<
        string,
        unknown
      >;
      // Project-scoped automations run their command in the project, the same cwd their source
      // polled; without it, cwd-sensitive commands (e.g. github.start) fall back to the
      // plugin's last/default workspace and act in the wrong repository.
      if (automation.scope.kind === "project" && renderedArgs.cwd === undefined) {
        renderedArgs.cwd = automation.scope.cwd;
      }
      const res = await this.dispatchCommand(automation.action.command, renderedArgs);
      // A command may decline to start work at all (e.g. the issue is already claimed by another
      // running session). Record that as a skipped run instead of a silent "ok" run, and keep the
      // run attributed to no session so it never adopts the pre-existing one.
      const skip = extractCommandSkip(res);
      if (skip) {
        // Item-driven runs mark the skipped item in place (without rewriting other items);
        // direct (no-items) runs append a synthetic command entry.
        const skipItems = item
          ? tracker.run.items.map((it) =>
              it.key === item.key
                ? {
                    ...it,
                    outcome: "skipped",
                    skipReason: skip.reason,
                    ...(skip.blockers ? { blockers: skip.blockers } : {}),
                  }
                : it,
            )
          : [
              ...tracker.run.items,
              {
                key: "command",
                title: automation.action.command,
                skipReason: skip.reason,
                ...(skip.blockers ? { blockers: skip.blockers } : {}),
                error: skip.message,
              },
            ];
        tracker.run = {
          ...tracker.run,
          skipReason: skip.reason,
          items: skipItems,
        };
        await this.persistRun(tracker.run);
        return { skipped: true, skipReason: skip.reason };
      }
      // Count every session the command reports (generic contract, any plugin) toward this
      // automation's concurrency limit.
      const startedSessionIds = extractAutomationActionSessionIds(res);
      const sessionId = startedSessionIds[0];
      if (sessionId) {
        for (const sid of startedSessionIds) {
          // Commands (e.g. github.start) create their own sessions; mark them as automation-run so
          // the session list shows the automation badge, keeping the command's own title.
          // Never tag the long-lived secretary session (e.g. returned by secretary.wake) as automation-run.
          if (this.sessions.getSession(sid)?.metadata?.role !== "secretary") {
            await this.sessions
              .updateSession(sid, {
                metadata: { automationId: automation.id, automationName: automation.name },
              })
              .catch(() => {});
          }
          this.registerAutomationSession(automation.id, sid);
          tracker.sessionIds.add(sid);
          tracker.pendingSessions.add(sid);
          tracker.attributedSessionIds.add(sid);
          this.sessionToRunId.set(sid, tracker.run.id);
        }
        const updatedItems = item
          ? tracker.run.items.map((it) => (it.key === item.key ? { ...it, sessionId } : it))
          : [
              ...tracker.run.items,
              {
                key: "command",
                title: automation.action.command,
                sessionId,
              },
            ];
        tracker.run = {
          ...tracker.run,
          sessionIds: [...tracker.sessionIds],
          items: updatedItems,
        };
        await this.persistRun(tracker.run);
        for (const sid of startedSessionIds) {
          await this.evaluateTrackedSession(tracker, sid);
        }
      }
      return { skipped: false };
    }

    return { skipped: false };
  }

  private async resolveExecutionCwd(auto: AutomationRecord): Promise<string> {
    if (auto.scope.kind === "project") {
      return auto.scope.cwd;
    }
    if (this.getDefaultCwd) {
      const def = await this.getDefaultCwd();
      if (def) return def;
    }
    return process.cwd();
  }

  private async executePromptAction(
    tracker: ActiveRunTracker,
    action: Extract<AutomationAction, { readonly kind: "prompt" }>,
    item?: AutomationItem,
  ): Promise<void> {
    const auto = tracker.automation;

    // Reuse session mode: deliver via SessionInbox with kind="schedule.result"
    if (typeof action.session === "object" && "reuse" in action.session) {
      const targetSessionId = action.session.reuse;
      const inbox = this.kernel.services.tryGet<SessionInboxService>("inbox");
      if (!inbox) {
        throw new Error("SessionInboxService is not available for reuse session mode");
      }
      await inbox.enqueue({
        sessionId: targetSessionId,
        kind: "schedule.result",
        sourceId: auto.id,
        payload: {
          title: item ? `${auto.name}: ${item.title}` : auto.name,
          body: action.prompt,
          automationId: auto.id,
          automationName: auto.name,
          runId: tracker.run.id,
          ...(item ? { itemKey: item.key } : {}),
          ...(auto.metadata?.ownerSessionId
            ? {
                reminder: true,
                setAt: auto.createdAt,
                ...(auto.trigger.kind === "cron" ? { cron: auto.trigger.expr } : {}),
              }
            : {}),
        },
      });
      tracker.sessionIds.add(targetSessionId);
      const updatedItems = item
        ? tracker.run.items.map((it) =>
            it.key === item.key ? { ...it, sessionId: targetSessionId, outcome: "delivered" } : it,
          )
        : [
            ...tracker.run.items,
            {
              key: "inbox",
              title: auto.name,
              sessionId: targetSessionId,
              outcome: "delivered",
            },
          ];
      tracker.run = {
        ...tracker.run,
        sessionIds: [...tracker.sessionIds],
        items: updatedItems,
      };
      await this.persistRun(tracker.run);
      return;
    }

    const cwd = await this.resolveExecutionCwd(auto);

    let modelRef: { id: string; provider?: string } | undefined;
    let thinkingLevel: ReturnType<typeof parseModelSpecString>["thinkingLevel"];
    if (action.model && action.model.trim().length > 0) {
      const parsed = parseModelSpecString(action.model.trim());
      if (parsed.modelRef) {
        modelRef = {
          id: parsed.modelRef.id,
          ...(parsed.modelRef.provider ? { provider: parsed.modelRef.provider } : {}),
        };
      }
      thinkingLevel = parsed.thinkingLevel;
    }

    const session = await this.sessions.createSession({
      cwd,
      ...(modelRef ? { model: modelRef } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      permissionMode: (action.permissionMode ?? "turbo") as PermissionMode,
      ...(action.worktree !== undefined ? { worktree: action.worktree } : {}),
      ...action.launch,
      metadata: {
        automationId: auto.id,
        automationName: auto.name,
        runId: tracker.run.id,
        ...(item ? { itemKey: item.key } : {}),
      },
    });
    if (tracker.settled) {
      await this.sessions.disposeSession(session.id).catch(() => {});
      return;
    }
    await this.sessions.updateSession(session.id, {
      title: item ? `${auto.name}: ${item.title}` : auto.name,
    });

    tracker.sessionIds.add(session.id);
    tracker.pendingSessions.add(session.id);
    this.registerAutomationSession(auto.id, session.id);
    tracker.attributedSessionIds.add(session.id);
    this.sessionToRunId.set(session.id, tracker.run.id);

    const updatedItems = item
      ? tracker.run.items.map((it) => (it.key === item.key ? { ...it, sessionId: session.id } : it))
      : [
          ...tracker.run.items,
          {
            key: "prompt",
            title: auto.name,
            sessionId: session.id,
          },
        ];
    tracker.run = {
      ...tracker.run,
      sessionIds: [...tracker.sessionIds],
      items: updatedItems,
    };
    await this.persistRun(tracker.run);

    try {
      await this.sessions.prompt(session.id, { text: action.prompt }, { programmatic: true });
    } catch (err) {
      if (tracker.settled || tracker.runBudgetExceeded) return;
      await this.finalizeRun(tracker, "error", err instanceof Error ? err.message : String(err));
      return;
    }

    // Prompt turn resolved — evaluate session activity & outcome
    await this.evaluateTrackedSession(tracker, session.id);
  }

  private async evaluateTrackedSession(
    tracker: ActiveRunTracker,
    sessionId: string,
  ): Promise<void> {
    if (tracker.settled || tracker.runBudgetExceeded || !tracker.pendingSessions.has(sessionId)) {
      return;
    }
    const summary = this.sessions.getSession(sessionId);
    if (!summary) {
      // Session disposed/deleted
      tracker.pendingSessions.delete(sessionId);
      this.sessionToRunId.delete(sessionId);
      if (tracker.pendingSessions.size === 0) {
        await this.finalizeRun(tracker, "ok");
      }
      return;
    }

    const activityState = summary.activity?.state;
    const outcomeState = summary.outcome?.state;

    // Still actively running
    if (
      summary.status === "running" ||
      (activityState !== undefined && activityState !== "idle" && activityState !== "interrupted")
    ) {
      return;
    }

    // Background subagents/jobs still running
    if (outcomeState === "background") {
      return;
    }

    // While unattended (away) and not yet at a structured stop, wait for
    // UnattendedService auto-continue instead of settling early.
    const unattended = this.kernel.services.tryGet<UnattendedService>("unattended");
    if (unattended?.isActiveForSession(sessionId)) {
      const reachedStop =
        summary.status === "error" ||
        Boolean(summary.interrupted) ||
        outcomeState === "done" ||
        outcomeState === "can_close" ||
        outcomeState === "blocked";
      if (!reachedStop) {
        return;
      }
    }

    tracker.pendingSessions.delete(sessionId);
    this.sessionToRunId.delete(sessionId);

    const isError =
      summary.status === "error" ||
      (Boolean(summary.lastError) && !summary.interrupted) ||
      outcomeState === "blocked";
    const errorSummary = summary.lastError ?? summary.outcome?.summary;

    const updatedItems = tracker.run.items.map((it) =>
      it.sessionId === sessionId
        ? {
            ...it,
            outcome: outcomeState ?? (isError ? "failed" : "done"),
            ...(isError && errorSummary ? { error: errorSummary } : {}),
          }
        : it,
    );
    tracker.run = {
      ...tracker.run,
      items: updatedItems,
    };

    if (outcomeState === "needs_user") {
      const title = `${tracker.automation.name} · 需要处理`;
      const message = summary.outcome?.summary ?? "自动化会话需要您的处理";
      this.kernel.events.emit("app.notice", {
        title,
        message,
        tone: "warning",
      });
      const notifications = this.kernel.services.tryGet<NotificationService>(
        NOTIFICATION_SERVICE_NAME,
      );
      if (notifications) {
        void notifications
          .notify({
            source: "automation",
            title,
            message,
            tone: "warning",
            level: "needs-user",
            attentionKind: "outcome",
            attentionId: `outcome:${sessionId}`,
            navigate: { kind: "session", sessionId },
          })
          .catch(() => {});
      }
    }

    // Finished cleanly: archive so routine runs don't pile up in the sidebar. The
    // non-forced archive re-checks delivery, so sessions with undelivered work stay.
    if (outcomeState === "done" || outcomeState === "can_close") {
      await this.sessions.archiveSession(sessionId, { whenSettled: true }).catch(() => {});
    }

    if (!tracker.dispatching && tracker.pendingSessions.size === 0) {
      const anyError = updatedItems.some(
        (it) => it.error !== undefined || it.outcome === "failed" || it.outcome === "blocked",
      );
      await this.finalizeRun(
        tracker,
        anyError || isError ? "error" : "ok",
        anyError || isError ? (errorSummary ?? "Session ended with error") : undefined,
      );
    }
  }

  private async handleRunTimeout(tracker: ActiveRunTracker): Promise<void> {
    if (tracker.settled) return;
    const sessionIdsToAbort = [...tracker.pendingSessions];
    const finalized = this.finalizeRun(
      tracker,
      "timeout",
      `Run exceeded timeout of ${tracker.automation.policy.runTimeoutMinutes} minutes`,
    );
    for (const sid of sessionIdsToAbort) {
      try {
        await this.sessions.abort(sid, { interruptedBy: { kind: "automation" } });
      } catch {
        // Best-effort abort
      }
    }
    await finalized;
  }

  async cancelRun(runId: string): Promise<AutomationRunRecord> {
    const tracker = this.activeRuns.get(runId);
    if (!tracker) {
      const autoStore = this.getAutomationStore();
      const existing = autoStore
        ? await autoStore.getRun(runId)
        : (() => {
            for (const runs of this.memoryRuns.values()) {
              const match = runs.find((r) => r.id === runId);
              if (match) return match;
            }
            return undefined;
          })();
      if (!existing) {
        throw new Error(`Automation run "${runId}" not found`);
      }
      if (existing.status === "running") {
        for (const sid of existing.sessionIds) {
          try {
            await this.sessions.abort(sid, { interruptedBy: { kind: "automation" } });
          } catch {
            // Best-effort abort
          }
        }
        const cancelled: AutomationRunRecord = {
          ...existing,
          status: "cancelled",
          finishedAt: this.clock.now(),
        };
        await this.persistRun(cancelled);
        this.kernel.events.emit(AUTOMATION_RUN_FINISHED_TOPIC, cancelled);
        const auto = this.automations.get(existing.automationId);
        if (auto) {
          this.kernel.events.emit(AUTOMATION_UPDATED_TOPIC, auto);
        }
        return cancelled;
      }
      return existing;
    }
    const sessionIdsToAbort = [...tracker.pendingSessions];
    const finalized = this.finalizeRun(tracker, "cancelled");
    for (const sid of sessionIdsToAbort) {
      try {
        await this.sessions.abort(sid, { interruptedBy: { kind: "automation" } });
      } catch {
        // Best-effort abort
      }
    }
    return finalized;
  }

  private async finalizeRun(
    tracker: ActiveRunTracker,
    status: AutomationRunStatus,
    error?: string,
    options?: { readonly skipUsageDrain?: boolean },
  ): Promise<AutomationRunRecord> {
    if (tracker.settled) {
      return tracker.run;
    }
    tracker.settled = true;

    if (!options?.skipUsageDrain) {
      await this.usageQueue;
    }

    if (tracker.timeoutHandle !== undefined) {
      this.clock.clearTimeout(tracker.timeoutHandle);
      tracker.timeoutHandle = undefined;
    }

    for (const sid of tracker.sessionIds) {
      this.sessionToRunId.delete(sid);
    }
    for (const sid of tracker.attributedSessionIds) {
      this.sessionToRunId.delete(sid);
    }
    tracker.pendingSessions.clear();

    this.activeRuns.delete(tracker.run.id);
    const activeSet = this.activeRunsByAutomation.get(tracker.automation.id);
    if (activeSet) {
      activeSet.delete(tracker.run.id);
      if (activeSet.size === 0) {
        this.activeRunsByAutomation.delete(tracker.automation.id);
      }
    }

    const finishedAt = this.clock.now();
    const finalRun: AutomationRunRecord = {
      ...tracker.run,
      status,
      finishedAt,
      ...(tracker.tokens > 0 ? { tokens: tracker.tokens } : {}),
      ...(tracker.inputTokens > 0 ? { inputTokens: tracker.inputTokens } : {}),
      ...(tracker.outputTokens > 0 ? { outputTokens: tracker.outputTokens } : {}),
      ...(tracker.cacheReadTokens > 0 ? { cacheReadTokens: tracker.cacheReadTokens } : {}),
      ...(tracker.cacheWriteTokens > 0 ? { cacheWriteTokens: tracker.cacheWriteTokens } : {}),
      ...(error !== undefined ? { error } : {}),
    };
    tracker.run = finalRun;
    await this.persistRun(finalRun);

    // Update automation state (consecutive failures, auto-pause, lastRunId)
    const currentAuto = this.automations.get(tracker.automation.id);
    let autoPausedNow = false;
    let nextConsecutiveFailures = currentAuto?.state.consecutiveFailures ?? 0;
    if (currentAuto && finalRun.trigger !== "dryRun") {
      let consecutiveFailures = currentAuto.state.consecutiveFailures;
      let enabled = currentAuto.enabled;
      let pausedReason = currentAuto.state.pausedReason;
      let nextRunAt = currentAuto.state.nextRunAt;
      let completedAt = currentAuto.state.completedAt;
      const isUserOnce =
        currentAuto.trigger.kind === "once" && !currentAuto.metadata?.ownerSessionId;

      if (status === "ok") {
        consecutiveFailures = 0;
        if (pausedReason === "failures") {
          pausedReason = undefined;
        }
        if (isUserOnce) {
          enabled = false;
          nextRunAt = undefined;
          pausedReason = undefined;
          completedAt = finishedAt;
        }
      } else if (
        status === "skipped" &&
        (finalRun.skipReason === "no_items" || finalRun.skipReason === "active_sessions_full")
      ) {
        if (isUserOnce) {
          completedAt = undefined;
        }
        // A clean source poll that simply found no new items (or hit active session cap)
        // proves the source itself recovered; reset poll-stage failures so transient
        // hiccups neither linger in attention nor accumulate into an auto-pause.
        if (currentAuto.source && (consecutiveFailures > 0 || pausedReason === "failures")) {
          const recentRuns = await this.listRuns(currentAuto.id, {
            limit: MAX_RUNS_PER_AUTOMATION,
          });
          const prevTerminal = recentRuns.find(
            (r) =>
              r.id !== finalRun.id &&
              (r.status === "ok" || r.status === "error" || r.status === "timeout"),
          );
          if (
            !prevTerminal ||
            prevTerminal.status === "ok" ||
            isSourcePollStageFailure(currentAuto, prevTerminal)
          ) {
            consecutiveFailures = 0;
            if (pausedReason === "failures") {
              pausedReason = undefined;
            }
          }
        }
      } else if (status === "error" || status === "timeout") {
        if (isUserOnce) {
          completedAt = undefined;
        }
        consecutiveFailures += 1;
        if (consecutiveFailures >= currentAuto.policy.maxConsecutiveFailures) {
          autoPausedNow = true;
          enabled = false;
          pausedReason = "failures";
          nextRunAt = undefined;
          const pauseTitle = `自动化「${currentAuto.name}」已自动暂停`;
          const pauseBody = `连续失败 ${consecutiveFailures} 次${error ? `：${error}` : ""}`;
          this.kernel.events.emit("app.notice", {
            title: pauseTitle,
            message: pauseBody,
            tone: "warning",
          });
          const notifications = this.kernel.services.tryGet<NotificationService>(
            NOTIFICATION_SERVICE_NAME,
          );
          if (notifications) {
            void notifications
              .notify({
                source: "automation",
                title: pauseTitle,
                message: pauseBody,
                tone: "danger",
                level: "error",
                attentionKind: "automation-error",
                attentionId: `automation-error:${currentAuto.id}`,
                code: error ? "automation.autoPausedWithError" : "automation.autoPaused",
                params: {
                  name: currentAuto.name,
                  count: consecutiveFailures,
                  ...(error ? { error } : {}),
                },
                ...(finalRun.sessionIds.length === 1
                  ? { navigate: { kind: "session" as const, sessionId: finalRun.sessionIds[0]! } }
                  : {}),
              })
              .catch(() => {});
          }
        }
      } else if (isUserOnce) {
        completedAt = undefined;
      }

      nextConsecutiveFailures = consecutiveFailures;
      const updatedAuto: AutomationRecord = {
        ...currentAuto,
        enabled,
        updatedAt: finishedAt,
        state: {
          ...currentAuto.state,
          lastRunId: finalRun.id,
          consecutiveFailures,
          ...(nextRunAt !== undefined ? { nextRunAt } : { nextRunAt: undefined }),
          ...(pausedReason !== undefined ? { pausedReason } : { pausedReason: undefined }),
          ...(completedAt !== undefined ? { completedAt } : { completedAt: undefined }),
        },
      };
      if (completedAt === undefined) {
        delete (updatedAuto.state as { completedAt?: number }).completedAt;
      }
      await this.persistAutomation(updatedAuto);
    }

    this.kernel.events.emit(AUTOMATION_RUN_FINISHED_TOPIC, finalRun);
    if (finalRun.trigger !== "dryRun") {
      await this.retireFiredReminder(tracker.automation.id);
    }
    if (currentAuto && finalRun.trigger !== "dryRun") {
      if (status === "skipped") {
        this.notifyOnceSkipped(currentAuto, finalRun);
      } else if (status === "ok") {
        void this.sendPolicyNotification(currentAuto, "finished", `Run ${finalRun.id} succeeded`, {
          code: "automation.runSucceeded",
          params: { name: currentAuto.name },
        });
      } else if (
        !autoPausedNow &&
        (status === "error" || status === "timeout") &&
        error !== "budget_run_exceeded" &&
        !(nextConsecutiveFailures < 2 && isTransientSourcePollFailure(currentAuto, finalRun))
      ) {
        const isTimeout = status === "timeout";
        const code = isTimeout
          ? error
            ? "automation.runTimedOutWithError"
            : "automation.runTimedOut"
          : error
            ? "automation.runFailedWithError"
            : "automation.runFailed";
        void this.sendPolicyNotification(
          currentAuto,
          "failed",
          `Run ${finalRun.id} ${status}${error ? `: ${error}` : ""}`,
          {
            code,
            params: {
              name: currentAuto.name,
              ...(error ? { error } : {}),
            },
            attentionKind: "automation-error",
            attentionId: `automation-error:${currentAuto.id}`,
            ...(finalRun.sessionIds.length === 1
              ? { navigate: { kind: "session" as const, sessionId: finalRun.sessionIds[0]! } }
              : {}),
          },
        );
      }
    }
    tracker.resolveCompletion(finalRun);

    // Dequeue pending trigger if overlap === "queue"
    const queued = this.queuedTrigger.get(tracker.automation.id);
    if (queued) {
      this.queuedTrigger.delete(tracker.automation.id);
      const latest = this.automations.get(tracker.automation.id);
      if (latest?.enabled) {
        if (
          !(
            latest.action.kind === "command" &&
            latest.action.command === "secretary.wake" &&
            this.isSecretaryDisabled()
          )
        ) {
          void this.triggerRun(latest.id, { trigger: queued });
        }
      }
    }

    return finalRun;
  }

  /**
   * Compatibility projection for legacy `schedule.*` callers.
   */
  toLegacySchedule(auto: AutomationRecord): LegacyScheduledTask {
    const cwd = auto.scope.kind === "project" ? auto.scope.cwd : "";
    const prompt = auto.action.kind === "prompt" ? auto.action.prompt : "";
    const intervalSeconds = auto.trigger.kind === "interval" ? auto.trigger.everySeconds : 3600;
    let model: { id: string; provider?: string } | undefined;
    if (auto.action.kind === "prompt" && auto.action.model) {
      const parsed = parseModelSpecString(auto.action.model);
      if (parsed.modelRef) {
        model = {
          id: parsed.modelRef.id,
          ...(parsed.modelRef.provider ? { provider: parsed.modelRef.provider } : {}),
        };
      }
    }
    return {
      id: auto.id,
      name: auto.name,
      cwd,
      prompt,
      intervalSeconds,
      enabled: auto.enabled,
      ...(model ? { model } : {}),
      createdAt: auto.createdAt,
      ...(auto.state.nextRunAt !== undefined ? { nextRunAt: auto.state.nextRunAt } : {}),
    };
  }
}
