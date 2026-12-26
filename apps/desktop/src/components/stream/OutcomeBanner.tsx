import type { SessionOutcome, SessionOutcomeState } from "@mira/ui-api";
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  Clock,
  Hand,
  MessageSquare,
  Play,
  ShieldAlert,
} from "lucide-react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { ChatMessage } from "../../store/session/types.ts";
import { Button } from "../ui/button.tsx";

type OutcomeMessageProbe = Pick<
  ChatMessage,
  | "role"
  | "text"
  | "segments"
  | "userShell"
  | "shaken"
  | "compaction"
  | "modelFallback"
>;

/**
 * Returns true when the latest turn already has visible assistant prose text
 * (not just tool calls / thinking / synthetic system cards).
 */
export function hasVisibleTrailingAssistantText(
  messages: readonly OutcomeMessageProbe[],
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      return false;
    }
    if (msg.userShell || msg.shaken || msg.compaction || msg.modelFallback) {
      continue;
    }
    if (msg.text.trim().length > 0) {
      return true;
    }
    if (
      msg.segments?.some(
        (seg) => seg.kind === "text" && seg.text.trim().length > 0,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Shows the inline OutcomeBanner below the transcript when:
 * - the session has remaining `userTodo` items, OR
 * - the session concluded (`done` / `can_close` / `background`) with a summary/detail
 *   but the latest turn has no visible assistant reply text (e.g. tool-only finish).
 */
export function shouldShowInlineOutcomeBanner(
  outcome: SessionOutcome | null | undefined,
  sessionStatus: string | undefined,
  messages: readonly OutcomeMessageProbe[],
  loadingHistory = false,
): boolean {
  if (!outcome || sessionStatus === "running" || loadingHistory) {
    return false;
  }
  if (outcome.state === "needs_user" || outcome.state === "blocked") {
    return false;
  }
  if (outcome.userTodo && outcome.userTodo.length > 0) {
    return true;
  }
  const hasTakeaway = Boolean(
    outcome.summary?.trim() || outcome.detail?.trim(),
  );
  if (!hasTakeaway) {
    return false;
  }
  return !hasVisibleTrailingAssistantText(messages);
}

export interface OutcomeBannerProps {
  readonly outcome: SessionOutcome;
  readonly variant?: "inline" | "docked";
  readonly onContinue?: () => void;
  /** Focus the composer so the user can answer the pending decision. */
  readonly onReply?: () => void;
  /** Present only when the session's delivery allows archiving. */
  readonly onArchive?: () => void;
  /** The outcome's options are waiting in the docked choice card; defer actions to it. */
  readonly choicePending?: boolean;
}

function outcomeToneVar(
  state: SessionOutcomeState,
  hasUserTodo: boolean,
): string {
  if (state === "done" && hasUserTodo) {
    return "var(--warning)";
  }
  switch (state) {
    case "done":
    case "can_close":
      return "var(--success)";
    case "needs_user":
      return "var(--warning)";
    case "blocked":
      return "var(--danger)";
    case "background":
      return "var(--info)";
  }
}

function OutcomeIcon({
  state,
  hasUserTodo,
}: {
  readonly state: SessionOutcomeState;
  readonly hasUserTodo: boolean;
}) {
  const cls = "size-3.5";
  if (state === "done" && hasUserTodo) {
    return <AlertCircle className={cls} strokeWidth={1.65} />;
  }
  switch (state) {
    case "done":
    case "can_close":
      return <CheckCircle2 className={cls} strokeWidth={1.65} />;
    case "needs_user":
      return <Hand className={cls} strokeWidth={1.65} />;
    case "blocked":
      return <ShieldAlert className={cls} strokeWidth={1.65} />;
    case "background":
      return <Clock className={cls} strokeWidth={1.65} />;
    default:
      return <AlertCircle className={cls} strokeWidth={1.65} />;
  }
}

export const OutcomeBanner = memo(function OutcomeBanner({
  outcome,
  variant = "inline",
  onContinue,
  onReply,
  onArchive,
  choicePending = false,
}: OutcomeBannerProps) {
  const { t } = useTranslation();
  const hasUserTodo = Boolean(outcome.userTodo?.length);
  const doneWithUserTodo = outcome.state === "done" && hasUserTodo;
  const toneVar = outcomeToneVar(outcome.state, hasUserTodo);
  const labelKey = doneWithUserTodo
    ? "outcome.state.done_with_todo"
    : `outcome.state.${outcome.state}`;
  const isActionable =
    outcome.state === "needs_user" || outcome.state === "blocked";
  const highlightSurface = isActionable || doneWithUserTodo;
  // needs_user waits on the user's answer or external action: "continue" alone
  // would just rerun without the decision, so offer reply / archive instead.
  const needsUser = outcome.state === "needs_user";
  const showContinue =
    Boolean(onContinue) && isActionable && !needsUser && !choicePending;
  const showReply = Boolean(onReply) && (needsUser || (variant === "docked" && isActionable)) && !choicePending;
  const showArchive = Boolean(onArchive) && needsUser && !choicePending;

  if (variant === "docked") {
    const heading = outcome.summary?.trim() || t(labelKey);
    const detailText = outcome.detail?.trim();
    const hasTodos = Boolean(outcome.userTodo && outcome.userTodo.length > 0);
    return (
      <div
        role="status"
        data-testid="outcome-docked-card"
        className="overflow-hidden rounded-[16px] border border-[var(--border-strong)] bg-[var(--surface-raised)] shadow-[var(--shadow-composer)]"
      >
        <div className="flex items-start justify-between gap-2.5 border-b border-[var(--border)] px-3.5 py-2.5">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <span
              aria-hidden="true"
              style={{
                background: `color-mix(in srgb, ${toneVar} 12%, transparent)`,
                color: toneVar,
              }}
              className="mt-[1px] inline-flex size-6 shrink-0 items-center justify-center rounded-[7px]"
            >
              <OutcomeIcon state={outcome.state} hasUserTodo={hasTodos} />
            </span>
            <p className="min-w-0 flex-1 pt-[2px] text-[13px] font-medium leading-[19px] tracking-[-0.012em] text-[var(--fg)]">
              {heading}
            </p>
          </div>
          <span
            style={{
              background: `color-mix(in srgb, ${toneVar} 12%, transparent)`,
              color: toneVar,
            }}
            className="mt-[3px] inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium"
          >
            {t(labelKey)}
          </span>
        </div>

        {(detailText || hasTodos) && (
          <div className="space-y-2 px-3.5 py-2.5">
            {detailText && (
              <p className="whitespace-pre-line text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
                {detailText}
              </p>
            )}
            {hasTodos && outcome.userTodo && (
              <ul className="space-y-1.5 text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
                {outcome.userTodo.map((item, idx) => (
                  <li key={`${idx}-${item}`} className="flex items-start gap-2">
                    <span
                      aria-hidden="true"
                      style={{ background: toneVar }}
                      className="mt-[7px] size-1.5 shrink-0 rounded-full opacity-80"
                    />
                    <span className="min-w-0 flex-1">{item}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {(showContinue || showReply || showArchive) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-3 py-2">
            <div className="flex min-w-0 items-center gap-1.5">
              {showArchive && (
                <Button variant="ghost" size="sm" onClick={onArchive}>
                  <Archive className="size-3.5" strokeWidth={1.5} />
                  {t("outcome.handledArchive")}
                </Button>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {showReply && (
                <Button
                  variant={showContinue ? "secondary" : "brand"}
                  size="sm"
                  onClick={onReply}
                  className={showContinue ? undefined : "px-3"}
                >
                  <MessageSquare className="size-3.5" strokeWidth={1.5} />
                  {t("outcome.reply")}
                </Button>
              )}
              {showContinue && (
                <Button
                  variant="brand"
                  size="sm"
                  onClick={onContinue}
                  className="px-3"
                >
                  <Play className="size-3.5" strokeWidth={1.5} />
                  {t("stream.interruptedContinue")}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      role="status"
      style={
        highlightSurface
          ? {
              borderColor: `color-mix(in srgb, ${toneVar} 26%, var(--border))`,
            }
          : undefined
      }
      className={
        highlightSurface
          ? "ui-fade-up rounded-[12px] border bg-[var(--surface-raised)] px-3.5 py-2.5 shadow-[var(--shadow-card)]"
          : "ui-fade-up rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2 shadow-[var(--shadow-card)]"
      }
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <span
            aria-hidden="true"
            style={{ color: toneVar }}
            className="relative top-[2px] inline-flex shrink-0 items-center"
          >
            <OutcomeIcon state={outcome.state} hasUserTodo={hasUserTodo} />
          </span>
          <p className="min-w-0 flex-1 text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
            <span
              style={highlightSurface ? { color: toneVar } : undefined}
              className={
                highlightSurface
                  ? "font-medium tracking-[-0.01em]"
                  : "font-medium tracking-[-0.01em] text-[var(--fg)]"
              }
            >
              {t(labelKey)}
            </span>
            {outcome.summary && (
              <>
                <span
                  aria-hidden="true"
                  className="mx-1.5 text-[var(--fg-subtle)]"
                >
                  ·
                </span>
                <span>{outcome.summary}</span>
              </>
            )}
            {choicePending && (
              <span className="block text-[12px] leading-[18px] text-[var(--fg-subtle)]">
                {t("outcome.choosePending")}
              </span>
            )}
          </p>
        </div>

        {(showContinue || showReply || showArchive) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {showReply && (
              <Button variant="secondary" size="sm" onClick={onReply}>
                <MessageSquare className="size-3.5" strokeWidth={1.5} />
                {t("outcome.reply")}
              </Button>
            )}
            {showArchive && (
              <Button variant="ghost" size="sm" onClick={onArchive}>
                <Archive className="size-3.5" strokeWidth={1.5} />
                {t("outcome.handledArchive")}
              </Button>
            )}
            {showContinue && (
              <Button variant="secondary" size="sm" onClick={onContinue}>
                <Play className="size-3.5" strokeWidth={1.5} />
                {t("stream.interruptedContinue")}
              </Button>
            )}
          </div>
        )}
      </div>

      {outcome.detail?.trim() && (
        <p className="mt-1.5 whitespace-pre-line pl-[22px] text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {outcome.detail.trim()}
        </p>
      )}

      {outcome.userTodo && outcome.userTodo.length > 0 && (
        <ul className="mt-2 space-y-1 border-t border-[var(--border)] pt-2 pl-[22px] text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {outcome.userTodo.map((item, idx) => (
            <li key={`${idx}-${item}`} className="flex items-start gap-2">
              <span
                aria-hidden="true"
                className="mt-[7px] size-1 shrink-0 rounded-full bg-[var(--fg-subtle)]"
              />
              <span>{item}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
