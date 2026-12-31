import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addQaRole } from "./qa-role.ts";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type { AgentRecord } from "@mira/store-api";
import {
  AgentService,
  BashJobManager,
  BUILTIN_PROMPT_TEMPLATES,
  createCoreAgentToolsProvider,
  DEFAULT_TEAM_PARITY_CONFIG,
  GitService,
  HEAVY_TASKS_SERVICE_NAME,
  HeavyTaskService,
  PromptTemplateRegistry,
  RoleRegistry,
  selectToolsForExternalMcpBridge,
  SessionInboxService,
  SessionService,
  STOP_WORK_TOOL_DEFINITION,
  TodoManager,
} from "../src/index.ts";
import { readInternalUrl, writeInternalUrl } from "../src/tools/internal-url.ts";
import { isToolExcludedForSubagentRole } from "../src/session/session-helpers.ts";
import { SESSION_WORK_STOPPED_TOPIC } from "../src/session/session-helpers.ts";
import { CoreRpcRouter } from "../src/rpc-router.ts";
import { registerCoreBashTool } from "../src/tools/bash-tool.ts";
import { registerCoreTodoTool } from "../src/tools/todo-tool.ts";
import { WRITE_TOOL_DEFINITION } from "../src/tools/write-tool.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(): string {
  const dir = makeTempDir("mira-stop-work-repo-");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test User"], {
    cwd: dir,
    stdio: "ignore",
  });
  fs.writeFileSync(path.join(dir, "hello.txt"), "hello\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeHoldableRuntime() {
  const gates = new Map<string, () => void>();
  const abortedSessions = new Set<string>();
  const createCalls: Array<{ sessionId: string; opts: SessionOptions }> = [];
  const prompts: Array<{ sessionId: string; text: string }> = [];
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
  };

  let holdTurns = true;

  const makeSession = (ref: SessionRef): RuntimeSession => {
    let aborted = false;
    return {
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        prompts.push({ sessionId: ref.sessionId, text: input.text });
        if (holdTurns && !aborted) {
          await new Promise<void>((resolve) => {
            gates.set(ref.sessionId, resolve);
          });
        }
        if (aborted) {
          yield { type: "turn.end", reason: "aborted" };
          return;
        }
        yield { type: "text.delta", text: "ok" };
        yield { type: "turn.end", reason: "done" };
      },
      async setModel() {},
      async respond() {},
      async abort() {
        aborted = true;
        abortedSessions.add(ref.sessionId);
        const resolve = gates.get(ref.sessionId);
        if (resolve) {
          gates.delete(ref.sessionId);
          resolve();
        }
      },
      async dispose() {
        aborted = true;
        const resolve = gates.get(ref.sessionId);
        if (resolve) {
          gates.delete(ref.sessionId);
          resolve();
        }
      },
    };
  };

  const runtime: AgentRuntime = {
    id: "stub",
    supportedApis: () => [],
    capabilities: () => capabilities,
    async listModels() {
      return [];
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      const ref: SessionRef = {
        runtimeId: "stub",
        sessionId: `rt_${++seq}`,
      };
      createCalls.push({ sessionId: ref.sessionId, opts });
      return makeSession(ref);
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
  };

  return {
    runtime,
    createCalls,
    prompts,
    abortedSessions,
    setHoldTurns(next: boolean) {
      holdTurns = next;
    },
    release(sessionId: string) {
      const resolve = gates.get(sessionId);
      if (resolve) {
        gates.delete(sessionId);
        resolve();
      }
    },
    releaseAll() {
      for (const resolve of [...gates.values()]) {
        resolve();
      }
      gates.clear();
    },
  };
}

function setupHarness(options?: { maxConcurrent?: number; cwd?: string }) {
  const kernel = createKernel();
  const rt = makeHoldableRuntime();
  kernel.services.register("runtime", rt.runtime);
  const git = new GitService();
  kernel.services.register("git", git);

  const sessions = new SessionService(kernel);
  if (!kernel.services.has("sessions")) {
    kernel.services.register("sessions", sessions);
  }

  addQaRole(kernel);
  const roles = new RoleRegistry(kernel);
  if (!kernel.services.has("roles")) {
    kernel.services.register("roles", roles);
  }

  const inbox = new SessionInboxService(kernel, sessions, {
    getConfig: () => ({
      userPromptFirst: true,
      steerWhileRunning: true,
      mergeWindowMs: 25,
      maxItemChars: 6000,
      pauseAfterUserAbort: true,
    }),
  });
  if (!kernel.services.has("inbox")) {
    kernel.services.register("inbox", inbox);
  }

  const agents = new AgentService(kernel, sessions, roles, inbox, {
    idleSweepIntervalMs: 0,
    getTeamConfig: () => ({
      ...DEFAULT_TEAM_PARITY_CONFIG,
      maxConcurrent: options?.maxConcurrent ?? 3,
      maxDepth: 3,
    }),
  });
  if (!kernel.services.has("agents")) {
    kernel.services.register("agents", agents);
  }

  const bashJobs = registerCoreBashTool(kernel);
  const todos = registerCoreTodoTool(kernel);
  const agentTools = createCoreAgentToolsProvider(kernel);

  const prompts = new PromptTemplateRegistry({
    miraHomeDir: makeTempDir("mira-stop-work-home-"),
    getLanguage: () => "zh-CN",
  });
  kernel.services.register("prompts.registry", prompts);

  const cleanup = () => {
    bashJobs.disposeAll();
    agents.dispose();
    inbox.dispose();
    rt.releaseAll();
  };

  return {
    kernel,
    rt,
    git,
    sessions,
    roles,
    inbox,
    agents,
    bashJobs,
    todos,
    agentTools,
    prompts,
    cwd: options?.cwd ?? makeTempDir("mira-stop-work-cwd-"),
    cleanup,
  };
}

async function waitForStatus(
  agents: AgentService,
  id: string,
  expected: AgentRecord["status"],
  timeoutMs = 2_000,
): Promise<AgentRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = agents.findAgent(id);
    if (rec?.status === expected) return rec;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for agent ${id} to reach ${expected} (got ${agents.findAgent(id)?.status})`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("session.rollback and session.abort --takeQueue", () => {
  /** A session on its second turn, with a subagent, a background job and a queued prompt. */
  async function busySession() {
    const h = setupHarness();
    const lead = await h.sessions.createSession({ cwd: h.cwd });
    h.rt.setHoldTurns(false);
    await h.sessions.prompt(lead.id, { text: "first" });
    h.rt.setHoldTurns(true);
    const spawned = await h.agents.spawn({
      parentSessionId: lead.id,
      cwd: h.cwd,
      tasks: [{ agent: "scout", name: "检索", task: "Inspect" }],
    });
    const agentId = spawned.agents[0]!.id;
    await waitForStatus(h.agents, agentId, "running");
    await h.bashJobs.execute(
      { command: "sleep 30", async: true },
      { cwd: h.cwd, metadata: { sessionId: lead.id } },
    );
    const turn = h.sessions.beginPrompt(lead.id, { text: "second" });
    await vi.waitFor(() => expect(h.rt.prompts.map((p) => p.text)).toContain("second"));
    h.sessions.enqueuePrompt(lead.id, { text: "queued" });
    const state = () => ({
      agent: h.agents.findAgent(agentId)?.status,
      job: h.bashJobs.listJobs(lead.id)[0]?.status,
      queue: h.sessions.getQueue(lead.id).map((q) => q.text),
    });
    return { h, lead, turn, state };
  }

  it("rolling back stops subagents and jobs and hands back the queue", async () => {
    const { h, lead, turn, state } = await busySession();
    try {
      const res = await h.sessions.rollbackSession(lead.id, { turnIndex: 1 });
      await turn.catch(() => {});
      expect(res.takenQueue?.map((q) => q.text)).toEqual(["queued"]);
      expect(state().queue).toEqual([]);
      expect(state().agent).not.toBe("running");
      expect(state().job).not.toBe("running");
    } finally {
      h.cleanup();
    }
  });

  it("keepWork leaves subagents, jobs and the queue alone", async () => {
    const { h, lead, turn, state } = await busySession();
    try {
      const res = await h.sessions.rollbackSession(lead.id, { turnIndex: 1, keepWork: true });
      await turn.catch(() => {});
      expect(res.takenQueue).toBeUndefined();
      expect(state()).toEqual({ agent: "running", job: "running", queue: ["queued"] });
    } finally {
      h.cleanup();
    }
  });

  it("takeQueue returns queued prompts without sending them and keeps subagents and jobs running", async () => {
    const { h, lead, turn, state } = await busySession();
    try {
      const res = await h.sessions.abort(lead.id, { takeQueue: true });
      await turn.catch(() => {});
      expect(res.takenQueue?.map((q) => q.text)).toEqual(["queued"]);
      expect(state()).toEqual({ agent: "running", job: "running", queue: [] });
      expect(h.rt.prompts.map((p) => p.text)).not.toContain("queued");
    } finally {
      h.cleanup();
    }
  });
});

describe("stop_work, session.abort --jobs, todo drop all, and proc://kill boundaries", () => {
  it("all=true stops 3 running + 1 queued agents and background job, keeps service, drops pending inbox items, and suppresses wake-ups / silence watch / promotion", async () => {
    const h = setupHarness({ maxConcurrent: 3 });
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });

      // Mock teamMode service so silence watch WOULD wake the lead if not suppressed
      const checkSessionRigorReadiness = vi.fn(async () => ({
        ok: false,
        level: "strict",
        hasChanges: true,
        headSha: "abc123",
        treeHash: "tree123",
        missing: [{ kind: "qa", roles: ["qa"], command: "dispatch qa", reason: "missing qa" }],
        targets: [],
      }));
      h.kernel.services.register("teamMode", {
        getStatus: () => ({ mode: "on" }),
        checkSessionRigorReadiness,
      });

      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [
          { agent: "scout", name: "检索一", task: "Inspect A" },
          { agent: "scout", name: "检索二", task: "Inspect B" },
          { agent: "scout", name: "检索三", task: "Inspect C" },
          { agent: "scout", name: "检索四", task: "Inspect D (queued)" },
        ],
      });
      expect(batch.agents).toHaveLength(4);
      const runningIds = batch.agents.slice(0, 3).map((a) => a.id);
      const queuedId = batch.agents[3]!.id;
      for (const id of runningIds) {
        await waitForStatus(h.agents, id, "running");
      }
      expect(h.agents.findAgent(queuedId)?.status).toBe("queued");

      // Start 1 non-service background job and 1 managed service
      const jobRes = await h.bashJobs.execute(
        { command: "sleep 30", async: true },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      expect(jobRes.isError).not.toBe(true);
      const svcRes = await h.bashJobs.execute(
        { command: "sleep 30", name: "dev-server" },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      expect(svcRes.isError).not.toBe(true);
      const bgJob = h.bashJobs.listJobs(lead.id).find((j) => j.kind === "job")!;
      const svcJob = h.bashJobs.listJobs(lead.id).find((j) => j.kind === "service")!;
      expect(bgJob.status).toBe("running");
      expect(svcJob.status).toBe("running");

      // Track bash notifications: explicitly killed job must NOT emit completed
      const bashNotices: Array<{ jobId: string; reason: string }> = [];
      h.bashJobs.onNotification((ev) => {
        bashNotices.push({ jobId: ev.job.id, reason: ev.reason });
      });

      // Seed todos
      await h.todos.execute(
        {
          action: "init",
          items: [
            { id: "t1", text: "Done task", status: "done" },
            { id: "t2", text: "Active task", status: "active" },
            { id: "t3", text: "Pending task", status: "pending" },
          ],
        },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );

      // Seed pending undelivered inbox items from stopped agents/job and silence/stalled-waiters
      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "agent.result",
        sourceId: runningIds[0]!,
        payload: { title: "Late agent result", agentId: runningIds[0]!, body: "stale" },
      });
      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "job.finished",
        sourceId: bgJob.id,
        payload: { title: "Late job finish", body: "stale" },
      });
      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "system.notice",
        sourceId: "stalled-waiters",
        payload: { title: "Waiting on lead", body: "stale" },
      });
      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "system.notice",
        sourceId: "silence:abc:qa",
        payload: { title: "Silence watch", message: "stale" },
      });
      const events: unknown[] = [];
      const offEvent = h.kernel.events.on(SESSION_WORK_STOPPED_TOPIC, (p) => events.push(p));

      // Call stop_work { all: true }
      const stopRes = await h.agentTools.callTool(
        { id: "sw1", name: "stop_work", arguments: { all: true } },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      offEvent();
      expect(stopRes.isError).not.toBe(true);
      const text = stopRes.content[0]?.type === "text" ? stopRes.content[0].text : "";
      const parsed = JSON.parse(text) as {
        stoppedAgents: Array<{ id: string; previousStatus: string }>;
        stoppedJobs: Array<{ id: string; command: string }>;
        keptServices: Array<{ id: string; name: string }>;
        notFound: string[];
      };

      expect(parsed.stoppedAgents).toHaveLength(4);
      expect(parsed.stoppedAgents.filter((a) => a.previousStatus === "running")).toHaveLength(3);
      expect(parsed.stoppedAgents.filter((a) => a.previousStatus === "queued")).toHaveLength(1);
      expect(parsed.stoppedJobs).toHaveLength(1);
      expect(parsed.stoppedJobs[0]!.id).toBe(bgJob.id);
      expect(parsed.keptServices).toEqual([{ id: svcJob.id, name: "dev-server" }]);
      expect(parsed.notFound).toEqual([]);
      expect(events).toHaveLength(1);

      // Verify queued agent was NOT promoted and all 4 are aborted with lead termination
      for (const a of batch.agents) {
        const rec = h.agents.findAgent(a.id);
        expect(rec?.status).toBe("aborted");
        expect(rec?.termination?.by).toBe("lead");
        expect(rec?.termination?.trigger).toBe("stop_work");
      }
      // Verify service is still running while background job is killed
      expect(h.bashJobs.listJobs(lead.id).find((j) => j.id === bgJob.id)?.status).toBe("killed");
      expect(h.bashJobs.listJobs(lead.id).find((j) => j.id === svcJob.id)?.status).toBe("running");

      // Wait briefly to confirm no delayed inbox wake-ups or killed-job completion notices
      await new Promise((r) => setTimeout(r, 120));
      expect(await h.inbox.list(lead.id, { includeDelivered: false })).toEqual([]);
      expect(bashNotices.filter((n) => n.jobId === bgJob.id)).toEqual([]);

      // Silence watch MUST be suppressed after full stop (pre-enqueue and pre-delivery)
      const silenceRes = await h.agents.checkSilenceWatch(lead.id);
      expect(silenceRes.woken).toBe(false);
      expect(checkSessionRigorReadiness).not.toHaveBeenCalled();
      expect(await h.agents.revalidateSilenceNotice(lead.id, "abc:qa")).toBe("withdraw");

      // Drop all todos -> done unchanged, pending/active become dropped
      const dropRes = await h.todos.execute(
        { action: "drop", all: true },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      expect(dropRes.isError).not.toBe(true);
      const todoItems = await h.todos.getTodos(lead.id);
      expect(todoItems.map((t) => [t.id, t.status])).toEqual([
        ["t1", "done"],
        ["t2", "dropped"],
        ["t3", "dropped"],
      ]);

      // Continuing work lifts silence-watch suppression
      await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [{ agent: "scout", name: "新检索", task: "Fresh task" }],
      });
      await h.agents.stopAll({ sessionId: lead.id });
      const silenceAfterNewWork = await h.agents.checkSilenceWatch(lead.id);
      expect(silenceAfterNewWork.woken).toBe(true);
      expect(checkSessionRigorReadiness).toHaveBeenCalled();
    } finally {
      h.cleanup();
    }
  });

  it("targets stops only the named agent (plus its nested descendants), leaving siblings, todos, and silence watch intact", async () => {
    const h = setupHarness({ maxConcurrent: 4 });
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const checkSessionRigorReadiness = vi.fn(async () => ({
        ok: false,
        level: "strict",
        hasChanges: true,
        headSha: "abc123",
        treeHash: "tree123",
        missing: [{ kind: "qa", roles: ["qa"], command: "dispatch qa", reason: "missing qa" }],
        targets: [],
      }));
      h.kernel.services.register("teamMode", {
        getStatus: () => ({ mode: "on" }),
        checkSessionRigorReadiness,
      });

      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [
          { agent: "task", name: "编码甲", task: "Work A" },
          { agent: "scout", name: "检索乙", task: "Work B" },
        ],
      });
      const agentA = await waitForStatus(h.agents, batch.agents[0]!.id, "running");
      const agentB = await waitForStatus(h.agents, batch.agents[1]!.id, "running");

      // Spawn a nested descendant under agentA
      const nestedBatch = await h.agents.spawn({
        parentSessionId: agentA.childSessionId!,
        cwd: h.cwd,
        tasks: [{ agent: "scout", name: "嵌套子", task: "Nested work" }],
      });
      const nestedChild = await waitForStatus(h.agents, nestedBatch.agents[0]!.id, "running");

      await h.todos.execute(
        { action: "init", items: [{ id: "t1", text: "Keep me", status: "active" }] },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );

      const res = await h.agentTools.callTool(
        { id: "sw2", name: "stop_work", arguments: { targets: [agentA.id] } },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      expect(res.isError).not.toBe(true);
      const parsed = JSON.parse(
        res.content[0]?.type === "text" ? res.content[0].text : "{}",
      ) as { stoppedAgents: Array<{ id: string }>; notFound: string[] };

      const stoppedIds = parsed.stoppedAgents.map((a) => a.id).sort();
      expect(stoppedIds).toEqual([agentA.id, nestedChild.id].sort());
      expect(parsed.notFound).toEqual([]);

      expect(h.agents.findAgent(agentA.id)?.status).toBe("aborted");
      expect(h.agents.findAgent(nestedChild.id)?.status).toBe("aborted");
      expect(h.agents.findAgent(agentB.id)?.status).toBe("running");

      // Todos untouched
      const todos = await h.todos.getTodos(lead.id);
      expect(todos[0]?.status).toBe("active");

      // Partial stop must NOT suppress silence watch once remaining agent settles
      // (the idle trigger may already trigger scheduleSilenceWatchForParent on idle, consuming the fingerprint).
      h.rt.setHoldTurns(false);
      h.rt.releaseAll();
      await waitForStatus(h.agents, agentB.id, "idle");
      const silenceRes = await h.agents.checkSilenceWatch(lead.id);
      expect(checkSessionRigorReadiness).toHaveBeenCalled();
      const allInbox = await h.inbox.list(lead.id, { includeDelivered: true });
      expect(
        silenceRes.woken || allInbox.some((i) => i.sourceId === "silence:tree123:qa"),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("denies foreign session targets in stop_work and blocks subagents from seeing stop_work or killing siblings", async () => {
    const h = setupHarness({ maxConcurrent: 4 });
    try {
      const lead1 = await h.sessions.createSession({ cwd: h.cwd });
      const lead2 = await h.sessions.createSession({ cwd: h.cwd });

      const b1 = await h.agents.spawn({
        parentSessionId: lead1.id,
        cwd: h.cwd,
        tasks: [
          { agent: "scout", name: "甲一号", task: "A1" },
          { agent: "scout", name: "甲二号", task: "A2" },
        ],
      });
      const b2 = await h.agents.spawn({
        parentSessionId: lead2.id,
        cwd: h.cwd,
        tasks: [{ agent: "scout", name: "乙一号", task: "B1" }],
      });
      const a1 = await waitForStatus(h.agents, b1.agents[0]!.id, "running");
      const a2 = await waitForStatus(h.agents, b1.agents[1]!.id, "running");
      const foreignAgent = await waitForStatus(h.agents, b2.agents[0]!.id, "running");

      await h.bashJobs.execute(
        { command: "sleep 30", async: true },
        { cwd: h.cwd, metadata: { sessionId: lead2.id } },
      );
      const foreignJob = h.bashJobs.listJobs(lead2.id)[0]!;

      await h.bashJobs.execute(
        { command: "sleep 30", async: true },
        { cwd: h.cwd, metadata: { sessionId: a2.childSessionId! } },
      );
      const siblingJob = h.bashJobs.listJobs(a2.childSessionId!)[0]!;

      // Foreign session's agent/job are NOT stoppable by lead1
      const stopForeign = await h.agentTools.callTool(
        {
          id: "sw3",
          name: "stop_work",
          arguments: { targets: [foreignAgent.id, foreignJob.id] },
        },
        { cwd: h.cwd, metadata: { sessionId: lead1.id } },
      );
      expect(stopForeign.isError).not.toBe(true);
      const parsedForeign = JSON.parse(
        stopForeign.content[0]?.type === "text" ? stopForeign.content[0].text : "{}",
      ) as { stoppedAgents: unknown[]; stoppedJobs: unknown[]; notFound: string[] };
      expect(parsedForeign.stoppedAgents).toEqual([]);
      expect(parsedForeign.stoppedJobs).toEqual([]);
      expect(parsedForeign.notFound).toEqual([foreignAgent.id, foreignJob.id]);
      expect(h.agents.findAgent(foreignAgent.id)?.status).toBe("running");
      expect(h.bashJobs.listJobs(lead2.id)[0]?.status).toBe("running");

      // Subagent cannot see stop_work
      expect(
        isToolExcludedForSubagentRole("stop_work", {
          roleName: "coder",
          canSpawn: true,
        }),
      ).toBe(true);

      // Subagent calling stop_work directly is rejected
      const subStop = await h.agentTools.callTool(
        { id: "sw4", name: "stop_work", arguments: { all: true } },
        { cwd: h.cwd, metadata: { sessionId: a1.childSessionId! } },
      );
      expect(subStop.isError).toBe(true);

      // Subagent CANNOT kill sibling agent via proc://<id>/kill
      const killSiblingAgent = await writeInternalUrl(
        `proc://${a2.id}/kill`,
        "",
        { cwd: h.cwd, metadata: { sessionId: a1.childSessionId! } },
        h.kernel,
      );
      expect(killSiblingAgent?.isError).toBe(true);
      expect(h.agents.findAgent(a2.id)?.status).toBe("running");

      // Subagent CANNOT kill sibling job via proc://<id>/kill
      const killSiblingJob = await writeInternalUrl(
        `proc://${siblingJob.id}/kill`,
        "",
        { cwd: h.cwd, metadata: { sessionId: a1.childSessionId! } },
        h.kernel,
      );
      expect(killSiblingJob?.isError).toBe(true);
      expect(h.bashJobs.listJobs(a2.childSessionId!)[0]?.status).toBe("running");

      // Messaging sibling via agent:// still works
      const msgSibling = await writeInternalUrl(
        `agent://${a2.id}`,
        "hello sibling",
        { cwd: h.cwd, metadata: { sessionId: a1.childSessionId! } },
        h.kernel,
      );
      expect(msgSibling?.isError).not.toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("preserves a stopped agent's isolated worktree diff and allows continuing via write agent://<id>", async () => {
    const repoDir = initGitRepo();
    const h = setupHarness({ cwd: repoDir, maxConcurrent: 2 });
    try {
      const lead = await h.sessions.createSession({ cwd: repoDir });
      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: repoDir,
        tasks: [{ agent: "task", name: "隔离编码", task: "Edit file", isolated: true }],
      });
      const coder = await waitForStatus(h.agents, batch.agents[0]!.id, "running");
      const iso = coder.isolation as { worktreePath: string };
      expect(iso?.worktreePath).toBeTruthy();

      fs.writeFileSync(path.join(iso.worktreePath, "hello.txt"), "hello world\n", "utf8");

      const stopRes = await h.agentTools.callTool(
        { id: "sw5", name: "stop_work", arguments: { all: true } },
        { cwd: repoDir, metadata: { sessionId: lead.id } },
      );
      expect(stopRes.isError).not.toBe(true);
      expect(h.agents.findAgent(coder.id)?.status).toBe("aborted");

      // Worktree still exists and agent://<id>/diff is readable
      expect(fs.existsSync(iso.worktreePath)).toBe(true);
      const diffRes = await readInternalUrl(
        `agent://${coder.id}/diff`,
        { cwd: repoDir, metadata: { sessionId: lead.id } },
        h.kernel,
      );
      expect(diffRes?.isError).not.toBe(true);
      const diffText =
        diffRes?.content[0]?.type === "text" ? diffRes.content[0].text : "";
      expect(diffText).toContain("hello world");

      // Continuing via write agent://<id> resumes the stopped agent
      const contRes = await writeInternalUrl(
        `agent://${coder.id}`,
        "please finish the change",
        { cwd: repoDir, metadata: { sessionId: lead.id } },
        h.kernel,
      );
      expect(contRes?.isError).not.toBe(true);
      await waitForStatus(h.agents, coder.id, "running");
    } finally {
      h.cleanup();
    }
  });

  it("rejects invalid stop_work inputs without stopping anything", async () => {
    const h = setupHarness();
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [{ agent: "scout", name: "保持运行", task: "Stay alive" }],
      });
      const rec = await waitForStatus(h.agents, batch.agents[0]!.id, "running");

      const invalidArgsList: Array<Record<string, unknown>> = [
        {},
        { all: false },
        { targets: [] },
        { all: true, targets: [rec.id] },
        { targets: [""] },
        { targets: ["   "] },
        { all: "true" },
        { includeServices: "yes" },
        { targets: rec.id },
      ];
      for (const args of invalidArgsList) {
        const res = await h.agentTools.callTool(
          { id: "bad", name: "stop_work", arguments: args },
          { cwd: h.cwd, metadata: { sessionId: lead.id } },
        );
        expect(res.isError).toBe(true);
        expect(h.agents.findAgent(rec.id)?.status).toBe("running");
      }
    } finally {
      h.cleanup();
    }
  });

  it("session.abort supports jobs=true to kill non-service background jobs in the session tree while keeping services", async () => {
    const kernel = createKernel();
    const rt = makeHoldableRuntime();
    kernel.services.register("runtime", rt.runtime);
    const router = new CoreRpcRouter(kernel);
    const bashJobs = kernel.services.get<BashJobManager>("bashJobs");
    try {
      const created = (await router.dispatch("session.create", {
        cwd: makeTempDir("mira-abort-jobs-"),
      })) as { id: string };
      const leadId = created.id;

      await bashJobs.execute(
        { command: "sleep 30", async: true },
        { cwd: process.cwd(), metadata: { sessionId: leadId } },
      );
      await bashJobs.execute(
        { command: "sleep 30", name: "kept-svc" },
        { cwd: process.cwd(), metadata: { sessionId: leadId } },
      );

      // Without jobs flag: background job keeps running and no stoppedJobsCount field
      const resNoJobs = (await router.dispatch("session.abort", {
        sessionId: leadId,
      })) as { ok: boolean; stoppedJobsCount?: number };
      expect(resNoJobs.ok).toBe(true);
      expect(resNoJobs.stoppedJobsCount).toBeUndefined();
      expect(bashJobs.listJobs(leadId).find((j) => j.kind === "job")?.status).toBe("running");

      // With cascade: true, jobs: true: non-service job is killed, service stays running
      const resWithJobs = (await router.dispatch("session.abort", {
        sessionId: leadId,
        cascade: true,
        jobs: true,
      })) as { ok: boolean; stoppedJobsCount?: number };
      expect(resWithJobs.ok).toBe(true);
      expect(resWithJobs.stoppedJobsCount).toBe(1);
      expect(bashJobs.listJobs(leadId).find((j) => j.kind === "job")?.status).toBe("killed");
      expect(bashJobs.listJobs(leadId).find((j) => j.kind === "service")?.status).toBe("running");
    } finally {
      bashJobs.disposeAll();
      await router.dispose();
      rt.releaseAll();
    }
  });

  it("exposes stop_work through selectToolsForExternalMcpBridge for external runtimes", () => {
    const selected = selectToolsForExternalMcpBridge(
      [
        {
          name: "read",
          label: "Read",
          description: "read",
          inputSchema: { type: "object" },
          execute: async () => ({ content: [] }),
        },
        {
          name: WRITE_TOOL_DEFINITION.name,
          label: "Write",
          description: WRITE_TOOL_DEFINITION.description,
          inputSchema: WRITE_TOOL_DEFINITION.inputSchema,
          execute: async () => ({ content: [] }),
        },
        {
          name: STOP_WORK_TOOL_DEFINITION.name,
          label: "Stop Work",
          description: STOP_WORK_TOOL_DEFINITION.description,
          inputSchema: STOP_WORK_TOOL_DEFINITION.inputSchema,
          readOnlyHint: true,
          toolClass: "read-only",
          execute: async () => ({ content: [] }),
        },
      ],
      { nativeWorkspaceTools: true },
    );

    const names = selected.map((t) => t.name);
    expect(names).toContain("stop_work");
    expect(names).toContain("mira_write_resource");
    expect(names).not.toContain("write");
  });

  it("supports todo drop with all=true and rejects combining all=true with id", async () => {
    const kernel = createKernel();
    const todos = new TodoManager(kernel);
    await todos.execute(
      {
        action: "init",
        items: [
          { id: "t1", text: "Completed", status: "done" },
          { id: "t2", text: "Already dropped", status: "dropped" },
          { id: "t3", text: "In progress", status: "active" },
          { id: "t4", text: "Waiting", status: "pending" },
        ],
      },
      { cwd: process.cwd(), metadata: { sessionId: "s1" } },
    );

    const badRes = await todos.execute(
      { action: "drop", all: true, id: "t3" },
      { cwd: process.cwd(), metadata: { sessionId: "s1" } },
    );
    expect(badRes.isError).toBe(true);

    const okRes = await todos.execute(
      { action: "drop", all: true },
      { cwd: process.cwd(), metadata: { sessionId: "s1" } },
    );
    expect(okRes.isError).not.toBe(true);
    const items = await todos.getTodos("s1");
    expect(items.map((i) => [i.id, i.status])).toEqual([
      ["t1", "done"],
      ["t2", "dropped"],
      ["t3", "dropped"],
      ["t4", "dropped"],
    ]);
  });

  it("injects the English stop-work rule into main sessions (team mode off) and keeps it out of subagents", async () => {
    const h = setupHarness();
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const leadPrompt = h.rt.createCalls[0]?.opts.systemPrompt ?? "";
      expect(leadPrompt).toContain(
        BUILTIN_PROMPT_TEMPLATES["session.stopWorkRule"].defaultContent,
      );

      const child = await h.sessions.createSession({
        cwd: h.cwd,
        metadata: { parentSessionId: lead.id, isSubagent: true, role: "task" },
      });
      const childCall = h.rt.createCalls[1]!;
      expect(child.id).toBeTruthy();
      expect(childCall.opts.systemPrompt ?? "").not.toContain(
        BUILTIN_PROMPT_TEMPLATES["session.stopWorkRule"].defaultContent,
      );
    } finally {
      h.cleanup();
    }
  });

  it("session.abort with cascade+jobs on an idle lead gives the same no-wake guarantees as stop_work all=true, and later spawn lifts suppression", async () => {
    const h = setupHarness({ maxConcurrent: 2 });
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const checkSessionRigorReadiness = vi.fn(async () => ({
        ok: false,
        level: "strict",
        hasChanges: true,
        headSha: "abc123",
        treeHash: "tree123",
        missing: [{ kind: "qa", roles: ["qa"], command: "dispatch qa", reason: "missing qa" }],
        targets: [],
      }));
      h.kernel.services.register("teamMode", {
        getStatus: () => ({ mode: "on" }),
        checkSessionRigorReadiness,
      });

      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [
          { agent: "scout", name: "检索甲", task: "Inspect A" },
          { agent: "scout", name: "检索乙", task: "Inspect B" },
          { agent: "scout", name: "检索丙", task: "Inspect C (queued)" },
        ],
      });
      const runningIds = batch.agents.slice(0, 2).map((a) => a.id);
      const queuedId = batch.agents[2]!.id;
      for (const id of runningIds) {
        await waitForStatus(h.agents, id, "running");
      }
      expect(h.agents.findAgent(queuedId)?.status).toBe("queued");

      await h.bashJobs.execute(
        { command: "sleep 30", async: true },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      await h.bashJobs.execute(
        { command: "sleep 30", name: "keep-service" },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      const bgJob = h.bashJobs.listJobs(lead.id).find((j) => j.kind === "job")!;
      const svcJob = h.bashJobs.listJobs(lead.id).find((j) => j.kind === "service")!;

      // Seed pending inbox report from stopped agent and a silence notice while lead is idle
      expect(h.sessions.getSession(lead.id)?.status).toBe("idle");
      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "agent.result",
        sourceId: runningIds[0]!,
        payload: { title: "Late agent result", agentId: runningIds[0]!, body: "stale" },
      });
      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "job.finished",
        sourceId: bgJob.id,
        payload: { title: "Late job finish", body: "stale" },
      });
      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "system.notice",
        sourceId: "silence:lead:qa",
        payload: { title: "Silence watch", message: "stale" },
      });

      const leadPromptsBefore = h.rt.prompts.filter(
        (p) => p.sessionId === h.rt.createCalls[0]!.sessionId,
      ).length;
      const events: Array<{ sessionId: string; scope: string }> = [];
      const offEvent = h.kernel.events.on<{ sessionId: string; scope: string }>(
        SESSION_WORK_STOPPED_TOPIC,
        (p) => events.push(p),
      );

      const abortRes = await h.sessions.abort(lead.id, {
        cascade: true,
        jobs: true,
      });
      offEvent();

      expect(abortRes.stoppedAgentsCount).toBe(3);
      expect(abortRes.stoppedJobsCount).toBe(1);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ sessionId: lead.id, scope: "all" });

      // All running + queued aborted (no promotion) with user termination, job killed, service kept
      for (const a of batch.agents) {
        const rec = h.agents.findAgent(a.id);
        expect(rec?.status).toBe("aborted");
        expect(rec?.termination?.by).toBe("user");
        expect(rec?.termination?.trigger).toBe("session_abort");
      }
      expect(h.bashJobs.listJobs(lead.id).find((j) => j.id === bgJob.id)?.status).toBe("killed");
      expect(h.bashJobs.listJobs(lead.id).find((j) => j.id === svcJob.id)?.status).toBe("running");

      // Wait briefly to confirm no delayed lead turn or undelivered inbox items remain
      await new Promise((r) => setTimeout(r, 120));
      const leadPromptsAfter = h.rt.prompts.filter(
        (p) => p.sessionId === h.rt.createCalls[0]!.sessionId,
      ).length;
      expect(leadPromptsAfter).toBe(leadPromptsBefore);
      expect(await h.inbox.list(lead.id, { includeDelivered: false })).toEqual([]);

      // Silence watch must remain suppressed (pre-enqueue and pre-delivery)
      const silenceRes = await h.agents.checkSilenceWatch(lead.id);
      expect(silenceRes.woken).toBe(false);
      expect(checkSessionRigorReadiness).not.toHaveBeenCalled();
      expect(await h.agents.revalidateSilenceNotice(lead.id, "abc:qa")).toBe("withdraw");

      // A later spawn lifts suppression
      await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [{ agent: "scout", name: "新检索", task: "Fresh task" }],
      });
      await h.agents.stopAll({ sessionId: lead.id });
      const silenceAfterSpawn = await h.agents.checkSilenceWatch(lead.id);
      expect(silenceAfterSpawn.woken).toBe(true);
      expect(checkSessionRigorReadiness).toHaveBeenCalled();
    } finally {
      h.cleanup();
    }
  });

  it("session.abort with cascade+jobs on a subagent leaves siblings, unrelated inbox items, and root silence watch alone", async () => {
    const h = setupHarness({ maxConcurrent: 4 });
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const checkSessionRigorReadiness = vi.fn(async () => ({
        ok: false,
        level: "strict",
        hasChanges: true,
        headSha: "abc123",
        treeHash: "tree123",
        missing: [{ kind: "qa", roles: ["qa"], command: "dispatch qa", reason: "missing qa" }],
        targets: [],
      }));
      h.kernel.services.register("teamMode", {
        getStatus: () => ({ mode: "on" }),
        checkSessionRigorReadiness,
      });

      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [
          { agent: "task", name: "编码甲", task: "Work A" },
          { agent: "scout", name: "检索乙", task: "Work B" },
        ],
      });
      const agentA = await waitForStatus(h.agents, batch.agents[0]!.id, "running");
      const agentB = await waitForStatus(h.agents, batch.agents[1]!.id, "running");

      const nestedBatch = await h.agents.spawn({
        parentSessionId: agentA.childSessionId!,
        cwd: h.cwd,
        tasks: [{ agent: "scout", name: "嵌套子", task: "Nested work" }],
      });
      const nestedChild = await waitForStatus(h.agents, nestedBatch.agents[0]!.id, "running");

      // Pause inbox delivery on subagent so we can inspect remaining pending items directly
      const unrelatedSourceId = "unrelated-peer-notice";
      await h.inbox.enqueue({
        sessionId: agentA.childSessionId!,
        kind: "agent.result",
        sourceId: nestedChild.id,
        payload: { title: "Stopped nested result", agentId: nestedChild.id, body: "stale" },
      });
      await h.inbox.enqueue({
        sessionId: agentA.childSessionId!,
        kind: "system.notice",
        sourceId: "core-recovery",
        payload: { title: "Core recovery", message: "keep me" },
      });
      await h.inbox.enqueue({
        sessionId: agentA.childSessionId!,
        kind: "agent.result",
        sourceId: unrelatedSourceId,
        payload: { title: "Sibling note", agentId: agentB.id, body: "keep me" },
      });

      const events: Array<{ sessionId: string; scope: string }> = [];
      const offEvent = h.kernel.events.on<{ sessionId: string; scope: string }>(
        SESSION_WORK_STOPPED_TOPIC,
        (p) => events.push(p),
      );

      const abortRes = await h.sessions.abort(agentA.childSessionId!, {
        cascade: true,
        jobs: true,
      });
      offEvent();

      expect(abortRes.stoppedAgentsCount).toBe(1);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        sessionId: agentA.childSessionId!,
        scope: "targets",
      });

      expect(h.agents.findAgent(nestedChild.id)?.status).toBe("aborted");
      expect(h.agents.findAgent(agentB.id)?.status).toBe("running");

      // Stopped nested agent's item dropped; unrelated items kept
      const pendingOnSub = await h.inbox.list(agentA.childSessionId!, {
        includeDelivered: false,
      });
      expect(pendingOnSub.map((i) => i.sourceId)).not.toContain(nestedChild.id);
      expect(pendingOnSub.map((i) => i.sourceId)).toContain("core-recovery");
      expect(pendingOnSub.map((i) => i.sourceId)).toContain(unrelatedSourceId);

      // Root silence watch is NOT suppressed (the idle trigger may trigger it automatically on idle)
      h.rt.setHoldTurns(false);
      h.rt.releaseAll();
      await waitForStatus(h.agents, agentB.id, "idle");
      const silenceRes = await h.agents.checkSilenceWatch(lead.id);
      expect(checkSessionRigorReadiness).toHaveBeenCalled();
      const allLeadInbox = await h.inbox.list(lead.id, { includeDelivered: true });
      expect(
        silenceRes.woken || allLeadInbox.some((i) => i.sourceId === "silence:tree123:qa"),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("session.abort with cascade only keeps present behaviour (no silence suppression, no inbox drop, no work_stopped event)", async () => {
    const h = setupHarness({ maxConcurrent: 2 });
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const checkSessionRigorReadiness = vi.fn(async () => ({
        ok: false,
        level: "strict",
        hasChanges: true,
        headSha: "abc123",
        treeHash: "tree123",
        missing: [{ kind: "qa", roles: ["qa"], command: "dispatch qa", reason: "missing qa" }],
        targets: [],
      }));
      h.kernel.services.register("teamMode", {
        getStatus: () => ({ mode: "on" }),
        checkSessionRigorReadiness,
      });

      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [{ agent: "scout", name: "检索一", task: "Work" }],
      });
      const rec = await waitForStatus(h.agents, batch.agents[0]!.id, "running");

      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "system.notice",
        sourceId: "silence:lead:qa",
        payload: { title: "Keep silence notice", message: "still pending" },
      });

      const events: unknown[] = [];
      const offEvent = h.kernel.events.on(SESSION_WORK_STOPPED_TOPIC, (p) =>
        events.push(p),
      );

      const abortRes = await h.sessions.abort(lead.id, { cascade: true });
      offEvent();

      expect(abortRes.stoppedAgentsCount).toBe(1);
      expect(h.agents.findAgent(rec.id)?.status).toBe("aborted");
      expect(events).toEqual([]);

      const pending = await h.inbox.list(lead.id, { includeDelivered: false });
      expect(pending.map((i) => i.sourceId)).toContain("silence:lead:qa");

      const silenceRes = await h.agents.checkSilenceWatch(lead.id);
      expect(checkSessionRigorReadiness).toHaveBeenCalled();
      const allLeadInbox = await h.inbox.list(lead.id, { includeDelivered: true });
      expect(
        silenceRes.woken || allLeadInbox.some((i) => i.sourceId === "silence:tree123:qa"),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("stops a verifier via stop_work and session.abort without enqueueing verifier-terminated notice", async () => {
    const h = setupHarness({ maxConcurrent: 4 });
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      // Case 1: stop_work records termination.by = "lead" and sends no verifier-terminated notice
      const b1 = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [{ agent: "qa", name: "核验甲", task: "Verify A" }],
      });
      const v1 = await waitForStatus(h.agents, b1.agents[0]!.id, "running");
      const swRes = await h.agentTools.callTool(
        { id: "sw-v1", name: "stop_work", arguments: { all: true } },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      expect(swRes.isError).not.toBe(true);
      const stoppedV1 = h.agents.findAgent(v1.id);
      expect(stoppedV1?.status).toBe("aborted");
      expect(stoppedV1?.termination?.by).toBe("lead");
      expect(stoppedV1?.termination?.trigger).toBe("stop_work");
      await new Promise((r) => setTimeout(r, 80));
      const pending1 = await h.inbox.list(lead.id, { includeDelivered: true });
      expect(pending1.filter((i) => i.sourceId === `verifier-terminated:${v1.id}`)).toEqual([]);

      // Case 2: session.abort({ cascade: true, jobs: true }) records termination.by = "user" and sends no verifier-terminated notice
      const b2 = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [{ agent: "qa", name: "核验乙", task: "Verify B" }],
      });
      const v2 = await waitForStatus(h.agents, b2.agents[0]!.id, "running");
      await h.sessions.abort(lead.id, { cascade: true, jobs: true });
      const stoppedV2 = h.agents.findAgent(v2.id);
      expect(stoppedV2?.status).toBe("aborted");
      expect(stoppedV2?.termination?.by).toBe("user");
      expect(stoppedV2?.termination?.trigger).toBe("session_abort");
      await new Promise((r) => setTimeout(r, 80));
      const pending2 = await h.inbox.list(lead.id, { includeDelivered: true });
      expect(pending2.filter((i) => i.sourceId === `verifier-terminated:${v2.id}`)).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it("full stop with suppressWakeups still promotes another root session's queued agent while keeping stopped tree aborted and lead unwoken", async () => {
    const h = setupHarness({ maxConcurrent: 1 });
    try {
      const leadA = await h.sessions.createSession({ cwd: h.cwd });
      const leadB = await h.sessions.createSession({ cwd: h.cwd });

      const checkSessionRigorReadiness = vi.fn(async () => ({
        ok: false,
        level: "strict",
        hasChanges: true,
        headSha: "abc123",
        treeHash: "tree123",
        missing: [{ kind: "qa", roles: ["qa"], command: "dispatch qa", reason: "missing qa" }],
        targets: [],
      }));
      h.kernel.services.register("teamMode", {
        getStatus: () => ({ mode: "on" }),
        checkSessionRigorReadiness,
      });

      const batchA = await h.agents.spawn({
        parentSessionId: leadA.id,
        cwd: h.cwd,
        tasks: [
          { agent: "scout", name: "甲一", task: "A1 running" },
          { agent: "scout", name: "甲二", task: "A2 queued" },
        ],
      });
      const a1 = await waitForStatus(h.agents, batchA.agents[0]!.id, "running");
      const a2Id = batchA.agents[1]!.id;
      expect(h.agents.findAgent(a2Id)?.status).toBe("queued");

      const batchB = await h.agents.spawn({
        parentSessionId: leadB.id,
        cwd: h.cwd,
        tasks: [{ agent: "scout", name: "乙一", task: "B1 queued behind A" }],
      });
      const b1Id = batchB.agents[0]!.id;
      expect(h.agents.findAgent(b1Id)?.status).toBe("queued");

      const stopRes = await h.agentTools.callTool(
        { id: "sw-cross", name: "stop_work", arguments: { all: true } },
        { cwd: h.cwd, metadata: { sessionId: leadA.id } },
      );
      expect(stopRes.isError).not.toBe(true);

      // Session B's queued agent MUST be promoted immediately (sweep is disabled)
      const b1 = await waitForStatus(h.agents, b1Id, "running");
      expect(b1.status).toBe("running");

      // None of session A's agents restart
      expect(h.agents.findAgent(a1.id)?.status).toBe("aborted");
      expect(h.agents.findAgent(a2Id)?.status).toBe("aborted");

      // Session A's lead is not woken
      await new Promise((r) => setTimeout(r, 80));
      expect(await h.inbox.list(leadA.id, { includeDelivered: false })).toEqual([]);
      const silenceRes = await h.agents.checkSilenceWatch(leadA.id);
      expect(silenceRes.woken).toBe(false);
      expect(checkSessionRigorReadiness).not.toHaveBeenCalled();
    } finally {
      h.cleanup();
    }
  });

  it("holds inbox delivery across stopAll so a firing timer never wakes an idle lead", async () => {
    const h = setupHarness({ maxConcurrent: 2 });
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [{ agent: "scout", name: "甲一", task: "A1" }],
      });
      const a1 = await waitForStatus(h.agents, batch.agents[0]!.id, "running");

      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "agent.result",
        sourceId: a1.id,
        payload: { title: "Stale report", agentId: a1.id, body: "stale" },
      });

      const leadRtId = h.rt.createCalls[0]!.sessionId;
      const promptsBefore = h.rt.prompts.filter((p) => p.sessionId === leadRtId).length;

      let releaseStopAll!: () => void;
      const stopAllEntered = new Promise<void>((resolve) => {
        const origStopAll = h.agents.stopAll.bind(h.agents);
        vi.spyOn(h.agents, "stopAll").mockImplementationOnce(async (opts) => {
          resolve();
          await new Promise<void>((r) => {
            releaseStopAll = r;
          });
          return origStopAll(opts);
        });
      });

      const abortPromise = h.sessions.abort(lead.id, { cascade: true, jobs: true });
      await stopAllEntered;

      // While stopAll is paused, simulate the debounce timer firing
      expect(h.inbox.isDeliveryHeld(lead.id)).toBe(true);
      const midDeliver = await h.inbox.deliver(lead.id, { force: false });
      expect(midDeliver.delivered).toBe(false);
      expect(midDeliver.reason).toBe("paused");

      releaseStopAll();
      await abortPromise;

      expect(h.inbox.isDeliveryHeld(lead.id)).toBe(false);
      expect(h.rt.prompts.filter((p) => p.sessionId === leadRtId).length).toBe(promptsBefore);
      expect(await h.inbox.list(lead.id, { includeDelivered: false })).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it("holds inbox delivery across stop_work during a steerable running turn and delivers unrelated items after release", async () => {
    const h = setupHarness({ maxConcurrent: 2 });
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const leadRtId = h.rt.createCalls[0]!.sessionId;

      // Start a non-user (steerable) running turn on the lead
      const turnPromise = h.sessions.beginPrompt(
        lead.id,
        { text: "background task" },
        { source: "inbox" },
      );
      expect(h.sessions.getSession(lead.id)?.status).toBe("running");

      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.cwd,
        tasks: [
          { agent: "scout", name: "被停", task: "Stop me" },
          { agent: "scout", name: "保留", task: "Keep me" },
        ],
      });
      const a1 = await waitForStatus(h.agents, batch.agents[0]!.id, "running");
      const a2 = await waitForStatus(h.agents, batch.agents[1]!.id, "running");

      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "agent.result",
        sourceId: a1.id,
        payload: { title: "Stale from a1", agentId: a1.id, body: "stale" },
      });
      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "agent.result",
        sourceId: a2.id,
        payload: { title: "Unrelated from a2", agentId: a2.id, body: "keep" },
      });

      const promptsBefore = h.rt.prompts.filter((p) => p.sessionId === leadRtId).length;

      let releaseStopAll!: () => void;
      const stopAllEntered = new Promise<void>((resolve) => {
        const origStopAll = h.agents.stopAll.bind(h.agents);
        vi.spyOn(h.agents, "stopAll").mockImplementationOnce(async (opts) => {
          resolve();
          await new Promise<void>((r) => {
            releaseStopAll = r;
          });
          return origStopAll(opts);
        });
      });

      const stopPromise = h.agentTools.callTool(
        { id: "sw-hold", name: "stop_work", arguments: { targets: [a1.id] } },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      await stopAllEntered;

      // Attempted non-forced delivery during stopAll must NOT steer into the running turn
      expect(h.inbox.isDeliveryHeld(lead.id)).toBe(true);
      const midDeliver = await h.inbox.deliver(lead.id, { force: false });
      expect(midDeliver.delivered).toBe(false);
      expect(midDeliver.reason).toBe("paused");
      expect(h.rt.prompts.filter((p) => p.sessionId === leadRtId).length).toBe(promptsBefore);

      releaseStopAll();
      await stopPromise;

      // Hold is released; a2's unrelated item is still pending and gets delivered after release
      expect(h.inbox.isDeliveryHeld(lead.id)).toBe(false);
      const remaining = await h.inbox.list(lead.id, { includeDelivered: false });
      expect(remaining.map((i) => i.sourceId)).toEqual([a2.id]);

      h.rt.release(leadRtId);
      await turnPromise;

      // Wait for automatic rescheduled delivery of a2's report
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if ((await h.inbox.list(lead.id, { includeDelivered: false })).length === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(await h.inbox.list(lead.id, { includeDelivered: false })).toEqual([]);
      expect(h.rt.prompts.filter((p) => p.sessionId === leadRtId).length).toBeGreaterThan(
        promptsBefore,
      );
    } finally {
      h.cleanup();
    }
  });

  it("releases the inbox delivery hold when stop_work throws", async () => {
    const h = setupHarness({ maxConcurrent: 2 });
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      vi.spyOn(h.agents, "stopAll").mockRejectedValueOnce(new Error("boom"));

      await expect(
        h.agentTools.callTool(
          { id: "sw-throw", name: "stop_work", arguments: { all: true } },
          { cwd: h.cwd, metadata: { sessionId: lead.id } },
        ),
      ).rejects.toThrow("boom");

      expect(h.inbox.isDeliveryHeld(lead.id)).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe("stop_work and abort with queued/waiting heavy tasks", () => {
  function setupHeavyHarness() {
    const h = setupHarness({ maxConcurrent: 4 });
    const slotDir = makeTempDir("mira-stop-work-slots-");
    const heavyTasks = new HeavyTaskService({
      kernel: h.kernel,
      slotDir,
      pollIntervalMs: 25,
      emitThrottleMs: 0,
      getConfig: () => ({
        enabled: true,
        slots: 1,
        patterns: ["^sh -c .*__heavy_marker__"],
      }),
    });
    h.kernel.services.register(HEAVY_TASKS_SERVICE_NAME, heavyTasks);
    return {
      ...h,
      heavyTasks,
      cleanup: () => {
        h.cleanup();
        heavyTasks.dispose();
      },
    };
  }

  it("stop_work(all: true) removes a queued async heavy job so it never starts or notifies", async () => {
    const h = setupHeavyHarness();
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const marker = path.join(h.cwd, "never-created-stop-all.txt");
      const notifications: Array<{ jobId: string; reason: string }> = [];
      h.bashJobs.onNotification((ev) => {
        notifications.push({ jobId: ev.job.id, reason: ev.reason });
      });

      const blocker = await h.heavyTasks.acquire({
        sessionId: "other-session",
        command: "bun test",
        cwd: h.cwd,
      });

      const cmd = `sh -c 'echo __heavy_marker__; echo ran > "${marker}"'`;
      const res = await h.bashJobs.execute(
        { command: cmd, async: true, notify: "__heavy_marker__" },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      expect(res.isError).toBeFalsy();
      const queuedJobs = h.bashJobs.listJobs(lead.id);
      expect(queuedJobs).toHaveLength(1);
      expect(queuedJobs[0]!.status).toBe("queued");

      const stopRes = await h.agentTools.callTool(
        { id: "sw-queued-all", name: "stop_work", arguments: { all: true } },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      expect(stopRes.isError).toBeFalsy();
      const parsed = JSON.parse(
        stopRes.content[0]?.type === "text" ? stopRes.content[0].text : "{}",
      ) as { stoppedJobs: Array<{ id: string }> };
      expect(parsed.stoppedJobs.map((j) => j.id)).toEqual([queuedJobs[0]!.id]);
      expect(h.bashJobs.listJobs(lead.id)[0]!.status).toBe("killed");
      expect(h.heavyTasks.snapshot().waiting).toHaveLength(0);

      // Release the blocking slot and wait: the cancelled queued job must never spawn or notify.
      blocker.release();
      await new Promise((r) => setTimeout(r, 150));

      expect(fs.existsSync(marker)).toBe(false);
      expect(h.bashJobs.listJobs(lead.id)[0]!.status).toBe("killed");
      expect(notifications).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it("stop_work(targets) matches and kills a queued async heavy job without starting it", async () => {
    const h = setupHeavyHarness();
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const marker = path.join(h.cwd, "never-created-stop-target.txt");
      const notifications: Array<{ jobId: string; reason: string }> = [];
      h.bashJobs.onNotification((ev) => {
        notifications.push({ jobId: ev.job.id, reason: ev.reason });
      });

      const blocker = await h.heavyTasks.acquire({
        sessionId: "other-session",
        command: "bun test",
        cwd: h.cwd,
      });

      const cmd = `sh -c 'echo __heavy_marker__; echo ran > "${marker}"'`;
      await h.bashJobs.execute(
        { command: cmd, async: true, notify: "__heavy_marker__" },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      const jobId = h.bashJobs.listJobs(lead.id)[0]!.id;

      const stopRes = await h.agentTools.callTool(
        { id: "sw-queued-target", name: "stop_work", arguments: { targets: [jobId] } },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      const parsed = JSON.parse(
        stopRes.content[0]?.type === "text" ? stopRes.content[0].text : "{}",
      ) as { stoppedJobs: Array<{ id: string }>; notFound: string[] };
      expect(parsed.stoppedJobs.map((j) => j.id)).toEqual([jobId]);
      expect(parsed.notFound).toEqual([]);

      blocker.release();
      await new Promise((r) => setTimeout(r, 150));

      expect(fs.existsSync(marker)).toBe(false);
      expect(notifications).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it("session.abort(cascade: true, jobs: true) removes a queued async heavy job without starting it", async () => {
    const h = setupHeavyHarness();
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const marker = path.join(h.cwd, "never-created-abort.txt");
      const notifications: Array<{ jobId: string; reason: string }> = [];
      h.bashJobs.onNotification((ev) => {
        notifications.push({ jobId: ev.job.id, reason: ev.reason });
      });

      const blocker = await h.heavyTasks.acquire({
        sessionId: "other-session",
        command: "bun test",
        cwd: h.cwd,
      });

      const cmd = `sh -c 'echo __heavy_marker__; echo ran > "${marker}"'`;
      await h.bashJobs.execute(
        { command: cmd, async: true, notify: "__heavy_marker__" },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      const jobId = h.bashJobs.listJobs(lead.id)[0]!.id;
      expect(h.bashJobs.listJobs(lead.id)[0]!.status).toBe("queued");

      const abortRes = await h.sessions.abort(lead.id, { cascade: true, jobs: true });
      expect(abortRes.stoppedJobsCount).toBe(1);
      expect(h.bashJobs.listJobs(lead.id)[0]!.status).toBe("killed");
      expect(h.bashJobs.listJobs(lead.id)[0]!.id).toBe(jobId);

      blocker.release();
      await new Promise((r) => setTimeout(r, 150));

      expect(fs.existsSync(marker)).toBe(false);
      expect(notifications).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it("killed delayed-start heavy job sends no notify or completion notifications", async () => {
    const h = setupHeavyHarness();
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const notifications: Array<{ jobId: string; reason: string }> = [];
      h.bashJobs.onNotification((ev) => {
        notifications.push({ jobId: ev.job.id, reason: ev.reason });
      });

      const blocker = await h.heavyTasks.acquire({
        sessionId: "other-session",
        command: "bun test",
        cwd: h.cwd,
      });

      const cmd = `sh -c 'echo __heavy_marker__; trap "echo LATE_MATCH; exit 0" TERM; sleep 5'`;
      await h.bashJobs.execute(
        { command: cmd, async: true, notify: "LATE_MATCH" },
        { cwd: h.cwd, metadata: { sessionId: lead.id } },
      );
      const jobId = h.bashJobs.listJobs(lead.id)[0]!.id;
      expect(h.bashJobs.listJobs(lead.id)[0]!.status).toBe("queued");

      // Release blocker so the queued job starts running via the delayed-start path.
      blocker.release();
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const snap = h.bashJobs.listJobs(lead.id)[0];
        if (snap?.status === "running" && snap.outputTail.includes("__heavy_marker__")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(h.bashJobs.listJobs(lead.id)[0]!.status).toBe("running");

      // Kill it while running: neither the TERM trap's matching line nor process exit may notify.
      const abortRes = await h.sessions.abort(lead.id, { cascade: true, jobs: true });
      expect(abortRes.stoppedJobsCount).toBe(1);
      await new Promise((r) => setTimeout(r, 200));

      expect(h.bashJobs.listJobs(lead.id)[0]!.id).toBe(jobId);
      expect(h.bashJobs.listJobs(lead.id)[0]!.status).toBe("killed");
      expect(notifications).toEqual([]);
      expect(h.heavyTasks.snapshot().holders).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it("foreground command waiting for a heavy slot ends immediately when its session is aborted", async () => {
    const h = setupHeavyHarness();
    try {
      const lead = await h.sessions.createSession({ cwd: h.cwd });
      const marker = path.join(h.cwd, "never-created-fg-abort.txt");

      const blocker = await h.heavyTasks.acquire({
        sessionId: "other-session",
        command: "bun test",
        cwd: h.cwd,
      });

      // Mirror runtime session abort: aborting the session aborts the active tool call's AbortController.
      const toolAc = new AbortController();
      const leadRtId = h.rt.createCalls[0]!.sessionId;
      const origAbort = h.sessions.abort.bind(h.sessions);
      const waitEvents: Array<unknown> = [];

      const cmd = `sh -c 'echo __heavy_marker__; echo ran > "${marker}"'`;
      const execPromise = h.bashJobs.execute(
        { command: cmd, timeout: 60 },
        {
          cwd: h.cwd,
          signal: toolAc.signal,
          metadata: { sessionId: lead.id },
          report: (progress) => {
            if (progress.kind === "waiting") {
              waitEvents.push(progress.wait);
            }
          },
        },
      );

      // Wait until the foreground command enters the heavy-slot wait queue.
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && h.heavyTasks.snapshot().waiting.length === 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(h.heavyTasks.snapshot().waiting).toHaveLength(1);
      expect(waitEvents.length).toBeGreaterThanOrEqual(1);
      expect(waitEvents[0]).not.toBeNull();

      // Abort the session (and wire the runtime session abort to the tool signal).
      const abortHook = (async () => {
        await origAbort(lead.id, { cascade: true, jobs: true });
        if (h.rt.abortedSessions.has(leadRtId)) {
          toolAc.abort();
        }
      })();

      const [res] = await Promise.all([execPromise, abortHook]);
      expect(res.isError).toBe(true);
      expect(waitEvents[waitEvents.length - 1]).toBeNull();
      expect(h.heavyTasks.snapshot().waiting).toHaveLength(0);

      blocker.release();
      await new Promise((r) => setTimeout(r, 150));
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});
