import { AlertCircle, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type { DispatchRejection } from "./dispatch-rejection.ts";
import { CopyMiniButton } from "./CopyMiniButton.tsx";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";

/** Above this length the conclusion may be clamped, so it needs an expand control. */
const CLAMP_RISK_LENGTH = 48;

/** Why a dispatch was refused: conclusion always visible, full text on expand, copyable. */
export function DispatchRejectionNote({
  disclosureId,
  rejection,
  defaultOpen = false,
}: {
  readonly disclosureId: string;
  readonly rejection: DispatchRejection;
  readonly defaultOpen?: boolean;
}) {
  const { t } = useTranslation();
  const { open, toggle } = useStreamDisclosureItem(`rejection:${disclosureId}`, defaultOpen);
  const { summary, detail, full } = rejection;
  const expandable = Boolean(detail) || summary.length > CLAMP_RISK_LENGTH;

  const headline = (
    <>
      <AlertCircle
        className="mt-[3px] size-3.5 shrink-0 text-[var(--danger)]"
        strokeWidth={1.5}
      />
      <span
        className={cn(
          "min-w-0 flex-1 text-[12.5px] leading-5 text-[var(--fg)] [overflow-wrap:anywhere]",
          !open && "line-clamp-2",
        )}
      >
        {summary || t("agentHub.dispatchRejected")}
      </span>
      {expandable && (
        <ChevronRight
          className={cn(
            "mt-1 size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
            open && "rotate-90",
          )}
          strokeWidth={1.5}
        />
      )}
    </>
  );

  return (
    <div
      data-testid="dispatch-rejection"
      className="overflow-hidden rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_24%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_6%,transparent)]"
    >
      <div className="flex items-start gap-1 py-1.5 pr-1.5 pl-3">
        {expandable ? (
          <button
            type="button"
            onClick={toggle}
            aria-expanded={open}
            className="flex min-h-6 min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-[6px] py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
          >
            {headline}
          </button>
        ) : (
          <div className="flex min-h-6 min-w-0 flex-1 items-start gap-2 py-0.5">{headline}</div>
        )}
        {full && <CopyMiniButton text={full} />}
      </div>
      {detail && (
        <div
          className="ui-disclosure"
          data-open={open ? "true" : "false"}
          inert={!open || undefined}
        >
          <div className="ui-disclosure-inner">
            <div className="max-h-72 overflow-auto pr-3 pb-2.5 pl-[34px] text-[12px] leading-[19px] whitespace-pre-wrap text-[var(--fg-muted)] [overflow-wrap:anywhere]">
              {detail}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
