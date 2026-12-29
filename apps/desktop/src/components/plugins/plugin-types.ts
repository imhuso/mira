import type { LocalizedText } from "@mira/tool-api";
import type { TFunction } from "i18next";

export interface PluginListItem {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly version?: string;
  readonly author?: string;
  readonly builtin?: boolean;
  readonly recommended?: boolean;
  readonly api?: string;
  readonly requires?: readonly string[];
  readonly provides?: readonly string[];
  readonly extensionPoints?: readonly string[];
  readonly hasSettings?: boolean;
  readonly readme?: LocalizedText;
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

export type PluginFilter = "all" | "enabled" | "builtin" | "external";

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

export function resolvePluginDisplayName(
  t: PluginTranslateFn,
  plugin: { readonly id: string; readonly name?: string },
): string {
  const translated = t(`settings.plugins.catalog.${plugin.id}.name`, {
    defaultValue: "",
  });
  if (translated) return translated;
  if (plugin.name && plugin.name !== plugin.id) return plugin.name;
  return plugin.id;
}

export function resolvePluginDescription(
  t: PluginTranslateFn,
  plugin: { readonly id: string; readonly description?: string },
): string {
  const translated = t(`settings.plugins.catalog.${plugin.id}.description`, {
    defaultValue: "",
  });
  return translated || plugin.description || t("settings.plugins.defaultDescription");
}

export function resolvePluginFieldText(
  t: PluginTranslateFn,
  pluginId: string,
  field: string,
  meta: PluginSchemaProperty,
): {
  readonly label: string;
  readonly description?: string;
  readonly hasTranslatedLabel: boolean;
} {
  const translatedLabel = t(`settings.plugins.catalog.${pluginId}.fields.${field}.label`, {
    defaultValue: "",
  });
  const translatedDesc = t(`settings.plugins.catalog.${pluginId}.fields.${field}.description`, {
    defaultValue: "",
  });
  const description = translatedDesc || meta.description;
  return {
    label: translatedLabel || field,
    ...(description ? { description } : {}),
    hasTranslatedLabel: Boolean(translatedLabel && translatedLabel !== field),
  };
}

export function resolvePluginEnumLabel(
  t: PluginTranslateFn,
  pluginId: string,
  field: string,
  value: string,
): { readonly label: string; readonly translated: boolean } {
  const translated = t(`settings.plugins.catalog.${pluginId}.fields.${field}.options.${value}`, {
    defaultValue: "",
  });
  return {
    label: translated || value,
    translated: Boolean(translated),
  };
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
): PluginListItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((p) => {
    const builtin = isBuiltinPlugin(p);
    if (filter === "enabled" && !p.enabled) return false;
    if (filter === "builtin" && !builtin) return false;
    if (filter === "external" && builtin) return false;
    if (category !== "all" && resolvePluginCategory(p) !== category) return false;
    if (!q) return true;
    const haystack = [
      p.id,
      p.name,
      p.description ?? "",
      ...(p.recommended
        ? ["recommended", "推荐", ...(t ? [t("settings.plugins.recommendedBadge")] : [])]
        : []),
      ...(t
        ? [
            resolvePluginDisplayName(t, p),
            resolvePluginDescription(t, p),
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
