// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { AgentHubDrawer } from "../src/components/AgentHubDrawer.tsx";
import { formatStructuredFailureReason } from "../src/components/agent-hub/agent-hub-format.ts";
import { TakenOverRedispatchDialog } from "../src/components/agent-hub/TakenOverRedispatchDialog.tsx";
import { AgentRecoveryActions } from "../src/components/stream/AgentRecoveryActions.tsx";
import {
  timelineKindBadgeClass,
  timelineKindToDot,
} from "../src/components/stream/TeamPlanStreamCard.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import {
  buildAgentIndexes,
  useAgentHubStore,
  type AgentRecordView,
} from "../src/store/agent-hub-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";

const FAILURE_REASONS = [
  "capability",
  "permission",
  "quota_model",
  "timeout",
  "task_failed",
] as const;

function makeAgent(overrides: Partial<AgentRecordView> = {}): AgentRecordView {
  return {
    id: "agent_1",
    name: "编码-预算",
    parentSessionId: "root_1",
    childSessionId: "child_1",
    role: "coder",
    status: "failed",
    assignment: "实现预算统计逻辑",
    requestCount: 4,
    tokens: 0,
    cost: 0,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_060_000,
    lastActivityAt: 1_700_000_060_000,
    depth: 1,
    continuable: false,
    ...overrides,
  };
}

describe("agent dispatch sync UI", () => {
  let redispatchAgent: Mock;
  let tellLeadAgent: Mock;

  // Static rendering reads the initial state, so patch both snapshots.
  const setHub = (patch: Record<string, unknown>) => {
    Object.assign(useAgentHubStore.getInitialState(), patch);
    useAgentHubStore.setState(patch);
  };
  const setAgents = (agents: readonly AgentRecordView[], patch: Record<string, unknown> = {}) =>
    setHub({ agents, ...buildAgentIndexes(agents, []), ...patch });

  const renderActions = (agent: AgentRecordView) =>
    render(
      <TooltipProvider>
        <AgentRecoveryActions
          agentId={agent.id}
          agentName={agent.name}
          role={agent.role}
          status={agent.status}
          continuable={agent.continuable}
        />
      </TooltipProvider>,
    );

  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    redispatchAgent = vi.fn(async () => {});
    tellLeadAgent = vi.fn(async () => {});
    setAgents([], {
      hubOpen: false,
      redispatchAgent,
      tellLeadAgent,
      refreshAll: vi.fn(async () => {}),
    });
    Object.assign(useSessionStore.getInitialState(), { activeSessionId: "root_1" });
    useSessionStore.setState({ activeSessionId: "root_1" });
  });

  afterEach(() => {
    cleanup();
    setAgents([], { hubOpen: false });
    Object.assign(useSessionStore.getInitialState(), { activeSessionId: null });
    useSessionStore.setState({ activeSessionId: null });
  });

  it("shows the localized failure reason in the hub detail and recovery actions", async () => {
    const agent = makeAgent({ failureReason: "capability" });
    setAgents([agent], { hubOpen: true, hubFilter: "all" });

    const drawer = () =>
      renderToStaticMarkup(
        <TooltipProvider>
          <AgentHubDrawer />
        </TooltipProvider>,
      );
    const drawerZh = drawer();
    expect(drawerZh).toContain('data-testid="hub-failure-reason-agent_1"');
    expect(drawerZh).toContain("该角色做不了这类任务");

    const actionsZh = renderToStaticMarkup(
      <TooltipProvider>
        <AgentRecoveryActions agentId={agent.id} agentName={agent.name} status="failed" />
      </TooltipProvider>,
    );
    expect(actionsZh).toContain("该角色做不了这类任务");

    await i18n.changeLanguage("en");
    expect(drawer()).toContain("This role can&#x27;t do this kind of task");
  });

  it("localizes every failure reason and never leaks raw or unknown values", async () => {
    for (const lng of ["zh-CN", "en"]) {
      await i18n.changeLanguage(lng);
      for (const failureReason of FAILURE_REASONS) {
        const text = formatStructuredFailureReason(i18n.t, { status: "failed", failureReason });
        expect(text).toBeTruthy();
        expect(text).not.toContain("failureReason");
        expect(text).not.toMatch(/quota_model|task_failed|capability/);
      }
    }
    expect(
      formatStructuredFailureReason(i18n.t, { status: "failed", failureReason: "brand_new" }),
    ).toBeUndefined();
    expect(
      formatStructuredFailureReason(i18n.t, { status: "running", failureReason: "timeout" }),
    ).toBeUndefined();
  });

  it("redispatches immediately when nobody has taken the work over", async () => {
    const agent = makeAgent();
    setAgents([agent]);
    renderActions(agent);

    fireEvent.click(screen.getByTestId("recovery-redispatch-scratch"));

    await waitFor(() => expect(redispatchAgent).toHaveBeenCalledWith("agent_1", undefined));
    expect(screen.queryByTestId("agent-takeover-dialog")).toBeNull();
  });

  it("asks first when the work was taken over and tells the lead by default", async () => {
    const agent = makeAgent({ takenOverBy: "lead" });
    setAgents([agent]);
    renderActions(agent);

    fireEvent.click(screen.getByTestId("recovery-redispatch-scratch"));

    const dialog = await screen.findByTestId("agent-takeover-dialog");
    expect(dialog.textContent).toContain("这项工作已被接手");
    expect(dialog.textContent).toContain("主控已自行处理");
    expect(redispatchAgent).not.toHaveBeenCalled();
    const tellLead = screen.getByTestId("takeover-tell-lead");
    expect(tellLead.textContent).toBe("告诉主控");
    expect(screen.getByTestId("takeover-redispatch-anyway").textContent).toBe("仍然重新派发");
    await waitFor(() => expect(document.activeElement).toBe(tellLead));

    fireEvent.click(tellLead);

    await waitFor(() => expect(tellLeadAgent).toHaveBeenCalledWith("agent_1"));
    await waitFor(() => expect(screen.queryByTestId("agent-takeover-dialog")).toBeNull());
    expect(redispatchAgent).not.toHaveBeenCalled();
  });

  it("keeps the prompt open when telling the lead fails", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    tellLeadAgent.mockRejectedValueOnce(new Error("offline"));
    const agent = makeAgent({ takenOverBy: "lead" });
    setAgents([agent]);
    renderActions(agent);

    fireEvent.click(screen.getByTestId("recovery-redispatch-scratch"));
    fireEvent.click(await screen.findByTestId("takeover-tell-lead"));

    await waitFor(() => expect(tellLeadAgent).toHaveBeenCalled());
    await waitFor(() =>
      expect((screen.getByTestId("takeover-tell-lead") as HTMLButtonElement).disabled).toBe(false),
    );
    expect(redispatchAgent).not.toHaveBeenCalled();
  });

  it("keeps the picked role when the user redispatches anyway", async () => {
    const agent = makeAgent({ takenOverBy: "agent_2" });
    setAgents([agent, makeAgent({ id: "agent_2", name: "编码-接手", status: "running" })]);
    renderActions(agent);

    fireEvent.keyDown(screen.getByRole("button", { name: "改派" }), { key: "Enter" });
    const roleTag = await screen.findByText(
      i18n.t("agentHub.actions.reassignPickRole"),
    );
    const menu = roleTag.closest('[role="menu"]')!;
    const items = menu.querySelectorAll('[role="menuitem"]');
    fireEvent.click(items[2]!);

    const dialog = await screen.findByTestId("agent-takeover-dialog");
    expect(dialog.textContent).toContain("编码-接手");
    expect(redispatchAgent).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("takeover-redispatch-anyway"));

    await waitFor(() => expect(redispatchAgent).toHaveBeenCalledWith("agent_1", { role: "scout" }));
    expect(tellLeadAgent).not.toHaveBeenCalled();
  });

  it("routes the hub menu redispatch through the same prompt", async () => {
    const agent = makeAgent({ takenOverBy: "lead" });
    setAgents([agent], { hubOpen: true, hubFilter: "all" });
    render(
      <TooltipProvider>
        <AgentHubDrawer />
      </TooltipProvider>,
    );

    const card = screen.getByTestId("hub-agent-agent_1");
    fireEvent.keyDown(
      card.querySelector(`[aria-label="${i18n.t("sidebar.moreActions")}"]`)!,
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "重派" }));

    await screen.findByTestId("agent-takeover-dialog");
    expect(redispatchAgent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("takeover-redispatch-anyway"));
    await waitFor(() => expect(redispatchAgent).toHaveBeenCalledWith("agent_1"));
  });

  it("renders the prompt copy in English", async () => {
    await i18n.changeLanguage("en");
    render(
      <TakenOverRedispatchDialog
        open
        agentId="agent_1"
        agentName="Coder"
        takenOverBy="agent_gone"
        onClose={() => {}}
        onRedispatch={() => {}}
      />,
    );
    const text = screen.getByTestId("agent-takeover-dialog").textContent;
    expect(text).toContain("This work has been taken over");
    expect(text).toContain("Tell the lead");
    expect(text).toContain("Redispatch anyway");
    expect(text).not.toContain("agent_gone");
  });

  it("maps user_action timeline events to a neutral tone and localized label", async () => {
    expect(timelineKindToDot("user_action")).toBe("idle");
    expect(timelineKindBadgeClass("user_action")).toContain("var(--fg-muted)");
    expect(i18n.t("agentHub.timelineKind.user_action")).toBe("用户操作");
    await i18n.changeLanguage("en");
    expect(i18n.t("agentHub.timelineKind.user_action")).toBe("User action");
  });
});
