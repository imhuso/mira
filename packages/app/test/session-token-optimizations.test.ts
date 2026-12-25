import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import {
  PromptTemplateRegistry,
  REPORT_OUTCOME_TOOL_DEFINITION,
  SESSION_COMPACTED_TOPIC,
  SESSION_OUTCOME_PROMPT_RULE,
  SessionInboxService,
  SessionService,
  TeamWatchService,
  type SessionCompactedEventPayload,
} from "../src/index.ts";
import { DEFAULT_COMPACTION_THRESHOLD_PERCENT } from "../src/mira-config.ts";
import { isNonWakingInboxItem } from "../src/session-inbox.ts";

class AutoCompactStubRuntime implements AgentRuntime {
  readonly id = "stub-925";
  capabilities(): RuntimeCapabilities {
    return {
      subagents: false,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["default", "auto", "turbo"],
      contextShake: false,
    };
  }

  compactCalls = 0;
  compactShouldThrow = false;
  compactTokensAfter: number | undefined = 15_000;
  readonly receivedPrompts: string[] = [];
  private usagePerTurn: number[] = [];
  private turnIdx = 0;

  setUsageSequence(seq: number[]): void {
    this.usagePerTurn = [...seq];
    this.turnIdx = 0;
  }

  private buildSession(sessionId: string): RuntimeSession {
    const rt = this;
    return {
      ref: { runtimeId: rt.id, sessionId },
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        rt.receivedPrompts.push(input.text);
        const tokens = rt.usagePerTurn[rt.turnIdx] ?? 0;
        rt.turnIdx += 1;
        if (tokens > 0) {
          yield {
            type: "usage",
            tokens: { inputTokens: tokens, outputTokens: 200 },
          };
        }
        yield { type: "text.delta", text: "ok" };
        yield { type: "turn.end", reason: "done" };
      },
      async setModel() {},
      async respond() {},
      async compact() {
        rt.compactCalls += 1;
        if (rt.compactShouldThrow) {
          throw new Error("compact service unavailable");
        }
        return {
          summary: "compacted summary",
          tokensBefore: 70_000,
          ...(rt.compactTokensAfter !== undefined
            ? { tokensAfter: rt.compactTokensAfter }
            : {}),
        };
      },
      async abort() {},
      async dispose() {},
    };
  }

  async createSession(_opts: SessionOptions): Promise<RuntimeSession> {
    return this.buildSession(`stub-rt-${Math.random().toString(36).slice(2, 8)}`);
  }

  async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
    return this.buildSession(ref.sessionId);
  }

  async listModels() {
    return [];
  }

  supportedApis() {
    return [];
  }
}

function makeAutoCompactHarness(contextWindow = 100_000) {
  const kernel = createKernel();
  const runtime = new AutoCompactStubRuntime();
  kernel.services.register("runtime", runtime);
  kernel.services.register("models", {
    listModels: async () => [
      {
        id: "test-model",
        name: "Test Model",
        provider: "stub",
        contextWindow,
      },
    ],
    getTiers: async () => [
      {
        tier: "default",
        available: true,
        model: {
          id: "test-model",
          name: "Test Model",
          provider: "stub",
          contextWindow,
        },
      },
    ],
  });
  const sessions = new SessionService(kernel);
  return { kernel, runtime, sessions };
}

describe("Main session token optimizations", () => {
  describe("1. Turn-boundary auto-compaction with observable event & loop protection", () => {
    it("defaults compaction thresholdPercent to 60% and auto-compacts at turn boundary with observable event", async () => {
      expect(DEFAULT_COMPACTION_THRESHOLD_PERCENT).toBe(60);

      const { kernel, runtime, sessions } = makeAutoCompactHarness(100_000);
      const compactedEvents: SessionCompactedEventPayload[] = [];
      kernel.events.on(SESSION_COMPACTED_TOPIC, (ev) => {
        compactedEvents.push(ev as SessionCompactedEventPayload);
      });

      const created = await sessions.createSession({
        cwd: process.cwd(),
        model: { provider: "stub", id: "test-model" } as ModelRef,
      });

      // Turn 1: 55% (< 60%) -> no compact
      // Turn 2: 65% (>= 60%) -> auto-compacts synchronously at turn boundary
      runtime.setUsageSequence([55_000, 65_000]);

      await sessions.prompt(created.id, { text: "turn 1" });
      expect(runtime.compactCalls).toBe(0);
      expect(compactedEvents).toHaveLength(0);

      await sessions.prompt(created.id, { text: "turn 2" });
      expect(runtime.compactCalls).toBe(1);
      expect(compactedEvents).toHaveLength(1);
      expect(compactedEvents[0]?.automatic).toBe(true);
      expect(compactedEvents[0]?.sessionId).toBe(created.id);
      expect(compactedEvents[0]?.summary).toBe("compacted summary");

      await sessions.disposeAll();
    });

    it("enforces turn cooldown so auto-compaction does not loop every turn when context stays above threshold", async () => {
      const { runtime, sessions } = makeAutoCompactHarness(100_000);
      const created = await sessions.createSession({
        cwd: process.cwd(),
        model: { provider: "stub", id: "test-model" } as ModelRef,
      });

      // Context stays at 65% (above 60% threshold, below hard ceiling 75%)
      runtime.setUsageSequence([65_000, 65_000, 65_000, 65_000]);

      await sessions.prompt(created.id, { text: "t1" }); // triggers compact #1 (turn 1)
      expect(runtime.compactCalls).toBe(1);

      await sessions.prompt(created.id, { text: "t2" }); // within cooldown (diff=1 < 3) -> skipped
      expect(runtime.compactCalls).toBe(1);

      await sessions.prompt(created.id, { text: "t3" }); // within cooldown (diff=2 < 3) -> skipped
      expect(runtime.compactCalls).toBe(1);

      await sessions.prompt(created.id, { text: "t4" }); // cooldown elapsed (diff=3 >= 3) -> triggers compact #2
      expect(runtime.compactCalls).toBe(2);

      await sessions.disposeAll();
    });

    it("backs off on auto-compaction failure without failing the turn", async () => {
      const { runtime, sessions } = makeAutoCompactHarness(100_000);
      runtime.compactShouldThrow = true;

      const created = await sessions.createSession({
        cwd: process.cwd(),
        model: { provider: "stub", id: "test-model" } as ModelRef,
      });

      runtime.setUsageSequence([70_000, 70_000, 70_000, 70_000]);

      // Turn 1: attempts compact (tries remote/handoff/soft -> fails) -> backoffUntilTurn = 1 + 1 = 2
      await sessions.prompt(created.id, { text: "t1" });
      const callsAfterT1 = runtime.compactCalls;
      expect(callsAfterT1).toBeGreaterThan(0);

      // Turn 2: attempts compact -> fails -> failures=2 -> backoffUntilTurn = 2 + 2 = 4
      await sessions.prompt(created.id, { text: "t2" });
      const callsAfterT2 = runtime.compactCalls;
      expect(callsAfterT2).toBeGreaterThan(callsAfterT1);

      // Turn 3: skipped because 3 < 4 (exponential backoff active)
      await sessions.prompt(created.id, { text: "t3" });
      expect(runtime.compactCalls).toBe(callsAfterT2);

      // Turn 4: backoff elapsed -> attempts again and succeeds
      runtime.compactShouldThrow = false;
      await sessions.prompt(created.id, { text: "t4" });
      expect(runtime.compactCalls).toBeGreaterThan(callsAfterT2);

      await sessions.disposeAll();
    });
  });

  describe("2. Background notification debounce batching & low-priority non-wakeup", () => {
    it("batches multiple waking background notifications within mergeWindowMs into a single turn", async () => {
      const { kernel, runtime, sessions } = makeAutoCompactHarness();
      const inbox = new SessionInboxService(kernel, sessions, {
        sweepIntervalMs: 0,
        getConfig: () => ({
          userPromptFirst: true,
          steerWhileRunning: false,
          mergeWindowMs: 80,
          maxItemChars: 6000,
          pauseAfterUserAbort: true,
        }),
      });
      kernel.services.register("inbox", inbox);

      const session = await sessions.createSession({
        cwd: process.cwd(),
        model: { provider: "stub", id: "test-model" } as ModelRef,
      });

      await inbox.enqueue({
        sessionId: session.id,
        kind: "agent.result",
        sourceId: "a1",
        payload: { title: "Worker 1", body: "Finished task 1" },
      });
      await new Promise((r) => setTimeout(r, 25));
      await inbox.enqueue({
        sessionId: session.id,
        kind: "job.finished",
        sourceId: "job1",
        payload: { title: "Build job", body: "Build passed" },
      });

      // Wait for debounce window to flush
      for (let i = 0; i < 40 && runtime.receivedPrompts.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(runtime.receivedPrompts).toHaveLength(1);
      expect(runtime.receivedPrompts[0]).toContain("Finished task 1");
      expect(runtime.receivedPrompts[0]).toContain("Build passed");

      inbox.dispose();
      await sessions.disposeAll();
    });

    it("does not wake an idle main session for pure reminders (handoffNoticeAt / agent.cc / low priority), and bundles them on next real turn or user prompt", async () => {
      expect(
        isNonWakingInboxItem({
          kind: "system.notice",
          sourceId: "watch:a1:handoffNoticeAt",
          payload: { rule: "handoffNoticeAt" },
        }),
      ).toBe(true);
      expect(
        isNonWakingInboxItem({
          kind: "agent.cc",
          sourceId: "a1",
          payload: {},
        }),
      ).toBe(true);
      expect(
        isNonWakingInboxItem({
          kind: "system.notice",
          sourceId: "custom:1",
          payload: { priority: "low" },
        }),
      ).toBe(true);

      const { kernel, runtime, sessions } = makeAutoCompactHarness();
      const inbox = new SessionInboxService(kernel, sessions, {
        sweepIntervalMs: 0,
        getConfig: () => ({
          userPromptFirst: true,
          steerWhileRunning: false,
          mergeWindowMs: 20,
          maxItemChars: 6000,
          pauseAfterUserAbort: true,
        }),
      });
      kernel.services.register("inbox", inbox);

      const session = await sessions.createSession({
        cwd: process.cwd(),
        model: { provider: "stub", id: "test-model" } as ModelRef,
      });

      // Enqueue handoffNoticeAt + agent.cc while session is idle
      await inbox.enqueue({
        sessionId: session.id,
        kind: "system.notice",
        sourceId: "watch:coder-1:handoffNoticeAt",
        payload: {
          rule: "handoffNoticeAt",
          nonWaking: true,
          priority: "low",
          title: "Watch alert (handoffNoticeAt): coder-1",
          body: 'Agent "coder-1" reached 72% context usage (handoffNoticeAt=70%).',
        },
      });
      await inbox.enqueue({
        sessionId: session.id,
        kind: "agent.cc",
        sourceId: "reviewer-1",
        payload: {
          title: "reviewer-1 -> coder-1",
          body: "CC: sent 1 direct-fix item to coder-1",
        },
      });

      await new Promise((r) => setTimeout(r, 80));

      // Idle main session must NOT have been woken!
      expect(runtime.receivedPrompts).toHaveLength(0);
      expect(await inbox.list(session.id)).toHaveLength(2);

      // Next user prompt drains and attaches the pending reminders
      await sessions.prompt(session.id, { text: "What is the current status?" });
      expect(runtime.receivedPrompts).toHaveLength(1);
      expect(runtime.receivedPrompts[0]).toContain("What is the current status?");
      expect(runtime.receivedPrompts[0]).toContain("Background Reminders (2)");
      expect(runtime.receivedPrompts[0]).toContain("handoffNoticeAt=70%");
      expect(runtime.receivedPrompts[0]).toContain("direct-fix item");
      expect(await inbox.list(session.id)).toHaveLength(0);

      // Enqueue another handoffNoticeAt, then a high-priority agent.result -> bundled into 1 wake
      await inbox.enqueue({
        sessionId: session.id,
        kind: "system.notice",
        sourceId: "watch:coder-2:handoffNoticeAt",
        payload: {
          rule: "handoffNoticeAt",
          body: 'Agent "coder-2" reached 75% context usage.',
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(runtime.receivedPrompts).toHaveLength(1);

      await inbox.enqueue({
        sessionId: session.id,
        kind: "agent.result",
        sourceId: "coder-2",
        payload: { title: "coder-2", body: "All tests passing, PR ready." },
      });
      for (let i = 0; i < 40 && runtime.receivedPrompts.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(runtime.receivedPrompts).toHaveLength(2);
      expect(runtime.receivedPrompts[1]).toContain("All tests passing, PR ready.");
      expect(runtime.receivedPrompts[1]).toContain("coder-2");

      inbox.dispose();
      await sessions.disposeAll();
    });
  });

  describe("3. report_outcome prompt & tool description optimization", () => {
    it("instructs calling report_outcome only on actual state changes (English single-source)", () => {
      const registry = new PromptTemplateRegistry();
      const ruleFromRegistry = registry.show("session.outcomeRule").content;

      for (const text of [
        SESSION_OUTCOME_PROMPT_RULE,
        REPORT_OUTCOME_TOOL_DEFINITION.description,
        ruleFromRegistry,
      ]) {
        expect(text).toMatch(/state actually changes|only when the.*state/i);
        expect(text).toMatch(/not.*again|do not call/i);
      }
    });
  });

  describe("4. Repeated tool interception attaches concrete usage examples on 2nd+ trigger", () => {
    it("attaches concrete usage examples on 2nd+ sleepPoll and scriptGuard interceptions", async () => {
      const kernel = createKernel();
      const fakeAgent = {
        id: "agent-coder-1",
        name: "coder-1",
        role: "coder",
        parentSessionId: "parent-1",
        childSessionId: "child-1",
        status: "running",
        requestCount: 1,
      };
      kernel.services.register("agents", {
        getByChildSessionId: (sid: string) => (sid === "child-1" ? fakeAgent : undefined),
        listAgents: () => [fakeAgent],
        findAgent: (id: string) => (id === fakeAgent.id ? fakeAgent : undefined),
      });
      kernel.services.register("sessions", {
        getSession: () => ({ id: "parent-1", cwd: process.cwd() }),
      });
      kernel.services.register("config.layered", {
        getSnapshot: () => ({
          config: {
            team: {
              watch: {
                enabled: true,
                enforce: true,
                sleepPollMinSeconds: 5,
                repeatLimit: 4,
                scriptGuard: true,
              },
            },
          },
        }),
      });

      const watchSvc = new TeamWatchService(kernel);
      const hook = watchSvc.createWatchHook();

      // 1st sleepPoll block: standard guidance, no "Correct usage examples:" block yet
      const sleep1 = await hook.run({
        phase: "tool.before",
        sessionId: "child-1",
        toolName: "bash",
        args: { command: "sleep 30" },
      });
      expect(sleep1.allow).toBe(false);
      expect(sleep1.reason).toContain("Use bash with a larger `timeout`");
      expect(sleep1.reason).not.toContain("Correct usage examples:");

      // 2nd sleepPoll block: includes concrete usage examples!
      const sleep2 = await hook.run({
        phase: "tool.before",
        sessionId: "child-1",
        toolName: "bash",
        args: { command: "sleep 30" },
      });
      expect(sleep2.allow).toBe(false);
      expect(sleep2.reason).toContain("attempt #2");
      expect(sleep2.reason).toContain("Correct usage examples:");
      expect(sleep2.reason).toContain('bash({ command: "<cmd>", timeout: 600 })');
      expect(sleep2.reason).not.toContain("wait({");
      expect(sleep2.reason).toContain('bash({ command: "<cmd>", async: true })');

      // 3rd sleepPoll block: still includes examples + STOP escalation
      const sleep3 = await hook.run({
        phase: "tool.before",
        sessionId: "child-1",
        toolName: "bash",
        args: { command: "sleep 30" },
      });
      expect(sleep3.allow).toBe(false);
      expect(sleep3.reason).toContain("Correct usage examples:");
      expect(sleep3.reason).toContain("STOP:");

      // 1st scriptGuard block: no examples yet
      const sg1 = await hook.run({
        phase: "tool.before",
        sessionId: "child-1",
        toolName: "bash",
        args: { command: "sed -i '' 's/foo/bar/g' src/index.ts" },
      });
      expect(sg1.allow).toBe(false);
      expect(sg1.reason).not.toContain("Correct usage examples:");

      // 2nd scriptGuard block: attaches concrete edit/write examples
      const sg2 = await hook.run({
        phase: "tool.before",
        sessionId: "child-1",
        toolName: "bash",
        args: { command: "sed -i '' 's/foo/bar/g' src/index.ts" },
      });
      expect(sg2.allow).toBe(false);
      expect(sg2.reason).toContain("Correct usage examples:");
      expect(sg2.reason).toContain('edit({ path: "src/file.ts"');

      watchSvc.dispose();
    });
  });
});
