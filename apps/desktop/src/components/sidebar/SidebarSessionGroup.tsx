import type { AttentionItem } from "@mira/ui-api";
import { Bot } from "lucide-react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { sessionLane, type SessionWithSubagents } from "../../lib/project-status.ts";
import { describeWaitReason } from "../../lib/session-wait-reason.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import type { SessionSummary } from "../../store/session-store.ts";
import { DisclosurePresence } from "../ui/disclosure.tsx";
import { SessionRunningBackdrop, StatusDot } from "../ui/status-dot.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { SessionRow, type PinnedMoveActions } from "./SessionRow.tsx";
import { SessionWaitLine } from "./SessionWaitLine.tsx";

/** Shared by the pinned section and every project list, so a thread behaves the same in both. */
export interface SidebarSessionListProps {
  readonly waitingSessionIds: ReadonlySet<string>;
  /** Unresolved attention items of each waiting thread. */
  readonly attentionBySession?: ReadonlyMap<string, readonly AttentionItem[]>;
  readonly activeSessionId: string | null;
  readonly revealedSessionId?: string | null;
  readonly showReasons?: boolean;
  readonly sessionTitles: Record<string, string>;
  readonly draggedSessionId?: string | null;
  readonly onSessionPointerDown?: (
    session: SessionSummary,
    title: string,
    e: ReactPointerEvent<HTMLLIElement>,
  ) => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onRenameSession: (sessionId: string, title: string) => void;
  readonly onTogglePinSession: (sessionId: string) => void;
  readonly onStopSession?: (sessionId: string) => void;
  readonly onStopSessionAll?: (sessionId: string) => void;
  readonly onArchiveSession: (sessionId: string) => void;
  readonly onArchiveOtherSessions?: (keepSessionId: string) => void;
  readonly onDisposeSession: (sessionId: string) => void;
}

export interface SidebarSessionGroupProps {
  readonly group: SessionWithSubagents<SessionSummary>;
  readonly list: SidebarSessionListProps;
  readonly childrenExpanded: boolean;
  readonly onToggleChildren: () => void;
  readonly otherCleanableCount: number;
  /** Pinned section only: which project the thread belongs to. */
  readonly projectLabel?: string;
  readonly pinnedMove?: PinnedMoveActions;
  readonly dropLine?: "before" | "after" | null;
  readonly rowRef?: (el: HTMLLIElement | null) => void;
}

/** One root thread row plus its collapsible subagent list. */
export function SidebarSessionGroup({
  group,
  list,
  childrenExpanded,
  onToggleChildren,
  otherCleanableCount,
  projectLabel,
  pinnedMove,
  dropLine = null,
  rowRef,
}: SidebarSessionGroupProps) {
  const { t } = useTranslation();
  const { session, children } = group;
  const liveTeamMode = useAgentHubStore((s) => s.teamModeBySession[session.id]);
  const {
    waitingSessionIds,
    attentionBySession,
    activeSessionId,
    revealedSessionId = null,
    showReasons = false,
    sessionTitles,
    draggedSessionId = null,
    onSessionPointerDown,
    onSelectSession,
    onRenameSession,
    onTogglePinSession,
    onStopSession,
    onStopSessionAll,
    onArchiveSession,
    onArchiveOtherSessions,
    onDisposeSession,
  } = list;

  const hasActiveChild = children.some((c) => c.id === activeSessionId);
  const active = session.id === activeSessionId || (!childrenExpanded && hasActiveChild);
  const title = session.title ?? sessionTitles[session.id] ?? t("common.newThread");
  const hasRunningChild = children.some((c) => c.status === "running");
  const childWaiting = children.some((c) => sessionLane(c, waitingSessionIds) === "stuck");
  const isTeamMode = Boolean(liveTeamMode ? liveTeamMode.mode === "on" : session.teamMode);
  const ownItems = attentionBySession?.get(session.id) ?? [];
  const waitReason = describeWaitReason(
    childrenExpanded
      ? ownItems
      : [...ownItems, ...children.flatMap((c) => attentionBySession?.get(c.id) ?? [])],
    t,
  );

  return (
    <>
      <SessionRow
        session={session}
        title={title}
        active={active}
        revealed={revealedSessionId === session.id}
        showReasons={showReasons}
        needsApproval={waitingSessionIds.has(session.id) || (!childrenExpanded && childWaiting)}
        waitReason={waitReason}
        isTeamMode={isTeamMode}
        subagentCount={children.length}
        hasRunningSubagent={!childrenExpanded && hasRunningChild}
        subagentsExpanded={childrenExpanded}
        onToggleSubagents={children.length > 0 ? onToggleChildren : undefined}
        projectLabel={projectLabel}
        pinnedMove={pinnedMove}
        isDragged={draggedSessionId === session.id}
        showDropBefore={dropLine === "before"}
        showDropAfter={dropLine === "after"}
        rowRef={rowRef}
        onPointerDown={
          onSessionPointerDown ? (e) => onSessionPointerDown(session, title, e) : undefined
        }
        onSelect={() => onSelectSession(session.id)}
        onRename={(nextTitle) => onRenameSession(session.id, nextTitle)}
        onTogglePin={() => onTogglePinSession(session.id)}
        onStop={onStopSession ? () => onStopSession(session.id) : undefined}
        onStopAll={onStopSessionAll ? () => onStopSessionAll(session.id) : undefined}
        onArchive={() => onArchiveSession(session.id)}
        onArchiveOthers={
          onArchiveOtherSessions ? () => onArchiveOtherSessions(session.id) : undefined
        }
        otherCleanableCount={otherCleanableCount}
        onDispose={() => onDisposeSession(session.id)}
      />
      {children.length > 0 && (
        <li className={cn("list-none", !childrenExpanded && "!mt-0")}>
          <div className="ui-disclosure" data-open={childrenExpanded ? "true" : "false"}>
            <div className="ui-disclosure-inner" inert={!childrenExpanded || undefined}>
              <DisclosurePresence open={childrenExpanded}>
                <ul className="space-y-0.5 pt-0.5 pb-0.5 pl-4">
                  {children.slice(0, 40).map((child) => {
                    const childActive = child.id === activeSessionId;
                    const childTitle =
                      child.title ?? sessionTitles[child.id] ?? child.id.slice(0, 8);
                    const childLane = sessionLane(child, waitingSessionIds);
                    const childRunning = childLane === "running";
                    const childError = childLane === "problem";
                    const childItemWaiting = childLane === "stuck";
                    const childReason = describeWaitReason(
                      attentionBySession?.get(child.id) ?? [],
                      t,
                    );
                    return (
                      <li
                        key={child.id}
                        data-sidebar-session-id={child.id}
                        className="list-none"
                      >
                        <button
                          type="button"
                          data-sidebar-revealed={
                            revealedSessionId === child.id ? "true" : undefined
                          }
                          onClick={() => onSelectSession(child.id)}
                          className={cn(
                            "ui-row relative flex w-full cursor-pointer items-center gap-1.5 rounded-[6px] px-2 text-left text-[11.5px] transition-colors duration-[120ms]",
                            childReason ? "min-h-[40px] py-1" : "h-[26px]",
                            childActive
                              ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                              : childItemWaiting
                                ? "bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] text-[var(--fg)] hover:bg-[var(--hover)]"
                                : childRunning
                                  ? "text-[var(--fg)] hover:bg-[var(--hover)]"
                                  : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                          )}
                        >
                          {childRunning && !childItemWaiting && <SessionRunningBackdrop />}
                          <Bot
                            className={cn(
                              "relative z-[1] size-3 shrink-0",
                              childActive ? "text-[var(--tone-agent)]" : "text-[var(--fg-subtle)]",
                            )}
                            strokeWidth={1.5}
                          />
                          {childReason ? (
                            <Tooltip content={childReason} side="right">
                              <span className="relative z-[1] flex min-w-0 flex-1 flex-col">
                                <span className="truncate">{childTitle}</span>
                                <SessionWaitLine text={childReason} />
                              </span>
                            </Tooltip>
                          ) : (
                            <span className="relative z-[1] min-w-0 flex-1 truncate">
                              {childTitle}
                            </span>
                          )}
                          {(childRunning || childItemWaiting || childError) && (
                            <StatusDot
                              size="sm"
                              className="relative z-[1]"
                              tone={
                                childItemWaiting ? "waiting" : childRunning ? "running" : "error"
                              }
                            />
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </DisclosurePresence>
            </div>
          </div>
        </li>
      )}
    </>
  );
}
