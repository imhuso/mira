import type { ModelRef } from "@mira/runtime-api";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { ModelPicker } from "../ModelPicker.tsx";
import { findModelEntryByRef } from "../models/model-display.ts";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";

interface ModelRedirectTestPlan {
  readonly configured: ModelRef;
  readonly target: ModelRef;
  readonly runtimeId?: string;
  readonly redirected: boolean;
  readonly strategy: "direct" | "order" | "pace";
  readonly expandedFallbacks: readonly ModelRef[];
  readonly trace: readonly string[];
}

function formatRef(ref: ModelRef): string {
  return ref.provider ? `${ref.provider}/${ref.id}` : ref.id;
}

export interface ModelRedirectTestDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

/** Pick a model and inspect how routing resolves it (target, match status, fallbacks, trace). */
export function ModelRedirectTestDialog({
  open,
  onClose,
}: ModelRedirectTestDialogProps) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const providers = useSessionStore((s) => s.providers);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const rules = useSessionStore((s) => s.modelRedirects);

  const [model, setModel] = useState<ModelRef | null>(null);
  const [testing, setTesting] = useState(false);
  const [plan, setPlan] = useState<ModelRedirectTestPlan | null>(null);

  const providerLabelById = useMemo(
    () => new Map(providers.map((p) => [p.id, p.label ?? p.id])),
    [providers],
  );

  // Closing discards the selection and the last result.
  useEffect(() => {
    if (!open) {
      setModel(null);
      setPlan(null);
      setTesting(false);
    }
  }, [open]);

  // Re-resolve whenever the model or the rule set changes while open.
  useEffect(() => {
    if (!open || !model || connectionState !== "connected") {
      setPlan(null);
      setTesting(false);
      return;
    }
    let cancelled = false;
    setTesting(true);
    getCoreClient()
      .query<{ model: string }, ModelRedirectTestPlan>({
        name: "model.redirect.test",
        params: { model: formatRef(model) },
      })
      .then((res) => {
        if (!cancelled) setPlan(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setPlan(null);
        toast.error(formatUserError(err, t));
      })
      .finally(() => {
        if (!cancelled) setTesting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, model, rules, connectionState, t]);

  const renderModel = (ref: ModelRef) => {
    const refStr = formatRef(ref);
    const providerLabel = ref.provider
      ? providerLabelById.get(ref.provider)
      : undefined;
    return (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-0.5">
        <ModelIdentityLabel
          entry={findModelEntryByRef(refStr, modelEntries) ?? null}
          model={refStr}
          iconSize={13}
          detailOnHover
          className="min-w-0 text-[12.5px] font-medium"
        />
        {providerLabel && (
          <span className="truncate text-[11.5px] text-[var(--fg-subtle)]">
            {providerLabel}
          </span>
        )}
      </span>
    );
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      ariaLabel={t("models.redirectsPreviewTitle")}
    >
      <DialogHeader
        onClose={onClose}
        leading={
          <span className="truncate text-[13px] font-medium text-[var(--fg)]">
            {t("models.redirectsPreviewTitle")}
          </span>
        }
      />
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
        <p className="text-[12px] leading-4 text-[var(--fg-muted)]">
          {t("models.redirectsPreviewDesc")}
        </p>
        <ModelPicker
          triggerVariant="select"
          size="sm"
          fullWidth
          allowTiers={false}
          showRecent={false}
          showAutoOption={false}
          hideTriggerEffort
          align="start"
          side="bottom"
          popoverWidth={560}
          placeholder={t("models.redirectsPreviewPickPlaceholder")}
          value={model}
          onChange={(ref) => setModel(ref)}
        />

        {testing && (
          <div className="text-[11.5px] text-[var(--fg-subtle)]">
            {t("models.redirectsPreviewLoading")}
          </div>
        )}

        {!testing && plan && (
          <div className="space-y-3 border-t border-[var(--border)] pt-3">
            <div className="space-y-1.5">
              <div className="text-[11.5px] text-[var(--fg-muted)]">
                {t("models.redirectsPreviewTarget")}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {renderModel(plan.target)}
                <span
                  className={cn(
                    "inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                    plan.redirected
                      ? "bg-[var(--success)]/12 text-[var(--fg)]"
                      : "bg-[var(--surface)] text-[var(--fg-muted)]",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-1.5 rounded-full",
                      plan.redirected
                        ? "bg-[var(--success)]"
                        : "bg-[var(--fg-subtle)]",
                    )}
                  />
                  {plan.redirected
                    ? t("models.redirectsPreviewStatusMatched")
                    : plan.strategy === "pace"
                      ? t("models.redirectsPreviewStatusAtomic")
                      : t("models.redirectsPreviewStatusUnchanged")}
                </span>
              </div>
            </div>

            {plan.expandedFallbacks.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11.5px] text-[var(--fg-muted)]">
                  {t("models.redirectsPreviewFallbacks")}
                </div>
                <ol className="space-y-1.5">
                  {plan.expandedFallbacks.map((fb, idx) => (
                    <li
                      key={formatRef(fb)}
                      className="flex min-w-0 items-center gap-2"
                    >
                      <span className="w-4 shrink-0 text-right font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
                        {idx + 1}.
                      </span>
                      {renderModel(fb)}
                    </li>
                  ))}
                </ol>
              </div>
            )}

            {plan.trace.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11.5px] text-[var(--fg-muted)]">
                  {t("models.redirectsPreviewTrace")}
                </div>
                <ul className="space-y-1 rounded-[8px] bg-[var(--surface)] px-2.5 py-2">
                  {plan.trace.map((line, idx) => (
                    <li
                      key={`${idx}-${line}`}
                      className="break-all font-mono text-[11px] leading-4 text-[var(--fg-muted)]"
                    >
                      {line}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
