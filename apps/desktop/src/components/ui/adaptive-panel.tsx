import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Slot } from "@radix-ui/react-slot";
import { X } from "lucide-react";
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { IconButton } from "./icon-button.tsx";
import { TooltipProvider } from "./tooltip.tsx";

/** Panel tier motion: drawers, sheets, nav pushes. */
export const PANEL_MOTION_MS = 240;

/** Drag distance past which releasing dismisses the sheet (capped at a quarter of its height). */
const SHEET_DISMISS_DISTANCE = 160;
/** Release speed (px/ms) that dismisses a sheet even on a short flick. */
const SHEET_DISMISS_VELOCITY = 0.6;
const SHEET_FLICK_MIN_DISTANCE = 24;

const INTERACTIVE_SELECTOR = "button, a, input, textarea, select, [role='menuitem']";

interface SheetDragState {
  readonly pointerId: number;
  readonly startY: number;
  readonly startTime: number;
  dy: number;
}

export interface SheetDragHandlers {
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
}

/**
 * Pull-down-to-dismiss for bottom sheets, pointer events only (no gesture library).
 * Spread `handlers` on the grab zone (grabber bar / sheet header) and attach `sheetRef`
 * to the sheet surface. The sheet follows the finger via an inline transform (no React
 * re-render per move); on release it either snaps back or slides out from the finger
 * position. `requestDismiss` returns `false` when closing is refused (e.g. busy), in
 * which case the sheet snaps back.
 */
export function useSheetDragDismiss(
  open: boolean,
  requestDismiss: () => boolean,
): { readonly sheetRef: RefObject<HTMLDivElement | null>; readonly handlers: SheetDragHandlers } {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<SheetDragState | null>(null);

  // Reopened while the exit was still running: drop the drag-out leftovers.
  useLayoutEffect(() => {
    const sheet = sheetRef.current;
    if (!open || !sheet) return;
    sheet.style.transform = "";
    sheet.style.transition = "";
    delete sheet.dataset.dragDismissed;
  }, [open]);

  const finish = (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    const sheet = sheetRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !sheet) return;
    dragRef.current = null;
    sheet.style.transition = `transform ${PANEL_MOTION_MS}ms var(--ease)`;
    const velocity = drag.dy / Math.max(1, event.timeStamp - drag.startTime);
    const farEnough = drag.dy > Math.min(SHEET_DISMISS_DISTANCE, sheet.offsetHeight / 4);
    const flicked = velocity > SHEET_DISMISS_VELOCITY && drag.dy > SHEET_FLICK_MIN_DISTANCE;
    if (!cancelled && (farEnough || flicked) && requestDismiss()) {
      sheet.dataset.dragDismissed = "true";
      sheet.style.transform = "translate3d(0, 100%, 0)";
      return;
    }
    sheet.style.transform = "";
  };

  return {
    sheetRef,
    handlers: {
      onPointerDown: (event) => {
        if (event.button !== 0 || !sheetRef.current) return;
        if ((event.target as Element).closest(INTERACTIVE_SELECTOR)) return;
        dragRef.current = {
          pointerId: event.pointerId,
          startY: event.clientY,
          startTime: event.timeStamp,
          dy: 0,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        sheetRef.current.style.transition = "none";
      },
      onPointerMove: (event) => {
        const drag = dragRef.current;
        const sheet = sheetRef.current;
        if (!drag || drag.pointerId !== event.pointerId || !sheet) return;
        drag.dy = Math.max(0, event.clientY - drag.startY);
        sheet.style.transform = `translate3d(0, ${drag.dy}px, 0)`;
      },
      onPointerUp: (event) => finish(event, false),
      onPointerCancel: (event) => finish(event, true),
    },
  };
}

/** Top drag bar of a bottom sheet; spread the drag handlers on the element hosting it. */
export function SheetGrabber() {
  return (
    <span
      aria-hidden="true"
      className="mx-auto block h-1 w-9 shrink-0 rounded-full bg-[var(--border-strong)]"
    />
  );
}

export interface AdaptivePanelTriggerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}

/**
 * Merges dialog trigger ARIA/state attributes and toggle click handler onto its child
 * trigger element without introducing an extra wrapper node.
 */
export function AdaptivePanelTrigger({ open, onOpenChange, children }: AdaptivePanelTriggerProps) {
  return (
    <Slot
      data-state={open ? "open" : "closed"}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => onOpenChange(!open)}
    >
      {children}
    </Slot>
  );
}

export type AdaptivePanelSide = "right" | "left";
export type AdaptivePanelDetent = "medium" | "large";

export interface AdaptivePanelProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Accessible name of the drawer / sheet. */
  readonly ariaLabel: string;
  /** Drawer edge in `medium`; ignored by the bottom sheet. Default `"right"`. */
  readonly side?: AdaptivePanelSide;
  /** Header title of the drawer / sheet. Omit when `children` render their own header. */
  readonly title?: ReactNode;
  /**
   * `wide` rendering, placed exactly where the panel is used. When given it is rendered
   * regardless of `open` (the caller keeps owning its docked open/close motion, e.g. a
   * width transition); when omitted, `wide` renders `children` in place while `open`.
   */
  readonly docked?: ReactNode;
  /** `compact` sheet height: `"large"` (near full screen, default) or `"medium"` (about half). */
  readonly detent?: AdaptivePanelDetent;
  /** `medium` drawer width in px (capped to the viewport). Default 420. */
  readonly drawerWidth?: number;
  readonly testId?: string;
  readonly className?: string;
  readonly children: ReactNode;
}

/**
 * One panel, three containers: docked in place (`wide`), overlay
 * drawer sliding from `side` (`medium`), bottom sheet with grabber, pull-to-dismiss and
 * close button (`compact`). Callers pass the same content; only the container changes.
 */
export function AdaptivePanel({
  open,
  onOpenChange,
  ariaLabel,
  side = "right",
  title,
  docked,
  detent = "large",
  drawerWidth = 420,
  testId,
  className,
  children,
}: AdaptivePanelProps) {
  const { t } = useTranslation();
  const mode = useLayoutMode();
  const overlayOpen = open && mode !== "wide";
  const close = () => onOpenChange(false);
  const { sheetRef, handlers } = useSheetDragDismiss(overlayOpen, () => {
    close();
    return true;
  });

  if (mode === "wide") {
    if (docked !== undefined) return docked;
    return open ? children : null;
  }
  if (typeof document === "undefined" && !overlayOpen) return null;

  const sheet = mode === "compact";
  const closeButton = (
    <IconButton
      small
      label={t("common.close")}
      shortcut="Esc"
      onClick={close}
      className="touch-target"
    >
      <X className="size-3.5" strokeWidth={1.5} />
    </IconButton>
  );
  const header = title !== undefined && (
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--border)] px-4">
      <div className="min-w-0 flex-1 truncate text-[14px] font-medium text-[var(--fg)]">
        {title}
      </div>
      {closeButton}
    </header>
  );

  return (
    <DialogPrimitive.Root
      open={overlayOpen}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="ui-backdrop ui-backdrop-panel fixed inset-0 z-50" />
        <DialogPrimitive.Content
          ref={sheet ? sheetRef : undefined}
          aria-describedby={undefined}
          data-testid={testId}
          data-layout-mode={mode}
          data-side={sheet ? undefined : side}
          // Shift+Esc is never a dismiss, and `data-owns-escape` content consumes Esc itself.
          onEscapeKeyDown={(event) => {
            const owned =
              event.target instanceof Element && event.target.closest("[data-owns-escape]") !== null;
            if (event.shiftKey || owned) event.preventDefault();
          }}
          // Never pop the soft keyboard by auto-focusing an input; focus the panel itself.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus();
          }}
          className={cn(
            "fixed z-50 flex flex-col overflow-hidden bg-[var(--bg-sidebar)] text-[var(--fg)] shadow-[var(--shadow-pop)] outline-none",
            sheet
              ? cn(
                  "ui-sheet inset-x-0 bottom-0 rounded-t-[14px] border-t border-[var(--border)] pr-[var(--safe-right)] pb-[var(--safe-bottom)] pl-[var(--safe-left)]",
                  detent === "large" ? "top-[calc(var(--safe-top)+8px)]" : "h-[min(55dvh,560px)]",
                )
              : cn(
                  "ui-drawer inset-y-0 pt-[var(--safe-top)] pb-[var(--safe-bottom)]",
                  side === "right"
                    ? "right-0 border-l border-[var(--border)] pr-[var(--safe-right)]"
                    : "left-0 border-r border-[var(--border)] pl-[var(--safe-left)]",
                ),
            className,
          )}
          style={sheet ? undefined : { width: `min(${drawerWidth}px, calc(100vw - 48px))` }}
        >
          <DialogPrimitive.Title className="sr-only">{ariaLabel}</DialogPrimitive.Title>
          {sheet ? (
            <div className="ui-sheet-grabber shrink-0 cursor-grab" {...handlers}>
              {header ? (
                <>
                  <div className="pt-2">
                    <SheetGrabber />
                  </div>
                  {header}
                </>
              ) : (
                // Untitled sheet: grabber and close share one slim row so the content's own
                // header sits right below instead of under an empty 44px strip.
                <div className="relative flex h-9 items-center px-3">
                  <SheetGrabber />
                  <div className="absolute top-1/2 right-3 -translate-y-1/2">{closeButton}</div>
                </div>
              )}
            </div>
          ) : (
            header || null
          )}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <TooltipProvider delayDuration={300}>{children}</TooltipProvider>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
