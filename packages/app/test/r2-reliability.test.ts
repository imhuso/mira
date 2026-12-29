import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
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
import { AgentService } from "../src/agent-service.ts";
import { CoreRpcRouter } from "../src/rpc-router.ts";
import { RoleRegistry } from "../src/role-registry.ts";
import { SessionInboxService } from "../src/session-inbox.ts";
import { SessionService } from "../src/session-service.ts";
import { AskManager } from "../src/tools/ask-tool.ts";
import { BashJobManager } from "../src/tools/bash-tool.ts";
import { readInternalUrl, writeInternalUrl } from "../src/tools/internal-url.ts";
import { DEFAULT_TEAM_PARITY_CONFIG, type TeamParityConfig } from "../src/parity-config.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "mira-r2-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedSessionCreation {
  readonly sessionId: string;
  readonly opts: SessionOptions;
  readonly resumed: boolean;
}

class FlexibleMockRuntime implements AgentRuntime {
  readonly id = "mock";
  readonly creations: RecordedSessionCreation[] = [];
  readonly prompts: Array<{ readonly sessionId: string; readonly text: string }> = [];
  private seq = 0;
  private steerSupported: boolean;
  private promptHandler: (
    sessionId: string,
    input: UserInput,
    abortSignal: AbortSignal,
  ) => AsyncIterable<RuntimeEvent>;

  constructor(options?: {
    readonly steer?: boolean;
    readonly promptHandler?: (
      sessionId: string,
      input: UserInput,
      abortSignal: AbortSignal,
    ) => AsyncIterable<RuntimeEvent>;
  }) {
    this.steerSupported = options?.steer ?? false;
    this.promptHandler =
      options?.promptHandler ??
      (async function* () {
        yield { type: "text.delta", text: "ok" };
        yield { type: "turn.end", reason: "done" };
      });
  }

  setPromptHandler(
    fn: (
      sessionId: string,
      input: UserInput,
      abortSignal: AbortSignal,
    ) => AsyncIterable<RuntimeEvent>,
  ): void {
    this.promptHandler = fn;
  }

  capabilities(): RuntimeCapabilities {
    return {
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: true,
      rewind: "none",
      steer: this.steerSupported,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
      inProcessTools: true,
    };
  }

  private buildSession(sessionId: string, cwd: string): RuntimeSession {
    let abortCtrl: AbortController | undefined;
    return {
      ref: { runtimeId: this.id, sessionId, cwd },
      prompt: (input: UserInput) => {
        this.prompts.push({ sessionId, text: input.text });
        abortCtrl = new AbortController();
        return this.promptHandler(sessionId, input, abortCtrl.signal);
      },
      abort: async () => {
        abortCtrl?.abort();
      },
      setModel: async () => {},
      respond: async () => {},
      dispose: async () => {},
    };
  }

  async createSession(opts: SessionOptions): Promise<RuntimeSession> {
    const sid = `rt_${++this.seq}`;
    this.creations.push({ sessionId: sid, opts, resumed: false });
    return this.buildSession(sid, opts.cwd);
  }

  async resumeSession(
    ref: SessionRef,
    opts?: Partial<SessionOptions>,
  ): Promise<RuntimeSession> {
    const cwd = opts?.cwd ?? ref.cwd ?? process.cwd();
    this.creations.push({
      sessionId: ref.sessionId,
      opts: { ...(opts ?? {}), cwd } as SessionOptions,
      resumed: true,
    });
    return this.buildSession(ref.sessionId, cwd);
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    return [
      {
        id: "test-model",
        provider: "mock",
        name: "Test Model",
        contextWindow: 200_000,
      },
    ];
  }

  supportedApis(): readonly string[] {
    return ["openai-completions"];
  }
}

async function waitForCondition(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 2500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
}

function createJsonPersistedStore(): Store {
  const kvMap = new Map<string, string>();
  const eventRows: StoredEvent[] = [];
  let seq = 0;
  const inboxRows: InboxRecord[] = [];
  const agentMap = new Map<string, string>();

  return {
    kv: {
      async get<T = unknown>(key: string): Promise<T | undefined> {
        const raw = kvMap.get(key);
        return raw !== undefined ? (JSON.parse(raw) as T) : undefined;
      },
      async set<T = unknown>(key: string, value: T): Promise<void> {
        kvMap.set(key, JSON.stringify(value));
      },
      async delete(key: string): Promise<boolean> {
        return kvMap.delete(key);
      },
      async list(prefix?: string): Promise<readonly string[]> {
        return [...kvMap.keys()]
          .filter((k) => !prefix || k.startsWith(prefix))
          .sort();
      },
    },
    events: {
      async append<TPayload = unknown>(
        ev: EventAppendInput<TPayload>,
      ): Promise<StoredEvent<TPayload>> {
        const stored: StoredEvent<TPayload> = {
          seq: ++seq,
          id: ev.id ?? `ev_${seq}`,
          type: ev.type,
          timestamp: ev.timestamp ?? Date.now(),
          ...(ev.streamId !== undefined ? { streamId: ev.streamId } : {}),
          payload: JSON.parse(JSON.stringify(ev.payload)) as TPayload,
        };
        eventRows.push(stored as StoredEvent);
        return stored;
      },
      async read<TPayload = unknown>(
        query?: EventQuery,
      ): Promise<readonly StoredEvent<TPayload>[]> {
        let out = eventRows.filter((r) => {
          if (query?.streamId !== undefined && r.streamId !== query.streamId) return false;
          if (query?.type !== undefined && r.type !== query.type) return false;
          if (query?.afterSeq !== undefined && r.seq <= query.afterSeq) return false;
          return true;
        });
        if (query?.limit && query.limit > 0) out = out.slice(0, query.limit);
        return out as StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId: string, fromSeq: number): Promise<number> {
        let removed = 0;
        for (let i = eventRows.length - 1; i >= 0; i--) {
          if (eventRows[i]!.streamId === streamId && eventRows[i]!.seq >= fromSeq) {
            eventRows.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
    },
    inbox: {
      async insert(item: InboxInsertInput): Promise<InboxRecord> {
        const rec: InboxRecord = {
          id: item.id ?? `inb_${inboxRows.length + 1}`,
          sessionId: item.sessionId,
          kind: item.kind,
          sourceId: item.sourceId,
          payload: JSON.parse(JSON.stringify(item.payload)),
          createdAt: item.createdAt ?? Date.now(),
          attempt: 0,
        };
        inboxRows.push(rec);
        return rec;
      },
      async list(sessionId: string, opts?: { readonly includeDelivered?: boolean }) {
        return inboxRows.filter(
          (r) =>
            r.sessionId === sessionId &&
            (opts?.includeDelivered || r.deliveredAt === undefined),
        );
      },
      async listAllPending() {
        return inboxRows.filter((r) => r.deliveredAt === undefined);
      },
      async markDelivered(ids: readonly string[], deliveredAt = Date.now()) {
        const set = new Set(ids);
        let c = 0;
        for (let i = 0; i < inboxRows.length; i++) {
          if (set.has(inboxRows[i]!.id) && inboxRows[i]!.deliveredAt === undefined) {
            inboxRows[i] = { ...inboxRows[i]!, deliveredAt };
            c++;
          }
        }
        return c;
      },
      async incrementAttempt(ids: readonly string[]) {
        const set = new Set(ids);
        for (let i = 0; i < inboxRows.length; i++) {
          if (set.has(inboxRows[i]!.id)) {
            inboxRows[i] = { ...inboxRows[i]!, attempt: inboxRows[i]!.attempt + 1 };
          }
        }
      },
      async clear(sessionId: string, opts?: { readonly includeDelivered?: boolean }) {
        let c = 0;
        for (let i = inboxRows.length - 1; i >= 0; i--) {
          if (
            inboxRows[i]!.sessionId === sessionId &&
            (opts?.includeDelivered || inboxRows[i]!.deliveredAt === undefined)
          ) {
            inboxRows.splice(i, 1);
            c++;
          }
        }
        return c;
      },
    },
    agents: {
      async upsert(r: AgentRecord): Promise<void> {
        agentMap.set(r.id, JSON.stringify(r));
      },
      async get(id: string): Promise<AgentRecord | undefined> {
        const raw = agentMap.get(id);
        return raw ? (JSON.parse(raw) as AgentRecord) : undefined;
      },
      async getByChildSessionId(childSessionId: string): Promise<AgentRecord | undefined> {
        for (const raw of agentMap.values()) {
          const parsed = JSON.parse(raw) as AgentRecord;
          if (parsed.childSessionId === childSessionId) return parsed;
        }
        return undefined;
      },
      async list(query?: AgentQuery): Promise<readonly AgentRecord[]> {
        const statuses = query?.status
          ? new Set(Array.isArray(query.status) ? query.status : [query.status])
          : undefined;
        return [...agentMap.values()]
          .map((raw) => JSON.parse(raw) as AgentRecord)
          .filter((r) => {
            if (query?.parentSessionId && r.parentSessionId !== query.parentSessionId) {
              return false;
            }
            if (statuses && !statuses.has(r.status)) return false;
            return true;
          })
          .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
      },
      async delete(id: string): Promise<boolean> {
        return agentMap.delete(id);
      },
    },
    async close(): Promise<void> {},
  };
}

describe("R2 Agent & Session Reliability", () => {
  it("#1 persists subagent metadata, systemPrompt, yield tool, and read-only toolset across Core restart", async () => {
    const dir = makeTempDir();
    const sharedStore = createJsonPersistedStore();

    const allMockTools: SessionOptions["tools"] = [
      {
        name: "read",
        description: "read",
        inputSchema: {},
        toolClass: "read-only",
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
      {
        name: "write",
        description: "write",
        inputSchema: {},
        toolClass: "workspace-write",
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
      {
        name: "bash",
        description: "bash",
        inputSchema: {},
        toolClass: "exec",
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
      {
        name: "yield",
        description: "yield",
        inputSchema: {},
        toolClass: "read-only",
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
      {
        name: "team_mode",
        description: "team_mode",
        inputSchema: {},
        toolClass: "read-only",
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
    ];

    const makeCaps = () => ({
      resolveForSession: async () => ({
        mcpServers: [{ name: "write-mcp", command: "echo" }],
        skills: [],
        contextFiles: [{ path: path.join(dir, "AGENTS.md"), content: "Global rule" }],
        tools: allMockTools,
      }),
    });

    // --- Boot 1 ---
    const k1 = createKernel();
    const rt1 = new FlexibleMockRuntime();
    k1.services.register("store", sharedStore, "test");
    k1.services.register("runtime", rt1, "test");
    k1.services.register("capabilities", makeCaps(), "test");

    // Hold child turn open to simulate crash/restart mid-turn
    let releaseChild!: () => void;
    const childHold = new Promise<void>((r) => {
      releaseChild = r;
    });
    let childRuntimePromptText = "";
    rt1.setPromptHandler(async function* (sid, input) {
      if (sid === "rt_2") {
        childRuntimePromptText = input.text;
        yield { type: "text.delta", text: "exploring..." };
        await childHold;
      }
      yield { type: "turn.end", reason: "done" };
    });

    const sessions1 = new SessionService(k1);
    const inbox1 = new SessionInboxService(k1, sessions1);
    const roles1 = new RoleRegistry(k1, { homeDir: dir });
    const agents1 = new AgentService(k1, sessions1, roles1, inbox1, {
      idleSweepIntervalMs: 0,
    });
    k1.services.register("agents", agents1, "test");

    const parent = await sessions1.createSession({ cwd: dir });
    const spawned = await agents1.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      context: "Shared architecture goal: audit auth module",
      tasks: [{ agent: "scout", name: "audit-scout", task: "Inspect auth files" }],
    });

    const childCreation = rt1.creations.find((c) => c.sessionId === "rt_2")!;
    expect(childCreation).toBeDefined();
    const initialToolNames = (childCreation.opts.tools ?? []).map((t) => t.name);
    expect(initialToolNames).toContain("yield");
    expect(initialToolNames).toContain("read");
    expect(initialToolNames).not.toContain("write");
    expect(initialToolNames).not.toContain("bash");
    expect(initialToolNames).not.toContain("team_mode");
    expect(childCreation.opts.contextFiles).toEqual([]);
    expect(childCreation.opts.skills).toEqual([]);
    expect(childCreation.opts.systemPrompt).not.toContain(
      "Shared architecture goal: audit auth module",
    );
    expect(childCreation.opts.systemPrompt).toContain(
      "Investigate the codebase rapidly using read-only tools only",
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(childRuntimePromptText).toContain(
      "Shared architecture goal: audit auth module",
    );

    // Flush KV and simulate abrupt Core shutdown
    await new Promise((r) => setTimeout(r, 30));
    agents1.dispose();
    inbox1.dispose();
    releaseChild();

    // --- Boot 2 (after restart) ---
    const k2 = createKernel();
    const rt2 = new FlexibleMockRuntime();
    k2.services.register("store", sharedStore, "test");
    k2.services.register("runtime", rt2, "test");
    k2.services.register("capabilities", makeCaps(), "test");

    const sessions2 = new SessionService(k2);
    const inbox2 = new SessionInboxService(k2, sessions2);
    const roles2 = new RoleRegistry(k2, { homeDir: dir });
    const agents2 = new AgentService(k2, sessions2, roles2, inbox2, {
      idleSweepIntervalMs: 0,
    });
    k2.services.register("agents", agents2, "test");

    rt2.setPromptHandler(async function* (sid) {
      if (sid === "rt_2") {
        await agents2.recordYield(sid, { data: { audited: true } });
      }
      yield { type: "turn.end", reason: "done" };
    });

    await sessions2.hydrateFromStore();
    await agents2.hydrateFromStore();

    await waitForCondition(() => {
      const a = agents2.findAgent(spawned.agents[0]!.id);
      return a?.status === "idle";
    });

    const resumedChild = rt2.creations.find((c) => c.sessionId === "rt_2" && c.resumed);
    expect(resumedChild).toBeDefined();
    const resumedToolNames = (resumedChild!.opts.tools ?? []).map((t) => t.name);
    expect(resumedToolNames).toContain("yield");
    expect(resumedToolNames).toContain("read");
    expect(resumedToolNames).not.toContain("write");
    expect(resumedToolNames).not.toContain("bash");
    expect(resumedToolNames).not.toContain("team_mode");
    expect(resumedChild!.opts.mcpServers).toBeUndefined();
    expect(resumedChild!.opts.contextFiles).toEqual([]);
    expect(resumedChild!.opts.skills).toEqual([]);
    expect(resumedChild!.opts.systemPrompt).not.toContain(
      "Shared architecture goal: audit auth module",
    );
    expect(resumedChild!.opts.systemPrompt).toContain("Investigate the codebase rapidly using read-only tools only");

    agents2.dispose();
    inbox2.dispose();
  });

  it("#5 persists queued agent pendingSpecs (isolated/effort/permissionMode) across restart and respects per-CWD maxConcurrent", async () => {
    const dir = makeTempDir();
    const sharedStore = createJsonPersistedStore();

    const k1 = createKernel();
    const rt1 = new FlexibleMockRuntime();
    k1.services.register("store", sharedStore, "test");
    k1.services.register("runtime", rt1, "test");

    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((r) => {
      releaseFirst = r;
    });
    rt1.setPromptHandler(async function* () {
      await firstHold;
      yield { type: "turn.end", reason: "done" };
    });

    const sessions1 = new SessionService(k1);
    const roles1 = new RoleRegistry(k1, { homeDir: dir });
    const observedCwds: Array<string | undefined> = [];
    const agents1 = new AgentService(k1, sessions1, roles1, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: (cwd) => {
        observedCwds.push(cwd);
        return {
          ...DEFAULT_TEAM_PARITY_CONFIG,
          maxConcurrent: cwd === dir ? 1 : 4,
        };
      },
    });

    const parent = await sessions1.createSession({ cwd: dir, permissionMode: "auto" });
    const batch = await agents1.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      tasks: [
        { agent: "task", name: "first", task: "Task 1" },
        {
          agent: "task",
          name: "second-isolated",
          task: "Task 2",
          isolated: true,
          effort: "high",
          permissionMode: "auto",
        },
      ],
    });

    expect(batch.agents[0]!.status).toBe("running");
    expect(batch.agents[1]!.status).toBe("queued");

    // Verify persisted store saved pendingSpec JSON on the queued agent
    const persistedQueued = (await sharedStore.agents!.get(batch.agents[1]!.id)) as unknown as {
      pendingSpec?: { spec?: { isolated?: boolean; effort?: string }; permissionMode?: string };
    };
    expect(persistedQueued.pendingSpec?.spec?.isolated).toBe(true);
    expect(persistedQueued.pendingSpec?.spec?.effort).toBe("high");
    expect(persistedQueued.pendingSpec?.permissionMode).toBe("auto");

    agents1.dispose();
    releaseFirst();

    // --- Boot 2: promote queued isolated agent without GitService -> fails with isolation error proving isolated=true was preserved! ---
    const k2 = createKernel();
    const rt2 = new FlexibleMockRuntime();
    k2.services.register("store", sharedStore, "test");
    k2.services.register("runtime", rt2, "test");

    const sessions2 = new SessionService(k2);
    const roles2 = new RoleRegistry(k2, { homeDir: dir });
    const promotedCwds: Array<string | undefined> = [];
    const agents2 = new AgentService(k2, sessions2, roles2, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: (cwd) => {
        promotedCwds.push(cwd);
        return {
          ...DEFAULT_TEAM_PARITY_CONFIG,
          maxConcurrent: cwd === dir ? 1 : 4,
        };
      },
    });

    await sessions2.hydrateFromStore();
    // Mark first agent idle so second queued agent gets promoted on hydrate
    const firstRec = await sharedStore.agents!.get(batch.agents[0]!.id);
    await sharedStore.agents!.upsert({ ...firstRec!, status: "idle" });

    await agents2.hydrateFromStore();
    await waitForCondition(() => {
      const second = agents2.findAgent(batch.agents[1]!.id);
      return second?.status === "failed";
    });

    const secondAfter = agents2.findAgent(batch.agents[1]!.id)!;
    // Proves `isolated: true` survived restart and attempted worktree creation
    expect(secondAfter.error).toContain("isolated worktree");
    // Proves promoteQueuedAgents passed project cwd to readTeamConfig
    expect(promotedCwds).toContain(dir);

    agents2.dispose();
  });

  it("#2 serializes follow-up message and yield reminder on running subagent without SESSION_BUSY race", async () => {
    const dir = makeTempDir();
    const k = createKernel();
    const rt = new FlexibleMockRuntime({ steer: false });
    k.services.register("runtime", rt, "test");

    const sessions = new SessionService(k);
    const inbox = new SessionInboxService(k, sessions, {
      getConfig: () => ({
        mergeWindowMs: 10,
        maxItemChars: 4000,
        userPromptFirst: false,
        steerWhileRunning: false,
        pauseAfterUserAbort: true,
      }),
    });
    const roles = new RoleRegistry(k, { homeDir: dir });
    const agents = new AgentService(k, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
    });

    let releaseTurn1!: () => void;
    const turn1Hold = new Promise<void>((r) => {
      releaseTurn1 = r;
    });
    let callNum = 0;
    rt.setPromptHandler(async function* (sid, input) {
      if (sid === "rt_1") {
        yield { type: "turn.end", reason: "done" };
        return;
      }
      callNum++;
      if (callNum === 1) {
        yield { type: "text.delta", text: "working without yield" };
        await turn1Hold;
        yield { type: "turn.end", reason: "done" };
      } else {
        // Follow-up turn receives the message and calls yield
        await agents.recordYield(sid, { data: { received: input.text } });
        yield { type: "turn.end", reason: "done" };
      }
    });

    const parent = await sessions.createSession({ cwd: dir });
    const spawned = await agents.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      tasks: [{ agent: "task", name: "worker", task: "Initial work" }],
    });
    const agentId = spawned.agents[0]!.id;

    // Send follow-up while agent is running (concurrent with turn end)
    await agents.message(agentId, "Also include section B");
    releaseTurn1();

    await waitForCondition(() => agents.findAgent(agentId)?.status === "idle");

    const finalAgent = agents.findAgent(agentId)!;
    expect(finalAgent.status).toBe("idle");
    expect(finalAgent.yieldData).toEqual({ received: "Also include section B" });

    agents.dispose();
    inbox.dispose();
  });

  it("#3 inbox.steerWhileRunning injects pending report into a running non-user turn when runtime supports steer", async () => {
    const dir = makeTempDir();
    const k = createKernel();
    const rt = new FlexibleMockRuntime({ steer: true });
    k.services.register("runtime", rt, "test");

    let releaseParent!: () => void;
    const parentHold = new Promise<void>((r) => {
      releaseParent = r;
    });
    rt.setPromptHandler(async function* (_sid, input, signal) {
      if (input.text === "long-running") {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
          void parentHold.then(() => resolve());
        });
        yield { type: "turn.end", reason: signal.aborted ? "aborted" : "done" };
        return;
      }
      yield { type: "text.delta", text: "steered-ok" };
      yield { type: "turn.end", reason: "done" };
    });

    const sessions = new SessionService(k);
    const inbox = new SessionInboxService(k, sessions, {
      getConfig: () => ({
        mergeWindowMs: 5,
        maxItemChars: 4000,
        userPromptFirst: false,
        steerWhileRunning: true,
        pauseAfterUserAbort: true,
      }),
    });

    const parent = await sessions.createSession({ cwd: dir });
    // User turns are never steered into; a system turn is.
    const longTurn = sessions.beginPrompt(parent.id, { text: "long-running" }, { source: "system" });
    await waitForCondition(() =>
      rt.prompts.some((p) => p.text === "long-running"),
    );
    await new Promise((r) => setTimeout(r, 5));

    await inbox.enqueue({
      sessionId: parent.id,
      kind: "agent.result",
      sourceId: "agent_steer_1",
      payload: { title: "Steer report", body: "urgent finding" },
    });

    const res = await inbox.deliver(parent.id);
    expect(res.delivered).toBe(true);
    expect(res.count).toBe(1);
    expect(rt.prompts.some((p) => p.text.includes("urgent finding"))).toBe(true);

    releaseParent();
    await longTurn.catch(() => {});
    inbox.dispose();
  });

  it("#4 retries failed inbox delivery with exponential backoff and delivers after parent error turn", async () => {
    const dir = makeTempDir();
    const k = createKernel();
    const rt = new FlexibleMockRuntime();
    k.services.register("runtime", rt, "test");

    const sessions = new SessionService(k);
    const inbox = new SessionInboxService(k, sessions, {
      baseRetryDelayMs: 25,
      maxRetryDelayMs: 100,
      maxRetryAttempts: 3,
      getConfig: () => ({
        mergeWindowMs: 10,
        maxItemChars: 4000,
        userPromptFirst: false,
        steerWhileRunning: false,
        pauseAfterUserAbort: true,
      }),
    });

    const parent = await sessions.createSession({ cwd: dir });

    // Part A: Fail first beginPrompt call, succeed on exponential backoff retry
    let failOnce = true;
    const origBegin = sessions.beginPrompt.bind(sessions);
    sessions.beginPrompt = ((sid, input, opts) => {
      if (failOnce && opts?.source === "inbox") {
        failOnce = false;
        throw new Error("Simulated transient delivery error");
      }
      return origBegin(sid, input, opts);
    }) as typeof sessions.beginPrompt;

    await inbox.enqueue({
      sessionId: parent.id,
      kind: "agent.result",
      sourceId: "agent_retry",
      payload: { title: "Retry test", body: "retry payload" },
    });

    const firstAttempt = await inbox.deliver(parent.id);
    expect(firstAttempt.delivered).toBe(false);
    expect(firstAttempt.reason).toBe("error");

    // Wait for backoff retry to deliver automatically
    await waitForCondition(() =>
      rt.prompts.some((p) => p.text.includes("retry payload")),
    );
    expect(await inbox.pendingCount(parent.id)).toBe(0);

    // Part B: Parent turn ends with error -> pending inbox item still gets delivered
    let releaseErrTurn!: () => void;
    const errHold = new Promise<void>((r) => {
      releaseErrTurn = r;
    });
    rt.setPromptHandler(async function* (_sid, input) {
      if (input.text === "trigger-error") {
        await errHold;
        yield { type: "turn.end", reason: "error", error: "boom" };
        return;
      }
      yield { type: "turn.end", reason: "done" };
    });

    const errTurn = sessions.beginPrompt(parent.id, { text: "trigger-error" });
    await new Promise((r) => setTimeout(r, 15));

    await inbox.enqueue({
      sessionId: parent.id,
      kind: "agent.result",
      sourceId: "agent_after_err",
      payload: { title: "After error", body: "post-error delivery" },
    });

    releaseErrTurn();
    await errTurn.catch(() => {});

    await waitForCondition(() =>
      rt.prompts.some((p) => p.text.includes("post-error delivery")),
    );
    expect(await inbox.pendingCount(parent.id)).toBe(0);

    inbox.dispose();
  });

  it("#8 tracks turns started by inbox delivery in child subagent sessions and delivers upstream", async () => {
    const dir = makeTempDir();
    const k = createKernel();
    const rt = new FlexibleMockRuntime();
    k.services.register("runtime", rt, "test");

    const sessions = new SessionService(k);
    const inbox = new SessionInboxService(k, sessions, {
      getConfig: () => ({
        mergeWindowMs: 10,
        maxItemChars: 4000,
        userPromptFirst: false,
        steerWhileRunning: false,
        pauseAfterUserAbort: true,
      }),
    });
    k.services.register("inbox", inbox, "test");
    const roles = new RoleRegistry(k, { homeDir: dir });
    const agents = new AgentService(k, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
    });
    k.services.register("agents", agents, "test");

    rt.setPromptHandler(async function* (sid, input) {
      if (sid === "rt_2") {
        if (input.text.includes("depth-2 finished")) {
          await agents.recordYield(sid, { data: { aggregatedFromChild: "depth2-ok" } });
        } else {
          await agents.recordYield(sid, { data: { phase: 1 } });
        }
      }
      yield { type: "turn.end", reason: "done" };
    });

    const parent = await sessions.createSession({ cwd: dir });
    const spawned = await agents.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      tasks: [{ agent: "task", name: "lead-sub", task: "Wait for depth-2" }],
    });
    const childAgent = spawned.agents[0]!;
    await waitForCondition(() => agents.findAgent(childAgent.id)?.status === "idle");
    const childSessionId = agents.findAgent(childAgent.id)!.childSessionId!;

    // Clear parent inbox from initial yield
    await inbox.clear(parent.id);

    // Enqueue a depth-2 / bash notification into the child subagent's inbox
    await inbox.enqueue({
      sessionId: childSessionId,
      kind: "job.finished",
      sourceId: "job_nested_1",
      payload: { title: "Job done", body: "depth-2 finished" },
    });

    await waitForCondition(() =>
      rt.prompts.some(
        (p) => p.sessionId === parent.id && p.text.includes("depth2-ok"),
      ),
    );

    const updatedChild = agents.findAgent(childAgent.id)!;
    expect(updatedChild.yieldData).toEqual({ aggregatedFromChild: "depth2-ok" });

    agents.dispose();
    inbox.dispose();
  });

  it("#7 routes blocking subagent ask directly to user form without deadlock and honors abort signal", async () => {
    const dir = makeTempDir();
    // Create a blocking role in project .mira/agents/
    const roleDir = path.join(dir, ".mira", "agents");
    fs.mkdirSync(roleDir, { recursive: true });
    fs.writeFileSync(
      path.join(roleDir, "blocker.md"),
      `---\nname: blocker\ndescription: Blocking helper\nblocking: true\n---\nDo blocking work.\n`,
    );

    const k = createKernel();
    const rt = new FlexibleMockRuntime();
    k.services.register("runtime", rt, "test");
    const sessions = new SessionService(k);
    const inbox = new SessionInboxService(k, sessions);
    k.services.register("inbox", inbox, "test");
    const asks = new AskManager(k);
    k.services.register("asks", asks, "test");
    const roles = new RoleRegistry(k, { homeDir: dir });
    const agents = new AgentService(k, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
    });
    k.services.register("agents", agents, "test");

    const parent = await sessions.createSession({ cwd: dir });

    rt.setPromptHandler(async function* (sid) {
      if (sid === "rt_2") {
        // Blocking subagent calls ask -> should appear in AskManager for parentSessionId!
        const res = await asks.execute(
          {
            title: "Confirm target",
            fields: [{ name: "env", label: "Env", type: "text" }],
          },
          { metadata: { sessionId: sid } },
        );
        await agents.recordYield(sid, {
          data: { answer: res.content[0]?.type === "text" ? res.content[0].text : "" },
        });
      }
      yield { type: "turn.end", reason: "done" };
    });

    const spawnPromise = agents.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      tasks: [{ agent: "blocker", name: "sync-ask", task: "Ask user synchronously" }],
    });

    // Wait for pending ask to show up directly on parent session's user form
    await waitForCondition(() => asks.listPending(parent.id).length === 1);
    const pendingAsk = asks.listPending(parent.id)[0]!;
    expect(pendingAsk.title).toBe("Confirm target");
    asks.answer(parent.id, pendingAsk.askId, { answers: { env: "prod" } });

    const spawned = await spawnPromise;
    expect(spawned.agents[0]!.status).toBe("idle");
    expect(String((spawned.agents[0]!.yieldData as { answer?: string })?.answer)).toContain("prod");

    // Part B: Blocking wait respects AbortSignal
    rt.setPromptHandler(async function* (_sid, _input, signal) {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "turn.end", reason: "aborted" };
    });

    const ctrl = new AbortController();
    const abortedSpawn = agents.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      signal: ctrl.signal,
      tasks: [{ agent: "blocker", name: "hang-blocker", task: "Hang forever" }],
    });
    setTimeout(() => ctrl.abort(), 30);
    await expect(abortedSpawn).rejects.toThrow(/aborted/i);

    agents.dispose();
    inbox.dispose();
  });

  it("#9 fixes A1 activity keys ('agents' & 'bashJobs') so outcome fallback reaches 'background'", async () => {
    const dir = makeTempDir();
    const k = createKernel();
    const rt = new FlexibleMockRuntime();
    k.services.register("runtime", rt, "test");

    const sessions = new SessionService(k);
    const roles = new RoleRegistry(k, { homeDir: dir });
    const agents = new AgentService(k, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
    });
    k.services.register("agents", agents, "test");
    const bashJobs = new BashJobManager();
    k.services.register("bashJobs", bashJobs, "test");

    let releaseAgent!: () => void;
    const agentHold = new Promise<void>((r) => {
      releaseAgent = r;
    });
    rt.setPromptHandler(async function* (sid) {
      if (sid !== "rt_1") {
        await agentHold;
      }
      yield { type: "text.delta", text: "done without report_outcome" };
      yield { type: "turn.end", reason: "done" };
    });

    const parent = await sessions.createSession({ cwd: dir });
    await agents.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      tasks: [{ agent: "task", name: "bg-worker", task: "Work in background" }],
    });

    await sessions.prompt(parent.id, { text: "Check status" });
    const outcome = sessions.getSessionOutcome(parent.id);
    expect(outcome?.state).toBe("background");
    expect(outcome?.source).toBe("fallback");

    releaseAgent();
    agents.dispose();
  });

  it("preserves user abort interruptReason across Core restart and prevents auto-resume", async () => {
    const dir = makeTempDir();
    const sharedStore = createJsonPersistedStore();

    const k1 = createKernel();
    const rt1 = new FlexibleMockRuntime();
    k1.services.register("store", sharedStore, "test");
    k1.services.register("runtime", rt1, "test");

    let releaseTurn!: () => void;
    const hold = new Promise<void>((r) => {
      releaseTurn = r;
    });
    rt1.setPromptHandler(async function* () {
      yield { type: "text.delta", text: "working..." };
      await hold;
      yield { type: "turn.end", reason: "aborted" };
    });

    const sessions1 = new SessionService(k1);
    const s = await sessions1.createSession({ cwd: dir });
    const turn = sessions1.beginPrompt(s.id, { text: "long work" });
    await new Promise((r) => setTimeout(r, 15));

    // User clicks abort; Core exits BEFORE the turn finishes settling
    const interruptedBy = { kind: "external", label: "Antigravity", reason: "Wrong model" } as const;
    await sessions1.abort(s.id, { interruptedBy });
    // A second abort without a source keeps the first one
    await sessions1.abort(s.id);
    // Snapshot persisted KV before releaseTurn() settles the in-memory session
    const kvSnapshot = await sharedStore.kv.get<Record<string, unknown>>(`session:${s.id}`);
    expect(kvSnapshot?.interruptReason).toBe("user");
    releaseTurn();
    await turn.catch(() => {});

    // Boot 2: hydrate from store with the pre-settle snapshot (still status=running, interruptReason=user)
    const restartStore = createJsonPersistedStore();
    await restartStore.kv.set(`session:${s.id}`, kvSnapshot);
    const k2 = createKernel();
    const rt2 = new FlexibleMockRuntime();
    k2.services.register("store", restartStore, "test");
    k2.services.register("runtime", rt2, "test");

    const sessions2 = new SessionService(k2);
    await sessions2.hydrateFromStore();

    const hydrated = sessions2.getSession(s.id);
    expect(hydrated?.interrupted).toBe(true);
    expect(hydrated?.interruptReason).toBe("user");
    expect(hydrated?.interruptedBy).toEqual(interruptedBy);

    const resumedIds = sessions2.triggerAutoResume();
    expect(resumedIds).not.toContain(s.id);
  });

  it("calculates compaction threshold against real model contextWindow (percentage & absolute tokens)", async () => {
    const dir = makeTempDir();
    const k = createKernel();
    const rt = new FlexibleMockRuntime();
    k.services.register("runtime", rt, "test");

    const sessions = new SessionService(k);
    const roles = new RoleRegistry(k, { homeDir: dir });

    let thresholdVal = 80;
    const agents = new AgentService(k, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      resolveContextWindow: async () => 200_000,
      getTeamConfig: (): TeamParityConfig => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        agentCompactionThreshold: thresholdVal,
      }),
    });

    // Turn 1: 110k tokens against 200k window = 55% (< 80% threshold -> should NOT trigger)
    rt.setPromptHandler(async function* (sid) {
      if (sid === "rt_2") {
        yield {
          type: "usage",
          tokens: { inputTokens: 100_000, outputTokens: 10_000 },
        };
        await agents.recordYield(sid, { data: "turn1" });
      }
      yield { type: "turn.end", reason: "done" };
    });

    const parent = await sessions.createSession({
      cwd: dir,
      model: { provider: "mock", id: "test-model" },
    });
    const b1 = await agents.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      tasks: [{ agent: "task", name: "ctx-pct", task: "Check pct" }],
    });
    await waitForCondition(() => agents.findAgent(b1.agents[0]!.id)?.status === "idle");
    expect(
      rt.prompts.some(
        (p) => p.sessionId === "rt_2" && p.text.includes("Context threshold notice"),
      ),
    ).toBe(false);

    // Turn 2 (new agent): absolute token threshold 50_000 (> 100) triggered by 55_000 tokens
    thresholdVal = 50_000;
    let calls = 0;
    rt.setPromptHandler(async function* (sid) {
      if (sid === "rt_3") {
        calls++;
        if (calls === 1) {
          yield {
            type: "usage",
            tokens: { inputTokens: 50_000, outputTokens: 5_000 },
          };
        } else {
          await agents.recordYield(sid, { data: "handed-off" });
        }
      }
      yield { type: "turn.end", reason: "done" };
    });

    const b2 = await agents.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      tasks: [{ agent: "task", name: "ctx-abs", task: "Check abs tokens" }],
    });
    await waitForCondition(() => agents.findAgent(b2.agents[0]!.id)?.status === "idle");
    expect(
      rt.prompts.some(
        (p) =>
          p.sessionId === "rt_3" &&
          p.text.includes("50000 token threshold"),
      ),
    ).toBe(true);

    agents.dispose();
  });

  it("loads autoloadSkills body and deduplicates AGENTS.md; reflects per-CWD roles in task tool description", async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Project Rules\nBe concise.\n");

    const skillDir = path.join(dir, ".mira", "skills", "custom-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(skillFile, "# Custom Skill\nAlways run unit tests first.\n");

    const roleDir = path.join(dir, ".mira", "agents");
    fs.mkdirSync(roleDir, { recursive: true });
    fs.writeFileSync(
      path.join(roleDir, "project-qa.md"),
      `---\nname: project-qa\ndescription: Project QA specialist\nautoloadSkills:\n  - custom-skill\n---\nVerify all regressions.\n`,
    );

    const k = createKernel();
    const rt = new FlexibleMockRuntime();
    k.services.register("runtime", rt, "test");

    const roles = new RoleRegistry(k, { homeDir: dir });
    k.services.register("roles", roles, "test");

    k.services.register(
      "capabilities",
      {
        resolveForSession: async () => ({
          mcpServers: [],
          skills: [
            {
              name: "custom-skill",
              description: "Custom skill",
              filePath: skillFile,
              baseDir: skillDir,
            },
          ],
          contextFiles: [
            {
              path: path.join(dir, "AGENTS.md"),
              content: "# Project Rules\nBe concise.\n",
            },
          ],
          tools: [
            {
              name: "task",
              description: "Dispatch subagents.",
              inputSchema: {},
              toolClass: "spawn",
              execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
            },
          ],
        }),
      },
      "test",
    );

    const sessions = new SessionService(k);
    const agents = new AgentService(k, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
    });

    const parent = await sessions.createSession({ cwd: dir });
    const parentCreation = rt.creations.find((c) => c.sessionId === parent.id)!;
    const taskTool = parentCreation.opts.tools?.find((t) => t.name === "task");
    // task tool description includes project-level role from cwd
    expect(taskTool?.description).toContain("project-qa");
    expect(taskTool?.description).toContain("Project QA specialist");

    const spawned = await agents.spawn({
      parentSessionId: parent.id,
      cwd: dir,
      tasks: [{ agent: "project-qa", name: "qa-1", task: "Run QA" }],
    });
    await waitForCondition(() => agents.findAgent(spawned.agents[0]!.id)?.status === "idle");

    const childCreation = rt.creations.find(
      (c) => c.sessionId === agents.findAgent(spawned.agents[0]!.id)?.childSessionId,
    )!;
    // autoloadSkills body is injected into systemPrompt
    expect(childCreation.opts.systemPrompt).toContain("Always run unit tests first.");
    // AGENTS.md is embedded once in systemPrompt and contextFiles is [] to prevent double injection
    expect(childCreation.opts.systemPrompt).toContain("# Project Rules");
    expect(childCreation.opts.contextFiles).toEqual([]);

    agents.dispose();
  });

  it("isolates agent://, proc://, and history:// strictly to the caller's session tree", async () => {
    const dir = makeTempDir();
    const k = createKernel();
    const rt = new FlexibleMockRuntime();
    k.services.register("runtime", rt, "test");

    const sessions = new SessionService(k);
    const roles = new RoleRegistry(k, { homeDir: dir });
    const agents = new AgentService(k, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
    });
    k.services.register("agents", agents, "test");

    const sessA = await sessions.createSession({ cwd: dir });
    const sessB = await sessions.createSession({ cwd: dir });

    const batchA = await agents.spawn({
      parentSessionId: sessA.id,
      cwd: dir,
      tasks: [{ agent: "task", name: "alpha", task: "Work A" }],
    });
    const batchB = await agents.spawn({
      parentSessionId: sessB.id,
      cwd: dir,
      tasks: [{ agent: "task", name: "beta", task: "Work B" }],
    });
    const agentA = batchA.agents[0]!;
    const agentB = batchB.agents[0]!;

    await waitForCondition(
      () =>
        agents.findAgent(agentA.id)?.status === "idle" &&
        agents.findAgent(agentB.id)?.status === "idle",
    );

    const ctxA = { cwd: dir, metadata: { sessionId: sessA.id } };

    // Same-tree access succeeds
    const ownRead = await readInternalUrl(`agent://${agentA.id}`, ctxA, k);
    expect(ownRead?.isError).not.toBe(true);

    // Cross-session read/write/kill/history are all rejected
    const crossReadAgent = await readInternalUrl(`agent://${agentB.id}`, ctxA, k);
    expect(crossReadAgent?.isError).toBe(true);

    const crossReadByName = await readInternalUrl("agent://beta", ctxA, k);
    expect(crossReadByName?.isError).toBe(true);

    const crossWriteAgent = await writeInternalUrl(`agent://${agentB.id}`, "hijack", ctxA, k);
    expect(crossWriteAgent?.isError).toBe(true);

    const crossReadProc = await readInternalUrl(`proc://${agentB.id}`, ctxA, k);
    expect(crossReadProc?.isError).toBe(true);

    const crossKillProc = await writeInternalUrl(`proc://${agentB.id}/kill`, "", ctxA, k);
    expect(crossKillProc?.isError).toBe(true);
    expect(agents.findAgent(agentB.id)?.status).toBe("idle");

    const crossHistory = await readInternalUrl(`history://${agentB.id}`, ctxA, k);
    expect(crossHistory?.isError).toBe(true);

    agents.dispose();
  });

  it("forwards session.agents / session.agent.kill to AgentService and returns immediately on idle session.continue --wait", async () => {
    const dir = makeTempDir();
    const k = createKernel();
    const rt = new FlexibleMockRuntime();
    k.services.register("runtime", rt, "test");

    const router = new CoreRpcRouter(k);
    const created = (await router.dispatch("session.create", {
      cwd: dir,
      model: { provider: "mock", id: "test-model" },
    })) as { id: string };

    // session.continue --wait on idle non-interrupted session returns immediately without hanging or prompting
    const promptCountBefore = rt.prompts.length;
    const contIdle = (await router.dispatch("session.continue", {
      sessionId: created.id,
      wait: true,
    })) as { ok: boolean; skipped?: boolean; reason?: string };
    expect(contIdle.ok).toBe(true);
    expect(contIdle.skipped).toBe(true);
    expect(contIdle.reason).toBe("nothing_to_continue");
    expect(rt.prompts.length).toBe(promptCountBefore);

    // session.continue --wait with error terminal state returns promptly
    rt.setPromptHandler(async function* () {
      yield { type: "turn.end", reason: "error", error: "upstream 500" };
    });
    const contErr = (await router.dispatch("session.continue", {
      sessionId: created.id,
      prompt: "retry now",
      wait: true,
    })) as { ok: boolean; error?: string };
    expect(contErr.ok).toBe(true);
    expect(contErr.error).toContain("upstream 500");

    // session.agents and session.agent.kill forward to AgentService
    rt.setPromptHandler(async function* () {
      yield { type: "turn.end", reason: "done" };
    });
    const spawned = await router.agents.spawn({
      parentSessionId: created.id,
      cwd: dir,
      tasks: [{ agent: "task", name: "legacy-alias-worker", task: "Do work" }],
    });
    const listRes = (await router.dispatch("session.agents", {
      sessionId: created.id,
    })) as { agents: Array<{ id: string }> };
    expect(listRes.agents.some((a) => a.id === spawned.agents[0]!.id)).toBe(true);

    const killRes = (await router.dispatch("session.agent.kill", {
      sessionId: created.id,
      agentId: spawned.agents[0]!.id,
    })) as { ok: boolean; agent: { status: string } };
    expect(killRes.ok).toBe(true);
    expect(killRes.agent.status).toBe("killed");

    router.agents.dispose();
    router.inbox.dispose();
    router.automations.dispose();
    router.pluginWatcher.stop();
  });
});
