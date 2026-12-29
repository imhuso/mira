// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { PermissionPicker } from "../src/components/PermissionPicker.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { DEFAULT_KEYBINDINGS } from "../src/lib/keybindings.ts";
import { useKeybindingsStore } from "../src/store/keybindings-store.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";
import { useToastStore } from "../src/store/toast-store.ts";

type Mode = "review" | "default" | "auto" | "turbo";
type Call = { name: string; payload: { sessionId: string; mode?: Mode } };

const ALL_MODES: readonly Mode[] = ["review", "default", "auto", "turbo"];

let core: Record<string, Mode>;
let source: Record<string, "settings" | "session">;
let calls: Call[];
/** Runs inside every dispatch; throw or wait here to simulate Core. */
let onDispatch: (call: Call) => Promise<void> | void;
/** Runs after Core announced a change and before it answers the request. */
let onAnnounced: (call: Call) => void;
/** Whether `session.updated` reaches this window. */
let announces: boolean;

const session = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  runtimeId: "pi",
  cwd: "/repo",
  status: "idle",
  createdAt: 1,
  permissionMode: core[id],
  permissionSource: source[id],
  planState: "off",
  ...extra,
});

/** What the store does with `session.updated`. */
function announce(id: string, patch: Record<string, unknown>) {
  act(() =>
    useSessionStore.setState((s) => {
      const next = { ...s.sessionsById[id]!, ...patch };
      return {
        sessions: s.sessions.map((x) => (x.id === id ? next : x)),
        sessionsById: { ...s.sessionsById, [id]: next },
      } as never;
    }),
  );
}

function show(modes: readonly Mode[], ...sessions: ReturnType<typeof session>[]) {
  useSessionStore.setState({
    connectionState: "connected",
    activeSessionId: sessions[0]?.id ?? null,
    sessions,
    sessionsById: Object.fromEntries(sessions.map((s) => [s.id, s])),
    runtimes: [{ id: "pi", capabilities: { permissionModes: modes } }],
    pendingPermissionMode: null,
  } as never);
  render(
    <TooltipProvider>
      <PermissionPicker />
    </TooltipProvider>,
  );
}

const press = (init: Record<string, unknown> = {}, target: Element = document.body) =>
  fireEvent.keyDown(target, { key: "p", code: "KeyP", ctrlKey: true, shiftKey: true, ...init });
const trigger = () => screen.getByRole("button").getAttribute("aria-label");
const shows = (label: string) => waitFor(() => expect(trigger()).toContain(label));
const toasts = () => useToastStore.getState().items.filter((t) => !t.closing);
const undo = () => act(() => toasts().find((t) => t.action)!.action!.onClick());
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const offersUndo = () => toasts().some((t) => t.action);
const failed = () => toasts().some((t) => t.tone === "error");

async function pick(name: RegExp) {
  fireEvent.click(screen.getByRole("button"));
  fireEvent.click(await screen.findByRole("option", { name }));
}

/** Keeps requests for `mode` waiting until the returned function lets them fail. */
function holdMode(mode: Mode) {
  let fail: ((err: Error) => void) | undefined;
  onDispatch = (call) =>
    call.payload.mode === mode
      ? new Promise<void>((_, reject) => {
          fail = reject;
        })
      : undefined;
  return async () => {
    await waitFor(() => expect(fail).toBeTypeOf("function"));
    await act(async () => fail!(new Error("late")));
    await settle();
  };
}

beforeEach(() => {
  vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Windows", language: "en-US" });
  core = { s1: "default", s2: "review" };
  source = { s1: "session", s2: "session" };
  calls = [];
  onDispatch = () => {};
  onAnnounced = () => {};
  announces = true;
  useToastStore.setState({ items: [] });
  useKeybindingsStore.setState({ bindings: { ...DEFAULT_KEYBINDINGS } });
  vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: {
    name: string;
    params: { sessionId: string };
  }) =>
    q.name === "session.get"
      ? {
          permissionMode: core[q.params.sessionId],
          permissionSource: source[q.params.sessionId],
        }
      : { value: "default" }) as never);
  vi.spyOn(getCoreClient(), "dispatch").mockImplementation((async (call: Call) => {
    calls.push(call);
    await onDispatch(call);
    const { sessionId, mode } = call.payload;
    if (mode) {
      core[sessionId] = mode;
      source[sessionId] = "session";
    }
    if (announces) {
      announce(
        sessionId,
        mode
          ? { permissionMode: mode, permissionSource: "session" }
          : { planState: call.name === "session.plan.on" ? "planning" : "off" },
      );
    }
    onAnnounced(call);
    return {};
  }) as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useSessionStore.setState({ activeSessionId: null, sessions: [], sessionsById: {} });
});

describe("permission shortcut", () => {
  it("switches, names the new mode, and undoes it", async () => {
    show(ALL_MODES, session("s1"));
    await shows("Default");
    expect(press()).toBe(false);
    await shows("Auto");
    expect(toasts()[0]?.message).toContain("Auto");
    await settle();
    undo();
    await shows("Default");
    await waitFor(() => expect(core.s1).toBe("default"));
  });

  it("ignores Shift+Tab, handled events and IME input, and follows a custom binding", async () => {
    show(ALL_MODES, session("s1"));
    await shows("Default");
    fireEvent.keyDown(document.body, { key: "Tab", code: "Tab", shiftKey: true });
    press({ isComposing: true });
    const swallow = (e: Event) => e.preventDefault();
    document.body.addEventListener("keydown", swallow);
    press();
    document.body.removeEventListener("keydown", swallow);
    act(() =>
      useKeybindingsStore.setState({
        bindings: { ...DEFAULT_KEYBINDINGS, cyclePermission: "Alt+M" },
      }),
    );
    press();
    await settle();
    expect(calls).toEqual([]);
    fireEvent.keyDown(document.body, { key: "m", code: "KeyM", altKey: true });
    await shows("Auto");
  });

  it("skips unsupported modes, never enters turbo, and leaves turbo for a safe mode", async () => {
    core.s1 = "turbo";
    show(["default", "turbo"], session("s1"));
    await shows("Turbo");
    press();
    await shows("Default");
    await settle();
    press();
    await shows("Plan");
    expect(calls.map((c) => c.payload.mode ?? c.name)).toEqual(["default", "session.plan.on"]);
  });

  it("restores the plan on undo", async () => {
    show(ALL_MODES, session("s1", { planState: "planning" }));
    await shows("Plan");
    press();
    await shows("Request Review");
    await settle();
    act(() => useSessionStore.setState({ sessionsById: { s1: session("s1") } } as never));
    undo();
    await waitFor(() => expect(calls.at(-1)?.payload.mode ?? calls.at(-1)?.name).toBe("default"));
    expect(calls.map((c) => c.name)).toContain("session.plan.on");
  });
});

describe("permission switch failures", () => {
  it("rolls back and shows a readable error instead of the raw one", async () => {
    onDispatch = () => {
      throw new Error("TypeError: boom at x.ts:1:2");
    };
    show(ALL_MODES, session("s1"));
    await shows("Default");
    press();
    await waitFor(() => expect(toasts().some((t) => t.tone === "error")).toBe(true));
    await shows("Default");
    expect(toasts().map((t) => t.message).join()).not.toContain("boom");
    expect(toasts().some((t) => t.action)).toBe(false);
  });

  it("does not let a late failure overwrite a newer choice", async () => {
    let failFirst!: (err: Error) => void;
    onDispatch = (call) =>
      call.payload.mode === "auto"
        ? new Promise<void>((_, reject) => {
            failFirst = reject;
          })
        : undefined;
    show(ALL_MODES, session("s1"));
    await shows("Default");
    press();
    await shows("Auto");
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(await screen.findByRole("option", { name: /Request Review/ }));
    await waitFor(() => expect(failFirst).toBeTypeOf("function"));
    await act(async () => failFirst(new Error("late")));
    await waitFor(() => expect(core.s1).toBe("review"));
    await settle();
    expect(toasts().some((t) => t.tone === "error")).toBe(false);
    expect(
      document.querySelector('button[aria-label*="Request Review"]'),
    ).not.toBeNull();
  });

  it("does not touch another session that was opened meanwhile", async () => {
    let fail!: (err: Error) => void;
    onDispatch = () =>
      new Promise<void>((_, reject) => {
        fail = reject;
      });
    show(ALL_MODES, session("s1"), session("s2"));
    await shows("Default");
    press();
    await waitFor(() => expect(fail).toBeTypeOf("function"));
    act(() => useSessionStore.setState({ activeSessionId: "s2" }));
    await shows("Request Review");
    await act(async () => fail(new Error("late")));
    await settle();
    expect(trigger()).toContain("Request Review");
    expect(toasts().some((t) => t.tone === "error")).toBe(true);
  });

  it("reports a failed mode although a plan was picked after it, and keeps that plan's Undo", async () => {
    const failAuto = holdMode("auto");
    show(ALL_MODES, session("s1"));
    await shows("Default");
    press();
    await shows("Auto");
    await pick(/Plan/);
    await failAuto();
    expect(failed()).toBe(true);
    expect(toasts().filter((t) => t.action).map((t) => t.message).join()).toContain("Plan");
    await shows("Plan");

    undo();
    await shows("Default");
    await settle();
    expect(core.s1).toBe("default");
    expect(calls.at(-1)?.name).toBe("session.plan.off");
  });

  it("undoes to what Core held, not to a mode that never applied", async () => {
    const failAuto = holdMode("auto");
    show(ALL_MODES, session("s1"));
    await shows("Default");
    press();
    await shows("Auto");
    await pick(/Request Review/);
    await failAuto();
    await waitFor(() => expect(core.s1).toBe("review"));
    await settle();
    undo();
    await shows("Default");
    await waitFor(() => expect(core.s1).toBe("default"));
  });

  it("goes back to the default from settings when the choice made before the session fails", async () => {
    source.s1 = "settings";
    onDispatch = () => {
      throw new Error("nope");
    };
    show(ALL_MODES);
    act(() => useSessionStore.setState({ pendingPermissionMode: "auto" }));
    await shows("Auto");
    const created = session("s1");
    act(() =>
      useSessionStore.setState({
        activeSessionId: "s1",
        sessions: [created],
        sessionsById: { s1: created },
        pendingPermissionMode: null,
      } as never),
    );
    await waitFor(() => expect(failed()).toBe(true));
    await shows("Default");
    await settle();
    fireEvent.click(screen.getByRole("button"));
    const option = await screen.findByRole("option", { name: /^Default/ });
    expect(option.textContent).toContain("From settings");
  });
});

describe("permission changes from elsewhere", () => {
  it("ignores an answer that was asked for before a switch settled", async () => {
    announces = false;
    let finish!: () => void;
    onDispatch = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    show(ALL_MODES, session("s1"));
    await shows("Default");
    await settle();
    press();
    await waitFor(() => expect(finish).toBeTypeOf("function"));

    const answers: (() => void)[] = [];
    const query = vi.mocked(getCoreClient().query);
    const answerNow = query.getMockImplementation()!;
    query.mockImplementation(((q: { name: string }) => {
      const answer = answerNow(q as never);
      if (q.name !== "session.get") return answer;
      return new Promise((resolve) => {
        answers.push(() => resolve(answer));
      });
    }) as never);
    act(() => useSessionStore.setState({ connectionState: "disconnected" } as never));
    act(() => useSessionStore.setState({ connectionState: "connected" } as never));
    expect(answers).toHaveLength(1);

    await act(async () => finish());
    await settle();
    await act(async () => answers[0]!());
    await settle();
    expect(trigger()).toContain("Auto");
    expect(core.s1).toBe("auto");
  });

  it("keeps the Undo through its own echo and unrelated updates, and drops it for a newer choice", async () => {
    show(ALL_MODES, session("s1"));
    await shows("Default");
    press();
    await shows("Auto");
    await settle();
    announce("s1", { title: "Renamed" });
    expect(offersUndo()).toBe(true);

    core.s1 = "review";
    announce("s1", { permissionMode: "review" });
    await shows("Request Review");
    expect(offersUndo()).toBe(false);
  });

  it("shows a choice made elsewhere while a switch was still being answered", async () => {
    onAnnounced = () => {
      core.s1 = "review";
      announce("s1", { permissionMode: "review" });
    };
    show(ALL_MODES, session("s1"));
    await shows("Default");
    press();
    await settle();
    await shows("Request Review");
    expect(offersUndo()).toBe(false);
    expect(failed()).toBe(false);
  });
});
