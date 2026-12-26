import {
  synthesizeTeamPlan,
  validateTeamPlanInput,
  type TeamContract,
  type TeamPlanManifest,
  type TeamTimelineEvent,
  type TeamTimelineEventKind,
} from "@mira/ui-api";
import { ArrowUpRight, ChevronRight, Layers } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  getLocalizedRoleLabel,
  stripRedundantRolePrefix,
} from "../../lib/role-display.ts";
import {
  isAgentReportedEarly,
  isAgentRetiredAfterCompletion,
  isAgentStalled,
  useAgentAttentionMap,
  useAgentHubStore,
  type AgentRecordView,
} from "../../store/agent-hub-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import {
  cleanAssignmentText,
  formatAgentStatus,
  formatFriendlyAgentError,
  formatPlanThreadStatus,
  planThreadStateBadgeClass,
  planThreadStateToDot,
  statusBadgeClass,
  statusToDot,
} from "../agent-hub/agent-hub-format.ts";
import { displayAgentStatus } from "../../lib/agent-queue.ts";
import { AgentQueueTrigger } from "../agent-hub/AgentQueueDetails.tsx";
import { HeavyWaitTrigger } from "../agent-hub/HeavyWaitDetails.tsx";
import { formatHeavyWait } from "../../lib/heavy-wait.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";
import { SegmentedControl, type SegmentedOption } from "../ui/segmented-control.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";

export type TeamPlanStreamTab = "threads" | "timeline";

const EMPTY_TIMELINE_EVENTS: readonly TeamTimelineEvent[] = [];

/** Includes actions the user took on teammates from the UI or CLI. */
type TimelineKind = TeamTimelineEventKind | "user_action";

export function timelineKindToDot(kind: TimelineKind): StatusTone {
  switch (kind) {
    case "fix":
    case "peer_routed":
      return "waiting";
    case "escalate":
    case "failed":
      return "error";
    case "dispatch":
    case "recheck":
    case "resumed":
      return "running";
    case "yield":
      return "ok";
    case "applied":
      return "done";
    case "contract":
    case "user_action":
      return "idle";
    default:
      return "idle";
  }
}

export function timelineKindBadgeClass(kind: TimelineKind): string {
  switch (kind) {
    case "fix":
      return "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]";
    case "peer_routed":
      return "bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] text-[var(--warning)]";
    case "escalate":
    case "failed":
      return "bg-[color-mix(in_srgb,var(--danger)_14%,transparent)] text-[var(--danger)]";
    case "dispatch":
    case "recheck":
    case "resumed":
      return "bg-[color-mix(in_srgb,var(--info)_12%,transparent)] text-[var(--info)]";
    case "yield":
    case "applied":
      return "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]";
    case "contract":
      return "bg-[color-mix(in_srgb,var(--tone-agent)_14%,transparent)] text-[var(--tone-agent)]";
    case "user_action":
      return "bg-[var(--surface)] text-[var(--fg-muted)]";
    default:
      return "bg-[var(--surface)] text-[var(--fg-muted)]";
  }
}

function formatTimelineTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "--:--:--";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function extractYieldSummary(yieldData: unknown): string {
  if (typeof yieldData === "string") {
    return yieldData.trim().slice(0, 120);
  }
  if (yieldData && typeof yieldData === "object" && !Array.isArray(yieldData)) {
    const rec = yieldData as Record<string, unknown>;
    if (typeof rec.summary === "string" && rec.summary.trim().length > 0) {
      return rec.summary.trim().slice(0, 120);
    }
    if (typeof rec.result === "string" && rec.result.trim().length > 0) {
      return rec.result.trim().slice(0, 120);
    }
  }
  return "";
}

function synthesizeContractEvents(
  contracts: readonly TeamContract[] | undefined,
  planUpdatedAt: number,
  leadLabel: string,
): readonly TeamTimelineEvent[] {
  if (!contracts || contracts.length === 0) return EMPTY_TIMELINE_EVENTS;
  const out: TeamTimelineEvent[] = [];
  for (const contract of contracts) {
    const snapshots =
      contract.history && contract.history.length > 0
        ? contract.history
        : [
            {
              version: contract.version,
              title: contract.title,
              body: contract.body,
              owners: contract.owners,
              updatedAt: contract.updatedAt,
            },
          ];
    for (const snap of snapshots) {
      out.push({
        at: snap.updatedAt || planUpdatedAt || 0,
        kind: "contract",
        from: snap.owners[0] || leadLabel,
        summary: `${snap.title} · v${snap.version}`,
        ref: contract.id,
      });
    }
  }
  return out;
}

function resolveEventChildSessionId(
  event: TeamTimelineEvent,
  lookup: ReadonlyMap<string, string>,
): string | undefined {
  const candidates = [event.ref, event.to, event.from];
  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const matched = lookup.get(trimmed) ?? lookup.get(trimmed.toLowerCase());
    if (matched) return matched;
  }
  return undefined;
}

export function isTeamPlanWriteTool(tool: {
  readonly name: string;
  readonly input?: unknown;
}): boolean {
  if (tool.name.trim().toLowerCase() !== "write") return false;
  if (!tool.input || typeof tool.input !== "object" || Array.isArray(tool.input)) {
    return false;
  }
  const rec = tool.input as Record<string, unknown>;
  const rawPath =
    typeof rec.path === "string"
      ? rec.path.trim()
      : typeof rec.file_path === "string"
        ? rec.file_path.trim()
        : "";
  return /^team:\/\/plan(?:\/|\?|$)/i.test(rawPath);
}

export function extractTeamPlanFallbackManifest(
  input: unknown,
  sessionId: string,
): TeamPlanManifest | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const rec = input as Record<string, unknown>;
  const rawContent =
    typeof rec.content === "string"
      ? rec.content.trim()
      : typeof rec.text === "string"
        ? rec.text.trim()
        : "";
  if (!rawContent.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(rawContent);
    return validateTeamPlanInput(parsed, sessionId || "stream");
  } catch {
    return null;
  }
}

export const TeamPlanStreamCard = memo(function TeamPlanStreamCard({
  disclosureId,
  toolInput,
  onOpenSession,
  initialTab,
}: {
  readonly disclosureId: string;
  readonly toolInput?: unknown;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly initialTab?: TeamPlanStreamTab;
}) {
  const { t } = useTranslation();
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessions = useSessionStore((s) => s.sessions);
  const agents = useAgentHubStore((s) => s.agents);
  const alerts = useAgentHubStore((s) => s.alerts);
  const planBySession = useAgentHubStore((s) => s.planBySession);
  const timelineBySession = useAgentHubStore((s) => s.timelineBySession);
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const openHub = useAgentHubStore((s) => s.openHub);

  const { open, toggle } = useStreamDisclosureItem(`plan:${disclosureId}`);
  const bodyPresence = useDisclosurePresence(open);
  const [selectedTab, setSelectedTab] = useState<TeamPlanStreamTab | null>(
    initialTab ?? null,
  );
  const [expandedThreadIds, setExpandedThreadIds] = useState<
    Readonly<Record<string, boolean>>
  >({});

  const rootSessionId = useMemo(() => {
    if (!activeSessionId) return "";
    const byId = new Map(sessions.map((s) => [s.id, s]));
    let cur = activeSessionId;
    const visited = new Set<string>();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const parentId = byId.get(cur)?.parentSessionId;
      if (!parentId) break;
      cur = parentId;
    }
    return cur;
  }, [activeSessionId, sessions]);

  const targetSessionId = rootSessionId || activeSessionId || "";

  const fallbackPlan = useMemo(
    () => extractTeamPlanFallbackManifest(toolInput, targetSessionId || "stream"),
    [toolInput, targetSessionId],
  );

  const livePlan = useMemo(
    () =>
      (rootSessionId ? planBySession[rootSessionId] : undefined) ??
      (activeSessionId ? planBySession[activeSessionId] : undefined),
    [rootSessionId, activeSessionId, planBySession],
  );

  const effectivePlan = livePlan ?? fallbackPlan;

  const sessionAgents = useMemo(() => {
    if (!targetSessionId) return [] as readonly AgentRecordView[];
    const scope = new Set<string>([targetSessionId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const a of agents) {
        if (
          a.childSessionId &&
          scope.has(a.parentSessionId) &&
          !scope.has(a.childSessionId)
        ) {
          scope.add(a.childSessionId);
          grew = true;
        }
      }
    }
    return agents.filter((a) => scope.has(a.parentSessionId));
  }, [targetSessionId, agents]);

  const attentionById = useAgentAttentionMap();

  const alertByAgentId = useMemo(() => {
    const map = new Map<string, (typeof alerts)[number]>();
    for (const al of alerts) {
      if (!map.has(al.agentId)) map.set(al.agentId, al);
    }
    return map;
  }, [alerts]);

  const agentById = useMemo(() => {
    const map = new Map<string, AgentRecordView>();
    for (const a of sessionAgents) map.set(a.id, a);
    return map;
  }, [sessionAgents]);

  const childSessionByAgentKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of sessionAgents) {
      if (!a.childSessionId) continue;
      map.set(a.id, a.childSessionId);
      map.set(a.id.toLowerCase(), a.childSessionId);
      const lowerName = a.name.trim().toLowerCase();
      if (lowerName) map.set(lowerName, a.childSessionId);
    }
    return map;
  }, [sessionAgents]);

  const planView = useMemo(
    () => synthesizeTeamPlan(effectivePlan, sessionAgents, attentionById),
    [effectivePlan, sessionAgents, attentionById],
  );

  const leadLabel = t("agentHub.leadTab");

  const fallbackContractEvents = useMemo(
    () =>
      synthesizeContractEvents(
        effectivePlan?.contracts,
        effectivePlan?.updatedAt ?? 0,
        leadLabel,
      ),
    [effectivePlan?.contracts, effectivePlan?.updatedAt, leadLabel],
  );

  const fallbackTimeline = useMemo((): readonly TeamTimelineEvent[] => {
    const events: TeamTimelineEvent[] = [...fallbackContractEvents];
    for (const agent of sessionAgents) {
      const assignmentSummary =
        cleanAssignmentText(agent.assignment).slice(0, 120) || agent.name;
      if (typeof agent.startedAt === "number" && agent.startedAt > 0) {
        events.push({
          at: agent.startedAt,
          kind: "dispatch",
          from: leadLabel,
          to: agent.name,
          summary: assignmentSummary,
          ref: agent.id,
        });
      }
      const finishedAt =
        agent.endedAt ?? agent.lastActivityAt ?? agent.startedAt ?? 0;
      if (agent.status === "failed") {
        events.push({
          at: finishedAt,
          kind: "failed",
          from: agent.name,
          summary: formatFriendlyAgentError(agent.error, t, "failed").summary.slice(
            0,
            120,
          ),
          ref: agent.id,
        });
      } else if (agent.yieldData !== undefined && !isAgentReportedEarly(agent)) {
        events.push({
          at: finishedAt,
          kind: "yield",
          from: agent.name,
          summary: extractYieldSummary(agent.yieldData) || assignmentSummary,
          ref: agent.id,
        });
      }
      if (agent.isolation?.status === "applied") {
        events.push({
          at: finishedAt,
          kind: "applied",
          from: agent.name,
          summary: (agent.isolation.patchSummary?.trim() || agent.name).slice(
            0,
            120,
          ),
          ref: agent.id,
        });
      }
    }
    if (events.length === 0) return EMPTY_TIMELINE_EVENTS;
    return events.sort((a, b) => a.at - b.at);
  }, [fallbackContractEvents, sessionAgents, leadLabel, t]);

  const timelineEvents = useMemo((): readonly TeamTimelineEvent[] => {
    const hydrated =
      (rootSessionId ? timelineBySession[rootSessionId] : undefined) ??
      (activeSessionId ? timelineBySession[activeSessionId] : undefined);
    if (hydrated !== undefined) {
      if (hydrated.length === 0) {
        return fallbackTimeline.length > 0 && !livePlan
          ? fallbackTimeline
          : EMPTY_TIMELINE_EVENTS;
      }
      const existingContractRefs = new Set(
        hydrated.filter((e) => e.kind === "contract").map((e) => e.ref),
      );
      const missingContracts = fallbackContractEvents.filter(
        (e) => !existingContractRefs.has(e.ref),
      );
      if (missingContracts.length === 0) return hydrated;
      return [...hydrated, ...missingContracts].sort((a, b) => a.at - b.at);
    }
    return fallbackTimeline;
  }, [
    rootSessionId,
    activeSessionId,
    timelineBySession,
    fallbackTimeline,
    fallbackContractEvents,
    livePlan,
  ]);

  const activeTab: TeamPlanStreamTab =
    selectedTab ?? (planView.threads.length > 0 ? "threads" : "timeline");

  const hasEffectivePlan = Boolean(effectivePlan);
  useEffect(() => {
    if (!targetSessionId) return;
    if (!hasEffectivePlan && activeTab !== "timeline") return;
    void useAgentHubStore.getState().refreshTeamTimeline(targetSessionId);
  }, [targetSessionId, hasEffectivePlan, activeTab]);

  const tabOptions = useMemo<readonly SegmentedOption<TeamPlanStreamTab>[]>(
    () => [
      { value: "threads", label: t("agentHub.planTabThreads") },
      { value: "timeline", label: t("agentHub.planTabTimeline") },
    ],
    [t],
  );

  const hasContracts = (planView.plan?.contracts?.length ?? 0) > 0;
  if (
    !planView.found ||
    !planView.plan ||
    (planView.threads.length === 0 && !hasContracts && timelineEvents.length === 0)
  ) {
    return null;
  }

  const hasBlocked = planView.threads.some((th) => th.state === "blocked");

  return (
    <div
      data-testid="team-plan-stream-card"
      className={cn(
        "overflow-hidden rounded-xl border bg-[var(--surface-raised)]",
        hasBlocked
          ? "border-[color-mix(in_srgb,var(--warning)_35%,var(--border))]"
          : "border-[var(--border)]",
      )}
    >
      {/* Header bar — fixed 32px height, zero layout jump, 390px compact safe */}
      <div className="flex h-8 items-center justify-between gap-2 px-3 text-[12px]">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="group/tp flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
        >
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-[var(--fg-subtle)] transition duration-[160ms] ease-[var(--ease)] group-hover/tp:text-[var(--fg)]",
              open && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          <Layers
            className="size-3.5 shrink-0 text-[var(--tone-agent)]"
            strokeWidth={1.5}
          />
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium tracking-[-0.01em] text-[var(--fg)]">
            {planView.plan.goal.title || t("agentHub.streamPlanTitle")}
          </span>
          {planView.plan.shape ? (
            <span className="hidden shrink-0 items-center rounded-[5px] border border-[var(--border)] bg-[var(--control-bg)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-muted)] sm:inline-flex">
              {planView.plan.shape}
              {typeof planView.plan.slices === "number" && planView.plan.slices > 0
                ? ` · ${planView.plan.slices}${typeof planView.plan.verifiers === "number" ? `+${planView.plan.verifiers}` : ""}`
                : ""}
            </span>
          ) : null}
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="text-[11px] tabular-nums text-[var(--fg-subtle)]">
            {t("agentHub.threadCompletedCount", {
              done: planView.completedTasks,
              total: planView.totalTasks,
            })}
          </span>
          {open && (
            <SegmentedControl
              size="sm"
              value={activeTab}
              onValueChange={setSelectedTab}
              ariaLabel={t("agentHub.viewModeAria")}
              options={tabOptions}
            />
          )}
          <button
            type="button"
            onClick={() => openHub(hasBlocked ? "attention" : "all")}
            className="inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--control-bg)] px-2 text-[11px] font-medium text-[var(--fg-muted)] shadow-[var(--shadow-control)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <span>{t("agentHub.openHubShort")}</span>
          </button>
        </div>
      </div>

      <div
        className="ui-disclosure"
        data-open={open ? "true" : "false"}
        inert={!open || undefined}
      >
      <div className="ui-disclosure-inner">
      <div className="border-t border-[var(--border)]">
      {!bodyPresence.mounted ? null : activeTab === "timeline" ? (
        <div
          data-testid="team-plan-timeline"
          className="h-[220px] divide-y divide-[var(--border)] overflow-y-auto overscroll-contain"
        >
          {timelineEvents.length === 0 ? (
            <div
              data-testid="team-plan-timeline-empty"
              className="flex h-full items-center justify-center px-4 text-center text-[12px] text-[var(--fg-subtle)]"
            >
              {t("agentHub.timelineEmpty")}
            </div>
          ) : (
            timelineEvents.map((event, idx) => {
              const dotTone = timelineKindToDot(event.kind);
              const kindBadgeClass = timelineKindBadgeClass(event.kind);
              const kindLabel = t(`agentHub.timelineKind.${event.kind}`);
              const fromLabel =
                (event.kind as TimelineKind) === "user_action"
                  ? t("agentHub.timelineActorUser")
                  : event.from;
              const actorLabel = event.to ? `${fromLabel} → ${event.to}` : fromLabel;
              const targetChildSessionId = onOpenSession
                ? resolveEventChildSessionId(event, childSessionByAgentKey)
                : undefined;
              const rowKey = `${event.at}-${event.kind}-${event.ref}-${idx}`;

              const rowContent = (
                <>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <StatusDot tone={dotTone} size="sm" />
                    <span
                      className={cn(
                        "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                        kindBadgeClass,
                      )}
                    >
                      {kindLabel}
                    </span>
                    <span className="max-w-[140px] shrink-0 truncate text-[12px] font-medium text-[var(--fg)] sm:max-w-[200px]">
                      {actorLabel}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--fg-muted)]">
                      {event.summary}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
                      {formatTimelineTime(event.at)}
                    </span>
                    {targetChildSessionId && (
                      <ArrowUpRight
                        className="size-3 shrink-0 text-[var(--fg-subtle)]"
                        strokeWidth={1.5}
                      />
                    )}
                  </div>
                </>
              );

              if (targetChildSessionId && onOpenSession) {
                return (
                  <button
                    key={rowKey}
                    type="button"
                    data-testid={`stream-plan-timeline-row-${idx}`}
                    data-timeline-kind={event.kind}
                    onClick={() => onOpenSession(targetChildSessionId)}
                    className="flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-[12.5px] transition-colors duration-[120ms] hover:bg-[var(--hover)]"
                  >
                    {rowContent}
                  </button>
                );
              }

              return (
                <div
                  key={rowKey}
                  data-testid={`stream-plan-timeline-row-${idx}`}
                  data-timeline-kind={event.kind}
                  className="flex min-h-8 w-full items-center justify-between gap-2 px-3 py-1.5 text-[12.5px]"
                >
                  {rowContent}
                </div>
              );
            })
          )}
        </div>
      ) : planView.threads.length === 0 ? (
        <div className="px-3 py-4 text-center text-[12px] text-[var(--fg-subtle)]">
          {t("agentHub.threadPendingDispatch")}
        </div>
      ) : (
        /* Flat outcome thread rows — no Box-in-Box nested cards */
        <div className="divide-y divide-[var(--border)]">
          {planView.threads.map((thread) => {
            const matchedAgents = thread.matchedAgentIds
              .map((id) => agentById.get(id))
              .filter((a): a is AgentRecordView => Boolean(a));
            const hasExpandable = matchedAgents.length > 0 || Boolean(thread.goal);
            const isExpanded = hasExpandable && expandedThreadIds[thread.id] === true;
            const dotTone = planThreadStateToDot(thread.state);
            const statusLabel = formatPlanThreadStatus(t, thread.state);

            return (
              <div
                key={thread.id}
                data-testid={`stream-plan-thread-${thread.id}`}
                data-thread-state={thread.state}
              >
                <button
                  type="button"
                  disabled={!hasExpandable}
                  aria-expanded={hasExpandable ? isExpanded : undefined}
                  onClick={() => {
                    if (!hasExpandable) return;
                    setExpandedThreadIds((prev) => ({
                      ...prev,
                      [thread.id]: !isExpanded,
                    }));
                  }}
                  className={cn(
                    "flex min-h-8 w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors duration-[120ms]",
                    hasExpandable
                      ? "cursor-pointer hover:bg-[var(--hover)]"
                      : "cursor-default",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <ChevronRight
                      className={cn(
                        "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
                        !hasExpandable && "opacity-0",
                        isExpanded && "rotate-90",
                      )}
                      strokeWidth={1.5}
                    />
                    <StatusDot tone={dotTone} />
                    <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                      {thread.title}
                    </span>
                    {thread.goal && (
                      <span className="hidden min-w-0 truncate text-[11.5px] text-[var(--fg-subtle)] sm:inline">
                        {thread.goal}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      className={cn(
                        "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                        planThreadStateBadgeClass(thread.state),
                      )}
                    >
                      {statusLabel}
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
                      {thread.completedTasks}/{thread.totalTasks}
                    </span>
                  </div>
                </button>

                {hasExpandable && (
                  <div
                    className="ui-disclosure"
                    style={{ ["--disclosure-ms" as string]: "180ms" }}
                    data-open={isExpanded ? "true" : "false"}
                    inert={!isExpanded || undefined}
                  >
                    <div className="ui-disclosure-inner">
                      <div className="space-y-1 border-t border-[var(--border)] px-3 py-2 pl-8 text-[12px]">
                        {thread.goal && (
                          <p className="text-[11.5px] text-[var(--fg-muted)] sm:hidden">
                            {thread.goal}
                          </p>
                        )}
                        {matchedAgents.length === 0 ? (
                          <p className="text-[11.5px] text-[var(--fg-subtle)]">
                            {t("agentHub.threadPendingDispatch")}
                          </p>
                        ) : (
                          matchedAgents.map((agent) => {
                            const roleLabel = getLocalizedRoleLabel(
                              agent.role,
                              t,
                              roleLabels,
                            );
                            const showRole =
                              agent.role !== "task" &&
                              roleLabel.toLowerCase() !==
                                agent.name.trim().toLowerCase();
                            const displayName = showRole
                              ? stripRedundantRolePrefix(agent.name, roleLabel)
                              : agent.name;
                            const alert = alertByAgentId.get(agent.id);
                            const statusOpts = {
                              reportedEarly: isAgentReportedEarly(agent),
                              stalled: isAgentStalled(agent, alert),
                              retired: isAgentRetiredAfterCompletion(agent),
                              attention: attentionById.get(agent.id),
                            };
                            const shownStatus = displayAgentStatus(agent);
                            const agentDot = statusToDot(shownStatus, statusOpts);
                            const agentStatusLabel = formatAgentStatus(
                              t,
                              shownStatus,
                              statusOpts,
                            );

                            return (
                              <div
                                key={agent.id}
                                className="flex min-h-6 items-center justify-between gap-2"
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <StatusDot tone={agentDot} size="sm" />
                                  <span className="truncate text-[12px] font-medium text-[var(--fg)]">
                                    {displayName}
                                  </span>
                                  {showRole && (
                                    <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                                      {roleLabel}
                                    </span>
                                  )}
                                  {agent.heavyWait && (
                                    <span className="min-w-0 truncate text-[11px] text-[var(--fg-subtle)]">
                                      {formatHeavyWait(t, agent.heavyWait)}
                                    </span>
                                  )}
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <span
                                    className={cn(
                                      "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                                      statusBadgeClass(shownStatus, statusOpts),
                                    )}
                                  >
                                    {agentStatusLabel}
                                  </span>
                                  {agent.queue && (
                                    <AgentQueueTrigger queue={agent.queue} name={displayName} />
                                  )}
                                  {agent.heavyWait && (
                                    <HeavyWaitTrigger wait={agent.heavyWait} name={displayName} />
                                  )}
                                  {agent.childSessionId && onOpenSession && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        onOpenSession(agent.childSessionId!)
                                      }
                                      aria-label={t("stream.openSession")}
                                      className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                                    >
                                      <ArrowUpRight
                                        className="size-3 shrink-0"
                                        strokeWidth={1.5}
                                      />
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      </div>
      </div>
      </div>
    </div>
  );
});
