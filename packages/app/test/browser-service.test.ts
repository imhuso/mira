import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createKernel } from "@mira/kernel";
import type { AttentionItem } from "@mira/ui-api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_ROLE_SPECS,
  BrowserService,
  computeScreencastParams,
  createCoreBrowserToolProvider,
  createCoreWebFetchToolProvider,
  ensureWebRtcPreferencesLocked,
  LayeredConfigService,
  MiraConfigStore,
  resolvePreferredBrowserBinary,
  RoleRegistry,
  sanitizeCssCursor,
  WEB_FETCH_TOOL_DEFINITION,
} from "../src/index.ts";

describe("BrowserService, Multi-Profile, EgressProxy & ActionEngine", () => {
  let tmpDir: string;
  let miraHome: string;
  let projectDir: string;
  const servers: http.Server[] = [];
  const services: BrowserService[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-browser-svc-"));
    miraHome = path.join(tmpDir, "mira-home");
    projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(miraHome, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
  });

  afterEach(async () => {
    while (services.length > 0) {
      const svc = services.pop()!;
      await svc.dispose().catch(() => {});
    }
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((r) => srv.close(() => r()));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function startLocalHttpServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<number> {
    const srv = http.createServer(handler);
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    return (srv.address() as AddressInfo).port;
  }

  it("exposes built-in `browser` role (`@fast`, `low`, tools=[browser, ask, yield]) and separates `web_fetch` without `cdp_targets`", async () => {
    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const kernel = createKernel();
    const registry = new RoleRegistry(kernel, { configStore, homeDir: tmpDir });
    const roles = await registry.discoverRoles(projectDir);

    const browserRole = roles.find((r) => r.name === "browser");
    const browserBuiltinSpec = BUILTIN_ROLE_SPECS.find((r) => r.name === "browser");
    expect(browserRole).toBeDefined();
    expect(browserRole?.source).toBe("builtin");
    expect(browserBuiltinSpec?.modelSpec).toBe("@fast");
    expect(browserRole?.thinkingLevel).toBe("medium");
    expect(browserRole?.tools).toEqual(["browser", "ask", "yield"]);
    expect(browserRole?.tools).not.toContain("read");
    expect(browserRole?.tools).not.toContain("bash");

    // Verify `web_fetch` schema does not include removed `cdp_targets`
    const actionProp = (
      WEB_FETCH_TOOL_DEFINITION.inputSchema.properties as Record<
        string,
        { enum?: readonly string[] }
      >
    ).action;
    expect(actionProp?.enum).toEqual(["open", "links", "back", "history"]);
    expect(actionProp?.enum).not.toContain("cdp_targets");

    // Verify `web_fetch` fetches static HTML cleanly without starting Chrome
    const port = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<html><head><title>Static Docs</title></head><body><h1>Docs Heading</h1><a href="/guide">Guide Link</a></body></html>`,
      );
    });

    const webFetchProvider = createCoreWebFetchToolProvider({ configStore });
    const res = await webFetchProvider.execute(
      { id: "wf-call-1", name: "web_fetch", arguments: { action: "open", url: `http://127.0.0.1:${port}/` } },
      { cwd: projectDir, metadata: { sessionId: "wf-1" } },
    );
    expect(res.isError).toBeFalsy();
    const txt = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(txt).toContain("Static Docs");
    expect(txt).toContain("Docs Heading");

    const linksRes = await webFetchProvider.execute(
      { id: "wf-call-2", name: "web_fetch", arguments: { action: "links" } },
      { cwd: projectDir, metadata: { sessionId: "wf-1" } },
    );
    const linksTxt = linksRes.content[0]?.type === "text" ? linksRes.content[0].text : "";
    expect(linksTxt).toContain("Guide Link");
  });

  it("writes WebRTC non-proxied UDP lockdown preferences and blocks DNS rebinding, reserved ports, and localhost port cross-access in EgressProxy", async () => {
    const profileDir = path.join(miraHome, "webrtc-check");
    ensureWebRtcPreferencesLocked(profileDir);
    const prefsRaw = JSON.parse(
      fs.readFileSync(path.join(profileDir, "Default", "Preferences"), "utf8"),
    ) as {
      webrtc?: {
        ip_handling_policy?: string;
        multiple_routes_enabled?: boolean;
        nonproxied_udp_enabled?: boolean;
      };
    };
    expect(prefsRaw.webrtc).toEqual({
      ip_handling_policy: "disable_non_proxied_udp",
      multiple_routes_enabled: false,
      nonproxied_udp_enabled: false,
    });

    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;

    const allowedPort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><body><h1>Allowed Port A</h1></body></html>");
    });
    const otherLocalPort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><body><h1>Denied Port B</h1></body></html>");
    });
    const secretCorePort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("TOP_SECRET_CORE_RPC");
    });
    const publicSitePort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(`<!doctype html><html><body>
        <h1>Public Landing</h1>
        <button id="probe-btn" onclick="
          fetch('http://127.0.0.1:${allowedPort}/')
            .then(r => r.text())
            .then(t => document.getElementById('out').textContent = 'LEAK:' + t)
            .catch(e => document.getElementById('out').textContent = 'BLOCKED');
        ">Probe Local</button>
        <div id="out">IDLE</div>
      </body></html>`);
    });

    const configService = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      miraHomeDir: miraHome,
      homeDir: tmpDir,
    });
    const kernel = createKernel();

    // Custom DNS resolver:
    // - `public.example` -> 93.184.216.34 initially, or mapped for test:
    // - `rebind.evil.test` resolves to `127.0.0.1` (classic DNS rebinding attack!)
    const svc = new BrowserService({
      kernel,
      miraHome,
      configService,
      getBinary: () => chromeBin,
      getForbiddenLocalPorts: () => new Set([secretCorePort]),
      dnsResolver: async (hostname) => {
        if (hostname === "rebind.evil.test") {
          return ["127.0.0.1"];
        }
        if (hostname === "127.0.0.1" || hostname === "localhost") {
          return ["127.0.0.1"];
        }
        return ["127.0.0.1"];
      },
    });
    services.push(svc);

    // Allow ONLY `127.0.0.1:${allowedPort}`, deny `127.0.0.1:${otherLocalPort}`, and try (futilely) to allow `secretCorePort`
    svc.setGlobalRules([
      { pattern: `127.0.0.1:${allowedPort}`, policy: "allow" },
      { pattern: `127.0.0.1:${secretCorePort}`, policy: "allow" },
      { pattern: `127.0.0.1:${otherLocalPort}`, policy: "deny" },
      { pattern: `public.site.test:${publicSitePort}`, policy: "allow" },
    ]);

    // 1. Allowed port works
    const okOpen = await svc.openTab({
      url: `http://127.0.0.1:${allowedPort}/`,
      sessionId: "sec-agent-1",
    });
    expect(okOpen.snapshot.text).toContain("Allowed Port A");

    // 2. Port isolation: `otherLocalPort` is blocked even though `allowedPort` is allowed
    const blockedPortOpen = await svc.openTab({
      url: `http://127.0.0.1:${otherLocalPort}/`,
      tabId: okOpen.tab.id,
      sessionId: "sec-agent-1",
    });
    expect(blockedPortOpen.snapshot.text).not.toContain("Denied Port B");

    // 3. Hard-deny: reserved Core port is ALWAYS blocked even with an explicit `allow` rule!
    const coreOpen = await svc.openTab({
      url: `http://127.0.0.1:${secretCorePort}/`,
      tabId: okOpen.tab.id,
      sessionId: "sec-agent-1",
    });
    expect(coreOpen.snapshot.text).not.toContain("TOP_SECRET_CORE_RPC");

    // 4. DNS Rebinding: external hostname `rebind.evil.test` resolving to `127.0.0.1` is blocked!
    const rebindOpen = await svc.openTab({
      url: `http://rebind.evil.test:${allowedPort}/`,
      tabId: okOpen.tab.id,
      sessionId: "sec-agent-1",
    });
    expect(rebindOpen.snapshot.text).not.toContain("Allowed Port A");

    // Verify `hostFacts` recorded blockedRequests & auto-captures `finalState.screenshotSha256`!
    const facts = await svc.finalizeAgentHostFacts("sec-agent-1");
    expect(facts).toBeDefined();
    expect(facts!.contextKind).toBe("ephemeral");
    expect((facts!.blockedRequests.rule_deny ?? 0) >= 1).toBe(true);
    expect((facts!.blockedRequests.hard_deny_port ?? 0) >= 1).toBe(true);
    expect((facts!.blockedRequests.public_to_private ?? 0) >= 1).toBe(true);
    expect(facts!.finalState?.screenshotSha256).toMatch(/^[0-9a-f]{64}$/);
  }, 45_000);

  it("isolates named profiles, enforces single-writer lease (`fail` & `wait`), supports `0600` storageState snapshots/restore, parallel `--fork`, and `.mira/browser.yml` declarations", async () => {
    // Write `.mira/browser.yml` in projectDir
    fs.mkdirSync(path.join(projectDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, ".mira", "browser.yml"),
      [
        "defaultProfile: admin",
        "profiles:",
        "  admin:",
        "    description: Admin test account",
        "  reviewer:",
        "    description: Declared-only project profile",
      ].join("\n"),
      "utf8",
    );

    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;

    let requestCount = 0;
    const appPort = await startLocalHttpServer((req, res) => {
      requestCount++;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const roleParam = url.searchParams.get("setRole");
      if (roleParam) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": `session_role=${encodeURIComponent(roleParam)}; Path=/; Max-Age=3600`,
        });
        res.end(`<html><body><script>localStorage.setItem("ls_role", ${JSON.stringify(roleParam)});</script><h1>Set ${roleParam}</h1></body></html>`);
        return;
      }
      const cookieHeader = req.headers.cookie ?? "none";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<html><body><h1>WhoAmI</h1><div id="cookie">${cookieHeader}</div><div id="ls"></div><script>document.getElementById("ls").textContent = "LS:" + (localStorage.getItem("ls_role") || "empty");</script></body></html>`,
      );
    });

    const configService = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      miraHomeDir: miraHome,
      homeDir: tmpDir,
    });
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      configService,
      getBinary: () => chromeBin,
    });
    services.push(svc);
    svc.setGlobalRules([{ pattern: `127.0.0.1:${appPort}`, policy: "allow" }]);

    // 1. Project-declared uninitialized profile shows up in `listProfiles`
    const initialProfiles = svc.profiles.listProfiles({ projectCwd: projectDir });
    expect(
      initialProfiles.some((p) => p.name === "reviewer" && p.declaredOnly),
    ).toBe(true);

    // 2. Create `admin` and `buyer` profiles and seed distinct cookies + localStorage
    svc.profiles.createProfile({ name: "admin", scope: "project", projectCwd: projectDir });
    svc.profiles.createProfile({ name: "buyer", scope: "project", projectCwd: projectDir });

    const adminTab = await svc.openTab({
      url: `http://127.0.0.1:${appPort}/?setRole=ADMIN_USER`,
      profileSpec: "admin",
      projectCwd: projectDir,
      sessionId: "writer-admin",
    });

    // 3. Single-writer lease conflict: second session requesting `admin` with `onConflict: "fail"` fails clearly!
    await expect(
      svc.openTab({
        url: `http://127.0.0.1:${appPort}/`,
        profileSpec: "admin",
        onConflict: "fail",
        projectCwd: projectDir,
        sessionId: "writer-conflict",
      }),
    ).rejects.toThrow(/currently leased by session "writer-admin"/i);

    // 4. `onConflict: "wait"` queues until `adminTab` closes and releases the lease!
    const queuedPromise = svc.openTab({
      url: `http://127.0.0.1:${appPort}/`,
      profileSpec: "admin",
      onConflict: "wait",
      projectCwd: projectDir,
      sessionId: "writer-queued",
    });
    await new Promise((r) => setTimeout(r, 80));
    await svc.closeTab(adminTab.tab.id);
    const queuedTab = await queuedPromise;
    expect(queuedTab.snapshot.text).toContain("session_role=ADMIN_USER");

    // 5. Snapshot `admin` storageState -> verify 0600 file permissions -> clear -> restore!
    const snapView = await svc.profiles.createSnapshot("admin", {
      snapshotName: "logged-in",
      projectCwd: projectDir,
    });
    expect(snapView.cookieCount).toBeGreaterThanOrEqual(1);
    const snapDir = path.join(miraHome, "browser", "snapshots", snapView.profileId);
    const snapFiles = fs.readdirSync(snapDir).filter((f) => f.endsWith(".json"));
    expect(snapFiles.length).toBe(1);
    if (process.platform !== "win32") {
      const mode = fs.statSync(path.join(snapDir, snapFiles[0]!)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    await svc.closeTab(queuedTab.tab.id);
    await svc.profiles.clearProfile("admin", projectDir);
    const otherTab = await svc.openTab({
      url: `http://127.0.0.1:${appPort}/?setRole=OTHER_USER`,
      profileSpec: "admin",
      projectCwd: projectDir,
    });
    await svc.closeTab(otherTab.tab.id);
    const requestsBeforeRestore = requestCount;
    await svc.profiles.restoreSnapshot("admin", "logged-in", {
      projectCwd: projectDir,
    });
    expect(requestCount).toBe(requestsBeforeRestore);
    const restoredTab = await svc.openTab({
      url: `http://127.0.0.1:${appPort}/`,
      profileSpec: "admin",
      projectCwd: projectDir,
    });
    expect(restoredTab.snapshot.text).toContain("session_role=ADMIN_USER");
    expect(restoredTab.snapshot.text).toContain("LS:ADMIN_USER");
    await svc.closeTab(restoredTab.tab.id);

    // Seed `buyer` profile as well
    const buyerSeed = await svc.openTab({
      url: `http://127.0.0.1:${appPort}/?setRole=BUYER_USER`,
      profileSpec: "buyer",
      projectCwd: projectDir,
      sessionId: "writer-buyer",
    });
    await svc.closeTab(buyerSeed.tab.id);

    // 6. Two parallel subagents fork `admin` and `buyer` concurrently without colliding or mutating!
    const [forkAdmin, forkBuyer] = await Promise.all([
      svc.openTab({
        url: `http://127.0.0.1:${appPort}/`,
        profileSpec: { fork: "admin" },
        projectCwd: projectDir,
        sessionId: "subagent-a",
      }),
      svc.openTab({
        url: `http://127.0.0.1:${appPort}/`,
        profileSpec: { fork: "buyer" },
        projectCwd: projectDir,
        sessionId: "subagent-b",
      }),
    ]);

    expect(forkAdmin.tab.contextKind).toBe("fork");
    expect(forkBuyer.tab.contextKind).toBe("fork");
    expect(forkAdmin.snapshot.text).toContain("session_role=ADMIN_USER");
    expect(forkAdmin.snapshot.text).toContain("LS:ADMIN_USER");
    expect(forkBuyer.snapshot.text).toContain("session_role=BUYER_USER");
    expect(forkBuyer.snapshot.text).toContain("LS:BUYER_USER");
  }, 60_000);

  it("handles JS dialogs without hanging, detects modal occlusion, scrolls virtual lists, clicks cross-origin iframes, scrubs diagnostics, and auto-pauses on password fields for human takeover", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;

    // Cross-origin iframe server (different port = distinct origin!)
    const iframePort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="margin:0;padding:8px">
        <button id="iframe-btn" onclick="this.textContent='IFRAME_CLICKED'">Iframe Pay Action</button>
      </body></html>`);
    });

    const mainPort = await startLocalHttpServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/api/fail") {
        res.writeHead(500, {
          "Content-Type": "application/json",
          "Set-Cookie": "secret_cookie=should_be_scrubbed",
        });
        res.end(JSON.stringify({ error: "boom" }));
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html>
      <head><title>Complex UI Workbench</title></head>
      <body style="margin:0;padding:16px;font-family:sans-serif">
        <button id="alert-btn" onclick="alert('Hello from alert!'); document.getElementById('dialog-out').textContent='AFTER_ALERT';">Trigger Alert</button>
        <div id="dialog-out">BEFORE_ALERT</div>

        <button id="vanish-btn" onclick="this.remove()">Vanish Self</button>

        <div style="position:relative;width:220px;height:60px;margin-top:12px">
          <button id="covered-btn" style="width:180px;height:40px" onclick="document.getElementById('cov-out').textContent='CLICKED_UNDER'">Covered Action</button>
          <div id="cookie-modal-blocker" style="position:absolute;inset:0;background:rgba(0,0,0,0.6);color:#fff;display:flex;align-items:center;justify-content:center">
            Cookie Overlay
            <button id="dismiss-overlay" style="margin-left:8px" onclick="document.getElementById('cookie-modal-blocker').remove()">Accept</button>
          </div>
        </div>
        <div id="cov-out">NOT_CLICKED</div>

        <div id="vlist" style="height:90px;overflow-y:auto;border:1px solid #ccc;margin-top:12px" onscroll="
          if (this.scrollTop > 180 && !document.getElementById('lazy-target')) {
            const b = document.createElement('button');
            b.id = 'lazy-target';
            b.textContent = 'Target Row 99';
            this.appendChild(b);
          }
        ">
          <div style="height:450px">Scroll Down For More</div>
        </div>

        <iframe src="http://127.0.0.1:${iframePort}/" style="width:260px;height:70px;border:1px solid #999;margin-top:12px"></iframe>

        <form style="margin-top:12px" onsubmit="event.preventDefault()">
          <input id="user-email" type="email" aria-label="Email" value="" />
          <input id="user-pass" type="password" aria-label="Password" value="preexisting_secret" />
        </form>

        <script>
          fetch('/api/fail?token=SUPER_SECRET_TOKEN&ok=1', {
            headers: { 'Authorization': 'Bearer SECRET_JWT_123' }
          }).catch(() => {});
        </script>
      </body></html>`);
    });

    const attentionItems: Array<readonly AttentionItem[]> = [];
    let registeredProvider: (() => readonly AttentionItem[]) | undefined;
    const configService = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      miraHomeDir: miraHome,
      homeDir: tmpDir,
    });
    const kernel = createKernel();
    const svc = new BrowserService({
      kernel,
      miraHome,
      configService,
      getBinary: () => chromeBin,
      attention: () => ({
        registerProvider(p) {
          registeredProvider = p;
          return () => {
            registeredProvider = undefined;
          };
        },
        notifyChanged() {
          if (registeredProvider) {
            attentionItems.push(registeredProvider());
          }
        },
      }),
    });
    services.push(svc);
    kernel.services.register("browser", svc);
    svc.setGlobalRules([
      { pattern: `127.0.0.1:${mainPort}`, policy: "allow" },
      { pattern: `127.0.0.1:${iframePort}`, policy: "allow" },
    ]);

    const toolProvider = createCoreBrowserToolProvider(kernel, {
      configStore: new MiraConfigStore(path.join(miraHome, "config.yml")),
    });
    const ctx = { cwd: projectDir, metadata: { sessionId: "agent-ui-test" } };

    // 1. Open page -> verify password value is redacted in snapshot (`••••••`) and cross-origin iframe button is indexed!
    const opened = await svc.openTab({
      url: `http://127.0.0.1:${mainPort}/`,
      sessionId: "agent-ui-test",
    });
    const tabId = opened.tab.id;
    const passEl = opened.snapshot.elements.find((e) => e.isPassword);
    expect(passEl).toBeDefined();
    expect(passEl?.value).toBe("[REDACTED]");
    expect(JSON.stringify(opened.snapshot)).not.toContain("preexisting_secret");

    const iframeEl = opened.snapshot.elements.find((e) =>
      e.name.includes("Iframe Pay Action"),
    );
    expect(iframeEl).toBeDefined();

    // 2. Click `Trigger Alert` -> must NOT hang and must record dialog!
    const alertEl = opened.snapshot.elements.find((e) => e.name === "Trigger Alert")!;
    const afterAlert = await svc.performAction({
      tabId,
      action: "click",
      target: `@${alertEl.ref}`,
      sessionId: "agent-ui-test",
    });
    expect(afterAlert.snapshot?.text).toContain("AFTER_ALERT");

    // 3. Click `Covered Action` while `#cookie-modal-blocker` covers it -> returns occlusion error naming `#cookie-modal-blocker`!
    const coveredEl = afterAlert.snapshot!.elements.find(
      (e) => e.name === "Covered Action",
    )!;
    await expect(
      svc.performAction({
        tabId,
        action: "click",
        target: `@${coveredEl.ref}`,
        sessionId: "agent-ui-test",
      }),
    ).rejects.toThrow(/occluded.*cookie-modal-blocker/i);

    // Dismiss overlay, then click `Covered Action` succeeds!
    const dismissOverlayEl = afterAlert.snapshot!.elements.find(
      (e) => e.name === "Accept",
    )!;
    const afterDismiss = await svc.performAction({
      tabId,
      action: "click",
      target: `@${dismissOverlayEl.ref}`,
      sessionId: "agent-ui-test",
    });
    const coveredAfter = afterDismiss.snapshot!.elements.find(
      (e) => e.name === "Covered Action",
    )!;
    const clickedUnder = await svc.performAction({
      tabId,
      action: "click",
      target: `@${coveredAfter.ref}`,
      sessionId: "agent-ui-test",
    });
    expect(clickedUnder.snapshot?.text).toContain("CLICKED_UNDER");

    // 4. Stale `@eN` ref detection: click `Vanish Self` (removes node), then try clicking that old `@eN` ref again -> explicit stale ref error!
    const vanishEl = clickedUnder.snapshot!.elements.find(
      (e) => e.name === "Vanish Self",
    )!;
    await svc.performAction({
      tabId,
      action: "click",
      target: `@${vanishEl.ref}`,
      sessionId: "agent-ui-test",
    });
    await expect(
      svc.performAction({
        tabId,
        action: "click",
        target: `@${vanishEl.ref}`,
        sessionId: "agent-ui-test",
      }),
    ).rejects.toThrow(/stale|snapshot/i);

    // 5. `scroll_until` scrolls `#vlist` until `Target Row 99` is rendered!
    const scrolled = await svc.performAction({
      tabId,
      action: "scroll_until",
      selector: "#vlist",
      text: "Target Row 99",
      deltaY: 160,
      maxSteps: 6,
      sessionId: "agent-ui-test",
    });
    expect(
      scrolled.snapshot?.elements.some((e) => e.name === "Target Row 99"),
    ).toBe(true);

    // 6. Cross-origin iframe click translates iframe offset coordinates accurately!
    const iframeBtnNow = scrolled.snapshot!.elements.find((e) =>
      e.name.includes("Iframe Pay Action"),
    )!;
    const afterIframeClick = await svc.performAction({
      tabId,
      action: "click",
      target: `@${iframeBtnNow.ref}`,
      sessionId: "agent-ui-test",
    });
    expect(
      afterIframeClick.snapshot?.elements.some((e) =>
        e.name.includes("IFRAME_CLICKED"),
      ),
    ).toBe(true);

    // 7. Diagnostics scrubbing: sensitive query params (`token=SUPER_SECRET_TOKEN`) and headers are scrubbed!
    const diag = svc.getDiagnostics(tabId);
    expect(diag.dialogs.some((d) => d.message === "Hello from alert!")).toBe(true);
    const serializedDiag = JSON.stringify(diag);
    expect(serializedDiag).not.toContain("SUPER_SECRET_TOKEN");
    expect(serializedDiag).not.toContain("SECRET_JWT_123");
    expect(serializedDiag).not.toContain("should_be_scrubbed");
    expect(diag.failedRequests.some((r) => r.url.includes("[REDACTED]"))).toBe(true);

    // 8. Password fill triggers automatic `paused_auth` handoff + AttentionService item, accepts human takeover input, and resumes on `resumeTab`!
    const passTarget = afterIframeClick.snapshot!.elements.find((e) => e.isPassword)!;
    const fillToolPromise = toolProvider.execute(
      {
        id: "br-call-fill-pass",
        name: "browser",
        arguments: {
          action: "fill",
          tabId,
          target: `@${passTarget.ref}`,
          value: "agent_should_not_type_password",
        },
      },
      ctx,
    );

    // Wait briefly for `paused_auth` state transition
    await new Promise((r) => setTimeout(r, 120));
    const pausedTab = svc.listTabs().find((t) => t.id === tabId);
    expect(pausedTab?.controlState).toBe("paused_auth");
    expect(registeredProvider?.().length).toBe(1);
    expect(registeredProvider?.()[0]?.actions.some((a) => a.command === "browser.resume")).toBe(
      true,
    );

    // Human takeover input (`imeSetComposition` + `insertText` + `selectAll`) works while in `paused_auth`
    await svc.dispatchInput(tabId, {
      kind: "imeComposition",
      text: "你好",
      selectionStart: 2,
      selectionEnd: 2,
    });
    await svc.dispatchInput(tabId, { kind: "insertText", text: "HumanTypedSecret!" });

    // Resume hands control back to the waiting tool call!
    svc.resumeTab(tabId);
    const resumedRes = await fillToolPromise;
    expect(resumedRes.isError).toBeFalsy();
    const resumedTxt =
      resumedRes.content[0]?.type === "text" ? resumedRes.content[0].text : "";
    expect(resumedTxt).toContain("Human intervention completed");
  }, 60_000);

  it("supports live co-browsing input in agent state, human activity yield + takeover abort, HiDPI screencast sizing, auto/preset viewport sync, and password-safe selection extraction", async () => {
    // Pure unit checks for HiDPI screencast parameter tiering & CSS cursor keyword sanitization
    expect(
      computeScreencastParams(false, { width: 1440, height: 900, deviceScaleFactor: 2 }),
    ).toEqual({
      format: "jpeg",
      quality: 65,
      maxWidth: 800,
      maxHeight: 600,
      everyNthFrame: 1,
    });
    expect(
      computeScreencastParams(true, { width: 1100, height: 760, deviceScaleFactor: 2 }),
    ).toEqual({
      format: "jpeg",
      quality: 85,
      maxWidth: 2200,
      maxHeight: 1520,
      everyNthFrame: 1,
    });
    expect(
      computeScreencastParams(true, { width: 1800, height: 1200, deviceScaleFactor: 2 }),
    ).toEqual({
      format: "jpeg",
      quality: 85,
      maxWidth: 2560,
      maxHeight: 1920,
      everyNthFrame: 1,
    });
    expect(sanitizeCssCursor("  Pointer ")).toBe("pointer");
    expect(sanitizeCssCursor("ew-resize")).toBe("ew-resize");
    expect(sanitizeCssCursor("url(https://evil.test/c.png), auto")).toBeUndefined();

    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;

    const port = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html>
        <head><title>Co-Browsing Stage</title></head>
        <body>
          <p id="quote-p">Live viewport selectable paragraph</p>
          <input id="co-input" aria-label="Co Input" value="" />
          <input id="pw-input" type="password" value="SuperSecretPassword99" />
          <button id="agent-btn" onclick="document.getElementById('status').textContent='AGENT_CLICKED'">Agent Action</button>
          <button id="sel-p" onclick="const p=document.getElementById('quote-p');const r=document.createRange();r.selectNodeContents(p);const s=window.getSelection();s.removeAllRanges();s.addRange(r);">Select Paragraph</button>
          <button id="sel-pw" onclick="window.getSelection().removeAllRanges();const pw=document.getElementById('pw-input');pw.focus();pw.select();">Select Password</button>
          <div id="status">READY</div>
        </body>
      </html>`);
    });

    const configService = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      miraHomeDir: miraHome,
      homeDir: tmpDir,
    });
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      configService,
      getBinary: () => chromeBin,
      humanYieldMs: 140,
    });
    services.push(svc);
    svc.setGlobalRules([{ pattern: `127.0.0.1:${port}`, policy: "allow" }]);

    const opened = await svc.openTab({
      url: `http://127.0.0.1:${port}/?token=SHOULD_NOT_LEAK`,
      sessionId: "cobrowse-agent",
    });
    const tabId = opened.tab.id;
    expect(opened.tab.controlState).toBe("agent");
    expect(opened.tab.viewportMode).toBe("auto");

    // 1. Co-browsing input is accepted directly in `agent` state without switching to `manual`
    const inputEl = opened.snapshot.elements.find((e) => e.name === "Co Input")!;
    await svc.performAction({
      tabId,
      action: "click",
      target: `@${inputEl.ref}`,
      sessionId: "cobrowse-agent",
    });
    const inserted = await svc.dispatchInput(tabId, {
      kind: "insertText",
      text: "human-note",
    });
    expect(inserted.ok).toBe(true);
    expect(svc.listTabs().find((t) => t.id === tabId)?.controlState).toBe("agent");

    // 2. Active human input makes mutating agent actions yield until `humanYieldMs` elapses, while read-only snapshot stays non-blocking
    const t0 = Date.now();
    const nonBlockingSnap = await svc.performAction({
      tabId,
      action: "snapshot",
      sessionId: "cobrowse-agent",
    });
    expect(nonBlockingSnap.snapshot?.title).toBe("Co-Browsing Stage");
    expect(nonBlockingSnap.snapshot?.text).toContain("Live viewport selectable paragraph");

    const agentBtn = nonBlockingSnap.snapshot!.elements.find((e) => e.name === "Agent Action")!;
    await svc.dispatchInput(tabId, { kind: "insertText", text: "!" });
    const clickStart = Date.now();
    const afterYieldClick = await svc.performAction({
      tabId,
      action: "click",
      target: `@${agentBtn.ref}`,
      sessionId: "cobrowse-agent",
    });
    expect(Date.now() - clickStart).toBeGreaterThanOrEqual(90);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
    expect(afterYieldClick.snapshot?.text).toContain("AGENT_CLICKED");

    // 3. Explicit takeover (`takeoverTab`) while an agent action is waiting in human yield aborts immediately
    await svc.dispatchInput(tabId, { kind: "insertText", text: "?" });
    const abortedMutation = svc.performAction({
      tabId,
      action: "click",
      target: `@${agentBtn.ref}`,
      sessionId: "cobrowse-agent",
    });
    await sleep(25);
    svc.takeoverTab(tabId);
    await expect(abortedMutation).rejects.toThrow(
      "User stopped the browser agent and took manual control of the tab.",
    );
    const manualToolbarReload = await svc.performAction({
      tabId,
      action: "reload",
      requireAgentOwnership: false,
    });
    expect(manualToolbarReload.snapshot?.title).toBe("Co-Browsing Stage");
    svc.resumeTab(tabId);

    // 4. `setTabViewport` supports `auto` stage sync, `preset` lock (DPR-only on stage resize), and return to `auto`
    const autoResized = await svc.setTabViewport({
      tabId,
      width: 920,
      height: 680,
      deviceScaleFactor: 2,
      source: "stage",
    });
    expect(autoResized.applied).toBe(true);
    expect(autoResized.viewportMode).toBe("auto");
    expect(autoResized.viewport).toEqual({
      width: 920,
      height: 680,
      deviceScaleFactor: 2,
      mobile: false,
    });

    const tinyJitter = await svc.setTabViewport({
      tabId,
      width: 921,
      height: 680,
      deviceScaleFactor: 2.02,
      source: "stage",
    });
    expect(tinyJitter.applied).toBe(false);

    const presetMobile = await svc.setTabViewport({
      tabId,
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
      mode: "preset",
      source: "user",
    });
    expect(presetMobile.applied).toBe(true);
    expect(presetMobile.viewportMode).toBe("preset");
    expect(presetMobile.viewport.width).toBe(390);
    expect(presetMobile.viewport.mobile).toBe(true);

    // Stage resize while in `preset` mode keeps 390×844 CSS dimensions and only updates DPR!
    const stageDuringPreset = await svc.setTabViewport({
      tabId,
      width: 1200,
      height: 900,
      deviceScaleFactor: 2,
      source: "stage",
    });
    expect(stageDuringPreset.applied).toBe(true);
    expect(stageDuringPreset.viewportMode).toBe("preset");
    expect(stageDuringPreset.viewport.width).toBe(390);
    expect(stageDuringPreset.viewport.height).toBe(844);
    expect(stageDuringPreset.viewport.deviceScaleFactor).toBe(2);

    // Switching back to `mode: "auto"` unlocks stage dimensions
    const backToAuto = await svc.setTabViewport({
      tabId,
      width: 1024,
      height: 720,
      deviceScaleFactor: 2,
      mode: "auto",
      source: "user",
    });
    expect(backToAuto.viewportMode).toBe("auto");
    expect(backToAuto.viewport.width).toBe(1024);

    // 5. `getSelection` extracts normal text with scrubbed URL, and returns empty string on password fields
    await svc.performAction({
      tabId,
      action: "click",
      target: "#sel-p",
      sessionId: "cobrowse-agent",
    });
    const sel = await svc.getSelection(tabId);
    expect(sel.text).toBe("Live viewport selectable paragraph");
    expect(sel.title).toBe("Co-Browsing Stage");
    expect(sel.url).toContain("[REDACTED]");
    expect(sel.url).not.toContain("SHOULD_NOT_LEAK");

    await svc.performAction({
      tabId,
      action: "click",
      target: "#sel-pw",
      sessionId: "cobrowse-agent",
    });
    const pwSel = await svc.getSelection(tabId);
    expect(pwSel.text).toBe("");
  }, 60_000);

  it("releases tabs when the run ends, lets the session pick them up again, and leaves user-controlled tabs alone", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const port = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><body><h1>Page</h1></body></html>");
    });
    const kernel = createKernel();
    const svc = new BrowserService({ kernel, miraHome, getBinary: () => chromeBin });
    services.push(svc);
    const url = `http://127.0.0.1:${port}/`;
    const endRun = (sessionId: string, state = "idle") =>
      kernel.events.emit("session.activity.changed", { sessionId, activity: { state } });

    const { tab } = await svc.openTab({ url, sessionId: "run-1" });
    endRun("other");
    endRun("run-1", "waiting_agents");
    expect(svc.listTabs()[0]?.controlState).toBe("agent");
    endRun("run-1");
    expect(svc.listTabs()[0]?.controlState).toBe("idle");
    expect(svc.listTabs()[0]?.activeStep).toBeUndefined();

    const again = await svc.performAction({ action: "snapshot", sessionId: "run-1" });
    expect(again.tab.id).toBe(tab.id);
    expect(again.tab.controlState).toBe("agent");

    const paused = svc.performAction({
      action: "pause_for_human",
      sessionId: "run-1",
      reason: "sign in",
    });
    const pausedRejects = expect(paused).rejects.toThrow(/task ended/);
    endRun("run-1", "interrupted");
    await pausedRejects;
    expect(svc.listTabs()[0]?.controlState).toBe("idle");

    svc.takeoverTab(tab.id);
    endRun("run-1");
    expect(svc.listTabs()[0]?.controlState).toBe("manual");
  }, 60_000);

  it("frees a lead session's turn while the user signs in, then wakes it", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const kernel = createKernel();
    const notices: { sessionId: string; payload: { title: string } }[] = [];
    kernel.services.register(
      "inbox",
      { enqueue: async (item: (typeof notices)[number]) => void notices.push(item) },
      "test",
    );
    const svc = new BrowserService({
      kernel,
      miraHome,
      getBinary: () => chromeBin,
      sessions: () => ({ getSession: (id: string) => ({ id }) }) as never,
    });
    services.push(svc);
    kernel.services.register("browser", svc, "test");
    const tool = createCoreBrowserToolProvider(kernel);
    const call = (args: Record<string, unknown>) =>
      tool.callTool({ id: "c", name: "browser", arguments: args }, {
        metadata: { sessionId: "lead" },
      } as never);
    const endRun = (state: string) =>
      kernel.events.emit("session.activity.changed", { sessionId: "lead", activity: { state } });

    await call({ action: "open", url: "about:blank" });
    const paused = await call({ action: "pause_for_human", reason: "sign in" });
    expect(paused.isError).toBeFalsy();
    expect(JSON.stringify(paused.content)).toContain("Waiting for the user");
    endRun("idle");
    const tab = svc.listTabs()[0]!;
    expect(tab.controlState).toBe("paused_auth");
    expect(JSON.stringify((await call({ action: "snapshot" })).content)).toContain(
      "Waiting for the user",
    );
    expect(notices).toHaveLength(0);

    svc.resumeTab(tab.id);
    await expect.poll(() => notices.length).toBe(1);
    expect(notices[0]).toMatchObject({ sessionId: "lead" });
    expect((await call({ action: "snapshot" })).isError).toBeFalsy();

    // Taking over mid-task fails the agent's next action at once; handing back wakes it.
    svc.takeoverTab(tab.id);
    const refused = await call({ action: "snapshot" });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("manual control");
    endRun("idle");
    expect(svc.listTabs()[0]?.controlState).toBe("manual");
    svc.resumeTab(tab.id);
    expect(notices).toHaveLength(2);
    expect(notices[1]).toMatchObject({
      sessionId: "lead",
      payload: { title: "Browser handed back by the user" },
    });
    expect((await call({ action: "snapshot" })).isError).toBeFalsy();

    await call({ action: "pause_for_human", reason: "again" });
    endRun("interrupted");
    expect(svc.listTabs()[0]?.controlState).toBe("idle");
    expect(notices).toHaveLength(2);
  }, 60_000);

  it("frees a subagent's turn too, and tells it when the user finishes, takes over or closes the tab", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const kernel = createKernel();
    const notices: { sessionId: string; payload: { title: string; body: string } }[] = [];
    kernel.services.register(
      "inbox",
      { enqueue: async (item: (typeof notices)[number]) => void notices.push(item) },
      "test",
    );
    const svc = new BrowserService({
      kernel,
      miraHome,
      getBinary: () => chromeBin,
      sessions: () =>
        ({
          getSession: (id: string) =>
            id === "child" ? { id, status: "running", parentSessionId: "lead" } : { id },
        }) as never,
    });
    services.push(svc);
    const pause = () =>
      expect(
        svc.performAction({ action: "pause_for_human", sessionId: "child", reason: "sign in" }),
      ).rejects.toThrow(/waiting for the user: sign in/);

    const { tab } = await svc.openTab({ url: "about:blank", sessionId: "child" });
    await pause();
    // Ending its turn must not withdraw the request to the user.
    kernel.events.emit("session.activity.changed", {
      sessionId: "child",
      activity: { state: "idle" },
    });
    expect(svc.listTabs()[0]?.controlState).toBe("paused_auth");
    svc.resumeTab(tab.id);
    await expect.poll(() => notices.length).toBe(1);
    expect(notices[0]).toMatchObject({
      sessionId: "child",
      payload: { title: "Browser ready to continue", notice: { code: "browserReady" } },
    });

    await pause();
    svc.takeoverTab(tab.id);
    await expect.poll(() => notices.length).toBe(2);
    expect(notices[1]?.sessionId).toBe("child");
    expect(notices[1]?.payload.body).toContain("sign in");
    svc.resumeTab(tab.id);
    expect(notices[2]?.sessionId).toBe("lead");

    await pause();
    await svc.closeTab(tab.id);
    await expect.poll(() => notices.length).toBe(4);
    expect(notices[3]).toMatchObject({
      sessionId: "child",
      payload: { title: "Browser tab closed" },
    });
  }, 60_000);

  it("tells the lead when a finished subagent's tab is handed back", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const kernel = createKernel();
    const notified: string[] = [];
    kernel.services.register(
      "inbox",
      { enqueue: async (item: { sessionId: string }) => void notified.push(item.sessionId) },
      "test",
    );
    const svc = new BrowserService({
      kernel,
      miraHome,
      getBinary: () => chromeBin,
      sessions: () =>
        ({
          getSession: (id: string) =>
            id === "child" ? { id, status: "idle", parentSessionId: "lead" } : { id },
        }) as never,
    });
    services.push(svc);
    const { tab } = await svc.openTab({ url: "about:blank", sessionId: "child" });
    svc.takeoverTab(tab.id);
    expect(svc.resumeTab(tab.id).controlState).toBe("idle");
    expect(notified).toEqual(["lead"]);
  }, 60_000);

  it("stops waiting for a browser that is still starting when the turn is stopped", async () => {
    let finishOpening = (_: unknown) => {};
    const released: string[] = [];
    const kernel = createKernel();
    kernel.services.register(
      "browser",
      {
        openTab: () => new Promise((resolve) => (finishOpening = resolve)),
        releaseSessionTabs: (id: string) => released.push(id),
      },
      "test",
    );
    const stop = new AbortController();
    const result = createCoreBrowserToolProvider(kernel).callTool(
      { id: "c", name: "browser", arguments: { action: "open", url: "https://example.com" } },
      { signal: stop.signal, metadata: { sessionId: "lead" } } as never,
    );
    stop.abort();
    expect((await result).isError).toBe(true);
    finishOpening({});
    await expect.poll(() => released).toEqual(["lead"]);
  });

  it("hands a full-page site verification to the user and resumes once it clears", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    let verified = false;
    const port = await startLocalHttpServer((_req, res) => {
      res.writeHead(verified ? 200 : 403, {
        "Content-Type": "text/html; charset=utf-8",
        ...(verified ? {} : { "cf-mitigated": "challenge" }),
      });
      res.end(verified ? "<h1>Real content</h1>" : "<h1>Just a moment</h1>");
    });
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => chromeBin,
      challengeGraceMs: 50,
    });
    services.push(svc);
    const opening = svc.openTab({ url: `http://127.0.0.1:${port}/`, sessionId: "cf-1" });
    await expect
      .poll(() => svc.listTabs()[0]?.controlState, { timeout: 15_000 })
      .toBe("paused_auth");
    verified = true;
    await svc.performAction({
      action: "reload",
      tabId: svc.listTabs()[0]!.id,
      requireAgentOwnership: false,
    });
    const opened = await opening;
    expect(opened.snapshot.text).toContain("Real content");
    expect(svc.listTabs()[0]?.controlState).toBe("agent");
  }, 60_000);

  it("defaults to one persistent profile per project, copies it while busy, and hands it over when idle", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const kernel = createKernel();
    const svc = new BrowserService({ kernel, miraHome, getBinary: () => chromeBin });
    services.push(svc);
    const otherProject = path.join(tmpDir, "other-project");
    fs.mkdirSync(otherProject);
    const open = (sessionId: string, projectCwd: string) =>
      svc.openTab({ url: "about:blank", sessionId, projectCwd, controlState: "agent" });

    const a = await open("s-a", projectDir);
    expect(a.tab.contextKind).toBe("named");
    const other = await open("s-other", otherProject);
    expect(other.tab.contextKind).toBe("named");
    expect(other.tab.profileId).not.toBe(a.tab.profileId);

    expect((await open("s-b", projectDir)).tab.contextKind).toBe("fork");

    kernel.events.emit("session.activity.changed", {
      sessionId: "s-a",
      activity: { state: "idle" },
    });
    const c = await open("s-c", projectDir);
    expect(c.tab.profileId).toBe(a.tab.profileId);
    await expect(
      svc.performAction({ action: "snapshot", tabId: a.tab.id, sessionId: "s-a" }),
    ).rejects.toThrow(/in use by another session/);
  }, 60_000);

  it("reclaims a profile's slot as soon as its last user tab is closed, even while it was being watched", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => chromeBin,
    });
    services.push(svc);
    for (const name of ["default", "a", "b", "c"]) {
      await svc.profiles.createProfile({ name, scope: "project", projectCwd: projectDir });
    }
    const login = (profileName: string) =>
      svc.openProfileForHumanLogin({ profileName, projectCwd: projectDir });

    await login("default");
    await login("a");
    const { tab } = await login("b");
    const socket = { readyState: 1, send: () => {}, close: () => {} };
    await svc.frameHub.attachViewer(socket, tab.id, { kind: "local" });
    await expect(login("c")).rejects.toMatchObject({
      code: "BROWSER_PROFILES_BUSY",
      data: { profiles: ["a", "b", "default"] },
    });

    await svc.closeTab(tab.id);
    expect((await login("c")).tab.controlState).toBe("manual");
    const running = svc.profiles
      .listProfiles({ projectCwd: projectDir })
      .filter((p) => p.processRunning)
      .map((p) => p.name)
      .sort();
    expect(running).toEqual(["a", "c", "default"]);
  }, 60_000);

  it("opens a profile for sign-in even when its page is unreachable, and returns to the open tab next time", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const port = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><body><h1>Sign in</h1></body></html>");
    });
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => chromeBin,
    });
    services.push(svc);
    svc.profiles.createProfile({ name: "buyer", scope: "project", projectCwd: projectDir });
    const login = (url?: string) =>
      svc.openProfileForHumanLogin({ profileName: "buyer", projectCwd: projectDir, url });

    const first = await login("https://sign-in.invalid/");
    expect(first.tab.controlState).toBe("manual");
    expect(first.tab.activeStep).toBeUndefined();

    const url = `http://127.0.0.1:${port}/`;
    const second = await login(url);
    expect(second.tab.id).toBe(first.tab.id);
    expect(second.tab.url).toBe(url);

    const third = await login();
    expect(third.tab.id).toBe(first.tab.id);
    expect(third.tab.url).toBe(url);

    await svc.closeTab(first.tab.id);
    expect((await login()).tab.url).toBe("about:blank");
  }, 60_000);

  it("drags with the held button, waits for the pointer only while watched, and reports the site icon", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const port = await startLocalHttpServer((req, res) => {
      if (req.url === "/icon.svg") {
        res.writeHead(200, { "Content-Type": "image/svg+xml" });
        res.end('<svg xmlns="http://www.w3.org/2000/svg"/>');
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<title>Drag</title><link rel="icon" href="/icon.svg">
        <input id="r" type="range" min="0" max="100" value="0" style="position:absolute;left:0;top:0;width:400px;height:40px;margin:0">
        <button id="b" style="position:absolute;top:200px" onclick="document.title='clicked'">Go</button>`);
    });
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => chromeBin,
    });
    services.push(svc);
    fs.mkdirSync(path.join(projectDir, ".mira"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, ".mira", "browser.yml"), "evaluate: true\n");
    const { tab } = await svc.openTab({
      url: `http://127.0.0.1:${port}/`,
      sessionId: "drag",
      projectCwd: projectDir,
    });
    await expect
      .poll(() => svc.listTabs()[0]?.icon, { timeout: 5_000 })
      .toMatch(/^data:image\/svg\+xml;base64,/);

    const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number) =>
      svc.dispatchInput(tab.id, { kind: "mouse", type, x, y: 20, button: "left" });
    await mouse("mousePressed", 8);
    await mouse("mouseMoved", 200);
    await mouse("mouseMoved", 300);
    await mouse("mouseReleased", 300);
    const value = await svc.performAction({
      action: "evaluate",
      expression: "document.querySelector('#r').value",
      tabId: tab.id,
      sessionId: "drag",
    });
    expect(Number(value.evalResult)).toBeGreaterThan(50);

    // Several actions issued at once run in order and keep their element refs.
    const { snapshot } = await svc.performAction({
      action: "snapshot",
      tabId: tab.id,
      sessionId: "drag",
    });
    const goRef = snapshot!.elements.find((e) => e.name === "Go")!.ref;
    const batch = await Promise.all(
      ["click", "snapshot", "click", "hover"].map((action) =>
        svc.performAction({ action, target: `@${goRef}`, tabId: tab.id, sessionId: "drag" }),
      ),
    );
    expect(batch[1]!.snapshot?.title).toBe("clicked");
    await svc.performAction({
      action: "evaluate",
      expression: "document.title = 'Drag'",
      tabId: tab.id,
      sessionId: "drag",
    });

    const socket = { readyState: 1, send: () => {}, close: () => {} };
    await svc.frameHub.attachViewer(socket, tab.id, { kind: "local" });
    const clicking = svc.performAction({
      action: "click",
      target: "#b",
      tabId: tab.id,
      sessionId: "drag",
    });
    const rejected = expect(clicking).rejects.toThrow(/manual control/);
    await expect
      .poll(() => svc.listTabs()[0]?.activeStep, { timeout: 5_000, interval: 5 })
      .toMatch(/^Clicking/);
    svc.takeoverTab(tab.id);
    await rejected;
    const title = await svc.performAction({
      action: "evaluate",
      expression: "document.title",
      tabId: tab.id,
      requireAgentOwnership: false,
    });
    expect(title.evalResult).toBe("Drag");
  }, 60_000);

  it("enforces manual public egress rules, keeps security blocks, syncs controller across lifecycle transitions, and surfaces loadError cleanly", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;

    const approvalCalls: Array<{ sessionId?: string; origin: string }> = [];
    let allowApproval = false;

    const localSecretPort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("PRIVATE_LOCAL_DATA");
    });
    const corePort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("CORE_PROTECTED_SECRET");
    });
    const publicPort = await startLocalHttpServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/redirect-local") {
        res.writeHead(302, { Location: `http://127.0.0.1:${localSecretPort}/` });
        res.end();
        return;
      }
      if (reqUrl.pathname === "/subresource-fail") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Sub Fail</title></head><body>
          <h1>Main OK</h1>
          <img src="http://denied.pub.test:${publicPort}/missing.png" alt="blocked" />
          <script>
            fetch("http://127.0.0.1:${localSecretPort}/")
              .then(() => { document.getElementById("probe").textContent = "LEAK"; })
              .catch(() => { document.getElementById("probe").textContent = "BLOCKED"; });
          </script>
          <div id="probe">WAIT</div>
        </body></html>`);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Public OK</title></head><body><h1>Public Page OK</h1></body></html>`);
    });

    // Forward requests addressed to public test domains via a local loopback listener?
    // Inject dnsResolver returning 198.18.x.x (fake-IP proxy behavior) and map denied/rebind hosts:
    // Note: in a no-external-network test, HTTP requests connect to the IP returned by dnsResolver,
    // so we test full Chrome navigation on localhost/fake-IP-free paths via a local fake-IP-independent
    // EgressProxy check + real Chrome navigation tests for security blocks & loadError!
    const configService = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      miraHomeDir: miraHome,
      homeDir: tmpDir,
    });
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      configService,
      getBinary: () => chromeBin,
      getForbiddenLocalPorts: () => new Set([corePort]),
      sessions: () =>
        ({
          getSession: (id: string) => (id === "sess-1" ? { id, cwd: projectDir, permissionMode: "default" } : undefined),
          requestInteractiveApproval: async (sessionId: string, req: { detail: { origins: string[] } }) => {
            // Chrome's own requests can share the card, so record every origin on it.
            for (const origin of req.detail.origins) approvalCalls.push({ sessionId, origin });
            return { kind: allowApproval ? "allow" : "deny" };
          },
        }) as never,
      dnsResolver: async (hostname) => {
        if (hostname === "rebind.evil.test") return ["127.0.0.1"];
        if (hostname === "public.test" || hostname === "denied.pub.test") return ["198.18.0.10"];
        if (hostname === "nxdomain.test") throw new Error("ENOTFOUND");
        if (hostname === "169.254.169.254") return ["169.254.169.254"];
        if (hostname === "127.0.0.1" || hostname === "localhost") return ["127.0.0.1"];
        return ["198.18.0.20"];
      },
    });
    services.push(svc);
    svc.setGlobalRules([
      { pattern: `denied.pub.test:${publicPort}`, policy: "deny" },
      { pattern: `127.0.0.1:${corePort}`, policy: "allow" },
    ]);

    // Helper: adjudicate directly through EgressProxy (zero network dependency, never hangs on 198.18.x.x)
    const adjudicateProbe = async (
      contextKey: string,
      method: "GET" | "CONNECT",
      targetUrl: string,
    ): Promise<{ readonly allow: boolean; readonly connectIp?: string; readonly reason?: string }> => {
      const proxy = svc.egressProxy as unknown as {
        bindings: Map<string, unknown>;
        adjudicate: (
          binding: unknown,
          method: string,
          scheme: string,
          host: string,
          port: number,
          fullUrl: string,
        ) => Promise<{ readonly allow: boolean; readonly connectIp?: string; readonly reason?: string }>;
      };
      const binding = proxy.bindings.get(contextKey);
      if (!binding) throw new Error(`Missing proxy binding for ${contextKey}`);
      const parsed = new URL(targetUrl);
      const scheme = parsed.protocol.slice(0, -1);
      const port = parsed.port ? Number(parsed.port) : scheme === "https" ? 443 : 80;
      return proxy.adjudicate(binding, method, scheme, parsed.hostname, port, parsed.toString());
    };

    const getTabContextKey = (tabId: string): string => {
      const tabs = (svc as unknown as { tabs: Map<string, { acquired: { contextKey: string } }> }).tabs;
      const key = tabs.get(tabId)?.acquired.contextKey;
      if (!key) throw new Error(`Missing contextKey for ${tabId}`);
      return key;
    };

    const getContextHolderKind = (contextKey: string): string | undefined => {
      const bindings = (
        svc.egressProxy as unknown as {
          bindings: Map<string, { state: { holderKind?: string } }>;
        }
      ).bindings;
      return bindings.get(contextKey)?.state.holderKind;
    };

    // 1. Direct EgressProxy adjudication on a manual tab:
    //    - public domain resolving to 198.18.x.x is allowed (no approval needed, not stuck in declined)
    //    - deny rule, protected port, link-local, DNS rebinding, and public->private taint are STILL blocked
    svc.profiles.createProfile({ name: "mixed-prof", scope: "project", projectCwd: projectDir });
    const manualOpen = await svc.openTab({
      url: "about:blank",
      profileSpec: "mixed-prof",
      controlState: "manual",
      projectCwd: projectDir,
    });
    const ctxKey = getTabContextKey(manualOpen.tab.id);
    expect(getContextHolderKind(ctxKey)).toBe("human");

    // Public HTTPS CONNECT to 198.18.0.10:443 -> allowed without approval
    const publicManualVerdict = await adjudicateProbe(ctxKey, "CONNECT", "https://public.test:443/");
    expect(publicManualVerdict).toMatchObject({ allow: true, connectIp: "198.18.0.10" });
    expect(approvalCalls).toHaveLength(0);

    // Verify public.test tainted the context (public -> private loopback now blocked for manual!)
    expect((await adjudicateProbe(ctxKey, "GET", `http://127.0.0.1:${localSecretPort}/`)).allow).toBe(false);
    // Deny rule still blocked for manual
    expect((await adjudicateProbe(ctxKey, "GET", `http://denied.pub.test:${publicPort}/`)).allow).toBe(false);
    // Protected Core port still blocked for manual even with allow rule
    expect((await adjudicateProbe(ctxKey, "GET", `http://127.0.0.1:${corePort}/`)).allow).toBe(false);
    // Link-local / metadata IP still blocked for manual
    expect((await adjudicateProbe(ctxKey, "GET", "http://169.254.169.254/latest/meta-data/")).allow).toBe(false);
    // DNS rebinding still blocked for manual
    expect((await adjudicateProbe(ctxKey, "GET", `http://rebind.evil.test:${localSecretPort}/`)).allow).toBe(false);

    // Verify manual visit did NOT record public.test as approved:
    // Open an agent sibling tab on the SAME profile!
    const agentSibling = await svc.openTab({
      url: "about:blank",
      profileSpec: "mixed-prof",
      controlState: "agent",
      sessionId: "sess-1",
      projectCwd: projectDir,
    });
    expect(getTabContextKey(agentSibling.tab.id)).toBe(ctxKey);
    expect(getContextHolderKind(ctxKey)).toBe("agent");

    // With mixed control (one manual tab + one agent tab on same profile), agent rules win:
    allowApproval = false;
    expect((await adjudicateProbe(ctxKey, "CONNECT", "https://public.test:443/")).allow).toBe(false);
    expect(approvalCalls.some((c) => c.origin === "https://public.test:443")).toBe(true);

    // When agent run ends (`idle`), context returns to human (manual sibling still open)
    svc.releaseSessionTabs("sess-1");
    expect(svc.listTabs().find((t) => t.id === agentSibling.tab.id)?.controlState).toBe("idle");
    expect(getContextHolderKind(ctxKey)).toBe("human");

    // Previously declined origin MUST NOT keep blocking the user once controlled by human!
    expect((await adjudicateProbe(ctxKey, "CONNECT", "https://public.test:443/")).allow).toBe(true);

    // When session reclaims the idle tab, context switches back to agent
    await svc.performAction({ action: "snapshot", tabId: agentSibling.tab.id, sessionId: "sess-1" });
    expect(getContextHolderKind(ctxKey)).toBe("agent");

    // Close agent tab -> manual tab alone -> human again
    await svc.closeTab(agentSibling.tab.id);
    expect(getContextHolderKind(ctxKey)).toBe("human");

    // 2. Prior no-session refusal must NOT block user after takeoverTab,
    //    and handing back (`resumeTab`) still requires approval for origins visited by the user.
    const noSessionTab = await svc.openTab({
      url: "about:blank",
      controlState: "agent",
    });
    const noSessCtx = getTabContextKey(noSessionTab.tab.id);
    expect(getContextHolderKind(noSessCtx)).toBe("agent");
    // Declined because no sessionId exists
    expect((await adjudicateProbe(noSessCtx, "CONNECT", "https://public.test:443/")).allow).toBe(false);
    // User takes over -> holderKind becomes human, prior no-session refusal does NOT block user
    expect(svc.takeoverTab(noSessionTab.tab.id).controlState).toBe("manual");
    expect(getContextHolderKind(noSessCtx)).toBe("human");
    expect((await adjudicateProbe(noSessCtx, "CONNECT", "https://public.test:443/")).allow).toBe(true);
    // User hands back -> holderKind becomes agent, origin still not approved
    expect(svc.resumeTab(noSessionTab.tab.id).controlState).toBe("agent");
    expect(getContextHolderKind(noSessCtx)).toBe("agent");
    expect((await adjudicateProbe(noSessCtx, "CONNECT", "https://public.test:443/")).allow).toBe(false);

    // 3. Real Chrome navigation: manual browser.open on failed URL returns usable tab
    //    with requested url (not chrome-error://) and accurate loadError.reason; clears on next success;
    //    subresource failure does NOT set loadError.
    const deniedManual = await svc.openTab({
      url: `http://denied.pub.test:${publicPort}/blocked`,
      tabId: manualOpen.tab.id,
      controlState: "manual",
    });
    expect(deniedManual.tab.url).toBe(`http://denied.pub.test:${publicPort}/blocked`);
    expect(deniedManual.tab.loadError).toEqual({ code: "HTTP_403", reason: "blocked_rule" });

    // DNS error
    const dnsManual = await svc.openTab({
      url: `http://nxdomain.test:${publicPort}/`,
      tabId: manualOpen.tab.id,
      controlState: "manual",
    });
    expect(dnsManual.tab.url).toBe(`http://nxdomain.test:${publicPort}/`);
    expect(dnsManual.tab.loadError).toEqual({ code: "HTTP_403", reason: "dns" });

    // Protected port
    const coreManual = await svc.openTab({
      url: `http://127.0.0.1:${corePort}/secret`,
      tabId: manualOpen.tab.id,
      controlState: "manual",
    });
    expect(coreManual.tab.url).toBe(`http://127.0.0.1:${corePort}/secret`);
    expect(coreManual.tab.loadError).toEqual({ code: "HTTP_403", reason: "blocked_private" });

    // Next successful navigation clears loadError
    const okManual = await svc.openTab({
      url: `http://127.0.0.1:${publicPort}/`,
      tabId: manualOpen.tab.id,
      controlState: "manual",
    });
    expect(okManual.tab.url).toBe(`http://127.0.0.1:${publicPort}/`);
    expect(okManual.tab.loadError).toBeUndefined();
    expect(okManual.snapshot.text).toContain("Public Page OK");

    // Subresource failure (blocked <img>) does NOT set loadError
    const subManual = await svc.openTab({
      url: `http://127.0.0.1:${publicPort}/subresource-fail`,
      tabId: manualOpen.tab.id,
      controlState: "manual",
    });
    expect(subManual.tab.loadError).toBeUndefined();
    expect(subManual.snapshot.text).toContain("Main OK");

    // Public-to-private remains blocked on tainted manual tab after takeover
    const redirCtx = getTabContextKey(noSessionTab.tab.id);
    svc.takeoverTab(noSessionTab.tab.id);
    expect((await adjudicateProbe(redirCtx, "GET", `http://127.0.0.1:${localSecretPort}/`)).allow).toBe(false);
    // Verify window-mode reconnect path preserves egress controller via syncLease:
    const moveTabs = (
      svc as unknown as {
        moveTabs: (
          profileId: string,
          tabs: readonly unknown[],
          headed: boolean,
        ) => Promise<void>;
      }
    ).moveTabs.bind(svc);
    const manualRec = (
      svc as unknown as { tabs: Map<string, { acquired: { profileId: string } }> }
    ).tabs.get(manualOpen.tab.id)!;
    const origRestart = svc.profiles.restartProfile.bind(svc.profiles);
    let restarted = false;
    svc.profiles.restartProfile = async (pid: string, headed: boolean) => {
      restarted = true;
      // Simulate drifted context ownership before reconnect; moveTabs must re-sync via syncLease.
      svc.egressProxy.updateContextOwner(ctxKey, undefined, projectDir, "agent");
      return origRestart(pid, headed);
    };
    await moveTabs(manualRec.acquired.profileId, [manualRec], false);
    expect(restarted).toBe(true);
    expect(getContextHolderKind(ctxKey)).toBe("human");

    // All-idle context stays fail-closed as agent
    await svc.closeTab(manualOpen.tab.id);
    const idleOnly = await svc.openTab({
      url: "about:blank",
      controlState: "agent",
      sessionId: "sess-1",
    });
    const idleCtx = getTabContextKey(idleOnly.tab.id);
    svc.releaseSessionTabs("sess-1");
    expect(idleOnly.tab.controlState).toBe("agent");
    expect(svc.listTabs().find((t) => t.id === idleOnly.tab.id)?.controlState).toBe("idle");
    expect(getContextHolderKind(idleCtx)).toBe("agent");
  }, 60_000);

  it("closes revoked CONNECT tunnels on rule changes and handback without dropping allowed connections, and blocks cached pages after deny", async () => {
    const echoSockets = new Set<net.Socket>();
    const echoServer = net.createServer((sock) => {
      echoSockets.add(sock);
      sock.on("close", () => echoSockets.delete(sock));
      sock.pipe(sock);
    });
    await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", resolve));
    const echoPort = (echoServer.address() as AddressInfo).port;

    const cachePort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      });
      res.end("<html><head><title>Cached</title></head><body><h1>CACHED_REAL_PAGE</h1></body></html>");
    });

    // Redirect fake public IPs (198.18.x.x) to our local echo server strictly for this test.
    const origSocketConnect = net.Socket.prototype.connect;
    const rawConnect = origSocketConnect as unknown as (
      this: net.Socket,
      ...a: unknown[]
    ) => net.Socket;
    net.Socket.prototype.connect = function patchedConnect(
      this: net.Socket,
      ...args: unknown[]
    ) {
      const first = args[0];
      if (Array.isArray(first)) {
        const opts = first[0] as Record<string, unknown> | undefined;
        if (opts && typeof opts.host === "string" && opts.host.startsWith("198.18.")) {
          return rawConnect.call(
            this,
            { ...opts, host: "127.0.0.1", port: echoPort },
            ...first.slice(1),
          );
        }
      }
      if (
        first &&
        typeof first === "object" &&
        !Array.isArray(first) &&
        typeof (first as Record<string, unknown>).host === "string" &&
        String((first as Record<string, unknown>).host).startsWith("198.18.")
      ) {
        return rawConnect.call(
          this,
          { ...(first as Record<string, unknown>), host: "127.0.0.1", port: echoPort },
          ...args.slice(1),
        );
      }
      if (typeof first === "number" && typeof args[1] === "string" && args[1].startsWith("198.18.")) {
        return rawConnect.call(this, echoPort, "127.0.0.1", ...args.slice(2));
      }
      return rawConnect.apply(this, args);
    } as typeof net.Socket.prototype.connect;

    const blockedEvents: Array<{ category: string; url: string }> = [];
    const approvalOrigins: string[] = [];
    let allowApproval = false;

    const configService = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      miraHomeDir: miraHome,
      homeDir: tmpDir,
    });
    const kernel = createKernel();
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    const svc = new BrowserService({
      kernel,
      miraHome,
      configService,
      getBinary: () => chromeBin,
      sessions: () =>
        ({
          getSession: (id: string) =>
            id === "agent-sess" ? { id, cwd: projectDir, permissionMode: "default" } : undefined,
          requestInteractiveApproval: async (_sid: string, req: { detail: { origins: string[] } }) => {
            approvalOrigins.push(...req.detail.origins);
            return { kind: allowApproval ? "allow" : "deny" };
          },
        }) as never,
      dnsResolver: async (hostname) => {
        if (hostname === "127.0.0.1" || hostname === "localhost") return ["127.0.0.1"];
        if (hostname === "other.test") return ["198.18.1.2"];
        if (hostname === "allowed.test") return ["198.18.1.3"];
        if (hostname === "approved.test") return ["198.18.1.4"];
        if (hostname === "cfg.test") return ["198.18.1.5"];
        if (hostname === "proj.test") return ["198.18.1.6"];
        if (hostname === "ws.test") return ["198.18.1.7"];
        return ["198.18.1.1"];
      },
    });
    services.push(svc);
    kernel.events.on("browser.event", (raw) => {
      const ev = raw as { kind?: string; category?: string; url?: string };
      if (ev.kind === "blocked" && ev.category && ev.url) {
        blockedEvents.push({ category: ev.category, url: ev.url });
      }
    });

    const getContextProxyPort = (tabId: string): number => {
      const tabs = (svc as unknown as { tabs: Map<string, { acquired: { contextKey: string } }> }).tabs;
      const ctxKey = tabs.get(tabId)?.acquired.contextKey;
      const bindings = (svc.egressProxy as unknown as { bindings: Map<string, { port: number }> }).bindings;
      const port = ctxKey ? bindings.get(ctxKey)?.port : undefined;
      if (!port) throw new Error(`Missing proxy port for tab ${tabId}`);
      return port;
    };

    const openConnectTunnel = (proxyPort: number, target: string) =>
      new Promise<{ statusCode: number; socket: net.Socket; closed: Promise<void> }>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: proxyPort,
          method: "CONNECT",
          path: target,
          headers: { host: target },
        });
        req.once("connect", (res, socket) => {
          const closed = new Promise<void>((r) => socket.once("close", () => r()));
          socket.on("error", () => {});
          resolve({ statusCode: res.statusCode ?? 0, socket, closed });
        });
        req.once("error", reject);
        req.end();
      });

    const roundTrip = (sock: net.Socket, payload: string, timeoutMs = 400): Promise<string> =>
      new Promise((resolve, reject) => {
        if (sock.destroyed) {
          reject(new Error("socket destroyed"));
          return;
        }
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error("echo timeout"));
        }, timeoutMs);
        const onData = (buf: Buffer) => {
          cleanup();
          resolve(buf.toString("utf8"));
        };
        const onClose = () => {
          cleanup();
          reject(new Error("socket closed"));
        };
        const cleanup = () => {
          clearTimeout(timer);
          sock.off("data", onData);
          sock.off("close", onClose);
        };
        sock.once("data", onData);
        sock.once("close", onClose);
        sock.write(payload);
      });

    const waitClosed = async (closed: Promise<void>, label: string) => {
      const winner = await Promise.race([
        closed.then(() => "closed" as const),
        sleep(1_000).then(() => "open" as const),
      ]);
      expect(winner, `expected ${label} tunnel to be closed`).toBe("closed");
    };

    const openTunnels: net.Socket[] = [];
    try {
      if (!chromeBin) return;

      svc.setGlobalRules([{ pattern: "allowed.test", policy: "allow" }]);
      svc.profiles.createProfile({ name: "tunnel-prof", scope: "project", projectCwd: projectDir });

      // Start with a manual tab holding tunnels to example.test, other.test, ws.test, cfg.test, proj.test, allowed.test.
      const manualTab = await svc.openTab({
        url: "about:blank",
        profileSpec: "tunnel-prof",
        controlState: "manual",
        projectCwd: projectDir,
      });
      const proxyPort = getContextProxyPort(manualTab.tab.id);

      const exTunnel = await openConnectTunnel(proxyPort, "example.test:443");
      const otherTunnel = await openConnectTunnel(proxyPort, "other.test:443");
      const wsTunnel = await openConnectTunnel(proxyPort, "ws.test:80");
      const cfgTunnel = await openConnectTunnel(proxyPort, "cfg.test:443");
      const projTunnel = await openConnectTunnel(proxyPort, "proj.test:443");
      const allowedTunnel = await openConnectTunnel(proxyPort, "allowed.test:443");
      openTunnels.push(
        exTunnel.socket,
        otherTunnel.socket,
        wsTunnel.socket,
        cfgTunnel.socket,
        projTunnel.socket,
        allowedTunnel.socket,
      );

      for (const t of [exTunnel, otherTunnel, wsTunnel, cfgTunnel, projTunnel, allowedTunnel]) {
        expect(t.statusCode).toBe(200);
      }
      expect(await roundTrip(exTunnel.socket, "ping-ex")).toBe("ping-ex");
      expect(await roundTrip(otherTunnel.socket, "ping-other")).toBe("ping-other");
      expect(await roundTrip(wsTunnel.socket, "ping-ws")).toBe("ping-ws");
      expect(await roundTrip(allowedTunnel.socket, "ping-allowed")).toBe("ping-allowed");

      // 1. Adding a global deny rule immediately closes example.test and ws.test tunnels,
      //    while unrelated connections stay open and usable.
      svc.setGlobalRules([
        { pattern: "allowed.test", policy: "allow" },
        { pattern: "example.test", policy: "deny" },
        { pattern: "ws.test", policy: "deny" },
      ]);
      await waitClosed(exTunnel.closed, "example.test");
      await waitClosed(wsTunnel.closed, "ws.test");
      expect(await roundTrip(otherTunnel.socket, "still-other")).toBe("still-other");
      expect(await roundTrip(allowedTunnel.socket, "still-allowed")).toBe("still-allowed");

      const blockedRetry = await openConnectTunnel(proxyPort, "example.test:443");
      expect(blockedRetry.statusCode).toBe(403);
      expect(
        blockedEvents.some((e) => e.category === "rule_deny" && e.url.includes("example.test")),
      ).toBe(true);

      // 2. Updating rules via `config.updated` (as `config.set` does) closes cfg.test immediately.
      configService.set(
        "browser.rules",
        [
          { pattern: "allowed.test", policy: "allow" },
          { pattern: "example.test", policy: "deny" },
          { pattern: "ws.test", policy: "deny" },
          { pattern: "cfg.test", policy: "deny" },
        ],
        { scope: "global" },
      );
      kernel.events.emit("config.updated", { key: "browser.rules", scope: "global" });
      await waitClosed(cfgTunnel.closed, "cfg.test");
      expect(await roundTrip(otherTunnel.socket, "still-other-2")).toBe("still-other-2");
      expect((await openConnectTunnel(proxyPort, "cfg.test:443")).statusCode).toBe(403);

      // 3. Updating project `.mira/browser.yml` takes effect on the next navigation.
      fs.mkdirSync(path.join(projectDir, ".mira"), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, ".mira", "browser.yml"),
        "rules:\n  - pattern: proj.test\n    policy: deny\n",
        "utf8",
      );
      await svc.openTab({
        url: "about:blank",
        tabId: manualTab.tab.id,
        controlState: "manual",
      });
      await waitClosed(projTunnel.closed, "proj.test");
      expect(await roundTrip(otherTunnel.socket, "still-other-3")).toBe("still-other-3");
      expect((await openConnectTunnel(proxyPort, "proj.test:443")).statusCode).toBe(403);

      // 4. Handing a tab back to an agent closes the user's unapproved tunnel (other.test)
      //    while keeping explicitly allowed connections (allowed.test) open.
      const agentTab = await svc.openTab({
        url: "about:blank",
        profileSpec: "tunnel-prof",
        controlState: "agent",
        sessionId: "agent-sess",
        projectCwd: projectDir,
      });
      await waitClosed(otherTunnel.closed, "other.test on handback");
      expect(await roundTrip(allowedTunnel.socket, "still-allowed-agent")).toBe(
        "still-allowed-agent",
      );
      allowApproval = false;
      expect((await openConnectTunnel(proxyPort, "other.test:443")).statusCode).toBe(403);
      expect(approvalOrigins).toContain("https://other.test:443");

      // 5. Switching from agent back to human must NOT drop an already-approved tunnel.
      allowApproval = true;
      const approvedTunnel = await openConnectTunnel(proxyPort, "approved.test:443");
      openTunnels.push(approvedTunnel.socket);
      expect(approvedTunnel.statusCode).toBe(200);
      expect(await roundTrip(approvedTunnel.socket, "agent-approved")).toBe("agent-approved");

      svc.takeoverTab(agentTab.tab.id);
      expect(await roundTrip(approvedTunnel.socket, "human-kept")).toBe("human-kept");
      expect(await roundTrip(allowedTunnel.socket, "human-allowed-kept")).toBe(
        "human-allowed-kept",
      );

      // 6. Real Chrome HTTP cache must not bypass a newly added deny rule on the same tab or a new tab.
      const cachedUrl = `http://127.0.0.1:${cachePort}/cached`;
      const firstCached = await svc.openTab({
        url: cachedUrl,
        tabId: manualTab.tab.id,
        controlState: "manual",
      });
      expect(firstCached.snapshot.text).toContain("CACHED_REAL_PAGE");
      expect(firstCached.tab.loadError).toBeUndefined();

      svc.setGlobalRules([
        { pattern: "allowed.test", policy: "allow" },
        { pattern: `127.0.0.1:${cachePort}`, policy: "deny" },
      ]);
      const retrySameTab = await svc.openTab({
        url: cachedUrl,
        tabId: manualTab.tab.id,
        controlState: "manual",
      });
      expect(retrySameTab.tab.loadError).toEqual({ code: "HTTP_403", reason: "blocked_rule" });
      expect(retrySameTab.snapshot.text).not.toContain("CACHED_REAL_PAGE");

      const newTab = await svc.openTab({
        url: cachedUrl,
        profileSpec: "tunnel-prof",
        controlState: "manual",
        projectCwd: projectDir,
      });
      expect(newTab.tab.loadError).toEqual({ code: "HTTP_403", reason: "blocked_rule" });
      expect(newTab.snapshot.text).not.toContain("CACHED_REAL_PAGE");
    } finally {
      net.Socket.prototype.connect = origSocketConnect;
      for (const s of openTunnels) s.destroy();
      for (const s of echoSockets) s.destroy();
      await new Promise<void>((r) => echoServer.close(() => r()));
    }
  }, 60_000);

  it("handles project default, global, and no-project profile selection with readable errors and manual reuse", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;

    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => chromeBin,
    });
    services.push(svc);

    await svc.profiles.createProfile({ name: "default", scope: "project", projectCwd: projectDir });
    await svc.profiles.createProfile({ name: "g-a", scope: "global" });
    await svc.profiles.createProfile({ name: "g-b", scope: "global" });
    await svc.profiles.createProfile({ name: "g-c", scope: "global" });

    // 1. Project-scoped `default` without a project returns a clear, backtick-free error.
    await expect(
      svc.openProfileForHumanLogin({ profileName: "default" }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return /default/i.test(msg) && /not found/i.test(msg) && !msg.includes("`");
    });

    // 2. Project-scoped `default` with its project opens cleanly and reuses the user's tab on repeat login / manual open.
    const firstLogin = await svc.openProfileForHumanLogin({
      profileName: "default",
      projectCwd: projectDir,
    });
    expect(firstLogin.tab.profileName).toBe("default");
    expect(firstLogin.tab.controlState).toBe("manual");

    const repeatLogin = await svc.openProfileForHumanLogin({
      profileName: "default",
      projectCwd: projectDir,
    });
    expect(repeatLogin.tab.id).toBe(firstLogin.tab.id);

    const secondManualDefault = await svc.openTab({
      url: "about:blank",
      profileSpec: "default",
      controlState: "manual",
      projectCwd: projectDir,
    });
    expect(secondManualDefault.tab.profileName).toBe("default");
    await svc.closeTab(secondManualDefault.tab.id);
    await svc.closeTab(firstLogin.tab.id);

    // 3. Agent-leased global profile rejects manual open with a readable backtick-free reason.
    const tabA = await svc.openTab({
      url: "about:blank",
      profileSpec: "g-a",
      controlState: "agent",
      sessionId: "sess-a",
    });
    await expect(
      svc.openTab({
        url: "about:blank",
        profileSpec: "g-a",
        controlState: "manual",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return /g-a/.test(msg) && /sess-a/.test(msg) && !msg.includes("`");
    });

    // 4. Filling all 3 named profile slots reports the busy profile names cleanly without backticks.
    const tabB = await svc.openTab({
      url: "about:blank",
      profileSpec: "g-b",
      controlState: "agent",
      sessionId: "sess-b",
    });
    const tabC = await svc.openTab({
      url: "about:blank",
      profileSpec: "g-c",
      controlState: "agent",
      sessionId: "sess-c",
    });
    await expect(
      svc.openProfileForHumanLogin({
        profileName: "default",
        projectCwd: projectDir,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return (
        msg.includes("g-a") &&
        msg.includes("g-b") &&
        msg.includes("g-c") &&
        !msg.includes("`")
      );
    });

    await svc.closeTab(tabA.tab.id);
    await svc.closeTab(tabB.tab.id);
    await svc.closeTab(tabC.tab.id);
  }, 60_000);

  it("allows a manual tab to open localhost when a sibling tab on the same profile is on a public origin without relaxing taint or hard denies", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;

    const localPort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><head><title>Local App</title></head><body><h1>LOCAL_APP_OK</h1></body></html>");
    });
    const corePort = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("CORE_SECRET");
    });

    const kernel = createKernel();
    const pushedSnapshots: Array<readonly { id: string; isolatedFromProfile?: string }[]> = [];
    kernel.events.on("browser.tabs.updated", (raw) => {
      const payload = raw as { tabs?: readonly { id: string; isolatedFromProfile?: string }[] };
      if (payload?.tabs) pushedSnapshots.push(payload.tabs);
    });
    const svc = new BrowserService({
      kernel,
      miraHome,
      getBinary: () => chromeBin,
      getForbiddenLocalPorts: () => new Set([corePort]),
      dnsResolver: async (hostname) => {
        if (hostname === "rebind.evil.test") return ["127.0.0.1"];
        if (hostname === "169.254.169.254") return ["169.254.169.254"];
        if (hostname === "127.0.0.1" || hostname === "localhost") return ["127.0.0.1"];
        return ["198.18.2.10"];
      },
    });
    services.push(svc);

    await svc.profiles.createProfile({ name: "shared-local", scope: "global" });
    const publicTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "shared-local",
      controlState: "manual",
    });

    // Simulate the sibling tab sitting on a public origin and tainting the profile context.
    const tabsMap = (
      svc as unknown as {
        tabs: Map<
          string,
          {
            acquired: {
              contextKey: string;
              profileName: string;
              contextKind: string;
            };
            controller: { currentUrl: string };
          }
        >;
      }
    ).tabs;
    const pubRec = tabsMap.get(publicTab.tab.id)!;
    const sharedCtx = pubRec.acquired.contextKey;
    pubRec.controller.currentUrl = "https://example.com/";
    const proxyInternals = svc.egressProxy as unknown as {
      bindings: Map<string, { state: { taintedByPublicOrigin: boolean } }>;
      adjudicate: (
        binding: unknown,
        method: string,
        scheme: string,
        host: string,
        port: number,
        fullUrl: string,
      ) => Promise<{ readonly allow: boolean }>;
    };
    proxyInternals.bindings.get(sharedCtx)!.state.taintedByPublicOrigin = true;

    const normalEphemeral = await svc.openTab({
      url: "about:blank",
      profileSpec: "ephemeral",
      controlState: "manual",
    });
    expect("isolatedFromProfile" in normalEphemeral.tab).toBe(false);

    const localTab = await svc.openTab({
      url: `http://localhost:${localPort}/`,
      profileSpec: "shared-local",
      controlState: "manual",
    });
    expect(localTab.tab.loadError).toBeUndefined();
    expect(localTab.snapshot.text).toContain("LOCAL_APP_OK");
    expect(localTab.tab.contextKind).toBe("ephemeral");
    expect(localTab.tab.isolatedFromProfile).toBe("shared-local");
    expect(
      svc.listTabs().find((t) => t.id === localTab.tab.id)?.isolatedFromProfile,
    ).toBe("shared-local");
    expect(
      pushedSnapshots.some((list) =>
        list.some((t) => t.id === localTab.tab.id && t.isolatedFromProfile === "shared-local"),
      ),
    ).toBe(true);

    // Failed isolation must not set `isolatedFromProfile`.
    const failCandidate = await svc.openTab({
      url: "about:blank",
      profileSpec: "shared-local",
      controlState: "manual",
    });
    const origAcquire = svc.profiles.acquireContext.bind(svc.profiles);
    svc.profiles.acquireContext = async () => {
      throw new Error("isolation failed");
    };
    try {
      const failedIso = await svc.openTab({
        url: `http://localhost:${localPort}/`,
        tabId: failCandidate.tab.id,
        controlState: "manual",
      });
      expect("isolatedFromProfile" in failedIso.tab).toBe(false);
    } finally {
      svc.profiles.acquireContext = origAcquire;
    }

    // Isolating an already-ephemeral tab sets `isolatedFromProfile` to `"ephemeral"`.
    const ephRec = tabsMap.get(normalEphemeral.tab.id)!;
    const ephCtx = ephRec.acquired.contextKey;
    const ephSibling = await svc.openTab({
      url: "about:blank",
      profileSpec: "shared-local",
      controlState: "manual",
    });
    const ephSibRec = tabsMap.get(ephSibling.tab.id)!;
    ephSibRec.acquired = { ...ephRec.acquired, profileName: "ephemeral", contextKind: "ephemeral" };
    ephSibRec.controller.currentUrl = "https://example.org/";
    proxyInternals.bindings.get(ephCtx)!.state.taintedByPublicOrigin = true;
    const isolatedFromEph = await svc.openTab({
      url: `http://localhost:${localPort}/`,
      tabId: normalEphemeral.tab.id,
      controlState: "manual",
    });
    expect(isolatedFromEph.tab.isolatedFromProfile).toBe("ephemeral");
    expect(
      svc.listTabs().find((t) => t.id === normalEphemeral.tab.id)?.isolatedFromProfile,
    ).toBe("ephemeral");

    // The public sibling context must remain tainted so public -> private stays blocked!
    const sharedBinding = proxyInternals.bindings.get(sharedCtx)!;
    expect(sharedBinding.state.taintedByPublicOrigin).toBe(true);
    expect(
      (
        await proxyInternals.adjudicate(
          sharedBinding,
          "GET",
          "http",
          "127.0.0.1",
          localPort,
          `http://127.0.0.1:${localPort}/`,
        )
      ).allow,
    ).toBe(false);

    // Hard denies (cloud metadata, protected Core port, DNS rebinding) remain blocked on the local tab.
    const localCtx = tabsMap.get(localTab.tab.id)!.acquired.contextKey;
    const localBinding = proxyInternals.bindings.get(localCtx)!;
    expect(
      (
        await proxyInternals.adjudicate(
          localBinding,
          "GET",
          "http",
          "169.254.169.254",
          80,
          "http://169.254.169.254/latest/meta-data/",
        )
      ).allow,
    ).toBe(false);
    expect(
      (
        await proxyInternals.adjudicate(
          localBinding,
          "GET",
          "http",
          "127.0.0.1",
          corePort,
          `http://127.0.0.1:${corePort}/`,
        )
      ).allow,
    ).toBe(false);
    expect(
      (
        await proxyInternals.adjudicate(
          localBinding,
          "GET",
          "http",
          "rebind.evil.test",
          localPort,
          `http://rebind.evil.test:${localPort}/`,
        )
      ).allow,
    ).toBe(false);
  }, 60_000);

  it("protects background user-opened profile tabs from eviction and reports occupying profile names when full", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => chromeBin,
    });
    services.push(svc);

    for (const name of ["default", "alpha", "beta", "gamma"]) {
      await svc.createProfile({ name, scope: "project", projectCwd: projectDir });
    }
    for (const name of ["default", "alpha", "beta"]) {
      await svc.openProfileForHumanLogin({ profileName: name, projectCwd: projectDir });
    }

    await expect(
      svc.openProfileForHumanLogin({ profileName: "gamma", projectCwd: projectDir }),
    ).rejects.toThrow(
      /Maximum concurrent named browser profiles \(3\) are busy \(alpha, beta, default\)/,
    );

    expect(
      svc
        .listTabs()
        .map((t) => t.profileName)
        .sort(),
    ).toEqual(["alpha", "beta", "default"]);
    const gamma = svc
      .listProfiles({ projectCwd: projectDir })
      .find((p) => p.name === "gamma");
    expect(gamma?.lease).toBeUndefined();
    expect(gamma?.processRunning).toBe(false);
  }, 60_000);

  it("protects tabs taken over from an agent from eviction when in the background", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const svc = new BrowserService({
      kernel: createKernel(),
      miraHome,
      getBinary: () => chromeBin,
    });
    services.push(svc);

    for (const name of ["agent-prof", "m1", "m2", "m3"]) {
      await svc.createProfile({ name, scope: "project", projectCwd: projectDir });
    }
    const agentTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "agent-prof",
      sessionId: "s-agent",
      projectCwd: projectDir,
    });
    svc.takeoverTab(agentTab.tab.id);
    await svc.openProfileForHumanLogin({ profileName: "m1", projectCwd: projectDir });
    await svc.openProfileForHumanLogin({ profileName: "m2", projectCwd: projectDir });

    await expect(
      svc.openProfileForHumanLogin({ profileName: "m3", projectCwd: projectDir }),
    ).rejects.toThrow(
      /Maximum concurrent named browser profiles \(3\) are busy \(agent-prof, m1, m2\)/,
    );

    expect(svc.listTabs().find((t) => t.id === agentTab.tab.id)?.controlState).toBe("manual");
  }, 60_000);

  it("still evicts idle handed-back, tabless, and disconnected profile processes", async () => {
    const chromeBin = resolvePreferredBrowserBinary(miraHome).binary;
    if (!chromeBin) return;
    const kernel = createKernel();
    const svc = new BrowserService({
      kernel,
      miraHome,
      getBinary: () => chromeBin,
      sessions: () =>
        ({
          getSession: (id: string) =>
            id === "child" ? { id, status: "idle", parentSessionId: "lead" } : { id },
        }) as never,
    });
    services.push(svc);

    for (const name of ["handed-back", "m1", "m2", "m3", "m4", "m5"]) {
      await svc.createProfile({ name, scope: "project", projectCwd: projectDir });
    }
    const profileByName = (name: string) =>
      svc.listProfiles({ projectCwd: projectDir }).find((p) => p.name === name);

    // 1. Handed back to an idle subagent -> idle and evictable
    const hbTab = await svc.openTab({
      url: "about:blank",
      profileSpec: "handed-back",
      sessionId: "child",
      projectCwd: projectDir,
    });
    svc.takeoverTab(hbTab.tab.id);
    expect(svc.resumeTab(hbTab.tab.id).controlState).toBe("idle");
    const m1 = await svc.openProfileForHumanLogin({ profileName: "m1", projectCwd: projectDir });
    await svc.openProfileForHumanLogin({ profileName: "m2", projectCwd: projectDir });

    await svc.openProfileForHumanLogin({ profileName: "m3", projectCwd: projectDir });
    expect(profileByName("handed-back")?.processRunning).toBe(false);
    expect(profileByName("m1")?.processRunning).toBe(true);
    expect(profileByName("m2")?.processRunning).toBe(true);
    expect(profileByName("m3")?.processRunning).toBe(true);

    // 2. Running process with no open tabs -> evictable
    await svc.closeTab(m1.tab.id);
    expect(profileByName("m1")?.processRunning).toBe(true);
    await svc.openProfileForHumanLogin({ profileName: "m4", projectCwd: projectDir });
    expect(profileByName("m1")?.processRunning).toBe(false);
    expect(profileByName("m2")?.processRunning).toBe(true);
    expect(profileByName("m3")?.processRunning).toBe(true);
    expect(profileByName("m4")?.processRunning).toBe(true);

    // 3. Disconnected process still tracked in namedProcesses (even with a manual tab) -> evictable
    const m2Id = profileByName("m2")!.id;
    const namedProcesses = (
      svc.profiles as unknown as {
        namedProcesses: Map<
          string,
          { connection: { isConnected: () => boolean; close: () => Promise<void> } }
        >;
      }
    ).namedProcesses;
    const m2Conn = namedProcesses.get(m2Id)!.connection;
    const origIsConnected = m2Conn.isConnected.bind(m2Conn);
    const origClose = m2Conn.close.bind(m2Conn);
    m2Conn.isConnected = () => false;
    m2Conn.close = async () => {
      m2Conn.isConnected = origIsConnected;
      await origClose();
    };

    await svc.openProfileForHumanLogin({ profileName: "m5", projectCwd: projectDir });
    expect(profileByName("m2")?.processRunning).toBe(false);
    expect(profileByName("m3")?.processRunning).toBe(true);
    expect(profileByName("m4")?.processRunning).toBe(true);
    expect(profileByName("m5")?.processRunning).toBe(true);
  }, 60_000);
});
