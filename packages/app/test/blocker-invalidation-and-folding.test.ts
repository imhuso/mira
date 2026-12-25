import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import type { AgentRuntime, Decision, RuntimeSession, UserInput } from "@mira/runtime-api";
import { describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  SESSION_EVENT_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  UNATTENDED_LEDGER_UPDATED_TOPIC,
} from "../src/index.ts";
import { computeHardGateInputFingerprint } from "../src/session-service.ts";
import { HARD_GATE_OPTION_DENY } from "../src/unattended-service.ts";

interface RecordedPrompt {
  readonly sessionId: string;
  readonly input: UserInput;
}

function createFakeRuntime(options?: {
  readonly onRespond?: (reqId: string, decision: Decision) => void;
}) {
  let seq = 0;
  const prompts: RecordedPrompt[] = [];
  const runtime: AgentRuntime = {
    id: "fake",
    supportedApis: () => [],
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: false,
      approvalCallback: true,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      turnContext: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(): Promise<RuntimeSession> {
      const sid = `rt_${++seq}`;
      return {
        ref: { runtimeId: "fake", sessionId: sid },
        async *prompt(input: UserInput) {
          prompts.push({ sessionId: sid, input });
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond(reqId, decision) {
          options?.onRespond?.(reqId, decision);
        },
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [{ id: "test-model", name: "Test Model", provider: "fake" }];
    },
  };
  return { runtime, prompts };
}

function createHarness(options?: {
  readonly onRespond?: (reqId: string, decision: Decision) => void;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-"));
  const kernel = createKernel();
  kernel.services.register(
    "config.mira",
    new MiraConfigStore(path.join(dir, "config.yml")),
    "core",
  );
  const { runtime, prompts } = createFakeRuntime(options);
  kernel.services.register("runtime", runtime, "core");
  const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
    headless: true,
  });
  return {
    dir,
    kernel,
    router,
    prompts,
    cleanup() {
      router.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function waitForLedgerResolved(kernel: Kernel, expectedCount: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let count = 0;
    const unsub = kernel.events.on<{ action?: string }>(
      UNATTENDED_LEDGER_UPDATED_TOPIC,
      (ev) => {
        if (ev?.action === "resolved") {
          count += 1;
          if (count >= expectedCount) {
            unsub();
            resolve();
          }
        }
      },
    );
  });
}

describe("blocker invalidation on session done, same-topic folding, and secret-read guidance", () => {
  it.each(["done", "can_close"] as const)(
    "auto-resolves open blockers with reason 'session-done' and hard-gate choice '维持禁止' when main session outcome becomes %s, without resuming",
    async (terminalState) => {
      const h = createHarness();
      try {
        const main = await h.router.sessions.createSession({ cwd: h.dir });
        const grantSpy = vi.spyOn(h.router.sessions, "grantHardGateOnce");
        const beginPromptSpy = vi.spyOn(h.router.sessions, "beginPrompt");

        const hg = await h.router.unattended.logEntry({
          kind: "blocker",
          sessionId: main.id,
          repoRoot: h.dir,
          topic: "hard-gate:secret-read",
          point: "硬闸：bash",
          question: "是否放行「bash」？",
          scene: '{"command":"cat ~/.mira/config.yml"}',
          inputFingerprint: computeHardGateInputFingerprint("bash", {
            command: "cat ~/.mira/config.yml",
          }),
          source: "system",
        });
        const askBlocker = await h.router.unattended.logEntry({
          kind: "blocker",
          sessionId: main.id,
          repoRoot: h.dir,
          topic: "ask:product",
          summary: "Choose fallback strategy",
          source: "lead",
        });

        expect((await h.router.unattended.status()).unresolvedBlockerCount).toBe(2);
        expect(await h.router.attention.list({ kind: "unattended-blocker" })).toHaveLength(2);

        const resolved2 = waitForLedgerResolved(h.kernel, 2);
        h.router.sessions.setSessionOutcome(main.id, {
          state: terminalState,
          summary: "Finished task without needing blocked steps",
          source: "reported",
          updatedAt: Date.now(),
        });
        await resolved2;

        const openAfter = await h.router.unattended.listBlockers({
          sessionId: main.id,
          includeResolved: false,
        });
        expect(openAfter).toHaveLength(0);
        expect((await h.router.unattended.status()).unresolvedBlockerCount).toBe(0);
        expect(await h.router.attention.list({ kind: "unattended-blocker" })).toHaveLength(0);

        const allAfter = await h.router.unattended.listLedger({
          sessionId: main.id,
          kind: "blocker",
          includeResolved: true,
        });
        const resolvedHg = allAfter.find((e) => e.id === hg.id);
        const resolvedAsk = allAfter.find((e) => e.id === askBlocker.id);
        expect(resolvedHg?.resolved).toBe(true);
        expect(resolvedHg?.resolvedNote).toBe("session-done");
        expect(resolvedHg?.resolvedChoice).toBe(HARD_GATE_OPTION_DENY);
        expect(resolvedAsk?.resolved).toBe(true);
        expect(resolvedAsk?.resolvedNote).toBe("session-done");
        expect(resolvedAsk?.resolvedChoice).toBeUndefined();

        expect(grantSpy).not.toHaveBeenCalled();
        expect(beginPromptSpy).not.toHaveBeenCalled();
      } finally {
        h.cleanup();
      }
    },
  );

  it("retains open blockers on needs_user/blocked/background outcomes, subagent done outcomes, and manual user resume", async () => {
    const h = createHarness();
    try {
      const main = await h.router.sessions.createSession({
        cwd: h.dir,
        model: { id: "test-model", provider: "fake" },
      });
      const child = await h.router.sessions.createSession({
        cwd: h.dir,
        model: { id: "test-model", provider: "fake" },
        metadata: { parentSessionId: main.id },
      });

      const b = await h.router.unattended.logEntry({
        kind: "blocker",
        sessionId: child.id, // attributed to main session via resolveTargetMainSessionId
        repoRoot: h.dir,
        topic: "hard-gate:secret-read",
        summary: "Subagent attempted secret read",
        source: "system",
      });
      expect(b.sessionId).toBe(main.id);

      for (const nonDoneState of ["needs_user", "blocked", "background"] as const) {
        h.router.sessions.setSessionOutcome(main.id, {
          state: nonDoneState,
          summary: `State is ${nonDoneState}`,
          source: "reported",
          updatedAt: Date.now(),
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(
          await h.router.unattended.listBlockers({ sessionId: main.id }),
        ).toHaveLength(1);
        expect(
          await h.router.attention.list({ kind: "unattended-blocker" }),
        ).toHaveLength(1);
      }

      // Child subagent reporting done MUST NOT clear main session's blockers
      h.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
        sessionId: child.id,
        outcome: {
          state: "done",
          summary: "Subagent finished slice",
          source: "reported",
          updatedAt: Date.now(),
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(await h.router.unattended.listBlockers({ sessionId: main.id })).toHaveLength(1);

      // Manual user resume (sending a new prompt, which clears outcome to null) MUST NOT clear blockers
      await h.router.sessions.prompt(main.id, { text: "Continue working on other files" });
      await new Promise((r) => setTimeout(r, 20));
      expect(await h.router.unattended.listBlockers({ sessionId: main.id })).toHaveLength(1);
      expect(await h.router.attention.list({ kind: "unattended-blocker" })).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it("folds same-session same-topic hard-gate retries into one blocker, bumps occurrences, and emits alternative config guidance", async () => {
    const responded: Array<{ sessionId: string; id: string; decision: Decision }> = [];
    const h = createHarness();
    try {
      const main = await h.router.sessions.createSession({
        cwd: h.dir,
        model: { id: "test-model", provider: "fake" },
      });
      const child = await h.router.sessions.createSession({
        cwd: h.dir,
        model: { id: "test-model", provider: "fake" },
        metadata: { parentSessionId: main.id },
      });

      vi.spyOn(h.router.sessions, "respond").mockImplementation(
        async (sessionId, reqId, decision) => {
          responded.push({ sessionId, id: reqId, decision });
          return { settled: true };
        },
      );

      await h.router.unattended.set({ scope: "all", on: true });

      const attempts: Array<{ sid: string; toolName: string; input: Record<string, unknown> }> = [
        { sid: main.id, toolName: "bash", input: { command: "cat ~/.mira/config.yml" } },
        { sid: main.id, toolName: "bash", input: { command: "head -50 ~/.mira/config.yml" } },
        { sid: child.id, toolName: "read", input: { path: "~/.mira/config.yml" } },
        { sid: main.id, toolName: "bash", input: { command: "tail -20 ~/.mira/config.yml" } },
      ];

      for (let i = 0; i < attempts.length; i++) {
        const a = attempts[i]!;
        h.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: a.sid,
          event: {
            type: "approval.request",
            id: `appr-458-${i + 1}`,
            action: a.toolName,
            detail: { toolName: a.toolName, input: a.input },
          },
        });
        await new Promise((r) => setTimeout(r, 25));
      }

      const openBlockers = await h.router.unattended.listBlockers({
        sessionId: main.id,
      });
      expect(openBlockers).toHaveLength(1);
      expect(openBlockers[0]!.code).toBe("B1");
      expect(openBlockers[0]!.occurrences).toBe(4);
      // Folding updates question, scene, and fingerprint to the latest command
      expect(openBlockers[0]!.question).toContain("tail -20 ~/.mira/config.yml");
      expect(openBlockers[0]!.scene).toContain("tail -20 ~/.mira/config.yml");
      expect(openBlockers[0]!.inputFingerprint).toBe(
        computeHardGateInputFingerprint("bash", { command: "tail -20 ~/.mira/config.yml" }),
      );

      expect(responded).toHaveLength(4);
      const reasons = responded.map((r) =>
        r.decision.kind === "deny" ? (r.decision.reason ?? "") : "",
      );
      expect(reasons[0]).toContain("已登记为待决 B1");
      expect(reasons[1]).toContain("同类已登记 B1，勿换写法重试");
      expect(reasons[2]).toContain("同类已登记 B1，勿换写法重试");
      expect(reasons[3]).toContain("已触发熔断");
      expect(reasons[3]).toContain("同类已登记 B1，勿换写法重试");

      // Every secret-read denial includes the safe read-only config guidance (without claiming config get is redacted)
      for (const reason of reasons) {
        expect(reason).toContain("mira config keys");
        expect(reason).toContain("mira config explain <key>");
        expect(reason).not.toContain("已脱敏");
      }

      // A different hard-gate topic on the same session still gets its own B2 entry
      h.kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: main.id,
        event: {
          type: "approval.request",
          id: "appr-458-publish",
          action: "bash",
          detail: { toolName: "bash", input: { command: "npm publish" } },
        },
      });
      await new Promise((r) => setTimeout(r, 25));

      const afterSecondTopic = await h.router.unattended.listBlockers({
        sessionId: main.id,
      });
      expect(afterSecondTopic).toHaveLength(2);
      expect(afterSecondTopic.map((b) => b.code)).toEqual(["B1", "B2"]);
    } finally {
      h.cleanup();
    }
  });

  it("enriches present-mode secret-read user denials and carries hard_gate_hint in turnContext", async () => {
    const h = createHarness();
    try {
      const main = await h.router.sessions.createSession({
        cwd: h.dir,
        model: { id: "test-model", provider: "fake" },
      });
      await h.router.sessions.prompt(main.id, { text: "hello" });

      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]!.input.turnContext?.hard_gate_hint).toContain(
        "mira config explain <key>",
      );

      // Present-mode approval requested via requestInteractiveApproval -> denied without custom reason
      const secretDecisionPromise = h.router.sessions.requestInteractiveApproval(main.id, {
        action: "bash",
        detail: {
          toolName: "bash",
          input: { command: "cat ~/.mira/config.yml" },
        },
      });
      const pending1 = h.router.sessions.listPendingApprovals(main.id);
      expect(pending1).toHaveLength(1);
      await h.router.sessions.respond(main.id, pending1[0]!.id, { kind: "deny" });
      const secretDecision = await secretDecisionPromise;
      expect(secretDecision.kind).toBe("deny");
      expect(
        secretDecision.kind === "deny" ? secretDecision.reason : undefined,
      ).toContain("mira config explain <key>");

      // Non-secret-read denial without custom reason stays untouched
      const normalDecisionPromise = h.router.sessions.requestInteractiveApproval(main.id, {
        action: "bash",
        detail: {
          toolName: "bash",
          input: { command: "npm publish" },
        },
      });
      const pending2 = h.router.sessions.listPendingApprovals(main.id);
      await h.router.sessions.respond(main.id, pending2[0]!.id, { kind: "deny" });
      const normalDecision = await normalDecisionPromise;
      expect(normalDecision).toEqual({ kind: "deny" });
    } finally {
      h.cleanup();
    }
  });
});
