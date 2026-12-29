import { execFileSync } from "node:child_process";
import enCatalog from "../locales/en.json";
import zhCnCatalog from "../locales/zh-CN.json";
import { DEFAULT_LANGUAGE, isValidLanguagePreference } from "../mira-config.ts";

export type CoreLocale = "en" | "zh-CN";

type NestedStringRecord = {
  readonly [key: string]: string | NestedStringRecord;
};

type DotPaths<T, Prefix extends string = "", Depth extends readonly unknown[] = []> =
  Depth["length"] extends 6
    ? never
    : T extends string
      ? Prefix
      : T extends Record<string, unknown>
        ? {
            [K in keyof T & string]: DotPaths<
              T[K],
              Prefix extends "" ? K : `${Prefix}.${K}`,
              [...Depth, 1]
            >;
          }[keyof T & string]
        : never;

export type CoreTranslationKey = DotPaths<typeof enCatalog>;
export type CoreTranslationParams = Readonly<Record<string, string | number>>;
export type CoreTranslator = (
  key: CoreTranslationKey,
  params?: CoreTranslationParams,
) => string;

let macPrimaryLanguage: string | undefined;

function readMacPrimaryLanguage(): string {
  if (macPrimaryLanguage === undefined) {
    try {
      const out = execFileSync("defaults", ["read", "-g", "AppleLanguages"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      });
      macPrimaryLanguage = /[A-Za-z][\w-]*/.exec(out)?.[0] ?? "";
    } catch {
      macPrimaryLanguage = "";
    }
  }
  return macPrimaryLanguage;
}

function systemLanguage(): string {
  for (const value of [process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG]) {
    if (value && !/^(c|posix)(\.|$)/i.test(value)) return value;
  }
  return process.platform === "darwin" ? readMacPrimaryLanguage() : "";
}

/**
 * Resolve a configured language preference (`"system" | "en" | "zh-CN"`) or
 * concrete locale string to a supported `CoreLocale`.
 * Only an explicit `"system"` follows the OS locale; an unset or invalid value
 * uses `DEFAULT_LANGUAGE`.
 */
export function resolveCoreLocale(language: unknown): CoreLocale {
  if (language === "zh" || language === "zh-CN") return "zh-CN";
  if (language === "en") return "en";
  const pref = isValidLanguagePreference(language) ? language : DEFAULT_LANGUAGE;
  if (pref !== "system") return pref;
  return systemLanguage().toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function flattenCatalog(
  obj: NestedStringRecord,
  prefix = "",
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out[fullKey] = value;
    } else {
      flattenCatalog(value, fullKey, out);
    }
  }
  return out;
}

const CATALOGS: Record<CoreLocale, Readonly<Record<string, string>>> = {
  en: flattenCatalog(enCatalog as NestedStringRecord),
  "zh-CN": flattenCatalog(zhCnCatalog as NestedStringRecord),
};

function interpolate(template: string, params?: CoreTranslationParams): string {
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/** Translate a Core UI key for a resolved locale or language preference. */
export function tCore(
  language: unknown,
  key: CoreTranslationKey,
  params?: CoreTranslationParams,
): string {
  const locale = resolveCoreLocale(language);
  const template = CATALOGS[locale][key] ?? CATALOGS.en[key] ?? key;
  return interpolate(template, params);
}

const scopedCache = new WeakMap<
  object,
  Readonly<Record<string, string>>
>();

function getFlattened(catalog: NestedStringRecord): Readonly<Record<string, string>> {
  let flat = scopedCache.get(catalog);
  if (!flat) {
    flat = flattenCatalog(catalog);
    scopedCache.set(catalog, flat);
  }
  return flat;
}

/**
 * Create a type-safe translator backed by a domain-scoped bilingual catalog
 * (`locales/en/<domain>.json` + `locales/zh-CN/<domain>.json`).
 */
export function createScopedTranslator<T extends NestedStringRecord>(
  catalogs: { readonly en: T; readonly "zh-CN": T },
  language: unknown,
): (key: DotPaths<T>, params?: CoreTranslationParams) => string {
  const locale = resolveCoreLocale(language);
  const catalog = getFlattened(catalogs[locale]);
  const fallback = getFlattened(catalogs.en);
  return (key: DotPaths<T>, params?: CoreTranslationParams): string => {
    const template = catalog[key] ?? fallback[key] ?? key;
    return interpolate(template, params);
  };
}

/** Create a bound translator for a language preference or resolved locale. */
export function createCoreTranslator(language: unknown): CoreTranslator {
  const locale = resolveCoreLocale(language);
  const catalog = CATALOGS[locale];
  const fallback = CATALOGS.en;
  return (key: CoreTranslationKey, params?: CoreTranslationParams): string => {
    const template = catalog[key] ?? fallback[key] ?? key;
    return interpolate(template, params);
  };
}
