import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from "@mira/tool-api";
import {
  BROWSER_SERVICE_NAME,
  BrowserService,
  BrowserWaitingForUserError,
  resolvePreferredBrowserBinary,
  scrubSensitiveUrl,
} from "../browser/index.ts";
import {
  renderFullView,
  renderMatchingElements,
  renderPageUpdate,
  toPageView,
  type PageView,
} from "../browser/snapshot-view.ts";
import type { PageSnapshotOutput } from "../browser/action-engine.ts";
import type { MiraConfigStore } from "../mira-config.ts";
import { htmlToReadableText } from "./read-tool.ts";
import { refuseUntrustedTool } from "./untrusted-tools.ts";

export const CORE_BROWSER_TOOL_PROVIDER_ID = "mira.core.browser";
export const CORE_WEB_FETCH_TOOL_PROVIDER_ID = "mira.core.web-fetch";
const FETCH_TIMEOUT_MS = 15_000;
/** Session and tab pairs whose last view is remembered; older ones get a full view again. */
const MAX_PAGE_VIEWS = 200;

export function findLocalChromiumBinary(): string | undefined {
  return resolvePreferredBrowserBinary().binary;
}

export interface BrowserLink {
  readonly index: number;
  readonly text: string;
  readonly href: string;
}

interface WebFetchSnapshot {
  readonly url: string;
  readonly status: number;
  readonly title: string;
  readonly text: string;
  readonly links: readonly BrowserLink[];
  readonly fetchedAt: number;
}

interface WebFetchSessionState {
  readonly history: WebFetchSnapshot[];
  cursor: number;
}

/**
 * Lightweight HTTP static page fetch tool (`web_fetch`), replacing the
 * old HTTP `browser` tool (`cdp_targets` removed).
 */
export const WEB_FETCH_TOOL_DEFINITION: ToolDefinition = {
  name: "web_fetch",
  description:
    "Fetch and read static HTTP(S) web pages and documentation without launching a browser (`open`, `links`, `back`, `history`). Default choice for reading pages found via `web_search`. Use `browser` only when the page needs real interaction (UI verification, clicks/forms, sign-in, screenshots, console/network checks).",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["open", "links", "back", "history"],
      },
      url: { type: "string" },
      maxChars: { type: "integer" },
    },
  },
  annotations: {
    title: "Web Fetch",
    readOnlyHint: true,
    openWorldHint: true,
  },
  toolClass: "network",
};

/**
 * Real CDP Browser automation & testing tool (`browser`).
 */
export const BROWSER_TOOL_DEFINITION: ToolDefinition = {
  name: "browser",
  description:
    "Drive a real, visible Chromium tab via native CDP (`open`, `snapshot` -> `@e1` refs, `click`, `dblclick`, `hover`, `fill`, `type`, `press`, `select`, `scroll`, `scroll_until`, `wait`, `resize`, `upload`, `screenshot`, `diagnostics`, `dialog`, `pause_for_human`). `open` and `snapshot` return the whole page; other actions return only what changed since your last view of that tab (the whole page after navigation or a large change). Long lists are shortened: `snapshot` with `text` returns the matching elements. Prefer delegating long browser flows to the `browser` role. Only for real page interaction: front-end UI verification, click/form flows, signed-in pages, screenshot evidence, console/network debugging, or when the user asks to use the browser. Do NOT use it for research or reading articles/docs — use `web_search` + `web_fetch` instead. External sites use the project's saved profile and sign-in state by default. For E2E or acceptance tests, run the project's own E2E setup when it has one (scripts, fixtures, test accounts) instead of clicking through the flow here.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "open",
          "snapshot",
          "click",
          "dblclick",
          "hover",
          "fill",
          "type",
          "press",
          "select",
          "scroll",
          "scroll_until",
          "wait",
          "resize",
          "upload",
          "screenshot",
          "diagnostics",
          "console",
          "dialog",
          "pause_for_human",
          "evaluate",
          "back",
          "forward",
          "reload",
        ],
      },
      url: { type: "string" },
      tabId: { type: "string" },
      profile: {
        description:
          'Profile name (e.g. `"admin"`) or `{ "fork": "admin" }`. Omit for external sites to use the project\'s saved profile and sign-in state; pass `"ephemeral"` only when the user wants no traces or a test needs a clean environment.',
      },
      fork: {
        type: "string",
        description:
          'Optional named profile to fork into an isolated temporary context (shorthand for `profile: { "fork": "<name>" }`).',
      },
      onConflict: {
        type: "string",
        enum: ["wait", "fork", "fail"],
      },
      target: {
        type: "string",
        description: "Interactive element ref from `snapshot` (e.g. `@e2`) or CSS selector.",
      },
      value: {
        type: "string",
        description: "Input value to fill/type or option value/label for `select`.",
      },
      key: {
        type: "string",
        description: 'Key or shortcut for `press` (e.g. `"Enter"`, `"Escape"`, `"Meta+A"`).',
      },
      text: {
        type: "string",
        description:
          "Text to match for `wait` / `scroll_until`; filters elements for `snapshot` (also an alias of `value` for `fill`/`type`).",
      },
      role: { type: "string" },
      selector: { type: "string" },
      deltaX: { type: "number" },
      deltaY: { type: "number" },
      maxSteps: { type: "integer" },
      ms: { type: "integer" },
      width: { type: "integer" },
      height: { type: "integer" },
      deviceScaleFactor: { type: "number" },
      mobile: { type: "boolean" },
      files: {
        type: "array",
        items: { type: "string" },
      },
      accept: { type: "boolean" },
      promptText: { type: "string" },
      reason: { type: "string" },
      expression: { type: "string" },
      maxChars: { type: "integer" },
    },
  },
  annotations: {
    title: "Browser",
    readOnlyHint: false,
    openWorldHint: true,
  },
  toolClass: "network",
};

function extractTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? m[1]!.replace(/\s+/g, " ").trim() : "";
}

function extractLinks(html: string, baseUrl: string): BrowserLink[] {
  const links: BrowserLink[] = [];
  const seen = new Set<string>();
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null = re.exec(html);
  while (m && links.length < 100) {
    const rawHref = m[1]!.trim();
    const label = m[2]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (
      rawHref &&
      !rawHref.startsWith("javascript:") &&
      !rawHref.startsWith("#")
    ) {
      try {
        const resolved = new URL(rawHref, baseUrl).toString();
        if (!seen.has(resolved)) {
          seen.add(resolved);
          links.push({
            index: links.length + 1,
            text: label || resolved,
            href: resolved,
          });
        }
      } catch {
        // ignore malformed href
      }
    }
    m = re.exec(html);
  }
  return links;
}

export class WebFetchToolManager {
  private readonly sessions = new Map<string, WebFetchSessionState>();

  private getState(sessionId: string): WebFetchSessionState {
    let st = this.sessions.get(sessionId);
    if (!st) {
      st = { history: [], cursor: -1 };
      this.sessions.set(sessionId, st);
    }
    return st;
  }

  async execute(
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
    _kernel?: Kernel,
  ): Promise<ToolResult> {
    if (ctx?.metadata?.untrustedOrigin === true) return refuseUntrustedTool("web_fetch");
    const sessionId =
      (typeof ctx?.metadata?.sessionId === "string" && ctx.metadata.sessionId) ||
      "default";
    const action =
      typeof args.action === "string"
        ? args.action.trim().toLowerCase()
        : typeof args.url === "string"
          ? "open"
          : "history";
    const maxChars =
      typeof args.maxChars === "number" &&
      Number.isFinite(args.maxChars) &&
      args.maxChars > 0
        ? Math.min(50_000, Math.floor(args.maxChars))
        : 12_000;
    const state = this.getState(sessionId);

    if (action === "history") {
      if (state.history.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "Web fetch history is empty.",
            },
          ],
        };
      }
      const lines = state.history.map(
        (p, i) =>
          `${i === state.cursor ? ">" : " "} ${i + 1}. ${p.title || "(untitled)"} — ${p.url} (${p.status})`,
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    if (action === "back") {
      if (state.cursor <= 0) {
        return {
          content: [
            {
              type: "text",
              text: "No previous page in web fetch history.",
            },
          ],
          isError: true,
        };
      }
      state.cursor -= 1;
      const page = state.history[state.cursor]!;
      return {
        content: [
          {
            type: "text",
            text: `[web_fetch: ${page.url}] ${page.title}\n\n${page.text.slice(0, maxChars)}`,
          },
        ],
      };
    }

    if (action === "links") {
      const page = state.cursor >= 0 ? state.history[state.cursor] : undefined;
      if (!page) {
        return {
          content: [
            {
              type: "text",
              text: "No active page. Call web_fetch(action='open', url=...) first.",
            },
          ],
          isError: true,
        };
      }
      if (page.links.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `No links found on ${page.url}.`,
            },
          ],
        };
      }
      const lines = page.links.map((l) => `${l.index}. [${l.text}](${l.href})`);
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    if (action === "open") {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!/^https?:\/\//i.test(url)) {
        return {
          content: [{ type: "text", text: 'web_fetch open requires an http(s) "url".' }],
          isError: true,
        };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      if (ctx?.signal) {
        ctx.signal.addEventListener("abort", () => controller.abort(), { once: true });
      }
      try {
        const res = await fetch(url, {
          signal: controller.signal,
          headers: { "User-Agent": "Mira-WebFetch/1.0" },
        });
        const raw = await res.text();
        const contentType = res.headers.get("content-type") ?? "";
        const finalUrl = res.url || url;
        const status = res.status;
        const isHtml = contentType.includes("html") || /<html\b/i.test(raw);
        const title = isHtml ? extractTitle(raw) : "";
        const text = isHtml ? htmlToReadableText(raw) : raw;
        const links = isHtml ? extractLinks(raw, finalUrl) : [];

        const snap: WebFetchSnapshot = {
          url: finalUrl,
          status,
          title,
          text,
          links,
          fetchedAt: Date.now(),
        };
        state.history.splice(state.cursor + 1);
        state.history.push(snap);
        state.cursor = state.history.length - 1;

        const clipped =
          text.length > maxChars
            ? `${text.slice(0, maxChars)}\n... (truncated ${text.length - maxChars} chars)`
            : text;
        return {
          content: [
            {
              type: "text",
              text: `[web_fetch: ${snap.url}] (${snap.status}) ${title ? `${title} — ` : ""}${links.length} links\n\n${clipped}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `web_fetch open failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      content: [
        {
          type: "text",
          text: `Unknown web_fetch action "${action}".`,
        },
      ],
      isError: true,
    };
  }
}

/** Settles as soon as the turn is stopped, even if the browser is still starting or loading. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("stopped by the user"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export class BrowserToolManager {
  private standaloneService: BrowserService | null = null;
  /** What each session last received of each tab, oldest first. */
  private readonly pageViews = new Map<string, PageView>();

  constructor(private readonly serviceGetter?: () => BrowserService | undefined) {}

  private resolveService(kernel?: Kernel): BrowserService {
    const fromGetter = this.serviceGetter?.();
    if (fromGetter) return fromGetter;
    const fromKernel = kernel?.services.tryGet<BrowserService>(BROWSER_SERVICE_NAME);
    if (fromKernel) return fromKernel;
    if (!this.standaloneService) {
      const dummyKernel = {
        events: { emit: () => {}, on: () => () => {} },
        services: { tryGet: () => undefined },
      } as unknown as Kernel;
      this.standaloneService = new BrowserService({ kernel: dummyKernel });
    }
    return this.standaloneService;
  }

  private rememberView(key: string | undefined, snapshot: PageSnapshotOutput): void {
    if (!key) return;
    this.pageViews.delete(key);
    this.pageViews.set(key, toPageView(snapshot));
    if (this.pageViews.size > MAX_PAGE_VIEWS) {
      this.pageViews.delete(this.pageViews.keys().next().value!);
    }
  }

  async execute(
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
    kernel?: Kernel,
  ): Promise<ToolResult> {
    const service = this.resolveService(kernel);
    const sessionId =
      (typeof ctx?.metadata?.sessionId === "string" && ctx.metadata.sessionId) ||
      undefined;
    const projectCwd = typeof ctx?.cwd === "string" ? ctx.cwd : undefined;
    const action =
      typeof args.action === "string"
        ? args.action.trim().toLowerCase()
        : typeof args.url === "string"
          ? "open"
          : "snapshot";
    const maxChars =
      typeof args.maxChars === "number" &&
      Number.isFinite(args.maxChars) &&
      args.maxChars > 0
        ? Math.min(50_000, Math.floor(args.maxChars))
        : 12_000;
    const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;

    try {
      if (action === "open") {
        const url = typeof args.url === "string" ? args.url.trim() : "";
        let profileSpec:
          | string
          | { readonly fork: string; readonly snapshotId?: string }
          | undefined;
        if (typeof args.fork === "string" && args.fork.trim()) {
          profileSpec = { fork: args.fork.trim() };
        } else if (typeof args.profile === "string" && args.profile.trim()) {
          profileSpec = args.profile.trim();
        } else if (
          args.profile &&
          typeof args.profile === "object" &&
          !Array.isArray(args.profile) &&
          typeof (args.profile as { fork?: unknown }).fork === "string"
        ) {
          const pObj = args.profile as { fork: string; snapshotId?: string };
          profileSpec = {
            fork: pObj.fork.trim(),
            ...(typeof pObj.snapshotId === "string" ? { snapshotId: pObj.snapshotId } : {}),
          };
        }

        const onConflict =
          args.onConflict === "wait" || args.onConflict === "fork" || args.onConflict === "fail"
            ? args.onConflict
            : undefined;
        const cdpUrl =
          typeof args.cdpUrl === "string" && args.cdpUrl.trim()
            ? args.cdpUrl.trim()
            : undefined;

        const opening = service.openTab({
          url,
          tabId,
          profileSpec,
          onConflict,
          controlState: "agent",
          sessionId,
          projectCwd,
          cdpUrl,
        });
        const opened = await untilAborted(opening, ctx?.signal).catch((err: unknown) => {
          // A tab that finishes opening after the stop must not stay marked as driven.
          if (ctx?.signal?.aborted && sessionId) {
            void opening
              .catch(() => {})
              .then(() => service.releaseSessionTabs(sessionId));
          }
          throw err;
        });
        this.rememberView(sessionId && `${sessionId}\u0000${opened.tab.id}`, opened.snapshot);
        return {
          content: [
            {
              type: "text",
              text: `[tab: ${opened.tab.id} | profile: ${opened.tab.profileName} (${opened.tab.contextKind})]\n${renderFullView(opened.snapshot, maxChars)}`,
            },
          ],
        };
      }

      const normalizedAction = action === "console" ? "diagnostics" : action;
      const rawTarget =
        typeof args.target === "string" && args.target.trim()
          ? args.target
          : typeof args.selector === "string" &&
              args.selector.trim() &&
              normalizedAction !== "wait" &&
              normalizedAction !== "scroll_until"
            ? args.selector
            : undefined;
      const rawValue =
        typeof args.value === "string"
          ? args.value
          : typeof args.text === "string" &&
              (normalizedAction === "fill" ||
                normalizedAction === "type" ||
                normalizedAction === "select")
            ? args.text
            : undefined;
      const rawKey =
        typeof args.key === "string" && args.key.trim()
          ? args.key
          : normalizedAction === "press" && typeof args.value === "string"
            ? args.value
            : normalizedAction === "press" && typeof args.target === "string"
              ? args.target
              : undefined;
      const acting = service.performAction({
        action: normalizedAction,
        tabId,
        sessionId,
        projectCwd,
        target: rawTarget,
        value: rawValue,
        key: rawKey,
        text: typeof args.text === "string" ? args.text : undefined,
        role: typeof args.role === "string" ? args.role : undefined,
        selector: typeof args.selector === "string" ? args.selector : undefined,
        deltaX: typeof args.deltaX === "number" ? args.deltaX : undefined,
        deltaY: typeof args.deltaY === "number" ? args.deltaY : undefined,
        maxSteps: typeof args.maxSteps === "number" ? args.maxSteps : undefined,
        ms: typeof args.ms === "number" ? args.ms : undefined,
        width: typeof args.width === "number" ? args.width : undefined,
        height: typeof args.height === "number" ? args.height : undefined,
        deviceScaleFactor:
          typeof args.deviceScaleFactor === "number" ? args.deviceScaleFactor : undefined,
        mobile: typeof args.mobile === "boolean" ? args.mobile : undefined,
        files: Array.isArray(args.files)
          ? args.files.filter((x): x is string => typeof x === "string")
          : undefined,
        accept: typeof args.accept === "boolean" ? args.accept : undefined,
        promptText: typeof args.promptText === "string" ? args.promptText : undefined,
        reason: typeof args.reason === "string" ? args.reason : undefined,
        expression: typeof args.expression === "string" ? args.expression : undefined,
        requireAgentOwnership: Boolean(sessionId),
      });
      const res = await untilAborted(acting, ctx?.signal);

      if (res.screenshot) {
        return {
          content: [
            {
              type: "text",
              text: `[browser screenshot: ${scrubSensitiveUrl(res.screenshot.url)}] Saved to ${res.screenshot.path} (sha256: ${res.screenshot.sha256})`,
            },
            {
              type: "resource",
              uri: `file://${res.screenshot.path}`,
              mimeType: "image/png",
            },
          ],
        };
      }

      if (res.diagnostics) {
        const lines: string[] = [];
        if (res.diagnostics.console.length > 0) {
          lines.push(
            "Console & Exceptions:",
            ...res.diagnostics.console.map((c) => `  [${c.level}] ${c.text}`),
          );
        }
        if (res.diagnostics.failedRequests.length > 0) {
          lines.push(
            "Failed Network Requests:",
            ...res.diagnostics.failedRequests.map(
              (r) =>
                `  [${r.method}] ${r.url} -> ${r.blockedReason ?? r.status ?? r.errorText ?? "failed"}`,
            ),
          );
        }
        if (res.diagnostics.dialogs.length > 0) {
          lines.push(
            "Dialogs:",
            ...res.diagnostics.dialogs.map(
              (d) => `  [${d.type} -> ${d.action}] ${d.message}`,
            ),
          );
        }
        return {
          content: [
            {
              type: "text",
              text:
                lines.length > 0
                  ? lines.join("\n")
                  : "No console errors, failed network requests, or dialogs.",
            },
          ],
        };
      }

      if (res.evalResult !== undefined) {
        return { content: [{ type: "text", text: res.evalResult }] };
      }

      if (res.snapshot) {
        const prefix = res.resumedFromHuman
          ? "[Human intervention completed; updated page snapshot below]\n\n"
          : "";
        const opened = res.openedTabIds
          ? `\n\n[The page opened ${res.openedTabIds.join(", ")}; snapshot that tab to continue there.]`
          : "";
        const filter = normalizedAction === "snapshot" ? args.text : undefined;
        let body: string;
        if (typeof filter === "string" && filter.trim()) {
          // A partial answer: what the session knows of the page stays as it was.
          body = renderMatchingElements(res.snapshot, filter.trim());
        } else {
          const key = sessionId && `${sessionId}\u0000${res.tab.id}`;
          const full =
            res.resumedFromHuman ||
            ["snapshot", "back", "forward", "reload"].includes(normalizedAction);
          body = renderPageUpdate(
            res.snapshot,
            full || !key ? undefined : this.pageViews.get(key),
            maxChars,
          );
          this.rememberView(key, res.snapshot);
        }
        return { content: [{ type: "text", text: `${prefix}${body}${opened}` }] };
      }

      return { content: [{ type: "text", text: "OK" }] };
    } catch (err) {
      if (err instanceof BrowserWaitingForUserError) {
        return {
          content: [
            {
              type: "text",
              text: `[tab: ${err.tabId}] Waiting for the user in the browser panel: ${err.reason}\nDo not retry or poll. Continue with other work. If none is left, say what the user needs to do and end your turn (subagents: \`yield\` it as not done); a notice arrives when they are done.`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `browser ${action} failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  }

  disposeAll(): void {
    if (this.standaloneService) {
      const s = this.standaloneService;
      this.standaloneService = null;
      void s.dispose();
    }
  }
}

export function createCoreWebFetchToolProvider(_options?: {
  readonly configStore?: MiraConfigStore;
}) {
  const manager = new WebFetchToolManager();
  return {
    id: CORE_WEB_FETCH_TOOL_PROVIDER_ID,
    listTools: () => [WEB_FETCH_TOOL_DEFINITION],
    callTool: (call: ToolCall, ctx?: ToolContext) =>
      manager.execute(call.arguments, ctx),
    execute: (call: ToolCall, ctx?: ToolContext) =>
      manager.execute(call.arguments, ctx),
  };
}

export function createCoreBrowserToolProvider(
  kernel: Kernel,
  _options?: { readonly configStore?: MiraConfigStore },
) {
  const manager = new BrowserToolManager(() =>
    kernel.services.tryGet<BrowserService>(BROWSER_SERVICE_NAME),
  );
  return {
    id: CORE_BROWSER_TOOL_PROVIDER_ID,
    listTools: () => [BROWSER_TOOL_DEFINITION],
    callTool: (call: ToolCall, ctx?: ToolContext) =>
      manager.execute(call.arguments, ctx, kernel),
    execute: (call: ToolCall, ctx?: ToolContext) =>
      manager.execute(call.arguments, ctx, kernel),
  };
}

export function registerCoreBrowserTool(
  kernel: Kernel,
  serviceGetter?: () => BrowserService | undefined,
): BrowserToolManager {
  const existingWebFetch = kernel.services.tryGet<WebFetchToolManager>("webFetchTool");
  if (!existingWebFetch) {
    const wf = new WebFetchToolManager();
    kernel.services.register("webFetchTool", wf, "core");
    kernel.contributions.add(
      TOOL_EXTENSION_POINT,
      {
        id: CORE_WEB_FETCH_TOOL_PROVIDER_ID,
        listTools: () => [WEB_FETCH_TOOL_DEFINITION],
        callTool: (call: ToolCall, ctx?: ToolContext) =>
          wf.execute(call.arguments, ctx, kernel),
      },
      "core",
    );
  }

  const existing = kernel.services.tryGet<BrowserToolManager>("browserTool");
  if (existing) return existing;
  const manager = new BrowserToolManager(serviceGetter);
  kernel.services.register("browserTool", manager, "core");
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    {
      id: CORE_BROWSER_TOOL_PROVIDER_ID,
      listTools: () => [BROWSER_TOOL_DEFINITION],
      callTool: (call: ToolCall, ctx?: ToolContext) =>
        manager.execute(call.arguments, ctx, kernel),
    },
    "core",
  );
  return manager;
}
