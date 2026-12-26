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
  EventAppendInput,
  EventQuery,
  Store,
  StoredEvent,
} from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  LayeredConfigService,
  sanitizePromptSuggestion,
  SESSION_PROMPT_SUGGESTION_UPDATED_TOPIC,
  type SessionPromptSuggestionUpdatedPayload,
  type SessionSummary,
} from "../src/index.ts";

function createSuggestionRuntime(
  suggestionReply: () => string,
): {
  readonly runtime: AgentRuntime;
  readonly suggestionCalls: {
    systemPrompt?: string;
    text: string;
    sessionOpts: SessionOptions;
  }[];
} {
  const suggestionCalls: {
    systemPrompt?: string;
    text: string;
    sessionOpts: SessionOptions;
  }[] = [];
  let seq = 0;

  const makeSession = (
    id: string,
    opts: SessionOptions,
  ): RuntimeSession => ({
    ref: { runtimeId: "fake-suggest", sessionId: id, cwd: opts.cwd },
    async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
      const isSuggestionCall = Boolean(
        opts.systemPrompt?.includes("Predict the single most likely next short prompt"),
      );
      if (isSuggestionCall) {
        suggestionCalls.push({
          systemPrompt: opts.systemPrompt,
          text: input.text,
          sessionOpts: opts,
        });
        yield { type: "text.delta", text: suggestionReply() };
        yield { type: "turn.end", reason: "done" };
        return;
      }
      yield {
        type: "text.delta",
        text: `Implemented changes for: ${input.text}`,
      };
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });

  const runtime: AgentRuntime = {
    id: "fake-suggest",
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
      return [{ id: "test-model", provider: "test", name: "Test Model" }];
    },
    async createSession(opts: SessionOptions) {
      return makeSession(`rt-${++seq}`, opts);
    },
    async resumeSession(ref) {
      return makeSession(ref.sessionId, { cwd: ref.cwd ?? "" });
    },
  };

  return { runtime, suggestionCalls };
}

function createInMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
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

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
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

describe("sanitizePromptSuggestion", () => {
  it("strips quotes, list markers, prefixes, and returns null for NONE", () => {
    expect(sanitizePromptSuggestion('"运行测试验证一下"')).toBe("运行测试验证一下");
    expect(sanitizePromptSuggestion("- Run unit tests\nsecond line")).toBe(
      "Run unit tests",
    );
    expect(sanitizePromptSuggestion("建议：帮我提交代码")).toBe("帮我提交代码");
    expect(sanitizePromptSuggestion("NONE")).toBeNull();
    expect(sanitizePromptSuggestion("无")).toBeNull();
    expect(sanitizePromptSuggestion("   \n  ")).toBeNull();
  });
});

describe("session prompt suggestions", () => {
  it("auto-generates after turn completion, clears on next prompt, and supports session.suggest force/clear", async () => {
    const homeDir = makeTempDir("mira-suggest-home-");
    const projectDir = makeTempDir("mira-suggest-proj-");
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("store", store);
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(homeDir, "config.yml"),
      homeDir,
    });
    layered.set(
      "modelRoles",
      { smol: { model: "test/test-model", label: "Smol" } },
      { scope: "global" },
    );
    kernel.services.register("config.layered", layered);

    let nextSuggestion = '"运行测试验证一下"';
    const { runtime, suggestionCalls } = createSuggestionRuntime(
      () => nextSuggestion,
    );
    kernel.services.register("runtime", runtime);

    const router = new CoreRpcRouter(kernel);
    const emitted: SessionPromptSuggestionUpdatedPayload[] = [];
    kernel.events.on<SessionPromptSuggestionUpdatedPayload>(
      SESSION_PROMPT_SUGGESTION_UPDATED_TOPIC,
      (payload) => emitted.push(payload),
    );

    const created = (await router.dispatch("session.create", {
      cwd: projectDir,
      model: { provider: "test", id: "test-model" },
    })) as SessionSummary;

    await router.dispatch("session.prompt", {
      sessionId: created.id,
      text: "帮我修复登录按钮的样式问题",
      wait: true,
    });

    // Wait briefly for the background suggestion task to settle.
    for (let i = 0; i < 40; i++) {
      if (emitted.some((e) => e.suggestion !== null)) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(suggestionCalls.length).toBeGreaterThanOrEqual(1);
    expect(suggestionCalls[0]!.sessionOpts.ephemeral).toBe(true);
    expect(suggestionCalls[0]!.sessionOpts.tools).toEqual([]);
    expect(suggestionCalls[0]!.sessionOpts.mcpServers).toEqual([]);
    expect(suggestionCalls[0]!.sessionOpts.skills).toEqual([]);
    expect(suggestionCalls[0]!.sessionOpts.contextFiles).toEqual([]);
    const cached = (await router.dispatch("session.suggest", {
      sessionId: created.id,
    })) as {
      suggestion: { text: string; model?: string } | null;
      generated: boolean;
      reason?: string;
    };
    expect(cached.suggestion?.text).toBe("运行测试验证一下");
    expect(cached.generated).toBe(false);
    expect(cached.reason).toBe("cached");

    // Force regeneration picks up updated prediction.
    nextSuggestion = "把改动提交并推送到远端";
    const forced = (await router.dispatch("session.suggest", {
      sessionId: created.id,
      force: true,
    })) as {
      suggestion: { text: string } | null;
      generated: boolean;
    };
    expect(forced.generated).toBe(true);
    expect(forced.suggestion?.text).toBe("把改动提交并推送到远端");

    // Clear removes suggestion and emits null.
    const cleared = (await router.dispatch("session.suggest", {
      sessionId: created.id,
      clear: true,
    })) as {
      suggestion: null;
      reason?: string;
    };
    expect(cleared.suggestion).toBeNull();
    expect(cleared.reason).toBe("cleared");
    expect(emitted[emitted.length - 1]?.suggestion).toBeNull();

    // Disabling via config prevents automatic generation.
    await router.dispatch("config.set", {
      key: "session.promptSuggestion.enabled",
      value: false,
    });
    const callsBeforeDisabled = suggestionCalls.length;
    await router.dispatch("session.prompt", {
      sessionId: created.id,
      text: "再检查一下边界情况",
      wait: true,
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(suggestionCalls.length).toBe(callsBeforeDisabled);

    const disabledRes = (await router.dispatch("session.suggest", {
      sessionId: created.id,
    })) as { suggestion: null; reason?: string };
    expect(disabledRes.reason).toBe("disabled");
  });

  it("skips auto-suggestions for non-interactive turns (inbox/system/programmatic/away/automation) and avoids strong fallback unless forced", async () => {
    const homeDir = makeTempDir("mira-suggest-gate-home-");
    const projectDir = makeTempDir("mira-suggest-gate-proj-");
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("store", store);
    let away = false;
    kernel.services.register("presence", {
      isAway: () => away,
      hydrate: async () => {},
    });

    const layered = new LayeredConfigService({
      globalConfigPath: path.join(homeDir, "config.yml"),
      homeDir,
    });
    layered.set(
      "modelRoles",
      { smol: { model: "test/test-model", label: "Smol" } },
      { scope: "global" },
    );
    kernel.services.register("config.layered", layered);

    const { runtime, suggestionCalls } = createSuggestionRuntime(
      () => '"下一步建议"',
    );
    kernel.services.register("runtime", runtime);

    const router = new CoreRpcRouter(kernel);
    const sessions = kernel.services.get<
      import("../src/session-service.ts").SessionService
    >("sessions");

    const session = await sessions.createSession({
      cwd: projectDir,
      model: { provider: "test", id: "test-model" },
    });

    // Programmatic, inbox, system, and away turns must not trigger background suggestions
    await sessions.prompt(session.id, { text: "auto task" }, { programmatic: true });
    await sessions.prompt(session.id, { text: "inbox report" }, { source: "inbox" });
    await sessions.prompt(session.id, { text: "reminder tick" }, { source: "system" });
    away = true;
    await sessions.prompt(session.id, { text: "user while away" });
    await new Promise((r) => setTimeout(r, 60));
    expect(suggestionCalls).toHaveLength(0);

    // Automation sessions also skip auto-suggestions even when present
    away = false;
    const autoSession = await sessions.createSession({
      cwd: projectDir,
      model: { provider: "test", id: "test-model" },
      metadata: { automationId: "daily-sync" },
    });
    await sessions.prompt(autoSession.id, { text: "daily job" });
    await new Promise((r) => setTimeout(r, 60));
    expect(suggestionCalls).toHaveLength(0);

    // When smol role is unavailable, auto-suggestion skips instead of falling back to main model,
    // whereas explicit force=true still falls back to main session model.
    layered.set("modelRoles", {}, { scope: "global" });
    await sessions.prompt(session.id, { text: "interactive turn without smol" });
    await new Promise((r) => setTimeout(r, 60));
    expect(suggestionCalls).toHaveLength(0);

    const forced = (await router.dispatch("session.suggest", {
      sessionId: session.id,
      force: true,
    })) as { suggestion: { text: string } | null; generated: boolean };
    expect(forced.generated).toBe(true);
    expect(forced.suggestion?.text).toBe("下一步建议");
    expect(suggestionCalls).toHaveLength(1);
  });
});
