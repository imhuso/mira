// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getShellKind,
  initDesktopShell,
  invoke,
  isDesktopShell,
  listen,
  onDragDrop,
  type DragDropPayload,
  type MiraElectronShell,
} from "../src/lib/shell/index.ts";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  onDragDropEvent: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriMocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: tauriMocks.listen,
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: tauriMocks.onDragDropEvent,
  }),
}));

function makeDragEvent(
  type: "dragenter" | "dragover" | "dragleave" | "drop" | "dragend",
  options: {
    types?: string[];
    files?: File[];
    clientX?: number;
    clientY?: number;
  } = {},
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const dataTransfer = {
    types: options.types ?? [],
    files: options.files ?? [],
    dropEffect: "none",
  };
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  Object.defineProperty(event, "clientX", { value: options.clientX ?? 0 });
  Object.defineProperty(event, "clientY", { value: options.clientY ?? 0 });
  return event;
}

function clearShellGlobals() {
  Reflect.deleteProperty(window, "miraShell");
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  for (const el of document.head.querySelectorAll(
    "style[data-mira-electron-drag-regions]",
  )) {
    el.remove();
  }
}

describe("desktop shell abstraction", () => {
  const originalDpr = window.devicePixelRatio;

  beforeEach(() => {
    clearShellGlobals();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    tauriMocks.onDragDropEvent.mockReset();
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 2,
    });
  });

  afterEach(() => {
    clearShellGlobals();
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: originalDpr,
    });
  });

  it("falls back to web behavior when neither shell global is present", async () => {
    expect(getShellKind()).toBe("web");
    expect(isDesktopShell()).toBe(false);

    await expect(invoke("get_core_info")).rejects.toThrow("web shell");

    const unlisten = await listen("core:ready", vi.fn());
    expect(() => unlisten()).not.toThrow();
    expect(tauriMocks.listen).not.toHaveBeenCalled();

    const unlistenDrop = await onDragDrop(vi.fn());
    expect(() => unlistenDrop()).not.toThrow();
    expect(tauriMocks.onDragDropEvent).not.toHaveBeenCalled();

    initDesktopShell();
    expect(
      document.head.querySelector("style[data-mira-electron-drag-regions]"),
    ).toBeNull();
  });

  it("delegates to Tauri APIs when only __TAURI_INTERNALS__ is present", async () => {
    window.__TAURI_INTERNALS__ = {};
    expect(getShellKind()).toBe("tauri");
    expect(isDesktopShell()).toBe(true);

    tauriMocks.invoke.mockResolvedValue(["/tmp/a.txt"]);
    await expect(
      invoke<string[]>("pick_files", { directory: "/tmp" }),
    ).resolves.toEqual(["/tmp/a.txt"]);
    expect(tauriMocks.invoke).toHaveBeenCalledWith("pick_files", {
      directory: "/tmp",
    });

    const tauriUnlisten = vi.fn();
    let capturedListenCb: ((ev: { payload: string }) => void) | undefined;
    tauriMocks.listen.mockImplementation(async (_event, cb) => {
      capturedListenCb = cb;
      return tauriUnlisten;
    });

    const onEvent = vi.fn();
    const unlisten = await listen<string>("tray:action", onEvent);
    capturedListenCb?.({ payload: "open-settings" });
    expect(onEvent).toHaveBeenCalledWith({ payload: "open-settings" });
    unlisten();
    expect(tauriUnlisten).toHaveBeenCalledTimes(1);

    const tauriDropUnlisten = vi.fn();
    let capturedDropCb: ((ev: { payload: DragDropPayload }) => void) | undefined;
    tauriMocks.onDragDropEvent.mockImplementation(async (cb) => {
      capturedDropCb = cb;
      return tauriDropUnlisten;
    });

    const onDrop = vi.fn();
    const unlistenDrop = await onDragDrop(onDrop);
    capturedDropCb?.({ payload: { type: "leave" } });
    expect(onDrop).toHaveBeenCalledWith({ payload: { type: "leave" } });
    unlistenDrop();
    expect(tauriDropUnlisten).toHaveBeenCalledTimes(1);

    initDesktopShell();
    expect(
      document.head.querySelector("style[data-mira-electron-drag-regions]"),
    ).toBeNull();
  });

  it("prefers Electron over Tauri when both globals are present", async () => {
    const rawUnlisten = vi.fn();
    let rawListener: ((payload: unknown) => void) | undefined;
    const electronShell: MiraElectronShell = {
      kind: "electron",
      invoke: vi.fn(async () => ({ ok: true })),
      listen: vi.fn((_event, cb) => {
        rawListener = cb;
        return rawUnlisten;
      }),
      pathForFile: vi.fn((file) => `/abs/${file.name}`),
      browserView: vi.fn(async () => true),
      onBrowserViewEvent: vi.fn(() => () => {}),
    };
    window.miraShell = electronShell;
    window.__TAURI_INTERNALS__ = {};

    expect(getShellKind()).toBe("electron");
    expect(isDesktopShell()).toBe(true);

    await expect(invoke("get_core_info")).resolves.toEqual({ ok: true });
    expect(electronShell.invoke).toHaveBeenCalledWith("get_core_info");
    await invoke("set_keep_running", { keepRunning: false });
    expect(electronShell.invoke).toHaveBeenCalledWith("set_keep_running", {
      keepRunning: false,
    });
    expect(tauriMocks.invoke).not.toHaveBeenCalled();

    const received: unknown[] = [];
    const unlisten = await listen<string>("notification:clicked", (ev) => {
      received.push(ev);
    });
    expect(electronShell.listen).toHaveBeenCalledWith(
      "notification:clicked",
      expect.any(Function),
    );
    expect(tauriMocks.listen).not.toHaveBeenCalled();

    rawListener?.("sess-1");
    expect(received).toEqual([{ payload: "sess-1" }]);

    unlisten();
    unlisten();
    expect(rawUnlisten).toHaveBeenCalledTimes(1);

    // Late emission after unsubscribe must be dropped.
    rawListener?.("sess-2");
    expect(received).toEqual([{ payload: "sess-1" }]);
  });

  it("converts Electron DOM file drag-and-drop into DragDropPayload events", async () => {
    const goodFile = new File(["hi"], "readme.md", { type: "text/markdown" });
    const emptyPathFile = new File([""], "virtual.bin");
    const failingFile = new File([""], "broken.bin");
    const electronShell: MiraElectronShell = {
      kind: "electron",
      invoke: vi.fn(),
      listen: vi.fn(() => () => {}),
      pathForFile: vi.fn((file) => {
        if (file === emptyPathFile) return "";
        if (file === failingFile) throw new Error("no disk path");
        return `/workspace/${file.name}`;
      }),
      browserView: vi.fn(async () => true),
      onBrowserViewEvent: vi.fn(() => () => {}),
    };
    window.miraShell = electronShell;

    const events: DragDropPayload[] = [];
    const unlisten = await onDragDrop((ev) => events.push(ev.payload));

    // Non-file drags are ignored without preventing default.
    const textEnter = makeDragEvent("dragenter", { types: ["text/plain"] });
    const textDrop = makeDragEvent("drop", { types: ["text/plain"] });
    window.dispatchEvent(textEnter);
    window.dispatchEvent(textDrop);
    expect(textEnter.defaultPrevented).toBe(false);
    expect(textDrop.defaultPrevented).toBe(false);
    expect(events).toEqual([]);

    // File drag enter (nested enter/leave must not emit premature leave).
    const enter1 = makeDragEvent("dragenter", {
      types: ["Files"],
      clientX: 10,
      clientY: 20,
    });
    const enter2 = makeDragEvent("dragenter", {
      types: ["Files"],
      clientX: 12,
      clientY: 22,
    });
    window.dispatchEvent(enter1);
    window.dispatchEvent(enter2);
    expect(enter1.defaultPrevented).toBe(true);

    window.dispatchEvent(makeDragEvent("dragleave", { types: ["Files"] }));
    expect(events).toEqual([
      { type: "enter", paths: [], position: { x: 20, y: 40 } },
    ]);

    const over = makeDragEvent("dragover", {
      types: ["Files"],
      clientX: 30,
      clientY: 40,
    });
    window.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    expect(
      (over as Event & { dataTransfer: { dropEffect: string } }).dataTransfer
        .dropEffect,
    ).toBe("copy");

    window.dispatchEvent(makeDragEvent("dragleave", { types: ["Files"] }));
    expect(events.at(-1)).toEqual({ type: "leave" });

    // Drop resolves paths via pathForFile, skips empty/throwing entries, and resets depth.
    window.dispatchEvent(
      makeDragEvent("dragenter", {
        types: ["Files"],
        clientX: 5,
        clientY: 6,
      }),
    );
    const drop = makeDragEvent("drop", {
      types: ["Files"],
      files: [goodFile, emptyPathFile, failingFile],
      clientX: 15,
      clientY: 25,
    });
    window.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(events.slice(-2)).toEqual([
      { type: "enter", paths: [], position: { x: 10, y: 12 } },
      {
        type: "drop",
        paths: ["/workspace/readme.md"],
        position: { x: 30, y: 50 },
      },
    ]);

    // Cancelled drag emits leave on dragend.
    window.dispatchEvent(
      makeDragEvent("dragenter", { types: ["Files"], clientX: 1, clientY: 2 }),
    );
    window.dispatchEvent(makeDragEvent("dragend"));
    expect(events.at(-1)).toEqual({ type: "leave" });

    // After unsubscribe, DOM events no longer fire the handler.
    const countBefore = events.length;
    unlisten();
    window.dispatchEvent(
      makeDragEvent("dragenter", { types: ["Files"], clientX: 1, clientY: 2 }),
    );
    expect(events).toHaveLength(countBefore);
  });

  it("injects Electron drag-region styles once and marks interactive descendants no-drag", () => {
    window.miraShell = {
      kind: "electron",
      invoke: vi.fn(),
      listen: vi.fn(() => () => {}),
      pathForFile: vi.fn(() => ""),
      browserView: vi.fn(async () => true),
      onBrowserViewEvent: vi.fn(() => () => {}),
    };

    initDesktopShell();
    initDesktopShell();

    const styles = document.head.querySelectorAll(
      "style[data-mira-electron-drag-regions]",
    );
    expect(styles).toHaveLength(1);
    const css = styles[0]?.textContent ?? "";
    expect(css).toContain(
      '[data-tauri-drag-region]:not([data-tauri-drag-region="false"])',
    );
    expect(css).toContain("-webkit-app-region: drag");
    expect(css).toContain("-webkit-app-region: no-drag");
    expect(css).toContain("button");
    expect(css).toContain('[role="tab"]');
  });
});
