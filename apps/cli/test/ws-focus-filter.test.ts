import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntime, RuntimeSession } from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startCore } from "../src/index.ts";

function createControllableRuntime(): AgentRuntime {
  let seq = 0;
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
      const idx = ++seq;
      return {
        ref: { runtimeId: "stub", sessionId: `ws-focus-${idx}` },
        async *prompt(input) {
          yield { type: "thinking.delta", text: `think:${input.text}` };
          yield { type: "text.delta", text: `reply:${input.text}` };
          yield {
            type: "tool.start",
            id: `tool-${idx}`,
            name: "bash",
            input: { command: "echo big" },
          };
          yield {
            type: "tool.end",
            id: `tool-${idx}`,
            output: "x".repeat(80_000),
          };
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

function openWs(wsUrl: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function callWsRpc<T = unknown>(
  ws: WebSocket,
  id: number,
  method: string,
  params?: unknown,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(String(raw)) as {
        id?: number;
        result?: T;
        error?: { message?: string };
      };
      if (msg.id !== id) return;
      ws.off("message", onMessage);
      if (msg.error) {
        reject(new Error(msg.error.message ?? "RPC error"));
      } else {
        resolve(msg.result as T);
      }
    };
    ws.on("message", onMessage);
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    );
  });
}

describe("ws-server events.setFocus & large tool.end broadcast cap", () => {
  it("suppresses unfocused streaming deltas while delivering focused events + unfocused turn.end and capping >64KB tool.end output", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "mira-ws-focus-"));
    const prevHome = process.env.MIRA_HOME;
    process.env.MIRA_HOME = tempHome;
    const core = await startCore({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      runFilePath: join(tempHome, "run", "core.json"),
      storePath: join(tempHome, "state.sqlite"),
      miraConfigPath: join(tempHome, "config.yml"),
      configPath: join(tempHome, "plugins.yml"),
      runtime: createControllableRuntime(),
    });
    const server = core.server!;

    const focusedClient = await openWs(server.wsUrl, server.token);
    const unfilteredClient = await openWs(server.wsUrl, server.token);

    const focusedEvents: Array<{ topic: string; payload: any }> = [];
    const unfilteredEvents: Array<{ topic: string; payload: any }> = [];

    focusedClient.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.method === "event" && msg.params) {
        focusedEvents.push(msg.params);
      }
    });
    // Executor form: the backend tsconfig lib predates `Promise.withResolvers`.
    let resolveBothTurnsEnded!: () => void;
    const bothTurnsEnded = new Promise<void>((resolve) => {
      resolveBothTurnsEnded = resolve;
    });
    let turnEnds = 0;
    unfilteredClient.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.method === "event" && msg.params) {
        unfilteredEvents.push(msg.params);
        if (
          msg.params.topic === "session.event" &&
          msg.params.payload?.event?.type === "turn.end" &&
          ++turnEnds === 2
        ) {
          resolveBothTurnsEnded();
        }
      }
    });

    try {
      const s1 = await callWsRpc<{ id: string }>(
        focusedClient,
        1,
        "session.create",
        { cwd: tempHome, model: { provider: "stub", id: "stub-1" } },
      );
      const s2 = await callWsRpc<{ id: string }>(
        focusedClient,
        2,
        "session.create",
        { cwd: tempHome, model: { provider: "stub", id: "stub-1" } },
      );

      // Focus only on s1 for focusedClient; leave unfilteredClient unfocused (receives 100%).
      const focusAck = await callWsRpc<{ ok: boolean }>(
        focusedClient,
        3,
        "events.setFocus",
        { sessionIds: [s1.id] },
      );
      expect(focusAck).toEqual({ ok: true });

      focusedEvents.length = 0;
      unfilteredEvents.length = 0;

      await callWsRpc(unfilteredClient, 10, "session.prompt", {
        sessionId: s2.id,
        text: "background-work",
      });
      await callWsRpc(focusedClient, 11, "session.prompt", {
        sessionId: s1.id,
        text: "foreground-work",
      });

      await bothTurnsEnded;
      // Real delay kept on purpose: the server's 12ms coalesced flush runs on the platform clock in
      // another socket, and the focused client's assertions check for *absent* events.
      await new Promise((r) => setTimeout(r, 40));

      // Unfiltered client received s2's streaming deltas
      const unfilteredS2SessionEvents = unfilteredEvents.filter(
        (e) => e.topic === "session.event" && e.payload?.sessionId === s2.id,
      );
      expect(
        unfilteredS2SessionEvents.some(
          (e) => e.payload?.event?.type === "text.delta",
        ),
      ).toBe(true);

      // Focused client received ZERO streaming deltas / tool events / user_prompt / status.changed for unfocused s2,
      // while still receiving s2's `session.updated` and `turn.end`!
      const focusedS2SessionEvents = focusedEvents.filter(
        (e) => e.topic === "session.event" && e.payload?.sessionId === s2.id,
      );
      expect(
        focusedS2SessionEvents.map((e) => e.payload?.event?.type),
      ).toEqual(["turn.end"]);
      expect(
        focusedEvents.some(
          (e) =>
            (e.topic === "status.changed" || e.topic === "session.user_prompt") &&
            e.payload?.sessionId === s2.id,
        ),
      ).toBe(false);
      expect(
        focusedEvents.some(
          (e) => e.topic === "session.updated" && e.payload?.id === s2.id,
        ),
      ).toBe(true);

      // Focused client received s1's full stream AND >64KB tool.end output was safely truncated over WS
      const focusedS1ToolEnd = focusedEvents.find(
        (e) =>
          e.topic === "session.event" &&
          e.payload?.sessionId === s1.id &&
          e.payload?.event?.type === "tool.end",
      );
      expect(focusedS1ToolEnd).toBeDefined();
      const wsToolOutput = focusedS1ToolEnd!.payload.event.output as string;
      expect(wsToolOutput.length).toBeLessThan(66_000);
      expect(wsToolOutput).toContain("[truncated ");
    } finally {
      focusedClient.close();
      unfilteredClient.close();
      await core.dispose();
      if (prevHome === undefined) {
        delete process.env.MIRA_HOME;
      } else {
        process.env.MIRA_HOME = prevHome;
      }
      await rm(tempHome, { recursive: true, force: true });
    }
  });
});
