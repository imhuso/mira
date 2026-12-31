import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { BaseWindow, type BrowserWindow, type Session, session, WebContentsView } from "electron";

export interface BrowserViewBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CdpBridgeEvent {
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
}

const PERSISTENT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function validatePersistentKey(raw: unknown): string {
  if (typeof raw !== "string" || !PERSISTENT_KEY_RE.test(raw)) {
    throw new Error("Invalid persistentKey: must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.");
  }
  return raw;
}

const INPUT_WARMUP_TIMEOUT_MS = 3_000;

/** Websites get nothing else: built-in pages have no user in front of them to ask. */
const ALLOWED_PERMISSIONS: Record<string, true> = {
  fullscreen: true,
  "clipboard-sanitized-write": true,
};

/** Electron grants every permission by default, so this runs before a session loads anything. */
function restrictPermissions(ses: ReturnType<typeof session.fromPartition>): void {
  ses.setPermissionRequestHandler((_wc, permission, done) => {
    done(ALLOWED_PERMISSIONS[permission] === true);
  });
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS[permission] === true);
  ses.setDevicePermissionHandler(() => false);
}

function persistentPartitionForKey(persistentKey: string): string {
  return `persist:mira-browser-profile-${persistentKey}`;
}

const MAX_LIVE_POPUPS = 5;
const MAX_RECENT_POPUPS = 5;
const POPUP_WINDOW_MS = 10_000;

function isPopupUrl(url: string): boolean {
  return url === "" || url === "about:blank" || /^https?:\/\//i.test(url);
}

function pagePreferences(ctx: ContextRecord): Electron.WebPreferences {
  return {
    session: ctx.ses,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    backgroundThrottling: false,
    // A page going fullscreen must not resize or cover the Mira window.
    disableHtmlFullscreenWindowResize: true,
  };
}

interface ContextRecord {
  readonly browserContextId: string;
  readonly partition: string;
  readonly ses: Session;
  readonly ephemeral: boolean;
  readonly persistentKey?: string;
  proxyApplied: boolean;
  proxyServer?: string;
  downloadBehavior: "allow" | "deny" | "default";
  downloadDir: string | null;
  downloadEvents: boolean;
}

interface SessionDownloadHook {
  ctx: ContextRecord;
  disposed: boolean;
  readonly handler: (event: Electron.Event, item: Electron.DownloadItem) => void;
}

interface TargetRecord {
  readonly targetId: string;
  readonly browserContextId: string;
  readonly view: WebContentsView;
  hostWindow: BaseWindow | BrowserWindow | null;
  cdpSessionId: string | null;
  attached: boolean;
  needsInputWarmup: boolean;
  mountedInMain: boolean;
  /** Core's last `Emulation.setDeviceMetricsOverride`, without the display scale. */
  metrics: Record<string, unknown> | null;
  appliedScale: number;
  /** CDP-injected input also raises `input-event`; anything until then is not the user. */
  injectedUntil: number;
  lastUserInputAt: number;
  /** The client takes over pages this one opens. */
  allowPopups?: boolean;
  /** Opened by another page rather than by the client. */
  readonly popup: boolean;
}

export type BrowserViewEvent =
  | { readonly type: "input"; readonly targetId: string }
  | { readonly type: "context-menu"; readonly targetId: string; readonly x: number; readonly y: number };

interface MountedEntry {
  readonly targetId: string;
  bounds: BrowserViewBounds;
  zoom: number;
}

interface OverlayState {
  window: BrowserWindow | null;
  visible: boolean;
  zoom: number;
  cleanupListeners: (() => void) | null;
}

/**
 * Reports whether a transparent click-through overlay child window can be
 * displayed safely without painting an opaque rectangle over the real page.
 */
export function isTransparentOverlaySupported(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform === "darwin" || platform === "win32") return true;
  if (platform === "linux") {
    return Boolean(env.WAYLAND_DISPLAY?.trim());
  }
  return false;
}

const USER_INPUT_TYPES = new Set(["mouseDown", "mouseWheel", "keyDown", "rawKeyDown"]);

type ElectronStorageType =
  | "cachestorage"
  | "cookies"
  | "filesystem"
  | "indexdb"
  | "localstorage"
  | "serviceworkers"
  | "shadercache";

const STORAGE_TYPE_MAP: Readonly<Record<string, ElectronStorageType>> = {
  cookies: "cookies",
  local_storage: "localstorage",
  indexeddb: "indexdb",
  service_workers: "serviceworkers",
  cache_storage: "cachestorage",
  shader_cache: "shadercache",
  filesystem: "filesystem",
};

const SAME_SITE_TO_CDP: Readonly<Record<string, string>> = {
  strict: "Strict",
  lax: "Lax",
  no_restriction: "None",
};

const SAME_SITE_TO_ELECTRON: Readonly<Record<string, "strict" | "lax" | "no_restriction">> = {
  Strict: "strict",
  Lax: "lax",
  None: "no_restriction",
};

/**
 * Bridges Core's CDP commands (both browser-level `Target.*`/`Browser.*`/`Storage.*`
 * shims and page-level `webContents.debugger` commands) onto isolated Electron
 * `WebContentsView` instances. Remote pages never receive a preload or Node access.
 */
export class ElectronCdpBridge {
  private readonly contexts = new Map<string, ContextRecord>();
  private readonly sessionDownloadHooks = new Map<string, SessionDownloadHook>();
  private readonly targets = new Map<string, TargetRecord>();
  private readonly sessionToTarget = new Map<string, string>();
  private readonly childSessionToTarget = new Map<string, string>();
  /** When each context's recent popups were allowed. */
  private readonly popupTimes = new Map<string, number[]>();
  private readonly defaultContextId = "default";
  private parkedWindow: BaseWindow | null = null;
  /** Target shown in each shell window (main window and browser pop-out). */
  private readonly mounted = new Map<BrowserWindow, MountedEntry>();
  /** Transparent click-through overlay child window per shell window. */
  private readonly overlays = new Map<BrowserWindow, OverlayState>();
  private readonly overlayWindowSet = new WeakSet<BrowserWindow>();

  constructor(
    private readonly options: {
      readonly getMainWindow: () => BrowserWindow | null;
      readonly emitEvent: (ev: CdpBridgeEvent) => void;
      readonly emitViewEvent?: (window: BrowserWindow, ev: BrowserViewEvent) => void;
      readonly supportsTransparentOverlay?: () => boolean;
    },
  ) {}

  private canUseTransparentOverlay(): boolean {
    return this.options.supportsTransparentOverlay
      ? this.options.supportsTransparentOverlay()
      : isTransparentOverlaySupported();
  }

  isOverlayWindow(window: BrowserWindow): boolean {
    return this.overlayWindowSet.has(window);
  }

  /**
   * Registers a transparent click-through child window created for `owner`'s
   * portal overlay. Keeps it hidden until a real page is mounted, `owner` is
   * visible and unminimized, and the renderer reports overlay effects active.
   */
  attachOverlayWindow(owner: BrowserWindow, overlay: BrowserWindow): boolean {
    if (!this.canUseTransparentOverlay() || owner.isDestroyed() || overlay.isDestroyed()) {
      if (!overlay.isDestroyed()) {
        try {
          overlay.destroy();
        } catch {
          // ignore
        }
      }
      return false;
    }

    const existing = this.overlays.get(owner);
    const keepVisible = existing?.visible ?? false;
    if (existing?.window && existing.window !== overlay) {
      this.destroyOverlay(owner);
    } else if (existing?.cleanupListeners) {
      existing.cleanupListeners();
    }

    this.overlayWindowSet.add(overlay);
    overlay.setIgnoreMouseEvents(true);
    if (typeof overlay.setFocusable === "function") {
      overlay.setFocusable(false);
    }

    const onSync = () => this.syncOverlay(owner);
    const onShow = () => this.syncOverlay(owner, true);
    const onHide = () => {
      const current = this.overlays.get(owner);
      if (current?.window && !current.window.isDestroyed() && current.window.isVisible()) {
        current.window.hide();
      }
    };
    const onDestroy = () => this.destroyOverlay(owner);
    const onOverlayClosed = () => {
      const current = this.overlays.get(owner);
      if (!current || current.window !== overlay) return;
      this.destroyOverlay(owner);
    };

    const ownerEvents = [
      ["move", onSync],
      ["moved", onSync],
      ["resize", onSync],
      ["resized", onSync],
      ["enter-full-screen", onSync],
      ["leave-full-screen", onSync],
      ["show", onShow],
      ["focus", onSync],
      ["restore", onShow],
      ["hide", onHide],
      ["minimize", onHide],
      ["close", onHide],
      ["closed", onDestroy],
    ] as const;

    for (const [ev, handler] of ownerEvents) {
      owner.on(ev as never, handler);
    }
    overlay.on("closed", onOverlayClosed);
    overlay.webContents.on("render-process-gone", onOverlayClosed);

    const cleanupListeners = () => {
      for (const [ev, handler] of ownerEvents) {
        if (!owner.isDestroyed()) {
          owner.removeListener(ev as never, handler);
        }
      }
      if (!overlay.isDestroyed()) {
        overlay.removeListener("closed", onOverlayClosed);
        if (!overlay.webContents.isDestroyed()) {
          overlay.webContents.removeListener("render-process-gone", onOverlayClosed);
        }
      }
    };

    this.overlays.set(owner, {
      window: overlay,
      visible: keepVisible,
      // Sentinel forces the first syncOverlay to apply the owner's current zoom factor.
      zoom: -1,
      cleanupListeners,
    });
    this.syncOverlay(owner);
    return true;
  }

  setOverlayVisible(owner: BrowserWindow, visible: boolean): boolean {
    if (!this.canUseTransparentOverlay()) {
      this.destroyOverlay(owner);
      return false;
    }
    const existing = this.overlays.get(owner);
    if (!existing) {
      if (!visible) return true;
      this.overlays.set(owner, {
        window: null,
        visible: true,
        zoom: -1,
        cleanupListeners: null,
      });
      return false;
    }
    existing.visible = visible;
    this.syncOverlay(owner);
    return Boolean(existing.window && !existing.window.isDestroyed());
  }

  destroyOverlay(owner: BrowserWindow): void {
    const state = this.overlays.get(owner);
    if (!state) return;
    this.overlays.delete(owner);
    state.cleanupListeners?.();
    if (state.window && !state.window.isDestroyed()) {
      try {
        state.window.destroy();
      } catch {
        // ignore
      }
    }
  }

  private syncOverlay(owner: BrowserWindow, assumeOwnerVisible = false): void {
    const state = this.overlays.get(owner);
    if (!state?.window || state.window.isDestroyed()) return;
    const overlay = state.window;
    const entry = this.mounted.get(owner);
    const rec = entry ? this.targets.get(entry.targetId) : undefined;
    const shouldShow =
      this.canUseTransparentOverlay() &&
      state.visible &&
      entry !== undefined &&
      rec !== undefined &&
      rec.mountedInMain &&
      !owner.isDestroyed() &&
      (assumeOwnerVisible || owner.isVisible()) &&
      !owner.isMinimized();

    if (!shouldShow) {
      if (overlay.isVisible()) {
        overlay.hide();
      }
      return;
    }

    const content = owner.getContentBounds();
    const nextBounds = {
      x: Math.round(content.x + entry.bounds.x),
      y: Math.round(content.y + entry.bounds.y),
      width: Math.max(1, Math.round(entry.bounds.width)),
      height: Math.max(1, Math.round(entry.bounds.height)),
    };
    overlay.setBounds(nextBounds, false);
    if (Math.abs(state.zoom - entry.zoom) > 0.001) {
      state.zoom = entry.zoom;
      if (!overlay.webContents.isDestroyed()) {
        overlay.webContents.setZoomFactor(entry.zoom);
      }
    }
    overlay.setIgnoreMouseEvents(true);
    if (!overlay.isVisible()) {
      overlay.showInactive();
    }
  }

  private ensureParkedWindow(): BaseWindow {
    if (!this.parkedWindow || this.parkedWindow.isDestroyed()) {
      // Keep the parked container compositor active (`opacity: 0`, non-focusable,
      // click-through, off-screen) so background tabs still tick `requestAnimationFrame`,
      // accept CDP mouse events, and stream frames to mobile viewers without reload
      // when later reparented into the main window.
      const win = new BaseWindow({
        width: 1280,
        height: 800,
        x: -32000,
        y: -32000,
        show: false,
        frame: false,
        hasShadow: false,
        focusable: false,
        skipTaskbar: true,
      });
      win.setIgnoreMouseEvents(true);
      win.setOpacity(0);
      win.showInactive();
      this.parkedWindow = win;
    }
    return this.parkedWindow;
  }

  private getDefaultContext(): ContextRecord {
    const existing = this.contexts.get(this.defaultContextId);
    if (existing) return existing;
    const partition = "persist:mira-browser-default";
    const ses = session.fromPartition(partition);
    restrictPermissions(ses);
    const rec: ContextRecord = {
      browserContextId: this.defaultContextId,
      partition,
      ses,
      ephemeral: false,
      proxyApplied: false,
      downloadBehavior: "default",
      downloadDir: null,
      downloadEvents: false,
    };
    this.contexts.set(this.defaultContextId, rec);
    return rec;
  }

  private resolveContext(browserContextId: unknown): ContextRecord {
    if (browserContextId === undefined || browserContextId === null || browserContextId === "") {
      return this.getDefaultContext();
    }
    if (typeof browserContextId !== "string") {
      throw new Error("Invalid browserContextId: expected string.");
    }
    const found = this.contexts.get(browserContextId);
    if (!found) {
      throw new Error(`Unknown browserContextId: ${browserContextId}`);
    }
    return found;
  }

  private hookDownloads(ctx: ContextRecord): void {
    const existing = this.sessionDownloadHooks.get(ctx.partition);
    if (existing) {
      existing.ctx = ctx;
      return;
    }
    const hook: SessionDownloadHook = {
      ctx,
      disposed: false,
      handler: (_event, item) => {
        if (hook.disposed || this.sessionDownloadHooks.get(ctx.partition) !== hook) return;
        const active = hook.ctx;
        if (active.downloadBehavior === "deny") {
          item.cancel();
          return;
        }
        const guid = randomUUID();
        const rawName = item.getFilename();
        const safeName = path.basename(rawName || "download");
        const savePath = active.downloadDir ? path.join(active.downloadDir, safeName) : undefined;
        if (savePath) {
          item.setSavePath(savePath);
        }
        if (active.downloadEvents) {
          this.options.emitEvent({
            method: "Browser.downloadWillBegin",
            params: {
              guid,
              suggestedFilename: safeName,
              url: item.getURL(),
            },
          });
        }
        item.on("done", (_ev, state) => {
          if (hook.disposed || hook.ctx !== active || !active.downloadEvents) return;
          this.options.emitEvent({
            method: "Browser.downloadProgress",
            params: {
              guid,
              state: state === "completed" ? "completed" : "canceled",
              filePath: savePath ?? item.getSavePath(),
              totalBytes: item.getTotalBytes(),
              receivedBytes: item.getReceivedBytes(),
            },
          });
        });
      },
    };
    this.sessionDownloadHooks.set(ctx.partition, hook);
    ctx.ses.on("will-download", hook.handler);
  }

  private unhookDownloads(ctx: ContextRecord): void {
    const hook = this.sessionDownloadHooks.get(ctx.partition);
    if (!hook || hook.ctx !== ctx) return;
    hook.disposed = true;
    this.sessionDownloadHooks.delete(ctx.partition);
    if (typeof ctx.ses.removeListener === "function") {
      ctx.ses.removeListener("will-download", hook.handler);
    }
  }

  private attachViewToWindow(
    rec: TargetRecord,
    targetWin: BaseWindow | BrowserWindow,
    bounds: BrowserViewBounds,
    mountedInMain: boolean,
  ): void {
    if (rec.hostWindow && !rec.hostWindow.isDestroyed() && rec.hostWindow !== targetWin) {
      try {
        rec.hostWindow.contentView.removeChildView(rec.view);
      } catch {
        // ignore if already detached
      }
    }
    rec.view.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height)),
    });
    if (rec.hostWindow !== targetWin) {
      targetWin.contentView.addChildView(rec.view);
      rec.hostWindow = targetWin;
    }
    rec.mountedInMain = mountedInMain;
  }

  /**
   * Mounts the selected target's `WebContentsView` inside a shell window at the
   * requested bounds, or parks that window's view when `targetId` is null.
   */
  setMountedView(
    targetId: string | null,
    bounds?: BrowserViewBounds,
    window: BrowserWindow | null = this.options.getMainWindow(),
    zoom = 1,
  ): boolean {
    if (!window) return false;
    const current = this.mounted.get(window);
    if (current && current.targetId !== targetId) this.parkView(window, current.targetId);
    if (!targetId) {
      this.syncOverlay(window);
      return true;
    }
    const rec = this.targets.get(targetId);
    if (!rec || window.isDestroyed()) {
      this.syncOverlay(window);
      return false;
    }
    for (const [other, entry] of [...this.mounted.entries()]) {
      if (other !== window && entry.targetId === targetId) {
        this.mounted.delete(other);
        this.syncOverlay(other);
      }
    }
    const rawBounds = bounds ?? { x: 0, y: 0, width: 1280, height: 800 };
    const roundedBounds: BrowserViewBounds = {
      x: Math.round(rawBounds.x),
      y: Math.round(rawBounds.y),
      width: Math.max(1, Math.round(rawBounds.width)),
      height: Math.max(1, Math.round(rawBounds.height)),
    };
    const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    this.attachViewToWindow(rec, window, roundedBounds, true);
    rec.view.setVisible(true);
    this.mounted.set(window, { targetId, bounds: roundedBounds, zoom: safeZoom });
    this.applyDisplayScale(rec);
    this.syncOverlay(window);
    return true;
  }

  private parkView(window: BrowserWindow, targetId: string): void {
    this.mounted.delete(window);
    this.syncOverlay(window);
    const rec = this.targets.get(targetId);
    if (!rec) return;
    this.attachViewToWindow(
      rec,
      this.ensureParkedWindow(),
      { x: 0, y: 0, width: 1280, height: 800 },
      false,
    );
    this.applyDisplayScale(rec);
  }

  async captureView(targetId: string): Promise<string | null> {
    const wc = this.targets.get(targetId)?.view.webContents;
    if (!wc || wc.isDestroyed()) return null;
    const image = await wc.capturePage();
    return image.isEmpty() ? null : `data:image/jpeg;base64,${image.toJPEG(85).toString("base64")}`;
  }

  /** Scale that fits the emulated viewport into the mounted bounds; 1 while parked. */
  private displayScale(rec: TargetRecord): number {
    const width = Number(rec.metrics?.width);
    const height = Number(rec.metrics?.height);
    if (!rec.mountedInMain || !(width > 0) || !(height > 0)) return 1;
    const bounds = rec.view.getBounds();
    const scale = Math.min(bounds.width / width, bounds.height / height);
    // Sub-pixel rounding of the panel is not a reason to resample the page.
    return Math.abs(scale - 1) < 0.01 ? 1 : scale;
  }

  private applyDisplayScale(rec: TargetRecord): void {
    const scale = this.displayScale(rec);
    if (!rec.metrics || Math.abs(scale - rec.appliedScale) < 0.002) return;
    rec.appliedScale = scale;
    const wc = rec.view.webContents;
    if (wc.isDestroyed()) return;
    void wc.debugger
      .sendCommand("Emulation.setDeviceMetricsOverride", { ...rec.metrics, scale })
      .catch(() => {});
  }

  private resolveSessionTarget(sessionId?: string): {
    readonly rec: TargetRecord;
    readonly childSessionId?: string;
  } | null {
    if (!sessionId) return null;
    const directTid = this.sessionToTarget.get(sessionId);
    if (directTid) {
      const rec = this.targets.get(directTid);
      return rec ? { rec } : null;
    }
    const parentTid = this.childSessionToTarget.get(sessionId);
    if (parentTid) {
      const rec = this.targets.get(parentTid);
      return rec ? { rec, childSessionId: sessionId } : null;
    }
    return null;
  }

  async handleCommand(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    // 1. Browser-level Target.* shims
    if (method === "Target.createBrowserContext") {
      const browserContextId = `ctx_${randomUUID().slice(0, 12)}`;
      const hasPersistentKey = params.persistentKey !== undefined;
      const persistentKey = hasPersistentKey
        ? validatePersistentKey(params.persistentKey)
        : undefined;
      const proxyServer =
        typeof params.proxyServer === "string" ? params.proxyServer.trim() : "";
      const proxyBypassRules =
        typeof params.proxyBypassList === "string" ? params.proxyBypassList : "<-loopback>";

      if (persistentKey !== undefined && !proxyServer) {
        throw new Error(
          "Target.createBrowserContext with persistentKey requires a non-empty proxyServer.",
        );
      }

      const partition =
        persistentKey !== undefined
          ? persistentPartitionForKey(persistentKey)
          : `mira-ephemeral-${browserContextId}`;
      const ses =
        persistentKey !== undefined
          ? session.fromPartition(partition)
          : session.fromPartition(partition, { cache: false });
      restrictPermissions(ses);

      let proxyApplied = false;
      if (proxyServer) {
        await ses.setProxy({
          proxyRules: proxyServer,
          proxyBypassRules,
        });
        proxyApplied = true;
      }

      this.contexts.set(browserContextId, {
        browserContextId,
        partition,
        ses,
        ephemeral: persistentKey === undefined,
        ...(persistentKey !== undefined ? { persistentKey } : {}),
        proxyApplied,
        ...(proxyServer ? { proxyServer } : {}),
        downloadBehavior: "default",
        downloadDir: null,
        downloadEvents: false,
      });
      return { browserContextId };
    }

    if (method === "Mira.clearPersistentContext") {
      const persistentKey = validatePersistentKey(params.persistentKey);
      const partition = persistentPartitionForKey(persistentKey);
      for (const [ctxId, ctx] of [...this.contexts.entries()]) {
        if (ctx.partition !== partition) continue;
        for (const [tid, rec] of [...this.targets.entries()]) {
          if (rec.browserContextId === ctxId) {
            await this.closeTarget(tid);
          }
        }
        this.unhookDownloads(ctx);
        this.contexts.delete(ctxId);
      }
      const ses = session.fromPartition(partition);
      await ses.clearStorageData();
      if (typeof ses.clearCache === "function") {
        await ses.clearCache();
      }
      if (typeof ses.clearAuthCache === "function") {
        await ses.clearAuthCache();
      }
      if (typeof ses.flushStorageData === "function") {
        ses.flushStorageData();
      }
      return { cleared: true };
    }

    if (method === "Target.disposeBrowserContext") {
      const ctxId = typeof params.browserContextId === "string" ? params.browserContextId : "";
      const ctx = this.contexts.get(ctxId);
      if (!ctx) return {};
      for (const [tid, rec] of [...this.targets.entries()]) {
        if (rec.browserContextId === ctxId) {
          await this.closeTarget(tid);
        }
      }
      if (ctx.ephemeral) {
        await ctx.ses.clearStorageData().catch(() => {});
      }
      this.unhookDownloads(ctx);
      this.contexts.delete(ctxId);
      return {};
    }

    if (method === "Target.createTarget") {
      return await this.createTarget(params);
    }

    if (method === "Target.allowPopups") {
      const rec = this.targets.get(typeof params.targetId === "string" ? params.targetId : "");
      if (!rec) throw new Error(`Target not found: ${String(params.targetId)}`);
      rec.allowPopups = true;
      return {};
    }

    if (method === "Target.attachToTarget") {
      const targetId = typeof params.targetId === "string" ? params.targetId : "";
      const rec = this.targets.get(targetId);
      if (!rec) throw new Error(`Target not found: ${targetId}`);
      if (!rec.cdpSessionId) {
        rec.cdpSessionId = `sid_${randomUUID().slice(0, 12)}`;
        this.sessionToTarget.set(rec.cdpSessionId, rec.targetId);
      }
      rec.attached = true;
      return { sessionId: rec.cdpSessionId };
    }

    if (method === "Target.detachFromTarget") {
      const sid = typeof params.sessionId === "string" ? params.sessionId : "";
      const resolved = this.resolveSessionTarget(sid);
      if (resolved && !resolved.childSessionId) {
        resolved.rec.attached = false;
      } else if (resolved?.childSessionId) {
        this.childSessionToTarget.delete(resolved.childSessionId);
      }
      return {};
    }

    if (method === "Target.activateTarget") {
      const targetId = typeof params.targetId === "string" ? params.targetId : "";
      const rec = this.targets.get(targetId);
      if (rec?.hostWindow && !rec.hostWindow.isDestroyed()) {
        try {
          rec.hostWindow.contentView.removeChildView(rec.view);
          rec.hostWindow.contentView.addChildView(rec.view);
        } catch {
          // ignore
        }
      }
      return {};
    }

    if (method === "Target.getTargets") {
      const targetInfos = [...this.targets.values()].map((rec) => ({
        targetId: rec.targetId,
        type: "page",
        title: rec.view.webContents.isDestroyed() ? "" : rec.view.webContents.getTitle(),
        url: rec.view.webContents.isDestroyed() ? "" : rec.view.webContents.getURL(),
        attached: rec.attached,
        browserContextId: rec.browserContextId,
      }));
      return { targetInfos };
    }

    if (method === "Target.closeTarget") {
      const targetId = typeof params.targetId === "string" ? params.targetId : "";
      const success = await this.closeTarget(targetId);
      return { success };
    }

    // 2. Browser-level Browser.* shims
    if (method === "Browser.setDownloadBehavior") {
      const ctx = this.resolveContext(params.browserContextId);
      const rawBehavior = params.behavior;
      ctx.downloadBehavior =
        rawBehavior === "allow" || rawBehavior === "deny" ? rawBehavior : "default";
      ctx.downloadDir = typeof params.downloadPath === "string" ? params.downloadPath : null;
      ctx.downloadEvents = Boolean(params.eventsEnabled);
      this.hookDownloads(ctx);
      return {};
    }

    if (method === "Browser.getWindowForTarget") {
      const targetId = typeof params.targetId === "string" ? params.targetId : "";
      const rec = this.targets.get(targetId);
      const win = rec?.hostWindow ?? this.options.getMainWindow();
      if (!win || win.isDestroyed()) {
        throw new Error("No host window available for target.");
      }
      const b = win.getBounds();
      return {
        windowId: win.id,
        bounds: { left: b.x, top: b.y, width: b.width, height: b.height, windowState: "normal" },
      };
    }

    if (method === "Browser.setWindowBounds") {
      // Never resize or move Mira's main desktop window from CDP commands.
      return {};
    }

    if (method === "Browser.close") {
      // Close only bridge-owned targets; never quit the Electron desktop app.
      await this.closeAllTargets();
      return {};
    }

    // 3. Browser-level Storage.* / Network.clearBrowserCookies shims (no sessionId)
    if (!sessionId && method === "Storage.getCookies") {
      const ctx = this.resolveContext(params.browserContextId);
      const list = await ctx.ses.cookies.get({});
      return {
        cookies: list.map((c) => {
          const isSession =
            typeof c.session === "boolean"
              ? c.session
              : typeof c.expirationDate !== "number" || c.expirationDate <= 0;
          return {
            name: c.name,
            value: c.value,
            domain: c.domain ?? "",
            path: c.path ?? "/",
            session: isSession,
            ...(typeof c.hostOnly === "boolean" ? { hostOnly: c.hostOnly } : {}),
            expires: isSession
              ? -1
              : typeof c.expirationDate === "number"
                ? c.expirationDate
                : -1,
            httpOnly: Boolean(c.httpOnly),
            secure: Boolean(c.secure),
            ...(c.sameSite && SAME_SITE_TO_CDP[c.sameSite]
              ? { sameSite: SAME_SITE_TO_CDP[c.sameSite] }
              : {}),
          };
        }),
      };
    }

    if (!sessionId && method === "Storage.setCookies") {
      const ctx = this.resolveContext(params.browserContextId);
      const cookies = Array.isArray(params.cookies) ? params.cookies : [];
      let applied = 0;
      let failed = 0;
      for (const raw of cookies) {
        if (!raw || typeof raw !== "object") {
          failed++;
          continue;
        }
        const c = raw as Record<string, unknown>;
        const name = typeof c.name === "string" ? c.name : "";
        const value = typeof c.value === "string" ? c.value : "";
        if (!name) {
          failed++;
          continue;
        }
        const rawDomain = typeof c.domain === "string" ? c.domain.trim() : "";
        const cleanDom = rawDomain.replace(/^\./, "");
        const cookiePath = typeof c.path === "string" && c.path ? c.path : "/";
        const secure = Boolean(c.secure);
        const url =
          typeof c.url === "string" && c.url.trim()
            ? c.url.trim()
            : cleanDom
              ? `${secure ? "https" : "http"}://${cleanDom}${cookiePath}`
              : "";
        if (!url) {
          failed++;
          continue;
        }
        const explicitHostOnly = c.hostOnly === true;
        // In CDP, a leading dot denotes a domain cookie; without it (or with hostOnly: true)
        // omit `domain` so Electron keeps the cookie host-only.
        const isDomainCookie = !explicitHostOnly && rawDomain.startsWith(".");
        const sameSite =
          typeof c.sameSite === "string" ? SAME_SITE_TO_ELECTRON[c.sameSite] : undefined;
        const isSession = c.session === true || typeof c.expires !== "number" || c.expires <= 0;
        try {
          await ctx.ses.cookies.set({
            url,
            name,
            value,
            ...(isDomainCookie ? { domain: rawDomain } : {}),
            path: cookiePath,
            httpOnly: Boolean(c.httpOnly),
            secure,
            ...(sameSite ? { sameSite } : {}),
            ...(!isSession ? { expirationDate: c.expires as number } : {}),
          });
          applied++;
        } catch {
          // Isolate per-cookie failures without logging cookie values.
          failed++;
        }
      }
      return { applied, failed };
    }

    if (
      !sessionId &&
      (method === "Storage.clearCookies" || method === "Network.clearBrowserCookies")
    ) {
      const ctx = this.resolveContext(params.browserContextId);
      await ctx.ses.clearStorageData({ storages: ["cookies"] });
      return {};
    }

    if (!sessionId && method === "Storage.clearDataForOrigin") {
      const ctx = this.resolveContext(params.browserContextId);
      const origin = typeof params.origin === "string" ? params.origin : undefined;
      const rawTypes = typeof params.storageTypes === "string" ? params.storageTypes : "";
      const storages = rawTypes
        .split(",")
        .map((t) => STORAGE_TYPE_MAP[t.trim()])
        .filter((s): s is ElectronStorageType => Boolean(s));
      await ctx.ses.clearStorageData({
        ...(origin ? { origin } : {}),
        ...(storages.length > 0 ? { storages } : {}),
      });
      return {};
    }

    // 4. Page-level (and child OOPIF session) CDP commands via webContents.debugger
    const resolved = this.resolveSessionTarget(sessionId);
    if (!resolved) {
      throw new Error(`Unsupported CDP command or unknown sessionId: ${method}`);
    }
    const { rec, childSessionId } = resolved;
    const wc = rec.view.webContents;
    if (wc.isDestroyed()) {
      throw new Error(`Target "${rec.targetId}" has been destroyed`);
    }

    // On macOS Electron 45, a view that is not on screen drops mouse events after a navigation
    // until a compositor frame has been committed. A covered or locked window still reports
    // `isVisible()`, so every new document is warmed up.
    if (!childSessionId && method === "Input.dispatchMouseEvent" && rec.needsInputWarmup) {
      rec.needsInputWarmup = false;
      // Bounded: the input event that follows has its own timeout and reports the failure.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        wc.debugger
          .sendCommand("Page.captureScreenshot", { format: "jpeg", quality: 1 })
          .catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, INPUT_WARMUP_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
    }
    if (!childSessionId && method === "Page.captureScreenshot") {
      rec.needsInputWarmup = false;
    }

    if (method.startsWith("Input.")) rec.injectedUntil = Date.now() + 250;
    if (!childSessionId && method === "Emulation.setDeviceMetricsOverride") {
      rec.metrics = params;
      rec.appliedScale = this.displayScale(rec);
      if (rec.appliedScale !== 1) params = { ...params, scale: rec.appliedScale };
    } else if (!childSessionId && method === "Emulation.clearDeviceMetricsOverride") {
      rec.metrics = null;
      rec.appliedScale = 1;
    }

    const res = childSessionId
      ? await wc.debugger.sendCommand(method, params, childSessionId)
      : await wc.debugger.sendCommand(method, params);
    return (res ?? {}) as Record<string, unknown>;
  }

  private async createTarget(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ctx = this.resolveContext(params.browserContextId);
    if (ctx.persistentKey !== undefined && !ctx.proxyApplied) {
      throw new Error("Refusing to create target in persistent context without an applied proxy.");
    }
    const view = new WebContentsView({ webPreferences: pagePreferences(ctx) });
    const hostWin = this.parkPage(view);

    // Electron requires an initial document load before `Page.enable` resolves.
    const initialUrl =
      typeof params.url === "string" && params.url.trim() ? params.url.trim() : "about:blank";
    await view.webContents.loadURL("about:blank");
    const targetId = await this.registerTarget(ctx, view, hostWin, false);
    if (initialUrl !== "about:blank") {
      await view.webContents.loadURL(initialUrl);
    }

    return { targetId };
  }

  /** Keeps a new page rendering off screen until a window shows it. */
  private parkPage(view: WebContentsView): BaseWindow {
    const hostWin = this.ensureParkedWindow();
    view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
    hostWin.contentView.addChildView(view);
    view.webContents.setAudioMuted(true);
    view.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    return hostWin;
  }

  /**
   * A page opened by a page becomes another child view in the same session, so it
   * keeps `window.opener` and goes through the same proxy and permission handlers.
   */
  private openPopup(
    ctx: ContextRecord,
    opener: TargetRecord,
    url: string,
  ): Electron.WindowOpenHandlerResponse {
    const now = Date.now();
    const recent = (this.popupTimes.get(ctx.browserContextId) ?? []).filter(
      (at) => now - at < POPUP_WINDOW_MS,
    );
    const live = [...this.targets.values()].filter(
      (t) => t.popup && t.browserContextId === ctx.browserContextId,
    ).length;
    if (!isPopupUrl(url) || live >= MAX_LIVE_POPUPS || recent.length >= MAX_RECENT_POPUPS) {
      return { action: "deny" };
    }
    this.popupTimes.set(ctx.browserContextId, [...recent, now]);
    return {
      action: "allow",
      outlivesOpener: true,
      overrideBrowserWindowOptions: { webPreferences: pagePreferences(ctx) },
      createWindow: (options) => {
        const given =
          "webContents" in options ? (options.webContents as Electron.WebContents) : undefined;
        const view = new WebContentsView(
          given ? { webContents: given } : { webPreferences: pagePreferences(ctx) },
        );
        const hostWin = this.parkPage(view);
        if (!given) void view.webContents.loadURL(url).catch(() => {});
        void this.registerTarget(ctx, view, hostWin, true)
          .then(async (targetId) => {
            if (!opener.cdpSessionId || this.targets.get(opener.targetId) !== opener) {
              await this.closeTarget(targetId);
              return;
            }
            this.options.emitEvent({
              method: "Target.popupCreated",
              params: { targetId, url },
              sessionId: opener.cdpSessionId,
            });
          })
          .catch(() => hostWin.contentView.removeChildView(view));
        return view.webContents;
      },
    };
  }

  private async registerTarget(
    ctx: ContextRecord,
    view: WebContentsView,
    hostWin: BaseWindow,
    popup: boolean,
  ): Promise<string> {
    const wc = view.webContents;
    wc.debugger.attach("1.3");

    let targetId = `tgt_${randomUUID().slice(0, 12)}`;
    try {
      const tree = (await wc.debugger.sendCommand("Page.getFrameTree")) as {
        frameTree?: { frame?: { id?: string } };
      };
      if (typeof tree.frameTree?.frame?.id === "string" && tree.frameTree.frame.id) {
        targetId = tree.frameTree.frame.id;
      }
    } catch {
      // fall back to synthetic targetId
    }

    const rec: TargetRecord = {
      targetId,
      browserContextId: ctx.browserContextId,
      view,
      hostWindow: hostWin,
      cdpSessionId: null,
      attached: false,
      needsInputWarmup: true,
      mountedInMain: false,
      metrics: null,
      appliedScale: 1,
      injectedUntil: 0,
      lastUserInputAt: 0,
      popup,
    };
    this.targets.set(targetId, rec);

    const owner = (): BrowserWindow | null => {
      for (const [window, entry] of this.mounted) {
        if (entry.targetId === targetId && !window.isDestroyed()) return window;
      }
      return null;
    };
    wc.on("input-event", (_ev, input) => {
      if (!USER_INPUT_TYPES.has(input.type)) return;
      const now = Date.now();
      if (now < rec.injectedUntil || now - rec.lastUserInputAt < 200) return;
      const window = owner();
      if (!window) return;
      rec.lastUserInputAt = now;
      this.options.emitViewEvent?.(window, { type: "input", targetId });
    });
    wc.on("context-menu", (_ev, menu) => {
      const window = owner();
      if (!window) return;
      this.options.emitViewEvent?.(window, {
        type: "context-menu",
        targetId,
        x: menu.x,
        y: menu.y,
      });
    });

    wc.setWindowOpenHandler(({ url }) => {
      if (rec.allowPopups) return this.openPopup(ctx, rec, url);
      if (rec.cdpSessionId) {
        this.options.emitEvent({
          method: "Page.windowOpen",
          params: { url, windowName: "", windowFeatures: [], userGesture: false },
          sessionId: rec.cdpSessionId,
        });
      }
      return { action: "deny" };
    });

    wc.on("did-start-navigation", (_ev, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) {
        rec.needsInputWarmup = true;
      }
    });
    // Again on commit: a warmup made while the page was still loading captured the old document.
    wc.on("did-navigate", () => {
      rec.needsInputWarmup = true;
    });

    wc.debugger.on("message", (_ev, evMethod, evParams, childSessionId) => {
      const cur = this.targets.get(targetId);
      if (!cur) return;
      if (
        evMethod === "Target.attachedToTarget" &&
        evParams &&
        typeof (evParams as Record<string, unknown>).sessionId === "string"
      ) {
        this.childSessionToTarget.set(
          (evParams as Record<string, unknown>).sessionId as string,
          targetId,
        );
      } else if (
        evMethod === "Target.detachedFromTarget" &&
        evParams &&
        typeof (evParams as Record<string, unknown>).sessionId === "string"
      ) {
        this.childSessionToTarget.delete((evParams as Record<string, unknown>).sessionId as string);
      }
      const effectiveSessionId = childSessionId || cur.cdpSessionId || undefined;
      this.options.emitEvent({
        method: evMethod,
        ...(evParams && typeof evParams === "object"
          ? { params: evParams as Record<string, unknown> }
          : {}),
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      });
    });

    wc.debugger.on("detach", (_ev, reason) => {
      const cur = this.targets.get(targetId);
      if (!cur) return;
      if (cur.cdpSessionId) {
        this.options.emitEvent({
          method: "Target.detachedFromTarget",
          params: { sessionId: cur.cdpSessionId, targetId, reason },
        });
      }
    });

    // The page closed itself (`window.close()`) or crashed away.
    wc.on("destroyed", () => {
      if (this.targets.get(targetId) !== rec) return;
      if (rec.cdpSessionId) {
        this.options.emitEvent({
          method: "Target.detachedFromTarget",
          params: { sessionId: rec.cdpSessionId, targetId },
        });
      }
      void this.closeTarget(targetId);
    });

    return targetId;
  }

  async closeTarget(targetId: string): Promise<boolean> {
    const rec = this.targets.get(targetId);
    if (!rec) return false;
    this.targets.delete(targetId);
    for (const [win, entry] of [...this.mounted.entries()]) {
      if (entry.targetId === targetId) {
        this.mounted.delete(win);
        this.syncOverlay(win);
      }
    }
    if (rec.cdpSessionId) {
      this.sessionToTarget.delete(rec.cdpSessionId);
    }
    for (const [childSid, ownerTid] of [...this.childSessionToTarget.entries()]) {
      if (ownerTid === targetId) {
        this.childSessionToTarget.delete(childSid);
      }
    }
    try {
      if (!rec.view.webContents.isDestroyed() && rec.view.webContents.debugger.isAttached()) {
        rec.view.webContents.debugger.detach();
      }
    } catch {
      // ignore
    }
    try {
      if (rec.hostWindow && !rec.hostWindow.isDestroyed()) {
        rec.hostWindow.contentView.removeChildView(rec.view);
      }
    } catch {
      // ignore
    }
    try {
      if (!rec.view.webContents.isDestroyed()) {
        rec.view.webContents.close();
      }
    } catch {
      // ignore
    }
    return true;
  }

  async closeAllTargets(): Promise<void> {
    for (const targetId of [...this.targets.keys()]) {
      await this.closeTarget(targetId);
    }
    for (const [ctxId, ctx] of [...this.contexts.entries()]) {
      if (ctx.ephemeral) {
        await ctx.ses.clearStorageData().catch(() => {});
      }
      this.unhookDownloads(ctx);
      this.contexts.delete(ctxId);
    }
  }

  async dispose(): Promise<void> {
    for (const owner of [...this.overlays.keys()]) {
      this.destroyOverlay(owner);
    }
    await this.closeAllTargets();
    for (const [partition, hook] of [...this.sessionDownloadHooks.entries()]) {
      hook.disposed = true;
      this.sessionDownloadHooks.delete(partition);
      if (typeof hook.ctx.ses.removeListener === "function") {
        hook.ctx.ses.removeListener("will-download", hook.handler);
      }
    }
    if (this.parkedWindow && !this.parkedWindow.isDestroyed()) {
      this.parkedWindow.destroy();
    }
    this.parkedWindow = null;
  }
}
