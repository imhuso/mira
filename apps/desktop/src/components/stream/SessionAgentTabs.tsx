import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Crown,
  Search,
  Square,
  Users,
  X,
  Zap,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type WheelEvent } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { i18n } from "../../i18n/index.ts";
import { cn } from "../../lib/cn.ts";
import { ModelIcon } from "../models/ModelIcon.tsx";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import { resolveSessionDisplayModel } from "../models/model-display.ts";
import {
  getLocalizedRoleLabel,
  type RoleLabelLookup,
  stripRedundantRolePrefix,
} from "../../lib/role-display.ts";
import {
  formatDispatchClockHHMM,
  formatWaitingAgentsList,
} from "../../lib/inbox-report-format.ts";
import { formatAgentTermination } from "../../lib/agent-reasons.ts";
import type { AgentAttention } from "@mira/ui-api";
import {
  isAgentEffectivelyActive,
  isAgentReportedEarly,
  isAgentRetiredAfterCompletion,
  isAgentStalled,
  isUserAttention,
  type AgentRecordView,
  useAgentAttentionMap,
  useAgentHubStore,
} from "../../store/agent-hub-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import {
  formatAgentStatus,
  statusBadgeClass,
  statusToDot,
  type AgentStatusFormatOptions,
} from "../agent-hub/agent-hub-format.ts";
import {
  countAgentPhases,
  displayAgentStatus,
  formatAgentCounts,
  formatQueueReason,
} from "../../lib/agent-queue.ts";
import { AgentQueueTrigger, QueueWaited } from "../agent-hub/AgentQueueDetails.tsx";
import { HeavyWaitTrigger } from "../agent-hub/HeavyWaitDetails.tsx";
import { formatHeavyWait } from "../../lib/heavy-wait.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { resolveRoleVisualMeta } from "../settings/role-types.ts";

type SwitcherFilter = "all" | "active" | "done";

const EMPTY_AGENTS: readonly AgentRecordView[] = [];
const MAX_VISIBLE_RAIL_TABS = 18;
const EDGE_FADE_PX = 24;
const ACTIVE_TAB_SAFE_INSET = 32;
const VIRTUAL_THRESHOLD = 30;
const VIRTUAL_ROW_HEIGHT = 48;
const VIRTUAL_OVERSCAN = 5;
const VIRTUAL_VIEWPORT_ROWS = 8;

/**
 * Compute target scrollLeft so the active tab stays completely clear of both
 * left and right fade masks (or centered if wider than the safe viewport).
 * Returns null when no scroll adjustment is needed.
 */
export function computeActiveTabScrollLeft(params: {
  readonly scrollLeft: number;
  readonly clientWidth: number;
  readonly scrollWidth: number;
  readonly tabLeft: number;
  readonly tabWidth: number;
  readonly safeInset?: number;
}): number | null {
  const {
    scrollLeft,
    clientWidth,
    scrollWidth,
    tabLeft,
    tabWidth,
    safeInset = ACTIVE_TAB_SAFE_INSET,
  } = params;
  const maxScroll = Math.max(0, scrollWidth - clientWidth);
  if (maxScroll <= 0) return null;

  const tabRight = tabLeft + tabWidth;
  let target: number | null = null;
  if (tabWidth >= clientWidth - safeInset * 2) {
    target = tabLeft - (clientWidth - tabWidth) / 2;
  } else if (tabLeft < scrollLeft + safeInset) {
    target = tabLeft - safeInset;
  } else if (tabRight > scrollLeft + clientWidth - safeInset) {
    target = tabRight - clientWidth + safeInset;
  }

  if (target === null) return null;
  const clamped = Math.max(0, Math.min(maxScroll, Math.round(target)));
  return Math.abs(clamped - scrollLeft) < 2 ? null : clamped;
}

function tabPriorityRank(tab: SortableAgentTab): number {
  // Reported-early teammates already ended; they need verification but must not
  // push live work (stalled/approval first, then running) off the visible rail.
  if (tab.isReportedEarly) return 2;
  if (tab.isQueued) return 1;
  switch (tab.tone) {
    case "waiting":
      return 0;
    case "running":
      return 1;
    default:
      return tab.isActive ? 1 : 3;
  }
}

export interface SortableAgentTab {
  readonly sessionId: string;
  readonly tone: StatusTone;
  readonly isReportedEarly?: boolean;
  readonly isQueued?: boolean;
  readonly isActive?: boolean;
  readonly lastActivityAt: number;
  readonly startedAt: number;
}

/**
 * Order teammate tabs so live work surfaces first (stalled / waiting_approval ->
 * running/queued), then teammates that ended without formal delivery, while all
 * finished tabs (completed, failed, stopped, expired) follow behind by most
 * recent activity so old failures never stay pinned ahead of newer work.
 *
 * Live tabs (waiting / running) use a fixed `startedAt` + `sessionId` order
 * instead of `lastActivityAt` so concurrent teammates never jump around as
 * streaming events arrive.
 */
export function compareSessionAgentTabs(a: SortableAgentTab, b: SortableAgentTab): number {
  const aRank = tabPriorityRank(a);
  const bRank = tabPriorityRank(b);
  if (aRank !== bRank) return aRank - bRank;
  if (aRank >= 2) {
    const activityDiff = b.lastActivityAt - a.lastActivityAt;
    if (activityDiff !== 0) return activityDiff;
  }
  const startDiff = b.startedAt - a.startedAt;
  if (startDiff !== 0) return startDiff;
  return a.sessionId.localeCompare(b.sessionId);
}

function formatAgentStatusLabel(
  t: TFunction,
  status: AgentRecordView["status"] | undefined,
  options?: AgentStatusFormatOptions,
): string | undefined {
  if (!status) return undefined;
  return formatAgentStatus(t, status, options);
}

function shortModelLabel(model?: string): string | undefined {
  if (!model) return undefined;
  const parts = model.split("/");
  return parts[parts.length - 1] || model;
}

type AgentModelInfo = {
  readonly model?: string;
  readonly servedModel?: string;
  readonly servedModels?: readonly string[];
  readonly thinkingLevel?: string;
};

/** Models actually served, oldest first; empty before the gateway reports one. */
function servedChain(agent: AgentModelInfo): readonly string[] {
  if (agent.servedModels?.length) return agent.servedModels;
  return agent.servedModel ? [agent.servedModel] : [];
}

/** Inline label: earlier served models muted and struck through, current model last. */
function ServedModelLabel({ agent }: { readonly agent: AgentModelInfo }) {
  const chain = servedChain(agent);
  const current = chain[chain.length - 1] ?? agent.model;
  return (
    <span className="inline-flex min-w-0 items-center gap-1 truncate">
      {chain.slice(0, -1).map((m, i) => (
        <span key={`${m}-${i}`} className="shrink-0 opacity-60">
          <span className="line-through">{shortModelLabel(m)}</span>
          {" → "}
        </span>
      ))}
      {current ? (
        <ModelIdentityLabel
          model={current}
          effort={agent.thinkingLevel}
          iconSize={false}
          hideVendor
          className="min-w-0"
          nameClassName="truncate"
          vendorClassName="max-w-[76px] truncate"
        />
      ) : null}
    </span>
  );
}

/** Model brand glyph (e.g. Claude, Gemini) with a neutral chip fallback for routing groups. */
function ModelGlyph({ model }: { readonly model: string }) {
  return <ModelIcon model={model} size={12} />;
}

export function formatRoleDisplayLabel(
  role: string,
  roleLabels: RoleLabelLookup,
  isZh: boolean,
): string {
  const locale = isZh ? "zh-CN" : "en";
  const fixedT = i18n.getFixedT(locale);
  return getLocalizedRoleLabel(role, fixedT, roleLabels, locale);
}

export function resolveRoleDescriptionKey(role: string): string {
  const key = role.toLowerCase();
  if (key.includes("scout") || key.includes("explor")) return "agentHub.roleDesc.scout";
  if (key.includes("review") || key.includes("audit") || key.includes("security")) {
    return "agentHub.roleDesc.reviewer";
  }
  if (key.includes("test") || key.includes("qa") || key.includes("verify")) {
    return "agentHub.roleDesc.tester";
  }
  if (key.includes("plan") || key.includes("architect")) {
    return "agentHub.roleDesc.planner";
  }
  if (key.includes("research")) {
    return "agentHub.roleDesc.researcher";
  }
  if (
    key.includes("code") ||
    key.includes("task") ||
    key.includes("sonic") ||
    key.includes("dev") ||
    key.includes("impl")
  ) {
    return "agentHub.roleDesc.coder";
  }
  return "agentHub.roleDesc.general";
}

function formatAgentStepsInline(
  t: TFunction,
  requestCount: number,
  requestBudget?: number,
): string {
  return requestBudget
    ? t("agentHub.metrics.stepsBudget", { count: requestCount, budget: requestBudget })
    : t("agentHub.metrics.steps", { count: requestCount });
}

function RoleIcon({
  role,
  className,
  style,
}: {
  readonly role?: string;
  readonly className?: string;
  readonly style?: React.CSSProperties;
}) {
  const Icon = resolveRoleVisualMeta(role ?? "").icon;
  return <Icon className={className} style={style} strokeWidth={1.5} />;
}

export interface SessionAgentTabsProps {
  readonly rootSessionId: string;
  readonly activeSessionId: string;
  readonly onSelectSession: (sessionId: string) => void;
}

export const SessionAgentTabs = memo(function SessionAgentTabs({
  rootSessionId,
  activeSessionId,
  onSelectSession,
}: SessionAgentTabsProps) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.toLowerCase().startsWith("zh");
  const parentAgents = useAgentHubStore((s) => s.agentsByParent[rootSessionId] ?? EMPTY_AGENTS);
  const alerts = useAgentHubStore((s) => s.alerts);
  const attentionById = useAgentAttentionMap();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const openHub = useAgentHubStore((s) => s.openHub);
  const stopAgent = useAgentHubStore((s) => s.stopAgent);
  const sessions = useSessionStore((s) => s.sessions);
  const sessionsById = useSessionStore((s) => s.sessionsById);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const abortSession = useSessionStore((s) => s.abortSession);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [stoppingChild, setStoppingChild] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filter, setFilter] = useState<SwitcherFilter>("all");
  const [virtualStartIdx, setVirtualStartIdx] = useState(0);
  const [scrollEdge, setScrollEdge] = useState<{
    readonly left: boolean;
    readonly right: boolean;
    readonly overflow: boolean;
  }>({ left: false, right: false, overflow: false });

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const activeTabRef = useRef<HTMLButtonElement | null>(null);
  const popoverListRef = useRef<HTMLDivElement | null>(null);

  const parentSession = useMemo(
    () => sessionsById[rootSessionId] ?? sessions.find((s) => s.id === rootSessionId),
    [sessionsById, sessions, rootSessionId],
  );

  // Build priority-ordered list of sibling subagent tabs:
  // stalled / waiting / running agents surface first, then finished tabs by most recent activity.
  const childTabs = useMemo(() => {
    const alertByAgentId = new Map<string, (typeof alerts)[number]>();
    for (const al of alerts) {
      if (!alertByAgentId.has(al.agentId)) {
        alertByAgentId.set(al.agentId, al);
      }
    }

    const byChildSession = new Map<
      string,
      {
        readonly sessionId: string;
        readonly label: string;
        readonly shortLabel: string;
        readonly role: string;
        readonly roleLabel: string;
        readonly tone: StatusTone;
        readonly isActive: boolean;
        readonly isStalled: boolean;
        readonly isReportedEarly: boolean;
        readonly isQueued?: boolean;
        readonly isRetired: boolean;
        readonly attention?: AgentAttention | undefined;
        readonly startedAt: number;
        readonly lastActivityAt: number;
        readonly agent?: AgentRecordView;
      }
    >();

    for (const a of parentAgents) {
      if (!a.childSessionId) continue;
      const startedAt = a.startedAt || 0;
      const lastActivityAt = Math.max(a.lastActivityAt || 0, a.endedAt || 0, startedAt);
      const childSess = sessionsById[a.childSessionId];
      const alert = alertByAgentId.get(a.id);
      const reportedEarly = isAgentReportedEarly(a) && a.status === "idle";
      const retired = isAgentRetiredAfterCompletion(a);
      const stalled = isAgentStalled(a, alert) || childSess?.activity?.state === "stalled";
      const attention = attentionById.get(a.id);
      const isActive = isAgentEffectivelyActive(a);
      const resolvedRoleLabel = getLocalizedRoleLabel(a.role, t, roleLabels);
      const rawLabel = a.name || resolvedRoleLabel;
      byChildSession.set(a.childSessionId, {
        sessionId: a.childSessionId,
        label: rawLabel,
        shortLabel: a.name ? stripRedundantRolePrefix(a.name, resolvedRoleLabel) : resolvedRoleLabel,
        role: a.role,
        roleLabel: resolvedRoleLabel,
        tone: statusToDot(displayAgentStatus(a), { reportedEarly, stalled, retired, attention }),
        isQueued: displayAgentStatus(a) === "queued",
        isActive,
        isStalled: stalled,
        isReportedEarly: reportedEarly,
        isRetired: retired,
        attention,
        startedAt,
        lastActivityAt,
        agent: a,
      });
    }

    for (const s of sessions) {
      if (s.parentSessionId !== rootSessionId) continue;
      if (byChildSession.has(s.id)) continue;
      const running = s.status === "running";
      const stalled = s.activity?.state === "stalled";
      const startedAt = s.createdAt ?? 0;
      const lastActivityAt = Math.max(s.lastActiveAt ?? 0, startedAt);
      const fallbackLabel = s.title?.trim() || s.id.slice(0, 8);
      const fallbackRoleLabel = t("agentHub.subagent");
      byChildSession.set(s.id, {
        sessionId: s.id,
        label: fallbackLabel,
        shortLabel: stripRedundantRolePrefix(fallbackLabel, fallbackRoleLabel),
        role: "agent",
        roleLabel: fallbackRoleLabel,
        tone: stalled ? "waiting" : running ? "running" : s.status === "error" ? "error" : "idle",
        isActive: running,
        isStalled: stalled,
        isReportedEarly: false,
        isRetired: false,
        startedAt,
        lastActivityAt,
      });
    }

    return [...byChildSession.values()].sort(compareSessionAgentTabs);
  }, [parentAgents, alerts, attentionById, sessions, sessionsById, rootSessionId, roleLabels, t, isZh]);

  // Cap DOM nodes mounted in the horizontal rail so 500–5000+ agents stay O(1)
  const visibleRailTabs = useMemo(() => {
    if (childTabs.length <= MAX_VISIBLE_RAIL_TABS) return childTabs;
    const top = childTabs.slice(0, MAX_VISIBLE_RAIL_TABS);
    if (
      activeSessionId !== rootSessionId &&
      !top.some((tab) => tab.sessionId === activeSessionId)
    ) {
      const activeTab = childTabs.find((tab) => tab.sessionId === activeSessionId);
      if (activeTab) {
        return [activeTab, ...top.slice(0, MAX_VISIBLE_RAIL_TABS - 1)];
      }
    }
    return top;
  }, [childTabs, activeSessionId, rootSessionId]);

  const updateScrollEdges = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const overflow = el.scrollWidth > el.clientWidth + 4;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setScrollEdge((prev) =>
      prev.left === left && prev.right === right && prev.overflow === overflow
        ? prev
        : { left, right, overflow },
    );
  }, []);

  const ensureActiveTabVisible = useCallback(
    (behavior: ScrollBehavior) => {
      const el = scrollRef.current;
      const tabEl = activeTabRef.current;
      if (!el || !tabEl) return;

      const containerRect = el.getBoundingClientRect();
      const tabRect = tabEl.getBoundingClientRect();
      const tabLeft = tabRect.left - containerRect.left + el.scrollLeft;

      const clamped = computeActiveTabScrollLeft({
        scrollLeft: el.scrollLeft,
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        tabLeft,
        tabWidth: tabRect.width,
      });
      if (clamped === null) return;

      if (typeof el.scrollTo === "function") {
        el.scrollTo({ left: clamped, behavior });
      } else {
        el.scrollLeft = clamped;
      }
      if (behavior === "auto") {
        updateScrollEdges();
      }
    },
    [updateScrollEdges],
  );

  const scrollRailBy = useCallback(
    (direction: -1 | 1) => {
      const el = scrollRef.current;
      if (!el) return;
      const step = Math.max(160, Math.round(el.clientWidth * 0.65));
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      const next = Math.max(0, Math.min(maxScroll, Math.round(el.scrollLeft + direction * step)));
      if (typeof el.scrollTo === "function") {
        el.scrollTo({ left: next, behavior: "smooth" });
      } else {
        el.scrollLeft = next;
        updateScrollEdges();
      }
    },
    [updateScrollEdges],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollEdges();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      updateScrollEdges();
      if (activeSessionId !== rootSessionId) {
        ensureActiveTabVisible("auto");
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateScrollEdges, ensureActiveTabVisible, visibleRailTabs, activeSessionId, rootSessionId]);

  useEffect(() => {
    if (activeSessionId === rootSessionId) return;
    if (typeof requestAnimationFrame === "undefined") {
      ensureActiveTabVisible("smooth");
      return;
    }
    const frame = requestAnimationFrame(() => {
      ensureActiveTabVisible("smooth");
    });
    return () => cancelAnimationFrame(frame);
  }, [activeSessionId, rootSessionId, ensureActiveTabVisible]);

  const handleStripWheel = useCallback((e: WheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  }, []);

  useEffect(() => {
    setVirtualStartIdx(0);
    if (popoverListRef.current) {
      popoverListRef.current.scrollTop = 0;
    }
  }, [searchQuery, filter]);

  const activeCount = useMemo(() => childTabs.filter((tab) => tab.isActive).length, [childTabs]);
  const userCount = useMemo(
    () => childTabs.filter((tab) => isUserAttention(tab.attention)).length,
    [childTabs],
  );
  // Teammates that never got a session have no tab, so counts come from the records.
  const phaseCounts = useMemo(() => {
    const counts = countAgentPhases(parentAgents);
    const untracked = childTabs.filter((tab) => !tab.agent && tab.isActive).length;
    return { ...counts, running: counts.running + untracked };
  }, [parentAgents, childTabs]);
  const summaryText = formatAgentCounts(t, phaseCounts);
  const totalInFlightCount = Math.max(
    phaseCounts.running + phaseCounts.waitingApproval + phaseCounts.queued,
    parentAgents.filter((a) => isAgentEffectivelyActive(a)).length,
  );
  const doneCount = childTabs.length - activeCount;

  const handleEmergencyStopAll = useCallback(() => {
    setStoppingAll(true);
    void abortSession(rootSessionId, { cascade: true, jobs: true }).finally(() => setStoppingAll(false));
  }, [abortSession, rootSessionId]);

  const filteredTabs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return childTabs.filter((tab) => {
      if (filter === "active" && !tab.isActive) return false;
      if (filter === "done" && tab.isActive) return false;
      if (!q) return true;
      return (
        tab.label.toLowerCase().includes(q) ||
        tab.shortLabel.toLowerCase().includes(q) ||
        tab.roleLabel.toLowerCase().includes(q) ||
        tab.role.toLowerCase().includes(q)
      );
    });
  }, [childTabs, filter, searchQuery]);

  if (childTabs.length === 0) {
    return null;
  }

  const isParentActive = activeSessionId === rootSessionId;
  const activeChildTab = isParentActive
    ? undefined
    : childTabs.find((tab) => tab.sessionId === activeSessionId);

  const activeTeammateNames =
    parentSession?.waitingAgentNames && parentSession.waitingAgentNames.length > 0
      ? parentSession.waitingAgentNames
      : childTabs.filter((tab) => tab.isActive).map((tab) => tab.label);
  const isWaitingAgents =
    parentSession?.activity?.state === "waiting_agents" ||
    (parentSession?.status !== "running" && activeTeammateNames.length > 0);
  const waitingAgentsFormatted = formatWaitingAgentsList(activeTeammateNames, t);
  const waitingAgentsText =
    parentSession?.activity?.state === "waiting_approval"
      ? t("agentHub.status.waiting_approval")
      : waitingAgentsFormatted
        ? t("stream.waitingAgents", { names: waitingAgentsFormatted })
        : t("stream.waitingAgentsGeneric");

  const parentTone: StatusTone =
    parentSession?.activity?.state === "waiting_approval" ||
    parentSession?.activity?.state === "waiting_input" ||
    parentSession?.activity?.state === "stalled"
      ? "waiting"
      : parentSession?.status === "running" || isWaitingAgents
        ? "running"
        : parentSession?.status === "error"
          ? "error"
          : "idle";

  const leadLabel = t("agentHub.leadTab");
  const parentTitle = sessionTitles[rootSessionId]?.trim() || parentSession?.title?.trim() || "";
  const parentModel = resolveSessionDisplayModel(parentSession);

  const leadTooltip =
    parentTitle || parentModel || isWaitingAgents ? (
      <span className="inline-flex items-center gap-2">
        <span className="inline-flex items-center gap-1 font-medium text-[var(--fg)]">
          <Crown className="size-3 shrink-0 text-[var(--brand)]" strokeWidth={1.5} />
          <span className="truncate">{parentTitle || leadLabel}</span>
        </span>
        {isWaitingAgents && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-[var(--info)]">
            <span>{waitingAgentsText}</span>
          </span>
        )}
        {parentModel && (
          <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10.5px] text-[var(--fg-muted)]">
            <ModelIdentityLabel
              model={parentModel}
              effort={parentSession?.thinkingLevel}
              iconSize={12}
              hideVendor
              className="min-w-0"
              nameClassName="truncate"
              vendorClassName="max-w-[76px] truncate"
            />
          </span>
        )}
      </span>
    ) : undefined;

  const leadTabButton = (
    <button
      type="button"
      role="tab"
      aria-selected={isParentActive}
      onClick={() => onSelectSession(rootSessionId)}
      className={cn(
        "relative inline-flex h-[34px] shrink-0 cursor-pointer items-center gap-1.5 px-2 text-[12.5px] font-medium tracking-[-0.008em] transition-colors duration-[120ms] select-none",
        isParentActive
          ? "text-[var(--fg)] after:absolute after:inset-x-2 after:bottom-0 after:h-[1.5px] after:rounded-full after:bg-[var(--fg)]"
          : "text-[var(--fg-muted)] hover:text-[var(--fg)]",
      )}
    >
      <Crown
        className={cn(
          "size-3.5 shrink-0",
          isParentActive ? "text-[var(--fg)]" : "text-[var(--fg-subtle)]",
        )}
        strokeWidth={1.5}
      />
      <span>{leadLabel}</span>
      {parentTone !== "idle" && <StatusDot tone={parentTone} />}
    </button>
  );

  const maskImage =
    scrollEdge.left && scrollEdge.right
      ? `linear-gradient(to right, transparent, black ${EDGE_FADE_PX}px, black calc(100% - ${EDGE_FADE_PX}px), transparent)`
      : scrollEdge.left
        ? `linear-gradient(to right, transparent, black ${EDGE_FADE_PX}px, black)`
        : scrollEdge.right
          ? `linear-gradient(to right, black, black calc(100% - ${EDGE_FADE_PX}px), transparent)`
          : undefined;

  const selectAndClose = (sid: string) => {
    onSelectSession(sid);
    setSwitcherOpen(false);
    setSearchQuery("");
  };

  return (
    <div data-testid="session-agent-tabs" className="mira-thread-gutter shrink-0 bg-[var(--bg)]">
      <div className="mira-thread-col">
        <div
          role="tablist"
          aria-label={t("agentHub.tabsAria")}
          className="flex h-[34px] items-center gap-1 border-b border-[var(--border)]"
        >
          {/* Pinned Lead tab — always visible regardless of teammate count */}
          {leadTooltip ? (
            <Tooltip rich content={leadTooltip}>
              {leadTabButton}
            </Tooltip>
          ) : (
            leadTabButton
          )}

          <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--border)]" />

          {/* Scrollable middle teammate tabs with theme-agnostic edge fades */}
          <div
            ref={scrollRef}
            onScroll={updateScrollEdges}
            onWheel={handleStripWheel}
            style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
            className="no-scrollbar flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-0.5"
          >
            {visibleRailTabs.map((tab) => {
              const active = tab.sessionId === activeSessionId;
              const forUser = isUserAttention(tab.attention);
              const statusLabel = formatAgentStatusLabel(t, tab.agent && displayAgentStatus(tab.agent), {
                reportedEarly: tab.isReportedEarly,
                stalled: tab.isStalled,
                retired: tab.isRetired,
                attention: tab.attention,
              });
              const tooltipContent = (
                <span className="inline-flex items-center gap-2">
                  <span className="inline-flex items-center gap-1 font-medium text-[var(--fg)]">
                    <RoleIcon
                      role={tab.role}
                      className="size-3 shrink-0 text-[var(--tone-agent)]"
                    />
                    <span>{tab.roleLabel}</span>
                  </span>
                  {tab.agent?.model && (
                    <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--fg-muted)]">
                      <ModelGlyph model={tab.agent.servedModel ?? tab.agent.model} />
                      <ServedModelLabel agent={tab.agent} />
                    </span>
                  )}
                  {tab.agent && (
                    <span className="inline-flex items-center gap-0.5 font-mono text-[10.5px] text-[var(--fg-muted)] tabular-nums">
                      <Zap className="size-3 shrink-0" strokeWidth={1.5} />
                      <span>
                        {formatAgentStepsInline(t, tab.agent.requestCount, tab.agent.requestBudget)}
                      </span>
                    </span>
                  )}
                  {statusLabel && (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 text-[10.5px]",
                        forUser
                          ? "font-medium text-[var(--warning)]"
                          : tab.isReportedEarly
                            ? "text-[var(--info)]"
                            : "text-[var(--fg-muted)]",
                      )}
                    >
                      <StatusDot tone={tab.tone} />
                      <span>{statusLabel}</span>
                    </span>
                  )}
                  {tab.agent?.queue && (
                    <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--fg-muted)]">
                      <span>{formatQueueReason(t, tab.agent.queue)}</span>
                      <QueueWaited queuedAt={tab.agent.queue.queuedAt} />
                    </span>
                  )}
                  {tab.agent?.heavyWait && (
                    <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--fg-muted)]">
                      <span>{formatHeavyWait(t, tab.agent.heavyWait)}</span>
                      <QueueWaited queuedAt={tab.agent.heavyWait.since} />
                    </span>
                  )}
                </span>
              );

              return (
                <Tooltip key={tab.sessionId} rich content={tooltipContent}>
                  <button
                    ref={active ? activeTabRef : undefined}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-tab-stalled={tab.isStalled ? "true" : undefined}
                    data-tab-reported-early={tab.isReportedEarly ? "true" : undefined}
                    onClick={() => onSelectSession(tab.sessionId)}
                    className={cn(
                      "relative inline-flex h-[34px] max-w-[260px] shrink-0 cursor-pointer items-center gap-1.5 px-2.5 text-[12.5px] font-medium tracking-[-0.008em] transition-colors duration-[120ms] select-none",
                      active
                        ? "text-[var(--fg)] after:absolute after:inset-x-2.5 after:bottom-0 after:h-[1.5px] after:rounded-full after:bg-[var(--fg)]"
                        : forUser
                          ? "rounded-[6px] bg-[color-mix(in_srgb,var(--warning)_9%,transparent)] text-[var(--warning)] hover:bg-[color-mix(in_srgb,var(--warning)_14%,transparent)]"
                          : "text-[var(--fg-muted)] hover:text-[var(--fg)]",
                    )}
                  >
                    <span className="relative inline-flex shrink-0">
                      <RoleIcon
                        role={tab.role}
                        className="size-3.5"
                        style={{ color: resolveRoleVisualMeta(tab.role ?? "").toneVar }}
                      />
                      {tab.tone !== "idle" && tab.tone !== "ok" && (
                        <StatusDot
                          tone={tab.tone}
                          variant="dot"
                          className="absolute -right-0.5 -bottom-0.5 ring-[1.5px] ring-[var(--bg)]"
                        />
                      )}
                    </span>
                    {tab.agent && tab.roleLabel.toLowerCase() !== tab.label.toLowerCase() && (
                      <span className="shrink-0 text-[11.5px] font-normal text-[var(--fg-subtle)]">
                        {tab.roleLabel}
                      </span>
                    )}
                    <span className="truncate">
                      {tab.agent && tab.roleLabel.toLowerCase() !== tab.label.toLowerCase()
                        ? tab.shortLabel
                        : tab.label}
                    </span>
                    {forUser && (
                      <AlertTriangle
                        className="size-3 shrink-0 text-[var(--warning)]"
                        strokeWidth={1.5}
                      />
                    )}
                  </button>
                </Tooltip>
              );
            })}
          </div>

          {/* Overflow scroll controls (zero-shift: both arrows stay mounted while overflowing) */}
          {scrollEdge.overflow && (
            <div className="flex shrink-0 items-center gap-0.5 pl-0.5">
              <button
                type="button"
                disabled={!scrollEdge.left}
                onClick={() => scrollRailBy(-1)}
                aria-label={t("agentHub.tabsScrollLeft")}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] disabled:pointer-events-none disabled:opacity-25"
              >
                <ChevronLeft className="size-3.5" strokeWidth={1.5} />
              </button>
              <button
                type="button"
                disabled={!scrollEdge.right}
                onClick={() => scrollRailBy(1)}
                aria-label={t("agentHub.tabsScrollRight")}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] disabled:pointer-events-none disabled:opacity-25"
              >
                <ChevronRight className="size-3.5" strokeWidth={1.5} />
              </button>
            </div>
          )}

          <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--border)]" />

          {/* Right-pinned active child metadata + searchable all-agents switcher */}
          <div className="flex h-full shrink-0 items-center gap-1.5 pl-1 text-[11.5px] text-[var(--fg-subtle)] tabular-nums">
            {activeChildTab?.agent &&
              (() => {
                const activeAgent = activeChildTab.agent;
                const budget = activeAgent.requestBudget;
                const count = activeAgent.requestCount;
                const ratio = budget && budget > 0 ? count / budget : 0;
                const pct =
                  budget && budget > 0 ? Math.min(999, Math.round((count / budget) * 100)) : 0;
                const barWidthPct =
                  budget && budget > 0
                    ? Math.min(100, Math.max(count > 0 ? 3 : 0, (count / budget) * 100))
                    : 0;
                const activeStatusLabel = formatAgentStatusLabel(t, displayAgentStatus(activeAgent), {
                  reportedEarly: activeChildTab.isReportedEarly,
                  stalled: activeChildTab.isStalled,
                  retired: activeChildTab.isRetired,
                  attention: activeChildTab.attention,
                });
                const stepsInlineText = formatAgentStepsInline(t, count, budget);
                const ariaSummary = `${activeChildTab.roleLabel} · ${stepsInlineText}`;

                const richMetaTooltip = (
                  <div className="w-[260px] space-y-2 text-[11.5px]">
                    <div className="space-y-0.5">
                      <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--fg-subtle)]">
                        <span>{t("agentHub.activeMeta.currentTeammate")}</span>
                        {activeStatusLabel && (
                          <span
                            className={cn(
                              "inline-flex shrink-0 items-center gap-1 font-medium",
                              activeChildTab.tone === "running" && "text-[var(--info)]",
                              activeChildTab.tone === "waiting" && "text-[var(--warning)]",
                              activeChildTab.tone === "error" && "text-[var(--danger)]",
                              activeChildTab.tone === "ok" && "text-[var(--fg-muted)]",
                            )}
                          >
                            {activeChildTab.tone !== "idle" && (
                              <StatusDot tone={activeChildTab.tone} />
                            )}
                            <span>{activeStatusLabel}</span>
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[12px] font-medium text-[var(--fg)]">
                        {activeChildTab.shortLabel}
                      </div>
                    </div>

                    <div className="space-y-1 border-t border-[var(--border)]/70 pt-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[var(--fg-muted)]">
                          {t("agentHub.activeMeta.roleLabel")}
                        </span>
                        <span className="inline-flex items-center gap-1 font-medium text-[var(--fg)]">
                          <RoleIcon
                            role={activeChildTab.role}
                            className="size-3 shrink-0 text-[var(--tone-agent)]"
                          />
                          <span>{activeChildTab.roleLabel}</span>
                        </span>
                      </div>
                      <div className="text-[11px] leading-[15px] text-[var(--fg-subtle)]">
                        {t(resolveRoleDescriptionKey(activeChildTab.role))}
                      </div>

                      {activeAgent.model && (
                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <span className="text-[var(--fg-muted)]">
                            {t("agentHub.activeMeta.modelLabel")}
                          </span>
                          <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-[11px] text-[var(--fg)]">
                            <ModelGlyph
                              model={activeAgent.servedModel ?? activeAgent.model}
                            />
                            <ServedModelLabel agent={activeAgent} />
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="space-y-1.5 border-t border-[var(--border)]/70 pt-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[var(--fg-muted)]">
                          {t("agentHub.activeMeta.stepsLabel")}
                        </span>
                        <span
                          className={cn(
                            "font-mono text-[11px] font-medium tabular-nums",
                            ratio >= 1
                              ? "text-[var(--danger)]"
                              : ratio >= 0.8
                                ? "text-[var(--warning)]"
                                : "text-[var(--fg)]",
                          )}
                        >
                          {budget
                            ? t("agentHub.activeMeta.stepsValueBudget", {
                                count,
                                budget,
                                pct,
                              })
                            : t("agentHub.metrics.steps", { count })}
                        </span>
                      </div>

                      {budget && budget > 0 ? (
                        <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--surface)]">
                          <div
                            className={cn(
                              "h-full rounded-full transition-[width] duration-[180ms] ease-[var(--ease)]",
                              ratio >= 1
                                ? "bg-[var(--danger)]"
                                : ratio >= 0.8
                                  ? "bg-[var(--warning)]"
                                  : "bg-[var(--brand)]",
                            )}
                            style={{ width: `${barWidthPct}%` }}
                          />
                        </div>
                      ) : null}

                      <div className="text-[11px] leading-[15px] text-[var(--fg-subtle)]">
                        {budget
                          ? t("agentHub.activeMeta.stepsBudgetHint", { budget })
                          : t("agentHub.activeMeta.stepsUnlimitedHint")}
                      </div>
                    </div>

                    <div className="border-t border-[var(--border)]/70 pt-1.5 text-[10.5px] text-[var(--fg-subtle)]">
                      {t("agentHub.activeMeta.openMonitorHint")}
                    </div>
                  </div>
                );

                return (
                  <Tooltip rich side="bottom" align="end" content={richMetaTooltip}>
                    <button
                      type="button"
                      data-testid="session-active-agent-meta"
                      aria-label={ariaSummary}
                      onClick={() => openHub("all")}
                      className="hidden h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)]/70 bg-[var(--surface)] px-2 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] select-none hover:border-[var(--border-strong)] hover:bg-[var(--hover)] hover:text-[var(--fg)] sm:inline-flex"
                    >
                      <Zap
                        className={cn(
                          "size-3 shrink-0",
                          ratio >= 1
                            ? "text-[var(--danger)]"
                            : ratio >= 0.8
                              ? "text-[var(--warning)]"
                              : "text-[var(--fg-subtle)]",
                        )}
                        strokeWidth={1.5}
                      />
                      <span
                        className={cn(
                          "font-mono text-[10.5px] tabular-nums",
                          ratio >= 1
                            ? "text-[var(--danger)]"
                            : ratio >= 0.8
                              ? "text-[var(--warning)]"
                              : "text-[var(--fg-muted)]",
                        )}
                      >
                        {stepsInlineText}
                      </span>
                    </button>
                  </Tooltip>
                );
              })()}

            {totalInFlightCount > 0 && (
              <Tooltip
                content={t("agentHub.emergencyStopAllTooltip", {
                  count: totalInFlightCount,
                })}
              >
                <button
                  type="button"
                  data-testid="session-tabs-stop-all"
                  disabled={stoppingAll}
                  onClick={handleEmergencyStopAll}
                  className="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--control-bg)] px-2 text-[11px] font-medium text-[var(--fg-muted)] shadow-[var(--shadow-control)] transition-colors duration-[120ms] select-none hover:border-[color-mix(in_srgb,var(--danger)_35%,var(--border))] hover:bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] hover:text-[var(--danger)] disabled:opacity-50"
                >
                  <Square className="size-2.5 fill-current opacity-85" strokeWidth={1.5} />
                  <span>{t("agentHub.stopAllShort")}</span>
                </button>
              </Tooltip>
            )}

            <Popover
              open={switcherOpen}
              onOpenChange={(open) => {
                setSwitcherOpen(open);
                if (!open) {
                  setSearchQuery("");
                  setFilter("all");
                }
              }}
            >
              <Tooltip
                content={
                  summaryText
                    ? t("agentQueue.switcherTooltip", {
                        summary: summaryText,
                        total: childTabs.length,
                      })
                    : t("agentHub.switcherTriggerIdle", {
                        count: childTabs.length,
                        total: childTabs.length,
                      })
                }
              >
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    aria-label={t("agentHub.switcherTrigger")}
                    className={cn(
                      "inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 font-mono text-[11px] text-[var(--fg-muted)] transition-colors duration-[120ms] select-none hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                      switcherOpen && "bg-[var(--selected)] text-[var(--fg)]",
                    )}
                  >
                    {userCount > 0 ? (
                      <StatusDot tone="waiting" />
                    ) : phaseCounts.running > 0 ? (
                      <StatusDot tone="running" />
                    ) : (
                      <Users className="size-3 shrink-0 opacity-75" strokeWidth={1.5} />
                    )}
                    <span>
                      {phaseCounts.running > 0
                        ? `${phaseCounts.running}/${childTabs.length}`
                        : childTabs.length}
                    </span>
                    <ChevronDown
                      className={cn(
                        "size-3 shrink-0 opacity-65 transition-transform duration-[160ms]",
                        switcherOpen && "rotate-180",
                      )}
                      strokeWidth={1.5}
                    />
                  </button>
                </PopoverTrigger>
              </Tooltip>

              <PopoverContent
                align="end"
                className={cn(
                  "flex w-[360px] flex-col p-0",
                  childTabs.length >= 6 ? "h-[380px]" : "max-h-[380px]",
                )}
              >
                {/* Adaptive top search + filter bar */}
                {(childTabs.length >= 6 || (activeCount > 0 && doneCount > 0)) && (
                  <div className="shrink-0 space-y-2 border-b border-[var(--border)] p-2.5">
                    {childTabs.length >= 6 && (
                      <div className="relative flex items-center">
                        <Search
                          className="pointer-events-none absolute left-2.5 size-3.5 text-[var(--fg-subtle)]"
                          strokeWidth={1.5}
                        />
                        <input
                          type="text"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && filteredTabs.length > 0) {
                              e.preventDefault();
                              selectAndClose(filteredTabs[0]!.sessionId);
                            }
                          }}
                          placeholder={t("agentHub.switcherSearchPlaceholder")}
                          className="ui-input h-7 w-full rounded-[6.5px] pr-7 pl-8 text-[12px]"
                        />
                        {searchQuery && (
                          <button
                            type="button"
                            onClick={() => setSearchQuery("")}
                            className="absolute right-1.5 flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-subtle)] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                          >
                            <X className="size-3" strokeWidth={1.5} />
                          </button>
                        )}
                      </div>
                    )}

                    {activeCount > 0 && doneCount > 0 && (
                      <SegmentedControl
                        size="sm"
                        fullWidth
                        value={filter}
                        onValueChange={setFilter}
                        options={[
                          {
                            value: "all",
                            label: t("agentHub.switcherFilterAll"),
                            count: childTabs.length,
                          },
                          {
                            value: "active",
                            label: t("agentHub.switcherFilterActive"),
                            count: activeCount,
                          },
                          {
                            value: "done",
                            label: t("agentHub.switcherFilterDone"),
                            count: doneCount,
                          },
                        ]}
                      />
                    )}
                  </div>
                )}
                {filter === "all" && !searchQuery.trim() && (
                  <div className="shrink-0 border-b border-[var(--border)] p-1.5">
                    <button
                      type="button"
                      onClick={() => selectAndClose(rootSessionId)}
                      className={cn(
                        "flex h-[48px] w-full cursor-pointer items-center gap-2.5 rounded-[8px] px-2 text-left transition-colors duration-[120ms]",
                        isParentActive
                          ? "bg-[var(--selected)] text-[var(--fg)]"
                          : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                      )}
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-[var(--brand-soft)] text-[var(--brand)]">
                        <Crown className="size-3.5" strokeWidth={1.5} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium leading-[17px] text-[var(--fg)]">
                          {parentTitle || leadLabel}
                        </div>
                        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-[15px] text-[var(--fg-subtle)]">
                          <span className="shrink-0 font-medium text-[var(--brand)]">{leadLabel}</span>
                          {parentModel && (
                            <>
                              <span aria-hidden className="shrink-0 opacity-50">·</span>
                              <span className="inline-flex min-w-0 items-center gap-1 font-mono text-[10.5px]">
                                <ModelIdentityLabel
                                  model={parentModel}
                                  effort={parentSession?.thinkingLevel}
                                  iconSize={12}
                                  detailOnHover
                                  className="min-w-0"
                                  nameClassName="truncate"
                                  vendorClassName="max-w-[76px] truncate"
                                />
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </button>
                  </div>
                )}

                {/* Scrollable list (auto-virtualized above 30 items for O(1) DOM cost) */}
                <div
                  ref={popoverListRef}
                  onScroll={(e) => {
                    if (filteredTabs.length <= VIRTUAL_THRESHOLD) return;
                    const top = e.currentTarget.scrollTop;
                    const nextStart = Math.max(
                      0,
                      Math.floor(top / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN,
                    );
                    setVirtualStartIdx((prev) => (prev === nextStart ? prev : nextStart));
                  }}
                  className="min-h-0 flex-1 overflow-y-auto p-1.5"
                >
                  {filteredTabs.length === 0 ? (
                    <div className="flex h-36 items-center justify-center text-[12px] text-[var(--fg-subtle)]">
                      {t("agentHub.switcherEmpty")}
                    </div>
                  ) : (
                    (() => {
                      const useVirtual = filteredTabs.length > VIRTUAL_THRESHOLD;
                      const startIdx = useVirtual
                        ? Math.min(virtualStartIdx, Math.max(0, filteredTabs.length - 1))
                        : 0;
                      const endIdx = useVirtual
                        ? Math.min(
                            filteredTabs.length,
                            startIdx + VIRTUAL_VIEWPORT_ROWS + VIRTUAL_OVERSCAN * 2,
                          )
                        : filteredTabs.length;
                      const slice = useVirtual
                        ? filteredTabs.slice(startIdx, endIdx)
                        : filteredTabs;

                      const rows = slice.map((tab) => {
                        const active = tab.sessionId === activeSessionId;
                        const statusLabel = formatAgentStatusLabel(t, tab.agent && displayAgentStatus(tab.agent), {
                          reportedEarly: tab.isReportedEarly,
                          stalled: tab.isStalled,
                          retired: tab.isRetired,
                          attention: tab.attention,
                        });
                        const terminated =
                          tab.agent && !tab.isRetired
                            ? formatAgentTermination(t, tab.agent)
                            : undefined;
                        return (
                          <button
                            key={tab.sessionId}
                            type="button"
                            onClick={() => selectAndClose(tab.sessionId)}
                            className={cn(
                              "flex h-[48px] w-full cursor-pointer items-center gap-2.5 rounded-[8px] px-2 text-left transition-colors duration-[120ms]",
                              active
                                ? "bg-[var(--selected)] text-[var(--fg)]"
                                : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                            )}
                          >
                            <span
                              style={
                                active
                                  ? {
                                      background:
                                        "color-mix(in srgb, var(--tone-agent) 12%, transparent)",
                                    }
                                  : undefined
                              }
                              className={cn(
                                "flex size-7 shrink-0 items-center justify-center rounded-[7px]",
                                active
                                  ? "text-[var(--tone-agent)]"
                                  : "bg-[var(--surface)] text-[var(--fg-subtle)]",
                              )}
                            >
                              <RoleIcon role={tab.role} className="size-3.5" />
                            </span>

                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[12.5px] font-medium leading-[17px] text-[var(--fg)]">
                                {tab.shortLabel}
                              </div>
                              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-[15px] text-[var(--fg-subtle)]">
                                <span className="min-w-0 shrink truncate text-[var(--fg-muted)]">
                                  {tab.roleLabel}
                                </span>
                                {terminated && (
                                  <>
                                    <span aria-hidden className="shrink-0 opacity-50">·</span>
                                    <span className="min-w-0 flex-1 truncate">{terminated}</span>
                                  </>
                                )}
                                {!terminated && tab.agent?.model && (
                                  <>
                                    <span aria-hidden className="shrink-0 opacity-50">·</span>
                                    <span className="inline-flex min-w-0 shrink items-center gap-1 font-mono text-[10.5px]">
                                      <ModelGlyph model={tab.agent.servedModel ?? tab.agent.model} />
                                      <ServedModelLabel agent={tab.agent} />
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                            <div className="flex shrink-0 flex-col items-end gap-0.5 text-right">
                              {statusLabel ? (
                                <span
                                  className={cn(
                                    "inline-flex items-center gap-1 text-[11px] leading-[17px] text-[var(--fg-subtle)]",
                                    tab.tone === "running" && "text-[var(--info)]",
                                    tab.tone === "waiting" && "text-[var(--warning)]",
                                    tab.tone === "error" && "text-[var(--danger)]",
                                  )}
                                >
                                  {tab.tone !== "idle" && tab.tone !== "ok" && (
                                    <StatusDot tone={tab.tone} />
                                  )}
                                  <span>{statusLabel}</span>
                                </span>
                              ) : (
                                <span className="h-[17px]" />
                              )}
                              {tab.agent && (
                                <span className="inline-flex items-center gap-0.5 font-mono text-[10.5px] leading-[15px] text-[var(--fg-subtle)] tabular-nums">
                                  <Zap className="size-2.5 shrink-0 opacity-75" strokeWidth={1.5} />
                                  <span>
                                    {formatAgentStepsInline(
                                      t,
                                      tab.agent.requestCount,
                                      tab.agent.requestBudget,
                                    )}
                                  </span>
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      });

                      if (!useVirtual) {
                        return <div className="space-y-0.5">{rows}</div>;
                      }
                      return (
                        <div
                          style={{
                            height: filteredTabs.length * VIRTUAL_ROW_HEIGHT,
                            position: "relative",
                          }}
                        >
                          <div
                            style={{
                              transform: `translateY(${startIdx * VIRTUAL_ROW_HEIGHT}px)`,
                            }}
                          >
                            {rows}
                          </div>
                        </div>
                      );
                    })()
                  )}
                </div>
                {totalInFlightCount > 0 && (
                  <div className="flex shrink-0 items-center justify-between border-t border-[var(--border)] px-3 py-2 text-[11.5px]">
                    <span className="min-w-0 truncate text-[var(--fg-subtle)] tabular-nums">
                      {summaryText}
                    </span>
                    <button
                      type="button"
                      disabled={stoppingAll}
                      onClick={() => {
                        setSwitcherOpen(false);
                        handleEmergencyStopAll();
                      }}
                      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--control-bg)] px-2 text-[11px] font-medium text-[var(--fg-muted)] shadow-[var(--shadow-control)] transition-colors duration-[120ms] hover:border-[color-mix(in_srgb,var(--danger)_35%,var(--border))] hover:bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] hover:text-[var(--danger)] disabled:opacity-50"
                    >
                      <Square className="size-2.5 fill-current" strokeWidth={1.5} />
                      <span>{t("agentHub.stopAllShort")}</span>
                    </button>
                  </div>
                )}
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {/* Teammate viewing identity bar: "Viewing: XX (dispatched at HH:MM)" */}
        {activeChildTab && (
          <div
            data-testid="teammate-viewing-banner"
            className={cn(
              "ui-fade-in flex min-h-8 items-center justify-between gap-2 border-b border-[var(--border)] px-2 py-1 text-[12px]",
              isUserAttention(activeChildTab.attention)
                ? "bg-[color-mix(in_srgb,var(--warning)_7%,var(--surface))]"
                : "bg-[color-mix(in_srgb,var(--surface)_65%,var(--bg))]",
            )}
          >
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => onSelectSession(rootSessionId)}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <ArrowLeft className="size-3 shrink-0" strokeWidth={1.5} />
                <span>{leadLabel}</span>
              </button>
              <span aria-hidden="true" className="h-3 w-px shrink-0 bg-[var(--border)]" />
              <RoleIcon
                role={activeChildTab.role}
                className="size-3.5 shrink-0 text-[var(--tone-agent)]"
              />
              <span className="min-w-0 truncate font-medium text-[var(--fg)] tabular-nums">
                {activeChildTab.startedAt > 0
                  ? t("agentHub.viewingBanner.withTime", {
                      name: activeChildTab.label,
                      time: formatDispatchClockHHMM(activeChildTab.startedAt),
                    })
                  : t("agentHub.viewingBanner.noTime", {
                      name: activeChildTab.label,
                    })}
              </span>
              {activeChildTab.agent && (
                <span
                  className={cn(
                    "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                    statusBadgeClass(displayAgentStatus(activeChildTab.agent), {
                      reportedEarly: activeChildTab.isReportedEarly,
                      stalled: activeChildTab.isStalled,
                      retired: activeChildTab.isRetired,
                      attention: activeChildTab.attention,
                    }),
                  )}
                >
                  {formatAgentStatus(t, displayAgentStatus(activeChildTab.agent), {
                    reportedEarly: activeChildTab.isReportedEarly,
                    stalled: activeChildTab.isStalled,
                    retired: activeChildTab.isRetired,
                    attention: activeChildTab.attention,
                  })}
                </span>
              )}
              {activeChildTab.agent?.heavyWait && (
                <span className="min-w-0 truncate text-[11.5px] text-[var(--fg-subtle)]">
                  {formatHeavyWait(t, activeChildTab.agent.heavyWait)}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {activeChildTab.agent?.queue && (
                <AgentQueueTrigger
                  queue={activeChildTab.agent.queue}
                  name={activeChildTab.label}
                />
              )}
              {activeChildTab.agent?.heavyWait && (
                <HeavyWaitTrigger
                  wait={activeChildTab.agent.heavyWait}
                  name={activeChildTab.label}
                />
              )}
              {activeChildTab.isActive && activeChildTab.agent && (
                <button
                  type="button"
                  disabled={stoppingChild}
                  onClick={() => {
                    const id = activeChildTab.agent!.id;
                    setStoppingChild(true);
                    void stopAgent(id).finally(() => setStoppingChild(false));
                  }}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--control-bg)] px-2 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:border-[color-mix(in_srgb,var(--danger)_35%,var(--border))] hover:bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] hover:text-[var(--danger)] disabled:opacity-50"
                >
                  <Square className="size-2.5 fill-current opacity-80" strokeWidth={1.5} />
                  <span>{t("agentHub.actions.stopShort")}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => openHub()}
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <Users className="size-3 shrink-0" strokeWidth={1.5} />
                <span>{t("agentHub.title")}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
