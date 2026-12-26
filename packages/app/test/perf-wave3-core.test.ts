import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionRef,
} from "@mira/runtime-api";
import type { SecretaryDispatchRecord } from "@mira/store-api";
import type { StatusSnapshot } from "@mira/ui-api";
import { describe, expect, it, vi } from "vitest";
import { AttentionService } from "../src/attention/attention-service.ts";
import type { GitService } from "../src/git-service.ts";
import {
  AgentService,
  CoreRpcRouter,
  DEFAULT_TEAM_PARITY_CONFIG,
  MiraConfigStore,
  ModelService,
  RoleRegistry,
  SessionService,
  STATUS_CHANGED_TOPIC,
} from "../src/index.ts";
import type { DispatchService } from "../src/secretary/dispatch-service.ts";
import { ReportBridge } from "../src/secretary/report-bridge.ts";
import type { SessionInboxService } from "../src/session-inbox.ts";
import type { SessionSummary } from "../src/session-service.ts";

function makeStubRuntime(
  id: string,
  onPrompt?: (sessionId: string) => Promise<void>,
): AgentRuntime {
  const caps: RuntimeCapabilities = {
    subagents: true,
    sessionResume: true,
    thinkingStream: true,
    approvalCallback: true,
    mcp: false,
    modelSwitching: true,
    modelProviders: false,
    costTracking: true,
    rewind: "none",
    steer: false,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
  };
  let seq = 0;
  const makeSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    async *prompt(): AsyncIterable<RuntimeEvent> {
      if (onPrompt) {
        await onPrompt(ref.sessionId);
      }
      yield { type: "text.delta", text: "ok" };
      yield { type: "turn.end", reason: "done" };
    },
    async abort(): Promise<void> {},
    async setModel(): Promise<void> {},
    async respond(): Promise<void> {},
    async dispose(): Promise<void> {},
  });
  return {
    id,
    capabilities: () => caps,
    describe: () => ({ id, label: id, source: "bundled", state: "ready" }),
    createSession: async () => makeSession({ runtimeId: id, sessionId: `rt_${++seq}` }),
    resumeSession: async (ref) => makeSession(ref),
    listModels: async () => [],
    supportedApis: () => [],
  };
}

describe("Wave 3 Core 100x multi-session & subagent hotpath guards", () => {
  it("StatusService preserves 4s gitCache across routine session.updated ticks and scopes agent.updated to parentSessionId", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-perf543-status-"));
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-perf543-cfg-"));
    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));
    const kernel = createKernel();

    kernel.contributions.add(RUNTIME_POINT, makeStubRuntime("rt-stub"), "core");

    const models = new ModelService(kernel, { configStore });
    const router = new CoreRpcRouter(kernel, undefined, models);
    const gitStatusSpy = vi.spyOn(router.git as GitService, "status");

    const s1 = await router.sessions.createSession({ cwd: dir });
    const s2 = await router.sessions.createSession({ cwd: dir });
    const child = await router.sessions.createSession({
      cwd: dir,
      metadata: { parentSessionId: s1.id, isSubagent: true },
    });

    // Watch only s1 via explicit status.get
    await router.status.getSnapshot(s1.id);
    const baselineGitCalls = gitStatusSpy.mock.calls.length;
    const listSessionsSpy = vi.spyOn(router.sessions, "listSessions");

    const emittedSessionIds: string[] = [];
    const unsub = kernel.events.on(STATUS_CHANGED_TOPIC, (raw) => {
      emittedSessionIds.push((raw as StatusSnapshot).sessionId);
    });

    // 1. Emit 10 routine running session.updated ticks on s1 with identical cwd/worktree:
    //    gitCache must NOT be invalidated on every tool.start/tool.end tick.
    const summary1 = router.sessions.getSession(s1.id)!;
    for (let i = 0; i < 10; i++) {
      kernel.events.emit("session.updated", {
        ...summary1,
        status: "running",
      });
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(gitStatusSpy.mock.calls.length).toBe(baselineGitCalls);

    // 2. Emit 10 agent.updated events and child session.updated:
    //    must NOT call listSessions() and must NOT emit status.changed for unwatched child or s2.
    listSessionsSpy.mockClear();
    emittedSessionIds.length = 0;
    const childSummary = router.sessions.getSession(child.id)!;
    for (let i = 0; i < 10; i++) {
      kernel.events.emit("agent.updated", {
        id: "ag_1",
        parentSessionId: s1.id,
        status: "running",
      });
      kernel.events.emit("session.updated", {
        ...childSummary,
        status: "running",
      });
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(listSessionsSpy).not.toHaveBeenCalled();
    expect(emittedSessionIds).not.toContain(child.id);
    expect(emittedSessionIds).not.toContain(s2.id);

    unsub();
    router.status.dispose();
    await router.sessions.disposeAll();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  it("AttentionService stays at 0 Hz during healthy running session/subagent heartbeats and avoids full listSessions scans", async () => {
    const kernel = createKernel();
    const listSessionsSpy = vi.fn(() => []);
    const listAttentionCandidatesSpy = vi.fn(() => []);
    const listBlockersSpy = vi.fn(async () => []);
    const listRunsSpy = vi.fn(async () => []);

    const svc = new AttentionService({
      kernel,
      sessions: {
        listSessions: listSessionsSpy,
        listAttentionSessionCandidates: listAttentionCandidatesSpy,
        getAttentionSessionMeta: () => undefined,
        getSessionVisibilityFast: () => ({ hidden: false }),
        listPendingApprovals: () => [],
      } as unknown as SessionService,
      agents: {
        listAgents: () => [],
        listAttentionCandidates: () => [],
      } as unknown as AgentService,
      automations: {
        list: () => [],
        listRuns: listRunsSpy,
      } as never,
      unattended: {
        listBlockers: listBlockersSpy,
      } as never,
    });

    await svc.refreshAndEmit();
    expect(listSessionsSpy).not.toHaveBeenCalled();
    listAttentionCandidatesSpy.mockClear();
    listBlockersSpy.mockClear();

    for (let i = 0; i < 30; i++) {
      kernel.events.emit("agent.updated", {
        id: `agent_${i % 9}`,
        parentSessionId: "root_1",
        status: "running",
        stalled: false,
      });
      kernel.events.emit("session.updated", {
        id: `root_${i % 5}`,
        status: "running",
        archived: false,
      } satisfies Partial<SessionSummary>);
      kernel.events.emit("session.updated", {
        id: `child_${i % 9}`,
        parentSessionId: "root_1",
        status: "idle",
      } satisfies Partial<SessionSummary>);
    }

    await new Promise((r) => setTimeout(r, 90));
    expect(listAttentionCandidatesSpy).toHaveBeenCalledTimes(0);
    expect(listBlockersSpy).toHaveBeenCalledTimes(0);

    // A genuinely failed subagent triggers refresh and reuses cached unattended blockers
    kernel.events.emit("agent.updated", {
      id: "agent_fail",
      parentSessionId: "root_1",
      status: "failed",
    });
    await new Promise((r) => setTimeout(r, 90));
    expect(listAttentionCandidatesSpy).toHaveBeenCalledTimes(1);
    expect(listBlockersSpy).toHaveBeenCalledTimes(0);

    svc.dispose();
  });

  it("ReportBridge caches non-dispatched sessions in O(1) to eliminate repeated SQLite lookups", async () => {
    const kernel = createKernel();
    const dispatches = new Map<string, SecretaryDispatchRecord>();
    const getDispatchSpy = vi.fn(async (sid: string) => dispatches.get(sid) ?? null);

    const bridge = new ReportBridge({
      kernel,
      sessions: {
        getSession: (sid: string) => ({
          id: sid,
          cwd: "/tmp",
          status: "running",
          createdAt: 1000,
        }),
        listPendingApprovals: () => [],
      } as unknown as SessionService,
      inbox: {} as SessionInboxService,
      unattended: { listBlockers: async () => [] } as never,
      notifications: {} as never,
      dispatch: {
        getStore: () => ({
          getDispatch: getDispatchSpy,
          listDispatches: async () => [],
        }),
        hasPendingUserGate: () => ({ blocked: false, pendingApprovals: 0, pendingAsks: 0 }),
      } as unknown as DispatchService,
      resolveTargetSecretarySessionId: async () => null,
      stallPollIntervalMs: 0,
    });

    kernel.events.emit("session.updated", { id: "s_normal", status: "running" });
    await new Promise((r) => setTimeout(r, 60));
    expect(getDispatchSpy).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 20; i++) {
      kernel.events.emit("session.updated", { id: "s_normal", status: "running" });
    }
    kernel.events.emit("session.updated", {
      id: "s_child",
      parentSessionId: "s_normal",
      status: "running",
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(getDispatchSpy).toHaveBeenCalledTimes(1);

    kernel.events.emit("secretary.dispatch.created", { sessionId: "s_normal" });
    kernel.events.emit("session.updated", { id: "s_normal", status: "running" });
    await new Promise((r) => setTimeout(r, 60));
    expect(getDispatchSpy).toHaveBeenCalledTimes(2);

    bridge.dispose();
  });

  it("AgentService allocates queued subagent slots via work-conserving round-robin across root sessions", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-perf543-rr-"));
    const kernel = createKernel();
    const gates = new Map<string, () => void>();
    const startedOrder: string[] = [];

    const rt = makeStubRuntime("rt-rr", async (sid) => {
      startedOrder.push(sid);
      await new Promise<void>((resolve) => {
        gates.set(sid, resolve);
      });
    });
    kernel.services.register("runtime", rt);
    const sessions = new SessionService(kernel);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 2,
        autoIsolate: false,
        yieldReminderMax: 0,
      }),
    });

    const rootA = await sessions.createSession({ cwd: dir });
    const rootB = await sessions.createSession({ cwd: dir });

    // Session A spawns 4 non-blocking agents (2 start immediately, 2 queue)
    const batchA = await agents.spawn({
      parentSessionId: rootA.id,
      tasks: [
        { agent: "scout", name: "a1", task: "t1" },
        { agent: "scout", name: "a2", task: "t2" },
        { agent: "scout", name: "a3", task: "t3" },
        { agent: "scout", name: "a4", task: "t4" },
      ],
    });
    for (let i = 0; i < 40 && gates.size < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(gates.size).toBe(2);

    // Session B now queues 1 agent while Session A still has a3 and a4 queued
    const batchB = await agents.spawn({
      parentSessionId: rootB.id,
      tasks: [{ agent: "scout", name: "b1", task: "tb1" }],
    });
    expect(batchB.agents[0]?.status).toBe("queued");

    // Release 1 running agent from Session A -> Session B (0 active) wins the slot before a3/a4 (1 active)!
    const firstRuntimeSid = startedOrder[0]!;
    gates.get(firstRuntimeSid)?.();
    gates.delete(firstRuntimeSid);

    for (
      let i = 0;
      i < 60 && agents.findAgent(batchB.agents[0]!.id)?.status === "queued";
      i++
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(agents.findAgent(batchB.agents[0]!.id)?.status).toBe("running");
    expect(agents.findAgent(batchA.agents[2]!.id)?.status).toBe("queued");

    for (let round = 0; round < 10; round++) {
      for (const release of gates.values()) release();
      gates.clear();
      await new Promise((r) => setTimeout(r, 20));
    }
    agents.dispose();
    await sessions.disposeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
