import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { ChevronRight } from "lucide-react";
import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { cn } from "../../lib/cn.ts";
import { TooltipLayerProvider } from "./tooltip.tsx";

export const DropdownMenu = DropdownMenuPrimitive.Root;
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;
export const DropdownMenuGroup = DropdownMenuPrimitive.Group;
export const DropdownMenuPortal = DropdownMenuPrimitive.Portal;
export const DropdownMenuSub = DropdownMenuPrimitive.Sub;

export const DropdownMenuContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content>
>(({ className, sideOffset = 5, collisionPadding = 10, children, ...props }, ref) => (
  <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      className={cn(
        "ui-pop ui-menu-surface z-[70] overflow-hidden rounded-[11px] border border-[var(--border-strong)] p-1 text-[var(--fg)] outline-none",
        className,
      )}
      {...props}
    >
      <TooltipLayerProvider>{children}</TooltipLayerProvider>
    </DropdownMenuPrimitive.Content>
  </DropdownMenuPrimitive.Portal>
));
DropdownMenuContent.displayName = "DropdownMenuContent";

export const DropdownMenuItem = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> & {
    danger?: boolean;
  }
>(({ className, danger, ...props }, ref) => (
  <DropdownMenuPrimitive.Item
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
DropdownMenuItem.displayName = "DropdownMenuItem";

export const DropdownMenuLabel = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label>
>(({ className, ...props }, ref) => (
  <DropdownMenuPrimitive.Label
    ref={ref}
    className={cn(
      "px-2 pt-1 pb-0.5 text-[11px] font-medium leading-4 text-[var(--fg-subtle)] select-none",
      className,
    )}
    {...props}
  />
));
DropdownMenuLabel.displayName = "DropdownMenuLabel";

export function DropdownMenuSeparator({ className }: { className?: string }) {
  return (
    <DropdownMenuPrimitive.Separator
      className={cn("my-1 mx-1.5 h-px bg-[var(--border)]", className)}
    />
  );
}

export const DropdownMenuSubTrigger = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger>
>(({ className, children, ...props }, ref) => (
  <DropdownMenuPrimitive.SubTrigger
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
  </DropdownMenuPrimitive.SubTrigger>
));
DropdownMenuSubTrigger.displayName = "DropdownMenuSubTrigger";

export const DropdownMenuSubContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent>
>(({ className, sideOffset = 4, collisionPadding = 10, children, ...props }, ref) => (
  <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.SubContent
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
    </DropdownMenuPrimitive.SubContent>
  </DropdownMenuPrimitive.Portal>
));
DropdownMenuSubContent.displayName = "DropdownMenuSubContent";
