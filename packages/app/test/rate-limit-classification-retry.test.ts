import { afterEach, describe, expect, it, vi } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  UserInput,
} from "@mira/runtime-api";
import {
  classifyModelError,
  computeRetryBackoffMs,
  GROUP_OTHER_RETRY_MAX_ATTEMPTS,
  GROUP_TRANSIENT_RETRY_MAX_ATTEMPTS,
  isGroupModelRef,
  isPermanentModelError,
  parseRateLimitResetMs,
} from "../src/rate-limit-retry.js";
import {
  SESSION_EVENT_TOPIC,
  SessionService,
  type SessionRuntimeEventPayload,
} from "../src/session-service.js";

function createControllableRuntime(
  onPrompt: (input: UserInput, callIdx: number) => AsyncIterable<RuntimeEvent>,
): AgentRuntime {
  let callIdx = 0;
  return {
    id: "mock-rl",
    capabilities: () =>
      ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        costTracking: false,
        turnContext: false,
      }) as unknown as RuntimeCapabilities,
    async createSession() {
      const session: RuntimeSession = {
        ref: { runtimeId: "mock-rl", sessionId: `ext-${Date.now()}` },
        prompt: (input) => onPrompt(input, ++callIdx),
        abort: async () => undefined,
        setModel: async () => undefined,
        respond: async () => undefined,
        dispose: async () => undefined,
      };
      return session;
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [{ id: "m1", provider: "test", name: "Model 1" }];
    },
    supportedApis: () => ["openai-completions"],
  };
}

describe("rate-limit classification and reset hint parsing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("parses reset-in / retry-after / please retry in / h / d / compound durations and rejects unknown units", () => {
    expect(parseRateLimitResetMs("Rate limit exceeded. Quota will reset in 45 seconds.")).toBe(45_000);
    expect(parseRateLimitResetMs("Too many requests, resets in 2m 15s")).toBe(135_000);
    expect(parseRateLimitResetMs("429: Please try again in 12s")).toBe(12_000);
    expect(parseRateLimitResetMs("Please retry in 20s")).toBe(20_000);
    expect(parseRateLimitResetMs("Retry-After: 30")).toBe(30_000);
    expect(parseRateLimitResetMs("try again in 500ms")).toBe(1_000);
    // h / d / compound 1h30m capped at MAX_RETRY_DELAY_MS (300_000)
    expect(parseRateLimitResetMs("resets in 1h30m")).toBe(300_000);
    expect(parseRateLimitResetMs("resets in 2h")).toBe(300_000);
    expect(parseRateLimitResetMs("resets in 1d")).toBe(300_000);
    // Unrecognized unit MUST return undefined (never guess seconds)
    expect(parseRateLimitResetMs("try again in 10 apples")).toBeUndefined();
    expect(parseRateLimitResetMs("retry in 5foo")).toBeUndefined();
    expect(parseRateLimitResetMs("Generic network error")).toBeUndefined();
  });

  it("treats 503 high-demand overload as transient and backs off exponentially with jitter", () => {
    expect(
      classifyModelError(
        "503 gemini-4-neon is currently experiencing high demand, spikes in demand are usually temporary. Please try again later.",
      ),
    ).toEqual({ kind: "rate-limit" });
    expect(classifyModelError("gemini-4-carbon is currently experiencing high demand")).toEqual({
      kind: "rate-limit",
    });
    expect([1, 2, 3, 4, 5, 6].map((a) => computeRetryBackoffMs(a, () => 0.5))).toEqual([
      10_000, 20_000, 40_000, 80_000, 160_000, 160_000,
    ]);
    expect(computeRetryBackoffMs(1, () => 0)).toBe(8_000);
    expect(computeRetryBackoffMs(1, () => 1)).toBe(12_000);
  });

  it("distinguishes per-minute rate limits from hard quota exhaustion (including OpenAI quota wording)", () => {
    expect(
      classifyModelError("HTTP 429 rate_limit_exceeded: limit will reset in 20 seconds"),
    ).toEqual({ kind: "rate-limit", resetAfterMs: 20_000 });

    // Per-minute quota metric is transient rate-limit, NOT hard quota exhaustion
    expect(
      classifyModelError("Quota exceeded for quota metric 'requests per minute'. Please retry in 15s."),
    ).toEqual({ kind: "rate-limit", resetAfterMs: 15_000 });

    // OpenAI hard quota exhaustion without `insufficient_quota` code
    expect(
      classifyModelError("You exceeded your current quota, please check your plan and billing details."),
    ).toEqual({ kind: "quota-exhausted" });

    expect(
      classifyModelError("Error 429: insufficient_quota"),
    ).toEqual({ kind: "quota-exhausted" });

    expect(classifyModelError("Invalid JSON response from upstream")).toEqual({ kind: "other" });
  });

  it("classifies upstream 5xx, timeouts, and network disconnects as transient", () => {
    expect(classifyModelError("500 Internal Server Error")).toEqual({ kind: "transient" });
    expect(classifyModelError("HTTP 502 Bad Gateway")).toEqual({ kind: "transient" });
    expect(classifyModelError("Error 504: Gateway Timeout")).toEqual({ kind: "transient" });
    expect(classifyModelError("Request failed with status code 502")).toEqual({ kind: "transient" });
    expect(classifyModelError("magpie/group/team-scout: no healthy upstream")).toEqual({
      kind: "transient",
    });
    expect(classifyModelError("all upstreams failed for group/team-scout")).toEqual({
      kind: "transient",
    });
    expect(classifyModelError("Request timed out after 30s")).toEqual({ kind: "transient" });
    expect(classifyModelError("connect ETIMEDOUT 10.0.0.1:443")).toEqual({ kind: "transient" });
    expect(classifyModelError("read ECONNRESET")).toEqual({ kind: "transient" });
    expect(classifyModelError("TypeError: fetch failed")).toEqual({ kind: "transient" });
    expect(classifyModelError("socket hang up")).toEqual({ kind: "transient" });
    expect(classifyModelError("502 Bad Gateway, please wait 5s")).toEqual({
      kind: "transient",
      resetAfterMs: 5_000,
    });
    // 503 and overloaded remain rate-limit (also retryable)
    expect(classifyModelError("overloaded_error")).toEqual({ kind: "rate-limit" });
    // Permanent client errors are recognized as non-retryable
    expect(isPermanentModelError("401 Unauthorized: invalid_api_key")).toBe(true);
    expect(isPermanentModelError("User location is not supported for the API use.")).toBe(true);
    expect(isPermanentModelError("502 Bad Gateway")).toBe(false);
    expect(isGroupModelRef({ id: "group/team-scout" })).toBe(true);
    expect(isGroupModelRef({ id: "claude-sonnet-4" })).toBe(false);
  });

  it("SessionService retries transient 5xx/timeout errors and non-permanent group/* errors", async () => {
    // 1. Transient 502 error with retry hint recovers on retry
    {
      let calls = 0;
      const kernel = createKernel();
      kernel.services.register(
        "runtime-mock",
        createControllableRuntime(() => ({
          async *[Symbol.asyncIterator]() {
            calls++;
            if (calls === 1) {
              yield {
                type: "turn.end",
                reason: "error",
                error: "HTTP 502 Bad Gateway. Retry after 1s.",
              };
            } else {
              yield { type: "text.delta", text: "ok" };
              yield { type: "turn.end", reason: "done" };
            }
          },
        })),
      );
      const svc = new SessionService(kernel, "runtime-mock");
      const events: SessionRuntimeEventPayload[] = [];
      kernel.events.on(SESSION_EVENT_TOPIC, (e) => events.push(e as SessionRuntimeEventPayload));

      const s = await svc.createSession({
        cwd: "/tmp",
        model: { provider: "magpie", id: "group/team-scout" },
      });
      await svc.beginPrompt(s.id, { text: "scout task" });

      expect(svc.getSession(s.id)?.status).toBe("running");
      expect(events.some((e) => e.event.type === "retry.start" && e.event.delayMs === 1_000)).toBe(
        true,
      );

      await new Promise((r) => setTimeout(r, 1_300));
      expect(calls).toBe(2);
      expect(svc.getSession(s.id)?.status).toBe("idle");
    }

    // 2. Opaque non-permanent error on group/* schedules retry (bounded by GROUP_OTHER_RETRY_MAX_ATTEMPTS)
    {
      const kernel = createKernel();
      kernel.services.register(
        "runtime-mock",
        createControllableRuntime(() => ({
          async *[Symbol.asyncIterator]() {
            yield {
              type: "turn.end",
              reason: "error",
              error: "group/team-scout: empty completion",
            };
          },
        })),
      );
      const svc = new SessionService(kernel, "runtime-mock");
      const events: SessionRuntimeEventPayload[] = [];
      kernel.events.on(SESSION_EVENT_TOPIC, (e) => events.push(e as SessionRuntimeEventPayload));

      const s = await svc.createSession({
        cwd: "/tmp",
        model: { provider: "magpie", id: "group/team-scout" },
      });
      await svc.beginPrompt(s.id, { text: "scout task" });

      const retryStart = events.find((e) => e.event.type === "retry.start");
      expect(retryStart).toBeDefined();
      expect(
        retryStart?.event.type === "retry.start" ? retryStart.event.maxAttempts : undefined,
      ).toBe(GROUP_OTHER_RETRY_MAX_ATTEMPTS);
      expect(svc.getSession(s.id)?.status).toBe("running");

      await svc.disposeSession(s.id);
    }

    // 3. Permanent client error on group/* does NOT retry
    {
      const kernel = createKernel();
      kernel.services.register(
        "runtime-mock",
        createControllableRuntime(() => ({
          async *[Symbol.asyncIterator]() {
            yield {
              type: "turn.end",
              reason: "error",
              error: "401 Unauthorized: invalid_api_key",
            };
          },
        })),
      );
      const svc = new SessionService(kernel, "runtime-mock");
      const events: SessionRuntimeEventPayload[] = [];
      kernel.events.on(SESSION_EVENT_TOPIC, (e) => events.push(e as SessionRuntimeEventPayload));

      const s = await svc.createSession({
        cwd: "/tmp",
        model: { provider: "magpie", id: "group/team-scout" },
      });
      await svc.beginPrompt(s.id, { text: "scout task" });

      expect(events.some((e) => e.event.type === "retry.start")).toBe(false);
      expect(svc.getSession(s.id)?.status).toBe("error");
    }
  }, 15_000);

  it("SessionService schedules delayed continuation retry (preserving runtimeText), keeps status running, and cancels cleanly on abort / new prompt / dispose", async () => {
    // 1. Delayed retry succeeds with continuation notice & preserves runtimeText
    {
      const seenInputs: UserInput[] = [];
      const kernel = createKernel();
      kernel.services.register(
        "runtime-mock",
        createControllableRuntime((input, idx) => ({
          async *[Symbol.asyncIterator]() {
            seenInputs.push(input);
            if (idx === 1) {
              yield { type: "turn.end", reason: "error", error: "429 Too Many Requests. Please retry in 1s." };
            } else {
              yield { type: "text.delta", text: "recovered" };
              yield { type: "turn.end", reason: "done" };
            }
          },
        })),
      );
      const svc = new SessionService(kernel, "runtime-mock");
      const events: SessionRuntimeEventPayload[] = [];
      kernel.events.on(SESSION_EVENT_TOPIC, (e) => events.push(e as SessionRuntimeEventPayload));

      const s = await svc.createSession({ cwd: "/tmp", model: { provider: "test", id: "m1" } });
      await svc.beginPrompt(s.id, { text: "original task" }, { runtimeText: "subagent-runtime-ctx" });

      // While waiting for retry, status MUST remain "running" (NOT "error") and retry.start emitted
      expect(svc.getSession(s.id)?.status).toBe("running");
      expect(events.some((e) => e.event.type === "retry.start" && e.event.delayMs === 1_000)).toBe(true);

      // Wait for 1s timer -> continuation prompt fires with runtimeText preserved
      await new Promise((r) => setTimeout(r, 1_300));
      expect(seenInputs).toHaveLength(2);
      expect(seenInputs[1]!.text).toBe("subagent-runtime-ctx");
      expect(events.some((e) => e.event.type === "retry.end" && e.event.succeeded === true)).toBe(true);
      expect(svc.getSession(s.id)?.status).toBe("idle");
    }

    // 2. Reverse: abort during wait cancels timer, emits retry.end(succeeded: false), and NEVER re-dispatches
    {
      let calls = 0;
      const kernel = createKernel();
      kernel.services.register(
        "runtime-mock",
        createControllableRuntime(() => ({
          async *[Symbol.asyncIterator]() {
            calls++;
            yield { type: "turn.end", reason: "error", error: "429 rate limit, retry in 1s" };
          },
        })),
      );
      const svc = new SessionService(kernel, "runtime-mock");
      const events: SessionRuntimeEventPayload[] = [];
      kernel.events.on(SESSION_EVENT_TOPIC, (e) => events.push(e as SessionRuntimeEventPayload));

      const s = await svc.createSession({ cwd: "/tmp", model: { provider: "test", id: "m1" } });
      await svc.beginPrompt(s.id, { text: "task" });
      expect(calls).toBe(1);

      await svc.abort(s.id);
      expect(events.some((e) => e.event.type === "retry.end" && e.event.succeeded === false)).toBe(true);

      await new Promise((r) => setTimeout(r, 1_200));
      expect(calls).toBe(1);
    }

    // 3. Reverse: new user prompt during wait cancels timer and NEVER fires stale retry
    {
      const seenTexts: string[] = [];
      const kernel = createKernel();
      kernel.services.register(
        "runtime-mock",
        createControllableRuntime((input) => ({
          async *[Symbol.asyncIterator]() {
            seenTexts.push(input.text);
            if (seenTexts.length === 1) {
              yield { type: "turn.end", reason: "error", error: "429 rate limit, retry in 1s" };
            } else {
              yield { type: "turn.end", reason: "done" };
            }
          },
        })),
      );
      const svc = new SessionService(kernel, "runtime-mock");
      const s = await svc.createSession({ cwd: "/tmp", model: { provider: "test", id: "m1" } });
      await svc.beginPrompt(s.id, { text: "first" });

      // User sends a brand-new prompt before the 1s timer fires
      await svc.beginPrompt(s.id, { text: "user-override" });
      await new Promise((r) => setTimeout(r, 1_200));
      expect(seenTexts).toEqual(["first", "user-override"]);
    }

    // 4. Reverse: dispose during wait cancels timer and NEVER fires retry
    {
      let calls = 0;
      const kernel = createKernel();
      kernel.services.register(
        "runtime-mock",
        createControllableRuntime(() => ({
          async *[Symbol.asyncIterator]() {
            calls++;
            yield { type: "turn.end", reason: "error", error: "429 rate limit, retry in 1s" };
          },
        })),
      );
      const svc = new SessionService(kernel, "runtime-mock");
      const s = await svc.createSession({ cwd: "/tmp", model: { provider: "test", id: "m1" } });
      await svc.beginPrompt(s.id, { text: "first" });
      await svc.disposeSession(s.id);
      await new Promise((r) => setTimeout(r, 1_200));
      expect(calls).toBe(1);
    }
  }, 15_000);

  it("classifies gateway pool exhaustion as quota-exhausted and caps group/* transient retries to 2", async () => {
    expect(
      classifyModelError("503 Sub2API: No available accounts: no available accounts"),
    ).toEqual({ kind: "quota-exhausted" });
    expect(
      classifyModelError("Open Design: [code=insufficient_balance] Wallet balance is insufficient."),
    ).toEqual({ kind: "quota-exhausted" });
    expect(GROUP_TRANSIENT_RETRY_MAX_ATTEMPTS).toBe(2);

    // group/* without fallback caps Core transient/rate-limit retries at GROUP_TRANSIENT_RETRY_MAX_ATTEMPTS (2)
    let calls = 0;
    const kernel = createKernel();
    kernel.services.register(
      "runtime-mock",
      createControllableRuntime(() => ({
        async *[Symbol.asyncIterator]() {
          calls++;
          yield {
            type: "turn.end",
            reason: "error",
            error: "503 Service Unavailable, retry in 1s",
          };
        },
      })),
    );
    const svc = new SessionService(kernel, "runtime-mock");
    const retryStarts: SessionRuntimeEventPayload[] = [];
    kernel.events.on(SESSION_EVENT_TOPIC, (e) => {
      const ev = e as SessionRuntimeEventPayload;
      if (ev.event.type === "retry.start") retryStarts.push(ev);
    });

    const s = await svc.createSession({
      cwd: "/tmp",
      model: { provider: "magpie", id: "group/team-reviewer-claude" },
    });
    await svc.beginPrompt(s.id, { text: "review task" });
    await new Promise((r) => setTimeout(r, 2_800));

    expect(retryStarts).toHaveLength(GROUP_TRANSIENT_RETRY_MAX_ATTEMPTS);
    expect(retryStarts[0]?.event.type === "retry.start" && retryStarts[0].event.maxAttempts).toBe(
      GROUP_TRANSIENT_RETRY_MAX_ATTEMPTS,
    );
    expect(calls).toBe(1 + GROUP_TRANSIENT_RETRY_MAX_ATTEMPTS);
    expect(svc.getSession(s.id)?.status).toBe("error");
  }, 15_000);
});
