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
  RuntimeTurnFailureReason,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentService,
  BUILTIN_PROMPT_TEMPLATES,
  CoreCommandRegistry,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  MiraConfigStore,
  PromptTemplateRegistry,
  RoleRegistry,
  SessionInboxService,
  SessionService,
  TeamModeService,
  createCoreAgentToolsProvider,
  formatInboxDelivery,
} from "../src/index.ts";
import { isNonWakingInboxItem } from "../src/session-inbox.ts";
import { registerAgentsRpcCommands } from "../src/rpc/agents-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";
import { readTeamStoredEvents } from "../src/team-events.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

type ChildTurnBehavior =
  | { readonly kind: "yield"; readonly data: unknown }
  | {
      readonly kind: "yield-error";
      readonly error: string;
      readonly failureReason?: string;
    }
  | {
      readonly kind: "runtime-error";
      readonly error: string;
      readonly failureReason?: RuntimeTurnFailureReason;
      readonly beforeError?: () => void;
    }
  | { readonly kind: "hang" };

function createHarness(options?: { readonly language?: "zh-CN" | "en" }) {
  const base = makeTempDir("mira-");
  const homeDir = path.join(base, "home");
  const repoDir = path.join(base, "repo");
  fs.mkdirSync(path.join(homeDir, ".mira"), { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const configPath = path.join(homeDir, ".mira", "config.yml");
  fs.writeFileSync(
    configPath,
    [
      `language: ${options?.language ?? "zh-CN"}`,
      "runtime: stub",
      "retry:",
      "  enabled: false",
      "team:",
      "  verifier:",
      "    models:",
      "      - anthropic/claude-sonnet-4-5",
      "",
    ].join("\n"),
    "utf8",
  );

  const kernel = createKernel();
  const configStore = new MiraConfigStore(configPath);
  const configService = new LayeredConfigService({
    globalConfigPath: configPath,
    homeDir,
  });
  const prompts = new PromptTemplateRegistry({ miraHomeDir: homeDir });
  kernel.services.register("mira.config.store", configStore, "core");
  kernel.services.register("config.layered", configService, "core");
  kernel.services.register("prompts.registry", prompts, "core");

  let seq = 0;
  let leadRuntimeSessionId: string | undefined;
  const leadPrompts: string[] = [];
  const childBehaviors: ChildTurnBehavior[] = [];
  const releaseHangBySession = new Map<string, () => void>();
  const toolsByRuntimeSession = new Map<string, readonly RuntimeSessionTool[]>();

  const runtime: AgentRuntime = {
    id: "stub",
    capabilities(): RuntimeCapabilities {
      return {
        subagents: false,
        sessionResume: true,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        resumeAfterFailure: true,
        modelProviders: false,
        costTracking: false,
        rewind: "none",
        steer: false,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
        inProcessTools: true,
      };
    },
    async listModels() {
      return [
        { id: "gpt-5.4", name: "GPT 5.4", provider: "openai" },
        { id: "claude-sonnet-4-5", name: "Claude Sonnet", provider: "anthropic" },
      ];
    },
    supportedApis() {
      return ["stub"];
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      const id = `stub_s_${++seq}`;
      if (!leadRuntimeSessionId && !(opts.metadata as Record<string, unknown> | undefined)?.isSubagent) {
        leadRuntimeSessionId = id;
      }
      toolsByRuntimeSession.set(id, [...(opts.tools ?? [])]);
      return makeSession(id);
    },
    async resumeSession(ref, opts): Promise<RuntimeSession> {
      toolsByRuntimeSession.set(ref.sessionId, [...(opts?.tools ?? [])]);
      return makeSession(ref.sessionId);
    },
  };

  function makeSession(id: string): RuntimeSession {
    return {
      ref: { runtimeId: "stub", sessionId: id },
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        if (id === leadRuntimeSessionId) {
          leadPrompts.push(input.text);
          yield { type: "text.delta", text: "lead ok" };
          yield { type: "turn.end", reason: "done" };
          return;
        }
        const behavior: ChildTurnBehavior = childBehaviors.shift() ?? {
          kind: "yield",
          data: { summary: "done" },
        };
        const tools = toolsByRuntimeSession.get(id) ?? [];
        const yieldTool = tools.find((t) => t.name === "yield");
        if (behavior.kind === "hang") {
          await new Promise<void>((resolve) => {
            releaseHangBySession.set(id, resolve);
          });
          releaseHangBySession.delete(id);
          yield { type: "turn.end", reason: "aborted" };
          return;
        }
        if (behavior.kind === "runtime-error") {
          behavior.beforeError?.();
          yield {
            type: "turn.end",
            reason: "error",
            error: behavior.error,
            ...(behavior.failureReason ? { failureReason: behavior.failureReason } : {}),
          };
          return;
        }
        if (behavior.kind === "yield-error") {
          if (yieldTool) {
            await yieldTool.execute(
              {
                id: `y_${Date.now()}`,
                arguments: {
                  error: behavior.error,
                  ...(behavior.failureReason !== undefined
                    ? { failureReason: behavior.failureReason }
                    : {}),
                },
              },
              {},
            );
          }
          yield { type: "turn.end", reason: "done" };
          return;
        }
        if (yieldTool) {
          await yieldTool.execute(
            { id: `y_${Date.now()}`, arguments: { data: behavior.data } },
            {},
          );
        }
        yield { type: "text.delta", text: "ok" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort(): Promise<void> {
        releaseHangBySession.get(id)?.();
      },
      async setModel(): Promise<void> {},
      async respond(): Promise<void> {},
      async dispose(): Promise<void> {
        releaseHangBySession.get(id)?.();
      },
      updateTools(tools: readonly RuntimeSessionTool[]): void {
        toolsByRuntimeSession.set(id, [...tools]);
      },
    };
  }

  kernel.services.register("runtime", runtime, "core");

  const agentToolsProvider = createCoreAgentToolsProvider(kernel);
  const buildRuntimeTools = async (): Promise<RuntimeSessionTool[]> => {
    const defs = await agentToolsProvider.listTools();
    return defs.map((def) => ({
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema,
      ...(typeof def.toolClass === "string" ? { toolClass: def.toolClass } : {}),
      execute: async (call, ctx) =>
        agentToolsProvider.callTool(
          { id: call.id, name: def.name, arguments: call.arguments },
          {
            ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
            metadata: { ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}) },
          },
        ),
    }));
  };

  kernel.services.register(
    "capabilities",
    {
      resolveForSession: async () => ({
        mcpServers: [],
        skills: [],
        contextFiles: [],
        tools: await buildRuntimeTools(),
      }),
      buildSessionTools: async () => buildRuntimeTools(),
    },
    "core",
  );

  const sessions = new SessionService(kernel);
  const inbox = new SessionInboxService(kernel, sessions, {
    configStore,
    getConfig: () => ({
      mergeWindowMs: 15,
      maxItemChars: 4000,
      userPromptFirst: false,
      steerWhileRunning: false,
      pauseAfterUserAbort: true,
    }),
  });
  const roles = new RoleRegistry(kernel, { configStore, homeDir });
  kernel.services.register("inbox", inbox, "core");
  kernel.services.register("roles", roles, "core");

  const agents = new AgentService(kernel, sessions, roles, inbox, {
    configStore,
    idleSweepIntervalMs: 0,
    getTeamConfig: () => ({
      ...DEFAULT_TEAM_PARITY_CONFIG,
      maxConcurrent: 4,
      yieldReminderMax: 0,
    }),
  });
  kernel.services.register("agents", agents, "core");

  const teamMode = new TeamModeService(kernel);
  kernel.services.register("teamMode", teamMode, "core");

  const commands = new CoreCommandRegistry(kernel);
  registerAgentsRpcCommands({
    kernel,
    commands,
    sessions,
    agents,
    inbox,
    roles,
    slashCommands: {
      expandSlashPrompt: (text: string) => ({ matched: false, expandedText: text }),
      recordUsage: async () => {},
    },
  } as unknown as RpcContext);

  return {
    base,
    homeDir,
    repoDir,
    kernel,
    sessions,
    inbox,
    roles,
    agents,
    teamMode,
    commands,
    agentToolsProvider,
    leadPrompts,
    pushBehavior: (b: ChildTurnBehavior) => childBehaviors.push(b),
    cleanup: () => {
      inbox.dispose();
      agents.dispose();
    },
  };
}

describe("pre-dispatch capability validation", () => {
  it("rejects the entire batch before creating any agent when a role lacks declared capabilities, listing capable roles", async () => {
    const h = createHarness();
    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "openai", id: "gpt-5.4" },
      });

      // Write/exec declared on read-only reviewer -> rejected with 0 agents created
      const res = await h.agentToolsProvider.callTool(
        {
          id: "tc_cap_1",
          name: "task",
          arguments: {
            tasks: [
              {
                agent: "reviewer",
                name: "评审-发版事实表",
                capabilities: ["write", "exec"],
                task: "运行 git diff 并写入 facts.md",
              },
              {
                agent: "task",
                name: "编码-伴随任务",
                capabilities: ["write"],
                task: "更新辅助配置",
              },
            ],
          },
        },
        { cwd: h.repoDir, metadata: { sessionId: lead.id } },
      );

      expect(res.isError).toBe(true);
      const errText = res.content[0]?.type === "text" ? res.content[0].text : "";
      expect(errText).toContain("reviewer");
      expect(errText).toContain("write");
      expect(errText).toContain("exec");
      expect(errText).toContain("task");
      // Atomic rejection: 0 agents created, no failed card
      expect(h.agents.listAgents({ sessionId: lead.id })).toHaveLength(0);

      // Browser role has browser only, lacks write/exec/network
      await expect(
        h.agents.spawn({
          parentSessionId: lead.id,
          cwd: h.repoDir,
          tasks: [
            {
              agent: "browser",
              name: "浏览-缺写能力",
              capabilities: ["write"],
              task: "写入截图报告",
            },
          ],
        }),
      ).rejects.toThrow(/browser.*write|write.*browser/i);
      expect(h.agents.listAgents({ sessionId: lead.id })).toHaveLength(0);

      // Sonic excludes web_search & browser, satisfies write & exec
      await expect(
        h.agents.spawn({
          parentSessionId: lead.id,
          cwd: h.repoDir,
          tasks: [
            {
              agent: "sonic",
              name: "机械-缺联网",
              capabilities: ["network"],
              task: "搜索最新文档",
            },
          ],
        }),
      ).rejects.toThrow(/network/);
      expect(h.agents.listAgents({ sessionId: lead.id })).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it("does not guess or block from keywords when capabilities is omitted", async () => {
    const h = createHarness();
    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "openai", id: "gpt-5.4" },
      });
      h.inbox.markUserAborted(lead.id);
      h.pushBehavior({ kind: "yield", data: { summary: "Reviewed without writing" } });

      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "reviewer",
            name: "评审-未声明能力",
            task: "检查 facts.md 写入逻辑与 git diff 脚本是否存在缺陷",
          },
        ],
      });
      expect(batch.agents).toHaveLength(1);
      expect(batch.warnings?.some((w) => w.includes("read-only")) ?? false).toBe(false);
      await waitFor(() => h.agents.findAgent(batch.agents[0]!.id)?.status === "idle");
    } finally {
      h.cleanup();
    }
  });

  it("warns immediately when a read-only role brief demands workspace writes or shell commands and exposes clear read-only limits in tool descriptions", async () => {
    const h = createHarness();
    try {
      const tools = await h.agentToolsProvider.listTools();
      const taskTool = tools.find((t) => t.name === "task");
      expect(taskTool?.description).toContain("no bash");
      expect(taskTool?.description).toContain("cannot write workspace files");
      expect(taskTool?.description).toContain("`reviewer` [read-only: no bash, no workspace writes");

      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "openai", id: "gpt-5.4" },
      });
      h.inbox.markUserAborted(lead.id);
      h.pushBehavior({ kind: "yield", data: { summary: "reported read-only" } });

      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "reviewer",
            name: "评审-发版事实表",
            task: "运行 git diff v0.18.19..HEAD 并写入 temp/release-v0.18.20/facts.md",
          },
        ],
      });
      expect(batch.agents).toHaveLength(1);
      const roWarning = batch.warnings?.find((w) => w.includes("read-only"));
      expect(roWarning).toBeDefined();
      expect(roWarning).toContain('Role "reviewer"');
      expect(roWarning).toContain("write");
      expect(roWarning).toContain("exec");
      expect(roWarning).toContain("task");
      await waitFor(() => h.agents.findAgent(batch.agents[0]!.id)?.status === "idle");
    } finally {
      h.cleanup();
    }
  });

  it("checks custom role explicit tools (edit/ast_edit satisfy write) via agents.spawn RPC", async () => {
    const h = createHarness();
    try {
      const roleDir = path.join(h.repoDir, ".mira", "agents");
      fs.mkdirSync(roleDir, { recursive: true });
      fs.writeFileSync(
        path.join(roleDir, "ast-editor.md"),
        `---\nname: ast-editor\ndescription: AST-only editor\ntools: [read, ast_edit, yield]\n---\nEdit via ast_edit only.\n`,
        "utf8",
      );

      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "openai", id: "gpt-5.4" },
      });
      h.inbox.markUserAborted(lead.id);

      // ast-editor lacks exec
      await expect(
        h.commands.get("agents.spawn")!.handler({
          sessionId: lead.id,
          role: "ast-editor",
          name: "编辑-缺命令",
          capabilities: ["exec"],
          task: "运行测试脚本",
        }),
      ).rejects.toThrow(/exec/);
      expect(h.agents.listAgents({ sessionId: lead.id })).toHaveLength(0);

      // ast-editor satisfies write (via ast_edit)
      h.pushBehavior({ kind: "yield", data: { summary: "AST edit applied" } });
      const res = (await h.commands.get("agents.spawn")!.handler({
        sessionId: lead.id,
        role: "ast-editor",
        name: "编辑-仅写",
        capabilities: ["write"],
        task: "重命名符号",
      })) as { agents: Array<{ id: string }> };
      expect(res.agents).toHaveLength(1);
      await waitFor(() => h.agents.findAgent(res.agents[0]!.id)?.status === "idle");
    } finally {
      h.cleanup();
    }
  });
});

describe("structured failureReason and retry guards", () => {
  it("records failureReason from yield (defaulting to task_failed), blocks same-role same-brief retries for non-transient reasons, and allows role switch or brief edit", async () => {
    const h = createHarness();
    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "openai", id: "gpt-5.4" },
      });
      h.inbox.markUserAborted(lead.id);

      // 1. Read-only reviewer fails with explicit failureReason="capability"
      h.pushBehavior({
        kind: "yield-error",
        error: "Read-only reviewer cannot write facts.md",
        failureReason: "capability",
      });
      const sp1 = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "reviewer",
            name: "评审-发版事实表",
            task: "生成发版事实表 facts.md 并运行 git diff",
          },
        ],
      });
      const failedReviewer = sp1.agents[0]!;
      await waitFor(() => h.agents.findAgent(failedReviewer.id)?.status === "failed");

      const rec = h.agents.findAgent(failedReviewer.id)!;
      expect(rec.failureReason).toBe("capability");
      // agents.get returns failureReason verbatim
      const viaRpc = (await h.commands.get("agents.get")!.handler({
        id: failedReviewer.id,
      })) as { failureReason?: string };
      expect(viaRpc.failureReason).toBe("capability");

      // Lead inbox item carries structured failureReason in payload and body
      const inboxItems = await h.inbox.list(lead.id);
      const resultItem = inboxItems.find((i) => i.sourceId === failedReviewer.id);
      expect(resultItem?.payload.failureReason).toBe("capability");
      const formatted = formatInboxDelivery([resultItem!], 4000);
      expect(formatted.text).toContain("capability");

      // Same role + same normalized task (different whitespace) via spawn -> BLOCKED and recommends writable roles
      await expect(
        h.agents.spawn({
          parentSessionId: lead.id,
          cwd: h.repoDir,
          tasks: [
            {
              agent: "reviewer",
              name: "评审-发版事实表复试",
              task: "  生成发版事实表   facts.md\n并运行 git diff  ",
            },
          ],
        }),
      ).rejects.toThrow(/capability.*task/i);

      // Same role + same task via cold redispatch -> BLOCKED
      await expect(h.agents.redispatch(failedReviewer.id)).rejects.toThrow(/capability/);

      // Same role + same task via in-place redispatch -> BLOCKED
      await expect(
        h.agents.redispatch(failedReviewer.id, { inPlace: true }),
      ).rejects.toThrow(/capability/);

      // Switching role to writable `task` -> ALLOWED and sets takenOverBy on old reviewer!
      h.pushBehavior({ kind: "yield", data: { summary: "facts.md generated" } });
      const replacement = await h.agents.redispatch(failedReviewer.id, { role: "task" });
      expect(replacement.role).toBe("task");
      await waitFor(() => h.agents.findAgent(replacement.id)?.status === "idle");

      const updatedOld = h.agents.findAgent(failedReviewer.id)!;
      expect(updatedOld.takenOverBy).toBe(replacement.id);
      expect(typeof updatedOld.takenOverAt).toBe("number");

      // 2. yield({ error }) without failureReason defaults to task_failed and blocks verbatim retry
      h.pushBehavior({
        kind: "yield-error",
        error: "Could not locate schema file",
      });
      const sp2 = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "task",
            name: "编码-缺上下文",
            task: "更新订单表结构",
          },
        ],
      });
      const failedTask = sp2.agents[0]!;
      await waitFor(() => h.agents.findAgent(failedTask.id)?.status === "failed");
      expect(h.agents.findAgent(failedTask.id)?.failureReason).toBe("task_failed");

      await expect(h.agents.redispatch(failedTask.id)).rejects.toThrow(/task_failed/);

      // Modifying task brief (adding context via prompt) -> ALLOWED
      h.pushBehavior({ kind: "yield", data: { summary: "schema updated" } });
      const retriedWithContext = await h.agents.redispatch(failedTask.id, {
        prompt: "Schema 文件路径为 packages/store-api/src/index.ts",
      });
      await waitFor(() => h.agents.findAgent(retriedWithContext.id)?.status === "idle");
    } finally {
      h.cleanup();
    }
  });

  it("propagates runtime turn.end failureReason without natural language parsing and allows retrying transient failures (quota_model, timeout)", async () => {
    const h = createHarness();
    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "openai", id: "gpt-5.4" },
      });
      h.inbox.markUserAborted(lead.id);

      // 1. quota_model -> retryable as-is
      h.pushBehavior({
        kind: "runtime-error",
        error: "429 quota exceeded",
        failureReason: "quota_model",
      });
      const spQuota = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [{ agent: "scout", name: "检索-额度故障", task: "检查配置加载" }],
      });
      const quotaAgent = spQuota.agents[0]!;
      await waitFor(() => h.agents.findAgent(quotaAgent.id)?.status === "failed");
      expect(h.agents.findAgent(quotaAgent.id)?.failureReason).toBe("quota_model");

      h.pushBehavior({ kind: "yield", data: { summary: "ok after retry" } });
      const quotaRetry = await h.agents.redispatch(quotaAgent.id);
      await waitFor(() => h.agents.findAgent(quotaRetry.id)?.status === "idle");

      // 2. timeout -> retryable as-is (structured failureReason without parsing "timed out")
      h.pushBehavior({
        kind: "runtime-error",
        error: "Turn deadline exceeded",
        failureReason: "timeout",
      });
      const spTimeout = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [{ agent: "scout", name: "检索-超时故障", task: "检查网关超时" }],
      });
      const timeoutAgent = spTimeout.agents[0]!;
      await waitFor(() => h.agents.findAgent(timeoutAgent.id)?.status === "failed");
      expect(h.agents.findAgent(timeoutAgent.id)?.failureReason).toBe("timeout");

      h.pushBehavior({ kind: "yield", data: { summary: "ok after timeout" } });
      const timeoutRetry = await h.agents.redispatch(timeoutAgent.id);
      await waitFor(() => h.agents.findAgent(timeoutRetry.id)?.status === "idle");

      // 3. permission -> blocked on verbatim retry
      h.pushBehavior({
        kind: "runtime-error",
        error: "Tool permission denied",
        failureReason: "permission",
      });
      const spPerm = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [{ agent: "task", name: "编码-权限拒绝", task: "修改受保护分支配置" }],
      });
      const permAgent = spPerm.agents[0]!;
      await waitFor(() => h.agents.findAgent(permAgent.id)?.status === "failed");
      expect(h.agents.findAgent(permAgent.id)?.failureReason).toBe("permission");
      await expect(h.agents.redispatch(permAgent.id)).rejects.toThrow(/permission/);

      // 4. Untagged runtime error with capability-like wording is NOT parsed by natural language
      //    (falls back to structured default `task_failed`, never guesses `capability`)
      h.pushBehavior({
        kind: "runtime-error",
        error: "Read-only role cannot write files or execute commands",
      });
      const spUntagged = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [{ agent: "scout", name: "检索-未标注错误", task: "检查历史记录" }],
      });
      const untaggedAgent = spUntagged.agents[0]!;
      await waitFor(() => h.agents.findAgent(untaggedAgent.id)?.status === "failed");
      expect(h.agents.findAgent(untaggedAgent.id)?.failureReason).toBe("task_failed");

      // 5. Structured ModelService health (`quota-exhausted` / blocked) maps to `quota_model` without text parsing
      let providerExhausted = false;
      h.kernel.services.register(
        "models",
        {
          getProviderQuotaExhaustion: (provider: string) =>
            providerExhausted && provider === "openai"
              ? { reason: "quota-exhausted", until: Date.now() + 60_000 }
              : undefined,
          isModelBlocked: (provider: string) =>
            providerExhausted && provider === "openai",
        },
        "test",
      );
      h.pushBehavior({
        kind: "runtime-error",
        error: "Upstream failure without structured event reason",
        beforeError: () => {
          providerExhausted = true;
        },
      });
      const spHealth = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [{ agent: "scout", name: "检索-健康态配额", task: "检查模型健康态" }],
      });
      const healthAgent = spHealth.agents[0]!;
      await waitFor(() => h.agents.findAgent(healthAgent.id)?.status === "failed");
      expect(h.agents.findAgent(healthAgent.id)?.failureReason).toBe("quota_model");
      // Once provider recovers, quota_model from structured health is retryable as-is
      providerExhausted = false;
      h.pushBehavior({ kind: "yield", data: { summary: "retried ok" } });
      const healthRetry = await h.agents.redispatch(healthAgent.id);
      await waitFor(() => h.agents.findAgent(healthRetry.id)?.status === "idle");
    } finally {
      h.cleanup();
    }
  });
});

describe("UI action sync, duplicate in-flight guard, takeover & tellLead", () => {
  it("syncs user RPC redispatch/stop/switchModel/kill to lead non-waking inbox + timeline user_action without waking lead, and blocks duplicate dispatch", async () => {
    const h = createHarness();
    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "openai", id: "gpt-5.4" },
      });
      // Initial turn so leadRuntimeSessionId is live and idle
      await h.sessions.beginPrompt(lead.id, { text: "准备开始任务" });
      expect(h.leadPrompts).toHaveLength(1);

      // Spawn a running teammate
      h.pushBehavior({ kind: "hang" });
      const sp = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [{ agent: "task", name: "编码-发版脚本", task: "整理发版脚本清单" }],
      });
      const a1 = sp.agents[0]!;
      await waitFor(() => h.agents.findAgent(a1.id)?.status === "running");

      // 1. User switches model via RPC (no continue) -> non-waking notice + user_action timeline
      await h.commands.get("agents.switchModel")!.handler({
        id: a1.id,
        model: "openai/gpt-5.4",
      });

      // 2. User stops via RPC -> non-waking notice + user_action timeline
      await h.commands.get("agents.stop")!.handler({ id: a1.id });
      expect(h.agents.findAgent(a1.id)?.status).toBe("aborted");

      // 3. User redispatches via RPC -> spawns new running teammate + non-waking notice + user_action timeline
      h.pushBehavior({ kind: "hang" });
      const redispatched = (await h.commands.get("agents.redispatch")!.handler({
        id: a1.id,
      })) as { id: string; name: string; role: string };
      await waitFor(() => h.agents.findAgent(redispatched.id)?.status === "running");

      // Wait briefly to confirm none of the user actions woke the idle lead!
      await new Promise((r) => setTimeout(r, 60));
      expect(h.leadPrompts).toHaveLength(1);

      // Lead sees in-flight teammate guard: same role + same task -> REJECTED listing in-flight teammate
      await expect(
        h.agents.spawn({
          parentSessionId: lead.id,
          cwd: h.repoDir,
          tasks: [
            {
              agent: "task",
              name: "编码-重复派发",
              task: "整理发版脚本清单",
            },
          ],
        }),
      ).rejects.toThrow(new RegExp(redispatched.id));

      // Different role + same task -> ALLOWED with warning listing in-flight teammate
      h.pushBehavior({ kind: "yield", data: { summary: "reviewed in parallel" } });
      const diffRoleBatch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "scout",
            name: "检索-同任务不同角色",
            task: "整理发版脚本清单",
          },
        ],
      });
      expect(
        diffRoleBatch.warnings?.some((w) => w.includes(redispatched.id)),
      ).toBe(true);
      await waitFor(() => h.agents.findAgent(diffRoleBatch.agents[0]!.id)?.status === "idle");

      // Wait for scout's completion delivery (or clear waking agent.result) before checking non-waking drain
      const pendingBefore = await h.inbox.list(lead.id);
      const nonWakingNotices = pendingBefore.filter(
        (i) => i.kind === "system.notice" && i.payload.nonWaking === true,
      );
      expect(nonWakingNotices.length).toBeGreaterThanOrEqual(3);
      for (const n of nonWakingNotices) {
        expect(n.payload.priority).toBe("low");
        expect(String(n.payload.body)).toMatch(/^\d{2}:\d{2}\s+/);
        expect(String(n.payload.body)).toContain("用户");
      }

      // Timeline contains user_action events with from="user"
      const storedEvents = await readTeamStoredEvents(h.kernel, lead.id);
      const userEvents = storedEvents.filter(
        (e) => e.kind === "user_action" && e.from === "user",
      );
      expect(userEvents.length).toBeGreaterThanOrEqual(3);
      const projectedTimeline = await h.teamMode.timeline(lead.id);
      expect(
        projectedTimeline.events.some(
          (e) => e.kind === "user_action" && e.from === "user",
        ),
      ).toBe(true);

      // Lead's NEXT user turn drains non-waking user action notices into its prompt context!
      await h.sessions.beginPrompt(lead.id, { text: "继续推进下一步" });
      const nextLeadPrompt = h.leadPrompts[h.leadPrompts.length - 1]!;
      expect(nextLeadPrompt).toContain("继续推进下一步");
      expect(nextLeadPrompt).toContain("用户重新派发队员");
      expect(nextLeadPrompt).toContain("用户停止队员");
      expect(nextLeadPrompt).toContain("模型 →");

      // Clear any remaining waking agent.result from the scout spawned above so step 4/5 isolate user actions
      await h.inbox.clear(lead.id);

      // 4. User stops then kills remaining agent via RPC -> non-waking notice + user_action timeline
      await h.commands.get("agents.stop")!.handler({ id: redispatched.id });
      const promptsBeforeKill = h.leadPrompts.length;
      await h.commands.get("agents.kill")!.handler({ id: redispatched.id });
      await new Promise((r) => setTimeout(r, 40));
      expect(h.leadPrompts).toHaveLength(promptsBeforeKill);
      const afterKillTimeline = await readTeamStoredEvents(h.kernel, lead.id);
      expect(
        afterKillTimeline.some(
          (e) =>
            e.kind === "user_action" &&
            e.from === "user" &&
            e.summary.includes("终止"),
        ),
      ).toBe(true);

      // 5. User stopAll & killAll via RPC -> non-waking notices + user_action timeline without waking lead
      const leadPromptsBeforeBulk = h.leadPrompts.length;
      h.pushBehavior({ kind: "hang" });
      h.pushBehavior({ kind: "hang" });
      const bulkSp = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          { agent: "task", name: "编码-批量一", task: "批量任务一" },
          { agent: "task", name: "编码-批量二", task: "批量任务二" },
        ],
      });
      await waitFor(
        () =>
          h.agents.findAgent(bulkSp.agents[0]!.id)?.status === "running" &&
          h.agents.findAgent(bulkSp.agents[1]!.id)?.status === "running",
      );
      await h.commands.get("agents.stopAll")!.handler({ sessionId: lead.id });
      await h.commands.get("agents.killAll")!.handler({ sessionId: lead.id });
      await new Promise((r) => setTimeout(r, 40));
      expect(h.leadPrompts).toHaveLength(leadPromptsBeforeBulk);
      const bulkEvents = await readTeamStoredEvents(h.kernel, lead.id);
      expect(
        bulkEvents.some(
          (e) =>
            e.kind === "user_action" &&
            e.from === "user" &&
            e.summary.includes("全部停止"),
        ),
      ).toBe(true);
      expect(
        bulkEvents.some(
          (e) =>
            e.kind === "user_action" &&
            e.from === "user" &&
            e.summary.includes("全部终止"),
        ),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("records takenOverBy='lead' after lead handles a failure in a clean turn, and agents.tellLead wakes lead with takeover context", async () => {
    const h = createHarness();
    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "openai", id: "gpt-5.4" },
      });
      h.inbox.markUserAborted(lead.id);

      h.pushBehavior({
        kind: "yield-error",
        error: "Cannot write facts.md",
        failureReason: "capability",
      });
      const sp = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "reviewer",
            name: "评审-主控自接手",
            task: "写发版事实表",
          },
        ],
      });
      const failedId = sp.agents[0]!.id;
      await waitFor(() => h.agents.findAgent(failedId)?.status === "failed");
      expect(h.agents.findAgent(failedId)?.takenOverBy).toBeUndefined();

      // Deliver failure to lead -> lead runs clean turn without re-dispatching -> takenOverBy="lead"
      const delivered = await h.inbox.deliver(lead.id, { force: true });
      expect(delivered.delivered).toBe(true);
      await waitFor(() => h.agents.findAgent(failedId)?.takenOverBy === "lead");
      expect(typeof h.agents.findAgent(failedId)?.takenOverAt).toBe("number");

      // agents.tellLead enqueues a waking inbox message and returns { ok: true }
      const tellRes = (await h.commands.get("agents.tellLead")!.handler({
        id: failedId,
        note: "请确认 facts.md 是否已生成完毕",
      })) as { ok: boolean };
      expect(tellRes).toEqual({ ok: true });

      const allLeadInbox = await h.inbox.list(lead.id, { includeDelivered: true });
      const tellLeadMsg = allLeadInbox.find((i) =>
        i.sourceId.startsWith(`tell-lead:${failedId}:`),
      );
      expect(tellLeadMsg).toBeDefined();
      expect(isNonWakingInboxItem(tellLeadMsg!)).toBe(false);
      expect(String(tellLeadMsg!.payload.body)).toContain("评审-主控自接手");
      expect(String(tellLeadMsg!.payload.body)).toContain("主控接手");
      expect(String(tellLeadMsg!.payload.body)).toContain("请确认 facts.md 是否已生成完毕");

      // Delivering that waking message wakes the lead session
      const promptsBefore = h.leadPrompts.length;
      const deliveredTell = await h.inbox.deliver(lead.id, { force: true });
      expect(deliveredTell.delivered).toBe(true);
      await waitFor(() => h.leadPrompts.length > promptsBefore);
      const wokePrompt = h.leadPrompts[h.leadPrompts.length - 1]!;
      expect(wokePrompt).toContain("评审-主控自接手");
      expect(wokePrompt).toContain("请确认 facts.md 是否已生成完毕");
    } finally {
      h.cleanup();
    }
  });
});

describe("replay scenario and team.rules length guard", () => {
  it("replays the release facts-table scenario: rejects read-only dispatch pre-creation, then dispatches once to writable role", async () => {
    const h = createHarness();
    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "openai", id: "gpt-5.4" },
      });
      h.inbox.markUserAborted(lead.id);

      const factsTask = "运行 git log/diff 生成发版事实表 facts.md 与变更摘要文件";

      // Step 1: Attempting to assign write+exec facts-table task to read-only reviewer -> rejected before creation
      const rejected = await h.agentToolsProvider.callTool(
        {
          id: "tc_replay_1",
          name: "task",
          arguments: {
            tasks: [
              {
                agent: "reviewer",
                name: "评审-发版事实表",
                capabilities: ["write", "exec"],
                task: factsTask,
              },
            ],
          },
        },
        { cwd: h.repoDir, metadata: { sessionId: lead.id } },
      );
      expect(rejected.isError).toBe(true);
      expect(h.agents.listAgents({ sessionId: lead.id })).toHaveLength(0);

      // Step 2: Lead follows suggested capable role and dispatches once to writable `task`
      h.pushBehavior({
        kind: "yield",
        data: { summary: "facts.md and diff written cleanly" },
      });
      const accepted = await h.agentToolsProvider.callTool(
        {
          id: "tc_replay_2",
          name: "task",
          arguments: {
            tasks: [
              {
                agent: "task",
                name: "编码-发版事实表",
                capabilities: ["write", "exec"],
                task: factsTask,
              },
            ],
          },
        },
        { cwd: h.repoDir, metadata: { sessionId: lead.id } },
      );
      expect(accepted.isError).toBeFalsy();

      const allAgents = h.agents.listAgents({ sessionId: lead.id });
      expect(allAgents).toHaveLength(1);
      expect(allAgents[0]!.role).toBe("task");
      await waitFor(() => h.agents.findAgent(allAgents[0]!.id)?.status === "idle");
    } finally {
      h.cleanup();
    }
  });

  it("keeps team.rules no longer than before (<= 4828 chars) while covering all new dispatch rules in English", () => {
    const PREVIOUS_TEAM_RULES_LENGTH = 4828;
    const rules = BUILTIN_PROMPT_TEMPLATES["team.rules"].defaultContent;
    expect(rules.length).toBeLessThanOrEqual(PREVIOUS_TEAM_RULES_LENGTH);
    expect(/\p{Script=Han}/u.test(rules)).toBe(false);
    expect(rules).toContain("capabilities");
    expect(rules).toContain("read-only");
    expect(rules).toContain("failureReason");
    expect(rules).toContain("dependencies");
    expect(rules).toContain("warm context");
    expect(rules).toContain("new instructions");
    expect(rules).toContain("contract://<id>");
    expect(rules).toContain('read("team://roles")');
    expect(rules).toContain('read("team://guard")');
    expect(rules).toContain("team://rigor");
    expect(rules).toContain("team://plan");
    expect(rules).toContain("team://timeline");
    expect(rules).toContain("solo+verify");
  });
});
