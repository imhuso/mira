import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type { ToolDefinition } from "@mira/tool-api";
import {
  buildCoreToolPolicy,
  extractPlanChangeItems,
  extractPlannedFiles,
  LayeredConfigService,
  PLAN_GUARD_HOOK_ID,
  PlanModeService,
  registerCorePlanModeTools,
  registerCoreTodoTool,
  sanitizeUnifiedLayer,
  SESSION_PLAN_UPDATED_TOPIC,
  SessionService,
  TeamModeService,
  validatePlanStructure,
  type SessionPlanUpdatedPayload,
} from "../src/index.ts";
import { AppError } from "../src/errors.ts";
import { HookService } from "../src/hook-service.ts";
import { MiraConfigStore } from "../src/mira-config.ts";
import { registerPlanRpcCommands } from "../src/rpc/plan-rpc.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";

const VALID_PLAN_MD = `# 方案

## 目标
实现会话计划模式。

## 现状证据
- \`packages/app/src/session-service.ts:3195\` 已有 \`filterToolsForSession\` 裁剪工具面。

## 改动清单
- 新增 PlanModeService 状态机与持久化
- 在 filterToolsForSession 增加计划模式裁剪
- 新增 plan_write / enter_plan_mode / exit_plan_mode 工具

## 风险
- 工具刷新时机若遗漏会导致写工具残留。

## 验证步骤
- 运行 \`bun run test\` 验证单测通过。

## 待决问题
- 无。
`;

const tempDirs: string[] = [];
const prevMiraHome = process.env.MIRA_HOME;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevMiraHome === undefined) {
    delete process.env.MIRA_HOME;
  } else {
    process.env.MIRA_HOME = prevMiraHome;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTestEnv(options?: {
  readonly globalYaml?: string;
  readonly projectYaml?: string;
  readonly unattendedActive?: boolean;
}) {
  const miraHome = makeTempDir("mira-plan-home-");
  const repoDir = makeTempDir("mira-plan-repo-");
  process.env.MIRA_HOME = miraHome;

  if (options?.globalYaml) {
    fs.writeFileSync(path.join(miraHome, "config.yml"), options.globalYaml, "utf8");
  }
  if (options?.projectYaml) {
    fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".mira", "config.yml"),
      options.projectYaml,
      "utf8",
    );
  }

  const kernel = createKernel();
  const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
  kernel.services.register("mira.config.store", configStore, "core");

  const configService = new LayeredConfigService({
    globalConfigPath: path.join(miraHome, "config.yml"),
    miraHomeDir: miraHome,
  });
  kernel.services.register("config.layered", configService, "core");

  const hooks = new HookService(kernel);
  kernel.services.register("hooks", hooks, "core");

  const todos = registerCoreTodoTool(kernel);
  registerCorePlanModeTools(kernel);

  const ledgerEntries: Array<Record<string, unknown>> = [];
  if (options?.unattendedActive) {
    kernel.services.register(
      "unattended",
      {
        isActiveForSession: () => true,
        logEntry: async (entry: Record<string, unknown>) => {
          ledgerEntries.push(entry);
          return entry;
        },
      },
      "core",
    );
  }

  const permChanges: Array<{ sessionId: string; mode: string }> = [];
  const promptsSent: Array<{ sessionId: string; text: string }> = [];
  let sessionPerm: "review" | "default" | "auto" | "turbo" = "default";

  kernel.services.register(
    "sessions",
    {
      getSession: (sid: string) => ({
        id: sid,
        cwd: repoDir,
        permissionMode: sessionPerm,
        status: "idle",
      }),
      setPermissionMode: async (sid: string, mode: "review" | "default" | "auto" | "turbo") => {
        sessionPerm = mode;
        permChanges.push({ sessionId: sid, mode });
      },
      prompt: async (sid: string, input: string | { text: string }) => {
        promptsSent.push({
          sessionId: sid,
          text: typeof input === "string" ? input : input.text,
        });
      },
    },
    "core",
  );

  const planMode = new PlanModeService(kernel);
  kernel.services.register("planMode", planMode, "core");

  return {
    kernel,
    miraHome,
    repoDir,
    configService,
    hooks,
    todos,
    planMode,
    ledgerEntries,
    permChanges,
    promptsSent,
  };
}

describe("Session Plan Mode", () => {
  it("validates state machine transitions and rejects illegal transitions with -32000 error code + data", async () => {
    const { planMode, kernel } = createTestEnv();
    const events: SessionPlanUpdatedPayload[] = [];
    kernel.events.on<SessionPlanUpdatedPayload>(SESSION_PLAN_UPDATED_TOPIC, (p) => {
      events.push(p);
    });

    expect(planMode.getState("s1")).toBe("off");

    // Cannot approve/revise/reject from off
    for (const action of [
      () => planMode.approve("s1", { autoStart: false }),
      () => planMode.revise("s1", "fix", { autoStart: false }),
      () => planMode.reject("s1"),
      () => planMode.submitPlan("s1"),
    ]) {
      try {
        await action();
        expect.fail("expected AppError");
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        const appErr = err as AppError;
        expect(appErr.rpcCode).toBeLessThanOrEqual(-32000);
        expect(appErr.rpcCode).toBeGreaterThan(-33000);
        expect(appErr.data).toMatchObject({ sessionId: "s1", from: "off" });
      }
    }

    // off -> planning
    const sPlanning = await planMode.setEnabled("s1", true);
    expect(sPlanning.state).toBe("planning");
    expect(events.at(-1)?.state).toBe("planning");

    // planning -> awaiting_approval
    await planMode.writePlan("s1", VALID_PLAN_MD, "initial draft");
    const submitted = await planMode.submitPlan("s1");
    expect(submitted.state).toBe("awaiting_approval");
    expect(submitted.todoCount).toBe(3);

    // Cannot setEnabled(true) from awaiting_approval
    await expect(planMode.setEnabled("s1", true)).rejects.toMatchObject({
      code: "INVALID_PLAN_TRANSITION",
      rpcCode: -32021,
      data: expect.objectContaining({ from: "awaiting_approval", to: "planning" }),
    });

    // awaiting_approval -> planning (revise with section comment)
    await planMode.addComment("s1", "风险", "请补充回滚方案");
    const revised = await planMode.revise("s1", "补充细节", { autoStart: true });
    expect(revised.state).toBe("planning");
    expect(revised.comments).toHaveLength(0);

    // planning -> awaiting_approval -> executing -> off (on turn.end when all todos done)
    await planMode.submitPlan("s1");
    const approved = await planMode.approve("s1", { permissionMode: "turbo" });
    expect(approved.state).toBe("executing");
    expect(approved.approvedPermissionMode).toBe("turbo");

    // Cannot setEnabled(true) from executing
    await expect(planMode.setEnabled("s1", true)).rejects.toMatchObject({
      code: "INVALID_PLAN_TRANSITION",
      rpcCode: -32021,
    });

    // executing -> off via user toggle
    const offSnap = await planMode.setEnabled("s1", false);
    expect(offSnap.state).toBe("off");
  });

  it("transitions executing -> off automatically on turn.end when all todos are done", async () => {
    const { planMode, todos, kernel } = createTestEnv();
    await planMode.setEnabled("s_done", true);
    await planMode.writePlan("s_done", VALID_PLAN_MD);
    await planMode.submitPlan("s_done");
    await planMode.approve("s_done", { autoStart: false });
    expect(planMode.getState("s_done")).toBe("executing");

    // Still pending todos -> turn.end keeps executing
    kernel.events.emit("session.event", {
      sessionId: "s_done",
      event: { type: "turn.end", reason: "completed" },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(planMode.getState("s_done")).toBe("executing");

    // Mark all todos done
    const items = await todos.getTodos("s_done");
    expect(items.length).toBe(3);
    for (const it of items) {
      await todos.updateItem("s_done", it.id, { status: "done" });
    }

    kernel.events.emit("session.event", {
      sessionId: "s_done",
      event: { type: "turn.end", reason: "completed" },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(planMode.getState("s_done")).toBe("off");
  });

  it("ends executing on turn.end when the plan seeded no todos", async () => {
    const { planMode, todos, kernel } = createTestEnv();
    await planMode.setEnabled("s_empty", true);
    await planMode.writePlan("s_empty", VALID_PLAN_MD);
    await planMode.submitPlan("s_empty");
    await planMode.approve("s_empty", { autoStart: false });
    for (const it of await todos.getTodos("s_empty")) {
      await todos.removeItem("s_empty", it.id);
    }
    // tsconfig lib predates Promise.withResolvers.
    const turnedOff = new Promise<void>((resolve) => {
      kernel.events.on<{ sessionId?: string; state?: string }>("session.plan.updated", (p) => {
        if (p?.sessionId === "s_empty" && p.state === "off") resolve();
      });
    });
    kernel.events.emit("session.event", {
      sessionId: "s_empty",
      event: { type: "turn.end", reason: "completed" },
    });
    await turnedOff;
    expect(planMode.getState("s_empty")).toBe("off");
  });

  it("validates plan.md structure and rejects incomplete or empty plans", async () => {
    expect(validatePlanStructure("").valid).toBe(false);
    expect(validatePlanStructure("# 目标\n实现功能").missingSections.length).toBe(5);
    expect(
      validatePlanStructure(
        "## 目标\n完成\n## 现状证据\n\n## 改动清单\n- a\n## 风险\n无\n## 验证步骤\n测\n## 待决问题\n无",
      ),
    ).toMatchObject({
      valid: false,
      missingSections: [],
      emptySections: ["Current Evidence"],
    });
    expect(validatePlanStructure(VALID_PLAN_MD).valid).toBe(true);
    expect(extractPlanChangeItems(VALID_PLAN_MD)).toHaveLength(3);

    const { planMode } = createTestEnv();
    await planMode.setEnabled("s_bad", true);
    await planMode.writePlan("s_bad", "## 目标\n只有目标");
    await expect(planMode.submitPlan("s_bad")).rejects.toMatchObject({
      code: "INVALID_PLAN_STRUCTURE",
      rpcCode: -32022,
    });
    expect(planMode.getState("s_bad")).toBe("planning");
  });

  it("validates plan.default config per-field, supports project override, and drops invalid values with warning", () => {
    const sanitized = sanitizeUnifiedLayer(
      { plan: { default: "invalid_mode" } },
      "global",
      "/tmp/config.yml",
    );
    expect(sanitized.diagnostics.length).toBe(1);
    expect(sanitized.diagnostics[0]?.key).toBe("plan.default");
    expect((sanitized.data.plan as { default?: unknown } | undefined)?.default).toBeUndefined();

    const env = createTestEnv({
      globalYaml: "plan:\n  default: off\n",
      projectYaml: "plan:\n  default: always\n",
    });
    expect(env.planMode.getPlanDefault(env.repoDir)).toBe("always");
  });

  it("trims tools in planning mode, intersects with team mode, and restores on executing", async () => {
    const { kernel, repoDir, planMode } = createTestEnv();
    const teamMode = new TeamModeService(kernel);
    kernel.services.register("teamMode", teamMode, "core");

    const sessionService = new SessionService(kernel);
    const filter = (
      sessionService as unknown as {
        filterToolsForSession(
          tools: readonly ToolDefinition[],
          metadata?: Readonly<Record<string, unknown>>,
          cwd?: string,
          options?: { sessionId?: string; teamModeOn?: boolean },
        ): readonly ToolDefinition[];
      }
    ).filterToolsForSession.bind(sessionService);

    const allTools: ToolDefinition[] = [
      { name: "read", description: "r", inputSchema: {}, toolClass: "read-only" },
      { name: "grep", description: "g", inputSchema: {}, toolClass: "read-only" },
      { name: "bash", description: "b", inputSchema: {}, toolClass: "exec" },
      { name: "edit", description: "e", inputSchema: {}, toolClass: "workspace-write" },
      { name: "write", description: "w", inputSchema: {}, toolClass: "workspace-write" },
      { name: "ast_edit", description: "ae", inputSchema: {}, toolClass: "workspace-write" },
      { name: "multi_edit", description: "me", inputSchema: {}, toolClass: "workspace-write" },
      { name: "apply_patch", description: "ap", inputSchema: {}, toolClass: "workspace-write" },
      { name: "eval", description: "ev", inputSchema: {}, toolClass: "exec" },
      { name: "custom_mutator", description: "cm", inputSchema: {}, toolClass: "workspace-write" },
      { name: "todo", description: "t", inputSchema: {}, toolClass: "read-only" },
      { name: "ask", description: "a", inputSchema: {}, toolClass: "read-only" },
      { name: "task", description: "tk", inputSchema: {}, toolClass: "spawn" },
      { name: "enter_plan_mode", description: "ep", inputSchema: {}, toolClass: "read-only" },
      { name: "plan_write", description: "pw", inputSchema: {}, toolClass: "read-only" },
      { name: "exit_plan_mode", description: "xp", inputSchema: {}, toolClass: "read-only" },
    ];

    // 1. off + default(suggest): enter_plan_mode visible, write tools visible
    const offNames = filter(allTools, {}, repoDir, { sessionId: "s_tools" }).map((t) => t.name);
    expect(offNames).toContain("enter_plan_mode");
    expect(offNames).toContain("edit");
    expect(offNames).toContain("write");
    expect(offNames).not.toContain("plan_write");
    expect(offNames).not.toContain("exit_plan_mode");

    // 2. planning: write tools stripped, plan_write & exit_plan_mode visible, bash kept
    await planMode.setEnabled("s_tools", true);
    const planNames = filter(allTools, {}, repoDir, { sessionId: "s_tools" }).map((t) => t.name);
    expect(planNames).not.toContain("edit");
    expect(planNames).not.toContain("write");
    expect(planNames).not.toContain("ast_edit");
    expect(planNames).not.toContain("multi_edit");
    expect(planNames).not.toContain("apply_patch");
    expect(planNames).not.toContain("eval");
    expect(planNames).not.toContain("custom_mutator");
    expect(planNames).not.toContain("enter_plan_mode");
    expect(planNames).toContain("bash");
    expect(planNames).toContain("read");
    expect(planNames).toContain("todo");
    expect(planNames).toContain("ask");
    expect(planNames).toContain("plan_write");
    expect(planNames).toContain("exit_plan_mode");

    // 3. planning + team mode intersection: write stays stripped (plan mode stricter than team mode's agent:// write)
    await teamMode.setMode({ sessionId: "s_tools", mode: "on", cwd: repoDir });
    const bothNames = filter(allTools, {}, repoDir, { sessionId: "s_tools" }).map((t) => t.name);
    expect(bothNames).not.toContain("write");
    expect(bothNames).not.toContain("edit");
    expect(bothNames).toContain("plan_write");
    expect(bothNames).toContain("task");

    // 4. Turn off team mode & approve -> executing restores write tools and keeps plan_write
    await teamMode.setMode({ sessionId: "s_tools", mode: "off", cwd: repoDir });
    await planMode.writePlan("s_tools", VALID_PLAN_MD);
    await planMode.submitPlan("s_tools");
    await planMode.approve("s_tools", { autoStart: false });
    const execNames = filter(allTools, {}, repoDir, { sessionId: "s_tools" }).map((t) => t.name);
    expect(execNames).toContain("edit");
    expect(execNames).toContain("write");
    expect(execNames).toContain("plan_write");
    expect(execNames).not.toContain("exit_plan_mode");
    expect(execNames).not.toContain("enter_plan_mode");

    // 5. Subagents never see plan mode tools
    const subNames = filter(
      allTools,
      { isSubagent: true, parentSessionId: "s_tools" },
      repoDir,
      { sessionId: "sub_1" },
    ).map((t) => t.name);
    expect(subNames).not.toContain("enter_plan_mode");
    expect(subNames).not.toContain("plan_write");
    expect(subNames).not.toContain("exit_plan_mode");

    teamMode.dispose();
  });

  it("blocks mutating bash and writable subagent spawns via core.plan-guard during planning", async () => {
    const { hooks, planMode, repoDir } = createTestEnv();
    expect(
      hooks.listHooks().some((h) => h.id === PLAN_GUARD_HOOK_ID),
    ).toBe(true);

    await planMode.setEnabled("s_guard", true);

    const readOnlyBash = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_guard",
      toolName: "bash",
      args: { command: "git status" },
      cwd: repoDir,
    });
    expect(readOnlyBash.allow).toBe(true);

    const mutatingBash = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_guard",
      toolName: "bash",
      args: { command: "echo hi > hacked.txt" },
      cwd: repoDir,
    });
    expect(mutatingBash.allow).toBe(false);
    expect(mutatingBash.reason).toMatch(/计划阶段只读|Plan mode is read-only/i);

    const scoutTask = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_guard",
      toolName: "task",
      args: { tasks: [{ name: "调研-代码", agent: "scout", prompt: "inspect" }] },
      cwd: repoDir,
    });
    expect(scoutTask.allow).toBe(true);

    const coderTask = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_guard",
      toolName: "task",
      args: { tasks: [{ name: "编码-修改", agent: "coder", prompt: "edit" }] },
      cwd: repoDir,
    });
    expect(coderTask.allow).toBe(false);

    // Top-level read-only role inherited by tasks[] item omitting agent -> allowed
    const inheritedScout = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_guard",
      toolName: "task",
      args: {
        agent: "scout",
        tasks: [{ name: "调研-继承顶层", task: "inspect" }],
      },
      cwd: repoDir,
    });
    expect(inheritedScout.allow).toBe(true);

    // Top-level writable role overridden by item-level read-only role -> allowed
    const overriddenToScout = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_guard",
      toolName: "task",
      args: {
        agent: "coder",
        tasks: [{ name: "调研-覆写只读", agent: "scout", task: "inspect" }],
      },
      cwd: repoDir,
    });
    expect(overriddenToScout.allow).toBe(true);

    // Top-level read-only role overridden by item-level writable role -> blocked
    const overriddenToCoder = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_guard",
      toolName: "task",
      args: {
        agent: "scout",
        tasks: [{ name: "编码-覆写可写", agent: "coder", task: "edit" }],
      },
      cwd: repoDir,
    });
    expect(overriddenToCoder.allow).toBe(false);

    // Top-level writable role inherited by tasks[] item omitting agent -> blocked
    const inheritedCoder = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_guard",
      toolName: "task",
      args: {
        agent: "coder",
        tasks: [{ name: "编码-继承可写", task: "edit" }],
      },
      cwd: repoDir,
    });
    expect(inheritedCoder.allow).toBe(false);
  });

  it.runIf(process.platform === "win32")("applies the read-only guard to PowerShell commands", async () => {
    const { hooks, planMode, repoDir } = createTestEnv();
    await planMode.setEnabled("s_ps", true);
    const allowed = async (command: string) =>
      (await hooks.evaluate({ phase: "tool.before", sessionId: "s_ps", toolName: "bash", args: { command }, cwd: repoDir }))
        .allow;

    for (const command of ["Get-Content a.txt", "Get-ChildItem -Recurse", "git status"]) {
      expect([command, await allowed(command)]).toEqual([command, true]);
    }
    for (const command of [
      "Set-Content a.txt x",
      "Remove-Item a.txt",
      "New-Item b.txt",
      "Stop-Service Spooler",
      "Write-Output x > a.txt",
    ]) {
      expect([command, await allowed(command)]).toEqual([command, false]);
    }
  }, 60_000);

  it("auto-accepts enter_plan_mode and auto-approves exit_plan_mode in unattended mode with ledger entries", async () => {
    const { planMode, ledgerEntries, permChanges } = createTestEnv({
      unattendedActive: true,
    });

    const enterRes = await planMode.suggestEnter("s_unatt", "Multi-module refactor");
    expect(enterRes.autoAccepted).toBe(true);
    expect(enterRes.state).toBe("planning");
    expect(ledgerEntries.some((e) => e.topic === "plan_mode_enter")).toBe(true);

    await planMode.writePlan("s_unatt", VALID_PLAN_MD);
    const submitRes = await planMode.submitPlan("s_unatt", "Ready to execute");
    expect(submitRes.autoApproved).toBe(true);
    expect(submitRes.state).toBe("executing");
    expect(submitRes.permissionMode).toBe("auto");
    expect(permChanges.at(-1)).toEqual({ sessionId: "s_unatt", mode: "auto" });
    expect(ledgerEntries.some((e) => e.topic === "plan_mode_approve")).toBe(true);

    // Pinned approved plan stays in turn context (compaction-safe)
    const turnCtx = planMode.getTurnContext("s_unatt");
    expect(turnCtx.plan_mode).toBe("executing");
    expect(turnCtx.approved_plan).toContain("## 改动清单");
  });

  it("registers all session.plan.* RPC commands and includes plan mode guidance in tool-policy", async () => {
    const { kernel, planMode } = createTestEnv();
    const commands = new CoreCommandRegistry(kernel);
    registerPlanRpcCommands({
      commands,
      planMode,
    } as never);

    const ids = commands.list().map((c) => c.id);
    expect(ids).toContain("session.plan.set");
    expect(ids).toContain("session.plan.on");
    expect(ids).toContain("session.plan.off");
    expect(ids).toContain("session.plan.show");
    expect(ids).toContain("session.plan.approve");
    expect(ids).toContain("session.plan.revise");
    expect(ids).toContain("session.plan.reject");

    const policyPlanningZh = buildCoreToolPolicy({ lang: "zh", planState: "planning" });
    expect(policyPlanningZh).toContain("plan_write");
    expect(policyPlanningZh).toContain("exit_plan_mode");

    const policyExecEn = buildCoreToolPolicy({ lang: "en", planState: "executing" });
    expect(policyExecEn).toContain("plan_write");
  });

  it("surfaces a failed execution start on the plan and lets the user retry", async () => {
    const { planMode, kernel } = createTestEnv();
    let fail = true;
    const started: string[] = [];
    const sessions = kernel.services.get<Record<string, unknown>>("sessions");
    sessions.enqueuePrompt = (sid: string, input: { text: string }) => {
      if (fail) throw new AppError("SESSION_BUSY", -32002, "busy", { sessionId: sid });
      started.push(input.text);
      return { queued: false, turn: Promise.resolve() };
    };
    await planMode.setEnabled("s_retry", true);
    await planMode.writePlan("s_retry", VALID_PLAN_MD);
    await planMode.submitPlan("s_retry");
    // tsconfig lib predates Promise.withResolvers.
    const errorRecorded = new Promise<void>((resolve) => {
      kernel.events.on<SessionPlanUpdatedPayload>(SESSION_PLAN_UPDATED_TOPIC, (p) => {
        if (p.sessionId === "s_retry" && p.executionError) resolve();
      });
    });
    await planMode.approve("s_retry");
    await errorRecorded;
    expect(planMode.show("s_retry").executionError).toBe("busy");

    fail = false;
    const retried = await planMode.startExecution("s_retry");
    expect(retried.executionError).toBeUndefined();
    expect(started).toHaveLength(1);

    await planMode.setEnabled("s_retry", false);
    await expect(planMode.startExecution("s_retry")).rejects.toMatchObject({
      code: "INVALID_PLAN_TRANSITION",
    });
  });

  it("reports planned vs written files, off-plan writes and unstarted execution", async () => {
    const { planMode, kernel } = createTestEnv();
    const plan = VALID_PLAN_MD.replace(
      "- 新增 PlanModeService 状态机与持久化",
      "- 更新 `packages/app/src/plan-mode-service.ts:120` 与 docs/plan.md",
    );
    expect(extractPlannedFiles(plan)).toEqual([
      "packages/app/src/plan-mode-service.ts",
      "docs/plan.md",
    ]);
    let activity = { prompted: false, writtenPaths: [] as string[], opaque: false };
    const sessions = kernel.services.get<Record<string, unknown>>("sessions");
    sessions.activitySince = async () => activity;
    await planMode.setEnabled("s_rep", true);
    await planMode.writePlan("s_rep", plan);
    await planMode.submitPlan("s_rep");
    await planMode.approve("s_rep", { autoStart: false });

    const idle = await planMode.executionReport("s_rep");
    expect(idle.started).toBe(false);
    expect(idle.untouchedFiles).toHaveLength(2);
    expect(idle.todos).toEqual({ done: 0, total: 3 });

    activity = {
      prompted: true,
      writtenPaths: ["packages/app/src/plan-mode-service.ts", "README.md"],
      opaque: false,
    };
    const ran = await planMode.executionReport("s_rep");
    expect(ran.started).toBe(true);
    expect(ran.outOfPlanFiles).toEqual(["README.md"]);
    expect(ran.untouchedFiles).toEqual(["docs/plan.md"]);
  });
});
