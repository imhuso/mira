import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "@mira/runtime-api";
import {
  AGY_BUILTIN_PROVIDER_ID,
  AGY_CAPABILITIES,
  AGY_DENY_BUILTIN_HOOK_COMMAND,
  AGY_READONLY_HOOK_COMMAND,
  AGY_RUNTIME_ID,
  AcpRpcError,
  buildAgySystemPromptAppend,
  createAgyRuntime,
  evaluateAgyReadOnlyHookPayload,
  findMatchingDescendant,
  parseAgyModelsFromSessionResult,
  parseAgyModelsOutput,
  parsePsOutput,
  prepareAgyProfileDir,
  splitAgyModelAndEffort,
  toAcpMcpServers,
  type AgyClientLike,
  type AgyCommandProbeResult,
  type AgyLoginRunner,
  type ProcessEntry,
} from "../src/index.ts";

class FakeAcpClient implements AgyClientLike {
  isConnected = false;
  pid?: number;
  readonly requests: Array<{ readonly method: string; readonly params: unknown }> = [];
  readonly notifications: Array<{ readonly method: string; readonly params: unknown }> = [];
  private notificationHandlers = new Set<(method: string, params: unknown) => void>();
  private closeHandlers = new Set<(err?: Error) => void>();
  private serverRequestHandler?: (
    method: string,
    params: unknown,
  ) => Promise<unknown> | unknown;
  private readonly handlers = new Map<
    string,
    (params: unknown) => Promise<unknown> | unknown
  >();

  onRequest(
    method: string,
    handler: (params: unknown) => Promise<unknown> | unknown,
  ): void {
    this.handlers.set(method, handler);
  }

  start(): void {
    this.isConnected = true;
  }

  onNotification(handler: (method: string, params: unknown) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onClose(handler: (err?: Error) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  setServerRequestHandler(
    handler: ((method: string, params: unknown) => Promise<unknown> | unknown) | undefined,
  ): void {
    this.serverRequestHandler = handler;
  }

  emitNotification(method: string, params: unknown): void {
    for (const h of this.notificationHandlers) {
      h(method, params);
    }
  }

  async invokeServerRequest(method: string, params: unknown): Promise<unknown> {
    if (!this.serverRequestHandler) {
      throw new Error("No server request handler registered");
    }
    return this.serverRequestHandler(method, params);
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    this.requests.push({ method, params });
    const handler = this.handlers.get(method);
    if (handler) {
      return (await handler(params)) as T;
    }
    if (method === "initialize") {
      return {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.6.0" },
      } as T;
    }
    if (method === "session/new") {
      return {
        sessionId: "agy-sess-1",
        models: {
          availableModels: [
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
            { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          ],
          currentModelId: "gemini-4-neon-high",
        },
      } as T;
    }
    if (method === "session/set_config_option" || method === "session/close") {
      return {} as T;
    }
    if (method === "session/fork") {
      return { sessionId: "agy-sess-fork-1" } as T;
    }
    if (method === "session/resume" || method === "session/load") {
      return {} as T;
    }
    throw new AcpRpcError({ code: -32601, message: `Method not found: ${method}` });
  }

  notify(method: string, params?: unknown): void {
    this.notifications.push({ method, params });
  }

  async close(): Promise<void> {
    this.isConnected = false;
    for (const h of this.closeHandlers) {
      h();
    }
  }
}

describe("@mira/runtime-agy", () => {
  it("groups `agy models` output by base model and sorts reasoningLevels", () => {
    const sample = [
      "Fetching available models...",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
      "gemini-4-neon-low\tGemini 4 Neon (Low)",
      "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
    ].join("\n");

    const parsed = parseAgyModelsOutput(sample);
    expect(parsed.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-pro-orchestrator-neon",
      "claude-opus-5-5",
    ]);
    expect(parsed[0]).toMatchObject({
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      provider: AGY_BUILTIN_PROVIDER_ID,
      reasoningLevels: ["low", "medium", "high", "xhigh"],
      supportsThinking: true,
      supportsTools: true,
    });
    expect(parsed[1]?.reasoningLevels).toBeUndefined();
    expect(parsed[2]?.reasoningLevels).toEqual(["low", "high"]);
    expect(splitAgyModelAndEffort("gemini-4-neon-xhigh")).toEqual({
      baseId: "gemini-4-neon",
      effort: "xhigh",
    });
  });

  it("extracts models from ACP session/new configOptions fallback", () => {
    const parsed = parseAgyModelsFromSessionResult({
      sessionId: "s1",
      configOptions: [
        {
          id: "model",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          ],
        },
        {
          id: "thought_level",
          options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
        },
      ],
    });
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.reasoningLevels).toEqual(["low", "high", "xhigh"]);
  });

  it("declares expected capabilities including nativeWorkspaceTools", () => {
    const rt = createAgyRuntime({ command: "/fake/agy" });
    expect(rt.id).toBe(AGY_RUNTIME_ID);
    expect(rt.capabilities()).toEqual(AGY_CAPABILITIES);
    expect(rt.capabilities().inProcessTools).toBe(false);
    expect(rt.capabilities().nativeWorkspaceTools).toBe(true);
    expect(rt.capabilities().modelSwitchInTurn).toBe(true);
    expect(rt.capabilities().mcp).toBe(true);
    expect(rt.capabilities().modelProviders).toBe(false);
    expect(rt.capabilities().modelRefresh).toBe(true);
  });

  it("force-refreshes models instead of serving the TTL cache when refresh is requested", async () => {
    const outputs = [
      "gemini-4-neon-high\tGemini 4 Neon (High)\n",
      "gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
      "gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\ngemini-5-pro-high\tGemini 5 Pro (High)\n",
    ];
    let calls = 0;
    const rt = createAgyRuntime({
      command: "/fake/agy",
      commandRunner: async (_cmd, args) => {
        if (args[0] !== "models") return { ok: true, stdout: "", stderr: "" };
        const stdout = outputs[Math.min(calls, outputs.length - 1)]!;
        calls += 1;
        return { ok: true, stdout, stderr: "" };
      },
    });

    expect((await rt.listModels()).map((m) => m.id)).toEqual(["gemini-4-neon"]);
    expect((await rt.listModels()).map((m) => m.id)).toEqual(["gemini-4-neon"]);
    expect(calls).toBe(1);

    const cachedProviders = await rt.listBuiltinProviders();
    expect(cachedProviders[0]?.models.map((m) => m.id)).toEqual(["gemini-4-neon"]);
    expect(calls).toBe(1);

    const refreshedProviders = await rt.listBuiltinProviders({ refresh: true });
    expect(refreshedProviders[0]?.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
    ]);
    expect(calls).toBe(2);

    expect((await rt.listModels()).map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
    ]);
    expect(calls).toBe(2);

    expect((await rt.listModels({ refresh: true })).map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
      "gemini-5-pro",
    ]);
    expect(calls).toBe(3);
  });

  it("appends Mira host orchestration rules when mira-tools MCP server is present", () => {
    const appended = buildAgySystemPromptAppend("Project rule.", true);
    expect(appended).toContain("# Mira Host Integration");
    expect(appended).toContain("invoke_subagent");
    expect(appended).toContain("mira-tools");
    expect(appended).toContain("Project rule.");
  });

  it("unwraps mira-tools MCP calls, suppresses schema reads, maps edits, and emits usage", async () => {
    const fakeClient = new FakeAcpClient();
    fakeClient.onRequest("session/prompt", async () => {
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Planning delegation..." },
        },
      });
      // Noisy internal schema self-read: must be suppressed.
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-schema",
          name: "read_file",
          args: { Path: "/Users/dev/.gemini/antigravity-cli/mcp/mira-tools/task.json" },
          status: "in_progress",
        },
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-schema",
          name: "read_file",
          status: "completed",
        },
      });
      // Mira MCP tool call (including hashed session alias `mira-tools_<id>`): must unwrap to `task`.
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-task",
          name: "call_mcp_tool",
          args: {
            ServerName: "mira-tools_9c6f60c3",
            ToolName: "task",
            Arguments: { role: "coder", prompt: "Fix bug" },
          },
          status: "in_progress",
        },
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-task",
          name: "call_mcp_tool",
          status: "completed",
          rawOutput: '{"agentId":"a1"}',
        },
      });
      // Native file edit: must emit file.changed.
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-edit",
          name: "edit_file",
          kind: "edit",
          args: { Path: "/repo/src/a.ts" },
          status: "in_progress",
        },
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-edit",
          name: "edit_file",
          kind: "edit",
          status: "completed",
          locations: [{ path: "/repo/src/a.ts" }],
          rawOutput: "ok",
        },
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done!" },
        },
      });
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 1200,
          outputTokens: 80,
          cachedReadTokens: 600,
          thoughtTokens: 40,
        },
      };
    });

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
      commandRunner: async () => ({
        ok: true,
        stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\n",
        stderr: "",
      }),
    });

    const session = await rt.createSession({
      cwd: "/tmp",
      model: { provider: AGY_BUILTIN_PROVIDER_ID, id: "gemini-4-neon" },
      thinkingLevel: "high",
      systemPrompt: "Follow repo rules.",
      mcpServers: [
        {
          name: "mira-tools",
          transport: "http",
          url: "http://127.0.0.1:9999/mcp/abc",
          headers: { Authorization: "Bearer secret" },
        },
      ],
    });

    // Verify session/new passed HTTP MCP server and systemPrompt.append.
    const newReq = fakeClient.requests.find((r) => r.method === "session/new");
    expect(newReq).toBeDefined();
    expect(newReq?.params).toMatchObject({
      cwd: "/tmp",
      mcpServers: [
        {
          type: "http",
          name: "mira-tools",
          url: "http://127.0.0.1:9999/mcp/abc",
          headers: [{ name: "Authorization", value: "Bearer secret" }],
        },
      ],
    });
    const newParams = (newReq?.params ?? {}) as {
      _meta?: { antigravity?: { systemPrompt?: { append?: string } } };
    };
    expect(newParams._meta?.antigravity?.systemPrompt?.append).toContain(
      "Follow repo rules.",
    );

    const events: RuntimeEvent[] = [];
    for await (const ev of session.prompt({
      text: "Delegate work",
      turnContext: { team_mode: "off", reply_language: "zh-CN" },
    })) {
      events.push(ev);
    }

    // Schema self-read suppressed, mira-tools unwrapped to `task`, file.changed emitted.
    expect(events.some((e) => e.type === "tool.start" && e.id === "tc-schema")).toBe(false);
    expect(events).toContainEqual({
      type: "thinking.delta",
      text: "Planning delegation...",
    });
    expect(events).toContainEqual({
      type: "tool.start",
      id: "tc-task",
      name: "task",
      input: { role: "coder", prompt: "Fix bug" },
    });
    expect(events).toContainEqual({
      type: "tool.end",
      id: "tc-task",
      output: '{"agentId":"a1"}',
    });
    expect(events).toContainEqual({
      type: "file.changed",
      path: "/repo/src/a.ts",
    });
    expect(events).toContainEqual({
      type: "text.delta",
      text: "Done!",
    });
    expect(events).toContainEqual({
      type: "usage",
      tokens: {
        inputTokens: 1200,
        outputTokens: 80,
        cacheReadTokens: 600,
        reasoningTokens: 40,
      },
      thinkingLevel: "high",
    });
    expect(events[events.length - 1]).toEqual({
      type: "turn.end",
      reason: "done",
    });

    // Verify append-only turnContext only sent when changed.
    const promptCalls = fakeClient.requests.filter((r) => r.method === "session/prompt");
    const firstPromptParams = (promptCalls[0]?.params ?? {}) as {
      prompt?: Array<{ text?: string }>;
    };
    expect(firstPromptParams.prompt?.[0]?.text ?? "").toContain("<mira_turn_context>");

    // Second turn with identical turnContext should omit redundant block.
    for await (const _ev of session.prompt({
      text: "Next turn",
      turnContext: { team_mode: "off", reply_language: "zh-CN" },
    })) {
      // drain
    }
    const secondPrompt = fakeClient.requests.filter((r) => r.method === "session/prompt")[1];
    const secondPromptParams = (secondPrompt?.params ?? {}) as {
      prompt?: Array<{ text?: string }>;
    };
    expect(secondPromptParams.prompt).toEqual([
      { type: "text", text: "Next turn" },
    ]);

    await rt.dispose();
  });

  it("blocks built-in subagent/swarm tools, auto-allows mira-tools, and bridges Mira approvals", async () => {
    const fakeClient = new FakeAcpClient();
    const permResults: Array<{ readonly tool: string; readonly outcome: unknown }> = [];

    fakeClient.onRequest("session/prompt", async () => {
      // 1. Blocked built-in subagent call -> must be rejected immediately.
      const rSub = await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: { toolCallId: "p1", name: "invoke_subagent", args: { Role: "Coder" } },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      permResults.push({ tool: "invoke_subagent", outcome: rSub });

      // 2. Mira MCP call -> must be allowed immediately.
      const rMcp = await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "p2",
          name: "call_mcp_tool",
          args: { ServerName: "mira-tools", ToolName: "task", Arguments: {} },
        },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      permResults.push({ tool: "mira-tools", outcome: rMcp });

      // 3. Lead file edit while team_mode === "on" -> must be rejected.
      const rWrite = await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: { toolCallId: "p3", name: "edit_file", args: { Path: "/repo/a.ts" } },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      permResults.push({ tool: "edit_file_team", outcome: rWrite });

      // 4. Dangerous run_command requiring Mira approval -> waits for session.respond.
      const rCmd = await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: { toolCallId: "p4", name: "run_command", args: { CommandLine: "rm -rf build" } },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      permResults.push({ tool: "run_command", outcome: rCmd });

      return { stopReason: "end_turn" };
    });

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
    });
    const session = await rt.createSession({
      cwd: "/tmp",
      permissionMode: "default",
      evaluateToolPermission: (req) => req.toolName === "run_command",
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.prompt({
      text: "Test permissions",
      turnContext: { team_mode: "on" },
    })) {
      events.push(ev);
      if (ev.type === "approval.request") {
        await session.respond(ev.id, { kind: "allow", scope: "once" });
      }
    }

    expect(permResults).toEqual([
      { tool: "invoke_subagent", outcome: { outcome: { outcome: "selected", optionId: "deny" } } },
      { tool: "mira-tools", outcome: { outcome: { outcome: "selected", optionId: "allow" } } },
      { tool: "edit_file_team", outcome: { outcome: { outcome: "selected", optionId: "deny" } } },
      { tool: "run_command", outcome: { outcome: { outcome: "selected", optionId: "allow" } } },
    ]);
    expect(events.some((e) => e.type === "approval.request" && e.id === "p4")).toBe(true);

    await rt.dispose();
  });

  it("blocks workspace-write and exec tools in read-only subagent sessions even in turbo mode (create and resume)", async () => {
    const fakeClient = new FakeAcpClient();
    fakeClient.onRequest("session/new", () => ({ sessionId: "agy-ro-1" }));
    fakeClient.onRequest("session/resume", () => ({}));
    fakeClient.onRequest("session/set_config_option", () => ({}));

    const permResults: Array<{ tool: string; outcome: unknown }> = [];
    fakeClient.onRequest("session/prompt", async () => {
      for (const [id, name] of [
        ["r1", "read_file"],
        ["r2", "write_file"],
        ["r3", "edit_file"],
        ["r4", "run_command"],
      ] as const) {
        const res = await fakeClient.invokeServerRequest("session/request_permission", {
          sessionId: "agy-ro-1",
          toolCall: { toolCallId: id, name, args: {} },
          options: [
            { optionId: "allow", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        });
        permResults.push({ tool: name, outcome: res });
      }
      return { stopReason: "end_turn" };
    });

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
    });

    const created = await rt.createSession({
      cwd: "/tmp",
      permissionMode: "turbo",
      metadata: { isSubagent: true, readOnly: true },
      evaluateToolPermission: () => false,
    });
    for await (const _ of created.prompt({ text: "Try write before restart" })) {
      // drain
    }
    expect(permResults).toEqual([
      { tool: "read_file", outcome: { outcome: { outcome: "selected", optionId: "allow" } } },
      { tool: "write_file", outcome: { outcome: { outcome: "selected", optionId: "deny" } } },
      { tool: "edit_file", outcome: { outcome: { outcome: "selected", optionId: "deny" } } },
      { tool: "run_command", outcome: { outcome: { outcome: "selected", optionId: "deny" } } },
    ]);

    permResults.length = 0;
    const resumed = await rt.resumeSession(created.ref, {
      cwd: "/tmp",
      permissionMode: "turbo",
      metadata: { isSubagent: true, readOnly: true },
      evaluateToolPermission: () => false,
    });
    for await (const _ of resumed.prompt({ text: "Try write after restart" })) {
      // drain
    }
    expect(permResults).toEqual([
      { tool: "read_file", outcome: { outcome: { outcome: "selected", optionId: "allow" } } },
      { tool: "write_file", outcome: { outcome: { outcome: "selected", optionId: "deny" } } },
      { tool: "edit_file", outcome: { outcome: { outcome: "selected", optionId: "deny" } } },
      { tool: "run_command", outcome: { outcome: { outcome: "selected", optionId: "deny" } } },
    ]);

    await rt.dispose();
  });

  it("supports fork rewind, resume fallback to session/load, and abort via session/cancel", async () => {
    const fakeClient = new FakeAcpClient();
    fakeClient.onRequest("session/resume", () => {
      throw new AcpRpcError({ code: -32601, message: "Method not found" });
    });

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
    });
    const session = await rt.createSession({ cwd: "/tmp" });

    const rewound = await session.rewindToTurn?.(1);
    expect(rewound).toEqual({
      forkedRef: { runtimeId: AGY_RUNTIME_ID, sessionId: "agy-sess-fork-1", cwd: "/tmp" },
    });

    await session.abort();
    expect(fakeClient.notifications).toContainEqual({
      method: "session/cancel",
      params: { sessionId: "agy-sess-1" },
    });

    const resumed = await rt.resumeSession(
      { runtimeId: AGY_RUNTIME_ID, sessionId: "agy-sess-1", cwd: "/tmp" },
      { cwd: "/tmp" },
    );
    expect(resumed.ref.sessionId).toBe("agy-sess-1");
    expect(fakeClient.requests.some((r) => r.method === "session/load")).toBe(true);

    await rt.dispose();
  });

  it("prepares isolated profile dir with PreToolUse hook hard-blocking built-in orchestration tools", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-agy-profile-test-"));
    try {
      const prepared = prepareAgyProfileDir(tmpDir);
      expect(prepared).toBe(tmpDir);
      const hooksPath = path.join(tmpDir, "config", "hooks.json");
      expect(fs.existsSync(hooksPath)).toBe(true);
      const hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as {
        "mira-host-guard": {
          PreToolUse: Array<{
            matcher: string;
            hooks: Array<{ type: string; command: string }>;
          }>;
        };
      };
      const entry = hooks["mira-host-guard"].PreToolUse[0];
      expect(entry?.matcher).toContain("invoke_subagent");
      expect(entry?.matcher).toContain("swarm");
      expect(entry?.matcher).toContain("ask_question");
      expect(entry?.hooks[0]?.command).toContain('"decision":"deny"');

      const roEntry = hooks["mira-host-guard"].PreToolUse[1];
      expect(roEntry?.matcher).toContain("write_file");
      expect(roEntry?.matcher).toContain("edit_file");
      expect(roEntry?.matcher).toContain("run_command");
      expect(roEntry?.hooks[0]?.command).toContain("readonly-sessions");
      if (process.platform !== "win32") {
        expect(entry?.hooks[0]?.command).not.toContain(process.execPath);
        expect(roEntry?.hooks[0]?.command).not.toContain(process.execPath);
        expect(roEntry?.hooks[0]?.command).toContain("conversationId");
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("executes generated POSIX PreToolUse read-only hook command across spaces, single quotes, valid/illegal IDs, and malformed stdin", () => {
    if (process.platform === "win32") return;
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-agy-hook-exec-"));
    // Deliberately include spaces and single quotes in the profile directory path.
    const trickyDir = path.join(baseDir, "profile with spaces & 'single' quotes");
    try {
      prepareAgyProfileDir(trickyDir, { platform: "darwin" });
      const hooksPath = path.join(trickyDir, "config", "hooks.json");
      const hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as {
        "mira-host-guard": {
          PreToolUse: Array<{
            matcher: string;
            hooks: Array<{ type: string; command: string }>;
          }>;
        };
      };
      const builtInCmd = hooks["mira-host-guard"].PreToolUse[0]!.hooks[0]!.command;
      const readOnlyCmd = hooks["mira-host-guard"].PreToolUse[1]!.hooks[0]!.command;

      // Pure POSIX sh: must never reference process.execPath or node/bun/jq/python.
      expect(builtInCmd).not.toContain(process.execPath);
      expect(readOnlyCmd).not.toContain(process.execPath);
      expect(readOnlyCmd).not.toMatch(/\b(node|bun|jq|python|python3)\b/);

      const readOnlyDir = path.join(trickyDir, "config", "readonly-sessions");
      const roId = "10000000-2000-4000-8000-000000000001";
      fs.writeFileSync(path.join(readOnlyDir, roId), "1\n");
      // Also create a decoy file outside readonly-sessions to ensure path traversal is blocked.
      fs.writeFileSync(path.join(trickyDir, "config", "escape-target"), "1\n");

      const runHook = (stdin: string) =>
        spawnSync("/bin/sh", ["-c", readOnlyCmd], {
          input: stdin,
          encoding: "utf8",
        });

      // 1. Marked read-only session -> exit 0 + deny JSON.
      const denied = runHook(
        JSON.stringify({
          artifactDirectoryPath: `/tmp/brain/${roId}`,
          conversationId: roId,
          hookEventName: "PreToolUse",
          toolCall: { id: "c1", name: "write_file", args: { Path: "/tmp/x" } },
        }),
      );
      expect(denied.status).toBe(0);
      expect(JSON.parse(denied.stdout.trim())).toMatchObject({
        decision: "deny",
      });

      // 2. Pretty-printed JSON with spaces/newlines around ':' -> still denied.
      const deniedPretty = runHook(`{\n  "conversationId" :\n\t"${roId}"\n}`);
      expect(deniedPretty.status).toBe(0);
      expect(JSON.parse(deniedPretty.stdout.trim())).toMatchObject({
        decision: "deny",
      });

      // 3. Unmarked (writable) session -> exit 0 + empty stdout (allow).
      const allowed = runHook(
        JSON.stringify({
          conversationId: "writable-session-999",
          hookEventName: "PreToolUse",
        }),
      );
      expect(allowed.status).toBe(0);
      expect(allowed.stdout).toBe("");

      // 4. Illegal session IDs (traversal, slashes, spaces, dots) -> exit 0 + empty stdout.
      for (const badId of ["../escape-target", "a/b", "bad id", ".", "..", ""]) {
        const res = runHook(JSON.stringify({ conversationId: badId }));
        expect(res.status).toBe(0);
        expect(res.stdout).toBe("");
      }

      // 5. Malformed/empty stdin or non-string conversationId -> exit 0 + empty stdout (never break writable sessions).
      for (const malformed of [
        "",
        "not json at all",
        `{"conversationId":null,"other":"${roId}"}`,
        `{"conversationId":123,"other":"${roId}"}`,
      ]) {
        const res = runHook(malformed);
        expect(res.status).toBe(0);
        expect(res.stdout).toBe("");
      }
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("generates compiled-safe Windows hook commands using internal subcommands and evaluates payloads cleanly", () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-agy-win-hook-"));
    const spacedDir = path.join(baseDir, "Mira Profile");
    try {
      prepareAgyProfileDir(spacedDir, {
        platform: "win32",
        compiled: true,
        execPath: "C:\\Program Files\\Mira\\mira-core.exe",
      });
      const hooks = JSON.parse(
        fs.readFileSync(path.join(spacedDir, "config", "hooks.json"), "utf8"),
      ) as {
        "mira-host-guard": {
          PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
        };
      };
      const builtInCmd = hooks["mira-host-guard"].PreToolUse[0]!.hooks[0]!.command;
      const readOnlyCmd = hooks["mira-host-guard"].PreToolUse[1]!.hooks[0]!.command;
      expect(builtInCmd).toContain(AGY_DENY_BUILTIN_HOOK_COMMAND);
      expect(builtInCmd).not.toContain(" -e ");
      expect(readOnlyCmd).toContain(AGY_READONLY_HOOK_COMMAND);
      expect(readOnlyCmd).not.toContain(" -e ");
      expect(readOnlyCmd).toContain('"C:\\Program Files\\Mira\\mira-core.exe"');

      const readOnlyDir = path.join(spacedDir, "config", "readonly-sessions");
      fs.writeFileSync(path.join(readOnlyDir, "sess-ro-1"), "1\n");
      expect(
        JSON.parse(
          evaluateAgyReadOnlyHookPayload(
            JSON.stringify({ conversationId: "sess-ro-1" }),
            readOnlyDir,
          )!,
        ),
      ).toMatchObject({ decision: "deny" });
      expect(
        evaluateAgyReadOnlyHookPayload(
          JSON.stringify({ conversationId: "sess-rw-1" }),
          readOnlyDir,
        ),
      ).toBeUndefined();
      expect(
        evaluateAgyReadOnlyHookPayload(
          JSON.stringify({ conversationId: "../sess-ro-1" }),
          readOnlyDir,
        ),
      ).toBeUndefined();
      expect(
        evaluateAgyReadOnlyHookPayload("not-json", readOnlyDir),
      ).toBeUndefined();
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("fails closed when read-only session marker cannot be written or session ID is invalid, and fails if stale marker cannot be removed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-agy-marker-fail-"));
    const configDir = path.join(tmpDir, "config");
    fs.mkdirSync(configDir, { recursive: true });
    // Place a regular file where `readonly-sessions` directory must live so mkdirSync/writeFileSync fails.
    const blockingFile = path.join(configDir, "readonly-sessions");
    fs.writeFileSync(blockingFile, "not-a-directory");

    const fakeClient = new FakeAcpClient();
    let nextSessionId = "agy-ro-fail-1";
    fakeClient.onRequest("session/new", () => ({ sessionId: nextSessionId }));
    fakeClient.onRequest("session/resume", () => ({}));
    fakeClient.onRequest("session/set_config_option", () => ({}));
    fakeClient.onRequest("session/close", () => ({}));

    const rt = createAgyRuntime({
      command: "/fake/agy",
      dataDir: tmpDir,
      clientFactory: () => fakeClient,
    });
    try {
      // 1. Marker write failure on createSession (readOnly: true) -> rejects & closes ACP session.
      await expect(
        rt.createSession({
          cwd: "/tmp",
          permissionMode: "turbo",
          metadata: { isSubagent: true, readOnly: true },
        }),
      ).rejects.toThrow(/Failed to persist read-only guard marker/);
      expect(
        fakeClient.requests.some(
          (r) =>
            r.method === "session/close" &&
            (r.params as { sessionId?: string })?.sessionId === "agy-ro-fail-1",
        ),
      ).toBe(true);

      // 2. Marker write failure on resumeSession (readOnly: true) -> rejects BEFORE session/resume.
      const resumeCountBefore = fakeClient.requests.filter(
        (r) => r.method === "session/resume",
      ).length;
      await expect(
        rt.resumeSession(
          { runtimeId: AGY_RUNTIME_ID, sessionId: "agy-ro-fail-2", cwd: "/tmp" },
          { cwd: "/tmp", metadata: { isSubagent: true, readOnly: true } },
        ),
      ).rejects.toThrow(/Failed to persist read-only guard marker/);
      expect(
        fakeClient.requests.filter((r) => r.method === "session/resume").length,
      ).toBe(resumeCountBefore);

      // 3. Invalid session ID for readOnly: true -> rejects on create & resume.
      fs.unlinkSync(blockingFile);
      nextSessionId = "../bad-id";
      await expect(
        rt.createSession({
          cwd: "/tmp",
          metadata: { isSubagent: true, readOnly: true },
        }),
      ).rejects.toThrow(/invalid session ID/);
      await expect(
        rt.resumeSession(
          { runtimeId: AGY_RUNTIME_ID, sessionId: "..", cwd: "/tmp" },
          { cwd: "/tmp", metadata: { isSubagent: true, readOnly: true } },
        ),
      ).rejects.toThrow(/invalid session ID/);

      // 4. Stale marker cleanup failure on writable session (POSIX non-root chmod test).
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const roDir = path.join(configDir, "readonly-sessions");
        fs.mkdirSync(roDir, { recursive: true });
        fs.writeFileSync(path.join(roDir, "stale-sess"), "1\n");
        fs.chmodSync(roDir, 0o500);
        try {
          await expect(
            rt.resumeSession(
              { runtimeId: AGY_RUNTIME_ID, sessionId: "stale-sess", cwd: "/tmp" },
              { cwd: "/tmp", metadata: { isSubagent: false, readOnly: false } },
            ),
          ).rejects.toThrow(/Failed to remove stale read-only guard marker/);
        } finally {
          fs.chmodSync(roDir, 0o700);
        }
      }
    } finally {
      await rt.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("retries initial setModel once on transient Unknown model ID during createSession and resumeSession", async () => {
    let createModelCalls = 0;
    let resumeModelCalls = 0;
    const fakeClient = new FakeAcpClient();
    fakeClient.onRequest("initialize", () => ({ protocolVersion: 1 }));
    fakeClient.onRequest("session/new", () => ({ sessionId: "agy-cold-1" }));
    fakeClient.onRequest("session/resume", () => ({}));
    fakeClient.onRequest("session/set_config_option", (params) => {
      const p = params as { sessionId?: string; configId?: string; value?: string };
      if (p.configId === "model" && p.sessionId === "agy-cold-1") {
        createModelCalls += 1;
        if (createModelCalls === 1) {
          throw new Error("Unknown model ID: gemini-4-neon");
        }
      }
      if (p.configId === "model" && p.sessionId === "agy-resume-1") {
        resumeModelCalls += 1;
        if (resumeModelCalls === 1) {
          throw new Error("Unknown model ID: gemini-4-neon");
        }
      }
      return {};
    });

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
      modelSetRetryDelayMs: 0,
    });

    const created = await rt.createSession({
      cwd: "/tmp",
      model: { provider: AGY_BUILTIN_PROVIDER_ID, id: "gemini-4-neon" },
    });
    expect(created.ref.sessionId).toBe("agy-cold-1");
    expect(createModelCalls).toBe(2);

    const resumed = await rt.resumeSession(
      { runtimeId: AGY_RUNTIME_ID, sessionId: "agy-resume-1", cwd: "/tmp" },
      { cwd: "/tmp", model: { provider: AGY_BUILTIN_PROVIDER_ID, id: "gemini-4-neon" } },
    );
    expect(resumed.ref.sessionId).toBe("agy-resume-1");
    expect(resumeModelCalls).toBe(2);

    await rt.dispose();
  });

  it("derives deterministic mira-tools server name and long timeout across create/resume", () => {
    const specs = toAcpMcpServers([
      {
        name: "mira-tools",
        transport: "http",
        url: "http://127.0.0.1:43210/mcp/58fcbe2d1122334455667788",
        headers: { Authorization: "Bearer tok" },
      },
      {
        name: "external-docs",
        transport: "http",
        url: "https://docs.example.com/mcp",
      },
    ]);
    expect(specs[0]).toEqual({
      type: "http",
      name: "mira-tools_58fcbe2d",
      url: "http://127.0.0.1:43210/mcp/58fcbe2d1122334455667788",
      headers: [{ name: "Authorization", value: "Bearer tok" }],
      timeoutSeconds: 86_400,
    });
    // Non-mira MCP servers keep their original name and omit timeoutSeconds unless configured.
    expect(specs[1]).toEqual({
      type: "http",
      name: "external-docs",
      url: "https://docs.example.com/mcp",
      headers: [],
    });
  });

  it("reports non-cumulative contextTokens from the latest usage_update.used", async () => {
    const fakeClient = new FakeAcpClient();
    fakeClient.onRequest("initialize", () => ({ protocolVersion: 1 }));
    fakeClient.onRequest("session/new", () => ({ sessionId: "agy-usage-1" }));
    fakeClient.onRequest("session/set_config_option", () => ({}));
    fakeClient.onRequest("session/prompt", async () => {
      // Simulate 3 internal LLM steps within a single turn where `used` is the
      // latest step's context size and `turnUsage` is cumulative across steps.
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-usage-1",
        update: {
          sessionUpdate: "usage_update",
          used: 41_000,
          size: 1_048_576,
        },
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-usage-1",
        update: {
          sessionUpdate: "usage_update",
          used: 55_200,
          size: 1_048_576,
        },
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-usage-1",
        update: {
          sessionUpdate: "usage_update",
          used: 68_500,
          size: 1_048_576,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 88_596,
                outputTokens: 9_490,
                cachedReadTokens: 620_274,
                cachedWriteTokens: 0,
                thoughtTokens: 4_337,
              },
            },
          },
        },
      });
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 88_596,
          outputTokens: 9_490,
          cachedReadTokens: 620_274,
          cachedWriteTokens: 0,
          thoughtTokens: 4_337,
        },
      };
    });

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
    });
    const session = await rt.createSession({ cwd: "/tmp" });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.prompt({ text: "Review PR" })) {
      events.push(ev);
    }

    const usageEvent = events.find((e) => e.type === "usage");
    expect(usageEvent).toEqual({
      type: "usage",
      tokens: {
        inputTokens: 88_596,
        outputTokens: 9_490,
        cacheReadTokens: 620_274,
        cacheWriteTokens: 0,
        reasoningTokens: 4_337,
        contextTokens: 68_500,
      },
    });
    // Idle hold keeps session warm past default 3m sweep to avoid cache-busting resumes.
    const holdUntil = session.backgroundHoldUntil?.();
    expect(typeof holdUntil).toBe("number");
    expect(holdUntil!).toBeGreaterThan(Date.now());

    await session.dispose();
    expect(session.backgroundHoldUntil?.()).toBeUndefined();
    await rt.dispose();
  });

  it("documents supported mira_read_resource URI prefixes and annotates model priceTier", () => {
    const appended = buildAgySystemPromptAppend(undefined, true) ?? "";
    expect(appended).toContain("Supported URI prefixes ONLY");
    expect(appended).toContain("team://");
    expect(appended).toContain("agent://");
    expect(appended).toContain("contract://");
    expect(appended).toContain("proc://");
    expect(appended).toContain("memory://");
    expect(appended).toContain("git://");
    expect(appended).toContain("issue://");

    const models = parseAgyModelsOutput(
      [
        "gemini-4-neon-medium\tGemini Neon (Medium)",
        "gemini-3-flash\tGemini 3 Flash",
      ].join("\n"),
    );
    expect(models.find((m) => m.id === "gemini-4-neon")?.priceTier).toBe("high");
    expect(models.find((m) => m.id === "gemini-3-flash")?.priceTier).toBe("low");
  });

  describe("account sign-in", () => {
    const DEFAULT_PLATFORM = "darwin-arm64";
    const ok = (stdout = "") => ({ ok: true, stdout, stderr: "", code: 0 });
    const fail = (stderr = "", code: string | number = 1) => ({
      ok: false,
      stdout: "",
      stderr,
      code,
    });
    const setup = (options: {
      platformKey?: "win32-x64" | "darwin-arm64";
      command?: string;
      version?: AgyCommandProbeResult;
      logout?: AgyCommandProbeResult;
      signedIn?: boolean;
      loginRunner?: AgyLoginRunner;
    }) => {
      const state = { signedIn: options.signedIn ?? false };
      const calls: string[] = [];
      const runtime = createAgyRuntime({
        command: options.command ?? "/fake/agy",
        platformKey: options.platformKey ?? DEFAULT_PLATFORM,
        commandRunner: async (_cmd, args) => {
          const key = args.join(" ");
          calls.push(key);
          if (key === "--version") return options.version ?? ok("1.6.4\n");
          if (key === "login --status") {
            return state.signedIn
              ? ok("Signed in as user@example.com (Google OAuth).\n")
              : fail("not signed in");
          }
          if (key === "logout") {
            state.signedIn = false;
            return options.logout ?? ok("Signed out.\n");
          }
          return state.signedIn
            ? ok("gemini-4-neon-high\tGemini 4 Neon (High)\n")
            : fail("Please sign in");
        },
        loginRunner:
          options.loginRunner ??
          (async (_cmd, _args, { onStdout }) => {
            onStdout("Opening your browser\n\n  https://accounts.example/auth?sta");
            onStdout("te=abc\n\nWaiting for sign-in\n");
            state.signedIn = true;
            return ok();
          }),
      });
      return { runtime, calls };
    };

    it("signs in, reports the whole URL once, and drops models on sign-out", async () => {
      const { runtime } = setup({});
      const urls: unknown[] = [];
      expect(
        await runtime.loginModelProvider("antigravity", {
          onAuthorizationUrl: (url, info) => urls.push([url, info]),
        }),
      ).toEqual({ providerId: "antigravity", alreadySignedIn: false, modelCount: 1 });
      expect(urls).toEqual([
        ["https://accounts.example/auth?state=abc", { browserOpened: true }],
      ]);
      expect(runtime.hasModelProviderAuth("antigravity")).toBe(true);

      await runtime.listBuiltinProviders();
      expect(runtime.modelProviderAccountName("antigravity")).toBe("user@example.com");

      expect(await runtime.logoutModelProvider("antigravity")).toEqual({ removed: true });
      expect(runtime.modelProviderAccountName("antigravity")).toBeUndefined();
      expect(runtime.hasModelProviderAuth("antigravity")).toBe(false);
      expect(await runtime.listModels()).toEqual([]);
    });

    it("reports removed: false when there was no account, and rejects other providers", async () => {
      const { runtime, calls } = setup({ logout: ok("Not currently signed in.\n") });
      expect(await runtime.logoutModelProvider("antigravity")).toEqual({ removed: false });
      calls.length = 0;
      await expect(runtime.logoutModelProvider("other")).rejects.toThrow(/Unknown model provider/);
      expect(calls).toEqual([]);
    });

    it("gives a PowerShell update command when the Windows CLI is too old", async () => {
      const { runtime, calls } = setup({
        platformKey: "win32-x64",
        command: "C:\\Users\\O'Neil\\agy.exe",
        version: ok("1.5.27"),
      });
      await expect(runtime.logoutModelProvider("antigravity")).rejects.toMatchObject({
        failure: {
          reason: "outdated",
          shell: "powershell",
          command: "& 'C:\\Users\\O''Neil\\agy.exe' update",
        },
      });
      expect(calls).toEqual(["--version"]);
    });

    it("does not ask a CLI without account commands for the account name", async () => {
      const { runtime, calls } = setup({ signedIn: true, version: ok("1.5.27") });
      await runtime.listBuiltinProviders();
      expect(calls).toEqual(["models", "--version"]);
      expect(runtime.modelProviderAccountName("antigravity")).toBeUndefined();
    });

    it("reports a missing executable as not installed", async () => {
      const { runtime } = setup({ version: fail("spawn ENOENT", "ENOENT") });
      await expect(runtime.loginModelProvider("antigravity")).rejects.toMatchObject({
        failure: { reason: "not-installed" },
      });
    });

    it("tells timeout, user cancel and failure apart, without leaking the URL", async () => {
      const untilAborted: AgyLoginRunner = (_cmd, _args, { signal }) =>
        new Promise((resolve) => {
          const stop = () => resolve(fail("Error: login cancelled"));
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        });
      await expect(
        setup({ loginRunner: untilAborted }).runtime.loginModelProvider("antigravity", {
          timeoutMs: 5,
        }),
      ).rejects.toMatchObject({ failure: { reason: "timeout" } });

      await expect(
        setup({ loginRunner: untilAborted }).runtime.loginModelProvider("antigravity", {
          signal: AbortSignal.abort(),
        }),
      ).rejects.toThrow("Sign-in was cancelled");

      await expect(
        setup({
          loginRunner: async () => fail("bad https://accounts.example/auth?state=abc"),
        }).runtime.loginModelProvider("antigravity"),
      ).rejects.toMatchObject({
        failure: { reason: "failed", command: "'/fake/agy' login", detail: "bad <url>" },
      });
    });

    it("offers a managed install on every platform unless a custom path is set", () => {
      const runtime = createAgyRuntime({ platformKey: "win32-x64", dataDir: "/data/agy" });
      const spec = runtime.installSpec();
      expect(spec?.homeDir).toBe("/data/agy");
      expect(Object.keys(spec?.platforms ?? {})).toHaveLength(6);
      expect(spec?.platforms["win32-x64"]).toMatchObject({
        archive: "raw",
        executable: "agy.exe",
      });
      expect(createAgyRuntime({ command: "/fake/agy" }).installSpec()).toBeUndefined();
    });
  });

  it("closes idle agy ACP client after all sessions are disposed", async () => {
    let closeCalls = 0;
    let fakeClient: FakeAcpClient | undefined;
    const runtime = createAgyRuntime({
      command: "/usr/local/bin/agy",
      idleClientTimeoutMs: 40,
      clientFactory: () => {
        fakeClient = new FakeAcpClient();
        const origClose = fakeClient.close.bind(fakeClient);
        fakeClient.close = async () => {
          closeCalls += 1;
          await origClose();
        };
        return fakeClient;
      },
    });
    try {
      const sess = await runtime.createSession({ cwd: "/tmp" });
      expect(runtime.isClientConnected()).toBe(true);
      await sess.dispose();
      // Wait for idle timeout to close client
      const deadline = Date.now() + 1_500;
      while (closeCalls === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(closeCalls).toBe(1);
      expect(runtime.isClientConnected()).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it("normalizes session allowlist tool names and falls back to toolCall.locations", async () => {
    const fakeClient = new FakeAcpClient();
    const evalCalls: Array<{
      toolName: string;
      toolAllowlisted?: boolean;
      input: Record<string, unknown>;
    }> = [];
    const outcomes: Array<unknown> = [];

    fakeClient.onRequest("session/prompt", async () => {
      const r1 = await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "loc-1",
          name: "write_file",
          args: { Content: "hello" },
          locations: [{ path: "/tmp/from-location.ts" }],
        },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      outcomes.push(r1);

      const r2 = await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "loc-2",
          name: "Write_File",
          args: { Path: "/tmp/second.ts" },
        },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      outcomes.push(r2);

      return { stopReason: "end_turn" };
    });

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
    });
    const session = await rt.createSession({
      cwd: "/tmp",
      permissionMode: "default",
      evaluateToolPermission: (req) => {
        evalCalls.push({
          toolName: req.toolName,
          toolAllowlisted: req.toolAllowlisted,
          input: req.input as Record<string, unknown>,
        });
        return !req.toolAllowlisted;
      },
    });

    const approvalIds: string[] = [];
    for await (const ev of session.prompt({ text: "Test session allowlist" })) {
      if (ev.type === "approval.request") {
        approvalIds.push(ev.id);
        await session.respond(ev.id, { kind: "allow", scope: "session" });
      }
    }

    expect(approvalIds).toEqual(["loc-1"]);
    expect(evalCalls).toEqual([
      {
        toolName: "write_file",
        toolAllowlisted: false,
        input: { Content: "hello", paths: ["/tmp/from-location.ts"] },
      },
      {
        toolName: "Write_File",
        toolAllowlisted: true,
        input: { Path: "/tmp/second.ts" },
      },
    ]);
    expect(outcomes).toEqual([
      { outcome: { outcome: "selected", optionId: "allow" } },
      { outcome: { outcome: "selected", optionId: "allow" } },
    ]);

    await rt.dispose();
  });

  it("acquires exec slot only after permission is granted, delays ACP allow, and releases on tool.end / turn end / abort / dispose / disconnect", async () => {
    const fakeClient = new FakeAcpClient();
    const acquireCalls: Array<{ command: string; cwd: string; toolCallId?: string }> = [];
    let releasedCount = 0;
    let releaseDeferredSlot: ((lease: { release(): void }) => void) | undefined;
    let capturedOnWait: ((wait: unknown | null) => void) | undefined;
    let capturedSignal: AbortSignal | undefined;

    fakeClient.onRequest("session/prompt", async () => {
      // 1. Denied command: must NOT call acquireExecSlot
      const deniedOutcome = await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "cmd-denied",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun test" },
        },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      expect(deniedOutcome).toEqual({
        outcome: { outcome: "selected", optionId: "deny" },
      });

      // 2. Approved heavy command: slot acquired only after user allow; ACP reply delayed until slot free
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-heavy",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun run build" },
          status: "in_progress",
        },
      });
      const heavyPermPromise = fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "cmd-heavy",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun run build" },
        },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });

      // Wait until acquireExecSlot is invoked (after user approves)
      for (let i = 0; i < 20 && !releaseDeferredSlot; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(acquireCalls).toEqual([
        { command: "bun run build", cwd: "/repo", toolCallId: "cmd-heavy" },
      ]);
      // Emit wait progress and then grant slot
      capturedOnWait?.({
        reason: "heavy_slot",
        since: 1000,
        limit: 3,
        ahead: 1,
        holders: [],
      });
      capturedOnWait?.(null);
      releaseDeferredSlot?.({
        release() {
          releasedCount += 1;
        },
      });
      const heavyOutcome = await heavyPermPromise;
      expect(heavyOutcome).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      });
      expect(releasedCount).toBe(0);

      // tool.end releases lease
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-heavy",
          name: "run_command",
          status: "completed",
          rawOutput: "ok",
        },
      });
      expect(releasedCount).toBe(1);

      // 3. Command whose tool.end never fires before turn end -> released on turn end
      const autoOutcome = await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "cmd-turn-end",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "cargo test" },
        },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      expect(autoOutcome).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      });
      expect(releasedCount).toBe(1);

      return { stopReason: "end_turn" };
    });

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
    });
    const session = await rt.createSession({
      cwd: "/repo",
      permissionMode: "default",
      evaluateToolPermission: (req) =>
        req.input.CommandLine === "bun test" || req.input.CommandLine === "bun run build",
      acquireExecSlot: async (req) => {
        acquireCalls.push({
          command: req.command,
          cwd: req.cwd,
          toolCallId: req.toolCallId,
        });
        capturedSignal = req.signal;
        if (req.command === "bun run build") {
          capturedOnWait = req.onWait;
          return new Promise((resolve) => {
            releaseDeferredSlot = resolve;
          });
        }
        return {
          release() {
            releasedCount += 1;
          },
        };
      },
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.prompt({ text: "Run commands" })) {
      events.push(ev);
      if (ev.type === "approval.request") {
        if (ev.id === "cmd-denied") {
          await session.respond(ev.id, { kind: "deny", reason: "nope" });
        } else {
          await session.respond(ev.id, { kind: "allow", scope: "once" });
        }
      }
    }

    // Turn end released cmd-turn-end lease
    expect(releasedCount).toBe(2);
    expect(capturedSignal?.aborted).toBe(false);
    expect(
      events.some(
        (e) =>
          e.type === "tool.update" &&
          e.id === "cmd-heavy" &&
          (e.progress as { kind?: string } | undefined)?.kind === "waiting",
      ),
    ).toBe(true);

    // 4. Waiting on slot when abort() fires -> signal aborts and ACP gets deny
    let abortWaitSignal: AbortSignal | undefined;
    let abortAcquireReject: ((err: Error) => void) | undefined;
    let promptAbortResolve: ((v: unknown) => void) | undefined;
    fakeClient.onRequest("session/prompt", async () => {
      const waitPerm = fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "cmd-abort",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun run check" },
        },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      await new Promise<void>((r) => {
        promptAbortResolve = () => r();
      });
      const res = await waitPerm;
      expect(res).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
      return { stopReason: "cancelled" };
    });

    const s2 = await rt.createSession({
      cwd: "/repo",
      permissionMode: "auto",
      evaluateToolPermission: () => false,
      acquireExecSlot: async (req) => {
        abortWaitSignal = req.signal;
        return new Promise((_resolve, reject) => {
          abortAcquireReject = reject;
          req.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    });
    const iter2 = s2.prompt({ text: "Abort while waiting" });
    const collect2 = (async () => {
      const evs: RuntimeEvent[] = [];
      for await (const e of iter2) evs.push(e);
      return evs;
    })();
    for (let i = 0; i < 20 && !abortWaitSignal; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(abortWaitSignal).toBeDefined();
    expect(abortAcquireReject).toBeDefined();
    await s2.abort();
    expect(abortWaitSignal?.aborted).toBe(true);
    promptAbortResolve?.(undefined);
    await collect2;

    // 5. Client disconnect releases active lease
    let disconnectReleased = 0;
    let disconnectHoldResolve: (() => void) | undefined;
    fakeClient.onRequest("session/prompt", async () => {
      await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "cmd-disconnect",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun test" },
        },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      await new Promise<void>((r) => {
        disconnectHoldResolve = r;
      });
      return { stopReason: "end_turn" };
    });
    const s3 = await rt.createSession({
      cwd: "/repo",
      permissionMode: "auto",
      evaluateToolPermission: () => false,
      acquireExecSlot: async () => ({
        release() {
          disconnectReleased += 1;
        },
      }),
    });
    const iter3 = s3.prompt({ text: "Disconnect mid-command" });
    const collect3 = (async () => {
      const evs: RuntimeEvent[] = [];
      for await (const e of iter3) evs.push(e);
      return evs;
    })();
    for (let i = 0; i < 20 && !disconnectHoldResolve; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(disconnectReleased).toBe(0);
    await fakeClient.close();
    expect(disconnectReleased).toBe(1);
    disconnectHoldResolve?.();
    await collect3;

    await rt.dispose();
  });

  it("parses ps lstart output and matches shallowest live descendant started after allow", () => {
    const sample = [
      " 1000   500 Wed Dec  3 09:00:00 2026 /Users/dev/.local/bin/agy acp --stdio",
      " 1001  1000 Wed Dec 23 19:13:05 2026 zsh -c bun test && echo old",
      " 1002  1000 Wed Dec 23 19:13:12 2026 zsh -c bun test && echo ok",
      " 1003  1002 Wed Dec 23 19:13:12 2026 bun test && echo ok",
      " 2000     1 Wed Dec 23 19:13:12 2026 zsh -c bun test && echo ok",
    ].join("\n");
    const parsed = parsePsOutput(sample);
    expect(parsed).toHaveLength(5);
    expect(parsed[0]?.startToken).toBe("Wed Dec 3 09:00:00 2026");

    const allowedAtMs = Date.parse("Wed Dec 23 19:13:12 2026") + 400;
    // Prefers shallowest descendant (1002 over grandchild 1003), ignores older (1001) and non-descendant (2000)
    const matched = findMatchingDescendant({
      rootPid: 1000,
      commandLine: "bun test && echo ok",
      allowedAtMs,
      processes: parsed,
    });
    expect(matched?.pid).toBe(1002);

    // Excluding 1002 falls through to next matching descendant 1003
    const matched2 = findMatchingDescendant({
      rootPid: 1000,
      commandLine: "bun test && echo ok",
      allowedAtMs,
      excludePids: new Set([1002]),
      processes: parsed,
    });
    expect(matched2?.pid).toBe(1003);

    // Matches when `zsh -c` implicitly execs a quoted command (quotes stripped in `ps args`)
    // or when argv[0] is expanded to an absolute path.
    const execProcs = parsePsOutput(
      [
        " 1000   500 Wed Dec 23 19:13:00 2026 /Users/dev/.local/bin/agy acp --stdio",
        " 1010  1000 Wed Dec 23 19:13:12 2026 /opt/homebrew/bin/bun -e setTimeout(() => console.log('ok'), 5000)",
      ].join("\n"),
    );
    const matchedExec = findMatchingDescendant({
      rootPid: 1000,
      commandLine: `bun -e "setTimeout(() => console.log('ok'), 5000)"`,
      allowedAtMs,
      processes: execProcs,
    });
    expect(matchedExec?.pid).toBe(1010);
  });

  it("tracks backgrounded run_command descendants past tool.end and turn.end, guards PID reuse, releases IsDaemon at tool.end, and holds across abort/close/disconnect until exit", async () => {
    const fakeClient = new FakeAcpClient();
    fakeClient.pid = 5000;

    const nowSec = Math.floor(Date.now() / 1000) * 1000;
    const startTokenA = new Date(nowSec).toUTCString();
    const startTokenB = new Date(nowSec + 1000).toUTCString();
    const startTokenReused = new Date(nowSec + 60_000).toUTCString();

    let liveProcesses: ProcessEntry[] = [
      { pid: 5000, ppid: 1, startTimeMs: nowSec - 10_000, startToken: "root", args: "agy acp --stdio" },
    ];
    let processPollCalls = 0;

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
      backgroundPollIntervalMs: 25,
      processListProvider: async () => {
        processPollCalls += 1;
        return liveProcesses;
      },
    });

    const attachedPids: number[] = [];
    const releasedLabels: string[] = [];

    // 1. Non-daemon backgrounded command + IsDaemon command + completed foreground command in one turn
    fakeClient.onRequest("session/prompt", async () => {
      // 1a. Non-daemon heavy command that outlives tool.end
      await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "bg-1",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun run build", WaitMsBeforeAsync: 500 },
        },
        options: [{ optionId: "allow", kind: "allow_once" }],
      });
      liveProcesses = [
        ...liveProcesses,
        {
          pid: 5101,
          ppid: 5000,
          startTimeMs: Date.now(),
          startToken: startTokenA,
          args: "zsh -c bun run build",
        },
      ];
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-1",
          name: "run_command",
          status: "completed",
          rawOutput: "Tool is running as a background task",
        },
      });

      // 1b. Second non-daemon heavy command (also backgrounded; shares single watcher)
      await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "bg-2",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun run test", WaitMsBeforeAsync: 500 },
        },
        options: [{ optionId: "allow", kind: "allow_once" }],
      });
      liveProcesses = [
        ...liveProcesses,
        {
          pid: 5102,
          ppid: 5000,
          startTimeMs: Date.now(),
          startToken: startTokenB,
          args: "zsh -c bun run test",
        },
      ];
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-2",
          name: "run_command",
          status: "completed",
          rawOutput: "Tool is running as a background task",
        },
      });

      // 1c. IsDaemon: true service -> MUST release at tool.end even with live descendant
      await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "daemon-1",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun run dev", IsDaemon: true },
        },
        options: [{ optionId: "allow", kind: "allow_once" }],
      });
      liveProcesses = [
        ...liveProcesses,
        {
          pid: 5103,
          ppid: 5000,
          startTimeMs: Date.now(),
          startToken: startTokenB,
          args: "zsh -c bun run dev",
        },
      ];
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon-1",
          name: "run_command",
          status: "completed",
          rawOutput: "Daemon started",
        },
      });

      // 1d. Finished foreground command (no matching live descendant at tool.end) -> releases at tool.end
      await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "fg-1",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun run lint" },
        },
        options: [{ optionId: "allow", kind: "allow_once" }],
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "fg-1",
          name: "run_command",
          status: "completed",
          rawOutput: "ok",
        },
      });

      return { stopReason: "end_turn" };
    });

    const session = await rt.createSession({
      cwd: "/repo",
      permissionMode: "auto",
      evaluateToolPermission: () => false,
      acquireExecSlot: async (req) => ({
        attachPid(pid: number) {
          attachedPids.push(pid);
        },
        release() {
          releasedLabels.push(req.toolCallId ?? req.command);
        },
      }),
    });

    for await (const _ev of session.prompt({ text: "Run builds" })) {
      // drain turn
    }
    // Let async tool.end process checks settle
    await new Promise((r) => setTimeout(r, 20));

    // Daemon and foreground released at tool.end; backgrounded bg-1 & bg-2 survived BOTH tool.end and turn.end!
    expect(attachedPids).toEqual([5101, 5102]);
    expect(releasedLabels).toEqual(["daemon-1", "fg-1"]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(2);

    // Session dispose & client disconnect must NOT release bg-1 / bg-2 while their processes are still live
    await session.dispose();
    await fakeClient.close();
    await rt.checkBackgroundExecLeasesNow();
    expect(releasedLabels).toEqual(["daemon-1", "fg-1"]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(2);

    // Shared watcher checks both in ONE processListProvider call per checkNow
    const pollsBefore = processPollCalls;
    await rt.checkBackgroundExecLeasesNow();
    expect(processPollCalls - pollsBefore).toBe(1);

    // PID reuse guard: PID 5101 reused with a different startToken -> bg-1 released!
    liveProcesses = liveProcesses.map((p) =>
      p.pid === 5101 ? { ...p, startToken: startTokenReused, args: "unrelated-proc" } : p,
    );
    await rt.checkBackgroundExecLeasesNow();
    expect(releasedLabels).toEqual(["daemon-1", "fg-1", "bg-1"]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(1);

    // PID 5102 exits -> bg-2 released and watcher becomes empty
    liveProcesses = liveProcesses.filter((p) => p.pid !== 5102);
    await rt.checkBackgroundExecLeasesNow();
    expect(releasedLabels).toEqual(["daemon-1", "fg-1", "bg-1", "bg-2"]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(0);

    // 2. Abort while a non-daemon command is still live before tool.end -> holds until process exits
    const fakeClient2 = new FakeAcpClient();
    fakeClient2.pid = 6000;
    liveProcesses = [
      { pid: 6000, ppid: 1, startTimeMs: nowSec - 10_000, startToken: "root2", args: "agy acp --stdio" },
    ];
    let holdAbortTurn: (() => void) | undefined;
    fakeClient2.onRequest("session/prompt", async () => {
      await fakeClient2.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "abort-live",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "cargo test" },
        },
        options: [{ optionId: "allow", kind: "allow_once" }],
      });
      liveProcesses = [
        ...liveProcesses,
        {
          pid: 6101,
          ppid: 6000,
          startTimeMs: Date.now(),
          startToken: startTokenA,
          args: "zsh -c cargo test",
        },
      ];
      await new Promise<void>((r) => {
        holdAbortTurn = r;
      });
      return { stopReason: "cancelled" };
    });

    const rt2 = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient2,
      backgroundPollIntervalMs: 25,
      processListProvider: async () => liveProcesses,
    });
    const abortReleased: string[] = [];
    const sAbort = await rt2.createSession({
      cwd: "/repo",
      permissionMode: "auto",
      evaluateToolPermission: () => false,
      acquireExecSlot: async (req) => ({
        release() {
          abortReleased.push(req.toolCallId ?? req.command);
        },
      }),
    });
    const iterAbort = sAbort.prompt({ text: "Abort mid-exec" });
    const drainAbort = (async () => {
      for await (const _e of iterAbort) {
        // drain
      }
    })();
    for (let i = 0; i < 20 && !holdAbortTurn; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await sAbort.abort();
    await new Promise((r) => setTimeout(r, 20));
    // Process 6101 is still alive -> lease NOT released yet
    expect(abortReleased).toEqual([]);
    expect(rt2.getBackgroundExecLeaseCount()).toBe(1);
    // Once 6101 exits -> lease releases
    liveProcesses = liveProcesses.filter((p) => p.pid !== 6101);
    await rt2.checkBackgroundExecLeasesNow();
    expect(abortReleased).toEqual(["abort-live"]);
    holdAbortTurn?.();
    await drainAbort;

    await rt2.dispose();
    await rt.dispose();
  });

  it("keeps tracked leases on ps failure/timeout, retries once in settleExecLease, and keeps watcher reusable after AgyRuntime.dispose()", async () => {
    const nowSec = Math.floor(Date.now() / 1000) * 1000;
    const token1 = new Date(nowSec).toUTCString();
    const token2 = new Date(nowSec + 1000).toUTCString();

    let fakeClient = new FakeAcpClient();
    fakeClient.pid = 7000;

    let providerResponses: Array<readonly ProcessEntry[] | undefined | Error> = [];
    let defaultProcesses: readonly ProcessEntry[] | undefined = [
      { pid: 7000, ppid: 1, startTimeMs: nowSec - 5000, startToken: "root", args: "agy acp --stdio" },
    ];
    let providerCalls = 0;

    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
      backgroundPollIntervalMs: 60_000,
      processListProvider: async () => {
        providerCalls += 1;
        if (providerResponses.length > 0) {
          const next = providerResponses.shift();
          if (next instanceof Error) throw next;
          return next;
        }
        return defaultProcesses;
      },
    });

    const attachedPids: number[] = [];
    const released: string[] = [];

    // 1. First settleExecLease call returns undefined (e.g. ps timed out), retry succeeds -> attaches PID & keeps lease
    const liveWithCmd1: readonly ProcessEntry[] = [
      { pid: 7000, ppid: 1, startTimeMs: nowSec - 5000, startToken: "root", args: "agy acp --stdio" },
      { pid: 7101, ppid: 7000, startTimeMs: Date.now(), startToken: token1, args: "zsh -c bun run build" },
    ];
    providerResponses = [undefined, liveWithCmd1];
    defaultProcesses = liveWithCmd1;

    fakeClient.onRequest("session/prompt", async () => {
      await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "retry-ok",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun run build" },
        },
        options: [{ optionId: "allow", kind: "allow_once" }],
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "retry-ok",
          name: "run_command",
          status: "completed",
        },
      });
      return { stopReason: "end_turn" };
    });

    const s1 = await rt.createSession({
      cwd: "/repo",
      permissionMode: "auto",
      evaluateToolPermission: () => false,
      acquireExecSlot: async (req) => ({
        attachPid(pid) {
          attachedPids.push(pid);
        },
        release() {
          released.push(req.toolCallId ?? req.command);
        },
      }),
    });
    for await (const _e of s1.prompt({ text: "Run build" })) {
      // drain
    }
    await new Promise((r) => setTimeout(r, 80));
    expect(providerCalls).toBe(2);
    expect(attachedPids).toEqual([7101]);
    expect(released).toEqual([]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(1);

    // 2. checkNow() when ps fails (returns undefined or throws) MUST keep tracked leases
    providerResponses = [undefined, new Error("ps timeout")];
    await rt.checkBackgroundExecLeasesNow();
    await rt.checkBackgroundExecLeasesNow();
    expect(released).toEqual([]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(1);

    // 3. Double failure on settleExecLease retries once (2 calls) and falls back to releasing
    const callsBeforeDoubleFail = providerCalls;
    providerResponses = [undefined, undefined];
    fakeClient.onRequest("session/prompt", async () => {
      await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "retry-fail",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "bun test" },
        },
        options: [{ optionId: "allow", kind: "allow_once" }],
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "retry-fail",
          name: "run_command",
          status: "completed",
        },
      });
      return { stopReason: "end_turn" };
    });
    for await (const _e of s1.prompt({ text: "Run test" })) {
      // drain
    }
    await new Promise((r) => setTimeout(r, 80));
    expect(providerCalls - callsBeforeDoubleFail).toBe(2);
    expect(released).toEqual(["retry-fail"]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(1);

    // 4. AgyRuntime.dispose() releases tracked leases, AND reconnecting later still tracks new background commands!
    await rt.dispose();
    expect(released).toEqual(["retry-fail", "retry-ok"]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(0);

    fakeClient = new FakeAcpClient();
    fakeClient.pid = 8000;
    const liveAfterReuse: readonly ProcessEntry[] = [
      { pid: 8000, ppid: 1, startTimeMs: nowSec - 1000, startToken: "root2", args: "agy acp --stdio" },
      { pid: 8101, ppid: 8000, startTimeMs: Date.now(), startToken: token2, args: "zsh -c cargo build" },
    ];
    providerResponses = [];
    defaultProcesses = liveAfterReuse;

    fakeClient.onRequest("session/prompt", async () => {
      await fakeClient.invokeServerRequest("session/request_permission", {
        sessionId: "agy-sess-1",
        toolCall: {
          toolCallId: "after-dispose",
          name: "run_command",
          kind: "execute",
          args: { CommandLine: "cargo build" },
        },
        options: [{ optionId: "allow", kind: "allow_once" }],
      });
      fakeClient.emitNotification("session/update", {
        sessionId: "agy-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "after-dispose",
          name: "run_command",
          status: "completed",
        },
      });
      return { stopReason: "end_turn" };
    });

    const s2 = await rt.createSession({
      cwd: "/repo",
      permissionMode: "auto",
      evaluateToolPermission: () => false,
      acquireExecSlot: async (req) => ({
        attachPid(pid) {
          attachedPids.push(pid);
        },
        release() {
          released.push(req.toolCallId ?? req.command);
        },
      }),
    });
    for await (const _e of s2.prompt({ text: "Run after reuse" })) {
      // drain
    }
    await new Promise((r) => setTimeout(r, 40));
    expect(attachedPids).toEqual([7101, 8101]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(1);
    expect(released).toEqual(["retry-fail", "retry-ok"]);

    // Once PID 8101 exits, checkNow() releases it cleanly
    defaultProcesses = [
      { pid: 8000, ppid: 1, startTimeMs: nowSec - 1000, startToken: "root2", args: "agy acp --stdio" },
    ];
    await rt.checkBackgroundExecLeasesNow();
    expect(released).toEqual(["retry-fail", "retry-ok", "after-dispose"]);
    expect(rt.getBackgroundExecLeaseCount()).toBe(0);

    await rt.dispose();
  });

  it("omits additionalDirectories and denies out-of-worktree read-only requests for untrustedOrigin sessions", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-agy-ut-"));
    const worktreeDir = path.join(tmpRoot, "wt");
    const outsideDir = path.join(tmpRoot, "outside");
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const insideFile = path.join(worktreeDir, "a.txt");
    const outsideFile = path.join(outsideDir, "secret.txt");
    const symFile = path.join(worktreeDir, "link.txt");
    const sshKeyFile = path.join(worktreeDir, ".ssh", "id_rsa");
    fs.mkdirSync(path.dirname(sshKeyFile), { recursive: true });
    fs.writeFileSync(insideFile, "ok", "utf8");
    fs.writeFileSync(outsideFile, "secret", "utf8");
    fs.writeFileSync(sshKeyFile, "private-key", "utf8");
    fs.symlinkSync(outsideFile, symFile);

    const newPayloads: Record<string, unknown>[] = [];
    const fakeClient = new FakeAcpClient();
    fakeClient.onRequest("session/new", async (params) => {
      newPayloads.push(params as Record<string, unknown>);
      return { sessionId: "agy-ut-1", models: [] };
    });
    const rt = createAgyRuntime({
      command: "/fake/agy",
      clientFactory: () => fakeClient,
      dataDir: tmpRoot,
    });
    try {
      const sess = (await rt.createSession({
        cwd: worktreeDir,
        allowedWriteRoots: [outsideDir],
        metadata: { untrustedOrigin: true },
        evaluateToolPermission: () => false,
      })) as unknown as {
        handlePermissionRequest: (params: unknown) => Promise<{
          outcome: { optionId: string };
        }>;
      };
      expect(newPayloads[0]?.additionalDirectories).toBeUndefined();

      const opts = [
        { optionId: "allow", kind: "allow_once" },
        { optionId: "deny", kind: "reject_once" },
      ];
      const okRes = await sess.handlePermissionRequest({
        toolCall: { toolCallId: "1", name: "read_file", kind: "read", args: { Path: insideFile } },
        options: opts,
      });
      expect(okRes.outcome.optionId).toBe("allow");

      for (const bad of [
        outsideFile,
        path.join(worktreeDir, "..", "outside", "secret.txt"),
        symFile,
        sshKeyFile,
        "session://other",
      ]) {
        const denyRes = await sess.handlePermissionRequest({
          toolCall: { toolCallId: bad, name: "read_file", kind: "read", args: { Path: bad } },
          options: opts,
        });
        expect(denyRes.outcome.optionId, bad).toBe("deny");
      }
      const searchEscapeRes = await sess.handlePermissionRequest({
        toolCall: {
          toolCallId: "grep-escape",
          name: "grep_search",
          kind: "search",
          args: { SearchPath: outsideDir, Query: "secret" },
          locations: [{ path: insideFile }],
        },
        options: opts,
      });
      expect(searchEscapeRes.outcome.optionId).toBe("deny");
    } finally {
      await rt.dispose();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
