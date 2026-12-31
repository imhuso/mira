import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
} from "@mira/runtime-api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  executeSelectModelTool,
  MiraConfigStore,
  ModelService,
  SessionService,
} from "../src/index.ts";

const TEST_MODELS: readonly ModelInfo[] = [
  { id: "fast-model", name: "Fast", provider: "mock" },
  { id: "default-model", name: "Default", provider: "mock" },
  { id: "strong-model", name: "Strong", provider: "mock" },
];

function createMockRuntime() {
  let seq = 0;
  const setModelCalls: ModelRef[] = [];
  const caps: RuntimeCapabilities = {
    subagents: true,
    sessionResume: false,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: true,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: true,
    modelSwitchInTurn: true,
    permissionModes: ["review", "default", "auto", "turbo"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  };
  const runtime: AgentRuntime = {
    id: "mock-rt",
    capabilities: () => caps,
    supportedApis: () => ["openai-completions"],
    async listModels() {
      return TEST_MODELS;
    },
    async createSession(_opts: SessionOptions): Promise<RuntimeSession> {
      const sid = `sess-${++seq}`;
      return {
        ref: { runtimeId: "mock-rt", sessionId: sid },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel(model: ModelRef) {
          setModelCalls.push(model);
        },
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };
  return { runtime, setModelCalls };
}

describe("Auto model selection (select_model tool) & shortcut RPC commands", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-shortcuts-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allows Agent to dynamically switch tiers in Auto mode while respecting user-pinned explicit models", async () => {
    const configPath = path.join(tmpDir, "config.yml");
    const configStore = new MiraConfigStore(configPath);
    const kernel = createKernel();
    const { runtime, setModelCalls } = createMockRuntime();
    kernel.contributions.add("runtime", runtime, "test");

    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    await models.setTier("fast", "mock/fast-model");
    await models.setTier("default", "mock/default-model");
    await models.setTier("strong", "mock/strong-model");

    // 1. Session created without explicit model -> Auto mode (binds default-model initially)
    const autoSession = await sessions.createSession({ cwd: tmpDir });
    expect(autoSession.modelSource).toBe("auto");
    expect(autoSession.model).toEqual({ provider: "mock", id: "default-model" });

    // Agent escalates to strong tier via select_model tool
    const switchStrong = await executeSelectModelTool(
      { tier: "strong", reason: "Complex architectural refactor" },
      { metadata: { sessionId: autoSession.id } },
      kernel,
    );
    expect(switchStrong.isError).toBeFalsy();
    expect(sessions.getSession(autoSession.id)?.model).toEqual({
      provider: "mock",
      id: "strong-model",
    });
    // Still in Auto mode so Agent can later switch to fast tier
    expect(sessions.getSession(autoSession.id)?.modelSource).toBe("auto");
    expect(setModelCalls).toContainEqual({
      provider: "mock",
      id: "strong-model",
    });

    // 2. User manually pins fast-model -> modelSource becomes "explicit"
    await sessions.setModel(autoSession.id, {
      provider: "mock",
      id: "fast-model",
    });
    expect(sessions.getSession(autoSession.id)?.modelSource).toBe("explicit");

    // Agent calling select_model now respects user's manual pin
    const blockedSwitch = await executeSelectModelTool(
      { tier: "strong" },
      { metadata: { sessionId: autoSession.id } },
      kernel,
    );
    expect(blockedSwitch.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("manually pinned"),
    });
    expect(sessions.getSession(autoSession.id)?.model).toEqual({
      provider: "mock",
      id: "fast-model",
    });

    // 3. User resets session model back to "auto" via session.setModel RPC
    const resetAutoRes = (await router.dispatch("session.setModel", {
      sessionId: autoSession.id,
      model: "auto",
    })) as { ok: boolean };
    expect(resetAutoRes.ok).toBe(true);
    expect(sessions.getSession(autoSession.id)?.modelSource).toBe("auto");
    expect(sessions.getSession(autoSession.id)?.model).toEqual({
      provider: "mock",
      id: "default-model",
    });

    await sessions.disposeAll();
  });

  it("persists and resets default keyboard shortcuts via shortcut.list / set / reset RPC", async () => {
    const configPath = path.join(tmpDir, "config.yml");
    const configStore = new MiraConfigStore(configPath);
    const kernel = createKernel();
    const { runtime } = createMockRuntime();
    kernel.contributions.add("runtime", runtime, "test");
    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    const data = (await router.dispatch("shortcut.list", {})) as {
      shortcuts: Array<{
        action: string;
        binding: string;
        defaultBinding: string;
        customized: boolean;
      }>;
    };
    const gh = data.shortcuts.find((s) => s.action === "openGithubIssues");
    expect(gh).toEqual({
      action: "openGithubIssues",
      binding: "Mod+Shift+G",
      defaultBinding: "Mod+Shift+G",
      customized: false,
    });

    for (const [action, expectedBinding] of [
      ["shortcutsHelp", "Mod+Shift+/"],
      ["sessionSwitcher", "Mod+P"],
      ["historySearch", "Mod+Shift+H"],
      ["locateActiveSession", "Mod+G"],
      ["agentHub", "Alt+A"],
      ["cycleEffort", "Shift+Tab"],
      ["cyclePermission", "Mod+Shift+P"],
      ["archiveSession", "Mod+Shift+D"],
    ] as const) {
      expect(data.shortcuts.find((s) => s.action === action)).toEqual({
        action,
        binding: expectedBinding,
        defaultBinding: expectedBinding,
        customized: false,
      });
    }

    const setRes = (await router.dispatch("shortcut.set", {
      action: "openGithubIssues",
      binding: "⌘⌥G",
    })) as { ok: boolean };
    expect(setRes.ok).toBe(true);
    expect(configStore.read().keybindings?.openGithubIssues).toBe("Mod+Alt+G");

    const setCtrlRes = (await router.dispatch("shortcut.set", {
      action: "historySearch",
      binding: "Ctrl+Shift+R",
    })) as { ok: boolean };
    expect(setCtrlRes.ok).toBe(true);
    expect(configStore.read().keybindings?.historySearch).toBe("Ctrl+Shift+R");

    await router.dispatch("shortcut.reset", {});
    expect(configStore.read().keybindings).toBeUndefined();

    // A newer default gives way to a chord the user already gave another action.
    const bindingOf = async (action: string) =>
      ((await router.dispatch("shortcut.list", {})) as {
        shortcuts: { action: string; binding: string }[];
      }).shortcuts.find((s) => s.action === action)?.binding;
    await router.dispatch("shortcut.set", { action: "openFolder", binding: "Mod+E" });
    expect(await bindingOf("openFolder")).toBe("Mod+E");
    expect(await bindingOf("recentSession")).toBe("");
    expect(configStore.read().keybindings).toEqual({ openFolder: "Mod+E" });
    // Choosing that chord explicitly for the newer action is kept.
    await router.dispatch("shortcut.set", { action: "recentSession", binding: "Mod+E" });
    expect(await bindingOf("recentSession")).toBe("Mod+E");
    await router.dispatch("shortcut.reset", {});
  });
});
