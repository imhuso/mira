import { describe, expect, it } from "vitest";
import {
  classifyAgentAttention,
  classifyAgentsAttention,
  isUserAttention,
  resolveLeadPhase,
  synthesizeTeamPlan,
  validateTeamPlanInput,
  type AttentionAgentLike,
  type AttentionAlertLike,
  type AttentionSessionLike,
} from "../src/index.ts";

describe("shared agent attention rule (@mira/ui-api)", () => {
  it("classifies the 6-row dataset with a working lead: 0 user items and 4 lead-owned unmerged items", () => {
    const leadSession: AttentionSessionLike = {
      id: "lead-1",
      status: "running",
      activity: { state: "thinking", since: 1000, lastEventAt: 5000 },
    };
    const agents: AttentionAgentLike[] = [
      { id: "p1", parentSessionId: "lead-1", status: "idle", isolation: { status: "patch_ready" } },
      { id: "p2", parentSessionId: "lead-1", status: "idle", isolation: { status: "patch_ready" } },
      { id: "p3", parentSessionId: "lead-1", status: "idle", isolation: { status: "patch_ready" } },
      { id: "p4", parentSessionId: "lead-1", status: "idle", isolation: { status: "patch_ready" } },
      { id: "hc1", parentSessionId: "lead-1", status: "running" },
      {
        id: "rev1",
        parentSessionId: "lead-1",
        status: "failed",
        failureReason: "permission",
        takenOverBy: "coder-2",
        endedAt: 4000,
      },
    ];
    const alerts: AttentionAlertLike[] = [
      { agentId: "hc1", rule: "hardCap" },
      { agentId: "p1", rule: "sleepPoll" },
      { agentId: "hc1", rule: "replyMaxChars" },
    ];

    const map = classifyAgentsAttention(agents, {
      sessionsById: { "lead-1": leadSession },
      alerts,
    });

    const userItems = [...map.values()].filter(isUserAttention);
    const leadUnmerged = [...map.values()].filter(
      (a) => a.owner === "lead" && a.reason === "unmerged",
    );

    expect(userItems).toHaveLength(0);
    expect(leadUnmerged).toHaveLength(4);
    expect(map.get("hc1")).toEqual({ owner: "lead", reason: "hard_cap" });
    expect(map.has("rev1")).toBe(false);
    expect(
      classifyAgentAttention(agents[5]!, {
        sessionsById: { "lead-1": leadSession },
        siblings: agents,
        alerts,
      }),
    ).toEqual({ owner: "none" });
  });

  it("always assigns waiting_approval (without queue) to user, never when queued", () => {
    const workingLead: AttentionSessionLike = {
      id: "lead-1",
      status: "running",
      activity: { state: "tool", since: 1000, lastEventAt: 2000 },
    };

    expect(
      classifyAgentAttention(
        { id: "a1", parentSessionId: "lead-1", status: "waiting_approval" },
        { sessionsById: { "lead-1": workingLead } },
      ),
    ).toEqual({ owner: "user", reason: "approval" });

    expect(
      classifyAgentAttention(
        {
          id: "a2",
          parentSessionId: "lead-1",
          status: "waiting_approval",
          queue: { reason: "global_capacity", queuedAt: 1000 },
        },
        { sessionsById: { "lead-1": workingLead } },
      ),
    ).toEqual({ owner: "none" });
  });

  it("treats unknown (unloaded) lead session as lead-owned to prevent false alarms", () => {
    const phase = resolveLeadPhase({ parentSessionId: "missing-lead" });
    expect(phase).toBe("unknown");

    expect(
      classifyAgentAttention(
        { id: "f1", parentSessionId: "missing-lead", status: "failed" },
        { sessionsById: {} },
      ),
    ).toEqual({ owner: "lead", reason: "failed" });
  });

  it("clears failure once lead processed it cleanly, but keeps it when lead was interrupted or never ran", () => {
    const failedAgent: AttentionAgentLike = {
      id: "f1",
      parentSessionId: "lead-1",
      status: "failed",
      endedAt: 2000,
    };

    // Lead ran after endedAt and finished normally -> cleared to none
    expect(
      classifyAgentAttention(failedAgent, {
        sessionsById: {
          "lead-1": {
            id: "lead-1",
            status: "idle",
            activity: { state: "idle", since: 3000, lastEventAt: 3000 },
            outcome: { state: "done", updatedAt: 3000 },
            lastActiveAt: 3000,
          },
        },
      }),
    ).toEqual({ owner: "none" });

    // Lead interrupted after endedAt -> kept as user/failed
    expect(
      classifyAgentAttention(failedAgent, {
        sessionsById: {
          "lead-1": {
            id: "lead-1",
            status: "idle",
            interrupted: true,
            activity: { state: "interrupted", since: 3000, lastEventAt: 3000 },
            lastActiveAt: 3000,
          },
        },
      }),
    ).toEqual({ owner: "user", reason: "failed" });

    // Lead ended with outcome blocked / needs_user -> kept as user/failed
    expect(
      classifyAgentAttention(failedAgent, {
        sessionsById: {
          "lead-1": {
            id: "lead-1",
            status: "idle",
            outcome: { state: "blocked", updatedAt: 3000 },
            lastActiveAt: 3000,
          },
        },
      }),
    ).toEqual({ owner: "user", reason: "failed" });

    // Lead never ran after endedAt -> kept as user/failed
    expect(
      classifyAgentAttention(failedAgent, {
        sessionsById: {
          "lead-1": {
            id: "lead-1",
            status: "idle",
            lastActiveAt: 1500,
          },
        },
      }),
    ).toEqual({ owner: "user", reason: "failed" });
  });

  it("preserves unmerged and conflict priority even when rule 4 clears failure, and approval over everything", () => {
    const cleanIdleLead: AttentionSessionLike = {
      id: "lead-1",
      status: "idle",
      activity: { state: "idle", since: 5000, lastEventAt: 5000 },
      lastActiveAt: 5000,
    };

    // Rule 4 clears failure, but patch_ready still surfaces as user/unmerged
    expect(
      classifyAgentAttention(
        {
          id: "a-unmerged",
          parentSessionId: "lead-1",
          status: "failed",
          endedAt: 2000,
          isolation: { status: "patch_ready" },
        },
        { sessionsById: { "lead-1": cleanIdleLead } },
      ),
    ).toEqual({ owner: "user", reason: "unmerged" });

    // Conflict takes priority over failed (even capability failure)
    expect(
      classifyAgentAttention(
        {
          id: "a-conflict",
          parentSessionId: "lead-1",
          status: "failed",
          failureReason: "capability",
          endedAt: 6000,
          isolation: { status: "conflict" },
        },
        { sessionsById: { "lead-1": cleanIdleLead } },
      ),
    ).toEqual({ owner: "user", reason: "conflict" });

    // Approval takes priority over conflict
    expect(
      classifyAgentAttention(
        {
          id: "a-approval",
          parentSessionId: "lead-1",
          status: "waiting_approval",
          isolation: { status: "conflict" },
        },
        { sessionsById: { "lead-1": { id: "lead-1", status: "running" } } },
      ),
    ).toEqual({ owner: "user", reason: "approval" });
  });

  it("escalates stalled-only or hard-capped-only teammate to user when lead is otherwise idle", () => {
    const stalledOnly: AttentionAgentLike = {
      id: "s1",
      parentSessionId: "lead-1",
      status: "running",
      stalled: true,
    };

    // Lead activity idle
    expect(
      classifyAgentAttention(stalledOnly, {
        sessionsById: {
          "lead-1": { id: "lead-1", status: "idle", activity: { state: "idle" } },
        },
        siblings: [stalledOnly],
      }),
    ).toEqual({ owner: "user", reason: "stalled" });

    // Lead status idle with derived waiting_agents because of this stalled-only teammate
    expect(
      classifyAgentAttention(stalledOnly, {
        sessionsById: {
          "lead-1": { id: "lead-1", status: "idle", activity: { state: "waiting_agents" } },
        },
        siblings: [stalledOnly],
      }),
    ).toEqual({ owner: "user", reason: "stalled" });

    // With another healthy active sibling, lead counts as working -> owner "lead"
    const healthySibling: AttentionAgentLike = {
      id: "s2",
      parentSessionId: "lead-1",
      status: "running",
    };
    expect(
      classifyAgentAttention(stalledOnly, {
        sessionsById: {
          "lead-1": { id: "lead-1", status: "idle", activity: { state: "waiting_agents" } },
        },
        siblings: [stalledOnly, healthySibling],
      }),
    ).toEqual({ owner: "lead", reason: "stalled" });

    // Only active teammate has hardCap alert and lead is idle -> user/hard_cap
    const hardCapOnly: AttentionAgentLike = {
      id: "hc1",
      parentSessionId: "lead-1",
      status: "running",
    };
    expect(
      classifyAgentAttention(hardCapOnly, {
        sessionsById: {
          "lead-1": { id: "lead-1", status: "idle", activity: { state: "waiting_agents" } },
        },
        siblings: [hardCapOnly],
        alerts: [{ agentId: "hc1", rule: "hardCap" }],
      }),
    ).toEqual({ owner: "user", reason: "hard_cap" });
  });

  it("ignores non-attention alert rules (sleepPoll, replyMaxChars, repeatLimit, handoffNoticeAt)", () => {
    const active: AttentionAgentLike = {
      id: "a1",
      parentSessionId: "lead-1",
      status: "running",
    };
    expect(
      classifyAgentAttention(active, {
        sessionsById: { "lead-1": { id: "lead-1", status: "idle" } },
        siblings: [active],
        alerts: [
          { agentId: "a1", rule: "sleepPoll" },
          { agentId: "a1", rule: "replyMaxChars" },
          { agentId: "a1", rule: "repeatLimit" },
          { agentId: "a1", rule: "handoffNoticeAt" },
        ],
      }),
    ).toEqual({ owner: "none" });
  });

  it("falls through ended nested parent teammate to nearest live ancestor / root session", () => {
    const parentAgentEnded: AttentionAgentLike = {
      id: "parent-ag",
      parentSessionId: "root-1",
      childSessionId: "child-1",
      status: "idle",
    };
    const childFailed: AttentionAgentLike = {
      id: "child-ag",
      parentSessionId: "child-1",
      status: "failed",
      endedAt: 1000,
    };

    // Root is working -> falls through ended parent-ag to root-1 => lead
    expect(
      classifyAgentAttention(childFailed, {
        sessionsById: { "root-1": { id: "root-1", status: "running" } },
        agentByChildSession: { "child-1": parentAgentEnded },
      }),
    ).toEqual({ owner: "lead", reason: "failed" });

    // Root is stopped -> falls through ended parent-ag to root-1 => user
    expect(
      classifyAgentAttention(childFailed, {
        sessionsById: { "root-1": { id: "root-1", status: "idle", lastActiveAt: 500 } },
        agentByChildSession: { "child-1": parentAgentEnded },
      }),
    ).toEqual({ owner: "user", reason: "failed" });

    // Direct parent teammate is still running -> working => lead even if root is idle
    const parentAgentLive: AttentionAgentLike = {
      ...parentAgentEnded,
      status: "running",
    };
    expect(
      classifyAgentAttention(childFailed, {
        sessionsById: { "root-1": { id: "root-1", status: "idle" } },
        agentByChildSession: { "child-1": parentAgentLive },
      }),
    ).toEqual({ owner: "lead", reason: "failed" });
  });

  it("synthesizeTeamPlan marks a thread blocked only for user-owned attention, keeping review/active for lead-owned items", () => {
    const plan = validateTeamPlanInput(
      {
        goal: { title: "Release prep" },
        threads: [
          { id: "patch", title: "Unmerged patch", tasks: ["ag-patch"] },
          { id: "cap", title: "Hard cap runner", tasks: ["ag-cap"] },
          { id: "fail", title: "Failed capability", tasks: ["ag-fail"] },
          { id: "approve", title: "Pending approval", tasks: ["ag-approve"] },
        ],
      },
      "lead-1",
    );

    const snapshots = [
      {
        id: "ag-patch",
        name: "ag-patch",
        role: "coder",
        parentSessionId: "lead-1",
        status: "idle" as const,
        yieldData: { ok: true },
        isolation: { status: "patch_ready" as const },
      },
      {
        id: "ag-cap",
        name: "ag-cap",
        role: "coder",
        parentSessionId: "lead-1",
        status: "running" as const,
      },
      {
        id: "ag-fail",
        name: "ag-fail",
        role: "reviewer",
        parentSessionId: "lead-1",
        status: "failed" as const,
        failureReason: "permission",
      },
      {
        id: "ag-approve",
        name: "ag-approve",
        role: "coder",
        parentSessionId: "lead-1",
        status: "waiting_approval" as const,
      },
    ];

    const workingAttention = classifyAgentsAttention(snapshots, {
      sessionsById: { "lead-1": { id: "lead-1", status: "running" } },
      alerts: [{ agentId: "ag-cap", rule: "hardCap" }],
    });
    const viewWorking = synthesizeTeamPlan(plan, snapshots, workingAttention);
    expect(viewWorking.threads.find((t) => t.id === "patch")?.state).toBe("review");
    expect(viewWorking.threads.find((t) => t.id === "cap")?.state).toBe("active");
    expect(viewWorking.threads.find((t) => t.id === "fail")?.state).toBe("review");
    expect(viewWorking.threads.find((t) => t.id === "approve")?.state).toBe("blocked");

    const stoppedAttention = classifyAgentsAttention(snapshots, {
      sessionsById: { "lead-1": { id: "lead-1", status: "idle" } },
      alerts: [{ agentId: "ag-cap", rule: "hardCap" }],
    });
    const viewStopped = synthesizeTeamPlan(plan, snapshots, stoppedAttention);
    expect(viewStopped.threads.find((t) => t.id === "patch")?.state).toBe("blocked");
    expect(viewStopped.threads.find((t) => t.id === "fail")?.state).toBe("blocked");
  });
});
