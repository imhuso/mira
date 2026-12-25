import type { SessionDeliveryStatus } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { sessionStatusBadge } from "../src/lib/session-status.ts";

const delivery = (
  patch: Partial<SessionDeliveryStatus>,
): SessionDeliveryStatus => ({
  sessionId: "s",
  target: "worktree",
  state: "none",
  archivable: true,
  shared: false,
  checkedAt: 0,
  ...patch,
});

const outcome = (state: "done" | "needs_user") => ({
  state,
  summary: "x",
  source: "reported" as const,
  updatedAt: 0,
});

describe("sessionStatusBadge", () => {
  it("stays running while subagents work, even if the earlier work was delivered", () => {
    const b = sessionStatusBadge({
      status: "idle",
      activity: { state: "waiting_agents" },
      outcome: outcome("done"),
      delivery: delivery({ state: "delivered" }),
    });
    expect(b).toMatchObject({ kind: "running", tone: "running" });
  });

  it("pure conversation shows the outcome even when the checkout has foreign changes", () => {
    const b = sessionStatusBadge({
      status: "idle",
      outcome: outcome("needs_user"),
      delivery: delivery({ foreignChanges: { count: 3, files: ["a", "b", "c"] } }),
    });
    expect(b).toMatchObject({
      kind: "outcome",
      tone: "waiting",
      labelKey: "outcome.state.needs_user",
      needsWrapUp: false,
    });
  });

  it("a session that wrote files shows its delivery step and offers wrap-up", () => {
    const b = sessionStatusBadge({
      status: "idle",
      outcome: outcome("done"),
      delivery: delivery({
        state: "uncommitted",
        archivable: false,
        uncommittedFiles: ["src/a.ts"],
      }),
    });
    expect(b).toMatchObject({
      kind: "delivery",
      labelKey: "delivery.state.uncommitted",
      needsWrapUp: true,
    });
  });

  it("running wins, and nothing to say means no capsule", () => {
    expect(sessionStatusBadge({ status: "running" })?.kind).toBe("running");
    expect(sessionStatusBadge({ status: "idle" })).toBeNull();
  });

  it("done with non-empty userTodo uses waiting tone and done_with_todo label", () => {
    const withTodo = sessionStatusBadge({
      status: "idle",
      outcome: {
        ...outcome("done"),
        userTodo: ["选定方案 A 或 B"],
      },
      delivery: delivery({ state: "none", archivable: true }),
    });
    expect(withTodo).toMatchObject({
      kind: "outcome",
      tone: "waiting",
      labelKey: "outcome.state.done_with_todo",
      needsWrapUp: false,
    });

    const plainDone = sessionStatusBadge({
      status: "idle",
      outcome: outcome("done"),
      delivery: delivery({ state: "none", archivable: true }),
    });
    expect(plainDone).toMatchObject({
      kind: "outcome",
      tone: "done",
      labelKey: "outcome.state.done",
      needsWrapUp: false,
    });
  });
});
