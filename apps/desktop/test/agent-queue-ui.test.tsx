// @vitest-environment jsdom
import type { StatusItem } from "@mira/ui-api";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { AgentHubDrawer } from "../src/components/AgentHubDrawer.tsx";
import { AgentQueueDetails } from "../src/components/agent-hub/AgentQueueDetails.tsx";
import { formatStatusItemInlineText } from "../src/components/status-line/status-line-display.ts";
import { AgentBatchCard } from "../src/components/stream/AgentBatchCard.tsx";
import {
  countAgentPhases,
  formatAgentCounts,
  formatQueueReason,
} from "../src/lib/agent-queue.ts";
import { settingsMatchById } from "../src/lib/settings-search.ts";
import { formatStatusItemTooltip } from "../src/lib/status-line-tooltip.ts";
import en from "../src/locales/en/translation.json";
import zh from "../src/locales/zh-CN/translation.json";
import {
  type AgentQueueHolder,
  type AgentQueueInfo,
  type AgentRecordView,
  useAgentHubStore,
} from "../src/store/agent-hub-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

const NOW = 1_800_000_000_000;

function holder(n: number): AgentQueueHolder {
  return {
    agentId: `h${n}`,
    name: `holder-${n}`,
    role: "coder",
    parentSessionId: `parent-${n}`,
    rootSessionId: `root-${n}`,
    sessionTitle: `session ${n}`,
    projectName: "mira",
  };
}

function queueInfo(patch: Partial<AgentQueueInfo> = {}): AgentQueueInfo {
  return {
    reason: "global_capacity",
    queuedAt: NOW - 65_000,
    inUse: 12,
    limit: 12,
    totalQueued: 3,
    holders: [holder(1)],
    ...patch,
  };
}

function agent(id: string, patch: Partial<AgentRecordView>): AgentRecordView {
  return {
    id,
    name: id,
    parentSessionId: "root",
    role: "coder",
    status: "running",
    assignment: "work",
    requestCount: 0,
    tokens: 0,
    cost: 0,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: NOW - 100_000,
    lastActivityAt: NOW,
    depth: 1,
    ...patch,
  };
}

const t = i18n.t.bind(i18n);

beforeAll(async () => {
  await i18n.changeLanguage("zh-CN");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("running / approval / queued counts", () => {
  it("counts a resolved approval that waits for room as queued and omits zero parts", () => {
    const agents = [
      agent("a", {}),
      agent("b", { status: "waiting_approval" }),
      agent("c", { status: "waiting_approval", queue: queueInfo({ resuming: true }) }),
      agent("d", { status: "queued" }),
      agent("e", { status: "idle" }),
    ];
    expect(countAgentPhases(agents)).toEqual({ running: 1, waitingApproval: 1, queued: 2 });
    expect(formatAgentCounts(t, countAgentPhases(agents))).toBe(
      "1 个运行中，1 个待审批，2 个排队中",
    );
    expect(formatAgentCounts(t, { running: 0, waitingApproval: 0, queued: 2 })).toBe("2 个排队中");
  });
  it("counts 100 teammates correctly", () => {
    const agents = Array.from({ length: 100 }, (_, i) =>
      agent(`m${i}`, { status: i < 12 ? "running" : "queued" }),
    );
    expect(formatAgentCounts(t, countAgentPhases(agents))).toBe("12 个运行中，88 个排队中");
  });


  it("describes each reason", () => {
    expect(formatQueueReason(t, queueInfo())).toBe("同时运行的队员已满");
    expect(formatQueueReason(t, queueInfo({ reason: "project_capacity" }))).toBe(
      "本项目同时运行的队员已满",
    );
    expect(
      formatQueueReason(
        t,
        queueInfo({
          reason: "waiting_review_target",
          waitingFor: [{ agentId: "x", name: "writer" }],
        }),
      ),
    ).toBe("等待被评审的队员完成：writer");
    expect(formatQueueReason(t, queueInfo({ resuming: true }))).toBe("审批已处理，有空位时优先继续");
  });
});

describe("AgentQueueDetails", () => {
  it("shows usage against the real limit and the position only when known", () => {
    const view = render(<AgentQueueDetails queue={queueInfo({ ahead: 2 })} />);
    expect(screen.getByTestId("agent-queue-usage").textContent).toBe("运行中 12/12");
    expect(screen.getByTestId("agent-queue-ahead").textContent).toBe("前面还有 2 个");
    view.rerender(<AgentQueueDetails queue={queueInfo()} />);
    expect(screen.queryByTestId("agent-queue-ahead")).toBeNull();
    expect(view.container.textContent).toContain("共 3 个在排队");
  });

  it("hides usage, holders and hint when waiting on a review target with no limit", () => {
    const view = render(
      <AgentQueueDetails
        queue={queueInfo({
          reason: "waiting_review_target",
          limit: null,
          tuning: { configKey: "team.maxConcurrent", showAt: NOW - 1 },
        })}
      />,
    );
    expect(screen.queryByTestId("agent-queue-usage")).toBeNull();
    expect(screen.queryByTestId("agent-queue-holders")).toBeNull();
    expect(screen.queryByTestId("agent-queue-hint")).toBeNull();
    expect(view.container.textContent).not.toMatch(/null|∞/);
  });

  it("lists 100 holders in a bounded scroll area", () => {
    const holders = Array.from({ length: 100 }, (_, i) => holder(i));
    const view = render(
      <AgentQueueDetails queue={queueInfo({ holders, inUse: 100, limit: null })} />,
    );
    const list = screen.getByTestId("agent-queue-holders");
    expect(within(list).getAllByRole("button")).toHaveLength(100);
    expect(list.className).toContain("max-h-48");
    expect(view.container.textContent).toContain("正在运行（100）");
    expect(screen.getByTestId("agent-queue-usage").textContent).toBe("100 个运行中");
  });

  it("reveals the hint at showAt and opens the setting", () => {
    render(
      <AgentQueueDetails
        queue={queueInfo({ tuning: { configKey: "team.maxConcurrent", showAt: NOW + 5_000 } })}
      />,
    );
    expect(screen.queryByTestId("agent-queue-hint")).toBeNull();
    act(() => void vi.advanceTimersByTime(5_000));
    expect(screen.getByTestId("agent-queue-hint").textContent).toContain("最大并发队员数");
    fireEvent.click(screen.getByRole("button", { name: "打开设置项" }));
    expect(useSettingsStore.getState().locateSettingId).toBe("team.maxConcurrent");
    expect(useSettingsStore.getState().settingsOpen).toBe(true);
    expect(settingsMatchById("team.maxConcurrent", (key) => key)).toMatchObject({
      tab: "team",
      teamSubTab: "policies",
      layeredAdvanced: true,
    });
  });

  it("jumps to a holder's own session, or the dispatching one when unknown", () => {
    const selectSession = vi.fn(async () => {});
    useSessionStore.setState({ selectSession } as never);
    useAgentHubStore.setState({
      agentById: { h1: agent("h1", { childSessionId: "child-1" }) },
    });
    render(<AgentQueueDetails queue={queueInfo({ holders: [holder(1), holder(2)] })} />);
    fireEvent.click(screen.getByText("holder-1"));
    fireEvent.click(screen.getByText("holder-2"));
    expect(selectSession.mock.calls).toEqual([["child-1"], ["parent-2"]]);
  });
});

describe("surfaces", () => {
  const entries = [{ agentId: "q1", name: "q1", role: "coder" }];

  it("renders a queued teammate without queue details (older Core)", () => {
    useAgentHubStore.setState({ agentById: { q1: agent("q1", { status: "queued" }) } });
    const view = render(<AgentBatchCard disclosureId="old" entries={entries} />);
    expect(view.container.textContent).toContain("1 个排队中");
    expect(screen.queryByTestId("agent-queue-trigger")).toBeNull();
  });

  it("offers approve/reject only before the approval is resolved", () => {
    const show = (record: AgentRecordView) => {
      useAgentHubStore.setState({
        hubOpen: true,
        requestedScope: "all",
        agents: [record],
        agentById: { [record.id]: record },
        refreshAll: async () => {},
      } as never);
      return render(<AgentHubDrawer />);
    };
    const pending = show(agent("w1", { status: "waiting_approval" }));
    expect(document.body.textContent).toContain("前往处理");
    pending.unmount();
    show(agent("w1", { status: "waiting_approval", queue: queueInfo({ resuming: true }) }));
    expect(document.body.textContent).toContain("审批已处理");
    expect(document.body.textContent).not.toContain("前往处理");
    expect(document.body.textContent).not.toContain("允许本次");
  });
});

describe("phone task card", () => {
  it("drops the metric columns so the queue reason and actions have room", () => {
    const width = window.innerWidth;
    window.innerWidth = 390;
    try {
      useAgentHubStore.setState({
        agentById: {
          q1: agent("q1", { status: "queued", queue: queueInfo(), linesAdded: 12, linesRemoved: 3 }),
        },
      });
      const view = render(
        <AgentBatchCard disclosureId="phone" entries={[{ agentId: "q1", name: "q1", role: "coder" }]} />,
      );
      fireEvent.click(view.container.querySelector("button[aria-expanded]")!);
      expect(view.container.textContent).toContain("同时运行的队员已满");
      expect(view.container.textContent).not.toContain("+12");
      expect(screen.getByTestId("agent-queue-trigger")).toBeTruthy();
    } finally {
      window.innerWidth = width;
    }
  });
});

describe("status bar teammates item", () => {
  const item: StatusItem = {
    id: "team.agents",
    group: "left",
    priority: 65,
    text: "队员 1 运行 · 2 待处理",
    tooltip: "当前会话队员：1 运行中，2 待处理，共 3 名",
  };
  const withCounts = (running: number, waitingApproval: number, queued: number) =>
    ({
      ...item,
      agentCounts: { running, waitingApproval, queued, total: running + waitingApproval + queued },
    }) as StatusItem;

  it("uses structured counts, including queued-only and approval-only", () => {
    expect(formatStatusItemInlineText(withCounts(0, 0, 120), t)).toBe("120 个排队中");
    expect(formatStatusItemInlineText(withCounts(0, 1, 0), t)).toBe("1 个待审批");
    expect(formatStatusItemTooltip(withCounts(1, 0, 2), t)).toBe(
      "当前会话队员：1 个运行中，2 个排队中，共 3 名",
    );
  });

  it("keeps the text parsing when counts are missing", () => {
    expect(formatStatusItemInlineText(item, t)).toBe(
      i18n.t("statusLine.inline.agentsRunAndWait", { running: 1, waiting: 2 }),
    );
  });
});

describe("translations", () => {
  const keys = (value: object, prefix = ""): string[] =>
    Object.entries(value).flatMap(([k, v]) =>
      v && typeof v === "object" ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
    );

  it("has the same queue keys in both languages", () => {
    expect(keys(zh.agentQueue)).toEqual(keys(en.agentQueue));
  });

  it("labels the queued bucket of the hub overview in both languages", () => {
    expect(zh.agentHub.overview.queued).toBe("排队中");
    expect(en.agentHub.overview.queued).toBe("Queued");
  });
});
