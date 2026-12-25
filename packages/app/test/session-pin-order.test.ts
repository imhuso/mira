import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeSession } from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import { describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  SESSION_UPDATED_TOPIC,
  type SessionService,
  type SessionSummary,
} from "../src/index.ts";

function createFakeRuntime(): AgentRuntime {
  let seq = 0;
  const make = (id: string, cwd: string): RuntimeSession => ({
    ref: { runtimeId: "fake-pin", sessionId: id, cwd },
    async *prompt() {
      yield { type: "text.delta", text: "ok" } as const;
      yield { type: "turn.end", reason: "done" } as const;
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });
  return {
    id: "fake-pin",
    supportedApis: () => [],
    capabilities: () => ({
      sessionResume: true,
      streaming: true,
      thinkingStream: false,
      toolCalls: true,
      approvalCallback: false,
      mcp: false,
      customTools: true,
      imageAttachments: false,
      permissionModes: ["default", "auto"],
      thinkingLevels: false,
      compaction: true,
      contextShake: true,
      contextUsage: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      subagents: false,
      modelSwitching: true,
      modelProviders: false,
      listModels: true,
      modelSwitchInTurn: false,
    }),
    async createSession(opts) {
      seq += 1;
      return make(`s_${seq}`, opts.cwd);
    },
    async resumeSession(ref) {
      return make(ref.sessionId, ref.cwd ?? "");
    },
    async listModels() {
      return [{ id: "test-model", provider: "test", name: "Test Model" }];
    },
  } as AgentRuntime;
}

function createMemoryStore(): { store: Store; kv: Map<string, unknown> } {
  const kv = new Map<string, unknown>();
  const store = {
    kv: {
      get: async (key: string) => kv.get(key),
      set: async (key: string, value: unknown) => {
        kv.set(key, structuredClone(value));
      },
      delete: async (key: string) => {
        kv.delete(key);
      },
      list: async (prefix?: string) => [...kv.keys()].filter((k) => !prefix || k.startsWith(prefix)),
    },
    events: {
      append: async () => ({ seq: 1, streamId: "s", topic: "t", timestamp: 0, payload: {} }),
      read: async () => [],
      tail: async () => [],
      deleteStream: async () => {},
    },
    close: async () => {},
  } as unknown as Store;
  return { store, kv };
}

function persisted(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    runtimeId: "fake-pin",
    cwd: "/tmp",
    status: "idle",
    title: id,
    model: { id: "test-model", provider: "test" },
    modelSource: "auto",
    thinkingSource: "settings",
    permissionMode: "default",
    permissionSource: "settings",
    createdAt: 100,
    activity: { state: "idle", since: 1, lastEventAt: 1 },
    ...overrides,
  };
}

async function boot(store: Store) {
  const kernel = createKernel();
  kernel.services.register("store", store, "test");
  kernel.services.register("runtime", createFakeRuntime(), "test");
  const router = new CoreRpcRouter(kernel);
  const sessions = kernel.services.get<SessionService>("sessions");
  await sessions.hydrateFromStore();
  const updated: string[] = [];
  kernel.events.on(SESSION_UPDATED_TOPIC, (e: unknown) => {
    updated.push(((e as { payload?: SessionSummary }).payload ?? (e as SessionSummary)).id);
  });
  /** Expected contract order, computed independently of the implementation. */
  const pinned = () =>
    sessions
      .listSessions({ includeArchived: true })
      .filter((s) => s.pinned && !s.parentSessionId)
      .sort(
        (a, b) =>
          (a.sortOrder ?? Number.NEGATIVE_INFINITY) - (b.sortOrder ?? Number.NEGATIVE_INFINITY) ||
          b.createdAt - a.createdAt ||
          a.id.localeCompare(b.id),
      )
      .map((s) => s.id);
  const order = (id: string) => sessions.getSession(id)?.sortOrder;
  const settle = () => new Promise((r) => setTimeout(r, 10));
  return { kernel, router, sessions, pinned, order, updated, settle };
}

async function seeded(entries: Record<string, unknown>[]) {
  const mem = createMemoryStore();
  for (const e of entries) mem.kv.set(`session:${e.id as string}`, e);
  return { ...mem, core: await boot(mem.store) };
}

describe("global pinned order", () => {
  it("keeps every existing pin after upgrade and drops manual order of unpinned threads", async () => {
    const { core } = await seeded([
      persisted("a0", { pinned: true, sortOrder: 0, cwd: "/tmp/a", createdAt: 1 }),
      persisted("b0", { pinned: true, sortOrder: 0, cwd: "/tmp/b", createdAt: 2 }),
      persisted("legacy", { pinned: true, createdAt: 3 }),
      persisted("loose", { sortOrder: 7 }),
      persisted("child", { parentSessionId: "a0", pinned: true, sortOrder: 4 }),
    ]);
    expect(core.pinned()).toEqual(["legacy", "b0", "a0"]);
    expect(core.order("loose")).toBeUndefined();
    expect(core.order("child")).toBeUndefined();
  });

  it("puts newly pinned threads first, normalizing missing or duplicate orders", async () => {
    const { core } = await seeded([
      persisted("a0", { pinned: true, sortOrder: 0, createdAt: 1 }),
      persisted("b0", { pinned: true, sortOrder: 0, createdAt: 2 }),
      persisted("legacy", { pinned: true, createdAt: 3 }),
      persisted("n1", { createdAt: 0 }),
      persisted("n2", { createdAt: 0 }),
    ]);
    await core.router.dispatch("session.update", { sessionId: "n1", pinned: true });
    expect(core.pinned()).toEqual(["n1", "legacy", "b0", "a0"]);
    expect(core.updated).toEqual(expect.arrayContaining(["n1", "legacy", "b0", "a0"]));
    core.updated.length = 0;
    await core.router.dispatch("session.update", { sessionId: "n2", pinned: true });
    expect(core.pinned()).toEqual(["n2", "n1", "legacy", "b0", "a0"]);
    // Orders are already unique: only the new pin changes.
    expect(core.updated).toEqual(["n2"]);
    // Pinning an already pinned thread never moves it.
    await core.router.dispatch("session.update", { sessionId: "a0", pinned: true });
    expect(core.pinned()).toEqual(["n2", "n1", "legacy", "b0", "a0"]);
  });

  it("honours an explicit sortOrder for pinned threads only", async () => {
    const { core } = await seeded([
      persisted("a", { pinned: true, sortOrder: 0 }),
      persisted("b", { pinned: true, sortOrder: 1 }),
      persisted("u"),
    ]);
    const ignored = (await core.router.dispatch("session.update", {
      sessionId: "u",
      sortOrder: 5,
    })) as SessionSummary;
    expect(ignored.sortOrder).toBeUndefined();
    await core.router.dispatch("session.update", { sessionId: "u", pinned: true, sortOrder: 0.5 });
    expect(core.pinned()).toEqual(["a", "u", "b"]);
    await core.router.dispatch("session.update", { sessionId: "a", sortOrder: 9 });
    expect(core.pinned()).toEqual(["u", "b", "a"]);
    const off = (await core.router.dispatch("session.update", {
      sessionId: "u",
      pinned: false,
      sortOrder: 3,
    })) as SessionSummary;
    expect(off.pinned).toBeUndefined();
    expect(off.sortOrder).toBeUndefined();
  });

  it("reorders across projects and keeps unmentioned pins in place without duplicate orders", async () => {
    const { core } = await seeded([
      persisted("a", { pinned: true, sortOrder: 0, cwd: "/tmp/a" }),
      persisted("hidden", { pinned: true, sortOrder: 1, archived: true }),
      persisted("b", { pinned: true, sortOrder: 2, cwd: "/tmp/b" }),
      persisted("c", { pinned: true, sortOrder: 3 }),
      persisted("n"),
      persisted("loose"),
    ]);
    await core.router.dispatch("session.reorder", {
      sessionIds: ["c", "a", "b"],
      movedSessionId: "c",
      pinned: true,
    });
    expect(core.pinned()).toEqual(["c", "a", "hidden", "b"]);
    const result = (await core.router.dispatch("session.reorder", {
      sessionIds: ["c", "a", "n", "b", "loose", "missing", "a"],
      movedSessionId: "n",
      pinned: true,
    })) as SessionSummary[];
    // The hidden pin keeps following "a", the pin it already sat behind.
    expect(core.pinned()).toEqual(["c", "a", "hidden", "n", "b"]);
    expect(core.order("loose")).toBeUndefined();
    const orders = core.pinned().map((id) => core.order(id));
    expect(new Set(orders).size).toBe(orders.length);
    // The caller learns the authoritative state of everything it mentioned.
    expect(result.map((s) => s.id)).toEqual(expect.arrayContaining(["c", "a", "n", "b", "loose"]));
  });

  it("unpins through reorder and leaves the others untouched", async () => {
    const { core } = await seeded([
      persisted("a", { pinned: true, sortOrder: 0 }),
      persisted("b", { pinned: true, sortOrder: 1 }),
    ]);
    await core.router.dispatch("session.reorder", {
      sessionIds: [],
      movedSessionId: "a",
      pinned: false,
    });
    expect(core.pinned()).toEqual(["b"]);
    expect(core.order("a")).toBeUndefined();
    expect(core.updated).toEqual(["a"]);
  });

  it("keeps pins and their order across activity and a Core restart", async () => {
    const { store, core } = await seeded([
      persisted("a", { pinned: true, sortOrder: 0, cwd: "/tmp" }),
      persisted("b", { pinned: true, sortOrder: 1, cwd: "/tmp" }),
      persisted("n"),
    ]);
    await core.router.dispatch("session.reorder", {
      sessionIds: ["b", "n", "a"],
      movedSessionId: "n",
      pinned: true,
    });
    await core.router.dispatch("session.prompt", { sessionId: "a", text: "hi", wait: true });
    expect(core.pinned()).toEqual(["b", "n", "a"]);
    await core.settle();
    const again = await boot(store);
    expect(again.pinned()).toEqual(["b", "n", "a"]);
  });
});
