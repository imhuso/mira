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
import { TOOL_EXTENSION_POINT, type ToolProvider } from "@mira/tool-api";
import { CHANNEL_CONTRIBUTION_POINT, type ChannelProvider } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  AUTOMATION_RUN_FINISHED_TOPIC,
  AutomationService,
  CORE_AUTOMATION_TOOL_PROVIDER_ID,
  CoreRpcRouter,
  isWithinActiveWindow,
  MiraConfigStore,
  ModelService,
  SESSION_EVENT_TOPIC,
  SessionService,
  type AutomationClock,
} from "../src/index.ts";

class FakeClock implements AutomationClock {
  private currentMs: number;
  private nextId = 1;
  private readonly timers = new Map<number, { dueAt: number; fn: () => void }>();

  constructor(initialMs: number) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setNow(ms: number): void {
    this.currentMs = ms;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timers.set(id, { dueAt: this.currentMs + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(id: ReturnType<typeof setTimeout>): void {
    this.timers.delete(id as unknown as number);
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
          yield { type: "text.delta", text: "ok" };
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

describe("P4 Automation Extensions (event trigger, model tool, reuse inbox, channels, activeWindow, maxRunsPerDay)", () => {
  it("triggers event automations matching topic and filter and injects {{event.*}} variables", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-evt-"));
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

      const sentMessages: string[] = [];
      const mockChannel: ChannelProvider = {
        id: "mock-chan",
        name: "Mock Channel",
        description: "Test channel",
        status: () => ({ state: "connected" }),
        async send(msg) {
          sentMessages.push(msg.text);
          return { ok: true, id: "m1" };
        },
      };
      kernel.contributions.add(CHANNEL_CONTRIBUTION_POINT, mockChannel, "test");

      const created = (await router.dispatch("automation.create", {
        name: "Deploy Watcher",
        eventTopic: "deploy.completed",
        eventFilter: { env: "prod" },
        notify: "Deployed {{event.version}} to {{event.env}}",
        notifyChannel: "mock-chan",
        policy: { notify: { channel: "mock-chan", on: ["finished"] } },
      })) as { id: string };

      // Non-matching event should not trigger
      kernel.events.emit("deploy.completed", { env: "staging", version: "1.0.0" });
      await new Promise((r) => setTimeout(r, 25));
      expect(sentMessages).toHaveLength(0);

      // Matching event triggers automation and sends channel notification
      const finished = new Promise<void>((resolve) => {
        const unsub = kernel.events.on(AUTOMATION_RUN_FINISHED_TOPIC, (p) => {
          const run = p as { automationId?: string } | undefined;
          if (run?.automationId === created.id) {
            unsub();
            resolve();
          }
        });
      });
      kernel.events.emit("deploy.completed", { env: "prod", version: "2.3.4" });
      await finished;
      await new Promise((r) => setTimeout(r, 10));

      expect(sentMessages.some((m) => m.includes("Deployed 2.3.4 to prod"))).toBe(true);
      expect(sentMessages.some((m) => m.includes("**Deploy Watcher**"))).toBe(true);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("delivers reuse session prompts via SessionInbox with kind=schedule.result", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-reuse-"));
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

      const target = await sessions.createSession({
        cwd: tmpDir,
        model: { provider: "stub", id: "stub-model" },
      });
      const countBefore = sessions.listSessions().length;

      const created = (await router.dispatch("automation.create", {
        name: "Reuse Inbox Check",
        manual: true,
        cwd: tmpDir,
        prompt: "Hourly digest for {{automation.name}}",
        reuseSession: target.id,
      })) as { id: string };

      const run = (await router.dispatch("automation.run", {
        id: created.id,
        wait: true,
      })) as { status: string; sessionIds: string[] };

      expect(run.status).toBe("ok");
      expect(run.sessionIds).toEqual([target.id]);
      // No new session created
      expect(sessions.listSessions().length).toBe(countBefore);

      // Verify inbox entry was enqueued with kind="schedule.result"
      const inboxItems = await router.inbox.list(target.id, {
        includeDelivered: true,
      });
      expect(
        inboxItems.some(
          (it) =>
            it.kind === "schedule.result" &&
            it.sourceId === created.id &&
            String(it.payload.body).includes("Hourly digest for Reuse Inbox Check"),
        ),
      ).toBe(true);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces mandatory approval card on automation tool create/update/enable and blocks subagents", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-tool-"));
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

      // Create main session with turbo permissionMode (approval MUST still be required!)
      const mainSession = await sessions.createSession({
        cwd: tmpDir,
        model: { provider: "stub", id: "stub-model" },
        permissionMode: "turbo",
      });
      // Create a subagent session (parentSessionId set)
      const subSession = await sessions.createSession({
        cwd: tmpDir,
        model: { provider: "stub", id: "stub-model" },
        metadata: { parentSessionId: mainSession.id },
      });

      const provider = kernel.contributions
        .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
        .find((p) => p.id === CORE_AUTOMATION_TOOL_PROVIDER_ID);
      expect(provider).toBeDefined();

      // 1. Subagent call is rejected
      const subRes = await provider!.callTool(
        { id: "c1", name: "automation", arguments: { action: "list" } },
        { cwd: tmpDir, metadata: { sessionId: subSession.id } },
      );
      expect(subRes.isError).toBe(true);

      // 2. Main session create -> approval card emitted; deny blocks creation
      const denyPromise = new Promise<string>((resolve) => {
        const unsub = kernel.events.on(SESSION_EVENT_TOPIC, (payload) => {
          const p = payload as {
            sessionId?: string;
            event?: { type?: string; id?: string; detail?: Record<string, unknown> };
          };
          if (p.sessionId === mainSession.id && p.event?.type === "approval.request" && p.event.id) {
            expect(p.event.detail?.trigger).toContain("cron");
            expect(p.event.detail?.permissionMode).toBe("review");
            unsub();
            resolve(p.event.id);
          }
        });
      });

      const createDenyCall = provider!.callTool(
        {
          id: "c2",
          name: "automation",
          arguments: {
            action: "create",
            name: "Morning PR Summary",
            cron: "0 9 * * 1-5",
            prompt: "Summarize yesterday PRs",
            permissionMode: "review",
          },
        },
        { cwd: tmpDir, metadata: { sessionId: mainSession.id } },
      );

      const reqId1 = await denyPromise;
      await sessions.respond(mainSession.id, reqId1, { kind: "deny" });
      const deniedRes = await createDenyCall;
      expect(deniedRes.isError).toBe(true);
      expect(router.automations.list()).toHaveLength(0);

      // 3. Main session create -> allow succeeds
      const allowPromise = new Promise<string>((resolve) => {
        const unsub = kernel.events.on(SESSION_EVENT_TOPIC, (payload) => {
          const p = payload as {
            sessionId?: string;
            event?: { type?: string; id?: string };
          };
          if (p.sessionId === mainSession.id && p.event?.type === "approval.request" && p.event.id) {
            unsub();
            resolve(p.event.id);
          }
        });
      });

      const createAllowCall = provider!.callTool(
        {
          id: "c3",
          name: "automation",
          arguments: {
            action: "create",
            name: "Morning PR Summary",
            cron: "0 9 * * 1-5",
            prompt: "Summarize yesterday PRs",
            permissionMode: "review",
          },
        },
        { cwd: tmpDir, metadata: { sessionId: mainSession.id } },
      );

      const reqId2 = await allowPromise;
      await sessions.respond(mainSession.id, reqId2, { kind: "allow", scope: "once" });
      const allowedRes = await createAllowCall;
      expect(allowedRes.isError).toBeFalsy();
      expect(router.automations.list()).toHaveLength(1);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces activeWindow and maxRunsPerDay on scheduled triggers", async () => {
    // 2026-01-05 is Monday
    const mon08 = new Date(2026, 0, 5, 8, 30, 0).getTime();
    const mon10 = new Date(2026, 0, 5, 10, 30, 0).getTime();
    const sun10 = new Date(2026, 0, 4, 10, 30, 0).getTime();
    const win = { from: "09:00", to: "18:00", weekdays: [1, 2, 3, 4, 5] };

    expect(isWithinActiveWindow(win, mon08)).toBe(false);
    expect(isWithinActiveWindow(win, mon10)).toBe(true);
    expect(isWithinActiveWindow(win, sun10)).toBe(false);

    // Overnight window 22:00 - 06:00
    const overnight = { from: "22:00", to: "06:00" };
    expect(isWithinActiveWindow(overnight, new Date(2026, 0, 5, 23, 0).getTime())).toBe(true);
    expect(isWithinActiveWindow(overnight, new Date(2026, 0, 5, 3, 0).getTime())).toBe(true);
    expect(isWithinActiveWindow(overnight, new Date(2026, 0, 5, 12, 0).getTime())).toBe(false);

    const kernel = createKernel();
    const stub = createStubRuntime();
    kernel.contributions.add(RUNTIME_POINT, stub, "stub");
    kernel.services.register("runtime", stub);
    const sessions = new SessionService(kernel);
    const clock = new FakeClock(mon08);
    const service = new AutomationService(kernel, sessions, { clock });

    const auto = await service.create({
      name: "Window & Quota",
      trigger: { kind: "interval", everySeconds: 300 },
      action: { kind: "notify", message: "ping" },
      policy: { activeWindow: win, maxRunsPerDay: 1 },
    });

    // At 08:30 -> outside_window
    const r1 = await service.triggerRun(auto.id, { trigger: "schedule", wait: true });
    expect(r1.status).toBe("skipped");
    expect(r1.skipReason).toBe("outside_window");

    // At 10:30 -> inside window, 1st run succeeds
    clock.setNow(mon10);
    const r2 = await service.triggerRun(auto.id, { trigger: "schedule", wait: true });
    expect(r2.status).toBe("ok");

    // Same day 10:35 -> hits maxRunsPerDay=1 -> quota_exceeded
    clock.setNow(mon10 + 5 * 60_000);
    const r3 = await service.triggerRun(auto.id, { trigger: "schedule", wait: true });
    expect(r3.status).toBe("skipped");
    expect(r3.skipReason).toBe("quota_exceeded");

    service.dispose();
    await sessions.disposeAll();
    await kernel.dispose();
  });

  it("does not let a catch-up run use up today's maxRunsPerDay", async () => {
    const kernel = createKernel();
    const stub = createStubRuntime();
    kernel.contributions.add(RUNTIME_POINT, stub, "stub");
    kernel.services.register("runtime", stub);
    const sessions = new SessionService(kernel);
    const clock = new FakeClock(new Date(2026, 0, 5, 8, 44, 0).getTime());
    const service = new AutomationService(kernel, sessions, { clock });

    const auto = await service.create({
      name: "Daily with catch-up",
      trigger: { kind: "cron", expr: "30 9 * * *" },
      action: { kind: "notify", message: "ping" },
      policy: { maxRunsPerDay: 1 },
    });

    // Core starts at 08:44 and makes up yesterday's missed 09:30 run.
    const catchup = await service.triggerRun(auto.id, { trigger: "catchup", wait: true });
    expect(catchup.status).toBe("ok");

    // Today's 09:30 run still goes ahead.
    clock.setNow(new Date(2026, 0, 5, 9, 30, 0).getTime());
    const scheduled = await service.triggerRun(auto.id, { trigger: "schedule", wait: true });
    expect(scheduled.status).toBe("ok");

    // A second scheduled run the same day is still limited.
    clock.setNow(new Date(2026, 0, 5, 9, 35, 0).getTime());
    const extra = await service.triggerRun(auto.id, { trigger: "schedule", wait: true });
    expect(extra.status).toBe("skipped");
    expect(extra.skipReason).toBe("quota_exceeded");

    service.dispose();
    await sessions.disposeAll();
    await kernel.dispose();
  });
});
