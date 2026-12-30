import type { TFunction } from "i18next";
import { Clock, Loader2, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError, humanizeError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import {
  formatIssueShortKey,
  issueClient,
  type IssueDetail,
  type IssueStartWhenReadyInput,
  type IssueSummary,
} from "../../store/issue-board-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { activeRuleFor, type IssueWaiting } from "./use-issue-waiting.ts";

export type IssueStartOptions = Pick<IssueStartWhenReadyInput, "model" | "thinkingLevel">;

interface IssueWaitingSectionProps {
  readonly scope: { readonly cwd: string; readonly provider?: string };
  readonly detail: IssueDetail;
  readonly allIssues: readonly IssueSummary[];
  readonly waiting: IssueWaiting;
  readonly startOptions: IssueStartOptions;
  /** Another start request is in flight. */
  readonly starting: boolean;
  readonly onStarted: () => void;
  readonly onOpenSession: (sessionId: string) => void;
}

const REASON_KEYS: Readonly<Record<string, string>> = {
  interrupted: "issues.waiting.reason.interrupted",
  cycle: "issues.waiting.reason.cycle",
  rate_limited: "issues.waiting.reason.rateLimited",
  attempts_exhausted: "issues.waiting.reason.attemptsExhausted",
  scan_error: "issues.waiting.reason.scanError",
  condition_error: "issues.waiting.reason.conditionError",
  contribution_missing: "issues.waiting.reason.contributionMissing",
  action_invalid: "issues.waiting.reason.actionInvalid",
  cancelled: "issues.waiting.reason.cancelled",
};

/** The user's words for a reason the rule engine made itself. */
function engineReason(code: string, t: TFunction): string {
  return t(REASON_KEYS[code] ?? "issues.waiting.reason.unknown");
}

/** The engine's last refusal, if it can be shown. */
function lastRefusal(detail: string | undefined, t: TFunction): string | undefined {
  if (!detail) return undefined;
  const humanized = humanizeError(detail, t);
  const text = humanized.category === "unknown" ? humanized.hint : humanized.title;
  // Full issue ids and command names are not for the screen.
  return text && !/\b(?:local|github):\S|\b(?:issue|flow)\.\w/.test(text) ? text : undefined;
}

/** What an issue waits for before it starts by itself, with cancel and start now. */
export function IssueWaitingSection({
  scope,
  detail,
  allIssues,
  waiting,
  startOptions,
  starting,
  onStarted,
  onOpenSession,
}: IssueWaitingSectionProps) {
  const { t } = useTranslation();
  const canStart = useCommandAllowed("issue.start");
  const canCancel = useCommandAllowed("flow.cancel");
  const [pending, setPending] = useState<"save" | "cancel" | "start" | null>(null);
  const [confirming, setConfirming] = useState(false);

  const rule = activeRuleFor(waiting.rules, detail.id);

  // A rule that goes away means the issue may have changed (started, or cancelled elsewhere).
  const previousRule = useRef(rule?.id);
  useEffect(() => {
    if (previousRule.current && !rule) onStarted();
    previousRule.current = rule?.id;
  }, [rule, onStarted]);

  if (waiting.status === "off") return null;

  const label = (id: string, title?: string) => {
    const found = allIssues.find((i) => i.id === id);
    const key = found
      ? formatIssueShortKey(found)
      : formatIssueShortKey({ ref: { providerId: "", key: id.slice(id.indexOf(":") + 1) } });
    const name = found?.title ?? title;
    return name ? `${key} ${name}` : key;
  };
  const unfinished = detail.blockedBy.filter(
    (id) => allIssues.find((i) => i.id === id)?.status !== "done",
  );
  const dependencies: readonly { id: string; label: string; state?: string }[] = rule?.waitingFor
    ?.length
    ? rule.waitingFor.map((d) => ({ id: d.id, label: label(d.id, d.title), state: d.state }))
    : unfinished.map((id) => ({ id, label: label(id) }));
  const offer = !rule && detail.status !== "done" && unfinished.length > 0 && canStart;
  if (!rule && (detail.status === "done" || unfinished.length === 0)) return null;

  const disabled = pending !== null || starting || !waiting.connected;

  const run = async (kind: "save" | "cancel" | "start", fn: () => Promise<void>) => {
    setPending(kind);
    try {
      await fn();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      await waiting.reload();
      setPending(null);
    }
  };

  const handleSave = () =>
    void run("save", async () => {
      await issueClient.startWhenReady(scope, { id: detail.id, ...startOptions });
      toast.success(t("issues.waiting.saved"));
    });

  const handleCancel = (ruleId: string) =>
    void run("cancel", async () => {
      await issueClient.cancelRule(ruleId);
      toast.success(t("issues.waiting.cancelled"));
    });

  const handleStartNow = () => {
    setConfirming(false);
    const action = rule?.do.find((a) => a.command === "issue.start");
    if (!rule || !action) return;
    void run("start", async () => {
      const result = await issueClient.startSaved(scope, action.args ?? {});
      if (!result.ok) {
        toast.error(result.message);
        return;
      }
      toast.success(t("issues.started", { count: 1 }));
      try {
        await issueClient.cancelRule(rule.id);
      } finally {
        onStarted();
        if (result.sessionId) onOpenSession(result.sessionId);
      }
    });
  };

  const spinner = <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />;
  const disconnected = !waiting.connected && (
    <p className="text-[var(--fg-muted)]">{t("issues.waiting.disconnected")}</p>
  );

  if (waiting.status === "loading") {
    return (
      <div className="text-[12px]">
        {disconnected || (
          <p role="status" className="flex items-center gap-1.5 text-[var(--fg-muted)]">
            {spinner}
            {t("issues.waiting.loading")}
          </p>
        )}
      </div>
    );
  }

  if (waiting.status === "error") {
    return (
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <p role="alert" className="min-w-0 text-[var(--danger)]">
          {t("issues.waiting.loadFailed", { reason: formatUserError(waiting.error, t) })}
        </p>
        <Button
          size="sm"
          variant="secondary"
          disabled={!waiting.connected}
          onClick={() => void waiting.reload()}
        >
          {t("issues.waiting.retry")}
        </Button>
        {disconnected}
      </div>
    );
  }

  if (!rule) {
    if (!offer) return null;
    return (
      <div className="flex flex-col items-start gap-1 text-[12px]">
        <Button size="sm" variant="secondary" disabled={disabled} onClick={handleSave}>
          {pending === "save" ? spinner : <Clock className="size-3.5" strokeWidth={1.5} />}
          {t("issues.waiting.startWhenReady")}
        </Button>
        {disconnected}
      </div>
    );
  }

  const problem = rule.status === "blocked" || rule.status === "failed";
  const note = (state: string | undefined) =>
    state === "not_planned"
      ? t("issues.waiting.stateNotPlanned")
      : state === "pr_closed"
        ? t("issues.waiting.statePrClosed")
        : state === "cycle"
          ? t("issues.waiting.stateCycle")
          : state === "unknown"
            ? t("issues.waiting.stateUnknown")
            : undefined;
  // A reason without a code comes from a condition, which words it for the user. Only blocked and
  // failed rules show it: a waiting rule can carry uncoded engine progress text. The sentence is
  // stored in the language of its evaluation, so a blocked rule drops it when the dependency list
  // already explains the problem in the current one.
  const explained =
    rule.status === "blocked" && (rule.waitingFor?.some((d) => note(d.state)) ?? false);
  const reason = rule.reasonCode
    ? engineReason(rule.reasonCode, t)
    : problem && !explained
      ? rule.reason
      : undefined;
  const refusal =
    rule.reasonCode === "attempts_exhausted" ? lastRefusal(rule.reasonDetail, t) : undefined;
  const heading =
    rule.status === "blocked"
      ? t("issues.waiting.blocked")
      : rule.status === "failed"
        ? t("issues.waiting.failed")
        : rule.status === "running"
          ? t("issues.waiting.running")
          : t("issues.waiting.title");

  return (
    <section
      aria-label={heading}
      className="flex flex-col gap-1.5 rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2 text-[12px]"
    >
      <div
        className={
          problem
            ? "flex items-center gap-1.5 font-medium text-[var(--danger)]"
            : "flex items-center gap-1.5 font-medium text-[var(--fg)]"
        }
      >
        <Clock className="size-3.5 shrink-0" strokeWidth={1.5} />
        <span className="min-w-0">{heading}</span>
      </div>
      {reason && <p className="break-words text-[var(--fg-muted)]">{reason}</p>}
      {refusal && (
        <p className="break-words text-[var(--fg-muted)]">
          {t("issues.waiting.lastRefusal", { reason: refusal })}
        </p>
      )}
      {dependencies.length > 0 && (
        <ul className="flex max-h-24 flex-col gap-0.5 overflow-y-auto text-[var(--fg-muted)]">
          {dependencies.map((d) => {
            const extra = note(d.state);
            return (
              <li key={d.id} className="break-words">
                {d.label}
                {extra && <span className="text-[var(--fg)]"> · {extra}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {disconnected}
      {rule.status !== "running" && (
        <div className="flex flex-wrap items-center gap-1.5">
          {canStart && (
            <Button
              size="sm"
              variant="secondary"
              disabled={disabled}
              aria-busy={pending === "start"}
              onClick={() => setConfirming(true)}
            >
              {pending === "start" ? spinner : <Play className="size-3.5" strokeWidth={1.5} />}
              {pending === "start" ? t("issues.starting") : t("issues.waiting.startNow")}
            </Button>
          )}
          {canCancel && (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              aria-busy={pending === "cancel"}
              onClick={() => handleCancel(rule.id)}
            >
              {pending === "cancel" && spinner}
              {t("issues.waiting.cancel")}
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title={t("issues.waiting.confirmTitle")}
        description={
          dependencies.length > 0
            ? t("issues.waiting.confirmDescription", {
                list: dependencies.map((d) => d.label).join(t("issues.waiting.separator")),
              })
            : t("issues.waiting.confirmNoDependencies")
        }
        confirmLabel={t("issues.waiting.startNow")}
        cancelLabel={t("common.cancel")}
        confirmVariant="primary"
        onConfirm={handleStartNow}
        onCancel={() => setConfirming(false)}
      />
    </section>
  );
}
