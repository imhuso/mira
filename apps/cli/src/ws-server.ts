import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  AppError,
  extractCanonicalOpenDoneRoute,
  extractCanonicalOpenRoute,
  formatHostForUrl,
  validateAndResolveRemoteBind,
  verifyDeepLinkRouteSignature,
  type CoreRpcRouter,
  type JsonRpcNotification,
  type RemoteListenerRuntimeState,
} from "@mira/app";
import type { CallerContext, RemoteAccessConfig } from "@mira/ui-api";
import { WebSocket, WebSocketServer } from "ws";
import { serveArtifactFrame } from "./artifact-frame.ts";
import { resolveDesktopDistDir, serveDesktopStatic } from "./desktop-static.ts";

const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024; // 16 MiB
export { DEFAULT_MAX_PAYLOAD };
const MAX_PAIR_HTTP_BODY_BYTES = 16 * 1024;
const MAX_WS_TOOL_OUTPUT_CHARS = 65_536;
let openDoneRedirectSeq = 0;

/**
 * Per-WebSocket focused session set registered via `events.setFocus`.
 * Sockets that never invoke `events.setFocus` (e.g. CLI commands, smoke tests)
 * have `undefined` here and continue receiving 100% of events unchanged.
 */
const clientFocusedSessions = new WeakMap<WebSocket, ReadonlySet<string>>();

function tryHandleFocusRpc(ws: WebSocket, parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const msg = parsed as {
    readonly id?: unknown;
    readonly method?: unknown;
    readonly params?: { readonly sessionIds?: unknown } | null;
  };
  if (msg.method !== "events.setFocus") {
    return false;
  }
  const rawIds = msg.params?.sessionIds;
  if (rawIds === null) {
    clientFocusedSessions.delete(ws);
  } else if (Array.isArray(rawIds)) {
    const next = new Set<string>();
    for (const item of rawIds) {
      if (typeof item === "string" && item.length > 0) {
        next.add(item);
      }
    }
    clientFocusedSessions.set(ws, next);
  }
  if (msg.id !== undefined && ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { ok: true },
      }),
    );
  }
  return true;
}

function shouldDeliverEventToSocket(
  ws: WebSocket,
  topic: string,
  sessionId: string | undefined,
  sessionEventType: string | undefined,
): boolean {
  if (!sessionId) {
    return true;
  }
  const focused = clientFocusedSessions.get(ws);
  if (!focused) {
    return true;
  }
  if (focused.has(sessionId)) {
    return true;
  }
  if (topic === "session.event") {
    return (
      sessionEventType === "approval.request" ||
      sessionEventType === "turn.end" ||
      sessionEventType === "retry.start" ||
      sessionEventType === "retry.end"
    );
  }
  if (topic === "status.changed" || topic === "session.user_prompt") {
    return false;
  }
  return true;
}

function truncateLargeToolOutputForBroadcast<T extends { readonly topic: string; readonly payload?: unknown }>(
  event: T,
): T {
  if (event.topic !== "session.event" || !event.payload || typeof event.payload !== "object") {
    return event;
  }
  const payload = event.payload as {
    readonly sessionId?: unknown;
    readonly event?: Record<string, unknown>;
  };
  const inner = payload.event;
  if (
    !inner ||
    (inner.type !== "tool.end" && inner.type !== "tool.update") ||
    inner.output === undefined ||
    inner.output === null
  ) {
    return event;
  }
  const out = inner.output;
  if (typeof out === "string") {
    if (out.length <= MAX_WS_TOOL_OUTPUT_CHARS) {
      return event;
    }
    return {
      ...event,
      payload: {
        ...payload,
        event: {
          ...inner,
          output: `${out.slice(0, MAX_WS_TOOL_OUTPUT_CHARS)}\n… [truncated ${out.length - MAX_WS_TOOL_OUTPUT_CHARS} chars]`,
        },
      },
    };
  }
  if (typeof out === "object" && !Array.isArray(out)) {
    const rec = out as Record<string, unknown>;
    let mutated: Record<string, unknown> | null = null;
    for (const key of ["content", "stdout", "stderr", "text", "output"] as const) {
      const val = rec[key];
      if (typeof val === "string" && val.length > MAX_WS_TOOL_OUTPUT_CHARS) {
        if (!mutated) mutated = { ...rec };
        mutated[key] = `${val.slice(0, MAX_WS_TOOL_OUTPUT_CHARS)}\n… [truncated ${val.length - MAX_WS_TOOL_OUTPUT_CHARS} chars]`;
      }
    }
    if (mutated) {
      return {
        ...event,
        payload: {
          ...payload,
          event: {
            ...inner,
            output: mutated,
          },
        },
      };
    }
  }
  return event;
}

export interface CoreWsServerOptions {
  readonly host?: string;
  readonly port?: number;
  /** Preferred fixed port to try first, falling back to `0` if already in use. */
  readonly preferredPort?: number;
  readonly token?: string;
  readonly jumpSecret?: string;
  readonly maxPayload?: number;
  readonly allowedOrigins?: readonly string[];
  /** Optional explicit initial remote listener override (defaults to `router.devices.getRemoteConfig()`). */
  readonly remote?: Partial<RemoteAccessConfig>;
}

export interface RunningCoreServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly jumpSecret: string;
  getRemoteState(): RemoteListenerRuntimeState;
  close(): Promise<void>;
}

const DEFAULT_ORIGIN_PATTERNS: readonly RegExp[] = [
  // Desktop windows of releases up to v0.1.8 stay connected while they update to this Core.
  /^tauri:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/,
  /^https?:\/\/tauri\.localhost(?::\d+)?$/,
  /^mira-app:\/\/localhost$/,
  /^https?:\/\/localhost(?::\d+)?$/,
  /^https?:\/\/127\.0\.0\.1(?::\d+)?$/,
  /^https?:\/\/\[::1\](?::\d+)?$/,
];

export function buildRemoteSelfOrigin(host: string, port: number): string {
  return `http://${formatHostForUrl(host)}:${port}`;
}

export function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export function isAllowedOrigin(
  origin: string | undefined,
  extraAllowed?: readonly string[],
): boolean {
  // Non-browser clients (CLI, native iOS App) do not send an Origin header; they
  // are authenticated via bearer token (or single-use pairing code).
  if (origin === undefined) {
    return true;
  }
  if (extraAllowed?.includes(origin)) {
    return true;
  }
  return DEFAULT_ORIGIN_PATTERNS.some((pattern) => pattern.test(origin));
}

function extractToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) {
      return match[1];
    }
  }
  if (req.url) {
    try {
      const parsed = new URL(req.url, "http://127.0.0.1");
      const queryToken = parsed.searchParams.get("token");
      if (queryToken) {
        return queryToken;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function extractPairCode(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Pair\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  if (req.url) {
    try {
      const parsed = new URL(req.url, "http://127.0.0.1");
      const code = parsed.searchParams.get("pairCode");
      if (code) {
        return code.trim();
      }
    } catch {
      return null;
    }
  }
  return null;
}

function verifyToken(provided: string | null, expected: string): boolean {
  if (!provided) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function rejectUpgrade(
  socket: import("node:stream").Duplex,
  statusCode: number,
  reason: string,
): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}`,
  );
  socket.destroy();
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("Expected JSON object body"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        reject(err instanceof Error ? err : new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const JUMP_PAGE_TEXT = {
  en: {
    reopen: "Open in Mira again",
    openWithProtocol: "Open with mira://",
    badLinkTitle: "Can't read this link",
    badLinkDetail: "The link path is malformed.",
    badSignatureTitle: "Link signature is invalid",
    badSignatureDetail:
      "The link's signature is invalid or has expired. Generate a new link from the Mira app or CLI.",
    badTargetTitle: "Link target is invalid",
    opened: (label?: string) => (label ? `Opened "${label}" in Mira` : "Opened in Mira"),
    openedDetail: (closeKey: string) =>
      `The desktop window is now showing it. Return to your conversation, use the button below to jump there again, or press ${closeKey} to close this page.`,
  },
  "zh-CN": {
    reopen: "再次在 Mira 中打开",
    openWithProtocol: "使用 mira:// 协议打开",
    badLinkTitle: "无法解析跳转链接",
    badLinkDetail: "链接路径格式不正确。",
    badSignatureTitle: "本地跳转签名无效",
    badSignatureDetail:
      "链接签名校验未通过或已过期，请从 Mira 应用或 CLI 重新生成跳转链接。",
    badTargetTitle: "跳转目标无效",
    opened: (label?: string) => `已在 Mira 中打开${label ? `「${label}」` : "目标视图"}`,
    openedDetail: (closeKey: string) =>
      `桌面窗口已切换至对应位置。你可直接回到对话再次点击链接，或点击下方按钮重新定位，也可按 ${closeKey} 关闭此页。`,
  },
} as const;

type JumpPageLanguage = keyof typeof JUMP_PAGE_TEXT;

function renderOpenJumpHtml(params: {
  readonly lang: JumpPageLanguage;
  readonly ok: boolean;
  readonly title: string;
  readonly detail: string;
  readonly detailHtml?: string;
  readonly reopenPath?: string;
  readonly miraUri?: string;
}): string {
  const text = JUMP_PAGE_TEXT[params.lang];
  const safeTitle = escapeHtml(params.title);
  const detailContent = params.detailHtml ?? escapeHtml(params.detail);
  const safeReopenPath = params.reopenPath ? escapeHtml(params.reopenPath) : "";
  const safeUri = params.miraUri ? escapeHtml(params.miraUri) : "";
  const autoCloseScript = params.ok
    ? `<script>(function(){var isMac=/Mac|iPhone|iPad|iPod/i.test(navigator.platform||navigator.userAgent||"");var k=document.getElementById("close-key");if(k)k.textContent=isMac?"⌘W":"Ctrl+W";var closeSelf=function(){try{window.close();}catch(e){}};try{if(typeof BroadcastChannel==="function"){var id=String(Date.now())+"-"+Math.random();var bc=new BroadcastChannel("mira-open-jump");bc.postMessage({id:id});bc.onmessage=function(ev){if(ev&&ev.data&&ev.data.id!==id){closeSelf();}};}}catch(e){}closeSelf();setTimeout(closeSelf,80);})();</script>`
    : "";
  const miraIconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="100 100 824 824"><defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#f3efe9"/></linearGradient><linearGradient id="st" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e8906f"/><stop offset="1" stop-color="#c8623f"/></linearGradient><radialGradient id="gl" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#d97757" stop-opacity=".22"/><stop offset="1" stop-color="#d97757" stop-opacity="0"/></radialGradient></defs><rect x="100" y="100" width="824" height="824" rx="186" fill="url(#bg)"/><rect x="108" y="108" width="808" height="808" rx="178" fill="none" stroke="#000" stroke-opacity=".08" stroke-width="16"/><circle cx="618" cy="414" r="250" fill="url(#gl)"/><path d="M330 694 C340 560 420 460 540 430" fill="none" stroke="#1d1d1f" stroke-opacity=".28" stroke-width="20" stroke-linecap="round" stroke-dasharray="0.1 46"/><circle cx="330" cy="694" r="44" fill="#1d1d1f"/><path d="M618 218 C641.52 390.48 641.52 390.48 814 414 C641.52 437.52 641.52 437.52 618 610 C594.48 437.52 594.48 437.52 422 414 C594.48 390.48 594.48 390.48 618 218 Z" fill="url(#st)"/></svg>`;
  const miraFaviconHref = `data:image/svg+xml,${encodeURIComponent(miraIconSvg)}`;
  const statusIcon = params.ok
    ? `<span class="icon ok" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M3.5 8.5L6.5 11.5L12.5 4.75" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`
    : `<span class="icon err" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 4.75V8.5M8 11.25H8.007" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg></span>`;
  const buttonHtml = safeReopenPath
    ? `<a class="btn" href="${safeReopenPath}">${text.reopen}</a>`
    : safeUri
      ? `<a class="btn" href="${safeUri}">${text.openWithProtocol}</a>`
      : "";
  const codeHtml = safeUri ? `<code>${safeUri}</code>` : "";
  const actionHtml =
    buttonHtml || codeHtml
      ? `<div class="actions">${buttonHtml}${codeHtml}</div>`
      : "";
  return `<!doctype html>
<html lang="${params.lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<link rel="icon" type="image/svg+xml" href="${miraFaviconHref}" />
<title>${safeTitle} · Mira</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: light-dark(#f7f7f8, #111214); color: light-dark(#18181b, #ececef);
  }
  .card {
    max-width: 440px; width: calc(100% - 32px); padding: 20px 22px;
    border-radius: 12px; border: 1px solid light-dark(#e4e4e7, #27272a);
    background: light-dark(#ffffff, #18191c);
  }
  .brand { display: flex; align-items: center; gap: 7px; margin-bottom: 12px; font-size: 12.5px; font-weight: 500; color: light-dark(#52525b, #a1a1aa); }
  .brand svg { width: 20px; height: 20px; flex: 0 0 auto; display: block; }
  .header { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .icon {
    width: 22px; height: 22px; border-radius: 6px; flex: 0 0 auto;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .icon.ok {
    background: light-dark(#ecfdf5, rgba(16, 185, 129, 0.14));
    color: light-dark(#059669, #34d399);
  }
  .icon.err {
    background: light-dark(#fef2f2, rgba(239, 68, 68, 0.14));
    color: light-dark(#dc2626, #f87171);
  }
  h1 { margin: 0; font-size: 15px; font-weight: 500; }
  p { margin: 0; color: light-dark(#52525b, #a1a1aa); }
  kbd {
    display: inline-block; padding: 0 5px; margin: 0 2px;
    font: 11.5px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace;
    border-radius: 5px; border: 1px solid light-dark(#d4d4d8, #3f3f46);
    background: light-dark(#f4f4f5, #232428); color: light-dark(#27272a, #e4e4e7);
  }
  .actions { margin-top: 14px; display: flex; flex-direction: column; gap: 8px; }
  .btn {
    display: inline-block; align-self: flex-start; padding: 6px 12px;
    border-radius: 8px; text-decoration: none; font-weight: 500;
    border: 1px solid light-dark(#d4d4d8, #3f3f46);
    color: inherit; background: light-dark(#f4f4f5, #232428);
    transition: background-color 120ms ease;
  }
  .btn:hover { background: light-dark(#e4e4e7, #2c2d33); }
  code {
    font-size: 12px; padding: 6px 8px; border-radius: 6px; word-break: break-all;
    background: light-dark(#f4f4f5, #121316); color: light-dark(#3f3f46, #a1a1aa);
  }
</style>
</head>
<body>
  <main class="card">
    <div class="brand">${miraIconSvg}<span>Mira</span></div>
    <div class="header">${statusIcon}<h1>${safeTitle}</h1></div>
    <p>${detailContent}</p>
    ${actionHtml}
  </main>
  ${autoCloseScript}
</body>
</html>`;
}

class RemoteWsListenerController {
  private readonly router: CoreRpcRouter;
  private readonly maxPayload: number;
  private readonly allowedOrigins?: readonly string[];
  private readonly desktopDistDir: string | null;
  private httpServer: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private listeningHost: string | null = null;
  private listeningPort: number | null = null;
  private lastError: string | undefined;
  private applyConfigChain: Promise<unknown> = Promise.resolve();
  private readonly authenticatedClients = new Set<WebSocket>();
  private readonly allClients = new Set<WebSocket>();
  private readonly socketsByDevice = new Map<string, Set<WebSocket>>();

  constructor(params: {
    readonly router: CoreRpcRouter;
    readonly maxPayload: number;
    readonly allowedOrigins?: readonly string[];
    /** Override for the `/app/*` static root (`null` disables it). */
    readonly desktopDistDir?: string | null;
  }) {
    this.router = params.router;
    this.maxPayload = params.maxPayload;
    this.allowedOrigins = params.allowedOrigins;
    this.desktopDistDir =
      params.desktopDistDir === undefined
        ? resolveDesktopDistDir()
        : params.desktopDistDir;
  }

  getState(): RemoteListenerRuntimeState {
    return {
      listening: this.httpServer !== null && this.listeningPort !== null,
      host: this.listeningHost,
      port: this.listeningPort,
      connectedDeviceIds: [...this.socketsByDevice.keys()],
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  hasAuthenticatedClients(): boolean {
    return this.authenticatedClients.size > 0;
  }

  broadcastSerializedEvent(
    getSerialized: () => string,
    droppable = false,
    filterMeta?: {
      readonly topic: string;
      readonly sessionId: string | undefined;
      readonly sessionEventType: string | undefined;
    },
  ): void {
    const maxBuffered = 4 * 1024 * 1024;
    for (const client of this.authenticatedClients) {
      if (client.readyState === WebSocket.OPEN) {
        if (droppable && client.bufferedAmount > maxBuffered) {
          continue;
        }
        if (
          filterMeta &&
          !shouldDeliverEventToSocket(
            client,
            filterMeta.topic,
            filterMeta.sessionId,
            filterMeta.sessionEventType,
          )
        ) {
          continue;
        }
        client.send(getSerialized());
      }
    }
  }

  disconnectDevice(deviceId: string): void {
    const sockets = this.socketsByDevice.get(deviceId);
    if (!sockets) return;
    this.socketsByDevice.delete(deviceId);
    for (const ws of sockets) {
      this.authenticatedClients.delete(ws);
      try {
        ws.close(4001, "Device revoked");
      } catch {
        ws.terminate();
      }
    }
    this.router.devices.notifyConnectionsChanged();
  }

  applyConfig(config: RemoteAccessConfig): Promise<RemoteListenerRuntimeState> {
    const run = this.applyConfigChain.then(
      () => this.runApplyConfig(config),
      () => this.runApplyConfig(config),
    );
    this.applyConfigChain = run.catch(() => {});
    return run;
  }

  private async runApplyConfig(
    config: RemoteAccessConfig,
  ): Promise<RemoteListenerRuntimeState> {
    if (!config.enabled) {
      await this.stop();
      this.lastError = undefined;
      return this.getState();
    }

    const resolvedHost = validateAndResolveRemoteBind(config.bind);
    if (!resolvedHost) {
      await this.stop();
      this.lastError =
        "No Tailscale (100.64.0.0/10) or private network interface detected. Connect Tailscale or specify an explicit private IP.";
      return this.getState();
    }

    if (
      this.httpServer &&
      this.listeningHost === resolvedHost &&
      this.listeningPort === config.port
    ) {
      this.lastError = undefined;
      return this.getState();
    }

    await this.stop();
    try {
      await this.startOn(resolvedHost, config.port);
      this.lastError = undefined;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      await this.stop();
    }
    return this.getState();
  }

  private trackAuthenticatedSocket(deviceId: string, ws: WebSocket): void {
    this.authenticatedClients.add(ws);
    let set = this.socketsByDevice.get(deviceId);
    if (!set) {
      set = new Set();
      this.socketsByDevice.set(deviceId, set);
    }
    set.add(ws);
    this.router.devices.notifyConnectionsChanged();
  }

  private untrackSocket(ws: WebSocket, deviceId?: string): void {
    this.allClients.delete(ws);
    const wasAuth = this.authenticatedClients.delete(ws);
    if (deviceId) {
      const set = this.socketsByDevice.get(deviceId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          this.socketsByDevice.delete(deviceId);
        }
      }
    }
    if (wasAuth) {
      this.router.devices.notifyConnectionsChanged();
    }
  }

  private getWsAllowedOrigins(): readonly string[] | undefined {
    if (this.listeningHost === null || this.listeningPort === null) {
      return this.allowedOrigins;
    }
    const selfOrigin = buildRemoteSelfOrigin(this.listeningHost, this.listeningPort);
    return this.allowedOrigins ? [...this.allowedOrigins, selfOrigin] : [selfOrigin];
  }

  private async handleRemoteHttp(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    // Static front-end bundle (`/app/*`): plain JS/CSS, no token required.
    // Served before the Origin check so same-origin navigations are never rejected.
    if (await serveDesktopStatic(req, res, this.desktopDistDir)) {
      return;
    }
    if (serveArtifactFrame(req, res)) return;

    if (!isAllowedOrigin(req.headers.origin, this.allowedOrigins)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden Origin" }));
      return;
    }

    if (req.method === "GET" && req.url === "/health") {
      const fp = await this.router.devices.getFingerprint();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", mode: "remote", fingerprint: fp }));
      return;
    }

    if (req.method === "POST" && req.url === "/pair") {
      try {
        const body = await readJsonBody(req, MAX_PAIR_HTTP_BODY_BYTES);
        const code = typeof body.code === "string" ? body.code : "";
        const name = typeof body.name === "string" ? body.name : "";
        if (!code.trim() || !name.trim()) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: 'Both "code" and "name" are required' }));
          return;
        }
        const completed = await this.router.devices.completePairing({
          code,
          name,
          ...(typeof body.platform === "string" ? { platform: body.platform } : {}),
          ...(typeof body.pushToken === "string" ? { pushToken: body.pushToken } : {}),
          ...(typeof body.apnsEnv === "string" ? { apnsEnv: body.apnsEnv } : {}),
        });
        res.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify(completed));
      } catch (err) {
        const status =
          err instanceof AppError && err.code === "PAIRING_CODE_INVALID"
            ? 401
            : 400;
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: message }));
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  }

  private async startOn(host: string, port: number): Promise<void> {
    const httpServer = createServer((req, res) => {
      void this.handleRemoteHttp(req, res).catch(() => {
        if (!res.writableEnded && !res.destroyed) {
          try {
            if (!res.headersSent) {
              res.writeHead(500, { "content-type": "application/json" });
            }
            res.end(JSON.stringify({ error: "Internal Server Error" }));
          } catch {
            // ignore
          }
        }
      });
    });
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxPayload,
    });

    httpServer.on("upgrade", (req, socket, head) => {
      void (async () => {
        try {
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
          } catch {
            rejectUpgrade(socket, 400, "Bad Request");
            return;
          }
          const pathname = parsedUrl.pathname;

          if (pathname !== "/ws" && pathname !== "/browser-stream") {
            rejectUpgrade(socket, 404, "Not Found");
            return;
          }

          if (!isAllowedOrigin(req.headers.origin, this.getWsAllowedOrigins())) {
            rejectUpgrade(socket, 403, "Forbidden Origin");
            return;
          }

          if (pathname === "/browser-stream") {
            // Token must arrive in the first WS frame, never in the URL query string.
            if (parsedUrl.searchParams.has("token")) {
              rejectUpgrade(socket, 400, "Token in URL is forbidden");
              return;
            }
            wss.handleUpgrade(req, socket, head, (ws) => {
              this.allClients.add(ws);
              let authedDeviceId: string | undefined;
              attachBrowserStreamSocket(
                ws,
                this.router,
                async (rawToken) => {
                  if (!rawToken) return null;
                  const device = await this.router.devices.authenticateToken(rawToken);
                  if (!device || ws.readyState !== WebSocket.OPEN) return null;
                  authedDeviceId = device.id;
                  this.trackAuthenticatedSocket(device.id, ws);
                  return {
                    kind: "remote",
                    surface: device.platform === "cli" ? "cli" : "mobile-ui",
                    deviceId: device.id,
                    deviceName: device.name,
                    platform: device.platform,
                    scopes: device.scopes,
                  };
                },
                () => {
                  this.untrackSocket(ws, authedDeviceId);
                },
              );
            });
            return;
          }

          const deviceToken = extractToken(req);
          const pairCode = extractPairCode(req);

          let initialCaller: CallerContext | null = null;
          if (deviceToken) {
            const device = await this.router.devices.authenticateToken(deviceToken);
            if (!device) {
              rejectUpgrade(socket, 401, "Unauthorized");
              return;
            }
            initialCaller = {
              kind: "remote",
              surface: device.platform === "cli" ? "cli" : "mobile-ui",
              deviceId: device.id,
              deviceName: device.name,
              platform: device.platform,
              scopes: device.scopes,
            };
          } else if (pairCode) {
            if (!this.router.devices.peekValidPairingCode(pairCode)) {
              this.router.devices.recordFailedPairingProbe(pairCode);
              rejectUpgrade(socket, 401, "Unauthorized");
              return;
            }
            initialCaller = {
              kind: "pairing",
              pairCode,
            };
          } else {
            rejectUpgrade(socket, 401, "Unauthorized");
            return;
          }

          const callerState: { current: CallerContext } = {
            current: initialCaller,
          };

          wss.handleUpgrade(req, socket, head, (ws) => {
            this.allClients.add(ws);
            if (
              callerState.current.kind === "remote" &&
              callerState.current.deviceId
            ) {
              this.trackAuthenticatedSocket(callerState.current.deviceId, ws);
            }

            ws.on("error", () => {
              this.untrackSocket(ws, callerState.current.deviceId);
            });
            ws.on("close", () => {
              this.untrackSocket(ws, callerState.current.deviceId);
            });
            ws.on("message", (data) => {
              void (async () => {
                try {
                  let parsed: unknown;
                  try {
                    parsed = JSON.parse(String(data));
                  } catch {
                    if (ws.readyState === WebSocket.OPEN) {
                      ws.send(
                        JSON.stringify({
                          jsonrpc: "2.0",
                          id: null,
                          error: { code: -32700, message: "Parse error" },
                        }),
                      );
                    }
                    return;
                  }

                  if (
                    callerState.current.kind === "remote" &&
                    tryHandleFocusRpc(ws, parsed)
                  ) {
                    return;
                  }

                  const wasPairing = callerState.current.kind === "pairing";
                  const response = await this.router.handleRaw(
                    parsed,
                    callerState.current,
                  );

                  // If a pairing socket just completed `device.pair.complete`, promote it to an authenticated remote device connection.
                  if (
                    wasPairing &&
                    response &&
                    "result" in response &&
                    response.result &&
                    typeof response.result === "object"
                  ) {
                    const dev = (response.result as { device?: Record<string, unknown> }).device;
                    if (dev && typeof dev.id === "string") {
                      const platform =
                        dev.platform === "ios" ||
                        dev.platform === "macos" ||
                        dev.platform === "cli" ||
                        dev.platform === "other"
                          ? dev.platform
                          : undefined;
                      callerState.current = {
                        kind: "remote",
                        surface: platform === "cli" ? "cli" : "mobile-ui",
                        deviceId: dev.id,
                        ...(typeof dev.name === "string" ? { deviceName: dev.name } : {}),
                        ...(platform ? { platform } : {}),
                        ...(dev.scopes === "full" ||
                        dev.scopes === "browser-control" ||
                        dev.scopes === "operate"
                          ? { scopes: dev.scopes }
                          : {}),
                      };
                      this.trackAuthenticatedSocket(dev.id, ws);
                    }
                  }

                  if (response && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify(response));
                  }
                } catch {
                  if (ws.readyState === WebSocket.OPEN) {
                    try {
                      ws.send(
                        JSON.stringify({
                          jsonrpc: "2.0",
                          id: null,
                          error: { code: -32603, message: "Internal error" },
                        }),
                      );
                    } catch {
                      // ignore
                    }
                  }
                }
              })();
            });
          });
        } catch {
          rejectUpgrade(socket, 500, "Internal Server Error");
        }
      })();
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off("error", onError);
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(port, host);
    });

    const addr = httpServer.address() as AddressInfo;
    this.httpServer = httpServer;
    this.wss = wss;
    this.listeningHost = formatHostForUrl(host).replace(/^\[|\]$/g, "");
    this.listeningPort = addr.port;
    this.router.addReservedLocalPort(addr.port);
  }

  async stop(): Promise<void> {
    for (const ws of this.allClients) {
      try {
        ws.close();
      } catch {
        ws.terminate();
      }
    }
    this.allClients.clear();
    this.authenticatedClients.clear();
    this.socketsByDevice.clear();

    const wss = this.wss;
    const httpServer = this.httpServer;
    this.wss = null;
    this.httpServer = null;
    this.listeningHost = null;
    this.listeningPort = null;

    if (wss || httpServer) {
      await new Promise<void>((resolve) => {
        if (wss) {
          wss.close(() => {
            if (httpServer) {
              httpServer.close(() => resolve());
            } else {
              resolve();
            }
          });
        } else if (httpServer) {
          httpServer.close(() => resolve());
        } else {
          resolve();
        }
      });
    }
  }
}

function attachBrowserStreamSocket(
  ws: WebSocket,
  router: CoreRpcRouter,
  authenticate: (rawToken: string | undefined) => Promise<CallerContext | null>,
  onCleanup?: () => void,
): void {
  let authedCaller: CallerContext | null = null;
  let authenticating = false;
  let closed = false;
  const adapter = {
    get readyState() {
      return ws.readyState;
    },
    send(data: string | Uint8Array) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    },
    close(code?: number, reason?: string) {
      try {
        ws.close(code, reason);
      } catch {
        ws.terminate();
      }
    },
  };

  const authTimer = setTimeout(() => {
    if (!authedCaller) {
      try {
        ws.close(4401, "Authentication timeout");
      } catch {
        ws.terminate();
      }
    }
  }, 5_000);
  authTimer.unref?.();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(authTimer);
    router.browser.frameHub.detachSocket(adapter);
    onCleanup?.();
  };

  ws.on("error", cleanup);
  ws.on("close", cleanup);
  ws.on("message", (data, isBinary) => {
    void (async () => {
      try {
        if (closed || ws.readyState !== WebSocket.OPEN) return;
        const text = isBinary
          ? new TextDecoder().decode(
              data instanceof Buffer
                ? data
                : Array.isArray(data)
                  ? Buffer.concat(data)
                  : new Uint8Array(data as ArrayBuffer),
            )
          : String(data);

        if (!authedCaller) {
          if (authenticating) return;
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            ws.close(4400, "Expected JSON auth frame");
            return;
          }
          if (parsed.type !== "auth" || typeof parsed.tabId !== "string") {
            ws.close(4400, "First frame must be { type: 'auth', token, tabId }");
            return;
          }
          authenticating = true;
          let caller: CallerContext | null;
          try {
            caller = await authenticate(
              typeof parsed.token === "string" ? parsed.token : undefined,
            );
          } finally {
            authenticating = false;
          }
          if (closed || ws.readyState !== WebSocket.OPEN) {
            return;
          }
          if (!caller) {
            ws.close(4401, "Unauthorized");
            return;
          }
          clearTimeout(authTimer);
          authedCaller = caller;
          await router.browser.frameHub.attachViewer(adapter, parsed.tabId, caller);
          if (closed || ws.readyState !== WebSocket.OPEN) {
            router.browser.frameHub.detachSocket(adapter);
          }
          return;
        }

        if (text.startsWith("{")) {
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (parsed.type === "subscribe" && typeof parsed.tabId === "string") {
              await router.browser.frameHub.attachViewer(
                adapter,
                parsed.tabId,
                authedCaller,
              );
              if (closed || ws.readyState !== WebSocket.OPEN) {
                router.browser.frameHub.detachSocket(adapter);
              }
              return;
            }
          } catch {
            // fall through
          }
        }
        router.browser.frameHub.handleSocketMessage(adapter, text);
      } catch {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(1011, "Internal error");
          }
        } catch {
          // ignore
        }
      }
    })();
  });
}

export async function startCoreWsServer(
  router: CoreRpcRouter,
  options: CoreWsServerOptions = {},
): Promise<RunningCoreServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const token = options.token ?? randomBytes(32).toString("hex");
  const jumpSecret = options.jumpSecret ?? randomBytes(32).toString("hex");
  const maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD;

  let lastExternalFocusAt = 0;
  let lastExternalNavigate: {
    readonly serialized: string;
    readonly at: number;
    readonly delivered: WeakSet<WebSocket>;
  } | null = null;

  const httpServer: HttpServer = createServer((req, res) => {
    if (serveArtifactFrame(req, res)) return;
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          pid: process.pid,
          lastExternalFocusAt,
        }),
      );
      return;
    }

    if (req.method === "OPTIONS" && req.url?.startsWith("/open/")) {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-private-network": "true",
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    if (req.method === "GET" && req.url?.startsWith("/open/")) {
      const lang: JumpPageLanguage = router.getUiLocale();
      const text = JUMP_PAGE_TEXT[lang];
      const isBeacon = /[?&]_beacon=1(?:&|$)/.test(req.url);
      const extracted = extractCanonicalOpenRoute(req.url);
      if (!extracted) {
        res.writeHead(400, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(
          renderOpenJumpHtml({
            ok: false,
            lang,
            title: text.badLinkTitle,
            detail: text.badLinkDetail,
          }),
        );
        return;
      }

      if (
        !verifyDeepLinkRouteSignature(
          extracted.routeAndQuery,
          extracted.sig,
          jumpSecret,
        )
      ) {
        res.writeHead(403, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(
          renderOpenJumpHtml({
            ok: false,
            lang,
            title: text.badSignatureTitle,
            detail: text.badSignatureDetail,
          }),
        );
        return;
      }

      void router.deeplinks
        .open(extracted.miraUri, { source: "http", allowShorthand: false })
        .then((opened) => {
          if (isBeacon) {
            console.error(`[mira:deeplink] HTTP beacon open ${opened.uri} -> 204`);
            res.writeHead(204, {
              "access-control-allow-origin": "*",
              "access-control-allow-private-network": "true",
              "cache-control": "no-store, no-cache, must-revalidate",
            });
            res.end();
            return;
          }
          const doneSep = extracted.routeAndQuery.includes("?") ? "&" : "?";
          const nonce = `${Date.now().toString(36)}-${(++openDoneRedirectSeq).toString(36)}`;
          const doneLocation = `/open-done/${extracted.routeAndQuery}${doneSep}sig=${encodeURIComponent(extracted.sig!)}&_=${nonce}`;
          console.error(
            `[mira:deeplink] HTTP open ${opened.uri} -> 303 ${doneLocation}`,
          );
          res.writeHead(303, {
            location: doneLocation,
            "cache-control": "no-store, no-cache, must-revalidate",
          });
          res.end();
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          res.writeHead(400, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'",
          });
          res.end(
            renderOpenJumpHtml({
              ok: false,
              lang,
              title: text.badTargetTitle,
              detail: message,
              miraUri: extracted.miraUri,
            }),
          );
        });
      return;
    }

    if (req.method === "GET" && req.url?.startsWith("/open-done/")) {
      const lang: JumpPageLanguage = router.getUiLocale();
      const text = JUMP_PAGE_TEXT[lang];
      const extracted = extractCanonicalOpenDoneRoute(req.url);
      if (!extracted) {
        res.writeHead(400, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(
          renderOpenJumpHtml({
            ok: false,
            lang,
            title: text.badLinkTitle,
            detail: text.badLinkDetail,
          }),
        );
        return;
      }

      if (
        !verifyDeepLinkRouteSignature(
          extracted.routeAndQuery,
          extracted.sig,
          jumpSecret,
          Date.now() - 60_000,
        )
      ) {
        res.writeHead(403, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(
          renderOpenJumpHtml({
            ok: false,
            lang,
            title: text.badSignatureTitle,
            detail: text.badSignatureDetail,
          }),
        );
        return;
      }

      void router.deeplinks
        .resolve(extracted.miraUri, { allowShorthand: false })
        .then((resolved) => {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
          });
          res.end(
            renderOpenJumpHtml({
              ok: true,
              lang,
              title: text.opened(resolved.label),
              detail: text.openedDetail("⌘W"),
              detailHtml: text.openedDetail('<kbd id="close-key">⌘W</kbd>'),
              reopenPath: extracted.reopenPath,
              miraUri: resolved.uri,
            }),
          );
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          res.writeHead(400, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'",
          });
          res.end(
            renderOpenJumpHtml({
              ok: false,
              lang,
              title: text.badTargetTitle,
              detail: message,
              miraUri: extracted.miraUri,
            }),
          );
        });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload,
  });
  const localClients = new Set<WebSocket>();
  const remoteController = new RemoteWsListenerController({
    router,
    maxPayload,
    allowedOrigins: options.allowedOrigins,
  });

  router.devices.setListenerBridge({
    getState: () => remoteController.getState(),
    applyConfig: (cfg) => remoteController.applyConfig(cfg),
    disconnectDevice: (deviceId) => remoteController.disconnectDevice(deviceId),
  });

  httpServer.on("upgrade", (req, socket, head) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const pathname = parsedUrl.pathname;

    if (pathname !== "/ws" && pathname !== "/browser-stream" && pathname !== "/browser-host") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    if (pathname === "/browser-host") {
      if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      if (req.headers.origin !== undefined) {
        rejectUpgrade(socket, 403, "Forbidden Origin");
        return;
      }
      if (parsedUrl.searchParams.has("token")) {
        rejectUpgrade(socket, 400, "Token in URL is forbidden");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const sock = {
          get readyState() {
            return ws.readyState;
          },
          send(data: string) {
            ws.send(data);
          },
          close(code?: number, reason?: string) {
            ws.close(code, reason);
          },
        };
        const session = router.browser.browserHost.attachSocket(sock, (rawToken) =>
          verifyToken(rawToken, token),
        );
        ws.on("message", (raw) => {
          const payload =
            typeof raw === "string"
              ? raw
              : Array.isArray(raw)
                ? Buffer.concat(raw)
                : raw instanceof ArrayBuffer
                  ? new Uint8Array(raw)
                  : raw;
          void session.onMessage(payload);
        });
        ws.on("close", () => {
          session.onClose();
        });
        ws.on("error", () => {
          session.onClose();
        });
      });
      return;
    }

    if (!isAllowedOrigin(req.headers.origin, options.allowedOrigins)) {
      rejectUpgrade(socket, 403, "Forbidden Origin");
      return;
    }

    if (pathname === "/browser-stream") {
      if (parsedUrl.searchParams.has("token")) {
        rejectUpgrade(socket, 400, "Token in URL is forbidden");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        attachBrowserStreamSocket(ws, router, async (rawToken) =>
          verifyToken(rawToken ?? null, token) ? { kind: "local" } : null,
        );
      });
      return;
    }

    if (!verifyToken(extractToken(req), token)) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  const unsubscribeEvents = router.subscribeEvents(
    (event) => {
      const isExternalNavigate =
        event.topic === "ui.navigate" &&
        (event.payload as { readonly source?: string } | undefined)?.source !== "ui";
      if (isExternalNavigate) {
        lastExternalFocusAt = Date.now();
      }

      const hasRemote = remoteController.hasAuthenticatedClients();
      if (localClients.size === 0 && !hasRemote && !isExternalNavigate) {
        return;
      }
      const evPayload = event.payload as
        | {
            readonly sessionId?: string;
            readonly event?: { readonly type?: string };
          }
        | undefined;
      const targetSessionId =
        typeof evPayload?.sessionId === "string"
          ? evPayload.sessionId
          : undefined;
      const sessionEventType = evPayload?.event?.type;
      const isDroppableTransient =
        event.topic === "status.changed" ||
        (event.topic === "session.event" &&
          sessionEventType === "tool.update");
      const maxLocalBuffered = 4 * 1024 * 1024;
      const delivered = isExternalNavigate ? new WeakSet<WebSocket>() : null;
      let cachedSerialized: string | null = null;
      const getSerialized = (): string => {
        if (cachedSerialized === null) {
          const safeEvent = truncateLargeToolOutputForBroadcast(event);
          const notification: JsonRpcNotification = {
            jsonrpc: "2.0",
            method: "event",
            params: safeEvent,
          };
          cachedSerialized = JSON.stringify(notification);
        }
        return cachedSerialized;
      };
      for (const client of localClients) {
        if (client.readyState === WebSocket.OPEN) {
          if (isDroppableTransient && client.bufferedAmount > maxLocalBuffered) {
            continue;
          }
          if (
            !shouldDeliverEventToSocket(
              client,
              event.topic,
              targetSessionId,
              sessionEventType,
            )
          ) {
            continue;
          }
          client.send(getSerialized());
          delivered?.add(client);
        }
      }
      if (isExternalNavigate && delivered) {
        lastExternalNavigate = {
          serialized: getSerialized(),
          at: lastExternalFocusAt,
          delivered,
        };
      }
      if (hasRemote) {
        remoteController.broadcastSerializedEvent(
          getSerialized,
          isDroppableTransient,
          {
            topic: event.topic,
            sessionId: targetSessionId,
            sessionEventType,
          },
        );
      }
    },
    undefined,
    { coalesceDeltaMs: 24 },
  );

  wss.on("connection", (ws, req) => {
    const isWebViewOrigin = Boolean(req?.headers.origin);
    const isCliHeader =
      typeof req?.headers["x-mira-client"] === "string" &&
      req.headers["x-mira-client"].trim().toLowerCase() === "cli";
    const localCaller: CallerContext = {
      kind: "local",
      surface: isWebViewOrigin && !isCliHeader ? "desktop-ui" : "cli",
    };
    const wantsBroadcastEvents =
      req?.headers["x-mira-subscribe-events"] !== "0";
    let checkedPendingNav = false;
    if (wantsBroadcastEvents) {
      localClients.add(ws);
    }
    ws.on("error", () => {
      localClients.delete(ws);
    });
    ws.on("close", () => {
      localClients.delete(ws);
    });
    ws.on("message", (data) => {
      void (async () => {
        try {
          let parsed: unknown;
          try {
            parsed = JSON.parse(String(data));
          } catch {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: null,
                  error: { code: -32700, message: "Parse error" },
                }),
              );
            }
            return;
          }
          if (tryHandleFocusRpc(ws, parsed)) {
            return;
          }
          const response = await router.handleRaw(parsed, localCaller);
          if (response && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(response));
          }
          if (
            !checkedPendingNav &&
            isWebViewOrigin &&
            ws.readyState === WebSocket.OPEN
          ) {
            checkedPendingNav = true;
            if (
              lastExternalNavigate &&
              Date.now() - lastExternalNavigate.at < 10_000 &&
              !lastExternalNavigate.delivered.has(ws)
            ) {
              lastExternalNavigate.delivered.add(ws);
              ws.send(lastExternalNavigate.serialized);
            }
          }
        } catch {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: null,
                  error: { code: -32603, message: "Internal error" },
                }),
              );
            } catch {
              // ignore
            }
          }
        }
      })();
    });
  });

  const listenOnPort = (targetPort: number) =>
    new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off("error", onError);
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(targetPort, host);
    });

  if (options.port === undefined && options.preferredPort !== undefined) {
    try {
      await listenOnPort(options.preferredPort);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE" || code === "EACCES") {
        await listenOnPort(0);
      } else {
        throw err;
      }
    }
  } else {
    await listenOnPort(requestedPort);
  }

  const addr = httpServer.address() as AddressInfo;
  const port = addr.port;
  router.addReservedLocalPort(port);
  const baseUrl = `http://${host}:${port}`;
  router.deeplinks.setHttpBridge({
    baseUrl,
    secret: jumpSecret,
  });

  // Start remote listener if enabled in config or explicit options
  const baseRemoteCfg = router.devices.getRemoteConfig();
  const initialRemoteCfg: RemoteAccessConfig = {
    ...baseRemoteCfg,
    ...(options.remote ?? {}),
  };
  if (initialRemoteCfg.enabled) {
    await remoteController.applyConfig(initialRemoteCfg);
  }

  return {
    host,
    port,
    url: baseUrl,
    wsUrl: `ws://${host}:${port}/ws`,
    token,
    jumpSecret,
    getRemoteState: () => remoteController.getState(),
    async close(): Promise<void> {
      router.deeplinks.setHttpBridge(null);
      router.devices.setListenerBridge(null);
      unsubscribeEvents();
      await remoteController.stop();
      for (const client of localClients) {
        client.close();
      }
      localClients.clear();
      for (const client of wss.clients) {
        try {
          client.close();
        } catch {
          client.terminate();
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => {
          httpServer.close(() => resolve());
        });
      });
    },
  };
}
