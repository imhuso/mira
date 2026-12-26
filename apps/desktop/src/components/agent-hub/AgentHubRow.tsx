import type { AgentAttention } from "@mira/ui-api";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  isAgentReportedEarly,
  isAgentRetiredAfterCompletion,
  isAgentStalled,
  isUserAttention,
  type AgentRecordView,
  type TeamAlertView,
} from "../../store/agent-hub-store.ts";
import { StatusDot } from "../ui/status-dot.tsx";
import {
  formatAgentStatus,
  formatDurationShort,
  statusBadgeClass,
  statusToDot,
} from "./agent-hub-format.ts";
import { displayAgentStatus } from "../../lib/agent-queue.ts";
import { QueueWaited } from "./AgentQueueDetails.tsx";

export interface AgentHubRowProps {
  readonly agent: AgentRecordView;
  readonly displayName: string;
  /** Localized role, omitted when it would repeat the name. */
  readonly roleLabel?: string;
  /** Why it is waiting, else the current action, else the task. */
  readonly secondary: string;
  readonly alert?: TeamAlertView;
  readonly attention?: AgentAttention | undefined;
  readonly selected: boolean;
  readonly now: number;
  readonly onSelect: (agentId: string) => void;
}

/**
 * One roster line of the Agent Hub master list: status dot,
 * name, role and status badge on top; reason or current action and elapsed time below.
 * Fixed two-line height so status changes never move neighbouring rows.
 */
export const AgentHubRow = memo(function AgentHubRow({
  agent,
  displayName,
  roleLabel,
  secondary,
  alert,
  attention,
  selected,
  now,
  onSelect,
}: AgentHubRowProps) {
  const { t } = useTranslation();
  const opts = {
    reportedEarly: isAgentReportedEarly(agent),
    stalled: isAgentStalled(agent, alert),
    retired: isAgentRetiredAfterCompletion(agent),
    attention,
  };
  const forUser = isUserAttention(attention);
  const status = displayAgentStatus(agent);
  const durationMs = Math.max(0, (agent.endedAt ?? now) - agent.startedAt);
  return (
    <button
      type="button"
      data-testid={`hub-agent-row-${agent.id}`}
      data-hub-row-id={agent.id}
      data-hub-attention-item={forUser ? "true" : undefined}
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(agent.id)}
      className={cn(
        "flex h-[50px] w-full cursor-pointer flex-col justify-center gap-0.5 rounded-[8px] px-2.5 text-left transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
        selected ? "bg-[var(--selected)]" : "hover:bg-[var(--hover)]",
      )}
    >
      <span className="flex w-full min-w-0 items-center gap-2">
        <StatusDot tone={statusToDot(status, opts)} size="sm" />
        <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
          {displayName}
        </span>
        {roleLabel && (
          <span className="max-w-[96px] shrink-0 truncate text-[11px] text-[var(--fg-subtle)]">
            {roleLabel}
          </span>
        )}
        <span
          className={cn(
            "ml-auto inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
            statusBadgeClass(status, opts),
          )}
        >
          {formatAgentStatus(t, status, opts)}
        </span>
      </span>
      <span className="flex w-full min-w-0 items-center gap-2 pl-[14px] text-[11.5px] text-[var(--fg-subtle)]">
        <span className={cn("min-w-0 flex-1 truncate", forUser && "text-[var(--fg-muted)]")}>
          {secondary || "\u00a0"}
        </span>
        {agent.queue ? (
          <span className="shrink-0 text-[11px]">
            <QueueWaited queuedAt={agent.queue.queuedAt} />
          </span>
        ) : (
          agent.startedAt > 0 && (
            <span className="shrink-0 font-mono text-[11px] tabular-nums">
              {formatDurationShort(durationMs)}
            </span>
          )
        )}
      </span>
    </button>
  );
});
