import { copyText } from "../../lib/clipboard.ts";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  CalendarClock,
  ChevronRight,
  Copy,
  Folder,
  FolderDown,
  FolderOpen,
  GitBranch,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Sliders,
  Square,
  Trash2,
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
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { useKeybindingsStore } from "../../store/keybindings-store.ts";
import { DISCLOSURE_MS, useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import {
  computeProjectActivity,
  isSessionGroupCleanable,
  partitionProjectSessionGroups,
  type PartitionedSessionGroup,
} from "../../lib/project-status.ts";
import { isPinnedSectionSession } from "../../lib/session-drag.ts";
import {
  formatCompactPath,
  type Project,
} from "../../store/projects-store.ts";
import type { SessionSummary } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/context-menu.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { AutopilotWheelIcon } from "../autopilot/AutopilotWheelIcon.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Kbd, Tooltip } from "../ui/tooltip.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { ProjectActivityBadges } from "./ProjectActivityBadges.tsx";
import { SidebarSessionGroup, type SidebarSessionListProps } from "./SidebarSessionGroup.tsx";
import { sameItems } from "../../lib/session-wait-reason.ts";

function DropIndicator({ position }: { position: "top" | "bottom" }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-x-1 z-20 flex items-center",
        position === "top" ? "-top-1" : "-bottom-1",
      )}
    >
      <span className="size-1.5 shrink-0 rounded-full bg-[var(--brand)]" />
      <span className="h-[1.5px] flex-1 rounded-full bg-[var(--brand)]" />
    </div>
  );
}

export interface ProjectRevealRequest {
  readonly rootSessionId: string;
  readonly childSessionId: string | null;
  readonly nonce: number;
}

export interface ProjectSectionProps {
  project: Project;
  disambiguator?: string | undefined;
  sessions: readonly SessionSummary[];
  waitingSessionIds: ReadonlySet<string>;
  attentionBySession?: SidebarSessionListProps["attentionBySession"];
  isActiveProject: boolean;
  activeSessionId: string | null;
  revealedSessionId?: string | null;
  revealRequest?: ProjectRevealRequest | null;
  showReasons?: boolean;
  sessionTitles: Record<string, string>;
  connected: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  showMoveActions: boolean;
  isDragged: boolean;
  showDropBefore: boolean;
  showDropAfter: boolean;
  /** Dropping the dragged pinned thread here returns it to this project. */
  isSessionDropTarget?: boolean;
  draggedSessionId?: string | null;
  sectionRef: (el: HTMLElement | null) => void;
  onHeaderPointerDown?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onSessionPointerDown?: (
    session: SessionSummary,
    title: string,
    e: ReactPointerEvent<HTMLLIElement>,
  ) => void;
  onSelectProject: () => void;
  onToggleCollapse: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onNewSession: () => void;
  onConfigureProject: () => void;
  onConfigureWorktree: () => void;
  onOpenAutomations?: () => void;
  /** Autopilot toggle: omitted when Core is offline; `autopilotOn` picks the label. */
  onToggleAutopilot?: () => void;
  autopilotOn?: boolean;
  /** Finish current work then stop, or cancel that when `autopilotDraining`. */
  onToggleAutopilotDraining?: () => void;
  autopilotDraining?: boolean;
  /** True when the issue board plugin is unavailable, so starting is hidden. */
  autopilotUnavailable?: boolean;
  onRenameProject: (name: string) => void;
  onTogglePinProject: () => void;
  onCleanProjectSessions?: () => void;
  onRemoveProject: () => void;
  onSelectSession: (sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => void;
  onTogglePinSession: (sessionId: string) => void;
  onStopSession?: (sessionId: string) => void;
  onStopSessionAll?: (sessionId: string) => void;
  onArchiveSession: (sessionId: string) => void;
  onArchiveOtherSessions?: (keepSessionId: string) => void;
  onDisposeSession: (sessionId: string) => void;
}

function ProjectPathCaption({ path }: { readonly path: string }) {
  return (
    <div className="truncate px-2 pt-1 pb-1 font-mono text-[10.5px] leading-3.5 text-[var(--fg-subtle)] select-none">
      {formatCompactPath(path, 28)}
    </div>
  );
}

export const ProjectSection = memo(function ProjectSection({
  project,
  disambiguator,
  sessions,
  waitingSessionIds,
  attentionBySession,
  isActiveProject,
  activeSessionId,
  revealedSessionId = null,
  revealRequest = null,
  showReasons = false,
  sessionTitles,
  connected,
  canMoveUp,
  canMoveDown,
  showMoveActions,
  isDragged,
  showDropBefore,
  showDropAfter,
  isSessionDropTarget = false,
  draggedSessionId = null,
  sectionRef,
  onHeaderPointerDown,
  onSessionPointerDown,
  onSelectProject,
  onToggleCollapse,
  onMoveUp,
  onMoveDown,
  onNewSession,
  onConfigureProject,
  onConfigureWorktree,
  onOpenAutomations,
  onToggleAutopilot,
  autopilotOn = false,
  onToggleAutopilotDraining,
  autopilotDraining = false,
  autopilotUnavailable = false,
  onRenameProject,
  onTogglePinProject,
  onCleanProjectSessions,
  onRemoveProject,
  onSelectSession,
  onRenameSession,
  onTogglePinSession,
  onStopSession,
  onStopSessionAll,
  onArchiveSession,
  onArchiveOtherSessions,
  onDisposeSession,
}: ProjectSectionProps) {
  const { t } = useTranslation();
  const newSessionShortcut = useKeybindingsStore((s) => s.bindings.newSession);
  const newSessionShortcutDisplay = formatKeybindingDisplay(newSessionShortcut);
  const [menuOpen, setMenuOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(project.name);
  const [expandedAll, setExpandedAll] = useState(false);
  const [renderCollapsed, setRenderCollapsed] = useState(false);
  const [disclosureOpen, setDisclosureOpen] = useState(false);
  const [expandedParents, setExpandedParents] = useState<Readonly<Record<string, boolean>>>({});
  const renameInputRef = useRef<HTMLInputElement>(null);
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openFrameRef = useRef<number | null>(null);
  const prevActiveSessionIdRef = useRef<string | null>(activeSessionId);
  const lastHandledRevealNonceRef = useRef<number>(0);
  const anyMenuOpen = menuOpen || contextOpen;

  const openCollapsedAll = useCallback(() => {
    if (collapseTimerRef.current !== null) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (openFrameRef.current !== null) {
      cancelAnimationFrame(openFrameRef.current);
      openFrameRef.current = null;
    }
    setExpandedAll(true);
    setRenderCollapsed(true);
    openFrameRef.current = requestAnimationFrame(() => {
      openFrameRef.current = null;
      setDisclosureOpen(true);
    });
  }, []);

  const closeCollapsedAll = useCallback(() => {
    if (openFrameRef.current !== null) {
      cancelAnimationFrame(openFrameRef.current);
      openFrameRef.current = null;
    }
    if (collapseTimerRef.current !== null) {
      clearTimeout(collapseTimerRef.current);
    }
    setExpandedAll(false);
    setDisclosureOpen(false);
    collapseTimerRef.current = setTimeout(() => {
      collapseTimerRef.current = null;
      setRenderCollapsed(false);
    }, DISCLOSURE_MS + 20);
  }, []);

  const toggleExpandedAll = useCallback(() => {
    if (expandedAll) {
      closeCollapsedAll();
    } else {
      openCollapsedAll();
    }
  }, [expandedAll, closeCollapsedAll, openCollapsedAll]);

  useEffect(() => {
    return () => {
      if (collapseTimerRef.current !== null) {
        clearTimeout(collapseTimerRef.current);
      }
      if (openFrameRef.current !== null) {
        cancelAnimationFrame(openFrameRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!renaming) {
      return;
    }
    setRenameDraft(project.name);
    const frame = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [renaming, project.name]);

  const commitRename = () => {
    const trimmed = renameDraft.trim();
    if (trimmed && trimmed !== project.name) {
      onRenameProject(trimmed);
    }
    setRenaming(false);
  };

  const copyProjectPath = () => {
    void copyText(project.path)
      .then(() => {
        toast.success(
          t("common.copied"),
          { id: "clipboard-copy", durationMs: 2000 },
        );
      })
      .catch(() => {});
  };

  // Pinned threads are listed in the pinned section above, but still belong to this
  // project: they count for its badges and totals.
  const partition = useMemo(
    () =>
      partitionProjectSessionGroups(
        sessions.filter((s) => !isPinnedSectionSession(s)),
        { waitingSessionIds },
      ),
    [sessions, waitingSessionIds],
  );
  const rootSessionCount = useMemo(
    () => sessions.filter((s) => !s.parentSessionId).length,
    [sessions],
  );
  const hiddenCount = partition.hiddenCount;
  const cleanableIds = useMemo(() => {
    const excluded = activeSessionId
      ? new Set<string>([activeSessionId])
      : undefined;
    const ids = new Set<string>();
    for (const group of partition.groups) {
      if (isSessionGroupCleanable(group, waitingSessionIds, excluded)) {
        ids.add(group.session.id);
      }
    }
    return ids;
  }, [partition.groups, waitingSessionIds, activeSessionId]);
  const cleanableCount = cleanableIds.size;

  useEffect(() => {
    if (hiddenCount === 0 && (expandedAll || renderCollapsed)) {
      if (collapseTimerRef.current !== null) {
        clearTimeout(collapseTimerRef.current);
        collapseTimerRef.current = null;
      }
      if (openFrameRef.current !== null) {
        cancelAnimationFrame(openFrameRef.current);
        openFrameRef.current = null;
      }
      setExpandedAll(false);
      setDisclosureOpen(false);
      setRenderCollapsed(false);
    }
  }, [hiddenCount, expandedAll, renderCollapsed]);

  useEffect(() => {
    if (prevActiveSessionIdRef.current === activeSessionId) {
      return;
    }
    prevActiveSessionIdRef.current = activeSessionId;
    if (!activeSessionId || expandedAll) {
      return;
    }
    const activeIsCollapsed = partition.groups.some(
      (g) =>
        g.collapsible &&
        (g.session.id === activeSessionId ||
          g.children.some((c) => c.id === activeSessionId)),
    );
    if (activeIsCollapsed) {
      openCollapsedAll();
    }
  }, [activeSessionId, expandedAll, partition.groups, openCollapsedAll]);

  useEffect(() => {
    if (
      !revealRequest ||
      revealRequest.nonce === lastHandledRevealNonceRef.current
    ) {
      return;
    }
    const targetGroup = partition.groups.find(
      (g) => g.session.id === revealRequest.rootSessionId,
    );
    if (!targetGroup) {
      return;
    }
    lastHandledRevealNonceRef.current = revealRequest.nonce;
    if (targetGroup.collapsible && !expandedAll) {
      openCollapsedAll();
    }
    if (revealRequest.childSessionId !== null) {
      setExpandedParents((prev) =>
        prev[revealRequest.rootSessionId]
          ? prev
          : { ...prev, [revealRequest.rootSessionId]: true },
      );
    }
  }, [revealRequest, partition.groups, expandedAll, openCollapsedAll]);

  const sessionList: SidebarSessionListProps = {
    waitingSessionIds,
    attentionBySession,
    activeSessionId,
    revealedSessionId,
    showReasons,
    sessionTitles,
    draggedSessionId,
    onSessionPointerDown,
    onSelectSession,
    onRenameSession,
    onTogglePinSession,
    onStopSession,
    onStopSessionAll,
    onArchiveSession,
    onArchiveOtherSessions,
    onDisposeSession,
  };

  const activity = computeProjectActivity(sessions, waitingSessionIds);
  const projectHasError = activity.problemCount > 0;
  const isWorking = activity.isWorking;
  const showTrailingIndicator =
    project.pinned || isWorking || project.collapsed || autopilotOn;
  const activeBadgeCount =
    (activity.stuckCount > 0 ? 1 : 0) +
    (activity.runningCount > 0 ? 1 : 0);
  // Name fade-out mask, plus the matching margin that keeps the path hint left of the fade.
  const [idleNameMaskClass, hintClearanceClass] =
    activeBadgeCount === 2
      ? project.pinned
        ? ["[mask-image:linear-gradient(to_right,black_calc(100%-102px),transparent_calc(100%-94px))]", "mr-[102px]"]
        : ["[mask-image:linear-gradient(to_right,black_calc(100%-84px),transparent_calc(100%-76px))]", "mr-[84px]"]
      : activeBadgeCount === 1
        ? project.pinned
          ? ["[mask-image:linear-gradient(to_right,black_calc(100%-62px),transparent_calc(100%-54px))]", "mr-[62px]"]
          : ["[mask-image:linear-gradient(to_right,black_calc(100%-44px),transparent_calc(100%-36px))]", "mr-[44px]"]
        : project.pinned && project.collapsed && (projectHasError || rootSessionCount > 0)
          ? ["[mask-image:linear-gradient(to_right,black_calc(100%-40px),transparent_calc(100%-32px))]", "mr-[40px]"]
          : showTrailingIndicator
            ? ["[mask-image:linear-gradient(to_right,black_calc(100%-22px),transparent_calc(100%-14px))]", "mr-[22px]"]
            : ["", ""];

  const isExpanded = !project.collapsed;
  const projectBodyPresence = useDisclosurePresence(isExpanded);
  const FolderStateIcon = isExpanded ? FolderOpen : Folder;

  return (
    <section
      ref={sectionRef}
      data-project-state={activity.state}
      className={cn(
        "relative mb-1.5 transition-opacity duration-[120ms]",
        isDragged && "opacity-45",
      )}
    >
      {showDropBefore && <DropIndicator position="top" />}

      <ContextMenu onOpenChange={setContextOpen}>
        <ContextMenuTrigger asChild>
          <div
            onPointerDown={renaming ? undefined : onHeaderPointerDown}
            className={cn(
              "group/h relative flex h-7.5 items-center gap-1 rounded-[7px] px-1.5 ui-row transition-[background-color,box-shadow] duration-[160ms] ease-[var(--ease)]",
              anyMenuOpen
                ? "bg-[var(--selected)]"
                : isSessionDropTarget
                  ? "bg-[var(--selected)] ring-1 ring-[var(--brand)]/45"
                  : undefined,
            )}
          >
            <button
              type="button"
              data-no-project-drag
              onClick={onToggleCollapse}
              aria-expanded={isExpanded}
              aria-label={
                project.collapsed
                  ? t("sidebar.expandProject")
                  : t("sidebar.collapseProject")
              }
              className="-ml-1 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
            >
              <ChevronRight
                className={cn(
                  "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                  isExpanded && "rotate-90",
                )}
                strokeWidth={1.5}
              />
            </button>

            {renaming ? (
              <input
                ref={renameInputRef}
                type="text"
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitRename();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setRenaming(false);
                  }
                }}
                className="ui-input !h-6 min-w-0 flex-1 rounded-[6px] px-1.5 text-[12.5px]"
              />
            ) : (
              <>
                <Tooltip
                  rich
                  side="right"
                  contentClassName="max-w-[320px] break-all"
                  content={anyMenuOpen || isDragged ? null : project.path}
                >
                <button
                  type="button"
                  onClick={onSelectProject}
                  className={cn(
                    "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[6px] text-left text-[12.5px] leading-5 tracking-[-0.005em] transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
                    isActiveProject || isWorking
                      ? "font-medium text-[var(--fg)]"
                      : "font-normal text-[var(--fg-muted)] group-hover/h:text-[var(--fg)]",
                  )}
                >
                  <FolderStateIcon
                    className={cn(
                      "size-3.5 shrink-0 transition-colors duration-[120ms]",
                      activity.stuckCount > 0
                        ? "text-[var(--warning)]"
                        : activity.runningCount > 0
                          ? "text-[var(--info)]"
                          : isActiveProject
                            ? "text-[var(--brand)]"
                            : isExpanded
                              ? "text-[var(--fg-muted)]"
                              : "text-[var(--fg-subtle)] group-hover/h:text-[var(--fg-muted)]",
                    )}
                    strokeWidth={1.5}
                  />
                  <span
                    className={cn(
                      "flex min-w-0 flex-1 items-baseline gap-1.5 transition-[mask-image] duration-[120ms]",
                      anyMenuOpen
                        ? "[mask-image:linear-gradient(to_right,black_calc(100%-52px),transparent_calc(100%-44px))]"
                        : cn(
                            idleNameMaskClass,
                            "group-hover/h:[mask-image:linear-gradient(to_right,black_calc(100%-52px),transparent_calc(100%-44px))] group-focus-within/h:[mask-image:linear-gradient(to_right,black_calc(100%-52px),transparent_calc(100%-44px))]",
                          ),
                    )}
                  >
                    <span className="truncate">{project.name}</span>
                    {disambiguator && (
                      // The margin keeps the ellipsis clear of the trailing badges hidden by the mask.
                      <span
                        className={cn(
                          "min-w-0 max-w-[76px] truncate text-[11px] font-normal text-[var(--fg-subtle)]",
                          showTrailingIndicator && hintClearanceClass,
                        )}
                      >
                        {disambiguator}
                      </span>
                    )}
                  </span>
                </button>
                </Tooltip>

                {/* Idle trailing indicator: subtle outline pin + live working state or collapsed status/count */}
                {showTrailingIndicator && (
                  <div
                    className={cn(
                      "touch-conceal pointer-events-none absolute right-2 flex items-center gap-1.5 transition-opacity duration-[120ms]",
                      anyMenuOpen
                        ? "opacity-0"
                        : "opacity-100 group-hover/h:opacity-0 group-focus-within/h:opacity-0",
                    )}
                  >
                    {autopilotOn && (
                      <span
                        data-project-autopilot-badge="true"
                        aria-label={t("autopilot.badgeTooltip")}
                        className="inline-flex shrink-0 items-center"
                      >
                        <AutopilotWheelIcon active className="size-3.5" />
                      </span>
                    )}
                    {project.pinned && (
                      <Pin
                        aria-label={t("sidebar.pin")}
                        className="size-3 shrink-0 text-[var(--fg-subtle)]"
                        strokeWidth={1.5}
                      />
                    )}
                    {isWorking ? (
                      <ProjectActivityBadges
                        stuckCount={activity.stuckCount}
                        runningCount={activity.runningCount}
                        animate
                      />
                    ) : project.collapsed ? (
                      projectHasError ? (
                        <StatusDot tone="error" />
                      ) : rootSessionCount > 0 ? (
                        <span className="tabular-nums text-[11px] text-[var(--fg-subtle)]">
                          {rootSessionCount}
                        </span>
                      ) : null
                    ) : null}
                  </div>
                )}

                {/* Hover / menu-open quick actions */}
                <div
                  data-no-project-drag
                  className={cn(
                    "absolute right-1 flex shrink-0 items-center gap-0.5 transition-opacity duration-[120ms]",
                    anyMenuOpen
                      ? "opacity-100"
                      : "touch-reveal pointer-events-none opacity-0 group-hover/h:pointer-events-auto group-hover/h:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100",
                  )}
                >
                  <IconButton
                    small
                    label={t("sidebar.newInProject", { project: project.name })}
                    disabled={!connected}
                    onClick={onNewSession}
                  >
                    <Plus strokeWidth={1.5} />
                  </IconButton>

                  <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                    <DropdownMenuTrigger asChild>
                      <IconButton
                        small
                        label={t("sidebar.projectActions")}
                        className={cn(
                          menuOpen && "bg-[var(--hover)] text-[var(--fg)]",
                        )}
                      >
                        <MoreHorizontal strokeWidth={1.5} />
                      </IconButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      side="bottom"
                      align="start"
                      sideOffset={5}
                      className="w-48"
                    >
                      <ProjectPathCaption path={project.path} />

                      <DropdownMenuItem
                        disabled={!connected}
                        onSelect={onNewSession}
                      >
                        <Plus strokeWidth={1.5} />
                        <span className="flex-1">{t("common.newThread")}</span>
                        {isActiveProject && <Kbd>{newSessionShortcutDisplay}</Kbd>}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={onConfigureProject}>
                        <Sliders strokeWidth={1.5} />
                        <span className="flex-1">
                          {t("sidebar.projectConfigShort")}
                        </span>
                      </DropdownMenuItem>
                      {onOpenAutomations && (
                        <DropdownMenuItem onSelect={onOpenAutomations}>
                          <CalendarClock strokeWidth={1.5} />
                          <span className="flex-1">
                            {t("automations.title")}
                          </span>
                        </DropdownMenuItem>
                      )}
                      {onToggleAutopilotDraining && autopilotOn && (
                        <DropdownMenuItem
                          disabled={!connected}
                          onSelect={onToggleAutopilotDraining}
                        >
                          <Bot strokeWidth={1.5} />
                          <span className="flex-1">
                            {autopilotDraining
                              ? t("hosting.entry.menuResume")
                              : t("hosting.entry.menuFinish")}
                          </span>
                        </DropdownMenuItem>
                      )}
                      {onToggleAutopilot && (!autopilotUnavailable || autopilotOn) && (
                        <DropdownMenuItem
                          danger={autopilotOn}
                          disabled={!connected}
                          onSelect={onToggleAutopilot}
                        >
                          {autopilotOn ? <Square strokeWidth={1.5} /> : <Bot strokeWidth={1.5} />}
                          <span className="flex-1">
                            {autopilotOn
                              ? t("hosting.entry.menuStopNow")
                              : t("hosting.entry.menuStartFull")}
                          </span>
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem onSelect={onConfigureWorktree}>
                        <GitBranch strokeWidth={1.5} />
                        <span className="flex-1">
                          {t("sidebar.worktreePath")}
                        </span>
                      </DropdownMenuItem>

                      <DropdownMenuSeparator />

                      <OpenInControl
                        targetPath={project.path}
                        targetKind="project"
                        variant="dropdown-sub"
                      />
                      <DropdownMenuItem onSelect={copyProjectPath}>
                        <Copy strokeWidth={1.5} />
                        <span className="flex-1">{t("sidebar.copyPath")}</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setRenaming(true)}>
                        <Pencil strokeWidth={1.5} />
                        <span className="flex-1">
                          {t("sidebar.renameProject")}
                        </span>
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={onTogglePinProject}>
                        {project.pinned ? (
                          <PinOff strokeWidth={1.5} />
                        ) : (
                          <Pin strokeWidth={1.5} />
                        )}
                        <span className="flex-1">
                          {project.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
                        </span>
                      </DropdownMenuItem>

                      {showMoveActions && (canMoveUp || canMoveDown) && (
                        <>
                          <DropdownMenuSeparator />
                          {canMoveUp && (
                            <DropdownMenuItem onSelect={onMoveUp}>
                              <ArrowUp strokeWidth={1.5} />
                              <span className="flex-1">
                                {t("sidebar.moveProjectUp")}
                              </span>
                            </DropdownMenuItem>
                          )}
                          {canMoveDown && (
                            <DropdownMenuItem onSelect={onMoveDown}>
                              <ArrowDown strokeWidth={1.5} />
                              <span className="flex-1">
                                {t("sidebar.moveProjectDown")}
                              </span>
                            </DropdownMenuItem>
                          )}
                        </>
                      )}

                      <DropdownMenuSeparator />

                      {onCleanProjectSessions && cleanableCount > 0 && (
                        <DropdownMenuItem
                          disabled={!connected}
                          onSelect={onCleanProjectSessions}
                        >
                          <FolderDown strokeWidth={1.5} />
                          <span className="flex-1">
                            {t("sidebar.cleanProjectThreads")}
                          </span>
                          <span className="tabular-nums text-[11px] text-[var(--fg-subtle)]">
                            {cleanableCount}
                          </span>
                        </DropdownMenuItem>
                      )}

                      <DropdownMenuItem danger onSelect={onRemoveProject}>
                        <Trash2 strokeWidth={1.5} />
                        <span className="flex-1">
                          {t("sidebar.removeProject")}
                        </span>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-48">
          <ProjectPathCaption path={project.path} />

          <ContextMenuItem disabled={!connected} onSelect={onNewSession}>
            <Plus strokeWidth={1.5} />
            <span className="flex-1">{t("common.newThread")}</span>
            {isActiveProject && <Kbd>{newSessionShortcutDisplay}</Kbd>}
          </ContextMenuItem>
          <ContextMenuItem onSelect={onConfigureProject}>
            <Sliders strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.projectConfigShort")}</span>
          </ContextMenuItem>
          {onOpenAutomations && (
            <ContextMenuItem onSelect={onOpenAutomations}>
              <CalendarClock strokeWidth={1.5} />
              <span className="flex-1">{t("automations.title")}</span>
            </ContextMenuItem>
          )}
          {onToggleAutopilotDraining && autopilotOn && (
            <ContextMenuItem disabled={!connected} onSelect={onToggleAutopilotDraining}>
              <Bot strokeWidth={1.5} />
              <span className="flex-1">
                {autopilotDraining
                  ? t("hosting.entry.menuResume")
                  : t("hosting.entry.menuFinish")}
              </span>
            </ContextMenuItem>
          )}
          {onToggleAutopilot && (!autopilotUnavailable || autopilotOn) && (
            <ContextMenuItem
              danger={autopilotOn}
              disabled={!connected}
              onSelect={onToggleAutopilot}
            >
              {autopilotOn ? <Square strokeWidth={1.5} /> : <Bot strokeWidth={1.5} />}
              <span className="flex-1">
                {autopilotOn
                  ? t("hosting.entry.menuStopNow")
                  : t("hosting.entry.menuStartFull")}
              </span>
            </ContextMenuItem>
          )}
          <ContextMenuItem onSelect={onConfigureWorktree}>
            <GitBranch strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.worktreePath")}</span>
          </ContextMenuItem>

          <ContextMenuSeparator />

          <OpenInControl
            targetPath={project.path}
            targetKind="project"
            variant="context-sub"
          />
          <ContextMenuItem onSelect={copyProjectPath}>
            <Copy strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.copyPath")}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => setRenaming(true)}>
            <Pencil strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.renameProject")}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onTogglePinProject}>
            {project.pinned ? (
              <PinOff strokeWidth={1.5} />
            ) : (
              <Pin strokeWidth={1.5} />
            )}
            <span className="flex-1">
              {project.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
            </span>
          </ContextMenuItem>

          {showMoveActions && (canMoveUp || canMoveDown) && (
            <>
              <ContextMenuSeparator />
              {canMoveUp && (
                <ContextMenuItem onSelect={onMoveUp}>
                  <ArrowUp strokeWidth={1.5} />
                  <span className="flex-1">{t("sidebar.moveProjectUp")}</span>
                </ContextMenuItem>
              )}
              {canMoveDown && (
                <ContextMenuItem onSelect={onMoveDown}>
                  <ArrowDown strokeWidth={1.5} />
                  <span className="flex-1">{t("sidebar.moveProjectDown")}</span>
                </ContextMenuItem>
              )}
            </>
          )}

          <ContextMenuSeparator />

          {onCleanProjectSessions && cleanableCount > 0 && (
            <ContextMenuItem
              disabled={!connected}
              onSelect={onCleanProjectSessions}
            >
              <FolderDown strokeWidth={1.5} />
              <span className="flex-1">
                {t("sidebar.cleanProjectThreads")}
              </span>
              <span className="tabular-nums text-[11px] text-[var(--fg-subtle)]">
                {cleanableCount}
              </span>
            </ContextMenuItem>
          )}

          <ContextMenuItem danger onSelect={onRemoveProject}>
            <Trash2 strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.removeProject")}</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      <div
        className="ui-disclosure"
        data-open={isExpanded ? "true" : "false"}
      >
        <div
          className="ui-disclosure-inner"
          inert={!isExpanded || undefined}
        >
          {projectBodyPresence.mounted && (
          <div className="mt-0.5 ml-[14px] border-l border-[var(--border)] pl-2">
            {partition.groups.length === 0 && rootSessionCount > 0 ? (
              <p className="flex h-7.5 items-center px-2 text-[12px] text-[var(--fg-subtle)]">
                <span className="truncate">{t("sidebar.projectOnlyPinned")}</span>
              </p>
            ) : rootSessionCount === 0 ? (
              <button
                type="button"
                disabled={!connected}
                onClick={onNewSession}
                tabIndex={isExpanded ? undefined : -1}
                className="ui-row flex h-7.5 w-full cursor-pointer items-center rounded-[7px] px-2 text-left text-[12px] text-[var(--fg-subtle)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:opacity-40"
              >
                {t("sidebar.projectEmpty")}
              </button>
            ) : (
              <>
                <ul className="space-y-0.5">
                  {(() => {
                    const renderGroup = (group: PartitionedSessionGroup) => {
                      const { id } = group.session;
                      const expanded = expandedParents[id] === true;
                      return (
                        <SidebarSessionGroup
                          key={id}
                          group={group}
                          list={sessionList}
                          otherCleanableCount={
                            cleanableIds.has(id) ? cleanableCount - 1 : cleanableCount
                          }
                          childrenExpanded={expanded}
                          onToggleChildren={() =>
                            setExpandedParents((prev) => ({ ...prev, [id]: !expanded }))
                          }
                        />
                      );
                    };

                    return partition.segments.map((segment) => {
                      if (segment.kind === "visible") {
                        return renderGroup(segment.group);
                      }
                      if (!renderCollapsed) {
                        return null;
                      }
                      return (
                        <li key={segment.key} className="list-none">
                          <div
                            className="ui-disclosure"
                            data-open={disclosureOpen ? "true" : "false"}
                          >
                            <div
                              className="ui-disclosure-inner"
                              inert={!disclosureOpen || undefined}
                            >
                              <ul className="space-y-0.5">
                                {segment.groups.map((g) => renderGroup(g))}
                              </ul>
                            </div>
                          </div>
                        </li>
                      );
                    });
                  })()}
                </ul>
                {hiddenCount > 0 && (
                  <button
                    type="button"
                    aria-expanded={expandedAll}
                    onClick={toggleExpandedAll}
                    tabIndex={isExpanded ? undefined : -1}
                    className="ui-row mt-0.5 flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-left text-[12px] text-[var(--fg-subtle)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                  >
                    <ChevronRight
                      className={cn(
                        "size-3 shrink-0 transition-transform duration-[160ms] ease-[var(--ease)]",
                        expandedAll && "rotate-90",
                      )}
                      strokeWidth={1.5}
                    />
                    <span className="tabular-nums">
                      {expandedAll
                        ? t("sidebar.showLess")
                        : t("sidebar.showMore", { count: hiddenCount })}
                    </span>
                  </button>
                )}
              </>
            )}
          </div>
          )}
        </div>
      </div>

      {showDropAfter && <DropIndicator position="bottom" />}
    </section>
  );
}, (prev, next) => {
  if (
    prev.project !== next.project ||
    prev.disambiguator !== next.disambiguator ||
    prev.isActiveProject !== next.isActiveProject ||
    prev.revealRequest !== next.revealRequest ||
    prev.showReasons !== next.showReasons ||
    prev.connected !== next.connected ||
    prev.canMoveUp !== next.canMoveUp ||
    prev.canMoveDown !== next.canMoveDown ||
    prev.showMoveActions !== next.showMoveActions ||
    prev.isDragged !== next.isDragged ||
    prev.showDropBefore !== next.showDropBefore ||
    prev.showDropAfter !== next.showDropAfter ||
    prev.isSessionDropTarget !== next.isSessionDropTarget ||
    prev.draggedSessionId !== next.draggedSessionId ||
    Boolean(prev.onOpenAutomations) !== Boolean(next.onOpenAutomations) ||
    Boolean(prev.onToggleAutopilot) !== Boolean(next.onToggleAutopilot) ||
    prev.autopilotOn !== next.autopilotOn ||
    prev.autopilotDraining !== next.autopilotDraining ||
    prev.autopilotUnavailable !== next.autopilotUnavailable ||
    Boolean(prev.onCleanProjectSessions) !== Boolean(next.onCleanProjectSessions) ||
    Boolean(prev.onStopSession) !== Boolean(next.onStopSession) ||
    Boolean(prev.onStopSessionAll) !== Boolean(next.onStopSessionAll) ||
    Boolean(prev.onArchiveOtherSessions) !== Boolean(next.onArchiveOtherSessions) ||
    prev.sessions.length !== next.sessions.length
  ) {
    return false;
  }
  for (let i = 0; i < prev.sessions.length; i++) {
    if (prev.sessions[i] !== next.sessions[i]) return false;
  }
  if (prev.activeSessionId !== next.activeSessionId) {
    for (let i = 0; i < next.sessions.length; i++) {
      const sid = next.sessions[i]!.id;
      if (sid === prev.activeSessionId || sid === next.activeSessionId) {
        return false;
      }
    }
  }
  if (prev.revealedSessionId !== next.revealedSessionId) {
    for (let i = 0; i < next.sessions.length; i++) {
      const sid = next.sessions[i]!.id;
      if (sid === prev.revealedSessionId || sid === next.revealedSessionId) {
        return false;
      }
    }
  }
  if (prev.waitingSessionIds !== next.waitingSessionIds) {
    for (let i = 0; i < next.sessions.length; i++) {
      const sid = next.sessions[i]!.id;
      if (prev.waitingSessionIds.has(sid) !== next.waitingSessionIds.has(sid)) {
        return false;
      }
    }
  }
  if (prev.attentionBySession !== next.attentionBySession) {
    for (let i = 0; i < next.sessions.length; i++) {
      const sid = next.sessions[i]!.id;
      if (!sameItems(prev.attentionBySession?.get(sid), next.attentionBySession?.get(sid))) {
        return false;
      }
    }
  }
  if (prev.sessionTitles !== next.sessionTitles) {
    for (let i = 0; i < next.sessions.length; i++) {
      const sid = next.sessions[i]!.id;
      if (prev.sessionTitles[sid] !== next.sessionTitles[sid]) {
        return false;
      }
    }
  }
  return true;
});
