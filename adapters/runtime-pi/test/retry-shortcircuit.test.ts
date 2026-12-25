import { describe, expect, it } from "vitest";
import {
  isNonRetryableQuotaOrAuthError,
  PiRuntime,
  shouldShortCircuitPiAutoRetry,
  type PiSessionLike,
} from "../src/pi-runtime.ts";

describe("short-circuit PI internal auto-retry on hard quota/auth errors", () => {
  it("short-circuits hard quota exhaustion, long reset waits (>5m), and auth/region blocks", () => {
    expect(
      isNonRetryableQuotaOrAuthError(
        "429 RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. Quota will reset in 4h 30m.",
      ),
    ).toBe(true);
    expect(
      isNonRetryableQuotaOrAuthError(
        "429 You've reached your monthly Google AI Ultra allowance in third-party apps.",
      ),
    ).toBe(true);
    expect(
      isNonRetryableQuotaOrAuthError("429 Too Many Requests, resets in 2h"),
    ).toBe(true);
    expect(
      isNonRetryableQuotaOrAuthError("403 User location is not supported"),
    ).toBe(true);
    expect(isNonRetryableQuotaOrAuthError("401 invalid_api_key")).toBe(true);
  });

  it("short-circuits long-modifier monthly allowance exhaustion and OAuth/relogin failures", () => {
    expect(
      isNonRetryableQuotaOrAuthError(
        "You have reached your monthly Google AI Ultra plan third-party app allowance.",
      ),
    ).toBe(true);
    expect(
      isNonRetryableQuotaOrAuthError(
        "Your allowance in third-party apps has been used up for this billing cycle.",
      ),
    ).toBe(true);
    expect(isNonRetryableQuotaOrAuthError("当前账号月度免费额度已用尽，请切换模型。")).toBe(true);
    expect(
      isNonRetryableQuotaOrAuthError(
        "OAuth refresh failed for google-ai-ultra: Cannot find module './google-ai-ultra.js' imported from '$bunfs/root/mira'",
      ),
    ).toBe(true);
    expect(
      isNonRetryableQuotaOrAuthError(
        "Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.",
      ),
    ).toBe(true);
    expect(isNonRetryableQuotaOrAuthError("Google token refresh failed: invalid_grant")).toBe(true);
    expect(isNonRetryableQuotaOrAuthError("Credential store read failed for google-ai-ultra")).toBe(
      true,
    );
    expect(isNonRetryableQuotaOrAuthError("OAuth token expired; please re-authenticate.")).toBe(
      true,
    );
  });

  it("keeps PI internal retry for short transient 429/503/network errors", () => {
    expect(isNonRetryableQuotaOrAuthError("429 Too Many Requests")).toBe(false);
    expect(
      isNonRetryableQuotaOrAuthError(
        "Quota exceeded for quota metric 'requests per minute'. Please retry in 15s.",
      ),
    ).toBe(false);
    expect(
      isNonRetryableQuotaOrAuthError("503 Service Unavailable, try again in 30s"),
    ).toBe(false);
    expect(isNonRetryableQuotaOrAuthError("ECONNRESET")).toBe(false);
  });

  it("short-circuits gateway account pool exhaustion and insufficient balance immediately", () => {
    expect(
      isNonRetryableQuotaOrAuthError(
        "503 Sub2API: No available accounts: no available accounts",
      ),
    ).toBe(true);
    expect(
      isNonRetryableQuotaOrAuthError(
        "Open Design: [code=insufficient_balance] Wallet balance is insufficient.",
      ),
    ).toBe(true);
    expect(
      isNonRetryableQuotaOrAuthError("All accounts are exhausted for this pool."),
    ).toBe(true);
    expect(
      shouldShortCircuitPiAutoRetry(
        "503 Sub2API: No available accounts: no available accounts",
        { attempt: 1, modelId: "group/team-reviewer-claude" },
      ),
    ).toBe(true);
  });

  it("caps PI internal retries for group/* routing groups to attempt 1 only", () => {
    expect(
      shouldShortCircuitPiAutoRetry("502 Bad Gateway", {
        attempt: 1,
        modelId: "group/team-coder",
      }),
    ).toBe(false);
    expect(
      shouldShortCircuitPiAutoRetry("502 Bad Gateway", {
        attempt: 2,
        modelId: "group/team-coder",
      }),
    ).toBe(true);
    expect(
      shouldShortCircuitPiAutoRetry("503 Service Unavailable", {
        attempt: 3,
        modelId: "group/team-qa",
      }),
    ).toBe(true);
    // Direct non-group models keep PI's multi-attempt transient retry behavior
    expect(
      shouldShortCircuitPiAutoRetry("502 Bad Gateway", {
        attempt: 2,
        modelId: "claude-opus-5-5",
      }),
    ).toBe(false);
  });

  it("aborts group/* attempt 2 in PiRuntimeSession and emits paired retry.end + turn.end error", async () => {
    let abortRetryCalls = 0;
    let listener: ((ev: unknown) => void) | undefined;
    const mockSession: PiSessionLike = {
      sessionId: "s-group-retry-864",
      model: { id: "group/team-coder" },
      subscribe(cb) {
        listener = cb as (ev: unknown) => void;
        return () => {
          listener = undefined;
        };
      },
      async prompt() {
        listener?.({
          type: "auto_retry_start",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2_000,
          errorMessage: "502 Bad Gateway",
        });
        listener?.({
          type: "auto_retry_start",
          attempt: 2,
          maxAttempts: 3,
          delayMs: 4_000,
          errorMessage: "502 Bad Gateway",
        });
        listener?.({
          type: "auto_retry_end",
          attempt: 2,
          success: false,
          finalError: "502 Bad Gateway",
        });
      },
      async abort() {},
      abortRetry() {
        abortRetryCalls += 1;
      },
      async setModel() {},
      dispose() {},
    };

    const runtime = new PiRuntime({
      sessionFactory: async () => ({ session: mockSession }),
    });
    const session = await runtime.createSession({
      cwd: "/tmp",
      model: { provider: "magpie", id: "group/team-coder" },
    });

    const events = [];
    for await (const ev of session.prompt({ text: "hello" })) {
      events.push(ev);
    }

    expect(abortRetryCalls).toBeGreaterThanOrEqual(1);
    expect(events.some((e) => e.type === "retry.start" && e.attempt === 1)).toBe(true);
    expect(
      events.some((e) => e.type === "retry.end" && e.attempt === 1 && e.succeeded === false),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === "turn.end" && e.reason === "error" && e.error === "502 Bad Gateway",
      ),
    ).toBe(true);
  });
});
