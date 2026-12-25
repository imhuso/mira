import { describe, expect, it } from "vitest";
import { buildSessionOverview } from "../src/lib/session-overview.ts";
import { computeTurnFileStats } from "../src/lib/tool-display.ts";
import type {
  ChatMessage,
  DesktopModelEntry,
  SessionSummary,
  ToolCallItem,
  TurnStepUsage,
} from "../src/store/session/types.ts";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess-root",
    runtimeId: "pi",
    cwd: "/repo",
    status: "idle",
    createdAt: 1000,
    lastActiveAt: 2000,
    model: { provider: "anthropic", id: "claude-sonnet-4" },
    ...overrides,
  };
}

const MODEL_ENTRIES: readonly DesktopModelEntry[] = [
  {
    id: "claude-sonnet-4",
    name: "Claude Sonnet 4",
    ref: "anthropic/claude-sonnet-4",
    provider: "anthropic",
    providerLabel: "Anthropic",
    source: "runtime",
    available: true,
    contextWindow: 200_000,
  },
];

describe("buildSessionOverview", () => {
  it("reports empty activity for a brand-new draft session", () => {
    const res = buildSessionOverview({
      activeSession: null,
      sessions: [],
      messages: [],
      scopedMessages: [],
      sessionChangedFiles: [],
      toolStatsMap: new Map(),
      sessionUsage: { inputTokens: 0, outputTokens: 0, cost: 0 },
      modelEntries: MODEL_ENTRIES,
      effectiveCwd: "/repo",
    });

    expect(res.hasActivity).toBe(false);
    expect(res.turnCount).toBe(0);
    expect(res.touchedFiles).toEqual([]);
    expect(res.tools).toEqual([]);
    expect(res.childSessions).toEqual([]);
  });

  it("deduplicates touched files (modified first), reverses tool order, and aggregates context/cache/subagents", () => {
    const tcRead1: ToolCallItem = {
      id: "t1",
      name: "read",
      input: { path: "/repo/src/app.ts", offset: 10, limit: 30 },
      status: "done",
      startedAt: 100,
      endedAt: 160,
    };
    const tcRead2: ToolCallItem = {
      id: "t2",
      name: "read",
      input: { path: "/repo/src/app.ts", offset: 50, limit: 20 },
      status: "done",
      startedAt: 200,
      endedAt: 240,
    };
    const tcEdit: ToolCallItem = {
      id: "t3",
      name: "edit",
      input: {
        path: "/repo/src/index.ts",
        oldText: "const a = 1;",
        newText: "const a = 2;\nconst b = 3;",
      },
      status: "done",
      startedAt: 300,
      endedAt: 420,
    };
    const tcBashErr: ToolCallItem = {
      id: "t4",
      name: "bash",
      input: { command: "bun test" },
      status: "error",
      error: "Test failed: expected 2 to be 3",
      startedAt: 500,
      endedAt: 1500,
    };

    const messages: ChatMessage[] = [
      {
        id: "m1",
        role: "user",
        text: "Fix index.ts",
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        status: "done",
        timestamp: 1000,
      },
      {
        id: "m2",
        role: "assistant",
        text: "Updated.",
        thinking: "",
        toolCalls: [tcRead1, tcRead2, tcEdit, tcBashErr],
        changedFiles: ["src/index.ts"],
        status: "done",
        timestamp: 2000,
        turnMetrics: {
          startedAt: 1000,
          endedAt: 6500,
          inputTokens: 12_000,
          outputTokens: 1_500,
          cacheReadTokens: 36_000,
          cacheWriteTokens: 2_000,
          reasoningTokens: 400,
          cost: 0.042,
          steps: 3,
          contextTokens: 50_000,
        },
      },
    ];

    const root = makeSession();
    const childOlder = makeSession({
      id: "sess-child-1",
      parentSessionId: "sess-root",
      title: "Explore tests",
      lastActiveAt: 1500,
    });
    const childNewer = makeSession({
      id: "sess-child-2",
      parentSessionId: "sess-root",
      title: "Verify build",
      status: "running",
      lastActiveAt: 2500,
    });

    const toolStatsMap = computeTurnFileStats([
      tcRead1,
      tcRead2,
      tcEdit,
      tcBashErr,
    ]);

    const res = buildSessionOverview({
      activeSession: root,
      sessions: [root, childOlder, childNewer],
      messages,
      scopedMessages: messages,
      sessionChangedFiles: ["src/index.ts"],
      toolStatsMap,
      sessionUsage: { inputTokens: 12_000, outputTokens: 1_500, cost: 0.042 },
      modelEntries: MODEL_ENTRIES,
      effectiveCwd: "/repo",
    });

    expect(res.hasActivity).toBe(true);
    expect(res.turnCount).toBe(1);
    expect(res.modifiedFileCount).toBe(1);
    expect(res.readOnlyFileCount).toBe(1);

    // Modified file comes first with diff stats; read file is deduplicated with count = 2.
    expect(res.touchedFiles.map((f) => f.path)).toEqual([
      "src/index.ts",
      "src/app.ts",
    ]);
    expect(res.touchedFiles[0]?.modified).toBe(true);
    expect(res.touchedFiles[0]?.additions).toBeGreaterThan(0);
    expect(res.touchedFiles[1]?.modified).toBe(false);
    expect(res.touchedFiles[1]?.readCount).toBe(2);

    // Tools are reverse-chronological (newest first) and preserve error state.
    expect(res.tools.map((t) => t.id)).toEqual(["t4", "t3", "t2", "t1"]);
    expect(res.errorToolCount).toBe(1);
    expect(res.runningToolCount).toBe(0);
    expect(res.tools[0]?.error).toBe("Test failed: expected 2 to be 3");
    expect(res.tools[1]?.fileTarget?.rawPath).toBe("/repo/src/index.ts");

    // Context budget.
    expect(res.usage.contextTokens).toBe(50_000);
    expect(res.usage.contextWindow).toBe(200_000);
    expect(res.usage.contextPercent).toBe(25);
    expect(res.usage.totalDurationMs).toBe(5500);
    expect(res.usage.costUsd).toBeCloseTo(0.042);

    // Tool mix sorted by frequency (read: 2, edit: 1, bash: 1).
    expect(res.toolMix[0]).toEqual({ kind: "read", count: 2, errorCount: 0 });
    expect(res.toolMix).toHaveLength(3);
    expect(res.turnSeries).toHaveLength(1);
    expect(res.turnSeries[0]?.promptPreview).toBe("Fix index.ts");
    expect(res.turnSeries[0]?.toolCount).toBe(4);
    expect(res.turnSeries[0]?.hasError).toBe(true);
    expect(res.totalAdditions).toBeGreaterThan(0);

    // Child subagents: running ahead of completed.
    expect(res.childSessions.map((s) => s.id)).toEqual([
      "sess-child-2",
      "sess-child-1",
    ]);

    // Multiple running child subagents keep a fixed createdAt order despite lastActiveAt ticks.
    const childRunOlder = makeSession({
      id: "sess-child-run-1",
      parentSessionId: "sess-root",
      status: "running",
      createdAt: 100,
      lastActiveAt: 9999,
    });
    const childRunNewer = makeSession({
      id: "sess-child-run-2",
      parentSessionId: "sess-root",
      status: "running",
      createdAt: 200,
      lastActiveAt: 500,
    });
    const childDoneLatest = makeSession({
      id: "sess-child-done",
      parentSessionId: "sess-root",
      status: "idle",
      createdAt: 300,
      lastActiveAt: 12000,
    });
    const resMulti = buildSessionOverview({
      activeSession: root,
      sessions: [root, childRunOlder, childDoneLatest, childRunNewer],
      messages: [],
      scopedMessages: [],
      sessionChangedFiles: [],
      toolStatsMap: new Map(),
      sessionUsage: { inputTokens: 0, outputTokens: 0, cost: 0 },
      modelEntries: MODEL_ENTRIES,
      effectiveCwd: "/repo",
    });
    expect(resMulti.childSessions.map((s) => s.id)).toEqual([
      "sess-child-run-2",
      "sess-child-run-1",
      "sess-child-done",
    ]);
    expect(res.usage.runningTurnStartedAt).toBeUndefined();

    // Streaming turn exposes runningTurnStartedAt for live 1s overview duration ticking.
    const runningOverview = buildSessionOverview({
      activeSession: { ...root, status: "running" },
      sessions: [root],
      messages: [
        ...messages,
        {
          id: "u2",
          role: "user",
          text: "Next task",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "done",
          timestamp: 10_000,
        },
        {
          id: "a2",
          role: "assistant",
          text: "Working...",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "streaming",
          timestamp: 10_200,
          turnMetrics: {
            startedAt: 10_200,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            steps: 0,
          },
        },
      ],
      scopedMessages: messages,
      sessionChangedFiles: [],
      toolStatsMap: new Map(),
      sessionUsage: { inputTokens: 0, outputTokens: 0, cost: 0 },
      modelEntries: [],
      effectiveCwd: "/repo",
    });
    expect(runningOverview.usage.totalDurationMs).toBe(5500);
    expect(runningOverview.usage.runningTurnStartedAt).toBe(10_200);
  });

  it("flattens per-step usage samples into a continuous stepSeries across turns", () => {
    const user = (id: string, ts: number): ChatMessage => ({
      id,
      role: "user",
      text: "do it",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "done",
      timestamp: ts,
    });
    const assistant = (
      id: string,
      ts: number,
      stepUsages?: readonly TurnStepUsage[],
    ): ChatMessage => ({
      id,
      role: "assistant",
      text: "ok",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "done",
      timestamp: ts,
      turnMetrics: {
        startedAt: ts,
        endedAt: ts + 100,
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        steps: stepUsages?.length ?? 1,
        ...(stepUsages ? { stepUsages } : {}),
      },
    });

    const messages: ChatMessage[] = [
      user("u1", 1000),
      assistant("a1", 1100, [
        { step: 1, inputTokens: 2000, cacheReadTokens: 30_000, cacheWriteTokens: 500, outputTokens: 100 },
        { step: 2, inputTokens: 1000, cacheReadTokens: 32_000, cacheWriteTokens: 0, outputTokens: 200 },
        { step: 3, inputTokens: 500, cacheReadTokens: 33_000, cacheWriteTokens: 0, outputTokens: 50 },
      ]),
      user("u2", 2000),
      assistant("a2", 2100, [
        { step: 1, inputTokens: 4000, cacheReadTokens: 40_000, cacheWriteTokens: 1000, outputTokens: 300 },
        { step: 2, inputTokens: 300, cacheReadTokens: 45_000, cacheWriteTokens: 0, outputTokens: 80 },
      ]),
      user("u3", 3000),
      // Legacy turn without per-step samples contributes nothing.
      assistant("a3", 3100),
    ];

    const res = buildSessionOverview({
      activeSession: makeSession(),
      sessions: [],
      messages,
      scopedMessages: messages,
      sessionChangedFiles: [],
      toolStatsMap: new Map(),
      sessionUsage: { inputTokens: 0, outputTokens: 0, cost: 0 },
      modelEntries: MODEL_ENTRIES,
      effectiveCwd: "/repo",
    });

    expect(res.stepSeries.map((s) => s.index)).toEqual([1, 2, 3, 4, 5]);
    expect(res.stepSeries.map((s) => s.turnIndex)).toEqual([1, 1, 1, 2, 2]);
    // `step` is the real in-turn model-call index, restarting per turn.
    expect(res.stepSeries.map((s) => s.step)).toEqual([1, 2, 3, 1, 2]);
    expect(res.stepSeries[0]).toEqual({
      index: 1,
      turnIndex: 1,
      step: 1,
      inputTokens: 2000,
      cacheReadTokens: 30_000,
      cacheWriteTokens: 500,
      outputTokens: 100,
      upstreamTokens: 32_500,
    });
    expect(res.stepSeries[3]?.upstreamTokens).toBe(45_000);
    // turnSeries is unaffected by the new step series.
    expect(res.turnSeries.map((p) => p.index)).toEqual([1, 2, 3]);
  });

  it("returns an empty stepSeries for legacy sessions without step samples", () => {
    const res = buildSessionOverview({
      activeSession: null,
      sessions: [],
      messages: [],
      scopedMessages: [],
      sessionChangedFiles: [],
      toolStatsMap: new Map(),
      sessionUsage: { inputTokens: 0, outputTokens: 0, cost: 0 },
      modelEntries: MODEL_ENTRIES,
      effectiveCwd: "/repo",
    });
    expect(res.stepSeries).toEqual([]);
  });
});
