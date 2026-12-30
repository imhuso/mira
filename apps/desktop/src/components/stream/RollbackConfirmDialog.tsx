import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { Switch } from "../ui/switch.tsx";

export interface RollbackConfirmDialogProps {
  readonly open: boolean;
  /** Cleaned preview of the target user message (or attachment summary). */
  readonly messagePreview: string;
  /** Number of turns from this user message through the end of the session. */
  readonly turnsFromHere: number;
  /** Number of unique files changed from this turn through the end. */
  readonly changedFilesFromHere: number;
  /** Whether the target checkpoint supports restoring workspace files. */
  readonly canRestoreFiles: boolean;
  /** Initial state for the restore-files toggle each time the dialog opens. */
  readonly defaultRestoreFiles?: boolean;
  readonly busy?: boolean;
  readonly onConfirm: (options: { readonly restoreFiles: boolean }) => void;
  readonly onCancel: () => void;
}

export function RollbackConfirmDialog({
  open,
  messagePreview,
  turnsFromHere,
  changedFilesFromHere,
  canRestoreFiles,
  defaultRestoreFiles = false,
  busy = false,
  onConfirm,
  onCancel,
}: RollbackConfirmDialogProps) {
  const { t } = useTranslation();
  const showRestoreFiles = canRestoreFiles && changedFilesFromHere > 0;
  const [restoreFiles, setRestoreFiles] = useState(defaultRestoreFiles);

  useEffect(() => {
    if (open) {
      setRestoreFiles(showRestoreFiles && defaultRestoreFiles);
    }
  }, [open, defaultRestoreFiles, showRestoreFiles]);

  const count = Math.max(1, turnsFromHere);
  const trimmedPreview = messagePreview.trim();

  return (
    <ConfirmDialog
      open={open}
      title={t("stream.rollbackConfirm.title")}
      description={t("stream.rollbackConfirm.desc", { count })}
      confirmLabel={t("stream.rollbackConfirm.confirm")}
      cancelLabel={t("stream.rollbackConfirm.cancel")}
      confirmVariant="danger"
      busy={busy}
      onConfirm={() => onConfirm({ restoreFiles: showRestoreFiles && restoreFiles })}
      onCancel={onCancel}
    >
      {trimmedPreview && (
        <p className="mt-3 line-clamp-2 rounded-[8px] bg-[var(--surface-sunken)] px-2.5 py-2 text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {trimmedPreview}
        </p>
      )}
      <p className="mt-3 text-[11.5px] leading-[16px] text-[var(--fg-subtle)]">
        {t("stream.rollbackConfirm.stopsWork")}
      </p>
      {showRestoreFiles && (
        <div className="mt-3.5 border-t border-[var(--border)] pt-3">
          <label className="flex cursor-pointer items-center justify-between gap-3">
            <span className="min-w-0 text-[12.5px] font-medium leading-[18px] text-[var(--fg)]">
              {t("stream.rollbackConfirm.restoreFiles", {
                count: changedFilesFromHere,
              })}
            </span>
            <Switch
              size="sm"
              checked={restoreFiles}
              disabled={busy}
              onCheckedChange={setRestoreFiles}
            />
          </label>
          <p className="mt-1 text-[11.5px] leading-[16px] text-[var(--fg-subtle)]">
            {t("stream.rollbackConfirm.restoreFilesHint")}
          </p>
        </div>
      )}
    </ConfirmDialog>
  );
}
