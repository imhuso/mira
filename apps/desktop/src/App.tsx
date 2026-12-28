import {
  secretaryAttentionCount,
  type SecretaryHistoryItem,
} from "@mira/ui-api";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  FolderPlus,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  ListTodo,
  PanelLeft,
  PanelRight,
  Search,
  SquarePen,
} from "lucide-react";
import {
  createContext,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useContext,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { OtherDecisionsBar } from "./components/decision/PendingDecisions.tsx";
import { Composer } from "./components/Composer.tsx";
import { EmptyHome } from "./components/EmptyHome.tsx";
import { useDelayedLoading } from "./lib/use-ui-motion.ts";
import { HoldToQuitOverlay } from "./components/HoldToQuitOverlay.tsx";
import { UpdateIndicator } from "./components/sidebar/UpdateIndicator.tsx";
import { UpdateRestartOverlay } from "./components/UpdateRestartOverlay.tsx";
import { PerfHud } from "./components/PerfHud.tsx";
import { OpenInControl } from "./components/OpenInControl.tsx";
import { PERF_TOGGLE_SHORTCUT } from "./store/perf-store.ts";
import { PluginAppIcon } from "./components/plugin-page/plugin-page-primitives.tsx";
import { PowerQuickControl } from "./components/PowerQuickControl.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { SessionAgentTabs } from "./components/stream/SessionAgentTabs.tsx";
import {
  SessionTeamModeBadge,
  TeamTopbarStatusButton,
} from "./components/TeamTopbarControl.tsx";
import { HostingControl } from "./components/hosting/entry/HostingControl.tsx";
import { HostingStartDialog } from "./components/hosting/entry/HostingStartDialog.tsx";
import { TopbarOverflowMenu } from "./components/TopbarOverflowMenu.tsx";
import { AutopilotCockpitAura } from "./components/autopilot/AutopilotCockpitAura.tsx";
import { AutopilotSessionBanner } from "./components/autopilot/AutopilotSessionBanner.tsx";
import { SessionReminderBadge } from "./components/SessionReminderBadge.tsx";
import { SessionNoteButton } from "./components/SessionNoteButton.tsx";
import { SessionNoteBanner } from "./components/SessionNoteBanner.tsx";
import { SecretaryHistoryControl } from "./components/SecretaryHistoryControl.tsx";
import { formatUserError } from "./lib/humanize-error.ts";

const AutomationQuickControl = lazy(() =>
  import("./components/AutomationQuickControl.tsx").then((m) => ({
    default: m.AutomationQuickControl,
  })),
);
const ImageLightbox = lazy(() =>
  import("./components/ImageLightbox.tsx").then((m) => ({
    default: m.ImageLightbox,
  })),
);
const MessageStream = lazy(() =>
  import("./components/MessageStream.tsx").then((m) => ({
    default: m.MessageStream,
  })),
);
const PluginAppModal = lazy(() =>
  import("./components/PluginPageView.tsx").then((m) => ({
    default: m.PluginAppModal,
  })),
);

const AgentHubDrawer = lazy(() =>
  import("./components/AgentHubDrawer.tsx").then((m) => ({
    default: m.AgentHubDrawer,
  })),
);
const ArchivedThreadsModal = lazy(() =>
  import("./components/ArchivedThreadsModal.tsx").then((m) => ({
    default: m.ArchivedThreadsModal,
  })),
);
const CommandPalette = lazy(() =>
  import("./components/CommandPalette.tsx").then((m) => ({
    default: m.CommandPalette,
  })),
);
const InspectorPanel = lazy(() =>
  import("./components/InspectorPanel.tsx").then((m) => ({
    default: m.InspectorPanel,
  })),
);
const SecretaryWorkbenchPanel = lazy(() =>
  import("./components/SecretaryWorkbenchPanel.tsx").then((m) => ({
    default: m.SecretaryWorkbenchPanel,
  })),
);
const ProjectSettingsModal = lazy(() =>
  import("./components/ProjectSettingsModal.tsx").then((m) => ({
    default: m.ProjectSettingsModal,
  })),
);
const PromptHistoryModal = lazy(() =>
  import("./components/PromptHistoryModal.tsx").then((m) => ({
    default: m.PromptHistoryModal,
  })),
);
const SessionSwitcher = lazy(() =>
  import("./components/SessionSwitcher.tsx").then((m) => ({
    default: m.SessionSwitcher,
  })),
);
const SettingsModal = lazy(() =>
  import("./components/SettingsModal.tsx").then((m) => ({
    default: m.SettingsModal,
  })),
);
const ShortcutsCheatsheetModal = lazy(() =>
  import("./components/ShortcutsCheatsheetModal.tsx").then((m) => ({
    default: m.ShortcutsCheatsheetModal,
  })),
);
import { PluginBanners } from "./components/PluginBanners.tsx";
import { useAttentionStore } from "./store/attention-store.ts";
import {
  SIDEBAR_DEFAULT,
  SIDEBAR_DEFAULT_RATIO,
  SidebarEdgeExpander,
  SidebarResizer,
  resolveSidebarRatio,
  type SidebarDragPreview,
} from "./components/SidebarResizer.tsx";
import { ConfirmDialog } from "./components/ui/confirm-dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu.tsx";
import { AdaptivePanel } from "./components/ui/adaptive-panel.tsx";
import { Button } from "./components/ui/button.tsx";
import { NavBar, NavStack, useNavStack } from "./components/ui/nav-stack.tsx";
import { IconButton } from "./components/ui/icon-button.tsx";
import { StatusDot } from "./components/ui/status-dot.tsx";
import { AppToaster } from "./components/AppToaster.tsx";
import { PathPromptDialog } from "./components/PathPromptDialog.tsx";
const ActivityLogPanel = lazy(() =>
  import("./components/inbox/ActivityLogView.tsx").then((m) => ({
    default: m.ActivityLogPanel,
  })),
);
const InboxPanel = lazy(() =>
  import("./components/inbox/InboxPanel.tsx").then((m) => ({
    default: m.InboxPanel,
  })),
);
const IssueBoardPanel = lazy(() =>
  import("./components/issues/IssueBoardPanel.tsx").then((m) => ({
    default: m.IssueBoardPanel,
  })),
);
import { issueClient, useIssueBoardStore } from "./store/issue-board-store.ts";
import { useCommandAllowed } from "./lib/use-command-allowed.ts";

const CleanSessionsDialog = lazy(() =>
  import("./components/clean-sessions-dialog.tsx").then((m) => ({
    default: m.CleanSessionsDialog,
  })),
);
import { useAppShellSync } from "./components/inbox/use-app-shell-sync.ts";
import { Tooltip, TooltipProvider } from "./components/ui/tooltip.tsx";
import { usePresence } from "./lib/use-ui-motion.ts";
import {
  drainPendingShellDeepLinks,
  getSessionJumpStackSnapshot,
  navigateBackSession,
  onOpenInspectorTabRequest,
  resolveSessionJumpReturnTarget,
  subscribeDeepLinkEvents,
  subscribeSessionJumpStack,
} from "./lib/app-navigator.ts";
import { isDesktopShell, listen, onDragDrop } from "./lib/shell/index.ts";
import {
  onOpenSkillRequest,
  type OpenSkillRequest,
} from "./lib/capabilities-client.ts";
import {
  onOpenDiffRequest,
  type ReviewView,
  onOpenFileRequest,
  type OpenFileRequest,
} from "./lib/diff-parser.ts";
import {
  formatKeybindingDisplay,
  matchesKeybindingEvent,
  modKeyLabel,
} from "./lib/keybindings.ts";
import {
  addDroppedFolders,
  openProjectFolder,
  returnToNewSessionPage,
  startNewSession,
} from "./lib/project-actions.ts";
import {
  onComposerFocusRequest,
  requestComposerAttachPaths,
  requestComposerFocus,
} from "./lib/composer-focus.ts";
import { useIsCoarsePointer, useLayoutMode } from "./lib/layout-mode.ts";
import { useVisualViewportInset } from "./lib/use-visual-viewport.ts";
import {
  computeSplitLayout,
  THREAD_MAX_WIDTH,
} from "./lib/split-layout.ts";
import {
  setNotificationActiveSessionGetter,
  setNotificationClickHandler,
} from "./lib/notifications.ts";
import {
  buildTraySyncPayload,
  closeDesktopWindow,
  resolveCloseWindowAction,
  subscribeTrayActions,
  syncTrayMenuToShell,
} from "./lib/tray-bridge.ts";
import { installPluginContentFenceBridge } from "./components/PluginFenceBridge.tsx";
import { useAgentSummary } from "./components/agent-hub/AgentQueueDetails.tsx";
import { useAgentHubStore } from "./store/agent-hub-store.ts";
import { useContentRenderStore } from "./store/content-render-store.ts";
import { useKeybindingsStore } from "./store/keybindings-store.ts";
import {
  pluginPageCacheKey,
  usePluginAppsStore,
} from "./store/plugin-apps-store.ts";
import { useToolMetadataStore } from "./store/tool-metadata-store.ts";
import { useUnattendedStore } from "./store/unattended-store.ts";
import { openExternalUrl } from "./lib/project-actions.ts";
import {
  extractMenuSelectModifierEvent,
  getSessionPullRequestLinks,
  getSessionSourceBindings,
  isExternalOpenModifierEvent,
  isGithubIssueSourceBinding,
  resolveProjectPluginPageExternalUrl,
  resolveSessionSourceExternalUrl,
  resolveSessionSourceFilterHint,
  type ModifierKeyEventLike,
} from "./lib/session-links.ts";
import {
  canRevealSessionInSidebar,
  requestRevealSessionInSidebar,
} from "./lib/sidebar-reveal.ts";
import { usePowerStore } from "./store/power-store.ts";
import { useBrowserStore } from "./store/browser-store.ts";
import { useOpenInStore } from "./store/open-in-store.ts";
import { usePerfStore } from "./store/perf-store.ts";
import { SessionStatusControl } from "./components/SessionStatusControl.tsx";
import { StreamDetailToggle } from "./components/stream/StreamDetailToggle.tsx";
import { toggleSessionDetailed } from "./store/stream-detail-store.ts";
import { continueSessionDelivery } from "./lib/delivery-actions.ts";
import { deliveryReasons, type SessionDelivery } from "./lib/delivery.ts";
import { toast } from "./store/toast-store.ts";
import { useProjectSettingsStore } from "./store/project-settings-store.ts";
import { pathKey, useProjectsStore } from "./store/projects-store.ts";
import { useSecretaryStore } from "./store/secretary-store.ts";
import { useLeaveSecretaryView } from "./components/use-leave-secretary-view.ts";
import {
  getCoreClient,
  isDraftSessionId,
  useSessionStore,
} from "./store/session-store.ts";
import {
  isSessionOrDescendant,
  resolveRootSessionId,
} from "./store/session/stream-reducers.ts";
import { useSettingsStore } from "./store/settings-store.ts";

const SECRETARY_SWITCH_TOAST_ID = "secretary-switch-pending";

function handleCloseWindowOrSession(): void {
  const state = useSessionStore.getState();
  const activeId = state.activeSessionId;
  const sess = activeId
    ? state.sessions.find((x) => x.id === activeId)
    : undefined;
  const hasActiveAgent = activeId
    ? Boolean(useAgentHubStore.getState().agentByChildSession[activeId])
    : false;
  const action = resolveCloseWindowAction({
    activeSessionId: activeId,
    loadingHistory: activeId
      ? Boolean(state.loadingHistoryBySession[activeId])
      : false,
    isChildSession: Boolean(sess?.parentSessionId),
    hasMessages: activeId ? Boolean(state.hasMessagesBySession[activeId]) : false,
    hasActiveAgent,
  });
  if (action === "return-to-new-session") {
    void returnToNewSessionPage();
  } else {
    void closeDesktopWindow();
  }
}

export function App() {
  const { t } = useTranslation();
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorEverOpened, setInspectorEverOpened] = useState(false);
  useEffect(() => {
    if (inspectorOpen && !inspectorEverOpened) {
      setInspectorEverOpened(true);
    }
  }, [inspectorOpen, inspectorEverOpened]);
  const settingsOpen = useSettingsStore((s) => s.settingsOpen);
  const archivedModalOpen = useSettingsStore((s) => s.archivedModalOpen);
  const projectSettingsOpen = useProjectSettingsStore((s) => s.open);
  const agentHubOpen = useAgentHubStore((s) => s.hubOpen);
  const [agentHubEverOpened, setAgentHubEverOpened] = useState(false);
  useEffect(() => {
    if (agentHubOpen && !agentHubEverOpened) {
      setAgentHubEverOpened(true);
    }
  }, [agentHubOpen, agentHubEverOpened]);
  const [settingsEverOpened, setSettingsEverOpened] = useState(false);
  useEffect(() => {
    if (settingsOpen && !settingsEverOpened) setSettingsEverOpened(true);
  }, [settingsOpen, settingsEverOpened]);
  const [archivedEverOpened, setArchivedEverOpened] = useState(false);
  useEffect(() => {
    if (archivedModalOpen && !archivedEverOpened) setArchivedEverOpened(true);
  }, [archivedModalOpen, archivedEverOpened]);
  const [projectSettingsEverOpened, setProjectSettingsEverOpened] = useState(false);
  useEffect(() => {
    if (projectSettingsOpen && !projectSettingsEverOpened) setProjectSettingsEverOpened(true);
  }, [projectSettingsOpen, projectSettingsEverOpened]);
  const inboxOpen = useAttentionStore((s) => s.inboxOpen);
  const [inboxEverOpened, setInboxEverOpened] = useState(false);
  useEffect(() => {
    if (inboxOpen && !inboxEverOpened) setInboxEverOpened(true);
  }, [inboxOpen, inboxEverOpened]);
  const activityLogOpen = useAttentionStore((s) => s.logOpen);
  const [activityLogEverOpened, setActivityLogEverOpened] = useState(false);
  useEffect(() => {
    if (activityLogOpen && !activityLogEverOpened) setActivityLogEverOpened(true);
  }, [activityLogOpen, activityLogEverOpened]);
  const issueBoardActive = useIssueBoardStore((s) => s.expanded || s.createOpen);
  const [issueBoardEverOpened, setIssueBoardEverOpened] = useState(false);
  useEffect(() => {
    if (issueBoardActive && !issueBoardEverOpened) setIssueBoardEverOpened(true);
  }, [issueBoardActive, issueBoardEverOpened]);
  const [inspectorFile, setInspectorFile] = useState<string | null>(null);
  const [inspectorPluginPageId, setInspectorPluginPageId] = useState<string | null>(null);
  const [activeInspectorPluginPageId, setActiveInspectorPluginPageId] =
    useState<string | null>(null);
  const [issuesRequestNonce, setIssuesRequestNonce] = useState(0);
  const [inspectorIssuesActive, setInspectorIssuesActive] = useState(false);
  const canListIssues = useCommandAllowed("issue.list");
  const issueProviders = useIssueBoardStore((s) => s.providers);
  const [pluginPageRequestNonce, setPluginPageRequestNonce] = useState(0);
  const [reviewRequestNonce, setReviewRequestNonce] = useState(0);
  const [reviewRequestView, setReviewRequestView] = useState<ReviewView>("changes");
  const [overviewRequestNonce, setOverviewRequestNonce] = useState(0);
  const [openFileReq, setOpenFileReq] = useState<OpenFileRequest | null>(null);
  const [openSkillReq, setOpenSkillReq] = useState<OpenSkillRequest | null>(
    null,
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteEverOpened, setPaletteEverOpened] = useState(false);
  useEffect(() => {
    if (paletteOpen && !paletteEverOpened) setPaletteEverOpened(true);
  }, [paletteOpen, paletteEverOpened]);
  // Live preview during a drag; committed to settings only on release.
  const [dragPreview, setDragPreview] = useState<SidebarDragPreview | null>(null);
  // True while folders are dragged over the window (desktop shell only).
  const [dropActive, setDropActive] = useState(false);
  const dropOverlay = usePresence(dropActive, 130);

  const connect = useSessionStore((s) => s.connect);

  useEffect(() => {
    setNotificationActiveSessionGetter(
      () => useSessionStore.getState().activeSessionId,
    );
    setNotificationClickHandler((sid) => {
      useSessionStore.getState().selectSession(sid);
    });
    return () => {
      setNotificationClickHandler(undefined);
    };
  }, []);
  const setCwd = useSessionStore((s) => s.setCwd);
  const selectSession = useSessionStore((s) => s.selectSession);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const prevActiveSessionIdRef = useRef<string | null>(activeSessionId);
  useEffect(() => {
    const prev = prevActiveSessionIdRef.current;
    prevActiveSessionIdRef.current = activeSessionId;
    if (prev !== null && activeSessionId === null) {
      setInspectorOpen(false);
      setInspectorFile(null);
      setOpenFileReq(null);
      setOpenSkillReq(null);
    }
  }, [activeSessionId]);
  const sessions = useSessionStore((s) => s.sessions);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const hasMessagesBySession = useSessionStore((s) => s.hasMessagesBySession);
  const approvalsBySession = useSessionStore((s) => s.approvalsBySession);
  const activeAgentForSession = useAgentHubStore((s) =>
    activeSessionId ? (s.agentByChildSession[activeSessionId] ?? null) : null,
  );
  const isEmpty = useSessionStore((s) => {
    if (!s.activeSessionId) return true;
    if (s.loadingHistoryBySession[s.activeSessionId]) return false;
    const sess = s.sessions.find((x) => x.id === s.activeSessionId);
    if (sess?.parentSessionId) return false;
    return !s.hasMessagesBySession[s.activeSessionId];
  }) && !activeAgentForSession;
  const connectionState = useSessionStore((s) => s.connectionState);
  const reconnectAttempt = useSessionStore((s) => s.reconnectAttempt);
  const projects = useProjectsStore((s) => s.projects);
  const activeProjectId = useProjectsStore((s) => s.activeProjectId);
  const hasActiveProject = useMemo(
    () => projects.some((p) => p.id === activeProjectId),
    [projects, activeProjectId],
  );
  const isCoreOffline =
    connectionState === "disconnected" ||
    (connectionState === "connecting" && reconnectAttempt > 0);
  const isInitialConnecting =
    connectionState === "connecting" && reconnectAttempt === 0;
  const showInitialConnecting = useDelayedLoading(isInitialConnecting, 300);

  const [pendingShortcutArchive, setPendingShortcutArchive] = useState<{
    readonly sessionId: string;
    readonly title: string;
    readonly delivery?: SessionDelivery;
  } | null>(null);
  const [shortcutArchiveBusy, setShortcutArchiveBusy] = useState(false);
  const [sessionSwitcherOpen, setSessionSwitcherOpen] = useState(false);
  const [sessionSwitcherEverOpened, setSessionSwitcherEverOpened] = useState(false);
  useEffect(() => {
    if (sessionSwitcherOpen && !sessionSwitcherEverOpened) {
      setSessionSwitcherEverOpened(true);
    }
  }, [sessionSwitcherOpen, sessionSwitcherEverOpened]);
  const [promptHistoryOpen, setPromptHistoryOpen] = useState(false);
  const [promptHistoryEverOpened, setPromptHistoryEverOpened] = useState(false);
  useEffect(() => {
    if (promptHistoryOpen && !promptHistoryEverOpened) {
      setPromptHistoryEverOpened(true);
    }
  }, [promptHistoryOpen, promptHistoryEverOpened]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutsEverOpened, setShortcutsEverOpened] = useState(false);
  useEffect(() => {
    if (shortcutsOpen && !shortcutsEverOpened) {
      setShortcutsEverOpened(true);
    }
  }, [shortcutsOpen, shortcutsEverOpened]);

  // Trigger leave-recap check when reopening a non-draft session (E5)
  useEffect(() => {
    if (
      connectionState !== "connected" ||
      !activeSessionId ||
      isDraftSessionId(activeSessionId)
    ) {
      return;
    }
    void getCoreClient()
      .dispatch({
        name: "session.recap",
        payload: { sessionId: activeSessionId },
      })
      .catch(() => {});
  }, [connectionState, activeSessionId]);

  const firstBackgroundWaitingSessionId = useMemo(() => {
    for (const [sid, list] of Object.entries(approvalsBySession)) {
      if (sid === activeSessionId) continue;
      if (list.some((a) => a.status === "pending")) {
        return sid;
      }
    }
    return null;
  }, [approvalsBySession, activeSessionId]);
  const hasBackgroundWaiting = firstBackgroundWaitingSessionId !== null;

  const defaultCwd = useSettingsStore((s) => s.defaultCwd);
  const customWsUrl = useSettingsStore((s) => s.customWsUrl);
  const sidebarCollapsed = useSettingsStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useSettingsStore((s) => s.sidebarWidth);
  const sidebarRatio = useSettingsStore((s) => s.sidebarRatio);
  const inspectorWidth = useSettingsStore((s) => s.inspectorWidth);
  const secretaryWidth = useSettingsStore((s) => s.secretaryWidth);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const updateSettings = useSettingsStore((s) => s.updateSettings);

  const toggleHub = useAgentHubStore((s) => s.toggleHub);
  const refreshAgentHub = useAgentHubStore((s) => s.refreshAll);
  const fetchSessionTeamState = useAgentHubStore((s) => s.fetchSessionTeamState);
  const subscribeAgentHubEvents = useAgentHubStore((s) => s.subscribeCoreEvents);

  const currentActiveSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  const activeParentSessionId =
    currentActiveSession?.parentSessionId ??
    activeAgentForSession?.parentSessionId ??
    null;
  const activeParentSession = useMemo(
    () =>
      activeParentSessionId
        ? sessions.find((s) => s.id === activeParentSessionId) ?? null
        : null,
    [sessions, activeParentSessionId],
  );
  const activeWorktreePath =
    currentActiveSession?.worktree?.path ?? activeParentSession?.worktree?.path;
  const activeWorktreeBranch =
    currentActiveSession?.worktree?.branch ??
    activeParentSession?.worktree?.branch;
  const activeOpenInTargetPath = useMemo(() => {
    if (activeWorktreePath) return activeWorktreePath;
    if (currentActiveSession?.cwd) return currentActiveSession.cwd;
    if (activeParentSession?.cwd) return activeParentSession.cwd;
    return projects.find((p) => p.id === activeProjectId)?.path ?? null;
  }, [
    activeWorktreePath,
    currentActiveSession?.cwd,
    activeParentSession?.cwd,
    projects,
    activeProjectId,
  ]);

  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const [isWindowResizing, setIsWindowResizing] = useState(false);
  useEffect(() => {
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let resizeRaf: number | null = null;
    const onResize = () => {
      if (resizeRaf === null) {
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = null;
          setViewportWidth(window.innerWidth);
          setIsWindowResizing(true);
        });
      }
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
      }
      settleTimer = setTimeout(() => {
        settleTimer = null;
        setIsWindowResizing(false);
      }, 120);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (resizeRaf !== null) {
        cancelAnimationFrame(resizeRaf);
      }
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
      }
    };
  }, []);

  // The WebView's native menu (Reload / Inspect…) is not app behaviour: suppress it everywhere
  // except editable fields and selected text, where copy/paste stay available.
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable='true']")) return;
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  useEffect(() => {
    // Threads run in their project's folder; the settings default only applies without one.
    const { projects, activeProjectId } = useProjectsStore.getState();
    setCwd(projects.find((p) => p.id === activeProjectId)?.path ?? defaultCwd);
    // Dev-only: `?fixture=demo` renders sample data instead of connecting to Core.
    if (import.meta.env.DEV && new URLSearchParams(location.search).get("fixture") === "demo") {
      void import("./dev/fixtures.ts").then((m) => m.loadDemoFixture());
      return;
    }
    void connect(customWsUrl.trim() || undefined);
    // Run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Dropping folders anywhere on the window adds them as projects.
  useEffect(() => {
    if (!isDesktopShell()) return;
    let disposed = false;
    const unlisten = onDragDrop(({ payload }) => {
      if (disposed) return;
      if (payload.type === "enter" || payload.type === "over") {
        setDropActive(true);
      } else {
        setDropActive(false);
        if (payload.type === "drop") void addDroppedFolders(payload.paths);
      }
    });
    return () => {
      disposed = true;
      void unlisten.then((fn) => fn());
    };
  }, []);

  // Receive screenshots captured inside the detached OS browser pop-out window.
  useEffect(() => {
    if (!isDesktopShell()) return;
    let disposed = false;
    const unlisten = listen<string>("mira://browser-attach-screenshot", (ev) => {
      if (disposed || typeof ev.payload !== "string" || !ev.payload.trim()) {
        return;
      }
      requestComposerAttachPaths([ev.payload.trim()]);
      toast.success(t("browser.screenshotAddedToast"));
    });
    return () => {
      disposed = true;
      void unlisten.then((fn) => fn());
    };
  }, [t]);

  useEffect(() => {
    return onOpenDiffRequest((filePath, view) => {
      setInspectorFile(filePath ?? null);
      setReviewRequestView(view);
      setReviewRequestNonce((n) => n + 1);
      setInspectorOpen(true);
    });
  }, []);

  useEffect(() => {
    return onOpenFileRequest((req) => {
      setOpenFileReq(req);
      setInspectorOpen(true);
    });
  }, []);

  useEffect(() => {
    return onOpenSkillRequest((req) => {
      setOpenSkillReq(req);
      setInspectorOpen(true);
    });
  }, []);

  useEffect(() => {
    return onOpenInspectorTabRequest((tab) => {
      if (tab === "review") {
        setReviewRequestView("changes");
        setReviewRequestNonce((n) => n + 1);
      } else {
        setOverviewRequestNonce((n) => n + 1);
      }
      setInspectorOpen(true);
    });
  }, []);

  useEffect(() => {
    return subscribeDeepLinkEvents(() => {
      setPaletteOpen(false);
      setSessionSwitcherOpen(false);
      setPromptHistoryOpen(false);
    });
  }, []);

  // Collapse the right Review pane automatically when entering a fresh empty session.
  useEffect(() => {
    if (isEmpty) {
      setInspectorOpen(false);
      setInspectorFile(null);
      setOpenFileReq(null);
      setOpenSkillReq(null);
    }
  }, [isEmpty]);

  const pluginPages = usePluginAppsStore((s) => s.pages);
  const projectPluginPages = useMemo(
    () => pluginPages.filter((p) => p.scope === "project"),
    [pluginPages],
  );
  const activePluginPageId = usePluginAppsStore((s) => s.activePageId);
  const openPluginPage = usePluginAppsStore((s) => s.openPage);
  const closePluginPage = usePluginAppsStore((s) => s.closePage);
  const fetchPluginPages = usePluginAppsStore((s) => s.fetchPages);
  const fetchContentRules = useContentRenderStore((s) => s.fetchDescriptors);
  const fetchToolMetadata = useToolMetadataStore((s) => s.fetchTools);
  const requestedItemTarget = usePluginAppsStore((s) => s.requestedItemTarget);
  const requestOpenItem = usePluginAppsStore((s) => s.requestOpenItem);
  const keybindings = useKeybindingsStore((s) => s.bindings);
  const fetchShortcuts = useKeybindingsStore((s) => s.fetchShortcuts);
  const browserTabs = useBrowserStore((s) => s.tabs);
  const browserUnreadIds = useBrowserStore((s) => s.unreadActivityTabIds);
  const browserExplicitOpenNonce = useBrowserStore((s) => s.explicitOpenRequestNonce);
  const browserAutoFocusNonce = useBrowserStore((s) => s.autoFocusRequestNonce);
  const refreshBrowserTabs = useBrowserStore((s) => s.refreshTabs);
  const hasBrowserAttentionDot =
    !inspectorOpen &&
    (browserUnreadIds.length > 0 ||
      browserTabs.some(
        (bt) => bt.controlState === "agent" || bt.controlState === "paused_auth",
      ));
  const browserAttentionPaused = browserTabs.some(
    (bt) => bt.controlState === "paused_auth",
  );

  useEffect(() => {
    if (browserExplicitOpenNonce > 0) {
      setInspectorOpen(true);
    }
  }, [browserExplicitOpenNonce]);

  // If a project-scoped plugin page is triggered (e.g. from Command Palette or legacy deep link),
  // route issue pages to the native Issues tab and other project pages to InspectorPanel.
  useEffect(() => {
    if (!activePluginPageId) return;
    if (activePluginPageId === "issue.board" || activePluginPageId === "github.issues") {
      setIssuesRequestNonce((n) => n + 1);
      setInspectorOpen(true);
      closePluginPage();
      return;
    }
    const target = pluginPages.find((p) => p.id === activePluginPageId);
    if (target?.scope === "project") {
      setInspectorPluginPageId(target.id);
      setPluginPageRequestNonce((n) => n + 1);
      setInspectorOpen(true);
      closePluginPage();
    }
  }, [activePluginPageId, pluginPages, closePluginPage]);

  // If a specific item on a project-scoped plugin page is requested (e.g. clicking
  // the bound Issue pill in the session header or sidebar context menu), open it in InspectorPanel.
  useEffect(() => {
    if (!requestedItemTarget) return;
    if (
      requestedItemTarget.pageId === "issue.board" ||
      requestedItemTarget.pageId === "github.issues"
    ) {
      useIssueBoardStore.getState().requestOpenItem(requestedItemTarget.itemId);
      setIssuesRequestNonce((n) => n + 1);
      setInspectorOpen(true);
      usePluginAppsStore.getState().clearRequestedItemTarget();
      return;
    }
    const target = pluginPages.find((p) => p.id === requestedItemTarget.pageId);
    if (target?.scope === "project") {
      setInspectorPluginPageId(target.id);
      setPluginPageRequestNonce((n) => n + 1);
      setInspectorOpen(true);
    }
  }, [requestedItemTarget, pluginPages]);

  // Sync shortcuts, plugin app pages, and Agent Hub on Core connection (power is synced in hydrateFromCore).
  useEffect(() => {
    if (connectionState === "connected") {
      installPluginContentFenceBridge();
      void fetchPluginPages();
      void refreshBrowserTabs().catch(() => {});
      void fetchContentRules();
      void fetchToolMetadata();
      void fetchShortcuts();
      void useOpenInStore.getState().refresh(false);
      void drainPendingShellDeepLinks();
      const activeProjCwd = projects.find((p) => p.id === activeProjectId)?.path;
      void refreshAgentHub(activeSessionId, activeProjCwd);
      const unsubAgents = subscribeAgentHubEvents();
      const unsubOpenIn = useOpenInStore.getState().subscribeCoreEvents();
      return () => {
        unsubAgents();
        unsubOpenIn();
      };
    }
    return undefined;
  }, [
    connectionState,
    fetchPluginPages,
    fetchContentRules,
    fetchToolMetadata,
    fetchShortcuts,
    refreshAgentHub,
    subscribeAgentHubEvents,
  ]);

  useEffect(() => {
    const teamTargetSessionId = activeParentSessionId ?? activeSessionId;
    if (
      connectionState === "connected" &&
      teamTargetSessionId &&
      !isDraftSessionId(teamTargetSessionId)
    ) {
      const activeProjCwd =
        activeParentSession?.cwd ??
        currentActiveSession?.cwd ??
        projects.find((p) => p.id === activeProjectId)?.path;
      void fetchSessionTeamState(teamTargetSessionId, activeProjCwd);
    }
  }, [
    connectionState,
    activeParentSessionId,
    activeSessionId,
    activeParentSession?.cwd,
    currentActiveSession?.cwd,
    activeProjectId,
    projects,
    fetchSessionTeamState,
  ]);

  // Handle menu item selections from the native system tray and macOS app menu.
  useEffect(() => {
    return subscribeTrayActions((action) => {
      if (action.kind === "select-session" && action.sessionId) {
        const session = useSessionStore
          .getState()
          .sessions.find((x) => x.id === action.sessionId);
        if (session) {
          const targetCwd = session.projectCwd ?? session.cwd;
          const proj = useProjectsStore
            .getState()
            .projects.find(
              (p) => pathKey(p.path) === pathKey(targetCwd),
            );
          if (proj) {
            useProjectsStore.getState().setActiveProject(proj.id);
          }
          useSessionStore.getState().setCwd(session.cwd);
        }
        useSessionStore.getState().selectSession(action.sessionId);
      } else if (action.kind === "new-thread") {
        void startNewSession();
      } else if (action.kind === "open-folder") {
        void openProjectFolder();
      } else if (action.kind === "command-palette") {
        setPaletteOpen(true);
      } else if (action.kind === "open-settings") {
        useSettingsStore.getState().openSettings();
      } else if (action.kind === "close-window") {
        handleCloseWindowOrSession();
      } else if (action.kind === "allow-sleep") {
        void usePowerStore.getState().updatePower({ preventSleep: false });
      } else if (action.kind === "toggle-keep-running") {
        const cur = usePowerStore.getState().snapshot.config.keepRunning;
        void usePowerStore.getState().updatePower({ keepRunning: !cur });
      } else if (action.kind === "toggle-prevent-sleep") {
        const cur = usePowerStore.getState().snapshot.config.preventSleep;
        void usePowerStore.getState().updatePower({ preventSleep: !cur });
      } else if (action.kind === "toggle-unattended") {
        const activeId = useSessionStore.getState().activeSessionId;
        const activeSess = useSessionStore
          .getState()
          .sessions.find((x) => x.id === activeId);
        void useUnattendedStore.getState().toggleGlobal(activeSess?.cwd);
      } else if (
        action.kind === "set-power-grace" &&
        typeof action.graceSeconds === "number"
      ) {
        void usePowerStore
          .getState()
          .updatePower({ graceSeconds: action.graceSeconds });
      }
    });
  }, []);

  const handleArchiveActiveSession = useCallback(() => {
    const state = useSessionStore.getState();
    if (state.canUndoRecentArchiveByShortcut()) {
      void state.undoRecentArchiveByShortcut();
      return;
    }
    const activeId = state.activeSessionId;
    if (!activeId) return;
    const activeAgent =
      useAgentHubStore.getState().agentByChildSession[activeId];
    const seedId = activeAgent?.parentSessionId ?? activeId;
    const targetId = resolveRootSessionId(state.sessions, seedId);
    const target = state.sessions.find((s) => s.id === targetId);
    if (target?.archived) {
      const title =
        state.sessionTitles[targetId]?.trim() ||
        target.title?.trim() ||
        t("sidebar.untitledThread");
      void state
        .unarchiveSession(targetId, { activate: false })
        .then((restored) => {
          if (restored) {
            toast.success(t("sidebar.archiveUndoneToast", { title }), {
              durationMs: 2400,
            });
          }
        });
      return;
    }
    const hasRunning = state.sessions.some(
      (s) =>
        s.status === "running" &&
        isSessionOrDescendant(state.sessions, s.id, targetId),
    );
    const hasPendingApproval = Object.entries(state.approvalsBySession).some(
      ([sid, list]) =>
        isSessionOrDescendant(state.sessions, sid, targetId) &&
        list.some((a) => a.status === "pending"),
    );
    const hasUnattendedBlocker = useUnattendedStore
      .getState()
      .blockers.some(
        (b) =>
          !b.resolved &&
          Boolean(b.sessionId) &&
          isSessionOrDescendant(state.sessions, b.sessionId, targetId),
      );
    if (hasRunning || hasPendingApproval || hasUnattendedBlocker) {
      setPendingShortcutArchive({
        sessionId: targetId,
        title:
          state.sessionTitles[targetId] ??
          target?.title ??
          t("sidebar.untitledThread"),
      });
    } else {
      void state.archiveSession(targetId).then((res) => {
        if (res?.undelivered) {
          setPendingShortcutArchive({
            sessionId: targetId,
            title:
              state.sessionTitles[targetId] ??
              target?.title ??
              t("sidebar.untitledThread"),
            delivery: res.undelivered,
          });
        }
      });
    }
  }, [t]);

  const handleToggleGithubIssues = useCallback(() => {
    if (!canListIssues) return false;
    const board = useIssueBoardStore.getState();
    if (board.expanded) {
      board.setExpanded(false);
      return true;
    }
    if (inspectorOpen && inspectorIssuesActive) {
      setInspectorOpen(false);
    } else {
      setIssuesRequestNonce((n) => n + 1);
      setInspectorOpen(true);
    }
    return true;
  }, [canListIssues, inspectorIssuesActive, inspectorOpen]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey || e.altKey)) {
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.commandPalette)) {
        e.preventDefault();
        setShortcutsOpen(false);
        setSessionSwitcherOpen(false);
        setPromptHistoryOpen(false);
        setPaletteOpen((v) => !v);
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.shortcutsHelp)) {
        e.preventDefault();
        setPaletteOpen(false);
        setSessionSwitcherOpen(false);
        setPromptHistoryOpen(false);
        setShortcutsOpen((v) => !v);
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.sessionSwitcher)) {
        e.preventDefault();
        setPaletteOpen(false);
        setShortcutsOpen(false);
        setPromptHistoryOpen(false);
        setSessionSwitcherOpen((v) => !v);
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.historySearch)) {
        e.preventDefault();
        setPaletteOpen(false);
        setShortcutsOpen(false);
        setSessionSwitcherOpen(false);
        setPromptHistoryOpen((v) => !v);
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.openSettings)) {
        e.preventDefault();
        openSettings();
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.newSession)) {
        e.preventDefault();
        void startNewSession();
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.openFolder)) {
        e.preventDefault();
        void openProjectFolder();
        return;
      }
      if (matchesKeybindingEvent(e, "Mod+W")) {
        e.preventDefault();
        handleCloseWindowOrSession();
        return;
      }
      const hasModalOrSettings =
        useSettingsStore.getState().settingsOpen ||
        document.querySelector('[data-ui-dialog], [role="alertdialog"]') !== null;
      if (hasModalOrSettings) {
        if (matchesKeybindingEvent(e, PERF_TOGGLE_SHORTCUT)) {
          e.preventDefault();
          void usePerfStore.getState().togglePerf().then((enabled) => {
            toast.message(
              enabled ? t("perf.enabledToast") : t("perf.disabledToast"),
            );
          });
        }
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.toggleSidebar)) {
        e.preventDefault();
        updateSettings({ sidebarCollapsed: !sidebarCollapsed });
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.toggleInspector)) {
        e.preventDefault();
        setInspectorOpen((v) => !v);
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.locateActiveSession)) {
        const activeId = useSessionStore.getState().activeSessionId;
        if (!activeId) return;
        e.preventDefault();
        requestRevealSessionInSidebar(activeId);
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.agentHub)) {
        e.preventDefault();
        toggleHub();
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.openGithubIssues)) {
        if (handleToggleGithubIssues()) {
          e.preventDefault();
          return;
        }
      }
      if (matchesKeybindingEvent(e, "Mod+[")) {
        if (
          resolveSessionJumpReturnTarget(
            useSessionStore.getState().activeSessionId,
          )
        ) {
          e.preventDefault();
          void navigateBackSession();
          return;
        }
      }

      if (matchesKeybindingEvent(e, keybindings.archiveSession)) {
        const state = useSessionStore.getState();
        if (!state.activeSessionId && !state.canUndoRecentArchiveByShortcut()) {
          return;
        }
        e.preventDefault();
        handleArchiveActiveSession();
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.pinSession)) {
        const activeId = useSessionStore.getState().activeSessionId;
        if (!activeId) return;
        e.preventDefault();
        void useSessionStore.getState().togglePinSession(activeId);
        return;
      }
      if (matchesKeybindingEvent(e, keybindings.toggleStreamDetail)) {
        const activeId = useSessionStore.getState().activeSessionId;
        if (!activeId || isDraftSessionId(activeId)) return;
        e.preventDefault();
        toggleSessionDetailed(activeId);
        return;
      }
      if (matchesKeybindingEvent(e, PERF_TOGGLE_SHORTCUT)) {
        e.preventDefault();
        void usePerfStore.getState().togglePerf().then((enabled) => {
          toast.message(enabled ? t("perf.enabledToast") : t("perf.disabledToast"));
        });
        return;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 3) {
        if (
          resolveSessionJumpReturnTarget(
            useSessionStore.getState().activeSessionId,
          )
        ) {
          e.preventDefault();
          void navigateBackSession();
        }
      }
    };
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [
    handleArchiveActiveSession,
    handleToggleGithubIssues,
    keybindings,
    openSettings,
    sidebarCollapsed,
    toggleHub,
    updateSettings,
  ]);

  const activeSession = useMemo(
    () => sessions.find((x) => x.id === activeSessionId),
    [sessions, activeSessionId],
  );
  const globalRuntimeId = useSessionStore((s) => s.runtimeId);
  const runtimes = useSessionStore((s) => s.runtimes);
  const activeSessionRuntimeBadge = useMemo(() => {
    if (
      !activeSession?.runtimeId ||
      !globalRuntimeId ||
      activeSession.runtimeId === globalRuntimeId
    ) {
      return null;
    }
    if (runtimes.length === 0) {
      return null;
    }
    const entry = runtimes.find((r) => r.id === activeSession.runtimeId);
    const available = entry
      ? entry.state === "ready" || entry.state === "outdated"
      : false;
    // Healthy model-driven runtimes are transparent execution details surfaced in
    // the model identity card; only show a top-bar warning badge when unavailable.
    if (available) {
      return null;
    }
    return {
      label: entry?.label ?? activeSession.runtimeId,
      available: false,
      unavailableReason: entry?.unavailableReason,
    };
  }, [activeSession, globalRuntimeId, runtimes]);
  const activeProjectName = useMemo(() => {
    if (!activeSessionId) return "";
    const anchor = activeParentSession ?? activeSession;
    const targetPath = anchor?.projectCwd ?? anchor?.cwd;
    if (targetPath) {
      const matched = projects.find(
        (p) => pathKey(p.path) === pathKey(targetPath),
      );
      if (matched) return matched.name;
    }
    return "";
  }, [activeSessionId, activeParentSession, activeSession, projects]);

  const waitingSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [sid, list] of Object.entries(approvalsBySession)) {
      if (list.some((a) => a.status === "pending")) {
        ids.add(sid);
      }
    }
    return ids;
  }, [approvalsBySession]);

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

  const jumpStack = useSyncExternalStore(
    subscribeSessionJumpStack,
    getSessionJumpStackSnapshot,
    getSessionJumpStackSnapshot,
  );
  const jumpReturnSession = useMemo(() => {
    const returnId = resolveSessionJumpReturnTarget(activeSessionId, jumpStack);
    if (!returnId) return undefined;
    return sessions.find((s) => s.id === returnId && s.status !== "disposed");
  }, [activeSessionId, jumpStack, sessions]);
  const jumpReturnTitle = jumpReturnSession
    ? (sessionTitles[jumpReturnSession.id] ??
      jumpReturnSession.title ??
      t("common.newThread"))
    : undefined;

  const rootThreadSessionId = activeParentSessionId ?? activeSessionId ?? null;
  const activeSessionSources = useMemo(
    () => getSessionSourceBindings(activeParentSession ?? activeSession),
    [activeParentSession, activeSession],
  );
  const activeSessionSource = activeSessionSources[0] ?? null;
  const activeSessionPrs = useMemo(
    () => getSessionPullRequestLinks(activeParentSession ?? activeSession),
    [activeParentSession, activeSession],
  );
  const activeSessionPr = activeSessionPrs[0] ?? null;
  const activePluginWorkspaceCwd = useMemo(() => {
    const activeProj = projects.find((p) => p.id === activeProjectId);
    return activeProj?.path ?? projects[0]?.path;
  }, [projects, activeProjectId]);
  const handleOpenBoundSource = useCallback(
    (
      source: (typeof activeSessionSources)[number],
      modifierEvent?: ModifierKeyEventLike | null,
    ) => {
      if (isExternalOpenModifierEvent(modifierEvent)) {
        const externalUrl = resolveSessionSourceExternalUrl(source);
        if (externalUrl) {
          void openExternalUrl(externalUrl);
          return;
        }
      }
      if (source.kind === "github-auto-start" || source.itemId === "auto") {
        openPluginPage(source.pageId);
      } else {
        requestOpenItem(
          source.pageId,
          source.itemId,
          resolveSessionSourceFilterHint(source),
        );
      }
    },
    [openPluginPage, requestOpenItem],
  );
  const toggleInspectorPluginPage = useCallback(
    (pageId: string, options?: { readonly toggleIfActive?: boolean }) => {
      if (
        options?.toggleIfActive &&
        inspectorOpen &&
        activeInspectorPluginPageId === pageId
      ) {
        setInspectorOpen(false);
      } else {
        setInspectorPluginPageId(pageId);
        setPluginPageRequestNonce((n) => n + 1);
        setInspectorOpen(true);
      }
    },
    [activeInspectorPluginPageId, inspectorOpen],
  );
  const handleTopbarIssuesAction = useCallback(
    (
      modifierEvent?: ModifierKeyEventLike | null,
      options?: { readonly toggleIfActive?: boolean },
    ) => {
      if (isExternalOpenModifierEvent(modifierEvent)) {
        const cachedUrl = useIssueBoardStore
          .getState()
          .providers.find((p) => p.externalUrl)?.externalUrl;
        if (cachedUrl) {
          void openExternalUrl(cachedUrl);
          return;
        }
        if (activePluginWorkspaceCwd) {
          void issueClient
            .providers(activePluginWorkspaceCwd)
            .then((list) => {
              useIssueBoardStore.getState().setProviders(list);
              const url = list.find((p) => p.externalUrl)?.externalUrl;
              if (url) {
                void openExternalUrl(url);
              } else {
                setIssuesRequestNonce((n) => n + 1);
                setInspectorOpen(true);
              }
            })
            .catch(() => {
              setIssuesRequestNonce((n) => n + 1);
              setInspectorOpen(true);
            });
          return;
        }
      }
      if (options?.toggleIfActive && inspectorOpen && inspectorIssuesActive) {
        setInspectorOpen(false);
      } else {
        setIssuesRequestNonce((n) => n + 1);
        setInspectorOpen(true);
      }
    },
    [activePluginWorkspaceCwd, inspectorIssuesActive, inspectorOpen],
  );
  const handleTopbarPluginPageAction = useCallback(
    (
      pageId: string,
      modifierEvent?: ModifierKeyEventLike | null,
      options?: { readonly toggleIfActive?: boolean },
    ) => {
      if (isExternalOpenModifierEvent(modifierEvent)) {
        const cacheKey = pluginPageCacheKey(pageId, activePluginWorkspaceCwd);
        const cachedDoc =
          usePluginAppsStore.getState().documentsByPageId[cacheKey];
        const externalUrl = resolveProjectPluginPageExternalUrl({
          pageId,
          document: cachedDoc,
          boundSources: activeSessionSources,
          boundPrs: activeSessionPrs,
          workspaceCwd: activePluginWorkspaceCwd,
        });
        if (externalUrl) {
          void openExternalUrl(externalUrl);
          return;
        }
        void usePluginAppsStore
          .getState()
          .renderPage(pageId, {
            workspaceCwd: activePluginWorkspaceCwd,
            activeSessionId: activeSessionId ?? undefined,
          })
          .then((renderedDoc) => {
            const url = renderedDoc?.externalUrl?.trim();
            if (url) {
              void openExternalUrl(url);
            } else {
              toggleInspectorPluginPage(pageId, options);
            }
          });
        return;
      }
      toggleInspectorPluginPage(pageId, options);
    },
    [
      activePluginWorkspaceCwd,
      activeSessionId,
      activeSessionPrs,
      activeSessionSources,
      toggleInspectorPluginPage,
    ],
  );
  const threadTitle =
    activeSession?.metadata?.role === "secretary"
      ? t("secretary.title")
      : !isEmpty && rootThreadSessionId
        ? (sessionTitles[rootThreadSessionId] ??
          activeParentSession?.title ??
          activeSession?.title ??
          t("common.newThread"))
        : "";

  const isSecretarySession = activeSession?.metadata?.role === "secretary";
  const isArchivedSecretarySession = Boolean(
    isSecretarySession && activeSession?.archived,
  );
  const secretaryBoard = useSecretaryStore((s) => s.board);
  const secretaryWorkbenchOpen = useSecretaryStore((s) => s.workbenchOpen);
  const resumingSecretaryId = useSecretaryStore((s) => s.resumingSessionId);
  const syncSecretaryViewportOverlay = useSecretaryStore(
    (s) => s.syncViewportOverlay,
  );
  const toggleSecretaryWorkbench = useSecretaryStore((s) => s.toggleWorkbench);
  const setSecretaryWorkbenchOpen = useSecretaryStore(
    (s) => s.setWorkbenchOpen,
  );
  const openSecretarySession = useSecretaryStore((s) => s.openSecretarySession);
  const resumeSecretarySession = useSecretaryStore(
    (s) => s.resumeSecretarySession,
  );
  const secretaryEnabled = useSecretaryStore((s) => s.enabled);
  useLeaveSecretaryView(isSecretarySession);
  const rightPanelOpen = isSecretarySession
    ? secretaryEnabled === true && secretaryWorkbenchOpen
    : inspectorOpen;
  const hasSecretaryAttentionDot =
    isSecretarySession &&
    !rightPanelOpen &&
    secretaryBoard !== null &&
    secretaryAttentionCount(secretaryBoard) > 0;

  const activeRightPanelWidth = isSecretarySession
    ? secretaryWidth
    : inspectorWidth;

  const splitLayout = useMemo(
    () =>
      computeSplitLayout({
        viewportWidth,
        sidebarCollapsed,
        sidebarWidth,
        sidebarRatio,
        inspectorOpen: rightPanelOpen,
        inspectorWidth: activeRightPanelWidth,
      }),
    [
      viewportWidth,
      sidebarCollapsed,
      sidebarWidth,
      sidebarRatio,
      rightPanelOpen,
      activeRightPanelWidth,
    ],
  );

  const isDraggingSidebar = dragPreview !== null;
  const effectiveSidebarWidth = dragPreview
    ? dragPreview.width
    : splitLayout.renderedSidebarWidth;
  const willCollapseSidebar = dragPreview?.willCollapse ?? false;

  const handleOpenCommandPalette = useCallback(() => setPaletteOpen(true), []);
  const openShortcutsHelp = useCallback(() => setShortcutsOpen(true), []);
  // Touch devices have no hardware keyboard: no shortcuts cheatsheet entry.
  const coarsePointer = useIsCoarsePointer();
  const handleOpenShortcuts = coarsePointer ? undefined : openShortcutsHelp;
  const handleOpenSessionSwitcher = useCallback(() => setSessionSwitcherOpen(true), []);
  const handleOpenPromptHistory = useCallback(() => setPromptHistoryOpen(true), []);
  const handleClearInspectorFile = useCallback(() => setInspectorFile(null), []);
  const handleClearOpenFileReq = useCallback(() => setOpenFileReq(null), []);
  const handleClearOpenSkillReq = useCallback(() => setOpenSkillReq(null), []);
  const handleCloseInspector = useCallback(() => setInspectorOpen(false), []);
  const handleToggleInspector = useCallback(() => setInspectorOpen((v) => !v), []);
  const [noteEditing, setNoteEditing] = useState(false);
  useEffect(() => {
    setNoteEditing(false);
  }, [rootThreadSessionId]);
  const layoutMode = useLayoutMode();
  useEffect(() => {
    syncSecretaryViewportOverlay(
      layoutMode !== "wide" || splitLayout.inspectorOverlay,
    );
  }, [layoutMode, splitLayout.inspectorOverlay, syncSecretaryViewportOverlay]);
  // Composer and bottom sheets both sit on top of the soft keyboard.
  useVisualViewportInset(layoutMode === "compact" || coarsePointer);
  useAppShellSync();
  // When the foreground session's agent opens (or pauses) a browser tab, reveal the
  // right panel on the Browser tab so the user can watch live. Phones keep the badge only.
  const lastBrowserAutoNonceRef = useRef(browserAutoFocusNonce);
  useEffect(() => {
    if (browserAutoFocusNonce === lastBrowserAutoNonceRef.current) return;
    lastBrowserAutoNonceRef.current = browserAutoFocusNonce;
    if (layoutMode === "compact") return;
    const store = useBrowserStore.getState();
    // The panel is already on screen; the store picks the tab to show.
    if (store.inspectorVisible && store.tabs.some((bt) => bt.id === store.selectedTabId)) return;
    const foregroundTab = [
      ...store.tabs.filter((bt) => bt.id === store.selectedTabId),
      ...store.tabs.toReversed(),
    ].find(
      (bt) =>
        (bt.controlState === "agent" || bt.controlState === "paused_auth") &&
        (!bt.rootSessionId ||
          bt.rootSessionId === activeSessionId ||
          bt.ownerSessionId === activeSessionId),
    );
    if (foregroundTab) {
      store.requestOpenBrowserInspector(foregroundTab.id);
    }
  }, [browserAutoFocusNonce, layoutMode, activeSessionId]);


  const currentSecretaryId = secretaryBoard?.activeSecretarySessionId ?? null;
  const switchPendingFrom = useSecretaryStore((s) => s.switchPendingFrom);
  // The secretary finished and switched on its own: follow it if the user is still there.
  useEffect(() => {
    if (!switchPendingFrom || !currentSecretaryId) return;
    if (currentSecretaryId === switchPendingFrom) return;
    useSecretaryStore.getState().clearSwitchPending();
    toast.dismiss(SECRETARY_SWITCH_TOAST_ID);
    if (activeSessionId === switchPendingFrom) selectSession(currentSecretaryId);
  }, [activeSessionId, currentSecretaryId, selectSession, switchPendingFrom]);

  const notifySecretarySwitchPending = useCallback(
    (switchNow: () => void) => {
      toast.message(t("secretary.switchPending"), {
        id: SECRETARY_SWITCH_TOAST_ID,
        durationMs: 8000,
        action: { label: t("secretary.switchNow"), onClick: switchNow },
      });
    },
    [t],
  );

  const startSecretaryTopic = useCallback(
    (interrupt: boolean) => {
      void openSecretarySession({ createNew: true, interrupt })
        .then((sid) => {
          if (!sid) return;
          selectSession(sid);
          requestComposerFocus();
          if (useSecretaryStore.getState().switchPendingFrom) {
            notifySecretarySwitchPending(() => startSecretaryTopic(true));
          }
        })
        .catch((err: unknown) => {
          toast.error(formatUserError(err, t));
        });
    },
    [notifySecretarySwitchPending, openSecretarySession, selectSession, t],
  );
  const handleNewSecretarySession = useCallback(
    () => startSecretaryTopic(false),
    [startSecretaryTopic],
  );

  const handleSelectSecretaryHistory = useCallback(
    (item: SecretaryHistoryItem) => {
      const store = useSessionStore.getState();
      if (!store.sessionsById[item.id]) {
        store.upsertSessionSummary({
          id: item.id,
          runtimeId: store.runtimeId ?? "pi",
          cwd: item.cwd ?? activeSession?.cwd ?? "",
          status: "idle",
          permissionMode: "default",
          createdAt: item.createdAt,
          lastActiveAt: item.lastActiveAt,
          title: item.title,
          archived: item.archived,
          metadata: { role: "secretary" },
        });
      }
      selectSession(item.id);
    },
    [activeSession?.cwd, selectSession],
  );

  const handleBackToCurrentSecretary = useCallback(() => {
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
        toast.error(formatUserError(err, t));
      });
  }, [openSecretarySession, selectSession, t]);

  const handleResumeSecretaryHistory = useCallback(
    async (sessionId: string, interrupt = false) => {
      try {
        const resumed = await resumeSecretarySession(sessionId, { interrupt });
        const pendingFrom = useSecretaryStore.getState().switchPendingFrom;
        if (pendingFrom) {
          selectSession(pendingFrom);
          notifySecretarySwitchPending(
            () => void handleResumeSecretaryHistory(sessionId, true),
          );
          return;
        }
        const store = useSessionStore.getState();
        for (const s of store.sessions) {
          if (
            s.id !== sessionId &&
            !s.archived &&
            s.metadata?.role === "secretary"
          ) {
            store.upsertSessionSummary({ ...s, archived: true });
          }
        }
        if (resumed) {
          store.upsertSessionSummary(resumed);
          selectSession(resumed.id);
        } else {
          const existing = store.sessionsById[sessionId];
          if (existing) {
            store.upsertSessionSummary({ ...existing, archived: false });
          }
          selectSession(sessionId);
        }
        requestComposerFocus();
      } catch (err: unknown) {
        toast.error(formatUserError(err, t));
      }
    },
    [notifySecretarySwitchPending, resumeSecretarySession, selectSession, t],
  );

  const effectiveShowComposer =
    !isInitialConnecting &&
    !isArchivedSecretarySession &&
    (!isEmpty || (!isCoreOffline && (hasActiveProject || isSecretarySession)));

  const mainBody = (
    <>
      <OtherDecisionsBar sessionId={isEmpty ? null : activeSessionId} />
      <PluginBanners sessionId={rootThreadSessionId ?? null} />

      {!isEmpty && rootThreadSessionId && activeSessionId && (
        <SessionAgentTabs
          rootSessionId={rootThreadSessionId}
          activeSessionId={activeSessionId}
          onSelectSession={selectSession}
        />
      )}

      {!isEmpty &&
        !isSecretarySession &&
        rootThreadSessionId &&
        !isDraftSessionId(rootThreadSessionId) && (
          <SessionNoteBanner
            sessionId={rootThreadSessionId}
            editing={noteEditing}
            onEditingChange={setNoteEditing}
          />
        )}

      {isInitialConnecting ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center">
          {showInitialConnecting && (
            <div
              role="status"
              aria-live="polite"
              className="ui-fade-in flex items-center gap-2 text-[13px] text-[var(--fg-muted)]"
            >
              <StatusDot tone="running" size="sm" />
              <span>{t("home.connectingSubtitle")}</span>
            </div>
          )}
        </div>
      ) : isEmpty ? (
        <EmptyHome secretary={isSecretarySession} />
      ) : (
        <Suspense fallback={null}>
          <MessageStream />
        </Suspense>
      )}
      {isArchivedSecretarySession && !isInitialConnecting ? (
        <div className="mx-auto w-full max-w-[var(--thread-max-width)] shrink-0 px-4 pt-2 pb-[calc(14px+var(--safe-bottom))]">
          <div
            data-testid="secretary-archived-banner"
            className="ui-fade-in flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5 shadow-[var(--shadow-control)]"
          >
            <span className="min-w-0 flex-1 text-[12.5px] text-[var(--fg-muted)]">
              {t("secretary.archivedReadOnlyHint")}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                variant="ghost"
                size="sm"
                data-testid="secretary-back-current"
                onClick={handleBackToCurrentSecretary}
              >
                {t("secretary.backToCurrent")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid="secretary-resume-chat"
                disabled={resumingSecretaryId === activeSessionId}
                onClick={() => {
                  if (activeSessionId) {
                    void handleResumeSecretaryHistory(activeSessionId);
                  }
                }}
              >
                {t("secretary.resumeChat")}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        effectiveShowComposer && (
          <>
            <AutopilotSessionBanner />
            <Composer />
          </>
        )
      )}
    </>
  );

  const rightPanelContent = isSecretarySession ? (
    secretaryEnabled === true && <Suspense fallback={null}>
      <SecretaryWorkbenchPanel
        open={secretaryWorkbenchOpen}
        width={splitLayout.renderedInspectorWidth}
        maxWidth={splitLayout.effectiveInspectorMax}
        overlay={splitLayout.inspectorOverlay}
        onSelectDispatchedSession={(sid, targetCwd) => {
          const norm = pathKey(targetCwd);
          const matchedProj = projects.find(
            (p) => pathKey(p.path) === norm,
          );
          if (matchedProj) {
            useProjectsStore
              .getState()
              .setActiveProject(matchedProj.id);
          }
          useSessionStore.getState().setCwd(targetCwd);
          selectSession(sid);
        }}
        onNewSecretarySession={handleNewSecretarySession}
        onClose={() => setSecretaryWorkbenchOpen(false)}
      />
    </Suspense>
  ) : (
    (inspectorEverOpened || inspectorOpen) && (
      <Suspense fallback={null}>
        <InspectorPanel
          open={inspectorOpen}
          width={splitLayout.renderedInspectorWidth}
          maxWidth={splitLayout.effectiveInspectorMax}
          overlay={splitLayout.inspectorOverlay}
          expandTarget={splitLayout.inspectorExpandTarget}
          initialFilePath={inspectorFile}
          reviewRequestNonce={reviewRequestNonce}
          reviewRequestView={reviewRequestView}
          overviewRequestNonce={overviewRequestNonce}
          onClearInitialFile={handleClearInspectorFile}
          openFileRequest={openFileReq}
          onClearOpenFileRequest={handleClearOpenFileReq}
          openSkillRequest={openSkillReq}
          onClearOpenSkillRequest={handleClearOpenSkillReq}
          openPluginPageId={inspectorPluginPageId}
          pluginPageRequestNonce={pluginPageRequestNonce}
          onActivePluginPageChange={setActiveInspectorPluginPageId}
          issuesRequestNonce={issuesRequestNonce}
          onIssuesTabActiveChange={setInspectorIssuesActive}
          onClose={handleCloseInspector}
        />
      </Suspense>
    )
  );

  const rightPanelLabel = isSecretarySession
    ? t("secretary.workbenchTitle")
    : t("app.inspector");
  const toggleRightPanel = () => {
    if (isSecretarySession) {
      toggleSecretaryWorkbench();
    } else {
      setInspectorOpen((v) => !v);
    }
  };

  // wide: `docked` is returned verbatim (the existing in-flow panel); medium: right drawer;
  // compact: bottom sheet. The panels fill the AdaptivePanel container outside wide.
  const rightPanel = (
    <AdaptivePanel
      open={rightPanelOpen}
      onOpenChange={(open) => {
        if (open) return;
        if (isSecretarySession) {
          setSecretaryWorkbenchOpen(false);
        } else {
          setInspectorOpen(false);
        }
      }}
      ariaLabel={rightPanelLabel}
      docked={rightPanelContent}
    >
      {rightPanelContent}
    </AdaptivePanel>
  );

  // compact session page: read live through CompactPageContext by the pushed NavStack page.
  const compactPage: CompactPage | null =
    layoutMode === "compact"
      ? {
          title: threadTitle || t("common.newThread"),
          actions: (
            <>
              {isSecretarySession && secretaryEnabled && (
                <SecretaryHistoryControl
                  activeSessionId={activeSessionId}
                  isViewingArchived={isArchivedSecretarySession}
                  onSelectHistory={handleSelectSecretaryHistory}
                  onNewSecretarySession={handleNewSecretarySession}
                  compact
                />
              )}
              <IconButton
                label={rightPanelLabel}
                aria-pressed={rightPanelOpen}
                onClick={toggleRightPanel}
                className={
                  rightPanelOpen
                    ? "relative touch-target bg-[var(--selected)] text-[var(--fg)]"
                    : "relative touch-target"
                }
              >
                <PanelRight strokeWidth={1.5} />
                {(hasBrowserAttentionDot || hasSecretaryAttentionDot) && (
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-full ${hasSecretaryAttentionDot || browserAttentionPaused ? "bg-[var(--warning)]" : "bg-[var(--accent)]"}`}
                  />
                )}
              </IconButton>
              {!isSecretarySession && (
                <IconButton
                  label={t("common.newThread")}
                  onClick={() => void startNewSession()}
                  className="touch-target"
                >
                  <SquarePen strokeWidth={1.5} />
                </IconButton>
              )}
            </>
          ),
          menu: (
            <>
              {jumpReturnSession && (
                <DropdownMenuItem onSelect={() => void navigateBackSession()}>
                  <ArrowLeft className="size-3.5 shrink-0" strokeWidth={1.5} />
                  {t("app.backToPrevious")}
                </DropdownMenuItem>
              )}
              {activeSessionSources.map((src) => (
                <DropdownMenuItem
                  key={`${src.pageId}:${src.itemId}`}
                  onSelect={(e) =>
                    handleOpenBoundSource(src, extractMenuSelectModifierEvent(e))
                  }
                >
                  <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-[var(--fg-muted)]">
                    {src.label}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {src.title ?? src.label}
                  </span>
                </DropdownMenuItem>
              ))}
              {activeSessionPrs.map((pr) => (
                <DropdownMenuItem
                  key={pr.url}
                  onSelect={() => void openExternalUrl(pr.url)}
                >
                  <GitPullRequest className="size-3.5 shrink-0" strokeWidth={1.5} />
                  <span className="shrink-0 font-mono text-[11.5px] tabular-nums">
                    PR #{pr.number}
                  </span>
                </DropdownMenuItem>
              ))}
              {!isSecretarySession &&
                projectPluginPages.map((page) => (
                  <DropdownMenuItem
                    key={page.id}
                    onSelect={(e) =>
                      handleTopbarPluginPageAction(
                        page.id,
                        extractMenuSelectModifierEvent(e),
                      )
                    }
                  >
                    <PluginAppIcon name={page.icon} className="size-3.5" />
                    {page.title}
                  </DropdownMenuItem>
                ))}
              <DropdownMenuItem onSelect={handleOpenSessionSwitcher}>
                {t("sessionSwitcher.title")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={handleOpenCommandPalette}>
                <Search className="size-3.5 shrink-0" strokeWidth={1.5} />
                {t("palette.open")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={toggleHub}>
                {t("agentHub.title")}
              </DropdownMenuItem>
              {activeSessionId && (
                <DropdownMenuItem onSelect={handleArchiveActiveSession}>
                  {currentActiveSession?.archived
                    ? t("sidebar.unarchive")
                    : t("sidebar.archive")}
                </DropdownMenuItem>
              )}
              {handleOpenShortcuts && (
                <DropdownMenuItem onSelect={handleOpenShortcuts}>
                  {t("shortcutsModal.title")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => openSettings()}>
                {t("common.settings")}
              </DropdownMenuItem>
            </>
          ),
          body: (
            <main
              style={
                {
                  "--thread-max-width": `${THREAD_MAX_WIDTH}px`,
                } as React.CSSProperties
              }
              className="mira-main-pane relative flex min-h-0 min-w-0 flex-1 flex-col pr-[var(--safe-right)] pl-[var(--safe-left)]"
            >
              <AutopilotCockpitAura />
              {/* Same topbar quick controls as wide, in a scrollable strip; hidden when all render nothing. */}
              <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--border)] px-3 py-1.5 empty:hidden">
                {!isSecretarySession &&
                  rootThreadSessionId &&
                  !isDraftSessionId(rootThreadSessionId) && (
                    <>
                      <SessionNoteButton
                        sessionId={rootThreadSessionId}
                        editing={noteEditing}
                        onEditingChange={setNoteEditing}
                        hideWhenEmpty
                      />
                      <SessionStatusControl sessionId={rootThreadSessionId} />
                    </>
                  )}
                {activeSessionId && !isDraftSessionId(activeSessionId) && (
                  <StreamDetailToggle sessionId={activeSessionId} />
                )}
                {!isSecretarySession && activeOpenInTargetPath && (
                  <OpenInControl
                    targetPath={activeOpenInTargetPath}
                    isWorktree={Boolean(activeWorktreePath)}
                    worktreeBranch={activeWorktreeBranch}
                    variant="topbar"
                    testId="topbar-open-in"
                  />
                )}
                <Suspense fallback={null}>
                  <AutomationQuickControl hideWhenIdle />
                </Suspense>
                <HostingControl />
                <SessionReminderBadge />
                <PowerQuickControl hideWhenIdle />
                <TeamTopbarStatusButton />
                <TopbarOverflowMenu
                  isSecretarySession={isSecretarySession}
                  sessionId={
                    rootThreadSessionId && !isDraftSessionId(rootThreadSessionId)
                      ? rootThreadSessionId
                      : null
                  }
                  hasNote={Boolean(
                    activeParentSession?.note ?? activeSession?.note,
                  )}
                  onToggleNote={() => setNoteEditing((v) => !v)}
                  showIssuesEntry={false}
                  issuesActive={inspectorIssuesActive}
                  onIssuesAction={(e) => handleTopbarIssuesAction(e)}
                  pluginPages={projectPluginPages}
                  activePluginPageId={activeInspectorPluginPageId}
                  inspectorOpen={inspectorOpen}
                  onPluginPageAction={(pageId, e) =>
                    handleTopbarPluginPageAction(pageId, e)
                  }
                />
              </div>
              {mainBody}
            </main>
          ),
        }
      : null;

  return (
    <TooltipProvider delayDuration={400}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
        <div
          inert={settingsOpen || undefined}
          className={
            layoutMode === "medium"
              ? "relative flex min-h-0 flex-1 pt-[var(--safe-top)] pr-[var(--safe-right)] pl-[var(--safe-left)]"
              : "relative flex min-h-0 flex-1"
          }
        >
          {compactPage ? (
            <CompactPageContext.Provider value={compactPage}>
              <NavStack
                root={
                  <CompactNavRoot>
                    <Sidebar
                      width={effectiveSidebarWidth}
                      collapsed={false}
                      isDragging={false}
                      willCollapse={false}
                      onOpenCommandPalette={handleOpenCommandPalette}
                      onOpenShortcuts={handleOpenShortcuts}
                    />
                  </CompactNavRoot>
                }
              />
            </CompactPageContext.Provider>
          ) : (
          <>
          <Sidebar
            width={effectiveSidebarWidth}
            collapsed={sidebarCollapsed && !isDraggingSidebar}
            isDragging={isDraggingSidebar || isWindowResizing}
            willCollapse={willCollapseSidebar}
            onOpenCommandPalette={handleOpenCommandPalette}
            onOpenShortcuts={handleOpenShortcuts}
          />
          {!sidebarCollapsed ? (
            <SidebarResizer
              width={effectiveSidebarWidth}
              maxWidth={splitLayout.effectiveSidebarMax}
              onPreview={setDragPreview}
              onCommit={(w) => {
                setDragPreview(null);
                updateSettings({
                  sidebarWidth: w,
                  sidebarRatio: resolveSidebarRatio(w, viewportWidth),
                });
              }}
              onReset={() => {
                setDragPreview(null);
                updateSettings({
                  sidebarWidth: SIDEBAR_DEFAULT,
                  sidebarRatio: SIDEBAR_DEFAULT_RATIO,
                });
              }}
              onCollapse={() => {
                setDragPreview(null);
                updateSettings({ sidebarCollapsed: true });
              }}
              onCancel={() => setDragPreview(null)}
            />
          ) : (
            <SidebarEdgeExpander
              maxWidth={splitLayout.effectiveSidebarMax}
              onPreview={setDragPreview}
              onExpand={(w) => {
                setDragPreview(null);
                updateSettings(
                  w !== undefined
                    ? {
                        sidebarCollapsed: false,
                        sidebarWidth: w,
                        sidebarRatio: resolveSidebarRatio(w, viewportWidth),
                      }
                    : { sidebarCollapsed: false },
                );
              }}
              onCancel={() => setDragPreview(null)}
            />
          )}

          <main
            style={
              {
                "--thread-max-width": `${THREAD_MAX_WIDTH}px`,
              } as React.CSSProperties
            }
            className="mira-main-pane relative flex min-w-0 flex-1 flex-col"
          >
            <AutopilotCockpitAura />
            <header
              data-window-drag-region
              className={`flex h-11 shrink-0 items-center justify-between gap-3 px-4 transition-[padding] duration-[180ms] ease-[var(--ease)] select-none ${
                sidebarCollapsed ? "pl-[76px]" : "pl-5"
              }`}
            >
              <div data-window-drag-region className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
                {sidebarCollapsed && (
                  <>
                    <div className="relative inline-flex">
                      <IconButton
                        label={t("app.expandSidebar")}
                        shortcut={formatKeybindingDisplay(keybindings.toggleSidebar)}
                        onClick={() => updateSettings({ sidebarCollapsed: false })}
                      >
                        <PanelLeft strokeWidth={1.5} />
                      </IconButton>
                      {hasBackgroundWaiting && (
                        <StatusDot
                          tone="waiting"
                          variant="dot"
                          className="pointer-events-none absolute top-1 right-1"
                        />
                      )}
                    </div>
                    <IconButton
                      label={t("palette.open")}
                      shortcut={formatKeybindingDisplay(keybindings.commandPalette)}
                      onClick={() => setPaletteOpen(true)}
                    >
                      <Search strokeWidth={1.5} />
                    </IconButton>
                    <IconButton
                      label={t("common.newThread")}
                      shortcut={formatKeybindingDisplay(keybindings.newSession)}
                      onClick={() => void startNewSession()}
                    >
                      <SquarePen strokeWidth={1.5} />
                    </IconButton>
                    <UpdateIndicator placement="topbar" />
                  </>
                )}
                {jumpReturnSession && jumpReturnTitle && (
                  <Tooltip
                    content={t("app.backToSessionTooltip", {
                      title: jumpReturnTitle,
                    })}
                    shortcut={formatKeybindingDisplay("Mod+[")}
                    side="bottom"
                  >
                    <button
                      type="button"
                      data-testid="session-jump-back-button"
                      onClick={() => {
                        void navigateBackSession();
                      }}
                      className="ui-fade-in mr-0.5 inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[12px] font-medium text-[var(--fg-muted)] shadow-[var(--shadow-control)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] active:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                    >
                      <ArrowLeft
                        className="size-3.5 shrink-0"
                        strokeWidth={1.5}
                      />
                      <span>{t("app.backToPrevious")}</span>
                    </button>
                  </Tooltip>
                )}
                {threadTitle && (
                  <div
                    data-window-drag-region
                    className="flex min-w-0 items-center gap-1.5 overflow-hidden px-1 text-[13px] font-medium"
                  >
                    {canLocateActiveSession ? (
                      <Tooltip
                        content={t("sidebar.locateActiveThread")}
                        shortcut={
                          coarsePointer
                            ? undefined
                            : formatKeybindingDisplay(
                                keybindings.locateActiveSession,
                              )
                        }
                        side="bottom"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (activeSessionId) {
                              requestRevealSessionInSidebar(activeSessionId);
                            }
                          }}
                          className="group/crumb inline-flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-[7px] px-1.5 text-[13px] font-medium transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] active:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                        >
                          {activeProjectName && layoutMode === "wide" && (
                            <>
                              <span className="min-w-[48px] max-w-[160px] shrink truncate text-[var(--fg-subtle)] transition-colors duration-[120ms] group-hover/crumb:text-[var(--fg-muted)]">
                                {activeProjectName}
                              </span>
                              <span className="shrink-0 text-[var(--fg-subtle)] opacity-50">
                                /
                              </span>
                            </>
                          )}
                          <span className="min-w-0 truncate text-[var(--fg)]">
                            {threadTitle}
                          </span>
                        </button>
                      </Tooltip>
                    ) : (
                      <div
                        data-window-drag-region
                        className="inline-flex h-7 min-w-0 items-center gap-1.5 px-1.5 text-[13px] font-medium"
                      >
                        {!isSecretarySession && activeProjectName && layoutMode === "wide" && (
                          <>
                            <span
                              data-window-drag-region
                              className="min-w-[48px] max-w-[160px] shrink truncate text-[var(--fg-subtle)]"
                            >
                              {activeProjectName}
                            </span>
                            <span
                              data-window-drag-region
                              className="shrink-0 text-[var(--fg-subtle)] opacity-50"
                            >
                              /
                            </span>
                          </>
                        )}
                        <span
                          data-window-drag-region
                          className="min-w-0 truncate text-[var(--fg)]"
                        >
                          {threadTitle}
                        </span>
                      </div>
                    )}
                    {isSecretarySession && secretaryEnabled && (
                      <SecretaryHistoryControl
                        activeSessionId={activeSessionId}
                        isViewingArchived={isArchivedSecretarySession}
                        onSelectHistory={handleSelectSecretaryHistory}
                        onNewSecretarySession={handleNewSecretarySession}
                      />
                    )}
                    {activeSessionSource &&
                      (activeSessionSources.length === 1 ? (
                        <Tooltip
                          content={(() => {
                            const hasExternal = Boolean(
                              resolveSessionSourceExternalUrl(
                                activeSessionSource,
                              ),
                            );
                            const hint = hasExternal
                              ? t("markdown.links.openInMiraHint", { shortcut: modKeyLabel() })
                              : t("app.openBoundIssue");
                            return activeSessionSource.title
                              ? `${activeSessionSource.label} ${activeSessionSource.title} · ${hint}`
                              : hint;
                          })()}
                          side="bottom"
                        >
                          <button
                            type="button"
                            onClick={(e) =>
                              handleOpenBoundSource(activeSessionSource, e)
                            }
                            className="inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[var(--hover)] px-1.5 text-[11px] font-medium leading-none text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--selected)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                          >
                            <PluginAppIcon
                              name={
                                isGithubIssueSourceBinding(activeSessionSource)
                                  ? "github"
                                  : "circle-dot"
                              }
                              className="size-3 shrink-0"
                            />
                            <span className="tabular-nums">
                              {activeSessionSource.label}
                            </span>
                          </button>
                        </Tooltip>
                      ) : (
                        <DropdownMenu>
                          <Tooltip
                            content={t("app.openBoundIssues", {
                              count: activeSessionSources.length,
                            })}
                            side="bottom"
                          >
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                className="inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[var(--hover)] px-1.5 text-[11px] font-medium leading-none text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--selected)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                              >
                                <PluginAppIcon
                                  name={
                                    isGithubIssueSourceBinding(activeSessionSource)
                                      ? "github"
                                      : "circle-dot"
                                  }
                                  className="size-3 shrink-0"
                                />
                                <span className="tabular-nums">
                                  {activeSessionSource.label} +
                                  {activeSessionSources.length - 1}
                                </span>
                                <ChevronDown
                                  className="size-2.5 shrink-0 opacity-65"
                                  strokeWidth={1.75}
                                />
                              </button>
                            </DropdownMenuTrigger>
                          </Tooltip>
                          <DropdownMenuContent
                            align="start"
                            className="w-64 max-h-72 overflow-y-auto"
                          >
                            <DropdownMenuLabel>
                              {t("app.boundIssuesMenuLabel", {
                                count: activeSessionSources.length,
                              })}
                            </DropdownMenuLabel>
                            {activeSessionSources.map((src) => (
                              <DropdownMenuItem
                                key={`${src.pageId}:${src.itemId}`}
                                onSelect={(e) =>
                                  handleOpenBoundSource(
                                    src,
                                    extractMenuSelectModifierEvent(e),
                                  )
                                }
                              >
                                {src.workStatus === "done" ? (
                                  <Check
                                    className="size-3.5 shrink-0 text-[var(--success)]"
                                    strokeWidth={1.75}
                                  />
                                ) : (
                                  <PluginAppIcon
                                    name={
                                      isGithubIssueSourceBinding(src)
                                        ? "github"
                                        : "circle-dot"
                                    }
                                    className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                                  />
                                )}
                                <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-[var(--fg-muted)]">
                                  {src.label}
                                </span>
                                <span className="min-w-0 flex-1 truncate">
                                  {src.title ?? src.label}
                                </span>
                              </DropdownMenuItem>
                            ))}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ))}
                    {activeSessionPr &&
                      (activeSessionPrs.length === 1 ? (
                        <Tooltip
                          content={`${activeSessionPr.title ? `PR #${activeSessionPr.number} ${activeSessionPr.title}` : `PR #${activeSessionPr.number}`} · ${t("app.openBoundPr")}`}
                          side="bottom"
                        >
                          <button
                            type="button"
                            onClick={() => void openExternalUrl(activeSessionPr.url)}
                            className={
                              activeSessionPr.state === "merged"
                                ? "inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--tone-search)_11%,transparent)] px-1.5 text-[11px] font-medium leading-none text-[var(--tone-search)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--tone-search)_17%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                                : activeSessionPr.state === "open"
                                  ? "inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--success)_11%,transparent)] px-1.5 text-[11px] font-medium leading-none text-[var(--success)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--success)_17%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                                  : "inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[var(--hover)] px-1.5 text-[11px] font-medium leading-none text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--selected)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                            }
                          >
                            <GitPullRequest className="size-3 shrink-0" strokeWidth={1.5} />
                            <span className="tabular-nums">
                              PR #{activeSessionPr.number}
                            </span>
                          </button>
                        </Tooltip>
                      ) : (
                        <DropdownMenu>
                          <Tooltip
                            content={t("app.openBoundPrs", {
                              count: activeSessionPrs.length,
                            })}
                            side="bottom"
                          >
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                className={
                                  activeSessionPrs.every((p) => p.state === "merged")
                                    ? "inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--tone-search)_11%,transparent)] px-1.5 text-[11px] font-medium leading-none text-[var(--tone-search)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--tone-search)_17%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                                    : activeSessionPrs.some((p) => p.state === "open")
                                      ? "inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--success)_11%,transparent)] px-1.5 text-[11px] font-medium leading-none text-[var(--success)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--success)_17%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                                      : "inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[var(--hover)] px-1.5 text-[11px] font-medium leading-none text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--selected)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                                }
                              >
                                <GitPullRequest
                                  className="size-3 shrink-0"
                                  strokeWidth={1.5}
                                />
                                <span className="tabular-nums">
                                  PR #{activeSessionPr.number} +
                                  {activeSessionPrs.length - 1}
                                </span>
                                {(() => {
                                  const merged = activeSessionPrs.filter(
                                    (p) => p.state === "merged",
                                  ).length;
                                  return merged > 0 && merged < activeSessionPrs.length ? (
                                    <span className="inline-flex items-center gap-0.5 border-l border-current/25 pl-1 tabular-nums text-[var(--tone-search)]">
                                      <GitMerge className="size-2.5 shrink-0" strokeWidth={1.75} />
                                      {t("app.boundPrsMergedProgress", {
                                        merged,
                                        total: activeSessionPrs.length,
                                      })}
                                    </span>
                                  ) : null;
                                })()}
                                <ChevronDown
                                  className="size-2.5 shrink-0 opacity-65"
                                  strokeWidth={1.75}
                                />
                              </button>
                            </DropdownMenuTrigger>
                          </Tooltip>
                          <DropdownMenuContent
                            align="start"
                            className="w-80 max-h-72 overflow-y-auto"
                          >
                            <DropdownMenuLabel>
                              {t("app.boundPrsMenuLabel", {
                                count: activeSessionPrs.length,
                              })}
                            </DropdownMenuLabel>
                            {activeSessionPrs.map((pr) => (
                              <DropdownMenuItem
                                key={pr.url}
                                onSelect={() => void openExternalUrl(pr.url)}
                              >
                                {pr.state === "merged" ? (
                                  <GitMerge
                                    className="size-3.5 shrink-0 text-[var(--tone-search)]"
                                    strokeWidth={1.5}
                                  />
                                ) : pr.state === "open" ? (
                                  <GitPullRequest
                                    className="size-3.5 shrink-0 text-[var(--success)]"
                                    strokeWidth={1.5}
                                  />
                                ) : (
                                  <GitPullRequestClosed
                                    className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                                    strokeWidth={1.5}
                                  />
                                )}
                                <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-[var(--fg-muted)]">
                                  PR #{pr.number}
                                </span>
                                <span className="min-w-0 flex-1 truncate">
                                  {pr.title ??
                                    (pr.issueNumbers && pr.issueNumbers.length > 0
                                      ? pr.issueNumbers.map((n) => `#${n}`).join(", ")
                                      : `PR #${pr.number}`)}
                                </span>
                                <span
                                  className={
                                    pr.state === "merged"
                                      ? "inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--tone-search)_11%,transparent)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--tone-search)]"
                                      : pr.state === "open"
                                        ? "inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--success)_11%,transparent)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--success)]"
                                        : "inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--hover)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]"
                                  }
                                >
                                  {t(`app.prState.${pr.state}`)}
                                </span>
                              </DropdownMenuItem>
                            ))}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ))}
                    {activeSessionRuntimeBadge && layoutMode === "wide" && (
                      <Tooltip
                        content={
                          activeSessionRuntimeBadge.available
                            ? activeSessionRuntimeBadge.label
                            : (activeSessionRuntimeBadge.unavailableReason ??
                              t("settings.general.runtimeUnavailable"))
                        }
                        side="bottom"
                      >
                        <span
                          className={
                            activeSessionRuntimeBadge.available
                              ? "inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--hover)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]"
                              : "inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--warning)]"
                          }
                        >
                          {activeSessionRuntimeBadge.label}
                        </span>
                      </Tooltip>
                    )}
                    {!isEmpty &&
                      !isSecretarySession &&
                      rootThreadSessionId &&
                      !isDraftSessionId(rootThreadSessionId) && (
                        <SessionTeamModeBadge
                          sessionId={rootThreadSessionId}
                          cwdPath={
                            activeParentSession?.cwd ??
                            activeSession?.cwd ??
                            projects.find((p) => p.id === activeProjectId)?.path
                          }
                          sessionTeamMode={
                            activeParentSession?.teamMode ?? activeSession?.teamMode
                          }
                          sessionTeamModeSource={
                            activeParentSession?.teamModeSource ??
                            activeSession?.teamModeSource
                          }
                          sessionTeamModeState={
                            activeParentSession?.teamModeState ??
                            activeSession?.teamModeState
                          }
                        />
                      )}
                    {activeSession?.forkedFromTurn !== undefined && layoutMode === "wide" && (
                      <span className="shrink-0 rounded-[5px] bg-[var(--hover)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
                        {t("settings.runtime.forkedFromTurn", {
                          turn: activeSession.forkedFromTurn + 1,
                        })}
                      </span>
                    )}
                  </div>
                )}
              </div>

              <div
                className={`flex shrink-0 items-center ${layoutMode === "wide" ? "gap-1.5" : "gap-0.5"}`}
              >
                {!isSecretarySession &&
                  rootThreadSessionId &&
                  !isDraftSessionId(rootThreadSessionId) && (
                    <>
                      <SessionNoteButton
                        sessionId={rootThreadSessionId}
                        editing={noteEditing}
                        onEditingChange={setNoteEditing}
                        hideWhenEmpty
                      />
                      <SessionStatusControl sessionId={rootThreadSessionId} />
                    </>
                  )}
                {activeSessionId && !isDraftSessionId(activeSessionId) && (
                  <StreamDetailToggle sessionId={activeSessionId} />
                )}
                {!isSecretarySession && activeOpenInTargetPath && (
                  <OpenInControl
                    targetPath={activeOpenInTargetPath}
                    isWorktree={Boolean(activeWorktreePath)}
                    worktreeBranch={activeWorktreeBranch}
                    variant="topbar"
                    testId="topbar-open-in"
                  />
                )}
                {!isSecretarySession &&
                  layoutMode === "wide" &&
                  canListIssues && (
                    <IconButton
                      label={
                        issueProviders.some((p) => p.externalUrl)
                          ? `${t("issues.title")} · ${t("app.openExternalModifierHint", { shortcut: modKeyLabel() })}`
                          : t("issues.title")
                      }
                      shortcut={formatKeybindingDisplay(keybindings.openGithubIssues)}
                      aria-pressed={inspectorOpen && inspectorIssuesActive}
                      onClick={(e) =>
                        handleTopbarIssuesAction(e, { toggleIfActive: true })
                      }
                      className={
                        inspectorOpen && inspectorIssuesActive
                          ? "bg-[var(--selected)] text-[var(--fg)]"
                          : ""
                      }
                    >
                      <ListTodo className="size-4" strokeWidth={1.5} />
                    </IconButton>
                  )}
                <Suspense fallback={null}>
                  <AutomationQuickControl hideWhenIdle />
                </Suspense>
                <HostingControl />
                <SessionReminderBadge />
                <PowerQuickControl hideWhenIdle />
                <TeamTopbarStatusButton />
                <TopbarOverflowMenu
                  isSecretarySession={isSecretarySession}
                  sessionId={
                    rootThreadSessionId && !isDraftSessionId(rootThreadSessionId)
                      ? rootThreadSessionId
                      : null
                  }
                  hasNote={Boolean(
                    activeParentSession?.note ?? activeSession?.note,
                  )}
                  onToggleNote={() => setNoteEditing((v) => !v)}
                  showIssuesEntry={layoutMode !== "wide" && canListIssues}
                  issuesActive={inspectorIssuesActive}
                  onIssuesAction={(e) => handleTopbarIssuesAction(e)}
                  pluginPages={projectPluginPages}
                  activePluginPageId={activeInspectorPluginPageId}
                  inspectorOpen={inspectorOpen}
                  onPluginPageAction={(pageId, e) =>
                    handleTopbarPluginPageAction(pageId, e)
                  }
                />
                <IconButton
                  label={
                    isSecretarySession
                      ? t("secretary.workbenchTitle")
                      : t("app.inspector")
                  }
                  shortcut={
                    isSecretarySession
                      ? undefined
                      : formatKeybindingDisplay(keybindings.toggleInspector)
                  }
                  aria-pressed={rightPanelOpen}
                  onClick={() => {
                    if (isSecretarySession) {
                      toggleSecretaryWorkbench();
                    } else {
                      setInspectorOpen((v) => !v);
                    }
                  }}
                  className={
                    rightPanelOpen
                      ? "relative bg-[var(--selected)] text-[var(--fg)]"
                      : "relative"
                  }
                >
                  <PanelRight strokeWidth={1.5} />
                  {(hasBrowserAttentionDot || hasSecretaryAttentionDot) && (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute top-1 right-1 size-1.5 rounded-full ${hasSecretaryAttentionDot || browserAttentionPaused ? "bg-[var(--warning)]" : "bg-[var(--accent)]"}`}
                    />
                  )}
                </IconButton>
              </div>
            </header>

            {mainBody}
          </main>
          </>
          )}

          {rightPanel}
        </div>

        {dropOverlay.mounted && (
          <div
            aria-hidden
            data-closing={dropOverlay.closing ? "true" : undefined}
            className="ui-backdrop pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-6"
          >
            <div
              data-closing={dropOverlay.closing ? "true" : undefined}
              className="ui-pop ui-menu-surface flex flex-col items-center gap-2 rounded-[16px] border border-dashed border-[var(--border-strong)] px-7 py-5 text-center"
            >
              <span className="flex size-8 items-center justify-center rounded-[8px] border border-[var(--border)] bg-[var(--surface-raised)] text-[var(--fg-muted)] shadow-[var(--shadow-control)]">
                <FolderPlus className="size-4" strokeWidth={1.5} />
              </span>
              <span className="text-[13px] font-medium tracking-[-0.006em] text-[var(--fg)]">
                {hasActiveProject ? t("home.dropHintWithFiles") : t("home.dropHint")}
              </span>
            </div>
          </div>
        )}
        <Suspense fallback={null}>
          <ImageLightbox />
        </Suspense>
        {(agentHubEverOpened || agentHubOpen) && (
          <Suspense fallback={null}>
            <AgentHubDrawer />
          </Suspense>
        )}
        {(settingsEverOpened || settingsOpen) && (
          <Suspense fallback={null}>
            <SettingsModal />
          </Suspense>
        )}
        {(inboxEverOpened || inboxOpen) && (
          <Suspense fallback={null}>
            <InboxPanel />
          </Suspense>
        )}
        {(issueBoardEverOpened || issueBoardActive) && (
          <Suspense fallback={null}>
            <IssueBoardPanel
              cwd={activePluginWorkspaceCwd}
              onCollapseToInspector={() => {
                setIssuesRequestNonce((n) => n + 1);
                setInspectorOpen(true);
              }}
              onOpenSession={(sid) => selectSession(sid)}
            />
          </Suspense>
        )}
        {(activityLogEverOpened || activityLogOpen) && (
          <Suspense fallback={null}>
            <ActivityLogPanel />
          </Suspense>
        )}
        <Suspense fallback={null}>
          <CleanSessionsDialog />
        </Suspense>
        <Suspense fallback={null}>
          <PluginAppModal />
        </Suspense>
        {(archivedEverOpened || archivedModalOpen) && (
          <Suspense fallback={null}>
            <ArchivedThreadsModal />
          </Suspense>
        )}
        {(projectSettingsEverOpened || projectSettingsOpen) && (
          <Suspense fallback={null}>
            <ProjectSettingsModal />
          </Suspense>
        )}
        {(paletteEverOpened || paletteOpen) && (
          <Suspense fallback={null}>
            <CommandPalette
              open={paletteOpen}
              onOpenChange={setPaletteOpen}
              onToggleInspector={handleToggleInspector}
              onToggleIssues={handleToggleGithubIssues}
              onOpenShortcuts={handleOpenShortcuts}
              onOpenSessionSwitcher={handleOpenSessionSwitcher}
              onOpenPromptHistory={handleOpenPromptHistory}
              onArchiveActiveSession={handleArchiveActiveSession}
            />
          </Suspense>
        )}
        {(shortcutsEverOpened || shortcutsOpen) && (
          <Suspense fallback={null}>
            <ShortcutsCheatsheetModal
              open={shortcutsOpen}
              onClose={() => setShortcutsOpen(false)}
              onOpenCommandPalette={handleOpenCommandPalette}
              onOpenSessionSwitcher={handleOpenSessionSwitcher}
              onOpenPromptHistory={handleOpenPromptHistory}
              onToggleInspector={handleToggleInspector}
              onOpenGithubIssues={handleToggleGithubIssues}
              onArchiveActiveSession={handleArchiveActiveSession}
            />
          </Suspense>
        )}
        {(sessionSwitcherEverOpened || sessionSwitcherOpen) && (
          <Suspense fallback={null}>
            <SessionSwitcher
              open={sessionSwitcherOpen}
              onOpenChange={setSessionSwitcherOpen}
            />
          </Suspense>
        )}
        {(promptHistoryEverOpened || promptHistoryOpen) && (
          <Suspense fallback={null}>
            <PromptHistoryModal
              open={promptHistoryOpen}
              onOpenChange={setPromptHistoryOpen}
            />
          </Suspense>
        )}
        <HoldToQuitOverlay />
        <UpdateRestartOverlay />
        <TraySyncBridge />
        <PerfHud />
        <AppToaster />
        <PathPromptDialog />
        <HostingStartDialog />
        <ConfirmDialog
          open={Boolean(pendingShortcutArchive)}
          title={
            pendingShortcutArchive?.delivery
              ? t("delivery.archiveUndeliveredTitle")
              : t("sidebar.confirmArchiveRunningTitle")
          }
          description={
            pendingShortcutArchive?.delivery
              ? t("delivery.archiveUndeliveredDesc", {
                  title: pendingShortcutArchive.title,
                })
              : t("sidebar.confirmArchiveRunningDesc", {
                  title: pendingShortcutArchive?.title ?? "",
                })
          }
          confirmLabel={
            pendingShortcutArchive?.delivery
              ? t("delivery.archiveAnyway")
              : t("sidebar.confirmArchiveRunningAction")
          }
          cancelLabel={t("common.cancel")}
          busy={shortcutArchiveBusy}
          onConfirm={() => {
            if (!pendingShortcutArchive || shortcutArchiveBusy) return;
            const pending = pendingShortcutArchive;
            setShortcutArchiveBusy(true);
            void useSessionStore
              .getState()
              .archiveSession(pending.sessionId, {
                force: Boolean(pending.delivery),
              })
              .then((res) => {
                if (res?.undelivered) {
                  setPendingShortcutArchive({
                    ...pending,
                    delivery: res.undelivered,
                  });
                } else {
                  setPendingShortcutArchive(null);
                }
              })
              .finally(() => setShortcutArchiveBusy(false));
          }}
          onCancel={() => {
            if (!shortcutArchiveBusy) setPendingShortcutArchive(null);
          }}
        >
          {pendingShortcutArchive && (() => {
            const note =
              useSessionStore.getState().sessionsById[
                pendingShortcutArchive.sessionId
              ]?.note;
            if (!note) return null;
            return (
              <div className="mt-3 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[12px]">
                <div className="mb-1 text-[11px] font-medium text-[var(--fg-muted)]">
                  {t("sessionNote.cleanupNoteLabel")}
                </div>
                <p className="whitespace-pre-wrap break-words text-[var(--fg)]">
                  {note.text}
                </p>
              </div>
            );
          })()}
          {pendingShortcutArchive?.delivery && (
            <div className="mt-3 space-y-2 border-t border-[var(--border)] pt-3">
              <ul className="space-y-1 text-[12px] text-[var(--fg-muted)]">
                {deliveryReasons(t, pendingShortcutArchive.delivery).map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              <button
                type="button"
                onClick={() => {
                  const id = pendingShortcutArchive.sessionId;
                  setPendingShortcutArchive(null);
                  void continueSessionDelivery(id).catch((err: unknown) =>
                    toast.error(
                      formatUserError(err, t),
                    ),
                  );
                }}
                className="inline-flex h-7 cursor-pointer items-center rounded-[7px] bg-[var(--selected)] px-2.5 text-[12px] font-medium text-[var(--fg)] transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
              >
                {t("delivery.continueAction")}
              </button>
            </div>
          )}
        </ConfirmDialog>
      </div>
    </TooltipProvider>
  );
}

interface CompactPage {
  readonly title: React.ReactNode;
  readonly actions: React.ReactNode;
  readonly menu: React.ReactNode;
  readonly body: React.ReactNode;
}

/** Live content of the compact session page; the NavStack entry re-renders from it. */
const CompactPageContext = createContext<CompactPage | null>(null);

function CompactSessionPage() {
  const page = useContext(CompactPageContext);
  if (!page) return null;
  return (
    <>
      <NavBar title={page.title} back actions={page.actions} menu={page.menu} />
      {page.body}
    </>
  );
}

const renderCompactSessionPage = () => <CompactSessionPage />;

/**
 * Isolated leaf bridge for native system tray sync so power/unattended/agent-count
 * updates do not trigger re-renders of the entire App root tree.
 */
const TraySyncBridge = memo(function TraySyncBridge() {
  const { t, i18n } = useTranslation();
  const sessions = useSessionStore((s) => s.sessions);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const approvalsBySession = useSessionStore((s) => s.approvalsBySession);
  const powerSnapshot = usePowerStore((s) => s.snapshot);
  const unattendedGlobalOn = useUnattendedStore((s) => s.status.globalOn);
  const agentSummary = useAgentSummary();
  const attentionAgentsCount = useAgentHubStore((s) => s.attentionAgentsCount);

  useEffect(() => {
    const timer = setTimeout(() => {
      const payload = buildTraySyncPayload({
        sessions,
        sessionTitles,
        approvalsBySession,
        power: powerSnapshot,
        unattendedOn: unattendedGlobalOn,
        agentSummary,
        attentionAgents: attentionAgentsCount,
        t,
      });
      void syncTrayMenuToShell(payload);
    }, 300);
    return () => clearTimeout(timer);
  }, [
    sessions,
    sessionTitles,
    approvalsBySession,
    powerSnapshot,
    unattendedGlobalOn,
    agentSummary,
    attentionAgentsCount,
    t,
    i18n.language,
  ]);

  return null;
});

/**
 * Compact root page (the Sidebar). The Sidebar keeps calling the plain session-store
 * actions; this pushes the session page whenever the conversation should become visible:
 * the active session changes (sidebar, palette, notification, hydration restore), a
 * composer focus request fires (new thread / project entry, even when already on a
 * draft), or the already-active row is tapped again.
 */
function CompactNavRoot({ children }: { readonly children: React.ReactNode }) {
  const { push } = useNavStack();
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const seenRef = useRef<string | null>(null);

  useEffect(() => {
    if (activeSessionId === seenRef.current) return;
    seenRef.current = activeSessionId;
    push("session", renderCompactSessionPage);
  }, [activeSessionId, push]);

  useEffect(
    () => onComposerFocusRequest(() => push("session", renderCompactSessionPage)),
    [push],
  );

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onClick={(event) => {
        const target = event.target as Element;
        const row = target.closest<HTMLElement>("[data-sidebar-session-id]");
        if (!row || target.closest("[data-swipe-actions],[data-no-session-drag],input,textarea")) return;
        if (row.dataset.sidebarSessionId === useSessionStore.getState().activeSessionId) {
          push("session", renderCompactSessionPage);
        }
      }}
    >
      {children}
    </div>
  );
}
