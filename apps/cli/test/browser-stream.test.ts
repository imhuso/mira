import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as http from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BROWSER_SERVICE_NAME,
  type BrowserService,
  decodeBrowserFramePacket,
  resolvePreferredBrowserBinary,
} from "@mira/app";
import type { AgentRuntime, RuntimeSession } from "@mira/runtime-api";
import type {
  BrowserTabView,
  DevicePairBeginResult,
  DevicePairCompleteResult,
} from "@mira/ui-api";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { startCore } from "../src/index.ts";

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
    async createSession(): Promise<RuntimeSession> {
      return {
        ref: { runtimeId: "stub", sessionId: "ws-sess-browser" },
        async *prompt(input) {
          yield { type: "text.delta", text: `echo:${input.text}` };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [{ id: "stub-1", name: "Stub 1", provider: "stub" }];
    },
    supportedApis() {
      return [];
    },
  };
}

/** Lets the OS hand out a currently free loopback port instead of a fixed number other processes may hold. */
async function pickFreePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

function expectWsUpgradeStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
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

function callWsRpc<T = unknown>(
  ws: WebSocket,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ result?: T; error?: { code: number; message: string; data?: unknown } }> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(String(raw)) as {
        id?: number;
        result?: T;
        error?: { code: number; message: string; data?: unknown };
      };
      if (msg.id === id) {
        ws.off("message", onMessage);
        resolve(msg);
      }
    };
    ws.on("message", onMessage);
    ws.once("error", reject);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

describe("Browser binary stream `/browser-stream` & 3-tier remote scopes", () => {
  it("forbids `?token=` in URL, authenticates via first frame, streams binary JPEG frames, stops screencast on 0 viewers, and enforces `operate` vs `browser-control` vs local-only commands", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-browser-stream-"));
    const prevHome = process.env.MIRA_HOME;
    process.env.MIRA_HOME = dir;

    const webServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="background:#1e293b;color:#f8fafc;padding:24px">
        <h1>Live Stream Target</h1>
        <input id="box" value="initial" />
      </body></html>`);
    });
    await new Promise<void>((r) => webServer.listen(0, "127.0.0.1", r));
    const webPort = (webServer.address() as AddressInfo).port;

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
      const parsedLocal = new URL(runInfo.wsUrl);
      const localBase = `ws://${parsedLocal.host}`;

      // 1. `/browser-stream?token=...` MUST be rejected at HTTP upgrade with 400 (tokens forbidden in URL)
      const queryTokenStatus = await expectWsUpgradeStatus(
        `${localBase}/browser-stream?token=${encodeURIComponent(runInfo.token)}`,
      );
      expect(queryTokenStatus).toBe(400);

      // 2. Invalid first-frame auth closes socket with 4401
      const badAuthCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${localBase}/browser-stream`);
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "auth", token: "wrong-token", tabId: "none" }));
        });
        ws.once("close", (code) => resolve(code));
      });
      expect(badAuthCode).toBe(4401);

      // Pair a remote device on loopback remote listener
      await handle.router.dispatch("remote.set", {
        bind: "127.0.0.1",
        port: await pickFreePort(),
        scopes: "operate",
      });
      const remoteStatus = (await handle.router.dispatch("remote.enable", {
        bind: "127.0.0.1",
      })) as { listeningPort: number };
      const remotePort = remoteStatus.listeningPort;

      const pairBegin = (await handle.router.dispatch(
        "device.pair.begin",
        {},
      )) as DevicePairBeginResult;
      const pairRes = await fetch(`http://127.0.0.1:${remotePort}/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: pairBegin.code,
          name: "Test iPhone",
          platform: "ios",
        }),
      });
      expect(pairRes.status).toBe(200);
      const paired = (await pairRes.json()) as DevicePairCompleteResult;
      const deviceToken = paired.token;

      const remoteRpcWs = new WebSocket(`ws://127.0.0.1:${remotePort}/ws`, {
        headers: { Authorization: `Bearer ${deviceToken}` },
      });
      await new Promise<void>((resolve, reject) => {
        remoteRpcWs.once("open", () => resolve());
        remoteRpcWs.once("error", reject);
      });

      // 3. Under default `operate` scope:
      // - `browser.tabs` & `browser.profile.list` succeed
      // - `browser.open`, `browser.takeover`, `browser.profile.create`, `browser.rules.set` are rejected (-32043)
      const tabsOperate = await callWsRpc<{ tabs: BrowserTabView[] }>(
        remoteRpcWs,
        1,
        "browser.tabs",
      );
      expect(tabsOperate.error).toBeUndefined();

      const profListOperate = await callWsRpc(remoteRpcWs, 2, "browser.profile.list");
      expect(profListOperate.error).toBeUndefined();

      const openOperateDenied = await callWsRpc(remoteRpcWs, 3, "browser.open", {
        url: `http://127.0.0.1:${webPort}/`,
      });
      expect(openOperateDenied.error?.code).toBe(-32043);

      const createProfDenied = await callWsRpc(remoteRpcWs, 4, "browser.profile.create", {
        name: "hacked",
      });
      expect(createProfDenied.error?.code).toBe(-32043);

      const viewportOperateDenied = await callWsRpc(remoteRpcWs, 41, "browser.viewport", {
        tabId: "any-tab",
        width: 1024,
        height: 768,
        deviceScaleFactor: 2,
      });
      expect(viewportOperateDenied.error?.code).toBe(-32043);
      // If Chrome binary is present, test live binary JPEG screencast + remote `browser-control` takeover + audit + 0-viewer stopScreencast!
      const chromeBin = resolvePreferredBrowserBinary(dir).binary;
      if (chromeBin) {
        const browserSvc = handle.kernel.services.get<BrowserService>(BROWSER_SERVICE_NAME);
        browserSvc.setGlobalRules([{ pattern: `127.0.0.1:${webPort}`, policy: "allow" }]);

        const opened = (await handle.router.dispatch("browser.open", {
          url: `http://127.0.0.1:${webPort}/`,
        })) as { tab: BrowserTabView };
        const tabId = opened.tab.id;

        expect(browserSvc.frameHub.getViewerCount(tabId)).toBe(0);
        expect(browserSvc.frameHub.isScreencastActive(tabId)).toBe(false);

        // Connect local viewer to `/browser-stream` -> receives `"ready"` + binary JPEG frame!
        const streamWs = new WebSocket(`${localBase}/browser-stream`);
        const firstBinaryFrame = await new Promise<{
          tabId: string;
          jpegHeader: [number, number];
        }>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("Timed out waiting for binary screencast frame")),
            12_000,
          );
          streamWs.once("open", () => {
            streamWs.send(
              JSON.stringify({ type: "auth", token: runInfo.token, tabId }),
            );
          });
          streamWs.on("message", (data, isBinary) => {
            if (!isBinary) return;
            clearTimeout(timeout);
            const buf = Buffer.isBuffer(data)
              ? new Uint8Array(data)
              : new Uint8Array(data as ArrayBuffer);
            const decoded = decodeBrowserFramePacket(buf);
            streamWs.send("ack");
            resolve({
              tabId: decoded.header.tabId,
              jpegHeader: [decoded.jpegBytes[0] ?? 0, decoded.jpegBytes[1] ?? 0],
            });
          });
          streamWs.once("error", (e) => {
            clearTimeout(timeout);
            reject(e);
          });
        });

        expect(firstBinaryFrame.tabId).toBe(tabId);
        // JPEG magic SOI bytes `0xFF 0xD8`
        expect(firstBinaryFrame.jpegHeader).toEqual([0xff, 0xd8]);
        expect(browserSvc.frameHub.getViewerCount(tabId)).toBe(1);
        expect(browserSvc.frameHub.isScreencastActive(tabId)).toBe(true);

        // Close viewer -> refCount drops to 0 -> `isScreencastActive` becomes false!
        streamWs.close();
        await vi.waitFor(() => {
          expect(browserSvc.frameHub.getViewerCount(tabId)).toBe(0);
          expect(browserSvc.frameHub.isScreencastActive(tabId)).toBe(false);
        });

        // Remote viewer under `operate` can watch `/browser-stream`, but sending `{ type: "input" }` returns `REMOTE_SCOPE_DENIED`
        const remoteStreamOperate = new WebSocket(
          `ws://127.0.0.1:${remotePort}/browser-stream`,
        );
        const scopeErrCode = await new Promise<string>((resolve, reject) => {
          remoteStreamOperate.once("open", () => {
            remoteStreamOperate.send(
              JSON.stringify({ type: "auth", token: deviceToken, tabId }),
            );
          });
          remoteStreamOperate.on("message", (data, isBinary) => {
            if (isBinary) return;
            const parsed = JSON.parse(String(data)) as { type?: string; code?: string };
            if (parsed.type === "ready") {
              remoteStreamOperate.send(
                JSON.stringify({
                  type: "input",
                  event: { kind: "insertText", text: "denied" },
                }),
              );
            } else if (parsed.type === "error") {
              resolve(parsed.code ?? "");
            }
          });
          remoteStreamOperate.once("error", reject);
        });
        expect(scopeErrCode).toBe("REMOTE_SCOPE_DENIED");
        remoteStreamOperate.close();

        // Upgrade remote scope to `browser-control`:
        // - `browser.takeover` & `/browser-stream` input now succeed and write a RemoteTakeoverAuditEntry!
        // - `browser.profile.create`, `browser.rules.set`, `browser.externalCdp.set` STILL remain denied!
        await handle.router.dispatch("remote.set", { scopes: "browser-control" });

        const takeoverRes = await callWsRpc<{ tab: BrowserTabView }>(
          remoteRpcWs,
          5,
          "browser.takeover",
          { tabId },
        );
        expect(takeoverRes.error).toBeUndefined();
        expect(takeoverRes.result?.tab.controlState).toBe("manual");

        const remoteViewportOk = await callWsRpc<{ applied: boolean }>(
          remoteRpcWs,
          51,
          "browser.viewport",
          {
            tabId,
            width: 1000,
            height: 700,
            deviceScaleFactor: 2,
            source: "stage",
          },
        );
        expect(remoteViewportOk.error).toBeUndefined();
        expect(remoteViewportOk.result?.applied).toBe(true);

        const remoteSelectionOk = await callWsRpc<{ text: string; title: string }>(
          remoteRpcWs,
          52,
          "browser.selection",
          { tabId },
        );
        expect(remoteSelectionOk.error).toBeUndefined();

        const profCreateStillDenied = await callWsRpc(
          remoteRpcWs,
          6,
          "browser.profile.create",
          { name: "still-blocked" },
        );
        expect(profCreateStillDenied.error?.code).toBe(-32043);

        const extCdpStillDenied = await callWsRpc(
          remoteRpcWs,
          7,
          "browser.externalCdp.set",
          { enabled: true, confirmedRisk: true },
        );
        expect(extCdpStillDenied.error?.code).toBe(-32043);

        const remoteStreamCtrl = new WebSocket(
          `ws://127.0.0.1:${remotePort}/browser-stream`,
        );
        await new Promise<void>((resolve, reject) => {
          remoteStreamCtrl.once("open", () => {
            remoteStreamCtrl.send(
              JSON.stringify({ type: "auth", token: deviceToken, tabId }),
            );
          });
          remoteStreamCtrl.on("message", (data, isBinary) => {
            if (isBinary) return;
            const parsed = JSON.parse(String(data)) as { type?: string };
            if (parsed.type === "ready") {
              remoteStreamCtrl.send(
                JSON.stringify({
                  type: "input",
                  event: { kind: "mouse", type: "mouseMoved", x: 40, y: 40 },
                }),
              );
              resolve();
            }
          });
          remoteStreamCtrl.once("error", reject);
        });
        // The server handles frames in order, so the input is counted before the close ends the audit.
        remoteStreamCtrl.close();
        await vi.waitFor(() => {
          expect(browserSvc.frameHub.listRemoteAudits()[0]?.endedAt).toBeDefined();
        });

        const audits = browserSvc.frameHub.listRemoteAudits();
        expect(audits.length).toBe(1);
        expect(audits[0]?.deviceId).toBe(paired.device.id);
        expect(audits[0]?.tabId).toBe(tabId);
        expect(audits[0]?.inputCount).toBe(1);
        expect(audits[0]?.endedAt).toBeDefined();
      }

      remoteRpcWs.close();
    } finally {
      await handle.dispose();
      await new Promise<void>((r) => webServer.close(() => r()));
      if (prevHome === undefined) {
        delete process.env.MIRA_HOME;
      } else {
        process.env.MIRA_HOME = prevHome;
      }
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
