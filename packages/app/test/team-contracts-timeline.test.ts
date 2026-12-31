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
import { addQaRole } from "./qa-role.ts";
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

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setupHarness(options?: {
  readonly runtimeId?: string;
  readonly onPrompt?: (
    runtimeSessionId: string,
    text: string,
    tools: readonly RuntimeSessionTool[],
  ) => Promise<void> | void;
}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mira-contracts-tl-"));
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
  fs.writeFileSync(path.join(repoDir, "index.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  const runtimeId = options?.runtimeId ?? "pi";
  const configPath = path.join(homeDir, ".mira", "config.yml");
  fs.writeFileSync(configPath, `language: zh-CN\nruntime: ${runtimeId}\n`, "utf8");

  const kernel = createKernel();
  const configStore = new MiraConfigStore(configPath);
  const configService = new LayeredConfigService({
    globalConfigPath: configPath,
    homeDir,
  });
  const prompts = new PromptTemplateRegistry({ miraHomeDir: homeDir });
  const git = new GitService(configStore);
  kernel.services.register("mira.config.store", configStore, "core");
  kernel.services.register("config.layered", configService, "core");
  kernel.services.register("prompts.registry", prompts, "core");
  kernel.services.register("git", git, "core");

  let seq = 0;
  const toolsByRuntimeSession = new Map<string, readonly RuntimeSessionTool[]>();
  const promptsByRuntimeSession = new Map<string, string[]>();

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
      const id = `${runtimeId}_s_${++seq}`;
      toolsByRuntimeSession.set(id, [...(opts.tools ?? [])]);
      return makeRuntimeSession(id);
    },
    async resumeSession(ref, opts): Promise<RuntimeSession> {
      toolsByRuntimeSession.set(ref.sessionId, [...(opts?.tools ?? [])]);
      return makeRuntimeSession(ref.sessionId);
    },
  };

  function makeRuntimeSession(id: string): RuntimeSession {
    return {
      ref: { runtimeId, sessionId: id },
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        const list = promptsByRuntimeSession.get(id) ?? [];
        list.push(input.text);
        promptsByRuntimeSession.set(id, list);
        const tools = toolsByRuntimeSession.get(id) ?? [];
        await options?.onPrompt?.(id, input.text, tools);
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

  kernel.services.register("runtime", runtime, "core");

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

  const sessions = new SessionService(kernel);
  const inbox = new SessionInboxService(kernel, sessions, {
    configStore,
    getConfig: () => ({
      mergeWindowMs: 20,
      maxItemChars: 4000,
      userPromptFirst: false,
      steerWhileRunning: false,
      pauseAfterUserAbort: true,
    }),
  });
  addQaRole(kernel);
  const roles = new RoleRegistry(kernel, { configStore, homeDir });
  if (!kernel.services.has("inbox")) {
    kernel.services.register("inbox", inbox, "core");
  }
  if (!kernel.services.has("roles")) {
    kernel.services.register("roles", roles, "core");
  }
  const agents = new AgentService(kernel, sessions, roles, inbox, { configStore });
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
    repoDir,
    kernel,
    sessions,
    inbox,
    agents,
    teamMode,
    commands,
    promptsByRuntimeSession,
    cleanup: () => {
      teamWatch.dispose();
      inbox.dispose();
      agents.dispose();
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Team Mode v2.1 Contracts Zone & Projected Team Timeline", () => {
  it("auto-bumps contract version on body change, keeps version when unchanged, retains 5 versions, enforces 4 KB limit, and notifies only non-terminal referencing teammates", async () => {
    expect(BUILTIN_PROMPT_TEMPLATES["team.subagent"].defaultContent).not.toContain("contract://");
    expect(BUILTIN_PROMPT_TEMPLATES["team.rules"].defaultContent).toContain("contract://<id>");

    const h = setupHarness({
      runtimeId: "dim",
      onPrompt: async (_rtSid, _text, tools) => {
        const yieldTool = tools.find((t) => t.name === "yield");
        if (yieldTool) {
          await yieldTool.execute({ id: "y1", arguments: { data: { ok: true } } }, {});
        }
      },
    });

    try {
      const leadA = await h.sessions.createSession({ cwd: h.repoDir });
      const leadB = await h.sessions.createSession({ cwd: h.repoDir });
      h.inbox.markUserAborted(leadA.id);

      // 1. Reject single contract body > 4 KB
      await expect(
        h.commands.get("team.plan.set")!.handler({
          sessionId: leadA.id,
          goal: "超长契约拦截",
          contracts: JSON.stringify([
            {
              id: "huge-api",
              title: "Huge",
              body: "x".repeat(4100),
              owners: ["编码-后端"],
            },
          ]),
        }),
      ).rejects.toThrow(/4096/);

      // 2. Initial v1 contract publish via `team.plan.set --contracts`
      await h.commands.get("team.plan.set")!.handler({
        sessionId: leadA.id,
        shape: "swarm",
        deviationReason: "前后端可并行",
        goal: "跨前后端订单需求",
        threads: JSON.stringify([
          { id: "backend", title: "订单服务", tasks: ["编码-后端切片"] },
          { id: "frontend", title: "前端页面", tasks: ["编码-前端切片"] },
        ]),
        contracts: JSON.stringify([
          {
            id: "order-dto",
            title: "订单响应结构",
            body: "interface OrderDto { id: string; amount: number; }",
            owners: ["编码-后端切片"],
          },
        ]),
      });

      const v1Lookup = (await h.commands.get("team.contract.get")!.handler({
        sessionId: leadA.id,
        id: "order-dto",
      })) as { found: boolean; latestVersion: number; contract: { body: string } };
      expect(v1Lookup.found).toBe(true);
      expect(v1Lookup.latestVersion).toBe(1);
      expect(v1Lookup.contract.body).toContain("amount: number");

      // Cross-root-session isolation: leadB cannot read leadA's contract://order-dto
      const crossRead = await readInternalUrl(
        "contract://order-dto",
        { cwd: h.repoDir, metadata: { sessionId: leadB.id } },
        h.kernel,
      );
      expect(crossRead?.isError).toBe(true);

      // Spawn 3 teammates:
      // - `编码-后端切片`: references `contract://order-dto` (stays idle/non-terminal -> SHOULD receive notice)
      // - `编码-无关切片`: does NOT reference `contract://order-dto` (-> MUST NOT receive notice)
      // - `编码-已收尾切片`: references `contract://order-dto@1` but killed (-> terminal -> MUST NOT receive notice)
      const spawned = await h.agents.spawn({
        parentSessionId: leadA.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "task",
            name: "编码-后端切片",
            isolated: true,
            task: "按 contract://order-dto 实现订单查询接口",
          },
          {
            agent: "task",
            name: "编码-无关切片",
            isolated: true,
            task: "清理日志格式，不涉及订单契约",
          },
          {
            agent: "task",
            name: "编码-已收尾切片",
            isolated: true,
            task: "读取 contract://order-dto@1 生成旧快照",
          },
        ],
      });
      const refAgent = spawned.agents[0]!;
      const unrelatedAgent = spawned.agents[1]!;
      const killedAgent = spawned.agents[2]!;

      await waitFor(
        () =>
          h.agents.findAgent(refAgent.id)?.status === "idle" &&
          h.agents.findAgent(unrelatedAgent.id)?.status === "idle" &&
          h.agents.findAgent(killedAgent.id)?.status === "idle",
      );
      await h.agents.kill(killedAgent.id);

      // Teammate can read `contract://order-dto` directly
      const refChildSid = h.agents.findAgent(refAgent.id)!.childSessionId!;
      const readLatest = await readInternalUrl(
        "contract://order-dto",
        { cwd: h.repoDir, metadata: { sessionId: refChildSid } },
        h.kernel,
      );
      expect(readLatest?.isError).toBeFalsy();
      const readLatestText =
        readLatest?.content[0]?.type === "text" ? readLatest.content[0].text : "";
      expect(readLatestText).toContain("contract://order-dto@1");

      // 3. Updating title/owners WITHOUT changing `body` -> MUST NOT bump version or notify teammates!
      await h.commands.get("team.plan.set")!.handler({
        sessionId: leadA.id,
        contracts: JSON.stringify([
          {
            id: "order-dto",
            title: "订单响应结构（补充负责人）",
            body: "interface OrderDto { id: string; amount: number; }",
            owners: ["编码-后端切片", "编码-前端切片"],
          },
        ]),
      });
      const unchangedLookup = (await h.commands.get("team.contract.get")!.handler({
        sessionId: leadA.id,
        id: "order-dto",
      })) as { latestVersion: number };
      expect(unchangedLookup.latestVersion).toBe(1);
      expect(h.agents.findAgent(refAgent.id)?.continuationCount).toBe(0);

      // 4. Changing `body` -> auto-bumps to v2 AND notifies ONLY `编码-后端切片`!
      await h.commands.get("team.plan.set")!.handler({
        sessionId: leadA.id,
        contracts: JSON.stringify([
          {
            id: "order-dto",
            title: "订单响应结构",
            body: "interface OrderDto { id: string; amountCents: number; currency: string; }",
            owners: ["编码-后端切片"],
          },
        ]),
      });

      await waitFor(
        () =>
          (h.agents.findAgent(refAgent.id)?.continuationCount ?? 0) >= 1 &&
          h.agents.findAgent(refAgent.id)?.status === "idle",
      );
      expect(h.agents.findAgent(unrelatedAgent.id)?.continuationCount).toBe(0);
      expect(h.agents.findAgent(killedAgent.id)?.continuationCount).toBe(0);

      const refInboxItems = await h.inbox.list(refChildSid, { includeDelivered: true });
      expect(
        refInboxItems.some(
          (i) =>
            i.sourceId === "contract:order-dto" &&
            String(i.payload.body ?? "").includes("contract://order-dto@2"),
        ),
      ).toBe(true);

      // Historical `contract://order-dto@1` AND `contract://order-dto@2` are both readable!
      const readV1 = await readInternalUrl(
        "contract://order-dto@1",
        { cwd: h.repoDir, metadata: { sessionId: refChildSid } },
        h.kernel,
      );
      const readV2 = await readInternalUrl(
        "contract://order-dto@2",
        { cwd: h.repoDir, metadata: { sessionId: refChildSid } },
        h.kernel,
      );
      expect(readV1?.content[0]?.type === "text" ? readV1.content[0].text : "").toContain(
        "amount: number",
      );
      expect(readV2?.content[0]?.type === "text" ? readV2.content[0].text : "").toContain(
        "amountCents: number",
      );

      // 5. Bump through v6 -> retains only the most recent 5 versions (v2..v6), evicting v1!
      for (let ver = 3; ver <= 6; ver++) {
        await writeInternalUrl(
          "team://plan",
          JSON.stringify({
            version: 1,
            goal: { title: "跨前后端订单需求" },
            threads: [{ id: "backend", title: "订单服务", tasks: ["编码-后端切片"] }],
            contracts: [
              {
                id: "order-dto",
                title: "订单响应结构",
                body: `interface OrderDto { id: string; schemaRev: ${ver}; }`,
                owners: ["编码-后端切片"],
              },
            ],
          }),
          { cwd: h.repoDir, metadata: { sessionId: leadA.id } },
          h.kernel,
        );
      }

      const v6Lookup = (await h.commands.get("team.contract.get")!.handler({
        sessionId: leadA.id,
        id: "order-dto",
      })) as { latestVersion: number; availableVersions: number[] };
      expect(v6Lookup.latestVersion).toBe(6);
      expect(v6Lookup.availableVersions).toEqual([2, 3, 4, 5, 6]);

      const evictedV1 = (await h.commands.get("team.contract.get")!.handler({
        sessionId: leadA.id,
        id: "order-dto",
        version: 1,
      })) as { found: boolean };
      expect(evictedV1.found).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("projects chronologically ordered timeline across all event sources, enforces cross-session isolation, and truncates ring buffer at 500", async () => {
    const h = setupHarness({
      onPrompt: async (_rtSid, _text, tools) => {
        const yieldTool = tools.find((t) => t.name === "yield");
        if (yieldTool) {
          await yieldTool.execute(
            { id: "y_tl", arguments: { data: { summary: "切片交付完成" } } },
            {},
          );
        }
      },
    });

    try {
      const sessA = await h.sessions.createSession({ cwd: h.repoDir });
      const sessB = await h.sessions.createSession({ cwd: h.repoDir });
      h.inbox.markUserAborted(sessA.id);
      h.inbox.markUserAborted(sessB.id);

      await h.commands.get("team.plan.set")!.handler({
        sessionId: sessA.id,
        shape: "boost",
        deviationReason: "单切片",
        goal: "时间线投影测试",
        contracts: JSON.stringify([
          {
            id: "auth-token",
            title: "鉴权令牌契约",
            body: "type Token = string;",
            owners: ["编码-鉴权"],
          },
        ]),
      });

      const spA = await h.agents.spawn({
        parentSessionId: sessA.id,
        cwd: h.repoDir,
        tasks: [
          {
            agent: "task",
            name: "编码-鉴权",
            isolated: true,
            task: "实现鉴权令牌签发",
          },
          {
            agent: "qa",
            name: "测试-鉴权",
            reviews: ["编码-鉴权"],
            task: "核验鉴权令牌",
          },
        ],
      });
      const coderA = spA.agents[0]!;
      const qaA = spA.agents[1]!;
      await waitFor(
        () =>
          h.agents.findAgent(coderA.id)?.status === "idle" &&
          h.agents.findAgent(qaA.id)?.status === "idle",
      );

      // Trigger a direct fix (`fix` -> auto `recheck`) and an intercepted peer write (`peer_routed`)
      const qaChildSid = h.agents.findAgent(qaA.id)!.childSessionId!;
      const coderChildSid = h.agents.findAgent(coderA.id)!.childSessionId!;
      await writeInternalUrl(
        `agent://${coderA.name}/fix`,
        JSON.stringify({
          verdict: "changes_requested",
          items: [
            {
              file: "index.ts",
              line: 1,
              problem: "缺少过期校验",
              expected: "增加 exp 字段判定",
              severity: "P1",
            },
          ],
        }),
        { cwd: h.repoDir, metadata: { sessionId: qaChildSid } },
        h.kernel,
      );
      await waitFor(
        () =>
          (h.agents.findAgent(coderA.id)?.continuationCount ?? 0) >= 1 &&
          h.agents.findAgent(coderA.id)?.status === "idle" &&
          h.agents.findAgent(qaA.id)?.status === "idle",
      );

      await writeInternalUrl(
        `agent://${qaA.name}`,
        "普通非 /fix 同级消息应被拦截转主控",
        { cwd: h.repoDir, metadata: { sessionId: coderChildSid } },
        h.kernel,
      );

      // Query via both `team.timeline.get` RPC command and `read("team://timeline")`
      const tlA = (await h.commands.get("team.timeline.get")!.handler({
        sessionId: sessA.id,
      })) as {
        sessionId: string;
        total: number;
        events: Array<{ at: number; kind: string; from: string; to?: string; ref: string }>;
      };

      expect(tlA.sessionId).toBe(sessA.id);
      const kindsA = new Set(tlA.events.map((e) => e.kind));
      expect(kindsA.has("contract")).toBe(true);
      expect(kindsA.has("dispatch")).toBe(true);
      expect(kindsA.has("yield")).toBe(true);
      expect(kindsA.has("fix")).toBe(true);
      expect(kindsA.has("recheck")).toBe(true);
      expect(kindsA.has("peer_routed")).toBe(true);

      // Chronologically ordered
      for (let i = 1; i < tlA.events.length; i++) {
        expect(tlA.events[i]!.at).toBeGreaterThanOrEqual(tlA.events[i - 1]!.at);
      }

      const virtualTl = await readInternalUrl(
        "team://timeline",
        { cwd: h.repoDir, metadata: { sessionId: qaChildSid } },
        h.kernel,
      );
      expect(virtualTl?.isError).toBeFalsy();
      const virtualParsed = JSON.parse(
        virtualTl?.content[0]?.type === "text" ? virtualTl.content[0].text : "{}",
      ) as { sessionId: string; events: unknown[] };
      expect(virtualParsed.sessionId).toBe(sessA.id);
      expect(virtualParsed.events.length).toBe(tlA.events.length);

      // Session B timeline is strictly isolated from Session A
      const tlB = (await h.commands.get("team.timeline.get")!.handler({
        sessionId: sessB.id,
      })) as { sessionId: string; events: unknown[] };
      expect(tlB.sessionId).toBe(sessB.id);
      expect(tlB.events).toHaveLength(0);

      // Ring buffer 500 cap truncation check
      for (let i = 0; i < 510; i++) {
        await appendTeamStoredEvent(h.kernel, sessB.id, {
          at: 10_000 + i,
          kind: "contract",
          from: "lead",
          summary: `bump-${i}`,
          ref: `contract://c@${i + 1}`,
        });
      }
      const storedB = await readTeamStoredEvents(h.kernel, sessB.id);
      expect(storedB).toHaveLength(MAX_TEAM_EVENTS);
      expect(storedB[0]?.summary).toBe("bump-10");
      expect(storedB[MAX_TEAM_EVENTS - 1]?.summary).toBe("bump-509");
    } finally {
      h.cleanup();
    }
  });
});
