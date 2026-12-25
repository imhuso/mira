// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "../src/lib/clipboard.ts";

const setClipboard = (value: unknown) =>
  Object.defineProperty(navigator, "clipboard", { value, configurable: true });

/** Behaves like the browser: fires `copy` and reports what landed on the clipboard. */
function stubCopyCommand(): { text: string } {
  const copied = { text: "" };
  document.execCommand = vi.fn(() => {
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { setData: (_type: string, text: string) => (copied.text = text) },
    });
    document.body.dispatchEvent(event);
    return true;
  });
  return copied;
}

describe("copyText", () => {
  afterEach(() => {
    setClipboard(undefined);
    document.body.replaceChildren();
  });

  it("copies multi-line text over plain HTTP, where navigator.clipboard is missing", async () => {
    setClipboard(undefined);
    const copied = stubCopyCommand();
    await copyText("# Title\n\n  code\n");
    expect(copied.text).toBe("# Title\n\n  code\n");
    expect(document.body.childElementCount).toBe(0);
  });

  it("falls back when the browser refuses the clipboard", async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error("denied")) });
    const copied = stubCopyCommand();
    await copyText("x");
    expect(copied.text).toBe("x");
  });

  it("rejects when nothing could be copied, so no button claims success", async () => {
    setClipboard(undefined);
    document.execCommand = vi.fn(() => false);
    await expect(copyText("x")).rejects.toThrow();
  });
});
