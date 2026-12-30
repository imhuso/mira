import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { definePlugin, type PluginManifest, type Unsubscribe } from "@mira/kernel";
import {
  MODEL_PROVIDER_EXTENSION_POINT,
  type ModelInfo,
  type ModelProvider,
  type ModelProviderTestResult,
  type ModelUsageReport,
} from "@mira/model-api";
import { parse as parseYaml } from "yaml";

interface SecretLookupService {
  get(refOrId: string): Promise<string | undefined>;
}

interface ConfigStoreLike {
  read(): {
    readonly models?: {
      readonly providers?: readonly StoredProviderEntry[];
    };
  };
}

interface StoredProviderEntry {
  readonly id: string;
  readonly label?: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly key?: string;
  readonly enabled?: boolean;
  readonly requiresApiKey?: boolean;
  readonly sessionAffinity?: boolean;
  readonly models?: readonly ModelInfo[];
}

function toPerMTok(raw: number | string | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Number((num * 1e6).toPrecision(12));
}

function toDirectRate(raw: number | string | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return num;
}

export interface ModelsCustomPluginOptions {
  readonly configPath?: string;
  readonly fetchImpl?: typeof fetch;
}

function readProvidersFromFile(filePath: string): readonly StoredProviderEntry[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const raw = fs.readFileSync(filePath, "utf8");
  if (!raw.trim()) {
    return [];
  }
  const parsed = parseYaml(raw) as {
    models?: { providers?: StoredProviderEntry[] };
  } | null;
  return Array.isArray(parsed?.models?.providers) ? parsed.models.providers : [];
}

function buildModelsEndpoints(baseUrl: string, api?: string): readonly string[] {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/models")) {
    return [trimmed];
  }
  if (api === "anthropic-messages" && !trimmed.endsWith("/v1")) {
    return [`${trimmed}/v1/models`, `${trimmed}/models`];
  }
  return [`${trimmed}/models`];
}

function buildModelsHeaders(
  apiKey: string | undefined,
  api?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    if (api === "anthropic-messages") {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    }
  }
  return headers;
}

const MAX_DECLARED_SINGLE_TURN_OUTPUT_TOKENS = 128_000;
const INFLATED_OUTPUT_TOKENS_FALLBACK = 65_536;
const INFLATED_CONTEXT_WINDOW_FLOOR = 32_768;

/**
 * Some OpenAI-compatible gateways fill max_output_tokens with the context
 * window (or a routing-group aggregate window), which makes the runtime request
 * absurdly long continuations. Clamp declared output budgets to the physical
 * single-turn limit while preserving legitimately small declarations.
 */
export function sanitizeCustomMaxOutputTokens(
  rawMaxOutput: number | undefined,
  contextWindow?: number,
): number | undefined {
  if (
    typeof rawMaxOutput !== "number" ||
    !Number.isFinite(rawMaxOutput) ||
    rawMaxOutput <= 0
  ) {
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

async function fetchRemoteModels(
  baseUrl: string,
  apiKey: string | undefined,
  providerId: string,
  fetchImpl: typeof fetch,
  api?: string,
): Promise<readonly ModelInfo[]> {
  const candidates = buildModelsEndpoints(baseUrl, api);
  const headers = buildModelsHeaders(apiKey, api);
  let res: Response | undefined;
  let usedUrl = candidates[0]!;
  for (const url of candidates) {
    usedUrl = url;
    res = await fetchImpl(url, { headers });
    if (res.ok || res.status !== 404) {
      break;
    }
  }
  if (!res || !res.ok) {
    const statusText = res ? `${res.status} ${res.statusText}` : "unknown error";
    throw new Error(`HTTP ${statusText} from ${usedUrl}`);
  }
  const body = (await res.json()) as {
    data?: Array<{
      id?: string;
      name?: string;
      context_window?: number;
      context_length?: number;
      max_output_tokens?: number;
      reasoning?: boolean;
      reasoning_levels?: unknown;
      modalities?: { input?: unknown };
      pricing?: {
        prompt?: number | string;
        completion?: number | string;
        input_cache_read?: number | string;
        input_cache_write?: number | string;
        cache_read?: number | string;
        cache_write?: number | string;
      };
      cost?: {
        input?: number | string;
        output?: number | string;
        cacheRead?: number | string;
        cacheWrite?: number | string;
      };
    }>;
  };
  const items = Array.isArray(body?.data) ? body.data : [];
  return items
    .filter(
      (item): item is NonNullable<(typeof items)[number]> & { id: string } =>
        typeof item?.id === "string" && item.id.length > 0,
    )
    .map((item) => {
      const ctxWin = item.context_window ?? item.context_length;
      const maxOutputTokens = sanitizeCustomMaxOutputTokens(
        item.max_output_tokens,
        ctxWin,
      );
      const rawLevels = Array.isArray(item.reasoning_levels)
        ? item.reasoning_levels.filter(
            (v): v is string => typeof v === "string" && v.trim().length > 0,
          )
        : [];
      const inputModalities = Array.isArray(item.modalities?.input)
        ? item.modalities.input.filter(
            (v): v is string => typeof v === "string" && v.trim().length > 0,
          )
        : [];
      const inputPerMTok =
        toPerMTok(item.pricing?.prompt) ?? toDirectRate(item.cost?.input);
      const outputPerMTok =
        toPerMTok(item.pricing?.completion) ?? toDirectRate(item.cost?.output);
      const cacheReadPerMTok =
        toPerMTok(
          item.pricing?.input_cache_read ?? item.pricing?.cache_read,
        ) ?? toDirectRate(item.cost?.cacheRead);
      const cacheWritePerMTok =
        toPerMTok(
          item.pricing?.input_cache_write ?? item.pricing?.cache_write,
        ) ?? toDirectRate(item.cost?.cacheWrite);
      const hasPricing =
        inputPerMTok !== undefined ||
        outputPerMTok !== undefined ||
        cacheReadPerMTok !== undefined ||
        cacheWritePerMTok !== undefined;
      return {
        id: item.id,
        name: item.name ?? item.id,
        provider: providerId,
        ...(typeof ctxWin === "number" ? { contextWindow: ctxWin } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(typeof item.reasoning === "boolean"
          ? { supportsThinking: item.reasoning }
          : rawLevels.length > 0
            ? { supportsThinking: true }
            : {}),
        ...(rawLevels.length > 0 ? { reasoningLevels: rawLevels } : {}),
        ...(inputModalities.length > 0 ? { inputModalities } : {}),
        ...(hasPricing
          ? {
              pricing: {
                ...(inputPerMTok !== undefined ? { inputPerMTok } : {}),
                ...(outputPerMTok !== undefined ? { outputPerMTok } : {}),
              },
              cost: {
                ...(inputPerMTok !== undefined ? { input: inputPerMTok } : {}),
                ...(outputPerMTok !== undefined ? { output: outputPerMTok } : {}),
                ...(cacheReadPerMTok !== undefined
                  ? { cacheRead: cacheReadPerMTok }
                  : {}),
                ...(cacheWritePerMTok !== undefined
                  ? { cacheWrite: cacheWritePerMTok }
                  : {}),
              },
            }
          : {}),
        supportsTools: true,
      };
    });
}

function isOpenRouterBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

async function fetchOpenRouterUsage(
  baseUrl: string,
  apiKey: string | undefined,
  providerId: string,
  fetchImpl: typeof fetch,
): Promise<ModelUsageReport | null> {
  if (!apiKey || !isOpenRouterBaseUrl(baseUrl)) {
    return null;
  }
  let url: string;
  try {
    const parsed = new URL(baseUrl);
    url = `${parsed.origin}/api/v1/key`;
  } catch {
    return null;
  }
  const res = await fetchImpl(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
  });
  if (!res.ok) return null;
  const body = (await res.json()) as {
    data?: {
      label?: string;
      usage?: number;
      limit?: number | null;
      limit_remaining?: number | null;
      is_free_tier?: boolean;
    };
  };
  const data = body?.data;
  if (!data || typeof data !== "object") return null;

  const limit =
    typeof data.limit === "number" && Number.isFinite(data.limit) && data.limit > 0
      ? data.limit
      : undefined;
  const usage =
    typeof data.usage === "number" && Number.isFinite(data.usage)
      ? Math.max(0, data.usage)
      : undefined;
  const remaining =
    typeof data.limit_remaining === "number" && Number.isFinite(data.limit_remaining)
      ? Math.max(0, data.limit_remaining)
      : limit !== undefined && usage !== undefined
        ? Math.max(0, limit - usage)
        : undefined;

  const windows =
    limit !== undefined && usage !== undefined
      ? [
          {
            id: "mo",
            label: "API Key Limit",
            usedPercent: Math.max(0, Math.min(100, (usage / limit) * 100)),
            remainingPercent: Math.max(
              0,
              Math.min(100, ((remaining ?? Math.max(0, limit - usage)) / limit) * 100),
            ),
            display: `$${usage.toFixed(2)} / $${limit.toFixed(2)}`,
          },
        ]
      : [];

  const balanceDisplay =
    remaining !== undefined
      ? `$${remaining.toFixed(2)}`
      : usage !== undefined
        ? `已用 $${usage.toFixed(2)}`
        : undefined;

  if (windows.length === 0 && !balanceDisplay) return null;

  return {
    provider: providerId,
    fetchedAt: Date.now(),
    ...(data.is_free_tier ? { plan: "Free" } : {}),
    ...(data.label ? { accountLabel: data.label } : {}),
    windows,
    ...(balanceDisplay ? { balance: { display: balanceDisplay } } : {}),
  };
}

export function createModelsCustomPlugin(
  options: ModelsCustomPluginOptions = {},
): PluginManifest {
  const resolveDefaultConfigPath = (): string =>
    options.configPath ??
    (process.env.MIRA_CONFIG_PATH?.trim() ||
      path.join(
        process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira"),
        "config.yml",
      ));
  const defaultConfigPath = resolveDefaultConfigPath();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return definePlugin({
    id: "models-custom",
    name: en.name,
    description: en.description,
    version: "0.1.0",
    author: "Mira",
    builtin: true,
    extensionPoints: [MODEL_PROVIDER_EXTENSION_POINT],
    readme: pluginReadme,
    locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
    api: "^1",
    requires: ["secrets"],
    provides: ["models.custom"],
    essential: true,
    apply(ctx) {
      const secrets = ctx.service<SecretLookupService>("secrets");
      let unsubs: Unsubscribe[] = [];

      const loadEntries = (): readonly StoredProviderEntry[] => {
        const configStore = ctx.tryService<ConfigStoreLike>("mira.config.store");
        if (configStore) {
          return configStore.read().models?.providers ?? [];
        }
        return readProvidersFromFile(defaultConfigPath);
      };

      const contributeAll = () => {
        for (const unsub of unsubs) {
          unsub();
        }
        unsubs = [];

        const entries = loadEntries();
        for (const entry of entries) {
          const resolveKey = async (): Promise<string | undefined> => {
            if (!entry.key) {
              return secrets.get(entry.id);
            }
            return secrets.get(entry.key);
          };

          const provider: ModelProvider = {
            id: entry.id,
            label: entry.label ?? entry.id,
            api: entry.api,
            baseUrl: entry.baseUrl,
            source: "manual",
            sourceLabel: "manual",
            readOnly: false,
            ...(entry.requiresApiKey !== undefined
              ? { requiresApiKey: entry.requiresApiKey }
              : {}),
            ...(entry.sessionAffinity !== undefined
              ? { sessionAffinity: entry.sessionAffinity }
              : {}),
            apiKey: resolveKey,
            ...(entry.models && entry.models.length > 0
              ? { models: entry.models }
              : {}),
            listModels: async () => {
              const staticModels = entry.models ?? [];
              try {
                const key = await resolveKey();
                const remote = await fetchRemoteModels(
                  entry.baseUrl,
                  key,
                  entry.id,
                  fetchImpl,
                  entry.api,
                );
                if (staticModels.length === 0) {
                  return remote;
                }
                const byId = new Map<string, ModelInfo>();
                for (const m of remote) {
                  byId.set(m.id, m);
                }
                for (const m of staticModels) {
                  // User-set fields win; fields the user left out keep the upstream value.
                  byId.set(m.id, { ...byId.get(m.id), ...m, provider: entry.id });
                }
                return [...byId.values()];
              } catch (err) {
                if (staticModels.length > 0) {
                  return staticModels.map((m) => ({ ...m, provider: entry.id }));
                }
                throw err;
              }
            },
            test: async (): Promise<ModelProviderTestResult> => {
              try {
                const key = await resolveKey();
                await fetchRemoteModels(
                  entry.baseUrl,
                  key,
                  entry.id,
                  fetchImpl,
                  entry.api,
                );
                return { ok: true };
              } catch (err) {
                return {
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            },
            ...(isOpenRouterBaseUrl(entry.baseUrl)
              ? {
                  getUsage: async () => {
                    const key = await resolveKey();
                    return fetchOpenRouterUsage(
                      entry.baseUrl,
                      key,
                      entry.id,
                      fetchImpl,
                    );
                  },
                }
              : {}),
          };

          unsubs.push(ctx.contribute(MODEL_PROVIDER_EXTENSION_POINT, provider));
        }
      };

      contributeAll();

      ctx.provide("models.custom", {
        reload: () => {
          contributeAll();
        },
      });

      ctx.onDispose(() => {
        for (const unsub of unsubs) {
          unsub();
        }
        unsubs = [];
      });
    },
  });
}

export const modelsCustomPlugin: PluginManifest = createModelsCustomPlugin();
