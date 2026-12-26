import type {
  WebSearchProvider,
  WebSearchProviderResponse,
  WebSearchProviderSearchOptions,
  WebSearchRecency,
  WebSearchSourceItem,
} from "@mira/tool-api";
import {
  callStreamableHttpMcpTool,
  type FetchLike,
  isPlainRecord,
  UpstreamHttpError,
} from "../http-mcp.ts";

const EXA_REST_URL = "https://api.exa.ai/search";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp?tools=web_search_exa";
const MAX_EXA_SNIPPET_CHARS = 500;

function recencyIsoStart(recency: WebSearchRecency): string {
  const days =
    recency === "day"
      ? 1
      : recency === "week"
        ? 7
        : recency === "month"
          ? 31
          : 365;
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function bareDomains(sites: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const s of sites) {
    const host = s.split("/")[0]?.trim().toLowerCase();
    if (host) seen.add(host);
  }
  return Array.from(seen);
}

function parseExaJsonResults(payload: unknown): WebSearchSourceItem[] | null {
  if (!isPlainRecord(payload) || !Array.isArray(payload.results)) {
    return null;
  }
  const out: WebSearchSourceItem[] = [];
  for (const raw of payload.results) {
    if (!isPlainRecord(raw)) continue;
    const url = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!url) continue;
    const title =
      typeof raw.title === "string" && raw.title.trim().length > 0
        ? raw.title.trim()
        : url;
    const highlights = Array.isArray(raw.highlights)
      ? raw.highlights.filter(
          (h): h is string => typeof h === "string" && h.trim().length > 0,
        )
      : [];
    const rawSnippet =
      highlights.join(" ") ||
      (typeof raw.summary === "string" ? raw.summary : "") ||
      (typeof raw.text === "string" ? raw.text : "");
    const snippet = rawSnippet.trim()
      ? rawSnippet.trim().slice(0, MAX_EXA_SNIPPET_CHARS)
      : undefined;
    const publishedDate =
      typeof raw.publishedDate === "string" && raw.publishedDate.trim()
        ? raw.publishedDate.trim()
        : undefined;
    const author =
      typeof raw.author === "string" && raw.author.trim()
        ? raw.author.trim()
        : undefined;
    out.push({
      title,
      url,
      ...(snippet ? { snippet } : {}),
      ...(publishedDate ? { publishedDate } : {}),
      ...(author ? { author } : {}),
    });
  }
  return out;
}

function extractFieldLine(section: string, label: string): string | undefined {
  const re = new RegExp(`(?:^|\\n)${label}:\\s*([^\\n]+)`, "i");
  const m = re.exec(section);
  return m?.[1]?.trim() || undefined;
}

function parseExaTextSections(text: string): WebSearchSourceItem[] {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const sections = normalized
    .split(/\n{2,}(?=Title:\s*[^\n]*(?:\n(?:URL|Author|Published Date|Text):))/i)
    .map((s) => s.trim())
    .filter((s) => /^Title:/i.test(s));

  const out: WebSearchSourceItem[] = [];
  for (const sec of sections) {
    const url = extractFieldLine(sec, "URL");
    if (!url) continue;
    const title = extractFieldLine(sec, "Title") ?? url;
    const author = extractFieldLine(sec, "Author");
    const publishedDate = extractFieldLine(sec, "Published Date");
    const textMatch = /(?:^|\n)Text:\s*([\s\S]*)$/i.exec(sec);
    const snippet = textMatch?.[1]?.trim()
      ? textMatch[1].trim().slice(0, MAX_EXA_SNIPPET_CHARS)
      : undefined;
    out.push({
      title,
      url,
      ...(snippet ? { snippet } : {}),
      ...(publishedDate ? { publishedDate } : {}),
      ...(author ? { author } : {}),
    });
  }
  return out;
}

function parseExaMcpResult(mcpResult: unknown): WebSearchSourceItem[] {
  if (!isPlainRecord(mcpResult)) return [];
  if (mcpResult.isError === true) {
    const content = Array.isArray(mcpResult.content) ? mcpResult.content : [];
    const textPart = content.find(
      (c): c is { type: string; text: string } =>
        isPlainRecord(c) && c.type === "text" && typeof c.text === "string",
    );
    throw new Error(textPart?.text.trim() || "Exa MCP returned an error");
  }

  for (const candidate of [
    mcpResult.structuredContent,
    mcpResult.data,
    mcpResult.result,
    mcpResult,
  ]) {
    const jsonItems = parseExaJsonResults(candidate);
    if (jsonItems) return jsonItems;
  }

  const content = Array.isArray(mcpResult.content) ? mcpResult.content : [];
  const textBlocks: string[] = [];
  for (const item of content) {
    if (!isPlainRecord(item) || typeof item.text !== "string") continue;
    const raw = item.text.trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      const jsonItems = parseExaJsonResults(parsed);
      if (jsonItems) return jsonItems;
    } catch {
      textBlocks.push(raw);
    }
  }

  if (textBlocks.length > 0) {
    return parseExaTextSections(textBlocks.join("\n\n"));
  }
  return [];
}

export function createExaProvider(options?: {
  readonly fetchImpl?: FetchLike;
}): WebSearchProvider {
  const fetchFn = options?.fetchImpl ?? fetch;

  return {
    id: "exa",
    label: "Exa",
    secretKey: "web-search:exa",
    envVar: "EXA_API_KEY",
    supportsKeyless: true,
    priority: 20,
    async search(
      query: string,
      opts: WebSearchProviderSearchOptions,
    ): Promise<WebSearchProviderResponse> {
      const limit = opts.limit ?? 10;
      const parsed = opts.parsedQuery;
      const cleanQuery =
        parsed && parsed.text.length > 0 ? parsed.text : query;

      if (opts.apiKey) {
        const includeDomains = parsed ? bareDomains(parsed.sites) : [];
        const excludeDomains = parsed ? bareDomains(parsed.excludedSites) : [];
        const startPublishedDate = parsed?.after
          ? `${parsed.after}T00:00:00.000Z`
          : opts.recency
            ? recencyIsoStart(opts.recency)
            : undefined;
        const endPublishedDate = parsed?.before
          ? `${parsed.before}T23:59:59.999Z`
          : undefined;

        const response = await fetchFn(EXA_REST_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": opts.apiKey,
          },
          body: JSON.stringify({
            query: cleanQuery,
            type: "auto",
            numResults: limit,
            contents: {
              highlights: { numSentences: 3, highlightsPerUrl: 2 },
            },
            ...(includeDomains.length > 0 ? { includeDomains } : {}),
            ...(excludeDomains.length > 0 ? { excludeDomains } : {}),
            ...(startPublishedDate ? { startPublishedDate } : {}),
            ...(endPublishedDate ? { endPublishedDate } : {}),
          }),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });

        if (!response.ok) {
          const text = (await response.text().catch(() => "")).trim();
          throw new UpstreamHttpError(
            `Exa API error (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
            response.status,
          );
        }

        const payload: unknown = await response.json();
        const sources = parseExaJsonResults(payload) ?? [];
        const requestId =
          isPlainRecord(payload) && typeof payload.requestId === "string"
            ? payload.requestId
            : undefined;
        return {
          provider: "exa",
          authMode: "api_key",
          sources: sources.slice(0, limit),
          ...(requestId ? { requestId } : {}),
        };
      }

      const mcpRaw = await callStreamableHttpMcpTool({
        url: EXA_MCP_URL,
        toolName: "web_search_exa",
        args: {
          query,
          numResults: limit,
        },
        signal: opts.signal,
        fetchImpl: fetchFn,
        providerLabel: "Exa",
      });

      const sources = parseExaMcpResult(mcpRaw);
      return {
        provider: "exa",
        authMode: "keyless",
        sources: sources.slice(0, limit),
      };
    },
  };
}
