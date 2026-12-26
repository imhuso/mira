import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import type { Store, StoredEvent } from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  HEAVY_TASKS_SERVICE_NAME,
  HeavyTaskService,
} from "../src/heavy-task-service.ts";
import { MiraConfigStore, SessionService } from "../src/index.ts";

function createMemoryStore(): Store {
  const kv = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  let seq = 0;
  return {
    kv: {
      async get<T>(key: string) {
        return kv.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        kv.set(key, value);
      },
      async delete(key: string) {
        return kv.delete(key);
      },
      async list(prefix = "") {
        return [...kv.keys()].filter((k) => k.startsWith(prefix));
      },
    },
    events: {
      async append<TPayload = unknown>(input: {
        readonly id?: string;
        readonly type: string;
        readonly timestamp?: number;
        readonly streamId?: string;
        readonly payload: TPayload;
      }): Promise<StoredEvent<TPayload>> {
        const stored: StoredEvent<TPayload> = {
          seq: ++seq,
          id: input.id ?? `ev-${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: input.payload,
        };
        events.push(stored);
        return stored;
      },
      async read<TPayload = unknown>(
        query: {
          readonly streamId?: string;
          readonly type?: string;
          readonly afterSeq?: number;
          readonly limit?: number;
        } = {},
      ): Promise<readonly StoredEvent<TPayload>[]> {
        return events.filter((e) => {
          if (query.streamId && e.streamId !== query.streamId) return false;
          if (query.type && e.type !== query.type) return false;
          if (query.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          return true;
        }) as readonly StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId, fromSeq) {
        let removed = 0;
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.streamId === streamId && events[i]!.seq >= fromSeq) {
            events.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
    },
    async close() {},
  };
}

function createHoldRuntime(): {
  runtime: AgentRuntime;
  releaseTurn: () => void;
} {
  let release!: () => void;
  const hold = new Promise<void>((r) => {
    release = r;
  });
  let seq = 0;
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
    thinkingStream: true,
    approvalCallback: true,
    mcp: false,
    modelSwitching: true,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["default", "auto", "turbo"],
  };
  const runtime: AgentRuntime = {
    id: "stub",
    capabilities: () => ({ ...caps }),
    async createSession(_opts: SessionOptions): Promise<RuntimeSession> {
      const sessionId = `rt-${++seq}`;
      return {
        ref: { runtimeId: "stub", sessionId },
        async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
          yield {
            type: "tool.start",
            id: "tc-1",
            name: "bash",
            input: { command: "bun test" },
          };
          await hold;
          yield { type: "tool.end", id: "tc-1", output: "" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {
          release();
        },
        async setModel() {},
        async setPermissionMode() {},
        async respond() {},
        async dispose() {
          release();
        },
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [];
    },
    supportedApis: () => ["openai-completions"],
  };
  return { runtime, releaseTurn: () => release() };
}

describe("SessionService.checkStalledSessions with heavy-task slot wait", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it("does not mark a root session stalled while waiting for a heavy slot and restarts the stall clock when the wait ends", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-heavy-stall-"));
    tempDirs.push(dir);
    const slotDir = path.join(dir, "slots");
    const cfgPath = path.join(dir, "config.json");

    const kernel = createKernel();
    const store = createMemoryStore();
    const configStore = new MiraConfigStore(cfgPath);
    const heavyTasks = new HeavyTaskService({
      kernel,
      slotDir,
      pollIntervalMs: 25,
      getConfig: () => ({ slots: 1 }),
    });
    const { runtime, releaseTurn } = createHoldRuntime();

    kernel.services.register("runtime", runtime);
    kernel.services.register("store", store);
    kernel.services.register("mira.config.store", configStore);
    kernel.services.register(HEAVY_TASKS_SERVICE_NAME, heavyTasks, "core");

    const sessions = new SessionService(kernel);
    const created = await sessions.createSession({ cwd: process.cwd() });

    // Occupy the single heavy slot so the root session's command queues behind it.
    const blocker = await heavyTasks.acquire({
      sessionId: "other-holder",
      command: "cargo build",
      cwd: process.cwd(),
    });

    const runningTurn = sessions.beginPrompt(created.id, { text: "run tests" });
    await new Promise((r) => setTimeout(r, 20));

    // Root session enters heavy-slot wait queue.
    const waitPromise = heavyTasks.acquire({
      sessionId: created.id,
      command: "bun test",
      cwd: process.cwd(),
    });
    expect(
      heavyTasks.snapshot().waiting.some((w) => w.sessionId === created.id),
    ).toBe(true);

    // 15 minutes pass while waiting for the heavy slot (default stallMinutes is 10).
    // Session MUST NOT be marked stalled.
    const tDuringWait = Date.now() + 15 * 60_000;
    const stalledDuringWait = sessions.checkStalledSessions(tDuringWait);
    expect(stalledDuringWait).not.toContain(created.id);
    expect(sessions.getSessionStatus(created.id).activity.state).not.toBe(
      "stalled",
    );

    // Slot frees -> wait ends.
    blocker.release();
    const acquiredLease = await waitPromise;
    expect(
      heavyTasks.snapshot().waiting.some((w) => w.sessionId === created.id),
    ).toBe(false);

    // 5 minutes after the wait ended (< 10m stallMinutes): still NOT stalled
    // because the stall clock restarted when the wait ended.
    const tAfterWaitShort = tDuringWait + 5 * 60_000;
    expect(sessions.checkStalledSessions(tAfterWaitShort)).not.toContain(
      created.id,
    );
    expect(sessions.getSessionStatus(created.id).activity.state).not.toBe(
      "stalled",
    );

    // 11 minutes after the wait ended (>= 10m stallMinutes) with no progress:
    // NOW marked stalled.
    const tAfterWaitLong = tDuringWait + 11 * 60_000;
    expect(sessions.checkStalledSessions(tAfterWaitLong)).toContain(created.id);
    expect(sessions.getSessionStatus(created.id).activity.state).toBe(
      "stalled",
    );

    acquiredLease.release();
    releaseTurn();
    await runningTurn;
    await sessions.disposeAll();
    heavyTasks.dispose();
  });
});
