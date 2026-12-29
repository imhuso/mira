import { copyText } from "../../lib/clipboard.ts";
import {
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  CalendarClock,
  ChevronRight,
  CircleDot,
  Copy,
  FolderDown,
  GitPullRequest,
  Link2,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Square,
  SquarePen,
  StickyNote,
  Trash2,
  Users,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { deliveryReasons, pendingWorkReasons } from "../../lib/delivery.ts";
import { sessionLane } from "../../lib/project-status.ts";
import { noteSingleLinePreview } from "../../lib/session-note.ts";
import { cn } from "../../lib/cn.ts";
import { isRemoteShell } from "../../lib/core-client.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { copySessionDeepLink } from "../../lib/app-navigator.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import {
  openExternalUrl,
  startThreadWithSameSettings,
} from "../../lib/project-actions.ts";
import {
  getSessionPullRequestLinks,
  getSessionSourceBindings,
  resolveSessionSourceFilterHint,
} from "../../lib/session-links.ts";

import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import {
  findRunningAutopilotForSession,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { useKeybindingsStore } from "../../store/keybindings-store.ts";
import { usePluginAppsStore } from "../../store/plugin-apps-store.ts";
import {
  useSessionStore,
  type SessionSummary,
} from "../../store/session-store.ts";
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
import { Kbd, Tooltip } from "../ui/tooltip.tsx";
import { AutopilotWheelIcon } from "../autopilot/AutopilotWheelIcon.tsx";
import { SessionWaitLine } from "./SessionWaitLine.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SessionRunningBackdrop, StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { formatFullTimestamp } from "../unattended/unattended-helpers.ts";

let closeOpenSwipeRow: (() => void) | null = null;
const SWIPE_ACTION_WIDTH = 56;
/** Row-level lane ignores the sidebar approval set; `needsApproval` carries that in. */
const EMPTY_WAITING: ReadonlySet<string> = new Set();

function SessionDropIndicator({
  sessionId,
  side,
}: {
  sessionId: string;
  side: "before" | "after";
}) {
  return (
    <div
      aria-hidden="true"
      data-session-drop-line={`${side}:${sessionId}`}
      className={cn(
        "pointer-events-none absolute inset-x-1 z-20 flex items-center",
        side === "before" ? "-top-[1px]" : "-bottom-[1px]",
      )}
    >
      <span className="size-1.5 shrink-0 rounded-full bg-[var(--brand)]" />
      <span className="h-[1.5px] flex-1 rounded-full bg-[var(--brand)]" />
    </div>
  );
}

export interface PinnedMoveActions {
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onMove: (delta: -1 | 1) => void;
}

export interface SessionRowProps {
  session: SessionSummary;
  title: string;
  active: boolean;
  revealed?: boolean;
  showReasons?: boolean;
  /** One line saying what the thread is waiting on the user for; takes over the subtitle. */
  waitReason?: string;
  needsApproval: boolean;
  teamAttentionCount?: number;
  isTeamMode?: boolean;
  subagentCount?: number;
  hasRunningSubagent?: boolean;
  subagentsExpanded?: boolean;
  onToggleSubagents?: () => void;
  /** Owning project, shown on rows of the pinned section. */
  projectLabel?: string;
  pinnedMove?: PinnedMoveActions;
  isDragged?: boolean;
  showDropBefore?: boolean;
  showDropAfter?: boolean;
  rowRef?: (el: HTMLLIElement | null) => void;
  onPointerDown?: (e: ReactPointerEvent<HTMLLIElement>) => void;
  onSelect: () => void;
  onRename: (nextTitle: string) => void;
  onTogglePin: () => void;
  onStop?: () => void;
  onStopAll?: () => void;
  onArchive: () => void;
  onArchiveOthers?: () => void;
  otherCleanableCount?: number;
  onDispose?: () => void;
}

export const SessionRow = memo(function SessionRow({
  session,
  title,
  active,
  revealed = false,
  showReasons = false,
  waitReason,
  needsApproval,
  teamAttentionCount: teamAttentionCountProp,
  isTeamMode = false,
  subagentCount = 0,
  hasRunningSubagent = false,
  subagentsExpanded = false,
  onToggleSubagents,
  projectLabel,
  pinnedMove,
  isDragged = false,
  showDropBefore = false,
  showDropAfter = false,
  rowRef,
  onPointerDown,
  onSelect,
  onRename,
  onTogglePin,
  onStop,
  onStopAll,
  onArchive,
  onArchiveOthers,
  otherCleanableCount = 0,
  onDispose,
}: SessionRowProps) {
  const { t, i18n } = useTranslation();
  const storeAttentionCount = useAgentHubStore((s) =>
    teamAttentionCountProp !== undefined
      ? teamAttentionCountProp
      : (s.attentionCountByRootSession[session.id] ?? 0),
  );
  const teamAttentionCount = teamAttentionCountProp ?? storeAttentionCount;
  const compact = useLayoutMode() === "compact";
  const slideRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const swipeRef = useRef({
    active: false,
    dragging: false,
    pointerId: -1,
    x0: 0,
    y0: 0,
    base: 0,
    offset: 0,
  });
  const swipeSuppressClickRef = useRef(false);
  const [swipeOpen, setSwipeOpen] = useState(false);
  const swipeWidth = (onDispose ? 3 : 2) * SWIPE_ACTION_WIDTH;
  const applySwipe = useCallback((offset: number, animate: boolean) => {
    const slide = slideRef.current;
    const panel = panelRef.current;
    if (!slide || !panel) return;
    slide.style.transition = animate
      ? "transform 180ms cubic-bezier(0.2,0,0,1)"
      : "none";
    slide.style.transform = offset === 0 ? "" : `translateX(${offset}px)`;
    panel.style.transition = animate
      ? "width 180ms cubic-bezier(0.2,0,0,1)"
      : "none";
    panel.style.width = `${-offset}px`;
    swipeRef.current.offset = offset;
  }, []);
  const closeSwipe = useCallback(() => {
    applySwipe(0, true);
    setSwipeOpen(false);
    if (closeOpenSwipeRow === closeSwipe) closeOpenSwipeRow = null;
  }, [applySwipe]);
  useEffect(() => {
    return () => {
      if (closeOpenSwipeRow === closeSwipe) closeOpenSwipeRow = null;
    };
  }, [closeSwipe]);
  const isAutopilotActive = useAutopilotStore(
    (s) => findRunningAutopilotForSession(s.byCwd, session.id) !== null,
  );
  const handleSwipeDown = (e: ReactPointerEvent<HTMLLIElement>) => {
    onPointerDown?.(e);
    if (e.pointerType === "mouse") return;
    if ((e.target as HTMLElement).closest("[data-swipe-actions]")) return;
    const st = swipeRef.current;
    st.active = true;
    st.dragging = false;
    st.pointerId = e.pointerId;
    st.x0 = e.clientX;
    st.y0 = e.clientY;
    st.base = st.offset;
  };
  const handleSwipeMove = (e: ReactPointerEvent<HTMLLIElement>) => {
    const st = swipeRef.current;
    if (!st.active || e.pointerId !== st.pointerId) return;
    const dx = e.clientX - st.x0;
    const dy = e.clientY - st.y0;
    if (!st.dragging) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
        st.active = false;
        return;
      }
      if (Math.abs(dx) < 8 || Math.abs(dx) <= Math.abs(dy)) return;
      st.dragging = true;
      if (closeOpenSwipeRow && closeOpenSwipeRow !== closeSwipe) {
        closeOpenSwipeRow();
      }
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    applySwipe(Math.min(0, Math.max(-swipeWidth, st.base + dx)), false);
  };
  const handleSwipeEnd = (e: ReactPointerEvent<HTMLLIElement>) => {
    const st = swipeRef.current;
    if (!st.active || e.pointerId !== st.pointerId) return;
    st.active = false;
    if (!st.dragging) return;
    st.dragging = false;
    swipeSuppressClickRef.current = true;
    setTimeout(() => {
      swipeSuppressClickRef.current = false;
    }, 0);
    const open = st.offset < -swipeWidth / 2;
    applySwipe(open ? -swipeWidth : 0, true);
    setSwipeOpen(open);
    if (open) closeOpenSwipeRow = closeSwipe;
    else if (closeOpenSwipeRow === closeSwipe) closeOpenSwipeRow = null;
  };
  const handleSwipeClick = (e: ReactMouseEvent<HTMLLIElement>) => {
    if ((e.target as HTMLElement).closest("[data-swipe-actions]")) return;
    if (swipeSuppressClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
    } else if (swipeRef.current.offset !== 0) {
      e.preventDefault();
      e.stopPropagation();
      closeSwipe();
    }
  };
  const runSwipeAction = (action: () => void) => {
    closeSwipe();
    action();
  };
  const globalRuntimeId = useSessionStore((s) => s.runtimeId);
  const runtimes = useSessionStore((s) => s.runtimes);
  const archiveShortcut = useKeybindingsStore((s) => s.bindings.archiveSession);
  const archiveShortcutDisplay = formatKeybindingDisplay(archiveShortcut);
  const pinShortcut = useKeybindingsStore((s) => s.bindings.pinSession);
  const pinShortcutDisplay = formatKeybindingDisplay(pinShortcut);
  const prefetchSessionHistory = useSessionStore(
    (s) => s.prefetchSessionHistory,
  );
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (prefetchTimerRef.current !== null) {
        clearTimeout(prefetchTimerRef.current);
      }
    },
    [],
  );
  const handlePointerEnter = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      clearTimeout(prefetchTimerRef.current);
    }
    prefetchTimerRef.current = setTimeout(() => {
      prefetchTimerRef.current = null;
      prefetchSessionHistory(session.id);
    }, 150);
  }, [prefetchSessionHistory, session.id]);
  const handlePointerLeave = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  }, []);
  const [menuOpen, setMenuOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(title);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const anyMenuOpen = menuOpen || contextOpen;

  const automationId =
    typeof session.metadata?.automationId === "string"
      ? session.metadata.automationId
      : undefined;
  const automationName =
    typeof session.metadata?.automationName === "string" &&
    session.metadata.automationName.trim().length > 0
      ? session.metadata.automationName.trim()
      : automationId;

  const sessionRuntimeEntry =
    session.runtimeId &&
    globalRuntimeId &&
    session.runtimeId !== globalRuntimeId
      ? runtimes.find((r) => r.id === session.runtimeId)
      : undefined;
  const sessionRuntimeAvailable =
    runtimes.length === 0
      ? true
      : sessionRuntimeEntry
        ? sessionRuntimeEntry.state === "ready" ||
          sessionRuntimeEntry.state === "outdated"
        : false;
  // Healthy model-driven runtimes stay visually identical to default sessions;
  // only surface a sidebar indicator when the session's bound runtime is unavailable.
  const showRuntimeBadge = Boolean(
    session.runtimeId &&
      globalRuntimeId &&
      session.runtimeId !== globalRuntimeId &&
      !sessionRuntimeAvailable,
  );
  const runtimeBadgeLabel = showRuntimeBadge
    ? (sessionRuntimeEntry?.label ?? session.runtimeId)
    : undefined;

  useEffect(() => {
    if (!renaming) {
      return;
    }
    setRenameDraft(title);
    const frame = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [renaming, title]);

  const commitRename = () => {
    const trimmed = renameDraft.trim();
    if (trimmed && trimmed !== title) {
      onRename(trimmed);
    }
    setRenaming(false);
  };

  const copySessionId = () => {
    void copyText(session.id)
      .then(() => {
        toast.success(
          t("common.copied"),
          { id: "clipboard-copy", durationMs: 2000 },
        );
      })
      .catch(() => {});
  };

  if (renaming) {
    return (
      <li
        data-sidebar-session-id={session.id}
        className="flex h-8 pointer-coarse:h-11 items-center px-2"
      >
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
          className="ui-input !h-6.5 min-w-0 flex-1 rounded-[6px] px-2 text-[12.5px]"
        />
      </li>
    );
  }

  const lane = sessionLane(session, EMPTY_WAITING);
  const boundSources = getSessionSourceBindings(session);
  const boundPrs = getSessionPullRequestLinks(session);
  const openBoundSource = (source: (typeof boundSources)[number]) => {
    onSelect();
    const store = usePluginAppsStore.getState();
    if (source.kind === "github-auto-start" || source.itemId === "auto") {
      store.openPage(source.pageId);
    } else {
      store.requestOpenItem(
        source.pageId,
        source.itemId,
        resolveSessionSourceFilterHint(source),
      );
    }
  };
  // needsApproval is driven by useAttentionStore items for this session or its collapsed subagents.
  const isStuck = needsApproval || teamAttentionCount > 0;
  const isRunning = !isStuck && (lane === "running" || hasRunningSubagent);
  const markTone: StatusTone | null = isStuck
    ? "waiting"
    : isRunning
      ? "running"
      : lane === "problem"
        ? "error"
        : lane === "wrapping"
          ? "idle"
          : lane === "done"
            ? "done"
            : null;
  const markReasons =
    lane === "wrapping" || lane === "problem"
      ? [
          ...(session.delivery ? deliveryReasons(t, session.delivery) : []),
          ...(session.pendingWork ? pendingWorkReasons(t, session.pendingWork) : []),
        ]
      : [];
  const hasStatusDot = markTone !== null;
  const hasSubagentToggle = subagentCount > 0 && Boolean(onToggleSubagents);
  const showStaticTeamBadge = isTeamMode && !hasSubagentToggle;
  const subagentToggleLabel = subagentsExpanded
    ? t("sidebar.collapseSubagents", { count: subagentCount })
    : isTeamMode
      ? t("sidebar.teamSubagentsExpand", { count: subagentCount })
      : t("sidebar.subagentsExpand", { count: subagentCount });
  // The pinned section says "pinned" already; the icon only helps inside a project list.
  const showPinIcon = Boolean(session.pinned) && projectLabel === undefined;
  const idleMaskClass =
    projectLabel !== undefined
      ? ""
      : runtimeBadgeLabel
        ? showPinIcon || hasStatusDot
          ? "[mask-image:linear-gradient(to_right,black_calc(100%-58px),transparent_calc(100%-48px))]"
          : "[mask-image:linear-gradient(to_right,black_calc(100%-38px),transparent_calc(100%-28px))]"
        : showPinIcon && hasStatusDot
          ? "[mask-image:linear-gradient(to_right,black_calc(100%-40px),transparent_calc(100%-30px))]"
          : showPinIcon || hasStatusDot
            ? "[mask-image:linear-gradient(to_right,black_calc(100%-26px),transparent_calc(100%-18px))]"
            : "";
  // Keeps the project name clear of the trailing marks instead of fading under them.
  const trailingReserve =
    (hasStatusDot ? 20 : 0) +
    (teamAttentionCount > 0 ? 23 : 0) +
    (session.note ? 18 : 0) +
    (runtimeBadgeLabel ? 34 : 0);
  const titleLine =
    projectLabel === undefined ? (
      <span className="block truncate">{title}</span>
    ) : (
      <span
        className="flex min-w-0 items-baseline gap-2 pr-[var(--row-trailing)] [@media(hover:none)]:pr-9"
        style={{ "--row-trailing": `${trailingReserve}px` } as CSSProperties}
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span
          data-session-project-label="true"
          className="max-w-[40%] shrink-0 truncate text-[11px] font-normal text-[var(--fg-subtle)]"
        >
          {projectLabel}
        </span>
      </span>
    );

  return (
    <ContextMenu onOpenChange={setContextOpen}>
      <ContextMenuTrigger asChild>
        <li
          ref={rowRef}
          data-sidebar-session-id={session.id}
          data-sidebar-revealed={revealed ? "true" : undefined}
          onPointerDown={compact ? handleSwipeDown : onPointerDown}
          onPointerMove={compact ? handleSwipeMove : undefined}
          onPointerUp={compact ? handleSwipeEnd : undefined}
          onPointerCancel={compact ? handleSwipeEnd : undefined}
          onClickCapture={compact ? handleSwipeClick : undefined}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
          style={compact ? { touchAction: "pan-y" } : undefined}
          className={cn(
            "group relative flex items-center rounded-[7px] text-[12.5px] tracking-[-0.005em] ui-row transition-opacity duration-[120ms]",
            showReasons || waitReason
              ? "min-h-[44px] py-1 pointer-coarse:min-h-[48px]"
              : "h-8 pointer-coarse:h-11",
            compact && "overflow-hidden",
            isDragged && "opacity-40",
            active
              ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
              : anyMenuOpen
                ? "bg-[var(--selected)] text-[var(--fg)]"
                : isStuck
                  ? "bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] text-[var(--fg)]"
                  : isRunning || lane === "problem"
                    ? "text-[var(--fg)]"
                    : "text-[var(--fg-muted)]",
          )}
        >
          <div
            ref={slideRef}
            className={compact ? "relative flex h-full w-full items-center" : "contents"}
          >
          {isRunning && <SessionRunningBackdrop />}
          {showDropBefore && <SessionDropIndicator sessionId={session.id} side="before" />}
          {showDropAfter && <SessionDropIndicator sessionId={session.id} side="after" />}
          {hasSubagentToggle && (
            <Tooltip content={subagentToggleLabel} side="top">
              <button
                type="button"
                data-no-session-drag
                data-session-subagents-toggle="true"
                aria-expanded={subagentsExpanded}
                aria-label={subagentToggleLabel}
                onClick={onToggleSubagents}
                className={cn(
                  "relative z-[1] ml-1.5 inline-flex h-[18px] shrink-0 cursor-pointer items-center gap-0.5 rounded-[5px] px-1 text-[10.5px] font-medium leading-none tabular-nums text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
                  subagentsExpanded
                    ? "bg-[var(--selected)] text-[var(--fg)]"
                    : "bg-[var(--hover)] hover:bg-[var(--selected)]",
                )}
              >
                <Users className="size-3 shrink-0" strokeWidth={1.5} />
                <span>{subagentCount}</span>
                <ChevronRight
                  className={cn(
                    "size-2.5 shrink-0 opacity-75 transition-transform duration-[160ms] ease-[var(--ease)]",
                    subagentsExpanded && "rotate-90",
                  )}
                  strokeWidth={1.75}
                />
              </button>
            </Tooltip>
          )}
          <button
            type="button"
            onClick={onSelect}
            aria-current={active ? "page" : undefined}
            className={cn(
              "relative z-[1] flex h-full min-w-0 flex-1 cursor-pointer items-center rounded-[7px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
              hasSubagentToggle || showStaticTeamBadge
                ? "pl-1.5 pr-2"
                : "px-2",
            )}
          >
            {showStaticTeamBadge && (
              <Tooltip content={t("sidebar.teamModeEnabled")} side="top">
                <span
                  data-session-team-badge="true"
                  className="mr-1.5 inline-flex h-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[var(--hover)] px-1 text-[var(--fg-muted)]"
                >
                  <Users className="size-3 shrink-0" strokeWidth={1.5} />
                </span>
              </Tooltip>
            )}
            {isAutopilotActive && (
              <Tooltip content={t("autopilot.sessionBadgeTooltip")} side="top">
                <span
                  data-session-autopilot-badge="true"
                  className="mr-1.5 inline-flex shrink-0 items-center"
                >
                  <AutopilotWheelIcon active className="size-3.5" />
                </span>
              </Tooltip>
            )}
            {automationId && (
              <Tooltip
                content={t("automations.sessionBadgeTooltip", {
                  name: automationName ?? "",
                })}
                side="top"
              >
                <span
                  data-session-automation-badge="true"
                  className="mr-1.5 inline-flex h-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[var(--hover)] px-1 text-[var(--fg-muted)]"
                >
                  <CalendarClock className="size-3 shrink-0" strokeWidth={1.5} />
                </span>
              </Tooltip>
            )}
            {session.archived && (
              <Tooltip content={t("sidebar.archivedBadgeTooltip")} side="top">
                <span
                  data-session-archived-badge="true"
                  className="mr-1.5 inline-flex h-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[var(--hover)] px-1 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]"
                >
                  {t("sidebar.archived")}
                </span>
              </Tooltip>
            )}
            <span
              className={cn(
                "min-w-0 flex-1 transition-[mask-image] duration-[120ms] [@media(hover:none)]:[mask-image:linear-gradient(to_right,black_calc(100%-36px),transparent_calc(100%-28px))]",
                showReasons || waitReason ? "flex flex-col gap-0.5" : "truncate",
                anyMenuOpen
                  ? "[mask-image:linear-gradient(to_right,black_calc(100%-52px),transparent_calc(100%-44px))]"
                  : cn(
                      idleMaskClass,
                      "group-hover:[mask-image:linear-gradient(to_right,black_calc(100%-52px),transparent_calc(100%-44px))] group-focus-within:[mask-image:linear-gradient(to_right,black_calc(100%-52px),transparent_calc(100%-44px))]",
                    ),
              )}
            >
              {!anyMenuOpen && !isDragged ? (
                <Tooltip
                  rich
                  side="right"
                  content={
                    <div className="max-w-[280px] space-y-0.5">
                      <div className="font-medium break-words">{title}</div>
                      {waitReason && <div className="break-words">{waitReason}</div>}
                      <div className="text-[var(--fg-muted)] tabular-nums">
                        {t("sidebar.sessionStartedAt", {
                          time: formatFullTimestamp(session.createdAt, i18n.language),
                        })}
                      </div>
                      {session.lastActiveAt &&
                        session.lastActiveAt !== session.createdAt && (
                          <div className="text-[var(--fg-muted)] tabular-nums">
                            {t("sidebar.sessionLastActiveAt", {
                              time: formatFullTimestamp(
                                session.lastActiveAt,
                                i18n.language,
                              ),
                            })}
                          </div>
                        )}
                    </div>
                  }
                >
                  {titleLine}
                </Tooltip>
              ) : (
                titleLine
              )}
              {waitReason && <SessionWaitLine text={waitReason} />}
              {!waitReason && showReasons && (() => {
                const subtitleText = session.note
                  ? noteSingleLinePreview(session.note)
                  : session.delivery
                    ? deliveryReasons(t, session.delivery).join(" · ")
                    : "";
                if (!subtitleText) return null;
                return (
                  <span className="flex min-w-0 items-center gap-1 text-[11px] font-normal leading-[15px] text-[var(--fg-muted)]">
                    {session.note && (
                      <StickyNote
                        className="size-3 shrink-0 text-[var(--brand)]"
                        strokeWidth={1.5}
                        aria-hidden
                      />
                    )}
                    <span className="truncate">{subtitleText}</span>
                  </span>
                );
              })()}
            </span>
          </button>

          {/* Idle trailing indicator (runtime badge + note icon + subtle outline pin + status) */}
          <div
            className={cn(
              "pointer-events-none absolute right-2 z-[2] flex items-center gap-1.5 transition-opacity duration-[120ms] [@media(hover:none)]:opacity-0",
              anyMenuOpen
                ? "opacity-0"
                : "opacity-100 group-hover:opacity-0 group-focus-within:opacity-0",
            )}
          >
            {runtimeBadgeLabel && (
              <span className="shrink-0 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
                {runtimeBadgeLabel}
              </span>
            )}
            {session.note && (
              <Tooltip
                rich
                side="right"
                content={
                  <div className="max-w-[320px] space-y-1">
                    <div className="flex items-center gap-1.5 font-medium">
                      <span>{t("sessionNote.title")}</span>
                      <span className="text-[10.5px] font-normal text-[var(--fg-muted)]">
                        {session.note.author === "agent"
                          ? t("sessionNote.authorAgent")
                          : t("sessionNote.authorUser")}
                      </span>
                    </div>
                    <p className="line-clamp-[12] whitespace-pre-wrap break-words text-[var(--fg-muted)]">
                      {session.note.text}
                    </p>
                  </div>
                }
              >
                <span
                  aria-label={t("sessionNote.title")}
                  className="pointer-events-auto inline-flex shrink-0 text-[var(--brand)]"
                >
                  <StickyNote className="size-3" strokeWidth={1.5} aria-hidden />
                </span>
              </Tooltip>
            )}
            {showPinIcon && (
              <Pin
                aria-label={t("sidebar.pin")}
                className="size-3 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
              />
            )}
            {teamAttentionCount > 0 && (
              <Tooltip
                content={t("agentHub.attentionSummaryBanner", {
                  count: teamAttentionCount,
                })}
                side="right"
              >
                <span
                  data-testid="session-team-attention-count"
                  className="pointer-events-auto inline-flex h-[17px] min-w-[17px] shrink-0 items-center justify-center rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] px-1 text-[10.5px] font-medium leading-none tabular-nums text-[var(--warning)]"
                >
                  {teamAttentionCount}
                </span>
              </Tooltip>
            )}
            {markTone && (
              <Tooltip
                rich
                side="right"
                content={
                  <div className="max-w-[260px] space-y-0.5">
                    <div className="font-medium">
                      {t(`sidebar.lane.${isStuck ? "stuck" : isRunning ? "running" : lane}`)}
                    </div>
                    {markReasons.map((r) => (
                      <div key={r} className="text-[var(--fg-muted)]">
                        {r}
                      </div>
                    ))}
                  </div>
                }
              >
                <span className="pointer-events-auto inline-flex">
                  <StatusDot tone={markTone} />
                </span>
              </Tooltip>
            )}
          </div>

          {/* Hover / menu-open quick actions: More · Archive (rightmost edge) */}
          <div
            data-no-session-drag
            className={cn(
              "absolute right-1 z-[2] flex items-center gap-0.5 transition-opacity duration-[120ms]",
              anyMenuOpen
                ? "opacity-100"
                : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100",
              "touch-reveal",
            )}
          >
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <IconButton
                  small
                  label={t("sidebar.moreActions")}
                >
                  <MoreHorizontal strokeWidth={1.5} />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                side="bottom"
                align="end"
                sideOffset={4}
                className="w-48"
              >
                <DropdownMenuItem onSelect={() => startThreadWithSameSettings(session)}>
                  <SquarePen className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span className="flex-1">{t("sidebar.newThreadSameSettings")}</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setRenaming(true)}>
                  <Pencil className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span className="flex-1">{t("sidebar.renameThread")}</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onTogglePin}>
                  {session.pinned ? (
                    <PinOff className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  ) : (
                    <Pin className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  )}
                  <span className="flex-1">
                    {session.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
                  </span>
                  {active && <Kbd>{pinShortcutDisplay}</Kbd>}
                </DropdownMenuItem>
                {pinnedMove && (
                  <>
                    <DropdownMenuItem
                      disabled={!pinnedMove.canMoveUp}
                      onSelect={() => pinnedMove.onMove(-1)}
                    >
                      <ArrowUp className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                      <span className="flex-1">{t("sidebar.movePinnedUp")}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={!pinnedMove.canMoveDown}
                      onSelect={() => pinnedMove.onMove(1)}
                    >
                      <ArrowDown className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                      <span className="flex-1">{t("sidebar.movePinnedDown")}</span>
                    </DropdownMenuItem>
                  </>
                )}
                <DropdownMenuSeparator />
                {boundSources.slice(0, 6).map((src) => (
                  <DropdownMenuItem
                    key={`${src.pageId}:${src.itemId}`}
                    onSelect={() => openBoundSource(src)}
                  >
                    <CircleDot className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                    <span className="flex-1 truncate">
                      {t("sidebar.openBoundIssue", { label: src.label })}
                    </span>
                  </DropdownMenuItem>
                ))}
                {boundPrs.slice(0, 6).map((pr) => (
                  <DropdownMenuItem
                    key={pr.url}
                    onSelect={() => void openExternalUrl(pr.url)}
                  >
                    <GitPullRequest className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                    <span className="flex-1 truncate">
                      {t("sidebar.openBoundPr", { number: pr.number })}
                    </span>
                  </DropdownMenuItem>
                ))}
                {(boundSources.length > 0 || boundPrs.length > 0) && (
                  <DropdownMenuSeparator />
                )}
                {!isRemoteShell() && (session.worktree?.path || session.cwd) && (
                  <>
                    <OpenInControl
                      targetPath={session.worktree?.path ?? session.cwd}
                      targetKind={session.worktree?.path ? "worktree" : "project"}
                      worktreeBranch={session.worktree?.branch}
                      variant="dropdown-sub"
                    />
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuItem onSelect={copySessionId}>
                  <Copy className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span className="flex-1">{t("sidebar.copyThreadId")}</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {session.status === "running" && onStop && (
                  <DropdownMenuItem onSelect={onStop}>
                    <Square className="size-3 fill-current text-[var(--fg-muted)]" strokeWidth={1.5} />
                    <span className="flex-1">{t("sidebar.stopThread")}</span>
                  </DropdownMenuItem>
                )}
                {hasRunningSubagent && onStopAll && (
                  <DropdownMenuItem onSelect={onStopAll}>
                    <Square className="size-3 fill-current text-[var(--fg-muted)]" strokeWidth={1.5} />
                    <span className="flex-1">{t("sidebar.stopThreadAndAgents")}</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={onArchive}>
                  <FolderDown className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span className="flex-1">{t("sidebar.archive")}</span>
                  {active && <Kbd>{archiveShortcutDisplay}</Kbd>}
                </DropdownMenuItem>
                {onArchiveOthers && otherCleanableCount > 0 && (
                  <DropdownMenuItem onSelect={onArchiveOthers}>
                    <FolderDown className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
                    <span className="flex-1">{t("sidebar.archiveOtherThreads")}</span>
                    <span className="tabular-nums text-[11px] text-[var(--fg-subtle)]">
                      {otherCleanableCount}
                    </span>
                  </DropdownMenuItem>
                )}
                {onDispose && (
                  <DropdownMenuItem danger onSelect={onDispose}>
                    <Trash2 strokeWidth={1.5} />
                    <span className="flex-1">{t("sidebar.deleteThread")}</span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            {!compact && (
              <IconButton
                small
                label={t("sidebar.archiveConversation")}
                shortcut={active ? archiveShortcutDisplay : undefined}
                onClick={onArchive}
              >
                <FolderDown strokeWidth={1.5} />
              </IconButton>
            )}
          </div>
          </div>
          {compact && (
            <div
              ref={panelRef}
              data-swipe-actions
              aria-hidden={!swipeOpen || undefined}
              inert={!swipeOpen || undefined}
              className="absolute inset-y-0 right-0 z-[3] w-0 overflow-hidden rounded-r-[7px]"
            >
              <div
                className="flex h-full items-stretch"
                style={{ width: swipeWidth }}
              >
                <button
                  type="button"
                  onClick={() => runSwipeAction(onTogglePin)}
                  className="flex flex-1 cursor-pointer items-center justify-center bg-[var(--selected)] text-[var(--fg)] focus-visible:outline-none"
                  aria-label={session.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
                >
                  {session.pinned ? (
                    <PinOff className="size-4" strokeWidth={1.5} />
                  ) : (
                    <Pin className="size-4" strokeWidth={1.5} />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => runSwipeAction(onArchive)}
                  className="flex flex-1 cursor-pointer items-center justify-center bg-[var(--accent)] text-[var(--accent-fg,#fff)] focus-visible:outline-none"
                  aria-label={t("sidebar.archive")}
                >
                  <FolderDown className="size-4" strokeWidth={1.5} />
                </button>
                {onDispose && (
                  <button
                    type="button"
                    onClick={() => runSwipeAction(onDispose)}
                    className="flex flex-1 cursor-pointer items-center justify-center bg-[var(--danger)]/15 text-[var(--danger)] focus-visible:outline-none"
                    aria-label={t("sidebar.deleteThread")}
                  >
                    <Trash2 className="size-4" strokeWidth={1.5} />
                  </button>
                )}
              </div>
            </div>
          )}
        </li>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-48">
        <ContextMenuItem onSelect={() => startThreadWithSameSettings(session)}>
          <SquarePen strokeWidth={1.5} />
          <span className="flex-1">{t("sidebar.newThreadSameSettings")}</span>
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => setRenaming(true)}>
          <Pencil strokeWidth={1.5} />
          <span className="flex-1">{t("sidebar.renameThread")}</span>
        </ContextMenuItem>
        <ContextMenuItem onSelect={onTogglePin}>
          {session.pinned ? <PinOff strokeWidth={1.5} /> : <Pin strokeWidth={1.5} />}
          <span className="flex-1">
            {session.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
          </span>
          {active && <Kbd>{pinShortcutDisplay}</Kbd>}
        </ContextMenuItem>
        {pinnedMove && (
          <>
            <ContextMenuItem
              disabled={!pinnedMove.canMoveUp}
              onSelect={() => pinnedMove.onMove(-1)}
            >
              <ArrowUp strokeWidth={1.5} />
              <span className="flex-1">{t("sidebar.movePinnedUp")}</span>
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!pinnedMove.canMoveDown}
              onSelect={() => pinnedMove.onMove(1)}
            >
              <ArrowDown strokeWidth={1.5} />
              <span className="flex-1">{t("sidebar.movePinnedDown")}</span>
            </ContextMenuItem>
          </>
        )}
        <ContextMenuSeparator />
        {boundSources.slice(0, 6).map((src) => (
          <ContextMenuItem
            key={`${src.pageId}:${src.itemId}`}
            onSelect={() => openBoundSource(src)}
          >
            <CircleDot strokeWidth={1.5} />
            <span className="flex-1 truncate">
              {t("sidebar.openBoundIssue", { label: src.label })}
            </span>
          </ContextMenuItem>
        ))}
        {boundPrs.slice(0, 6).map((pr) => (
          <ContextMenuItem
            key={pr.url}
            onSelect={() => void openExternalUrl(pr.url)}
          >
            <GitPullRequest strokeWidth={1.5} />
            <span className="flex-1 truncate">
              {t("sidebar.openBoundPr", { number: pr.number })}
            </span>
          </ContextMenuItem>
        ))}
        {(boundSources.length > 0 || boundPrs.length > 0) && (
          <ContextMenuSeparator />
        )}
        {!compact && (session.worktree?.path || session.cwd) && (
          <>
            <OpenInControl
              targetPath={session.worktree?.path ?? session.cwd}
              targetKind={session.worktree?.path ? "worktree" : "project"}
              worktreeBranch={session.worktree?.branch}
              variant="context-sub"
            />
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuItem onSelect={() => void copySessionDeepLink(session.id)}>
          <Link2 strokeWidth={1.5} />
          <span className="flex-1">{t("sidebar.copyThreadLink")}</span>
        </ContextMenuItem>
        <ContextMenuItem onSelect={copySessionId}>
          <Copy strokeWidth={1.5} />
          <span className="flex-1">{t("sidebar.copyThreadId")}</span>
        </ContextMenuItem>
        <ContextMenuSeparator />
        {session.status === "running" && onStop && (
          <ContextMenuItem onSelect={onStop}>
            <Square className="size-3 fill-current" strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.stopThread")}</span>
          </ContextMenuItem>
        )}
        {hasRunningSubagent && onStopAll && (
          <ContextMenuItem onSelect={onStopAll}>
            <Square className="size-3 fill-current" strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.stopThreadAndAgents")}</span>
          </ContextMenuItem>
        )}
        {session.archived ? (
          <ContextMenuItem onSelect={() => void useSessionStore.getState().unarchiveSession(session.id, { activate: false })}>
            <ArchiveRestore strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.unarchive")}</span>
            {active && <Kbd>{archiveShortcutDisplay}</Kbd>}
          </ContextMenuItem>
        ) : (
          <ContextMenuItem onSelect={onArchive}>
            <FolderDown strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.archive")}</span>
            {active && <Kbd>{archiveShortcutDisplay}</Kbd>}
          </ContextMenuItem>
        )}
        {onArchiveOthers && otherCleanableCount > 0 && (
          <ContextMenuItem onSelect={onArchiveOthers}>
            <FolderDown strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.archiveOtherThreads")}</span>
            <span className="tabular-nums text-[11px] text-[var(--fg-subtle)]">
              {otherCleanableCount}
            </span>
          </ContextMenuItem>
        )}
        {onDispose && (
          <ContextMenuItem danger onSelect={onDispose}>
            <Trash2 strokeWidth={1.5} />
            <span className="flex-1">{t("sidebar.deleteThread")}</span>
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}, (prev, next) => (
  prev.session === next.session &&
  prev.title === next.title &&
  prev.active === next.active &&
  prev.revealed === next.revealed &&
  prev.showReasons === next.showReasons &&
  prev.needsApproval === next.needsApproval &&
  prev.waitReason === next.waitReason &&
  prev.teamAttentionCount === next.teamAttentionCount &&
  prev.isTeamMode === next.isTeamMode &&
  prev.subagentCount === next.subagentCount &&
  prev.hasRunningSubagent === next.hasRunningSubagent &&
  prev.subagentsExpanded === next.subagentsExpanded &&
  prev.isDragged === next.isDragged &&
  prev.showDropBefore === next.showDropBefore &&
  prev.showDropAfter === next.showDropAfter &&
  prev.projectLabel === next.projectLabel &&
  prev.pinnedMove?.canMoveUp === next.pinnedMove?.canMoveUp &&
  prev.pinnedMove?.canMoveDown === next.pinnedMove?.canMoveDown &&
  prev.otherCleanableCount === next.otherCleanableCount &&
  Boolean(prev.onStop) === Boolean(next.onStop) &&
  Boolean(prev.onStopAll) === Boolean(next.onStopAll) &&
  Boolean(prev.onArchiveOthers) === Boolean(next.onArchiveOthers) &&
  Boolean(prev.onDispose) === Boolean(next.onDispose) &&
  Boolean(prev.onToggleSubagents) === Boolean(next.onToggleSubagents) &&
  Boolean(prev.onPointerDown) === Boolean(next.onPointerDown) &&
  Boolean(prev.rowRef) === Boolean(next.rowRef)
));
