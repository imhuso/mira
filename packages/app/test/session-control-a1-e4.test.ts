import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  SessionShakeOptions,
  SessionShakeResult,
  UserInput,
} from "@mira/runtime-api";
import type { Store, StoredEvent } from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  DEFAULT_CONTINUE_PROMPT,
  DEFAULT_CONTINUE_PROMPT_ZH,
  deriveSessionActivityState,
  MiraConfigStore,
  ModelService,
  PromptTemplateRegistry,
  SESSION_ACTIVITY_CHANGED_TOPIC,
  SESSION_COMPACTED_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SESSION_SHAKEN_TOPIC,
  SessionService,
} from "../src/index.ts";
import { formatBashInlineOutput } from "../src/tools/bash-tool.ts";

function createMemoryStore(): Store {
  const kv = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  let seq = 0;
  return {
    kv: {
      async get<T>(key: string) {
        return kv.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        kv.set(key, value);
      },
      async delete(key: string) {
        return kv.delete(key);
      },
      async list(prefix = "") {
        return [...kv.keys()].filter((k) => k.startsWith(prefix));
      },
    },
    events: {
      async append<TPayload = unknown>(input: {
        readonly id?: string;
        readonly type: string;
        readonly timestamp?: number;
        readonly streamId?: string;
        readonly payload: TPayload;
      }): Promise<StoredEvent<TPayload>> {
        const stored: StoredEvent<TPayload> = {
          seq: ++seq,
          id: input.id ?? `ev-${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: input.payload,
        };
        events.push(stored);
        return stored;
      },
      async read<TPayload = unknown>(
        query: {
          readonly streamId?: string;
          readonly type?: string;
          readonly afterSeq?: number;
          readonly limit?: number;
        } = {},
      ): Promise<readonly StoredEvent<TPayload>[]> {
        return events.filter((e) => {
          if (query.streamId && e.streamId !== query.streamId) return false;
          if (query.type && e.type !== query.type) return false;
          if (query.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          return true;
        }) as readonly StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId, fromSeq) {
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

interface StubRuntimeControl {
  readonly runtime: AgentRuntime;
  readonly promptTexts: string[];
  readonly shakeCalls: SessionShakeOptions[];
  readonly compactCalls: number;
  setPromptHandler(fn: (input: UserInput) => AsyncIterable<RuntimeEvent>): void;
}

function createStubRuntime(opts: {
  readonly id?: string;
  readonly contextShake?: boolean;
  readonly compactFails?: boolean;
  readonly models?: readonly {
    readonly id: string;
    readonly name: string;
    readonly provider: string;
    readonly contextWindow: number;
  }[];
} = {}): StubRuntimeControl {
  const id = opts.id ?? "stub";
  const promptTexts: string[] = [];
  const shakeCalls: SessionShakeOptions[] = [];
  let compactCalls = 0;
  let seq = 0;
  const models = opts.models ?? [
    { id: "test-model", name: "Test Model", provider: "stub", contextWindow: 100_000 },
  ];

  let promptHandler: (input: UserInput) => AsyncIterable<RuntimeEvent> = async function* () {
    yield { type: "text.delta", text: "ok" };
    yield { type: "turn.end", reason: "done" };
  };

  const makeSession = (sessionId: string): RuntimeSession => ({
    ref: { runtimeId: id, sessionId },
    prompt(input) {
      promptTexts.push(input.text);
      return promptHandler(input);
    },
    async abort() {},
    async setModel() {},
    async compact() {
      compactCalls += 1;
      if (opts.compactFails) {
        throw new Error("compact failed");
      }
      return { summary: "compacted", tokensBefore: 50_000, tokensAfter: 10_000 };
    },
    ...(opts.contextShake
      ? {
          async shake(shakeOpts?: SessionShakeOptions): Promise<SessionShakeResult> {
            shakeCalls.push(shakeOpts ?? {});
            return {
              target: shakeOpts?.target === "images" ? "images" : "all",
              shakenCount: 2,
              freedChars: 14_000,
              freedTokens: 4_000,
              tokensBefore: 20_000,
              tokensAfter: 16_000,
            };
          },
        }
      : {}),
    async respond() {},
    async dispose() {},
  });

  const caps: RuntimeCapabilities = {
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
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["default", "auto", "turbo"],
    contextShake: Boolean(opts.contextShake),
  };

  const runtime: AgentRuntime = {
    id,
    capabilities: () => ({ ...caps }),
    async createSession(_opts: SessionOptions) {
      return makeSession(`sess-${++seq}`);
    },
    async resumeSession(ref: SessionRef) {
      return makeSession(ref.sessionId);
    },
    async listModels() {
      return models;
    },
    supportedApis: () => ["openai-completions"],
  };

  return {
    runtime,
    promptTexts,
    shakeCalls,
    get compactCalls() {
      return compactCalls;
    },
    setPromptHandler(fn) {
      promptHandler = fn;
    },
  };
}

describe("A1 & E1-E4 Session Control", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function makeTempConfigPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-a1-e4-"));
    tempDirs.push(dir);
    return path.join(dir, "config.yml");
  }

  it("A1: derives activity states cleanly for main and child sessions", () => {
    expect(
      deriveSessionActivityState({
        status: "running",
        pendingApprovalsCount: 1,
        pendingAsksCount: 0,
        activeAgentsCount: 0,
      }).state,
    ).toBe("waiting_approval");

    expect(
      deriveSessionActivityState({
        status: "running",
        pendingApprovalsCount: 0,
        pendingAsksCount: 1,
        activeAgentsCount: 0,
        askDetail: "Confirm plan",
      }),
    ).toEqual({ state: "waiting_input", detail: "Confirm plan" });

    expect(
      deriveSessionActivityState({
        status: "running",
        pendingApprovalsCount: 0,
        pendingAsksCount: 0,
        activeAgentsCount: 0,
        runningToolName: "bash",
      }),
    ).toEqual({ state: "tool", detail: "bash" });

    expect(
      deriveSessionActivityState({
        status: "running",
        pendingApprovalsCount: 0,
        pendingAsksCount: 0,
        activeAgentsCount: 0,
        isStalled: true,
        stallDetail: "No progress for 10m",
      }),
    ).toEqual({ state: "stalled", detail: "No progress for 10m" });

    expect(
      deriveSessionActivityState({
        status: "idle",
        interrupted: true,
        interruptReason: "restart",
        pendingApprovalsCount: 0,
        pendingAsksCount: 0,
        activeAgentsCount: 0,
      }),
    ).toEqual({ state: "interrupted", detail: "restart" });

    expect(
      deriveSessionActivityState({
        status: "idle",
        interrupted: true,
        interruptReason: "system",
        pendingApprovalsCount: 0,
        pendingAsksCount: 0,
        activeAgentsCount: 0,
      }),
    ).toEqual({ state: "interrupted", detail: "system" });
  });

  it("A1 + E1 + E2: tracks activity transitions, stall detection, outcome persistence, and '.' continue shortcut", async () => {
    const kernel = createKernel();
    const store = createMemoryStore();
    const stub = createStubRuntime({ contextShake: true });
    kernel.services.register("runtime", stub.runtime);
    kernel.services.register("store", store);
    const configStore = new MiraConfigStore(makeTempConfigPath());
    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    const activityStates: string[] = [];
    kernel.events.on<{ readonly activity: { readonly state: string } }>(
      SESSION_ACTIVITY_CHANGED_TOPIC,
      (ev) => {
        activityStates.push(ev.activity.state);
      },
    );

    const outcomes: Array<string | null> = [];
    kernel.events.on<{ readonly outcome: { readonly state: string } | null }>(
      SESSION_OUTCOME_CHANGED_TOPIC,
      (ev) => {
        outcomes.push(ev.outcome?.state ?? null);
      },
    );

    const created = await sessions.createSession({
      cwd: process.cwd(),
      model: { id: "test-model", provider: "stub" },
    });

    // Simulate a turn with tool execution and explicit outcome report
    stub.setPromptHandler(async function* () {
      yield { type: "thinking.delta", text: "analyzing" };
      yield { type: "tool.start", id: "t1", name: "read", input: {} };
      yield { type: "tool.end", id: "t1", output: "ok" };
      sessions.setSessionOutcome(created.id, {
        state: "done",
        summary: "Implemented fix",
        source: "reported",
        updatedAt: Date.now(),
      });
      yield { type: "text.delta", text: "All done" };
      yield { type: "turn.end", reason: "done" };
    });

    await sessions.prompt(created.id, { text: "fix bug" });

    expect(activityStates).toContain("thinking");
    expect(activityStates).toContain("tool");
    expect(activityStates[activityStates.length - 1]).toBe("idle");

    const statusRes = (await router.dispatch("session.status", {
      sessionId: created.id,
    })) as { activity: { state: string }; outcome?: { state: string; summary: string } };
    expect(statusRes.activity.state).toBe("idle");
    expect(statusRes.outcome?.state).toBe("done");
    expect(statusRes.outcome?.summary).toBe("Implemented fix");

    const outcomeRes = (await router.dispatch("session.outcome", {
      sessionId: created.id,
    })) as { outcome?: { state: string } };
    expect(outcomeRes.outcome?.state).toBe("done");

    // Sending "." via session.prompt triggers continueSession and clears prior outcome
    await router.dispatch("session.prompt", {
      sessionId: created.id,
      text: ".",
      wait: true,
    });
    expect(outcomes).toContain(null);
    expect(stub.promptTexts[stub.promptTexts.length - 1]).toContain("Continue");

    // Stall detection marks running session as stalled when elapsed > stallMinutes
    let releaseTurn!: () => void;
    const hold = new Promise<void>((r) => {
      releaseTurn = r;
    });
    stub.setPromptHandler(async function* () {
      yield { type: "thinking.delta", text: "working..." };
      await hold;
      yield { type: "turn.end", reason: "done" };
    });

    const runningTurn = sessions.beginPrompt(created.id, { text: "long task" });
    await new Promise((r) => setTimeout(r, 20));
    const stalledIds = sessions.checkStalledSessions(Date.now() + 15 * 60_000);
    expect(stalledIds).toContain(created.id);
    expect(sessions.getSessionStatus(created.id).activity.state).toBe("stalled");

    releaseTurn();
    await runningTurn;
    await sessions.disposeAll();
  });

  it("E2: auto-resumes restart-interrupted sessions but NEVER user-aborted sessions", async () => {
    const store = createMemoryStore();
    const cfgPath = makeTempConfigPath();
    const configStore = new MiraConfigStore(cfgPath);

    // Seed two persisted sessions in SQLite KV:
    // 1) s-restart: was running when Core exited -> should auto-resume
    // 2) s-user: was manually aborted by user -> must NOT auto-resume
    await store.kv.set("session:s-restart", {
      id: "s-restart",
      runtimeId: "stub",
      cwd: process.cwd(),
      status: "running",
      model: { id: "test-model", provider: "stub" },
      permissionMode: "default",
      permissionSource: "settings",
      thinkingSource: "settings",
      createdAt: Date.now() - 5000,
      title: "Restarted task",
    });
    await store.kv.set("session:s-user", {
      id: "s-user",
      runtimeId: "stub",
      cwd: process.cwd(),
      status: "idle",
      interrupted: true,
      interruptReason: "user",
      model: { id: "test-model", provider: "stub" },
      permissionMode: "default",
      permissionSource: "settings",
      thinkingSource: "settings",
      createdAt: Date.now() - 4000,
      title: "User aborted task",
    });

    const kernel = createKernel();
    const stub = createStubRuntime({ contextShake: true });
    kernel.services.register("runtime", stub.runtime);
    kernel.services.register("store", store);
    kernel.services.register("mira.config.store", configStore);

    const sessions = new SessionService(kernel);
    await sessions.hydrateFromStore();

    expect(sessions.getSession("s-restart")?.interruptReason).toBe("restart");
    expect(sessions.getSession("s-user")?.interruptReason).toBe("user");

    const resumed = sessions.triggerAutoResume();
    expect(resumed).toEqual(["s-restart"]);
    // Wait for async auto-resume turn (including git snapshot) to invoke runtime.prompt
    for (let i = 0; i < 40 && stub.promptTexts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(stub.promptTexts.length).toBe(1);
    expect(stub.promptTexts[0]).toContain("Continue");

    await sessions.disposeAll();
  });

  it("E2: skips auto-resume for sessions waiting on ask/approval before restart and follows the interface language for the continue prompt", async () => {
    const store = createMemoryStore();
    const cfgPath = makeTempConfigPath();
    const configStore = new MiraConfigStore(cfgPath);
    configStore.update((cur) => ({ ...cur, language: "zh-CN" }));
    const miraHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-prompts-test-"));
    tempDirs.push(miraHomeDir);

    // 1) s-ask-event: running before restart with an open `ask` tool in event_log -> must NOT auto-resume
    await store.kv.set("session:s-ask-event", {
      id: "s-ask-event",
      runtimeId: "stub",
      cwd: process.cwd(),
      status: "running",
      model: { id: "test-model", provider: "stub" },
      permissionMode: "default",
      permissionSource: "settings",
      thinkingSource: "settings",
      createdAt: Date.now() - 8000,
      title: "我我们首页的打开文件夹那个显示的很突兀",
    });
    await store.events.append({
      type: "session.user_prompt",
      streamId: "s-ask-event",
      payload: {
        sessionId: "s-ask-event",
        text: "我我们首页的打开文件夹那个显示的很突兀",
      },
    });
    await store.events.append({
      type: "session.event",
      streamId: "s-ask-event",
      payload: {
        sessionId: "s-ask-event",
        event: {
          type: "tool.start",
          id: "ask-call-1",
          name: "ask",
          input: { title: "确认一下具体感受" },
        },
      },
    });

    // 2) s-approval-event: running before restart with an unanswered `approval.request` -> must NOT auto-resume
    await store.kv.set("session:s-approval-event", {
      id: "s-approval-event",
      runtimeId: "stub",
      cwd: process.cwd(),
      status: "running",
      model: { id: "test-model", provider: "stub" },
      permissionMode: "default",
      permissionSource: "settings",
      thinkingSource: "settings",
      createdAt: Date.now() - 7000,
      title: "Run deploy script",
    });
    await store.events.append({
      type: "session.user_prompt",
      streamId: "s-approval-event",
      payload: {
        sessionId: "s-approval-event",
        text: "Deploy now",
      },
    });
    await store.events.append({
      type: "session.event",
      streamId: "s-approval-event",
      payload: {
        sessionId: "s-approval-event",
        event: {
          type: "tool.start",
          id: "bash-call-1",
          name: "bash",
          input: { command: "rm -rf build" },
        },
      },
    });
    await store.events.append({
      type: "session.event",
      streamId: "s-approval-event",
      payload: {
        sessionId: "s-approval-event",
        event: {
          type: "approval.request",
          id: "bash-call-1",
          action: "bash",
          detail: { toolCallId: "bash-call-1" },
        },
      },
    });

    // 3) s-zh-running: genuinely running session -> SHOULD auto-resume in the interface language
    await store.kv.set("session:s-zh-running", {
      id: "s-zh-running",
      runtimeId: "stub",
      cwd: process.cwd(),
      status: "running",
      model: { id: "test-model", provider: "stub" },
      permissionMode: "default",
      permissionSource: "settings",
      thinkingSource: "settings",
      createdAt: Date.now() - 6000,
      title: "整理设置页面布局",
    });
    await store.events.append({
      type: "session.user_prompt",
      streamId: "s-zh-running",
      payload: {
        sessionId: "s-zh-running",
        text: "<memories>\n- English memory note\n</memories>\n\n帮我整理一下设置页面的间距",
      },
    });

    const kernel = createKernel();
    const stub = createStubRuntime({ contextShake: true });
    const promptRegistry = new PromptTemplateRegistry({ miraHomeDir });
    kernel.services.register("runtime", stub.runtime);
    kernel.services.register("store", store);
    kernel.services.register("mira.config.store", configStore);
    kernel.services.register("prompts.registry", promptRegistry);

    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions);
    await sessions.hydrateFromStore();

    expect(sessions.getSessionOutcome("s-ask-event")?.state).toBe("needs_user");
    expect(sessions.getSessionOutcome("s-approval-event")?.state).toBe("needs_user");

    const resumed = sessions.triggerAutoResume();
    expect(resumed).toEqual(["s-zh-running"]);

    for (let i = 0; i < 40 && stub.promptTexts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(stub.promptTexts).toEqual([DEFAULT_CONTINUE_PROMPT_ZH]);

    // Wait for auto-resume turn to settle, then send "." again: still Chinese.
    for (
      let i = 0;
      i < 40 && sessions.getSession("s-zh-running")?.status === "running";
      i++
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await router.dispatch("session.prompt", {
      sessionId: "s-zh-running",
      text: ".",
      wait: true,
    });
    expect(stub.promptTexts[stub.promptTexts.length - 1]).toBe(
      DEFAULT_CONTINUE_PROMPT_ZH,
    );

    // The interface language wins over the conversation language, without a restart
    configStore.update((cur) => ({ ...cur, language: "en" }));
    const enSession = await sessions.createSession({
      cwd: process.cwd(),
      model: { id: "test-model", provider: "stub" },
    });
    await sessions.prompt(enSession.id, { text: "检查构建配置" });
    await router.dispatch("session.prompt", {
      sessionId: enSession.id,
      text: ".",
      wait: true,
    });
    expect(stub.promptTexts[stub.promptTexts.length - 1]).toBe(
      DEFAULT_CONTINUE_PROMPT,
    );

    // Custom user override in ~/.mira/prompts/session.continue.md takes precedence over both
    const customContinueFile = path.join(miraHomeDir, "prompts", "session.continue.md");
    fs.mkdirSync(path.dirname(customContinueFile), { recursive: true });
    fs.writeFileSync(customContinueFile, "CUSTOM_CONTINUE_OVERRIDE\n", "utf8");
    await router.dispatch("session.prompt", {
      sessionId: "s-zh-running",
      text: ".",
      wait: true,
    });
    expect(stub.promptTexts[stub.promptTexts.length - 1]).toBe(
      "CUSTOM_CONTINUE_OVERRIDE",
    );

    // session.continue without force/prompt resumes idle sessions with needs_user / blocked outcomes
    const beforeNeedsUserCount = stub.promptTexts.length;
    sessions.setSessionOutcome(enSession.id, {
      state: "needs_user",
      summary: "PR #2364 waiting for review",
      userTodo: ["Review and merge PR #2364"],
      source: "reported",
      updatedAt: Date.now(),
    });
    const contNeedsUser = (await router.dispatch("session.continue", {
      sessionId: enSession.id,
      wait: true,
    })) as { ok: boolean; skipped?: boolean };
    expect(contNeedsUser.ok).toBe(true);
    expect(contNeedsUser.skipped).toBeUndefined();
    expect(stub.promptTexts.length).toBe(beforeNeedsUserCount + 1);
    expect(sessions.getSessionOutcome(enSession.id)).toBeNull();

    const beforeBlockedCount = stub.promptTexts.length;
    sessions.setSessionOutcome(enSession.id, {
      state: "blocked",
      summary: "Missing credentials",
      source: "reported",
      updatedAt: Date.now(),
    });
    const contBlocked = (await router.dispatch("session.continue", {
      sessionId: enSession.id,
      wait: true,
    })) as { ok: boolean; skipped?: boolean };
    expect(contBlocked.ok).toBe(true);
    expect(contBlocked.skipped).toBeUndefined();
    expect(stub.promptTexts.length).toBe(beforeBlockedCount + 1);

    // Idle session with done outcome still skips unless force=true is passed
    const beforeDoneCount = stub.promptTexts.length;
    sessions.setSessionOutcome(enSession.id, {
      state: "done",
      summary: "All finished",
      source: "reported",
      updatedAt: Date.now(),
    });
    const contDoneSkipped = (await router.dispatch("session.continue", {
      sessionId: enSession.id,
      wait: true,
    })) as { ok: boolean; skipped?: boolean; reason?: string };
    expect(contDoneSkipped.ok).toBe(true);
    expect(contDoneSkipped.skipped).toBe(true);
    expect(contDoneSkipped.reason).toBe("nothing_to_continue");
    expect(stub.promptTexts.length).toBe(beforeDoneCount);

    const contDoneForced = (await router.dispatch("session.continue", {
      sessionId: enSession.id,
      force: true,
      wait: true,
    })) as { ok: boolean; skipped?: boolean };
    expect(contDoneForced.ok).toBe(true);
    expect(contDoneForced.skipped).toBeUndefined();
    expect(stub.promptTexts.length).toBe(beforeDoneCount + 1);

    await sessions.disposeAll();
  });

  it("E4: session.shake works when contextShake=true, rejects when false, and respects compaction.methodOrder", async () => {
    const kernel = createKernel();
    const store = createMemoryStore();
    const stub = createStubRuntime({ contextShake: true, compactFails: false });
    kernel.services.register("runtime", stub.runtime);
    kernel.services.register("store", store);
    const configStore = new MiraConfigStore(makeTempConfigPath());
    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    const shakenEvents: unknown[] = [];
    kernel.events.on(SESSION_SHAKEN_TOPIC, (ev) => shakenEvents.push(ev));

    const created = await sessions.createSession({
      cwd: process.cwd(),
      model: { id: "test-model", provider: "stub" },
    });

    const shakeRes = (await router.dispatch("session.shake", {
      sessionId: created.id,
      images: true,
    })) as { ok: boolean; target: string; shakenCount: number; freedTokens: number };

    expect(shakeRes.ok).toBe(true);
    expect(shakeRes.target).toBe("images");
    expect(shakeRes.shakenCount).toBe(2);
    expect(shakeRes.freedTokens).toBe(4000);
    expect(shakenEvents.length).toBe(1);

    // Allowed while a turn is in flight (does not throw SESSION_BUSY).
    // Test-only reach into the private registry to simulate an active turn.
    const internals = sessions as unknown as {
      lookupManagedSession(id: string): { status: string };
    };
    const managed = internals.lookupManagedSession(created.id);
    managed.status = "running";
    const busyShake = (await router.dispatch("session.shake", {
      sessionId: created.id,
    })) as { ok: boolean };
    expect(busyShake.ok).toBe(true);
    managed.status = "idle";
    shakenEvents.length = 1;

    // Configure compaction.methodOrder to try shake first
    await router.dispatch("config.set", {
      key: "compaction.methodOrder",
      value: ["shake", "soft"],
    });
    const orderRes = (await router.dispatch("session.compact", {
      sessionId: created.id,
      autoOrder: true,
    })) as { ok: boolean; method: string };
    expect(orderRes.ok).toBe(true);
    expect(orderRes.method).toBe("shake");
    expect(stub.compactCalls).toBe(0);

    // StatusService exposes shake menu when contextShake=true
    const statusSnap = await router.status.getSnapshot(created.id);
    const ctxItem = statusSnap.items.find((i) => i.id === "session.context");
    expect(ctxItem?.menu?.some((m) => m.id === "shake")).toBe(true);

    await sessions.disposeAll();

    // Now verify runtime WITHOUT contextShake hides menu & rejects session.shake
    const kernel2 = createKernel();
    const stubNoShake = createStubRuntime({ id: "dim-stub", contextShake: false });
    kernel2.services.register("runtime", stubNoShake.runtime);
    kernel2.services.register("mira.config.store", new MiraConfigStore(makeTempConfigPath()));
    const sessions2 = new SessionService(kernel2);
    const router2 = new CoreRpcRouter(kernel2, sessions2);
    const s2 = await sessions2.createSession({
      cwd: process.cwd(),
      model: { id: "test-model", provider: "stub" },
    });

    await expect(
      router2.dispatch("session.shake", { sessionId: s2.id }),
    ).rejects.toThrow(/does not support context shake/i);

    const snap2 = await router2.status.getSnapshot(s2.id);
    const ctxItem2 = snap2.items.find((i) => i.id === "session.context");
    expect(ctxItem2?.menu?.some((m) => m.id === "shake")).toBe(false);
    expect(ctxItem2?.menu?.some((m) => m.id === "compact")).toBe(true);

    await sessions2.disposeAll();
  });

  it("auto-shake stops when below threshold, and cascades to next compaction method when still above threshold", async () => {
    const kernel = createKernel();
    const store = createMemoryStore();
    const stub = createStubRuntime({ contextShake: true, compactFails: false });
    kernel.services.register("runtime", stub.runtime);
    kernel.services.register("store", store);
    const configStore = new MiraConfigStore(makeTempConfigPath());
    new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);

    const shakenEvents: Array<{
      automatic?: boolean;
      stillAboveThreshold?: boolean;
      nextMethod?: string;
      freedTokens?: number;
    }> = [];
    const compactedEvents: Array<{ automatic?: boolean }> = [];
    kernel.events.on(SESSION_SHAKEN_TOPIC, (ev) =>
      shakenEvents.push(ev as (typeof shakenEvents)[number]),
    );
    kernel.events.on(SESSION_COMPACTED_TOPIC, (ev) =>
      compactedEvents.push(ev as (typeof compactedEvents)[number]),
    );

    const created = await sessions.createSession({
      cwd: process.cwd(),
      model: { id: "test-model", provider: "stub" },
    });

    // Case 1: stub shake frees 4000 tokens. From 87_000 in 100_000 window (85% = 85_000),
    // estimatedAfter = 83_000 < 85_000 -> stops at shake, no LLM compact call.
    const resEnough = await sessions.compactSessionByOrder(created.id, undefined, {
      automatic: true,
      contextTokens: 87_000,
      contextWindow: 100_000,
      thresholdPercent: 85,
    });
    expect(resEnough.method).toBe("shake");
    expect(stub.compactCalls).toBe(0);
    expect(shakenEvents.length).toBe(1);
    expect(shakenEvents[0]?.automatic).toBe(true);
    expect(shakenEvents[0]?.stillAboveThreshold).toBeUndefined();

    // Case 2: From 95_000 in 100_000 window, freeing 4_000 leaves 91_000 >= 85_000.
    // Should emit stillAboveThreshold=true, nextMethod="remote", and cascade to compact().
    const resCascade = await sessions.compactSessionByOrder(created.id, undefined, {
      automatic: true,
      contextTokens: 95_000,
      contextWindow: 100_000,
      thresholdPercent: 85,
    });
    expect(resCascade.method).toBe("remote");
    expect(resCascade.cascadedFromShake).toBe(true);
    expect(resCascade.shakenFreedTokens).toBe(4000);
    expect(stub.compactCalls).toBe(1);
    expect(shakenEvents.length).toBe(2);
    expect(shakenEvents[1]?.automatic).toBe(true);
    expect(shakenEvents[1]?.stillAboveThreshold).toBe(true);
    expect(shakenEvents[1]?.nextMethod).toBe("remote");
    expect(compactedEvents.length).toBe(1);
    expect(compactedEvents[0]?.automatic).toBe(true);

    await sessions.disposeAll();
  });

  const MODEL_SWITCH_LARGE = {
    id: "large-model",
    name: "Large Model",
    provider: "stub",
    contextWindow: 200_000,
  } as const;
  const MODEL_SWITCH_SMALL = {
    id: "small-model",
    name: "Small Model",
    provider: "stub",
    contextWindow: 50_000,
  } as const;

  function setupModelSwitchHarness(opts?: { readonly compactFails?: boolean }) {
    const kernel = createKernel();
    const store = createMemoryStore();
    const stub = createStubRuntime({
      models: [MODEL_SWITCH_LARGE, MODEL_SWITCH_SMALL],
      ...(opts?.compactFails ? { compactFails: true } : {}),
    });
    kernel.services.register("runtime", stub.runtime);
    kernel.services.register("store", store);
    const configStore = new MiraConfigStore(makeTempConfigPath());
    configStore.update((cfg) => ({
      ...cfg,
      compaction: { ...cfg.compaction, methodOrder: ["remote"] },
    }));
    new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    return { stub, sessions };
  }

  it("switching to a smaller context window compacts before sending when above threshold", async () => {
    const { stub, sessions } = setupModelSwitchHarness();
    const created = await sessions.createSession({
      cwd: process.cwd(),
      model: { provider: "stub", id: MODEL_SWITCH_LARGE.id },
    });

    stub.setPromptHandler(async function* () {
      yield {
        type: "usage",
        tokens: { inputTokens: 90_000, outputTokens: 1_000 },
      };
      yield { type: "text.delta", text: "ok" };
      yield { type: "turn.end", reason: "done" };
    });
    await sessions.prompt(created.id, { text: "first" });
    expect(stub.compactCalls).toBe(0);

    const compactCallsAtPrompt: number[] = [];
    stub.setPromptHandler(async function* () {
      compactCallsAtPrompt.push(stub.compactCalls);
      yield { type: "text.delta", text: "done" };
      yield { type: "turn.end", reason: "done" };
    });
    await sessions.setModel(created.id, {
      provider: "stub",
      id: MODEL_SWITCH_SMALL.id,
    });
    await sessions.prompt(created.id, { text: "after switch" });

    expect(compactCallsAtPrompt).toEqual([1]);
    expect(stub.compactCalls).toBe(1);
    expect(stub.promptTexts[stub.promptTexts.length - 1]).toBe("after switch");

    await sessions.disposeAll();
  });

  it("switching to a larger window or staying below threshold skips pre-send compaction", async () => {
    // Small -> large: 25k / 50k = 50% (< 60% default) before switch, 25k / 200k = 12.5% after switch.
    {
      const { stub, sessions } = setupModelSwitchHarness();
      const created = await sessions.createSession({
        cwd: process.cwd(),
        model: { provider: "stub", id: MODEL_SWITCH_SMALL.id },
      });
      stub.setPromptHandler(async function* () {
        yield { type: "usage", tokens: { inputTokens: 25_000, outputTokens: 0 } };
        yield { type: "turn.end", reason: "done" };
      });
      await sessions.prompt(created.id, { text: "first" });
      expect(stub.compactCalls).toBe(0);

      const compactCallsAtPrompt: number[] = [];
      stub.setPromptHandler(async function* () {
        compactCallsAtPrompt.push(stub.compactCalls);
        yield { type: "turn.end", reason: "done" };
      });
      await sessions.setModel(created.id, {
        provider: "stub",
        id: MODEL_SWITCH_LARGE.id,
      });
      await sessions.prompt(created.id, { text: "after switch" });
      expect(compactCallsAtPrompt).toEqual([0]);
      await sessions.disposeAll();
    }

    // Large -> small but below threshold: 20k / 50k = 40%.
    {
      const { stub, sessions } = setupModelSwitchHarness();
      const created = await sessions.createSession({
        cwd: process.cwd(),
        model: { provider: "stub", id: MODEL_SWITCH_LARGE.id },
      });
      stub.setPromptHandler(async function* () {
        yield { type: "usage", tokens: { inputTokens: 20_000, outputTokens: 0 } };
        yield { type: "turn.end", reason: "done" };
      });
      await sessions.prompt(created.id, { text: "first" });
      expect(stub.compactCalls).toBe(0);

      const compactCallsAtPrompt: number[] = [];
      stub.setPromptHandler(async function* () {
        compactCallsAtPrompt.push(stub.compactCalls);
        yield { type: "turn.end", reason: "done" };
      });
      await sessions.setModel(created.id, {
        provider: "stub",
        id: MODEL_SWITCH_SMALL.id,
      });
      await sessions.prompt(created.id, { text: "after switch" });
      expect(compactCallsAtPrompt).toEqual([0]);
      await sessions.disposeAll();
    }
  });

  it("a failed pre-send compaction does not block sending or retry on the next turn", async () => {
    const { stub, sessions } = setupModelSwitchHarness({ compactFails: true });
    const created = await sessions.createSession({
      cwd: process.cwd(),
      model: { provider: "stub", id: MODEL_SWITCH_LARGE.id },
    });
    stub.setPromptHandler(async function* () {
      yield { type: "usage", tokens: { inputTokens: 90_000, outputTokens: 0 } };
      yield { type: "turn.end", reason: "done" };
    });
    await sessions.prompt(created.id, { text: "first" });
    expect(stub.compactCalls).toBe(0);

    const compactCallsAtPrompt: number[] = [];
    stub.setPromptHandler(async function* () {
      compactCallsAtPrompt.push(stub.compactCalls);
      yield { type: "text.delta", text: "ok" };
      yield { type: "turn.end", reason: "done" };
    });
    await sessions.setModel(created.id, {
      provider: "stub",
      id: MODEL_SWITCH_SMALL.id,
    });
    await sessions.prompt(created.id, { text: "still sent" });

    expect(compactCallsAtPrompt).toEqual([1]);
    expect(stub.compactCalls).toBe(1);
    expect(stub.promptTexts).toContain("still sent");

    await sessions.prompt(created.id, { text: "next turn" });
    expect(stub.compactCalls).toBe(1);

    await sessions.disposeAll();
  });

  it("formatBashInlineOutput keeps short output intact and truncates+spills large output", () => {
    const tmpSpillDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-bash-spill-"));
    tempDirs.push(tmpSpillDir);

    const shortRes = formatBashInlineOutput("hello world\nline 2", {
      sessionId: "sess-1",
      jobId: "job-1",
      spillDir: tmpSpillDir,
    });
    expect(shortRes.truncated).toBe(false);
    expect(shortRes.spillPath).toBeUndefined();
    expect(shortRes.text).toBe("hello world\nline 2");

    const lines = Array.from({ length: 600 }, (_, i) => `line-${i}: ${"x".repeat(40)}`);
    const largeOutput = lines.join("\n");
    const longRes = formatBashInlineOutput(largeOutput, {
      sessionId: "sess-1",
      jobId: "job-2",
      spillDir: tmpSpillDir,
    });
    expect(longRes.truncated).toBe(true);
    expect(longRes.spillPath).toBeTruthy();
    expect(longRes.text).toContain("line-0:");
    expect(longRes.text).toContain("line-599:");
    expect(longRes.text).toContain("output truncated");
    expect(longRes.text).toContain(longRes.spillPath!);
    expect(longRes.text.length).toBeLessThan(largeOutput.length);
    expect(fs.readFileSync(longRes.spillPath!, "utf8")).toBe(largeOutput);
  });
});
