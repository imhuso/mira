import type { StatusItem } from "@mira/ui-api";
import { RefreshCw, Terminal } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatStatusItemTooltip } from "../../lib/status-line-tooltip.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { useBackgroundJobs } from "./background-jobs.ts";
import { BackgroundJobsList } from "./BackgroundJobsList.tsx";
import { formatStatusItemInlineText } from "./status-line-display.ts";

export interface StatusJobsPopoverProps {
  readonly item: StatusItem;
  readonly sessionId: string | null;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly hideTrigger?: boolean;
}

export function StatusJobsPopover({
  item,
  sessionId,
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
}: StatusJobsPopoverProps) {
  const { t } = useTranslation();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );
  const { jobs, maxBackgroundJobMs, loading, now, killingId, refresh, stop } = useBackgroundJobs(
    sessionId,
    open,
    item.text,
  );

  const inlineLabel = formatStatusItemInlineText(item, t);
  const tooltipText = formatStatusItemTooltip(item, t) ?? inlineLabel;
  const recentOnly = /^\d+\s+recent\b/i.test(item.text);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {hideTrigger ? (
        <PopoverTrigger asChild>
          <span aria-hidden="true" className="pointer-events-none inline-block h-0 w-0" />
        </PopoverTrigger>
      ) : (
        <Tooltip content={tooltipText} side="top">
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="status-jobs-trigger"
              data-recent-only={recentOnly ? "true" : undefined}
              aria-label={tooltipText}
              className={cn(
                "inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] text-[var(--fg-subtle)] tabular-nums whitespace-nowrap transition-[color,background-color,opacity] duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]",
                recentOnly && "opacity-70 hover:opacity-100",
              )}
            >
              <Terminal className="size-3 shrink-0" strokeWidth={1.5} />
              <span className="max-w-[144px] truncate">{inlineLabel}</span>
            </button>
          </PopoverTrigger>
        </Tooltip>
      )}

      <PopoverContent
        side="top"
        align={hideTrigger ? "end" : "start"}
        sideOffset={8}
        data-testid="status-jobs-popover"
        className="w-[min(480px,calc(100vw-24px))] overflow-hidden p-0"
      >
        <div className="flex h-8.5 items-center justify-between gap-2 border-b border-[var(--border)] px-2.5 text-[11.5px] font-medium text-[var(--fg-subtle)]">
          <span className="inline-flex items-center gap-1.5">
            <Terminal className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span>{t("statusLine.jobsPopover.title")}</span>
          </span>
          <IconButton
            small
            label={t("statusLine.jobsPopover.refresh")}
            disabled={loading || !sessionId}
            onClick={refresh}
            className="!size-6"
          >
            <RefreshCw className={cn("size-3", loading && "status-arc-spin")} strokeWidth={1.5} />
          </IconButton>
        </div>

        <div className="max-h-[min(420px,60dvh)] overflow-y-auto p-1">
          {jobs.length === 0 ? (
            <div className="px-3 py-5 text-center text-[12px] text-[var(--fg-subtle)]">
              {loading ? t("statusLine.jobsPopover.loading") : t("statusLine.jobsPopover.empty")}
            </div>
          ) : (
            <BackgroundJobsList
              key={sessionId}
              jobs={jobs}
              maxBackgroundJobMs={maxBackgroundJobMs}
              now={now}
              showRecent
              killingId={killingId}
              onStop={(id) => void stop(id)}
            />
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
