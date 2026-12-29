import { describe, expect, it } from "vitest";
import {
  clampRange,
  collectFileRanges,
  computeHiddenSections,
  computeRangeScroll,
  currentRange,
  normalizeRanges,
  pickLine,
  resolveTargetSelection,
  withMessageRanges,
} from "../src/lib/file-ranges.ts";

describe("collectFileRanges", () => {
  it("groups inline code and links by file, sorted and without duplicates", () => {
    const content = [
      "先看 `src/Foo.java:274`，再看 [Foo](file:///repo/src/Foo.java#L10-L20)。",
      "",
      "- **[P1] `./src/Foo.java:274`**说明",
      "- `src/Bar.java:5-9` 和 `src/Foo.java`",
    ].join("\n");
    const ranges = collectFileRanges(content, "/repo");
    expect(ranges.get("src/Foo.java")).toEqual([
      { start: 10, end: 20 },
      { start: 274, end: 274 },
    ]);
    expect(ranges.get("src/Bar.java")).toEqual([{ start: 5, end: 9 }]);
  });

  it("ignores fenced code, web links and references without a line", () => {
    const content = [
      "```",
      "`src/a.ts:1`",
      "```",
      "[site](https://example.com/a.ts:3) `src/a.ts` `npm run test`",
    ].join("\n");
    expect(collectFileRanges(content).size).toBe(0);
  });

  it("reads links whose label contains brackets or code", () => {
    const content = "[[P1] Foo](src/a.ts#L3) [`a.ts`](src/a.ts#L7-L8)";
    expect(collectFileRanges(content).get("src/a.ts")).toEqual([
      { start: 3, end: 3 },
      { start: 7, end: 8 },
    ]);
  });
});

describe("withMessageRanges", () => {
  const ranges = collectFileRanges("`src/a.ts:30` `src/a.ts:10-12`", "/repo");

  it("activates the clicked range, also through an absolute path", () => {
    const expected = [
      { start: 10, end: 12 },
      { start: 30, end: 30 },
    ];
    expect(withMessageRanges({ path: "/repo/src/a.ts", startLine: 30 }, ranges, "/repo")).toEqual({
      path: "/repo/src/a.ts",
      startLine: 30,
      ranges: expected,
      activeRangeIndex: 1,
    });
  });

  it("returns the request unchanged for a file without line references", () => {
    const ref = { path: "src/other.ts" };
    expect(withMessageRanges(ref, ranges, "/repo")).toBe(ref);
  });
});

describe("range helpers", () => {
  it("drops invalid ranges and repairs reversed ones", () => {
    expect(
      normalizeRanges([
        { start: 9, end: 3 },
        { start: 0, end: 4 },
        { start: 2, end: 2 },
      ]),
    ).toEqual([
      { start: 2, end: 2 },
      { start: 9, end: 9 },
    ]);
  });

  it("clamps the end and reports a start past the last line", () => {
    expect(clampRange({ start: 8, end: 40 }, 10)).toEqual({ start: 8, end: 10 });
    expect(clampRange({ start: 11, end: 12 }, 10)).toBeNull();
    expect(clampRange({ start: 1, end: 1 }, 0)).toBeNull();
  });

  it("centers short ranges and anchors long ones with context above", () => {
    const view = { viewportHeight: 600, lineHeight: 20 };
    expect(computeRangeScroll({ ...view, lineCount: 1, rangeHeight: 900 })).toEqual({
      align: "center",
    });
    expect(computeRangeScroll({ ...view, lineCount: 18 })).toEqual({ align: "center" });
    expect(computeRangeScroll({ ...view, lineCount: 19 })).toEqual({
      align: "start",
      yMargin: 150,
    });
    expect(computeRangeScroll({ lineCount: 50, viewportHeight: 200, lineHeight: 20 })).toEqual({
      align: "start",
      yMargin: 80,
    });
  });

  it("hides only lines away from every range", () => {
    const ranges = [
      { start: 20, end: 22 },
      { start: 30, end: 30 },
      { start: 80, end: 90 },
    ];
    expect(computeHiddenSections(ranges, 100)).toEqual([
      { start: 1, end: 14 },
      { start: 36, end: 74 },
      { start: 96, end: 100 },
    ]);
    expect(computeHiddenSections([{ start: 200, end: 200 }], 100)).toEqual([]);
  });

  it("keeps the ranges while a gutter line is picked", () => {
    const initial = resolveTargetSelection({
      path: "a.ts",
      startLine: 30,
      ranges: [
        { start: 10, end: 12 },
        { start: 30, end: 30 },
      ],
      activeRangeIndex: 1,
    });
    expect(initial.activeIndex).toBe(1);
    const picked = pickLine(initial, 40, false);
    expect(picked.ranges).toBe(initial.ranges);
    expect(currentRange(picked)).toEqual({ start: 40, end: 40 });
    expect(currentRange(pickLine(picked, 45, true))).toEqual({ start: 40, end: 45 });
    expect(currentRange(pickLine(picked, 40, false))).toEqual({ start: 30, end: 30 });
  });
});
