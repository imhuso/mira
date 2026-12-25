import { ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { type AutopilotItemView, autopilotUserWait } from "../../store/autopilot-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { QueueWaited } from "../agent-hub/AgentQueueDetails.tsx";
import { IssueOriginIcon } from "../issues/IssueOriginIcon.tsx";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import {
  HostingItemDetails,
  HostingRunningMeta,
  HostingTimeRange,
} from "../hosting/panel/HostingItemDetails.tsx";
import { HostingTruncatedText } from "../hosting/panel/HostingTruncatedText.tsx";
import { splitModelAndEffort } from "../settings/config-layer-utils.ts";
import { formatAutopilotStartedAt, issueDisplayKey, skipReasonText } from "./autopilot-helpers.ts";

const STATE_STYLE: Record<
  AutopilotItemView["state"],
  { readonly dot: StatusTone; readonly text: string }
> = {
  running: { dot: "running", text: "text-[var(--info)]" },
  merged: { dot: "done", text: "text-[var(--success)]" },
  completed: { dot: "done", text: "text-[var(--success)]" },
  pr_open: { dot: "done", text: "text-[var(--brand)]" },
  failed: { dot: "error", text: "text-[var(--danger)]" },
  taken_over: { dot: "idle", text: "text-[var(--fg-muted)]" },
  skipped: { dot: "idle", text: "text-[var(--fg-muted)]" },
};

export function AutopilotItemRow({
  item,
  index = 0,
  onJump,
  action,
}: {
  readonly item: AutopilotItemView;
  readonly index?: number;
  readonly onJump: (sessionId: string) => void;
  /** Always-visible control stacked above the row's jump area. */
  readonly action?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const session = useSessionStore((s) =>
    item.sessionId ? s.sessions.find((candidate) => candidate.id === item.sessionId) : undefined,
  );
  const { modelRef, effort } = splitModelAndEffort(item.model);
  // A served upstream only describes the routing group it was resolved from.
  const served = session?.servedModel;
  const effectiveModel =
    served && (!modelRef || modelRef === served.via || modelRef.endsWith(`/${served.via}`))
      ? served.id
      : modelRef;
  const wait = autopilotUserWait(item);
  // The request may sit in a child session, which is where the user has to answer it.
  const sessionId = wait?.sessionId ?? item.sessionId;
  const jump = sessionId ? () => onJump(sessionId) : undefined;
  const skipped = item.state === "skipped";
  const reason = skipped ? undefined : item.modelReason;
  const style = STATE_STYLE[item.state];
  const running = item.state === "running";
  const hasDetails = Boolean(reason) || (item.timeline?.length ?? 0) > 0;

  return (
    <li
      data-testid="autopilot-item"
      data-state={item.state}
      style={{ animationDelay: `${Math.min(index, 8) * 35}ms` }}
      data-waiting={wait ? wait.reason : undefined}
      className={cn(
        "mira-ap-row-enter relative flex items-start gap-2.5 rounded-[8px] px-2 py-2 transition-colors duration-[120ms]",
        jump && "hover:bg-[var(--hover)]",
      )}
    >
      <span className="flex h-[18px] shrink-0 items-center">
        <StatusDot tone={wait ? "waiting" : style.dot} size="sm" />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        {jump ? (
          // The stretched pseudo-element makes the whole row the hit area without nesting controls.
          <button
            type="button"
            onClick={jump}
            className="block w-full cursor-pointer text-left text-[12.5px] font-medium leading-[18px] text-[var(--fg)] outline-none after:absolute after:inset-0 after:rounded-[8px] focus-visible:after:ring-2 focus-visible:after:ring-[var(--accent-soft)]"
          >
            <span className="line-clamp-2 break-words">{item.title}</span>
          </button>
        ) : (
          <div className="line-clamp-2 break-words text-[12.5px] font-medium leading-[18px] text-[var(--fg)]">
            {item.title}
          </div>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11px] leading-4 text-[var(--fg-muted)]">
          <span className="shrink-0 font-mono tabular-nums">
            <IssueOriginIcon issueId={item.issueId} className="mr-1 align-[-2px]" />
            #{issueDisplayKey(item.issueId)}
          </span>
          {wait && (
            <span className="shrink-0 font-medium text-[var(--warning)]">
              {t("autopilot.wait.label")}
            </span>
          )}
          {item.state !== "running" && (
            <span className={cn("shrink-0 font-medium", style.text)}>
              {t(`autopilot.state.${item.state}`)}
            </span>
          )}
          {running && item.startedAt !== undefined && (
            <time
              data-testid="autopilot-item-started"
              dateTime={new Date(item.startedAt).toISOString()}
              className="shrink-0 tabular-nums text-[var(--fg-subtle)]"
            >
              {t("autopilot.panel.startedAt", {
                time: formatAutopilotStartedAt(item.startedAt, i18n.language),
              })}
            </time>
          )}
          {skipped && (
            <span className="truncate">
              {skipReasonText(item.skipReason, t, item.blockers)}
            </span>
          )}
          {!skipped && effectiveModel && (
            <span className="relative z-[1] inline-flex min-w-0 max-w-[60%] shrink-0 items-center gap-1">
              <ModelIdentityLabel
                model={effectiveModel}
                effort={effort}
                iconSize={12}
                detailOnHover
                className="text-[11px] text-[var(--fg-muted)]"
              />
            </span>
          )}
          {!skipped && item.retries > 0 && (
            <span className="shrink-0">
              {t("autopilot.panel.retried", { count: item.retries })}
            </span>
          )}
          {hasDetails && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
              className="touch-target relative z-[1] inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-[4px] text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
            >
              <ChevronRight
                aria-hidden
                strokeWidth={1.5}
                className={cn(
                  "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                  expanded && "rotate-90",
                )}
              />
              {t("hosting.panel.details")}
            </button>
          )}
        </div>
        {running && !wait && <HostingRunningMeta item={item} />}
        {!running && !skipped && <HostingTimeRange item={item} />}
        {!running && item.resultSummary && (
          <HostingTruncatedText
            testId="hosting-result-summary"
            text={item.resultSummary}
            className="text-[11.5px] leading-4 text-[var(--fg-muted)]"
          />
        )}
        {wait && (
          <div
            data-testid="autopilot-user-wait"
            className="text-[11px] leading-4 text-[var(--fg-muted)]"
          >
            <div className="flex flex-wrap items-center gap-x-1.5">
              <span>{t(`autopilot.wait.${wait.reason}`)}</span>
              {wait.count > 1 && (
                <span className="tabular-nums">
                  {t("autopilot.wait.total", { count: wait.count })}
                </span>
              )}
              <QueueWaited queuedAt={wait.since} />
            </div>
            {wait.title && (
              <div className="line-clamp-2 break-words text-[var(--fg)]">{wait.title}</div>
            )}
          </div>
        )}
        {expanded && hasDetails && <HostingItemDetails item={item} reason={reason} />}
      </div>
      {/* The wrapper also swallows clicks on a disabled control, so they never jump. */}
      {action && <div className="relative z-[1] shrink-0 self-center">{action}</div>}
      {jump && (
        <ChevronRight
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0 text-[var(--fg-subtle)]"
          strokeWidth={1.5}
        />
      )}
    </li>
  );
}
