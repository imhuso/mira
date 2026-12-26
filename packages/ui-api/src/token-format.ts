export interface FormatTokenCountOptions {
  readonly locale?: string;
}

/**
 * Default (and `zh*`) uses Chinese magnitude units (万 / 亿), matching magpie's display:
 * e.g. 8532 → "8532", 12345 → "1.2万", 360000 → "36万", 836000000 → "8.36亿".
 * English locales (`"en"` / `"en-US"`) output international units (K / M / B):
 * e.g. 128000 → "128K", 1048576 → "1.05M".
 */
export function formatTokenCount(
  count: number,
  localeOrOptions?: string | FormatTokenCountOptions,
): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  const rawLocale =
    typeof localeOrOptions === "string"
      ? localeOrOptions
      : localeOrOptions?.locale;
  if (rawLocale?.trim().toLowerCase().startsWith("en")) {
    if (count >= 1e9) return `${Number((count / 1e9).toFixed(2))}B`;
    if (count >= 1e6) return `${Number((count / 1e6).toFixed(2))}M`;
    if (count >= 1e3) {
      const k = count / 1e3;
      return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
    }
    return String(Math.round(count));
  }
  if (count >= 1e8) return `${Number((count / 1e8).toFixed(2))}亿`;
  if (count >= 1e4) {
    const wan = count / 1e4;
    return `${wan >= 100 ? Math.round(wan) : Number(wan.toFixed(1))}万`;
  }
  return String(Math.round(count));
}
