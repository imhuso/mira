import type { ColorThemeId, SkinText } from "@mira/ui-api";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { skinSwatch } from "../../lib/skins.ts";
import { DESKTOP_THEME_PRESETS, type ThemeSwatchPalette } from "../../lib/themes.ts";
import { useSkinStore } from "../../store/skin-store.ts";

export interface ThemeChoice {
  readonly id: ColorThemeId;
  readonly label: string;
  readonly description: string;
  readonly light: ThemeSwatchPalette;
  readonly dark: ThemeSwatchPalette;
}

/** Built-in themes followed by the available skins. */
export function useThemeChoices(): readonly ThemeChoice[] {
  const { t, i18n } = useTranslation();
  const skins = useSkinStore((s) => s.skins);
  const language = i18n.language;
  return useMemo(() => {
    const text = (value: SkinText | undefined): string =>
      typeof value === "object"
        ? (value[language.split("-")[0] as "en" | "zh"] ?? value.en ?? value.zh ?? "")
        : (value ?? "");
    return [
      ...DESKTOP_THEME_PRESETS.map(({ id, labelKey, descKey, light, dark }) => ({
        id,
        label: t(labelKey),
        description: t(descKey),
        light,
        dark,
      })),
      ...skins.map((skin) => ({
        id: skin.id,
        label: text(skin.name),
        description: text(skin.description),
        light: skinSwatch(skin, "light"),
        dark: skinSwatch(skin, "dark"),
      })),
    ];
  }, [skins, language, t]);
}
