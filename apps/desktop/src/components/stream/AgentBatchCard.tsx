import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronRight,
  Coins,
  GitBranch,
  MessageSquare,
  Square,
  X,
} from "lucide-react";
import type { TFunction } from "i18next";
import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { cn } from "../../lib/cn.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import {
  getLocalizedRoleLabel,
  stripRedundantRolePrefix,
  type RoleLabelLookup,
} from "../../lib/role-display.ts";
import {
  parseAgentModelSwitch,
  parseAgentTermination,
  type AgentModelSwitchView,
  type AgentTerminationView,
} from "../../lib/agent-reasons.ts";
import { ModelSwitchNote } from "../agent-hub/ModelSwitchNote.tsx";
import {
  formatAgentReason,
  humanizeReportNoticeText,
  isReportFailureOrInterruptStatus,
  parseYieldData,
} from "../../lib/inbox-report-format.ts";
import { formatFieldsPreview } from "../../lib/report-fields.ts";
import { stripSubagentPromptBoilerplate } from "../../lib/prompt-display.ts";
import { extractToolOutput } from "../../lib/tool-display.ts";
import {
  isAgentEffectivelyActive,
  isAgentReportedEarly,
  isAgentRetiredAfterCompletion,
  isAgentStalled,
  isUserAttention,
  useAgentAttentionMap,
  useAgentHubStore,
  type AgentRecordView,
} from "../../store/agent-hub-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import {
  formatAgentStatus,
  formatAttentionReason,
  statusBadgeClass,
  statusToDot,
} from "../agent-hub/agent-hub-format.ts";
import {
  agentNeedsApproval,
  countAgentPhases,
  displayAgentStatus,
  formatAgentCounts,
  formatQueueReason,
} from "../../lib/agent-queue.ts";
import { AgentQueueTrigger, QueueWaited } from "../agent-hub/AgentQueueDetails.tsx";
import { HeavyWaitTrigger } from "../agent-hub/HeavyWaitDetails.tsx";
import { formatHeavyWait } from "../../lib/heavy-wait.ts";
import {
  resolveBatchRoleVisualMeta,
  resolveRoleVisualMeta,
} from "../settings/role-types.ts";
import { Button } from "../ui/button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  AgentFollowUpDisclosure,
  AgentRecoveryActions,
} from "./AgentRecoveryActions.tsx";
import { ReportTruncationNote, StructuredYieldBody } from "./StructuredYieldBody.tsx";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";

export interface AgentBatchEntry {
  readonly agentId?: string;
  readonly childSessionId?: string;
  readonly name: string;
  readonly role: string;
  readonly status?: AgentRecordView["status"];
  readonly model?: string;
  readonly summary?: string;
  readonly assignment?: string;
  readonly yieldData?: unknown;
  readonly error?: string;
  readonly reportedEarly?: boolean;
  readonly deliveryState?: "pending" | "reported_early" | "delivered";
  readonly stalled?: boolean;
  readonly stallReason?: string;
  readonly stalledReason?: string;
  readonly reasonText?: string;
  readonly interruptReason?: string;
  readonly continuable?: boolean;
  readonly continuationCount?: number;
  readonly termination?: AgentTerminationView;
  readonly modelSwitch?: AgentModelSwitchView;
}

const VALID_AGENT_STATUSES = new Set<AgentRecordView["status"]>([
  "queued",
  "running",
  "waiting_approval",
  "idle",
  "aborted",
  "expired",
  "failed",
  "killed",
]);

function parseAgentStatus(value: unknown): AgentRecordView["status"] | undefined {
  if (typeof value === "string" && VALID_AGENT_STATUSES.has(value as AgentRecordView["status"])) {
    return value as AgentRecordView["status"];
  }
  return undefined;
}

/**
 * Unwrap a `task` tool output into a JSON record when possible.
 * Runtime tool results arrive as `{ content: [{ type: "text", text: "{\"batchId\":...,\"agents\":[...]}" }] }`,
 * plain JSON strings, or already-parsed objects.
 */
export function parseTaskToolOutput(output: unknown): Record<string, unknown> | undefined {
  if (!output) return undefined;
  if (typeof output === "object" && !Array.isArray(output)) {
    const rec = output as Record<string, unknown>;
    if (
      Array.isArray(rec.agents) ||
      typeof rec.agentId === "string" ||
      typeof rec.childSessionId === "string"
    ) {
      return rec;
    }
  }
  const text = extractToolOutput(output).text.trim();
  if (!text.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON text output (e.g. error string)
  }
  return undefined;
}

function extractTaskAssignment(
  taskItem: Record<string, unknown> | undefined,
  inputObj: Record<string, unknown> | undefined,
): string | undefined {
  const candidates = [taskItem?.task, taskItem?.prompt, inputObj?.prompt, inputObj?.task];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      return c.trim();
    }
  }
  return undefined;
}

export function buildAgentBatchEntries(tc: {
  readonly id: string;
  readonly status: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly error?: string;
  readonly progress?: {
    readonly kind?: string;
    readonly agentId?: string;
    readonly summary?: string;
  };
}): AgentBatchEntry[] {
  const sub = tc.progress?.kind === "subagent" ? tc.progress : undefined;
  const inputObj =
    tc.input && typeof tc.input === "object" && !Array.isArray(tc.input)
      ? (tc.input as Record<string, unknown>)
      : undefined;
  const outputObj = parseTaskToolOutput(tc.output);

  const outputAgents = Array.isArray(outputObj?.agents)
    ? outputObj.agents.filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
      )
    : [];
  const outputAgentId = typeof outputObj?.agentId === "string" ? outputObj.agentId : undefined;
  const childSessionId =
    typeof outputObj?.childSessionId === "string" ? outputObj.childSessionId : undefined;
  const createdAgentId = sub?.agentId || outputAgentId || undefined;
  const hasCreationEvidence = Boolean(createdAgentId || childSessionId || outputAgents.length > 0);
  const failedCall = tc.status === "error" || tc.status === "interrupted";
  // A rejected dispatch never created a teammate; only the tool row reports it.
  if (!hasCreationEvidence && (failedCall || (outputObj && tc.status !== "running"))) return [];

  const entries: AgentBatchEntry[] = [];
  if (outputAgents.length > 0) {
    const inputTasks: readonly unknown[] = Array.isArray(inputObj?.tasks) ? inputObj.tasks : [];
    // Match by name first: with partial creation, output indexes no longer line up with input.
    const namedTasks = outputAgents.map((a) => {
      const name = typeof a.name === "string" ? a.name.trim() : "";
      if (!name) return undefined;
      return inputTasks.find(
        (task): task is Record<string, unknown> =>
          Boolean(task) &&
          typeof task === "object" &&
          typeof (task as Record<string, unknown>).name === "string" &&
          ((task as Record<string, unknown>).name as string).trim() === name,
      );
    });
    for (let idx = 0; idx < outputAgents.length; idx++) {
      const a = outputAgents[idx]!;
      const indexed = inputTasks[idx];
      const inputTask =
        namedTasks[idx] ??
        (indexed && typeof indexed === "object" && !namedTasks.some((task) => task === indexed)
          ? (indexed as Record<string, unknown>)
          : undefined);
      const parsedStatus = parseAgentStatus(a.status);
      const assignment = extractTaskAssignment(inputTask, inputObj);
      const termination = parseAgentTermination(a.termination);
      const modelSwitch = parseAgentModelSwitch(a.modelSwitch);
      entries.push({
        ...(typeof a.id === "string" ? { agentId: a.id } : {}),
        ...(typeof a.childSessionId === "string" ? { childSessionId: a.childSessionId } : {}),
        name:
          typeof a.name === "string" && a.name.trim()
            ? a.name.trim()
            : typeof a.id === "string"
              ? a.id
              : "task",
        role: typeof a.role === "string" && a.role.trim() ? a.role.trim() : "task",
        ...(parsedStatus ? { status: parsedStatus } : {}),
        ...(typeof a.model === "string" && a.model.trim() ? { model: a.model.trim() } : {}),
        ...(a.yieldData !== undefined ? { yieldData: a.yieldData } : {}),
        ...(typeof a.error === "string" && a.error.trim() ? { error: a.error.trim() } : {}),
        ...(typeof a.reportedEarly === "boolean" ? { reportedEarly: a.reportedEarly } : {}),
        ...(a.deliveryState === "pending" ||
        a.deliveryState === "reported_early" ||
        a.deliveryState === "delivered"
          ? { deliveryState: a.deliveryState }
          : {}),
        ...(typeof a.stalled === "boolean" ? { stalled: a.stalled } : {}),
        ...(typeof a.stallReason === "string" && a.stallReason.trim()
          ? { stallReason: a.stallReason.trim() }
          : {}),
        ...(typeof a.stalledReason === "string" && a.stalledReason.trim()
          ? { stalledReason: a.stalledReason.trim() }
          : {}),
        ...(typeof a.reasonText === "string" && a.reasonText.trim()
          ? { reasonText: a.reasonText.trim() }
          : {}),
        ...(typeof a.interruptReason === "string" && a.interruptReason.trim()
          ? { interruptReason: a.interruptReason.trim() }
          : {}),
        ...(typeof a.continuable === "boolean" ? { continuable: a.continuable } : {}),
        ...(typeof a.continuationCount === "number" && a.continuationCount > 0
          ? { continuationCount: a.continuationCount }
          : {}),
        ...(termination ? { termination } : {}),
        ...(modelSwitch ? { modelSwitch } : {}),
        ...(assignment ? { assignment } : {}),
      });
    }
    return entries;
  }

  // Failed calls with creation evidence only show the teammate that was really created.
  if (Array.isArray(inputObj?.tasks) && !(failedCall && hasCreationEvidence)) {
    const fallbackStatus: AgentRecordView["status"] =
      tc.status === "running" ? "running" : "idle";
    const singleSubAgentId = inputObj.tasks.length === 1 ? createdAgentId : undefined;
    inputObj.tasks.forEach((item, idx) => {
      if (!item || typeof item !== "object") return;
      const tItem = item as Record<string, unknown>;
      const assignment = extractTaskAssignment(tItem, undefined);
      entries.push({
        ...(singleSubAgentId ? { agentId: singleSubAgentId } : {}),
        name:
          typeof tItem.name === "string" && tItem.name.trim()
            ? tItem.name.trim()
            : `task-${idx + 1}`,
        role: typeof tItem.agent === "string" && tItem.agent.trim() ? tItem.agent.trim() : "task",
        status: fallbackStatus,
        ...(assignment ? { assignment } : {}),
        ...(typeof tc.error === "string" && tc.error.trim() ? { error: tc.error.trim() } : {}),
      });
    });
    return entries;
  }

  const soleTask =
    Array.isArray(inputObj?.tasks) && inputObj.tasks.length === 1
      ? (inputObj.tasks[0] as Record<string, unknown> | null)
      : undefined;
  const source = soleTask ?? inputObj;
  const role =
    typeof source?.role === "string" && source.role.trim()
      ? source.role.trim()
      : typeof source?.agent === "string" && source.agent.trim()
        ? source.agent.trim()
        : "task";
  const agentId = createdAgentId ?? (childSessionId ? undefined : tc.id);
  const summary = sub?.summary ?? (typeof tc.error === "string" ? tc.error : undefined);
  const parsedStatus = parseAgentStatus(outputObj?.status);
  const status: AgentRecordView["status"] =
    parsedStatus ?? (tc.status === "running" ? "running" : failedCall ? "failed" : "idle");
  const assignment = extractTaskAssignment(soleTask ?? undefined, inputObj);
  entries.push({
    ...(agentId ? { agentId } : {}),
    name:
      typeof source?.name === "string" && source.name.trim()
        ? source.name.trim()
        : Array.isArray(inputObj?.tasks) && !soleTask
          ? (agentId ?? role)
          : role,
    role,
    status,
    ...(childSessionId ? { childSessionId } : {}),
    ...(typeof outputObj?.model === "string" ? { model: outputObj.model } : {}),
    ...(outputObj?.yieldData !== undefined ? { yieldData: outputObj.yieldData } : {}),
    ...(typeof outputObj?.error === "string" ? { error: outputObj.error } : {}),
    ...(summary ? { summary } : {}),
    ...(assignment ? { assignment } : {}),
  });
  return entries;
}

function formatElapsed(startedAt: number, endedAt?: number, now = Date.now()): string {
  const ms = Math.max(0, (endedAt ?? now) - startedAt);
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

const LiveAgentElapsed = memo(function LiveAgentElapsed({
  startedAt,
  endedAt,
  active,
}: {
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly active: boolean;
}) {
  const shouldTick = active && endedAt === undefined;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    if (!shouldTick) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [shouldTick, startedAt, endedAt]);

  return <>{formatElapsed(startedAt, endedAt, now)}</>;
});

function formatYieldFirstLine(
  yieldData: unknown,
  t: TFunction,
  roleLabels: RoleLabelLookup,
): string | undefined {
  const parsed = parseYieldData(yieldData);
  if (!parsed) return undefined;
  if (parsed.kind === "structured") {
    const text = parsed.primaryText ?? formatFieldsPreview(parsed.fields, t, roleLabels);
    return text.trim().split(/\r?\n/)[0]?.slice(0, 120) || undefined;
  }
  return parsed.content.trim().split(/\r?\n/)[0]?.slice(0, 120) || undefined;
}

function formatIsolationStatus(
  t: TFunction,
  status: NonNullable<AgentRecordView["isolation"]>["status"],
): string {
  switch (status) {
    case "active":
      return t("agentHub.isolationStatus.active");
    case "patch_ready":
      return t("agentHub.isolationStatus.patch_ready");
    case "retained":
      return t("agentHub.isolationStatus.retained");
    case "applied":
      return t("agentHub.isolationStatus.applied");
    case "discarded":
      return t("agentHub.isolationStatus.discarded");
    case "conflict":
      return t("agentHub.isolationStatus.conflict");
    case "no_changes":
      return t("agentHub.isolationStatus.no_changes");
  }
}

/** True when a frozen verdict's model differs from the agent's latest top-level served/configured model (e.g. after `/fix` continuation re-routing). */
export function hasDivergedVerdictModel(
  verdict: { readonly vendor?: string; readonly servedModel?: string } | undefined,
  currentModel: string | undefined,
): boolean {
  if (!verdict?.vendor || !verdict.servedModel || !currentModel) return false;
  return verdict.servedModel.trim() !== currentModel.trim();
}

/** Concise verdict summary; appends the frozen verdict vendor when the agent's latest model diverged. */
export function formatAgentVerdictSummary(
  verdict:
    | {
        readonly outcome: string;
        readonly commit?: string;
        readonly treeHash?: string;
        readonly vendor?: string;
        readonly servedModel?: string;
      }
    | undefined,
  currentModel: string | undefined,
): string | undefined {
  if (!verdict) return undefined;
  const ref = verdict.commit
    ? ` @ ${verdict.commit.slice(0, 7)}`
    : verdict.treeHash
      ? ` @ tree:${verdict.treeHash.slice(0, 7)}`
      : "";
  const vendorSuffix = hasDivergedVerdictModel(verdict, currentModel)
    ? ` · ${verdict.vendor}`
    : "";
  return `${verdict.outcome}${ref}${vendorSuffix}`;
}

export const AgentBatchCard = memo(function AgentBatchCard({
  disclosureId,
  entries,
  onOpenSession,
}: {
  readonly disclosureId: string;
  readonly entries: readonly AgentBatchEntry[];
  readonly onOpenSession?: (childSessionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || "").toLowerCase().startsWith("zh");
  // Subscribe only to this batch's own entries so updates in unrelated sessions don't re-render historical cards.
  const liveAgents = useAgentHubStore(
    useShallow((s) =>
      entries.map(
        (entry) =>
          (entry.agentId ? s.agentById[entry.agentId] : undefined) ??
          (entry.childSessionId ? s.agentByChildSession[entry.childSessionId] : undefined),
      ),
    ),
  );
  const liveActivityTexts = useAgentHubStore(
    useShallow((s) =>
      entries.map((entry) => {
        const id =
          (entry.agentId ? s.agentById[entry.agentId]?.id : undefined) ??
          (entry.childSessionId ? s.agentByChildSession[entry.childSessionId]?.id : undefined);
        return id ? s.activityByAgentId[id]?.text : undefined;
      }),
    ),
  );
  const entryAlerts = useAgentHubStore(
    useShallow((s) =>
      entries.map((entry) => {
        const id =
          (entry.agentId ? s.agentById[entry.agentId]?.id : undefined) ??
          (entry.childSessionId ? s.agentByChildSession[entry.childSessionId]?.id : undefined) ??
          entry.agentId;
        return id ? s.alerts.find((al) => al.agentId === id) : undefined;
      }),
    ),
  );
  const attentionById = useAgentAttentionMap();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const stopAgent = useAgentHubStore((s) => s.stopAgent);
  const stopAllAgents = useAgentHubStore((s) => s.stopAllAgents);
  const applyIsolation = useAgentHubStore((s) => s.applyIsolation);
  const discardIsolation = useAgentHubStore((s) => s.discardIsolation);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const compact = useLayoutMode() === "compact";

  const { open, toggle } = useStreamDisclosureItem(`agents:${disclosureId}`);
  const rowsPresence = useDisclosurePresence(open);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [followUpKey, setFollowUpKey] = useState<string | null>(null);
  const [busyIsoId, setBusyIsoId] = useState<string | null>(null);
  const [stoppingRowId, setStoppingRowId] = useState<string | null>(null);
  const [stoppingBatch, setStoppingBatch] = useState(false);

  if (entries.length === 0) return null;

  const resolvedRows = entries.map((entry, idx) => {
    const live = liveAgents[idx];
    const key = live?.id ?? entry.agentId ?? `${entry.name}-${idx}`;
    const status = live?.status ?? entry.status ?? "running";
    const statusSubject = {
      status,
      reportedEarly: live?.reportedEarly ?? entry.reportedEarly,
      deliveryState: live?.deliveryState ?? entry.deliveryState,
      yieldData: live?.yieldData ?? entry.yieldData,
      stalled: live?.stalled ?? entry.stalled,
      error: live?.error ?? entry.error,
    };
    const agentAlert = entryAlerts[idx];
    const reportedEarly = isAgentReportedEarly(statusSubject);
    const retired = isAgentRetiredAfterCompletion(statusSubject);
    const stalled = isAgentStalled(statusSubject, agentAlert);
    const active = isAgentEffectivelyActive(statusSubject);
    const rawActivity = live ? (liveActivityTexts[idx] ?? live.lastActivity) : undefined;
    const liveActivity = rawActivity ? humanizeReportNoticeText(rawActivity, isZh) : undefined;
    const attention = live ? attentionById.get(live.id) : undefined;
    return {
      key,
      entry,
      live,
      status,
      reportedEarly,
      retired,
      stalled,
      active,
      agentAlert,
      attention,
      liveActivity,
    };
  });

  const activeCount = resolvedRows.filter((r) => r.active).length;
  const userCount = resolvedRows.filter((r) => isUserAttention(r.attention)).length;
  const phaseText = formatAgentCounts(
    t,
    countAgentPhases(resolvedRows.map((r) => ({ status: r.status, queue: r.live?.queue }))),
  );
  const activeAgentIds = resolvedRows
    .filter((r) => r.active)
    .map((r) => r.live?.id ?? r.entry.agentId)
    .filter((id): id is string => Boolean(id));
  const anyDiffStats = resolvedRows.some(
    (r) => r.live && (r.live.linesAdded > 0 || r.live.linesRemoved > 0),
  );
  const anyReq = resolvedRows.some((r) => Boolean(r.live));
  const anyElapsed = resolvedRows.some((r) => Boolean(r.live));
  const batchRoles = resolvedRows.map((r) => r.live?.role ?? r.entry.role);
  const distinctRoleCount = new Set(
    batchRoles.map((r) => r.trim().toLowerCase()).filter(Boolean),
  ).size;
  const headerVisual = resolveBatchRoleVisualMeta(batchRoles);
  const HeaderIcon = headerVisual.icon;

  return (
    <div
      data-testid="agent-batch-card"
      className={cn(
        "overflow-hidden rounded-xl border bg-[var(--surface-raised)]",
        userCount > 0
          ? "border-[color-mix(in_srgb,var(--warning)_35%,var(--border))]"
          : "border-[var(--border)]",
      )}
    >
      {/* Header bar — 32px; the phase summary wraps below the title when both cannot fit. */}
      <div className="flex min-h-8 flex-wrap items-center gap-x-2 px-3 text-[12px]">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="group/ab flex h-8 min-w-0 flex-[1_1_11rem] cursor-pointer items-center gap-2 text-left"
        >
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-[var(--fg-subtle)] transition duration-[160ms] ease-[var(--ease)] group-hover/ab:text-[var(--fg)]",
              open && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          <HeaderIcon
            className="size-3.5 shrink-0"
            style={{ color: headerVisual.toneVar }}
            strokeWidth={1.5}
          />
          <span className="shrink-0 font-medium tracking-[-0.01em] text-[var(--fg)]">
            {t("agentHub.batchTitle", { count: resolvedRows.length })}
          </span>
          <span
            className={cn(
              "min-w-0 truncate text-[11.5px] text-[var(--fg-subtle)] transition-opacity duration-[160ms]",
              open && "opacity-0",
            )}
          >
            {resolvedRows.map((r) => r.live?.name ?? r.entry.name).join(", ")}
          </span>
          {userCount > 0 && (
            <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--warning)] tabular-nums">
              <AlertTriangle className="size-3 shrink-0" strokeWidth={1.5} />
              <span>{t("agentHub.attentionSummaryBanner", { count: userCount })}</span>
            </span>
          )}
        </button>
        <div className="ml-auto flex min-w-0 items-center gap-2 py-[5px]">
          <span className="tabular-nums text-[11px] text-[var(--fg-subtle)]">
            {activeCount > 0 ? phaseText : t("agentHub.batchDone")}
          </span>
          {activeCount > 0 && activeAgentIds.length > 0 && (
            <button
              type="button"
              disabled={stoppingBatch}
              onClick={() => {
                setStoppingBatch(true);
                void stopAllAgents({ agentIds: activeAgentIds }).finally(() =>
                  setStoppingBatch(false),
                );
              }}
              className="inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--control-bg)] px-2 text-[11px] font-medium text-[var(--fg-muted)] shadow-[var(--shadow-control)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] disabled:opacity-50"
            >
              <Square className="size-2.5 fill-current opacity-80" strokeWidth={1.5} />
              <span>{activeCount > 1 ? t("agentHub.stopAllShort") : t("agentHub.actions.stopShort")}</span>
            </button>
          )}
        </div>
      </div>

      {/* Rows — stable height, zero layout jump */}
      <div
        className="ui-disclosure"
        data-open={open ? "true" : "false"}
        inert={!open || undefined}
      >
      <div className="ui-disclosure-inner">
      {rowsPresence.mounted && (
      <div className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
        {resolvedRows.map(
          ({ key, entry, live, status, reportedEarly, retired, stalled, active, agentAlert, attention, liveActivity }) => {
            const forUser = isUserAttention(attention);
            const withLead = attention?.owner === "lead";
            const statusOpts = { reportedEarly, stalled, retired, attention };
            const role = live?.role ?? entry.role;
            const roleLabel = getLocalizedRoleLabel(role, t, roleLabels);
            const name = live?.name ?? entry.name;
            const targetAgentId = live?.id ?? entry.agentId;
            const queue = live?.queue;
            const shownStatus = displayAgentStatus({ status, queue });
            const dotTone = statusToDot(shownStatus, statusOpts);
            const yieldData = live?.yieldData ?? entry.yieldData;
            const rawError =
              live?.interruptReason ??
              live?.abortReason ??
              live?.error ??
              entry.interruptReason ??
              entry.error;
            const isFailedOrAborted = !retired && isReportFailureOrInterruptStatus(status);
            const localizedError = isFailedOrAborted
              ? formatAgentReason(t, {
                  reasonCode: live?.reasonCode,
                  reasonParams: live?.reasonParams,
                  termination: live ? live.termination : entry.termination,
                  status,
                  error: rawError,
                })
              : rawError;
            const modelName = live?.servedModel ?? live?.model ?? entry.model;
            const modelSwitch = live?.modelSwitch ?? entry.modelSwitch;
            const rawAssignment = (live?.assignment ?? entry.assignment)?.trim();
            const assignment = rawAssignment
              ? stripSubagentPromptBoilerplate(rawAssignment)
              : undefined;
            const parsedYield = parseYieldData(yieldData);
            const stalledHint = stalled
              ? (formatAgentReason(t, {
                  reasonCode: live?.stalled ? live.reasonCode : undefined,
                  reasonParams: live?.reasonParams,
                }) ??
                (agentAlert?.message
                  ? humanizeReportNoticeText(agentAlert.message, isZh)
                  : t("agentHub.attention.stalledFallback")))
              : undefined;
            const verdictModelDiverged = hasDivergedVerdictModel(live?.verdict, modelName);
            const verdictSummary = formatAgentVerdictSummary(live?.verdict, modelName);
            const queuedLine = queue ? (
              <>
                {formatQueueReason(t, queue)} · <QueueWaited queuedAt={queue.queuedAt} />
              </>
            ) : undefined;
            const heavyWait = active ? live?.heavyWait : undefined;
            // Failures and stalls keep their concrete cause; the badge already says who acts.
            const reasonFirst =
              attention?.reason === "conflict" ||
              attention?.reason === "unmerged" ||
              (forUser &&
                (attention?.reason === "approval" || attention?.reason === "hard_cap"));
            const firstLine =
              (reasonFirst ? formatAttentionReason(t, attention) : undefined) ??
              localizedError ??
              (heavyWait ? formatHeavyWait(t, heavyWait) : undefined) ??
              stalledHint ??
              queuedLine ??
              (agentNeedsApproval({ status, queue })
                ? t("agentHub.status.waiting_approval")
                : reportedEarly
                  ? (liveActivity ?? t("agentHub.status.reportedEarlyHint"))
                  : active
                    ? liveActivity
                    : (verdictSummary ??
                      formatYieldFirstLine(yieldData, t, roleLabels) ??
                      entry.summary ??
                      liveActivity));
            const reqDisplay = live
              ? live.requestBudget
                ? t("agentHub.metrics.stepsBudget", {
                    count: live.requestCount,
                    budget: live.requestBudget,
                  })
                : t("agentHub.metrics.steps", { count: live.requestCount })
              : "";
            const childSid = live?.childSessionId ?? entry.childSessionId;
            const iso = live?.isolation;
            const continuationCount = live?.continuationCount ?? entry.continuationCount ?? 0;
            const roundNumber = continuationCount > 0 ? continuationCount + 1 : 1;
            const statusLabel = formatAgentStatus(t, shownStatus, statusOpts);
            const hasDiffStats = Boolean(live && (live.linesAdded > 0 || live.linesRemoved > 0));
            const hasIsoActions = Boolean(
              iso &&
                live &&
                (iso.status === "patch_ready" ||
                  iso.status === "retained" ||
                  iso.status === "conflict"),
            );
            const hasOpenAction = Boolean(childSid && onOpenSession);
            const hasStopAction = Boolean(active && targetAgentId);
            const hasDirectInstruct = Boolean(
              targetAgentId && !isFailedOrAborted && (active || status === "idle"),
            );
            const hasRecoveryActions = Boolean(targetAgentId && isFailedOrAborted);
            const hasMeta = Boolean(
              modelName ||
                (live && live.cost > 0) ||
                iso ||
                hasIsoActions ||
                hasOpenAction ||
                hasStopAction,
            );
            const hasBody = Boolean(localizedError || parsedYield || assignment);
            const hasDetail = hasMeta || hasBody;
            const isExpanded = hasDetail && expandedKey === key;
            const isFollowUpOpen = followUpKey === key;
            const showStatusInDetail = Boolean(firstLine && hasMeta);

            const showRoleBadge =
              name.toLowerCase() !== role.toLowerCase() &&
              name.toLowerCase() !== roleLabel.toLowerCase();
            const displayName = showRoleBadge
              ? stripRedundantRolePrefix(name, roleLabel)
              : name;
            const rowRoleVisual = distinctRoleCount > 1 ? resolveRoleVisualMeta(role) : undefined;
            const RowRoleIcon = rowRoleVisual?.icon;

            const rowContent = (
              <>
                <ChevronRight
                  className={cn(
                    "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
                    !hasDetail && "opacity-0",
                    isExpanded && "rotate-90",
                  )}
                  strokeWidth={1.5}
                />
                <StatusDot tone={dotTone} />
                {RowRoleIcon && rowRoleVisual && (
                  <RowRoleIcon
                    className="size-3 shrink-0 opacity-85"
                    style={{ color: rowRoleVisual.toneVar }}
                    strokeWidth={1.5}
                  />
                )}
                <span
                  className={cn(
                    "truncate text-[12.5px] font-medium text-[var(--fg)]",
                    compact ? "min-w-0 max-w-[60%]" : "max-w-[180px] shrink-0",
                  )}
                >
                  {displayName}
                </span>
                {showRoleBadge && (
                  <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">{roleLabel}</span>
                )}
                {roundNumber > 1 && (
                  <span
                    data-testid="agent-round-badge"
                    className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium tabular-nums text-[var(--fg-muted)]"
                  >
                    {t("agentHub.roundBadge", { round: roundNumber })}
                  </span>
                )}
                {(forUser || withLead || stalled || reportedEarly || retired) && (
                  <span
                    className={cn(
                      "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                      statusBadgeClass(shownStatus, statusOpts),
                    )}
                  >
                    {statusLabel}
                  </span>
                )}
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-[12px]",
                    forUser
                      ? "text-[var(--warning)]"
                      : isFailedOrAborted && !withLead
                        ? "text-[var(--danger)]"
                        : "text-[var(--fg-subtle)]",
                  )}
                >
                  {firstLine ?? statusLabel}
                </span>
                {agentAlert && !stalled && !attention && (
                  <AlertTriangle
                    className="size-3.5 shrink-0 text-[var(--warning)]"
                    strokeWidth={1.5}
                  />
                )}
                {/* Phones have no room for the metric columns; the queue reason matters more. */}
                {anyDiffStats && !compact && (
                  <span className="w-[62px] shrink-0 text-right font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                    {hasDiffStats && live ? (
                      <>
                        {live.linesAdded > 0 && (
                          <span className="text-[var(--success)]">+{live.linesAdded}</span>
                        )}
                        {live.linesAdded > 0 && live.linesRemoved > 0 && " "}
                        {live.linesRemoved > 0 && (
                          <span className="text-[var(--danger)]">−{live.linesRemoved}</span>
                        )}
                      </>
                    ) : null}
                  </span>
                )}
                {anyReq && !compact && (
                  <span className="min-w-[52px] shrink-0 text-right font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                    {reqDisplay}
                  </span>
                )}
                {anyElapsed && !compact && (
                  <span className="w-11 shrink-0 text-right font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                    {live ? (
                      <LiveAgentElapsed
                        startedAt={live.startedAt}
                        endedAt={live.endedAt}
                        active={active}
                      />
                    ) : null}
                  </span>
                )}
              </>
            );

            return (
              <div
                key={key}
                data-agent-status={
                  stalled
                    ? "stalled"
                    : retired
                      ? "retired"
                      : reportedEarly
                        ? "reported_early"
                        : status
                }
                className={cn(
                  forUser && "bg-[color-mix(in_srgb,var(--warning)_7%,transparent)]",
                )}
              >
                <div
                  className={cn(
                    "flex min-h-9 w-full items-center gap-1 pr-2 transition-colors duration-[120ms] ease-[var(--ease)]",
                    // Narrow screens: actions take their own line instead of covering the reason.
                    compact && "flex-wrap",
                    hasDetail && "hover:bg-[var(--hover)]",
                  )}
                >
                  {hasDetail ? (
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedKey((prev) => (prev === key ? null : key))}
                      className={cn(
                        "flex h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 pl-3 pr-1 text-left",
                        compact && "basis-full",
                      )}
                    >
                      {rowContent}
                    </button>
                  ) : (
                    <div
                      className={cn(
                        "flex h-9 min-w-0 flex-1 items-center gap-2 pl-3 pr-1 text-left",
                        compact && "basis-full",
                      )}
                    >
                      {rowContent}
                    </div>
                  )}

                  {/* Direct row-level interventions (zero expand needed, zero layout shift) */}
                  <div
                    className={cn(
                      "flex shrink-0 items-center gap-1",
                      compact && "max-w-full flex-wrap pb-1.5 pl-[34px] empty:hidden",
                    )}
                  >
                    {queue && <AgentQueueTrigger queue={queue} name={name} />}
                    {heavyWait && <HeavyWaitTrigger wait={heavyWait} name={name} />}
                    {hasStopAction && targetAgentId && (
                      <button
                        type="button"
                        disabled={stoppingRowId === targetAgentId}
                        onClick={() => {
                          setStoppingRowId(targetAgentId);
                          void stopAgent(targetAgentId).finally(() => setStoppingRowId(null));
                        }}
                        className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--control-bg)] px-1.5 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:border-[color-mix(in_srgb,var(--danger)_35%,var(--border))] hover:bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] hover:text-[var(--danger)] disabled:opacity-50"
                      >
                        <Square className="size-2.5 fill-current opacity-80" strokeWidth={1.5} />
                        <span>{t("agentHub.actions.stopShort")}</span>
                      </button>
                    )}

                    {hasDirectInstruct && targetAgentId && (
                      <button
                        type="button"
                        aria-expanded={isFollowUpOpen}
                        onClick={() => setFollowUpKey((prev) => (prev === key ? null : key))}
                        className={cn(
                          "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11px] font-medium transition-colors duration-[120ms]",
                          isFollowUpOpen
                            ? "bg-[var(--selected)] text-[var(--fg)]"
                            : "text-[var(--fg-muted)] hover:bg-[var(--surface)] hover:text-[var(--fg)]",
                        )}
                      >
                        <MessageSquare className="size-3 shrink-0" strokeWidth={1.5} />
                        <span>{t("agentHub.actions.instructShort")}</span>
                      </button>
                    )}

                    {hasRecoveryActions && targetAgentId && (
                      <AgentRecoveryActions
                        compact
                        agentId={targetAgentId}
                        agentName={name}
                        role={role}
                        status={status}
                        continuable={live?.continuable ?? entry.continuable}
                        inPlaceRecoverable={live?.inPlaceRecoverable}
                        rawError={rawError}
                        currentModel={modelName}
                        currentEffort={live?.thinkingLevel}
                        followUpOpen={isFollowUpOpen}
                        onToggleFollowUp={() =>
                          setFollowUpKey((prev) => (prev === key ? null : key))
                        }
                      />
                    )}

                    {hasOpenAction && childSid && (
                      <button
                        type="button"
                        onClick={() => onOpenSession!(childSid)}
                        aria-label={t("stream.openSession")}
                        className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--surface)] hover:text-[var(--fg)]"
                      >
                        <span>{t("stream.inboxReport.openSource")}</span>
                        <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.5} />
                      </button>
                    )}
                  </div>
                </div>

                {modelSwitch && (
                  <ModelSwitchNote modelSwitch={modelSwitch} className="pr-3 pb-2 pl-[34px]" />
                )}

                {/* Inline follow-up / instruct input (.ui-disclosure) */}
                {targetAgentId && (hasDirectInstruct || hasRecoveryActions) && (
                  <AgentFollowUpDisclosure
                    open={isFollowUpOpen}
                    agentId={targetAgentId}
                    agentName={name}
                    parentSessionId={live?.parentSessionId ?? activeSessionId ?? undefined}
                    role={role}
                    assignment={assignment}
                    status={status}
                    continuable={live?.continuable ?? entry.continuable}
                    onClose={() => setFollowUpKey(null)}
                  />
                )}

                {/* Inline collapsible detail */}
                {hasDetail && (
                  <div
                    className="ui-disclosure"
                    data-open={isExpanded ? "true" : "false"}
                    inert={!isExpanded || undefined}
                  >
                    <div className="ui-disclosure-inner">
                      <div className="border-t border-[var(--border)] px-3 py-2.5 text-[12px]">
                        {hasMeta && (
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--fg-muted)]">
                            <div className="flex flex-wrap items-center gap-2.5">
                              {showStatusInDetail && (
                                <span
                                  className={cn(
                                    "inline-flex h-[18px] items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                                    statusBadgeClass(shownStatus, statusOpts),
                                  )}
                                >
                                  {statusLabel}
                                </span>
                              )}
                              {modelName && (
                                <ModelIdentityLabel
                                  model={modelName}
                                  effort={live?.thinkingLevel}
                                  iconSize={12}
                                  mono
                                  detailOnHover
                                  className="min-w-0 text-[11px]"
                                  nameClassName="truncate"
                                  vendorClassName="max-w-[88px] truncate"
                                />
                              )}
                              {verdictModelDiverged && live?.verdict?.vendor && (
                                <Tooltip
                                  content={t("agentHub.verdictFrozenModelTooltip", {
                                    model: live.verdict.servedModel ?? live.verdict.vendor,
                                  })}
                                  side="top"
                                >
                                  <span
                                    data-testid="agent-verdict-vendor-badge"
                                    className="inline-flex h-[18px] items-center rounded-[4px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)]"
                                  >
                                    {t("agentHub.verdictVendorBadge", {
                                      vendor: live.verdict.vendor,
                                    })}
                                  </span>
                                </Tooltip>
                              )}
                              {live && live.cost > 0 && (
                                <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                                  <Coins className="size-3 shrink-0 opacity-75" strokeWidth={1.5} />
                                  <span>${live.cost.toFixed(4)}</span>
                                </span>
                              )}
                              {iso && (
                                <span className="inline-flex items-center gap-1.5">
                                  <GitBranch
                                    className="size-3 shrink-0 opacity-75"
                                    strokeWidth={1.5}
                                  />
                                  <span className="font-mono">{iso.branch}</span>
                                  <span className="rounded-[4px] bg-[var(--surface)] px-1.5 py-[1px] text-[10.5px] font-medium text-[var(--fg-subtle)]">
                                    {formatIsolationStatus(t, iso.status)}
                                  </span>
                                </span>
                              )}
                            </div>
                            {(hasIsoActions || hasOpenAction) && (
                              <div className="flex items-center gap-1.5">
                                {hasIsoActions && live && (
                                  <>
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      disabled={busyIsoId === live.id}
                                      onClick={() => {
                                        setBusyIsoId(live.id);
                                        void applyIsolation(live.id).finally(() =>
                                          setBusyIsoId(null),
                                        );
                                      }}
                                    >
                                      <Check className="size-3" strokeWidth={1.75} />
                                      <span>{t("agentHub.applyPatch")}</span>
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      disabled={busyIsoId === live.id}
                                      onClick={() => {
                                        setBusyIsoId(live.id);
                                        void discardIsolation(live.id).finally(() =>
                                          setBusyIsoId(null),
                                        );
                                      }}
                                    >
                                      <X className="size-3" strokeWidth={1.75} />
                                      <span>{t("agentHub.discardPatch")}</span>
                                    </Button>
                                  </>
                                )}
                                {childSid && onOpenSession && (
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => onOpenSession(childSid)}
                                  >
                                    <span>{t("stream.openSession")}</span>
                                    <ArrowUpRight className="size-3" strokeWidth={1.5} />
                                  </Button>
                                )}
                              </div>
                            )}
                          </div>
                        )}

                        {localizedError && (
                          <p
                            className={cn(
                              "whitespace-pre-wrap break-words text-[12px] text-[var(--danger)]",
                              hasMeta && "mt-2",
                            )}
                          >
                            {localizedError}
                          </p>
                        )}

                        {parsedYield && (
                          <StructuredYieldBody
                            parsed={parsedYield}
                            className={cn((hasMeta || localizedError) && "mt-2")}
                          />
                        )}
                        {parsedYield?.truncation && (
                          <ReportTruncationNote
                            truncation={parsedYield.truncation}
                            onOpen={
                              childSid && onOpenSession ? () => onOpenSession(childSid) : undefined
                            }
                            className="mt-1.5 block"
                          />
                        )}

                        {!parsedYield && !localizedError && assignment && (
                          <div
                            className={cn(
                              "max-h-44 overflow-y-auto overscroll-contain whitespace-pre-wrap break-words text-[12px] leading-[18px] text-[var(--fg-muted)]",
                              hasMeta && "mt-2",
                            )}
                          >
                            {assignment}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          },
        )}
      </div>
      )}
      </div>
      </div>
    </div>
  );
});
