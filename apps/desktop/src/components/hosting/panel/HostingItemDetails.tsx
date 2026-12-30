import { useTranslation } from "react-i18next";
import type { AutopilotItemView } from "../../../store/autopilot-store.ts";
import { formatAutopilotStartedAt } from "../../autopilot/autopilot-helpers.ts";
import { formatClock, formatSpan, useNow } from "./hosting-format.ts";
import { HostingTruncatedText } from "./HostingTruncatedText.tsx";

export function HostingStartedAt({ startedAt }: { readonly startedAt: number }) {
  const { t, i18n } = useTranslation();
  return (
    <time
      data-testid="autopilot-item-started"
      dateTime={new Date(startedAt).toISOString()}
      className="shrink-0 tabular-nums"
    >
      {t("autopilot.panel.startedAt", {
        time: formatAutopilotStartedAt(startedAt, i18n.language),
      })}
    </time>
  );
}

/** How long a task has been running, what it does now and when it last did something. */
export function HostingRunningMeta({ item }: { readonly item: AutopilotItemView }) {
  const { t, i18n } = useTranslation();
  const now = useNow();
  const { startedAt, currentActivity, lastActivityAt } = item;
  return (
    <div
      data-testid="hosting-running"
      className="flex min-w-0 items-center gap-3 text-[11px] leading-4 text-[var(--fg-muted)]"
    >
      {currentActivity && (
        <div className="min-w-0 flex-1">
          <HostingTruncatedText
            text={currentActivity}
            className="text-[11.5px] text-[var(--fg)]"
          />
        </div>
      )}
      <div className="flex shrink-0 gap-x-2 tabular-nums">
        <span>
          {startedAt === undefined
            ? t("hosting.panel.startUnknown")
            : t("hosting.panel.runningFor", { duration: formatSpan(now - startedAt, t) })}
        </span>
        {lastActivityAt !== undefined && (
          <span>
            {t("hosting.panel.lastActivity", {
              time: formatAutopilotStartedAt(lastActivityAt, i18n.language, now),
            })}
          </span>
        )}
      </div>
    </div>
  );
}

/** `22:49 → 23:17 · 28 minutes`; the day itself is the group heading. */
export function HostingTimeRange({ item }: { readonly item: AutopilotItemView }) {
  const { t, i18n } = useTranslation();
  const { startedAt, finishedAt } = item;
  const start =
    startedAt === undefined
      ? t("hosting.panel.startUnknown")
      : finishedAt !== undefined &&
          new Date(startedAt).toDateString() === new Date(finishedAt).toDateString()
        ? formatClock(startedAt, i18n.language)
        : formatAutopilotStartedAt(startedAt, i18n.language);
  const parts = [finishedAt === undefined ? start : `${start} → ${formatClock(finishedAt, i18n.language)}`];
  if (startedAt !== undefined && finishedAt !== undefined) {
    parts.push(formatSpan(finishedAt - startedAt, t));
  }
  return (
    <div
      data-testid="hosting-time-range"
      className="text-[11px] leading-4 tabular-nums text-[var(--fg-subtle)]"
    >
      {parts.join(" · ")}
    </div>
  );
}

export function HostingItemDetails({
  item,
  reason,
}: {
  readonly item: AutopilotItemView;
  readonly reason?: string;
}) {
  const { t, i18n } = useTranslation();
  const startListed = item.timeline?.some((event) => event.kind === "started");
  return (
    <div
      data-testid="hosting-item-details"
      className="space-y-1 border-l border-[var(--border)] pl-2 text-[11px] leading-4 text-[var(--fg-muted)]"
    >
      {item.state === "running" && item.startedAt !== undefined && !startListed && (
        <HostingStartedAt startedAt={item.startedAt} />
      )}
      {item.timeline && item.timeline.length > 0 && (
        <ol>
          {item.timeline.map((event) => (
            <li key={`${event.kind}-${event.at}`} className="flex gap-2">
              <time
                dateTime={new Date(event.at).toISOString()}
                className="shrink-0 tabular-nums text-[var(--fg-subtle)]"
              >
                {formatAutopilotStartedAt(event.at, i18n.language)}
              </time>
              <span>{t(`hosting.panel.timeline.${event.kind}`)}</span>
            </li>
          ))}
        </ol>
      )}
      {reason && <p className="break-words">{t("autopilot.panel.reasonLabel", { reason })}</p>}
    </div>
  );
}
