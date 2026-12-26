import type {
  WebSearchProvider,
  WebSearchProviderResponse,
  WebSearchProviderSearchOptions,
  WebSearchRecency,
  WebSearchSourceItem,
  WebSearchStructuredQuery,
} from "@mira/tool-api";
import {
  callStreamableHttpMcpTool,
  type FetchLike,
  isPlainRecord,
  UpstreamHttpError,
} from "../http-mcp.ts";

const PARALLEL_REST_URL = "https://api.parallel.ai/v1/search";
const PARALLEL_MCP_URL = "https://mcp.parallel.ai/mcp";
const MAX_EXCERPT_CHARS_TOTAL = 100_000;

interface ParallelSourcePolicy {
  include_domains?: string[];
  exclude_domains?: string[];
  after_date?: string;
}

function recencyFloorDate(recency: WebSearchRecency): string {
  const days =
    recency === "day"
      ? 1
      : recency === "week"
        ? 7
        : recency === "month"
          ? 31
          : 365;
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function bareDomains(sites: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const s of sites) {
    const host = s.split("/")[0]?.trim().toLowerCase();
    if (host) seen.add(host);
  }
  return Array.from(seen);
}

function buildSourcePolicy(
  parsed: WebSearchStructuredQuery | undefined,
  recency: WebSearchRecency | undefined,
): ParallelSourcePolicy | undefined {
  const policy: ParallelSourcePolicy = {};
  if (parsed) {
    const inc = bareDomains(parsed.sites);
    const exc = bareDomains(parsed.excludedSites);
    if (inc.length > 0) {
      policy.include_domains = inc;
    } else if (exc.length > 0) {
      policy.exclude_domains = exc;
    }
    if (parsed.after) {
      policy.after_date = parsed.after;
    }
  }
  if (!policy.after_date && recency) {
    policy.after_date = recencyFloorDate(recency);
  }
  return policy.include_domains || policy.exclude_domains || policy.after_date
    ? policy
    : undefined;
}

function parseParallelResults(payload: unknown): {
  readonly requestId?: string;
  readonly sources: readonly WebSearchSourceItem[];
} {
  if (!isPlainRecord(payload)) {
    throw new Error("Parallel search returned an invalid payload");
  }
  const requestId =
    typeof payload.search_id === "string" ? payload.search_id : undefined;
  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  const sources: WebSearchSourceItem[] = [];

  for (const item of rawResults) {
    if (!isPlainRecord(item)) continue;
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (!url) continue;
    const title =
      typeof item.title === "string" && item.title.trim().length > 0
        ? item.title.trim()
        : url;
    const excerpts = Array.isArray(item.excerpts)
      ? item.excerpts.filter(
          (e): e is string => typeof e === "string" && e.trim().length > 0,
        )
      : [];
    const snippet =
      excerpts.length > 0
        ? excerpts.join("\n\n")
        : typeof item.snippet === "string"
          ? item.snippet
          : undefined;
    const publishedDate =
      typeof item.publish_date === "string"
        ? item.publish_date
        : typeof item.published_date === "string"
          ? item.published_date
          : undefined;

    sources.push({
      title,
      url,
      ...(snippet ? { snippet } : {}),
      ...(publishedDate ? { publishedDate } : {}),
    });
  }

  return {
    ...(requestId ? { requestId } : {}),
    sources,
  };
}

function extractMcpParallelPayload(mcpResult: unknown): {
  readonly requestId?: string;
  readonly sources: readonly WebSearchSourceItem[];
} {
  if (isPlainRecord(mcpResult)) {
    if (mcpResult.isError === true) {
      const content = Array.isArray(mcpResult.content) ? mcpResult.content : [];
      const textErr = content.find(
        (c): c is { type: string; text: string } =>
          isPlainRecord(c) && c.type === "text" && typeof c.text === "string",
      );
      throw new Error(textErr?.text.trim() || "Parallel MCP returned an error");
    }
    if (isPlainRecord(mcpResult.structuredContent)) {
      return parseParallelResults(mcpResult.structuredContent);
    }
    if (Array.isArray(mcpResult.results)) {
      return parseParallelResults(mcpResult);
    }
    const content = Array.isArray(mcpResult.content) ? mcpResult.content : [];
    for (const part of content) {
      if (!isPlainRecord(part) || typeof part.text !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(part.text);
        if (isPlainRecord(parsed) && Array.isArray(parsed.results)) {
          return parseParallelResults(parsed);
        }
      } catch {
        // try next block
      }
    }
  }
  return { sources: [] };
}

export function createParallelProvider(options?: {
  readonly fetchImpl?: FetchLike;
}): WebSearchProvider {
  const fetchFn = options?.fetchImpl ?? fetch;

  return {
    id: "parallel",
    label: "Parallel",
    secretKey: "web-search:parallel",
    envVar: "PARALLEL_API_KEY",
    supportsKeyless: true,
    priority: 10,
    async search(
      query: string,
      opts: WebSearchProviderSearchOptions,
    ): Promise<WebSearchProviderResponse> {
      const limit = opts.limit ?? 10;
      const parsed = opts.parsedQuery;
      const objective =
        parsed && parsed.text.length > 0 ? parsed.text : query;
      const sourcePolicy = buildSourcePolicy(parsed, opts.recency);

      if (opts.apiKey) {
        const response = await fetchFn(PARALLEL_REST_URL, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "x-api-key": opts.apiKey,
          },
          body: JSON.stringify({
            objective,
            search_queries: [objective],
            mode: "fast",
            max_chars_total: MAX_EXCERPT_CHARS_TOTAL,
            ...(sourcePolicy
              ? { advanced_settings: { source_policy: sourcePolicy } }
              : {}),
          }),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });

        if (!response.ok) {
          const text = (await response.text().catch(() => "")).trim();
          throw new UpstreamHttpError(
            `Parallel API error (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
            response.status,
          );
        }

        const payload: unknown = await response.json();
        const parsedRes = parseParallelResults(payload);
        return {
          provider: "parallel",
          authMode: "api_key",
          sources: parsedRes.sources.slice(0, limit),
          ...(parsedRes.requestId ? { requestId: parsedRes.requestId } : {}),
        };
      }

      // Keyless public MCP path
      let mcpQuery = query;
      if (!parsed?.after && sourcePolicy?.after_date) {
        mcpQuery = `${query} after:${sourcePolicy.after_date}`;
      }

      const mcpRaw = await callStreamableHttpMcpTool({
        url: PARALLEL_MCP_URL,
        toolName: "web_search",
        args: {
          objective,
          search_queries: [mcpQuery],
        },
        signal: opts.signal,
        fetchImpl: fetchFn,
        providerLabel: "Parallel",
      });

      const parsedRes = extractMcpParallelPayload(mcpRaw);
      return {
        provider: "parallel",
        authMode: "keyless",
        sources: parsedRes.sources.slice(0, limit),
        ...(parsedRes.requestId ? { requestId: parsedRes.requestId } : {}),
      };
    },
  };
}
