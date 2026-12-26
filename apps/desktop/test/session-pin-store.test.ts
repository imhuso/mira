import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { sortProjectSessions } from "../src/lib/session-drag.ts";
import {
  getCoreClient,
  resetSessionStore,
  type SessionSummary,
  useSessionStore,
} from "../src/store/session-store.ts";

interface PendingCall {
  readonly name: string;
  readonly payload: unknown;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

let calls: PendingCall[] = [];

function session(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return { id, runtimeId: "pi", cwd: "/w/a", status: "idle", createdAt: 100, title: id, ...overrides };
}

function pinnedOrder(): string[] {
  return sortProjectSessions(useSessionStore.getState().sessions, new Set())
    .filter((s) => s.pinned)
    .map((s) => s.id);
}

function get(id: string): SessionSummary {
  return useSessionStore.getState().sessions.find((s) => s.id === id)!;
}

function emit(summary: SessionSummary): void {
  useSessionStore.getState().handleUiEvent({ topic: "session.updated", timestamp: 1, payload: summary });
}

const reorder = (sessionIds: string[], movedSessionId: string, pinned: boolean) =>
  useSessionStore.getState().reorderSessions({ sessionIds, movedSessionId, pinned });

beforeEach(() => {
  resetSessionStore();
  calls = [];
  vi.spyOn(getCoreClient(), "dispatch").mockImplementation(
    (cmd) =>
      new Promise((resolve, reject) => {
        calls.push({ name: cmd.name, payload: cmd.payload, resolve: resolve as never, reject });
      }) as never,
  );
  useSessionStore.setState({
    connectionState: "connected",
    sessions: [
      session("a", { pinned: true, sortOrder: 0 }),
      session("b", { pinned: true, sortOrder: 1 }),
      session("c", { pinned: true, sortOrder: 2 }),
      session("u"),
    ],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSessionStore();
});

describe("pinned order optimistic updates", () => {
  it("restores only pin fields when a reorder fails", async () => {
    const op = reorder(["u", "a", "b", "c"], "u", true);
    expect(pinnedOrder()).toEqual(["u", "a", "b", "c"]);
    // Status arrives mid-flight, still carrying the server's old pin state.
    emit(session("a", { pinned: true, sortOrder: 0, status: "running", title: "renamed" }));
    expect(pinnedOrder()).toEqual(["u", "a", "b", "c"]);
    calls[0]!.reject(new Error("offline"));
    await op;
    expect(pinnedOrder()).toEqual(["a", "b", "c"]);
    expect(get("u")).toEqual(session("u"));
    expect(get("a").status).toBe("running");
    expect(get("a").title).toBe("renamed");
    expect(useSessionStore.getState().lastActionError).toBeTruthy();
  });

  it("lets a newer reorder win over the older request failing", async () => {
    const op1 = reorder(["b", "a", "c"], "b", true);
    const op2 = reorder(["c", "b", "a"], "c", true);
    calls[0]!.reject(new Error("late failure"));
    await op1;
    expect(pinnedOrder()).toEqual(["c", "b", "a"]);
    calls[1]!.resolve([]);
    await op2;
    expect(pinnedOrder()).toEqual(["c", "b", "a"]);
  });

  it("ignores an older response or event that arrives after a newer result", async () => {
    const op1 = reorder(["b", "a", "c"], "b", true);
    const op2 = reorder(["c", "b", "a"], "c", true);
    emit(session("b", { pinned: true, sortOrder: 0 }));
    emit(session("a", { pinned: true, sortOrder: 1 }));
    expect(pinnedOrder()).toEqual(["c", "b", "a"]);
    calls[1]!.resolve([
      session("c", { pinned: true, sortOrder: 0 }),
      session("b", { pinned: true, sortOrder: 1 }),
      session("a", { pinned: true, sortOrder: 2 }),
    ]);
    await op2;
    calls[0]!.resolve([
      session("b", { pinned: true, sortOrder: 0 }),
      session("a", { pinned: true, sortOrder: 1 }),
      session("c", { pinned: true, sortOrder: 2 }),
    ]);
    await op1;
    expect(pinnedOrder()).toEqual(["c", "b", "a"]);
  });

  it("falls back to the still pending older change when only the newer one fails", async () => {
    const op1 = reorder(["b", "a", "c"], "b", true);
    const op2 = reorder(["c", "b", "a"], "c", true);
    calls[1]!.reject(new Error("nope"));
    await op2;
    expect(pinnedOrder()).toEqual(["b", "a", "c"]);
    calls[0]!.reject(new Error("nope"));
    await op1;
    expect(pinnedOrder()).toEqual(["a", "b", "c"]);
  });

  it("does not let a reorder response overwrite newer status fields", async () => {
    const op = reorder(["b", "a", "c"], "b", true);
    emit(session("b", { pinned: true, sortOrder: 0, status: "running" }));
    calls[0]!.resolve([session("b", { pinned: true, sortOrder: 0, status: "idle" })]);
    await op;
    expect(get("b").status).toBe("running");
  });

  it("puts a newly pinned thread first and undoes it on failure", async () => {
    const pin = useSessionStore.getState().togglePinSession("u");
    expect(calls[0]).toMatchObject({ name: "session.update", payload: { sessionId: "u", pinned: true } });
    expect(pinnedOrder()).toEqual(["u", "a", "b", "c"]);
    calls[0]!.reject(new Error("nope"));
    await pin;
    expect(pinnedOrder()).toEqual(["a", "b", "c"]);

    const unpin = useSessionStore.getState().togglePinSession("b");
    expect(pinnedOrder()).toEqual(["a", "c"]);
    calls[1]!.resolve(session("b"));
    await unpin;
    expect(pinnedOrder()).toEqual(["a", "c"]);
    expect(get("b").sortOrder).toBeUndefined();
  });

  it("pins first even when old pinned threads have no order yet", async () => {
    useSessionStore.setState({
      sessions: [
        session("old1", { pinned: true, createdAt: 900 }),
        session("old2", { pinned: true, createdAt: 800 }),
        session("u", { createdAt: 1 }),
      ],
    });
    const pin = useSessionStore.getState().togglePinSession("u");
    expect(pinnedOrder()).toEqual(["u", "old1", "old2"]);
    calls[0]!.resolve(session("u", { createdAt: 1, pinned: true, sortOrder: -1 }));
    await pin;
    expect(pinnedOrder()).toEqual(["u", "old1", "old2"]);
  });
});
