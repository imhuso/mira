import { execFile } from "node:child_process";
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { promisify } from "node:util";
import { AppError } from "./errors.ts";
import {
  buildGithubAppManifest,
  GITHUB_APP_NAME_MAX_LENGTH,
  GithubAppConnectSession,
  manifestFormPage,
  type GithubAppConnectCloseReason,
} from "./github-app-connect.ts";
import {
  expandHomePath,
  parseGithubAppConfig,
  type MiraConfigStore,
  type StoredGithubAppConfig,
} from "./mira-config.ts";
import type { SecretService } from "./secret-store.ts";
import { openSystemBrowserUrl } from "./system-browser.ts";

const execFileAsync = promisify(execFile);

/** Kernel service name; plugins resolve it lazily with `ctx.tryService`. */
export const GITHUB_APP_SERVICE_NAME = "github.app";
/** Keychain id of the App private key (stored base64-encoded, one line). */
export const GITHUB_APP_PRIVATE_KEY_SECRET_ID = "github-app:private-key";

const DEFAULT_API_BASE_URL = "https://api.github.com";
const DEFAULT_WEB_BASE_URL = "https://github.com";
/** Installation tokens live 1 h; renew this long before expiry. */
export const GITHUB_APP_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** After a failed issuance, callers fall back to their own credentials for this long. */
const FAILURE_BACKOFF_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_REPOSITORY_PAGES = 10;
const CWD_REPO_CACHE_MS = 60_000;

export interface GithubAppRateLimit {
  readonly limit: number;
  readonly remaining: number;
  /** ISO time the core REST quota resets. */
  readonly resetAt: string;
}

export interface GithubAppPendingConnect {
  readonly mode: GithubAppConnectMode;
  /** Local URL that starts (or resumes) the browser flow. */
  readonly url: string;
  readonly expiresAt: string;
}

export interface GithubAppStatus {
  readonly configured: boolean;
  readonly appId?: string;
  readonly installationId?: number;
  /** App URL name (`github.com/apps/<slug>`), when known. */
  readonly slug?: string;
  /** Login GitHub shows on actions taken with the App's tokens. */
  readonly botLogin?: string;
  /** App settings page (rename, icon, permissions). */
  readonly appSettingsUrl?: string;
  readonly hasPrivateKey: boolean;
  /** True when an installation token is currently available. */
  readonly tokenAvailable: boolean;
  readonly tokenExpiresAt?: string;
  /** `owner/repo` slugs the installation can access. */
  readonly repositories?: readonly string[];
  /** Core REST quota of the installation token. */
  readonly rateLimit?: GithubAppRateLimit;
  /** In-app connect flow waiting for the browser. */
  readonly pendingConnect?: GithubAppPendingConnect;
  readonly lastError?: string;
}

export interface GithubAppConfigureInput {
  readonly appId?: string;
  readonly installationId?: number;
  /** PEM content of the App private key. */
  readonly privateKey?: string;
  /** Path to the downloaded `.pem` file (read by Core). */
  readonly privateKeyFile?: string;
}

/** `create`: register a new App from a manifest; `install`: (re)install the existing App. */
export type GithubAppConnectMode = "create" | "install";

export interface GithubAppConnectInput {
  /** App name for `create` (defaults to `Mira <user>`); ignored for `install`. */
  readonly name?: string;
  /** Open the URL in the system browser (default true). */
  readonly openBrowser?: boolean;
  /** Resolve only once the flow finishes (for CLI use without a long-lived Core). */
  readonly wait?: boolean;
}

export interface GithubAppConnectResult {
  readonly mode: GithubAppConnectMode;
  readonly url: string;
  readonly port: number;
  readonly expiresAt: string;
  /** Set when `wait` was requested. */
  readonly outcome?: GithubAppConnectCloseReason;
  readonly error?: string;
}

/** Payload of the `github.app.updated` change notification. */
export interface GithubAppChange {
  readonly connect?: {
    readonly outcome: GithubAppConnectCloseReason | "created";
    readonly error?: string;
  };
}

export interface GithubAppServiceOptions {
  readonly getConfigStore: () => MiraConfigStore;
  readonly getSecrets: () => SecretService;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly apiBaseUrl?: string;
  readonly webBaseUrl?: string;
  /** Called after every configuration change (Core emits `github.app.updated`). */
  readonly onChange?: (change: GithubAppChange) => void;
  readonly openBrowser?: (url: string) => Promise<void>;
  readonly connectTimeoutMs?: number;
  /** Make every {@link GithubAppService.connect} wait for the flow (one-shot CLI Core). */
  readonly connectAlwaysWaits?: boolean;
}

type BoundGithubAppConfig = StoredGithubAppConfig & { readonly installationId: number };

interface ActiveConnect {
  readonly session: GithubAppConnectSession;
  readonly mode: GithubAppConnectMode;
  readonly done: Promise<{ outcome: GithubAppConnectCloseReason; error?: string }>;
}

interface CachedInstallationToken {
  readonly identity: string;
  readonly token: string;
  readonly expiresAt: number;
  /** Lower-cased `owner/repo` slugs. */
  readonly repositories: ReadonlySet<string>;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * Builds the RS256 App JWT GitHub expects: issued 60 s in the past (clock drift),
 * valid 9 minutes (GitHub's maximum is 10).
 */
export function createGithubAppJwt(
  appId: string,
  privateKey: KeyObject | string,
  nowMs: number,
): string {
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: appId }),
  );
  const data = `${header}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(data), privateKey);
  return `${data}.${base64url(signature)}`;
}

/** `owner/repo` from a GitHub remote URL (https, ssh, scp-style). */
export function parseGithubRemoteSlug(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl
    .trim()
    .replace(/^git@github\.com:/i, "")
    .replace(/^ssh:\/\/git@github\.com\//i, "")
    .replace(/^https?:\/\/(?:[^@/]+@)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  if (/^[a-z]+:\/\//i.test(trimmed) || trimmed.includes("@")) return undefined;
  const parts = trimmed.split("/").filter(Boolean);
  return parts.length === 2 ? `${parts[0]}/${parts[1]}` : undefined;
}

function decodeStoredKey(stored: string): string {
  const trimmed = stored.trim();
  // Raw PEM is accepted too (e.g. supplied through the MIRA_SECRET_* env override).
  if (trimmed.startsWith("-----BEGIN")) return trimmed;
  return Buffer.from(trimmed, "base64").toString("utf8");
}

function parsePrivateKey(pem: string): KeyObject {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa") {
      throw new Error("not an RSA key");
    }
    return key;
  } catch (err) {
    throw new AppError(
      "INVALID_CONFIG_VALUE",
      -32602,
      `GitHub App private key is not a valid RSA PEM: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Issues and renews GitHub App installation tokens so automation traffic uses the
 * App's own rate-limit bucket instead of the user's personal one.
 *
 * {@link token} never throws: it returns `undefined` when the App is not configured,
 * the repository is outside the installation, or issuance failed, so every caller
 * keeps its existing credential chain as the fallback.
 */
export class GithubAppService {
  private readonly getConfigStore: () => MiraConfigStore;
  private readonly getSecrets: () => SecretService;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly apiBaseUrl: string;
  private readonly webBaseUrl: string;
  private readonly onChange: ((change: GithubAppChange) => void) | undefined;
  private readonly openBrowser: (url: string) => Promise<void>;
  private readonly connectTimeoutMs: number | undefined;
  private readonly connectAlwaysWaits: boolean;
  private cached: CachedInstallationToken | undefined;
  private inflight: Promise<CachedInstallationToken> | undefined;
  private lastError: string | undefined;
  private failedUntil = 0;
  private activeConnect: ActiveConnect | undefined;
  /** `GET /app` slug for Apps configured by hand (`appId` → slug). */
  private fetchedSlug: { readonly appId: string; readonly slug: string } | undefined;
  private readonly cwdRepoCache = new Map<
    string,
    { readonly slug: string | undefined; readonly expiresAt: number }
  >();

  constructor(options: GithubAppServiceOptions) {
    this.getConfigStore = options.getConfigStore;
    this.getSecrets = options.getSecrets;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
    this.webBaseUrl = (options.webBaseUrl ?? DEFAULT_WEB_BASE_URL).replace(/\/+$/, "");
    this.onChange = options.onChange;
    this.openBrowser = options.openBrowser ?? openSystemBrowserUrl;
    this.connectTimeoutMs = options.connectTimeoutMs;
    this.connectAlwaysWaits = options.connectAlwaysWaits ?? false;
  }

  private readConfig(): StoredGithubAppConfig | undefined {
    return parseGithubAppConfig(this.getConfigStore().read().githubApp);
  }

  /** Config usable for tokens: the App is created *and* installed. */
  private readBoundConfig(): BoundGithubAppConfig | undefined {
    const config = this.readConfig();
    return config?.installationId !== undefined ? (config as BoundGithubAppConfig) : undefined;
  }

  /**
   * Installation token for `repoSlug` (`owner/repo`), or for any repository when
   * omitted. `undefined` means "use your fallback credentials".
   */
  async token(repoSlug?: string): Promise<string | undefined> {
    const config = this.readBoundConfig();
    if (!config) return undefined;
    let entry: CachedInstallationToken;
    try {
      entry = await this.ensureToken(config);
    } catch {
      return undefined;
    }
    if (repoSlug && !entry.repositories.has(repoSlug.trim().toLowerCase())) {
      return undefined;
    }
    return entry.token;
  }

  /**
   * Effective bot login (`<slug>[bot]`) when the App is configured and covers
   * `repoSlug` (or any repository when omitted). Avoids rate-limit probes.
   */
  async botLogin(repoSlug?: string): Promise<string | undefined> {
    const config = this.readBoundConfig();
    if (!config) return undefined;
    if (repoSlug) {
      const tok = await this.token(repoSlug);
      if (!tok) return undefined;
    }
    const slug = config.slug ?? (await this.resolveSlug(config));
    return slug ? `${slug}[bot]` : undefined;
  }

  /**
   * `GH_TOKEN`/`GITHUB_TOKEN` overrides for a shell spawned in `cwd`, so `gh`/`git`
   * run by agents use the App quota. Empty when the App is unconfigured or does not
   * cover the repository checked out there (the inherited environment then stays
   * untouched). Called per spawn, so long sessions always get a fresh token.
   */
  async sessionEnv(cwd: string | undefined): Promise<Record<string, string>> {
    if (!cwd || !this.readBoundConfig()) return {};
    const slug = await this.repoSlugForCwd(cwd);
    const token = slug ? await this.token(slug) : undefined;
    return token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {};
  }

  /**
   * Like {@link token} but surfaces why no token is available (CLI `github app token`).
   */
  async issueToken(repoSlug?: string): Promise<string> {
    const config = this.readBoundConfig();
    const hasPrivateKey =
      config !== undefined &&
      (await this.getSecrets()
        .has(GITHUB_APP_PRIVATE_KEY_SECRET_ID)
        .catch(() => false));
    if (!config || !hasPrivateKey) {
      throw new AppError(
        "GITHUB_APP_NOT_CONFIGURED",
        -32000,
        "GitHub App is not configured; run `mira github app connect` first",
      );
    }
    this.failedUntil = 0;
    const entry = await this.ensureToken(config);
    if (repoSlug && !entry.repositories.has(repoSlug.trim().toLowerCase())) {
      throw new AppError(
        "GITHUB_APP_REPO_NOT_INSTALLED",
        -32000,
        `GitHub App installation does not include ${repoSlug.trim()}`,
        { repo: repoSlug.trim() },
      );
    }
    return entry.token;
  }

  async status(): Promise<GithubAppStatus> {
    const hasPrivateKey = await this.getSecrets()
      .has(GITHUB_APP_PRIVATE_KEY_SECRET_ID)
      .catch(() => false);
    const pendingConnect = this.pendingConnect();
    let config = this.readConfig();
    if (!config) {
      return {
        configured: false,
        hasPrivateKey,
        tokenAvailable: false,
        ...(pendingConnect ? { pendingConnect } : {}),
      };
    }
    if (config.installationId === undefined && hasPrivateKey && !pendingConnect) {
      // The setup redirect was missed (browser closed, flow expired): look the installation up.
      config = (await this.findInstallation(config).catch(() => undefined)) ?? config;
    }
    let entry: CachedInstallationToken | undefined;
    let rateLimit: GithubAppRateLimit | undefined;
    if (hasPrivateKey && config.installationId !== undefined) {
      try {
        entry = await this.ensureToken(config as BoundGithubAppConfig);
      } catch {
        entry = undefined;
      }
      if (entry) rateLimit = await this.fetchRateLimit(entry.token).catch(() => undefined);
    }
    const slug = hasPrivateKey ? await this.resolveSlug(config) : config.slug;
    return {
      configured: hasPrivateKey && config.installationId !== undefined,
      appId: config.appId,
      ...(config.installationId !== undefined ? { installationId: config.installationId } : {}),
      ...(slug
        ? {
            slug,
            botLogin: `${slug}[bot]`,
            appSettingsUrl: `${this.webBaseUrl}/settings/apps/${slug}`,
          }
        : {}),
      hasPrivateKey,
      tokenAvailable: entry !== undefined,
      ...(entry
        ? {
            tokenExpiresAt: new Date(entry.expiresAt).toISOString(),
            repositories: [...entry.repositories].sort(),
          }
        : {}),
      ...(rateLimit ? { rateLimit } : {}),
      ...(pendingConnect ? { pendingConnect } : {}),
      ...(!entry && this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * Starts the in-app connect flow: a loopback page that registers a new App from
   * a manifest (`create`), or installs the already-created App (`install`). Returns
   * at once with the URL to open; completion is announced through `onChange`
   * unless `wait` is set. Only one flow runs at a time; a new call replaces it.
   */
  async connect(input: GithubAppConnectInput = {}): Promise<GithubAppConnectResult> {
    this.activeConnect?.session.close("cancelled");
    const config = this.readConfig();
    const hasPrivateKey = await this.getSecrets()
      .has(GITHUB_APP_PRIVATE_KEY_SECRET_ID)
      .catch(() => false);
    const existing = config && hasPrivateKey ? config : undefined;
    const mode: GithubAppConnectMode = existing ? "install" : "create";
    let appSlug: string | undefined;
    let name = "";
    if (existing) {
      appSlug = await this.resolveSlug(existing);
      if (!appSlug) {
        throw new AppError(
          "GITHUB_APP_SLUG_UNKNOWN",
          -32000,
          "Cannot look up the GitHub App to install; check the App ID and private key, or clear the App and connect again",
        );
      }
    } else {
      name = input.name?.trim() || `Mira ${os.userInfo().username}`;
      if (name.length > GITHUB_APP_NAME_MAX_LENGTH) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `GitHub App name must be at most ${GITHUB_APP_NAME_MAX_LENGTH} characters`,
        );
      }
    }

    let resolveDone!: (value: { outcome: GithubAppConnectCloseReason; error?: string }) => void;
    // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
    const done = new Promise<{ outcome: GithubAppConnectCloseReason; error?: string }>(
      (resolve) => {
        resolveDone = resolve;
      },
    );
    const installUrl = (slug: string, state: string) =>
      `${this.webBaseUrl}/apps/${encodeURIComponent(slug)}/installations/new?state=${state}`;
    const session = await GithubAppConnectSession.start({
      ...(existing?.callbackPort ? { preferredPort: existing.callbackPort } : {}),
      ...(this.connectTimeoutMs !== undefined ? { timeoutMs: this.connectTimeoutMs } : {}),
      now: this.now,
      start: (s) =>
        appSlug
          ? { redirect: installUrl(appSlug, s.state) }
          : {
              html: manifestFormPage(
                `${this.webBaseUrl}/settings/apps/new?state=${s.state}`,
                buildGithubAppManifest(name, s.baseUrl),
              ),
            },
      ...(existing
        ? {}
        : {
            onCreated: async (code: string) => {
              const created = await this.convertManifest(code);
              // The key is only downloadable now: keep it (and the App id) before installing.
              await this.getSecrets().set(
                GITHUB_APP_PRIVATE_KEY_SECRET_ID,
                Buffer.from(created.pem, "utf8").toString("base64"),
              );
              this.getConfigStore().update((cfg) => ({
                ...cfg,
                githubApp: {
                  appId: created.appId,
                  slug: created.slug,
                  callbackPort: session.listeningPort,
                },
              }));
              this.resetCache();
              appSlug = created.slug;
              this.onChange?.({ connect: { outcome: "created" } });
              return installUrl(created.slug, session.state);
            },
          }),
      onInstalled: async (installationId) => {
        const current = this.readConfig();
        if (!current) throw new Error("GitHub App configuration disappeared during connect");
        this.getConfigStore().update((cfg) => ({
          ...cfg,
          githubApp: { ...current, installationId },
        }));
        this.resetCache();
      },
      onClosed: (outcome, error) => {
        if (this.activeConnect?.session === session) this.activeConnect = undefined;
        resolveDone({ outcome, ...(error ? { error } : {}) });
        this.onChange?.({ connect: { outcome, ...(error ? { error } : {}) } });
      },
    });
    this.activeConnect = { session, mode, done };
    const result = {
      mode,
      url: session.startUrl,
      port: session.listeningPort,
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
    if (input.openBrowser !== false) await this.openBrowser(session.startUrl);
    if (!input.wait && !this.connectAlwaysWaits) return result;
    return { ...result, ...(await done) };
  }

  private pendingConnect(): GithubAppPendingConnect | undefined {
    const active = this.activeConnect;
    if (!active || active.session.isClosed) return undefined;
    return {
      mode: active.mode,
      url: active.session.startUrl,
      expiresAt: new Date(active.session.expiresAt).toISOString(),
    };
  }

  /** Stops any pending connect flow (Core shutdown). */
  dispose(): void {
    this.activeConnect?.session.close("cancelled");
  }

  async configure(input: GithubAppConfigureInput): Promise<GithubAppStatus> {
    const current = this.readConfig();
    const appId = input.appId?.trim() || current?.appId;
    const installationId = input.installationId ?? current?.installationId;
    const nextConfig = parseGithubAppConfig({
      appId,
      installationId,
      // Slug and callback port describe the current App only.
      ...(appId === current?.appId ? { slug: current?.slug, callbackPort: current?.callbackPort } : {}),
    });
    if (!nextConfig?.installationId) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "GitHub App needs a valid appId and a positive integer installationId",
      );
    }

    let pem: string | undefined;
    if (input.privateKeyFile !== undefined) {
      const file = expandHomePath(input.privateKeyFile.trim());
      try {
        pem = fs.readFileSync(file, "utf8");
      } catch (err) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Cannot read private key file ${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else if (input.privateKey !== undefined) {
      pem = input.privateKey;
    }

    const secrets = this.getSecrets();
    if (pem !== undefined) {
      const trimmedPem = pem.trim();
      parsePrivateKey(trimmedPem);
      // Stored base64 so the multi-line PEM survives the keychain CLI as one value.
      await secrets.set(
        GITHUB_APP_PRIVATE_KEY_SECRET_ID,
        Buffer.from(trimmedPem, "utf8").toString("base64"),
      );
    } else if (!(await secrets.has(GITHUB_APP_PRIVATE_KEY_SECRET_ID))) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "GitHub App private key is required (privateKeyFile or privateKey)",
      );
    }

    this.getConfigStore().update((cfg) => ({ ...cfg, githubApp: nextConfig }));
    this.resetCache();
    this.onChange?.({});
    return this.status();
  }

  async clear(): Promise<GithubAppStatus> {
    this.activeConnect?.session.close("cancelled");
    this.getConfigStore().update((cfg) => {
      const { githubApp: _removed, ...rest } = cfg;
      return rest;
    });
    await this.getSecrets().delete(GITHUB_APP_PRIVATE_KEY_SECRET_ID);
    this.resetCache();
    this.onChange?.({});
    return this.status();
  }

  private resetCache(): void {
    this.cached = undefined;
    this.inflight = undefined;
    this.lastError = undefined;
    this.failedUntil = 0;
    this.fetchedSlug = undefined;
  }

  private async appJwt(appId: string): Promise<string> {
    const stored = await this.getSecrets().get(GITHUB_APP_PRIVATE_KEY_SECRET_ID);
    if (!stored) {
      throw new Error("GitHub App private key is missing from the keychain");
    }
    return createGithubAppJwt(appId, parsePrivateKey(decodeStoredKey(stored)), this.now());
  }

  /** Stored slug, else `GET /app` (cached) for Apps configured by hand. */
  private async resolveSlug(config: StoredGithubAppConfig): Promise<string | undefined> {
    if (config.slug) return config.slug;
    if (this.fetchedSlug?.appId === config.appId) return this.fetchedSlug.slug;
    try {
      const res = await this.request("/app", {
        method: "GET",
        authorization: `Bearer ${await this.appJwt(config.appId)}`,
      });
      const body = (await res.json()) as { slug?: unknown };
      if (typeof body.slug !== "string" || !body.slug) return undefined;
      this.fetchedSlug = { appId: config.appId, slug: body.slug };
      return body.slug;
    } catch {
      return undefined;
    }
  }

  /** Binds the first installation of a created-but-unbound App; `undefined` when none yet. */
  private async findInstallation(
    config: StoredGithubAppConfig,
  ): Promise<StoredGithubAppConfig | undefined> {
    const res = await this.request("/app/installations?per_page=1", {
      method: "GET",
      authorization: `Bearer ${await this.appJwt(config.appId)}`,
    });
    const body = (await res.json()) as readonly { id?: unknown }[];
    const id = Array.isArray(body) ? body[0]?.id : undefined;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
    const next = { ...config, installationId: id };
    this.getConfigStore().update((cfg) => ({ ...cfg, githubApp: next }));
    this.resetCache();
    return next;
  }

  /** `GET /rate_limit` does not count against the quota. */
  private async fetchRateLimit(token: string): Promise<GithubAppRateLimit | undefined> {
    const res = await this.request("/rate_limit", { method: "GET", authorization: `token ${token}` });
    const body = (await res.json()) as {
      resources?: { core?: { limit?: unknown; remaining?: unknown; reset?: unknown } };
    };
    const core = body.resources?.core;
    if (
      typeof core?.limit !== "number" ||
      typeof core.remaining !== "number" ||
      typeof core.reset !== "number"
    ) {
      return undefined;
    }
    return {
      limit: core.limit,
      remaining: core.remaining,
      resetAt: new Date(core.reset * 1000).toISOString(),
    };
  }

  /** Exchanges a manifest code for the new App's credentials (unauthenticated endpoint). */
  private async convertManifest(
    code: string,
  ): Promise<{ readonly appId: string; readonly slug: string; readonly pem: string }> {
    let res: Response;
    try {
      res = await this.request(`/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: "POST",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        message.includes("HTTP 422")
          ? `GitHub refused to create the App; its name may already be taken by an App, user or organization. ${message}`
          : message,
      );
    }
    const body = (await res.json()) as { id?: unknown; slug?: unknown; pem?: unknown };
    const appId = typeof body.id === "number" ? String(body.id) : "";
    const slug = typeof body.slug === "string" ? body.slug : "";
    const pem = typeof body.pem === "string" ? body.pem.trim() : "";
    if (!appId || !slug || !pem) {
      throw new Error("GitHub returned an incomplete App manifest conversion response");
    }
    parsePrivateKey(pem);
    return { appId, slug, pem };
  }

  private async ensureToken(
    config: BoundGithubAppConfig,
  ): Promise<CachedInstallationToken> {
    const identity = `${config.appId}:${config.installationId}`;
    const now = this.now();
    const cached = this.cached;
    if (
      cached &&
      cached.identity === identity &&
      cached.expiresAt - now > GITHUB_APP_TOKEN_REFRESH_MARGIN_MS
    ) {
      return cached;
    }
    if (now < this.failedUntil) {
      throw new Error(this.lastError ?? "GitHub App token issuance failed");
    }
    if (!this.inflight) {
      const pending = this.issue(config, identity)
        .then((entry) => {
          if (this.inflight === pending) {
            this.cached = entry;
            this.lastError = undefined;
            this.failedUntil = 0;
          }
          return entry;
        })
        .catch((err: unknown) => {
          if (this.inflight === pending) {
            this.lastError = err instanceof Error ? err.message : String(err);
            this.failedUntil = this.now() + FAILURE_BACKOFF_MS;
          }
          throw err;
        })
        .finally(() => {
          if (this.inflight === pending) this.inflight = undefined;
        });
      this.inflight = pending;
    }
    return this.inflight;
  }

  private async issue(
    config: BoundGithubAppConfig,
    identity: string,
  ): Promise<CachedInstallationToken> {
    const jwt = await this.appJwt(config.appId);
    const res = await this.request(
      `/app/installations/${config.installationId}/access_tokens`,
      { method: "POST", authorization: `Bearer ${jwt}` },
    );
    const body = (await res.json()) as { token?: unknown; expires_at?: unknown };
    const token = typeof body.token === "string" ? body.token : "";
    const expiresAt =
      typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
    if (!token || !Number.isFinite(expiresAt)) {
      throw new Error("GitHub returned an invalid installation token response");
    }
    const repositories = await this.listRepositories(token);
    return { identity, token, expiresAt, repositories };
  }

  private async listRepositories(token: string): Promise<ReadonlySet<string>> {
    const slugs = new Set<string>();
    for (let page = 1; page <= MAX_REPOSITORY_PAGES; page++) {
      const res = await this.request(
        `/installation/repositories?per_page=100&page=${page}`,
        { method: "GET", authorization: `token ${token}` },
      );
      const body = (await res.json()) as {
        total_count?: unknown;
        repositories?: readonly { full_name?: unknown }[];
      };
      const repos = Array.isArray(body.repositories) ? body.repositories : [];
      for (const repo of repos) {
        if (typeof repo.full_name === "string") slugs.add(repo.full_name.toLowerCase());
      }
      const total = typeof body.total_count === "number" ? body.total_count : 0;
      if (repos.length < 100 || slugs.size >= total) break;
    }
    return slugs;
  }

  private async request(
    pathAndQuery: string,
    init: { readonly method: "GET" | "POST"; readonly authorization?: string },
  ): Promise<Response> {
    const res = await this.fetchImpl(`${this.apiBaseUrl}${pathAndQuery}`, {
      method: init.method,
      headers: {
        Accept: "application/vnd.github+json",
        ...(init.authorization ? { Authorization: init.authorization } : {}),
        "User-Agent": "mira-github-app",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(
        `GitHub App request ${init.method} ${pathAndQuery.split("?")[0]} failed: HTTP ${res.status}${detail ? ` ${detail}` : ""}`,
      );
    }
    return res;
  }

  private async repoSlugForCwd(cwd: string): Promise<string | undefined> {
    const now = this.now();
    const hit = this.cwdRepoCache.get(cwd);
    if (hit && hit.expiresAt > now) return hit.slug;
    let slug: string | undefined;
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["config", "--get", "remote.origin.url"],
        { cwd, timeout: 5_000 },
      );
      slug = parseGithubRemoteSlug(stdout);
    } catch {
      slug = undefined;
    }
    this.cwdRepoCache.set(cwd, { slug, expiresAt: now + CWD_REPO_CACHE_MS });
    return slug;
  }
}
