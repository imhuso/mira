import type { TFunction } from "i18next";
import { i18n } from "../../i18n/index.ts";
import { resolveLocalizedText } from "../../lib/localized-text.ts";

export interface PluginLocaleView {
  readonly name?: string;
  readonly description?: string;
  readonly readme?: string;
  readonly settings?: Readonly<
    Record<
      string,
      {
        readonly label?: string;
        readonly description?: string;
        readonly options?: Readonly<Record<string, string>>;
      }
    >
  >;
}

/** A plugin that carries its own texts: the plain fields are English, other languages are in `locales`. */
export interface LocalizedPlugin {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly readme?: string;
  readonly locales?: Readonly<Record<string, PluginLocaleView>>;
}

/** Where an external plugin comes from. `local` plugins run from a folder on this computer. */
export interface PluginOrigin {
  readonly source: "git" | "local";
  readonly dir: string;
  readonly repository?: string;
  /** Installed through Mira, so it can be updated and removed here. */
  readonly managed: boolean;
}

export interface PluginListItem extends LocalizedPlugin {
  readonly name: string;
  readonly version?: string;
  readonly author?: string;
  readonly builtin?: boolean;
  readonly recommended?: boolean;
  readonly api?: string;
  readonly requires?: readonly string[];
  readonly provides?: readonly string[];
  readonly extensionPoints?: readonly string[];
  readonly hasSettings?: boolean;
  readonly origin?: PluginOrigin;
  readonly enabled: boolean;
  readonly essential: boolean;
  readonly state: string;
  readonly error?: string;
}

export interface PluginSchemaProperty {
  readonly type?: string;
  readonly description?: string;
  readonly default?: unknown;
  readonly enum?: readonly (string | number | boolean)[];
}

export interface PluginSettingsSnapshot {
  readonly id: string;
  readonly values: Record<string, unknown>;
  readonly schema: {
    readonly properties?: Record<string, PluginSchemaProperty>;
  };
}

export type PluginFilter = "all" | "enabled" | "failed" | "builtin" | "external" | "local";

export type PluginCategory = "model" | "memory" | "channel" | "capability" | "workflow";

export type PluginCategoryFilter = "all" | PluginCategory;

export const PLUGIN_CATEGORY_ORDER: readonly PluginCategory[] = [
  "model",
  "memory",
  "channel",
  "capability",
  "workflow",
];

const CAPABILITY_SOURCE_EXTENSION_POINTS: Record<string, true> = {
  "skill.source": true,
  "mcp.source": true,
  "context.source": true,
  "web.search.provider": true,
};

export interface PluginCategoryGroup {
  readonly category: PluginCategory;
  readonly items: readonly PluginListItem[];
}

const KNOWN_BUILTIN_IDS = new Set([
  "models-pi",
  "models-custom",
  "memory-file",
  "privacy-rules",
  "privacy-model",
  "web-search",
  "issue-board",
  "issue-local",
  "github-issues",
  "ecosystem-discovery",
  "word-completion",
  "skins-local",
  "skin-mira",
]);

export type PluginTranslateFn = TFunction;

export function isBuiltinPlugin(plugin: {
  readonly id: string;
  readonly builtin?: boolean;
}): boolean {
  if (plugin.builtin !== undefined) {
    return plugin.builtin;
  }
  return KNOWN_BUILTIN_IDS.has(plugin.id);
}

/** Private plugins: loaded from a folder on this computer instead of a downloaded repository. */
export function isLocalPlugin(plugin: Pick<PluginListItem, "origin">): boolean {
  return plugin.origin?.source === "local";
}

function pluginText(
  plugin: LocalizedPlugin,
  english: string | undefined,
  pick: (locale: PluginLocaleView) => string | undefined,
  language: string,
): string | undefined {
  const texts: Record<string, string> = english ? { en: english } : {};
  for (const [tag, locale] of Object.entries(plugin.locales ?? {})) {
    const text = pick(locale);
    if (text) texts[tag] = text;
  }
  return resolveLocalizedText(texts, language);
}

export function resolvePluginDisplayName(
  plugin: LocalizedPlugin,
  language: string = i18n.language,
): string {
  return pluginText(plugin, plugin.name, (locale) => locale.name, language) ?? plugin.id;
}

export function resolvePluginDescription(
  t: PluginTranslateFn,
  plugin: LocalizedPlugin,
  language: string = i18n.language,
): string {
  return (
    pluginText(plugin, plugin.description, (locale) => locale.description, language) ??
    t("settings.plugins.defaultDescription")
  );
}

export function resolvePluginReadme(
  plugin: LocalizedPlugin,
  language: string = i18n.language,
): string | undefined {
  return pluginText(plugin, plugin.readme, (locale) => locale.readme, language);
}

export function resolvePluginFieldText(
  plugin: LocalizedPlugin,
  field: string,
  meta: PluginSchemaProperty,
  language: string = i18n.language,
): { readonly label?: string; readonly description?: string } {
  const label = pluginText(plugin, undefined, (l) => l.settings?.[field]?.label, language);
  const description = pluginText(
    plugin,
    meta.description,
    (l) => l.settings?.[field]?.description,
    language,
  );
  return { ...(label ? { label } : {}), ...(description ? { description } : {}) };
}

export function resolvePluginEnumLabel(
  plugin: LocalizedPlugin,
  field: string,
  value: string,
  language: string = i18n.language,
): string | undefined {
  return pluginText(plugin, undefined, (l) => l.settings?.[field]?.options?.[value], language);
}

export function resolvePluginCategory(
  plugin: Pick<PluginListItem, "extensionPoints">,
): PluginCategory {
  const eps = plugin.extensionPoints;
  if (!eps || eps.length === 0) return "workflow";
  if (eps.includes("model.provider")) return "model";
  if (eps.includes("memory.provider")) return "memory";
  if (eps.includes("channel")) return "channel";
  if (eps.some((ep) => CAPABILITY_SOURCE_EXTENSION_POINTS[ep] === true)) {
    return "capability";
  }
  return "workflow";
}

export function resolvePluginCategoryLabel(t: PluginTranslateFn, category: PluginCategory): string {
  switch (category) {
    case "model":
      return t("settings.plugins.categories.model");
    case "memory":
      return t("settings.plugins.categories.memory");
    case "channel":
      return t("settings.plugins.categories.channel");
    case "capability":
      return t("settings.plugins.categories.capability");
    case "workflow":
      return t("settings.plugins.categories.workflow");
  }
}

export function groupPluginsByCategory(items: readonly PluginListItem[]): PluginCategoryGroup[] {
  const buckets = new Map<PluginCategory, PluginListItem[]>();
  for (const item of items) {
    const category = resolvePluginCategory(item);
    const list = buckets.get(category);
    if (list) {
      list.push(item);
    } else {
      buckets.set(category, [item]);
    }
  }
  const groups: PluginCategoryGroup[] = [];
  for (const category of PLUGIN_CATEGORY_ORDER) {
    const groupItems = buckets.get(category);
    if (groupItems && groupItems.length > 0) {
      groups.push({ category, items: groupItems });
    }
  }
  return groups;
}

export function countPluginsByCategory(
  items: readonly PluginListItem[],
): Record<PluginCategory, number> {
  const counts: Record<PluginCategory, number> = {
    model: 0,
    memory: 0,
    channel: 0,
    capability: 0,
    workflow: 0,
  };
  for (const item of items) {
    counts[resolvePluginCategory(item)] += 1;
  }
  return counts;
}

export function filterPlugins(
  items: readonly PluginListItem[],
  filter: PluginFilter,
  query: string,
  t?: PluginTranslateFn,
  category: PluginCategoryFilter = "all",
  language: string = i18n.language,
): PluginListItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((p) => {
    const builtin = isBuiltinPlugin(p);
    if (filter === "enabled" && !p.enabled) return false;
    if (filter === "builtin" && !builtin) return false;
    if (filter === "external" && (builtin || isLocalPlugin(p))) return false;
    if (filter === "local" && !isLocalPlugin(p)) return false;
    if (filter === "failed" && p.state !== "failed") return false;
    if (category !== "all" && resolvePluginCategory(p) !== category) return false;
    if (!q) return true;
    const haystack = [
      p.id,
      p.name,
      p.description ?? "",
      p.origin?.dir ?? "",
      p.origin?.repository ?? "",
      ...(t
        ? [
            ...(p.recommended ? [t("settings.plugins.recommendedBadge")] : []),
            ...(isLocalPlugin(p) ? [t("settings.plugins.localBadge")] : []),
            resolvePluginDisplayName(p, language),
            resolvePluginDescription(t, p, language),
            resolvePluginCategoryLabel(t, resolvePluginCategory(p)),
          ]
        : []),
      ...(p.extensionPoints ?? []),
      ...(p.provides ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}
