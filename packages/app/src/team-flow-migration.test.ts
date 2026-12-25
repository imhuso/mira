import { createKernel } from "@mira/kernel";
import { describe, expect, it, vi } from "vitest";
import { TeamService } from "./team-service.ts";

describe("T12 TeamService Flow Templates on AgentService", () => {
  it("dispatches role steps via AgentService.spawn, records agentIds, and stops active agents on abort", async () => {
    const kernel = createKernel();
    const spawnMock = vi.fn().mockResolvedValue({
      batchId: "batch_1",
      agents: [
        {
          id: "agent_flow_1",
          name: "code-review-test-code",
          parentSessionId: "s_lead",
          childSessionId: "s_child_1",
          role: "coder",
          status: "running",
        },
      ],
    });
    const stopMock = vi.fn().mockResolvedValue(undefined);
    kernel.services.register(
      "agents",
      { spawn: spawnMock, stop: stopMock },
      "core",
    );

    const teams = new TeamService(kernel);
    const run = await teams.startRun({
      cwd: "/tmp/repo",
      goal: "Implement pagination",
      parentSessionId: "s_lead",
      autoDispatch: true,
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(run.steps[0]?.agentId).toBe("agent_flow_1");
    expect(run.steps[0]?.childSessionId).toBe("s_child_1");
    expect(run.agentIds).toEqual(["agent_flow_1"]);

    // Advance past role step into review gate
    const atReview = await teams.advanceStep(run.id, "Implemented pagination");
    expect(atReview.status).toBe("waiting_gate");
    expect(atReview.steps[1]?.id).toBe("review");

    // Pass review gate -> test gate -> pass test gate -> completed
    const atTest = await teams.passGate(run.id, "review", "LGTM");
    expect(atTest.status).toBe("waiting_gate");
    expect(atTest.steps[2]?.id).toBe("test");

    const done = await teams.passGate(run.id, "test", "All tests pass");
    expect(done.status).toBe("completed");

    // Test abort stops running agent
    const run2 = await teams.startRun({
      cwd: "/tmp/repo",
      goal: "Abort test",
      parentSessionId: "s_lead",
      autoDispatch: true,
    });
    const aborted = await teams.abortRun(run2.id);
    expect(aborted.status).toBe("aborted");
    expect(stopMock).toHaveBeenCalledWith("agent_flow_1", {
      by: "system",
      trigger: "team_stop",
      reason: "团队会话停止，系统自动停止队员",
    });
  });
});
