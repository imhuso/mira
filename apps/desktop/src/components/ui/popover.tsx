import * as PopoverPrimitive from "@radix-ui/react-popover";
import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { cn } from "../../lib/cn.ts";
import { useInsideDialog } from "./dialog.tsx";
import { TooltipLayerProvider } from "./tooltip.tsx";

export function Popover({
  modal,
  ...props
}: ComponentPropsWithoutRef<typeof PopoverPrimitive.Root>) {
  const insideDialog = useInsideDialog();
  return <PopoverPrimitive.Root modal={modal ?? insideDialog} {...props} />;
}
export const PopoverTrigger = PopoverPrimitive.Trigger;

export const PopoverAnchor = PopoverPrimitive.Anchor;

export const PopoverContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(
  (
    {
      className,
      sideOffset = 6,
      align = "start",
      collisionPadding = 12,
      onEscapeKeyDown,
      children,
      ...props
    },
    ref,
  ) => (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        ref={ref}
        sideOffset={sideOffset}
        align={align}
        collisionPadding={collisionPadding}
        onEscapeKeyDown={(e) => {
          const nativeEv = e as unknown as KeyboardEvent;
          if (nativeEv.isComposing || nativeEv.keyCode === 229) {
            e.preventDefault();
            return;
          }
          onEscapeKeyDown?.(e);
        }}
        className={cn(
          "ui-pop ui-menu-surface pointer-events-auto z-[70] overflow-hidden rounded-[14px] border border-[var(--border-strong)] text-[var(--fg)] outline-none",
          className,
        )}
        {...props}
      >
        <TooltipLayerProvider>{children}</TooltipLayerProvider>
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Portal>
  ),
);
PopoverContent.displayName = "PopoverContent";
