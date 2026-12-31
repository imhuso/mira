import { copyText } from "../lib/clipboard.ts";
import type { CommandMetadata } from "@mira/ui-api";
import { Command } from "cmdk";
import {
  Activity,
  Archive,
  ArchiveRestore,
  BookOpen,
  CalendarClock,
  Check,
  Copy,
  Folder,
  FolderDown,
  FolderOpen,
  History,
  Info,
  Keyboard,
  Layers,
  Link2,
  ListTodo,
  ListCollapse,
  ListFilter,
  LocateFixed,
  MessageSquare,
  Moon,
  Palette,
  PanelLeft,
  PanelRight,
  Pin,
  Plus,
  Puzzle,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  Sun,
  Terminal,
  Type,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DESKTOP_UI_FONT_PRESETS } from "../lib/fonts.ts";
import { cn } from "../lib/cn.ts";
import { isRemoteShell } from "../lib/core-client.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import { useIsCoarsePointer, useLayoutMode } from "../lib/layout-mode.ts";
import {
  openProjectFolder,
  startNewSession,
  startThreadInProject,
} from "../lib/project-actions.ts";
import {
  canRevealSessionInSidebar,
  requestRevealSessionInSidebar,
} from "../lib/sidebar-reveal.ts";
import {
  findRootParentSession,
  formatShortSessionId,
  matchesSessionIdQuery,
} from "../lib/session-id-search.ts";
import {
  buildPaletteThreads,
  getSessionAgentName,
  resolveParentSessionTitle,
} from "../lib/session-switcher-search.ts";
import { useThemeChoices } from "./skin/use-theme-choices.ts";
import { Dialog } from "./ui/dialog.tsx";
import { openHostingFlow, useAllowedHostingModes } from "./hosting/entry/hosting-entry-store.ts";
import {
  isAgentActiveStatus,
  useAgentHubStore,
} from "../store/agent-hub-store.ts";
import {
  dispatchDeepLinkUri,
  isDeepLinkLikeInput,
} from "../lib/app-navigator.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { withdrawPermissionUndo } from "../store/permission-switch-store.ts";
import { useOpenInStore } from "../store/open-in-store.ts";
import { usePerfStore } from "../store/perf-store.ts";
import {
  toggleSessionDetailed,
  useSessionDetailed,
} from "../store/stream-detail-store.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import {
  pathKey,
  useProjectsStore,
} from "../store/projects-store.ts";
import { useProjectSettingsStore } from "../store/project-settings-store.ts";
import {
  getCoreClient,
  isDraftSessionId,
  useSessionStore,
} from "../store/session-store.ts";
import {
  resolveEffectiveTheme,
  useSettingsStore,
} from "../store/settings-store.ts";
import { toast } from "../store/toast-store.ts";
import { useCleanSessionsStore } from "../store/clean-sessions-store.ts";
import {
  PERMISSION_MODES,
  PERMISSION_MODE_CHANGED_EVENT,
  type PermissionMode,
} from "./PermissionPicker.tsx";
import { PluginAppIcon } from "./PluginPageView.tsx";
import { PERF_TOGGLE_SHORTCUT } from "./perf/PerfDetailPopover.tsx";
import {
  getOpenInTargetLabel,
  OpenInAppIcon,
} from "./open-in/OpenInAppIcon.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Kbd } from "./ui/tooltip.tsx";
import { formatUserError } from "../lib/humanize-error.ts";

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onToggleInspector: () => void;
  readonly onToggleIssues?: () => void;
  readonly onOpenShortcuts?: () => void;
  readonly onOpenSessionSwitcher?: () => void;
  readonly onOpenPromptHistory?: () => void;
  readonly onArchiveActiveSession?: () => void;
}

const ITEM_CLASS =
  "flex h-8 cursor-pointer items-center justify-between gap-3 rounded-[7.5px] px-2.5 text-[12.5px] tracking-[-0.005em] text-[var(--fg)] transition-colors duration-[100ms] select-none data-[selected=true]:bg-[var(--selected)] [&_svg]:size-[15px] [&_svg]:shrink-0";

const GROUP_HEADING_CLASS =
  "[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[10.5px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-[0.01em] [&_[cmdk-group-heading]]:text-[var(--fg-subtle)]";

const EMPTY_SESSIONS_LIST: ReturnType<
  typeof useSessionStore.getState
>["sessions"] = [];
const EMPTY_STRING_MAP: Readonly<Record<string, string>> = {};
const EMPTY_BOOL_MAP: Readonly<Record<string, boolean>> = {};
const EMPTY_APPROVALS_MAP: ReturnType<
  typeof useSessionStore.getState
>["approvalsBySession"] = {};


function toCliSyntax(cmd: CommandMetadata): string {
  return `mira ${cmd.domain} ${cmd.action.replace(/\./g, " ")}`;
}
export function CommandPalette({
  open,
  onOpenChange,
  onToggleInspector,
  onToggleIssues,
  onOpenShortcuts,
  onOpenSessionSwitcher,
  onOpenPromptHistory,
  onArchiveActiveSession,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  // Compact: Dialog renders a full-screen sheet; the list fills it and rows grow to 44px.
  const compact = useLayoutMode() === "compact";
  const coarsePointer = useIsCoarsePointer();
  const inputRef = useRef<HTMLInputElement>(null);
  const copyModifierRef = useRef(false);
  const [search, setSearch] = useState("");
  const [coreCommands, setCoreCommands] = useState<readonly CommandMetadata[]>(
    [],
  );
  // The command stays set after closing so the dialog keeps its content while it fades out.
  const [confirmCommand, setConfirmCommand] = useState<CommandMetadata | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const closeConfirm = useCallback(() => setConfirmOpen(false), []);

  const connectionState = useSessionStore((s) => s.connectionState);
  const sessions = useSessionStore((s) => (open ? s.sessions : EMPTY_SESSIONS_LIST));
  const sessionTitles = useSessionStore((s) => (open ? s.sessionTitles : EMPTY_STRING_MAP));
  const hasMessagesBySession = useSessionStore((s) =>
    open ? s.hasMessagesBySession : EMPTY_BOOL_MAP,
  );
  const approvalsBySession = useSessionStore((s) =>
    open ? s.approvalsBySession : EMPTY_APPROVALS_MAP,
  );
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const selectSession = useSessionStore((s) => s.selectSession);
  const togglePinSession = useSessionStore((s) => s.togglePinSession);
  const unarchiveSession = useSessionStore((s) => s.unarchiveSession);
  const abortSession = useSessionStore((s) => s.abortSession);
  const setCwd = useSessionStore((s) => s.setCwd);
  const setPendingPermissionMode = useSessionStore(
    (s) => s.setPendingPermissionMode,
  );

  const projects = useProjectsStore((s) => s.projects);
  const pluginPages = usePluginAppsStore((s) => s.pages);
  const openPluginPage = usePluginAppsStore((s) => s.openPage);
  const toggleHub = useAgentHubStore((s) => s.toggleHub);
  const activeSessionAgentCount = useAgentHubStore((s) => {
    if (!open || !activeSessionId) return 0;
    const cur = useSessionStore.getState().sessionsById[activeSessionId];
    const rootSess = cur ? findRootParentSession(cur, sessions) : undefined;
    const targetId = rootSess?.id ?? activeSessionId;
    const list = s.agentsByParent[targetId];
    if (!list) return 0;
    return list.filter((item) => isAgentActiveStatus(item.status)).length;
  });
  const keybindings = useKeybindingsStore((s) => s.bindings);
  const perfEnabled = usePerfStore((s) => s.config.enabled);
  const togglePerf = usePerfStore((s) => s.togglePerf);
  const openInTargets = useOpenInStore((s) => s.targets);
  const openInDefaultAppId = useOpenInStore((s) => s.defaultAppId);
  const openInPath = useOpenInStore((s) => s.openPath);
  const activeProjectId = useProjectsStore((s) => s.activeProjectId);
  const setActiveProject = useProjectsStore((s) => s.setActiveProject);

  const theme = useSettingsStore((s) => s.theme);
  const colorTheme = useSettingsStore((s) => s.colorTheme);
  const themeChoices = useThemeChoices();
  const fontFamily = useSettingsStore((s) => s.fontFamily);
  const sidebarCollapsed = useSettingsStore((s) => s.sidebarCollapsed);
  const streamDetailed = useSessionDetailed(activeSessionId ?? "");
  const streamDetailBinding = useKeybindingsStore((s) => s.bindings.toggleStreamDetail);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const openArchivedModal = useSettingsStore((s) => s.openArchivedModal);
  const openProjectSettings = useProjectSettingsStore(
    (s) => s.openProjectSettings,
  );
  const updateSettings = useSettingsStore((s) => s.updateSettings);

  useEffect(() => {
    if (!open) {
      setSearch("");
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    if (connectionState === "connected") {
      void getCoreClient()
        .query<undefined, CommandMetadata[]>({ name: "commands.list" })
        .then((list) => {
          if (Array.isArray(list)) {
            setCoreCommands(list);
          }
        })
        .catch(() => {});
    }
    return () => cancelAnimationFrame(frame);
  }, [open, connectionState]);

  const trimmedSearch = search.trim();

  const recentThreads = useMemo(() => {
    if (!open) return [];
    return buildPaletteThreads({
      query: trimmedSearch,
      archived: false,
      sessions,
      sessionTitles,
      hasMessagesBySession,
      emptyLimit: 8,
    });
  }, [open, trimmedSearch, sessions, sessionTitles, hasMessagesBySession]);

  const archivedThreads = useMemo(() => {
    if (!open) return [];
    return buildPaletteThreads({
      query: trimmedSearch,
      archived: true,
      sessions,
      sessionTitles,
      hasMessagesBySession,
    });
  }, [open, trimmedSearch, sessions, sessionTitles, hasMessagesBySession]);

  const canLocateActiveSession = useMemo(() => {
    if (!open) return false;
    const waitingSessionIds = new Set<string>();
    for (const [sid, list] of Object.entries(approvalsBySession)) {
      if (list.some((a) => a.status === "pending")) {
        waitingSessionIds.add(sid);
      }
    }
    return canRevealSessionInSidebar({
      targetSessionId: activeSessionId,
      sessions,
      projects,
      sessionTitles,
      hasMessagesBySession,
      waitingSessionIds,
    });
  }, [
    open,
    approvalsBySession,
    activeSessionId,
    sessions,
    projects,
    sessionTitles,
    hasMessagesBySession,
  ]);

  const hosting = useAllowedHostingModes();

  const closeAndRun = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };

  const applyPermissionMode = (mode: PermissionMode) => {
    // This choice is newer than the one an open Undo would revert.
    withdrawPermissionUndo();
    const showPermissionError = (err: unknown) =>
      toast.error(formatUserError(err, t), { title: t("permissions.switchFailed") });
    if (activeSessionId && !isDraftSessionId(activeSessionId)) {
      void getCoreClient()
        .dispatch({
          name: "session.setPermissionMode",
          payload: { sessionId: activeSessionId, mode },
        })
        .catch(showPermissionError);
      return;
    }
    setPendingPermissionMode(mode);
    window.dispatchEvent(
      new CustomEvent(PERMISSION_MODE_CHANGED_EVENT, { detail: mode }),
    );
    if (connectionState === "connected") {
      void getCoreClient()
        .dispatch({
          name: "config.set",
          payload: { key: "permissionMode", value: mode },
        })
        .catch(showPermissionError);
    }
  };

  const copyCli = (cliSyntax: string) => {
    void copyText(cliSyntax);
    toast.message(t("palette.copiedCli", { cmd: cliSyntax }));
  };

  const executeCoreCommand = (cmd: CommandMetadata) => {
    const call =
      cmd.kind === "query"
        ? getCoreClient().query({ name: cmd.id })
        : getCoreClient().dispatch({ name: cmd.id, payload: {} });
    void call
      .then(() => {
        toast.success(t("palette.commandExecuted", { cmd: cmd.id }));
      })
      .catch((err: unknown) => {
        toast.error(
          t("palette.commandFailed", { cmd: cmd.id, error: formatUserError(err, t) }),
        );
      });
  };

  return (
    <>
    <Dialog
      open={open}
      onClose={() => onOpenChange(false)}
      ariaLabel={t("palette.title")}
      align="top"
      surface="menu"
      size="auto"
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        inputRef.current?.focus();
      }}
      className="w-[min(540px,calc(100vw-24px))]"
    >
        <Command
          label={t("palette.title")}
          shouldFilter
          className={compact ? "flex min-h-0 flex-1 flex-col" : undefined}
          onKeyDown={(e) => {
            copyModifierRef.current = e.altKey || e.metaKey || e.ctrlKey;
            if (e.nativeEvent.isComposing || e.keyCode === 229) {
              e.stopPropagation();
            }
          }}
        >
          <div className="flex h-11 items-center gap-2.5 border-b border-[var(--border)] pr-2.5 pl-3.5 transition-colors duration-[120ms] focus-within:border-[var(--border-strong)] [&:focus-within>svg:first-child]:text-[var(--fg-muted)]">
            <Search
              className="size-4 shrink-0 text-[var(--fg-subtle)] transition-colors duration-[120ms]"
              strokeWidth={1.5}
            />
            <Command.Input
              ref={inputRef}
              value={search}
              onValueChange={setSearch}
              placeholder={t("palette.placeholder")}
              className="h-full min-w-0 flex-1 bg-transparent text-[13.5px] tracking-[-0.005em] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
            />
            {search && (
              <IconButton
                small
                className="touch-target"
                label={t("models.clearSearch")}
                onClick={() => {
                  setSearch("");
                  inputRef.current?.focus();
                }}
              >
                <X className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            )}
          </div>

          <Command.List
            className={cn(
              "overflow-y-auto p-1.5",
              compact
                ? "min-h-0 flex-1 overscroll-contain [&_[cmdk-item]]:h-11 [&_[cmdk-item]]:text-[14px]"
                : "h-[364px]",
            )}
          >
            <Command.Empty className="py-12 text-center text-[12.5px] text-[var(--fg-subtle)]">
              {t("palette.empty")}
            </Command.Empty>

            {isDeepLinkLikeInput(search) && (
              <Command.Group
                heading={t("palette.groups.actions")}
                className={GROUP_HEADING_CLASS}
              >
                <Command.Item
                  value={search}
                  onSelect={() => {
                    const raw = search.trim();
                    closeAndRun(() => {
                      void dispatchDeepLinkUri(raw, "ui");
                    });
                  }}
                  className={ITEM_CLASS}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Link2 className="text-[var(--fg-muted)]" strokeWidth={1.5} />
                    <span className="truncate">
                      {t("palette.actions.openDeepLink")}
                    </span>
                    <span className="truncate font-mono text-[11.5px] text-[var(--fg-subtle)]">
                      {search.trim()}
                    </span>
                  </div>
                </Command.Item>
              </Command.Group>
            )}

            {pluginPages.length > 0 && (
              <Command.Group
                heading={t("pluginApps.sidebarHeading")}
                className={GROUP_HEADING_CLASS}
              >
                {pluginPages.map((page) => (
                    <Command.Item
                      key={page.id}
                      value={`${page.title} ${page.description ?? ""} ${page.id}`}
                      onSelect={() => closeAndRun(() => openPluginPage(page.id))}
                      className={ITEM_CLASS}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <PluginAppIcon
                          name={page.icon}
                          className="size-4 shrink-0 text-[var(--fg-muted)]"
                        />
                        <span className="truncate">{page.title}</span>
                      </span>
                      {page.badge && (
                        <span className="text-[11px] text-[var(--fg-subtle)] tabular-nums">
                          {page.badge}
                        </span>
                      )}
                    </Command.Item>
                ))}
              </Command.Group>
            )}

            <Command.Group
              heading={t("palette.groups.actions")}
              className={GROUP_HEADING_CLASS}
            >
              <Command.Item
                value="new thread session 新建会话"
                onSelect={() =>
                  closeAndRun(() => {
                    void startNewSession();
                  })
                }
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Plus className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("palette.actions.newThread")}</span>
                </span>
                <Kbd>{formatKeybindingDisplay(keybindings.newSession)}</Kbd>
              </Command.Item>

              <Command.Item
                value="open folder project 打开文件夹 添加项目"
                onSelect={() => closeAndRun(() => void openProjectFolder())}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <FolderOpen
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.openFolder")}</span>
                </span>
                <Kbd>{formatKeybindingDisplay(keybindings.openFolder)}</Kbd>
              </Command.Item>

              {(hosting.standard || hosting.full) && (
                <Command.Item
                  value="hosting unattended autopilot 托管 无人值守 自动驾驶"
                  onSelect={() => closeAndRun(openHostingFlow)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <Moon className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                    <span>{t("hosting.entry.menuStart")}</span>
                  </span>
                </Command.Item>
              )}

              {onOpenSessionSwitcher && (
                <Command.Item
                  value="switch session thread 快速切换 会话 搜索会话"
                  onSelect={() => closeAndRun(onOpenSessionSwitcher)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <ListFilter
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("settings.shortcuts.actions.sessionSwitcher.label")}</span>
                  </span>
                  <Kbd>{formatKeybindingDisplay(keybindings.sessionSwitcher)}</Kbd>
                </Command.Item>
              )}

              {onOpenPromptHistory && (
                <Command.Item
                  value="prompt history search 搜索 历史 输入记录"
                  onSelect={() => closeAndRun(onOpenPromptHistory)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <History
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("settings.shortcuts.actions.historySearch.label")}</span>
                  </span>
                  <Kbd>{formatKeybindingDisplay(keybindings.historySearch)}</Kbd>
                </Command.Item>
              )}

              <Command.Item
                value="switch model picker 切换模型 选择模型"
                onSelect={() =>
                  closeAndRun(() => {
                    window.dispatchEvent(new CustomEvent("mira:open-model-picker"));
                  })
                }
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Layers
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("settings.shortcuts.actions.modelPicker.label")}</span>
                </span>
                <Kbd>{formatKeybindingDisplay(keybindings.modelPicker)}</Kbd>
              </Command.Item>

              <Command.Item
                value="agent hub team agents 智能体 团队 抽屉"
                onSelect={() => closeAndRun(toggleHub)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Users
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("settings.shortcuts.actions.agentHub.label")}</span>
                </span>
                <Kbd>{formatKeybindingDisplay(keybindings.agentHub)}</Kbd>
              </Command.Item>

              {activeSessionId && (
                <Command.Item
                  value="toggle team mode 团队模式 切换 多代理协作"
                  onSelect={() =>
                    closeAndRun(() => {
                      const hub = useAgentHubStore.getState();
                      const currentMode =
                        hub.teamModeBySession[activeSessionId]?.mode ?? "off";
                      void hub.setTeamMode(
                        activeSessionId,
                        currentMode === "on" ? "off" : "on",
                      );
                    })
                  }
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <Users
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("teamMode.toggle")}</span>
                  </span>
                </Command.Item>
              )}

              {onToggleIssues && (
                <Command.Item
                  value={`${t("issues.title")} issues github 需求`}
                  onSelect={() => closeAndRun(onToggleIssues)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <ListTodo
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("issues.title")}</span>
                  </span>
                  {keybindings.openGithubIssues && (
                    <Kbd>{formatKeybindingDisplay(keybindings.openGithubIssues)}</Kbd>
                  )}
                </Command.Item>
              )}

              <Command.Item
                value="review diff changes inspector 审阅 改动 右侧面板"
                onSelect={() => closeAndRun(onToggleInspector)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <PanelRight
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.toggleInspector")}</span>
                </span>
                <Kbd>{formatKeybindingDisplay(keybindings.toggleInspector)}</Kbd>
              </Command.Item>

              {(() => {
                const activeSess = activeSessionId
                  ? sessions.find((s) => s.id === activeSessionId)
                  : undefined;
                const parentSess = activeSess?.parentSessionId
                  ? sessions.find((s) => s.id === activeSess.parentSessionId)
                  : undefined;
                const wtPath =
                  activeSess?.worktree?.path ?? parentSess?.worktree?.path;
                const targetDir =
                  wtPath ??
                  activeSess?.cwd ??
                  parentSess?.cwd ??
                  projects.find((p) => p.id === activeProjectId)?.path;
                if (
                  isRemoteShell() ||
                  !targetDir ||
                  openInTargets.length === 0
                ) {
                  return null;
                }
                return openInTargets.map((target) => {
                  const appLabel = getOpenInTargetLabel(target, t);
                  const isDefault = target.id === openInDefaultAppId;
                  return (
                    <Command.Item
                      key={`open-in-${target.id}`}
                      value={`open in ${target.id} ${target.label} ${appLabel} ${wtPath ? "worktree 工作树" : "workspace project 项目"} 打开 终端 访达 编辑器`}
                      onSelect={() =>
                        closeAndRun(() => {
                          void openInPath(targetDir, {
                            appId: target.id,
                            setDefault: true,
                          });
                        })
                      }
                      className={ITEM_CLASS}
                    >
                      <span className="flex items-center gap-2.5">
                        <OpenInAppIcon
                          appId={target.id}
                          category={target.category}
                          className="size-4 text-[var(--fg-muted)]"
                        />
                        <span>
                          {wtPath
                            ? t("openIn.paletteOpenWorktree", { app: appLabel })
                            : t("openIn.paletteOpenProject", { app: appLabel })}
                        </span>
                      </span>
                      {isDefault && (
                        <Check
                          className="size-3.5 text-[var(--brand)]"
                          strokeWidth={2}
                        />
                      )}
                    </Command.Item>
                  );
                });
              })()}

              <Command.Item
                value="performance metrics hud fps memory cpu latency 性能指标 性能监控 帧率 内存 延迟 右下角"
                onSelect={() =>
                  closeAndRun(() => {
                    void togglePerf().then((enabled) => {
                      toast.message(
                        enabled ? t("perf.enabledToast") : t("perf.disabledToast"),
                      );
                    });
                  })
                }
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Activity
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>
                    {perfEnabled ? t("perf.paletteHide") : t("perf.paletteShow")}
                  </span>
                </span>
                <span className="flex items-center gap-2">
                  {perfEnabled && (
                    <Check
                      className="size-3.5 text-[var(--brand)]"
                      strokeWidth={2}
                    />
                  )}
                  <Kbd>{formatKeybindingDisplay(PERF_TOGGLE_SHORTCUT)}</Kbd>
                </span>
              </Command.Item>

              {activeSessionId && !isDraftSessionId(activeSessionId) && (
                <Command.Item
                  value="expand collapse all steps detailed concise 全部展开 全部收起 精简 详细 会话显示 折叠过程"
                  onSelect={() =>
                    closeAndRun(() => toggleSessionDetailed(activeSessionId))
                  }
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <ListCollapse
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>
                      {t(streamDetailed ? "stream.collapseAllSteps" : "stream.expandAllSteps")}
                    </span>
                  </span>
                  <Kbd>{formatKeybindingDisplay(streamDetailBinding)}</Kbd>
                </Command.Item>
              )}

              <Command.Item
                value="toggle sidebar 侧栏 收起 展开"
                onSelect={() =>
                  closeAndRun(() =>
                    updateSettings({ sidebarCollapsed: !sidebarCollapsed }),
                  )
                }
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <PanelLeft
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.toggleSidebar")}</span>
                </span>
                <Kbd>{formatKeybindingDisplay(keybindings.toggleSidebar)}</Kbd>
              </Command.Item>

              {activeSessionId && (
                <Command.Item
                  value="pin unpin thread session 置顶 取消置顶 当前会话"
                  onSelect={() =>
                    closeAndRun(() => void togglePinSession(activeSessionId))
                  }
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <Pin
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("shortcutsModal.items.pinThread")}</span>
                  </span>
                  <Kbd>{formatKeybindingDisplay("Mod+Alt+P")}</Kbd>
                </Command.Item>
              )}

              {activeSessionId && onArchiveActiveSession && (
                <Command.Item
                  value="archive thread session 归档 当前会话"
                  onSelect={() => closeAndRun(onArchiveActiveSession)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <Archive
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("shortcutsModal.items.archiveThread")}</span>
                  </span>
                  <Kbd>{formatKeybindingDisplay("Mod+Alt+A")}</Kbd>
                </Command.Item>
              )}

              {projects.length > 0 && (
                <Command.Item
                  value="clean tidy up threads project 整理 归档 清理 当前项目 会话"
                  onSelect={() =>
                    closeAndRun(() => {
                      const proj =
                        projects.find((p) => p.id === activeProjectId) ??
                        projects[0];
                      if (!proj) return;
                      useCleanSessionsStore.getState().openCleanSessions({
                        kind: "project",
                        projectCwd: proj.path,
                        projectName: proj.name,
                      });
                    })
                  }
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <FolderDown
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("palette.actions.cleanProjectThreads")}</span>
                  </span>
                </Command.Item>
              )}

              <Command.Item
                value="clean tidy up all threads sessions 整理 所有 全部 会话 归档 清理"
                onSelect={() =>
                  closeAndRun(() => {
                    useCleanSessionsStore
                      .getState()
                      .openCleanSessions({ kind: "global" });
                  })
                }
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <FolderDown
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.cleanAllThreads")}</span>
                </span>
              </Command.Item>

              {activeSessionId && activeSessionAgentCount > 0 && (
                <Command.Item
                  value="stop all emergency subagents agents 紧急 停止 全部 主控 队员 子智能体"
                  onSelect={() =>
                    closeAndRun(() => {
                      const cur = sessions.find(
                        (item) => item.id === activeSessionId,
                      );
                      const rootSess = cur
                        ? findRootParentSession(cur, sessions)
                        : undefined;
                      void abortSession(rootSess?.id ?? activeSessionId, {
                        cascade: true,
                        jobs: true,
                      });
                    })
                  }
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <Square
                      className="size-3.5 fill-current text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("palette.actions.stopAllAgents")}</span>
                  </span>
                </Command.Item>
              )}

              {!coarsePointer && (
                <Command.Item
                  value="keyboard shortcuts cheatsheet help hotkeys 快捷键 速查 帮助"
                  onSelect={() =>
                    closeAndRun(() => {
                      if (onOpenShortcuts) {
                        onOpenShortcuts();
                      } else {
                        openSettings("shortcuts");
                      }
                    })
                  }
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <Keyboard
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("shortcutsModal.title")}</span>
                  </span>
                  <Kbd>{formatKeybindingDisplay(keybindings.shortcutsHelp)}</Kbd>
                </Command.Item>
              )}

              {canLocateActiveSession && (
                <Command.Item
                  value="locate reveal active thread session sidebar 定位 当前会话 左侧栏 侧边栏"
                  onSelect={() =>
                    closeAndRun(() => {
                      if (activeSessionId) {
                        requestRevealSessionInSidebar(activeSessionId);
                      }
                    })
                  }
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <LocateFixed
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("palette.actions.locateActiveThread")}</span>
                  </span>
                  {keybindings.locateActiveSession && (
                    <Kbd>
                      {formatKeybindingDisplay(keybindings.locateActiveSession)}
                    </Kbd>
                  )}
                </Command.Item>
              )}

              <Command.Item
                value="theme dark light 切换主题 深色 浅色"
                onSelect={() =>
                  closeAndRun(() =>
                    updateSettings({
                      theme:
                        resolveEffectiveTheme(theme) === "dark"
                          ? "light"
                          : "dark",
                    }),
                  )
                }
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  {resolveEffectiveTheme(theme) === "dark" ? (
                    <Sun className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  ) : (
                    <Moon className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  )}
                  <span>{t("palette.actions.toggleTheme")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="settings general 设置 通用"
                onSelect={() => closeAndRun(() => openSettings("general"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Settings
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.openSettings")}</span>
                </span>
                <Kbd>{formatKeybindingDisplay(keybindings.openSettings)}</Kbd>
              </Command.Item>

              <Command.Item
                value="archived threads conversations 已归档 会话 还原 恢复"
                onSelect={() => closeAndRun(openArchivedModal)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <FolderDown
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.manageArchived")}</span>
                </span>
                {archivedThreads.length > 0 && (
                  <span className="rounded-md bg-[var(--surface)] px-1.5 py-0.5 text-[11px] tabular-nums text-[var(--fg-muted)]">
                    {archivedThreads.length}
                  </span>
                )}
              </Command.Item>

              <Command.Item
                value="models providers 模型 供应商"
                onSelect={() => closeAndRun(() => openSettings("models"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Layers
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.manageModels")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="mcp servers global 全局 mcp 服务 工具"
                onSelect={() => closeAndRun(() => openSettings("mcp"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.manageGlobalMcp")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="skills global 全局 技能 skill.md"
                onSelect={() => closeAndRun(() => openSettings("skills"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <BookOpen
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.manageGlobalSkills")}</span>
                </span>
              </Command.Item>

              {activeProjectId && (
                <Command.Item
                  value="project config settings mcp skills 项目配置"
                  onSelect={() =>
                    closeAndRun(() => {
                      const proj = projects.find((p) => p.id === activeProjectId);
                      if (proj) {
                        openProjectSettings(
                          { projectName: proj.name, projectPath: proj.path },
                          "mcp",
                        );
                      }
                    })
                  }
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <Folder
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("palette.actions.openProjectConfig")}</span>
                  </span>
                </Command.Item>
              )}

              <Command.Item
                value="plugins 插件"
                onSelect={() => closeAndRun(() => openSettings("plugins"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Puzzle
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.managePlugins")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="automation hooks schedules 自动化 定时任务 安全钩子"
                onSelect={() => closeAndRun(() => openSettings("automation"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <CalendarClock
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.manageAutomation")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="default models slots tiers 默认模型 档位"
                onSelect={() => closeAndRun(() => openSettings("defaultModels"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.defaultModels")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="instructions context rules agents.md 指令 上下文 规则"
                onSelect={() => closeAndRun(() => openSettings("instructions"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.instructions")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="roles agents 智能体 角色"
                onSelect={() => closeAndRun(() => openSettings("roles"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.roles")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="team collaboration guard 团队 协作 守卫"
                onSelect={() => closeAndRun(() => openSettings("team"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.team")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="memory 记忆"
                onSelect={() => closeAndRun(() => openSettings("memory"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.memory")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="notifications channels 通知 渠道"
                onSelect={() => closeAndRun(() => openSettings("notifications"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.notifications")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="unattended 无人值守"
                onSelect={() => closeAndRun(() => openSettings("unattended"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.unattended")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="runtime engine 执行引擎"
                onSelect={() => closeAndRun(() => openSettings("runtime"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.runtime")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="changeGate change gate sql labels paths approval 改动闸门 迁移脚本 标签 路径规则 批准"
                onSelect={() => closeAndRun(() => openSettings("changeGate"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <ShieldCheck className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.changeGate")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="remote mobile ios pair qr telegram wechat weixin 远程访问 设备 配对 扫码 微信"
                onSelect={() => closeAndRun(() => openSettings("remote"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Smartphone className="size-4 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span>{t("settings.tabs.remote")}</span>
                </span>
              </Command.Item>

              <Command.Item
                value="about version doctor diagnostics 关于 版本 诊断 健康检查"
                onSelect={() => closeAndRun(() => openSettings("about"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2.5">
                  <Info
                    className="size-4 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("palette.actions.openAbout")}</span>
                </span>
              </Command.Item>
            </Command.Group>

            {projects.length > 0 && (
              <Command.Group
                heading={t("palette.groups.projects")}
                className={GROUP_HEADING_CLASS}
              >
                {projects.map((proj) => {
                  const isActiveProj = proj.id === activeProjectId;
                  const ProjIcon = isActiveProj ? FolderOpen : Folder;
                  return (
                    <Command.Item
                      key={proj.id}
                      value={`project ${proj.name} ${proj.path}`}
                      onSelect={() =>
                        closeAndRun(() => void startThreadInProject(proj))
                      }
                      className={ITEM_CLASS}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <ProjIcon
                          className={
                            isActiveProj
                              ? "size-4 shrink-0 text-[var(--brand)]"
                              : "size-4 shrink-0 text-[var(--fg-muted)]"
                          }
                          strokeWidth={1.5}
                        />
                        <span className="truncate">{proj.name}</span>
                      </span>
                      <span
                        className={cn(
                          "truncate font-mono text-[11px] text-[var(--fg-subtle)]",
                          compact ? "max-w-[45%]" : "max-w-[220px]",
                        )}
                      >
                        {proj.path.replace(/^\/(?:Users|home)\/[^/]+/, "~")}
                      </span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}

            {recentThreads.length > 0 && (
              <Command.Group
                heading={t("palette.groups.threads")}
                className={GROUP_HEADING_CLASS}
              >
                {recentThreads.map((sess) => {
                  const agentName = getSessionAgentName(sess);
                  const title =
                    sessionTitles[sess.id] ??
                    sess.title ??
                    (agentName || t("common.newThread"));
                  const parentTitle = sess.parentSessionId
                    ? resolveParentSessionTitle(sess, sessions, sessionTitles)
                    : "";
                  const matchedById =
                    trimmedSearch.length > 0 &&
                    matchesSessionIdQuery(sess.id, trimmedSearch);
                  const targetPath = sess.projectCwd ?? sess.cwd;
                  const proj = projects.find(
                    (p) => pathKey(p.path) === pathKey(targetPath),
                  );
                  const searchValueParts = [
                    "thread",
                    title,
                    agentName,
                    parentTitle,
                    sess.recap?.text ?? "",
                    ...(matchedById ? [sess.id, trimmedSearch] : []),
                    sess.cwd,
                  ].filter(Boolean);
                  return (
                    <Command.Item
                      key={sess.id}
                      value={searchValueParts.join(" ")}
                      onSelect={() =>
                        closeAndRun(() => {
                          if (proj) {
                            setActiveProject(proj.id);
                          }
                          setCwd(sess.cwd);
                          const rootParent = findRootParentSession(
                            sess,
                            sessions,
                          );
                          if (rootParent?.archived) {
                            void unarchiveSession(rootParent.id).finally(() => {
                              selectSession(sess.id);
                            });
                          } else {
                            selectSession(sess.id);
                          }
                        })
                      }
                      className={ITEM_CLASS}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <MessageSquare
                          className="size-4 shrink-0 text-[var(--fg-muted)]"
                          strokeWidth={1.5}
                        />
                        {sess.parentSessionId && (
                          <span className="inline-flex h-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[color-mix(in_srgb,var(--tone-agent)_10%,transparent)] px-1 text-[var(--tone-agent)]">
                            <Users className="size-3 shrink-0" strokeWidth={1.5} />
                          </span>
                        )}
                        <span className="truncate">{title}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-[var(--fg-subtle)]">
                        {parentTitle && (
                          <span className="max-w-[120px] truncate font-sans">
                            {parentTitle}
                          </span>
                        )}
                        {matchedById && (
                          <span className="tabular-nums">
                            {formatShortSessionId(sess.id)}
                          </span>
                        )}
                        <span>
                          {proj?.name ?? (sess.cwd.split("/").pop() || sess.cwd)}
                        </span>
                      </span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}

            {trimmedSearch.length > 0 && archivedThreads.length > 0 && (
              <Command.Group
                heading={t("palette.groups.archivedThreads")}
                className={GROUP_HEADING_CLASS}
              >
                {archivedThreads.map((sess) => {
                  const agentName = getSessionAgentName(sess);
                  const title =
                    sessionTitles[sess.id] ??
                    sess.title ??
                    (agentName || t("common.newThread"));
                  const parentTitle = sess.parentSessionId
                    ? resolveParentSessionTitle(sess, sessions, sessionTitles)
                    : "";
                  const matchedById =
                    trimmedSearch.length > 0 &&
                    matchesSessionIdQuery(sess.id, trimmedSearch);
                  const targetPath = sess.projectCwd ?? sess.cwd;
                  const proj = projects.find(
                    (p) => pathKey(p.path) === pathKey(targetPath),
                  );
                  const searchValueParts = [
                    "archived restore 归档 还原",
                    title,
                    agentName,
                    parentTitle,
                    sess.recap?.text ?? "",
                    ...(matchedById ? [sess.id, trimmedSearch] : []),
                    targetPath,
                  ].filter(Boolean);
                  return (
                    <Command.Item
                      key={sess.id}
                      value={searchValueParts.join(" ")}
                      onSelect={() =>
                        closeAndRun(() => {
                          if (proj) {
                            setActiveProject(proj.id);
                          }
                          setCwd(sess.cwd);
                          const rootParent = findRootParentSession(
                            sess,
                            sessions,
                          );
                          const tasks: Promise<unknown>[] = [
                            unarchiveSession(sess.id),
                          ];
                          if (rootParent?.archived) {
                            tasks.push(unarchiveSession(rootParent.id));
                          }
                          void Promise.allSettled(tasks).finally(() => {
                            selectSession(sess.id);
                          });
                        })
                      }
                      className={ITEM_CLASS}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ArchiveRestore
                          className="size-4 shrink-0 text-[var(--fg-muted)]"
                          strokeWidth={1.5}
                        />
                        {sess.parentSessionId && (
                          <span className="inline-flex h-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[color-mix(in_srgb,var(--tone-agent)_10%,transparent)] px-1 text-[var(--tone-agent)]">
                            <Users className="size-3 shrink-0" strokeWidth={1.5} />
                          </span>
                        )}
                        <span className="truncate">{title}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-[var(--fg-subtle)]">
                        {parentTitle && (
                          <span className="max-w-[120px] truncate font-sans">
                            {parentTitle}
                          </span>
                        )}
                        {matchedById && (
                          <span className="tabular-nums">
                            {formatShortSessionId(sess.id)}
                          </span>
                        )}
                        <span>
                          {proj?.name ?? (targetPath.split("/").pop() || targetPath)}
                        </span>
                      </span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}

            {search.trim().length > 0 && (
              <Command.Group
                heading={t("palette.groups.themes")}
                className={GROUP_HEADING_CLASS}
              >
                {themeChoices.map((preset) => {
                  const active = preset.id === colorTheme;
                  const sw =
                    resolveEffectiveTheme(theme) === "light"
                      ? preset.light
                      : preset.dark;
                  return (
                    <Command.Item
                      key={preset.id}
                      value={`theme preset 主题 配色 ${preset.id} ${preset.label} ${preset.description}`}
                      onSelect={() =>
                        closeAndRun(() =>
                          updateSettings({ colorTheme: preset.id }),
                        )
                      }
                      className={ITEM_CLASS}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Palette
                          className="size-4 shrink-0 text-[var(--fg-muted)]"
                          strokeWidth={1.5}
                        />
                        <span className="truncate">{preset.label}</span>
                        <span className="truncate text-[12px] font-normal text-[var(--fg-subtle)]">
                          {preset.description}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        <span
                          aria-hidden="true"
                          style={{ backgroundColor: sw.sendBg }}
                          className="size-2.5 rounded-full ring-1 ring-[var(--border-strong)]"
                        />
                        {active && (
                          <Check
                            className="size-3.5 text-[var(--brand)]"
                            strokeWidth={2}
                          />
                        )}
                      </span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}

            {search.trim().length > 0 && (
              <Command.Group
                heading={t("palette.groups.fonts")}
                className={GROUP_HEADING_CLASS}
              >
                {DESKTOP_UI_FONT_PRESETS.map((preset) => {
                  const active = preset.id === fontFamily;
                  return (
                    <Command.Item
                      key={preset.id}
                      value={`font 字体 界面字体 ${preset.id} ${t(preset.labelKey)} ${t(preset.descKey)}`}
                      onSelect={() =>
                        closeAndRun(() =>
                          updateSettings({ fontFamily: preset.id }),
                        )
                      }
                      className={ITEM_CLASS}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Type
                          className="size-4 shrink-0 text-[var(--fg-muted)]"
                          strokeWidth={1.5}
                        />
                        <span
                          style={{ fontFamily: preset.stack }}
                          className="truncate"
                        >
                          {t(preset.labelKey)}
                        </span>
                        <span className="truncate text-[12px] font-normal text-[var(--fg-subtle)]">
                          {t(preset.descKey)}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        {active && (
                          <Check
                            className="size-3.5 text-[var(--brand)]"
                            strokeWidth={2}
                          />
                        )}
                      </span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}

            <Command.Group
              heading={t("palette.groups.permissions")}
              className={GROUP_HEADING_CLASS}
            >
              {PERMISSION_MODES.map((perm) => (
                <Command.Item
                  key={perm.id}
                  value={`permission ${perm.id} ${t(perm.labelKey)}`}
                  onSelect={() => closeAndRun(() => applyPermissionMode(perm.id))}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2.5">
                    <Shield
                      className="size-4 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t(perm.labelKey)}</span>
                  </span>
                  <span className="truncate text-[12px] text-[var(--fg-subtle)]">
                    {t(perm.descKey)}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>

            {search.trim().length > 0 && coreCommands.length > 0 && (
              <Command.Group
                heading={t("palette.groups.commands")}
                className={GROUP_HEADING_CLASS}
              >
                {coreCommands.map((cmd) => {
                  const cliSyntax = toCliSyntax(cmd);
                  const requiredParams = Array.isArray(cmd.inputSchema?.required)
                    ? cmd.inputSchema.required
                    : [];
                  const isParameterless = requiredParams.length === 0;
                  const runCoreCommand = () => {
                    if (copyModifierRef.current) {
                      copyModifierRef.current = false;
                      copyCli(cliSyntax);
                      return;
                    }
                    if (isParameterless) {
                      if (cmd.destructive) {
                        setConfirmCommand(cmd);
                        setConfirmOpen(true);
                      } else {
                        executeCoreCommand(cmd);
                      }
                      return;
                    }
                    switch (cmd.domain) {
                      case "models":
                      case "provider":
                      case "providers":
                        openSettings("models");
                        return;
                      case "plugin":
                      case "plugins":
                        openSettings("plugins");
                        return;
                      case "mcp":
                        openSettings("mcp");
                        return;
                      case "skill":
                      case "skills":
                        openSettings("skills");
                        return;
                      case "memory":
                        openSettings("memory");
                        return;
                      case "runtime":
                        openSettings("runtime");
                        return;
                      case "automation":
                      case "automations":
                        openSettings("automation");
                        return;
                      case "theme":
                      case "font":
                      case "config":
                      case "keybinding":
                      case "status":
                        openSettings("general");
                        return;
                      case "workspace":
                        void openProjectFolder();
                        return;
                      default:
                        copyCli(cliSyntax);
                    }
                  };
                  return (
                    <Command.Item
                      key={cmd.id}
                      value={`cli command ${cmd.id} ${cliSyntax} ${cmd.description}`}
                      onMouseDown={(e) => {
                        copyModifierRef.current =
                          e.altKey || e.metaKey || e.ctrlKey;
                      }}
                      onSelect={() => closeAndRun(runCoreCommand)}
                      className={cn(ITEM_CLASS, "h-11")}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Terminal
                          className="size-4 shrink-0 text-[var(--fg-muted)]"
                          strokeWidth={1.5}
                        />
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate leading-[17px]">{cmd.description}</span>
                          <span className="truncate font-mono text-[11px] leading-[15px] text-[var(--fg-subtle)]">
                            {cliSyntax}
                          </span>
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
                        {isParameterless
                          ? t("palette.runCommand")
                          : t("palette.openUiEntry")}
                        {/* Not a tab stop: the list handles every Enter, so the keyboard uses Mod+Enter. */}
                        <IconButton
                          small
                          tabIndex={-1}
                          className="touch-target"
                          label={t("palette.copyCli")}
                          shortcut={formatKeybindingDisplay("Mod+Enter")}
                          onClick={(e) => {
                            e.stopPropagation();
                            closeAndRun(() => copyCli(cliSyntax));
                          }}
                        >
                          <Copy strokeWidth={1.5} />
                        </IconButton>
                      </span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}
          </Command.List>

          {/* Keyboard-only legend: nothing to read on touch, where every Kbd is hidden. */}
          {!coarsePointer && (
          <div className="flex h-7.5 items-center justify-between border-t border-[var(--border)] px-3.5 text-[11px] text-[var(--fg-subtle)] select-none">
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1.5">
                <Kbd variant="cap">↑↓</Kbd>
                <span>{t("palette.footerNavigate")}</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Kbd variant="cap">{formatKeybindingDisplay("Enter")}</Kbd>
                <span>{t("palette.footerSelect")}</span>
              </span>
              {search.trim().length > 0 && coreCommands.length > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <Kbd variant="cap">{formatKeybindingDisplay("Mod+Enter")}</Kbd>
                  <span>{t("palette.copyCli")}</span>
                </span>
              )}
            </div>
            <div className="flex items-center gap-3">
              {onOpenShortcuts && (
                <button
                  type="button"
                  onClick={() => closeAndRun(onOpenShortcuts)}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[5px] px-1 py-0.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                >
                  <Kbd variant="cap">
                    {formatKeybindingDisplay(keybindings.shortcutsHelp)}
                  </Kbd>
                  <span>{t("shortcutsModal.title")}</span>
                </button>
              )}
              <span className="inline-flex items-center gap-1.5">
                <Kbd variant="cap">Esc</Kbd>
                <span>{t("palette.footerClose")}</span>
              </span>
            </div>
          </div>
          )}
        </Command>
    </Dialog>
    <ConfirmDialog
      open={confirmOpen}
      title={t("palette.confirmTitle")}
      description={confirmCommand?.description ?? ""}
      confirmLabel={t("palette.runCommand")}
      cancelLabel={t("common.cancel")}
      onConfirm={() => {
        closeConfirm();
        if (confirmCommand) executeCoreCommand(confirmCommand);
      }}
      onCancel={closeConfirm}
    >
      {confirmCommand && (
        <code className="mt-3 block rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-3 py-2 font-mono text-[12px] leading-[18px] text-[var(--fg)] select-text [overflow-wrap:anywhere]">
          {toCliSyntax(confirmCommand)}
        </code>
      )}
    </ConfirmDialog>
    </>
  );
}
