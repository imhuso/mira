/**
 * Unified GitHub HTTP client for the github-issues plugin.
 *
 * Every REST / GraphQL request goes through here so quota is protected in one place:
 * - GET responses are cached by ETag; a 304 is served from cache and costs no quota.
 * - `x-ratelimit-*` headers are tracked per resource (core / graphql / …).
 * - 403/429 rate-limit responses start a cool-down (retry-after / x-ratelimit-reset).
 * - Requests carry a priority: below 20% remaining quota `background` requests are
 *   refused; below 5% only `user` requests pass (same rule, kept explicit for future
 *   priorities). Refusals return a synthetic 429 tagged with {@link QUOTA_GUARD_HEADER}.
 */

export type GithubRequestPriority = "background" | "user";

/**
 * Supplies the bearer token; `undefined`/empty means anonymous. `repoSlug` (`owner/repo`)
 * is derived from the request when possible so per-repo credentials (GitHub App
 * installations) can be chosen.
 */
export type TokenProvider = (repoSlug?: string) => Promise<string | undefined>;

/** Header present on synthetic responses produced by the client (guard / cool-down). */
export const QUOTA_GUARD_HEADER = "x-mira-quota-guard";
/** Header present on 200 responses served from the ETag cache after a 304. */
export const CACHE_HIT_HEADER = "x-mira-cache";

const DEFAULT_TIMEOUT_MS = 30_000;
/** Fallback cool-down when GitHub signals a secondary rate limit without `retry-after`. */
const SECONDARY_LIMIT_COOLDOWN_MS = 60_000;
const BACKGROUND_MIN_RATIO = 0.2;
const MAX_CACHE_ENTRIES = 500;

export interface RateLimitSnapshot {
  readonly limit: number;
  readonly remaining: number;
  /** Epoch milliseconds when the window resets. */
  readonly resetAt: number;
}

interface CacheEntry {
  readonly etag: string;
  readonly status: number;
  readonly body: string;
  readonly headers: readonly (readonly [string, string])[];
}

import { defaultTranslate, type PluginTranslator } from "./i18n.ts";

export interface GithubClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly tokenProvider?: TokenProvider;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly t?: PluginTranslator;
}

export interface GithubRequestInit extends RequestInit {
  readonly priority?: GithubRequestPriority;
}

function resourceFor(url: string): string {
  return /\/graphql(?:\?|$)/.test(url) ? "graphql" : "core";
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/** `owner/repo` from a REST path or GraphQL `variables.owner`/`variables.repo`. */
function repoSlugOf(url: string, body: RequestInit["body"]): string | undefined {
  const m = /\/repos\/([^/?#]+)\/([^/?#]+)/.exec(url);
  if (m) return `${m[1]}/${m[2]}`;
  if (typeof body !== "string" || !/\/graphql(?:\?|$)/.test(url)) return undefined;
  try {
    const vars = (JSON.parse(body) as { variables?: { owner?: unknown; repo?: unknown } })
      .variables;
    return typeof vars?.owner === "string" && typeof vars.repo === "string"
      ? `${vars.owner}/${vars.repo}`
      : undefined;
  } catch {
    return undefined;
  }
}

export class GithubClient {
  private readonly fetchImpl: typeof fetch;
  private readonly tokenProvider: TokenProvider | undefined;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly t: PluginTranslator;
  private readonly etagCache = new Map<string, CacheEntry>();
  private readonly limits = new Map<string, RateLimitSnapshot>();
  private cooldownUntil = 0;

  constructor(options: GithubClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.tokenProvider = options.tokenProvider;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.t = options.t ?? defaultTranslate;
  }

  /** Clears cached ETags, rate-limit snapshots, and cool-down state (e.g. on plugin dispose). */
  reset(): void {
    this.etagCache.clear();
    this.limits.clear();
    this.cooldownUntil = 0;
  }

  /** Latest observed quota for a resource (`core`, `graphql`, …). */
  rateLimit(resource = "core"): RateLimitSnapshot | undefined {
    return this.limits.get(resource);
  }

  /** A `fetch`-compatible function bound to one priority, for injection into helpers. */
  fetcher(priority: GithubRequestPriority): typeof fetch {
    return (input, init) => this.request(urlOf(input), { ...init, priority });
  }

  async request(url: string, init: GithubRequestInit = {}): Promise<Response> {
    const { priority = "user", ...rest } = init;
    const now = this.now();
    if (this.cooldownUntil > now) {
      const secs = Math.ceil((this.cooldownUntil - now) / 1000);
      return guardResponse(
        this.t("githubClient.rateLimited", { minutes: Math.ceil(secs / 60) }),
        secs,
      );
    }
    const resource = resourceFor(url);
    const snap = this.limits.get(resource);
    if (
      priority === "background" &&
      snap &&
      snap.limit > 0 &&
      snap.resetAt > now &&
      snap.remaining / snap.limit < BACKGROUND_MIN_RATIO
    ) {
      const secs = Math.ceil((snap.resetAt - now) / 1000);
      return guardResponse(
        this.t("githubClient.quotaLow", {
          remaining: snap.remaining,
          limit: snap.limit,
          minutes: Math.ceil(secs / 60),
        }),
        secs,
      );
    }

    const headers = new Headers(rest.headers);
    if (!headers.has("Authorization") && this.tokenProvider) {
      const token = (await this.tokenProvider(repoSlugOf(url, rest.body)))?.trim();
      if (token) headers.set("Authorization", `Bearer ${token}`);
    }
    const method = (rest.method ?? "GET").toUpperCase();
    const cacheKey =
      method === "GET" ? `${headers.get("Authorization") ?? ""} ${url}` : undefined;
    const cached = cacheKey ? this.etagCache.get(cacheKey) : undefined;
    if (cached && !headers.has("If-None-Match")) {
      headers.set("If-None-Match", cached.etag);
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = rest.signal ? AbortSignal.any([rest.signal, timeoutSignal]) : timeoutSignal;
    const res = await this.fetchImpl(url, { ...rest, headers, signal });
    this.observe(res, resource);

    if (res.status === 304 && cached && cacheKey) {
      // Refresh LRU position.
      this.etagCache.delete(cacheKey);
      this.etagCache.set(cacheKey, cached);
      const h = new Headers(cached.headers as [string, string][]);
      h.set(CACHE_HIT_HEADER, "hit");
      return new Response(cached.body, { status: cached.status, headers: h });
    }
    if (cacheKey && res.ok) {
      const etag = res.headers.get("etag");
      if (etag) {
        const body = await res.text();
        this.remember(cacheKey, {
          etag,
          status: res.status,
          body,
          headers: [...res.headers.entries()],
        });
        return new Response(body, { status: res.status, headers: res.headers });
      }
      this.etagCache.delete(cacheKey);
    }
    return res;
  }

  private remember(key: string, entry: CacheEntry): void {
    this.etagCache.delete(key);
    this.etagCache.set(key, entry);
    if (this.etagCache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.etagCache.keys().next().value;
      if (oldest !== undefined) this.etagCache.delete(oldest);
    }
  }

  private observe(res: Response, fallbackResource: string): void {
    const limit = Number(res.headers.get("x-ratelimit-limit"));
    const remainingRaw = res.headers.get("x-ratelimit-remaining");
    const remaining = Number(remainingRaw);
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const resource = res.headers.get("x-ratelimit-resource") ?? fallbackResource;
    if (remainingRaw !== null && Number.isFinite(limit) && Number.isFinite(remaining) && reset > 0) {
      this.limits.set(resource, { limit, remaining, resetAt: reset * 1000 });
    }
    if (res.status !== 403 && res.status !== 429) return;
    const retryAfter = Number(res.headers.get("retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      this.cooldownUntil = this.now() + retryAfter * 1000;
    } else if (remainingRaw === "0" && reset > 0) {
      this.cooldownUntil = reset * 1000;
    } else if (res.status === 429) {
      this.cooldownUntil = this.now() + SECONDARY_LIMIT_COOLDOWN_MS;
    }
  }
}

function guardResponse(message: string, retryAfterSecs: number): Response {
  return new Response(message, {
    status: 429,
    headers: {
      "retry-after": String(Math.max(1, retryAfterSecs)),
      [QUOTA_GUARD_HEADER]: "1",
    },
  });
}

/** True when the response was synthesized by the client's quota guard / cool-down. */
export function isQuotaGuarded(res: Response): boolean {
  return res.headers.get(QUOTA_GUARD_HEADER) === "1";
}
