import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createKernel } from "@mira/kernel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  BrowserService,
  CoreCommandRegistry,
  type BrowserHostSocketLike,
} from "../src/index.ts";
import { BROWSER_PROFILES_UPDATED_TOPIC } from "@mira/ui-api";
import { spawn } from "node:child_process";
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
  readonly sess: ReturnType<BrowserService["browserHost"]["attachSocket"]>;
  readonly commands: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }>;
  readonly createdContexts: Array<{ id: string; persistentKey?: string; proxyServer?: string }>;
  readonly clearedKeys: string[];
  readonly disposedContexts: string[];
  readonly setCookieBatches: Array<{ browserContextId?: string; cookies: Array<Record<string, unknown>> }>;
  readonly addedScripts: Array<{ identifier: string; source: string; sessionId?: string }>;
  readonly removedScripts: string[];
  browserCloseCalls: number;
  cookieStoreByCtx: Map<string, Array<Record<string, unknown>>>;
}

async function attachFakeHost(
  service: BrowserService,
  options?: {
    readonly capabilities?: { readonly nativeView: boolean; readonly persistentContexts: boolean };
    readonly omitCapabilities?: boolean;
    readonly failProxyOnCreate?: boolean;
    readonly failClearPersistent?: boolean;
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
  let scriptSeq = 0;
  const commands: FakeEmbeddedHostHandle["commands"] = [];
  const createdContexts: FakeEmbeddedHostHandle["createdContexts"] = [];
  const clearedKeys: string[] = [];
  const disposedContexts: string[] = [];
  const setCookieBatches: FakeEmbeddedHostHandle["setCookieBatches"] = [];
  const addedScripts: FakeEmbeddedHostHandle["addedScripts"] = [];
  const removedScripts: string[] = [];
  const cookieStoreByCtx = new Map<string, Array<Record<string, unknown>>>();

  const handle: FakeEmbeddedHostHandle = {
    sock,
    sess,
    commands,
    createdContexts,
    clearedKeys,
    disposedContexts,
    setCookieBatches,
    addedScripts,
    removedScripts,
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
    commands.push({
      method: msg.method,
      params,
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
    });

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
      if (options?.failClearPersistent) {
        replyErr("Failed to clear persistent context");
        return;
      }
      clearedKeys.push(String(params.persistentKey ?? ""));
      reply({ cleared: true });
      return;
    }
    if (msg.method === "Page.addScriptToEvaluateOnNewDocument") {
      const identifier = `script-${++scriptSeq}`;
      addedScripts.push({
        identifier,
        source: String(params.source ?? ""),
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      });
      reply({ identifier });
      return;
    }
    if (msg.method === "Page.removeScriptToEvaluateOnNewDocument") {
      removedScripts.push(String(params.identifier ?? ""));
      reply({});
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
    readonly pidFile?: string;
    readonly inspectFile?: string;
  },
): string {
  const binPath = path.join(dir, options?.name ?? "fake-pipe-chrome");
  const cookiesJson = JSON.stringify(options?.cookies ?? []);
  const delayMs = options?.delayCookiesMs ?? 0;
  const pidFileJson = JSON.stringify(options?.pidFile ?? "");
  const inspectFileJson = JSON.stringify(options?.inspectFile ?? "");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const pidFile = ${pidFileJson};
if (pidFile) fs.writeFileSync(pidFile, String(process.pid), "utf8");
const inspectFile = ${inspectFileJson};
if (inspectFile) {
  const arg = process.argv.find((a) => a.startsWith("--user-data-dir="));
  const userDataDir = arg ? arg.slice("--user-data-dir=".length) : "";
  const files = [];
  function walk(cur) {
    if (!fs.existsSync(cur)) return;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else files.push(path.relative(userDataDir, full).replace(/\\\\/g, "/"));
    }
  }
  walk(userDataDir);
  const rootStat = fs.statSync(path.dirname(userDataDir));
  const cookiesPath = path.join(userDataDir, "Default", "Network", "Cookies");
  const cookiesMode = fs.existsSync(cookiesPath) ? (fs.statSync(cookiesPath).mode & 0o777) : null;
  fs.writeFileSync(inspectFile, JSON.stringify({
    userDataDir,
    copyRootMode: rootStat.mode & 0o777,
    cookiesMode,
    files: files.sort(),
  }), "utf8");
}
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

  it("follows http(s) windowOpen popups in place on embedded tabs under access rules without double navigation", async () => {
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
    });
    services.push(svc);
    const host = await attachFakeHost(svc, {
      capabilities: { nativeView: false, persistentContexts: true },
    });
    fs.mkdirSync(path.join(projectDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, ".mira", "browser.yml"),
      'rules:\n  - pattern: "blocked.example.com"\n    policy: deny\n',
      "utf8",
    );

    await svc.createProfile({ name: "oauth", scope: "project", projectCwd: projectDir });
    const opened = await svc.openTab({
      url: "https://app.example.com/",
      profileSpec: "oauth",
      projectCwd: projectDir,
    });
    const sessionId = host.commands.find((c) => c.method === "Page.navigate")!.sessionId!;
    const navCountBefore = host.commands.filter((c) => c.method === "Page.navigate").length;

    // 1. Non-http(s) URL is ignored
    await host.sess.onMessage(
      JSON.stringify({
        method: "Page.windowOpen",
        params: { url: "javascript:alert(1)" },
        sessionId,
      }),
    );
    await sleep(30);
    expect(host.commands.filter((c) => c.method === "Page.navigate")).toHaveLength(navCountBefore);

    // 2. Denied URL is blocked without navigating
    await host.sess.onMessage(
      JSON.stringify({
        method: "Page.windowOpen",
        params: { url: "https://blocked.example.com/login" },
        sessionId,
      }),
    );
    await sleep(30);
    expect(host.commands.filter((c) => c.method === "Page.navigate")).toHaveLength(navCountBefore);

    // 3. Allowed https URL navigates once in place without Target.getTargets popup lookup
    await host.sess.onMessage(
      JSON.stringify({
        method: "Page.windowOpen",
        params: { url: "https://sso.example.com/auth" },
        sessionId,
      }),
    );
    for (let i = 0; i < 20; i++) {
      if (host.commands.filter((c) => c.method === "Page.navigate").length > navCountBefore) break;
      await sleep(10);
    }
    const navsAfter = host.commands.filter((c) => c.method === "Page.navigate");
    expect(navsAfter).toHaveLength(navCountBefore + 1);
    expect(navsAfter.at(-1)!.params).toEqual({ url: "https://sso.example.com/auth" });
    expect(host.commands.filter((c) => c.method === "Target.getTargets")).toHaveLength(0);
    expect(opened.tab.host).toBe("embedded");
  });

  it("aborts migration on timeout and host disconnect, closes temporary browser, and never writes stale cookies later", async () => {
    const pidFile = path.join(tmpDir, "timeout-chrome.pid");
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      migrationTimeoutMs: 80,
      getBinary: () =>
        writeFakePipeChromeBinary(tmpDir, {
          name: "timeout-chrome",
          cookies: [{ name: "old", value: "stale", domain: "example.com", path: "/" }],
          delayCookiesMs: 400,
          pidFile,
        }),
    });
    services.push(svc);
    const host = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });

    const prof = await svc.createProfile({ name: "slow", scope: "project", projectCwd: projectDir });
    const cookiesDb = path.join(miraHome, "browser", "profiles", prof.id, "user-data", "Default", "Cookies");
    fs.mkdirSync(path.dirname(cookiesDb), { recursive: true });
    fs.writeFileSync(cookiesDb, "sqlite-data", "utf8");

    const tab = await svc.openTab({
      url: "about:blank",
      profileSpec: "slow",
      projectCwd: projectDir,
    });
    expect(tab.tab.host).toBe("embedded");
    expect(
      svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === prof.id)?.signInRequired,
    ).toBe(true);

    // Wait past delayed cookie response and verify nothing was written later.
    await sleep(600);
    expect(host.setCookieBatches).toHaveLength(0);
    const meta = JSON.parse(
      fs.readFileSync(path.join(miraHome, "browser", "profiles", prof.id, "meta.json"), "utf8"),
    ) as { embeddedMigratedAt?: number; embeddedMigrationFailed?: boolean };
    expect(meta.embeddedMigratedAt).toBeUndefined();
    expect(meta.embeddedMigrationFailed).toBe(true);

    // Temporary browser must have exited
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      let alive = true;
      for (let i = 0; i < 60 && alive; i++) {
        try {
          process.kill(pid, 0);
          await sleep(100);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    }

    // Disconnect mid-migration leaves metadata clean and aborts temp browser
    const discPidFile = path.join(tmpDir, "disc-chrome.pid");
    const svc2 = new BrowserService({
      kernel: createKernel(),
      miraHome: path.join(tmpDir, "mira-home-2"),
      migrationTimeoutMs: 5_000,
      getBinary: () =>
        writeFakePipeChromeBinary(tmpDir, {
          name: "disc-chrome",
          cookies: [{ name: "old", value: "stale", domain: "example.com", path: "/" }],
          delayCookiesMs: 600,
          pidFile: discPidFile,
        }),
    });
    services.push(svc2);
    const host2 = await attachFakeHost(svc2, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    const prof2 = await svc2.createProfile({ name: "disc", scope: "project", projectCwd: projectDir });
    const cookiesDb2 = path.join(tmpDir, "mira-home-2", "browser", "profiles", prof2.id, "user-data", "Default", "Cookies");
    fs.mkdirSync(path.dirname(cookiesDb2), { recursive: true });
    fs.writeFileSync(cookiesDb2, "sqlite-data", "utf8");

    const openPromise = svc2.openTab({
      url: "about:blank",
      profileSpec: "disc",
      projectCwd: projectDir,
    });
    for (let i = 0; i < 30 && !fs.existsSync(discPidFile); i++) {
      await sleep(15);
    }
    host2.sock.close();
    await openPromise.catch(() => {});
    await sleep(200);
    const meta2 = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "mira-home-2", "browser", "profiles", prof2.id, "meta.json"), "utf8"),
    ) as { embeddedMigratedAt?: number; embeddedMigrationFailed?: boolean; signInRequired?: boolean };
    expect(meta2.embeddedMigratedAt).toBeUndefined();
    expect(meta2.embeddedMigrationFailed).toBeUndefined();
    expect(meta2.signInRequired).toBeUndefined();
    expect(host2.setCookieBatches).toHaveLength(0);
    if (fs.existsSync(discPidFile)) {
      const pid = Number(fs.readFileSync(discPidFile, "utf8"));
      let alive = true;
      for (let i = 0; i < 60 && alive; i++) {
        try {
          process.kill(pid, 0);
          await sleep(100);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    }
  });

  it("selectively copies cookies with SQLite sidecars, key metadata, and localStorage into owner-only Mira dir and sweeps only dead leftovers", async () => {
    const inspectFile = path.join(tmpDir, "inspect.json");
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () =>
        writeFakePipeChromeBinary(tmpDir, {
          name: "inspect-chrome",
          cookies: [{ name: "sid", value: "v", domain: "example.com", path: "/" }],
          inspectFile,
        }),
    });
    services.push(svc);
    await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });

    const prof = await svc.createProfile({ name: "copy", scope: "project", projectCwd: projectDir });
    const ud = path.join(miraHome, "browser", "profiles", prof.id, "user-data");
    const write = (rel: string, data: string) => {
      const p = path.join(ud, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data, "utf8");
    };
    write("Local State", JSON.stringify({ os_crypt: { encrypted_key: "abc" } }));
    write("Default/Network/Cookies", "cookies-db");
    write("Default/Network/Cookies-wal", "wal");
    write("Default/Network/Cookies-shm", "shm");
    write("Default/Network/Cookies-journal", "journal");
    write("Default/Local Storage/leveldb/000001.ldb", "ldb");
    write("Default/Local Storage/leveldb/LOCK", "lock");
    write("Default/IndexedDB/big.bin", "skip-me");
    write("Default/Extensions/ext.bin", "skip-me");
    write("Default/Cache/huge.bin", "skip-me");

    await svc.openTab({ url: "about:blank", profileSpec: "copy", projectCwd: projectDir });

    const info = JSON.parse(fs.readFileSync(inspectFile, "utf8")) as {
      userDataDir: string;
      copyRootMode: number;
      cookiesMode: number | null;
      files: string[];
    };
    const migTmpRoot = path.join(miraHome, "browser", "migration-tmp");
    expect(info.userDataDir.startsWith(migTmpRoot)).toBe(true);
    if (process.platform !== "win32") {
      expect(info.copyRootMode).toBe(0o700);
      expect(info.cookiesMode).toBe(0o600);
    }
    expect(info.files).toContain("Local State");
    expect(info.files).toContain("Default/Network/Cookies");
    expect(info.files).toContain("Default/Network/Cookies-wal");
    expect(info.files).toContain("Default/Network/Cookies-shm");
    expect(info.files).toContain("Default/Network/Cookies-journal");
    expect(info.files).toContain("Default/Local Storage/leveldb/000001.ldb");
    expect(info.files).not.toContain("Default/Local Storage/leveldb/LOCK");
    expect(info.files).not.toContain("Default/IndexedDB/big.bin");
    expect(info.files).not.toContain("Default/Extensions/ext.bin");
    expect(info.files).not.toContain("Default/Cache/huge.bin");
    // Copy must be cleaned up after completion
    expect(fs.readdirSync(migTmpRoot)).toEqual([]);

    // Startup sweep removes dead-PID and old-orphan leftovers without touching live processes
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await new Promise<void>((r) => deadChild.once("exit", () => r()));
    const liveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    try {
      const deadDir = path.join(migTmpRoot, "mig-dead");
      const liveDir = path.join(migTmpRoot, "mig-live");
      const freshOrphan = path.join(migTmpRoot, "mig-fresh-orphan");
      const oldOrphan = path.join(migTmpRoot, "mig-old-orphan");
      for (const d of [deadDir, liveDir, freshOrphan, oldOrphan]) {
        fs.mkdirSync(d, { recursive: true });
      }
      fs.writeFileSync(path.join(deadDir, ".owner.json"), JSON.stringify({ pid: deadChild.pid }));
      fs.writeFileSync(path.join(liveDir, ".owner.json"), JSON.stringify({ pid: liveChild.pid }));
      const oldTime = new Date(Date.now() - 120_000);
      fs.utimesSync(oldOrphan, oldTime, oldTime);

      const swept = await svc.profiles.sweepStaleMigrationCopies();
      expect(swept).toBe(2);
      expect(fs.existsSync(deadDir)).toBe(false);
      expect(fs.existsSync(oldOrphan)).toBe(false);
      expect(fs.existsSync(liveDir)).toBe(true);
      expect(fs.existsSync(freshOrphan)).toBe(true);
    } finally {
      liveChild.kill("SIGKILL");
    }

    // Symlinked Cookies DB must fail migration instead of silently succeeding
    const symProf = await svc.createProfile({ name: "sym", scope: "project", projectCwd: projectDir });
    const symCookies = path.join(miraHome, "browser", "profiles", symProf.id, "user-data", "Default", "Cookies");
    const targetFile = path.join(tmpDir, "outside-cookies");
    fs.writeFileSync(targetFile, "secret", "utf8");
    fs.mkdirSync(path.dirname(symCookies), { recursive: true });
    fs.symlinkSync(targetFile, symCookies);
    svc.profiles.recordOriginStorageCache(symProf.id, {
      origin: "https://sym.example.com",
      localStorage: { k: "v" },
    });
    await svc.openTab({ url: "about:blank", profileSpec: "sym", projectCwd: projectDir });
    const symMeta = svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === symProf.id);
    expect(symMeta?.signInRequired).toBe(true);
  });

  it("persists pending localStorage hydration across sessions per origin and never restores after visit or clear", async () => {
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
    });
    services.push(svc);
    const host = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });

    const prof = await svc.createProfile({ name: "ls", scope: "project", projectCwd: projectDir });
    svc.profiles.recordOriginStorageCache(prof.id, {
      origin: "https://site-a.example.com",
      localStorage: { token: "tok-a", theme: "dark" },
    });
    svc.profiles.recordOriginStorageCache(prof.id, {
      origin: "https://site-b.example.com",
      localStorage: { token: "tok-b" },
    });

    const pendingFile = path.join(
      miraHome,
      "browser",
      "profiles",
      prof.id,
      "pending-storage-hydration.json",
    );

    // Session 1: both origins registered and persisted owner-only
    const tab1 = await svc.openTab({
      url: "about:blank",
      profileSpec: "ls",
      projectCwd: projectDir,
    });
    expect(fs.existsSync(pendingFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(pendingFile).mode & 0o777).toBe(0o600);
    }
    expect(host.addedScripts).toHaveLength(1);
    const script1 = host.addedScripts[0]!;
    expect(script1.source).toContain("https://site-a.example.com");
    expect(script1.source).toContain("https://site-b.example.com");

    // Verify script never overwrites newer embedded localStorage values
    const store = new Map<string, string>([["token", "newer-token"]]);
    const fakeLs = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
    const runHydration = new Function("location", "localStorage", "sessionStorage", script1.source);
    runHydration({ origin: "https://site-a.example.com" }, fakeLs, fakeLs);
    expect(store.get("token")).toBe("newer-token");
    expect(store.get("theme")).toBe("dark");

    // Navigating to site-a marks only site-a applied and replaces the active script
    await host.sess.onMessage(
      JSON.stringify({
        method: "Page.frameNavigated",
        params: { frame: { url: "https://site-a.example.com/home" } },
        sessionId: script1.sessionId,
      }),
    );
    await sleep(30);
    expect(Object.keys(svc.profiles.readPendingStorageHydration(prof.id))).toEqual([
      "https://site-b.example.com",
    ]);
    expect(host.removedScripts).toContain(script1.identifier);
    expect(host.addedScripts.at(-1)!.source).not.toContain("https://site-a.example.com");
    expect(host.addedScripts.at(-1)!.source).toContain("https://site-b.example.com");

    // Session 2 (after embeddedMigratedAt is already set): site-b is still hydrated, site-a is not
    await svc.closeTab(tab1.tab.id);
    await svc.setProfileHostPreference("ls", "external", projectDir);
    await svc.setProfileHostPreference("ls", "auto", projectDir);
    host.addedScripts.length = 0;
    const tab2 = await svc.openTab({
      url: "about:blank",
      profileSpec: "ls",
      projectCwd: projectDir,
    });
    expect(host.addedScripts).toHaveLength(1);
    const script2 = host.addedScripts[0]!;
    expect(script2.source).not.toContain("https://site-a.example.com");
    expect(script2.source).toContain("https://site-b.example.com");

    // Navigating to site-b deletes pending-storage-hydration.json completely
    await host.sess.onMessage(
      JSON.stringify({
        method: "Page.frameNavigated",
        params: { frame: { url: "https://site-b.example.com/app" } },
        sessionId: script2.sessionId,
      }),
    );
    await sleep(30);
    expect(fs.existsSync(pendingFile)).toBe(false);
    await svc.closeTab(tab2.tab.id);

    // clearProfile removes any leftover pending hydration file so cleared data never comes back
    svc.profiles.recordOriginStorageCache(prof.id, {
      origin: "https://site-c.example.com",
      localStorage: { token: "tok-c" },
    });
    fs.writeFileSync(
      pendingFile,
      JSON.stringify({
        "https://site-c.example.com": {
          origin: "https://site-c.example.com",
          localStorage: { token: "tok-c" },
        },
      }),
      { mode: 0o600 },
    );
    await svc.clearProfile("ls", projectDir);
    expect(fs.existsSync(pendingFile)).toBe(false);
  });

  it("notifies listeners, keeps pending record, and rejects when embedded clear/delete fails; disposes context if launch fails", async () => {
    const kernel = createKernel();
    const svc = new BrowserService({
      kernel,
      miraHome,
    });
    services.push(svc);

    let profileEvents = 0;
    kernel.events.on(BROWSER_PROFILES_UPDATED_TOPIC, () => {
      profileEvents++;
    });

    const p1 = await svc.createProfile({ name: "c1", scope: "project", projectCwd: projectDir });
    const p2 = await svc.createProfile({ name: "d1", scope: "project", projectCwd: projectDir });

    const failHost = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
      failClearPersistent: true,
    });

    profileEvents = 0;
    await expect(svc.clearProfile("c1", projectDir)).rejects.toThrow(/Failed to clear/);
    expect(profileEvents).toBeGreaterThan(0);
    expect(svc.profiles.readPendingEmbeddedClears().has(p1.id)).toBe(true);

    profileEvents = 0;
    await expect(svc.deleteProfile("d1", projectDir)).rejects.toThrow(/Failed to clear/);
    expect(profileEvents).toBeGreaterThan(0);
    expect(svc.profiles.readPendingEmbeddedClears().has(p2.id)).toBe(true);
    failHost.sock.close();

    // Disconnected clear/delete report accurate pending result
    const p3 = await svc.createProfile({ name: "q1", scope: "project", projectCwd: projectDir });
    const queued = await svc.clearProfile("q1", projectDir);
    expect(queued).toEqual({ embeddedCleared: false, pendingEmbeddedClear: true });
    expect(svc.profiles.readPendingEmbeddedClears().has(p3.id)).toBe(true);

    // If anything throws between Target.createBrowserContext and registering the process, dispose the context
    const goodHost = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    const activeConn = svc.browserHost.getActiveConnection()!;
    const origOnClose = activeConn.onClose.bind(activeConn);
    let throwOnce = true;
    activeConn.onClose = (fn) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("onClose registration failed");
      }
      return origOnClose(fn);
    };

    const p4 = await svc.createProfile({ name: "leak", scope: "project", projectCwd: projectDir });
    await expect(
      svc.openTab({ url: "about:blank", profileSpec: "leak", projectCwd: projectDir }),
    ).rejects.toThrow(/onClose registration failed/);
    expect(goodHost.createdContexts.map((c) => c.persistentKey)).toContain(p4.id);
    const leakedCtxId = goodHost.createdContexts.find((c) => c.persistentKey === p4.id)!.id;
    expect(goodHost.disposedContexts).toContain(leakedCtxId);
    expect(svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === p4.id)?.processRunning).toBe(false);
  });

  it("isolates snapshot, live fork, and create-from-profile storage by browserContextId on a shared embedded host", async () => {
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
    });
    services.push(svc);

    const alpha = await svc.createProfile({ name: "iso-alpha", scope: "project", projectCwd: projectDir });
    const beta = await svc.createProfile({ name: "iso-beta", scope: "project", projectCwd: projectDir });
    // Give alpha a bound origin whose tab is closed so DOMStorage fallback also exercises filtering
    svc.profiles.recordVisitedOrigin(alpha.id, "https://closed-alpha.example.com");

    const ctxByKey = new Map<string, string>();
    const domStorageTargets: string[] = [];
    let domStorageEnabledOn: string[] = [];
    let lastAttachBySession = new Map<string, string>();
    const storageWrites: string[] = [];
    let failStorageWrites = false;

    const host = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
      onCommand: (method, params) => {
        if (method === "Target.createBrowserContext") {
          return undefined;
        }
        if (method === "Target.getTargets") {
          const ctxAlpha = ctxByKey.get(alpha.id) ?? "missing-alpha";
          const ctxBeta = ctxByKey.get(beta.id) ?? "missing-beta";
          return {
            targetInfos: [
              // Put beta FIRST so an unscoped anyPageTargetId pick would wrongly choose beta
              {
                targetId: "tgt-beta",
                type: "page",
                url: "https://beta.example.com/",
                browserContextId: ctxBeta,
              },
              {
                targetId: "tgt-unscoped",
                type: "page",
                url: "https://unscoped.example.com/",
              },
              {
                targetId: "tgt-alpha",
                type: "page",
                url: "https://alpha.example.com/",
                browserContextId: ctxAlpha,
              },
            ],
          };
        }
        if (method === "Target.attachToTarget") {
          const tid = String(params.targetId ?? "");
          const sid = `sid-for-${tid}`;
          lastAttachBySession.set(sid, tid);
          return { sessionId: sid };
        }
        if (method === "Runtime.evaluate") {
          const lastCmd = host.commands.at(-1);
          const tid = lastCmd?.sessionId ? lastAttachBySession.get(lastCmd.sessionId) : undefined;
          const expression = String(params.expression ?? "");
          if (expression.includes("localStorage.setItem")) {
            storageWrites.push(expression);
            return { result: { value: !failStorageWrites } };
          }
          if (tid === "tgt-beta") {
            return {
              result: {
                value: {
                  origin: "https://beta.example.com",
                  localStorage: { secret: "BETA_ONLY_SECRET" },
                  sessionStorage: {},
                },
              },
            };
          }
          if (tid === "tgt-unscoped") {
            return {
              result: {
                value: {
                  origin: "https://unscoped.example.com",
                  localStorage: { leaked: "UNSCOPED_SECRET" },
                  sessionStorage: {},
                },
              },
            };
          }
          if (tid === "tgt-alpha") {
            return {
              result: {
                value: {
                  origin: "https://alpha.example.com",
                  localStorage: { token: "ALPHA_TOKEN" },
                  sessionStorage: {},
                },
              },
            };
          }
          return undefined;
        }
        if (method === "DOMStorage.enable") {
          const lastCmd = host.commands.at(-1);
          if (lastCmd?.sessionId) domStorageEnabledOn.push(lastAttachBySession.get(lastCmd.sessionId) ?? "");
          return {};
        }
        if (method === "DOMStorage.getDOMStorageItems") {
          const lastCmd = host.commands.at(-1);
          const tid = lastCmd?.sessionId ? lastAttachBySession.get(lastCmd.sessionId) : "";
          domStorageTargets.push(tid ?? "");
          if (tid === "tgt-alpha") {
            return { entries: [["k", "alpha-closed-val"]] };
          }
          return { entries: [["k", "WRONG_CONTEXT_VAL"]] };
        }
        return undefined;
      },
    });

    const alphaTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "iso-alpha",
      projectCwd: projectDir,
    });
    const betaTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "iso-beta",
      projectCwd: projectDir,
    });
    for (const c of host.createdContexts) {
      if (c.persistentKey) ctxByKey.set(c.persistentKey, c.id);
    }

    // 1. Snapshot of alpha must contain only alpha's origins and never pollute alpha's storage cache
    const snap = await svc.createSnapshot("iso-alpha", { projectCwd: projectDir });
    expect(snap.origins).toContain("https://alpha.example.com");
    expect(snap.origins).toContain("https://closed-alpha.example.com");
    expect(snap.origins).not.toContain("https://beta.example.com");
    expect(snap.origins).not.toContain("https://unscoped.example.com");
    expect(domStorageEnabledOn).toEqual(["tgt-alpha"]);
    expect(domStorageTargets).toEqual(["tgt-alpha"]);

    const alphaCachePath = path.join(miraHome, "browser", "profiles", alpha.id, "storage-cache.json");
    const alphaCache = fs.readFileSync(alphaCachePath, "utf8");
    expect(alphaCache).toContain("ALPHA_TOKEN");
    expect(alphaCache).not.toContain("BETA_ONLY_SECRET");
    expect(alphaCache).not.toContain("UNSCOPED_SECRET");

    // 2. Live fork of leased alpha (remove snapshot first so live-fork path executes)
    fs.rmSync(path.join(miraHome, "browser", "snapshots", alpha.id), { recursive: true, force: true });
    host.addedScripts.length = 0;
    const forkTab = await svc.openTab({
      url: "about:blank",
      profileSpec: { fork: "iso-alpha" },
      projectCwd: projectDir,
      sessionId: "sess-fork",
    });
    const forkScript = host.addedScripts.map((s) => s.source).join("\n");
    expect(forkScript).toContain("ALPHA_TOKEN");
    expect(forkScript).not.toContain("BETA_ONLY_SECRET");
    expect(forkScript).not.toContain("UNSCOPED_SECRET");
    await svc.closeTab(forkTab.tab.id);

    // 3. Create-from-profile copies only alpha's storage into the new profile
    const clone = await svc.createProfile({
      name: "iso-clone",
      scope: "project",
      projectCwd: projectDir,
      fromProfile: "iso-alpha",
    });
    const cloneCachePath = path.join(miraHome, "browser", "profiles", clone.id, "storage-cache.json");
    const cloneCache = fs.readFileSync(cloneCachePath, "utf8");
    expect(cloneCache).toContain("ALPHA_TOKEN");
    expect(cloneCache).not.toContain("BETA_ONLY_SECRET");
    expect(cloneCache).not.toContain("UNSCOPED_SECRET");
    const written = storageWrites.join("\n");
    expect(written).toContain("ALPHA_TOKEN");
    expect(written).not.toContain("BETA_ONLY_SECRET");
    expect(written).not.toContain("UNSCOPED_SECRET");

    // 4. A copy that cannot write localStorage reports it and leaves no profile behind
    failStorageWrites = true;
    await expect(
      svc.createProfile({
        name: "iso-broken",
        scope: "project",
        projectCwd: projectDir,
        fromProfile: "iso-alpha",
      }),
    ).rejects.toThrow(/localStorage of: https:\/\/alpha\.example\.com/);
    expect(
      svc.listProfiles({ projectCwd: projectDir }).some((p) => p.name === "iso-broken"),
    ).toBe(false);

    await svc.closeTab(alphaTab.tab.id);
    await svc.closeTab(betaTab.tab.id);
  });

  it("single-flights concurrent opens with migration, shares failures and allows retry, and keeps profiles parallel", async () => {
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () =>
        writeFakePipeChromeBinary(tmpDir, {
          name: "race-mig-chrome",
          cookies: [{ name: "sid", value: "v1", domain: "example.com", path: "/" }],
          delayCookiesMs: 80,
        }),
    });
    services.push(svc);

    const prof = await svc.createProfile({ name: "race-mig", scope: "project", projectCwd: projectDir });
    const other = await svc.createProfile({ name: "race-other", scope: "project", projectCwd: projectDir });
    const cookiesDb = path.join(miraHome, "browser", "profiles", prof.id, "user-data", "Default", "Cookies");
    fs.mkdirSync(path.dirname(cookiesDb), { recursive: true });
    fs.writeFileSync(cookiesDb, "sqlite-data", "utf8");

    const startedAt = new Map<string, number>();
    let releaseOther = false;
    const host = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
      onCommand: (method, params) => {
        if (method === "Target.createBrowserContext") {
          const key = String(params.persistentKey ?? "");
          startedAt.set(key, Date.now());
          if (key === other.id) releaseOther = true;
        }
        return undefined;
      },
    });

    const updateOwnerSpy = vi.spyOn(svc.egressProxy, "updateContextOwner");
    const releaseProxySpy = vi.spyOn(svc.egressProxy, "releaseContextProxy");

    // Two concurrent human opens of `race-mig` + one concurrent open of `race-other`
    const [r1, r2, rOther] = await Promise.allSettled([
      svc.openTab({
        url: "about:blank",
        profileSpec: "race-mig",
        projectCwd: projectDir,
        sessionId: "human-1",
        controlState: "manual",
      }),
      svc.openTab({
        url: "about:blank",
        profileSpec: "race-mig",
        projectCwd: projectDir,
        sessionId: "human-2",
        controlState: "manual",
      }),
      svc.openTab({
        url: "about:blank",
        profileSpec: "race-other",
        projectCwd: projectDir,
        sessionId: "human-other",
        controlState: "manual",
      }),
    ]);

    expect(r1.status).toBe("fulfilled");
    expect(r2.status).toBe("fulfilled");
    expect(rOther.status).toBe("fulfilled");
    // Different profile started without waiting for race-mig's migration
    expect(releaseOther).toBe(true);
    expect(startedAt.has(other.id)).toBe(true);

    const migContexts = host.createdContexts.filter((c) => c.persistentKey === prof.id);
    expect(migContexts).toHaveLength(1);
    expect(host.setCookieBatches.filter((b) => b.browserContextId === migContexts[0]!.id)).toHaveLength(1);

    // embeddedMigratedAt must not be clobbered by concurrent acquireContext writeMeta
    const metaAfter = JSON.parse(
      fs.readFileSync(path.join(miraHome, "browser", "profiles", prof.id, "meta.json"), "utf8"),
    ) as { embeddedMigratedAt?: number };
    expect(typeof metaAfter.embeddedMigratedAt).toBe("number");

    // Proxy ownership reflects the transferred human holder during start-up, then matches the active manual holder after tab registration
    const profOwnerUpdates = updateOwnerSpy.mock.calls.filter((c) => c[0] === `named:${prof.id}`);
    expect(profOwnerUpdates.some((c) => c[1] === "human-2" && c[3] === "human")).toBe(true);
    expect(["human-1", "human-2"]).toContain(profOwnerUpdates.at(-1)?.[1]);
    expect(profOwnerUpdates.at(-1)?.[3]).toBe("human");

    if (r1.status === "fulfilled") await svc.closeTab(r1.value.tab.id);
    if (r2.status === "fulfilled") await svc.closeTab(r2.value.tab.id);
    if (rOther.status === "fulfilled") await svc.closeTab(rOther.value.tab.id);

    // Failed start shares rejection to all concurrent callers, cleans up proxy/lease, and retry succeeds
    const failProf = await svc.createProfile({ name: "race-fail", scope: "project", projectCwd: projectDir });
    const activeConn = svc.browserHost.getActiveConnection()!;
    const origSend = activeConn.send.bind(activeConn);
    let failFirst = true;
    activeConn.send = async <T = Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
      opts?: { sessionId?: string; timeoutMs?: number },
    ): Promise<T> => {
      if (method === "Target.createBrowserContext" && params?.persistentKey === failProf.id && failFirst) {
        await sleep(30);
        failFirst = false;
        throw new Error("transient host boom");
      }
      return origSend<T>(method, params, opts);
    };

    releaseProxySpy.mockClear();
    const [f1, f2] = await Promise.allSettled([
      svc.openTab({
        url: "about:blank",
        profileSpec: "race-fail",
        projectCwd: projectDir,
        controlState: "manual",
      }),
      svc.openTab({
        url: "about:blank",
        profileSpec: "race-fail",
        projectCwd: projectDir,
        controlState: "manual",
      }),
    ]);
    expect(f1.status).toBe("rejected");
    expect(f2.status).toBe("rejected");
    expect(String((f1 as PromiseRejectedResult).reason)).toContain("transient host boom");
    expect(String((f2 as PromiseRejectedResult).reason)).toContain("transient host boom");
    expect(releaseProxySpy).toHaveBeenCalledWith(`named:${failProf.id}`);
    expect(svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === failProf.id)?.lease).toBeUndefined();

    // Retry immediately after failure succeeds cleanly
    const retry = await svc.openTab({
      url: "about:blank",
      profileSpec: "race-fail",
      projectCwd: projectDir,
      controlState: "manual",
    });
    expect(retry.tab.host).toBe("embedded");
    await svc.closeTab(retry.tab.id);
  });

  it("single-flights reattach and fallback, and cleans up context/proxy/lease when cancelled during start-up", async () => {
    const fakeChrome = writeFakePipeChromeBinary(tmpDir, { name: "fb-race-chrome" });
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => fakeChrome,
    });
    services.push(svc);

    const prof = await svc.createProfile({ name: "rf", scope: "project", projectCwd: projectDir });
    const host = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    const updateOwnerSpy = vi.spyOn(svc.egressProxy, "updateContextOwner");
    const releaseProxySpy = vi.spyOn(svc.egressProxy, "releaseContextProxy");

    // 1. Concurrent reattach calls create only 1 context
    const [a1, a2] = await Promise.all([
      svc.profiles.reattachEmbeddedProfile(prof.id, "s1", projectDir, "human"),
      svc.profiles.reattachEmbeddedProfile(prof.id, "s2", projectDir, "human"),
    ]);
    expect(a1).toBe(a2);
    expect(host.createdContexts.filter((c) => c.persistentKey === prof.id)).toHaveLength(1);
    expect(updateOwnerSpy.mock.calls.filter((c) => c[0] === `named:${prof.id}`).at(-1)?.[1]).toBe("s2");

    // 2. Concurrent fallback calls return the exact same external process
    const [e1, e2] = await Promise.all([
      svc.profiles.fallbackProfileToExternal(prof.id, "s3", projectDir, "agent"),
      svc.profiles.fallbackProfileToExternal(prof.id, "s4", projectDir, "agent"),
    ]);
    expect(e1).toBe(e2);
    expect(e1.embedded).toBe(false);
    expect(updateOwnerSpy.mock.calls.filter((c) => c[0] === `named:${prof.id}`).at(-1)?.[1]).toBe("s4");
    await svc.profiles.releaseDisconnectedProfile(prof.id);
    await e1.connection.close().catch(() => {});

    // 3. Releasing during an in-flight start disposes the created context and leaks no proxy/lease
    const cancelProf = await svc.createProfile({ name: "cancel-me", scope: "project", projectCwd: projectDir });
    const activeConn = svc.browserHost.getActiveConnection()!;
    const origSend = activeConn.send.bind(activeConn);
    let resolveCreate!: () => void;
    let createStarted!: () => void;
    const createStartedPromise = new Promise<void>((r) => {
      createStarted = r;
    });
    const createGate = new Promise<void>((r) => {
      resolveCreate = r;
    });
    activeConn.send = async <T = Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
      opts?: { sessionId?: string; timeoutMs?: number },
    ): Promise<T> => {
      if (method === "Target.createBrowserContext" && params?.persistentKey === cancelProf.id) {
        createStarted();
        await createGate;
      }
      return origSend<T>(method, params, opts);
    };

    releaseProxySpy.mockClear();
    const openPromise = svc.openTab({
      url: "about:blank",
      profileSpec: "cancel-me",
      projectCwd: projectDir,
      controlState: "manual",
    });
    await createStartedPromise;
    const releasePromise = svc.profiles.releaseDisconnectedProfile(cancelProf.id);
    resolveCreate();

    await expect(openPromise).rejects.toThrow();
    await releasePromise;

    const cancelledCtx = host.createdContexts.find((c) => c.persistentKey === cancelProf.id);
    expect(cancelledCtx).toBeDefined();
    expect(host.disposedContexts).toContain(cancelledCtx!.id);
    expect(releaseProxySpy).toHaveBeenCalledWith(`named:${cancelProf.id}`);
    expect(svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === cancelProf.id)?.lease).toBeUndefined();
    expect(svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === cancelProf.id)?.processRunning).toBe(false);

    // 4. Changing hostPreference to external during start-up disposes the newly created embedded context
    const prefProf = await svc.createProfile({ name: "pref-flip", scope: "project", projectCwd: projectDir });
    activeConn.send = async <T = Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
      opts?: { sessionId?: string; timeoutMs?: number },
    ): Promise<T> => {
      const res = await origSend<T>(method, params, opts);
      if (method === "Target.createBrowserContext" && params?.persistentKey === prefProf.id) {
        const metaPath = path.join(miraHome, "browser", "profiles", prefProf.id, "meta.json");
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
        meta.hostPreference = "external";
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
      }
      return res;
    };

    releaseProxySpy.mockClear();
    await expect(
      svc.openTab({
        url: "about:blank",
        profileSpec: "pref-flip",
        projectCwd: projectDir,
        controlState: "manual",
      }),
    ).rejects.toThrow(/host preference changed/i);
    const prefCtx = host.createdContexts.find((c) => c.persistentKey === prefProf.id);
    expect(prefCtx).toBeDefined();
    expect(host.disposedContexts).toContain(prefCtx!.id);
    expect(releaseProxySpy).toHaveBeenCalledWith(`named:${prefProf.id}`);
    expect(svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === prefProf.id)?.lease).toBeUndefined();
    expect(svc.listProfiles({ projectCwd: projectDir }).find((p) => p.id === prefProf.id)?.processRunning).toBe(false);
  });

  it("refuses new origins for idle embedded tabs across reconnect, fallback, and popup navigation while keeping manual tabs working", async () => {
    const fakeChrome = writeFakePipeChromeBinary(tmpDir);
    const kernel = createKernel();
    const cards: Array<{ sessionId: string; origins: readonly string[] }> = [];
    const blocked: string[] = [];
    kernel.events.on("browser.event", (raw) => {
      const ev = raw as { readonly kind: string; readonly category: string };
      if (ev.kind === "blocked") blocked.push(ev.category);
    });

    const svc = new BrowserService({
      kernel,
      miraHome,
      getBinary: () => fakeChrome,
      hostReconnectGraceMs: 40,
      dnsResolver: async () => ["198.18.0.10"],
      sessions: () =>
        ({
          getSession: (id: string) => ({ id, permissionMode: "default" }),
          requestInteractiveApproval: (
            sessionId: string,
            req: { detail: { origin: string; origins?: string[] } },
          ) => {
            cards.push({ sessionId, origins: req.detail.origins ?? [req.detail.origin] });
            return Promise.resolve({ kind: "deny" });
          },
        }) as never,
    });
    services.push(svc);

    type ProxyInternals = {
      bindings: Map<string, { state: { holderKind?: "agent" | "human" } }>;
      adjudicate: (...args: unknown[]) => Promise<{ allow: boolean; reason?: string }>;
    };
    const proxy = svc.egressProxy as unknown as ProxyInternals;
    const adjudicate = (contextId: string, url: string) => {
      svc.egressProxy.activateContextNavigation(contextId);
      const parsed = new URL(url);
      const scheme = parsed.protocol.slice(0, -1);
      return proxy.adjudicate(
        proxy.bindings.get(contextId),
        "GET",
        scheme,
        parsed.hostname,
        Number(parsed.port) || (scheme === "https" ? 443 : 80),
        url,
      );
    };

    const host1 = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    const prof = await svc.createProfile({
      name: "idle-guard",
      scope: "project",
      projectCwd: projectDir,
    });
    const ctxId = `named:${prof.id}`;
    const opened = await svc.openTab({
      url: "about:blank",
      profileSpec: "idle-guard",
      projectCwd: projectDir,
      sessionId: "root",
      controlState: "agent",
    });
    expect(opened.tab.host).toBe("embedded");

    const getTab = (tabId: string) => svc.listTabs().find((t) => t.id === tabId);

    // 1. Run ends -> idle embedded tab refuses new origins with no approval card or user_declined.
    kernel.events.emit("session.activity.changed", {
      sessionId: "root",
      activity: { state: "idle" },
    });
    expect(getTab(opened.tab.id)?.controlState).toBe("idle");
    expect((await adjudicate(ctxId, "https://late-embedded.test/")).allow).toBe(false);
    expect(cards).toHaveLength(0);
    expect(blocked).toEqual(["rule_deny"]);

    // 2. Host disconnect + reconnect preserves fail-closed agent holderKind during and after reattach.
    const reattachSpy = vi.spyOn(svc.profiles, "reattachEmbeddedProfile");
    host1.sock.close();
    const host2 = await attachFakeHost(svc, {
      capabilities: { nativeView: true, persistentContexts: true },
    });
    await vi.waitFor(() => {
      expect(reattachSpy).toHaveBeenCalledTimes(1);
      const tab = getTab(opened.tab.id);
      expect(tab?.host).toBe("embedded");
      expect(tab?.controlState).toBe("idle");
      expect(host2.commands.some((c) => c.method === "Target.attachToTarget")).toBe(true);
    });
    expect(reattachSpy).toHaveBeenCalledWith(prof.id, "root", projectDir, "agent");
    expect(proxy.bindings.get(ctxId)?.state.holderKind).toBe("agent");
    blocked.length = 0;
    expect((await adjudicate(ctxId, "https://after-reconnect.test/")).allow).toBe(false);
    expect(cards).toHaveLength(0);
    expect(blocked).toEqual(["rule_deny"]);

    // 3. Same-tab popup navigation on an idle embedded tab still refuses new origins without asking.
    const navBefore = host2.commands.filter((c) => c.method === "Page.navigate").length;
    const managed = (svc as unknown as { tabs: Map<string, unknown> }).tabs.get(opened.tab.id);
    await (
      svc as unknown as { navigatePopupInPlace: (tab: unknown, url: string) => Promise<void> }
    ).navigatePopupInPlace(managed, "https://popup-idle.test/");
    expect(host2.commands.filter((c) => c.method === "Page.navigate").length).toBeGreaterThan(
      navBefore,
    );
    blocked.length = 0;
    expect((await adjudicate(ctxId, "https://popup-idle.test/")).allow).toBe(false);
    expect(cards).toHaveLength(0);
    expect(blocked).toEqual(["rule_deny"]);

    // 4. Host disconnect + fallback to external preserves fail-closed agent holderKind.
    const fallbackSpy = vi.spyOn(svc.profiles, "fallbackProfileToExternal");
    host2.sock.close();
    await vi.waitFor(
      () => {
        expect(fallbackSpy).toHaveBeenCalledTimes(1);
        const tab = getTab(opened.tab.id);
        expect(tab?.host).toBe("external");
        expect(tab?.controlState).toBe("idle");
      },
      { timeout: 5_000 },
    );
    expect(fallbackSpy).toHaveBeenCalledWith(prof.id, "root", projectDir, "agent");
    expect(proxy.bindings.get(ctxId)?.state.holderKind).toBe("agent");
    blocked.length = 0;
    expect((await adjudicate(ctxId, "https://after-fallback.test/")).allow).toBe(false);
    expect(cards).toHaveLength(0);
    expect(blocked).toEqual(["rule_deny"]);

    // 5. Taking manual control keeps working as intended: public origins allowed without approval.
    svc.takeoverTab(opened.tab.id);
    expect(getTab(opened.tab.id)?.controlState).toBe("manual");
    expect(proxy.bindings.get(ctxId)?.state.holderKind).toBe("human");
    expect((await adjudicate(ctxId, "https://manual-allowed.test/")).allow).toBe(true);
    expect(cards).toHaveLength(0);
  });
});
