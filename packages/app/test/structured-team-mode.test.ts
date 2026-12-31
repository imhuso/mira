import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  RuntimeSessionTool,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addQaRole } from "./qa-role.ts";
import {
  AgentService,
  isAgentCompleted,
  isAgentReportedEarly,
} from "../src/agent-service.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { LayeredConfigService, PromptTemplateRegistry } from "../src/config/index.ts";
import { HookService } from "../src/hook-service.ts";
import {
  readTeamParityConfig,
} from "../src/parity-config.ts";
import { RoleRegistry } from "../src/role-registry.ts";
import { registerTeamRpcCommands } from "../src/rpc/team-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";
import {
  formatInboxDelivery,
  SessionInboxService,
} from "../src/session-inbox.ts";
import { SessionService } from "../src/session-service.ts";
import {
  detectTeamModeIntent,
  TeamModeService,
} from "../src/team-mode-service.ts";
import { TeamWatchService } from "../src/team-watch-service.ts";
import { createCoreTeamModeToolProvider } from "../src/tools/team-mode-tool.ts";

function createMockRuntime(options?: {
  readonly supportUpdateTools?: boolean;
  readonly onPrompt?: (
    sessionId: string,
    input: UserInput,
  ) => readonly RuntimeEvent[];
}) {
  let seq = 0;
  const createdSessions: Array<{
    readonly id: string;
    tools: readonly RuntimeSessionTool[];
    readonly updateToolsCalls: Array<readonly RuntimeSessionTool[]>;
  }> = [];

  const runtime: AgentRuntime = {
    id: "mock",
    capabilities(): RuntimeCapabilities {
      return {
        subagents: false,
        sessionResume: true,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "none",
        steer: false,
        listModels: true,
        modelSwitchInTurn: false,
        permissionModes: [],
        contextShake: false,
        inProcessTools: true,
      };
    },
    async listModels() {
      return [{ id: "mock-model", name: "Mock Model", provider: "mock" }];
    },
    supportedApis() {
      return ["mock"];
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      const id = `sess_${++seq}`;
      const record = {
        id,
        tools: [...(opts.tools ?? [])],
        updateToolsCalls: [] as Array<readonly RuntimeSessionTool[]>,
      };
      createdSessions.push(record);
      return buildRuntimeSession(id, record);
    },
    async resumeSession(ref, opts): Promise<RuntimeSession> {
      const record = {
        id: ref.sessionId,
        tools: [...(opts?.tools ?? [])],
        updateToolsCalls: [] as Array<readonly RuntimeSessionTool[]>,
      };
      createdSessions.push(record);
      return buildRuntimeSession(ref.sessionId, record);
    },
  };

  function buildRuntimeSession(
    id: string,
    record: {
      readonly id: string;
      tools: readonly RuntimeSessionTool[];
      readonly updateToolsCalls: Array<readonly RuntimeSessionTool[]>;
    },
  ): RuntimeSession {
    const base: RuntimeSession = {
      ref: { runtimeId: "mock", sessionId: id },
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        const events = options?.onPrompt?.(id, input) ?? [
          { type: "text.delta", text: "ok" },
          { type: "turn.end", reason: "done" },
        ];
        for (const ev of events) {
          yield ev;
        }
      },
      async abort() {},
      async setModel() {},
      async respond() {},
      async dispose() {},
      ...(options?.supportUpdateTools
        ? {
            async updateTools(tools: readonly RuntimeSessionTool[]) {
              record.tools = [...tools];
              record.updateToolsCalls.push([...tools]);
            },
          }
        : {}),
    };
    return base;
  }

  return { runtime, createdSessions };
}

function sampleCoreTools(): RuntimeSessionTool[] {
  const noop = async () => ({ content: [{ type: "text" as const, text: "ok" }] });
  return [
    { name: "read", description: "read", inputSchema: { type: "object" }, toolClass: "read-only", readOnlyHint: true, execute: noop },
    { name: "grep", description: "grep", inputSchema: { type: "object" }, toolClass: "read-only", readOnlyHint: true, execute: noop },
    { name: "edit", description: "edit", inputSchema: { type: "object" }, toolClass: "workspace-write", execute: noop },
    { name: "write", description: "write", inputSchema: { type: "object" }, toolClass: "workspace-write", execute: noop },
    { name: "ast_edit", description: "ast_edit", inputSchema: { type: "object" }, toolClass: "workspace-write", execute: noop },
    { name: "task", description: "task", inputSchema: { type: "object" }, toolClass: "spawn", execute: noop },
    { name: "team_mode", description: "team_mode", inputSchema: { type: "object" }, toolClass: "read-only", execute: noop },
    { name: "bash", description: "bash", inputSchema: { type: "object" }, toolClass: "exec", execute: noop },
  ];
}

describe("structured team mode (core contract)", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const d of cleanupDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function setupAppEnv(options?: {
    readonly projectYaml?: string;
    readonly profileMd?: string;
    readonly supportUpdateTools?: boolean;
    readonly onPrompt?: (sessionId: string, input: UserInput) => readonly RuntimeEvent[];
  }) {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-adr72-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-adr72-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    if (options?.projectYaml) {
      fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, ".mira", "config.yml"), options.projectYaml, "utf8");
    }
    if (options?.profileMd) {
      fs.mkdirSync(path.join(repoDir, ".mira", "team"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, ".mira", "team", "profile.md"), options.profileMd, "utf8");
    }

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    const prompts = new PromptTemplateRegistry({ miraHomeDir: miraHome });
    const mock = createMockRuntime({
      supportUpdateTools: options?.supportUpdateTools,
      onPrompt: options?.onPrompt,
    });
    const tools = sampleCoreTools();

    kernel.services.register("config.layered", layered, "core");
    kernel.services.register("prompts.registry", prompts, "core");
    kernel.services.register("runtime", mock.runtime, "core");
    kernel.services.register(
      "capabilities",
      {
        resolveForSession: async () => ({
          mcpServers: [],
          skills: [],
          contextFiles: [],
          tools,
        }),
        buildSessionTools: async () => tools,
      },
      "core",
    );

    const hooks = new HookService(kernel);
    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions);
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel);
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      getTeamConfig: () => ({
        ...readTeamParityConfig(undefined, repoDir),
        maxConcurrent: 4,
        maxDepth: 2,
        yieldReminderMax: 0,
        agentIdleTtlMs: 100,
        restoreOnRestart: false,
        requestBudget: 20,
      }),
    });
    const teamMode = new TeamModeService(kernel);
    const teamWatch = new TeamWatchService(kernel);
    if (!kernel.services.has("teamMode")) {
      kernel.services.register("teamMode", teamMode, "core");
    }
    if (!kernel.services.has("teamWatch")) {
      kernel.services.register("teamWatch", teamWatch, "core");
    }
    if (!kernel.services.has("agents")) {
      kernel.services.register("agents", agents, "core");
    }
    if (!kernel.services.has("session.inbox")) {
      kernel.services.register("session.inbox", inbox, "core");
    }

    const commands = new CoreCommandRegistry(kernel);
    registerTeamRpcCommands({
      kernel,
      commands,
      sessions,
      teamMode,
      teamWatch,
      agents,
    } as unknown as RpcContext);

    return {
      kernel,
      hooks,
      sessions,
      inbox,
      agents,
      teamMode,
      teamWatch,
      commands,
      mock,
      repoDir,
      miraHome,
    };
  }

  it("detects only explicit affirmative imperatives (zh/en); negations, questions and discussion never lock", () => {
    const high = [
      "请用团队模式帮我重构这个模块",
      "开团队模式做这个",
      "用团队模式做 ADR-0072",
      "团队模式做一下这几个 issue",
      "这次用团队来并行做这几个 issue",
      "Please use team mode to refactor auth",
      "Enable team mode and fix the flaky tests",
    ];
    for (const text of high) {
      expect(detectTeamModeIntent(text), text).toMatchObject({ matched: true, confidence: "high" });
    }

    const negated = [
      "不用团队模式，直接帮我看一下",
      "不要用团队模式",
      "别开团队模式",
      "不需要团队模式",
      "先不用团队模式，自己改",
      "don't use team mode for this small tweak",
      "no team mode please",
      "without team mode, just fix it",
    ];
    for (const text of negated) {
      expect(detectTeamModeIntent(text).matched, text).toBe(false);
      expect(detectTeamModeIntent(text).confidence, text).not.toBe("high");
    }

    const suggested = [
      "团队模式有 bug",
      "看下团队模式的代码",
      "要不要用团队模式？",
      "should we use team mode here?",
      "the team mode badge looks wrong",
    ];
    for (const text of suggested) {
      expect(detectTeamModeIntent(text), text).toMatchObject({ matched: false, confidence: "low" });
    }

    for (const text of ["帮我解释一下这个函数的作用", "work with team members on this"]) {
      expect(detectTeamModeIntent(text), text).toMatchObject({ matched: false, confidence: "none" });
    }
  });

  it("does not enable or lock team mode on an uncertain mention; exposes teamModeSuggested instead", async () => {
    const env = setupAppEnv({ supportUpdateTools: true });
    const created = await env.sessions.createSession({
      cwd: env.repoDir,
      model: { id: "mock-model", provider: "mock" },
    });
    await env.sessions.beginPrompt(created.id, { text: "看下团队模式的代码有没有问题" });

    const state = env.teamMode.getStatus(created.id, env.repoDir);
    expect(state.mode).not.toBe("on");
    expect(state.userLocked).not.toBe(true);
    const summary = env.sessions.getSession(created.id);
    expect(summary?.teamMode).not.toBe(true);
    expect(summary?.teamModeSuggested).toBe(true);
    expect(env.mock.createdSessions[0]!.tools.map((t) => t.name)).toContain("edit");

    // One click on the hint bar -> registered team.mode.set; the hint clears.
    await env.commands.get("team.mode.set")!.handler({
      sessionId: created.id,
      mode: "on",
      cwd: env.repoDir,
    });
    expect(env.sessions.getSession(created.id)?.teamModeSuggested).toBeUndefined();
  });

  it("enters team mode via first-turn user intent with userLocked=true and strips lead write tools before turn 0", async () => {
    const env = setupAppEnv({ supportUpdateTools: true });
    const created = await env.sessions.createSession({
      cwd: env.repoDir,
      model: { id: "mock-model", provider: "mock" },
    });

    // Initially off -> write tools present
    expect(created.teamMode).toBeUndefined();
    expect(env.mock.createdSessions[0]!.tools.map((t) => t.name)).toContain("edit");
    expect(env.mock.createdSessions[0]!.tools.map((t) => t.name)).toContain("write");

    // First turn with team mode intent -> auto-enabled + userLocked=true + tools stripped
    await env.sessions.beginPrompt(created.id, {
      text: "请用团队模式实现 ADR-0072 功能",
    });

    const state = env.teamMode.getStatus(created.id, env.repoDir);
    expect(state.mode).toBe("on");
    expect(state.userLocked).toBe(true);
    expect(state.source).toBe("user_intent");

    const updatedSummary = env.sessions.getSession(created.id);
    expect(updatedSummary?.teamMode).toBe(true);
    expect(updatedSummary?.teamModeState).toMatchObject({
      mode: "on",
      userLocked: true,
      source: "user_intent",
    });

    const liveToolNames = env.mock.createdSessions[0]!.tools.map((t) => t.name);
    expect(liveToolNames).not.toContain("edit");
    expect(liveToolNames).toContain("write");
    expect(liveToolNames).not.toContain("ast_edit");
    expect(liveToolNames).toContain("read");
    expect(liveToolNames).toContain("task");
  });

  it("blocks lead team_mode off when userLocked=true, allows user session.team off, and allows lead off when unlocked", async () => {
    const env = setupAppEnv();
    const created = await env.sessions.createSession({
      cwd: env.repoDir,
      model: { id: "mock-model", provider: "mock" },
      teamMode: true,
    });

    expect(env.teamMode.getStatus(created.id, env.repoDir)).toMatchObject({
      mode: "on",
      userLocked: true,
      source: "launch",
    });

    const provider = createCoreTeamModeToolProvider(env.kernel);
    const rejected = await provider.callTool(
      { id: "c1", name: "team_mode", arguments: { action: "off" } },
      { cwd: env.repoDir, metadata: { sessionId: created.id } },
    );
    expect(rejected.isError).toBe(true);
    const rejectedText =
      rejected.content[0]?.type === "text" ? rejected.content[0].text : "";
    // The lock rejection must name the executable unlock command.
    expect(rejectedText).toContain(`mira session team off --session ${created.id}`);
    expect(rejectedText).toContain(`mira team guard off --session ${created.id}`);
    expect(env.teamMode.getStatus(created.id, env.repoDir).mode).toBe("on");
    expect(env.teamMode.getStatus(created.id, env.repoDir).userLocked).toBe(true);

    // User can always turn off via session.team command
    const sessionTeamCmd = env.commands.get("session.team");
    expect(sessionTeamCmd).toBeDefined();
    const afterUserOff = (await sessionTeamCmd!.handler({
      action: "off",
      sessionId: created.id,
      cwd: env.repoDir,
    })) as { mode: string; userLocked: boolean };
    expect(afterUserOff.mode).toBe("off");
    expect(afterUserOff.userLocked).toBe(false);

    // When lead turns it on itself (unlocked), lead can turn it off autonomously
    const leadOn = await provider.callTool(
      { id: "c2", name: "team_mode", arguments: { action: "on" } },
      { cwd: env.repoDir, metadata: { sessionId: created.id } },
    );
    expect(leadOn.isError).toBeUndefined();
    expect(env.teamMode.getStatus(created.id, env.repoDir).userLocked).toBe(false);

    const leadOff = await provider.callTool(
      { id: "c3", name: "team_mode", arguments: { action: "off" } },
      { cwd: env.repoDir, metadata: { sessionId: created.id } },
    );
    expect(leadOff.isError).toBeUndefined();
    expect(env.teamMode.getStatus(created.id, env.repoDir).mode).toBe("off");
  });

  it("strips write tools for lead in team mode, leaves subagents unaffected, and restores tools on next turn when turned off", async () => {
    const env = setupAppEnv({ supportUpdateTools: true });
    const lead = await env.sessions.createSession({
      cwd: env.repoDir,
      model: { id: "mock-model", provider: "mock" },
      teamMode: true,
    });

    const leadInitial = env.mock.createdSessions[0]!.tools;
    const leadInitialTools = leadInitial.map((t) => t.name);
    expect(leadInitialTools).not.toContain("edit");
    expect(leadInitialTools).not.toContain("ast_edit");
    expect(leadInitialTools).toContain("read");
    expect(leadInitialTools).toContain("grep");

    // Lead keeps `write` for teammate messaging, but file targets are refused before execution
    const leadWrite = leadInitial.find((t) => t.name === "write");
    expect(leadWrite).toBeDefined();
    const fileTarget = path.join(env.repoDir, "lead-should-not-write.txt");
    const refused = await leadWrite!.execute(
      { id: "w1", arguments: { path: fileTarget, content: "x" } },
      { cwd: env.repoDir, sessionId: lead.id },
    );
    expect(refused.isError).toBe(true);
    expect(fs.existsSync(fileTarget)).toBe(false);
    const toAgent = await leadWrite!.execute(
      { id: "w2", arguments: { path: "agent://missing-agent", content: "wrap up" } },
      { cwd: env.repoDir, sessionId: lead.id },
    );
    const toAgentText = toAgent.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    expect(toAgentText).not.toContain("Team mode is on");

    // Subagent under the same team-mode lead keeps write tools!
    await env.sessions.createSession({
      cwd: env.repoDir,
      model: { id: "mock-model", provider: "mock" },
      metadata: { isSubagent: true, parentSessionId: lead.id },
    });
    const subagentTools = env.mock.createdSessions[1]!.tools.map((t) => t.name);
    expect(subagentTools).toContain("edit");
    expect(subagentTools).toContain("write");
    expect(subagentTools).toContain("ast_edit");

    // Turn off team mode -> next turn immediately restores write tools
    await env.teamMode.setMode({
      sessionId: lead.id,
      mode: "off",
      actor: "user",
      cwd: env.repoDir,
    });
    await env.sessions.beginPrompt(lead.id, { text: "现在可以自己改了" });
    const leadRestoredTools = env.mock.createdSessions[0]!.tools.map((t) => t.name);
    expect(leadRestoredTools).toContain("edit");
    expect(leadRestoredTools).toContain("write");
    expect(leadRestoredTools).toContain("ast_edit");
  });

  it("supports project default team mode via team/profile.md frontmatter (unlocked)", async () => {
    const env = setupAppEnv({
      profileMd: "---\nteam: on\ntier: full\n---\n\n# Project Team Profile\nAlways use coder + reviewer.\n",
    });
    const lead = await env.sessions.createSession({
      cwd: env.repoDir,
      model: { id: "mock-model", provider: "mock" },
    });

    const st = env.teamMode.getStatus(lead.id, env.repoDir);
    expect(st.mode).toBe("on");
    expect(st.source).toBe("project");
    expect(st.userLocked).toBe(false);

    const leadTools = env.mock.createdSessions[0]!.tools.map((t) => t.name);
    expect(leadTools).not.toContain("edit");
    expect(leadTools).not.toContain("ast_edit");
  });

  it("marks informal / early proxy replies as reportedEarly (not completed) and delivers killed/expired/aborted with Chinese reasonText", async () => {
    const env = setupAppEnv();
    const lead = await env.sessions.createSession({
      cwd: env.repoDir,
      model: { id: "mock-model", provider: "mock" },
    });

    // Spawn a subagent whose mock runtime finishes without calling `yield`
    const spawned = await env.agents.spawn({
      parentSessionId: lead.id,
      cwd: env.repoDir,
      tasks: [{ agent: "task", name: "编码-早回", task: "do work" }],
    });
    const agentId = spawned.agents[0]!.id;

    // Wait for subagent turn to settle
    for (let i = 0; i < 50; i++) {
      const cur = env.agents.findAgent(agentId);
      if (cur && cur.status !== "running" && cur.status !== "queued") break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const settled = env.agents.findAgent(agentId)!;
    expect(settled.status).toBe("idle");
    expect(settled.reportedEarly).toBe(true);
    expect(isAgentReportedEarly(settled)).toBe(true);
    expect(isAgentCompleted(settled)).toBe(false);
    expect(settled.reasonText).toContain("尚未正式交付");
    expect(settled.reasonCode).toBe("reported_early");

    // Check inbox payload + formatted delivery meta
    const inboxItems = await env.inbox.list(lead.id, { includeDelivered: true });
    const earlyItem = inboxItems.find((i) => i.sourceId === agentId);
    expect(earlyItem).toBeDefined();
    expect(earlyItem!.payload.reportedEarly).toBe(true);
    expect(earlyItem!.payload.completed).toBe(false);
    expect(earlyItem!.payload.continuable).toBe(true);
    expect(typeof earlyItem!.payload.reasonText).toBe("string");

    const formatted = formatInboxDelivery([earlyItem!], 4000);
    expect(formatted.meta.items[0]).toMatchObject({
      reportedEarly: true,
      completed: false,
      continuable: true,
    });
    expect(formatted.meta.items[0]!.reasonText).toContain("尚未正式交付");

    // Expire the idle agent -> also delivers to parent inbox with Chinese reasonText & continuable=false
    await env.agents.sweepExpiredIdleAgents(Date.now() + 10_000);
    const afterExpire = await env.inbox.list(lead.id, { includeDelivered: true });
    const expiredItem = afterExpire.find(
      (i) => i.sourceId === agentId && i.payload.status === "expired",
    );
    expect(expiredItem).toBeDefined();
    expect(expiredItem!.payload.completed).toBe(false);
    expect(expiredItem!.payload.continuable).toBe(false);
    expect(String(expiredItem!.payload.reasonText)).toContain("超时");

    // Kill a freshly spawned agent -> delivers to parent inbox with Chinese reasonText & continuable=false
    const spawned2 = await env.agents.spawn({
      parentSessionId: lead.id,
      cwd: env.repoDir,
      tasks: [{ agent: "qa", name: "评审-终止", task: "review work" }],
    });
    const agent2Id = spawned2.agents[0]!.id;
    await env.agents.kill(agent2Id);
    const afterKill = await env.inbox.list(lead.id, { includeDelivered: true });
    const killedItem = afterKill.find(
      (i) => i.sourceId === agent2Id && i.payload.status === "killed",
    );
    expect(killedItem).toBeDefined();
    expect(killedItem!.payload.completed).toBe(false);
    expect(killedItem!.payload.continuable).toBe(false);
    expect(String(killedItem!.payload.reasonText)).toContain("终止");
  });

  it("R6: killing an already-idle agent does not deliver a second terminal card to the lead", async () => {
    const env = setupAppEnv();
    const lead = await env.sessions.createSession({
      cwd: env.repoDir,
      model: { id: "mock-model", provider: "mock" },
    });
    const spawned = await env.agents.spawn({
      parentSessionId: lead.id,
      cwd: env.repoDir,
      tasks: [{ agent: "task", name: "编码-空闲", task: "do work" }],
    });
    const agentId = spawned.agents[0]!.id;
    await env.agents.waitForFirst(lead.id, { agentIds: [agentId], timeoutSec: 5 });
    expect(env.agents.findAgent(agentId)!.status).toBe("idle");
    const before = (await env.inbox.list(lead.id, { includeDelivered: true })).filter(
      (i) => i.sourceId === agentId,
    ).length;

    const killed = await env.agents.kill(agentId);
    expect(killed.status).toBe("killed");
    const after = (await env.inbox.list(lead.id, { includeDelivered: true })).filter(
      (i) => i.sourceId === agentId,
    );
    expect(after.length).toBe(before);
    expect(after.some((i) => i.payload.status === "killed")).toBe(false);
  });

  it("R4: new activity after a stall mark clears stalled and its reason", async () => {
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => ++now);
    try {
      const env = setupAppEnv();
      const lead = await env.sessions.createSession({
        cwd: env.repoDir,
        model: { id: "mock-model", provider: "mock" },
      });
      const spawned = await env.agents.spawn({
        parentSessionId: lead.id,
        cwd: env.repoDir,
        tasks: [{ agent: "task", name: "编码-停滞", task: "do work" }],
      });
      const agentId = spawned.agents[0]!.id;
      const marked = await env.agents.markStalled(agentId, {
        code: "stalled",
        minutes: 5,
        reasonText: "队员 5 分钟无活动",
      });
      expect(marked?.stalled).toBe(true);
      expect(marked?.reasonCode).toBe("stalled");

      await env.agents.waitForFirst(lead.id, { agentIds: [agentId], timeoutSec: 5 });
      const resumed = env.agents.findAgent(agentId)!;
      expect(resumed.lastActivityAt).toBeGreaterThan(marked!.stalledAt!);
      expect(resumed.stalled).toBeUndefined();
      expect(resumed.stalledAt).toBeUndefined();
      expect(resumed.reasonCode).not.toBe("stalled");
    } finally {
      nowSpy.mockRestore();
    }
  });
});
