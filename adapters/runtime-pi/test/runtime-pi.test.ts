import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RuntimeEvent } from "@mira/runtime-api";
import { describe, expect, it, vi } from "vitest";
import { extractChangedFilePaths } from "../src/event-mapper.ts";
import { resolvePiCompactionReserveTokens } from "../src/pi-runtime.ts";
import {
  createEventMapperState,
  createPiRuntime,
  fromPiModel,
  mapPiEvent,
  toPiModelEntry,
  type PiPromptImage,
  type PiSessionLike,
} from "../src/index.ts";

function createFakePiSession(id = "sess-1"): {
  session: PiSessionLike;
  emit: (event: unknown) => void;
  setPromptBehavior: (fn: (text: string) => Promise<void>) => void;
  abortSpy: ReturnType<typeof vi.fn>;
  setModelSpy: ReturnType<typeof vi.fn>;
  disposeSpy: ReturnType<typeof vi.fn>;
} {
  const listeners = new Set<(event: any) => void>();
  let promptFn: (text: string) => Promise<void> = async () => {};
  const abortSpy = vi.fn(async () => {});
  const setModelSpy = vi.fn(async () => {});
  const disposeSpy = vi.fn(async () => {});

  const session: PiSessionLike = {
    sessionId: id,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async prompt(text) {
      await promptFn(text);
      return true;
    },
    abort: abortSpy,
    setModel: setModelSpy,
    dispose: disposeSpy,
  };

  return {
    session,
    emit(event) {
      for (const listener of listeners) {
        listener(event);
      }
    },
    setPromptBehavior(fn) {
      promptFn = fn;
    },
    abortSpy,
    setModelSpy,
    disposeSpy,
  };
}

describe("@mira/runtime-pi", () => {
  it("maps PI events to RuntimeEvents and drops unrecognized events", () => {
    const state = createEventMapperState();
    const debugLogs: string[] = [];
    const logger = {
      debug(msg: string) {
        debugLogs.push(msg);
      },
    };

    expect(
      mapPiEvent(
        {
          type: "message_update",
          assistantMessageEvent: { type: "thinking_delta", delta: "plan..." },
        },
        state,
        logger,
      ),
    ).toEqual([{ type: "thinking.delta", text: "plan..." }]);

    expect(
      mapPiEvent(
        {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "Hello" },
        },
        state,
        logger,
      ),
    ).toEqual([{ type: "text.delta", text: "Hello" }]);

    expect(
      mapPiEvent(
        {
          type: "tool_execution_start",
          toolCallId: "tc-1",
          toolName: "edit",
          args: { path: "src/app.ts", oldText: "a", newText: "b" },
        },
        state,
        logger,
      ),
    ).toEqual([
      {
        type: "tool.start",
        id: "tc-1",
        name: "edit",
        input: { path: "src/app.ts", oldText: "a", newText: "b" },
      },
    ]);

    expect(
      mapPiEvent(
        {
          type: "tool_execution_update",
          toolCallId: "tc-1",
          toolName: "bash",
          partialResult: { content: [{ type: "text", text: "line 1\nline 2" }] },
        },
        state,
        logger,
      ),
    ).toEqual([
      {
        type: "tool.update",
        id: "tc-1",
        output: { content: [{ type: "text", text: "line 1\nline 2" }] },
      },
    ]);

    expect(
      mapPiEvent(
        {
          type: "tool_execution_end",
          toolCallId: "tc-1",
          toolName: "edit",
          result: { ok: true },
          isError: false,
        },
        state,
        logger,
      ),
    ).toEqual([
      { type: "tool.end", id: "tc-1", output: { ok: true } },
      { type: "file.changed", path: "src/app.ts" },
    ]);

    expect(
      mapPiEvent(
        {
          type: "message_update",
          assistantMessageEvent: {
            type: "done",
            reason: "stop",
            message: {
              usage: {
                input: 120,
                output: 45,
                cacheRead: 30,
                cost: { total: 0.0042 },
              },
            },
          },
        },
        state,
        logger,
      ),
    ).toEqual([
      {
        type: "usage",
        tokens: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 30 },
        cost: 0.0042,
      },
    ]);

    const effortMessageEnd = {
      type: "message_end",
      message: {
        role: "assistant",
        thinkingLevel: "off",
        usage: { input: 1, output: 1 },
      },
    };
    const effortTokens = { inputTokens: 1, outputTokens: 1 };
    expect(
      mapPiEvent(effortMessageEnd, createEventMapperState(), logger, {
        supportsThinking: () => true,
      }),
    ).toEqual([{ type: "usage", tokens: effortTokens, thinkingLevel: "off" }]);
    expect(
      mapPiEvent(effortMessageEnd, createEventMapperState(), logger, {
        supportsThinking: () => false,
      }),
    ).toEqual([{ type: "usage", tokens: effortTokens }]);

    expect(
      mapPiEvent({ type: "some_unknown_pi_event", foo: 1 }, state, logger),
    ).toEqual([]);

    expect(
      extractChangedFilePaths(
        "edit",
        {
          patch:
            "[src/alpha.ts#1A2B]\nPUT 1:\n+const x = 1;\n\n[src/old.ts -> src/new.ts#3C4D]\nPUT 2:\n+export const y = 2;",
        },
        {
          content: [
            {
              type: "text",
              text: "[src/alpha.ts#99AA] (+1 -1)\n--- a/src/alpha.ts\n+++ b/src/alpha.ts\n@@ -1,1 +1,1 @@\n-old\n+const x = 1;\n\n[src/old.ts -> src/new.ts#BBCC] (+1 -1)",
            },
          ],
        },
      ),
    ).toEqual(["src/alpha.ts", "src/new.ts"]);

    expect(
      extractChangedFilePaths("write", {
        path: "agent://worker-1",
        content: "continue",
      }),
    ).toEqual([]);

    expect(
      extractChangedFilePaths(
        "ast_edit",
        { pattern: "foo($X)", rewrite: "bar($X)", apply: false },
        "[src/z.ts#1122] (+1 -1)",
      ),
    ).toEqual([]);
    expect(
      extractChangedFilePaths(
        "ast_edit",
        { pattern: "foo($X)", rewrite: "bar($X)", apply: true },
        "[src/z.ts#1122] (+1 -1)",
      ),
    ).toEqual(["src/z.ts"]);
    expect(debugLogs.length).toBe(1);

    expect(mapPiEvent({ type: "agent_end", messages: [] }, state, logger)).toEqual([
      { type: "turn.end", reason: "done" },
    ]);
  });

  it("setModel notifies with the resolved model so PI compaction reserveTokens follows its contextWindow", async () => {
    const fake = createFakePiSession("pi-sess-763");
    const models = {
      small: { id: "small", provider: "anthropic", contextWindow: 50_000 },
      large: { id: "large", provider: "anthropic", contextWindow: 200_000 },
    };
    const onModelChanged = vi.fn();
    const runtime = createPiRuntime({
      sessionFactory: async () => ({
        session: fake.session,
        resolveModel: (ref) => models[ref.id as keyof typeof models],
        onModelChanged,
      }),
    });

    const session = await runtime.createSession({ cwd: "/tmp/demo" });
    await session.setModel({ id: "small", provider: "anthropic" });
    expect(onModelChanged).toHaveBeenLastCalledWith(models.small);

    await session.setModel({ id: "large", provider: "anthropic" });
    expect(onModelChanged).toHaveBeenLastCalledWith(models.large);

    expect(resolvePiCompactionReserveTokens(50_000)).toBe(4_096);
    expect(resolvePiCompactionReserveTokens(200_000)).toBe(10_000);
    expect(resolvePiCompactionReserveTokens(1_000_000)).toBe(16_384);
    expect(resolvePiCompactionReserveTokens(undefined)).toBe(8_192);
    await session.dispose();
  });

  it("streams RuntimeEvents via prompt(), supports abort/setModel/resume/dispose", async () => {
    const fake = createFakePiSession("pi-sess-42");
    fake.setPromptBehavior(async () => {
      fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Hi " },
      });
      fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Mira" },
      });
      fake.emit({ type: "agent_end", messages: [] });
    });

    const runtime = createPiRuntime({
      sessionFactory: async () => ({
        session: fake.session,
        resolveModel: (ref) =>
          ref.id === "claude-sonnet-4" ? { id: ref.id, provider: "anthropic" } : undefined,
      }),
      listModelsFactory: async () => [
        { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic" },
      ],
    });

    expect(runtime.id).toBe("pi");
    expect(runtime.capabilities().thinkingStream).toBe(true);
    expect(await runtime.listModels()).toHaveLength(1);

    const session = await runtime.createSession({ cwd: "/tmp/demo" });
    expect(session.ref).toEqual({ runtimeId: "pi", sessionId: "pi-sess-42" });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.prompt({ text: "Say hi" })) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "text.delta", text: "Hi " },
      { type: "text.delta", text: "Mira" },
      { type: "turn.end", reason: "done" },
    ]);

    await session.setModel({ id: "claude-sonnet-4", provider: "anthropic" });
    expect(fake.setModelSpy).toHaveBeenCalledWith({
      id: "claude-sonnet-4",
      provider: "anthropic",
    });

    await session.abort();
    expect(fake.abortSpy).toHaveBeenCalledTimes(1);

    const resumed = await runtime.resumeSession(session.ref);
    expect(resumed).toBe(session);

    await session.dispose();
    expect(fake.disposeSpy).toHaveBeenCalledTimes(1);

    // Disposed session is removed from activeSessions so resumeSession fails.
    await expect(runtime.resumeSession(session.ref)).rejects.toThrow(/not active/i);
  });

  it("enforces four-tier permission modes (review / default / auto / turbo) and approvalCallback respond()", async () => {
    let gateRef:
      | ((
          toolCallId: string,
          toolName: string,
          input: Readonly<Record<string, unknown>>,
        ) => Promise<{ readonly block: true; readonly reason: string } | undefined>)
      | undefined;

    let runTurnImpl: (() => Promise<void>) | undefined;
    const runtime = createPiRuntime({
      sessionFactory: async (_opts, gateToolCall) => {
        gateRef = gateToolCall;
        return {
          session: {
            sessionId: `pi-sess-${Math.random().toString(36).slice(2, 8)}`,
            subscribe: () => () => {},
            prompt: async () => {
              await runTurnImpl?.();
            },
            abort: async () => {},
            setModel: async () => {},
            dispose: async () => {},
          },
        };
      },
    });

    expect(runtime.capabilities().approvalCallback).toBe(true);

    // 1. Unknown request ID is rejected cleanly.
    const defaultSession = await runtime.createSession({
      cwd: "/tmp/mira-perm-ws",
      permissionMode: "default",
    });
    await expect(
      defaultSession.respond("unknown-req", { kind: "allow", scope: "once" }),
    ).rejects.toThrow(/not pending/i);

    // 2. "default" mode: read-only tool ("read") auto-allows; "bash" emits approval.request & waits for respond().
    const defaultGate = gateRef!;
    const defaultOutcomes: Array<unknown> = [];
    runTurnImpl = async () => {
      defaultOutcomes.push(
        await defaultGate("tc-read", "read", { path: "/tmp/mira-perm-ws/a.ts" }),
      );
      defaultOutcomes.push(
        await defaultGate("tc-bash", "bash", { command: "echo hi" }),
      );
    };

    const defaultEvents: RuntimeEvent[] = [];
    for await (const ev of defaultSession.prompt({ text: "check" })) {
      defaultEvents.push(ev);
      if (ev.type === "approval.request") {
        await defaultSession.respond(ev.id, { kind: "allow", scope: "once" });
      }
    }
    expect(defaultOutcomes).toEqual([undefined, undefined]);
    expect(defaultEvents.filter((e) => e.type === "approval.request")).toHaveLength(1);
    await defaultSession.dispose();

    // 3. "review" mode: both "read" and "bash" require approval, and denying returns { block: true }.
    const reviewSession = await runtime.createSession({
      cwd: "/tmp/mira-perm-ws",
      permissionMode: "review",
    });
    const reviewGate = gateRef!;
    const reviewOutcomes: Array<unknown> = [];
    runTurnImpl = async () => {
      reviewOutcomes.push(
        await reviewGate("tc-rev-read", "read", { path: "/tmp/mira-perm-ws/a.ts" }),
      );
      reviewOutcomes.push(
        await reviewGate("tc-rev-bash", "bash", { command: "echo hi" }),
      );
    };
    let reviewApprovalCount = 0;
    for await (const ev of reviewSession.prompt({ text: "review read and bash" })) {
      if (ev.type === "approval.request") {
        reviewApprovalCount++;
        await reviewSession.respond(ev.id, {
          kind: "deny",
          reason: "Blocked in review",
        });
      }
    }
    expect(reviewApprovalCount).toBe(2);
    expect(reviewOutcomes).toEqual([
      { block: true, reason: "Blocked in review" },
      { block: true, reason: "Blocked in review" },
    ]);

    // 4. Live mode switch via setPermissionMode("auto") -> read, workspace write, and standard
    //    bash auto-allowed; outside-workspace write and dangerous bash still gated;
    //    then setPermissionMode("turbo") -> read & bash auto-allowed too.
    await reviewSession.setPermissionMode!("auto");
    const autoOutcomes: Array<unknown> = [];
    runTurnImpl = async () => {
      autoOutcomes.push(
        await reviewGate("tc-auto-read", "read", {
          path: "/tmp/mira-perm-ws/src/index.ts",
        }),
      );
      autoOutcomes.push(
        await reviewGate("tc-write-in", "write", {
          path: "/tmp/mira-perm-ws/src/index.ts",
        }),
      );
      autoOutcomes.push(
        await reviewGate("tc-write-out", "write", {
          path: "/etc/hosts",
        }),
      );
      autoOutcomes.push(
        await reviewGate("tc-auto-bash-safe", "bash", {
          command: "echo hi",
        }),
      );
      autoOutcomes.push(
        await reviewGate("tc-auto-bash-danger", "bash", {
          command: "rm -rf /tmp/demo",
        }),
      );
    };
    let autoApprovalCount = 0;
    for await (const ev of reviewSession.prompt({ text: "auto write and bash" })) {
      if (ev.type === "approval.request") {
        autoApprovalCount++;
        await reviewSession.respond(ev.id, { kind: "deny", reason: "gated in auto" });
      }
    }
    expect(autoApprovalCount).toBe(2);
    expect(autoOutcomes).toEqual([
      undefined,
      undefined,
      { block: true, reason: "gated in auto" },
      undefined,
      { block: true, reason: "gated in auto" },
    ]);

    await reviewSession.setPermissionMode!("turbo");
    const turboOutcomes: Array<unknown> = [];
    runTurnImpl = async () => {
      turboOutcomes.push(
        await reviewGate("tc-turbo-read", "read", { path: "/tmp/mira-perm-ws/a.ts" }),
      );
      turboOutcomes.push(
        await reviewGate("tc-turbo-bash", "bash", { command: "rm -rf build" }),
      );
    };
    for await (const ev of reviewSession.prompt({ text: "turbo" })) {
      expect(ev.type).not.toBe("approval.request");
    }
    expect(turboOutcomes).toEqual([undefined, undefined]);
    await reviewSession.dispose();
  });

  it("caps AsyncEventQueue buffer size to prevent unbounded memory growth", async () => {
    const { AsyncEventQueue } = await import("../src/async-queue.ts");
    const q = new AsyncEventQueue<number>(3);
    q.push(1);
    q.push(2);
    q.push(3);
    q.push(4);
    q.push(5);
    q.close();

    const received: number[] = [];
    for await (const item of q) {
      received.push(item);
    }
    expect(received).toEqual([3, 4, 5]);
    expect(q.dropped).toBe(2);
  });

  it("emits turn.end error when PI session.prompt throws synchronously or asynchronously", async () => {
    const syncThrowSession: PiSessionLike = {
      sessionId: "pi-sync-err",
      subscribe: () => () => {},
      prompt: () => {
        throw new Error("sync boom");
      },
      abort: async () => {},
      setModel: async () => {},
      dispose: async () => {},
    };
    const asyncRejectSession: PiSessionLike = {
      sessionId: "pi-async-err",
      subscribe: () => () => {},
      prompt: async () => {
        throw new Error("auth failed 401");
      },
      abort: async () => {},
      setModel: async () => {},
      dispose: async () => {},
    };

    let nextSession = syncThrowSession;
    const rt = createPiRuntime({
      sessionFactory: async () => ({ session: nextSession }),
    });

    const s1 = await rt.createSession({ cwd: "/tmp/mira" });
    const events1: RuntimeEvent[] = [];
    for await (const ev of s1.prompt({ text: "hi" })) {
      events1.push(ev);
    }
    expect(events1).toEqual([
      { type: "turn.end", reason: "error", error: "sync boom" },
    ]);

    nextSession = asyncRejectSession;
    const s2 = await rt.createSession({ cwd: "/tmp/mira" });
    const events2: RuntimeEvent[] = [];
    for await (const ev of s2.prompt({ text: "hi" })) {
      events2.push(ev);
    }
    expect(events2).toEqual([
      { type: "turn.end", reason: "error", error: "auth failed 401" },
    ]);
  });

  it("clears transient message_update error state when subsequent output succeeds before agent_end", () => {
    const state = createEventMapperState();

    // Simulate a transient provider error that PI recovers from within the same turn
    expect(
      mapPiEvent(
        {
          type: "message_update",
          assistantMessageEvent: {
            type: "error",
            reason: "error",
            error: { message: "rate limit, retrying" },
          },
        },
        state,
      ),
    ).toEqual([]);

    expect(
      mapPiEvent(
        {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "Recovered" },
        },
        state,
      ),
    ).toEqual([{ type: "text.delta", text: "Recovered" }]);

    expect(
      mapPiEvent(
        {
          type: "message_update",
          assistantMessageEvent: { type: "done", reason: "stop", message: {} },
        },
        state,
      ),
    ).toEqual([]);

    expect(mapPiEvent({ type: "agent_end", messages: [] }, state)).toEqual([
      { type: "turn.end", reason: "done" },
    ]);
  });

  it("surfaces provider failures reported only on the assistant message_end", () => {
    const state = createEventMapperState();
    expect(
      mapPiEvent(
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "429: usage limit reached",
          },
        },
        state,
      ),
    ).toEqual([]);
    expect(mapPiEvent({ type: "agent_end", messages: [] }, state)).toEqual([
      { type: "turn.end", reason: "error", error: "429: usage limit reached" },
    ]);
  });

  it("rewinds PI session tree to the requested user turn index without summarization", async () => {
    const navigateTreeSpy = vi.fn(async () => ({ cancelled: false }));
    const branchEntries = [
      { id: "model-0", type: "model_change" },
      { id: "user-0", type: "message", message: { role: "user" } },
      { id: "asst-0", type: "message", message: { role: "assistant" } },
      { id: "user-1", type: "message", message: { role: "user" } },
      { id: "asst-1", type: "message", message: { role: "assistant" } },
      { id: "user-2", type: "message", message: { role: "user" } },
    ];

    const runtime = createPiRuntime({
      sessionFactory: async () => ({
        session: {
          sessionId: "pi-rewind-1",
          sessionManager: {
            getBranch: () => branchEntries,
          },
          navigateTree: navigateTreeSpy,
          subscribe: () => () => {},
          prompt: async () => true,
          abort: async () => {},
          setModel: async () => {},
          dispose: async () => {},
        },
      }),
    });

    const session = await runtime.createSession({ cwd: "/tmp/demo" });
    await session.rewindToTurn?.(1);
    expect(navigateTreeSpy).toHaveBeenCalledTimes(1);
    expect(navigateTreeSpy).toHaveBeenCalledWith("user-1", { summarize: false });

    // No-op when keepTurns >= number of active user turns
    await session.rewindToTurn?.(3);
    expect(navigateTreeSpy).toHaveBeenCalledTimes(1);

    // Rewinding to turn 0 targets the first user entry (preserving pre-prompt model_change parent)
    await session.rewindToTurn?.(0);
    expect(navigateTreeSpy).toHaveBeenCalledTimes(2);
    expect(navigateTreeSpy).toHaveBeenLastCalledWith("user-0", { summarize: false });
  });

  it("rewrites leading /<skill-name> slash invocations to PI /skill:<name> while leaving unknown commands untouched", async () => {
    const receivedPrompts: string[] = [];
    const fake = createFakePiSession("sess-skill");
    fake.setPromptBehavior(async (text) => {
      receivedPrompts.push(text);
    });

    const runtime = createPiRuntime({
      sessionFactory: async () => ({ session: fake.session }),
    });

    const session = await runtime.createSession({
      cwd: "/tmp/demo",
      skills: [
        {
          name: "release-check",
          description: "Verify release checklist",
          filePath: "/tmp/demo/.mira/skills/release-check/SKILL.md",
          baseDir: "/tmp/demo/.mira/skills/release-check",
        },
      ],
    });

    for await (const _ of session.prompt({
      text: "/release-check 检查本次改动",
    })) {
      // drain
    }
    for await (const _ of session.prompt({ text: "/unknown-cmd hello" })) {
      // drain
    }
    for await (const _ of session.prompt({ text: "/Users/me/demo/file.ts" })) {
      // drain
    }

    expect(receivedPrompts).toEqual([
      "/skill:release-check 检查本次改动",
      "/unknown-cmd hello",
      "/Users/me/demo/file.ts",
    ]);
  });

  it("delivers image attachments via dual channel (inline vision ImageContent + <file> path anchor) and inlines small SVGs cleanly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-img-"));
    try {
      const pngBase64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      const pngPath = path.join(tmpDir, "shot.png");
      fs.writeFileSync(pngPath, Buffer.from(pngBase64, "base64"));

      const svgPath = path.join(tmpDir, "icon.svg");
      fs.writeFileSync(svgPath, '<svg width="8" height="8"></svg>');

      const calls: Array<{
        text: string;
        images?: readonly PiPromptImage[];
      }> = [];

      const runtime = createPiRuntime({
        sessionFactory: async () => ({
          session: {
            sessionId: "sess-img",
            subscribe: () => () => {},
            prompt: async (text, options) => {
              calls.push({ text, images: options?.images });
            },
            abort: async () => {},
            setModel: async () => {},
            dispose: async () => {},
          },
        }),
      });

      const session = await runtime.createSession({ cwd: tmpDir });

      // Raster image + empty text -> both inline ImageContent AND <file name="..."> anchor
      for await (const _ of session.prompt({
        text: "",
        attachments: [{ type: "image", path: "shot.png" }],
      })) {
        // drain
      }

      expect(calls[0]?.text).toBe(`<file name="${pngPath}"></file>`);
      expect(calls[0]?.images).toEqual([
        { type: "image", data: pngBase64, mimeType: "image/png" },
      ]);

      // SVG attachment -> inlined XML text without invalid raster ImageContent
      for await (const _ of session.prompt({
        text: "Review this SVG",
        attachments: [{ type: "image", path: svgPath }],
      })) {
        // drain
      }

      expect(calls[1]?.images).toBeUndefined();
      expect(calls[1]?.text).toContain(`<file name="${svgPath}">`);
      expect(calls[1]?.text).toContain('<svg width="8" height="8"></svg>');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("strips the trailing /v1 from the base URL for anthropic-messages models only (SDK appends /v1/messages)", () => {
    const claude = toPiModelEntry(
      { id: "group/claude-opus-5-5", name: "Opus", api: "anthropic-messages" },
      "http://127.0.0.1:3425/v1",
    );
    expect(claude.type === "chat" && claude.baseUrl).toBe("http://127.0.0.1:3425");

    const viaProviderDefault = toPiModelEntry(
      { id: "group/claude-sonnet-5-5", name: "Sonnet" },
      "http://127.0.0.1:3425/v1/",
      { defaultApi: "anthropic-messages" },
    );
    expect(viaProviderDefault.type === "chat" && viaProviderDefault.baseUrl).toBe(
      "http://127.0.0.1:3425",
    );

    const openai = toPiModelEntry(
      { id: "group/team-qa", name: "QA", api: "openai-completions" },
      "http://127.0.0.1:3425/v1",
    );
    expect(openai.type === "chat" && openai.baseUrl).toBe("http://127.0.0.1:3425/v1");
  });

  it("maps per-model reasoningLevels into PI thinkingLevelMap without fabricating fallback levels and maps 'none' -> 'off'", async () => {
    const entryChore = toPiModelEntry(
      {
        id: "group/team-chore",
        name: "Chore",
        reasoningLevels: ["none", "low", "medium"],
      },
      "http://127.0.0.1:3425/v1",
    );
    expect(entryChore.type).toBe("chat");
    if (entryChore.type === "chat") {
      expect(entryChore.thinkingLevelMap).toEqual({
        off: "none",
        minimal: null,
        low: "low",
        medium: "medium",
        high: null,
        xhigh: null,
        max: null,
      });
      expect(fromPiModel(entryChore, true).reasoningLevels).toEqual([
        "none",
        "low",
        "medium",
      ]);
    }

    const entryOpus = toPiModelEntry(
      {
        id: "sub2api/claude-opus-4-8",
        name: "Claude Opus 4.8",
        reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      "http://127.0.0.1:3425/v1",
    );
    if (entryOpus.type === "chat") {
      expect(fromPiModel(entryOpus, true).reasoningLevels).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
    }

    // Registered provider model WITHOUT reasoningLevels never gets synthetic levels
    const entryUnopened = toPiModelEntry(
      {
        id: "sub2api/claude-mythos-5-2",
        name: "Claude Mythos 5.2",
        supportsThinking: true,
      },
      "http://127.0.0.1:3425/v1",
    );
    if (entryUnopened.type === "chat") {
      expect(entryUnopened.thinkingLevelMap).toBeUndefined();
      expect(fromPiModel(entryUnopened, true).reasoningLevels).toBeUndefined();
    }

    // Built-in PI catalog model with reasoning: true exposes PI's native levels
    expect(
      fromPiModel(
        { id: "claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true },
        false,
      ).reasoningLevels,
    ).toEqual(["off", "minimal", "low", "medium", "high"]);

    // Session setThinkingLevel maps Mira's "none" to PI AgentSession's "off"
    const receivedLevels: string[] = [];
    const runtime = createPiRuntime({
      sessionFactory: async () => ({
        session: {
          sessionId: "sess-think",
          subscribe: () => () => {},
          prompt: async () => {},
          abort: async () => {},
          setModel: async () => {},
          setThinkingLevel: (lvl) => {
            receivedLevels.push(lvl);
          },
          dispose: async () => {},
        },
      }),
    });
    const session = await runtime.createSession({ cwd: "/tmp/demo" });
    await session.setThinkingLevel?.("none");
    await session.setThinkingLevel?.("xhigh");
    expect(receivedLevels).toEqual(["off", "xhigh"]);
  });

  it("repairs truncated trailing JSONL lines from force-quit while leaving intact session files untouched", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const { sanitizeTruncatedSessionFile } = await import("../src/pi-runtime.ts");

    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "mira-pi-repair-"));
    try {
      const intactPath = pathMod.join(tmpDir, "intact.jsonl");
      const validLines = [
        JSON.stringify({ type: "session", id: "s1", cwd: "/tmp" }),
        JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hi" } }),
      ];
      fsMod.writeFileSync(intactPath, `${validLines.join("\n")}\n`, "utf8");
      expect(sanitizeTruncatedSessionFile(intactPath)).toBe(false);

      const corruptedPath = pathMod.join(tmpDir, "corrupted.jsonl");
      fsMod.writeFileSync(
        corruptedPath,
        `${validLines.join("\n")}\n{"type":"message","id":"m2","message":{"role":"assistan`,
        "utf8",
      );
      expect(sanitizeTruncatedSessionFile(corruptedPath)).toBe(true);
      const after = fsMod.readFileSync(corruptedPath, "utf8").trim().split("\n");
      expect(after).toEqual(validLines);
    } finally {
      fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("declares builtinToolsOverridable and computes modifiers to disable overridden PI builtins", async () => {
    const {
      computePiToolModifiers,
      summarizeToolPromptSnippet,
      toPiToolDefinition,
    } = await import("../src/pi-runtime.ts");
    const runtime = createPiRuntime();
    expect(runtime.capabilities().builtinToolsOverridable).toBe(true);

    expect(computePiToolModifiers(undefined)).toBeUndefined();
    expect(computePiToolModifiers(undefined, { untrustedOrigin: true })).toEqual([
      "-read",
      "-bash",
      "-edit",
      "-write",
    ]);
    // Explicit empty `tools: []` (auxiliary tool-less prompts) disables all PI built-in tools
    expect(computePiToolModifiers([])).toEqual([
      "-read",
      "-bash",
      "-edit",
      "-write",
    ]);
    expect(
      computePiToolModifiers([
        {
          name: "read",
          description: "core read",
          inputSchema: { type: "object" },
          execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
        },
        {
          name: "edit",
          description: "core edit",
          inputSchema: { type: "object" },
          execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
        },
        {
          name: "grep",
          description: "core grep",
          inputSchema: { type: "object" },
          execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
        },
      ]),
    ).toEqual(["-read", "-bash", "-edit", "-write"]);

    // Read-only / whitelisted subagents also disable PI built-in write/edit/bash
    expect(
      computePiToolModifiers(
        [
          {
            name: "read",
            description: "core read",
            inputSchema: { type: "object" },
            execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
          },
        ],
        { isSubagent: true, readOnly: true, allowedTools: ["read", "grep", "yield"] },
      ),
    ).toEqual(["-read", "-bash", "-edit", "-write"]);

    // Tool promptSnippet stays concise while full description is preserved for JSON tool schema
    const longTaskDesc =
      "Dispatch one or more concurrent subagents in a single call. Provide shared `context`.\n\nAvailable roles:\n- `coder`: writes code\n- `scout`: explores repo";
    expect(summarizeToolPromptSnippet(longTaskDesc)).toBe(
      "Dispatch one or more concurrent subagents in a single call.",
    );
    const mappedTask = toPiToolDefinition({
      name: "task",
      description: longTaskDesc,
      inputSchema: { type: "object" },
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
    expect(mappedTask.description).toBe(longTaskDesc);
    expect(mappedTask.promptSnippet).toBe(
      "Dispatch one or more concurrent subagents in a single call.",
    );
  });

  it("forwards ctx.report(steps) to tool.update with progress in a PI session", async () => {
    const { toPiToolDefinition } = await import("../src/pi-runtime.ts");
    const stepsProgress = {
      kind: "steps" as const,
      current: "s1",
      steps: [
        { id: "s1", label: "echo step 1", status: "running" as const, timeoutMs: 5000 },
        { id: "s2", label: "echo step 2", status: "pending" as const },
      ],
    };

    const stepsTool = {
      name: "demo_steps",
      description: "Reports structured steps progress",
      inputSchema: { type: "object", properties: {} },
      toolClass: "read-only" as const,
      execute: async (
        _call: { readonly id: string; readonly arguments: Readonly<Record<string, unknown>> },
        ctx?: { readonly report?: (p: typeof stepsProgress) => void },
      ) => {
        ctx?.report?.(stepsProgress);
        return { content: [{ type: "text" as const, text: "done" }] };
      },
    };

    const piToolDef = toPiToolDefinition(stepsTool);
    const fake = createFakePiSession("sess-steps");
    fake.setPromptBehavior(async () => {
      fake.emit({
        type: "tool_execution_start",
        toolCallId: "tc-steps-1",
        toolName: "demo_steps",
        args: {},
      });
      const result = await piToolDef.execute(
        "tc-steps-1",
        {},
        undefined,
        (partialResult) => {
          fake.emit({
            type: "tool_execution_update",
            toolCallId: "tc-steps-1",
            toolName: "demo_steps",
            partialResult,
          });
        },
        { cwd: "/tmp/demo" } as never,
      );
      fake.emit({
        type: "tool_execution_end",
        toolCallId: "tc-steps-1",
        toolName: "demo_steps",
        result,
        isError: false,
      });
    });

    const runtime = createPiRuntime({
      sessionFactory: async () => ({ session: fake.session }),
    });
    const session = await runtime.createSession({
      cwd: "/tmp/demo",
      tools: [stepsTool],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.prompt({ text: "run demo_steps" })) {
      events.push(ev);
    }

    const updates = events.filter(
      (e): e is Extract<RuntimeEvent, { type: "tool.update" }> =>
        e.type === "tool.update",
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]?.id).toBe("tc-steps-1");
    expect(updates[0]?.progress).toEqual(stepsProgress);
  });

  it("builds corrective guidance for unknown tool calls", async () => {
    const {
      buildToolNotFoundGuidance,
      resolveEnabledPiBuiltinTools,
    } = await import("../src/pi-runtime.ts");

    // Case-insensitive close match gets an exact-match hint plus suggestions
    const casingGuidance = buildToolNotFoundGuidance(
      "Bash",
      ["bash", "read", "edit", "write"],
      [],
    );
    expect(casingGuidance).toContain("`bash` (exact match");
    expect(casingGuidance).toContain("Available tools in this session");
    expect(casingGuidance).toContain("do not retry");

    // Disabled built-in is reported as contextually unavailable, not missing
    const readOnlyGuidance = buildToolNotFoundGuidance(
      "bash",
      ["read"],
      ["bash", "edit", "write"],
    );
    expect(readOnlyGuidance).toContain("exists but is not available in this session");
    expect(readOnlyGuidance).toContain("read-only");

    // Close names are suggested via edit distance
    const typoGuidance = buildToolNotFoundGuidance(
      "grep_tool",
      ["grep", "read", "bash"],
      [],
    );
    expect(typoGuidance).toContain("`grep`");

    // No tools at all yields an explicit empty-state message
    const emptyGuidance = buildToolNotFoundGuidance("bash", [], ["bash"]);
    expect(emptyGuidance).toContain("No tools are available in this session");

    // Builtin resolution mirrors computePiToolModifiers
    const ro = resolveEnabledPiBuiltinTools(
      undefined,
      { readOnly: true },
      false,
    );
    expect(ro.enabled).toEqual(["read"]);
    expect(ro.disabled).toEqual(["bash", "edit", "write"]);
    const toolless = resolveEnabledPiBuiltinTools([], undefined, true);
    expect(toolless.enabled).toEqual([]);
    expect(toolless.disabled).toEqual(["read", "bash", "edit", "write"]);
  });

  it("message_end guidance extension rewrites not-found tool results", async () => {
    const { createToolNotFoundGuidanceExtension } = await import(
      "../src/pi-runtime.ts"
    );
    const handlers = new Map<string, (event: unknown) => unknown>();
    const factory = createToolNotFoundGuidanceExtension({
      getAvailableToolNames: () => ["bash", "read", "edit"],
      getUnavailableToolNames: () => [],
    });
    factory({
      on(event: string, handler: (event: unknown) => unknown) {
        handlers.set(event, handler);
        return () => {};
      },
    } as never);
    const handler = handlers.get("message_end");
    expect(handler).toBeDefined();

    const rewritten = handler!({
      type: "message_end",
      message: {
        role: "toolResult",
        isError: true,
        content: [{ type: "text", text: "Tool bashh not found" }],
      },
    }) as { message?: { content: Array<{ text: string }> } } | undefined;
    expect(rewritten?.message).toBeDefined();
    const text = rewritten!.message!.content[0]!.text;
    expect(text).toContain("Tool bashh not found");
    expect(text).toContain("Closest available tools");
    expect(text).toContain("`bash`");

    // Non-error and non-matching messages pass through untouched
    expect(
      handler!({
        type: "message_end",
        message: {
          role: "toolResult",
          isError: false,
          content: [{ type: "text", text: "ok" }],
        },
      }),
    ).toBeUndefined();
    expect(
      handler!({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Tool bash not found" }],
        },
      }),
    ).toBeUndefined();
    // Already-guided results are not rewritten twice
    expect(
      handler!({
        type: "message_end",
        message: {
          role: "toolResult",
          isError: true,
          content: [
            {
              type: "text",
              text: "Tool bash not found\n\nAvailable tools in this session: `read`.",
            },
          ],
        },
      }),
    ).toBeUndefined();
  });

  it("evaluates tool permissions via toolClass (including dynamic toolClass) without hardcoded tool lists", async () => {
    let gateFn:
      | ((
          toolCallId: string,
          toolName: string,
          input: Record<string, unknown>,
        ) => Promise<{ block: true; reason?: string } | undefined>)
      | undefined;

    const fake = createFakePiSession("sess-perm-class");
    const runtime = createPiRuntime({
      sessionFactory: async (_opts, gate) => {
        gateFn = gate;
        return { session: fake.session };
      },
    });

    const dynamicReadTool = {
      name: "read",
      description: "Core read",
      inputSchema: { type: "object" },
      toolClass: (input: Readonly<Record<string, unknown>>) =>
        typeof input.path === "string" && input.path.startsWith("https://")
          ? ("network" as const)
          : ("read-only" as const),
      execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    };

    const session = await runtime.createSession({
      cwd: "/tmp/demo",
      permissionMode: "default",
      tools: [dynamicReadTool],
    });

    // Local read -> read-only -> allowed in default mode
    expect(await gateFn?.("tc-1", "read", { path: "README.md" })).toBeUndefined();

    // URL read -> network -> blocked/requires approval in default mode (no active prompt queue -> blocked)
    const urlRes = await gateFn?.("tc-2", "read", { path: "https://example.com" });
    expect(urlRes?.block).toBe(true);

    // Switch to auto mode -> network is allowed without approval
    await session.setPermissionMode?.("auto");
    expect(
      await gateFn?.("tc-3", "read", { path: "https://example.com" }),
    ).toBeUndefined();
  });

  it("emits model.resolved on first responseModel and deduplicates within a message", async () => {
    const { createEventMapperState, mapPiEvent } = await import("../src/event-mapper.ts");
    const state = createEventMapperState();

    // First streaming delta with routed responseModel emits model.resolved + text.delta
    const first = mapPiEvent(
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta: "Hello",
          partial: {
            role: "assistant",
            model: "group/team-coder-medium",
            responseModel: "cursor/composer-2.5",
            responseId: "resp-1",
          },
        },
      },
      state,
    );
    expect(first).toEqual([
      {
        type: "model.resolved",
        servedModel: "cursor/composer-2.5",
        via: "group/team-coder-medium",
        responseId: "resp-1",
      },
      { type: "text.delta", text: "Hello" },
    ]);

    // Subsequent delta with same responseModel is deduplicated
    const second = mapPiEvent(
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta: " world",
          partial: {
            role: "assistant",
            model: "group/team-coder-medium",
            responseModel: "cursor/composer-2.5",
            responseId: "resp-1",
          },
        },
      },
      state,
    );
    expect(second).toEqual([{ type: "text.delta", text: " world" }]);

    // Routing prefixes or provider-prefixed echoes of the requested model are never treated as concrete served models
    const ignored = mapPiEvent(
      {
        type: "message_end",
        message: {
          role: "assistant",
          model: "group/team-coder-medium",
          responseModel: "gateway/group/team-coder-medium",
        },
      },
      state,
    );
    expect(ignored).toEqual([]);
  });

  it("maps opt-in sessionAffinity and inputModalities without affecting non-affinity providers", () => {
    // Non-affinity provider (default): compat remains undefined, input defaults to ["text", "image"]
    const standardEntry = toPiModelEntry(
      {
        id: "deepseek-r1",
        name: "DeepSeek R1",
        api: "openai-completions",
      },
      "https://api.example.com/v1",
    );
    expect(standardEntry.type).toBe("chat");
    if (standardEntry.type === "chat") {
      expect(standardEntry.compat).toBeUndefined();
      expect(standardEntry.input).toEqual(["text", "image"]);
    }

    // Opt-in sessionAffinity on openai-completions & anthropic-messages attaches sendSessionAffinityHeaders
    const cliBridgeEntry = toPiModelEntry(
      {
        id: "native-agy/gemini-4-carbon",
        name: "Gemini 4 Carbon",
        api: "openai-completions",
        inputModalities: ["text"],
      },
      "http://127.0.0.1:3425/v1",
      { defaultApi: "openai-completions", sessionAffinity: true },
    );
    if (cliBridgeEntry.type === "chat") {
      expect(cliBridgeEntry.compat).toEqual({
        sendSessionAffinityHeaders: true,
      });
      expect(cliBridgeEntry.input).toEqual(["text"]);
      expect(fromPiModel(cliBridgeEntry, true).inputModalities).toEqual([
        "text",
      ]);
    }

    const anthropicGatewayEntry = toPiModelEntry(
      {
        id: "auto/claude-opus-5.5",
        name: "Claude Opus 5.5",
        api: "anthropic-messages",
      },
      "http://127.0.0.1:3425/v1",
      { defaultApi: "openai-completions", sessionAffinity: true },
    );
    if (anthropicGatewayEntry.type === "chat") {
      expect(anthropicGatewayEntry.compat).toEqual({
        sendSessionAffinityHeaders: true,
        forceAdaptiveThinking: true,
      });
    }

    // openai-responses natively forwards session-id / prompt_cache_key and never gets invalid compat keys
    const responsesGatewayEntry = toPiModelEntry(
      {
        id: "gpt-5.2",
        name: "GPT-5.2",
        api: "openai-responses",
      },
      "http://127.0.0.1:3425/v1",
      { defaultApi: "openai-completions", sessionAffinity: true },
    );
    if (responsesGatewayEntry.type === "chat") {
      expect(responsesGatewayEntry.compat).toBeUndefined();
    }
  });

  it("refreshes live custom tool schemas and active tool list via updateTools()", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-updatetools-"));
    try {
      const runtime = createPiRuntime({ agentDir: path.join(tmpDir, "pi") });
      const session = await runtime.createSession({
        cwd: tmpDir,
        ephemeral: true,
        tools: [
          {
            name: "edit",
            description: "Hashline v2 primary description",
            inputSchema: {
              type: "object",
              required: ["patch"],
              properties: { patch: { type: "string" } },
            },
            async execute() {
              return { content: [{ type: "text", text: "hashline" }] };
            },
          },
          {
            name: "web_search",
            description: "Search the web",
            inputSchema: { type: "object", properties: {} },
            async execute() {
              return { content: [{ type: "text", text: "ok" }] };
            },
          },
        ],
      });

      expect(typeof session.updateTools).toBe("function");
      await session.updateTools!([
        {
          name: "edit",
          description: "Replace mode primary description",
          inputSchema: {
            type: "object",
            required: ["path", "oldText", "newText"],
            properties: {
              path: { type: "string" },
              oldText: { type: "string" },
              newText: { type: "string" },
            },
          },
          async execute() {
            return { content: [{ type: "text", text: "replace" }] };
          },
        },
      ]);

      // Verify internal PI AgentSession active tools reflect updated `edit` and dropped `web_search`
      const internalPi = (session as unknown as { session: { agent: { state: { tools: Array<{ name: string; description: string }> } } } }).session;
      const editTool = internalPi.agent.state.tools.find((t) => t.name === "edit");
      expect(editTool?.description).toContain("Replace mode primary description");
      expect(
        internalPi.agent.state.tools.some((t) => t.name === "web_search"),
      ).toBe(false);

      await session.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("updates tools and MCP servers after a live prompt context update", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-context-tools-"));
    const mk = (name: string) => ({
      name,
      description: name,
      inputSchema: { type: "object" },
      execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    });
    try {
      const session = await createPiRuntime({
        agentDir: path.join(tmpDir, "pi"),
      }).createSession({
        cwd: tmpDir,
        systemPrompt: "old prompt",
        tools: [mk("alpha"), mk("beta")],
      });
      const inner = (
        session as unknown as {
          session: {
            getActiveToolNames(): string[];
            _baseSystemPromptOptions: {
              appendSystemPrompt?: string;
              contextFiles?: { path: string; content: string }[];
            };
          };
        }
      ).session;

      // Same order as a model switch on an idle session; repeat to cover later switches.
      for (const [round, tool] of ["gamma", "delta"].entries()) {
        await session.updatePromptContext!({
          skills: [],
          contextFiles: [{ path: "AGENTS.md", content: `rules ${round}` }],
          systemPrompt: `new prompt ${round}`,
        });
        await session.updateTools!([mk("alpha"), mk(tool)]);
        await session.updateMcpServers!([]);

        const active = inner.getActiveToolNames();
        expect(active).toContain("alpha");
        expect(active).toContain(tool);
        expect(active).not.toContain("beta");
        expect(inner._baseSystemPromptOptions.appendSystemPrompt).toBe(
          `new prompt ${round}`,
        );
        expect(inner._baseSystemPromptOptions.contextFiles).toEqual([
          { path: "AGENTS.md", content: `rules ${round}` },
        ]);
      }
      expect(inner.getActiveToolNames()).not.toContain("gamma");
      await session.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps Core-injected read/bash active when resuming a transcript with a recorded tool loadout", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-resume-loadout-"));
    const mk = (name: string) => ({
      name,
      description: name,
      inputSchema: { type: "object" },
      execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    });
    interface PiInner {
      readonly session: {
        readonly agent: { readonly state: { readonly tools: readonly { readonly name: string }[] } };
        readonly sessionManager: { appendMessage(m: unknown): void };
      };
    }
    try {
      const agentDir = path.join(tmpDir, "pi");
      // Team lead surface: Core read/bash, no edit/write.
      const tools = [mk("read"), mk("bash"), mk("grep"), mk("task")];
      const first = await createPiRuntime({ agentDir }).createSession({ cwd: tmpDir, tools });
      const firstInner = first as unknown as PiInner;
      firstInner.session.sessionManager.appendMessage({
        role: "system",
        content: "",
        toolsAdded: tools.map((t) => ({ name: t.name, description: t.name, parameters: {} })),
        timestamp: Date.now(),
      });
      firstInner.session.sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
      firstInner.session.sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "x",
        provider: "x",
        model: "x",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      });
      const ref = first.ref;
      await first.dispose();

      const resumed = await createPiRuntime({ agentDir }).resumeSession(ref, { cwd: tmpDir, tools });
      const names = (resumed as unknown as PiInner).session.agent.state.tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["read", "bash", "grep", "task"]));
      // PI built-ins Core left out must not leak back in.
      expect(names).not.toContain("edit");
      expect(names).not.toContain("write");
      await resumed.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits session_shutdown on session.dispose() so stdio MCP server child processes terminate cleanly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-mcp-dispose-"));
    let spawnedPid = 0;
    try {
      const pidFile = path.join(tmpDir, "mcp.pid");
      const mcpScript = path.join(tmpDir, "mock-mcp-server.mjs");
      fs.writeFileSync(
        mcpScript,
        [
          'import * as fs from "node:fs";',
          'import * as readline from "node:readline";',
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          "const rl = readline.createInterface({ input: process.stdin });",
          "rl.on('line', (line) => {",
          "  if (!line.trim()) return;",
          "  try {",
          "    const msg = JSON.parse(line);",
          "    if (msg.method === 'initialize') {",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0.0' } } }) + '\\n');",
          "    } else if (msg.method === 'tools/list') {",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }) + '\\n');",
          "    } else if (msg.id !== undefined) {",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');",
          "    }",
          "  } catch {}",
          "});",
          "setInterval(() => {}, 30_000);",
        ].join("\n"),
      );

      const runtime = createPiRuntime({ agentDir: path.join(tmpDir, "pi-agent") });
      const session = await runtime.createSession({
        cwd: tmpDir,
        mcpServers: [
          {
            name: "mock-stdio",
            transport: "stdio",
            command: process.execPath,
            args: [mcpScript],
          },
        ],
      });

      const deadline = Date.now() + 5000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(fs.existsSync(pidFile)).toBe(true);
      spawnedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(spawnedPid).toBeGreaterThan(1);

      const isProcessAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(isProcessAlive(spawnedPid)).toBe(true);

      await session.dispose();

      const exitDeadline = Date.now() + 3000;
      while (isProcessAlive(spawnedPid) && Date.now() < exitDeadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(isProcessAlive(spawnedPid)).toBe(false);
      spawnedPid = 0;
    } finally {
      if (spawnedPid > 1) {
        try {
          process.kill(spawnedPid, "SIGKILL");
        } catch {
          // already exited
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("maps tool result image blocks to PI image content", async () => {
    const { toPiToolDefinition } = await import("../src/pi-runtime.ts");
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const piTool = toPiToolDefinition({
      name: "read",
      description: "Read file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      async execute() {
        return {
          content: [
            { type: "text", text: "[pic.png] Image (image/png, 8 bytes)." },
            { type: "image", data: pngBase64, mimeType: "image/png" },
          ],
        };
      },
    });

    const result = await piTool.execute(
      "call-img-1",
      { path: "pic.png" },
      undefined,
      undefined,
      { cwd: "/tmp" } as never,
    );

    expect(result.content).toEqual([
      { type: "text", text: "[pic.png] Image (image/png, 8 bytes)." },
      { type: "image", data: pngBase64, mimeType: "image/png" },
    ]);
  });

  it("waits out _isEmittingAgentSettled and passes streamingBehavior='followUp' when PI is still streaming", async () => {
    const listeners = new Set<(ev: unknown) => void>();
    const state = {
      _isEmittingAgentSettled: true,
      isStreaming: false,
      isCompacting: false,
      isIdle: true,
    };
    const promptCalls: Array<{
      text: string;
      streamingBehavior?: "steer" | "followUp";
      observedSettledFlag: boolean;
    }> = [];
    let idleResolver: (() => void) | undefined;

    const customSession = {
      sessionId: "sess-496-race",
      get _isEmittingAgentSettled() {
        return state._isEmittingAgentSettled;
      },
      get isStreaming() {
        return state.isStreaming;
      },
      get isCompacting() {
        return state.isCompacting;
      },
      get isIdle() {
        return state.isIdle;
      },
      async waitForIdle() {
        if (state.isIdle && !state.isStreaming) return;
        await new Promise<void>((resolve) => {
          idleResolver = resolve;
        });
      },
      subscribe(fn: (ev: unknown) => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      async prompt(
        text: string,
        opts?: { readonly streamingBehavior?: "steer" | "followUp" },
      ) {
        promptCalls.push({
          text,
          streamingBehavior: opts?.streamingBehavior,
          observedSettledFlag: state._isEmittingAgentSettled,
        });
        if (state.isStreaming && !opts?.streamingBehavior) {
          throw new Error(
            "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
          );
        }
        if (state.isStreaming) {
          // Simulate queued followUp finishing asynchronously on waitForIdle
          setTimeout(() => {
            for (const fn of listeners) {
              fn({
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", delta: "queued-ok" },
              });
              fn({ type: "agent_end", messages: [] });
            }
            state.isStreaming = false;
            state.isIdle = true;
            idleResolver?.();
          }, 15);
          return;
        }
        for (const fn of listeners) {
          fn({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", delta: "settled-ok" },
          });
          fn({ type: "agent_end", messages: [] });
        }
      },
      async abort() {},
      async setModel() {},
    };

    const runtime = createPiRuntime({
      sessionFactory: async () => ({ session: customSession as never }),
    });
    const session = await runtime.createSession({ cwd: "/tmp/demo" });

    // Clear `_isEmittingAgentSettled` on next macrotask; prompt1 must wait for it instead of calling while true
    setTimeout(() => {
      state._isEmittingAgentSettled = false;
    }, 5);
    const events1 = [];
    for await (const ev of session.prompt({ text: "turn-after-settled" })) {
      events1.push(ev);
    }
    expect(promptCalls[0]?.observedSettledFlag).toBe(false);
    expect(events1.some((e) => e.type === "turn.end" && e.reason === "done")).toBe(true);

    // Now simulate PI still streaming when prompt2 arrives -> passes `streamingBehavior: "followUp"` and waits for idle
    state.isStreaming = true;
    state.isIdle = false;
    const events2 = [];
    for await (const ev of session.prompt({ text: "turn-while-streaming" })) {
      events2.push(ev);
    }
    expect(promptCalls[1]?.streamingBehavior).toBe("followUp");
    expect(events2.some((e) => e.type === "text.delta" && e.text === "queued-ok")).toBe(
      true,
    );
    expect(events2.some((e) => e.type === "turn.end" && e.reason === "done")).toBe(true);
  });

  it("resumes a real PI session file in a new cwd with messages & tool results intact, leaves earlier disk entries unchanged, and never returns an active session with a mismatched cwd", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-move-resume-"));
    const dirA = path.join(tmpDir, "dir-a");
    const dirB = path.join(tmpDir, "dir-b");
    const dirC = path.join(tmpDir, "dir-c");
    const agentDir = path.join(tmpDir, "pi-agent");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(dirC, { recursive: true });

    interface PiInner {
      readonly session: {
        readonly agent: {
          readonly state: {
            readonly messages: readonly {
              readonly role: string;
              readonly content: unknown;
              readonly toolCallId?: string;
            }[];
          };
        };
        readonly sessionManager: {
          appendMessage(m: unknown): void;
          getSessionFile(): string | undefined;
          getCwd(): string;
        };
      };
    }

    try {
      const runtime1 = createPiRuntime({ agentDir });
      const created = await runtime1.createSession({ cwd: dirA });
      const createdInner = created as unknown as PiInner;
      const now = Date.now();
      createdInner.session.sessionManager.appendMessage({
        role: "user",
        content: "Inspect alpha.txt",
        timestamp: now,
      });
      createdInner.session.sessionManager.appendMessage({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "read",
            arguments: { path: "alpha.txt" },
          },
        ],
        api: "x",
        provider: "x",
        model: "x",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: now + 1,
      });
      createdInner.session.sessionManager.appendMessage({
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "ALPHA_FILE_CONTENTS_972" }],
        isError: false,
        timestamp: now + 2,
      });
      createdInner.session.sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "alpha.txt contains ALPHA_FILE_CONTENTS_972" }],
        api: "x",
        provider: "x",
        model: "x",
        usage: {
          input: 20,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 30,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: now + 3,
      });

      const sessionFile = createdInner.session.sessionManager.getSessionFile();
      expect(sessionFile).toBeTruthy();
      expect(fs.existsSync(sessionFile!)).toBe(true);
      const originalDiskContent = fs.readFileSync(sessionFile!, "utf8");
      const ref = created.ref;

      // 1. Even while STILL active in dirA (simulating a failed dispose), resumeSession
      //    for dirB must NEVER return the active dirA handle; it must re-open in dirB.
      const resumedWhileActive = await runtime1.resumeSession(ref, { cwd: dirB });
      expect(resumedWhileActive).not.toBe(created);
      const innerB = resumedWhileActive as unknown as PiInner;
      expect(fs.realpathSync(innerB.session.sessionManager.getCwd())).toBe(
        fs.realpathSync(dirB),
      );
      expect(
        innerB.session.agent.state.messages.some(
          (m) => m.role === "user" && m.content === "Inspect alpha.txt",
        ),
      ).toBe(true);
      expect(
        innerB.session.agent.state.messages.some(
          (m) =>
            m.role === "toolResult" &&
            m.toolCallId === "call-1" &&
            JSON.stringify(m.content).includes("ALPHA_FILE_CONTENTS_972"),
        ),
      ).toBe(true);
      await resumedWhileActive.dispose();

      // 2. Fresh runtime instance (simulating Core restart) resumes from disk in dirC
      const runtime2 = createPiRuntime({ agentDir });
      const resumedAfterRestart = await runtime2.resumeSession(
        { runtimeId: ref.runtimeId, sessionId: ref.sessionId, cwd: dirC },
        { cwd: dirC },
      );
      const innerC = resumedAfterRestart as unknown as PiInner;
      expect(fs.realpathSync(innerC.session.sessionManager.getCwd())).toBe(
        fs.realpathSync(dirC),
      );
      expect(innerC.session.agent.state.messages.map((m) => m.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      // Earlier entries on disk must remain byte-for-byte unchanged
      const afterDiskContent = fs.readFileSync(sessionFile!, "utf8");
      expect(afterDiskContent.startsWith(originalDiskContent)).toBe(true);
      await resumedAfterRestart.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("resumes a moved session from disk when more than 4096 other transcripts exist, finds renamed transcripts, and rejects truly missing transcripts", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mira-pi-move-resume-many-"),
    );
    const dirA = path.join(tmpDir, "dir-a");
    const dirB = path.join(tmpDir, "dir-b");
    const agentDir = path.join(tmpDir, "pi-agent");
    const sessionsDir = path.join(agentDir, "sessions");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });

    interface PiInner {
      readonly session: {
        readonly agent: {
          readonly state: {
            readonly messages: readonly {
              readonly role: string;
              readonly content: unknown;
            }[];
          };
        };
        readonly sessionManager: {
          appendMessage(m: unknown): void;
          getSessionFile(): string | undefined;
          getCwd(): string;
        };
      };
    }

    try {
      // Seed 4100 older valid small transcripts so the 4096-entry cache evicts
      // the newest entries when SessionManager.listAll iterates newest-first.
      const baseTime = Date.now() - 10_000_000;
      const oldIso = new Date(baseTime).toISOString();
      const oldMtime = new Date(baseTime);
      for (let i = 0; i < 4100; i++) {
        const id = `filler-${i}`;
        const filePath = path.join(sessionsDir, `${oldIso.replace(/[:.]/g, "-")}_${id}.jsonl`);
        const header = JSON.stringify({
          type: "session",
          version: 3,
          id,
          timestamp: oldIso,
          cwd: dirA,
        });
        fs.writeFileSync(filePath, `${header}\n`, "utf8");
        fs.utimesSync(filePath, oldMtime, oldMtime);
      }

      // Create the target session in dirA after the fillers so it is among the newest.
      const runtime1 = createPiRuntime({ agentDir });
      const created = await runtime1.createSession({ cwd: dirA });
      const createdInner = created as unknown as PiInner;
      const now = Date.now();
      createdInner.session.sessionManager.appendMessage({
        role: "user",
        content: "Keep me after move",
        timestamp: now,
      });
      createdInner.session.sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "MOVED_OK_118" }],
        api: "x",
        provider: "x",
        model: "x",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: now + 1,
      });

      const sessionFile = createdInner.session.sessionManager.getSessionFile();
      expect(sessionFile).toBeTruthy();
      expect(fs.existsSync(sessionFile!)).toBe(true);
      const ref = created.ref;
      await created.dispose();

      // 1. Fresh runtime resumes moved session in dirB despite >4096 other transcripts.
      const runtime2 = createPiRuntime({ agentDir });
      const resumed = await runtime2.resumeSession(
        { runtimeId: ref.runtimeId, sessionId: ref.sessionId, cwd: dirB },
        { cwd: dirB },
      );
      const resumedInner = resumed as unknown as PiInner;
      expect(resumedInner.session.sessionManager.getSessionFile()).toBe(
        sessionFile,
      );
      expect(
        resumedInner.session.agent.state.messages.some(
          (m) => m.role === "user" && m.content === "Keep me after move",
        ),
      ).toBe(true);
      expect(
        resumedInner.session.agent.state.messages.some(
          (m) =>
            m.role === "assistant" &&
            JSON.stringify(m.content).includes("MOVED_OK_118"),
        ),
      ).toBe(true);
      await resumed.dispose();

      // 2. Rename the transcript so its filename no longer contains the session ID.
      const renamedFile = path.join(sessionsDir, "renamed-transcript.jsonl");
      fs.renameSync(sessionFile!, renamedFile);
      const runtime3 = createPiRuntime({ agentDir });
      const resumedRenamed = await runtime3.resumeSession(
        { runtimeId: ref.runtimeId, sessionId: ref.sessionId, cwd: dirB },
        { cwd: dirB },
      );
      const renamedInner = resumedRenamed as unknown as PiInner;
      expect(renamedInner.session.sessionManager.getSessionFile()).toBe(
        renamedFile,
      );
      expect(
        renamedInner.session.agent.state.messages.some(
          (m) => m.role === "user" && m.content === "Keep me after move",
        ),
      ).toBe(true);
      await resumedRenamed.dispose();

      // 3. A truly missing transcript still rejects with the expected message.
      await expect(
        runtime3.resumeSession(
          {
            runtimeId: ref.runtimeId,
            sessionId: "does-not-exist-118",
            cwd: dirB,
          },
          { cwd: dirB },
        ),
      ).rejects.toThrow("could not be found on disk for resume");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
