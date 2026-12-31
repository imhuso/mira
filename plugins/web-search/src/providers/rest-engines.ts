import type {
  WebSearchProvider,
  WebSearchProviderResponse,
  WebSearchProviderSearchOptions,
  WebSearchSourceItem,
} from "@mira/tool-api";
import {
  type FetchLike,
  isPlainRecord,
  UpstreamHttpError,
} from "../http-mcp.ts";

function bareDomains(sites: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const s of sites) {
    const host = s.split("/")[0]?.trim().toLowerCase();
    if (host) seen.add(host);
  }
  return Array.from(seen);
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (m, dec) => {
      const cp = Number(dec);
      return Number.isSafeInteger(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : m;
    })
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isSafeInteger(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : m;
    });
}

function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function createTavilyProvider(options?: {
  readonly fetchImpl?: FetchLike;
}): WebSearchProvider {
  const fetchFn = options?.fetchImpl ?? fetch;

  return {
    id: "tavily",
    label: "Tavily",
    secretKey: "web-search:tavily",
    envVar: "TAVILY_API_KEY",
    supportsKeyless: false,
    priority: 30,
    async search(
      query: string,
      opts: WebSearchProviderSearchOptions,
    ): Promise<WebSearchProviderResponse> {
      if (!opts.apiKey) {
        throw new Error("Tavily requires an API key");
      }
      const limit = opts.limit ?? 10;
      const parsed = opts.parsedQuery;
      const cleanQuery =
        parsed && parsed.text.length > 0 ? parsed.text : query;
      const includeDomains = parsed ? bareDomains(parsed.sites) : [];
      const excludeDomains = parsed ? bareDomains(parsed.excludedSites) : [];

      const response = await fetchFn("https://api.tavily.com/search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.apiKey}`,
        },
        body: JSON.stringify({
          query: cleanQuery,
          max_results: limit,
          search_depth: "basic",
          ...(opts.recency ? { time_range: opts.recency } : {}),
          ...(includeDomains.length > 0
            ? { include_domains: includeDomains }
            : {}),
          ...(excludeDomains.length > 0
            ? { exclude_domains: excludeDomains }
            : {}),
        }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      if (!response.ok) {
        const text = (await response.text().catch(() => "")).trim();
        throw new UpstreamHttpError(
          `Tavily API error (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
          response.status,
        );
      }

      const payload: unknown = await response.json();
      const rawResults =
        isPlainRecord(payload) && Array.isArray(payload.results)
          ? payload.results
          : [];
      const sources: WebSearchSourceItem[] = [];
      for (const item of rawResults) {
        if (!isPlainRecord(item) || typeof item.url !== "string") continue;
        const url = item.url.trim();
        if (!url) continue;
        sources.push({
          title:
            typeof item.title === "string" && item.title.trim()
              ? item.title.trim()
              : url,
          url,
          ...(typeof item.content === "string" && item.content.trim()
            ? { snippet: item.content.trim() }
            : {}),
          ...(typeof item.published_date === "string" &&
          item.published_date.trim()
            ? { publishedDate: item.published_date.trim() }
            : {}),
        });
      }

      const answer =
        isPlainRecord(payload) &&
        typeof payload.answer === "string" &&
        payload.answer.trim()
          ? payload.answer.trim()
          : undefined;

      return {
        provider: "tavily",
        authMode: "api_key",
        ...(answer ? { answer } : {}),
        sources: sources.slice(0, limit),
      };
    },
  };
}

export function createPerplexityProvider(options?: {
  readonly fetchImpl?: FetchLike;
}): WebSearchProvider {
  const fetchFn = options?.fetchImpl ?? fetch;

  return {
    id: "perplexity",
    label: "Perplexity",
    secretKey: "web-search:perplexity",
    envVar: "PERPLEXITY_API_KEY",
    supportsKeyless: false,
    priority: 40,
    async search(
      query: string,
      opts: WebSearchProviderSearchOptions,
    ): Promise<WebSearchProviderResponse> {
      if (!opts.apiKey) {
        throw new Error("Perplexity requires an API key");
      }
      const limit = opts.limit ?? 10;
      const parsed = opts.parsedQuery;
      const includeDomains = parsed ? bareDomains(parsed.sites) : [];
      const excludeDomains = parsed
        ? bareDomains(parsed.excludedSites).map((d) => `-${d}`)
        : [];
      const domainFilter = [...includeDomains, ...excludeDomains].slice(0, 10);

      const response = await fetchFn("https://api.perplexity.ai/search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.apiKey}`,
        },
        body: JSON.stringify({
          query: parsed && parsed.text.length > 0 ? parsed.text : query,
          max_results: limit,
          ...(domainFilter.length > 0
            ? { search_domain_filter: domainFilter }
            : {}),
          ...(opts.recency ? { search_recency_filter: opts.recency } : {}),
        }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      if (!response.ok) {
        const text = (await response.text().catch(() => "")).trim();
        throw new UpstreamHttpError(
          `Perplexity API error (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
          response.status,
        );
      }

      const payload: unknown = await response.json();
      const rawResults =
        isPlainRecord(payload) && Array.isArray(payload.results)
          ? payload.results
          : [];
      const sources: WebSearchSourceItem[] = [];
      for (const item of rawResults) {
        if (!isPlainRecord(item) || typeof item.url !== "string") continue;
        const url = item.url.trim();
        if (!url) continue;
        sources.push({
          title:
            typeof item.title === "string" && item.title.trim()
              ? item.title.trim()
              : url,
          url,
          ...(typeof item.snippet === "string" && item.snippet.trim()
            ? { snippet: item.snippet.trim() }
            : {}),
          ...(typeof item.date === "string" && item.date.trim()
            ? { publishedDate: item.date.trim() }
            : {}),
        });
      }

      return {
        provider: "perplexity",
        authMode: "api_key",
        sources: sources.slice(0, limit),
      };
    },
  };
}

export function createBraveProvider(options?: {
  readonly fetchImpl?: FetchLike;
}): WebSearchProvider {
  const fetchFn = options?.fetchImpl ?? fetch;

  return {
    id: "brave",
    label: "Brave",
    secretKey: "web-search:brave",
    envVar: "BRAVE_API_KEY",
    supportsKeyless: false,
    priority: 50,
    async search(
      query: string,
      opts: WebSearchProviderSearchOptions,
    ): Promise<WebSearchProviderResponse> {
      if (!opts.apiKey) {
        throw new Error("Brave Search requires an API key");
      }
      const limit = Math.min(20, opts.limit ?? 10);
      const params = new URLSearchParams({
        q: query,
        count: String(limit),
      });
      if (opts.recency) {
        const freshness =
          opts.recency === "day"
            ? "pd"
            : opts.recency === "week"
              ? "pw"
              : opts.recency === "month"
                ? "pm"
                : "py";
        params.set("freshness", freshness);
      }

      const response = await fetchFn(
        `https://api.search.brave.com/res/v1/web/search?${params.toString()}`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            "X-Subscription-Token": opts.apiKey,
          },
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
      );

      if (!response.ok) {
        const text = (await response.text().catch(() => "")).trim();
        throw new UpstreamHttpError(
          `Brave Search API error (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
          response.status,
        );
      }

      const payload: unknown = await response.json();
      const webObj =
        isPlainRecord(payload) && isPlainRecord(payload.web)
          ? payload.web
          : undefined;
      const rawResults =
        webObj && Array.isArray(webObj.results) ? webObj.results : [];
      const sources: WebSearchSourceItem[] = [];
      for (const item of rawResults) {
        if (!isPlainRecord(item) || typeof item.url !== "string") continue;
        const url = item.url.trim();
        if (!url) continue;
        const desc =
          typeof item.description === "string"
            ? stripHtmlTags(item.description)
            : "";
        sources.push({
          title:
            typeof item.title === "string" && item.title.trim()
              ? stripHtmlTags(item.title)
              : url,
          url,
          ...(desc ? { snippet: desc } : {}),
          ...(typeof item.age === "string" && item.age.trim()
            ? { publishedDate: item.age.trim() }
            : {}),
        });
      }

      return {
        provider: "brave",
        authMode: "api_key",
        sources: sources.slice(0, limit),
      };
    },
  };
}

export function createSearxngProvider(options?: {
  readonly fetchImpl?: FetchLike;
}): WebSearchProvider {
  const fetchFn = options?.fetchImpl ?? fetch;

  return {
    id: "searxng",
    label: "SearXNG",
    secretKey: "web-search:searxng",
    envVar: "SEARXNG_TOKEN",
    supportsKeyless: false,
    requiresEndpoint: true,
    priority: 60,
    async search(
      query: string,
      opts: WebSearchProviderSearchOptions,
    ): Promise<WebSearchProviderResponse> {
      const base = opts.endpoint?.trim().replace(/\/+$/, "");
      if (!base) {
        throw new Error("SearXNG endpoint URL is not configured");
      }
      const limit = opts.limit ?? 10;
      const params = new URLSearchParams({
        q: query,
        format: "json",
      });
      if (opts.recency) {
        params.set("time_range", opts.recency);
      }

      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      if (opts.apiKey) {
        headers.Authorization = `Bearer ${opts.apiKey}`;
      }

      const response = await fetchFn(`${base}/search?${params.toString()}`, {
        method: "GET",
        headers,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      if (!response.ok) {
        const text = (await response.text().catch(() => "")).trim();
        throw new UpstreamHttpError(
          `SearXNG error (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
          response.status,
        );
      }

      const payload: unknown = await response.json();
      const rawResults =
        isPlainRecord(payload) && Array.isArray(payload.results)
          ? payload.results
          : [];
      const sources: WebSearchSourceItem[] = [];
      for (const item of rawResults) {
        if (!isPlainRecord(item) || typeof item.url !== "string") continue;
        const url = item.url.trim();
        if (!url) continue;
        const snippet =
          typeof item.content === "string" ? stripHtmlTags(item.content) : "";
        sources.push({
          title:
            typeof item.title === "string" && item.title.trim()
              ? stripHtmlTags(item.title)
              : url,
          url,
          ...(snippet ? { snippet } : {}),
          ...(typeof item.publishedDate === "string" && item.publishedDate.trim()
            ? { publishedDate: item.publishedDate.trim() }
            : {}),
        });
      }

      return {
        provider: "searxng",
        authMode: "endpoint",
        sources: sources.slice(0, limit),
      };
    },
  };
}

function unwrapDuckDuckGoHref(rawHref: string): string | undefined {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (!decoded) return undefined;
  try {
    const resolved = decoded.startsWith("//") ? `https:${decoded}` : decoded;
    const url = new URL(resolved, "https://duckduckgo.com");
    const uddg = url.searchParams.get("uddg");
    if (uddg && /^https?:\/\//i.test(uddg)) {
      return uddg;
    }
    if (/^https?:\/\//i.test(url.href) && !url.hostname.endsWith("duckduckgo.com")) {
      return url.href;
    }
  } catch {
    if (/^https?:\/\//i.test(decoded)) return decoded;
  }
  return undefined;
}

export function parseDuckDuckGoHtml(html: string): WebSearchSourceItem[] {
  const results: WebSearchSourceItem[] = [];
  const blockRe =
    /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]{0,1200}?)(?=<a[^>]*class="[^"]*result__a|$)/gi;

  for (const match of html.matchAll(blockRe)) {
    const url = unwrapDuckDuckGoHref(match[1] ?? "");
    if (!url) continue;
    const title = stripHtmlTags(match[2] ?? "") || url;
    const tail = match[3] ?? "";
    const snippetMatch =
      /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(
        tail,
      );
    const snippet = stripHtmlTags(snippetMatch?.[1] ?? snippetMatch?.[2] ?? "");
    results.push({
      title,
      url,
      ...(snippet ? { snippet } : {}),
    });
  }
  return results;
}

export function createDuckDuckGoProvider(options?: {
  readonly fetchImpl?: FetchLike;
}): WebSearchProvider {
  const fetchFn = options?.fetchImpl ?? fetch;

  return {
    id: "duckduckgo",
    label: "DuckDuckGo",
    supportsKeyless: true,
    priority: 90,
    async search(
      query: string,
      opts: WebSearchProviderSearchOptions,
    ): Promise<WebSearchProviderResponse> {
      const limit = opts.limit ?? 10;
      const body = new URLSearchParams({ q: query });
      if (opts.recency) {
        const df =
          opts.recency === "day"
            ? "d"
            : opts.recency === "week"
              ? "w"
              : opts.recency === "month"
                ? "m"
                : "y";
        body.set("df", df);
      }

      const response = await fetchFn("https://html.duckduckgo.com/html/", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "text/html",
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
        body: body.toString(),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      if (!response.ok) {
        throw new UpstreamHttpError(
          `DuckDuckGo HTTP error (${response.status})`,
          response.status,
        );
      }

      const html = await response.text();
      if (/anomaly-modal|cc=botnet/i.test(html)) {
        throw new UpstreamHttpError("DuckDuckGo rate limit challenge", 429);
      }
      const sources = parseDuckDuckGoHtml(html);
      return {
        provider: "duckduckgo",
        authMode: "keyless",
        sources: sources.slice(0, limit),
      };
    },
  };
}

export function createHackerNewsProvider(options?: {
  readonly fetchImpl?: FetchLike;
}): WebSearchProvider {
  const fetchFn = options?.fetchImpl ?? fetch;

  return {
    id: "hackernews",
    label: "Hacker News",
    supportsKeyless: true,
    verticalOnly: true,
    priority: 100,
    async search(
      query: string,
      opts: WebSearchProviderSearchOptions,
    ): Promise<WebSearchProviderResponse> {
      const limit = opts.limit ?? 10;
      const parsed = opts.parsedQuery;
      const cleanQuery =
        parsed && parsed.text.length > 0 ? parsed.text : query;
      const params = new URLSearchParams({
        query: cleanQuery,
        hitsPerPage: String(limit),
      });

      const response = await fetchFn(
        `https://hn.algolia.com/api/v1/search?${params.toString()}`,
        {
          method: "GET",
          headers: { Accept: "application/json" },
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
      );

      if (!response.ok) {
        throw new UpstreamHttpError(
          `Hacker News Search API error (${response.status})`,
          response.status,
        );
      }

      const payload: unknown = await response.json();
      const hits =
        isPlainRecord(payload) && Array.isArray(payload.hits)
          ? payload.hits
          : [];
      const sources: WebSearchSourceItem[] = [];

      for (const hit of hits) {
        if (!isPlainRecord(hit)) continue;
        const objectId =
          typeof hit.objectID === "string" ? hit.objectID : undefined;
        const hnUrl = objectId
          ? `https://news.ycombinator.com/item?id=${objectId}`
          : undefined;
        const url =
          hnUrl ||
          (typeof hit.url === "string" && hit.url.trim()
            ? hit.url.trim()
            : undefined);
        if (!url) continue;

        const title =
          (typeof hit.title === "string" && hit.title.trim()) ||
          (typeof hit.story_title === "string" && hit.story_title.trim()) ||
          url;
        const points = typeof hit.points === "number" ? hit.points : undefined;
        const numComments =
          typeof hit.num_comments === "number" ? hit.num_comments : undefined;
        const commentSnippet =
          typeof hit.comment_text === "string"
            ? stripHtmlTags(hit.comment_text).slice(0, 260)
            : typeof hit.story_text === "string"
              ? stripHtmlTags(hit.story_text).slice(0, 260)
              : "";
        const externalTarget =
          typeof hit.url === "string" && hit.url.trim() ? hit.url.trim() : "";
        const metaPrefix = [
          points !== undefined ? `${points} points` : "",
          numComments !== undefined ? `${numComments} comments` : "",
          externalTarget ? `(${externalTarget})` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const snippet = [metaPrefix, commentSnippet]
          .filter(Boolean)
          .join(" — ");

        sources.push({
          title,
          url,
          ...(snippet ? { snippet } : {}),
          ...(typeof hit.created_at === "string"
            ? { publishedDate: hit.created_at }
            : {}),
          ...(typeof hit.author === "string" ? { author: hit.author } : {}),
        });
      }

      return {
        provider: "hackernews",
        authMode: "keyless",
        sources: sources.slice(0, limit),
      };
    },
  };
}
