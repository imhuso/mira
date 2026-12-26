import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import { ChevronDown } from "lucide-react";
import { memo, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { requestComposerFocus } from "../lib/composer-focus.ts";
import { useIsCoarsePointer, useLayoutMode } from "../lib/layout-mode.ts";
import { isDraftSessionId, useSessionStore } from "../store/session-store.ts";
import { EffortMeterIcon } from "./models/EffortMeterIcon.tsx";
import {
  type EnrichedModelEntry,
  getEffectiveReasoningLevels,
  getLocalizedReasoningLabel,
  getModelDisplayName,
  getModelVendorLabel,
  resolveDefaultReasoningLevel,
} from "./models/model-display.ts";
import { useReasoningLevelsStore } from "./models/picker/storage.ts";
import { ThinkingEffortPanelBody } from "./models/ThinkingEffortPanelBody.tsx";
import { AdaptivePanel } from "./ui/adaptive-panel.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

function isThinkingLevel(value: string): value is ThinkingLevel {
  return (
    value === "none" ||
    value === "off" ||
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

export interface ThinkingEffortPickerProps {
  /** Controlled thinking effort level (for launch / session config dialogs). */
  readonly value?: ThinkingLevel | string | null;
  /** Controlled target model (`null` resolves via Auto default tier). */
  readonly modelRef?: ModelRef | null;
  /** Controlled change handler. */
  readonly onChange?: (level: ThinkingLevel) => void;
  /** Optional handler to jump directly into switching models from the `{model} ›` badge. */
  readonly onOpenModelPicker?: () => void;
  /** Trigger visual style: "ghost" capsule (Composer) or bordered "select" (Forms). */
  readonly triggerVariant?: "ghost" | "select";
  /** Select trigger height variant (`sm` = 28px, `md` = 30px). */
  readonly size?: "sm" | "md";
  /** Disable interaction. */
  readonly disabled?: boolean;
  /** When true, exposes standard low/medium/high levels even before a concrete model is bound. */
  readonly allowFallbackLevels?: boolean;
  readonly side?: "top" | "bottom";
  readonly align?: "start" | "end";
}

/**
 * Tactile Thinking Effort capsule pill & compact floating slider card.
 * Renders only when the active (or Auto-resolved default) model exposes >= 2
 * adjustable `reasoningLevels`. In the `compact` layout the card becomes a
 * medium-detent bottom sheet instead of an anchored popover.
 */
export const ThinkingEffortPicker = memo(function ThinkingEffortPicker({
  value,
  modelRef,
  onChange,
  onOpenModelPicker,
  triggerVariant = "ghost",
  size = "md",
  disabled = false,
  allowFallbackLevels = false,
  side = "top",
  align = "start",
}: ThinkingEffortPickerProps = {}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [reasoningLevelsMap] = useReasoningLevelsStore();
  const suppressComposerFocusRef = useRef(false);
  const compactLayout = useLayoutMode() === "compact";
  const coarsePointer = useIsCoarsePointer();

  const isControlled = onChange !== undefined;

  const selectedModel = useSessionStore((s) => s.selectedModel);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const tiers = useSessionStore((s) => s.tiers);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId && !isDraftSessionId(s.activeSessionId)
      ? (s.sessionsById[s.activeSessionId] ??
        s.sessions.find((x) => x.id === s.activeSessionId))
      : undefined,
  );
  const pendingThinkingLevel = useSessionStore((s) => s.pendingThinkingLevel);
  const defaultThinkingLevel = useSessionStore((s) => s.defaultThinkingLevel);
  const setSessionThinkingLevel = useSessionStore((s) => s.setSessionThinkingLevel);

  const effectiveEntry = useMemo<EnrichedModelEntry | null>(() => {
    const targetRef = isControlled
      ? (modelRef ?? null)
      : (selectedModel ?? activeSession?.model ?? null);
    if (targetRef) {
      return (
        modelEntries.find(
          (m) =>
            m.id === targetRef.id && (!targetRef.provider || m.provider === targetRef.provider),
        ) ?? null
      );
    }
    const defaultTier = tiers.find((x) => x.tier === "default");
    if (defaultTier?.configured) {
      return modelEntries.find((m) => m.ref === defaultTier.configured) ?? null;
    }
    return null;
  }, [isControlled, modelRef, selectedModel, activeSession, modelEntries, tiers]);

  const levels = useMemo(() => {
    if (effectiveEntry) {
      return getEffectiveReasoningLevels(effectiveEntry);
    }
    if (allowFallbackLevels) {
      return ["low", "medium", "high"];
    }
    return [];
  }, [effectiveEntry, allowFallbackLevels]);

  // Only render an adjustable effort control when >= 2 distinct levels are available.
  if (levels.length < 2) {
    return null;
  }

  const modelDisplayName = effectiveEntry ? getModelDisplayName(effectiveEntry) : null;
  const modelVendor = effectiveEntry
    ? getModelVendorLabel(effectiveEntry, {
        providerLabel: effectiveEntry.providerLabel,
      })
    : null;
  const savedForModel = effectiveEntry ? reasoningLevelsMap[effectiveEntry.ref] : undefined;
  const rawCandidate = isControlled
    ? (value ?? savedForModel ?? defaultThinkingLevel)
    : activeSession?.thinkingSource === "session" && activeSession.thinkingLevel
      ? activeSession.thinkingLevel
      : (pendingThinkingLevel ??
        savedForModel ??
        activeSession?.thinkingLevel ??
        defaultThinkingLevel);

  const activeLevel = resolveDefaultReasoningLevel(levels, rawCandidate) ?? levels[0]!;

  const isPinnedForSession = isControlled
    ? value === activeLevel
    : activeSession
      ? activeSession.thinkingSource === "session" && activeSession.thinkingLevel === activeLevel
      : pendingThinkingLevel === activeLevel;

  const isElevated = activeLevel === "high" || activeLevel === "xhigh" || activeLevel === "max";
  const triggerShortLabel = getLocalizedReasoningLabel(activeLevel, t, triggerVariant === "ghost");

  const commitAtIndex = (index: number) => {
    const chosen = levels[index]?.trim().toLowerCase();
    if (!chosen || !isThinkingLevel(chosen)) {
      return;
    }
    if (chosen === activeLevel && isPinnedForSession) {
      return;
    }
    if (isControlled) {
      onChange?.(chosen);
      return;
    }
    if (effectiveEntry) {
      void setSessionThinkingLevel(chosen, effectiveEntry.ref);
    }
  };

  const triggerLabel = `${t("thinkingEffort.title")}: ${getLocalizedReasoningLabel(activeLevel, t, false)}`;
  const triggerClassName = cn(
    "group inline-flex shrink-0 cursor-pointer items-center gap-1.5 transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:pointer-events-none disabled:opacity-45",
    coarsePointer && "touch-target",
    triggerVariant === "select"
      ? cn(
          "min-w-[94px] justify-between border border-[var(--border)] bg-[var(--surface-raised)] font-medium text-[var(--fg)] shadow-[var(--shadow-control)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)] data-[state=open]:border-[var(--border-strong)]",
          size === "sm"
            ? "h-7 rounded-[6.5px] px-2 text-[12px]"
            : "h-[30px] rounded-[7.5px] px-2.5 text-[12.5px]",
        )
      : "h-7 rounded-full px-2 text-[12px] font-medium text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)] data-[state=open]:bg-[var(--hover)] data-[state=open]:text-[var(--fg)]",
  );
  const triggerContent = (
    <>
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <EffortMeterIcon
          level={activeLevel}
          className={cn(
            triggerVariant === "select" && isElevated
              ? "text-[var(--brand)]"
              : "text-[var(--fg-subtle)] group-hover:text-[var(--fg)]",
          )}
        />
        <span className="truncate">{triggerShortLabel}</span>
      </span>
      <ChevronDown
        className="size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] group-data-[state=open]:rotate-180"
        strokeWidth={1.5}
      />
    </>
  );

  const handleOpenModelPicker = onOpenModelPicker
    ? () => {
        suppressComposerFocusRef.current = true;
        setOpen(false);
        onOpenModelPicker();
      }
    : undefined;
  const panelBody = (
    <ThinkingEffortPanelBody
      levels={levels}
      activeLevel={activeLevel}
      modelDisplayName={modelDisplayName}
      modelVendor={modelVendor}
      onOpenModelPicker={handleOpenModelPicker}
      onCommitIndex={commitAtIndex}
      compactLayout={compactLayout}
    />
  );

  if (compactLayout) {
    // Compact: bottom sheet instead of an anchored card (no popover-in-popover,
    // thumb-reachable slider). Focus returns to the trigger, never to the composer,
    // so closing the sheet does not pop the soft keyboard.
    return (
      <>
        <button
          type="button"
          disabled={disabled}
          aria-label={triggerLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          data-state={open ? "open" : "closed"}
          data-testid="thinking-effort-trigger"
          data-effort-form="sheet"
          onClick={() => setOpen(true)}
          className={triggerClassName}
        >
          {triggerContent}
        </button>
        <AdaptivePanel
          open={open}
          onOpenChange={setOpen}
          ariaLabel={t("thinkingEffort.title")}
          title={t("thinkingEffort.title")}
          detent="medium"
          testId="thinking-effort-sheet"
        >
          <div className="px-5 pt-5 pb-4">{panelBody}</div>
        </AdaptivePanel>
      </>
    );
  }

  const triggerNode = (
    <PopoverTrigger
      type="button"
      disabled={disabled}
      aria-label={triggerLabel}
      data-testid="thinking-effort-trigger"
      data-effort-form="popover"
      className={triggerClassName}
    >
      {triggerContent}
    </PopoverTrigger>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {triggerVariant === "ghost" && !open ? (
        <Tooltip content={triggerLabel} side="top">
          {triggerNode}
        </Tooltip>
      ) : (
        triggerNode
      )}

      <PopoverContent
        side={side}
        align={align}
        sideOffset={8}
        className="w-[240px] rounded-[14px] px-3.5 pt-3 pb-2.5"
        onOpenAutoFocus={(e) => {
          // Coarse pointer: keep focus off the slider so no focus ring / keyboard flashes.
          if (coarsePointer) {
            return;
          }
          const slider = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(
            '[role="slider"]',
          );
          if (slider) {
            e.preventDefault();
            slider.focus();
          }
        }}
        onCloseAutoFocus={(e) => {
          if (suppressComposerFocusRef.current) {
            suppressComposerFocusRef.current = false;
            return;
          }
          if (!isControlled) {
            e.preventDefault();
            requestComposerFocus();
          }
        }}
      >
        {panelBody}
      </PopoverContent>
    </Popover>
  );
});
