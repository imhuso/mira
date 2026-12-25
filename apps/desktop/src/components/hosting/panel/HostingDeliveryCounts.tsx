import { useTranslation } from "react-i18next";
import {
  type AutopilotStatusView,
  resolveAutopilotProgress,
} from "../../../store/autopilot-store.ts";

/** Delivered tasks and tasks the user took over, never added together. */
export function HostingDeliveryCounts({ status }: { readonly status: AutopilotStatusView }) {
  const { t } = useTranslation();
  const { delivered, takenOver } = resolveAutopilotProgress(status);
  if (delivered === undefined || takenOver === undefined || delivered + takenOver === 0) {
    return null;
  }
  return (
    <div
      data-testid="hosting-delivery-counts"
      className="mt-1.5 flex gap-3 text-[11px] leading-4 tabular-nums text-[var(--fg-muted)]"
    >
      <span>{t("hosting.panel.delivered", { count: delivered })}</span>
      <span>{t("hosting.panel.takenOver", { count: takenOver })}</span>
    </div>
  );
}
