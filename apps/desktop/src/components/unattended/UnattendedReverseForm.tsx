import { RotateCcw, Send } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { useUnattendedStore } from "../../store/unattended-store.ts";
import { Button } from "../ui/button.tsx";
import { Input, Textarea } from "../ui/input.tsx";

/** Changes or withdraws a decision that was made for the user. */
export function UnattendedReverseForm({
  entryId,
  onClose,
}: {
  readonly entryId: string;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const reverseDecision = useUnattendedStore((s) => s.reverseDecision);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (withdraw: boolean) => {
    if (busy) return;
    if (!withdraw && !choice.trim() && !note.trim()) {
      toast.error(t("unattended.ledger.reverseInputRequired"));
      return;
    }
    setBusy(true);
    try {
      const res = await reverseDecision(entryId, {
        ...(withdraw ? { withdraw: true } : choice.trim() ? { choice: choice.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onClose();
      if (res.delivered) {
        toast.success(
          withdraw
            ? t("unattended.ledger.withdrawDeliveredToast")
            : t("unattended.ledger.reverseDeliveredToast"),
        );
      } else {
        toast.message(t("unattended.ledger.reverseUndeliveredToast"));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2.5 border-t border-[var(--border)] pt-3 transition-opacity duration-[160ms] ease-[var(--ease)]">
      <div className="text-[12.5px] font-medium text-[var(--fg)]">
        {t("unattended.ledger.reverseFormTitle")}
      </div>
      <Input
        size="md"
        value={choice}
        onChange={(e) => setChoice(e.target.value)}
        placeholder={t("unattended.ledger.reverseChoicePlaceholder")}
        className="w-full"
      />
      <Textarea
        rows={2}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder={t("unattended.ledger.reverseNotePlaceholder")}
        className="resize-none font-sans"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="brand"
          size="sm"
          className="touch-target"
          disabled={busy || !connected}
          onClick={() => void submit(false)}
        >
          <Send className="size-3.5" strokeWidth={1.5} />
          <span>{t("unattended.ledger.reverseSubmitBtn")}</span>
        </Button>
        <Button
          variant="secondary"
          size="sm"
          className="touch-target"
          disabled={busy || !connected}
          onClick={() => void submit(true)}
        >
          <RotateCcw className="size-3.5" strokeWidth={1.5} />
          <span>{t("unattended.ledger.withdrawBtn")}</span>
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="touch-target"
          disabled={busy}
          onClick={onClose}
        >
          <span>{t("common.cancel")}</span>
        </Button>
      </div>
    </div>
  );
}
