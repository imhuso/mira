import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createKernel, type Kernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type {
  AgentQuery,
  AgentRecord,
  EventAppendInput,
  EventQuery,
  InboxInsertInput,
  InboxRecord,
  Store,
  StoredEvent,
} from "@mira/store-api";
import {
  APPROVAL_GRANT_KV_PREFIX,
  HELD_APPROVAL_KV_PREFIX,
} from "../src/agent-scheduler.ts";
import {
  AgentService,
  CoreRpcRouter,
  DEFAULT_TEAM_PARITY_CONFIG,
  MiraConfigStore,
  RoleRegistry,
  SessionInboxService,
  SessionService,
} from "../src/index.ts";

interface SnapshottableStore extends Store {
  snapshot(): SnapshottableStore;
  waitForAgent(
    id: string,
    predicate: (rec: AgentRecord | undefined) => boolean,
  ): Promise<AgentRecord>;
  waitForInbox(
    sessionId: string,
    predicate: (rows: readonly InboxRecord[]) => boolean,
  ): Promise<readonly InboxRecord[]>;
}

function deepClone<T>(value: T): T {
  return structuredClone(value);
}

function createSnapshottableStore(initial?: {
  kv?: Map<string, unknown>;
  events?: StoredEvent[];
  inbox?: InboxRecord[];
  agents?: Map<string, AgentRecord>;
  seq?: number;
  inboxSeq?: number;
}): SnapshottableStore {
  const kvMap = new Map<string, unknown>(
    initial?.kv ? [...initial.kv.entries()].map(([k, v]) => [k, deepClone(v)]) : [],
  );
  const events: StoredEvent[] = initial?.events ? deepClone(initial.events) : [];
  const inboxRows: InboxRecord[] = initial?.inbox ? deepClone(initial.inbox) : [];
  const agentsMap = new Map<string, AgentRecord>(
    initial?.agents
      ? [...initial.agents.entries()].map(([k, v]) => [k, deepClone(v)])
      : [],
  );
  let seq = initial?.seq ?? events.length;
  let inboxSeq = initial?.inboxSeq ?? inboxRows.length;
  const agentListeners = new Set<() => void>();
  const inboxListeners = new Set<() => void>();

  return {
    snapshot(): SnapshottableStore {
      return createSnapshottableStore({
        kv: kvMap,
        events,
        inbox: inboxRows,
        agents: agentsMap,
        seq,
        inboxSeq,
      });
    },
    waitForAgent(
      id: string,
      predicate: (rec: AgentRecord | undefined) => boolean,
    ): Promise<AgentRecord> {
      const cur = agentsMap.get(id);
      if (predicate(cur)) return Promise.resolve(deepClone(cur!));
      return new Promise<AgentRecord>((resolve) => {
        const check = () => {
          const next = agentsMap.get(id);
          if (predicate(next)) {
            agentListeners.delete(check);
            resolve(deepClone(next!));
          }
        };
        agentListeners.add(check);
      });
    },
    waitForInbox(
      sessionId: string,
      predicate: (rows: readonly InboxRecord[]) => boolean,
    ): Promise<readonly InboxRecord[]> {
      const snap = () => inboxRows.filter((r) => r.sessionId === sessionId);
      const cur = snap();
      if (predicate(cur)) return Promise.resolve(deepClone(cur));
      return new Promise<readonly InboxRecord[]>((resolve) => {
        const check = () => {
          const next = snap();
          if (predicate(next)) {
            inboxListeners.delete(check);
            resolve(deepClone(next));
          }
        };
        inboxListeners.add(check);
      });
    },
    kv: {
      async get<T>(k: string) {
        const v = kvMap.get(k);
        return v === undefined ? undefined : (deepClone(v) as T);
      },
      async set<T>(k: string, v: T) {
        kvMap.set(k, deepClone(v));
      },
      async delete(k: string) {
        return kvMap.delete(k);
      },
      async list(prefix?: string) {
        return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      },
      async listEntries<T>(prefix?: string) {
        return [...kvMap.entries()]
          .filter(([k]) => !prefix || k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => ({ key, value: deepClone(value) as T }));
      },
    },
    events: {
      async append<T>(input: EventAppendInput<T>): Promise<StoredEvent<T>> {
        const rec: StoredEvent<T> = {
          seq: ++seq,
          id: input.id ?? `ev_${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: deepClone(input.payload),
        };
        events.push(rec);
        return deepClone(rec);
      },
      async read<T>(query?: EventQuery): Promise<readonly StoredEvent<T>[]> {
        let filtered = events.filter((e) => {
          if (query?.streamId && e.streamId !== query.streamId) return false;
          if (query?.type && e.type !== query.type) return false;
          if (query?.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          return true;
        });
        if (query?.order === "desc") {
          filtered = [...filtered].reverse();
        }
        if (query?.limit !== undefined && query.limit > 0) {
          filtered = filtered.slice(0, query.limit);
        }
        return deepClone(filtered) as StoredEvent<T>[];
      },
      async deleteFromSeq() {
        return 0;
      },
    },
    inbox: {
      async insert(item: InboxInsertInput): Promise<InboxRecord> {
        const rec: InboxRecord = {
          id: item.id ?? `inb_${++inboxSeq}`,
          sessionId: item.sessionId,
          kind: item.kind,
          sourceId: item.sourceId,
          payload: deepClone(item.payload),
          createdAt: item.createdAt ?? Date.now(),
          attempt: 0,
        };
        inboxRows.push(rec);
        for (const fn of [...inboxListeners]) fn();
        return deepClone(rec);
      },
      async list(sessionId: string, options?: { readonly includeDelivered?: boolean }) {
        return deepClone(
          inboxRows.filter(
            (r) =>
              r.sessionId === sessionId &&
              (options?.includeDelivered || r.deliveredAt === undefined),
          ),
        );
      },
      async listAllPending() {
        return deepClone(inboxRows.filter((r) => r.deliveredAt === undefined));
      },
      async markDelivered(ids: readonly string[], deliveredAt = Date.now()) {
        const set = new Set(ids);
        let n = 0;
        for (let i = 0; i < inboxRows.length; i++) {
          if (set.has(inboxRows[i]!.id) && inboxRows[i]!.deliveredAt === undefined) {
            inboxRows[i] = { ...inboxRows[i]!, deliveredAt };
            n++;
          }
        }
        if (n > 0) {
          for (const fn of [...inboxListeners]) fn();
        }
        return n;
      },
      async incrementAttempt() {},
      async clear() {
        return 0;
      },
    },
    agents: {
      async upsert(r: AgentRecord) {
        agentsMap.set(r.id, deepClone(r));
        for (const fn of [...agentListeners]) fn();
      },
      async get(id: string) {
        const r = agentsMap.get(id);
        return r ? deepClone(r) : undefined;
      },
      async getByChildSessionId(cid: string) {
        for (const r of agentsMap.values()) {
          if (r.childSessionId === cid) return deepClone(r);
        }
        return undefined;
      },
      async list(query?: AgentQuery) {
        return deepClone(
          [...agentsMap.values()].filter((r) => {
            if (query?.parentSessionId && r.parentSessionId !== query.parentSessionId) {
              return false;
            }
            return true;
          }),
        );
      },
      async delete(id: string) {
        return agentsMap.delete(id);
      },
    },
    async close() {},
  };
}

function makeTestCapabilities() {
  const tools = [
    {
      name: "read",
      description: "Read file",
      inputSchema: {},
      toolClass: "read-only" as const,
      readOnlyHint: true,
      execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    },
    {
      name: "write",
      description: "Write file",
      inputSchema: {},
      toolClass: "workspace-write" as const,
      execute: async () => ({ content: [{ type: "text" as const, text: "written" }] }),
    },
    {
      name: "edit",
      description: "Edit file",
      inputSchema: {},
      toolClass: "workspace-write" as const,
      execute: async () => ({ content: [{ type: "text" as const, text: "edited" }] }),
    },
    {
      name: "yield",
      description: "Deliver subagent result",
      inputSchema: {},
      toolClass: "read-only" as const,
      readOnlyHint: true,
      execute: async () => ({ content: [{ type: "text" as const, text: "yielded" }] }),
    },
  ];
  return {
    resolveForSession: async () => ({
      mcpServers: [],
      skills: [],
      contextFiles: [],
      tools,
    }),
    buildSessionTools: async () => tools,
  };
}

function makeInspectableRuntime(options: {
  readonly holdChildIds?: boolean;
  readonly idPrefix?: string;
} = {}) {
  let seq = 0;
  const idPrefix = options.idPrefix ?? "rt_";
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const createdOpts = new Map<string, SessionOptions>();
  const resumedOpts = new Map<string, SessionOptions>();
  const promptWaiters = new Set<() => void>();
  const capabilities: RuntimeCapabilities = {
    subagents: true,
    sessionResume: true,
    resumeAfterFailure: true,
    thinkingStream: true,
    approvalCallback: true,
    mcp: true,
    modelSwitching: true,
    modelProviders: true,
    costTracking: false,
    rewind: "in-place",
    steer: true,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
  };

  const makeSession = (ref: SessionRef, opts?: SessionOptions): RuntimeSession => {
    let abortReject: ((err: Error) => void) | undefined;
    let aborted = false;
    const isSubagent = Boolean(opts?.metadata?.parentSessionId || opts?.metadata?.isSubagent);
    return {
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        prompts.push({ sessionId: ref.sessionId, text: input.text });
        for (const fn of [...promptWaiters]) fn();
        if (options.holdChildIds && isSubagent) {
          if (aborted) {
            throw new Error(`Session "${ref.sessionId}" is disposed`);
          }
          await new Promise<void>((_, reject) => {
            abortReject = reject;
          });
        }
        yield { type: "text.delta", text: "Completed work" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort() {
        aborted = true;
        abortReject?.(new Error(`Session "${ref.sessionId}" is disposed`));
        abortReject = undefined;
      },
      async setModel() {},
      async respond() {},
      async dispose() {},
    };
  };

  const runtime: AgentRuntime = {
    id: "pi",
    capabilities: () => capabilities,
    async createSession(opts: SessionOptions) {
      const sid = `${idPrefix}${++seq}`;
      createdOpts.set(sid, opts);
      return makeSession({ runtimeId: "pi", sessionId: sid, cwd: opts.cwd }, opts);
    },
    async resumeSession(ref: SessionRef, opts?: SessionOptions) {
      if (opts) resumedOpts.set(ref.sessionId, opts);
      return makeSession(ref, opts);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };

  const waitForPrompt = (
    predicate: (entry: { sessionId: string; text: string }) => boolean,
  ) => {
    const hit = prompts.find(predicate);
    if (hit) return Promise.resolve(hit);
    return new Promise<{ sessionId: string; text: string }>((resolve) => {
      const check = () => {
        const found = prompts.find(predicate);
        if (found) {
          promptWaiters.delete(check);
          resolve(found);
        }
      };
      promptWaiters.add(check);
    });
  };

  return { runtime, prompts, createdOpts, resumedOpts, waitForPrompt };
}

function createCoreInstance(
  store: SnapshottableStore,
  options: {
    readonly holdChildIds?: boolean;
    readonly idPrefix?: string;
    readonly debounce?: boolean;
    readonly maxConcurrent?: number;
  } = {},
) {
  const kernel = createKernel();
  kernel.services.register("store", store);
  const rt = makeInspectableRuntime({
    holdChildIds: options.holdChildIds,
    idPrefix: options.idPrefix,
  });
  kernel.services.register("runtime", rt.runtime);
  kernel.services.register("capabilities", makeTestCapabilities(), "test");
  const sessions = new SessionService(kernel, "runtime", {
    persistDebounceEnabled: options.debounce === true,
  });
  const roles = new RoleRegistry(kernel);
  const inbox = new SessionInboxService(kernel, sessions, {
    getConfig: () => ({
      userPromptFirst: true,
      steerWhileRunning: true,
      mergeWindowMs: 10,
      maxItemChars: 6000,
      pauseAfterUserAbort: true,
    }),
  });
  const agents = new AgentService(kernel, sessions, roles, inbox, {
    idleSweepIntervalMs: 0,
    getTeamConfig: () => ({
      ...DEFAULT_TEAM_PARITY_CONFIG,
      maxConcurrent: options.maxConcurrent ?? 4,
      yieldReminderMax: 0,
      restoreOnRestart: true,
    }),
  });
  kernel.services.register("agents", agents);
  return { kernel, rt, sessions, roles, inbox, agents };
}

function waitForAgentSettled(
  kernel: Kernel,
  agents: AgentService,
  agentId: string,
): Promise<AgentRecord> {
  const isSettled = (rec: AgentRecord | undefined): rec is AgentRecord =>
    Boolean(
      rec &&
        (rec.status === "idle" ||
          rec.status === "failed" ||
          rec.status === "aborted"),
    );
  const cur = agents.findAgent(agentId);
  if (isSettled(cur)) {
    return Promise.resolve(cur);
  }
  return new Promise<AgentRecord>((resolve) => {
    const off = kernel.events.on("agent.updated", () => {
      const next = agents.findAgent(agentId);
      if (isSettled(next)) {
        off();
        resolve(next);
      }
    });
    const recheck = agents.findAgent(agentId);
    if (isSettled(recheck)) {
      off();
      resolve(recheck);
    }
  });
}

describe("Core restart recovery for subagents", () => {
  it.each([true, false])("starts no work during a startup check (probe: %s)", async (probe) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-probe-"));
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, { holdChildIds: true, idPrefix: "rt1_", maxConcurrent: 1 });
    try {
      const parent = await core1.sessions.createSession({ cwd: dir });
      const { agents: spawned } = await core1.agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          { agent: "scout", name: "running", task: "Read README" },
          { agent: "scout", name: "queued", task: "Read LICENSE" },
        ],
      });
      expect(spawned.map((a) => a.status)).toEqual(["running", "queued"]);
      const store2 = store1.snapshot();
      await store2.inbox!.insert({
        sessionId: parent.id,
        kind: "system.notice",
        sourceId: "test",
        payload: { title: "Notice", body: "Wake up" },
      });

      const kernel = createKernel();
      const rt = makeInspectableRuntime({ idPrefix: "rt2_" });
      kernel.services.register("store", store2);
      kernel.services.register("runtime", rt.runtime);
      kernel.services.register("capabilities", makeTestCapabilities(), "test");
      kernel.services.register("config.mira", new MiraConfigStore(path.join(dir, "config.yml")), "core");
      const sessions = new SessionService(kernel);
      await sessions.hydrateFromStore();
      const router = new CoreRpcRouter(kernel, sessions, undefined, undefined, {
        headless: true,
        probe,
      });
      try {
        await router.waitForHydration();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(rt.prompts).toEqual([]);
        // The next real Core still finds the work to continue.
        for (const agent of spawned) {
          expect((await store2.agents!.get(agent.id))?.status).toBe(agent.status);
        }
        expect(await store2.inbox!.listAllPending()).toHaveLength(1);
      } finally {
        await router.dispose();
        await sessions.disposeAll();
      }
    } finally {
      core1.inbox.dispose();
      core1.agents.dispose();
      await core1.sessions.disposeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Case 1: SIGKILL within 300ms debounce window with never-prompted parent recovers child & preserves restrictions", async () => {
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, {
      holdChildIds: true,
      debounce: true,
      idPrefix: "rt1_",
    });

    try {
      const parent = await core1.sessions.createSession({ cwd: "/tmp" });
      core1.sessions.setPermissionMode(parent.id, "turbo");

      const { agents: spawned } = await core1.agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            agent: "scout",
            name: "fast-kill-scout",
            task: "Read README and report",
            permissionMode: "review",
          },
        ],
      });
      const agent = spawned[0]!;
      expect(agent.status).toBe("running");
      expect(agent.childSessionId).toBeDefined();

      // Snapshot store IMMEDIATELY inside the 300ms debounce window (true SIGKILL simulation)
      const store2 = store1.snapshot();

      // Boot Core 2 against the independent snapshot
      const core2 = createCoreInstance(store2, {
        holdChildIds: false,
        debounce: true,
        idPrefix: "rt2_",
      });
      try {
        await core2.sessions.hydrateFromStore();

        // Parent must be restored WITHOUT faking hasActivity
        const restoredParent = core2.sessions.getSession(parent.id);
        expect(restoredParent).toBeDefined();
        expect(restoredParent?.permissionMode).toBe("turbo");
        expect(
          (core2.sessions as unknown as { sessions: Map<string, { hasActivity: boolean }> })
            .sessions.get(parent.id)?.hasActivity,
        ).toBe(false);

        // Child must be restored with full metadata
        const restoredChild = core2.sessions.getSession(agent.childSessionId!);
        expect(restoredChild).toBeDefined();
        expect(restoredChild?.metadata).toMatchObject({
          agentId: agent.id,
          isSubagent: true,
          readOnly: true,
          permissionCeiling: "review",
        });
        expect(Array.isArray(restoredChild?.metadata?.allowedTools)).toBe(true);
        expect(restoredChild?.metadata?.allowedTools).toContain("read");

        await core2.agents.hydrateFromStore();
        const settled = await waitForAgentSettled(core2.kernel, core2.agents, agent.id);
        expect(settled.status).toBe("idle");

        // Verify resumed runtime session retained readOnly, permissionCeiling, allowedTools, yield tool, and NO write tools
        const resumedOpts =
          core2.rt.resumedOpts.get(agent.childSessionId!) ??
          core2.rt.createdOpts.get(agent.childSessionId!);
        expect(resumedOpts).toBeDefined();
        expect(resumedOpts?.metadata).toMatchObject({
          agentId: agent.id,
          isSubagent: true,
          readOnly: true,
          permissionCeiling: "review",
        });
        expect(resumedOpts?.metadata?.allowedTools).toEqual(
          restoredChild?.metadata?.allowedTools,
        );
        expect(resumedOpts?.permissionMode).toBe("review");
        const toolNames = (resumedOpts?.tools ?? []).map((t) => t.name);
        expect(toolNames).toContain("yield");
        expect(toolNames).toContain("read");
        expect(toolNames).not.toContain("write");
        expect(toolNames).not.toContain("edit");
      } finally {
        core2.inbox.dispose();
        core2.agents.dispose();
        await core2.sessions.disposeAll();
      }
    } finally {
      core1.inbox.dispose();
      core1.agents.dispose();
      await core1.sessions.disposeAll();
    }
  });

  it("Case 2: SIGKILL within 300ms debounce window with parent that has history preserves child restrictions (no insecure backfill)", async () => {
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, {
      holdChildIds: true,
      debounce: true,
      idPrefix: "rt1_",
    });

    try {
      const parent = await core1.sessions.createSession({ cwd: "/tmp" });
      core1.sessions.setPermissionMode(parent.id, "turbo");
      await core1.sessions.prompt(parent.id, { text: "Hello lead" });

      const { agents: spawned } = await core1.agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            agent: "scout",
            name: "hist-kill-scout",
            task: "Inspect files read-only",
            permissionMode: "review",
          },
        ],
      });
      const agent = spawned[0]!;
      expect(agent.status).toBe("running");

      // True SIGKILL snapshot inside 300ms debounce window
      const store2 = store1.snapshot();

      const core2 = createCoreInstance(store2, {
        holdChildIds: false,
        debounce: true,
        idPrefix: "rt2_",
      });
      try {
        await core2.sessions.hydrateFromStore();
        const restoredChild = core2.sessions.getSession(agent.childSessionId!);
        expect(restoredChild).toBeDefined();
        expect(restoredChild?.metadata).toMatchObject({
          agentId: agent.id,
          isSubagent: true,
          readOnly: true,
          permissionCeiling: "review",
        });
        expect(restoredChild?.permissionMode).toBe("review");

        await core2.agents.hydrateFromStore();
        const settled = await waitForAgentSettled(core2.kernel, core2.agents, agent.id);
        expect(settled.status).toBe("idle");

        const resumedOpts =
          core2.rt.resumedOpts.get(agent.childSessionId!) ??
          core2.rt.createdOpts.get(agent.childSessionId!);
        expect(resumedOpts?.metadata?.readOnly).toBe(true);
        expect(resumedOpts?.metadata?.permissionCeiling).toBe("review");
        expect(resumedOpts?.permissionMode).toBe("review");
        const toolNames = (resumedOpts?.tools ?? []).map((t) => t.name);
        expect(toolNames).toContain("yield");
        expect(toolNames).not.toContain("write");
        expect(toolNames).not.toContain("edit");
      } finally {
        core2.inbox.dispose();
        core2.agents.dispose();
        await core2.sessions.disposeAll();
      }
    } finally {
      core1.inbox.dispose();
      core1.agents.dispose();
      await core1.sessions.disposeAll();
    }
  });

  it("Case 3: SIGKILL after running past 300ms debounce flush recovers child and never-prompted parent", async () => {
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, {
      holdChildIds: true,
      debounce: true,
      idPrefix: "rt1_",
    });

    try {
      const parent = await core1.sessions.createSession({ cwd: "/tmp" });
      core1.sessions.setPermissionMode(parent.id, "turbo");

      const { agents: spawned } = await core1.agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            agent: "scout",
            name: "late-kill-scout",
            task: "Long read task",
            permissionMode: "auto",
          },
        ],
      });
      const agent = spawned[0]!;
      // Wait past the 300ms debounce window so running summary flushes
      await new Promise((r) => setTimeout(r, 380));

      const store2 = store1.snapshot();
      const core2 = createCoreInstance(store2, {
        holdChildIds: false,
        debounce: true,
        idPrefix: "rt2_",
      });
      try {
        await core2.sessions.hydrateFromStore();
        expect(core2.sessions.getSession(parent.id)).toBeDefined();
        const restoredChild = core2.sessions.getSession(agent.childSessionId!);
        expect(restoredChild?.metadata).toMatchObject({
          agentId: agent.id,
          isSubagent: true,
          readOnly: true,
          permissionCeiling: "auto",
        });

        await core2.agents.hydrateFromStore();
        const settled = await waitForAgentSettled(core2.kernel, core2.agents, agent.id);
        expect(settled.status).toBe("idle");
      } finally {
        core2.inbox.dispose();
        core2.agents.dispose();
        await core2.sessions.disposeAll();
      }
    } finally {
      core1.inbox.dispose();
      core1.agents.dispose();
      await core1.sessions.disposeAll();
    }
  });

  it("Case 4: Graceful shutdown (agents.dispose then sessions.disposeAll) recovers child & parent", async () => {
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, {
      holdChildIds: true,
      debounce: true,
      idPrefix: "rt1_",
    });

    const parent = await core1.sessions.createSession({ cwd: "/tmp" });
    core1.sessions.setPermissionMode(parent.id, "turbo");

    const { agents: spawned } = await core1.agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        {
          agent: "scout",
          name: "graceful-scout",
          task: "Graceful shutdown task",
          permissionMode: "review",
        },
      ],
    });
    const agent = spawned[0]!;

    core1.inbox.dispose();
    core1.agents.dispose();
    await core1.sessions.disposeAll();

    const store2 = store1.snapshot();
    const core2 = createCoreInstance(store2, {
      holdChildIds: false,
      debounce: true,
      idPrefix: "rt2_",
    });
    try {
      await core2.sessions.hydrateFromStore();
      expect(core2.sessions.getSession(parent.id)).toBeDefined();
      const restoredChild = core2.sessions.getSession(agent.childSessionId!);
      expect(restoredChild?.metadata).toMatchObject({
        agentId: agent.id,
        isSubagent: true,
        readOnly: true,
        permissionCeiling: "review",
      });

      await core2.agents.hydrateFromStore();
      const settled = await waitForAgentSettled(core2.kernel, core2.agents, agent.id);
      expect(settled.status).toBe("idle");
    } finally {
      core2.inbox.dispose();
      core2.agents.dispose();
      await core2.sessions.disposeAll();
    }
  });

  it("Case 5: Missing/backfilled child session fails safely, preserves assignment, blocks unsafe resume, and allows history + cold redispatch", async () => {
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, {
      holdChildIds: true,
      debounce: false,
      idPrefix: "rt1_",
    });

    const parent = await core1.sessions.createSession({ cwd: "/tmp" });
    await core1.sessions.prompt(parent.id, { text: "Lead prompt" });
    const { agents: spawned } = await core1.agents.spawn({
      parentSessionId: parent.id,
      context: "Shared context for task",
      tasks: [
        {
          agent: "scout",
          name: "degraded-scout",
          task: "Original task brief to preserve",
          solutionSpace: "Read-only investigation",
        },
      ],
    });
    const agent = spawned[0]!;
    const childId = agent.childSessionId!;

    // Snapshot and delete child KV summary to simulate missing child record (which hydrate backfills without metadata)
    const store2 = store1.snapshot();
    await store2.kv.delete(`session:${childId}`);

    core1.inbox.dispose();
    core1.agents.dispose();
    await core1.sessions.disposeAll();

    const core2 = createCoreInstance(store2, {
      holdChildIds: false,
      debounce: false,
      idPrefix: "rt2_",
    });
    try {
      await core2.sessions.hydrateFromStore();
      // Backfilled child session is still openable for history viewing
      expect(core2.sessions.getSession(childId)).toBeDefined();
      expect(await core2.sessions.getHistory(childId)).toBeDefined();

      await core2.agents.hydrateFromStore();
      const failed = core2.agents.findAgent(agent.id)!;
      expect(failed.status).toBe("failed");
      expect(failed.assignment).toBe("Original task brief to preserve");
      expect(failed.context).toBe("Shared context for task");
      expect(failed.solutionSpace).toBe("Read-only investigation");
      expect(failed.error).toContain(`mira agents redispatch ${agent.id}`);
      expect(failed.error?.toLowerCase()).toContain("partial");

      // Runtime MUST NOT have received any continuation prompt for the degraded child
      expect(core2.rt.prompts.filter((p) => p.sessionId === childId)).toHaveLength(0);

      // Parent MUST receive failure notification in inbox
      const inboxItems = await store2.waitForInbox(parent.id, (rows) =>
        rows.some((r) => r.kind === "agent.result" && r.sourceId === agent.id),
      );
      const failureItem = inboxItems.find(
        (r) => r.kind === "agent.result" && r.sourceId === agent.id,
      );
      expect(failureItem).toBeDefined();
      expect(String(failureItem?.payload?.body ?? "")).toContain(
        `mira agents redispatch ${agent.id}`,
      );

      // In-place recovery, model-switch continuation, message follow-up, and direct continue MUST be rejected
      expect(core2.agents.isAgentInPlaceRecoverable(failed)).toBe(false);
      await expect(
        core2.agents.redispatch(agent.id, { inPlace: true }),
      ).rejects.toThrow();
      await expect(
        core2.agents.switchModel(agent.id, "anthropic/claude-sonnet-4-5", {
          continueTurn: true,
        }),
      ).rejects.toThrow();
      await expect(
        core2.agents.message(agent.id, "Please continue"),
      ).rejects.toThrow();
      await expect(
        core2.sessions.continueSession(childId, { force: true }),
      ).rejects.toThrow();

      // Default cold redispatch starts a fresh agent with the original assignment
      const fresh = await core2.agents.redispatch(agent.id);
      expect(fresh.id).not.toBe(agent.id);
      expect(fresh.childSessionId).not.toBe(childId);
      expect(fresh.assignment).toBe("Original task brief to preserve");
      expect(fresh.context).toBe("Shared context for task");
    } finally {
      core2.inbox.dispose();
      core2.agents.dispose();
      await core2.sessions.disposeAll();
    }
  });

  it("Case 6: Empty draft session without teammates is still NOT persisted", async () => {
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, {
      holdChildIds: false,
      debounce: true,
      idPrefix: "rt1_",
    });
    const draft = await core1.sessions.createSession({ cwd: "/tmp" });
    core1.sessions.setPermissionMode(draft.id, "turbo");
    expect(await store1.kv.get(`session:${draft.id}`)).toBeUndefined();

    core1.inbox.dispose();
    core1.agents.dispose();
    await core1.sessions.disposeAll();

    const store2 = store1.snapshot();
    const core2 = createCoreInstance(store2, {
      holdChildIds: false,
      debounce: true,
      idPrefix: "rt2_",
    });
    try {
      await core2.sessions.hydrateFromStore();
      expect(core2.sessions.getSession(draft.id)).toBeUndefined();
    } finally {
      core2.inbox.dispose();
      core2.agents.dispose();
      await core2.sessions.disposeAll();
    }
  });

  it("Case 7: Legacy already-persisted backfilled child session (no metadata.agentId) is rejected across all resume & held-approval paths", async () => {
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, {
      holdChildIds: true,
      debounce: false,
      idPrefix: "rt1_",
    });

    const parent = await core1.sessions.createSession({ cwd: "/tmp" });
    await core1.sessions.prompt(parent.id, { text: "Lead prompt" });
    const { agents: spawned } = await core1.agents.spawn({
      parentSessionId: parent.id,
      context: "Legacy context",
      tasks: [
        {
          agent: "scout",
          name: "legacy-backfill-scout",
          task: "Legacy read-only task",
        },
        {
          agent: "scout",
          name: "held-approval-degraded-scout",
          task: "Held approval task",
        },
      ],
    });
    const legacyAgent = spawned[0]!;
    const heldAgent = spawned[1]!;
    const legacyChildId = legacyAgent.childSessionId!;
    const heldChildId = heldAgent.childSessionId!;

    const store2 = store1.snapshot();
    core1.inbox.dispose();
    core1.agents.dispose();
    await core1.sessions.disposeAll();

    // Simulate an older Mira version that backfilled & persisted child KV WITHOUT metadata/systemPrompt
    const oldChildSummary = (await store2.kv.get<Record<string, unknown>>(`session:${legacyChildId}`))!;
    const { metadata: _dropMeta, systemPrompt: _dropPrompt, systemPromptBlobKey: _dropBlob, ...stripped } =
      oldChildSummary;
    await store2.kv.set(`session:${legacyChildId}`, stripped);

    // Also simulate a waiting_approval agent with a persisted held approval whose child KV was stripped
    const oldHeldSummary = (await store2.kv.get<Record<string, unknown>>(`session:${heldChildId}`))!;
    const {
      metadata: _dropMeta2,
      systemPrompt: _dropPrompt2,
      systemPromptBlobKey: _dropBlob2,
      ...strippedHeld
    } = oldHeldSummary;
    await store2.kv.set(`session:${heldChildId}`, strippedHeld);
    const heldRec = (await store2.agents!.get(heldAgent.id))!;
    await store2.agents!.upsert({
      ...heldRec,
      status: "waiting_approval",
    });
    await store2.kv.set(`${HELD_APPROVAL_KV_PREFIX}${heldAgent.id}`, {
      agentId: heldAgent.id,
      childSessionId: heldChildId,
      parentSessionId: parent.id,
      requestId: "req_restart_1",
      action: "write",
      toolName: "write",
      args: { path: "/tmp/x" },
      argsExact: true,
      argsHash: "abc123",
      effectiveCwd: "/tmp",
      riskClassification: "standard",
      decision: { kind: "allow", scope: "once" },
      resolvedAt: Date.now(),
      state: "held",
    });

    const core2 = createCoreInstance(store2, {
      holdChildIds: false,
      debounce: false,
      idPrefix: "rt2_",
    });
    try {
      await core2.sessions.hydrateFromStore();
      await core2.agents.hydrateFromStore();

      // Both degraded agents MUST fail safely without running on runtime
      const failedLegacy = core2.agents.findAgent(legacyAgent.id)!;
      expect(failedLegacy.status).toBe("failed");
      expect(failedLegacy.assignment).toBe("Legacy read-only task");
      expect(failedLegacy.context).toBe("Legacy context");
      expect(failedLegacy.error).toContain("role and permission restrictions");
      expect(failedLegacy.error).toContain(`mira agents redispatch ${legacyAgent.id}`);
      expect(core2.agents.isAgentInPlaceRecoverable(failedLegacy)).toBe(false);
      expect(core2.rt.prompts.filter((p) => p.sessionId === legacyChildId)).toHaveLength(0);

      const failedHeld = await waitForAgentSettled(core2.kernel, core2.agents, heldAgent.id);
      expect(failedHeld.status).toBe("failed");
      expect(failedHeld.assignment).toBe("Held approval task");
      expect(failedHeld.error).toContain("role and permission restrictions");
      expect(failedHeld.error).toContain(`mira agents redispatch ${heldAgent.id}`);
      expect(core2.rt.prompts.filter((p) => p.sessionId === heldChildId)).toHaveLength(0);
      // Held approval and grant MUST be cleared
      expect(await store2.kv.get(`${HELD_APPROVAL_KV_PREFIX}${heldAgent.id}`)).toBeUndefined();
      expect(await store2.kv.get(`${APPROVAL_GRANT_KV_PREFIX}${heldAgent.id}`)).toBeUndefined();

      // History remains readable for both
      expect(core2.sessions.getSession(legacyChildId)).toBeDefined();
      expect(core2.sessions.getSession(heldChildId)).toBeDefined();
      await expect(core2.agents.message(legacyAgent.id, "try follow up")).rejects.toThrow();
      await expect(
        core2.sessions.continueSession(legacyChildId, { force: true }),
      ).rejects.toThrow();
    } finally {
      core2.inbox.dispose();
      core2.agents.dispose();
      await core2.sessions.disposeAll();
    }
  });

  it("Case 8: Queued + running agents on never-prompted parent both recover after SIGKILL within debounce window", async () => {
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, {
      holdChildIds: true,
      debounce: true,
      maxConcurrent: 1,
      idPrefix: "rt1_",
    });
    try {
      const parent = await core1.sessions.createSession({ cwd: "/tmp" });
      core1.sessions.setPermissionMode(parent.id, "turbo");
      const { agents: spawned } = await core1.agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          { agent: "scout", name: "slot-1", task: "Task 1" },
          { agent: "scout", name: "slot-2", task: "Task 2" },
        ],
      });
      expect(spawned[0]!.status).toBe("running");
      expect(spawned[1]!.status).toBe("queued");

      const store2 = store1.snapshot();
      const core2 = createCoreInstance(store2, {
        holdChildIds: false,
        debounce: true,
        maxConcurrent: 2,
        idPrefix: "rt2_",
      });
      try {
        await core2.sessions.hydrateFromStore();
        expect(core2.sessions.getSession(parent.id)).toBeDefined();
        await core2.agents.hydrateFromStore();
        const [a1, a2] = await Promise.all([
          waitForAgentSettled(core2.kernel, core2.agents, spawned[0]!.id),
          waitForAgentSettled(core2.kernel, core2.agents, spawned[1]!.id),
        ]);
        expect(a1.status).toBe("idle");
        expect(a2.status).toBe("idle");
      } finally {
        core2.inbox.dispose();
        core2.agents.dispose();
        await core2.sessions.disposeAll();
      }
    } finally {
      core1.inbox.dispose();
      core1.agents.dispose();
      await core1.sessions.disposeAll();
    }
  });

  it("Case 9: Restart-resume pre-turn failure (e.g. JSON Parse error) leaves agent aborted with aborted_restart and continuable in-place", async () => {
    const store1 = createSnapshottableStore();
    const core1 = createCoreInstance(store1, {
      holdChildIds: true,
      debounce: false,
      idPrefix: "rt1_",
    });
    try {
      const parent = await core1.sessions.createSession({ cwd: "/tmp" });
      await core1.sessions.prompt(parent.id, { text: "Lead prompt" });
      const { agents: spawned } = await core1.agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ agent: "scout", name: "restart-parse-err", task: "Continue after restart" }],
      });
      const agent = spawned[0]!;
      expect(agent.status).toBe("running");

      const store2 = store1.snapshot();
      const core2 = createCoreInstance(store2, {
        holdChildIds: false,
        debounce: false,
        idPrefix: "rt2_",
      });
      try {
        await core2.sessions.hydrateFromStore();
        const origPrompt = core2.sessions.prompt.bind(core2.sessions);
        let failedRestartOnce = false;
        core2.sessions.prompt = (async (sid, input, opts) => {
          if (!failedRestartOnce && opts?.noticeKind === "restart-resume") {
            failedRestartOnce = true;
            throw new SyntaxError("JSON Parse error: Unable to parse JSON string");
          }
          return origPrompt(sid, input, opts);
        }) as typeof core2.sessions.prompt;

        await core2.agents.hydrateFromStore();
        const settled = await waitForAgentSettled(core2.kernel, core2.agents, agent.id);
        expect(failedRestartOnce).toBe(true);
        expect(settled.status).toBe("aborted");
        expect(settled.reasonCode).toBe("aborted_restart");
        expect(settled.error).toBeUndefined();
        expect(settled.failureReason).toBeUndefined();
        expect(settled.lastActivity).toBe("Interrupted by Core restart");
        expect(settled.termination?.trigger).toBe("restart");

        // Lead can continue the interrupted agent in-place via message()
        const resumed = await core2.agents.message(
          agent.id,
          "Core restarted; please continue your work.",
          { parentSessionId: parent.id },
        );
        expect(resumed.status).toBe("running");
        expect(resumed.childSessionId).toBe(agent.childSessionId);
        const completed = await waitForAgentSettled(core2.kernel, core2.agents, agent.id);
        expect(completed.status).toBe("idle");
      } finally {
        core2.inbox.dispose();
        core2.agents.dispose();
        await core2.sessions.disposeAll();
      }
    } finally {
      core1.inbox.dispose();
      core1.agents.dispose();
      await core1.sessions.disposeAll();
    }
  });
});
