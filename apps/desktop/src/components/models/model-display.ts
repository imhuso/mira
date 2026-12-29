import type { TFunction } from "i18next";
import type { DesktopModelEntry } from "../../store/session-store.ts";

/**
 * Optional enriched fields from @mira/model-api (declared locally so the UI
 * compiles cleanly whether or not the upstream contract fields are present).
 */
export interface ModelPricingFields {
  readonly inputPerMTok?: number;
  readonly outputPerMTok?: number;
}

export interface ModelDisplayFields {
  readonly displayName?: string;
  readonly description?: string;
  readonly family?: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
  readonly group?: string;
  readonly inputModalities?: readonly string[];
  readonly reasoningLevels?: readonly string[];
  readonly supportsTools?: boolean;
  readonly pricing?: ModelPricingFields;
}

export type EnrichedModelEntry = DesktopModelEntry & ModelDisplayFields;

export interface ModelSection {
  readonly key: string;
  readonly label: string;
  readonly items: EnrichedModelEntry[];
}

export type ProviderModelListRow =
  | {
      readonly kind: "header";
      readonly key: string;
      readonly label: string;
      readonly count: number;
      readonly isFirst: boolean;
      readonly owner?: string;
      readonly ownerIcon?: string;
    }
  | {
      readonly kind: "model";
      readonly key: string;
      readonly model: EnrichedModelEntry;
      readonly isFirstInGroup: boolean;
      /** Label of the rendered group header this row sits under, if any. */
      readonly sectionLabel?: string;
    };

/**
 * Builds the flattened virtual-list rows for a provider's model catalogue.
 * When at least one model defines a non-empty `group`, models are grouped by
 * `group` in first-appearance order (matching `ModelPicker`) with section
 * header rows inserted before each group. When no model defines `group`
 * (e.g. `google-ai-ultra` or manual providers), returns flat model rows
 * with no headers.
 */
export function buildProviderModelRows(
  models: readonly EnrichedModelEntry[],
  fallbackGroupLabel?: string,
): ProviderModelListRow[] {
  const hasGroup = models.some((m) => Boolean(m.group?.trim()));
  if (!hasGroup) {
    return models.map((model, idx) => ({
      kind: "model",
      key: `model:${model.ref}`,
      model,
      isFirstInGroup: idx === 0,
    }));
  }

  const buckets = new Map<string, EnrichedModelEntry[]>();
  const order: string[] = [];
  for (const model of models) {
    const label = model.group?.trim() || fallbackGroupLabel?.trim() || "";
    let list = buckets.get(label);
    if (!list) {
      list = [];
      buckets.set(label, list);
      order.push(label);
    }
    list.push(model);
  }

  const rows: ProviderModelListRow[] = [];
  let sectionIndex = 0;
  for (const label of order) {
    const groupModels = buckets.get(label)!;
    if (label) {
      const firstOwner = groupModels.find((m) => Boolean(m.owner?.trim()))?.owner?.trim();
      const firstOwnerIcon = groupModels
        .find((m) => Boolean(m.ownerIcon?.trim()))
        ?.ownerIcon?.trim();
      rows.push({
        kind: "header",
        key: `header:${label}`,
        label,
        count: groupModels.length,
        isFirst: sectionIndex === 0,
        ...(firstOwner ? { owner: firstOwner } : {}),
        ...(firstOwnerIcon ? { ownerIcon: firstOwnerIcon } : {}),
      });
      sectionIndex += 1;
    }
    for (let i = 0; i < groupModels.length; i++) {
      const model = groupModels[i]!;
      rows.push({
        kind: "model",
        key: `model:${model.ref}`,
        model,
        isFirstInGroup: i === 0,
        ...(label ? { sectionLabel: label } : {}),
      });
    }
  }
  return rows;
}

const AVATAR_COLOR_TOKENS = [
  "var(--c1)",
  "var(--c2)",
  "var(--c3)",
  "var(--c4)",
  "var(--c5)",
  "var(--c6)",
] as const;

export function getShortModelId(id: string): string {
  const slash = id.indexOf("/");
  if (slash >= 0 && slash < id.length - 1) {
    return id.slice(slash + 1);
  }
  return id;
}

export function getModelDisplayName(
  model: Pick<EnrichedModelEntry, "id" | "name" | "displayName">,
): string {
  const display = model.displayName?.trim();
  if (display) return display;
  const name = model.name?.trim();
  if (name && name !== model.id) return name;
  return getShortModelId(model.id);
}

export function getModelSubtitle(
  model: Pick<EnrichedModelEntry, "id" | "name" | "displayName">,
): string | undefined {
  const title = getModelDisplayName(model);
  const short = getShortModelId(model.id);
  return title !== short ? short : undefined;
}

export function getModelDescription(
  model: Pick<EnrichedModelEntry, "description">,
): string | undefined {
  const desc = model.description?.trim();
  return desc ? desc : undefined;
}

/**
 * Routing buckets (`路由组`, `routing`, `group`, `auto`, …) are grouping labels,
 * not a supplier name. Mirrors magpie's `magpie_label` tail handling so the UI
 * never presents a bucket as the model's vendor.
 */
const ROUTING_BUCKET_LABELS: Readonly<Record<string, true>> = {
  routing: true,
  "routing group": true,
  "routing-group": true,
  routing_group: true,
  "routing groups": true,
  "routing-groups": true,
  routing_groups: true,
  auto: true,
  group: true,
  路由组: true,
};

export function isRoutingBucketLabel(label?: string): boolean {
  const normalized = label?.trim().toLowerCase();
  return Boolean(normalized && ROUTING_BUCKET_LABELS[normalized]);
}

/**
 * Vendor ids that cannot be derived by the generic capitalisation heuristic.
 * Keep this list limited to raw ids (magpie `owned_by`, PI provider ids, model
 * ref prefixes); curated display labels from provider plugins pass through.
 */
const VENDOR_LABEL_OVERRIDES: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  xai: "xAI",
  "x-ai": "xAI",
  mistral: "Mistral",
  "mistral-vibe": "Mistral Vibe",
  "mistral-vibe-auto": "Mistral Vibe",
  moonshot: "Moonshot",
  "moonshot-ai": "Moonshot",
  minimax: "MiniMax",
  zai: "Z.ai",
  "z-ai": "Z.ai",
  zhipu: "Zhipu",
  nvidia: "NVIDIA",
  sub2api: "Sub2API",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  "opencode-zen": "OpenCode Zen",
  "opencode-zen-free": "OpenCode Zen Free",
  huggingface: "Hugging Face",
  lmstudio: "LM Studio",
  "lm-studio": "LM Studio",
  vllm: "vLLM",
  siliconcloud: "SiliconCloud",
  volcengine: "Volcengine",
  stepfun: "StepFun",
  xiaomi: "Xiaomi",
  xiaomimimo: "Xiaomi MiMo",
  "xiaomi-mimo": "Xiaomi MiMo",
  "github-copilot": "GitHub Copilot",
  fireworks: "Fireworks",
  together: "Together",
  cerebras: "Cerebras",
  groq: "Groq",
  ollama: "Ollama",
  antigravity: "Antigravity",
  cursor: "Cursor",
  devin: "Devin",
  opencodezen: "OpenCode Zen",
  magpie: "Magpie",
};

const VENDOR_ACRONYMS: Readonly<Record<string, true>> = {
  ai: true,
  api: true,
  cli: true,
  gpt: true,
  glm: true,
  llm: true,
  vl: true,
  xai: true,
};

/**
 * Turns a raw vendor id (`sub2api`, `mistral-vibe`, `xai`) into a readable
 * supplier label. Curated labels with spaces, dots, parentheses or CJK text are
 * returned unchanged; routing buckets yield `undefined`.
 */
export function humanizeVendorLabel(raw?: string): string | undefined {
  const text = raw?.trim();
  if (!text || isRoutingBucketLabel(text)) return undefined;
  const override = VENDOR_LABEL_OVERRIDES[text.toLowerCase()];
  if (override) return override;
  if (/[\s.()\u4e00-\u9fff]/.test(text) || /[A-Z]/.test(text)) {
    return text;
  }
  return text
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) =>
      VENDOR_ACRONYMS[part]
        ? part.toUpperCase()
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join(" ");
}

export interface ModelVendorLookup {
  readonly group?: string;
  readonly family?: string;
  readonly owner?: string;
  readonly provider?: string;
  readonly providerLabel?: string;
}

/**
 * Resolves the supplier/upstream label shown next to a model name, mirroring
 * magpie's `display name · upstream` presentation:
 *
 * 1. `group` (plugin-curated channel, e.g. `Sub2API`, `Antigravity Ultra`)
 * 2. humanized `owner` (e.g. `mistral-vibe` → `Mistral Vibe`)
 * 3. `family`
 *
 * A routing bucket (`路由组` / `routing` / `group` / `auto`) is NOT a supplier:
 * magpie routing groups do not carry the concrete channel, so the answer is
 * "unknown" and no vendor is rendered. Only when neither `group`, `owner`, nor
 * `family` exists does the provider label stand in as the supplier (PI built-ins
 * such as Anthropic/OpenAI, where the provider really is the vendor).
 *
 * Pass `includeProviderFallback: false` on provider-scoped pages where repeating
 * the provider name on every row is noise. Pass `sectionLabel` when the row sits
 * under a group header: a supplier identical to that header is omitted instead of
 * repeated on every row.
 */
export function getModelVendorLabel(
  model: ModelVendorLookup,
  options: {
    readonly providerLabel?: string;
    readonly includeProviderFallback?: boolean;
    readonly sectionLabel?: string;
  } = {},
): string | undefined {
  const sectionLabel = options.sectionLabel?.trim().toLowerCase();
  const group = model.group?.trim();
  // A routing bucket carries no channel information at all; do not let `owner`
  // (the model author on routing groups) or the gateway stand in as a supplier.
  if (group) {
    const groupVendor = isRoutingBucketLabel(group) ? undefined : group;
    if (
      groupVendor &&
      sectionLabel &&
      groupVendor.trim().toLowerCase() === sectionLabel
    ) {
      return undefined;
    }
    return groupVendor;
  }
  let vendor = humanizeVendorLabel(model.owner);
  if (!vendor) {
    const family = model.family?.trim();
    if (family) vendor = isRoutingBucketLabel(family) ? undefined : family;
  }
  if (!vendor && options.includeProviderFallback !== false) {
    const providerLabel =
      options.providerLabel?.trim() ||
      model.providerLabel?.trim() ||
      humanizeVendorLabel(model.provider);
    if (providerLabel && !isRoutingBucketLabel(providerLabel)) {
      vendor = providerLabel;
    }
  }
  if (vendor && sectionLabel && vendor.trim().toLowerCase() === sectionLabel) {
    return undefined;
  }
  return vendor;
}

export interface ModelIdentity {
  /** Human model name (`displayName` / `name` / short id). */
  readonly name: string;
  /** Supplier / upstream label when the catalogue knows one. */
  readonly vendor?: string;
  /** Raw upstream owner id when known. */
  readonly owner?: string;
  /** Optional upstream vendor icon (data URI, safe URL, or brand key). */
  readonly ownerIcon?: string;
  /** Short model id used as secondary metadata and search text. */
  readonly shortId: string;
}

export function getModelIdentity(
  model: EnrichedModelEntry,
  options?: {
    readonly providerLabel?: string;
    readonly includeProviderFallback?: boolean;
  },
): ModelIdentity {
  const vendor = getModelVendorLabel(model, options);
  const owner = model.owner?.trim() || undefined;
  const ownerIcon = model.ownerIcon?.trim() || undefined;
  return {
    name: getModelDisplayName(model),
    ...(vendor ? { vendor } : {}),
    ...(owner ? { owner } : {}),
    ...(ownerIcon ? { ownerIcon } : {}),
    shortId: getShortModelId(model.id),
  };
}

export interface ModelProviderLabel {
  readonly id: string;
  readonly label: string;
}

const EFFORT_SUFFIX_RE = /^(.*)-(none|off|minimal|low|medium|high|xhigh|max)$/;

/**
 * Finds the catalogue entry for a model ref. Role configs may pin a thinking
 * level by suffixing a routing group (`magpie/group/team-coder-medium`); such
 * refs are not catalogue ids, so fall back to the base id when the suffix is a
 * reasoning level.
 */
export function findModelEntryByRef<T extends EnrichedModelEntry>(
  ref: string,
  entries: readonly T[],
): T | undefined {
  const matches = (target: string) =>
    entries.find(
      (e) => e.ref === target || e.id === target || `${e.provider}/${e.id}` === target,
    );
  const exact = matches(ref);
  if (exact) return exact;
  const base = EFFORT_SUFFIX_RE.exec(ref)?.[1];
  return base ? matches(base) : undefined;
}

const MODEL_WORD_LABELS: Readonly<Record<string, string>> = {
  ai: "AI",
  deepseek: "DeepSeek",
  glm: "GLM",
  gpt: "GPT",
  minimax: "MiniMax",
  mimo: "MiMo",
  oss: "OSS",
  qwq: "QwQ",
  swe: "SWE",
  vl: "VL",
};
/** Families written with a hyphen before the version (`GPT-5.5`, `SWE-2.1`). */
const HYPHENATED_FAMILIES: ReadonlySet<string> = new Set(["glm", "gpt", "swe"]);

/**
 * Readable name for a versioned model id that left the catalogue, so old sessions do not
 * show raw ids: `claude-opus-5-5` -> `Claude Opus 5.5`. Other ids are returned unchanged.
 */
export function humanizeModelId(id: string): string {
  if (!/^[a-z][a-z0-9.]*(?:[-_][a-z0-9.]+)+$/.test(id) || !/\d/.test(id)) return id;
  // A one- or two-digit part after the major version is the minor version; longer ones are dates.
  const words = id.replace(/([-_]v?\d{1,2})[-_](\d{1,2})(?=[-_]|$)/, "$1.$2").split(/[-_]/);
  return words.reduce((name, word, i) => {
    const label =
      MODEL_WORD_LABELS[word] ??
      (/^\d+(?:\.\d+)?[bk]$/.test(word)
        ? word.toUpperCase()
        : word.charAt(0).toUpperCase() + word.slice(1));
    if (i === 0) return label;
    const hyphen = HYPHENATED_FAMILIES.has(words[i - 1]!) && /^\d/.test(word);
    return `${name}${hyphen ? "-" : " "}${label}`;
  }, "");
}

/** Name another provider's catalogue entry gives the same model id. */
function findSameModelName(
  shortId: string,
  entries: readonly EnrichedModelEntry[],
): string | undefined {
  const key = (id: string) => id.slice(id.lastIndexOf("/") + 1).replaceAll(".", "-");
  const target = key(shortId);
  const entry = entries.find(
    (e) =>
      key(e.id) === target &&
      !e.id.split("/").slice(0, -1).some((part) => isRoutingBucketLabel(part)) &&
      getModelDisplayName(e) !== getShortModelId(e.id),
  );
  return entry ? getModelDisplayName(entry) : undefined;
}

/**
 * Resolves a raw model reference (`provider/id`, `magpie/group/x`, a plain id,
 * or a concrete served upstream such as `cursor/composer-2.5`) into the same
 * name/vendor identity used for catalogue rows.
 */
export function resolveModelRefIdentity(
  ref: string | undefined,
  entries: readonly EnrichedModelEntry[] = [],
  providers: readonly ModelProviderLabel[] = [],
): ModelIdentity | undefined {
  const trimmed = ref?.trim();
  if (!trimmed) return undefined;
  const matched = findModelEntryByRef(trimmed, entries);
  if (matched) {
    return getModelIdentity(matched);
  }
  const parts = trimmed.split("/").filter(Boolean);
  const shortId = parts.length > 0 ? parts[parts.length - 1]! : trimmed;
  const segments = parts.slice(0, -1);
  const hasRoutingBucket = segments.some((segment) => isRoutingBucketLabel(segment));
  let vendor: string | undefined;
  let owner: string | undefined;
  for (const segment of segments) {
    if (segment === "magpie" || segment === "auto") continue;
    const humanized = humanizeVendorLabel(segment);
    if (humanized) {
      vendor = humanized;
      owner = segment;
      break;
    }
  }
  if (!vendor && !hasRoutingBucket) {
    const providerId = parts.length > 1 ? parts[0] : undefined;
    const providerLabel = providerId
      ? providers.find((provider) => provider.id === providerId)?.label?.trim()
      : undefined;
    if (providerLabel && !isRoutingBucketLabel(providerLabel)) {
      vendor = providerLabel;
    }
  }
  // Prefer the curated supplier label the catalogue already uses for this
  // upstream (e.g. `opendesign` → `Open Design`) over the generic humanizer.
  if (owner) {
    const compact = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");
    const key = compact(owner);
    const curated = entries.find(
      (entry) =>
        entry.owner?.trim().toLowerCase() === owner!.toLowerCase() ||
        (entry.group ? compact(entry.group) === key : false),
    );
    const curatedLabel = curated ? getModelVendorLabel(curated) : undefined;
    if (curatedLabel) vendor = curatedLabel;
  }
  const normalizedOwner = owner?.trim().toLowerCase();
  const normalizedVendor = vendor?.trim().toLowerCase();
  const matchedOwnerIcon =
    !hasRoutingBucket && (normalizedOwner || normalizedVendor)
      ? entries.find(
          (entry) =>
            Boolean(entry.ownerIcon?.trim()) &&
            ((normalizedOwner && entry.owner?.trim().toLowerCase() === normalizedOwner) ||
              (normalizedVendor &&
                entry.group?.trim().toLowerCase() === normalizedVendor)),
        )?.ownerIcon?.trim()
      : undefined;
  return {
    name: hasRoutingBucket
      ? shortId
      : (findSameModelName(shortId, entries) ?? humanizeModelId(shortId)),
    ...(vendor ? { vendor } : {}),
    ...(owner ? { owner } : {}),
    ...(matchedOwnerIcon ? { ownerIcon: matchedOwnerIcon } : {}),
    shortId,
  };
}

/** One-line plain-text identity (`Name · Vendor`) for tooltips and summaries. */
export function formatModelIdentityLabel(identity: ModelIdentity): string {
  return identity.vendor ? `${identity.name} · ${identity.vendor}` : identity.name;
}

export interface SessionServedModelLike {
  readonly id?: string;
  readonly via?: string;
}

export interface SessionModelLike {
  readonly model?: { readonly provider?: string; readonly id?: string };
  readonly servedModel?: SessionServedModelLike;
}

/**
 * Returns the concrete served model id for a session when it matches the
 * session's currently configured model (e.g. a magpie routing group that landed
 * on an upstream model); otherwise falls back to the configured model id.
 */
export function resolveSessionDisplayModel(
  session: SessionModelLike | null | undefined,
): string | undefined {
  const configuredId = session?.model?.id?.trim() || undefined;
  const configuredRef =
    configuredId && session?.model?.provider
      ? `${session.model.provider}/${configuredId}`
      : configuredId;
  const servedId = session?.servedModel?.id?.trim() || undefined;
  const via = session?.servedModel?.via?.trim() || undefined;
  if (
    servedId &&
    (!configuredId || !via || via === configuredId || via === configuredRef)
  ) {
    return servedId;
  }
  return configuredId;
}

export interface ServedModelTriggerDisplay {
  readonly entry: EnrichedModelEntry | null;
  readonly modelId: string;
  readonly providerId?: string;
  readonly label: string;
  readonly vendor?: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
  readonly upstream: string;
}

/**
 * Resolves how a session-scoped `ModelPicker` trigger should display the
 * concrete landed model when a routing group (such as magpie `group/*`) has
 * already resolved to a different upstream model.
 *
 * Returns `null` when no distinct matching served model applies, in which case
 * the caller should render the configured selection as usual.
 */
export function resolveServedModelTriggerDisplay(options: {
  readonly selected: { readonly provider?: string; readonly id: string } | null;
  readonly servedModel: SessionServedModelLike | undefined;
  readonly modelEntries: readonly EnrichedModelEntry[];
  readonly providers: readonly ModelProviderLabel[];
}): ServedModelTriggerDisplay | null {
  const { selected, servedModel, modelEntries, providers } = options;
  const selectedId = selected?.id?.trim();
  const servedId = servedModel?.id?.trim();
  if (!selectedId || !servedId) return null;

  const selectedRef = selected?.provider ? `${selected.provider}/${selectedId}` : selectedId;
  if (servedId === selectedId || servedId === selectedRef) return null;

  const via = servedModel?.via?.trim();
  if (via && via !== selectedId && via !== selectedRef) return null;

  const matchedEntry =
    modelEntries.find(
      (m) =>
        m.id === servedId && (!selected?.provider || m.provider === selected.provider),
    ) ??
    modelEntries.find(
      (m) =>
        m.ref === servedId ||
        m.id === servedId ||
        `${m.provider}/${m.id}` === servedId,
    ) ??
    findModelEntryByRef(servedId, modelEntries) ??
    // Served ids occasionally carry an extra upstream prefix compared with the
    // catalogue id; match on the trailing catalogue id.
    modelEntries.find(
      (m) =>
        servedId.endsWith(`/${m.id}`) &&
        (!selected?.provider || m.provider === selected.provider),
    ) ??
    null;

  if (matchedEntry) {
    const providerLabel =
      providers.find((p) => p.id === matchedEntry.provider)?.label ??
      matchedEntry.providerLabel;
    const vendor = getModelVendorLabel(matchedEntry, { providerLabel });
    return {
      entry: matchedEntry,
      modelId: matchedEntry.id,
      providerId: matchedEntry.provider,
      label: getModelDisplayName(matchedEntry),
      ...(vendor ? { vendor } : {}),
      ...(matchedEntry.owner?.trim() ? { owner: matchedEntry.owner.trim() } : {}),
      ...(matchedEntry.ownerIcon?.trim() ? { ownerIcon: matchedEntry.ownerIcon.trim() } : {}),
      upstream: upstreamOf(matchedEntry, { providerLabel }),
    };
  }

  const identity = resolveModelRefIdentity(servedId, modelEntries, providers);
  const label = identity?.name ?? getShortModelId(servedId);
  const vendor = identity?.vendor;
  return {
    entry: null,
    modelId: servedId,
    ...(selected?.provider ? { providerId: selected.provider } : {}),
    label,
    ...(vendor ? { vendor } : {}),
    ...(identity?.owner ? { owner: identity.owner } : {}),
    ...(identity?.ownerIcon ? { ownerIcon: identity.ownerIcon } : {}),
    upstream: vendor ?? servedId,
  };
}

export const CANONICAL_REASONING_ORDER = [
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export function getReasoningLevels(
  model: Pick<EnrichedModelEntry, "reasoningLevels">,
): readonly string[] {
  return (
    model.reasoningLevels
      ?.map((level) => level.trim().toLowerCase())
      .filter((level) => level.length > 0) ?? []
  );
}

/**
 * Returns the model's explicitly opened reasoning effort levels in canonical
 * low-to-high order (`none` -> `max`), deduplicated.
 * Never fabricates hardcoded fallback levels when a model does not expose `reasoningLevels`.
 */
export function getEffectiveReasoningLevels(
  model: Pick<EnrichedModelEntry, "supportsThinking" | "reasoningLevels">,
): readonly string[] {
  const explicit = getReasoningLevels(model);
  if (explicit.length === 0) {
    return [];
  }
  const orderIdx = new Map<string, number>(
    CANONICAL_REASONING_ORDER.map((lvl, idx) => [lvl, idx]),
  );
  const unique = [...new Set(explicit)];
  return unique.sort((a, b) => {
    const ia = orderIdx.get(a);
    const ib = orderIdx.get(b);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return 0;
  });
}

export function hasAdjustableReasoning(
  model: Pick<EnrichedModelEntry, "supportsThinking" | "reasoningLevels">,
): boolean {
  return getEffectiveReasoningLevels(model).length >= 2;
}

export function formatReasoningLevel(level: string): string {
  const trimmed = level.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed === "xhigh") return "Extra high";
  return trimmed[0]!.toUpperCase() + trimmed.slice(1);
}

export function getLocalizedReasoningLabel(
  level: string,
  t: TFunction,
  compact = false,
): string {
  const normalized = level.trim().toLowerCase();
  if (!normalized) return "";
  const key = compact
    ? `thinkingEffort.levels.${normalized}.short`
    : `thinkingEffort.levels.${normalized}.label`;
  const translated = t(key, { defaultValue: "" });
  if (translated && translated !== key) {
    return translated;
  }
  return formatReasoningLevel(normalized);
}

export function getLocalizedReasoningDescription(
  level: string,
  t: TFunction,
): string | undefined {
  const normalized = level.trim().toLowerCase();
  if (!normalized) return undefined;
  const key = `thinkingEffort.levels.${normalized}.desc`;
  const translated = t(key, { defaultValue: "" });
  return translated && translated !== key ? translated : undefined;
}

export function cycleReasoningLevel(
  levels: readonly string[],
  current?: string,
  delta: 1 | -1 = 1,
): string | undefined {
  if (levels.length === 0) return undefined;
  const resolved = resolveDefaultReasoningLevel(levels, current);
  const idx = resolved ? levels.indexOf(resolved) : -1;
  if (idx === -1) return levels[0];
  return levels[(idx + delta + levels.length) % levels.length];
}

export function resolveDefaultReasoningLevel(
  levels: readonly string[],
  saved?: string,
): string | undefined {
  if (levels.length === 0) return undefined;
  const normalizedSaved = saved?.trim().toLowerCase();
  if (normalizedSaved) {
    const exact = levels.find((l) => l.toLowerCase() === normalizedSaved);
    if (exact) return exact;
    if (normalizedSaved === "off") {
      const noneMatch = levels.find((l) => l.toLowerCase() === "none");
      if (noneMatch) return noneMatch;
    } else if (normalizedSaved === "none") {
      const offMatch = levels.find((l) => l.toLowerCase() === "off");
      if (offMatch) return offMatch;
    }
    const orderIdx = new Map<string, number>(
      CANONICAL_REASONING_ORDER.map((lvl, idx) => [lvl, idx]),
    );
    const savedRank = orderIdx.get(normalizedSaved);
    if (savedRank !== undefined) {
      let nearest: string | undefined;
      let nearestDist = Number.POSITIVE_INFINITY;
      for (const candidate of levels) {
        const rank = orderIdx.get(candidate.toLowerCase());
        if (rank === undefined) continue;
        const dist = Math.abs(rank - savedRank);
        if (dist < nearestDist) {
          nearest = candidate;
          nearestDist = dist;
        }
      }
      if (nearest) return nearest;
    }
  }
  const medium = levels.find((l) => l.toLowerCase() === "medium");
  return medium ?? levels[0];
}

export function hasThinkingCapability(
  model: Pick<EnrichedModelEntry, "supportsThinking" | "reasoningLevels">,
): boolean {
  return Boolean(model.supportsThinking || getReasoningLevels(model).length > 0);
}

export function hasToolsCapability(
  model: Pick<EnrichedModelEntry, "supportsTools">,
): boolean {
  return Boolean(model.supportsTools);
}

export function hasImageInputCapability(
  model: Pick<EnrichedModelEntry, "inputModalities">,
): boolean {
  return Boolean(
    model.inputModalities?.some((mod) => mod.trim().toLowerCase() === "image"),
  );
}

/**
 * Resolves the UI section / upstream label for a model in a completely
 * provider-agnostic way: uses `model.group` (or `model.family`) if supplied
 * by the provider plugin, otherwise falls back to the provider's own label.
 */
export function upstreamOf(
  model: Pick<
    EnrichedModelEntry,
    "provider" | "providerLabel" | "group" | "family"
  >,
  options?: { readonly providerLabel?: string },
): string {
  const group = model.group?.trim() || model.family?.trim();
  if (group) {
    return group;
  }
  return (
    options?.providerLabel?.trim() ||
    model.providerLabel?.trim() ||
    model.provider?.trim() ||
    "runtime"
  );
}

/**
 * Initials derived strictly from the upstream's own name (shadow's `initials`).
 */
export function upstreamInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const firstGlyph = (word: string) =>
    word.match(/[a-zA-Z0-9\u4e00-\u9fff]/)?.[0] ?? word[0] ?? "";
  const text =
    words.length > 1
      ? words.slice(0, 2).map(firstGlyph).join("")
      : firstGlyph(words[0] ?? "");
  return text.toUpperCase() || "·";
}

/**
 * Maps an upstream name deterministically to Mira's `--c1`..`--c6` token palette.
 */
export function upstreamColorToken(upstreamName: string): string {
  const normalized = upstreamName.trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return AVATAR_COLOR_TOKENS[hash % AVATAR_COLOR_TOKENS.length]!;
}

function getPositiveNumber(n?: number): number | null {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Returns the model's positive display price (USD per 1M tokens) if priced,
 * prioritizing `pricing` over `cost` (ignoring PI's 0-initialized cost defaults).
 */
export function getModelDisplayPrice(
  model: Pick<EnrichedModelEntry, "pricing" | "cost">,
): number | null {
  if (model.pricing) {
    return (
      getPositiveNumber(model.pricing.inputPerMTok) ??
      getPositiveNumber(model.pricing.outputPerMTok)
    );
  }
  if (model.cost) {
    return (
      getPositiveNumber(model.cost.input) ??
      getPositiveNumber(model.cost.output)
    );
  }
  return null;
}

/**
 * A model is considered free ONLY when it has no positive price AND either:
 * - explicit `pricing` has both `inputPerMTok` and `outputPerMTok` equal to 0 (or omitted as 0), OR
 * - `pricing` is missing and it's explicitly a free-tier ID (`:free`, `-free`, `opencode-zen-free/`),
 *   or `pricing` is completely absent (and no positive `cost`) for explicit free models.
 * Never trusts PI's default `priceTier: "free"` / `cost: { input: 0, output: 0 }` when `pricing` has a price.
 */
export function isModelFree(
  model: Pick<EnrichedModelEntry, "id" | "pricing" | "cost" | "priceTier">,
): boolean {
  if (getModelDisplayPrice(model) !== null) {
    return false;
  }
  if (model.pricing) {
    const inp = model.pricing.inputPerMTok;
    const out = model.pricing.outputPerMTok;
    const hasNumericZero =
      (typeof inp === "number" && inp === 0) ||
      (typeof out === "number" && out === 0);
    return hasNumericZero && (inp ?? 0) === 0 && (out ?? 0) === 0;
  }
  return /(:|-)free$|^opencode-zen-free\//.test(model.id);
}

export function formatModelPrice(
  model: Pick<EnrichedModelEntry, "id" | "pricing" | "cost" | "priceTier">,
): string | null {
  const price = getModelDisplayPrice(model);
  if (price === null) return null;
  const rounded = Number(price.toFixed(2));
  return `$${rounded}/M`;
}
