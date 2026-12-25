import { describe, expect, it } from "vitest";
import { tryParseStructuredJson } from "../src/components/MarkdownJsonBlock.tsx";
import {
  hasMathSyntax,
  normalizeLatexDelimiters,
  splitDetailsBlocks,
} from "../src/lib/markdown-utils.ts";
import { svgToLightboxDataUrl } from "../src/lib/svg-sanitize.ts";

describe("markdown rich rendering helpers", () => {
  it("detects math syntax without false positives on currency", () => {
    expect(hasMathSyntax("Time complexity is $O(n \\log n)$.")).toBe(true);
    expect(hasMathSyntax("$$\nE = mc^2\n$$")).toBe(true);
    expect(hasMathSyntax("Inline \\(a^2 + b^2 = c^2\\) formula")).toBe(true);
    expect(hasMathSyntax("Total cost is $100 today.")).toBe(false);
    expect(hasMathSyntax("Plain text with no math.")).toBe(false);
  });

  it("normalizes LaTeX delimiters outside fenced and inline code", () => {
    const input = [
      "Inline \\(x + y\\) and `\\(kept\\)`.",
      "\\[",
      "a = b + c",
      "\\]",
      "```ts",
      "const re = /\\[a-z\\]/;",
      "```",
    ].join("\n");

    const out = normalizeLatexDelimiters(input);
    expect(out).toContain("Inline $x + y$ and `\\(kept\\)`.");
    expect(out).toContain("$$\na = b + c\n$$");
    expect(out).toContain("const re = /\\[a-z\\]/;");
  });

  it("splits top-level details blocks while ignoring code fences", () => {
    const input = [
      "Intro paragraph.",
      "",
      "<details>",
      "<summary>Show logs</summary>",
      "",
      "Line 1",
      "</details>",
      "",
      "```html",
      "<details><summary>Not split</summary></details>",
      "```",
    ].join("\n");

    const segments = splitDetailsBlocks(input);
    expect(segments).not.toBeNull();
    expect(segments?.length).toBe(3);
    expect(segments?.[0]).toEqual({ kind: "markdown", content: "Intro paragraph.\n" });
    expect(segments?.[1]).toEqual({
      kind: "details",
      summary: "Show logs",
      body: "Line 1",
      defaultOpen: false,
    });
    expect(segments?.[2]?.kind).toBe("markdown");

    const sameLine = [
      "<details><summary>点击展开构建错误堆栈日志</summary>",
      "",
      "```",
      "ERROR in src/a.ts:12",
      "```",
      "",
      "</details>",
    ].join("\n");
    const sameLineSegs = splitDetailsBlocks(sameLine);
    expect(sameLineSegs).toEqual([
      {
        kind: "details",
        summary: "点击展开构建错误堆栈日志",
        body: "```\nERROR in src/a.ts:12\n```",
        defaultOpen: false,
      },
    ]);
  });

  it("parses structured JSON blocks for tree view and skips tiny or invalid JSON", () => {
    const valid = JSON.stringify({ service: "api", latencyMs: 42, ok: true }, null, 2);
    expect(tryParseStructuredJson(valid)).toEqual({
      service: "api",
      latencyMs: 42,
      ok: true,
    });
    expect(tryParseStructuredJson('{"a": 1}')).toBeNull();
    expect(tryParseStructuredJson("{ not valid json \n\n\n }")).toBeNull();
  });

  it("builds a valid SVG data URL for lightbox viewing", () => {
    const url = svgToLightboxDataUrl('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
    expect(url.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    expect(decodeURIComponent(url)).toContain("<svg");
  });
});
