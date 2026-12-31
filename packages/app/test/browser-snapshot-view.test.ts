/**
 * What a browser result may leave out: nothing silently, and nothing recorded as
 * seen that the model was not shown.
 */
import { describe, it, expect } from "vitest";
import type { PageSnapshotOutput, SnapshotElementRef } from "../src/browser/action-engine.ts";
import { type BrowserService, formatPageSnapshotForAgent } from "../src/browser/browser-service.ts";
import { formatElementLine } from "../src/browser/snapshot-view.ts";
import { BrowserToolManager } from "../src/tools/browser-tool.ts";

const element = (i: number, name = "View"): SnapshotElementRef => ({
  ref: `e${i}`,
  cdpSessionId: "s",
  tag: "button",
  role: "button",
  name,
  context: `Customer ${i}, order ${1000 + i}, pending`,
  frameOffsetX: 0,
  frameOffsetY: 0,
  box: { x: 0, y: 0, width: 1, height: 1 },
});

const snapshot = (text: string, elements: SnapshotElementRef[] = []): PageSnapshotOutput => ({
  url: "https://example.com/",
  title: "T",
  text,
  documentId: "d",
  elements,
});

const lines = (count: number, tag: string) =>
  Array.from({ length: count }, (_, i) => `${tag} line ${i} with some ordinary article text`).join("\n");

/** The `browser` tool over a service whose page is whatever `show` was last given. */
function openBrowser(first: PageSnapshotOutput, maxChars: number) {
  let page = first;
  const service = {
    openTab: async () => ({ tab: { id: "t1", profileName: "p", contextKind: "k" }, snapshot: page }),
    performAction: async () => ({ tab: { id: "t1" }, snapshot: page }),
  } as unknown as BrowserService;
  const manager = new BrowserToolManager(() => service);
  const call = async (action: string) => {
    const result = await manager.execute(
      { action, url: "https://example.com/", tabId: "t1", target: "@e1", maxChars },
      { cwd: "/tmp", metadata: { sessionId: "s" } },
    );
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  };
  return {
    show: (next: PageSnapshotOutput) => {
      page = next;
    },
    open: () => call("open"),
    click: () => call("click"),
    snapshot: () => call("snapshot"),
    /** Acts on an unchanged page until nothing is left to report. */
    readAll: async (): Promise<string[]> => {
      const results: string[] = [];
      for (let i = 0; i < 50; i += 1) {
        const text = await call("click");
        if (text.includes("No change")) return results;
        results.push(text);
      }
      throw new Error("changes never ran out");
    },
  };
}

describe("browser page updates", () => {
  it("reports content appended past the part a full view shows, a bounded part at a time", async () => {
    const before = snapshot(lines(1000, "old"));
    const browser = openBrowser(before, 4_000);
    await browser.open();
    browser.show(snapshot(`${before.text}\n${lines(300, "NEW")}`));
    const results = await browser.readAll();
    expect(results[0]).toContain("NEW line 0 ");
    expect(results[0]).toMatch(/\d+ more changed line\(s\) not shown/);
    for (const text of results) expect(text.length).toBeLessThan(4_600);
    const all = results.join("\n");
    for (let i = 0; i < 300; i += 1) expect(all).toContain(`NEW line ${i} `);
  });

  it("does not count changes beyond a full snapshot's cut as seen unless it shows them", async () => {
    const before = snapshot(lines(1000, "old"));
    const browser = openBrowser(before, 4_000);
    await browser.open();
    browser.show(snapshot(`${before.text}\nappended at the very end`));
    const results = [await browser.snapshot(), await browser.click()];
    expect(results.join("\n")).toContain("appended at the very end");
  });

  it("reports every added and removed element over successive results", async () => {
    const elements = (from: number, name: string) =>
      Array.from({ length: 200 }, (_, i) => element(from + i, `${name} ${i + 1}`));
    const browser = openBrowser(snapshot("x", elements(1, "Old")), 2_000);
    await browser.open();
    browser.show(snapshot("x", elements(201, "New")));
    const all = (await browser.readAll()).join("\n");
    for (let i = 1; i <= 200; i += 1) {
      expect(all).toMatch(new RegExp(`\\+ @e${i + 200} `));
      expect(all).toMatch(new RegExp(`- @e${i} `));
    }
  });

  it("is never longer over RPC than the unbounded list of the first 140 elements", () => {
    for (const count of [5, 62, 140, 500]) {
      for (const name of ["View", "unique"]) {
        const elements = Array.from({ length: count }, (_, i) =>
          element(i + 1, name === "View" ? name : `${name} ${i + 1}`),
        );
        const page = snapshot("x", elements);
        const before = [
          `[browser: https://example.com/] T — ${count} interactive element(s)`,
          "x",
          `Interactive elements:\n${elements
            .slice(0, 140)
            .map((el) => `  ${formatElementLine(el)}`)
            .join("\n")}`,
        ].join("\n\n");
        const out = formatPageSnapshotForAgent(page, 6_000);
        expect(out.length).toBeLessThanOrEqual(before.length);
        if (count > 70 && name === "unique") expect(out).toContain(`${count - 60} element(s) not listed`);
      }
    }
  });
});
