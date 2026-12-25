import { Check, ChevronDown } from "lucide-react";
import type { Ref } from "react";
import { cn } from "../../lib/cn.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu.tsx";

export interface SelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
}

export interface SelectProps<T extends string = string> {
  readonly ref?: Ref<HTMLButtonElement>;
  readonly value: T;
  readonly onValueChange: (value: T) => void;
  readonly options: readonly SelectOption<T>[];
  readonly placeholder?: string;
  readonly size?: "sm" | "md";
  readonly align?: "start" | "end";
  readonly disabled?: boolean;
  readonly mono?: boolean;
  readonly className?: string;
  readonly contentClassName?: string;
  readonly "aria-label"?: string;
}

export function Select<T extends string = string>({
  ref,
  value,
  onValueChange,
  options,
  placeholder,
  size = "md",
  align = "end",
  disabled = false,
  mono = false,
  className,
  contentClassName,
  "aria-label": ariaLabel,
}: SelectProps<T>) {
  const selected = options.find((opt) => opt.value === value);
  const displayLabel = selected ? selected.label : (placeholder ?? value);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          ref={ref}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          className={cn(
            "inline-flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-[7.5px] border border-[var(--border)] bg-[var(--surface-raised)] text-left font-medium tracking-[-0.005em] text-[var(--fg)] shadow-[var(--shadow-control)] transition-[border-color,background-color,box-shadow] duration-[120ms] hover:border-[var(--border-strong)] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:pointer-events-none disabled:opacity-40 data-[state=open]:border-[var(--border-strong)]",
            size === "sm" ? "h-7 rounded-[6.5px] px-2 text-[12px]" : "h-[30px] px-2.5 text-[12.5px]",
            mono && "font-mono text-[11.5px] font-normal",
            className,
          )}
        >
          <span className="min-w-0 flex-1 truncate">{displayLabel}</span>
          <ChevronDown
            className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        className={cn(
          "max-h-[280px] min-w-[var(--radix-dropdown-menu-trigger-width)] overflow-y-auto",
          contentClassName,
        )}
      >
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <DropdownMenuItem
              key={opt.value}
              onSelect={() => onValueChange(opt.value)}
              className={cn(
                "justify-between gap-3",
                opt.description ? "h-auto items-start py-1.5" : "h-7",
                mono && "font-mono text-[11.5px]",
              )}
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-[var(--fg)]">
                  {opt.label}
                </div>
                {opt.description && (
                  <div className="mt-0.5 text-[11px] leading-4 text-[var(--fg-subtle)]">
                    {opt.description}
                  </div>
                )}
              </div>
              <Check
                className={cn(
                  "size-3.5 shrink-0 text-[var(--brand)]",
                  opt.description && "mt-0.5",
                  !active && "invisible",
                )}
                strokeWidth={1.85}
              />
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
