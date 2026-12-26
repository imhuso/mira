import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { computeProjectActivity, type SessionWithSubagents } from "../../lib/project-status.ts";
import type { SessionDropAnchor } from "../../lib/session-drag.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import type { SessionSummary } from "../../store/session-store.ts";
import { StatusDot } from "../ui/status-dot.tsx";
import { ProjectActivityBadges } from "./ProjectActivityBadges.tsx";
import type { ProjectRevealRequest } from "./ProjectSection.tsx";
import { SidebarSessionGroup, type SidebarSessionListProps } from "./SidebarSessionGroup.tsx";

export interface PinnedSectionEntry {
  readonly group: SessionWithSubagents<SessionSummary>;
  readonly projectLabel: string;
  /** Completed threads "archive others" would tidy in this thread's own project. */
  readonly otherCleanableCount: number;
}

/** Pinned threads of every project, above the project list. */
export function PinnedSection({
  entries,
  list,
  collapsed,
  onToggleCollapsed,
  revealRequest,
  dropAnchor,
  isDropTarget,
  sectionRef,
  rowRef,
  onMove,
}: {
  readonly entries: readonly PinnedSectionEntry[];
  readonly list: SidebarSessionListProps;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly revealRequest: ProjectRevealRequest | null;
  readonly dropAnchor: SessionDropAnchor | null;
  /** Dropping lands on top of the section without a visible row to point at. */
  readonly isDropTarget: boolean;
  readonly sectionRef: (el: HTMLElement | null) => void;
  readonly rowRef: (sessionId: string, el: HTMLLIElement | null) => void;
  readonly onMove: (sessionId: string, delta: -1 | 1) => void;
}) {
  const { t } = useTranslation();
  const [expandedParents, setExpandedParents] = useState<Readonly<Record<string, boolean>>>({});
  const handledRevealRef = useRef(0);
  const body = useDisclosurePresence(!collapsed);

  useEffect(() => {
    if (!revealRequest || revealRequest.nonce === handledRevealRef.current) return;
    handledRevealRef.current = revealRequest.nonce;
    if (revealRequest.childSessionId !== null) {
      setExpandedParents((prev) => ({ ...prev, [revealRequest.rootSessionId]: true }));
    }
  }, [revealRequest]);

  const activity = computeProjectActivity(
    entries.flatMap(({ group }) => [group.session, ...group.children]),
    list.waitingSessionIds,
  );
  const needsAttention = activity.isWorking || activity.problemCount > 0;

  return (
    <section
      ref={sectionRef}
      data-sidebar-pinned-section="true"
      aria-label={t("sidebar.pinnedHeading")}
      className="ui-fade-in relative mb-2.5"
    >
      <div data-sidebar-pinned-header="true">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={onToggleCollapsed}
          className={cn(
            "ui-row flex h-7 w-full cursor-pointer items-center gap-1 rounded-[7px] px-1.5 text-left text-[11px] font-medium tracking-[0.01em] text-[var(--fg-subtle)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] pointer-coarse:h-11",
            isDropTarget && "bg-[var(--selected)] text-[var(--fg)] ring-1 ring-[var(--brand)]/45",
          )}
        >
          <ChevronRight
            className={cn(
              "size-3 shrink-0 transition-transform duration-[160ms] ease-[var(--ease)]",
              !collapsed && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          <span className="min-w-0 flex-1 truncate">{t("sidebar.pinnedHeading")}</span>
          {collapsed && (
            <span className="flex shrink-0 items-center gap-1">
              <ProjectActivityBadges
                stuckCount={activity.stuckCount}
                runningCount={activity.runningCount}
              />
              {activity.problemCount > 0 && (
                <span
                  data-pinned-problem-count={activity.problemCount}
                  aria-label={t("sidebar.pinnedProblemCount", { count: activity.problemCount })}
                  className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] px-1.5 text-[10.5px] font-medium leading-none tabular-nums text-[var(--danger)]"
                >
                  <StatusDot tone="error" size="sm" />
                  <span>{activity.problemCount}</span>
                </span>
              )}
              {!needsAttention && <span className="tabular-nums">{entries.length}</span>}
            </span>
          )}
        </button>
      </div>
      <div className="ui-disclosure" data-open={collapsed ? "false" : "true"}>
        <div className="ui-disclosure-inner" inert={collapsed || undefined}>
          {body.mounted && (
            <ul className="space-y-0.5 pt-0.5">
              {entries.map(({ group, projectLabel, otherCleanableCount }, index) => {
                const { id } = group.session;
                const expanded = expandedParents[id] === true;
                return (
                  <SidebarSessionGroup
                    key={id}
                    group={group}
                    list={list}
                    projectLabel={projectLabel}
                    otherCleanableCount={otherCleanableCount}
                    childrenExpanded={expanded}
                    onToggleChildren={() =>
                      setExpandedParents((prev) => ({ ...prev, [id]: !expanded }))
                    }
                    pinnedMove={{
                      canMoveUp: index > 0,
                      canMoveDown: index < entries.length - 1,
                      onMove: (delta) => onMove(id, delta),
                    }}
                    dropLine={dropAnchor?.sessionId === id ? dropAnchor.side : null}
                    rowRef={(el) => rowRef(id, el)}
                  />
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
