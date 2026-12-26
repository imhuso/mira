import type { AgentAttention } from "@mira/ui-api";
import { ArrowUpRight, Check, FileDiff, MessageSquare } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  isUserAttention,
  useAgentHubStore,
  type AgentRecordView,
} from "../../store/agent-hub-store.ts";
import { toast } from "../../store/toast-store.ts";
import { OpenInControl } from "../OpenInControl.tsx";
import { AgentRecoveryActions } from "../stream/AgentRecoveryActions.tsx";
import { Button } from "../ui/button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { formatAttentionReason, formatTeamUserStatus } from "./agent-hub-format.ts";

const BTN = "touch-target h-7 gap-1 px-2.5 text-[12px]";
const QUIET_DANGER = "text-[var(--fg-muted)] hover:text-[var(--danger)]";

export interface AgentActionBlockProps {
  readonly agent: AgentRecordView;
  readonly attention?: AgentAttention | undefined;
  /** What the pending approval would do, e.g. "Run command". */
  readonly approvalAction?: string | undefined;
  /** Specifics below the reason: the command, failure cause or change summary. */
  readonly detail?: string | undefined;
  /** Raw technical text, only shown inside the collapsed details. */
  readonly rawDetail?: string | undefined;
  readonly needsApproval: boolean;
  /** Present only when the approval can be answered right here. */
  readonly onRespondApproval?: ((allow: boolean) => void) | undefined;
  readonly approvalSubmitting?: boolean | undefined;
  readonly showRecovery: boolean;
  readonly showInstruct: boolean;
  readonly patchBusy: boolean;
  readonly messageOpen: boolean;
  readonly currentModel?: string | undefined;
  readonly onToggleMessage: () => void;
  readonly onPreviewDiff: () => void;
  readonly onApplyPatch: () => void;
  readonly onDiscardPatch: () => void;
  readonly onAskAuthor: () => void;
  readonly onDismiss?: (() => void) | undefined;
  readonly dismissing?: boolean | undefined;
  readonly onOpenSession?: (() => void) | undefined;
}

/**
 * First thing in the teammate detail: why the user is needed and
 * the buttons that resolve it. Items the lead will handle use the same place without
 * warning colors and without a primary button.
 */
export function AgentActionBlock({
  agent,
  attention,
  approvalAction,
  detail,
  rawDetail,
  needsApproval,
  onRespondApproval,
  approvalSubmitting,
  showRecovery,
  showInstruct,
  patchBusy,
  messageOpen,
  currentModel,
  onToggleMessage,
  onPreviewDiff,
  onApplyPatch,
  onDiscardPatch,
  onAskAuthor,
  onDismiss,
  dismissing,
  onOpenSession,
}: AgentActionBlockProps) {
  const { t } = useTranslation();
  const tellLeadAgent = useAgentHubStore((s) => s.tellLeadAgent);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [telling, setTelling] = useState(false);

  const forUser = isUserAttention(attention);
  const withLead = attention?.owner === "lead";
  const reason = formatAttentionReason(t, attention, { approvalAction });
  const title = forUser
    ? t("agentHub.attentionReason.title")
    : withLead
      ? formatTeamUserStatus(t, "with_lead")
      : undefined;
  const hasPatch = agent.isolation?.status === "patch_ready";
  const hasConflict = agent.isolation?.status === "conflict";
  const showRaw = Boolean(rawDetail && rawDetail !== detail);
  const primaryIf = (active: boolean) => (forUser && active ? "primary" : "secondary");

  const handleTellLead = async () => {
    if (telling) return;
    setTelling(true);
    try {
      await tellLeadAgent(agent.id);
      toast.success(t("agentHub.takeover.toldLead", { name: agent.name }));
    } catch (err: unknown) {
      console.error("[agent-hub] tell lead failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setTelling(false);
    }
  };

  return (
    <div
      data-testid={`hub-action-block-${agent.id}`}
      data-attention-owner={attention?.owner ?? "none"}
      className={cn(
        "space-y-2 border-y px-3 py-2.5",
        forUser
          ? "border-[color-mix(in_srgb,var(--warning)_25%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_6%,transparent)]"
          : "border-[var(--border)]",
      )}
    >
      <div className="min-w-0 space-y-0.5 text-[12px] leading-[18px]">
        {title && (
          <div
            className={cn(
              "flex items-center gap-1.5 text-[11.5px] font-medium",
              forUser ? "text-[var(--warning)]" : "text-[var(--fg-subtle)]",
            )}
          >
            <StatusDot tone={forUser ? "waiting" : "idle"} size="sm" />
            <span>{title}</span>
          </div>
        )}
        {reason && (
          <p
            data-testid={`hub-attention-reason-${agent.id}`}
            className={cn(
              "break-words",
              forUser ? "font-medium text-[var(--fg)]" : "text-[var(--fg-muted)]",
            )}
          >
            {reason}
          </p>
        )}
        {(detail || showRaw) && (
          <div className="flex flex-wrap items-baseline gap-x-1.5">
            {detail && (
              <span className="line-clamp-4 min-w-0 whitespace-pre-wrap text-[11.5px] text-[var(--fg-muted)] [overflow-wrap:anywhere]">
                {detail}
              </span>
            )}
            {showRaw && (
              <button
                type="button"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((v) => !v)}
                className="touch-target shrink-0 cursor-pointer rounded-[4px] px-1 text-[11px] text-[var(--fg-subtle)] underline-offset-2 hover:text-[var(--fg)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
              >
                {t("agentHub.detailsToggle")}
              </button>
            )}
          </div>
        )}
        {showRaw && (
          <div
            className="ui-disclosure"
            data-open={detailsOpen ? "true" : "false"}
            inert={!detailsOpen || undefined}
          >
            <div className="ui-disclosure-inner">
              <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-4 text-[var(--fg-subtle)]">
                {rawDetail}
              </pre>
            </div>
          </div>
        )}
      </div>

      <div
        data-testid={`hub-action-buttons-${agent.id}`}
        className="flex flex-wrap items-center gap-1.5"
      >
        {needsApproval && onRespondApproval && (
          <>
            <Button
              variant="primary"
              size="sm"
              disabled={approvalSubmitting}
              className={BTN}
              onClick={() => onRespondApproval(true)}
            >
              <Check className="size-3" strokeWidth={1.75} />
              <span>{t("agentHub.attention.allowOnce")}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={approvalSubmitting}
              className={cn(BTN, QUIET_DANGER)}
              onClick={() => onRespondApproval(false)}
            >
              {t("agentHub.attention.deny")}
            </Button>
          </>
        )}

        {hasPatch && (
          <Button
            variant={primaryIf(attention?.reason === "unmerged")}
            size="sm"
            data-testid={`hub-apply-patch-${agent.id}`}
            disabled={patchBusy}
            className={BTN}
            onClick={onApplyPatch}
          >
            <Check className="size-3" strokeWidth={1.75} />
            <span>{t("agentHub.applyPatch")}</span>
          </Button>
        )}
        {hasConflict && (
          <Button
            variant={primaryIf(attention?.reason === "conflict")}
            size="sm"
            data-testid={`hub-conflict-ask-author-${agent.id}`}
            disabled={patchBusy}
            className={BTN}
            onClick={onAskAuthor}
          >
            {t("agentHub.conflictAskAuthor")}
          </Button>
        )}
        {(hasPatch || hasConflict) && (
          <>
            <Button
              variant="ghost"
              size="sm"
              data-testid={`hub-preview-diff-${agent.id}`}
              className={BTN}
              onClick={onPreviewDiff}
            >
              <FileDiff className="size-3" strokeWidth={1.5} />
              <span>{t("agentHub.previewChanges")}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid={
                hasConflict ? `hub-conflict-discard-${agent.id}` : `hub-discard-patch-${agent.id}`
              }
              disabled={patchBusy}
              className={cn(BTN, QUIET_DANGER)}
              onClick={onDiscardPatch}
            >
              {hasConflict ? t("agentHub.conflictDiscard") : t("agentHub.discardPatch")}
            </Button>
            {agent.isolation?.worktreePath && (
              <OpenInControl
                targetPath={agent.isolation.worktreePath}
                targetKind="worktree"
                worktreeBranch={agent.isolation.branch}
                variant="icon"
              />
            )}
          </>
        )}

        {forUser && attention?.reason === "hard_cap" && (
          <Button
            variant="primary"
            size="sm"
            disabled={telling}
            className={BTN}
            onClick={() => void handleTellLead()}
          >
            {t("agentHub.actions.handToLead")}
          </Button>
        )}
        {showInstruct && (
          <Button
            variant={primaryIf(attention?.reason === "stalled")}
            size="sm"
            aria-expanded={messageOpen}
            className={BTN}
            onClick={onToggleMessage}
          >
            <MessageSquare className="size-3" strokeWidth={1.5} />
            <span>{t("agentHub.attention.instruct")}</span>
          </Button>
        )}

        {showRecovery && (
          <AgentRecoveryActions
            showFailureReason={false}
            agentId={agent.id}
            agentName={agent.name}
            role={agent.role}
            status={agent.status}
            continuable={agent.continuable}
            inPlaceRecoverable={agent.inPlaceRecoverable}
            rawError={agent.error}
            currentModel={currentModel}
            currentEffort={agent.thinkingLevel}
            followUpOpen={messageOpen}
            onToggleFollowUp={onToggleMessage}
          />
        )}
        {onDismiss && (
          <Button
            variant="ghost"
            size="sm"
            data-testid={`hub-dismiss-${agent.id}`}
            disabled={dismissing}
            className={cn(BTN, "text-[var(--fg-muted)] hover:text-[var(--fg)]")}
            onClick={onDismiss}
          >
            <Check className="size-3" strokeWidth={1.5} />
            <span>{t("agentHub.dismiss")}</span>
          </Button>
        )}

        {onOpenSession && (
          <Button
            variant={needsApproval && !onRespondApproval ? "primary" : "ghost"}
            size="sm"
            className={BTN}
            onClick={onOpenSession}
          >
            <span>
              {needsApproval
                ? t("agentHub.attention.reviewInSession")
                : t("agentHub.attention.viewLog")}
            </span>
            <ArrowUpRight className="size-3" strokeWidth={1.5} />
          </Button>
        )}
      </div>
    </div>
  );
}
