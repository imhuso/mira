import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { SETTINGS_STORAGE_KEY } from "../lib/settings-storage-key.ts";

export type LanguagePref = "system" | "zh-CN" | "en";
export const SUPPORTED_LANGUAGES = ["zh-CN", "en"] as const;
type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

/** Used until the user picks a language; must match Core's `DEFAULT_LANGUAGE`. */
export const DEFAULT_LANGUAGE_PREF: LanguagePref = "en";

export function isLanguagePref(value: unknown): value is LanguagePref {
  return value === "system" || value === "zh-CN" || value === "en";
}

/** Saved language, read before the settings store loads so the first paint is already right. */
export function readSavedLanguagePref(
  storage: Pick<Storage, "getItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): LanguagePref {
  try {
    const raw = storage?.getItem(SETTINGS_STORAGE_KEY);
    const saved = raw ? (JSON.parse(raw) as { language?: unknown } | null)?.language : undefined;
    return isLanguagePref(saved) ? saved : DEFAULT_LANGUAGE_PREF;
  } catch {
    return DEFAULT_LANGUAGE_PREF;
  }
}

// `system` maps a Chinese locale to zh-CN and everything else to en.
export function resolveLanguage(
  pref: LanguagePref,
  nav: { readonly language?: string; readonly languages?: readonly string[] } | undefined =
    typeof navigator !== "undefined" ? navigator : undefined,
): SupportedLanguage {
  if (pref !== "system") return pref;
  if (!nav) return "en";
  const candidates = [
    nav.language,
    ...(Array.isArray(nav.languages) ? nav.languages : []),
  ].filter((lang): lang is string => typeof lang === "string" && lang.trim().length > 0);
  const primary = candidates[0]?.trim().toLowerCase() ?? "";
  if (primary.startsWith("zh")) return "zh-CN";
  return "en";
}

const loadedLanguages = new Set<SupportedLanguage>();
const inflightLoads = new Map<SupportedLanguage, Promise<void>>();

async function loadLocaleBundle(lng: SupportedLanguage): Promise<Record<string, unknown>> {
  if (lng === "zh-CN") {
    const mod = await import("../locales/zh-CN/translation.json");
    return mod.default as Record<string, unknown>;
  }
  const mod = await import("../locales/en/translation.json");
  return mod.default as Record<string, unknown>;
}

export function ensureLanguageLoaded(lng: SupportedLanguage): Promise<void> {
  if (loadedLanguages.has(lng)) return Promise.resolve();
  const existing = inflightLoads.get(lng);
  if (existing) return existing;
  const task = loadLocaleBundle(lng)
    .then((bundle) => {
      i18n.addResourceBundle(lng, "translation", bundle, true, true);
      loadedLanguages.add(lng);
    })
    .finally(() => {
      inflightLoads.delete(lng);
    });
  inflightLoads.set(lng, task);
  return task;
}

const initialLng = resolveLanguage(readSavedLanguagePref());
const isTestEnv =
  (import.meta as { readonly env?: { readonly MODE?: string } }).env?.MODE ===
  "test";

const initialResources: Record<string, { translation: Record<string, unknown> }> = {};
if (isTestEnv) {
  const [zhCN, en] = await Promise.all([
    loadLocaleBundle("zh-CN"),
    loadLocaleBundle("en"),
  ]);
  initialResources["zh-CN"] = { translation: zhCN };
  initialResources.en = { translation: en };
  loadedLanguages.add("zh-CN");
  loadedLanguages.add("en");
} else {
  const activeBundle = await loadLocaleBundle(initialLng);
  initialResources[initialLng] = { translation: activeBundle };
  loadedLanguages.add(initialLng);
}

void i18n.use(initReactI18next).init({
  resources: initialResources,
  lng: initialLng,
  fallbackLng: initialLng,
  initAsync: false,
  interpolation: { escapeValue: false },
  returnNull: false,
});

export function applyLanguage(pref: LanguagePref): void {
  const lng = resolveLanguage(pref);
  if (loadedLanguages.has(lng)) {
    void i18n.changeLanguage(lng);
  } else {
    void ensureLanguageLoaded(lng).then(() => i18n.changeLanguage(lng));
  }
  if (typeof document !== "undefined") document.documentElement.lang = lng;
}

export function pickLocalizedText(
  text: { readonly en: string; readonly zh: string },
  language: string = i18n.language,
): string {
  return language.toLowerCase().startsWith("zh") ? text.zh : text.en;
}

export { i18n };
