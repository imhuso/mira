import {
  mapPlanThreadStateToUserStatus,
  type AgentAttention,
  type TeamPlanThreadState,
  type TeamUserStatus,
} from "@mira/ui-api";
import type { TFunction } from "i18next";
import {
  isAgentReportedEarly,
  isAgentRetiredAfterCompletion,
  isAgentStalled,
  type AgentRecordView,
  type TeamAlertView,
  type TeamRunView,
} from "../../store/agent-hub-store.ts";
import { displayAgentStatus } from "../../lib/agent-queue.ts";
import { formatAgentFailureReason } from "../../lib/inbox-report-format.ts";
import type { StatusTone } from "../ui/status-dot.tsx";

export { mapPlanThreadStateToUserStatus, type TeamUserStatus };

/** User-facing statuses plus the neutral "the lead will handle it" state. */
export type TeamDisplayStatus = TeamUserStatus | "with_lead";

export interface AgentStatusFormatOptions {
  readonly reportedEarly?: boolean;
  readonly stalled?: boolean;
  readonly retired?: boolean;
  /** Shared attention result; decides the badge before any lifecycle state. */
  readonly attention?: AgentAttention | undefined;
}

/**
 * Badge override for items somebody has to act on. A teammate at its step limit is
 * still working while the lead takes over, so it keeps its running badge.
 */
function attentionDisplayStatus(
  attention: AgentAttention | undefined,
): "attention" | "with_lead" | undefined {
  if (attention?.owner === "user") return "attention";
  if (attention?.owner === "lead" && attention.reason !== "hard_cap") return "with_lead";
  return undefined;
}

/**
 * Maps any internal agent state into the canonical user-facing team statuses:
 * `in_progress` (In progress), `attention` (Needs your action), `with_lead` (With the lead),
 * `completed` (Completed), `retired` (Retired), `failed` (Failed).
 * `attention` comes from `useAgentAttentionMap()`, so badges always match the counts.
 */
export function resolveTeamUserStatus(
  agent: Pick<
    AgentRecordView,
    "status" | "reportedEarly" | "deliveryState" | "yieldData" | "error" | "queue"
  >,
  attention?: AgentAttention,
): TeamDisplayStatus {
  const override = attentionDisplayStatus(attention);
  if (override) return override;
  if (isAgentRetiredAfterCompletion(agent)) return "retired";
  switch (displayAgentStatus(agent)) {
    case "running":
    case "queued":
    case "waiting_approval":
      return "in_progress";
    case "idle":
      return "completed";
    default:
      return "failed";
  }
}

/** One plain sentence saying why an item is waiting, and on whom. */
export function formatAttentionReason(
  t: TFunction,
  attention: AgentAttention | undefined,
  options?: { readonly approvalAction?: string | undefined },
): string | undefined {
  if (!attention?.reason || attention.owner === "none") return undefined;
  if (attention.reason === "approval") {
    return options?.approvalAction
      ? t("agentHub.attentionReason.user.approvalAction", { action: options.approvalAction })
      : t("agentHub.attentionReason.user.approval");
  }
  return t(`agentHub.attentionReason.${attention.owner}.${attention.reason}`);
}

/** The role itself cannot do the task, so redispatching it unchanged fails again. */
export function isRoleLimitFailure(
  agent: { readonly status?: string; readonly failureReason?: string } | null | undefined,
): boolean {
  return (
    (agent?.status === "failed" || agent?.status === "error") &&
    (agent.failureReason === "capability" || agent.failureReason === "permission")
  );
}

export function teamUserStatusToDot(userStatus: TeamDisplayStatus): StatusTone {
  switch (userStatus) {
    case "in_progress":
      return "running";
    case "attention":
      return "waiting";
    case "completed":
      return "ok";
    case "with_lead":
    case "retired":
      return "idle";
    case "failed":
      return "error";
  }
}

export function teamUserStatusBadgeClass(userStatus: TeamDisplayStatus): string {
  switch (userStatus) {
    case "in_progress":
      return "bg-[color-mix(in_srgb,var(--info)_12%,transparent)] text-[var(--info)]";
    case "attention":
      return "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]";
    case "completed":
      return "bg-[color-mix(in_srgb,var(--success)_11%,transparent)] text-[var(--success)]";
    case "with_lead":
    case "retired":
      return "bg-[var(--hover)] text-[var(--fg-subtle)]";
    case "failed":
      return "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)]";
  }
}

export function formatTeamUserStatus(
  t: TFunction,
  userStatus: TeamDisplayStatus,
): string {
  return t(`agentHub.userStatus.${userStatus}`);
}

export function planThreadStateToDot(state: TeamPlanThreadState): StatusTone {
  if (state === "queued") return "idle";
  return teamUserStatusToDot(mapPlanThreadStateToUserStatus(state));
}

export function planThreadStateBadgeClass(state: TeamPlanThreadState): string {
  if (state === "queued") {
    return "bg-[var(--hover)] text-[var(--fg-subtle)]";
  }
  return teamUserStatusBadgeClass(mapPlanThreadStateToUserStatus(state));
}

export function formatPlanThreadStatus(
  t: TFunction,
  state: TeamPlanThreadState,
): string {
  return formatTeamUserStatus(t, mapPlanThreadStateToUserStatus(state));
}

export function statusToDot(
  status: AgentRecordView["status"],
  options?: AgentStatusFormatOptions,
): StatusTone {
  const override = attentionDisplayStatus(options?.attention);
  if (override) return teamUserStatusToDot(override);
  if (options?.stalled) return "waiting";
  if (options?.retired) return "idle";
  // Only a still-idle teammate can be followed up for formal delivery; once it has
  // expired/been killed the amber cue never resolves, so it falls back to neutral.
  if (options?.reportedEarly && status === "idle") return "waiting";
  if (status === "running") return "running";
  if (status === "queued") return "idle";
  if (status === "waiting_approval") return "waiting";
  if (status === "failed") return "error";
  if (status === "idle") return "ok";
  return "idle";
}

export function resolveAgentTone(
  agent: Pick<
    AgentRecordView,
    "status" | "reportedEarly" | "deliveryState" | "yieldData" | "stalled" | "error" | "queue"
  >,
  alert?: Pick<TeamAlertView, "rule"> | null,
  attention?: AgentAttention,
): StatusTone {
  return statusToDot(displayAgentStatus(agent), {
    reportedEarly: isAgentReportedEarly(agent),
    stalled: isAgentStalled(agent, alert),
    retired: isAgentRetiredAfterCompletion(agent),
    attention,
  });
}

export function formatAgentStatus(
  t: TFunction,
  status: AgentRecordView["status"],
  options?: AgentStatusFormatOptions,
): string {
  const override = attentionDisplayStatus(options?.attention);
  if (override) return formatTeamUserStatus(t, override);
  if (options?.stalled) return t("agentHub.status.stalled");
  if (options?.retired) return t("agentHub.status.retired");
  if (options?.reportedEarly) return t("agentHub.status.reportedEarly");
  switch (status) {
    case "queued":
      return t("agentHub.status.queued");
    case "running":
      return t("agentHub.status.running");
    case "waiting_approval":
      return t("agentHub.status.waiting_approval");
    case "idle":
      return t("agentHub.status.idle");
    case "aborted":
      return t("agentHub.status.aborted");
    case "expired":
      return t("agentHub.status.expired");
    case "failed":
      return t("agentHub.status.failed");
    case "killed":
      return t("agentHub.status.killed");
  }
}

export function formatTeamRunStatus(
  t: TFunction,
  status: TeamRunView["status"],
): string {
  switch (status) {
    case "running":
      return t("inspector.teamStatusRunning");
    case "waiting_gate":
      return t("inspector.teamStatusWaitingGate");
    case "completed":
      return t("inspector.teamStatusCompleted");
    case "blocked":
      return t("inspector.teamStatusBlocked");
    case "aborted":
      return t("inspector.teamStatusAborted");
  }
}

export function statusBadgeClass(
  status: AgentRecordView["status"],
  options?: AgentStatusFormatOptions,
): string {
  const override = attentionDisplayStatus(options?.attention);
  if (override) return teamUserStatusBadgeClass(override);
  if (options?.retired) {
    return "bg-[var(--hover)] text-[var(--fg-subtle)]";
  }
  if (options?.stalled || options?.reportedEarly) {
    return "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]";
  }
  switch (status) {
    case "waiting_approval":
      return "bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] text-[var(--warning)]";
    case "failed":
      return "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)]";
    case "aborted":
      return "bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] text-[var(--warning)]";
    case "running":
    case "queued":
      return "bg-[color-mix(in_srgb,var(--info)_12%,transparent)] text-[var(--info)]";
    case "idle":
      return "bg-[color-mix(in_srgb,var(--success)_11%,transparent)] text-[var(--success)]";
    default:
      return "bg-[var(--hover)] text-[var(--fg-subtle)]";
  }
}

export function formatDurationShort(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  if (sec < 60) return `${sec.toFixed(0)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  if (min < 60) return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

export function formatRelativeAge(
  ts: number,
  now: number,
  t: TFunction,
): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 10) {
    return t("agentHub.metrics.justNow");
  }
  if (diffSec < 60) {
    return t("agentHub.metrics.secondsAgo", { count: diffSec });
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return t("agentHub.metrics.minutesAgo", { count: diffMin });
  }
  const diffHr = Math.floor(diffMin / 60);
  return t("agentHub.metrics.hoursAgo", { count: diffHr });
}

export function cleanAssignmentText(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, "$1")
    .replace(/(^|\n)\s*[-*+]\s+/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatFriendlyAgentError(
  rawError: string | undefined,
  t: TFunction,
  status?: AgentRecordView["status"],
): { readonly summary: string; readonly tooltip?: string } {
  const trimmed = rawError?.trim();
  const localized = formatAgentFailureReason(trimmed, status ?? "failed", t);
  return {
    summary: localized,
    ...(trimmed ? { tooltip: trimmed } : {}),
  };
}

/**
 * Localized structured failure cause of a failed teammate, or `undefined` when there is
 * none (older records) or the value is unknown to this client; raw values are never shown.
 */
export function formatStructuredFailureReason(
  t: TFunction,
  agent: { readonly status?: string; readonly failureReason?: string } | null | undefined,
): string | undefined {
  if (!agent?.failureReason) return undefined;
  if (agent.status !== "failed" && agent.status !== "error") return undefined;
  return t(`agentHub.failureReason.${agent.failureReason}`, { defaultValue: "" }) || undefined;
}

export function formatIsolationStatus(
  t: TFunction,
  status: NonNullable<AgentRecordView["isolation"]>["status"],
): string {
  return t(`agentHub.isolationStatus.${status}`);
}
