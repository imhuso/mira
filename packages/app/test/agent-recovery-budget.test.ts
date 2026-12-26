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
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  RoleRegistry,
  SessionInboxService,
  SessionService,
} from "../src/index.ts";

function createSharedTestStore(): Store & {
  waitForKv<T>(key: string, predicate: (val: T | undefined) => boolean): Promise<T>;
  waitForInbox(
    sessionId: string,
    predicate: (rows: readonly InboxRecord[]) => boolean,
  ): Promise<readonly InboxRecord[]>;
} {
  const kvMap = new Map<string, unknown>();
  const kvListeners = new Set<() => void>();
  const events: StoredEvent[] = [];
  const inboxRows: InboxRecord[] = [];
  const inboxListeners = new Set<() => void>();
  const agentsMap = new Map<string, AgentRecord>();
  let seq = 0;
  let inboxSeq = 0;

  return {
    waitForKv<T>(key: string, predicate: (val: T | undefined) => boolean): Promise<T> {
      const cur = kvMap.get(key) as T | undefined;
      if (predicate(cur)) return Promise.resolve(cur as T);
      return new Promise<T>((resolve) => {
        const check = () => {
          const val = kvMap.get(key) as T | undefined;
          if (predicate(val)) {
            kvListeners.delete(check);
            resolve(val as T);
          }
        };
        kvListeners.add(check);
      });
    },
    waitForInbox(
      sessionId: string,
      predicate: (rows: readonly InboxRecord[]) => boolean,
    ): Promise<readonly InboxRecord[]> {
      const snap = () => inboxRows.filter((r) => r.sessionId === sessionId);
      const initial = snap();
      if (predicate(initial)) return Promise.resolve(initial);
      return new Promise<readonly InboxRecord[]>((resolve) => {
        const check = () => {
          const next = snap();
          if (predicate(next)) {
            inboxListeners.delete(check);
            resolve(next);
          }
        };
        inboxListeners.add(check);
      });
    },
    kv: {
      async get<T>(k: string) {
        return kvMap.get(k) as T | undefined;
      },
      async set<T>(k: string, v: T) {
        kvMap.set(k, v);
        for (const fn of [...kvListeners]) fn();
      },
      async delete(k: string) {
        return kvMap.delete(k);
      },
      async list(prefix?: string) {
        return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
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
          payload: input.payload,
        };
        events.push(rec);
        return rec;
      },
      async read<T>(query?: EventQuery): Promise<readonly StoredEvent<T>[]> {
        return events.filter((e) => {
          if (query?.streamId && e.streamId !== query.streamId) return false;
          if (query?.type && e.type !== query.type) return false;
          if (query?.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          return true;
        }) as StoredEvent<T>[];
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
          payload: item.payload,
          createdAt: item.createdAt ?? Date.now(),
          attempt: 0,
        };
        inboxRows.push(rec);
        for (const fn of [...inboxListeners]) fn();
        return rec;
      },
      async list(sessionId: string, options?: { readonly includeDelivered?: boolean }) {
        return inboxRows.filter(
          (r) =>
            r.sessionId === sessionId &&
            (options?.includeDelivered || r.deliveredAt === undefined),
        );
      },
      async listAllPending() {
        return inboxRows.filter((r) => r.deliveredAt === undefined);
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
        agentsMap.set(r.id, { ...r });
      },
      async get(id: string) {
        return agentsMap.get(id);
      },
      async getByChildSessionId(cid: string) {
        for (const r of agentsMap.values()) {
          if (r.childSessionId === cid) return r;
        }
        return undefined;
      },
      async list(query?: AgentQuery) {
        return [...agentsMap.values()].filter((r) => {
          if (query?.parentSessionId && r.parentSessionId !== query.parentSessionId) {
            return false;
          }
          return true;
        });
      },
      async delete(id: string) {
        return agentsMap.delete(id);
      },
    },
    async close() {},
  };
}

function makeFakeRuntime(options: {
  readonly holdSession?: boolean;
  readonly emitToolStarts?: number;
  readonly emitUsageTokens?: number;
  readonly idPrefix?: string;
} = {}) {
  let seq = 0;
  const idPrefix = options.idPrefix ?? "rt_";
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const promptWaiters = new Set<() => void>();
  const capabilities: RuntimeCapabilities = {
    subagents: true,
    sessionResume: true,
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

  const makeSession = (ref: SessionRef): RuntimeSession => {
    let abortReject: ((err: Error) => void) | undefined;
    let aborted = false;
    return {
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        prompts.push({ sessionId: ref.sessionId, text: input.text });
        for (const fn of [...promptWaiters]) fn();
        if (options.holdSession) {
          if (aborted) {
            throw new Error(`Session "${ref.sessionId}" is disposed`);
          }
          await new Promise<void>((_, reject) => {
            abortReject = reject;
          });
        }
        if (options.emitToolStarts) {
          for (let i = 0; i < options.emitToolStarts; i++) {
            yield { type: "tool.start", id: `t_${i}`, name: "read", input: {} };
            yield { type: "tool.end", id: `t_${i}`, output: "ok" };
          }
        }
        if (options.emitUsageTokens) {
          yield {
            type: "usage",
            tokens: { inputTokens: options.emitUsageTokens, outputTokens: 100 },
          };
        }
        yield { type: "text.delta", text: "Resumed and completed" };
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
      return makeSession({
        runtimeId: "pi",
        sessionId: `${idPrefix}${++seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef) {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };

  const waitForPrompt = (
    predicate: (entry: { sessionId: string; text: string }) => boolean,
  ): Promise<{ sessionId: string; text: string }> => {
    const found = prompts.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise<{ sessionId: string; text: string }>((resolve) => {
      const check = () => {
        const hit = prompts.find(predicate);
        if (hit) {
          promptWaiters.delete(check);
          resolve(hit);
        }
      };
      promptWaiters.add(check);
    });
  };

  return { runtime, prompts, waitForPrompt };
}

function waitForAgentsIdle(
  kernel: Kernel,
  agents: AgentService,
  agentIds: readonly string[],
): Promise<void> {
  const allIdle = () => agentIds.every((id) => agents.findAgent(id)?.status === "idle");
  if (allIdle()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = kernel.events.on("agent.updated", () => {
      if (allIdle()) {
        off();
        resolve();
      }
    });
    if (allIdle()) {
      off();
      resolve();
    }
  });
}

function waitForSessionIdle(
  kernel: Kernel,
  sessions: SessionService,
  sessionId: string,
): Promise<void> {
  if (sessions.getSession(sessionId)?.status === "idle") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = kernel.events.on("session.updated", () => {
      if (sessions.getSession(sessionId)?.status === "idle") {
        off();
        resolve();
      }
    });
    if (sessions.getSession(sessionId)?.status === "idle") {
      off();
      resolve();
    }
  });
}

describe("T6 Core Restart Recovery, Soft Request Budget, and Compaction Threshold", () => {
  it("resumes running agents and promotes queued agents after Core restart, notifying parent inbox", async () => {
    const store = createSharedTestStore();

    // Core 1: spawn 2 agents with maxConcurrent=1 while child hangs (simulating mid-turn crash)
    const kernel1 = createKernel();
    kernel1.services.register("store", store);
    const rt1 = makeFakeRuntime({ holdSession: true });
    kernel1.services.register("runtime", rt1.runtime);
    const sessions1 = new SessionService(kernel1);
    const roles1 = new RoleRegistry(kernel1);
    const inbox1 = new SessionInboxService(kernel1, sessions1, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents1 = new AgentService(kernel1, sessions1, roles1, inbox1, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 1,
        yieldReminderMax: 0,
      }),
    });

    const parent = await sessions1.createSession({ cwd: "/tmp" });
    await sessions1.updateSession(parent.id, { title: "Lead session" });
    const { agents: spawned } = await agents1.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "scout", name: "running-1", task: "Long work 1" },
        { agent: "scout", name: "queued-2", task: "Queued work 2" },
      ],
    });
    expect(spawned[0]!.status).toBe("running");
    expect(spawned[1]!.status).toBe("queued");

    // Simulate Core 1 crash/shutdown
    agents1.dispose();
    inbox1.dispose();

    // Core 2: restart against same store
    const kernel2 = createKernel();
    kernel2.services.register("store", store);
    const rt2 = makeFakeRuntime({ holdSession: false, idPrefix: "rt2_" });
    kernel2.services.register("runtime", rt2.runtime);
    const sessions2 = new SessionService(kernel2);
    await sessions2.hydrateFromStore();
    const roles2 = new RoleRegistry(kernel2);
    const inbox2 = new SessionInboxService(kernel2, sessions2, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents2 = new AgentService(kernel2, sessions2, roles2, inbox2, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 2,
        yieldReminderMax: 0,
        restoreOnRestart: true,
      }),
    });

    const promptCalls: { sessionId: string; text: string; options?: { source?: string; noticeKind?: string } }[] = [];
    const origPrompt = sessions2.prompt.bind(sessions2);
    sessions2.prompt = ((sessionId: string, input: { text: string }, options?: { source?: string; noticeKind?: string }) => {
      promptCalls.push({ sessionId, text: input.text, ...(options ? { options } : {}) });
      return origPrompt(sessionId, input as never, options as never);
    }) as typeof sessions2.prompt;

    await agents2.hydrateFromStore();
    await waitForAgentsIdle(kernel2, agents2, [spawned[0]!.id, spawned[1]!.id]);
    await rt2.waitForPrompt(
      (p) =>
        p.sessionId === parent.id &&
        p.text.includes("automatically resumed after restart"),
    );
    await waitForSessionIdle(kernel2, sessions2, parent.id);

    // The resumed subagent turn must be a folded system notice, not a user message.
    const resumeCall = promptCalls.find(
      (c) => c.sessionId === spawned[0]!.childSessionId && c.text.startsWith("Core restarted"),
    );
    expect(resumeCall?.options).toMatchObject({ source: "system", noticeKind: "restart-resume" });

    // Both running-1 and queued-2 should have resumed/started and completed!
    expect(agents2.findAgent(spawned[0]!.id)?.status).toBe("idle");
    expect(agents2.findAgent(spawned[1]!.id)?.status).toBe("idle");

    // Parent should have received the "Agents resumed after restart" notice
    const noticePrompt = rt2.prompts.find(
      (p) =>
        p.sessionId === parent.id &&
        p.text.includes("automatically resumed after restart"),
    );
    expect(noticePrompt).toBeDefined();

    agents2.dispose();
    inbox2.dispose();
  });

  it("injects soft request budget and compaction threshold reminders", async () => {
    const kernel = createKernel();
    const rt = makeFakeRuntime({ emitToolStarts: 3, emitUsageTokens: 100_000 });
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        agentSoftRequestBudget: 2,
        agentCompactionThreshold: 70,
        yieldReminderMax: 0,
      }),
    });

    const promptCalls: { text: string; options?: { source?: string; noticeKind?: string } }[] = [];
    const origPrompt = sessions.prompt.bind(sessions);
    sessions.prompt = ((sessionId: string, input: { text: string }, options?: { source?: string; noticeKind?: string }) => {
      promptCalls.push({ text: input.text, ...(options ? { options } : {}) });
      return origPrompt(sessionId, input as never, options as never);
    }) as typeof sessions.prompt;

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "budget-worker", task: "Heavy work" }],
    });
    const childId = spawned[0]!.childSessionId!;

    await waitForAgentsIdle(kernel, agents, [spawned[0]!.id]);

    // Budget reminders are folded system notices, never user bubbles.
    const budgetCall = promptCalls.find((c) => c.text.includes("soft request budget"));
    expect(budgetCall?.options).toMatchObject({ source: "system", noticeKind: "budget-reminder" });

    const childPrompts = rt.prompts.filter((p) => p.sessionId === childId);
    expect(childPrompts.some((p) => p.text.includes("soft request budget"))).toBe(true);
    expect(childPrompts.some((p) => p.text.includes("Context threshold notice"))).toBe(true);

    agents.dispose();
  });

  it("keeps expired/killed subagent transcripts openable across restart and backfills legacy KV-missing child sessions", async () => {
    const store = createSharedTestStore();

    // Core 1
    const kernel1 = createKernel();
    kernel1.services.register("store", store);
    const rt1 = makeFakeRuntime({ holdSession: false });
    kernel1.services.register("runtime", rt1.runtime);
    const sessions1 = new SessionService(kernel1);
    const roles1 = new RoleRegistry(kernel1);
    const agents1 = new AgentService(kernel1, sessions1, roles1, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        agentIdleTtlMs: 100,
        yieldReminderMax: 0,
      }),
    });

    const parent = await sessions1.createSession({ cwd: "/tmp" });
    await sessions1.updateSession(parent.id, { title: "修复2288表单链路" });
    const { agents: spawned } = await agents1.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "scout", name: "定位根因", task: "Find root cause" },
        { agent: "scout", name: "静态门禁", task: "Run static gate" },
      ],
    });
    await waitForAgentsIdle(kernel1, agents1, [spawned[0]!.id, spawned[1]!.id]);

    const expiredAgent = spawned[0]!;
    const killedAgent = spawned[1]!;
    expect(expiredAgent.childSessionId).toBeDefined();
    expect(killedAgent.childSessionId).toBeDefined();

    // Expire first agent and kill second agent
    await agents1.sweepExpiredIdleAgents(Date.now() + 1_000);
    expect(agents1.findAgent(expiredAgent.id)?.status).toBe("expired");
    await agents1.kill(killedAgent.id);
    expect(agents1.findAgent(killedAgent.id)?.status).toBe("killed");

    // Both child sessions remain inspectable before restart
    expect(sessions1.getSession(expiredAgent.childSessionId!)?.parentSessionId).toBe(parent.id);
    expect(sessions1.getSession(killedAgent.childSessionId!)?.parentSessionId).toBe(parent.id);
    expect((await sessions1.getHistory(expiredAgent.childSessionId!)).length).toBeGreaterThan(0);
    expect((await sessions1.getHistory(killedAgent.childSessionId!)).length).toBeGreaterThan(0);

    // Simulate legacy pre-fix database where KV summary was deleted for killedAgent
    await store.kv.delete(`session:${killedAgent.childSessionId!}`);

    agents1.dispose();

    // Core 2: restart against same store
    const kernel2 = createKernel();
    kernel2.services.register("store", store);
    const rt2 = makeFakeRuntime({ holdSession: false, idPrefix: "rt2_" });
    kernel2.services.register("runtime", rt2.runtime);
    const sessions2 = new SessionService(kernel2);
    await sessions2.hydrateFromStore();

    // Both preserved and legacy KV-missing child sessions are restored & readable
    const restoredExpired = sessions2.getSession(expiredAgent.childSessionId!);
    const restoredKilled = sessions2.getSession(killedAgent.childSessionId!);
    expect(restoredExpired).toBeDefined();
    expect(restoredExpired?.parentSessionId).toBe(parent.id);
    expect(restoredKilled).toBeDefined();
    expect(restoredKilled?.parentSessionId).toBe(parent.id);
    expect(restoredKilled?.title).toBe("静态门禁");

    const histExpired = await sessions2.getHistory(expiredAgent.childSessionId!);
    const histKilled = await sessions2.getHistory(killedAgent.childSessionId!);
    expect(histExpired.length).toBeGreaterThan(0);
    expect(histKilled.length).toBeGreaterThan(0);
  });

  it("preserves running/queued subagents across graceful shutdown and injects recovery brief into lead auto-resume", async () => {
    const store = createSharedTestStore();

    // Core 1: lead session is actively running while 1 subagent is running and 1 is queued
    const kernel1 = createKernel();
    kernel1.services.register("store", store);
    const rt1 = makeFakeRuntime({ holdSession: true });
    kernel1.services.register("runtime", rt1.runtime);
    const sessions1 = new SessionService(kernel1);
    const roles1 = new RoleRegistry(kernel1);
    const inbox1 = new SessionInboxService(kernel1, sessions1, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents1 = new AgentService(kernel1, sessions1, roles1, inbox1, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 1,
        yieldReminderMax: 0,
      }),
    });

    const parent = await sessions1.createSession({ cwd: "/tmp" });
    // Put lead session in active running turn (simulating blocked wait / mid-turn)
    const parentTurn = sessions1.beginPrompt(parent.id, { text: "批量开工" });
    void parentTurn.catch(() => {});

    const { agents: spawned } = await agents1.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "scout", name: "编码-A", task: "Implement feature A" },
        { agent: "scout", name: "编码-B", task: "Implement feature B" },
      ],
    });
    expect(spawned[0]!.status).toBe("running");
    expect(spawned[1]!.status).toBe("queued");

    // Graceful shutdown order: router services dispose BEFORE sessions.disposeAll()
    inbox1.dispose();
    agents1.dispose();
    await sessions1.disposeAll();

    // Persisted agent rows MUST stay running/queued (never clobbered to failed/disposed!)
    expect((await store.agents!.get(spawned[0]!.id))?.status).toBe("running");
    expect((await store.agents!.get(spawned[1]!.id))?.status).toBe("queued");
    expect((await store.kv.get<{ status?: string }>(`session:${parent.id}`))?.status).toBe("running");
    // No fake failure inbox items were enqueued during shutdown
    const pendingAfterShutdown = await store.inbox!.list(parent.id, { includeDelivered: true });
    expect(pendingAfterShutdown.filter((r) => r.kind === "agent.result")).toHaveLength(0);

    // Core 2: restart against same store, await hydration BEFORE triggerAutoResume()
    const kernel2 = createKernel();
    kernel2.services.register("store", store);
    const rt2 = makeFakeRuntime({ holdSession: false, idPrefix: "rt2_" });
    kernel2.services.register("runtime", rt2.runtime);
    const sessions2 = new SessionService(kernel2);
    await sessions2.hydrateFromStore();
    expect(sessions2.willAutoResume(parent.id)).toBe(true);
    const roles2 = new RoleRegistry(kernel2);
    const inbox2 = new SessionInboxService(kernel2, sessions2, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents2 = new AgentService(kernel2, sessions2, roles2, inbox2, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 2,
        yieldReminderMax: 0,
        restoreOnRestart: true,
      }),
    });
    kernel2.services.register("agents", agents2);

    await agents2.hydrateFromStore();
    const autoResumed = sessions2.triggerAutoResume();
    expect(autoResumed).toContain(parent.id);

    await rt2.waitForPrompt(
      (p) =>
        p.sessionId === parent.id &&
        p.text.includes("[Core Restart Recovery — Subagent Status]"),
    );
    await waitForAgentsIdle(kernel2, agents2, [spawned[0]!.id, spawned[1]!.id]);
    await waitForSessionIdle(kernel2, sessions2, parent.id);

    // Lead's auto-resume prompt MUST include the structured subagent recovery brief
    const leadResumePrompt = rt2.prompts.find(
      (p) =>
        p.sessionId === parent.id &&
        p.text.includes("[Core Restart Recovery — Subagent Status]"),
    );
    expect(leadResumePrompt).toBeDefined();
    expect(leadResumePrompt!.text).toContain("编码-A");
    expect(leadResumePrompt!.text).toContain("编码-B");

    // No redundant core-recovery inbox notice since lead already got it in auto-resume
    const allInbox = await store.inbox!.list(parent.id, { includeDelivered: true });
    expect(allInbox.filter((r) => r.sourceId === "core-recovery")).toHaveLength(0);

    // Both subagents resumed/promoted and completed cleanly
    expect(agents2.findAgent(spawned[0]!.id)?.status).toBe("idle");
    expect(agents2.findAgent(spawned[1]!.id)?.status).toBe("idle");

    inbox2.dispose();
    agents2.dispose();
  });

  it("notifies parent when restoreOnRestart=false aborts interrupted subagents", async () => {
    const store = createSharedTestStore();

    const kernel1 = createKernel();
    kernel1.services.register("store", store);
    const rt1 = makeFakeRuntime({ holdSession: true });
    kernel1.services.register("runtime", rt1.runtime);
    const sessions1 = new SessionService(kernel1);
    const roles1 = new RoleRegistry(kernel1);
    const inbox1 = new SessionInboxService(kernel1, sessions1);
    const agents1 = new AgentService(kernel1, sessions1, roles1, inbox1, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
      }),
    });

    const parent = await sessions1.createSession({ cwd: "/tmp" });
    await sessions1.updateSession(parent.id, { title: "Lead session" });
    const { agents: spawned } = await agents1.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "worker-x", task: "Work X" }],
    });
    expect(spawned[0]!.status).toBe("running");

    inbox1.dispose();
    agents1.dispose();
    await sessions1.disposeAll();

    // Core 2 with restoreOnRestart=false (parent was idle so notification goes via inbox)
    const kernel2 = createKernel();
    kernel2.services.register("store", store);
    const rt2 = makeFakeRuntime({ holdSession: false, idPrefix: "rt2_" });
    kernel2.services.register("runtime", rt2.runtime);
    const sessions2 = new SessionService(kernel2);
    await sessions2.hydrateFromStore();
    const roles2 = new RoleRegistry(kernel2);
    const inbox2 = new SessionInboxService(kernel2, sessions2, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents2 = new AgentService(kernel2, sessions2, roles2, inbox2, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        restoreOnRestart: false,
      }),
    });

    await agents2.hydrateFromStore();
    expect(agents2.findAgent(spawned[0]!.id)?.status).toBe("aborted");

    const inboxItems = await store.inbox!.list(parent.id, { includeDelivered: true });
    const notice = inboxItems.find((r) => r.sourceId === "core-recovery");
    expect(notice).toBeDefined();
    expect(String(notice?.payload?.body ?? "")).toContain("worker-x");
    expect(notice?.payload?.notice).toMatchObject({
      code: "agentsInterrupted",
      agents: [{ id: spawned[0]!.id, state: "aborted" }],
    });

    inbox2.dispose();
    agents2.dispose();
  });

  it("re-attaches AgentService lifecycle tracking when user manually continues a failed child session", async () => {
    const store = createSharedTestStore();
    const kernel = createKernel();
    kernel.services.register("store", store);
    const rt = makeFakeRuntime({ holdSession: false });
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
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
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("agents", agents);

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "manual-retry-worker", task: "Initial work" }],
    });
    await waitForAgentsIdle(kernel, agents, [spawned[0]!.id]);
    const childId = spawned[0]!.childSessionId!;

    // Simulate a previously failed agent record and restart into Core 2
    const existing = agents.findAgent(spawned[0]!.id)!;
    await store.agents!.upsert({
      ...existing,
      status: "failed",
      error: "Simulated transient failure",
    });
    inbox.dispose();
    agents.dispose();
    await sessions.disposeAll();

    const kernel2 = createKernel();
    kernel2.services.register("store", store);
    const rt2 = makeFakeRuntime({ holdSession: false, idPrefix: "rt2_" });
    kernel2.services.register("runtime", rt2.runtime);
    const sessions2 = new SessionService(kernel2);
    await sessions2.hydrateFromStore();
    const roles2 = new RoleRegistry(kernel2);
    const inbox2 = new SessionInboxService(kernel2, sessions2, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents2 = new AgentService(kernel2, sessions2, roles2, inbox2, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
      }),
    });
    kernel2.services.register("agents", agents2);
    await agents2.hydrateFromStore();
    expect(agents2.findAgent(spawned[0]!.id)?.status).toBe("failed");

    // User clicks Continue directly on the child subagent session
    await sessions2.continueSession(childId, { force: true, wait: true });
    await waitForAgentsIdle(kernel2, agents2, [spawned[0]!.id]);
    await store.waitForInbox(parent.id, (rows) =>
      rows.some(
        (r) =>
          r.kind === "agent.result" &&
          r.sourceId === spawned[0]!.id &&
          (String(r.payload?.title ?? "").includes("Completed") ||
            String(r.payload?.title ?? "").includes("Reported Early")),
      ),
    );

    // AgentService MUST have re-attached, cleared error, incremented continuationCount, and delivered result
    const after = agents2.findAgent(spawned[0]!.id)!;
    expect(after.status).toBe("idle");
    expect(after.error).toBeUndefined();
    expect(after.continuationCount).toBeGreaterThanOrEqual(1);

    const delivered = await store.inbox!.list(parent.id, { includeDelivered: true });
    expect(
      delivered.some(
        (r) =>
          r.kind === "agent.result" &&
          r.sourceId === spawned[0]!.id &&
          (String(r.payload?.title ?? "").includes("Completed") ||
            String(r.payload?.title ?? "").includes("Reported Early")),
      ),
    ).toBe(true);

    inbox2.dispose();
    agents2.dispose();
  });

  it("auto-recovers deleted worktree cwd back to projectCwd on restart and when spawning subagents", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-cwd-recover-"));
    const repoDir = path.join(tmpRoot, "repo");
    const wtDir = path.join(tmpRoot, "repo-worktrees", "issue-2293");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });

    try {
      const store = createSharedTestStore();
      // Persist a session whose cwd points to a worktree that is later deleted
      await store.kv.set("session:sess_wt_deleted", {
        id: "sess_wt_deleted",
        runtimeId: "pi",
        cwd: wtDir,
        projectCwd: repoDir,
        worktree: {
          enabled: true,
          repoRoot: repoDir,
          projectWorktreeDir: path.join(tmpRoot, "repo-worktrees"),
          path: wtDir,
          branch: "fix/issue-2293",
        },
        createdAt: Date.now() - 10_000,
        status: "idle",
        title: "Batch work",
        hasActivity: true,
        permissionMode: "auto",
      });

      // Delete the worktree directory on disk (simulating post-merge cleanup)
      fs.rmSync(wtDir, { recursive: true, force: true });

      const kernel = createKernel();
      kernel.services.register("store", store);
      const rt = makeFakeRuntime({ holdSession: false, idPrefix: "rt_wt_" });
      kernel.services.register("runtime", rt.runtime);
      const sessions = new SessionService(kernel);
      await sessions.hydrateFromStore();

      // Session cwd must have automatically recovered back to repoDir
      const restored = sessions.getSession("sess_wt_deleted");
      expect(restored?.cwd).toBe(repoDir);
      expect(restored?.worktree?.path).toBeUndefined();

      // Newly spawned subagent inherits the valid repoDir, not the deleted wtDir
      const roles = new RoleRegistry(kernel);
      const agents = new AgentService(kernel, sessions, roles, undefined, {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          yieldReminderMax: 0,
        }),
      });
      const { agents: spawned } = await agents.spawn({
        parentSessionId: "sess_wt_deleted",
        tasks: [{ agent: "scout", name: "check-prs", task: "Check PRs" }],
      });
      const childSummary = sessions.getSession(spawned[0]!.childSessionId!);
      expect(childSummary?.cwd).toBe(repoDir);

      agents.dispose();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("sends prompts queued during an upgrade drain after the Core restart", async () => {
    const store = createSharedTestStore();
    const kernel1 = createKernel();
    kernel1.services.register("store", store);
    kernel1.services.register("runtime", makeFakeRuntime().runtime);
    const sessions1 = new SessionService(kernel1);
    const s = await sessions1.createSession({ cwd: "/tmp" });
    await sessions1.updateSession(s.id, { title: "Idle session" });
    sessions1.setDraining(true);
    expect(sessions1.enqueuePrompt(s.id, { text: "held for new core" }).queued).toBe(true);
    await store.waitForKv<{ queuedPrompts?: readonly unknown[] }>(
      `session:${s.id}`,
      (val) => (val?.queuedPrompts?.length ?? 0) === 1,
    );

    const kernel2 = createKernel();
    kernel2.services.register("store", store);
    const rt2 = makeFakeRuntime({ idPrefix: "rt2_" });
    kernel2.services.register("runtime", rt2.runtime);
    const sessions2 = new SessionService(kernel2);
    await sessions2.hydrateFromStore();
    expect(sessions2.getQueue(s.id).map((q) => q.text)).toEqual(["held for new core"]);

    sessions2.triggerAutoResume();
    await rt2.waitForPrompt((p) => p.text === "held for new core");
    await waitForSessionIdle(kernel2, sessions2, s.id);
    expect(rt2.prompts.map((p) => p.text)).toEqual(["held for new core"]);
    expect(sessions2.getQueue(s.id)).toEqual([]);
  });
});
