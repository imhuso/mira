import type { Kernel } from "@mira/kernel";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import {
  TOOL_EXTENSION_POINT,
  WEB_SEARCH_PROVIDER_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
  type WebSearchAuthMode,
  type WebSearchFailureDetail,
  type WebSearchProvider,
  type WebSearchProviderResponse,
  type WebSearchRecency,
  type WebSearchResultItem,
  type WebSearchSourceItem,
  type WebSearchToolDetails,
} from "@mira/tool-api";
import type {
  LayeredConfigService,
  ToolsWebSearchConfig,
} from "../config/index.ts";
import type { SecretService } from "../secret-store.ts";
import {
  applyWebSearchConstraints,
  dateToAgeSeconds,
  formatCompactAge,
  parseWebSearchQuery,
} from "./web-search-query.ts";

export {
  WEB_SEARCH_PROVIDER_EXTENSION_POINT,
  type WebSearchAuthMode,
  type WebSearchFailureDetail,
  type WebSearchProvider,
  type WebSearchProviderResponse,
  type WebSearchRecency,
  type WebSearchResultItem,
  type WebSearchSourceItem,
  type WebSearchToolDetails,
};

export const CORE_WEB_SEARCH_TOOL_PROVIDER_ID = "mira.core.web-search";
export const DEFAULT_WEB_SEARCH_LIMIT = 10;
export const MAX_WEB_SEARCH_LIMIT = 20;
const RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const MAX_SNIPPET_LLM_CHARS = 280;
const MAX_FAILURE_REASON_CHARS = 200;

export class WebSearchProviderError extends Error {
  readonly providerId: string;
  readonly statusCode?: number;

  constructor(providerId: string, message: string, statusCode?: number) {
    super(message);
    this.name = "WebSearchProviderError";
    this.providerId = providerId;
    this.statusCode = statusCode;
  }
}

export interface WebSearchProviderStatusItem {
  readonly id: string;
  readonly label: string;
  readonly priority: number;
  readonly available: boolean;
  readonly status:
    | "ready"
    | "rate_limited"
    | "missing_key"
    | "missing_endpoint"
    | "keyless_disabled";
  readonly authMode?: WebSearchAuthMode;
  readonly credentialSource?: "keychain" | "env" | "endpoint" | "keyless";
  readonly hasKeychainSecret: boolean;
  readonly hasEnvSecret: boolean;
  readonly supportsKeyless: boolean;
  readonly requiresEndpoint: boolean;
  readonly verticalOnly: boolean;
  readonly secretKey?: string;
  readonly envVar?: string;
  readonly cooldownRemainingSec?: number;
}

export interface WebSearchProvidersSnapshot {
  readonly effectiveProvider: string;
  readonly keylessEnabled: boolean;
  readonly timeoutSec: number;
  readonly searxngUrl?: string;
  readonly providers: readonly WebSearchProviderStatusItem[];
}

export const WEB_SEARCH_TOOL_DEFINITION: ToolDefinition = {
  name: "web_search",
  description:
    "Search the web for up-to-date information, documentation, releases, and primary sources. Supports operators (`site:`, `-site:`, `after:YYYY-MM-DD`, `before:YYYY-MM-DD`, `inurl:`, `intitle:`, `filetype:`, exact `\"phrases\"`, `-exclude`, `OR`) and automatic multi-provider fallback.",
  inputSchema: {
    type: "object",
    required: ["query"],
    properties: {
      query: {
        type: "string",
        description:
          "Search query (supports Google-style operators such as `site:example.com`, `after:2026-01-01`, `filetype:pdf`, `\"exact phrase\"`).",
      },
      recency: {
        type: "string",
        enum: ["day", "week", "month", "year"],
        description:
          "Optional freshness filter restricting results to recent pages.",
      },
      limit: {
        type: "integer",
        description: "Maximum number of sources to return (default 10, max 20).",
      },
      provider: {
        type: "string",
        description:
          "Optional provider ID override (e.g. `parallel`, `exa`, `tavily`, `brave`, `perplexity`, `searxng`, `hackernews`, `duckduckgo`). Leave unset for automatic provider selection.",
      },
    },
  },
  annotations: {
    title: "Web Search",
    readOnlyHint: true,
    openWorldHint: true,
  },
  display: {
    title: { "zh-CN": "网页搜索", en: "Web Search" },
    verb: { "zh-CN": "已搜索", en: "Searched" },
    runningVerb: { "zh-CN": "搜索中", en: "Searching" },
    summaryArgs: ["query"],
    args: {
      query: { label: { "zh-CN": "查询", en: "Query" } },
      recency: {
        label: { "zh-CN": "时效", en: "Recency" },
        valueLabels: {
          day: { "zh-CN": "24 小时内", en: "Past day" },
          week: { "zh-CN": "一周内", en: "Past week" },
          month: { "zh-CN": "一个月内", en: "Past month" },
          year: { "zh-CN": "一年内", en: "Past year" },
        },
      },
      provider: {
        label: { "zh-CN": "引擎", en: "Provider" },
        monospace: true,
      },
      limit: { label: { "zh-CN": "数量", en: "Limit" } },
    },
  },
  toolClass: "network",
};

function truncateInline(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractStatusCode(err: unknown): number | undefined {
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.statusCode === "number" && Number.isFinite(rec.statusCode)) {
      return rec.statusCode;
    }
    if (typeof rec.status === "number" && Number.isFinite(rec.status)) {
      return rec.status;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = /\b(401|402|403|404|408|429|500|502|503|504)\b/.exec(msg);
  return match ? Number(match[1]) : undefined;
}

function isSourceItemArray(
  raw: WebSearchProviderResponse | readonly WebSearchSourceItem[],
): raw is readonly WebSearchSourceItem[] {
  return Array.isArray(raw);
}

function normalizeProviderResponse(
  provider: WebSearchProvider,
  raw: WebSearchProviderResponse | readonly WebSearchSourceItem[],
  defaultAuthMode: WebSearchAuthMode,
): WebSearchProviderResponse {
  const base: WebSearchProviderResponse = isSourceItemArray(raw)
    ? {
        provider: provider.id,
        authMode: defaultAuthMode,
        sources: raw,
      }
    : {
        ...raw,
        provider: raw.provider ?? provider.id,
        authMode: raw.authMode ?? defaultAuthMode,
      };

  const nowMs = Date.now();
  const normalizedSources = base.sources
    .filter(
      (s): s is WebSearchSourceItem =>
        Boolean(s && typeof s.url === "string" && s.url.trim().length > 0),
    )
    .map((src) => {
      const ageSeconds =
        src.ageSeconds ?? dateToAgeSeconds(src.publishedDate, nowMs);
      return {
        title: (src.title || src.url).trim(),
        url: src.url.trim(),
        ...(src.snippet?.trim() ? { snippet: src.snippet.trim() } : {}),
        ...(src.publishedDate?.trim()
          ? { publishedDate: src.publishedDate.trim() }
          : {}),
        ...(ageSeconds !== undefined ? { ageSeconds } : {}),
        ...(src.author?.trim() ? { author: src.author.trim() } : {}),
      };
    });

  return {
    ...base,
    sources: normalizedSources,
  };
}

function formatSearchForLlm(
  response: WebSearchProviderResponse,
  notes: readonly string[],
): string {
  const parts: string[] = [];
  for (const note of notes) {
    parts.push(`Note: ${note}`);
  }

  if (response.answer?.trim()) {
    parts.push(response.answer.trim());
    if (response.sources.length > 0) {
      parts.push("\n## Sources");
    }
  }

  if (response.sources.length > 0) {
    const rows = response.sources.map((item, idx) => {
      const age = formatCompactAge(item.ageSeconds) ?? item.publishedDate;
      const ageSuffix = age ? ` (${age})` : "";
      const snippetLine = item.snippet
        ? `\n   ${truncateInline(item.snippet, MAX_SNIPPET_LLM_CHARS)}`
        : "";
      return `${idx + 1}. [${item.title}](${item.url})${ageSuffix}${snippetLine}`;
    });
    parts.push(rows.join("\n\n"));
  }

  if (response.citations && response.citations.length > 0 && response.sources.length === 0) {
    const rows = response.citations.map((cit, idx) => {
      const cited = cit.citedText
        ? `\n   ${truncateInline(cit.citedText, MAX_SNIPPET_LLM_CHARS)}`
        : "";
      return `${idx + 1}. [${cit.title || cit.url}](${cit.url})${cited}`;
    });
    parts.push(rows.join("\n\n"));
  }

  if (response.relatedQuestions && response.relatedQuestions.length > 0) {
    parts.push(
      `\nRelated:\n${response.relatedQuestions
        .slice(0, 4)
        .map((q) => `- ${q}`)
        .join("\n")}`,
    );
  }

  return parts.join("\n\n").trim();
}

function withTimeoutSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSig;
  return AbortSignal.any([signal, timeoutSig]);
}

export class WebSearchService {
  private readonly kernel: Kernel;
  private readonly secrets?: SecretService;
  private readonly rateLimitedUntil = new Map<string, number>();

  constructor(kernel: Kernel, secrets?: SecretService) {
    this.kernel = kernel;
    this.secrets = secrets;
  }

  listProviders(): readonly WebSearchProvider[] {
    return [...this.kernel.contributions.getAll<WebSearchProvider>(
      WEB_SEARCH_PROVIDER_EXTENSION_POINT,
    )].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  }

  clearCooldowns(): void {
    this.rateLimitedUntil.clear();
  }

  private getSecretsService(): SecretService | undefined {
    return (
      this.secrets ?? this.kernel.services.tryGet<SecretService>("secrets")
    );
  }

  private getEffectiveWebSearchConfig(cwd?: string): ToolsWebSearchConfig {
    const configSvc =
      this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    if (configSvc) {
      return configSvc.getEffectiveConfig(cwd).tools.webSearch;
    }
    return {
      provider: "auto",
      keyless: true,
      timeoutSec: 45,
    };
  }

  private resolveSearxngEndpoint(cfg: ToolsWebSearchConfig): string | undefined {
    const fromCfg = cfg.searxngUrl?.trim();
    if (fromCfg) return fromCfg;
    const fromEnv =
      process.env.SEARXNG_URL?.trim() || process.env.SEARXNG_ENDPOINT?.trim();
    return fromEnv || undefined;
  }

  private async resolveProviderAuth(
    provider: WebSearchProvider,
    cfg: ToolsWebSearchConfig,
  ): Promise<{
    readonly apiKey?: string;
    readonly endpoint?: string;
    readonly hasKeychainSecret: boolean;
    readonly hasEnvSecret: boolean;
    readonly credentialSource?: "keychain" | "env" | "endpoint" | "keyless";
    readonly authMode?: WebSearchAuthMode;
  }> {
    let keychainKey: string | undefined;
    const secrets = this.getSecretsService();
    if (provider.secretKey && secrets) {
      const val = await secrets.get(provider.secretKey);
      if (val && val.trim().length > 0) {
        keychainKey = val.trim();
      }
    }
    const envVal = provider.envVar
      ? process.env[provider.envVar]?.trim()
      : undefined;
    const hasEnvSecret = Boolean(envVal && envVal.length > 0);
    const apiKey = keychainKey ?? (hasEnvSecret ? envVal : undefined);

    const endpoint = provider.requiresEndpoint
      ? this.resolveSearxngEndpoint(cfg)
      : undefined;

    if (provider.requiresEndpoint) {
      if (!endpoint) {
        return {
          hasKeychainSecret: Boolean(keychainKey),
          hasEnvSecret,
        };
      }
      return {
        ...(apiKey ? { apiKey } : {}),
        endpoint,
        hasKeychainSecret: Boolean(keychainKey),
        hasEnvSecret,
        credentialSource: "endpoint",
        authMode: "endpoint",
      };
    }

    if (apiKey) {
      return {
        apiKey,
        hasKeychainSecret: Boolean(keychainKey),
        hasEnvSecret,
        credentialSource: keychainKey ? "keychain" : "env",
        authMode: "api_key",
      };
    }

    if (provider.supportsKeyless) {
      return {
        hasKeychainSecret: false,
        hasEnvSecret: false,
        credentialSource: "keyless",
        authMode: "keyless",
      };
    }

    return {
      hasKeychainSecret: false,
      hasEnvSecret: false,
    };
  }

  async listProviderStatuses(cwd?: string): Promise<WebSearchProvidersSnapshot> {
    const cfg = this.getEffectiveWebSearchConfig(cwd);
    const providers = this.listProviders();
    const now = Date.now();

    const items: WebSearchProviderStatusItem[] = [];
    for (const provider of providers) {
      const auth = await this.resolveProviderAuth(provider, cfg);
      const cooldownUntil = this.rateLimitedUntil.get(provider.id);
      const cooldownRemainingSec =
        cooldownUntil && cooldownUntil > now
          ? Math.ceil((cooldownUntil - now) / 1000)
          : undefined;
      if (cooldownUntil && cooldownUntil <= now) {
        this.rateLimitedUntil.delete(provider.id);
      }

      let status: WebSearchProviderStatusItem["status"];
      let available = false;

      if (provider.requiresEndpoint && !auth.endpoint) {
        status = "missing_endpoint";
      } else if (auth.authMode === "keyless" && !cfg.keyless) {
        status = "keyless_disabled";
      } else if (!auth.authMode) {
        status = "missing_key";
      } else if (cooldownRemainingSec !== undefined) {
        status = "rate_limited";
        available = true;
      } else {
        status = "ready";
        available = true;
      }

      items.push({
        id: provider.id,
        label: provider.label,
        priority: provider.priority ?? 100,
        available,
        status,
        ...(auth.authMode ? { authMode: auth.authMode } : {}),
        ...(auth.credentialSource
          ? { credentialSource: auth.credentialSource }
          : {}),
        hasKeychainSecret: auth.hasKeychainSecret,
        hasEnvSecret: auth.hasEnvSecret,
        supportsKeyless: Boolean(provider.supportsKeyless),
        requiresEndpoint: Boolean(provider.requiresEndpoint),
        verticalOnly: Boolean(provider.verticalOnly),
        ...(provider.secretKey ? { secretKey: provider.secretKey } : {}),
        ...(provider.envVar ? { envVar: provider.envVar } : {}),
        ...(cooldownRemainingSec !== undefined
          ? { cooldownRemainingSec }
          : {}),
      });
    }

    const searxngUrl = this.resolveSearxngEndpoint(cfg);
    return {
      effectiveProvider: cfg.provider || "auto",
      keylessEnabled: cfg.keyless,
      timeoutSec: cfg.timeoutSec,
      ...(searxngUrl ? { searxngUrl } : {}),
      providers: items,
    };
  }

  async search(
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const isEn = isEnglishUiLanguage(
      this.kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? 'Missing required parameter "query".'
              : '缺少必填参数 "query"。',
          },
        ],
        isError: true,
      };
    }

    const providers = this.listProviders();
    if (providers.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "No web search provider plugin is installed. Install or register a search provider plugin and configure its API key via `mira secret set <key>`."
              : "未安装网页搜索提供方插件。请安装或注册搜索提供方插件，并通过 `mira secret set <key>` 配置其 API 密钥。",
          },
        ],
        isError: true,
      };
    }

    const cfg = this.getEffectiveWebSearchConfig(ctx?.cwd);
    const argProvider =
      typeof args.provider === "string" && args.provider.trim().length > 0
        ? args.provider.trim().toLowerCase()
        : undefined;
    const configuredProvider =
      cfg.provider && cfg.provider.trim().toLowerCase() !== "auto"
        ? cfg.provider.trim().toLowerCase()
        : undefined;
    const explicitId =
      argProvider && argProvider !== "auto" ? argProvider : configuredProvider;

    const limit =
      typeof args.limit === "number" &&
      Number.isFinite(args.limit) &&
      args.limit > 0
        ? Math.min(MAX_WEB_SEARCH_LIMIT, Math.floor(args.limit))
        : DEFAULT_WEB_SEARCH_LIMIT;

    const rawRecency =
      typeof args.recency === "string" ? args.recency.trim().toLowerCase() : "";
    const recency: WebSearchRecency | undefined =
      rawRecency === "day" ||
      rawRecency === "week" ||
      rawRecency === "month" ||
      rawRecency === "year"
        ? rawRecency
        : undefined;

    const timeoutMs = Math.max(5, Math.min(300, cfg.timeoutSec || 45)) * 1_000;
    const parsedQuery = parseWebSearchQuery(query);

    let candidates: WebSearchProvider[];
    if (explicitId) {
      const found = providers.find((p) => p.id.toLowerCase() === explicitId);
      if (!found) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Web search provider "${explicitId}" not found. Available: ${providers.map((p) => p.id).join(", ")}`
                : `未找到网页搜索提供方 "${explicitId}"。可用：${providers.map((p) => p.id).join(", ")}`,
            },
          ],
          isError: true,
        };
      }
      candidates = [found];
    } else {
      const isHnScoped =
        parsedQuery.sites.length > 0 &&
        parsedQuery.sites.every(
          (site) => site.split("/")[0] === "news.ycombinator.com",
        );
      const general = providers.filter((p) => !p.verticalOnly);
      if (isHnScoped) {
        const hn = providers.find((p) => p.id === "hackernews");
        candidates = hn
          ? [hn, ...general.filter((p) => p.id !== "hackernews")]
          : general;
      } else {
        candidates = general;
      }
      // Fallback when all registered providers are verticalOnly (e.g. isolated test)
      if (candidates.length === 0) {
        candidates = [...providers];
      }
    }

    const failures: WebSearchFailureDetail[] = [];
    const missingSecrets: Array<{ id: string; secretKey: string }> = [];
    let keylessSkipped = false;
    let strictScopeEmptyProviders: string[] = [];

    for (const provider of candidates) {
      ctx?.signal?.throwIfAborted?.();

      const auth = await this.resolveProviderAuth(provider, cfg);
      if (!auth.authMode) {
        if (explicitId) {
          if (provider.requiresEndpoint) {
            return {
              content: [
                {
                  type: "text",
                  text: isEn
                    ? `Missing endpoint URL for search provider "${provider.id}". Configure \`tools.webSearch.searxngUrl\` via \`mira config set tools.webSearch.searxngUrl <url>\`.`
                    : `搜索提供方 "${provider.id}" 缺少端点 URL。请通过 \`mira config set tools.webSearch.searxngUrl <url>\` 配置 \`tools.webSearch.searxngUrl\`。`,
                },
              ],
              isError: true,
            };
          }
          return {
            content: [
              {
                type: "text",
                text: provider.secretKey
                  ? `Missing API key for search provider "${provider.id}". Configure it via \`mira secret set ${provider.secretKey}\`.`
                  : `Search provider "${provider.id}" is unavailable.`,
              },
            ],
            isError: true,
          };
        }
        if (provider.secretKey) {
          missingSecrets.push({
            id: provider.id,
            secretKey: provider.secretKey,
          });
        }
        continue;
      }

      if (auth.authMode === "keyless" && !cfg.keyless && !argProvider) {
        keylessSkipped = true;
        if (explicitId) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Search provider "${provider.id}" has no API key configured and keyless search is disabled (\`tools.webSearch.keyless = false\`).${provider.secretKey ? ` Configure an API key via \`mira secret set ${provider.secretKey}\`.` : ""}`
                  : `搜索提供方 "${provider.id}" 未配置 API 密钥，且已禁用无密钥搜索（\`tools.webSearch.keyless = false\`）。${provider.secretKey ? ` 请通过 \`mira secret set ${provider.secretKey}\` 配置 API 密钥。` : ""}`,
              },
            ],
            isError: true,
          };
        }
        continue;
      }

      if (!explicitId) {
        const cooldownUntil = this.rateLimitedUntil.get(provider.id);
        if (cooldownUntil !== undefined) {
          if (cooldownUntil > Date.now()) {
            failures.push({
              provider: provider.id,
              label: provider.label,
              reason: "rate-limited (429) recently; cooling down",
              status: 429,
            });
            continue;
          }
          this.rateLimitedUntil.delete(provider.id);
        }
      }

      try {
        const combinedSignal = withTimeoutSignal(ctx?.signal, timeoutMs);
        const rawRes = await provider.search(query, {
          limit,
          ...(recency ? { recency } : {}),
          ...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
          ...(auth.endpoint ? { endpoint: auth.endpoint } : {}),
          parsedQuery,
          timeoutMs,
          signal: combinedSignal,
        });

        const normalized = normalizeProviderResponse(
          provider,
          rawRes,
          auth.authMode,
        );

        const constrained = applyWebSearchConstraints(
          normalized.sources,
          parsedQuery,
        );
        if (constrained.strictScopeEmpty && !normalized.answer?.trim()) {
          strictScopeEmptyProviders.push(provider.label);
          failures.push({
            provider: provider.id,
            label: provider.label,
            reason: "no results matched requested domain/URL scope",
            status: 204,
          });
          continue;
        }

        const limitedSources = constrained.sources.slice(0, limit);
        const hasAnswer = Boolean(normalized.answer?.trim());
        const hasCitations = Boolean(
          normalized.citations && normalized.citations.length > 0,
        );

        if (limitedSources.length === 0 && !hasAnswer && !hasCitations) {
          if (explicitId || candidates.length === 1) {
            const emptyDetails: WebSearchToolDetails = {
              query,
              provider: provider.id,
              providerLabel: provider.label,
              authMode: normalized.authMode,
              sources: [],
              ...(failures.length > 0 ? { failures } : {}),
            };
            return {
              content: [
                {
                  type: "text",
                  text: isEn ? `No results for "${query}".` : `未找到关于 "${query}" 的结果。`,
                },
              ],
              details: { webSearch: emptyDetails },
            };
          }
          failures.push({
            provider: provider.id,
            label: provider.label,
            reason: "returned 0 results",
            status: 204,
          });
          continue;
        }

        const notes: string[] = [];
        if (failures.length > 0) {
          const priorSummary = failures
            .map((f) => `${f.label} (${f.reason})`)
            .join(", ");
          notes.push(`answered by ${provider.label} after ${priorSummary}`);
        }
        for (const relaxed of constrained.relaxedConstraints) {
          notes.push(`no results matched \`${relaxed}\`; constraint was relaxed`);
        }

        const finalResponse: WebSearchProviderResponse = {
          ...normalized,
          sources: limitedSources,
        };

        const details: WebSearchToolDetails = {
          query,
          provider: provider.id,
          providerLabel: provider.label,
          ...(finalResponse.authMode ? { authMode: finalResponse.authMode } : {}),
          ...(finalResponse.answer ? { answer: finalResponse.answer } : {}),
          sources: limitedSources,
          ...(finalResponse.citations
            ? { citations: finalResponse.citations }
            : {}),
          ...(finalResponse.relatedQuestions
            ? { relatedQuestions: finalResponse.relatedQuestions }
            : {}),
          ...(finalResponse.model ? { model: finalResponse.model } : {}),
          ...(finalResponse.requestId
            ? { requestId: finalResponse.requestId }
            : {}),
          ...(finalResponse.usage ? { usage: finalResponse.usage } : {}),
          ...(failures.length > 0 ? { failures } : {}),
          ...(notes.length > 0 ? { notes } : {}),
        };

        return {
          content: [
            {
              type: "text",
              text: formatSearchForLlm(finalResponse, notes),
            },
          ],
          details: { webSearch: details },
        };
      } catch (err) {
        if (ctx?.signal?.aborted) {
          throw err;
        }
        const statusCode = extractStatusCode(err);
        if (statusCode === 429) {
          this.rateLimitedUntil.set(
            provider.id,
            Date.now() + RATE_LIMIT_COOLDOWN_MS,
          );
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        failures.push({
          provider: provider.id,
          label: provider.label,
          reason: truncateInline(rawMsg, MAX_FAILURE_REASON_CHARS),
          ...(statusCode !== undefined ? { status: statusCode } : {}),
        });
      }
    }

    if (strictScopeEmptyProviders.length > 0) {
      const scopeHint =
        parsedQuery.sites.length > 0
          ? parsedQuery.sites.map((s) => `site:${s}`).join(" ")
          : query;
      const details: WebSearchToolDetails = {
        query,
        provider: candidates[0]?.id ?? "none",
        providerLabel: strictScopeEmptyProviders.join(", "),
        sources: [],
        ...(failures.length > 0 ? { failures } : {}),
      };
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `No results from ${strictScopeEmptyProviders.join(", ")} matched \`${scopeHint}\`.`
              : `${strictScopeEmptyProviders.join(", ")} 中没有匹配 \`${scopeHint}\` 的结果。`,
          },
        ],
        details: { webSearch: details },
      };
    }

    if (failures.length === 0) {
      if (missingSecrets.length === 1) {
        const only = missingSecrets[0]!;
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Missing API key for search provider "${only.id}". Configure it via \`mira secret set ${only.secretKey}\`.`
                : `搜索提供方 "${only.id}" 缺少 API 密钥。请通过 \`mira secret set ${only.secretKey}\` 进行配置。`,
            },
          ],
          isError: true,
        };
      }
      if (keylessSkipped) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? "No configured web search API key is available and keyless search is disabled (`tools.webSearch.keyless = false`). Configure an API key via `mira secret set web-search:parallel` or enable `tools.webSearch.keyless`."
                : "没有可用的网页搜索 API 密钥，且已禁用无密钥搜索（`tools.webSearch.keyless = false`）。请通过 `mira secret set web-search:parallel` 配置 API 密钥，或启用 `tools.webSearch.keyless`。",
            },
          ],
          isError: true,
        };
      }
      if (missingSecrets.length > 1) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Missing API keys for registered search providers. Configure one via \`mira secret set ${missingSecrets[0]!.secretKey}\`.`
                : `已注册的搜索提供方缺少 API 密钥。请通过 \`mira secret set ${missingSecrets[0]!.secretKey}\` 配置其中一个。`,
            },
          ],
          isError: true,
        };
      }
    }

    if (failures.length === 1) {
      const f = failures[0]!;
      return {
        content: [
          {
            type: "text",
            text: `web_search (${f.provider}) failed: ${f.reason}`,
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `All web search providers failed: ${failures
                .map((f) => `${f.provider}: ${f.reason}`)
                .join("; ")}`
            : `所有网页搜索提供方均失败：${failures
                .map((f) => `${f.provider}: ${f.reason}`)
                .join("; ")}`,
        },
      ],
      isError: true,
    };
  }
}

export function registerCoreWebSearchTool(
  kernel: Kernel,
  secrets?: SecretService,
): WebSearchService {
  const existing = kernel.services.tryGet<WebSearchService>("webSearch");
  if (existing) return existing;
  const service = new WebSearchService(kernel, secrets);
  kernel.services.register("webSearch", service, "core");
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    {
      id: CORE_WEB_SEARCH_TOOL_PROVIDER_ID,
      listTools: () => [WEB_SEARCH_TOOL_DEFINITION],
      callTool: (call: ToolCall, ctx?: ToolContext) =>
        service.search(call.arguments, ctx),
    },
    "core",
  );
  return service;
}
