import { MessageSquare, RotateCcw } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";

export interface TakenOverRedispatchDialogProps {
  readonly open: boolean;
  readonly agentId: string;
  readonly agentName: string;
  /** Successor agent id, or the literal `"lead"` when the lead handled the work itself. */
  readonly takenOverBy?: string;
  readonly onClose: () => void;
  /** Runs the originally requested redispatch (same target role / overrides). */
  readonly onRedispatch: () => void;
}

/**
 * Shown before redispatching a teammate whose work already has a new owner, so the
 * user does not start duplicate work by accident. Defaults to telling the lead.
 */
export function TakenOverRedispatchDialog({
  open,
  agentId,
  agentName,
  takenOverBy,
  onClose,
  onRedispatch,
}: TakenOverRedispatchDialogProps) {
  const { t } = useTranslation();
  const tellLeadAgent = useAgentHubStore((s) => s.tellLeadAgent);
  const successorName = useAgentHubStore((s) =>
    takenOverBy ? s.agentById[takenOverBy]?.name : undefined,
  );
  const [telling, setTelling] = useState(false);
  const primaryRef = useRef<HTMLButtonElement>(null);

  const title = t("agentHub.takeover.title");
  const description =
    takenOverBy === "lead"
      ? t("agentHub.takeover.byLead", { name: agentName })
      : successorName && successorName !== agentName
        ? t("agentHub.takeover.byAgent", { name: agentName, successor: successorName })
        : t("agentHub.takeover.generic", { name: agentName });

  const handleTellLead = async () => {
    if (telling) return;
    setTelling(true);
    try {
      await tellLeadAgent(agentId);
      toast.success(t("agentHub.takeover.toldLead", { name: agentName }));
      onClose();
    } catch (err: unknown) {
      console.error("[agent-takeover] tell lead failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setTelling(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={title}
      size="sm"
      layer="nested"
      align="top"
      busy={telling}
      testId="agent-takeover-dialog"
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        primaryRef.current?.focus();
      }}
    >
      <DialogHeader
        leading={
          <h3 className="truncate text-[14px] font-medium leading-5 text-[var(--fg)]">{title}</h3>
        }
      />
      <p className="px-4 py-3.5 text-[12.5px] leading-[19px] break-words text-[var(--fg-muted)]">
        {description}
      </p>
      <DialogFooter className="justify-end gap-2">
        <Button
          variant="secondary"
          size="sm"
          data-testid="takeover-redispatch-anyway"
          disabled={telling}
          onClick={() => {
            onClose();
            onRedispatch();
          }}
        >
          <RotateCcw strokeWidth={1.5} />
          <span>{t("agentHub.takeover.redispatchAnyway")}</span>
        </Button>
        <Button
          ref={primaryRef}
          variant="primary"
          size="sm"
          data-testid="takeover-tell-lead"
          disabled={telling}
          onClick={() => void handleTellLead()}
        >
          <MessageSquare strokeWidth={1.5} />
          <span>{t("agentHub.takeover.tellLead")}</span>
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
