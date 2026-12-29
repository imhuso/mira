import { useTranslation } from "react-i18next";
import type { ShellConfirmReason } from "../lib/shell-danger.ts";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { Dialog, DialogFooter, DialogHeader } from "./ui/dialog.tsx";

/** Shows the whole command and asks before a code block runs it. */
export function ShellRunConfirmDialog({
  open,
  command,
  reason,
  insideModal,
  onConfirm,
  onCancel,
}: {
  readonly open: boolean;
  readonly command: string;
  readonly reason: ShellConfirmReason;
  /** The code block sits in a modal dialog, which makes everything outside it inert. */
  readonly insideModal: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation();
  const title = t("shell.confirm.title");
  const description = t(`shell.confirm.${reason}`);
  const preview = (
    <pre
      data-testid="shell-confirm-command"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region has to be reachable by keyboard
      tabIndex={0}
      className="mt-3 max-h-[min(40vh,280px)] overflow-auto rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-3 py-2 font-mono text-[12px] leading-[18px] whitespace-pre text-[var(--fg)] select-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
    >
      {command}
    </pre>
  );

  if (!insideModal) {
    return (
      <ConfirmDialog
        open={open}
        title={title}
        description={description}
        confirmLabel={t("shell.confirm.run")}
        cancelLabel={t("common.cancel")}
        confirmVariant={reason === "dangerous" ? "danger" : "primary"}
        onConfirm={onConfirm}
        onCancel={onCancel}
      >
        {preview}
      </ConfirmDialog>
    );
  }

  return (
    <Dialog open={open} onClose={onCancel} ariaLabel={title} size="sm" layer="nested">
      <DialogHeader
        leading={<span className="truncate text-[13px] font-medium text-[var(--fg)]">{title}</span>}
      />
      <div className="px-4 py-3">
        <p className="text-[12.5px] leading-[19px] text-[var(--fg-muted)]">{description}</p>
        {preview}
      </div>
      <DialogFooter className="justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          variant={reason === "dangerous" ? "danger" : "primary"}
          size="sm"
          onClick={onConfirm}
        >
          {t("shell.confirm.run")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
