import { comparePinnedOrder, secretaryAttentionCount } from "@mira/ui-api";
import { useSkinBackground } from "./skin/use-skin-background.ts";
import {
  ArrowDownAZ,
  ArrowUpDown,
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  ConciergeBell,
  FolderDown,
  FolderPlus,
  GripVertical,
  Inbox,
  Keyboard,
  LocateFixed,
  MessageSquareQuote,
  PanelLeftClose,
  Pin,
  PinOff,
  ScrollText,
  Search,
  Settings,
  SquarePen,
  StickyNote,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { useIsCoarsePointer, useLayoutMode } from "../lib/layout-mode.ts";
import { useCommandAllowed, useCommandAvailable } from "../lib/use-command-allowed.ts";
import { DISCLOSURE_MS } from "../lib/use-ui-motion.ts";
import { groupAttentionBySession } from "../lib/session-wait-reason.ts";
import { useAttentionItems, useAttentionStore } from "../store/attention-store.ts";
import { OtherDecisionsBar } from "./decision/PendingDecisions.tsx";
import { continueSessionDelivery } from "../lib/delivery-actions.ts";
import { deliveryReasons, type SessionDelivery } from "../lib/delivery.ts";
import { useCleanSessionsStore } from "../store/clean-sessions-store.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import {
  fetchWorkspaceCleanupPreview,
  openProjectFolder,
  resolveProjectHeaderClickAction,
  startNewSession,
  startThreadInProject,
  type WorkspaceCleanupPreview,
} from "../lib/project-actions.ts";
import {
  groupSessionsWithSubagents,
  isSessionGroupCleanable,
  sessionGroupLane,
  type SessionLane,
} from "../lib/project-status.ts";
import {
  readPinnedSectionCollapsed,
  writePinnedSectionCollapsed,
} from "../lib/pinned-section-pref.ts";
import { discardSessionDrafts } from "../lib/composer-drafts.ts";
import {
  isPinnedSectionSession,
  PIN_DROPZONE_HEIGHT,
  publishSessionDragPreview,
  requestComposerSessionReference,
  resolveSessionDropOutcome,
  resolveSessionDropTarget,
  type SessionDropOutcome,
  type SessionDropTarget,
  sortProjectSessions,
} from "../lib/session-drag.ts";
import { beginSessionDragGesture } from "../lib/session-drag-gesture.ts";
import {
  canRevealSessionInSidebar,
  onRevealSessionInSidebarRequest,
  resolveSidebarRevealPlan,
  scrollElementIntoContainerCenter,
} from "../lib/sidebar-reveal.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import {
  applyProjectDropOrder,
  computeProjectDisambiguators,
  pathKey,
  resolveProjectDropIndex,
  sortProjects,
  useProjectsStore,
  type Project,
  type ProjectSortOrder,
} from "../store/projects-store.ts";
import { useProjectSettingsStore } from "../store/project-settings-store.ts";
import { useSecretaryStore } from "../store/secretary-store.ts";
import {
  isVisibleThreadSession,
  useSessionStore,
  type SessionSummary,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { toast } from "../store/toast-store.ts";
import { PinnedSection, type PinnedSectionEntry } from "./sidebar/PinnedSection.tsx";
import {
  ProjectSection,
  type ProjectRevealRequest,
} from "./sidebar/ProjectSection.tsx";
import { SidebarStatusLegend } from "./sidebar/SidebarStatusLegend.tsx";
import { UpdateIndicator } from "./sidebar/UpdateIndicator.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { useHostingEntryStore } from "./hosting/entry/hosting-entry-store.ts";
import { autopilotKey, useAutopilotStore } from "../store/autopilot-store.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Kbd } from "./ui/tooltip.tsx";
import { formatUserError } from "../lib/humanize-error.ts";

type SidebarStatusFilter = "all" | "stuck" | "problem" | "done";

const DRAG_ACTIVATION_PX = 5;
const EMPTY_SESSIONS: readonly SessionSummary[] = [];

interface ProjectDragState {
  draggedId: string;
  dropSlotIndex: number;
}

interface SessionDragState {
  readonly sessionId: string;
  readonly title: string;
  readonly wasPinned: boolean;
  readonly target: SessionDropTarget;
  readonly pointerX: number;
  readonly pointerY: number;
}

const NO_SESSION_DROP: SessionDropOutcome = { kind: "none" };

const DROP_HINT_KEYS = {
  reference: "sidebar.dragHintReferenceInChat",
  pin: "sidebar.dragHintPin",
  reorder: "sidebar.dragHintReorderPinned",
  unpin: "sidebar.dragHintUnpin",
  "unsupported-project": "sidebar.dragHintOtherProject",
} as const;

type SidebarPendingConfirm =
  | {
      readonly kind: "remove-project";
      readonly project: Project;
      readonly activeCount: number;
      readonly preview: WorkspaceCleanupPreview | null;
      readonly loadingPreview: boolean;
      readonly purgeSessions: boolean;
      readonly removeWorktrees: boolean;
      readonly removeSchedules: boolean;
    }
  | {
      readonly kind: "delete-thread";
      readonly sessionId: string;
      readonly title: string;
      readonly active: boolean;
    }
  | {
      readonly kind: "archive-thread";
      readonly sessionId: string;
      readonly title: string;
    }
  | {
      readonly kind: "archive-undelivered";
      readonly sessionId: string;
      readonly title: string;
      readonly delivery: SessionDelivery;
    }
  | {
      readonly kind: "stop-autopilot";
      readonly project: Project;
    };

function CleanupOptionRow({
  checked,
  disabled,
  delayMs,
  label,
  onChange,
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly delayMs: number;
  readonly label: string;
  readonly onChange: (checked: boolean) => void;
}) {
  return (
    <label
      style={{ animationDelay: `${delayMs}ms` }}
      className={cn(
        "ui-stagger-item group/cb flex cursor-pointer items-start gap-2.5 rounded-[7px] px-2 py-1.5 text-[12.5px] leading-[18px] text-[var(--fg)] transition-colors duration-[140ms] ease-[var(--ease)]",
        checked
          ? "bg-[color-mix(in_srgb,var(--brand)_6.5%,transparent)]"
          : "hover:bg-[var(--hover)]",
        disabled && "pointer-events-none opacity-60",
      )}
    >
      <input
        type="checkbox"
        disabled={disabled}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="peer sr-only"
      />
      <span
        aria-hidden="true"
        className={cn(
          "mt-[1.5px] inline-flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-[background-color,border-color,transform,box-shadow] duration-[150ms] ease-[var(--ease)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--accent-ring)] active:scale-92",
          checked
            ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)] shadow-[0_1px_2px_0_rgb(0_0_0/12%)]"
            : "border-[var(--border-strong)] bg-[var(--control-bg)] group-hover/cb:border-[var(--fg-subtle)]",
        )}
      >
        {checked && (
          <svg
            viewBox="0 0 12 12"
            fill="none"
            className="size-2.5"
            aria-hidden="true"
          >
            <path
              d="M2.25 6.25L4.75 8.75L9.75 3.5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="ui-check-stroke"
            />
          </svg>
        )}
      </span>
      <span className="min-w-0 flex-1 select-none">{label}</span>
    </label>
  );
}

export const Sidebar = memo(function Sidebar({
  width,
  collapsed = false,
  isDragging = false,
  willCollapse = false,
  onOpenCommandPalette,
  onOpenShortcuts,
}: {
  width: number;
  collapsed?: boolean;
  isDragging?: boolean;
  willCollapse?: boolean;
  onOpenCommandPalette?: () => void;
  onOpenShortcuts?: () => void;
}) {
  const { t } = useTranslation();
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [dragState, setDragState] = useState<ProjectDragState | null>(null);
  const [sessionDragState, setSessionDragState] =
    useState<SessionDragState | null>(null);

  const navRef = useRef<HTMLElement | null>(null);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());
  const pinnedSectionRef = useRef<HTMLElement | null>(null);
  const pinnedRowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const activeDragCleanup = useRef<(() => void) | null>(null);

  const openProjectSettings = useProjectSettingsStore(
    (s) => s.openProjectSettings,
  );
  const sessions = useSessionStore((s) => s.sessions);
  const storeArchivedSessionCount = useSessionStore((s) => s.archivedSessionCount);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const hasMessagesBySession = useSessionStore((s) => s.hasMessagesBySession);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const selectSession = useSessionStore((s) => s.selectSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const togglePinSession = useSessionStore((s) => s.togglePinSession);
  const reorderSessions = useSessionStore((s) => s.reorderSessions);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const unarchiveSessions = useSessionStore((s) => s.unarchiveSessions);
  const disposeSession = useSessionStore((s) => s.disposeSession);
  const cleanSessions = useSessionStore((s) => s.cleanSessions);
  const abortSession = useSessionStore((s) => s.abortSession);
  const setCwd = useSessionStore((s) => s.setCwd);
  const connected = useSessionStore((s) => s.connectionState === "connected");

  const projects = useProjectsStore((s) => s.projects);
  const closePluginPage = usePluginAppsStore((s) => s.closePage);
  const activeProjectId = useProjectsStore((s) => s.activeProjectId);
  const sortOrder = useProjectsStore((s) => s.sortOrder);
  const setSortOrder = useProjectsStore((s) => s.setSortOrder);
  const reorderProjects = useProjectsStore((s) => s.reorderProjects);
  const moveProjectByOffset = useProjectsStore((s) => s.moveProjectByOffset);
  const removeProject = useProjectsStore((s) => s.removeProject);
  const renameProject = useProjectsStore((s) => s.renameProject);
  const toggleProjectPinned = useProjectsStore((s) => s.toggleProjectPinned);
  const setProjectPinned = useProjectsStore((s) => s.setProjectPinned);
  const toggleProjectCollapsed = useProjectsStore(
    (s) => s.toggleProjectCollapsed,
  );
  const setProjectCollapsed = useProjectsStore(
    (s) => s.setProjectCollapsed,
  );
  const setAllProjectsCollapsed = useProjectsStore(
    (s) => s.setAllProjectsCollapsed,
  );
  const setActiveProject = useProjectsStore((s) => s.setActiveProject);
  const ensureProjectsFromSessions = useProjectsStore(
    (s) => s.ensureProjectsFromSessions,
  );

  const openSettings = useSettingsStore((s) => s.openSettings);
  const keybindings = useKeybindingsStore((s) => s.bindings);
  const openArchivedModal = useSettingsStore((s) => s.openArchivedModal);
  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const secretaryBoard = useSecretaryStore((s) => s.board);
  const openSecretarySession = useSecretaryStore((s) => s.openSecretarySession);
  const secretaryEnabled = useSecretaryStore((s) => s.enabled === true);
  const canListAttention = useCommandAllowed("attention.list");
  const canViewActivityLog = useCommandAllowed("notification.log");
  const attentionItems = useAttentionItems();
  const attentionCount = attentionItems.length;
  // Amber is reserved for "blocked on you right now"; reports/failures stay neutral.
  const inboxHasBlocking = useMemo(
    () =>
      attentionItems.some(
        (i) => i.kind === "approval" || i.kind === "ask" || i.kind === "unattended-blocker",
      ),
    [attentionItems],
  );
  const setInboxOpen = useAttentionStore((s) => s.setInboxOpen);
  const setLogOpen = useAttentionStore((s) => s.setLogOpen);
  // The activity log is a diagnostics tool: it never competes with the inbox count,
  // only a quiet red dot when an unread error is waiting.
  const logHasUnreadError = useAttentionStore((s) =>
    s.logItems.some((e) => !e.read && (e.level === "error" || e.tone === "danger")),
  );

  const isSecretaryActive = useMemo(() => {
    if (!activeSessionId) return false;
    const found = sessions.find((s) => s.id === activeSessionId);
    return found?.metadata?.role === "secretary";
  }, [activeSessionId, sessions]);

  // Only items that need the user; running work alone never raises a badge.
  const secretaryBadgeCount = useMemo(
    () => (secretaryBoard ? secretaryAttentionCount(secretaryBoard) : 0),
    [secretaryBoard],
  );

  const secretaryHasPendingProposal = useMemo(
    () =>
      Boolean(
        secretaryBoard?.proposals.some((p) => p.status === "pending"),
      ),
    [secretaryBoard],
  );

  const [pendingConfirm, setPendingConfirm] =
    useState<SidebarPendingConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [pinnedCollapsed, setPinnedCollapsedState] = useState(readPinnedSectionCollapsed);
  const pinnedCollapsedRef = useRef(pinnedCollapsed);
  pinnedCollapsedRef.current = pinnedCollapsed;
  const setPinnedCollapsed = useCallback((next: boolean) => {
    setPinnedCollapsedState(next);
    writePinnedSectionCollapsed(next);
  }, []);
  const [revealTarget, setRevealTarget] = useState<{
    /** `null`: the thread is listed in the pinned section. */
    readonly projectId: string | null;
    readonly request: ProjectRevealRequest;
  } | null>(null);
  const [revealedSessionId, setRevealedSessionId] = useState<string | null>(
    null,
  );
  const statusFilterRef = useRef(statusFilter);
  statusFilterRef.current = statusFilter;
  const revealNonceRef = useRef(0);
  const revealScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const revealClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const revealRafRef = useRef<number | null>(null);
  const revealPulseRafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      activeDragCleanup.current?.();
      if (revealScrollTimerRef.current !== null) {
        clearTimeout(revealScrollTimerRef.current);
      }
      if (revealClearTimerRef.current !== null) {
        clearTimeout(revealClearTimerRef.current);
      }
      if (revealRafRef.current !== null) {
        cancelAnimationFrame(revealRafRef.current);
      }
      if (revealPulseRafRef.current !== null) {
        cancelAnimationFrame(revealPulseRafRef.current);
      }
    };
  }, []);

  const attentionBySession = useMemo(
    () => groupAttentionBySession(attentionItems),
    [attentionItems],
  );
  const waitingSessionIds = useMemo(
    () => new Set(attentionBySession.keys()),
    [attentionBySession],
  );

  const allVisibleSessions = useMemo(
    () =>
      sessions.filter((s) =>
        isVisibleThreadSession(s, {
          sessionTitles,
          hasMessagesBySession,
          waitingSessionIds,
        }),
      ),
    [sessions, sessionTitles, hasMessagesBySession, waitingSessionIds],
  );

  const allActiveVisibleSessions = useMemo(
    () => allVisibleSessions.filter((s) => !s.archived),
    [allVisibleSessions],
  );

  const allVisibleGroups = useMemo(
    () => groupSessionsWithSubagents(allActiveVisibleSessions),
    [allActiveVisibleSessions],
  );

  // One lane per root thread (subagents rolled up) — the same model the rows,
  // project badges and top-bar pill use, so every count agrees.
  const laneRootIds = useMemo(() => {
    const byLane: Record<SessionLane, Set<string>> = {
      running: new Set(),
      stuck: new Set(),
      problem: new Set(),
      wrapping: new Set(),
      done: new Set(),
      plain: new Set(),
    };
    for (const group of allVisibleGroups) {
      if (group.session.archived) continue;
      byLane[sessionGroupLane(group, waitingSessionIds)].add(group.session.id);
    }
    return byLane;
  }, [allVisibleGroups, waitingSessionIds]);

  const canLocateActiveSession = useMemo(
    () =>
      canRevealSessionInSidebar({
        targetSessionId: activeSessionId,
        sessions,
        sessionsById: useSessionStore.getState().sessionsById,
        projects,
        sessionTitles,
        hasMessagesBySession,
        waitingSessionIds,
      }),
    [
      activeSessionId,
      sessions,
      projects,
      sessionTitles,
      hasMessagesBySession,
      waitingSessionIds,
    ],
  );

  const revealSessionInSidebar = useCallback(
    (requestedSessionId?: string) => {
      const sessionState = useSessionStore.getState();
      const projectsState = useProjectsStore.getState();
      const settingsState = useSettingsStore.getState();
      const targetId = requestedSessionId ?? sessionState.activeSessionId;
      const plan = resolveSidebarRevealPlan({
        targetSessionId: targetId,
        sessions: sessionState.sessions,
        projects: projectsState.projects,
        sessionTitles: sessionState.sessionTitles,
        hasMessagesBySession: sessionState.hasMessagesBySession,
        waitingSessionIds,
        needsUserOnly: statusFilterRef.current !== "all",
        sidebarCollapsed: settingsState.sidebarCollapsed,
      });
      if (!plan) {
        return;
      }

      if (revealScrollTimerRef.current !== null) {
        clearTimeout(revealScrollTimerRef.current);
        revealScrollTimerRef.current = null;
      }
      if (revealClearTimerRef.current !== null) {
        clearTimeout(revealClearTimerRef.current);
        revealClearTimerRef.current = null;
      }
      if (revealRafRef.current !== null) {
        cancelAnimationFrame(revealRafRef.current);
        revealRafRef.current = null;
      }
      if (revealPulseRafRef.current !== null) {
        cancelAnimationFrame(revealPulseRafRef.current);
        revealPulseRafRef.current = null;
      }

      if (plan.expandSidebar) {
        updateSettings({ sidebarCollapsed: false });
      }
      if (plan.clearNeedsUserFilter) {
        setStatusFilter("all");
      }
      if (plan.expandProjectId !== null) {
        setProjectCollapsed(plan.expandProjectId, false);
      }
      const expandPinned = plan.inPinnedSection && pinnedCollapsedRef.current;
      if (expandPinned) {
        setPinnedCollapsed(false);
      }

      const nextNonce = ++revealNonceRef.current;
      setRevealTarget({
        projectId: plan.inPinnedSection ? null : plan.projectId,
        request: {
          rootSessionId: plan.rootSessionId,
          childSessionId: plan.childSessionId,
          nonce: nextNonce,
        },
      });

      const escapeAttr = (raw: string) =>
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(raw)
          : raw.replace(/"/g, '\\"');

      const findTargetElement = (): HTMLElement | null => {
        const nav = navRef.current;
        if (!nav) return null;
        return (
          nav.querySelector<HTMLElement>(
            `[data-sidebar-session-id="${escapeAttr(plan.targetRowSessionId)}"]`,
          ) ??
          nav.querySelector<HTMLElement>(
            `[data-sidebar-session-id="${escapeAttr(plan.rootSessionId)}"]`,
          )
        );
      };

      const triggerPulse = () => {
        setRevealedSessionId((prev) => {
          if (prev === null) {
            return plan.targetRowSessionId;
          }
          revealPulseRafRef.current = requestAnimationFrame(() => {
            revealPulseRafRef.current = null;
            setRevealedSessionId(plan.targetRowSessionId);
          });
          return null;
        });
        revealClearTimerRef.current = setTimeout(() => {
          revealClearTimerRef.current = null;
          setRevealedSessionId(null);
        }, 1000);
      };

      const prefersReduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const scrollBehavior: ScrollBehavior = prefersReduced ? "auto" : "smooth";

      const needsLayoutExpansion =
        plan.expandSidebar ||
        expandPinned ||
        plan.expandProjectId !== null ||
        plan.clearNeedsUserFilter ||
        plan.needsOverflowExpand ||
        plan.childSessionId !== null;

      revealRafRef.current = requestAnimationFrame(() => {
        revealRafRef.current = null;
        if (!needsLayoutExpansion) {
          const nav = navRef.current;
          const rowEl = findTargetElement();
          if (nav && rowEl) {
            scrollElementIntoContainerCenter(nav, rowEl, scrollBehavior);
          }
          triggerPulse();
          return;
        }
        revealScrollTimerRef.current = setTimeout(() => {
          revealScrollTimerRef.current = null;
          const nav = navRef.current;
          const rowEl = findTargetElement();
          if (nav && rowEl) {
            scrollElementIntoContainerCenter(nav, rowEl, scrollBehavior);
          }
          triggerPulse();
        }, DISCLOSURE_MS + 15);
      });
    },
    [setPinnedCollapsed, setProjectCollapsed, updateSettings, waitingSessionIds],
  );

  useEffect(
    () => onRevealSessionInSidebarRequest(revealSessionInSidebar),
    [revealSessionInSidebar],
  );

  const visibleSessions = useMemo(() => {
    if (statusFilter === "all") {
      return allVisibleSessions;
    }
    const keepIds = laneRootIds[statusFilter];
    const kept: SessionSummary[] = [];
    for (const { session, children } of allVisibleGroups) {
      if (keepIds.has(session.id)) {
        kept.push(session, ...children);
      }
    }
    return kept;
  }, [
    allVisibleSessions,
    allVisibleGroups,
    statusFilter,
    laneRootIds,
  ]);

  const canStartIssue = useCommandAvailable("issue.start");
  const canStartHosting = useCommandAllowed("autopilot.start");
  const autopilotByCwd = useAutopilotStore((s) => s.byCwd);
  const toggleAutopilot = useCallback(
    (project: Project) => {
      if (!autopilotByCwd[autopilotKey(project.path)]?.enabled) {
        useHostingEntryStore.getState().open({ mode: "full", projectPath: project.path });
        return;
      }
      setPendingConfirm({ kind: "stop-autopilot", project });
    },
    [autopilotByCwd],
  );

  const toggleAutopilotDraining = useCallback(
    (project: Project) => {
      const store = useAutopilotStore.getState();
      const draining = store.byCwd[autopilotKey(project.path)]?.draining !== undefined;
      const request = draining
        ? store.resume(project.path)
        : store.stop(project.path, { afterCurrent: true });
      request.catch((err: unknown) => {
        const title = t(draining ? "autopilot.panel.resumeFailed" : "autopilot.start.stopFailed");
        toast.error(`${title}: ${formatUserError(err, t)}`);
      });
    },
    [t],
  );

  const requestRemoveProject = useCallback(
    (project: Project) => {
      const targetKey = pathKey(project.path) || ".";
      const nonArchivedInProject = sessions.filter((s) => {
        if (s.archived) return false;
        const key = pathKey(s.projectCwd ?? s.cwd) || ".";
        return key === targetKey;
      });
      let activeCount = 0;
      for (const { session, children } of groupSessionsWithSubagents(
        nonArchivedInProject,
      )) {
        if (
          session.status === "running" ||
          waitingSessionIds.has(session.id) ||
          children.some(
            (c) => c.status === "running" || waitingSessionIds.has(c.id),
          )
        ) {
          activeCount++;
        }
      }
      setPendingConfirm({
        kind: "remove-project",
        project,
        activeCount,
        preview: null,
        loadingPreview: true,
        purgeSessions: false,
        removeWorktrees: false,
        removeSchedules: false,
      });
      void fetchWorkspaceCleanupPreview(project.path).then((preview) => {
        setPendingConfirm((current) => {
          if (
            current?.kind !== "remove-project" ||
            current.project.id !== project.id
          ) {
            return current;
          }
          return {
            ...current,
            preview,
            loadingPreview: false,
            removeSchedules: Boolean(preview && preview.scheduleCount > 0),
          };
        });
      });
    },
    [sessions, waitingSessionIds],
  );

  const openCleanSessions = useCleanSessionsStore((s) => s.openCleanSessions);
  const requestCleanProject = useCallback(
    (project: Project) => {
      openCleanSessions({
        kind: "project",
        projectCwd: project.path,
        projectName: project.name,
      });
    },
    [openCleanSessions],
  );

  const handleArchiveOtherThreads = useCallback(
    async (project: Project, keepSessionId: string) => {
      const excludeIds = activeSessionId
        ? Array.from(new Set([keepSessionId, activeSessionId]))
        : [keepSessionId];
      const res = await cleanSessions({
        projectCwd: project.path,
        mode: "archive",
        keepRecent: 0,
        excludeSessionIds: excludeIds,
      });
      if (res.cleanedCount > 0) {
        const undoIds = Array.from(
          new Set(
            res.archivedSessionIds.length > 0
              ? res.archivedSessionIds
              : res.sessionIds,
          ),
        );
        toast.success(
          t("sidebar.cleanDoneArchived", { count: res.cleanedCount }),
          {
            durationMs: 6000,
            ...(undoIds.length > 0
              ? {
                  action: {
                    label: t("common.undo"),
                    onClick: () => {
                      void unarchiveSessions(undoIds)
                        .then((undoRes) => {
                          if (undoRes.failedCount > 0) {
                            toast.warning(
                              t("cleanSessions.undoPartial", {
                                count: undoRes.failedCount,
                              }),
                            );
                          } else {
                            toast.success(t("cleanSessions.undoDone"), {
                              durationMs: 2400,
                            });
                          }
                        })
                        .catch((err: unknown) => {
                          toast.error(formatUserError(err, t));
                        });
                    },
                  },
                }
              : {}),
          },
        );
      }
    },
    [activeSessionId, cleanSessions, unarchiveSessions, t],
  );

  const requestArchiveSession = useCallback(
    (sessionId: string) => {
      const target = sessions.find((s) => s.id === sessionId);
      const isActive = Boolean(
        target &&
          (target.status === "running" ||
            target.activity?.state === "waiting_agents" ||
            waitingSessionIds.has(sessionId)),
      );
      if (!isActive) {
        void archiveSession(sessionId)
          .then((res) => {
            if (res?.undelivered) {
              setPendingConfirm({
                kind: "archive-undelivered",
                sessionId,
                title:
                  sessionTitles[sessionId] ??
                  target?.title ??
                  t("sidebar.untitledThread"),
                delivery: res.undelivered,
              });
            }
          })
          .catch((err: unknown) => {
            toast.error(formatUserError(err, t));
          });
        return;
      }
      setPendingConfirm({
        kind: "archive-thread",
        sessionId,
        title:
          sessionTitles[sessionId] ??
          target?.title ??
          t("sidebar.untitledThread"),
      });
    },
    [sessions, waitingSessionIds, sessionTitles, archiveSession, t],
  );

  const requestDisposeSession = useCallback(
    (sessionId: string) => {
      const target = sessions.find((s) => s.id === sessionId);
      const isActive = Boolean(
        target &&
          (target.status === "running" ||
            target.activity?.state === "waiting_agents" ||
            waitingSessionIds.has(sessionId)),
      );
      setPendingConfirm({
        kind: "delete-thread",
        sessionId,
        title:
          sessionTitles[sessionId] ??
          target?.title ??
          t("sidebar.untitledThread"),
        active: isActive,
      });
    },
    [sessions, waitingSessionIds, sessionTitles, t],
  );

  const handleContinueDelivery = useCallback(async () => {
    if (pendingConfirm?.kind !== "archive-undelivered") return;
    try {
      await continueSessionDelivery(pendingConfirm.sessionId);
      selectSession(pendingConfirm.sessionId);
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    }
    setPendingConfirm(null);
  }, [pendingConfirm, selectSession]);



  const cleanSessionNote = useCallback(
    (sessionId: string) => sessions.find((s) => s.id === sessionId)?.note,
    [sessions],
  );

  const handleConfirmAction = useCallback(async () => {
    if (!pendingConfirm || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (pendingConfirm.kind === "remove-project") {
        const removedKey = pathKey(pendingConfirm.project.path) || ".";
        const activeSess = activeSessionId
          ? sessions.find((s) => s.id === activeSessionId)
          : undefined;
        const activeBelongsToRemoved = Boolean(
          activeSess &&
            (pathKey(activeSess.projectCwd ?? activeSess.cwd) || ".") ===
              removedKey,
        );
        const projectSessionIds = pendingConfirm.purgeSessions
          ? sessions
              .filter(
                (s) =>
                  (pathKey(s.projectCwd ?? s.cwd) || ".") === removedKey,
              )
              .map((s) => s.id)
          : [];
        await removeProject(pendingConfirm.project.id, {
          abortRunning: true,
          purgeSessions: pendingConfirm.purgeSessions,
          removeWorktrees: pendingConfirm.removeWorktrees,
          removeSchedules: pendingConfirm.removeSchedules,
        });
        discardSessionDrafts(projectSessionIds);
        if (activeBelongsToRemoved) {
          const { projects: nextProjects, activeProjectId: nextActiveProjId } =
            useProjectsStore.getState();
          const nextProject =
            nextProjects.find((p) => p.id === nextActiveProjId) ??
            nextProjects[0] ??
            null;
          setCwd(nextProject?.path ?? ".");
          const nextProjKey = nextProject
            ? pathKey(nextProject.path) || "."
            : null;
          const nextSess = nextProjKey
            ? visibleSessions.find(
                (s) =>
                  !s.archived &&
                  !s.parentSessionId &&
                  (pathKey(s.projectCwd ?? s.cwd) || ".") === nextProjKey,
              )
            : undefined;
          if (nextSess) {
            selectSession(nextSess.id);
          }
        }
      } else if (pendingConfirm.kind === "delete-thread") {
        await disposeSession(pendingConfirm.sessionId);
      } else if (pendingConfirm.kind === "archive-thread") {
        const res = await archiveSession(pendingConfirm.sessionId);
        if (res?.undelivered) {
          setPendingConfirm({
            kind: "archive-undelivered",
            sessionId: pendingConfirm.sessionId,
            title: pendingConfirm.title,
            delivery: res.undelivered,
          });
          return;
        }
      } else if (pendingConfirm.kind === "archive-undelivered") {
        await archiveSession(pendingConfirm.sessionId, { force: true });
      } else if (pendingConfirm.kind === "stop-autopilot") {
        const { project } = pendingConfirm;
        try {
          await useAutopilotStore.getState().stop(project.path);
        } catch (err: unknown) {
          toast.error(formatUserError(err, t), { title: t("autopilot.start.stopFailed") });
          return;
        }
        toast.success(t("hosting.entry.stoppedToast", { name: project.name }));
      }
      setPendingConfirm(null);
    } catch (err: unknown) {
      // The dialog stays open so the action can be retried or cancelled.
      toast.error(formatUserError(err, t));
    } finally {
      setConfirmBusy(false);
    }
  }, [
    pendingConfirm,
    confirmBusy,
    activeSessionId,
    sessions,
    visibleSessions,
    removeProject,
    setCwd,
    selectSession,
    disposeSession,
    archiveSession,
    cleanSessions,
    t,
  ]);

  const confirmDialogCopy = useMemo(() => {
    if (!pendingConfirm) return null;
    if (pendingConfirm.kind === "remove-project") {
      return {
        title: t("sidebar.confirmRemoveProjectTitle", {
          name: pendingConfirm.project.name,
        }),
        description:
          pendingConfirm.activeCount > 0
            ? t("sidebar.confirmRemoveProjectActiveDesc", {
                count: pendingConfirm.activeCount,
              })
            : t("sidebar.confirmRemoveProjectDesc"),
        confirmLabel:
          pendingConfirm.activeCount > 0
            ? t("sidebar.confirmRemoveProjectStopAction")
            : t("sidebar.removeProject"),
      };
    }
    if (pendingConfirm.kind === "delete-thread") {
      return {
        title: t("sidebar.confirmDeleteThreadTitle"),
        description: pendingConfirm.active
          ? t("sidebar.confirmDeleteThreadActiveDesc", {
              title: pendingConfirm.title,
            })
          : t("sidebar.confirmDeleteThreadDesc", {
              title: pendingConfirm.title,
            }),
        confirmLabel: t("sidebar.deleteThread"),
      };
    }
    if (pendingConfirm.kind === "stop-autopilot") {
      return {
        title: t("hosting.entry.stopConfirmTitle", { name: pendingConfirm.project.name }),
        description: t("hosting.entry.stopConfirmDesc"),
        confirmLabel: t("hosting.entry.stopConfirmAction"),
      };
    }
    if (pendingConfirm.kind === "archive-undelivered") {
      return {
        title: t("delivery.archiveUndeliveredTitle"),
        description: t("delivery.archiveUndeliveredDesc", {
          title: pendingConfirm.title,
        }),
        confirmLabel: t("delivery.archiveAnyway"),
      };
    }
    return {
      title: t("sidebar.confirmArchiveRunningTitle"),
      description: t("sidebar.confirmArchiveRunningDesc", {
        title: pendingConfirm.title,
      }),
      confirmLabel: t("sidebar.confirmArchiveRunningAction"),
    };
  }, [pendingConfirm, t]);

  // Auto-register projects for any existing visible root sessions whose project cwd isn't tracked yet.
  useEffect(() => {
    const rootPaths = visibleSessions
      .filter((s) => !s.archived && !s.parentSessionId)
      .map((s) => s.projectCwd ?? s.cwd);
    if (rootPaths.length > 0) {
      ensureProjectsFromSessions(rootPaths);
    }
  }, [visibleSessions, ensureProjectsFromSessions]);

  const { sessionsByPath, latestSessionAtByPath, archivedCount } =
    useMemo(() => {
      const byId = useSessionStore.getState().sessionsById;
      const resolveProjectPath = (s: SessionSummary): string => {
        let cur: SessionSummary | undefined = s;
        const visited = new Set<string>();
        while (cur?.parentSessionId && !visited.has(cur.id)) {
          visited.add(cur.id);
          const parent: SessionSummary | undefined = byId[cur.parentSessionId];
          if (!parent) break;
          cur = parent;
        }
        const anchor = cur ?? s;
        return pathKey(anchor.projectCwd ?? anchor.cwd) || ".";
      };

      // Filter out archived threads BEFORE sorting so 1,800+ archived sessions never
      // enter O(N log N) `sortProjectSessions` on every update or activeSessionId switch.
      let archived = 0;
      const sidebarCandidates: SessionSummary[] = [];
      for (const s of visibleSessions) {
        if (
          s.archived &&
          !(
            s.id === activeSessionId ||
            (s.parentSessionId && s.parentSessionId === activeSessionId)
          )
        ) {
          if (!s.parentSessionId) {
            archived++;
          }
          continue;
        }
        sidebarCandidates.push(s);
      }

      const map = new Map<string, SessionSummary[]>();
      const latestAt = new Map<string, number>();
      const sorted = sortProjectSessions(sidebarCandidates, waitingSessionIds);
      for (const s of sorted) {
        const key = resolveProjectPath(s);
        const list = map.get(key);
        if (list) list.push(s);
        else map.set(key, [s]);
        const prev = latestAt.get(key) ?? 0;
        const activityAt = s.lastActiveAt ?? s.createdAt;
        if (activityAt > prev) {
          latestAt.set(key, activityAt);
        }
      }
      return {
        sessionsByPath: map,
        latestSessionAtByPath: latestAt,
        archivedCount: archived,
      };
    }, [visibleSessions, waitingSessionIds, activeSessionId]);

  const sortedProjects = useMemo(
    () => sortProjects(projects, sortOrder, latestSessionAtByPath),
    [projects, sortOrder, latestSessionAtByPath],
  );

  const disambiguators = useMemo(
    () => computeProjectDisambiguators(projects),
    [projects],
  );

  const visibleProjectIds = useMemo(
    () => sortedProjects.map((p) => p.id),
    [sortedProjects],
  );

  const visibleIdsRef = useRef<readonly string[]>(visibleProjectIds);
  visibleIdsRef.current = visibleProjectIds;

  const sortedProjectsRef = useRef<readonly Project[]>(sortedProjects);
  sortedProjectsRef.current = sortedProjects;

  /** Pinned threads of every listed project, in the global pinned order. */
  const pinnedEntries = useMemo(() => {
    const entries: (PinnedSectionEntry & { readonly project: Project })[] = [];
    const excluded = activeSessionId ? new Set([activeSessionId]) : undefined;
    for (const project of projects) {
      const list = sessionsByPath.get(pathKey(project.path) || ".");
      if (!list?.some(isPinnedSectionSession)) continue;
      const groups = groupSessionsWithSubagents(list);
      const otherCleanableCount = groups.filter((g) =>
        isSessionGroupCleanable(g, waitingSessionIds, excluded),
      ).length;
      const hint = disambiguators.get(project.id);
      const projectLabel = hint ? `${project.name} · ${hint}` : project.name;
      for (const group of groups) {
        if (isPinnedSectionSession(group.session)) {
          entries.push({ group, project, projectLabel, otherCleanableCount });
        }
      }
    }
    return entries.sort((a, b) => comparePinnedOrder(a.group.session, b.group.session));
  }, [projects, sessionsByPath, disambiguators, waitingSessionIds, activeSessionId]);

  const pinnedEntriesRef = useRef(pinnedEntries);
  pinnedEntriesRef.current = pinnedEntries;

  const findPinnedProject = (sessionId: string): Project | undefined =>
    pinnedEntriesRef.current.find(
      ({ group }) =>
        group.session.id === sessionId || group.children.some((c) => c.id === sessionId),
    )?.project;

  const openProjectSession = (project: Project, sessionId: string) => {
    closePluginPage();
    setActiveProject(project.id);
    setCwd(project.path);
    selectSession(sessionId);
  };

  const resolveDrop = useCallback(
    (sessionId: string, wasPinned: boolean, target: SessionDropTarget) =>
      resolveSessionDropOutcome({
        sessionId,
        wasPinned,
        target,
        sessions: useSessionStore.getState().sessions,
        visiblePinnedIds: new Set(pinnedEntriesRef.current.map((e) => e.group.session.id)),
      }),
    [],
  );

  const commitDrop = useCallback(
    (sessionId: string, title: string, outcome: SessionDropOutcome) => {
      if (outcome.kind === "reference") {
        requestComposerSessionReference({ sessionId, title });
      } else if (outcome.kind === "unpin") {
        void reorderSessions({ sessionIds: [], movedSessionId: sessionId, pinned: false });
      } else if (outcome.kind === "pin" || outcome.kind === "reorder") {
        void reorderSessions({
          sessionIds: outcome.sessionIds,
          movedSessionId: sessionId,
          pinned: true,
        });
      }
    },
    [reorderSessions],
  );

  /** Touch alternative to dragging: swap with the neighbour shown above / below. */
  const movePinnedSession = useCallback(
    (sessionId: string, delta: -1 | 1) => {
      const entries = pinnedEntriesRef.current;
      const index = entries.findIndex((e) => e.group.session.id === sessionId);
      const neighbour = index === -1 ? undefined : entries[index + delta];
      if (!neighbour) return;
      const anchor = {
        sessionId: neighbour.group.session.id,
        side: delta < 0 ? "before" : "after",
      } as const;
      commitDrop(sessionId, "", resolveDrop(sessionId, true, { kind: "pinned", anchor }));
    },
    [commitDrop, resolveDrop],
  );

  const measureDropTarget = useCallback((x: number, y: number): SessionDropTarget => {
    const section = pinnedSectionRef.current?.getBoundingClientRect();
    const rows = pinnedCollapsedRef.current
      ? []
      : pinnedEntriesRef.current.flatMap(({ group }) => {
          const rect = pinnedRowRefs.current.get(group.session.id)?.getBoundingClientRect();
          return rect ? [{ id: group.session.id, top: rect.top, bottom: rect.bottom }] : [];
        });
    return resolveSessionDropTarget({
      x,
      y,
      composer:
        document.querySelector("[data-composer-dropzone]")?.getBoundingClientRect() ?? null,
      list: navRef.current?.getBoundingClientRect() ?? null,
      pinned: section ? { top: section.top, bottom: section.bottom, rows } : null,
      projects: sortedProjectsRef.current.flatMap((p) => {
        const rect = sectionRefs.current.get(p.id)?.getBoundingClientRect();
        return rect
          ? [{ path: pathKey(p.path) || ".", top: rect.top, bottom: rect.bottom }]
          : [];
      }),
    });
  }, []);

  const startSessionDrag = useCallback(
    (session: SessionSummary, title: string, e: ReactPointerEvent<HTMLLIElement>) => {
      if (e.button !== 0 || e.pointerType === "touch") {
        return;
      }
      const pressed = e.target as HTMLElement | null;
      if (pressed?.closest("[data-no-session-drag], input, textarea")) {
        return;
      }

      activeDragCleanup.current?.();

      const wasPinned = Boolean(session.pinned);
      let shown: { x: number; y: number; target: SessionDropTarget } | null = null;

      activeDragCleanup.current = beginSessionDragGesture({
        startX: e.clientX,
        startY: e.clientY,
        pointerId: e.pointerId,
        getScroller: () => navRef.current,
        onPreview: (x, y) => {
          const target = measureDropTarget(x, y);
          shown = { x, y, target };
          publishSessionDragPreview({
            sessionId: session.id,
            title,
            hoveringComposer: target.kind === "composer",
          });
          setSessionDragState({
            sessionId: session.id,
            title,
            wasPinned,
            target,
            pointerX: x,
            pointerY: y,
          });
        },
        onDrop: (x, y) => {
          // Released where the preview was drawn: keep its target even if rows moved since.
          const target =
            shown && shown.x === x && shown.y === y ? shown.target : measureDropTarget(x, y);
          commitDrop(session.id, title, resolveDrop(session.id, wasPinned, target));
        },
        onEnd: () => {
          activeDragCleanup.current = null;
          publishSessionDragPreview(null);
          setSessionDragState(null);
        },
      });
    },
    [commitDrop, measureDropTarget, resolveDrop],
  );

  // Re-resolved on every render, so the preview follows live session updates too.
  const dropOutcome: SessionDropOutcome = sessionDragState
    ? resolveDrop(
        sessionDragState.sessionId,
        sessionDragState.wasPinned,
        sessionDragState.target,
      )
    : NO_SESSION_DROP;

  const startProjectDrag = useCallback(
    (projectId: string, e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || visibleIdsRef.current.length <= 1) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-no-project-drag], input, textarea")) {
        return;
      }

      activeDragCleanup.current?.();

      const startX = e.clientX;
      const startY = e.clientY;
      let started = false;
      let currentDropSlot = visibleIdsRef.current.indexOf(projectId);

      const computeSlot = (clientY: number): number => {
        const ids = visibleIdsRef.current;
        const midpoints: number[] = [];
        for (const id of ids) {
          const el = sectionRefs.current.get(id);
          if (!el) continue;
          const rect = el.getBoundingClientRect();
          midpoints.push(rect.top + rect.height / 2);
        }
        return resolveProjectDropIndex(clientY, midpoints);
      };

      const maybeAutoScroll = (clientY: number) => {
        const nav = navRef.current;
        if (!nav) return;
        const rect = nav.getBoundingClientRect();
        const edgeZone = 28;
        if (clientY < rect.top + edgeZone) {
          nav.scrollTop -= 6;
        } else if (clientY > rect.bottom - edgeZone) {
          nav.scrollTop += 6;
        }
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKeyDown);
        if (started) {
          document.body.style.cursor = "";
          document.body.style.userSelect = "";
        }
        setDragState(null);
        activeDragCleanup.current = null;
      };

      const suppressNextClick = () => {
        const blocker = (clickEvent: MouseEvent) => {
          clickEvent.preventDefault();
          clickEvent.stopPropagation();
        };
        window.addEventListener("click", blocker, { capture: true, once: true });
        setTimeout(() => {
          window.removeEventListener("click", blocker, { capture: true });
        }, 80);
      };

      const onMove = (ev: PointerEvent) => {
        if (!started) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_ACTIVATION_PX) {
            return;
          }
          started = true;
          document.body.style.cursor = "grabbing";
          document.body.style.userSelect = "none";
        }
        ev.preventDefault();
        maybeAutoScroll(ev.clientY);
        currentDropSlot = computeSlot(ev.clientY);
        setDragState({
          draggedId: projectId,
          dropSlotIndex: currentDropSlot,
        });
      };

      const onUp = (ev: PointerEvent) => {
        if (started) {
          suppressNextClick();
          const finalSlot = computeSlot(ev.clientY);
          const ids = visibleIdsRef.current;
          const visibleList = sortedProjectsRef.current;
          const draggedProj = visibleList.find((p) => p.id === projectId);
          const pinnedCount = visibleList.filter((p) => Boolean(p.pinned)).length;
          let pinChanged = false;
          let prevPinned = false;
          let nextPinnedState = false;
          if (draggedProj && pinnedCount > 0) {
            const wasPinned = Boolean(draggedProj.pinned);
            const nextPinned = wasPinned
              ? finalSlot <= pinnedCount
              : finalSlot < pinnedCount;
            if (nextPinned !== wasPinned) {
              setProjectPinned(projectId, nextPinned);
              pinChanged = true;
              prevPinned = wasPinned;
              nextPinnedState = nextPinned;
            }
          }
          const nextIds = applyProjectDropOrder(ids, projectId, finalSlot);
          const changed = nextIds.some((id, idx) => id !== ids[idx]);
          if (changed || pinChanged) {
            reorderProjects(nextIds);
          }
          if (pinChanged && draggedProj) {
            toast.message(
              nextPinnedState
                ? t("sidebar.projectPinnedByDrag", { name: draggedProj.name })
                : t("sidebar.projectUnpinnedByDrag", { name: draggedProj.name }),
              {
                action: {
                  label: t("common.undo"),
                  onClick: () => {
                    setProjectPinned(projectId, prevPinned);
                    reorderProjects(ids);
                  },
                },
              },
            );
          }
        }
        cleanup();
      };

      const onCancel = () => {
        cleanup();
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape" && started) {
          ev.preventDefault();
          cleanup();
        }
      };

      activeDragCleanup.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKeyDown);
    },
    [reorderProjects, setProjectPinned],
  );

  const anyProjectExpanded = useMemo(
    () => projects.some((p) => !p.collapsed),
    [projects],
  );

  const draggedIndex = dragState
    ? visibleProjectIds.indexOf(dragState.draggedId)
    : -1;
  const isNoopDrop =
    dragState === null ||
    draggedIndex === -1 ||
    dragState.dropSlotIndex === draggedIndex ||
    dragState.dropSlotIndex === draggedIndex + 1;

  const sortOptions: readonly {
    id: ProjectSortOrder;
    label: string;
    icon: typeof GripVertical;
  }[] = [
    { id: "manual", label: t("sidebar.sortManual"), icon: GripVertical },
    { id: "recent", label: t("sidebar.sortRecent"), icon: Clock },
    { id: "name", label: t("sidebar.sortName"), icon: ArrowDownAZ },
  ];

  const compact = useLayoutMode() === "compact";
  const coarse = useIsCoarsePointer();
  const hiddenCollapsed = collapsed && !compact;
  const background = useSkinBackground("sidebar.background");

  return (
    <aside
      style={{ ...background, width: compact ? "100%" : collapsed ? 0 : width }}
      aria-hidden={hiddenCollapsed || undefined}
      inert={hiddenCollapsed || undefined}
      className={cn(
        "flex h-full shrink-0 flex-col overflow-hidden bg-[var(--bg-sidebar)] select-none",
        background && "skin-background",
        isDragging
          ? "transition-opacity duration-[120ms]"
          : "transition-[width,opacity] duration-[180ms] ease-[cubic-bezier(0.2,0,0,1)]",
        hiddenCollapsed
          ? "pointer-events-none opacity-0"
          : willCollapse
            ? "opacity-40"
            : "opacity-100",
      )}
    >
      <div
        className={cn(
          "flex h-full flex-col",
          !compact && "min-w-[200px]",
        )}
      >
        {/* 76px clearance for macOS traffic lights; compact is a nav-stack root with safe-area top */}
        <div
          data-window-drag-region={compact ? undefined : true}
          style={compact ? { paddingTop: "var(--safe-top)" } : undefined}
          className={cn(
            "flex shrink-0 items-center justify-end gap-0.5 pr-2.5",
            compact ? "box-content h-11 pl-2.5" : "h-11 pl-[76px]",
          )}
        >
          {!compact && (
            <IconButton
              label={t("sidebar.collapse")}
              shortcut={formatKeybindingDisplay(keybindings.toggleSidebar)}
              onClick={() => updateSettings({ sidebarCollapsed: true })}
            >
              <PanelLeftClose strokeWidth={1.5} />
            </IconButton>
          )}
          {onOpenCommandPalette && (
            <IconButton
              label={t("palette.open")}
              shortcut={coarse ? undefined : formatKeybindingDisplay(keybindings.commandPalette)}
              onClick={onOpenCommandPalette}
            >
              <Search strokeWidth={1.5} />
            </IconButton>
          )}
        </div>

        {/* The compact root page shows no thread, so every waiting decision belongs here. */}
        {compact && <OtherDecisionsBar sessionId={null} />}

        {/* Primary nav */}
        <div className="group/sidebar-top space-y-0.5 px-2.5 pt-0.5 pb-2">
          <button
            type="button"
            onClick={() => void startNewSession()}
            className="group/new-thread ui-row flex h-8 w-full cursor-pointer items-center gap-2 rounded-[7.5px] px-2.5 text-[12.5px] font-normal tracking-[-0.005em] text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
          >
            <SquarePen
              className="size-[15px] shrink-0 text-[var(--fg-subtle)] transition-colors duration-[120ms] group-hover/new-thread:text-[var(--fg)]"
              strokeWidth={1.5}
            />
            <span className="truncate">{t("common.newThread")}</span>
            <span className="touch-reveal ml-auto shrink-0 opacity-0 transition-opacity duration-[120ms] group-hover/new-thread:opacity-100 group-focus-visible/new-thread:opacity-100">
              {!coarse && <Kbd>{formatKeybindingDisplay(keybindings.newSession)}</Kbd>}
            </span>
          </button>

          {secretaryEnabled && (
          <button
            type="button"
            onClick={() => {
              closePluginPage();
              // Switch to the known secretary session instantly, then follow the id Core
              // returns in case another device replaced it.
              const known =
                useSecretaryStore.getState().board?.activeSecretarySessionId ?? null;
              if (known) {
                selectSession(known);
              }
              void openSecretarySession()
                .then((sid) => {
                  if (sid && sid !== known) {
                    selectSession(sid);
                  }
                })
                .catch((err: unknown) => {
                  toast.error(
                    formatUserError(err, t),
                  );
                });
            }}
            className={cn(
              "group/secretary ui-row flex h-8 w-full cursor-pointer items-center gap-2 rounded-[7.5px] px-2.5 text-[12.5px] tracking-[-0.005em] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
              isSecretaryActive
                ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                : "font-normal text-[var(--fg-muted)] hover:text-[var(--fg)]",
            )}
          >
            <ConciergeBell
              className={cn(
                "size-[15px] shrink-0 transition-colors duration-[120ms]",
                isSecretaryActive
                  ? "text-[var(--brand)]"
                  : "text-[var(--fg-subtle)] group-hover/secretary:text-[var(--fg)]",
              )}
              strokeWidth={1.5}
            />
            <span className="truncate">{t("secretary.title")}</span>
            {secretaryBadgeCount > 0 && (
              <span
                className={cn(
                  "ml-auto inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[5px] px-1 text-[10.5px] font-medium leading-none tabular-nums",
                  secretaryHasPendingProposal
                    ? "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]"
                    : "bg-[var(--hover)] text-[var(--fg-muted)]",
                )}
              >
                {secretaryBadgeCount}
              </span>
            )}
          </button>
          )}

          {canListAttention && (
            <button
              type="button"
              onClick={() => setInboxOpen(true)}
              className="group/inbox ui-row flex h-8 w-full cursor-pointer items-center gap-2 rounded-[7.5px] px-2.5 text-[12.5px] font-normal tracking-[-0.005em] text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
            >
              <Inbox
                className="size-[15px] shrink-0 text-[var(--fg-subtle)] transition-colors duration-[120ms] group-hover/inbox:text-[var(--fg)]"
                strokeWidth={1.5}
              />
              <span className="truncate">{t("inbox.title")}</span>
              {attentionCount > 0 && (
                <span
                  className={cn(
                    "ml-auto inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[5px] px-1 text-[10.5px] font-medium leading-none tabular-nums",
                    inboxHasBlocking
                      ? "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]"
                      : "bg-[var(--hover)] text-[var(--fg-muted)]",
                  )}
                >
                  {attentionCount}
                </span>
              )}
            </button>
          )}
        </div>

        {/* Section heading: Projects + sort / collapse controls */}
        <div className="group/proj-head @container/proj-head flex items-center justify-between gap-1 px-3.5 pb-1 pt-0.5">
          <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
            <span className="shrink-0 whitespace-nowrap text-[11px] font-medium tracking-[0.01em] text-[var(--fg-subtle)]">
              {t("sidebar.projectsHeading")}
            </span>
          </div>
          <div
            className={cn(
              "flex shrink-0 items-center gap-0.5 transition-opacity duration-[120ms]",
              sortMenuOpen || sortOrder !== "manual"
                ? "opacity-100"
                : "opacity-70 hover:opacity-100",
            )}
          >
            {projects.length > 0 && (
              <IconButton
                small
                label={t("sidebar.locateActiveThread")}
                shortcut={
                  coarse
                    ? undefined
                    : formatKeybindingDisplay(keybindings.locateActiveSession)
                }
                disabled={!canLocateActiveSession}
                onClick={() => revealSessionInSidebar()}
              >
                <LocateFixed strokeWidth={1.5} />
              </IconButton>
            )}
            {projects.length > 1 && (
              <>
                <DropdownMenu open={sortMenuOpen} onOpenChange={setSortMenuOpen}>
                  <DropdownMenuTrigger asChild>
                    <IconButton
                      small
                      label={t("sidebar.sortProjects")}
                      className={cn(
                        sortOrder !== "manual" && "text-[var(--fg)]",
                      )}
                    >
                      <ArrowUpDown strokeWidth={1.5} />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    sideOffset={6}
                    className="w-44"
                  >
                    <DropdownMenuLabel>{t("sidebar.sortBy")}</DropdownMenuLabel>
                    {sortOptions.map((opt) => {
                      const Icon = opt.icon;
                      const selected = sortOrder === opt.id;
                      return (
                        <DropdownMenuItem
                          key={opt.id}
                          onSelect={() => setSortOrder(opt.id)}
                          className={cn(
                            selected && "font-medium text-[var(--fg)]",
                          )}
                        >
                          <Icon
                            className={cn(
                              selected && "!text-[var(--brand)]",
                            )}
                            strokeWidth={1.5}
                          />
                          <span className="flex-1">{opt.label}</span>
                          {selected && (
                            <Check
                              className="size-3.5 !text-[var(--brand)]"
                              strokeWidth={1.85}
                            />
                          )}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>

                <IconButton
                  small
                  label={
                    anyProjectExpanded
                      ? t("sidebar.collapseAllProjects")
                      : t("sidebar.expandAllProjects")
                  }
                  onClick={() => setAllProjectsCollapsed(anyProjectExpanded)}
                >
                  {anyProjectExpanded ? (
                    <ChevronsDownUp strokeWidth={1.5} />
                  ) : (
                    <ChevronsUpDown strokeWidth={1.5} />
                  )}
                </IconButton>
              </>
            )}
            <IconButton
              small
              label={t("home.openFolder")}
              shortcut={coarse ? undefined : formatKeybindingDisplay(keybindings.openFolder)}
              onClick={() => void openProjectFolder()}
            >
              <FolderPlus strokeWidth={1.5} />
            </IconButton>
          </div>
        </div>
        {/* Status tabs: borderless text tabs on their own quiet row. Always mounted with
            fixed slots; a zero count dims but never disappears (zero layout shift). */}
        <div className="flex items-center gap-1 px-3.5 pb-1.5">
          <div
            role="tablist"
            aria-label={t("sidebar.statusFilter")}
            className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5"
          >
            {(
              [
                { value: "all", count: undefined, tone: undefined },
                { value: "stuck", count: laneRootIds.stuck.size, tone: "var(--warning)" },
                { value: "problem", count: laneRootIds.problem.size, tone: "var(--danger)" },
                { value: "done", count: laneRootIds.done.size, tone: "var(--success)" },
              ] as const
            ).map((tab) => {
              const active = statusFilter === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setStatusFilter(active ? "all" : tab.value)}
                  className={cn(
                    "relative inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap text-[11px] tracking-[0.01em] transition-colors duration-[120ms] ease-[var(--ease)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] rounded-[4px]",
                    "after:absolute after:inset-x-0 after:bottom-0 after:h-[1.5px] after:rounded-full after:transition-opacity after:duration-[120ms]",
                    active
                      ? "font-medium text-[var(--fg)] after:bg-[var(--fg)] after:opacity-100"
                      : "text-[var(--fg-subtle)] hover:text-[var(--fg-muted)] after:opacity-0",
                  )}
                >
                  <span>{t(`sidebar.lane.${tab.value}`)}</span>
                  {tab.count !== undefined && (
                    <span
                      className={cn("tabular-nums", tab.count === 0 && "opacity-45")}
                      style={tab.count > 0 ? { color: tab.tone } : undefined}
                    >
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {statusFilter === "done" && laneRootIds.done.size > 0 && (
            <button
              type="button"
              onClick={() => openCleanSessions({ kind: "global" })}
              className="ui-fade-in inline-flex h-[20px] shrink-0 cursor-pointer items-center rounded-[5px] px-1.5 text-[11px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
            >
              {t("sidebar.archiveDone")}
            </button>
          )}
          <SidebarStatusLegend />
        </div>

        {/* Pinned threads + projects tree */}
        <div className="relative flex min-h-0 flex-1 flex-col">
        <nav
          ref={navRef}
          className="min-h-0 flex-1 overflow-y-auto px-3 pb-3"
          aria-label={t("sidebar.threads")}
        >
          {pinnedEntries.length > 0 && (
            <PinnedSection
              entries={pinnedEntries}
              collapsed={pinnedCollapsed}
              onToggleCollapsed={() => setPinnedCollapsed(!pinnedCollapsed)}
              revealRequest={
                revealTarget?.projectId === null ? revealTarget.request : null
              }
              dropAnchor={
                dropOutcome.kind === "pin" || dropOutcome.kind === "reorder"
                  ? dropOutcome.anchor
                  : null
              }
              isDropTarget={dropOutcome.kind === "pin" && dropOutcome.anchor === null}
              sectionRef={(el) => {
                pinnedSectionRef.current = el;
              }}
              rowRef={(sessionId, el) => {
                if (el) pinnedRowRefs.current.set(sessionId, el);
                else pinnedRowRefs.current.delete(sessionId);
              }}
              onMove={movePinnedSession}
              list={{
                waitingSessionIds,
                attentionBySession,
                activeSessionId,
                revealedSessionId,
                showReasons: statusFilter === "problem",
                sessionTitles,
                draggedSessionId: sessionDragState?.sessionId ?? null,
                onSessionPointerDown: coarse ? undefined : startSessionDrag,
                onSelectSession: (sessionId) => {
                  const project = findPinnedProject(sessionId);
                  if (project) openProjectSession(project, sessionId);
                },
                onRenameSession: (sessionId, title) => void renameSession(sessionId, title),
                onTogglePinSession: (sessionId) => void togglePinSession(sessionId),
                onStopSession: (sessionId) => void abortSession(sessionId, { cascade: false }),
                onStopSessionAll: (sessionId) =>
                  void abortSession(sessionId, { cascade: true, jobs: true }),
                onArchiveSession: requestArchiveSession,
                onArchiveOtherSessions: (sessionId) => {
                  const project = findPinnedProject(sessionId);
                  if (project) void handleArchiveOtherThreads(project, sessionId);
                },
                onDisposeSession: requestDisposeSession,
              }}
            />
          )}
          {sortedProjects.length === 0 ? (
            <p className="px-2.5 py-2 text-[12px] text-[var(--fg-subtle)]">
              {t("sidebar.noProjects")}
            </p>
          ) : (
            sortedProjects.map((project, index) => {
              const key = pathKey(project.path) || ".";
              const projectSessions = sessionsByPath.get(key) ?? EMPTY_SESSIONS;
              // Filtered view: a project with no matching thread is noise, not "empty".
              if (statusFilter !== "all" && projectSessions.length === 0) return null;
              // The secretary is project-less: no project reads as active while it is in view.
              const isActive =
                !isSecretaryActive && project.id === activeProjectId;
              const showDropBefore =
                !isNoopDrop && dragState?.dropSlotIndex === index;
              const showDropAfter =
                !isNoopDrop &&
                index === sortedProjects.length - 1 &&
                dragState?.dropSlotIndex === sortedProjects.length;

              const nextProject = sortedProjects[index + 1];
              const showPinnedDivider =
                Boolean(project.pinned) &&
                nextProject !== undefined &&
                !nextProject.pinned;

              return (
                <div key={project.id} className={showPinnedDivider ? "mb-2.5" : undefined}>
                  <ProjectSection
                    project={project}
                  disambiguator={disambiguators.get(project.id)}
                  sessions={projectSessions}
                  waitingSessionIds={waitingSessionIds}
                  attentionBySession={attentionBySession}
                  isActiveProject={isActive}
                  activeSessionId={activeSessionId}
                  revealedSessionId={revealedSessionId}
                  revealRequest={
                    revealTarget?.projectId === project.id
                      ? revealTarget.request
                      : null
                  }
                  showReasons={statusFilter === "problem"}
                  sessionTitles={sessionTitles}
                  connected={connected}
                  showMoveActions={sortedProjects.length > 1}
                  canMoveUp={index > 0}
                  canMoveDown={index < sortedProjects.length - 1}
                  isDragged={dragState?.draggedId === project.id}
                  showDropBefore={showDropBefore}
                  showDropAfter={showDropAfter}
                  draggedSessionId={sessionDragState?.sessionId ?? null}
                  isSessionDropTarget={
                    dropOutcome.kind === "unpin" && dropOutcome.projectPath === key
                  }
                  sectionRef={(el) => {
                    if (el) sectionRefs.current.set(project.id, el);
                    else sectionRefs.current.delete(project.id);
                  }}
                  onHeaderPointerDown={
                    coarse ? undefined : (e) => startProjectDrag(project.id, e)
                  }
                  onSessionPointerDown={coarse ? undefined : startSessionDrag}
                  onSelectProject={() => {
                    const action = resolveProjectHeaderClickAction({
                      collapsed: project.collapsed,
                      isActive,
                    });
                    if (action === "collapse") {
                      toggleProjectCollapsed(project.id);
                      return;
                    }
                    if (action === "expand") {
                      closePluginPage();
                      toggleProjectCollapsed(project.id);
                    } else {
                      void startThreadInProject(project);
                    }
                  }}
                  onToggleCollapse={() => toggleProjectCollapsed(project.id)}
                  onMoveUp={() =>
                    moveProjectByOffset(project.id, -1, visibleIdsRef.current)
                  }
                  onMoveDown={() =>
                    moveProjectByOffset(project.id, 1, visibleIdsRef.current)
                  }
                  onNewSession={() => {
                    void startThreadInProject(project);
                  }}
                  onConfigureProject={() =>
                    openProjectSettings(
                      { projectName: project.name, projectPath: project.path },
                      "mcp",
                    )
                  }
                  onConfigureWorktree={() =>
                    openProjectSettings(
                      { projectName: project.name, projectPath: project.path },
                      "worktree",
                    )
                  }
                  onOpenAutomations={() =>
                    openProjectSettings(
                      { projectName: project.name, projectPath: project.path },
                      "automation",
                    )
                  }
                  onToggleAutopilot={() => toggleAutopilot(project)}
                  autopilotOn={
                    autopilotByCwd[autopilotKey(project.path)]?.enabled ?? false
                  }
                  onToggleAutopilotDraining={() => toggleAutopilotDraining(project)}
                  autopilotDraining={
                    autopilotByCwd[autopilotKey(project.path)]?.draining !== undefined
                  }
                  autopilotUnavailable={!canStartIssue || !canStartHosting}
                  onRenameProject={(name) => renameProject(project.id, name)}
                  onTogglePinProject={() => toggleProjectPinned(project.id)}
                  onCleanProjectSessions={() => requestCleanProject(project)}
                  onRemoveProject={() => requestRemoveProject(project)}
                  onSelectSession={(sessionId) => openProjectSession(project, sessionId)}
                  onRenameSession={(sessionId, title) =>
                    void renameSession(sessionId, title)
                  }
                  onTogglePinSession={(sessionId) =>
                    void togglePinSession(sessionId)
                  }
                  onStopSession={(sessionId) =>
                    void abortSession(sessionId, { cascade: false })
                  }
                  onStopSessionAll={(sessionId) =>
                    void abortSession(sessionId, { cascade: true, jobs: true })
                  }
                  onArchiveSession={(sessionId) =>
                    requestArchiveSession(sessionId)
                  }
                  onArchiveOtherSessions={(keepSessionId) =>
                    void handleArchiveOtherThreads(project, keepSessionId)
                  }
                  onDisposeSession={(sessionId) =>
                    requestDisposeSession(sessionId)
                  }
                  />
                </div>
              );
            })
          )}
        </nav>
          {sessionDragState && !sessionDragState.wasPinned && pinnedEntries.length === 0 && (
            <div
              aria-hidden="true"
              data-sidebar-pin-dropzone="true"
              style={{ height: PIN_DROPZONE_HEIGHT }}
              className={cn(
                "ui-fade-in pointer-events-none absolute inset-x-3 top-0 z-10 flex items-center justify-center gap-1.5 rounded-[8px] border border-dashed bg-[var(--surface-raised)] text-[12px] transition-colors duration-[120ms] ease-[var(--ease)]",
                dropOutcome.kind === "pin"
                  ? "border-[var(--brand)] text-[var(--brand)]"
                  : "border-[var(--border-strong)] text-[var(--fg-muted)]",
              )}
            >
              <Pin className="size-3 shrink-0" strokeWidth={1.5} />
              <span className="truncate">{t("sidebar.dropToPin")}</span>
            </div>
          )}
        </div>

        <UpdateIndicator className="mx-2.5 mt-1.5" />

        {/* Bottom utility row: Settings + Archived threads modal button */}
        <div
          className="flex items-center gap-0.5 p-2 pt-1.5"
          style={compact ? { paddingBottom: "calc(0.625rem + var(--safe-bottom))" } : undefined}
        >
          <button
            type="button"
            onClick={() => openSettings("general")}
            className="group/settings ui-row @container flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-[7.5px] px-1.5 text-[12.5px] text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
          >
            <Settings className="size-[15px] shrink-0" strokeWidth={1.5} />
            <span className="truncate">{t("common.settings")}</span>
            {/* The hint only takes room when the label still fits beside it. */}
            <span className="touch-reveal ml-auto hidden opacity-0 transition-opacity duration-[120ms] group-hover/settings:opacity-100 group-focus-visible/settings:opacity-100 @[130px]:inline">
              {!coarse && <Kbd>{formatKeybindingDisplay(keybindings.openSettings)}</Kbd>}
            </span>
          </button>

          {canViewActivityLog && (
            <IconButton
              label={
                logHasUnreadError
                  ? t("inbox.logUnreadErrors")
                  : t("inbox.logTab")
              }
              onClick={() => setLogOpen(true)}
              className="relative size-8 rounded-[7.5px]"
            >
              <ScrollText strokeWidth={1.5} />
              {logHasUnreadError && (
                <span
                  aria-hidden
                  className="absolute right-[7px] top-[7px] size-1.5 rounded-full bg-[var(--danger)]"
                />
              )}
            </IconButton>
          )}

          {onOpenShortcuts && (
            <IconButton
              label={t("shortcutsModal.title")}
              shortcut={coarse ? undefined : formatKeybindingDisplay(keybindings.shortcutsHelp)}
              onClick={onOpenShortcuts}
              className="size-8 rounded-[7.5px]"
            >
              <Keyboard strokeWidth={1.5} />
            </IconButton>
          )}

          <IconButton
            label={
              Math.max(archivedCount, storeArchivedSessionCount) > 0
                ? `${t("settings.archivedModal.title")} (${Math.max(archivedCount, storeArchivedSessionCount)})`
                : t("settings.archivedModal.title")
            }
            onClick={openArchivedModal}
            className="size-8 rounded-[7.5px]"
          >
            <FolderDown strokeWidth={1.5} />
          </IconButton>
        </div>
      </div>
      {sessionDragState && (
        <div
          aria-hidden="true"
          data-session-drag-hint={dropOutcome.kind === "none" ? undefined : dropOutcome.kind}
          style={{
            transform: `translate3d(${Math.round(sessionDragState.pointerX + 12)}px, ${Math.round(sessionDragState.pointerY - 16)}px, 0)`,
          }}
          className={cn(
            "pointer-events-none fixed top-0 left-0 z-50 flex max-w-[260px] flex-col gap-0.5 rounded-xl border px-2.5 py-1.5 shadow-[var(--shadow-pop)] backdrop-blur-sm transition-colors duration-[120ms]",
            dropOutcome.kind === "reference"
              ? "border-[var(--brand)] bg-[var(--surface-raised)] text-[var(--fg)]"
              : "border-[var(--border-strong)] bg-[var(--surface-raised)]/95 text-[var(--fg)]",
          )}
        >
          <div className="flex items-center gap-1.5 text-[12px] font-medium">
            {dropOutcome.kind === "reference" ? (
              <MessageSquareQuote
                className="size-3.5 shrink-0 text-[var(--brand)]"
                strokeWidth={1.75}
              />
            ) : dropOutcome.kind === "pin" || dropOutcome.kind === "reorder" ? (
              <Pin
                className="size-3 shrink-0 text-[var(--brand)]"
                strokeWidth={1.75}
              />
            ) : dropOutcome.kind === "unpin" ? (
              <PinOff className="size-3 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.75} />
            ) : (
              <span className="size-1.5 shrink-0 rounded-full bg-[var(--brand)]" />
            )}
            <span className="truncate">{sessionDragState.title}</span>
          </div>
          {dropOutcome.kind !== "none" && (
            <span
              className={cn(
                "text-[10.5px]",
                dropOutcome.kind === "reference" && "font-medium",
                dropOutcome.kind === "unpin" || dropOutcome.kind === "unsupported-project"
                  ? "text-[var(--fg-subtle)]"
                  : "text-[var(--brand)]",
              )}
            >
              {t(DROP_HINT_KEYS[dropOutcome.kind])}
            </span>
          )}
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingConfirm && confirmDialogCopy)}
        title={confirmDialogCopy?.title ?? ""}
        description={confirmDialogCopy?.description ?? ""}
        confirmLabel={confirmDialogCopy?.confirmLabel ?? t("common.confirm")}
        cancelLabel={t("common.cancel")}
        confirmVariant="danger"
        busy={confirmBusy}
        onConfirm={() => void handleConfirmAction()}
        onCancel={() => {
          if (!confirmBusy) setPendingConfirm(null);
        }}
      >
        {pendingConfirm?.kind === "delete-thread" && (() => {
          const note = cleanSessionNote(pendingConfirm.sessionId);
          if (!note) return null;
          return (
            <div className="mt-3 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[12px]">
              <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-[var(--fg-muted)]">
                <StickyNote className="size-3 shrink-0 text-[var(--brand)]" strokeWidth={1.5} aria-hidden />
                <span>{t("sessionNote.cleanupNoteLabel")}</span>
              </div>
              <p className="max-h-[200px] overflow-y-auto whitespace-pre-wrap break-words text-[var(--fg)]">
                {note.text}
              </p>
            </div>
          );
        })()}
        {pendingConfirm?.kind === "archive-undelivered" && (
          <div className="mt-3 space-y-2 border-t border-[var(--border)] pt-3">
            {(() => {
              const note = cleanSessionNote(pendingConfirm.sessionId);
              if (!note) return null;
              return (
                <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[12px]">
                  <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-[var(--fg-muted)]">
                    <StickyNote className="size-3 shrink-0 text-[var(--brand)]" strokeWidth={1.5} aria-hidden />
                    <span>{t("sessionNote.cleanupNoteLabel")}</span>
                  </div>
                  <p className="max-h-[200px] overflow-y-auto whitespace-pre-wrap break-words text-[var(--fg)]">
                    {note.text}
                  </p>
                </div>
              );
            })()}
            <ul className="space-y-1 text-[12px] text-[var(--fg-muted)]">
              {deliveryReasons(t, pendingConfirm.delivery).map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
            <button
              type="button"
              disabled={confirmBusy}
              onClick={() => void handleContinueDelivery()}
              className="inline-flex h-7 cursor-pointer items-center rounded-[7px] bg-[var(--selected)] px-2.5 text-[12px] font-medium text-[var(--fg)] transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:opacity-50"
            >
              {t("delivery.continueAction")}
            </button>
          </div>
        )}
        {pendingConfirm?.kind === "remove-project" &&
          (() => {
            const pv = pendingConfirm.preview;
            const hasSchedules = Boolean(pv && pv.scheduleCount > 0);
            const hasSessions = Boolean(
              pv && (pv.sessionCount > 0 || pv.hasProjectConfig),
            );
            const hasWorktrees = Boolean(pv && pv.worktreeCount > 0);
            const hasAnyCleanup = hasSchedules || hasSessions || hasWorktrees;
            const items: Array<{
              key: string;
              checked: boolean;
              label: string;
              onChange: (next: boolean) => void;
            }> = [];
            if (hasSchedules && pv) {
              items.push({
                key: "schedules",
                checked: pendingConfirm.removeSchedules,
                label: t("sidebar.removeCleanupSchedules", {
                  count: pv.scheduleCount,
                }),
                onChange: (next) =>
                  setPendingConfirm((cur) =>
                    cur && cur.kind === "remove-project"
                      ? { ...cur, removeSchedules: next }
                      : cur,
                  ),
              });
            }
            if (hasSessions && pv) {
              items.push({
                key: "sessions",
                checked: pendingConfirm.purgeSessions,
                label:
                  pv.sessionCount > 0
                    ? t("sidebar.removeCleanupSessions", {
                        count: pv.sessionCount,
                      })
                    : t("sidebar.removeCleanupConfigOnly"),
                onChange: (next) =>
                  setPendingConfirm((cur) =>
                    cur && cur.kind === "remove-project"
                      ? { ...cur, purgeSessions: next }
                      : cur,
                  ),
              });
            }
            if (hasWorktrees && pv) {
              items.push({
                key: "worktrees",
                checked: pendingConfirm.removeWorktrees,
                label: t("sidebar.removeCleanupWorktrees", {
                  count: pv.worktreeCount,
                }),
                onChange: (next) =>
                  setPendingConfirm((cur) =>
                    cur && cur.kind === "remove-project"
                      ? { ...cur, removeWorktrees: next }
                      : cur,
                  ),
              });
            }
            return (
              <div className="ui-disclosure" data-open={hasAnyCleanup}>
                <div className="ui-disclosure-inner">
                  <div className="mt-3 space-y-1 border-t border-[var(--border)] pt-3">
                    <div className="px-1 text-[11px] font-medium text-[var(--fg-subtle)]">
                      {t("sidebar.removeCleanupHeading")}
                    </div>
                    {items.map((item, idx) => (
                      <CleanupOptionRow
                        key={item.key}
                        checked={item.checked}
                        disabled={confirmBusy}
                        delayMs={idx * 35}
                        label={item.label}
                        onChange={item.onChange}
                      />
                    ))}
                    <p
                      style={{ animationDelay: `${items.length * 35}ms` }}
                      className="ui-stagger-item px-2 pt-0.5 text-[11px] leading-4 text-[var(--fg-subtle)]"
                    >
                      {t("sidebar.removeCleanupSafeNote")}
                    </p>
                  </div>
                </div>
              </div>
            );
          })()}
      </ConfirmDialog>
    </aside>
  );
});
