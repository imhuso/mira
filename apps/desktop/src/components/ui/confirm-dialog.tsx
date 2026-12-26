import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePresence } from "../../lib/use-ui-motion.ts";
import { Button } from "./button.tsx";

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly confirmVariant?: "danger" | "primary";
  readonly confirmDisabled?: boolean;
  readonly busy?: boolean;
  readonly children?: ReactNode;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  confirmVariant = "danger",
  confirmDisabled = false,
  busy = false,
  children,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const { mounted, closing } = usePresence(open, 130);
  const lastCopyRef = useRef({
    title,
    description,
    confirmLabel,
    cancelLabel,
  });
  if (open) {
    lastCopyRef.current = { title, description, confirmLabel, cancelLabel };
  }
  const activeCopy = open ? { title, description, confirmLabel, cancelLabel } : lastCopyRef.current;

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    cancelBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusables = dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      prevFocus?.focus?.();
    };
  }, [open, busy, onCancel]);

  if (!mounted) return null;

  const modal = (
    <div
      data-closing={closing ? "true" : undefined}
      className="ui-backdrop fixed inset-0 z-[65] flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy && !closing) {
          onCancel();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-closing={closing ? "true" : undefined}
        className="ui-pop w-full max-w-[380px] rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface-raised)] p-4.5 shadow-[var(--shadow-pop)]"
      >
        <h3
          id={titleId}
          className="text-[14px] font-semibold leading-5 tracking-[-0.01em] text-[var(--fg)]"
        >
          {activeCopy.title}
        </h3>
        <p
          id={descId}
          className="mt-1.5 text-[12.5px] leading-[19px] text-[var(--fg-muted)]"
        >
          {activeCopy.description}
        </p>
        {children}
        <div className="mt-4 flex items-center justify-end gap-2">
          <Button
            ref={cancelBtnRef}
            variant="secondary"
            size="sm"
            disabled={busy || closing}
            onClick={onCancel}
          >
            {activeCopy.cancelLabel}
          </Button>
          <Button
            variant={confirmVariant}
            size="sm"
            disabled={busy || closing || confirmDisabled}
            onClick={onConfirm}
          >
            {busy && (
              <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />
            )}
            {activeCopy.confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modal, document.body);
  }
  return modal;
}
