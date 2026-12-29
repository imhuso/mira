import {
  MODEL_PROVIDER_POINT,
  RUNTIME_POINT,
  type Kernel,
} from "@mira/kernel";
import {
  isModelProviderStatusCode,
  MODEL_PROVIDER_REFRESH_HOOK_POINT,
  MODEL_TIERS,
  type Disposable,
  type ModelInfo,
  type ModelProvider,
  type ModelProviderRefreshHook,
  type ModelProviderSource,
  type ModelProviderStatusCode,
  type ModelProviderTestResult,
  type ModelTier,
  type ModelTierMap,
  type ModelUsageContext,
  type ModelUsageReport,
} from "@mira/model-api";
import {
  RuntimeProviderAuthError,
  type AgentRuntime,
  type ModelRef,
  type RuntimeModelProviderLoginResult,
  type ThinkingLevel,
} from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import type {
  ConfigLayer,
  LeadCandidateEntry,
  WritableConfigScope,
} from "./config/index.ts";
import {
  isValidThinkingLevel,
  MiraConfigStore,
  type MiraConfig,
  type StoredCustomProviderConfig,
} from "./mira-config.ts";
import {
  MODEL_HEALTH_UPDATED_TOPIC,
  ModelHealthRegistry,
  type ModelHealthEntry,
  type ModelHealthKind,
  type RecordFailureInput,
  type RecordFailureResult,
} from "./model-health.ts";
import {
  detectModelRedirectCycles,
  normalizeModelRedirectRule,
  resolveRedirectChain,
  validateModelRedirectRule,
  type ModelExecutionPlan,
  type ModelRedirectChainResult,
  type ModelRedirectTarget,
  type StoredModelRedirectRule,
} from "./model-redirects.ts";
import {
  detectSingleProviderFallbackWarnings,
  type FallbackChainWarning,
  readLeadCandidatesLayeredConfig,
  readModelFallbackConfig,
  readModelRoleOrder,
  readModelRolesLayeredConfig,
  resolveLayeredConfigService,
} from "./parity-config.ts";
import {
  createSecretService,
  secretRefForId,
  type SecretService,
} from "./secret-store.ts";
import { AppError } from "./session-service.ts";
import { openSystemBrowserUrl } from "./system-browser.ts";

export const MODEL_UPDATED_TOPIC = "model.updated";
export const MODEL_PROVIDER_LOGIN_URL_TOPIC = "model.provider.loginUrl";
export const MODEL_PROVIDER_LOGIN_PROGRESS_TOPIC = "model.provider.loginProgress";

/** Keeps the runtime's recovery guidance on the wire; other errors pass through. */
function toProviderAuthAppError(
  err: unknown,
  providerId: string,
  runtimeId: string,
): unknown {
  if (!(err instanceof RuntimeProviderAuthError)) return err;
  return new AppError("MODEL_PROVIDER_AUTH_FAILED", -32004, err.message, {
    providerId,
    runtimeId,
    ...err.failure,
  });
}

export type ProviderStatus = "ok" | "offline" | "auth_error" | "unsupported";

export type ProviderStatusCode = ModelProviderStatusCode;

function extractProviderStatusCode(
  value: unknown,
): ProviderStatusCode | undefined {
  if (typeof value !== "object" || value === null || !("statusCode" in value)) {
    return undefined;
  }
  return isModelProviderStatusCode(value.statusCode)
    ? value.statusCode
    : undefined;
}

export interface ProviderView {
  readonly id: string;
  /** Stable persistence key (`runtime:<runtimeId>/<rawProviderId>` or `<providerId>`). */
  readonly key: string;
  /** Owning runtime ID when `source === "runtime"`. */
  readonly runtimeId?: string;
  readonly label: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly source: ModelProviderSource;
  readonly sourceLabel: string;
  readonly ownerPluginId: string;
  readonly readOnly: boolean;
  readonly enabled: boolean;
  readonly status: ProviderStatus;
  readonly statusReason?: string;
  readonly statusCode?: ProviderStatusCode;
  readonly statusRuntimeId?: string;
  readonly stale: boolean;
  readonly modelCount: number;
  /** Whether the provider exposes `listModels()` and can refresh its models on demand. */
  readonly supportsModelRefresh: boolean;
  readonly hasApiKey: boolean;
  /** Set when the key is only held in memory (no OS secret store) and is lost on restart. */
  readonly apiKeyNotPersisted?: boolean;
  /** Whether this provider signs in through an account (subscription OAuth). */
  readonly accountSignIn: boolean;
  /** For runtime providers: whether the runtime has a stored credential. */
  readonly runtimeAuth?: boolean;
  /** Signed-in account (e.g. its email), when the owning runtime reports it. */
  readonly accountName?: string;
}

export interface ProviderRefreshResult {
  readonly ok: boolean;
  readonly providerId: string;
  readonly status: ProviderStatus;
  readonly stale: boolean;
  readonly modelCount: number;
  readonly modelIdsChanged: boolean;
  readonly error?: string;
}

export interface ProviderCatalogItem {
  readonly key: string;
  readonly providerId: string;
  readonly label: string;
  readonly source: "runtime" | "plugin";
  readonly runtimeId?: string;
  readonly runtimeLabel?: string;
  readonly accountSignIn?: boolean;
  readonly requiresApiKey?: boolean;
  readonly added: boolean;
  readonly pluginId?: string;
}

export interface ProviderCatalogResult {
  readonly items: readonly ProviderCatalogItem[];
}

export interface AttachProviderInput {
  readonly key: string;
  readonly apiKey?: string;
}

export interface DetachProviderInput {
  readonly key: string;
}

export interface DetachProviderResult {
  readonly ok: true;
  readonly key: string;
  readonly removed: boolean;
}

export interface ModelListEntry extends ModelInfo {
  readonly ref: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly source: ModelProviderSource;
  readonly runtimeId?: string;
  readonly available: boolean;
  readonly stale?: boolean;
  readonly unavailableReason?: string;
  /** Disabled individually in `models.disabledModels` while its provider stays enabled. */
  readonly disabled?: boolean;
}

export const SYSTEM_MODEL_ROLE_NAMES = [
  "default",
  "fast",
  "smol",
  "strong",
  "vision",
  "secretary",
] as const;

export interface TierView {
  readonly tier: ModelTier;
  readonly configured?: string;
  readonly model?: ModelInfo;
  readonly thinkingLevel?: ThinkingLevel;
  readonly available: boolean;
  /** "unconfigured" when unset or when the mapped model disappeared. */
  readonly status: "ok" | "unconfigured";
  readonly missingModel?: string;
  readonly source?: ConfigLayer;
  readonly definedScopes?: readonly WritableConfigScope[];
  readonly hasCompatFallback?: boolean;
}

export interface ModelRoleView {
  readonly name: string;
  readonly model: string;
  readonly label?: string;
  readonly resolvedModel?: ModelRef;
  readonly resolvedModelDisplayName?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly available: boolean;
  readonly builtin: boolean;
  readonly reserved?: boolean;
  readonly systemSlot?: boolean;
  readonly source?: ConfigLayer;
  readonly definedScopes?: readonly WritableConfigScope[];
  readonly hasCompatFallback?: boolean;
  /** Ordered backup models (`retry.fallbackChains.<name>`) tried when this role's model fails. */
  readonly fallbacks: readonly ModelRoleFallbackView[];
  /** Active cooldown or manual pause affecting this role's primary model, if any. */
  readonly health?: ModelHealthEntry;
  /** Warning when all backup models in this role's chain share the same provider as the primary. */
  readonly fallbackWarning?: string;
}

export interface ModelRoleFallbackView {
  /** Configured entry, `provider/model[:thinkingLevel]`. */
  readonly model: string;
  readonly available: boolean;
  readonly health?: ModelHealthEntry;
}

/** One usable backup model for a role, in chain order. */
export interface RoleFallbackCandidate {
  readonly spec: string;
  readonly model: ModelRef;
  /** Explicit `:thinkingLevel` suffix; absent means "inherit the failed turn's level". */
  readonly thinkingLevel?: ThinkingLevel;
}

export interface ResolvedModelSpecResult {
  readonly model?: ModelRef;
  readonly thinkingLevel?: ThinkingLevel;
  readonly label?: string;
  readonly matchedSpec?: string;
}

export interface LeadCandidateView {
  readonly model: string;
  readonly when?: string;
  /** Toggle: when false the candidate is skipped for pre-matching and fallback; legacy data without the field defaults to true. */
  readonly enabled: boolean;
  readonly resolvedModel?: ModelRef;
  readonly resolvedModelDisplayName?: string;
  readonly thinkingLevel?: ThinkingLevel;
  /** Model is listed and its provider has not hit a hard quota. */
  readonly available: boolean;
  /** Provider or model hit a hard quota / cooldown; the candidate is skipped until recovery. */
  readonly quotaExhausted?: boolean;
  /** Active cooldown or manual pause details, if any. */
  readonly health?: ModelHealthEntry;
  /** Own backup models (`session.leadCandidates[].fallbacks`) with availability. */
  readonly fallbacks?: readonly {
    readonly model: string;
    readonly available: boolean;
    readonly health?: ModelHealthEntry;
  }[];
  /** Warning when all backup models in this candidate's chain share the same provider as the candidate. */
  readonly fallbackWarning?: string;
}

export interface LeadCandidatesView {
  readonly candidates: readonly LeadCandidateView[];
  readonly source: ConfigLayer;
  readonly definedScopes: readonly WritableConfigScope[];
  readonly routerRole: string;
  /** Explicitly configured matcher model (`session.leadRouter.model`), if set; unset follows `fast`. */
  readonly routerConfiguredModel?: string;
  readonly routerModel?: string;
  readonly routerModelDisplayName?: string;
  readonly routerThinkingLevel?: ThinkingLevel;
  readonly routerAvailable: boolean;
  readonly routerTimeoutMs: number;
}

export interface AddManualProviderInput {
  readonly id: string;
  readonly label?: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly models?: readonly ModelInfo[];
}

export interface UpdateManualProviderInput {
  readonly id: string;
  readonly label?: string;
  readonly api?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly enabled?: boolean;
  readonly models?: readonly ModelInfo[];
}

export interface UpdateModelInput {
  /** `provider/model` reference of a manually added provider's model. */
  readonly ref: string;
  /** Context window in tokens; 0 removes the user-set value. */
  readonly contextWindow?: number;
  /** Selectable thinking levels; an empty list removes the user-set value. */
  readonly reasoningLevels?: readonly string[];
}

export interface ValidateProviderInput {
  readonly api: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
}

export interface ValidateProviderResult {
  readonly ok: boolean;
  readonly status: ProviderStatus;
  readonly error?: string;
  readonly models?: readonly ModelInfo[];
}

export interface CustomModelsPluginService {
  reload(): void;
}

export interface ModelServiceOptions {
  readonly runtimeServiceName?: string;
  readonly configStore?: MiraConfigStore;
  readonly secrets?: SecretService;
  readonly fetchImpl?: typeof fetch;
  readonly openExternalUrl?: (url: string) => void | Promise<void>;
}

interface ProviderRuntimeState {
  status: ProviderStatus;
  statusReason?: string;
  statusCode?: ProviderStatusCode;
  statusRuntimeId?: string;
  stale: boolean;
  cachedModels: ModelInfo[];
  /** Whether cachedModels came from a completed model-list fetch or static seed. */
  modelsLoaded: boolean;
  refreshing?: boolean;
  disposable?: Disposable;
  registeredOwner?: string;
  registeredProvider?: ModelProvider;
  registeredRuntimeKey?: string;
  lastRecoverAt?: number;
}

/** Minimum gap between background runtime re-registrations for one provider. */
const PROVIDER_RECOVER_INTERVAL_MS = 30_000;

interface InFlightProviderLogin {
  readonly controller: AbortController;
  readonly promise: Promise<
    RuntimeModelProviderLoginResult & { readonly authorizationUrl?: string }
  >;
  authorizationUrl?: string;
}

export function parseModelRefString(raw: string): ModelRef {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slash),
      id: trimmed.slice(slash + 1),
    };
  }
  return { id: trimmed };
}

export function formatModelRefString(ref: ModelRef): string {
  return ref.provider ? `${ref.provider}/${ref.id}` : ref.id;
}

/**
 * Applies `modelRoleOrder`: listed roles first in that order, the rest keep their
 * existing relative order after them. Unknown or duplicate names are ignored.
 */
export function sortModelRolesByOrder<T extends { readonly name: string }>(
  roles: readonly T[],
  order: readonly string[],
): T[] {
  if (order.length === 0) return [...roles];
  const rank = new Map<string, number>();
  for (const name of order) {
    if (!rank.has(name)) rank.set(name, rank.size);
  }
  return roles
    .map((role, index) => ({ role, index, rank: rank.get(role.name) }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
      if (a.rank !== undefined) return -1;
      if (b.rank !== undefined) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.role);
}

function isAuthErrorMessage(msg: string): boolean {
  return /\b(401|403|unauthorized|invalid.?api.?key|forbidden|auth)/i.test(msg);
}

export interface ProviderQuotaExhaustion {
  readonly reason: string;
  /** Epoch ms after which the provider is tried again. */
  readonly until: number;
}

export class ModelService {
  private readonly kernel: Kernel;
  private readonly runtimeServiceName: string;
  readonly configStore: MiraConfigStore;
  readonly secrets: SecretService;
  private readonly fetchImpl: typeof fetch;
  private readonly openExternalUrl: (url: string) => void | Promise<void>;
  private readonly states = new Map<string, ProviderRuntimeState>();
  private readonly usageCache = new Map<
    string,
    { readonly at: number; readonly report: ModelUsageReport | null }
  >();
  private readonly unsubContributions: () => void;
  private readonly inFlightLogins = new Map<string, InFlightProviderLogin>();
  private readonly emittedFallbackWarnings = new Set<string>();
  /** Global provider/model cooldown, circuit-breaker, and manual pause registry. */
  readonly health: ModelHealthRegistry;

  constructor(kernel: Kernel, options: ModelServiceOptions = {}) {
    this.kernel = kernel;
    this.runtimeServiceName = options.runtimeServiceName ?? "runtime";
    this.configStore =
      options.configStore ??
      kernel.services.tryGet<MiraConfigStore>("mira.config.store") ??
      new MiraConfigStore();
    this.secrets =
      options.secrets ??
      kernel.services.tryGet<SecretService>("secrets") ??
      createSecretService();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.openExternalUrl = options.openExternalUrl ?? openSystemBrowserUrl;
    this.health = new ModelHealthRegistry({
      store: kernel.services.tryGet<Store>("store"),
      onChange: (entries) => {
        this.kernel.events.emit(MODEL_HEALTH_UPDATED_TOPIC, { entries });
        this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
          reason: "model.health.updated",
        });
      },
    });
    void this.ensureHealthLoaded();

    if (!kernel.services.has("secrets")) {
      kernel.services.register("secrets", this.secrets);
    }
    if (!kernel.services.has("mira.config.store")) {
      kernel.services.register("mira.config.store", this.configStore);
    }
    if (!kernel.services.has("models")) {
      kernel.services.register("models", this);
    }

    this.unsubContributions = kernel.contributions.onChange((point) => {
      if (point === MODEL_PROVIDER_POINT || point === RUNTIME_POINT) {
        this.syncProviders();
      }
    });
  }

  dispose(): void {
    this.unsubContributions();
    for (const entry of this.inFlightLogins.values()) {
      entry.controller.abort();
    }
    this.inFlightLogins.clear();
    for (const state of this.states.values()) {
      state.disposable?.dispose();
      state.disposable = undefined;
    }
    this.states.clear();
    this.usageCache.clear();
  }

  listRuntimes(): readonly AgentRuntime[] {
    const byId = new Map<string, AgentRuntime>();
    for (const rt of this.kernel.contributions.getAll<AgentRuntime>(RUNTIME_POINT)) {
      if (rt && typeof rt.id === "string" && rt.id.trim().length > 0) {
        byId.set(rt.id, rt);
      }
    }
    const fallback = this.kernel.services.tryGet<AgentRuntime>(
      this.runtimeServiceName,
    );
    if (fallback && !byId.has(fallback.id)) {
      byId.set(fallback.id, fallback);
    }
    return [...byId.values()];
  }

  private tryGetRuntime(): AgentRuntime | undefined {
    const all = this.listRuntimes();
    if (all.length === 0) {
      return undefined;
    }
    const configured = this.configStore.read().runtime?.trim();
    if (configured) {
      const exact = all.find((rt) => rt.id === configured);
      if (exact) {
        return exact;
      }
    }
    return all[0];
  }

  private getRuntime(): AgentRuntime {
    const rt = this.tryGetRuntime();
    if (!rt) {
      return this.kernel.services.get<AgentRuntime>(this.runtimeServiceName);
    }
    return rt;
  }

  private buildDisabledProviderSet(
    cfg?: ReturnType<MiraConfigStore["read"]>,
  ): Set<string> {
    const resolved = cfg ?? this.configStore.read();
    const disabled = new Set<string>(resolved.models?.disabledProviders ?? []);
    if (resolved.models?.providers) {
      for (const p of resolved.models.providers) {
        if (p.enabled === false) {
          disabled.add(p.id);
        }
      }
    }
    return disabled;
  }

  private isProviderEnabled(providerId: string, disabledSet?: ReadonlySet<string>): boolean {
    if (disabledSet) {
      return !disabledSet.has(providerId);
    }
    return !this.buildDisabledProviderSet().has(providerId);
  }

  private buildDisabledModelSet(cfg?: MiraConfig): Set<string> {
    const resolved = cfg ?? this.configStore.read();
    return new Set(
      (resolved.models?.disabledModels ?? [])
        .map((ref) => ref.trim())
        .filter((ref) => ref.length > 0),
    );
  }

  private providerKeyOf(provider: ModelProvider): string {
    if (provider.key && provider.key.trim().length > 0) {
      return provider.key.trim();
    }
    const source: ModelProviderSource = provider.source ?? "plugin";
    if (source === "runtime") {
      const rtId = provider.runtimeId ?? this.tryGetRuntime()?.id ?? "pi";
      const rawId = provider.rawProviderId ?? provider.id;
      return `runtime:${rtId}/${rawId}`;
    }
    return provider.id;
  }

  private isProviderEntryEnabled(
    provider: ModelProvider,
    disabledSet?: ReadonlySet<string>,
  ): boolean {
    const resolved = disabledSet ?? this.buildDisabledProviderSet();
    return !resolved.has(provider.id) && !resolved.has(this.providerKeyOf(provider));
  }

  private isProviderAdded(
    provider: ModelProvider,
    addedSet: ReadonlySet<string> | undefined,
  ): boolean {
    const source: ModelProviderSource = provider.source ?? "plugin";
    if (source === "manual") {
      return true;
    }
    if (addedSet === undefined) {
      return true;
    }
    return addedSet.has(this.providerKeyOf(provider));
  }

  private runtimeSupportsExternalProviders(
    runtime: AgentRuntime | undefined,
  ): runtime is AgentRuntime {
    return Boolean(
      runtime &&
        runtime.capabilities().modelProviders &&
        typeof runtime.registerModelProvider === "function",
    );
  }

  /**
   * Resolves the single authoritative runtime for a model provider so `listModels()`
   * and `assertModelAvailable()` always consult the exact same runtime.
   *
   * - Runtime-native providers (`source === "runtime"`) belong to their owning runtime.
   * - External providers (`plugin` / `manual`) belong to `filterRuntime` when explicitly
   *   requested, otherwise the active `primaryRuntime` (if it supports external providers),
   *   falling back to the first provider-capable runtime only when no primary runtime exists.
   */
  private resolveEffectiveRuntimeForProvider(
    provider: ModelProvider,
    allRuntimes: readonly AgentRuntime[],
    primaryRuntime: AgentRuntime | undefined,
    filterRuntime?: AgentRuntime,
  ): AgentRuntime | undefined {
    const source: ModelProviderSource = provider.source ?? "plugin";
    if (source === "runtime") {
      return this.resolveRuntimeForProvider(provider, allRuntimes);
    }
    if (filterRuntime) {
      return filterRuntime;
    }
    if (primaryRuntime && this.runtimeSupportsExternalProviders(primaryRuntime)) {
      return primaryRuntime;
    }
    return allRuntimes.find((rt) => this.runtimeSupportsExternalProviders(rt));
  }

  /**
   * Resolves which runtime should execute a given `ModelRef`.
   *
   * - Runtime-native providers (`source === "runtime"`) always route to their owning runtime.
   * - External providers (`plugin` / `manual`) prefer `preferredRuntimeId` when that runtime
   *   supports external providers, otherwise fall back to the active primary runtime or the
   *   first installed runtime with `capabilities().modelProviders !== false`.
   */
  resolveRuntimeIdForModel(
    model: ModelRef,
    preferredRuntimeId?: string,
  ): string | undefined {
    const allRuntimes = this.listRuntimes();
    if (allRuntimes.length === 0) {
      return preferredRuntimeId?.trim() || undefined;
    }
    const providerId = model.provider?.trim();
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    const matched = providerId
      ? entries.find((e) => e.item.id === providerId)?.item
      : undefined;

    if (matched) {
      const source: ModelProviderSource = matched.source ?? "plugin";
      if (source === "runtime") {
        const owning = this.resolveRuntimeForProvider(matched, allRuntimes);
        return owning?.id ?? matched.runtimeId?.trim() ?? preferredRuntimeId?.trim();
      }
    } else if (providerId) {
      const colonIdx = providerId.indexOf(":");
      if (colonIdx > 0) {
        const prefixRuntimeId = providerId.slice(0, colonIdx).trim();
        if (allRuntimes.some((rt) => rt.id === prefixRuntimeId)) {
          return prefixRuntimeId;
        }
      }
    }

    const preferredId = preferredRuntimeId?.trim();
    if (preferredId) {
      const preferred = allRuntimes.find((rt) => rt.id === preferredId);
      if (preferred && this.runtimeSupportsExternalProviders(preferred)) {
        return preferred.id;
      }
    }

    const primary = this.tryGetRuntime();
    const primaryId = primary?.id;
    if (primary && this.runtimeSupportsExternalProviders(primary)) {
      return primary.id;
    }

    const externalCapable: AgentRuntime | undefined =
      allRuntimes.find((rt) => this.runtimeSupportsExternalProviders(rt)) ??
      allRuntimes.find((rt) => rt.capabilities().modelProviders !== false);
    return externalCapable?.id ?? primaryId ?? preferredId;
  }

  private resolveRuntimeForProvider(
    provider: ModelProvider,
    allRuntimes?: readonly AgentRuntime[],
  ): AgentRuntime | undefined {
    const declaredRuntimeId = provider.runtimeId?.trim();
    if (declaredRuntimeId) {
      const list = allRuntimes ?? this.listRuntimes();
      return list.find((rt) => rt.id === declaredRuntimeId);
    }
    return this.tryGetRuntime();
  }

  private providerHasRuntimeCredentials(
    provider: ModelProvider,
    allRuntimes?: readonly AgentRuntime[],
  ): boolean {
    const rt = this.resolveRuntimeForProvider(provider, allRuntimes);
    const rawId = provider.rawProviderId ?? provider.id;
    if (typeof rt?.hasModelProviderAuth === "function") {
      return rt.hasModelProviderAuth(rawId);
    }
    if (provider.hasCredentials !== undefined) {
      return provider.hasCredentials === true;
    }
    return (provider.models?.length ?? 0) > 0;
  }

  private ensureAddedProvidersMigrated(
    entries?: ReadonlyArray<{ readonly owner: string; readonly item: ModelProvider }>,
    forcePersist = false,
  ): ReadonlySet<string> | undefined {
    const cfg = this.configStore.read();
    if (cfg.models?.addedProviders !== undefined) {
      return new Set(cfg.models.addedProviders);
    }
    const resolvedEntries =
      entries ??
      this.kernel.contributions.getEntries<ModelProvider>(MODEL_PROVIDER_POINT);
    const hasNonManual = resolvedEntries.some(
      (e) => (e.item.source ?? "plugin") !== "manual",
    );
    if (!forcePersist && !hasNonManual) {
      return undefined;
    }
    const disabledSet = this.buildDisabledProviderSet(cfg);
    const allRuntimes = this.listRuntimes();
    const seeded: string[] = [];
    const seen = new Set<string>();
    for (const { item: provider } of resolvedEntries) {
      const source: ModelProviderSource = provider.source ?? "plugin";
      if (source === "manual") {
        continue;
      }
      if (!this.isProviderEntryEnabled(provider, disabledSet)) {
        continue;
      }
      const key = this.providerKeyOf(provider);
      if (seen.has(key)) {
        continue;
      }
      if (source === "plugin") {
        seen.add(key);
        seeded.push(key);
      } else if (
        source === "runtime" &&
        this.providerHasRuntimeCredentials(provider, allRuntimes)
      ) {
        seen.add(key);
        seeded.push(key);
      }
    }
    this.configStore.update((current) => {
      if (current.models?.addedProviders !== undefined) {
        return current;
      }
      return {
        ...current,
        models: {
          ...current.models,
          addedProviders: seeded,
        },
      };
    });
    const seededSet = new Set(seeded);
    const needsResync = resolvedEntries.some(({ item }) => {
      const source = item.source ?? "plugin";
      return (
        source === "plugin" &&
        !seededSet.has(this.providerKeyOf(item)) &&
        Boolean(this.states.get(item.id)?.disposable)
      );
    });
    if (needsResync) {
      this.syncProviders();
    }
    return seededSet;
  }

  private async refreshRuntimeBridge(): Promise<void> {
    const bridge = this.kernel.services.tryGet<{ refresh(): Promise<void> }>(
      "models.runtimeBridge",
    );
    if (bridge && typeof bridge.refresh === "function") {
      await bridge.refresh();
    }
  }

  private getOrCreateState(providerId: string): ProviderRuntimeState {
    let state = this.states.get(providerId);
    if (!state) {
      state = {
        status: "ok",
        stale: false,
        cachedModels: [],
        modelsLoaded: false,
      };
      this.states.set(providerId, state);
    }
    return state;
  }

  /**
   * Reconciles all contributed `model.provider` entries with the active runtime.
   */
  syncProviders(): void {
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    const allRuntimes = this.listRuntimes();
    const providerRuntimes = allRuntimes.filter(
      (rt) =>
        rt.capabilities().modelProviders &&
        typeof rt.registerModelProvider === "function",
    );
    const runtime = this.tryGetRuntime();
    const supportsExternalProviders = providerRuntimes.length > 0;
    const runtimeKey = providerRuntimes.map((rt) => rt.id).join(",");

    const activeIds = new Set<string>();
    const cfg = this.configStore.read();
    const disabledProviders = this.buildDisabledProviderSet(cfg);
    const addedSet =
      cfg.models?.addedProviders !== undefined
        ? new Set(cfg.models.addedProviders)
        : undefined;

    for (const { owner, item: provider } of entries) {
      activeIds.add(provider.id);
      const state = this.getOrCreateState(provider.id);
      const source: ModelProviderSource = provider.source ?? "plugin";
      const enabled = this.isProviderEntryEnabled(provider, disabledProviders);
      const added = this.isProviderAdded(provider, addedSet);
      // Seed cache from static models if cache is empty.
      if (state.cachedModels.length === 0 && provider.models?.length) {
        state.cachedModels = this.completeModels(provider, provider.models);
        state.modelsLoaded = true;
      }

      if (source === "runtime") {
        // Runtime-native providers are already in the runtime; never re-register them.
        state.disposable?.dispose();
        state.disposable = undefined;
        state.registeredProvider = undefined;
        state.registeredRuntimeKey = undefined;
        state.status = "ok";
        state.statusReason = undefined;
        continue;
      }

      if (!supportsExternalProviders) {
        state.disposable?.dispose();
        state.disposable = undefined;
        state.registeredProvider = undefined;
        state.registeredRuntimeKey = undefined;
        state.status = "unsupported";
        state.statusCode = runtime
          ? "runtime_unsupported"
          : "no_active_runtime";
        state.statusRuntimeId = runtime?.id;
        state.statusReason = runtime
          ? `Runtime "${runtime.id}" does not support external model providers`
          : "No active runtime available";
        continue;
      }

      if (!enabled || !added) {
        state.disposable?.dispose();
        state.disposable = undefined;
        state.registeredProvider = undefined;
        state.registeredRuntimeKey = undefined;
        if (state.status === "unsupported") {
          state.status = "ok";
          state.statusReason = undefined;
          state.statusCode = undefined;
          state.statusRuntimeId = undefined;
        }
        continue;
      }

      // Skip redundant dispose + re-register when provider reference, owner, and runtimes are unchanged.
      if (
        state.disposable &&
        state.registeredProvider === provider &&
        state.registeredOwner === owner &&
        state.registeredRuntimeKey === runtimeKey
      ) {
        continue;
      }

      // Register (or re-register) with the runtime via a resilient wrapper.
      state.disposable?.dispose();
      state.status = state.stale ? "offline" : "ok";
      if (!state.stale) {
        state.statusReason = undefined;
        state.statusCode = undefined;
      }

      const wrapped: ModelProvider = {
        id: provider.id,
        label: provider.label,
        api: provider.api,
        baseUrl: provider.baseUrl,
        ...(provider.requiresApiKey !== undefined
          ? { requiresApiKey: provider.requiresApiKey }
          : {}),
        ...(provider.sessionAffinity !== undefined
          ? { sessionAffinity: provider.sessionAffinity }
          : {}),
        ...(provider.models
          ? { models: this.completeModels(provider, provider.models) }
          : {}),
        apiKey: () => provider.apiKey(),
        ...(provider.headers ? { headers: () => provider.headers!() } : {}),
        ...(provider.listModels
          ? {
              listModels: async () => {
                try {
                  const fetched = await provider.listModels!();
                  const normalized = this.completeModels(provider, fetched);
                  state.cachedModels = normalized;
                  state.modelsLoaded = true;
                  state.status = "ok";
                  state.statusReason = undefined;
                  state.statusCode = undefined;
                  state.stale = false;
                  return normalized;
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  state.status = isAuthErrorMessage(msg)
                    ? "auth_error"
                    : "offline";
                  state.statusReason = msg;
                  state.statusCode = extractProviderStatusCode(err);
                  state.stale = true;
                  return state.cachedModels;
                }
              },
            }
          : {}),
      };

      const disposables = providerRuntimes.map((rt) =>
        rt.registerModelProvider!(wrapped, `mira:${owner}`),
      );
      state.disposable = {
        dispose: () => {
          for (const d of disposables) {
            d.dispose();
          }
        },
      };
      state.registeredOwner = owner;
      state.registeredProvider = provider;
      state.registeredRuntimeKey = runtimeKey;

      if (provider.listModels && state.cachedModels.length === 0 && !state.refreshing) {
        void this.refreshProvider(provider.id).catch(() => {});
      }
    }

    // Dispose any previously registered providers that were removed.
    for (const [id, state] of this.states) {
      if (!activeIds.has(id)) {
        state.disposable?.dispose();
        state.disposable = undefined;
        this.states.delete(id);
      }
    }

    this.kernel.events.emit(MODEL_UPDATED_TOPIC, { reason: "providers.synced" });
  }

  supportedApis(): readonly string[] {
    const runtime = this.tryGetRuntime();
    return runtime ? runtime.supportedApis() : [];
  }

  private hasModelIdChanges(
    previous: readonly ModelInfo[],
    next: readonly ModelInfo[],
    hadLoadedModels: boolean,
  ): boolean {
    if (!hadLoadedModels && previous.length === 0) {
      return false;
    }
    if (previous.length !== next.length) {
      return true;
    }
    const previousIds = new Set(previous.map((m) => m.id));
    const nextIds = new Set(next.map((m) => m.id));
    if (previousIds.size !== nextIds.size) {
      return true;
    }
    for (const id of previousIds) {
      if (!nextIds.has(id)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Applies a freshly fetched dynamic model list and re-registers the provider
   * with the runtime whenever model IDs changed or the cache was stale. The
   * runtime only discovers `listModels()` output at registration time, so
   * without re-registering a changed catalog stays invisible to sessions.
   */
  private applyRefreshedModels(
    state: ProviderRuntimeState,
    provider: ModelProvider,
    models: readonly ModelInfo[],
    wasStale: boolean,
  ): boolean {
    const normalized = this.completeModels(provider, models);
    const modelIdsChanged = this.hasModelIdChanges(
      state.cachedModels,
      normalized,
      state.modelsLoaded,
    );
    state.cachedModels = normalized;
    state.modelsLoaded = true;
    state.status = "ok";
    state.statusReason = undefined;
    state.statusCode = undefined;
    state.stale = false;
    if (wasStale || modelIdsChanged) {
      this.reregisterWithRuntime(state);
    }
    return modelIdsChanged;
  }

  /**
   * Refreshes dynamic model lists for enabled providers without blocking others on failure.
   */
  async refreshProvider(providerId: string): Promise<ProviderRefreshResult> {
    // Hooks may re-register the provider, so look it up only after they finish.
    for (const { owner, item } of this.kernel.contributions.getEntries<ModelProviderRefreshHook>(
      MODEL_PROVIDER_REFRESH_HOOK_POINT,
    )) {
      try {
        await item.beforeRefresh(providerId);
      } catch (err) {
        console.warn(`[models] Refresh hook from "${owner}" failed for "${providerId}":`, err);
      }
    }
    const entry = this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .find((e) => e.item.id === providerId);
    if (!entry) {
      throw new AppError(
        "MODEL_PROVIDER_NOT_FOUND",
        -32004,
        `Model provider "${providerId}" not found`,
        { providerId },
      );
    }
    const provider = entry.item;
    const state = this.getOrCreateState(provider.id);
    if (!provider.listModels) {
      if (provider.models) {
        state.cachedModels = this.completeModels(provider, provider.models);
        state.modelsLoaded = true;
      }
      return {
        ok: true,
        providerId: provider.id,
        status: state.status,
        stale: state.stale,
        modelCount: state.cachedModels.length,
        modelIdsChanged: false,
      };
    }
    state.refreshing = true;
    const wasStale = state.stale;
    let result: ProviderRefreshResult;
    try {
      const fetched = await provider.listModels();
      const modelIdsChanged = this.applyRefreshedModels(
        state,
        provider,
        fetched,
        wasStale,
      );
      result = {
        ok: true,
        providerId: provider.id,
        status: state.status,
        stale: state.stale,
        modelCount: state.cachedModels.length,
        modelIdsChanged,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.status = isAuthErrorMessage(msg) ? "auth_error" : "offline";
      state.statusReason = msg;
      state.statusCode = extractProviderStatusCode(err);
      state.stale = true;
      result = {
        ok: false,
        providerId: provider.id,
        status: state.status,
        stale: state.stale,
        modelCount: state.cachedModels.length,
        modelIdsChanged: false,
        error: msg,
      };
    } finally {
      state.refreshing = false;
    }
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
      reason: "provider.refreshed",
      providerId,
    });
    return result;
  }

  /**
   * The runtime discovers dynamic models only at registration time. When that first
   * discovery failed (e.g. provider started after Core), a later successful probe must
   * re-register so the runtime picks the models up; otherwise they stay unavailable.
   */
  private reregisterWithRuntime(state: ProviderRuntimeState): void {
    if (!state.disposable) {
      return;
    }
    state.disposable.dispose();
    state.disposable = undefined;
    state.registeredProvider = undefined;
    this.syncProviders();
  }

  /** Background self-heal when Mira has cached models but the runtime lists none. */
  private recoverProvider(providerId: string, state: ProviderRuntimeState): void {
    const now = Date.now();
    if (
      state.refreshing ||
      (state.lastRecoverAt !== undefined &&
        now - state.lastRecoverAt < PROVIDER_RECOVER_INTERVAL_MS)
    ) {
      return;
    }
    state.lastRecoverAt = now;
    const wasStale = state.stale;
    void this.refreshProvider(providerId)
      .then(() => {
        // A stale→ok refresh already re-registered.
        if (!wasStale && !state.stale) {
          this.reregisterWithRuntime(state);
        }
      })
      .catch(() => {});
  }

  async refreshAllProviders(): Promise<void> {
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    const cfg = this.configStore.read();
    const disabledSet = this.buildDisabledProviderSet(cfg);
    const addedSet =
      cfg.models?.addedProviders !== undefined
        ? new Set(cfg.models.addedProviders)
        : undefined;
    await Promise.allSettled(
      entries
        .filter(
          (e) =>
            this.isProviderAdded(e.item, addedSet) &&
            this.isProviderEntryEnabled(e.item, disabledSet) &&
            e.item.listModels,
        )
        .map((e) => this.refreshProvider(e.item.id)),
    );
  }

  async catalogProviders(): Promise<ProviderCatalogResult> {
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    const addedSet =
      this.ensureAddedProvidersMigrated(entries) ?? new Set<string>();
    const defaultRuntimeId = this.tryGetRuntime()?.id;
    const items: ProviderCatalogItem[] = [];

    for (const { owner, item: provider } of entries) {
      const source: ModelProviderSource = provider.source ?? "plugin";
      if (source === "manual") {
        continue;
      }
      const key = this.providerKeyOf(provider);
      if (source === "runtime") {
        const runtimeId = provider.runtimeId ?? defaultRuntimeId;
        const runtimeLabel =
          provider.runtimeLabel ?? provider.sourceLabel ?? runtimeId;
        items.push({
          key,
          providerId: provider.id,
          label: provider.label,
          source: "runtime",
          ...(runtimeId ? { runtimeId } : {}),
          ...(runtimeLabel ? { runtimeLabel } : {}),
          ...(provider.accountSignIn !== undefined
            ? { accountSignIn: Boolean(provider.accountSignIn) }
            : {}),
          ...(provider.requiresApiKey !== undefined
            ? { requiresApiKey: Boolean(provider.requiresApiKey) }
            : {}),
          added: addedSet.has(key),
        });
      } else {
        items.push({
          key,
          providerId: provider.id,
          label: provider.label,
          source: "plugin",
          ...(provider.accountSignIn !== undefined
            ? { accountSignIn: Boolean(provider.accountSignIn) }
            : {}),
          ...(provider.requiresApiKey !== undefined
            ? { requiresApiKey: Boolean(provider.requiresApiKey) }
            : {}),
          added: addedSet.has(key),
          pluginId: owner,
        });
      }
    }

    return { items };
  }

  async attachProvider(input: AttachProviderInput): Promise<ProviderView> {
    const key = input.key.trim();
    if (!key) {
      throw new Error("Provider key must be non-empty");
    }
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    this.ensureAddedProvidersMigrated(entries, true);

    const matchedEntry = entries.find(
      (e) =>
        (e.item.source ?? "plugin") !== "manual" &&
        this.providerKeyOf(e.item) === key,
    );
    if (!matchedEntry) {
      throw new Error(`Unknown model provider key "${key}"`);
    }
    const provider = matchedEntry.item;
    const source: ModelProviderSource = provider.source ?? "plugin";
    const trimmedApiKey = input.apiKey?.trim();

    if (trimmedApiKey && trimmedApiKey.length > 0) {
      if (source === "runtime") {
        const targetRuntime = this.resolveRuntimeForProvider(provider);
        if (typeof targetRuntime?.setModelProviderApiKey !== "function") {
          throw new AppError(
            "CAPABILITY_UNSUPPORTED",
            -32004,
            `Runtime "${targetRuntime?.id ?? "unknown"}" does not support storing model provider API keys`,
          );
        }
        await targetRuntime.setModelProviderApiKey(
          provider.rawProviderId ?? provider.id,
          trimmedApiKey,
        );
        await this.refreshRuntimeBridge();
        this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
          reason: "provider.auth",
          providerId: provider.id,
          key,
        });
      } else {
        await this.secrets.set(provider.id, trimmedApiKey);
      }
    }

    this.configStore.update((current) => {
      const prevAdded = current.models?.addedProviders ?? [];
      const nextAdded = prevAdded.includes(key)
        ? [...prevAdded]
        : [...prevAdded, key];
      const nextDisabled = (current.models?.disabledProviders ?? []).filter(
        (d) => d !== provider.id && d !== key,
      );
      return {
        ...current,
        models: {
          ...current.models,
          addedProviders: nextAdded,
          disabledProviders: nextDisabled,
        },
      };
    });

    this.syncProviders();
    if (source === "plugin" && provider.listModels) {
      await this.refreshProvider(provider.id).catch(() => {});
    }
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
      reason: "provider.attached",
      key,
      providerId: provider.id,
    });

    const views = await this.listProviders();
    const found = views.find((v) => v.key === key || v.id === provider.id);
    if (!found) {
      throw new Error(`Provider "${key}" was attached but not found in provider list`);
    }
    return found;
  }

  async detachProvider(input: DetachProviderInput): Promise<DetachProviderResult> {
    const key = input.key.trim();
    if (!key) {
      throw new Error("Provider key must be non-empty");
    }
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    this.ensureAddedProvidersMigrated(entries, true);

    const manualEntry = entries.find(
      (e) =>
        (e.item.source ?? "plugin") === "manual" &&
        (e.item.id === key || this.providerKeyOf(e.item) === key),
    );
    if (manualEntry) {
      throw new Error(
        `Manual provider "${key}" must be removed via model.provider.remove`,
      );
    }

    let removed = false;
    this.configStore.update((current) => {
      const prevAdded = current.models?.addedProviders ?? [];
      const nextAdded = prevAdded.filter((k) => k !== key);
      removed = nextAdded.length !== prevAdded.length;
      return {
        ...current,
        models: {
          ...current.models,
          addedProviders: nextAdded,
        },
      };
    });

    this.syncProviders();
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
      reason: "provider.detached",
      key,
    });
    return { ok: true, key, removed };
  }

  async listProviders(): Promise<readonly ProviderView[]> {
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    const addedSet = this.ensureAddedProvidersMigrated(entries);
    const disabledProviders = this.buildDisabledProviderSet();
    const allRuntimes = this.listRuntimes();
    const providerRuntimes = allRuntimes.filter(
      (rt) =>
        rt.capabilities().modelProviders &&
        typeof rt.registerModelProvider === "function",
    );
    const primaryRuntime = this.tryGetRuntime();
    const supportsExternalProviders = providerRuntimes.length > 0;

    const addedEntries = entries.filter(({ item }) =>
      this.isProviderAdded(item, addedSet),
    );

    // Fetch live model counts per needed runtime once.
    const neededRuntimes = new Map<string, AgentRuntime>();
    if (primaryRuntime) {
      neededRuntimes.set(primaryRuntime.id, primaryRuntime);
    }
    for (const { item: provider } of addedEntries) {
      if ((provider.source ?? "plugin") === "runtime") {
        const owningRt = this.resolveRuntimeForProvider(provider, allRuntimes);
        if (owningRt) {
          neededRuntimes.set(owningRt.id, owningRt);
        }
      }
    }

    const runtimeCountByRuntime = new Map<string, Map<string, number>>();
    await Promise.all(
      [...neededRuntimes.values()].map(async (rt) => {
        const models = await rt.listModels().catch(() => []);
        const counts = new Map<string, number>();
        for (const m of models) {
          if (m.provider) {
            counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1);
          }
        }
        runtimeCountByRuntime.set(rt.id, counts);
      }),
    );

    const views: ProviderView[] = [];
    for (const { owner, item: provider } of addedEntries) {
      const state = this.getOrCreateState(provider.id);
      const source: ModelProviderSource = provider.source ?? "plugin";
      const providerKey = this.providerKeyOf(provider);
      const enabled = this.isProviderEntryEnabled(provider, disabledProviders);
      const secretVal = await provider.apiKey().catch(() => undefined);
      const owningRuntime =
        source === "runtime"
          ? this.resolveRuntimeForProvider(provider, allRuntimes)
          : (providerRuntimes[0] ?? primaryRuntime);
      const resolvedRuntimeId =
        source === "runtime"
          ? (provider.runtimeId ?? owningRuntime?.id)
          : undefined;
      const rawProviderId = provider.rawProviderId ?? provider.id;

      let status = state.status;
      let statusReason = state.statusReason ?? provider.statusReason;
      let statusCode = state.statusCode ?? provider.statusCode;
      let statusRuntimeId = state.statusRuntimeId;
      if (source !== "runtime" && !supportsExternalProviders) {
        status = "unsupported";
        statusCode = primaryRuntime ? "runtime_unsupported" : "no_active_runtime";
        statusRuntimeId = primaryRuntime?.id;
        statusReason = primaryRuntime
          ? `Runtime "${primaryRuntime.id}" does not support external model providers`
          : "No active runtime available";
      } else if (status === "ok" && !provider.statusCode) {
        statusCode = undefined;
        statusRuntimeId = undefined;
      }

      const countMap = owningRuntime
        ? runtimeCountByRuntime.get(owningRuntime.id)
        : undefined;
      const lookupProviderId = source === "runtime" ? rawProviderId : provider.id;
      const modelCount =
        countMap?.get(lookupProviderId) ??
        (state.cachedModels.length > 0
          ? state.cachedModels.length
          : provider.models?.length ?? 0);

      const runtimeAuth =
        source === "runtime"
          ? typeof owningRuntime?.hasModelProviderAuth === "function"
            ? owningRuntime.hasModelProviderAuth(rawProviderId)
            : provider.hasCredentials !== undefined
              ? Boolean(provider.hasCredentials)
              : undefined
          : undefined;

      const accountName = runtimeAuth
        ? owningRuntime?.modelProviderAccountName?.(rawProviderId)
        : undefined;

      views.push({
        id: provider.id,
        key: providerKey,
        ...(resolvedRuntimeId ? { runtimeId: resolvedRuntimeId } : {}),
        label: provider.label,
        api: provider.api,
        baseUrl: provider.baseUrl,
        source,
        sourceLabel:
          provider.sourceLabel ??
          (source === "manual" ? "manual" : source === "runtime" ? "runtime" : owner),
        ownerPluginId: owner,
        readOnly: Boolean(provider.readOnly || source === "runtime"),
        enabled,
        status,
        ...(statusReason ? { statusReason } : {}),
        ...(statusCode ? { statusCode } : {}),
        ...(statusRuntimeId ? { statusRuntimeId } : {}),
        stale: state.stale,
        modelCount,
        supportsModelRefresh: typeof provider.listModels === "function",
        hasApiKey: Boolean(secretVal && secretVal.length > 0),
        ...(secretVal && !(await this.secrets.isPersistent(provider.id))
          ? { apiKeyNotPersisted: true }
          : {}),
        accountSignIn: Boolean(provider.accountSignIn),
        ...(runtimeAuth !== undefined ? { runtimeAuth } : {}),
        ...(accountName ? { accountName } : {}),
      });
    }
    return views;
  }

  private resolveRuntimeProviderEntry(providerIdOrKey: string): {
    readonly provider?: ModelProvider;
    readonly viewId: string;
    readonly rawProviderId: string;
    readonly runtime?: AgentRuntime;
  } {
    const matched = this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .find(
        (e) =>
          (e.item.source ?? "plugin") === "runtime" &&
          (e.item.id === providerIdOrKey ||
            this.providerKeyOf(e.item) === providerIdOrKey),
      )?.item;
    if (matched) {
      return {
        provider: matched,
        viewId: matched.id,
        rawProviderId: matched.rawProviderId ?? matched.id,
        runtime: this.resolveRuntimeForProvider(matched),
      };
    }
    return {
      viewId: providerIdOrKey,
      rawProviderId: providerIdOrKey,
      runtime: this.tryGetRuntime(),
    };
  }

  /**
   * Signs in to a runtime model provider through its account flow (e.g. Google
   * AI Ultra plan). Core opens the system browser with the authorization URL;
   * the runtime completes the loopback callback on this machine.
   */
  async loginProvider(params: {
    readonly providerId: string;
    readonly openBrowser?: boolean;
    readonly timeoutMs?: number;
  }): Promise<
    RuntimeModelProviderLoginResult & { readonly authorizationUrl?: string }
  > {
    const { viewId, rawProviderId, runtime } = this.resolveRuntimeProviderEntry(
      params.providerId,
    );
    const existing = this.inFlightLogins.get(viewId);
    if (existing) {
      if (existing.authorizationUrl) {
        this.kernel.events.emit(MODEL_PROVIDER_LOGIN_URL_TOPIC, {
          providerId: viewId,
          url: existing.authorizationUrl,
        });
        if (params.openBrowser !== false) {
          void Promise.resolve(
            this.openExternalUrl(existing.authorizationUrl),
          ).catch(() => undefined);
        }
      }
      return existing.promise;
    }

    if (!runtime?.loginModelProvider) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        "Active runtime does not support model provider sign-in",
      );
    }

    const controller = new AbortController();
    const entry: {
      controller: AbortController;
      promise?: Promise<
        RuntimeModelProviderLoginResult & { readonly authorizationUrl?: string }
      >;
      authorizationUrl?: string;
    } = { controller };

    const runPromise = (async () => {
      try {
        const result = await runtime.loginModelProvider!(rawProviderId, {
          ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}),
          signal: controller.signal,
          onAuthorizationUrl: (url, info) => {
            entry.authorizationUrl = url;
            this.kernel.events.emit(MODEL_PROVIDER_LOGIN_URL_TOPIC, {
              providerId: viewId,
              url,
            });
            if (params.openBrowser !== false && !info?.browserOpened) {
              void Promise.resolve(this.openExternalUrl(url)).catch(
                () => undefined,
              );
            }
          },
          onProgress: (message) => {
            this.kernel.events.emit(MODEL_PROVIDER_LOGIN_PROGRESS_TOPIC, {
              providerId: viewId,
              message,
            });
          },
        });
        await this.refreshRuntimeBridge();
        this.health.clearProviderAutoCooldowns(viewId, ["auth-or-region", "quota-exhausted"]);
        if (rawProviderId && rawProviderId !== viewId) {
          this.health.clearProviderAutoCooldowns(rawProviderId, [
            "auth-or-region",
            "quota-exhausted",
          ]);
        }
        this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
          reason: "provider.auth",
          providerId: viewId,
        });
        return {
          ...result,
          providerId: viewId,
          ...(entry.authorizationUrl
            ? { authorizationUrl: entry.authorizationUrl }
            : {}),
        };
      } catch (err) {
        throw toProviderAuthAppError(err, viewId, runtime.id);
      } finally {
        if (this.inFlightLogins.get(viewId)?.controller === controller) {
          this.inFlightLogins.delete(viewId);
        }
      }
    })();

    this.inFlightLogins.set(viewId, {
      controller,
      promise: runPromise,
      get authorizationUrl() {
        return entry.authorizationUrl;
      },
    });

    return runPromise;
  }

  cancelLoginProvider(providerId: string): { readonly cancelled: boolean } {
    const { viewId } = this.resolveRuntimeProviderEntry(providerId);
    const existing =
      this.inFlightLogins.get(viewId) ?? this.inFlightLogins.get(providerId);
    if (!existing) {
      return { cancelled: false };
    }
    existing.controller.abort();
    this.inFlightLogins.delete(viewId);
    this.inFlightLogins.delete(providerId);
    return { cancelled: true };
  }

  async logoutProvider(
    providerId: string,
  ): Promise<{ readonly removed: boolean }> {
    const { viewId, rawProviderId, runtime } =
      this.resolveRuntimeProviderEntry(providerId);
    if (!runtime?.logoutModelProvider) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        "Active runtime does not support model provider sign-out",
      );
    }
    const result = await runtime
      .logoutModelProvider(rawProviderId)
      .catch((err: unknown) => {
        throw toProviderAuthAppError(err, viewId, runtime.id);
      });
    await this.refreshRuntimeBridge();
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
      reason: "provider.auth",
      providerId: viewId,
    });
    return result;
  }

  /**
   * Resolves a routing-group model (e.g. `magpie/group/team-reviewer`) to its concrete
   * primary target model via the owning provider's `resolveModelTarget` hook, if available.
   * Returns `undefined` when no provider knows the group; a provider error is rethrown
   * with the provider id so callers (cross-vendor verifier check) can report the cause.
   */
  async resolveModelTarget(ref: {
    readonly provider?: string;
    readonly id: string;
  }): Promise<string | undefined> {
    if (!ref.id) return undefined;
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    for (const entry of entries) {
      const provider = entry.item;
      if (ref.provider && provider.id !== ref.provider) continue;
      if (typeof provider.resolveModelTarget === "function") {
        let resolved: string | undefined;
        try {
          resolved = await provider.resolveModelTarget(ref.id);
        } catch (err) {
          throw new Error(
            `Provider "${provider.id}" failed to resolve ${ref.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (typeof resolved === "string" && resolved.trim().length > 0) {
          return resolved.trim();
        }
      }
    }
    return undefined;
  }

  /**
   * Lists models of added + enabled providers with `runtime.listModels()` as the
   * availability truth source, enriched with provider metadata and optional
   * per-session `runtimeId` compatibility filtering.
   */
  async listModels(options?: {
    readonly provider?: string;
    readonly runtimeId?: string;
    readonly includeUnavailable?: boolean;
  }): Promise<readonly ModelListEntry[]> {
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    const addedSet = this.ensureAddedProvidersMigrated(entries);
    const disabledProviders = this.buildDisabledProviderSet();
    const disabledModels = this.buildDisabledModelSet();
    const allRuntimes = this.listRuntimes();
    const primaryRuntime = this.tryGetRuntime();
    const primarySupportsExternal = this.runtimeSupportsExternalProviders(primaryRuntime);
    const providerRuntimes = allRuntimes.filter((rt) =>
      this.runtimeSupportsExternalProviders(rt),
    );
    const filterRuntimeId = options?.runtimeId?.trim() || undefined;
    const filterRuntime = filterRuntimeId
      ? allRuntimes.find((rt) => rt.id === filterRuntimeId)
      : undefined;
    const filterRuntimeSupportsExternal =
      this.runtimeSupportsExternalProviders(filterRuntime);

    const hasRuntimeBridge = entries.some(
      (e) => (e.item.source ?? "plugin") === "runtime",
    );
    const providerMap = new Map<string, { owner: string; provider: ModelProvider }>();
    for (const e of entries) {
      providerMap.set(e.item.id, { owner: e.owner, provider: e.item });
    }

    // Preserve Mira-side ModelInfo metadata (displayName, description, group,
    // owner, inputModalities, reasoningLevels, pricing, etc.) in model.list.
    const miraModelMeta = new Map<string, ModelInfo>();
    for (const e of entries) {
      const state = this.states.get(e.item.id);
      const candidates =
        state && state.cachedModels.length > 0
          ? state.cachedModels
          : e.item.models ?? [];
      for (const cm of candidates) {
        miraModelMeta.set(`${e.item.id}/${cm.id}`, cm);
      }
    }

    // Filter eligible added + enabled (+ runtimeId-compatible) provider entries.
    const eligibleEntries: Array<{
      readonly owner: string;
      readonly provider: ModelProvider;
      readonly source: ModelProviderSource;
      readonly owningRuntime?: AgentRuntime;
      readonly resolvedRuntimeId?: string;
    }> = [];
    const neededRuntimes = new Map<string, AgentRuntime>();

    for (const { owner, item: provider } of entries) {
      const source: ModelProviderSource = provider.source ?? "plugin";
      if (!this.isProviderAdded(provider, addedSet)) {
        continue;
      }
      if (!this.isProviderEntryEnabled(provider, disabledProviders)) {
        continue;
      }
      if (options?.provider && provider.id !== options.provider) {
        continue;
      }
      const owningRuntime = this.resolveEffectiveRuntimeForProvider(
        provider,
        allRuntimes,
        primaryRuntime,
        filterRuntime,
      );
      const resolvedRuntimeId =
        source === "runtime"
          ? (provider.runtimeId ?? owningRuntime?.id)
          : undefined;

      if (filterRuntimeId) {
        if (source === "runtime") {
          if (resolvedRuntimeId !== filterRuntimeId) {
            continue;
          }
        } else if (!filterRuntimeSupportsExternal) {
          continue;
        }
      }

      if (owningRuntime) {
        neededRuntimes.set(owningRuntime.id, owningRuntime);
      }
      eligibleEntries.push({
        owner,
        provider,
        source,
        owningRuntime,
        resolvedRuntimeId,
      });
    }

    if (!hasRuntimeBridge && primaryRuntime) {
      if (!filterRuntimeId || primaryRuntime.id === filterRuntimeId) {
        neededRuntimes.set(primaryRuntime.id, primaryRuntime);
      }
    }

    const liveModelsByRuntime = new Map<string, readonly ModelInfo[]>();
    await Promise.all(
      [...neededRuntimes.values()].map(async (rt) => {
        const models = await rt.listModels();
        liveModelsByRuntime.set(rt.id, models);
      }),
    );

    const result: ModelListEntry[] = [];
    const seen = new Set<string>();

    for (const {
      provider,
      source,
      owningRuntime,
      resolvedRuntimeId,
    } of eligibleEntries) {
      const rawProviderId =
        source === "runtime" ? (provider.rawProviderId ?? provider.id) : provider.id;
      const liveModels = owningRuntime
        ? (liveModelsByRuntime.get(owningRuntime.id) ?? []).filter(
            (m) => (m.provider ?? "default") === rawProviderId,
          )
        : [];
      const state = this.states.get(provider.id);
      const isProviderUnavailable =
        state?.status === "offline" ||
        state?.status === "auth_error" ||
        state?.stale === true;
      const unavailableReason =
        state?.status === "offline" || state?.status === "auth_error"
          ? (state.statusReason ?? `Provider "${provider.label}" is ${state.status}`)
          : state?.stale
            ? (state.statusReason ?? `Provider "${provider.label}" model list is stale`)
            : undefined;
      if (
        liveModels.length === 0 &&
        source !== "runtime" &&
        provider.listModels &&
        state?.disposable
      ) {
        this.recoverProvider(provider.id, state);
      }

      if (isProviderUnavailable && options?.includeUnavailable === false) {
        continue;
      }

      for (const m of liveModels) {
        const ref = `${provider.id}/${m.id}`;
        if (seen.has(ref)) {
          continue;
        }
        const disabled = disabledModels.has(ref);
        if (disabled && options?.includeUnavailable === false) {
          continue;
        }
        seen.add(ref);
        const meta = miraModelMeta.get(ref);
        const { reasoningLevels: runtimeReasoningLevels, ...restRuntimeModel } = m;
        const { reasoningLevels: metaReasoningLevels, ...restMeta } = meta ?? {};
        const authoritativeReasoningLevels =
          source !== "runtime"
            ? metaReasoningLevels
            : (metaReasoningLevels ?? runtimeReasoningLevels);

        result.push({
          ...restMeta,
          ...restRuntimeModel,
          ...(authoritativeReasoningLevels &&
          authoritativeReasoningLevels.length > 0
            ? { reasoningLevels: authoritativeReasoningLevels }
            : {}),
          provider: provider.id,
          ref,
          providerLabel: provider.label,
          source,
          ...(resolvedRuntimeId ? { runtimeId: resolvedRuntimeId } : {}),
          available: !isProviderUnavailable && !disabled,
          ...(state?.stale ? { stale: true } : {}),
          ...(disabled
            ? { disabled: true, unavailableReason: "Model is disabled" }
            : isProviderUnavailable && unavailableReason
              ? { unavailableReason }
              : {}),
        });
      }
    }

    // Minimal unit-test fallback when no runtime bridge (`models-pi`) is registered.
    if (!hasRuntimeBridge && primaryRuntime) {
      if (!filterRuntimeId || primaryRuntime.id === filterRuntimeId) {
        const fallbackLive = liveModelsByRuntime.get(primaryRuntime.id) ?? [];
        for (const m of fallbackLive) {
          const providerId = m.provider ?? "default";
          if (providerMap.has(providerId)) {
            continue;
          }
          if (!this.isProviderEnabled(providerId, disabledProviders)) {
            continue;
          }
          if (options?.provider && providerId !== options.provider) {
            continue;
          }
          const ref = `${providerId}/${m.id}`;
          if (seen.has(ref)) {
            continue;
          }
          const disabled = disabledModels.has(ref);
          if (disabled && options?.includeUnavailable === false) {
            continue;
          }
          seen.add(ref);
          result.push({
            ...m,
            provider: providerId,
            ref,
            providerLabel: providerId,
            source: "runtime",
            runtimeId: primaryRuntime.id,
            available: !disabled,
            ...(disabled
              ? { disabled: true, unavailableReason: "Model is disabled" }
              : {}),
          });
        }
      }
    }

    if (options?.includeUnavailable !== false) {
      const supportsExternal = filterRuntimeId
        ? filterRuntimeSupportsExternal
        : primaryRuntime
          ? primarySupportsExternal
          : providerRuntimes.length > 0;
      const diagRuntime = filterRuntime ?? primaryRuntime;

      for (const {
        provider,
        source,
        owningRuntime,
        resolvedRuntimeId,
      } of eligibleEntries) {
        const state = this.getOrCreateState(provider.id);
        const candidates =
          state.cachedModels.length > 0
            ? state.cachedModels
            : provider.models ?? [];

        let reason: string | undefined;
        if (source === "runtime" && !owningRuntime && provider.runtimeId) {
          reason = `Runtime "${provider.runtimeId}" is not available`;
        } else if (source !== "runtime" && !supportsExternal) {
          reason = diagRuntime
            ? `Runtime "${diagRuntime.id}" does not support external model providers`
            : "No active runtime available";
        } else if (state.status === "offline" || state.status === "auth_error") {
          reason =
            state.statusReason ?? `Provider "${provider.label}" is ${state.status}`;
        } else if (state.stale) {
          reason =
            state.statusReason ?? `Provider "${provider.label}" model list is stale`;
        }

        for (const m of candidates) {
          const ref = `${provider.id}/${m.id}`;
          if (seen.has(ref)) {
            continue;
          }
          seen.add(ref);
          const disabled = disabledModels.has(ref);
          result.push({
            ...m,
            provider: provider.id,
            ref,
            providerLabel: provider.label,
            source,
            ...(resolvedRuntimeId ? { runtimeId: resolvedRuntimeId } : {}),
            available: false,
            ...(state.stale ? { stale: true } : {}),
            ...(disabled
              ? { disabled: true, unavailableReason: "Model is disabled" }
              : reason
                ? { unavailableReason: reason }
                : {}),
          });
        }
      }
    }

    return result;
  }

  /**
   * Asserts that `model` is currently available in the target runtime's `listModels()`.
   * Uses the exact same runtime resolution and availability criteria as `listModels()`.
   * Throws MODEL_UNAVAILABLE without auto-switching.
   */
  async assertModelAvailable(
    model: ModelRef,
    options?: { readonly runtimeId?: string },
  ): Promise<void> {
    const entries = this.kernel.contributions.getEntries<ModelProvider>(
      MODEL_PROVIDER_POINT,
    );
    const cfg = this.configStore.read();
    const disabledSet = this.buildDisabledProviderSet(cfg);
    const disabledModels = this.buildDisabledModelSet(cfg);
    const addedSet =
      cfg.models?.addedProviders !== undefined
        ? new Set(cfg.models.addedProviders)
        : undefined;
    const matchedEntry = model.provider
      ? entries.find((e) => e.item.id === model.provider)?.item
      : undefined;

    if (
      (matchedEntry &&
        (!this.isProviderEntryEnabled(matchedEntry, disabledSet) ||
          !this.isProviderAdded(matchedEntry, addedSet))) ||
      (model.provider &&
        !matchedEntry &&
        !this.isProviderEnabled(model.provider, disabledSet))
    ) {
      const label = formatModelRefString(model);
      throw new AppError(
        "MODEL_UNAVAILABLE",
        -32005,
        `Model "${label}" is not available; please select another model`,
        { model: label },
      );
    }

    if (
      model.provider &&
      (disabledModels.has(`${model.provider}/${model.id}`) ||
        (matchedEntry && disabledModels.has(`${matchedEntry.id}/${model.id}`)))
    ) {
      const label = formatModelRefString(model);
      throw new AppError(
        "MODEL_UNAVAILABLE",
        -32005,
        `Model "${label}" is disabled; enable it in settings or select another model`,
        { model: label, reason: "disabled" },
      );
    }

    const allRuntimes = this.listRuntimes();
    const primaryRuntime = this.tryGetRuntime();
    const requestedRuntimeId = options?.runtimeId?.trim() || undefined;
    const requestedRuntime = requestedRuntimeId
      ? allRuntimes.find((rt) => rt.id === requestedRuntimeId)
      : undefined;
    const runtime =
      requestedRuntimeId && !requestedRuntime
        ? undefined
        : matchedEntry
          ? this.resolveEffectiveRuntimeForProvider(
              matchedEntry,
              allRuntimes,
              primaryRuntime,
              requestedRuntime,
            )
          : (requestedRuntime ?? this.getRuntime());

    if (!runtime) {
      const label = formatModelRefString(model);
      throw new AppError(
        "MODEL_UNAVAILABLE",
        -32005,
        `Model "${label}" is not available; please select another model`,
        { model: label },
      );
    }
    if (
      matchedEntry &&
      (matchedEntry.source ?? "plugin") === "runtime" &&
      requestedRuntimeId &&
      runtime.id !== requestedRuntimeId
    ) {
      const label = formatModelRefString(model);
      throw new AppError(
        "MODEL_UNAVAILABLE",
        -32005,
        `Model "${label}" is not available; please select another model`,
        { model: label },
      );
    }

    const canDynamicRefresh = Boolean(
      matchedEntry &&
        (matchedEntry.source ?? "plugin") !== "runtime" &&
        typeof matchedEntry.listModels === "function",
    );
    const getProviderState = (providerId?: string): ProviderRuntimeState | undefined =>
      (matchedEntry ? this.states.get(matchedEntry.id) : undefined) ??
      (providerId ? this.states.get(providerId) : undefined);
    const isStateUnhealthy = (
      st: ProviderRuntimeState | undefined,
    ): st is ProviderRuntimeState =>
      Boolean(
        st &&
          (st.status === "offline" ||
            st.status === "auth_error" ||
            st.stale === true),
      );
    const throwIfUnhealthy = (st: ProviderRuntimeState | undefined): void => {
      if (!isStateUnhealthy(st)) return;
      const label = formatModelRefString(model);
      const reason =
        st.statusReason ?? (st.status !== "ok" ? st.status : "stale");
      throw new AppError(
        "MODEL_UNAVAILABLE",
        -32005,
        `Model "${label}" is unavailable (${reason}); please select another model`,
        { model: label, reason },
      );
    };

    // Align offline / auth_error / stale checks with `listModels()` BEFORE trusting
    // any stale cached entries still held in `runtime.listModels()`.
    let refreshedInThisCall = false;
    const preCheckState = getProviderState(model.provider);
    if (isStateUnhealthy(preCheckState)) {
      if (canDynamicRefresh && matchedEntry) {
        refreshedInThisCall = true;
        await this.refreshProvider(matchedEntry.id).catch(() => {});
      }
      throwIfUnhealthy(getProviderState(model.provider));
    }

    const expectedProviderId =
      matchedEntry && (matchedEntry.source ?? "plugin") === "runtime"
        ? (matchedEntry.rawProviderId ?? matchedEntry.id)
        : model.provider;

    const matchRuntimeModel = (m: ModelInfo): boolean =>
      expectedProviderId
        ? (m.provider ?? "default") === expectedProviderId && m.id === model.id
        : m.id === model.id;

    let available = await runtime.listModels();
    let matched = available.find(matchRuntimeModel);
    if (
      !matched &&
      !refreshedInThisCall &&
      model.provider &&
      (!matchedEntry ||
        (this.isProviderEntryEnabled(matchedEntry, disabledSet) &&
          this.isProviderAdded(matchedEntry, addedSet))) &&
      this.isProviderEnabled(model.provider, disabledSet)
    ) {
      const state = this.states.get(model.provider);
      if (
        !state ||
        state.cachedModels.length === 0 ||
        state.refreshing ||
        state.stale ||
        canDynamicRefresh
      ) {
        const hadDisposableBefore = state?.disposable;
        await this.refreshProvider(model.provider).catch(() => {});
        const refreshedState = this.states.get(model.provider);
        throwIfUnhealthy(refreshedState);
        const presentInCache = Boolean(
          refreshedState?.cachedModels.some((m) => m.id === model.id),
        );
        if (refreshedState && presentInCache) {
          // If refreshProvider did not already re-register (e.g. cold cache matched
          // cachedModels before runtime finished syncing), re-register explicitly so
          // the runtime refreshes its live model catalog instead of a no-op syncProviders().
          if (refreshedState.disposable === hadDisposableBefore) {
            if (refreshedState.disposable) {
              this.reregisterWithRuntime(refreshedState);
            } else {
              this.syncProviders();
            }
          }
          available = await runtime.listModels();
          matched = available.find(matchRuntimeModel);
        }
      }
    }
    if (!matched) {
      const label = formatModelRefString(model);
      throw new AppError(
        "MODEL_UNAVAILABLE",
        -32005,
        `Model "${label}" is not available; please select another model`,
        { model: label },
      );
    }
    throwIfUnhealthy(getProviderState(matched.provider));
  }

  async getTiers(
    cwd?: string,
    options?: { readonly runtimeId?: string },
  ): Promise<readonly TierView[]> {
    const cfg = this.configStore.read();
    const tiersCfg: ModelTierMap = cfg.models?.tiers ?? {};
    const layeredRoles = readModelRolesLayeredConfig(this.configStore, cwd);
    const availableModels = await this.listModels({
      includeUnavailable: false,
      ...(options?.runtimeId ? { runtimeId: options.runtimeId } : {}),
    }).catch(() => []);
    const readLayerTierValue = (
      tier: ModelTier,
      layer: "compat" | "global" | "project" | "local",
    ): string | undefined => {
      if (layer === "global") {
        const directTier = tiersCfg[tier]?.trim();
        if (directTier) return directTier;
      }
      const roleHit = layeredRoles[tier]?.layerValues[layer]?.model?.trim();
      if (roleHit) return roleHit;
      if (tier === "fast") {
        const smolHit = layeredRoles.smol?.layerValues[layer]?.model?.trim();
        if (smolHit) return smolHit;
      }
      return undefined;
    };

    return MODEL_TIERS.map((tier): TierView => {
      const localVal = readLayerTierValue(tier, "local");
      const projectVal = readLayerTierValue(tier, "project");
      const globalVal = readLayerTierValue(tier, "global");
      const compatVal = readLayerTierValue(tier, "compat");

      const definedScopes: WritableConfigScope[] = [];
      if (globalVal) definedScopes.push("global");
      if (projectVal) definedScopes.push("project");
      if (localVal) definedScopes.push("local");
      const hasCompatFallback = Boolean(compatVal);

      let configured: string | undefined;
      let source: ConfigLayer = "default";
      if (localVal) {
        configured = localVal;
        source = "local";
      } else if (projectVal) {
        configured = projectVal;
        source = "project";
      } else if (globalVal) {
        configured = globalVal;
        source = "global";
      } else if (compatVal) {
        configured = compatVal;
        source = "compat";
      }

      if (!configured) {
        return {
          tier,
          available: false,
          status: "unconfigured",
          source: "default",
          definedScopes,
          hasCompatFallback,
        };
      }
      const parsed = this.parseModelWithOptionalLevel(configured);
      const found = this.matchAvailableModelWithRedirects(parsed.ref, availableModels);
      if (!found) {
        return {
          tier,
          configured,
          ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
          available: false,
          status: "unconfigured",
          missingModel: configured,
          source,
          definedScopes,
          hasCompatFallback,
        };
      }
      return {
        tier,
        configured,
        model: found,
        ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
        available: true,
        status: "ok",
        source,
        definedScopes,
        hasCompatFallback,
      };
    });
  }

  async setTier(
    tier: ModelTier,
    modelRef: string | null,
    options?: { readonly scope?: WritableConfigScope; readonly cwd?: string },
  ): Promise<readonly TierView[]> {
    if (!MODEL_TIERS.includes(tier)) {
      throw new Error(`Invalid tier "${tier}"; expected one of: ${MODEL_TIERS.join(", ")}`);
    }
    const scope: WritableConfigScope = options?.scope ?? "global";
    const trimmed = modelRef?.trim() ?? "";
    const layeredSvc = resolveLayeredConfigService(this.configStore);

    if (scope === "project" || scope === "local") {
      if (!trimmed) {
        layeredSvc.unset(`modelRoles.${tier}`, { scope, cwd: options?.cwd });
        if (tier === "fast") {
          layeredSvc.unset("modelRoles.smol", { scope, cwd: options?.cwd });
        }
      } else {
        const existingLabel =
          readModelRolesLayeredConfig(this.configStore, options?.cwd)[tier]
            ?.layerValues[scope]?.label;
        layeredSvc.set(
          `modelRoles.${tier}`,
          {
            model: trimmed,
            ...(existingLabel ? { label: existingLabel } : {}),
          },
          { scope, cwd: options?.cwd },
        );
        if (
          tier === "fast" &&
          readModelRolesLayeredConfig(this.configStore, options?.cwd).smol
            ?.layerValues[scope]
        ) {
          const smolLabel = readModelRolesLayeredConfig(
            this.configStore,
            options?.cwd,
          ).smol?.layerValues[scope]?.label;
          layeredSvc.set(
            "modelRoles.smol",
            {
              model: trimmed,
              ...(smolLabel ? { label: smolLabel } : {}),
            },
            { scope, cwd: options?.cwd },
          );
        }
      }
    } else {
      const layeredBefore = readModelRolesLayeredConfig(this.configStore, options?.cwd);
      this.configStore.update((current) => {
        const nextTiers: Record<string, string> = { ...(current.models?.tiers ?? {}) };
        const nextRoles: Record<string, unknown> = {
          ...(current.modelRoles ?? {}),
        };
        if (!trimmed) {
          delete nextTiers[tier];
          delete nextRoles[tier];
          if (tier === "fast") {
            delete nextRoles.smol;
          }
        } else {
          nextTiers[tier] = trimmed;
          if (layeredBefore[tier]?.layerValues.global) {
            const lbl = layeredBefore[tier]?.layerValues.global?.label;
            nextRoles[tier] = {
              model: trimmed,
              ...(lbl ? { label: lbl } : {}),
            };
          }
          if (tier === "fast" && layeredBefore.smol?.layerValues.global) {
            const smolLbl = layeredBefore.smol?.layerValues.global?.label;
            nextRoles.smol = {
              model: trimmed,
              ...(smolLbl ? { label: smolLbl } : {}),
            };
          }
        }
        return {
          ...current,
          models: {
            ...current.models,
            tiers: nextTiers as ModelTierMap,
          },
          modelRoles:
            Object.keys(nextRoles).length > 0 ? nextRoles : undefined,
        };
      });
      layeredSvc.invalidateCache(this.configStore.filePath);
    }

    this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
      reason: "tier.set",
      tier,
      scope,
    });
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: `modelRoles.${tier}`,
      scope,
      value: trimmed || null,
    });
    return this.getTiers(options?.cwd);
  }

  /**
   * Resolves a role's tier to a concrete ModelRef before dispatch.
   * Throws TIER_MODEL_UNAVAILABLE if the tier is unconfigured or its model disappeared.
   */
  async resolveTierForRole(
    tier: ModelTier,
    roleName?: string,
  ): Promise<ModelRef> {
    const tiers = await this.getTiers();
    const view = tiers.find((t) => t.tier === tier);
    if (!view?.available || !view.configured) {
      const rolePrefix = roleName ? `Role "${roleName}"` : "Role";
      const detail = view?.missingModel
        ? `mapped model "${view.missingModel}" is no longer available`
        : "tier is not configured";
      throw new AppError(
        "TIER_MODEL_UNAVAILABLE",
        -32006,
        `${rolePrefix} cannot be dispatched: model tier "${tier}" (${detail})`,
        { tier, ...(roleName ? { role: roleName } : {}) },
      );
    }
    return parseModelRefString(view.configured);
  }

  getRecentModels(): readonly string[] {
    return this.configStore.read().models?.recentModels ?? [];
  }

  recordRecentModel(modelRef: string): void {
    const trimmed = modelRef.trim();
    if (!trimmed) {
      return;
    }
    const existing = this.configStore.read().models?.recentModels;
    if (existing && existing[0] === trimmed) {
      return;
    }
    this.configStore.update((current) => {
      const prev = current.models?.recentModels ?? [];
      if (prev[0] === trimmed) {
        return current;
      }
      const next = [trimmed, ...prev.filter((m) => m !== trimmed)].slice(0, 5);
      return {
        ...current,
        models: {
          ...current.models,
          recentModels: next,
        },
      };
    });
  }

  async addManualProvider(input: AddManualProviderInput): Promise<ProviderView> {
    const id = input.id.trim();
    if (!id) {
      throw new Error("Provider id must be non-empty");
    }
    const existing = this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .find((e) => e.item.id === id);
    if (existing) {
      throw new Error(`Model provider "${id}" already exists`);
    }

    let keyRef: string | undefined;
    if (input.apiKey !== undefined && input.apiKey.length > 0) {
      keyRef = await this.secrets.set(id, input.apiKey);
    }

    const stored: StoredCustomProviderConfig = {
      id,
      ...(input.label && input.label !== id ? { label: input.label } : {}),
      api: input.api,
      baseUrl: input.baseUrl,
      ...(keyRef ? { key: keyRef } : {}),
      ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
    };

    this.configStore.update((current) => {
      const providers = [...(current.models?.providers ?? []), stored];
      return {
        ...current,
        models: {
          ...current.models,
          providers,
        },
      };
    });

    this.reloadCustomPlugin();
    this.syncProviders();
    this.health.clearProviderAutoCooldowns(id, ["auth-or-region", "quota-exhausted"]);

    const views = await this.listProviders();
    const view = views.find((v) => v.id === id);
    if (!view) {
      throw new Error(`Provider "${id}" was saved but not active (is models-custom enabled?)`);
    }
    return view;
  }

  /**
   * Fills metadata the model source left out from the published specification of
   * known models. Values set by the user or reported upstream are never replaced.
   */
  private completeModels(
    provider: ModelProvider,
    models: readonly ModelInfo[],
  ): ModelInfo[] {
    const specs =
      provider.source === "runtime"
        ? undefined
        : this.listRuntimes().find((rt) => rt.modelSpec);
    return models.map((m) => {
      const model = { ...m, provider: m.provider ?? provider.id };
      const spec = specs?.modelSpec?.(m.api ?? provider.api, m.id);
      if (!spec) {
        return model;
      }
      return {
        ...model,
        contextWindow: m.contextWindow ?? spec.contextWindow,
        maxOutputTokens: m.maxOutputTokens ?? spec.maxOutputTokens,
        ...(spec.reasoningLevels &&
        !m.reasoningLevels?.length &&
        m.supportsThinking !== false
          ? { supportsThinking: true, reasoningLevels: spec.reasoningLevels }
          : {}),
      };
    });
  }

  /** Sets or removes the user-set metadata of one model of a manual provider. */
  async updateModel(input: UpdateModelInput): Promise<ModelInfo> {
    const ref = input.ref.trim();
    const slash = ref.indexOf("/");
    const providerId = ref.slice(0, slash);
    const modelId = ref.slice(slash + 1);
    const stored = this.configStore
      .read()
      .models?.providers?.find((p) => p.id === providerId);
    if (slash <= 0 || !stored) {
      throw new Error(`Model "${ref}" does not belong to a manually added provider`);
    }
    const current = (await this.listModels()).find((m) => m.ref === ref);
    const models = stored.models ?? [];
    const own = models.find((m) => m.id === modelId);
    if (!current && !own) {
      throw new Error(`Model "${ref}" not found`);
    }

    const next = { ...(own ?? { id: modelId, name: current!.name }) };
    if (input.contextWindow !== undefined) {
      if (input.contextWindow === 0) {
        delete next.contextWindow;
      } else if (Number.isInteger(input.contextWindow) && input.contextWindow > 0) {
        next.contextWindow = input.contextWindow;
      } else {
        throw new Error("contextWindow must be a positive integer, or 0 to remove it");
      }
    }
    if (input.reasoningLevels !== undefined) {
      const levels = [
        ...new Set(input.reasoningLevels.map((l) => l.trim().toLowerCase())),
      ];
      const invalid = levels.find((l) => !isValidThinkingLevel(l));
      if (invalid !== undefined) {
        throw new Error(`Unknown thinking level "${invalid}"`);
      }
      if (levels.length === 0) {
        delete next.reasoningLevels;
        delete next.supportsThinking;
      } else {
        next.reasoningLevels = levels;
        next.supportsThinking = levels.some((l) => l !== "off" && l !== "none");
      }
    }

    await this.updateManualProvider({
      id: providerId,
      models: own
        ? models.map((m) => (m === own ? next : m))
        : [...models, next],
    });
    // The cached list still carries the previous values until it is re-read.
    await this.refreshProvider(providerId);
    const updated = (await this.listModels()).find((m) => m.ref === ref);
    return updated ?? { ...next, provider: providerId };
  }

  async updateManualProvider(
    input: UpdateManualProviderInput,
  ): Promise<ProviderView> {
    const id = input.id.trim();
    const existing = this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .find((e) => e.item.id === id);
    if (existing?.item.readOnly || existing?.item.source === "runtime") {
      throw new Error(`Provider "${id}" is read-only and cannot be modified in Mira`);
    }

    const cfg = this.configStore.read();
    const providers = cfg.models?.providers ?? [];
    const idx = providers.findIndex((p) => p.id === id);
    if (idx === -1) {
      // Allow toggling enabled state for non-manual providers via disabledProviders.
      if (input.enabled !== undefined && existing) {
        this.setProviderEnabled(id, input.enabled);
        const views = await this.listProviders();
        const found = views.find((v) => v.id === id);
        if (found) {
          return found;
        }
      }
      throw new Error(`Manual provider "${id}" not found`);
    }

    const prev = providers[idx]!;
    let keyRef = prev.key;
    if (input.apiKey !== undefined) {
      if (input.apiKey.length > 0) {
        keyRef = await this.secrets.set(id, input.apiKey);
      } else {
        await this.secrets.delete(id);
        keyRef = undefined;
      }
    }

    const updated: StoredCustomProviderConfig = {
      id,
      ...(input.label !== undefined
        ? input.label !== id
          ? { label: input.label }
          : {}
        : prev.label
          ? { label: prev.label }
          : {}),
      api: input.api ?? prev.api,
      baseUrl: input.baseUrl ?? prev.baseUrl,
      ...(keyRef ? { key: keyRef } : {}),
      ...(input.enabled !== undefined
        ? input.enabled === false
          ? { enabled: false }
          : {}
        : prev.enabled === false
          ? { enabled: false }
          : {}),
      ...(input.models !== undefined
        ? input.models.length > 0
          ? { models: input.models }
          : {}
        : prev.models && prev.models.length > 0
          ? { models: prev.models }
          : {}),
    };

    const nextProviders = [...providers];
    nextProviders[idx] = updated;

    this.configStore.update((current) => ({
      ...current,
      models: {
        ...current.models,
        providers: nextProviders,
      },
    }));

    if (input.enabled !== undefined) {
      this.setProviderEnabled(id, input.enabled);
    }

    this.reloadCustomPlugin();
    this.syncProviders();
    this.health.clearProviderAutoCooldowns(id, ["auth-or-region", "quota-exhausted"]);

    const views = await this.listProviders();
    const view = views.find((v) => v.id === id);
    if (!view) {
      throw new Error(`Provider "${id}" not found after update`);
    }
    return view;
  }

  async removeManualProvider(id: string): Promise<{ removed: boolean }> {
    const existing = this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .find((e) => e.item.id === id);
    if (existing?.item.readOnly || existing?.item.source === "runtime") {
      throw new Error(`Provider "${id}" is read-only and cannot be removed in Mira`);
    }

    const cfg = this.configStore.read();
    const providers = cfg.models?.providers ?? [];
    const filtered = providers.filter((p) => p.id !== id);
    if (filtered.length === providers.length) {
      throw new Error(`Manual provider "${id}" not found`);
    }

    this.configStore.update((current) => ({
      ...current,
      models: {
        ...current.models,
        providers: filtered,
        disabledProviders: (current.models?.disabledProviders ?? []).filter(
          (d) => d !== id,
        ),
      },
    }));

    await this.secrets.delete(id);
    this.reloadCustomPlugin();
    this.syncProviders();
    return { removed: true };
  }

  setProviderEnabled(id: string, enabled: boolean): void {
    const matched = this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .find(
        (e) => e.item.id === id || this.providerKeyOf(e.item) === id,
      )?.item;
    if (!matched) {
      throw new Error(`Model provider "${id}" not found`);
    }
    const canonicalId = matched.id;
    const canonicalKey = this.providerKeyOf(matched);
    this.configStore.update((current) => {
      const disabled = new Set(current.models?.disabledProviders ?? []);
      if (enabled) {
        disabled.delete(canonicalId);
        disabled.delete(canonicalKey);
        disabled.delete(id);
      } else {
        disabled.add(canonicalId);
      }
      const providers = current.models?.providers?.map((p) => {
        if (p.id === canonicalId && enabled && p.enabled === false) {
          const { enabled: _, ...rest } = p;
          return rest;
        }
        return p;
      });
      return {
        ...current,
        models: {
          ...current.models,
          ...(providers ? { providers } : {}),
          disabledProviders: [...disabled],
        },
      };
    });
    this.syncProviders();
  }

  setModelEnabled(ref: string, enabled: boolean): void {
    const trimmed = ref.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1) {
      throw new Error(
        `Invalid model reference "${ref}"; expected "provider/model"`,
      );
    }
    const providerPart = trimmed.slice(0, slash);
    const modelPart = trimmed.slice(slash + 1);
    const matched = this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .find(
        (e) =>
          e.item.id === providerPart || this.providerKeyOf(e.item) === providerPart,
      )?.item;
    if (!matched) {
      throw new Error(`Model provider "${providerPart}" not found`);
    }
    const canonicalRef = `${matched.id}/${modelPart}`;
    this.configStore.update((current) => {
      const disabled = new Set(current.models?.disabledModels ?? []);
      if (enabled) {
        disabled.delete(canonicalRef);
        disabled.delete(trimmed);
      } else {
        disabled.add(canonicalRef);
      }
      return {
        ...current,
        models: {
          ...current.models,
          disabledModels: [...disabled],
        },
      };
    });
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
      reason: "model.enabled",
      model: canonicalRef,
      enabled,
    });
  }

  async testProvider(id: string): Promise<ModelProviderTestResult> {
    const entry = this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .find((e) => e.item.id === id);
    if (!entry) {
      throw new Error(`Model provider "${id}" not found`);
    }
    const provider = entry.item;
    const state = this.getOrCreateState(id);
    const wasStale = state.stale;
    try {
      let res: ModelProviderTestResult;
      let modelsApplied = false;
      if (provider.test) {
        res = await provider.test();
        if (res.ok && provider.listModels) {
          try {
            const models = await provider.listModels();
            this.applyRefreshedModels(state, provider, models, wasStale);
            modelsApplied = true;
          } catch {
            // Preserve successful test result even if model listing fails.
          }
        }
      } else if (provider.listModels) {
        const models = await provider.listModels();
        this.applyRefreshedModels(state, provider, models, wasStale);
        modelsApplied = true;
        res = { ok: true };
      } else {
        res = { ok: true };
      }

      if (res.ok) {
        if (!modelsApplied) {
          state.status = "ok";
          state.statusReason = undefined;
          state.statusCode = undefined;
          if (state.stale) {
            state.stale = false;
            this.reregisterWithRuntime(state);
          }
        }
        this.health.clearProviderAutoCooldowns(id, [
          "auth-or-region",
          "quota-exhausted",
          "upstream-down",
        ]);
      } else {
        const errMsg = res.error ?? "Connection test failed";
        state.status = isAuthErrorMessage(errMsg) ? "auth_error" : "offline";
        state.statusReason = errMsg;
        state.statusCode = isModelProviderStatusCode(res.statusCode)
          ? res.statusCode
          : undefined;
        state.stale = true;
      }
      this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
        reason: "provider.tested",
        providerId: id,
      });
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.status = isAuthErrorMessage(msg) ? "auth_error" : "offline";
      state.statusReason = msg;
      state.statusCode = extractProviderStatusCode(err);
      state.stale = true;
      this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
        reason: "provider.tested",
        providerId: id,
      });
      return { ok: false, error: msg };
    }
  }

  /**
   * Probes a provider endpoint and credentials without persisting any config or secrets.
   */
  async validateProvider(
    input: ValidateProviderInput,
  ): Promise<ValidateProviderResult> {
    const api = input.api.trim();
    const baseUrl = input.baseUrl.trim();
    if (!api) {
      throw new Error("Provider api is required");
    }
    if (!baseUrl) {
      throw new Error("Provider baseUrl is required");
    }

    const trimmed = baseUrl.replace(/\/+$/, "");
    const candidates = trimmed.endsWith("/models")
      ? [trimmed]
      : api === "anthropic-messages" && !trimmed.endsWith("/v1")
        ? [`${trimmed}/v1/models`, `${trimmed}/models`]
        : [`${trimmed}/models`];
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (input.apiKey) {
      headers.Authorization = `Bearer ${input.apiKey}`;
      if (api === "anthropic-messages") {
        headers["x-api-key"] = input.apiKey;
        headers["anthropic-version"] = "2023-06-01";
      }
    }

    try {
      let res: Response | undefined;
      let url = candidates[0]!;
      for (const candidate of candidates) {
        url = candidate;
        res = await this.fetchImpl(url, {
          headers,
          signal: AbortSignal.timeout(input.timeoutMs ?? 10_000),
        });
        if (res.ok || res.status !== 404) {
          break;
        }
      }
      if (!res || !res.ok) {
        const statusCode = res?.status ?? 0;
        const statusLabel = res ? `${res.status} ${res.statusText}` : "unknown error";
        const errMsg = `HTTP ${statusLabel} from ${url}`;
        const status: ProviderStatus =
          statusCode === 401 || statusCode === 403 || isAuthErrorMessage(errMsg)
            ? "auth_error"
            : "offline";
        return { ok: false, status, error: errMsg };
      }
      const body = (await res.json().catch(() => ({}))) as {
        data?: Array<{
          id?: string;
          name?: string;
          context_window?: number;
          context_length?: number;
          max_output_tokens?: number;
        }>;
      };
      const items = Array.isArray(body?.data) ? body.data : [];
      const models: ModelInfo[] = items
        .filter(
          (
            item,
          ): item is {
            id: string;
            name?: string;
            context_window?: number;
            context_length?: number;
            max_output_tokens?: number;
          } => typeof item?.id === "string" && item.id.length > 0,
        )
        .map((item) => {
          const ctxWin = item.context_window ?? item.context_length;
          const sanitizedMaxOut = sanitizeDeclaredMaxOutputTokens(
            item.max_output_tokens,
            ctxWin,
          );
          return {
            id: item.id,
            name: item.name ?? item.id,
            ...(typeof ctxWin === "number" ? { contextWindow: ctxWin } : {}),
            ...(sanitizedMaxOut !== undefined ? { maxOutputTokens: sanitizedMaxOut } : {}),
            supportsTools: true,
          };
        });
      return { ok: true, status: "ok", models };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status: ProviderStatus = isAuthErrorMessage(msg)
        ? "auth_error"
        : "offline";
      return { ok: false, status, error: msg };
    }
  }

  /**
   * Returns true if a runtime-imported provider with the given id already exists.
   * Used by plugins like `models-magpie` to yield when already configured via PI.
   */
  hasRuntimeProvider(id: string): boolean {
    const cfg = this.configStore.read();
    const disabledSet = this.buildDisabledProviderSet(cfg);
    const addedSet =
      cfg.models?.addedProviders !== undefined
        ? new Set(cfg.models.addedProviders)
        : undefined;
    const allRuntimes = this.listRuntimes();
    return this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .some(
        (e) =>
          (e.item.source ?? "plugin") === "runtime" &&
          (e.item.id === id || e.item.rawProviderId === id) &&
          this.isProviderEntryEnabled(e.item, disabledSet) &&
          this.isProviderAdded(e.item, addedSet) &&
          this.providerHasRuntimeCredentials(e.item, allRuntimes),
      );
  }

  private reloadCustomPlugin(): void {
    const customSvc =
      this.kernel.services.tryGet<CustomModelsPluginService>("models.custom");
    customSvc?.reload();
  }

  private parseModelWithOptionalLevel(raw: string): {
    readonly ref: ModelRef;
    readonly thinkingLevel?: ThinkingLevel;
  } {
    const trimmed = raw.trim();
    const lastColon = trimmed.lastIndexOf(":");
    if (lastColon > 0) {
      const suffix = trimmed.slice(lastColon + 1).trim();
      if (isValidThinkingLevel(suffix)) {
        return {
          ref: parseModelRefString(trimmed.slice(0, lastColon).trim()),
          thinkingLevel: suffix,
        };
      }
    }
    return { ref: parseModelRefString(trimmed) };
  }

  private matchAvailableModel(
    ref: ModelRef,
    available: readonly ModelListEntry[],
  ): ModelListEntry | undefined {
    const targetRef = formatModelRefString(ref);
    return (
      available.find((m) => m.available && m.ref === targetRef) ??
      available.find(
        (m) =>
          m.available &&
          m.id === ref.id &&
          (!ref.provider || m.provider === ref.provider),
      ) ??
      available.find((m) => m.available && m.id === targetRef)
    );
  }

  private buildDisabledRoutingSnapshot(): {
    readonly disabledProviders: ReadonlySet<string>;
    readonly disabledModels: ReadonlySet<string>;
    readonly providerEntries: readonly ModelProvider[];
  } {
    const cfg = this.configStore.read();
    return {
      disabledProviders: this.buildDisabledProviderSet(cfg),
      disabledModels: this.buildDisabledModelSet(cfg),
      providerEntries: this.kernel.contributions
        .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
        .map((e) => e.item),
    };
  }

  /**
   * True when the model is explicitly disabled in Mira (`models.disabledModels`)
   * or belongs to a disabled provider. Disabled sources are unusable on their own
   * and must never fall through route redirect mapping.
   */
  private isModelDisabledInSettings(
    ref: ModelRef,
    snapshot?: {
      readonly disabledProviders: ReadonlySet<string>;
      readonly disabledModels: ReadonlySet<string>;
      readonly providerEntries: readonly ModelProvider[];
    },
  ): boolean {
    if (!ref.provider) return false;
    const { disabledProviders, disabledModels, providerEntries } =
      snapshot ?? this.buildDisabledRoutingSnapshot();
    const matchedEntry = providerEntries.find((p) => p.id === ref.provider);
    if (matchedEntry) {
      if (!this.isProviderEntryEnabled(matchedEntry, disabledProviders)) return true;
    } else if (!this.isProviderEnabled(ref.provider, disabledProviders)) {
      return true;
    }
    return (
      disabledModels.has(`${ref.provider}/${ref.id}`) ||
      (matchedEntry ? disabledModels.has(`${matchedEntry.id}/${ref.id}`) : false)
    );
  }

  /**
   * Like `matchAvailableModel`, but also accepts a configured logical model whose
   * enabled direct redirect rule maps to an available target model. Targets in health
   * cooldown are only used when no other target is available.
   */
  private matchAvailableModelWithRedirects(
    ref: ModelRef,
    available: readonly ModelListEntry[],
  ): ModelListEntry | undefined {
    if (this.isModelDisabledInSettings(ref)) return undefined;
    const direct = this.matchAvailableModel(ref, available);
    if (direct) return direct;
    const enabledRules = this.listRedirects().filter((r) => r.enabled !== false);
    if (enabledRules.length === 0) return undefined;
    const chain = resolveRedirectChain(formatModelRefString(ref), enabledRules);
    let firstAvailable: ModelListEntry | undefined;
    for (const { target } of chain.targets) {
      const matched = this.matchAvailableModel(parseModelRefString(target), available);
      if (!matched) continue;
      if (!this.isModelBlocked(matched.provider, matched.id)) return matched;
      firstAvailable ??= matched;
    }
    return firstAvailable;
  }

  async listModelRoles(
    cwd?: string,
    preloadedAvailable?: readonly ModelListEntry[],
  ): Promise<readonly ModelRoleView[]> {
    const [availableModels, tiers] = await Promise.all([
      preloadedAvailable
        ? Promise.resolve(preloadedAvailable)
        : this.listModels({ includeUnavailable: false }),
      this.getTiers(cwd),
    ]);
    const configured = readModelRolesLayeredConfig(this.configStore, cwd);
    const reservedNames = new Set(["default", "smol", "vision"]);
    const systemSlotNames = new Set<string>(SYSTEM_MODEL_ROLE_NAMES);
    const tierByName = new Map(tiers.map((t) => [t.tier, t]));
    const out: Omit<ModelRoleView, "fallbacks">[] = [];
    const seen = new Set<string>();

    // Configured modelRoles (across compat -> global -> project -> local)
    for (const [name, entry] of Object.entries(configured)) {
      // If `models.tiers[name]` is set in global while `modelRoles[name]` is only in compat,
      // prefer the higher-priority tierView resolution so tiers & modelRoles never diverge.
      const matchingTier =
        name === "fast" || name === "default" || name === "strong"
          ? tierByName.get(name)
          : undefined;
      if (
        matchingTier?.configured &&
        entry.source === "compat" &&
        matchingTier.source &&
        matchingTier.source !== "compat" &&
        matchingTier.source !== "default"
      ) {
        continue;
      }

      seen.add(name);
      const parsed = this.parseModelWithOptionalLevel(entry.model);
      const matched = this.matchAvailableModelWithRedirects(parsed.ref, availableModels);
      out.push({
        name,
        model: entry.model,
        ...(entry.label ? { label: entry.label } : {}),
        resolvedModel: matched
          ? { provider: matched.provider, id: matched.id }
          : parsed.ref,
        ...(matched ? { resolvedModelDisplayName: matched.displayName ?? matched.name } : {}),
        ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
        available: Boolean(matched),
        builtin: false,
        ...(reservedNames.has(name) ? { reserved: true } : {}),
        ...(systemSlotNames.has(name) ? { systemSlot: true } : {}),
        source: entry.source,
        definedScopes: entry.definedScopes,
        hasCompatFallback: entry.hasCompatFallback,
      });
    }

    // Built-in tiers (`fast`, `default`, `strong`) as built-in model roles
    for (const tierView of tiers) {
      if (seen.has(tierView.tier)) continue;
      seen.add(tierView.tier);
      const modelStr =
        tierView.configured ??
        (tierView.model
          ? formatModelRefString({
              ...(tierView.model.provider ? { provider: tierView.model.provider } : {}),
              id: tierView.model.id,
            })
          : "");
      out.push({
        name: tierView.tier,
        model: modelStr,
        ...(tierView.model
          ? {
              resolvedModel: {
                ...(tierView.model.provider
                  ? { provider: tierView.model.provider }
                  : {}),
                id: tierView.model.id,
              },
              resolvedModelDisplayName: tierView.model.displayName ?? tierView.model.name,
            }
          : {}),
        ...(tierView.thinkingLevel ? { thinkingLevel: tierView.thinkingLevel } : {}),
        available: tierView.available,
        builtin: true,
        ...(reservedNames.has(tierView.tier) ? { reserved: true } : {}),
        systemSlot: true,
        source: tierView.source ?? "default",
        definedScopes: tierView.definedScopes ?? [],
        hasCompatFallback: tierView.hasCompatFallback ?? false,
      });
    }

    // Ensure `smol` falls back to `fast` if `smol` wasn't explicitly configured
    if (!seen.has("smol")) {
      const fastTier = tierByName.get("fast");
      if (fastTier?.configured) {
        seen.add("smol");
        out.push({
          name: "smol",
          model: fastTier.configured,
          ...(fastTier.model
            ? {
                resolvedModel: {
                  ...(fastTier.model.provider
                    ? { provider: fastTier.model.provider }
                    : {}),
                  id: fastTier.model.id,
                },
                resolvedModelDisplayName:
                  fastTier.model.displayName ?? fastTier.model.name,
              }
            : {}),
          ...(fastTier.thinkingLevel
            ? { thinkingLevel: fastTier.thinkingLevel }
            : {}),
          available: fastTier.available,
          builtin: true,
          reserved: true,
          systemSlot: true,
          source: fastTier.source ?? "default",
          definedScopes: fastTier.definedScopes ?? [],
          hasCompatFallback: fastTier.hasCompatFallback ?? false,
        });
      }
    }

    // Ensure `vision` system slot is always addressable/inspectable
    if (!seen.has("vision")) {
      seen.add("vision");
      out.push({
        name: "vision",
        model: "",
        available: false,
        builtin: true,
        reserved: true,
        systemSlot: true,
        source: "default",
        definedScopes: [],
        hasCompatFallback: false,
      });
    }

    const { chains } = readModelFallbackConfig(this.configStore, cwd);
    const rolePrimaryModels: Record<string, string | undefined> = {};
    for (const r of out) {
      rolePrimaryModels[r.name] = r.resolvedModel?.provider
        ? `${r.resolvedModel.provider}/${r.resolvedModel.id}`
        : r.model || undefined;
    }
    const roleWarningMap = new Map<string, string>();
    for (const w of detectSingleProviderFallbackWarnings({ chains, rolePrimaryModels })) {
      if (w.scope === "role") {
        roleWarningMap.set(w.key, w.message);
      }
    }
    const withFallbacks: ModelRoleView[] = out.map((role) => {
      const roleHealth = role.resolvedModel?.provider
        ? this.inspectModelHealth(role.resolvedModel.provider, role.resolvedModel.id)
        : undefined;
      const fallbackWarning = roleWarningMap.get(role.name);
      return {
        ...role,
        ...(roleHealth ? { health: roleHealth } : {}),
        ...(fallbackWarning ? { fallbackWarning } : {}),
        fallbacks: (chains[role.name] ?? []).map((spec) => {
          const matched = this.matchAvailableModelWithRedirects(
            this.parseModelWithOptionalLevel(spec).ref,
            availableModels,
          );
          const fbHealth = matched
            ? this.inspectModelHealth(matched.provider, matched.id)
            : undefined;
          const fbBlocked = matched ? this.isModelBlocked(matched.provider, matched.id) : false;
          return {
            model: spec,
            available: Boolean(matched) && !fbBlocked,
            ...(fbHealth ? { health: fbHealth } : {}),
          };
        }),
      };
    });
    return sortModelRolesByOrder(withFallbacks, readModelRoleOrder(this.configStore, cwd));
  }

  /**
   * Available backup models for `role` in chain order. Unavailable entries
   * and models of cooling/paused providers or models are skipped so
   * the session switches straight to the next usable model.
   */
  private warnSingleProviderFallbackOnce(
    warnings: readonly FallbackChainWarning[],
    resolved: readonly RoleFallbackCandidate[],
    primaryProvider?: string,
  ): void {
    for (const w of warnings) {
      const targetProvider = primaryProvider ?? w.provider;
      const hasHeterogeneousCandidate = resolved.some(
        (c) => c.model.provider && c.model.provider !== targetProvider,
      );
      if (hasHeterogeneousCandidate) continue;
      const dedupKey = `${w.scope}:${w.key}:${w.provider}`;
      if (this.emittedFallbackWarnings.has(dedupKey)) continue;
      this.emittedFallbackWarnings.add(dedupKey);
      console.warn(`[ModelService] ${w.message}`);
    }
  }

  async resolveRoleFallbackCandidates(
    role: string,
    cwd?: string,
  ): Promise<readonly RoleFallbackCandidate[]> {
    const chain = readModelFallbackConfig(this.configStore, cwd).chains[role] ?? [];
    const resolved = await this.resolveFallbackSpecs(chain);
    if (chain.length > 0) {
      const configured = readModelRolesLayeredConfig(this.configStore, cwd)[role]?.model;
      const warnings = detectSingleProviderFallbackWarnings({
        chains: { [role]: chain },
        ...(configured ? { rolePrimaryModels: { [role]: configured } } : {}),
      });
      this.warnSingleProviderFallbackOnce(warnings, resolved);
    }
    return resolved;
  }

  /**
   * Resolves backup models for a failing `(provider, id)` across model-specific keys,
   * provider wildcard keys (`provider/*`), and optional `role` chain.
   * Entries of the form `targetProvider/*[:effort]` expand to the failing model's id on `targetProvider`.
   */
  async resolveModelFallbackCandidates(
    failingModel: ModelRef,
    role?: string,
    cwd?: string,
  ): Promise<readonly RoleFallbackCandidate[]> {
    const { chains } = readModelFallbackConfig(this.configStore, cwd);
    const specs: string[] = [];
    const seen = new Set<string>();
    const relevantChains: Record<string, readonly string[]> = {};
    const addSpecs = (chainKey: string, list?: readonly string[]) => {
      if (!list || list.length === 0) return;
      relevantChains[chainKey] = list;
      for (const item of list) {
        if (!seen.has(item)) {
          seen.add(item);
          specs.push(item);
        }
      }
    };
    if (failingModel.provider && failingModel.id) {
      const modelKey = `${failingModel.provider}/${failingModel.id}`;
      const providerKey = `${failingModel.provider}/*`;
      addSpecs(modelKey, chains[modelKey]);
      addSpecs(providerKey, chains[providerKey]);
    }
    if (role) {
      addSpecs(role, chains[role]);
    }
    const resolved = await this.resolveFallbackSpecs(specs, failingModel);
    if (specs.length > 0) {
      const primaryStr = failingModel.provider
        ? `${failingModel.provider}/${failingModel.id}`
        : undefined;
      const warnings = detectSingleProviderFallbackWarnings({
        chains: relevantChains,
        ...(role && primaryStr ? { rolePrimaryModels: { [role]: primaryStr } } : {}),
      });
      this.warnSingleProviderFallbackOnce(warnings, resolved, failingModel.provider);
    }
    return resolved;
  }

  /**
   * Backup models of the lead candidate configured as `candidateModel`
   * (`session.leadCandidates[].fallbacks`). `undefined` when that candidate is gone or
   * declares no own list, so the caller keeps using the `default` role chain.
   */
  async resolveLeadFallbackCandidates(
    candidateModel: string,
    cwd?: string,
  ): Promise<readonly RoleFallbackCandidate[] | undefined> {
    const entry = readLeadCandidatesLayeredConfig(this.configStore, cwd).candidates.find(
      (c) => c.model === candidateModel,
    );
    if (!entry?.fallbacks?.length) return undefined;
    const resolved = await this.resolveFallbackSpecs(entry.fallbacks);
    const warnings = detectSingleProviderFallbackWarnings({
      chains: {},
      leadCandidates: [entry],
    });
    this.warnSingleProviderFallbackOnce(
      warnings,
      resolved,
      this.parseModelWithOptionalLevel(candidateModel).ref.provider,
    );
    return resolved;
  }

  /**
   * Resolves the bounded fallback candidate list for a governed lead session:
   * 1. Own `fallbacks` of the matched lead candidate (user-configured for this candidate,
   *    considered approved), followed by
   * 2. Remaining enabled entries in `session.leadCandidates` in configured order.
   *
   * Never reads `retry.fallbackChains` or role chains, excludes disabled candidates,
   * and excludes the failing model itself.
   */
  async resolveGovernedLeadFallbackCandidates(
    failingModel: ModelRef,
    preferredCandidateSpec?: string,
    cwd?: string,
  ): Promise<readonly RoleFallbackCandidate[]> {
    const layered = readLeadCandidatesLayeredConfig(this.configStore, cwd);
    const enabledCandidates = layered.candidates.filter((c) => c.enabled !== false);
    const failingKey = formatModelRefString(failingModel);

    const matchByModelRef = (spec: string): boolean => {
      const parsed = this.parseModelWithOptionalLevel(spec).ref;
      if (parsed.provider && failingModel.provider) {
        return parsed.provider === failingModel.provider && parsed.id === failingModel.id;
      }
      return parsed.id === failingModel.id;
    };

    const matchedCandidate =
      (preferredCandidateSpec
        ? layered.candidates.find((c) => c.model === preferredCandidateSpec)
        : undefined) ?? enabledCandidates.find((c) => matchByModelRef(c.model));

    const orderedSpecs: string[] = [];
    const seenSpecs = new Set<string>();
    const pushSpec = (spec: string) => {
      const trimmed = spec.trim();
      if (!trimmed || seenSpecs.has(trimmed)) return;
      seenSpecs.add(trimmed);
      orderedSpecs.push(trimmed);
    };

    if (matchedCandidate?.fallbacks?.length) {
      for (const fb of matchedCandidate.fallbacks) {
        pushSpec(fb);
      }
    }
    for (const candidate of enabledCandidates) {
      if (matchedCandidate && candidate.model === matchedCandidate.model) continue;
      pushSpec(candidate.model);
    }

    if (orderedSpecs.length === 0) return [];
    const resolved = await this.resolveFallbackSpecs(orderedSpecs, failingModel);
    if (matchedCandidate?.fallbacks?.length) {
      const warnings = detectSingleProviderFallbackWarnings({
        chains: {},
        leadCandidates: [matchedCandidate],
      });
      this.warnSingleProviderFallbackOnce(
        warnings,
        resolved,
        this.parseModelWithOptionalLevel(matchedCandidate.model).ref.provider,
      );
    }
    return resolved.filter((item) => formatModelRefString(item.model) !== failingKey);
  }

  /** Usable models of `specs` in order: present and not blocked by global health cooldown/pause. */
  private async resolveFallbackSpecs(
    specs: readonly string[],
    failingModel?: ModelRef,
  ): Promise<readonly RoleFallbackCandidate[]> {
    if (specs.length === 0) return [];
    const availableModels = await this.listModels({ includeUnavailable: false });
    const out: RoleFallbackCandidate[] = [];
    const seenResolved = new Set<string>();
    for (const rawSpec of specs) {
      const parsed = this.parseModelWithOptionalLevel(rawSpec);
      let matched: ModelListEntry | undefined;
      if (parsed.ref.id === "*" && parsed.ref.provider && failingModel?.id) {
        // Provider wildcard entry (`targetProvider/*[:effort]`): swap provider, preserve model id.
        const targetProvider = parsed.ref.provider;
        const bareId = failingModel.id.includes("/")
          ? failingModel.id.slice(failingModel.id.lastIndexOf("/") + 1)
          : failingModel.id;
        matched =
          this.matchAvailableModel({ provider: targetProvider, id: failingModel.id }, availableModels) ??
          this.matchAvailableModel({ provider: targetProvider, id: bareId }, availableModels);
      } else {
        matched = this.matchAvailableModelWithRedirects(parsed.ref, availableModels);
      }
      if (!matched || this.isModelBlocked(matched.provider, matched.id)) continue;
      const key = `${matched.provider}/${matched.id}`;
      if (seenResolved.has(key)) continue;
      seenResolved.add(key);
      out.push({
        spec: rawSpec,
        model: { provider: matched.provider, id: matched.id },
        ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
      });
    }
    return out;
  }

  /** Hydrates persisted cooldown/pause entries from `store.kv` if attached. */
  async ensureHealthLoaded(): Promise<void> {
    const store = this.kernel.services.tryGet<Store>("store");
    if (store) {
      this.health.attachStore(store);
      await this.health.loadFromStore();
    }
  }

  /**
   * Records that `provider` hit a hard quota (backward-compatible wrapper around `health`).
   * Until `until`, dispatch and model fallback skip it. Returns `true` the first time a
   * provider enters the exhausted state, so callers alert only once.
   */
  markProviderQuotaExhausted(
    provider: string,
    reason: string,
    until: number,
    options?: {
      readonly modelId?: string;
      readonly scope?: "provider" | "model";
      readonly resetSource?: "error" | "usage" | "heuristic";
    },
  ): boolean {
    const res = this.health.recordFailure({
      provider,
      modelId: options?.modelId,
      scope: options?.scope ?? "provider",
      kind: "quota-exhausted",
      reason,
      until,
      resetSource: options?.resetSource,
    });
    return res.enteredCooldown;
  }

  getProviderQuotaExhaustion(
    provider: string,
    now: number = Date.now(),
    modelId?: string,
  ): ProviderQuotaExhaustion | undefined {
    const entry = this.health.inspect(provider, modelId, now);
    if (!entry) return undefined;
    if (entry.state === "half-open" && !entry.probing) return undefined;
    return {
      reason: entry.reason,
      until: entry.until ?? Number.MAX_SAFE_INTEGER,
    };
  }

  recordModelFailure(input: RecordFailureInput): RecordFailureResult {
    return this.health.recordFailure(input);
  }

  recordModelSuccess(provider: string, modelId?: string, now?: number): boolean {
    return this.health.recordSuccess(provider, modelId, now);
  }

  inspectModelHealth(
    provider: string,
    modelId?: string,
    now?: number,
  ): ModelHealthEntry | undefined {
    return this.health.inspect(provider, modelId, now);
  }

  isModelBlocked(provider: string, modelId?: string, now?: number): boolean {
    return this.health.isBlocked(provider, modelId, now);
  }

  acquireHalfOpenProbe(provider: string, modelId?: string, now?: number): boolean {
    return this.health.acquireProbeIfHalfOpen(provider, modelId, now);
  }

  releaseHalfOpenProbe(provider: string, modelId?: string): void {
    this.health.releaseProbe(provider, modelId);
  }

  listModelHealth(now?: number): readonly ModelHealthEntry[] {
    return this.health.list(now);
  }

  clearModelHealth(target?: string, now?: number): number {
    return this.health.clear(target, now);
  }

  pauseModelHealth(input: {
    readonly target: string;
    readonly durationMs?: number;
    readonly reason?: string;
    readonly now?: number;
  }): ModelHealthEntry {
    return this.health.pause(input);
  }

  clearProviderAutoCooldowns(
    provider: string,
    kinds?: readonly Exclude<ModelHealthKind, "manual-pause">[],
    now?: number,
  ): number {
    return this.health.clearProviderAutoCooldowns(provider, kinds, now);
  }

  /**
   * Best-effort lookup of the earliest exhausted-window `resetsAt` from cached or quick
   * `getProviderUsage` telemetry, so quota cooldowns use exact reset timestamps when available.
   */
  async lookupUsageResetAt(
    provider: string,
    modelId?: string,
    now: number = Date.now(),
  ): Promise<number | undefined> {
    const report = await this.getProviderUsage(
      provider,
      modelId ? { modelId } : {},
      { timeoutMs: 800 },
    );
    if (!report?.windows?.length) return undefined;
    const exhausted = report.windows.filter(
      (w) =>
        w.status === "exhausted" ||
        w.usedPercent >= 100 ||
        (w.remainingPercent !== undefined && w.remainingPercent <= 0),
    );
    const candidates = (exhausted.length > 0 ? exhausted : report.windows)
      .map((w) => w.resetsAt)
      .filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > now)
      .sort((a, b) => a - b);
    return candidates[0];
  }

  /** Persists the display order of model roles (`modelRoleOrder`). */
  async reorderModelRoles(
    order: readonly string[],
    options?: { readonly scope?: WritableConfigScope; readonly cwd?: string },
  ): Promise<readonly ModelRoleView[]> {
    const scope: WritableConfigScope = options?.scope ?? "global";
    const layeredSvc = resolveLayeredConfigService(this.configStore);
    const result = layeredSvc.set("modelRoleOrder", order, { scope, cwd: options?.cwd });
    this.configStore.invalidateCache();
    const list = await this.listModelRoles(options?.cwd);
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, { modelRoles: list });
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: "modelRoleOrder",
      scope,
      value: result.value,
    });
    return list;
  }

  async setModelRole(
    name: string,
    model: string,
    label?: string,
    options?: {
      readonly scope?: WritableConfigScope;
      readonly cwd?: string;
      /** Replaces the role's backup chain; `[]` clears it, `undefined` leaves it unchanged. */
      readonly fallbacks?: readonly string[];
    },
  ): Promise<readonly ModelRoleView[]> {
    const cleanName = name.trim();
    const cleanModel = model.trim();
    if (!cleanName) {
      throw new AppError("INVALID_CONFIG_VALUE", -32602, "Model role name is required");
    }
    if (!cleanModel) {
      throw new AppError("INVALID_CONFIG_VALUE", -32602, "Model reference is required");
    }
    const cleanFallbacks = options?.fallbacks?.map((f) => f.trim()).filter(Boolean);
    for (const spec of cleanFallbacks ?? []) {
      if (!this.parseModelWithOptionalLevel(spec).ref.provider) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Backup model "${spec}" must be written as provider/model`,
        );
      }
    }
    const scope: WritableConfigScope = options?.scope ?? "global";
    const layeredSvc = resolveLayeredConfigService(this.configStore);
    const cleanLabel = label?.trim() || undefined;
    const preservedLabel =
      cleanLabel ??
      readModelRolesLayeredConfig(this.configStore, options?.cwd)[cleanName]
        ?.layerValues[scope]?.label;

    layeredSvc.set(
      `modelRoles.${cleanName}`,
      {
        model: cleanModel,
        ...(preservedLabel ? { label: preservedLabel } : {}),
      },
      { scope, cwd: options?.cwd },
    );
    if (cleanFallbacks) {
      const chainKey = `retry.fallbackChains.${cleanName}`;
      if (cleanFallbacks.length > 0) {
        layeredSvc.set(chainKey, cleanFallbacks, { scope, cwd: options?.cwd });
      } else {
        layeredSvc.unset(chainKey, { scope, cwd: options?.cwd });
      }
    }
    this.configStore.invalidateCache();

    // Keep global `models.tiers` in lockstep when global `default`/`fast`/`strong` role is updated
    if (
      scope === "global" &&
      (cleanName === "fast" || cleanName === "default" || cleanName === "strong")
    ) {
      this.configStore.update((current) => ({
        ...current,
        models: {
          ...current.models,
          tiers: {
            ...(current.models?.tiers ?? {}),
            [cleanName]: cleanModel,
          },
        },
      }));
      layeredSvc.invalidateCache(this.configStore.filePath);
    }

    const list = await this.listModelRoles(options?.cwd);
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, { modelRoles: list });
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: `modelRoles.${cleanName}`,
      scope,
      value: { model: cleanModel, ...(preservedLabel ? { label: preservedLabel } : {}) },
    });
    return list;
  }

  async removeModelRole(
    name: string,
    options?: { readonly scope?: WritableConfigScope; readonly cwd?: string },
  ): Promise<readonly ModelRoleView[]> {
    const cleanName = name.trim();
    if (!cleanName) {
      throw new AppError("INVALID_CONFIG_VALUE", -32602, "Model role name is required");
    }
    const scope: WritableConfigScope = options?.scope ?? "global";
    const layeredSvc = resolveLayeredConfigService(this.configStore);
    layeredSvc.unset(`modelRoles.${cleanName}`, { scope, cwd: options?.cwd });
    layeredSvc.unset(`retry.fallbackChains.${cleanName}`, { scope, cwd: options?.cwd });
    this.configStore.invalidateCache();

    if (
      scope === "global" &&
      (cleanName === "fast" || cleanName === "default" || cleanName === "strong")
    ) {
      this.configStore.update((current) => {
        const nextTiers: Record<string, string> = { ...(current.models?.tiers ?? {}) };
        delete nextTiers[cleanName];
        return {
          ...current,
          models: {
            ...current.models,
            tiers: nextTiers as ModelTierMap,
          },
        };
      });
      layeredSvc.invalidateCache(this.configStore.filePath);
    }

    const list = await this.listModelRoles(options?.cwd);
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, { modelRoles: list });
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: `modelRoles.${cleanName}`,
      scope,
      value: null,
    });
    return list;
  }

  /**
   * Resolves a model spec string or ordered fallback array (`@<roleName>` or
   * `<provider/model[:thinkingLevel]>`) to the first available model.
   */
  async resolveModelSpec(
    spec: string | readonly string[],
    cwd?: string,
  ): Promise<ResolvedModelSpecResult | undefined> {
    const candidates = Array.isArray(spec) ? spec : [spec];
    const availableModels = await this.listModels({ includeUnavailable: false });
    const hasRoleRef = candidates.some((c) => c.trim().startsWith("@"));
    const roleMap = hasRoleRef
      ? new Map(
          (await this.listModelRoles(cwd, availableModels)).map((r) => [r.name, r]),
        )
      : undefined;

    for (const rawCandidate of candidates) {
      const candidate = rawCandidate.trim();
      if (!candidate) continue;

      if (candidate.startsWith("@")) {
        const roleName = candidate.slice(1).trim();
        const roleEntry = roleMap?.get(roleName);
        if (roleEntry?.available && roleEntry.resolvedModel) {
          const isBlocked =
            roleEntry.resolvedModel.provider !== undefined &&
            this.isModelBlocked(roleEntry.resolvedModel.provider, roleEntry.resolvedModel.id);
          if (!isBlocked) {
            return {
              model: roleEntry.resolvedModel,
              ...(roleEntry.thinkingLevel
                ? { thinkingLevel: roleEntry.thinkingLevel }
                : {}),
              ...(roleEntry.label ? { label: roleEntry.label } : {}),
              matchedSpec: candidate,
            };
          }
          // Primary role model is cooling/paused: transparently use the first healthy fallback.
          const backup = (await this.resolveRoleFallbackCandidates(roleName, cwd))[0];
          if (backup) {
            return {
              model: backup.model,
              ...(backup.thinkingLevel ?? roleEntry.thinkingLevel
                ? { thinkingLevel: backup.thinkingLevel ?? roleEntry.thinkingLevel }
                : {}),
              ...(roleEntry.label ? { label: roleEntry.label } : {}),
              matchedSpec: backup.spec,
            };
          }
        }
        continue;
      }

      const parsed = this.parseModelWithOptionalLevel(candidate);
      const matched = this.matchAvailableModel(parsed.ref, availableModels);
      if (matched) {
        if (this.isModelBlocked(matched.provider, matched.id)) {
          continue;
        }
        return {
          model: { provider: matched.provider, id: matched.id },
          ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
          matchedSpec: candidate,
        };
      }
    }

    return undefined;
  }

  /**
   * Resolves a judge/auxiliary model specification supporting `@role`,
   * `provider/model[:effort]`, and tier names/aliases (`strong`/`slow`,
   * `default`, `fast`/`smol`). Shared by TeamWatchService and AppPluginHost.
   */
  async resolveJudgeModelSpec(
    spec: string,
    cwd?: string,
  ): Promise<ResolvedModelSpecResult | undefined> {
    const trimmed = spec.trim();
    if (!trimmed) return undefined;

    const direct = await this.resolveModelSpec(trimmed, cwd);
    if (direct?.model) {
      return direct;
    }

    const lower = trimmed.toLowerCase();
    const tierAlias: ModelTier | undefined =
      lower === "strong" || lower === "slow"
        ? "strong"
        : lower === "fast" || lower === "smol"
          ? "fast"
          : lower === "default"
            ? "default"
            : undefined;

    if (tierAlias) {
      const tiers = await this.getTiers(cwd);
      const matched = tiers.find(
        (t) => t.tier === tierAlias && t.available && t.model,
      );
      if (matched?.model) {
        return {
          model: {
            provider: matched.model.provider,
            id: matched.model.id,
          },
          matchedSpec: trimmed,
        };
      }
    }

    return undefined;
  }

  async getLeadCandidates(
    cwd?: string,
    options?: { readonly runtimeId?: string },
  ): Promise<LeadCandidatesView> {
    const [availableModels, roles] = await Promise.all([
      this.listModels({
        includeUnavailable: false,
        ...(options?.runtimeId ? { runtimeId: options.runtimeId } : {}),
      }),
      this.listModelRoles(cwd),
    ]);
    const layeredLead = readLeadCandidatesLayeredConfig(this.configStore, cwd);
    const leadWarningMap = new Map<string, string>();
    for (const w of detectSingleProviderFallbackWarnings({
      chains: {},
      leadCandidates: layeredLead.candidates,
    })) {
      if (w.scope === "leadCandidate") {
        leadWarningMap.set(w.key, w.message);
      }
    }

    const candidates: LeadCandidateView[] = layeredLead.candidates.map((entry) => {
      const parsed = this.parseModelWithOptionalLevel(entry.model);
      const matched = this.matchAvailableModelWithRedirects(parsed.ref, availableModels);
      const health = matched
        ? this.inspectModelHealth(matched.provider, matched.id)
        : undefined;
      const blocked = Boolean(matched && this.isModelBlocked(matched.provider, matched.id));
      const quotaExhausted = blocked && health?.kind === "quota-exhausted";
      const fallbackWarning = leadWarningMap.get(entry.model);
      return {
        model: entry.model,
        ...(entry.when ? { when: entry.when } : {}),
        enabled: entry.enabled !== false,
        resolvedModel: matched
          ? { provider: matched.provider, id: matched.id }
          : parsed.ref,
        ...(matched
          ? { resolvedModelDisplayName: matched.displayName ?? matched.name }
          : {}),
        ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
        available: Boolean(matched) && !blocked,
        ...(quotaExhausted ? { quotaExhausted } : {}),
        ...(health ? { health } : {}),
        ...(fallbackWarning ? { fallbackWarning } : {}),
        ...(entry.fallbacks?.length
          ? {
              fallbacks: entry.fallbacks.map((spec) => {
                const m = this.matchAvailableModel(
                  this.parseModelWithOptionalLevel(spec).ref,
                  availableModels,
                );
                const fbHealth = m ? this.inspectModelHealth(m.provider, m.id) : undefined;
                const fbBlocked = Boolean(m && this.isModelBlocked(m.provider, m.id));
                return {
                  model: spec,
                  available: Boolean(m) && !fbBlocked,
                  ...(fbHealth ? { health: fbHealth } : {}),
                };
              }),
            }
          : {}),
      };
    });

    const routerRole = layeredLead.routerRole || "fast";
    let routerModel: string | undefined;
    let routerModelDisplayName: string | undefined;
    let routerThinkingLevel: ThinkingLevel | undefined;
    let routerAvailable = false;

    if (layeredLead.routerConfiguredModel) {
      const parsedRouter = this.parseModelWithOptionalLevel(
        layeredLead.routerConfiguredModel,
      );
      const matchedRouter = this.matchAvailableModel(
        parsedRouter.ref,
        availableModels,
      );
      routerModel = matchedRouter
        ? `${matchedRouter.provider}/${matchedRouter.id}`
        : layeredLead.routerConfiguredModel;
      routerModelDisplayName = matchedRouter
        ? (matchedRouter.displayName ?? matchedRouter.name)
        : undefined;
      routerThinkingLevel = parsedRouter.thinkingLevel;
      routerAvailable = Boolean(matchedRouter);
    } else {
      const routerRoleEntry =
        roles.find((r) => r.name === routerRole) ??
        roles.find((r) => r.name === "fast") ??
        roles.find((r) => r.name === "smol");
      routerModel = routerRoleEntry?.model;
      routerModelDisplayName = routerRoleEntry?.resolvedModelDisplayName;
      routerThinkingLevel = routerRoleEntry?.thinkingLevel;
      routerAvailable = Boolean(routerRoleEntry?.available);
    }

    return {
      candidates,
      source: layeredLead.source,
      definedScopes: layeredLead.definedScopes,
      routerRole,
      ...(layeredLead.routerConfiguredModel
        ? { routerConfiguredModel: layeredLead.routerConfiguredModel }
        : {}),
      ...(routerModel ? { routerModel } : {}),
      ...(routerModelDisplayName ? { routerModelDisplayName } : {}),
      ...(routerThinkingLevel ? { routerThinkingLevel } : {}),
      routerAvailable,
      routerTimeoutMs: layeredLead.routerTimeoutMs,
    };
  }

  async setLeadCandidates(
    candidates: readonly LeadCandidateEntry[] | undefined,
    options?: {
      readonly scope?: WritableConfigScope;
      readonly cwd?: string;
      readonly routerModel?: string | null;
    },
  ): Promise<LeadCandidatesView> {
    const scope: WritableConfigScope = options?.scope ?? "global";
    const layeredSvc = resolveLayeredConfigService(this.configStore);

    if (candidates !== undefined) {
      const cleaned: LeadCandidateEntry[] = [];
      const seenModels = new Set<string>();
      for (const item of candidates) {
        const model = item.model?.trim() ?? "";
        if (!model) continue;
        if (seenModels.has(model)) continue;
        seenModels.add(model);
        const when = item.when?.trim() || undefined;
        const fallbacks = [
          ...new Set(
            (item.fallbacks ?? [])
              .map((f) => f.trim())
              .filter((f) => f.length > 0 && f !== model),
          ),
        ];
        for (const spec of fallbacks) {
          if (!this.parseModelWithOptionalLevel(spec).ref.provider) {
            throw new AppError(
              "INVALID_CONFIG_VALUE",
              -32602,
              `Backup model "${spec}" must be written as provider/model`,
            );
          }
        }
        cleaned.push({
          model,
          ...(when ? { when } : {}),
          ...(item.enabled === false ? { enabled: false } : {}),
          ...(fallbacks.length > 0 ? { fallbacks } : {}),
        });
      }
      if (cleaned.length === 0) {
        layeredSvc.unset("session.leadCandidates", { scope, cwd: options?.cwd });
      } else {
        layeredSvc.set("session.leadCandidates", cleaned, {
          scope,
          cwd: options?.cwd,
        });
      }
    }

    if (options?.routerModel !== undefined) {
      const trimmedRouter = options.routerModel?.trim() ?? "";
      if (!trimmedRouter) {
        layeredSvc.unset("session.leadRouter.model", { scope, cwd: options?.cwd });
      } else {
        layeredSvc.set("session.leadRouter.model", trimmedRouter, {
          scope,
          cwd: options?.cwd,
        });
      }
    }

    this.configStore.invalidateCache();

    const nextView = await this.getLeadCandidates(options?.cwd);
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
      reason: "leadCandidates.set",
      scope,
      leadCandidates: nextView,
    });
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: "session.leadCandidates",
      scope,
      value: nextView.candidates,
    });
    return nextView;
  }

  async addLeadCandidate(
    entry: LeadCandidateEntry,
    options?: { readonly scope?: WritableConfigScope; readonly cwd?: string },
  ): Promise<LeadCandidatesView> {
    const model = entry.model.trim();
    if (!model) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Lead candidate model reference is required",
      );
    }
    const scope: WritableConfigScope = options?.scope ?? "global";
    const layeredLead = readLeadCandidatesLayeredConfig(
      this.configStore,
      options?.cwd,
    );
    const baseList: LeadCandidateEntry[] = [
      ...(layeredLead.layerValues[scope] ?? layeredLead.candidates),
    ];
    const when = entry.when?.trim() || undefined;
    const idx = baseList.findIndex((c) => c.model === model);
    if (idx >= 0) {
      const prev = baseList[idx]!;
      baseList[idx] = {
        model,
        ...(when !== undefined ? { when } : prev.when ? { when: prev.when } : {}),
        ...(prev.enabled === false ? { enabled: false } : {}),
        ...(entry.fallbacks
          ? { fallbacks: entry.fallbacks }
          : prev.fallbacks
            ? { fallbacks: prev.fallbacks }
            : {}),
      };
    } else {
      baseList.push({
        model,
        ...(when ? { when } : {}),
        ...(entry.enabled === false ? { enabled: false } : {}),
        ...(entry.fallbacks?.length ? { fallbacks: entry.fallbacks } : {}),
      });
    }
    return this.setLeadCandidates(baseList, options);
  }

  /**
   * Invalidates cached provider usage reports (all providers or a specific one).
   */
  invalidateUsageCache(providerId?: string): void {
    if (!providerId) {
      this.usageCache.clear();
      return;
    }
    const prefix = `${providerId}|`;
    for (const key of this.usageCache.keys()) {
      if (key.startsWith(prefix)) {
        this.usageCache.delete(key);
      }
    }
  }

  /**
   * Queries a provider plugin's optional `getUsage` hook with short-TTL caching
   * and fail-open timeout isolation. Completely provider-agnostic.
   */
  async getProviderUsage(
    providerId: string,
    ctx: ModelUsageContext = {},
    options?: {
      readonly forceRefresh?: boolean;
      readonly timeoutMs?: number;
      readonly ttlMs?: number;
    },
  ): Promise<ModelUsageReport | null> {
    const normalizedProvider = providerId.trim();
    if (!normalizedProvider || !this.isProviderEnabled(normalizedProvider)) {
      return null;
    }
    const entry = this.kernel.contributions
      .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
      .find((e) => e.item.id === normalizedProvider);
    if (!entry || typeof entry.item.getUsage !== "function") {
      return null;
    }

    const cacheKey = `${normalizedProvider}|${ctx.modelId ?? ""}|${ctx.servedModelId ?? ""}`;
    const ttlMs = options?.ttlMs ?? 60_000;
    const now = Date.now();
    if (!options?.forceRefresh) {
      const cached = this.usageCache.get(cacheKey);
      if (cached && now - cached.at < ttlMs) {
        return cached.report;
      }
    }

    const timeoutMs =
      options?.timeoutMs ?? (options?.forceRefresh ? 30_000 : 1500);
    const effectiveCtx: ModelUsageContext = options?.forceRefresh
      ? { ...ctx, forceRefresh: true }
      : ctx;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const report = await Promise.race<ModelUsageReport | null | undefined>([
        Promise.resolve(entry.item.getUsage(effectiveCtx)),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
          timer.unref?.();
        }),
      ]);
      const normalized =
        report && typeof report === "object" && Array.isArray(report.windows)
          ? report
          : null;
      // Only successful reports are cached. A cold provider (e.g. a plugin
      // returning null while its quota fetch is still in flight) must be
      // retried on the next read, otherwise the null sticks for the full TTL
      // and a later background invalidation may land before this write.
      if (normalized) {
        this.usageCache.set(cacheKey, { at: now, report: normalized });
        this.health.reconcileUsage(normalizedProvider, normalized, now, ctx.modelId);
      }
      return normalized;
    } catch {
      return null;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async setLeadCandidateEnabled(
    target: string | number,
    enabled: boolean,
    options?: { readonly scope?: WritableConfigScope; readonly cwd?: string },
  ): Promise<LeadCandidatesView> {
    const scope: WritableConfigScope = options?.scope ?? "global";
    const layeredLead = readLeadCandidatesLayeredConfig(
      this.configStore,
      options?.cwd,
    );
    const baseList: LeadCandidateEntry[] = [
      ...(layeredLead.layerValues[scope] ?? layeredLead.candidates),
    ];

    const asNum =
      typeof target === "number"
        ? target
        : /^\d+$/.test(target.trim())
          ? Number.parseInt(target.trim(), 10)
          : Number.NaN;
    const idx =
      Number.isInteger(asNum) && asNum >= 0 && asNum < baseList.length
        ? asNum
        : baseList.findIndex((c) => c.model === String(target).trim());
    if (idx < 0) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        `Lead candidate "${target}" not found`,
      );
    }
    baseList[idx] = {
      ...baseList[idx]!,
      ...(enabled ? {} : { enabled: false }),
    };
    if (enabled) {
      delete (baseList[idx] as { enabled?: boolean }).enabled;
    }
    return this.setLeadCandidates(baseList, options);
  }

  async removeLeadCandidate(
    target: string | number,
    options?: { readonly scope?: WritableConfigScope; readonly cwd?: string },
  ): Promise<LeadCandidatesView> {
    const scope: WritableConfigScope = options?.scope ?? "global";
    const layeredLead = readLeadCandidatesLayeredConfig(
      this.configStore,
      options?.cwd,
    );
    const baseList: LeadCandidateEntry[] = [
      ...(layeredLead.layerValues[scope] ?? layeredLead.candidates),
    ];

    const asNum =
      typeof target === "number"
        ? target
        : /^\d+$/.test(target.trim())
          ? Number.parseInt(target.trim(), 10)
          : Number.NaN;

    const filtered = Number.isInteger(asNum) && asNum >= 0 && asNum < baseList.length
      ? baseList.filter((_, i) => i !== asNum)
      : baseList.filter((c) => c.model !== String(target).trim());

    return this.setLeadCandidates(filtered, options);
  }

  // ── Model route redirects & execution plan resolution ────────

  /** Lists configured global model route redirect rules (`models.redirects`). */
  listRedirects(): readonly StoredModelRedirectRule[] {
    const cfg = this.configStore.read();
    return cfg.models?.redirects ? cfg.models.redirects.map((r) => ({ ...r })) : [];
  }

  /**
   * Adds or updates a model route redirect rule keyed by `rule.from`.
   * Validates pattern syntax and rejects configurations that introduce cycles.
   */
  setRedirect(rule: StoredModelRedirectRule): readonly StoredModelRedirectRule[] {
    const normalized = normalizeModelRedirectRule(rule);
    const validation = validateModelRedirectRule(normalized);
    if (!validation.ok) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        validation.error ?? "Invalid model redirect rule",
      );
    }

    const existing = this.listRedirects();
    const idx = existing.findIndex((r) => r.from === normalized.from);
    const next =
      idx >= 0
        ? existing.map((r, i) => (i === idx ? normalized : r))
        : [...existing, normalized];

    const cycles = detectModelRedirectCycles(next);
    if (cycles.length > 0) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        cycles[0]!,
        { cycles },
      );
    }

    this.configStore.update((cfg) => ({
      ...cfg,
      models: {
        ...cfg.models,
        redirects: next,
      },
    }));
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
      reason: "redirects.updated",
    });
    return this.listRedirects();
  }

  /** Removes a model route redirect rule by its exact `from` pattern. */
  removeRedirect(from: string): readonly StoredModelRedirectRule[] {
    const trimmed = from.trim();
    if (!trimmed) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        'Redirect "from" pattern cannot be empty',
      );
    }
    const existing = this.listRedirects();
    const next = existing.filter((r) => r.from !== trimmed);
    this.configStore.update((cfg) => {
      const nextModels = { ...cfg.models };
      if (next.length > 0) {
        nextModels.redirects = next;
      } else {
        delete (nextModels as { redirects?: readonly StoredModelRedirectRule[] }).redirects;
      }
      return {
        ...cfg,
        models: nextModels,
      };
    });
    this.kernel.events.emit(MODEL_UPDATED_TOPIC, {
      reason: "redirects.updated",
    });
    return this.listRedirects();
  }

  private isCandidateUsable(
    ref: ModelRef,
    availableModels: readonly ModelListEntry[],
    options?: {
      readonly ignoreHealth?: boolean;
      readonly excludeTargets?: ReadonlySet<string>;
    },
  ): ModelListEntry | undefined {
    const matched = this.matchAvailableModel(ref, availableModels);
    if (!matched) return undefined;
    const key = `${matched.provider}/${matched.id}`;
    if (options?.excludeTargets?.has(key)) return undefined;
    if (!options?.ignoreHealth && this.isModelBlocked(matched.provider, matched.id)) {
      return undefined;
    }
    return matched;
  }

  /** Pairs every redirect target of `chain` with its usable model entry, in declared order. */
  private checkRedirectTargets(
    chain: ModelRedirectChainResult,
    availableModels: readonly ModelListEntry[],
    options?: {
      readonly ignoreHealth?: boolean;
      readonly excludeTargets?: ReadonlySet<string>;
    },
  ): readonly (ModelRedirectTarget & { readonly entry: ModelListEntry | undefined })[] {
    return chain.targets.map((t) => ({
      ...t,
      entry: this.isCandidateUsable(parseModelRefString(t.target), availableModels, options),
    }));
  }

  /**
   * Resolves a configured/logical `ModelRef` into a concrete execution plan using
   * `models.redirects` and optional provider-supplied `resolveModelCandidates`.
   */
  async resolveExecutionPlan(
    model: ModelRef,
    options?: {
      readonly preferredRuntimeId?: string;
      readonly ignoreHealth?: boolean;
      readonly excludeTargets?: ReadonlySet<string>;
      readonly preloadedAvailable?: readonly ModelListEntry[];
    },
  ): Promise<ModelExecutionPlan> {
    const configured: ModelRef = {
      ...(model.provider?.trim() ? { provider: model.provider.trim() } : {}),
      id: model.id.trim(),
    };
    const configuredStr = formatModelRefString(configured);
    const enabledRules = this.listRedirects().filter((r) => r.enabled !== false);
    if (enabledRules.length === 0) {
      return {
        configured,
        target: configured,
        runtimeId: this.resolveRuntimeIdForModel(configured, options?.preferredRuntimeId),
        redirected: false,
        matchedRules: [],
        expandedFallbacks: [],
        strategy: "direct",
        trace: ["no enabled redirect rules"],
      };
    }

    const availableModels =
      options?.preloadedAvailable ??
      (await this.listModels({ includeUnavailable: false }));
    const trace: string[] = [];
    const disabledSnapshot = this.buildDisabledRoutingSnapshot();

    // Disabled source models (or models of a disabled provider) are unavailable
    // outright and never map through redirect rules.
    if (this.isModelDisabledInSettings(configured, disabledSnapshot)) {
      trace.push(`source model "${configuredStr}" is disabled in Mira; skipping redirects`);
      return {
        configured,
        target: configured,
        runtimeId: this.resolveRuntimeIdForModel(configured, options?.preferredRuntimeId),
        redirected: false,
        matchedRules: [],
        expandedFallbacks: [],
        strategy: "direct",
        trace,
      };
    }

    // 1. Direct redirect match on configured ref
    const direct = resolveRedirectChain(configuredStr, enabledRules);
    if (direct.cycleDetected) {
      trace.push(`cycle detected while resolving "${configuredStr}"; keeping original`);
      return {
        configured,
        target: configured,
        runtimeId: this.resolveRuntimeIdForModel(configured, options?.preferredRuntimeId),
        redirected: false,
        matchedRules: direct.matchedRules,
        expandedFallbacks: [],
        strategy: "direct",
        trace,
      };
    }
    if (direct.matched) {
      const targetRef = parseModelRefString(direct.target);
      const targets = this.checkRedirectTargets(direct, availableModels, options);
      const targetNames = targets.map((t) => `"${t.target}"`).join(", ");
      const selectedTarget = targets.find((t) => t.entry);
      const usableTarget = selectedTarget?.entry;
      if (selectedTarget && usableTarget) {
        const normalizedTarget: ModelRef = {
          provider: usableTarget.provider,
          id: usableTarget.id,
        };
        const expandedFallbacks: ModelRef[] = [];
        for (const t of targets) {
          if (t === selectedTarget) {
            trace.push(`direct redirect: ${configuredStr} → ${t.target} (selected)`);
          } else if (t.entry) {
            trace.push(`direct redirect: ${configuredStr} → ${t.target} (fallback)`);
            expandedFallbacks.push({ provider: t.entry.provider, id: t.entry.id });
          } else {
            trace.push(
              `direct redirect: ${configuredStr} → ${t.target} (unavailable/cooling down, skipped)`,
            );
          }
        }
        if (direct.fallbackOnUnavailable) {
          const usableOriginal = this.isCandidateUsable(configured, availableModels, options);
          if (
            usableOriginal &&
            `${usableOriginal.provider}/${usableOriginal.id}` !==
              `${normalizedTarget.provider}/${normalizedTarget.id}`
          ) {
            expandedFallbacks.push({
              provider: usableOriginal.provider,
              id: usableOriginal.id,
            });
          }
        }
        return {
          configured,
          target: normalizedTarget,
          runtimeId: this.resolveRuntimeIdForModel(
            normalizedTarget,
            options?.preferredRuntimeId,
          ),
          redirected: true,
          matchedRules: selectedTarget.matchedRules,
          expandedFallbacks,
          strategy: "direct",
          trace,
        };
      }

      if (direct.fallbackOnUnavailable) {
        trace.push(
          `direct redirect target ${targetNames} unavailable or cooling down; falling back to "${configuredStr}"`,
        );
        return {
          configured,
          target: configured,
          runtimeId: this.resolveRuntimeIdForModel(configured, options?.preferredRuntimeId),
          redirected: false,
          matchedRules: direct.matchedRules,
          expandedFallbacks: [],
          strategy: "direct",
          trace,
        };
      }

      trace.push(
        `direct redirect target ${targetNames} unavailable (fallbackOnUnavailable=false)`,
      );
      return {
        configured,
        target: targetRef,
        runtimeId: this.resolveRuntimeIdForModel(targetRef, options?.preferredRuntimeId),
        redirected: true,
        matchedRules: direct.matchedRules,
        expandedFallbacks: [],
        strategy: "direct",
        trace,
      };
    }

    // 2. Provider candidate expansion (e.g. routing groups)
    if (configured.provider) {
      const providerEntry = this.kernel.contributions
        .getEntries<ModelProvider>(MODEL_PROVIDER_POINT)
        .find((e) => e.item.id === configured.provider)?.item;
      if (typeof providerEntry?.resolveModelCandidates === "function") {
        const expansion = await Promise.resolve()
          .then(() => providerEntry.resolveModelCandidates!(configured.id))
          .catch(() => undefined);
        if (expansion && expansion.candidates.length > 0) {
          const strategy = expansion.strategy ?? "order";
          if (strategy === "pace") {
            trace.push(
              `provider "${configured.provider}" declared strategy=pace; keeping "${configuredStr}" atomic`,
            );
            return {
              configured,
              target: configured,
              runtimeId: this.resolveRuntimeIdForModel(
                configured,
                options?.preferredRuntimeId,
              ),
              redirected: false,
              matchedRules: [],
              expandedFallbacks: [],
              strategy: "pace",
              trace,
            };
          }

          const mapped = expansion.candidates.map((candId) => {
            const candRefStr = `${configured.provider}/${candId}`;
            return {
              candId,
              candRefStr,
              candRef: parseModelRefString(candRefStr),
              chain: resolveRedirectChain(candRefStr, enabledRules),
            };
          });

          const hasAnyRedirect = mapped.some((m) => m.chain.matched);
          if (!hasAnyRedirect) {
            trace.push(
              `expanded ${mapped.length} order candidates; none matched redirect rules, keeping "${configuredStr}"`,
            );
            return {
              configured,
              target: configured,
              runtimeId: this.resolveRuntimeIdForModel(
                configured,
                options?.preferredRuntimeId,
              ),
              redirected: false,
              matchedRules: [],
              expandedFallbacks: [],
              strategy: "order",
              trace,
            };
          }

          let selectedIndex = -1;
          let selectedRef: ModelRef | undefined;
          let selectedRules: readonly StoredModelRedirectRule[] = [];
          // Usable targets left in the selected candidate's own redirect rule.
          let selectedRemainingTargets: readonly ModelListEntry[] = [];
          let selectedWasRedirected = false;
          let skippedEarlierCandidate = false;

          for (let i = 0; i < mapped.length; i++) {
            const item = mapped[i]!;
            if (this.isModelDisabledInSettings(item.candRef, disabledSnapshot)) {
              trace.push(`candidate #${i + 1}: ${item.candRefStr} (disabled in Mira, skipped)`);
              skippedEarlierCandidate = true;
              continue;
            }
            if (item.chain.matched) {
              const remaining: ModelListEntry[] = [];
              for (const t of this.checkRedirectTargets(item.chain, availableModels, options)) {
                const label = `candidate #${i + 1}: ${item.candRefStr} → ${t.target}`;
                if (!t.entry) {
                  trace.push(`${label} (unavailable/cooling down, skipped)`);
                } else if (selectedRef) {
                  trace.push(`${label} (fallback)`);
                  remaining.push(t.entry);
                } else {
                  selectedIndex = i;
                  selectedRef = { provider: t.entry.provider, id: t.entry.id };
                  selectedRules = t.matchedRules;
                  selectedWasRedirected = true;
                  trace.push(`${label} (selected)`);
                }
              }
              if (selectedRef) {
                selectedRemainingTargets = remaining;
                break;
              }
              skippedEarlierCandidate = true;
              continue;
            }

            const usableCand = this.isCandidateUsable(
              item.candRef,
              availableModels,
              options,
            );
            if (usableCand) {
              if (i === 0 && !skippedEarlierCandidate) {
                // First healthy candidate is unredirected: keep logical group untouched
                // so the provider retains native routing & session affinity.
                trace.push(
                  `candidate #1 (${item.candRefStr}) is healthy and unredirected; preserving "${configuredStr}"`,
                );
                return {
                  configured,
                  target: configured,
                  runtimeId: this.resolveRuntimeIdForModel(
                    configured,
                    options?.preferredRuntimeId,
                  ),
                  redirected: false,
                  matchedRules: [],
                  expandedFallbacks: [],
                  strategy: "order",
                  trace,
                };
              }
              selectedIndex = i;
              selectedRef = { provider: usableCand.provider, id: usableCand.id };
              selectedRules = [];
              selectedWasRedirected = false;
              trace.push(`candidate #${i + 1}: ${item.candRefStr} (selected after skip)`);
              break;
            }
            trace.push(
              `candidate #${i + 1}: ${item.candRefStr} (unavailable/cooling down, skipped)`,
            );
            skippedEarlierCandidate = true;
          }

          if (selectedIndex >= 0 && selectedRef) {
            const expandedFallbacks: ModelRef[] = [];
            const seenKeys = new Set<string>([formatModelRefString(selectedRef)]);
            const pushFallback = (entry: ModelListEntry | undefined) => {
              if (!entry) return;
              const key = `${entry.provider}/${entry.id}`;
              if (seenKeys.has(key)) return;
              seenKeys.add(key);
              expandedFallbacks.push({ provider: entry.provider, id: entry.id });
            };

            // Remaining targets of the selected redirect rule come before other candidates.
            for (const entry of selectedRemainingTargets) pushFallback(entry);

            // Then add remaining usable candidates after selectedIndex so failover
            // moves cleanly to the next upstream rather than retrying an exhausted one.
            for (let j = selectedIndex + 1; j < mapped.length; j++) {
              const rem = mapped[j]!;
              if (this.isModelDisabledInSettings(rem.candRef, disabledSnapshot)) {
                continue;
              }
              if (rem.chain.matched) {
                const usableTargets = this.checkRedirectTargets(
                  rem.chain,
                  availableModels,
                  options,
                ).filter((t) => t.entry);
                if (usableTargets.length > 0) {
                  for (const t of usableTargets) pushFallback(t.entry);
                } else if (rem.chain.fallbackOnUnavailable) {
                  pushFallback(
                    this.isCandidateUsable(rem.candRef, availableModels, options),
                  );
                }
              } else {
                pushFallback(
                  this.isCandidateUsable(rem.candRef, availableModels, options),
                );
              }
            }

            // Finally, if the selected redirected entry permits fallback to its unredirected
            // original (and it is enabled & healthy), append it as a last-resort fallback.
            const selectedItem = mapped[selectedIndex]!;
            if (selectedWasRedirected && selectedItem.chain.fallbackOnUnavailable) {
              pushFallback(
                this.isCandidateUsable(selectedItem.candRef, availableModels, options),
              );
            }

            return {
              configured,
              target: selectedRef,
              runtimeId: this.resolveRuntimeIdForModel(
                selectedRef,
                options?.preferredRuntimeId,
              ),
              redirected: true,
              matchedRules: selectedRules,
              expandedFallbacks,
              strategy: "order",
              trace,
            };
          }

          // No candidate in the expanded chain was usable; if any redirected entry allows
          // fallback to its original unredirected model (e.g. target runtime not signed in),
          // check whether an unredirected original candidate is usable before giving up.
          for (let i = 0; i < mapped.length; i++) {
            const item = mapped[i]!;
            if (this.isModelDisabledInSettings(item.candRef, disabledSnapshot)) {
              continue;
            }
            if (item.chain.matched && item.chain.fallbackOnUnavailable) {
              const usableOrig = this.isCandidateUsable(
                item.candRef,
                availableModels,
                options,
              );
              if (usableOrig) {
                const origRef: ModelRef = {
                  provider: usableOrig.provider,
                  id: usableOrig.id,
                };
                trace.push(
                  `fallback to unredirected candidate #${i + 1}: ${item.candRefStr}`,
                );
                return {
                  configured,
                  target: origRef,
                  runtimeId: this.resolveRuntimeIdForModel(
                    origRef,
                    options?.preferredRuntimeId,
                  ),
                  redirected: false,
                  matchedRules: item.chain.matchedRules,
                  expandedFallbacks: [],
                  strategy: "order",
                  trace,
                };
              }
            }
          }

          trace.push(`no expanded candidate usable; keeping "${configuredStr}"`);
          return {
            configured,
            target: configured,
            runtimeId: this.resolveRuntimeIdForModel(
              configured,
              options?.preferredRuntimeId,
            ),
            redirected: false,
            matchedRules: [],
            expandedFallbacks: [],
            strategy: "order",
            trace,
          };
        }
      }
    }

    trace.push(`no redirect rule matched "${configuredStr}"`);
    return {
      configured,
      target: configured,
      runtimeId: this.resolveRuntimeIdForModel(configured, options?.preferredRuntimeId),
      redirected: false,
      matchedRules: [],
      expandedFallbacks: [],
      strategy: "direct",
      trace,
    };
  }

  /**
   * Dry-run helper for `model.redirect.test` CLI & settings UI preview.
   * Accepts a `provider/model[:effort]` string and returns the full execution plan.
   */
  async testRedirect(
    modelSpec: string,
    options?: { readonly ignoreHealth?: boolean },
  ): Promise<ModelExecutionPlan> {
    const trimmed = modelSpec.trim();
    if (!trimmed) {
      throw new AppError("INVALID_CONFIG_VALUE", -32602, "Model reference cannot be empty");
    }
    const { ref } = this.parseModelWithOptionalLevel(trimmed);
    return this.resolveExecutionPlan(ref, {
      ...(options?.ignoreHealth !== undefined
        ? { ignoreHealth: options.ignoreHealth }
        : {}),
    });
  }
}

export { secretRefForId };

export const MAX_DECLARED_SINGLE_TURN_OUTPUT_TOKENS = 128_000;
export const INFLATED_OUTPUT_TOKENS_FALLBACK = 65_536;
export const INFLATED_CONTEXT_WINDOW_FLOOR = 32_768;

/**
 * Normalizes gateway-declared `max_output_tokens` so routing groups that report
 * their full context window (e.g. 262K–4.19M) as single-turn output cap cannot
 * trigger runaway multi-turn auto-continuation loops upstream.
 */
export function sanitizeDeclaredMaxOutputTokens(
  rawMaxOutput: number | undefined,
  contextWindow?: number,
): number | undefined {
  if (typeof rawMaxOutput !== "number" || !Number.isFinite(rawMaxOutput) || rawMaxOutput <= 0) {
    return undefined;
  }
  const floored = Math.floor(rawMaxOutput);
  if (
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    contextWindow > INFLATED_CONTEXT_WINDOW_FLOOR &&
    floored >= Math.floor(contextWindow)
  ) {
    return Math.min(INFLATED_OUTPUT_TOKENS_FALLBACK, Math.floor(contextWindow));
  }
  if (floored > MAX_DECLARED_SINGLE_TURN_OUTPUT_TOKENS) {
    return INFLATED_OUTPUT_TOKENS_FALLBACK;
  }
  return floored;
}
