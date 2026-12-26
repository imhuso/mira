import type { DesktopProviderView } from "../../../store/session-store.ts";
import {
  formatModelPrice,
  getEffectiveReasoningLevels,
  getModelIdentity,
  hasImageInputCapability,
  hasThinkingCapability,
  hasToolsCapability,
  isModelFree,
  upstreamColorToken,
  upstreamOf,
  type EnrichedModelEntry,
} from "../model-display.ts";
import { formatContext } from "../presets.ts";
import type {
  PickGroup,
  PickItem,
  PickRail,
  PickRailDescriptor,
  PickSection,
} from "./types.ts";

export interface BuildLayoutLabels {
  readonly freeKeyword: string;
  readonly visionKeyword: string;
  readonly toolsKeyword: string;
  readonly thinkingKeyword: string;
}

export interface BuildRailLabels {
  readonly all: string;
  readonly free: string;
}

export function buildPickItems(
  entries: readonly EnrichedModelEntry[],
  providerById: ReadonlyMap<string, DesktopProviderView>,
  labels: BuildLayoutLabels,
): PickItem[] {
  return entries.map((entry) => {
    const provider = providerById.get(entry.provider);
    const providerLabel = provider?.label || entry.providerLabel || entry.provider;
    const section = upstreamOf(entry, {
      providerLabel,
    });
    const sectionKey = `${entry.provider}::${section}`;
    const free = isModelFree(entry);
    const vision = hasImageInputCapability(entry);
    const tools = hasToolsCapability(entry);
    const thinking = hasThinkingCapability(entry);
    const reasoningLevels = getEffectiveReasoningLevels(entry);
    const identity = getModelIdentity(entry, { providerLabel });
    const title = identity.name;
    // Mirror magpie's rich row: display name on the title line, then
    // `supplier · short id` as secondary metadata so the supplier is visible per row
    // even inside a mixed routing-group section.
    const sub =
      [identity.vendor, identity.shortId !== identity.name ? identity.shortId : undefined]
        .filter((part): part is string => Boolean(part))
        .join(" · ") || undefined;

    const keywords = [
      entry.id,
      entry.name,
      entry.description,
      entry.owner,
      entry.family,
      entry.group,
      providerLabel,
      section,
      identity.vendor,
      free ? `${labels.freeKeyword} free` : "",
      vision ? `${labels.visionKeyword} vision image` : "",
      tools ? `${labels.toolsKeyword} tools` : "",
      thinking ? `${labels.thinkingKeyword} thinking reasoning` : "",
    ]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .join(" ");

    return {
      value: entry.ref,
      title,
      sub,
      sectionKey,
      section,
      // Hash strictly by upstream section name so every row & rail icon in the same upstream shares one color.
      sectionColor: upstreamColorToken(section),
      owner: entry.owner?.trim() || undefined,
      ownerIcon: entry.ownerIcon?.trim() || undefined,
      ...(identity.vendor ? { vendor: identity.vendor } : {}),
      providerId: entry.provider,
      providerLabel,
      providerApi: provider?.api ?? entry.api,
      providerBaseUrl: provider?.baseUrl,
      keywords,
      free,
      available: entry.available,
      unavailableReason: entry.unavailableReason,
      contextText: formatContext(entry.contextWindow),
      priceText: formatModelPrice(entry),
      reasoningLevels,
      entry,
    };
  });
}

/**
 * Extracts ordered unique sections from items in exact provider catalogue order.
 * Only assigns `section.owner` when every item in the section shares the same
 * non-empty owner; heterogeneous sections (such as routing groups) leave `owner`
 * undefined so their rail icon does not inherit the first item's upstream brand.
 */
export function buildPickSections(items: readonly PickItem[]): PickSection[] {
  const byKey = new Map<
    string,
    {
      section: PickSection;
      ownerUniform: boolean;
      ownerValue: string | undefined;
      ownerIconUniform: boolean;
      ownerIconValue: string | undefined;
    }
  >();
  const out: PickSection[] = [];

  for (const item of items) {
    const existing = byKey.get(item.sectionKey);
    if (!existing) {
      const section: PickSection = {
        key: item.sectionKey,
        label: item.section,
        color: item.sectionColor,
        owner: item.owner,
        ownerIcon: item.ownerIcon,
        providerId: item.providerId,
        providerLabel: item.providerLabel,
        providerApi: item.providerApi,
        providerBaseUrl: item.providerBaseUrl,
      };
      byKey.set(item.sectionKey, {
        section,
        ownerUniform: item.owner !== undefined,
        ownerValue: item.owner,
        ownerIconUniform: item.ownerIcon !== undefined,
        ownerIconValue: item.ownerIcon,
      });
      out.push(section);
      continue;
    }
    if (existing.ownerUniform && item.owner !== existing.ownerValue) {
      existing.ownerUniform = false;
      existing.ownerValue = undefined;
    }
    if (existing.ownerIconUniform && item.ownerIcon !== existing.ownerIconValue) {
      existing.ownerIconUniform = false;
      existing.ownerIconValue = undefined;
    }
  }

  return out.map((sec) => {
    const meta = byKey.get(sec.key);
    if (!meta || (meta.ownerUniform && meta.ownerIconUniform)) return sec;
    return {
      ...sec,
      ...(meta.ownerUniform ? {} : { owner: undefined }),
      ...(meta.ownerIconUniform ? {} : { ownerIcon: undefined }),
    };
  });
}

/**
 * Builds the two-tier provider/upstream rail tree:
 * - Single enabled provider: hoists its upstream sections to depth 0 (no redundant provider header).
 * - Multiple enabled providers: Tier 1 (`depth: 0`) lists each provider; Tier 2 (`depth: 1`) nests
 *   a provider's distinct upstream sub-sections (e.g. Magpie's routing groups + upstreams).
 */
export function buildModelRailDescriptors(
  items: readonly PickItem[],
  sections: readonly PickSection[],
  labels: BuildRailLabels,
): PickRailDescriptor[] {
  const out: PickRailDescriptor[] = [
    { kind: "all", key: "all", label: labels.all, depth: 0 },
  ];

  if (items.some((item) => item.free)) {
    out.push({ kind: "free", key: "free", label: labels.free, depth: 0 });
  }

  const providerOrder: string[] = [];
  const providerMeta = new Map<
    string,
    {
      label: string;
      api?: string;
      baseUrl?: string;
    }
  >();

  for (const item of items) {
    if (!providerMeta.has(item.providerId)) {
      providerOrder.push(item.providerId);
      providerMeta.set(item.providerId, {
        label: item.providerLabel || item.providerId,
        api: item.providerApi,
        baseUrl: item.providerBaseUrl,
      });
    }
  }

  // Single provider: hoist distinct sub-sections directly to top level (depth 0).
  if (providerOrder.length <= 1) {
    for (const sec of sections) {
      const meta = providerMeta.get(sec.providerId);
      const isDistinctSubSection =
        sections.length > 1 || (meta ? sec.label !== meta.label : false);
      out.push({
        kind: isDistinctSubSection ? "upstream" : "provider",
        key: `up:${sec.key}`,
        label: sec.label,
        depth: 0,
        providerId: sec.providerId,
        providerLabel: sec.providerLabel,
        providerApi: sec.providerApi,
        providerBaseUrl: sec.providerBaseUrl,
        sectionKey: sec.key,
        upstream: sec.label,
        owner: sec.owner,
        ownerIcon: sec.ownerIcon,
      });
    }
    return out;
  }

  // Multiple providers: Tier 1 = providers, Tier 2 = provider's distinct sub-sections.
  for (const providerId of providerOrder) {
    const meta = providerMeta.get(providerId)!;
    const providerKey = `prov:${providerId}`;
    out.push({
      kind: "provider",
      key: providerKey,
      label: meta.label,
      depth: 0,
      providerId,
      providerLabel: meta.label,
      providerApi: meta.api,
      providerBaseUrl: meta.baseUrl,
      upstream: meta.label,
    });

    const providerSections = sections.filter((s) => s.providerId === providerId);
    const hasDistinctSubUpstreams =
      providerSections.length > 1 ||
      (providerSections.length === 1 &&
        providerSections[0]!.label !== meta.label);

    if (hasDistinctSubUpstreams) {
      for (const sec of providerSections) {
        out.push({
          kind: "upstream",
          key: `up:${sec.key}`,
          parentKey: providerKey,
          label: sec.label,
          depth: 1,
          providerId: sec.providerId,
          providerLabel: sec.providerLabel,
          providerApi: sec.providerApi,
          providerBaseUrl: sec.providerBaseUrl,
          sectionKey: sec.key,
          upstream: sec.label,
          owner: sec.owner,
          ownerIcon: sec.ownerIcon,
        });
      }
    }
  }

  return out;
}

export function itemMatchesRail(
  item: PickItem,
  rail: PickRail | undefined,
  stars: readonly string[],
): boolean {
  if (!rail || rail.key === "all") return true;
  if (rail.key === "star") return stars.includes(item.value);
  if (rail.filter) return rail.filter(item);
  if (rail.sections) return rail.sections.includes(item.sectionKey);
  return true;
}

export function itemMatchesSearch(item: PickItem, rawQuery: string): boolean {
  const k = rawQuery.trim().toLowerCase();
  if (!k) return true;
  const haystack = `${item.value} ${item.title} ${item.sub ?? ""} ${item.keywords ?? ""}`.toLowerCase();
  return haystack.includes(k);
}

/**
 * Mirrors shadow's `groups` memo:
 * - Starred models appear in a top "Favorites" group when `rail === "all" || rail === "star"`
 * - When `rail !== "star"`, sections appear in order filtered by `railDef` and search query.
 */
export function filterPickerGroups(params: {
  readonly items: readonly PickItem[];
  readonly sections: readonly PickSection[];
  readonly query: string;
  readonly railKey: string;
  readonly railDef: PickRail | undefined;
  readonly stars: readonly string[];
  readonly enableStars: boolean;
  readonly favoritesLabel: string;
}): PickGroup[] {
  const {
    items,
    sections,
    query,
    railKey,
    railDef,
    stars,
    enableStars,
    favoritesLabel,
  } = params;

  const matched = items.filter((item) => itemMatchesSearch(item, query));
  const out: PickGroup[] = [];

  if (enableStars && (railKey === "all" || railKey === "star")) {
    const starred = matched.filter((item) => stars.includes(item.value));
    if (starred.length > 0) {
      out.push({ key: "star", label: favoritesLabel, items: starred });
    }
  }

  if (railKey !== "star") {
    for (const sec of sections) {
      const groupItems = matched.filter(
        (item) =>
          item.sectionKey === sec.key && itemMatchesRail(item, railDef, stars),
      );
      if (groupItems.length > 0) {
        const label =
          sec.label.trim() ||
          groupItems[0]?.section.trim() ||
          sec.providerLabel?.trim() ||
          sec.providerId;
        out.push({ key: sec.key, label, items: groupItems });
      }
    }
  }

  return out;
}

export function flattenPickerValues(
  groups: readonly PickGroup[],
  includeEmpty: boolean,
): string[] {
  return [
    ...(includeEmpty ? [""] : []),
    ...groups.flatMap((g) => g.items.map((item) => item.value)),
  ];
}

export function stepPickerCursor(
  current: number,
  delta: 1 | -1,
  total: number,
): number {
  if (total <= 0) return -1;
  if (current < 0) {
    return delta > 0 ? 0 : total - 1;
  }
  return (current + delta + total) % total;
}
