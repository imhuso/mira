import type { FlowOccurrence } from "@mira/flow-api";
import { describe, expect, it } from "vitest";
import {
  createSessionFinishedTrigger,
  type SessionSummaryLike,
} from "../src/contrib/session.ts";

function makeApp(initialSessions: SessionSummaryLike[] = []) {
  const sessions = new Map<string, SessionSummaryLike>(
    initialSessions.map((s) => [s.id, s]),
  );
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  return {
    sessions,
    app: {
      sessions: {
        list: () => [...sessions.values()],
        get: (id: string) => sessions.get(id),
      },
      events: {
        on<T = unknown>(topic: string, handler: (payload: T) => void) {
          let set = listeners.get(topic);
          if (!set) {
            set = new Set();
            listeners.set(topic, set);
          }
          const wrapped = handler as (p: unknown) => void;
          set.add(wrapped);
          return () => set!.delete(wrapped);
        },
      },
    },
    emit(topic: string, payload: unknown) {
      for (const fn of listeners.get(topic) ?? []) fn(payload);
    },
  };
}

describe("session.finished trigger", () => {
  it("emits only for genuine done/can_close finishes and ignores waiting states and restored announcements", () => {
    const mock = makeApp([
      { id: "s1", cwd: "/repo/a", title: "Task A" },
      { id: "s2", cwd: "/repo/b", title: "Task B" },
    ]);
    const trigger = createSessionFinishedTrigger(mock.app);
    const seen: FlowOccurrence[] = [];

    const unsub = trigger.subscribe!({
      scope: { cwd: "/repo/a" },
      params: {},
      emit: (occ) => seen.push(occ),
    });

    // Ignored states & restored
    mock.emit("session.outcome.changed", {
      sessionId: "s1",
      outcome: { state: "needs_user", summary: "wait", updatedAt: 100 },
    });
    mock.emit("session.outcome.changed", {
      sessionId: "s1",
      outcome: { state: "blocked", summary: "blocked", updatedAt: 101 },
    });
    mock.emit("session.outcome.changed", {
      sessionId: "s1",
      outcome: { state: "background", summary: "bg", updatedAt: 102 },
    });
    mock.emit("session.outcome.changed", {
      sessionId: "s1",
      outcome: { state: "done", summary: "restored", updatedAt: 103 },
      restored: true,
    });
    // Wrong cwd
    mock.emit("session.outcome.changed", {
      sessionId: "s2",
      outcome: { state: "done", summary: "other repo", updatedAt: 104 },
    });
    // Cleared outcome
    mock.emit("session.outcome.changed", {
      sessionId: "s1",
      outcome: null,
    });
    expect(seen).toHaveLength(0);

    // Genuine finishes
    mock.emit("session.outcome.changed", {
      sessionId: "s1",
      outcome: { state: "done", summary: "all green", updatedAt: 200 },
    });
    mock.emit("session.outcome.changed", {
      sessionId: "s1",
      outcome: { state: "can_close", summary: "ready", updatedAt: 300 },
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]!.key).toBe("session.finished:s1:200");
    expect(seen[0]!.refs).toEqual(["s1"]);
    expect(seen[1]!.key).toBe("session.finished:s1:300");

    unsub();
  });

  it("scans missed finishes matching live occurrence keys and respecting params/since", async () => {
    const mock = makeApp([
      {
        id: "s1",
        cwd: "/repo/a",
        outcome: { state: "done", summary: "finished", updatedAt: 500 },
      },
      {
        id: "s2",
        cwd: "/repo/a",
        outcome: { state: "needs_user", summary: "waiting", updatedAt: 600 },
      },
      {
        id: "s3",
        cwd: "/repo/a",
        outcome: { state: "done", summary: "too old", updatedAt: 100 },
      },
    ]);
    const trigger = createSessionFinishedTrigger(mock.app);
    const controller = new AbortController();

    const found = await trigger.scan!({
      scope: { cwd: "/repo/a" },
      params: { session: "s1" },
      since: 200,
      signal: controller.signal,
    });
    expect(found).toHaveLength(1);
    expect(found[0]!.key).toBe("session.finished:s1:500");
    expect(found[0]!.data.sessionId).toBe("s1");
  });

  it("matches projectCwd for worktree sessions and ignores child sessions unless explicitly named", async () => {
    const mock = makeApp([
      {
        id: "wt-1",
        cwd: "/worktrees/feat-x",
        projectCwd: "/repo/a",
        outcome: { state: "done", summary: "wt done", updatedAt: 700 },
      },
      {
        id: "child-1",
        cwd: "/repo/a",
        parentSessionId: "wt-1",
        outcome: { state: "done", summary: "child done", updatedAt: 710 },
      },
    ]);
    const trigger = createSessionFinishedTrigger(mock.app);
    const seen: FlowOccurrence[] = [];

    const unsub = trigger.subscribe!({
      scope: { cwd: "/repo/a" },
      params: {},
      emit: (occ) => seen.push(occ),
    });

    mock.emit("session.outcome.changed", {
      sessionId: "wt-1",
      outcome: { state: "done", summary: "wt done", updatedAt: 700 },
    });
    mock.emit("session.outcome.changed", {
      sessionId: "child-1",
      outcome: { state: "done", summary: "child done", updatedAt: 710 },
    });
    expect(seen.map((o) => o.data.sessionId)).toEqual(["wt-1"]);
    unsub();

    // Scan also matches projectCwd and excludes child sessions by default.
    const scannedDefault = await trigger.scan!({
      scope: { cwd: "/repo/a" },
      params: {},
      since: 0,
      signal: new AbortController().signal,
    });
    expect(scannedDefault.map((o) => o.data.sessionId)).toEqual(["wt-1"]);

    // Explicitly naming the child session includes it.
    const scannedNamed = await trigger.scan!({
      scope: { cwd: "/repo/a" },
      params: { session: "child-1" },
      since: 0,
      signal: new AbortController().signal,
    });
    expect(scannedNamed.map((o) => o.data.sessionId)).toEqual(["child-1"]);
  });
});
