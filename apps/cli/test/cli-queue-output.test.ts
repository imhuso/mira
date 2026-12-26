import { describe, expect, it } from "vitest";
import { formatHumanOutput } from "../src/cli-runner.ts";

describe("CLI human output for queued agents and sessions", () => {
  it("formats agents.list and agents.get queue details including holders, ahead vs total, resuming, and tuning hint", () => {
    const now = Date.now();
    const out = formatHumanOutput([
      {
        id: "agent_q1",
        name: "coder-a",
        role: "coder",
        status: "waiting_approval",
        parentSessionId: "s1",
        queue: {
          reason: "global_capacity",
          resuming: true,
          queuedAt: now - 65_000,
          inUse: 6,
          limit: 6,
          totalQueued: 3,
          ahead: 0,
          holders: [
            {
              agentId: "agent_h1",
              name: "worker-1",
              role: "coder",
              parentSessionId: "s1",
              rootSessionId: "s1",
              projectName: "mira",
              sessionTitle: "Fix #1071",
            },
          ],
          tuning: { configKey: "team.maxConcurrent", showAt: now - 1000 },
        },
      },
      {
        id: "agent_q2",
        name: "qa-b",
        role: "qa",
        status: "queued",
        parentSessionId: "s1",
        queue: {
          reason: "waiting_review_target",
          queuedAt: now - 10_000,
          inUse: 6,
          limit: 6,
          totalQueued: 3,
          waitingFor: [{ agentId: "agent_h1", name: "worker-1" }],
          holders: [],
        },
      },
    ]);
    expect(out).toContain("resuming");
    expect(out).toContain("global capacity (6/6)");
    expect(out).toContain("waited 1m 05s");
    expect(out).toContain("ahead 0 / total 3");
    expect(out).toContain("worker-1 (coder, mira, Fix #1071)");
    expect(out).toContain("consider raising team.maxConcurrent");
    expect(out).toContain("waiting for review target");
    expect(out).toContain("total queued 3");
    expect(out).toContain("waiting for: worker-1");

    const singleOut = formatHumanOutput({
      id: "agent_q1",
      name: "coder-a",
      role: "coder",
      status: "queued",
      parentSessionId: "s1",
      queue: {
        reason: "global_capacity",
        queuedAt: now - 5_000,
        inUse: 6,
        limit: 6,
        totalQueued: 1,
        ahead: 0,
        holders: [],
      },
    });
    expect(singleOut).toContain("agent_q1 - coder-a (coder) [queued]");
    expect(singleOut).toContain("global capacity (6/6)");
  });

  it("formats session.list, session.get, and session.status agentQueue summaries", () => {
    const now = Date.now();
    const aq = {
      running: 2,
      waitingApproval: 1,
      queued: 1,
      items: [
        {
          agentId: "agent_q1",
          name: "coder-a",
          role: "coder",
          queue: {
            reason: "project_capacity",
            queuedAt: now - 12_000,
            inUse: 2,
            limit: 2,
            totalQueued: 1,
            holders: [
              {
                agentId: "agent_h1",
                name: "worker-1",
                role: "coder",
                parentSessionId: "s1",
                rootSessionId: "s1",
                projectName: "mira",
              },
            ],
          },
        },
      ],
    };

    const listOut = formatHumanOutput([
      { id: "s1", status: "running", title: "Demo", agentQueue: aq },
    ]);
    expect(listOut).toContain("agent queue: running 2, waiting approval 1, queued 1");
    expect(listOut).toContain("project capacity (2/2)");
    expect(listOut).toContain("worker-1 (coder, mira)");

    const getOut = formatHumanOutput({
      id: "s1",
      status: "running",
      title: "Demo",
      agentQueue: aq,
    });
    expect(getOut).toContain("s1 - Demo [running]");
    expect(getOut).toContain("agent queue: running 2, waiting approval 1, queued 1");

    const statusOut = formatHumanOutput({
      sessionId: "s1",
      status: "idle",
      activity: { state: "waiting_agents", since: now, lastEventAt: now },
      agentQueue: aq,
    });
    expect(statusOut).toContain("agent queue: running 2, waiting approval 1, queued 1");
    expect(statusOut).toContain("project capacity (2/2)");
    expect(statusOut).toContain("worker-1 (coder, mira)");
  });

  it("shows only inUse without a denominator when limit is null (unlimited)", () => {
    const now = Date.now();
    const out = formatHumanOutput([
      {
        id: "agent_u1",
        name: "qa-u",
        role: "qa",
        status: "queued",
        parentSessionId: "s1",
        queue: {
          reason: "waiting_review_target",
          queuedAt: now - 4_000,
          inUse: 3,
          limit: null,
          totalQueued: 1,
          waitingFor: [{ agentId: "agent_h1", name: "worker-1" }],
          holders: [],
        },
      },
    ]);
    expect(out).toContain("waiting for review target (3)");
    expect(out).not.toContain("(3/");
    expect(out).not.toContain("null");
  });

  it("formats autopilot.status single and list outputs with queueHold", () => {
    const now = Date.now();
    const heldStatus = {
      cwd: "/w/mira",
      enabled: true,
      mode: "rolling",
      batchSize: 4,
      batch: 1,
      driver: { id: "unattended", label: "Mira 无人值守" },
      cursor: 5,
      items: [{ issueId: "local:1", title: "Issue 1", state: "running", retries: 0 }],
      progress: { done: 0, failed: 0, running: 1, remaining: 3, outOfScope: 0, total: 4 },
      queueHold: {
        since: now - 90_000,
        queued: 5,
        inUse: 6,
        limit: 6,
        resumeAt: 1,
      },
      pausedAutomationIds: [],
    };
    const singleOut = formatHumanOutput(heldStatus);
    expect(singleOut).toContain("/w/mira [running]");
    expect(singleOut).toContain("held: teammate queue long — 5 queued (6/6), resumes at <= 1");
    expect(singleOut).toContain("held 1m 30s");

    const unlimitedListOut = formatHumanOutput([
      {
        ...heldStatus,
        queueHold: {
          since: now - 10_000,
          queued: 4,
          inUse: 2,
          limit: null,
          resumeAt: 1,
        },
      },
    ]);
    expect(unlimitedListOut).toContain("4 queued (2), resumes at <= 1");
    expect(unlimitedListOut).not.toContain("null");
  });

  it("formats autopilot.status with awaitingUser and item userWait", () => {
    const now = Date.now();
    const status = {
      cwd: "/w/mira",
      enabled: true,
      mode: "rolling",
      batchSize: 4,
      batch: 1,
      driver: { id: "unattended", label: "Mira 无人值守" },
      cursor: 12,
      items: [
        {
          issueId: "local:1",
          title: "Deploy gateway",
          sessionId: "sess-1",
          state: "running",
          retries: 0,
          userWait: {
            reason: "approval",
            title: "High-risk merge",
            since: now - 300_000,
            sessionId: "child-1",
            requestId: "appr-1",
            count: 2,
          },
        },
        {
          issueId: "local:2",
          title: "Update docs",
          sessionId: "sess-2",
          state: "running",
          retries: 0,
        },
      ],
      progress: {
        done: 0,
        failed: 0,
        running: 1,
        awaitingUser: 1,
        remaining: 2,
        outOfScope: 0,
        total: 4,
      },
      pausedAutomationIds: [],
    };
    const out = formatHumanOutput(status);
    expect(out).toContain("progress: done 0, running 1, waiting for you 1, remaining 2");
    expect(out).toContain("• local:1 [waiting for you] Deploy gateway");
    expect(out).toContain("approval: High-risk merge (+1 more) (waiting 5m · session child-1)");
    expect(out).toContain("• local:2 [running] Update docs");
  });
});
