import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import {
  ChevronDown,
  Cpu,
  MessageSquare,
  Play,
  RotateCcw,
  Send,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { classifyError } from "../../lib/humanize-error.ts";
import { getLocalizedRoleLabel } from "../../lib/role-display.ts";
import { useAgentAttentionMap, useAgentHubStore } from "../../store/agent-hub-store.ts";
import { toast } from "../../store/toast-store.ts";
import {
  formatStructuredFailureReason,
  isRoleLimitFailure,
} from "../agent-hub/agent-hub-format.ts";
import { TakenOverRedispatchDialog } from "../agent-hub/TakenOverRedispatchDialog.tsx";
import { ModelDisplay } from "../models/ModelDisplay.tsx";
import { parseRefString } from "../models/presets.ts";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

const FALLBACK_ROLES: readonly string[] = [
  "task",
  "scout",
  "reviewer",
  "security-reviewer",
  "sonic",
];

const VALID_THINKING_LEVELS = new Set<ThinkingLevel>([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

function toThinkingLevel(raw?: string): ThinkingLevel | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase() as ThinkingLevel;
  return VALID_THINKING_LEVELS.has(trimmed) ? trimmed : null;
}

function formatModelRef(ref: ModelRef): string {
  return ref.provider ? `${ref.provider}/${ref.id}` : ref.id;
}

function isTerminalStatus(status?: string): boolean {
  return (
    status === "failed" ||
    status === "error" ||
    status === "killed" ||
    status === "expired"
  );
}

function isQuotaOrTransientFailure(rawError?: string): boolean {
  if (!rawError?.trim()) return false;
  const { category } = classifyError(rawError);
  return (
    category === "quota" ||
    category === "rateLimit" ||
    category === "modelUnavailable" ||
    category === "server" ||
    category === "timeout" ||
    category === "disconnected" ||
    category === "network"
  );
}

/** Reads the store at call time so a takeover that landed after render still counts. */
function isTakenOver(agentId: string): boolean {
  return Boolean(useAgentHubStore.getState().agentById[agentId]?.takenOverBy);
}

export interface ReassignRoleOption {
  readonly name: string;
  readonly label: string;
  readonly modelDisplay?: string | undefined;
  readonly modelLabel?: string | undefined;
  readonly modelRef?: string | undefined;
}

/** Roles a teammate's work can be redispatched to; `excludeRole` drops the current one. */
export function useReassignRoles(excludeRole?: string): readonly ReassignRoleOption[] {
  const { t } = useTranslation();
  const availableRoles = useAgentHubStore((s) => s.availableRoles);
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  return useMemo(() => {
    const map = new Map<string, ReassignRoleOption>();
    for (const r of availableRoles) {
      map.set(r.name, {
        name: r.name,
        label: getLocalizedRoleLabel(r, t, roleLabels),
        modelDisplay: r.resolvedModelLabel?.trim() || r.resolvedModelRef?.trim() || undefined,
        modelLabel: r.resolvedModelLabel?.trim() || undefined,
        modelRef: r.resolvedModelRef?.trim() || undefined,
      });
    }
    for (const fallback of FALLBACK_ROLES) {
      if (!map.has(fallback)) {
        map.set(fallback, {
          name: fallback,
          label: getLocalizedRoleLabel(fallback, t, roleLabels),
        });
      }
    }
    const excluded = excludeRole?.trim().toLowerCase();
    return [...map.values()].filter((r) => r.name.toLowerCase() !== excluded);
  }, [availableRoles, roleLabels, t, excludeRole]);
}

export interface AgentRecoveryActionsProps {
  readonly agentId: string;
  readonly agentName: string;
  readonly role?: string;
  readonly status?: string;
  readonly continuable?: boolean;
  readonly inPlaceRecoverable?: boolean;
  readonly rawError?: string;
  readonly currentModel?: string;
  readonly currentEffort?: string;
  readonly compact?: boolean;
  readonly followUpOpen?: boolean;
  readonly onToggleFollowUp?: () => void;
  /** Set to false where the surrounding view already states the failure reason. */
  readonly showFailureReason?: boolean;
}

/**
 * Shared recovery action cluster wired to registered Core commands
 * (`agents.switchModel`, `agents.message`, and `agents.redispatch`).
 *
 * - Quota / transient failures on runtimes supporting `modelSwitching && resumeAfterFailure`
 *   surface the primary action "Switch model & continue (keep progress)" reusing global `ModelPicker` +
 *   `ThinkingEffortPicker` (`UnifiedModelEffortControl`).
 * - Unsupported runtimes or non-recoverable terminal states only show
 *   "Redispatch (start fresh)" with explicit cost/context hints.
 * - When the role itself cannot do the task, an unchanged redispatch would fail again, so
 *   it is replaced by "Hand to the lead" and "Redispatch to another role".
 */
export const AgentRecoveryActions = memo(function AgentRecoveryActions({
  agentId,
  agentName,
  role,
  status,
  continuable,
  inPlaceRecoverable,
  rawError,
  currentModel,
  currentEffort,
  compact = false,
  followUpOpen = false,
  onToggleFollowUp,
  showFailureReason = true,
}: AgentRecoveryActionsProps) {
  const { t } = useTranslation();
  const liveAgent = useAgentHubStore((s) => s.agentById[agentId]);
  const sendMessage = useAgentHubStore((s) => s.sendMessage);
  const redispatchAgent = useAgentHubStore((s) => s.redispatchAgent);
  const switchAgentModel = useAgentHubStore((s) => s.switchAgentModel);
  const tellLeadAgent = useAgentHubStore((s) => s.tellLeadAgent);
  const roleLabels = useAgentHubStore((s) => s.roleLabels);

  const effectiveStatus = status ?? liveAgent?.status;
  const effectiveRawError = rawError ?? liveAgent?.error;
  const effectiveInPlace =
    inPlaceRecoverable ?? liveAgent?.inPlaceRecoverable ?? false;
  const failureReasonText = showFailureReason
    ? formatStructuredFailureReason(t, {
        status: effectiveStatus,
        failureReason: liveAgent?.failureReason,
      })
    : undefined;
  const initialModelRef = parseRefString(
    currentModel ?? liveAgent?.servedModel ?? liveAgent?.model,
  );
  const initialEffort = toThinkingLevel(
    currentEffort ?? liveAgent?.thinkingLevel,
  );

  const [busyAction, setBusyAction] = useState<
    "resume" | "reassign" | "switch" | "tellLead" | null
  >(null);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [pickedModel, setPickedModel] = useState<ModelRef | null>(
    initialModelRef,
  );
  const [pickedEffort, setPickedEffort] = useState<ThinkingLevel | null>(
    initialEffort,
  );
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [takeoverRole, setTakeoverRole] = useState<string | undefined>(undefined);

  const canContinueDirectly =
    continuable === true ||
    (continuable !== false && !isTerminalStatus(effectiveStatus));

  const isFailedState =
    effectiveStatus === "failed" || effectiveStatus === "error";
  const roleLimited = isRoleLimitFailure({
    status: effectiveStatus,
    failureReason: liveAgent?.failureReason,
  });
  const showSwitchModelContinue =
    !roleLimited &&
    isFailedState &&
    effectiveInPlace &&
    isQuotaOrTransientFailure(effectiveRawError);
  // While the lead is handling it the actions stay reachable, but none is primary.
  const withLead = useAgentAttentionMap().get(agentId)?.owner === "lead";
  const primaryVariant = withLead ? "secondary" : "primary";

  const currentRole = role ?? liveAgent?.role;
  const reassignRoles = useReassignRoles(roleLimited ? currentRole : undefined);

  const handleTellLead = async () => {
    if (busyAction) return;
    setBusyAction("tellLead");
    try {
      await tellLeadAgent(agentId);
      toast.success(t("agentHub.takeover.toldLead", { name: agentName }));
    } catch (err: unknown) {
      console.error("[agent-recovery] tell lead failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleResume = async () => {
    if (busyAction) return;
    if (!canContinueDirectly && isTakenOver(agentId)) {
      requestReassign();
      return;
    }
    setBusyAction("resume");
    try {
      if (canContinueDirectly) {
        await sendMessage(agentId, t("agentHub.actions.resumePrompt"));
        toast.success(t("agentHub.actions.resumeSent", { name: agentName }));
      } else {
        await redispatchAgent(agentId);
        toast.success(t("agentHub.actions.reassigned", { name: agentName }));
      }
    } catch (err: unknown) {
      if (canContinueDirectly && isTakenOver(agentId)) {
        setTakeoverRole(undefined);
        setTakeoverOpen(true);
        return;
      }
      if (canContinueDirectly) {
        try {
          await redispatchAgent(agentId);
          toast.success(t("agentHub.actions.reassigned", { name: agentName }));
          return;
        } catch {
          // Fall through to surface error
        }
      }
      console.error("[agent-recovery] resume failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchAndContinue = async (
    targetRef: ModelRef | null,
    effortOverride?: ThinkingLevel | null,
  ) => {
    const resolvedRef = targetRef ?? pickedModel ?? initialModelRef;
    if (!resolvedRef || busyAction) return;
    setBusyAction("switch");
    try {
      const modelSpec = formatModelRef(resolvedRef);
      const eff = effortOverride ?? pickedEffort ?? undefined;
      await switchAgentModel(agentId, modelSpec, {
        ...(eff ? { effort: eff } : {}),
        continueTurn: true,
      });
      setSwitchOpen(false);
      toast.success(
        t("agentHub.actions.switchedAndResumed", { name: agentName }),
      );
    } catch (err: unknown) {
      console.error("[agent-recovery] switch model failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleReassign = async (targetRole?: string) => {
    if (busyAction) return;
    setBusyAction("reassign");
    try {
      await redispatchAgent(
        agentId,
        targetRole ? { role: targetRole } : undefined,
      );
      toast.success(
        targetRole
          ? t("agentHub.actions.reassignedToRole", {
              name: agentName,
              role: getLocalizedRoleLabel(targetRole, t, roleLabels),
            })
          : t("agentHub.actions.reassigned", { name: agentName }),
      );
    } catch (err: unknown) {
      console.error("[agent-recovery] reassign failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setBusyAction(null);
    }
  };

  /** Every redispatch entry goes through here so taken-over work is confirmed first. */
  const requestReassign = (targetRole?: string) => {
    if (busyAction) return;
    if (isTakenOver(agentId)) {
      setTakeoverRole(targetRole);
      setTakeoverOpen(true);
      return;
    }
    void handleReassign(targetRole);
  };

  const btnCls = cn(
    "touch-target",
    compact ? "h-6 gap-1 px-2 text-[11px]" : "h-7 gap-1 px-2.5 text-[12px]",
  );

  return (
    <div
      className="flex flex-wrap items-center gap-1"
      onClick={(e) => e.stopPropagation()}
    >
      {failureReasonText && (
        <span
          data-testid="recovery-failure-reason"
          className="mr-1 text-[11.5px] text-[var(--fg-subtle)]"
        >
          {failureReasonText}
        </span>
      )}
      {roleLimited ? (
        <Button
          variant={primaryVariant}
          size="sm"
          data-testid="recovery-tell-lead"
          disabled={busyAction !== null}
          onClick={() => void handleTellLead()}
          className={btnCls}
        >
          <Send className="size-3 shrink-0" strokeWidth={1.5} />
          <span>{t("agentHub.actions.handToLead")}</span>
        </Button>
      ) : showSwitchModelContinue ? (
        <Popover
          open={switchOpen}
          onOpenChange={(next) => {
            if (next) {
              setPickedModel(initialModelRef);
              setPickedEffort(initialEffort);
            }
            setSwitchOpen(next);
          }}
        >
          <PopoverTrigger asChild>
            <Button
              variant={primaryVariant}
              size="sm"
              data-testid="recovery-switch-model-continue"
              disabled={busyAction !== null}
              className={btnCls}
            >
              <Cpu className="size-3 shrink-0" strokeWidth={1.5} />
              <span>{t("agentHub.actions.switchModelContinue")}</span>
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            side="top"
            sideOffset={6}
            className="w-[336px] space-y-2.5 p-3"
          >
            <div className="space-y-0.5">
              <div className="text-[12.5px] font-medium text-[var(--fg)]">
                {t("agentHub.actions.switchModelContinue")}
              </div>
              <p className="text-[11.5px] leading-4 text-[var(--fg-subtle)]">
                {t("agentHub.actions.switchModelContinueHint")}
              </p>
            </div>
            <UnifiedModelEffortControl
              size="sm"
              fullWidth
              showAutoOption={false}
              value={pickedModel ?? initialModelRef}
              effortValue={pickedEffort ?? initialEffort}
              disabled={busyAction !== null}
              onModelChange={(ref, nextEffort) => {
                setPickedModel(ref);
                if (nextEffort !== undefined) {
                  setPickedEffort(nextEffort);
                }
              }}
              onEffortChange={(nextEffort) => {
                setPickedEffort(nextEffort);
              }}
            />
            <div className="flex items-center justify-end gap-1.5 pt-0.5">
              <Button
                variant="ghost"
                size="sm"
                disabled={busyAction !== null}
                onClick={() => setSwitchOpen(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={
                  busyAction !== null || !(pickedModel ?? initialModelRef)
                }
                onClick={() =>
                  void handleSwitchAndContinue(pickedModel, pickedEffort)
                }
              >
                <Play className="size-3 shrink-0" strokeWidth={1.5} />
                <span>{t("agentHub.actions.confirmSwitchContinue")}</span>
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      ) : canContinueDirectly ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={busyAction !== null}
          onClick={() => void handleResume()}
          className={btnCls}
        >
          <Play className="size-3 shrink-0" strokeWidth={1.5} />
          <span>{t("agentHub.actions.resume")}</span>
        </Button>
      ) : (
        <Tooltip
          content={t("agentHub.actions.redispatchFromScratchHint")}
          side="top"
        >
          <Button
            variant="secondary"
            size="sm"
            data-testid="recovery-redispatch-scratch"
            disabled={busyAction !== null}
            onClick={() => requestReassign()}
            className={btnCls}
          >
            <RotateCcw className="size-3 shrink-0" strokeWidth={1.5} />
            <span>{t("agentHub.actions.redispatchFromScratch")}</span>
          </Button>
        </Tooltip>
      )}

      {onToggleFollowUp && (
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={followUpOpen}
          onClick={onToggleFollowUp}
          className={cn(
            btnCls,
            followUpOpen && "bg-[var(--selected)] text-[var(--fg)]",
          )}
        >
          <MessageSquare className="size-3 shrink-0" strokeWidth={1.5} />
          <span>{t("agentHub.actions.followUp")}</span>
        </Button>
      )}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant={roleLimited ? "secondary" : "ghost"}
            size="sm"
            disabled={busyAction !== null}
            className={btnCls}
          >
            <RotateCcw className="size-3 shrink-0" strokeWidth={1.5} />
            <span>
              {roleLimited
                ? t("agentHub.actions.redispatchOtherRole")
                : t("agentHub.actions.reassign")}
            </span>
            <ChevronDown
              className="size-2.5 shrink-0 opacity-65"
              strokeWidth={1.75}
            />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          {!roleLimited && (
            <DropdownMenuItem onSelect={() => requestReassign()}>
              <RotateCcw
                className="size-3.5 text-[var(--fg-muted)]"
                strokeWidth={1.5}
              />
              <span>{t("agentHub.actions.redispatchFromScratch")}</span>
            </DropdownMenuItem>
          )}
          {reassignRoles.length > 0 && (
            <>
              {!roleLimited && <DropdownMenuSeparator />}
              <DropdownMenuLabel>
                {t("agentHub.actions.reassignPickRole")}
              </DropdownMenuLabel>
              {reassignRoles.map((opt) => (
                <DropdownMenuItem
                  key={opt.name}
                  onSelect={() => requestReassign(opt.name)}
                >
                  <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                  {opt.modelDisplay && (
                    <ModelDisplay
                      data-testid={`role-option-model-${opt.name}`}
                      model={opt.modelRef}
                      name={opt.modelRef ? opt.modelLabel : opt.modelDisplay}
                      iconSize={11}
                      mono
                      className="max-w-[140px] shrink-0 text-[10.5px] text-[var(--fg-subtle)]"
                    />
                  )}
                  {role && opt.name.toLowerCase() === role.toLowerCase() && (
                    <span className="shrink-0 text-[10.5px] text-[var(--fg-subtle)]">
                      {t("agentHub.actions.currentRoleTag")}
                    </span>
                  )}
                </DropdownMenuItem>
              ))}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <TakenOverRedispatchDialog
        open={takeoverOpen}
        agentId={agentId}
        agentName={agentName}
        takenOverBy={liveAgent?.takenOverBy}
        onClose={() => setTakeoverOpen(false)}
        onRedispatch={() => void handleReassign(takeoverRole)}
      />
    </div>
  );
});

export interface AgentFollowUpDisclosureProps {
  readonly open: boolean;
  readonly agentId: string;
  readonly agentName: string;
  readonly parentSessionId?: string;
  readonly role?: string;
  readonly assignment?: string;
  readonly status?: string;
  readonly continuable?: boolean;
  readonly onClose: () => void;
  readonly className?: string;
}

/**
 * Smooth `.ui-disclosure` inline follow-up / instruction input strip.
 * Uses `agents.message` for continuable agents and falls back to `agents.spawn`
 * when the agent is in a terminal state so instructions always reach a worker.
 */
export const AgentFollowUpDisclosure = memo(function AgentFollowUpDisclosure({
  open,
  agentId,
  agentName,
  parentSessionId,
  role,
  assignment,
  status,
  continuable,
  onClose,
  className,
}: AgentFollowUpDisclosureProps) {
  const { t } = useTranslation();
  const sendMessage = useAgentHubStore((s) => s.sendMessage);
  const spawnFollowUpAgent = useAgentHubStore((s) => s.spawnFollowUpAgent);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);

  const canContinueDirectly =
    continuable === true ||
    (continuable !== false && !isTerminalStatus(status));

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      if (canContinueDirectly) {
        await sendMessage(agentId, trimmed);
      } else if (parentSessionId) {
        const taskBody = assignment
          ? `${assignment}\n\n${trimmed}`
          : trimmed;
        await spawnFollowUpAgent({
          sessionId: parentSessionId,
          task: taskBody,
          ...(role ? { role } : {}),
          name: agentName,
          supersedesAgentId: agentId,
        });
      } else {
        await sendMessage(agentId, trimmed);
      }
      setText("");
      onClose();
      toast.success(t("agentHub.actions.instructSent", { name: agentName }));
    } catch (err: unknown) {
      if (canContinueDirectly && parentSessionId) {
        try {
          const taskBody = assignment
            ? `${assignment}\n\n${trimmed}`
            : trimmed;
          await spawnFollowUpAgent({
            sessionId: parentSessionId,
            task: taskBody,
            ...(role ? { role } : {}),
            name: agentName,
            supersedesAgentId: agentId,
          });
          setText("");
          onClose();
          toast.success(
            t("agentHub.actions.instructSent", { name: agentName }),
          );
          return;
        } catch {
          // Surface original error below
        }
      }
      console.error("[agent-recovery] follow-up failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className={cn("ui-disclosure", className)}
      data-open={open ? "true" : "false"}
      inert={!open || undefined}
    >
      <div className="ui-disclosure-inner">
        <div className="flex items-center gap-1.5 border-t border-[var(--border)] px-3 py-2">
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") {
                e.preventDefault();
                void handleSubmit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
            placeholder={t("agentHub.actions.instructPlaceholder", {
              name: agentName,
            })}
            className="ui-input !h-7 min-w-0 flex-1 text-[12px]"
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={!text.trim() || sending}
            onClick={() => void handleSubmit()}
            className="h-7 px-2"
          >
            <Send className="size-3" strokeWidth={1.5} />
          </Button>
        </div>
      </div>
    </div>
  );
});
