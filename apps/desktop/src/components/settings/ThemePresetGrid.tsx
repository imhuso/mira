import { Check, ChevronDown, ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import {
  type ColorThemeId,
  type ThemeMode,
} from "../../lib/themes.ts";
import { useThemeChoices, type ThemeChoice } from "../skin/use-theme-choices.ts";
import { resolveEffectiveTheme } from "../../store/settings-store.ts";
import { useSkinStore } from "../../store/skin-store.ts";
import { Button } from "../ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";

export interface ThemePresetGridProps {
  readonly value: ColorThemeId;
  readonly mode: ThemeMode;
  readonly onChange: (next: ColorThemeId) => void;
}

function MiniThemeChip({
  preset,
  effectiveMode,
}: {
  readonly preset: ThemeChoice;
  readonly effectiveMode: "light" | "dark";
}) {
  const sw = effectiveMode === "light" ? preset.light : preset.dark;

  return (
    <span
      aria-hidden="true"
      style={{
        backgroundColor: sw.bg,
        borderColor: "var(--border-strong)",
      }}
      className="relative inline-flex h-[15px] w-[22px] shrink-0 overflow-hidden rounded-[4px] border"
    >
      <span
        style={{ backgroundColor: sw.sidebar }}
        className="h-full w-[32%] shrink-0"
      />
      <span className="relative flex flex-1 items-end justify-end p-[2px]">
        <span
          style={{ backgroundColor: sw.sendBg }}
          className="size-[5px] rounded-full"
        />
      </span>
    </span>
  );
}

function MiniWindowPreview({
  preset,
  effectiveMode,
}: {
  readonly preset: ThemeChoice;
  readonly effectiveMode: "light" | "dark";
}) {
  const sw = effectiveMode === "light" ? preset.light : preset.dark;
  const secondarySw = effectiveMode === "light" ? preset.dark : preset.light;

  return (
    <div
      aria-hidden="true"
      style={{
        backgroundColor: sw.bg,
        borderColor: "var(--border)",
      }}
      className="relative flex h-[44px] w-full overflow-hidden rounded-[7px] border"
    >
      {/* Mini sidebar */}
      <div
        style={{ backgroundColor: sw.sidebar }}
        className="flex w-[26%] flex-col gap-1 p-1.5"
      >
        <div
          style={{ backgroundColor: sw.accent, opacity: 0.85 }}
          className="h-1 w-3/4 rounded-full"
        />
        <div
          style={{ backgroundColor: sw.muted, opacity: 0.35 }}
          className="h-1 w-1/2 rounded-full"
        />
      </div>

      {/* Mini canvas + user bubble + composer card */}
      <div className="flex flex-1 flex-col justify-between p-1.5">
        <div className="space-y-1">
          <div className="flex justify-end">
            <span
              style={{ backgroundColor: sw.bubble }}
              className="h-1.5 w-7/12 rounded-[3px]"
            />
          </div>
          <div
            style={{ backgroundColor: sw.fg, opacity: 0.65 }}
            className="h-1 w-5/12 rounded-full"
          />
        </div>

        <div
          style={{
            backgroundColor: sw.surface,
            borderColor: "var(--border)",
          }}
          className="flex h-3.5 items-center justify-between rounded-[4px] border px-1"
        >
          <span
            style={{ backgroundColor: sw.muted, opacity: 0.4 }}
            className="h-0.5 w-5 rounded-full"
          />
          <span
            style={{ backgroundColor: sw.sendBg }}
            className="size-1.5 rounded-full"
          />
        </div>
      </div>

      {/* Subtle corner dual-mode indicator */}
      <span
        style={{
          backgroundColor: secondarySw.bg,
          borderColor: "var(--border)",
        }}
        className="pointer-events-none absolute top-1 right-1 size-2 rounded-full border"
      />
    </div>
  );
}

export function ThemePresetGrid({
  value,
  mode,
  onChange,
}: ThemePresetGridProps) {
  const { t } = useTranslation();
  const choices = useThemeChoices();
  const effectiveMode = resolveEffectiveTheme(mode);

  return (
    <div
      role="radiogroup"
      aria-label={t("settings.general.colorThemeLabel")}
      className="grid max-h-[min(420px,60vh)] grid-cols-3 gap-2 overflow-y-auto"
    >
      {choices.map((preset) => {
        const active = preset.id === value;
        return (
          <button
            key={preset.id}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(preset.id)}
            className={cn(
              "group relative flex cursor-pointer flex-col gap-1.5 rounded-[9px] border p-1.5 text-left transition-[border-color,background-color,box-shadow] duration-[120ms]",
              active
                ? "border-[var(--brand)] bg-[var(--selected)] shadow-[0_0_0_1px_color-mix(in_srgb,var(--brand)_28%,transparent)]"
                : "border-[var(--border)] bg-[var(--surface-raised)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)]",
            )}
          >
            <MiniWindowPreview preset={preset} effectiveMode={effectiveMode} />
            <div className="flex min-w-0 items-center justify-between gap-1 px-0.5">
              <div className="min-w-0">
                <div className="truncate text-[12px] font-medium leading-4 text-[var(--fg)]">
                  {preset.label}
                </div>
                <div className="truncate text-[10.5px] leading-3.5 text-[var(--fg-subtle)]">
                  {preset.description}
                </div>
              </div>
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-3.5 shrink-0 items-center justify-center rounded-full transition-opacity duration-[120ms]",
                  active
                    ? "bg-[var(--brand)] text-[var(--brand-fg)] opacity-100"
                    : "opacity-0",
                )}
              >
                <Check className="size-2.5" strokeWidth={2.5} />
              </span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Compact settings-row trigger + floating theme preview popover.
 * Keeps Settings → General concise while preserving instant visual preview
 * across the built-in color themes and available skins.
 */
export function ThemePresetPicker({
  value,
  mode,
  onChange,
}: ThemePresetGridProps) {
  const { t } = useTranslation();
  const choices = useThemeChoices();
  const effectiveMode = resolveEffectiveTheme(mode);
  const skinsLoaded = useSkinStore((s) => s.loaded);
  const selected = choices.find((p) => p.id === value);
  // A selected skin that is gone shows the default colors; say so instead of naming them.
  const activePreset = selected ?? choices[0]!;
  const label =
    !selected && skinsLoaded ? t("settings.general.colorThemeUnavailable") : activePreset.label;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("settings.general.colorThemeLabel")}
          className="group inline-flex h-[30px] w-[148px] shrink-0 cursor-pointer items-center justify-between gap-2 rounded-[8px] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 text-[12.5px] text-[var(--fg)] shadow-[var(--shadow-control)] transition-[border-color,background-color,box-shadow] duration-[120ms] hover:border-[var(--border-strong)] hover:bg-[var(--hover)] focus-visible:border-[var(--border-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
        >
          <span className="flex min-w-0 items-center gap-2">
            <MiniThemeChip
              preset={activePreset}
              effectiveMode={effectiveMode}
            />
            <span className="truncate font-medium">{label}</span>
          </span>
          <ChevronDown
            className="size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[120ms] group-data-[state=open]:rotate-180"
            strokeWidth={1.5}
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-[384px] max-w-[calc(100vw-24px)] p-2.5"
      >
        <ThemePresetGrid value={value} mode={mode} onChange={onChange} />
        <div className="mt-2 flex justify-end border-t border-[var(--border)] pt-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void openExternalUrl(t("settings.general.skinGuideUrl"))}
          >
            {t("settings.general.makeSkin")}
            <ExternalLink className="size-3.5" strokeWidth={1.5} />
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
