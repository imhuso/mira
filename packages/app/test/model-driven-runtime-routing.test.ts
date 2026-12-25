import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import {
  MODEL_PROVIDER_EXTENSION_POINT,
  type ModelProvider,
} from "@mira/model-api";
import type {
  AgentRuntime,
  ModelInfo,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
} from "@mira/runtime-api";
import {
  AgentService,
  LocalMcpBridgeServer,
  MIRA_READ_RESOURCE_TOOL_NAME,
  MIRA_WRITE_RESOURCE_TOOL_NAME,
  MiraConfigStore,
  ModelService,
  RoleRegistry,
  RuntimeService,
  SessionService,
  selectToolsForExternalMcpBridge,
} from "../src/index.ts";

function makeStubRuntime(opts: {
  readonly id: string;
  readonly capabilities: RuntimeCapabilities;
  readonly models: readonly ModelInfo[];
  readonly onCreate?: (sessionOpts: SessionOptions) => void;
}): AgentRuntime {
  let seq = 0;
  return {
    id: opts.id,
    capabilities: () => opts.capabilities,
    describe: () => ({
      id: opts.id,
      label: opts.id,
      source: opts.id === "pi" ? "bundled" : "external",
      state: "ready",
    }),
    supportedApis: () => [opts.id === "pi" ? "openai-completions" : "antigravity-acp"],
    ...(opts.capabilities.modelProviders
      ? { registerModelProvider: () => ({ dispose: () => {} }) }
      : {}),
    listModels: async () => opts.models,
    createSession: async (sessionOpts: SessionOptions): Promise<RuntimeSession> => {
      opts.onCreate?.(sessionOpts);
      const ref: SessionRef = {
        runtimeId: opts.id,
        sessionId: `${opts.id}-sess-${++seq}`,
        cwd: sessionOpts.cwd,
      };
      return {
        ref,
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "text.delta", text: `hello from ${opts.id}` };
          yield { type: "turn.end", reason: "done" };
        },
        abort: async () => {},
        setModel: async (_m: ModelRef) => {},
        respond: async () => {},
        dispose: async () => {},
      };
    },
    resumeSession: async (ref: SessionRef): Promise<RuntimeSession> => ({
      ref,
      async *prompt(): AsyncIterable<RuntimeEvent> {
        yield { type: "turn.end", reason: "done" };
      },
      abort: async () => {},
      setModel: async () => {},
      respond: async () => {},
      dispose: async () => {},
    }),
  };
}

const tempDirs: string[] = [];
const bridgesToClose: LocalMcpBridgeServer[] = [];

afterEach(async () => {
  while (bridgesToClose.length > 0) {
    await bridgesToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("model-driven runtime routing & external host-tool bridging", () => {
  it("selectToolsForExternalMcpBridge omits workspace primitives and exposes virtual resource tools", async () => {
    const readCalls: string[] = [];
    const writeCalls: Array<{ path: string; content: string }> = [];
    const tools = [
      {
        name: "read",
        description: "read",
        inputSchema: { type: "object" },
        execute: async (call: { readonly arguments: Record<string, unknown> }) => {
          readCalls.push(String(call.arguments.path));
          return { content: [{ type: "text" as const, text: "rigor=standard" }] };
        },
      },
      {
        name: "write",
        description: "write",
        inputSchema: { type: "object" },
        execute: async (call: { readonly arguments: Record<string, unknown> }) => {
          writeCalls.push({
            path: String(call.arguments.path),
            content: String(call.arguments.content),
          });
          return { content: [{ type: "text" as const, text: "written" }] };
        },
      },
      {
        name: "edit",
        description: "edit",
        inputSchema: { type: "object" },
        execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
      },
      {
        name: "bash",
        description: "bash",
        inputSchema: { type: "object" },
        execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
      },
      {
        name: "task",
        description: "dispatch teammate",
        inputSchema: { type: "object" },
        execute: async () => ({ content: [{ type: "text" as const, text: "queued" }] }),
      },
      {
        name: "recall",
        description: "memory recall",
        inputSchema: { type: "object" },
        execute: async () => ({ content: [{ type: "text" as const, text: "mem" }] }),
      },
    ];

    // Without nativeWorkspaceTools: all tools preserved.
    const untouched = selectToolsForExternalMcpBridge(tools, {
      nativeWorkspaceTools: false,
    });
    expect(untouched.map((t) => t.name)).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      "task",
      "recall",
    ]);

    // With nativeWorkspaceTools: workspace primitives omitted, virtual tools added.
    const layered = selectToolsForExternalMcpBridge(tools, {
      nativeWorkspaceTools: true,
    });
    expect(layered.map((t) => t.name)).toEqual([
      "task",
      "recall",
      MIRA_READ_RESOURCE_TOOL_NAME,
      MIRA_WRITE_RESOURCE_TOOL_NAME,
    ]);

    const vRead = layered.find((t) => t.name === MIRA_READ_RESOURCE_TOOL_NAME)!;
    const badRead = await vRead.execute({ id: "1", arguments: { path: "/etc/hosts" } });
    expect(badRead.isError).toBe(true);
    expect(readCalls).toEqual([]);

    const okRead = await vRead.execute({ id: "2", arguments: { path: "team://rigor" } });
    expect(okRead.isError).toBeUndefined();
    expect(readCalls).toEqual(["team://rigor"]);

    const vWrite = layered.find((t) => t.name === MIRA_WRITE_RESOURCE_TOOL_NAME)!;
    const badWrite = await vWrite.execute({
      id: "3",
      arguments: { path: "src/app.ts", content: "x" },
    });
    expect(badWrite.isError).toBe(true);
    expect(writeCalls).toEqual([]);

    const okWrite = await vWrite.execute({
      id: "4",
      arguments: { path: "team://plan", content: "# Plan" },
    });
    expect(okWrite.isError).toBeUndefined();
    expect(writeCalls).toEqual([{ path: "team://plan", content: "# Plan" }]);
  });

  it("LocalMcpBridgeServer handles server/discover, notifications/*, and live updateTools()", async () => {
    const bridge = new LocalMcpBridgeServer();
    bridgesToClose.push(bridge);
    const reg = await bridge.registerSession("/tmp", [
      {
        name: "task",
        description: "task",
        inputSchema: { type: "object" },
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
    ]);

    const headers = {
      "Content-Type": "application/json",
      ...(reg.spec.headers ?? {}),
    };

    const discoverRes = await fetch(reg.spec.url!, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
    });
    expect(discoverRes.status).toBe(200);
    const discoverJson = (await discoverRes.json()) as {
      result?: { serverInfo?: { name?: string } };
    };
    expect(discoverJson.result?.serverInfo?.name).toBe("mira-tools");

    const notifRes = await fetch(reg.spec.url!, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/roots/list_changed" }),
    });
    expect(notifRes.status).toBe(202);

    // Hot-update tools via updateTools().
    reg.updateTools([
      {
        name: "task",
        description: "task",
        inputSchema: { type: "object" },
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
      {
        name: "team_mode",
        description: "team mode",
        inputSchema: { type: "object" },
        execute: async () => ({ content: [{ type: "text", text: "on" }] }),
      },
    ]);

    const listRes = await fetch(reg.spec.url!, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const listJson = (await listRes.json()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    expect(listJson.result?.tools?.map((t) => t.name)).toEqual(["task", "team_mode"]);
  });

  it("routes sessions and child subagents to the owning runtime by model ref", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-routing-"));
    tempDirs.push(tmpDir);
    const configPath = path.join(tmpDir, "config.yml");
    const configStore = new MiraConfigStore(configPath);
    configStore.write({
      runtime: "pi",
      models: {
        addedProviders: ["runtime:pi/openai", "runtime:agy/antigravity", "magpie"],
        tiers: {
          fast: "magpie/group/coder",
        },
      },
    });

    const kernel = createKernel();
    const piCreated: SessionOptions[] = [];
    const agyCreated: SessionOptions[] = [];

    const piRuntime = makeStubRuntime({
      id: "pi",
      capabilities: {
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
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
        inProcessTools: true,
        builtinToolsOverridable: true,
      },
      models: [
        { id: "gpt-5", name: "GPT-5", provider: "openai" },
        { id: "group/coder", name: "Coder Group", provider: "magpie" },
      ],
      onCreate: (o) => piCreated.push(o),
    });

    const agyRuntime = makeStubRuntime({
      id: "agy",
      capabilities: {
        subagents: false,
        sessionResume: true,
        thinkingStream: true,
        approvalCallback: true,
        mcp: true,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "fork",
        steer: false,
        listModels: true,
        modelSwitchInTurn: false,
        permissionModes: ["review", "default", "auto", "turbo"],
        inProcessTools: false,
        builtinToolsOverridable: false,
        nativeWorkspaceTools: true,
      },
      models: [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "antigravity" },
      ],
      onCreate: (o) => agyCreated.push(o),
    });

    kernel.contributions.add(RUNTIME_POINT, piRuntime, "runtime-pi");
    kernel.contributions.add(RUNTIME_POINT, agyRuntime, "runtime-agy");
    kernel.services.register("runtime", piRuntime, "core");

    const piProvider: ModelProvider = {
      id: "openai",
      key: "runtime:pi/openai",
      rawProviderId: "openai",
      runtimeId: "pi",
      label: "OpenAI",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      source: "runtime",
      hasCredentials: true,
      models: [{ id: "gpt-5", name: "GPT-5", provider: "openai" }],
      apiKey: async () => undefined,
    };
    const agyProvider: ModelProvider = {
      id: "antigravity",
      key: "runtime:agy/antigravity",
      rawProviderId: "antigravity",
      runtimeId: "agy",
      label: "Antigravity",
      api: "antigravity-acp",
      baseUrl: "local://agy-acp",
      source: "runtime",
      hasCredentials: true,
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "antigravity" }],
      apiKey: async () => undefined,
    };
    const magpieProvider: ModelProvider = {
      id: "magpie",
      key: "magpie",
      label: "Magpie",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8787/v1",
      source: "plugin",
      models: [{ id: "group/coder", name: "Coder Group", provider: "magpie" }],
      apiKey: async () => "k",
    };

    kernel.contributions.add(MODEL_PROVIDER_EXTENSION_POINT, piProvider, "models-pi");
    kernel.contributions.add(MODEL_PROVIDER_EXTENSION_POINT, agyProvider, "models-pi");
    kernel.contributions.add(MODEL_PROVIDER_EXTENSION_POINT, magpieProvider, "models-magpie");

    const models = new ModelService(kernel, { configStore });
    new RuntimeService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel, { configStore });
    const agents = new AgentService(kernel, sessions, roles);

    // 1. ModelService resolves owning runtime cleanly.
    expect(
      models.resolveRuntimeIdForModel({ provider: "antigravity", id: "gemini-4-neon" }, "pi"),
    ).toBe("agy");
    expect(
      models.resolveRuntimeIdForModel({ provider: "magpie", id: "group/coder" }, "agy"),
    ).toBe("pi");
    expect(
      models.resolveRuntimeIdForModel({ provider: "openai", id: "gpt-5" }, "agy"),
    ).toBe("pi");

    // 2. Creating a session with an `antigravity/*` model auto-routes to `agy`
    // even while global default runtime is `pi`.
    const lead = await sessions.createSession({
      cwd: tmpDir,
      model: { provider: "antigravity", id: "gemini-4-neon" },
    });
    expect(lead.runtimeId).toBe("agy");
    expect(agyCreated).toHaveLength(1);

    // 3. Spawning a `scout` subagent whose `@fast` tier resolves to `magpie/group/coder`
    // automatically runs the child on `runtime-pi` instead of inheriting `agy`.
    const batch = await agents.spawn({
      parentSessionId: lead.id,
      tasks: [
        {
          agent: "scout",
          name: "scout-1",
          task: "Explore codebase",
        },
      ],
    });
    const spawnedId = batch.agents[0]!.id;
    // Wait briefly for queued agent to create child session.
    const deadline = Date.now() + 3_000;
    let childRuntimeId: string | undefined;
    while (Date.now() < deadline) {
      const rec = agents
        .listAgents({ sessionId: lead.id })
        .find((a) => a.id === spawnedId);
      if (rec?.childSessionId) {
        childRuntimeId = sessions.getSession(rec.childSessionId)?.runtimeId;
        if (childRuntimeId) break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(childRuntimeId).toBe("pi");
    expect(piCreated).toHaveLength(1);

    // 4. Lead session on `agy` keeps `runtimeId: "agy"` through its first prompt
    // even when global default runtime is `pi`.
    await sessions.prompt(lead.id, { text: "hello lead" });
    expect(sessions.getSession(lead.id)?.runtimeId).toBe("agy");
    expect(sessions.getLastAssistantText(lead.id)).toContain("hello from agy");

    // 5. Active session with history switches seamlessly across runtimes (`agy` -> `pi`)
    // in-place via context handoff while keeping the same canonical session ID.
    await sessions.setModel(lead.id, { provider: "openai", id: "gpt-5" });
    expect(sessions.getSession(lead.id)?.runtimeId).toBe("pi");
    const piCountBeforeSwitchPrompt = piCreated.length;
    await sessions.prompt(lead.id, { text: "continue on pi" });
    expect(piCreated.length).toBe(piCountBeforeSwitchPrompt + 1);
    const handedOffPiOpts = piCreated[piCreated.length - 1]!;
    expect(handedOffPiOpts.systemPrompt).toContain("## Context Handoff Summary");
    expect(handedOffPiOpts.systemPrompt).toContain("hello from agy");
    expect(sessions.getLastAssistantText(lead.id)).toContain("hello from pi");

    // 6. Switching back (`pi` -> `agy`) also works seamlessly and rebuilds agy prompt.
    await sessions.setModel(lead.id, {
      provider: "antigravity",
      id: "gemini-4-neon",
    });
    expect(sessions.getSession(lead.id)?.runtimeId).toBe("agy");
    const agyCountBeforeReturn = agyCreated.length;
    await sessions.prompt(lead.id, { text: "back to agy" });
    expect(agyCreated.length).toBe(agyCountBeforeReturn + 1);
    expect(agyCreated[agyCreated.length - 1]!.systemPrompt).toContain(
      "## Context Handoff Summary",
    );
    expect(sessions.getLastAssistantText(lead.id)).toContain("hello from agy");

    // 7. Unavailable model preflight fails without mutating current runtimeId.
    await expect(
      sessions.setModel(lead.id, { provider: "openai", id: "non-existent" }),
    ).rejects.toThrow(/not available/i);
    expect(sessions.getSession(lead.id)?.runtimeId).toBe("agy");

    // 8. Empty unstarted session switches runtime seamlessly when setModel targets another engine.
    const emptyPi = await sessions.createSession({ cwd: tmpDir });
    expect(emptyPi.runtimeId).toBe("pi");
    await sessions.setModel(emptyPi.id, {
      provider: "antigravity",
      id: "gemini-4-neon",
    });
    expect(sessions.getSession(emptyPi.id)?.runtimeId).toBe("agy");
  });
});
