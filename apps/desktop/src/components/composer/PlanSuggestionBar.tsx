import { ClipboardList, X } from "lucide-react";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { humanizeError } from "../../lib/humanize-error.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";

/**
 * When the model calls `enter_plan_mode`, Core records a suggestion
 * without unlocking or entering Plan Mode on its own. Offer a one-click confirmation
 * bar calling `session.plan.on` (or `session.plan.dismiss` to ignore).
 */
export const PlanSuggestionBar = memo(function PlanSuggestionBar({
  sessionId,
  open,
  reason,
}: {
  readonly sessionId: string | null;
  readonly open: boolean;
  readonly reason?: string;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const effectiveOpen = open && Boolean(sessionId);

  const handleAccept = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    try {
      await getCoreClient().dispatch({
        name: "session.plan.on",
        payload: { sessionId },
      });
    } catch (err: unknown) {
      toast.error(humanizeError(err, t).title);
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    try {
      await getCoreClient().dispatch({
        name: "session.plan.dismiss",
        payload: { sessionId },
      });
    } catch (err: unknown) {
      toast.error(humanizeError(err, t).title);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="ui-disclosure"
      data-open={effectiveOpen ? "true" : "false"}
      aria-hidden={!effectiveOpen || undefined}
    >
      <div className="ui-disclosure-inner" inert={!effectiveOpen || undefined}>
        <div
          role="status"
          data-testid="plan-mode-suggestion-bar"
          className="mb-1.5 flex min-h-7 flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-[12px] text-[var(--fg-muted)]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <ClipboardList
              className="size-3.5 shrink-0 text-[var(--tone-read)]"
              strokeWidth={1.5}
            />
            <span className="min-w-0 truncate">
              {reason?.trim()
                ? t("plan.suggestion.withReason", { reason: reason.trim() })
                : t("plan.suggestion.defaultText")}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAccept()}
              className="touch-target inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] bg-[var(--brand)] px-2 text-[11.5px] font-medium text-[var(--brand-fg)] transition-opacity duration-[120ms] ease-[var(--ease)] hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:cursor-default disabled:opacity-60"
            >
              {t("plan.suggestion.accept")}
            </button>
            <button
              type="button"
              disabled={busy}
              aria-label={t("plan.suggestion.dismiss")}
              onClick={() => void handleDismiss()}
              className="touch-target inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-[var(--fg-subtle)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:cursor-default disabled:opacity-60"
            >
              <X className="size-3.5" strokeWidth={1.5} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});
