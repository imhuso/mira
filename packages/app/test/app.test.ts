import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
} from "@mira/runtime-api";
import type { PromptHistoryRecord, Store } from "@mira/store-api";
import type { UiEvent } from "@mira/ui-api";
import { describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  ModelService,
  SessionService,
} from "../src/index.ts";

function createMockRuntime(eventsToEmit: RuntimeEvent[]): {
  runtime: AgentRuntime;
  abortSpy: ReturnType<typeof vi.fn>;
  disposeSpy: ReturnType<typeof vi.fn>;
} {
  const abortSpy = vi.fn(async () => {});
  const disposeSpy = vi.fn(async () => {});
  let seq = 0;

  const runtime: AgentRuntime = {
    id: "mock",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: true,
      approvalCallback: true,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(_opts: SessionOptions): Promise<RuntimeSession> {
      const sessionId = `mock-${++seq}`;
      return {
        ref: { runtimeId: "mock", sessionId },
        async *prompt() {
          for (const ev of eventsToEmit) {
            yield ev;
          }
        },
        abort: abortSpy,
        async setModel() {},
        async respond() {},
        dispose: disposeSpy,
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [{ id: "m1", name: "Mock Model 1" }];
    },
    supportedApis() {
      return [];
    },
  };

  return { runtime, abortSpy, disposeSpy };
}

describe("@mira/app", () => {
  it("records the model selected for each turn on its user prompt event", async () => {
    const kernel = createKernel();
    const { runtime } = createMockRuntime([{ type: "turn.end", reason: "done" }]);
    kernel.services.register("runtime", runtime);
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });
    const models: unknown[] = [];
    router.subscribeEvents((ev) => {
      if (ev.topic === "session.user_prompt") models.push((ev.payload as { model?: unknown }).model);
    });

    const first = { provider: "mock", id: "mock-1" };
    const second = { provider: "mock", id: "mock-2" };
    const session = await sessions.createSession({ cwd: "/tmp/turn-model", model: first });
    await sessions.prompt(session.id, { text: "one" });
    await sessions.setModel(session.id, second);
    await sessions.prompt(session.id, { text: "two" });

    expect(models).toEqual([first, second]);
    await kernel.dispose();
  });

  it("orchestrates session lifecycle and streams events through kernel event bus", async () => {
    const kernel = createKernel();
    const { runtime, abortSpy, disposeSpy } = createMockRuntime([
      { type: "thinking.delta", text: "hmm" },
      { type: "text.delta", text: "done!" },
      { type: "turn.end", reason: "done" },
    ]);
    kernel.services.register("runtime", runtime);

    const router = new CoreRpcRouter(kernel, new SessionService(kernel));
    const received: UiEvent[] = [];
    const unsub = router.subscribeEvents((ev) => received.push(ev));

    const infoRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "core.info",
    });
    expect(infoRes && "result" in infoRes).toBe(true);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });

    const createRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "session.create",
      params: { cwd: "/tmp/project", model: { provider: "mock", id: "mock-1" } },
    });
    expect(createRes && "result" in createRes).toBe(true);
    const session = (createRes as { result: { id: string } }).result;
    expect(session.id).toBe("mock-1");

    const promptRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 3,
      method: "session.prompt",
      params: { sessionId: session.id, text: "hello", wait: true },
    });
    expect(promptRes).toEqual({ jsonrpc: "2.0", id: 3, result: { ok: true } });

    const sessionEvents = received.filter((e) => e.topic === "session.event");
    expect(sessionEvents).toHaveLength(3);

    await router.handleRaw({
      jsonrpc: "2.0",
      id: 4,
      method: "session.abort",
      params: { sessionId: session.id },
    });
    expect(abortSpy).toHaveBeenCalledTimes(1);

    await router.handleRaw({
      jsonrpc: "2.0",
      id: 5,
      method: "session.dispose",
      params: { sessionId: session.id },
    });
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(router.sessions.listSessions()).toEqual([]);

    unsub();
    await kernel.dispose();
  });

  it("returns JSON-RPC errors for invalid method or missing params", async () => {
    const kernel = createKernel();
    const router = new CoreRpcRouter(kernel);

    const unknownRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: "a",
      method: "no.such.method",
    });
    expect(unknownRes && "error" in unknownRes && unknownRes.error.code).toBe(-32601);

    const badParams = await router.handleRaw({
      jsonrpc: "2.0",
      id: "b",
      method: "session.create",
      params: {},
    });
    expect(badParams && "error" in badParams && badParams.error.code).toBe(-32602);

    // Array raw request -> -32600
    const arrayReq = await router.handleRaw([]);
    expect(arrayReq && "error" in arrayReq && arrayReq.error.code).toBe(-32600);

    // Invalid id type -> -32600 (not silently treated as notification)
    const badId = await router.handleRaw({
      jsonrpc: "2.0",
      id: { bad: true },
      method: "core.info",
    });
    expect(badId && "error" in badId && badId.error.code).toBe(-32600);

    // Non-object params -> -32602 (not silently converted to {})
    const arrayParams = await router.handleRaw({
      jsonrpc: "2.0",
      id: "c",
      method: "core.info",
      params: ["not", "object"],
    });
    expect(arrayParams && "error" in arrayParams && arrayParams.error.code).toBe(-32602);
  });

  it("synchronously rejects session.prompt when session is missing or busy (P0 #5)", async () => {
    const kernel = createKernel();
    let releaseTurn!: () => void;
    const turnBlocker = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    const runtime: AgentRuntime = {
      id: "slow",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      async createSession(): Promise<RuntimeSession> {
        return {
          ref: { runtimeId: "slow", sessionId: "s-busy" },
          async *prompt() {
            await turnBlocker;
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {
            releaseTurn();
          },
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      async listModels() {
        return [];
      },
      supportedApis() {
        return [];
      },
    };
    kernel.services.register("runtime", runtime);
    const router = new CoreRpcRouter(kernel);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });

    // Missing session returns error immediately even without wait:true
    const missingRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "session.prompt",
      params: { sessionId: "does-not-exist", text: "hi" },
    });
    expect(missingRes && "error" in missingRes).toBe(true);
    if (missingRes && "error" in missingRes) {
      expect(missingRes.error.code).toBe(-32001);
      expect((missingRes.error.data as { code?: string })?.code).toBe("SESSION_NOT_FOUND");
    }

    await router.handleRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "session.create",
      params: { cwd: "/tmp", model: { provider: "mock", id: "mock-1" } },
    });

    // First prompt (non-wait) is accepted
    const first = await router.handleRaw({
      jsonrpc: "2.0",
      id: 3,
      method: "session.prompt",
      params: { sessionId: "s-busy", text: "first" },
    });
    expect(first).toEqual({ jsonrpc: "2.0", id: 3, result: { accepted: true } });

    // Second concurrent prompt is rejected synchronously with SESSION_BUSY
    const second = await router.handleRaw({
      jsonrpc: "2.0",
      id: 4,
      method: "session.prompt",
      params: { sessionId: "s-busy", text: "second" },
    });
    expect(second && "error" in second).toBe(true);
    if (second && "error" in second) {
      expect(second.error.code).toBe(-32002);
      expect((second.error.data as { code?: string })?.code).toBe("SESSION_BUSY");
    }

    releaseTurn();
    await router.sessions.disposeAll();
  });

  it("aborts active turn, stops emitting events, removes failed dispose, and settles disposeAll (P0 #6)", async () => {
    const kernel = createKernel();
    let aborted = false;
    let releaseYield!: () => void;
    const yieldGate = new Promise<void>((r) => {
      releaseYield = r;
    });
    let sessionSeq = 0;

    const runtime: AgentRuntime = {
      id: "flaky-dispose",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      async createSession(): Promise<RuntimeSession> {
        const id = `s-${++sessionSeq}`;
        return {
          ref: { runtimeId: "flaky-dispose", sessionId: id },
          async *prompt() {
            yield { type: "text.delta", text: "before-dispose" };
            await yieldGate;
            yield { type: "text.delta", text: "after-dispose-should-not-emit" };
          },
          async abort() {
            aborted = true;
            releaseYield();
          },
          async setModel() {},
          async respond() {},
          async dispose() {
            if (id === "s-1") {
              throw new Error("dispose exploded");
            }
          },
        };
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      async listModels() {
        return [];
      },
      supportedApis() {
        return [];
      },
    };

    kernel.services.register("runtime", runtime);
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions);

    const streamedTexts: string[] = [];
    router.subscribeEvents((ev) => {
      if (ev.topic === "session.event") {
        const p = ev.payload as { event: RuntimeEvent };
        if (p.event.type === "text.delta") {
          streamedTexts.push(p.event.text);
        }
      }
    });

    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });
    await sessions.createSession({ cwd: "/tmp/1", model: { provider: "mock", id: "mock-1" } });
    await sessions.createSession({ cwd: "/tmp/2" });

    // Start turn on s-1
    const turn = sessions.beginPrompt("s-1", { text: "go" });
    // Wait a tick for first delta
    await new Promise((r) => setTimeout(r, 10));

    // disposeAll should abort s-1, swallow/settle s-1 dispose error, and still dispose s-2
    await sessions.disposeAll();
    await turn.catch(() => {});

    expect(aborted).toBe(true);
    expect(sessions.listSessions()).toEqual([]);
    expect(streamedTexts).not.toContain("after-dispose-should-not-emit");
  });

  it("rejects session.respond when runtime does not support approvalCallback (P0 #7)", async () => {
    const kernel = createKernel();
    const { runtime } = createMockRuntime([]);
    const noApprovalRuntime: AgentRuntime = {
      ...runtime,
      capabilities: () => ({
        ...runtime.capabilities(),
        approvalCallback: false,
      }),
    };
    kernel.services.register("runtime", noApprovalRuntime);
    const router = new CoreRpcRouter(kernel);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });

    await router.handleRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "session.create",
      params: { cwd: "/tmp", model: { provider: "mock", id: "mock-1" } },
    });

    const res = await router.handleRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "session.respond",
      params: {
        sessionId: "mock-1",
        requestId: "req-1",
        decision: { kind: "allow", scope: "once" },
      },
    });
    expect(res && "error" in res).toBe(true);
    if (res && "error" in res) {
      expect(res.error.code).toBe(-32004);
      expect((res.error.data as { code?: string })?.code).toBe("CAPABILITY_UNSUPPORTED");
    }
  });

  it("forwards mcpServers, metadata, attachments and isolates subscriber errors", async () => {
    const kernel = createKernel();
    let capturedOpts: SessionOptions | undefined;
    let capturedInput: unknown;

    const runtime: AgentRuntime = {
      id: "capture",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: true,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      async createSession(opts): Promise<RuntimeSession> {
        capturedOpts = opts;
        return {
          ref: { runtimeId: "capture", sessionId: "cap-1" },
          async *prompt(input) {
            capturedInput = input;
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      async listModels() {
        return [];
      },
      supportedApis() {
        return [];
      },
    };
    kernel.services.register("runtime", runtime);
    const router = new CoreRpcRouter(kernel);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });

    const goodEvents: UiEvent[] = [];
    router.subscribeEvents(() => {
      throw new Error("bad subscriber");
    });
    router.subscribeEvents((ev) => goodEvents.push(ev));

    await router.handleRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "session.create",
      params: {
        cwd: "/tmp",
        model: { provider: "mock", id: "mock-1" },
        mcpServers: [{ name: "fs", command: "mcp-fs", args: ["--ro"] }],
        metadata: { teamId: "t1" },
      },
    });
    expect(capturedOpts?.mcpServers).toEqual([
      { name: "fs", command: "mcp-fs", args: ["--ro"] },
    ]);
    expect(capturedOpts?.metadata).toEqual({ teamId: "t1" });

    await router.handleRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "session.prompt",
      params: {
        sessionId: "cap-1",
        text: "check",
        attachments: [{ type: "file", path: "README.md" }],
        wait: true,
      },
    });
    // Core attaches structured runtime turnContext on every prompt.
    expect(capturedInput).toMatchObject({
      text: "check",
      attachments: [{ type: "file", path: "README.md" }],
      turnContext: expect.any(Object),
    });
    expect(goodEvents.length).toBeGreaterThan(0);
  });

  it("exposes commands.list and dispatches plugin-contributed commands", async () => {
    const { definePlugin } = await import("@mira/kernel");
    const { COMMAND_CONTRIBUTION_POINT } = await import("@mira/ui-api");

    const kernel = createKernel();
    const router = new CoreRpcRouter(kernel);

    const listRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "commands.list",
    });
    expect(listRes && "result" in listRes).toBe(true);
    const cmds = (listRes as { result: Array<{ id: string }> }).result;
    expect(cmds.map((c) => c.id)).toContain("session.create");
    expect(cmds.map((c) => c.id)).toContain("commands.list");

    kernel.register(
      definePlugin({
        id: "demo-cmd-plugin",
        builtin: true,
        api: "^1",
        apply(ctx) {
          ctx.contribute(COMMAND_CONTRIBUTION_POINT, {
            id: "demo.echo",
            domain: "demo",
            action: "echo",
            description: "Echo input message",
            positionalArgs: ["msg"],
            inputSchema: {
              type: "object",
              required: ["msg"],
              properties: { msg: { type: "string" } },
            },
            handler: (input: Record<string, unknown>) => ({ echoed: input.msg }),
          });
        },
      }),
    );
    await kernel.reconcile();

    expect(router.commands.has("demo.echo")).toBe(true);
    const echoRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "demo.echo",
      params: { msg: "hi-plugin" },
    });
    expect(echoRes).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { echoed: "hi-plugin" },
    });

    await kernel.dispose();
    expect(router.commands.has("demo.echo")).toBe(false);
  });

  it("synchronously rejects session.prompt when no model is configured and emits turn.end error on post-accept failure", async () => {
    const kernel = createKernel();
    const router = new CoreRpcRouter(kernel);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      recordRecentModel: () => {},
    });
    let shouldThrowPrompt = false;
    const runtime: AgentRuntime = {
      id: "fake",
      capabilities: () => ({
        streaming: true,
        toolCalls: false,
        reasoning: false,
        thinkingStream: false,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
        sessionResume: false,
        approvalCallback: false,
        subagents: false,
      }),
      async createSession(): Promise<RuntimeSession> {
        return {
          ref: { runtimeId: "fake", sessionId: "s-no-model" },
          prompt() {
            if (shouldThrowPrompt) {
              throw new Error("network error: ECONNREFUSED");
            }
            return (async function* () {
              yield { type: "turn.end", reason: "done" } satisfies RuntimeEvent;
            })();
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async listModels() {
        return [{ provider: "openai", id: "gpt-4o", name: "GPT-4o" }];
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      supportedApis() {
        return [];
      },
    };
    kernel.services.register("runtime", runtime);

    await router.handleRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "session.create",
      params: { cwd: "/tmp/no-model" },
    });

    const noModelRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "session.prompt",
      params: { sessionId: "s-no-model", text: "hello" },
    });
    expect(noModelRes).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: -32004,
        message: "没有可用模型，请在设置→模型里添加",
      },
    });

    // Now create a session with a model, and simulate runtime prompt throwing after acceptance
    shouldThrowPrompt = true;
    const sessionEvents: unknown[] = [];
    kernel.events.on("session.event", (payload) => {
      sessionEvents.push(payload);
    });

    await router.handleRaw({
      jsonrpc: "2.0",
      id: 3,
      method: "session.create",
      params: {
        cwd: "/tmp/with-model",
        model: { provider: "openai", id: "gpt-4o" },
      },
    });
    const acceptedRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 4,
      method: "session.prompt",
      params: { sessionId: "s-no-model", text: "hello" },
    });
    // Note: fake runtime always returns sessionId "s-no-model", so sessionId is "s-no-model"
    expect(acceptedRes).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { accepted: true },
    });

    await vi.waitFor(
      () => {
        expect(sessionEvents).toContainEqual({
          sessionId: "s-no-model",
          event: {
            type: "turn.end",
            reason: "error",
            error: "network error: ECONNREFUSED",
          },
        });
      },
      { timeout: 2_000, interval: 15 },
    );

    await kernel.dispose();
  });

  it("resolves configured default tier model automatically on session.create and session.prompt retry", async () => {
    const kernel = createKernel();
    const setModelSpy = vi.fn(async () => {});
    const createdOpts: SessionOptions[] = [];
    let defaultTierConfigured = true;

    const runtime: AgentRuntime = {
      id: "fake",
      capabilities: () => ({
        modelProviders: false,
        modelSwitching: true,
        mcp: false,
        thinkingStream: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
        sessionResume: false,
        approvalCallback: false,
        subagents: false,
      }),
      async createSession(opts: SessionOptions): Promise<RuntimeSession> {
        createdOpts.push(opts);
        const id = `s-auto-${createdOpts.length}`;
        return {
          ref: { runtimeId: "fake", sessionId: id },
          async *prompt() {
            yield { type: "text.delta", text: "ok" };
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          setModel: setModelSpy,
          async respond() {},
          async dispose() {},
        };
      },
      async listModels() {
        return [{ provider: "openai", id: "gpt-4o", name: "GPT-4o" }];
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      supportedApis() {
        return [];
      },
    };
    kernel.services.register("runtime", runtime);

    const router = new CoreRpcRouter(kernel);
    const modelSvc = kernel.services.tryGet("models") as Record<string, unknown>;
    Object.assign(modelSvc, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
      getTiers: async () =>
        defaultTierConfigured
          ? [
              {
                tier: "default",
                configured: "openai/gpt-4o",
                available: true,
                status: "ok",
                model: { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
              },
            ]
          : [{ tier: "default", available: false, status: "unconfigured" }],
    });

    // 1. Auto mode on createSession picks configured default tier
    const createRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "session.create",
      params: { cwd: "/tmp/auto" },
    });
    expect(createRes && "result" in createRes).toBe(true);
    expect((createRes as { result: { model?: unknown } }).result.model).toEqual({
      provider: "openai",
      id: "gpt-4o",
    });
    expect(createdOpts[0]?.model).toEqual({ provider: "openai", id: "gpt-4o" });

    // 2. Session created before default tier was configured gets bound on prompt retry
    defaultTierConfigured = false;
    const emptyCreateRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "session.create",
      params: { cwd: "/tmp/empty" },
    });
    const emptyId = (emptyCreateRes as { result: { id: string } }).result.id;
    expect((emptyCreateRes as { result: { model?: unknown } }).result.model).toBeUndefined();

    // User configures default tier and retries prompt
    defaultTierConfigured = true;
    const retryPromptRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 3,
      method: "session.prompt",
      params: { sessionId: emptyId, text: "hello", wait: true },
    });
    expect(retryPromptRes).toEqual({ jsonrpc: "2.0", id: 3, result: { ok: true } });
    expect(setModelSpy).toHaveBeenCalledWith({ provider: "openai", id: "gpt-4o" });

    await kernel.dispose();
  });

  it("archives and unarchives sessions while filtering archived sessions from session.list by default", async () => {
    const kernel = createKernel();
    const { runtime } = createMockRuntime([{ type: "turn.end", reason: "done" }]);
    kernel.services.register("runtime", runtime);
    const router = new CoreRpcRouter(kernel);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });

    const created = (await router.dispatch("session.create", {
      cwd: "/tmp/arch",
      model: { provider: "mock", id: "m1" },
    })) as { id: string; archived?: boolean };
    expect(created.archived).toBeUndefined();

    // Archive hides from default session.list, but remains visible with includeArchived: true
    const archived = (await router.dispatch("session.archive", {
      sessionId: created.id,
    })) as { id: string; archived?: boolean; archivedAt?: number };
    expect(archived.archived).toBe(true);
    expect(typeof archived.archivedAt).toBe("number");

    const defaultList = (await router.dispatch("session.list", {})) as unknown[];
    expect(defaultList).toEqual([]);

    const allList = (await router.dispatch("session.list", {
      includeArchived: true,
    })) as { id: string; archived?: boolean }[];
    expect(allList).toHaveLength(1);
    expect(allList[0]?.archived).toBe(true);

    // Unarchive restores it to default session.list
    const restored = (await router.dispatch("session.unarchive", {
      sessionId: created.id,
    })) as { id: string; archived?: boolean };
    expect(restored.archived).toBeUndefined();

    // Update title & pinned annotations via session.update
    const updated = (await router.dispatch("session.update", {
      sessionId: created.id,
      title: "Agent 消息流程确认",
      pinned: true,
    })) as { id: string; title?: string; pinned?: boolean };
    expect(updated.title).toBe("Agent 消息流程确认");
    expect(updated.pinned).toBe(true);

    const afterRestoreList = (await router.dispatch("session.list", {})) as {
      id: string;
      title?: string;
      pinned?: boolean;
    }[];
    expect(afterRestoreList.map((s) => s.id)).toEqual([created.id]);
    expect(afterRestoreList[0]?.title).toBe("Agent 消息流程确认");
    expect(afterRestoreList[0]?.pinned).toBe(true);

    // Child sessions cascade archive & unarchive with their parent session
    const child = (await router.dispatch("session.create", {
      cwd: "/tmp/arch",
      model: { provider: "mock", id: "m1" },
      metadata: { parentSessionId: created.id },
    })) as { id: string; archived?: boolean };
    const archivedParent = (await router.dispatch("session.archive", {
      sessionId: created.id,
    })) as { id: string; archived?: boolean };
    expect(archivedParent.archived).toBe(true);
    const archivedChild = (await router.dispatch("session.get", {
      sessionId: child.id,
    })) as { id: string; archived?: boolean };
    expect(archivedChild.archived).toBe(true);
    expect((await router.dispatch("session.list", {})) as unknown[]).toEqual([]);

    const unarchivedParent = (await router.dispatch("session.unarchive", {
      sessionId: created.id,
    })) as { id: string; archived?: boolean };
    expect(unarchivedParent.archived).toBeUndefined();
    const unarchivedChild = (await router.dispatch("session.get", {
      sessionId: child.id,
    })) as { id: string; archived?: boolean };
    expect(unarchivedChild.archived).toBeUndefined();

    await kernel.dispose();
  });

  it("supports config.get/set (permissionMode sync), session.setPermissionMode, plugin.*, and secret.* commands", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const { definePlugin } = await import("@mira/kernel");
    const { InMemorySecretBackend, MiraConfigStore, ModelService, createSecretService } =
      await import("../src/index.ts");

    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "mira-cfg-rpc-"));
    try {
      const kernel = createKernel();
      const { runtime } = createMockRuntime([{ type: "turn.end", reason: "done" }]);
      kernel.services.register("runtime", runtime);

      const demoPlugin = definePlugin({
        id: "demo-configurable",
        builtin: true,
        name: "Demo Configurable",
        api: "^1.0.0",
        apply() {},
      });
      const essentialPlugin = definePlugin({
        id: "core-essential",
        builtin: true,
        api: "^1.0.0",
        essential: true,
        apply() {},
      });
      kernel.registerAll([demoPlugin, essentialPlugin]);
      await kernel.reconcile();

      const configStore = new MiraConfigStore(pathMod.join(tmpDir, "config.yml"));
      const secrets = createSecretService({ backend: new InMemorySecretBackend() });
      const models = new ModelService(kernel, { configStore, secrets });
      const router = new CoreRpcRouter(kernel, undefined, models, undefined, {
        pluginsConfigPath: pathMod.join(tmpDir, "plugins.yml"),
      });

      // Default permissionMode is "default", inherited by newly created sessions.
      expect(await router.dispatch("config.get", { key: "permissionMode" })).toEqual({
        key: "permissionMode",
        value: "default",
      });

      const sess1 = (await router.dispatch("session.create", {
        cwd: tmpDir,
      })) as { id: string; permissionMode: string; permissionSource: string };
      expect(sess1.permissionMode).toBe("default");
      expect(sess1.permissionSource).toBe("settings");

      // Updating global permissionMode updates sessions with permissionSource === "settings".
      await router.dispatch("config.set", {
        key: "permissionMode",
        value: "turbo",
      });
      const sess1AfterGlobal = (await router.dispatch("session.get", {
        sessionId: sess1.id,
      })) as { permissionMode: string; permissionSource: string };
      expect(sess1AfterGlobal.permissionMode).toBe("turbo");
      expect(sess1AfterGlobal.permissionSource).toBe("settings");

      // Overriding on the session pins permissionSource to "session".
      const overridden = (await router.dispatch("session.setPermissionMode", {
        sessionId: sess1.id,
        mode: "review",
      })) as { permissionMode: string; permissionSource: string };
      expect(overridden.permissionMode).toBe("review");
      expect(overridden.permissionSource).toBe("session");

      // Plugin list, settings validation, masking, and essential guard.
      const plugins = (await router.dispatch("plugin.list", {})) as Array<{
        id: string;
        state: string;
      }>;
      expect(plugins.some((p) => p.id === "demo-configurable" && p.state === "active")).toBe(
        true,
      );

      await expect(
        router.dispatch("plugin.disable", { id: "core-essential" }),
      ).rejects.toMatchObject({ code: "PLUGIN_ESSENTIAL" });

      const disabledDemo = (await router.dispatch("plugin.disable", {
        id: "demo-configurable",
      })) as { enabled: boolean; state: string };
      expect(disabledDemo.enabled).toBe(false);
      expect(disabledDemo.state).toBe("disposed");

      const reenabledDemo = (await router.dispatch("plugin.enable", {
        id: "demo-configurable",
      })) as { enabled: boolean; state: string };
      expect(reenabledDemo.enabled).toBe(true);
      expect(reenabledDemo.state).toBe("active");

      const settingsSnap = (await router.dispatch("plugin.settings.get", {
        id: "demo-configurable",
      })) as { id: string; schema: Record<string, unknown> };
      expect(settingsSnap.id).toBe("demo-configurable");

      // Secret commands never echo secret plaintext.
      const setSecret = await router.dispatch("secret.set", {
        id: "demo-key",
        value: "sk-secret-123",
      });
      expect(setSecret).toEqual({ ok: true, id: "demo-key" });
      expect(await router.dispatch("secret.list", {})).toEqual({
        ids: ["demo-key"],
      });
      await router.dispatch("secret.delete", { id: "demo-key" });
      expect(await router.dispatch("secret.list", {})).toEqual({ ids: [] });

      await kernel.dispose();
    } finally {
      fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("defers persisting empty sessions until activity/annotation and prunes legacy empty KV entries on hydrate", async () => {
    const kvMap = new Map<string, unknown>();
    const events: Array<{
      seq: number;
      id: string;
      type: string;
      timestamp: number;
      streamId?: string;
      payload: unknown;
    }> = [];
    let seq = 0;

    const makeStore = () => ({
      kv: {
        get: async <T = unknown>(k: string) => kvMap.get(k) as T | undefined,
        set: async (k: string, v: unknown) => {
          kvMap.set(k, v);
        },
        delete: async (k: string) => kvMap.delete(k),
        list: async (prefix?: string) =>
          [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix)),
      },
      events: {
        append: async (ev: {
          type: string;
          streamId?: string;
          payload: unknown;
        }) => {
          const row = {
            seq: ++seq,
            id: `ev-${seq}`,
            type: ev.type,
            timestamp: Date.now(),
            ...(ev.streamId ? { streamId: ev.streamId } : {}),
            payload: ev.payload,
          };
          events.push(row);
          return row;
        },
        read: async (q?: {
          streamId?: string;
          type?: string;
          limit?: number;
        }) => {
          const filtered = events.filter(
            (r) =>
              (!q?.streamId || r.streamId === q.streamId) &&
              (!q?.type || r.type === q.type),
          );
          return q?.limit ? filtered.slice(0, q.limit) : filtered;
        },
        deleteFromSeq: async (streamId: string, fromSeq: number) => {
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
      close: async () => {},
    });

    const kernel1 = createKernel();
    const { runtime } = createMockRuntime([
      { type: "text.delta", text: "ok" },
      { type: "turn.end", reason: "done" },
    ]);
    kernel1.services.register("store", makeStore());
    kernel1.services.register("runtime", runtime);
    const sessions1 = new SessionService(kernel1);

    // 1. Creating empty sessions does NOT write to SQLite KV before any prompt or annotation
    const emptyA = await sessions1.createSession({
      cwd: "/tmp/proj",
      model: { provider: "mock", id: "m1" },
    });
    const emptyB = await sessions1.createSession({
      cwd: "/tmp/proj",
      model: { provider: "mock", id: "m1" },
    });
    expect(kvMap.has(`session:${emptyA.id}`)).toBe(false);
    expect(kvMap.has(`session:${emptyB.id}`)).toBe(false);

    // 2. Sending a prompt materializes and persists emptyA with derived title
    await sessions1.prompt(emptyA.id, { text: "implement login" });
    expect(kvMap.has(`session:${emptyA.id}`)).toBe(true);
    expect(
      (kvMap.get(`session:${emptyA.id}`) as { title?: string })?.title,
    ).toBe("implement login");

    // 3. Rolling back Turn 0 clears auto-generated title and removes empty KV entry
    await sessions1.rollbackSession(emptyA.id, { turnIndex: 0 });
    expect(sessions1.getSession(emptyA.id)?.title).toBeUndefined();
    expect(kvMap.has(`session:${emptyA.id}`)).toBe(false);

    // Re-prompting after Turn 0 rollback derives fresh title from edited prompt
    await sessions1.prompt(emptyA.id, { text: "implement oauth instead" });
    expect(sessions1.getSession(emptyA.id)?.title).toBe(
      "implement oauth instead",
    );
    expect(kvMap.has(`session:${emptyA.id}`)).toBe(true);

    // 4. Seed legacy empty orphan session in KV, plus a pinned empty session
    kvMap.set("session:legacy-orphan", {
      id: "legacy-orphan",
      runtimeId: "mock",
      cwd: "/tmp/proj",
      status: "idle",
      permissionMode: "default",
      permissionSource: "settings",
      createdAt: 100,
    });
    kvMap.set("session:pinned-keep", {
      id: "pinned-keep",
      runtimeId: "mock",
      cwd: "/tmp/proj",
      status: "idle",
      permissionMode: "default",
      permissionSource: "settings",
      createdAt: 200,
      pinned: true,
    });

    await kernel1.dispose();

    // 5. Hydrating on next boot prunes legacy-orphan while preserving prompted & pinned sessions
    const kernel2 = createKernel();
    kernel2.services.register("store", makeStore());
    kernel2.services.register("runtime", runtime);
    const sessions2 = new SessionService(kernel2);
    await sessions2.hydrateFromStore();

    expect(kvMap.has("session:legacy-orphan")).toBe(false);
    const restoredIds = sessions2.listSessions().map((s) => s.id);
    expect(restoredIds).toContain(emptyA.id);
    expect(restoredIds).toContain("pinned-keep");
    expect(restoredIds).not.toContain("legacy-orphan");
    expect(restoredIds).not.toContain(emptyB.id);

    await kernel2.dispose();
  });

  it("syncs systemPrompt & defaultCwd via config.get/set and manages workspaces without path-prefix collisions", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const { InMemorySecretBackend, MiraConfigStore, ModelService, createSecretService } =
      await import("../src/index.ts");

    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "mira-parity-"));
    try {
      const kernel = createKernel();
      const capturedPrompts: Array<string | undefined> = [];
      const base = createMockRuntime([{ type: "turn.end", reason: "done" }]);
      const runtime: AgentRuntime = {
        ...base.runtime,
        async createSession(opts: SessionOptions) {
          capturedPrompts.push(opts.systemPrompt);
          return base.runtime.createSession(opts);
        },
      };
      kernel.services.register("runtime", runtime);

      const configStore = new MiraConfigStore(pathMod.join(tmpDir, "config.yml"));
      const secrets = createSecretService({ backend: new InMemorySecretBackend() });
      const models = new ModelService(kernel, { configStore, secrets });
      const router = new CoreRpcRouter(kernel, undefined, models);

      const events: UiEvent[] = [];
      router.subscribeEvents((ev) => events.push(ev));

      await router.dispatch("config.set", {
        key: "systemPrompt",
        value: "Always answer in concise Chinese.",
      });
      await router.dispatch("config.set", {
        key: "defaultCwd",
        value: "/Users/me/Workspace/mira",
      });

      const snap = (await router.dispatch("config.get", {})) as Record<string, unknown>;
      expect(snap.systemPrompt).toBe("Always answer in concise Chinese.");
      expect(snap.defaultCwd).toBe("/Users/me/Workspace/mira");
      expect(
        events.some(
          (e) =>
            e.topic === "config.updated" &&
            (e.payload as { key?: string }).key === "systemPrompt",
        ),
      ).toBe(true);

      // Session created without explicit systemPrompt inherits configured global systemPrompt
      await router.dispatch("session.create", { cwd: tmpDir });
      // Session created with explicit systemPrompt overrides global default
      await router.dispatch("session.create", {
        cwd: tmpDir,
        systemPrompt: "Override prompt",
      });
      expect(capturedPrompts).toHaveLength(2);
      expect(capturedPrompts[0]).toContain("# Tool policy");
      expect(capturedPrompts[0]).toContain("Always answer in concise Chinese.");
      expect(capturedPrompts[1]).toContain("# Tool policy");
      expect(capturedPrompts[1]).toContain("Override prompt");

      // Deep sibling directories share a long prefix; both must coexist without ID collision
      const deepA = "/Users/alice/Workspace/github.com/acme/project-alpha";
      const deepB = "/Users/alice/Workspace/github.com/acme/project-beta";
      const wsA = (await router.dispatch("workspace.add", {
        path: deepA,
      })) as { id: string; name: string; path: string };
      const wsB = (await router.dispatch("workspace.add", {
        path: deepB,
      })) as { id: string; name: string; path: string };
      expect(wsA.id).not.toBe(wsB.id);

      const listed = (await router.dispatch("workspace.list", {})) as Array<{
        id: string;
        name: string;
        path: string;
      }>;
      expect(listed.map((w) => w.path)).toEqual([deepA, deepB]);

      const renamed = (await router.dispatch("workspace.rename", {
        target: deepA,
        name: "Alpha Core",
      })) as { id: string; name: string };
      expect(renamed.name).toBe("Alpha Core");

      const removed = (await router.dispatch("workspace.remove", {
        target: deepB,
      })) as {
        ok: boolean;
        removed: boolean;
        abortedSessions: number;
        abortedSessionIds: string[];
      };
      expect(removed).toMatchObject({
        ok: true,
        removed: true,
        abortedSessions: 0,
        abortedSessionIds: [],
        purgedSessions: 0,
        removedSchedules: 0,
        removedWorktrees: 0,
      });

      const afterRemove = (await router.dispatch("workspace.list", {})) as Array<{
        name: string;
        path: string;
      }>;
      expect(afterRemove).toEqual([
        expect.objectContaining({ path: deepA, name: "Alpha Core" }),
      ]);
      expect(events.some((e) => e.topic === "workspace.updated")).toBe(true);

      await kernel.dispose();
    } finally {
      fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reconciles running sessions on restart with synthetic interrupted events and rebuilds context on fallback", async () => {
    const kvMap = new Map<string, unknown>();
    const storedEvents: Array<{
      seq: number;
      id: string;
      type: string;
      timestamp: number;
      streamId?: string;
      payload: unknown;
    }> = [];
    let seq = 0;
    const store = {
      kv: {
        async get<T>(key: string): Promise<T | undefined> {
          return kvMap.get(key) as T | undefined;
        },
        async set(key: string, value: unknown): Promise<void> {
          kvMap.set(key, value);
        },
        async delete(key: string): Promise<boolean> {
          return kvMap.delete(key);
        },
        async list(prefix?: string): Promise<readonly string[]> {
          return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix));
        },
      },
      events: {
        async append<T>(input: {
          id?: string;
          type: string;
          timestamp?: number;
          streamId?: string;
          payload: T;
        }) {
          const row = {
            seq: ++seq,
            id: input.id ?? `ev-${seq}`,
            type: input.type,
            timestamp: input.timestamp ?? Date.now(),
            ...(input.streamId !== undefined ? { streamId: input.streamId } : {}),
            payload: input.payload,
          };
          storedEvents.push(row);
          return row;
        },
        async read<T>(query?: {
          streamId?: string;
          type?: string;
          afterSeq?: number;
          limit?: number;
        }) {
          let rows = storedEvents.filter((r) => {
            if (query?.streamId !== undefined && r.streamId !== query.streamId) return false;
            if (query?.type !== undefined && r.type !== query.type) return false;
            if (query?.afterSeq !== undefined && r.seq <= query.afterSeq) return false;
            return true;
          });
          if (query?.limit !== undefined && query.limit > 0) {
            rows = rows.slice(0, query.limit);
          }
          return rows as unknown as readonly import("@mira/store-api").StoredEvent<T>[];
        },
        async deleteFromSeq(streamId: string, fromSeqInclusive: number): Promise<number> {
          let removed = 0;
          for (let i = storedEvents.length - 1; i >= 0; i--) {
            if (storedEvents[i]?.streamId === streamId && storedEvents[i]!.seq >= fromSeqInclusive) {
              storedEvents.splice(i, 1);
              removed++;
            }
          }
          return removed;
        },
      },
      async close() {},
    };
    try {
      // Simulate a force-quit mid-turn: summary persisted as "running", partial text + unclosed tool.start in event_log
      await store.kv.set("session:sess-crash", {
        id: "sess-crash",
        runtimeId: "mock",
        cwd: "/tmp/crash-repo",
        status: "running",
        permissionMode: "default",
        permissionSource: "settings",
        thinkingSource: "settings",
        createdAt: 1000,
        title: "Refactor auth",
      });
      await store.events.append({
        type: "session.user_prompt",
        streamId: "sess-crash",
        payload: {
          sessionId: "sess-crash",
          text: "Refactor the auth middleware",
          checkpoint: { turnIndex: 0, cwd: "/tmp/crash-repo", canRestoreFiles: false },
        },
      });
      await store.events.append({
        type: "session.event",
        streamId: "sess-crash",
        payload: {
          sessionId: "sess-crash",
          event: { type: "text.delta", text: "Checking existing auth files..." },
        },
      });
      await store.events.append({
        type: "session.event",
        streamId: "sess-crash",
        payload: {
          sessionId: "sess-crash",
          event: { type: "tool.start", id: "tool-open-1", name: "bash", input: { command: "bun test" } },
        },
      });

      const receivedPrompts: string[] = [];
      const runtime: AgentRuntime = {
        id: "mock",
        capabilities: () => ({
          subagents: false,
          sessionResume: true,
          thinkingStream: false,
          approvalCallback: false,
          mcp: false,
          modelSwitching: false,
          modelProviders: false,
          costTracking: false,
          rewind: "in-place",
          steer: true,
          listModels: false,
          modelSwitchInTurn: false,
          permissionModes: ["default"],
        }),
        async createSession(opts) {
          return {
            ref: { runtimeId: "mock", sessionId: "sess-new-fallback", cwd: opts.cwd },
            async *prompt(input) {
              receivedPrompts.push(input.text);
              yield { type: "text.delta", text: "Resumed cleanly." };
              yield { type: "turn.end", reason: "done" };
            },
            async abort() {},
            async setModel() {},
            async respond() {},
            async dispose() {},
          };
        },
        async resumeSession() {
          throw new Error("disk session missing");
        },
        async listModels() {
          return [];
        },
        supportedApis() {
          return [];
        },
      };

      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      kernel.services.register("store", store);
      const sessions = new SessionService(kernel);
      await sessions.hydrateFromStore();

      const restored = sessions.getSession("sess-crash");
      expect(restored?.status).toBe("idle");
      expect(restored?.interrupted).toBe(true);
      expect(restored?.lastError).toBeUndefined();

      const history = await sessions.getHistory("sess-crash");
      const lastTwo = history.slice(-2).map((row) => (row.payload as { event: RuntimeEvent }).event);
      expect(lastTwo).toEqual([
        {
          type: "tool.end",
          id: "tool-open-1",
          output: null,
          error: "SESSION_INTERRUPTED",
        },
        {
          type: "turn.end",
          reason: "interrupted",
        },
      ]);

      // Continuing the session clears `interrupted` and injects recovered context when runtime fell back to createSession
      await sessions.prompt("sess-crash", { text: "Please continue" });
      expect(sessions.getSession("sess-crash")?.interrupted).toBeUndefined();
      expect(receivedPrompts[0]).toContain("<mira_recovered_context>");
      expect(receivedPrompts[0]).toContain("Refactor the auth middleware");
      expect(receivedPrompts[0]).toContain("Checking existing auth files...");
      expect(receivedPrompts[0]).toContain("Please continue");

      await kernel.dispose();
    } finally {
      await store.close();
    }
  });

  it("workspace.remove aborts running sessions belonging to the removed workspace only", async () => {
    const abortedIds: string[] = [];
    const resolvers = new Map<string, () => void>();
    let startedCount = 0;
    let resolveBothStarted: (() => void) | null = null;
    const bothStarted = new Promise<void>((resolve) => {
      resolveBothStarted = resolve;
    });
    let seq = 0;
    const runtime: AgentRuntime = {
      id: "mock-workspace-abort",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: true,
        approvalCallback: true,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      async listModels() {
        return [{ id: "m1", name: "Mock M1" }];
      },
      supportedApis() {
        return [];
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      async createSession() {
        const id = `sess-ws-${++seq}`;
        return {
          ref: { runtimeId: "mock-workspace-abort", sessionId: id },
          async *prompt(): AsyncIterable<RuntimeEvent> {
            yield { type: "text.delta", text: "working..." };
            if (!abortedIds.includes(id)) {
              await new Promise<void>((resolve) => {
                resolvers.set(id, resolve);
                startedCount++;
                if (startedCount === 2) {
                  resolveBothStarted?.();
                }
              });
            }
            yield { type: "turn.end", reason: "aborted" };
          },
          async abort() {
            abortedIds.push(id);
            resolvers.get(id)?.();
          },
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
    };

    const kernel = createKernel();
    kernel.services.register("runtime", runtime);
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions);

    const wsA = "/Users/me/proj-a";
    const wsB = "/Users/me/proj-b";
    await router.dispatch("workspace.add", { path: wsA });
    await router.dispatch("workspace.add", { path: wsB });

    const sA = await sessions.createSession({ cwd: wsA, model: { id: "m1" } });
    const sB = await sessions.createSession({ cwd: wsB, model: { id: "m1" } });

    const pA = sessions.prompt(sA.id, { text: "work in A" });
    const pB = sessions.prompt(sB.id, { text: "work in B" });

    // Deterministically wait until both turns are suspended inside prompt()
    await bothStarted;
    expect(sessions.getSession(sA.id)?.status).toBe("running");
    expect(sessions.getSession(sB.id)?.status).toBe("running");

    const res = (await router.dispatch("workspace.remove", {
      target: wsA,
    })) as {
      ok: boolean;
      removed: boolean;
      abortedSessions: number;
      abortedSessionIds: string[];
    };

    expect(res).toMatchObject({
      ok: true,
      removed: true,
      abortedSessions: 1,
      abortedSessionIds: [sA.id],
      purgedSessions: 0,
      removedSchedules: 0,
      removedWorktrees: 0,
      removedWorktreePaths: [],
      clearedProjectConfig: false,
    });
    expect(abortedIds).toEqual([sA.id]);

    // Clean up B
    await sessions.abort(sB.id);
    await Promise.allSettled([pA, pB]);
    await kernel.dispose();
  });

  it("workspace.cleanupPreview and workspace.remove clean sessions, schedules, prompt history, and Mira-managed worktrees", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ws-cleanup-"));
    const repoA = path.join(tmpBase, "proj-a");
    const repoB = path.join(tmpBase, "proj-b");
    const externalWt = path.join(tmpBase, "external-wt");
    const customWtBase = path.join(tmpBase, "mira-worktrees");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const { execFileSync } = await import("node:child_process");
    const gitExec = (cwd: string, args: string[]) =>
      execFileSync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Mira Test",
          GIT_AUTHOR_EMAIL: "test@mira.local",
          GIT_COMMITTER_NAME: "Mira Test",
          GIT_COMMITTER_EMAIL: "test@mira.local",
        },
      });
    gitExec(repoA, ["init"]);
    fs.writeFileSync(path.join(repoA, "README.md"), "# proj-a\n");
    gitExec(repoA, ["add", "README.md"]);
    gitExec(repoA, ["commit", "-m", "init"]);

    const kernel = createKernel();
    const kvMap = new Map<string, unknown>();
    const historyRows: PromptHistoryRecord[] = [];
    const store: Store = {
      kv: {
        async get<T>(key: string) {
          return kvMap.get(key) as T | undefined;
        },
        async set(key: string, value: unknown) {
          kvMap.set(key, value);
        },
        async delete(key: string) {
          return kvMap.delete(key);
        },
        async list(prefix?: string) {
          return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix));
        },
      },
      events: {
        async append(event) {
          return {
            seq: 1,
            id: event.id ?? "ev-1",
            type: event.type,
            timestamp: event.timestamp ?? Date.now(),
            ...(event.streamId ? { streamId: event.streamId } : {}),
            payload: event.payload,
          };
        },
        async read() {
          return [];
        },
        async deleteFromSeq() {
          return 0;
        },
      },
      promptHistory: {
        async record(input) {
          const rec: PromptHistoryRecord = {
            id: `ph-${historyRows.length + 1}`,
            text: input.text,
            ...(input.cwd ? { cwd: input.cwd } : {}),
            count: input.count ?? 1,
            createdAt: input.createdAt ?? Date.now(),
            updatedAt: input.updatedAt ?? Date.now(),
          };
          historyRows.push(rec);
          return rec;
        },
        async search() {
          return [...historyRows];
        },
        async count() {
          return historyRows.length;
        },
        async prune() {
          return 0;
        },
        async deleteByCwd(cwd: string) {
          const before = historyRows.length;
          for (let i = historyRows.length - 1; i >= 0; i--) {
            if (historyRows[i]?.cwd === cwd) {
              historyRows.splice(i, 1);
            }
          }
          return before - historyRows.length;
        },
      },
      async close() {},
    };
    kernel.services.register("store", store);
    kernel.services.register("runtime", createMockRuntime([]).runtime);

    const configPath = path.join(tmpBase, "config.yml");
    const configStore = new MiraConfigStore(configPath);
    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    try {
      await router.dispatch("workspace.add", { path: repoA });
      await router.dispatch("workspace.add", { path: repoB });

      // Configure project worktree dir & create one Mira-managed worktree + one external user worktree
      await router.dispatch("git.worktree.config.set", {
        cwd: repoA,
        worktreeDir: customWtBase,
      });
      const createdWt = (await router.dispatch("git.worktree.create", {
        cwd: repoA,
        branch: "mira/cleanup-test",
      })) as { path: string };
      expect(fs.existsSync(createdWt.path)).toBe(true);

      gitExec(repoA, ["worktree", "add", "-b", "user/external", externalWt, "HEAD"]);
      expect(fs.existsSync(externalWt)).toBe(true);

      // Create sessions, schedules, and prompt history for both projects
      const sA = await sessions.createSession({ cwd: repoA, model: { id: "m1" } });
      const sB = await sessions.createSession({ cwd: repoB, model: { id: "m1" } });
      await router.dispatch("schedule.add", {
        name: "task-a",
        cwd: repoA,
        prompt: "ping a",
        intervalSeconds: 3600,
      });
      await router.dispatch("schedule.add", {
        name: "task-b",
        cwd: repoB,
        prompt: "ping b",
        intervalSeconds: 3600,
      });
      await store.promptHistory?.record({ text: "hello a", cwd: repoA });
      await store.promptHistory?.record({ text: "hello b", cwd: repoB });

      const preview = (await router.dispatch("workspace.cleanupPreview", {
        target: repoA,
      })) as {
        path: string;
        sessionCount: number;
        runningSessionCount: number;
        scheduleCount: number;
        worktreeCount: number;
        worktreePaths: string[];
        hasProjectConfig: boolean;
      };
      expect(preview.sessionCount).toBe(1);
      expect(preview.runningSessionCount).toBe(0);
      expect(preview.scheduleCount).toBe(1);
      expect(preview.worktreeCount).toBe(1);
      expect(preview.worktreePaths).toHaveLength(1);
      expect(preview.hasProjectConfig).toBe(true);

      const removeRes = (await router.dispatch("workspace.remove", {
        target: repoA,
        purge: true,
      })) as {
        ok: boolean;
        removed: boolean;
        purgedSessions: number;
        removedSchedules: number;
        removedWorktrees: number;
        clearedProjectConfig: boolean;
      };
      expect(removeRes).toMatchObject({
        ok: true,
        removed: true,
        purgedSessions: 1,
        removedSchedules: 1,
        removedWorktrees: 1,
        clearedProjectConfig: true,
      });

      // Verify repoA's Mira-managed data is gone, while source repoA, external worktree, and repoB stay intact
      expect(sessions.getSession(sA.id)).toBeUndefined();
      expect(sessions.getSession(sB.id)).toBeDefined();
      expect(fs.existsSync(createdWt.path)).toBe(false);
      expect(fs.existsSync(externalWt)).toBe(true);
      expect(fs.existsSync(path.join(repoA, "README.md"))).toBe(true);

      const remainingSchedules = (await router.dispatch("schedule.list", {})) as Array<{
        cwd: string;
      }>;
      expect(remainingSchedules).toHaveLength(1);
      expect(remainingSchedules[0]?.cwd).toBe(repoB);

      const remainingHistory = (await store.promptHistory?.search({})) ?? [];
      expect(remainingHistory.map((h) => h.text)).toEqual(["hello b"]);
    } finally {
      await store.close();
      await kernel.dispose();
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("orders listSessions by recent activity, ignores sortOrder on unpinned sessions, and clears it on unpin", async () => {
    const kernel = createKernel();
    const { runtime } = createMockRuntime([
      { type: "text.delta", text: "ok" },
      { type: "turn.end", reason: "done" },
    ]);
    kernel.services.register("runtime", runtime);
    const sessions = new SessionService(kernel);
    try {
      const sOld = await sessions.createSession({ cwd: "/tmp/sort-test" });
      await new Promise((r) => setTimeout(r, 5));
      const sNew = await sessions.createSession({ cwd: "/tmp/sort-test" });

      // Most recently created session appears first before any prompts
      expect(sessions.listSessions().map((s) => s.id)).toEqual([sNew.id, sOld.id]);

      // Unpinned sessions have no manual order; only pinned sNew keeps one
      await sessions.updateSession(sOld.id, { sortOrder: 5 });
      await sessions.updateSession(sNew.id, { pinned: true, sortOrder: 0 });
      expect(sessions.getSession(sOld.id)?.sortOrder).toBeUndefined();
      expect(sessions.getSession(sNew.id)?.sortOrder).toBe(0);

      // Prompting sOld bumps it to the top of listSessions
      await new Promise((r) => setTimeout(r, 5));
      await sessions.prompt(sOld.id, { text: "revive old session" });
      expect(sessions.listSessions().map((s) => s.id)).toEqual([sOld.id, sNew.id]);
      expect(sessions.getSession(sOld.id)?.sortOrder).toBeUndefined();
      expect(sessions.getSession(sOld.id)?.lastActiveAt).toBeGreaterThanOrEqual(
        sNew.createdAt,
      );

      // Prompting pinned sNew preserves its curated pinned sortOrder
      await new Promise((r) => setTimeout(r, 5));
      await sessions.prompt(sNew.id, { text: "keep pinned order" });
      expect(sessions.getSession(sNew.id)?.sortOrder).toBe(0);

      // Unpinning sNew clears its sortOrder so it returns to automatic ordering
      const unpinned = await sessions.updateSession(sNew.id, { pinned: false });
      expect(unpinned.pinned).toBeUndefined();
      expect(unpinned.sortOrder).toBeUndefined();
    } finally {
      await kernel.dispose();
    }
  });

  it("batch cleans idle project sessions via session.clean while preserving pinned, active, excluded, and recent threads", async () => {
    const kernel = createKernel();
    let holdRunning: (() => void) | undefined;
    const holdPromise = new Promise<void>((r) => {
      holdRunning = r;
    });
    let callIdx = 0;
    const runtime: AgentRuntime = {
      id: "mock",
      capabilities: () => ({
        subagents: false,
        sessionResume: true,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "none",
        steer: false,
        listModels: true,
        modelSwitchInTurn: false,
        permissionModes: ["default"],
      }),
      listModels: async () => [{ id: "m1", name: "Model 1", provider: "mock" }],
      createSession: async (opts) => {
        const ref = { runtimeId: "mock", sessionId: `rt_${++callIdx}`, cwd: opts.cwd };
        return {
          ref,
          async *prompt(input) {
            if (input.text === "stay-running") {
              yield { type: "text.delta", text: "working..." };
              await holdPromise;
              yield { type: "turn.end", reason: "aborted" };
              return;
            }
            yield { type: "text.delta", text: "done" };
            yield { type: "turn.end", reason: "done" };
          },
          abort: async () => {
            holdRunning?.();
          },
          setModel: async () => {},
          respond: async () => {},
          dispose: async () => {},
        };
      },
      resumeSession: async () => {
        throw new Error("not implemented");
      },
      supportedApis: () => [],
    };
    kernel.services.register("runtime", runtime);
    const router = new CoreRpcRouter(kernel);

    try {
      const projA = "/tmp/mira-clean-proj-a";
      const projB = "/tmp/mira-clean-proj-b";

      const mkCompleted = async (cwd: string, title: string) => {
        const s = await router.sessions.createSession({
          cwd,
          model: { provider: "mock", id: "m1" },
        });
        await router.sessions.updateSession(s.id, { title });
        await router.sessions.prompt(s.id, { text: `hello ${title}` });
        await new Promise((r) => setTimeout(r, 5));
        return s;
      };

      const s1 = await mkCompleted(projA, "old-1");
      const s2 = await mkCompleted(projA, "old-2");
      const s3 = await mkCompleted(projA, "recent-3");
      const sPinned = await mkCompleted(projA, "pinned");
      await router.sessions.updateSession(sPinned.id, { pinned: true });
      const sExcluded = await mkCompleted(projA, "active-open");
      const sOtherProj = await mkCompleted(projB, "other-project");

      // Spawn a child subagent session under s1 to verify cascade archive/dispose
      const s1Child = await router.sessions.createSession({
        cwd: projA,
        model: { provider: "mock", id: "m1" },
        metadata: { parentSessionId: s1.id, isSubagent: true },
      });

      const sRunning = await router.sessions.createSession({
        cwd: projA,
        model: { provider: "mock", id: "m1" },
      });
      const runningTurn = router.sessions.beginPrompt(sRunning.id, {
        text: "stay-running",
      });
      await new Promise((r) => setTimeout(r, 15));

      // 1. Dry-run with keepRecent=1: preserves s3 (most recent eligible), sPinned, sRunning, sExcluded, sOtherProj -> cleans [s2, s1]
      const dryRes = (await router.dispatch("session.clean", {
        projectCwd: projA,
        mode: "archive",
        keepRecent: 1,
        excludeSessionIds: [sExcluded.id],
        dryRun: true,
      })) as {
        cleanedCount: number;
        sessionIds: string[];
        skippedPinnedCount: number;
        skippedActiveCount: number;
      };
      expect(dryRes.cleanedCount).toBe(2);
      expect(dryRes.sessionIds).toEqual([s2.id, s1.id]);
      expect(dryRes.skippedPinnedCount).toBe(1);
      expect(dryRes.skippedActiveCount).toBe(1);
      expect(router.sessions.getSession(s1.id)?.archived).toBeUndefined();

      // 2. Real archive cleanup with keepRecent=1
      const archRes = (await router.dispatch("session.clean", {
        projectCwd: projA,
        mode: "archive",
        keepRecent: 1,
        excludeSessionIds: [sExcluded.id],
      })) as {
        cleanedCount: number;
        sessionIds: string[];
      };
      expect(archRes.cleanedCount).toBe(2);
      expect(router.sessions.getSession(s1.id)?.archived).toBe(true);
      expect(router.sessions.getSession(s1Child.id)?.archived).toBe(true);
      expect(router.sessions.getSession(s2.id)?.archived).toBe(true);
      expect(router.sessions.getSession(s3.id)?.archived).toBeUndefined();
      expect(router.sessions.getSession(sPinned.id)?.archived).toBeUndefined();
      expect(router.sessions.getSession(sExcluded.id)?.archived).toBeUndefined();
      expect(router.sessions.getSession(sOtherProj.id)?.archived).toBeUndefined();

      // 3. Dispose cleanup on remaining eligible s3 (and verify s1 unarchived -> disposed cascades to s1Child)
      router.sessions.unarchiveSession(s1.id);
      const dispRes = (await router.dispatch("session.clean", {
        projectCwd: projA,
        mode: "dispose",
        keepRecent: 0,
        excludeSessionIds: [sExcluded.id],
      })) as {
        cleanedCount: number;
        sessionIds: string[];
      };
      expect(dispRes.sessionIds.sort()).toEqual([s1.id, s3.id].sort());
      expect(router.sessions.getSession(s1.id)).toBeUndefined();
      expect(router.sessions.getSession(s1Child.id)).toBeUndefined();
      expect(router.sessions.getSession(s3.id)).toBeUndefined();

      await router.sessions.abort(sRunning.id);
      await runningTurn.catch(() => {});
    } finally {
      holdRunning?.();
      await router.dispose();
      await kernel.dispose();
    }
  });
});
