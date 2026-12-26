import { ChevronRight, LoaderCircle } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { classifyError, type ErrorCategory, extractErrorDetail } from "../../lib/humanize-error.ts";
import { usePresence } from "../../lib/use-ui-motion.ts";
import type { SessionRetryState } from "../../store/session/types.ts";

/** Retry-state headlines; categories not listed fall back to the generic title. */
const RETRY_REASON_KEY: Partial<Record<ErrorCategory, string>> = {
  server: "stream.retryReason.server",
  rateLimit: "stream.retryReason.rateLimit",
  quota: "stream.retryReason.quota",
  timeout: "stream.retryReason.timeout",
  network: "stream.retryReason.network",
};

function useSecondsLeft(deadline: number | undefined): number | undefined {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadline === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  return deadline === undefined ? undefined : Math.max(0, Math.ceil((deadline - now) / 1000));
}

/**
 * Auto-retry status strip. One fixed-height row that
 * updates in place across attempts — attempt counter and countdown change, the layout does
 * not — so a run of retries never reads as cards popping in and out. The headline is the
 * humanized reason; raw provider text lives only in the collapsed details.
 */
export const RetryBanner = memo(function RetryBanner({
  state,
}: {
  readonly state: SessionRetryState | undefined;
}) {
  const { t } = useTranslation();
  // Latch the last state so the exit animation (and a quick retry.end → retry.start gap)
  // keeps showing content instead of collapsing to nothing.
  const lastRef = useRef(state);
  if (state) lastRef.current = state;
  const presence = usePresence(state !== undefined, 160);
  const shown = state ?? lastRef.current;
  const [detailsOpen, setDetailsOpen] = useState(false);

  const reason = shown?.reason;
  const { title, detail } = useMemo(() => {
    if (!reason) return { title: undefined, detail: undefined };
    const d = extractErrorDetail(reason);
    const text = [d.code !== undefined ? String(d.code) : undefined, d.message]
      .filter(Boolean)
      .join(" · ");
    const key = RETRY_REASON_KEY[classifyError(reason).category];
    return { title: key ? t(key) : undefined, detail: text || undefined };
  }, [reason, t]);

  const deadline =
    shown?.delayMs !== undefined ? shown.startedAt + shown.delayMs : undefined;
  const secondsLeft = useSecondsLeft(deadline);

  if (!presence.mounted || !shown) return null;

  const attemptLabel =
    shown.maxAttempts !== undefined
      ? t("stream.retryAttemptOf", { attempt: shown.attempt, max: shown.maxAttempts })
      : t("stream.retryAttempt", { attempt: shown.attempt });
  const status =
    secondsLeft !== undefined && secondsLeft > 0
      ? t("stream.retryIn", { seconds: secondsLeft })
      : t("stream.retryNow");

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="session-retry-banner"
      data-closing={presence.closing ? "true" : undefined}
      className="ui-fade-up mb-4 overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] text-[12.5px] shadow-[var(--shadow-control)]"
    >
      <div className="flex h-9 items-center gap-2 px-3">
        <LoaderCircle
          className="size-3.5 shrink-0 animate-spin text-[var(--fg-muted)] motion-reduce:animate-none"
          strokeWidth={1.65}
        />
        <span className="min-w-0 truncate text-[var(--fg)]">
          {title ?? t("stream.retryTitle")}
        </span>
        <span className="shrink-0 text-[var(--fg-muted)]">·</span>
        <span className="shrink-0 tabular-nums text-[var(--fg-muted)]">
          {t("stream.retryStatus", { attempt: attemptLabel, status })}
        </span>
        {detail && (
          <button
            type="button"
            onClick={() => setDetailsOpen((v) => !v)}
            aria-expanded={detailsOpen}
            className="ml-auto flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <ChevronRight
              className={cn(
                "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                detailsOpen && "rotate-90",
              )}
              strokeWidth={1.5}
            />
            {t("humanError.details")}
          </button>
        )}
      </div>
      {detail && (
        <div
          className="ui-disclosure"
          data-open={detailsOpen ? "true" : "false"}
          inert={!detailsOpen || undefined}
        >
          <div className="ui-disclosure-inner">
            <p className="break-words border-t border-[var(--border)] bg-[var(--code-bg)] px-3 py-2 font-mono text-[11.5px] leading-[18px] text-[var(--fg-muted)]">
              {detail}
            </p>
          </div>
        </div>
      )}
    </div>
  );
});
