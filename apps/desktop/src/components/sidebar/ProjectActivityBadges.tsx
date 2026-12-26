import { memo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { StatusDot } from "../ui/status-dot.tsx";

export interface ProjectActivityBadgesProps {
  /** Root threads waiting on you (amber). */
  readonly stuckCount: number;
  /** Root threads actively working (blue). */
  readonly runningCount: number;
  readonly animate?: boolean;
  readonly className?: string;
}

/**
 * Project-level activity count pills, using the
 * same lanes as the session rows: amber = waiting on you, blue = running.
 */
export const ProjectActivityBadges = memo(function ProjectActivityBadges({
  stuckCount,
  runningCount,
  animate = false,
  className,
}: ProjectActivityBadgesProps) {
  const { t } = useTranslation();

  if (stuckCount <= 0 && runningCount <= 0) {
    return null;
  }

  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1", className)}>
      {stuckCount > 0 && (
        <span
          data-project-waiting-count={stuckCount}
          aria-label={t("sidebar.projectWaitingCount", { count: stuckCount })}
          className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] px-1.5 text-[10.5px] font-medium leading-none tabular-nums text-[var(--warning)]"
        >
          <StatusDot tone="waiting" size="sm" />
          <span>{stuckCount}</span>
        </span>
      )}
      {runningCount > 0 && (
        <span
          key={animate ? `r-${runningCount}` : undefined}
          data-project-running-count={runningCount}
          aria-label={t("sidebar.projectRunningCount", { count: runningCount })}
          className={cn(
            "inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--info)_13%,transparent)] px-1.5 text-[10.5px] font-medium leading-none tabular-nums text-[var(--info)]",
            animate && "ui-badge-pop",
          )}
        >
          <StatusDot tone="running" size="sm" />
          <span>{runningCount}</span>
        </span>
      )}
    </span>
  );
});
