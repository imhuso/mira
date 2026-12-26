import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ApprovalRequestId,
  Decision,
  PermissionMode,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type { AgentQuery, AgentRecord, AgentStore, KvStore, Store } from "@mira/store-api";
import {
  AGENT_UPDATED_TOPIC,
  APPROVAL_GRANT_KV_PREFIX,
  APPROVAL_GRANT_USED_KV_PREFIX,
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  HELD_APPROVAL_KV_PREFIX,
  QUEUE_TUNING_SHOW_DELAY_MS,
  RoleRegistry,
  SCHEDULER_STATE_KV_KEY,
  SESSION_EVENT_TOPIC,
  SessionService,
  StatusService,
  TeamWatchService,
  advanceFairState,
  canonicalJsonStringify,
  computeCanonicalArgsHash,
  computeQueueInfoMap,
  countSessionAgents,
  createEmptySchedulerState,
  extractExactApprovalInput,
  makeApprovalGrantUsedKey,
  resolveTeamMaxConcurrent,
  selectNextCandidate,
  type ApprovalGrantUsedMarker,
  type ApprovalRestartGrant,
  type HeldApprovalRecord,
  type PersistedSchedulerState,
  type SchedulerCandidate,
  type SchedulerHolder,
} from "../src/index.ts";

function makeTempDir(prefix = "mira-sched-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createInMemoryStore(): Store & { readonly kvMap: Map<string, unknown>; readonly agentMap: Map<string, AgentRecord> } {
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
          if (query?.parentSessionId && r.parentSessionId !== query.parentSessionId) return false;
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
    async append(ev: { readonly type: string; readonly payload: unknown; readonly streamId?: string; readonly id?: string; readonly timestamp?: number }) {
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
    kvMap,
    agentMap,
  } as unknown as Store & { readonly kvMap: Map<string, unknown>; readonly agentMap: Map<string, AgentRecord> };
}

function makeFakeCandidate(overrides: Partial<SchedulerCandidate> & { agentId: string }): SchedulerCandidate {
  return {
    name: overrides.agentId,
    role: "coder",
    parentSessionId: "s1",
    rootSessionId: "s1",
    projectKey: "/projA",
    projectCap: 6,
    queueIndex: 0,
    queuedAt: 1000,
    reviewsPeers: false,
    isResumer: false,
    waitingFor: [],
    ...overrides,
  };
}

function makeFakeHolder(overrides: Partial<SchedulerHolder> & { agentId: string }): SchedulerHolder {
  return {
    name: overrides.agentId,
    role: "coder",
    parentSessionId: "s1",
    rootSessionId: "s1",
    projectKey: "/projA",
    projectName: "projA",
    ...overrides,
  };
}

function makeInteractiveRuntime() {
  let seq = 0;
  const gates = new Map<string, () => void>();
  const approvalCalls = new Map<string, Array<{ req: ApprovalRequestId; decision: Decision }>>();
  const pendingApprovalResolvers = new Map<string, (d: Decision) => void>();
  const childApprovalRequests = new Set<string>();
  const childSessionByAgentName = new Map<string, string>();
  let holdTurnByMatch: (text: string) => boolean = () => true;
  let approvalActionByMatch: (text: string) => { action: string; detail: Record<string, unknown> } | undefined =
    () => undefined;
  let totalApprovalResponds = 0;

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
    const state = { aborted: false };
    return {
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        const approvalSpec = approvalActionByMatch(input.text);
        if (approvalSpec) {
          const reqId = `apr_${ref.sessionId}` as ApprovalRequestId;
          childApprovalRequests.add(reqId);
          yield {
            type: "approval.request",
            id: reqId,
            action: approvalSpec.action,
            detail: approvalSpec.detail,
          };
          const decision = await new Promise<Decision>((resolve) => {
            pendingApprovalResolvers.set(reqId, resolve);
          });
          if (state.aborted) {
            yield { type: "turn.end", reason: "aborted" };
            return;
          }
          yield {
            type: "text.delta",
            text: decision.kind === "allow" ? "EXECUTED_ONCE" : `DENIED:${decision.reason ?? ""}`,
          };
          if (holdTurnByMatch(`after:${input.text}`)) {
            await new Promise<void>((resolve) => {
              gates.set(ref.sessionId, resolve);
            });
          }
          yield { type: "turn.end", reason: state.aborted ? "aborted" : "done" };
          return;
        }
        if (!state.aborted && holdTurnByMatch(input.text)) {
          await new Promise<void>((resolve) => {
            gates.set(ref.sessionId, resolve);
          });
        }
        yield { type: "turn.end", reason: state.aborted ? "aborted" : "done" };
      },
      async abort() {
        state.aborted = true;
        gates.get(ref.sessionId)?.();
        gates.delete(ref.sessionId);
        const reqId = `apr_${ref.sessionId}`;
        const resolver = pendingApprovalResolvers.get(reqId);
        if (resolver) {
          pendingApprovalResolvers.delete(reqId);
          resolver({ kind: "deny", reason: "aborted" });
        }
      },
      async setModel() {},
      async setPermissionMode(_m: PermissionMode) {},
      async respond(req: ApprovalRequestId, decision: Decision) {
        totalApprovalResponds += 1;
        const list = approvalCalls.get(ref.sessionId) ?? [];
        list.push({ req, decision });
        approvalCalls.set(ref.sessionId, list);
        pendingApprovalResolvers.get(req)?.(decision);
        pendingApprovalResolvers.delete(req);
      },
      async dispose() {},
    };
  };

  const runtime: AgentRuntime = {
    id: "fake",
    capabilities: () => capabilities,
    async createSession(opts: SessionOptions) {
      return makeSession({ runtimeId: "fake", sessionId: `rt_${++seq}`, cwd: opts.cwd });
    },
    async resumeSession(ref: SessionRef) {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };

  return {
    runtime,
    gates,
    approvalCalls,
    childSessionByAgentName,
    getTotalApprovalResponds: () => totalApprovalResponds,
    setHoldTurnByMatch(fn: (text: string) => boolean) {
      holdTurnByMatch = fn;
    },
    setApprovalActionByMatch(
      fn: (text: string) => { action: string; detail: Record<string, unknown> } | undefined,
    ) {
      approvalActionByMatch = fn;
    },
    release(childSessionId: string) {
      const r = gates.get(childSessionId);
      if (r) {
        gates.delete(childSessionId);
        r();
      }
    },
    releaseAll() {
      for (const [, r] of gates) r();
      gates.clear();
    },
  };
}

async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

describe("agent-scheduler pure rules", () => {
  it("rotates fairly across projects even when one project has more sessions", () => {
    const fair = createEmptySchedulerState();
    const candidates = [
      makeFakeCandidate({ agentId: "a1", projectKey: "/projA", rootSessionId: "sA1", queueIndex: 0 }),
      makeFakeCandidate({ agentId: "a2", projectKey: "/projA", rootSessionId: "sA2", queueIndex: 1 }),
      makeFakeCandidate({ agentId: "a3", projectKey: "/projA", rootSessionId: "sA3", queueIndex: 2 }),
      makeFakeCandidate({ agentId: "b1", projectKey: "/projB", rootSessionId: "sB1", queueIndex: 3 }),
      makeFakeCandidate({ agentId: "b2", projectKey: "/projB", rootSessionId: "sB1", queueIndex: 4 }),
    ];

    const pickedOrder: string[] = [];
    let remaining = [...candidates];
    while (remaining.length > 0) {
      const pick = selectNextCandidate({
        globalCap: 6,
        totalInUse: 0,
        projectInUse: new Map(),
        holders: [],
        candidates: remaining,
        fairState: fair,
      });
      expect(pick).toBeDefined();
      pickedOrder.push(pick!.agentId);
      advanceFairState(fair, pick!);
      remaining = remaining.filter((c) => c.agentId !== pick!.agentId);
    }

    // Strict project alternation: A, B, A, B, A!
    expect(pickedOrder).toEqual(["a1", "b1", "a2", "b2", "a3"]);
  });

  it("rotates across root sessions within a single project", () => {
    const fair = createEmptySchedulerState();
    const candidates = [
      makeFakeCandidate({ agentId: "s1_a", projectKey: "/projA", rootSessionId: "s1", queueIndex: 0 }),
      makeFakeCandidate({ agentId: "s1_b", projectKey: "/projA", rootSessionId: "s1", queueIndex: 1 }),
      makeFakeCandidate({ agentId: "s2_a", projectKey: "/projA", rootSessionId: "s2", queueIndex: 2 }),
      makeFakeCandidate({ agentId: "s2_b", projectKey: "/projA", rootSessionId: "s2", queueIndex: 3 }),
    ];
    const order: string[] = [];
    let remaining = [...candidates];
    while (remaining.length > 0) {
      const pick = selectNextCandidate({
        globalCap: 4,
        totalInUse: 0,
        projectInUse: new Map(),
        holders: [],
        candidates: remaining,
        fairState: fair,
      })!;
      order.push(pick.agentId);
      advanceFairState(fair, pick);
      remaining = remaining.filter((c) => c.agentId !== pick.agentId);
    }
    expect(order).toEqual(["s1_a", "s2_a", "s1_b", "s2_b"]);
  });

  it("prioritizes verifiers (`reviewsPeers`) within a session, then gives authors a turn after 2 consecutive verifier starts", () => {
    const fair = createEmptySchedulerState();
    const candidates = [
      makeFakeCandidate({ agentId: "author1", reviewsPeers: false, queueIndex: 0 }),
      makeFakeCandidate({ agentId: "v1", reviewsPeers: true, queueIndex: 1 }),
      makeFakeCandidate({ agentId: "v2", reviewsPeers: true, queueIndex: 2 }),
      makeFakeCandidate({ agentId: "v3", reviewsPeers: true, queueIndex: 3 }),
    ];

    const queueMap = computeQueueInfoMap({
      globalCap: 1,
      totalInUse: 1,
      projectInUse: new Map([["/projA", 1]]),
      holders: [makeFakeHolder({ agentId: "h1" })],
      candidates,
      fairState: fair,
    });
    expect(queueMap.get("v1")?.ahead).toBe(0);
    expect(queueMap.get("v2")?.ahead).toBe(1);
    expect(queueMap.get("author1")?.ahead).toBe(2);
    expect(queueMap.get("v3")?.ahead).toBe(3);

    const order: string[] = [];
    let remaining = [...candidates];
    while (remaining.length > 0) {
      const pick = selectNextCandidate({
        globalCap: 1,
        totalInUse: 0,
        projectInUse: new Map(),
        holders: [],
        candidates: remaining,
        fairState: fair,
      })!;
      order.push(pick.agentId);
      advanceFairState(fair, pick);
      remaining = remaining.filter((c) => c.agentId !== pick.agentId);
    }
    expect(order).toEqual(["v1", "v2", "author1", "v3"]);
  });

  it("does not starve a low-cap project when other projects are busy, and honours a high project cap without starving others", () => {
    // Low project cap = 1 (0 in use), other project has 2 running, global cap = 6 -> low-cap starts!
    const lowCap = makeFakeCandidate({ agentId: "low", projectKey: "/low", projectCap: 1, queueIndex: 0 });
    const other = makeFakeCandidate({ agentId: "other", projectKey: "/other", projectCap: 6, queueIndex: 1 });
    const pick1 = selectNextCandidate({
      globalCap: 6,
      totalInUse: 2,
      projectInUse: new Map([["/other", 2]]),
      holders: [
        makeFakeHolder({ agentId: "h1", projectKey: "/other", projectName: "other" }),
        makeFakeHolder({ agentId: "h2", projectKey: "/other", projectName: "other" }),
      ],
      candidates: [lowCap, other],
      fairState: createEmptySchedulerState(),
    });
    expect(pick1?.agentId).toBe("low");

    // High project cap = 4 (2 in use), global cap = 2 (full), NO other project waiting -> high-cap allowed!
    const highCap = makeFakeCandidate({ agentId: "high", projectKey: "/high", projectCap: 4, queueIndex: 0 });
    const pickHighAlone = selectNextCandidate({
      globalCap: 2,
      totalInUse: 2,
      projectInUse: new Map([["/high", 2]]),
      holders: [
        makeFakeHolder({ agentId: "h1", projectKey: "/high" }),
        makeFakeHolder({ agentId: "h2", projectKey: "/high" }),
      ],
      candidates: [highCap],
      fairState: createEmptySchedulerState(),
    });
    expect(pickHighAlone?.agentId).toBe("high");

    // High project cap = 4 (2 in use), global cap = 2 (full), another project waiting solely on global -> high-cap blocked!
    const bystander = makeFakeCandidate({ agentId: "byst", projectKey: "/byst", projectCap: 2, queueIndex: 1 });
    const pickHighContested = selectNextCandidate({
      globalCap: 2,
      totalInUse: 2,
      projectInUse: new Map([["/high", 2]]),
      holders: [
        makeFakeHolder({ agentId: "h1", projectKey: "/high" }),
        makeFakeHolder({ agentId: "h2", projectKey: "/high" }),
      ],
      candidates: [highCap, bystander],
      fairState: createEmptySchedulerState(),
    });
    expect(pickHighContested).toBeUndefined();
  });

  it("skips a project-cap-blocked candidate without losing its turn and reports project_capacity with omitted ahead", () => {
    const fair = createEmptySchedulerState();
    const blockedA = makeFakeCandidate({ agentId: "a1", projectKey: "/projA", projectCap: 1, queueIndex: 0 });
    const freeB = makeFakeCandidate({ agentId: "b1", projectKey: "/projB", projectCap: 6, queueIndex: 1 });

    const snap = {
      globalCap: 6,
      totalInUse: 6,
      projectInUse: new Map([
        ["/projA", 1],
        ["/projB", 5],
      ]),
      holders: [
        makeFakeHolder({ agentId: "ha1", projectKey: "/projA", projectName: "projA" }),
        makeFakeHolder({ agentId: "hb1", projectKey: "/projB", projectName: "projB" }),
      ],
      candidates: [blockedA, freeB],
      fairState: {
        ...fair,
        fullSince: 5000,
        projectFullSince: { "/projA": 9000 },
      },
    };
    const qMap = computeQueueInfoMap(snap);
    const qa = qMap.get("a1")!;
    expect(qa.reason).toBe("project_capacity");
    expect(qa.inUse).toBe(1);
    expect(qa.limit).toBe(1);
    expect(qa.holders).toHaveLength(1);
    expect(qa.holders[0]?.agentId).toBe("ha1");
    expect(qa.ahead).toBeUndefined();
    expect(qa.tuning?.configKey).toBe("team.maxConcurrent");
    expect(qa.tuning?.showAt).toBe(9000 + QUEUE_TUNING_SHOW_DELAY_MS);

    // Since b1 is coexisting with a project-cap-blocked candidate, b1's ahead is also omitted.
    const qb = qMap.get("b1")!;
    expect(qb.reason).toBe("global_capacity");
    expect(qb.ahead).toBeUndefined();
    expect(qb.tuning?.showAt).toBe(5000 + QUEUE_TUNING_SHOW_DELAY_MS);

    // When a global slot frees while projA is still at 1/1, b1 starts without losing projA's turn!
    const pick = selectNextCandidate({
      ...snap,
      totalInUse: 5,
    });
    expect(pick?.agentId).toBe("b1");
    expect(fair.projectLastServed["/projA"]).toBeUndefined();
  });

  it("places resumers ahead of all normal queue entries FIFO by resolvedAt, skipping blocked resumers", () => {
    const rBlocked = makeFakeCandidate({
      agentId: "r_blocked",
      projectKey: "/projA",
      projectCap: 1,
      isResumer: true,
      resolvedAt: 100,
    });
    const rReady = makeFakeCandidate({
      agentId: "r_ready",
      projectKey: "/projB",
      projectCap: 6,
      isResumer: true,
      resolvedAt: 200,
    });
    const normal = makeFakeCandidate({
      agentId: "n1",
      projectKey: "/projB",
      projectCap: 6,
      queueIndex: 0,
    });

    const pick = selectNextCandidate({
      globalCap: 6,
      totalInUse: 5,
      projectInUse: new Map([
        ["/projA", 1],
        ["/projB", 4],
      ]),
      holders: [],
      candidates: [normal, rReady, rBlocked],
      fairState: createEmptySchedulerState(),
    });
    expect(pick?.agentId).toBe("r_ready");

    // When two resumers are unblocked, ahead reflects FIFO resolution time.
    const qMap = computeQueueInfoMap({
      globalCap: 2,
      totalInUse: 2,
      projectInUse: new Map([["/projB", 2]]),
      holders: [makeFakeHolder({ agentId: "h1", projectKey: "/projB" })],
      candidates: [
        normal,
        makeFakeCandidate({ agentId: "r1", projectKey: "/projB", isResumer: true, resolvedAt: 100 }),
        makeFakeCandidate({ agentId: "r2", projectKey: "/projB", isResumer: true, resolvedAt: 200 }),
      ],
      fairState: createEmptySchedulerState(),
    });
    expect(qMap.get("r1")?.resuming).toBe(true);
    expect(qMap.get("r1")?.ahead).toBe(0);
    expect(qMap.get("r2")?.ahead).toBe(1);
    expect(qMap.get("n1")?.ahead).toBe(2);
  });

  it("omits ahead and tuning for waiting_review_target and does not take a slot or turn", () => {
    const reviewer = makeFakeCandidate({
      agentId: "rev",
      reviewsPeers: true,
      queueIndex: 0,
      waitingFor: [{ agentId: "author_run", name: "author-1" }],
    });
    const other = makeFakeCandidate({
      agentId: "other",
      queueIndex: 1,
    });
    const qMap = computeQueueInfoMap({
      globalCap: 2,
      totalInUse: 2,
      projectInUse: new Map([["/projA", 2]]),
      holders: [makeFakeHolder({ agentId: "author_run", name: "author-1" })],
      candidates: [reviewer, other],
      fairState: createEmptySchedulerState(),
    });
    expect(qMap.get("rev")?.reason).toBe("waiting_review_target");
    expect(qMap.get("rev")?.ahead).toBeUndefined();
    expect(qMap.get("rev")?.tuning).toBeUndefined();
    expect(qMap.get("rev")?.waitingFor).toEqual([{ agentId: "author_run", name: "author-1" }]);
    // Since a pending review target could unblock and jump ahead of `other`, `other.ahead` is omitted.
    expect(qMap.get("other")?.ahead).toBeUndefined();
  });
});

describe("AgentService approval slot release, holding, exactly-once delivery, and restart state", () => {
  it("frees slot on waiting_approval, lets another teammate start, holds decision when full, and resumes ahead of normal queue exactly once", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();
    const kernel = createKernel();
    const rt = makeInteractiveRuntime();
    rt.setApprovalActionByMatch((text) =>
      text.includes("NEED_APPROVAL")
        ? { action: "bash", detail: { toolName: "bash", input: { command: "echo hi" } } }
        : undefined,
    );
    rt.setHoldTurnByMatch((text) => !text.startsWith("after:"));

    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", rt.runtime, "test");

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: dir });
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 1, yieldReminderMax: 0 }),
    });
    kernel.services.register("agents", agents, "test");

    const parent = await sessions.createSession({ cwd: dir, permissionMode: "auto" });
    const updatedEvents: AgentRecord[] = [];
    kernel.events.on<AgentRecord>(AGENT_UPDATED_TOPIC, (ev) => {
      if (ev?.queue) updatedEvents.push(ev);
    });

    const batch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "task", name: "approver", task: "NEED_APPROVAL" },
        { agent: "task", name: "blocker", task: "NORMAL_HOLD" },
        { agent: "task", name: "waiter", task: "NORMAL_QUEUED" },
      ],
    });
    const approverId = batch.agents[0]!.id;
    const blockerId = batch.agents[1]!.id;
    const waiterId = batch.agents[2]!.id;

    // Wait for approver to enter waiting_approval -> frees slot -> blocker starts!
    await waitFor(() => agents.findAgent(approverId)?.status === "waiting_approval");
    await waitFor(() => agents.findAgent(blockerId)?.status === "running");
    expect(agents.findAgent(waiterId)?.status).toBe("queued");

    // Verify `agentQueue` on session summary/status: running excludes waiting_approval!
    const sessStatus = sessions.getSessionStatus(parent.id);
    expect(sessStatus.agentQueue).toBeDefined();
    expect(sessStatus.agentQueue?.running).toBe(1);
    expect(sessStatus.agentQueue?.waitingApproval).toBe(1);
    expect(sessStatus.agentQueue?.queued).toBe(1);
    const listedSession = sessions.listSessions().find((s) => s.id === parent.id);
    expect(listedSession?.agentQueue?.queued).toBe(1);
    expect(listedSession?.agentQueue?.running).toBe(1);
    expect(listedSession?.agentQueue?.waitingApproval).toBe(1);
    expect(agents.listAgents({ sessionId: parent.id }).find((a) => a.id === waiterId)?.queue?.ahead).toBe(0);
    const waiterQueue = agents.findAgent(waiterId)?.queue;
    expect(waiterQueue?.holders.map((h) => h.agentId)).toEqual([blockerId]);
    expect(waiterQueue?.inUse).toBe(1);
    expect(waiterQueue?.limit).toBe(1);

    // `queue` must NEVER be persisted in store.agents.
    expect(store.agentMap.get(waiterId)?.queue).toBeUndefined();

    // Approve while slot is occupied by blocker -> held in store.kv, NOT passed to runtime!
    const approverChild = agents.findAgent(approverId)!.childSessionId!;
    const reqId = `apr_${approverChild}` as ApprovalRequestId;
    await sessions.respond(parent.id, reqId, { kind: "allow", scope: "once" });

    // Decision is persisted with toolName + args + argsHash BEFORE respond() returned.
    const heldKv = (await store.kv.get<HeldApprovalRecord>(
      `${HELD_APPROVAL_KV_PREFIX}${approverId}`,
    ))!;
    expect(heldKv).toBeDefined();
    expect(heldKv.state).toBe("held");
    expect(heldKv.toolName).toBe("bash");
    expect(heldKv.args).toEqual({ command: "echo hi" });
    expect(heldKv.argsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rt.getTotalApprovalResponds()).toBe(0);

    // Status stays `waiting_approval` with `queue.resuming === true` (NOT `queued`).
    const heldRec = agents.findAgent(approverId)!;
    expect(heldRec.status).toBe("waiting_approval");
    expect(heldRec.queue?.resuming).toBe(true);
    expect(heldRec.queue?.ahead).toBe(0);
    expect(agents.findAgent(waiterId)?.queue?.ahead).toBe(1);

    // Session summary counts held resumer in `queued`, NOT `waitingApproval` or `running`.
    const sessAfterHold = sessions.getSession(parent.id)!;
    expect(sessAfterHold.agentQueue?.running).toBe(1);
    expect(sessAfterHold.agentQueue?.waitingApproval).toBe(0);
    expect(sessAfterHold.agentQueue?.queued).toBe(2);

    // Duplicate respond + duplicate event must NOT double-deliver or flip status prematurely.
    await sessions.respond(parent.id, reqId, { kind: "allow", scope: "once" });
    kernel.events.emit("agent.approval.resolved", {
      agentId: approverId,
      requestId: reqId,
      decision: { kind: "allow", scope: "once" },
    });
    expect(agents.findAgent(approverId)?.status).toBe("waiting_approval");
    expect(rt.getTotalApprovalResponds()).toBe(0);

    // Watchdog must NOT mark a held teammate as stalled or waiting for external approval.
    const watch = new TeamWatchService(kernel, { sweepIntervalMs: 0 });
    const alerts = await watch.checkStalledAgents(Date.now() + 60 * 60_000);
    expect(alerts.some((a) => a.agentId === approverId)).toBe(false);
    watch.dispose();

    // Upgrade drain must NOT deadlock waiting for a held teammate!
    sessions.setDraining(true);
    rt.release(agents.findAgent(blockerId)!.childSessionId!);
    await waitFor(() => agents.findAgent(blockerId)?.status === "idle");
    // While draining, held decision is NOT released yet, and hasRunningTurns() is false.
    expect(sessions.hasRunningTurns()).toBe(false);
    expect(rt.getTotalApprovalResponds()).toBe(0);

    // Lifting drain -> held resumer goes FIRST ahead of waiter, executes ONCE!
    sessions.setDraining(false);
    await agents.runMaintenanceSweep();
    await waitFor(() => agents.findAgent(approverId)?.status === "idle");
    expect(rt.getTotalApprovalResponds()).toBe(1);
    expect(await store.kv.get(`${HELD_APPROVAL_KV_PREFIX}${approverId}`)).toBeUndefined();

    // After approver finishes, waiter starts!
    await waitFor(() => agents.findAgent(waiterId)?.status === "running");
    expect(updatedEvents.length).toBeGreaterThan(0);

    // Once nothing is queued, `agentQueue` is absent on session queries.
    expect(sessions.getSession(parent.id)?.agentQueue).toBeUndefined();
    expect(sessions.getSessionStatus(parent.id).agentQueue).toBeUndefined();

    rt.releaseAll();
    agents.dispose();
  });

  it("handles immediate resume when slot is free, denial when full, and stop while held", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();
    const kernel = createKernel();
    const rt = makeInteractiveRuntime();
    rt.setApprovalActionByMatch((text) =>
      text.includes("ASK") ? { action: "bash", detail: { command: "rm test" } } : undefined,
    );
    rt.setHoldTurnByMatch((text) => !text.startsWith("after:"));

    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", rt.runtime, "test");

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: dir });
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 1, yieldReminderMax: 0 }),
    });
    kernel.services.register("agents", agents, "test");

    const parent = await sessions.createSession({ cwd: dir, permissionMode: "auto" });

    // 1. Free slot -> resumes at once.
    const freeBatch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "task", name: "solo-ask", task: "ASK_FREE" }],
    });
    const freeId = freeBatch.agents[0]!.id;
    await waitFor(() => agents.findAgent(freeId)?.status === "waiting_approval");
    const freeReq = `apr_${agents.findAgent(freeId)!.childSessionId!}` as ApprovalRequestId;
    await sessions.respond(parent.id, freeReq, { kind: "allow", scope: "once" });
    await waitFor(() => agents.findAgent(freeId)?.status === "idle");
    expect(rt.getTotalApprovalResponds()).toBe(1);

    // 2. Denial while full -> held, then delivered once on free slot.
    const denyBatch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "task", name: "deny-ask", task: "ASK_DENY" },
        { agent: "task", name: "deny-blocker", task: "HOLD" },
      ],
    });
    const denyId = denyBatch.agents[0]!.id;
    const blockerId = denyBatch.agents[1]!.id;
    await waitFor(() => agents.findAgent(denyId)?.status === "waiting_approval");
    await waitFor(() => agents.findAgent(blockerId)?.status === "running");
    const denyChild = agents.findAgent(denyId)!.childSessionId!;
    const denyReq = `apr_${denyChild}` as ApprovalRequestId;
    await sessions.respond(parent.id, denyReq, { kind: "deny", reason: "nope" });
    expect(agents.findAgent(denyId)?.queue?.resuming).toBe(true);
    expect(rt.getTotalApprovalResponds()).toBe(1);

    rt.release(agents.findAgent(blockerId)!.childSessionId!);
    await waitFor(() => agents.findAgent(denyId)?.status === "idle");
    expect(rt.getTotalApprovalResponds()).toBe(2);
    expect(rt.approvalCalls.get(denyChild)?.[0]?.decision.kind).toBe("deny");

    // 3. Stop while held -> clears KV, never calls runtime.respond.
    const stopBatch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "task", name: "stop-ask", task: "ASK_STOP" },
        { agent: "task", name: "stop-blocker", task: "HOLD_STOP" },
      ],
    });
    const stopId = stopBatch.agents[0]!.id;
    const stopBlockerId = stopBatch.agents[1]!.id;
    await waitFor(() => agents.findAgent(stopId)?.status === "waiting_approval");
    await waitFor(() => agents.findAgent(stopBlockerId)?.status === "running");
    const stopReq = `apr_${agents.findAgent(stopId)!.childSessionId!}` as ApprovalRequestId;
    await sessions.respond(parent.id, stopReq, { kind: "allow", scope: "once" });
    expect(await store.kv.get(`${HELD_APPROVAL_KV_PREFIX}${stopId}`)).toBeDefined();

    await agents.stop(stopId);
    expect(await store.kv.get(`${HELD_APPROVAL_KV_PREFIX}${stopId}`)).toBeUndefined();
    expect(rt.getTotalApprovalResponds()).toBe(2);

    // 4. Kill while held -> clears KV, never calls runtime.respond.
    rt.release(agents.findAgent(stopBlockerId)!.childSessionId!);
    await waitFor(() => agents.findAgent(stopBlockerId)?.status === "idle");
    const killBatch = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "task", name: "kill-ask", task: "ASK_KILL" },
        { agent: "task", name: "kill-blocker", task: "HOLD_KILL" },
      ],
    });
    const killId = killBatch.agents[0]!.id;
    const killBlockerId = killBatch.agents[1]!.id;
    await waitFor(() => agents.findAgent(killId)?.status === "waiting_approval");
    await waitFor(() => agents.findAgent(killBlockerId)?.status === "running");
    const killReq = `apr_${agents.findAgent(killId)!.childSessionId!}` as ApprovalRequestId;
    await sessions.respond(parent.id, killReq, { kind: "allow", scope: "once" });
    expect(await store.kv.get(`${HELD_APPROVAL_KV_PREFIX}${killId}`)).toBeDefined();

    await agents.kill(killId);
    expect(await store.kv.get(`${HELD_APPROVAL_KV_PREFIX}${killId}`)).toBeUndefined();
    expect(rt.getTotalApprovalResponds()).toBe(2);

    rt.releaseAll();
    agents.dispose();
  });

  it("treats linked git worktrees of the same repository as one project", async () => {
    const base = makeTempDir("mira-wt-proj-");
    const mainRepo = path.join(base, "repo");
    const wtDir = path.join(base, "repo-wt");
    fs.mkdirSync(mainRepo, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo });
    fs.writeFileSync(path.join(mainRepo, "a.txt"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: mainRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo });
    execFileSync("git", ["worktree", "add", "-b", "feat-wt", wtDir], { cwd: mainRepo });

    const kernel = createKernel();
    const rt = makeInteractiveRuntime();
    kernel.services.register("runtime", rt.runtime, "test");
    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: base });
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: (cwd) => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        // Cap 1 for this repo across BOTH main checkout and linked worktree!
        maxConcurrent: cwd ? 1 : 4,
        yieldReminderMax: 0,
      }),
    });

    const sMain = await sessions.createSession({ cwd: mainRepo });
    const sWt = await sessions.createSession({ cwd: wtDir });
    const b1 = await agents.spawn({
      parentSessionId: sMain.id,
      tasks: [{ agent: "task", name: "main-worker", task: "Work 1" }],
    });
    const b2 = await agents.spawn({
      parentSessionId: sWt.id,
      tasks: [{ agent: "task", name: "wt-worker", task: "Work 2" }],
    });

    expect(b1.agents[0]!.status).toBe("running");
    expect(b2.agents[0]!.status).toBe("queued");
    const q = agents.findAgent(b2.agents[0]!.id)!.queue!;
    expect(q.reason).toBe("project_capacity");
    expect(q.inUse).toBe(1);
    expect(q.limit).toBe(1);
    expect(q.holders.map((h) => h.agentId)).toEqual([b1.agents[0]!.id]);

    rt.releaseAll();
    agents.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("preserves queueOrder and fair-turn state across restart and excludes waiting_approval from running counts", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();

    // Seed persisted scheduler state + 1 waiting_approval + 2 queued agents in reversed order.
    const seededState: PersistedSchedulerState = {
      turnSeq: 10,
      projectLastServed: { [path.resolve(dir)]: 5 },
      rootLastServed: { s1: 5 },
      consecutiveVerifierStarts: { s1: 2 },
      fullSince: 123456,
      projectFullSince: {},
      queueOrder: ["q_second", "q_first"],
      queuedAtByAgentId: { q_second: 1000, q_first: 2000 },
    };
    await store.kv.set(SCHEDULER_STATE_KV_KEY, seededState);

    const k1 = createKernel();
    const rt1 = makeInteractiveRuntime();
    k1.services.register("store", store, "test");
    k1.services.register("runtime", rt1.runtime, "test");
    const sessions1 = new SessionService(k1);
    const parent = await sessions1.createSession({ cwd: dir });
    await store.agents!.upsert({
      id: "w_wait",
      name: "waiting-agent",
      parentSessionId: parent.id,
      role: "task",
      status: "waiting_approval",
      assignment: "Waiting",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 500,
      lastActivityAt: 500,
      depth: 1,
    });
    await store.agents!.upsert({
      id: "q_first",
      name: "first-started",
      parentSessionId: parent.id,
      role: "task",
      status: "queued",
      assignment: "First started",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 600,
      lastActivityAt: 600,
      depth: 1,
    });
    await store.agents!.upsert({
      id: "q_second",
      name: "second-started",
      parentSessionId: parent.id,
      role: "task",
      status: "queued",
      assignment: "Second started",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 700,
      lastActivityAt: 700,
      depth: 1,
    });

    const agents1 = new AgentService(k1, sessions1, new RoleRegistry(k1, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 1,
        restoreOnRestart: false,
        yieldReminderMax: 0,
      }),
    });
    await agents1.hydrateFromStore();

    // `waiting_approval` does not count toward running count!
    expect(agents1.getRunningCount()).toBe(0);
    // Persisted queueOrder puts q_second ahead of q_first even though q_first started earlier!
    expect(agents1.findAgent("q_second")?.queue?.ahead).toBe(0);
    expect(agents1.findAgent("q_first")?.queue?.ahead).toBe(1);

    agents1.dispose();
  });
});

describe("Restart held approval recovery and one-time exact grants", () => {
  it("handles canonical hashing and rejects runtimes without explicit detail.input (runtime-dim)", () => {
    expect(canonicalJsonStringify({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(computeCanonicalArgsHash({ b: 2, a: 1 })).toBe(
      computeCanonicalArgsHash({ a: 1, b: 2 }),
    );
    expect(extractExactApprovalInput({ toolName: "bash", input: { command: "ls" } })).toEqual({
      exact: true,
      input: { command: "ls" },
    });
    // `runtime-dim` spreads args into detail with no `input` field -> never grants.
    expect(extractExactApprovalInput({ command: "ls", reason: "need shell" })).toEqual({
      exact: false,
    });
  });

  function makeGrantTestRuntime(options?: {
    onRespond?: (sessionId: string, req: ApprovalRequestId, decision: Decision) => void;
    emitRequests?: (input: UserInput, sessionId: string) => AsyncIterable<RuntimeEvent>;
  }) {
    let seq = 0;
    const promptsBySession = new Map<string, string[]>();
    const responded: Array<{ sessionId: string; req: ApprovalRequestId; decision: Decision }> = [];
    const pendingResolvers = new Map<string, (d: Decision) => void>();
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

    const makeSession = (ref: SessionRef): RuntimeSession => ({
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        const list = promptsBySession.get(ref.sessionId) ?? [];
        list.push(input.text);
        promptsBySession.set(ref.sessionId, list);
        if (options?.emitRequests) {
          for await (const ev of options.emitRequests(input, ref.sessionId)) {
            if (ev.type === "approval.request") {
              // Register pending resolver BEFORE yielding (matching real runtimes).
              const decisionPromise = new Promise<Decision>((resolve) => {
                pendingResolvers.set(ev.id, resolve);
              });
              yield ev;
              const d = await decisionPromise;
              yield {
                type: "text.delta",
                text: `DECISION:${ev.id}:${d.kind}`,
              };
              continue;
            }
            yield ev;
          }
          return;
        }
        yield { type: "turn.end", reason: "done" };
      },
      async abort() {
        for (const [id, r] of pendingResolvers) {
          pendingResolvers.delete(id);
          r({ kind: "deny", reason: "aborted" });
        }
      },
      async setModel() {},
      async setPermissionMode() {},
      async respond(req: ApprovalRequestId, decision: Decision) {
        options?.onRespond?.(ref.sessionId, req, decision);
        responded.push({ sessionId: ref.sessionId, req, decision });
        pendingResolvers.get(req)?.(decision);
        pendingResolvers.delete(req);
      },
      async dispose() {},
    });

    const runtime: AgentRuntime = {
      id: "fake",
      capabilities: () => capabilities,
      async createSession(opts: SessionOptions) {
        return makeSession({ runtimeId: "fake", sessionId: `rt_${++seq}`, cwd: opts.cwd });
      },
      async resumeSession(ref: SessionRef) {
        return makeSession(ref);
      },
      async listModels() {
        return [];
      },
      supportedApis: () => [],
    };
    return { runtime, promptsBySession, responded, pendingResolvers };
  }

  it("resumes approved held teammate first after restart, durably consumes exact grant BEFORE respond, and asks user on second identical or changed request", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();
    const eventsOrder: string[] = [];
    const origSet = store.kv.set.bind(store.kv);
    store.kv.set = async (key: string, value: unknown) => {
      if (key.startsWith(APPROVAL_GRANT_USED_KV_PREFIX)) {
        eventsOrder.push(`kv.used:${key}`);
      }
      return origSet(key, value);
    };

    const parentApprovalEvents: Array<{ id: string; action: string }> = [];
    let attempt = 0;
    const rt = makeGrantTestRuntime({
      onRespond: (_sid, req, d) => {
        eventsOrder.push(`runtime.respond:${req}:${d.kind}`);
      },
      async *emitRequests(_input, sid) {
        if (sid === "child_approved") {
          attempt += 1;
          // 1st request: exact match with key order reversed -> auto-allowed once!
          yield {
            type: "approval.request",
            id: "req_exact_1" as ApprovalRequestId,
            action: "bash",
            detail: { toolName: "bash", input: { timeout: 5, command: "echo ok" } },
          };
          // 2nd request: changed arguments -> MUST ask user!
          yield {
            type: "approval.request",
            id: "req_changed_2" as ApprovalRequestId,
            action: "bash",
            detail: { toolName: "bash", input: { timeout: 5, command: "echo different" } },
          };
          // 3rd request: identical to 1st -> grant already consumed, MUST ask user!
          yield {
            type: "approval.request",
            id: "req_repeat_3" as ApprovalRequestId,
            action: "bash",
            detail: { toolName: "bash", input: { command: "echo ok", timeout: 5 } },
          };
        }
        yield { type: "turn.end", reason: "done" };
      },
    });

    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", rt.runtime, "test");
    const sessions = new SessionService(kernel);
    const parent = await sessions.createSession({ cwd: dir, permissionMode: "default" });
    const child = await sessions.createSession({
      cwd: dir,
      permissionMode: "default",
      metadata: {
        parentSessionId: parent.id,
        agentId: "agent_appr",
        isSubagent: true,
        readOnly: false,
      },
    });
    // Force child session id lookup via agent record
    await store.agents!.upsert({
      id: "agent_appr",
      name: "approved-worker",
      parentSessionId: parent.id,
      childSessionId: child.id,
      role: "task",
      status: "waiting_approval",
      assignment: "ORIGINAL_ASSIGNMENT_DO_NOT_RERUN",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 100,
      lastActivityAt: 100,
      depth: 1,
    });
    // Make runtime emit requests for this child session ID
    const origChildId = child.id;
    const rtWrapper: AgentRuntime = {
      ...rt.runtime,
      async resumeSession(ref: SessionRef) {
        return rt.runtime.resumeSession({ ...ref, sessionId: ref.sessionId === origChildId ? "child_approved" : ref.sessionId });
      },
    };
    kernel.services.register("runtime_unused", rtWrapper, "test");
    // Seed held approval record (state: "held", exact input with { command, timeout })
    const approvedInput = { command: "echo ok", timeout: 5 };
    const realDir = fs.realpathSync(dir);
    const held: HeldApprovalRecord = {
      agentId: "agent_appr",
      childSessionId: child.id,
      parentSessionId: parent.id,
      requestId: "req_old" as ApprovalRequestId,
      action: "bash",
      toolName: "bash",
      detail: { toolName: "bash", input: approvedInput },
      args: approvedInput,
      argsHash: computeCanonicalArgsHash(approvedInput)!,
      argsExact: true,
      effectiveCwd: realDir,
      riskClassification: "standard",
      decision: { kind: "allow", scope: "once" },
      resolvedAt: 200,
      state: "held",
    };
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_appr`, held);

    // Replace runtime via a fresh kernel+sessions so child.id matches directly
    const k2 = createKernel();
    const rt2 = makeGrantTestRuntime({
      onRespond: (_sid, req, d) => {
        eventsOrder.push(`runtime.respond:${req}:${d.kind}`);
      },
      async *emitRequests(_input, _sid) {
        attempt += 1;
        yield {
          type: "approval.request",
          id: "req_exact_1" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { timeout: 5, command: "echo ok" } },
        };
        yield {
          type: "approval.request",
          id: "req_changed_2" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { timeout: 5, command: "echo different" } },
        };
        yield {
          type: "approval.request",
          id: "req_repeat_3" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo ok", timeout: 5 } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    k2.services.register("store", store, "test");
    k2.services.register("runtime", rt2.runtime, "test");
    k2.events.on<{ sessionId: string; event: { type: string; id: string; action: string } }>(
      SESSION_EVENT_TOPIC,
      (payload) => {
        if (payload.sessionId === parent2.id && payload.event.type === "approval.request") {
          parentApprovalEvents.push({ id: payload.event.id, action: payload.event.action });
        }
      },
    );
    const sessions2 = new SessionService(k2);
    const parent2 = await sessions2.createSession({ cwd: dir, permissionMode: "default" });
    const child2 = await sessions2.createSession({
      cwd: dir,
      permissionMode: "default",
      metadata: {
        parentSessionId: parent2.id,
        agentId: "agent_appr",
        isSubagent: true,
        readOnly: false,
      },
    });
    await store.agents!.upsert({
      ...(await store.agents!.get("agent_appr"))!,
      parentSessionId: parent2.id,
      childSessionId: child2.id,
    });
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_appr`, {
      ...held,
      parentSessionId: parent2.id,
      childSessionId: child2.id,
    });

    const agents2 = new AgentService(k2, sessions2, new RoleRegistry(k2, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 2, yieldReminderMax: 0 }),
    });
    k2.services.register("agents", agents2, "test");

    await agents2.hydrateFromStore();

    // Wait for 2nd request (changed args) to hit parent approval stream!
    await waitFor(() => parentApprovalEvents.some((e) => e.id === "req_changed_2"));
    // 1st request was auto-approved WITHOUT asking parent!
    expect(parentApprovalEvents.some((e) => e.id === "req_exact_1")).toBe(false);
    // Durable USED marker write happened strictly BEFORE runtime.respond!
    const usedKey = makeApprovalGrantUsedKey("agent_appr", "req_old");
    const markIdx = eventsOrder.findIndex((e) => e === `kv.used:${usedKey}`);
    const respIdx = eventsOrder.findIndex((e) => e === "runtime.respond:req_exact_1:allow");
    expect(markIdx).toBeGreaterThanOrEqual(0);
    expect(respIdx).toBeGreaterThan(markIdx);
    // Resume prompt did NOT rerun original assignment!
    const sentPrompt = rt2.promptsBySession.get(child2.id)?.[0] ?? "";
    expect(sentPrompt).not.toContain("ORIGINAL_ASSIGNMENT_DO_NOT_RERUN");
    expect(sentPrompt).toContain("approved");

    // Answer changed request -> then 3rd identical request MUST also ask parent!
    await sessions2.respond(parent2.id, "req_changed_2" as ApprovalRequestId, { kind: "allow", scope: "once" });
    await waitFor(() => parentApprovalEvents.some((e) => e.id === "req_repeat_3"));
    expect(parentApprovalEvents.map((e) => e.id)).toEqual(["req_changed_2", "req_repeat_3"]);

    await sessions2.respond(parent2.id, "req_repeat_3" as ApprovalRequestId, { kind: "allow", scope: "once" });
    await waitFor(() => agents2.findAgent("agent_appr")?.status === "idle");
    const persistedGrant = await store.kv.get<ApprovalRestartGrant>(`${APPROVAL_GRANT_KV_PREFIX}agent_appr`);
    expect(persistedGrant?.used).toBe(true);
    const persistedMarker = await store.kv.get<ApprovalGrantUsedMarker>(usedKey);
    expect(persistedMarker?.fromRequestId).toBe("req_old");
    expect(attempt).toBe(1);
    agents2.dispose();
  });

  it("resumes denied held teammate with reason and NO grant, and handles dispatching/stale grant/stop/turn-end/hard-gate", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();
    const parentApprovalEvents: Array<{ id: string }> = [];
    let emitMode: "none" | "hard_gate" | "exact" = "none";

    const rt = makeGrantTestRuntime({
      async *emitRequests() {
        if (emitMode === "hard_gate") {
          yield {
            type: "approval.request",
            id: "req_hard_gate" as ApprovalRequestId,
            action: "read",
            detail: { toolName: "read", input: { path: path.join(dir, ".env") } },
          };
        } else if (emitMode === "exact") {
          yield {
            type: "approval.request",
            id: "req_exact_after_stop" as ApprovalRequestId,
            action: "bash",
            detail: { toolName: "bash", input: { command: "echo hi" } },
          };
        }
        yield { type: "turn.end", reason: "done" };
      },
    });

    const k = createKernel();
    k.services.register("store", store, "test");
    k.services.register("runtime", rt.runtime, "test");
    k.events.on<{ sessionId: string; event: { type: string; id: string } }>(
      SESSION_EVENT_TOPIC,
      (payload) => {
        if (payload.event.type === "approval.request") {
          parentApprovalEvents.push({ id: payload.event.id });
        }
      },
    );
    const sessions = new SessionService(k);
    const parent = await sessions.createSession({ cwd: dir, permissionMode: "default" });
    const cDenied = await sessions.createSession({
      cwd: dir,
      permissionMode: "default",
      metadata: {
        parentSessionId: parent.id,
        agentId: "agent_denied",
        isSubagent: true,
        readOnly: false,
      },
    });
    const cDispatch = await sessions.createSession({
      cwd: dir,
      permissionMode: "default",
      metadata: {
        parentSessionId: parent.id,
        agentId: "agent_disp",
        isSubagent: true,
        readOnly: false,
      },
    });
    const cHard = await sessions.createSession({
      cwd: dir,
      permissionMode: "default",
      metadata: {
        parentSessionId: parent.id,
        agentId: "agent_hard",
        isSubagent: true,
        readOnly: false,
      },
    });

    // 1. Stale unconsumed grant left from a crashed process MUST be cleared on restart.
    await store.kv.set(`${APPROVAL_GRANT_KV_PREFIX}agent_stale`, {
      agentId: "agent_stale",
      childSessionId: "cs_stale",
      toolName: "bash",
      argsHash: computeCanonicalArgsHash({ command: "echo x" })!,
      effectiveCwd: fs.realpathSync(dir),
      originalRiskClassification: "standard",
      decision: { kind: "allow", scope: "once" },
      createdAt: 100,
      fromRequestId: "r_old" as ApprovalRequestId,
    } satisfies ApprovalRestartGrant);

    // 2. Denied held approval -> resumes with reason, NO grant.
    await store.agents!.upsert({
      id: "agent_denied",
      name: "denied-worker",
      parentSessionId: parent.id,
      childSessionId: cDenied.id,
      role: "task",
      status: "waiting_approval",
      assignment: "DENIED_ORIG",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 100,
      lastActivityAt: 100,
      depth: 1,
    });
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_denied`, {
      agentId: "agent_denied",
      childSessionId: cDenied.id,
      parentSessionId: parent.id,
      requestId: "r_den" as ApprovalRequestId,
      action: "bash",
      toolName: "bash",
      args: { command: "rm -rf foo" },
      argsHash: computeCanonicalArgsHash({ command: "rm -rf foo" })!,
      argsExact: true,
      decision: { kind: "deny", reason: "too risky" },
      resolvedAt: 100,
      state: "held",
    } satisfies HeldApprovalRecord);

    // 3. `state: "dispatching"` -> already sent to runtime before restart -> NO grant!
    await store.agents!.upsert({
      id: "agent_disp",
      name: "disp-worker",
      parentSessionId: parent.id,
      childSessionId: cDispatch.id,
      role: "task",
      status: "waiting_approval",
      assignment: "DISP_ORIG",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 101,
      lastActivityAt: 101,
      depth: 1,
    });
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_disp`, {
      agentId: "agent_disp",
      childSessionId: cDispatch.id,
      parentSessionId: parent.id,
      requestId: "r_disp" as ApprovalRequestId,
      action: "bash",
      toolName: "bash",
      args: { command: "echo already-sent" },
      argsHash: computeCanonicalArgsHash({ command: "echo already-sent" })!,
      argsExact: true,
      decision: { kind: "allow", scope: "once" },
      resolvedAt: 101,
      state: "dispatching",
    } satisfies HeldApprovalRecord);

    // 4. Hard-gated action (reading `.env` secret) -> NO grant, MUST ask user!
    await store.agents!.upsert({
      id: "agent_hard",
      name: "hard-worker",
      parentSessionId: parent.id,
      childSessionId: cHard.id,
      role: "task",
      status: "waiting_approval",
      assignment: "HARD_ORIG",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 102,
      lastActivityAt: 102,
      depth: 1,
    });
    const envInput = { path: path.join(dir, ".env") };
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_hard`, {
      agentId: "agent_hard",
      childSessionId: cHard.id,
      parentSessionId: parent.id,
      requestId: "r_hard" as ApprovalRequestId,
      action: "read",
      toolName: "read",
      detail: { toolName: "read", input: envInput },
      args: envInput,
      argsHash: computeCanonicalArgsHash(envInput)!,
      argsExact: true,
      decision: { kind: "allow", scope: "once" },
      resolvedAt: 102,
      state: "held",
    } satisfies HeldApprovalRecord);

    const agents = new AgentService(k, sessions, new RoleRegistry(k, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 4, yieldReminderMax: 0 }),
    });
    k.services.register("agents", agents, "test");

    emitMode = "hard_gate";
    await agents.hydrateFromStore();

    // Stale grant cleared on restart.
    expect(await store.kv.get(`${APPROVAL_GRANT_KV_PREFIX}agent_stale`)).toBeUndefined();
    // Denied resume prompt contains reason & forbids retry, creates NO grant.
    await waitFor(() => Boolean(rt.promptsBySession.get(cDenied.id)?.[0]));
    const deniedPrompt = rt.promptsBySession.get(cDenied.id)![0]!;
    expect(deniedPrompt).toContain("denied");
    expect(deniedPrompt).toContain("too risky");
    expect(deniedPrompt).not.toContain("DENIED_ORIG");
    expect(await store.kv.get(`${APPROVAL_GRANT_KV_PREFIX}agent_denied`)).toBeUndefined();

    // Dispatching record created NO grant and used existing recovery path.
    expect(await store.kv.get(`${APPROVAL_GRANT_KV_PREFIX}agent_disp`)).toBeUndefined();
    expect(await store.kv.get(`${HELD_APPROVAL_KV_PREFIX}agent_disp`)).toBeUndefined();

    // Hard-gated action created NO grant and asked user!
    await waitFor(() => parentApprovalEvents.some((e) => e.id === "req_hard_gate"));
    expect(await store.kv.get(`${APPROVAL_GRANT_KV_PREFIX}agent_hard`)).toBeUndefined();
    await agents.stop("agent_hard");
    agents.dispose();
  });

  it("removes an unused grant on turn end and on stop", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();
    const rt = makeGrantTestRuntime();
    const k = createKernel();
    k.services.register("store", store, "test");
    k.services.register("runtime", rt.runtime, "test");
    const sessions = new SessionService(k);
    const parent = await sessions.createSession({ cwd: dir });
    const cTurnEnd = await sessions.createSession({
      cwd: dir,
      metadata: {
        parentSessionId: parent.id,
        agentId: "agent_unused",
        isSubagent: true,
        readOnly: false,
      },
    });

    await store.agents!.upsert({
      id: "agent_unused",
      name: "unused-worker",
      parentSessionId: parent.id,
      childSessionId: cTurnEnd.id,
      role: "task",
      status: "waiting_approval",
      assignment: "UNUSED",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 100,
      lastActivityAt: 100,
      depth: 1,
    });
    const cmdInput = { command: "echo unused" };
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_unused`, {
      agentId: "agent_unused",
      childSessionId: cTurnEnd.id,
      parentSessionId: parent.id,
      requestId: "r_u" as ApprovalRequestId,
      action: "bash",
      toolName: "bash",
      detail: { toolName: "bash", input: cmdInput },
      args: cmdInput,
      argsHash: computeCanonicalArgsHash(cmdInput)!,
      argsExact: true,
      effectiveCwd: fs.realpathSync(dir),
      riskClassification: "standard",
      decision: { kind: "allow", scope: "once" },
      resolvedAt: 100,
      state: "held",
    } satisfies HeldApprovalRecord);

    const agents = new AgentService(k, sessions, new RoleRegistry(k, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 2, yieldReminderMax: 0 }),
    });
    k.services.register("agents", agents, "test");

    await agents.hydrateFromStore();
    await waitFor(() => agents.findAgent("agent_unused")?.status === "idle");
    // Turn ended without issuing the approved action -> grant removed!
    expect(await store.kv.get(`${APPROVAL_GRANT_KV_PREFIX}agent_unused`)).toBeUndefined();

    // Stop while an unused grant is active -> grant removed!
    const cStop = await sessions.createSession({ cwd: dir });
    let releaseStopTurn!: () => void;
    const rtStop = makeGrantTestRuntime({
      async *emitRequests() {
        await new Promise<void>((r) => {
          releaseStopTurn = r;
        });
        yield { type: "turn.end", reason: "done" };
      },
    });
    const kStop = createKernel();
    kStop.services.register("store", store, "test");
    kStop.services.register("runtime", rtStop.runtime, "test");
    const sessionsStop = new SessionService(kStop);
    const parentStop = await sessionsStop.createSession({ cwd: dir });
    const childStop = await sessionsStop.createSession({
      cwd: dir,
      metadata: {
        parentSessionId: parentStop.id,
        agentId: "agent_stop_grant",
        isSubagent: true,
        readOnly: false,
      },
    });
    await store.agents!.upsert({
      id: "agent_stop_grant",
      name: "stop-grant-worker",
      parentSessionId: parentStop.id,
      childSessionId: childStop.id,
      role: "task",
      status: "waiting_approval",
      assignment: "STOP_GRANT",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 100,
      lastActivityAt: 100,
      depth: 1,
    });
    const stopCmd = { command: "echo stop-me" };
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_stop_grant`, {
      agentId: "agent_stop_grant",
      childSessionId: childStop.id,
      parentSessionId: parentStop.id,
      requestId: "r_sg" as ApprovalRequestId,
      action: "bash",
      toolName: "bash",
      detail: { toolName: "bash", input: stopCmd },
      args: stopCmd,
      argsHash: computeCanonicalArgsHash(stopCmd)!,
      argsExact: true,
      effectiveCwd: fs.realpathSync(dir),
      riskClassification: "standard",
      decision: { kind: "allow", scope: "once" },
      resolvedAt: 100,
      state: "held",
    } satisfies HeldApprovalRecord);
    const agentsStop = new AgentService(kStop, sessionsStop, new RoleRegistry(kStop, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 2, yieldReminderMax: 0 }),
    });
    kStop.services.register("agents", agentsStop, "test");
    await agentsStop.hydrateFromStore();
    await waitFor(() => store.kvMap.has(`${APPROVAL_GRANT_KV_PREFIX}agent_stop_grant`));
    await agentsStop.stop("agent_stop_grant");
    expect(await store.kv.get(`${APPROVAL_GRANT_KV_PREFIX}agent_stop_grant`)).toBeUndefined();
    releaseStopTurn?.();
    agentsStop.dispose();
    void cStop;

    agents.dispose();
  });

describe("Gap A/B/C boundaries: exact cwd, used markers, high-risk, dispatching failures, unlimited caps, runtime changes, 100 teammates, and status bar", () => {
  async function setupSingleRestartGrantScenario(opts: {
    readonly dir?: string;
    readonly seedDir?: string;
    readonly heldOverrides?: Partial<HeldApprovalRecord>;
    readonly emitEvents: (ctx: { childId: string; dir: string }) => AsyncGenerator<RuntimeEvent>;
    readonly onRespond?: (sid: string, req: ApprovalRequestId, d: Decision) => void;
    readonly storeWrap?: (store: ReturnType<typeof createInMemoryStore>) => void;
    readonly agentId?: string;
    readonly maxConcurrent?: number | null;
  }) {
    const dir = opts.dir ?? makeTempDir();
    const realDir = fs.realpathSync(dir);
    const seedDir = opts.seedDir ?? realDir;
    const store = createInMemoryStore();
    opts.storeWrap?.(store);

    const parentApprovalEvents: Array<{ id: string; action: string; detail?: unknown }> = [];
    const rt = makeGrantTestRuntime({
      onRespond: opts.onRespond,
      emitRequests: (_input, sid) => opts.emitEvents({ childId: sid, dir: realDir }),
    });
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", rt.runtime, "test");
    const agentId = opts.agentId ?? "agent_b";
    const sessions = new SessionService(kernel);
    const parent = await sessions.createSession({ cwd: dir, permissionMode: "default" });
    const child = await sessions.createSession({
      cwd: dir,
      permissionMode: "default",
      metadata: {
        parentSessionId: parent.id,
        agentId,
        isSubagent: true,
        readOnly: false,
      },
    });
    kernel.events.on<{
      sessionId: string;
      event: { type: string; id: string; action: string; detail?: unknown };
    }>(SESSION_EVENT_TOPIC, (payload) => {
      if (payload.sessionId === parent.id && payload.event.type === "approval.request") {
        parentApprovalEvents.push({
          id: payload.event.id,
          action: payload.event.action,
          detail: payload.event.detail,
        });
      }
    });
    await store.agents!.upsert({
      id: agentId,
      name: "worker-b",
      parentSessionId: parent.id,
      childSessionId: child.id,
      role: "task",
      status: "waiting_approval",
      assignment: "ORIG_TASK",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 100,
      lastActivityAt: 100,
      depth: 1,
    });
    const baseInput = { command: "echo ok" };
    const held: HeldApprovalRecord = {
      agentId,
      childSessionId: child.id,
      parentSessionId: parent.id,
      requestId: "req_orig" as ApprovalRequestId,
      action: "bash",
      toolName: "bash",
      detail: { toolName: "bash", input: baseInput },
      args: baseInput,
      argsHash: computeCanonicalArgsHash(baseInput)!,
      argsExact: true,
      effectiveCwd: seedDir,
      riskClassification: "standard",
      decision: { kind: "allow", scope: "once" },
      resolvedAt: 100,
      state: "held",
      ...opts.heldOverrides,
    };
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}${agentId}`, held);
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: opts.maxConcurrent === undefined ? 2 : opts.maxConcurrent,
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("agents", agents, "test");
    return { dir, realDir, store, kernel, sessions, agents, parent, child, parentApprovalEvents, rt, agentId };
  }

  it("asks user when grant agent differs", async () => {
    const dir = makeTempDir();
    const realDir = fs.realpathSync(dir);
    const store = createInMemoryStore();
    const parentEvents: string[] = [];
    const rt = makeGrantTestRuntime({
      async *emitRequests() {
        yield {
          type: "approval.request",
          id: "req_wrong_agent" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo ok" } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", rt.runtime, "test");
    const sessions = new SessionService(kernel);
    const parent = await sessions.createSession({ cwd: dir, permissionMode: "default" });
    const child = await sessions.createSession({
      cwd: dir,
      permissionMode: "default",
      metadata: {
        parentSessionId: parent.id,
        agentId: "agent_other",
        isSubagent: true,
        readOnly: false,
      },
    });
    kernel.events.on<{ sessionId: string; event: { type: string; id: string } }>(
      SESSION_EVENT_TOPIC,
      (p) => {
        if (p.sessionId === parent.id && p.event.type === "approval.request") {
          parentEvents.push(p.event.id);
        }
      },
    );
    await store.agents!.upsert({
      id: "agent_other",
      name: "other",
      parentSessionId: parent.id,
      childSessionId: child.id,
      role: "task",
      status: "running",
      assignment: "A",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 100,
      lastActivityAt: 100,
      depth: 1,
    });
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 2, yieldReminderMax: 0 }),
    });
    kernel.services.register("agents", agents, "test");
    await agents.hydrateFromStore();
    // Seed a grant bound to a DIFFERENT agentId into agent_other's slot.
    (agents as unknown as { approvalGrants: Map<string, ApprovalRestartGrant> }).approvalGrants.set("agent_other", {
      agentId: "agent_someone_else",
      childSessionId: child.id,
      toolName: "bash",
      argsHash: computeCanonicalArgsHash({ command: "echo ok" })!,
      effectiveCwd: realDir,
      originalRiskClassification: "standard",
      decision: { kind: "allow", scope: "once" },
      createdAt: Date.now(),
      fromRequestId: "r_x" as ApprovalRequestId,
    });
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: child.id,
      event: {
        type: "approval.request",
        id: "req_wrong_agent" as ApprovalRequestId,
        action: "bash",
        detail: { toolName: "bash", input: { command: "echo ok" } },
      },
    });
    await waitFor(() => parentEvents.includes("req_wrong_agent"));
    expect(parentEvents).toEqual(["req_wrong_agent"]);
    agents.dispose();
  });

  it("asks user when grant tool differs", async () => {
    const s = await setupSingleRestartGrantScenario({
      async *emitEvents() {
        yield {
          type: "approval.request",
          id: "req_diff_tool" as ApprovalRequestId,
          action: "edit",
          detail: { toolName: "edit", input: { command: "echo ok" } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() => s.parentApprovalEvents.some((e) => e.id === "req_diff_tool"));
    expect(s.rt.responded).toHaveLength(0);
    await s.agents.stop(s.agentId);
    s.agents.dispose();
  });

  it("asks user when grant arguments differ", async () => {
    const s = await setupSingleRestartGrantScenario({
      async *emitEvents() {
        yield {
          type: "approval.request",
          id: "req_diff_args" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo OTHER" } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() => s.parentApprovalEvents.some((e) => e.id === "req_diff_args"));
    expect(s.rt.responded).toHaveLength(0);
    await s.agents.stop(s.agentId);
    s.agents.dispose();
  });

  it("asks user when grant effective working directory differs (including per-call cwd)", async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const s = await setupSingleRestartGrantScenario({
      dir: dirA,
      heldOverrides: {
        detail: { toolName: "bash", input: { command: "echo ok", cwd: dirA } },
        args: { command: "echo ok", cwd: dirA },
        argsHash: computeCanonicalArgsHash({ command: "echo ok", cwd: dirA })!,
        effectiveCwd: fs.realpathSync(dirA),
      },
      async *emitEvents() {
        // Same tool & session, different per-call cwd (realpathed).
        yield {
          type: "approval.request",
          id: "req_diff_cwd" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo ok", cwd: dirB } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() => s.parentApprovalEvents.some((e) => e.id === "req_diff_cwd"));
    expect(s.rt.responded).toHaveLength(0);
    await s.agents.stop(s.agentId);
    s.agents.dispose();
  });

  it("allows once when agent, child session, tool, arguments, and working directory all match", async () => {
    const s = await setupSingleRestartGrantScenario({
      async *emitEvents() {
        yield {
          type: "approval.request",
          id: "req_match_1" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo ok" } },
        };
        yield {
          type: "approval.request",
          id: "req_match_2" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo ok" } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() => s.parentApprovalEvents.some((e) => e.id === "req_match_2"));
    expect(s.rt.responded.map((r) => r.req)).toEqual(["req_match_1"]);
    expect(s.parentApprovalEvents.map((e) => e.id)).toEqual(["req_match_2"]);
    await s.agents.stop(s.agentId);
    s.agents.dispose();
  });

  it("never restores or reuses a grant on second restart after used marker is written (before and after execution)", async () => {
    const dir = makeTempDir();
    const realDir = fs.realpathSync(dir);
    const store = createInMemoryStore();
    const parentEvents: string[] = [];

    // First restart: marker is written, then execution completes.
    const rt1 = makeGrantTestRuntime({
      async *emitRequests() {
        yield {
          type: "approval.request",
          id: "req_first" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo once" } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    const k1 = createKernel();
    k1.services.register("store", store, "test");
    k1.services.register("runtime", rt1.runtime, "test");
    const s1 = new SessionService(k1);
    const p1 = await s1.createSession({ cwd: dir, permissionMode: "default" });
    const c1 = await s1.createSession({
      cwd: dir,
      permissionMode: "default",
      metadata: {
        parentSessionId: p1.id,
        agentId: "agent_r2",
        isSubagent: true,
        readOnly: false,
      },
    });
    const cmd = { command: "echo once" };
    await store.agents!.upsert({
      id: "agent_r2",
      name: "r2",
      parentSessionId: p1.id,
      childSessionId: c1.id,
      role: "task",
      status: "waiting_approval",
      assignment: "ORIG",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 100,
      lastActivityAt: 100,
      depth: 1,
    });
    const held: HeldApprovalRecord = {
      agentId: "agent_r2",
      childSessionId: c1.id,
      parentSessionId: p1.id,
      requestId: "req_orig_r2" as ApprovalRequestId,
      action: "bash",
      toolName: "bash",
      detail: { toolName: "bash", input: cmd },
      args: cmd,
      argsHash: computeCanonicalArgsHash(cmd)!,
      argsExact: true,
      effectiveCwd: realDir,
      riskClassification: "standard",
      decision: { kind: "allow", scope: "once" },
      resolvedAt: 100,
      state: "held",
    };
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_r2`, held);
    const a1 = new AgentService(k1, s1, new RoleRegistry(k1, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 2, yieldReminderMax: 0 }),
    });
    k1.services.register("agents", a1, "test");
    await a1.hydrateFromStore();
    await waitFor(() => a1.findAgent("agent_r2")?.status === "idle");
    const usedKey = makeApprovalGrantUsedKey("agent_r2", "req_orig_r2");
    expect(await store.kv.get(usedKey)).toBeDefined();
    a1.dispose();

    // Simulate crash BEFORE execution leaving a `held` record alongside the durable used marker.
    await store.agents!.upsert({ ...(await store.agents!.get("agent_r2"))!, status: "waiting_approval" });
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_r2`, held);

    // Second restart: MUST NOT restore held approval or reuse grant; MUST ask user.
    const rt2 = makeGrantTestRuntime({
      async *emitRequests() {
        yield {
          type: "approval.request",
          id: "req_second_restart" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: cmd },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    const k2 = createKernel();
    k2.services.register("store", store, "test");
    k2.services.register("runtime", rt2.runtime, "test");
    k2.events.on<{ sessionId: string; event: { type: string; id: string } }>(
      SESSION_EVENT_TOPIC,
      (p) => {
        if (p.event.type === "approval.request") parentEvents.push(p.event.id);
      },
    );
    const s2 = new SessionService(k2);
    const p2 = await s2.createSession({ cwd: dir, permissionMode: "default" });
    const c2 = await s2.createSession({
      cwd: dir,
      permissionMode: "default",
      metadata: {
        parentSessionId: p2.id,
        agentId: "agent_r2",
        isSubagent: true,
        readOnly: false,
      },
    });
    await store.agents!.upsert({
      ...(await store.agents!.get("agent_r2"))!,
      parentSessionId: p2.id,
      childSessionId: c2.id,
      status: "waiting_approval",
    });
    await store.kv.set(`${HELD_APPROVAL_KV_PREFIX}agent_r2`, {
      ...held,
      parentSessionId: p2.id,
      childSessionId: c2.id,
    });
    const a2 = new AgentService(k2, s2, new RoleRegistry(k2, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 2, yieldReminderMax: 0 }),
    });
    k2.services.register("agents", a2, "test");
    await a2.hydrateFromStore();
    await waitFor(() => parentEvents.includes("req_second_restart"));
    expect(rt2.responded).toHaveLength(0);
    // Cleanup marker on teammate removal (`purgeBySession`).
    await a2.purgeBySession(p2.id);
    expect(await store.kv.get(usedKey)).toBeUndefined();
    a2.dispose();
  });

  it("asks user when writing the durable used marker fails", async () => {
    const s = await setupSingleRestartGrantScenario({
      storeWrap(store) {
        const origSet = store.kv.set.bind(store.kv);
        store.kv.set = async (key: string, value: unknown) => {
          if (key.startsWith(APPROVAL_GRANT_USED_KV_PREFIX)) {
            throw new Error("disk full");
          }
          return origSet(key, value);
        };
      },
      async *emitEvents() {
        yield {
          type: "approval.request",
          id: "req_marker_fail" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo ok" } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() => s.parentApprovalEvents.some((e) => e.id === "req_marker_fail"));
    expect(s.rt.responded).toHaveLength(0);
    await s.agents.stop(s.agentId);
    s.agents.dispose();
  });

  it("allows at most one of two concurrent identical approval requests", async () => {
    let releaseMarker!: () => void;
    let markerStarted!: () => void;
    const markerStartedPromise = new Promise<void>((r) => {
      markerStarted = r;
    });
    const markerGate = new Promise<void>((r) => {
      releaseMarker = r;
    });
    const s = await setupSingleRestartGrantScenario({
      storeWrap(store) {
        const origSet = store.kv.set.bind(store.kv);
        store.kv.set = async (key: string, value: unknown) => {
          if (key.startsWith(APPROVAL_GRANT_USED_KV_PREFIX)) {
            markerStarted();
            await markerGate;
          }
          return origSet(key, value);
        };
      },
      async *emitEvents() {
        // Hold the resumed turn open while we fire two concurrent identical requests.
        await new Promise<void>(() => {});
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() =>
      (s.agents as unknown as { approvalGrants: Map<string, unknown> }).approvalGrants.has(s.agentId),
    );
    const reqDetail = { toolName: "bash", input: { command: "echo ok" } };
    // Fire both identical requests synchronously back-to-back BEFORE the first marker write finishes.
    s.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: s.child.id,
      event: {
        type: "approval.request",
        id: "req_conc_1" as ApprovalRequestId,
        action: "bash",
        detail: reqDetail,
      },
    });
    s.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: s.child.id,
      event: {
        type: "approval.request",
        id: "req_conc_2" as ApprovalRequestId,
        action: "bash",
        detail: reqDetail,
      },
    });
    await markerStartedPromise;
    await waitFor(() => s.parentApprovalEvents.some((e) => e.id === "req_conc_2"));
    expect(s.rt.responded).toHaveLength(0);
    releaseMarker();
    await waitFor(() => s.rt.responded.some((r) => r.req === "req_conc_1"));
    expect(s.rt.responded.map((r) => r.req)).toEqual(["req_conc_1"]);
    expect(s.parentApprovalEvents.map((e) => e.id)).toEqual(["req_conc_2"]);
    await s.agents.stop(s.agentId);
    s.agents.dispose();
  });

  it("asks user after restart for high-risk action approved before restart (userOnly / dangerous / forceUserApproval)", async () => {
    const s = await setupSingleRestartGrantScenario({
      heldOverrides: {
        detail: { toolName: "bash", input: { command: "echo ok" }, userOnly: true, dangerous: true, forceUserApproval: true },
        riskClassification: "high_risk",
      },
      async *emitEvents() {
        yield {
          type: "approval.request",
          id: "req_hr_approved" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo ok" } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() => s.parentApprovalEvents.some((e) => e.id === "req_hr_approved"));
    expect(s.rt.responded).toHaveLength(0);
    expect(await s.store.kv.get(`${APPROVAL_GRANT_KV_PREFIX}${s.agentId}`)).toBeUndefined();
    await s.agents.stop(s.agentId);
    s.agents.dispose();
  });

  it("asks user when request becomes high-risk only at reissue", async () => {
    const s = await setupSingleRestartGrantScenario({
      async *emitEvents() {
        yield {
          type: "approval.request",
          id: "req_hr_reissue" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo ok" }, forceUserApproval: true },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() => s.parentApprovalEvents.some((e) => e.id === "req_hr_reissue"));
    expect(s.rt.responded).toHaveLength(0);
    await s.agents.stop(s.agentId);
    s.agents.dispose();
  });

  it("asks user when original risk classification is missing", async () => {
    const s = await setupSingleRestartGrantScenario({
      heldOverrides: { riskClassification: undefined },
      async *emitEvents() {
        yield {
          type: "approval.request",
          id: "req_no_cls" as ApprovalRequestId,
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo ok" } },
        };
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() => s.parentApprovalEvents.some((e) => e.id === "req_no_cls"));
    expect(s.rt.responded).toHaveLength(0);
    await s.agents.stop(s.agentId);
    s.agents.dispose();
  });

  it("preserves earlier denial for high-risk action without creating a grant", async () => {
    const s = await setupSingleRestartGrantScenario({
      heldOverrides: {
        detail: { toolName: "bash", input: { command: "rm -rf /tmp/x" }, userOnly: true },
        riskClassification: "high_risk",
        decision: { kind: "deny", reason: "dangerous op denied" },
      },
      async *emitEvents() {
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    await waitFor(() => Boolean(s.rt.promptsBySession.get(s.child.id)?.[0]));
    const prompt = s.rt.promptsBySession.get(s.child.id)![0]!;
    expect(prompt).toContain("denied");
    expect(prompt).toContain("dangerous op denied");
    expect(prompt).toContain("Do NOT retry");
    expect(await s.store.kv.get(`${APPROVAL_GRANT_KV_PREFIX}${s.agentId}`)).toBeUndefined();
    s.agents.dispose();
  });

  it("does not deliver and retries with backoff when persisting dispatching fails", async () => {
    let failDispatchingWrites = true;
    let dispatchingWriteAttempts = 0;
    const s = await setupSingleRestartGrantScenario({
      storeWrap(store) {
        const origSet = store.kv.set.bind(store.kv);
        store.kv.set = async (key: string, value: unknown) => {
          if (
            key.startsWith(HELD_APPROVAL_KV_PREFIX) &&
            (value as HeldApprovalRecord)?.state === "dispatching"
          ) {
            dispatchingWriteAttempts += 1;
            if (failDispatchingWrites) {
              throw new Error("kv temporarily unavailable");
            }
          }
          return origSet(key, value);
        };
      },
      async *emitEvents() {
        yield { type: "turn.end", reason: "done" };
      },
    });
    await s.agents.hydrateFromStore();
    expect(dispatchingWriteAttempts).toBe(1);
    // Must NOT have resumed or created a grant while write failed.
    expect(s.rt.promptsBySession.get(s.child.id) ?? []).toHaveLength(0);
    expect(await s.store.kv.get(`${APPROVAL_GRANT_KV_PREFIX}${s.agentId}`)).toBeUndefined();
    expect(s.agents.findAgent(s.agentId)?.status).toBe("waiting_approval");
    const persisted = await s.store.kv.get<HeldApprovalRecord>(`${HELD_APPROVAL_KV_PREFIX}${s.agentId}`);
    expect(persisted?.state).toBe("held");
    // No tight loop when another promotion pass runs during backoff.
    await (s.agents as unknown as { promoteQueuedAgents(): Promise<void> }).promoteQueuedAgents();
    expect(dispatchingWriteAttempts).toBe(1);
    failDispatchingWrites = false;
    s.agents.dispose();
  });

  it("supports null-limit combinations (global unlimited + project cap, global capped + unlimited project, both unlimited)", () => {
    expect(DEFAULT_TEAM_PARITY_CONFIG.maxConcurrent).toBeNull();
    expect(resolveTeamMaxConcurrent(null)).toBeNull();
    expect(resolveTeamMaxConcurrent("unlimited")).toBeNull();
    expect(resolveTeamMaxConcurrent("UNLIMITED")).toBeNull();
    expect(resolveTeamMaxConcurrent(12)).toBe(12);
    expect(resolveTeamMaxConcurrent(100)).toBe(100);
    expect(resolveTeamMaxConcurrent(0)).toBeNull();
    expect(resolveTeamMaxConcurrent(undefined)).toBeNull();

    const fair = createEmptySchedulerState();
    const baseHolder = (id: string, projectKey: string): SchedulerHolder => ({
      agentId: id,
      name: id,
      role: "coder",
      parentSessionId: "s1",
      rootSessionId: "s1",
      projectKey,
    });
    const baseCand = (
      id: string,
      projectKey: string,
      projectCap: number | null,
      waitingFor: readonly { agentId: string; name: string }[] = [],
    ): SchedulerCandidate => ({
      agentId: id,
      name: id,
      role: "coder",
      parentSessionId: "s1",
      rootSessionId: "s1",
      projectKey,
      projectCap,
      queueIndex: 0,
      queuedAt: 100,
      reviewsPeers: false,
      isResumer: false,
      waitingFor,
    });

    // 1. Global unlimited + project cap = 1 (with 1 running in project A): only project cap applies.
    const gUnlSnap: Parameters<typeof computeQueueInfoMap>[0] = {
      globalCap: null,
      totalInUse: 5,
      projectInUse: new Map([["projA", 1]]),
      holders: [baseHolder("hA", "projA")],
      candidates: [
        baseCand("cA", "projA", 1),
        baseCand("cB", "projB", null),
        baseCand("cR", "projB", null, [{ agentId: "hA", name: "hA" }]),
      ],
      fairState: fair,
    };
    expect(selectNextCandidate(gUnlSnap)?.agentId).toBe("cB");
    const gUnlMap = computeQueueInfoMap(gUnlSnap);
    expect(gUnlMap.get("cA")?.reason).toBe("project_capacity");
    expect(gUnlMap.get("cA")?.limit).toBe(1);
    expect(gUnlMap.get("cB")).toBeUndefined();
    expect(gUnlMap.get("cR")?.reason).toBe("waiting_review_target");
    expect(gUnlMap.get("cR")?.limit).toBeNull();
    expect(gUnlMap.get("cR")?.tuning).toBeUndefined();

    // 2. Global capped (2) + unlimited project: starts only when no other project waits solely on global.
    const pUnlAlone = {
      globalCap: 2,
      totalInUse: 2,
      projectInUse: new Map([["projA", 2]]),
      holders: [baseHolder("h1", "projA"), baseHolder("h2", "projA")],
      candidates: [baseCand("cA", "projA", null)],
      fairState: fair,
    };
    expect(selectNextCandidate(pUnlAlone)?.agentId).toBe("cA");

    const pUnlWithPeer = {
      ...pUnlAlone,
      candidates: [baseCand("cA", "projA", null), baseCand("cB", "projB", 2)],
    };
    expect(selectNextCandidate(pUnlWithPeer)).toBeUndefined();
  });

  it("applies runtime limit changes immediately without preempting running teammates and refreshes queue", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();
    const resolvers: Array<() => void> = [];
    const rt = makeGrantTestRuntime({
      async *emitRequests() {
        await new Promise<void>((r) => resolvers.push(r));
        yield { type: "turn.end", reason: "done" };
      },
    });
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", rt.runtime, "test");
    const sessions = new SessionService(kernel);
    const parent = await sessions.createSession({ cwd: dir });
    let limit: number | null = 1;
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: limit, yieldReminderMax: 0 }),
    });
    kernel.services.register("agents", agents, "test");

    await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        { agent: "task", name: "w1", task: "1" },
        { agent: "task", name: "w2", task: "2" },
        { agent: "task", name: "w3", task: "3" },
      ],
    });
    await waitFor(() => agents.listAgents({ status: "running" }).length === 1);
    expect(agents.listAgents({ status: "queued" })[0]?.queue?.limit).toBe(1);

    // Raise to 2 -> promotes 1 immediately and refreshes queue limit to 2.
    limit = 2;
    kernel.events.emit("config.updated", { key: "team.maxConcurrent" });
    await waitFor(() => agents.listAgents({ status: "running" }).length === 2);
    expect(agents.listAgents({ status: "queued" })[0]?.queue?.limit).toBe(2);

    // Lower to 1 -> never preempts already-running 2 teammates.
    limit = 1;
    kernel.events.emit("config.updated", { key: "team.maxConcurrent" });
    await new Promise((r) => setTimeout(r, 20));
    expect(agents.listAgents({ status: "running" }).length).toBe(2);

    // Change to unlimited (null) -> promotes remaining queued teammate immediately.
    limit = null;
    kernel.events.emit("config.updated", { key: "team.maxConcurrent" });
    await waitFor(() => agents.listAgents({ status: "running" }).length === 3);

    for (const r of resolvers) r();
    await waitFor(() => agents.listAgents({ status: "idle" }).length === 3);
    agents.dispose();
  });

  it("enforces a non-default cap other than 6 (e.g. 12)", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();
    let releaseAll = false;
    const resolvers: Array<() => void> = [];
    const rt = makeGrantTestRuntime({
      async *emitRequests() {
        if (!releaseAll) {
          await new Promise<void>((r) => resolvers.push(r));
        }
        yield { type: "turn.end", reason: "done" };
      },
    });
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", rt.runtime, "test");
    const sessions = new SessionService(kernel);
    const parent = await sessions.createSession({ cwd: dir });
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: 12, yieldReminderMax: 0 }),
    });
    kernel.services.register("agents", agents, "test");

    await agents.spawn({
      parentSessionId: parent.id,
      tasks: Array.from({ length: 14 }, (_, i) => ({
        agent: "task",
        name: `cap12-${i}`,
        task: `task ${i}`,
      })),
    });
    await waitFor(() => agents.listAgents({ status: "running" }).length === 12);
    const queued = agents.listAgents({ status: "queued" });
    expect(queued).toHaveLength(2);
    expect(queued[0]?.queue?.limit).toBe(12);
    expect(queued[0]?.queue?.inUse).toBe(12);

    releaseAll = true;
    for (const r of resolvers) r();
    await waitFor(() => agents.listAgents({ status: "idle" }).length === 14);
    agents.dispose();
  });

  it("handles 100 teammates unlimited and capped with bounded agent.updated events", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();
    let releaseAll = false;
    const resolvers: Array<() => void> = [];
    const rt = makeGrantTestRuntime({
      async *emitRequests() {
        if (!releaseAll) {
          await new Promise<void>((r) => resolvers.push(r));
        }
        yield { type: "turn.end", reason: "done" };
      },
    });
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", rt.runtime, "test");
    const sessions = new SessionService(kernel);
    const parent = await sessions.createSession({ cwd: dir });
    let limit: number | null = 2;
    const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel, { homeDir: dir }), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, maxConcurrent: limit, yieldReminderMax: 0 }),
    });
    kernel.services.register("agents", agents, "test");

    let updatedEvents = 0;
    kernel.events.on(AGENT_UPDATED_TOPIC, () => {
      updatedEvents += 1;
    });

    await agents.spawn({
      parentSessionId: parent.id,
      tasks: Array.from({ length: 100 }, (_, i) => ({
        agent: "task",
        name: `t-${i}`,
        task: `work ${i}`,
      })),
    });
    await waitFor(() => agents.listAgents({ status: "running" }).length === 2);
    expect(agents.listAgents({ status: "queued" })).toHaveLength(98);

    // Repeating emit without any queue state change MUST emit 0 additional agent.updated events.
    const countAfterSpawn = updatedEvents;
    (agents as unknown as { emitQueueUpdatesIfChanged(immediate?: boolean): void }).emitQueueUpdatesIfChanged(true);
    expect(updatedEvents).toBe(countAfterSpawn);

    // Switch to unlimited -> all 100 run in a single pass with bounded events.
    const countBeforeUnlimited = updatedEvents;
    limit = null;
    kernel.events.emit("config.updated", { key: "team.maxConcurrent" });
    await waitFor(() => agents.listAgents({ status: "running" }).length === 100, 15_000);
    // At most a small constant factor per teammate (no O(N²) event storm).
    expect(updatedEvents - countBeforeUnlimited).toBeLessThanOrEqual(200);

    releaseAll = true;
    for (const r of resolvers) r();
    await waitFor(() => agents.listAgents({ status: "idle" }).length === 100, 15_000);
    agents.dispose();
  }, 30_000);

  it("reports status bar agentCounts, text, tooltip, and tone for queued-only, approval-only, and resuming", async () => {
    const dir = makeTempDir();
    const store = createInMemoryStore();
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    const rt = makeGrantTestRuntime();
    kernel.services.register("runtime", rt.runtime, "test");
    const sessions = new SessionService(kernel);
    const parent = await sessions.createSession({ cwd: dir });

    let mockedAgents: AgentRecord[] = [];
    const fakeAgents = {
      listAgents: () => mockedAgents,
      getSessionAgentQueueSummary: () => undefined,
    } as unknown as AgentService;
    kernel.services.register("agents", fakeAgents, "test");

    const status = new StatusService(kernel, {
      sessions,
      git: { getBranch: async () => null } as never,
      memory: {} as never,
      runtimes: { get: () => undefined } as never,
      models: { getModelInfo: () => undefined, getUsageReport: async () => undefined } as never,
    });

    const makeAgent = (id: string, statusVal: AgentRecord["status"], queue?: AgentRecord["queue"]): AgentRecord => ({
      id,
      name: id,
      parentSessionId: parent.id,
      role: "task",
      status: statusVal,
      assignment: "x",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 1,
      lastActivityAt: 1,
      depth: 1,
      ...(queue ? { queue } : {}),
    });
    const fakeQueue = {
      reason: "global_capacity" as const,
      queuedAt: 1,
      inUse: 1,
      limit: 1,
      totalQueued: 1,
      holders: [],
    };

    // 1. Queued-only: item appears, tone is default (NOT warning).
    mockedAgents = [makeAgent("q1", "queued", fakeQueue)];
    const snapQueuedOnly = await status.getSnapshot(parent.id);
    const itemQ = snapQueuedOnly.items.find((i) => i.id === "team.agents");
    expect(itemQ?.agentCounts).toEqual({ running: 0, waitingApproval: 0, queued: 1, total: 1 });
    expect(itemQ?.text).toBe("队员 1 排队");
    expect(itemQ?.tone ?? "default").toBe("default");
    expect(itemQ?.tooltip).toBe("当前会话队员：0 运行中，0 待审批，1 排队中，共 1 名");

    // 2. Approval-only (without queue): waitingApproval = 1, tone = warning.
    mockedAgents = [makeAgent("a1", "waiting_approval")];
    const snapApproval = await status.getSnapshot(parent.id);
    const itemA = snapApproval.items.find((i) => i.id === "team.agents");
    expect(itemA?.agentCounts).toEqual({ running: 0, waitingApproval: 1, queued: 0, total: 1 });
    expect(itemA?.text).toBe("队员 1 待审批");
    expect(itemA?.tone).toBe("warning");
    expect(itemA?.tooltip).toBe("当前会话队员：0 运行中，1 待审批，0 排队中，共 1 名");

    // 3. Resuming (waiting_approval WITH queue) + running + approval-only + queued.
    mockedAgents = [
      makeAgent("r1", "running"),
      makeAgent("a1", "waiting_approval"),
      makeAgent("q1", "queued", fakeQueue),
      makeAgent("rs1", "waiting_approval", { ...fakeQueue, resuming: true }),
    ];
    expect(countSessionAgents(mockedAgents)).toEqual({
      running: 1,
      waitingApproval: 1,
      queued: 2,
      total: 4,
    });
    const snapMix = await status.getSnapshot(parent.id);
    const itemMix = snapMix.items.find((i) => i.id === "team.agents");
    expect(itemMix?.agentCounts).toEqual({ running: 1, waitingApproval: 1, queued: 2, total: 4 });
    expect(itemMix?.text).toBe("队员 1 运行 · 1 待审批 · 2 排队");
    expect(itemMix?.tone).toBe("warning");
    expect(itemMix?.tooltip).toBe("当前会话队员：1 运行中，1 待审批，2 排队中，共 4 名");
  });

  it("AgentService.getQueueSnapshot counts queued and held resumers while excluding other projects' lower caps", async () => {
    const dirA = makeTempDir("mira-qsnap-a-");
    const dirB = makeTempDir("mira-qsnap-b-");
    const store = createInMemoryStore();
    const kernel = createKernel();
    const rt = makeInteractiveRuntime();
    rt.setApprovalActionByMatch((text) =>
      text.includes("ASK") ? { action: "bash", detail: { command: "echo hi" } } : undefined,
    );
    rt.setHoldTurnByMatch((text) => !text.startsWith("after:"));

    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", rt.runtime, "test");
    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: dirA });
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: (cwd) => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
        // Global cap = 2, project B cap = 1 (lower than global), project A cap = 2
        maxConcurrent:
          cwd && fs.realpathSync(cwd) === fs.realpathSync(dirB) ? 1 : 2,
      }),
    });
    kernel.services.register("agents", agents, "test");

    const parentA = await sessions.createSession({ cwd: dirA, permissionMode: "auto" });
    const parentB = await sessions.createSession({ cwd: dirB, permissionMode: "auto" });

    // Project B starts 1 running + 1 queued (blocked by B's own lower cap = 1, while global inUse is 1/2!)
    const batchB = await agents.spawn({
      parentSessionId: parentB.id,
      tasks: [
        { agent: "task", name: "b-run", task: "HOLD_B1" },
        { agent: "task", name: "b-cap-q", task: "HOLD_B2" },
      ],
    });
    await waitFor(() => agents.findAgent(batchB.agents[0]!.id)?.status === "running");
    await waitFor(() => agents.findAgent(batchB.agents[1]!.id)?.status === "queued");

    // Project A sees 0 queued (B's queued teammate is blocked by B's own cap 1 < global 2)
    expect(agents.getQueueSnapshot(dirA)).toEqual({ queued: 0, inUse: 1, limit: 2 });
    // Project B DOES count its own project-cap-blocked teammate
    expect(agents.getQueueSnapshot(dirB)).toEqual({ queued: 1, inUse: 1, limit: 2 });

    // Project A fills the 2nd global slot with an approval-requesting agent, resolves it while full,
    // plus queues 1 normal teammate on global capacity.
    const batchA = await agents.spawn({
      parentSessionId: parentA.id,
      tasks: [
        { agent: "task", name: "a-ask", task: "ASK_A" },
        { agent: "task", name: "a-run", task: "HOLD_A_RUN" },
        { agent: "task", name: "a-q", task: "HOLD_A_Q" },
      ],
    });
    const askId = batchA.agents[0]!.id;
    const aRunId = batchA.agents[1]!.id;
    const aQId = batchA.agents[2]!.id;
    await waitFor(() => agents.findAgent(askId)?.status === "waiting_approval");
    await waitFor(() => agents.findAgent(aRunId)?.status === "running");
    await waitFor(() => agents.findAgent(aQId)?.status === "queued");

    // Resolve a-ask while global slots are 2/2 full (b-run + a-run) -> held resumer!
    const reqId = `apr_${agents.findAgent(askId)!.childSessionId!}` as ApprovalRequestId;
    await sessions.respond(parentA.id, reqId, { kind: "allow", scope: "once" });
    await waitFor(() => agents.findAgent(askId)?.queue?.resuming === true);

    // Project A sees 2 queued (a-ask resumer + a-q), still excludes b-cap-q (B's lower cap)
    expect(agents.getQueueSnapshot(dirA)).toEqual({ queued: 2, inUse: 2, limit: 2 });
    // Project B sees 3 queued (a-ask resumer + a-q + its own b-cap-q)
    expect(agents.getQueueSnapshot(dirB)).toEqual({ queued: 3, inUse: 2, limit: 2 });

    rt.releaseAll();
    agents.dispose();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });
});
});
