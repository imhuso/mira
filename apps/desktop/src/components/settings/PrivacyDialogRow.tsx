import type { ReactNode } from "react";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";

interface Props {
  readonly settingId: string;
  readonly title: string;
  readonly description: string;
  readonly meta?: string | undefined;
  readonly actionLabel: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}

/** Dialog shared by the privacy page. Its height is fixed unless `fit`, for lists that never grow. */
export function PrivacyDialog({
  title,
  fit = false,
  open,
  onClose,
  children,
}: {
  readonly title: string;
  readonly fit?: boolean;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={title}
      className={fit ? "max-h-[min(70vh,560px)]" : "h-[min(70vh,460px)]"}
      // Focusing the close button would pop its tooltip over the content and swallow the first Esc.
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        (event.currentTarget as HTMLElement).focus();
      }}
    >
      <DialogHeader
        leading={<span className="truncate text-[13px] font-medium text-[var(--fg)]">{title}</span>}
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
    </Dialog>
  );
}

/** Compact settings row whose content lives in a fixed-height dialog. */
export function PrivacyDialogRow({
  settingId,
  title,
  description,
  meta,
  actionLabel,
  open,
  onOpenChange,
  children,
}: Props) {
  return (
    <div
      data-setting-id={settingId}
      className="flex items-center gap-3 border-t border-[var(--border)] px-4 py-3 first:border-t-0"
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-[var(--fg)]">{title}</div>
        <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">{description}</div>
      </div>
      <span className="shrink-0 text-[12px] tabular-nums text-[var(--fg-muted)]">{meta}</span>
      <Button
        variant="secondary"
        size="sm"
        className="touch-target"
        aria-label={`${actionLabel}: ${title}`}
        onClick={() => onOpenChange(true)}
      >
        {actionLabel}
      </Button>
      <PrivacyDialog title={title} open={open} onClose={() => onOpenChange(false)}>
        {children}
      </PrivacyDialog>
    </div>
  );
}
