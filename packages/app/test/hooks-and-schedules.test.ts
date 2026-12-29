import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  HOOK_EXTENSION_POINT,
  MiraConfigStore,
  ModelService,
  SessionService,
  type HookHandler,
  type ScheduledTask,
} from "../src/index.ts";

function createStubRuntime(): AgentRuntime {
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
  let n = 0;
  return {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels(): Promise<readonly ModelInfo[]> {
      return [
        {
          id: "stub-model",
          name: "Stub Model",
          provider: "stub",
          contextWindow: 8192,
        },
      ];
    },
    async createSession(): Promise<RuntimeSession> {
      const id = `stub-${++n}`;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "text.delta", text: "scheduled reply" };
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
}

describe("M5 HookService (danger-floor) & ScheduleService", () => {
  it("blocks catastrophic commands with fail-closed danger-floor and honors fail-open vs fail-closed hooks", async () => {
    const kernel = createKernel();
    kernel.services.register("runtime", createStubRuntime());
    const models = new ModelService(kernel);
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    const safe = (await router.dispatch("hook.test", {
      command: "echo hello",
    })) as { allow: boolean };
    expect(safe.allow).toBe(true);

    const dangerous = (await router.dispatch("hook.test", {
      command: "rm -rf /",
    })) as { allow: boolean; blockedBy?: string; reason?: string };
    expect(dangerous.allow).toBe(false);
    expect(dangerous.blockedBy).toBe("core.danger-floor");

    const forcePush = (await router.dispatch("hook.test", {
      command: "git push --force origin main",
    })) as { allow: boolean };
    expect(forcePush.allow).toBe(false);

    // Register a throwing fail-open plugin hook -> must not block safe commands
    const flakyOpen: HookHandler = {
      id: "plugin.flaky-open",
      phase: "tool.before",
      failMode: "open",
      run() {
        throw new Error("boom");
      },
    };
    kernel.contributions.add(HOOK_EXTENSION_POINT, flakyOpen, "test-plugin");
    const stillSafe = (await router.dispatch("hook.test", {
      command: "ls -la",
    })) as { allow: boolean };
    expect(stillSafe.allow).toBe(true);

    const stats = (await router.dispatch("hook.list", {})) as Array<{
      id: string;
      calls: number;
      blocks: number;
      failures: number;
    }>;
    expect(stats.find((h) => h.id === "core.danger-floor")?.blocks).toBe(2);
    expect(stats.find((h) => h.id === "plugin.flaky-open")?.failures).toBe(1);

    router.automations.dispose();
    await sessions.disposeAll();
    models.dispose();
    await kernel.dispose();
  });

  it("formats fail-closed hook timeout with readable label and actionable guidance", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-hook-timeout-"));
    try {
      const kernel = createKernel();
      kernel.services.register("runtime", createStubRuntime());
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ language: "zh-CN" });
      kernel.services.register("mira.config.store", configStore);
      const models = new ModelService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      const router = new CoreRpcRouter(kernel, sessions, models);

      const slowClosed: HookHandler = {
        id: "plugin.slow-closed",
        label: "GitHub 认领守卫",
        phase: "tool.before",
        failMode: "closed",
        timeoutMs: 30,
        run() {
          return new Promise(() => {});
        },
      };
      kernel.contributions.add(HOOK_EXTENSION_POINT, slowClosed, "test-plugin");

      const zhResult = (await router.dispatch("hook.test", {
        command: "echo ok",
      })) as { allow: boolean; blockedBy?: string; reason?: string };
      expect(zhResult.allow).toBe(false);
      expect(zhResult.blockedBy).toBe("plugin.slow-closed");
      expect(zhResult.reason).toContain("GitHub 认领守卫");
      expect(zhResult.reason).toContain("0.03");
      expect(zhResult.reason).toContain("Try again later");
      expect(zhResult.reason).toContain("mira hook list");
      expect(zhResult.reason).not.toContain("plugin.slow-closed");

      configStore.write({ language: "en" });
      const enResult = (await router.dispatch("hook.test", {
        command: "echo ok",
      })) as { allow: boolean; blockedBy?: string; reason?: string };
      expect(enResult.allow).toBe(false);
      expect(enResult.blockedBy).toBe("plugin.slow-closed");
      expect(enResult.reason).toContain("GitHub 认领守卫");
      expect(enResult.reason).toContain("mira hook list");
      expect(enResult.reason).toContain("Try again later");

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("creates, toggles, runs, and removes unattended scheduled tasks via RPC", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sched-test-"));
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const models = new ModelService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      const router = new CoreRpcRouter(kernel, sessions, models);

      const added = (await router.dispatch("schedule.add", {
        name: "Nightly health check",
        cwd: tmpDir,
        prompt: "Check repo health",
        intervalSeconds: 3600,
        model: { id: "stub-model" },
      })) as ScheduledTask;
      expect(added.id).toMatch(/^auto_/);
      expect(added.enabled).toBe(true);

      const ran = (await router.dispatch("schedule.run", {
        id: added.id,
      })) as ScheduledTask;
      expect(ran.lastError).toBeUndefined();
      expect(ran.lastStatus).toBe("ok");
      expect(ran.lastSessionId).toBeTruthy();

      const disabled = (await router.dispatch("schedule.disable", {
        id: added.id,
      })) as ScheduledTask;
      expect(disabled.enabled).toBe(false);

      const removed = (await router.dispatch("schedule.remove", {
        id: added.id,
      })) as { ok: boolean };
      expect(removed.ok).toBe(true);
      expect((await router.dispatch("schedule.list", {})) as unknown[]).toHaveLength(0);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
