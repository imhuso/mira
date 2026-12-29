import { useTranslation } from "react-i18next";
import type { ShellConfirmReason } from "../lib/shell-danger.ts";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";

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
  return (
    <ConfirmDialog
      open={open}
      title={t("shell.confirm.title")}
      description={t(`shell.confirm.${reason}`)}
      confirmLabel={t("shell.confirm.run")}
      cancelLabel={t("common.cancel")}
      confirmVariant={reason === "dangerous" ? "danger" : "primary"}
      nested={insideModal || undefined}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <pre
        data-testid="shell-confirm-command"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region has to be reachable by keyboard
        tabIndex={0}
        className="mt-3 max-h-[min(40vh,280px)] overflow-auto rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-3 py-2 font-mono text-[12px] leading-[18px] whitespace-pre text-[var(--fg)] select-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
      >
        {command}
      </pre>
    </ConfirmDialog>
  );
}
