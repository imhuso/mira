import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { ModelHealthEntriesPanel } from "../models/ModelHealthEntriesPanel.tsx";

/** Compact status strip for cooling / paused models on the default-models page. */
export function ModelHealthBanner() {
  const { t } = useTranslation();
  const entries = useSessionStore((s) => s.modelHealthEntries);
  const [expanded, setExpanded] = useState(false);

  if (entries.length === 0) return null;

  return (
    <div
      role="region"
      aria-label={t("models.healthBannerTitle", { count: entries.length })}
      className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)]"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)]/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)]"
      >
        <span className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
          <span
            aria-hidden="true"
            className="mt-[6px] size-1.5 shrink-0 rounded-full bg-[var(--warning)] sm:mt-0"
          />
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("models.healthBannerTitle", { count: entries.length })}
            </span>
            <span className="text-[11.5px] leading-4 text-[var(--fg-muted)]">
              {t("models.healthBannerDesc")}
            </span>
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 text-[12px] text-[var(--fg-muted)]">
          <span>
            {expanded
              ? t("models.healthBannerCollapse")
              : t("models.healthBannerExpand")}
          </span>
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-[160ms] ease-[var(--ease)]",
              expanded && "rotate-180",
            )}
            strokeWidth={1.5}
          />
        </span>
      </button>
      <div className="ui-disclosure" data-open={expanded}>
        <div className="ui-disclosure-inner" inert={!expanded || undefined}>
          <div className="border-t border-[var(--border)] px-3.5 py-2.5">
            <ModelHealthEntriesPanel entries={entries} />
          </div>
        </div>
      </div>
    </div>
  );
}
