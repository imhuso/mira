import type { StatusItem } from "@mira/ui-api";
import { Timer } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatStatusItemTooltip } from "../../lib/status-line-tooltip.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { resolveLiveSessionTimeDisplay } from "./status-line-display.ts";

function toneTextClass(tone: StatusItem["tone"]): string {
  if (tone === "danger") return "text-[var(--danger)]";
  if (tone === "warning") return "text-[var(--warning)]";
  return "text-[var(--fg-subtle)]";
}

export function useLiveSessionTime(
  item: StatusItem,
  sessionId: string | null,
  snapshotUpdatedAt?: number,
) {
  const { t } = useTranslation();

  const sessionRunning = useSessionStore((s) => {
    if (!sessionId) return false;
    const sess =
      s.sessionsById[sessionId] ?? s.sessions.find((x) => x.id === sessionId);
    return sess?.status === "running";
  });

  const streamingTurnStartedAt = useSessionStore((s) => {
    if (!sessionId) return undefined;
    const list = s.messagesBySession[sessionId];
    if (!list) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m?.role === "assistant" && m.status === "streaming") {
        return m.turnMetrics?.startedAt ?? m.timestamp;
      }
    }
    return undefined;
  });

  const lastEndedTurnAt = useSessionStore((s) => {
    if (!sessionId) return undefined;
    const list = s.messagesBySession[sessionId];
    if (!list) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m?.role === "assistant" && m.turnMetrics?.endedAt !== undefined) {
        return m.turnMetrics.endedAt;
      }
    }
    return undefined;
  });

  const shouldTick =
    Boolean(item.timing) &&
    sessionRunning &&
    (item.timing?.turnStartedAt !== undefined ||
      streamingTurnStartedAt !== undefined);

  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    if (!shouldTick) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [
    shouldTick,
    sessionId,
    item.timing?.baseActiveMs,
    item.timing?.turnStartedAt,
    streamingTurnStartedAt,
  ]);

  const live = resolveLiveSessionTimeDisplay({
    item,
    now,
    sessionRunning,
    streamingTurnStartedAt,
    lastEndedTurnAt,
    snapshotUpdatedAt,
  });

  const rawTooltip = item.timing
    ? live.activeLabel && live.sessionLabel
      ? t("statusLine.tooltip.sessionTimeActive", {
          active: live.activeLabel,
          session: live.sessionLabel,
        })
      : live.sessionLabel
        ? t("statusLine.tooltip.sessionTimeOnly", {
            session: live.sessionLabel,
          })
        : formatStatusItemTooltip(item, t)
    : formatStatusItemTooltip(item, t);

  return {
    text: live.text,
    rawTooltip,
  };
}

export const StatusTimeItem = memo(function StatusTimeItem({
  item,
  sessionId,
  snapshotUpdatedAt,
  onActivate,
}: {
  readonly item: StatusItem;
  readonly sessionId: string | null;
  readonly snapshotUpdatedAt?: number;
  readonly onActivate: (item: StatusItem) => void;
}) {
  const { t } = useTranslation();
  const { text, rawTooltip } = useLiveSessionTime(
    item,
    sessionId,
    snapshotUpdatedAt,
  );

  const tooltipText = rawTooltip
    ? `${rawTooltip} · ${t("statusLine.tooltip.clickOverviewHint")}`
    : undefined;

  const button = (
    <button
      type="button"
      data-testid="status-time-trigger"
      onClick={() => onActivate(item)}
      aria-label={rawTooltip ?? text}
      className={cn(
        "inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] tabular-nums whitespace-nowrap transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]",
        toneTextClass(item.tone),
      )}
    >
      <Timer className="size-3 shrink-0" strokeWidth={1.5} />
      <span className="max-w-[168px] truncate">{text}</span>
    </button>
  );

  if (tooltipText) {
    return (
      <Tooltip content={tooltipText} side="top">
        {button}
      </Tooltip>
    );
  }
  return button;
});

export const StatusOverflowTimeValue = memo(function StatusOverflowTimeValue({
  item,
  sessionId,
  snapshotUpdatedAt,
}: {
  readonly item: StatusItem;
  readonly sessionId: string | null;
  readonly snapshotUpdatedAt?: number;
}) {
  const { text } = useLiveSessionTime(item, sessionId, snapshotUpdatedAt);
  return <>{text}</>;
});
