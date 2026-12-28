import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { EffortMeterIcon } from "./EffortMeterIcon.tsx";
import { EffortSlider } from "./EffortSlider.tsx";
import {
  type EnrichedModelEntry,
  getLocalizedReasoningDescription,
  getLocalizedReasoningLabel,
} from "./model-display.ts";
import { ModelDisplay } from "./ModelDisplay.tsx";

export interface ThinkingEffortPanelBodyProps {
  /** Adjustable reasoning levels of the target model, ordered low → high (>= 2). */
  readonly levels: readonly string[];
  /** Currently committed level; must be one of `levels`. */
  readonly activeLevel: string;
  /** Catalogue entry of the target model, when known. */
  readonly modelEntry?: EnrichedModelEntry | null;
  /** Raw model ref fallback when `modelEntry` is unavailable. */
  readonly modelRef?: string | null;
  /** Display name of the target model shown under the title; omit to hide the badge. */
  readonly modelDisplayName?: string | null;
  /** When given, the model badge becomes a `{model} ›` button that jumps to model switching. */
  readonly onOpenModelPicker?: () => void;
  /** Invoked with the level index the user settled on (drag release, tap or arrow keys). */
  readonly onCommitIndex: (index: number) => void;
  /** Bottom-sheet form (compact): larger type and 44px touch targets. */
  readonly compactLayout?: boolean;
}

/**
 * Body of the thinking-effort picker: live level title, optional `{model} ›` badge,
 * the detent `EffortSlider` and a one-line description of the previewed level.
 * Container-agnostic — rendered inside the desktop popover card and the compact
 * bottom sheet alike. Drag preview state is local and resets when unmounted.
 */
export function ThinkingEffortPanelBody({
  levels,
  activeLevel,
  modelEntry,
  modelRef,
  modelDisplayName,
  onOpenModelPicker,
  onCommitIndex,
  compactLayout = false,
}: ThinkingEffortPanelBodyProps) {
  const { t } = useTranslation();
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  const activeIndex = Math.max(0, levels.indexOf(activeLevel));
  const displayedLevel =
    previewIndex !== null && levels[previewIndex] !== undefined
      ? levels[previewIndex]!
      : levels[activeIndex]!;
  const isDisplayedElevated =
    displayedLevel === "high" || displayedLevel === "xhigh" || displayedLevel === "max";
  const displayedFullLabel = getLocalizedReasoningLabel(displayedLevel, t, false);
  const displayedDesc = getLocalizedReasoningDescription(displayedLevel, t);

  return (
    <div data-testid="thinking-effort-panel-body">
      <div
        className={cn("flex flex-col items-center text-center", compactLayout ? "mb-4" : "mb-2.5")}
      >
        <span
          className={cn(
            "inline-flex max-w-full items-center gap-1.5 font-medium tracking-[-0.01em] text-[var(--fg)]",
            compactLayout ? "text-[15px]" : "text-[13px]",
          )}
        >
          <EffortMeterIcon
            level={displayedLevel}
            className={cn(
              "size-3.5 shrink-0 transition-colors duration-[120ms]",
              isDisplayedElevated ? "text-[var(--brand)]" : "text-[var(--fg-muted)]",
            )}
          />
          <span className="truncate">{displayedFullLabel}</span>
        </span>
        {(modelEntry || modelRef || modelDisplayName) &&
          (onOpenModelPicker ? (
            <button
              type="button"
              onClick={onOpenModelPicker}
              className={cn(
                "mt-0.5 inline-flex max-w-full cursor-pointer items-center gap-0.5 rounded-full px-2 py-0.5 font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
                compactLayout ? "touch-target text-[13px] leading-5" : "text-[11px] leading-4",
              )}
            >
              <ModelDisplay
                entry={modelEntry ?? null}
                model={modelRef ?? undefined}
                name={modelDisplayName ?? undefined}
                iconSize={compactLayout ? 13 : 11}
                className="min-w-0"
              />
              <ChevronRight className="size-3 shrink-0" strokeWidth={1.5} />
            </button>
          ) : (
            <span
              className={cn(
                "mt-0.5 inline-flex max-w-full items-center px-1.5 text-[var(--fg-subtle)]",
                compactLayout ? "text-[13px] leading-5" : "text-[11px] leading-4",
              )}
            >
              <ModelDisplay
                entry={modelEntry ?? null}
                model={modelRef ?? undefined}
                name={modelDisplayName ?? undefined}
                iconSize={compactLayout ? 13 : 11}
                className="min-w-0"
              />
            </span>
          ))}
      </div>

      <EffortSlider
        levels={levels}
        activeIndex={activeIndex}
        ariaLabel={t("thinkingEffort.title")}
        valueText={displayedFullLabel}
        onPreviewIndex={setPreviewIndex}
        onCommitIndex={onCommitIndex}
      />

      <p
        className={cn(
          "truncate text-center text-[var(--fg-subtle)]",
          compactLayout ? "mt-3 h-5 text-[13px] leading-5" : "mt-2 h-4 text-[11px] leading-4",
        )}
      >
        {displayedDesc ?? ""}
      </p>
    </div>
  );
}
