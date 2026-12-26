import { describe, expect, it } from "vitest";
import {
  extractMemoryRetainData,
  formatMemoryRetainPreview,
  isMemoryRetainToolName,
} from "../src/lib/memory-display.ts";

describe("memory-display", () => {
  it("recognizes retain tool names including namespaced variants", () => {
    expect(isMemoryRetainToolName("retain")).toBe(true);
    expect(isMemoryRetainToolName("memory_retain")).toBe(true);
    expect(isMemoryRetainToolName("mcp__memory__retain")).toBe(true);
    expect(isMemoryRetainToolName("recall")).toBe(false);
    expect(isMemoryRetainToolName("bash")).toBe(false);
  });

  it("extracts multiple items with context, category, tags, and scope", () => {
    const data = extractMemoryRetainData(
      "retain",
      {
        scope: "project",
        items: [
          {
            content: "Prefer Bun over npm in this repository",
            context: "Tooling preference",
            tags: ["tooling", "bun"],
          },
          {
            content: "Always open a GitHub issue before creating a worktree",
            category: "workflow",
          },
        ],
      },
      { content: [{ type: "text", text: "已保存 2 条记忆。" }] },
    );

    expect(data).not.toBeNull();
    expect(data?.count).toBe(2);
    expect(data?.scope).toBe("project");
    expect(data?.items).toHaveLength(2);
    expect(data?.items[0]).toEqual({
      content: "Prefer Bun over npm in this repository",
      context: "Tooling preference",
      tags: ["tooling", "bun"],
    });
    expect(data?.items[1]).toEqual({
      content: "Always open a GitHub issue before creating a worktree",
      category: "workflow",
    });
    expect(formatMemoryRetainPreview(data!, "zh-CN")).toBe(
      "2 条 · Prefer Bun over npm in this repository",
    );
    expect(formatMemoryRetainPreview(data!, "en")).toBe(
      "2 items · Prefer Bun over npm in this repository",
    );
  });

  it("extracts single content payload without items array", () => {
    const data = extractMemoryRetainData(
      "retain",
      {
        content: "User prefers concise Chinese replies",
        context: "Communication style",
        scope: "global",
      },
      undefined,
      true,
    );

    expect(data).not.toBeNull();
    expect(data?.count).toBe(1);
    expect(data?.scope).toBe("global");
    expect(data?.isRunning).toBe(true);
    expect(formatMemoryRetainPreview(data!, "zh-CN")).toBe(
      "User prefers concise Chinese replies",
    );
  });

  it("falls back to output count when input items are unavailable", () => {
    const data = extractMemoryRetainData(
      "retain",
      {},
      "已保存 3 条记忆。",
    );
    expect(data).not.toBeNull();
    expect(data?.count).toBe(3);
    expect(data?.items).toEqual([]);
    expect(formatMemoryRetainPreview(data!, "zh-CN")).toBe("3 条记忆");
  });

  it("returns null for non-retain tools", () => {
    expect(
      extractMemoryRetainData("bash", { command: "echo hi" }, "hi"),
    ).toBeNull();
  });
});
