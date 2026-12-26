// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { Sidebar } from "../src/components/Sidebar.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { onComposerSessionReferenceRequest } from "../src/lib/session-drag.ts";
import { requestRevealSessionInSidebar } from "../src/lib/sidebar-reveal.ts";
import { useAttentionStore } from "../src/store/attention-store.ts";
import { type Project, useProjectsStore } from "../src/store/projects-store.ts";
import {
  getCoreClient,
  resetSessionStore,
  type SessionSummary,
  useSessionStore,
} from "../src/store/session-store.ts";

const NAV = { left: 0, right: 260, top: 100, height: 300 };
const ROW_HEIGHT = 32;
const LEAF_SELECTOR =
  "[data-sidebar-pinned-header], section[data-project-state] > div:first-of-type, [data-sidebar-session-id]";

let scrollTop = 0;
let frames = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;
let clock = 0;

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function nav(): HTMLElement {
  return document.querySelector<HTMLElement>("aside nav")!;
}

/** Fake vertical layout: every visible row / header is one 32px line inside the scrolling list. */
function fakeRect(el: Element): DOMRect {
  if (!nav()) return rect(0, 0, 0, 0);
  if (el === nav()) return rect(NAV.left, NAV.top, NAV.right, NAV.height);
  if (el.matches("[data-composer-dropzone]")) return rect(400, 600, 400, 80);
  if (el.matches("[data-sidebar-pin-dropzone]")) return rect(12, NAV.top, 236, 34);
  const leaves = [...nav().querySelectorAll(LEAF_SELECTOR)];
  const indexes = leaves.flatMap((leaf, i) => (el === leaf || el.contains(leaf) ? [i] : []));
  if (indexes.length === 0) return rect(0, -9999, 0, 0);
  const first = indexes[0]!;
  const last = indexes[indexes.length - 1]!;
  return rect(
    12,
    NAV.top - scrollTop + first * ROW_HEIGHT,
    236,
    (last - first + 1) * ROW_HEIGHT,
  );
}

function runFrame(): void {
  const pending = [...frames.values()];
  frames = new Map();
  clock += 16;
  act(() => {
    for (const cb of pending) cb(clock);
  });
}

function session(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    runtimeId: "pi",
    cwd: "/w/alpha",
    status: "idle",
    createdAt: 100,
    title: `Title ${id}`,
    ...overrides,
  };
}

function project(id: string, path: string, overrides: Partial<Project> = {}): Project {
  return { id, path, name: id, collapsed: false, addedAt: 1, openedAt: 1, ...overrides };
}

const reorderCalls: unknown[] = [];

function setup(sessions: SessionSummary[], projects?: Project[]) {
  useProjectsStore.setState({
    projects: projects ?? [project("alpha", "/w/alpha"), project("beta", "/w/beta")],
    activeProjectId: "alpha",
    sortOrder: "manual",
  });
  useSessionStore.setState({ connectionState: "connected", runtimeId: "pi", runtimes: [], sessions });
  return render(
    <TooltipProvider>
      <Sidebar width={260} />
      <div data-composer-dropzone="true" />
    </TooltipProvider>,
  );
}

function row(id: string): HTMLElement {
  return document.querySelector<HTMLElement>(`[data-sidebar-session-id="${id}"]`)!;
}

function pinnedIds(): string[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      "[data-sidebar-pinned-section] [data-sidebar-session-id]",
    ),
  ].map((el) => el.dataset.sidebarSessionId!);
}

function centerOf(el: Element): { x: number; y: number } {
  const r = fakeRect(el);
  return { x: r.left + 40, y: r.top + r.height / 2 };
}

function pointer(type: string, x: number, y: number, extra: PointerEventInit = {}): void {
  act(() => {
    window.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        pointerId: 1,
        buttons: type === "pointerup" ? 0 : 1,
        ...extra,
      }),
    );
  });
}

function press(id: string, extra: PointerEventInit = {}): void {
  const at = centerOf(row(id));
  fireEvent.pointerDown(row(id), {
    button: 0,
    buttons: 1,
    pointerId: 1,
    pointerType: "mouse",
    clientX: at.x,
    clientY: at.y,
    ...extra,
  });
}

function moveTo(x: number, y: number): void {
  pointer("pointermove", x, y);
  runFrame();
  // The empty dropzone mounts on the first preview; the next frame sees it.
  runFrame();
}

function dragTo(id: string, x: number, y: number): void {
  press(id);
  moveTo(x, y);
}

function dropLines(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-session-drop-line]")].map(
    (el) => el.dataset.sessionDropLine!,
  );
}

function dragHint(): string | null {
  return document.querySelector<HTMLElement>("[data-session-drag-hint]")?.dataset.sessionDragHint ?? null;
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.clear();
  resetSessionStore();
  reorderCalls.length = 0;
  scrollTop = 0;
  frames = new Map();
  clock = 0;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return fakeRect(this);
  });
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => scrollTop);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation((next: number) => {
    const content = nav().querySelectorAll(LEAF_SELECTOR).length * ROW_HEIGHT;
    scrollTop = Math.max(0, Math.min(Math.max(0, content - NAV.height), next));
  });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
  const client = getCoreClient();
  vi.spyOn(client, "query").mockResolvedValue({ events: [] } as never);
  vi.spyOn(client, "dispatch").mockImplementation(async (cmd) => {
    if (cmd.name === "session.reorder") {
      reorderCalls.push(cmd.payload);
      return [] as never;
    }
    return { ok: true } as never;
  });
});

afterEach(() => {
  // Ends the short click guard a finished drag leaves behind.
  window.dispatchEvent(new Event("pointerdown"));
  useAttentionStore.setState({ items: [] });
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useProjectsStore.setState({ projects: [], activeProjectId: null });
  resetSessionStore();
});

describe("sidebar pinned section", () => {
  it("gathers pinned threads of every project once, names their project, and keeps project counts", () => {
    setup(
      [
        session("a1", { pinned: true, sortOrder: 1, status: "running" }),
        session("b1", { pinned: true, sortOrder: 0, cwd: "/w/beta" }),
        session("a2"),
      ],
      [project("alpha", "/w/alpha"), project("beta", "/w/beta")],
    );
    expect(pinnedIds()).toEqual(["b1", "a1"]);
    expect(document.querySelectorAll('[data-sidebar-session-id="a1"]')).toHaveLength(1);
    expect(row("a1").querySelector("[data-session-project-label]")?.textContent).toBe("alpha");
    expect(row("b1").querySelector("[data-session-project-label]")?.textContent).toBe("beta");
    // The running pinned thread still counts for its project.
    expect(document.querySelector('section[data-project-state="running"]')?.textContent).toContain("alpha");
    // beta only has a pinned thread: never claim it is empty.
    expect(document.body.textContent).not.toContain(i18n.t("sidebar.projectEmpty"));
  });

  it("renders no section without pinned threads and leaves archived or child threads out", () => {
    setup([
      session("a1", { pinned: true, archived: true }),
      session("a2"),
      session("child", { pinned: true, parentSessionId: "a2" }),
    ]);
    expect(document.querySelector("[data-sidebar-pinned-section]")).toBeNull();
  });

  it("keeps the pinned order while statuses and activity change", () => {
    setup([
      session("a1", { pinned: true, createdAt: 1 }),
      session("a2", { pinned: true, createdAt: 2 }),
      session("a3", { pinned: true, sortOrder: 4, createdAt: 3 }),
    ]);
    expect(pinnedIds()).toEqual(["a2", "a1", "a3"]);
    act(() => {
      useSessionStore.setState((s) => ({
        sessions: s.sessions.map((x) =>
          x.id === "a3"
            ? { ...x, status: "running" as const, lastActiveAt: 9999 }
            : x.id === "a1"
              ? { ...x, status: "error" as const, lastActiveAt: 8888 }
              : x,
        ),
      }));
    });
    expect(pinnedIds()).toEqual(["a2", "a1", "a3"]);
  });

  it("shows attention on the header while collapsed and remembers the collapse locally", () => {
    useAttentionStore.setState({
      items: [
        {
          id: "i1",
          kind: "ask",
          sessionId: "a1",
          title: "?",
          summary: "?",
          createdAt: 1,
          actions: [],
        },
      ],
    });
    const view = setup([
      session("a1", { pinned: true }),
      session("a2", { pinned: true, status: "error" }),
    ]);
    const header = () => document.querySelector<HTMLElement>("[data-sidebar-pinned-header]")!;
    expect(header().querySelector("[data-pinned-problem-count]")).toBeNull();
    fireEvent.click(header().querySelector("button")!);
    expect(header().querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
    expect(header().querySelector("[data-pinned-problem-count]")?.textContent).toContain("1");
    expect(header().querySelector("[data-project-waiting-count]")?.textContent).toContain("1");
    view.unmount();
    setup([session("a1", { pinned: true })]);
    expect(header().querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("expands the pinned section instead of the project when locating a pinned thread", () => {
    localStorage.setItem("mira.sidebar.pinnedCollapsed", "1");
    setup(
      [session("a1", { pinned: true }), session("a2")],
      [project("alpha", "/w/alpha", { collapsed: true })],
    );
    act(() => requestRevealSessionInSidebar("a1"));
    expect(
      document.querySelector("[data-sidebar-pinned-header] button")!.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(useProjectsStore.getState().projects[0]!.collapsed).toBe(true);
    expect(pinnedIds()).toEqual(["a1"]);
  });
});

describe("sidebar session drag", () => {
  const three = () => [
    session("p1", { pinned: true, sortOrder: 0 }),
    session("p2", { pinned: true, sortOrder: 1, cwd: "/w/beta" }),
    session("p3", { pinned: true, sortOrder: 2 }),
    session("a1", { createdAt: 50 }),
    session("a2", { createdAt: 40 }),
    session("b1", { cwd: "/w/beta" }),
  ];

  it("pins the very first thread through a floating drop area that never shifts the list", () => {
    setup([session("a1", { createdAt: 50 }), session("a2", { createdAt: 40 })]);
    const before = centerOf(row("a2")).y;
    dragTo("a1", 60, NAV.top + 10);
    expect(document.querySelector("[data-sidebar-pin-dropzone]")).not.toBeNull();
    expect(nav().contains(document.querySelector("[data-sidebar-pin-dropzone]"))).toBe(false);
    expect(centerOf(row("a2")).y).toBe(before);
    expect(dragHint()).toBe("pin");
    pointer("pointerup", 60, NAV.top + 10);
    expect(reorderCalls).toEqual([{ sessionIds: ["a1"], movedSessionId: "a1", pinned: true }]);
    expect(pinnedIds()).toEqual(["a1"]);
  });

  it("pins into the shown insertion line", () => {
    setup(three());
    const target = fakeRect(row("p2"));
    dragTo("a1", 60, target.top + 4);
    expect(dropLines()).toEqual(["before:p2"]);
    pointer("pointerup", 60, target.top + 4);
    expect(reorderCalls).toEqual([
      { sessionIds: ["p1", "a1", "p2", "p3"], movedSessionId: "a1", pinned: true },
    ]);
    expect(pinnedIds()).toEqual(["p1", "a1", "p2", "p3"]);
  });

  it("reorders pinned threads across projects and ignores in-place drops", () => {
    setup(three());
    const last = fakeRect(row("p3"));
    dragTo("p1", 60, last.bottom - 2);
    expect(dropLines()).toEqual(["after:p3"]);
    expect(dragHint()).toBe("reorder");
    pointer("pointerup", 60, last.bottom - 2);
    expect(pinnedIds()).toEqual(["p2", "p3", "p1"]);
    reorderCalls.length = 0;

    const own = fakeRect(row("p3"));
    dragTo("p3", 60, own.top + 2);
    moveTo(60, own.bottom - 2);
    expect(dropLines()).toEqual([]);
    pointer("pointerup", 60, own.bottom - 2);
    expect(reorderCalls).toEqual([]);
  });

  it("unpins on its own project and returns to the automatic position", () => {
    setup(three());
    const at = centerOf(row("a2"));
    dragTo("p1", at.x, at.y);
    expect(dragHint()).toBe("unpin");
    expect(dropLines()).toEqual([]);
    pointer("pointerup", at.x, at.y);
    expect(reorderCalls).toEqual([{ sessionIds: [], movedSessionId: "p1", pinned: false }]);
    expect(pinnedIds()).toEqual(["p2", "p3"]);
    const p1 = useSessionStore.getState().sessions.find((s) => s.id === "p1")!;
    expect(p1.pinned).toBeUndefined();
    expect(p1.sortOrder).toBeUndefined();
  });

  it("never sorts inside a project, and says other projects are not supported", () => {
    setup(three());
    const own = centerOf(row("a2"));
    dragTo("a1", own.x, own.y + 10);
    expect(dropLines()).toEqual([]);
    expect(dragHint()).toBeNull();
    pointer("pointerup", own.x, own.y + 10);

    const other = centerOf(row("b1"));
    dragTo("a1", other.x, other.y);
    expect(dragHint()).toBe("unsupported-project");
    expect(dropLines()).toEqual([]);
    pointer("pointerup", other.x, other.y);

    const pinnedOther = centerOf(row("b1"));
    dragTo("p1", pinnedOther.x, pinnedOther.y);
    expect(dragHint()).toBe("unsupported-project");
    pointer("pointerup", pinnedOther.x, pinnedOther.y);
    expect(reorderCalls).toEqual([]);
  });

  it("references any thread in the composer", () => {
    setup(three());
    const refs: string[] = [];
    const off = onComposerSessionReferenceRequest((ref) => refs.push(ref.sessionId));
    dragTo("p1", 500, 640);
    expect(dragHint()).toBe("reference");
    pointer("pointerup", 500, 640);
    dragTo("a1", 500, 640);
    pointer("pointerup", 500, 640);
    off();
    expect(refs).toEqual(["p1", "a1"]);
    expect(reorderCalls).toEqual([]);
  });

  it("drops next to the thread the line pointed at even when the list just moved", () => {
    setup(three());
    const target = fakeRect(row("p3"));
    dragTo("a1", 60, target.top + 4);
    expect(dropLines()).toEqual(["before:p3"]);
    // Another window pins b1 to the top: every row shifts one line down under a still pointer.
    act(() => {
      useSessionStore.getState().handleUiEvent({
        topic: "session.updated",
        timestamp: 1,
        payload: session("b1", { cwd: "/w/beta", pinned: true, sortOrder: -1 }),
      });
    });
    expect(dropLines()).toEqual(["before:p3"]);
    pointer("pointerup", 60, target.top + 4);
    expect(pinnedIds()).toEqual(["b1", "p1", "p2", "a1", "p3"]);
  });

  it("cancels safely when the dragged or anchor thread changed underneath", () => {
    setup(three());
    const target = fakeRect(row("p2"));
    dragTo("a1", 60, target.top + 4);
    act(() => {
      useSessionStore.setState((s) => ({
        sessions: s.sessions.map((x) => (x.id === "a1" ? { ...x, archived: true } : x)),
      }));
    });
    pointer("pointerup", 60, target.top + 4);

    dragTo("a2", 60, target.top + 4);
    expect(dropLines()).toEqual(["before:p2"]);
    act(() => {
      useSessionStore.setState((s) => ({ sessions: s.sessions.filter((x) => x.id !== "p2") }));
    });
    pointer("pointerup", 60, target.top + 4);
    expect(reorderCalls).toEqual([]);
  });

  it("keeps threads hidden by the status filter in place", () => {
    setup([
      session("p1", { pinned: true, sortOrder: 0, status: "error" }),
      session("hidden", { pinned: true, sortOrder: 1 }),
      session("p2", { pinned: true, sortOrder: 2, status: "error" }),
      session("p3", { pinned: true, sortOrder: 3, status: "error" }),
    ]);
    fireEvent.click(document.querySelectorAll<HTMLElement>('[role="tab"]')[2]!);
    expect(pinnedIds()).toEqual(["p1", "p2", "p3"]);
    const target = fakeRect(row("p1"));
    dragTo("p3", 60, target.top + 4);
    pointer("pointerup", 60, target.top + 4);
    expect(reorderCalls).toEqual([
      { sessionIds: ["p3", "p1", "hidden", "p2"], movedSessionId: "p3", pinned: true },
    ]);
  });

  it("keeps scrolling while the pointer rests on the edge and updates the target", () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      session(`p${i}`, { pinned: true, sortOrder: i }),
    );
    setup(many);
    press("p0");
    const edgeY = NAV.top + NAV.height - 6;
    pointer("pointermove", 60, edgeY);
    runFrame();
    runFrame();
    const firstLine = dropLines()[0];
    const afterFirst = scrollTop;
    for (let i = 0; i < 20; i++) runFrame();
    expect(scrollTop).toBeGreaterThan(afterFirst + 50);
    expect(dropLines()[0]).not.toBe(firstLine);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    const stopped = scrollTop;
    for (let i = 0; i < 5; i++) runFrame();
    expect(scrollTop).toBe(stopped);
    expect(reorderCalls).toEqual([]);
  });

  it.each(["escape", "blur", "pointercancel", "unmount"] as const)(
    "aborts on %s without changing anything or opening the thread",
    (how) => {
      const globalEscape = vi.fn();
      window.addEventListener("keydown", globalEscape, true);
      const view = setup(three());
      const target = fakeRect(row("p2"));
      dragTo("a1", 60, target.top + 4);
      expect(document.body.style.cursor).toBe("grabbing");
      const activeBefore = useSessionStore.getState().activeSessionId;
      if (how === "escape") {
        act(() => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        });
        expect(globalEscape).not.toHaveBeenCalled();
      } else if (how === "blur") {
        act(() => {
          window.dispatchEvent(new Event("blur"));
        });
      } else if (how === "pointercancel") {
        pointer("pointercancel", 60, target.top + 4);
      } else {
        view.unmount();
      }
      window.removeEventListener("keydown", globalEscape, true);
      expect(document.body.style.cursor).toBe("");
      expect(dropLines()).toEqual([]);
      expect(dragHint()).toBeNull();
      expect(frames.size).toBe(0);
      pointer("pointerup", 60, target.top + 4);
      if (how !== "unmount") {
        fireEvent.click(row("a1").querySelector("button")!);
        expect(useSessionStore.getState().activeSessionId).toBe(activeBefore);
      }
      expect(reorderCalls).toEqual([]);
    },
  );

  it("does not drag by touch and offers move up / down in the pinned menu", () => {
    setup(three());
    const target = fakeRect(row("p2"));
    press("a1", { pointerType: "touch" });
    moveTo(60, target.top + 4);
    expect(dropLines()).toEqual([]);
    pointer("pointerup", 60, target.top + 4);
    expect(reorderCalls).toEqual([]);

    const openMenu = (id: string) => {
      fireEvent.contextMenu(row(id));
      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      return {
        up: items.find((el) => el.textContent === i18n.t("sidebar.movePinnedUp")),
        down: items.find((el) => el.textContent === i18n.t("sidebar.movePinnedDown")),
      };
    };
    const first = openMenu("p1");
    expect(first.up?.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(first.down!);
    expect(reorderCalls).toEqual([
      { sessionIds: ["p2", "p1", "p3"], movedSessionId: "p1", pinned: true },
    ]);
    expect(pinnedIds()).toEqual(["p2", "p1", "p3"]);
  });

  it("offers no move entries on unpinned threads", () => {
    setup(three());
    fireEvent.contextMenu(row("a1"));
    expect(document.body.textContent).not.toContain(i18n.t("sidebar.movePinnedUp"));
  });

  it.each([true, false])("stops everything the same way wherever the thread is listed (pinned: %s)", (pinned) => {
    const aborts: unknown[] = [];
    vi.mocked(getCoreClient().dispatch).mockImplementation(async (cmd) => {
      if (cmd.name === "session.abort") aborts.push(cmd.payload);
      return { ok: true } as never;
    });
    setup([
      session("lead", { ...(pinned ? { pinned: true } : {}), status: "running" }),
      session("child", { parentSessionId: "lead", status: "running" }),
    ]);
    fireEvent.contextMenu(row("lead"));
    const stopAll = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent === i18n.t("sidebar.stopThreadAndAgents"),
    );
    fireEvent.click(stopAll!);
    expect(aborts).toEqual([{ sessionId: "lead", cascade: true, jobs: true }]);
  });
});
