import type { ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { Tooltip } from "./tooltip.tsx";

export interface SegmentedOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  /** Trailing figure; a string allows ratios such as "2/4". */
  readonly count?: number | string;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
  /** Hover tooltip, e.g. the full label when it may truncate. */
  readonly tooltip?: ReactNode;
  /**
   * Content-width layouts only: this option gives up width first when the row can't fit,
   * truncating its label (open-ended names such as a project). Others stay whole.
   */
  readonly shrink?: boolean;
}

export interface SegmentedControlProps<T extends string = string> {
  readonly value: T;
  readonly onValueChange: (next: T) => void;
  readonly options: readonly SegmentedOption<T>[];
  readonly size?: "sm" | "md";
  readonly fullWidth?: boolean;
  /**
   * Stay on one row inside narrow `@container` parents: below 400px the inactive
   * options drop their counts and tighten padding, so every label stays whole.
   */
  readonly dense?: boolean;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
}

/**
 * Unified segmented switcher:
 * Recessed hairline track with an elevated micro-shadow active thumb.
 */
export function SegmentedControl<T extends string = string>({
  value,
  onValueChange,
  options,
  size = "md",
  fullWidth = false,
  dense = false,
  disabled = false,
  ariaLabel,
  className,
}: SegmentedControlProps<T>) {
  const isSmall = size === "sm";
  const hasShrinkable = options.some((opt) => opt.shrink);
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-[2px]",
        fullWidth && "grid w-full",
        (dense || hasShrinkable) && "max-w-full",
        disabled && "opacity-45",
        className,
      )}
      style={
        fullWidth
          ? { gridTemplateColumns: `repeat(${Math.max(1, options.length)}, minmax(0, 1fr))` }
          : undefined
      }
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const itemDisabled = disabled || Boolean(opt.disabled);
        const button = (
          <button
            key={opt.value}
            type="button"
            disabled={itemDisabled}
            aria-pressed={active}
            onClick={() => {
              if (!itemDisabled) onValueChange(opt.value);
            }}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-[6px] font-medium tracking-[-0.005em] transition-[background-color,color,box-shadow,opacity] duration-[120ms] select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] [&_svg]:size-3.5 [&_svg]:shrink-0",
              itemDisabled
                ? "cursor-not-allowed opacity-40"
                : "cursor-pointer",
              isSmall ? "h-[22px] px-2 text-[11px]" : "h-[25px] px-2.5 text-[12px]",
              dense && "gap-1 px-1.5 @[400px]:gap-1.5 @[400px]:px-2",
              active
                ? "bg-[var(--surface-raised)] text-[var(--fg)] shadow-[var(--shadow-control)]"
                : !itemDisabled && "text-[var(--fg-muted)] hover:text-[var(--fg)]",
              itemDisabled && !active && "text-[var(--fg-subtle)]",
              hasShrinkable && (opt.shrink ? "min-w-0" : "shrink-0"),
            )}
          >
            {opt.icon}
            <span className={dense && !opt.shrink ? "whitespace-nowrap" : "truncate"}>
              {opt.label}
            </span>
            {opt.count !== undefined && (
              <span
                className={cn(
                  "shrink-0 font-mono text-[10.5px] tabular-nums",
                  dense && !active && "hidden @[400px]:inline",
                  active ? "text-[var(--fg-muted)]" : "text-[var(--fg-subtle)]",
                )}
              >
                {opt.count}
              </span>
            )}
          </button>
        );
        return opt.tooltip === undefined ? (
          button
        ) : (
          <Tooltip key={opt.value} content={opt.tooltip}>
            {button}
          </Tooltip>
        );
      })}
    </div>
  );
}
