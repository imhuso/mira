import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { selectScopeAgents, collectScopeSessionIds } from "../../store/agent-hub-scope.ts";
import { type AgentRecordView, isAgentEffectivelyActive } from "../../store/agent-hub-store.ts";
import { isDraftSessionId } from "../../store/session/stream-reducers.ts";
import type { ChatMessage } from "../../store/session/types.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { formatElapsedClock } from "../composer/RunningStatusBar.tsx";
import { type BashJobSnapshot, isActiveJob } from "../status-line/background-jobs.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { StatusDot } from "../ui/status-dot.tsx";

export const NO_RESPONSE_TIMEOUT_MS = 15_000;
/** The model already hangs: a slow count must not hold up stopping as well. */
const STOP_IMPACT_TIMEOUT_MS = 2_000;

interface StopImpact {
  readonly agents: number;
  readonly jobs: number;
}

/** What "stop all" ends besides the turn itself, or `null` when Core does not tell in time. */
async function loadStopImpact(sessionId: string): Promise<StopImpact | null> {
  const client = getCoreClient();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all([
        client.query<{ all: boolean }, readonly AgentRecordView[]>({
          name: "agents.list",
          params: { all: true },
        }),
        client.query<{ sessionId: string }, { readonly jobs: readonly BashJobSnapshot[] }>({
          name: "session.jobs",
          params: { sessionId: "all" },
        }),
      ]).then(([agents, { jobs }]) => {
        const tree = collectScopeSessionIds(sessionId, agents);
        return {
          agents: selectScopeAgents(agents, sessionId).filter(isAgentEffectivelyActive).length,
          // Services survive "stop all".
          jobs: jobs.filter((j) => j.kind === "job" && isActiveJob(j) && tree.has(j.sessionId))
            .length,
        };
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), STOP_IMPACT_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Status, model, usage and checkpoint events are not output; blank deltas are not either. */
export function hasModelOutput(message: ChatMessage): boolean {
  return (
    message.text.trim().length > 0 ||
    message.thinking.trim().length > 0 ||
    message.toolCalls.length > 0
  );
}

/** The turn waits on the user, on agents or on compaction rather than on the model. */
function useWaitingElsewhere(): boolean {
  return useSessionStore((s) => {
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
}

/** When the last finished step ended, or `undefined` while text or thinking is still open. */
function lastStepEndedAt(message: ChatMessage): number | undefined {
  const last = message.segments?.at(-1);
  if (last?.kind === "thinking") return last.endedAt;
  if (last?.kind !== "tools") return undefined;
  const ends = message.toolCalls.flatMap((tc) => (tc.endedAt === undefined ? [] : [tc.endedAt]));
  return ends.length > 0 ? Math.max(...ends) : undefined;
}

/**
 * Status line of a turn that already produced output. Models can think for minutes without
 * sending anything, so past the threshold it shows how long nothing new has arrived. It offers
 * no retry: that would rewind the whole turn and drop the work done so far.
 */
export function MidTurnWaitIndicator({
  message,
  blocked,
  showIndicator,
}: {
  readonly message: ChatMessage;
  /** An approval is pending or a tool is running: the turn is not waiting on the model. */
  readonly blocked: boolean;
  readonly showIndicator: boolean;
}) {
  const { t } = useTranslation();
  const waitingElsewhere = useWaitingElsewhere();
  const retrying = useSessionStore((s) =>
    Boolean(s.activeSessionId && s.retryBySession[s.activeSessionId]),
  );
  const paused = blocked || waitingElsewhere || retrying;

  // Usage and model events also replace the message; only these fields are output.
  const progress = [
    message.id,
    message.text.length,
    message.thinking.length,
    message.toolCalls.length,
    message.toolCalls.filter((tc) => tc.status === "running").length,
    paused,
  ].join(":");
  const seen = useRef<{ readonly progress: string; readonly at: number } | null>(null);
  if (seen.current?.progress !== progress) {
    // On mount, a finished step tells when the wait began, so it survives session switches.
    const at = seen.current === null ? lastStepEndedAt(message) : undefined;
    seen.current = { progress, at: at ?? Date.now() };
  }
  const since = seen.current.at;

  const [, tick] = useState(0);
  useEffect(() => {
    if (paused) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const left = since + NO_RESPONSE_TIMEOUT_MS - Date.now();
      timer = setTimeout(() => {
        tick((n) => n + 1);
        schedule();
      }, left > 0 ? left : 1000);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [since, paused]);

  const waited = Date.now() - since;
  const slow = !paused && waited >= NO_RESPONSE_TIMEOUT_MS;
  if (!slow && !showIndicator) return null;
  return (
    <div className="flex min-h-7 items-center gap-2 text-[12.5px] text-[var(--fg-subtle)]">
      <StatusDot tone="running" />
      {slow ? (
        <span>
          {t("stream.noNewOutput")}
          <span className="ml-1.5 inline-block min-w-[4ch] tabular-nums">
            {formatElapsedClock(waited)}
          </span>
        </span>
      ) : (
        <span className="shimmer-text">{t("stream.working")}</span>
      )}
    </div>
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
  const waitingElsewhere = useWaitingElsewhere();
  const abortSession = useSessionStore((s) => s.abortSession);
  const retryUnresponsiveTurn = useSessionStore((s) => s.retryUnresponsiveTurn);

  // Turn start, not mount time, so the wait survives reloads and session switches.
  const since = message.turnMetrics?.startedAt ?? message.timestamp;
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [impact, setImpact] = useState<StopImpact | null>(null);
  const slow = now - since >= NO_RESPONSE_TIMEOUT_MS;

  useEffect(() => {
    setNow(Date.now());
    setError(null);
    setConfirmOpen(false);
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

  const stopAll = async () => {
    try {
      await abortSession(sessionId, { cascade: true, jobs: true, throwOnError: true });
    } finally {
      setConfirmOpen(false);
    }
  };

  const requestStopAll = async () => {
    const next = isDraftSessionId(sessionId)
      ? { agents: 0, jobs: 0 }
      : await loadStopImpact(sessionId);
    if (next && next.agents === 0 && next.jobs === 0) {
      await stopAll();
      return;
    }
    setImpact(next);
    setConfirmOpen(true);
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
            variant="secondary"
            size="sm"
            // A not-yet-created session has no turn to abort and resend.
            disabled={busy || isDraftSessionId(sessionId)}
            onClick={() => run(() => retryUnresponsiveTurn(sessionId, message.id))}
          >
            {t("stream.retry")}
          </Button>
          <span aria-hidden="true" className="mx-1.5 h-3.5 w-px bg-[var(--border)]" />
          <Button
            variant="ghost"
            size="sm"
            className="text-[var(--danger)] hover:text-[var(--danger)]"
            disabled={busy}
            onClick={() => run(requestStopAll)}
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
      <ConfirmDialog
        open={confirmOpen}
        title={t("stream.stopAllConfirmTitle")}
        description={t(impact ? "stream.stopAllConfirmDesc" : "stream.stopAllConfirmUnknown")}
        confirmLabel={t("stream.stopAll")}
        cancelLabel={t("common.cancel")}
        busy={busy}
        onConfirm={() => run(stopAll)}
        onCancel={() => setConfirmOpen(false)}
      >
        {impact && (
          <ul className="mt-2 list-disc space-y-0.5 pl-5 text-[12.5px] leading-[19px] text-[var(--fg)]">
            {impact.agents > 0 && <li>{t("stream.stopAllAgents", { count: impact.agents })}</li>}
            {impact.jobs > 0 && <li>{t("stream.stopAllJobs", { count: impact.jobs })}</li>}
          </ul>
        )}
      </ConfirmDialog>
    </div>
  );
}
