import { describe, expect, it } from "vitest";
import {
  buildAgentIndexes,
  upsertAgentInState,
  useAgentHubStore,
  type AgentRecordView,
} from "../src/store/agent-hub-store.ts";

function makeAgent(i: number, parentSessionId: string): AgentRecordView {
  return {
    id: `agent_${i}`,
    name: `worker-${i}`,
    parentSessionId,
    childSessionId: `child_${i}`,
    role: i % 3 === 0 ? "scout" : i % 3 === 1 ? "coder" : "tester",
    // 9 running + 1 pending approval = 10 active, 1 genuine user-attention item
    // even while parent_a has active teammates.
    status: i < 9 ? "running" : i === 9 ? "waiting_approval" : "expired",
    assignment: `Task ${i}`,
    requestCount: i % 50,
    requestBudget: 150,
    tokens: 1000,
    cost: 0.01,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: 1_700_000_000_000 + i * 1000,
    lastActivityAt: 1_700_000_000_000 + i * 1000,
    depth: 1,
  };
}

describe("agent-hub-store high-scale indexing & O(1) updates", () => {
  it("indexes 5,000 subagents in bounded linear passes and preserves sibling references on upsert", () => {
    const agents: AgentRecordView[] = [];
    for (let i = 0; i < 5000; i++) {
      const parent = i < 2500 ? "parent_a" : "parent_b";
      agents.push(makeAgent(i, parent));
    }

    // Measure algorithmic complexity deterministically via element-read count rather than
    // wall-clock ms: verify both a small constant-factor upper bound and strict O(N) linear
    // scaling across a 10x input growth (500 -> 5,000 subagents), rejecting O(N log N) / O(N^2)
    // without pinning an exact pass count on benign refactors.
    const measureIndexReads = (input: readonly AgentRecordView[]) => {
      let reads = 0;
      const tracked = new Proxy(input, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) {
            reads += 1;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const result = buildAgentIndexes(tracked, []);
      return { reads, result };
    };

    const smallAgents = agents.slice(0, 500);
    const { reads: smallReads } = measureIndexReads(smallAgents);
    const { reads: largeReads, result: idx } = measureIndexReads(agents);
    const scaleFactor = agents.length / smallAgents.length;

    expect(smallReads).toBeGreaterThanOrEqual(smallAgents.length);
    expect(largeReads).toBeGreaterThanOrEqual(agents.length);
    expect(largeReads).toBeLessThanOrEqual(agents.length * 2);
    expect(largeReads).toBeLessThanOrEqual(smallReads * scaleFactor);
    expect(idx.runningAgentsCount).toBe(10);
    expect(idx.attentionAgentsCount).toBe(1);
    expect(idx.agentById["agent_4999"]?.name).toBe("worker-4999");
    expect(idx.agentByChildSession["child_4999"]?.id).toBe("agent_4999");
    expect(idx.agentsByParent["parent_a"]?.length).toBe(2500);
    expect(idx.agentsByParent["parent_b"]?.length).toBe(2500);

    // Upsert an agent in parent_a -> parent_b bucket reference MUST remain identical (zero re-render)
    const prevParentB = idx.agentsByParent["parent_b"];
    const updatedAgent: AgentRecordView = {
      ...agents[0]!,
      status: "idle",
      requestCount: 99,
    };
    const next = upsertAgentInState(
      {
        agents,
        alerts: [],
        ...idx,
      },
      updatedAgent,
    );

    expect(next.agentsByParent["parent_b"]).toBe(prevParentB);
    expect(next.agentsByParent["parent_a"]).not.toBe(idx.agentsByParent["parent_a"]);
    // Attention topology did not change (running -> idle), so root attention map reference
    // must also remain identical without rescanning all 5,000 agents.
    expect(next.attentionCountByRootSession).toBe(idx.attentionCountByRootSession);
    expect(next.runningAgentsCount).toBe(9);
    expect(next.attentionAgentsCount).toBe(1);
    expect(next.agentById["agent_0"]?.requestCount).toBe(99);
    expect(next.agentByChildSession["child_0"]?.status).toBe("idle");
  });

  it("auto-focuses attention filter when opening hub with pending attention items", () => {
    useAgentHubStore.setState({
      hubOpen: false,
      hubFilter: "all",
      attentionAgentsCount: 1,
    });
    useAgentHubStore.getState().openHub();
    expect(useAgentHubStore.getState().hubOpen).toBe(true);
    expect(useAgentHubStore.getState().hubFilter).toBe("attention");

    useAgentHubStore.getState().closeHub();
    useAgentHubStore.setState({ attentionAgentsCount: 0 });
    useAgentHubStore.getState().toggleHub();
    expect(useAgentHubStore.getState().hubOpen).toBe(true);
    expect(useAgentHubStore.getState().hubFilter).toBe("all");
  });
});
