import { i18n } from "../i18n/index.ts";

export interface PresentedWebSearchSource {
  readonly title: string;
  readonly url: string;
  readonly domain: string;
  readonly monogram: string;
  readonly ageLabel?: string;
  readonly snippet?: string;
}

export interface PresentedWebSearchData {
  readonly query: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly authMode?: "api_key" | "keyless" | "endpoint";
  readonly answer?: string;
  readonly sources: readonly PresentedWebSearchSource[];
  readonly notes: readonly string[];
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

const KNOWN_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  parallel: "Parallel",
  exa: "Exa",
  tavily: "Tavily",
  perplexity: "Perplexity",
  brave: "Brave",
  searxng: "SearXNG",
  duckduckgo: "DuckDuckGo",
  hackernews: "Hacker News",
};

export function formatSearchProviderLabel(raw: string | undefined): string {
  if (!raw?.trim()) return "Web";
  const key = raw.trim().toLowerCase();
  if (KNOWN_PROVIDER_LABELS[key]) return KNOWN_PROVIDER_LABELS[key]!;
  const trimmed = raw.trim();
  return `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`;
}

export function extractDomainLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return rawUrl;
  }
}

function domainMonogram(domain: string): string {
  const clean = domain.replace(/^[^a-zA-Z0-9]+/, "");
  return (clean[0] ?? "?").toUpperCase();
}

export function formatLocalizedSearchAge(
  ageSeconds: number | undefined,
  publishedDate: string | undefined,
  locale: string,
): string | undefined {
  const t = i18n.getFixedT(locale || i18n.language || "en");
  if (ageSeconds !== undefined && Number.isFinite(ageSeconds) && ageSeconds >= 60) {
    if (ageSeconds < 3_600) {
      const m = Math.max(1, Math.floor(ageSeconds / 60));
      return t("stream.webSearch.ageMinutes", { count: m });
    }
    if (ageSeconds < 86_400) {
      const h = Math.max(1, Math.floor(ageSeconds / 3_600));
      return t("stream.webSearch.ageHours", { count: h });
    }
    if (ageSeconds < 14 * 86_400) {
      const d = Math.max(1, Math.floor(ageSeconds / 86_400));
      return t("stream.webSearch.ageDays", { count: d });
    }
    if (ageSeconds < 60 * 86_400) {
      const w = Math.max(1, Math.floor(ageSeconds / 604_800));
      return t("stream.webSearch.ageWeeks", { count: w });
    }
    if (ageSeconds < 365 * 86_400) {
      const mo = Math.max(1, Math.floor(ageSeconds / 2_592_000));
      return t("stream.webSearch.ageMonths", { count: mo });
    }
    const y = Math.max(1, Math.floor(ageSeconds / 31_536_000));
    return t("stream.webSearch.ageYears", { count: y });
  }

  if (publishedDate?.trim()) {
    const ts = Date.parse(publishedDate.trim());
    if (Number.isFinite(ts)) {
      const diffSec = Math.floor((Date.now() - ts) / 1000);
      if (diffSec >= 60) {
        return formatLocalizedSearchAge(diffSec, undefined, locale);
      }
    }
    return publishedDate.trim();
  }
  return undefined;
}

function cleanSnippet(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0 && /[\p{L}\p{N}]/u.test(line))
    .slice(0, 2)
    .join(" · ");
  if (!cleaned) return undefined;
  return cleaned.length > 260 ? `${cleaned.slice(0, 259).trimEnd()}…` : cleaned;
}

function extractQueryFromInput(input: unknown): string {
  if (!isRecord(input)) return "";
  for (const k of ["query", "q"]) {
    if (typeof input[k] === "string" && input[k].trim()) {
      return input[k].trim();
    }
  }
  return "";
}

function extractRawTextFromOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (!isRecord(output)) return "";
  if (Array.isArray(output.content)) {
    const parts: string[] = [];
    for (const item of output.content) {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      }
    }
    return parts.join("\n");
  }
  if (typeof output.text === "string") return output.text;
  return "";
}

function parseFallbackTextSources(
  text: string,
  locale: string,
): {
  readonly sources: readonly PresentedWebSearchSource[];
  readonly notes: readonly string[];
} | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const notes: string[] = [];
  const lines = trimmed.split("\n");
  let idx = 0;
  while (idx < lines.length && lines[idx]!.startsWith("Note:")) {
    notes.push(lines[idx]!.slice(5).trim());
    idx++;
  }
  const rest = lines.slice(idx).join("\n").trim();

  if (/^No results (?:for|from)\b/i.test(rest)) {
    return { sources: [], notes };
  }

  const sources: PresentedWebSearchSource[] = [];
  const itemRe =
    /(?:^|\n)\d+\.\s+\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)(?:\s+\(([^)]+)\))?(?:\n\s+([^\n]+))?/g;
  for (const m of rest.matchAll(itemRe)) {
    const title = m[1]?.trim() || m[2]!;
    const url = m[2]!.trim();
    const rawAge = m[3]?.trim();
    const rawSnippet = m[4]?.trim();
    const domain = extractDomainLabel(url);
    const snippet = cleanSnippet(rawSnippet);
    const ageLabel = rawAge
      ? formatLocalizedSearchAge(undefined, rawAge, locale)
      : undefined;
    sources.push({
      title,
      url,
      domain,
      monogram: domainMonogram(domain),
      ...(ageLabel ? { ageLabel } : {}),
      ...(snippet ? { snippet } : {}),
    });
  }

  if (sources.length === 0) return null;
  return { sources, notes };
}

export function extractWebSearchData(
  toolName: string,
  input: unknown,
  output: unknown,
  locale = i18n.language || "en",
): PresentedWebSearchData | null {
  const normalizedName = toolName.trim().toLowerCase();
  if (normalizedName !== "web_search" && normalizedName !== "search_web") {
    return null;
  }

  const fallbackQuery = extractQueryFromInput(input);
  const detailsContainer =
    isRecord(output) && isRecord(output.details)
      ? output.details
      : isRecord(output)
        ? output
        : undefined;
  const rawDetails =
    detailsContainer && isRecord(detailsContainer.webSearch)
      ? detailsContainer.webSearch
      : undefined;

  if (rawDetails && Array.isArray(rawDetails.sources)) {
    const providerId =
      typeof rawDetails.provider === "string" ? rawDetails.provider : "web";
    const providerLabel =
      typeof rawDetails.providerLabel === "string" &&
      rawDetails.providerLabel.trim()
        ? rawDetails.providerLabel.trim()
        : formatSearchProviderLabel(providerId);
    const query =
      typeof rawDetails.query === "string" && rawDetails.query.trim()
        ? rawDetails.query.trim()
        : fallbackQuery;
    const answer =
      typeof rawDetails.answer === "string" && rawDetails.answer.trim()
        ? rawDetails.answer.trim()
        : undefined;
    const authMode =
      rawDetails.authMode === "api_key" ||
      rawDetails.authMode === "keyless" ||
      rawDetails.authMode === "endpoint"
        ? rawDetails.authMode
        : undefined;
    const notes = Array.isArray(rawDetails.notes)
      ? rawDetails.notes.filter(
          (n): n is string => typeof n === "string" && n.trim().length > 0,
        )
      : [];

    const sources: PresentedWebSearchSource[] = [];
    for (const item of rawDetails.sources) {
      if (!isRecord(item) || typeof item.url !== "string") continue;
      const url = item.url.trim();
      if (!url) continue;
      const domain = extractDomainLabel(url);
      const title =
        typeof item.title === "string" && item.title.trim()
          ? item.title.trim()
          : domain;
      const ageSeconds =
        typeof item.ageSeconds === "number" ? item.ageSeconds : undefined;
      const publishedDate =
        typeof item.publishedDate === "string" ? item.publishedDate : undefined;
      const ageLabel = formatLocalizedSearchAge(
        ageSeconds,
        publishedDate,
        locale,
      );
      const snippet = answer
        ? undefined
        : cleanSnippet(typeof item.snippet === "string" ? item.snippet : undefined);

      sources.push({
        title,
        url,
        domain,
        monogram: domainMonogram(domain),
        ...(ageLabel ? { ageLabel } : {}),
        ...(snippet ? { snippet } : {}),
      });
    }

    return {
      query,
      provider: providerId,
      providerLabel,
      ...(authMode ? { authMode } : {}),
      ...(answer ? { answer } : {}),
      sources,
      notes,
    };
  }

  const rawText = extractRawTextFromOutput(output);
  const parsedFallback = parseFallbackTextSources(rawText, locale);
  if (!parsedFallback) return null;

  const inputProvider =
    isRecord(input) && typeof input.provider === "string" && input.provider.trim()
      ? input.provider.trim()
      : "web";

  return {
    query: fallbackQuery,
    provider: inputProvider,
    providerLabel: formatSearchProviderLabel(inputProvider),
    sources: parsedFallback.sources,
    notes: parsedFallback.notes,
  };
}
