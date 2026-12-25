import { describe, expect, it } from "vitest";
import { classifyFileBadge } from "../src/components/ui/file-type-icon.tsx";
import {
  extractBashProgress,
  extractToolFileTarget,
  extractToolOutput,
  formatCompactWorkDuration,
  isDirectoryReadResult,
  parseReadCodeOutput,
} from "../src/lib/tool-display.ts";

describe("parseReadCodeOutput", () => {
  it("parses raw source lines with default startLine and strips trailing truncation notice", () => {
    const raw = [
      "export function add(a: number, b: number) {",
      "  return a + b;",
      "}",
      "",
      "[Showing lines 10-12 of 80. Use offset=13 to continue.]",
    ].join("\n");

    const parsed = parseReadCodeOutput(raw, 10);
    expect(parsed.startLine).toBe(10);
    expect(parsed.endLine).toBe(12);
    expect(parsed.notice).toBe("Showing lines 10-12 of 80. Use offset=13 to continue.");
    expect(parsed.pureCode).toBe("export function add(a: number, b: number) {\n  return a + b;\n}");
    expect(parsed.lines).toEqual([
      { lineNumber: 10, content: "export function add(a: number, b: number) {" },
      { lineNumber: 11, content: "  return a + b;" },
      { lineNumber: 12, content: "}" },
    ]);
  });

  it("strips line-number prefixes (colon, arrow, hashline) so syntax highlighter receives pure code", () => {
    const numbered = ["  42: const x = 1;", "  43: const y = x + 2;"].join("\n");
    const parsed = parseReadCodeOutput(numbered, 1);
    expect(parsed.startLine).toBe(42);
    expect(parsed.endLine).toBe(43);
    expect(parsed.pureCode).toBe("const x = 1;\nconst y = x + 2;");

    const hashline = ["10#AB|fn main() {", '11#CD|  println!("hi");', "12#EF|}"].join("\n");
    const parsedHash = parseReadCodeOutput(hashline, 1);
    expect(parsedHash.startLine).toBe(10);
    expect(parsedHash.endLine).toBe(12);
    expect(parsedHash.pureCode).toBe('fn main() {\n  println!("hi");\n}');
  });
});

describe("extractBashProgress", () => {
  it("extracts total line count, last non-empty line, and tail lines with 1-based line numbers", () => {
    const output = {
      content: [
        {
          type: "text",
          text: "step 1: install\nstep 2: compile\nstep 3: test 12/20\nstep 4: test 20/20\n",
        },
      ],
    };
    const progress = extractBashProgress(output, 2);
    expect(progress).toEqual({
      lineCount: 4,
      lastLine: "step 4: test 20/20",
      lastLineNumber: 4,
      tailLines: [
        { lineNumber: 3, content: "step 3: test 12/20" },
        { lineNumber: 4, content: "step 4: test 20/20" },
      ],
    });
  });

  it("returns null for empty output", () => {
    expect(extractBashProgress("")).toBeNull();
    expect(extractBashProgress(undefined)).toBeNull();
  });
});

describe("formatCompactWorkDuration", () => {
  it("formats sub-second, seconds, minutes+seconds, and rounded minutes calmly", () => {
    expect(formatCompactWorkDuration(240)).toBe("<1s");
    expect(formatCompactWorkDuration(1200)).toBe("1s");
    expect(formatCompactWorkDuration(58_000)).toBe("58s");
    expect(formatCompactWorkDuration(64_000)).toBe("1m 4s");
    expect(formatCompactWorkDuration(300_000)).toBe("5m");
    expect(formatCompactWorkDuration(635_000)).toBe("10m");
  });
});

describe("directory read detection and folder icon classification", () => {
  it("detects directory reads from structured details.isDirectory", () => {
    const output = {
      content: [{ type: "text", text: "demo-store\n  - src/\n  - package.json  1.2 KB  2m ago" }],
      details: { isDirectory: true, resolvedPath: "/workspace/demo-store" },
    };
    expect(isDirectoryReadResult("demo-store", output)).toBe(true);
    const target = extractToolFileTarget("read", { path: "demo-store" }, "/workspace", output);
    expect(target).toMatchObject({
      kind: "read",
      rawPath: "demo-store",
      baseName: "demo-store",
      isDirectory: true,
    });
  });

  it("detects directory reads from trailing slash, empty directory marker, or tree listing text", () => {
    expect(isDirectoryReadResult("demo-store/")).toBe(true);
    expect(isDirectoryReadResult(".")).toBe(true);
    expect(isDirectoryReadResult("demo-store", "(empty directory)")).toBe(true);
    expect(
      isDirectoryReadResult(
        "demo-store",
        "demo-store\n  - apps/\n  - packages/\n  - README.md  4.1 KB  1h ago",
      ),
    ).toBe(true);
  });

  it("does not misclassify regular files with line-numbered content as directories", () => {
    const fileOutput = "1|export const a = 1;\n2|  - not a tree\n3|  - still code";
    expect(isDirectoryReadResult("README", fileOutput)).toBe(false);
    const target = extractToolFileTarget("read", { path: "README" }, "/workspace", fileOutput);
    expect(target?.isDirectory).toBeUndefined();
  });

  it("classifies folder paths and explicit isDirectory flag as folder icon", () => {
    expect(classifyFileBadge("demo-store", { isDirectory: true })).toEqual({
      kind: "folder",
      colorVar: "var(--tone-edit)",
    });
    expect(classifyFileBadge("demo-store/")).toEqual({
      kind: "folder",
      colorVar: "var(--tone-edit)",
    });
    expect(classifyFileBadge("demo-store")).toEqual({
      kind: "doc",
      colorVar: "var(--fg-subtle)",
    });
  });

  it("extracts lossless details.fullOutput for edit tool diffs while preserving content fallback", () => {
    const output = {
      content: [
        {
          type: "text",
          text: "[src/big.ts#12AB] Updated 180 lines.\n--- a/src/big.ts\n... (9000 diff chars omitted)",
        },
      ],
      details: {
        fullOutput:
          "[src/big.ts#12AB] Updated 180 lines.\n--- a/src/big.ts\n+++ b/src/big.ts\n@@ -1,2 +1,2 @@\n-old\n+new_middle_line_preserved",
        diffTruncatedForLlm: true,
      },
    };
    expect(extractToolOutput(output, "edit").text).toContain("+new_middle_line_preserved");
    expect(extractToolOutput(output, "edit").text).not.toContain("omitted");
    expect(extractToolOutput(output, "bash").text).toContain("9000 diff chars omitted");
  });
});
