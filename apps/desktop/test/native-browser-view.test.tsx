// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isViewOccluded,
  nativeViewTarget,
  useNativeBrowserView,
} from "../src/components/browser/native-browser-view.ts";
import type { BrowserViewRequest } from "../src/lib/shell/types.ts";

const rect = { x: 110, y: 70, width: 600, height: 400 };

function boxed(el: HTMLElement, x: number, y: number, width: number, height: number) {
  el.getBoundingClientRect = () => new DOMRect(x, y, width, height);
  return el;
}

let stage: HTMLDivElement;
let topmost: Element | null = null;
let frames: FrameRequestCallback[] = [];
let now = 0;
const browserView = vi.fn(async (request: BrowserViewRequest) =>
  request.type === "capture" ? "data:image/jpeg;base64,eA==" : true,
);

/** Runs one animation frame, far enough apart for the occlusion check to repeat. */
async function frame() {
  now += 100;
  const due = frames;
  frames = [];
  await act(async () => {
    for (const callback of due) callback(now);
  });
}

beforeEach(() => {
  stage = boxed(document.createElement("div"), 100, 50, 800, 600) as HTMLDivElement;
  document.body.append(stage);
  topmost = stage;
  document.elementFromPoint = () => topmost;
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  browserView.mockClear();
  window.miraShell = {
    kind: "electron",
    invoke: vi.fn(),
    listen: vi.fn(() => () => {}),
    pathForFile: vi.fn(() => ""),
    browserView,
    onBrowserViewEvent: vi.fn(() => () => {}),
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.miraShell;
  document.body.replaceChildren();
});

describe("real view or stream", () => {
  const hosted = { hasHost: true, remote: false, canControl: true, hostTargetId: "t1" };

  it("uses the real page only for a controllable local tab on a connected host", () => {
    expect(nativeViewTarget(hosted)).toBe("t1");
    expect(nativeViewTarget({ ...hosted, hasHost: false })).toBeNull();
    expect(nativeViewTarget({ ...hosted, remote: true })).toBeNull();
    expect(nativeViewTarget({ ...hosted, canControl: false })).toBeNull();
    expect(nativeViewTarget({ ...hosted, hostTargetId: undefined })).toBeNull();
  });

  it("yields to any layer over the picture, but not to layers elsewhere or around it", () => {
    expect(isViewOccluded(stage, rect)).toBe(false);

    const dialog = boxed(document.createElement("div"), 0, 0, 1000, 800);
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    expect(isViewOccluded(stage, rect)).toBe(true);

    dialog.append(stage);
    expect(isViewOccluded(stage, rect)).toBe(false);

    document.body.append(stage);
    boxed(dialog, 0, 0, 50, 50);
    expect(isViewOccluded(stage, rect)).toBe(false);

    topmost = document.body;
    expect(isViewOccluded(stage, rect)).toBe(true);
  });
});

describe("real view placement", () => {
  const stageRef = { current: null as HTMLDivElement | null };
  const place = { left: 10, top: 20, width: 600, height: 400 };

  function mount() {
    stageRef.current = stage;
    return renderHook(
      (targetId: string | null) =>
        useNativeBrowserView({ targetId, stageRef, place, onUserInput: () => {} }),
      { initialProps: "t1" as string | null },
    );
  }

  it("follows the panel and hides when the tab stops being hosted", async () => {
    const view = mount();
    await frame();
    await frame();
    expect(browserView.mock.calls).toEqual([[{ type: "show", targetId: "t1", bounds: rect }]]);

    boxed(stage, 40, 50, 800, 600);
    await frame();
    expect(browserView).toHaveBeenLastCalledWith({
      type: "show",
      targetId: "t1",
      bounds: { ...rect, x: 50 },
    });

    view.rerender(null);
    expect(browserView).toHaveBeenLastCalledWith({ type: "hide" });
  });

  it("swaps to a still while covered and back once uncovered", async () => {
    const view = mount();
    await frame();

    topmost = document.body;
    await frame();
    expect(browserView.mock.calls.map(([request]) => request.type)).toEqual([
      "show",
      "capture",
      "hide",
    ]);
    expect(view.result.current.still).toBe("data:image/jpeg;base64,eA==");

    topmost = stage;
    await frame();
    expect(browserView).toHaveBeenLastCalledWith({ type: "show", targetId: "t1", bounds: rect });
  });
});
