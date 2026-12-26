import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  DESKTOP_CODE_FONT_PRESETS,
  DESKTOP_UI_FONT_PRESETS,
  normalizeCodeFontValue,
  normalizeUiFontValue,
} from "../../lib/fonts.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { FontList } from "./FontList.tsx";

/** Interface font follows the code font. */
const UI_FOLLOWS_CODE = "mono";
/** Code font follows the interface font. */
const CODE_FOLLOWS_UI = "follow";

type FontTarget = "ui" | "code";

export interface FontSettingsProps {
  readonly fontFamily: string;
  readonly codeFontFamily: string;
  readonly onChange: (patch: {
    fontFamily?: string;
    codeFontFamily?: string;
  }) => void;
}

/**
 * One "Font" settings row, same shape as the color-theme row: a compact
 * trigger summarising both fonts, and one popover where an Interface / Code
 * switch selects which font the searchable list edits. Each side can follow
 * the other via the list's first entry; at most one side may follow.
 */
export function FontSettings({
  fontFamily,
  codeFontFamily,
  onChange,
}: FontSettingsProps) {
  const { t } = useTranslation();
  const [target, setTarget] = useState<FontTarget>("ui");
  const ui = normalizeUiFontValue(fontFamily);
  const code = normalizeCodeFontValue(codeFontFamily);

  const label = (kind: FontTarget, value: string): string => {
    if (kind === "ui" && value === UI_FOLLOWS_CODE) {
      return t("settings.general.uiFollowsCode");
    }
    if (kind === "code" && value === CODE_FOLLOWS_UI) {
      return t("settings.general.codeFollowsUi");
    }
    const presets =
      kind === "ui" ? DESKTOP_UI_FONT_PRESETS : DESKTOP_CODE_FONT_PRESETS;
    const preset = presets.find((p) => p.id === value);
    return preset ? t(preset.labelKey) : value;
  };

  return (
    <div
      data-setting-id="general.font"
      className="flex items-center justify-between gap-4 px-4 py-3"
    >
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-[var(--fg)]">
          {t("settings.general.fontLabel")}
        </div>
        <div className="mt-0.5 truncate text-[11.5px] text-[var(--fg-subtle)]">
          {t("settings.general.fontSummary", {
            ui: label("ui", ui),
            code: label("code", code),
          })}
        </div>
      </div>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t("settings.general.fontLabel")}
            className="group inline-flex h-[30px] w-[148px] shrink-0 cursor-pointer items-center justify-between gap-2 rounded-[8px] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 text-[12.5px] text-[var(--fg)] shadow-[var(--shadow-control)] transition-[border-color,background-color,box-shadow] duration-[120ms] hover:border-[var(--border-strong)] hover:bg-[var(--hover)] focus-visible:border-[var(--border-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className="inline-flex h-[18px] w-[22px] shrink-0 items-center justify-center rounded-[4px] bg-[var(--surface)] font-sans text-[10.5px] font-medium leading-none text-[var(--fg-muted)]"
              >
                Aa
              </span>
              <span className="truncate font-sans font-medium">
                {label("ui", ui)}
              </span>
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
          className="flex h-[400px] w-[320px] max-w-[calc(100vw-24px)] flex-col p-0"
        >
          <div className="px-2.5 pt-2.5 pb-1">
            <SegmentedControl<FontTarget>
              fullWidth
              size="sm"
              ariaLabel={t("settings.general.fontLabel")}
              value={target}
              onValueChange={setTarget}
              options={[
                { value: "ui", label: t("settings.general.uiFontLabel") },
                { value: "code", label: t("settings.general.codeFontLabel") },
              ]}
            />
          </div>
          {target === "ui" ? (
            <FontList
              key="ui"
              kind="ui"
              value={ui}
              ariaLabel={t("settings.general.uiFontLabel")}
              follow={{
                value: UI_FOLLOWS_CODE,
                label: t("settings.general.uiFollowsCode"),
                disabled: code === CODE_FOLLOWS_UI,
              }}
              onChange={(next) => onChange({ fontFamily: next })}
            />
          ) : (
            <FontList
              key="code"
              kind="code"
              value={code}
              ariaLabel={t("settings.general.codeFontLabel")}
              follow={{
                value: CODE_FOLLOWS_UI,
                label: t("settings.general.codeFollowsUi"),
                disabled: ui === UI_FOLLOWS_CODE,
              }}
              onChange={(next) => onChange({ codeFontFamily: next })}
            />
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
