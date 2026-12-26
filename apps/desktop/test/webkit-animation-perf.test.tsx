// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { AgentBatchCard } from "../src/components/stream/AgentBatchCard.tsx";
import batchCardSource from "../src/components/stream/AgentBatchCard.tsx?raw";
import { InboxReportCard } from "../src/components/stream/InboxReportCard.tsx";
import inboxCardSource from "../src/components/stream/InboxReportCard.tsx?raw";
import {
  buildAgentIndexes,
  upsertAgentInState,
  useAgentHubStore,
  type AgentRecordView,
} from "../src/store/agent-hub-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

// These cases cover expanded card content, so render in detailed mode.
Object.assign(useSettingsStore.getInitialState(), { compactStream: false });

function makeAgent(id: string, parentSessionId: string, lastActivity = "Working"): AgentRecordView {
  return {
    id,
    name: `worker-${id}`,
    parentSessionId,
    childSessionId: `child-${id}`,
    role: "coder",
    status: "idle",
    assignment: `Task ${id}`,
    requestCount: 1,
    requestBudget: 100,
    tokens: 100,
    cost: 0.01,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    lastActivity,
    depth: 1,
  };
}

describe("scoped agent subscriptions prevent cross-session card re-renders", () => {
  afterEach(() => {
    cleanup();
    useAgentHubStore.setState({
      agents: [],
      alerts: [],
      activityByAgentId: {},
      ...buildAgentIndexes([], []),
    });
  });

  it("AgentBatchCard and InboxReportCard use scoped useShallow selectors", () => {
    expect(batchCardSource).toContain("useShallow");
    expect(batchCardSource).not.toContain("useAgentHubStore((s) => s.agentById)");
    expect(batchCardSource).not.toContain("useAgentHubStore((s) => s.agentByChildSession)");
    expect(batchCardSource).not.toContain("useAgentHubStore((s) => s.activityByAgentId)");
    expect(batchCardSource).not.toContain("useAgentHubStore((s) => s.alerts)");

    expect(inboxCardSource).toContain("useShallow");
    expect(inboxCardSource).not.toContain("useAgentHubStore((s) => s.agentById)");
  });

  it("AgentBatchCard ignores updates to unrelated agents and updates for its own agent", () => {
    const own = makeAgent("agent_own", "parent_1", "Initial");
    const other = makeAgent("agent_other", "parent_2", "Other v1");
    useAgentHubStore.setState({
      agents: [own, other],
      alerts: [],
      activityByAgentId: { agent_other: { text: "step 1", at: 1 } },
      ...buildAgentIndexes([own, other], []),
    });

    let renders = 0;
    const entries = [{ agentId: "agent_own", name: "worker-own", role: "coder", status: "idle" as const }];
    const { getByText } = render(
      <Profiler
        id="batch"
        onRender={() => {
          renders += 1;
        }}
      >
        <AgentBatchCard disclosureId="batch" entries={entries} />
      </Profiler>,
    );
    const baseline = renders;
    expect(getByText("Initial")).toBeTruthy();

    act(() => {
      const updatedOther = { ...other, lastActivity: "Other v2", requestCount: 9 };
      useAgentHubStore.setState((s) => ({
        ...upsertAgentInState(s, updatedOther),
        activityByAgentId: {
          ...s.activityByAgentId,
          agent_other: { text: "step 2", at: 2 },
        },
        alerts: [
          {
            id: "alert_other",
            agentId: "agent_other",
            agentName: "worker-agent_other",
            parentSessionId: "parent_2",
            role: "coder",
            rule: "stalled",
            severity: "warning",
            enforced: false,
            message: "stalled",
            suggestion: "retry",
            timestamp: 2,
          },
        ],
      }));
    });
    expect(renders).toBe(baseline);

    act(() => {
      useAgentHubStore.setState((s) => ({
        activityByAgentId: {
          ...s.activityByAgentId,
          agent_own: { text: "Updated own", at: 3 },
        },
      }));
    });
    expect(renders).toBeGreaterThan(baseline);
    expect(getByText("Updated own")).toBeTruthy();
  });

  it("InboxReportCard ignores updates to unrelated agents", () => {
    const own = makeAgent("agent_own", "parent_1", "Done");
    const other = makeAgent("agent_other", "parent_2", "Other v1");
    useAgentHubStore.setState({
      agents: [own, other],
      alerts: [],
      ...buildAgentIndexes([own, other], []),
    });

    let renders = 0;
    render(
      <Profiler
        id="inbox"
        onRender={() => {
          renders += 1;
        }}
      >
        <InboxReportCard
          disclosureId="inbox"
          text="Report body"
          inboxMeta={{
            mergedCount: 1,
            items: [
              {
                id: "item_1",
                kind: "agent.result",
                sourceId: "agent_own",
                agentId: "agent_own",
                title: "Completed: worker-own",
                status: "idle",
                summary: "All good",
              },
            ],
          }}
        />
      </Profiler>,
    );
    const baseline = renders;

    act(() => {
      const updatedOther = { ...other, lastActivity: "Other v2", status: "running" as const };
      useAgentHubStore.setState((s) => upsertAgentInState(s, updatedOther));
    });
    expect(renders).toBe(baseline);
  });
});
