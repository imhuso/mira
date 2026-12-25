import { useTranslation } from "react-i18next";
import { cn } from "../../../lib/cn.ts";
import {
  type AutopilotStatusView,
  resolveAutopilotProgress,
} from "../../../store/autopilot-store.ts";

/** Delivered tasks and tasks the user took over, never added together. */
export function HostingDeliveryCounts({
  status,
  className,
}: {
  readonly status: AutopilotStatusView;
  readonly className?: string;
}) {
  const { t } = useTranslation();
  const { delivered, takenOver } = resolveAutopilotProgress(status);
  if (delivered === undefined || takenOver === undefined || delivered + takenOver === 0) {
    return null;
  }
  return (
    <div
      data-testid="hosting-delivery-counts"
      className={cn(
        "flex gap-3 text-[11px] leading-4 tabular-nums text-[var(--fg-muted)]",
        className,
      )}
    >
      {delivered > 0 && <span>{t("hosting.panel.delivered", { count: delivered })}</span>}
      {takenOver > 0 && <span>{t("hosting.panel.takenOver", { count: takenOver })}</span>}
    </div>
  );
}
