import type { ColorThemeId, ThemeMode } from "@mira/ui-api";

export type { ColorThemeId, ThemeMode };

export interface ThemeSwatchPalette {
  readonly bg: string;
  readonly sidebar: string;
  readonly surface: string;
  readonly bubble: string;
  readonly fg: string;
  readonly muted: string;
  readonly accent: string;
  readonly sendBg: string;
}

export interface DesktopThemePreset {
  readonly id: ColorThemeId;
  readonly labelKey: string;
  readonly descKey: string;
  readonly light: ThemeSwatchPalette;
  readonly dark: ThemeSwatchPalette;
}

export const DEFAULT_COLOR_THEME: ColorThemeId = "graphite";
export const DEFAULT_THEME_MODE: ThemeMode = "system";

export const COLOR_THEME_IDS: readonly ColorThemeId[] = [
  "graphite",
  "mint",
  "sage",
  "paper",
  "amber",
  "nord",
  "tokyo",
  "catppuccin",
  "sakura",
];

export function isColorThemeId(value: unknown): value is ColorThemeId {
  return (
    value === "graphite" ||
    value === "mint" ||
    value === "sage" ||
    value === "paper" ||
    value === "amber" ||
    value === "nord" ||
    value === "tokyo" ||
    value === "catppuccin" ||
    value === "sakura"
  );
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === "system" || value === "dark" || value === "light";
}

export const DESKTOP_THEME_PRESETS: readonly DesktopThemePreset[] = [
  {
    id: "graphite",
    labelKey: "settings.general.themes.graphite.label",
    descKey: "settings.general.themes.graphite.desc",
    light: {
      bg: "#fcfcfd",
      sidebar: "#f3f4f6",
      surface: "#ffffff",
      bubble: "#edeef2",
      fg: "#18181b",
      muted: "#71717a",
      accent: "#3b63d4",
      sendBg: "#18181b",
    },
    dark: {
      bg: "#141416",
      sidebar: "#0f0f11",
      surface: "#212126",
      bubble: "#24242b",
      fg: "#ededf0",
      muted: "#8e8e99",
      accent: "#6b93f6",
      sendBg: "#ededf0",
    },
  },
  {
    id: "mint",
    labelKey: "settings.general.themes.mint.label",
    descKey: "settings.general.themes.mint.desc",
    light: {
      bg: "#f2f9f5",
      sidebar: "#e6f3eb",
      surface: "#fcfefd",
      bubble: "#ddf0e5",
      fg: "#132a1e",
      muted: "#537865",
      accent: "#248556",
      sendBg: "#288b5b",
    },
    dark: {
      bg: "#111d16",
      sidebar: "#0c1510",
      surface: "#1f3428",
      bubble: "#223b2d",
      fg: "#e2f4e9",
      muted: "#7fa68f",
      accent: "#5fd196",
      sendBg: "#369e6a",
    },
  },
  {
    id: "sage",
    labelKey: "settings.general.themes.sage.label",
    descKey: "settings.general.themes.sage.desc",
    light: {
      bg: "#f5f9f0",
      sidebar: "#ebf2e2",
      surface: "#fdfefb",
      bubble: "#e3eed8",
      fg: "#1d2816",
      muted: "#627356",
      accent: "#4b7d38",
      sendBg: "#50843c",
    },
    dark: {
      bg: "#161c13",
      sidebar: "#10150e",
      surface: "#263121",
      bubble: "#2a3724",
      fg: "#e8f0e2",
      muted: "#8aa07e",
      accent: "#8cc973",
      sendBg: "#5e9947",
    },
  },
  {
    id: "paper",
    labelKey: "settings.general.themes.paper.label",
    descKey: "settings.general.themes.paper.desc",
    light: {
      bg: "#faf6ee",
      sidebar: "#f2ecdf",
      surface: "#fffdf9",
      bubble: "#efe7d8",
      fg: "#261e16",
      muted: "#7a6a58",
      accent: "#c0562f",
      sendBg: "#c45b34",
    },
    dark: {
      bg: "#1e1914",
      sidebar: "#16120e",
      surface: "#302820",
      bubble: "#352c23",
      fg: "#f0e9df",
      muted: "#9c9081",
      accent: "#e5855c",
      sendBg: "#cc6b43",
    },
  },
  {
    id: "amber",
    labelKey: "settings.general.themes.amber.label",
    descKey: "settings.general.themes.amber.desc",
    light: {
      bg: "#fcf7eb",
      sidebar: "#f5ecd8",
      surface: "#fffefa",
      bubble: "#f3e8cf",
      fg: "#292010",
      muted: "#7d6b4c",
      accent: "#b36f14",
      sendBg: "#b87418",
    },
    dark: {
      bg: "#1f1a11",
      sidebar: "#17130c",
      surface: "#332b1d",
      bubble: "#382f20",
      fg: "#f3ead8",
      muted: "#9e8f73",
      accent: "#ebb04d",
      sendBg: "#c28524",
    },
  },
  {
    id: "nord",
    labelKey: "settings.general.themes.nord.label",
    descKey: "settings.general.themes.nord.desc",
    light: {
      bg: "#f2f7fb",
      sidebar: "#e5eff6",
      surface: "#fbfdff",
      bubble: "#dfebf4",
      fg: "#1b2a36",
      muted: "#587287",
      accent: "#267094",
      sendBg: "#2b779c",
    },
    dark: {
      bg: "#1b242e",
      sidebar: "#141b23",
      surface: "#2c3a4a",
      bubble: "#304052",
      fg: "#e6f0f7",
      muted: "#89a1b5",
      accent: "#7ec7e0",
      sendBg: "#4085a6",
    },
  },
  {
    id: "tokyo",
    labelKey: "settings.general.themes.tokyo.label",
    descKey: "settings.general.themes.tokyo.desc",
    light: {
      bg: "#f3f5fc",
      sidebar: "#e7eaf8",
      surface: "#fcfdff",
      bubble: "#e1e6f7",
      fg: "#1a2038",
      muted: "#5e6791",
      accent: "#3b5bdb",
      sendBg: "#3f5fe0",
    },
    dark: {
      bg: "#161826",
      sidebar: "#10121d",
      surface: "#262a42",
      bubble: "#2b304b",
      fg: "#d2daf8",
      muted: "#828eb8",
      accent: "#7aa2f7",
      sendBg: "#5273e6",
    },
  },
  {
    id: "catppuccin",
    labelKey: "settings.general.themes.catppuccin.label",
    descKey: "settings.general.themes.catppuccin.desc",
    light: {
      bg: "#f7f4fc",
      sidebar: "#eee7f8",
      surface: "#fdfcff",
      bubble: "#e9e0f6",
      fg: "#261c38",
      muted: "#6f5f8c",
      accent: "#7649d4",
      sendBg: "#7b4fd9",
    },
    dark: {
      bg: "#1d182b",
      sidebar: "#151120",
      surface: "#2f2745",
      bubble: "#352c4e",
      fg: "#e6def7",
      muted: "#958ab3",
      accent: "#c2a6ff",
      sendBg: "#8a64e0",
    },
  },
  {
    id: "sakura",
    labelKey: "settings.general.themes.sakura.label",
    descKey: "settings.general.themes.sakura.desc",
    light: {
      bg: "#fcf4f6",
      sidebar: "#f7e8ed",
      surface: "#fffcfd",
      bubble: "#f5e3e9",
      fg: "#2d171e",
      muted: "#805c68",
      accent: "#bf496b",
      sendBg: "#c44e70",
    },
    dark: {
      bg: "#22161a",
      sidebar: "#191013",
      surface: "#38252c",
      bubble: "#3f2a32",
      fg: "#f5e3e9",
      muted: "#a3838e",
      accent: "#ef8ca9",
      sendBg: "#c75b7b",
    },
  },
];
