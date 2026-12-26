import type { StatusItem } from "@mira/ui-api";
import i18next from "i18next";
import { describe, expect, it } from "vitest";
import en from "../src/locales/en/translation.json" with { type: "json" };
import zhCN from "../src/locales/zh-CN/translation.json" with { type: "json" };
import {
  computeStatusLineLayout,
  DESKTOP_DUPLICATE_STATUS_IDS,
  isDesktopDuplicateStatusId,
} from "../src/lib/status-line-layout.ts";
import { formatStatusItemTooltip } from "../src/lib/status-line-tooltip.ts";
import {
  formatStatusDuration,
  formatStatusItemInlineText,
  parseCacheStatusDisplay,
  parseGitStatusDisplay,
  parseInlineUsageSegments,
  parseTokensStatusDisplay,
  resolveLiveSessionTimeDisplay,
} from "../src/components/status-line/status-line-display.ts";

function makeItem(
  id: string,
  group: StatusItem["group"],
  priority: number,
  text: string,
  extra?: Partial<StatusItem>,
): StatusItem {
  return {
    id,
    group,
    priority,
    text,
    ...extra,
  };
}

const FULL_MODE_ITEMS: readonly StatusItem[] = [
  makeItem("git.branch", "left", 100, "feat/optimize-status-bar ↑2 *3 +1 ?2"),
  makeItem("git.pr", "left", 92, "PR #42"),
  makeItem("session.model", "left", 88, "swe-2-1 · medium"),
  makeItem("session.permission", "left", 72, "需审批"),
  makeItem("team.agents", "left", 65, "队员 2 运行"),
  makeItem("team.mode", "left", 55, "团队 · 标准"),
  makeItem("unattended.mode", "left", 42, "值守关"),
  makeItem("runtime.current", "left", 80, "PI"),
  makeItem("power.sleep", "left", 50, "保持唤醒"),
  makeItem("session.context", "center", 95, "42%", { progress: 0.42 }),
  makeItem("session.tokens", "right", 85, "↑44.0k ↓12.0k"),
  makeItem("session.cache", "right", 75, "74%"),
  makeItem("session.cost", "right", 70, "$0.042"),
  makeItem("session.time", "right", 65, "12m34s"),
  makeItem("magpie.telemetry", "right", 48, "acct-prod · 85% · 420ms"),
];

describe("computeStatusLineLayout", () => {
  it("excludes items already displayed in the Composer toolbar or Header", () => {
    for (const id of [
      "power.sleep",
      "session.model",
      "session.permission",
      "unattended.mode",
    ]) {
      expect(DESKTOP_DUPLICATE_STATUS_IDS.has(id)).toBe(true);
      expect(isDesktopDuplicateStatusId(id)).toBe(true);
    }

    const res = computeStatusLineLayout({
      items: FULL_MODE_ITEMS,
      containerWidth: 1600,
    });

    const allRenderedIds = [
      ...res.leftItems,
      ...res.centerItems,
      ...res.rightItems,
      ...res.overflowItems,
    ].map((it) => it.id);

    expect(allRenderedIds).not.toContain("power.sleep");
    expect(allRenderedIds).not.toContain("session.model");
    expect(allRenderedIds).not.toContain("session.permission");
    expect(allRenderedIds).not.toContain("unattended.mode");
    expect(allRenderedIds).toContain("git.branch");
    expect(allRenderedIds).toContain("session.context");
    expect(allRenderedIds).toContain("session.tokens");
  });

  it("omits healthy runtime.current when header already displays the non-default runtime badge", () => {
    const resHealthy = computeStatusLineLayout({
      items: FULL_MODE_ITEMS,
      containerWidth: 1200,
      headerShowsRuntimeBadge: true,
    });
    expect(resHealthy.leftItems.map((i) => i.id)).not.toContain("runtime.current");
    expect(resHealthy.overflowItems.map((i) => i.id)).not.toContain(
      "runtime.current",
    );

    const dangerItems = FULL_MODE_ITEMS.map((it) =>
      it.id === "runtime.current"
        ? { ...it, tone: "danger" as const, text: "Dim · read-only" }
        : it,
    );
    const resDanger = computeStatusLineLayout({
      items: dangerItems,
      containerWidth: 1200,
      headerShowsRuntimeBadge: true,
    });
    expect(resDanger.leftItems.map((i) => i.id)).toContain("runtime.current");
  });

  it("fits standard default-mode items cleanly at 840px with zero overflow", () => {
    const defaultItems = [
      makeItem("git.branch", "left", 100, "main ↑1 *2"),
      makeItem("runtime.current", "left", 80, "PI"),
      makeItem("session.context", "center", 95, "28%", { progress: 0.28 }),
      makeItem("session.tokens", "right", 85, "↑44.0k ↓12.0k"),
      makeItem("session.cost", "right", 70, "$0.042"),
    ];

    const res = computeStatusLineLayout({
      items: defaultItems,
      containerWidth: 840,
    });

    expect(res.overflowItems).toHaveLength(0);
    expect(res.leftItems.map((i) => i.id)).toEqual(["git.branch", "runtime.current"]);
    expect(res.centerItems.map((i) => i.id)).toEqual(["session.context"]);
    expect(res.rightItems.map((i) => i.id)).toEqual([
      "session.tokens",
      "session.cost",
    ]);
    expect(res.hideContextBar).toBe(false);
    expect(res.compactBranch).toBe(false);
  });

  it("displays all typical full-mode items at 840px with zero overflow", () => {
    const typicalFullItems = [
      makeItem("git.branch", "left", 100, "main ↑1 *2 +1"),
      makeItem("runtime.current", "left", 80, "PI"),
      makeItem("session.context", "center", 95, "28%", { progress: 0.28 }),
      makeItem("session.tokens", "right", 85, "↑44.0k ↓12.0k"),
      makeItem("session.cache", "right", 75, "74%"),
      makeItem("session.cost", "right", 70, "$0.042"),
      makeItem("session.time", "right", 65, "12m34s"),
      makeItem("magpie.telemetry", "right", 48, "acct-prod · 85% · 420ms"),
    ];

    const res = computeStatusLineLayout({
      items: typicalFullItems,
      containerWidth: 840,
    });

    expect(res.overflowItems).toHaveLength(0);
    expect(res.leftItems.map((i) => i.id)).toEqual([
      "git.branch",
      "runtime.current",
    ]);
    expect(res.centerItems.map((i) => i.id)).toEqual(["session.context"]);
    expect(res.rightItems.map((i) => i.id)).toEqual([
      "session.tokens",
      "session.cache",
      "session.cost",
      "session.time",
      "magpie.telemetry",
    ]);
  });

  it("folds lower-priority full-mode items into overflowItems when width is insufficient", () => {
    const res = computeStatusLineLayout({
      items: FULL_MODE_ITEMS,
      containerWidth: 560,
    });

    expect(res.overflowItems.length).toBeGreaterThan(0);
    expect(res.centerItems.map((i) => i.id)).toEqual(["session.context"]);
    // High-priority git.branch stays visible while lowest-priority telemetry overflows
    expect(res.leftItems.map((i) => i.id)).toContain("git.branch");
    expect(res.overflowItems.map((i) => i.id)).toContain("magpie.telemetry");
    // No duplicates between visible and overflow
    const visibleIds = new Set([
      ...res.leftItems.map((i) => i.id),
      ...res.rightItems.map((i) => i.id),
    ]);
    for (const ov of res.overflowItems) {
      expect(visibleIds.has(ov.id)).toBe(false);
    }
  });

  it("keeps warning/danger items visible ahead of normal metrics under tight width", () => {
    const itemsWithWarning = FULL_MODE_ITEMS.map((it) =>
      it.id === "team.agents"
        ? { ...it, tone: "warning" as const, text: "队员 1 待处理" }
        : it,
    );

    const res = computeStatusLineLayout({
      items: itemsWithWarning,
      containerWidth: 480,
    });

    expect(res.leftItems.map((i) => i.id)).toContain("team.agents");
    expect(res.compactBranch).toBe(true);
  });

  it("switches context bar to text-only on ultra-narrow viewports", () => {
    const res = computeStatusLineLayout({
      items: FULL_MODE_ITEMS,
      containerWidth: 340,
    });

    expect(res.hideContextBar).toBe(true);
    expect(res.compactBranch).toBe(true);
    expect(res.centerItems.map((i) => i.id)).toEqual(["session.context"]);
    expect(res.overflowItems.length).toBeGreaterThan(0);
  });

  it("keeps compact session.usage beside session.cost without overflowing", () => {
    const items = [
      makeItem("git.branch", "left", 100, "main"),
      makeItem("session.context", "center", 95, "32%", { progress: 0.32 }),
      makeItem("session.tokens", "right", 85, "↑12k ↓3k"),
      makeItem("session.cost", "right", 70, "$0.02"),
      makeItem("session.usage", "right", 72, "5h 68% 7d 86% ✦2"),
      makeItem("magpie.telemetry", "right", 48, "1.2s"),
    ];
    const res = computeStatusLineLayout({
      items,
      containerWidth: 680,
    });
    expect(res.rightItems.map((i) => i.id)).toContain("session.usage");
  });
});

describe("formatStatusItemTooltip", () => {
  async function createT(lng: "zh-CN" | "en") {
    const inst = i18next.createInstance();
    await inst.init({
      lng,
      resources: {
        "zh-CN": { translation: zhCN },
        en: { translation: en },
      },
      interpolation: { escapeValue: false },
    });
    return inst.t.bind(inst);
  }

  it("localizes all built-in and plugin status tooltips in zh-CN and en", async () => {
    const tZh = await createT("zh-CN");
    const tEn = await createT("en");

    const tokensItem = makeItem("session.tokens", "right", 85, "↑44.0k ↓12.0k", {
      tooltip: "Input 44.0k · Output 12.0k · Cache read 26.0k",
    });
    expect(formatStatusItemTooltip(tokensItem, tZh)).toBe(
      "输入 44.0k · 输出 12.0k · 缓存读取 26.0k",
    );
    expect(formatStatusItemTooltip(tokensItem, tEn)).toBe(
      "Input 44.0k · Output 12.0k · Cache read 26.0k",
    );

    const cacheItem = makeItem("session.cache", "right", 75, "74%", {
      tooltip: "Cache hit 74% · read 26.0k · write 2.4k",
    });
    expect(formatStatusItemTooltip(cacheItem, tZh)).toBe(
      "缓存命中 74% · 读取 26.0k · 写入 2.4k",
    );
    expect(formatStatusItemTooltip(cacheItem, tEn)).toBe(
      "Cache hit 74% · read 26.0k · write 2.4k",
    );

    const costItem = makeItem("session.cost", "right", 70, "$0.042", {
      tooltip: "Session cost: $0.042",
    });
    expect(formatStatusItemTooltip(costItem, tZh)).toBe("本会话费用：$0.042");
    expect(formatStatusItemTooltip(costItem, tEn)).toBe("Session cost: $0.042");

    const timeItem = makeItem("session.time", "right", 65, "1m24s", {
      tooltip: "Active 1m24s · Session 4m10s",
    });
    expect(formatStatusItemTooltip(timeItem, tZh)).toBe(
      "活跃耗时 1m24s · 会话时长 4m10s",
    );
    expect(formatStatusItemTooltip(timeItem, tEn)).toBe(
      "Active 1m24s · Session 4m10s",
    );

    const runtimeItem = makeItem("runtime.current", "left", 80, "PI", {
      tooltip: "PI v1.2.3",
    });
    expect(formatStatusItemTooltip(runtimeItem, tZh)).toBe("执行引擎：PI v1.2.3");
    expect(formatStatusItemTooltip(runtimeItem, tEn)).toBe("Runtime: PI v1.2.3");

    // Plugin-contributed status items (such as `magpie.telemetry`) pass through
    // their plugin-formatted tooltip directly without desktop-layer hardcoding.
    const pluginTelemetryItem = makeItem("magpie.telemetry", "right", 48, "acct · 420ms", {
      tooltip: "Magpie 网关 · 实际应答：cursor/composer-2.5 · 首字耗时：420ms",
    });
    expect(formatStatusItemTooltip(pluginTelemetryItem, tZh)).toBe(
      "Magpie 网关 · 实际应答：cursor/composer-2.5 · 首字耗时：420ms",
    );
    expect(formatStatusItemTooltip(pluginTelemetryItem, tEn)).toBe(
      "Magpie 网关 · 实际应答：cursor/composer-2.5 · 首字耗时：420ms",
    );

    const teamAgentsItem = makeItem("team.agents", "left", 65, "队员 2 运行", {
      tooltip: "当前会话队员：2 运行中，1 待处理，共 3 名",
    });
    expect(formatStatusItemTooltip(teamAgentsItem, tEn)).toBe(
      "Session agents: 2 running, 1 waiting, 3 total",
    );

    const bashJobsItem = makeItem("bash.jobs", "left", 60, "1 job · 2 svcs", {
      tooltip: "1 background job(s), 2 service(s)",
    });
    expect(formatStatusItemTooltip(bashJobsItem, tZh)).toBe(
      "后台任务：1 个任务，2 个服务",
    );

    const recentItem = makeItem("bash.jobs", "left", 60, "2 recent", {
      tooltip: "0 active, 2 recent finished",
    });
    expect(formatStatusItemInlineText(recentItem, tZh)).toBe("2 最近结束");
    expect(formatStatusItemInlineText(recentItem, tEn)).toBe("2 recent");
    expect(formatStatusItemTooltip(recentItem, tZh)).toBe("最近结束的后台任务：2 个");
    expect(formatStatusItemTooltip(recentItem, tEn)).toBe("2 recently finished background task(s)");

    const prWithTitle = makeItem("git.pr", "left", 92, "PR #42", {
      tooltip:
        "Pull Request #42 Polish status bar graphics (OPEN) · https://github.com/acme/demo/pull/42",
    });
    expect(formatStatusItemTooltip(prWithTitle, tZh)).toBe(
      "拉取请求 #42 (OPEN) · Polish status bar graphics · https://github.com/acme/demo/pull/42",
    );

    const usageItem = makeItem("session.usage", "right", 72, "5h 68% ✦3", {
      tooltip:
        "Pro · acme · 5h：剩余 68%（已用 32% · 1h11m后重置） · 重置次数：3 次 · 余额：$12.50",
    });
    expect(formatStatusItemTooltip(usageItem, tEn)).toBe(
      "Pro · acme · 5h: 68% left (32% used · Resets in 1h11m) · Reset credits: 3 banked · Balance: $12.50",
    );

    expect(
      formatStatusItemInlineText(
        makeItem("team.mode", "left", 55, "团队 · 标准"),
        tEn,
      ),
    ).toBe("Team · Standard");
    expect(
      formatStatusItemInlineText(
        makeItem("team.mode", "left", 55, "团队 · 严格"),
        tEn,
      ),
    ).toBe("Team · Strict");
    expect(
      formatStatusItemInlineText(
        makeItem("team.mode", "left", 55, "团队 · 自检"),
        tZh,
      ),
    ).toBe("团队 · 自检");
    expect(
      formatStatusItemInlineText(
        makeItem("team.agents", "left", 65, "队员 2 运行 · 1 待处理"),
        tZh,
      ),
    ).toBe("2 运行 · 1 待确认");
    expect(formatStatusItemInlineText(bashJobsItem, tZh)).toBe(
      "1 任务 · 2 服务",
    );
  });
});

describe("status-line-display parsers", () => {
  it("parses git branch, sync counters, and aggregated dirty file counts cleanly", () => {
    const parsed = parseGitStatusDisplay("feat/status ↑2 ↓1 *3 +1 ?2", "git-fork");
    expect(parsed.branchName).toBe("feat/status");
    expect(parsed.syncTokens).toEqual(["↑2", "↓1"]);
    expect(parsed.modified).toBe(3);
    expect(parsed.staged).toBe(1);
    expect(parsed.untracked).toBe(2);
    expect(parsed.dirtyTotal).toBe(6);
    expect(parsed.isWorktree).toBe(true);
  });

  it("parses graphical cache ratio, compact token numbers, and inline quota windows", () => {
    const cache = parseCacheStatusDisplay(
      makeItem("session.cache", "right", 75, "74%", {
        progress: 0.74,
        tooltip: "Cache hit 74% · read 26.0k · write 2.4k · input 6.8k",
      }),
    );
    expect(cache.pct).toBe(74);
    expect(cache.ratio).toBeCloseTo(0.74, 2);
    expect(cache.readLabel).toBe("26k");
    expect(cache.writeLabel).toBe("2.4k");
    expect(cache.inputLabel).toBe("6.8k");

    const tokens = parseTokensStatusDisplay(
      makeItem("session.tokens", "right", 85, "↑44.0k ↓1.5k", {
        tooltip: "Input 18.0k · Output 1.5k · Cache read 26.0k",
      }),
    );
    expect(tokens.inLabel).toBe("44k");
    expect(tokens.outLabel).toBe("1.5k");
    expect(tokens.entries.map((e) => `${e.key}:${e.valueLabel}`)).toEqual([
      "input:18k",
      "output:1.5k",
      "cacheRead:26k",
    ]);

    const usageUsed = parseInlineUsageSegments("5h 82% 7d 14% ✦3▲1");
    expect(usageUsed.windows).toEqual([
      { label: "5h", pct: 82, usedPct: 82, remainingPct: 18, tone: "warning" },
      { label: "7d", pct: 14, usedPct: 14, remainingPct: 86, tone: "default" },
    ]);
    expect(usageUsed.resetCount).toBe("3");
    expect(usageUsed.resetWarning).toBe(true);

    const usageRemaining = parseInlineUsageSegments(
      "5h 18% 7d 86% ✦3▲1",
      "remaining",
    );
    expect(usageRemaining.windows).toEqual([
      { label: "5h", pct: 18, usedPct: 82, remainingPct: 18, tone: "warning" },
      { label: "7d", pct: 86, usedPct: 14, remainingPct: 86, tone: "default" },
    ]);
  });

  it("ticks live session.time every second while running and freezes cleanly when turn ends", () => {
    expect(formatStatusDuration(400)).toBe("0s");
    expect(formatStatusDuration(9_800)).toBe("9s");
    expect(formatStatusDuration(84_200)).toBe("1m24s");
    expect(formatStatusDuration(3_900_000)).toBe("1h5m");

    const baseTs = 1_700_000_100_000;
    const runningItem = makeItem("session.time", "right", 65, "10s", {
      timing: {
        baseActiveMs: 10_000,
        turnStartedAt: baseTs,
        sessionCreatedAt: baseTs - 60_000,
      },
    });

    // +3.2s into running turn -> 10s + 3.2s = 13s active, 1m3s session
    const t3 = resolveLiveSessionTimeDisplay({
      item: runningItem,
      now: baseTs + 3_200,
      sessionRunning: true,
    });
    expect(t3.text).toBe("13s");
    expect(t3.activeLabel).toBe("13s");
    expect(t3.sessionLabel).toBe("1m3s");

    // +15.1s into running turn -> 10s + 15.1s = 25s active
    const t15 = resolveLiveSessionTimeDisplay({
      item: runningItem,
      now: baseTs + 15_100,
      sessionRunning: true,
    });
    expect(t15.text).toBe("25s");

    // Turn finishes locally at +16.4s before trailing snapshot arrives -> freezes at 26s even if now advances to +25s
    const frozen = resolveLiveSessionTimeDisplay({
      item: runningItem,
      now: baseTs + 25_000,
      sessionRunning: false,
      lastEndedTurnAt: baseTs + 16_400,
    });
    expect(frozen.text).toBe("26s");

    // Optimistic new turn starts locally before Core snapshot arrives
    const idleItem = makeItem("session.time", "right", 65, "26s", {
      timing: {
        baseActiveMs: 26_400,
        sessionCreatedAt: baseTs - 60_000,
      },
    });
    const optimistic = resolveLiveSessionTimeDisplay({
      item: idleItem,
      now: baseTs + 30_500,
      sessionRunning: true,
      streamingTurnStartedAt: baseTs + 28_000,
      snapshotUpdatedAt: baseTs + 27_000,
    });
    // 26.4s + 2.5s = 28.9s -> 28s
    expect(optimistic.text).toBe("28s");
  });
});
