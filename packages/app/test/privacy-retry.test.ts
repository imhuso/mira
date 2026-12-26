import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  UserInput,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import {
  classifyModelError,
  GROUP_OTHER_RETRY_MAX_ATTEMPTS,
  isPermanentModelError,
  isPrivacyHoldMessage,
} from "../src/rate-limit-retry.ts";
import {
  SESSION_EVENT_TOPIC,
  SessionService,
  type SessionRuntimeEventPayload,
} from "../src/session-service.ts";

const HOLD =
  "Request held back: it contains a value of type PHONE (11 characters), which privacy settings block. Nothing was sent.";

const CAPS: RuntimeCapabilities = {
  subagents: true,
  sessionResume: false,
  thinkingStream: true,
  approvalCallback: false,
  mcp: false,
  modelSwitching: true,
  modelProviders: true,
  costTracking: false,
  rewind: "none",
  steer: false,
  listModels: true,
  modelSwitchInTurn: false,
  permissionModes: ["review", "default", "auto", "turbo"],
};

const PRIMARY: ModelRef = { provider: "magpie", id: "group/team-scout" };
const BACKUP: ModelRef = { provider: "magpie", id: "x" };

// The retry/continuation dispatcher runs on real timers and the negative cases have no event to
// await, so these tests allow a short real interval (same approach as role-model-fallback).
function passTime(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createHarness(
  onPrompt: (callIdx: number) => RuntimeEvent,
  options: {
    readonly model?: ModelRef;
    readonly modelRole?: string;
    readonly candidates?: readonly { spec: string; model: ModelRef }[];
  } = {},
) {
  const kernel = createKernel();
  const prompts: { text: string; model: ModelRef | undefined }[] = [];
  const setModels: ModelRef[] = [];
  let callIdx = 0;
  let currentModel: ModelRef | undefined;
  const runtime: AgentRuntime = {
    id: "runtime-mock",
    capabilities: () => CAPS,
    supportedApis: () => ["openai-completions"],
    async createSession(o): Promise<RuntimeSession> {
      currentModel = o.model;
      return {
        ref: { runtimeId: "runtime-mock", sessionId: `ext-${Date.now()}` },
        prompt: (input: UserInput) => ({
          async *[Symbol.asyncIterator]() {
            prompts.push({ text: input.text, model: currentModel });
            yield onPrompt(++callIdx);
          },
        }),
        abort: async () => undefined,
        setModel: async (m: ModelRef) => {
          currentModel = m;
          setModels.push(m);
        },
        respond: async () => undefined,
        dispose: async () => undefined,
      };
    },
    async resumeSession() {
      throw new Error("not used");
    },
    async listModels() {
      return [];
    },
  };
  kernel.services.register("runtime-mock", runtime);
  const roleCalls: string[] = [];
  kernel.services.register("models", {
    async resolveRoleFallbackCandidates(role: string) {
      roleCalls.push(role);
      return options.candidates ?? [];
    },
  });
  const svc = new SessionService(kernel, "runtime-mock");
  const events: SessionRuntimeEventPayload[] = [];
  kernel.events.on(SESSION_EVENT_TOPIC, (e) => events.push(e as SessionRuntimeEventPayload));
  return { svc, events, prompts, setModels, roleCalls };
}

describe("a privacy hold is terminal for retry, fallback and continuation", () => {
  it("recognizes the hold message and every PRIVACY_* hold code", () => {
    for (const text of [
      HOLD,
      "PRIVACY_BLOCKED",
      "Error: request failed with PRIVACY_NO_DETECTOR",
      "hold: PRIVACY_DETECT_FAILED (detector crashed)",
    ]) {
      expect(isPrivacyHoldMessage(text), text).toBe(true);
      expect(isPermanentModelError(text), text).toBe(true);
    }
    for (const text of [
      "",
      "502 Bad Gateway",
      "401 Unauthorized: invalid_api_key",
      "User location is not supported for the API use.",
    ]) {
      expect(isPrivacyHoldMessage(text), text).toBe(false);
    }
    expect(classifyModelError(HOLD).kind).toBe("other");
  });

  it("does not retry a hold on a group/* model: one prompt, no retry.start, reason kept", async () => {
    let calls = 0;
    const h = createHarness(() => {
      calls++;
      return { type: "turn.end", reason: "error", error: HOLD };
    });
    const s = await h.svc.createSession({ cwd: "/tmp", model: PRIMARY });
    await h.svc.beginPrompt(s.id, { text: "task" });
    await passTime(60);

    expect(calls).toBe(1);
    expect(h.prompts).toHaveLength(1);
    expect(h.events.some((e) => e.event.type === "retry.start")).toBe(false);
    const summary = h.svc.getSession(s.id);
    expect(summary?.status).toBe("error");
    expect(summary?.lastError).toBe(HOLD);
    expect(summary?.model).toEqual(PRIMARY);
  }, 10_000);

  it("does not switch models or resume on a hold when a fallback chain is configured", async () => {
    const h = createHarness(() => ({ type: "turn.end", reason: "error", error: HOLD }), {
      candidates: [{ spec: "magpie/x", model: BACKUP }],
    });
    const s = await h.svc.createSession({
      cwd: "/tmp",
      model: PRIMARY,
      modelRole: "team_coder",
    });
    await h.svc.beginPrompt(s.id, { text: "task" });
    await passTime(80);

    expect(h.prompts).toHaveLength(1);
    expect(h.setModels).toEqual([]);
    expect(h.roleCalls).toEqual([]);
    expect(h.events.some((e) => e.event.type === "model.fallback")).toBe(false);
    const summary = h.svc.getSession(s.id);
    expect(summary?.status).toBe("error");
    expect(summary?.model).toEqual(PRIMARY);
    expect(summary?.lastError).toBe(HOLD);
  }, 10_000);

  it("still retries an ordinary retryable error on group/* as before", async () => {
    let calls = 0;
    const h = createHarness(() => {
      calls++;
      return calls === 1
        ? { type: "turn.end", reason: "error", error: "HTTP 502 Bad Gateway. Retry after 1s." }
        : { type: "turn.end", reason: "done" };
    });
    const s = await h.svc.createSession({ cwd: "/tmp", model: PRIMARY });
    await h.svc.beginPrompt(s.id, { text: "task" });

    expect(h.events.some((e) => e.event.type === "retry.start" && e.event.delayMs === 1_000)).toBe(
      true,
    );
    expect(h.svc.getSession(s.id)?.status).toBe("running");
    await passTime(1_300);
    expect(calls).toBe(2);
    expect(h.svc.getSession(s.id)?.status).toBe("idle");
  }, 10_000);

  it("still retries a non-permanent opaque error on group/* as before", async () => {
    const h = createHarness(() => ({
      type: "turn.end",
      reason: "error",
      error: "group/team-scout: empty completion",
    }));
    const s = await h.svc.createSession({ cwd: "/tmp", model: PRIMARY });
    await h.svc.beginPrompt(s.id, { text: "task" });

    const retryStart = h.events.find((e) => e.event.type === "retry.start");
    expect(retryStart?.event.type === "retry.start" ? retryStart.event.maxAttempts : undefined).toBe(
      GROUP_OTHER_RETRY_MAX_ATTEMPTS,
    );
    await h.svc.disposeSession(s.id);
  }, 10_000);
});
