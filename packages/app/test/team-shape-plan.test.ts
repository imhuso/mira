import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  RoleRegistry,
  SessionInboxService,
  SessionService,
  TeamModeService,
  computeTeamSizingSuggestion,
} from "../src/index.ts";

function makeRuntime(): AgentRuntime {
  let seq = 0;
  const makeSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
      yield { type: "text.delta", text: "ok" };
      yield { type: "turn.end", reason: "done" };
    },
    async abort(): Promise<void> {},
    async setModel(): Promise<void> {},
    async respond(): Promise<void> {},
    async dispose(): Promise<void> {},
  });
  return {
    id: "fake",
    capabilities: () => ({
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: true,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      seq += 1;
      return makeSession({
        runtimeId: "fake",
        sessionId: `rt_${seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };
}

describe("team shape, sizing staffing ratio, deviationReason & public briefs", () => {
  it("computes shape, slices, authors, verifiers (ceil(authors/4)), and honors explicitShape", () => {
    const swarm = computeTeamSizingSuggestion({
      repoTopLevelDirs: ["packages", "plugins", "apps", "adapters"],
      prompt: "同时改 packages/a.ts, plugins/b.ts, apps/c.ts, adapters/d.ts",
    });
    expect(swarm.shape).toBe("swarm");
    expect(swarm.authors).toBe(4);
    expect(swarm.verifiers).toBe(1); // ceil(4/4) = 1

    const strictUpgrade = computeTeamSizingSuggestion({
      repoTopLevelDirs: ["src", "docs"],
      prompt: "src/auth/login.ts 修改提示文案",
      rigor: { strict: { paths: ["src/auth/**"] } },
    });
    expect(strictUpgrade.shape).toBe("boost");
    expect(strictUpgrade.authors).toBe(1);
    expect(strictUpgrade.verifiers).toBe(1);
    expect(strictUpgrade.rigorPreview.level).toBe("strict");

    const explicit = computeTeamSizingSuggestion({
      repoTopLevelDirs: ["src"],
      prompt: "README.md 改错字",
      explicitShape: "boost",
    });
    expect(explicit.shape).toBe("boost");
    expect(explicit.authors).toBe(1);
    expect(explicit.verifiers).toBe(1);
  });

  it("enforces --shape lock, requires deviationReason on shape deviation, and auto-appends dispatch briefs", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
    try {
      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      const roles = new RoleRegistry(kernel);
      const teamMode = new TeamModeService(kernel);
      if (!kernel.services.has("teamMode")) {
        kernel.services.register("teamMode", teamMode);
      }
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });

      // 1. User-specified --shape boost locks shape in setPlan
      const lockedSess = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
        shape: "boost",
      });
      const lockedSuggestion = await teamMode.suggestSizing({ sessionId: lockedSess.id, cwd: repoDir });
      expect(lockedSuggestion.shape).toBe("boost");

      await expect(
        teamMode.setPlan(lockedSess.id, {
          version: 1,
          shape: "solo",
          goal: { title: "Try override" },
          threads: [],
        }),
      ).rejects.toThrow(/--shape/);

      // The locked shape is recorded even when the lead omits it
      const lockedPlan = await teamMode.setPlan(lockedSess.id, {
        goal: { title: "Inherit locked shape" },
        threads: [],
      });
      expect(lockedPlan.plan?.shape).toBe("boost");

      // 2. Without --shape, deviating from sizing hint requires deviationReason
      const freeSess = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
      });
      await teamMode.ensureSessionSizingHint(freeSess.id, { cwd: repoDir });
      const hint = teamMode.getSessionSizingHint(freeSess.id)!;
      const otherShape = hint.shape === "swarm" ? "boost" : "swarm";

      await expect(
        teamMode.setPlan(freeSess.id, { goal: { title: "No shape" }, threads: [] }),
      ).rejects.toThrow(/"shape"/);

      // Parallel authors are rejected as a whole until the plan records a shape
      await teamMode.setMode({ sessionId: freeSess.id, mode: "on" });
      const parallelAuthors = {
        parentSessionId: freeSess.id,
        tasks: [
          { task: "Implement slice A", agent: "task", name: "编码-甲" },
          { task: "Implement slice B", agent: "task", name: "编码-乙" },
        ],
      };
      await expect(agents.spawn(parallelAuthors)).rejects.toThrow(/team:\/\/plan/);
      expect(agents.listAgents({ sessionId: freeSess.id })).toHaveLength(0);

      await expect(
        teamMode.setPlan(freeSess.id, {
          version: 1,
          shape: otherShape,
          goal: { title: "Deviate without reason" },
          threads: [],
        }),
      ).rejects.toThrow(/deviationReason/);

      const accepted = await teamMode.setPlan(freeSess.id, {
        version: 1,
        shape: otherShape,
        slices: 2,
        verifiers: 1,
        deviationReason: "模块紧耦合，改用该形态更稳妥",
        goal: { title: "Deviate with reason" },
        threads: [],
      });
      expect(accepted.plan?.shape).toBe(otherShape);
      expect(accepted.plan?.deviationReason).toContain("紧耦合");
      expect((await agents.spawn(parallelAuthors)).agents).toHaveLength(2);

      // 3. Dispatching a task auto-appends public brief to team://plan
      await agents.spawn({
        parentSessionId: freeSess.id,
        tasks: [{ task: "Implement feature X with tests", agent: "task", name: "实现-功能" }],
      });
      await new Promise((r) => setTimeout(r, 30));
      const planAfterSpawn = teamMode.getPlanView(freeSess.id);
      expect(planAfterSpawn.plan?.briefs?.length).toBe(3);
      expect(planAfterSpawn.plan?.briefs?.[2]?.agent).toBe("实现-功能");
      expect(planAfterSpawn.plan?.briefs?.[2]?.brief).toContain("Implement feature X");

      await agents.dispose();
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
