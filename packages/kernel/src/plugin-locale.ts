import type { PluginLocale, PluginLocales } from "./types.ts";

/** Exact tag first, then another tag of the same language (`zh` for `zh-CN` and the reverse). */
function findLocale(locales: PluginLocales, language: string): PluginLocale | undefined {
  if (locales[language]) return locales[language];
  const base = language.toLowerCase().split("-")[0];
  const tag = Object.keys(locales).find((key) => key.toLowerCase().split("-")[0] === base);
  return tag === undefined ? undefined : locales[tag];
}

export function translatePluginMessage(
  locales: PluginLocales | undefined,
  language: string,
  key: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  const template =
    (locales && (findLocale(locales, language) ?? locales.en)?.messages?.[key]) ??
    locales?.en?.messages?.[key] ??
    key;
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}
