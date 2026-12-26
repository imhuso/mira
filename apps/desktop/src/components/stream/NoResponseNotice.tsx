import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { isDraftSessionId } from "../../store/session/stream-reducers.ts";
import type { ChatMessage } from "../../store/session/types.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { formatElapsedClock } from "../composer/RunningStatusBar.tsx";
import { Button } from "../ui/button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";

export const NO_RESPONSE_TIMEOUT_MS = 15_000;

/** Status, model, usage and checkpoint events are not output; blank deltas are not either. */
export function hasModelOutput(message: ChatMessage): boolean {
  return (
    message.text.trim().length > 0 ||
    message.thinking.trim().length > 0 ||
    message.toolCalls.length > 0
  );
}

/**
 * Status line of a turn that has produced no model output yet. Past the threshold
 * it turns into the elapsed wait with "retry" and "stop all".
 */
export function ModelWaitIndicator({
  message,
  blocked,
  showIndicator,
}: {
  readonly message: ChatMessage;
  /** An approval is pending: the turn is waiting on the user, not on the model. */
  readonly blocked: boolean;
  /** Whether the plain running line applies (hidden while a thinking block shows progress). */
  readonly showIndicator: boolean;
}) {
  const { t } = useTranslation();
  const sessionId = useSessionStore((s) => s.activeSessionId);
  const waitingElsewhere = useSessionStore((s) => {
    const id = s.activeSessionId;
    if (!id) return false;
    const state = (s.sessionsById[id] ?? s.sessions.find((x) => x.id === id))?.activity?.state;
    return (
      state === "waiting_approval" ||
      state === "waiting_input" ||
      state === "waiting_agents" ||
      Boolean(s.messagesBySession[id]?.some((m) => m.compaction && m.status === "streaming"))
    );
  });
  const abortSession = useSessionStore((s) => s.abortSession);
  const retryUnresponsiveTurn = useSessionStore((s) => s.retryUnresponsiveTurn);

  // Turn start, not mount time, so the wait survives reloads and session switches.
  const since = message.turnMetrics?.startedAt ?? message.timestamp;
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const slow = now - since >= NO_RESPONSE_TIMEOUT_MS;

  useEffect(() => {
    setNow(Date.now());
    setError(null);
  }, [since]);

  useEffect(() => {
    const delay = slow ? 1000 : Math.max(0, since + NO_RESPONSE_TIMEOUT_MS - Date.now());
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [now, since, slow]);

  if (!slow || blocked || waitingElsewhere || !sessionId) {
    if (!showIndicator) return null;
    return (
      <div className="flex min-h-7 items-center gap-2 text-[12.5px] text-[var(--fg-subtle)]">
        <StatusDot tone="running" />
        <span className="shimmer-text">
          {message.hasEvent ? t("stream.working") : t("stream.starting")}
        </span>
      </div>
    );
  }

  const run = (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    void action()
      .catch((err: unknown) => setError(formatUserError(err, t)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="ui-fade-up flex flex-col gap-1 text-[12.5px] text-[var(--fg-subtle)]">
      <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
        <StatusDot tone="waiting" />
        <span>
          {t("stream.noResponse")}
          <span className="ml-1.5 inline-block min-w-[4ch] tabular-nums">
            {formatElapsedClock(now - since)}
          </span>
        </span>
        <span className="inline-flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            // A not-yet-created session has no turn to abort and resend.
            disabled={busy || isDraftSessionId(sessionId)}
            onClick={() => run(() => retryUnresponsiveTurn(sessionId, message.id))}
          >
            {t("stream.retry")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() =>
              run(() =>
                abortSession(sessionId, { cascade: true, jobs: true, throwOnError: true }),
              )
            }
          >
            {t("stream.stopAll")}
          </Button>
        </span>
      </div>
      {error && (
        <div role="alert" className="text-[12px] text-[var(--danger)]">
          {error}
        </div>
      )}
    </div>
  );
}
