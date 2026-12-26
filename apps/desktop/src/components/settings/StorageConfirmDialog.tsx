import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";

/**
 * Confirmation before a cleanup. With `permanentCount` it is the destructive dialog for
 * session content, the only place that may approve a permanent deletion.
 * `onCancel` must be stable: the dialog moves focus back to Cancel when it changes.
 */
export function StorageConfirmDialog({
  open,
  permanentCount,
  otherCount,
  size,
  busy,
  onConfirm,
  onCancel,
}: {
  readonly open: boolean;
  /** Items with session content, or `null` when the cleanup has none. */
  readonly permanentCount: number | null;
  readonly otherCount: number;
  /** Estimated space, when known. */
  readonly size?: string;
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation();
  const permanent = permanentCount !== null;
  return (
    <ConfirmDialog
      open={open}
      title={t(
        permanent ? "settings.storage.confirm.permanentTitle" : "settings.storage.confirm.title",
      )}
      description={
        permanent
          ? t("settings.storage.confirm.permanentBody", { count: permanentCount })
          : t("settings.storage.confirm.body", { count: otherCount })
      }
      confirmLabel={t(
        permanent ? "settings.storage.confirm.permanentAction" : "settings.storage.confirm.action",
      )}
      cancelLabel={t("common.cancel")}
      confirmVariant={permanent ? "danger" : "primary"}
      busy={busy}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      {((permanent && otherCount > 0) || size) && (
        <div className="mt-2 space-y-1 text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {permanent && otherCount > 0 && (
            <p>{t("settings.storage.confirm.others", { count: otherCount })}</p>
          )}
          {size && <p>{t("settings.storage.confirm.size", { size })}</p>}
        </div>
      )}
    </ConfirmDialog>
  );
}
