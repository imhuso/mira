import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import { useState } from "react";
import { cn } from "../lib/cn.ts";
import { useLayoutMode } from "../lib/layout-mode.ts";
import { useSessionStore } from "../store/session-store.ts";
import { type LeadCandidatePickOption, ModelPicker } from "./ModelPicker.tsx";
import { getEffectiveReasoningLevels } from "./models/model-display.ts";
import { ThinkingEffortPicker } from "./ThinkingEffortPicker.tsx";

export interface UnifiedModelEffortControlProps {
  /** Direct model selection (`null` when inheriting session model or Auto). */
  readonly value: ModelRef | null;
  /** Optional ordered lead candidates to pin at the top of `ModelPicker` (`RailPicker`). */
  readonly leadCandidates?: readonly LeadCandidatePickOption[];
  /** Offer only `leadCandidates` (no free choice of other models). */
  readonly restrictToCandidates?: boolean;
  /** Optional subtitle override for the top Auto option inside `ModelPicker`. */
  readonly autoSubtitle?: string;
  /** Controlled thinking effort level. */
  readonly effortValue?: ThinkingLevel | null;
  /** Invoked when a concrete model (or `null` = Auto/Inherit) is chosen. */
  readonly onModelChange: (ref: ModelRef | null, thinkingLevel?: ThinkingLevel) => void;
  /** Invoked when thinking effort is changed via `ThinkingEffortPicker`. */
  readonly onEffortChange: (thinkingLevel: ThinkingLevel) => void;
  readonly placeholder?: string;
  readonly showAutoOption?: boolean;
  readonly allowFallbackLevels?: boolean;
  readonly size?: "sm" | "md";
  readonly fullWidth?: boolean;
  /** Optional explicit width class for the ModelPicker select trigger (defaults to `w-[196px]` when not `fullWidth`). */
  readonly modelWidthClass?: string;
  readonly disabled?: boolean;
  readonly defaultOpen?: boolean;
  readonly side?: "top" | "bottom";
  readonly align?: "start" | "end";
  readonly className?: string;
}

/**
 * Canonical single-pattern Model + Thinking Effort control shared across Settings,
 * Role Editor, Default Model slots, and Launch dialogs.
 * Reuses the exact same `ModelPicker` (`RailPicker`) + `ThinkingEffortPicker` (`EffortSlider`)
 * as the main session Composer.
 */
export function UnifiedModelEffortControl({
  value,
  leadCandidates,
  restrictToCandidates,
  autoSubtitle,
  effortValue,
  onModelChange,
  onEffortChange,
  placeholder,
  showAutoOption = true,
  allowFallbackLevels = false,
  size = "md",
  fullWidth = false,
  modelWidthClass,
  disabled = false,
  defaultOpen = false,
  side = "bottom",
  align = "end",
  className,
}: UnifiedModelEffortControlProps) {
  const [pickerOpen, setPickerOpen] = useState(defaultOpen);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  // Compact: span the row instead of the fixed 296px desktop width.
  const compactLayout = useLayoutMode() === "compact";
  const stretch = fullWidth || compactLayout;

  return (
    <div
      className={cn(
        "inline-flex items-center gap-1.5",
        stretch ? "flex w-full" : !modelWidthClass && "w-[296px]",
        className,
      )}
    >
      <div className={cn(stretch || !modelWidthClass ? "min-w-0 flex-1" : modelWidthClass)}>
        <ModelPicker
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          allowTiers={false}
          showRecent={false}
          showAutoOption={showAutoOption}
          triggerVariant="select"
          size={size}
          fullWidth
          hideTriggerEffort
          disabled={disabled}
          side={side}
          align={align}
          placeholder={placeholder}
          autoSubtitle={autoSubtitle}
          value={value}
          leadCandidates={leadCandidates}
          restrictToCandidates={restrictToCandidates}
          effortValue={effortValue ?? null}
          onChange={(ref, pickedEffort) => {
            if (!ref) {
              onModelChange(null);
              return;
            }
            const nextEntry = modelEntries.find(
              (m) => m.id === ref.id && (!ref.provider || m.provider === ref.provider),
            );
            const nextLevels = nextEntry ? getEffectiveReasoningLevels(nextEntry) : [];
            const preservedEffort =
              pickedEffort ??
              (effortValue && nextLevels.includes(effortValue) ? effortValue : undefined);
            onModelChange(ref, preservedEffort);
          }}
        />
      </div>

      <ThinkingEffortPicker
        triggerVariant="select"
        size={size}
        disabled={disabled}
        allowFallbackLevels={allowFallbackLevels}
        side={side}
        align="end"
        modelRef={value}
        value={effortValue ?? null}
        onChange={onEffortChange}
        onOpenModelPicker={() => setPickerOpen(true)}
      />
    </div>
  );
}
