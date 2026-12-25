import { formatTokenCount } from "@mira/ui-api";
import type {
  ModelInfo,
  ModelRef,
  RuntimeCapabilities,
} from "@mira/runtime-api";
import type { TFunction } from "i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import type {
  DesktopModelEntry,
  DesktopProviderView,
  DesktopRuntimeEntry,
  ProviderCatalogItem,
  ValidateProviderResult,
} from "../../store/session-store.ts";
import type { StatusTone } from "../ui/status-dot.tsx";

export type PresetCategory = "cloud" | "local_inference" | "local_gateway";
export type PresetKeyMode = "required" | "optional" | "none";

export interface ProviderPreset {
  readonly id: string;
  readonly labelKey?: string;
  readonly label: string;
  readonly category: PresetCategory;
  readonly api: string;
  readonly baseUrl: string;
  readonly keyMode: PresetKeyMode;
}

export const FALLBACK_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const;

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  // Cloud providers (API key required)
  {
    id: "openai",
    label: "OpenAI",
    category: "cloud",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    keyMode: "required",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    category: "cloud",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    keyMode: "required",
  },
  {
    id: "google",
    label: "Google Gemini",
    category: "cloud",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    keyMode: "required",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    category: "cloud",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    keyMode: "required",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    category: "cloud",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    keyMode: "required",
  },
  {
    id: "groq",
    label: "Groq",
    category: "cloud",
    api: "openai-completions",
    baseUrl: "https://api.groq.com/openai/v1",
    keyMode: "required",
  },
  // Local inference (no API key)
  {
    id: "ollama",
    label: "Ollama",
    category: "local_inference",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    keyMode: "none",
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    category: "local_inference",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1234/v1",
    keyMode: "none",
  },
];

export const CLOUD_PRESETS = PROVIDER_PRESETS.filter(
  (p) => p.category === "cloud",
);
export const LOCAL_INFERENCE_PRESETS = PROVIDER_PRESETS.filter(
  (p) => p.category === "local_inference",
);
export const LOCAL_GATEWAY_PRESETS = PROVIDER_PRESETS.filter(
  (p) => p.category === "local_gateway",
);
export const LOCAL_PRESETS = [
  ...LOCAL_INFERENCE_PRESETS,
  ...LOCAL_GATEWAY_PRESETS,
];

/**
 * Returns true when an account-sign-in provider has not completed sign-in yet.
 */
export function isProviderSignInRequired(provider: {
  readonly accountSignIn?: boolean;
  readonly runtimeAuth?: boolean;
}): boolean {
  return Boolean(provider.accountSignIn && provider.runtimeAuth !== true);
}

/**
 * Stably sorts providers into three buckets:
 * 1. Enabled and usable (supported and signed-in / non-account)
 * 2. Enabled but currently unusable (`unsupported` or account sign-in required)
 * 3. Disabled
 * without disturbing relative order inside each bucket.
 */
export function sortProvidersByEnabled<
  T extends {
    readonly enabled: boolean;
    readonly status?: string;
    readonly accountSignIn?: boolean;
    readonly runtimeAuth?: boolean;
  },
>(providers: readonly T[]): T[] {
  const enabledUsable: T[] = [];
  const enabledPending: T[] = [];
  const disabled: T[] = [];
  for (const p of providers) {
    if (!p.enabled) {
      disabled.push(p);
    } else if (p.status === "unsupported" || isProviderSignInRequired(p)) {
      enabledPending.push(p);
    } else {
      enabledUsable.push(p);
    }
  }
  return [...enabledUsable, ...enabledPending, ...disabled];
}

/**
 * Mirrors Core's `model.provider.add` ID derivation: uses explicit `id` when
 * non-empty, otherwise derives a sanitized hostname from `baseUrl`.
 */
export function resolveEffectiveProviderId(id: string, baseUrl: string): string {
  const trimmed = id.trim();
  if (trimmed) return trimmed;
  const trimmedUrl = baseUrl.trim();
  if (!trimmedUrl) return "";
  try {
    return new URL(trimmedUrl).hostname.replace(/[^a-zA-Z0-9_-]+/g, "-");
  } catch {
    return "";
  }
}

/**
 * Suggests a non-conflicting provider ID by appending or incrementing a `-N` suffix.
 */
export function suggestUniqueProviderId(
  baseId: string,
  existingIds: ReadonlySet<string>,
): string {
  const trimmed = baseId.trim();
  if (!trimmed || !existingIds.has(trimmed)) return trimmed;
  const stem = trimmed.replace(/-\d+$/, "");
  let n = 2;
  while (existingIds.has(`${stem}-${n}`)) {
    n += 1;
  }
  return `${stem}-${n}`;
}

export type ValidationErrorCategory =
  | "auth"
  | "timeout"
  | "endpoint"
  | "network"
  | "unsupported";

export interface ClassifiedValidationError {
  readonly category: ValidationErrorCategory;
  readonly detail: string;
}

/**
 * Classifies a failed `model.provider.validate` response into an actionable
 * category for inline user feedback.
 */
export function classifyValidationError(
  result: Pick<ValidateProviderResult, "status" | "error">,
): ClassifiedValidationError {
  const detail = result.error?.trim() ?? "";
  if (result.status === "auth_error") {
    return { category: "auth", detail };
  }
  if (result.status === "unsupported") {
    return { category: "unsupported", detail };
  }
  if (/timeout|timed out|aborted|AbortError|TimeoutError/i.test(detail)) {
    return { category: "timeout", detail };
  }
  if (/\bHTTP\s+[45]\d\d\b/i.test(detail)) {
    return { category: "endpoint", detail };
  }
  return { category: "network", detail };
}

/**
 * When a newly added provider has exactly 1 model, pre-selects it for the
 * `default` tier; otherwise leaves default tier unchecked.
 */
export function computeInitialDefaultModelId(
  models: readonly Pick<ModelInfo, "id">[],
): string | null {
  return models.length === 1 ? (models[0]?.id ?? null) : null;
}

export function parseRefString(raw?: string): ModelRef | null {
  if (!raw) return null;
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    return { provider: raw.slice(0, slash), id: raw.slice(slash + 1) };
  }
  return { id: raw };
}

export function formatContext(tokens?: number, locale?: string): string | null {
  return tokens ? formatTokenCount(tokens, locale) : null;
}

export function formatPriceTier(tier?: string): string | null {
  switch (tier) {
    case "free":
      return "Free";
    case "low":
      return "$";
    case "medium":
      return "$$";
    case "high":
      return "$$$";
    default:
      return null;
  }
}

export function providerStatusTone(
  status: DesktopProviderView["status"],
  signInRequired = false,
): {
  tone: StatusTone;
  className?: string;
} {
  if (signInRequired && status === "ok") {
    return { tone: "idle", className: "!bg-[var(--fg-subtle)]" };
  }
  switch (status) {
    case "ok":
      return { tone: "ok" };
    case "offline":
      return { tone: "running", className: "animate-none" };
    case "auth_error":
      return { tone: "error" };
    case "unsupported":
      return { tone: "idle", className: "!bg-[var(--fg-subtle)]" };
  }
}

function formatPluginSlugName(rawId?: string): string {
  const stripped = (rawId ?? "")
    .trim()
    .replace(/^models-/, "")
    .trim();
  if (!stripped) return "Plugin";
  return stripped
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function resolvePluginDisplayName(
  provider: Pick<DesktopProviderView, "ownerPluginId" | "sourceLabel">,
  plugins?: readonly { readonly id: string; readonly name?: string }[],
  t?: TFunction,
): string {
  if (t && provider.ownerPluginId) {
    const catalogKey = `settings.plugins.catalog.${provider.ownerPluginId}.name`;
    const translated = t(catalogKey, { defaultValue: "" }).trim();
    if (translated && translated !== catalogKey) {
      return translated;
    }
  }
  const matchedName = plugins
    ?.find((p) => p.id === provider.ownerPluginId)
    ?.name?.trim();
  if (matchedName) return matchedName;
  const rawLabel = provider.sourceLabel?.trim();
  if (
    rawLabel &&
    rawLabel !== provider.ownerPluginId &&
    !rawLabel.startsWith("models-")
  ) {
    return rawLabel;
  }
  return formatPluginSlugName(provider.ownerPluginId || rawLabel);
}

export function resolveProviderSourceBadge(
  provider: Pick<
    DesktopProviderView,
    "source" | "sourceLabel" | "ownerPluginId" | "accountSignIn"
  >,
  t: TFunction,
  plugins?: readonly { readonly id: string; readonly name?: string }[],
): string {
  if (provider.source === "plugin") {
    return resolvePluginDisplayName(provider, plugins, t);
  }
  if (provider.source === "runtime") {
    return provider.accountSignIn
      ? t("models.source.account")
      : t("models.source.runtime");
  }
  return t("models.source.manual");
}

export function resolveProviderStatusReason(
  provider: Pick<
    DesktopProviderView,
    "statusCode" | "statusRuntimeId" | "statusReason"
  >,
  t: TFunction,
): { readonly message: string; readonly raw?: string } | null {
  if (provider.statusCode === "runtime_unsupported") {
    return {
      message: provider.statusRuntimeId
        ? t("models.statusReason.runtimeUnsupported", {
            runtime: provider.statusRuntimeId,
          })
        : t("models.statusReason.runtimeUnsupportedGeneric"),
    };
  }
  if (provider.statusCode === "no_active_runtime") {
    return { message: t("models.statusReason.noActiveRuntime") };
  }
  if (provider.statusCode === "yielded_to_runtime") {
    return { message: t("models.statusReason.yieldedToRuntime") };
  }
  const raw = provider.statusReason?.trim();
  if (!raw) return null;
  const humanized = formatUserError(raw, t);
  return {
    message: humanized,
    ...(raw !== humanized.trim() ? { raw } : {}),
  };
}

export function parseRuntimeIdFromProviderKey(key?: string): string | null {
  if (!key) return null;
  const trimmed = key.trim();
  if (!trimmed.startsWith("runtime:")) return null;
  const rest = trimmed.slice("runtime:".length);
  const slash = rest.indexOf("/");
  const runtimeId = (slash >= 0 ? rest.slice(0, slash) : rest).trim();
  return runtimeId || null;
}

export function resolveProviderKey(
  provider: Pick<DesktopProviderView, "id" | "key" | "source" | "runtimeId">,
): string {
  const explicit = provider.key?.trim();
  if (explicit) return explicit;
  if (provider.source === "runtime") {
    const rt = provider.runtimeId?.trim();
    if (rt) return `runtime:${rt}/${provider.id}`;
  }
  return provider.id;
}

export function resolveRuntimeDisplayLabel(
  runtimeId?: string,
  runtimes?: readonly { readonly id: string; readonly label?: string }[],
  fallbackLabel?: string,
): string {
  const trimmedId = runtimeId?.trim();
  if (trimmedId && runtimes) {
    const matched = runtimes
      .find((r) => r.id === trimmedId)
      ?.label?.trim();
    if (matched) return matched;
  }
  const trimmedFallback = fallbackLabel?.trim();
  if (
    trimmedFallback &&
    trimmedFallback !== "runtime" &&
    !trimmedFallback.startsWith("models-")
  ) {
    return trimmedFallback;
  }
  if (!trimmedId) return "";
  return trimmedId.length <= 2
    ? trimmedId.toUpperCase()
    : trimmedId.charAt(0).toUpperCase() + trimmedId.slice(1);
}

export function resolveProviderEngineLabel(
  provider: {
    readonly source: DesktopProviderView["source"];
    readonly runtimeId?: string;
    readonly sourceLabel?: string;
    readonly key?: string;
  },
  runtimes?: readonly { readonly id: string; readonly label?: string }[],
): string | null {
  if (provider.source !== "runtime") return null;
  const effectiveRuntimeId =
    provider.runtimeId?.trim() ||
    parseRuntimeIdFromProviderKey(provider.key) ||
    undefined;
  if (!effectiveRuntimeId) {
    const rawLabel = provider.sourceLabel?.trim();
    if (rawLabel && rawLabel !== "runtime" && !rawLabel.startsWith("models-")) {
      return rawLabel;
    }
    return null;
  }
  const resolved = resolveRuntimeDisplayLabel(
    effectiveRuntimeId,
    runtimes,
    provider.sourceLabel,
  );
  return resolved || null;
}

export function isSameNameRuntimeProvider(
  engineLabel: string | null | undefined,
  providerLabel: string | null | undefined,
): boolean {
  const e = engineLabel?.trim().toLowerCase();
  const p = providerLabel?.trim().toLowerCase();
  return Boolean(e && p && e === p);
}

export function resolveRuntimeEngineBadgeLabel(
  engineLabel: string,
  providerLabel: string | null | undefined,
  t: TFunction,
): string {
  if (isSameNameRuntimeProvider(engineLabel, providerLabel)) {
    return engineLabel;
  }
  return t("models.engineBuiltinBadge", { engine: engineLabel });
}

export function resolveProviderOriginTag(
  provider: Pick<
    DesktopProviderView,
    "source" | "sourceLabel" | "ownerPluginId" | "runtimeId" | "key"
  >,
  options?: {
    readonly plugins?: readonly { readonly id: string; readonly name?: string }[];
    readonly runtimes?: readonly { readonly id: string; readonly label?: string }[];
    readonly t?: TFunction;
  },
): string | null {
  if (provider.source === "runtime") {
    return (
      resolveProviderEngineLabel(provider, options?.runtimes) ??
      (options?.t ? options.t("models.source.runtimeShort") : null)
    );
  }
  if (provider.source === "plugin") {
    return resolvePluginDisplayName(provider, options?.plugins, options?.t);
  }
  return null;
}

export interface CatalogRuntimeGroup {
  readonly runtimeId: string;
  readonly runtimeLabel: string;
  readonly items: readonly ProviderCatalogItem[];
}

export interface GroupedProviderCatalog {
  readonly runtimeGroups: readonly CatalogRuntimeGroup[];
  readonly pluginItems: readonly ProviderCatalogItem[];
}

export function groupProviderCatalogItems(
  items: readonly ProviderCatalogItem[],
  runtimes?: readonly { readonly id: string; readonly label?: string }[],
): GroupedProviderCatalog {
  const runtimeMap = new Map<
    string,
    { runtimeLabel: string; items: ProviderCatalogItem[] }
  >();
  const pluginItems: ProviderCatalogItem[] = [];

  for (const item of items) {
    if (item.source === "plugin") {
      pluginItems.push(item);
      continue;
    }
    const runtimeId =
      item.runtimeId?.trim() ||
      parseRuntimeIdFromProviderKey(item.key) ||
      "default";
    const existing = runtimeMap.get(runtimeId);
    if (existing) {
      if (!existing.runtimeLabel && item.runtimeLabel?.trim()) {
        existing.runtimeLabel = item.runtimeLabel.trim();
      }
      existing.items.push(item);
    } else {
      runtimeMap.set(runtimeId, {
        runtimeLabel: resolveRuntimeDisplayLabel(
          runtimeId === "default" ? undefined : runtimeId,
          runtimes,
          item.runtimeLabel,
        ),
        items: [item],
      });
    }
  }

  const orderedIds: string[] = [];
  if (runtimes) {
    for (const rt of runtimes) {
      if (runtimeMap.has(rt.id) && !orderedIds.includes(rt.id)) {
        orderedIds.push(rt.id);
      }
    }
  }
  for (const id of runtimeMap.keys()) {
    if (!orderedIds.includes(id)) {
      orderedIds.push(id);
    }
  }

  const runtimeGroups: CatalogRuntimeGroup[] = orderedIds.map((runtimeId) => {
    const bucket = runtimeMap.get(runtimeId)!;
    return {
      runtimeId,
      runtimeLabel: bucket.runtimeLabel || runtimeId,
      items: bucket.items,
    };
  });

  return { runtimeGroups, pluginItems };
}

export function findAttachedProvider(
  providers: readonly DesktopProviderView[],
  item: Pick<ProviderCatalogItem, "key" | "providerId" | "runtimeId" | "source">,
): DesktopProviderView | undefined {
  const byKey = providers.find((p) => resolveProviderKey(p) === item.key);
  if (byKey) return byKey;
  if (item.source === "runtime" && item.runtimeId) {
    const byRuntimeAndId = providers.find(
      (p) =>
        p.source === "runtime" &&
        (p.runtimeId === item.runtimeId ||
          parseRuntimeIdFromProviderKey(p.key) === item.runtimeId) &&
        (p.id === item.providerId || p.id.endsWith(`/${item.providerId}`) || p.id.endsWith(`:${item.providerId}`)),
    );
    if (byRuntimeAndId) return byRuntimeAndId;
  }
  return providers.find(
    (p) => p.source === item.source && p.id === item.providerId,
  );
}

export interface RuntimeModelFilterOptions {
  readonly runtimeId?: string | null;
  readonly runtimes?: readonly Pick<
    DesktopRuntimeEntry,
    "id" | "capabilities"
  >[];
  readonly fallbackCapabilities?: Pick<
    RuntimeCapabilities,
    "modelProviders"
  > | null;
}

export function filterModelsForRuntime<
  T extends Pick<DesktopModelEntry, "provider" | "source"> & {
    readonly runtimeId?: string;
    readonly disabled?: boolean;
  },
>(
  entries: readonly T[],
  providerById: ReadonlyMap<
    string,
    Pick<DesktopProviderView, "enabled" | "source" | "runtimeId" | "key">
  >,
  options?: RuntimeModelFilterOptions,
): T[] {
  const targetRuntimeId = options?.runtimeId?.trim() || null;
  const matchedRuntime = targetRuntimeId
    ? options?.runtimes?.find((r) => r.id === targetRuntimeId)
    : undefined;
  const supportsExternalProviders = targetRuntimeId
    ? matchedRuntime
      ? matchedRuntime.capabilities.modelProviders !== false
      : options?.fallbackCapabilities
        ? options.fallbackCapabilities.modelProviders !== false
        : true
    : true;

  return entries.filter((entry) => {
    if (entry.disabled) return false;
    const provider = providerById.get(entry.provider);
    if (provider && !provider.enabled) return false;
    if (!targetRuntimeId) return true;

    const source = provider?.source ?? entry.source;
    if (source === "runtime") {
      const entryRuntimeId =
        provider?.runtimeId?.trim() ||
        parseRuntimeIdFromProviderKey(provider?.key) ||
        entry.runtimeId?.trim() ||
        null;
      return entryRuntimeId ? entryRuntimeId === targetRuntimeId : true;
    }
    return supportsExternalProviders;
  });
}
