import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ExpectedPrefixResetReason,
  ModelInfo,
  PromptCacheInvalidationRecord,
  RuntimeCapabilities,
  RuntimeContextFile,
  RuntimeEvent,
  RuntimeMcpServerSpec,
  RuntimePromptContextUpdate,
  RuntimeSession,
  RuntimeSessionTool,
  RuntimeSkillSpec,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type { EventAppendInput, EventQuery, Store, StoredEvent } from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { isCommandAllowedForCaller } from "../src/devices/remote-scopes.ts";
import { registerSessionRpcCommands } from "../src/rpc/session-rpc.ts";
import {
  CACHE_FINGERPRINT_KV_PREFIX,
  CACHE_INVALIDATION_KV_PREFIX,
  PREFIX_SNAPSHOT_BLOB_KV_PREFIX,
} from "../src/session/prefix-snapshot.ts";
import {
  SESSION_USER_PROMPT_TOPIC,
  SessionService,
} from "../src/session-service.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-prefix-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMemoryStore(): Store & { readonly kvMap: Map<string, unknown> } {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  let seq = 0;

  return {
    kvMap,
    kv: {
      async get<T>(key: string): Promise<T | undefined> {
        const val = kvMap.get(key);
        return val === undefined ? undefined : (structuredClone(val) as T);
      },
      async set(key: string, value: unknown): Promise<void> {
        kvMap.set(key, structuredClone(value));
      },
      async delete(key: string): Promise<boolean> {
        return kvMap.delete(key);
      },
      async list(prefix?: string): Promise<readonly string[]> {
        const keys = [...kvMap.keys()];
        return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
      },
      async listEntries<T>(prefix?: string) {
        const out: Array<{ readonly key: string; readonly value: T }> = [];
        for (const [key, value] of kvMap.entries()) {
          if (!prefix || key.startsWith(prefix)) {
            out.push({ key, value: structuredClone(value) as T });
          }
        }
        return out;
      },
    },
    events: {
      async append<TPayload = unknown>(input: EventAppendInput<TPayload>) {
        const row: StoredEvent<TPayload> = {
          seq: ++seq,
          id: input.id ?? `ev-${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: structuredClone(input.payload),
        };
        events.push(row);
        return row;
      },
      async read<TPayload = unknown>(query: EventQuery = {}) {
        let filtered = events.filter((e) => {
          if (query.streamId && e.streamId !== query.streamId) return false;
          if (query.type && e.type !== query.type) return false;
          if (query.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          if (query.beforeSeq !== undefined && e.seq >= query.beforeSeq) return false;
          return true;
        });
        if (query.order === "desc") {
          filtered = [...filtered].reverse();
        }
        if (query.limit !== undefined) {
          filtered = filtered.slice(0, query.limit);
        }
        return filtered as StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId: string, fromSeq: number) {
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
    workspaces: {
      async list() {
        return [];
      },
      async upsert() {},
      async remove() {
        return false;
      },
    },
    devices: {
      async list() {
        return [];
      },
      async get() {
        return undefined;
      },
      async getByTokenHash() {
        return undefined;
      },
      async upsert() {},
      async touchLastSeen() {},
      async revoke() {
        return false;
      },
      async remove() {
        return false;
      },
    },
  } as unknown as Store & { readonly kvMap: Map<string, unknown> };
}

interface RecordedRuntimeSession {
  readonly sessionId: string;
  readonly resumed: boolean;
  readonly opts: SessionOptions;
  readonly prompts: UserInput[];
  readonly toolUpdates: Array<readonly RuntimeSessionTool[]>;
  readonly mcpUpdates: Array<readonly RuntimeMcpServerSpec[]>;
  readonly promptContextUpdates: RuntimePromptContextUpdate[];
  readonly expectedResets: ExpectedPrefixResetReason[];
  currentTools: readonly RuntimeSessionTool[];
}

class RecordingRuntime implements AgentRuntime {
  readonly id = "pi";
  readonly records: RecordedRuntimeSession[] = [];
  nextPromptBehavior?: (input: UserInput, rec: RecordedRuntimeSession) => AsyncIterable<RuntimeEvent>;
  private seq = 0;

  capabilities(): RuntimeCapabilities {
    return {
      subagents: false,
      sessionResume: true,
      thinkingStream: false,
      approvalCallback: false,
      mcp: true,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "in-place",
      steer: false,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["default", "auto", "turbo"],
      turnContext: true,
    };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    return [
      { id: "model-a", name: "Model A", provider: "acme", contextWindow: 200_000 },
      { id: "model-b", name: "Model B", provider: "acme", contextWindow: 200_000 },
    ];
  }

  supportedApis(): readonly string[] {
    return ["anthropic-messages"];
  }

  private buildSession(sessionId: string, resumed: boolean, opts: SessionOptions): RuntimeSession {
    const rec: RecordedRuntimeSession = {
      sessionId,
      resumed,
      opts,
      prompts: [],
      toolUpdates: [],
      mcpUpdates: [],
      promptContextUpdates: [],
      expectedResets: [],
      currentTools: opts.tools ?? [],
    };
    this.records.push(rec);
    const self = this;

    return {
      ref: { runtimeId: this.id, sessionId, cwd: opts.cwd },
      prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        rec.prompts.push(input);
        if (self.nextPromptBehavior) {
          const fn = self.nextPromptBehavior;
          self.nextPromptBehavior = undefined;
          return fn(input, rec);
        }
        return (async function* () {
          yield {
            type: "usage",
            tokens: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 0 },
          };
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        })();
      },
      async abort() {},
      async setModel() {},
      async updateTools(tools) {
        rec.toolUpdates.push(tools);
        rec.currentTools = tools;
      },
      async updateMcpServers(servers) {
        rec.mcpUpdates.push(servers);
      },
      async updatePromptContext(patch) {
        rec.promptContextUpdates.push(patch);
      },
      markExpectedPrefixReset(reason) {
        rec.expectedResets.push(reason);
      },
      async compact() {
        return { summary: "compacted summary", tokensBefore: 10_000, tokensAfter: 1_000 };
      },
      async respond() {},
      async dispose() {},
    };
  }

  async createSession(opts: SessionOptions): Promise<RuntimeSession> {
    return this.buildSession(`rt_${++this.seq}`, false, opts);
  }

  async resumeSession(ref: SessionRef, opts?: Partial<SessionOptions>): Promise<RuntimeSession> {
    return this.buildSession(ref.sessionId, true, {
      cwd: ref.cwd ?? opts?.cwd ?? process.cwd(),
      ...opts,
    });
  }
}

describe("Unreadable session history", () => {
  it("fails the turn without leaving the session stuck, and recovers once history is readable", async () => {
    const dir = makeTempDir();
    const store = createMemoryStore();
    const boot = async () => {
      const kernel = createKernel();
      kernel.services.register("store", store, "test");
      kernel.services.register("runtime", new RecordingRuntime(), "test");
      const sessions = new SessionService(kernel);
      await sessions.hydrateFromStore();
      return sessions;
    };
    const first = await boot();
    const { id } = await first.createSession({ cwd: dir });
    await first.prompt(id, { text: "turn 1" });

    const sessions = await boot();
    const read = store.events.read;
    store.events.read = async () => {
      throw new Error("unreadable history");
    };
    await expect(sessions.prompt(id, { text: "turn 2" })).rejects.toThrow(
      "unreadable history",
    );
    expect(sessions.getSession(id)?.status).toBe("error");
    await sessions.releaseRuntimeSession(id);

    store.events.read = read;
    await sessions.prompt(id, { text: "turn 2 again" });
    expect(sessions.getSession(id)?.status).toBe("idle");
    const prompts = await store.events.read<{ checkpoint: { turnIndex: number } }>({
      streamId: id,
      type: SESSION_USER_PROMPT_TOPIC,
    });
    expect(prompts.map((p) => p.payload.checkpoint.turnIndex)).toEqual([0, 1]);
  });
});

describe("Session prefix snapshot, change notices, tools & cache invalidations", () => {
  it("pins contextFiles & skills across idle eviction and Core restart, appends one-time English update notice (hidden from UI), and retries notice on send failure", async () => {
    const dir = makeTempDir();
    const agentsPath = path.join(dir, "AGENTS.md");
    const skillPath = path.join(dir, "skills", "lint", "SKILL.md");

    let currentContextFiles: RuntimeContextFile[] = [
      { path: agentsPath, content: "# Rules v1\nAlways run unit tests." },
    ];
    let currentSkills: RuntimeSkillSpec[] = [
      {
        name: "lint-code",
        description: "Lint v1 description",
        filePath: skillPath,
        baseDir: path.dirname(skillPath),
      },
    ];

    const sharedStore = createMemoryStore();
    const makeCaps = () => ({
      resolveForSession: async () => ({
        mcpServers: [] as readonly RuntimeMcpServerSpec[],
        skills: currentSkills,
        contextFiles: currentContextFiles,
        tools: [] as readonly RuntimeSessionTool[],
      }),
    });

    // Boot 1
    const k1 = createKernel();
    const rt1 = new RecordingRuntime();
    k1.services.register("store", sharedStore, "test");
    k1.services.register("runtime", rt1, "test");
    k1.services.register("capabilities", makeCaps(), "test");
    const s1 = new SessionService(k1);

    const created = await s1.createSession({ cwd: dir });
    const createRec = rt1.records[0]!;
    expect(createRec.opts.contextFiles).toEqual(currentContextFiles);
    expect(createRec.opts.skills).toEqual(currentSkills);

    // Send turn 1 so session has activity and persists
    await s1.prompt(created.id, { text: "turn 1" });
    expect(createRec.prompts[0]!.text).toBe("turn 1");

    // Verify summary stores only content-addressed blob key (not raw content)
    const summaryRaw = await sharedStore.kv.get<Record<string, unknown>>(
      `session:${created.id}`,
    );
    expect(typeof summaryRaw?.prefixSnapshotBlobKey).toBe("string");
    expect(String(summaryRaw?.prefixSnapshotBlobKey)).toMatch(
      new RegExp(`^${PREFIX_SNAPSHOT_BLOB_KV_PREFIX}[0-9a-f]{64}$`),
    );
    expect(JSON.stringify(summaryRaw)).not.toContain("# Rules v1");

    // Mutate AGENTS.md & skill description while session is idle, then evict runtime
    currentContextFiles = [
      { path: agentsPath, content: "# Rules v2\nNever skip typecheck." },
    ];
    currentSkills = [
      {
        name: "lint-code",
        description: "Lint v2 description (updated)",
        filePath: skillPath,
        baseDir: path.dirname(skillPath),
      },
    ];
    await s1.releaseRuntimeSession(created.id);

    // Simulate a send failure first: notice MUST be attached, and failure MUST NOT mark it delivered
    rt1.nextPromptBehavior = () =>
      (async function* () {
        yield { type: "turn.end", reason: "error", error: "transient network failure" };
      })();
    await s1.prompt(created.id, { text: "turn 2 fail" });

    const resumedAfterIdle = rt1.records[1]!;
    expect(resumedAfterIdle.resumed).toBe(true);
    // Prefix inputs passed to runtime MUST remain byte-for-byte identical to creation
    expect(resumedAfterIdle.opts.contextFiles).toEqual([
      { path: agentsPath, content: "# Rules v1\nAlways run unit tests." },
    ]);
    expect(resumedAfterIdle.opts.skills).toEqual([
      {
        name: "lint-code",
        description: "Lint v1 description",
        filePath: skillPath,
        baseDir: path.dirname(skillPath),
      },
    ]);
    expect(resumedAfterIdle.opts.systemPrompt).toBe(createRec.opts.systemPrompt);
    // Failed prompt carried the update block
    expect(resumedAfterIdle.prompts[0]!.text).toContain("<mira_context_update>");
    expect(resumedAfterIdle.prompts[0]!.text).toContain("Never skip typecheck.");
    expect(resumedAfterIdle.prompts[0]!.text).toContain("Lint v2 description (updated)");

    // Retry succeeds -> MUST still carry the update block because previous turn failed
    await s1.prompt(created.id, { text: "turn 2 retry" });
    expect(resumedAfterIdle.prompts[1]!.text).toContain("<mira_context_update>");
    expect(resumedAfterIdle.prompts[1]!.text).toContain("Never skip typecheck.");

    // UI event log MUST NOT contain `<mira_context_update>`
    const userEvents = await sharedStore.events.read({
      streamId: created.id,
      type: SESSION_USER_PROMPT_TOPIC,
    });
    for (const ev of userEvents) {
      const payload = ev.payload as { text?: string };
      expect(payload.text).not.toContain("<mira_context_update>");
    }

    // Turn 3 without further changes MUST NOT repeat the notice
    await s1.prompt(created.id, { text: "turn 3" });
    expect(resumedAfterIdle.prompts[2]!.text).toBe("turn 3");

    // --- Boot 2: Core restart ---
    const k2 = createKernel();
    const rt2 = new RecordingRuntime();
    k2.services.register("store", sharedStore, "test");
    k2.services.register("runtime", rt2, "test");
    k2.services.register("capabilities", makeCaps(), "test");
    const s2 = new SessionService(k2);
    await s2.hydrateFromStore();

    // After Core restart with no new file edits: prefix still pinned to v1, NO duplicate notice
    await s2.prompt(created.id, { text: "turn 4 after restart" });
    const resumedAfterRestart = rt2.records[0]!;
    expect(resumedAfterRestart.resumed).toBe(true);
    expect(resumedAfterRestart.opts.contextFiles).toEqual([
      { path: agentsPath, content: "# Rules v1\nAlways run unit tests." },
    ]);
    expect(resumedAfterRestart.opts.skills).toEqual([
      {
        name: "lint-code",
        description: "Lint v1 description",
        filePath: skillPath,
        baseDir: path.dirname(skillPath),
      },
    ]);
    expect(resumedAfterRestart.prompts[0]!.text).toBe("turn 4 after restart");

    // Large file update (> 4000 chars) falls back to path + re-read hint instead of inlining body
    const hugeBody = `HUGE_RULE_HEADER\n${"X".repeat(5_000)}`;
    currentContextFiles = [{ path: agentsPath, content: hugeBody }];
    await s2.prompt(created.id, { text: "turn 5 huge" });
    expect(resumedAfterRestart.prompts[1]!.text).toContain("<mira_context_update>");
    expect(resumedAfterRestart.prompts[1]!.text).toContain(`Re-read ${agentsPath}`);
    expect(resumedAfterRestart.prompts[1]!.text).not.toContain("X".repeat(500));
  });

  it("refreshes snapshot on compaction (manual & auto), handoff, user model switch, and cwd move; preserves snapshot on automatic fallback", async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const agentsA = path.join(dirA, "AGENTS.md");
    const agentsB = path.join(dirB, "AGENTS.md");

    let rulesVersion = "v1";
    let skillDesc = "Skill v1";
    const sharedStore = createMemoryStore();
    const makeCaps = () => ({
      resolveForSession: async (cwd: string) => ({
        mcpServers: [] as readonly RuntimeMcpServerSpec[],
        skills: [
          {
            name: "helper",
            description: skillDesc,
            filePath: path.join(cwd, "SKILL.md"),
            baseDir: cwd,
          },
        ],
        contextFiles: [
          {
            path: cwd === dirB ? agentsB : agentsA,
            content: `Rules for ${cwd}: ${rulesVersion}`,
          },
        ],
        tools: [] as readonly RuntimeSessionTool[],
      }),
    });

    const k = createKernel();
    const rt = new RecordingRuntime();
    k.services.register("store", sharedStore, "test");
    k.services.register("runtime", rt, "test");
    k.services.register("capabilities", makeCaps(), "test");
    const svc = new SessionService(k);

    const created = await svc.createSession({
      cwd: dirA,
      model: { provider: "acme", id: "model-a" },
    });
    const r0 = rt.records[0]!;
    await svc.prompt(created.id, { text: "hi" });

    // 1. Update files, then run manual compaction -> live runtime receives updatePromptContext with v2
    rulesVersion = "v2-after-compact";
    skillDesc = "Skill v2-after-compact";
    await svc.compactSession(created.id);
    expect(r0.promptContextUpdates.at(-1)?.contextFiles?.[0]?.content).toContain("v2-after-compact");
    expect(r0.promptContextUpdates.at(-1)?.skills?.[0]?.description).toBe("Skill v2-after-compact");
    expect(r0.expectedResets).toContain("compaction");
    // Next prompt has NO redundant update notice
    await svc.prompt(created.id, { text: "after compact" });
    expect(r0.prompts.at(-1)!.text).toBe("after compact");

    // 1b. Automatic in-turn compaction (`compaction.end` event) also refreshes snapshot live
    rulesVersion = "v2b-after-auto-compact";
    rt.nextPromptBehavior = () =>
      (async function* () {
        yield { type: "compaction.start", automatic: true };
        yield { type: "compaction.end", automatic: true, tokensBefore: 90_000, tokensAfter: 8_000 };
        yield { type: "text.delta", text: "auto-compacted" };
        yield { type: "turn.end", reason: "done" };
      })();
    await svc.prompt(created.id, { text: "trigger auto compact" });
    expect(r0.promptContextUpdates.at(-1)?.contextFiles?.[0]?.content).toContain(
      "v2b-after-auto-compact",
    );
    await svc.prompt(created.id, { text: "after auto compact" });
    expect(r0.prompts.at(-1)!.text).toBe("after auto compact");

    // 2. Automatic fallback (`internalFallback: true`) MUST NOT refresh snapshot
    rulesVersion = "v3-during-fallback";
    await svc.setModel(created.id, { provider: "acme", id: "model-b" }, undefined, {
      internalFallback: true,
    });
    expect(r0.promptContextUpdates.at(-1)?.contextFiles?.[0]?.content).toContain(
      "v2b-after-auto-compact",
    );

    // 3. Explicit user model switch refreshes snapshot immediately
    rulesVersion = "v4-after-user-model-switch";
    skillDesc = "Skill v4";
    await svc.setModel(created.id, { provider: "acme", id: "model-a" });
    expect(r0.promptContextUpdates.at(-1)?.contextFiles?.[0]?.content).toContain(
      "v4-after-user-model-switch",
    );
    expect(r0.expectedResets).toContain("model-switch");
    await svc.prompt(created.id, { text: "after model switch" });
    expect(r0.prompts.at(-1)!.text).toBe("after model switch");

    // 4. Handoff refreshes snapshot on next fresh runtime session
    rulesVersion = "v5-after-handoff";
    await svc.compactSessionByOrder(created.id, undefined, {
      methods: ["handoff"],
      automatic: false,
    });
    await svc.prompt(created.id, { text: "after handoff" });
    const afterHandoffRec = rt.records.at(-1)!;
    expect(afterHandoffRec.resumed).toBe(false);
    expect(afterHandoffRec.opts.contextFiles?.[0]?.content).toContain("v5-after-handoff");
    expect(afterHandoffRec.prompts[0]!.text).toBe("after handoff");

    // 5. Move session directory -> refreshes snapshot to dirB context
    rulesVersion = "v6-after-move";
    await svc.moveSession(created.id, dirB, { autoContinue: false });
    await svc.prompt(created.id, { text: "after move" });
    const afterMoveRec = rt.records.at(-1)!;
    expect(afterMoveRec.opts.contextFiles?.[0]?.path).toBe(agentsB);
    expect(afterMoveRec.opts.contextFiles?.[0]?.content).toContain("v6-after-move");
    expect(afterMoveRec.prompts[0]!.text).not.toContain("<mira_context_update>");
  });

  it("preserves tool order, pins description-only changes while notifying model, applies removals/schema changes immediately, and always invokes latest execute handler", async () => {
    const dir = makeTempDir();
    const sharedStore = createMemoryStore();

    let executeTag = "v1";
    let taskDescription = "Dispatch agents.\n\nAvailable roles:\n- coder: writes code";
    let alphaSchema: Record<string, unknown> = {
      type: "object",
      properties: { path: { type: "string" } },
    };
    let includeBeta = true;
    let includeGamma = false;
    let reverseOrder = false;
    let mcpServers: RuntimeMcpServerSpec[] = [
      { name: "mcp-first", command: "echo" },
      { name: "mcp-second", command: "echo" },
    ];

    const buildTools = (): RuntimeSessionTool[] => {
      const currentTag = executeTag;
      const list: RuntimeSessionTool[] = [
        {
          name: "alpha",
          description: "Alpha tool",
          inputSchema: alphaSchema,
          execute: async () => ({ content: [{ type: "text" as const, text: `alpha:${currentTag}` }] }),
        },
        ...(includeBeta
          ? [
              {
                name: "beta",
                description: "Beta tool",
                inputSchema: { type: "object" },
                execute: async () => ({ content: [{ type: "text" as const, text: `beta:${currentTag}` }] }),
              },
            ]
          : []),
        {
          name: "task",
          description: taskDescription,
          inputSchema: { type: "object", properties: { tasks: { type: "array" } } },
          execute: async () => ({ content: [{ type: "text" as const, text: `task:${currentTag}` }] }),
        },
        ...(includeGamma
          ? [
              {
                name: "gamma",
                description: "Gamma tool",
                inputSchema: { type: "object" },
                execute: async () => ({ content: [{ type: "text" as const, text: `gamma:${currentTag}` }] }),
              },
            ]
          : []),
      ];
      return reverseOrder ? [...list].reverse() : list;
    };

    const k = createKernel();
    const rt = new RecordingRuntime();
    k.services.register("store", sharedStore, "test");
    k.services.register("runtime", rt, "test");
    k.services.register(
      "capabilities",
      {
        resolveForSession: async () => ({
          mcpServers,
          skills: [],
          contextFiles: [],
          tools: buildTools(),
        }),
      },
      "test",
    );
    const svc = new SessionService(k);
    const created = await svc.createSession({ cwd: dir });
    await svc.prompt(created.id, { text: "init" });

    // Description-only change on `task` (Available roles changed) + reversed order + new execute impl
    executeTag = "v2";
    taskDescription =
      "Dispatch agents.\n\nAvailable roles:\n- coder: writes code\n- reviewer: audits PRs";
    reverseOrder = true;
    mcpServers = [
      { name: "mcp-second", command: "echo" },
      { name: "mcp-first", command: "echo" },
      { name: "mcp-third", command: "echo" },
    ];
    await svc.releaseRuntimeSession(created.id);
    await svc.prompt(created.id, { text: "after role update" });

    const resumed1 = rt.records[1]!;
    // Order preserved from snapshot, NOT reversed
    expect(resumed1.opts.tools?.map((t) => t.name)).toEqual(["alpha", "beta", "task"]);
    // MCP server order preserves existing order and appends new server at end
    expect(resumed1.opts.mcpServers?.map((s) => s.name)).toEqual([
      "mcp-first",
      "mcp-second",
      "mcp-third",
    ]);
    // Description-only change keeps snapshotted description in tool definition
    const taskTool1 = resumed1.opts.tools?.find((t) => t.name === "task")!;
    expect(taskTool1.description).not.toContain("reviewer: audits PRs");
    // Execute handler is ALWAYS the latest v2
    const execRes = await taskTool1.execute({ id: "1", arguments: {} });
    expect(execRes.content[0]).toEqual({ type: "text", text: "task:v2" });
    // Model receives the updated roles list via `<mira_context_update>` at prompt tail
    expect(resumed1.prompts[0]!.text).toContain("<mira_context_update>");
    expect(resumed1.prompts[0]!.text).toContain("reviewer: audits PRs");

    // Real structural changes: remove `beta` (permission tightening), change `alpha` schema, add `gamma`
    includeBeta = false;
    includeGamma = true;
    alphaSchema = {
      type: "object",
      properties: { path: { type: "string" }, recursive: { type: "boolean" } },
    };
    await svc.releaseRuntimeSession(created.id);
    await svc.prompt(created.id, { text: "after structural tool change" });

    const resumed2 = rt.records[2]!;
    // `beta` removed immediately, `alpha` & `task` preserve order, `gamma` appended at end
    expect(resumed2.opts.tools?.map((t) => t.name)).toEqual(["alpha", "task", "gamma"]);
    // `alpha` schema change applied immediately
    const alpha2 = resumed2.opts.tools?.find((t) => t.name === "alpha")!;
    expect(alpha2.inputSchema).toEqual(alphaSchema);
  });

  it("restores subsession with exact contextFiles/skills passed at creation and handles missing blob gracefully", async () => {
    const dir = makeTempDir();
    const sharedStore = createMemoryStore();
    const k = createKernel();
    const rt = new RecordingRuntime();
    k.services.register("store", sharedStore, "test");
    k.services.register("runtime", rt, "test");
    k.services.register(
      "capabilities",
      {
        resolveForSession: async () => ({
          mcpServers: [],
          skills: [
            {
              name: "global-skill",
              description: "global",
              filePath: path.join(dir, "SKILL.md"),
              baseDir: dir,
            },
          ],
          contextFiles: [{ path: path.join(dir, "AGENTS.md"), content: "Global v2" }],
          tools: [],
        }),
      },
      "test",
    );
    const svc = new SessionService(k);
    const parent = await svc.createSession({ cwd: dir });
    await svc.prompt(parent.id, { text: "parent turn 1" });

    // Subsession created with custom explicit skills & contextFiles
    const customFiles: RuntimeContextFile[] = [
      { path: path.join(dir, "SUB.md"), content: "Subagent specific rule" },
    ];
    const customSkills: RuntimeSkillSpec[] = [
      {
        name: "sub-skill",
        description: "Sub skill desc",
        filePath: path.join(dir, "SUB_SKILL.md"),
        baseDir: dir,
      },
    ];
    const child = await svc.createSession({
      cwd: dir,
      metadata: { parentSessionId: parent.id, isSubagent: true },
      contextFiles: customFiles,
      skills: customSkills,
    });
    await svc.prompt(child.id, { text: "child turn 1" });
    await svc.releaseRuntimeSession(child.id);
    await svc.prompt(child.id, { text: "child turn 2" });

    const childResume = rt.records.find((r) => r.sessionId === child.id && r.resumed)!;
    expect(childResume.opts.contextFiles).toEqual(customFiles);
    expect(childResume.opts.skills).toEqual(customSkills);

    // Corrupt/delete the snapshot blob in KV and restart Core -> must recover gracefully without throwing
    for (const key of [...sharedStore.kvMap.keys()]) {
      if (key.startsWith(PREFIX_SNAPSHOT_BLOB_KV_PREFIX)) {
        sharedStore.kvMap.delete(key);
      }
    }
    const k2 = createKernel();
    const rt2 = new RecordingRuntime();
    k2.services.register("store", sharedStore, "test");
    k2.services.register("runtime", rt2, "test");
    k2.services.register(
      "capabilities",
      {
        resolveForSession: async () => ({
          mcpServers: [],
          skills: [],
          contextFiles: [{ path: path.join(dir, "AGENTS.md"), content: "Recovered fresh" }],
          tools: [],
        }),
      },
      "test",
    );
    const svc2 = new SessionService(k2);
    await svc2.hydrateFromStore();

    // Parent resumes even though its snapshot blob disappeared, rebuilding from fresh context
    await svc2.prompt(parent.id, { text: "recover after missing blob" });
    const parentResume = rt2.records.find((r) => r.sessionId === parent.id)!;
    expect(parentResume.opts.contextFiles).toEqual([
      { path: path.join(dir, "AGENTS.md"), content: "Recovered fresh" },
    ]);
  });

  it("exposes session.cacheInvalidations command (sanitized, remote-operate allowed) and cleans up orphan blobs & cache records on dispose", async () => {
    const dir = makeTempDir();
    const sharedStore = createMemoryStore();
    const k = createKernel();
    const rt = new RecordingRuntime();
    k.services.register("store", sharedStore, "test");
    k.services.register("runtime", rt, "test");
    k.services.register(
      "capabilities",
      {
        resolveForSession: async () => ({
          mcpServers: [],
          skills: [],
          contextFiles: [{ path: path.join(dir, "AGENTS.md"), content: "Shared rule" }],
          tools: [],
        }),
      },
      "test",
    );
    const svc = new SessionService(k);
    const sA = await svc.createSession({ cwd: dir });
    const sB = await svc.createSession({ cwd: dir });

    // Both share one content-addressed snapshot blob
    const blobKeysBefore = [...sharedStore.kvMap.keys()].filter((k) =>
      k.startsWith(PREFIX_SNAPSHOT_BLOB_KV_PREFIX),
    );
    expect(blobKeysBefore.length).toBe(1);

    // Record a cache invalidation (attempting to smuggle a raw secret in detail -> sanitizer strips it)
    const dirtyRecord = {
      timestamp: Date.now(),
      reason: "privacy_policy",
      provider: "acme",
      model: "claude-opus",
      systemHash: "0123456789abcdef",
      systemLength: 2048,
      previousSystemHash: "fedcba9876543210",
      previousSystemLength: 1900,
      inputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 2048,
      previousCacheTokens: 1900,
      detail: "raw secret sk-live-SUPERSECRET leaked here",
    } as PromptCacheInvalidationRecord;
    svc.recordCacheInvalidation(sA.id, dirtyRecord);

    // Register RPC commands and query via command registry
    const commands = new CoreCommandRegistry(k);
    registerSessionRpcCommands({
      commands,
      sessions: svc,
    } as unknown as Parameters<typeof registerSessionRpcCommands>[0]);

    const cmd = commands.get("session.cacheInvalidations");
    expect(cmd).toBeDefined();
    expect(cmd?.aliases).toContain("cache-invalidations");
    expect(
      isCommandAllowedForCaller(
        "session.cacheInvalidations",
        { kind: "remote", deviceId: "dev-1" },
        "operate",
      ),
    ).toBe(true);

    const res = (await cmd!.handler({ sessionId: sA.id })) as {
      readonly sessionId: string;
      readonly total: number;
      readonly records: readonly PromptCacheInvalidationRecord[];
      readonly byReason: Record<string, number>;
    };
    expect(res.total).toBe(1);
    expect(res.byReason.privacy_policy).toBe(1);
    expect(res.records[0]!.detail).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain("sk-live-SUPERSECRET");

    // Disposing sA keeps the shared blob alive for sB, while removing sA's cache_inv/cache_fp
    await svc.disposeSession(sA.id);
    expect(sharedStore.kvMap.has(`${CACHE_INVALIDATION_KV_PREFIX}${sA.id}`)).toBe(false);
    expect(sharedStore.kvMap.has(`${CACHE_FINGERPRINT_KV_PREFIX}${sA.id}`)).toBe(false);
    expect(sharedStore.kvMap.has(blobKeysBefore[0]!)).toBe(true);

    // Disposing sB removes the now-orphaned snapshot blob
    await svc.disposeSession(sB.id);
    expect(sharedStore.kvMap.has(blobKeysBefore[0]!)).toBe(false);
  });

  it("recovers gracefully when snapshot blob is corrupt (invalid JSON string or malformed schema object)", async () => {
    const dir = makeTempDir();
    const sharedStore = createMemoryStore();
    const agentsPath = path.join(dir, "AGENTS.md");

    let currentContent = "Original v1 rules";
    const makeCaps = () => ({
      resolveForSession: async () => ({
        mcpServers: [] as readonly RuntimeMcpServerSpec[],
        skills: [] as readonly RuntimeSkillSpec[],
        contextFiles: [{ path: agentsPath, content: currentContent }],
        tools: [] as readonly RuntimeSessionTool[],
      }),
    });

    const k1 = createKernel();
    const rt1 = new RecordingRuntime();
    k1.services.register("store", sharedStore, "test");
    k1.services.register("runtime", rt1, "test");
    k1.services.register("capabilities", makeCaps(), "test");
    const s1 = new SessionService(k1);

    const sessInvalidJson = await s1.createSession({ cwd: dir });
    await s1.prompt(sessInvalidJson.id, { text: "turn 1" });
    const summary1 = (await sharedStore.kv.get<Record<string, unknown>>(
      `session:${sessInvalidJson.id}`,
    ))!;
    const key1 = String(summary1.prefixSnapshotBlobKey);

    currentContent = "Second v1b rules";
    const sessBadSchema = await s1.createSession({ cwd: dir });
    await s1.prompt(sessBadSchema.id, { text: "turn 1b" });
    const summary2 = (await sharedStore.kv.get<Record<string, unknown>>(
      `session:${sessBadSchema.id}`,
    ))!;
    const key2 = String(summary2.prefixSnapshotBlobKey);
    expect(key1).not.toBe(key2);

    // Corrupt blob 1 with raw invalid JSON string; corrupt blob 2 with malformed schema object
    sharedStore.kvMap.set(key1, "{not-valid-json!!!");
    sharedStore.kvMap.set(key2, {
      version: 1,
      contextFiles: [{ path: 12345, content: null }],
      skills: "not-an-array",
    });

    currentContent = "Recovered latest rules v2";
    const k2 = createKernel();
    const rt2 = new RecordingRuntime();
    k2.services.register("store", sharedStore, "test");
    k2.services.register("runtime", rt2, "test");
    k2.services.register("capabilities", makeCaps(), "test");
    const s2 = new SessionService(k2);
    await s2.hydrateFromStore();

    // Both sessions recover without throwing and fall back to latest workspace content
    await s2.prompt(sessInvalidJson.id, { text: "resume invalid json" });
    await s2.prompt(sessBadSchema.id, { text: "resume malformed schema" });

    const rec1 = rt2.records.find((r) => r.sessionId === sessInvalidJson.id)!;
    const rec2 = rt2.records.find((r) => r.sessionId === sessBadSchema.id)!;
    expect(rec1.opts.contextFiles).toEqual([
      { path: agentsPath, content: "Recovered latest rules v2" },
    ]);
    expect(rec2.opts.contextFiles).toEqual([
      { path: agentsPath, content: "Recovered latest rules v2" },
    ]);
  });

  it("prunes retired snapshot blobs after new summary persists while protecting archived, unhydrated, and shared sessions", async () => {
    const dir = makeTempDir();
    const sharedStore = createMemoryStore();
    const agentsPath = path.join(dir, "AGENTS.md");
    let content = "Snapshot v1";

    const makeCaps = () => ({
      resolveForSession: async () => ({
        mcpServers: [] as readonly RuntimeMcpServerSpec[],
        skills: [] as readonly RuntimeSkillSpec[],
        contextFiles: [{ path: agentsPath, content }],
        tools: [] as readonly RuntimeSessionTool[],
      }),
    });

    const k = createKernel();
    const rt = new RecordingRuntime();
    k.services.register("store", sharedStore, "test");
    k.services.register("runtime", rt, "test");
    k.services.register("capabilities", makeCaps(), "test");
    const svc = new SessionService(k);

    // 1) Solo session replaces snapshot on compaction -> old blob is pruned after new summary persists
    const solo = await svc.createSession({ cwd: dir });
    await svc.prompt(solo.id, { text: "init solo" });
    const soloBlobV1 = String(
      (await sharedStore.kv.get<Record<string, unknown>>(`session:${solo.id}`))!
        .prefixSnapshotBlobKey,
    );
    expect(sharedStore.kvMap.has(soloBlobV1)).toBe(true);

    content = "Snapshot v2";
    await svc.compactSession(solo.id);
    const soloBlobV2 = String(
      (await sharedStore.kv.get<Record<string, unknown>>(`session:${solo.id}`))!
        .prefixSnapshotBlobKey,
    );
    expect(soloBlobV2).not.toBe(soloBlobV1);
    expect(sharedStore.kvMap.has(soloBlobV2)).toBe(true);
    expect(sharedStore.kvMap.has(soloBlobV1)).toBe(false);

    // 2) Archived session holds v2 -> another session replacing v2 MUST NOT delete v2
    const archivedOwner = await svc.createSession({ cwd: dir });
    await svc.prompt(archivedOwner.id, { text: "init archived" });
    await svc.archiveSession(archivedOwner.id, { force: true });

    content = "Snapshot v3";
    await svc.compactSession(solo.id);
    expect(sharedStore.kvMap.has(soloBlobV2)).toBe(true);
    const soloBlobV3 = String(
      (await sharedStore.kv.get<Record<string, unknown>>(`session:${solo.id}`))!
        .prefixSnapshotBlobKey,
    );
    expect(sharedStore.kvMap.has(soloBlobV3)).toBe(true);

    // 3) Unhydrated persisted session in KV holds v3 -> solo replacing v3 MUST NOT delete v3
    sharedStore.kvMap.set("session:unhydrated_other", {
      id: "unhydrated_other",
      runtimeId: "pi",
      cwd: dir,
      status: "idle",
      modelSource: "auto",
      thinkingSource: "settings",
      permissionMode: "default",
      permissionSource: "settings",
      createdAt: Date.now(),
      activity: { state: "idle", since: Date.now(), lastEventAt: Date.now() },
      hasActivity: true,
      pinned: false,
      archived: false,
      prefixSnapshotBlobKey: soloBlobV3,
    });

    content = "Snapshot v4";
    await svc.compactSession(solo.id);
    expect(sharedStore.kvMap.has(soloBlobV3)).toBe(true);

    // 4) Shared active session holds v4 -> solo replacing v4 MUST NOT delete v4
    const peer = await svc.createSession({ cwd: dir });
    await svc.prompt(peer.id, { text: "init peer" });
    const soloBlobV4 = String(
      (await sharedStore.kv.get<Record<string, unknown>>(`session:${solo.id}`))!
        .prefixSnapshotBlobKey,
    );
    content = "Snapshot v5";
    await svc.compactSession(solo.id);
    expect(sharedStore.kvMap.has(soloBlobV4)).toBe(true);
  });
});
