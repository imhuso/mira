import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  BrowserConsoleDiagnostic,
  BrowserCursorActionKind,
  BrowserCursorEvent,
  BrowserDialogRecord,
  BrowserDomHighlightBox,
  BrowserInputEvent,
  BrowserNetworkDiagnostic,
  BrowserTabLoadError,
  BrowserTabLoadErrorReason,
  BrowserViewportSize,
} from "@mira/ui-api";
import type { CdpConnection, CdpEventMessage } from "./cdp-pipe.ts";
import { SETTLE_ARM_SCRIPT, SETTLE_DISPOSE_SCRIPT, SETTLE_WAIT_SCRIPT } from "./page-settle.ts";

const MAX_DIAGNOSTIC_ITEMS = 120;
const BLOCKED_DOWNLOAD_EXTENSIONS = new Set([
  ".exe",
  ".dmg",
  ".pkg",
  ".msi",
  ".bat",
  ".cmd",
  ".ps1",
  ".sh",
  ".command",
  ".app",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".scr",
  ".com",
]);

const SENSITIVE_QUERY_KEY_RE =
  /^(?:access_token|id_token|refresh_token|token|api_key|apikey|key|secret|client_secret|code|session|session_id|sessionid|sid|auth|password|passwd|sig|signature)$/i;

export function scrubSensitiveUrl(rawUrl: string): string {
  if (!rawUrl) return rawUrl;
  try {
    const u = new URL(rawUrl);
    if (u.username) u.username = "[REDACTED]";
    if (u.password) u.password = "[REDACTED]";
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_RE.test(k)) {
        u.searchParams.set(k, "[REDACTED]");
      }
    }
    return u.toString().replace(/%5BREDACTED%5D/g, "[REDACTED]");
  } catch {
    return rawUrl.replace(
      /([?&](?:token|key|secret|code|session|password|auth)=)[^&#\s]+/gi,
      "$1[REDACTED]",
    );
  }
}

export function scrubDiagnosticText(text: string): string {
  return text
    .replace(
      /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b((?:Cookie|Set-Cookie|Authorization|Proxy-Authorization|X-Api-Key)\s*:\s*)[^\r\n]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /([?&](?:token|access_token|key|api_key|secret|code|session|password)=)[^&#\s"']+/gi,
      "$1[REDACTED]",
    );
}

export interface SnapshotElementRef {
  readonly ref: string;
  readonly cdpSessionId: string;
  readonly executionContextId?: number;
  readonly backendNodeId?: number;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly href?: string;
  readonly inputType?: string;
  readonly disabled?: boolean;
  readonly isPassword?: boolean;
  readonly isCaptcha?: boolean;
  readonly isPaymentSubmit?: boolean;
  /** Text of the row or block around the element, to tell same-named ones apart. */
  readonly context?: string;
  /** Outside the viewport when it was read. */
  readonly offscreen?: boolean;
  readonly frameOffsetX: number;
  readonly frameOffsetY: number;
  readonly box: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

export interface PageSnapshotOutput {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly elements: readonly SnapshotElementRef[];
  /** Identifies the loaded document; a navigation changes it. */
  readonly documentId?: string;
  /** A frame held more elements than one scan reads. */
  readonly moreElements?: boolean;
  /** The action stopped waiting for requests it started; the page may still change. */
  readonly requestsPending?: boolean;
}

export class HumanHandoffRequiredError extends Error {
  readonly pauseForHuman = true;
  constructor(readonly reason: string) {
    super(reason);
    this.name = "HumanHandoffRequiredError";
  }
}

interface RawFrameDomItem {
  readonly localIdx: number;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly href?: string;
  readonly inputType?: string;
  readonly disabled?: boolean;
  readonly isPassword?: boolean;
  readonly isCaptcha?: boolean;
  readonly isPaymentSubmit?: boolean;
  readonly context?: string;
  readonly offscreen?: boolean;
  readonly box: { x: number; y: number; width: number; height: number };
}

interface RawFrameWalkResult {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly items: readonly RawFrameDomItem[];
  readonly more?: boolean;
  readonly iframes: readonly {
    readonly src: string;
    readonly name: string;
    readonly x: number;
    readonly y: number;
    readonly isCaptcha: boolean;
  }[];
}

const FRAME_SNAPSHOT_WALKER_SCRIPT = `(() => {
  const MAX_ITEMS = 500;
  const CAPTCHA_RE = /turnstile|recaptcha|hcaptcha|cf-chl|g-recaptcha|h-captcha/i;
  const PAYMENT_RE = /^(?:pay(?:\\s+now)?|complete\\s+purchase|place\\s+order|confirm\\s+payment|立即支付|确认支付|去付款)$/i;

  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };

  const INTERACTIVE_TAGS = new Set(["a", "button", "input", "textarea", "select", "summary"]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox",
    "option", "checkbox", "radio", "switch", "tab", "menuitem", "slider"
  ]);

  const collected = [];
  const iframes = [];
  let localIdx = 0;

  // Store weak/live map for current snapshot round on window (non-enumerable)
  const liveMap = new Map();
  Object.defineProperty(window, "__mira_snap_nodes__", {
    value: liveMap,
    configurable: true,
    enumerable: false,
    writable: true,
  });

  let more = false;
  const rowTexts = new Map();
  const rowContext = (el, name) => {
    const row = el.closest("tr,li,[role=row],[role=listitem]") || el.parentElement;
    if (!row || row === document.body) return "";
    let text = rowTexts.get(row);
    if (text === undefined) {
      text = (row.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 200);
      rowTexts.set(row, text);
    }
    return (name ? text.split(name).join(" ") : text).replace(/\\s+/g, " ").trim().slice(0, 60);
  };

  const walk = (root) => {
    if (!root || more) return;
    const children = root.children || [];
    for (let i = 0; i < children.length; i++) {
      if (collected.length >= MAX_ITEMS) {
        more = true;
        break;
      }
      const el = children[i];
      const tag = el.tagName ? el.tagName.toLowerCase() : "";

      if (tag === "iframe") {
        if (isVisible(el)) {
          const r = el.getBoundingClientRect();
          const src = el.getAttribute("src") || "";
          const title = el.getAttribute("title") || el.getAttribute("name") || "";
          const isCaptcha = CAPTCHA_RE.test(src) || CAPTCHA_RE.test(title) || CAPTCHA_RE.test(el.className || "");
          iframes.push({ src, name: title, x: r.left, y: r.top, isCaptcha });
          if (isCaptcha) {
            const idx = ++localIdx;
            liveMap.set(idx, el);
            collected.push({
              localIdx: idx,
              tag: "iframe",
              role: "captcha",
              name: title || "CAPTCHA challenge",
              isCaptcha: true,
              box: { x: r.left, y: r.top, width: r.width, height: r.height },
            });
          }
        }
        continue;
      }

      const explicitRole = (el.getAttribute("role") || "").trim().toLowerCase();
      const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : undefined;
      const isContentEditable = el.getAttribute("contenteditable") === "true" || el.isContentEditable === true;
      const isInteractive =
        (INTERACTIVE_TAGS.has(tag) && inputType !== "hidden" && (tag !== "a" || el.hasAttribute("href"))) ||
        INTERACTIVE_ROLES.has(explicitRole) ||
        isContentEditable ||
        typeof el.onclick === "function";

      if (isInteractive && isVisible(el)) {
        const r = el.getBoundingClientRect();
        const role =
          explicitRole ||
          (tag === "a" ? "link" :
           tag === "button" ? "button" :
           tag === "select" ? "combobox" :
           tag === "textarea" || isContentEditable ? "textbox" :
           tag === "input" ? (inputType === "checkbox" || inputType === "radio" ? inputType : inputType === "submit" || inputType === "button" ? "button" : "textbox") :
           tag);

        let label =
          el.getAttribute("aria-label") ||
          el.getAttribute("placeholder") ||
          el.getAttribute("title") ||
          "";
        if (!label && el.id) {
          const lbl = document.querySelector("label[for=" + JSON.stringify(el.id) + "]");
          if (lbl) label = (lbl.innerText || lbl.textContent || "").trim();
        }
        if (!label) {
          const parentLbl = el.closest("label");
          if (parentLbl) label = (parentLbl.innerText || parentLbl.textContent || "").trim();
        }
        const inner = (el.innerText || el.textContent || el.getAttribute("value") || "").replace(/\\s+/g, " ").trim();
        const name = ((tag === "input" || tag === "textarea") ? (label || inner || el.getAttribute("name") || "") : (inner || label)).replace(/\\s+/g, " ").trim().slice(0, 100);

        const isPassword =
          inputType === "password" ||
          (el.getAttribute("autocomplete") || "").toLowerCase().includes("password");
        const isCaptcha =
          CAPTCHA_RE.test(el.id || "") ||
          CAPTCHA_RE.test(el.className || "") ||
          CAPTCHA_RE.test(name);
        const isPaymentSubmit =
          (role === "button" || inputType === "submit") && PAYMENT_RE.test(name);

        let val;
        if (isPassword) {
          val = el.value ? "[REDACTED]" : undefined;
        } else if ("value" in el && typeof el.value === "string" && el.value.length > 0 && tag !== "button") {
          val = el.value.slice(0, 80);
        } else if (isContentEditable && inner) {
          val = inner.slice(0, 80);
        }

        const context = rowContext(el, name);
        const idx = ++localIdx;
        liveMap.set(idx, el);
        collected.push({
          localIdx: idx,
          ...(context ? { context } : {}),
          ...(r.bottom < 0 || r.top > window.innerHeight ? { offscreen: true } : {}),
          tag,
          role,
          name,
          ...(val !== undefined ? { value: val } : {}),
          ...(tag === "a" && el.href ? { href: el.href } : {}),
          ...(inputType ? { inputType } : {}),
          ...(el.disabled || el.getAttribute("aria-disabled") === "true" ? { disabled: true } : {}),
          ...(isPassword ? { isPassword: true } : {}),
          ...(isCaptcha ? { isCaptcha: true } : {}),
          ...(isPaymentSubmit ? { isPaymentSubmit: true } : {}),
          box: { x: r.left, y: r.top, width: r.width, height: r.height },
        });
      }

      if (el.shadowRoot) {
        walk(el.shadowRoot);
      }
      walk(el);
    }
  };

  if (document.body) {
    walk(document.body);
  }

  // Build clean visible text excluding password values
  const bodyText = (document.body ? document.body.innerText : "")
    .replace(/[ \\t]+\\n/g, "\\n")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();

  return {
    url: location.href,
    title: document.title || "",
    text: bodyText,
    items: collected,
    more,
    iframes,
  };
})()`;

const KEY_DEFINITIONS: Readonly<
  Record<string, { key: string; code: string; keyCode: number; text?: string }>
> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

function isErrorPageUrl(rawUrl: string): boolean {
  return /^chrome-error:\/\//i.test(rawUrl.trim());
}

function normalizeBrowserErrorCode(errorText?: string): string {
  const raw = errorText?.trim() ?? "";
  if (!raw) return "ERR_FAILED";
  return raw.replace(/^net::/i, "");
}

function mapEgressCategoryToLoadErrorReason(
  category: string,
): BrowserTabLoadErrorReason | undefined {
  switch (category) {
    case "rule_deny":
      return "blocked_rule";
    case "hard_deny_port":
    case "hard_deny_ip":
    case "public_to_private":
      return "blocked_private";
    case "user_declined":
      return "declined";
    case "dns_error":
      return "dns";
    default:
      return undefined;
  }
}

function buildLoadError(
  rawErrorText: string | undefined,
  egressCategory?: string,
): BrowserTabLoadError {
  const code = normalizeBrowserErrorCode(rawErrorText);
  const mappedReason = egressCategory
    ? mapEgressCategoryToLoadErrorReason(egressCategory)
    : undefined;
  const reason: BrowserTabLoadErrorReason =
    mappedReason ?? (code === "ERR_NAME_NOT_RESOLVED" ? "dns" : "network");
  return { code, reason };
}

export interface PageControllerOptions {
  readonly tabId: string;
  readonly connection: CdpConnection;
  readonly targetId: string;
  readonly mainSessionId: string;
  readonly browserContextId?: string;
  readonly downloadsDir: string;
  readonly screenshotDir: string;
  readonly storageHydrationScript?: string;
  /** Origins whose one-time migration hydration script should be marked applied once visited. */
  readonly pendingHydrationOrigins?: readonly string[];
  /** Called once per origin when a document on that origin commits with the hydration script active. */
  readonly onOriginHydrated?: (origin: string) => void;
  readonly headed?: boolean;
  /** The page target is gone (window closed or crashed). */
  readonly onDetached?: () => void;
  readonly onWindowOpen?: (url: string) => void;
  /** The host created a page on this page's behalf and waits for it to be taken over. */
  readonly onPopupCreated?: (targetId: string) => void;
  readonly onChallengeStarted?: () => void;
  readonly onChallengeCleared?: () => void;
  readonly onCursor?: (ev: BrowserCursorEvent) => void;
  /**
   * Lets the on-screen pointer reach its target before the input lands. Resolves
   * `true` if time passed, and throws if the agent lost control meanwhile.
   */
  readonly settlePointer?: () => Promise<boolean>;
  readonly onDialog?: (rec: BrowserDialogRecord) => void;
  readonly onPageUpdated?: (info: {
    readonly url?: string;
    readonly title?: string;
    readonly loading?: boolean;
    readonly loadError?: BrowserTabLoadError;
  }) => void;
  readonly onUncaughtError?: () => void;
  readonly onFailedRequest?: () => void;
}

/** Longest wait for the requests and navigation an action started. */
const SETTLE_LIMIT_MS = 3_000;
/** How long after it was sent a request is awaited; a read that takes longer is a long poll. */
const UNRETURNED_REQUEST_MS = 2_000;
/** The least a response body gets once its headers are in, however late they were. */
const RESPONSE_BODY_MS = 1_000;
/** Content types that are read as they arrive and need never end. */
const STREAM_CONTENT_TYPE =
  /^(text\/event-stream|application\/(x-)?ndjson|application\/(stream\+json|jsonl)|multipart\/x-mixed-replace)\b/i;
const MAX_HANGING_REQUESTS = 100;
/** Keys of requests that only read. A write is always awaited: skipping one invites a resubmit. */
const READ_REQUEST = /^(GET|HEAD) /;
/** Request kinds whose response can still change the page. */
const PAGE_CHANGING_REQUESTS: Record<string, true> = {
  Document: true,
  Script: true,
  XHR: true,
  Fetch: true,
};

/** A frame other than the main document that an action is aimed at. */
interface SettleFrame {
  readonly cdpSessionId: string;
  readonly executionContextId?: number;
}

/** Minimum spacing between page-cursor probes on `mouseMoved`. */
export const CURSOR_PROBE_INTERVAL_MS = 60;
const MAX_SELECTION_CHARS = 20_000;
const MAX_ICON_BYTES = 32 * 1024;

/** Keeps only plain CSS cursor keywords (`pointer`, `text`, `ew-resize` …); URLs and lists are dropped. */
export function sanitizeCssCursor(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  return /^[a-z-]+$/.test(v) && v.length <= 32 ? v : undefined;
}

/**
 * Per-tab CDP controller implementing action semantics, OOPIF
 * auto-attach, JS dialog recovery, Playwright-grade actionability checks,
 * credential/CAPTCHA auto-pause, and takeover input injection.
 */
export class BrowserPageController {
  private mainSessionId: string;
  private currentUrl = "about:blank";
  private currentTitle = "";
  private loading = false;
  private viewport: BrowserViewportSize = {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  };
  private readonly childSessions = new Map<
    string,
    { targetId: string; url: string; title: string }
  >();
  private refMap = new Map<string, SnapshotElementRef>();
  private readonly nodeKeyToRef = new Map<string, string>();
  private refSeq = 0;
  private readonly consoleLogs: BrowserConsoleDiagnostic[] = [];
  private readonly failedRequests: BrowserNetworkDiagnostic[] = [];
  private readonly dialogs: BrowserDialogRecord[] = [];
  private readonly inflightRequestUrls = new Map<
    string,
    { method: string; url: string; type?: string; frameId?: string }
  >();
  private static readonly MAX_EGRESS_BLOCKS = 200;
  private readonly egressBlockByUrl = new Map<string, string>();
  private readonly egressBlockByOrigin = new Map<string, string>();
  private readonly navEgressBlockCategoryByUrl = new Map<string, string>();
  private readonly navEgressBlockCategoryByOrigin = new Map<string, string>();
  private loadErrorState: BrowserTabLoadError | undefined;
  private pendingNavUrl: string | undefined;
  private lastFailedDocUrl: string | undefined;
  private readonly loadWaiters = new Set<() => void>();
  /** Page-changing requests still in flight, by id. */
  private readonly pendingRequests = new Map<
    string,
    { seq: number; key: string; startedAt: number; respondedAt?: number; stream?: boolean }
  >();
  /** Method and path of reads and streams that did not return in time; later ones are not awaited. */
  private readonly hangingRequests = new Set<string>();
  private requestSeq = 0;
  /** The last action gave up on a request; reported by the next snapshot. */
  private requestsAbandoned = false;
  private readonly requestWaiters = new Set<() => void>();
  private nextDialogPolicy: { accept: boolean; promptText?: string } | null = null;
  private activeModifiers = 0;
  private lastCursorProbeAt = 0;
  private unsubscribeEvents?: () => void;
  private hydrationScriptId: string | undefined;
  private pendingHydrationOrigins = new Set<string>();
  private hydrationScriptQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: PageControllerOptions) {
    this.mainSessionId = options.mainSessionId;
    if (options.pendingHydrationOrigins) {
      for (const origin of options.pendingHydrationOrigins) {
        this.pendingHydrationOrigins.add(origin);
      }
    }
  }

  get cdpSessionId(): string {
    return this.mainSessionId;
  }

  /** Site icon as a `data:` URL. */
  get icon(): string | undefined {
    return this.currentIcon;
  }

  private currentIcon: string | undefined;
  private currentIconUrl = "";
  private challenge = false;
  private readonly challengeWaiters = new Set<() => void>();

  get url(): string {
    return this.currentUrl;
  }

  get title(): string {
    return this.currentTitle;
  }

  get isLoading(): boolean {
    return this.loading;
  }

  get loadError(): BrowserTabLoadError | undefined {
    return this.loadErrorState;
  }

  get currentViewport(): BrowserViewportSize {
    return this.viewport;
  }

  /** The main document is a Cloudflare challenge (`cf-mitigated: challenge`). */
  get challengeActive(): boolean {
    return this.challenge;
  }

  waitForChallengeCleared(timeoutMs: number): Promise<boolean> {
    if (!this.challenge) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.challengeWaiters.delete(done);
        resolve(!this.challenge);
      };
      const timer = setTimeout(done, timeoutMs);
      this.challengeWaiters.add(done);
    });
  }

  /** Snapshot once the in-flight navigation has loaded. */
  async snapshotAfterLoad(timeoutMs = 8_000): Promise<PageSnapshotOutput> {
    if (this.loading) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.loadWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        this.loadWaiters.add(done);
      });
    }
    return this.snapshot();
  }

  async initialize(): Promise<void> {
    this.unsubscribeEvents = this.options.connection.onEvent((ev) =>
      this.handleCdpEvent(ev),
    );

    await this.enableDomainsForSession(this.mainSessionId, true);

    // Enable auto-attach for cross-origin iframes (OOPIF) & workers
    await this.options.connection
      .send(
        "Target.setAutoAttach",
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        },
        { sessionId: this.mainSessionId },
      )
      .catch(() => {});

    // Set safe download directory (executable extensions are removed immediately on completion)
    if (!this.options.connection.managedExternally || this.options.browserContextId) {
      await this.options.connection
        .send("Browser.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: this.options.downloadsDir,
          eventsEnabled: true,
          ...(this.options.browserContextId
            ? { browserContextId: this.options.browserContextId }
            : {}),
        })
        .catch(() => {});
    }

    if (this.options.storageHydrationScript) {
      await this.updateStorageHydration(
        this.options.storageHydrationScript,
        this.options.pendingHydrationOrigins,
      );
    }

    await this.applyViewport(this.viewport);
  }

  updateStorageHydration(
    script: string | undefined,
    pendingOrigins?: readonly string[],
  ): Promise<void> {
    this.pendingHydrationOrigins = new Set(pendingOrigins ?? []);
    const next = this.hydrationScriptQueue.then(async () => {
      if (this.hydrationScriptId) {
        const oldId = this.hydrationScriptId;
        this.hydrationScriptId = undefined;
        await this.options.connection
          .send(
            "Page.removeScriptToEvaluateOnNewDocument",
            { identifier: oldId },
            { sessionId: this.mainSessionId },
          )
          .catch(() => {});
      }
      if (script) {
        const added = await this.options.connection
          .send<{ identifier?: string }>(
            "Page.addScriptToEvaluateOnNewDocument",
            { source: script },
            { sessionId: this.mainSessionId },
          )
          .catch(() => undefined);
        if (typeof added?.identifier === "string" && added.identifier) {
          this.hydrationScriptId = added.identifier;
        }
      }
    });
    this.hydrationScriptQueue = next.catch(() => {});
    return next;
  }

  private markHydratedOriginFromUrl(rawUrl: string): void {
    if (this.pendingHydrationOrigins.size === 0) return;
    if (!/^https?:\/\//i.test(rawUrl)) return;
    let origin: string;
    try {
      origin = new URL(rawUrl).origin;
    } catch {
      return;
    }
    if (!this.pendingHydrationOrigins.delete(origin)) return;
    this.options.onOriginHydrated?.(origin);
  }

  private async enableDomainsForSession(
    sessionId: string,
    isMain: boolean,
  ): Promise<void> {
    const conn = this.options.connection;
    await Promise.all([
      conn.send("Page.enable", {}, { sessionId }).catch(() => {}),
      conn.send("Runtime.enable", {}, { sessionId }).catch(() => {}),
      conn.send("DOM.enable", {}, { sessionId }).catch(() => {}),
      conn.send("Network.enable", {}, { sessionId }).catch(() => {}),
      ...(isMain
        ? [conn.send("Log.enable", {}, { sessionId }).catch(() => {})]
        : []),
    ]);
  }

  private handleCdpEvent(ev: CdpEventMessage): void {
    // Track OOPIF child sessions attached under this page
    if (
      ev.method === "Target.attachedToTarget" &&
      ev.sessionId === this.mainSessionId &&
      ev.params
    ) {
      const childSid = typeof ev.params.sessionId === "string" ? ev.params.sessionId : "";
      const info = (ev.params.targetInfo ?? {}) as {
        targetId?: string;
        type?: string;
        url?: string;
        title?: string;
      };
      if (childSid && (info.type === "iframe" || info.type === "page")) {
        this.childSessions.set(childSid, {
          targetId: info.targetId ?? "",
          url: info.url ?? "",
          title: info.title ?? "",
        });
        void this.enableDomainsForSession(childSid, false);
      }
      return;
    }

    if (ev.method === "Target.detachedFromTarget" && ev.params) {
      const childSid = typeof ev.params.sessionId === "string" ? ev.params.sessionId : "";
      if (childSid === this.mainSessionId) {
        this.options.onDetached?.();
        return;
      }
      if (childSid) this.childSessions.delete(childSid);
      return;
    }

    // Download safety guard: delete blocked executable file types immediately
    if (ev.method === "Browser.downloadProgress" && ev.params) {
      if (ev.params.state === "completed" && typeof ev.params.filePath === "string") {
        const ext = path.extname(ev.params.filePath).toLowerCase();
        if (BLOCKED_DOWNLOAD_EXTENSIONS.has(ext)) {
          try {
            fs.rmSync(ev.params.filePath, { force: true });
          } catch {
            // ignore
          }
        }
      }
      return;
    }

    const isRelevantSession =
      ev.sessionId === this.mainSessionId ||
      (ev.sessionId !== undefined && this.childSessions.has(ev.sessionId));
    if (!isRelevantSession || !ev.sessionId) return;

    // JavaScript modal dialogs (`alert`, `confirm`, `prompt`, `beforeunload`)
    if (ev.method === "Page.javascriptDialogOpening" && ev.params) {
      const rawType = String(ev.params.type ?? "alert");
      const dialogType: BrowserDialogRecord["type"] =
        rawType === "confirm" || rawType === "prompt" || rawType === "beforeunload"
          ? rawType
          : "alert";
      const message = scrubDiagnosticText(String(ev.params.message ?? ""));

      let accept = true;
      let promptText: string | undefined;
      if (this.nextDialogPolicy && (dialogType === "confirm" || dialogType === "prompt")) {
        accept = this.nextDialogPolicy.accept;
        promptText = this.nextDialogPolicy.promptText;
        this.nextDialogPolicy = null;
      } else if (dialogType === "prompt") {
        accept = false;
      }

      const rec: BrowserDialogRecord = {
        type: dialogType,
        message,
        action: accept ? "accept" : "dismiss",
        ...(promptText !== undefined ? { promptText } : {}),
        timestamp: Date.now(),
      };
      this.pushBounded(this.dialogs, rec);
      this.options.onDialog?.(rec);

      void this.options.connection
        .send(
          "Page.handleJavaScriptDialog",
          {
            accept,
            ...(promptText !== undefined ? { promptText } : {}),
          },
          { sessionId: ev.sessionId, timeoutMs: 3_000 },
        )
        .catch(() => {});
      return;
    }

    if (ev.sessionId === this.mainSessionId) {
      if (ev.method === "Target.popupCreated" && typeof ev.params?.targetId === "string") {
        this.options.onPopupCreated?.(ev.params.targetId);
      }
      if (ev.method === "Page.windowOpen" && typeof ev.params?.url === "string") {
        this.options.onWindowOpen?.(ev.params.url);
      }
      if (
        ev.method === "Page.frameStartedLoading" &&
        ev.params?.frameId === this.options.targetId
      ) {
        this.loading = true;
        this.options.onPageUpdated?.({ loading: true });
      } else if (ev.method === "Page.loadEventFired") {
        this.loading = false;
        for (const fn of this.loadWaiters) fn();
        this.loadWaiters.clear();
        if (!this.loadErrorState) {
          this.navEgressBlockCategoryByUrl.clear();
          this.navEgressBlockCategoryByOrigin.clear();
          this.pendingNavUrl = undefined;
          this.lastFailedDocUrl = undefined;
          this.options.onPageUpdated?.({ loading: false });
          void this.refreshPageIdentity().catch(() => {});
        } else {
          this.options.onPageUpdated?.({ loading: false });
        }
      } else if (
        ev.method === "Page.frameStoppedLoading" &&
        ev.params?.frameId === this.options.targetId &&
        this.loading
      ) {
        // Downloads and stopped navigations never fire a load event.
        this.loading = false;
        this.options.onPageUpdated?.({ loading: false });
      } else if (ev.method === "Page.frameNavigated" && ev.params?.frame) {
        const frame = ev.params.frame as {
          parentId?: string;
          url?: string;
          name?: string;
          unreachableUrl?: string;
        };
        // A popup's first request can start before network events are on, so its failure
        // is only visible in the error page.
        if (!frame.parentId && frame.unreachableUrl && !this.loadErrorState) {
          this.setUnreachable(frame.unreachableUrl);
        }
        if (typeof frame.url === "string" && !isErrorPageUrl(frame.url) && !this.loadErrorState) {
          this.markHydratedOriginFromUrl(frame.url);
        }
        if (!frame.parentId && typeof frame.url === "string") {
          if (isErrorPageUrl(frame.url) || this.loadErrorState) {
            return;
          }
          if (/^(?:about:|data:)/i.test(frame.url)) {
            this.clearNavigationErrorState();
          }
          this.currentUrl = frame.url;
          this.options.onPageUpdated?.({ url: frame.url });
        }
      }
    }

    // Console & Exception diagnostics (scrubbed)
    if (ev.method === "Runtime.consoleAPICalled" && ev.params) {
      const rawType = String(ev.params.type ?? "log");
      const level: BrowserConsoleDiagnostic["level"] =
        rawType === "error"
          ? "error"
          : rawType === "warning" || rawType === "warn"
            ? "warn"
            : rawType === "info"
              ? "info"
              : "log";
      const argsArr = Array.isArray(ev.params.args) ? ev.params.args : [];
      const rawText = argsArr
        .map((a: unknown) => {
          if (!a || typeof a !== "object") return String(a);
          const r = a as Record<string, unknown>;
          if (r.value !== undefined) return String(r.value);
          if (typeof r.description === "string") return r.description;
          return "[object]";
        })
        .join(" ");
      this.pushBounded(this.consoleLogs, {
        level,
        text: scrubDiagnosticText(rawText).slice(0, 1200),
        url: scrubSensitiveUrl(this.currentUrl),
        timestamp: Date.now(),
      });
      return;
    }

    if (ev.method === "Runtime.exceptionThrown" && ev.params?.exceptionDetails) {
      const d = ev.params.exceptionDetails as {
        text?: string;
        url?: string;
        exception?: { description?: string };
      };
      const text = scrubDiagnosticText(
        d.exception?.description ?? d.text ?? "Uncaught page exception",
      ).slice(0, 1500);
      this.pushBounded(this.consoleLogs, {
        level: "exception",
        text,
        ...(d.url ? { url: scrubSensitiveUrl(d.url) } : {}),
        timestamp: Date.now(),
      });
      this.options.onUncaughtError?.();
      return;
    }

    // Network diagnostics (no request bodies, headers & tokens scrubbed)
    if (ev.method === "Network.requestWillBeSent" && ev.params) {
      const reqId = typeof ev.params.requestId === "string" ? ev.params.requestId : "";
      const req = (ev.params.request ?? {}) as { method?: string; url?: string };
      const reqType = typeof ev.params.type === "string" ? ev.params.type : undefined;
      const frameId = typeof ev.params.frameId === "string" ? ev.params.frameId : undefined;
      if (reqId && reqType && PAGE_CHANGING_REQUESTS[reqType]) {
        this.pendingRequests.set(reqId, {
          seq: ++this.requestSeq,
          key: `${req.method ?? "GET"} ${req.url?.split("?")[0] ?? ""}`,
          startedAt: Date.now(),
        });
        if (this.pendingRequests.size > 500) {
          this.pendingRequests.delete(this.pendingRequests.keys().next().value!);
        }
      }
      if (reqId && typeof req.url === "string" && /^https?:\/\//i.test(req.url)) {
        this.inflightRequestUrls.set(reqId, {
          method: req.method ?? "GET",
          url: scrubSensitiveUrl(req.url),
          ...(reqType ? { type: reqType } : {}),
          ...(frameId ? { frameId } : {}),
        });
        if (this.inflightRequestUrls.size > 500) {
          const firstKey = this.inflightRequestUrls.keys().next().value;
          if (firstKey) this.inflightRequestUrls.delete(firstKey);
        }
      }
      return;
    }

    if (ev.method === "Network.loadingFinished" && typeof ev.params?.requestId === "string") {
      this.finishRequest(ev.params.requestId);
      return;
    }

    if (ev.method === "Network.responseReceived" && ev.params) {
      const reqId = typeof ev.params.requestId === "string" ? ev.params.requestId : "";
      const resp = (ev.params.response ?? {}) as {
        status?: number;
        url?: string;
        headers?: Record<string, string>;
      };
      const isMainDocument =
        ev.sessionId === this.mainSessionId &&
        ev.params.type === "Document" &&
        ev.params.frameId === this.options.targetId;
      if (isMainDocument) {
        this.setChallenge(
          Object.entries(resp.headers ?? {}).some(
            ([k, v]) => k.toLowerCase() === "cf-mitigated" && v.toLowerCase() === "challenge",
          ),
        );
      }
      const pending = this.pendingRequests.get(reqId);
      if (pending) {
        pending.respondedAt = Date.now();
        pending.stream = STREAM_CONTENT_TYPE.test(
          Object.entries(resp.headers ?? {}).find(([k]) => k.toLowerCase() === "content-type")?.[1] ??
            "",
        );
        for (const fn of this.requestWaiters) fn();
      }
      const tracked = this.inflightRequestUrls.get(reqId);
      const scrubbedRespUrl = scrubSensitiveUrl(resp.url ?? tracked?.url ?? "");
      if (typeof resp.status === "number" && resp.status < 400) {
        const origin = this.normalizeOrigin(scrubbedRespUrl);
        if (origin) this.egressBlockByOrigin.delete(origin);
        if (isMainDocument && !isErrorPageUrl(scrubbedRespUrl)) {
          this.clearNavigationErrorState();
        }
      } else if (typeof resp.status === "number" && resp.status >= 400) {
        const blockedReason =
          resp.status === 403 ? this.lookupEgressBlock(scrubbedRespUrl) : undefined;
        if (isMainDocument && resp.status === 403) {
          const category = this.lookupNavEgressBlockCategory(scrubbedRespUrl);
          if (category) {
            this.lastFailedDocUrl = scrubbedRespUrl;
            this.loadErrorState = buildLoadError("HTTP_403", category);
            this.currentUrl = this.pendingNavUrl ?? scrubbedRespUrl;
            this.currentTitle = "";
            this.options.onPageUpdated?.({
              url: this.currentUrl,
              title: this.currentTitle,
              loadError: this.loadErrorState,
            });
          }
        }
        this.pushBounded(this.failedRequests, {
          method: tracked?.method ?? "GET",
          url: scrubbedRespUrl,
          status: resp.status,
          ...(blockedReason ? { blockedReason } : {}),
          timestamp: Date.now(),
        });
        this.options.onFailedRequest?.();
      }
      return;
    }

    if (ev.method === "Network.loadingFailed" && ev.params) {
      const reqId = typeof ev.params.requestId === "string" ? ev.params.requestId : "";
      this.finishRequest(reqId);
      const tracked = this.inflightRequestUrls.get(reqId);
      this.inflightRequestUrls.delete(reqId);
      if (ev.params.canceled === true) return;
      if (tracked) {
        const errorText =
          typeof ev.params.errorText === "string" ? ev.params.errorText : undefined;
        const egressReason = this.lookupEgressBlock(tracked.url);
        const blockedReason =
          egressReason ??
          (typeof ev.params.blockedReason === "string"
            ? ev.params.blockedReason
            : undefined);
        const failedType =
          typeof ev.params.type === "string" ? ev.params.type : tracked.type;
        const isMainDocument =
          ev.sessionId === this.mainSessionId &&
          failedType === "Document" &&
          tracked.frameId === this.options.targetId;
        if (isMainDocument && errorText !== "net::ERR_ABORTED") {
          this.lastFailedDocUrl = tracked.url;
          const category = this.lookupNavEgressBlockCategory(tracked.url);
          this.loadErrorState = buildLoadError(errorText, category);
          this.currentUrl = this.pendingNavUrl ?? tracked.url;
          this.currentTitle = "";
          this.options.onPageUpdated?.({
            url: this.currentUrl,
            title: this.currentTitle,
            loadError: this.loadErrorState,
          });
        }
        this.pushBounded(this.failedRequests, {
          method: tracked.method,
          url: tracked.url,
          ...(errorText ? { errorText } : {}),
          ...(blockedReason ? { blockedReason } : {}),
          timestamp: Date.now(),
        });
        this.options.onFailedRequest?.();
      }
    }
  }

  /** Refreshes the tab's title and declared site icon after a page load. */
  private async refreshPageIdentity(): Promise<void> {
    const url = this.currentUrl;
    const { title, icon } = JSON.parse(
      await this.evaluate(
        `JSON.stringify({ title: document.title, icon: document.querySelector('link[rel~="icon"]')?.href ?? "" })`,
      ),
    ) as { readonly title: string; readonly icon: string };
    if (url !== this.currentUrl) return;
    this.currentTitle = title;
    if (icon !== this.currentIconUrl) {
      this.currentIconUrl = icon;
      this.currentIcon = undefined;
      const loaded = await this.loadIcon(icon, url).catch(() => undefined);
      if (this.currentIconUrl !== icon) return;
      this.currentIcon = loaded;
    }
    this.options.onPageUpdated?.({ title });
  }

  /** Loads through the page's own network path, so outbound rules still apply. */
  private async loadIcon(icon: string, pageUrl: string): Promise<string | undefined> {
    if (/^data:image\//i.test(icon)) return icon.length <= MAX_ICON_BYTES ? icon : undefined;
    // A windowless browser never fetches icons itself; do not reach third parties for one.
    if (
      !/^https?:/i.test(icon) ||
      (!this.options.headed && new URL(icon).origin !== new URL(pageUrl).origin)
    ) {
      return undefined;
    }
    const conn = this.options.connection;
    const target = { sessionId: this.mainSessionId };
    const { resource } = await conn.send<{
      resource: {
        success: boolean;
        httpStatusCode?: number;
        stream?: string;
        headers?: Record<string, string>;
      };
    }>(
      "Network.loadNetworkResource",
      {
        frameId: this.options.targetId,
        url: icon,
        options: { disableCache: false, includeCredentials: false },
      },
      target,
    );
    if (!resource.stream) return undefined;
    try {
      const type = Object.entries(resource.headers ?? {}).find(
        ([k]) => k.toLowerCase() === "content-type",
      )?.[1];
      const mime = /^image\/[\w.+-]+/i.exec(type ?? "")?.[0];
      if (!resource.success || resource.httpStatusCode !== 200 || !mime) return undefined;
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const part = await conn.send<{ data: string; base64Encoded?: boolean; eof: boolean }>(
          "IO.read",
          { handle: resource.stream },
          target,
        );
        const chunk = Buffer.from(part.data, part.base64Encoded ? "base64" : "utf8");
        size += chunk.length;
        if (size > MAX_ICON_BYTES) return undefined;
        chunks.push(chunk);
        if (part.eof) break;
      }
      return `data:${mime};base64,${Buffer.concat(chunks).toString("base64")}`;
    } finally {
      await conn.send("IO.close", { handle: resource.stream }, target).catch(() => {});
    }
  }

  private setChallenge(active: boolean): void {
    if (this.challenge === active) return;
    this.challenge = active;
    if (active) {
      this.options.onChallengeStarted?.();
      return;
    }
    for (const done of [...this.challengeWaiters]) done();
    this.options.onChallengeCleared?.();
  }

  private pushBounded<T>(arr: T[], item: T): void {
    arr.push(item);
    if (arr.length > MAX_DIAGNOSTIC_ITEMS) {
      arr.shift();
    }
  }

  private emitCursor(
    kind: BrowserCursorActionKind,
    x?: number,
    y?: number,
    label?: string,
    extra?: {
      readonly box?: BrowserDomHighlightBox;
      readonly deltaY?: number;
    },
  ): void {
    this.options.onCursor?.({
      tabId: this.options.tabId,
      kind,
      ...(x !== undefined ? { x: Math.round(x) } : {}),
      ...(y !== undefined ? { y: Math.round(y) } : {}),
      ...(extra?.box ? { box: extra.box } : {}),
      ...(extra?.deltaY !== undefined ? { deltaY: extra.deltaY } : {}),
      ...(label ? { label } : {}),
      timestamp: Date.now(),
    });
  }

  setNextDialogPolicy(accept: boolean, promptText?: string): void {
    this.nextDialogPolicy = {
      accept,
      ...(promptText !== undefined ? { promptText } : {}),
    };
  }

  async clearCache(): Promise<void> {
    await this.options.connection
      .send(
        "Network.clearBrowserCache",
        {},
        { sessionId: this.mainSessionId, timeoutMs: 3_000 },
      )
      .catch(() => {});
  }

  private finishRequest(requestId: string): void {
    const request = this.pendingRequests.get(requestId);
    if (!request) return;
    this.pendingRequests.delete(requestId);
    if (Date.now() - request.startedAt < UNRETURNED_REQUEST_MS) this.hangingRequests.delete(request.key);
    for (const fn of this.requestWaiters) fn();
  }

  /**
   * How much longer the requests started after `startedAfter` are worth waiting for,
   * or 0 when none are. Also notes requests of any age that are not returning.
   */
  private requestWaitMs(startedAfter: number): number {
    const now = Date.now();
    let wait = 0;
    for (const request of this.pendingRequests.values()) {
      if (this.hangingRequests.has(request.key)) continue;
      const unreturned = request.startedAt + UNRETURNED_REQUEST_MS;
      const deadline = request.stream
        ? 0
        : request.respondedAt === undefined
          ? unreturned
          : Math.max(unreturned, request.respondedAt + RESPONSE_BODY_MS);
      if (deadline <= now) {
        if (request.seq > startedAfter) this.requestsAbandoned = true;
        // Said once for these: later ones are skipped without waiting or remarking on it.
        if (request.stream || READ_REQUEST.test(request.key)) {
          this.hangingRequests.add(request.key);
          if (this.hangingRequests.size > MAX_HANGING_REQUESTS) {
            this.hangingRequests.delete(this.hangingRequests.values().next().value!);
          }
        }
      } else if (request.seq > startedAfter) {
        wait = Math.max(wait, deadline - now);
      }
    }
    return wait;
  }

  private async evaluateQuietly(
    expression: string,
    frame: SettleFrame,
    timeoutMs: number,
  ): Promise<void> {
    // A navigation destroys the context mid-wait; the caller waits for the load instead.
    await this.options.connection
      .send(
        "Runtime.evaluate",
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
          ...(frame.executionContextId !== undefined ? { contextId: frame.executionContextId } : {}),
        },
        { sessionId: frame.cdpSessionId, timeoutMs },
      )
      .catch(() => {});
  }

  private waitForSignal(waiters: Set<() => void>, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      waiters.add(done);
    });
  }

  /**
   * Runs `input`, then returns once what it set off has landed: DOM changes,
   * short timers, requests and navigation. Bounded even if the page never rests.
   */
  private async settleAfter(input: () => Promise<unknown>, target?: SettleFrame): Promise<void> {
    const main: SettleFrame = { cdpSessionId: this.mainSessionId };
    const frames =
      target && (target.cdpSessionId !== main.cdpSessionId || target.executionContextId !== undefined)
        ? [main, target]
        : [main];
    const startedAfter = this.requestSeq;
    this.requestsAbandoned = false;
    await Promise.all(frames.map((f) => this.evaluateQuietly(SETTLE_ARM_SCRIPT, f, 1_000)));
    try {
      await input();
      const deadline = Date.now() + SETTLE_LIMIT_MS;
      for (;;) {
        await Promise.all(frames.map((f) => this.evaluateQuietly(SETTLE_WAIT_SCRIPT, f, 1_500)));
        const left = deadline - Date.now();
        if (left <= 0) {
          this.noteUnfinishedRequests(startedAfter);
          return;
        }
        if (this.loading) {
          await this.waitForSignal(this.loadWaiters, left);
          continue;
        }
        const requests = this.requestWaitMs(startedAfter);
        if (requests <= 0) return;
        await this.waitForSignal(this.requestWaiters, Math.min(left, requests));
      }
    } finally {
      await Promise.all(frames.map((f) => this.evaluateQuietly(SETTLE_DISPOSE_SCRIPT, f, 1_000)));
    }
  }

  async navigate(
    url: string,
    options?: { readonly allowLoadError?: boolean; readonly bypassCache?: boolean },
  ): Promise<PageSnapshotOutput> {
    this.emitCursor("thinking", undefined, undefined, `Opening ${scrubSensitiveUrl(url)}`);
    this.refMap.clear();
    this.nodeKeyToRef.clear();
    this.refSeq = 0;
    this.clearNavigationErrorState();
    this.pendingNavUrl = url;
    const loadDone = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.loadWaiters.delete(onDone);
        resolve();
      }, 8_000);
      timer.unref?.();
      const onDone = () => {
        clearTimeout(timer);
        resolve();
      };
      this.loadWaiters.add(onDone);
    });

    if (options?.bypassCache) {
      await this.options.connection
        .send("Network.setCacheDisabled", { cacheDisabled: true }, { sessionId: this.mainSessionId })
        .catch(() => {});
    }
    const startedAfter = this.requestSeq;
    try {
      const navRes = await this.options.connection.send<{ errorText?: string }>(
        "Page.navigate",
        { url },
        { sessionId: this.mainSessionId },
      );
      if (navRes.errorText && navRes.errorText !== "net::ERR_ABORTED") {
        this.loading = false;
        for (const fn of this.loadWaiters) fn();
        this.loadWaiters.clear();
        const category =
          this.lookupNavEgressBlockCategory(this.lastFailedDocUrl ?? url) ??
          this.lookupNavEgressBlockCategory(url);
        this.loadErrorState = buildLoadError(navRes.errorText, category);
        this.currentUrl = url;
        this.currentTitle = "";
        this.options.onPageUpdated?.({
          url: this.currentUrl,
          title: this.currentTitle,
          loading: false,
          loadError: this.loadErrorState,
        });
        if (!options?.allowLoadError) {
          throw new Error(`Navigation to "${scrubSensitiveUrl(url)}" failed: ${navRes.errorText}`);
        }
        return {
          url: this.currentUrl,
          title: this.currentTitle,
          text: "",
          elements: [],
        };
      }
      await loadDone;
      await this.settleLoaded(startedAfter);
      if (this.loadErrorState) {
        this.currentUrl = url;
        this.currentTitle = "";
        this.options.onPageUpdated?.({
          url: this.currentUrl,
          title: this.currentTitle,
          loading: false,
          loadError: this.loadErrorState,
        });
        return {
          url: this.currentUrl,
          title: this.currentTitle,
          text: "",
          elements: [],
        };
      }
      this.pendingNavUrl = undefined;
      return this.snapshot();
    } finally {
      if (options?.bypassCache) {
        await this.options.connection
          .send(
            "Network.setCacheDisabled",
            { cacheDisabled: false },
            { sessionId: this.mainSessionId },
          )
          .catch(() => {});
      }
    }
  }

  async goBack(): Promise<PageSnapshotOutput> {
    const hist = await this.options.connection.send<{
      currentIndex: number;
      entries: Array<{ id: number; url: string }>;
    }>("Page.getNavigationHistory", {}, { sessionId: this.mainSessionId });
    if (hist.currentIndex <= 0) {
      throw new Error("No previous entry in tab navigation history.");
    }
    const target = hist.entries[hist.currentIndex - 1]!;
    this.clearNavigationErrorState();
    this.pendingNavUrl = target.url;
    await this.settleAfter(() =>
      this.options.connection.send(
        "Page.navigateToHistoryEntry",
        { entryId: target.id },
        { sessionId: this.mainSessionId },
      ),
    );
    return this.snapshot();
  }

  async goForward(): Promise<PageSnapshotOutput> {
    const hist = await this.options.connection.send<{
      currentIndex: number;
      entries: Array<{ id: number; url: string }>;
    }>("Page.getNavigationHistory", {}, { sessionId: this.mainSessionId });
    if (hist.currentIndex + 1 >= hist.entries.length) {
      throw new Error("No forward entry in tab navigation history.");
    }
    const target = hist.entries[hist.currentIndex + 1]!;
    this.clearNavigationErrorState();
    this.pendingNavUrl = target.url;
    await this.settleAfter(() =>
      this.options.connection.send(
        "Page.navigateToHistoryEntry",
        { entryId: target.id },
        { sessionId: this.mainSessionId },
      ),
    );
    return this.snapshot();
  }

  async reload(options?: { readonly ignoreCache?: boolean }): Promise<PageSnapshotOutput> {
    this.clearNavigationErrorState();
    this.pendingNavUrl = this.currentUrl;
    await this.settleAfter(() =>
      this.options.connection.send(
        "Page.reload",
        options?.ignoreCache ? { ignoreCache: true } : {},
        { sessionId: this.mainSessionId },
      ),
    );
    return this.snapshot();
  }

  async applyViewport(vp: Partial<BrowserViewportSize>): Promise<BrowserViewportSize> {
    this.viewport = {
      width: Math.max(240, Math.min(3840, Math.round(vp.width ?? this.viewport.width))),
      height: Math.max(240, Math.min(2400, Math.round(vp.height ?? this.viewport.height))),
      deviceScaleFactor: vp.deviceScaleFactor ?? this.viewport.deviceScaleFactor,
      mobile: vp.mobile ?? this.viewport.mobile,
    };
    await this.options.connection.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: this.viewport.width,
        height: this.viewport.height,
        deviceScaleFactor: this.viewport.deviceScaleFactor,
        mobile: this.viewport.mobile,
      },
      { sessionId: this.mainSessionId },
    );
    return this.viewport;
  }

  private async evaluateFrameWalk(
    sessionId: string,
    contextId?: number,
  ): Promise<RawFrameWalkResult | undefined> {
    try {
      const res = await this.options.connection.send<{
        result?: { value?: RawFrameWalkResult };
      }>(
        "Runtime.evaluate",
        {
          expression: FRAME_SNAPSHOT_WALKER_SCRIPT,
          ...(contextId !== undefined ? { contextId } : {}),
          returnByValue: true,
          awaitPromise: true,
        },
        { sessionId, timeoutMs: 6_000 },
      );
      return res.result?.value;
    } catch {
      return undefined;
    }
  }

  /** The settle limit ran out: notes whether requests of this action are still expected. */
  private noteUnfinishedRequests(startedAfter: number): void {
    for (const request of this.pendingRequests.values()) {
      if (request.seq > startedAfter && !this.hangingRequests.has(request.key)) {
        this.requestsAbandoned = true;
      }
    }
  }

  /** Settle for a document that has just loaded: there is no input to run. */
  private async settleLoaded(startedAfter: number): Promise<void> {
    const main: SettleFrame = { cdpSessionId: this.mainSessionId };
    const deadline = Date.now() + SETTLE_LIMIT_MS;
    this.requestsAbandoned = false;
    for (;;) {
      await this.evaluateQuietly(SETTLE_WAIT_SCRIPT, main, 1_500);
      const left = deadline - Date.now();
      const requests = this.requestWaitMs(startedAfter);
      if (left <= 0) this.noteUnfinishedRequests(startedAfter);
      if (left <= 0 || requests <= 0) break;
      await this.waitForSignal(this.requestWaiters, Math.min(left, requests));
    }
    await this.evaluateQuietly(SETTLE_DISPOSE_SCRIPT, main, 1_000);
  }

  /** Backend node ids of the frame's last walk, keyed by `localIdx`, resolved in one batch. */
  private async resolveBackendNodeIds(
    sessionId: string,
    contextId?: number,
  ): Promise<Map<number, number>> {
    const ids = new Map<number, number>();
    const objectGroup = "mira-snap";
    const conn = this.options.connection;
    try {
      const array = await conn.send<{ result?: { objectId?: string } }>(
        "Runtime.evaluate",
        {
          expression: `Array.from(window.__mira_snap_nodes__?.entries() ?? [], ([, node]) => node)`,
          ...(contextId !== undefined ? { contextId } : {}),
          objectGroup,
          returnByValue: false,
        },
        { sessionId, timeoutMs: 2_500 },
      );
      if (!array.result?.objectId) return ids;
      const props = await conn.send<{
        result?: Array<{ name: string; value?: { objectId?: string } }>;
      }>(
        "Runtime.getProperties",
        { objectId: array.result.objectId, ownProperties: true },
        { sessionId, timeoutMs: 2_500 },
      );
      await Promise.all(
        (props.result ?? []).map(async ({ name, value }) => {
          if (!/^\d+$/.test(name) || !value?.objectId) return;
          const desc = await conn
            .send<{ node?: { backendNodeId?: number } }>(
              "DOM.describeNode",
              { objectId: value.objectId },
              { sessionId, timeoutMs: 2_500 },
            )
            .catch(() => undefined);
          // `localIdx` is 1-based and follows insertion order.
          if (desc?.node?.backendNodeId !== undefined) {
            ids.set(Number(name) + 1, desc.node.backendNodeId);
          }
        }),
      );
      return ids;
    } catch {
      return ids;
    } finally {
      await conn
        .send("Runtime.releaseObjectGroup", { objectGroup }, { sessionId })
        .catch(() => {});
    }
  }

  /**
   * Builds a compact semantic snapshot across main frame, open Shadow DOM, and
   * attached cross-origin iframes (OOPIFs) with `@e1..@eN` refs.
   */
  async snapshot(options?: { readonly silentScan?: boolean }): Promise<PageSnapshotOutput> {
    // Built aside and swapped in at the end, so existing refs keep resolving meanwhile.
    const refMap = new Map<string, SnapshotElementRef>();
    const requestsPending = this.requestsAbandoned;
    this.requestsAbandoned = false;
    const mainWalk = await this.evaluateFrameWalk(this.mainSessionId);
    if (!mainWalk) {
      this.refMap = refMap;
      return {
        url: this.currentUrl,
        title: this.currentTitle,
        text: "",
        elements: [],
      };
    }

    if (!isErrorPageUrl(mainWalk.url) && !this.loadErrorState) {
      this.currentUrl = mainWalk.url || this.currentUrl;
      this.currentTitle = mainWalk.title || this.currentTitle;
      this.options.onPageUpdated?.({
        url: this.currentUrl,
        title: this.currentTitle,
        loading: false,
      });
    } else {
      this.options.onPageUpdated?.({
        loading: false,
      });
    }

    const elements: SnapshotElementRef[] = [];
    let documentId: string | undefined;
    let moreElements = false;

    const collectFromFrame = async (
      sessionId: string,
      walk: RawFrameWalkResult,
      offsetX: number,
      offsetY: number,
      executionContextId?: number,
    ) => {
      if (walk.more) moreElements = true;
      if (walk.items.length === 0) return;
      const backendNodeIds = await this.resolveBackendNodeIds(sessionId, executionContextId);
      for (const item of walk.items) {
        const backendNodeId = backendNodeIds.get(item.localIdx);
        const nodeKey =
          backendNodeId !== undefined ? `${sessionId}:${backendNodeId}` : undefined;
        let ref = nodeKey ? this.nodeKeyToRef.get(nodeKey) : undefined;
        if (!ref || refMap.has(ref)) {
          ref = `e${++this.refSeq}`;
          if (nodeKey) {
            this.nodeKeyToRef.set(nodeKey, ref);
          }
        }
        const entry: SnapshotElementRef = {
          ref,
          cdpSessionId: sessionId,
          ...(executionContextId !== undefined ? { executionContextId } : {}),
          ...(backendNodeId !== undefined ? { backendNodeId } : {}),
          tag: item.tag,
          role: item.role,
          name: item.name,
          ...(item.value !== undefined ? { value: item.value } : {}),
          ...(item.href !== undefined ? { href: item.href } : {}),
          ...(item.inputType !== undefined ? { inputType: item.inputType } : {}),
          ...(item.disabled ? { disabled: true } : {}),
          ...(item.isPassword ? { isPassword: true } : {}),
          ...(item.isCaptcha ? { isCaptcha: true } : {}),
          ...(item.isPaymentSubmit ? { isPaymentSubmit: true } : {}),
          ...(item.context ? { context: item.context } : {}),
          ...(item.offscreen ? { offscreen: true } : {}),
          frameOffsetX: offsetX,
          frameOffsetY: offsetY,
          box: {
            x: item.box.x + offsetX,
            y: item.box.y + offsetY,
            width: item.box.width,
            height: item.box.height,
          },
        };
        refMap.set(ref, entry);
        elements.push(entry);
      }
    };

    await collectFromFrame(this.mainSessionId, mainWalk, 0, 0);

    const textSections = [mainWalk.text];
    const visitedFrameUrls = new Set<string>();

    // 1. Traverse same-process child iframes (same-origin, sandboxed, and same-site cross-port iframes) via `Page.getFrameTree` + `Page.createIsolatedWorld`
    try {
      type CdpFrameTreeNode = {
        frame: {
          id: string;
          parentId?: string;
          url?: string;
          name?: string;
          loaderId?: string;
        };
        childFrames?: CdpFrameTreeNode[];
      };
      const treeRes = await this.options.connection.send<{
        frameTree?: CdpFrameTreeNode;
      }>("Page.getFrameTree", {}, { sessionId: this.mainSessionId, timeoutMs: 3_000 });

      const walkChildFrameNodes = async (
        nodes: readonly CdpFrameTreeNode[] | undefined,
        parentIframes: readonly RawFrameWalkResult["iframes"][number][],
        parentOffX: number,
        parentOffY: number,
      ) => {
        if (!nodes) return;
        for (const node of nodes) {
          const fid = node.frame?.id;
          const furl = node.frame?.url ?? "";
          // Skip frames backed by separate OOPIF sessions (handled below)
          const isOopif = [...this.childSessions.values()].some(
            (c) => c.targetId === fid || (furl && furl !== "about:blank" && c.url === furl),
          );
          if (!fid || isOopif) continue;

          try {
            const world = await this.options.connection.send<{
              executionContextId?: number;
            }>(
              "Page.createIsolatedWorld",
              {
                frameId: fid,
                worldName: "__mira_snap",
                grantUniveralAccess: true,
              },
              { sessionId: this.mainSessionId, timeoutMs: 2_500 },
            );
            const ctxId = world.executionContextId;
            if (ctxId === undefined) continue;
            const childWalk = await this.evaluateFrameWalk(this.mainSessionId, ctxId);
            if (!childWalk) continue;
            const matchedIframe = parentIframes.find(
              (f) =>
                (f.src &&
                  (childWalk.url.startsWith(f.src) ||
                    f.src.includes(furl) ||
                    (furl && f.src.startsWith(furl)))) ||
                (f.name && (f.name === node.frame.name || f.name === childWalk.title)),
            );
            const offX = parentOffX + (matchedIframe?.x ?? 0);
            const offY = parentOffY + (matchedIframe?.y ?? 0);
            if (childWalk.url) visitedFrameUrls.add(childWalk.url);
            await collectFromFrame(this.mainSessionId, childWalk, offX, offY, ctxId);
            if (childWalk.text.trim()) {
              textSections.push(
                `[iframe: ${scrubSensitiveUrl(childWalk.url)}]\n${childWalk.text}`,
              );
            }
            if (node.childFrames?.length) {
              await walkChildFrameNodes(node.childFrames, childWalk.iframes, offX, offY);
            }
          } catch {
            // Frame detached or cross-process OOPIF handled below
          }
        }
      };

      documentId = treeRes.frameTree?.frame.loaderId;
      await walkChildFrameNodes(treeRes.frameTree?.childFrames, mainWalk.iframes, 0, 0);
    } catch {
      // ignore if getFrameTree unsupported
    }

    // 2. Traverse attached cross-site child iframe targets (OOPIFs) and accumulate iframe CSS offset
    for (const [childSid, childMeta] of this.childSessions) {
      const childWalk = await this.evaluateFrameWalk(childSid);
      if (!childWalk || (childWalk.url && visitedFrameUrls.has(childWalk.url))) continue;
      const matchedIframe = mainWalk.iframes.find(
        (f) =>
          (f.src && (childWalk.url.startsWith(f.src) || f.src.includes(childMeta.url))) ||
          (f.name && f.name === childWalk.title),
      );
      const offX = matchedIframe?.x ?? 0;
      const offY = matchedIframe?.y ?? 0;
      await collectFromFrame(childSid, childWalk, offX, offY);
      if (childWalk.text.trim()) {
        textSections.push(`[iframe: ${scrubSensitiveUrl(childWalk.url)}]\n${childWalk.text}`);
      }
    }

    this.refMap = refMap;

    if (!options?.silentScan) {
      this.emitCursor(
        "scan",
        undefined,
        undefined,
        `Reading page (${elements.length} interactive elements)`,
      );
    }

    return {
      url: this.currentUrl,
      title: this.currentTitle,
      text: textSections.filter(Boolean).join("\n\n"),
      elements,
      ...(documentId ? { documentId } : {}),
      ...(moreElements ? { moreElements: true } : {}),
      ...(requestsPending ? { requestsPending: true } : {}),
    };
  }

  /**
   * Resolves a target (`@e2` or CSS selector) to a live RemoteObjectId
   * (`DOM.resolveNode` -> single role+name relocation fallback -> explicit stale error).
   */
  private async resolveTargetObject(target: string): Promise<{
    readonly cdpSessionId: string;
    readonly objectId: string;
    readonly entry?: SnapshotElementRef;
    readonly frameOffsetX: number;
    readonly frameOffsetY: number;
  }> {
    const trimmed = target.trim();
    const refMatch = /^@?(e\d+)$/i.exec(trimmed);

    if (refMatch) {
      const key = refMatch[1]!.toLowerCase();
      const entry = this.refMap.get(key);
      if (!entry) {
        throw new Error(
          `Element reference "@${key}" is stale or unknown. Call browser(action="snapshot") to refresh interactive refs.`,
        );
      }

      // 1. Primary: DOM.resolveNode({ backendNodeId, executionContextId }) + check `isConnected`
      if (entry.backendNodeId !== undefined) {
        try {
          const resolved = await this.options.connection.send<{
            object?: { objectId?: string };
          }>(
            "DOM.resolveNode",
            {
              backendNodeId: entry.backendNodeId,
              ...(entry.executionContextId !== undefined
                ? { executionContextId: entry.executionContextId }
                : {}),
            },
            { sessionId: entry.cdpSessionId, timeoutMs: 3_000 },
          );
          const oid = resolved.object?.objectId;
          if (oid) {
            const connCheck = await this.options.connection.send<{
              result?: { value?: boolean };
            }>(
              "Runtime.callFunctionOn",
              {
                objectId: oid,
                functionDeclaration: "function() { return Boolean(this && this.isConnected); }",
                returnByValue: true,
              },
              { sessionId: entry.cdpSessionId, timeoutMs: 2_500 },
            );
            if (connCheck.result?.value === true) {
              return {
                cdpSessionId: entry.cdpSessionId,
                objectId: oid,
                entry,
                frameOffsetX: entry.frameOffsetX,
                frameOffsetY: entry.frameOffsetY,
              };
            }
            await this.options.connection
              .send("Runtime.releaseObject", { objectId: oid }, { sessionId: entry.cdpSessionId })
              .catch(() => {});
          }
        } catch {
          // Fall through to single role+name relocation
        }
      }

      // 2. Fallback once: relocate by role + exact name in original frame
      if (entry.name) {
        try {
          const reloc = await this.options.connection.send<{
            result?: { objectId?: string; subtype?: string };
          }>(
            "Runtime.evaluate",
            {
              expression: `(() => {
                const wantRole = ${JSON.stringify(entry.role)};
                const wantTag = ${JSON.stringify(entry.tag)};
                const wantName = ${JSON.stringify(entry.name)};
                const candidates = Array.from(document.querySelectorAll(wantTag + ", [role=" + JSON.stringify(wantRole) + "]"));
                for (const el of candidates) {
                  const txt = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 100);
                  if (txt === wantName && el.isConnected) return el;
                }
                return null;
              })()`,
              ...(entry.executionContextId !== undefined
                ? { contextId: entry.executionContextId }
                : {}),
              returnByValue: false,
            },
            { sessionId: entry.cdpSessionId, timeoutMs: 3_000 },
          );
          if (reloc.result?.objectId && reloc.result.subtype !== "null") {
            return {
              cdpSessionId: entry.cdpSessionId,
              objectId: reloc.result.objectId,
              entry,
              frameOffsetX: entry.frameOffsetX,
              frameOffsetY: entry.frameOffsetY,
            };
          }
        } catch {
          // ignore
        }
      }

      throw new Error(
        `Element reference "@${key}" (${entry.role} "${entry.name}") has expired after DOM update. Please call browser(action="snapshot") again.`,
      );
    }

    // CSS selector fallback on main frame
    const cssRes = await this.options.connection.send<{
      result?: { objectId?: string; subtype?: string };
    }>(
      "Runtime.evaluate",
      {
        expression: `document.querySelector(${JSON.stringify(trimmed)})`,
        returnByValue: false,
      },
      { sessionId: this.mainSessionId, timeoutMs: 3_000 },
    );
    if (!cssRes.result?.objectId || cssRes.result.subtype === "null") {
      throw new Error(`Element matching selector "${trimmed}" was not found.`);
    }
    return {
      cdpSessionId: this.mainSessionId,
      objectId: cssRes.result.objectId,
      frameOffsetX: 0,
      frameOffsetY: 0,
    };
  }

  /**
   * Playwright-grade in-page actionability verification:
   * connected -> scrolled into view -> visible -> 2-rAF bbox stable -> enabled -> hit-test (`elementFromPoint`).
   */
  private async verifyActionableAndGetPoint(input: {
    readonly cdpSessionId: string;
    readonly objectId: string;
    readonly entry?: SnapshotElementRef;
    readonly frameOffsetX: number;
    readonly frameOffsetY: number;
    readonly checkHitTest: boolean;
  }): Promise<{
    readonly x: number;
    readonly y: number;
    readonly box: BrowserDomHighlightBox;
    readonly isPassword: boolean;
    readonly isCaptcha: boolean;
    readonly isPaymentSubmit: boolean;
    readonly isContentEditable: boolean;
    readonly tag: string;
  }> {
    const checkFn = `async function(checkHitTest, requireFrames) {
      const el = this;
      if (!el || !el.isConnected) {
        return { ok: false, reason: "Element is detached from the DOM" };
      }
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });

      const deadline = performance.now() + 1800;
      let prev = null;
      let stableRect = null;

      while (performance.now() < deadline) {
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) {
          return { ok: false, reason: "Element is hidden by CSS (display/visibility/opacity)" };
        }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) {
          return { ok: false, reason: "Element has zero bounding box dimensions" };
        }
        if (
          prev &&
          Math.abs(r.left - prev.left) < 0.5 &&
          Math.abs(r.top - prev.top) < 0.5 &&
          Math.abs(r.width - prev.width) < 0.5 &&
          Math.abs(r.height - prev.height) < 0.5
        ) {
          stableRect = r;
          break;
        }
        prev = { left: r.left, top: r.top, width: r.width, height: r.height };
        // A page that is not rendering never runs rAF callbacks, so the wait needs its own end.
        const rendered = await new Promise((res) => {
          const timer = setTimeout(() => res(false), 250);
          requestAnimationFrame(() => requestAnimationFrame(() => {
            clearTimeout(timer);
            res(true);
          }));
        });
        if (!rendered && requireFrames) {
          return { ok: false, noFrames: true };
        }
      }

      if (!stableRect) {
        return { ok: false, reason: "Element bounding box did not stabilize (still animating)" };
      }

      if (el.disabled === true || el.getAttribute("aria-disabled") === "true") {
        return { ok: false, reason: "Element is disabled" };
      }

      const cx = stableRect.left + stableRect.width / 2;
      const cy = stableRect.top + stableRect.height / 2;

      if (checkHitTest) {
        let hit = document.elementFromPoint(cx, cy);
        while (hit && hit.shadowRoot && hit.shadowRoot.elementFromPoint) {
          const inner = hit.shadowRoot.elementFromPoint(cx, cy);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        if (!hit) {
          return { ok: false, reason: "Target coordinates are outside the visible viewport" };
        }
        const associatedLabel =
          hit.tagName && hit.tagName.toLowerCase() === "label" && el.id && hit.getAttribute("for") === el.id;
        const hitMatches =
          hit === el || el.contains(hit) || hit.contains(el) || associatedLabel;
        if (!hitMatches) {
          const bTag = hit.tagName ? hit.tagName.toLowerCase() : "unknown";
          const bId = hit.id ? "#" + hit.id : "";
          const bCls = typeof hit.className === "string" && hit.className.trim()
            ? "." + hit.className.trim().split(/\\s+/).slice(0, 3).join(".")
            : "";
          const bRole = hit.getAttribute && hit.getAttribute("role") ? "[role=" + hit.getAttribute("role") + "]" : "";
          return {
            ok: false,
            occluded: true,
            reason: "Element is occluded at (" + Math.round(cx) + ", " + Math.round(cy) + ") by <" + bTag + bId + bCls + bRole + ">",
          };
        }
      }

      const tag = el.tagName ? el.tagName.toLowerCase() : "";
      const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
      const name = (el.getAttribute("aria-label") || el.innerText || el.textContent || el.value || "").replace(/\\s+/g, " ").trim();
      const isPassword = inputType === "password" || (el.getAttribute("autocomplete") || "").toLowerCase().includes("password");
      const isCaptcha = /turnstile|recaptcha|hcaptcha|cf-chl/i.test((el.id || "") + " " + (el.className || "") + " " + name);
      const isPaymentSubmit = (tag === "button" || inputType === "submit" || el.getAttribute("role") === "button") &&
        /^(?:pay(?:\\s+now)?|complete\\s+purchase|place\\s+order|confirm\\s+payment|立即支付|确认支付|去付款)$/i.test(name);
      const isContentEditable = el.getAttribute("contenteditable") === "true" || el.isContentEditable === true;

      return {
        ok: true,
        cx,
        cy,
        rx: stableRect.left,
        ry: stableRect.top,
        rw: stableRect.width,
        rh: stableRect.height,
        tag,
        name: name.slice(0, 40),
        isPassword,
        isCaptcha,
        isPaymentSubmit,
        isContentEditable,
      };
    }`;

    const check = (requireFrames: boolean) =>
      this.options.connection.send<{
        result?: {
          value?: {
            ok: boolean;
            noFrames?: boolean;
            reason?: string;
            occluded?: boolean;
            cx?: number;
            cy?: number;
            rx?: number;
            ry?: number;
            rw?: number;
            rh?: number;
            tag?: string;
            name?: string;
            isPassword?: boolean;
            isCaptcha?: boolean;
            isPaymentSubmit?: boolean;
            isContentEditable?: boolean;
          };
        };
      }>(
        "Runtime.callFunctionOn",
        {
          objectId: input.objectId,
          functionDeclaration: checkFn,
          arguments: [{ value: input.checkHitTest }, { value: requireFrames }],
          awaitPromise: true,
          returnByValue: true,
        },
        { sessionId: input.cdpSessionId, timeoutMs: 5_000 },
      );

    let res = await check(true);
    if (res.result?.value?.noFrames) {
      // Capturing makes a stalled page render again, which also resumes its animations.
      // If it cannot, nothing moves on screen and the retry samples the layout on timers.
      await this.options.connection
        .send(
          "Page.captureScreenshot",
          { format: "jpeg", quality: 1 },
          { sessionId: this.mainSessionId, timeoutMs: 3_000 },
        )
        .catch(() => {});
      res = await check(false);
    }

    const val = res.result?.value;
    if (!val?.ok) {
      throw new Error(val?.reason ?? "Element failed actionability check");
    }

    const resolvedTag = val.tag || input.entry?.tag || "element";
    const resolvedName = input.entry?.name || val.name;
    return {
      x: (val.cx ?? 0) + input.frameOffsetX,
      y: (val.cy ?? 0) + input.frameOffsetY,
      box: {
        x: Math.round((val.rx ?? 0) + input.frameOffsetX),
        y: Math.round((val.ry ?? 0) + input.frameOffsetY),
        width: Math.max(4, Math.round(val.rw ?? 24)),
        height: Math.max(4, Math.round(val.rh ?? 20)),
        ...(input.entry?.ref ? { ref: input.entry.ref } : {}),
        ...(input.entry?.role ? { role: input.entry.role } : {}),
        tag: resolvedTag,
        ...(resolvedName ? { name: resolvedName.slice(0, 36) } : {}),
      },
      tag: resolvedTag,
      isPassword: Boolean(val.isPassword),
      isCaptcha: Boolean(val.isCaptcha),
      isPaymentSubmit: Boolean(val.isPaymentSubmit),
      isContentEditable: Boolean(val.isContentEditable),
    };
  }

  async click(
    target: string,
    options?: { readonly clickCount?: number; readonly button?: "left" | "right" },
  ): Promise<PageSnapshotOutput> {
    const resolved = await this.resolveTargetObject(target);
    try {
      if (resolved.entry?.isCaptcha) {
        throw new HumanHandoffRequiredError(
          "CAPTCHA verification detected; pausing for human completion in the browser panel.",
        );
      }
      if (resolved.entry?.isPaymentSubmit) {
        throw new HumanHandoffRequiredError(
          "Payment submission button detected; pausing for explicit user completion.",
        );
      }

      let pt = await this.verifyActionableAndGetPoint({
        ...resolved,
        checkHitTest: true,
      });
      if (pt.isCaptcha) {
        throw new HumanHandoffRequiredError(
          "CAPTCHA verification detected; pausing for human completion in the browser panel.",
        );
      }
      if (pt.isPaymentSubmit) {
        throw new HumanHandoffRequiredError(
          "Payment submission detected; pausing for explicit user completion.",
        );
      }

      const clickCount = options?.clickCount ?? 1;
      const button = options?.button ?? "left";
      const label = resolved.entry?.name
        ? `${clickCount === 2 ? "Double-clicking" : "Clicking"} "${resolved.entry.name.slice(0, 32)}"`
        : `${clickCount === 2 ? "Double-clicking" : "Clicking"} ${target}`;

      this.emitCursor("move", pt.x, pt.y, label, { box: pt.box });
      if (await this.options.settlePointer?.()) {
        pt = await this.verifyActionableAndGetPoint({ ...resolved, checkHitTest: true });
      }
      await this.options.connection.send(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: pt.x, y: pt.y, button: "none" },
        { sessionId: this.mainSessionId },
      );
      this.emitCursor(clickCount === 2 ? "dblclick" : "click", pt.x, pt.y, label, {
        box: pt.box,
      });

      await this.settleAfter(async () => {
        for (let c = 1; c <= clickCount; c++) {
          await this.options.connection.send(
            "Input.dispatchMouseEvent",
            { type: "mousePressed", x: pt.x, y: pt.y, button, clickCount: c },
            { sessionId: this.mainSessionId },
          );
          await this.options.connection.send(
            "Input.dispatchMouseEvent",
            { type: "mouseReleased", x: pt.x, y: pt.y, button, clickCount: c },
            { sessionId: this.mainSessionId },
          );
        }
      }, resolved);
      return this.snapshot({ silentScan: true });
    } finally {
      await this.options.connection
        .send(
          "Runtime.releaseObject",
          { objectId: resolved.objectId },
          { sessionId: resolved.cdpSessionId },
        )
        .catch(() => {});
    }
  }

  async hover(target: string): Promise<PageSnapshotOutput> {
    const resolved = await this.resolveTargetObject(target);
    try {
      let pt = await this.verifyActionableAndGetPoint({
        ...resolved,
        checkHitTest: true,
      });
      this.emitCursor(
        "hover",
        pt.x,
        pt.y,
        `Hovering "${resolved.entry?.name?.slice(0, 32) ?? target}"`,
        { box: pt.box },
      );
      if (await this.options.settlePointer?.()) {
        pt = await this.verifyActionableAndGetPoint({ ...resolved, checkHitTest: true });
      }
      await this.settleAfter(
        () =>
          this.options.connection.send(
            "Input.dispatchMouseEvent",
            { type: "mouseMoved", x: pt.x, y: pt.y, button: "none" },
            { sessionId: this.mainSessionId },
          ),
        resolved,
      );
      return this.snapshot({ silentScan: true });
    } finally {
      await this.options.connection
        .send(
          "Runtime.releaseObject",
          { objectId: resolved.objectId },
          { sessionId: resolved.cdpSessionId },
        )
        .catch(() => {});
    }
  }

  /**
   * `fill` = click/focus -> real SelectAll (`Meta/Ctrl+A` with `commands:["selectAll"]`) + Backspace -> `Input.insertText`;
   * `contenteditable` delegates to `type`. Password fields auto-pause for human.
   */
  async fill(
    target: string,
    value: string,
    mode: "fill" | "type" = "fill",
  ): Promise<PageSnapshotOutput> {
    const resolved = await this.resolveTargetObject(target);
    try {
      if (resolved.entry?.isPassword) {
        throw new HumanHandoffRequiredError(
          "Password input detected; pausing for the user to sign in directly in the browser panel.",
        );
      }
      if (resolved.entry?.isCaptcha) {
        throw new HumanHandoffRequiredError(
          "CAPTCHA field detected; pausing for human verification.",
        );
      }

      let pt = await this.verifyActionableAndGetPoint({
        ...resolved,
        checkHitTest: true,
      });
      if (pt.isPassword) {
        throw new HumanHandoffRequiredError(
          "Password input detected; pausing for the user to sign in directly in the browser panel.",
        );
      }
      if (pt.isCaptcha) {
        throw new HumanHandoffRequiredError(
          "CAPTCHA field detected; pausing for human verification.",
        );
      }

      this.emitCursor(
        "fill",
        pt.x,
        pt.y,
        `Typing into "${resolved.entry?.name?.slice(0, 28) ?? target}"`,
        { box: pt.box },
      );
      if (await this.options.settlePointer?.()) {
        pt = await this.verifyActionableAndGetPoint({ ...resolved, checkHitTest: true });
      }

      await this.settleAfter(async () => {
        // Click to focus
        await this.options.connection.send(
          "Input.dispatchMouseEvent",
          { type: "mouseMoved", x: pt.x, y: pt.y },
          { sessionId: this.mainSessionId },
        );
        await this.options.connection.send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 },
          { sessionId: this.mainSessionId },
        );
        await this.options.connection.send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 },
          { sessionId: this.mainSessionId },
        );

        // Select all + Backspace to clear existing text cleanly
        const selectMod = process.platform === "darwin" ? 4 : 2; // 4 = Meta, 2 = Ctrl
        await this.options.connection.send(
          "Input.dispatchKeyEvent",
          {
            type: "rawKeyDown",
            key: "a",
            code: "KeyA",
            windowsVirtualKeyCode: 65,
            modifiers: selectMod,
            commands: ["selectAll"],
          },
          { sessionId: this.mainSessionId },
        );
        await this.options.connection.send(
          "Input.dispatchKeyEvent",
          {
            type: "keyUp",
            key: "a",
            code: "KeyA",
            windowsVirtualKeyCode: 65,
            modifiers: 0,
          },
          { sessionId: this.mainSessionId },
        );
        await this.dispatchKeyCombo("Backspace");

        const effectiveMode = pt.isContentEditable ? "type" : mode;
        if (effectiveMode === "type") {
          for (const ch of value) {
            await this.options.connection.send(
              "Input.dispatchKeyEvent",
              { type: "keyDown", key: ch, text: ch },
              { sessionId: this.mainSessionId },
            );
            await this.options.connection.send(
              "Input.dispatchKeyEvent",
              { type: "keyUp", key: ch },
              { sessionId: this.mainSessionId },
            );
          }
        } else if (value.length > 0) {
          await this.options.connection.send(
            "Input.insertText",
            { text: value },
            { sessionId: this.mainSessionId },
          );
        }
      }, resolved);

      return this.snapshot({ silentScan: true });
    } finally {
      await this.options.connection
        .send(
          "Runtime.releaseObject",
          { objectId: resolved.objectId },
          { sessionId: resolved.cdpSessionId },
        )
        .catch(() => {});
    }
  }

  async dispatchKeyCombo(combo: string): Promise<void> {
    const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
    let modifiers = 0;
    let mainKey = parts[parts.length - 1] ?? combo;
    for (const mod of parts.slice(0, -1)) {
      const low = mod.toLowerCase();
      if (low === "alt" || low === "option") modifiers |= 1;
      else if (low === "ctrl" || low === "control") modifiers |= 2;
      else if (low === "meta" || low === "cmd" || low === "command") modifiers |= 4;
      else if (low === "shift") modifiers |= 8;
    }

    const def = KEY_DEFINITIONS[mainKey];
    const key = def?.key ?? mainKey;
    const code =
      def?.code ??
      (mainKey.length === 1 && /[a-z]/i.test(mainKey)
        ? `Key${mainKey.toUpperCase()}`
        : undefined);
    const keyCode =
      def?.keyCode ??
      (mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : undefined);
    const text = modifiers === 0 ? (def?.text ?? (mainKey.length === 1 ? mainKey : undefined)) : undefined;

    const commands: string[] = [];
    if ((modifiers & (4 | 2)) !== 0 && mainKey.toLowerCase() === "a") {
      commands.push("selectAll");
    }

    await this.options.connection.send(
      "Input.dispatchKeyEvent",
      {
        type: text ? "keyDown" : "rawKeyDown",
        key,
        ...(code ? { code } : {}),
        ...(keyCode ? { windowsVirtualKeyCode: keyCode } : {}),
        ...(text ? { text } : {}),
        modifiers,
        ...(commands.length > 0 ? { commands } : {}),
      },
      { sessionId: this.mainSessionId },
    );
    await this.options.connection.send(
      "Input.dispatchKeyEvent",
      {
        type: "keyUp",
        key,
        ...(code ? { code } : {}),
        ...(keyCode ? { windowsVirtualKeyCode: keyCode } : {}),
        modifiers: 0,
      },
      { sessionId: this.mainSessionId },
    );
  }

  async press(key: string): Promise<PageSnapshotOutput> {
    await this.settleAfter(() => this.dispatchKeyCombo(key));
    return this.snapshot();
  }

  async selectOption(target: string, optionValueOrLabel: string): Promise<PageSnapshotOutput> {
    const resolved = await this.resolveTargetObject(target);
    try {
      const pt = await this.verifyActionableAndGetPoint({
        ...resolved,
        checkHitTest: false,
      });
      this.emitCursor("select", pt.x, pt.y, `Selecting "${optionValueOrLabel}"`, {
        box: pt.box,
      });

      let res: { result?: { value?: { ok: boolean; error?: string } } } = {};
      await this.settleAfter(async () => {
        res = await this.options.connection.send<{
          result?: { value?: { ok: boolean; error?: string } };
        }>(
          "Runtime.callFunctionOn",
          {
            objectId: resolved.objectId,
            functionDeclaration: `function(want) {
              const el = this;
              if (!(el instanceof HTMLSelectElement)) {
                return { ok: false, error: "Target is not a <select> element; use click instead." };
              }
              const opts = Array.from(el.options);
              const found = opts.find((o) => o.value === want || (o.textContent || "").trim() === want);
              if (!found) {
                return { ok: false, error: "Option not found: " + want };
              }
              el.value = found.value;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return { ok: true };
            }`,
            arguments: [{ value: optionValueOrLabel }],
            returnByValue: true,
          },
          { sessionId: resolved.cdpSessionId },
        );
      }, resolved);
      if (!res.result?.value?.ok) {
        throw new Error(res.result?.value?.error ?? `Failed selecting "${optionValueOrLabel}"`);
      }
      return this.snapshot({ silentScan: true });
    } finally {
      await this.options.connection
        .send(
          "Runtime.releaseObject",
          { objectId: resolved.objectId },
          { sessionId: resolved.cdpSessionId },
        )
        .catch(() => {});
    }
  }

  async scroll(options: {
    readonly deltaX?: number;
    readonly deltaY?: number;
    readonly x?: number;
    readonly y?: number;
  }): Promise<PageSnapshotOutput> {
    const x = options.x ?? Math.round(this.viewport.width / 2);
    const y = options.y ?? Math.round(this.viewport.height / 2);
    const deltaX = options.deltaX ?? 0;
    const deltaY = options.deltaY ?? 480;
    this.emitCursor(
      "scroll",
      x,
      y,
      deltaY >= 0 ? "Scrolling down" : "Scrolling up",
      { deltaY },
    );
    await this.settleAfter(() =>
      this.options.connection.send(
        "Input.dispatchMouseEvent",
        { type: "mouseWheel", x, y, deltaX, deltaY },
        { sessionId: this.mainSessionId },
      ),
    );
    return this.snapshot({ silentScan: true });
  }

  /**
   * Scrolls incrementally up to `maxSteps` (default 20) until an element or text
   * matching `text` or `role` appears in the snapshot (virtual lists).
   */
  async scrollUntil(options: {
    readonly text?: string;
    readonly role?: string;
    readonly selector?: string;
    readonly maxSteps?: number;
    readonly deltaY?: number;
  }): Promise<PageSnapshotOutput> {
    const maxSteps = Math.max(1, Math.min(50, options.maxSteps ?? 20));
    const deltaY = options.deltaY ?? 480;
    const wantText = options.text?.trim().toLowerCase();
    const wantRole = options.role?.trim().toLowerCase();

    let scrollCenter: { x: number; y: number } | undefined;
    if (options.selector?.trim()) {
      try {
        const boxRes = await this.options.connection.send<{
          result?: { value?: { x: number; y: number } | null };
        }>(
          "Runtime.evaluate",
          {
            expression: `(() => {
              const el = document.querySelector(${JSON.stringify(options.selector.trim())});
              if (!el) return null;
              el.scrollIntoView({ block: "nearest", inline: "nearest" });
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
            returnByValue: true,
          },
          { sessionId: this.mainSessionId, timeoutMs: 2_500 },
        );
        if (boxRes.result?.value) {
          scrollCenter = boxRes.result.value;
        }
      } catch {
        // fallback to viewport center
      }
    }

    let snap = await this.snapshot();
    for (let step = 0; step < maxSteps; step++) {
      const matchedText = wantText
        ? snap.text.toLowerCase().includes(wantText) ||
          snap.elements.some((e) => e.name.toLowerCase().includes(wantText))
        : true;
      const matchedRole = wantRole
        ? snap.elements.some((e) => e.role.toLowerCase() === wantRole)
        : true;
      if (matchedText && matchedRole) {
        return snap;
      }
      snap = await this.scroll({
        deltaY,
        ...(scrollCenter ? { x: scrollCenter.x, y: scrollCenter.y } : {}),
      });
    }
    throw new Error(
      `scroll_until did not find ${[
        wantText ? `text="${options.text}"` : "",
        wantRole ? `role="${options.role}"` : "",
      ]
        .filter(Boolean)
        .join(" & ")} after ${maxSteps} scroll steps.`,
    );
  }

  async waitFor(options: {
    readonly ms?: number;
    readonly text?: string;
    readonly selector?: string;
  }): Promise<PageSnapshotOutput> {
    const maxWait = Math.max(50, Math.min(15_000, options.ms ?? 5_000));
    if (!options.text && !options.selector) {
      await new Promise((r) => setTimeout(r, Math.min(maxWait, 5_000)));
      return this.snapshot();
    }

    const deadline = Date.now() + maxWait;
    while (Date.now() < deadline) {
      const check = await this.options.connection.send<{
        result?: { value?: boolean };
      }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const wantText = ${JSON.stringify(options.text ?? "")};
            const wantSel = ${JSON.stringify(options.selector ?? "")};
            if (wantSel && !document.querySelector(wantSel)) return false;
            if (wantText && !(document.body && (document.body.innerText || "").includes(wantText))) return false;
            return true;
          })()`,
          returnByValue: true,
        },
        { sessionId: this.mainSessionId },
      );
      if (check.result?.value === true) {
        return this.snapshot();
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(
      `Timed out waiting (${maxWait}ms) for ${options.selector ? `selector "${options.selector}"` : `text "${options.text}"`}.`,
    );
  }

  async uploadFiles(target: string, absoluteFilePaths: readonly string[]): Promise<PageSnapshotOutput> {
    const resolved = await this.resolveTargetObject(target);
    try {
      await this.settleAfter(
        () =>
          this.options.connection.send(
            "DOM.setFileInputFiles",
            {
              objectId: resolved.objectId,
              files: [...absoluteFilePaths],
            },
            { sessionId: resolved.cdpSessionId },
          ),
        resolved,
      );
      return this.snapshot();
    } finally {
      await this.options.connection
        .send(
          "Runtime.releaseObject",
          { objectId: resolved.objectId },
          { sessionId: resolved.cdpSessionId },
        )
        .catch(() => {});
    }
  }

  async evaluate(expression: string): Promise<string> {
    const res = await this.options.connection.send<{
      result?: { type?: string; value?: unknown; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      { sessionId: this.mainSessionId },
    );
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "Page evaluation threw an exception",
      );
    }
    const val = res.result?.value;
    if (val === undefined) return res.result?.description ?? "undefined";
    return typeof val === "string" ? val : JSON.stringify(val, null, 2);
  }

  async captureScreenshot(): Promise<{
    readonly path: string;
    readonly sha256: string;
    readonly url: string;
    readonly at: number;
  }> {
    const res = await this.options.connection.send<{ data?: string }>(
      "Page.captureScreenshot",
      { format: "png" },
      { sessionId: this.mainSessionId, timeoutMs: 10_000 },
    );
    if (!res.data) {
      throw new Error("CDP Page.captureScreenshot returned empty image data.");
    }
    const buf = Buffer.from(res.data, "base64");
    const sha256 = createHash("sha256").update(buf).digest("hex");
    fs.mkdirSync(this.options.screenshotDir, { recursive: true });
    const at = Date.now();
    const filePath = path.join(
      this.options.screenshotDir,
      `browser-${this.options.tabId}-${at}.png`,
    );
    fs.writeFileSync(filePath, buf);
    return {
      path: filePath,
      sha256,
      url: scrubSensitiveUrl(this.currentUrl),
      at,
    };
  }

  /**
   * Dispatches real-time human takeover input events from the right-side viewport
   * (`mouse`, `wheel`, `key`, `insertText`, `imeComposition`, `releaseModifiers`, `copySelection`).
   */
  async dispatchTakeoverInput(
    event: BrowserInputEvent,
  ): Promise<{ readonly ok: true; readonly copiedText?: string; readonly cursor?: string }> {
    const conn = this.options.connection;
    const sid = this.mainSessionId;

    if (event.kind === "mouse") {
      if (event.modifiers !== undefined) this.activeModifiers = event.modifiers;
      await conn.send(
        "Input.dispatchMouseEvent",
        {
          type: event.type,
          x: event.x,
          y: event.y,
          button: event.button ?? (event.type === "mouseMoved" ? "none" : "left"),
          clickCount: event.clickCount ?? (event.type === "mouseMoved" ? 0 : 1),
          // Without the held button, pages see a hover instead of a drag.
          ...(event.type === "mouseMoved"
            ? { buttons: event.button === "left" ? 1 : event.button === "middle" ? 4 : 0 }
            : {}),
          modifiers: event.modifiers ?? 0,
        },
        { sessionId: sid },
      );
      if (event.type === "mouseMoved") {
        const cursor = await this.probeCursorAt(event.x, event.y);
        return cursor ? { ok: true, cursor } : { ok: true };
      }
      return { ok: true };
    }

    if (event.kind === "wheel") {
      await conn.send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseWheel",
          x: event.x,
          y: event.y,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          modifiers: event.modifiers ?? 0,
        },
        { sessionId: sid },
      );
      return { ok: true };
    }

    if (event.kind === "key") {
      this.activeModifiers = event.modifiers ?? 0;
      await conn.send(
        "Input.dispatchKeyEvent",
        {
          type: event.type,
          key: event.key,
          ...(event.code ? { code: event.code } : {}),
          ...(event.text ? { text: event.text } : {}),
          ...(event.windowsVirtualKeyCode !== undefined
            ? { windowsVirtualKeyCode: event.windowsVirtualKeyCode }
            : {}),
          modifiers: event.modifiers ?? 0,
          ...(event.commands && event.commands.length > 0
            ? { commands: [...event.commands] }
            : {}),
        },
        { sessionId: sid },
      );
      return { ok: true };
    }

    if (event.kind === "insertText") {
      if (event.text.length > 0) {
        await conn.send("Input.insertText", { text: event.text }, { sessionId: sid });
      }
      return { ok: true };
    }

    if (event.kind === "imeComposition") {
      await conn
        .send(
          "Input.imeSetComposition",
          {
            text: event.text,
            selectionStart: event.selectionStart,
            selectionEnd: event.selectionEnd,
          },
          { sessionId: sid },
        )
        .catch(() => {});
      return { ok: true };
    }

    if (event.kind === "releaseModifiers") {
      if (this.activeModifiers !== 0) {
        this.activeModifiers = 0;
        for (const mod of [
          { key: "Meta", code: "MetaLeft", vk: 91 },
          { key: "Control", code: "ControlLeft", vk: 17 },
          { key: "Alt", code: "AltLeft", vk: 18 },
          { key: "Shift", code: "ShiftLeft", vk: 16 },
        ]) {
          await conn
            .send(
              "Input.dispatchKeyEvent",
              {
                type: "keyUp",
                key: mod.key,
                code: mod.code,
                windowsVirtualKeyCode: mod.vk,
                modifiers: 0,
              },
              { sessionId: sid },
            )
            .catch(() => {});
        }
      }
      return { ok: true };
    }

    if (event.kind === "copySelection") {
      const selRes = await conn.send<{ result?: { value?: string } }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const active = document.activeElement;
            if (active && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) {
              if (active.type === "password") return "";
              const s = active.selectionStart ?? 0;
              const e = active.selectionEnd ?? 0;
              if (e > s) return active.value.slice(s, e);
            }
            return String(window.getSelection ? window.getSelection() : "");
          })()`,
          returnByValue: true,
        },
        { sessionId: sid },
      );
      return { ok: true, copiedText: selRes.result?.value ?? "" };
    }

    return { ok: true };
  }

  /**
   * Computed CSS cursor of the element under a viewport point (cursor sync).
   * Throttled to one probe per {@link CURSOR_PROBE_INTERVAL_MS}; returns `undefined` when skipped.
   */
  private async probeCursorAt(x: number, y: number): Promise<string | undefined> {
    const now = Date.now();
    if (now - this.lastCursorProbeAt < CURSOR_PROBE_INTERVAL_MS) return undefined;
    this.lastCursorProbeAt = now;
    const res = await this.options.connection
      .send<{ result?: { value?: unknown } }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const el = document.elementFromPoint(${Number(x) || 0}, ${Number(y) || 0});
            if (!el) return "default";
            const c = getComputedStyle(el).cursor;
            if (c && c !== "auto") return c;
            if (el.closest("a[href],button,[role=button],summary,label[for],select")) return "pointer";
            if (el.closest("input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]),textarea,[contenteditable=''],[contenteditable=true]")) return "text";
            return "default";
          })()`,
          returnByValue: true,
        },
        { sessionId: this.mainSessionId, timeoutMs: 1_000 },
      )
      .catch(() => undefined);
    return sanitizeCssCursor(res?.result?.value);
  }

  /** Current page selection for quoting into chat; password fields never leak. */
  async getSelection(): Promise<{ readonly text: string; readonly url: string; readonly title: string }> {
    const res = await this.options.connection
      .send<{ result?: { value?: unknown } }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const active = document.activeElement;
            if (active && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) {
              if (active instanceof HTMLInputElement && active.type === "password") return "";
              const s = active.selectionStart ?? 0;
              const e = active.selectionEnd ?? 0;
              if (e > s) return active.value.slice(s, e);
            }
            return String(window.getSelection ? window.getSelection() : "");
          })()`,
          returnByValue: true,
        },
        { sessionId: this.mainSessionId },
      )
      .catch(() => undefined);
    const raw = res?.result?.value;
    const text = typeof raw === "string" ? raw.slice(0, MAX_SELECTION_CHARS) : "";
    return { text, url: scrubSensitiveUrl(this.currentUrl), title: this.currentTitle };
  }

  recordEgressBlock(input: {
    readonly url: string;
    readonly reason: string;
    readonly category: string;
  }): void {
    const scrubbedUrl = scrubSensitiveUrl(input.url);
    const formatted = `egress-blocked (${input.category}): ${scrubDiagnosticText(input.reason)}`;
    this.setBoundedMapEntry(this.egressBlockByUrl, scrubbedUrl, formatted);
    this.setBoundedMapEntry(this.navEgressBlockCategoryByUrl, scrubbedUrl, input.category);
    const origin = this.normalizeOrigin(scrubbedUrl);
    if (origin) {
      this.setBoundedMapEntry(this.egressBlockByOrigin, origin, formatted);
      this.setBoundedMapEntry(this.navEgressBlockCategoryByOrigin, origin, input.category);
    }
  }

  /** Until a popup is taken over, its blocked requests are recorded on the page that opened it. */
  inheritEgressBlocks(opener: BrowserPageController): void {
    for (const [url, category] of opener.navEgressBlockCategoryByUrl) {
      this.setBoundedMapEntry(this.navEgressBlockCategoryByUrl, url, category);
    }
    for (const [origin, category] of opener.navEgressBlockCategoryByOrigin) {
      this.setBoundedMapEntry(this.navEgressBlockCategoryByOrigin, origin, category);
    }
  }

  /** Reports a popup that failed to load before it was taken over. */
  async detectLoadFailure(): Promise<void> {
    const { frameTree } = await this.options.connection.send<{
      frameTree?: { frame?: { unreachableUrl?: string } };
    }>("Page.getFrameTree", {}, { sessionId: this.mainSessionId });
    const url = frameTree?.frame?.unreachableUrl;
    if (url && !this.loadErrorState) this.setUnreachable(url);
  }

  private setUnreachable(url: string): void {
    this.lastFailedDocUrl = url;
    this.loadErrorState = buildLoadError(undefined, this.lookupNavEgressBlockCategory(url));
    this.currentUrl = url;
    this.currentTitle = "";
    this.options.onPageUpdated?.({ url, title: "", loadError: this.loadErrorState });
  }

  private clearNavigationErrorState(): void {
    const hadError = this.loadErrorState !== undefined;
    this.loadErrorState = undefined;
    this.lastFailedDocUrl = undefined;
    this.navEgressBlockCategoryByUrl.clear();
    this.navEgressBlockCategoryByOrigin.clear();
    if (hadError) {
      this.options.onPageUpdated?.({ loadError: undefined });
    }
  }

  private lookupNavEgressBlockCategory(rawUrl: string): string | undefined {
    const scrubbedUrl = scrubSensitiveUrl(rawUrl);
    const exact = this.navEgressBlockCategoryByUrl.get(scrubbedUrl);
    if (exact) return exact;
    const origin = this.normalizeOrigin(scrubbedUrl);
    if (origin) return this.navEgressBlockCategoryByOrigin.get(origin);
    return undefined;
  }

  private lookupEgressBlock(scrubbedUrl: string): string | undefined {
    const exact = this.egressBlockByUrl.get(scrubbedUrl);
    if (exact) return exact;
    const origin = this.normalizeOrigin(scrubbedUrl);
    if (origin) return this.egressBlockByOrigin.get(origin);
    return undefined;
  }

  private setBoundedMapEntry(
    map: Map<string, string>,
    key: string,
    value: string,
  ): void {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > BrowserPageController.MAX_EGRESS_BLOCKS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private normalizeOrigin(rawUrl: string): string | undefined {
    try {
      return new URL(rawUrl).origin;
    } catch {
      // Handle unbracketed IPv6 emitted by EgressProxy.handleConnect (e.g. "https://::1:443")
      const match = rawUrl.match(
        /^([a-z][a-z0-9+.-]*):\/\/([^/]+?)(?::(\d+))?(?:[/?#].*)?$/i,
      );
      if (!match) return undefined;
      const [, scheme, host, port] = match;
      if (!scheme || !host || !host.includes(":") || host.startsWith("[")) {
        return undefined;
      }
      try {
        return new URL(`${scheme}://[${host}]${port ? `:${port}` : ""}`).origin;
      } catch {
        return undefined;
      }
    }
  }

  getDiagnostics(): {
    readonly console: readonly BrowserConsoleDiagnostic[];
    readonly failedRequests: readonly BrowserNetworkDiagnostic[];
    readonly dialogs: readonly BrowserDialogRecord[];
  } {
    return {
      console: [...this.consoleLogs],
      failedRequests: [...this.failedRequests],
      dialogs: [...this.dialogs],
    };
  }

  async captureOriginStorage(): Promise<
    | {
        readonly origin: string;
        readonly localStorage: Record<string, string>;
        readonly sessionStorage: Record<string, string>;
      }
    | undefined
  > {
    if (!/^https?:\/\//i.test(this.currentUrl)) return undefined;
    try {
      const res = await this.options.connection.send<{
        result?: {
          value?: {
            origin: string;
            localStorage: Record<string, string>;
            sessionStorage: Record<string, string>;
          };
        };
      }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const ls = {};
            for (let i = 0; i < localStorage.length; i++) {
              const k = localStorage.key(i);
              if (k !== null) ls[k] = localStorage.getItem(k) ?? "";
            }
            const ss = {};
            for (let i = 0; i < sessionStorage.length; i++) {
              const k = sessionStorage.key(i);
              if (k !== null && k !== "__mira_fork_hydrated__") ss[k] = sessionStorage.getItem(k) ?? "";
            }
            return { origin: location.origin, localStorage: ls, sessionStorage: ss };
          })()`,
          returnByValue: true,
        },
        { sessionId: this.mainSessionId, timeoutMs: 2_000 },
      );
      const v = res.result?.value;
      if (
        v?.origin &&
        (Object.keys(v.localStorage).length > 0 ||
          Object.keys(v.sessionStorage).length > 0)
      ) {
        return v;
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  dispose(): void {
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = undefined;
    this.loadWaiters.clear();
    this.refMap.clear();
    this.childSessions.clear();
    this.egressBlockByUrl.clear();
    this.egressBlockByOrigin.clear();
    this.navEgressBlockCategoryByUrl.clear();
    this.navEgressBlockCategoryByOrigin.clear();
    this.loadErrorState = undefined;
    this.pendingNavUrl = undefined;
    this.lastFailedDocUrl = undefined;
    this.pendingHydrationOrigins.clear();
    this.hydrationScriptId = undefined;
  }
}
