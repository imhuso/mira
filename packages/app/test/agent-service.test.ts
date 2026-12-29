import { describe, expect, it, vi } from "vitest";
import { createKernel, type Kernel } from "@mira/kernel";
import type { AgentRecord } from "@mira/store-api";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  RoleRegistry,
  SessionInboxService,
  SessionService,
} from "../src/index.ts";

function makeControllableRuntime(
  capabilityOverrides?: Partial<RuntimeCapabilities>,
) {
  const gates = new Map<string, () => void>();
  const gateListeners = new Set<() => void>();
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const modelChanges: Array<{ sessionId: string; model: unknown }> = [];
  let seq = 0;

  const capabilities: RuntimeCapabilities = {
    subagents: true,
    sessionResume: true,
    thinkingStream: true,
    approvalCallback: true,
    mcp: true,
    modelSwitching: true,
    modelProviders: true,
    costTracking: true,
    rewind: "in-place",
    steer: true,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
    ...capabilityOverrides,
  };

  let holdTurns = false;
  let attemptYield = false;
  let failNext:
    | { readonly error: string; readonly failureReason?: import("@mira/runtime-api").RuntimeTurnFailureReason }
    | undefined;

  const makeSession = (ref: SessionRef): RuntimeSession => {
    const abortState = { aborted: false };
    return {
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        try {
          prompts.push({ sessionId: ref.sessionId, text: input.text });
          if (!abortState.aborted && holdTurns) {
            await new Promise<void>((resolve) => {
              gates.set(ref.sessionId, resolve);
              for (const fn of [...gateListeners]) fn();
            });
          }
          if (abortState.aborted) {
            yield { type: "turn.end", reason: "aborted" };
            return;
          }
          if (failNext) {
            const { error, failureReason } = failNext;
            failNext = undefined;
            yield {
              type: "turn.end",
              reason: "error",
              error,
              ...(failureReason ? { failureReason } : {}),
            };
            return;
          }
          yield {
            type: "usage",
            tokens: { inputTokens: 100, outputTokens: 50 },
            cost: 0.005,
          };
          if (attemptYield) {
            // A `yield` call the tool layer rejects (e.g. over budget): attempted, not received.
            yield { type: "tool.start", id: `y_${prompts.length}`, name: "yield", input: {} };
          }
          yield { type: "text.delta", text: `Done: ${input.text.slice(0, 40)}` };
          yield { type: "turn.end", reason: "done" };
        } finally {
          abortState.aborted = false;
        }
      },
      async abort(): Promise<void> {
        abortState.aborted = true;
        gates.get(ref.sessionId)?.();
        gates.delete(ref.sessionId);
      },
      async setModel(model): Promise<void> {
        modelChanges.push({ sessionId: ref.sessionId, model });
      },
      async respond(): Promise<void> {},
      async dispose(): Promise<void> {},
    };
  };

  const runtime: AgentRuntime = {
    id: "fake",
    capabilities: () => capabilities,
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      return makeSession({
        runtimeId: "fake",
        sessionId: `rt_${++seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };

  return {
    runtime,
    prompts,
    modelChanges,
    setHoldTurns(v: boolean) {
      holdTurns = v;
    },
    waitForGateCount(minCount: number): Promise<void> {
      if (gates.size >= minCount) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const check = () => {
          if (gates.size >= minCount) {
            gateListeners.delete(check);
            resolve();
          }
        };
        gateListeners.add(check);
      });
    },
    setAttemptYield(v: boolean) {
      attemptYield = v;
    },
    failNextTurn(
      error: string,
      failureReason?: import("@mira/runtime-api").RuntimeTurnFailureReason,
    ) {
      failNext = { error, ...(failureReason ? { failureReason } : {}) };
    },
    release(sessionId: string) {
      gates.get(sessionId)?.();
      gates.delete(sessionId);
    },
    releaseAll() {
      for (const fn of gates.values()) fn();
      gates.clear();
    },
  };
}

describe("subagent turn error with automatic model fallback", () => {
  it("keeps the agent running and completes it with the fallback continuation's result", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setHoldTurns(true);
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 0 }),
    });
    const parent = await sessions.createSession({ cwd: "/tmp" });
    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "任务一", task: "Inspect A" }],
    });
    const agentId = batch.agents[0]!.id;
    const childId = batch.agents[0]!.childSessionId!;
    await rt.waitForGateCount(1);
    // Unchecked cast: the child's role/model are internal session state with no public setter;
    // this simulates a child dispatched on a role model whose provider then hits a hard quota.
    const internals = sessions as unknown as {
      sessions: Map<string, { model?: unknown; modelRole?: string }>;
    };
    const managed = internals.sessions.get(childId)!;
    managed.model = { provider: "google-ai-ultra", id: "gemini-4-neon" };
    managed.modelRole = "team_coder";
    const backup = { provider: "magpie", id: "group/team-coder-medium" };
    kernel.services.register("models", {
      async resolveRoleFallbackCandidates() {
        return [{ spec: "magpie/group/team-coder-medium", model: backup }];
      },
    });
    rt.failNextTurn("429 You have exhausted your monthly quota.");
    rt.setHoldTurns(false);
    rt.release(childId);

    await agents.waitForFirst(parent.id, { agentIds: [agentId], timeoutSec: 30 });

    const rec = agents.findAgent(agentId);
    expect(rec?.status).toBe("idle");
    expect(rec?.error).toBeUndefined();
    expect(rt.prompts.filter((p) => p.sessionId === childId)).toHaveLength(2);
    expect(sessions.getSession(childId)?.model).toEqual(backup);
    agents.dispose();
  });

  it("moves a rate-limited (429) subagent to the backup model instead of backing off on it", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setHoldTurns(true);
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 0 }),
    });
    const parent = await sessions.createSession({ cwd: "/tmp" });
    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "任务一", task: "Inspect A" }],
    });
    const agentId = batch.agents[0]!.id;
    const childId = batch.agents[0]!.childSessionId!;
    await rt.waitForGateCount(1);
    // Unchecked cast: see the automatic-fallback case above.
    const internals = sessions as unknown as {
      sessions: Map<string, { model?: unknown; modelRole?: string }>;
    };
    const managed = internals.sessions.get(childId)!;
    managed.model = { provider: "google-ai-ultra", id: "gemini-4-neon" };
    managed.modelRole = "team_coder";
    const backup = { provider: "magpie", id: "group/team-coder-medium" };
    kernel.services.register("models", {
      async resolveRoleFallbackCandidates() {
        return [{ spec: "magpie/group/team-coder-medium", model: backup }];
      },
    });
    rt.failNextTurn("429 Too Many Requests");
    rt.setHoldTurns(false);
    rt.release(childId);

    await agents.waitForFirst(parent.id, { agentIds: [agentId], timeoutSec: 5 });

    const rec = agents.findAgent(agentId);
    expect(rec?.status).toBe("idle");
    expect(rec?.error).toBeUndefined();
    expect(rt.prompts.filter((p) => p.sessionId === childId)).toHaveLength(2);
    expect(sessions.getSession(childId)?.model).toEqual(backup);
    agents.dispose();
  });
});

function waitForAgentStatus(
  kernel: Kernel,
  agents: AgentService,
  agentId: string,
  expected: AgentRecord["status"],
): Promise<void> {
  if (agents.findAgent(agentId)?.status === expected) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = kernel.events.on("agent.updated", () => {
      if (agents.findAgent(agentId)?.status === expected) {
        off();
        resolve();
      }
    });
    if (agents.findAgent(agentId)?.status === expected) {
      off();
      resolve();
    }
  });
}

describe("AgentService (T3)", () => {
  it("maintenance sweep promotes queued agents when slots free up without an agent transition", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setHoldTurns(true);
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    let maxConcurrent = 1;
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent, yieldReminderMax: 0 }),
    });
    const parent = await sessions.createSession({ cwd: "/tmp" });
    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "scout", name: "任务一", task: "Inspect A" },
        { agent: "scout", name: "任务二", task: "Inspect B" },
      ],
    });
    expect(agents.findAgent(batch.agents[1]!.id)?.status).toBe("queued");

    maxConcurrent = 2;
    await agents.runMaintenanceSweep();
    expect(agents.findAgent(batch.agents[1]!.id)?.status).toBe("running");
    agents.dispose();
    rt.releaseAll();
  });

  it("explicit stop records an outcome reason", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setHoldTurns(true);
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 1, yieldReminderMax: 0 }),
    });
    const parent = await sessions.createSession({ cwd: "/tmp" });
    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "scout", name: "任务一", task: "Inspect A" },
        { agent: "scout", name: "任务二", task: "Inspect B" },
      ],
    });
    const stopped = await agents.stop(batch.agents[1]!.id);
    expect(stopped.reasonCode).toBe("aborted");
    expect(stopped.reasonText).toBeTruthy();
    const all = await agents.stopAll({ sessionId: parent.id });
    expect(all.agents[0]?.reasonCode).toBe("aborted");
    agents.dispose();
    rt.releaseAll();
  });

  it("enforces maxConcurrent queueing and FIFO promotion", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setHoldTurns(true);
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 5,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 2,
        yieldReminderMax: 0,
      }),
    });

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "scout", name: "任务一", task: "Inspect A" },
        { agent: "scout", name: "任务二", task: "Inspect B" },
        { agent: "scout", name: "任务三", task: "Inspect C" },
      ],
    });

    expect(batch.agents.length).toBe(3);
    expect(batch.agents[0]!.status).toBe("running");
    expect(batch.agents[1]!.status).toBe("running");
    expect(batch.agents[2]!.status).toBe("queued");

    await rt.waitForGateCount(2);

    // Release first agent -> third agent should be promoted to running
    rt.release(batch.agents[0]!.childSessionId!);
    await agents.waitForFirst(parent.id, { agentIds: [batch.agents[0]!.id], timeoutSec: 30 });
    await waitForAgentStatus(kernel, agents, batch.agents[2]!.id, "running");
    await rt.waitForGateCount(2);

    expect(agents.findAgent(batch.agents[0]!.id)?.status).toBe("idle");
    expect(agents.findAgent(batch.agents[2]!.id)?.status).toBe("running");

    // Release remaining
    rt.releaseAll();
    await Promise.all([
      agents.waitForFirst(parent.id, { agentIds: [batch.agents[1]!.id], timeoutSec: 30 }),
      agents.waitForFirst(parent.id, { agentIds: [batch.agents[2]!.id], timeoutSec: 30 }),
    ]);

    expect(agents.findAgent(batch.agents[1]!.id)?.status).toBe("idle");
    expect(agents.findAgent(batch.agents[2]!.id)?.status).toBe("idle");

    // Cost and tokens accumulated
    const costSummary = agents.getChildCostSummary(parent.id);
    expect(costSummary.tokens).toBe(450);
    expect(costSummary.cost).toBeCloseTo(0.015, 5);

    agents.dispose();
    inbox.dispose();
  });

  it("supports stop -> message (continue), kill (terminal), and idle TTL expiration", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setHoldTurns(true);
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        agentIdleTtlMs: 50,
        yieldReminderMax: 0,
      }),
    });

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "task", name: "编码-1", task: "Initial work" }],
    });
    const a1 = spawned[0]!;
    expect(a1.status).toBe("running");

    await rt.waitForGateCount(1);

    // Stop -> aborted (continuable)
    const stopped = await agents.stop(a1.id);
    expect(stopped.status).toBe("aborted");

    // Message on aborted -> resumes to running, increments continuationCount
    rt.setHoldTurns(false);
    const resumed = await agents.message(a1.id, "Continue with part 2");
    expect(resumed.status).toBe("running");
    expect(resumed.continuationCount).toBe(1);

    await agents.waitForFirst(parent.id, { agentIds: [a1.id], timeoutSec: 30 });
    expect(agents.findAgent(a1.id)?.status).toBe("idle");

    // Sweep after idle TTL -> expired (terminal)
    const expired = await agents.sweepExpiredIdleAgents(Date.now() + 1000);
    expect(expired.length).toBe(1);
    expect(agents.findAgent(a1.id)?.status).toBe("expired");

    // Cannot message expired agent
    await expect(agents.message(a1.id, "too late")).rejects.toThrow(/terminal state/i);

    // Spawn and kill -> terminal
    // Name held by an expired sibling: renamed with an explicit warning, never silently.
    const { agents: spawned2, warnings } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "task", name: "编码-1", task: "Duplicate name test" }],
    });
    expect(spawned2[0]!.name).toBe("编码-1-2");
    expect(warnings).toHaveLength(1);
    expect(warnings![0]).toContain(a1.id);
    expect(warnings![0]).toContain("编码-1-2");
    const killed = await agents.kill(spawned2[0]!.id);
    expect(killed.status).toBe("killed");

    agents.dispose();
  });

  it("enforces maxDepth nesting limit", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxDepth: 1,
        yieldReminderMax: 0,
      }),
    });

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: lvl1 } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "task", task: "Level 1" }],
    });

    // Attempting depth 2 when maxDepth=1 fails
    await expect(
      agents.spawn({
        parentSessionId: lvl1[0]!.childSessionId!,
        tasks: [{ agent: "scout", task: "Level 2" }],
      }),
    ).rejects.toThrow(/nesting depth/i);

    agents.dispose();
  });

  it("dispatches a restricted parent's first allowed role when the task names no role", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const realGetRole = roles.getRole.bind(roles);
    roles.getRole = async (name, cwd) => {
      const role = await realGetRole(name, cwd);
      return role && name === "task" ? { ...role, spawns: ["scout", "reviewer"] } : role;
    };
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxDepth: 2, yieldReminderMax: 0 }),
    });

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: lvl1 } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "task", task: "Level 1" }],
    });
    const { agents: lvl2 } = await agents.spawn({
      parentSessionId: lvl1[0]!.childSessionId!,
      tasks: [{ task: "Level 2 without role" }],
    });
    expect(lvl2[0]!.role).toBe("scout");

    agents.dispose();
  });

  it("wakes waitForFirst immediately and marks child aborted (never idle) when child session aborts or disconnects", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setHoldTurns(true);
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: false,
        mergeWindowMs: 5,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        waitTimeoutSec: 60,
        yieldReminderMax: 2,
      }),
    });

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "task", name: "后端任务", task: "Implement backend" },
        { agent: "task", name: "前端任务", task: "Implement frontend" },
      ],
    });
    expect(spawned[0]!.status).toBe("running");
    expect(spawned[1]!.status).toBe("running");

    await rt.waitForGateCount(2);

    // Freeze fake timers so the 60s waitForFirst timeout cannot fire; resolution proves
    // waitForFirst wakes deterministically from the child abort signal rather than timer expiry.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let waitRes:
      | {
          readonly timedOut: boolean;
          readonly agent?: AgentRecord;
          readonly message?: string;
        }
      | undefined;
    try {
      const waitPromise = agents.waitForFirst(parent.id, { timeoutSec: 60 });

      // Abort child sessions directly via SessionService (simulating UI stop / upstream abort)
      await sessions.abort(spawned[0]!.childSessionId!);
      await sessions.abort(spawned[1]!.childSessionId!);

      waitRes = await waitPromise;
      await Promise.all([
        agents.waitForFirst(parent.id, { agentIds: [spawned[0]!.id], timeoutSec: 60 }),
        agents.waitForFirst(parent.id, { agentIds: [spawned[1]!.id], timeoutSec: 60 }),
      ]);
    } finally {
      vi.useRealTimers();
    }

    expect(waitRes?.timedOut).toBe(false);
    expect(waitRes?.agent?.status).toBe("aborted");

    // Both children must be marked aborted (not falsely idle / Completed) and no yield reminder sent
    expect(agents.findAgent(spawned[0]!.id)?.status).toBe("aborted");
    expect(agents.findAgent(spawned[1]!.id)?.status).toBe("aborted");
    expect(
      rt.prompts.some((p) => p.text.includes("ended your turn without calling `yield`")),
    ).toBe(false);

    // Subsequent waitForFirst returns settled summary immediately without blocking
    const secondWait = await agents.waitForFirst(parent.id, { timeoutSec: 60 });
    expect(secondWait.timedOut).toBe(false);
    expect(secondWait.message).toContain("No in-flight agents to wait for");
    expect(secondWait.message).toContain("[aborted]");

    agents.dispose();
    inbox.dispose();
  });

  it("keeps subagents running on normal session.abort and stops all running/queued subagents on cascade abort or stopAll", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setHoldTurns(true);
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const inbox = new SessionInboxService(kernel, sessions);
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 2,
        maxDepth: 3,
      }),
    });
    kernel.services.register("agents", agents);

    const parent = await sessions.createSession({ cwd: "/tmp" });

    // Spawn 5 subagents with maxConcurrent=2 -> 2 running + 3 queued
    const batch = await agents.spawn({
      parentSessionId: parent.id,
      cwd: "/tmp",
      tasks: [
        { agent: "task", name: "worker-1", task: "Task 1" },
        { agent: "task", name: "worker-2", task: "Task 2" },
        { agent: "task", name: "worker-3", task: "Task 3" },
        { agent: "task", name: "worker-4", task: "Task 4" },
        { agent: "task", name: "worker-5", task: "Task 5" },
      ],
    });
    expect(batch.agents.filter((a) => a.status === "running")).toHaveLength(2);
    expect(batch.agents.filter((a) => a.status === "queued")).toHaveLength(3);

    // 1. Normal abort on parent (cascade: false by default) ONLY targets parent, leaving all 5 subagents untouched!
    const normalAbort = await sessions.abort(parent.id);
    expect(normalAbort.stoppedAgentsCount).toBe(0);
    expect(
      batch.agents.filter((a) => agents.findAgent(a.id)?.status === "running"),
    ).toHaveLength(2);
    expect(
      batch.agents.filter((a) => agents.findAgent(a.id)?.status === "queued"),
    ).toHaveLength(3);

    // 2. Emergency cascade abort (`cascade: true`) stops all 5 without marking idle parent interrupted or promoting queued siblings
    const abortRes = await sessions.abort(parent.id, { cascade: true });
    expect(abortRes.stoppedAgentsCount).toBe(5);
    expect(sessions.getSession(parent.id)?.interrupted).toBeUndefined();
    expect(sessions.getSession(parent.id)?.activity?.state).toBe("idle");

    // None of the 3 queued agents should have been promoted or created child sessions!
    for (const item of batch.agents) {
      expect(agents.findAgent(item.id)?.status).toBe("aborted");
    }
    expect(agents.findAgent(batch.agents[2]!.id)?.childSessionId).toBeUndefined();
    expect(agents.findAgent(batch.agents[3]!.id)?.childSessionId).toBeUndefined();
    expect(agents.findAgent(batch.agents[4]!.id)?.childSessionId).toBeUndefined();

    // Stopped queued agent remains continuable via `message()`
    rt.setHoldTurns(false);
    const resumedQueued = await agents.message(
      batch.agents[2]!.id,
      "Now run task 3",
    );
    expect(resumedQueued.id).toBe(batch.agents[2]!.id);
    await agents.waitForFirst(parent.id, {
      agentIds: [batch.agents[2]!.id],
      timeoutSec: 30,
    });
    expect(agents.findAgent(batch.agents[2]!.id)?.status).toBe("idle");

    agents.dispose();
    inbox.dispose();
  });

  it("tells a subagent its rejected yield can be retried instead of claiming it never called yield", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setAttemptYield(true);
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 5,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 1 }),
    });

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "task", name: "交付", task: "Deliver result" }],
    });
    const settled = await agents.waitForFirst(parent.id, { timeoutSec: 5 });
    expect(settled.timedOut).toBe(false);

    const childSessionId = spawned[0]!.childSessionId!;
    const childPrompts = rt.prompts.map((p) => p.text);
    expect(childSessionId).toBeTruthy();
    expect(childPrompts.some((t) => t.includes("last `yield` call was rejected"))).toBe(true);
    expect(childPrompts.some((t) => t.includes("without calling `yield`"))).toBe(false);

    agents.dispose();
    inbox.dispose();
  });
});

describe("capability-gated in-place failure model switch & recovery", () => {
  it("switches model in-place and continues preserving childSessionId & turn history when runtime declares resumeAfterFailure", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime({ resumeAfterFailure: true });
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 0 }),
    });

    const parent = await sessions.createSession({
      cwd: "/tmp",
      model: { provider: "openai", id: "gpt-5.4" },
    });
    rt.failNextTurn('HTTP 429: {"error":{"message":"Quota exceeded"}}', "quota_model");
    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "配额恢复", task: "Remember TOKEN_ALPHA_99 and inspect repo" }],
    });
    const spawned = batch.agents[0]!;
    const settled1 = await agents.waitForFirst(parent.id, { timeoutSec: 5 });
    expect(settled1.timedOut).toBe(false);

    const failed = agents.findAgent(spawned.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.inPlaceRecoverable).toBe(true);
    const originalChildSessionId = failed.childSessionId!;
    expect(originalChildSessionId).toBeTruthy();

    // 1. Switch model in-place and continue turn
    const switched = await agents.switchModel(
      failed.id,
      "anthropic/claude-sonnet-4-5",
      { effort: "high", continueTurn: true, prompt: "Continue using remembered TOKEN_ALPHA_99" },
    );
    expect(switched.id).toBe(failed.id);
    expect(switched.childSessionId).toBe(originalChildSessionId);
    expect(switched.model).toBe("anthropic/claude-sonnet-4-5");
    expect(switched.continuationCount).toBe(1);
    expect(switched.error).toBeUndefined();

    const settled2 = await agents.waitForFirst(parent.id, { timeoutSec: 5 });
    expect(settled2.timedOut).toBe(false);
    const completed = agents.findAgent(failed.id)!;
    expect(completed.status).toBe("idle");
    expect(completed.childSessionId).toBe(originalChildSessionId);
    expect(completed.error).toBeUndefined();

    // Verify both turn 1 and turn 2 executed on the exact same underlying runtime session
    expect(rt.prompts).toHaveLength(2);
    const childRtId = rt.prompts[0]!.sessionId;
    expect(rt.prompts[1]!.sessionId).toBe(childRtId);
    expect(rt.prompts[0]!.text).toContain("TOKEN_ALPHA_99");
    expect(rt.prompts[1]!.text).toContain("Continue using remembered TOKEN_ALPHA_99");
    expect(rt.modelChanges).toContainEqual({
      sessionId: childRtId,
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
    });

    // 2. redispatch with `inPlace: true` reuses childSessionId, while default (`inPlace: false`) spawns fresh
    rt.failNextTurn('HTTP 429: {"error":{"message":"Quota exceeded (2)"}}', "quota_model");
    const batch2 = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "原地重派", task: "Inspect B" }],
    });
    await agents.waitForFirst(parent.id, { timeoutSec: 5 });
    const failed2 = agents.findAgent(batch2.agents[0]!.id)!;
    expect(failed2.status).toBe("failed");
    const inPlaceResumed = await agents.redispatch(failed2.id, {
      model: "openai/gpt-5.4",
      inPlace: true,
    });
    expect(inPlaceResumed.id).toBe(failed2.id);
    expect(inPlaceResumed.childSessionId).toBe(failed2.childSessionId);
    await agents.waitForFirst(parent.id, { timeoutSec: 5 });
    expect(agents.findAgent(failed2.id)?.status).toBe("idle");

    rt.failNextTurn('HTTP 429: {"error":{"message":"Quota exceeded (3)"}}', "quota_model");
    const batch3 = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "冷重派默认", task: "Inspect C" }],
    });
    await agents.waitForFirst(parent.id, { timeoutSec: 5 });
    const failed3 = agents.findAgent(batch3.agents[0]!.id)!;
    const coldRedispatched = await agents.redispatch(failed3.id, {
      model: "openai/gpt-5.4",
    });
    expect(coldRedispatched.id).not.toBe(failed3.id);
    expect(coldRedispatched.childSessionId).not.toBe(failed3.childSessionId);
    await agents.waitForFirst(parent.id, { timeoutSec: 5 });

    agents.dispose();
  });

  it("rejects in-place model switch/resume when runtime lacks resumeAfterFailure, while allowing cold redispatch", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime({ resumeAfterFailure: false });
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 0 }),
    });

    const parent = await sessions.createSession({
      cwd: "/tmp",
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
    });
    rt.failNextTurn('HTTP 429: {"error":{"message":"Quota exceeded"}}', "quota_model");
    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "不支持原地", task: "Inspect D" }],
    });
    await agents.waitForFirst(parent.id, { timeoutSec: 5 });

    const failed = agents.findAgent(batch.agents[0]!.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.inPlaceRecoverable).toBe(false);

    await expect(
      agents.switchModel(failed.id, "anthropic/claude-sonnet-4-5", {
        continueTurn: true,
      }),
    ).rejects.toThrow();

    await expect(
      agents.redispatch(failed.id, {
        model: "anthropic/claude-sonnet-4-5",
        inPlace: true,
      }),
    ).rejects.toThrow();

    // Default cold redispatch (`inPlace` omitted / false) works normally
    const cold = await agents.redispatch(failed.id, {
      model: "anthropic/claude-sonnet-4-5",
    });
    expect(cold.id).not.toBe(failed.id);
    await agents.waitForFirst(parent.id, { timeoutSec: 5 });
    expect(agents.findAgent(cold.id)?.status).toBe("idle");

    agents.dispose();
  });

  it("continues a failed inPlaceRecoverable agent in-place via message() and gives a consistent redispatch error when unrecoverable", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime({ resumeAfterFailure: true });
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 0 }),
    });

    const parent = await sessions.createSession({
      cwd: "/tmp",
      model: { provider: "openai", id: "gpt-5.4" },
    });
    rt.failNextTurn("JSON Parse error: Unable to parse JSON string");
    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "消息原地续跑", task: "Remember TOKEN_MSG_77" }],
    });
    const spawned = batch.agents[0]!;
    await agents.waitForFirst(parent.id, { agentIds: [spawned.id], timeoutSec: 5 });

    const failed = agents.findAgent(spawned.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.inPlaceRecoverable).toBe(true);
    const originalChildSessionId = failed.childSessionId!;

    // Messaging an in-place recoverable failed agent continues it on the same childSessionId
    const continued = await agents.message(
      failed.id,
      "Continue in place using TOKEN_MSG_77",
      { parentSessionId: parent.id },
    );
    expect(continued.id).toBe(failed.id);
    expect(continued.status).toBe("running");
    expect(continued.childSessionId).toBe(originalChildSessionId);
    expect(continued.continuationCount).toBe(1);
    expect(continued.error).toBeUndefined();
    expect(continued.failureReason).toBeUndefined();

    await agents.waitForFirst(parent.id, { agentIds: [failed.id], timeoutSec: 5 });
    const completed = agents.findAgent(failed.id)!;
    expect(completed.status).toBe("idle");
    expect(completed.childSessionId).toBe(originalChildSessionId);
    expect(rt.prompts).toHaveLength(2);
    expect(rt.prompts[1]!.sessionId).toBe(rt.prompts[0]!.sessionId);
    expect(rt.prompts[1]!.text).toContain("Continue in place using TOKEN_MSG_77");

    // When runtime lacks resumeAfterFailure (inPlaceRecoverable === false), message() refuses with redispatch guidance
    const kernelNoCap = createKernel();
    const rtNoCap = makeControllableRuntime({ resumeAfterFailure: false });
    kernelNoCap.services.register("runtime", rtNoCap.runtime);
    const sessionsNoCap = new SessionService(kernelNoCap);
    const agentsNoCap = new AgentService(
      kernelNoCap,
      sessionsNoCap,
      new RoleRegistry(kernelNoCap),
      undefined,
      {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 0 }),
      },
    );
    const parentNoCap = await sessionsNoCap.createSession({
      cwd: "/tmp",
      model: { provider: "openai", id: "gpt-5.4" },
    });
    rtNoCap.failNextTurn('HTTP 429: {"error":{"message":"Quota exceeded"}}', "quota_model");
    const batchNoCap = await agentsNoCap.spawn({
      parentSessionId: parentNoCap.id,
      tasks: [{ agent: "scout", name: "不可原地续跑", task: "Inspect" }],
    });
    const unrecId = batchNoCap.agents[0]!.id;
    await agentsNoCap.waitForFirst(parentNoCap.id, { agentIds: [unrecId], timeoutSec: 5 });
    expect(agentsNoCap.findAgent(unrecId)?.status).toBe("failed");
    expect(agentsNoCap.findAgent(unrecId)?.inPlaceRecoverable).toBe(false);

    await expect(
      agentsNoCap.message(unrecId, "try continue", { parentSessionId: parentNoCap.id }),
    ).rejects.toThrow(new RegExp(`mira agents redispatch ${unrecId}`));

    agents.dispose();
    agentsNoCap.dispose();
  });
});

describe("subagent active-turn & disposed-session races", () => {
  it("waits out SESSION_BUSY on yield-reminder instead of failing the subagent", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      sweepIntervalMs: 0,
      getConfig: () => ({
        userPromptFirst: false,
        steerWhileRunning: false,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    kernel.services.register("inbox", inbox);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 1 }),
    });
    kernel.services.register("agents", agents);

    const parent = await sessions.createSession({ cwd: "/tmp" });

    let threwBusyOnce = false;
    const origPrompt = sessions.prompt.bind(sessions);
    sessions.prompt = (async (sid, input, opts) => {
      if (!threwBusyOnce && opts?.noticeKind === "yield-reminder") {
        threwBusyOnce = true;
        throw Object.assign(
          new Error(`Session "${sid}" already has an active turn`),
          { code: "SESSION_BUSY" },
        );
      }
      const res = await origPrompt(sid, input, opts);
      if (opts?.noticeKind === "yield-reminder") {
        await agents.recordYield(sid, { data: { summary: "recovered after busy" } });
      }
      return res;
    }) as typeof sessions.prompt;

    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "忙等待恢复", task: "Inspect race" }],
    });
    const agentId = batch.agents[0]!.id;

    const settled = await agents.waitForFirst(parent.id, {
      agentIds: [agentId],
      timeoutSec: 5,
    });
    expect(settled.timedOut).toBe(false);
    expect(threwBusyOnce).toBe(true);

    const finalRec = agents.findAgent(agentId)!;
    expect(finalRec.status).toBe("idle");
    expect(finalRec.error).toBeUndefined();
    expect(finalRec.yieldData).toEqual({ summary: "recovered after busy" });

    agents.dispose();
    inbox.dispose();
  });

  it("preserves yielded result when child session is disposed mid-finalization and marks unyielded teardown as aborted", async () => {
    const kernel = createKernel();
    const rt = makeControllableRuntime();
    rt.setHoldTurns(true);
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      sweepIntervalMs: 0,
      getConfig: () => ({
        userPromptFirst: false,
        steerWhileRunning: false,
        mergeWindowMs: 60_000,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    kernel.services.register("inbox", inbox);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 1 }),
    });
    kernel.services.register("agents", agents);

    const parent = await sessions.createSession({ cwd: "/tmp" });

    // Case A: child yielded its structured output, then child session is disposed before finalization finishes
    const batchA = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "已交付后销毁", task: "Yield then dispose" }],
    });
    const agentA = batchA.agents[0]!;
    await rt.waitForGateCount(1);
    await agents.recordYield(agentA.childSessionId!, {
      data: { conclusion: "safe-result" },
    });
    rt.failNextTurn(`Session "${agentA.childSessionId}" is already disposed`);
    rt.setHoldTurns(false);
    rt.releaseAll();

    await agents.waitForFirst(parent.id, { agentIds: [agentA.id], timeoutSec: 5 });
    const settledA = agents.findAgent(agentA.id)!;
    expect(settledA.status).toBe("idle");
    expect(settledA.error).toBeUndefined();
    expect(settledA.yieldData).toEqual({ conclusion: "safe-result" });
    const parentPending = await inbox.list(parent.id);
    expect(parentPending.some((item) => item.sourceId === agentA.id)).toBe(true);

    // Case B: child has NOT yielded and child session is disposed before yield-reminder can run
    rt.setHoldTurns(true);
    const batchB = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "未交付被销毁", task: "Dispose without yield" }],
    });
    const agentB = batchB.agents[0]!;
    await rt.waitForGateCount(1);
    await sessions.disposeSession(agentB.childSessionId!);
    rt.setHoldTurns(false);
    rt.releaseAll();

    await agents.waitForFirst(parent.id, { agentIds: [agentB.id], timeoutSec: 5 });
    const settledB = agents.findAgent(agentB.id)!;
    expect(settledB.status).toBe("aborted");
    expect(settledB.status).not.toBe("failed");

    agents.dispose();
    inbox.dispose();
  });
});
