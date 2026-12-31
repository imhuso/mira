import { formatTokenCount, synthesizeTeamPlan } from "@mira/ui-api";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  GitBranch,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  Square,
  Trash2,
  Users,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { useLayoutMode } from "../lib/layout-mode.ts";
import { AdaptivePanel } from "./ui/adaptive-panel.tsx";
import { ModelDisplay } from "./models/ModelDisplay.tsx";
import {
  getLocalizedRoleLabel,
  stripRedundantRolePrefix,
} from "../lib/role-display.ts";
import { intentKeyForKind, parseApprovalInfo } from "../lib/approval-display.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import {
  agentUrgencyRank,
  isAgentEffectivelyActive,
  isAgentReportedEarly,
  isAgentRetiredAfterCompletion,
  isAgentStalled,
  isDismissibleFailedAgent,
  isUserAttention,
  useAgentHubStore,
  type AgentHubFilter,
  type AgentRecordView,
  type TeamRunView,
} from "../store/agent-hub-store.ts";
import { toast } from "../store/toast-store.ts";
import { AgentRecoveryActions, useReassignRoles } from "./stream/AgentRecoveryActions.tsx";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { useEffectiveActiveProject } from "../store/effective-project.ts";
import { useSessionStore, type ApprovalItem } from "../store/session-store.ts";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Input } from "./ui/input.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import { SessionRunningBackdrop, StatusDot } from "./ui/status-dot.tsx";
import { Tooltip } from "./ui/tooltip.tsx";
import { formatAgentReason, humanizeReportNoticeText } from "../lib/inbox-report-format.ts";
import { formatAgentTermination } from "../lib/agent-reasons.ts";
import { formatUserError, humanizeError } from "../lib/humanize-error.ts";

import {
  cleanAssignmentText,
  formatAgentStatus,
  formatAttentionReason,
  formatDurationShort,
  formatFriendlyAgentError,
  formatIsolationStatus,
  formatPlanThreadStatus,
  formatRelativeAge,
  formatTeamRunStatus,
  formatStructuredFailureReason,
  isRoleLimitFailure,
  planThreadStateBadgeClass,
  planThreadStateToDot,
  statusBadgeClass,
  statusToDot,
} from "./agent-hub/agent-hub-format.ts";
import { AgentActionBlock } from "./agent-hub/AgentActionBlock.tsx";
import { AgentIsolationDiffDialog } from "./agent-hub/AgentIsolationDiffDialog.tsx";
import { AgentHubRow } from "./agent-hub/AgentHubRow.tsx";
import { TakenOverRedispatchDialog } from "./agent-hub/TakenOverRedispatchDialog.tsx";
import { ModelSwitchNote } from "./agent-hub/ModelSwitchNote.tsx";
import {
  createHubRankBook,
  groupAgentsByRootSession,
  matchesHubQuery,
  orderAgentsFrozen,
  resolveEffectiveHubScope,
  resolveRootSessionId,
  selectScopeAgents,
  sessionParentLookup,
  type AgentHubScope,
  type HubRankBook,
} from "../store/agent-hub-scope.ts";

import {
  agentNeedsApproval,
  displayAgentStatus,
  formatQueueReason,
} from "../lib/agent-queue.ts";
import { AgentQueueDetails, AgentQueueTrigger } from "./agent-hub/AgentQueueDetails.tsx";
import { HeavyWaitDetails, HeavyWaitTrigger } from "./agent-hub/HeavyWaitDetails.tsx";
import { formatHeavyWait } from "../lib/heavy-wait.ts";

const EMPTY_AGENTS: readonly AgentRecordView[] = [];
const EMPTY_ALERTS: readonly import("../store/agent-hub-store.ts").TeamAlertView[] = [];
const EMPTY_RUNS: readonly TeamRunView[] = [];
const EMPTY_ACTIVITY: Readonly<Record<string, import("../store/agent-hub-store.ts").AgentActivityEntry>> = {};
const EMPTY_AGENT_BY_CHILD: Readonly<Record<string, AgentRecordView>> = {};
const EMPTY_ROLE_LABELS: Readonly<
  Record<
    string,
    {
      readonly name: string;
      readonly label?: string;
      readonly labels?: Readonly<Record<string, string>>;
    }
  >
> = {};
const EMPTY_BATCH_BY_SESSION: Readonly<
  Record<string, import("../store/agent-hub-store.ts").TeamBatchInfoView>
> = {};
const EMPTY_PLAN_BY_SESSION: ReturnType<
  typeof useAgentHubStore.getState
>["planBySession"] = {};
const EMPTY_ATTENTION_MAP: ReadonlyMap<
  string,
  import("@mira/ui-api").AgentAttention
> = new Map();
const EMPTY_SESSIONS_BY_ID: Readonly<
  Record<string, import("../store/session-store.ts").SessionSummary>
> = {};
const EMPTY_SESSION_TITLES: Readonly<Record<string, string>> = {};
const EMPTY_APPROVALS: Readonly<Record<string, readonly ApprovalItem[]>> = {};

const AVATAR_COLORS = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)", "var(--c6)"] as const;

/** Stable per-name accent so the same teammate keeps one color everywhere in the drawer. */
function avatarColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length]!;
}

/** One label/value pair of the detail panel's facts grid. */
function HubFact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="whitespace-nowrap text-[var(--fg-subtle)]">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1.5 text-[var(--fg-muted)]">{children}</dd>
    </>
  );
}

function findPendingApprovalForAgent(
  agent: AgentRecordView,
  approvalsBySession: Readonly<Record<string, readonly ApprovalItem[]>>,
): ApprovalItem | null {
  const candidates = [agent.childSessionId, agent.parentSessionId];
  for (const sid of candidates) {
    if (!sid) continue;
    const list = approvalsBySession[sid];
    if (!list) continue;
    const pending = list.find((a) => a.status === "pending");
    if (pending) return pending;
  }
  return null;
}

export const AgentHubDrawer = memo(function AgentHubDrawer() {
  const { t, i18n } = useTranslation();
  const hubOpen = useAgentHubStore((s) => s.hubOpen);
  const closeHub = useAgentHubStore((s) => s.closeHub);
  const filter = useAgentHubStore((s) => s.hubFilter);
  const setFilter = useAgentHubStore((s) => s.setHubFilter);
  const requestedScope = useAgentHubStore((s) => s.hubScope);
  const setHubScope = useAgentHubStore((s) => s.setHubScope);
  const globalAttentionCount = useAgentHubStore((s) =>
    s.hubOpen ? s.attentionAgentsCount : 0,
  );
  const agentByChildSession = useAgentHubStore((s) =>
    s.hubOpen ? s.agentByChildSession : EMPTY_AGENT_BY_CHILD,
  );
  const agents = useAgentHubStore((s) => (s.hubOpen ? s.agents : EMPTY_AGENTS));
  const activityByAgentId = useAgentHubStore((s) =>
    s.hubOpen ? s.activityByAgentId : EMPTY_ACTIVITY,
  );
  const alerts = useAgentHubStore((s) => (s.hubOpen ? s.alerts : EMPTY_ALERTS));
  const teamRuns = useAgentHubStore((s) => (s.hubOpen ? s.teamRuns : EMPTY_RUNS));
  const roleLabels = useAgentHubStore((s) =>
    s.hubOpen ? s.roleLabels : EMPTY_ROLE_LABELS,
  );
  const batchBySession = useAgentHubStore((s) =>
    s.hubOpen ? s.batchBySession : EMPTY_BATCH_BY_SESSION,
  );
  const planBySession = useAgentHubStore((s) =>
    s.hubOpen ? s.planBySession : EMPTY_PLAN_BY_SESSION,
  );
  const shortcut = useKeybindingsStore((s) => s.bindings.agentHub);
  const loading = useAgentHubStore((s) => (s.hubOpen ? s.loading : false));
  const refreshAll = useAgentHubStore((s) => s.refreshAll);
  const sendMessage = useAgentHubStore((s) => s.sendMessage);
  const spawnFollowUpAgent = useAgentHubStore((s) => s.spawnFollowUpAgent);
  const dismissAgent = useAgentHubStore((s) => s.dismissAgent);
  const dismissAllFailedAgents = useAgentHubStore((s) => s.dismissAllFailedAgents);
  const stopAgent = useAgentHubStore((s) => s.stopAgent);
  const stopAllAgents = useAgentHubStore((s) => s.stopAllAgents);
  const killAgent = useAgentHubStore((s) => s.killAgent);
  const redispatchAgent = useAgentHubStore((s) => s.redispatchAgent);
  const tellLeadAgent = useAgentHubStore((s) => s.tellLeadAgent);
  const attentionById = useAgentHubStore((s) =>
    s.hubOpen ? s.attentionByAgentId : EMPTY_ATTENTION_MAP,
  );
  const applyIsolation = useAgentHubStore((s) => s.applyIsolation);
  const discardIsolation = useAgentHubStore((s) => s.discardIsolation);
  const passGate = useAgentHubStore((s) => s.passGate);
  const blockGate = useAgentHubStore((s) => s.blockGate);
  const abortTeamRun = useAgentHubStore((s) => s.abortTeamRun);
  const startTeamRun = useAgentHubStore((s) => s.startTeamRun);

  const sessionsById = useSessionStore((s) =>
    hubOpen ? s.sessionsById : EMPTY_SESSIONS_BY_ID,
  );
  const sessionTitles = useSessionStore((s) =>
    hubOpen ? s.sessionTitles : EMPTY_SESSION_TITLES,
  );
  const activeSessionId = useSessionStore((s) =>
    hubOpen ? s.activeSessionId : null,
  );
  const selectSession = useSessionStore((s) => s.selectSession);
  const layoutMode = useLayoutMode();
  const compact = layoutMode === "compact";
  const respondApproval = useSessionStore((s) => s.respondApproval);
  const approvalsBySession = useSessionStore((s) =>
    hubOpen ? s.approvalsBySession : EMPTY_APPROVALS,
  );
  const storeCwd = useSessionStore((s) => (hubOpen ? s.cwd : ""));
  const activeProject = useEffectiveActiveProject();

  const effectiveCwd =
    activeProject?.path ?? (storeCwd && storeCwd !== "." ? storeCwd : "");

  const [messagingAgentId, setMessagingAgentId] = useState<string | null>(null);
  const [messageText, setMessageText] = useState("");
  const [sendingMsg, setSendingMsg] = useState(false);
  const [showTimeline, setShowTimeline] = useState(false);
  const [flowComposerOpen, setFlowComposerOpen] = useState(false);
  const [flowGoal, setFlowGoal] = useState("");
  const [startingFlow, setStartingFlow] = useState(false);
  const [patchBusyId, setPatchBusyId] = useState<string | null>(null);
  const [previewDiffAgent, setPreviewDiffAgent] = useState<AgentRecordView | null>(null);
  const [conflictDetailsOpenId, setConflictDetailsOpenId] = useState<string | null>(null);
  const [errorDetailsOpenId, setErrorDetailsOpenId] = useState<string | null>(null);
  const [viewModeOverride, setViewModeOverride] = useState<"threads" | "members" | null>(null);
  const [expandedThreadIds, setExpandedThreadIds] = useState<Readonly<Record<string, boolean>>>({});
  const listContainerRef = useRef<HTMLDivElement>(null);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [dismissingAll, setDismissingAll] = useState(false);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [now, setNow] = useState<number>(() => Date.now());
  const [abortingFlow, setAbortingFlow] = useState(false);
  const [confirm, setConfirm] = useState<
    | { kind: "kill"; agent: AgentRecordView }
    | { kind: "stopAll" }
    | { kind: "abortFlow"; runId: string; goal: string }
    | null
  >(null);
  // Kept after closing so the dialog copy stays stable during its exit motion.
  const [takeoverAgent, setTakeoverAgent] = useState<AgentRecordView | null>(null);
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [takeoverRole, setTakeoverRole] = useState<string | undefined>(undefined);
  const [assignmentOpenId, setAssignmentOpenId] = useState<string | null>(null);
  const flowInputRef = useRef<HTMLInputElement>(null);
  const messageInputRef = useRef<HTMLInputElement>(null);
  const queryInputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  // Roster ranks frozen while the hub is open; reset on close.
  const rankBookRef = useRef<HubRankBook>(createHubRankBook());

  useEffect(() => {
    if (hubOpen) return;
    rankBookRef.current = createHubRankBook();
    setQuery("");
    setSelectedAgentId(null);
  }, [hubOpen]);

  useEffect(() => {
    if (flowComposerOpen) flowInputRef.current?.focus();
  }, [flowComposerOpen]);

  useEffect(() => {
    if (messagingAgentId) messageInputRef.current?.focus();
  }, [messagingAgentId]);

  useEffect(() => {
    if (hubOpen) {
      void refreshAll(activeSessionId, effectiveCwd);
    }
  }, [hubOpen, activeSessionId, effectiveCwd, refreshAll]);

  useEffect(() => {
    if (!hubOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !e.isComposing &&
        e.keyCode !== 229
      ) {
        if (
          document.querySelector(
            '[data-blocking-overlay="true"]:not([data-testid="agent-hub-drawer"]), [role="dialog"]:not([data-testid="agent-hub-drawer"]), [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]',
          )
        ) {
          return;
        }
        e.preventDefault();
        closeHub();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hubOpen, closeHub]);

  const alertsByAgent = useMemo(() => {
    const map = new Map<string, (typeof alerts)[number]>();
    for (const a of alerts) {
      if (!map.has(a.agentId)) map.set(a.agentId, a);
    }
    return map;
  }, [alerts]);

  const parentOf = useMemo(
    () => sessionParentLookup(sessionsById, agentByChildSession),
    [sessionsById, agentByChildSession],
  );
  const activeRootSessionId = useMemo(
    () => resolveRootSessionId(activeSessionId, parentOf),
    [activeSessionId, parentOf],
  );
  const scope: AgentHubScope = resolveEffectiveHubScope(requestedScope, activeRootSessionId);

  const activeSessionAgents = useMemo(
    () => (activeRootSessionId ? selectScopeAgents(agents, activeRootSessionId) : EMPTY_AGENTS),
    [activeRootSessionId, agents],
  );
  // Every count, banner and batch action below follows the selected range.
  const scopedAgents = scope === "session" ? activeSessionAgents : agents;

  const { activeCount, attentionCount, dismissibleCount } = useMemo(() => {
    let active = 0;
    let attention = 0;
    let dismissible = 0;
    for (const a of scopedAgents) {
      if (isAgentEffectivelyActive(a)) active += 1;
      if (isUserAttention(attentionById.get(a.id))) attention += 1;
      if (isDismissibleFailedAgent(a)) dismissible += 1;
    }
    return {
      activeCount: active,
      attentionCount: attention,
      dismissibleCount: dismissible,
    };
  }, [scopedAgents, attentionById]);
  const otherSessionsAttention =
    scope === "session" ? Math.max(0, globalAttentionCount - attentionCount) : 0;

  // Mutually exclusive buckets so tiles and the distribution bar sum to the team size.
  const overview = useMemo(() => {
    let running = 0;
    let attention = 0;
    let queued = 0;
    let done = 0;
    let failed = 0;
    let tokens = 0;
    let cost = 0;
    for (const a of scopedAgents) {
      const isAct = isAgentEffectivelyActive(a);
      if (isUserAttention(attentionById.get(a.id))) attention += 1;
      else if (displayAgentStatus(a) === "queued") queued += 1;
      else if (isAct) running += 1;
      else if (isAgentRetiredAfterCompletion(a)) done += 1;
      else if (
        a.status === "failed" ||
        a.status === "killed" ||
        a.status === "expired"
      )
        failed += 1;
      else done += 1;
      tokens += a.tokens;
      cost += a.cost;
    }
    return { running, queued, attention, done, failed, tokens, cost };
  }, [scopedAgents, attentionById]);

  useEffect(() => {
    if (!hubOpen || activeCount === 0) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hubOpen, activeCount]);

  // Ranked over the whole registry so switching range or filter never re-ranks rows.
  const orderedAgents = useMemo(
    () =>
      orderAgentsFrozen(rankBookRef.current, agents, (a) =>
        agentUrgencyRank(a, attentionById.get(a.id)),
      ),
    [agents, attentionById],
  );

  const filteredAgents = useMemo(() => {
    const scopeIds =
      scope === "session" ? new Set(activeSessionAgents.map((a) => a.id)) : null;
    const q = query.trim();
    return orderedAgents.filter((a) => {
      if (scopeIds && !scopeIds.has(a.id)) return false;
      if (filter === "active" && !isAgentEffectivelyActive(a)) return false;
      if (filter === "attention" && !isUserAttention(attentionById.get(a.id))) return false;
      if (!q) return true;
      return matchesHubQuery(q, [
        a.name,
        a.role,
        getLocalizedRoleLabel(a.role, t, roleLabels),
        cleanAssignmentText(a.assignment),
        activityByAgentId[a.id]?.text ?? a.lastActivity,
      ]);
    });
  }, [
    orderedAgents,
    scope,
    activeSessionAgents,
    filter,
    attentionById,
    query,
    t,
    roleLabels,
    activityByAgentId,
  ]);

  // `all` range: one group per root session, placed where its first row ranks.
  const groupedByRoot = useMemo(() => {
    if (scope !== "all") return null;
    return groupAgentsByRootSession(
      filteredAgents,
      (sid) => resolveRootSessionId(sid, parentOf) ?? sid,
    ).map(({ rootSessionId, items }) => ({
      rootSessionId,
      items,
      title:
        sessionsById[rootSessionId]?.title ??
        sessionTitles[rootSessionId] ??
        (rootSessionId ? rootSessionId.slice(0, 10) : t("agentHub.defaultGroup")),
    }));
  }, [scope, filteredAgents, parentOf, sessionsById, sessionTitles, t]);

  const displayOrder = useMemo(
    () => (groupedByRoot ? groupedByRoot.flatMap((g) => g.items) : filteredAgents),
    [groupedByRoot, filteredAgents],
  );

  const activeBatch = activeSessionId
    ? batchBySession[activeSessionId]
    : undefined;

  const activePlan = activeRootSessionId
    ? (planBySession[activeRootSessionId] ??
       (activeSessionId ? planBySession[activeSessionId] : undefined) ??
       null)
    : null;

  const planView = useMemo(
    () => synthesizeTeamPlan(activePlan, activeSessionAgents, attentionById),
    [activePlan, activeSessionAgents, attentionById],
  );

  // Auto-select view mode: when no plan or only 1–2 members/tasks, show
  // teammate roster without a view-mode segmented control; with a multi-task plan,
  // default to Outcome Threads ("threads").
  const showOutcomeViewToggle = Boolean(
    scope === "session" &&
    planView.found &&
      planView.threads.length > 0 &&
      Math.max(activeSessionAgents.length, planView.totalTasks) > 2,
  );
  const effectiveViewMode: "threads" | "members" = showOutcomeViewToggle
    ? (viewModeOverride ?? "threads")
    : "members";

  // Master–detail: side by side unless compact, where the
  // detail replaces the list until "back".
  const splitView = !compact && effectiveViewMode === "members";
  const selectedAgent = useMemo(() => {
    if (selectedAgentId) {
      const hit = displayOrder.find((a) => a.id === selectedAgentId);
      if (hit) return hit;
    }
    return splitView ? (displayOrder[0] ?? null) : null;
  }, [displayOrder, selectedAgentId, splitView]);
  const showDetail = effectiveViewMode === "members" && selectedAgent !== null;
  const selectAgent = useCallback((agentId: string) => setSelectedAgentId(agentId), []);
  const selectedId = selectedAgent?.id;
  useEffect(() => setAssignmentOpenId(null), [selectedId]);
  const otherRoles = useReassignRoles(selectedAgent?.role);

  useEffect(() => {
    if (!hubOpen || compact) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        document.querySelector(
          '[role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [role="dialog"]:not([data-testid="agent-hub-drawer"])',
        )
      ) {
        return;
      }
      const target = e.target instanceof HTMLElement ? e.target : null;
      const inQuery = target !== null && target === queryInputRef.current;
      const typing =
        !inQuery &&
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);
      if (typing) return;
      if (e.key === "/" && !inQuery) {
        e.preventDefault();
        queryInputRef.current?.focus();
        return;
      }
      if (effectiveViewMode !== "members" || displayOrder.length === 0) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const cur = selectedAgent ? displayOrder.indexOf(selectedAgent) : -1;
        const nextIdx =
          e.key === "ArrowDown"
            ? Math.min(displayOrder.length - 1, cur + 1)
            : Math.max(0, cur - 1);
        const next = displayOrder[nextIdx]!;
        setSelectedAgentId(next.id);
        requestAnimationFrame(() => {
          listContainerRef.current
            ?.querySelector(`[data-hub-row-id="${CSS.escape(next.id)}"]`)
            ?.scrollIntoView({ block: "nearest" });
        });
        return;
      }
      if (!selectedAgent) return;
      if (e.key === "Enter" && (inQuery || target?.tagName !== "BUTTON")) {
        if (!selectedAgent.childSessionId) return;
        e.preventDefault();
        selectSession(selectedAgent.childSessionId);
        closeHub();
        return;
      }
      if ((e.key === "x" || e.key === "X") && !inQuery && selectedAgent.status !== "killed") {
        e.preventDefault();
        setConfirm({ kind: "kill", agent: selectedAgent });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    hubOpen,
    compact,
    effectiveViewMode,
    displayOrder,
    selectedAgent,
    selectSession,
    closeHub,
  ]);

  const describeApproval = (agent: AgentRecordView) => {
    const pending = agentNeedsApproval(agent)
      ? findPendingApprovalForAgent(agent, approvalsBySession)
      : null;
    if (!pending) return null;
    const parsed = parseApprovalInfo(pending.action, pending.detail, effectiveCwd || undefined);
    return {
      pending,
      action: t(intentKeyForKind(parsed.classified.kind), { name: parsed.rawToolName }),
      target: parsed.bashCommand ?? parsed.target,
    };
  };

  const renderRow = (agent: AgentRecordView) => {
    const attention = attentionById.get(agent.id);
    const attentionReason = formatAttentionReason(t, attention, {
      approvalAction: describeApproval(agent)?.action,
    });
    const roleLabel = getLocalizedRoleLabel(agent.role, t, roleLabels);
    const sameAsName = roleLabel.toLowerCase() === agent.name.trim().toLowerCase();
    const activity = humanizeReportNoticeText(
      activityByAgentId[agent.id]?.text ?? agent.lastActivity ?? "",
      t,
    );
    const assignment = cleanAssignmentText(agent.assignment);
    const active = isAgentEffectivelyActive(agent);
    const terminated = isAgentRetiredAfterCompletion(agent)
      ? undefined
      : formatAgentTermination(t, agent);
    const secondary = terminated || (active && activity) || assignment || activity;
    return (
      <AgentHubRow
        key={agent.id}
        agent={agent}
        displayName={sameAsName ? agent.name : stripRedundantRolePrefix(agent.name, roleLabel)}
        {...(agent.role !== "task" && !sameAsName ? { roleLabel } : {})}
        secondary={
          attentionReason
            ? attentionReason
            : agent.heavyWait && active
              ? formatHeavyWait(t, agent.heavyWait)
              : agent.queue
                ? formatQueueReason(t, agent.queue)
                : agent.modelSwitch && !terminated
                  ? [t("agentHub.modelSwitch.title"), secondary].filter(Boolean).join(" · ")
                  : secondary
        }
        {...(alertsByAgent.has(agent.id) ? { alert: alertsByAgent.get(agent.id)! } : {})}
        attention={attention}
        selected={selectedAgent?.id === agent.id}
        now={!agent.queue && (active || agent.endedAt === undefined) ? now : 0}
        onSelect={selectAgent}
      />
    );
  };

  const activeSessionAgentById = useMemo(() => {
    const map = new Map<string, AgentRecordView>();
    for (const a of activeSessionAgents) {
      map.set(a.id, a);
    }
    return map;
  }, [activeSessionAgents]);

  /** Shows a teammate's detail from any view; compact swaps the list for it. */
  const openAgentDetail = (agentId: string) => {
    setQuery("");
    setViewModeOverride("members");
    setSelectedAgentId(agentId);
    requestAnimationFrame(() => {
      listContainerRef.current
        ?.querySelector(`[data-hub-row-id="${CSS.escape(agentId)}"]`)
        ?.scrollIntoView?.({ block: "nearest" });
    });
  };

  const handleJumpToAttention = () => {
    const userItems = scopedAgents.filter((a) => isUserAttention(attentionById.get(a.id)));
    if (userItems.length === 1) {
      setFilter("attention");
      openAgentDetail(userItems[0]!.id);
      return;
    }
    if (effectiveViewMode === "threads" && planView.found) {
      const blockedThread = planView.threads.find((th) => th.state === "blocked");
      if (blockedThread) {
        setExpandedThreadIds((prev) => ({ ...prev, [blockedThread.id]: true }));
        requestAnimationFrame(() => {
          const el = listContainerRef.current?.querySelector(
            `[data-testid="hub-plan-thread-${blockedThread.id}"]`,
          );
          if (el && "scrollIntoView" in el) {
            (el as HTMLElement).scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        });
        return;
      }
      setExpandedThreadIds((prev) => ({ ...prev, __other__: true }));
    }
    if (filter !== "attention") {
      setFilter("attention");
    }
    requestAnimationFrame(() => {
      const el = listContainerRef.current?.querySelector(
        '[data-hub-attention-item="true"]',
      );
      if (el && "scrollIntoView" in el) {
        (el as HTMLElement).scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });
  };

  const handleAskAuthorResolveConflict = async (agent: AgentRecordView) => {
    if (patchBusyId === agent.id) return;
    setPatchBusyId(agent.id);
    const conflictNote = t("agentHub.conflictAskAuthorPrompt");
    try {
      const isTerminal =
        agent.status === "failed" ||
        agent.status === "killed" ||
        agent.status === "expired";
      if (isTerminal && agent.continuable !== true && agent.parentSessionId) {
        await spawnFollowUpAgent({
          sessionId: agent.parentSessionId,
          task: agent.assignment
            ? `${agent.assignment}\n\n${conflictNote}`
            : conflictNote,
          role: agent.role,
          name: agent.name,
          supersedesAgentId: agent.id,
        });
      } else {
        await sendMessage(agent.id, conflictNote);
      }
      toast.success(t("agentHub.actions.instructSent", { name: agent.name }));
    } catch {
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setPatchBusyId(null);
    }
  };

  const runRedispatch = async (agent: AgentRecordView, role?: string) => {
    try {
      if (role) await redispatchAgent(agent.id, { role });
      else await redispatchAgent(agent.id);
    } catch (err: unknown) {
      console.error("[agent-hub] redispatch failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    }
  };

  const requestRedispatch = (agent: AgentRecordView, role?: string) => {
    if (agent.takenOverBy) {
      setTakeoverAgent(agent);
      setTakeoverRole(role);
      setTakeoverOpen(true);
      return;
    }
    void runRedispatch(agent, role);
  };

  const handToLead = async (agent: AgentRecordView) => {
    try {
      await tellLeadAgent(agent.id);
      toast.success(t("agentHub.takeover.toldLead", { name: agent.name }));
    } catch (err: unknown) {
      console.error("[agent-hub] tell lead failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    }
  };

  const runPatchAction = async (
    agentId: string,
    action: (id: string) => Promise<{ readonly ok: boolean }>,
  ) => {
    setPatchBusyId(agentId);
    try {
      const res = await action(agentId);
      if (res?.ok === false) toast.error(t("agentHub.actions.actionFailed"));
    } catch (err: unknown) {
      console.error("[agent-hub] patch action failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setPatchBusyId(null);
    }
  };
  const applyPatch = (agentId: string) => void runPatchAction(agentId, applyIsolation);
  const discardPatch = (agentId: string) => void runPatchAction(agentId, discardIsolation);

  // Timeline bounds
  const timelineBounds = useMemo(() => {
    if (filteredAgents.length === 0) return null;
    const now = Date.now();
    const minStart = Math.min(...filteredAgents.map((a) => a.startedAt));
    const maxEnd = Math.max(
      now,
      ...filteredAgents.map((a) => a.endedAt ?? now),
    );
    const span = Math.max(1000, maxEnd - minStart);
    return { minStart, maxEnd, span };
  }, [filteredAgents]);

  const handleSendMessage = async (agent: AgentRecordView) => {
    const text = messageText.trim();
    if (!text || sendingMsg) return;
    setSendingMsg(true);
    try {
      const isTerminal =
        agent.status === "failed" ||
        agent.status === "killed" ||
        agent.status === "expired";
      if (isTerminal && agent.continuable !== true && agent.parentSessionId) {
        await spawnFollowUpAgent({
          sessionId: agent.parentSessionId,
          task: agent.assignment ? `${agent.assignment}\n\n${text}` : text,
          role: agent.role,
          name: agent.name,
          supersedesAgentId: agent.id,
        });
      } else {
        await sendMessage(agent.id, text);
      }
      setMessageText("");
      setMessagingAgentId(null);
    } finally {
      setSendingMsg(false);
    }
  };

  const handleStartFlow = async () => {
    const goal = flowGoal.trim();
    if (!goal || !effectiveCwd || startingFlow) return;
    setStartingFlow(true);
    try {
      await startTeamRun(effectiveCwd, goal, activeSessionId);
      setFlowGoal("");
      setFlowComposerOpen(false);
    } finally {
      setStartingFlow(false);
    }
  };

  const panelBody = (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-sidebar)]">
      {/* Top bar */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] px-4">
        <div className="flex min-w-0 items-center gap-2">
          <Users className="size-4 shrink-0 text-[var(--tone-agent)]" strokeWidth={1.5} />
          <span className="truncate text-[13.5px] font-medium tracking-[-0.01em] text-[var(--fg)]">
            {t("agentHub.title")}
          </span>
          {!compact && (
            <kbd className="font-mono text-[10.5px] text-[var(--fg-subtle)]">
              {formatKeybindingDisplay(shortcut)}
            </kbd>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant={flowComposerOpen ? "secondary" : "ghost"}
            size="sm"
            aria-expanded={flowComposerOpen}
            onClick={() => setFlowComposerOpen((v) => !v)}
            className="h-7 gap-1 px-2.5 text-[12px]"
            aria-label={t("agentHub.newFlow")}
          >
            <Plus className="size-3.5" strokeWidth={1.5} />
            {!compact && <span>{t("agentHub.newFlow")}</span>}
          </Button>
          <IconButton
            label={t("common.refresh")}
            onClick={() => void refreshAll(activeSessionId, effectiveCwd)}
            className="touch-target"
          >
            <RefreshCw
              className={cn("size-3.5", loading && "status-arc-spin")}
              strokeWidth={1.5}
            />
          </IconButton>
          {!compact && (
            <IconButton
              label={t("common.close")}
              onClick={closeHub}
              className="touch-target"
            >
              <X className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          )}
        </div>
      </div>

        {/* Top attention summary banner ("N items need your action") */}
        {attentionCount > 0 && (
          <button
            type="button"
            data-testid="agent-hub-attention-banner"
            onClick={handleJumpToAttention}
            className="flex h-9 w-full shrink-0 cursor-pointer items-center justify-between gap-2 border-b border-[color-mix(in_srgb,var(--warning)_24%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-4 text-left text-[12px] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
          >
            <span className="inline-flex min-w-0 items-center gap-2 font-medium text-[var(--warning)]">
              <StatusDot tone="waiting" size="sm" />
              <span className="truncate">
                {t("agentHub.attentionSummaryBanner", { count: attentionCount })}
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-0.5 text-[11.5px] text-[var(--fg-muted)]">
              <span>{t("agentHub.locateAttention")}</span>
              <ChevronRight className="size-3.5" strokeWidth={1.5} />
            </span>
          </button>
        )}

        {/* Other sessions' pending items while scoped to this session (fixed slot, disclosure motion) */}
        <div
          className="ui-disclosure shrink-0"
          data-open={otherSessionsAttention > 0 ? "true" : "false"}
          inert={otherSessionsAttention === 0 || undefined}
        >
          <div className="ui-disclosure-inner">
            <button
              type="button"
              data-testid="agent-hub-other-sessions-hint"
              onClick={() => {
                setHubScope("all");
                setFilter("attention");
              }}
              className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 border-b border-[var(--border)] px-4 text-left text-[11.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
            >
              <span className="truncate">
                {t("agentHub.scope.otherPending", { count: otherSessionsAttention })}
              </span>
              <span className="inline-flex shrink-0 items-center gap-0.5">
                <span>{t("agentHub.scope.viewOther")}</span>
                <ChevronRight className="size-3.5" strokeWidth={1.5} />
              </span>
            </button>
          </div>
        </div>

        {/* Filter bar — range, "Attention" first status filter, optional Outcome/Members switcher, text filter */}
        <div className="shrink-0 space-y-2 border-b border-[var(--border)] px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<AgentHubScope>
              value={scope}
              onValueChange={setHubScope}
              size="sm"
              ariaLabel={t("agentHub.scope.aria")}
              options={[
                {
                  value: "session",
                  label: t("agentHub.scope.session"),
                  disabled: !activeRootSessionId,
                  ...(activeSessionAgents.length > 0
                    ? { count: activeSessionAgents.length }
                    : {}),
                },
                {
                  value: "all",
                  label: t("agentHub.scope.all"),
                  ...(agents.length > 0 ? { count: agents.length } : {}),
                },
              ]}
            />
            {showOutcomeViewToggle && (
              <SegmentedControl<"threads" | "members">
                value={effectiveViewMode}
                onValueChange={setViewModeOverride}
                size="sm"
                ariaLabel={t("agentHub.viewModeAria")}
                options={[
                  { value: "threads", label: t("agentHub.viewByOutcome") },
                  { value: "members", label: t("agentHub.viewByMembers") },
                ]}
              />
            )}
            <SegmentedControl<AgentHubFilter>
              value={filter}
              onValueChange={setFilter}
              size="sm"
              ariaLabel={t("agentHub.title")}
              options={[
                {
                  value: "attention",
                  label: t("agentHub.filterAttention"),
                  ...(attentionCount > 0 ? { count: attentionCount } : {}),
                },
                {
                  value: "active",
                  label: t("agentHub.filterActive"),
                  ...(activeCount > 0 ? { count: activeCount } : {}),
                },
                {
                  value: "all",
                  label: t("agentHub.filterAll"),
                  ...(scopedAgents.length > 0 ? { count: scopedAgents.length } : {}),
                },
              ]}
            />
          </div>
          <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
              aria-hidden="true"
            />
            <Input
              ref={queryInputRef}
              size="sm"
              data-testid="agent-hub-query"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape" && query) {
                  e.preventDefault();
                  setQuery("");
                }
              }}
              placeholder={t("agentHub.queryPlaceholder")}
              aria-label={t("agentHub.queryPlaceholder")}
              className="w-full pl-7"
            />
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {dismissibleCount > 0 && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="agent-hub-dismiss-all"
                disabled={dismissingAll}
                onClick={() => {
                  setDismissingAll(true);
                  void dismissAllFailedAgents(
                    scope === "session" && activeRootSessionId
                      ? { sessionId: activeRootSessionId }
                      : undefined,
                  )
                    .then(({ dismissedCount }) => {
                      if (dismissedCount > 0) {
                        toast.success(
                          t("agentHub.dismissedToast", { count: dismissedCount }),
                        );
                      }
                    })
                    .catch(() => {
                      toast.error(t("agentHub.actions.actionFailed"));
                    })
                    .finally(() => setDismissingAll(false));
                }}
                className="h-7 shrink-0 gap-1 px-2.5 text-[12px] text-[var(--fg-muted)] hover:text-[var(--fg)]"
              >
                <Check className="size-3" strokeWidth={1.5} />
                <span>
                  {t("agentHub.dismissAllFailed", { count: dismissibleCount })}
                </span>
              </Button>
            )}
            {activeCount > 0 && (
              <Button
                variant="ghost"
                size="sm"
                disabled={stoppingAll}
                onClick={() => setConfirm({ kind: "stopAll" })}
                className="h-7 shrink-0 gap-1 px-2.5 text-[12px] text-[var(--fg-muted)] hover:text-[var(--danger)]"
              >
                <Square className="size-2.5 fill-current" strokeWidth={1.5} />
                <span>
                  {t("agentHub.stopAll", { count: activeCount })}
                </span>
              </Button>
            )}
          </div>
          </div>
        </div>

        {/* Optional Flow Template quick launcher (smooth .ui-disclosure) */}
        <div
          className="ui-disclosure shrink-0"
          data-open={flowComposerOpen ? "true" : "false"}
          inert={!flowComposerOpen || undefined}
        >
          <div className="ui-disclosure-inner">
            <div className="border-b border-[var(--border)] bg-[var(--surface)] px-4 py-3">
              <div className="flex items-center gap-2">
                <input
                  ref={flowInputRef}
                  type="text"
                  value={flowGoal}
                  onChange={(e) => setFlowGoal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Enter") {
                      void handleStartFlow();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setFlowComposerOpen(false);
                    }
                  }}
                  placeholder={t("agentHub.flowGoalPlaceholder")}
                  className="ui-input min-w-0 flex-1"
                />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!flowGoal.trim() || !effectiveCwd || startingFlow}
                  onClick={() => void handleStartFlow()}
                >
                  {t("agentHub.startFlow")}
                </Button>
              </div>
              {!effectiveCwd && (
                <p className="mt-1.5 text-[11.5px] text-[var(--fg-subtle)]">
                  {t("agentHub.flowNeedsProject")}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Team overview: stat tiles + status distribution */}
        {scopedAgents.length > 0 && (
          <div className={cn("shrink-0 border-b border-[var(--border)] px-4", compact ? "space-y-2 py-2" : "space-y-2.5 py-3")}>
            {compact ? (
              <div className="flex items-center justify-between gap-2" data-testid="agent-hub-overview-compact">
                {(
                  [
                    { key: "running", value: overview.running, tone: "var(--info)" },
                    ...(overview.queued > 0
                      ? [{ key: "queued", value: overview.queued, tone: "var(--fg-muted)" } as const]
                      : []),
                    { key: "attention", value: overview.attention, tone: "var(--warning)" },
                    { key: "done", value: overview.done, tone: "var(--success)" },
                    { key: "failed", value: overview.failed, tone: "var(--danger)" },
                  ] as const
                ).map(({ key, value, tone }) => (
                  <div
                    key={key}
                    data-testid={`agent-hub-stat-${key}`}
                    data-stat-value={value}
                    className="flex min-w-0 items-baseline gap-1"
                  >
                    <span
                      className="size-1.5 shrink-0 self-center rounded-full"
                      style={{ background: value > 0 ? tone : "var(--border)" }}
                    />
                    <span
                      className="font-mono text-[13px] font-medium tabular-nums"
                      style={{ color: value > 0 ? "var(--fg)" : "var(--fg-subtle)" }}
                    >
                      {value}
                    </span>
                    <span className="truncate text-[11px] text-[var(--fg-subtle)]">
                      {t(`agentHub.overview.${key}`)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
            <div className={cn("grid gap-2", overview.queued > 0 ? "grid-cols-5" : "grid-cols-4")}>
              {(
                [
                  { key: "running", value: overview.running, tone: "var(--info)", icon: Activity },
                  ...(overview.queued > 0
                    ? [{ key: "queued", value: overview.queued, tone: "var(--fg-muted)", icon: Clock } as const]
                    : []),
                  { key: "attention", value: overview.attention, tone: "var(--warning)", icon: AlertTriangle },
                  { key: "done", value: overview.done, tone: "var(--success)", icon: Check },
                  { key: "failed", value: overview.failed, tone: "var(--danger)", icon: AlertCircle },
                ] as const
              ).map(({ key, value, tone, icon: Icon }) => (
                <div
                  key={key}
                  data-testid={`agent-hub-stat-${key}`}
                  data-stat-value={value}
                  className="rounded-[10px] border border-[var(--border)] bg-[var(--control-bg)] px-2.5 py-2 shadow-[var(--shadow-control)]"
                >
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
                    <Icon
                      className="size-3 shrink-0"
                      strokeWidth={1.75}
                      style={{ color: value > 0 ? tone : undefined }}
                    />
                    <span className="truncate">{t(`agentHub.overview.${key}`)}</span>
                  </div>
                  <div
                    className="mt-1 font-mono text-[17px] leading-5 font-medium tabular-nums"
                    style={{ color: value > 0 ? "var(--fg)" : "var(--fg-subtle)" }}
                  >
                    {value}
                  </div>
                </div>
              ))}
            </div>
            )}
            <div className="flex items-center gap-3">
              <div
                className="flex h-1.5 flex-1 gap-[2px] overflow-hidden rounded-full bg-[var(--surface)]"
                role="img"
                aria-label={t("agentHub.overview.distribution")}
              >
                {(
                  [
                    [overview.running, "var(--info)"],
                    [overview.queued, "var(--border-strong)"],
                    [overview.attention, "var(--warning)"],
                    [overview.done, "var(--success)"],
                    [overview.failed, "var(--danger)"],
                  ] as const
                )
                  .filter(([n]) => n > 0)
                  .map(([n, color]) => (
                    <span
                      key={color}
                      className="h-full transition-[flex-grow] duration-[240ms] ease-[var(--ease)]"
                      style={{ flexGrow: n, background: color }}
                    />
                  ))}
              </div>
              {(overview.tokens > 0 || overview.cost > 0) && (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
                  {overview.tokens > 0 && formatTokenCount(overview.tokens, i18n.language)}
                  {overview.tokens > 0 && overview.cost > 0 && " · "}
                  {overview.cost > 0 && `$${overview.cost.toFixed(2)}`}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Session outcome plan goal strip (goal.title + progress only) */}
        {planView.found && planView.plan ? (
          <div
            data-testid="agent-hub-plan-goal"
            className="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-[12px]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium text-[var(--fg)]">
                {planView.plan.goal.title}
              </span>
              {planView.totalTasks > 0 && (
                <span className="shrink-0 font-mono tabular-nums text-[11.5px] text-[var(--fg-subtle)]">
                  {t("agentHub.threadCompletedCount", {
                    done: planView.completedTasks,
                    total: planView.totalTasks,
                  })}
                </span>
              )}
            </div>
          </div>
        ) : activeBatch?.found ? (
          <div className="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium text-[var(--fg)]">
                {activeBatch.title ||
                  t("agentHub.activeBatch")}
              </span>
              {activeBatch.summary && (
                <span className="shrink-0 tabular-nums text-[11.5px] text-[var(--fg-subtle)]">
                  {activeBatch.summary}
                </span>
              )}
            </div>
          </div>
        ) : null}

        {/* Main area: roster list + detail panel in members view */}
        <div className="flex min-h-0 flex-1">
        <div
          ref={listContainerRef}
          data-testid="agent-hub-list"
          className={cn(
            "min-h-0 space-y-4 overflow-y-auto py-3.5",
            showDetail && splitView
              ? "w-[300px] shrink-0 border-r border-[var(--border)] px-2"
              : "min-w-0 flex-1 px-4",
            showDetail && compact && "hidden",
          )}
        >
          {/* Flow template runs (merged from TeamPanel) */}
          {teamRuns.length > 0 && (
            <div className="space-y-1.5">
              <div className="px-0.5 text-[11.5px] font-medium text-[var(--fg-subtle)]">
                {t("agentHub.flowRuns")}
              </div>
              {teamRuns.slice(0, 5).map((run) => (
                <div
                  key={run.id}
                  className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                      {run.goal}
                    </span>
                    <div className="flex items-center gap-1">
                      <span className="rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                        {formatTeamRunStatus(t, run.status)}
                      </span>
                      {(run.status === "running" ||
                        run.status === "waiting_gate") && (
                        <IconButton
                          small
                          label={t("agentHub.abortFlow")}
                          onClick={() =>
                            setConfirm({ kind: "abortFlow", runId: run.id, goal: run.goal })
                          }
                        >
                          <Square className="size-3" strokeWidth={1.5} />
                        </IconButton>
                      )}
                    </div>
                  </div>
                  <div className="space-y-1">
                    {run.steps.map((step) => (
                      <div
                        key={step.id}
                        className="flex h-7 items-center justify-between gap-2 rounded-[7px] px-2 text-[12px] hover:bg-[var(--hover)]"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <StatusDot
                            tone={
                              step.status === "running"
                                ? "running"
                                : step.status === "blocked"
                                  ? "error"
                                  : step.status === "passed"
                                    ? "ok"
                                    : "idle"
                            }
                          />
                          <span className="truncate text-[var(--fg)]">
                            {step.label}
                          </span>
                          {step.role && (
                            <span className="text-[11px] text-[var(--fg-subtle)]">
                              {getLocalizedRoleLabel(step.role, t, roleLabels)}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {step.kind === "gate" && step.status === "running" && (
                            <>
                              <Button
                                variant="secondary"
                                size="sm"
                                className="h-6 px-2 text-[11px]"
                                onClick={() => void passGate(run.id, step.id)}
                              >
                                <Check className="size-3" strokeWidth={1.75} />
                                <span>
                                  {t("inspector.teamGatePass")}
                                </span>
                              </Button>
                              <IconButton
                                small
                                label={t("inspector.teamGateBlock")}
                                onClick={() =>
                                  void blockGate(
                                    run.id,
                                    step.id,
                                    t("agentHub.blockedByUser"),
                                  )
                                }
                              >
                                <ShieldAlert
                                  className="size-3.5"
                                  strokeWidth={1.5}
                                />
                              </IconButton>
                            </>
                          )}
                          {step.childSessionId && (
                            <IconButton
                              small
                              label={t("stream.openSession")}
                              onClick={() => {
                                selectSession(step.childSessionId!);
                                closeHub();
                              }}
                            >
                              <ArrowUpRight
                                className="size-3"
                                strokeWidth={1.5}
                              />
                            </IconButton>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Outcome Threads view (flat single-line headers + 180ms disclosure, no Box-in-Box) */}
          {effectiveViewMode === "threads" && planView.found && (
            <div data-testid="agent-hub-outcome-threads" className="space-y-1">
              {planView.threads.map((thread) => {
                const threadAgents = thread.matchedAgentIds
                  .map((id) => activeSessionAgentById.get(id))
                  .filter((a): a is AgentRecordView => {
                    if (!a) return false;
                    if (filter === "active") return isAgentEffectivelyActive(a);
                    if (filter === "attention") return isUserAttention(attentionById.get(a.id));
                    return true;
                  });
                if (filter !== "all" && threadAgents.length === 0) {
                  return null;
                }
                const isExpanded = expandedThreadIds[thread.id] === true;
                const dotTone = planThreadStateToDot(thread.state);
                const statusText = formatPlanThreadStatus(t, thread.state);
                return (
                  <div
                    key={thread.id}
                    data-testid={`hub-plan-thread-${thread.id}`}
                    data-thread-state={thread.state}
                    data-hub-attention-item={thread.state === "blocked" ? "true" : undefined}
                  >
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpandedThreadIds((prev) => ({
                          ...prev,
                          [thread.id]: !isExpanded,
                        }))
                      }
                      className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ChevronRight
                          className={cn(
                            "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[180ms] ease-[var(--ease)]",
                            isExpanded && "rotate-90",
                          )}
                          strokeWidth={1.5}
                        />
                        <StatusDot tone={dotTone} />
                        <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                          {thread.title}
                        </span>
                        {thread.state === "blocked" && (
                          <span
                            className={cn(
                              "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                              planThreadStateBadgeClass(thread.state),
                            )}
                          >
                            {statusText}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                        {t("agentHub.threadCompletedCount", {
                          done: thread.completedTasks,
                          total: thread.totalTasks,
                        })}
                      </span>
                    </button>

                    <div
                      className="ui-disclosure"
                      style={{ ["--disclosure-ms" as string]: "180ms" }}
                      data-open={isExpanded ? "true" : "false"}
                      inert={!isExpanded || undefined}
                    >
                      <div className="ui-disclosure-inner">
                        <div className="space-y-0.5 py-1 pl-6 pr-1">
                          {threadAgents.length === 0 ? (
                            <div className="px-2 py-1 text-[11.5px] text-[var(--fg-subtle)]">
                              {t("agentHub.threadPendingDispatch")}
                            </div>
                          ) : (
                            threadAgents.map((agent) => {
                              const roleLabel = getLocalizedRoleLabel(
                                agent.role,
                                t,
                                roleLabels,
                              );
                               const showRole =
                                agent.role !== "task" &&
                                roleLabel.toLowerCase() !==
                                  agent.name.trim().toLowerCase();
                              const displayName =
                                roleLabel.toLowerCase() !==
                                agent.name.trim().toLowerCase()
                                  ? stripRedundantRolePrefix(agent.name, roleLabel)
                                  : agent.name;
                              const alert = alertsByAgent.get(agent.id);
                              const attention = attentionById.get(agent.id);
                              const forUser = isUserAttention(attention);
                              const attentionReason = forUser
                                ? formatAttentionReason(t, attention, {
                                    approvalAction: describeApproval(agent)?.action,
                                  })
                                : undefined;
                              const retired = isAgentRetiredAfterCompletion(agent);
                              const active = isAgentEffectivelyActive(agent);
                              const statusOpts = {
                                reportedEarly: isAgentReportedEarly(agent),
                                stalled: isAgentStalled(agent, alert),
                                retired,
                                attention,
                              };
                              const dot = statusToDot(displayAgentStatus(agent), statusOpts);
                              const stLabel = formatAgentStatus(
                                t,
                                displayAgentStatus(agent),
                                statusOpts,
                              );
                              const hasConflict =
                                agent.isolation?.status === "conflict";
                              const hasReady =
                                agent.isolation?.status === "patch_ready";
                              const isBusy = patchBusyId === agent.id;
                              const needsRecovery =
                                !retired &&
                                (agent.status === "failed" ||
                                  agent.status === "aborted" ||
                                  agent.status === "killed" ||
                                  agent.status === "expired");
                              const threadHumanizedErr =
                                agent.status === "failed" && agent.error?.trim()
                                  ? humanizeError(agent.error, t)
                                  : null;
                              const threadNoticeText = hasConflict
                                ? (attentionReason ?? t("agentHub.attention.patchConflictTitle"))
                                : threadHumanizedErr && threadHumanizedErr.category !== "unknown"
                                  ? threadHumanizedErr.title
                                  : (formatStructuredFailureReason(t, agent) ??
                                    threadHumanizedErr?.title ??
                                    null);
                              const threadRawDetail = hasConflict
                                ? agent.isolation?.error?.trim()
                                : agent.status === "failed"
                                  ? agent.error?.trim()
                                  : undefined;
                              const isThreadDetailOpen = hasConflict
                                ? conflictDetailsOpenId === agent.id
                                : errorDetailsOpenId === agent.id;
                              const hasActionRow =
                                hasReady || hasConflict || needsRecovery || active;
                              return (
                                <div
                                  key={agent.id}
                                  data-testid={`hub-thread-agent-${agent.id}`}
                                  className="space-y-1.5 rounded-[7px] px-2 py-1.5 text-[12px] transition-colors duration-[120ms] hover:bg-[var(--hover)]"
                                >
                                  <div className="flex min-h-6 items-center justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-2">
                                      <StatusDot tone={dot} size="sm" />
                                      <span className="truncate font-medium text-[var(--fg)]">
                                        {displayName}
                                      </span>
                                      {showRole && (
                                        <span className="max-w-[96px] shrink-0 truncate text-[11px] text-[var(--fg-subtle)]">
                                          {roleLabel}
                                        </span>
                                      )}
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1.5">
                                      {agent.continuationCount > 0 && (
                                        <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium tabular-nums text-[var(--fg-muted)]">
                                          {t("agentHub.roundBadge", {
                                            round: agent.continuationCount + 1,
                                          })}
                                        </span>
                                      )}
                                      <span
                                        className={cn(
                                          "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                                          statusBadgeClass(displayAgentStatus(agent), statusOpts),
                                        )}
                                      >
                                        {stLabel}
                                      </span>
                                      {agent.queue && (
                                        <AgentQueueTrigger queue={agent.queue} name={displayName} />
                                      )}
                                      {agent.heavyWait && (
                                        <HeavyWaitTrigger wait={agent.heavyWait} name={displayName} />
                                      )}
                                      {agent.childSessionId && (
                                        <IconButton
                                          small
                                          label={t("agentHub.openTranscript")}
                                          onClick={() => {
                                            selectSession(agent.childSessionId!);
                                            closeHub();
                                          }}
                                        >
                                          <ArrowUpRight
                                            className="size-3"
                                            strokeWidth={1.5}
                                          />
                                        </IconButton>
                                      )}
                                    </div>
                                  </div>
                                  {hasActionRow && (
                                    <div className="space-y-1 pl-3.5">
                                      {attentionReason && !hasConflict && (
                                        <p className="text-[11.5px] font-medium text-[var(--fg)]">
                                          {attentionReason}
                                        </p>
                                      )}
                                      {(threadNoticeText ||
                                        (threadRawDetail &&
                                          threadRawDetail !== threadNoticeText)) && (
                                        <div>
                                          {threadNoticeText && (
                                            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--fg-muted)]">
                                              <span>{threadNoticeText}</span>
                                              {threadRawDetail &&
                                                threadRawDetail !== threadNoticeText && (
                                                  <button
                                                    type="button"
                                                    aria-expanded={isThreadDetailOpen}
                                                    onClick={() => {
                                                      if (hasConflict) {
                                                        setConflictDetailsOpenId((prev) =>
                                                          prev === agent.id ? null : agent.id,
                                                        );
                                                      } else {
                                                        setErrorDetailsOpenId((prev) =>
                                                          prev === agent.id ? null : agent.id,
                                                        );
                                                      }
                                                    }}
                                                    className="shrink-0 cursor-pointer rounded-[4px] px-1 text-[11px] text-[var(--fg-subtle)] underline-offset-2 hover:text-[var(--fg)] hover:underline"
                                                  >
                                                    {t("agentHub.detailsToggle")}
                                                  </button>
                                                )}
                                            </div>
                                          )}
                                          {threadRawDetail &&
                                            threadRawDetail !== threadNoticeText && (
                                              <div
                                                className="ui-disclosure"
                                                data-open={isThreadDetailOpen ? "true" : "false"}
                                                inert={!isThreadDetailOpen || undefined}
                                              >
                                                <div className="ui-disclosure-inner">
                                                  <pre className="my-1 max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-[6px] bg-[var(--surface)] p-2 font-mono text-[11px] leading-4 text-[var(--fg-subtle)]">
                                                    {threadRawDetail}
                                                  </pre>
                                                </div>
                                              </div>
                                            )}
                                        </div>
                                      )}
                                      <div className="flex flex-wrap items-center gap-1">
                                        {forUser && (
                                          <Button
                                            variant={
                                              attention?.reason === "approval" ? "primary" : "ghost"
                                            }
                                            size="sm"
                                            className="touch-target h-6 px-2 text-[11px]"
                                            onClick={() => openAgentDetail(agent.id)}
                                          >
                                            {attention?.reason === "approval"
                                              ? t("agentHub.attention.reviewInSession")
                                              : t("agentHub.attention.viewLog")}
                                          </Button>
                                        )}
                                        {(hasReady || hasConflict) && (
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            className="h-6 px-2 text-[11px]"
                                            onClick={() => setPreviewDiffAgent(agent)}
                                          >
                                            {t("agentHub.previewChanges")}
                                          </Button>
                                        )}
                                        {hasReady && (
                                          <Button
                                            variant={forUser ? "primary" : "secondary"}
                                            size="sm"
                                            disabled={isBusy}
                                            className="h-6 px-2 text-[11px]"
                                            onClick={() => applyPatch(agent.id)}
                                          >
                                            {t("agentHub.applyPatch")}
                                          </Button>
                                        )}
                                        {hasConflict && (
                                          <>
                                            <Button
                                              variant="secondary"
                                              size="sm"
                                              disabled={isBusy}
                                              className="h-6 px-2 text-[11px]"
                                              onClick={() =>
                                                void handleAskAuthorResolveConflict(agent)
                                              }
                                            >
                                              {t("agentHub.conflictAskAuthor")}
                                            </Button>
                                            <Button
                                              variant="ghost"
                                              size="sm"
                                              disabled={isBusy}
                                              className="h-6 px-2 text-[11px] text-[var(--fg-muted)] hover:text-[var(--danger)]"
                                              onClick={() => discardPatch(agent.id)}
                                            >
                                              {t("agentHub.conflictDiscard")}
                                            </Button>
                                          </>
                                        )}
                                        {needsRecovery && (
                                          <AgentRecoveryActions
                                            compact
                                            showFailureReason={false}
                                            agentId={agent.id}
                                            agentName={agent.name}
                                            role={agent.role}
                                            status={agent.status}
                                            continuable={agent.continuable}
                                            inPlaceRecoverable={agent.inPlaceRecoverable}
                                            rawError={agent.error}
                                            currentModel={agent.servedModel ?? agent.model}
                                            currentEffort={agent.thinkingLevel}
                                          />
                                        )}
                                        {active && (
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            className="h-6 px-2 text-[11px]"
                                            onClick={() => void stopAgent(agent.id)}
                                          >
                                            {t("agentHub.actions.stopShort")}
                                          </Button>
                                        )}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* "Other" group: strictly omitted when empty */}
              {(() => {
                const unassigned = planView.unassignedAgentIds
                  .map((id) => activeSessionAgentById.get(id))
                  .filter((a): a is AgentRecordView => {
                    if (!a) return false;
                    if (filter === "active") return isAgentEffectivelyActive(a);
                    if (filter === "attention") return isUserAttention(attentionById.get(a.id));
                    return true;
                  });
                if (unassigned.length === 0) return null;
                const isOtherExpanded = expandedThreadIds.__other__ === true;
                return (
                  <div data-testid="hub-plan-thread-other">
                    <button
                      type="button"
                      aria-expanded={isOtherExpanded}
                      onClick={() =>
                        setExpandedThreadIds((prev) => ({
                          ...prev,
                          __other__: !isOtherExpanded,
                        }))
                      }
                      className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)]"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ChevronRight
                          className={cn(
                            "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[180ms] ease-[var(--ease)]",
                            isOtherExpanded && "rotate-90",
                          )}
                          strokeWidth={1.5}
                        />
                        <StatusDot tone="idle" />
                        <span className="truncate text-[12.5px] font-medium text-[var(--fg-muted)]">
                          {t("agentHub.otherThreadGroup")}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                        {unassigned.length}
                      </span>
                    </button>
                    <div
                      className="ui-disclosure"
                      style={{ ["--disclosure-ms" as string]: "180ms" }}
                      data-open={isOtherExpanded ? "true" : "false"}
                      inert={!isOtherExpanded || undefined}
                    >
                      <div className="ui-disclosure-inner">
                        <div className="space-y-0.5 py-1 pl-6 pr-1">
                          {unassigned.map((agent) => {
                            const attention = attentionById.get(agent.id);
                            const reason = formatAttentionReason(t, attention, {
                              approvalAction: describeApproval(agent)?.action,
                            });
                            return (
                              <div
                                key={agent.id}
                                data-hub-attention-item={
                                  isUserAttention(attention) ? "true" : undefined
                                }
                                className="flex min-h-8 items-center justify-between gap-2 rounded-[7px] px-2 py-1 text-[12px] hover:bg-[var(--hover)]"
                              >
                                <span className="flex min-w-0 items-baseline gap-2">
                                  <span className="shrink-0 font-medium text-[var(--fg)]">
                                    {agent.name}
                                  </span>
                                  {reason && (
                                    <span className="truncate text-[11.5px] text-[var(--fg-subtle)]">
                                      {reason}
                                    </span>
                                  )}
                                </span>
                                <span className="flex shrink-0 items-center gap-1">
                                  {isUserAttention(attention) && (
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      className="touch-target h-6 px-2 text-[11px]"
                                      onClick={() => openAgentDetail(agent.id)}
                                    >
                                      {t("agentHub.attention.viewLog")}
                                    </Button>
                                  )}
                                  {agent.childSessionId && (
                                    <IconButton
                                      small
                                      label={t("agentHub.openTranscript")}
                                      onClick={() => {
                                        selectSession(agent.childSessionId!);
                                        closeHub();
                                      }}
                                    >
                                      <ArrowUpRight className="size-3" strokeWidth={1.5} />
                                    </IconButton>
                                  )}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          {/* Agents grouped by parent session (or fixed-height skeleton on initial load) */}
          {loading && agents.length === 0 ? (
            <div
              data-testid="agent-hub-loading-skeleton"
              className="space-y-2"
              aria-busy="true"
            >
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="h-[88px] rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="size-6 rounded-[7px] bg-[var(--surface)]" />
                      <span className="h-3.5 w-28 rounded-[5px] bg-[var(--surface)]" />
                      <span className="h-4 w-12 rounded-[5px] bg-[var(--surface)]" />
                    </div>
                    <span className="h-5 w-14 rounded-[6px] bg-[var(--surface)]" />
                  </div>
                  <div className="mt-2.5 h-3 w-3/4 rounded-[5px] bg-[var(--surface)]" />
                  <div className="mt-2.5 flex items-center justify-between">
                    <span className="h-2.5 w-24 rounded-[4px] bg-[var(--surface)]" />
                    <span className="h-2.5 w-16 rounded-[4px] bg-[var(--surface)]" />
                  </div>
                </div>
              ))}
            </div>
          ) : effectiveViewMode === "threads" && planView.found ? null : displayOrder.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
              <span className="mb-3 flex size-8 items-center justify-center rounded-[10px] border border-[var(--border)] bg-[var(--control-bg)] text-[var(--fg-subtle)] shadow-[var(--shadow-control)]">
                <Bot className="size-4" strokeWidth={1.5} />
              </span>
              <p className="text-[13px] font-medium text-[var(--fg)]">
                {query.trim() && scopedAgents.length > 0
                  ? t("agentHub.emptyQueryTitle")
                  : filter === "attention" && scopedAgents.length > 0
                    ? t("agentHub.emptyAttentionTitle")
                    : filter === "active" && scopedAgents.length > 0
                      ? t("agentHub.emptyActiveTitle")
                      : scope === "session" && agents.length > 0
                        ? t("agentHub.emptySessionTitle")
                        : t("agentHub.emptyTitle")}
              </p>
              <p className="mt-1 max-w-[340px] text-[12px] leading-5 text-[var(--fg-subtle)]">
                {query.trim() && scopedAgents.length > 0
                  ? t("agentHub.emptyQuery")
                  : filter === "attention" && scopedAgents.length > 0
                    ? t("agentHub.emptyAttention")
                    : filter === "active" && scopedAgents.length > 0
                      ? t("agentHub.emptyActive")
                      : scope === "session" && agents.length > 0
                        ? t("agentHub.emptySession")
                        : t("agentHub.empty")}
              </p>
              {query.trim() && scopedAgents.length > 0 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setQuery("")}
                  className="mt-4 h-7.5 gap-1.5 px-3 text-[12px]"
                >
                  <span>{t("agentHub.clearQuery")}</span>
                </Button>
              ) : filter !== "all" && scopedAgents.length > 0 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setFilter("all")}
                  className="mt-4 h-7.5 gap-1.5 px-3 text-[12px]"
                >
                  <span>
                    {t("agentHub.viewAllAgents")}
                  </span>
                </Button>
              ) : scope === "session" && agents.length > 0 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setHubScope("all")}
                  className="mt-4 h-7.5 gap-1.5 px-3 text-[12px]"
                >
                  <span>{t("agentHub.scope.viewAllSessions")}</span>
                </Button>
              ) : null}
            </div>
          ) : groupedByRoot ? (
            groupedByRoot.map((group) => (
              <div key={group.rootSessionId} className="space-y-1">
                <div className="flex h-6 items-center justify-between gap-2 px-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
                  {group.rootSessionId ? (
                    <Tooltip content={t("agentHub.openLeadSession")} side="top">
                      <button
                        type="button"
                        onClick={() => {
                          selectSession(group.rootSessionId);
                          closeHub();
                        }}
                        className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-[5px] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                      >
                        <span className="truncate">{group.title}</span>
                        <ArrowUpRight className="size-3 shrink-0 opacity-70" strokeWidth={1.5} />
                      </button>
                    </Tooltip>
                  ) : (
                    <span className="truncate">{group.title}</span>
                  )}
                  <span className="inline-flex shrink-0 items-center gap-1.5">
                    {group.rootSessionId === activeRootSessionId && (
                      <span className="text-[11px] font-normal text-[var(--fg-muted)]">
                        {t("agentHub.scope.currentTag")}
                      </span>
                    )}
                    <span className="font-mono tabular-nums">{group.items.length}</span>
                  </span>
                </div>
                <div className="space-y-0.5">{group.items.map(renderRow)}</div>
              </div>
            ))
          ) : (
            <div className="space-y-0.5">{displayOrder.map(renderRow)}</div>
          )}
        </div>

        {showDetail && selectedAgent && (
          <div
            data-testid="agent-hub-detail"
            className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3.5"
          >
            {compact && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSelectedAgentId(null)}
                className="mb-2 h-7 gap-1 px-2 text-[12px]"
              >
                <ChevronLeft className="size-3.5" strokeWidth={1.5} />
                <span>{t("agentHub.backToList")}</span>
              </Button>
            )}
            {((agent: AgentRecordView) => {
                    const roleLabel = getLocalizedRoleLabel(agent.role, t, roleLabels);
                    const showRoleBadge =
                      roleLabel.toLowerCase() !== agent.name.trim().toLowerCase();
                    const displayAgentName = showRoleBadge
                      ? stripRedundantRolePrefix(agent.name, roleLabel)
                      : agent.name;
                    const alert = alertsByAgent.get(agent.id);
                    const reportedEarly = isAgentReportedEarly(agent);
                    const retired = isAgentRetiredAfterCompletion(agent);
                    const stalled = isAgentStalled(agent, alert);
                    const active = isAgentEffectivelyActive(agent);
                    const continuable =
                      active ||
                      agent.status === "idle" ||
                      agent.status === "aborted";
                    const isMsgOpen = messagingAgentId === agent.id;
                    const attention = attentionById.get(agent.id);
                    const forUser = isUserAttention(attention);
                    const statusOpts = { reportedEarly, stalled, retired, attention };
                    const localizedStatus = formatAgentStatus(
                      t,
                      displayAgentStatus(agent),
                      statusOpts,
                    );
                    const needsApproval = agentNeedsApproval(agent);
                    const approval = describeApproval(agent);
                    const targetSessionId =
                      agent.childSessionId ?? agent.parentSessionId ?? null;
                    const hasConflict = agent.isolation?.status === "conflict";
                    const hasPatch = hasConflict || agent.isolation?.status === "patch_ready";
                    const canDismissFailed = isDismissibleFailedAgent(agent);
                    const roleLimited = isRoleLimitFailure(agent);
                    const isUnterminatedIncomplete =
                      !retired &&
                      (agent.status === "killed" || agent.status === "expired");
                    const isFailedOrAborted =
                      agent.status === "failed" ||
                      agent.status === "aborted" ||
                      isUnterminatedIncomplete;
                    const showInstruct =
                      active &&
                      !needsApproval &&
                      (stalled || attention?.reason === "hard_cap");
                    const hasActionBlock =
                      attention !== undefined ||
                      needsApproval ||
                      isFailedOrAborted ||
                      hasPatch ||
                      showInstruct ||
                      Boolean(alert && active);
                    const assignmentText = cleanAssignmentText(agent.assignment);
                    const liveActivityText = humanizeReportNoticeText(
                      activityByAgentId[agent.id]?.text ?? agent.lastActivity ?? "",
                      t,
                    );
                    const showLiveActivity =
                      Boolean(liveActivityText) &&
                      liveActivityText.trim() !== assignmentText &&
                      !isFailedOrAborted;
                    const humanizedFailure =
                      agent.status === "failed" && agent.error?.trim()
                        ? humanizeError(agent.error, t)
                        : null;
                    const failureReasonText = formatStructuredFailureReason(t, agent);
                    const terminationText = isFailedOrAborted
                      ? formatAgentTermination(t, agent)
                      : undefined;
                    const friendlyError = isFailedOrAborted
                      ? {
                          summary:
                            (roleLimited ? failureReasonText : undefined) ??
                            terminationText ??
                            (humanizedFailure && humanizedFailure.category !== "unknown"
                              ? humanizedFailure.title
                              : failureReasonText ??
                                formatAgentReason(t, {
                                  reasonCode: agent.reasonCode,
                                  reasonParams: agent.reasonParams,
                                  status: agent.status,
                                  error: agent.interruptReason ?? agent.abortReason ?? agent.error,
                                })) ??
                            humanizedFailure?.title ??
                            formatFriendlyAgentError(agent.error, t, agent.status).summary,
                          ...(agent.error?.trim() ? { rawDetail: agent.error.trim() } : {}),
                        }
                      : null;
                    const stallText =
                      formatAgentReason(t, {
                        reasonCode: agent.stalled ? agent.reasonCode : undefined,
                        reasonParams: agent.reasonParams,
                      }) ??
                      (alert ? humanizeReportNoticeText(alert.message, t) : undefined) ??
                      t("agentHub.attention.stalledFallback");
                    const durationMs = Math.max(
                      0,
                      (agent.endedAt ?? now) - agent.startedAt,
                    );
                    const displayModelRaw = agent.servedModel ?? agent.model;
                    const linesAdded =
                      agent.isolation?.linesAdded ?? agent.linesAdded;
                    const linesRemoved =
                      agent.isolation?.linesRemoved ?? agent.linesRemoved;
                    const changedFilesCount =
                      agent.isolation?.changedFiles?.length ?? 0;
                    const hasCodeChanges =
                      linesAdded > 0 || linesRemoved > 0 || changedFilesCount > 0;
                    const budgetRatio =
                      agent.requestBudget && agent.requestBudget > 0
                        ? agent.requestCount / agent.requestBudget
                        : 0;

                    const avatarDotTone = statusToDot(displayAgentStatus(agent), statusOpts);

                    // Specifics under the reason; raw errors stay in the collapsed details.
                    const actionDetail = needsApproval
                      ? approval?.target
                      : hasConflict
                        ? undefined
                        : friendlyError
                          ? friendlyError.summary
                          : stalled || (alert && active && !attention)
                            ? stallText
                            : agent.isolation?.patchSummary;
                    const actionRawDetail = hasConflict
                      ? agent.isolation?.error?.trim()
                      : friendlyError?.rawDetail;
                    const toggleMessage = () =>
                      setMessagingAgentId((prev) => (prev === agent.id ? null : agent.id));
                    const isAssignmentOpen = assignmentOpenId === agent.id;

                    return (
                      <div
                        key={agent.id}
                        data-testid={`hub-agent-${agent.id}`}
                        data-hub-attention-item={forUser ? "true" : undefined}
                        className={cn(
                          "relative isolate overflow-hidden rounded-[12px] border bg-[var(--surface-raised)] shadow-[var(--shadow-control)] transition-colors duration-[120ms] hover:border-[var(--border-strong)] [&>*:not([data-session-running-backdrop])]:relative",
                          forUser
                            ? "border-[color-mix(in_srgb,var(--warning)_35%,var(--border))]"
                            : "border-[var(--border)]",
                        )}
                      >
                        {active && agent.status === "running" && !stalled && !forUser && (
                          <SessionRunningBackdrop />
                        )}
                        <div className={cn("px-3 pt-3", hasActionBlock && "pb-2.5")}>
                        {/* Identity + status badge + direct actions */}
                        <div
                          className={cn(
                            "relative flex items-center justify-between gap-2",
                            compact && "flex-wrap gap-y-1.5",
                          )}
                        >
                          <div className={cn("flex min-w-0 items-center gap-2", compact && "basis-full")}>
                            <span
                              className="relative flex size-6 shrink-0 items-center justify-center rounded-[7px] text-[11px] font-medium"
                              style={{
                                background: `color-mix(in srgb, ${avatarColor(displayAgentName)} 18%, transparent)`,
                                color: avatarColor(displayAgentName),
                              }}
                              aria-hidden="true"
                            >
                              {Array.from(displayAgentName.trim())[0]?.toUpperCase() ?? "?"}
                              {avatarDotTone !== "idle" && avatarDotTone !== "ok" && (
                                <StatusDot
                                  size="sm"
                                  tone={avatarDotTone}
                                  className="absolute -right-1 -bottom-1 rounded-full ring-2 ring-[var(--surface-raised)]"
                                />
                              )}
                            </span>
                            <span className="truncate text-[13px] font-medium text-[var(--fg)]">
                              {displayAgentName}
                            </span>
                            {showRoleBadge && (
                              <span className="shrink-0 text-[11.5px] text-[var(--fg-subtle)]">
                                {roleLabel}
                              </span>
                            )}
                            {agent.continuationCount > 0 && (
                              <span
                                data-testid={`hub-round-${agent.id}`}
                                className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium tabular-nums text-[var(--fg-muted)]"
                              >
                                {t("agentHub.roundBadge", {
                                  round: agent.continuationCount + 1,
                                })}
                              </span>
                            )}
                            <span
                              className={cn(
                                "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                                statusBadgeClass(displayAgentStatus(agent), statusOpts),
                              )}
                            >
                              {localizedStatus}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {!compact && active && (
                              <Button
                                variant="secondary"
                                size="sm"
                                className="h-6 gap-1 px-2 text-[11px]"
                                onClick={() => void stopAgent(agent.id)}
                              >
                                <Square
                                  className="size-2.5 fill-current"
                                  strokeWidth={1.5}
                                />
                                <span>{t("agentHub.actions.stopShort")}</span>
                              </Button>
                            )}
                            {!compact && continuable && (
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-expanded={isMsgOpen}
                                className={cn(
                                  "h-6 gap-1 px-2 text-[11px]",
                                  isMsgOpen && "bg-[var(--selected)] text-[var(--fg)]",
                                )}
                                onClick={() =>
                                  setMessagingAgentId((prev) =>
                                    prev === agent.id ? null : agent.id,
                                  )
                                }
                              >
                                <MessageSquare
                                  className="size-3"
                                  strokeWidth={1.5}
                                />
                                <span>{t("agentHub.actions.instructShort")}</span>
                              </Button>
                            )}
                            {!compact && agent.childSessionId && !hasActionBlock && (
                              <IconButton
                                small
                                label={t("agentHub.openTranscript")}
                                onClick={() => {
                                  selectSession(agent.childSessionId!);
                                  closeHub();
                                }}
                              >
                                <ArrowUpRight
                                  className="size-3.5"
                                  strokeWidth={1.5}
                                />
                              </IconButton>
                            )}
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <IconButton
                                  small
                                  label={t("sidebar.moreActions")}
                                  className="touch-target"
                                >
                                  <MoreHorizontal
                                    className="size-3.5"
                                    strokeWidth={1.5}
                                  />
                                </IconButton>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent
                                align="end"
                                className={roleLimited ? "w-56" : "w-44"}
                              >
                                {compact && active && (
                                  <DropdownMenuItem
                                    onSelect={() => void stopAgent(agent.id)}
                                  >
                                    <Square strokeWidth={1.5} />
                                    <span>{t("agentHub.actions.stopShort")}</span>
                                  </DropdownMenuItem>
                                )}
                                {compact && continuable && (
                                  <DropdownMenuItem
                                    onSelect={() =>
                                      setMessagingAgentId((prev) =>
                                        prev === agent.id ? null : agent.id,
                                      )
                                    }
                                  >
                                    <MessageSquare strokeWidth={1.5} />
                                    <span>{t("agentHub.actions.instructShort")}</span>
                                  </DropdownMenuItem>
                                )}
                                {compact && agent.childSessionId && (
                                  <DropdownMenuItem
                                    onSelect={() => {
                                      selectSession(agent.childSessionId!);
                                      closeHub();
                                    }}
                                  >
                                    <ArrowUpRight strokeWidth={1.5} />
                                    <span>{t("agentHub.openTranscript")}</span>
                                  </DropdownMenuItem>
                                )}
                                {canDismissFailed && (
                                  <DropdownMenuItem
                                    onSelect={() => {
                                      setDismissingId(agent.id);
                                      void dismissAgent(agent.id).finally(() =>
                                        setDismissingId(null),
                                      );
                                    }}
                                  >
                                    <Check strokeWidth={1.5} />
                                    <span>{t("agentHub.dismiss")}</span>
                                  </DropdownMenuItem>
                                )}
                                {roleLimited ? (
                                  <>
                                    <DropdownMenuItem onSelect={() => void handToLead(agent)}>
                                      <Send strokeWidth={1.5} />
                                      <span>{t("agentHub.actions.handToLead")}</span>
                                    </DropdownMenuItem>
                                    <DropdownMenuSub>
                                      <DropdownMenuSubTrigger>
                                        <RotateCcw strokeWidth={1.5} />
                                        <span className="min-w-0 truncate">
                                          {t("agentHub.actions.redispatchOtherRole")}
                                        </span>
                                      </DropdownMenuSubTrigger>
                                      <DropdownMenuSubContent className="max-h-[min(320px,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto">
                                        {otherRoles.map((r) => (
                                          <DropdownMenuItem
                                            key={r.name}
                                            onSelect={() => requestRedispatch(agent, r.name)}
                                          >
                                            <span className="truncate">{r.label}</span>
                                          </DropdownMenuItem>
                                        ))}
                                      </DropdownMenuSubContent>
                                    </DropdownMenuSub>
                                  </>
                                ) : (
                                  <DropdownMenuItem onSelect={() => requestRedispatch(agent)}>
                                    <RotateCcw strokeWidth={1.5} />
                                    <span>{t("agentHub.redispatch")}</span>
                                  </DropdownMenuItem>
                                )}
                                {agent.status !== "killed" && (
                                  <DropdownMenuItem
                                    danger
                                    onSelect={() => setConfirm({ kind: "kill", agent })}
                                  >
                                    <Trash2 strokeWidth={1.5} />
                                    <span>
                                      {t("agentHub.kill")}
                                    </span>
                                  </DropdownMenuItem>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </div>
                        </div>

                        {hasActionBlock && (
                          <AgentActionBlock
                            key={agent.id}
                            agent={agent}
                            attention={attention}
                            approvalAction={approval?.action}
                            detail={actionDetail ?? undefined}
                            rawDetail={actionRawDetail}
                            needsApproval={needsApproval}
                            onRespondApproval={
                              approval
                                ? (allow) =>
                                    void respondApproval(
                                      approval.pending.sessionId,
                                      approval.pending.id,
                                      allow ? { kind: "allow", scope: "once" } : { kind: "deny" },
                                    )
                                : undefined
                            }
                            approvalSubmitting={approval?.pending.submitting}
                            showRecovery={isFailedOrAborted}
                            showInstruct={showInstruct}
                            patchBusy={patchBusyId === agent.id}
                            messageOpen={isMsgOpen}
                            currentModel={displayModelRaw}
                            onToggleMessage={toggleMessage}
                            onPreviewDiff={() => setPreviewDiffAgent(agent)}
                            onApplyPatch={() => applyPatch(agent.id)}
                            onDiscardPatch={() => discardPatch(agent.id)}
                            onAskAuthor={() => void handleAskAuthorResolveConflict(agent)}
                            onDismiss={
                              canDismissFailed
                                ? () => {
                                    setDismissingId(agent.id);
                                    void dismissAgent(agent.id).finally(() =>
                                      setDismissingId(null),
                                    );
                                  }
                                : undefined
                            }
                            dismissing={dismissingId === agent.id}
                            onOpenSession={
                              targetSessionId
                                ? () => {
                                    selectSession(targetSessionId);
                                    closeHub();
                                  }
                                : undefined
                            }
                          />
                        )}

                        {/* Message box right below the buttons that open it (.ui-disclosure) */}
                        <div
                          className="ui-disclosure"
                          data-open={isMsgOpen ? "true" : "false"}
                          inert={!isMsgOpen || undefined}
                        >
                          <div className="ui-disclosure-inner">
                            <div
                              className={cn(
                                "flex items-center gap-1.5 px-3",
                                hasActionBlock ? "border-b border-[var(--border)] py-2" : "pt-2.5",
                              )}
                            >
                              <input
                                ref={isMsgOpen ? messageInputRef : undefined}
                                type="text"
                                value={messageText}
                                onChange={(e) => setMessageText(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.nativeEvent.isComposing) return;
                                  if (e.key === "Enter") {
                                    void handleSendMessage(agent);
                                  } else if (e.key === "Escape") {
                                    e.preventDefault();
                                    setMessagingAgentId(null);
                                  }
                                }}
                                placeholder={t("agentHub.messagePlaceholderNamed", { name: agent.name })}
                                className="ui-input h-7 min-w-0 flex-1 text-[12px]"
                              />
                              <IconButton
                                small
                                label={t("composer.send")}
                                disabled={!messageText.trim() || sendingMsg}
                                onClick={() => void handleSendMessage(agent)}
                              >
                                <Send className="size-3.5" strokeWidth={1.5} />
                              </IconButton>
                            </div>
                          </div>
                        </div>

                        <div className="space-y-2 p-3">
                        {agent.heavyWait && (
                          <p className="text-[11.5px] text-[var(--fg-subtle)]">
                            {formatHeavyWait(t, agent.heavyWait)}
                          </p>
                        )}

                        {/* Live activity / latest progress */}
                        {showLiveActivity && (
                          <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--fg-subtle)]">
                            <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
                              <Activity
                                className="size-3 shrink-0 opacity-75"
                                strokeWidth={1.5}
                              />
                              <span className="truncate">{liveActivityText}</span>
                            </span>
                            {active && agent.lastActivityAt > 0 && (
                              <span className="shrink-0 tabular-nums text-[11px] opacity-80">
                                {formatRelativeAge(
                                  activityByAgentId[agent.id]?.at ??
                                    agent.lastActivityAt,
                                  now,
                                  t,
                                )}
                              </span>
                            )}
                          </div>
                        )}

                        {agent.modelSwitch && <ModelSwitchNote modelSwitch={agent.modelSwitch} />}

                        {/* Facts grid */}
                        <dl
                          data-testid={`hub-agent-facts-${agent.id}`}
                          className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[11.5px] tabular-nums"
                        >
                          <HubFact label={t("agentHub.facts.role")}>
                            <span className="truncate">{roleLabel}</span>
                          </HubFact>
                          {displayModelRaw && (
                            <HubFact label={t("agentHub.facts.model")}>
                              <ModelDisplay
                                model={displayModelRaw}
                                effort={agent.thinkingLevel}
                                iconSize={12}
                                detail={{
                                  channelModel: agent.model,
                                  via: agent.servedModel ? agent.model : undefined,
                                }}
                                className="min-w-0"
                              />
                              {agent.verdict?.vendor &&
                                agent.verdict.servedModel &&
                                displayModelRaw &&
                                agent.verdict.servedModel.trim() !== displayModelRaw.trim() && (
                                  <Tooltip
                                    content={t("agentHub.verdictFrozenModelTooltip", {
                                      model: agent.verdict.servedModel,
                                    })}
                                    side="top"
                                  >
                                    <span
                                      data-testid={`hub-verdict-vendor-${agent.id}`}
                                      className="inline-flex h-[18px] shrink-0 items-center rounded-[4px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)]"
                                    >
                                      {t("agentHub.verdictVendorBadge", {
                                        vendor: agent.verdict.vendor,
                                      })}
                                    </span>
                                  </Tooltip>
                                )}
                            </HubFact>
                          )}
                          <HubFact label={t("agentHub.facts.status")}>
                            <span className="truncate">{localizedStatus}</span>
                          </HubFact>
                          {failureReasonText && (
                            <HubFact label={t("agentHub.facts.failureReason")}>
                              <span
                                data-testid={`hub-failure-reason-${agent.id}`}
                                className="min-w-0 break-words"
                              >
                                {failureReasonText}
                              </span>
                            </HubFact>
                          )}
                          {agent.startedAt > 0 && (
                            <HubFact label={t("agentHub.facts.duration")}>
                              <span>{formatDurationShort(durationMs)}</span>
                            </HubFact>
                          )}
                          {agent.requestCount > 0 && (
                            <HubFact label={t("agentHub.facts.requests")}>
                              <span className={cn(budgetRatio >= 0.8 && "text-[var(--warning)]")}>
                                {agent.requestBudget
                                  ? t("agentHub.metrics.stepsBudget", {
                                      count: agent.requestCount,
                                      budget: agent.requestBudget,
                                    })
                                  : t("agentHub.metrics.steps", { count: agent.requestCount })}
                              </span>
                            </HubFact>
                          )}
                          {(agent.tokens > 0 || agent.cost > 0) && (
                            <HubFact label={t("agentHub.facts.usage")}>
                              <span className="font-mono">
                                {agent.tokens > 0 && formatTokenCount(agent.tokens, i18n.language)}
                                {agent.tokens > 0 && agent.cost > 0 && " · "}
                                {agent.cost > 0 && `$${agent.cost.toFixed(3)}`}
                              </span>
                            </HubFact>
                          )}
                          {hasCodeChanges && (
                            <HubFact label={t("agentHub.facts.changes")}>
                              {linesAdded > 0 && (
                                <span className="font-mono text-[var(--success)]">+{linesAdded}</span>
                              )}
                              {linesRemoved > 0 && (
                                <span className="font-mono text-[var(--danger)]">-{linesRemoved}</span>
                              )}
                              {changedFilesCount > 0 && (
                                <span>{t("agentHub.facts.files", { count: changedFilesCount })}</span>
                              )}
                            </HubFact>
                          )}
                          {agent.isolation && (
                            <HubFact label={t("agentHub.facts.branch")}>
                              <span
                                className={cn(
                                  "inline-flex shrink-0 items-center gap-1",
                                  forUser && hasPatch && "text-[var(--warning)]",
                                  agent.isolation.status === "applied" && "text-[var(--success)]",
                                )}
                              >
                                <GitBranch className="size-3 shrink-0 opacity-80" strokeWidth={1.5} />
                                <span>{formatIsolationStatus(t, agent.isolation.status)}</span>
                              </span>
                              <span className="truncate font-mono">{agent.isolation.branch}</span>
                            </HubFact>
                          )}
                        </dl>

                        {/* Task brief, collapsed: the reason and actions above come first */}
                        {assignmentText && (
                          <div className="border-t border-[var(--border)] pt-2">
                            <button
                              type="button"
                              data-testid={`hub-assignment-toggle-${agent.id}`}
                              aria-expanded={isAssignmentOpen}
                              aria-controls={`hub-assignment-${agent.id}`}
                              onClick={() =>
                                setAssignmentOpenId(isAssignmentOpen ? null : agent.id)
                              }
                              className="touch-target flex h-7 w-full cursor-pointer items-center gap-1 rounded-[6px] text-left text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                            >
                              <ChevronRight
                                className={cn(
                                  "size-3 shrink-0 transition-transform duration-[160ms] ease-[var(--ease)]",
                                  isAssignmentOpen && "rotate-90",
                                )}
                                strokeWidth={1.5}
                              />
                              <span>{t("agentHub.assignmentToggle")}</span>
                            </button>
                            <div
                              id={`hub-assignment-${agent.id}`}
                              className="ui-disclosure"
                              data-open={isAssignmentOpen ? "true" : "false"}
                              inert={!isAssignmentOpen || undefined}
                            >
                              <div className="ui-disclosure-inner">
                                <p className="pt-1 text-[12px] leading-[17.5px] break-words whitespace-pre-wrap text-[var(--fg-muted)]">
                                  {assignmentText}
                                </p>
                              </div>
                            </div>
                          </div>
                        )}
                        </div>

                        {agent.queue && (
                          <div className="border-t border-[var(--border)] px-3 py-2">
                            <AgentQueueDetails queue={agent.queue} />
                          </div>
                        )}
                        {agent.heavyWait && (
                          <div className="border-t border-[var(--border)] px-3 py-2">
                            <HeavyWaitDetails wait={agent.heavyWait} />
                          </div>
                        )}
                      </div>
                    );
            })(selectedAgent)}
          </div>
        )}
        </div>

        {/* Bottom Gantt-style Timeline */}
        {timelineBounds && (
          <div className="shrink-0 border-t border-[var(--border)] px-4 py-2.5">
            <button
              type="button"
              aria-expanded={showTimeline}
              aria-controls="agent-hub-timeline-panel"
              onClick={() => setShowTimeline((v) => !v)}
              className="flex w-full cursor-pointer items-center justify-between rounded-[6px] text-[11.5px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
            >
              <span className="inline-flex items-center gap-1.5">
                <Clock className="size-3" strokeWidth={1.5} aria-hidden="true" />
                <span>
                  {t("agentHub.timeline")}
                </span>
                <ChevronRight
                  aria-hidden="true"
                  className={cn(
                    "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                    showTimeline && "rotate-90",
                  )}
                  strokeWidth={1.5}
                />
              </span>
              <span className="font-mono tabular-nums">
                {formatDurationShort(timelineBounds.span)}
              </span>
            </button>
            <div
              id="agent-hub-timeline-panel"
              className="ui-disclosure"
              data-open={showTimeline ? "true" : "false"}
              inert={!showTimeline || undefined}
            >
              <div className="ui-disclosure-inner">
                <div className="mt-2.5 max-h-32 space-y-1.5 overflow-y-auto">
                  {filteredAgents.slice(0, 10).map((a) => {
                    const leftPct = Math.max(
                      0,
                      ((a.startedAt - timelineBounds.minStart) /
                        timelineBounds.span) *
                        100,
                    );
                    const end = a.endedAt ?? timelineBounds.maxEnd;
                    const widthPct = Math.max(
                      3,
                      ((end - a.startedAt) / timelineBounds.span) * 100,
                    );
                    return (
                      <div
                        key={a.id}
                        className="flex items-center gap-3 text-[11.5px]"
                      >
                        <span className="w-28 shrink-0 truncate text-[var(--fg-muted)]">
                          {a.name}
                        </span>
                        <div className="relative h-2 flex-1 overflow-hidden rounded-full bg-[var(--surface)]">
                          <div
                            style={{
                              left: `${Math.min(97, leftPct)}%`,
                              width: `${Math.min(100 - leftPct, widthPct)}%`,
                            }}
                            className={cn(
                              "absolute top-0 bottom-0 rounded-full",
                              isUserAttention(attentionById.get(a.id))
                                ? "bg-[var(--warning)]"
                                : a.status === "failed"
                                  ? "bg-[var(--danger)]"
                                  : isAgentEffectivelyActive(a)
                                    ? "bg-[var(--brand)]"
                                    : "bg-[var(--fg-subtle)]",
                            )}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
  );

  return (
    <>
      <AdaptivePanel
        open={hubOpen}
        onOpenChange={(next) => {
          if (!next) closeHub();
        }}
        ariaLabel={t("agentHub.title")}
        side="right"
        detent="large"
        drawerWidth={880}
        testId="agent-hub-drawer"
        docked={
          <div
            aria-hidden={!hubOpen || undefined}
            inert={!hubOpen || undefined}
            className={cn(
              "fixed inset-0 z-40 transition-opacity duration-[240ms] ease-[var(--ease)]",
              hubOpen
                ? "pointer-events-auto opacity-100"
                : "pointer-events-none opacity-0",
            )}
          >
            {/* Subtle backdrop */}
            <div
              onClick={closeHub}
              className="absolute inset-0 bg-[var(--backdrop)]"
            />

            {/* Right-side sliding drawer (240ms, --bg-sidebar) */}
            <aside
              data-testid="agent-hub-drawer"
              role={hubOpen ? "dialog" : undefined}
              aria-modal={hubOpen || undefined}
              data-blocking-overlay={hubOpen ? "true" : undefined}
              className={cn(
                "absolute top-0 right-0 bottom-0 flex w-[880px] max-w-[92vw] flex-col border-l border-[var(--border)] bg-[var(--bg-sidebar)] shadow-[var(--shadow-pop)]",
                "transition-transform duration-[240ms] ease-[var(--ease)]",
                hubOpen ? "translate-x-0" : "translate-x-full",
              )}
            >
              {panelBody}
            </aside>
          </div>
        }
      >
        {panelBody}
      </AdaptivePanel>
      <AgentIsolationDiffDialog
        agent={previewDiffAgent}
        cwd={effectiveCwd || undefined}
        busy={previewDiffAgent ? patchBusyId === previewDiffAgent.id : false}
        onClose={() => setPreviewDiffAgent(null)}
        onApply={(agentId) => {
          setPatchBusyId(agentId);
          void applyIsolation(agentId).finally(() => {
            setPatchBusyId(null);
            setPreviewDiffAgent(null);
          });
        }}
        onDiscard={(agentId) => {
          setPatchBusyId(agentId);
          void discardIsolation(agentId).finally(() => {
            setPatchBusyId(null);
            setPreviewDiffAgent(null);
          });
        }}
      />
      <ConfirmDialog
        open={confirm !== null}
        // Outside `wide` the hub is a modal sheet / drawer the dialog has to stack on.
        nested={layoutMode !== "wide"}
        title={
          confirm?.kind === "kill"
            ? t("agentHub.killConfirmTitle", { name: confirm.agent.name })
            : confirm?.kind === "abortFlow"
              ? t("agentHub.abortFlowConfirmTitle")
              : t("agentHub.stopAllConfirmTitle", { count: activeCount })
        }
        description={
          confirm?.kind === "kill"
            ? t("agentHub.killConfirmDesc")
            : confirm?.kind === "abortFlow"
              ? t("agentHub.abortFlowConfirmDesc", { goal: confirm.goal })
              : t("agentHub.stopAllConfirmDesc")
        }
        confirmLabel={
          confirm?.kind === "kill"
            ? t("agentHub.kill")
            : confirm?.kind === "abortFlow"
              ? t("agentHub.abortFlow")
              : t("agentHub.stopAll", { count: activeCount })
        }
        cancelLabel={t("common.cancel")}
        busy={stoppingAll || abortingFlow}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const c = confirm;
          if (c?.kind === "abortFlow") {
            if (abortingFlow) return;
            const status = teamRuns.find((r) => r.id === c.runId)?.status;
            if (status !== "running" && status !== "waiting_gate") {
              // Ended while the dialog was open: aborting now would overwrite its result.
              setConfirm(null);
              return;
            }
            setAbortingFlow(true);
            void abortTeamRun(c.runId)
              .then(() => setConfirm(null))
              .catch((err: unknown) => {
                toast.error(formatUserError(err, t));
              })
              .finally(() => setAbortingFlow(false));
            return;
          }
          setConfirm(null);
          if (!c) return;
          if (c.kind === "kill") {
            void killAgent(c.agent.id).catch((err: unknown) => {
              toast.error(formatUserError(err, t));
            });
            return;
          }
          const activeIds = scopedAgents
            .filter((a) => isAgentEffectivelyActive(a))
            .map((a) => a.id);
          if (activeIds.length === 0) return;
          setStoppingAll(true);
          void stopAllAgents({
            ...(scope === "session" && activeRootSessionId
              ? { sessionId: activeRootSessionId }
              : {}),
            agentIds: activeIds,
          })
            .catch((err: unknown) => {
              toast.error(formatUserError(err, t));
            })
            .finally(() => setStoppingAll(false));
        }}
      />
      <TakenOverRedispatchDialog
        open={takeoverOpen}
        agentId={takeoverAgent?.id ?? ""}
        agentName={takeoverAgent?.name ?? ""}
        takenOverBy={takeoverAgent?.takenOverBy}
        onClose={() => setTakeoverOpen(false)}
        onRedispatch={() => {
          if (takeoverAgent) void runRedispatch(takeoverAgent, takeoverRole);
        }}
      />
    </>
  );
});
