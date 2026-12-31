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
} from "@mira/runtime-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  MiraConfigStore,
  PromptTemplateRegistry,
  RoleRegistry,
  SessionInboxService,
  SessionService,
  createCoreAgentToolsProvider,
} from "../src/index.ts";
import {
  clampSubagentPermissionMode,
  loadRolePrompt,
} from "../src/subagent-helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("subagent-helpers", () => {
  it("clamps child permission modes so they never exceed the parent mode", () => {
    expect(clampSubagentPermissionMode(undefined, "default")).toBe("default");
    expect(clampSubagentPermissionMode("turbo", "review")).toBe("review");
    expect(clampSubagentPermissionMode("auto", "default")).toBe("default");
    expect(clampSubagentPermissionMode("review", "turbo")).toBe("review");
    expect(clampSubagentPermissionMode("default", "auto")).toBe("default");
    expect(clampSubagentPermissionMode("turbo", "turbo")).toBe("turbo");
  });

  it("loads role prompt markdown from workspace .mira/agents or agents/ directories", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-role-prompt-"));
    tempDirs.push(tmpDir);
    const agentsDir = path.join(tmpDir, ".mira", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, "reviewer.md"),
      "Review all changes carefully.\n",
      "utf8",
    );
    expect(loadRolePrompt("reviewer", tmpDir)).toBe(
      "Review all changes carefully.",
    );
    expect(loadRolePrompt("nonexistent-role-xyz", tmpDir)).toBeUndefined();
  });
});

function createReadOnlyDispatchHarness() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ro-dispatch-"));
  tempDirs.push(base);
  const homeDir = path.join(base, "home");
  const repoDir = path.join(base, "repo");
  fs.mkdirSync(path.join(homeDir, ".mira"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".mira", "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".mira", "agents", "ops-custom.md"),
    [
      "---",
      "name: ops-custom",
      "description: Custom ops role that can normally write and spawn",
      "readOnly: false",
      "reviewsPeers: true",
      "spawns: \"*\"",
      "tools:",
      "  - read",
      "  - bash",
      "  - write",
      "  - edit",
      "  - task",
      "  - mcp_read_only",
      "  - mcp_writer",
      "---",
      "Collect metrics or apply ops changes.",
      "",
    ].join("\n"),
    "utf8",
  );

  const configPath = path.join(homeDir, ".mira", "config.yml");
  fs.writeFileSync(
    configPath,
    [
      "language: en",
      "runtime: stub",
      "retry:",
      "  enabled: false",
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

  const noop = async () => ({ content: [{ type: "text" as const, text: "ok" }] });
  const stubTool = (
    name: string,
    extra: Partial<Pick<RuntimeSessionTool, "toolClass" | "readOnlyHint">> = {},
  ): RuntimeSessionTool => ({
    name,
    description: name,
    inputSchema: { type: "object" },
    execute: noop,
    ...extra,
  });

  const extraTools: RuntimeSessionTool[] = [
    stubTool("read", { toolClass: "read-only", readOnlyHint: true }),
    stubTool("bash", { toolClass: "exec", readOnlyHint: false }),
    stubTool("write", { toolClass: "workspace-write", readOnlyHint: false }),
    stubTool("edit", { toolClass: "workspace-write", readOnlyHint: false }),
    stubTool("mcp_read_only", { readOnlyHint: true }),
    stubTool("mcp_writer", { readOnlyHint: false }),
  ];

  const createdOpts: SessionOptions[] = [];
  let seq = 0;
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
      return [{ id: "gpt-5.4", name: "GPT 5.4", provider: "openai" }];
    },
    supportedApis() {
      return ["stub"];
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      createdOpts.push(opts);
      const id = `stub_${++seq}`;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession(ref): Promise<RuntimeSession> {
      return {
        ref,
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
  };
  kernel.services.register("runtime", runtime, "core");

  const agentToolsProvider = createCoreAgentToolsProvider(kernel);
  const buildRuntimeTools = async (): Promise<RuntimeSessionTool[]> => {
    const defs = await agentToolsProvider.listTools();
    return [
      ...extraTools,
      ...defs.map((def) => ({
        name: def.name,
        description: def.description,
        inputSchema: def.inputSchema,
        ...(typeof def.toolClass === "string" ? { toolClass: def.toolClass } : {}),
        ...(def.annotations?.readOnlyHint !== undefined
          ? { readOnlyHint: def.annotations.readOnlyHint }
          : {}),
        execute: async (call: { id: string; arguments: Record<string, unknown> }, ctx?: { cwd?: string; sessionId?: string }) =>
          agentToolsProvider.callTool(
            { id: call.id, name: def.name, arguments: call.arguments },
            {
              ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
              metadata: { ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}) },
            },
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

  return { repoDir, sessions, agents, agentToolsProvider, createdOpts };
}

describe("enforced readOnly task dispatches (#181)", () => {
  it("strips write/exec/spawn/non-read-only tools on a writable role while keeping read and readOnlyHint tools", async () => {
    const h = createReadOnlyDispatchHarness();
    const lead = await h.sessions.createSession({ cwd: h.repoDir });

    const res = await h.agents.spawn({
      parentSessionId: lead.id,
      tasks: [
        {
          agent: "ops-custom",
          name: "运维-只读采集",
          readOnly: true,
          task: "Collect metrics only.",
        },
      ],
    });
    expect(res.agents).toHaveLength(1);
    expect(res.autoIsolatedAgentIds).toBeUndefined();

    await vi.waitFor(() => {
      expect(h.createdOpts.some((o) => o.metadata?.isSubagent === true)).toBe(true);
    });
    const childOpts = h.createdOpts.find((o) => o.metadata?.isSubagent === true)!;
    expect(childOpts.metadata).toMatchObject({
      readOnly: true,
      canSpawn: false,
      reviewsPeers: false,
    });
    const toolNames = new Set((childOpts.tools ?? []).map((t) => t.name));
    expect(toolNames.has("read")).toBe(true);
    expect(toolNames.has("mcp_read_only")).toBe(true);
    expect(toolNames.has("yield")).toBe(true);
    expect(toolNames.has("bash")).toBe(false);
    expect(toolNames.has("write")).toBe(false);
    expect(toolNames.has("edit")).toBe(false);
    expect(toolNames.has("task")).toBe(false);
    expect(toolNames.has("mcp_writer")).toBe(false);
  });

  it("rejects readOnly: true when write or exec capabilities are declared", async () => {
    const h = createReadOnlyDispatchHarness();
    const lead = await h.sessions.createSession({ cwd: h.repoDir });

    await expect(
      h.agents.spawn({
        parentSessionId: lead.id,
        tasks: [
          {
            agent: "ops-custom",
            name: "运维-冲突能力",
            readOnly: true,
            capabilities: ["write"],
            task: "Try writing.",
          },
        ],
      }),
    ).rejects.toThrow(/lacks required capabilities/);

    await expect(
      h.agents.spawn({
        parentSessionId: lead.id,
        tasks: [
          {
            agent: "ops-custom",
            name: "运维-冲突执行",
            readOnly: true,
            capabilities: ["exec"],
            task: "Try exec.",
          },
        ],
      }),
    ).rejects.toThrow(/lacks required capabilities/);
  });

  it("propagates top-level readOnly and honors per-item readOnly: false override in task tool", async () => {
    const h = createReadOnlyDispatchHarness();
    const lead = await h.sessions.createSession({ cwd: h.repoDir });
    const spawnSpy = vi.spyOn(h.agents, "spawn").mockResolvedValue({
      batchId: "b1",
      agents: [],
    });

    await h.agentToolsProvider.callTool(
      {
        id: "c1",
        name: "task",
        arguments: {
          agent: "ops-custom",
          readOnly: true,
          tasks: [
            { name: "运维-继承", task: "Read A" },
            { name: "运维-覆盖", readOnly: false, task: "Write B" },
          ],
        },
      },
      { cwd: h.repoDir, metadata: { sessionId: lead.id } },
    );

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy.mock.calls[0]?.[0].tasks).toMatchObject([
      { name: "运维-继承", readOnly: true },
      { name: "运维-覆盖", readOnly: false },
    ]);
  });
});
