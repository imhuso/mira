import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import type {
  CommandUsageRecord,
  EventAppendInput,
  EventQuery,
  PromptHistoryRecord,
  SessionSearchDocument,
  Store,
  StoredEvent,
} from "@mira/store-api";
import type { PromptHistoryEntry, UserPromptDisplay } from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  AppPluginHost,
  ChannelService,
  CoreRpcRouter,
  type SecretService,
  type SessionSummary,
} from "../src/index.ts";
import { LayeredConfigService } from "../src/config/layered-config-service.ts";
import {
  buildExtractiveRecap,
  buildSearchableContent,
  extractSessionTurns,
} from "../src/session-recap-helpers.ts";
import type {
  QueuedPromptItem,
  SessionUserPromptPayload,
} from "../src/session-service.ts";

interface RecordedPromptCall {
  readonly cwd: string;
  readonly text: string;
}

function createRecordingRuntime(options?: {
  readonly replyFn?: (input: UserInput, cwd: string) => string;
  readonly beforeYield?: (input: UserInput, callIndex: number) => Promise<void>;
}): {
  readonly runtime: AgentRuntime;
  readonly calls: RecordedPromptCall[];
} {
  const calls: RecordedPromptCall[] = [];
  let seq = 0;

  const makeSession = (id: string, cwd: string): RuntimeSession => ({
    ref: { runtimeId: "fake-prompt-display", sessionId: id, cwd },
    async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
      const callIndex = calls.length;
      calls.push({ cwd, text: input.text });
      if (options?.beforeYield) {
        await options.beforeYield(input, callIndex);
      }
      const reply = options?.replyFn
        ? options.replyFn(input, cwd)
        : `ok:${path.basename(cwd)}`;
      yield { type: "text.delta", text: reply };
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });

  const runtime: AgentRuntime = {
    id: "fake-prompt-display",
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
    async listModels() {
      return [{ id: "test-model", provider: "test", name: "Test Model" }];
    },
    async createSession(opts: SessionOptions) {
      return makeSession(`rt-${++seq}`, opts.cwd);
    },
    async resumeSession(ref) {
      return makeSession(ref.sessionId, ref.cwd ?? "");
    },
  };

  return { runtime, calls };
}

function createInMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  const searchDocs = new Map<string, SessionSearchDocument>();
  const promptHistoryRows: PromptHistoryRecord[] = [];
  const cmdUsage = new Map<string, CommandUsageRecord>();
  let seq = 0;

  return {
    kv: {
      async get<T>(k: string) {
        return kvMap.get(k) as T | undefined;
      },
      async set<T>(k: string, v: T) {
        kvMap.set(k, v);
      },
      async delete(k: string) {
        return kvMap.delete(k);
      },
      async list(prefix?: string) {
        const keys = [...kvMap.keys()].sort();
        return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
      },
    },
    events: {
      async append<TPayload = unknown>(ev: EventAppendInput<TPayload>) {
        const row: StoredEvent<TPayload> = {
          seq: ++seq,
          id: ev.id ?? `ev-${seq}`,
          type: ev.type,
          timestamp: ev.timestamp ?? Date.now(),
          ...(ev.streamId !== undefined ? { streamId: ev.streamId } : {}),
          payload: ev.payload,
        };
        events.push(row);
        return row;
      },
      async read<TPayload = unknown>(q?: EventQuery) {
        let out = events.filter((e) => {
          if (q?.streamId !== undefined && e.streamId !== q.streamId) return false;
          if (q?.type !== undefined && e.type !== q.type) return false;
          if (q?.afterSeq !== undefined && e.seq <= q.afterSeq) return false;
          return true;
        });
        if (q?.limit && q.limit > 0) out = out.slice(0, q.limit);
        return out as readonly StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId: string, fromSeq: number) {
        const before = events.length;
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.streamId === streamId && events[i]!.seq >= fromSeq) {
            events.splice(i, 1);
          }
        }
        return before - events.length;
      },
    },
    sessionSearch: {
      async upsert(doc) {
        searchDocs.set(doc.sessionId, doc);
      },
      async remove(sessionId) {
        return searchDocs.delete(sessionId);
      },
      async search(query, options) {
        const q = query.trim().toLowerCase();
        const limit = options?.limit ?? 50;
        const hits: Array<{ sessionId: string; rank: number; snippet?: string }> = [];
        let rank = 1;
        for (const doc of searchDocs.values()) {
          const hay = `${doc.title}\n${doc.recap}\n${doc.content}\n${doc.cwd}`.toLowerCase();
          if (hay.includes(q)) {
            hits.push({
              sessionId: doc.sessionId,
              rank: rank++,
              snippet: doc.recap || doc.content.slice(0, 120) || doc.title,
            });
            if (hits.length >= limit) break;
          }
        }
        return hits;
      },
    },
    promptHistory: {
      async record(input, options) {
        const trimmed = input.text.trim();
        const norm = trimmed.replace(/\s+/g, " ");
        const cwdKey = input.cwd?.trim() ?? "";
        const now = input.updatedAt ?? Date.now();
        const idx = promptHistoryRows.findIndex(
          (r) => r.text.replace(/\s+/g, " ") === norm && (r.cwd ?? "") === cwdKey,
        );
        if (idx >= 0) {
          const prev = promptHistoryRows[idx]!;
          const next: PromptHistoryRecord = {
            ...prev,
            text: trimmed,
            count: prev.count + (input.count ?? 1),
            updatedAt: Math.max(prev.updatedAt, now),
          };
          promptHistoryRows[idx] = next;
          return next;
        }
        const row: PromptHistoryRecord = {
          id: `ph-${promptHistoryRows.length + 1}`,
          text: trimmed,
          ...(cwdKey ? { cwd: cwdKey } : {}),
          count: input.count ?? 1,
          createdAt: input.createdAt ?? now,
          updatedAt: now,
        };
        promptHistoryRows.push(row);
        if (options?.maxEntries && promptHistoryRows.length > options.maxEntries) {
          promptHistoryRows.sort((a, b) => b.updatedAt - a.updatedAt);
          promptHistoryRows.length = options.maxEntries;
        }
        return row;
      },
      async search(options) {
        const q = options?.query?.trim().toLowerCase();
        const cwd = options?.cwd?.trim();
        const limit = options?.limit ?? 50;
        const offset = options?.offset ?? 0;
        const filtered = promptHistoryRows.filter((r) =>
          q ? r.text.toLowerCase().includes(q) : true,
        );
        filtered.sort((a, b) => {
          if (cwd) {
            const am = a.cwd === cwd ? 0 : 1;
            const bm = b.cwd === cwd ? 0 : 1;
            if (am !== bm) return am - bm;
          }
          if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
          return b.count - a.count;
        });
        return filtered.slice(offset, offset + limit);
      },
      async count() {
        return promptHistoryRows.length;
      },
      async prune(maxEntries) {
        const before = promptHistoryRows.length;
        if (before <= maxEntries) return 0;
        promptHistoryRows.sort((a, b) => b.updatedAt - a.updatedAt);
        promptHistoryRows.length = maxEntries;
        return before - maxEntries;
      },
    },
    commandUsage: {
      async record(name, usedAt = Date.now()) {
        const key = name.trim().toLowerCase();
        const prev = cmdUsage.get(key);
        const next: CommandUsageRecord = {
          name: key,
          count: (prev?.count ?? 0) + 1,
          lastUsedAt: usedAt,
        };
        cmdUsage.set(key, next);
        return next;
      },
      async get(name) {
        return cmdUsage.get(name.trim().toLowerCase());
      },
      async list() {
        return [...cmdUsage.values()].sort(
          (a, b) => b.count - a.count || b.lastUsedAt - a.lastUsedAt,
        );
      },
    },
    async close() {},
  };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setupStartSkillWorkspace(
  tmp: string,
  skillBody = "SKILL_BODY_SECRET_TOKEN: Claim the issue before creating a branch.",
): {
  readonly proj: string;
  readonly skillBaseDir: string;
  readonly skillFilePath: string;
  readonly startPrompt: string;
} {
  const proj = path.join(tmp, "proj");
  const skillBaseDir = path.join(proj, ".mira", "skills", "start-flow");
  const skillFilePath = path.join(skillBaseDir, "SKILL.md");
  const startPrompt = "Start the next task.";

  fs.mkdirSync(skillBaseDir, { recursive: true });
  fs.writeFileSync(
    skillFilePath,
    `---\nname: start-flow\ndescription: Issue start workflow\n---\n${skillBody}`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(proj, ".mira", "config.yml"),
    `commands:\n  startPrompt: "${startPrompt}"\n  startSkill: start-flow\n`,
    "utf8",
  );

  return {
    proj,
    skillBaseDir,
    skillFilePath,
    startPrompt,
  };
}

describe("Prompt Display Metadata Data Channel", () => {
  it("commands.startWork preserves verbatim runtime text, attaches clean display metadata, and prevents skill body leakage in title/history/search/recap", async () => {
    const tmp = makeTempDir("mira-startwork-");
    const skillBody = "SKILL_BODY_SECRET_TOKEN: Claim the issue before creating a branch.";
    const { proj, skillBaseDir, skillFilePath, startPrompt } =
      setupStartSkillWorkspace(tmp, skillBody);
    const extraPrompt = "Focus on issue #1089 metadata flow";

    const store = createInMemoryStore();
    const kernel = createKernel();
    const { runtime, calls } = createRecordingRuntime();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", runtime, "test");
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(tmp, "config.yml"),
      homeDir: tmp,
    });
    kernel.services.register("config.layered", layered, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: proj,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    await router.dispatch("commands.startWork", {
      cwd: proj,
      sessionId: session.id,
      extraPrompt,
      wait: true,
    });

    const expectedRuntimeText = [
      `<skill name="start-flow" location="${skillFilePath}">`,
      `References are relative to ${skillBaseDir}.`,
      "",
      skillBody,
      "</skill>",
      "",
      startPrompt,
      "",
      extraPrompt,
    ].join("\n");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe(expectedRuntimeText);

    const promptRows = await store.events.read<SessionUserPromptPayload>({
      streamId: session.id,
      type: "session.user_prompt",
    });
    expect(promptRows).toHaveLength(1);
    const payload = promptRows[0]?.payload;
    expect(payload?.text).toBe(expectedRuntimeText);
    expect(payload?.display).toEqual({
      kind: "start-work",
      skills: [{ name: "start-flow", description: "Issue start workflow" }],
      instructions: startPrompt,
      extraPrompt,
    });
    expect(JSON.stringify(payload?.display)).not.toContain("location");
    expect(JSON.stringify(payload?.display)).not.toContain(skillFilePath);
    expect(JSON.stringify(payload?.display)).not.toContain(skillBody);

    // Provisional title comes from display summary, never from `<skill>` or skill body
    const refreshed = (await router.dispatch("session.get", {
      sessionId: session.id,
    })) as SessionSummary;
    expect(refreshed.title).toContain("/start-flow");
    expect(refreshed.title).toContain(extraPrompt);
    expect(refreshed.title).not.toContain("<skill");
    expect(refreshed.title).not.toContain("SKILL_BODY_SECRET_TOKEN");

    // Prompt history records clean user-visible text, not the `<skill>` block
    const history = (await router.dispatch("prompt.history.search", {
      cwd: proj,
    })) as PromptHistoryEntry[];
    expect(history).toHaveLength(1);
    expect(history[0]?.text).toBe(`${startPrompt}\n\n${extraPrompt}`);
    expect(history[0]?.text).not.toContain("<skill");
    expect(history[0]?.text).not.toContain("SKILL_BODY_SECRET_TOKEN");

    // Search index and recap do not leak skill body
    const leakedSearch = (await router.dispatch("session.list", {
      search: "SKILL_BODY_SECRET_TOKEN",
    })) as SessionSummary[];
    expect(leakedSearch).toEqual([]);

    const validSearch = (await router.dispatch("session.list", {
      search: "#1089",
    })) as SessionSummary[];
    expect(validSearch.map((s) => s.id)).toEqual([session.id]);

    const recapRes = (await router.dispatch("session.recap", {
      sessionId: session.id,
      force: true,
    })) as { generated: boolean; recap: { text: string } | null };
    expect(recapRes.generated).toBe(true);
    expect(recapRes.recap?.text).toContain("/start-flow");
    expect(recapRes.recap?.text).not.toContain("SKILL_BODY_SECRET_TOKEN");

    await store.close();
  });

  it("session.prompt /start keeps verbatim runtime text, raw payload.text, and structured display without skill location", async () => {
    const tmp = makeTempDir("mira-slash-start-");
    const skillBody = "SLASH_START_SKILL_SECRET: Follow strict checklist.";
    const { proj, skillBaseDir, skillFilePath, startPrompt } =
      setupStartSkillWorkspace(tmp, skillBody);
    const args = "tackle issue #1089";

    const store = createInMemoryStore();
    const kernel = createKernel();
    const { runtime, calls } = createRecordingRuntime();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", runtime, "test");
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(tmp, "config.yml"),
      homeDir: tmp,
    });
    kernel.services.register("config.layered", layered, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: proj,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: `/start ${args}`,
      wait: true,
    });

    const expectedRuntimeText = [
      `<skill name="start-flow" location="${skillFilePath}">`,
      `References are relative to ${skillBaseDir}.`,
      "",
      skillBody,
      "</skill>",
      "",
      startPrompt,
      "",
      args,
    ].join("\n");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe(expectedRuntimeText);

    const promptRows = await store.events.read<SessionUserPromptPayload>({
      streamId: session.id,
      type: "session.user_prompt",
    });
    expect(promptRows).toHaveLength(1);
    const payload = promptRows[0]?.payload;
    expect(payload?.text).toBe(`/start ${args}`);
    expect(payload?.display).toEqual({
      kind: "start-work",
      skills: [{ name: "start-flow", description: "Issue start workflow" }],
      instructions: startPrompt,
      extraPrompt: args,
      promptText: expectedRuntimeText,
    });
    expect(payload?.display?.skills?.[0]).not.toHaveProperty("location");

    // Plain user prompt must NOT attach display metadata
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "just a normal follow-up",
      wait: true,
    });
    const allPromptRows = await store.events.read<SessionUserPromptPayload>({
      streamId: session.id,
      type: "session.user_prompt",
    });
    expect(allPromptRows).toHaveLength(2);
    expect(allPromptRows[1]?.payload?.display).toBeUndefined();

    await store.close();
  });

  it("extractSessionTurns, buildExtractiveRecap, and buildSearchableContent handle display, legacy programmatic skill blocks, and user-typed skill tags", () => {
    const display: UserPromptDisplay = {
      kind: "start-work",
      skills: [{ name: "start-flow", description: "Workflow skill" }],
      issues: [
        {
          key: "github:acme/demo#1089",
          number: "#1089",
          title: "结构化展示开工消息",
          labels: ["ux"],
          body: "需求正文：折叠技能详情且保留核心信息。",
          comments: [
            {
              author: "alice",
              createdAt: "2026-04-10",
              body: "评论补充：搜索索引也要过滤技能正文。",
            },
          ],
        },
      ],
      instructions: "按规范逐步实现",
      extraPrompt: "优先完成数据通道",
      promptText:
        '<skill name="start-flow" location="/Users/dev/.mira/skills/start-flow/SKILL.md">\nSKILL_SECRET_SHOULD_NOT_LEAK\n</skill>\n\n#1089',
    };

    const newEvents: StoredEvent[] = [
      {
        seq: 1,
        id: "ev-1",
        type: "session.user_prompt",
        timestamp: 1000,
        streamId: "s-new",
        payload: {
          sessionId: "s-new",
          text: '<skill name="start-flow" location="/Users/dev/.mira/skills/start-flow/SKILL.md">\nSKILL_SECRET_SHOULD_NOT_LEAK\n</skill>\n\n#1089',
          programmatic: true,
          display,
        } satisfies SessionUserPromptPayload,
      },
      {
        seq: 2,
        id: "ev-2",
        type: "session.event",
        timestamp: 1001,
        streamId: "s-new",
        payload: {
          sessionId: "s-new",
          event: { type: "text.delta", text: "好的，开始处理 #1089。" },
        },
      },
    ];

    const newTurns = extractSessionTurns(newEvents);
    expect(newTurns).toHaveLength(1);
    expect(newTurns[0]?.user).toContain("/start-flow");
    expect(newTurns[0]?.user).toContain("#1089 结构化展示开工消息");
    expect(newTurns[0]?.user).toContain("需求正文：折叠技能详情且保留核心信息。");
    expect(newTurns[0]?.user).toContain("评论补充：搜索索引也要过滤技能正文。");
    expect(newTurns[0]?.user).toContain("优先完成数据通道");
    expect(newTurns[0]?.user).not.toContain("SKILL_SECRET_SHOULD_NOT_LEAK");
    expect(newTurns[0]?.user).not.toContain("/Users/dev/.mira/skills");

    const newSearch = buildSearchableContent(newEvents);
    expect(newSearch).toContain("#1089 结构化展示开工消息");
    expect(newSearch).toContain("评论补充：搜索索引也要过滤技能正文。");
    expect(newSearch).not.toContain("SKILL_SECRET_SHOULD_NOT_LEAK");
    expect(newSearch).not.toContain("SKILL.md");

    const newRecap = buildExtractiveRecap({ turns: newTurns });
    expect(newRecap).not.toBeNull();
    expect(newRecap).toContain("#1089 结构化展示开工消息");
    expect(newRecap).not.toContain("SKILL_SECRET_SHOULD_NOT_LEAK");

    // Legacy programmatic message without `display`: strip leading well-formed `<skill>` block
    const rawSkillText =
      '<skill name="x" location="/tmp/SKILL.md">\nBODY_SECRET\n</skill>\n\n#1089 旧需求';
    const legacyProgrammaticEvents: StoredEvent[] = [
      {
        seq: 1,
        id: "ev-legacy-1",
        type: "session.user_prompt",
        timestamp: 2000,
        streamId: "s-legacy",
        payload: {
          sessionId: "s-legacy",
          text: rawSkillText,
          programmatic: true,
        } satisfies SessionUserPromptPayload,
      },
    ];
    const legacyTurns = extractSessionTurns(legacyProgrammaticEvents);
    expect(legacyTurns[0]?.user).toBe("#1089 旧需求");
    expect(buildSearchableContent(legacyProgrammaticEvents)).not.toContain("BODY_SECRET");
    expect(buildSearchableContent(legacyProgrammaticEvents)).toContain("#1089 旧需求");
    expect(buildExtractiveRecap({ turns: legacyTurns })).toContain("#1089 旧需求");
    expect(buildExtractiveRecap({ turns: legacyTurns })).not.toContain("BODY_SECRET");

    // Non-programmatic user message with identical `<skill>` text: preserved verbatim
    const userTypedEvents: StoredEvent[] = [
      {
        seq: 1,
        id: "ev-user-1",
        type: "session.user_prompt",
        timestamp: 3000,
        streamId: "s-user",
        payload: {
          sessionId: "s-user",
          text: rawSkillText,
        } satisfies SessionUserPromptPayload,
      },
    ];
    const userTurns = extractSessionTurns(userTypedEvents);
    expect(userTurns[0]?.user).toBe(rawSkillText);
    expect(buildSearchableContent(userTypedEvents)).toContain("BODY_SECRET");
    expect(buildExtractiveRecap({ turns: userTurns })).toContain("BODY_SECRET");
  });

  it("preserves display across queue enqueue/drain and AppPluginHost.sessions.start", async () => {
    const tmp = makeTempDir("mira-queue-");
    const { proj, startPrompt } = setupStartSkillWorkspace(tmp, "QUEUE_SKILL_BODY");

    let releaseFirstTurn: (() => void) | undefined;
    let markFirstStarted: (() => void) | undefined;
    const firstStartedPromise = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const firstHoldPromise = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });

    const store = createInMemoryStore();
    const kernel = createKernel();
    const { runtime } = createRecordingRuntime({
      async beforeYield(_input, callIndex) {
        if (callIndex === 0) {
          markFirstStarted?.();
          await firstHoldPromise;
        }
      },
    });
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", runtime, "test");
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(tmp, "config.yml"),
      homeDir: tmp,
    });
    kernel.services.register("config.layered", layered, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: proj,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    // Start first turn (blocked until we release it)
    const firstPrompt = router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "first busy turn",
      wait: true,
    });
    await firstStartedPromise;

    // Queue a `/start` turn while busy
    const queuedRes = (await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "/start queued extra",
      mode: "queue",
    })) as { accepted: boolean; queued: boolean; queueId: string };
    expect(queuedRes.queued).toBe(true);

    const queueRes = (await router.dispatch("session.queue", {
      sessionId: session.id,
    })) as { queue: readonly QueuedPromptItem[] };
    expect(queueRes.queue).toHaveLength(1);
    expect(queueRes.queue[0]?.display).toMatchObject({
      kind: "start-work",
      skills: [{ name: "start-flow", description: "Issue start workflow" }],
      instructions: startPrompt,
      extraPrompt: "queued extra",
    });

    // Release the first turn and wait for queued item to drain into persisted events
    releaseFirstTurn?.();
    await firstPrompt;

    let drainedRows: readonly StoredEvent<SessionUserPromptPayload>[] = [];
    for (let i = 0; i < 100; i++) {
      drainedRows = await store.events.read<SessionUserPromptPayload>({
        streamId: session.id,
        type: "session.user_prompt",
      });
      if (drainedRows.length >= 2) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(drainedRows).toHaveLength(2);
    expect(drainedRows[1]?.payload?.text).toBe("/start queued extra");
    expect(drainedRows[1]?.payload?.display).toMatchObject({
      kind: "start-work",
      skills: [{ name: "start-flow", description: "Issue start workflow" }],
      instructions: startPrompt,
      extraPrompt: "queued extra",
    });

    // Also verify AppPluginHost.sessions.start passes `display` through with `programmatic: true`
    const stubSecrets: SecretService = {
      async get() {
        return undefined;
      },
      async isPersistent() {
        return true;
      },
      async set(id: string) {
        return id;
      },
      async delete() {},
      async has() {
        return false;
      },
      async list() {
        return [];
      },
      toRef: (id: string) => `secret://${id}`,
      envVarName: (id: string) => `MIRA_SECRET_${id}`,
    };
    const pluginHost = new AppPluginHost({
      kernel,
      sessions: router.sessions,
      channels: new ChannelService(kernel),
      commands: router.commands,
      listWorkspaces: async () => [],
      getSecrets: () => stubSecrets,
    });
    const pluginDisplay: UserPromptDisplay = {
      kind: "start-work",
      issues: [
        {
          key: "github:acme/demo#1089",
          number: "#1089",
          title: "开工卡片元数据",
        },
      ],
    };
    const pluginSession = await pluginHost.sessions.start({
      cwd: proj,
      prompt: "raw prompt for plugin",
      model: { id: "test-model", provider: "test" },
      leadGoverned: false,
      display: pluginDisplay,
    });
    let pluginPromptRows: readonly StoredEvent<SessionUserPromptPayload>[] = [];
    for (let i = 0; i < 100; i++) {
      pluginPromptRows = await store.events.read<SessionUserPromptPayload>({
        streamId: pluginSession.id,
        type: "session.user_prompt",
      });
      if (pluginPromptRows.length >= 1) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(pluginPromptRows).toHaveLength(1);
    expect(pluginPromptRows[0]?.payload?.programmatic).toBe(true);
    expect(pluginPromptRows[0]?.payload?.display).toEqual(pluginDisplay);

    await store.close();
  });
});
