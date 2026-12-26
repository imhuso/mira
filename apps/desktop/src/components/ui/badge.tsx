import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn.ts";

const badgeVariants = cva(
  "inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none select-none",
  {
    variants: {
      variant: {
        default: "bg-[var(--surface)] text-[var(--fg-muted)]",
        muted: "bg-[var(--hover)] text-[var(--fg-subtle)]",
        brand: "bg-[var(--brand-soft)] text-[var(--brand)]",
        success:
          "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]",
        warning:
          "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]",
        danger:
          "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)]",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps
  extends HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}
