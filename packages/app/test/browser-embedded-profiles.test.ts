import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createKernel } from "@mira/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  BrowserService,
  CoreCommandRegistry,
  type BrowserHostSocketLike,
} from "../src/index.ts";
import { isCommandAllowedForCaller } from "../src/devices/remote-scopes.ts";
import { registerBrowserRpcCommands } from "../src/rpc/browser-rpc.ts";

class FakeHostSocket implements BrowserHostSocketLike {
  readyState = 1;
  readonly sent: string[] = [];
  onCloseHook?: () => void;

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("Socket not open");
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onCloseHook?.();
  }
}

interface FakeEmbeddedHostHandle {
  readonly sock: FakeHostSocket;
  readonly commands: Array<{ method: string; params: Record<string, unknown> }>;
  readonly createdContexts: Array<{ id: string; persistentKey?: string; proxyServer?: string }>;
  readonly clearedKeys: string[];
  readonly disposedContexts: string[];
  readonly setCookieBatches: Array<{ browserContextId?: string; cookies: Array<Record<string, unknown>> }>;
  browserCloseCalls: number;
  cookieStoreByCtx: Map<string, Array<Record<string, unknown>>>;
}

async function attachFakeHost(
  service: BrowserService,
  options?: {
    readonly capabilities?: { readonly nativeView: boolean; readonly persistentContexts: boolean };
    readonly omitCapabilities?: boolean;
    readonly failProxyOnCreate?: boolean;
    readonly cookieApplyMode?: "all" | "partial" | "fail-all";
    readonly onCommand?: (method: string, params: Record<string, unknown>) => Record<string, unknown> | undefined;
  },
): Promise<FakeEmbeddedHostHandle> {
  const sock = new FakeHostSocket();
  const sess = service.browserHost.attachSocket(sock, (t) => t === "tok");
  sock.onCloseHook = () => sess.onClose();

  const authFrame: Record<string, unknown> = {
    type: "auth",
    token: "tok",
    protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
  };
  if (!options?.omitCapabilities && options?.capabilities) {
    authFrame.capabilities = options.capabilities;
  }
  let ctxSeq = 0;
  let tgtSeq = 0;
  let sidSeq = 0;
  const commands: FakeEmbeddedHostHandle["commands"] = [];
  const createdContexts: FakeEmbeddedHostHandle["createdContexts"] = [];
  const clearedKeys: string[] = [];
  const disposedContexts: string[] = [];
  const setCookieBatches: FakeEmbeddedHostHandle["setCookieBatches"] = [];
  const cookieStoreByCtx = new Map<string, Array<Record<string, unknown>>>();

  const handle: FakeEmbeddedHostHandle = {
    sock,
    commands,
    createdContexts,
    clearedKeys,
    disposedContexts,
    setCookieBatches,
    browserCloseCalls: 0,
    cookieStoreByCtx,
  };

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
    const params = msg.params ?? {};
    commands.push({ method: msg.method, params });

    const reply = (result: Record<string, unknown>) =>
      queueMicrotask(() => void sess.onMessage(JSON.stringify({ id: msg.id, result })));
    const replyErr = (message: string) =>
      queueMicrotask(() =>
        void sess.onMessage(JSON.stringify({ id: msg.id, error: { code: -32000, message } })),
      );

    const custom = options?.onCommand?.(msg.method, params);
    if (custom) {
      reply(custom);
      return;
    }

    if (msg.method === "Browser.close") {
      handle.browserCloseCalls++;
      reply({});
      return;
    }
    if (msg.method === "Target.createBrowserContext") {
      if (options?.failProxyOnCreate) {
        replyErr("Failed to set proxy");
        return;
      }
      const id = `emb-ctx-${++ctxSeq}`;
      const persistentKey =
        typeof params.persistentKey === "string" ? params.persistentKey : undefined;
      const proxyServer = typeof params.proxyServer === "string" ? params.proxyServer : undefined;
      createdContexts.push({ id, persistentKey, proxyServer });
      cookieStoreByCtx.set(id, []);
      reply({ browserContextId: id });
      return;
    }
    if (msg.method === "Target.disposeBrowserContext") {
      const id = String(params.browserContextId ?? "");
      disposedContexts.push(id);
      reply({});
      return;
    }
    if (msg.method === "Mira.clearPersistentContext") {
      clearedKeys.push(String(params.persistentKey ?? ""));
      reply({ cleared: true });
      return;
    }
    if (msg.method === "Target.createTarget") {
      reply({ targetId: `emb-tgt-${++tgtSeq}` });
      return;
    }
    if (msg.method === "Target.attachToTarget") {
      reply({ sessionId: `emb-sid-${++sidSeq}` });
      return;
    }
    if (msg.method === "Storage.setCookies") {
      const ctxId = typeof params.browserContextId === "string" ? params.browserContextId : undefined;
      const cookies = Array.isArray(params.cookies)
        ? (params.cookies as Array<Record<string, unknown>>)
        : [];
      setCookieBatches.push({ browserContextId: ctxId, cookies });
      const mode = options?.cookieApplyMode ?? "all";
      if (mode === "fail-all") {
        reply({ applied: 0, failed: cookies.length });
        return;
      }
      if (mode === "partial" && cookies.length > 1) {
        const kept = cookies.slice(0, -1);
        if (ctxId) cookieStoreByCtx.set(ctxId, [...(cookieStoreByCtx.get(ctxId) ?? []), ...kept]);
        reply({ applied: kept.length, failed: 1 });
        return;
      }
      if (ctxId) cookieStoreByCtx.set(ctxId, [...(cookieStoreByCtx.get(ctxId) ?? []), ...cookies]);
      reply({ applied: cookies.length, failed: 0 });
      return;
    }
    if (msg.method === "Storage.getCookies") {
      const ctxId = typeof params.browserContextId === "string" ? params.browserContextId : "";
      reply({ cookies: cookieStoreByCtx.get(ctxId) ?? [] });
      return;
    }
    if (msg.method === "Page.navigate") {
      queueMicrotask(() => {
        void sess.onMessage(JSON.stringify({ id: msg.id, result: { frameId: "f1" } }));
        void sess.onMessage(
          JSON.stringify({
            method: "Page.frameNavigated",
            params: { frame: { url: params.url } },
            sessionId: msg.sessionId,
          }),
        );
        void sess.onMessage(
          JSON.stringify({ method: "Page.loadEventFired", params: {}, sessionId: msg.sessionId }),
        );
      });
      return;
    }
    if (msg.method === "Page.getFrameTree") {
      reply({ frameTree: { frame: { id: "f1", url: "about:blank" }, childFrames: [] } });
      return;
    }
    if (msg.method === "Runtime.evaluate") {
      reply({
        result: {
          type: "object",
          value: { url: "about:blank", title: "Embedded", text: "ok", items: [], iframes: [] },
        },
      });
      return;
    }
    reply({});
  };

  await sess.onMessage(JSON.stringify(authFrame));

  return handle;
}

function writeFakePipeChromeBinary(
  dir: string,
  options?: {
    readonly name?: string;
    readonly cookies?: readonly Record<string, unknown>[];
    readonly delayCookiesMs?: number;
  },
): string {
  const binPath = path.join(dir, options?.name ?? "fake-pipe-chrome");
  const cookiesJson = JSON.stringify(options?.cookies ?? []);
  const delayMs = options?.delayCookiesMs ?? 0;
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readStream = fs.createReadStream(null, { fd: 3 });
const writeStream = fs.createWriteStream(null, { fd: 4 });
let buf = Buffer.alloc(0);
let ctxSeq = 0;
let tgtSeq = 0;
let sidSeq = 0;
let lastUrl = "about:blank";
const COOKIES = ${cookiesJson};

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
  if (method === "Storage.getCookies") {
    setTimeout(() => send({ id, result: { cookies: COOKIES } }), ${delayMs});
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
  if (method === "Runtime.evaluate") {
    send({
      id,
      result: {
        result: {
          type: "object",
          value: { url: lastUrl, title: "External Pipe", text: "pipe ok", items: [], iframes: [] },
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

describe("Embedded persistent browser profiles", () => {
  let tmpDir: string;
  let miraHome: string;
  let projectDir: string;
  const services: BrowserService[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-embedded-prof-"));
    miraHome = path.join(tmpDir, "mira-home");
    projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(miraHome, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
  });

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.dispose().catch(() => {});
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("selects embedded vs external strictly from capabilities and hostPreference", async () => {
    const fakeChrome = writeFakePipeChromeBinary(tmpDir);
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => fakeChrome,
    });
    services.push(svc);

    const prof = await svc.createProfile({ name: "work", scope: "project", projectCwd: projectDir });
    expect(prof.hostPreference).toBe("auto");

    // 1. Legacy host (no capabilities in auth frame) -> saved profile stays external
    const legacyHost = await attachFakeHost(svc, { omitCapabilities: true });
    const legacyTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "work",
      projectCwd: projectDir,
    });
    expect(legacyTab.tab.host).toBe("external");
    expect(legacyHost.createdContexts).toHaveLength(0);
    await svc.closeTab(legacyTab.tab.id);
    legacyHost.sock.close();

    // 2. Host explicitly declaring persistentContexts: false -> stays external
    const noPersistHost = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: false },
    });
    const noPersistTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "work",
      projectCwd: projectDir,
    });
    expect(noPersistTab.tab.host).toBe("external");
    expect(noPersistHost.createdContexts).toHaveLength(0);
    await svc.closeTab(noPersistTab.tab.id);
    noPersistHost.sock.close();

    // 3. Host declaring persistentContexts: true -> auto uses embedded with proxy before first target
    const capHost = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    const embTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "work",
      projectCwd: projectDir,
    });
    expect(embTab.tab.host).toBe("embedded");
    expect(capHost.createdContexts).toHaveLength(1);
    expect(capHost.createdContexts[0]).toMatchObject({
      persistentKey: prof.id,
    });
    expect(capHost.createdContexts[0]!.proxyServer).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const firstCreateIdx = capHost.commands.findIndex((c) => c.method === "Target.createBrowserContext");
    const firstTargetIdx = capHost.commands.findIndex((c) => c.method === "Target.createTarget");
    expect(firstCreateIdx).toBeGreaterThanOrEqual(0);
    expect(firstTargetIdx).toBeGreaterThan(firstCreateIdx);

    // 4. hostPreference: "external" stays external even when host declares persistentContexts: true
    await svc.closeTab(embTab.tab.id);
    const updated = await svc.setProfileHostPreference("work", "external", projectDir);
    expect(updated.hostPreference).toBe("external");
    const extTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "work",
      projectCwd: projectDir,
    });
    expect(extTab.tab.host).toBe("external");
    expect(capHost.createdContexts).toHaveLength(1);
  });

  it("allows more than 3 embedded profiles concurrently and never calls Browser.close when closing one", async () => {
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
    });
    services.push(svc);

    const host = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });

    const names = ["p1", "p2", "p3", "p4", "p5"];
    const opened = [];
    for (const name of names) {
      await svc.createProfile({ name, scope: "project", projectCwd: projectDir });
      const res = await svc.openTab({
        url: "about:blank",
        profileSpec: name,
        projectCwd: projectDir,
      });
      expect(res.tab.host).toBe("embedded");
      opened.push(res.tab);
    }

    expect(svc.listTabs()).toHaveLength(5);
    expect(host.createdContexts).toHaveLength(5);

    // Closing one profile must not call Browser.close on the shared host or touch others' tabs
    await svc.closeTab(opened[0]!.id);
    expect(host.browserCloseCalls).toBe(0);
    expect(svc.listTabs()).toHaveLength(4);

    // Changing hostPreference on an idle closed profile disposes only its context, never Browser.close
    await svc.setProfileHostPreference("p1", "external", projectDir);
    expect(host.browserCloseCalls).toBe(0);
    expect(host.disposedContexts).toContain(host.createdContexts[0]!.id);
    expect(svc.listTabs()).toHaveLength(4);
  });

  it("fails closed when embedded proxy context creation fails", async () => {
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
    });
    services.push(svc);
    await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
      failProxyOnCreate: true,
    });
    await svc.createProfile({ name: "closed", scope: "project", projectCwd: projectDir });
    await expect(
      svc.openTab({ url: "about:blank", profileSpec: "closed", projectCwd: projectDir }),
    ).rejects.toThrow(/Failed to set proxy/);
    expect(svc.listTabs()).toHaveLength(0);
  });

  it("migrates existing external cookies once without mutating external data, handles partial failure, and skips fresh profiles", async () => {
    const seedCookies = [
      {
        name: "sid",
        value: "SECRET_MIGRATED_VALUE",
        domain: "app.example.com",
        path: "/",
        session: true,
        hostOnly: true,
        httpOnly: true,
        secure: true,
        sameSite: "Strict",
      },
      {
        name: "pref",
        value: "dark",
        domain: ".example.com",
        path: "/",
        expires: 1900000000,
        httpOnly: false,
        secure: true,
        sameSite: "Lax",
      },
    ];
    const fakeChrome = writeFakePipeChromeBinary(tmpDir, { cookies: seedCookies });
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => fakeChrome,
    });
    services.push(svc);

    const host = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
      cookieApplyMode: "partial",
    });

    // Fresh profile with no external data needs no migration and no signInRequired
    const fresh = await svc.createProfile({ name: "fresh", scope: "project", projectCwd: projectDir });
    const freshTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "fresh",
      projectCwd: projectDir,
    });
    expect(host.setCookieBatches).toHaveLength(0);
    expect(
      svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === fresh.id)?.signInRequired,
    ).toBeUndefined();
    await svc.closeTab(freshTab.tab.id);

    // Existing profile with Cookies DB + storage cache migrates once without modifying external file
    const legacy = await svc.createProfile({ name: "legacy", scope: "project", projectCwd: projectDir });
    const cookiesDb = path.join(miraHome, "browser", "profiles", legacy.id, "user-data", "Default", "Cookies");
    fs.mkdirSync(path.dirname(cookiesDb), { recursive: true });
    fs.writeFileSync(cookiesDb, "fake-sqlite-bytes", "utf8");
    svc.profiles.recordOriginStorageCache(legacy.id, {
      origin: "https://app.example.com",
      localStorage: { theme: "dark" },
    });

    const tab1 = await svc.openTab({
      url: "about:blank",
      profileSpec: "legacy",
      projectCwd: projectDir,
    });
    expect(host.setCookieBatches).toHaveLength(1);
    expect(host.setCookieBatches[0]!.cookies).toEqual([
      expect.objectContaining({
        name: "sid",
        domain: "app.example.com",
        session: true,
        hostOnly: true,
        sameSite: "Strict",
      }),
      expect.objectContaining({
        name: "pref",
        domain: ".example.com",
        session: false,
        expires: 1900000000,
        sameSite: "Lax",
      }),
    ]);
    // Partial failure still succeeds without setting signInRequired
    expect(
      svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === legacy.id)?.signInRequired,
    ).toBeUndefined();
    // External data untouched
    expect(fs.readFileSync(cookiesDb, "utf8")).toBe("fake-sqlite-bytes");
    await svc.closeTab(tab1.tab.id);

    // Switching external -> auto again does NOT re-migrate
    await svc.setProfileHostPreference("legacy", "external", projectDir);
    await svc.setProfileHostPreference("legacy", "auto", projectDir);
    const tab2 = await svc.openTab({
      url: "about:blank",
      profileSpec: "legacy",
      projectCwd: projectDir,
    });
    expect(host.setCookieBatches).toHaveLength(1);
    await svc.closeTab(tab2.tab.id);
  });

  it("sets signInRequired when migration is unavailable or times out, and clears it on switch/sign-in/clear", async () => {
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      migrationTimeoutMs: 60,
      getBinary: () => writeFakePipeChromeBinary(tmpDir, { name: "slow-chrome", delayCookiesMs: 400 }),
    });
    services.push(svc);
    const host = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });

    const prof = await svc.createProfile({ name: "migr", scope: "project", projectCwd: projectDir });
    const cookiesDb = path.join(miraHome, "browser", "profiles", prof.id, "user-data", "Default", "Cookies");
    fs.mkdirSync(path.dirname(cookiesDb), { recursive: true });
    fs.writeFileSync(cookiesDb, "fake-sqlite", "utf8");

    // Timeout -> continues opening embedded, sets signInRequired: true
    const tab = await svc.openTab({
      url: "about:blank",
      profileSpec: "migr",
      projectCwd: projectDir,
    });
    expect(tab.tab.host).toBe("embedded");
    expect(
      svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === prof.id)?.signInRequired,
    ).toBe(true);
    await svc.closeTab(tab.tab.id);

    // Switching to external hides signInRequired; switching back restores it until cleared
    await svc.setProfileHostPreference("migr", "external", projectDir);
    expect(
      svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === prof.id)?.signInRequired,
    ).toBeUndefined();
    await svc.setProfileHostPreference("migr", "auto", projectDir);
    expect(
      svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === prof.id)?.signInRequired,
    ).toBe(true);

    // Closing a tab after user signs in (cookies present in embedded context) clears signInRequired
    const tab2 = await svc.openTab({
      url: "about:blank",
      profileSpec: "migr",
      projectCwd: projectDir,
    });
    const ctxId = host.createdContexts.at(-1)!.id;
    host.cookieStoreByCtx.set(ctxId, [{ name: "auth", value: "v", domain: "example.com" }]);
    await svc.closeTab(tab2.tab.id);
    expect(
      svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === prof.id)?.signInRequired,
    ).toBeUndefined();
  });

  it("clears and deletes embedded data immediately when connected and queues pending removal when disconnected", async () => {
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
    });
    services.push(svc);

    const p1 = await svc.createProfile({ name: "one", scope: "project", projectCwd: projectDir });
    const p2 = await svc.createProfile({ name: "two", scope: "project", projectCwd: projectDir });

    // Connected clear & delete call Mira.clearPersistentContext immediately
    const host1 = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    await svc.clearProfile("one", projectDir);
    expect(host1.clearedKeys).toEqual([p1.id]);
    expect(svc.profiles.readPendingEmbeddedClears().size).toBe(0);
    host1.sock.close();

    // Disconnected clear & delete queue pending removals
    await svc.clearProfile("one", projectDir);
    await svc.deleteProfile("two", projectDir);
    expect([...svc.profiles.readPendingEmbeddedClears()].sort()).toEqual([p1.id, p2.id].sort());

    // Next connected host with persistentContexts flushes pending removals automatically
    const host2 = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    for (let i = 0; i < 20 && svc.profiles.readPendingEmbeddedClears().size > 0; i++) {
      await sleep(20);
    }
    expect(host2.clearedKeys.sort()).toEqual([p1.id, p2.id].sort());
    expect(svc.profiles.readPendingEmbeddedClears().size).toBe(0);
  });

  it("waits through a brief host reconnect without spawning external Chrome, and falls back after grace period", async () => {
    const fakeChrome = writeFakePipeChromeBinary(tmpDir);
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => fakeChrome,
      hostReconnectGraceMs: 120,
    });
    services.push(svc);

    const prof = await svc.createProfile({ name: "stay", scope: "project", projectCwd: projectDir });
    const host1 = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    const opened = await svc.openTab({
      url: "about:blank",
      profileSpec: "stay",
      projectCwd: projectDir,
    });
    expect(opened.tab.host).toBe("embedded");

    // 1. Brief disconnect + reconnect within grace period -> stays embedded with proxy applied before target
    host1.sock.close();
    await sleep(30);
    expect(svc.listTabs()[0]?.host).toBe("embedded");
    const host2 = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    for (let i = 0; i < 20 && host2.createdContexts.length === 0; i++) {
      await sleep(20);
    }
    expect(host2.createdContexts).toHaveLength(1);
    expect(host2.createdContexts[0]).toMatchObject({ persistentKey: prof.id });
    expect(host2.createdContexts[0]!.proxyServer).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(svc.listTabs()[0]?.host).toBe("embedded");

    // 2. Sustained disconnect beyond grace period -> falls back to external, reports host: external
    host2.sock.close();
    for (let i = 0; i < 40 && svc.listTabs()[0]?.host !== "external"; i++) {
      await sleep(30);
    }
    expect(svc.listTabs()[0]?.host).toBe("external");

    // Closing the fallback tab releases the lease cleanly (the idle external process is reaped later)
    await svc.closeTab(opened.tab.id);
    const afterClose = svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === prof.id);
    expect(afterClose?.lease).toBeUndefined();
  });

  it("exposes local-only browser.profile.host.set command and refuses when profile has open tabs", async () => {
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
    });
    services.push(svc);
    await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });

    const kernel = createKernel();
    const registry = new CoreCommandRegistry(kernel);
    registerBrowserRpcCommands(registry, svc, kernel);

    const cmd = registry.get("browser.profile.host.set");
    expect(cmd).toBeDefined();
    expect(
      isCommandAllowedForCaller(
        "browser.profile.host.set",
        { kind: "remote", deviceId: "d1" },
        "full",
      ),
    ).toBe(false);
    await expect(
      cmd!.handler(
        { name: "work", hostPreference: "external", cwd: projectDir },
        { kind: "remote", deviceId: "d1" },
      ),
    ).rejects.toThrow(/restricted to local host callers/);

    await svc.createProfile({ name: "work", scope: "project", projectCwd: projectDir });
    const tab = await svc.openTab({
      url: "about:blank",
      profileSpec: "work",
      projectCwd: projectDir,
    });

    // Refuses while profile has open tabs
    await expect(
      cmd!.handler({ name: "work", hostPreference: "external", cwd: projectDir }, { kind: "local" }),
    ).rejects.toThrow(/currently in use/);

    await svc.closeTab(tab.tab.id);
    const res = (await cmd!.handler(
      { name: "work", hostPreference: "external", cwd: projectDir },
      { kind: "local" },
    )) as { profile: { hostPreference: string } };
    expect(res.profile.hostPreference).toBe("external");
  });
});
