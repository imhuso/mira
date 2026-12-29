import { execFileSync } from "node:child_process";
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
import { afterEach, describe, expect, it } from "vitest";
import { AgentService } from "../src/agent-service.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import {
  BUILTIN_PROMPT_TEMPLATES,
  LayeredConfigService,
  PromptTemplateRegistry,
} from "../src/config/index.ts";
import { GitService } from "../src/git-service.ts";
import { MiraConfigStore } from "../src/mira-config.ts";
import { RoleRegistry } from "../src/role-registry.ts";
import { registerTeamRpcCommands } from "../src/rpc/team-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";
import { SessionInboxService } from "../src/session-inbox.ts";
import { SessionService } from "../src/session-service.ts";
import {
  appendTeamStoredEvent,
  MAX_TEAM_EVENTS,
  readTeamStoredEvents,
} from "../src/team-events.ts";
import { TeamModeService } from "../src/team-mode-service.ts";
import { TeamWatchService } from "../src/team-watch-service.ts";
import { createCoreAgentToolsProvider } from "../src/tools/agent-tools.ts";
import { readInternalUrl, writeInternalUrl } from "../src/tools/internal-url.ts";
import { executeReadTool, READ_TOOL_DEFINITION } from "../src/tools/read-tool.ts";
import { executeWriteTool, WRITE_TOOL_DEFINITION } from "../src/tools/write-tool.ts";

interface HarnessSessionCall {
  readonly runtimeSessionId: string;
  readonly systemPrompt?: string;
  readonly text: string;
  readonly tools: readonly RuntimeSessionTool[];
}

function createScriptedRuntime(
  runtimeId: string,
  handler: (call: HarnessSessionCall) => Promise<void> | void,
) {
  let seq = 0;
  const promptsByRuntimeSession = new Map<string, string[]>();
  const toolsByRuntimeSession = new Map<string, readonly RuntimeSessionTool[]>();
  const systemPromptByRuntimeSession = new Map<string, string | undefined>();

  const runtime: AgentRuntime = {
    id: runtimeId,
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
        modelSwitchInTurn: false,
        permissionModes: ["default", "turbo"],
        contextShake: false,
        inProcessTools: true,
      };
    },
    async listModels() {
      return [{ id: "stub-model", name: "Stub Model", provider: "stub" }];
    },
    supportedApis() {
      return ["stub"];
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      const id = `${runtimeId}_sess_${++seq}`;
      toolsByRuntimeSession.set(id, [...(opts.tools ?? [])]);
      systemPromptByRuntimeSession.set(id, opts.systemPrompt);
      return makeSession(id);
    },
    async resumeSession(ref, opts): Promise<RuntimeSession> {
      toolsByRuntimeSession.set(ref.sessionId, [...(opts?.tools ?? [])]);
      if (opts?.systemPrompt !== undefined) {
        systemPromptByRuntimeSession.set(ref.sessionId, opts.systemPrompt);
      }
      return makeSession(ref.sessionId);
    },
  };

  function makeSession(id: string): RuntimeSession {
    return {
      ref: { runtimeId, sessionId: id },
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        const list = promptsByRuntimeSession.get(id) ?? [];
        list.push(input.text);
        promptsByRuntimeSession.set(id, list);
        const tools = toolsByRuntimeSession.get(id) ?? [];
        const systemPrompt = systemPromptByRuntimeSession.get(id);
        await handler({ runtimeSessionId: id, systemPrompt, text: input.text, tools });
        yield { type: "text.delta", text: "ok" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort(): Promise<void> {},
      async setModel(): Promise<void> {},
      async respond(): Promise<void> {},
      async dispose(): Promise<void> {},
      updateTools(tools: readonly RuntimeSessionTool[]): void {
        toolsByRuntimeSession.set(id, [...tools]);
      },
    };
  }

  return { runtime, promptsByRuntimeSession, toolsByRuntimeSession };
}

const tempDirs: string[] = [];

function makeGitRepo(prefix = "mira-direct-fix-"): {
  readonly homeDir: string;
  readonly repoDir: string;
  readonly configPath: string;
} {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(base);
  const homeDir = path.join(base, "home");
  const repoDir = path.join(base, "repo");
  fs.mkdirSync(path.join(homeDir, ".mira"), { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@mira.local"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Mira Test"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  const configPath = path.join(homeDir, ".mira", "config.yml");
  fs.writeFileSync(configPath, "language: zh-CN\n", "utf8");
  return { homeDir, repoDir, configPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function setupTeamHarness(options?: {
  readonly runtimeId?: string;
  readonly onTurn?: (
    ctx: {
      readonly sessions: SessionService;
      readonly agents: AgentService;
      readonly inbox: SessionInboxService;
      readonly kernel: ReturnType<typeof createKernel>;
    },
    call: HarnessSessionCall,
  ) => Promise<void> | void;
}) {
  const { homeDir, repoDir, configPath } = makeGitRepo();
  const runtimeId = options?.runtimeId ?? "pi";
  fs.writeFileSync(configPath, `language: zh-CN\nruntime: ${runtimeId}\n`, "utf8");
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
  const git = new GitService(configStore);
  if (!kernel.services.has("git")) {
    kernel.services.register("git", git, "core");
  }

  let sessions!: SessionService;
  let agents!: AgentService;
  let inbox!: SessionInboxService;

  const scripted = createScriptedRuntime(runtimeId, async (call) => {
    await options?.onTurn?.({ sessions, agents, inbox, kernel }, call);
  });
  kernel.services.register("runtime", scripted.runtime, "core");

  const agentToolsProvider = createCoreAgentToolsProvider(kernel);

  const extractArgs = (callOrArgs: unknown): Readonly<Record<string, unknown>> => {
    if (
      callOrArgs &&
      typeof callOrArgs === "object" &&
      "arguments" in (callOrArgs as Record<string, unknown>)
    ) {
      return ((callOrArgs as { arguments: Readonly<Record<string, unknown>> }).arguments ?? {});
    }
    return ((callOrArgs as Readonly<Record<string, unknown>>) ?? {});
  };

  const toToolCtx = (ctx: unknown): import("@mira/tool-api").ToolContext => {
    const rec = (ctx && typeof ctx === "object" ? ctx : {}) as Record<string, unknown>;
    const meta =
      rec.metadata && typeof rec.metadata === "object"
        ? (rec.metadata as Record<string, unknown>)
        : {};
    return {
      ...(typeof rec.cwd === "string" ? { cwd: rec.cwd } : {}),
      metadata: {
        ...meta,
        ...(typeof rec.sessionId === "string" ? { sessionId: rec.sessionId } : {}),
      },
    };
  };

  const buildRuntimeTools = async (): Promise<RuntimeSessionTool[]> => {
    const agentDefs = await agentToolsProvider.listTools();
    const noop = async () => ({ content: [{ type: "text" as const, text: "ok" }] });
    return [
      {
        name: READ_TOOL_DEFINITION.name,
        description: READ_TOOL_DEFINITION.description,
        inputSchema: READ_TOOL_DEFINITION.inputSchema,
        toolClass: "read-only",
        readOnlyHint: true,
        execute: async (call, ctx) =>
          executeReadTool(extractArgs(call), toToolCtx(ctx), kernel),
      },
      {
        name: WRITE_TOOL_DEFINITION.name,
        description: WRITE_TOOL_DEFINITION.description,
        inputSchema: WRITE_TOOL_DEFINITION.inputSchema,
        toolClass: "workspace-write",
        readOnlyHint: false,
        execute: async (call, ctx) =>
          executeWriteTool(extractArgs(call), toToolCtx(ctx), kernel),
      },
      {
        name: "bash",
        description: "bash",
        inputSchema: { type: "object" },
        toolClass: "exec",
        execute: noop,
      },
      ...agentDefs.map((def) => ({
        name: def.name,
        description: def.description,
        inputSchema: def.inputSchema,
        ...(typeof def.toolClass === "string" ? { toolClass: def.toolClass } : {}),
        execute: async (call: unknown, ctx?: unknown) =>
          agentToolsProvider.callTool(
            { id: `tc_${Date.now()}`, name: def.name, arguments: extractArgs(call) },
            toToolCtx(ctx),
          ),
      })),
    ];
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

  sessions = new SessionService(kernel);
  if (!kernel.services.has("sessions")) {
    kernel.services.register("sessions", sessions, "core");
  }

  inbox = new SessionInboxService(kernel, sessions, {
    configStore,
    getConfig: () => ({
      mergeWindowMs: 25,
      maxItemChars: 4000,
      userPromptFirst: false,
      steerWhileRunning: false,
      pauseAfterUserAbort: true,
    }),
  });
  if (!kernel.services.has("inbox")) {
    kernel.services.register("inbox", inbox, "core");
  }

  const roles = new RoleRegistry(kernel, { configStore, homeDir });
  if (!kernel.services.has("roles")) {
    kernel.services.register("roles", roles, "core");
  }

  agents = new AgentService(kernel, sessions, roles, inbox, { configStore });
  if (!kernel.services.has("agents")) {
    kernel.services.register("agents", agents, "core");
  }

  const teamMode = new TeamModeService(kernel);
  if (!kernel.services.has("teamMode")) {
    kernel.services.register("teamMode", teamMode, "core");
  }
  const teamWatch = new TeamWatchService(kernel);
  if (!kernel.services.has("teamWatch")) {
    kernel.services.register("teamWatch", teamWatch, "core");
  }

  const commands = new CoreCommandRegistry(kernel);
  registerTeamRpcCommands({
    kernel,
    commands,
    sessions,
    agents,
    inbox,
    roles,
    teamMode,
    teamWatch,
    configService,
    getConfigStore: () => configStore,
  } as unknown as RpcContext);

  return {
    homeDir,
    repoDir,
    configPath,
    kernel,
    configStore,
    configService,
    prompts,
    roles,
    sessions,
    inbox,
    agents,
    teamMode,
    teamWatch,
    commands,
    scripted,
    cleanup: () => {
      teamWatch.dispose();
      inbox.dispose();
      agents.dispose();
    },
  };
}

const VALID_FIX_PAYLOAD = JSON.stringify({
  verdict: "changes_requested",
  items: [
    {
      file: "app.ts",
      line: 1,
      problem: "缺少空会话回退判定",
      expected: "sessionId 为空时回落 deviceId",
      severity: "P1",
    },
  ],
  verify: "bun test app.test.ts",
});

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Team Mode v2.1 Direct-Fix Loop, agent.cc, and role capabilities", () => {
  it("keeps team.subagent byte-identical while declaring reviewsPeers on builtin reviewer, security-reviewer, and qa", async () => {
    expect(BUILTIN_PROMPT_TEMPLATES["team.subagent"].defaultContent).toBe(
      [
        "# Subagent Collaboration Contract",
        "",
        "- Stay strictly within your assigned role, working directory, and task scope.",
        "- Deliver your final result using the `yield` tool with structured data or a concise summary.",
        "- If you are blocked or need clarification, ask the lead agent via `ask` rather than guessing.",
        "- You may inspect sibling teammates in the same session via `read agent://<peer-name>/assignment|yield|diff|files`.",
        "- Never use `sleep` to poll or wait: run the command in the foreground with a larger bash `timeout` (max 600s), or use bash with `notify` regex or a `ready` probe.",
        "- Keep output focused and avoid redundant narration.",
      ].join("\n"),
    );

    const h = setupTeamHarness();
    try {
      const discovered = await h.roles.discoverRoles(h.repoDir);
      const reviewer = discovered.find((r) => r.name === "reviewer");
      const secReviewer = discovered.find((r) => r.name === "security-reviewer");
      const qa = discovered.find((r) => r.name === "qa");
      const task = discovered.find((r) => r.name === "task");
      const scout = discovered.find((r) => r.name === "scout");

      expect(reviewer?.reviewsPeers).toBe(true);
      expect(secReviewer?.reviewsPeers).toBe(true);
      expect(qa?.reviewsPeers).toBe(true);
      expect(task?.reviewsPeers).toBeUndefined();
      expect(scout?.reviewsPeers).toBeUndefined();

      // Custom arbitrary role with `reviewsPeers: true` in frontmatter works purely by capability (no role-name hardcoding)
      const agentsDir = path.join(h.repoDir, ".mira", "agents");
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentsDir, "audit-bot.md"),
        "---\nname: audit-bot\ndescription: Custom peer auditor\nreadOnly: true\nreviewsPeers: true\n---\nAudit code carefully.\n",
        "utf8",
      );
      const withCustom = await h.roles.discoverRoles(h.repoDir);
      expect(withCustom.find((r) => r.name === "audit-bot")?.reviewsPeers).toBe(true);
      const resolvedCustom = await h.roles.resolveForDispatch({
        roleName: "audit-bot",
        cwd: h.repoDir,
      });
      expect(resolvedCustom.role.body).toContain("/fix");
    } finally {
      h.cleanup();
    }
  });

  it("enforces all /fix boundaries: reviews vs /diff read vs no relation, non-reviewer reject, author->reviewer block, malformed body isError, and read-only virtual-URL write guard", async () => {
    const h = setupTeamHarness({
      onTurn: async (_ctx, call) => {
        const yieldTool = call.tools.find((t) => t.name === "yield");
        if (yieldTool) {
          await yieldTool.execute(
            { id: "y_auto", arguments: { data: { ok: true } } },
            {},
          );
        }
      },
    });

    try {
      // Reviewer dispatch requires a provable cross-vendor model.
      h.configService.set("team.verifier.models", ["openai/gpt-5.4"], {
        scope: "project",
        cwd: h.repoDir,
      });
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });
      h.inbox.markUserAborted(lead.id);

      const spawned = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "task",
            name: "编码-目标甲",
            task: "Edit app.ts",
            isolated: true,
          },
          {
            agent: "task",
            name: "编码-目标乙",
            task: "Edit secondary",
            isolated: true,
          },
        ],
      });
      const authorA = spawned.agents[0]!;
      const authorB = spawned.agents[1]!;
      await waitForCondition(
        () =>
          h.agents.findAgent(authorA.id)?.status === "idle" &&
          h.agents.findAgent(authorB.id)?.status === "idle",
      );

      // Spawn reviewer1 WITH explicit `reviews: ["编码-目标甲"]` and reviewer2 WITHOUT `reviews`
      const revSpawn = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "reviewer",
            name: "评审-有绑定",
            reviews: ["编码-目标甲"],
            task: "Review A",
          },
          {
            agent: "reviewer",
            name: "评审-无绑定",
            task: "Review without binding",
          },
        ],
      });
      const revBound = revSpawn.agents[0]!;
      const revUnbound = revSpawn.agents[1]!;
      await waitForCondition(
        () =>
          h.agents.findAgent(revBound.id)?.status === "idle" &&
          h.agents.findAgent(revUnbound.id)?.status === "idle",
      );
      await h.inbox.clear(lead.id, { includeDelivered: true });

      // Read-only `reviewer` receives virtual-URL-only `write` tool: refuses disk paths, allows virtual URLs
      const revRuntimeTools = Array.from(h.scripted.toolsByRuntimeSession.values()).find(
        (tools) =>
          tools.some((t) => t.name === "write") && !tools.some((t) => t.name === "bash"),
      );
      expect(revRuntimeTools).toBeDefined();
      const revWriteTool = revRuntimeTools!.find((t) => t.name === "write")!;
      const diskBlocked = await revWriteTool.execute(
        {
          id: "w_disk",
          arguments: {
            path: path.join(h.repoDir, "HACKED.txt"),
            content: "nope",
          },
        },
        {},
      );
      expect(diskBlocked).toMatchObject({ isError: true });
      expect(fs.existsSync(path.join(h.repoDir, "HACKED.txt"))).toBe(false);

      // 1. Non-reviewer role writing `/fix` -> rejected immediately (`isError: true`, NOT routed to lead)
      const nonRevFix = await writeInternalUrl(
        `agent://${authorB.name}/fix`,
        VALID_FIX_PAYLOAD,
        { cwd: h.repoDir, metadata: { sessionId: authorA.childSessionId } },
        h.kernel,
      );
      expect(nonRevFix?.isError).toBe(true);
      expect(await h.inbox.pendingCount(lead.id)).toBe(0);

      // 2. Author -> Reviewer normal write -> intercepted and routed to lead inbox
      const authorToRev = await writeInternalUrl(
        `agent://${revBound.name}`,
        "我修好了请你看看",
        { cwd: h.repoDir, metadata: { sessionId: authorA.childSessionId } },
        h.kernel,
      );
      expect(authorToRev?.isError).toBeFalsy();
      let pending = await h.inbox.list(lead.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.kind).toBe("agent.message");
      expect(pending[0]?.payload.interceptedPeerWrite).toBe(true);
      await h.inbox.clear(lead.id, { includeDelivered: true });

      // 3. Reviewer plain `write agent://<author>` (non-`/fix`) -> still intercepted to lead
      const plainRevWrite = await writeInternalUrl(
        `agent://${authorA.name}`,
        "顺便改一下",
        { cwd: h.repoDir, metadata: { sessionId: revBound.childSessionId } },
        h.kernel,
      );
      expect(plainRevWrite?.isError).toBeFalsy();
      pending = await h.inbox.list(lead.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload.interceptedPeerWrite).toBe(true);
      await h.inbox.clear(lead.id, { includeDelivered: true });

      // 4. Malformed `/fix` body -> `isError: true`, does NOT route to lead
      const badJsonRes = await writeInternalUrl(
        `agent://${authorA.name}/fix`,
        '{"verdict":"changes_requested","items":[]}',
        { cwd: h.repoDir, metadata: { sessionId: revBound.childSessionId } },
        h.kernel,
      );
      expect(badJsonRes?.isError).toBe(true);
      expect(await h.inbox.pendingCount(lead.id)).toBe(0);

      // 5. Reviewer with NEITHER `reviews` NOR `/diff` read -> intercepted and routed to lead
      const noRelRes = await writeInternalUrl(
        `agent://${authorB.name}/fix`,
        VALID_FIX_PAYLOAD,
        { cwd: h.repoDir, metadata: { sessionId: revUnbound.childSessionId } },
        h.kernel,
      );
      expect(noRelRes?.isError).toBeFalsy();
      pending = await h.inbox.list(lead.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.kind).toBe("agent.message");
      expect(pending[0]?.payload.interceptedPeerWrite).toBe(true);
      expect(h.agents.findAgent(authorB.id)?.continuationCount).toBe(0);
      await h.inbox.clear(lead.id, { includeDelivered: true });

      // 6. Reviewer WITH `reviews` -> direct fix wakes authorA and puts non-waking `agent.cc` in lead inbox!
      const boundFixRes = await writeInternalUrl(
        `agent://${authorA.name}/fix`,
        VALID_FIX_PAYLOAD,
        { cwd: h.repoDir, metadata: { sessionId: revBound.childSessionId } },
        h.kernel,
      );
      expect(boundFixRes?.isError).toBeFalsy();
      await waitForCondition(
        () => (h.agents.findAgent(authorA.id)?.continuationCount ?? 0) >= 1,
      );
      pending = await h.inbox.list(lead.id);
      expect(pending.some((i) => i.kind === "agent.cc")).toBe(true);
      await h.inbox.clear(lead.id, { includeDelivered: true });

      // 7. Reviewer WITHOUT `reviews` reads `agent://<authorB>/diff` -> establishes `reviewedTargets` -> direct fix succeeds!
      const diffRead = await readInternalUrl(
        `agent://${authorB.name}/diff`,
        { cwd: h.repoDir, metadata: { sessionId: revUnbound.childSessionId } },
        h.kernel,
      );
      expect(diffRead?.isError).toBeFalsy();
      expect(h.agents.findAgent(revUnbound.id)?.reviewedTargets).toContain(authorB.id);

      const afterDiffFixRes = await writeInternalUrl(
        `agent://${authorB.name}/fix`,
        VALID_FIX_PAYLOAD,
        { cwd: h.repoDir, metadata: { sessionId: revUnbound.childSessionId } },
        h.kernel,
      );
      expect(afterDiffFixRes?.isError).toBeFalsy();
      await waitForCondition(
        () => (h.agents.findAgent(authorB.id)?.continuationCount ?? 0) >= 1,
      );

      // 8. `team.directFix.set` command toggle disables direct fix and falls back to v2 lead routing
      const toggleOff = await h.commands.get("team.directFix.set")!.handler({
        enabled: false,
        scope: "local",
        cwd: h.repoDir,
      });
      expect(toggleOff).toMatchObject({ ok: true, effective: false });
      await waitForCondition(() => h.agents.findAgent(authorB.id)?.status === "idle");
      await h.inbox.clear(lead.id, { includeDelivered: true });

      const prevContB = h.agents.findAgent(authorB.id)!.continuationCount;
      const fallbackRes = await writeInternalUrl(
        `agent://${authorB.name}/fix`,
        VALID_FIX_PAYLOAD,
        { cwd: h.repoDir, metadata: { sessionId: revUnbound.childSessionId } },
        h.kernel,
      );
      expect(fallbackRes?.isError).toBeFalsy();
      expect(h.agents.findAgent(authorB.id)?.continuationCount).toBe(prevContB);
      pending = await h.inbox.list(lead.id);
      expect(pending[0]?.kind).toBe("agent.message");
      expect(pending[0]?.payload.interceptedPeerWrite).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("runs full direct-fix -> auto-recheck -> round-3 escalation loop, silent agent.cc bundling, and reclaimed-author fallback across Dim runtime", async () => {
    let leadPromptCount = 0;
    const leadDeliveredTexts: string[] = [];
    let qaMode: "request_fix" | "approve" = "request_fix";

    const h = setupTeamHarness({
      // Explicitly use `"dim"` runtimeId to verify zero runtime-ID hardcoding!
      runtimeId: "dim",
      onTurn: async ({ agents, kernel }, call) => {
        const yieldTool = call.tools.find((t) => t.name === "yield");
        if (!yieldTool) {
          // Lead session turn!
          leadPromptCount += 1;
          leadDeliveredTexts.push(call.text);
          return;
        }
        const isQaSession =
          call.systemPrompt?.includes("角色：qa") ||
          call.systemPrompt?.includes("Role: qa");
        const qaAgent = agents.listAgents().find((a) => a.role === "qa");
        const coderAgent = agents.listAgents().find((a) => a.role === "task");

        if (isQaSession && qaAgent && coderAgent) {
          if (qaMode === "request_fix") {
            const writeTool = call.tools.find((t) => t.name === "write")!;
            await writeTool.execute(
              {
                id: "w_fix",
                arguments: {
                  path: `agent://${coderAgent.name}/fix`,
                  content: VALID_FIX_PAYLOAD,
                },
              },
              {},
            );
          } else {
            await yieldTool.execute(
              {
                id: "y_qa",
                arguments: {
                  data: { verdict: "approved", summary: "复核全部通过" },
                },
              },
              {},
            );
          }
          return;
        }
        void kernel;

        // Coder turn: yield fix
        await yieldTool.execute(
          { id: "y_coder", arguments: { data: { fixed: true } } },
          {},
        );
      },
    });

    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
      });

      // First verify `agent.cc` alone NEVER wakes the lead!
      await h.inbox.enqueue({
        sessionId: lead.id,
        kind: "agent.cc",
        sourceId: "agent_qa_probe",
        payload: {
          title: "测试-探针 → 编码-探针",
          name: "测试-探针",
          body: "测试-探针 → 编码-探针 直返 1 项（第 1/2 轮）",
        },
      });
      await new Promise((r) => setTimeout(r, 90));
      expect(leadPromptCount).toBe(0);
      expect(await h.inbox.pendingCount(lead.id)).toBe(1);

      // Now dispatch coder + qa(reviews: ["编码-闭环"]) together (`solo+verify` pattern)!
      // Round 1: coder yields -> qa runs -> qa sends /fix #1 -> coder yields -> auto-wakes qa!
      // Flip `qaMode` to "approve" right after /fix #1 is dispatched so qa approves on recheck!
      let fixEventsSeen = 0;
      const unsub = h.kernel.events.on("team.timeline.updated", (raw) => {
        const payload = raw as { event?: { kind?: string } };
        if (payload?.event?.kind === "fix") {
          fixEventsSeen += 1;
          if (fixEventsSeen === 1) {
            qaMode = "approve";
          }
        }
      });

      const batch = await h.agents.spawn({
        parentSessionId: lead.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "task",
            name: "编码-闭环",
            task: "实现订单校验",
            isolated: true,
          },
          {
            agent: "qa",
            name: "测试-复核",
            reviews: ["编码-闭环"],
            task: "测试验收编码-闭环",
          },
        ],
      });
      const coder = batch.agents[0]!;
      const qa = batch.agents[1]!;

      // Wait for Lead to be woken ONCE at the very end when qa approves!
      await waitForCondition(() => leadPromptCount >= 1, 4000);
      unsub();

      expect(leadPromptCount).toBe(1);
      expect(h.agents.findAgent(coder.id)?.continuationCount).toBe(1);
      expect(h.agents.findAgent(qa.id)?.continuationCount).toBe(1);
      // Both the earlier `agent.cc` items AND the final approval appear in that single lead wake!
      expect(leadDeliveredTexts[0]).toContain("直返 1 项（第 1/2 轮）");
      expect(leadDeliveredTexts[0]).toContain("复核全部通过");

      const storedTimeline = await readTeamStoredEvents(h.kernel, lead.id);
      expect(storedTimeline.map((e) => e.kind)).toContain("fix");
      expect(storedTimeline.map((e) => e.kind)).toContain("recheck");

      // Now test Round 2 & Round 3 Escalation on the same pair:
      // Currently coder has `rounds: 1` from qa. Send Round 2 `/fix`, wait for coder + qa recheck, then Round 3 `/fix` -> must ESCALATE without waking coder!
      h.inbox.markUserAborted(lead.id);
      await h.inbox.clear(lead.id, { includeDelivered: true });

      const qaChildSessionId = h.agents.findAgent(qa.id)!.childSessionId!;
      expect(qaChildSessionId).toBeTruthy();

      const round2Res = await writeInternalUrl(
        `agent://${coder.name}/fix`,
        VALID_FIX_PAYLOAD,
        { cwd: h.repoDir, metadata: { sessionId: qaChildSessionId } },
        h.kernel,
      );
      expect(round2Res?.isError).toBeFalsy();
      await waitForCondition(
        () =>
          h.agents.findAgent(coder.id)?.status === "idle" &&
          (h.agents.findAgent(coder.id)?.continuationCount ?? 0) === 2,
      );
      await waitForCondition(() => h.agents.findAgent(qa.id)?.status === "idle");

      const contBeforeRound3 = h.agents.findAgent(coder.id)!.continuationCount;
      const round3Res = await writeInternalUrl(
        `agent://${coder.name}/fix`,
        VALID_FIX_PAYLOAD,
        { cwd: h.repoDir, metadata: { sessionId: qaChildSessionId } },
        h.kernel,
      );
      expect(round3Res?.isError).toBeFalsy();
      // Author was NOT woken on round 3!
      expect(h.agents.findAgent(coder.id)?.continuationCount).toBe(contBeforeRound3);
      const pendingAfterEscalate = await h.inbox.list(lead.id);
      const escalatedItem = pendingAfterEscalate.find(
        (i) => i.kind === "agent.message" && i.payload.escalation === "fix_rounds_exceeded",
      );
      expect(escalatedItem).toBeDefined();
      expect(Array.isArray(escalatedItem?.payload.previousRounds)).toBe(true);
      expect(((escalatedItem?.payload.previousRounds ?? []) as unknown[]).length).toBe(2);

      // Lead follow-up via agent://<name> message MUST NOT clear directFix rounds!
      await h.agents.message(coder.id, "主控追问进展，保留返修轮次计数");
      await waitForCondition(() => h.agents.findAgent(coder.id)?.status === "idle");
      expect(h.agents.findAgent(coder.id)?.directFix?.[qa.id]?.rounds).toBe(2);

      // Lead re-dispatching author (--in-place) resets directFix rounds to 0!
      await h.agents.redispatch(coder.id, {
        inPlace: true,
        prompt: "主控下达全新任务书，清零历史返修计数",
      });
      await waitForCondition(() => h.agents.findAgent(coder.id)?.status === "idle");
      expect(h.agents.findAgent(coder.id)?.directFix).toBeUndefined();

      // Reclaimed working copy / expired author -> routes to lead with "作者已回收，已转主控重派", never throws ENOENT!
      const iso = h.agents.findAgent(coder.id)?.isolation as
        | { worktreePath?: string }
        | undefined;
      if (iso?.worktreePath && fs.existsSync(iso.worktreePath)) {
        fs.rmSync(iso.worktreePath, { recursive: true, force: true });
      }
      await h.inbox.clear(lead.id, { includeDelivered: true });
      const reclaimedRes = await writeInternalUrl(
        `agent://${coder.name}/fix`,
        VALID_FIX_PAYLOAD,
        { cwd: h.repoDir, metadata: { sessionId: qaChildSessionId } },
        h.kernel,
      );
      expect(reclaimedRes?.isError).toBeFalsy();
      const reclaimedText =
        reclaimedRes?.content[0]?.type === "text" ? reclaimedRes.content[0].text : "";
      expect(reclaimedText).toContain("Author working copy was reclaimed; routed to the lead session for re-dispatch");
      const reclaimedInbox = await h.inbox.list(lead.id);
      expect(reclaimedInbox).toHaveLength(1);
      expect(reclaimedInbox[0]?.payload.authorReclaimed).toBe(true);

      // Ring buffer `team_events:<root>` isolates across root sessions and truncates oldest beyond 500 items
      for (let idx = 0; idx < 515; idx += 1) {
        await appendTeamStoredEvent(h.kernel, "root-ring-a", {
          at: 1000 + idx,
          kind: "fix",
          from: "qa-a",
          to: "coder-a",
          summary: `event-${idx}`,
          ref: "agent://coder-a",
        });
      }
      await appendTeamStoredEvent(h.kernel, "root-ring-b", {
        at: 9999,
        kind: "fix",
        from: "qa-b",
        to: "coder-b",
        summary: "only-b",
        ref: "agent://coder-b",
      });
      const eventsA = await readTeamStoredEvents(h.kernel, "root-ring-a");
      const eventsB = await readTeamStoredEvents(h.kernel, "root-ring-b");
      expect(eventsA).toHaveLength(MAX_TEAM_EVENTS);
      expect(eventsA[0]?.summary).toBe("event-15");
      expect(eventsA[MAX_TEAM_EVENTS - 1]?.summary).toBe("event-514");
      expect(eventsB).toHaveLength(1);
      expect(eventsB[0]?.summary).toBe("only-b");
    } finally {
      h.cleanup();
    }
  });
});
