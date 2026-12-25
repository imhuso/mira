import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn.ts";

export interface SwitchProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange"> {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly size?: "sm" | "md";
}

export const Switch = forwardRef<HTMLButtonElement, SwitchProps>(
  (
    {
      checked,
      onCheckedChange,
      disabled,
      size = "md",
      className,
      onClick,
      ...props
    },
    ref,
  ) => {
    const isSmall = size === "sm";
    return (
      <button
        ref={ref}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={(e) => {
          onClick?.(e);
          if (!e.defaultPrevented && !disabled) {
            onCheckedChange(!checked);
          }
        }}
        className={cn(
          "relative inline-flex shrink-0 cursor-pointer items-center rounded-full transition-[background-color,box-shadow] duration-[120ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
          "disabled:cursor-not-allowed disabled:opacity-40",
          isSmall ? "h-[15px] w-[26px]" : "h-[18px] w-[32px]",
          checked
            ? "bg-[var(--brand)]"
            : "bg-[var(--switch-track-off)] shadow-[inset_0_0_0_1px_var(--border)]",
          className,
        )}
        {...props}
      >
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none block rounded-full shadow-[0_1px_1.5px_rgb(0_0_0/14%)] transition-[transform,background-color] duration-[120ms]",
            isSmall ? "size-[11px]" : "size-3.5",
            checked ? "bg-[var(--brand-fg)]" : "bg-[var(--switch-thumb-off)]",
            checked
              ? isSmall
                ? "translate-x-[13px]"
                : "translate-x-[16px]"
              : "translate-x-[2px]",
          )}
        />
      </button>
    );
  },
);
Switch.displayName = "Switch";
