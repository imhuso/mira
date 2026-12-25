// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { AgentHubDrawer } from "../src/components/AgentHubDrawer.tsx";
import {
  formatAttentionReason,
  resolveTeamUserStatus,
} from "../src/components/agent-hub/agent-hub-format.ts";
import { AgentBatchCard } from "../src/components/stream/AgentBatchCard.tsx";
import { TeamTopbarStatusButton } from "../src/components/TeamTopbarControl.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import {
  buildAgentIndexes,
  useAgentHubStore,
  type AgentRecordView,
  type TeamAlertView,
} from "../src/store/agent-hub-store.ts";
import {
  resetSessionStore,
  useSessionStore,
  type SessionSummary,
} from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

const LEAD = "lead-1";
const WIDE = window.innerWidth;

function makeAgent(id: string, overrides: Partial<AgentRecordView> = {}): AgentRecordView {
  return {
    id,
    name: id,
    parentSessionId: LEAD,
    childSessionId: `child-${id}`,
    role: "coder",
    status: "idle",
    assignment: `Full brief of ${id}`,
    yieldData: { summary: "done" },
    reportedEarly: false,
    requestCount: 1,
    tokens: 0,
    cost: 0,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: 1_000,
    endedAt: 4_000,
    lastActivityAt: 4_000,
    depth: 1,
    ...overrides,
  };
}

function withPatch(
  id: string,
  status: "patch_ready" | "conflict",
  extra: Partial<AgentRecordView> = {},
): AgentRecordView {
  return makeAgent(id, {
    isolation: {
      mode: "worktree",
      repoRoot: "/repo",
      worktreePath: `/wt/${id}`,
      branch: `b-${id}`,
      applyPolicy: "patch",
      status,
    },
    ...extra,
  });
}

const failed = (id: string, extra: Partial<AgentRecordView> = {}) =>
  makeAgent(id, {
    status: "failed",
    yieldData: undefined,
    continuable: false,
    error: "boom",
    ...extra,
  });

const waiting = (id: string) =>
  makeAgent(id, { status: "waiting_approval", yieldData: undefined, endedAt: undefined });

function setLead(phase: "working" | "stopped"): void {
  const lead: SessionSummary = {
    id: LEAD,
    runtimeId: "pi",
    cwd: "/repo",
    createdAt: 500,
    ...(phase === "working"
      ? {
          status: "running" as const,
          activity: { state: "thinking" as const, since: 1_000, lastEventAt: 5_000 },
        }
      : { status: "idle" as const }),
  };
  useSessionStore.setState({
    sessions: [lead],
    sessionsById: { [LEAD]: lead },
    activeSessionId: LEAD,
  });
}

const wrap = (node: React.ReactNode) => render(<TooltipProvider>{node}</TooltipProvider>);

describe("needs-you surfaces", () => {
  let actions: Record<"redispatchAgent" | "tellLeadAgent" | "applyIsolation", Mock>;

  const openHub = (
    agents: readonly AgentRecordView[],
    patch: Partial<ReturnType<typeof useAgentHubStore.getState>> = {},
  ) => {
    const alerts = patch.alerts ?? [];
    useAgentHubStore.setState({
      agents,
      alerts,
      ...buildAgentIndexes(agents, alerts),
      hubOpen: true,
      hubFilter: "all",
      hubScope: "session",
      ...patch,
    });
    return wrap(<AgentHubDrawer />);
  };

  const row = (id: string) => screen.getByTestId(`hub-agent-row-${id}`);
  const block = (id: string) => screen.getByTestId(`hub-action-block-${id}`);
  const attentionFilter = () => screen.getByRole("button", { name: /^需要处理/ });

  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    useSettingsStore.setState({ compactStream: false });
    actions = {
      redispatchAgent: vi.fn(async () => {}),
      tellLeadAgent: vi.fn(async () => {}),
      applyIsolation: vi.fn(async () => ({ ok: true })),
    };
    useAgentHubStore.setState({
      ...actions,
      refreshAll: vi.fn(async () => {}),
      planBySession: {},
      loading: false,
    });
  });

  afterEach(() => {
    cleanup();
    window.innerWidth = WIDE;
    resetSessionStore();
    useAgentHubStore.setState({
      agents: [],
      alerts: [],
      ...buildAgentIndexes([], []),
      planBySession: {},
      hubOpen: false,
      hubFilter: "all",
    });
  });

  it("shows no banner, a zero filter and four lead-owned rows for the six reported items", () => {
    setLead("working");
    const hardCap: TeamAlertView = {
      id: "al-1",
      agentId: "cap",
      agentName: "cap",
      parentSessionId: LEAD,
      role: "coder",
      rule: "hardCap",
      severity: "warning",
      enforced: true,
      message: "hard cap",
      suggestion: "handoff",
      timestamp: 4_500,
    };
    openHub(
      [
        ...["p1", "p2", "p3", "p4"].map((id) => withPatch(id, "patch_ready")),
        makeAgent("cap", { status: "running", yieldData: undefined, endedAt: undefined }),
        failed("rev", { role: "reviewer", failureReason: "permission", takenOverBy: "coder-2" }),
      ],
      { alerts: [hardCap] },
    );

    expect(screen.queryByTestId("agent-hub-attention-banner")).toBeNull();
    expect(attentionFilter().textContent).toBe("需要处理");
    expect(screen.getByTestId("agent-hub-stat-attention").dataset.statValue).toBe("0");
    expect(document.querySelector("[data-hub-attention-item]")).toBeNull();
    for (const id of ["p1", "p2", "p3", "p4"]) {
      expect(row(id).textContent).toContain("等主控处理");
      expect(row(id).textContent).toContain("改动已完成，等主控合并");
      expect(row(id).textContent).not.toContain("已完成0");
      expect(row(id).innerHTML).not.toMatch(/--warning|--danger/);
    }
    expect(row("cap").textContent).toContain("运行中");
    expect(row("cap").textContent).toContain("主控会接手");
    expect(row("rev").textContent).toContain("失败");
    expect(row("rev").textContent).not.toContain("等你处理");
  });

  it("counts a pending approval once and shows its reason and buttons", async () => {
    setLead("working");
    const respondApproval = vi.fn(async () => {});
    useSessionStore.setState({
      respondApproval,
      approvalsBySession: {
        "child-ap": [
          {
            id: "req-1",
            sessionId: "child-ap",
            action: "bash",
            detail: { command: "bun run build" },
            status: "pending",
            createdAt: 1,
          },
        ],
      },
    } as never);
    openHub([waiting("ap"), withPatch("p1", "patch_ready")]);

    expect(screen.getByTestId("agent-hub-attention-banner").textContent).toContain(
      "1 项需要你处理",
    );
    expect(attentionFilter().textContent).toBe("需要处理1");
    expect(row("ap").textContent).toContain("等你处理");
    expect(row("ap").textContent).toContain("等你批准运行命令");

    fireEvent.click(row("ap"));
    const el = block("ap");
    expect(el.textContent).toContain("为什么需要你");
    expect(el.textContent).toContain("等你批准运行命令");
    expect(el.textContent).toContain("bun run build");
    expect(within(el).getByRole("button", { name: "拒绝" })).toBeTruthy();
    fireEvent.click(within(el).getByRole("button", { name: "允许本次" }));
    await waitFor(() =>
      expect(respondApproval).toHaveBeenCalledWith("child-ap", "req-1", {
        kind: "allow",
        scope: "once",
      }),
    );
  });

  it("says why an unmerged change needs the user once the lead stopped, with merge as primary", async () => {
    setLead("stopped");
    openHub([withPatch("p1", "patch_ready")]);

    expect(screen.getByTestId("agent-hub-attention-banner").textContent).toContain("1 项");
    expect(row("p1").textContent).toContain("改动还没合并，主控已结束");
    expect(row("p1").textContent).not.toContain("已完成");
    const merge = screen.getByTestId("hub-apply-patch-p1");
    expect(merge.className).toContain("bg-[var(--brand)]");
    fireEvent.click(merge);
    await waitFor(() => expect(actions.applyIsolation).toHaveBeenCalledWith("p1"));
  });

  it("keeps manual actions reachable but neutral while the lead is handling it", () => {
    setLead("working");
    openHub([withPatch("c1", "conflict")]);

    const el = block("c1");
    expect(el.dataset.attentionOwner).toBe("lead");
    expect(el.textContent).toContain("等主控处理");
    expect(el.textContent).not.toContain("为什么需要你");
    expect(el.className).not.toMatch(/--warning|--danger/);
    expect(within(el).getByTestId("hub-conflict-ask-author-c1")).toBeTruthy();
    expect(el.innerHTML).not.toContain("bg-[var(--brand)]");
  });

  it("offers the lead first and other roles second when the role cannot do the task", async () => {
    setLead("stopped");
    const agent = failed("rev", { role: "reviewer", failureReason: "permission" });
    openHub([agent]);

    const el = block("rev");
    expect(el.textContent).toContain("这个角色完成不了该任务，主控已停下");
    expect(el.textContent).toContain("缺少所需的操作权限");
    expect(screen.queryByTestId("recovery-redispatch-scratch")).toBeNull();
    const tellLead = within(el).getByTestId("recovery-tell-lead");
    expect(tellLead.textContent).toBe("交给主控处理");
    expect(tellLead.className).toContain("bg-[var(--brand)]");
    fireEvent.click(tellLead);
    await waitFor(() => expect(actions.tellLeadAgent).toHaveBeenCalledWith("rev"));

    await waitFor(() =>
      expect(
        (within(el).getByRole("button", { name: "换角色重新派发" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.keyDown(within(el).getByRole("button", { name: "换角色重新派发" }), { key: "Enter" });
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).not.toContain("重新派发（从头开始）");
    expect(menu.textContent).not.toContain("当前");
    fireEvent.click(within(menu).getAllByRole("menuitem")[0]!);
    await waitFor(() => expect(actions.redispatchAgent).toHaveBeenCalledTimes(1));
    const [, overrides] = actions.redispatchAgent.mock.calls[0]!;
    expect(overrides.role).toBeTruthy();
    expect(overrides.role).not.toBe("reviewer");
  });

  it("drops the as-is redispatch from the more menu for a role limit only", async () => {
    setLead("stopped");
    const openMenu = async (id: string) => {
      fireEvent.keyDown(
        screen
          .getByTestId(`hub-agent-${id}`)
          .querySelector(`[aria-label="${i18n.t("sidebar.moreActions")}"]`)!,
        { key: "Enter" },
      );
      return screen.findByRole("menu");
    };
    const view = openHub([failed("rev", { role: "reviewer", failureReason: "capability" })]);
    const limited = await openMenu("rev");
    expect(within(limited).queryByRole("menuitem", { name: "重派" })).toBeNull();
    expect(within(limited).getByRole("menuitem", { name: "交给主控处理" })).toBeTruthy();
    expect(within(limited).getByRole("menuitem", { name: "换角色重新派发" })).toBeTruthy();
    view.unmount();

    openHub([failed("other", { failureReason: "task_failed" })]);
    expect(screen.getByTestId("recovery-redispatch-scratch")).toBeTruthy();
    expect(
      within(await openMenu("other")).getByRole("menuitem", { name: "重派" }),
    ).toBeTruthy();
  });

  it("collapses the task brief below the actions and resets it per teammate", () => {
    setLead("stopped");
    openHub([withPatch("p1", "patch_ready"), makeAgent("d1")]);
    fireEvent.click(row("p1"));

    const toggle = () => screen.getByTestId("hub-assignment-toggle-p1");
    expect(toggle().textContent).toBe("任务说明");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById("hub-assignment-p1")!.hasAttribute("inert")).toBe(true);
    expect(
      block("p1").compareDocumentPosition(toggle()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(row("d1"));
    fireEvent.click(row("p1"));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  const plan = {
    version: 1,
    sessionId: LEAD,
    goal: { title: "Goal" },
    threads: [{ id: "t1", title: "Thread", tasks: ["p1", "d1", "d2"] }],
    updatedAt: 1,
  };

  it("locates a single item by opening its detail, from the outcome view too", () => {
    setLead("stopped");
    openHub([withPatch("p1", "patch_ready"), makeAgent("d1"), makeAgent("d2")], {
      planBySession: { [LEAD]: plan },
    } as never);
    expect(screen.getByTestId("agent-hub-outcome-threads")).toBeTruthy();
    expect(screen.queryByTestId("agent-hub-detail")).toBeNull();

    fireEvent.click(screen.getByTestId("agent-hub-attention-banner"));
    expect(block("p1").textContent).toContain("改动还没合并，主控已结束");
  });

  it("locates a single item on a phone, where the buttons wrap and stay visible", () => {
    window.innerWidth = 390;
    setLead("stopped");
    openHub([withPatch("p1", "patch_ready"), makeAgent("d1")]);
    expect(screen.queryByTestId("agent-hub-detail")).toBeNull();

    fireEvent.click(screen.getByTestId("agent-hub-attention-banner"));
    const buttons = screen.getByTestId("hub-action-buttons-p1");
    expect(buttons.className).toContain("flex-wrap");
    expect(buttons.innerHTML).not.toContain("group-hover");
    for (const b of within(buttons).getAllByRole("button")) {
      if (b.textContent) expect(b.className).toContain("touch-target");
    }
  });

  it("keeps filtering when several items need the user", () => {
    setLead("stopped");
    openHub([withPatch("p1", "patch_ready"), withPatch("c1", "conflict"), makeAgent("d1")]);
    fireEvent.click(screen.getByTestId("agent-hub-attention-banner"));
    expect(useAgentHubStore.getState().hubFilter).toBe("attention");
    expect(document.querySelectorAll("[data-hub-row-id]")).toHaveLength(2);
    expect(row("c1").textContent).toContain("改动有冲突，主控已停下");
  });

  it("updates the topbar and the stream card when the lead stops", async () => {
    setLead("working");
    const agents = [
      withPatch("p1", "patch_ready"),
      makeAgent("run", {
        status: "running",
        stalled: true,
        yieldData: undefined,
        endedAt: undefined,
      }),
    ];
    useAgentHubStore.setState({ agents, alerts: [], ...buildAgentIndexes(agents, []) });
    wrap(
      <>
        <TeamTopbarStatusButton />
        <AgentBatchCard
          disclosureId="b1"
          entries={agents.map((a) => ({ agentId: a.id, name: a.name, role: a.role }))}
        />
      </>,
    );
    const card = screen.getByTestId("agent-batch-card");
    expect(screen.getByTestId("topbar-team-status").dataset.attention).toBeUndefined();
    expect(card.textContent).not.toContain("需要你处理");

    setLead("stopped");
    await waitFor(() =>
      expect(screen.getByTestId("topbar-team-status").dataset.attention).toBe("true"),
    );
    expect(card.textContent).toContain("2 项需要你处理");
  });

  it("maps the shared result to one status and localizes every reason", async () => {
    const done = makeAgent("d1");
    expect(resolveTeamUserStatus(done)).toBe("completed");
    expect(resolveTeamUserStatus(done, { owner: "lead", reason: "unmerged" })).toBe("with_lead");
    expect(resolveTeamUserStatus(done, { owner: "user", reason: "unmerged" })).toBe("attention");

    for (const lng of ["zh-CN", "en"]) {
      await i18n.changeLanguage(lng);
      for (const owner of ["user", "lead"] as const) {
        for (const reason of [
          "failed",
          "failed_capability",
          "conflict",
          "unmerged",
          "stalled",
          "hard_cap",
        ] as const) {
          expect(formatAttentionReason(i18n.t, { owner, reason })).not.toContain("attentionReason");
        }
      }
      expect(formatAttentionReason(i18n.t, { owner: "user", reason: "approval" })).not.toContain(
        "attentionReason",
      );
    }
  });
});
