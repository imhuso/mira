import { createKernel } from "@mira/kernel";
import { describe, expect, it, vi } from "vitest";
import {
  SESSION_EVENT_TOPIC,
  StatusService,
  TeamWatchService,
  type SessionRuntimeEventPayload,
} from "../src/index.ts";

describe("non-cumulative contextTokens in TeamWatchService and StatusService", () => {
  it("TeamWatchService uses tokens.contextTokens instead of cumulative inputTokens+cacheReadTokens for handoffNoticeAt", async () => {
    const kernel = createKernel();
    const enqueueSystemPostTurnPrompt = vi.fn();

    const childSessionId = "child-agy-1";
    const parentSessionId = "parent-agy-1";

    kernel.services.register("sessions", {
      getSession: (id: string) =>
        id === parentSessionId
          ? { id: parentSessionId, cwd: "/tmp/proj", model: { id: "gemini-4-neon", provider: "antigravity" } }
          : id === childSessionId
            ? { id: childSessionId, cwd: "/tmp/proj", model: { id: "gemini-4-neon", provider: "antigravity" } }
            : undefined,
      enqueuePrompt: vi.fn(),
    });

    kernel.services.register("agents", {
      getByChildSessionId: (id: string) =>
        id === childSessionId
          ? {
              id: "agent_reviewer_1",
              name: "reviewer-1",
              role: "reviewer",
              status: "running",
              parentSessionId,
              childSessionId,
            }
          : undefined,
      enqueueSystemPostTurnPrompt,
      list: () => [],
    });

    kernel.services.register("config.layered", {
      getSnapshot: () => ({
        config: {
          team: {
            watch: {
              enabled: true,
              handoffNoticeAt: 95_000,
            },
          },
        },
      }),
    });

    const watch = new TeamWatchService(kernel, {
      sweepIntervalMs: 0,
    });

    // Cumulative turn tokens total 708,870 (88,596 + 620,274), but actual latest
    // request context occupancy is 68,500 (< 95,000) -> MUST NOT trigger handoff.
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: childSessionId,
      event: {
        type: "usage",
        tokens: {
          inputTokens: 88_596,
          outputTokens: 9_490,
          cacheReadTokens: 620_274,
          cacheWriteTokens: 0,
          contextTokens: 68_500,
        },
      },
    } satisfies SessionRuntimeEventPayload);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(enqueueSystemPostTurnPrompt).not.toHaveBeenCalled();

    // Once latest request context occupancy reaches 96,000 (>= 95,000), handoff fires.
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: childSessionId,
      event: {
        type: "usage",
        tokens: {
          inputTokens: 20_000,
          outputTokens: 1_500,
          cacheReadTokens: 200_000,
          cacheWriteTokens: 0,
          contextTokens: 96_000,
        },
      },
    } satisfies SessionRuntimeEventPayload);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(enqueueSystemPostTurnPrompt).toHaveBeenCalledTimes(1);
    expect(enqueueSystemPostTurnPrompt.mock.calls[0]?.[1]).toContain("96000 tokens");

    watch.dispose();
  });

  it("StatusService tracks latest contextTokens separately from cumulative total tokens", () => {
    const kernel = createKernel();
    const sessionId = "sess-agy-status-1";
    const sessionSummary = {
      id: sessionId,
      runtimeId: "agy",
      cwd: "/tmp/proj",
      status: "running" as const,
      model: { id: "gemini-4-neon", provider: "antigravity" },
      createdAt: Date.now(),
    };
    const sessionsStub = {
      getSession: (id: string) => (id === sessionId ? sessionSummary : undefined),
      listSessions: () => [sessionSummary],
      getSessionVisibilityFast: () => "active",
    };
    const modelsStub = {
      listModels: () => [],
      invalidateUsageCache: vi.fn(),
    };
    const runtimesStub = {
      get: () => undefined,
    };

    const status = new StatusService(kernel, {
      sessions: sessionsStub as never,
      models: modelsStub as never,
      runtimes: runtimesStub as never,
      git: {} as never,
      memory: {} as never,
    });

    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId,
      event: {
        type: "usage",
        tokens: {
          inputTokens: 88_596,
          outputTokens: 9_490,
          cacheReadTokens: 620_274,
          cacheWriteTokens: 0,
          contextTokens: 68_500,
        },
      },
    } satisfies SessionRuntimeEventPayload);

    const tracker = (
      status as unknown as {
        usageBySession: Map<
          string,
          {
            contextTokens: number;
            totalInputTokens: number;
            totalCacheReadTokens: number;
          }
        >;
      }
    ).usageBySession.get(sessionId);

    expect(tracker?.contextTokens).toBe(68_500);
    expect(tracker?.totalInputTokens).toBe(88_596);
    expect(tracker?.totalCacheReadTokens).toBe(620_274);

    status.dispose();
  });
});
