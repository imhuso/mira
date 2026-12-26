import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, definePlugin, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
} from "@mira/runtime-api";
import {
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  type AutomationSourceContribution,
  type AutomationSourceItem,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AutomationClock,
  AutomationService,
  CoreRpcRouter,
  MiraConfigStore,
  ModelService,
  renderAutomationTemplateString,
  renderAutomationTemplateValue,
  SessionService,
} from "../src/index.ts";

class FakeClock implements AutomationClock {
  private currentMs: number;
  private nextId = 1;
  private readonly timers = new Map<number, { dueAt: number; fn: () => void }>();

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timers.set(id, { dueAt: this.currentMs + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(id: ReturnType<typeof setTimeout>): void {
    this.timers.delete(id as unknown as number);
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.currentMs + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestDue = Infinity;
      for (const [id, t] of this.timers) {
        if (t.dueAt <= target && t.dueAt < earliestDue) {
          earliestDue = t.dueAt;
          earliestId = id;
        }
      }
      if (earliestId === undefined) {
        this.currentMs = target;
        break;
      }
      const timer = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.currentMs = Math.max(this.currentMs, timer.dueAt);
      timer.fn();
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}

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
    permissionModes: ["review", "default", "auto", "turbo"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  };
  let n = 0;
  return {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels(): Promise<readonly ModelInfo[]> {
      return [{ id: "stub-model", name: "Stub", provider: "stub", contextWindow: 8192 }];
    },
    async createSession(): Promise<RuntimeSession> {
      const id = `stub-${++n}`;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "text.delta", text: "done" };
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

describe("P3 Automation Sources, Baseline, Dedup Ledger, Templates & Dry-Run", () => {
  it("interpolates {{ }} template strings and preserves primitive types in command args", () => {
    const vars = {
      item: {
        key: "acme/repo#42",
        title: "Fix login",
        url: "https://github.com/acme/repo/issues/42",
        data: { number: 42, urgent: true },
      },
      automation: { name: "Auto Start" },
      run: { id: "run_1234" },
      today: "2026-12-05",
    };

    expect(
      renderAutomationTemplateString(
        "[{{automation.name}}] Handle {{item.key}}: {{item.title}} ({{today}})",
        vars,
      ),
    ).toBe("[Auto Start] Handle acme/repo#42: Fix login (2026-12-05)");

    expect(
      renderAutomationTemplateValue(
        {
          number: "{{item.data.number}}",
          urgent: "{{item.data.urgent}}",
          label: "Issue #{{item.data.number}}",
        },
        vars,
      ),
    ).toEqual({
      number: 42,
      urgent: true,
      label: "Issue #42",
    });
  });

  it("supports fake source plugin, skip-existing baseline, dedup ledger, command action, and dry-run", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-src-"));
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

      let currentItems: AutomationSourceItem[] = [
        { key: "demo#1", title: "Existing #1", data: { number: 1 } },
      ];
      const commandCalls: Array<Record<string, unknown>> = [];

      router.commands.register({
        id: "demo.work",
        domain: "demo",
        action: "work",
        kind: "command",
        description: "Test command action",
        inputSchema: { type: "object", properties: { number: { type: "integer" } } },
        handler: (p) => {
          commandCalls.push(p);
          return { ok: true, number: p.number };
        },
      });

      const fakeSource: AutomationSourceContribution = {
        id: "test.fake.source",
        title: "Fake Source",
        description: "Deterministic fake source for unit tests",
        scope: "project",
        configSchema: z.object({ tag: z.string().default("auto") }),
        async poll() {
          return { items: currentItems };
        },
      };

      const testPlugin = definePlugin({
        id: "test-fake-source-plugin",
        builtin: true,
        name: "Test Fake Source",
        version: "0.1.0",
        api: "^1",
        extensionPoints: [AUTOMATION_SOURCE_CONTRIBUTION_POINT],
        apply(ctx) {
          ctx.contribute(AUTOMATION_SOURCE_CONTRIBUTION_POINT, fakeSource);
        },
      });
      kernel.register(testPlugin);
      await kernel.reconcile();

      const sources = (await router.dispatch("automation.sources", {})) as Array<{
        id: string;
        configSchema?: {
          type?: string;
          properties?: Record<string, { type?: string; default?: unknown }>;
        };
      }>;
      const exportedFake = sources.find((s) => s.id === "test.fake.source");
      expect(exportedFake).toBeDefined();
      expect(exportedFake?.configSchema?.type).toBe("object");
      expect(exportedFake?.configSchema?.properties?.tag?.default).toBe("auto");

      const created = (await router.dispatch("automation.create", {
        name: "Fake Watcher",
        manual: true,
        cwd: tmpDir,
        source: "test.fake.source",
        sourceConfig: { tag: "auto" },
        command: "demo.work",
        args: { number: "{{item.data.number}}", title: "{{item.title}}" },
        policy: { baseline: "skip-existing", maxItemsPerRun: 1 },
      })) as { id: string };

      // Dry-run before baseline sees demo#1 but does NOT execute or mark seen
      const dry1 = (await router.dispatch("automation.run", {
        id: created.id,
        dryRun: true,
      })) as { status: string; items: Array<{ key: string }> };
      expect(dry1.status).toBe("ok");
      expect(dry1.items.map((i) => i.key)).toEqual(["demo#1"]);
      expect(commandCalls).toHaveLength(0);

      // Run 1 (first real run): skip-existing baseline marks demo#1 without acting
      const run1 = (await router.dispatch("automation.run", {
        id: created.id,
      })) as { status: string; skipReason?: string };
      expect(run1.status).toBe("skipped");
      expect(run1.skipReason).toBe("no_items");
      expect(commandCalls).toHaveLength(0);

      // Add 2 new items -> maxItemsPerRun=1 processes ONLY demo#2 on run 2
      currentItems = [
        { key: "demo#1", title: "Existing #1", data: { number: 1 } },
        { key: "demo#2", title: "New #2", data: { number: 2 } },
        { key: "demo#3", title: "New #3", data: { number: 3 } },
      ];
      const run2 = (await router.dispatch("automation.run", {
        id: created.id,
      })) as { status: string; items: Array<{ key: string }> };
      expect(run2.status).toBe("ok");
      expect(run2.items.map((i) => i.key)).toEqual(["demo#2"]);
      expect(commandCalls).toEqual([{ number: 2, title: "New #2", cwd: tmpDir }]);

      // Run 3 processes demo#3 (left over from maxItemsPerRun=1)
      const run3 = (await router.dispatch("automation.run", {
        id: created.id,
      })) as { status: string; items: Array<{ key: string }> };
      expect(run3.status).toBe("ok");
      expect(run3.items.map((i) => i.key)).toEqual(["demo#3"]);
      expect(commandCalls).toHaveLength(2);

      // Run 4 with same items -> all seen -> skipped (no_items), zero new calls
      const run4 = (await router.dispatch("automation.run", {
        id: created.id,
      })) as { status: string; skipReason?: string };
      expect(run4.status).toBe("skipped");
      expect(run4.skipReason).toBe("no_items");
      expect(commandCalls).toHaveLength(2);

      // Reset seen for demo#2 -> demo#2 can be re-processed
      await router.dispatch("automation.seen.reset", {
        id: created.id,
        key: "demo#2",
      });
      const run5 = (await router.dispatch("automation.run", {
        id: created.id,
      })) as { status: string; items: Array<{ key: string }> };
      expect(run5.status).toBe("ok");
      expect(run5.items.map((i) => i.key)).toEqual(["demo#2"]);
      expect(commandCalls).toHaveLength(3);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("records a command-reported claim conflict as a skipped run instead of adopting the old session", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-claim-skip-"));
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

      router.commands.register({
        id: "demo.claim",
        domain: "demo",
        action: "claim",
        kind: "command",
        description: "Declines to start work when the issue is already claimed",
        inputSchema: { type: "object", properties: { number: { type: "integer" } } },
        handler: () => ({
          ok: false,
          skipped: true,
          skipReason: "claim_conflict",
          existingSessionId: "sess-already-running",
          message: "该 Issue 已有会话在处理",
        }),
      });
      await kernel.reconcile();

      const created = (await router.dispatch("automation.create", {
        name: "Claim watcher",
        manual: true,
        cwd: tmpDir,
        command: "demo.claim",
        args: { number: 7 },
      })) as { id: string };

      const run = (await router.dispatch("automation.run", { id: created.id })) as {
        status: string;
        skipReason?: string;
        sessionIds: string[];
        items: Array<{ key: string; title: string; error?: string; sessionId?: string }>;
      };
      expect(run.status).toBe("skipped");
      expect(run.skipReason).toBe("claim_conflict");
      expect(run.sessionIds).toEqual([]);
      expect(run.items).toHaveLength(1);
      expect(run.items[0]).toMatchObject({
        key: "command",
        title: "demo.claim",
        error: "该 Issue 已有会话在处理",
      });
      expect(run.items[0]?.sessionId).toBeUndefined();

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps item-driven claim conflicts skipped without rewriting existing item entries", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-claim-src-"));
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

      let claimConflict = true;
      let calls = 0;
      router.commands.register({
        id: "demo.claim",
        domain: "demo",
        action: "claim",
        kind: "command",
        description: "Declines to start work when the issue is already claimed",
        inputSchema: { type: "object", properties: { number: { type: "integer" } } },
        handler: () => {
          calls += 1;
          if (claimConflict) {
            return {
              ok: false,
              skipped: true,
              skipReason: "claim_conflict",
              existingSessionId: "sess-already-running",
              message: "该 Issue 已有会话在处理",
            };
          }
          return { ok: true };
        },
      });

      const fakeSource: AutomationSourceContribution = {
        id: "test.claim.source",
        title: "Claim Source",
        description: "Deterministic source with one already claimed item",
        scope: "project",
        configSchema: z.object({}),
        async poll() {
          return { items: [{ key: "demo#7", title: "Claimed issue", data: { number: 7 } }] };
        },
      };
      const testPlugin = definePlugin({
        id: "test-claim-source-plugin",
        builtin: true,
        name: "Test Claim Source",
        version: "0.1.0",
        api: "^1",
        extensionPoints: [AUTOMATION_SOURCE_CONTRIBUTION_POINT],
        apply(ctx) {
          ctx.contribute(AUTOMATION_SOURCE_CONTRIBUTION_POINT, fakeSource);
        },
      });
      kernel.register(testPlugin);
      await kernel.reconcile();

      const created = (await router.dispatch("automation.create", {
        name: "Claimed issue watcher",
        manual: true,
        cwd: tmpDir,
        source: "test.claim.source",
        sourceConfig: {},
        command: "demo.claim",
        args: { number: "{{item.data.number}}" },
        policy: { baseline: "process-existing" },
      })) as { id: string };

      const run = (await router.dispatch("automation.run", { id: created.id })) as {
        status: string;
        skipReason?: string;
        sessionIds: string[];
        items: Array<{
          key: string;
          title: string;
          outcome?: string;
          skipReason?: string;
          error?: string;
        }>;
      };
      expect(run.status).toBe("skipped");
      expect(run.skipReason).toBe("claim_conflict");
      expect(run.sessionIds).toEqual([]);
      expect(run.items.map((it) => it.key)).toEqual(["demo#7"]);
      expect(run.items[0]?.outcome).toBe("skipped");
      expect(run.items[0]?.skipReason).toBe("claim_conflict");
      expect(run.items[0]?.error).toBeUndefined();
      expect(calls).toBe(1);

      // The skipped item must NOT enter the seen ledger, so once the conflict clears the next run
      // picks it up and acts on it.
      claimConflict = false;
      const run2 = (await router.dispatch("automation.run", { id: created.id })) as {
        status: string;
        skipReason?: string;
        items: Array<{ key: string; outcome?: string; skipReason?: string }>;
      };
      expect(run2.status).toBe("ok");
      expect(run2.skipReason).toBeUndefined();
      expect(run2.items.map((it) => it.key)).toEqual(["demo#7"]);
      expect(run2.items[0]?.skipReason).toBeUndefined();
      expect(calls).toBe(2);

      // Now that run 2 acted on demo#7, it is recorded in the seen ledger and run 3 sees no_items.
      const run3 = (await router.dispatch("automation.run", { id: created.id })) as {
        status: string;
        skipReason?: string;
      };
      expect(run3.status).toBe("skipped");
      expect(run3.skipReason).toBe("no_items");
      expect(calls).toBe(2);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs a project-scoped command action in the project cwd unless args set cwd", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-cmd-cwd-"));
    const projectDir = path.join(tmpDir, "project");
    const otherDir = path.join(tmpDir, "other");
    fs.mkdirSync(projectDir);
    fs.mkdirSync(otherDir);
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

      const seen: unknown[] = [];
      router.commands.register({
        id: "demo.where",
        domain: "demo",
        action: "where",
        kind: "command",
        description: "Records the cwd it was dispatched with",
        inputSchema: { type: "object", properties: { cwd: { type: "string" } } },
        handler: async (p) => {
          seen.push((p as { cwd?: unknown }).cwd);
          return { ok: true };
        },
      });
      await kernel.reconcile();

      const implicit = (await router.dispatch("automation.create", {
        name: "Implicit cwd",
        manual: true,
        cwd: projectDir,
        command: "demo.where",
        args: {},
      })) as { id: string; scope: { kind: string } };
      expect(implicit.scope.kind).toBe("project");
      await router.dispatch("automation.run", { id: implicit.id });

      const explicit = (await router.dispatch("automation.create", {
        name: "Explicit cwd",
        manual: true,
        cwd: projectDir,
        command: "demo.where",
        args: { cwd: otherDir },
      })) as { id: string };
      await router.dispatch("automation.run", { id: explicit.id });

      expect(seen).toEqual([projectDir, otherDir]);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("times out source poll() after 30s and records error status", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-poll-to-"));
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const sessions = new SessionService(kernel);
      const clock = new FakeClock();
      const service = new AutomationService(kernel, sessions, { clock });

      let abortedSignal = false;
      const slowSource: AutomationSourceContribution = {
        id: "test.slow.source",
        title: "Slow Source",
        description: "Hangs until aborted",
        scope: "global",
        configSchema: {},
        async poll({ signal }) {
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              abortedSignal = true;
              reject(new Error("aborted"));
            });
          });
        },
      };
      kernel.contributions.add(AUTOMATION_SOURCE_CONTRIBUTION_POINT, slowSource, "test");

      const auto = await service.create({
        name: "Slow Poll",
        trigger: { kind: "manual" },
        source: { id: "test.slow.source", config: {} },
        action: { kind: "notify", message: "hi" },
      });

      const runPromise = service.runNow(auto.id, { wait: true });
      await new Promise((r) => setTimeout(r, 10));
      await clock.advanceBy(31_000);
      const run = await runPromise;

      expect(abortedSignal).toBe(true);
      expect(run.status).toBe("error");
      expect(run.error).toContain("timed out");

      service.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("resets consecutiveFailures on a clean no_items source poll after a poll-stage failure, and suppresses first transient scheduled poll notification", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-poll-recover-"));
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const notifications: Array<{ title: string; code?: string }> = [];
      kernel.services.register("notifications", {
        notify: async (input: { title: string; code?: string }) => {
          notifications.push({ title: input.title, code: input.code });
        },
      });
      const sessions = new SessionService(kernel);
      const clock = new FakeClock();
      const service = new AutomationService(kernel, sessions, { clock });

      let mode: "timeout" | "empty" | "item" = "timeout";
      let actionShouldFail = false;
      const flakySource: AutomationSourceContribution = {
        id: "test.flaky.source",
        title: "Flaky Source",
        description: "Simulates transient poll timeout followed by healthy no_items polls",
        scope: "global",
        configSchema: {},
        async poll() {
          if (mode === "timeout") {
            throw new Error('Automation source "test.flaky.source" poll timed out after 30s');
          }
          if (mode === "item") {
            return { items: [{ key: "k#1", title: "Item 1", data: {} }] };
          }
          return { items: [] };
        },
      };
      kernel.contributions.add(AUTOMATION_SOURCE_CONTRIBUTION_POINT, flakySource, "test");

      const serviceWithCmd = new AutomationService(kernel, sessions, {
        clock,
        dispatchCommand: async () => {
          if (actionShouldFail) {
            throw new Error("action execution boom");
          }
          return { ok: true };
        },
      });
      service.dispose();

      const auto = await serviceWithCmd.create({
        name: "Flaky Poll Watcher",
        trigger: { kind: "interval", everySeconds: 60 },
        source: { id: "test.flaky.source", config: {} },
        action: { kind: "command", command: "demo.act", args: {} },
        policy: {
          baseline: "process-existing",
          maxConsecutiveFailures: 3,
          notify: { on: ["failed"] },
        },
      });

      // 1st scheduled transient poll timeout: consecutiveFailures = 1, failure notification suppressed.
      const run1 = await serviceWithCmd.runNow(auto.id, { trigger: "schedule", wait: true });
      expect(run1.status).toBe("error");
      expect(serviceWithCmd.get(auto.id)?.state.consecutiveFailures).toBe(1);
      expect(notifications).toHaveLength(0);

      // Healthy empty poll (no_items): poll recovered, so consecutiveFailures resets to 0.
      mode = "empty";
      const run2 = await serviceWithCmd.runNow(auto.id, { trigger: "schedule", wait: true });
      expect(run2.status).toBe("skipped");
      expect(run2.skipReason).toBe("no_items");
      expect(serviceWithCmd.get(auto.id)?.state.consecutiveFailures).toBe(0);

      // Two consecutive scheduled poll timeouts: 1st suppressed, 2nd notifies.
      mode = "timeout";
      await serviceWithCmd.runNow(auto.id, { trigger: "schedule", wait: true });
      expect(serviceWithCmd.get(auto.id)?.state.consecutiveFailures).toBe(1);
      expect(notifications).toHaveLength(0);

      await serviceWithCmd.runNow(auto.id, { trigger: "schedule", wait: true });
      expect(serviceWithCmd.get(auto.id)?.state.consecutiveFailures).toBe(2);
      expect(notifications).toHaveLength(1);

      // Recover again via no_items.
      mode = "empty";
      await serviceWithCmd.runNow(auto.id, { trigger: "schedule", wait: true });
      expect(serviceWithCmd.get(auto.id)?.state.consecutiveFailures).toBe(0);

      // Action-stage failure must NOT be cleared by a later no_items poll.
      mode = "item";
      actionShouldFail = true;
      const runActionErr = await serviceWithCmd.runNow(auto.id, { trigger: "schedule", wait: true });
      expect(runActionErr.status).toBe("error");
      expect(serviceWithCmd.get(auto.id)?.state.consecutiveFailures).toBe(1);

      mode = "empty";
      await serviceWithCmd.runNow(auto.id, { trigger: "schedule", wait: true });
      expect(serviceWithCmd.get(auto.id)?.state.consecutiveFailures).toBe(1);

      serviceWithCmd.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
