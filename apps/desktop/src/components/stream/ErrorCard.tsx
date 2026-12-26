import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import { AlertCircle, ChevronRight, Cpu, RotateCw } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError, humanizeError } from "../../lib/humanize-error.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import { Button } from "../ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";

const NO_MODEL_ERROR_RE = /no\s*(available\s*)?model|unconfigured|没有可用模型|未配置.*模型/i;
const COMPACT_TOO_SMALL_RE = /nothing\s+to\s+compact|session\s+too\s+small/i;

export interface ErrorCardProps {
  readonly messageId: string;
  readonly errorText: string;
  readonly hasAvailableModel: boolean;
  /** Display name of the model this turn ran on, so the headline names it. */
  readonly modelLabel?: string;
  readonly onRetry?: (messageId: string) => void;
  readonly onOpenModels?: () => void;
}

/**
 * Turn-level error card: the headline is always a
 * localized, human-readable reason from `humanizeError` and names the model the turn
 * ran on; the raw provider / runtime text only lives in the collapsed "Details"
 * disclosure. Switching models happens in an inline popover (global `ModelPicker` +
 * `ThinkingEffortPicker`), never by navigating to Settings.
 */
export const ErrorCard = memo(function ErrorCard({
  messageId,
  errorText,
  hasAvailableModel,
  modelLabel,
  onRetry,
  onOpenModels,
}: ErrorCardProps) {
  const { t } = useTranslation();
  // Raw error text stays folded even in detailed mode.
  const { open: detailsOpen, toggle: toggleDetails } = useStreamDisclosureItem(
    `error:${messageId}`,
    false,
  );
  const [hasOpenedDetails, setHasOpenedDetails] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [pickedModel, setPickedModel] = useState<ModelRef | null>(null);
  const [pickedEffort, setPickedEffort] = useState<ThinkingLevel | null>(null);
  const setSelectedModel = useSessionStore((s) => s.setSelectedModel);

  const isCompactTooSmall = COMPACT_TOO_SMALL_RE.test(errorText);
  const isNoModelError =
    !isCompactTooSmall && (!hasAvailableModel || NO_MODEL_ERROR_RE.test(errorText));
  const { headline, hint, details, suggestSwitchModel } = useMemo(() => {
    if (isCompactTooSmall) {
      return {
        headline: t("stream.compactTooSmall"),
        hint: undefined,
        details: null,
        suggestSwitchModel: false,
      };
    }
    const raw = errorText.trim();
    if (isNoModelError) {
      return {
        headline: t("humanError.noModel"),
        hint: undefined,
        details: raw || null,
        suggestSwitchModel: false,
      };
    }
    const h = humanizeError(raw, t);
    const named = modelLabel?.trim();
    const title =
      named && h.suggestSwitchModel
        ? t("humanError.titleWithModel", { model: named, title: h.title })
        : h.title;
    return {
      headline: title,
      hint: h.hint,
      details: raw && raw !== title ? raw : null,
      suggestSwitchModel: h.suggestSwitchModel,
    };
  }, [errorText, isCompactTooSmall, isNoModelError, modelLabel, t]);

  const showRetry = Boolean(onRetry && !isCompactTooSmall);
  const showSwitchModel = Boolean(suggestSwitchModel && !isNoModelError);

  const handleSwitchOpenChange = (next: boolean) => {
    if (next) {
      const state = useSessionStore.getState();
      setPickedModel(state.selectedModel);
      setPickedEffort(state.pendingThinkingLevel);
    }
    setSwitchOpen(next);
  };

  const handleSwitchAndRetry = async () => {
    if (switching) return;
    setSwitching(true);
    try {
      await setSelectedModel(pickedModel, pickedEffort ?? undefined);
      setSwitchOpen(false);
      onRetry?.(messageId);
    } catch (err: unknown) {
      toast.error(formatUserError(err));
    } finally {
      setSwitching(false);
    }
  };

  if (isCompactTooSmall) {
    return (
      <div role="status" className="py-1">
        <div className="flex items-center gap-3 text-[12px] text-[var(--fg-subtle)]">
          <div className="h-px flex-1 bg-[var(--border)]" />
          <span>{headline}</span>
          <div className="h-px flex-1 bg-[var(--border)]" />
        </div>
      </div>
    );
  }

  return (
    <div
      role="alert"
      className="ui-fade-up overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] text-[12.5px] shadow-[var(--shadow-card)]"
    >
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5 px-3 py-2">
        <div className="flex min-w-0 flex-[1_1_240px] items-start gap-2">
          <AlertCircle
            className="mt-[2px] size-3.5 shrink-0 text-[var(--danger)]"
            strokeWidth={1.65}
          />
          <div className="min-w-0 flex-1">
            <p className="break-words leading-[18px] text-[var(--fg)]">{headline}</p>
            {hint && (
              <p className="mt-0.5 break-words leading-[18px] text-[var(--fg-muted)]">{hint}</p>
            )}
          </div>
        </div>

        {(showRetry || showSwitchModel || (isNoModelError && onOpenModels) || details) && (
          <div className="flex shrink-0 items-center gap-1">
            {details && (
              <Button
                variant="ghost"
                size="sm"
                className="text-[var(--fg-muted)]"
                onClick={() => {
                  setHasOpenedDetails(true);
                  toggleDetails();
                }}
                aria-expanded={detailsOpen}
              >
                <ChevronRight
                  className={cn(
                    "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                    detailsOpen && "rotate-90",
                  )}
                  strokeWidth={1.5}
                />
                {detailsOpen ? t("humanError.hideDetails") : t("humanError.details")}
              </Button>
            )}
            {isNoModelError && onOpenModels && (
              <Button variant="ghost" size="sm" onClick={onOpenModels}>
                {t("stream.addModel")}
              </Button>
            )}
            {showSwitchModel && (
              <Popover open={switchOpen} onOpenChange={handleSwitchOpenChange}>
                <PopoverTrigger asChild>
                  <Button variant="ghost" size="sm" data-testid="error-switch-model">
                    <Cpu className="size-3 shrink-0" strokeWidth={1.5} />
                    {t("humanError.switchModel")}
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  side="top"
                  sideOffset={6}
                  className="w-[336px] space-y-2.5 p-3"
                >
                  <div className="space-y-0.5">
                    <div className="text-[12.5px] font-medium text-[var(--fg)]">
                      {t("humanError.switchModelTitle")}
                    </div>
                    <p className="text-[11.5px] leading-4 text-[var(--fg-subtle)]">
                      {t("humanError.switchModelHint")}
                    </p>
                  </div>
                  <UnifiedModelEffortControl
                    size="sm"
                    fullWidth
                    showAutoOption={false}
                    value={pickedModel}
                    effortValue={pickedEffort}
                    disabled={switching}
                    onModelChange={(ref, nextEffort) => {
                      setPickedModel(ref);
                      if (nextEffort !== undefined) setPickedEffort(nextEffort);
                    }}
                    onEffortChange={(nextEffort) => setPickedEffort(nextEffort)}
                  />
                  <div className="flex items-center justify-end gap-1.5 pt-0.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={switching}
                      onClick={() => setSwitchOpen(false)}
                    >
                      {t("common.cancel")}
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={switching || !pickedModel}
                      onClick={() => void handleSwitchAndRetry()}
                    >
                      {t("humanError.switchModelAndRetry")}
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            )}
            {showRetry && onRetry && (
              <Button variant="secondary" size="sm" onClick={() => onRetry(messageId)}>
                <RotateCw className="size-3" strokeWidth={1.5} />
                {t("stream.retry")}
              </Button>
            )}
          </div>
        )}
      </div>

      {details && (detailsOpen || hasOpenedDetails) && (
        <div
          className="ui-disclosure"
          data-open={detailsOpen ? "true" : "false"}
          inert={!detailsOpen || undefined}
        >
          <div className="ui-disclosure-inner">
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all border-t border-[var(--border)] bg-[var(--code-bg)] px-3 py-2 font-mono text-[11.5px] leading-[18px] text-[var(--fg-muted)]">
              {details}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
});
