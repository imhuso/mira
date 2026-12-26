import { ArrowUpRight, Check, X } from "lucide-react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  getLocalizedRoleLabel,
  stripRedundantRolePrefix,
} from "../../lib/role-display.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { resolveRoleVisualMeta } from "../settings/role-types.ts";
import { Button } from "../ui/button.tsx";

export interface SubagentCardData {
  readonly agentId: string;
  readonly childSessionId?: string;
  readonly role?: string;
  readonly status: "running" | "done" | "error" | "killed";
  readonly summary?: string;
}

/**
 * Inline subagent card in the message stream showing name/role, status,
 * progress summary, and a direct button to open the child session.
 */
export const SubagentCard = memo(function SubagentCard({
  agent,
  onOpenSession,
}: {
  readonly agent: SubagentCardData;
  readonly onOpenSession?: (childSessionId: string) => void;
}) {
  const { t } = useTranslation();
  const liveAgent = useAgentHubStore((s) => s.agentById[agent.agentId]);
  const roleLabels = useAgentHubStore((s) => s.roleLabels);

  const isRunning = agent.status === "running";
  const isError = agent.status === "error" || agent.status === "killed";
  const statusLabel = t(`stream.subagentStatus.${agent.status}`, {
    defaultValue: agent.status,
  });
  const rawDisplayName = liveAgent?.name ?? agent.agentId;
  const role = agent.role ?? liveAgent?.role;
  const roleLabel = role ? getLocalizedRoleLabel(role, t, roleLabels) : undefined;
  const showRoleBadge = Boolean(
    roleLabel && roleLabel.toLowerCase() !== rawDisplayName.toLowerCase(),
  );
  const displayName =
    showRoleBadge && roleLabel
      ? stripRedundantRolePrefix(rawDisplayName, roleLabel)
      : rawDisplayName;
  const childSessionId = agent.childSessionId ?? liveAgent?.childSessionId;
  const summary = agent.summary ?? liveAgent?.lastActivity;
  const roleVisual = resolveRoleVisualMeta(role ?? "");
  const RoleIcon = roleVisual.icon;

  return (
    <div
      data-testid="subagent-card"
      data-agent-status={agent.status}
      className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2.5"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span
          style={{
            color: roleVisual.toneVar,
            background: `color-mix(in srgb, ${roleVisual.toneVar} 10%, transparent)`,
            borderColor: `color-mix(in srgb, ${roleVisual.toneVar} 16%, transparent)`,
          }}
          className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-[8px] border"
        >
          <RoleIcon className="size-3.5" strokeWidth={1.5} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
              {displayName}
            </span>
            {showRoleBadge && (
              <span className="shrink-0 rounded-[4px] bg-[var(--surface)] px-1.5 py-[1px] text-[10.5px] text-[var(--fg-subtle)]">
                {roleLabel}
              </span>
            )}
            <span
              className={cn(
                "inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[10.5px] font-medium",
                isRunning && "bg-[var(--hover)] text-[var(--brand)]",
                agent.status === "done" && "bg-[var(--surface)] text-[var(--success)]",
                isError && "bg-[var(--surface)] text-[var(--danger)]",
              )}
            >
              {isRunning && (
                <span className="status-breathe size-1.5 rounded-full bg-[var(--brand)]" />
              )}
              {agent.status === "done" && <Check className="size-2.5" strokeWidth={2} />}
              {isError && <X className="size-2.5" strokeWidth={2} />}
              {statusLabel}
            </span>
          </div>
          {summary && (
            <p className="mt-0.5 line-clamp-2 text-[12px] leading-[17px] text-[var(--fg-muted)]">
              {summary}
            </p>
          )}
        </div>
      </div>

      {childSessionId && onOpenSession && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onOpenSession(childSessionId)}
          className="shrink-0"
        >
          <span>{t("stream.inboxReport.openSource")}</span>
          <ArrowUpRight className="size-3.5" strokeWidth={1.5} />
        </Button>
      )}
    </div>
  );
});

export { groupSessionsWithSubagents } from "../../lib/project-status.ts";
