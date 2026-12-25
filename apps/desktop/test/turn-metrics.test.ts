import { formatTokenCount } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  computeTurnMetricsSummary,
  formatTokensPerSecond,
  formatTurnCost,
  formatTurnDuration,
  mergeIntervalDurationMs,
  resolveTurnModelInfo,
} from "../src/lib/turn-metrics.ts";
import {
  accumulateTurnUsage,
  applyTurnUsage,
  reconstructFromHistoryEvents,
} from "../src/store/session/stream-reducers.ts";
import {
  MAX_TURN_STEP_SAMPLES,
  type ChatMessage,
  type DesktopModelEntry,
} from "../src/store/session/types.ts";

describe("turn-metrics", () => {
  it("replays each turn with its own recorded effort and none for legacy turns", () => {
    const tokens = { inputTokens: 10, outputTokens: 5 };
    const turn = (seq: number, events: readonly Record<string, unknown>[]) => [
      { seq, type: "session.user_prompt", timestamp: seq * 1000, payload: { text: "go" } },
      ...[...events, { type: "turn.end", reason: "done" }].map((event, i) => ({
        seq: seq + i + 1,
        type: "session.event",
        timestamp: seq * 1000 + i + 1,
        payload: { event },
      })),
    ];
    const { messages } = reconstructFromHistoryEvents("s-effort", [
      ...turn(1, [{ type: "usage", tokens }]),
      ...turn(10, [
        { type: "usage", tokens, thinkingLevel: "high" },
        // Background usage carries no level and must not erase the recorded one.
        { type: "usage", tokens },
      ]),
      ...turn(20, [{ type: "usage", tokens, thinkingLevel: "low" }]),
    ] as Parameters<typeof reconstructFromHistoryEvents>[1]);
    expect(
      messages.filter((m) => m.role === "assistant").map((m) => m.turnMetrics?.thinkingLevel),
    ).toEqual([undefined, "high", "low"]);
  });

  it("replays each turn with the model recorded for it, following fallbacks and leaving legacy turns blank", () => {
    const gemini = { provider: "antigravity", id: "gemini-4-carbon" };
    const opus = { provider: "magpie", id: "group/claude-opus" };
    const turn = (seq: number, model: unknown, events: readonly Record<string, unknown>[]) => [
      { seq, type: "session.user_prompt", timestamp: seq * 1000, payload: { text: "go", ...(model ? { model } : {}) } },
      ...events.map((event, i) => ({
        seq: seq + i + 1,
        type: "session.event",
        timestamp: seq * 1000 + i + 1,
        payload: { event },
      })),
    ];
    const text = { type: "text.delta", text: "ok" };
    const end = { type: "turn.end", reason: "done" };
    const fallback = {
      type: "model.fallback",
      from: "antigravity/gemini-4-carbon",
      to: "magpie/group/claude-opus",
      reason: "cooldown",
    };
    const { messages } = reconstructFromHistoryEvents("s-model", [
      ...turn(1, undefined, [text, end]),
      ...turn(10, gemini, [text, end]),
      ...turn(20, gemini, [fallback, text, end]),
      ...turn(30, gemini, [text, fallback, end]),
      ...turn(40, opus, [text, end]),
    ] as Parameters<typeof reconstructFromHistoryEvents>[1]);
    expect(
      messages.filter((m) => m.role === "assistant" && !m.modelFallback).map((m) => m.model),
    ).toEqual([undefined, gemini, opus, gemini, opus]);
  });

  it("merges overlapping tool intervals without double-counting wall clock", () => {
    expect(mergeIntervalDurationMs([])).toBe(0);
    expect(
      mergeIntervalDurationMs([
        [1000, 3000],
        [2000, 4500],
        [6000, 7000],
      ]),
    ).toBe(4500);
  });

  it("computes duration, TTFT, net speed, cache hit %, cost, and context snapshot", () => {
    const msg: ChatMessage = {
      id: "m1",
      role: "assistant",
      text: "Done.",
      thinking: "Let me check",
      toolCalls: [
        {
          id: "t1",
          name: "read",
          input: {},
          status: "done",
          startedAt: 1500,
          endedAt: 2500,
        },
        {
          id: "t2",
          name: "grep",
          input: {},
          status: "done",
          startedAt: 2000,
          endedAt: 3500,
        },
      ],
      changedFiles: ["src/a.ts"],
      segments: [
        {
          kind: "thinking",
          id: "s1",
          text: "Let me check",
          startedAt: 1200,
          endedAt: 1500,
        },
      ],
      turnMetrics: {
        startedAt: 1000,
        firstTokenAt: 1200,
        endedAt: 5000,
        inputTokens: 2000,
        outputTokens: 200,
        cacheReadTokens: 8000,
        cacheWriteTokens: 0,
        reasoningTokens: 50,
        cost: 0.0123,
        steps: 2,
        contextTokens: 10200,
      },
      status: "done",
      timestamp: 1000,
    };

    const summary = computeTurnMetricsSummary(msg, {
      id: "claude-sonnet",
      name: "Claude Sonnet",
      contextWindow: 200_000,
    });

    expect(summary).not.toBeNull();
    expect(summary!.durationMs).toBe(4000);
    expect(summary!.ttftMs).toBe(200);
    expect(summary!.thinkingDurationMs).toBe(300);
    expect(summary!.toolDurationMs).toBe(2000); // [1500, 3500]
    expect(summary!.generationDurationMs).toBe(1500); // 4000 - 200 - 300 - 2000
    // Post-TTFT decode time = 4000 - 200 - 2000 = 1800ms -> 200 / 1.8s = 111.1 tok/s
    expect(summary!.tokensPerSecond).toBeCloseTo(111.1, 1);
    expect(summary!.cacheHitPercent).toBe(80); // 8000 / (2000 + 8000)
    expect(summary!.cost).toEqual({ usd: 0.0123, estimated: false });
    expect(summary!.contextPercent).toBe(5);
    expect(summary!.steps).toBe(2);
    expect(summary!.toolCallCount).toBe(2);
    expect(summary!.changedFileCount).toBe(1);
    expect(summary!.hasAnyMetric).toBe(true);
  });

  it("estimates cost from model pricing when runtime does not report cost", () => {
    const msg: ChatMessage = {
      id: "m2",
      role: "assistant",
      text: "Hello",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      turnMetrics: {
        startedAt: 1000,
        endedAt: 2000,
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        steps: 1,
      },
      status: "done",
      timestamp: 1000,
    };

    const summary = computeTurnMetricsSummary(msg, {
      id: "test-model",
      name: "Test Model",
      cost: { input: 3, output: 15 },
    });

    expect(summary?.cost?.estimated).toBe(true);
    // 0.1 * 3 + 0.01 * 15 = 0.3 + 0.15 = 0.45
    expect(summary?.cost?.usd).toBeCloseTo(0.45, 5);
  });

  it("estimates cost from model.pricing (inputPerMTok/outputPerMTok) when cost is zero and resolves servedModel", () => {
    const entries: DesktopModelEntry[] = [
      {
        id: "group/team-coder-medium",
        name: "编码·常规",
        ref: "magpie/group/team-coder-medium",
        provider: "magpie",
        providerLabel: "Magpie Gateway",
        source: "plugin",
        available: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      {
        id: "group/gemini-4-neon",
        name: "Gemini 4 Neon",
        ref: "magpie/group/gemini-4-neon",
        provider: "magpie",
        providerLabel: "Magpie Gateway",
        source: "plugin",
        available: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        pricing: { inputPerMTok: 3, outputPerMTok: 15 },
      },
    ];

    const resolved = resolveTurnModelInfo(
      entries,
      { provider: "magpie", id: "group/team-coder-medium" },
      "google/gemini-4-neon",
    );
    expect(resolved?.id).toBe("group/gemini-4-neon");

    const msg: ChatMessage = {
      id: "m3",
      role: "assistant",
      text: "Hello",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      servedModel: "google/gemini-4-neon",
      turnMetrics: {
        startedAt: 1000,
        endedAt: 2000,
        inputTokens: 10_000,
        outputTokens: 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 0,
        steps: 1,
      },
      status: "done",
      timestamp: 1000,
    };

    const summary = computeTurnMetricsSummary(msg, resolved);
    expect(summary?.cost?.estimated).toBe(true);
    // 0.01 * 3 + 0.001 * 15 = 0.03 + 0.015 = 0.045
    expect(summary?.cost?.usd).toBeCloseTo(0.045, 5);
  });

  it("formats durations, tokens, speeds, and costs concisely", () => {
    expect(formatTurnDuration(420)).toBe("420ms");
    expect(formatTurnDuration(4250)).toBe("4.3s");
    expect(formatTurnDuration(65_000)).toBe("1m 5s");
    expect(formatTurnDuration(120_000)).toBe("2m");

    expect(formatTokenCount(840)).toBe("840");
    expect(formatTokenCount(12_400)).toBe("1.2万");
    expect(formatTokenCount(2_500_000)).toBe("250万");
    expect(formatTokenCount(836_000_000)).toBe("8.36亿");
    expect(formatTokenCount(200_000_000)).toBe("2亿");

    expect(formatTokensPerSecond(42.34)).toBe("42.3 tok/s");
    expect(formatTokensPerSecond(128.7)).toBe("129 tok/s");

    expect(formatTurnCost(0.00005)).toBe("<$0.0001");
    expect(formatTurnCost(0.0042)).toBe("$0.0042");
    expect(formatTurnCost(0.0184)).toBe("$0.018");
    expect(formatTurnCost(1.234)).toBe("$1.23");
    expect(formatTurnCost(0.05)).toBe("$0.050");
  });

  it("reconstructs per-turn metrics from persisted history events", () => {
    const { messages, usage } = reconstructFromHistoryEvents("s1", [
      {
        seq: 1,
        type: "session.user_prompt",
        timestamp: 10_000,
        payload: { text: "Check files" },
      },
      {
        seq: 2,
        type: "session.event",
        timestamp: 10_400,
        payload: { event: { type: "thinking.delta", text: "Checking..." } },
      },
      {
        seq: 3,
        type: "session.event",
        timestamp: 10_800,
        payload: {
          event: { type: "tool.start", id: "tc1", name: "read", input: {} },
        },
      },
      {
        seq: 4,
        type: "session.event",
        timestamp: 11_300,
        payload: { event: { type: "tool.end", id: "tc1", output: "ok" } },
      },
      {
        seq: 5,
        type: "session.event",
        timestamp: 11_400,
        payload: {
          event: {
            type: "usage",
            tokens: { inputTokens: 1000, outputTokens: 120, cacheReadTokens: 500 },
            cost: 0.005,
          },
        },
      },
      {
        seq: 6,
        type: "session.event",
        timestamp: 12_000,
        payload: { event: { type: "text.delta", text: "All good." } },
      },
      {
        seq: 7,
        type: "session.event",
        timestamp: 12_500,
        payload: {
          event: {
            type: "usage",
            tokens: { inputTokens: 1500, outputTokens: 80, cacheReadTokens: 1000 },
            cost: 0.006,
          },
        },
      },
      {
        seq: 8,
        type: "session.event",
        timestamp: 12_600,
        payload: { event: { type: "turn.end", reason: "done" } },
      },
    ]);

    expect(messages).toHaveLength(2);
    const asst = messages[1]!;
    expect(asst.turnMetrics).toEqual({
      startedAt: 10_000,
      firstTokenAt: 10_400,
      endedAt: 12_600,
      inputTokens: 2500,
      outputTokens: 200,
      cacheReadTokens: 1500,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      cost: 0.011,
      steps: 2,
      contextTokens: 2580,
      stepUsages: [
        { step: 1, inputTokens: 1000, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 120 },
        { step: 2, inputTokens: 1500, cacheReadTokens: 1000, cacheWriteTokens: 0, outputTokens: 80 },
      ],
      peakUpstreamTokens: 2500,
    });
    expect(usage).toEqual({
      inputTokens: 2500,
      outputTokens: 200,
      cost: 0.011,
    });
  });

  it("records per-step usage samples and single-step peak upstream", () => {
    let msg: ChatMessage = {
      id: "m-steps",
      role: "assistant",
      text: "",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "streaming",
      timestamp: 1000,
    };
    const calls = [
      { inputTokens: 2000, cacheReadTokens: 30_000, cacheWriteTokens: 1000, outputTokens: 300 },
      { inputTokens: 4000, cacheReadTokens: 38_000, cacheWriteTokens: 0, outputTokens: 500 },
      { inputTokens: 1000, cacheReadTokens: 35_000, outputTokens: 200 },
    ];
    for (const tokens of calls) {
      msg = { ...msg, turnMetrics: applyTurnUsage(msg, tokens) };
    }
    const m = msg.turnMetrics!;
    expect(m.steps).toBe(3);
    expect(m.stepUsages?.map((s) => s.step)).toEqual([1, 2, 3]);
    expect(m.stepUsages?.[2]).toEqual({
      step: 3,
      inputTokens: 1000,
      cacheReadTokens: 35_000,
      cacheWriteTokens: 0,
      outputTokens: 200,
    });
    expect(m.peakUpstreamTokens).toBe(42_000);
    // Context snapshot semantics unchanged: last step in + read + write + out.
    expect(m.contextTokens).toBe(36_200);

    const summary = computeTurnMetricsSummary(msg)!;
    expect(summary.upstreamTokens).toBe(7000 + 103_000 + 1000);
    expect(summary.peakUpstreamTokens).toBe(42_000);
    expect(summary.allTokensTotal).toBe(7000 + 1000 + 103_000 + 1000);
  });

  it("omits peakUpstreamTokens from summary for legacy turns and ignores empty steps", () => {
    const legacy: ChatMessage = {
      id: "m-legacy",
      role: "assistant",
      text: "",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "done",
      timestamp: 1000,
      turnMetrics: {
        startedAt: 1000,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        steps: 1,
      },
    };
    const summary = computeTurnMetricsSummary(legacy)!;
    expect(summary.upstreamTokens).toBe(10);
    expect("peakUpstreamTokens" in summary).toBe(false);

    const zero = accumulateTurnUsage(legacy.turnMetrics!, { inputTokens: 0, outputTokens: 7 });
    expect(zero.peakUpstreamTokens).toBeUndefined();
    expect(zero.stepUsages).toHaveLength(1);
  });

  it("keeps only the latest MAX_TURN_STEP_SAMPLES samples without truncating the peak", () => {
    let msg: ChatMessage = {
      id: "m-window",
      role: "assistant",
      text: "",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "streaming",
      timestamp: 1000,
    };
    const total = MAX_TURN_STEP_SAMPLES + 5;
    for (let i = 1; i <= total; i++) {
      // Step 2 is the peak and falls outside the retained window.
      const inputTokens = i === 2 ? 90_000 : 1000 + i;
      msg = { ...msg, turnMetrics: applyTurnUsage(msg, { inputTokens, outputTokens: 10 }) };
    }
    const m = msg.turnMetrics!;
    expect(MAX_TURN_STEP_SAMPLES).toBe(40);
    expect(m.steps).toBe(total);
    expect(m.stepUsages).toHaveLength(MAX_TURN_STEP_SAMPLES);
    expect(m.stepUsages?.[0]?.step).toBe(total - MAX_TURN_STEP_SAMPLES + 1);
    expect(m.stepUsages?.[MAX_TURN_STEP_SAMPLES - 1]?.step).toBe(total);
    expect(m.peakUpstreamTokens).toBe(90_000);

    let small = accumulateTurnUsage(m, { inputTokens: 1, outputTokens: 0 }, undefined, 2);
    small = accumulateTurnUsage(small, { inputTokens: 2, outputTokens: 0 }, undefined, 2);
    small = accumulateTurnUsage(small, { inputTokens: 3, outputTokens: 0 }, undefined, 2);
    expect(small.stepUsages?.map((s) => s.inputTokens)).toEqual([2, 3]);
  });

  it("history replay produces the same step samples and peak as live accumulation", () => {
    const tokenSeq = [
      { inputTokens: 3000, cacheReadTokens: 40_000, cacheWriteTokens: 2000, outputTokens: 400 },
      { inputTokens: 500, cacheReadTokens: 60_000, outputTokens: 900 },
      { inputTokens: 800, cacheReadTokens: 20_000, outputTokens: 100 },
    ];
    const { messages } = reconstructFromHistoryEvents("s-replay", [
      { seq: 1, type: "session.user_prompt", timestamp: 1000, payload: { text: "go" } },
      ...tokenSeq.map((tokens, i) => ({
        seq: i + 2,
        type: "session.event",
        timestamp: 1100 + i * 100,
        payload: { event: { type: "usage", tokens } },
      })),
      {
        seq: 10,
        type: "session.event",
        timestamp: 2000,
        payload: { event: { type: "turn.end", reason: "done" } },
      },
    ]);
    const replayed = messages[1]!.turnMetrics!;

    let live: ChatMessage = {
      id: "m-live",
      role: "assistant",
      text: "",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "streaming",
      timestamp: 1000,
    };
    for (const tokens of tokenSeq) {
      live = { ...live, turnMetrics: applyTurnUsage(live, tokens) };
    }
    expect(replayed.stepUsages).toEqual(live.turnMetrics!.stepUsages);
    expect(replayed.peakUpstreamTokens).toBe(60_500);
    expect(replayed.peakUpstreamTokens).toBe(live.turnMetrics!.peakUpstreamTokens);
  });

  it("uses explicit contextTokens without treating aggregate usage as a single-step peak or sample", () => {
    const issueUsage = {
      inputTokens: 695_136,
      outputTokens: 129_197,
      cacheReadTokens: 28_894_144,
      cacheWriteTokens: 0,
      reasoningTokens: 45_675,
      contextTokens: 82_593,
    };
    const { messages } = reconstructFromHistoryEvents("s-1063", [
      { seq: 1, type: "session.user_prompt", timestamp: 1000, payload: { text: "go" } },
      {
        seq: 2,
        type: "session.event",
        timestamp: 1100,
        payload: { event: { type: "usage", tokens: issueUsage, cost: 1.25 } },
      },
      {
        seq: 3,
        type: "session.event",
        timestamp: 2000,
        payload: { event: { type: "turn.end", reason: "done" } },
      },
    ]);
    const replayed = messages[1]!;

    const live: ChatMessage = {
      id: "m-live-1063",
      role: "assistant",
      text: "",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "done",
      timestamp: 1000,
      turnMetrics: applyTurnUsage(
        {
          id: "m-live-1063",
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "streaming",
          timestamp: 1000,
        },
        issueUsage,
        1.25,
      ),
    };

    expect(replayed.turnMetrics?.contextTokens).toBe(live.turnMetrics?.contextTokens);
    expect(replayed.turnMetrics?.peakUpstreamTokens).toBeUndefined();
    expect(live.turnMetrics?.peakUpstreamTokens).toBeUndefined();
    expect(replayed.turnMetrics?.stepUsages).toBeUndefined();
    expect(live.turnMetrics?.stepUsages).toBeUndefined();

    const summary = computeTurnMetricsSummary(replayed, {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      contextWindow: 1_048_576,
    })!;
    expect(summary.contextTokens).toBe(82_593);
    expect(summary.contextWindow).toBe(1_048_576);
    expect(summary.contextPercent).toBe(8);
    expect(summary.upstreamTokens).toBe(695_136 + 28_894_144);
    expect(summary.inputTokens).toBe(695_136);
    expect(summary.outputTokens).toBe(129_197);
    expect(summary.cacheReadTokens).toBe(28_894_144);
    expect(summary.cacheWriteTokens).toBe(0);
    expect(summary.reasoningTokens).toBe(45_675);
    expect(summary.allTokensTotal).toBe(695_136 + 129_197 + 28_894_144);
    expect(summary.steps).toBe(1);
    expect(summary.cost).toEqual({ usd: 1.25, estimated: false });
    expect(summary.peakUpstreamTokens).toBeUndefined();
  });

  it("preserves prior single-step peak and samples when a later usage event carries contextTokens", () => {
    let msg: ChatMessage = {
      id: "m-mixed",
      role: "assistant",
      text: "",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "streaming",
      timestamp: 1000,
    };
    msg = {
      ...msg,
      turnMetrics: applyTurnUsage(msg, {
        inputTokens: 1_000,
        outputTokens: 100,
        cacheReadTokens: 4_000,
      }),
    };
    msg = {
      ...msg,
      turnMetrics: applyTurnUsage(msg, {
        inputTokens: 695_136,
        outputTokens: 129_197,
        cacheReadTokens: 28_894_144,
        cacheWriteTokens: 0,
        reasoningTokens: 45_675,
        contextTokens: 82_593,
      }),
    };
    expect(msg.turnMetrics?.peakUpstreamTokens).toBe(5_000);
    expect(msg.turnMetrics?.stepUsages).toHaveLength(1);
    expect(msg.turnMetrics?.stepUsages?.[0]).toEqual({
      step: 1,
      inputTokens: 1_000,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 0,
      outputTokens: 100,
    });
    expect(msg.turnMetrics?.contextTokens).toBe(82_593);
    expect(msg.turnMetrics?.steps).toBe(2);
  });
});
