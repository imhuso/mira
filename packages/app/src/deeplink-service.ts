import { createHmac, timingSafeEqual } from "node:crypto";
import type { Kernel } from "@mira/kernel";
import {
  DEEPLINK_HANDLER_CONTRIBUTION_POINT,
  MIRA_DEEPLINK_SCHEME,
  UI_NAVIGATE_TOPIC,
  UI_PAGE_CONTRIBUTION_POINT,
  type DeepLinkBuiltResult,
  type DeepLinkHandlerContribution,
  type DeepLinkOpenResult,
  type PluginNavigateTarget,
  type PluginPageContribution,
  type SessionInspectorTargetTab,
  type UiNavigatePayload,
  type UiNavigateSource,
} from "@mira/ui-api";

export interface DeepLinkSessionRecord {
  readonly id: string;
  readonly status?: string;
  readonly cwd?: string;
  readonly title?: string;
}

export interface DeepLinkSessionLookup {
  getSession(sessionId: string): DeepLinkSessionRecord | undefined;
}

export const DEEPLINK_SERVICE_NAME = "deeplinks";
const MAX_DEEPLINK_LENGTH = 4096;
const SIGNATURE_HEX_LENGTH = 24;
/** Default signed HTTP `/open` link TTL (24 hours). */
export const DEFAULT_OPEN_URL_TTL_SECONDS = 24 * 60 * 60;

export interface DeepLinkHttpBridgeConfig {
  readonly baseUrl: string;
  readonly secret: string;
}

export class DeepLinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeepLinkError";
  }
}

function assertSafeInput(raw: string, fieldName = "URI"): string {
  if (typeof raw !== "string") {
    throw new DeepLinkError(`${fieldName} must be a string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new DeepLinkError(`${fieldName} must not be empty`);
  }
  if (trimmed.length > MAX_DEEPLINK_LENGTH) {
    throw new DeepLinkError(`${fieldName} exceeds maximum length (${MAX_DEEPLINK_LENGTH})`);
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new DeepLinkError(`${fieldName} contains disallowed control characters`);
    }
  }
  return trimmed;
}

function isAllowedExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

function parseNonNegativeInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new DeepLinkError(`Query parameter "${name}" must be a non-negative integer`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new DeepLinkError(`Query parameter "${name}" is out of range`);
  }
  return n;
}

function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  const n = parseNonNegativeInt(raw, name);
  if (n === undefined) return undefined;
  if (n < 1) {
    throw new DeepLinkError(`Query parameter "${name}" must be >= 1`);
  }
  return n;
}

function parseInspectorTab(raw: string | undefined): SessionInspectorTargetTab | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "review" || raw === "overview") {
    return raw;
  }
  throw new DeepLinkError(
    `Query parameter "tab" must be "review" or "overview", got "${raw}"`,
  );
}

function buildQueryString(entries: ReadonlyArray<readonly [string, string | number | undefined]>): string {
  const params = new URLSearchParams();
  for (const [key, val] of entries) {
    if (val === undefined || val === "") continue;
    params.set(key, String(val));
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

/**
 * Builds the canonical route + query portion (without `mira://` or `/open/`)
 * for a structured navigation target.
 */
export function buildCanonicalDeepLinkRoute(target: PluginNavigateTarget): string {
  switch (target.kind) {
    case "session": {
      const sessionId = assertSafeInput(target.sessionId, "sessionId");
      const query = buildQueryString([
        ["turn", target.turn],
        ["tab", target.tab],
        ["file", target.file?.trim()],
        ["line", target.line],
        ["endLine", target.endLine],
        ["cwd", target.cwd?.trim()],
      ]);
      return `session/${encodeURIComponent(sessionId)}${query}`;
    }
    case "workspace": {
      const cwd = assertSafeInput(target.cwd, "cwd");
      return `workspace${buildQueryString([["cwd", cwd]])}`;
    }
    case "new-session": {
      const query = buildQueryString([
        ["cwd", target.cwd?.trim()],
        ["prompt", target.prompt],
        ["title", target.title?.trim()],
      ]);
      return `new${query}`;
    }
    case "page": {
      const pageId = assertSafeInput(target.pageId, "pageId");
      const query = buildQueryString([
        ["item", target.itemId?.trim()],
        ["filter", target.filter],
        ["cwd", target.cwd?.trim()],
      ]);
      return `page/${encodeURIComponent(pageId)}${query}`;
    }
    case "plugin-settings": {
      const pluginId = assertSafeInput(target.pluginId, "pluginId");
      return `plugin/${encodeURIComponent(pluginId)}/settings`;
    }
    case "settings": {
      const section = target.section?.trim();
      return section
        ? `settings/${encodeURIComponent(assertSafeInput(section, "section"))}`
        : "settings";
    }
    case "url": {
      const url = assertSafeInput(target.url, "url");
      if (!isAllowedExternalUrl(url)) {
        throw new DeepLinkError(
          "External URL deep links only allow http://, https://, or mailto: targets",
        );
      }
      return `external${buildQueryString([["url", url]])}`;
    }
  }
}

function resolveActiveDeepLinkScheme(): string {
  const explicit = process.env.MIRA_DEEPLINK_SCHEME?.trim().toLowerCase();
  if (explicit === "mira-dev" || explicit === MIRA_DEEPLINK_SCHEME) {
    return explicit;
  }
  const miraHome = process.env.MIRA_HOME?.trim().replace(/[\\/]+$/, "") ?? "";
  if (
    miraHome === ".mira-dev" ||
    miraHome.endsWith("/.mira-dev") ||
    miraHome.endsWith("\\.mira-dev")
  ) {
    return "mira-dev";
  }
  return MIRA_DEEPLINK_SCHEME;
}

/**
 * Formats a `PluginNavigateTarget` into a canonical `mira://...` (or
 * `mira-dev://...` for the isolated dev instance) URI.
 */
export function buildDeepLinkUri(target: PluginNavigateTarget): string {
  return `${resolveActiveDeepLinkScheme()}://${buildCanonicalDeepLinkRoute(target)}`;
}

/**
 * Computes a scoped HMAC-SHA256 hex digest for a canonical route + query string
 * (with `sig` removed). Never exposes the Core RPC bearer token.
 */
export function signDeepLinkRoute(canonicalRouteAndQuery: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(canonicalRouteAndQuery, "utf8")
    .digest("hex")
    .slice(0, SIGNATURE_HEX_LENGTH);
}

export function verifyDeepLinkRouteSignature(
  canonicalRouteAndQuery: string,
  providedSig: string | null | undefined,
  secret: string,
  nowMs = Date.now(),
): boolean {
  if (!providedSig || providedSig.length !== SIGNATURE_HEX_LENGTH) {
    return false;
  }
  const expected = signDeepLinkRoute(canonicalRouteAndQuery, secret);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  if (!timingSafeEqual(a, b)) {
    return false;
  }
  // Enforce signed expiration timestamp (`exp`, Unix epoch seconds) when present.
  const qIdx = canonicalRouteAndQuery.indexOf("?");
  if (qIdx >= 0) {
    const params = new URLSearchParams(canonicalRouteAndQuery.slice(qIdx + 1));
    const rawExp = params.get("exp");
    if (rawExp !== null) {
      if (!/^\d+$/.test(rawExp)) return false;
      const expSec = Number(rawExp);
      if (!Number.isSafeInteger(expSec) || expSec * 1000 < nowMs) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Normalizes a request path + search string under `/open/...` into the canonical
 * route + sorted/filtered query string (excluding `sig`) for signature verification.
 */
export function extractCanonicalOpenRoute(requestUrl: string): {
  readonly routeAndQuery: string;
  readonly sig: string | null;
  readonly miraUri: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl, "http://127.0.0.1");
  } catch {
    return null;
  }
  if (!parsed.pathname.startsWith("/open/")) {
    return null;
  }
  const routePath = parsed.pathname.slice("/open/".length).replace(/\/+$/, "");
  if (!routePath) {
    return null;
  }
  const sig = parsed.searchParams.get("sig");
  const params = new URLSearchParams(parsed.searchParams);
  params.delete("sig");
  params.delete("_");
  params.delete("_beacon");
  const qs = params.toString();
  const routeAndQuery = qs ? `${routePath}?${qs}` : routePath;
  return {
    routeAndQuery,
    sig,
    miraUri: `${resolveActiveDeepLinkScheme()}://${routeAndQuery}`,
  };
}

/**
 * Normalizes the post-jump landing route `/open-done/...` (which carries a
 * cache-busting `_` timestamp parameter so embedded browsers never stay parked
 * on `/open/...`) back into its signed canonical route + `reopenPath`.
 */
export function extractCanonicalOpenDoneRoute(requestUrl: string): {
  readonly routeAndQuery: string;
  readonly sig: string | null;
  readonly miraUri: string;
  readonly reopenPath: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl, "http://127.0.0.1");
  } catch {
    return null;
  }
  if (!parsed.pathname.startsWith("/open-done/")) {
    return null;
  }
  const routePath = parsed.pathname
    .slice("/open-done/".length)
    .replace(/\/+$/, "");
  if (!routePath) {
    return null;
  }
  const sig = parsed.searchParams.get("sig");
  const params = new URLSearchParams(parsed.searchParams);
  params.delete("sig");
  params.delete("_");
  const qs = params.toString();
  const routeAndQuery = qs ? `${routePath}?${qs}` : routePath;
  const sigSep = routeAndQuery.includes("?") ? "&" : "?";
  const reopenPath = sig
    ? `/open/${routeAndQuery}${sigSep}sig=${encodeURIComponent(sig)}`
    : `/open/${routeAndQuery}`;
  return {
    routeAndQuery,
    sig,
    miraUri: `${resolveActiveDeepLinkScheme()}://${routeAndQuery}`,
    reopenPath,
  };
}

export interface ParsedRawDeepLink {
  readonly segments: readonly string[];
  readonly query: Readonly<Record<string, string>>;
  readonly rawUri: string;
}

/**
 * Parses `mira://<route>`, `mira-dev://<route>`, or
 * `http(s)://127.0.0.1:<port>/open(-done)/<route>` into decoded path segments
 * and query parameters.
 */
export function parseRawDeepLink(raw: string): ParsedRawDeepLink {
  const cleaned = assertSafeInput(raw, "Deep link");
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new DeepLinkError(`Invalid deep link URI: "${cleaned}"`);
  }

  const protocol = parsed.protocol.toLowerCase();
  let rawSegments: string[];
  if (protocol === `${MIRA_DEEPLINK_SCHEME}:` || protocol === "mira-dev:") {
    // In `mira://session/abc`, URL parses `session` as host and `/abc` as pathname.
    // In `mira:///session/abc`, host is empty and pathname is `/session/abc`.
    rawSegments = [
      ...(parsed.hostname ? [parsed.hostname] : []),
      ...parsed.pathname.split("/").filter(Boolean),
    ];
  } else if (
    (protocol === "http:" || protocol === "https:") &&
    (parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]") &&
    (parsed.pathname.startsWith("/open/") ||
      parsed.pathname.startsWith("/open-done/"))
  ) {
    const prefix = parsed.pathname.startsWith("/open-done/")
      ? "/open-done/"
      : "/open/";
    rawSegments = parsed.pathname
      .slice(prefix.length)
      .split("/")
      .filter(Boolean);
  } else {
    throw new DeepLinkError(
      `Unsupported deep link scheme "${parsed.protocol}" (expected "${MIRA_DEEPLINK_SCHEME}://")`,
    );
  }

  if (rawSegments.length === 0) {
    throw new DeepLinkError("Deep link target path must not be empty");
  }

  let segments: string[];
  try {
    segments = rawSegments.map((seg) => decodeURIComponent(seg));
  } catch {
    throw new DeepLinkError("Deep link contains malformed percent-encoding");
  }

  const query: Record<string, string> = {};
  for (const [k, v] of parsed.searchParams.entries()) {
    if (k === "sig" || k === "exp" || k === "_" || k === "_beacon") continue;
    query[k] = v;
  }

  return { segments, query, rawUri: cleaned };
}

function isPluginPageContribution(item: unknown): item is PluginPageContribution {
  return (
    typeof item === "object" &&
    item !== null &&
    (item as { slot?: unknown }).slot === "ui.page" &&
    typeof (item as { id?: unknown }).id === "string"
  );
}

function isDeepLinkHandlerContribution(item: unknown): item is DeepLinkHandlerContribution {
  return (
    typeof item === "object" &&
    item !== null &&
    typeof (item as { pluginId?: unknown }).pluginId === "string" &&
    typeof (item as { resolve?: unknown }).resolve === "function"
  );
}

export interface DeepLinkServiceOptions {
  readonly kernel: Kernel;
  readonly sessions: DeepLinkSessionLookup;
}

/**
 * Core L4 service (`ctx.service<DeepLinkService>("deeplinks")`) responsible for:
 * - Encoding structured navigation targets into canonical `mira://...` URIs and
 *   optional HMAC-signed local HTTP jump URLs (`http://127.0.0.1:<port>/open/...`).
 * - Validating and resolving incoming deep links (built-in routes + `ui.page` /
 *   `deeplink.handler` plugin extensions).
 * - Broadcasting `ui.navigate` events so the desktop shell focuses and navigates.
 */
export class DeepLinkService {
  private readonly kernel: Kernel;
  private readonly sessions: DeepLinkSessionLookup;
  private httpBridge: DeepLinkHttpBridgeConfig | null = null;

  constructor(options: DeepLinkServiceOptions) {
    this.kernel = options.kernel;
    this.sessions = options.sessions;
  }

  setHttpBridge(config: DeepLinkHttpBridgeConfig | null): void {
    this.httpBridge = config
      ? {
          baseUrl: config.baseUrl.replace(/\/+$/, ""),
          secret: config.secret,
        }
      : null;
  }

  getHttpBridge(): DeepLinkHttpBridgeConfig | null {
    return this.httpBridge;
  }

  buildOpenUrlForTarget(
    target: PluginNavigateTarget,
    options?: { readonly ttlSeconds?: number; readonly nowMs?: number },
  ): string | undefined {
    if (!this.httpBridge) {
      return undefined;
    }
    const baseRoute = buildCanonicalDeepLinkRoute(target);
    const ttl = options?.ttlSeconds ?? DEFAULT_OPEN_URL_TTL_SECONDS;
    const nowMs = options?.nowMs ?? Date.now();
    const expSec = Math.floor(nowMs / 1000) + Math.max(1, Math.floor(ttl));
    const expSep = baseRoute.includes("?") ? "&" : "?";
    const routeWithExp = `${baseRoute}${expSep}exp=${expSec}`;
    const sig = signDeepLinkRoute(routeWithExp, this.httpBridge.secret);
    return `${this.httpBridge.baseUrl}/open/${routeWithExp}&sig=${sig}`;
  }

  build(target: PluginNavigateTarget): DeepLinkBuiltResult {
    const uri = buildDeepLinkUri(target);
    const openUrl = this.buildOpenUrlForTarget(target);
    return {
      uri,
      ...(openUrl ? { openUrl } : {}),
      target,
    };
  }

  enrichSession<T extends { readonly id: string; readonly cwd?: string }>(
    session: T,
  ): T & { readonly deepLink: string; readonly openUrl?: string } {
    const built = this.build({
      kind: "session",
      sessionId: session.id,
      ...(session.cwd ? { cwd: session.cwd } : {}),
    });
    return {
      ...session,
      deepLink: built.uri,
      ...(built.openUrl ? { openUrl: built.openUrl } : {}),
    };
  }

  async resolve(
    rawInput: string,
    options?: { readonly allowShorthand?: boolean },
  ): Promise<{
    readonly uri: string;
    readonly openUrl?: string;
    readonly target: PluginNavigateTarget;
    readonly label?: string;
  }> {
    const trimmed = assertSafeInput(rawInput, "Target");

    // Shorthand support for CLI (`mira open ses_xxx` or `#ses_xxx`) and Command Palette.
    if (options?.allowShorthand && !trimmed.includes("://")) {
      const candidateId = trimmed.startsWith("#") ? trimmed.slice(1).trim() : trimmed;
      if (!candidateId) {
        throw new DeepLinkError("Session shorthand must not be empty");
      }
      const existing = this.sessions.getSession(candidateId);
      if (existing && existing.status !== "disposed") {
        const target: PluginNavigateTarget = {
          kind: "session",
          sessionId: existing.id,
          ...(existing.cwd ? { cwd: existing.cwd } : {}),
        };
        const built = this.build(target);
        return {
          ...built,
          label: existing.title?.trim() || existing.id,
        };
      }
      throw new DeepLinkError(
        `Unrecognized target "${trimmed}" (expected a mira:// link or active session ID)`,
      );
    }

    const { segments, query, rawUri } = parseRawDeepLink(trimmed);
    const head = segments[0]!.toLowerCase();

    let target: PluginNavigateTarget;
    let label: string | undefined;

    switch (head) {
      case "session":
      case "sessions": {
        const sessionId = (segments[1] ?? query.id ?? query.sessionId ?? "").trim();
        if (!sessionId) {
          throw new DeepLinkError("Session deep link requires a session ID");
        }
        const turn = parseNonNegativeInt(query.turn, "turn");
        const tab = parseInspectorTab(query.tab);
        const file = query.file?.trim() || undefined;
        const line = parsePositiveInt(query.line, "line");
        const endLine = parsePositiveInt(query.endLine, "endLine");
        if ((line !== undefined || endLine !== undefined) && !file) {
          throw new DeepLinkError(
            'Query parameters "line" / "endLine" require "file" to be specified',
          );
        }
        if (line !== undefined && endLine !== undefined && endLine < line) {
          throw new DeepLinkError('"endLine" must be greater than or equal to "line"');
        }
        const existing = this.sessions.getSession(sessionId);
        const cwd = query.cwd?.trim() || existing?.cwd || undefined;
        label = existing?.title?.trim() || sessionId;
        target = {
          kind: "session",
          sessionId,
          ...(cwd ? { cwd } : {}),
          ...(turn !== undefined ? { turn } : {}),
          ...(tab ? { tab } : {}),
          ...(file ? { file } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(endLine !== undefined ? { endLine } : {}),
        };
        break;
      }

      case "workspace":
      case "project": {
        const cwd = (query.cwd ?? segments.slice(1).join("/")).trim();
        if (!cwd) {
          throw new DeepLinkError('Workspace deep link requires "cwd"');
        }
        label = cwd;
        target = { kind: "workspace", cwd };
        break;
      }

      case "new":
      case "new-session": {
        const cwd = query.cwd?.trim() || undefined;
        const prompt = query.prompt || undefined;
        const title = query.title?.trim() || undefined;
        label = title ?? cwd;
        target = {
          kind: "new-session",
          ...(cwd ? { cwd } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(title ? { title } : {}),
        };
        break;
      }

      case "settings": {
        const section = (segments[1] ?? query.section ?? query.tab ?? "").trim() || undefined;
        label = section ? `settings:${section}` : "settings";
        target = {
          kind: "settings",
          ...(section ? { section } : {}),
        };
        break;
      }

      case "page": {
        const pageId = (segments[1] ?? query.pageId ?? query.id ?? "").trim();
        if (!pageId) {
          throw new DeepLinkError("Page deep link requires a page ID");
        }
        const itemId = query.item?.trim() || query.itemId?.trim() || undefined;
        const filter = query.filter || undefined;
        const cwd = query.cwd?.trim() || undefined;
        const pageMeta = this.findDeclarativePage(pageId);
        label = pageMeta?.title ?? pageId;
        target = {
          kind: "page",
          pageId,
          ...(itemId ? { itemId } : {}),
          ...(filter !== undefined ? { filter } : {}),
          ...(cwd ? { cwd } : {}),
        };
        break;
      }

      case "plugin":
      case "plugins": {
        const pluginId = (segments[1] ?? "").trim();
        if (!pluginId) {
          throw new DeepLinkError("Plugin deep link requires a plugin ID");
        }
        const subpath = segments.slice(2);

        // 1. Custom plugin `deeplink.handler` contribution gets first chance.
        const customHandler = this.findPluginHandler(pluginId);
        if (customHandler) {
          const customTarget = await customHandler.resolve({
            pluginId,
            subpath,
            query,
            rawUri,
          });
          if (customTarget) {
            target = customTarget;
            label = pluginId;
            break;
          }
        }

        // 2. Settings shortcut: `mira://plugin/<pluginId>/settings` or `?tab=settings`.
        if (subpath[0] === "settings" || query.tab === "settings") {
          label = pluginId;
          target = { kind: "plugin-settings", pluginId };
          break;
        }

        // 3. Default declarative `ui.page` resolution for `<pluginId>`.
        const requestedPage = subpath[0]?.trim();
        const pages = this.getDeclarativePages();
        const matchedPage = requestedPage
          ? pages.find(
              (p) =>
                p.id === requestedPage ||
                (p.pluginId === pluginId && p.id.endsWith(`.${requestedPage}`)),
            )
          : pages.find((p) => p.pluginId === pluginId || p.id === pluginId);

        if (matchedPage) {
          const itemId = query.item?.trim() || query.itemId?.trim() || undefined;
          const filter = query.filter || undefined;
          const cwd = query.cwd?.trim() || undefined;
          label = matchedPage.title;
          target = {
            kind: "page",
            pageId: matchedPage.id,
            ...(itemId ? { itemId } : {}),
            ...(filter !== undefined ? { filter } : {}),
            ...(cwd ? { cwd } : {}),
          };
          break;
        }

        if (requestedPage) {
          // Allow forward-compatible navigation to a pageId before plugin finishes loading.
          const itemId = query.item?.trim() || query.itemId?.trim() || undefined;
          const filter = query.filter || undefined;
          const cwd = query.cwd?.trim() || undefined;
          label = requestedPage;
          target = {
            kind: "page",
            pageId: requestedPage,
            ...(itemId ? { itemId } : {}),
            ...(filter !== undefined ? { filter } : {}),
            ...(cwd ? { cwd } : {}),
          };
          break;
        }

        // Fallback to opening that plugin's detail/settings view.
        label = pluginId;
        target = { kind: "plugin-settings", pluginId };
        break;
      }

      case "external": {
        const url = (query.url ?? "").trim();
        if (!url || !isAllowedExternalUrl(url)) {
          throw new DeepLinkError(
            "External URL deep links require an http://, https://, or mailto: url parameter",
          );
        }
        label = url;
        target = { kind: "url", url };
        break;
      }

      default:
        throw new DeepLinkError(`Unknown deep link route "${segments[0]}"`);
    }

    const built = this.build(target);
    return {
      ...built,
      ...(label ? { label } : {}),
    };
  }

  async open(
    rawInput: string,
    options?: {
      readonly source?: UiNavigateSource;
      readonly allowShorthand?: boolean;
    },
  ): Promise<DeepLinkOpenResult> {
    const resolved = await this.resolve(rawInput, {
      allowShorthand: options?.allowShorthand,
    });
    const payload: UiNavigatePayload = {
      target: resolved.target,
      uri: resolved.uri,
      source: options?.source ?? "deeplink",
      ...(resolved.label ? { label: resolved.label } : {}),
      timestamp: Date.now(),
    };
    this.kernel.events.emit(UI_NAVIGATE_TOPIC, payload);
    return {
      ok: true,
      uri: resolved.uri,
      ...(resolved.openUrl ? { openUrl: resolved.openUrl } : {}),
      target: resolved.target,
      ...(resolved.label ? { label: resolved.label } : {}),
    };
  }

  private getDeclarativePages(): readonly PluginPageContribution[] {
    const contributed = this.kernel.contributions.getAll<unknown>(
      UI_PAGE_CONTRIBUTION_POINT,
    );
    const pages: PluginPageContribution[] = [];
    for (const item of contributed) {
      if (isPluginPageContribution(item)) {
        pages.push(item);
      }
    }
    return pages;
  }

  private findDeclarativePage(pageId: string): PluginPageContribution | undefined {
    return this.getDeclarativePages().find((p) => p.id === pageId);
  }

  private findPluginHandler(pluginId: string): DeepLinkHandlerContribution | undefined {
    const handlers = this.kernel.contributions.getAll<unknown>(
      DEEPLINK_HANDLER_CONTRIBUTION_POINT,
    );
    for (const item of handlers) {
      if (isDeepLinkHandlerContribution(item) && item.pluginId === pluginId) {
        return item;
      }
    }
    return undefined;
  }
}
