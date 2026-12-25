import { AlertCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type { DesktopModelHealthEntry } from "../../store/session/types.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { formatHealthKindLabel, formatHealthTooltip } from "./model-health-format.ts";

export interface ModelHealthBadgeProps {
  readonly entry: DesktopModelHealthEntry;
  readonly now: number;
  readonly iconOnly?: boolean;
  readonly className?: string;
}

/** Shared cooling / paused badge with a tooltip carrying the reason and remaining time. */
export function ModelHealthBadge({
  entry,
  now,
  iconOnly = false,
  className,
}: ModelHealthBadgeProps) {
  const { t } = useTranslation();
  return (
    <Tooltip content={formatHealthTooltip(entry, now, t)}>
      <span
        className={cn(
          "inline-flex h-[18px] max-w-[140px] shrink-0 cursor-default items-center gap-1 rounded-[5px] bg-[var(--warning)]/12 px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg)]",
          className,
        )}
      >
        <AlertCircle className="size-3 shrink-0 text-[var(--warning)]" strokeWidth={1.5} />
        {!iconOnly && (
          <span className="min-w-0 truncate">{formatHealthKindLabel(entry, t)}</span>
        )}
      </span>
    </Tooltip>
  );
}
