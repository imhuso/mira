import { ArrowLeftRight, ArrowRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AgentModelSwitchView } from "../../lib/agent-reasons.ts";
import { cn } from "../../lib/cn.ts";
import { humanizeVendorLabel } from "../models/model-display.ts";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import { matchBrandIconKey, ProviderIcon } from "../models/ProviderIcon.tsx";

/**
 * Explains an automatic model replacement: original model, actual model, and the
 * authors (by vendor) it had to avoid. Always visible text, no hover needed.
 */
export function ModelSwitchNote({
  modelSwitch,
  className,
}: {
  readonly modelSwitch: AgentModelSwitchView;
  readonly className?: string;
}) {
  const { t } = useTranslation();
  const from = modelSwitch.fromResolved ?? modelSwitch.from;
  const to = modelSwitch.toResolved ?? modelSwitch.to;
  const separator = t("agentHub.waitingList.separator");

  return (
    <div
      data-testid="agent-model-switch"
      className={cn("flex items-start gap-1.5 text-[11.5px] leading-[18px]", className)}
    >
      <ArrowLeftRight
        className="mt-[3px] size-3 shrink-0 text-[var(--fg-subtle)]"
        strokeWidth={1.5}
      />
      <div className="min-w-0 flex-1 text-[var(--fg-muted)]">
        <div className="flex flex-wrap items-center gap-x-1.5">
          <span className="font-medium text-[var(--fg)]">{t("agentHub.modelSwitch.title")}</span>
          {from && (
            <>
              <ModelIdentityLabel model={from} hideVendor className="max-w-full" />
              <ArrowRight
                className="size-3 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
                aria-label={t("agentHub.modelSwitch.changedTo")}
              />
            </>
          )}
          <ModelIdentityLabel model={to} hideVendor className="max-w-full" />
        </div>
        <p className="break-words">{t("agentHub.modelSwitch.crossVendor")}</p>
        {modelSwitch.conflicts.map(({ vendor, authors }) => {
          const brand = matchBrandIconKey(vendor);
          return (
            <div key={vendor} className="flex items-start gap-1">
              {brand && (
                <span className="mt-[3px] inline-flex shrink-0">
                  <ProviderIcon brand={brand} size={12} />
                </span>
              )}
              <span className="min-w-0 break-words">
                {t("agentHub.modelSwitch.conflict", {
                  vendor: humanizeVendorLabel(vendor) ?? vendor,
                  authors: authors
                    .map((name) => (name === "lead" ? t("agentHub.modelSwitch.lead") : name))
                    .join(separator),
                })}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
