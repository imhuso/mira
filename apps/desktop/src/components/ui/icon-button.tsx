import { forwardRef } from "react";
import { cn } from "../../lib/cn.ts";
import { Button, type ButtonProps } from "./button.tsx";
import { Tooltip } from "./tooltip.tsx";

// Icon-only button: label is mandatory and doubles as tooltip + aria-label.
export const IconButton = forwardRef<
  HTMLButtonElement,
  Omit<ButtonProps, "aria-label" | "size"> & {
    label: string;
    shortcut?: string;
    small?: boolean;
    size?: "sm" | "md" | "icon" | "icon-sm";
    active?: boolean;
  }
>(({ label, shortcut, small, size, active, variant = "ghost", className, ...props }, ref) => {
  const resolvedSize =
    small || size === "sm" || size === "icon-sm" ? "icon-sm" : "icon";
  return (
    <Tooltip content={label} {...(shortcut ? { shortcut } : {})}>
      <Button
        ref={ref}
        variant={variant}
        size={resolvedSize}
        aria-label={label}
        className={cn(active && "bg-[var(--selected)] text-[var(--fg)]", className)}
        {...props}
      />
    </Tooltip>
  );
});
IconButton.displayName = "IconButton";
