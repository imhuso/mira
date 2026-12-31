import {
  isSkinId,
  SKIN_COLOR_TOKENS,
  type ColorThemeId,
  type SkinColors,
  type SkinManifest,
} from "@mira/ui-api";
import { DEFAULT_COLOR_THEME, DESKTOP_THEME_PRESETS, type ThemeSwatchPalette } from "./themes.ts";

/** Colors of the selected skin, kept for the first paint. Also read by `public/theme-init.js`. */
const SKIN_CACHE_KEY = "mira.skin";

type SkinPalette = Pick<SkinManifest, "id" | "extends" | "colors">;

let active: SkinPalette | null = readCache();

function readCache(): SkinPalette | null {
  try {
    const cached = JSON.parse(localStorage.getItem(SKIN_CACHE_KEY) ?? "null") as SkinPalette | null;
    return isSkinId(cached?.id) ? cached : null;
  } catch {
    return null;
  }
}

/** Remembers the selected skin's colors, or forgets them when it is gone. */
export function setActiveSkinPalette(skin: SkinManifest | undefined): void {
  active = skin ? { id: skin.id, extends: skin.extends, colors: skin.colors } : null;
  try {
    if (active) localStorage.setItem(SKIN_CACHE_KEY, JSON.stringify(active));
    else localStorage.removeItem(SKIN_CACHE_KEY);
  } catch {
    // Without storage only the first paint is affected.
  }
}

/** Sets the base theme and lays the skin's colors over it. */
export function applyColorTheme(
  root: HTMLElement,
  colorTheme: ColorThemeId,
  mode: "light" | "dark",
): void {
  const skin = active?.id === colorTheme ? active : null;
  const colors: SkinColors = skin?.colors?.[mode] ?? {};
  for (const token of SKIN_COLOR_TOKENS) {
    const color = colors[token];
    if (color) root.style.setProperty(`--${token}`, color);
    else root.style.removeProperty(`--${token}`);
  }
  if (skin) root.dataset.skin = skin.id;
  else delete root.dataset.skin;
  root.dataset.theme = skin?.extends ?? (isSkinId(colorTheme) ? DEFAULT_COLOR_THEME : colorTheme);
}

/** Preview colors of a skin: its base theme with the skin's own colors on top. */
export function skinSwatch(skin: SkinManifest, mode: "light" | "dark"): ThemeSwatchPalette {
  const base = (DESKTOP_THEME_PRESETS.find((p) => p.id === skin.extends) ??
    DESKTOP_THEME_PRESETS[0]!)[mode];
  const colors: SkinColors = skin.colors?.[mode] ?? {};
  return {
    bg: colors.bg ?? base.bg,
    sidebar: colors["bg-sidebar"] ?? base.sidebar,
    surface: colors["surface-raised"] ?? base.surface,
    bubble: colors["user-bubble"] ?? base.bubble,
    fg: colors.fg ?? base.fg,
    muted: colors["fg-muted"] ?? base.muted,
    accent: colors.brand ?? base.accent,
    sendBg: colors["send-bg"] ?? base.sendBg,
  };
}
