import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentHubDrawer } from "../src/components/AgentHubDrawer.tsx";
import { AgentBatchCard, buildAgentBatchEntries } from "../src/components/stream/AgentBatchCard.tsx";
import { resolveDispatchRejection } from "../src/components/stream/dispatch-rejection.ts";
import { InboxReportCard } from "../src/components/stream/InboxReportCard.tsx";
import { ToolDetailView } from "../src/components/stream/ToolDetailView.tsx";
import { ToolGroup } from "../src/components/stream/ToolGroup.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import type { AgentModelSwitchView, AgentTerminationView } from "../src/lib/agent-reasons.ts";
import { formatAgentReason } from "../src/lib/inbox-report-format.ts";
import {
  buildAgentIndexes,
  useAgentHubStore,
  type AgentRecordView,
} from "../src/store/agent-hub-store.ts";
import { reconstructFromHistoryEvents } from "../src/store/session/stream-reducers.ts";
import type { ToolCallItem } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

const t = i18n.t.bind(i18n);
const REASON = "实际模型不符合正式评审要求";

const modelSwitch: AgentModelSwitchView = {
  from: "magpie/group/team-reviewer",
  fromResolved: "sub2api/claude-opus-5-5",
  to: "magpie/group/deepseek-v4.1-flash",
  toVendor: "deepseek",
  reason: "cross_vendor",
  conflicts: [
    { vendor: "anthropic", authors: ["编码-界面", "lead"] },
    { vendor: "google", authors: ["编码-接口"] },
  ],
  at: 1,
};

function makeAgent(overrides: Partial<AgentRecordView> = {}): AgentRecordView {
  return {
    id: "agent_1",
    name: "评审-原因展示",
    parentSessionId: "root_1",
    childSessionId: "child_1",
    role: "reviewer",
    status: "running",
    assignment: "评审改动",
    requestCount: 4,
    tokens: 0,
    cost: 0,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: 1_000,
    endedAt: 2_000,
    lastActivityAt: 2_000,
    depth: 1,
    ...overrides,
  };
}

const killedBy = (termination?: AgentTerminationView) =>
  makeAgent({ status: "killed", reasonCode: "killed", ...(termination ? { termination } : {}) });

function setHub(agents: readonly AgentRecordView[]): void {
  const patch = {
    agents,
    ...buildAgentIndexes(agents, []),
    hubOpen: agents.length > 0,
    hubFilter: "all" as const,
    loading: false,
  };
  Object.assign(useAgentHubStore.getInitialState(), patch);
  useAgentHubStore.setState(patch);
}

const render = (element: ReactElement) =>
  renderToStaticMarkup(createElement(TooltipProvider, null, element));

const renderBatch = (agent: AgentRecordView) =>
  render(
    createElement(AgentBatchCard, {
      disclosureId: "b",
      entries: [{ agentId: agent.id, name: agent.name, role: agent.role }],
    }),
  );

describe("teammate reasons", () => {
  beforeEach(async () => {
    Object.assign(useSettingsStore.getInitialState(), { compactStream: false });
    await i18n.changeLanguage("zh-CN");
  });

  afterEach(async () => {
    Object.assign(useSettingsStore.getInitialState(), { compactStream: false });
    setHub([]);
    await i18n.changeLanguage("zh-CN");
  });

  it("names who terminated a teammate, with and without a reason", () => {
    const cases = [
      ["user", "用户"],
      ["lead", "主控"],
      ["system", "系统"],
      ["watch", "系统"],
    ] as const;
    for (const [by, actor] of cases) {
      const base = { status: "killed", reasonCode: "killed" };
      expect(formatAgentReason(t, { ...base, termination: { by, reason: REASON } })).toBe(
        `已被${actor}终止：${REASON}`,
      );
      expect(formatAgentReason(t, { ...base, termination: { by, reason: "  " } })).toBe(
        `已被${actor}终止，未填写原因`,
      );
      expect(formatAgentReason(t, { status: "aborted", termination: { by, reason: REASON } })).toBe(
        `已被${actor}叫停：${REASON}`,
      );
    }
  });

  it("keeps the previous wording without a termination and ignores stale ones", () => {
    expect(formatAgentReason(t, { status: "killed", reasonCode: "killed" })).toBe(
      "队员已被终止，可改派新队员",
    );
    const termination = { by: "lead", reason: REASON } as const;
    expect(formatAgentReason(t, { status: "running", termination })).toBeUndefined();
    expect(
      formatAgentReason(t, { status: "aborted", reasonCode: "aborted_restart", termination }),
    ).toBe("服务重启导致回合中断，可续做或改派");
  });

  it("shows the same reason in the drawer, batch card and inbox report", () => {
    const agent = killedBy({ by: "lead", reason: REASON });
    const expected = `已被主控终止：${REASON}`;
    setHub([agent]);
    expect(render(createElement(AgentHubDrawer))).toContain(expected);
    expect(renderBatch(agent)).toContain(expected);

    setHub([]);
    const item = {
      id: "i1",
      kind: "agent.result",
      sourceId: agent.id,
      agentId: agent.id,
      title: agent.name,
      status: "killed",
      reasonCode: "killed",
      termination: agent.termination,
      modelSwitch,
    };
    const single = render(
      createElement(InboxReportCard, {
        disclosureId: "r",
        text: "",
        inboxMeta: { mergedCount: 1, items: [item] },
      }),
    );
    expect(single).toContain(expected);
    expect(single).toContain("模型已更换");
    const merged = render(
      createElement(InboxReportCard, {
        disclosureId: "m",
        text: "",
        inboxMeta: {
          mergedCount: 2,
          items: [item, { ...item, id: "i2", sourceId: "agent_2", agentId: "agent_2" }],
        },
      }),
    );
    expect(merged).toContain(expected);
  });

  it("still shows a teammate terminated after formal delivery as retired", () => {
    const agent = { ...killedBy({ by: "lead", reason: REASON }), yieldData: { summary: "完成" } };
    setHub([agent]);
    for (const html of [render(createElement(AgentHubDrawer)), renderBatch(agent)]) {
      expect(html).toContain("已收工");
      expect(html).not.toContain("已被主控终止");
    }
  });

  it("explains a model switch with display names, vendors and authors", async () => {
    const agent = makeAgent({ status: "idle", yieldData: { summary: "ok" }, modelSwitch });
    setHub([agent]);
    for (const html of [render(createElement(AgentHubDrawer)), renderBatch(agent)]) {
      expect(html).toContain('data-testid="agent-model-switch"');
      expect(html).toContain("模型已更换");
      expect(html).toContain("claude-opus-5-5");
      expect(html).toContain("deepseek-v4.1-flash");
      expect(html).toContain("Anthropic：编码-界面、主控");
      expect(html).toContain("Google：编码-接口");
      expect(html).not.toContain("cross_vendor");
    }
    await i18n.changeLanguage("en");
    expect(renderBatch(agent)).toContain("Model changed");

    setHub([makeAgent()]);
    expect(render(createElement(AgentHubDrawer))).not.toContain("agent-model-switch");
  });

  it("reads modelSwitch from the dispatch result before the live record arrives", () => {
    const [entry] = buildAgentBatchEntries({
      id: "c",
      status: "done",
      output: { agents: [{ id: "agent_9", name: "评审", status: "running", modelSwitch }] },
    });
    expect(entry?.modelSwitch).toEqual(modelSwitch);
  });
});

describe("rejected dispatch reason", () => {
  const SUMMARY = "未派发：可用的评审模型都与代码作者同厂商。";
  const FULL = `${SUMMARY}\n处理办法：为评审角色添加其他厂商的模型后重试。\nAnthropic：编码-界面、主控`;
  const pi = (text: string) => ({ content: [{ type: "text", text }] });
  const make = (output: unknown, error?: string): ToolCallItem => ({
    id: "call_1",
    name: "task",
    input: { tasks: [{ name: "评审-甲", agent: "reviewer", task: "评审" }] },
    status: "error",
    output,
    ...(error ? { error } : {}),
  });

  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("gives the same readable result for string and content outputs", () => {
    const tools = [make(FULL, FULL), make(pi(FULL), "tool failed"), make(pi(FULL)), make("", FULL)];
    for (const tool of tools) {
      expect(resolveDispatchRejection(tool, t)).toMatchObject({
        summary: SUMMARY,
        full: FULL,
        technical: false,
      });
    }
  });

  it("shows the conclusion while collapsed, with copy and no teammate card", () => {
    Object.assign(useSettingsStore.getInitialState(), { compactStream: true });
    for (const tool of [make(FULL, FULL), make(pi(FULL), "tool failed")]) {
      const html = render(createElement(ToolGroup, { tools: [tool] }));
      expect(html).toContain(SUMMARY);
      expect(html).toContain('aria-label="复制"');
      expect(html).not.toContain("agent-batch-card");
      expect(html).not.toContain("subagent-card");
    }
    Object.assign(useSettingsStore.getInitialState(), { compactStream: false });
  });

  it("states the reason once in the step detail", () => {
    const html = render(createElement(ToolDetailView, { tool: make(pi(FULL), FULL) }));
    expect(html.split(SUMMARY)).toHaveLength(2);
    expect(html).toContain("处理办法：");
  });

  it("replays history into the same reason as the live call", () => {
    for (const output of [FULL, pi(FULL)]) {
      const events = [
        { type: "turn.start" },
        { type: "tool.start", id: "call_1", name: "task", input: make("").input },
        { type: "tool.end", id: "call_1", output, error: FULL },
      ];
      const { messages } = reconstructFromHistoryEvents(
        "s",
        events.map((event, seq) => ({
          seq,
          type: "session.event",
          timestamp: seq,
          payload: { sessionId: "s", event },
        })) as never,
      );
      const [tool] = messages.flatMap((m) => ("toolCalls" in m ? (m.toolCalls ?? []) : []));
      expect(resolveDispatchRejection(tool!, t)).toEqual(
        resolveDispatchRejection(make(output, FULL), t),
      );
    }
  });

  it("humanizes raw crashes and keeps the original text collapsed", () => {
    const raw = "TypeError: fetch failed\n    at run (/srv/core.ts:1:2)";
    const rejection = resolveDispatchRejection(make(raw, raw), t);
    expect(rejection).toMatchObject({ technical: true, full: raw });
    expect(rejection?.summary).not.toContain("TypeError");
  });

  it("ignores successful, interrupted and unrelated calls", () => {
    const done = make({ agents: [{ id: "agent_1", name: "甲", status: "running" }] });
    expect(resolveDispatchRejection({ ...done, status: "done" }, t)).toBeUndefined();
    expect(resolveDispatchRejection({ ...make(FULL), status: "interrupted" }, t)).toBeUndefined();
    expect(resolveDispatchRejection({ ...make(FULL), name: "bash" }, t)).toBeUndefined();
  });

  it("parses real backend batchFailure + model-vendor rejection text without teammate cards", () => {
    const headline =
      "派发被拒：第 1 个任务「评审-冲突」无法派发——没有可用的异厂商核验模型（候选模型同属厂商 anthropic，已与作者冲突）。";
    const backendText = [
      headline,
      "整批未派发（0 个队员已创建），修正后请整批重发。",
      "处理办法：为评审添加其他厂商的模型（配置项 team.verifier.models）后整批重派；确实没有其他厂商的模型时，由主控向用户说明并申请下调严谨度，经用户批准后再继续。不得改用同厂商模型或只读角色顶替。",
      "冲突作者（按厂商汇总）：google：编码-1；anthropic：主控",
      "明细：各作者的提交与模型见 team://rigor。",
    ].join("\n");

    const tool = make(pi(backendText), backendText);
    const rejection = resolveDispatchRejection(tool, t);
    expect(rejection).toBeDefined();
    expect(rejection?.summary).toBe(headline);
    expect(rejection?.detail).toContain("处理办法：");
    expect(rejection?.detail).toContain("google：编码-1；anthropic：主控");
    expect(rejection?.detail).toContain("team://rigor");
    expect(rejection?.technical).toBe(false);

    const html = render(createElement(ToolGroup, { tools: [tool] }));
    expect(html).toContain(headline);
    expect(html).not.toContain("agent-batch-card");
    expect(html).not.toContain("subagent-card");
  });
});
