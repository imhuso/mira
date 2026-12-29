import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePresence } from "../../lib/use-ui-motion.ts";
import { Button } from "./button.tsx";
import { Dialog, DialogFooter, DialogHeader, useInsideDialog } from "./dialog.tsx";

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly confirmVariant?: "danger" | "primary";
  readonly confirmDisabled?: boolean;
  readonly busy?: boolean;
  /**
   * Render as a stacked `Dialog`. The default overlay sits outside a modal Radix layer and
   * cannot be clicked or focused above one. Detected automatically inside a `Dialog`; set it
   * when rendered next to an open modal layer (such as `AdaptivePanel` outside `wide`).
   */
  readonly nested?: boolean;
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
  nested: nestedProp,
  children,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const insideDialog = useInsideDialog();
  const nested = nestedProp ?? insideDialog;
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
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

  // Read through a ref: callers pass inline callbacks, and re-running the effect on every
  // parent render would steal the focus back to Cancel.
  const latestRef = useRef({ busy, onCancel });
  latestRef.current = { busy, onCancel };

  useEffect(() => {
    if (!open || nested) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    cancelBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && !latestRef.current.busy) {
        e.preventDefault();
        e.stopPropagation();
        latestRef.current.onCancel();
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
  }, [open, nested]);

  // The buttons are disabled while busy and drop the focus; take it back when the dialog stays open.
  useEffect(() => {
    if (!open || busy) return;
    const dialog = cancelBtnRef.current?.closest('[role="alertdialog"], [role="dialog"]');
    if (dialog && !dialog.contains(document.activeElement)) cancelBtnRef.current?.focus();
  }, [open, busy]);

  const actions = (
    <>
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
        {busy && <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />}
        {activeCopy.confirmLabel}
      </Button>
    </>
  );

  if (nested) {
    return (
      <Dialog
        open={open}
        onClose={onCancel}
        ariaLabel={activeCopy.title}
        ariaDescribedBy={descId}
        size="sm"
        layer="nested"
        busy={busy}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          openerRef.current = document.activeElement as HTMLElement | null;
          cancelBtnRef.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          // Runs after the exit motion: never take the focus from where it has moved since.
          if (document.activeElement !== document.body) return;
          openerRef.current?.focus();
          if (document.activeElement !== document.body) return;
          // The confirmed action removed or disabled the opener: stay in the layer below.
          const layers = document.querySelectorAll<HTMLElement>('[role="dialog"][data-state="open"]');
          layers[layers.length - 1]?.focus();
        }}
      >
        <DialogHeader
          leading={
            <span className="truncate text-[13px] font-medium text-[var(--fg)]">
              {activeCopy.title}
            </span>
          }
        />
        <div className="px-4 py-3">
          <p id={descId} className="text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
            {activeCopy.description}
          </p>
          {children}
        </div>
        <DialogFooter className="justify-end gap-2">{actions}</DialogFooter>
      </Dialog>
    );
  }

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
        <div className="mt-4 flex items-center justify-end gap-2">{actions}</div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modal, document.body);
  }
  return modal;
}
