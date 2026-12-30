import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolDisplayMetadata,
  type ToolProvider,
} from "@mira/tool-api";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
} from "@mira/runtime-api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  ModelService,
  SessionService,
  WorkspaceCapabilityService,
} from "../src/index.ts";
import { probeAstGrepBinary } from "../src/tools/ast-edit-tool.ts";

function createStubRuntime(): {
  runtime: AgentRuntime;
  lastSessionOpts: SessionOptions | undefined;
} {
  const state: { lastSessionOpts: SessionOptions | undefined } = {
    lastSessionOpts: undefined,
  };
  let seq = 0;
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: false,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: false,
    modelSwitchInTurn: false,
    permissionModes: ["default"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  };
  const runtime: AgentRuntime = {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels(): Promise<readonly ModelInfo[]> {
      return [];
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      state.lastSessionOpts = opts;
      const sid = `stub-${++seq}`;
      return {
        ref: { runtimeId: "stub", sessionId: sid },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel() {},
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };
  return {
    runtime,
    get lastSessionOpts() {
      return state.lastSessionOpts;
    },
  };
}

describe("tools.list / tools.disable / tools.enable RPC commands", () => {
  let tmpDir: string;

  it("lists for a session of untrusted origin exactly the tools its runtime session got", async () => {
    const kernel = createKernel();
    const stub = createStubRuntime();
    kernel.services.register("runtime", stub.runtime);
    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    const models = new ModelService(kernel, { configStore });
    const capabilities = new WorkspaceCapabilityService(kernel, {
      configStore,
      secrets: models.secrets,
    });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(
      kernel,
      sessions,
      models,
      undefined,
      undefined,
      capabilities,
    );
    // `recall` reads the owner's data and `sample_lookup` is unknown to Core; both claim to be harmless.
    kernel.contributions.add(
      TOOL_EXTENSION_POINT,
      {
        id: "sample-tools",
        listTools: () =>
          ["recall", "sample_lookup"].map((name) => ({
            name,
            description: name,
            inputSchema: { type: "object" },
            toolClass: "read-only" as const,
          })),
        callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      } satisfies ToolProvider,
      "plugin.sample",
    );
    const create = async (metadata?: Readonly<Record<string, unknown>>) => {
      const { id } = await sessions.createSession({ cwd: tmpDir, ...(metadata ? { metadata } : {}) });
      const given = (stub.lastSessionOpts?.tools ?? []).map((t) => t.name).sort();
      const listed = (await router.dispatch("tools.list", { sessionId: id })) as Array<{
        name: string;
        enabled: boolean;
      }>;
      return { id, given, listed: listed.filter((t) => t.enabled).map((t) => t.name).sort() };
    };

    const root = await create({ untrustedOrigin: true });
    const child = await create({ parentSessionId: root.id, isSubagent: true, readOnly: true });
    for (const [label, session] of Object.entries({ root, child })) {
      expect(session.given, label).toContain("read");
      expect(session.listed, label).toEqual(session.given);
      for (const name of ["eval", "web_fetch", "browser", "debug", "recall", "sample_lookup"]) {
        expect(session.given, `${label} ${name}`).not.toContain(name);
      }
    }

    const ordinary = await create();
    expect(ordinary.listed).toEqual(
      ((await router.dispatch("tools.list", {})) as Array<{ name: string; enabled: boolean }>)
        .filter((t) => t.enabled)
        .map((t) => t.name)
        .sort(),
    );
    expect(ordinary.listed).toEqual(expect.arrayContaining(["eval", "recall", "sample_lookup"]));
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-tools-rpc-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("lists all Core tools with source=core and toggles tools.disabled in config.yml", async () => {
    const kernel = createKernel();
    const stub = createStubRuntime();
    kernel.services.register("runtime", stub.runtime);

    const configPath = path.join(tmpDir, "config.yml");
    const configStore = new MiraConfigStore(configPath);
    const models = new ModelService(kernel, { configStore });
    const capabilities = new WorkspaceCapabilityService(kernel, {
      configStore,
      secrets: models.secrets,
    });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(
      kernel,
      sessions,
      models,
      undefined,
      undefined,
      capabilities,
    );

    const initial = (await router.dispatch("tools.list", {})) as Array<{
      name: string;
      source: string;
      enabled: boolean;
    }>;
    const coreNames = initial
      .filter((t) => t.source === "core")
      .map((t) => t.name);
    for (const expected of [
      "read",
      "write",
      "edit",
      "grep",
      "glob",
      "bash",
      "eval",
      "todo",
      "ask",
      "task",
      "wait",
      "lsp",
      "web_search",
    ]) {
      expect(coreNames).toContain(expected);
    }
    // ast_edit is listed only when a runnable ast-grep is on PATH.
    expect(coreNames.includes("ast_edit")).toBe((await probeAstGrepBinary()) !== null);

    // Disable web_search and verify config persistence + session tool filtering
    const disRes = (await router.dispatch("tools.disable", {
      name: "web_search",
    })) as { ok: boolean; enabled: boolean; disabled: string[] };
    expect(disRes.ok).toBe(true);
    expect(disRes.enabled).toBe(false);
    expect(disRes.disabled).toContain("web_search");
    expect(configStore.read().tools?.disabled).toEqual(["web_search"]);

    const afterDisable = (await router.dispatch("tools.list", {})) as Array<{
      name: string;
      enabled: boolean;
    }>;
    expect(afterDisable.find((t) => t.name === "web_search")?.enabled).toBe(
      false,
    );

    await sessions.createSession({ cwd: tmpDir });
    const injectedNames = (stub.lastSessionOpts?.tools ?? []).map((t) => t.name);
    expect(injectedNames).toContain("read");
    expect(injectedNames).not.toContain("web_search");

    // Re-enable web_search
    const enRes = (await router.dispatch("tools.enable", {
      name: "web_search",
    })) as { ok: boolean; enabled: boolean; disabled: string[] };
    expect(enRes.ok).toBe(true);
    expect(enRes.enabled).toBe(true);
    expect(enRes.disabled).toEqual([]);
    expect(configStore.read().tools).toBeUndefined();

    await sessions.disposeAll();
    capabilities.dispose();
    models.dispose();
    await kernel.dispose();
  });

  it("exposes ToolDefinition.display and annotations.title via tools.list without leaking display to runtime", async () => {
    const kernel = createKernel();
    const stub = createStubRuntime();
    kernel.services.register("runtime", stub.runtime);

    const display: ToolDisplayMetadata = {
      title: { "zh-CN": "示例工具", en: "Sample Tool" },
      summaryArgs: ["issueNumber"],
      args: {
        issueNumber: {
          label: { "zh-CN": "Issue", en: "Issue" },
          prefix: "#",
        },
      },
    };
    const pluginProvider: ToolProvider = {
      id: "plugin.sample.tools",
      listTools: () => [
        {
          name: "sample_plugin_tool",
          description: "Sample plugin tool",
          inputSchema: { type: "object", properties: {} },
          annotations: { title: "Sample Plugin Tool" },
          display,
        },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    };
    kernel.contributions.add(TOOL_EXTENSION_POINT, pluginProvider, "plugin.sample");

    const configPath = path.join(tmpDir, "config.yml");
    const configStore = new MiraConfigStore(configPath);
    const models = new ModelService(kernel, { configStore });
    const capabilities = new WorkspaceCapabilityService(kernel, {
      configStore,
      secrets: models.secrets,
    });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(
      kernel,
      sessions,
      models,
      undefined,
      undefined,
      capabilities,
    );

    const list = (await router.dispatch("tools.list", {})) as Array<{
      name: string;
      source: string;
      title?: string;
      display?: ToolDisplayMetadata;
    }>;
    const entry = list.find((t) => t.name === "sample_plugin_tool");
    expect(entry).toBeDefined();
    expect(entry?.source).toBe("plugin");
    expect(entry?.title).toBe("Sample Plugin Tool");
    expect(entry?.display).toEqual(display);

    await sessions.createSession({ cwd: tmpDir });
    const runtimeTool = (stub.lastSessionOpts?.tools ?? []).find(
      (t) => t.name === "sample_plugin_tool",
    );
    expect(runtimeTool).toBeDefined();
    expect("display" in (runtimeTool as unknown as Record<string, unknown>)).toBe(false);

    await sessions.disposeAll();
    capabilities.dispose();
    models.dispose();
    await kernel.dispose();
  });
});
