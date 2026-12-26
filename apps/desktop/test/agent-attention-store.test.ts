import { classifyAgentsAttention } from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAgentIndexes,
  countSessionScopeAgents,
  isUserAttention,
  upsertAgentInState,
  useAgentHubStore,
  type AgentRecordView,
  type TeamAlertView,
} from "../src/store/agent-hub-store.ts";
import { resetSessionStore, useSessionStore, type SessionSummary } from "../src/store/session-store.ts";

function makeAgent(
  overrides: Partial<AgentRecordView> & Pick<AgentRecordView, "id" | "parentSessionId" | "status">,
): AgentRecordView {
  return {
    name: overrides.id,
    role: "coder",
    assignment: "task",
    requestCount: 1,
    tokens: 100,
    cost: 0,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: 1_000,
    lastActivityAt: 2_000,
    depth: 1,
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<SessionSummary> & Pick<SessionSummary, "id" | "status">,
): SessionSummary {
  return {
    runtimeId: "pi",
    cwd: "/repo/a",
    createdAt: 1_000,
    ...overrides,
  };
}

function resetStores(): void {
  resetSessionStore();
  useAgentHubStore.setState({
    agents: [],
    alerts: [],
    ...buildAgentIndexes([], [], undefined, {}),
    hubOpen: false,
    hubFilter: "all",
    hubScope: "session",
  });
}

describe("desktop agent-hub-store unified attention & Core parity", () => {
  afterEach(() => {
    resetStores();
  });

  it("6-row dataset with working lead: 0 user items, 4 lead-owned unmerged items", () => {
    const lead = makeSession({
      id: "lead-1",
      status: "running",
      activity: { state: "thinking", since: 1_000, lastEventAt: 5_000 },
    });
    useSessionStore.setState({ sessions: [lead] });

    const agents: AgentRecordView[] = [
      makeAgent({ id: "p1", parentSessionId: "lead-1", status: "idle", isolation: { mode: "worktree", repoRoot: "/repo", worktreePath: "/wt/1", branch: "b1", applyPolicy: "patch", status: "patch_ready" } }),
      makeAgent({ id: "p2", parentSessionId: "lead-1", status: "idle", isolation: { mode: "worktree", repoRoot: "/repo", worktreePath: "/wt/2", branch: "b2", applyPolicy: "patch", status: "patch_ready" } }),
      makeAgent({ id: "p3", parentSessionId: "lead-1", status: "idle", isolation: { mode: "worktree", repoRoot: "/repo", worktreePath: "/wt/3", branch: "b3", applyPolicy: "patch", status: "patch_ready" } }),
      makeAgent({ id: "p4", parentSessionId: "lead-1", status: "idle", isolation: { mode: "worktree", repoRoot: "/repo", worktreePath: "/wt/4", branch: "b4", applyPolicy: "patch", status: "patch_ready" } }),
      makeAgent({ id: "hc1", parentSessionId: "lead-1", status: "running" }),
      makeAgent({
        id: "rev1",
        parentSessionId: "lead-1",
        role: "reviewer",
        status: "failed",
        failureReason: "permission",
        takenOverBy: "coder-new",
        endedAt: 4_000,
      }),
    ];
    const alerts: TeamAlertView[] = [
      {
        id: "al-1",
        agentId: "hc1",
        agentName: "hc1",
        parentSessionId: "lead-1",
        role: "coder",
        rule: "hardCap",
        severity: "warning",
        enforced: true,
        message: "hard cap",
        suggestion: "handoff",
        timestamp: 4_500,
      },
    ];

    const idx = buildAgentIndexes(agents, alerts);
    expect(idx.attentionAgentsCount).toBe(0);
    expect(idx.attentionCountByRootSession).toEqual({});

    const leadUnmerged = [...idx.attentionByAgentId.values()].filter(
      (a) => a.owner === "lead" && a.reason === "unmerged",
    );
    expect(leadUnmerged).toHaveLength(4);
    expect(idx.attentionByAgentId.get("hc1")).toEqual({ owner: "lead", reason: "hard_cap" });
    expect(idx.attentionByAgentId.has("rev1")).toBe(false);
  });

  it("counts pending approval as 1 in global, per-root and session-scope counters while lead is working", () => {
    const lead = makeSession({
      id: "lead-1",
      status: "running",
      activity: { state: "tool", since: 1_000, lastEventAt: 3_000 },
    });
    useSessionStore.setState({ sessions: [lead] });

    const agents: AgentRecordView[] = [
      makeAgent({ id: "appr-1", parentSessionId: "lead-1", status: "waiting_approval" }),
      makeAgent({ id: "patch-1", parentSessionId: "lead-1", status: "idle", isolation: { mode: "worktree", repoRoot: "/repo", worktreePath: "/wt/1", branch: "b1", applyPolicy: "patch", status: "patch_ready" } }),
    ];

    const idx = buildAgentIndexes(agents, []);
    expect(idx.attentionAgentsCount).toBe(1);
    expect(idx.attentionCountByRootSession["lead-1"]).toBe(1);
    expect(isUserAttention(idx.attentionByAgentId.get("appr-1"))).toBe(true);
    expect(idx.attentionByAgentId.get("appr-1")).toEqual({
      owner: "user",
      reason: "approval",
    });

    const scope = countSessionScopeAgents(agents, [], "lead-1", undefined, idx.attentionByAgentId);
    expect(scope.attention).toBe(1);
  });

  it("updates counters from session state change alone when lead stops and resumes with patch_ready", () => {
    const idleLead = makeSession({
      id: "lead-1",
      status: "idle",
      activity: { state: "idle", since: 2_000, lastEventAt: 2_000 },
    });
    useSessionStore.setState({ sessions: [idleLead] });

    const patchAgent = makeAgent({
      id: "p1",
      parentSessionId: "lead-1",
      status: "idle",
      isolation: {
        mode: "worktree",
        repoRoot: "/repo",
        worktreePath: "/wt/1",
        branch: "b1",
        applyPolicy: "patch",
        status: "patch_ready",
      },
    });
    useAgentHubStore.setState({
      agents: [patchAgent],
      alerts: [],
      ...buildAgentIndexes([patchAgent], []),
    });

    expect(useAgentHubStore.getState().attentionAgentsCount).toBe(1);
    expect(useAgentHubStore.getState().attentionCountByRootSession["lead-1"]).toBe(1);
    expect(useAgentHubStore.getState().attentionByAgentId.get("p1")).toEqual({
      owner: "user",
      reason: "unmerged",
    });

    // Lead resumes via session store update alone (no agent update!)
    const runningLead = makeSession({
      id: "lead-1",
      status: "running",
      activity: { state: "thinking", since: 3_000, lastEventAt: 3_000 },
    });
    useSessionStore.setState({ sessions: [runningLead] });

    expect(useAgentHubStore.getState().attentionAgentsCount).toBe(0);
    expect(useAgentHubStore.getState().attentionCountByRootSession).toEqual({});
    expect(useAgentHubStore.getState().attentionByAgentId.get("p1")).toEqual({
      owner: "lead",
      reason: "unmerged",
    });

    // Streaming thinking <-> tool update preserves exact attentionByAgentId reference
    const mapBeforeTick = useAgentHubStore.getState().attentionByAgentId;
    useSessionStore.setState({
      sessions: [
        {
          ...runningLead,
          activity: { state: "tool", since: 3_500, lastEventAt: 3_500 },
        },
      ],
    });
    expect(useAgentHubStore.getState().attentionByAgentId).toBe(mapBeforeTick);

    // Lead stops again -> back to user/unmerged
    useSessionStore.setState({
      sessions: [
        makeSession({
          id: "lead-1",
          status: "idle",
          activity: { state: "idle", since: 4_000, lastEventAt: 4_000 },
        }),
      ],
    });
    expect(useAgentHubStore.getState().attentionAgentsCount).toBe(1);
    expect(useAgentHubStore.getState().attentionByAgentId.get("p1")).toEqual({
      owner: "user",
      reason: "unmerged",
    });
  });

  it("reclassifies sibling patch_ready when the last active sibling finishes in upsertAgentInState", () => {
    const idleLead = makeSession({
      id: "lead-1",
      status: "idle",
      activity: { state: "idle", since: 2_000, lastEventAt: 2_000 },
    });
    useSessionStore.setState({ sessions: [idleLead] });

    const runner = makeAgent({ id: "r1", parentSessionId: "lead-1", status: "running" });
    const patcher = makeAgent({
      id: "p1",
      parentSessionId: "lead-1",
      status: "idle",
      isolation: {
        mode: "worktree",
        repoRoot: "/repo",
        worktreePath: "/wt/1",
        branch: "b1",
        applyPolicy: "patch",
        status: "patch_ready",
      },
    });
    const state0 = {
      agents: [runner, patcher],
      alerts: [] as TeamAlertView[],
      ...buildAgentIndexes([runner, patcher], []),
    };
    expect(state0.attentionAgentsCount).toBe(0);
    expect(state0.attentionByAgentId.get("p1")).toEqual({
      owner: "lead",
      reason: "unmerged",
    });

    // Runner finishes -> lead is now effectively stopped, so sibling p1 flips to user/unmerged
    const state1 = upsertAgentInState(state0, { ...runner, status: "idle" });
    expect(state1.attentionAgentsCount).toBe(1);
    expect(state1.attentionCountByRootSession["lead-1"]).toBe(1);
    expect(state1.attentionByAgentId.get("p1")).toEqual({
      owner: "user",
      reason: "unmerged",
    });
  });

  it("agrees with the shared @mira/ui-api rule (used by Core AttentionService) on the same multi-session fixture", () => {
    const sWorking = makeSession({
      id: "s-working",
      status: "running",
      activity: { state: "thinking", since: 1_000, lastEventAt: 5_000 },
    });
    const sStopped = makeSession({
      id: "s-stopped",
      status: "idle",
      activity: { state: "idle", since: 4_000, lastEventAt: 4_000 },
      lastActiveAt: 1_500,
    });
    const sCleanAfterFail = makeSession({
      id: "s-clean",
      status: "idle",
      activity: { state: "idle", since: 6_000, lastEventAt: 6_000 },
      outcome: { state: "done", summary: "ok", source: "reported", updatedAt: 6_000 },
      lastActiveAt: 6_000,
    });
    useSessionStore.setState({ sessions: [sWorking, sStopped, sCleanAfterFail] });

    const agents: AgentRecordView[] = [
      // Working lead: patch_ready -> lead (0 user)
      makeAgent({
        id: "w-patch",
        parentSessionId: "s-working",
        status: "idle",
        isolation: { mode: "worktree", repoRoot: "/repo", worktreePath: "/wt/w", branch: "bw", applyPolicy: "patch", status: "patch_ready" },
      }),
      // Stopped lead: patch_ready -> user/unmerged
      makeAgent({
        id: "st-patch",
        parentSessionId: "s-stopped",
        status: "idle",
        isolation: { mode: "worktree", repoRoot: "/repo", worktreePath: "/wt/s", branch: "bs", applyPolicy: "patch", status: "patch_ready" },
      }),
      // Stopped lead: failed_capability -> user/failed_capability
      makeAgent({
        id: "st-cap",
        parentSessionId: "s-stopped",
        role: "reviewer",
        status: "failed",
        failureReason: "permission",
        endedAt: 3_000,
      }),
      // Stopped lead: stalled only teammate -> user/stalled
      makeAgent({
        id: "st-stall",
        parentSessionId: "s-stopped",
        status: "running",
        stalled: true,
      }),
      // Clean lead processed failure after endedAt -> none
      makeAgent({
        id: "cl-fail",
        parentSessionId: "s-clean",
        status: "failed",
        endedAt: 2_000,
      }),
    ];

    const idx = buildAgentIndexes(agents, []);
    const desktopUserIds = [...idx.attentionByAgentId.entries()]
      .filter(([, att]) => isUserAttention(att))
      .map(([id]) => id)
      .sort();

    const sharedMap = classifyAgentsAttention(agents, {
      sessionsById: useSessionStore.getState().sessionsById,
    });
    const sharedUserIds = [...sharedMap.entries()]
      .filter(([, att]) => isUserAttention(att))
      .map(([id]) => id)
      .sort();

    expect(desktopUserIds).toEqual(["st-cap", "st-patch", "st-stall"]);
    expect(desktopUserIds).toEqual(sharedUserIds);
    expect(idx.attentionAgentsCount).toBe(3);
    expect(idx.attentionCountByRootSession).toEqual({ "s-stopped": 3 });
  });
});
