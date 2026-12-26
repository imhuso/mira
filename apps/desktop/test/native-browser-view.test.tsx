// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isViewOccluded,
  nativeViewTarget,
  prepareOverlayDocument,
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

  it("opens, syncs, hides on occlusion, and closes the transparent overlay portal", async () => {
    const popupDoc = document.implementation.createHTMLDocument("overlay");
    let closed = false;
    const popupWin = {
      document: popupDoc,
      get closed() {
        return closed;
      },
      close: vi.fn(() => {
        closed = true;
      }),
    } as unknown as Window;
    const openSpy = vi.spyOn(window, "open").mockReturnValue(popupWin);

    document.documentElement.className = "dark";
    document.documentElement.setAttribute("data-theme", "nord");
    const appStyle = document.createElement("style");
    appStyle.textContent = "body { background: #111; }";
    document.head.append(appStyle);

    window.miraShell = {
      kind: "electron",
      overlayWindowName: "mira-browser-overlay",
      invoke: vi.fn(),
      listen: vi.fn(() => () => {}),
      pathForFile: vi.fn(() => ""),
      browserView,
      onBrowserViewEvent: vi.fn(() => () => {}),
    };

    stageRef.current = stage;
    const view = renderHook(
      (props: { targetId: string | null; overlayActive: boolean }) =>
        useNativeBrowserView({
          targetId: props.targetId,
          stageRef,
          place,
          overlayActive: props.overlayActive,
          onUserInput: () => {},
        }),
      { initialProps: { targetId: "t1" as string | null, overlayActive: true } },
    );

    await frame();
    await frame();
    expect(openSpy).toHaveBeenCalledWith("about:blank", "mira-browser-overlay");
    expect(view.result.current.overlayContainer).toBe(
      popupDoc.getElementById("mira-browser-overlay-root"),
    );
    expect(popupDoc.documentElement.className).toBe("dark");
    expect(popupDoc.documentElement.getAttribute("data-theme")).toBe("nord");
    expect(popupDoc.head.querySelector("style:last-child")?.hasAttribute("data-mira-overlay-reset")).toBe(true);
    expect(browserView).toHaveBeenLastCalledWith({ type: "overlay", visible: true });

    // Occlusion hides overlay immediately before hiding the view.
    topmost = document.body;
    await frame();
    expect(browserView.mock.calls.map(([r]) => (r.type === "overlay" ? `overlay:${r.visible}` : r.type))).toEqual([
      "show",
      "overlay:true",
      "overlay:false",
      "capture",
      "hide",
    ]);

    // Turning overlayActive off keeps the view mounted while hiding the overlay.
    topmost = stage;
    view.rerender({ targetId: "t1", overlayActive: false });
    await frame();
    expect(browserView).toHaveBeenLastCalledWith({ type: "show", targetId: "t1", bounds: rect });

    // Turning overlayActive back on shows the overlay again.
    view.rerender({ targetId: "t1", overlayActive: true });
    await frame();
    expect(browserView).toHaveBeenLastCalledWith({ type: "overlay", visible: true });

    // Unmounting / switching target hides overlay, hides view, and closes popup.
    view.rerender({ targetId: null, overlayActive: false });
    expect(browserView).toHaveBeenCalledWith({ type: "overlay", visible: false });
    expect(popupWin.close).toHaveBeenCalled();

    appStyle.remove();
    openSpy.mockRestore();
  });

  it("keeps the real page working when window.open returns null (unsupported transparency)", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    window.miraShell = {
      kind: "electron",
      overlayWindowName: "mira-browser-overlay",
      invoke: vi.fn(),
      listen: vi.fn(() => () => {}),
      pathForFile: vi.fn(() => ""),
      browserView,
      onBrowserViewEvent: vi.fn(() => () => {}),
    };
    stageRef.current = stage;
    const view = renderHook(() =>
      useNativeBrowserView({
        targetId: "t1",
        stageRef,
        place,
        overlayActive: true,
        onUserInput: () => {},
      }),
    );

    await frame();
    await frame();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(view.result.current.overlayContainer).toBeNull();
    expect(browserView.mock.calls).toEqual([[{ type: "show", targetId: "t1", bounds: rect }]]);
    openSpy.mockRestore();
  });

  it("mirrors dynamic theme attribute updates in prepareOverlayDocument", async () => {
    const targetDoc = document.implementation.createHTMLDocument("overlay");
    document.documentElement.className = "dark";
    const { dispose } = prepareOverlayDocument(targetDoc, document);
    expect(targetDoc.documentElement.className).toBe("dark");
    document.documentElement.className = "light";
    await Promise.resolve();
    expect(targetDoc.documentElement.className).toBe("light");
    dispose();
  });
});
