import * as PopoverPrimitive from "@radix-ui/react-popover";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { createContext, useContext, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { useIsCoarsePointer } from "../../lib/layout-mode.ts";

const TooltipProviderPresentContext = createContext(false);
const TooltipNestingContext = createContext(false);
const TooltipOverlayLayerContext = createContext(false);

/**
 * Marks descendants as rendered inside an elevated floating layer (Popover,
 * DropdownMenu, ContextMenu, nested Dialog at z-[70]) so tooltips inside
 * those surfaces stay above them (z-[80]), while base-layer tooltips stay
 * below them (z-[65]) and never cover an open menu or popover.
 */
export function TooltipLayerProvider({ children }: { children: ReactNode }) {
  return (
    <TooltipOverlayLayerContext.Provider value={true}>
      {children}
    </TooltipOverlayLayerContext.Provider>
  );
}

export function TooltipProvider({
  children,
  ...props
}: ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipProviderPresentContext.Provider value={true}>
      <TooltipPrimitive.Provider {...props}>{children}</TooltipPrimitive.Provider>
    </TooltipProviderPresentContext.Provider>
  );
}

/**
 * Stop click/mouse/contextmenu events on portaled tooltip content from bubbling
 * back through the React tree into clickable parent controls (e.g. ModelPicker's
 * PopoverTrigger button). Do NOT stop `onPointerDown` here: React 19 calls
 * `nativeEvent.stopPropagation()`, which would prevent `pointerdown` from
 * reaching DismissableLayer's document listener and break outside-click dismiss.
 */
function stopTooltipContentBubble(event: { stopPropagation: () => void }) {
  event.stopPropagation();
}

export function Tooltip({
  content,
  shortcut,
  side = "bottom",
  align = "center",
  rich = false,
  contentClassName,
  delayDuration,
  touchPopover = false,
  children,
}: {
  content: ReactNode;
  shortcut?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** Render multi-line / structured content without single-line truncation. */
  rich?: boolean;
  contentClassName?: string;
  /** Per-tooltip open delay (ms); overrides the provider default. */
  delayDuration?: number;
  /**
   * On touch devices (no hover) open the same content as a tap popover instead of
   * dropping it. Only for non-interactive triggers that carry detail-only content.
   */
  touchPopover?: boolean;
  children?: ReactNode;
}) {
  const hasProvider = useContext(TooltipProviderPresentContext);
  // Never nest Radix tooltips: overlapping floating bubbles obscure each other.
  const isNested = useContext(TooltipNestingContext);
  const inOverlayLayer = useContext(TooltipOverlayLayerContext);
  const zIndexClass = inOverlayLayer ? "z-[80]" : "z-[65]";
  // Touch has no hover: a focused trigger (e.g. a sheet's first button) would pin the bubble open.
  const coarse = useIsCoarsePointer();
  if (isNested) return children;
  if (coarse) {
    if (!touchPopover) return children;
    return (
      <TooltipNestingContext.Provider value={true}>
        <PopoverPrimitive.Root>
          <PopoverPrimitive.Trigger asChild>{children}</PopoverPrimitive.Trigger>
          <PopoverPrimitive.Portal>
            <PopoverPrimitive.Content
              side={side}
              align={align}
              sideOffset={6}
              collisionPadding={8}
              onClick={stopTooltipContentBubble}
              onDoubleClick={stopTooltipContentBubble}
              onMouseDown={stopTooltipContentBubble}
              onContextMenu={stopTooltipContentBubble}
              className={cn(
                "ui-pop ui-menu-surface pointer-events-auto rounded-[10px] border border-[var(--border-strong)] p-2.5 text-[11.5px] leading-4 text-[var(--fg)] outline-none",
                zIndexClass,
                contentClassName,
              )}
            >
              {content}
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
      </TooltipNestingContext.Provider>
    );
  }
  const root = (
    <TooltipNestingContext.Provider value={true}>
      <TooltipPrimitive.Root {...(delayDuration !== undefined ? { delayDuration } : {})}>
        <TooltipPrimitive.Trigger
          asChild
          onFocus={(event) => {
            // Focus alone opens the bubble only when it is keyboard-visible; programmatic focus
            // after a click (e.g. a popover landing on its first control) stays quiet.
            if (!event.currentTarget.matches(":focus-visible")) event.preventDefault();
          }}
        >
          {children}
        </TooltipPrimitive.Trigger>
        {/* Empty content suppresses the bubble while keeping the trigger mounted (and focused). */}
        {content == null ? null : (
          <TooltipPrimitive.Portal>
            <TooltipPrimitive.Content
              side={side}
              align={align}
              sideOffset={6}
              collisionPadding={8}
              onClick={stopTooltipContentBubble}
              onDoubleClick={stopTooltipContentBubble}
              onMouseDown={stopTooltipContentBubble}
              onContextMenu={stopTooltipContentBubble}
              className={cn(
                "ui-pop ui-menu-surface pointer-events-auto border border-[var(--border-strong)] text-[11.5px] leading-4 tracking-[-0.005em] text-[var(--fg)]",
                zIndexClass,
                rich
                  ? "rounded-[10px] p-2.5"
                  : "flex max-w-[320px] items-center gap-2 rounded-[8px] px-2.5 py-1",
                contentClassName,
              )}
            >
              {rich ? (
                content
              ) : (
                <>
                  <span className="min-w-0 truncate">{content}</span>
                  {shortcut && <Kbd>{shortcut}</Kbd>}
                </>
              )}
            </TooltipPrimitive.Content>
          </TooltipPrimitive.Portal>
        )}
      </TooltipPrimitive.Root>
    </TooltipNestingContext.Provider>
  );
  if (hasProvider) return root;
  return (
    <TooltipPrimitive.Provider delayDuration={400}>
      {root}
    </TooltipPrimitive.Provider>
  );
}

export function Kbd({
  children,
  variant = "inline",
  className,
}: {
  readonly children?: ReactNode;
  readonly variant?: "inline" | "cap";
  readonly className?: string;
}) {
  // Keyboard shortcut hints are meaningless on touch devices (iPhone / iPad).
  const coarse = useIsCoarsePointer();
  if (coarse) return null;
  return (
    <kbd
      className={cn(
        "inline-flex items-center font-sans text-[10.5px] font-medium leading-none tracking-tight tabular-nums select-none",
        variant === "cap"
          ? "h-[18px] min-w-[18px] justify-center rounded-[4.5px] border border-[var(--border)] bg-[var(--surface)] px-1 text-[var(--fg-muted)] shadow-[0_1px_0_var(--border)]"
          : "text-[var(--fg-subtle)]",
        className,
      )}
    >
      {children}
    </kbd>
  );
}
