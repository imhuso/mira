import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";
import { ChevronRight } from "lucide-react";
import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { cn } from "../../lib/cn.ts";
import { TooltipLayerProvider } from "./tooltip.tsx";

export const ContextMenu = ContextMenuPrimitive.Root;
export const ContextMenuTrigger = ContextMenuPrimitive.Trigger;
export const ContextMenuSub = ContextMenuPrimitive.Sub;

export const ContextMenuContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Content>
>(({ className, collisionPadding = 10, children, ...props }, ref) => (
  <ContextMenuPrimitive.Portal>
    <ContextMenuPrimitive.Content
      ref={ref}
      collisionPadding={collisionPadding}
      className={cn(
        "ui-pop ui-menu-surface z-[70] min-w-44 overflow-hidden rounded-[11px] border border-[var(--border-strong)] p-1 text-[var(--fg)] outline-none",
        className,
      )}
      {...props}
    >
      <TooltipLayerProvider>{children}</TooltipLayerProvider>
    </ContextMenuPrimitive.Content>
  </ContextMenuPrimitive.Portal>
));
ContextMenuContent.displayName = "ContextMenuContent";

export const ContextMenuItem = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Item> & { danger?: boolean }
>(({ className, danger, ...props }, ref) => (
  <ContextMenuPrimitive.Item
    ref={ref}
    className={cn(
      "flex h-7 cursor-pointer items-center gap-2 rounded-[7px] px-2 text-[12.5px] leading-4 tracking-[-0.006em] outline-none select-none transition-colors duration-[100ms] data-[disabled]:pointer-events-none data-[disabled]:opacity-40 [&_svg]:size-3.5 [&_svg]:shrink-0",
      danger
        ? "text-[var(--danger)] [&_svg]:text-[var(--danger)] data-[highlighted]:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)]"
        : "text-[var(--fg)] [&_svg]:text-[var(--fg-muted)] data-[highlighted]:bg-[var(--selected)] data-[highlighted]:[&_svg]:text-[var(--fg)]",
      className,
    )}
    {...props}
  />
));
ContextMenuItem.displayName = "ContextMenuItem";

export const ContextMenuLabel = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Label>
>(({ className, ...props }, ref) => (
  <ContextMenuPrimitive.Label
    ref={ref}
    className={cn(
      "px-2 pt-1 pb-0.5 text-[11px] font-medium leading-4 text-[var(--fg-subtle)] select-none",
      className,
    )}
    {...props}
  />
));
ContextMenuLabel.displayName = "ContextMenuLabel";

export function ContextMenuSeparator({ className }: { className?: string }) {
  return (
    <ContextMenuPrimitive.Separator
      className={cn("my-1 mx-1.5 h-px bg-[var(--border)]", className)}
    />
  );
}

export const ContextMenuSubTrigger = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubTrigger>
>(({ className, children, ...props }, ref) => (
  <ContextMenuPrimitive.SubTrigger
    ref={ref}
    className={cn(
      "flex h-7 cursor-pointer items-center gap-2 rounded-[7px] px-2 text-[12.5px] leading-4 tracking-[-0.006em] text-[var(--fg)] outline-none select-none transition-colors duration-[100ms] data-[disabled]:pointer-events-none data-[disabled]:opacity-40 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-[var(--fg-muted)] data-[highlighted]:bg-[var(--selected)] data-[highlighted]:[&_svg]:text-[var(--fg)] data-[state=open]:bg-[var(--selected)] data-[state=open]:[&_svg]:text-[var(--fg)]",
      className,
    )}
    {...props}
  >
    {children}
    <ChevronRight
      className="ml-auto !size-3 text-[var(--fg-subtle)]"
      strokeWidth={1.5}
    />
  </ContextMenuPrimitive.SubTrigger>
));
ContextMenuSubTrigger.displayName = "ContextMenuSubTrigger";

export const ContextMenuSubContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubContent>
>(({ className, sideOffset = 4, collisionPadding = 10, children, ...props }, ref) => (
  <ContextMenuPrimitive.Portal>
    <ContextMenuPrimitive.SubContent
      ref={ref}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      className={cn(
        "ui-pop ui-menu-surface z-[75] min-w-44 overflow-hidden rounded-[11px] border border-[var(--border-strong)] p-1 text-[var(--fg)] outline-none",
        className,
      )}
      {...props}
    >
      <TooltipLayerProvider>{children}</TooltipLayerProvider>
    </ContextMenuPrimitive.SubContent>
  </ContextMenuPrimitive.Portal>
));
ContextMenuSubContent.displayName = "ContextMenuSubContent";
