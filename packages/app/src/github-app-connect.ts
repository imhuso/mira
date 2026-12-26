import { randomBytes, timingSafeEqual } from "node:crypto";
import * as http from "node:http";

/** A connect attempt (and its local callback server) lives at most this long. */
export const GITHUB_APP_CONNECT_TIMEOUT_MS = 10 * 60_000;
/** GitHub rejects App names longer than this. */
export const GITHUB_APP_NAME_MAX_LENGTH = 34;

const CALLBACK_HOST = "127.0.0.1";

export type GithubAppConnectCloseReason = "completed" | "expired" | "cancelled" | "failed";

/** What `/start` answers with: an HTML page (manifest auto-submit) or a redirect. */
export type GithubAppConnectStartResponse =
  | { readonly html: string }
  | { readonly redirect: string };

export interface GithubAppConnectSessionOptions {
  /** Port to try first (the one an existing App's setup URL points at); falls back to a random port. */
  readonly preferredPort?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  /** Builds the `/start` response once the server knows its own base URL. */
  readonly start: (session: GithubAppConnectSession) => GithubAppConnectStartResponse;
  /** `/created?code=`: exchanges the manifest code; resolves to the URL the browser goes to next. */
  readonly onCreated?: (code: string) => Promise<string>;
  /** `/installed?installation_id=`: binds the installation. */
  readonly onInstalled: (installationId: number) => Promise<void>;
  readonly onClosed: (reason: GithubAppConnectCloseReason, error?: string) => void;
}

/** Fields of the App manifest Mira registers. */
export function buildGithubAppManifest(name: string, callbackBaseUrl: string): Record<string, unknown> {
  return {
    name,
    url: "https://github.com/imhuso/mira",
    hook_attributes: { active: false },
    redirect_url: `${callbackBaseUrl}/created`,
    setup_url: `${callbackBaseUrl}/installed`,
    public: false,
    default_permissions: {
      issues: "write",
      pull_requests: "write",
      contents: "write",
      metadata: "read",
      checks: "read",
      statuses: "read",
    },
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Page that auto-submits the manifest form to GitHub's "new App" endpoint. */
export function manifestFormPage(action: string, manifest: Record<string, unknown>): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Mira · GitHub App</title></head>
<body style="font:14px -apple-system,system-ui,sans-serif;padding:48px;color:#333">
<p>正在前往 GitHub 创建 App… / Redirecting to GitHub…</p>
<form id="f" method="post" action="${escapeHtml(action)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<noscript><button type="submit">Continue</button></noscript>
</form>
<script>document.getElementById("f").submit();</script>
</body></html>`;
}

function resultPage(ok: boolean, detail?: string): string {
  const title = ok
    ? "GitHub App 已连接，可以关闭此页面并回到 Mira。<br>GitHub App connected. You can close this page and return to Mira."
    : "连接 GitHub App 失败，请回到 Mira 重试。<br>Connecting the GitHub App failed. Return to Mira and try again.";
  return `<!doctype html><html><head><meta charset="utf-8"><title>Mira · GitHub App</title></head>
<body style="font:14px -apple-system,system-ui,sans-serif;padding:48px;color:#333">
<p>${title}</p>${detail ? `<p style="color:#888">${escapeHtml(detail)}</p>` : ""}
</body></html>`;
}

function stateMatches(expected: string, actual: string | null): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One-shot loopback HTTP server for the GitHub App manifest / installation
 * callbacks. Every route requires the per-attempt random `state` (CSRF guard);
 * the server closes itself on completion, failure, or after the timeout.
 */
export class GithubAppConnectSession {
  readonly state = randomBytes(16).toString("hex");
  readonly expiresAt: number;
  private readonly server: http.Server;
  private readonly options: GithubAppConnectSessionOptions;
  private readonly timer: ReturnType<typeof setTimeout>;
  private port = 0;
  private closed = false;
  private busy = false;

  private constructor(options: GithubAppConnectSessionOptions) {
    this.options = options;
    const timeoutMs = options.timeoutMs ?? GITHUB_APP_CONNECT_TIMEOUT_MS;
    this.expiresAt = (options.now ?? Date.now)() + timeoutMs;
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    this.timer = setTimeout(() => this.close("expired"), timeoutMs);
    this.timer.unref?.();
  }

  static async start(options: GithubAppConnectSessionOptions): Promise<GithubAppConnectSession> {
    const session = new GithubAppConnectSession(options);
    try {
      session.port = await session.listen(options.preferredPort);
    } catch (err) {
      clearTimeout(session.timer);
      session.closed = true;
      throw err;
    }
    return session;
  }

  get baseUrl(): string {
    return `http://${CALLBACK_HOST}:${this.port}`;
  }

  get listeningPort(): number {
    return this.port;
  }

  /** URL the user opens to begin (served by this session). */
  get startUrl(): string {
    return `${this.baseUrl}/start?state=${this.state}`;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(reason: GithubAppConnectCloseReason, error?: string): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    // Idle keep-alive sockets only: an in-flight final page still reaches the browser.
    this.server.close();
    this.server.closeIdleConnections();
    this.options.onClosed(reason, error);
  }

  private async listen(preferredPort: number | undefined): Promise<number> {
    if (preferredPort) {
      try {
        return await this.listenOn(preferredPort);
      } catch {
        // Port taken: fall back to a random one (setup URL redirects then miss; callers poll).
      }
    }
    return this.listenOn(0);
  }

  private listenOn(port: number): Promise<number> {
    // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
    return new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const address = this.server.address();
        resolve(typeof address === "object" && address ? address.port : port);
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(port, CALLBACK_HOST);
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.baseUrl);
    const send = (status: number, body: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        ...headers,
      });
      res.end(body);
    };
    if (req.method !== "GET" || this.closed) {
      send(404, resultPage(false));
      return;
    }
    if (!["/start", "/created", "/installed"].includes(url.pathname)) {
      send(404, resultPage(false));
      return;
    }
    if (!stateMatches(this.state, url.searchParams.get("state"))) {
      send(403, resultPage(false, "Invalid or expired state"));
      return;
    }

    if (url.pathname === "/start") {
      const response = this.options.start(this);
      if ("redirect" in response) send(302, "", { Location: response.redirect });
      else send(200, response.html);
      return;
    }

    // A browser may retry a callback; only the first one does the work.
    if (this.busy) {
      send(409, resultPage(false, "Already in progress"));
      return;
    }

    if (url.pathname === "/created") {
      const code = url.searchParams.get("code");
      if (!this.options.onCreated || !code) {
        send(400, resultPage(false, "Missing code"));
        return;
      }
      this.busy = true;
      try {
        const next = await this.options.onCreated(code);
        send(302, "", { Location: next });
      } catch (err) {
        const message = errorMessage(err);
        send(502, resultPage(false, message));
        this.close("failed", message);
      } finally {
        this.busy = false;
      }
      return;
    }

    const installationId = Number(url.searchParams.get("installation_id"));
    if (!Number.isSafeInteger(installationId) || installationId <= 0) {
      send(400, resultPage(false, "Missing installation_id"));
      return;
    }
    this.busy = true;
    try {
      await this.options.onInstalled(installationId);
      send(200, resultPage(true));
      this.close("completed");
    } catch (err) {
      const message = errorMessage(err);
      send(502, resultPage(false, message));
      this.close("failed", message);
    } finally {
      this.busy = false;
    }
  }
}
