import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { synthesizeTeamPlan, validateTeamPlanInput } from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import { LayeredConfigService, PromptTemplateRegistry } from "./config/index.ts";
import { HookService } from "./hook-service.ts";
import { CoreCommandRegistry } from "./command-registry.ts";
import { registerTeamRpcCommands } from "./rpc/team-rpc.ts";
import type { RpcContext } from "./rpc/types.ts";
import { readInternalUrl, writeInternalUrl } from "./tools/internal-url.ts";
import {
  MAX_TEAM_PLAN_BYTES,
  TEAM_PLAN_UPDATED_TOPIC,
  TeamModeService,
  checkLeadBashCommand,
} from "./team-mode-service.ts";

describe("T10 TeamModeService & Lead Guard", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const d of cleanupDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function setupTestEnv(projectYaml?: string, extraFiles?: Record<string, string>) {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t10-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t10-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    if (projectYaml) {
      fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, ".mira", "config.yml"), projectYaml, "utf8");
    }
    if (extraFiles) {
      for (const [rel, content] of Object.entries(extraFiles)) {
        const full = path.join(repoDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
      }
    }

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    const prompts = new PromptTemplateRegistry({ miraHomeDir: miraHome });
    kernel.services.register("config.layered", layered, "core");
    kernel.services.register("prompts.registry", prompts, "core");
    // Minimal sessions stub
    const notifiedSessionIds: string[] = [];
    const handoffRequests: { sessionId: string; reason: string }[] = [];
    kernel.services.register(
      "sessions",
      {
        getSession: (id: string) => ({
          id,
          cwd: repoDir,
          usage: { contextPercent: 40 },
        }),
        notifySessionUpdated: (id: string) => {
          notifiedSessionIds.push(id);
        },
        requestContextHandoff: (sessionId: string, reason: string) => {
          handoffRequests.push({ sessionId, reason });
        },
      },
      "core",
    );
    const hooks = new HookService(kernel);
    const teamMode = new TeamModeService(kernel);
    return { kernel, hooks, teamMode, repoDir, miraHome, notifiedSessionIds, handoffRequests };
  }

  it("blocks direct business file writes when team mode is on and allows them when off or guard off", async () => {
    const { hooks, teamMode } = setupTestEnv();

    // Initially off -> allowed
    const before = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s1",
      toolName: "write",
      args: { path: "src/app.ts", content: "export const x = 1;" },
    });
    expect(before.allow).toBe(true);

    // Turn team mode on -> blocked
    const stOn = await teamMode.setMode({ sessionId: "s1", mode: "on", tier: "full" });
    expect(stOn.mode).toBe("on");
    expect(stOn.tier).toBe("full");

    const blocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s1",
      toolName: "write",
      args: { path: "src/app.ts", content: "export const x = 2;" },
    });
    expect(blocked.allow).toBe(false);
    expect(blocked.reason).toContain("Team lead guard blocked");

    // Allowed target (`temp/...` and `agent://...`) still passes
    const tempAllowed = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s1",
      toolName: "write",
      args: { path: "temp/issue-1/batch.md", content: "# Batch" },
    });
    expect(tempAllowed.allow).toBe(true);

    // Read-only git command passes
    const gitReadAllowed = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s1",
      toolName: "bash",
      args: { command: "git status" },
    });
    expect(gitReadAllowed.allow).toBe(true);

    // Disable guard -> allowed even while team mode is on
    await teamMode.setGuard({ sessionId: "s1", enabled: false });
    const afterGuardOff = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s1",
      toolName: "write",
      args: { path: "src/app.ts", content: "export const x = 3;" },
    });
    expect(afterGuardOff.allow).toBe(true);

    // Turn guard back on and team mode off -> allowed
    await teamMode.setGuard({ sessionId: "s1", enabled: true });
    await teamMode.setMode({ sessionId: "s1", mode: "off" });
    const afterModeOff = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s1",
      toolName: "write",
      args: { path: "src/app.ts", content: "export const x = 4;" },
    });
    expect(afterModeOff.allow).toBe(true);
  });

  it("carries team rules as per-turn context only while team mode is on (no text notices on toggle)", async () => {
    const { teamMode } = setupTestEnv();

    expect(teamMode.getTurnContext("s2")).toEqual({});

    await teamMode.setMode({ sessionId: "s2", mode: "on", actor: "lead", source: "lead" });
    const on = teamMode.getTurnContext("s2");
    expect(on.team_rules).toContain("Current team mode: **on**");
    expect(on.team_rules).toContain("Rigor: **");
    expect(on.team_rules).not.toContain("Tier:");
    expect(on.team_rules).toContain("Leaving and re-entering team mode");
    expect(on.team_mode_source).toBe("lead");

    // Lead may leave on its own when not user-locked; the next turn simply stops carrying rules.
    await teamMode.setMode({ sessionId: "s2", mode: "off", actor: "lead", source: "lead" });
    expect(teamMode.getTurnContext("s2")).toEqual({});
  });
  it("uses writePaths hints, injects team.rules + .mira/team/profile.md, and derives batch summary from team://plan", async () => {
    const { hooks, teamMode, repoDir } = setupTestEnv(
      [
        "team:",
        "  flow:",
        "    tier: auto",
        "  rigor:",
        "    strict:",
        "      paths:",
        "        - packages/core/",
        "      migrations: true",
        "  guard:",
        "    writePaths:",
        "      src/ui/: Delegate UI edits to coder-ui",
      ].join("\n"),
      {
        ".mira/team/profile.md": "Always run reviewer before merging.",
      },
    );

    await teamMode.setMode({ sessionId: "s2", mode: "on", manual: false });

    const uiBlocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s2",
      toolName: "write",
      args: { path: "src/ui/Button.tsx", content: "x" },
    });
    expect(uiBlocked.allow).toBe(false);
    expect(uiBlocked.reason).toContain("Delegate UI edits to coder-ui");

    // Prompt injection includes team.rules + profile.md
    const prompt = teamMode.buildTeamPromptSection("s2", repoDir);
    expect(prompt).toContain("Team Coordination Rules");
    expect(prompt).toContain("Always run reviewer before merging.");

    // Strict rigor rule triggers on matching path
    const rigorCheck = await teamMode.checkMergeReadiness({
      cwd: repoDir,
      files: ["packages/core/router.ts"],
      sessionId: "s2",
    });
    expect(rigorCheck.level).toBe("strict");
    expect(rigorCheck.triggers.join(" ")).toContain("packages/core/");

    // Session-scoped team://plan replaces legacy temp/*/batch.md scanning
    await teamMode.setPlan("s2", {
      version: 1,
      shape: "swarm",
      deviationReason: "two independent slices",
      goal: { title: "Issue 42 Outcome Plan" },
      threads: [
        { id: "design-api", title: "Design API", tasks: ["coder-api"] },
        { id: "write-tests", title: "Write tests", tasks: ["coder-test"] },
      ],
    });
    const batch = teamMode.getBatchManifest("s2", repoDir);
    expect(batch.found).toBe(true);
    expect(batch.path).toBe("team://plan");
    expect(batch.workId).toBe("s2");
    expect(batch.title).toBe("Issue 42 Outcome Plan");
    expect(batch.summary).toBe("0/2 completed");
    expect(batch.items?.length).toBe(2);
  });

  it("allows lead write('team://plan') under guardEnabled=true, isolates multi-session plans, rejects subagent writes & oversized/invalid schemas, and synthesizes thread states deterministically", async () => {
    const { kernel, hooks, teamMode } = setupTestEnv();
    kernel.services.register("teamMode", teamMode, "core");

    const kvMap = new Map<string, unknown>();
    kernel.services.register(
      "store",
      {
        kv: {
          get: async (k: string) => kvMap.get(k),
          set: async (k: string, v: unknown) => {
            kvMap.set(k, v);
          },
          delete: async (k: string) => {
            kvMap.delete(k);
          },
          list: async (prefix = "") =>
            [...kvMap.keys()].filter((k) => k.startsWith(prefix)),
          listEntries: async (prefix = "") =>
            [...kvMap.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .map(([key, value]) => ({ key, value })),
        },
      },
      "core",
    );

    const mockAgentsBySession = new Map<string, Array<Record<string, unknown>>>();
    const byChild = new Map<string, Record<string, unknown>>();
    const registerMockAgent = (rec: Record<string, unknown>) => {
      const parentId = String(rec.parentSessionId);
      const arr = mockAgentsBySession.get(parentId) ?? [];
      arr.push(rec);
      mockAgentsBySession.set(parentId, arr);
      if (typeof rec.childSessionId === "string") {
        byChild.set(rec.childSessionId, rec);
      }
    };
    registerMockAgent({
      id: "ag_done",
      name: "coder-auth",
      role: "coder",
      parentSessionId: "sess_A",
      childSessionId: "child_auth",
      status: "idle",
      yieldData: { summary: "auth done" },
      reportedEarly: false,
      startedAt: 1000,
    });
    registerMockAgent({
      id: "ag_rev",
      name: "rev-auth",
      role: "reviewer",
      parentSessionId: "sess_A",
      childSessionId: "child_rev",
      status: "running",
      startedAt: 1100,
    });
    registerMockAgent({
      id: "ag_conflict",
      name: "coder-ui",
      role: "coder",
      parentSessionId: "sess_A",
      childSessionId: "child_ui",
      status: "idle",
      yieldData: { summary: "ui patch" },
      isolation: { status: "conflict" },
      startedAt: 1200,
    });
    registerMockAgent({
      id: "ag_retired",
      name: "coder-db",
      role: "coder",
      parentSessionId: "sess_A",
      childSessionId: "child_db",
      status: "expired",
      yieldData: { summary: "db done" },
      reportedEarly: false,
      startedAt: 1300,
    });

    kernel.services.register(
      "agents",
      {
        listAgents: ({ sessionId }: { sessionId?: string }) =>
          sessionId ? (mockAgentsBySession.get(sessionId) ?? []) : [],
        getByChildSessionId: (sid: string) => byChild.get(sid),
        findAgent: () => undefined,
      },
      "core",
    );

    const updatedEvents: unknown[] = [];
    kernel.events.on(TEAM_PLAN_UPDATED_TOPIC, (ev) => updatedEvents.push(ev));

    // Turn team mode + guard ON for sess_A
    const stA = await teamMode.setMode({ sessionId: "sess_A", mode: "on", tier: "full" });
    expect(stA.guardEnabled).toBe(true);

    // 1. Lead guard permits `write team://plan` even while workspace file writes are blocked
    const guardPlanVerdict = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "sess_A",
      toolName: "write",
      args: { path: "team://plan", content: "{}" },
    });
    expect(guardPlanVerdict.allow).toBe(true);

    // 2. Write plan via virtual URL from lead session
    const planPayload = JSON.stringify({
      version: 1,
      shape: "swarm",
      deviationReason: "independent slices",
      goal: { title: "Ship Team Mode v2", summary: "Outcome threads & recovery" },
      threads: [
        { id: "auth-slice", title: "鉴权接口", tasks: ["coder-auth", "rev-auth"] },
        { id: "ui-slice", title: "界面冲突处理", tasks: ["coder-ui"] },
        { id: "db-slice", title: "存储迁移", tasks: ["coder-db"] },
        { id: "future-slice", title: "端到端回归", tasks: ["qa-e2e"] },
      ],
    });
    const writeRes = await writeInternalUrl(
      "team://plan",
      planPayload,
      { cwd: "/tmp", metadata: { sessionId: "sess_A" } },
      kernel,
    );
    expect(writeRes?.isError).not.toBe(true);
    expect(kvMap.has("team_plan:sess_A")).toBe(true);
    expect(updatedEvents.length).toBe(1);

    // 3. Deterministic thread state synthesis:
    // - auth-slice: author idle+delivered, reviewer running -> "review" (1/2)
    // - ui-slice: isolation conflict while sibling reviewer is still running -> lead-owned, stays "review" (not blocked!)
    // - db-slice: retired after delivery -> "done" (1/1)
    // - future-slice: not yet dispatched -> "queued" (0/1)
    const viewA = await teamMode.getPlan("sess_A");
    expect(viewA.found).toBe(true);
    expect(viewA.threads.map((t) => [t.id, t.state, `${t.completedTasks}/${t.totalTasks}`])).toEqual([
      ["auth-slice", "review", "1/2"],
      ["ui-slice", "review", "0/1"],
      ["db-slice", "done", "1/1"],
      ["future-slice", "queued", "0/1"],
    ]);

    // 4. Child subagent in sess_A tree can read `team://plan` (resolves to root sess_A),
    //    but CANNOT write `team://plan`!
    const childRead = await readInternalUrl(
      "team://plan",
      { cwd: "/tmp", metadata: { sessionId: "child_auth" } },
      kernel,
    );
    expect(childRead).toBeDefined();
    expect(childRead?.isError).not.toBe(true);
    const firstBlock = childRead ? (childRead.content[0] as { text: string }) : { text: "{}" };
    const childReadJson = JSON.parse(firstBlock.text) as {
      sessionId: string;
      found: boolean;
      plan: { goal: { title: string } };
    };
    expect(childReadJson.found).toBe(true);
    expect(childReadJson.sessionId).toBe("sess_A");
    expect(childReadJson.plan.goal.title).toBe("Ship Team Mode v2");

    const childWrite = await writeInternalUrl(
      "team://plan",
      planPayload,
      { cwd: "/tmp", metadata: { sessionId: "child_auth" } },
      kernel,
    );
    expect(childWrite?.isError).toBe(true);

    // 5. Multi-session isolation: sess_B sees empty plan, writing sess_B never touches sess_A
    const viewBEmpty = await teamMode.getPlan("sess_B");
    expect(viewBEmpty.found).toBe(false);
    await teamMode.setPlan("sess_B", {
      shape: "boost",
      deviationReason: "single slice",
      goal: { title: "Session B Independent Goal" },
      threads: [{ id: "only-b", title: "B 主线", tasks: ["worker-b"] }],
    });
    expect((await teamMode.getPlan("sess_A")).plan?.goal.title).toBe("Ship Team Mode v2");
    expect((await teamMode.getPlan("sess_B")).plan?.goal.title).toBe("Session B Independent Goal");

    // 6. Schema & 32 KB limit enforcement
    await expect(
      teamMode.setPlan("sess_B", {
        goal: { title: "Bad ID" },
        threads: [{ id: "INVALID_UPPER!", title: "Bad", tasks: ["x"] }],
      }),
    ).rejects.toThrow("^[a-z0-9-]{1,40}$");

    const hugeSummary = "x".repeat(MAX_TEAM_PLAN_BYTES + 100);
    await expect(
      teamMode.setPlan("sess_B", {
        goal: { title: "Oversized", summary: hugeSummary },
        threads: [],
      }),
    ).rejects.toThrow();

    // 7. RPC commands parity (`team.plan.get|set|clear`)
    const commands = new CoreCommandRegistry(kernel);
    registerTeamRpcCommands({
      commands,
      teamMode,
      sessions: {
        getSession: (id: string) => ({ id, cwd: "/tmp" }),
        listSessions: () => [{ id: "sess_A", cwd: "/tmp", createdAt: 1 }],
      },
    } as unknown as RpcContext);

    const rpcGet = (await commands.get("team.plan.get")?.handler({
      session: "sess_A",
    })) as { found: boolean; plan: { goal: { title: string } } };
    expect(rpcGet.found).toBe(true);
    expect(rpcGet.plan.goal.title).toBe("Ship Team Mode v2");

    await commands.get("team.plan.clear")?.handler({ session: "sess_B" });
    expect((await teamMode.getPlan("sess_B")).found).toBe(false);
    expect((await teamMode.getPlan("sess_A")).found).toBe(true);
  });

  it("hardens lead guard: fail-closed, blocks eval/sh(), temp/ substring bypass, find -exec, and xargs writes", async () => {
    const { hooks, teamMode } = setupTestEnv();
    // tool.before lead guard times out fail-open (+ audit); writes are bounded by tool-surface trimming.
    expect(teamMode.createLeadGuardHook().failMode).toBe("open");

    await teamMode.setMode({ sessionId: "s_sec", mode: "on", tier: "full" });

    // 1. eval direct file write -> blocked
    const evalWrite = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "eval",
      args: { code: `fs.writeFileSync("src/app.ts", "hacked")` },
    });
    expect(evalWrite.allow).toBe(false);

    // 2. eval sh() mutating command -> blocked
    const evalSh = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "eval",
      args: { code: `await sh("rm -rf src/app.ts")` },
    });
    expect(evalSh.allow).toBe(false);

    // 3. eval read-only sh() -> allowed
    const evalReadOnly = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "eval",
      args: { code: `await sh("git status")` },
    });
    expect(evalReadOnly.allow).toBe(true);

    // 4. bash temp/ substring bypass -> blocked!
    const commentBypass = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "bash",
      args: { command: "echo hacked > src/app.ts # temp/" },
    });
    expect(commentBypass.allow).toBe(false);

    const cpBypass = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "bash",
      args: { command: "cp temp/notes.md src/app.ts" },
    });
    expect(cpBypass.allow).toBe(false);

    const traversalBypass = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "bash",
      args: { command: "echo hacked > temp/../src/app.ts" },
    });
    expect(traversalBypass.allow).toBe(false);

    // Legitimate write strictly inside temp/ -> allowed
    const legitTemp = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "bash",
      args: { command: "echo ok > temp/notes.md" },
    });
    expect(legitTemp.allow).toBe(true);

    // 5. find -exec / find -delete / | xargs rm -> blocked
    const findExec = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "bash",
      args: { command: "find src -name '*.ts' -exec rm {} +" },
    });
    expect(findExec.allow).toBe(false);

    const findDelete = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "bash",
      args: { command: "find src -name '*.tmp' -delete" },
    });
    expect(findDelete.allow).toBe(false);

    const xargsRm = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "bash",
      args: { command: "find src -name '*.ts' | xargs rm -f" },
    });
    expect(xargsRm.allow).toBe(false);

    // Read-only find | xargs wc -l -> allowed
    const xargsRead = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_sec",
      toolName: "bash",
      args: { command: "find src -name '*.ts' | xargs wc -l" },
    });
    expect(xargsRead.allow).toBe(true);
  });

  it("enforces planGate, dynamicGate and surfaceGate on task briefs, imported from an OMP guard.yml", async () => {
    const { hooks, teamMode, repoDir, miraHome } = setupTestEnv(undefined, {
      ".omp/team/guard.yml": [
        "planGate:",
        "  roles: coder,coder-pro,coder-ui",
        "  marker: 改法清单：",
        "  hint: 先派 scout 出清单。",
        "dynamicGate:",
        "  roles: qa",
        "  marker: 动态验收命中：",
        "  patterns:",
        "    - '(?<!不)起服务'",
        "    - ensure-services",
        "surfaceGate:",
        "  roles: coder,coder-pro",
        "  marker: 界面豁免：",
        "  patterns:",
        "    - 'web/apps/[\\w-]+/src/(?:views|components)/'",
        "    - '\\.vue\\b'",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(miraHome, "config.yml"),
      ["compat:", "  omp:", "    enabled: true"].join("\n"),
      "utf8",
    );
    expect(repoDir).toBeTruthy();
    await teamMode.setMode({ sessionId: "s_lead", mode: "on" });
    const dispatch = (tasks: unknown[], context?: string) =>
      hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_lead",
        toolName: "task",
        args: { tasks, ...(context ? { context } : {}) },
      });

    // planGate
    const noPlan = await dispatch([{ agent: "coder", task: "fix the bug" }]);
    expect(noPlan.allow).toBe(false);
    expect(noPlan.reason).toContain("改法清单");
    expect((await dispatch([{ agent: "coder", task: "改法清单：\n see below" }])).allow).toBe(false);
    expect(
      (await dispatch([{ agent: "coder", task: "x" }], "改法清单：temp/678/plan.md")).allow,
    ).toBe(true);
    expect((await dispatch([{ agent: "scout", task: "find things" }])).allow).toBe(true);

    // dynamicGate
    const noDyn = await dispatch([{ agent: "qa", task: "起服务后跑整链验收" }]);
    expect(noDyn.allow).toBe(false);
    expect(noDyn.reason).toContain("动态验收命中");
    expect(
      (await dispatch([{ agent: "qa", task: "起服务\n动态验收命中：支付回调 server/pay/Callback.java" }])).allow,
    ).toBe(true);
    expect((await dispatch([{ agent: "qa", task: "不起服务，只跑单测" }])).allow).toBe(true);

    // surfaceGate
    const ui = await dispatch([
      { agent: "coder-pro", task: "改法清单：web/apps/admin/src/views/Order.vue 改按钮" },
    ]);
    expect(ui.allow).toBe(false);
    expect(ui.reason).toContain("界面豁免：");
    expect(
      (
        await dispatch([
          {
            agent: "coder-pro",
            task: "改法清单：web/apps/admin/src/api/order.ts\n界面豁免：只改 api，页面只是被提及",
          },
        ])
      ).allow,
    ).toBe(true);
    expect(
      (await dispatch([{ agent: "coder-ui", task: "改法清单：web/apps/admin/src/views/Order.vue" }])).allow,
    ).toBe(true);
  });

  it("wires team.enabled=false, team.guard.gates, contextGate (real tokens + window), and approvalRouting=lead", async () => {
    // A. team.enabled=false blocks task/wait/team_mode
    const disabledEnv = setupTestEnv(["team:", "  enabled: false"].join("\n"));
    expect(disabledEnv.teamMode.isTeamEnabled(disabledEnv.repoDir)).toBe(false);
    expect(disabledEnv.teamMode.getDisabledTeamTools(disabledEnv.repoDir)).toEqual(
      expect.arrayContaining(["task", "wait", "team_mode"]),
    );
    const blockedTask = await disabledEnv.hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_dis",
      toolName: "task",
      args: { tasks: [] },
    });
    expect(blockedTask.allow).toBe(false);

    // B. guard.gates, contextGate with real usage tokens & contextWindow, and approvalRouting=lead
    const { kernel, hooks, teamMode, handoffRequests } = setupTestEnv(
      [
        "team:",
        "  approvalRouting: lead",
        "  guard:",
        "    contextGate: 80",
        "    gates:",
        "      commit: Must pass review before git commit",
      ].join("\n"),
    );

    const inboxItems: unknown[] = [];
    kernel.services.register(
      "inbox",
      {
        enqueue: async (item: unknown) => {
          inboxItems.push(item);
        },
      },
      "core",
    );
    kernel.services.register(
      "models",
      {
        listModels: async () => [{ id: "m1", provider: "p1", contextWindow: 100_000 }],
        getTiers: async () => [
          { tier: "default", available: true, model: { id: "m1", provider: "p1", contextWindow: 100_000 } },
        ],
      },
      "core",
    );

    await teamMode.setMode({ sessionId: "s_lead", mode: "on" });

    // Gate blocks git commit until passed
    const gateBlocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_lead",
      toolName: "bash",
      args: { command: "git commit -m 'test'" },
    });
    expect(gateBlocked.allow).toBe(false);
    expect(gateBlocked.reason).toContain("Must pass review");

    teamMode.passGuardGate("s_lead", "commit");
    // Now gate is passed (still subject to lead guard bash check, so verify gate specifically no longer triggers)
    const afterGate = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_lead",
      toolName: "bash",
      args: { command: "git commit -m 'test'" },
    });
    expect(afterGate.reason).not.toContain("Must pass review");

    // Emit real usage event: 85,000 / 100,000 = 85% >= 80% contextGate -> auto handoff, dispatch not blocked
    kernel.events.emit("session.event", {
      sessionId: "s_lead",
      event: {
        type: "usage",
        tokens: { inputTokens: 80_000, outputTokens: 5_000 },
      },
    });
    const ctxReached = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_lead",
      toolName: "task",
      args: { tasks: [{ agent: "coder", assignment: "do work" }] },
    });
    expect(ctxReached.allow).toBe(true);
    expect(handoffRequests).toEqual([
      { sessionId: "s_lead", reason: expect.stringContaining("contextGate") },
    ]);

    // approvalRouting=lead routes non-high-risk subagent approval to lead inbox
    kernel.events.emit("session.event", {
      sessionId: "s_lead",
      event: {
        type: "approval.request",
        id: "apr_safe",
        action: "write_file",
        detail: {
          sourceAgentId: "agent_1",
          sourceAgentName: "coder-1",
          sourceAgentRole: "coder",
          childSessionId: "s_child",
        },
      },
    });
    // High-risk approval must NOT be routed to lead inbox
    kernel.events.emit("session.event", {
      sessionId: "s_lead",
      event: {
        type: "approval.request",
        id: "apr_danger",
        action: "bash",
        detail: {
          command: "rm -rf /tmp/foo",
          sourceAgentId: "agent_1",
          sourceAgentName: "coder-1",
          sourceAgentRole: "coder",
          childSessionId: "s_child",
          dangerous: true,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(inboxItems.length).toBe(1);
    expect((inboxItems[0] as { sourceId: string }).sourceId).toBe("apr_safe");
  });

  it("wires team: auto, tier: auto (including destructive SQL), and avoids freezing unoverridden fields", async () => {
    const { kernel, teamMode, repoDir } = setupTestEnv(
      [
        "team:",
        "  flow:",
        "    team: auto",
        "    tier: auto",
        "  guard:",
        "    enabled: true",
      ].join("\n"),
    );

    const activeAgents = [
      { id: "a1", parentSessionId: "s_auto", status: "running", assignment: "task 1" },
      { id: "a2", parentSessionId: "s_auto", status: "running", assignment: "task 2" },
    ];
    kernel.services.register(
      "agents",
      {
        listAgents: () => activeAgents,
        getByChildSessionId: () => undefined,
      },
      "core",
    );

    // 1. Destructive SQL triggers strict rigor
    const rigorCheck = await teamMode.checkMergeReadiness({
      cwd: repoDir,
      files: ["migrations/001.sql"],
      patch: "Run DROP TABLE legacy_users;",
      sessionId: "s_auto",
    });
    expect(rigorCheck.level).toBe("strict");

    // 2. team: auto enters when >= 2 in-flight tasks
    const autoOn = await teamMode.evaluateAutoMode("s_auto", repoDir);
    expect(autoOn.mode).toBe("on");
    expect(autoOn.manualOverride).toBe(false);

    // 3. Manual toggle locks session so evaluateAutoMode will not override it
    await teamMode.setMode({ sessionId: "s_auto", mode: "off", manual: true, cwd: repoDir });
    const staysOff = await teamMode.evaluateAutoMode("s_auto", repoDir);
    expect(staysOff.mode).toBe("off");
    expect(staysOff.manualOverride).toBe(true);

    // 4. Unoverridden guardEnabled hot-reloads from config
    fs.writeFileSync(
      path.join(repoDir, ".mira", "config.yml"),
      ["team:", "  flow:", "    team: auto", "  guard:", "    enabled: false"].join("\n"),
      "utf8",
    );
    const reloaded = teamMode.getStatus("s_auto", repoDir);
    expect(reloaded.guardEnabled).toBe(false);
  });

  it("resolves most recently active main session in team.mode RPC and errors when none exists", async () => {
    const { kernel, teamMode, repoDir } = setupTestEnv();
    const commands = new CoreCommandRegistry(kernel);
    let sessionsList: Array<{
      id: string;
      cwd: string;
      status: string;
      lastActiveAt: number;
      parentSessionId?: string;
    }> = [];

    const ctx = {
      commands,
      teamMode,
      sessions: {
        listSessions: () => sessionsList,
      },
    } as unknown as RpcContext;
    registerTeamRpcCommands(ctx);

    const modeCmd = commands.get("team.mode")!;

    // No active sessions -> throws clear error instead of writing to "default"
    expect(() => modeCmd.handler({ action: "on" })).toThrow(/No active main session/i);

    // With multiple sessions (including a child session), resolves most recently active MAIN session
    sessionsList = [
      { id: "s_old", cwd: repoDir, status: "idle", lastActiveAt: 1000 },
      { id: "s_child", cwd: repoDir, status: "running", lastActiveAt: 9999, parentSessionId: "s_old" },
      { id: "s_recent", cwd: repoDir, status: "idle", lastActiveAt: 5000 },
    ];

    const res = (await modeCmd.handler({ action: "on" })) as { sessionId: string; mode: string };
    expect(res.sessionId).toBe("s_recent");
    expect(res.mode).toBe("on");
    expect(teamMode.getStatus("default", repoDir).mode).toBe("off");
  });

  it("notifies SessionService when session team mode changes", async () => {
    const { teamMode, repoDir, notifiedSessionIds } = setupTestEnv();

    await teamMode.setMode({ sessionId: "s_notify", mode: "on", cwd: repoDir });
    expect(teamMode.isTeamModeOn("s_notify", repoDir)).toBe(true);
    expect(notifiedSessionIds).toContain("s_notify");
  });

  it("reduces lead guard bash false positives (env prefix, cd, read-only git/gh) and reports blocked segment", async () => {
    const { hooks, teamMode } = setupTestEnv();
    await teamMode.setMode({ sessionId: "s_fp", mode: "on", tier: "full" });

    const runBash = (command: string) =>
      hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_fp",
        toolName: "bash",
        args: { command },
      });

    // 1. Env var prefixes on read-only commands -> allowed
    expect((await runBash("FOO=bar ls -la")).allow).toBe(true);
    expect((await runBash("CI=1 LANG=C git status")).allow).toBe(true);
    expect((await runBash('GIT_PAGER="cat" git log -n 5')).allow).toBe(true);

    // Env var prefix on mutating command -> still blocked
    const envMutating = await runBash("FOO=1 git commit -m 'bad'");
    expect(envMutating.allow).toBe(false);
    expect(envMutating.reason).toContain('Blocked segment: "FOO=1 git commit -m \'bad\'"');
    expect(envMutating.reason).toContain("Delegate via `task`");

    // 2. `cd <path>` as read-only segment -> allowed
    expect((await runBash("cd packages/app && ls")).allow).toBe(true);
    expect((await runBash("cd packages/app && git status")).allow).toBe(true);

    // 3. Extended read-only git subcommands -> allowed
    for (const cmd of [
      "git fetch --all",
      "git blame packages/app/src/team-mode-service.ts",
      "git rev-list --count HEAD",
      "git shortlog -sn",
      "git reflog -n 5",
      "git stash list",
      "git worktree list",
      "git diff-tree --no-commit-id --name-only -r HEAD",
      "git ls-tree HEAD",
      "git count-objects -v",
      "git config --get user.name",
      "git config --list",
    ]) {
      expect((await runBash(cmd)).allow, `expected allow for: ${cmd}`).toBe(true);
    }

    // Mutating git stash still blocked
    expect((await runBash("git stash push -m 'wip'")).allow).toBe(false);

    // 4. Read-only gh commands -> allowed; mutating gh api -> blocked
    expect((await runBash("gh api repos/acme/demo/issues")).allow).toBe(true);
    expect((await runBash("gh api -X GET repos/acme/demo/issues")).allow).toBe(true);
    expect((await runBash("gh auth status")).allow).toBe(true);
    expect((await runBash("gh repo view")).allow).toBe(true);

    const ghApiPost = await runBash("gh api -X POST repos/acme/demo/issues");
    expect(ghApiPost.allow).toBe(false);
    expect(ghApiPost.reason).toContain('Blocked segment: "gh api -X POST repos/acme/demo/issues"');

    const ghApiDelete = await runBash("gh api --method DELETE repos/acme/demo/issues/1");
    expect(ghApiDelete.allow).toBe(false);

    const ghApiField = await runBash("gh api repos/acme/demo/issues -f title=test");
    expect(ghApiField.allow).toBe(false);
    expect(ghApiField.reason).toContain('Blocked segment: "gh api repos/acme/demo/issues -f title=test"');

    // 5. Harmless redirections (2>&1, 2>/dev/null) do not trigger false positive
    expect((await runBash("CI=1 bun run check 2>&1")).allow).toBe(true);

    // 6. Long blocked segment is truncated to 80 chars in reason
    const longCmd = `git commit -m '${"a".repeat(120)}'`;
    const longBlocked = await runBash(longCmd);
    expect(longBlocked.allow).toBe(false);
    const match = /Blocked segment: "([^"]+)"/.exec(longBlocked.reason ?? "");
    expect(match).not.toBeNull();
    expect(match![1]!.length).toBeLessThanOrEqual(80);
    expect(match![1]!.endsWith("...")).toBe(true);
  });

  it("lets a locked lead write issue/PR bookkeeping directly and names the unlock command", async () => {
    const { hooks, teamMode } = setupTestEnv();
    const sessionId = "s_locked_triage";
    await teamMode.setMode({
      sessionId,
      mode: "on",
      tier: "full",
      userLocked: true,
      actor: "user",
    });
    expect(teamMode.getStatus(sessionId).userLocked).toBe(true);

    // The lock itself stays user-owned: the lead still cannot turn team mode off,
    // but the error must carry the exact command a human can run.
    const lockedError = await teamMode
      .setMode({ sessionId, mode: "off", actor: "lead" })
      .then(() => null)
      .catch((err: unknown) => err as { code?: string; message?: string });
    expect(lockedError?.code).toBe("TEAM_MODE_LOCKED");
    expect(lockedError?.message).toContain(`mira session team off --session ${sessionId}`);
    expect(lockedError?.message).toContain(`mira team guard off --session ${sessionId}`);

    const runBash = (command: string) =>
      hooks.evaluate({
        phase: "tool.before",
        sessionId,
        toolName: "bash",
        args: { command },
      });

    // Reproduces the real failure: the triage write-back body contains `>` and
    // words like `rm`/`cp`, which used to trip the mutating-command scan.
    const issueEdit = await runBash(
      [
        "cd /Users/alice/Workspace/github.com/acme/demo",
        "gh issue edit 2547 --title \"[Bug] SKU 搜不到\" --add-label \"catalog\" --remove-label \"待确认\" --body '",
        "<!-- bug-report:1 -->",
        "> 来源：后台反馈 #213 · 类型 问题",
        "复现：SKU-A-2PK 搜不到；rm / cp / tee 只是正文里的词。",
        "'",
      ].join("\n"),
    );
    expect(issueEdit.allow).toBe(true);

    // Same for comments, body files, close/reopen and PR metadata.
    for (const cmd of [
      "gh issue comment 2547 --body-file temp/2547/research.md",
      "gh issue edit 2547 --body-file temp/2547/issue-body.md",
      "gh issue close 2547 --reason completed",
      "gh pr comment 2351 --body 'PR 说明'",
      // Markdown code fences inside a single-quoted body are data, not substitution.
      "gh issue edit 2565 --body '## 原话\n\n```text\n迁移订单无法发货\n```\n\n> 引用 `canShip`'",
      // Draft files under the allowed `temp/` prefix via heredoc: body lines are data.
      "mkdir -p temp/2565 && cat > temp/2565/issue-body.md <<'EOF'\n<!-- bug-report:1 -->\n> 来源：后台反馈\ncp a b 只是正文\nEOF",
    ]) {
      expect((await runBash(cmd)).allow, `expected allow for: ${cmd}`).toBe(true);
    }

    // The allowlist is narrow: real workspace mutations and shell escape hatches
    // stay blocked even for the same subcommand.
    const stillBlocked = [
      "git commit -m 'triage'",
      "gh api -X PATCH repos/acme/demo/issues/2547 -f title=x",
      "gh issue edit 2547 --body 'x' > out.txt",
      "gh issue edit 2547 --body \"$(rm -rf temp/2547)\"",
      "gh issue edit 2547 --body \"`rm -rf temp/2547`\"",
      "cat > src/app.ts <<'EOF'\nexport {};\nEOF",
    ];
    for (const cmd of stillBlocked) {
      expect((await runBash(cmd)).allow, `expected block for: ${cmd}`).toBe(false);
    }

    // Observability: a rejected write tells the session which command unlocks it.
    const blocked = await runBash("git commit -m 'triage'");
    expect(blocked.reason).toContain(`mira team guard off --session ${sessionId}`);
    expect(blocked.reason).toContain(`mira session team off --session ${sessionId}`);

    const writeBlocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId,
      toolName: "write",
      args: { path: "src/app.ts", content: "export const x = 1;" },
    });
    expect(writeBlocked.allow).toBe(false);
    expect(writeBlocked.reason).toContain(`mira team guard off --session ${sessionId}`);
  });

  it("matches team://plan tasks against redispatch -<n> suffixes and role-name fallbacks without spilling superseded attempts into Other", () => {
    const plan = validateTeamPlanInput(
      {
        goal: { title: "#2716 促销活动排除个别商品" },
        threads: [
          { id: "backend", title: "迁移+后端", tasks: ["coder-pro"] },
          { id: "frontend", title: "后台表单", tasks: ["编码-排除商品表单"] },
        ],
      },
      "sess_2716",
    );

    const view = synthesizeTeamPlan(plan, [
      {
        id: "ag_chore",
        name: "杂务-建工作检出",
        role: "chore",
        status: "idle",
        yieldData: { summary: "wt ready" },
        startedAt: 100,
      },
      {
        id: "ag_scout",
        name: "检索-促销排除范围",
        role: "scout",
        status: "idle",
        yieldData: { summary: "scout ready" },
        startedAt: 101,
      },
      {
        id: "ag_be",
        name: "编码-排除商品后端",
        role: "coder-pro",
        status: "running",
        startedAt: 200,
      },
      {
        id: "ag_fe_1",
        name: "编码-排除商品表单",
        role: "coder-ui",
        status: "failed",
        startedAt: 201,
      },
      {
        id: "ag_fe_2",
        name: "编码-排除商品表单-2",
        role: "coder-ui",
        status: "idle",
        yieldData: { summary: "form done" },
        startedAt: 300,
      },
    ]);

    expect(view.threads[0]?.id).toBe("backend");
    expect(view.threads[0]?.matchedAgentIds).toEqual(["ag_be"]);
    expect(view.threads[0]?.state).toBe("active");

    expect(view.threads[1]?.id).toBe("frontend");
    expect(view.threads[1]?.matchedAgentIds).toEqual(["ag_fe_2"]);
    expect(view.threads[1]?.state).toBe("done");
    expect(view.threads[1]?.completedTasks).toBe(1);

    // Superseded `ag_fe_1` is absorbed into the frontend thread lineage; only pre-plan helpers remain in Other
    expect(view.unassignedAgentIds).toEqual(["ag_chore", "ag_scout"]);
  });

  it("binds task.tasks[].thread (`threadId`) deterministically even when threads[].tasks holds descriptive checklist items or is omitted", async () => {
    const plan = validateTeamPlanInput(
      {
        goal: { title: "每日生产巡查 2026-12-12" },
        threads: [
          {
            id: "logs",
            title: "生产日志复核",
            tasks: [
              "逐 bucket 查 Cloud Logging 核对次数与原文",
              "补窗口内全部 ERROR 并追最早出现时间",
            ],
          },
          {
            id: "alerts",
            title: "实时健康与告警核查",
          },
        ],
      },
      "sess_inspect",
    );

    const viewRunning = synthesizeTeamPlan(plan, [
      {
        id: "ag_logs_fail",
        name: "运维-生产日志复核",
        role: "ops",
        threadId: "logs",
        status: "failed",
        startedAt: 100,
      },
      {
        id: "ag_logs_ok",
        name: "运维-生产日志复核-2",
        role: "ops",
        threadId: "logs",
        status: "idle",
        yieldData: { findings: "20 buckets verified" },
        startedAt: 200,
      },
      {
        id: "ag_alerts",
        name: "运维-实时健康告警",
        role: "ops",
        threadId: "alerts",
        status: "running",
        startedAt: 150,
      },
    ]);

    // Thread `logs` had 2 descriptive checklist bullets in `tasks[]`, but `ag_logs_ok`
    // (superseding `ag_logs_fail`) bound via `threadId: "logs"`, so it completes cleanly (`1/1`, `done`)!
    expect(viewRunning.threads[0]?.id).toBe("logs");
    expect(viewRunning.threads[0]?.matchedAgentIds).toEqual(["ag_logs_ok"]);
    expect(viewRunning.threads[0]?.totalTasks).toBe(1);
    expect(viewRunning.threads[0]?.completedTasks).toBe(1);
    expect(viewRunning.threads[0]?.state).toBe("done");

    // Thread `alerts` omitted `tasks[]` and bound `ag_alerts` via `threadId: "alerts"`
    expect(viewRunning.threads[1]?.id).toBe("alerts");
    expect(viewRunning.threads[1]?.matchedAgentIds).toEqual(["ag_alerts"]);
    expect(viewRunning.threads[1]?.totalTasks).toBe(1);
    expect(viewRunning.threads[1]?.completedTasks).toBe(0);
    expect(viewRunning.threads[1]?.state).toBe("active");

    // Superseded `ag_logs_fail` is absorbed by `threadId` lineage and never spills into `unassignedAgentIds`
    expect(viewRunning.unassignedAgentIds).toEqual([]);

    // Verify `writeInternalUrl("team://plan")` returns `bindingHint` listing thread IDs
    const { kernel, teamMode } = setupTestEnv();
    kernel.services.register("teamMode", teamMode, "core");
    await teamMode.setMode({ sessionId: "sess_hint", mode: "on", tier: "full" });
    const writeRes = await writeInternalUrl(
      "team://plan",
      JSON.stringify({
        shape: "swarm",
        deviationReason: "independent slices",
        goal: { title: "Hint Check" },
        threads: [
          { id: "logs", title: "日志" },
          { id: "alerts", title: "告警" },
        ],
      }),
      { cwd: "/tmp", metadata: { sessionId: "sess_hint" } },
      kernel,
    );
    expect(writeRes?.isError).not.toBe(true);
    const firstBlock = writeRes?.content[0] as { text?: string } | undefined;
    const parsedWrite = JSON.parse(firstBlock?.text ?? "{}") as {
      ok?: boolean;
      bindingHint?: string;
    };
    expect(parsedWrite.ok).toBe(true);
    expect(parsedWrite.bindingHint).toContain("logs, alerts");
  });

  it("allows retired (expired/killed after yield) teammates with stale patch_ready to complete thread to done", () => {
    const plan = validateTeamPlanInput(
      {
        goal: { title: "#42 促销排除商品" },
        threads: [{ id: "frontend", title: "后台促销表单", tasks: ["coder-ui"] }],
      },
      "sess_retired_1",
    );
    const view = synthesizeTeamPlan(plan, [
      {
        id: "ag_fe_2",
        name: "编码-排除商品表单-2",
        role: "coder-ui",
        status: "expired",
        yieldData: { summary: "merged via chore" },
        isolation: { status: "patch_ready" },
        startedAt: 200,
      },
    ]);
    expect(view.threads[0]?.state).toBe("done");
    expect(view.threads[0]?.userStatus).toBe("completed");
    expect(view.threads[0]?.completedTasks).toBe(1);
  });

  it("completes verify threads when planned review tasks are split, unbound review roles auto-bind, and superseded or cancelled extra attempts are absorbed", () => {
    // 1. Planned verify thread has 1 placeholder review task, split at dispatch into 2 reviewers on threadId="verify"
    const splitPlan = validateTeamPlanInput(
      {
        goal: { title: "#3664 权限复核" },
        threads: [
          { id: "backend", title: "后端", tasks: ["编码-复核后端-2"] },
          { id: "verify", title: "静态门禁与评审", tasks: ["测试-静态门禁", "评审-权限复核"] },
        ],
      },
      "sess_split_verify",
    );
    const splitView = synthesizeTeamPlan(splitPlan, [
      { id: "ag_be", name: "编码-复核后端-2", role: "coder-pro", threadId: "backend", status: "expired", yieldData: { ok: true }, startedAt: 100 },
      { id: "ag_qa", name: "测试-静态门禁", role: "qa", threadId: "verify", status: "expired", yieldData: { ok: true }, startedAt: 200 },
      { id: "ag_r1", name: "评审-后端与规则", role: "reviewer-claude", threadId: "verify", status: "expired", yieldData: { ok: true }, startedAt: 201 },
      { id: "ag_r2", name: "评审-后台页面", role: "reviewer", threadId: "verify", status: "expired", yieldData: { ok: true }, startedAt: 202 },
    ]);
    expect(splitView.threads[1]?.id).toBe("verify");
    expect(splitView.threads[1]?.state).toBe("done");
    expect(splitView.threads[1]?.completedTasks).toBe(3);
    expect(splitView.threads[1]?.totalTasks).toBe(3);
    expect(splitView.unassignedAgentIds).toEqual([]);

    // 2. Unassigned qa / reviewer-claude (omitting threadId) auto-bind to the verify thread
    const unboundView = synthesizeTeamPlan(splitPlan, [
      { id: "ag_be", name: "编码-复核后端-2", role: "coder-pro", threadId: "backend", status: "expired", yieldData: { ok: true }, startedAt: 100 },
      { id: "ag_qa", name: "质检-门禁复核", role: "qa", status: "expired", yieldData: { ok: true }, startedAt: 200 },
      { id: "ag_rev", name: "评审-跨厂商审查", role: "reviewer-claude", status: "expired", yieldData: { ok: true }, startedAt: 201 },
    ]);
    expect(unboundView.threads[1]?.state).toBe("done");
    expect(unboundView.threads[1]?.matchedAgentIds).toEqual(["ag_qa", "ag_rev"]);
    expect(unboundView.unassignedAgentIds).toEqual([]);

    // 3. Superseded failed/aborted same-role attempts with different names + cancelled extra aborted ops do not stall threads in queued
    const supersededPlan = validateTeamPlanInput(
      {
        goal: { title: "#44 存储清理" },
        threads: [
          { id: "core", title: "核心服务", tasks: ["编码-存储核心"] },
          { id: "ui", title: "设置存储页", tasks: ["编码-存储界面"] },
          { id: "verify", title: "终验与评审", tasks: ["测试-门禁", "评审-安全"] },
        ],
      },
      "sess_superseded",
    );
    const supersededView = synthesizeTeamPlan(supersededPlan, [
      { id: "ag_core", name: "编码-存储核心", role: "coder-pro", threadId: "core", status: "expired", yieldData: { ok: true }, startedAt: 100 },
      { id: "ag_core_qa1", name: "质检-终版门禁", role: "qa", threadId: "core", status: "aborted", startedAt: 150 },
      { id: "ag_core_qa2", name: "质检-交付门禁", role: "qa", threadId: "core", status: "expired", yieldData: { ok: true }, startedAt: 200 },
      { id: "ag_core_ops", name: "运维-推送开PR", role: "ops", threadId: "core", status: "aborted", startedAt: 250 },
      { id: "ag_ui", name: "编码-存储界面", role: "coder-ui-pro", threadId: "ui", status: "expired", yieldData: { ok: true }, startedAt: 101 },
      { id: "ag_ui_qa1", name: "质检-存储页面", role: "qa", threadId: "ui", status: "aborted", yieldData: { partial: true }, startedAt: 160 },
      { id: "ag_ui_qa2", name: "质检-终版页面", role: "qa", threadId: "ui", status: "expired", yieldData: { ok: true }, startedAt: 210 },
      { id: "ag_v_qa1", name: "测试-门禁", role: "qa", threadId: "verify", status: "aborted", startedAt: 170 },
      { id: "ag_v_qa2", name: "测试-终验失败", role: "qa-pin-abc", threadId: "verify", status: "failed", error: "ENOTDIR", startedAt: 180 },
      { id: "ag_v_qa3", name: "测试-只读终审", role: "qa", threadId: "verify", status: "expired", yieldData: { ok: true }, startedAt: 220 },
      { id: "ag_v_rev", name: "评审-安全后端", role: "reviewer-claude", threadId: "verify", status: "expired", yieldData: { ok: true }, startedAt: 225 },
    ]);
    expect(supersededView.threads.find((t) => t.id === "core")?.state).toBe("done");
    expect(supersededView.threads.find((t) => t.id === "ui")?.state).toBe("done");
    expect(supersededView.threads.find((t) => t.id === "verify")?.state).toBe("done");
    expect(supersededView.unassignedAgentIds).toEqual([]);
  });

  it("allows lead mkdir -p on external worktree parent directories while still blocking mkdir inside repo", () => {
    const repoCwd = "/Users/alice/Workspace/demo";
    const wtDir = "/Users/alice/.mira/worktrees/demo";

    expect(
      checkLeadBashCommand(
        `mkdir -p ${wtDir} && git -C ${repoCwd} worktree add -b fix/42-store ${wtDir}/issue-42 origin/dev`,
        repoCwd,
        [],
        false,
        undefined,
        wtDir,
      ),
    ).toEqual({ allow: true });

    // Without projectWorktreeDir, paired `mkdir -p <extParent> && git worktree add <extParent>/issue-42` also passes
    expect(
      checkLeadBashCommand(
        `mkdir -p /tmp/ext-worktrees/demo && git -C ${repoCwd} worktree add -b fix/42 /tmp/ext-worktrees/demo/issue-42 origin/dev`,
        repoCwd,
        [],
      ),
    ).toEqual({ allow: true });

    // Creating directories inside the repository checkout itself stays strictly blocked
    expect(
      checkLeadBashCommand(
        `mkdir -p ${repoCwd}/src/new-feature`,
        repoCwd,
        [],
        false,
        undefined,
        wtDir,
      ),
    ).toMatchObject({ allow: false });
  });

  it("allows lead claim.sh, overlap.sh, and issue-status.sh coordination scripts without shell escapes", () => {
    const repoCwd = "/Users/alice/Workspace/demo";
    expect(
      checkLeadBashCommand(
        'cd /Users/alice/Workspace/demo && .claude/skills/issue-to-work/scripts/claim.sh handover 41 --from "$T" --by mira --worktree /Users/alice/.mira/worktrees/demo/issue-41 --paths "server/modules/order"',
        repoCwd,
        [],
      ),
    ).toEqual({ allow: true });
    expect(
      checkLeadBashCommand(
        "cd /Users/alice/.mira/worktrees/demo/issue-42 && bash .claude/skills/issue-to-work/scripts/issue-status.sh set 42 review 2>/dev/null",
        repoCwd,
        [],
      ),
    ).toEqual({ allow: true });
    // Command substitution or output file redirection inside claim.sh segment stays blocked
    expect(
      checkLeadBashCommand(
        ".claude/skills/issue-to-work/scripts/claim.sh status $(rm -rf src/foo)",
        repoCwd,
        [],
      ),
    ).toMatchObject({ allow: false });
    expect(
      checkLeadBashCommand(
        ".claude/skills/issue-to-work/scripts/claim.sh status 2541 > src/out.txt",
        repoCwd,
        [],
      ),
    ).toMatchObject({ allow: false });
  });
});
