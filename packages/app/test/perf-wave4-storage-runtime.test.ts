import * as os from "node:os";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeSession,
  SessionRef,
} from "@mira/runtime-api";
import type { StoredEvent, Store } from "@mira/store-api";
import { describe, expect, it, vi } from "vitest";
import { SessionService } from "../src/index.ts";

describe("Wave 4 startup hydration & idle runtime LRU bounds", () => {
  it("hydrateFromStore uses point stream probes instead of 240k-row listNonEmptyStreams full scan", async () => {
    const kvMap = new Map<string, unknown>([
      [
        "session:s_titled",
        {
          id: "s_titled",
          runtimeId: "stub",
          cwd: "/repo",
          title: "Titled Session",
          status: "idle",
          createdAt: 1000,
        },
      ],
      [
        "session:s_archived",
        {
          id: "s_archived",
          runtimeId: "stub",
          cwd: "/repo",
          archived: true,
          archivedAt: 2000,
          status: "idle",
          createdAt: 1000,
        },
      ],
    ]);
    const listNonEmptyStreamsSpy = vi.fn(async () => new Set<string>());
    let readEventsCalls = 0;

    const store: Store = {
      kv: {
        get: async <T>(k: string) => kvMap.get(k) as T | undefined,
        set: async (k, v) => {
          kvMap.set(k, v);
        },
        delete: async (k) => kvMap.delete(k),
        list: async (prefix = "") =>
          [...kvMap.keys()].filter((k) => k.startsWith(prefix)),
        listEntries: async <T>(prefix = "") =>
          [...kvMap.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([key, value]) => ({ key, value: value as T })),
      },
      events: {
        append: async (e) => ({
          seq: 1,
          id: "1",
          type: e.type,
          timestamp: Date.now(),
          payload: e.payload,
        }),
        read: async <TPayload = unknown>() => {
          readEventsCalls += 1;
          return [] as readonly StoredEvent<TPayload>[];
        },
        deleteFromSeq: async () => 0,
        listNonEmptyStreams: listNonEmptyStreamsSpy,
      },
      close: async () => {},
    };

    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    const sessions = new SessionService(kernel);
    await sessions.hydrateFromStore();

    expect(listNonEmptyStreamsSpy).not.toHaveBeenCalled();
    // Neither titled nor archived session needs an event_log point probe
    expect(readEventsCalls).toBe(0);
    await sessions.disposeAll();
  });

  it("caps concurrently backgroundHoldUntil-held idle root sessions via LRU eviction", async () => {
    const disposedRuntimeSids: string[] = [];
    const caps: RuntimeCapabilities = {
      subagents: false,
      sessionResume: true,
      thinkingStream: false,
      approvalCallback: false,
      mcp: false,
      modelSwitching: false,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      listModels: false,
      modelSwitchInTurn: false,
      permissionModes: ["default"],
    };
    let seq = 0;
    const futureHold = Date.now() + 30 * 60_000;
    const runtime: AgentRuntime = {
      id: "stub-lru",
      capabilities: () => caps,
      describe: () => ({
        id: "stub-lru",
        label: "Stub",
        source: "bundled",
        state: "ready",
      }),
      supportedApis: () => [],
      listModels: async () => [],
      createSession: async (opts): Promise<RuntimeSession> => {
        const ref: SessionRef = {
          runtimeId: "stub-lru",
          sessionId: `rt_${++seq}`,
          cwd: opts.cwd,
        };
        return {
          ref,
          async *prompt() {},
          async abort() {},
          async respond() {},
          async setModel() {},
          backgroundHoldUntil: () => futureHold,
          async dispose() {
            disposedRuntimeSids.push(ref.sessionId);
          },
        };
      },
      resumeSession: async () => {
        throw new Error("not used");
      },
    };

    const kernel = createKernel();
    kernel.services.register("runtime", runtime, "test");
    const sessions = new SessionService(kernel);

    try {
      const createdIds: string[] = [];
      for (let i = 0; i < 9; i++) {
        const s = await sessions.createSession({ cwd: os.tmpdir() });
        createdIds.push(s.id);
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(sessions.getWorkloadCounts().liveRuntimeSessions).toBe(9);

      const sweepNow = Date.now() + 5 * 60_000;
      const released = await sessions.sweepIdleRuntimeSessions(
        3 * 60_000,
        sweepNow,
        30_000,
        6,
      );
      // Keeps the 6 most recently touched idle held sessions and evicts the 3 oldest
      expect(released).toBe(3);
      expect(disposedRuntimeSids).toEqual(["rt_1", "rt_2", "rt_3"]);
      expect(sessions.getWorkloadCounts().liveRuntimeSessions).toBe(6);
    } finally {
      await sessions.disposeAll();
    }
  });
});
