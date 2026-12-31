import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunningStatusBar } from "../src/components/composer/RunningStatusBar.tsx";
import { AgentBatchCard } from "../src/components/stream/AgentBatchCard.tsx";
import { InboxReportCard } from "../src/components/stream/InboxReportCard.tsx";
import { SessionAgentTabs } from "../src/components/stream/SessionAgentTabs.tsx";
import {
  SessionTeamModeBadge,
  TeamTopbarStatusButton,
} from "../src/components/TeamTopbarControl.tsx";
import {
  resolveTeamUserStatus,
  mapPlanThreadStateToUserStatus,
} from "../src/components/agent-hub/agent-hub-format.ts";
import { AgentHubDrawer } from "../src/components/AgentHubDrawer.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import {
  classifyReportStatusBucket,
  formatAgentFailureReason,
  formatDispatchClockHHMM,
  formatWaitingAgentsList,
  resolveReportItemStatus,
} from "../src/lib/inbox-report-format.ts";
import {
  buildAgentIndexes,
  isAgentEffectivelyActive,
  isAgentReportedEarly,
  isAgentRetiredAfterCompletion,
  isAgentStalled,
  resolveTeamModeSource,
  useAgentHubStore,
  type AgentRecordView,
} from "../src/store/agent-hub-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

// These cases cover expanded card content, so render in detailed mode.
Object.assign(useSettingsStore.getInitialState(), { compactStream: false });

function makeAgent(overrides: Partial<AgentRecordView> = {}): AgentRecordView {
  return {
    id: "agent_1",
    name: "编码-预算",
    parentSessionId: "root_1",
    childSessionId: "child_1",
    role: "coder",
    status: "running",
    assignment: "实现预算统计逻辑",
    requestCount: 4,
    requestBudget: 80,
    tokens: 5_000,
    cost: 0.02,
    linesAdded: 12,
    linesRemoved: 3,
    continuationCount: 0,
    startedAt: new Date(2026, 11, 6, 11, 20, 0).getTime(),
    lastActivityAt: new Date(2026, 11, 6, 11, 25, 0).getTime(),
    depth: 1,
    ...overrides,
  };
}

function setHubState(patch: Record<string, unknown>): void {
  Object.assign(useAgentHubStore.getInitialState(), patch);
  useAgentHubStore.setState(patch);
}

function setSessState(patch: Record<string, unknown>): void {
  Object.assign(useSessionStore.getInitialState(), patch);
  useSessionStore.setState(patch);
}

/** The lead is idle with nothing else progressing, so open items fall to the user. */
function setStoppedLead(id = "root_1"): void {
  const lead = { id, runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1_000 };
  setSessState({ sessions: [lead], sessionsById: { [id]: lead } });
}

function resetStores(): void {
  setHubState({
    agents: [],
    agentById: {},
    agentByChildSession: {},
    agentsByParent: {},
    activityByAgentId: {},
    runningAgentsCount: 0,
    attentionAgentsCount: 0,
    alerts: [],
    teamRuns: [],
    roleLabels: {},
    availableRoles: [],
    teamModeBySession: {},
    batchBySession: {},
    planBySession: {},
    loading: false,
    hubOpen: false,
  });

  setSessState({
    sessions: [],
    sessionsById: {},
    activeSessionId: null,
    sessionTitles: {},
    messagesBySession: {},
    pendingTeamMode: null,
  });
}

describe("Team Collaboration UI", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    resetStores();
  });

  afterEach(() => {
    resetStores();
  });

  it("1. reportedEarly renders as ended-without-delivery: amber, not green, not running", () => {
    const earlyAgent = makeAgent({
      status: "idle",
      reportedEarly: true,
      reasonText: "外部代答已返回，等待正式交付",
    });

    expect(isAgentReportedEarly(earlyAgent)).toBe(true);
    // It will never progress on its own: must not keep the session looking busy.
    expect(isAgentEffectivelyActive(earlyAgent)).toBe(false);

    const idx = buildAgentIndexes([earlyAgent], []);
    expect(idx.runningAgentsCount).toBe(0);

    const htmlEarly = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            agentId: earlyAgent.id,
            childSessionId: earlyAgent.childSessionId,
            name: earlyAgent.name,
            role: earlyAgent.role,
            status: "idle",
            reportedEarly: true,
          },
        ],
        onOpenSession: () => {},
      }),
    );

    expect(htmlEarly).toContain('data-agent-status="reported_early"');
    expect(htmlEarly).toContain('data-status-tone="waiting"');
    expect(htmlEarly).not.toContain('data-status-tone="ok"');
    expect(htmlEarly).not.toContain('data-status-tone="running"');
    expect(htmlEarly).toContain("未正式交付");
    expect(htmlEarly).not.toContain("运行中");

    // Once formal delivery lands (reportedEarly: false), status flips to green ok
    const htmlDelivered = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            agentId: "agent_done",
            name: "编码-完成",
            role: "coder",
            status: "idle",
            reportedEarly: false,
          },
        ],
      }),
    );
    expect(htmlDelivered).toContain('data-status-tone="ok"');
    expect(htmlDelivered).toContain("已交付");

    // InboxReportCard & status classification
    const earlyInboxItem = {
      id: "inb_1",
      kind: "agent.result",
      sourceId: "agent_1",
      agentId: "agent_1",
      title: "Completed: 编码-预算 (coder)",
      status: "idle",
      reportedEarly: true,
      completed: false,
      body: "代答已回",
    };
    const effStatus = resolveReportItemStatus(earlyInboxItem, "idle", {
      reportedEarly: true,
    });
    expect(effStatus).toBe("reported_early");
    expect(classifyReportStatusBucket(earlyInboxItem, effStatus)).toBe("notice");

    const inboxHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(InboxReportCard, {
          disclosureId: "inbox",
          text: "",
          inboxMeta: { mergedCount: 1, items: [earlyInboxItem] },
        }),
      ),
    );
    expect(inboxHtml).toContain('data-report-status="reported_early"');
    expect(inboxHtml).toContain('data-status-tone="waiting"');
    expect(inboxHtml).not.toContain('data-status-tone="ok"');
    expect(inboxHtml).toContain("未正式交付");
  });

  it("2. stalled bubbles up in amber on both AgentBatchCard and SessionAgentTabs", () => {
    const stalledAgent = makeAgent({
      id: "agent_stalled",
      name: "评审-卡住",
      childSessionId: "child_stalled",
      role: "reviewer",
      status: "running",
      stalled: true,
      stallReason: "已 18 分钟无新进展",
      reasonCode: "stalled",
      reasonParams: { minutes: 18 },
    });

    expect(isAgentStalled(stalledAgent)).toBe(true);
    setStoppedLead();
    const idx = buildAgentIndexes([stalledAgent], []);
    expect(idx.attentionAgentsCount).toBe(1);

    setHubState({
      agents: [stalledAgent],
      ...idx,
    });
    setSessState({
      sessions: [
        {
          id: "root_1",
          runtimeId: "pi",
          cwd: "/repo",
          status: "idle",
          createdAt: 1_000,
        },
        {
          id: "child_stalled",
          parentSessionId: "root_1",
          runtimeId: "pi",
          cwd: "/repo",
          status: "running",
          createdAt: 1_100,
        },
      ],
    });

    const batchHtml = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            agentId: stalledAgent.id,
            childSessionId: stalledAgent.childSessionId,
            name: stalledAgent.name,
            role: stalledAgent.role,
            status: "running",
          },
        ],
      }),
    );
    expect(batchHtml).toContain('data-agent-status="stalled"');
    expect(batchHtml).toContain('data-status-tone="waiting"');
    expect(batchHtml).toContain("等你处理");
    expect(batchHtml).toContain("已超过 18 分钟无新进展");

    const tabsHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionAgentTabs, {
          rootSessionId: "root_1",
          activeSessionId: "root_1",
          onSelectSession: () => {},
        }),
      ),
    );
    expect(tabsHtml).toContain('data-tab-stalled="true"');
    expect(tabsHtml).toContain('data-status-tone="waiting"');
  });

  it("3. waiting_agents displays '等待队员：A、B' in RunningStatusBar", () => {
    const t = i18n.getFixedT("zh-CN");
    expect(formatWaitingAgentsList(["A", "B"], t)).toBe("A、B");
    expect(formatWaitingAgentsList(["A", "B", "C", "D"], t)).toBe("A、B、C 等 4 人");
    const tEn = i18n.getFixedT("en");
    expect(formatWaitingAgentsList(["A", "B"], tEn)).toBe("A, B");
    expect(formatWaitingAgentsList(["A", "B", "C", "D"], tEn)).toBe("A, B, C +1");

    const rootSession = {
      id: "root_wait",
      runtimeId: "pi",
      cwd: "/repo",
      status: "idle" as const,
      createdAt: 1_000,
      activity: {
        state: "waiting_agents" as const,
        since: 1_000,
        lastEventAt: 1_000,
        detail: "2",
      },
      waitingAgentNames: ["编码-预算", "评审-安全"],
    };
    setSessState({
      activeSessionId: "root_wait",
      sessions: [rootSession],
      sessionsById: { root_wait: rootSession },
    });

    const html = renderToStaticMarkup(
      createElement(RunningStatusBar, {
        open: false,
        cwd: "/repo",
        onStop: () => {},
      }),
    );
    expect(html).toContain('data-testid="waiting-agents-status-bar"');
    expect(html).toContain("等待队员：编码-预算、评审-安全");
  });

  it("3b. running run_command renders localized tool title in RunningStatusBar", async () => {
    const prevLang = i18n.language;
    const rootSession = {
      id: "root_run_cmd",
      runtimeId: "pi",
      cwd: "/repo",
      status: "running" as const,
      createdAt: 1_000,
    };
    setSessState({
      activeSessionId: "root_run_cmd",
      sessions: [rootSession],
      sessionsById: { root_run_cmd: rootSession },
      messagesBySession: {
        root_run_cmd: [
          {
            id: "m_assistant",
            role: "assistant",
            status: "streaming",
            text: "",
            timestamp: 1_000,
            toolCalls: [
              {
                id: "tc_1",
                name: "run_command",
                input: { CommandLine: "echo hi" },
                status: "running",
              },
            ],
          },
        ],
      },
    });

    try {
      await i18n.changeLanguage("zh-CN");
      const zhHtml = renderToStaticMarkup(
        createElement(RunningStatusBar, {
          open: true,
          cwd: "/repo",
          onStop: () => {},
        }),
      );
      expect(zhHtml).toContain("正在运行 终端命令…");
      expect(zhHtml).not.toContain("run_command");

      await i18n.changeLanguage("en");
      const enHtml = renderToStaticMarkup(
        createElement(RunningStatusBar, {
          open: true,
          cwd: "/repo",
          onStop: () => {},
        }),
      );
      expect(enHtml).toContain("Running Terminal…");
      expect(enHtml).not.toContain("run_command");
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });

  it("4. interrupted/failed InboxReportCard renders Chinese reason and 续做/追问/改派 buttons", () => {
    const t = i18n.getFixedT("zh-CN");
    expect(formatAgentFailureReason("The operation was aborted", "aborted", t)).toBe(
      "任务在交付前被中断",
    );
    expect(formatAgentFailureReason("user", "aborted", t)).toBe("由用户手动叫停");
    expect(formatAgentFailureReason("hardCap", "aborted", t)).toBe(
      "达到最大步数上限自动停止",
    );
    // Unrecognized raw runtime text is never surfaced verbatim.
    expect(formatAgentFailureReason("ECONNREFUSED 127.0.0.1:443 internal", "failed", t)).toBe(
      "执行过程中发生异常",
    );

    const abortedItem = {
      id: "inb_abort",
      kind: "agent.result",
      sourceId: "agent_abort",
      agentId: "agent_abort",
      name: "编码-接口",
      role: "coder",
      title: "Aborted: 编码-接口 (coder)",
      status: "aborted",
      continuable: true,
      reasonCode: "aborted",
      reasonParams: { error: "user" },
      body: "Turn was aborted/interrupted (Request aborted).",
    };

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(InboxReportCard, {
          disclosureId: "inbox",
          text: "",
          inboxMeta: { mergedCount: 1, items: [abortedItem] },
        }),
      ),
    );

    expect(html).toContain('data-testid="inbox-report-recovery-bar"');
    expect(html).toContain("由用户手动叫停");
    expect(html).toContain("续做");
    expect(html).toContain("追问");
    expect(html).toContain("改派");
  });

  it("5. topbar shows only the current session's 'N 人在忙' (no pending count) and teammate view displays '你在看：XX（主控派于 HH:MM）'", () => {
    setStoppedLead();
    const scoped = [
      makeAgent({ id: "a1", childSessionId: "c1" }),
      makeAgent({ id: "a2", childSessionId: "c2" }),
      makeAgent({ id: "a3", childSessionId: "c3" }),
      makeAgent({ id: "a_wait", childSessionId: "c4", status: "waiting_approval" }),
      makeAgent({
        id: "other",
        parentSessionId: "root_other",
        childSessionId: "c_other",
      }),
    ];
    setHubState({ agents: scoped, ...buildAgentIndexes(scoped, []) });
    setSessState({ activeSessionId: "root_1" });

    const topbarHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TeamTopbarStatusButton)),
    );
    expect(topbarHtml).toContain('data-testid="topbar-team-status"');
    expect(topbarHtml).toContain("3 个运行中，1 个待审批");
    expect(topbarHtml).not.toContain("待处理");
    expect(topbarHtml).toContain('data-attention="true"');

    const ts = new Date(2026, 11, 6, 11, 20, 0).getTime();
    expect(formatDispatchClockHHMM(ts)).toBe("11:20");

    const agent = makeAgent({
      id: "agent_view",
      name: "编码-加权预算",
      childSessionId: "child_view",
      startedAt: ts,
    });
    const idx = buildAgentIndexes([agent], []);
    setHubState({ agents: [agent], ...idx });
    setSessState({
      sessions: [
        { id: "root_1", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: ts - 1000 },
        {
          id: "child_view",
          parentSessionId: "root_1",
          runtimeId: "pi",
          cwd: "/repo",
          status: "running",
          createdAt: ts,
        },
      ],
    });

    const tabsHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionAgentTabs, {
          rootSessionId: "root_1",
          activeSessionId: "child_view",
          onSelectSession: () => {},
        }),
      ),
    );
    expect(tabsHtml).toContain('data-testid="teammate-viewing-banner"');
    expect(tabsHtml).toContain("你在看：编码-加权预算（主控派于 11:20）");
  });

  it("6. AgentBatchCard exposes direct 叫停 and 追加指令 buttons without expanding", () => {
    const runningAgent = makeAgent({ id: "agent_live", name: "编码-前端", status: "running" });
    const idx = buildAgentIndexes([runningAgent], []);
    setHubState({ agents: [runningAgent], ...idx });

    const html = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            agentId: runningAgent.id,
            childSessionId: runningAgent.childSessionId,
            name: runningAgent.name,
            role: runningAgent.role,
            status: "running",
          },
        ],
      }),
    );
    expect(html).toContain("叫停");
    expect(html).toContain("追加指令");
  });

  it("7. topbar team badge maps all sources (你开启 / 项目默认 / 主控自动)", () => {
    expect(resolveTeamModeSource({ source: "launch" })).toBe("user");
    expect(resolveTeamModeSource({ source: "user_intent" })).toBe("user");
    expect(resolveTeamModeSource({ source: "user" })).toBe("user");
    expect(resolveTeamModeSource({ source: "project" })).toBe("project");
    expect(resolveTeamModeSource({ source: "lead" })).toBe("auto");
    expect(resolveTeamModeSource({ source: "auto" })).toBe("auto");

    const userBadgeHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionTeamModeBadge, {
          sessionId: "sess_u",
          sessionTeamModeState: {
            mode: "on",
            tier: "light",
            guardEnabled: true,
            userLocked: true,
            source: "launch",
          },
        }),
      ),
    );
    expect(userBadgeHtml).toContain('data-testid="topbar-session-team-badge"');
    expect(userBadgeHtml).toContain('data-team-source="user"');
    expect(userBadgeHtml).toContain("你开启");

    const projectBadgeHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionTeamModeBadge, {
          sessionId: "sess_p",
          sessionTeamModeState: {
            mode: "on",
            tier: "full",
            guardEnabled: true,
            userLocked: false,
            source: "project",
          },
        }),
      ),
    );
    expect(projectBadgeHtml).toContain('data-team-source="project"');
    expect(projectBadgeHtml).toContain("项目默认");

    const leadBadgeHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionTeamModeBadge, {
          sessionId: "sess_l",
          sessionTeamModeState: {
            mode: "on",
            tier: "light",
            guardEnabled: true,
            userLocked: false,
            source: "lead",
          },
        }),
      ),
    );
    expect(leadBadgeHtml).toContain('data-team-source="auto"');
    expect(leadBadgeHtml).toContain("主控自动");
  });

  it("7. dismissed failed agents leave attentionAgentsCount while remaining in All history, and AgentHubDrawer renders single & batch dismiss controls", () => {
    const activeFail = makeAgent({
      id: "agent_fail_open",
      name: "接口探测-未处理",
      status: "failed",
      error: "Connection refused",
    });
    const dismissedFail = makeAgent({
      id: "agent_fail_dismissed",
      name: "旧任务-已忽略",
      status: "failed",
      error: "Rate limit",
      dismissedAt: 1_700_000_050_000,
    });

    setStoppedLead();
    const idx = buildAgentIndexes([activeFail, dismissedFail], []);
    expect(idx.attentionAgentsCount).toBe(1);

    setHubState({
      agents: [activeFail, dismissedFail],
      ...idx,
      hubOpen: true,
      hubFilter: "attention",
    });

    setSessState({ activeSessionId: "root_1" });
    const topbarOneHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TeamTopbarStatusButton)),
    );
    expect(topbarOneHtml).toContain('data-attention="true"');
    expect(topbarOneHtml).not.toContain("待处理");

    const drawerHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    expect(drawerHtml).toContain('data-testid="agent-hub-dismiss-all"');
    expect(drawerHtml).toContain("清理失败项 (1)");
    expect(drawerHtml).toContain('data-testid="hub-dismiss-agent_fail_open"');
    expect(drawerHtml).toContain("接口探测-未处理");
    expect(drawerHtml).not.toContain("旧任务-已忽略");

    // Once all failed items are dismissed, topbar collapses back to quiet icon button
    const allDismissedIdx = buildAgentIndexes(
      [{ ...activeFail, dismissedAt: 1_700_000_060_000 }, dismissedFail],
      [],
    );
    expect(allDismissedIdx.attentionAgentsCount).toBe(0);
    setHubState({
      agents: [{ ...activeFail, dismissedAt: 1_700_000_060_000 }, dismissedFail],
      ...allDismissedIdx,
      hubOpen: false,
    });
    const topbarQuietHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TeamTopbarStatusButton)),
    );
    expect(topbarQuietHtml).not.toContain('data-attention="true"');
  });

  it("8. formally delivered expired/killed teammates count as done and render as 已收工 / Retired while undelivered ones remain failed with recovery actions", async () => {
    const retiredExpired = makeAgent({
      id: "agent_retired_exp",
      name: "编码-鉴权交付后过期",
      status: "expired",
      yieldData: { summary: "鉴权中间件已完成并通过测试" },
      reportedEarly: false,
      reasonCode: "expired",
    });
    const retiredKilled = makeAgent({
      id: "agent_retired_kill",
      name: "评审-收尾清理",
      role: "reviewer",
      status: "killed",
      yieldData: "审查通过，无阻塞问题",
      reportedEarly: false,
      reasonCode: "killed",
    });
    const earlyExpired = makeAgent({
      id: "agent_early_exp",
      name: "编码-未正式交付过期",
      status: "expired",
      yieldData: { summary: "半截代答", reportedEarly: true },
      reportedEarly: true,
      reasonCode: "expired",
    });
    const undeliveredKilled = makeAgent({
      id: "agent_undelivered_kill",
      name: "编码-中途终止",
      status: "killed",
      reasonCode: "killed",
    });

    expect(isAgentRetiredAfterCompletion(retiredExpired)).toBe(true);
    expect(isAgentRetiredAfterCompletion(retiredKilled)).toBe(true);
    expect(isAgentRetiredAfterCompletion(earlyExpired)).toBe(false);
    expect(isAgentRetiredAfterCompletion(undeliveredKilled)).toBe(false);
    expect(
      isAgentRetiredAfterCompletion(
        makeAgent({ status: "expired", yieldData: { summary: "ok" }, error: "fatal" }),
      ),
    ).toBe(false);

    const all = [retiredExpired, retiredKilled, earlyExpired, undeliveredKilled];
    setHubState({
      agents: all,
      ...buildAgentIndexes(all, []),
      hubOpen: true,
      hubFilter: "all",
    });
    setSessState({ activeSessionId: "root_1" });

    const drawerZh = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    // 2 retired-after-delivery -> done=2; 2 undelivered expired/killed -> failed=2
    expect(drawerZh).toContain('data-testid="agent-hub-stat-done" data-stat-value="2"');
    expect(drawerZh).toContain('data-testid="agent-hub-stat-failed" data-stat-value="2"');
    expect(drawerZh).toContain("已收工");
    expect(drawerZh).toContain("已终止");

    const batchZh = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            agentId: retiredExpired.id,
            name: retiredExpired.name,
            role: retiredExpired.role,
            status: retiredExpired.status,
          },
          {
            agentId: undeliveredKilled.id,
            name: undeliveredKilled.name,
            role: undeliveredKilled.role,
            status: undeliveredKilled.status,
          },
        ],
      }),
    );
    expect(batchZh).toContain('data-agent-status="retired"');
    expect(batchZh).toContain("鉴权中间件已完成并通过测试");
    expect(batchZh).not.toContain("队员空闲超时已回收");
    // Undelivered killed entry still surfaces recovery actions ("改派")
    expect(batchZh).toContain('data-agent-status="killed"');
    expect(batchZh).toContain("改派");

    await i18n.changeLanguage("en");
    const drawerEn = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    expect(drawerEn).toContain("Retired");
  });

  it("9. renders Outcome Threads from team://plan, attention summary banner, conflict recovery buttons, loading skeleton, round badge, and hides topbar Hub button when team mode is off with 0 agents", () => {
    // (a) Topbar Hub button hidden when team mode is off and session has 0 subagents
    setSessState({
      activeSessionId: "solo_sess",
      sessions: [
        { id: "solo_sess", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1000 },
      ],
      sessionsById: {
        solo_sess: { id: "solo_sess", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1000 },
      },
    });
    const hiddenTopbar = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TeamTopbarStatusButton)),
    );
    expect(hiddenTopbar).toBe("");

    // Once team mode is on, topbar Hub button appears even before dispatching subagents
    setHubState({
      teamModeBySession: {
        solo_sess: { sessionId: "solo_sess", mode: "on", tier: "light", guardEnabled: true },
      },
    });
    const shownTopbar = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TeamTopbarStatusButton)),
    );
    expect(shownTopbar).not.toBe("");

    // (b) Initial loading skeleton (no empty-state flash)
    setHubState({
      agents: [],
      loading: true,
      hubOpen: true,
    });
    const skeletonHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    expect(skeletonHtml).toContain('data-testid="agent-hub-loading-skeleton"');
    expect(skeletonHtml).not.toContain("还没有团队活动");

    // (c) Outcome Threads view (>2 teammates + plan), attention banner, conflict recovery, and empty 'Other' omission
    const a1 = makeAgent({
      id: "ag_1",
      name: "coder-plan",
      status: "idle",
      yieldData: { summary: "plan api ready" },
      reportedEarly: false,
      continuationCount: 1,
    });
    const a2 = makeAgent({
      id: "ag_2",
      name: "coder-ui",
      status: "idle",
      yieldData: { summary: "ui ready" },
      reportedEarly: false,
      isolation: {
        mode: "worktree",
        repoRoot: "/repo",
        worktreePath: "/repo/.wt/ag_2",
        branch: "mira/agent/ag_2",
        applyPolicy: "patch",
        status: "conflict",
        error: "git apply --3way failed on AgentHubDrawer.tsx",
      },
    });
    const a3 = makeAgent({
      id: "ag_3",
      name: "coder-smoke",
      status: "expired",
      yieldData: { summary: "smoke passed" },
      reportedEarly: false,
    });

    expect(resolveTeamUserStatus(a1)).toBe("completed");
    expect(resolveTeamUserStatus(a2, { owner: "user", reason: "conflict" })).toBe("attention");
    expect(resolveTeamUserStatus(a2, { owner: "lead", reason: "conflict" })).toBe("with_lead");
    expect(resolveTeamUserStatus(a3)).toBe("retired");
    expect(mapPlanThreadStateToUserStatus("blocked")).toBe("attention");
    expect(mapPlanThreadStateToUserStatus("review")).toBe("in_progress");
    expect(mapPlanThreadStateToUserStatus("done")).toBe("completed");

    const all = [a1, a2, a3];
    setSessState({
      activeSessionId: "root_1",
      sessions: [
        { id: "root_1", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1000 },
      ],
      sessionsById: {
        root_1: { id: "root_1", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1000 },
      },
    });
    setHubState({
      agents: all,
      ...buildAgentIndexes(all, []),
      loading: false,
      hubOpen: true,
      hubFilter: "all",
      planBySession: {
        root_1: {
          version: 1,
          sessionId: "root_1",
          goal: { title: "交付团队模式 v2 成果视图" },
          threads: [
            { id: "backend-plan", title: "成果协议与存储", tasks: ["coder-plan", "coder-smoke"] },
            { id: "frontend-hub", title: "抽屉主线视图", tasks: ["coder-ui"] },
          ],
          updatedAt: Date.now(),
        },
      },
    });

    const threadsHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    expect(threadsHtml).toContain("团队协作");
    expect(threadsHtml).not.toContain("团队监控");
    expect(threadsHtml).toContain('data-testid="agent-hub-attention-banner"');
    expect(threadsHtml).toContain("1 项需要你处理");
    expect(threadsHtml).toContain('data-testid="agent-hub-plan-goal"');
    expect(threadsHtml).toContain("交付团队模式 v2 成果视图");
    expect(threadsHtml).toContain("2/3 完成");
    expect(threadsHtml).toContain("按成果");
    expect(threadsHtml).toContain("按队员");
    expect(threadsHtml).toContain('data-testid="hub-plan-thread-backend-plan"');
    expect(threadsHtml).toContain('data-thread-state="done"');
    expect(threadsHtml).toContain('data-testid="hub-plan-thread-frontend-hub"');
    expect(threadsHtml).toContain('data-thread-state="blocked"');
    expect(threadsHtml).toContain("等你处理");
    // Empty "Other" group must not render
    expect(threadsHtml).not.toContain('data-testid="hub-plan-thread-other"');
    // Teammate names + humanized conflict notice + conflict actions rendered cleanly inside thread disclosure
    expect(threadsHtml).toContain("coder-ui");
    expect(threadsHtml).toContain("改动有冲突，主控已停下");
    expect(threadsHtml).toContain("让原作者修");
    expect(threadsHtml).toContain("放弃这份改动");

    // (d) AgentBatchCard renders "第 2 轮" when continuationCount === 1
    const batchRoundHtml = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            agentId: a1.id,
            name: a1.name,
            role: a1.role,
            status: a1.status,
          },
        ],
      }),
    );
    expect(batchRoundHtml).toContain('data-testid="agent-round-badge"');
    expect(batchRoundHtml).toContain("第 2 轮");
  });

  it("10. Quota/transient failure humanizes headline error, gates in-place model switch by inPlaceRecoverable, and degrades to cold redispatch when unsupported", () => {
    const raw429 =
      'HTTP 429 Too Many Requests: {"error":{"code":429,"message":"You exceeded your current quota"}}';
    const recoverableFailed = makeAgent({
      id: "ag_429_ok",
      name: "coder-auth",
      status: "failed",
      error: raw429,
      model: "google/gemini-3-pro",
      inPlaceRecoverable: true,
    });
    const nonRecoverableFailed = makeAgent({
      id: "ag_429_no",
      name: "coder-legacy",
      status: "failed",
      error: raw429,
      model: "google/gemini-3-pro",
      inPlaceRecoverable: false,
    });

    setSessState({
      activeSessionId: "root_1",
      sessions: [
        { id: "root_1", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1000 },
      ],
      sessionsById: {
        root_1: { id: "root_1", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1000 },
      },
    });

    // (a) Capable runtime (`inPlaceRecoverable: true`): humanized headline + collapsed details + primary "换个模型继续（保留进度）"
    setHubState({
      agents: [recoverableFailed],
      ...buildAgentIndexes([recoverableFailed], []),
      loading: false,
      hubOpen: true,
      hubFilter: "all",
      planBySession: {},
    });
    const okHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    expect(okHtml).toContain("模型额度已用完");
    // Raw JSON / status code must be hidden inside the default-collapsed inert disclosure, never in the visible headline
    // The first collapsed disclosure after the headline is the raw detail.
    const headlineAt = okHtml.indexOf('data-testid="hub-action-block-ag_429_ok"');
    const [headlinePart, disclosureRest] = okHtml.slice(headlineAt).split(
      '<div class="ui-disclosure" data-open="false" inert="">',
    );
    expect(headlinePart).toContain("模型额度已用完");
    expect(headlinePart).not.toContain("You exceeded your current quota");
    expect(disclosureRest).toContain("You exceeded your current quota");
    expect(okHtml).toContain("详细信息");
    expect(okHtml).toContain('data-testid="recovery-switch-model-continue"');
    expect(okHtml).toContain("换个模型继续（保留进度）");

    // (b) Unsupported runtime (`inPlaceRecoverable: false`): hides in-place switch and shows "重新派发（从头开始）"
    setHubState({
      agents: [nonRecoverableFailed],
      ...buildAgentIndexes([nonRecoverableFailed], []),
      loading: false,
      hubOpen: true,
      hubFilter: "all",
      planBySession: {},
    });
    const fallbackHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    expect(fallbackHtml).toContain("模型额度已用完");
    expect(fallbackHtml).not.toContain('data-testid="recovery-switch-model-continue"');
    expect(fallbackHtml).toContain('data-testid="recovery-redispatch-scratch"');
    expect(fallbackHtml).toContain("重新派发（从头开始）");
  });

  it("11. Teammate cards keep running backdrop flush and avoid Tailwind v4 space-y bottom gap", () => {
    const runningAgent = makeAgent({
      id: "ag_running_layout",
      name: "收款单复核",
      role: "qa",
      status: "running",
      assignment: "核验当前提交与门禁结果",
      model: "magpie/devin/swe-2-1",
    });
    const failedAgent = makeAgent({
      id: "ag_failed_layout",
      name: "构建检查",
      role: "qa",
      status: "failed",
      error: "command failed",
    });

    setSessState({
      activeSessionId: "root_1",
      sessions: [
        { id: "root_1", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1000 },
      ],
      sessionsById: {
        root_1: { id: "root_1", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1000 },
      },
    });
    // The detail panel shows the first row; the "active" filter makes it the running card.
    setHubState({
      agents: [runningAgent, failedAgent],
      ...buildAgentIndexes([runningAgent, failedAgent], []),
      loading: false,
      hubOpen: true,
      hubFilter: "active",
      planBySession: {},
    });

    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );

    const runningCardTagMatch = html.match(
      /<div data-testid="hub-agent-ag_running_layout"[^>]*>/,
    );
    expect(runningCardTagMatch).not.toBeNull();
    const runningCardTag = runningCardTagMatch![0];
    // Outer card must NOT apply Tailwind v4 `space-y-2` or `p-3`, which would push
    // `margin-block-end: 8px` onto `<SessionRunningBackdrop />` and onto Row 4 before `.ui-disclosure`.
    expect(runningCardTag).not.toContain("space-y-2");
    expect(runningCardTag).not.toContain(" p-3 ");
    expect(runningCardTag).toContain("overflow-hidden");

    const backdropMatch = html.match(/<span[^>]*data-session-running-backdrop="true"[^>]*>/);
    expect(backdropMatch).not.toBeNull();
    expect(backdropMatch![0]).toContain("inset-0");
    expect(backdropMatch![0]).toContain("m-0");

    // Content rows are wrapped inside `space-y-2 p-3`, and `.ui-disclosure` never uses
    // the ineffective Tailwind v3 `!mt-0` workaround or `-mx-3 -mb-3` footer hacks.
    expect(html).toContain('<div class="space-y-2 p-3">');
    expect(html).not.toContain("!mt-0");
    expect(html).not.toContain("-mx-3 -mb-3");
  });
});
