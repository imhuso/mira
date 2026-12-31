// @vitest-environment jsdom
import type { SkinFigure, SkinManifest } from "@mira/ui-api";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerFigure, HomeFigure } from "../src/components/skin/SkinFigure.tsx";
import {
  activityOf,
  dwellDelay,
  DWELL_MS,
  figureAnimation,
  figureState,
} from "../src/lib/skin-figure-state.ts";
import { ROAM_SPEED, roamStep } from "../src/lib/skin-roam.ts";
import type { ChatMessage } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";
import { AWAY_MS } from "../src/store/skin-presence-store.ts";
import { useSkinStore } from "../src/store/skin-store.ts";

const strip = (image: string) => ({ image, frames: 2, fps: 2 });
const figure: SkinFigure = {
  width: 40,
  height: 40,
  states: {
    idle: strip("idle.png"),
    running: strip("running.png"),
    sleeping: strip("sleeping.png"),
    poke: strip("poke.png"),
  },
};
const skin: SkinManifest = {
  schema: 1,
  id: "test.figure",
  name: "Test",
  extends: "graphite",
  slots: { "composer.figure": figure },
};

const reply = (tool?: string): ChatMessage[] =>
  [
    {
      id: "a1",
      role: "assistant",
      status: "streaming",
      text: "",
      thinking: "hm",
      toolCalls: tool ? [{ id: "t", name: tool, input: {}, status: "running" }] : [],
    },
  ] as unknown as ChatMessage[];

describe("figure state", () => {
  it("shows the most important thing going on", () => {
    const all = {
      waiting: true,
      failed: true,
      done: true,
      activity: "editing",
      poked: true,
      greeting: true,
      hovered: true,
      typing: true,
      sleeping: true,
    } as const;
    const order = [
      "waiting",
      "activity",
      "poked",
      "failed",
      "done",
      "greeting",
      "hovered",
      "typing",
      "sleeping",
    ] as const;
    const shown = order.map((_, from) =>
      figureState(Object.fromEntries(order.slice(from).map((key) => [key, all[key]]))),
    );
    expect(shown).toEqual([
      "waiting",
      "editing",
      "poke",
      "error",
      "done",
      "greet",
      "hover",
      "typing",
      "sleeping",
    ]);
    expect(figureState({})).toBe("idle");
  });

  it("falls back to running for work and to idle for everything else", () => {
    const { states } = figure;
    expect(figureAnimation(states, "reading")).toBe(states.running);
    expect(figureAnimation(states, "greet")).toBe(states.idle);
    expect(figureAnimation({ idle: states.idle }, "command")).toBe(states.idle);
  });

  it("tells the work from the running tool", () => {
    expect(activityOf(reply("grep"))).toBe("reading");
    expect(activityOf(reply("apply_patch"))).toBe("editing");
    expect(activityOf(reply("bash"))).toBe("command");
    expect(activityOf(reply("some_new_tool"))).toBe("running");
    expect(activityOf(reply())).toBe("thinking");
    expect(activityOf([])).toBe("running");
  });

  it("holds one kind of work before showing another, but never delays anything else", () => {
    expect(dwellDelay("reading", "editing", 200)).toBe(DWELL_MS - 200);
    expect(dwellDelay("reading", "editing", DWELL_MS)).toBe(0);
    expect(dwellDelay("reading", "waiting", 0)).toBe(0);
  });
});

describe("roaming", () => {
  it("goes left to the end, turns, comes back and turns again", () => {
    const second = ROAM_SPEED;
    let at = roamStep({ x: 0, direction: "left" }, "roam", 1, second * 1.5);
    expect(at).toEqual({ x: second, direction: "left" });
    at = roamStep(at, "roam", 1, second * 1.5);
    expect(at).toEqual({ x: second * 1.5, direction: "right" });
    at = roamStep(at, "roam", 1, second * 1.5);
    expect(at).toEqual({ x: second * 0.5, direction: "right" });
    expect(roamStep(at, "roam", 1, second * 1.5)).toEqual({ x: 0, direction: "left" });
  });

  it("stays inside a row that got narrower, and walks home from wherever it is", () => {
    expect(roamStep({ x: 500, direction: "left" }, "roam", 0, 100).x).toBe(100);
    expect(roamStep({ x: 500, direction: "left" }, "return", 0, -1).x).toBe(0);
    expect(roamStep({ x: 100, direction: "left" }, "return", 1, 400)).toEqual({
      x: 100 - ROAM_SPEED,
      direction: "right",
    });
  });
});

describe("roaming figure", () => {
  const roaming: SkinManifest = {
    ...skin,
    slots: {
      "composer.figure": {
        ...figure,
        states: {
          ...figure.states,
          running: { ...strip("running.png"), roam: true },
          editing: strip("editing.png"),
        },
      },
    },
  };
  let reduce = false;
  beforeEach(() => {
    vi.useFakeTimers();
    reduce = false;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    vi.stubGlobal("matchMedia", () => ({
      matches: reduce,
      addEventListener() {},
      removeEventListener() {},
    }));
    useSkinStore.setState({ skins: [roaming] });
    useSettingsStore.setState({ colorTheme: roaming.id });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const props = {
    home: false,
    waiting: false,
    failed: false,
    answerId: undefined,
    draft: "",
  } as const;
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  const view = (container: HTMLElement) => {
    const node = (selector: string) => container.querySelector<HTMLElement>(selector)!;
    return {
      x: 0 - Number(/-?[\d.]+/.exec(node(".skin-roamer").style.transform)?.[0] ?? 0),
      flipped: node(".skin-flip").style.transform === "scaleX(-1)",
      state: node("[data-skin-figure]:last-child").dataset.skinFigure,
    };
  };

  it("keeps its place between kinds of work and walks home once calm", () => {
    const screen = render(<ComposerFigure {...props} activity="running" />);
    wait(2000);
    const running = view(screen.container);
    expect(running.x).toBeGreaterThan(100);
    // Faces right in the picture, so it is mirrored while going left.
    expect(running.flipped).toBe(true);

    screen.rerender(<ComposerFigure {...props} activity="editing" />);
    wait(2000);
    const editing = view(screen.container);
    expect(editing).toMatchObject({ state: "editing", flipped: false });
    wait(1000);
    expect(view(screen.container).x).toBe(editing.x);

    screen.rerender(<ComposerFigure {...props} activity="running" />);
    wait(1500);
    expect(view(screen.container).x).toBeGreaterThan(editing.x);

    screen.rerender(<ComposerFigure {...props} activity={undefined} />);
    // Separate steps: React renders what a timer changed only when `act` returns.
    wait(1500);
    wait(1000);
    wait(200);
    expect(view(screen.container)).toMatchObject({ state: "running", flipped: false });
    wait(8000);
    expect(view(screen.container)).toEqual({ x: 0, flipped: false, state: "idle" });
  });

  it("stands where it was stopped for a moment before walking back", () => {
    const screen = render(<ComposerFigure {...props} activity="running" />);
    wait(2000);
    screen.rerender(<ComposerFigure {...props} activity={undefined} />);
    wait(100);
    const { x } = view(screen.container);
    wait(700);
    expect(view(screen.container)).toEqual({ x, flipped: false, state: "idle" });
    wait(300);
    wait(500);
    expect(view(screen.container).x).toBeLessThan(x);
  });

  it("carries on from where it stands when work starts again during that moment", () => {
    const screen = render(<ComposerFigure {...props} activity="running" />);
    wait(2000);
    screen.rerender(<ComposerFigure {...props} activity={undefined} />);
    wait(500);
    const { x } = view(screen.container);
    screen.rerender(<ComposerFigure {...props} activity="running" />);
    wait(1500);
    expect(view(screen.container).x).toBeGreaterThan(x);
  });

  it("waits for approval where it stands", () => {
    const screen = render(<ComposerFigure {...props} activity="running" />);
    wait(2000);
    screen.rerender(<ComposerFigure {...props} activity="running" waiting />);
    const { x } = view(screen.container);
    wait(3000);
    expect(view(screen.container)).toEqual({ x, flipped: false, state: "waiting" });
  });

  it("does not move when motion is reduced", () => {
    reduce = true;
    const screen = render(<ComposerFigure {...props} activity="running" />);
    wait(2000);
    expect(view(screen.container)).toMatchObject({ x: 0, flipped: false });
  });
});

describe("travel from the home page", () => {
  const both: SkinManifest = {
    ...skin,
    slots: { "composer.figure": figure, "home.figure": { ...figure, width: 200, height: 180 } },
  };
  let boxTop = 500;
  beforeEach(() => {
    vi.useFakeTimers();
    boxTop = 500;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return (
        this.classList.contains("skin-home-figure")
          ? { left: 300, top: 100, width: 200 }
          : { left: 500, top: boxTop, width: 80 }
      ) as DOMRect;
    });
    useSkinStore.setState({ skins: [both] });
    useSettingsStore.setState({ colorTheme: both.id });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const box = (key: string) => (
    <ComposerFigure
      key={key}
      home={false}
      activity={undefined}
      waiting={false}
      failed={false}
      answerId={undefined}
      draft=""
    />
  );
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  const offsetY = (container: HTMLElement) =>
    Number(
      /, (-?[\d.]+)px/.exec(
        container.querySelector<HTMLElement>(".skin-character")!.style.transform,
      )?.[1] ?? 0,
    );

  it("flies once, carrying on when remounted on the way", () => {
    const screen = render(<HomeFigure />, { wrapper: StrictMode });
    screen.rerender(box("draft"));
    expect(offsetY(screen.container)).toBe(-400);
    wait(160);
    const under = offsetY(screen.container);
    expect(under).toBeGreaterThan(-200);
    screen.rerender(box("session"));
    expect(offsetY(screen.container)).toBeCloseTo(under, 0);
    wait(200);
    expect(offsetY(screen.container)).toBe(0);
    screen.rerender(box("other"));
    expect(offsetY(screen.container)).toBe(0);
  });

  it("follows the message box when it moves during the flight", () => {
    const screen = render(<HomeFigure />, { wrapper: StrictMode });
    screen.rerender(box("session"));
    boxTop = 700;
    wait(20);
    // The start stays where it was: the remaining offset is measured from the new end.
    expect(offsetY(screen.container)).toBeLessThan(-450);
  });

  it("does not use a departure that is over", () => {
    const screen = render(<HomeFigure />);
    screen.rerender(<div />);
    wait(400);
    screen.rerender(box("session"));
    expect(offsetY(screen.container)).toBe(0);
  });
});

describe("ComposerFigure", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useSkinStore.setState({ skins: [skin] });
    useSettingsStore.setState({ colorTheme: skin.id });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const props = {
    home: false,
    activity: undefined,
    waiting: false,
    failed: false,
    answerId: "a0",
    draft: "",
  } as const;
  const state = (container: HTMLElement) =>
    container.querySelector("[data-skin-figure]")?.getAttribute("data-skin-figure");
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  it("celebrates a reply that completes", () => {
    const view = render(<ComposerFigure {...props} />);
    view.rerender(<ComposerFigure {...props} activity="thinking" answerId={undefined} />);
    view.rerender(<ComposerFigure {...props} answerId="a1" />);
    expect(state(view.container)).toBe("done");
    wait(4000);
    expect(state(view.container)).toBe("idle");
  });

  it("does not celebrate a stopped or retracted turn", () => {
    for (const answerId of [undefined, "a0"]) {
      const view = render(<ComposerFigure {...props} />);
      view.rerender(<ComposerFigure {...props} activity="thinking" answerId={undefined} />);
      view.rerender(<ComposerFigure {...props} answerId={answerId} />);
      expect(state(view.container)).toBe("idle");
      view.unmount();
    }
  });

  it("is upset for a while about a failure it saw, and a click interrupts it", () => {
    const view = render(<ComposerFigure {...props} activity="thinking" />);
    view.rerender(<ComposerFigure {...props} failed />);
    expect(state(view.container)).toBe("error");
    fireEvent.click(view.container.querySelector(".skin-character")!);
    expect(state(view.container)).toBe("poke");
    wait(1000);
    expect(state(view.container)).toBe("error");
    wait(3000);
    expect(state(view.container)).toBe("idle");
  });

  it("does not replay an old failure, mounted with it or loaded afterwards", () => {
    const view = render(<ComposerFigure {...props} />);
    view.rerender(<ComposerFigure {...props} failed />);
    expect(state(view.container)).toBe("idle");
    view.unmount();
    expect(state(render(<ComposerFigure {...props} failed />).container)).toBe("idle");
  });

  it("stays, smaller, in the compact layout", () => {
    const view = render(<ComposerFigure {...props} compact />);
    const sprite = view.container.querySelector<HTMLElement>("[data-skin-figure]")!;
    expect(sprite.style.height).toBe("40px");
    view.unmount();
    useSkinStore.setState({
      skins: [{ ...skin, slots: { "composer.figure": { ...figure, width: 80, height: 96 } } }],
    });
    const tall = render(<ComposerFigure {...props} compact />);
    expect(tall.container.querySelector<HTMLElement>("[data-skin-figure]")!.style.height).toBe(
      "56px",
    );
  });

  it("keeps working when clicked", () => {
    const view = render(<ComposerFigure {...props} activity="command" />);
    fireEvent.click(view.container.querySelector(".skin-character")!);
    expect(state(view.container)).toBe("command");
    expect(view.container.querySelector(".skin-motion")?.getAttribute("data-motion")).toBe(
      "squash",
    );
  });

  it("falls asleep without input and wakes on typing", () => {
    const view = render(<ComposerFigure {...props} />);
    wait(AWAY_MS);
    expect(state(view.container)).toBe("sleeping");
    fireEvent.keyDown(window, { key: "a" });
    expect(state(view.container)).toBe("idle");
  });

  it("stands at the end of the message list, and on the message box without one", () => {
    const slot = document.createElement("div");
    const view = render(<ComposerFigure {...props} />);
    expect(state(view.container)).toBe("idle");
    act(() => useSkinStore.getState().setFigureSlot(slot));
    expect(view.container.childElementCount).toBe(0);
    expect(state(slot)).toBe("idle");
    act(() => useSkinStore.getState().setFigureSlot(null));
    expect(slot.childElementCount).toBe(0);
    expect(state(view.container)).toBe("idle");
  });
});
