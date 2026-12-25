import type { CodeFontPresetId, UiFontPresetId } from "@mira/ui-api";

export type { CodeFontPresetId, UiFontPresetId };

export const DEFAULT_UI_FONT: UiFontPresetId = "system";
export const DEFAULT_CODE_FONT: CodeFontPresetId = "system";

export const DEFAULT_UI_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif';

export const DEFAULT_CODE_FONT_STACK =
  '"SF Mono", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export interface DesktopFontPreset<TId extends string = string> {
  readonly id: TId;
  readonly labelKey: string;
  readonly descKey: string;
  readonly stack: string;
}

export const DESKTOP_UI_FONT_PRESETS: readonly DesktopFontPreset<UiFontPresetId>[] =
  [
    {
      id: "system",
      labelKey: "settings.general.fonts.ui.system.label",
      descKey: "settings.general.fonts.ui.system.desc",
      stack: DEFAULT_UI_FONT_STACK,
    },
    {
      id: "pingfang",
      labelKey: "settings.general.fonts.ui.pingfang.label",
      descKey: "settings.general.fonts.ui.pingfang.desc",
      stack:
        '"PingFang SC", "Hiragino Sans GB", -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif',
    },
    {
      id: "inter",
      labelKey: "settings.general.fonts.ui.inter.label",
      descKey: "settings.general.fonts.ui.inter.desc",
      stack:
        '"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif',
    },
    {
      id: "rounded",
      labelKey: "settings.general.fonts.ui.rounded.label",
      descKey: "settings.general.fonts.ui.rounded.desc",
      stack:
        'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", "PingFang SC", -apple-system, sans-serif',
    },
    {
      id: "serif",
      labelKey: "settings.general.fonts.ui.serif.label",
      descKey: "settings.general.fonts.ui.serif.desc",
      stack:
        '"New York", "Songti SC", "Noto Serif SC", Georgia, "Times New Roman", serif',
    },
    {
      id: "mono",
      labelKey: "settings.general.fonts.ui.mono.label",
      descKey: "settings.general.fonts.ui.mono.desc",
      stack: "var(--font-mono)",
    },
  ];

export const DESKTOP_CODE_FONT_PRESETS: readonly DesktopFontPreset<CodeFontPresetId>[] =
  [
    {
      id: "system",
      labelKey: "settings.general.fonts.code.system.label",
      descKey: "settings.general.fonts.code.system.desc",
      stack: DEFAULT_CODE_FONT_STACK,
    },
    {
      id: "follow",
      labelKey: "settings.general.fonts.code.follow.label",
      descKey: "settings.general.fonts.code.follow.desc",
      stack: "var(--font-sans)",
    },
    {
      id: "jetbrains-mono",
      labelKey: "settings.general.fonts.code.jetbrainsMono.label",
      descKey: "settings.general.fonts.code.jetbrainsMono.desc",
      stack:
        '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    },
    {
      id: "fira-code",
      labelKey: "settings.general.fonts.code.firaCode.label",
      descKey: "settings.general.fonts.code.firaCode.desc",
      stack:
        '"Fira Code", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    },
    {
      id: "cascadia-code",
      labelKey: "settings.general.fonts.code.cascadiaCode.label",
      descKey: "settings.general.fonts.code.cascadiaCode.desc",
      stack:
        '"Cascadia Code", "Cascadia Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    },
    {
      id: "menlo",
      labelKey: "settings.general.fonts.code.menlo.label",
      descKey: "settings.general.fonts.code.menlo.desc",
      stack:
        'Menlo, Monaco, "SF Mono", ui-monospace, SFMono-Regular, Consolas, monospace',
    },
  ];

const GENERIC_CSS_FONT_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "-apple-system",
  "blinkmacsystemfont",
]);

const UNSAFE_FONT_CHARS_RE = /[;{}\r\n\0<>]/g;
const MAX_FONT_PREF_LEN = 200;

export function sanitizeFontPreference(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw.replace(UNSAFE_FONT_CHARS_RE, "").trim();
  if (!cleaned || cleaned.length > MAX_FONT_PREF_LEN) {
    return undefined;
  }
  return cleaned;
}

export function isUiFontPresetId(value: unknown): value is UiFontPresetId {
  return (
    typeof value === "string" &&
    DESKTOP_UI_FONT_PRESETS.some((p) => p.id === value)
  );
}

export function isCodeFontPresetId(value: unknown): value is CodeFontPresetId {
  return (
    typeof value === "string" &&
    DESKTOP_CODE_FONT_PRESETS.some((p) => p.id === value)
  );
}

export function normalizeUiFontValue(raw: unknown): string {
  const cleaned = sanitizeFontPreference(raw);
  if (!cleaned) {
    return DEFAULT_UI_FONT;
  }
  const lower = cleaned.toLowerCase();
  if (isUiFontPresetId(lower)) {
    return lower;
  }
  return cleaned;
}

export function normalizeCodeFontValue(raw: unknown): string {
  const cleaned = sanitizeFontPreference(raw);
  if (!cleaned) {
    return DEFAULT_CODE_FONT;
  }
  const lower = cleaned.toLowerCase();
  if (isCodeFontPresetId(lower)) {
    return lower;
  }
  return cleaned;
}

function formatCustomFontList(raw: string): string {
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const unquoted = part.replace(/^["']+|["']+$/g, "").trim();
      if (!unquoted) {
        return "";
      }
      if (GENERIC_CSS_FONT_FAMILIES.has(unquoted.toLowerCase())) {
        return unquoted;
      }
      const escaped = unquoted.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      return `"${escaped}"`;
    })
    .filter(Boolean);
  return parts.join(", ");
}

export function resolveUiFontStack(pref: string): string {
  const normalized = normalizeUiFontValue(pref);
  const preset = DESKTOP_UI_FONT_PRESETS.find((p) => p.id === normalized);
  if (preset) {
    return preset.stack;
  }
  const custom = formatCustomFontList(normalized);
  return custom ? `${custom}, ${DEFAULT_UI_FONT_STACK}` : DEFAULT_UI_FONT_STACK;
}

export function resolveCodeFontStack(pref: string): string {
  const normalized = normalizeCodeFontValue(pref);
  const preset = DESKTOP_CODE_FONT_PRESETS.find((p) => p.id === normalized);
  if (preset) {
    return preset.stack;
  }
  const custom = formatCustomFontList(normalized);
  return custom
    ? `${custom}, ${DEFAULT_CODE_FONT_STACK}`
    : DEFAULT_CODE_FONT_STACK;
}
