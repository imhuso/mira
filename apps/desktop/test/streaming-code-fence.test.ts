import { describe, expect, it } from "vitest";
import { extractOpenStreamingCodeFence } from "../src/components/MarkdownContent.tsx";

describe("extractOpenStreamingCodeFence", () => {
  it("extracts an unclosed code fence immediately preceded by prose without a blank line", () => {
    const input = [
      "Here is the updated implementation:",
      "```tsx",
      "export function App() {",
      "  return <div>Hello</div>;",
    ].join("\n");

    expect(extractOpenStreamingCodeFence(input)).toEqual({
      prosePrefix: "Here is the updated implementation:",
      info: "tsx",
      code: "export function App() {\n  return <div>Hello</div>;",
    });
  });

  it("extracts an indented unclosed code fence inside a list item and strips fence indentation", () => {
    const input = [
      "1. Apply patch:",
      "   ```python",
      "   def solve():",
      "       return 42",
    ].join("\n");

    expect(extractOpenStreamingCodeFence(input)).toEqual({
      prosePrefix: "1. Apply patch:",
      info: "python",
      code: "def solve():\n    return 42",
    });
  });

  it("returns null once the code fence is closed", () => {
    const closed = [
      "Here is code:",
      "```ts",
      "const x = 1;",
      "```",
    ].join("\n");

    expect(extractOpenStreamingCodeFence(closed)).toBeNull();
  });

  it("handles a closed fence followed by a second unclosed fence", () => {
    const input = [
      "First snippet:",
      "```ts",
      "const a = 1;",
      "```",
      "Second snippet:",
      "~~~rust",
      "fn main() {",
    ].join("\n");

    expect(extractOpenStreamingCodeFence(input)).toEqual({
      prosePrefix: "First snippet:\n```ts\nconst a = 1;\n```\nSecond snippet:",
      info: "rust",
      code: "fn main() {",
    });
  });
});
