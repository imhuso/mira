import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createKernel } from "@mira/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BROWSER_HOST_AUTH_CLOSE_CODE,
  BROWSER_HOST_BAD_REQUEST_CLOSE_CODE,
  BROWSER_HOST_PROTOCOL_VERSION,
  BROWSER_HOST_WS_PATH,
  BrowserHostRegistry,
  type BrowserHostSocketLike,
  BrowserService,
  CdpBrowserHostConnection,
  decodeBrowserFramePacket,
  EgressProxy,
  FrameHub,
  isBrowserHostUrlTokenForbidden,
  ProfileManager,
  type StreamSocketLike,
  verifyBrowserHostToken,
} from "../src/browser/index.ts";
import type { BrowserPageController } from "../src/browser/action-engine.ts";
import type { CdpConnection } from "../src/browser/cdp-pipe.ts";

class FakeSocket implements BrowserHostSocketLike {
  readyState = 1;
  readonly sent: string[] = [];
  closeCode?: number;
  closeReason?: string;
  onCloseHook?: () => void;

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("Socket not open");
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.onCloseHook?.();
  }

  parsedSent(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

class FakeStreamSocket implements StreamSocketLike {
  readyState = 1;
  readonly messages: Array<string | Uint8Array> = [];
  closed?: { code?: number; reason?: string };

  send(data: string | Uint8Array): void {
    this.messages.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closed = { code, reason };
  }
}

describe("screenshot frames", () => {
  it("report the page's real size, not the one Core asked for", async () => {
    const connection = {
      isConnected: () => true,
      onEvent: () => () => {},
      send: async (method: string) => {
        if (method === "Page.captureScreenshot") return { data: "anBlZw==" };
        if (method === "Runtime.evaluate") return { result: { value: [1280, 800] } };
        return {};
      },
    } as unknown as CdpConnection;
    const hub = new FrameHub();
    hub.registerTab({
      tabId: "t",
      getProfileName: () => "default",
      getViewport: () => ({ width: 419, height: 439 }),
      connection,
      cdpSessionId: "s",
    });
    const socket = new FakeStreamSocket();
    await hub.attachViewer(socket, "t", { kind: "local" });
    await sleep(100);
    const frame = socket.messages.find((m): m is Uint8Array => typeof m !== "string");
    expect(frame && decodeBrowserFramePacket(frame).header).toMatchObject({
      deviceWidth: 1280,
      deviceHeight: 800,
    });
    await hub.disposeAll();
  });
});

/**
 * Installs a tiny executable Node script implementing `--remote-debugging-pipe`
 * over fd 3/4 so fallback to `CdpPipeConnection` is deterministic without Chrome.
 */
function writeFakePipeChromeBinary(dir: string): string {
  const binPath = path.join(dir, "fake-pipe-chrome");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readStream = fs.createReadStream(null, { fd: 3 });
const writeStream = fs.createWriteStream(null, { fd: 4 });
let buf = Buffer.alloc(0);
let ctxSeq = 0;
let tgtSeq = 0;
let sidSeq = 0;
let lastUrl = "about:blank";

function send(obj) {
  writeStream.write(JSON.stringify(obj) + "\\0");
}

function handle(msg) {
  const { id, method, params = {}, sessionId } = msg;
  if (method === "Browser.close") {
    send({ id, result: {} });
    setTimeout(() => process.exit(0), 20);
    return;
  }
  if (method === "Target.createBrowserContext") {
    send({ id, result: { browserContextId: "pipe-ctx-" + (++ctxSeq) } });
    return;
  }
  if (method === "Target.createTarget") {
    send({ id, result: { targetId: "pipe-tgt-" + (++tgtSeq) } });
    return;
  }
  if (method === "Target.attachToTarget") {
    send({ id, result: { sessionId: "pipe-sid-" + (++sidSeq) } });
    return;
  }
  if (method === "Page.navigate") {
    lastUrl = params.url || "about:blank";
    send({ id, result: { frameId: "pipe-tgt-1" } });
    send({ method: "Page.frameNavigated", params: { frame: { url: lastUrl } }, sessionId });
    send({ method: "Page.loadEventFired", params: {}, sessionId });
    return;
  }
  if (method === "Page.getFrameTree") {
    send({ id, result: { frameTree: { frame: { id: "pipe-tgt-1", url: lastUrl }, childFrames: [] } } });
    return;
  }
  if (method === "Page.captureScreenshot") {
    send({ id, result: { data: Buffer.from("fake-jpeg").toString("base64") } });
    return;
  }
  if (method === "Runtime.evaluate") {
    const expr = String(params.expression || "");
    if (expr.includes("document.title") && expr.includes("icon")) {
      send({ id, result: { result: { type: "string", value: JSON.stringify({ title: "Fallback Pipe", icon: "" }) } } });
      return;
    }
    send({
      id,
      result: {
        result: {
          type: "object",
          value: { url: lastUrl, title: "Fallback Pipe", text: "pipe ok", items: [], iframes: [] },
        },
      },
    });
    return;
  }
  send({ id, result: {} });
}

readStream.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  let idx = buf.indexOf(0);
  while (idx !== -1) {
    const raw = buf.subarray(0, idx).toString("utf8");
    buf = buf.subarray(idx + 1);
    if (raw) {
      try { handle(JSON.parse(raw)); } catch {}
    }
    idx = buf.indexOf(0);
  }
});
readStream.on("end", () => process.exit(0));
`;
  fs.writeFileSync(binPath, script, { encoding: "utf8", mode: 0o755 });
  return binPath;
}

describe("Browser host bridge & fallback", () => {
  let tmpDir: string;
  const services: BrowserService[] = [];
  const managers: Array<{ manager: ProfileManager; proxy: EgressProxy }> = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-browser-host-bridge-"));
  });

  afterEach(async () => {
    while (services.length > 0) {
      await services
        .pop()!
        .dispose()
        .catch(() => {});
    }
    while (managers.length > 0) {
      const m = managers.pop()!;
      await m.manager.disposeAll().catch(() => {});
      await m.proxy.disposeAll().catch(() => {});
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates tokens in constant time and forbids tokens in query URLs", () => {
    expect(isBrowserHostUrlTokenForbidden(`${BROWSER_HOST_WS_PATH}?token=secret`)).toBe(true);
    expect(isBrowserHostUrlTokenForbidden(BROWSER_HOST_WS_PATH)).toBe(false);

    expect(verifyBrowserHostToken("secret-123", "secret-123")).toBe(true);
    expect(verifyBrowserHostToken("secret-124", "secret-123")).toBe(false);
    expect(verifyBrowserHostToken("short", "secret-123")).toBe(false);
    expect(verifyBrowserHostToken("", "secret-123")).toBe(false);
    expect(verifyBrowserHostToken(null, "secret-123")).toBe(false);
  });

  it("rejects wrong token, malformed auth frame, bad protocolVersion, and auth timeout", async () => {
    const registry = new BrowserHostRegistry({ authTimeoutMs: 60 });

    // Wrong token -> 4401
    const badTokenSock = new FakeSocket();
    const badTokenSession = registry.attachSocket(badTokenSock, (t) => t === "good");
    await badTokenSession.onMessage(JSON.stringify({ type: "auth", token: "bad" }));
    expect(badTokenSock.closeCode).toBe(BROWSER_HOST_AUTH_CLOSE_CODE);
    expect(registry.getActiveConnection()).toBeNull();

    // Non-JSON first frame -> 4400
    const badJsonSock = new FakeSocket();
    const badJsonSession = registry.attachSocket(badJsonSock, () => true);
    await badJsonSession.onMessage("{not-json");
    expect(badJsonSock.closeCode).toBe(BROWSER_HOST_BAD_REQUEST_CLOSE_CODE);

    // Unsupported protocolVersion -> 4400
    const badVerSock = new FakeSocket();
    const badVerSession = registry.attachSocket(badVerSock, () => true);
    await badVerSession.onMessage(
      JSON.stringify({ type: "auth", token: "good", protocolVersion: 99 }),
    );
    expect(badVerSock.closeCode).toBe(BROWSER_HOST_BAD_REQUEST_CLOSE_CODE);

    // Missing first frame -> auth timeout closes with 4401
    const timeoutSock = new FakeSocket();
    registry.attachSocket(timeoutSock, () => true);
    await sleep(110);
    expect(timeoutSock.closeCode).toBe(BROWSER_HOST_AUTH_CLOSE_CODE);
    expect(registry.getStatus()).toEqual({ connected: false });
  });

  it("handles CDP commands, errors, timeouts, isolated events, replacement, and close", async () => {
    const registry = new BrowserHostRegistry({ defaultCommandTimeoutMs: 80 });
    const statuses: boolean[] = [];
    registry.onStatusChange((s) => statuses.push(s.connected));

    const sock1 = new FakeSocket();
    const sess1 = registry.attachSocket(sock1, (t) => t === "tok");
    sock1.onCloseHook = () => sess1.onClose();

    await sess1.onMessage(
      JSON.stringify({
        type: "auth",
        token: "tok",
        protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
      }),
    );
    expect(sock1.parsedSent()[0]).toEqual({
      type: "auth_ok",
      protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
    });
    const conn1 = registry.getActiveConnection();
    expect(conn1).toBeInstanceOf(CdpBrowserHostConnection);
    expect(conn1!.managedExternally).toBe(true);
    expect(conn1!.supportsNativeView).toBe(true);
    expect(statuses).toEqual([true]);

    // Command + response
    const pOk = conn1!.send<{ value: number }>(
      "Runtime.evaluate",
      { expression: "1+1" },
      { sessionId: "s1" },
    );
    const sentCmd = sock1.parsedSent()[1]!;
    expect(sentCmd).toMatchObject({ method: "Runtime.evaluate", sessionId: "s1" });
    await sess1.onMessage(JSON.stringify({ id: sentCmd.id, result: { value: 2 } }));
    expect(await pOk).toEqual({ value: 2 });

    // Error propagation with data
    const pErr = conn1!.send("Bad.method");
    const errCmd = sock1.parsedSent()[2]!;
    await sess1.onMessage(
      JSON.stringify({ id: errCmd.id, error: { message: "Denied", data: "detail" } }),
    );
    await expect(pErr).rejects.toThrow("Denied (detail)");

    // Timeout
    await expect(conn1!.send("Slow.method", {}, { timeoutMs: 35 })).rejects.toThrow(
      /timed out after 35ms/,
    );

    // Events isolate throwing listeners
    const received: string[] = [];
    conn1!.onEvent(() => {
      throw new Error("listener boom");
    });
    conn1!.onEvent((ev) => received.push(`${ev.sessionId}:${ev.method}`));
    await sess1.onMessage(
      JSON.stringify({ method: "Page.loadEventFired", params: {}, sessionId: "s1" }),
    );
    expect(received).toEqual(["s1:Page.loadEventFired"]);

    // In-flight request rejects immediately when socket closes
    const inflight = conn1!.send("Page.navigate", { url: "https://example.com" });

    // Replacing active connection closes the old connection
    const sock2 = new FakeSocket();
    const sess2 = registry.attachSocket(sock2, (t) => t === "tok");
    sock2.onCloseHook = () => sess2.onClose();
    await sess2.onMessage(JSON.stringify({ type: "auth", token: "tok" }));
    await expect(inflight).rejects.toThrow(/disconnected/);
    expect(conn1!.isConnected()).toBe(false);
    expect(registry.getActiveConnection()?.isConnected()).toBe(true);

    // Clean close rejects pending commands & marks disconnected
    const closePromise = registry.dispose();
    const lastSent = sock2.parsedSent().at(-1);
    if (lastSent?.method === "Browser.close" && typeof lastSent.id === "number") {
      await sess2.onMessage(JSON.stringify({ id: lastSent.id, result: {} }));
    }
    await closePromise;
    expect(registry.getStatus()).toEqual({ connected: false });
  });

  it("uses browser-host for ephemeral contexts without Chrome and falls back to pipe Chrome on disconnect", async () => {
    const fakeChrome = writeFakePipeChromeBinary(tmpDir);
    const registry = new BrowserHostRegistry();
    const sock = new FakeSocket();
    const sess = registry.attachSocket(sock, (t) => t === "tok");
    sock.onCloseHook = () => sess.onClose();
    await sess.onMessage(JSON.stringify({ type: "auth", token: "tok" }));
    const hostConn = registry.getActiveConnection()!;

    // Intercept commands sent to host socket and reply immediately
    const origSend = sock.send.bind(sock);
    sock.send = (raw: string) => {
      origSend(raw);
      const msg = JSON.parse(raw) as { id?: number; method?: string };
      if (typeof msg.id === "number") {
        if (msg.method === "Target.createBrowserContext") {
          queueMicrotask(
            () =>
              void sess.onMessage(
                JSON.stringify({ id: msg.id, result: { browserContextId: "e-ctx-1" } }),
              ),
          );
        } else {
          queueMicrotask(() => void sess.onMessage(JSON.stringify({ id: msg.id, result: {} })));
        }
      }
    };

    const proxy = new EgressProxy();
    const manager = new ProfileManager({
      miraHome: path.join(tmpDir, "mira-home"),
      egressProxy: proxy,
      getBinary: () => fakeChrome,
      getBrowserHost: () => registry.getActiveConnection(),
      idleReapMs: 25,
    });
    managers.push({ manager, proxy });

    const ctx1 = await manager.acquireContext({
      profileSpec: "ephemeral",
      holderKind: "agent",
      holderId: "s1",
    });
    expect(ctx1.connection).toBe(hostConn);
    expect(ctx1.connection.kind).toBe("browser-host");

    // Releasing ephemeral context must NOT close the externally managed host on idle
    await ctx1.release();
    await sleep(60);
    expect(hostConn.isConnected()).toBe(true);

    // Simulate shell crash / disconnect -> next ephemeral context falls back to pipe Chrome
    sock.close(1006, "Shell crashed");
    expect(registry.getActiveConnection()).toBeNull();

    const ctx2 = await manager.acquireContext({
      profileSpec: "ephemeral",
      holderKind: "agent",
      holderId: "s2",
    });
    expect(ctx2.connection.kind).toBe("pipe");
    await ctx2.release();
  });

  it("migrates a live BrowserService tab and its mobile stream viewer to pipe Chrome when browser-host drops", async () => {
    const fakeChrome = writeFakePipeChromeBinary(tmpDir);
    const kernel = createKernel();
    const browser = new BrowserService({
      kernel,
      miraHome: path.join(tmpDir, "mira-svc"),
      getBinary: () => fakeChrome,
    });
    services.push(browser);

    // Attach authenticated fake browser host
    const sock = new FakeSocket();
    const sess = browser.browserHost.attachSocket(sock, (t) => t === "tok");
    sock.onCloseHook = () => sess.onClose();
    await sess.onMessage(JSON.stringify({ type: "auth", token: "tok" }));

    const hostCommands: string[] = [];
    const origSend = sock.send.bind(sock);
    sock.send = (raw: string) => {
      origSend(raw);
      const msg = JSON.parse(raw) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      if (typeof msg.id !== "number" || !msg.method) return;
      hostCommands.push(msg.method);
      const reply = (result: Record<string, unknown>) =>
        queueMicrotask(() => void sess.onMessage(JSON.stringify({ id: msg.id, result })));

      if (msg.method === "Target.createBrowserContext") {
        reply({ browserContextId: "e-ctx-live" });
      } else if (msg.method === "Target.createTarget") {
        reply({ targetId: "e-tgt-1" });
      } else if (msg.method === "Target.attachToTarget") {
        reply({ sessionId: "e-sid-1" });
      } else if (msg.method === "Page.navigate") {
        queueMicrotask(() => {
          void sess.onMessage(JSON.stringify({ id: msg.id, result: { frameId: "e-tgt-1" } }));
          void sess.onMessage(
            JSON.stringify({
              method: "Page.frameNavigated",
              params: { frame: { url: msg.params?.url } },
              sessionId: msg.sessionId,
            }),
          );
          void sess.onMessage(
            JSON.stringify({ method: "Page.loadEventFired", params: {}, sessionId: msg.sessionId }),
          );
        });
      } else if (msg.method === "Page.getFrameTree") {
        reply({
          frameTree: { frame: { id: "e-tgt-1", url: "http://127.0.0.1:4321/" }, childFrames: [] },
        });
      } else if (msg.method === "Page.captureScreenshot") {
        reply({ data: Buffer.from("e-jpeg").toString("base64") });
      } else if (msg.method === "Runtime.evaluate") {
        const expr = String(msg.params?.expression ?? "");
        if (expr.includes("document.title") && expr.includes("icon")) {
          reply({
            result: { type: "string", value: JSON.stringify({ title: "Hosted Page", icon: "" }) },
          });
        } else {
          reply({
            result: {
              type: "object",
              value: {
                url: "http://127.0.0.1:4321/",
                title: "Hosted Page",
                text: "hi",
                items: [],
                iframes: [],
              },
            },
          });
        }
      } else {
        reply({});
      }
    };

    const opened = await browser.openTab({ url: "http://127.0.0.1:4321/" });
    expect(hostCommands).toContain("Target.createBrowserContext");
    expect(browser.browserHost.getStatus().connected).toBe(true);

    expect(browser.listTabs()[0]?.hostTargetId).toBe("e-tgt-1");

    // A desktop viewer showing the real page counts as watching but needs no frames
    const desktopSocket = new FakeStreamSocket();
    await browser.frameHub.attachViewer(desktopSocket, opened.tab.id, { kind: "local" });
    browser.frameHub.handleSocketMessage(
      desktopSocket,
      JSON.stringify({ type: "frames", enabled: false }),
    );
    await sleep(50);
    expect(browser.frameHub.getViewerCount(opened.tab.id)).toBe(1);
    expect(browser.frameHub.isScreencastActive(opened.tab.id)).toBe(false);

    // Attach a remote (mobile) viewer to FrameHub
    const mobileSocket = new FakeStreamSocket();
    await browser.frameHub.attachViewer(mobileSocket, opened.tab.id, {
      kind: "remote",
      deviceId: "phone-1",
    });
    expect(browser.frameHub.getViewerCount(opened.tab.id)).toBe(2);

    // A remote device cannot switch its own stream off
    browser.frameHub.handleSocketMessage(
      mobileSocket,
      JSON.stringify({ type: "frames", enabled: false }),
    );
    await sleep(50);
    expect(browser.frameHub.isScreencastActive(opened.tab.id)).toBe(true);
    browser.frameHub.detachSocket(desktopSocket);

    // Crash the browser host socket
    sock.close(1006, "Host crashed");
    await sleep(300);

    // Wait briefly for fallback migration to finish
    for (let i = 0; i < 20; i++) {
      if (browser.frameHub.isScreencastActive(opened.tab.id) && browser.listTabs().length === 1) {
        break;
      }
      await sleep(50);
    }

    // Same tab stays open, mobile viewer stays connected, and screencast resumed on pipe Chrome
    expect(browser.browserHost.getStatus().connected).toBe(false);
    expect(browser.listTabs().map((t) => t.id)).toEqual([opened.tab.id]);
    // Without a host there is no real view to show: the desktop goes back to the stream
    expect(browser.listTabs()[0]?.hostTargetId).toBeUndefined();
    expect(browser.frameHub.getViewerCount(opened.tab.id)).toBe(1);
    expect(mobileSocket.readyState).toBe(1);
    expect(browser.frameHub.isScreencastActive(opened.tab.id)).toBe(true);
  });

  async function popupSetup(options?: {
    readonly unreachableUrl?: string;
    readonly beforePopup?: (browser: BrowserService, openerTabId: string) => void;
  }) {
    const chromeBin = writeFakePipeChromeBinary(tmpDir);
    const browser = new BrowserService({
      kernel: createKernel(),
      miraHome: path.join(tmpDir, "mira-popups"),
      getBinary: () => chromeBin,
      hostReconnectGraceMs: 20,
    });
    services.push(browser);
    const sock = new FakeSocket();
    const sess = browser.browserHost.attachSocket(sock, (t) => t === "tok");
    sock.onCloseHook = () => sess.onClose();
    await sess.onMessage(
      JSON.stringify({
        type: "auth",
        token: "tok",
        capabilities: { nativeView: true, persistentContexts: true, popupTabs: true },
      }),
    );
    const commands: string[] = [];
    const live = new Set<string>();
    let attached = 0;
    const origSend = sock.send.bind(sock);
    sock.send = (raw: string) => {
      origSend(raw);
      const msg = JSON.parse(raw) as { id: number; method: string };
      if (!msg.method) return;
      commands.push(msg.method);
      let result: Record<string, unknown> = {};
      if (msg.method === "Target.createBrowserContext") result = { browserContextId: "ctx" };
      else if (msg.method === "Target.createTarget") {
        live.add("opener");
        result = { targetId: "opener" };
      } else if (msg.method === "Target.attachToTarget") {
        result = { sessionId: `sid-${++attached}` };
      } else if (msg.method === "Target.getTargets") {
        result = { targetInfos: [...live].map((targetId) => ({ targetId, type: "page" })) };
      } else if (msg.method === "Page.getFrameTree" && options?.unreachableUrl) {
        result = {
          frameTree: {
            frame: {
              id: "popup",
              url: "chrome-error://chromewebdata/",
              unreachableUrl: options.unreachableUrl,
            },
          },
        };
      } else if (msg.method === "Runtime.evaluate") {
        result = {
          result: {
            type: "object",
            value: { url: "about:blank", title: "", text: "", items: [], iframes: [] },
          },
        };
      }
      queueMicrotask(() => void sess.onMessage(JSON.stringify({ id: msg.id, result })));
    };

    const opened = await browser.openTab({ url: "about:blank", sessionId: "agent-1" });
    const emit = (method: string, params: Record<string, unknown>) =>
      sess.onMessage(JSON.stringify({ method, params, sessionId: "sid-1" }));
    live.add("popup");
    options?.beforePopup?.(browser, opened.tab.id);
    const sentByOpen = commands.length;
    await emit("Page.windowOpen", { url: "https://example.com/login" });
    await emit("Target.popupCreated", { targetId: "popup" });
    for (let i = 0; i < 40 && browser.listTabs().length < 2; i++) await sleep(25);
    const popup = browser.listTabs().find((t) => t.id !== opened.tab.id)!;
    return { browser, sock, sess, commands, sentByOpen, opened, popup };
  }

  function blockOn(browser: BrowserService, tabId: string, url: string) {
    const { tabs } = browser as unknown as {
      tabs: Map<string, { controller: BrowserPageController }>;
    };
    tabs.get(tabId)!.controller.recordEgressBlock({
      url,
      reason: "Unapproved target",
      category: "rule_deny",
    });
  }

  it("shows why a popup was blocked before it became a tab", async () => {
    const { browser, popup } = await popupSetup({
      unreachableUrl: "https://example.net/",
      beforePopup: (b, openerTabId) => blockOn(b, openerTabId, "https://example.net:443"),
    });
    await sleep(100);
    expect(browser.listTabs().find((t) => t.id === popup.id)).toMatchObject({
      url: "https://example.net/",
      loadError: { reason: "blocked_rule" },
    });
  });

  it("shows why a popup was blocked when its error page arrives after it became a tab", async () => {
    const { browser, sess, opened, popup } = await popupSetup({
      beforePopup: (b, openerTabId) => blockOn(b, openerTabId, "https://example.net:443"),
    });
    await sleep(100);
    await sess.onMessage(
      JSON.stringify({
        method: "Page.frameNavigated",
        params: {
          frame: {
            id: "popup",
            url: "chrome-error://chromewebdata/",
            unreachableUrl: "https://example.net/",
          },
        },
        sessionId: "sid-2",
      }),
    );
    const tabs = browser.listTabs();
    expect(tabs.find((t) => t.id === popup.id)).toMatchObject({
      url: "https://example.net/",
      loadError: { reason: "blocked_rule" },
    });
    expect(tabs.find((t) => t.id === opened.tab.id)?.loadError).toBeUndefined();
  });

  it("takes over a popup as a tab beside its opener", async () => {
    const { browser, commands, sentByOpen, opened, popup } = await popupSetup();
    expect(popup).toMatchObject({
      openerTabId: opened.tab.id,
      ownerSessionId: "agent-1",
      controlState: "agent",
      profileName: opened.tab.profileName,
    });
    // The host's page is used as is; the opener is not navigated to the popup's address.
    expect(commands.filter((c) => c === "Target.createTarget")).toHaveLength(1);
    expect(commands.slice(sentByOpen)).not.toContain("Page.navigate");

    // Taking over either page takes over both.
    browser.takeoverTab(popup.id);
    expect(browser.listTabs().map((t) => t.controlState)).toEqual(["manual", "manual"]);

    // A sign-in popup closes itself when done: the wait moves to the opener.
    browser.resumeTab(popup.id);
    const paused = browser.performAction({
      action: "pause_for_human",
      tabId: popup.id,
      sessionId: "agent-1",
    });
    for (let i = 0; i < 40 && browser.listTabs()[0]?.controlState !== "paused_auth"; i++) {
      await sleep(25);
    }
    await browser.closeTab(popup.id);
    expect(browser.listTabs().map((t) => [t.id, t.controlState])).toEqual([
      [opened.tab.id, "paused_auth"],
    ]);
    browser.resumeTab(opened.tab.id);
    await paused;
    expect(commands).not.toContain("Target.disposeBrowserContext");
  });

  it("drops popups and restores only their opener when the host goes away", async () => {
    const { browser, sock, opened } = await popupSetup();
    sock.close(1006, "Host crashed");
    for (let i = 0; i < 60; i++) {
      const tabs = browser.listTabs();
      if (tabs.length === 1 && tabs[0]!.hostTargetId === undefined) break;
      await sleep(50);
    }
    await sleep(200);
    expect(browser.listTabs().map((t) => t.id)).toEqual([opened.tab.id]);
  });

  it("passes browserContextId in Browser.setDownloadBehavior for isolated contexts and omits it otherwise", async () => {
    const { BrowserPageController } = await import("../src/browser/action-engine.ts");
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const fakeConn = {
      kind: "browser-host" as const,
      isConnected: () => true,
      send: async <T = Record<string, unknown>>(
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<T> => {
        calls.push({ method, params });
        return {} as T;
      },
      onEvent: () => () => {},
      onClose: () => () => {},
      close: async () => {},
    };

    const withCtx = new BrowserPageController({
      tabId: "t1",
      connection: fakeConn,
      targetId: "tgt1",
      mainSessionId: "s1",
      browserContextId: "ctx_42",
      downloadsDir: path.join(tmpDir, "dl1"),
      screenshotDir: path.join(tmpDir, "shot1"),
    });
    await withCtx.initialize();
    const dlCallWithCtx = calls.find((c) => c.method === "Browser.setDownloadBehavior");
    expect(dlCallWithCtx?.params).toMatchObject({
      behavior: "allow",
      browserContextId: "ctx_42",
      eventsEnabled: true,
    });
    withCtx.dispose();

    calls.length = 0;
    const withoutCtx = new BrowserPageController({
      tabId: "t2",
      connection: fakeConn,
      targetId: "tgt2",
      mainSessionId: "s2",
      downloadsDir: path.join(tmpDir, "dl2"),
      screenshotDir: path.join(tmpDir, "shot2"),
    });
    await withoutCtx.initialize();
    const dlCallWithoutCtx = calls.find((c) => c.method === "Browser.setDownloadBehavior");
    expect(dlCallWithoutCtx?.params).toMatchObject({
      behavior: "allow",
      eventsEnabled: true,
    });
    expect("browserContextId" in (dlCallWithoutCtx?.params ?? {})).toBe(false);
    withoutCtx.dispose();
  });
});
