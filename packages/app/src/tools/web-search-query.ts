import type {
  WebSearchRecency,
  WebSearchSourceItem,
  WebSearchStructuredQuery,
  WebSearchStructuredTerm,
} from "@mira/tool-api";

export interface WebSearchQuerySyntax {
  readonly site?: boolean;
  readonly inUrl?: boolean;
  readonly inTitle?: boolean;
  readonly filetype?: boolean;
  readonly dateRange?: boolean;
  readonly phrases?: boolean;
  readonly negation?: boolean;
  readonly or?: boolean;
}

interface RawToken {
  readonly value: string;
  readonly quoted: boolean;
  readonly negated: boolean;
}

function tokenizeSearchQuery(raw: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;
  const n = raw.length;

  while (i < n) {
    while (i < n && /\s/.test(raw[i]!)) i++;
    if (i >= n) break;

    let negated = false;
    if (raw[i] === "-" && i + 1 < n && !/\s/.test(raw[i + 1]!)) {
      negated = true;
      i++;
    } else if (raw[i] === "+" && i + 1 < n && !/\s/.test(raw[i + 1]!)) {
      i++;
    }

    if (raw[i] === '"') {
      i++;
      let buf = "";
      while (i < n && raw[i] !== '"') {
        if (raw[i] === "\\" && i + 1 < n) {
          i++;
        }
        buf += raw[i]!;
        i++;
      }
      if (i < n && raw[i] === '"') i++;
      if (buf.trim().length > 0) {
        tokens.push({ value: buf.trim(), quoted: true, negated });
      }
      continue;
    }

    let buf = "";
    while (i < n && !/\s/.test(raw[i]!)) {
      if (raw[i] === '"') {
        i++;
        while (i < n && raw[i] !== '"') {
          buf += raw[i]!;
          i++;
        }
        if (i < n && raw[i] === '"') i++;
        continue;
      }
      buf += raw[i]!;
      i++;
    }
    if (buf.length > 0) {
      tokens.push({ value: buf, quoted: false, negated });
    }
  }

  return tokens;
}

function normalizeSiteDirective(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/+$/, "");
}

function normalizeDateBound(raw: string, upper: boolean): string | undefined {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (/^\d{4}-\d{2}$/.test(trimmed)) {
    return upper ? `${trimmed}-31` : `${trimmed}-01`;
  }
  if (/^\d{4}$/.test(trimmed)) {
    return upper ? `${trimmed}-12-31` : `${trimmed}-01-01`;
  }
  return undefined;
}

export function parseWebSearchQuery(raw: string): WebSearchStructuredQuery {
  const rawTokens = tokenizeSearchQuery(raw);
  const terms: Array<{
    text: string;
    phrase?: boolean;
    negated?: boolean;
    group?: number;
  }> = [];
  const sites: string[] = [];
  const excludedSites: string[] = [];
  const inUrl: string[] = [];
  const excludedInUrl: string[] = [];
  const inTitle: string[] = [];
  const excludedInTitle: string[] = [];
  const filetypes: string[] = [];
  const excludedFiletypes: string[] = [];
  let after: string | undefined;
  let before: string | undefined;
  let hasDirectives = false;
  let nextGroupId = 1;
  let pendingOr = false;

  for (let idx = 0; idx < rawTokens.length; idx++) {
    const tok = rawTokens[idx]!;
    if (!tok.quoted && !tok.negated && tok.value === "OR") {
      if (terms.length > 0 && idx + 1 < rawTokens.length) {
        pendingOr = true;
        hasDirectives = true;
        continue;
      }
    }

    if (!tok.quoted) {
      const colonIdx = tok.value.indexOf(":");
      if (colonIdx > 0 && colonIdx < tok.value.length - 1) {
        const key = tok.value.slice(0, colonIdx).toLowerCase();
        const val = tok.value.slice(colonIdx + 1).trim();
        if (val) {
          if (key === "site" || key === "domain" || key === "host") {
            const site = normalizeSiteDirective(val);
            if (site) {
              (tok.negated ? excludedSites : sites).push(site);
              hasDirectives = true;
              pendingOr = false;
              continue;
            }
          } else if (key === "inurl" || key === "url" || key === "allinurl") {
            (tok.negated ? excludedInUrl : inUrl).push(val.toLowerCase());
            hasDirectives = true;
            pendingOr = false;
            continue;
          } else if (
            key === "intitle" ||
            key === "title" ||
            key === "allintitle"
          ) {
            (tok.negated ? excludedInTitle : inTitle).push(val.toLowerCase());
            hasDirectives = true;
            pendingOr = false;
            continue;
          } else if (key === "filetype" || key === "ext") {
            const ext = val.toLowerCase().replace(/^\.+/, "");
            if (ext) {
              (tok.negated ? excludedFiletypes : filetypes).push(ext);
              hasDirectives = true;
              pendingOr = false;
              continue;
            }
          } else if (!tok.negated && (key === "after" || key === "since")) {
            const normalized = normalizeDateBound(val, false);
            if (normalized) {
              after = normalized;
              hasDirectives = true;
              pendingOr = false;
              continue;
            }
          } else if (!tok.negated && (key === "before" || key === "until")) {
            const normalized = normalizeDateBound(val, true);
            if (normalized) {
              before = normalized;
              hasDirectives = true;
              pendingOr = false;
              continue;
            }
          }
        }
      }
    }

    if (tok.quoted || tok.negated) {
      hasDirectives = true;
    }

    let group: number | undefined;
    if (pendingOr && terms.length > 0) {
      const prev = terms[terms.length - 1]!;
      group = prev.group ?? nextGroupId++;
      prev.group = group;
      pendingOr = false;
    }

    terms.push({
      text: tok.value,
      ...(tok.quoted ? { phrase: true } : {}),
      ...(tok.negated ? { negated: true } : {}),
      ...(group !== undefined ? { group } : {}),
    });
  }

  const textParts: string[] = [];
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i]!;
    if (i > 0 && term.group !== undefined && terms[i - 1]?.group === term.group) {
      textParts.push("OR");
    }
    const formatted = term.phrase ? `"${term.text}"` : term.text;
    textParts.push(term.negated ? `-${formatted}` : formatted);
  }

  const hasConstraints =
    sites.length > 0 ||
    excludedSites.length > 0 ||
    inUrl.length > 0 ||
    excludedInUrl.length > 0 ||
    inTitle.length > 0 ||
    excludedInTitle.length > 0 ||
    filetypes.length > 0 ||
    excludedFiletypes.length > 0 ||
    after !== undefined ||
    before !== undefined ||
    terms.some((t) => t.negated);

  return {
    raw: raw.trim(),
    text: textParts.join(" ").trim(),
    terms: terms as readonly WebSearchStructuredTerm[],
    sites,
    excludedSites,
    inUrl,
    excludedInUrl,
    inTitle,
    excludedInTitle,
    filetypes,
    excludedFiletypes,
    ...(after ? { after } : {}),
    ...(before ? { before } : {}),
    hasDirectives,
    hasConstraints,
  };
}

export function formatWebSearchQuery(
  parsed: WebSearchStructuredQuery,
  syntax: WebSearchQuerySyntax = {},
): string {
  const parts: string[] = [];

  for (let i = 0; i < parsed.terms.length; i++) {
    const term = parsed.terms[i]!;
    if (term.negated && !syntax.negation) continue;
    if (
      syntax.or &&
      i > 0 &&
      term.group !== undefined &&
      parsed.terms[i - 1]?.group === term.group
    ) {
      parts.push("OR");
    }
    const body =
      term.phrase && syntax.phrases ? `"${term.text}"` : term.text;
    parts.push(term.negated && syntax.negation ? `-${body}` : body);
  }

  if (syntax.site) {
    for (const s of parsed.sites) parts.push(`site:${s}`);
    if (syntax.negation) {
      for (const s of parsed.excludedSites) parts.push(`-site:${s}`);
    }
  }
  if (syntax.inUrl) {
    for (const u of parsed.inUrl) parts.push(`inurl:${u}`);
    if (syntax.negation) {
      for (const u of parsed.excludedInUrl) parts.push(`-inurl:${u}`);
    }
  }
  if (syntax.inTitle) {
    for (const t of parsed.inTitle) parts.push(`intitle:${t}`);
    if (syntax.negation) {
      for (const t of parsed.excludedInTitle) parts.push(`-intitle:${t}`);
    }
  }
  if (syntax.filetype) {
    for (const f of parsed.filetypes) parts.push(`filetype:${f}`);
    if (syntax.negation) {
      for (const f of parsed.excludedFiletypes) parts.push(`-filetype:${f}`);
    }
  }
  if (syntax.dateRange) {
    if (parsed.after) parts.push(`after:${parsed.after}`);
    if (parsed.before) parts.push(`before:${parsed.before}`);
  }

  const joined = parts.join(" ").trim();
  if (joined.length > 0) return joined;

  // Never emit an empty query string when a query contained only directives.
  const fallback = [
    ...parsed.inTitle,
    ...parsed.inUrl,
    ...parsed.sites,
    ...parsed.filetypes,
  ]
    .join(" ")
    .trim();
  return fallback || parsed.raw;
}

export function extractBareDomains(sites: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const s of sites) {
    const host = s.split("/")[0]?.trim().toLowerCase();
    if (host) seen.add(host);
  }
  return Array.from(seen);
}

export function recencyAfterDate(
  recency: WebSearchRecency,
  nowMs = Date.now(),
): string {
  const days =
    recency === "day"
      ? 1
      : recency === "week"
        ? 7
        : recency === "month"
          ? 31
          : 365;
  const d = new Date(nowMs - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

export function dateToAgeSeconds(
  publishedDate: string | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!publishedDate) return undefined;
  const trimmed = publishedDate.trim();
  if (!trimmed) return undefined;

  const relMatch =
    /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mos|month|months|y|yr|yrs|year|years)(?:\s+ago)?$/i.exec(
      trimmed,
    );
  if (relMatch) {
    const count = Number(relMatch[1]);
    const unit = relMatch[2]!.toLowerCase();
    if (!Number.isFinite(count) || count < 0) return undefined;
    if (unit.startsWith("s")) return count;
    if (unit === "m" || unit.startsWith("min")) return count * 60;
    if (unit.startsWith("h")) return count * 3_600;
    if (unit.startsWith("d")) return count * 86_400;
    if (unit.startsWith("w")) return count * 604_800;
    if (unit.startsWith("mo")) return count * 2_592_000;
    if (unit.startsWith("y")) return count * 31_536_000;
  }

  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return undefined;
  const diffSec = Math.floor((nowMs - ts) / 1000);
  return diffSec >= 0 ? diffSec : undefined;
}

export function formatCompactAge(ageSeconds: number | undefined): string | undefined {
  if (ageSeconds === undefined || !Number.isFinite(ageSeconds) || ageSeconds < 60) {
    return undefined;
  }
  if (ageSeconds < 3_600) return `${Math.floor(ageSeconds / 60)}m ago`;
  if (ageSeconds < 86_400) return `${Math.floor(ageSeconds / 3_600)}h ago`;
  if (ageSeconds < 14 * 86_400) return `${Math.floor(ageSeconds / 86_400)}d ago`;
  if (ageSeconds < 60 * 86_400) return `${Math.floor(ageSeconds / 604_800)}w ago`;
  if (ageSeconds < 365 * 86_400) {
    return `${Math.max(1, Math.floor(ageSeconds / 2_592_000))}mo ago`;
  }
  return `${Math.max(1, Math.floor(ageSeconds / 31_536_000))}y ago`;
}

function matchesSitePattern(rawUrl: string, sitePattern: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const slashIdx = sitePattern.indexOf("/");
    const targetHost =
      slashIdx >= 0 ? sitePattern.slice(0, slashIdx) : sitePattern;
    const targetPath = slashIdx >= 0 ? sitePattern.slice(slashIdx) : "";
    const hostOk = host === targetHost || host.endsWith(`.${targetHost}`);
    if (!hostOk) return false;
    if (!targetPath) return true;
    const urlPath = parsed.pathname.toLowerCase();
    return urlPath === targetPath || urlPath.startsWith(`${targetPath}/`);
  } catch {
    return rawUrl.toLowerCase().includes(sitePattern);
  }
}

function urlExtension(rawUrl: string): string | undefined {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    const lastSeg = pathname.split("/").pop() ?? "";
    const dotIdx = lastSeg.lastIndexOf(".");
    if (dotIdx > 0 && dotIdx < lastSeg.length - 1) {
      return lastSeg.slice(dotIdx + 1);
    }
  } catch {
    // ignore malformed URL
  }
  return undefined;
}

function isoDateOfSource(src: WebSearchSourceItem): string | undefined {
  if (src.publishedDate) {
    const direct = normalizeDateBound(src.publishedDate.slice(0, 10), false);
    if (direct) return direct;
    const ts = Date.parse(src.publishedDate);
    if (Number.isFinite(ts)) return new Date(ts).toISOString().slice(0, 10);
  }
  if (src.ageSeconds !== undefined && Number.isFinite(src.ageSeconds)) {
    return new Date(Date.now() - src.ageSeconds * 1000)
      .toISOString()
      .slice(0, 10);
  }
  return undefined;
}

export function matchesStrictScope(
  src: WebSearchSourceItem,
  parsed: WebSearchStructuredQuery,
): boolean {
  const lowerUrl = src.url.toLowerCase();
  const lowerTitle = src.title.toLowerCase();
  const ext = urlExtension(src.url);

  if (
    parsed.sites.length > 0 &&
    !parsed.sites.some((s) => matchesSitePattern(src.url, s))
  ) {
    return false;
  }
  if (parsed.excludedSites.some((s) => matchesSitePattern(src.url, s))) {
    return false;
  }
  if (parsed.inUrl.some((sub) => !lowerUrl.includes(sub))) {
    return false;
  }
  if (parsed.excludedInUrl.some((sub) => lowerUrl.includes(sub))) {
    return false;
  }
  if (parsed.excludedInTitle.some((sub) => lowerTitle.includes(sub))) {
    return false;
  }
  if (ext && parsed.excludedFiletypes.includes(ext)) {
    return false;
  }
  return true;
}

export interface ConstrainedSourcesResult {
  readonly sources: readonly WebSearchSourceItem[];
  readonly relaxedConstraints: readonly string[];
  readonly strictScopeEmpty: boolean;
}

/**
 * Applies strict scope filters (`site:`, `-site:`, `inurl:`, exclusions) unconditionally,
 * then applies soft constraints (`intitle:`, `filetype:`, `after:`, `before:`) leniently:
 * any soft constraint that would wipe out all remaining results is relaxed and reported.
 */
export function applyWebSearchConstraints(
  sources: readonly WebSearchSourceItem[],
  parsed: WebSearchStructuredQuery,
): ConstrainedSourcesResult {
  if (!parsed.hasConstraints || sources.length === 0) {
    return { sources, relaxedConstraints: [], strictScopeEmpty: false };
  }

  let current = sources.filter((src) => matchesStrictScope(src, parsed));
  const hasStrictDirectives =
    parsed.sites.length > 0 ||
    parsed.excludedSites.length > 0 ||
    parsed.inUrl.length > 0 ||
    parsed.excludedInUrl.length > 0;
  if (current.length === 0) {
    return {
      sources: [],
      relaxedConstraints: [],
      strictScopeEmpty: hasStrictDirectives,
    };
  }

  const relaxed: string[] = [];

  if (parsed.inTitle.length > 0) {
    const next = current.filter((src) => {
      const lower = src.title.toLowerCase();
      return parsed.inTitle.every((sub) => lower.includes(sub));
    });
    if (next.length > 0) {
      current = next;
    } else {
      relaxed.push(parsed.inTitle.map((t) => `intitle:${t}`).join(" "));
    }
  }

  if (parsed.filetypes.length > 0) {
    const next = current.filter((src) => {
      const ext = urlExtension(src.url);
      return ext !== undefined && parsed.filetypes.includes(ext);
    });
    if (next.length > 0) {
      current = next;
    } else {
      relaxed.push(parsed.filetypes.map((f) => `filetype:${f}`).join(" "));
    }
  }

  if (parsed.after) {
    const bound = parsed.after;
    const next = current.filter((src) => {
      const d = isoDateOfSource(src);
      return d === undefined || d >= bound;
    });
    const hasConfirmedAfter = current.some((src) => {
      const d = isoDateOfSource(src);
      return d !== undefined && d >= bound;
    });
    if (next.length > 0 && (hasConfirmedAfter || next.length === current.length)) {
      current = next;
    } else {
      relaxed.push(`after:${bound}`);
    }
  }

  if (parsed.before) {
    const bound = parsed.before;
    const next = current.filter((src) => {
      const d = isoDateOfSource(src);
      return d === undefined || d < bound;
    });
    const hasConfirmedBefore = current.some((src) => {
      const d = isoDateOfSource(src);
      return d !== undefined && d < bound;
    });
    if (next.length > 0 && (hasConfirmedBefore || next.length === current.length)) {
      current = next;
    } else {
      relaxed.push(`before:${bound}`);
    }
  }

  return {
    sources: current,
    relaxedConstraints: relaxed,
    strictScopeEmpty: false,
  };
}
