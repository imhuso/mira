import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.ts";

export interface CheckboxProps {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly disabled?: boolean;
  readonly label?: ReactNode;
  readonly ariaLabel?: string;
  readonly className?: string;
}

export function Checkbox({
  checked,
  onCheckedChange,
  disabled,
  label,
  ariaLabel,
  className,
}: CheckboxProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-[7px] py-1 text-left text-[12px] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:cursor-not-allowed disabled:opacity-45",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-[120ms]",
          checked
            ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)]"
            : "border-[var(--border-strong)] bg-[var(--surface)] text-transparent",
        )}
      >
        <Check className="size-3" strokeWidth={2} />
      </span>
      {label !== undefined && (
        <span className="min-w-0 flex-1 truncate text-[var(--fg)]">{label}</span>
      )}
    </button>
  );
}
