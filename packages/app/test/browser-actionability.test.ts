import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BrowserPageController } from "../src/browser/action-engine.ts";

interface Page {
  /** Whether the page renders frames, i.e. `requestAnimationFrame` callbacks run. */
  frames: boolean;
  /** Whether a screenshot request makes a stalled page render again. */
  wakeable?: boolean;
  moving?: boolean;
  covered?: boolean;
}

/** A connection that runs the in-page actionability function against a fake DOM. */
function openPage(page: Page) {
  const methods: string[] = [];
  let left = 10;
  const element = {
    isConnected: true,
    tagName: "BUTTON",
    id: "",
    className: "",
    innerText: "Go",
    scrollIntoView: () => {},
    getAttribute: () => null,
    contains: () => false,
    getBoundingClientRect: () => {
      if (page.moving) left += 5;
      return { left, top: 10, width: 100, height: 40 };
    },
  };
  const cover = {
    tagName: "DIV",
    id: "overlay",
    className: "",
    contains: () => false,
    getAttribute: () => null,
  };
  const window = {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  const document = { elementFromPoint: () => (page.covered ? cover : element) };
  const requestAnimationFrame = (callback: () => void) => {
    if (page.frames) setTimeout(callback, 16);
  };

  const respond = async (method: string, params: Record<string, unknown>) => {
    if (
      method === "Runtime.evaluate" &&
      String(params.expression).startsWith("document.querySelector")
    ) {
      return { result: { objectId: "button" } };
    }
    if (method === "Page.captureScreenshot" && page.wakeable) page.frames = true;
    if (method === "Runtime.callFunctionOn") {
      const fn = new Function(
        "window",
        "document",
        "requestAnimationFrame",
        `return (${String(params.functionDeclaration)})`,
      )(window, document, requestAnimationFrame) as (...args: unknown[]) => Promise<unknown>;
      const args = (params.arguments as Array<{ value: unknown }>).map((a) => a.value);
      return { result: { value: await fn.apply(element, args) } };
    }
    return {};
  };

  const controller = new BrowserPageController({
    tabId: "t1",
    targetId: "target1",
    mainSessionId: "s1",
    downloadsDir: path.join(os.tmpdir(), "mira-actionability"),
    screenshotDir: path.join(os.tmpdir(), "mira-actionability"),
    connection: {
      kind: "browser-host" as const,
      isConnected: () => true,
      send: async <T>(
        method: string,
        params: Record<string, unknown> = {},
        options?: { timeoutMs?: number },
      ) => {
        methods.push(method);
        const limit = options?.timeoutMs ?? 5_000;
        let timer: NodeJS.Timeout | undefined;
        // Real timers: the script under test measures its deadline with `performance.now()`.
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`CDP command "${method}" timed out after ${limit}ms`)),
            limit,
          );
        });
        try {
          return (await Promise.race([respond(method, params), timeout])) as T;
        } finally {
          clearTimeout(timer);
        }
      },
      onEvent: () => () => {},
      onClose: () => () => {},
      close: async () => {},
    },
  });
  return { controller, methods };
}

const clicks = (methods: readonly string[]) =>
  methods.filter((m) => m === "Input.dispatchMouseEvent").length;

describe("actionability without rendered frames", () => {
  it("wakes a stalled page and clicks", async () => {
    const { controller, methods } = openPage({ frames: false, wakeable: true });
    await controller.click("#go");
    expect(methods.indexOf("Page.captureScreenshot")).toBeLessThan(
      methods.indexOf("Input.dispatchMouseEvent"),
    );
    expect(clicks(methods)).toBe(3);
  }, 10_000);

  it("still clicks within the bound when frames never come back", async () => {
    const { controller, methods } = openPage({ frames: false });
    await controller.click("#go");
    expect(clicks(methods)).toBe(3);
  }, 10_000);

  it.each([true, false])(
    "refuses a moving element (frames: %s)",
    async (frames) => {
      const { controller, methods } = openPage({ frames, moving: true });
      await expect(controller.click("#go")).rejects.toThrow("did not stabilize");
      expect(clicks(methods)).toBe(0);
    },
    10_000,
  );

  it.each([true, false])(
    "refuses a covered element (frames: %s)",
    async (frames) => {
      const { controller, methods } = openPage({ frames, covered: true });
      await expect(controller.click("#go")).rejects.toThrow("occluded");
      expect(clicks(methods)).toBe(0);
    },
    10_000,
  );
});
