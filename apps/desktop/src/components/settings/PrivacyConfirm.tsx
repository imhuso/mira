import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";

export interface PrivacyConfirmCopy {
  readonly title?: string;
  readonly confirmLabel?: string;
}

interface Pending extends PrivacyConfirmCopy {
  readonly description: string;
  readonly run: () => void;
}

/**
 * Confirmation for changes made inside a privacy dialog. A stacked `Dialog` (not
 * `ConfirmDialog`, which sits outside the modal layer and cannot be clicked there).
 * Render `dialog` inside the parent dialog's content.
 */
export function usePrivacyConfirm() {
  const { t } = useTranslation();
  const [pending, setPending] = useState<Pending | null>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);

  /** Runs a change at once, or after confirmation when it needs one. */
  const apply = (
    needsConfirm: boolean,
    description: string,
    run: () => void,
    copy?: PrivacyConfirmCopy,
  ) => {
    if (!needsConfirm) return run();
    setPending({ description, run, ...copy });
    setOpen(true);
  };

  const title = pending?.title ?? t("settings.privacy.confirm.title");
  const dialog = (
    <Dialog open={open} onClose={close} ariaLabel={title} size="sm" layer="nested">
      <DialogHeader
        leading={<span className="truncate text-[13px] font-medium text-[var(--fg)]">{title}</span>}
      />
      <p className="px-4 py-3 text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
        {pending?.description}
      </p>
      <DialogFooter className="justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={close}>
          {t("settings.privacy.confirm.cancel")}
        </Button>
        <Button
          variant="danger"
          size="sm"
          onClick={() => {
            close();
            pending?.run();
          }}
        >
          {pending?.confirmLabel ?? t("settings.privacy.confirm.confirm")}
        </Button>
      </DialogFooter>
    </Dialog>
  );

  return { apply, dialog };
}
