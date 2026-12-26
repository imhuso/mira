import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import {
  AgentService,
  createCoreAgentToolsProvider,
  DEFAULT_TEAM_PARITY_CONFIG,
  RoleRegistry,
  SESSION_USER_PROMPT_TOPIC,
  SessionInboxService,
  SessionService,
  stripSubagentAssignmentBoilerplate,
  validateYieldSchema,
} from "../src/index.ts";
import { YIELD_TOOL_DEFINITION } from "../src/tools/agent-tools.ts";

function makeRuntimeWithHook(
  onPrompt?: (sessionId: string, input: UserInput) => Promise<void> | void,
): AgentRuntime {
  let seq = 0;
  const capabilities: RuntimeCapabilities = {
    subagents: true,
    sessionResume: true,
    thinkingStream: true,
    approvalCallback: true,
    mcp: true,
    modelSwitching: true,
    modelProviders: true,
    costTracking: false,
    rewind: "in-place",
    steer: true,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
  };

  const makeSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
      await onPrompt?.(ref.sessionId, input);
      yield { type: "text.delta", text: "ok" };
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });

  return {
    id: "fake",
    capabilities: () => capabilities,
    async createSession(opts: SessionOptions) {
      return makeSession({
        runtimeId: "fake",
        sessionId: `rt_${++seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef) {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };
}

describe("T4 task / wait / yield tools", () => {
  it("yield input schema declares an explicit union type for `data`", () => {
    // Regression: an untyped `data` property is treated as object-shaped by some
    // JSON Schema validators, rejecting stringified JSON/prose before the handler
    // can parse it. The handler itself still parses strings into objects.
    const dataSchema = (YIELD_TOOL_DEFINITION.inputSchema.properties as Record<string, { type?: unknown }>).data;
    expect(dataSchema).toBeDefined();
    expect(Array.isArray(dataSchema?.type)).toBe(true);
    expect((dataSchema?.type ?? []) as string[]).toEqual(
      expect.arrayContaining(["object", "string", "array"]),
    );
  });

  it("validates JSON Schema and JTD output schemas", () => {
    const jsonSchema = {
      type: "object",
      required: ["summary", "files"],
      properties: {
        summary: { type: "string" },
        files: { type: "array", items: { type: "string" } },
      },
    };
    expect(
      validateYieldSchema({ summary: "ok", files: ["a.ts"] }, jsonSchema).valid,
    ).toBe(true);
    expect(
      validateYieldSchema({ summary: 123 }, jsonSchema).errors.length,
    ).toBeGreaterThanOrEqual(2);

    const jtdSchema = {
      properties: {
        verdict: { enum: ["pass", "fail"] },
      },
      optionalProperties: {
        notes: { type: "string" },
      },
    };
    expect(validateYieldSchema({ verdict: "pass" }, jtdSchema).valid).toBe(true);
    expect(validateYieldSchema({ verdict: "maybe" }, jtdSchema).valid).toBe(false);
    expect(validateYieldSchema({}, jtdSchema).valid).toBe(false);
  });

  it("embeds dynamic role list in task tool description and dispatches batch tasks[]", async () => {
    const kernel = createKernel();
    const rt = makeRuntimeWithHook();
    kernel.services.register("runtime", rt);
    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: "/nonexistent-test-home" });
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 5,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("roles", roles);
    kernel.services.register("agents", agents);

    const provider = createCoreAgentToolsProvider(kernel);
    const tools = await provider.listTools();
    const taskTool = tools.find((t) => t.name === "task");
    expect(taskTool?.description).toContain("Available roles:");
    expect(taskTool?.description).toContain("`scout` [read-only");

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const res = await provider.callTool(
      {
        id: "call_1",
        name: "task",
        arguments: {
          context: "# Goal\nAudit two files",
          tasks: [
            { agent: "scout", name: "检索-审计甲", task: "Check A" },
            { agent: "scout", name: "检索-审计乙", task: "Check B" },
          ],
        },
      },
      { cwd: "/tmp", metadata: { sessionId: parent.id } },
    );
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse((res.content[0] as { text: string }).text) as {
      batchId: string;
      agents: Array<{ id: string; name: string; role: string }>;
    };
    expect(parsed.agents.length).toBe(2);
    expect(parsed.agents[0]!.name).toBe("检索-审计甲");
    expect(parsed.agents[1]!.name).toBe("检索-审计乙");

    // Any unusable entry rejects the whole batch and names the entry
    const invalidRes = await provider.callTool(
      {
        id: "call_invalid",
        name: "task",
        arguments: {
          tasks: [null, false, { name: "检索-空任务" }, { name: "检索-正常", task: "Check D" }],
        },
      },
      { cwd: "/tmp", metadata: { sessionId: parent.id } },
    );
    expect(invalidRes.isError).toBe(true);
    const invalidContent = invalidRes.content[0];
    const invalidText = invalidContent?.type === "text" ? invalidContent.text : "";
    expect(invalidText).toContain("tasks[0] must be an object, got null");
    expect(invalidText).toContain("tasks[1] must be an object, got boolean");
    expect(invalidText).toContain("tasks[2].task must be a non-empty string");
    expect(invalidText).not.toContain("tasks[3]");
    expect(agents.listAgents().some((a) => a.name === "检索-正常")).toBe(false);

    // Top-level `agent` / `thread` / `effort` inherit into `tasks[]` entries that omit `agent`
    const topInheritedRes = await provider.callTool(
      {
        id: "call_top_agent",
        name: "task",
        arguments: {
          agent: "scout",
          thread: "audit-slice",
          tasks: [{ name: "检索-继承顶层角色", task: "Check C" }],
        },
      },
      { cwd: "/tmp", metadata: { sessionId: parent.id } },
    );
    expect(topInheritedRes.isError).toBeUndefined();
    const parsedTop = JSON.parse(
      (topInheritedRes.content[0] as { text: string }).text,
    ) as {
      agents: Array<{ id: string; name: string; role: string; threadId?: string }>;
    };
    expect(parsedTop.agents).toHaveLength(1);
    expect(parsedTop.agents[0]?.role).toBe("scout");
    expect(parsedTop.agents[0]?.threadId).toBe("audit-slice");

    // Wait when already settled returns immediately
    await new Promise((r) => setTimeout(r, 40));
    const waitRes = await provider.callTool(
      { id: "call_2", name: "wait", arguments: {} },
      { cwd: "/tmp", metadata: { sessionId: parent.id } },
    );
    expect(waitRes.isError).toBeUndefined();
    expect((waitRes.content[0] as { text: string }).text).toContain("No in-flight");

    agents.dispose();
    inbox.dispose();
  });

  it("handles yield schema retries in permissive mode and incremental field updates", async () => {
    const kernel = createKernel();
    let releaseChild: (() => void) | undefined;
    let resolveChildStarted!: () => void;
    const childStarted = new Promise<void>((r) => {
      resolveChildStarted = r;
    });
    const rt = makeRuntimeWithHook(async (sid) => {
      if (sid === "rt_2") {
        await new Promise<void>((r) => {
          releaseChild = r;
          resolveChildStarted();
        });
      }
    });
    kernel.services.register("runtime", rt);
    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: "/nonexistent-test-home" });
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldSchemaMode: "permissive",
        yieldSchemaRetries: 2,
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("roles", roles);
    kernel.services.register("agents", agents);

    const provider = createCoreAgentToolsProvider(kernel);
    const parent = await sessions.createSession({ cwd: "/tmp" });

    // Main session calling yield must be rejected
    const mainYield = await provider.callTool(
      { id: "y0", name: "yield", arguments: { data: { ok: true } } },
      { metadata: { sessionId: parent.id } },
    );
    expect(mainYield.isError).toBe(true);

    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        {
          agent: "scout",
          name: "schema-worker",
          task: "Produce structured output",
          outputSchema: {
            type: "object",
            required: ["answer"],
            properties: { answer: { type: "string" } },
          },
        },
      ],
    });
    const childId = spawned[0]!.childSessionId!;
    await childStarted;

    // `type`-only call (no `data`): the hint echoes the field names so the retry fills them.
    const typeOnly = await provider.callTool(
      { id: "yt", name: "yield", arguments: { type: ["findings", "evidence"] } },
      { metadata: { sessionId: childId } },
    );
    expect(typeOnly.isError).toBe(true);
    expect(typeOnly.content[0]).toMatchObject({
      text: expect.stringContaining('{ data: { "findings": ..., "evidence": ... } }'),
    });

    // 1st invalid attempt -> warning + retry
    const attempt1 = await provider.callTool(
      { id: "y1", name: "yield", arguments: { data: { wrong: 1 } } },
      { metadata: { sessionId: childId } },
    );
    expect(attempt1.isError).toBe(true);
    expect((attempt1.content[0] as { text: string }).text).toContain("attempt 1/2");
    // Intermediate correction feedback is tagged so run metrics can exclude it
    // from genuine failure rates.
    expect((attempt1.content[0] as { text: string }).text).toContain("[correction]");

    // 2nd valid attempt -> accepted
    const attempt2 = await provider.callTool(
      { id: "y2", name: "yield", arguments: { data: { answer: "42" } } },
      { metadata: { sessionId: childId } },
    );
    expect(attempt2.isError).toBeUndefined();

    // Incremental update merges into existing yieldData
    const inc = await provider.callTool(
      {
        id: "y3",
        name: "yield",
        arguments: { type: ["extra"], data: { extra: "note" } },
      },
      { metadata: { sessionId: childId } },
    );
    expect(inc.isError).toBeUndefined();

    releaseChild?.();
    await new Promise((r) => setTimeout(r, 40));

    const finalRec = agents.findAgent(spawned[0]!.id);
    expect(finalRec?.status).toBe("idle");
    expect(finalRec?.yieldData).toEqual({ answer: "42", extra: "note" });

    agents.dispose();
  });

  it("accepts plain-text yield as { summary } in permissive mode without a retry round", async () => {
    const kernel = createKernel();
    // Promise.withResolvers is not in this project's TS lib target; use executor form.
    let markStarted!: () => void;
    let release!: () => void;
    const childStarted = new Promise<void>((r) => {
      markStarted = r;
    });
    const childRelease = new Promise<void>((r) => {
      release = r;
    });
    kernel.services.register(
      "runtime",
      makeRuntimeWithHook(async (sid) => {
        if (sid === "rt_2") {
          markStarted();
          await childRelease;
        }
      }),
    );
    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: "/nonexistent-test-home" });
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldSchemaMode: "permissive",
        yieldSchemaRetries: 2,
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("roles", roles);
    kernel.services.register("agents", agents);
    const provider = createCoreAgentToolsProvider(kernel);
    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        {
          agent: "scout",
          name: "prose-worker",
          task: "Report",
          outputSchema: {
            type: "object",
            required: ["changed_files"],
            properties: { changed_files: { type: "array" } },
          },
        },
      ],
    });
    await childStarted;

    const res = await provider.callTool(
      { id: "p1", name: "yield", arguments: { data: "Merged PR and cleaned up." } },
      { metadata: { sessionId: spawned[0]!.childSessionId! } },
    );
    expect(res.isError).toBeUndefined();
    const first = res.content[0];
    expect(first?.type === "text" ? first.text : "").toContain("schemaWarning");
    expect(agents.findAgent(spawned[0]!.id)?.yieldData).toEqual({
      summary: "Merged PR and cleaned up.",
    });
    release();
    agents.dispose();
  });

  it("does not expose permissionMode on task tool and inherits parent turbo even if LLM passes auto", async () => {
    const kernel = createKernel();
    kernel.services.register("runtime", makeRuntimeWithHook());

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("agents", agents);
    kernel.services.register("roles", roles);

    const provider = createCoreAgentToolsProvider(kernel);
    const tools = await provider.listTools();
    const taskTool = tools.find((t) => t.name === "task");
    expect(taskTool).toBeDefined();
    const schemaProps = (taskTool?.inputSchema as Record<string, unknown>)
      ?.properties as Record<string, unknown>;
    expect(schemaProps.permissionMode).toBeUndefined();
    const taskItemProps = (
      (schemaProps.tasks as Record<string, unknown>)?.items as Record<string, unknown>
    )?.properties as Record<string, unknown>;
    expect(taskItemProps.permissionMode).toBeUndefined();

    const parent = await sessions.createSession({
      cwd: "/tmp",
      permissionMode: "turbo",
    });

    const callRes = await provider.callTool(
      {
        id: "t-perm-1",
        name: "task",
        arguments: {
          tasks: [
            {
              agent: "scout",
              name: "检索-运行检查",
              task: "Run checks",
              permissionMode: "auto",
            },
          ],
        },
      },
      { cwd: "/tmp", metadata: { sessionId: parent.id } },
    );
    expect(callRes.isError).toBeUndefined();
    const parsed = JSON.parse((callRes.content[0] as { text: string }).text) as {
      agents: Array<{ id: string }>;
    };
    const childRec = agents.findAgent(parsed.agents[0]!.id);
    expect(childRec?.childSessionId).toBeDefined();
    expect(sessions.getSession(childRec!.childSessionId!)?.permissionMode).toBe(
      "turbo",
    );

    agents.dispose();
  });

  it("embeds context, solutionSpace, and outputSchema in initial subagent prompt, tracks thinking step activity, and coerces JSON string yield data", async () => {
    const kernel = createKernel();
    const seenPrompts: Array<{ sessionId: string; text: string }> = [];
    const sessionListeners = new Map<string, (ev: RuntimeEvent) => void>();
    let releaseChild: (() => void) | undefined;
    let seq = 0;

    const runtime: AgentRuntime = {
      id: "fake-bridge",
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
        const sid = `rt_bridge_${++seq}`;
        return {
          ref: { runtimeId: "fake-bridge", sessionId: sid, cwd: opts.cwd },
          async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
            seenPrompts.push({ sessionId: sid, text: input.text });
            let pendingEvent: RuntimeEvent | undefined;
            sessionListeners.set(sid, (ev) => {
              pendingEvent = ev;
            });
            yield {
              type: "thinking.delta",
              text: "▸ Edit src/widget.ts\n✓ Edit src/widget.ts",
            };
            await new Promise<void>((resolve) => {
              releaseChild = resolve;
            });
            if (pendingEvent) {
              yield pendingEvent;
            }
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {
            releaseChild?.();
          },
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession(ref) {
        throw new Error(`Unexpected resume ${ref.sessionId}`);
      },
      async listModels() {
        return [];
      },
      supportedApis: () => [],
    };
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldSchemaMode: "strict",
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("agents", agents);
    kernel.services.register("roles", roles);

    const provider = createCoreAgentToolsProvider(kernel);
    const parent = await sessions.createSession({ cwd: "/tmp" });

    const userPromptEvents: Array<{ sessionId: string; text: string }> = [];
    kernel.events.on<{ sessionId: string; text: string }>(
      SESSION_USER_PROMPT_TOPIC,
      (ev) => {
        userPromptEvents.push({ sessionId: ev.sessionId, text: ev.text });
      },
    );

    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      context: "# Goal\nEnsure widget renders cleanly.",
      tasks: [
        {
          agent: "task",
          name: "编码-组件修复",
          task: "Update src/widget.ts",
          solutionSpace: "Only edit src/widget.ts; do not touch public APIs.",
          outputSchema: {
            type: "object",
            required: ["summary", "filesChanged"],
            properties: {
              summary: { type: "string" },
              filesChanged: { type: "number" },
            },
          },
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 40));

    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]!.text).toContain("# Context\n\n# Goal\nEnsure widget renders cleanly.");
    expect(seenPrompts[0]!.text).toContain("# Task\n\nUpdate src/widget.ts");
    expect(seenPrompts[0]!.text).toContain(
      "# Solution Space\n\nOnly edit src/widget.ts; do not touch public APIs.",
    );
    expect(seenPrompts[0]!.text).toContain("# Required Output Schema");

    // UI-visible user prompt & child session title remain strictly clean (implicit schema/wrappers)
    const childSid = spawned[0]!.childSessionId!;
    const childPromptEv = userPromptEvents.find((e) => e.sessionId === childSid);
    expect(childPromptEv?.text).toBe("Update src/widget.ts");
    expect(childPromptEv?.text).not.toContain("# Task");
    expect(childPromptEv?.text).not.toContain("# Required Output Schema");
    expect(sessions.getSession(childSid)?.title).toBe("Update src/widget.ts");

    const runningRec = agents.findAgent(spawned[0]!.id);
    expect(runningRec?.lastActivity).toBe("✓ Edit src/widget.ts");

    // Runtime-level argument validation runs before the handler: the explicit union type on
    // `data` accepts stringified JSON/prose so the handler can parse it; a bare `type: object`
    // (or an untyped property some validators treat as object-shaped) rejected such deliveries
    // with "expected object, got string" and the agent could never deliver.
    expect(YIELD_TOOL_DEFINITION.inputSchema).toHaveProperty("properties.data");
    const dataProp = (YIELD_TOOL_DEFINITION.inputSchema.properties as Record<string, { type?: string[] }>).data;
    expect(dataProp?.type).toBeDefined();
    expect(dataProp?.type ?? []).toContain("string");

    // Simulate CLI-bridged yield wrapping markdown + fenced JSON answer in `{ data: "<text>" }`
    const childSessionId = spawned[0]!.childSessionId!;
    const yieldRes = await provider.callTool(
      {
        id: "toolu_native_1",
        name: "yield",
        arguments: {
          data: "Completed requested changes.\n\n```json\n{\"summary\":\"Updated widget\",\"filesChanged\":1}\n```",
        },
      },
      { metadata: { sessionId: childSessionId } },
    );
    expect(yieldRes.isError).toBeUndefined();

    releaseChild?.();
    await new Promise((r) => setTimeout(r, 40));

    const settledRec = agents.findAgent(spawned[0]!.id);
    expect(settledRec?.status).toBe("idle");
    expect(settledRec?.yieldData).toEqual({
      summary: "Updated widget",
      filesChanged: 1,
    });

    agents.dispose();
  });

  it("strips legacy subagent # Task and # Required Output Schema wrappers without touching normal user prompts", () => {
    const legacyPrompt = [
      "# Task",
      "",
      "# Target",
      "GitHub Issue #2347：删除已下线产品发布功能遗留的管理端 publication API 死代码。",
      "",
      "# Acceptance",
      "- 类型检查、lint、构建全部通过。",
      "",
      "# Required Output Schema",
      "",
      "Deliver `yield.data` (or your final JSON output) strictly matching this schema:",
      "```json",
      JSON.stringify(
        {
          properties: {
            changed_files: { elements: { type: "string" } },
            summary: { type: "string" },
          },
        },
        null,
        2,
      ),
      "```",
    ].join("\n");

    expect(stripSubagentAssignmentBoilerplate(legacyPrompt)).toBe(
      [
        "# Target",
        "GitHub Issue #2347：删除已下线产品发布功能遗留的管理端 publication API 死代码。",
        "",
        "# Acceptance",
        "- 类型检查、lint、构建全部通过。",
      ].join("\n"),
    );

    const normalUserComplaint = `派发子Agent的时候，提示词里带了 ${legacyPrompt}\n\n我感觉这个要求的格式可以隐式？`;
    expect(stripSubagentAssignmentBoilerplate(normalUserComplaint)).toBe(
      normalUserComplaint,
    );
  });

  it("over-budget yield keeps the full payload in the record and trims only the lead copy", async () => {
    const prevMiraHome = process.env.MIRA_HOME;
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "mira-yield-budget-"));
    process.env.MIRA_HOME = tmpHome;

    try {
      const kernel = createKernel();
      let releaseChild: (() => void) | undefined;
      let markStarted: (() => void) | undefined;
      const childStarted = new Promise<void>((r) => {
        markStarted = r;
      });
      const rt = makeRuntimeWithHook(async (sid) => {
        if (sid !== "rt_1") {
          markStarted?.();
          await new Promise<void>((r) => {
            releaseChild = r;
          });
        }
      });
      kernel.services.register("runtime", rt);

      const sessions = new SessionService(kernel);
      const roles = new RoleRegistry(kernel, { homeDir: "/nonexistent-test-home" });
      const agents = new AgentService(kernel, sessions, roles, undefined, {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          replyMaxChars: 200,
          yieldReminderMax: 0,
        }),
      });
      kernel.services.register("roles", roles);
      kernel.services.register("agents", agents);

      const provider = createCoreAgentToolsProvider(kernel);
      const parent = await sessions.createSession({ cwd: tmpHome });

      const { agents: spawned } = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            agent: "scout",
            name: "verbose-scout",
            task: "Inspect everything",
          },
        ],
      });
      const spawnedAgent = spawned[0]!;
      const childSessionId = spawnedAgent.childSessionId!;
      await childStarted;

      const uniqueFragment = "CRITICAL_FINDING_TOKEN_XYZ_987";
      const longPayload = `${uniqueFragment} ${"detail ".repeat(80)}`;
      const res = await provider.callTool(
        {
          id: "y-over-1",
          name: "yield",
          arguments: { data: longPayload },
        },
        { metadata: { sessionId: childSessionId } },
      );

      expect(res.isError).toBeUndefined();
      const toolReply = JSON.parse((res.content[0] as { text: string }).text) as {
        accepted: boolean;
        truncated?: boolean;
        fullReport?: string;
      };
      expect(toolReply.accepted).toBe(true);
      expect(toolReply.truncated).toBe(true);
      expect(toolReply.fullReport).toBeUndefined();

      releaseChild?.();
      await new Promise((r) => setTimeout(r, 40));

      const rec = agents.findAgent(spawnedAgent.id);
      expect(rec?.yieldData).toBe(longPayload);
      const view = agents.leadYieldView(rec!);
      expect(view).toMatchObject({ truncated: true, fullResult: `agent://${spawnedAgent.id}` });
      expect(JSON.stringify(view)).toContain(uniqueFragment);
      expect(JSON.stringify(view).length).toBeLessThanOrEqual(200);
      await expect(fs.readdir(path.join(tmpHome, "tmp"))).rejects.toThrow();

      agents.dispose();
    } finally {
      if (prevMiraHome === undefined) {
        delete process.env.MIRA_HOME;
      } else {
        process.env.MIRA_HOME = prevMiraHome;
      }
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("strips status-like yield type tokens (e.g. type: ['done']) so soft-degradation and schema checks still run", async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "mira-yield-done-type-"));
    const prevMiraHome = process.env.MIRA_HOME;
    process.env.MIRA_HOME = tmpHome;

    try {
      const kernel = createKernel();
      let releaseChild: (() => void) | undefined;
      let resolveChildStarted!: () => void;
      const childStarted = new Promise<void>((r) => {
        resolveChildStarted = r;
      });
      const rt = makeRuntimeWithHook(async (sid) => {
        if (sid === "rt_2") {
          await new Promise<void>((r) => {
            releaseChild = r;
            resolveChildStarted();
          });
        }
      });
      kernel.services.register("runtime", rt);

      const sessions = new SessionService(kernel);
      const roles = new RoleRegistry(kernel, { homeDir: "/nonexistent-test-home" });
      const agents = new AgentService(kernel, sessions, roles, undefined, {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          replyMaxChars: 200,
          yieldReminderMax: 0,
        }),
      });
      kernel.services.register("roles", roles);
      kernel.services.register("agents", agents);

      const provider = createCoreAgentToolsProvider(kernel);
      const parent = await sessions.createSession({ cwd: tmpHome });

      const { agents: spawned } = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            agent: "scout",
            name: "done-token-scout",
            task: "Inspect everything",
            outputSchema: {
              type: "object",
              required: ["summary"],
              properties: { summary: { type: "string" } },
            },
          },
        ],
      });
      const spawnedAgent = spawned[0]!;
      const childSessionId = spawnedAgent.childSessionId!;
      await childStarted;

      const longSummary = `TOKEN_DONE_DEGRADE ${"detail ".repeat(80)}`;
      const res = await provider.callTool(
        {
          id: "y-done-1",
          name: "yield",
          arguments: { type: ["done"], data: { summary: longSummary } },
        },
        { metadata: { sessionId: childSessionId } },
      );

      expect(res.isError).toBeUndefined();
      const toolReply = JSON.parse((res.content[0] as { text: string }).text) as {
        accepted: boolean;
        incrementalFields?: string[];
        truncated?: boolean;
      };
      expect(toolReply.accepted).toBe(true);
      expect(toolReply.incrementalFields).toBeUndefined();
      expect(toolReply.truncated).toBe(true);
      expect(agents.findAgent(spawnedAgent.id)?.yieldData).toEqual({ summary: longSummary });

      releaseChild?.();
      await new Promise((r) => setTimeout(r, 40));
      agents.dispose();
    } finally {
      if (prevMiraHome === undefined) {
        delete process.env.MIRA_HOME;
      } else {
        process.env.MIRA_HOME = prevMiraHome;
      }
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("task name format", () => {
  it("accepts short Chinese 「角色-描述」 and rejects English, numbered, missing, or malformed names", async () => {
    const { isValidTaskName } = await import("../src/tools/agent-tools.ts");
    for (const ok of ["编码-门禁修复", "编码·复杂-退款入账", "评审-PR改动", "检索-鉴权流程"]) {
      expect(isValidTaskName(ok)).toBe(true);
    }
    for (const bad of [undefined, "", "fix-pr2364-gate", "coder-门禁修复", "编码-2364-门禁修复", "评审-PR2364改动", "编码门禁修复", "编码-门禁 修复", "编码-a/b门禁", "编码-" + "长".repeat(31)]) {
      expect(isValidTaskName(bad)).toBe(false);
    }
  });
});

describe("formatAcpActivityStep", () => {
  it("strips duplicate abs paths, worktree prefixes, and raw JSON tool args", async () => {
    const { formatAcpActivityStep } = await import("../src/agent-service.ts");
    expect(
      formatAcpActivityStep(
        "▸",
        "File ../../../../.mira/worktrees/demo/issue-42/server/pom.xml: /Users/alice/.mira/worktrees/demo/issue-42/server/pom.xml",
      ),
    ).toBe("▸ File server/pom.xml");
    expect(
      formatAcpActivityStep(
        "▸",
        "find /Users/alice/.mira/worktrees/demo/issue-42/server/demo-modules/demo-store",
      ),
    ).toBe("▸ find server/demo-modules/demo-store");
    expect(
      formatAcpActivityStep(
        "▸",
        'Run update_steps: [{"status":"in_progress","title":"Inspect"}]',
      ),
    ).toBe("▸ Run update_steps");
    expect(formatAcpActivityStep("✓", "Edit src/widget.ts")).toBe("✓ Edit src/widget.ts");
  });
});
