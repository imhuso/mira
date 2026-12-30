import type { LocalizedText } from "@mira/tool-api";

/**
 * Resolves a `LocalizedText` value against the active UI locale (`"zh-CN"`, `"en"`, etc.).
 */
export function resolveLocalizedText(
  text: LocalizedText | undefined,
  locale: string,
): string | undefined {
  if (text === undefined || text === null) return undefined;
  if (typeof text === "string") {
    const trimmed = text.trim();
    return trimmed || undefined;
  }
  const normLocale = locale.trim() || "en";
  if (typeof text[normLocale] === "string" && text[normLocale]!.trim()) {
    return text[normLocale]!.trim();
  }
  const lowerLocale = normLocale.toLowerCase();
  const baseLang = lowerLocale.split(/[-_]/)[0] ?? lowerLocale;

  for (const [k, v] of Object.entries(text)) {
    if (typeof v !== "string" || !v.trim()) continue;
    const kl = k.toLowerCase();
    if (kl === lowerLocale || kl === baseLang || kl.startsWith(`${baseLang}-`)) {
      return v.trim();
    }
  }
  if (typeof text.en === "string" && text.en.trim()) {
    return text.en.trim();
  }
  for (const v of Object.values(text)) {
    if (typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}
