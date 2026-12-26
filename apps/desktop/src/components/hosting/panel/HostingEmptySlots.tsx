import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type {
  AutopilotEmptySlotView,
  AutopilotStatusView,
} from "../../../store/autopilot-store.ts";
import { issueDisplayKey } from "../../autopilot/autopilot-helpers.ts";
import { StatusDot } from "../../ui/status-dot.tsx";

function issueRef(id: string): string {
  return `#${issueDisplayKey(id).replace(/^#/, "")}`;
}

function slotText(slot: AutopilotEmptySlotView, heldByLabel: number, t: TFunction): string {
  if (slot.reason === "no_candidates" && heldByLabel > 0) {
    return t("hosting.panel.slot.no_candidates_held", { count: heldByLabel });
  }
  const issue = slot.issueId ? issueRef(slot.issueId) : t("hosting.panel.slot.someTask");
  if (slot.reason === "dependency") {
    const blockers = slot.blockedBy?.length
      ? slot.blockedBy.map(issueRef).join(", ")
      : t("hosting.panel.slot.earlierTask");
    return t("hosting.panel.slot.dependency", { issue, blockers });
  }
  return t(`hosting.panel.slot.${slot.reason}`, { issue });
}

/** One line per free slot, saying why nothing is running in it. */
export function HostingEmptySlots({ status }: { readonly status: AutopilotStatusView }) {
  const { t } = useTranslation();
  if (!status.enabled || !status.emptySlots?.length) return null;
  const heldByLabel = (status.excludedCandidates ?? []).filter(
    (item) => item.reason === "blocking_label",
  ).length;
  return (
    <ul data-testid="hosting-empty-slots" className="space-y-0.5 pt-1">
      {status.emptySlots.map((slot, index) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: slots have no identity of their own
          key={index}
          className="flex min-w-0 items-start gap-2.5 px-2 py-1 text-[11.5px] leading-[18px] text-[var(--fg-muted)]"
        >
          <span className="flex h-[18px] shrink-0 items-center">
            <StatusDot tone="idle" size="sm" />
          </span>
          <span className="min-w-0 break-words">
            {t("hosting.panel.slot.free", { reason: slotText(slot, heldByLabel, t) })}
          </span>
        </li>
      ))}
    </ul>
  );
}
