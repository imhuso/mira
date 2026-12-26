import { cn } from "../../lib/cn.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { ProviderIcon, type ProviderIconLookup } from "./ProviderIcon.tsx";

export interface ModelChainChip {
  readonly name: string;
  /** Channel or vendor shown after the name when the name alone is ambiguous. */
  readonly qualifier?: string;
  /** Provider the model is reached through; its icon leads the chip. */
  readonly channel: ProviderIconLookup;
  readonly available: boolean;
  /** Accessible label of the "in use" mark; the chip is unmarked without it. */
  readonly inUseLabel?: string;
  /** Per-chip tooltip; omit when the whole chain has its own. */
  readonly tooltip?: string;
}

export interface ModelChainChipsProps {
  readonly chips: readonly ModelChainChip[];
  /** Also draw an arrow before the first chip, for chains that continue a model name. */
  readonly leadingArrow?: boolean;
  /** Let long qualifiers truncate once the name has given up its width. */
  readonly truncateQualifier?: boolean;
}

/** Ordered model chain as `A → B` chips. The caller provides the flex container. */
export function ModelChainChips({
  chips,
  leadingArrow = false,
  truncateQualifier = false,
}: ModelChainChipsProps) {
  return chips.map((chip, i) => {
    const body = (
      <span
        className={cn(
          "flex min-w-0 items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 py-px text-[11.5px]",
          chip.available ? "text-[var(--fg-muted)]" : "text-[var(--warning)]",
          chip.inUseLabel && "text-[var(--fg)]",
        )}
      >
        {chip.inUseLabel && (
          <span
            role="img"
            aria-label={chip.inUseLabel}
            className="size-1.5 shrink-0 rounded-full bg-[var(--success)]"
          />
        )}
        <ProviderIcon
          {...chip.channel}
          size={11}
          className={cn("shrink-0", !chip.available && "opacity-50")}
        />
        <span
          className={cn(
            "truncate",
            truncateQualifier && "shrink-[99]",
            !chip.available && "line-through",
          )}
        >
          {chip.name}
        </span>
        {chip.qualifier && (
          <span
            className={cn(
              "text-[10.5px] text-[var(--fg-subtle)]",
              truncateQualifier ? "min-w-0 truncate" : "shrink-0",
            )}
          >
            · {chip.qualifier}
          </span>
        )}
      </span>
    );
    return (
      <span key={i} className="flex min-w-0 shrink items-center gap-1">
        {(i > 0 || leadingArrow) && (
          <span className="shrink-0 text-[var(--fg-subtle)]">→</span>
        )}
        {chip.tooltip ? (
          <Tooltip content={chip.tooltip} side="top">
            {body}
          </Tooltip>
        ) : (
          body
        )}
      </span>
    );
  });
}
