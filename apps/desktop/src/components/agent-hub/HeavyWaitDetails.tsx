import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { describeBashCommand } from "../../lib/bash-command-display.ts";
import { cn } from "../../lib/cn.ts";
import {
  formatHeavyWaitAhead,
  type HeavyTaskHolder,
  type HeavyTaskWaitInfo,
} from "../../lib/heavy-wait.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { useCommandIndex } from "../stream/use-command-index.ts";
import { formatDurationShort } from "./agent-hub-format.ts";
import { DetailsTrigger, QueueWaited } from "./AgentQueueDetails.tsx";

/** Ticks on its own, like `QueueWaited`, so the list around it stays still. */
function RanFor({ since }: { readonly since: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [since]);
  return (
    <span className="shrink-0 text-[11px] tabular-nums text-[var(--fg-subtle)]">
      {t("heavyWait.ranFor", { duration: formatDurationShort(now - since) })}
    </span>
  );
}

function HolderRows({
  holders,
  onNavigate,
}: {
  readonly holders: readonly HeavyTaskHolder[];
  readonly onNavigate?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const commandIndex = useCommandIndex();
  return (
    <ul data-testid="heavy-wait-holders" className="max-h-48 overflow-y-auto overscroll-contain">
      {holders.map((holder, index) => {
        const command = describeBashCommand(holder.command, t, commandIndex)?.title ?? holder.command;
        const where = [holder.projectName, holder.sessionTitle || t("agentQueue.untitledSession")]
          .filter(Boolean)
          .join(" · ");
        const body = (
          <>
            <span className="flex w-full min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--fg)]">
                {command}
              </span>
              <RanFor since={holder.since} />
            </span>
            <span className="w-full truncate text-[11px] text-[var(--fg-subtle)]">{where}</span>
          </>
        );
        const rowClass = "flex h-10 w-full flex-col justify-center rounded-[6px] px-1.5 text-left";
        const sessionId = holder.sessionId;
        return (
          <li key={`${sessionId ?? ""}:${holder.since}:${index}`}>
            {sessionId ? (
              <button
                type="button"
                onClick={() => {
                  onNavigate?.();
                  useAgentHubStore.getState().closeHub();
                  void useSessionStore.getState().selectSession(sessionId);
                }}
                className={cn(
                  rowClass,
                  "touch-target cursor-pointer transition-colors duration-[120ms] hover:bg-[var(--hover)]",
                )}
              >
                {body}
              </button>
            ) : (
              <div className={rowClass}>{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Who holds the heavy-task slots and where this task stands in line. */
export function HeavyWaitDetails({
  wait,
  onNavigate,
  className,
}: {
  readonly wait: HeavyTaskWaitInfo;
  readonly onNavigate?: (() => void) | undefined;
  readonly className?: string;
}) {
  const { t } = useTranslation();
  return (
    <div data-testid="heavy-wait-details" className={cn("space-y-2 text-[12px]", className)}>
      <div>
        <p className="font-medium text-[var(--fg)]">{t("heavyWait.title")}</p>
        <p className="mt-0.5 flex flex-wrap gap-x-2.5 text-[11.5px] text-[var(--fg-subtle)]">
          <QueueWaited queuedAt={wait.since} />
          <span className="tabular-nums">{formatHeavyWaitAhead(t, wait)}</span>
          <span className="tabular-nums">
            {t("heavyWait.usage", { inUse: wait.holders.length, limit: wait.limit })}
          </span>
        </p>
      </div>
      {wait.holders.length > 0 && (
        <div className="-mx-1.5">
          <HolderRows holders={wait.holders} onNavigate={onNavigate} />
        </div>
      )}
    </div>
  );
}

export function HeavyWaitTrigger({
  wait,
  name,
  onNavigate,
}: {
  readonly wait: HeavyTaskWaitInfo;
  readonly name: string;
  readonly onNavigate?: (() => void) | undefined;
}) {
  return (
    <DetailsTrigger name={name} testId="heavy-wait-trigger" onNavigate={onNavigate}>
      {(navigated) => <HeavyWaitDetails wait={wait} onNavigate={navigated} />}
    </DetailsTrigger>
  );
}
