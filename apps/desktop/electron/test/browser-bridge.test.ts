import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (...args: unknown[]) => void;

interface FakeSessionRecord {
  readonly partition: string;
  readonly proxyCalls: Array<Record<string, unknown>>;
  readonly cookiesStore: Array<Record<string, unknown>>;
  readonly clearStorageCalls: Array<Record<string, unknown>>;
  clearCacheCount: number;
  clearAuthCacheCount: number;
  flushCount: number;
  failNextProxy?: boolean;
  readonly listeners: Map<string, Handler[]>;
  permissionRequest?: (wc: unknown, permission: string, done: (ok: boolean) => void) => void;
  permissionCheck?: (wc: unknown, permission: string) => boolean;
  devicePermission?: (details: unknown) => boolean;
}

const fakeSessions = new Map<string, FakeSessionRecord>();
const createdWindows: FakeBaseWindow[] = [];
const createdViews: FakeWebContentsView[] = [];
const ipcHandlers = new Map<string, Handler>();
let nextWinId = 10;
let nextFrameId = 1;

class FakeBaseWindow {
  readonly id = nextWinId++;
  readonly children: FakeWebContentsView[] = [];
  readonly contentView = {
    addChildView: (view: FakeWebContentsView) => {
      if (!this.children.includes(view)) this.children.push(view);
    },
    removeChildView: (view: FakeWebContentsView) => {
      const idx = this.children.indexOf(view);
      if (idx >= 0) this.children.splice(idx, 1);
    },
  };
  destroyed = false;
  opacity = 1;
  ignoreMouse = false;
  focusable = true;
  shownInactive = false;
  visible = false;
  minimized = false;
  bounds = { x: 0, y: 0, width: 1280, height: 800 };
  contentOffset = { x: 0, y: 0 };
  zoomFactor = 1;
  readonly listeners = new Map<string, Handler[]>();
  readonly wcListeners = new Map<string, Handler[]>();
  readonly setBoundsCalls: Array<{ bounds: { x: number; y: number; width: number; height: number }; animate?: boolean }> = [];
  readonly hideCalls = { count: 0 };
  readonly showInactiveCalls = { count: 0 };
  readonly setZoomCalls: number[] = [];
  readonly webContents = {
    mainFrame: { url: "" },
    on: (event: string, fn: Handler) => {
      const list = this.wcListeners.get(event) ?? [];
      list.push(fn);
      this.wcListeners.set(event, list);
    },
    removeListener: (event: string, fn: Handler) => {
      const list = this.wcListeners.get(event) ?? [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    getZoomFactor: () => this.zoomFactor,
    setZoomFactor: (z: number) => {
      this.zoomFactor = z;
      this.setZoomCalls.push(z);
    },
    isDestroyed: () => this.destroyed,
  };

  constructor(opts: Record<string, unknown> = {}) {
    if (typeof opts.x === "number") this.bounds.x = opts.x;
    if (typeof opts.y === "number") this.bounds.y = opts.y;
    if (typeof opts.width === "number") this.bounds.width = opts.width;
    if (typeof opts.height === "number") this.bounds.height = opts.height;
    createdWindows.push(this);
  }
  on(event: string, fn: Handler) {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }
  removeListener(event: string, fn: Handler) {
    const list = this.listeners.get(event) ?? [];
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  emit(event: string, ...args: unknown[]) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
  }
  emitWc(event: string, ...args: unknown[]) {
    for (const fn of [...(this.wcListeners.get(event) ?? [])]) fn(...args);
  }
  setIgnoreMouseEvents(v: boolean) {
    this.ignoreMouse = v;
  }
  setFocusable(v: boolean) {
    this.focusable = v;
  }
  setOpacity(v: number) {
    this.opacity = v;
  }
  setBounds(b: { x: number; y: number; width: number; height: number }, animate?: boolean) {
    this.bounds = { ...b };
    this.setBoundsCalls.push({ bounds: { ...b }, animate });
  }
  showInactive() {
    this.shownInactive = true;
    this.visible = true;
    this.showInactiveCalls.count += 1;
  }
  hide() {
    this.visible = false;
    this.hideCalls.count += 1;
  }
  isVisible() {
    return this.visible;
  }
  isMinimized() {
    return this.minimized;
  }
  isDestroyed() {
    return this.destroyed;
  }
  getBounds() {
    return { ...this.bounds };
  }
  getContentBounds() {
    return {
      x: this.bounds.x + this.contentOffset.x,
      y: this.bounds.y + this.contentOffset.y,
      width: Math.max(0, this.bounds.width - this.contentOffset.x),
      height: Math.max(0, this.bounds.height - this.contentOffset.y),
    };
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }
}

class FakeWebContentsView {
  readonly frameId = `frame_${nextFrameId++}`;
  readonly debuggerCalls: Array<{
    method: string;
    params: Record<string, unknown>;
    sessionId?: string;
  }> = [];
  readonly dbgListeners = new Map<string, Handler[]>();
  readonly wcListeners = new Map<string, Handler[]>();
  windowOpenHandler: ((details: { url: string }) => { action: "deny" }) | null = null;
  attached = false;
  destroyed = false;
  url = "about:blank";
  title = "Test Page";
  bounds = { x: 0, y: 0, width: 1280, height: 800 };
  visible = false;
  muted = false;
  webrtcPolicy = "";

  readonly webContents = {
    debugger: {
      attach: (_version: string) => {
        this.attached = true;
      },
      detach: () => {
        this.attached = false;
      },
      isAttached: () => this.attached,
      on: (event: string, fn: Handler) => {
        const list = this.dbgListeners.get(event) ?? [];
        list.push(fn);
        this.dbgListeners.set(event, list);
      },
      sendCommand: async (
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
      ) => {
        this.debuggerCalls.push({ method, params, sessionId });
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: this.frameId, url: this.url }, childFrames: [] } };
        }
        if (method === "Page.captureScreenshot") {
          return { data: Buffer.from("png").toString("base64") };
        }
        return { ok: true };
      },
    },
    on: (event: string, fn: Handler) => {
      const list = this.wcListeners.get(event) ?? [];
      list.push(fn);
      this.wcListeners.set(event, list);
    },
    setWindowOpenHandler: (fn: (details: { url: string }) => { action: "deny" }) => {
      this.windowOpenHandler = fn;
    },
    setAudioMuted: (muted: boolean) => {
      this.muted = muted;
    },
    setWebRTCIPHandlingPolicy: (policy: string) => {
      this.webrtcPolicy = policy;
    },
    loadURL: async (nextUrl: string) => {
      this.url = nextUrl;
    },
    getURL: () => this.url,
    getTitle: () => this.title,
    isDestroyed: () => this.destroyed,
    close: () => {
      this.destroyed = true;
    },
  };

  readonly options: Record<string, unknown>;

  constructor(opts: Record<string, unknown> = {}) {
    this.options = opts;
    createdViews.push(this);
  }
  setBounds(b: { x: number; y: number; width: number; height: number }) {
    this.bounds = { ...b };
  }
  setVisible(v: boolean) {
    this.visible = v;
  }
  getBounds() {
    return { ...this.bounds };
  }
  emitDebugger(event: string, ...args: unknown[]) {
    for (const fn of this.dbgListeners.get(event) ?? []) fn({}, ...args);
  }
  emitWc(event: string, ...args: unknown[]) {
    for (const fn of this.wcListeners.get(event) ?? []) fn({}, ...args);
  }
}

function getOrCreateFakeSession(partition: string): FakeSessionRecord {
  let rec = fakeSessions.get(partition);
  if (!rec) {
    rec = {
      partition,
      proxyCalls: [],
      cookiesStore: [],
      clearStorageCalls: [],
      clearCacheCount: 0,
      clearAuthCacheCount: 0,
      flushCount: 0,
      listeners: new Map(),
    };
    fakeSessions.set(partition, rec);
  }
  return rec;
}

vi.mock("electron", () => ({
  app: { isPackaged: false },
  BaseWindow: FakeBaseWindow,
  BrowserWindow: {
    fromWebContents: (wc: unknown) =>
      createdWindows.find((win) =>
        win.children.some((v) => v.webContents === wc) ||
        (win as unknown as { webContents?: unknown }).webContents === wc,
      ) ?? null,
  },
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      ipcHandlers.set(channel, fn);
    },
    removeHandler: (channel: string) => {
      ipcHandlers.delete(channel);
    },
  },
  WebContentsView: FakeWebContentsView,
  session: {
    fromPartition: (partition: string) => {
      const rec = getOrCreateFakeSession(partition);
      return {
        setProxy: async (cfg: Record<string, unknown>) => {
          if (rec.failNextProxy) {
            rec.failNextProxy = false;
            throw new Error("proxy apply failed");
          }
          rec.proxyCalls.push(cfg);
        },
        cookies: {
          get: async () => [...rec.cookiesStore],
          set: async (cookie: Record<string, unknown>) => {
            if (cookie.name === "__bad_cookie__") {
              throw new Error(`Rejected bad cookie value=${String(cookie.value)}`);
            }
            rec.cookiesStore.push(cookie);
          },
        },
        clearStorageData: async (opts: Record<string, unknown> = {}) => {
          rec.clearStorageCalls.push(opts);
          if (!opts.storages || (opts.storages as string[]).includes("cookies")) {
            rec.cookiesStore.length = 0;
          }
        },
        clearCache: async () => {
          rec.clearCacheCount++;
        },
        clearAuthCache: async () => {
          rec.clearAuthCacheCount++;
        },
        flushStorageData: () => {
          rec.flushCount++;
        },
        setPermissionRequestHandler: (fn: FakeSessionRecord["permissionRequest"]) => {
          rec.permissionRequest = fn;
        },
        setPermissionCheckHandler: (fn: FakeSessionRecord["permissionCheck"]) => {
          rec.permissionCheck = fn;
        },
        setDevicePermissionHandler: (fn: FakeSessionRecord["devicePermission"]) => {
          rec.devicePermission = fn;
        },
        on: (event: string, fn: Handler) => {
          const list = rec.listeners.get(event) ?? [];
          list.push(fn);
          rec.listeners.set(event, list);
        },
        removeListener: (event: string, fn: Handler) => {
          const list = rec.listeners.get(event) ?? [];
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        },
      };
    },
  },
}));

const {
  BROWSER_HOST_PROTOCOL_VERSION,
  deriveBrowserHostWsUrl,
  ElectronBrowserHostClient,
  ElectronCdpBridge,
  registerBrowserHost,
} = await import("../browser/index.ts");
const { BROWSER_VIEW_CHANNEL, DEV_ORIGIN } = await import("../contracts.ts");

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", { code, reason });
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  emitMessage(payload: unknown) {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  emit(type: string, ev: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

describe("ElectronCdpBridge", () => {
  const emitted: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> =
    [];
  let mainWin: FakeBaseWindow;
  let bridge: InstanceType<typeof ElectronCdpBridge>;

  beforeEach(() => {
    fakeSessions.clear();
    createdWindows.length = 0;
    createdViews.length = 0;
    emitted.length = 0;
    mainWin = new FakeBaseWindow();
    bridge = new ElectronCdpBridge({
      getMainWindow: () => mainWin as unknown as import("electron").BrowserWindow,
      emitEvent: (ev) => emitted.push(ev),
    });
  });

  afterEach(async () => {
    await bridge.dispose();
  });

  it("shims context/target lifecycle, proxy config, warmup click, OOPIF routing, cookies, downloads, and safe Browser.close", async () => {
    const { browserContextId } = (await bridge.handleCommand("Target.createBrowserContext", {
      proxyServer: "http://127.0.0.1:8888",
      proxyBypassList: "<-loopback>",
    })) as { browserContextId: string };
    const ctxRec = fakeSessions.get(`mira-ephemeral-${browserContextId}`)!;
    expect(ctxRec.proxyCalls).toEqual([
      { proxyRules: "http://127.0.0.1:8888", proxyBypassRules: "<-loopback>" },
    ]);

    const { targetId } = (await bridge.handleCommand("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    })) as { targetId: string };
    const view = createdViews[0]!;
    expect(view.muted).toBe(true);
    expect(view.webrtcPolicy).toBe("disable_non_proxied_udp");
    expect(view.attached).toBe(true);
    expect(targetId).toBe(view.frameId);

    const parked = createdWindows[1]!;
    expect(parked.shownInactive).toBe(true);
    expect(parked.opacity).toBe(0);
    expect(parked.ignoreMouse).toBe(true);

    const { sessionId } = (await bridge.handleCommand("Target.attachToTarget", {
      targetId,
    })) as { sessionId: string };
    expect(sessionId).toMatch(/^sid_/);

    const list = (await bridge.handleCommand("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string; attached: boolean }>;
    };
    expect(list.targetInfos).toHaveLength(1);
    expect(list.targetInfos[0]).toMatchObject({ targetId, type: "page", attached: true });

    // Mouse event on parked view triggers one-shot screenshot warmup before dispatching
    await bridge.handleCommand(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: 10, y: 10 },
      sessionId,
    );
    const methods = view.debuggerCalls.map((c) => c.method);
    expect(methods).toEqual(["Page.getFrameTree", "Page.captureScreenshot", "Input.dispatchMouseEvent"]);

    // Subsequent mouse event skips warmup until next main-frame navigation
    await bridge.handleCommand(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: 10, y: 10 },
      sessionId,
    );
    expect(view.debuggerCalls.map((c) => c.method)).toEqual([
      "Page.getFrameTree",
      "Page.captureScreenshot",
      "Input.dispatchMouseEvent",
      "Input.dispatchMouseEvent",
    ]);

    // Mounting into main window switches hostWindow
    expect(bridge.setMountedView(targetId, { x: 10, y: 20, width: 640, height: 480 })).toBe(true);
    expect(mainWin.children).toEqual([view]);
    expect(view.bounds).toEqual({ x: 10, y: 20, width: 640, height: 480 });
    expect(bridge.setMountedView(null)).toBe(true);
    expect(parked.children).toEqual([view]);

    // OOPIF child session routing
    view.emitDebugger(
      "message",
      "Target.attachedToTarget",
      { sessionId: "child_1", targetInfo: { type: "iframe", url: "http://localhost:9999/f" } },
      "",
    );
    expect(emitted.at(-1)).toMatchObject({
      method: "Target.attachedToTarget",
      sessionId,
    });
    await bridge.handleCommand("Runtime.evaluate", { expression: "1" }, "child_1");
    expect(view.debuggerCalls.at(-1)).toMatchObject({
      method: "Runtime.evaluate",
      sessionId: "child_1",
    });

    // Window open handler denies native popup and emits Page.windowOpen
    expect(view.windowOpenHandler?.({ url: "https://example.com/pop" })).toEqual({
      action: "deny",
    });
    expect(emitted.at(-1)).toMatchObject({
      method: "Page.windowOpen",
      sessionId,
      params: { url: "https://example.com/pop" },
    });

    // Cookie & storage shims
    await bridge.handleCommand("Storage.setCookies", {
      browserContextId,
      cookies: [{ name: "a", value: "1", domain: ".example.com", path: "/", sameSite: "Lax" }],
    });
    const got = (await bridge.handleCommand("Storage.getCookies", { browserContextId })) as {
      cookies: Array<Record<string, unknown>>;
    };
    expect(got.cookies).toEqual([
      expect.objectContaining({ name: "a", value: "1", domain: ".example.com", sameSite: "Lax" }),
    ]);
    await bridge.handleCommand("Storage.clearDataForOrigin", {
      browserContextId,
      origin: "https://example.com",
      storageTypes: "local_storage,indexeddb",
    });
    expect(ctxRec.clearStorageCalls.at(-1)).toEqual({
      origin: "https://example.com",
      storages: ["localstorage", "indexdb"],
    });
    await bridge.handleCommand("Storage.clearCookies", { browserContextId });
    expect(ctxRec.cookiesStore).toEqual([]);

    // Download shim emits Browser.downloadWillBegin & Browser.downloadProgress
    await bridge.handleCommand("Browser.setDownloadBehavior", {
      browserContextId,
      behavior: "allow",
      downloadPath: "/tmp/dl-unit",
      eventsEnabled: true,
    });
    let doneHandler: Handler | undefined;
    let savedTo = "";
    const fakeItem = {
      getFilename: () => "../../evil.txt",
      getURL: () => "https://example.com/evil.txt",
      setSavePath: (p: string) => {
        savedTo = p;
      },
      getSavePath: () => savedTo,
      getTotalBytes: () => 12,
      getReceivedBytes: () => 12,
      cancel: () => {},
      on: (ev: string, fn: Handler) => {
        if (ev === "done") doneHandler = fn;
      },
    };
    for (const fn of ctxRec.listeners.get("will-download") ?? []) fn({}, fakeItem);
    expect(savedTo).toBe("/tmp/dl-unit/evil.txt");
    doneHandler?.({}, "completed");
    expect(emitted.at(-1)).toMatchObject({
      method: "Browser.downloadProgress",
      params: { state: "completed", filePath: "/tmp/dl-unit/evil.txt" },
    });

    // Safe Browser.* shims: setWindowBounds is no-op, Browser.close closes only targets
    expect(await bridge.handleCommand("Browser.setWindowBounds", { windowId: 1, bounds: {} })).toEqual({});
    expect(await bridge.handleCommand("Browser.close")).toEqual({});
    expect(view.destroyed).toBe(true);
    expect(mainWin.destroyed).toBe(false);
    expect(await bridge.handleCommand("Target.getTargets")).toEqual({ targetInfos: [] });
  });

  it("mounts one view per window and scales the emulated viewport to fit", async () => {
    const popout = new FakeBaseWindow();
    const asWindow = (win: FakeBaseWindow) => win as unknown as BrowserWindow;
    const first = (await bridge.handleCommand("Target.createTarget", {
      url: "about:blank",
    })) as { targetId: string };
    const view = createdViews.at(-1)!;
    const { sessionId } = (await bridge.handleCommand("Target.attachToTarget", {
      targetId: first.targetId,
    })) as { sessionId: string };
    await bridge.handleCommand(
      "Emulation.setDeviceMetricsOverride",
      { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false },
      sessionId,
    );
    const scales = () =>
      view.debuggerCalls
        .filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
        .map((c) => c.params.scale ?? 1);

    const half = { x: 0, y: 0, width: 640, height: 400 };
    expect(bridge.setMountedView(first.targetId, half)).toBe(true);
    expect(scales().at(-1)).toBe(0.5);

    // Popping out moves the same view; hiding in the old window must not park it.
    expect(bridge.setMountedView(first.targetId, half, asWindow(popout))).toBe(true);
    bridge.setMountedView(null);
    expect(popout.children).toEqual([view]);
    expect(mainWin.children).toEqual([]);

    bridge.setMountedView(null, undefined, asWindow(popout));
    expect(popout.children).toEqual([]);
    expect(scales().at(-1)).toBe(1);
    expect(bridge.setMountedView("gone", half)).toBe(false);

    // Remounting rescales from the stored metrics; a newer viewport must still be the last write.
    bridge.setMountedView(first.targetId, half);
    const resize = bridge.handleCommand(
      "Emulation.setDeviceMetricsOverride",
      { width: 419, height: 439, deviceScaleFactor: 2, mobile: false },
      sessionId,
    );
    bridge.setMountedView(first.targetId, { x: 0, y: 0, width: 200, height: 200 });
    await resize;
    expect(view.debuggerCalls.at(-1)?.params).toMatchObject({ width: 419, height: 439 });
  });

  it("warms up every new document even in a visible mounted view, without waiting forever", async () => {
    const { targetId } = (await bridge.handleCommand("Target.createTarget", {
      url: "about:blank",
    })) as { targetId: string };
    const { sessionId } = (await bridge.handleCommand("Target.attachToTarget", {
      targetId,
    })) as { sessionId: string };
    const view = createdViews.at(-1)!;
    bridge.setMountedView(targetId, { x: 0, y: 0, width: 640, height: 480 });
    mainWin.visible = true;
    const move = () =>
      bridge.handleCommand(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: 1, y: 1 },
        sessionId,
      );

    await move();
    for (const listener of view.wcListeners.get("did-navigate") ?? []) listener();
    view.debuggerCalls.length = 0;
    await move();
    expect(view.debuggerCalls.map((c) => c.method)).toEqual([
      "Page.captureScreenshot",
      "Input.dispatchMouseEvent",
    ]);

    // A screenshot that never settles must not hold the input back.
    for (const listener of view.wcListeners.get("did-navigate") ?? []) listener();
    const send = view.webContents.debugger.sendCommand;
    view.webContents.debugger.sendCommand = (method, params, sid) =>
      method === "Page.captureScreenshot"
        ? new Promise<never>(() => {})
        : send(method, params, sid);
    view.debuggerCalls.length = 0;
    vi.useFakeTimers();
    try {
      const moved = move();
      await vi.advanceTimersByTimeAsync(3_000);
      await moved;
    } finally {
      vi.useRealTimers();
    }
    expect(view.debuggerCalls.map((c) => c.method)).toEqual(["Input.dispatchMouseEvent"]);
  });

  it("opens target=_blank and login popups as child pages of the same session", async () => {
    type Handled = {
      action: string;
      createWindow?: (options: Record<string, unknown>) => unknown;
    };
    const { browserContextId } = (await bridge.handleCommand("Target.createBrowserContext", {
      persistentContextId: "popups",
      proxyServer: "127.0.0.1:4001",
    })) as { browserContextId: string };
    const { targetId } = (await bridge.handleCommand("Target.createTarget", {
      browserContextId,
    })) as { targetId: string };
    const opener = createdViews.at(-1)!;
    const { sessionId } = (await bridge.handleCommand("Target.attachToTarget", {
      targetId,
    })) as { sessionId: string };
    const open = (url: string) =>
      (opener.windowOpenHandler as unknown as (d: { url: string }) => Handled)({ url });
    await bridge.handleCommand("Target.allowPopups", { targetId });

    const handled = open("https://example.com/login");
    expect(handled.action).toBe("allow");
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "mira://x"]) {
      expect(open(url)).toEqual({ action: "deny" });
    }

    handled.createWindow!({});
    const child = createdViews.at(-1)!;
    expect(child).not.toBe(opener);
    // Proxy and permission handlers belong to the session, which the popup shares.
    const childPrefs = child.options.webPreferences as Record<string, unknown>;
    const openerPrefs = opener.options.webPreferences as Record<string, unknown>;
    expect(childPrefs.session).toBe(openerPrefs.session);
    expect(childPrefs).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false });
    expect(child.webrtcPolicy).toBe("disable_non_proxied_udp");
    await vi.waitFor(() =>
      expect(emitted.at(-1)).toMatchObject({
        method: "Target.popupCreated",
        sessionId,
        params: { targetId: child.frameId },
      }),
    );

    // The page closing itself tells the client and leaves the opener usable.
    const { sessionId: childSession } = (await bridge.handleCommand("Target.attachToTarget", {
      targetId: child.frameId,
    })) as { sessionId: string };
    child.destroyed = true;
    child.emitWc("destroyed");
    expect(emitted).toContainEqual(
      expect.objectContaining({
        method: "Target.detachedFromTarget",
        params: expect.objectContaining({ sessionId: childSession }),
      }),
    );
    await vi.waitFor(async () => {
      const after = (await bridge.handleCommand("Target.getTargets")) as {
        targetInfos: Array<{ targetId: string }>;
      };
      expect(after.targetInfos.map((t) => t.targetId)).toEqual([targetId]);
    });

    // Repeated popups are cut off.
    const actions = Array.from({ length: 12 }, () => {
      const next = open("about:blank");
      next.createWindow?.({});
      return next.action;
    });
    expect(actions.filter((a) => a === "allow")).toHaveLength(4);
    expect(actions.at(-1)).toBe("deny");
  });

  it("denies sensitive permissions in the default, ephemeral and saved contexts", async () => {
    await bridge.handleCommand("Target.createTarget", { url: "about:blank" });
    const { browserContextId } = (await bridge.handleCommand(
      "Target.createBrowserContext",
      {},
    )) as { browserContextId: string };
    await bridge.handleCommand("Target.createBrowserContext", {
      persistentKey: "prof_perm",
      proxyServer: "http://127.0.0.1:8888",
    });

    for (const partition of [
      "persist:mira-browser-default",
      `mira-ephemeral-${browserContextId}`,
      "persist:mira-browser-profile-prof_perm",
    ]) {
      const rec = fakeSessions.get(partition)!;
      const requested = (permission: string) => {
        let granted: boolean | undefined;
        rec.permissionRequest?.(null, permission, (ok) => {
          granted = ok;
        });
        return granted;
      };
      for (const permission of [
        "media",
        "geolocation",
        "openExternal",
        "clipboard-read",
        "notifications",
        "display-capture",
        "local-network-access",
      ]) {
        expect([partition, permission, requested(permission)]).toEqual([partition, permission, false]);
        expect(rec.permissionCheck?.(null, permission)).toBe(false);
      }
      expect(requested("fullscreen")).toBe(true);
      expect(requested("clipboard-sanitized-write")).toBe(true);
      expect(rec.devicePermission?.({})).toBe(false);
    }
  });

  it("rejects unknown session commands cleanly", async () => {
    await expect(bridge.handleCommand("Runtime.evaluate", {}, "missing")).rejects.toThrow(
      /Unsupported CDP command or unknown sessionId/,
    );
  });

  it("keeps a single active will-download listener per Session across reopen and removes it on dispose", async () => {
    const { browserContextId: ctx1 } = (await bridge.handleCommand("Target.createBrowserContext", {
      persistentKey: "prof_dl",
      proxyServer: "http://127.0.0.1:9201",
    })) as { browserContextId: string };
    const ses = fakeSessions.get("persist:mira-browser-profile-prof_dl")!;

    await bridge.handleCommand("Browser.setDownloadBehavior", {
      browserContextId: ctx1,
      behavior: "deny",
      downloadPath: "/tmp/dl-old",
      eventsEnabled: true,
    });
    expect(ses.listeners.get("will-download") ?? []).toHaveLength(1);

    // Calling setDownloadBehavior repeatedly on the same context must not pile up listeners.
    await bridge.handleCommand("Browser.setDownloadBehavior", {
      browserContextId: ctx1,
      behavior: "deny",
      downloadPath: "/tmp/dl-old-2",
      eventsEnabled: true,
    });
    expect(ses.listeners.get("will-download") ?? []).toHaveLength(1);

    // Disposing the context removes the listener completely so nothing acts after dispose.
    await bridge.handleCommand("Target.disposeBrowserContext", { browserContextId: ctx1 });
    expect(ses.listeners.get("will-download") ?? []).toHaveLength(0);

    // Reopening the profile with allow settings must not be canceled by old settings or duplicate events.
    const { browserContextId: ctx2 } = (await bridge.handleCommand("Target.createBrowserContext", {
      persistentKey: "prof_dl",
      proxyServer: "http://127.0.0.1:9202",
    })) as { browserContextId: string };
    await bridge.handleCommand("Browser.setDownloadBehavior", {
      browserContextId: ctx2,
      behavior: "allow",
      downloadPath: "/tmp/dl-new",
      eventsEnabled: true,
    });
    expect(ses.listeners.get("will-download") ?? []).toHaveLength(1);

    let canceled = false;
    let savedTo = "";
    let doneHandler: Handler | undefined;
    const item = {
      getFilename: () => "report.pdf",
      getURL: () => "https://example.com/report.pdf",
      setSavePath: (p: string) => {
        savedTo = p;
      },
      getSavePath: () => savedTo,
      getTotalBytes: () => 42,
      getReceivedBytes: () => 42,
      cancel: () => {
        canceled = true;
      },
      on: (ev: string, fn: Handler) => {
        if (ev === "done") doneHandler = fn;
      },
    };
    emitted.length = 0;
    for (const fn of [...(ses.listeners.get("will-download") ?? [])]) fn({}, item);
    expect(canceled).toBe(false);
    expect(savedTo).toBe("/tmp/dl-new/report.pdf");
    expect(emitted.filter((e) => e.method === "Browser.downloadWillBegin")).toHaveLength(1);

    doneHandler?.({}, "completed");
    expect(emitted.filter((e) => e.method === "Browser.downloadProgress")).toHaveLength(1);

    // Overlapping second context on the same session updates the single handler to the new context.
    const { browserContextId: ctx3 } = (await bridge.handleCommand("Target.createBrowserContext", {
      persistentKey: "prof_dl",
      proxyServer: "http://127.0.0.1:9203",
    })) as { browserContextId: string };
    await bridge.handleCommand("Browser.setDownloadBehavior", {
      browserContextId: ctx3,
      behavior: "allow",
      downloadPath: "/tmp/dl-ctx3",
      eventsEnabled: false,
    });
    expect(ses.listeners.get("will-download") ?? []).toHaveLength(1);
    // Disposing the older ctx2 must NOT remove ctx3's handler.
    await bridge.handleCommand("Target.disposeBrowserContext", { browserContextId: ctx2 });
    expect(ses.listeners.get("will-download") ?? []).toHaveLength(1);

    let savedCtx3 = "";
    emitted.length = 0;
    for (const fn of [...(ses.listeners.get("will-download") ?? [])]) {
      fn({}, { ...item, setSavePath: (p: string) => { savedCtx3 = p; }, getSavePath: () => savedCtx3 });
    }
    expect(savedCtx3).toBe("/tmp/dl-ctx3/report.pdf");
    expect(emitted).toHaveLength(0);

    // Disposing the bridge removes all remaining download listeners.
    await bridge.dispose();
    expect(ses.listeners.get("will-download") ?? []).toHaveLength(0);
  });

  it("isolates persistent contexts per profile, validates keys, rejects unknown context ids, and fails closed on proxy", async () => {
    // Strict persistentKey validation
    for (const bad of ["", "../escape", "a/b", "a:b", "-bad", ".bad", "a".repeat(65)]) {
      await expect(
        bridge.handleCommand("Target.createBrowserContext", {
          persistentKey: bad,
          proxyServer: "http://127.0.0.1:9001",
        }),
      ).rejects.toThrow(/Invalid persistentKey/);
    }

    // Persistent context requires proxyServer and fails closed when setProxy rejects
    await expect(
      bridge.handleCommand("Target.createBrowserContext", {
        persistentKey: "prof_noproxy",
      }),
    ).rejects.toThrow(/requires a non-empty proxyServer/);

    const failSes = getOrCreateFakeSession("persist:mira-browser-profile-prof_failproxy");
    failSes.failNextProxy = true;
    await expect(
      bridge.handleCommand("Target.createBrowserContext", {
        persistentKey: "prof_failproxy",
        proxyServer: "http://127.0.0.1:9002",
      }),
    ).rejects.toThrow(/proxy apply failed/);

    // Two profiles get distinct persist: partitions and do not share cookies or targets
    const { browserContextId: ctxA } = (await bridge.handleCommand("Target.createBrowserContext", {
      persistentKey: "prof_alpha",
      proxyServer: "http://127.0.0.1:9101",
    })) as { browserContextId: string };
    const { browserContextId: ctxB } = (await bridge.handleCommand("Target.createBrowserContext", {
      persistentKey: "prof_beta",
      proxyServer: "http://127.0.0.1:9102",
    })) as { browserContextId: string };

    const sesA = fakeSessions.get("persist:mira-browser-profile-prof_alpha")!;
    const sesB = fakeSessions.get("persist:mira-browser-profile-prof_beta")!;
    expect(sesA.proxyCalls).toEqual([
      { proxyRules: "http://127.0.0.1:9101", proxyBypassRules: "<-loopback>" },
    ]);
    expect(sesB.proxyCalls).toEqual([
      { proxyRules: "http://127.0.0.1:9102", proxyBypassRules: "<-loopback>" },
    ]);

    // Explicit unknown browserContextId MUST error and never hit default context
    await expect(
      bridge.handleCommand("Target.createTarget", {
        url: "about:blank",
        browserContextId: "ctx_unknown_999",
      }),
    ).rejects.toThrow(/Unknown browserContextId/);
    await expect(
      bridge.handleCommand("Storage.getCookies", { browserContextId: "ctx_unknown_999" }),
    ).rejects.toThrow(/Unknown browserContextId/);
    await expect(
      bridge.handleCommand("Storage.setCookies", {
        browserContextId: "ctx_unknown_999",
        cookies: [],
      }),
    ).rejects.toThrow(/Unknown browserContextId/);
    await expect(
      bridge.handleCommand("Storage.clearCookies", { browserContextId: "ctx_unknown_999" }),
    ).rejects.toThrow(/Unknown browserContextId/);
    expect(fakeSessions.has("persist:mira-browser-default")).toBe(false);

    // Cookie fidelity: host-only (no leading dot), domain (leading dot), session, expiry, SameSite,
    // and one bad cookie must not abort the batch.
    const setRes = (await bridge.handleCommand("Storage.setCookies", {
      browserContextId: ctxA,
      cookies: [
        {
          name: "host_only",
          value: "hv",
          domain: "app.example.com",
          path: "/",
          session: true,
          httpOnly: true,
          secure: true,
          sameSite: "Strict",
        },
        {
          name: "__bad_cookie__",
          value: "SECRET_VALUE_MUST_NOT_LEAK",
          domain: ".example.com",
          path: "/",
        },
        {
          name: "domain_persistent",
          value: "dv",
          domain: ".example.com",
          path: "/sub",
          expires: 1900000000,
          sameSite: "Lax",
        },
      ],
    })) as { applied: number; failed: number };
    expect(setRes).toEqual({ applied: 2, failed: 1 });
    expect(sesA.cookiesStore).toHaveLength(2);
    expect(sesA.cookiesStore[0]).not.toHaveProperty("domain");
    expect(sesA.cookiesStore[0]).not.toHaveProperty("expirationDate");
    expect(sesA.cookiesStore[1]).toMatchObject({
      name: "domain_persistent",
      domain: ".example.com",
      expirationDate: 1900000000,
      sameSite: "lax",
    });
    expect(sesB.cookiesStore).toHaveLength(0);

    // Storage.getCookies reports session cookies accurately
    const gotA = (await bridge.handleCommand("Storage.getCookies", {
      browserContextId: ctxA,
    })) as { cookies: Array<Record<string, unknown>> };
    expect(gotA.cookies.find((c) => c.name === "host_only")).toMatchObject({
      session: true,
      expires: -1,
      sameSite: "Strict",
    });
    expect(gotA.cookies.find((c) => c.name === "domain_persistent")).toMatchObject({
      session: false,
      expires: 1900000000,
      sameSite: "Lax",
    });

    // Disposing a persistent context closes its targets but keeps its data and leaves others alone
    const tgtA = (await bridge.handleCommand("Target.createTarget", {
      url: "about:blank",
      browserContextId: ctxA,
    })) as { targetId: string };
    const tgtB = (await bridge.handleCommand("Target.createTarget", {
      url: "about:blank",
      browserContextId: ctxB,
    })) as { targetId: string };
    await bridge.handleCommand("Target.disposeBrowserContext", { browserContextId: ctxA });
    expect(sesA.clearStorageCalls).toHaveLength(0);
    expect(sesA.cookiesStore).toHaveLength(2);
    const remainingTargets = (await bridge.handleCommand("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string }>;
    };
    expect(remainingTargets.targetInfos.map((t) => t.targetId)).toEqual([tgtB.targetId]);
    expect(tgtA.targetId).not.toBe(tgtB.targetId);

    // Explicit clearPersistentContext wipes ONLY that profile's partition (data, cache, auth, targets)
    await bridge.handleCommand("Mira.clearPersistentContext", { persistentKey: "prof_alpha" });
    expect(sesA.clearStorageCalls).toEqual([{}]);
    expect(sesA.clearCacheCount).toBe(1);
    expect(sesA.clearAuthCacheCount).toBe(1);
    expect(sesA.flushCount).toBe(1);
    expect(sesA.cookiesStore).toHaveLength(0);
    expect(sesB.clearStorageCalls).toHaveLength(0);
    expect(((await bridge.handleCommand("Target.getTargets")) as { targetInfos: unknown[] }).targetInfos).toHaveLength(1);
  });

  it("shows, tracks, hides, and destroys transparent overlay windows for main and popout", async () => {
    // Linux supports the overlay only on Wayland, which CI does not run.
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
    const asWindow = (win: FakeBaseWindow) => win as unknown as BrowserWindow;
    mainWin.visible = true;
    mainWin.bounds = { x: 100, y: 80, width: 1200, height: 800 };
    mainWin.contentOffset = { x: 0, y: 28 };

    const overlay = new FakeBaseWindow();
    expect(bridge.attachOverlayWindow(asWindow(mainWin), asWindow(overlay))).toBe(true);
    expect(bridge.isOverlayWindow(asWindow(overlay))).toBe(true);
    expect(overlay.ignoreMouse).toBe(true);
    expect(overlay.focusable).toBe(false);
    expect(overlay.isVisible()).toBe(false);

    // Even when visible=true, overlay stays hidden until a view is mounted.
    expect(bridge.setOverlayVisible(asWindow(mainWin), true)).toBe(true);
    expect(overlay.isVisible()).toBe(false);

    const { targetId } = (await bridge.handleCommand("Target.createTarget", {
      url: "about:blank",
    })) as { targetId: string };
    expect(bridge.setMountedView(targetId, { x: 20, y: 30, width: 640, height: 480 }, asWindow(mainWin), 1.25)).toBe(true);
    expect(overlay.isVisible()).toBe(true);
    expect(overlay.bounds).toEqual({ x: 120, y: 138, width: 640, height: 480 });
    expect(overlay.setZoomCalls).toEqual([1.25]);

    // Follows owner move, resize, and fullscreen transitions.
    mainWin.bounds = { x: 250, y: 120, width: 1400, height: 900 };
    mainWin.emit("move");
    expect(overlay.bounds).toEqual({ x: 270, y: 178, width: 640, height: 480 });
    mainWin.emit("enter-full-screen");
    expect(overlay.isVisible()).toBe(true);

    // Hides on minimize/hide and re-shows on restore/show.
    mainWin.minimized = true;
    mainWin.emit("minimize");
    expect(overlay.isVisible()).toBe(false);
    mainWin.minimized = false;
    mainWin.emit("restore");
    expect(overlay.isVisible()).toBe(true);

    // On macOS, `w.show()` after `w.hide()` emits `focus` without `show`.
    mainWin.visible = false;
    mainWin.emit("hide");
    expect(overlay.isVisible()).toBe(false);
    mainWin.visible = true;
    mainWin.emit("focus");
    expect(overlay.isVisible()).toBe(true);

    // On macOS, `show` can also fire while `owner.isVisible()` still reports false.
    mainWin.visible = false;
    mainWin.emit("hide");
    expect(overlay.isVisible()).toBe(false);
    mainWin.emit("show");
    expect(overlay.isVisible()).toBe(true);
    mainWin.visible = true;

    // Switching the target to a popout window hides main's overlay and shows popout's.
    const popout = new FakeBaseWindow();
    popout.visible = true;
    popout.bounds = { x: 400, y: 200, width: 900, height: 700 };
    const popoutOverlay = new FakeBaseWindow();
    bridge.attachOverlayWindow(asWindow(popout), asWindow(popoutOverlay));
    bridge.setOverlayVisible(asWindow(popout), true);
    bridge.setMountedView(targetId, { x: 10, y: 15, width: 500, height: 350 }, asWindow(popout), 1);
    expect(overlay.isVisible()).toBe(false);
    expect(popoutOverlay.isVisible()).toBe(true);
    expect(popoutOverlay.bounds).toEqual({ x: 410, y: 215, width: 500, height: 350 });

    // Closing the target hides popout's overlay.
    await bridge.handleCommand("Target.closeTarget", { targetId });
    expect(popoutOverlay.isVisible()).toBe(false);

    // Crash of overlay renderer destroys it; owner close destroys remaining overlay.
    popoutOverlay.emitWc("render-process-gone");
    expect(popoutOverlay.isDestroyed()).toBe(true);
    mainWin.emit("closed");
    expect(overlay.isDestroyed()).toBe(true);
    expect(mainWin.listeners.get("move") ?? []).toHaveLength(0);
  });

  it("keeps the real view usable when transparent overlays are unsupported", async () => {
    const unsupportedBridge = new ElectronCdpBridge({
      getMainWindow: () => mainWin as unknown as BrowserWindow,
      emitEvent: (ev) => emitted.push(ev),
      supportsTransparentOverlay: () => false,
    });
    try {
      const asWindow = (win: FakeBaseWindow) => win as unknown as BrowserWindow;
      const overlay = new FakeBaseWindow();
      expect(unsupportedBridge.attachOverlayWindow(asWindow(mainWin), asWindow(overlay))).toBe(false);
      expect(overlay.isDestroyed()).toBe(true);
      expect(unsupportedBridge.setOverlayVisible(asWindow(mainWin), true)).toBe(false);

      const { targetId } = (await unsupportedBridge.handleCommand("Target.createTarget", {
        url: "about:blank",
      })) as { targetId: string };
      expect(
        unsupportedBridge.setMountedView(targetId, { x: 0, y: 0, width: 800, height: 600 }, asWindow(mainWin)),
      ).toBe(true);
      expect(mainWin.children).toHaveLength(1);
    } finally {
      await unsupportedBridge.dispose();
    }
  });

  it("destroys overlay windows during bridge dispose and cleans IPC lifecycle on reload/crash", async () => {
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
    ipcHandlers.clear();
    const asWindow = (win: FakeBaseWindow) => win as unknown as BrowserWindow;
    const shellWin = new FakeBaseWindow();
    shellWin.visible = true;
    shellWin.webContents.mainFrame = { url: `${DEV_ORIGIN}/index.html` };
    shellWin.zoomFactor = 1.5;

    const handle = registerBrowserHost({
      getMainWindow: () => asWindow(shellWin),
      getCoreInfo: () => null,
      onCoreReady: () => () => {},
    });
    try {
      const ipc = ipcHandlers.get(BROWSER_VIEW_CHANNEL)!;
      const overlay1 = new FakeBaseWindow();
      handle.attachOverlayWindow(asWindow(shellWin), asWindow(overlay1));
      expect(
        await ipc(
          { sender: shellWin.webContents, senderFrame: shellWin.webContents.mainFrame },
          { type: "overlay", visible: true },
        ),
      ).toBe(true);

      // Reload (did-navigate) destroys the overlay cleanly.
      shellWin.emitWc("did-navigate");
      expect(overlay1.isDestroyed()).toBe(true);

      // Render crash also destroys the overlay cleanly.
      const overlay2 = new FakeBaseWindow();
      handle.attachOverlayWindow(asWindow(shellWin), asWindow(overlay2));
      shellWin.emitWc("render-process-gone");
      expect(overlay2.isDestroyed()).toBe(true);

      // stop() destroys any surviving overlay before returning.
      const overlay3 = new FakeBaseWindow();
      handle.attachOverlayWindow(asWindow(shellWin), asWindow(overlay3));
      await handle.stop();
      expect(overlay3.isDestroyed()).toBe(true);
    } finally {
      handle.disposeIpc();
    }
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("ElectronBrowserHostClient", () => {
  const origWs = globalThis.WebSocket;

  beforeEach(() => {
    FakeWebSocket.instances.length = 0;
    vi.useFakeTimers();
    (globalThis as unknown as { WebSocket: typeof FakeWebSocket }).WebSocket = FakeWebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWs;
  });

  it("derives /browser-host without query tokens", () => {
    expect(deriveBrowserHostWsUrl("ws://127.0.0.1:43291/rpc?token=secret#frag")).toBe(
      "ws://127.0.0.1:43291/browser-host",
    );
  });

  it("sends first-frame auth and does not reconnect loop on 4401 even if error precedes close", () => {
    let onReady: { cb: (() => void) | null } = { cb: null };
    const client = new ElectronBrowserHostClient({
      getMainWindow: () => null,
      getCoreInfo: () => ({ wsUrl: "ws://127.0.0.1:43291/rpc", token: "bad-tok" }),
      onCoreReady: (cb) => {
        onReady = { cb };
        return () => {
          onReady = { cb: null };
        };
      },
    });

    const sock1 = FakeWebSocket.instances[0]!;
    expect(sock1.url).toBe("ws://127.0.0.1:43291/browser-host");
    sock1.emitOpen();
    expect(JSON.parse(sock1.sent[0]!)).toEqual({
      type: "auth",
      token: "bad-tok",
      protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
      capabilities: {
        nativeView: true,
        persistentContexts: true,
        popupTabs: true,
      },
    });

    // Simulate `error` firing right before `close(4401)`
    sock1.emit("error", {});
    sock1.close(4401, "Unauthorized");
    vi.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Next `onCoreReady` triggers a fresh connection attempt
    onReady.cb?.();
    expect(FakeWebSocket.instances).toHaveLength(2);
    client.stop();
  });

  it("reconnects on unexpected 1006 disconnect and forwards CDP command results and errors", async () => {
    const client = new ElectronBrowserHostClient({
      getMainWindow: () => null,
      getCoreInfo: () => ({ wsUrl: "ws://127.0.0.1:43291/rpc", token: "ok-tok" }),
      onCoreReady: () => () => {},
    });

    const sock1 = FakeWebSocket.instances[0]!;
    sock1.emitOpen();
    sock1.emitMessage({ type: "auth_ok", protocolVersion: BROWSER_HOST_PROTOCOL_VERSION });
    sock1.emitMessage({ id: 7, method: "Target.getTargets", params: {} });
    sock1.emitMessage({ id: 8, method: "Runtime.evaluate", params: {}, sessionId: "nope" });

    for (let i = 0; i < 10 && sock1.sent.length < 3; i++) {
      await Promise.resolve();
    }
    expect(sock1.sent.length).toBe(3);
    expect(JSON.parse(sock1.sent[1]!)).toEqual({ id: 7, result: { targetInfos: [] } });
    expect(JSON.parse(sock1.sent[2]!)).toMatchObject({
      id: 8,
      error: { code: -32000 },
    });

    sock1.close(1006, "Abnormal");
    vi.advanceTimersByTime(300);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await client.stop();
  });

  it("replaces an active socket immediately when onCoreReady rotates Core token or port", async () => {
    let info = { wsUrl: "ws://127.0.0.1:43291/ws", token: "tok-1" };
    const readyHolder: { cb: (() => void) | null } = { cb: null };
    const client = new ElectronBrowserHostClient({
      getMainWindow: () => null,
      getCoreInfo: () => info,
      onCoreReady: (cb) => {
        readyHolder.cb = cb;
        return () => {
          readyHolder.cb = null;
        };
      },
    });

    const sock1 = FakeWebSocket.instances[0]!;
    sock1.emitOpen();
    expect(JSON.parse(sock1.sent[0]!)).toMatchObject({ type: "auth", token: "tok-1" });

    // Rotating token triggers immediate replacement even while sock1 is still OPEN.
    info = { wsUrl: "ws://127.0.0.1:43292/ws", token: "tok-2" };
    readyHolder.cb?.();
    expect(sock1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const sock2 = FakeWebSocket.instances[1]!;
    expect(sock2.url).toBe("ws://127.0.0.1:43292/browser-host");
    sock2.emitOpen();
    expect(JSON.parse(sock2.sent[0]!)).toMatchObject({ type: "auth", token: "tok-2" });
    await client.stop();
  });

  it("keeps the browser-view IPC handler registered across stop() until disposeIpc()", async () => {
    ipcHandlers.clear();
    createdWindows.length = 0;
    const win = new FakeBaseWindow();
    const mainFrame = { url: `${DEV_ORIGIN}/index.html` };
    win.webContents.mainFrame = mainFrame;

    const handle = registerBrowserHost({
      getMainWindow: () => win as unknown as BrowserWindow,
      getCoreInfo: () => null,
      onCoreReady: () => () => {},
    });

    expect(ipcHandlers.has(BROWSER_VIEW_CHANNEL)).toBe(true);
    await handle.stop();
    expect(ipcHandlers.has(BROWSER_VIEW_CHANNEL)).toBe(true);

    const handler = ipcHandlers.get(BROWSER_VIEW_CHANNEL)!;
    const hideResult = await handler(
      { sender: win.webContents, senderFrame: mainFrame },
      { type: "hide" },
    );
    expect(hideResult).toBe(true);

    handle.disposeIpc();
    expect(ipcHandlers.has(BROWSER_VIEW_CHANNEL)).toBe(false);
  });
});
