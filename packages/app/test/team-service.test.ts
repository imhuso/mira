import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  GATE_EXTENSION_POINT,
  ModelService,
  SessionService,
  type TeamGateEvaluator,
  type TeamRun,
} from "../src/index.ts";

function createStubRuntime(): AgentRuntime {
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: false,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: false,
    modelSwitchInTurn: false,
    permissionModes: ["default"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  };
  return {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels(): Promise<readonly ModelInfo[]> {
      return [];
    },
    async createSession(): Promise<RuntimeSession> {
      return {
        ref: { runtimeId: "stub", sessionId: "stub-1" },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel() {},
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };
}

describe("M4 TeamService (role / flow / gate)", () => {
  it("runs a full code -> review (block then pass) -> test -> completed lifecycle via RPC", async () => {
    const kernel = createKernel();
    kernel.services.register("runtime", createStubRuntime());
    const models = new ModelService(kernel);
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    const roles = (await router.dispatch("team.roles", {})) as Array<{ id: string }>;
    const roleIds = roles.map((r) => r.id);
    expect(roleIds).toContain("task");
    expect(roleIds).toContain("scout");
    expect(roleIds).toContain("reviewer");
    expect(roleIds).toContain("security-reviewer");
    expect(roleIds).toContain("sonic");

    const flows = (await router.dispatch("team.flows", {})) as Array<{ id: string }>;
    expect(flows.map((f) => f.id)).toContain("code-review-test");

    const started = (await router.dispatch("team.start", {
      cwd: "/tmp/demo",
      goal: "Add feature X",
    })) as TeamRun;
    expect(started.status).toBe("running");
    expect(started.steps[0]?.id).toBe("code");
    expect(started.steps[0]?.status).toBe("running");

    // Advance from code step into review gate
    const atReview = (await router.dispatch("team.advance", {
      id: started.id,
      summary: "Implemented X",
    })) as TeamRun;
    expect(atReview.status).toBe("waiting_gate");
    expect(atReview.steps[0]?.status).toBe("passed");
    expect(atReview.steps[1]?.status).toBe("running");

    // Block review gate first
    const blocked = (await router.dispatch("team.gate.block", {
      id: started.id,
      stepId: "review",
      reason: "Needs unit test",
    })) as TeamRun;
    expect(blocked.status).toBe("blocked");
    expect(blocked.steps[1]?.status).toBe("blocked");

    // Re-pass review gate -> moves to test gate
    const atTest = (await router.dispatch("team.gate.pass", {
      id: started.id,
      stepId: "review",
      reason: "Tests added, LGTM",
    })) as TeamRun;
    expect(atTest.status).toBe("waiting_gate");
    expect(atTest.steps[1]?.status).toBe("passed");
    expect(atTest.steps[2]?.status).toBe("running");

    // Pass test gate -> completes run
    const completed = (await router.dispatch("team.gate.pass", {
      id: started.id,
      stepId: "test",
      reason: "bun run test green",
    })) as TeamRun;
    expect(completed.status).toBe("completed");
    expect(completed.steps.every((s) => s.status === "passed")).toBe(true);

    await sessions.disposeAll();
    models.dispose();
    await kernel.dispose();
  });

  it("supports automated plugin gate evaluators via gate extension point", async () => {
    const kernel = createKernel();
    kernel.services.register("runtime", createStubRuntime());
    const evaluator: TeamGateEvaluator = {
      kind: "review",
      async evaluate() {
        return { passed: true, reason: "Auto-approved by CI reviewer" };
      },
    };
    kernel.contributions.add(GATE_EXTENSION_POINT, evaluator, "test-plugin");

    const models = new ModelService(kernel);
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    const started = (await router.dispatch("team.start", {
      cwd: "/tmp/demo",
      goal: "Auto-gate test",
    })) as TeamRun;
    const afterCode = (await router.dispatch("team.advance", {
      id: started.id,
    })) as TeamRun;

    // Review gate was auto-passed, so run is now waiting at test gate
    expect(afterCode.steps[1]?.status).toBe("passed");
    expect(afterCode.steps[1]?.reason).toContain("Auto-approved");
    expect(afterCode.steps[2]?.status).toBe("running");
    expect(afterCode.status).toBe("waiting_gate");

    await sessions.disposeAll();
    models.dispose();
    await kernel.dispose();
  });
});
