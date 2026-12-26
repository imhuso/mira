import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelRef,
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
  AgentStore,
  HeavyTaskWaitInfo,
  KvStore,
  Store,
} from "@mira/store-api";
import {
  AGENT_UPDATED_TOPIC,
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  RoleRegistry,
  SessionInboxService,
  SessionService,
  TeamWatchService,
} from "../src/index.ts";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createInMemoryStore(): Store & {
  readonly agentMap: Map<string, AgentRecord>;
} {
  const kvMap = new Map<string, unknown>();
  const agentMap = new Map<string, AgentRecord>();
  const kv: KvStore = {
    async get<T = unknown>(key: string) {
      return kvMap.get(key) as T | undefined;
    },
    async set(key: string, value: unknown) {
      kvMap.set(key, structuredClone(value));
    },
    async delete(key: string) {
      return kvMap.delete(key);
    },
    async list(prefix = "") {
      return [...kvMap.keys()].filter((k) => k.startsWith(prefix));
    },
  };
  const agents: AgentStore = {
    async upsert(rec: AgentRecord) {
      agentMap.set(rec.id, structuredClone(rec));
    },
    async updateProgress(patch) {
      const existing = agentMap.get(patch.id);
      if (!existing) return false;
      agentMap.set(patch.id, {
        ...existing,
        requestCount: patch.requestCount,
        tokens: patch.tokens,
        cost: patch.cost,
        linesAdded: patch.linesAdded,
        linesRemoved: patch.linesRemoved,
        lastActivityAt: patch.lastActivityAt,
        ...(patch.lastActivity !== undefined ? { lastActivity: patch.lastActivity } : {}),
      });
      return true;
    },
    async get(id: string) {
      const r = agentMap.get(id);
      return r ? structuredClone(r) : undefined;
    },
    async getByChildSessionId(childSessionId: string) {
      for (const r of agentMap.values()) {
        if (r.childSessionId === childSessionId) return structuredClone(r);
      }
      return undefined;
    },
    async list(query?: AgentQuery) {
      const statuses = query?.status
        ? Array.isArray(query.status)
          ? new Set(query.status)
          : new Set([query.status])
        : undefined;
      return [...agentMap.values()]
        .filter((r) => {
          if (query?.parentSessionId && r.parentSessionId !== query.parentSessionId) {
            return false;
          }
          if (statuses && !statuses.has(r.status)) return false;
          return true;
        })
        .map((r) => structuredClone(r));
    },
    async delete(id: string) {
      return agentMap.delete(id);
    },
  };
  const events = {
    async append(ev: {
      readonly type: string;
      readonly payload: unknown;
      readonly streamId?: string;
      readonly id?: string;
      readonly timestamp?: number;
    }) {
      return {
        seq: 1,
        id: ev.id ?? "ev_1",
        type: ev.type,
        timestamp: ev.timestamp ?? Date.now(),
        ...(ev.streamId ? { streamId: ev.streamId } : {}),
        payload: ev.payload,
      };
    },
    async read() {
      return [];
    },
    async deleteFromSeq() {
      return 0;
    },
  };
  return {
    kv,
    agents,
    events,
    agentMap,
  } as unknown as Store & { readonly agentMap: Map<string, AgentRecord> };
}

const CAPS: RuntimeCapabilities = {
  subagents: false,
  sessionResume: true,
  thinkingStream: true,
  approvalCallback: true,
  mcp: false,
  modelSwitching: true,
  modelProviders: false,
  costTracking: false,
  rewind: "none",
  steer: false,
  listModels: false,
  modelSwitchInTurn: true,
  permissionModes: ["review", "default", "auto", "turbo"],
  inProcessTools: true,
  resumeAfterFailure: true,
};

function makeHoldRuntime() {
  let seq = 0;
  const releasers = new Map<string, () => void>();
  const startedSessions = new Set<string>();

  const runtime: AgentRuntime = {
    id: "fake-scale",
    capabilities: () => CAPS,
    supportedApis: () => [],
    async listModels() {
      return [];
    },
    async describe() {
      return { id: "fake-scale", label: "Fake Scale", source: "bundled", state: "ready" };
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      const id = `sess_${++seq}`;
      const ref: SessionRef = { runtimeId: "fake-scale", sessionId: id, cwd: opts.cwd };
      return {
        ref,
        prompt(_input: UserInput) {
          startedSessions.add(id);
          return (async function* (): AsyncIterable<RuntimeEvent> {
            await new Promise<void>((resolve) => {
              releasers.set(id, resolve);
            });
            yield { type: "text.delta", text: "done" };
            yield { type: "turn.end", reason: "done" };
          })();
        },
        async abort() {
          releasers.get(id)?.();
        },
        async setModel() {},
        async setThinkingLevel() {},
        async setPermissionMode() {},
        async respond() {},
        async dispose() {
          releasers.get(id)?.();
        },
      };
    },
    async resumeSession(ref: SessionRef, opts?: Partial<SessionOptions>) {
      return this.createSession({ cwd: opts?.cwd ?? ref.cwd ?? "/tmp" });
    },
    async dispose() {
      for (const r of releasers.values()) r();
      releasers.clear();
    },
  };

  return {
    runtime,
    startedSessions,
    releaseAll() {
      for (const r of [...releasers.values()]) r();
      releasers.clear();
    },
  };
}

describe("agent scale, rate-limit recovery, and heavy-task wait state", () => {
  it("runs 100 members across 10 projects without capacity queueing while keeping the event loop responsive", async () => {
    const kernel = createKernel();
    const store = createInMemoryStore();
    const rt = makeHoldRuntime();
    kernel.services.register("store", store);
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: null,
        yieldReminderMax: 0,
      }),
    });

    const projectDirs = Array.from({ length: 10 }, (_, idx) =>
      makeTempDir(`mira-scale-p${idx}-`),
    );
    const parents = await Promise.all(
      projectDirs.map((cwd) => sessions.createSession({ cwd })),
    );

    // Measure event-loop responsiveness during 100 simultaneous spawns
    let maxLoopLagMs = 0;
    let lastTick = performance.now();
    const probeIntervalMs = 25;
    const probe = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - probeIntervalMs;
      if (lag > maxLoopLagMs) maxLoopLagMs = lag;
      lastTick = now;
    }, probeIntervalMs);

    try {
      const batches = await Promise.all(
        parents.map((parent, pIdx) =>
          agents.spawn({
            parentSessionId: parent.id,
            tasks: Array.from({ length: 10 }, (_, tIdx) => ({
              agent: "scout",
              name: `p${pIdx}-m${tIdx}`,
              task: `Inspect task ${tIdx}`,
            })),
          }),
        ),
      );

      const allAgents = batches.flatMap((b) => b.agents);
      expect(allAgents).toHaveLength(100);

      // Every single member starts immediately without capacity queueing
      const listed = agents.listAgents();
      expect(listed).toHaveLength(100);
      expect(listed.every((a) => a.status === "running")).toBe(true);
      expect(listed.every((a) => a.queue === undefined)).toBe(true);
      expect(agents.getRunningCount()).toBe(100);

      // Generous bound so this never flakes even on an overloaded host, while
      // still catching catastrophic multi-second event-loop stalls.
      expect(maxLoopLagMs).toBeLessThan(2_500);
    } finally {
      clearInterval(probe);
      rt.releaseAll();
      agents.dispose();
    }
  }, 30_000);

  it("enforces explicit project cap even when global team.maxConcurrent is unlimited", async () => {
    const tmp = makeTempDir("mira-projcap-");
    const globalConfigPath = path.join(tmp, ".mira", "config.yml");
    const projCapped = makeTempDir("mira-projcap-a-");
    const projUnlimited = makeTempDir("mira-projcap-b-");
    fs.mkdirSync(path.join(projCapped, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(projCapped, ".mira", "config.yml"),
      "team:\n  maxConcurrent: 2\n",
      "utf8",
    );

    const kernel = createKernel();
    const store = createInMemoryStore();
    const rt = makeHoldRuntime();
    const layered = new LayeredConfigService({ globalConfigPath, homeDir: tmp });
    kernel.services.register("store", store);
    kernel.services.register("runtime", rt.runtime);
    kernel.services.register("config.layered", layered);

    const sessions = new SessionService(kernel);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: (cwd) => {
        const eff = layered.getEffectiveConfig(cwd).team.maxConcurrent;
        return {
          ...DEFAULT_TEAM_PARITY_CONFIG,
          maxConcurrent: eff === "unlimited" ? null : eff,
          yieldReminderMax: 0,
        };
      },
    });

    try {
      const parentA = await sessions.createSession({ cwd: projCapped });
      const parentB = await sessions.createSession({ cwd: projUnlimited });

      const batchA = await agents.spawn({
        parentSessionId: parentA.id,
        tasks: [
          { agent: "scout", name: "a1", task: "A1" },
          { agent: "scout", name: "a2", task: "A2" },
          { agent: "scout", name: "a3", task: "A3" },
        ],
      });
      const batchB = await agents.spawn({
        parentSessionId: parentB.id,
        tasks: [
          { agent: "scout", name: "b1", task: "B1" },
          { agent: "scout", name: "b2", task: "B2" },
          { agent: "scout", name: "b3", task: "B3" },
        ],
      });

      const aStatuses = batchA.agents.map((a) => agents.findAgent(a.id)?.status);
      const bStatuses = batchB.agents.map((a) => agents.findAgent(a.id)?.status);
      expect(aStatuses.filter((s) => s === "running")).toHaveLength(2);
      expect(aStatuses.filter((s) => s === "queued")).toHaveLength(1);
      const queuedA = batchA.agents.find((a) => agents.findAgent(a.id)?.status === "queued")!;
      expect(agents.findAgent(queuedA.id)?.queue?.reason).toBe("project_capacity");
      expect(agents.findAgent(queuedA.id)?.queue?.limit).toBe(2);

      // Unlimited project B starts all 3 without queueing
      expect(bStatuses).toEqual(["running", "running", "running"]);
    } finally {
      rt.releaseAll();
      agents.dispose();
    }
  });

  it("keeps member running on provider 429 rate limit (both turn.end error and thrown prompt) and completes via existing retry path", async () => {
    for (const mode of ["turn_end_error", "thrown_error"] as const) {
      const kernel = createKernel();
      const store = createInMemoryStore();
      let seq = 0;
      const attemptBySession = new Map<string, number>();
      const observedEvents: RuntimeEvent[] = [];

      const runtime: AgentRuntime = {
        id: `fake-rl-${mode}`,
        capabilities: () => CAPS,
        supportedApis: () => [],
        async listModels() {
          return [];
        },
        async describe() {
          return {
            id: `fake-rl-${mode}`,
            label: "Fake RL",
            source: "bundled",
            state: "ready",
          };
        },
        async createSession(opts: SessionOptions): Promise<RuntimeSession> {
          const id = `rl_${mode}_${++seq}`;
          const ref: SessionRef = {
            runtimeId: `fake-rl-${mode}`,
            sessionId: id,
            cwd: opts.cwd,
          };
          return {
            ref,
            prompt(_input: UserInput) {
              const attempt = (attemptBySession.get(id) ?? 0) + 1;
              attemptBySession.set(id, attempt);
              return (async function* (): AsyncIterable<RuntimeEvent> {
                if (attempt === 1) {
                  // Short retry-after hint so the real retry timer fires fast
                  const msg = "429 Too Many Requests: rate limit exceeded, retry after 0.05s";
                  if (mode === "thrown_error") {
                    throw new Error(msg);
                  }
                  yield { type: "turn.end", reason: "error", error: msg };
                  return;
                }
                yield { type: "text.delta", text: "recovered" };
                yield { type: "turn.end", reason: "done" };
              })();
            },
            async abort() {},
            async setModel(_m: ModelRef) {},
            async setThinkingLevel() {},
            async setPermissionMode() {},
            async respond() {},
            async dispose() {},
          };
        },
        async resumeSession(ref: SessionRef, opts?: Partial<SessionOptions>) {
          return this.createSession({ cwd: opts?.cwd ?? ref.cwd ?? "/tmp" });
        },
        async dispose() {},
      };

      kernel.services.register("store", store);
      kernel.services.register("runtime", runtime);
      kernel.events.on("session.event", (raw) => {
        const p = raw as { event?: RuntimeEvent };
        if (p?.event) observedEvents.push(p.event);
      });

      const sessions = new SessionService(kernel);
      const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          maxConcurrent: null,
          yieldReminderMax: 0,
        }),
      });

      const statusHistory: string[] = [];
      kernel.events.on<AgentRecord>(AGENT_UPDATED_TOPIC, (rec) => {
        statusHistory.push(rec.status);
      });

      try {
        const parent = await sessions.createSession({ cwd: makeTempDir("mira-rl-") });
        const batch = await agents.spawn({
          parentSessionId: parent.id,
          tasks: [{ agent: "scout", name: "rl-worker", task: "Check files" }],
        });
        const agentId = batch.agents[0]!.id;

        // Wait for retry continuation to finish
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const cur = agents.findAgent(agentId);
          if (cur?.status === "idle" || cur?.status === "failed") break;
          await new Promise((r) => setTimeout(r, 25));
        }

        const finalRec = agents.findAgent(agentId);
        expect(finalRec?.status).toBe("idle");
        expect(statusHistory).not.toContain("failed");
        expect(observedEvents.some((e) => e.type === "retry.start")).toBe(true);
      } finally {
        agents.dispose();
      }
    }
  });

  it("attaches computed heavyWait on heavyTasks.changed, never persists it, suppresses stall/silence/idle-expiry while waiting, and restarts the clock on wait end", async () => {
    const tmp = makeTempDir("mira-heavy-wait-");
    const globalConfigPath = path.join(tmp, ".mira", "config.yml");
    const repoDir = makeTempDir("mira-heavy-wait-repo-");

    const kernel = createKernel();
    const store = createInMemoryStore();
    const rt = makeHoldRuntime();
    const layered = new LayeredConfigService({ globalConfigPath, homeDir: tmp });
    kernel.services.register("store", store);
    kernel.services.register("runtime", rt.runtime);
    kernel.services.register("config.layered", layered);

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions);
    kernel.services.register("inbox", inbox);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: null,
        agentIdleTtlMs: 60_000,
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("agents", agents);
    const watch = new TeamWatchService(kernel, { sweepIntervalMs: 0 });

    const emittedUpdates: AgentRecord[] = [];
    const offUpdated = kernel.events.on<AgentRecord>(AGENT_UPDATED_TOPIC, (rec) => {
      emittedUpdates.push(rec);
    });

    try {
      const parent = await sessions.createSession({ cwd: repoDir });
      const batch = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ agent: "scout", name: "heavy-worker", task: "Run build" }],
      });
      const agentId = batch.agents[0]!.id;
      const runningRec = agents.findAgent(agentId)!;
      expect(runningRec.status).toBe("running");
      const childSessionId = runningRec.childSessionId!;
      emittedUpdates.length = 0;

      const wait1: HeavyTaskWaitInfo = {
        reason: "heavy_slot",
        since: Date.now() - 10_000,
        limit: 3,
        ahead: 1,
        holders: [
          {
            sessionId: "other-sess",
            sessionTitle: "Other",
            projectName: "proj",
            command: "bun run check",
            since: Date.now() - 20_000,
            pid: 12345,
          },
        ],
      };

      // 1. Emit heavyTasks.changed -> attaches computed heavyWait & emits agent.updated once
      kernel.events.emit("heavyTasks.changed", {
        enabled: true,
        limit: 3,
        holders: wait1.holders,
        waiting: [{ sessionId: childSessionId, command: "bun test", wait: wait1 }],
      });

      expect(emittedUpdates).toHaveLength(1);
      expect(emittedUpdates[0]?.heavyWait).toEqual(wait1);
      expect(agents.findAgent(agentId)?.heavyWait).toEqual(wait1);
      expect(agents.listAgents()[0]?.heavyWait).toEqual(wait1);

      // Never persisted in store
      expect(store.agentMap.get(agentId)?.heavyWait).toBeUndefined();

      // 2. Identical snapshot emits NO extra agent.updated
      kernel.events.emit("heavyTasks.changed", {
        enabled: true,
        limit: 3,
        holders: wait1.holders,
        waiting: [{ sessionId: childSessionId, command: "bun test", wait: wait1 }],
      });
      expect(emittedUpdates).toHaveLength(1);

      // 3. Position change (ahead 1 -> 0) emits agent.updated once
      const wait0: HeavyTaskWaitInfo = { ...wait1, ahead: 0 };
      kernel.events.emit("heavyTasks.changed", {
        enabled: true,
        limit: 3,
        holders: wait1.holders,
        waiting: [{ sessionId: childSessionId, command: "bun test", wait: wait0 }],
      });
      expect(emittedUpdates).toHaveLength(2);
      expect(emittedUpdates[1]?.heavyWait?.ahead).toBe(0);

      // 4. While waiting: NOT stalled, NOT idle-expired, NOT silent
      const farFuture = Date.now() + 60 * 60_000;
      const stallAlertsDuringWait = await watch.checkStalledAgents(farFuture);
      expect(stallAlertsDuringWait).toHaveLength(0);
      expect(agents.findAgent(agentId)?.stalled).toBeUndefined();

      const expiredDuringWait = await agents.sweepExpiredIdleAgents(farFuture);
      expect(expiredDuringWait).toHaveLength(0);

      const silenceDuringWait = await agents.checkSilenceWatch(parent.id);
      expect(silenceDuringWait.woken).toBe(false);

      // 5. Wait ends: clears heavyWait, emits agent.updated once, and restarts silence/stall clock
      const beforeEnd = Date.now();
      kernel.events.emit("heavyTasks.changed", {
        enabled: true,
        limit: 3,
        holders: [],
        waiting: [],
      });
      expect(emittedUpdates).toHaveLength(3);
      expect(emittedUpdates[2]?.heavyWait).toBeUndefined();
      expect(agents.findAgent(agentId)?.heavyWait).toBeUndefined();

      const afterEndRec = agents.findAgent(agentId)!;
      expect(afterEndRec.lastActivityAt).toBeGreaterThanOrEqual(beforeEnd);

      // 5 minutes after wait ends (< default 15 min stallMinutes): NOT stalled yet
      const fiveMinAfterEnd = afterEndRec.lastActivityAt + 5 * 60_000;
      expect(await watch.checkStalledAgents(fiveMinAfterEnd)).toHaveLength(0);
      expect(agents.findAgent(agentId)?.stalled).toBeUndefined();

      // 20 minutes after wait ends (>= 15 min stallMinutes): NOW stalls cleanly
      const twentyMinAfterEnd = afterEndRec.lastActivityAt + 20 * 60_000;
      const stallAlertsAfterEnd = await watch.checkStalledAgents(twentyMinAfterEnd);
      expect(stallAlertsAfterEnd).toHaveLength(1);
      expect(agents.findAgent(agentId)?.stalled).toBe(true);
    } finally {
      offUpdated();
      watch.dispose();
      rt.releaseAll();
      agents.dispose();
    }
  });
});
