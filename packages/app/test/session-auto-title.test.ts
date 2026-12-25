import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCompletionRequest,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import type {
  EventAppendInput,
  EventQuery,
  Store,
  StoredEvent,
} from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TITLE_SYSTEM_PROMPT,
  LayeredConfigService,
  SessionService,
  sanitizeGeneratedTitle,
  SESSION_UPDATED_TOPIC,
  type SessionSummary,
} from "../src/index.ts";

function createMemoryStore(initialSessions: readonly SessionSummary[] = []): Store {
  const kvMap = new Map<string, unknown>(
    initialSessions.map((s) => [`session:${s.id}`, s]),
  );
  const events: StoredEvent[] = [];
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
        const keys = [...kvMap.keys()];
        return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
      },
    },
    events: {
      async append<TPayload = unknown>(input: EventAppendInput<TPayload>) {
        const stored: StoredEvent<TPayload> = {
          id: `ev-${++seq}`,
          seq,
          timestamp: Date.now(),
          type: input.type,
          streamId: input.streamId,
          payload: input.payload,
        };
        events.push(stored);
        return stored;
      },
      async read<TPayload = unknown>(query?: EventQuery) {
        let out = events.slice();
        if (query?.streamId) {
          out = out.filter((e) => e.streamId === query.streamId);
        }
        if (query?.afterSeq !== undefined) {
          out = out.filter((e) => e.seq > query.afterSeq!);
        }
        return out as StoredEvent<TPayload>[];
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
    async close() {},
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function createTitleTestRuntime(opts: {
  completeImpl: (req: RuntimeCompletionRequest) => Promise<{ text: string }>;
  onTurnStart?: () => Promise<void>;
}) {
  const completeCalls: RuntimeCompletionRequest[] = [];
  let seq = 0;

  const makeSession = (id: string, sessionOpts: SessionOptions): RuntimeSession => ({
    ref: { runtimeId: "fake-title", sessionId: id, cwd: sessionOpts.cwd },
    async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
      if (opts.onTurnStart) {
        await opts.onTurnStart();
      }
      yield { type: "text.delta", text: "Done." };
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });

  const runtime: AgentRuntime = {
    id: "fake-title",
    supportedApis: () => [],
    capabilities: () => ({
      sessionResume: true,
      thinkingStream: false,
      approvalCallback: false,
      mcp: false,
      permissionModes: ["default", "auto"],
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
      return [
        {
          id: "main-model",
          provider: "test",
          name: "Main Model",
          contextWindow: 128_000,
          reasoningLevels: ["none", "low", "high"] as const,
        },
        {
          id: "smol-model",
          provider: "test",
          name: "Smol Model",
          contextWindow: 64_000,
          reasoningLevels: ["none", "low"] as const,
        },
      ];
    },
    async createSession(sessionOpts: SessionOptions) {
      return makeSession(`rt-${++seq}`, sessionOpts);
    },
    async resumeSession(ref) {
      return makeSession(ref.sessionId, { cwd: ref.cwd ?? process.cwd() });
    },
    async complete(req: RuntimeCompletionRequest) {
      if (
        req.systemPrompt?.includes("Predict the single most likely next short prompt")
      ) {
        return { text: "NONE" };
      }
      completeCalls.push(req);
      return await opts.completeImpl(req);
    },
  };

  return { runtime, completeCalls };
}

describe("session auto-title generation", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeLayeredConfig(homeDir: string): LayeredConfigService {
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(homeDir, "config.yml"),
      homeDir,
    });
    layered.set("compat.omp.enabled", false, { scope: "global" });
    return layered;
  }

  it("sanitizes generated titles consistently", () => {
    expect(sanitizeGeneratedTitle("  \"Fix OAuth login redirect\"  ")).toBe(
      "Fix OAuth login redirect",
    );
    expect(sanitizeGeneratedTitle("Title: **排查登录跳转问题**。")).toBe(
      "排查登录跳转问题",
    );
    expect(sanitizeGeneratedTitle("标题：「会话标题生成优化」\n额外说明")).toBe(
      "会话标题生成优化",
    );
    expect(sanitizeGeneratedTitle("# Refactor RPC router.")).toBe(
      "Refactor RPC router",
    );
    expect(sanitizeGeneratedTitle("   \n  ")).toBeNull();
    const longTitle = "a".repeat(100);
    expect(sanitizeGeneratedTitle(longTitle)?.length).toBe(64);
  });

  it("uses built-in DEFAULT_TITLE_SYSTEM_PROMPT, runs in parallel during the first turn, and falls back to session model when smol is unconfigured", async () => {
    const homeDir = makeTempDir("mira-title-home-");
    const projectDir = makeTempDir("mira-title-proj-");
    const turnGate = createDeferred<void>();

    const { runtime, completeCalls } = createTitleTestRuntime({
      onTurnStart: () => turnGate.promise,
      completeImpl: async () => ({ text: "排查会话标题生成逻辑" }),
    });

    const kernel = createKernel();
    const layered = makeLayeredConfig(homeDir);
    kernel.services.register("config.layered", layered);
    kernel.services.register("runtime", runtime);
    kernel.services.register("store", createMemoryStore());

    const sessions = new SessionService(kernel);
    const created = await sessions.createSession({
      cwd: projectDir,
      model: { provider: "test", id: "main-model" },
    });

    const updatedTitles: string[] = [];
    kernel.events.on<SessionSummary>(SESSION_UPDATED_TOPIC, (summary) => {
      if (summary.id === created.id && summary.title) {
        updatedTitles.push(summary.title);
      }
    });

    const promptPromise = sessions.prompt(created.id, {
      text: "你好，请帮我检查一下为什么我们的会话标题一直只截断第一句话，没有自动用模型总结",
    });

    // Title should be generated in parallel BEFORE the first turn completes.
    await waitFor(
      () => sessions.getSession(created.id)?.title === "排查会话标题生成逻辑",
    );

    expect(completeCalls).toHaveLength(1);
    expect(completeCalls[0]?.systemPrompt).toBe(DEFAULT_TITLE_SYSTEM_PROMPT);
    expect(completeCalls[0]?.model).toEqual({ provider: "test", id: "main-model" });
    expect(updatedTitles).toContain("排查会话标题生成逻辑");

    turnGate.resolve();
    await promptPromise;

    // Subsequent turns must not regenerate once AI title succeeded.
    await sessions.prompt(created.id, { text: "顺便看看单元测试怎么写" });
    await new Promise((r) => setTimeout(r, 40));
    expect(completeCalls).toHaveLength(1);
    expect(sessions.getSession(created.id)?.title).toBe("排查会话标题生成逻辑");

    await sessions.disposeAll();
  });

  it("prefers project .mira/TITLE_SYSTEM.md and configured smol model when present", async () => {
    const homeDir = makeTempDir("mira-title-home-");
    const projectDir = makeTempDir("mira-title-proj-");
    fs.mkdirSync(path.join(projectDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, ".mira", "TITLE_SYSTEM.md"),
      "Custom project title prompt.",
      "utf8",
    );

    const { runtime, completeCalls } = createTitleTestRuntime({
      completeImpl: async () => ({ text: "Custom Title Result" }),
    });

    const kernel = createKernel();
    const layered = makeLayeredConfig(homeDir);
    layered.set(
      "modelRoles",
      { smol: { model: "test/smol-model", label: "Smol" } },
      { scope: "global" },
    );
    kernel.services.register("config.layered", layered);
    kernel.services.register("runtime", runtime);
    kernel.services.register("store", createMemoryStore());

    const sessions = new SessionService(kernel);
    const created = await sessions.createSession({
      cwd: projectDir,
      model: { provider: "test", id: "main-model" },
    });

    await sessions.prompt(created.id, { text: "Implement OAuth callback handler" });
    await waitFor(
      () => sessions.getSession(created.id)?.title === "Custom Title Result",
    );

    expect(completeCalls).toHaveLength(1);
    expect(completeCalls[0]?.systemPrompt).toBe("Custom project title prompt.");
    expect(completeCalls[0]?.model).toEqual({ provider: "test", id: "smol-model" });

    await sessions.disposeAll();
  });

  it("falls back to tiny role model when smol fails", async () => {
    const homeDir = makeTempDir("mira-title-home-");
    const projectDir = makeTempDir("mira-title-proj-");

    const { runtime, completeCalls } = createTitleTestRuntime({
      completeImpl: async (req) => {
        if (req.model.id === "smol-model") {
          throw new Error("429 quota exhausted");
        }
        return { text: "回退 tiny 生成的标题" };
      },
    });

    const kernel = createKernel();
    const layered = makeLayeredConfig(homeDir);
    layered.set(
      "modelRoles",
      {
        smol: { model: "test/smol-model", label: "Smol" },
        tiny: { model: "test/main-model", label: "Tiny" },
      },
      { scope: "global" },
    );
    kernel.services.register("config.layered", layered);
    kernel.services.register("runtime", runtime);
    kernel.services.register("store", createMemoryStore());

    const sessions = new SessionService(kernel);
    const created = await sessions.createSession({
      cwd: projectDir,
      model: { provider: "test", id: "main-model" },
    });

    await sessions.prompt(created.id, { text: "排查多模型回退逻辑" });
    await waitFor(
      () => sessions.getSession(created.id)?.title === "回退 tiny 生成的标题",
    );

    expect(completeCalls.map((c) => c.model.id)).toEqual([
      "smol-model",
      "main-model",
    ]);

    await sessions.disposeAll();
  });

  it("does not overwrite a manual rename performed while title generation is in flight", async () => {
    const homeDir = makeTempDir("mira-title-home-");
    const projectDir = makeTempDir("mira-title-proj-");
    const titleGate = createDeferred<{ text: string }>();

    const { runtime } = createTitleTestRuntime({
      completeImpl: () => titleGate.promise,
    });

    const kernel = createKernel();
    kernel.services.register("config.layered", makeLayeredConfig(homeDir));
    kernel.services.register("runtime", runtime);
    kernel.services.register("store", createMemoryStore());

    const sessions = new SessionService(kernel);
    const created = await sessions.createSession({
      cwd: projectDir,
      model: { provider: "test", id: "main-model" },
    });

    await sessions.prompt(created.id, { text: "Investigate flaky CI test" });
    await sessions.updateSession(created.id, { title: "My Manual Title" });

    titleGate.resolve({ text: "Late AI Title" });
    await new Promise((r) => setTimeout(r, 40));

    expect(sessions.getSession(created.id)?.title).toBe("My Manual Title");
    await sessions.disposeAll();
  });

  it("retries auto-titling on the next user turn if the first attempt failed", async () => {
    const homeDir = makeTempDir("mira-title-home-");
    const projectDir = makeTempDir("mira-title-proj-");
    let failTitle = true;

    const { runtime, completeCalls } = createTitleTestRuntime({
      completeImpl: async () => {
        if (failTitle) {
          throw new Error("temporary network error");
        }
        return { text: "修复重试后的标题" };
      },
    });

    const kernel = createKernel();
    kernel.services.register("config.layered", makeLayeredConfig(homeDir));
    kernel.services.register("runtime", runtime);
    kernel.services.register("store", createMemoryStore());

    const sessions = new SessionService(kernel);
    const created = await sessions.createSession({
      cwd: projectDir,
      model: { provider: "test", id: "main-model" },
    });

    await sessions.prompt(created.id, { text: "第一条消息发送时刚好超时" });
    await waitFor(() => completeCalls.length >= 1);
    const callsAfterFirstTurn = completeCalls.length;
    expect(sessions.getSession(created.id)?.title).toBe("第一条消息发送时刚好超时");

    failTitle = false;
    await sessions.prompt(created.id, { text: "继续帮我排查登录问题" });
    await waitFor(
      () => sessions.getSession(created.id)?.title === "修复重试后的标题",
    );
    expect(completeCalls.length).toBeGreaterThan(callsAfterFirstTurn);

    await sessions.disposeAll();
  });

  it("never auto-renames secretary sessions or hydrated sessions with existing titles", async () => {
    const homeDir = makeTempDir("mira-title-home-");
    const projectDir = makeTempDir("mira-title-proj-");
    const existing: SessionSummary = {
      id: "hydrated-1",
      runtimeId: "fake-title",
      cwd: projectDir,
      projectCwd: projectDir,
      status: "idle",
      createdAt: Date.now() - 10_000,
      lastActiveAt: Date.now() - 5_000,
      title: "Historical Title",
      model: { provider: "test", id: "main-model" },
      permissionMode: "default",
      permissionSource: "settings",
    };

    const { runtime, completeCalls } = createTitleTestRuntime({
      completeImpl: async () => ({ text: "Should Not Be Used" }),
    });

    const kernel = createKernel();
    kernel.services.register("config.layered", makeLayeredConfig(homeDir));
    kernel.services.register("runtime", runtime);
    kernel.services.register("store", createMemoryStore([existing]));

    const sessions = new SessionService(kernel);
    await sessions.hydrateFromStore();

    await sessions.prompt("hydrated-1", { text: "Follow-up message" });
    const secretary = await sessions.createSession({
      cwd: projectDir,
      model: { provider: "test", id: "main-model" },
      metadata: { role: "secretary" },
    });
    await sessions.prompt(secretary.id, { text: "Check open issues" });

    await new Promise((r) => setTimeout(r, 40));
    expect(completeCalls).toHaveLength(0);
    expect(sessions.getSession("hydrated-1")?.title).toBe("Historical Title");

    await sessions.disposeAll();
  });
});
