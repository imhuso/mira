import { formatTokenCount } from "@mira/ui-api";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { SessionOverview } from "../src/components/inspector/SessionOverview.tsx";
import {
  TelemetryVisualCard,
  TurnActivityChart,
} from "../src/components/inspector/SessionOverviewCharts.tsx";
import {
  buildTurnTokenRows,
  TurnMetricsBar,
} from "../src/components/stream/TurnMetricsBar.tsx";
import { computeTurnMetricsSummary } from "../src/lib/turn-metrics.ts";
import { resolveToolPresentation } from "../src/lib/tool-presentation.ts";

describe("TelemetryVisualCard cache figures", () => {
  const render = (inputTokens: number, cacheReadTokens: number) =>
    renderToStaticMarkup(
      createElement(TelemetryVisualCard, {
        usage: {
          inputTokens,
          outputTokens: 27_000,
          cacheReadTokens,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: 0,
          totalDurationMs: 0,
        },
      }),
    ).replace(/<[^>]+>/g, "");
  const hit = () => i18n.t("inspector.overviewCacheHit");

  it("shows the cache read token count and a separate input-side hit rate", () => {
    const text = render(2000, 8000);
    expect(text).toContain(
      `${i18n.t("inspector.overviewCacheRead")}${formatTokenCount(8000)}`,
    );
    expect(text).toContain(`${hit()}80%`);
  });

  it("hides the hit rate when there is no input or cache read", () => {
    expect(render(0, 0)).not.toContain(hit());
  });

  it("never rounds a partial hit up to 100%", () => {
    expect(render(1, 100_000)).toContain(`${hit()}99.9%`);
  });
});

describe("SessionOverview UI & floating hover UX", () => {
  it("renders TurnActivityChart with static header meta and per-bar floating tooltip triggers", () => {
    const html = renderToStaticMarkup(
      createElement(TurnActivityChart, {
        series: [
          {
            index: 1,
            promptPreview: "定位问题根因",
            inputTokens: 1200,
            outputTokens: 300,
            cacheReadTokens: 8500,
            totalTokens: 10_000,
            durationMs: 2400,
            toolCount: 3,
            hasError: false,
          },
          {
            index: 2,
            promptPreview: "验证修复结果",
            inputTokens: 400,
            outputTokens: 200,
            cacheReadTokens: 16_300,
            totalTokens: 16_900,
            durationMs: 1800,
            toolCount: 1,
            hasError: false,
          },
        ],
      }),
    );

    expect(html).toContain('data-testid="turn-chart-static-meta"');
    expect(html).toContain('data-testid="turn-bar-1"');
    expect(html).toContain('data-testid="turn-bar-2"');
    expect(html).toContain("1.7万");
  });

  it("offers a per-step view in TurnActivityChart only when step samples exist", () => {
    const series = [
      {
        index: 1,
        inputTokens: 1200,
        outputTokens: 300,
        cacheReadTokens: 8500,
        totalTokens: 10_000,
        durationMs: 2400,
        toolCount: 3,
        hasError: false,
      },
      {
        index: 2,
        inputTokens: 400,
        outputTokens: 200,
        cacheReadTokens: 16_300,
        totalTokens: 16_900,
        durationMs: 1800,
        toolCount: 1,
        hasError: false,
      },
    ];
    const stepSeries = [
      {
        index: 1,
        turnIndex: 1,
        step: 1,
        inputTokens: 2000,
        cacheReadTokens: 30_000,
        cacheWriteTokens: 0,
        outputTokens: 100,
        upstreamTokens: 32_000,
      },
      {
        index: 2,
        turnIndex: 2,
        step: 1,
        inputTokens: 1000,
        cacheReadTokens: 41_000,
        cacheWriteTokens: 0,
        outputTokens: 200,
        upstreamTokens: 42_000,
      },
    ];
    const perStepLabel = i18n.t("inspector.overviewPerStep");
    expect(perStepLabel).not.toBe("inspector.overviewPerStep");

    const withSteps = renderToStaticMarkup(
      createElement(TurnActivityChart, { series, stepSeries }),
    );
    expect(withSteps).toContain(perStepLabel);
    // Default view is still the per-turn token chart.
    expect(withSteps).toContain('data-testid="turn-bar-1"');
    expect(withSteps).not.toContain('data-testid="step-bar-1"');

    const withoutSteps = renderToStaticMarkup(
      createElement(TurnActivityChart, { series, stepSeries: stepSeries.slice(0, 1) }),
    );
    expect(withoutSteps).not.toContain(perStepLabel);
  });

  it("defaults to the per-step view when a single turn has many steps", () => {
    const html = renderToStaticMarkup(
      createElement(TurnActivityChart, {
        series: [
          {
            index: 1,
            inputTokens: 3000,
            outputTokens: 300,
            cacheReadTokens: 71_000,
            totalTokens: 74_300,
            durationMs: 9000,
            toolCount: 6,
            hasError: false,
          },
        ],
        stepSeries: [1, 2, 3].map((n) => ({
          index: n,
          turnIndex: 1,
          step: n,
          inputTokens: 1000,
          cacheReadTokens: 20_000 + n * 1000,
          cacheWriteTokens: 0,
          outputTokens: 100,
          upstreamTokens: 21_000 + n * 1000,
        })),
      }),
    );
    expect(html).toContain('data-testid="step-bar-1"');
    expect(html).toContain('data-testid="step-bar-3"');
    expect(html).not.toContain('data-testid="turn-bar-1"');
    // Only one view is available, so no (unswitchable) segmented control.
    expect(html).not.toContain('role="group"');
    expect(html).not.toContain(`>${i18n.t("inspector.overviewPerStep")}<`);
    expect(html).toContain('data-testid="turn-chart-static-meta"');
  });

  it("renders single-step peak and total upstream rows in TurnMetricsBar only for multi-step turns", () => {
    const base = {
      role: "assistant" as const,
      text: "ok",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "done" as const,
      timestamp: 1000,
    };
    const multi = renderToStaticMarkup(
      createElement(TurnMetricsBar, {
        message: {
          ...base,
          id: "m-multi",
          turnMetrics: {
            startedAt: 1000,
            endedAt: 9000,
            inputTokens: 5000,
            outputTokens: 800,
            cacheReadTokens: 90_000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            steps: 12,
            peakUpstreamTokens: 42_000,
          },
        },
      }),
    );
    const stepsText = i18n.t("stream.metrics.stepsBadge", { count: 12 });
    expect(multi).toContain(stepsText);
    expect(multi).toContain(`aria-label="${i18n.t("stream.metrics.peakUpstreamAria")}"`);
    expect(multi).toContain(`aria-label="${i18n.t("stream.metrics.outputTotalAria")}"`);

    // The rich tooltip card is portalled and not part of static markup, so the
    // card rows are asserted through the same builder the card renders.
    const t = i18n.t;
    const multiSummary = computeTurnMetricsSummary({
      ...base,
      id: "m-multi-card",
      turnMetrics: {
        startedAt: 1000,
        endedAt: 9000,
        inputTokens: 5000,
        outputTokens: 800,
        cacheReadTokens: 90_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        steps: 12,
        peakUpstreamTokens: 42_000,
      },
    })!;
    const multiRows = buildTurnTokenRows(multiSummary, t);
    expect(multiRows.map((r) => r.label).slice(0, 4)).toEqual([
      i18n.t("stream.metrics.peakStep"),
      i18n.t("stream.metrics.upstreamTotal"),
      i18n.t("stream.metrics.inputTokens"),
      i18n.t("stream.metrics.outputTokens"),
    ]);
    expect(multiRows[0]?.badge).toBe(stepsText);
    expect(multiRows[1]?.badge).toBe(stepsText);

    const singleSummary = computeTurnMetricsSummary({
      ...base,
      id: "m-single-card",
      turnMetrics: {
        startedAt: 1000,
        endedAt: 2000,
        inputTokens: 500,
        outputTokens: 0,
        cacheReadTokens: 9000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        steps: 1,
        peakUpstreamTokens: 9500,
      },
    })!;
    const singleLabels = buildTurnTokenRows(singleSummary, t).map((r) => r.label);
    expect(singleLabels).not.toContain(i18n.t("stream.metrics.peakStep"));
    expect(singleLabels).toContain(i18n.t("stream.metrics.upstreamTotal"));
    // Output row only renders when there was output.
    expect(singleLabels).not.toContain(i18n.t("stream.metrics.outputTokens"));
  });

  it("renders role badge + agentName for subagent rows and localizes report_outcome state enums", () => {
    const canClosePres = resolveToolPresentation(
      "report_outcome",
      { summary: "全部检查通过", state: "can_close" },
      { locale: "zh-CN", t: i18n.t },
    );
    expect(canClosePres.summary).toContain("可关闭");
    expect(canClosePres.summary).not.toContain("can_close");

    const needsUserPres = resolveToolPresentation(
      "report_outcome",
      { summary: "请确认是否合并", state: "needs_user" },
      { locale: "zh-CN", t: i18n.t },
    );
    expect(needsUserPres.summary).toContain("待确认");
    expect(needsUserPres.summary).not.toContain("needs_user");

    const html = renderToStaticMarkup(
      createElement(SessionOverview, {
        activeSession: {
          id: "sess-main",
          runtimeId: "pi",
          cwd: "/repo",
          status: "idle",
          createdAt: 1000,
        },
        activeSessionId: "sess-main",
        effectiveCwd: "/repo",
        overview: {
          hasActivity: true,
          turnCount: 2,
          touchedFiles: [],
          modifiedFileCount: 0,
          readOnlyFileCount: 0,
          totalAdditions: 0,
          totalDeletions: 0,
          tools: [],
          toolMix: [],
          turnSeries: [],
          stepSeries: [],
          runningToolCount: 0,
          errorToolCount: 0,
          childSessions: [
            {
              id: "child-coder",
              parentSessionId: "sess-main",
              runtimeId: "pi",
              cwd: "/repo",
              status: "idle",
              createdAt: 1100,
              title: "读取 hello-demo.md",
              metadata: { agentName: "coder-slim-verify", role: "coder" },
            },
            {
              id: "child-chore",
              parentSessionId: "sess-main",
              runtimeId: "pi",
              cwd: "/repo",
              status: "idle",
              createdAt: 1200,
              title: "读取 hello-demo.md",
              metadata: { agentName: "chore-slim-verify", role: "chore" },
            },
          ],
          usage: {
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadTokens: 4000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            costUsd: 0,
            totalDurationMs: 1200,
          },
        },
        onOpenFile: () => {},
        onJumpToDiffFile: () => {},
        onOpenReviewTab: () => {},
        onSelectSession: () => {},
      }),
    );

    expect(html).toContain(">coder<");
    expect(html).toContain(">chore<");
    expect(html).toContain(">slim-verify<");
    expect(html).not.toContain(">coder-slim-verify<");
    expect(html).not.toContain(">chore-slim-verify<");
  });

  it("renders unified lead badge, keeps task breakdown in subagent sessions, and shows back-to-lead button", () => {
    const taskUsage = {
      sessionId: "sess-lead",
      root: {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 5000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 6200,
        costUsd: 2.14,
      },
      descendants: {
        inputTokens: 2000,
        outputTokens: 500,
        cacheReadTokens: 8000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 10500,
        costUsd: 3.16,
      },
      total: {
        inputTokens: 3000,
        outputTokens: 700,
        cacheReadTokens: 13000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 16700,
        costUsd: 5.3,
      },
      descendantSessionCount: 1,
      sessions: [
        {
          sessionId: "sess-lead",
          title: "处理 Issue #2716",
          totals: {
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadTokens: 5000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 6200,
            costUsd: 2.14,
          },
        },
        {
          sessionId: "sess-child-1",
          parentSessionId: "sess-lead",
          agentName: "评审返修",
          role: "coder",
          totals: {
            inputTokens: 2000,
            outputTokens: 500,
            cacheReadTokens: 8000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 10500,
            costUsd: 3.16,
          },
        },
      ],
    };

    const baseOverview = {
      hasActivity: true,
      turnCount: 3,
      touchedFiles: [],
      modifiedFileCount: 0,
      readOnlyFileCount: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      tools: [],
      toolMix: [],
      turnSeries: [],
      stepSeries: [],
      runningToolCount: 0,
      errorToolCount: 0,
      childSessions: [],
      usage: {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 5000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 2.14,
        totalDurationMs: 1200,
      },
    };

    // Lead session view: no back button, lead row has unified lead badge and is marked current.
    const leadHtml = renderToStaticMarkup(
      createElement(SessionOverview, {
        activeSession: {
          id: "sess-lead",
          runtimeId: "pi",
          cwd: "/repo",
          status: "idle",
          createdAt: 1000,
          title: "处理 Issue #2716",
        },
        activeSessionId: "sess-lead",
        effectiveCwd: "/repo",
        overview: baseOverview,
        taskUsage,
        onOpenFile: () => {},
        onJumpToDiffFile: () => {},
        onOpenReviewTab: () => {},
        onSelectSession: () => {},
      }),
    );

    expect(leadHtml).not.toContain('data-testid="overview-back-to-lead"');
    expect(leadHtml).toContain('data-testid="overview-task-total"');
    expect(leadHtml).toContain(`>${i18n.t("inspector.overviewLeadBadge")}<`);
    expect(leadHtml).toContain(">处理 Issue #2716<");
    expect(leadHtml).toContain('data-session-id="sess-lead" data-current="true"');
    expect(leadHtml).not.toContain('data-session-id="sess-child-1" data-current="true"');

    // Subagent session view: shows back-to-lead button, keeps task breakdown, and marks child current.
    const childHtml = renderToStaticMarkup(
      createElement(SessionOverview, {
        activeSession: {
          id: "sess-child-1",
          parentSessionId: "sess-lead",
          runtimeId: "pi",
          cwd: "/repo",
          status: "idle",
          createdAt: 1100,
        },
        activeSessionId: "sess-child-1",
        parentSessionId: "sess-lead",
        parentSessionTitle: "处理 Issue #2716",
        effectiveCwd: "/repo",
        overview: baseOverview,
        taskUsage: {
          ...taskUsage,
          sessions: [
            { ...taskUsage.sessions[0]!, title: undefined },
            taskUsage.sessions[1]!,
          ],
        },
        onOpenFile: () => {},
        onJumpToDiffFile: () => {},
        onOpenReviewTab: () => {},
        onSelectSession: () => {},
      }),
    );

    expect(childHtml).toContain('data-testid="overview-back-to-lead"');
    expect(childHtml).toContain(i18n.t("inspector.overviewBackToLead"));
    expect(childHtml).toContain("处理 Issue #2716");
    expect(childHtml).toContain('data-testid="overview-task-total"');
    expect(childHtml).toContain(`>${i18n.t("inspector.overviewLeadBadge")}<`);
    expect(childHtml).toContain(`>${i18n.t("inspector.overviewMainSession")}<`);
    expect(childHtml).toContain('data-session-id="sess-child-1" data-current="true"');
    expect(childHtml).not.toContain('data-session-id="sess-lead" data-current="true"');
  });
});
