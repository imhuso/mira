import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { toast } from "../../store/toast-store.ts";
import { SheetGrabber, useSheetDragDismiss } from "./adaptive-panel.tsx";
import { IconButton } from "./icon-button.tsx";
import { TooltipLayerProvider, TooltipProvider } from "./tooltip.tsx";

interface CompactSheetContextValue {
  readonly onClose: () => void;
  readonly registerHeader: () => () => void;
}

/** Set only while a `Dialog` renders as a compact sheet; lets `DialogHeader` own the close button. */
const CompactSheetContext = createContext<CompactSheetContextValue | null>(null);

/** True inside a modal Radix `Dialog` so portaled popovers can coordinate focus and pointer events. */
const DialogModalContext = createContext(false);

export function useInsideDialog(): boolean {
  return useContext(DialogModalContext);
}

export type DialogSize = "sm" | "md" | "lg" | "xl" | "auto";

const SIZE_CLASSES: Record<DialogSize, string> = {
  sm: "w-[min(440px,calc(100vw-32px))]",
  md: "w-[min(560px,calc(100vw-32px))]",
  lg: "h-[min(80vh,700px)] w-[min(860px,calc(100vw-48px))]",
  xl: "h-[min(82vh,780px)] w-[min(980px,calc(100vw-48px))]",
  auto: "",
};

export interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly ariaLabel: string;
  /** Id of the element inside the dialog that describes it. */
  readonly ariaDescribedBy?: string;
  readonly size?: DialogSize;
  /** Use `"nested"` when opening above another overlay such as ProjectSettingsModal. */
  readonly layer?: "default" | "nested";
  /** `"center"` for standard modals; `"top"` for command palette & top-anchored modals. */
  readonly align?: "center" | "top";
  /** `"menu"` uses `.ui-menu-surface` glass styling (for CommandPalette). */
  readonly surface?: "default" | "menu";
  /** When true, prevents closing via Esc or backdrop click and shows a toast hint. */
  readonly busy?: boolean;
  readonly busyMessage?: string;
  /** Optional Escape interceptor; return `true` to handle Escape (e.g. step back) without closing. */
  readonly onEscape?: () => boolean;
  readonly onOpenAutoFocus?: (event: Event) => void;
  /** Radix only returns focus to its own trigger, which this shell has none of. */
  readonly onCloseAutoFocus?: (event: Event) => void;
  readonly testId?: string;
  readonly className?: string;
  readonly children: ReactNode;
}

/**
 * Unified Radix Dialog shell:
 * - Portals to `document.body` with Radix focus trap, aria-modal, and automatic focus return.
 * - Smooth `usePresence` enter/exit motion with `.ui-backdrop` + `.ui-pop`.
 * - IME-safe `Esc` handling and `busy` close guard with user feedback.
 * - `compact` layout tier: a full-screen bottom sheet with a grabber,
 *   pull-down dismiss and a close button (in `DialogHeader`, or the grabber row when the
 *   dialog has no header); `size` / `align` only apply to the centered modal.
 */
export function Dialog({
  open,
  onClose,
  ariaLabel,
  ariaDescribedBy,
  size = "md",
  layer = "default",
  align = "center",
  surface = "default",
  busy = false,
  busyMessage,
  onEscape,
  onOpenAutoFocus,
  onCloseAutoFocus,
  testId,
  className,
  children,
}: DialogProps) {
  const { t } = useTranslation();
  const compact = useLayoutMode() === "compact";
  // Number of mounted `DialogHeader`s: the sheet shows its own close button only without one.
  const [headerCount, setHeaderCount] = useState(0);
  const registerHeader = useCallback(() => {
    setHeaderCount((n) => n + 1);
    return () => setHeaderCount((n) => n - 1);
  }, []);
  const { sheetRef, handlers } = useSheetDragDismiss(open && compact, () => {
    if (busy) {
      toast.message(busyMessage ?? t("common.busyCannotClose"));
      return false;
    }
    onClose();
    return true;
  });

  const zIndexClass = layer === "nested" ? "z-[70]" : "z-50";

  if (typeof document === "undefined") {
    if (!open) {
      return null;
    }
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        data-testid={testId}
        className={cn(
          "ui-backdrop fixed inset-0 flex justify-center p-4 sm:p-6",
          align === "top" ? "items-start pt-[14vh] sm:pt-[14vh]" : "items-center",
          zIndexClass,
        )}
      >
        <div
          className={cn(
            "ui-pop pointer-events-auto flex flex-col overflow-hidden outline-none",
            surface === "menu"
              ? "ui-menu-surface rounded-[13px] border border-[var(--border-strong)]"
              : "rounded-[14px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-pop)]",
            SIZE_CLASSES[size],
            className,
          )}
        >
          <TooltipProvider delayDuration={300}>
  {layer === "nested" ? (
    <TooltipLayerProvider>{children}</TooltipLayerProvider>
  ) : (
    children
  )}
</TooltipProvider>
        </div>
      </div>
    );
  }

  const notifyBusy = () => {
    toast.message(busyMessage ?? t("common.busyCannotClose"));
  };

  const requestClose = () => {
    if (!open) return;
    if (busy) {
      notifyBusy();
      return;
    }
    onClose();
  };

  const handleEscape = (e: Event) => {
    const nativeEv = e as unknown as KeyboardEvent;
    if (nativeEv.defaultPrevented || nativeEv.isComposing || nativeEv.keyCode === 229) {
      e.preventDefault();
      return;
    }
    if (busy) {
      e.preventDefault();
      notifyBusy();
      return;
    }
    if (onEscape?.()) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    onClose();
  };

  const content = (
    <DialogModalContext.Provider value={true}>
      <TooltipProvider delayDuration={300}>
  {layer === "nested" ? (
    <TooltipLayerProvider>{children}</TooltipLayerProvider>
  ) : (
    children
  )}
</TooltipProvider>
    </DialogModalContext.Provider>
  );

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          requestClose();
        }
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className={cn(
            "ui-backdrop fixed inset-0 backdrop-blur-[2px]",
            compact && "ui-backdrop-panel",
            zIndexClass,
          )}
        />
        {compact ? (
          <DialogPrimitive.Content
            ref={sheetRef}
            aria-describedby={ariaDescribedBy}
            data-testid={testId}
            data-ui-dialog={layer}
            data-layout-mode="compact"
            onOpenAutoFocus={onOpenAutoFocus}
            onCloseAutoFocus={onCloseAutoFocus}
            onEscapeKeyDown={handleEscape}
            onInteractOutside={(e) => {
              e.preventDefault();
            }}
            className={cn(
              "ui-sheet fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] flex flex-col overflow-hidden rounded-t-[14px] border-t border-[var(--border)] bg-[var(--surface-raised)] pr-[var(--safe-right)] pb-[var(--safe-bottom)] pl-[var(--safe-left)] shadow-[var(--shadow-pop)] outline-none",
              className,
              // Short `sm` prompts hug their content; larger dialogs fill the screen.
              size === "sm"
                ? "max-h-[calc(100dvh-var(--safe-top)-var(--keyboard-inset,0px)-8px)]"
                : "top-[calc(var(--safe-top)+8px)] h-auto max-h-none",
              "w-auto max-w-none",
              zIndexClass,
            )}
          >
            <DialogPrimitive.Title className="sr-only">
              {ariaLabel}
            </DialogPrimitive.Title>
            <div
              className="ui-sheet-grabber flex h-6 shrink-0 cursor-grab items-center"
              {...handlers}
            >
              <SheetGrabber />
            </div>
            {headerCount === 0 && (
              <div className="flex shrink-0 justify-end px-3">
                <IconButton
                  small
                  label={t("common.close")}
                  onClick={requestClose}
                  className="touch-target"
                >
                  <X className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            )}
            <CompactSheetContext.Provider value={{ onClose: requestClose, registerHeader }}>
              {content}
            </CompactSheetContext.Provider>
          </DialogPrimitive.Content>
        ) : (
          <DialogPrimitive.Content
            aria-describedby={ariaDescribedBy}
            data-testid={testId}
            data-ui-dialog={layer}
            onOpenAutoFocus={onOpenAutoFocus}
            onCloseAutoFocus={onCloseAutoFocus}
            onEscapeKeyDown={handleEscape}
            onPointerDownOutside={(e) => {
              if (busy) {
                e.preventDefault();
                notifyBusy();
                return;
              }
              if (onEscape?.()) {
                e.preventDefault();
                return;
              }
              e.preventDefault();
              onClose();
            }}
            onInteractOutside={(e) => {
              if (busy) {
                e.preventDefault();
              }
            }}
            className={cn(
              "ui-pop fixed left-1/2 -translate-x-1/2 flex flex-col overflow-hidden outline-none",
              align === "top" ? "top-[14vh]" : "top-1/2 -translate-y-1/2",
              zIndexClass,
              surface === "menu"
                ? "ui-menu-surface rounded-[13px] border border-[var(--border-strong)]"
                : "rounded-[14px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-pop)]",
              SIZE_CLASSES[size],
              className,
            )}
          >
            <DialogPrimitive.Title className="sr-only">
              {ariaLabel}
            </DialogPrimitive.Title>
            {content}
          </DialogPrimitive.Content>
        )}
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export interface DialogHeaderProps {
  readonly leading?: ReactNode;
  readonly actions?: ReactNode;
  readonly onClose?: () => void;
  readonly className?: string;
}

/** Airy single-surface header bar for `Dialog` (no heavy grey toolbar slab). */
export function DialogHeader({
  leading,
  actions,
  onClose,
  className,
}: DialogHeaderProps) {
  const { t } = useTranslation();
  const sheet = useContext(CompactSheetContext);
  const registerHeader = sheet?.registerHeader;
  useLayoutEffect(() => registerHeader?.(), [registerHeader]);
  // In a compact sheet the header always carries the close button (no Esc key on touch).
  const close = onClose ?? sheet?.onClose;

  return (
    <header
      className={cn(
        "flex h-11 shrink-0 items-center justify-between gap-4 border-b border-[var(--border)] px-4",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">{leading}</div>
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        {close && (
          <>
            {actions && (
              <span
                aria-hidden="true"
                className="mx-1 h-3.5 w-px bg-[var(--border)]"
              />
            )}
            <IconButton
              small
              label={t("common.close")}
              shortcut="Esc"
              onClick={close}
              className="touch-target"
            >
              <X className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          </>
        )}
      </div>
    </header>
  );
}

export interface DialogFooterProps {
  readonly className?: string;
  readonly children: ReactNode;
}

/** Quiet single-surface footer bar for `Dialog`. */
export function DialogFooter({ className, children }: DialogFooterProps) {
  return (
    <footer
      className={cn(
        "flex h-11 shrink-0 items-center justify-between gap-4 border-t border-[var(--border)] px-4",
        className,
      )}
    >
      {children}
    </footer>
  );
}
