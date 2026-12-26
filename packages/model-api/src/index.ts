/**
 * @mira/model-api — L2 zero-dependency contracts for model providers, models, and tiers.
 */

export const MODEL_PROVIDER_EXTENSION_POINT = "model.provider" as const;

export const MODEL_PROVIDER_REFRESH_HOOK_POINT = "model.provider.refreshHook" as const;

/** Lets a plugin update a provider's stored settings right before its models are refreshed. */
export interface ModelProviderRefreshHook {
  readonly id: string;
  /** Best effort: a failure is logged and never blocks the refresh. */
  beforeRefresh(providerId: string): Promise<void>;
}

export type ModelTier = "fast" | "default" | "strong";

export const MODEL_TIERS: readonly ModelTier[] = [
  "fast",
  "default",
  "strong",
] as const;

export type ModelTierMap = Partial<Record<ModelTier, string>>;

export type ModelPriceTier = "free" | "low" | "medium" | "high";

export interface ModelCost {
  /** USD per 1M input tokens */
  readonly input?: number;
  /** USD per 1M output tokens */
  readonly output?: number;
  /** USD per 1M cache-read tokens */
  readonly cacheRead?: number;
  /** USD per 1M cache-write tokens */
  readonly cacheWrite?: number;
}

export interface ModelPricing {
  /** USD per 1M input tokens */
  readonly inputPerMTok?: number;
  /** USD per 1M output tokens */
  readonly outputPerMTok?: number;
}

export interface ModelInfo {
  readonly id: string;
  readonly name: string;
  /** Human-friendly display name (e.g. magpie's `display_name`). */
  readonly displayName?: string;
  /** Short description / subtitle (e.g. magpie's `magpie_label`). */
  readonly description?: string;
  /** Model family or upstream owner (e.g. magpie's `owned_by`). */
  readonly family?: string;
  /** Upstream owner identifier (e.g. magpie's `owned_by`). */
  readonly owner?: string;
  /** Optional upstream owner/vendor icon (safe `data:image/*` URI, `https://` URL, or brand key). */
  readonly ownerIcon?: string;
  /** UI grouping bucket (e.g. `"路由组"` or upstream owner name). */
  readonly group?: string;
  readonly provider?: string;
  /** Optional per-model protocol override (value from runtime.supportedApis()). */
  readonly api?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly supportsThinking?: boolean;
  readonly supportsTools?: boolean;
  /** Supported input modalities (e.g. `["text", "image"]`). */
  readonly inputModalities?: readonly string[];
  /** Supported reasoning effort levels (e.g. `["low", "medium", "high"]`). */
  readonly reasoningLevels?: readonly string[];
  /**
   * Served by a bridge that runs a vendor CLI. The runtime sends the chosen
   * effort by name instead of a token budget, and never replays requests to keep
   * a prompt cache warm, because every request starts a real CLI turn.
   */
  readonly cliBridge?: boolean;
  readonly cost?: ModelCost;
  readonly pricing?: ModelPricing;
  readonly priceTier?: ModelPriceTier;
}

export type ModelProviderSource = "manual" | "runtime" | "plugin";

export const MODEL_PROVIDER_STATUS_CODES = [
  "runtime_unsupported",
  "no_active_runtime",
  "yielded_to_runtime",
] as const;

export type ModelProviderStatusCode =
  (typeof MODEL_PROVIDER_STATUS_CODES)[number];

export function isModelProviderStatusCode(
  value: unknown,
): value is ModelProviderStatusCode {
  return (
    typeof value === "string" &&
    (MODEL_PROVIDER_STATUS_CODES as readonly string[]).includes(value)
  );
}

export interface ModelProviderTestResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly statusCode?: ModelProviderStatusCode;
}

export interface Disposable {
  dispose(): void | Promise<void>;
}

export type ModelUsageWindowId = "5h" | "1d" | "7d" | "mo";

export type ModelUsageWindowStatus = "ok" | "warning" | "exhausted";

export interface ModelUsageWindow {
  /** Normalized window identifier (e.g. "5h", "1d", "7d", "mo"). */
  readonly id: ModelUsageWindowId | (string & {});
  /** Optional human-readable label (e.g. "5 hours", "7 days", "30 days"). */
  readonly label?: string;
  /** Optional model pool / family grouping (e.g. "Gemini", "Claude & GPT"). */
  readonly pool?: string;
  /** Percentage used in 0..100. */
  readonly usedPercent: number;
  /** Optional explicit remaining percentage (0..100); defaults to `100 - usedPercent`. */
  readonly remainingPercent?: number;
  /** Epoch ms when this quota window resets. */
  readonly resetsAt?: number;
  /** Optional formatted usage/limit string (e.g. "5405 / 150k credits", "$1.85 / $30.00"). */
  readonly display?: string;
  /** Secondary/informational bucket shown in detail popover rather than inline status bar. */
  readonly aside?: boolean;
  /** Optional status severity; derived from usedPercent if omitted. */
  readonly status?: ModelUsageWindowStatus;
}

export interface ModelUsageResetCreditItem {
  readonly id?: string;
  readonly remainingCount?: number;
  /** Epoch ms when this reset credit expires. */
  readonly expiresAt?: number;
  readonly usable?: boolean;
  readonly status?: string;
}

export interface ModelUsageResetCredits {
  /** Total banked/available reset credits (e.g. 2). */
  readonly availableCount: number;
  /** Currently redeemable/usable reset credits; defaults to `availableCount`. */
  readonly redeemableCount?: number;
  /** Optional per-credit expiry details. */
  readonly credits?: readonly ModelUsageResetCreditItem[];
  /** Optional reason when `redeemableCount === 0`. */
  readonly unavailableReason?: string;
}

export interface ModelUsageLimitedAccounts {
  readonly count: number;
  readonly total: number;
  readonly resetsAt?: number;
}

export interface ModelUsageBalance {
  /** Human-readable balance string (e.g. "$12.34" or "60551.98 credits"). */
  readonly display: string;
}

export interface ModelUsageAccountSummary {
  readonly id: string;
  readonly label?: string;
  readonly plan?: string;
  /** Whether this account is the currently active/primary account for the session. */
  readonly active?: boolean;
  readonly windows: readonly ModelUsageWindow[];
  readonly resetCredits?: ModelUsageResetCredits;
  readonly balance?: ModelUsageBalance;
  readonly fetchedAt?: number;
}

export interface ModelUsageReport {
  /** Provider id that produced this report. */
  readonly provider: string;
  /** Epoch ms when this report was fetched/observed. */
  readonly fetchedAt: number;
  /** Optional plan/tier name (e.g. "Pro", "Google AI Ultra"). */
  readonly plan?: string;
  /** Optional upstream account or channel attribution label. */
  readonly accountLabel?: string;
  /** Quota windows (e.g. 5h, 1d, 7d, mo) across all pools for the active account. */
  readonly windows: readonly ModelUsageWindow[];
  /** Optional banked reset credits. */
  readonly resetCredits?: ModelUsageResetCredits;
  /** Optional wallet/credit balance for pay-as-you-go providers. */
  readonly balance?: ModelUsageBalance;
  /** Optional rate-limited accounts summary. */
  readonly limitedAccounts?: ModelUsageLimitedAccounts;
  /** Optional list of all accounts/subscriptions under the same provider channel. */
  readonly accounts?: readonly ModelUsageAccountSummary[];
  /** Optional notes for tooltip / CLI inspection. */
  readonly notes?: readonly string[];
}

export interface ModelUsageContext {
  readonly sessionId?: string;
  readonly modelId?: string;
  readonly servedModelId?: string;
  readonly cwd?: string;
  readonly forceRefresh?: boolean;
}

/**
 * Candidate expansion returned by a logical / routing model provider
 * (e.g. a gateway routing group) for a given logical `modelId`.
 *
 * - `strategy: "order"` (default): ordered priority failover chain that Core may
 *   inspect and match against `models.redirects`.
 * - `strategy: "pace"`: provider-managed dynamic balancing (e.g. multi-account
 *   load/pace pooling); Core treats the logical model atomically without unfolding it.
 */
export interface ModelCandidateExpansion {
  readonly candidates: readonly string[];
  readonly strategy?: "order" | "pace";
}

export interface ModelProvider {
  readonly id: string;
  /**
   * Stable persistence key for `models.addedProviders`:
   * `runtime:<runtimeId>/<rawProviderId>` for runtime-builtin providers, or `<id>` for plugin/manual providers.
   */
  readonly key?: string;
  /** Raw provider identifier inside its owning runtime before multi-runtime disambiguation. */
  readonly rawProviderId?: string;
  /** Owning runtime identifier when `source === "runtime"`. */
  readonly runtimeId?: string;
  /** Human-readable owning runtime label when `source === "runtime"`. */
  readonly runtimeLabel?: string;
  /** Cached credential presence snapshot for runtime-builtin providers. */
  readonly hasCredentials?: boolean;
  readonly label: string;
  /** Protocol name from the active runtime's supportedApis(). */
  readonly api: string;
  readonly baseUrl: string;
  /** Origin category of this provider; defaults to "plugin" when omitted. */
  readonly source?: ModelProviderSource;
  /** Human-readable origin label (e.g. "manual", "PI", plugin id). */
  readonly sourceLabel?: string;
  /** Read-only providers (e.g. imported from runtime config) cannot be edited in Mira. */
  readonly readOnly?: boolean;
  /** Whether the provider signs in through an account (subscription OAuth) instead of an API key. */
  readonly accountSignIn?: boolean;
  /** Whether an API key is required; set to false for keyless local gateways (defaults to true). */
  readonly requiresApiKey?: boolean;
  /**
   * Whether the runtime should attach per-session affinity headers when calling
   * this provider so stateful gateways or CLI-backed bridges can correlate
   * multi-turn requests and prompt caches to the same session (defaults to false).
   */
  readonly sessionAffinity?: boolean;
  /**
   * Optional structured status code reported directly by the provider plugin
   * (e.g. `"yielded_to_runtime"`), avoiding prose-dependent heuristics in Core/UI.
   */
  readonly statusCode?: ModelProviderStatusCode;
  /** Optional human-readable diagnostic accompanying `statusCode`. */
  readonly statusReason?: string;
  apiKey(): Promise<string | undefined>;
  headers?(): Promise<Record<string, string>>;
  listModels?(): Promise<readonly ModelInfo[]>;
  readonly models?: readonly ModelInfo[];
  test?(): Promise<ModelProviderTestResult>;
  /**
   * Optional provider-supplied quota, remaining usage, and reset credits report
   * for the active session/model.
   */
  getUsage?(ctx: ModelUsageContext): Promise<ModelUsageReport | null | undefined>;
  /**
   * Optional routing-group target resolver (e.g. resolving `group/team-reviewer`
   * to its primary concrete upstream model like `google/gemini-4-neon`).
   */
  resolveModelTarget?(modelId: string): Promise<string | undefined> | string | undefined;
  /**
   * Optional candidate expansion hook for logical / routing-group models.
   * Returns ordered candidate model IDs (within this provider's namespace) for priority
   * groups (`strategy: "order"`), or marks dynamic balancing groups (`strategy: "pace"`)
   * as atomic so Core preserves provider-side pooling.
   */
  resolveModelCandidates?(
    modelId: string,
  ): Promise<ModelCandidateExpansion | undefined> | ModelCandidateExpansion | undefined;
}

declare const __MIRA_BUILD_VERSION__: string | undefined;

let registeredMiraProductVersion: string | undefined;

/**
 * Publishes the resolved Mira product version in-memory for the current
 * process without mutating `process.env` (so spawned session/tool child
 * processes do not inherit internal version environment variables).
 */
export function setMiraProductVersion(version: string | undefined): void {
  const trimmed = version?.trim();
  registeredMiraProductVersion = trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function getMiraProductVersion(): string | undefined {
  return registeredMiraProductVersion;
}

/**
 * Resolves the Mira product version for outbound client `User-Agent` headers.
 * Precedence: explicit `env.MIRA_CORE_VERSION` / `env.MIRA_BUILD_VERSION` ->
 * `options.buildVersion` / `__MIRA_BUILD_VERSION__` -> in-memory
 * `setMiraProductVersion()` -> `options.fallbackVersion` (`"0.0.0"`).
 */
export function resolveMiraProductVersionFromEnv(
  env: Readonly<Record<string, string | undefined>> = {},
  options?: {
    readonly buildVersion?: string;
    readonly fallbackVersion?: string;
  },
): string {
  const fromEnv =
    env.MIRA_CORE_VERSION?.trim() || env.MIRA_BUILD_VERSION?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const buildVer =
    options?.buildVersion?.trim() ||
    (typeof __MIRA_BUILD_VERSION__ === "string"
      ? __MIRA_BUILD_VERSION__.trim()
      : "");
  if (buildVer) {
    return buildVer;
  }
  if (registeredMiraProductVersion) {
    return registeredMiraProductVersion;
  }
  return options?.fallbackVersion ?? "0.0.0";
}

/**
 * Builds the outbound HTTP `User-Agent` string (`Mira/<ver>` in production,
 * `Mira-Dev/<ver>` for isolated dev/smoke `MIRA_HOME` paths, or explicit
 * `env.MIRA_USER_AGENT` override).
 */
export function formatMiraClientUserAgent(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly isDevHome?: boolean;
  readonly version?: string;
}): string {
  const env = options.env ?? {};
  const explicit = env.MIRA_USER_AGENT?.trim();
  if (explicit) {
    return explicit;
  }
  const version =
    options.version?.trim() || resolveMiraProductVersionFromEnv(env);
  return options.isDevHome ? `Mira-Dev/${version}` : `Mira/${version}`;
}
