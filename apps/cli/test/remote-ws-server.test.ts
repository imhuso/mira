import { mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntime, RuntimeSession } from "@mira/runtime-api";
import type { DevicePairBeginResult, DevicePairCompleteResult } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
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
        ref: { runtimeId: "stub", sessionId: "ws-sess-1" },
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

async function pickFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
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
    ws.once("error", () => {
      // Handled by unexpected-response
    });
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

describe("Remote WebSocket multi-listener, pairing & scope isolation", () => {
  it("keeps remote port closed when disabled, rejects 0.0.0.0, rejects local/missing/revoked tokens with 401, pairs over WS, enforces operate scopes, and kicks on revoke", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-remote-ws-"));
    const prevHome = process.env.MIRA_HOME;
    process.env.MIRA_HOME = dir;

    const handle = await startCore({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      runFilePath: join(dir, "run", "core.json"),
      storePath: join(dir, "state.sqlite"),
      miraConfigPath: join(dir, "config.yml"),
      configPath: join(dir, "plugins.yml"),
      runtime: createStubRuntime(),
    });
    const server = handle.server!;

    try {
      // 1. Disabled by default: remote listener is NOT listening
      const initialStatus = (await handle.router.dispatch("remote.status", {})) as {
        enabled: boolean;
        listening: boolean;
      };
      expect(initialStatus.enabled).toBe(false);
      expect(initialStatus.listening).toBe(false);
      expect(server.getRemoteState().listening).toBe(false);

      // 2. Rejects 0.0.0.0 bind address
      await expect(handle.router.dispatch("remote.enable", { bind: "0.0.0.0" })).rejects.toThrow(
        /0\.0\.0\.0/,
      );

      // 3. Enable on 127.0.0.1 with ephemeral port -> starts remote listener dynamically
      await handle.router.dispatch("remote.set", {
        bind: "127.0.0.1",
        port: await pickFreePort(),
      });
      let enabledStatus: {
        enabled: boolean;
        listening: boolean;
        listeningHost: string | null;
        listeningPort: number | null;
      };
      try {
        enabledStatus = (await handle.router.dispatch("remote.enable", {
          bind: "127.0.0.1",
        })) as typeof enabledStatus;
        if (!enabledStatus.listening) {
          enabledStatus = (await handle.router.dispatch("remote.enable", {
            bind: "127.0.0.1",
            port: await pickFreePort(),
          })) as typeof enabledStatus;
        }
      } catch {
        enabledStatus = (await handle.router.dispatch("remote.enable", {
          bind: "127.0.0.1",
          port: await pickFreePort(),
        })) as typeof enabledStatus;
      }
      expect(enabledStatus.enabled).toBe(true);
      expect(enabledStatus.listening).toBe(true);
      const remotePort = enabledStatus.listeningPort!;
      const remoteWsBase = `ws://127.0.0.1:${remotePort}/ws`;

      // 4. Missing token -> 401; Local `core.json` token -> 401; Disallowed browser Origin -> 403
      expect(await expectWsUpgradeStatus(remoteWsBase)).toBe(401);
      expect(
        await expectWsUpgradeStatus(remoteWsBase, {
          Authorization: `Bearer ${server.token}`,
        }),
      ).toBe(401);
      expect(
        await expectWsUpgradeStatus(remoteWsBase, {
          Origin: "https://evil.example",
        }),
      ).toBe(403);

      // 5. Pair via `device.pair.begin` + simulated mobile WebSocket (`?pairCode=...`)
      const pairBegin = (await handle.router.dispatch(
        "device.pair.begin",
        {},
      )) as DevicePairBeginResult;
      expect(pairBegin.pairUri).toContain(`mira-pair://127.0.0.1:${remotePort}?code=`);
      expect(pairBegin.qrTerminal.length).toBeGreaterThan(20);

      const pairWs = new WebSocket(
        `${remoteWsBase}?pairCode=${encodeURIComponent(pairBegin.code)}`,
      );
      await new Promise<void>((resolve, reject) => {
        pairWs.once("open", () => resolve());
        pairWs.once("error", reject);
      });

      // Before `device.pair.complete`, any other method is blocked by scope!
      const premature = await callWsRpc(pairWs, 1, "session.list");
      expect(premature.error?.code).toBe(-32043);
      expect((premature.error?.data as { reason?: string })?.reason).toBe("scope");

      const pairedResp = await callWsRpc<DevicePairCompleteResult>(
        pairWs,
        2,
        "device.pair.complete",
        {
          code: pairBegin.code,
          name: "Test iPhone 16 Pro",
          platform: "ios",
        },
      );
      expect(pairedResp.error).toBeUndefined();
      const deviceToken = pairedResp.result!.token;
      const deviceId = pairedResp.result!.device.id;
      pairWs.close();

      // 6. Connect with issued device bearer token (no Origin header, like native iOS App)
      const remoteWs = new WebSocket(remoteWsBase, {
        headers: { Authorization: `Bearer ${deviceToken}` },
      });
      await new Promise<void>((resolve, reject) => {
        remoteWs.once("open", () => resolve());
        remoteWs.once("error", reject);
      });

      // Allowed in `operate`: `attention.list`, `session.list`, `commands.list`
      const attnResp = await callWsRpc<unknown[]>(remoteWs, 10, "attention.list");
      expect(Array.isArray(attnResp.result)).toBe(true);

      // Blocked in `operate`: `config.reset` / `plugin.enable` / `remote.disable` / `device.revoke` / `secret.get`
      for (const [idx, blockedMethod] of [
        "config.reset",
        "plugin.enable",
        "remote.disable",
        "device.revoke",
        "secret.get",
      ].entries()) {
        const blocked = await callWsRpc(remoteWs, 20 + idx, blockedMethod, {});
        expect(blocked.error?.code).toBe(-32043);
        expect((blocked.error?.data as { reason?: string })?.reason).toBe("scope");
      }

      // `config.set` / `config.unset` allow preference keys in `operate`,
      // and reject non-whitelisted keys with -32043 / reason "configKey".
      const prefSet = await callWsRpc(remoteWs, 30, "config.set", {
        key: "defaultModel",
        value: "anthropic/claude-sonnet-4",
      });
      expect(prefSet.error).toBeUndefined();
      const nonPrefSet = await callWsRpc(remoteWs, 31, "config.set", {
        key: "remote.enabled",
        value: false,
      });
      expect(nonPrefSet.error?.code).toBe(-32043);
      expect((nonPrefSet.error?.data as { reason?: string })?.reason).toBe("configKey");

      // 7. Revoking device immediately closes active remote socket & future connects get 401
      const closedPromise = new Promise<number>((resolve) => {
        remoteWs.once("close", (code) => resolve(code));
      });
      await handle.router.dispatch("device.revoke", { id: deviceId });
      const closeCode = await closedPromise;
      expect(closeCode).toBe(4001);

      expect(
        await expectWsUpgradeStatus(remoteWsBase, {
          Authorization: `Bearer ${deviceToken}`,
        }),
      ).toBe(401);
    } finally {
      await handle.dispose();
      if (prevHome === undefined) {
        delete process.env.MIRA_HOME;
      } else {
        process.env.MIRA_HOME = prevHome;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sets surface mobile-ui when promoting a paired phone socket and cli for a paired cli device", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-remote-pair-surface-"));
    const prevHome = process.env.MIRA_HOME;
    process.env.MIRA_HOME = dir;

    const handle = await startCore({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      runFilePath: join(dir, "run", "core.json"),
      storePath: join(dir, "state.sqlite"),
      miraConfigPath: join(dir, "config.yml"),
      configPath: join(dir, "plugins.yml"),
      runtime: createStubRuntime(),
    });

    try {
      handle.router.devices.updateRemoteConfig({ scopes: "full" });
      await handle.router.dispatch("remote.set", {
        bind: "127.0.0.1",
        port: await pickFreePort(),
      });
      const enabledStatus = (await handle.router.dispatch("remote.enable", {
        bind: "127.0.0.1",
      })) as { enabled: boolean; listening: boolean; listeningPort: number | null };
      expect(enabledStatus.listening).toBe(true);
      const remoteWsBase = `ws://127.0.0.1:${enabledStatus.listeningPort!}/ws`;

      // Seed a delegated decision and a pending ask
      const dec = await handle.router.unattended.logEntry({
        sessionId: "cli",
        repoRoot: dir,
        kind: "decision",
        topic: "Pairing surface test",
        choice: "Option A",
        decider: { kind: "external", id: "ext", label: "External" },
      });
      const asks = handle.kernel.services.get<{
        execute(
          args: Record<string, unknown>,
          ctx: { metadata: { sessionId: string } },
        ): Promise<unknown>;
        listPending(sessionId?: string): readonly { askId: string }[];
      }>("asks");
      const askDone = asks.execute(
        {
          title: "Pick option",
          fields: [
            {
              name: "pick",
              label: "Pick",
              type: "single",
              options: [{ value: "a", label: "Option A" }],
            },
          ],
        },
        { metadata: { sessionId: "sess_pair_1" } },
      );
      const pendingAsk = asks.listPending("sess_pair_1")[0]!;

      // 1. Pair an iOS phone and reuse the SAME promoted socket without reconnecting
      const phoneBegin = (await handle.router.dispatch(
        "device.pair.begin",
        {},
      )) as DevicePairBeginResult;
      const phoneWs = new WebSocket(
        `${remoteWsBase}?pairCode=${encodeURIComponent(phoneBegin.code)}`,
      );
      await new Promise<void>((resolve, reject) => {
        phoneWs.once("open", () => resolve());
        phoneWs.once("error", reject);
      });
      try {
        const phonePaired = await callWsRpc<DevicePairCompleteResult>(
          phoneWs,
          1,
          "device.pair.complete",
          { code: phoneBegin.code, name: "Newly Paired iPhone", platform: "ios" },
        );
        expect(phonePaired.error).toBeUndefined();

        // User-only `unattended.seen` MUST succeed on the newly promoted mobile-ui socket
        const seenResp = await callWsRpc<{ updatedCount: number }>(
          phoneWs,
          2,
          "unattended.seen",
          { ids: [dec.id] },
        );
        expect(seenResp.error).toBeUndefined();
        expect(seenResp.result?.updatedCount).toBe(1);

        // Answering an ask on the newly promoted mobile-ui socket MUST be attributed as the user (NOT recorded)
        const ansResp = await callWsRpc(phoneWs, 3, "session.answer", {
          sessionId: "sess_pair_1",
          askId: pendingAsk.askId,
          answers: { pick: "a" },
        });
        expect(ansResp.error).toBeUndefined();
        await askDone;
        const afterAnswer = await handle.router.unattended.listDecisions();
        expect(
          afterAnswer.some((d) => d.eventKey === `ask:${pendingAsk.askId}`),
        ).toBe(false);
      } finally {
        phoneWs.close();
      }

      // 2. Pair a CLI device (`platform: "cli"`) and reuse the SAME promoted socket
      const cliBegin = (await handle.router.dispatch(
        "device.pair.begin",
        {},
      )) as DevicePairBeginResult;
      const cliWs = new WebSocket(
        `${remoteWsBase}?pairCode=${encodeURIComponent(cliBegin.code)}`,
      );
      await new Promise<void>((resolve, reject) => {
        cliWs.once("open", () => resolve());
        cliWs.once("error", reject);
      });
      try {
        const cliPaired = await callWsRpc<DevicePairCompleteResult>(
          cliWs,
          10,
          "device.pair.complete",
          { code: cliBegin.code, name: "Remote CLI", platform: "cli" },
        );
        expect(cliPaired.error).toBeUndefined();

        // Promoted CLI device MUST keep surface "cli" and be refused for user-only actions
        const cliSeenResp = await callWsRpc(cliWs, 11, "unattended.seen", {
          ids: [dec.id],
        });
        expect(cliSeenResp.error?.code).toBe(-32010);
      } finally {
        cliWs.close();
      }
    } finally {
      await handle.dispose();
      if (prevHome === undefined) {
        delete process.env.MIRA_HOME;
      } else {
        process.env.MIRA_HOME = prevHome;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
