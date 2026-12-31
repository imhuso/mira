// @vitest-environment jsdom
import type { SkinFigure, SkinManifest } from "@mira/ui-api";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerFigure } from "../src/components/skin/SkinFigure.tsx";
import {
  activityOf,
  dwellDelay,
  DWELL_MS,
  figureAnimation,
  figureState,
} from "../src/lib/skin-figure-state.ts";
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
});
