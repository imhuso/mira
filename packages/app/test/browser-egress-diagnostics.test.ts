import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import type { BrowserActuationRule } from "@mira/ui-api";
import { describe, expect, it, vi } from "vitest";
import { BrowserPageController, type PageControllerOptions } from "../src/browser/action-engine.ts";
import type { CdpConnection, CdpEventMessage } from "../src/browser/cdp-pipe.ts";
import { EgressProxy } from "../src/browser/egress-proxy.ts";
import { BrowserToolManager } from "../src/tools/browser-tool.ts";
import type { BrowserService } from "../src/browser/browser-service.ts";

function createFakeConnection() {
  let listener: ((ev: CdpEventMessage) => void) | undefined;
  const conn = {
    send: vi.fn(async () => ({})),
    onEvent: vi.fn((fn: (ev: CdpEventMessage) => void) => {
      listener = fn;
      return () => {
        if (listener === fn) listener = undefined;
      };
    }),
  } as unknown as CdpConnection;
  return {
    conn,
    emit(ev: CdpEventMessage) {
      listener?.(ev);
    },
  };
}

function createController() {
  const { conn, emit } = createFakeConnection();
  const controller = new BrowserPageController({
    connection: conn,
    targetId: "target-1",
    mainSessionId: "session-1",
  } as unknown as PageControllerOptions);
  return { controller, conn, emit };
}

describe("BrowserPageController egress block diagnostics", () => {
  it("attributes HTTPS CONNECT origin block to full request URL and redacts sensitive params", () => {
    const { controller, emit } = createController();
    // Attach internal event handler via handleEvent (private)
    const handleEvent = (
      controller as unknown as { handleCdpEvent: (ev: Record<string, unknown>) => void }
    ).handleCdpEvent.bind(controller);
    expect(emit).toBeDefined();

    controller.recordEgressBlock({
      url: "https://ad.doubleclick.net:443",
      reason: "Blocked private/denied IP for ad.doubleclick.net",
      category: "hard_deny_ip",
    });

    handleEvent({
      method: "Network.requestWillBeSent",
      sessionId: "session-1",
      params: {
        requestId: "req-1",
        request: {
          method: "POST",
          url: "https://ad.doubleclick.net/ccm/s/collect?token=secret123",
        },
      },
    });
    handleEvent({
      method: "Network.loadingFailed",
      sessionId: "session-1",
      params: {
        requestId: "req-1",
        errorText: "net::ERR_TUNNEL_CONNECTION_FAILED",
      },
    });

    const diag = controller.getDiagnostics();
    expect(diag.failedRequests).toHaveLength(1);
    const req = diag.failedRequests[0]!;
    expect(req.blockedReason).toBe(
      "egress-blocked (hard_deny_ip): Blocked private/denied IP for ad.doubleclick.net",
    );
    expect(req.errorText).toBe("net::ERR_TUNNEL_CONNECTION_FAILED");
    expect(req.url).not.toContain("secret123");
    expect(req.url).toContain("[REDACTED]");
  });

  it("matches exact URL and attaches blockedReason on HTTP 403 responseReceived", () => {
    const { controller } = createController();
    const handleEvent = (
      controller as unknown as { handleCdpEvent: (ev: Record<string, unknown>) => void }
    ).handleCdpEvent.bind(controller);

    controller.recordEgressBlock({
      url: "http://blocked.example.com/api/data?key=abc",
      reason: "Host not in allowlist",
      category: "user_declined",
    });

    handleEvent({
      method: "Network.requestWillBeSent",
      sessionId: "session-1",
      params: {
        requestId: "req-2",
        request: {
          method: "GET",
          url: "http://blocked.example.com/api/data?key=abc",
        },
      },
    });
    handleEvent({
      method: "Network.responseReceived",
      sessionId: "session-1",
      params: {
        requestId: "req-2",
        response: {
          status: 403,
          url: "http://blocked.example.com/api/data?key=abc",
        },
      },
    });

    const diag = controller.getDiagnostics();
    expect(diag.failedRequests).toHaveLength(1);
    expect(diag.failedRequests[0]?.status).toBe(403);
    expect(diag.failedRequests[0]?.blockedReason).toBe(
      "egress-blocked (user_declined): Host not in allowlist",
    );
  });

  it("preserves CDP blockedReason and errorText for unmatched loadingFailed", () => {
    const { controller } = createController();
    const handleEvent = (
      controller as unknown as { handleCdpEvent: (ev: Record<string, unknown>) => void }
    ).handleCdpEvent.bind(controller);

    handleEvent({
      method: "Network.requestWillBeSent",
      sessionId: "session-1",
      params: {
        requestId: "req-3",
        request: { method: "GET", url: "https://other.example.com/script.js" },
      },
    });
    handleEvent({
      method: "Network.loadingFailed",
      sessionId: "session-1",
      params: {
        requestId: "req-3",
        errorText: "net::ERR_BLOCKED_BY_CLIENT",
        blockedReason: "other",
      },
    });

    const diag = controller.getDiagnostics();
    expect(diag.failedRequests).toHaveLength(1);
    expect(diag.failedRequests[0]?.errorText).toBe("net::ERR_BLOCKED_BY_CLIENT");
    expect(diag.failedRequests[0]?.blockedReason).toBe("other");
  });

  it("clears origin-level egress block on status < 400 response", () => {
    const { controller } = createController();
    const handleEvent = (
      controller as unknown as { handleCdpEvent: (ev: Record<string, unknown>) => void }
    ).handleCdpEvent.bind(controller);

    controller.recordEgressBlock({
      url: "https://recovered.example.com:443",
      reason: "Initially denied",
      category: "user_declined",
    });

    handleEvent({
      method: "Network.responseReceived",
      sessionId: "session-1",
      params: {
        requestId: "req-ok",
        response: { status: 200, url: "https://recovered.example.com/ok" },
      },
    });

    handleEvent({
      method: "Network.requestWillBeSent",
      sessionId: "session-1",
      params: {
        requestId: "req-fail",
        request: { method: "GET", url: "https://recovered.example.com/later" },
      },
    });
    handleEvent({
      method: "Network.loadingFailed",
      sessionId: "session-1",
      params: {
        requestId: "req-fail",
        errorText: "net::ERR_CONNECTION_RESET",
      },
    });

    const diag = controller.getDiagnostics();
    expect(diag.failedRequests).toHaveLength(1);
    expect(diag.failedRequests[0]?.blockedReason).toBeUndefined();
    expect(diag.failedRequests[0]?.errorText).toBe("net::ERR_CONNECTION_RESET");
  });

  it("evicts oldest egress block entries beyond bounded capacity", () => {
    const { controller } = createController();
    const handleEvent = (
      controller as unknown as { handleCdpEvent: (ev: Record<string, unknown>) => void }
    ).handleCdpEvent.bind(controller);

    for (let i = 0; i < 205; i++) {
      controller.recordEgressBlock({
        url: `https://host-${i}.example.com:443`,
        reason: `reason-${i}`,
        category: "hard_deny_ip",
      });
    }

    // host-0 should have been evicted
    handleEvent({
      method: "Network.requestWillBeSent",
      sessionId: "session-1",
      params: {
        requestId: "req-old",
        request: { method: "GET", url: "https://host-0.example.com/a" },
      },
    });
    handleEvent({
      method: "Network.loadingFailed",
      sessionId: "session-1",
      params: { requestId: "req-old", errorText: "net::ERR_FAILED" },
    });

    // host-204 should still be present
    handleEvent({
      method: "Network.requestWillBeSent",
      sessionId: "session-1",
      params: {
        requestId: "req-new",
        request: { method: "GET", url: "https://host-204.example.com/a" },
      },
    });
    handleEvent({
      method: "Network.loadingFailed",
      sessionId: "session-1",
      params: {
        requestId: "req-new",
        errorText: "net::ERR_TUNNEL_CONNECTION_FAILED",
      },
    });

    const diag = controller.getDiagnostics();
    expect(diag.failedRequests[0]?.blockedReason).toBeUndefined();
    expect(diag.failedRequests[1]?.blockedReason).toBe(
      "egress-blocked (hard_deny_ip): reason-204",
    );
  });

  it("handles unbracketed IPv6 CONNECT URLs without throwing", () => {
    const { controller } = createController();
    const handleEvent = (
      controller as unknown as { handleCdpEvent: (ev: Record<string, unknown>) => void }
    ).handleCdpEvent.bind(controller);

    expect(() =>
      controller.recordEgressBlock({
        url: "https://::1:443",
        reason: "Loopback blocked",
        category: "hard_deny_ip",
      }),
    ).not.toThrow();

    handleEvent({
      method: "Network.requestWillBeSent",
      sessionId: "session-1",
      params: {
        requestId: "req-v6",
        request: { method: "GET", url: "https://[::1]/secret" },
      },
    });
    handleEvent({
      method: "Network.loadingFailed",
      sessionId: "session-1",
      params: {
        requestId: "req-v6",
        errorText: "net::ERR_TUNNEL_CONNECTION_FAILED",
      },
    });

    const diag = controller.getDiagnostics();
    expect(diag.failedRequests[0]?.blockedReason).toBe(
      "egress-blocked (hard_deny_ip): Loopback blocked",
    );
  });

  it("clears egress block maps on dispose", () => {
    const { controller } = createController();
    controller.recordEgressBlock({
      url: "https://disposed.example.com:443",
      reason: "Blocked",
      category: "hard_deny_ip",
    });
    controller.dispose();

    const byUrl = (controller as unknown as { egressBlockByUrl: Map<string, string> })
      .egressBlockByUrl;
    const byOrigin = (
      controller as unknown as { egressBlockByOrigin: Map<string, string> }
    ).egressBlockByOrigin;
    expect(byUrl.size).toBe(0);
    expect(byOrigin.size).toBe(0);
  });

  it("derives loadError from real egress block records, preserves requested URL, and ignores subresource/iframe failures", async () => {
    const { controller, conn, emit } = createController();
    const sendMock = conn.send as ReturnType<typeof vi.fn>;
    sendMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Page.navigate") {
        const targetUrl = String(params?.url ?? "");
        if (targetUrl.includes("denied.example")) {
          controller.recordEgressBlock({
            url: "https://denied.example:443",
            reason: "Denied by rule",
            category: "rule_deny",
          });
          emit({
            method: "Page.frameNavigated",
            sessionId: "session-1",
            params: { frame: { url: "chrome-error://chromewebdata/" } },
          });
          return { errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" };
        }
        if (targetUrl.includes("unknown-tunnel.example")) {
          return { errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" };
        }
        if (targetUrl.includes("nxdomain.example")) {
          return { errorText: "net::ERR_NAME_NOT_RESOLVED" };
        }
        if (targetUrl.includes("dns-proxy.example")) {
          controller.recordEgressBlock({
            url: "https://dns-proxy.example:443",
            reason: "DNS failed",
            category: "dns_error",
          });
          return { errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" };
        }
        if (targetUrl.includes("private.example")) {
          controller.recordEgressBlock({
            url: "https://private.example:443",
            reason: "DNS rebinding blocked",
            category: "public_to_private",
          });
          return { errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" };
        }
        if (targetUrl.includes("declined.example")) {
          controller.recordEgressBlock({
            url: "https://declined.example:443",
            reason: "User declined",
            category: "user_declined",
          });
          return { errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" };
        }
        emit({
          method: "Network.responseReceived",
          sessionId: "session-1",
          params: {
            requestId: "req-doc-ok",
            type: "Document",
            frameId: "target-1",
            response: { status: 200, url: targetUrl },
          },
        });
        emit({
          method: "Page.frameNavigated",
          sessionId: "session-1",
          params: { frame: { url: targetUrl } },
        });
        emit({
          method: "Page.loadEventFired",
          sessionId: "session-1",
          params: {},
        });
        return { frameId: "target-1" };
      }
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: { url: "https://ok.example/page", title: "OK", text: "ok", items: [], iframes: [] },
          },
        };
      }
      return {};
    });

    // 1. rule_deny -> blocked_rule, preserves requested URL (not chrome-error://)
    const deniedSnap = await controller.navigate("https://denied.example/path", {
      allowLoadError: true,
    });
    expect(deniedSnap.url).toBe("https://denied.example/path");
    expect(controller.url).toBe("https://denied.example/path");
    expect(controller.loadError).toEqual({
      code: "ERR_TUNNEL_CONNECTION_FAILED",
      reason: "blocked_rule",
    });

    // 2. Same error code WITHOUT an egress block record must NOT guess blocked_* / declined
    await controller.navigate("https://unknown-tunnel.example/", { allowLoadError: true });
    expect(controller.loadError).toEqual({
      code: "ERR_TUNNEL_CONNECTION_FAILED",
      reason: "network",
    });

    // 3. DNS failure via egress block record and via native ERR_NAME_NOT_RESOLVED
    await controller.navigate("https://dns-proxy.example/", { allowLoadError: true });
    expect(controller.loadError).toEqual({
      code: "ERR_TUNNEL_CONNECTION_FAILED",
      reason: "dns",
    });
    await controller.navigate("https://nxdomain.example/", { allowLoadError: true });
    expect(controller.loadError).toEqual({
      code: "ERR_NAME_NOT_RESOLVED",
      reason: "dns",
    });

    // 4. private/rebinding & declined from real records
    await controller.navigate("https://private.example/", { allowLoadError: true });
    expect(controller.loadError).toEqual({
      code: "ERR_TUNNEL_CONNECTION_FAILED",
      reason: "blocked_private",
    });
    await controller.navigate("https://declined.example/", { allowLoadError: true });
    expect(controller.loadError).toEqual({
      code: "ERR_TUNNEL_CONNECTION_FAILED",
      reason: "declined",
    });

    // 5. Agent mode (allowLoadError omitted/false) still throws
    await expect(controller.navigate("https://denied.example/agent")).rejects.toThrow(
      /Navigation to "https:\/\/denied\.example\/agent" failed: net::ERR_TUNNEL_CONNECTION_FAILED/,
    );
    expect(controller.url).toBe("https://denied.example/agent");
    expect(controller.loadError).toEqual({
      code: "ERR_TUNNEL_CONNECTION_FAILED",
      reason: "blocked_rule",
    });

    // 6. Next successful navigation clears loadError
    const okSnap = await controller.navigate("https://ok.example/page", { allowLoadError: true });
    expect(okSnap.url).toBe("https://ok.example/page");
    expect(controller.loadError).toBeUndefined();

    // 7. Subresource & child-iframe failures do NOT set loadError
    controller.recordEgressBlock({
      url: "https://sub.example:443",
      reason: "Blocked subresource",
      category: "rule_deny",
    });
    emit({
      method: "Network.requestWillBeSent",
      sessionId: "session-1",
      params: {
        requestId: "req-img",
        type: "Image",
        frameId: "target-1",
        request: { method: "GET", url: "https://sub.example/a.png" },
      },
    });
    emit({
      method: "Network.loadingFailed",
      sessionId: "session-1",
      params: { requestId: "req-img", type: "Image", errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" },
    });
    emit({
      method: "Network.requestWillBeSent",
      sessionId: "session-1",
      params: {
        requestId: "req-iframe",
        type: "Document",
        frameId: "child-frame-2",
        request: { method: "GET", url: "https://sub.example/frame" },
      },
    });
    emit({
      method: "Network.loadingFailed",
      sessionId: "session-1",
      params: { requestId: "req-iframe", type: "Document", errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" },
    });
    expect(controller.loadError).toBeUndefined();

    // 8. Real HTTP 403 from upstream (no egress block) does NOT set loadError
    emit({
      method: "Network.responseReceived",
      sessionId: "session-1",
      params: {
        requestId: "req-upstream-403",
        type: "Document",
        frameId: "target-1",
        response: { status: 403, url: "https://ok.example/protected" },
      },
    });
    expect(controller.loadError).toBeUndefined();

    controller.dispose();
  });
});

describe("browser-tool diagnostics formatting", () => {
  it("renders blockedReason before status and errorText", async () => {
    const fakeService = {
      performAction: vi.fn(async () => ({
        ok: true,
        tabId: "tab-1",
        diagnostics: {
          console: [],
          dialogs: [],
          failedRequests: [
            {
              method: "POST",
              url: "https://ad.doubleclick.net/ccm/s/collect",
              status: 403,
              errorText: "net::ERR_TUNNEL_CONNECTION_FAILED",
              blockedReason: "egress-blocked (hard_deny_ip): denied",
              timestamp: Date.now(),
            },
          ],
        },
      })),
    } as unknown as BrowserService;

    const manager = new BrowserToolManager(() => fakeService);
    const result = await manager.execute(
      {
        id: "call-1",
        name: "browser",
        arguments: { action: "diagnostics", tabId: "tab-1" },
      },
      { sessionId: "s-1" } as unknown as Parameters<BrowserToolManager["execute"]>[1],
    );

    const text = result.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    expect(text).toContain("egress-blocked (hard_deny_ip): denied");
    expect(text).not.toContain("net::ERR_TUNNEL_CONNECTION_FAILED");
  });
});

describe("EgressProxy async isSessionOwnedListeningPort", () => {
  async function openConnect(proxyPort: number, target: string) {
    return new Promise<{ statusCode: number; socket: net.Socket; closed: Promise<void> }>(
      (resolve, reject) => {
        const socket = net.connect(proxyPort, "127.0.0.1");
        const closed = new Promise<void>((r) => socket.once("close", () => r()));
        let buf = "";
        const onData = (chunk: Buffer) => {
          buf += chunk.toString("latin1");
          const end = buf.indexOf("\r\n\r\n");
          if (end === -1) return;
          socket.off("data", onData);
          const firstLine = buf.slice(0, end).split("\r\n")[0] ?? "";
          const m = /HTTP\/1\.\d\s+(\d+)/.exec(firstLine);
          resolve({ statusCode: m ? Number(m[1]) : 0, socket, closed });
        };
        socket.on("data", onData);
        socket.once("error", reject);
        socket.once("connect", () => {
          socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
        });
      },
    );
  }

  it("fails closed on human->agent switch and recheck when async ownership resolves false", async () => {
    const echoSockets = new Set<net.Socket>();
    const echoServer = net.createServer((sock) => {
      echoSockets.add(sock);
      sock.on("close", () => echoSockets.delete(sock));
      sock.pipe(sock);
    });
    await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
    const echoPort = (echoServer.address() as AddressInfo).port;

    let sessionOwns = false;
    let onCheckHook: (() => void) | undefined;
    const proxy = new EgressProxy({
      dnsResolver: async () => ["127.0.0.1"],
      isSessionOwnedListeningPort: async () => {
        onCheckHook?.();
        return sessionOwns;
      },
    });
    const openSockets: net.Socket[] = [];
    try {
      const { port: proxyPort } = await proxy.ensureContextProxy({
        contextId: "ctx-async",
        holderKind: "human",
        ownerSessionId: "s-1",
      });
      proxy.activateContextNavigation("ctx-async");

      // 1. Human opens loopback tunnel; switching to agent must close it synchronously
      // even though isSessionOwnedListeningPort returns a (truthy) Promise<boolean>.
      const humanTunnel = await openConnect(proxyPort, `127.0.0.1:${echoPort}`);
      openSockets.push(humanTunnel.socket);
      expect(humanTunnel.statusCode).toBe(200);

      const closedCount = proxy.updateContextOwner("ctx-async", "s-1", undefined, "agent");
      expect(closedCount).toBe(1);
      await humanTunnel.closed;

      // 2. Agent opens a tunnel when owned; unrelated enforceRules keeps it alive while owned,
      // and revokes it asynchronously once ownership becomes false.
      sessionOwns = true;
      const agentTunnel = await openConnect(proxyPort, `127.0.0.1:${echoPort}`);
      openSockets.push(agentTunnel.socket);
      expect(agentTunnel.statusCode).toBe(200);
      expect(proxy.enforceRules("ctx-async")).toBe(0);

      sessionOwns = false;
      expect(proxy.enforceRules("ctx-async")).toBe(0);
      await agentTunnel.closed;

      // 3. In-flight CONNECT whose stateVersion changes during adjudication awaits the async check
      // and rejects with 403 when ownership resolves false.
      onCheckHook = () => {
        onCheckHook = undefined;
        proxy.enforceRules("ctx-async");
      };
      const blocked = await openConnect(proxyPort, `127.0.0.1:${echoPort}`);
      openSockets.push(blocked.socket);
      expect(blocked.statusCode).toBe(403);
      await blocked.closed;
    } finally {
      for (const s of openSockets) s.destroy();
      for (const s of echoSockets) s.destroy();
      await proxy.disposeAll();
      await new Promise<void>((r) => echoServer.close(() => r()));
    }
  });

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  async function sendProxyHttpGet(proxyPort: number, url: string) {
    return new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: proxyPort,
          method: "GET",
          path: url,
        },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.once("error", reject);
      req.end();
    });
  }

  it("rechecks HTTP when stateVersion bumps during async recheck (deny + enforceRules)", async () => {
    let upstreamHits = 0;
    const upstream = http.createServer((_req, res) => {
      upstreamHits++;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("secret");
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    let rules: BrowserActuationRule[] = [];
    let callCount = 0;
    const recheckStarted = createDeferred<void>();
    const recheckResult = createDeferred<boolean>();
    const proxy = new EgressProxy({
      dnsResolver: async () => ["127.0.0.1"],
      getRules: () => rules,
      isSessionOwnedListeningPort: async () => {
        callCount++;
        if (callCount === 1) {
          // Bump stateVersion during adjudicate so handleHttp enters the async recheck.
          proxy.enforceRules("ctx-http-race");
          return true;
        }
        recheckStarted.resolve();
        return recheckResult.promise;
      },
    });
    try {
      const { port: proxyPort } = await proxy.ensureContextProxy({
        contextId: "ctx-http-race",
        holderKind: "agent",
        ownerSessionId: "s-1",
      });
      proxy.activateContextNavigation("ctx-http-race");

      const reqPromise = sendProxyHttpGet(proxyPort, `http://127.0.0.1:${upstreamPort}/`);
      await recheckStarted.promise;

      rules = [{ pattern: `127.0.0.1:${upstreamPort}`, policy: "deny" }];
      proxy.enforceRules("ctx-http-race");
      recheckResult.resolve(true);

      const status = await reqPromise;
      expect(status).toBe(403);
      expect(upstreamHits).toBe(0);
    } finally {
      await proxy.disposeAll();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("rechecks CONNECT when stateVersion bumps during async recheck (deny + enforceRules)", async () => {
    let upstreamConnections = 0;
    const echoSockets = new Set<net.Socket>();
    const echoServer = net.createServer((sock) => {
      upstreamConnections++;
      echoSockets.add(sock);
      sock.on("close", () => echoSockets.delete(sock));
      sock.pipe(sock);
    });
    await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
    const echoPort = (echoServer.address() as AddressInfo).port;

    let rules: BrowserActuationRule[] = [];
    let callCount = 0;
    const recheckStarted = createDeferred<void>();
    const recheckResult = createDeferred<boolean>();
    const proxy = new EgressProxy({
      dnsResolver: async () => ["127.0.0.1"],
      getRules: () => rules,
      isSessionOwnedListeningPort: async () => {
        callCount++;
        if (callCount === 1) {
          proxy.enforceRules("ctx-connect-race");
          return true;
        }
        recheckStarted.resolve();
        return recheckResult.promise;
      },
    });
    const openSockets: net.Socket[] = [];
    try {
      const { port: proxyPort } = await proxy.ensureContextProxy({
        contextId: "ctx-connect-race",
        holderKind: "agent",
        ownerSessionId: "s-1",
      });
      proxy.activateContextNavigation("ctx-connect-race");

      const connectPromise = openConnect(proxyPort, `127.0.0.1:${echoPort}`);
      await recheckStarted.promise;

      rules = [{ pattern: `127.0.0.1:${echoPort}`, policy: "deny" }];
      proxy.enforceRules("ctx-connect-race");
      recheckResult.resolve(true);

      const res = await connectPromise;
      openSockets.push(res.socket);
      expect(res.statusCode).toBe(403);
      await res.closed;
      expect(upstreamConnections).toBe(0);
    } finally {
      for (const s of openSockets) s.destroy();
      for (const s of echoSockets) s.destroy();
      await proxy.disposeAll();
      await new Promise<void>((r) => echoServer.close(() => r()));
    }
  });

  it("tracks the owner checked during recheck and fails closed if stateVersion keeps changing", async () => {
    let upstreamConnections = 0;
    const echoSockets = new Set<net.Socket>();
    const echoServer = net.createServer((sock) => {
      upstreamConnections++;
      echoSockets.add(sock);
      sock.on("close", () => echoSockets.delete(sock));
      sock.pipe(sock);
    });
    await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
    const echoPort = (echoServer.address() as AddressInfo).port;

    const checkedOwners: Array<string | undefined> = [];
    let holdRecheck = false;
    const heldResult = createDeferred<boolean>();
    let bumpForever = false;
    let bumping = false;
    const proxy = new EgressProxy({
      dnsResolver: async () => ["127.0.0.1"],
      isSessionOwnedListeningPort: async (sessionId) => {
        checkedOwners.push(sessionId);
        if (bumpForever && !bumping) {
          bumping = true;
          try {
            proxy.enforceRules("ctx-owner");
          } finally {
            bumping = false;
          }
          return true;
        }
        if (checkedOwners.length === 1) {
          // Change owner during adjudicate so recheck must evaluate & record "s-2".
          proxy.updateContextOwner("ctx-owner", "s-2", undefined, "agent");
          return true;
        }
        if (holdRecheck) {
          return heldResult.promise;
        }
        return true;
      },
    });
    const openSockets: net.Socket[] = [];
    try {
      const { port: proxyPort } = await proxy.ensureContextProxy({
        contextId: "ctx-owner",
        holderKind: "agent",
        ownerSessionId: "s-1",
      });
      proxy.activateContextNavigation("ctx-owner");

      const tunnel = await openConnect(proxyPort, `127.0.0.1:${echoPort}`);
      openSockets.push(tunnel.socket);
      expect(tunnel.statusCode).toBe(200);
      expect(checkedOwners).toEqual(["s-1", "s-2"]);

      // If authorizedViaSessionLoopback carried s-1 instead of s-2, enforceRules would drop
      // the tunnel synchronously while the async check is pending.
      holdRecheck = true;
      expect(proxy.enforceRules("ctx-owner")).toBe(0);
      heldResult.resolve(true);
      await Promise.resolve();
      tunnel.socket.destroy();
      await tunnel.closed;

      // Repeated policy churn during recheck must fail closed with 403 and no upstream connect.
      holdRecheck = false;
      bumpForever = true;
      const beforeChurnConnections = upstreamConnections;
      const churn = await openConnect(proxyPort, `127.0.0.1:${echoPort}`);
      openSockets.push(churn.socket);
      expect(churn.statusCode).toBe(403);
      await churn.closed;
      expect(upstreamConnections).toBe(beforeChurnConnections);
    } finally {
      for (const s of openSockets) s.destroy();
      for (const s of echoSockets) s.destroy();
      await proxy.disposeAll();
      await new Promise<void>((r) => echoServer.close(() => r()));
    }
  });
});
