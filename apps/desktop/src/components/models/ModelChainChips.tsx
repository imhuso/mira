import type { EnrichedModelEntry } from "./model-display.ts";
import { ModelDisplay } from "./ModelDisplay.tsx";
import type { ProviderIconLookup } from "./ProviderIcon.tsx";

export interface ModelChainChip {
  readonly model?: string;
  readonly entry?: EnrichedModelEntry | null;
  readonly name: string;
  /** Channel or vendor shown after the name when the name alone is ambiguous. */
  readonly qualifier?: string;
  /** Provider the model is reached through; identifies the model when no entry matches. */
  readonly provider?: ProviderIconLookup;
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
  return chips.map((chip, i) => (
    <span key={i} className="flex min-w-0 shrink items-center gap-1">
      {(i > 0 || leadingArrow) && (
        <span className="shrink-0 text-[var(--fg-subtle)]">→</span>
      )}
      <ModelDisplay
        mode="chip"
        entry={chip.entry ?? null}
        model={chip.model}
        name={chip.name}
        provider={chip.provider}
        qualifier={chip.qualifier}
        available={chip.available}
        inUseLabel={chip.inUseLabel}
        truncateQualifier={truncateQualifier}
        tooltip={chip.tooltip}
      />
    </span>
  ));
}
