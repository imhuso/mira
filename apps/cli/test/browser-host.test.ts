import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_HOST_AUTH_CLOSE_CODE, BROWSER_HOST_BAD_REQUEST_CLOSE_CODE, BROWSER_HOST_PROTOCOL_VERSION, BROWSER_HOST_WS_PATH } from "@mira/app";
import type { AgentRuntime } from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startCore } from "../src/index.ts";
import { isLoopbackRemoteAddress } from "../src/ws-server.ts";

function createStubRuntime(): AgentRuntime {
  return {
    id: "stub",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: true,
      approvalCallback: false,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession() {
      throw new Error("not implemented");
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [];
    },
    supportedApis() {
      return [];
    },
  };
}

async function pickFreePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

function expectWsUpgradeStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_req, res) => {
      const code = res.statusCode ?? 0;
      res.resume();
      ws.terminate();
      resolve(code);
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error(`Expected upgrade rejection for ${url}, but connection opened`));
    });
    ws.once("error", () => {});
  });
}

function waitForCloseCode(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.once("close", (code) => resolve(code));
  });
}

function waitForJsonMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMsg = (data: WebSocket.RawData) => {
      ws.off("error", onErr);
      try {
        resolve(JSON.parse(String(data)) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    };
    const onErr = (err: Error) => {
      ws.off("message", onMsg);
      reject(err);
    };
    ws.once("message", onMsg);
    ws.once("error", onErr);
  });
}

describe("Core `/browser-host` WebSocket endpoint", () => {
  it("allows only loopback remote addresses", () => {
    expect(isLoopbackRemoteAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("::1")).toBe(true);
    expect(isLoopbackRemoteAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("100.64.0.1")).toBe(false);
    expect(isLoopbackRemoteAddress("192.168.1.2")).toBe(false);
    expect(isLoopbackRemoteAddress("10.0.0.5")).toBe(false);
    expect(isLoopbackRemoteAddress("::ffff:192.168.1.2")).toBe(false);
    expect(isLoopbackRemoteAddress(undefined)).toBe(false);
  });

  it("authenticates loopback host via first frame, relays CDP traffic, enforces rejections, and stays hidden on remote listener", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-browser-host-"));
    const prevHome = process.env.MIRA_HOME;
    process.env.MIRA_HOME = dir;

    const runFilePath = join(dir, "run", "core.json");
    const handle = await startCore({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      runFilePath,
      storePath: join(dir, "state.sqlite"),
      miraConfigPath: join(dir, "config.yml"),
      configPath: join(dir, "plugins.yml"),
      runtime: createStubRuntime(),
    });

    try {
      const runInfo = JSON.parse(await readFile(runFilePath, "utf8")) as {
        wsUrl: string;
        token: string;
      };
      const localHost = new URL(runInfo.wsUrl).host;
      const hostWsUrl = `ws://${localHost}${BROWSER_HOST_WS_PATH}`;

      // Negative: token in URL query rejected with 400
      expect(
        await expectWsUpgradeStatus(`${hostWsUrl}?token=${encodeURIComponent(runInfo.token)}`),
      ).toBe(400);

      // Negative: ANY Origin header (even renderer origins) rejected with 403
      expect(await expectWsUpgradeStatus(hostWsUrl, { Origin: "https://evil.example" })).toBe(403);
      expect(await expectWsUpgradeStatus(hostWsUrl, { Origin: "http://localhost:1520" })).toBe(403);
      expect(await expectWsUpgradeStatus(hostWsUrl, { Origin: "mira-app://localhost" })).toBe(403);

      // Negative: wrong token closes with 4401
      const badTokenWs = new WebSocket(hostWsUrl);
      const badTokenClose = waitForCloseCode(badTokenWs);
      badTokenWs.once("open", () => {
        badTokenWs.send(
          JSON.stringify({
            type: "auth",
            token: "wrong-token",
            protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
          }),
        );
      });
      expect(await badTokenClose).toBe(BROWSER_HOST_AUTH_CLOSE_CODE);

      // Negative: non-auth first frame closes with 4400
      const badFrameWs = new WebSocket(hostWsUrl);
      const badFrameClose = waitForCloseCode(badFrameWs);
      badFrameWs.once("open", () => {
        badFrameWs.send(JSON.stringify({ type: "ping" }));
      });
      expect(await badFrameClose).toBe(BROWSER_HOST_BAD_REQUEST_CLOSE_CODE);

      // Negative: unsupported protocolVersion closes with 4400
      const badVerWs = new WebSocket(hostWsUrl);
      const badVerClose = waitForCloseCode(badVerWs);
      badVerWs.once("open", () => {
        badVerWs.send(
          JSON.stringify({
            type: "auth",
            token: runInfo.token,
            protocolVersion: 99,
          }),
        );
      });
      expect(await badVerClose).toBe(BROWSER_HOST_BAD_REQUEST_CLOSE_CODE);
      expect(handle.router.browser.browserHost.getStatus().connected).toBe(false);

      // Negative: remote listener never exposes `/browser-host` even when bound to loopback
      await handle.router.dispatch("remote.set", {
        bind: "127.0.0.1",
        port: await pickFreePort(),
        scopes: "full",
      });
      const remoteStatus = (await handle.router.dispatch("remote.enable", {
        bind: "127.0.0.1",
      })) as { listening: boolean; listeningPort: number };
      expect(remoteStatus.listening).toBe(true);
      expect(
        await expectWsUpgradeStatus(
          `ws://127.0.0.1:${remoteStatus.listeningPort}${BROWSER_HOST_WS_PATH}`,
        ),
      ).toBe(404);

      // Positive: loopback non-browser client (no Origin) authenticates via first frame and relays CDP traffic
      const ws1 = new WebSocket(hostWsUrl);
      await new Promise<void>((resolve, reject) => {
        ws1.once("open", () => resolve());
        ws1.once("error", reject);
      });
      const authOkPromise = waitForJsonMessage(ws1);
      ws1.send(
        JSON.stringify({
          type: "auth",
          token: runInfo.token,
          protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
        }),
      );
      expect(await authOkPromise).toEqual({
        type: "auth_ok",
        protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
      });
      expect(handle.router.browser.browserHost.getStatus().connected).toBe(true);

      const conn = handle.router.browser.browserHost.getActiveConnection()!;
      const receivedEvents: Array<{ method: string; sessionId?: string }> = [];
      conn.onEvent((ev) => receivedEvents.push({ method: ev.method, sessionId: ev.sessionId }));

      // Core -> Host command -> Core result
      const cmdFramePromise = waitForJsonMessage(ws1);
      const resultPromise = conn.send<{ targetInfos: unknown[] }>("Target.getTargets", {});
      const cmdFrame = await cmdFramePromise;
      expect(cmdFrame).toMatchObject({ method: "Target.getTargets", params: {} });
      ws1.send(JSON.stringify({ id: cmdFrame.id, result: { targetInfos: [] } }));
      expect(await resultPromise).toEqual({ targetInfos: [] });

      // Host -> Core event
      ws1.send(
        JSON.stringify({
          method: "Page.loadEventFired",
          params: {},
          sessionId: "sid-1",
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(receivedEvents).toEqual([{ method: "Page.loadEventFired", sessionId: "sid-1" }]);

      // Ensure `/browser-host` is NOT subscribed to Core RPC broadcast events
      const extraFrames: string[] = [];
      const captureFrame = (raw: WebSocket.RawData) => extraFrames.push(String(raw));
      ws1.on("message", captureFrame);
      handle.kernel.events.emit("status.changed", { test: true });
      await new Promise((r) => setTimeout(r, 30));
      ws1.off("message", captureFrame);
      expect(extraFrames).toEqual([]);

      // Replacement socket closes the old socket cleanly
      const ws1Closed = waitForCloseCode(ws1);
      const ws2 = new WebSocket(hostWsUrl);
      await new Promise<void>((resolve, reject) => {
        ws2.once("open", () => resolve());
        ws2.once("error", reject);
      });
      const authOk2 = waitForJsonMessage(ws2);
      ws2.send(
        JSON.stringify({
          type: "auth",
          token: runInfo.token,
          protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
        }),
      );
      expect(await authOk2).toEqual({
        type: "auth_ok",
        protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
      });
      await ws1Closed;
      expect(handle.router.browser.browserHost.getStatus().connected).toBe(true);

      // Closing active socket clears registry state
      const ws2Closed = waitForCloseCode(ws2);
      ws2.close();
      await ws2Closed;
      await new Promise((r) => setTimeout(r, 30));
      expect(handle.router.browser.browserHost.getStatus().connected).toBe(false);

      // Reconnect once more and leave open to verify Core `dispose()` closes `/browser-host` without hanging
      const ws3 = new WebSocket(hostWsUrl);
      await new Promise<void>((resolve, reject) => {
        ws3.once("open", () => resolve());
        ws3.once("error", reject);
      });
      const authOk3 = waitForJsonMessage(ws3);
      ws3.send(
        JSON.stringify({
          type: "auth",
          token: runInfo.token,
          protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
        }),
      );
      expect(await authOk3).toEqual({
        type: "auth_ok",
        protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
      });
      expect(handle.router.browser.browserHost.getStatus().connected).toBe(true);
    } finally {
      await handle.dispose();
      if (prevHome === undefined) delete process.env.MIRA_HOME;
      else process.env.MIRA_HOME = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
