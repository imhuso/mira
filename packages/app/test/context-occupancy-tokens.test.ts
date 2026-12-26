import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  TokenUsage,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LayeredConfigService } from "../src/config/index.ts";
import {
  SESSION_EVENT_TOPIC,
  SessionService,
  TeamModeService,
  type SessionRuntimeEventPayload,
} from "../src/index.ts";

const CONTEXT_WINDOW = 1_048_576;

const ISSUE_1063_LOW_USAGE: TokenUsage = {
  inputTokens: 695_136,
  outputTokens: 129_197,
  cacheReadTokens: 28_894_144,
  cacheWriteTokens: 0,
  reasoningTokens: 45_675,
  contextTokens: 82_593,
};

const ISSUE_1063_HIGH_USAGE: TokenUsage = {
  ...ISSUE_1063_LOW_USAGE,
  contextTokens: 900_000,
};

function createStubRuntime(usageQueue: TokenUsage[]) {
  let compactCalls = 0;
  const compactCallsAtPromptStart: number[] = [];
  let seq = 0;
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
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
    permissionModes: ["review", "default", "auto", "turbo"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  };
  const runtime: AgentRuntime = {
    id: "agy-stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels() {
      return [
        { id: "m1", name: "M1", provider: "agy-stub", contextWindow: CONTEXT_WINDOW },
        { id: "m2", name: "M2", provider: "agy-stub", contextWindow: CONTEXT_WINDOW },
      ];
    },
    async createSession(): Promise<RuntimeSession> {
      const id = `agy-s-${++seq}`;
      return {
        ref: { runtimeId: "agy-stub", sessionId: id },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          compactCallsAtPromptStart.push(compactCalls);
          const tokens = usageQueue.shift();
          if (tokens) {
            yield { type: "usage", tokens };
          }
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel() {},
        async compact() {
          compactCalls += 1;
          return {
            summary: "compacted",
            tokensBefore: 900_000,
            tokensAfter: 100_000,
          };
        },
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };
  return {
    runtime,
    getCompactCalls: () => compactCalls,
    getCompactCallsAtPromptStart: () => compactCallsAtPromptStart,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("context occupancy uses TokenUsage.contextTokens across app services", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function setupSessionEnv(usageQueue: TokenUsage[]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
    dirs.push(home, repo);
    fs.mkdirSync(path.join(repo, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".mira", "config.yml"),
      [
        "runtime: agy-stub",
        "compaction:",
        "  enabled: true",
        "  thresholdPercent: 80",
        "  keepRecentTokens: 20000",
        "  order: [compact]",
      ].join("\n"),
      "utf8",
    );

    const kernel = createKernel();
    const { runtime, getCompactCalls, getCompactCallsAtPromptStart } =
      createStubRuntime(usageQueue);
    kernel.contributions.add(RUNTIME_POINT, runtime, "agy-stub");
    kernel.services.register("runtime", runtime);
    kernel.services.register(
      "config.layered",
      new LayeredConfigService({
        globalConfigPath: path.join(home, "config.yml"),
        homeDir: home,
      }),
      "core",
    );
    kernel.services.register(
      "models",
      {
        listModels: async () => [
          { id: "m1", name: "M1", provider: "agy-stub", contextWindow: CONTEXT_WINDOW },
          { id: "m2", name: "M2", provider: "agy-stub", contextWindow: CONTEXT_WINDOW },
        ],
      },
      "core",
    );
    const sessions = new SessionService(kernel);
    return {
      kernel,
      sessions,
      repo,
      getCompactCalls,
      getCompactCallsAtPromptStart,
    };
  }

  it("does not trigger end-of-turn auto compaction when cumulative usage is huge but contextTokens is below threshold", async () => {
    const { sessions, repo, getCompactCalls } = setupSessionEnv([ISSUE_1063_LOW_USAGE]);
    const s = await sessions.createSession({
      cwd: repo,
      runtimeId: "agy-stub",
      model: { provider: "agy-stub", id: "m1" },
    });

    await sessions.prompt(s.id, { text: "turn 1" });
    await waitFor(() => sessions.getSession(s.id)?.status === "idle");

    expect(getCompactCalls()).toBe(0);
    await sessions.disposeSession(s.id);
  });

  it("reports context usage once a turn has been observed", async () => {
    const { sessions, repo } = setupSessionEnv([ISSUE_1063_LOW_USAGE]);
    const s = await sessions.createSession({
      cwd: repo,
      runtimeId: "agy-stub",
      model: { provider: "agy-stub", id: "m1" },
    });
    expect(await sessions.getContextUsage(s.id)).toBeUndefined();
    await sessions.prompt(s.id, { text: "turn 1" });
    expect(await sessions.getContextUsage(s.id)).toEqual({
      usedTokens: 82_593,
      windowTokens: CONTEXT_WINDOW,
    });
    await sessions.disposeSession(s.id);
  });

  it("triggers end-of-turn auto compaction when contextTokens reaches threshold", async () => {
    const { sessions, repo, getCompactCalls } = setupSessionEnv([ISSUE_1063_HIGH_USAGE]);
    const s = await sessions.createSession({
      cwd: repo,
      runtimeId: "agy-stub",
      model: { provider: "agy-stub", id: "m1" },
    });

    await sessions.prompt(s.id, { text: "turn 1" });
    await waitFor(() => sessions.getSession(s.id)?.status === "idle");

    expect(getCompactCalls()).toBe(1);
    await sessions.disposeSession(s.id);
  });

  it("does not trigger pre-send compaction after model switch when contextTokens is below threshold, and triggers when above", async () => {
    const { sessions, repo, getCompactCalls, getCompactCallsAtPromptStart } =
      setupSessionEnv([ISSUE_1063_LOW_USAGE, ISSUE_1063_HIGH_USAGE]);
    const s = await sessions.createSession({
      cwd: repo,
      runtimeId: "agy-stub",
      model: { provider: "agy-stub", id: "m1" },
    });

    // Turn 1: low contextTokens (82,593 / 1,048,576 = 7.9%)
    await sessions.prompt(s.id, { text: "turn 1" });
    await waitFor(() => sessions.getSession(s.id)?.status === "idle");
    expect(getCompactCalls()).toBe(0);

    // Switch model -> arms pendingModelSwitchCompaction -> next prompt must NOT compact before sending
    await sessions.setModel(s.id, { provider: "agy-stub", id: "m2" });
    await sessions.prompt(s.id, { text: "turn 2" });
    await waitFor(() => sessions.getSession(s.id)?.status === "idle");
    expect(getCompactCallsAtPromptStart()[1]).toBe(0);
    // Turn 2 reported HIGH contextTokens (900,000 / 1,048,576 = 85.8%), so end-of-turn compacts once.
    expect(getCompactCalls()).toBe(1);

    // Switch back to m1 after turn 2's end-of-turn compaction dropped observed context to 100,000
    await sessions.setModel(s.id, { provider: "agy-stub", id: "m1" });
    await sessions.prompt(s.id, { text: "turn 3" });
    await waitFor(() => sessions.getSession(s.id)?.status === "idle");
    expect(getCompactCallsAtPromptStart()[2]).toBe(1);
    expect(getCompactCalls()).toBe(1);

    await sessions.disposeSession(s.id);
  });

  it("triggers pre-send compaction after model switch when last observed contextTokens is at or above threshold", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sw-home-"));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sw-repo-"));
    dirs.push(home, repo);
    fs.mkdirSync(path.join(repo, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".mira", "config.yml"),
      [
        "runtime: agy-stub",
        "compaction:",
        "  enabled: true",
        "  thresholdPercent: 95",
        "  keepRecentTokens: 20000",
        "  order: [compact]",
      ].join("\n"),
      "utf8",
    );

    const kernel = createKernel();
    const { runtime, getCompactCalls } = createStubRuntime([
      { ...ISSUE_1063_LOW_USAGE, contextTokens: 900_000 },
    ]);
    kernel.contributions.add(RUNTIME_POINT, runtime, "agy-stub");
    kernel.services.register("runtime", runtime);
    kernel.services.register(
      "config.layered",
      new LayeredConfigService({
        globalConfigPath: path.join(home, "config.yml"),
        homeDir: home,
      }),
      "core",
    );
    kernel.services.register(
      "models",
      {
        listModels: async () => [
          { id: "m1", name: "M1", provider: "agy-stub", contextWindow: CONTEXT_WINDOW },
          { id: "m2", name: "M2", provider: "agy-stub", contextWindow: CONTEXT_WINDOW },
        ],
      },
      "core",
    );
    const sessions = new SessionService(kernel);
    const s = await sessions.createSession({
      cwd: repo,
      runtimeId: "agy-stub",
      model: { provider: "agy-stub", id: "m1" },
    });

    // Turn 1: 900,000 < 95% threshold -> no end-of-turn compaction
    await sessions.prompt(s.id, { text: "turn 1" });
    await waitFor(() => sessions.getSession(s.id)?.status === "idle");
    expect(getCompactCalls()).toBe(0);

    // Lower threshold to 80%, switch model, send turn 2 -> pre-send compaction MUST fire
    fs.writeFileSync(
      path.join(repo, ".mira", "config.yml"),
      [
        "runtime: agy-stub",
        "compaction:",
        "  enabled: true",
        "  thresholdPercent: 80",
        "  keepRecentTokens: 20000",
        "  order: [compact]",
      ].join("\n"),
      "utf8",
    );
    (
      kernel.services.get("config.layered") as LayeredConfigService
    ).invalidateCache();
    await sessions.setModel(s.id, { provider: "agy-stub", id: "m2" });
    await sessions.prompt(s.id, { text: "turn 2" });
    await waitFor(() => sessions.getSession(s.id)?.status === "idle");
    expect(getCompactCalls()).toBe(1);

    await sessions.disposeSession(s.id);
  });

  it("uses contextTokens for team.guard.contextGate handoff in TeamModeService", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-tm-home-"));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-tm-repo-"));
    dirs.push(home, repo);
    fs.mkdirSync(path.join(repo, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".mira", "config.yml"),
      "team:\n  guard:\n    contextGate: 80\n",
      "utf8",
    );

    const kernel = createKernel();
    kernel.services.register(
      "config.layered",
      new LayeredConfigService({
        globalConfigPath: path.join(home, "config.yml"),
        homeDir: home,
      }),
      "core",
    );
    const handoffs = vi.fn();
    kernel.services.register(
      "sessions",
      {
        getSession: (id: string) => ({
          id,
          cwd: repo,
          model: { id: "m1", provider: "agy-stub" },
        }),
        notifySessionUpdated: () => undefined,
        requestContextHandoff: handoffs,
      },
      "core",
    );
    kernel.services.register(
      "models",
      {
        listModels: async () => [
          { id: "m1", provider: "agy-stub", contextWindow: CONTEXT_WINDOW },
        ],
      },
      "core",
    );
    const teamMode = new TeamModeService(kernel);
    await teamMode.setMode({ sessionId: "lead-1063", mode: "on", cwd: repo });

    // Seed context window cache via first low-usage event
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "lead-1063",
      event: { type: "usage", tokens: ISSUE_1063_LOW_USAGE },
    } satisfies SessionRuntimeEventPayload);
    await new Promise((r) => setTimeout(r, 20));

    const hook = teamMode.createLeadGuardHook();
    await hook.run({
      phase: "tool.before",
      sessionId: "lead-1063",
      cwd: repo,
      toolName: "task",
      args: { tasks: [{ agent: "coder", task: "do work" }] },
    });
    expect(handoffs).not.toHaveBeenCalled();

    // Now emit high contextTokens (>= 80% of 1,048,576) -> MUST trigger handoff
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "lead-1063",
      event: { type: "usage", tokens: ISSUE_1063_HIGH_USAGE },
    } satisfies SessionRuntimeEventPayload);

    await hook.run({
      phase: "tool.before",
      sessionId: "lead-1063",
      cwd: repo,
      toolName: "task",
      args: { tasks: [{ agent: "coder", task: "do work" }] },
    });
    expect(handoffs).toHaveBeenCalledTimes(1);
    expect(handoffs).toHaveBeenCalledWith(
      "lead-1063",
      expect.stringContaining("contextGate"),
    );

    teamMode.dispose();
  });
});
