import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn.ts";

// Flat theme-matched buttons, heights 28 (sm) / 30 (md).
const buttonVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[7.5px] text-[12.5px] font-medium tracking-[-0.006em] transition-[background-color,border-color,color,opacity,transform,box-shadow] duration-[120ms] ease-[var(--ease)] active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-[14.5px] [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary:
          "bg-[var(--brand)] text-[var(--brand-fg)] hover:opacity-90 active:opacity-85",
        brand:
          "bg-[var(--brand)] text-[var(--brand-fg)] hover:opacity-90 active:opacity-85",
        send:
          "bg-[var(--send-bg)] text-[var(--send-fg)] hover:opacity-90 active:opacity-85 disabled:bg-[var(--selected)] disabled:text-[var(--fg-subtle)] disabled:opacity-100",
        secondary:
          "border border-[var(--border)] bg-[var(--surface-raised)] text-[var(--fg)] shadow-[var(--shadow-control)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)] active:opacity-90",
        ghost:
          "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)] active:opacity-85",
        danger:
          "bg-[var(--danger)] text-[var(--avatar-fg)] hover:opacity-90 active:opacity-85",
      },
      size: {
        sm: "h-7 rounded-[6.5px] px-2.5 text-[12px] [&_svg]:size-3.5",
        md: "h-[30px] px-3",
        icon: "size-7 rounded-[7px] [&_svg]:size-[15px]",
        "icon-sm": "size-6 rounded-[6px] [&_svg]:size-3.5",
      },
    },
    defaultVariants: { variant: "secondary", size: "md" },
  },
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild, type = "button", ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        ref={ref}
        type={type}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";
