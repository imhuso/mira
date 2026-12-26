import { afterEach, describe, expect, it } from "vitest";
import {
  extractOpenStreamingCodeFence,
  splitStreamingMarkdownBlocks,
  type IncrementalSplitCache,
} from "../src/components/MarkdownContent.tsx";
import {
  registerLinkRenderer,
  renderRegisteredLink,
} from "../src/lib/content-render-registry.ts";
import { isClosingFenceLine } from "../src/lib/markdown-utils.ts";
import { resetSessionStore, useSessionStore } from "../src/store/session-store.ts";

afterEach(() => {
  resetSessionStore();
});

describe("Perf Wave C: Streaming Markdown, Registry & Shell Batching", () => {
  it("isClosingFenceLine matches CommonMark closing fences with zero regex allocation", () => {
    expect(isClosingFenceLine("```", "`", 3)).toBe(true);
    expect(isClosingFenceLine("   ````  \t ", "`", 3)).toBe(true);
    expect(isClosingFenceLine("~~~", "~", 3)).toBe(true);
    expect(isClosingFenceLine("    ```", "`", 3)).toBe(false);
    expect(isClosingFenceLine("``", "`", 3)).toBe(false);
    expect(isClosingFenceLine("```ts", "`", 3)).toBe(false);
    expect(isClosingFenceLine("~~~", "`", 3)).toBe(false);
  });

  it("splitStreamingMarkdownBlocks freezes paragraphs before lists/tables, commits closed fences immediately, and preserves loose lists", () => {
    const cache: IncrementalSplitCache = {
      committedLen: 0,
      committedHead: "",
      committedTail: "",
      completed: [],
    };
    const intro = "Introductory paragraph ".repeat(22).trim();
    const doc1 = `${intro}\n\n- item 1\n\n- item 2\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\nNext paragraph`;
    const r1 = splitStreamingMarkdownBlocks(doc1, cache);

    // Intro paragraph frozen before list; loose list + closed fence frozen once trailing line arrives
    expect(r1.completed.length).toBeGreaterThanOrEqual(2);
    expect(r1.completed[0]).toBe(intro);
    expect(r1.completed.join("\n\n")).toContain("- item 1\n\n- item 2");
    expect(r1.completed.join("\n\n")).toContain("const a = 1;");
    expect(r1.trailing).toBe("Next paragraph");

    // Append-only delta reuses cache without re-scanning committed blocks
    const prevCompletedRef = r1.completed;
    const r2 = splitStreamingMarkdownBlocks(`${doc1} more words`, cache);
    expect(r2.completed).toBe(prevCompletedRef);
    expect(r2.trailing).toBe("Next paragraph more words");

    // Rewriting content invalidates cache cleanly
    const rewritten = "Completely different start ".repeat(20).trim();
    const r3 = splitStreamingMarkdownBlocks(rewritten, cache);
    expect(r3.completed).toEqual([]);
    expect(r3.trailing).toBe(rewritten);
  });

  it("extractOpenStreamingCodeFence handles unindented, indented, and closed fences", () => {
    const open = extractOpenStreamingCodeFence("Prose line\n```ts\nconst x = 1;\nconst y = 2;");
    expect(open).toEqual({
      prosePrefix: "Prose line",
      info: "ts",
      code: "const x = 1;\nconst y = 2;",
    });

    const indented = extractOpenStreamingCodeFence("Intro\n  ```py\n  a = 1\n    b = 2");
    expect(indented).toEqual({
      prosePrefix: "Intro",
      info: "py",
      code: "a = 1\n  b = 2",
    });

    expect(extractOpenStreamingCodeFence("Prose\n```ts\nconst x = 1;\n```\nDone")).toBeNull();
  });

  it("content-render-registry preserves order via write-time sorted snapshots", () => {
    const calls: string[] = [];
    const unsubB = registerLinkRenderer({
      id: "wave-c-test-b",
      order: 20,
      render: () => {
        calls.push("b");
        return null;
      },
    });
    const unsubA = registerLinkRenderer({
      id: "wave-c-test-a",
      order: 5,
      render: () => {
        calls.push("a");
        return null;
      },
    });
    try {
      renderRegisteredLink({
        href: "https://example.com",
        children: "example",
        streaming: false,
        compiledRules: [],
      });
      const idxA = calls.indexOf("a");
      const idxB = calls.indexOf("b");
      expect(idxA).toBeGreaterThanOrEqual(0);
      expect(idxB).toBeGreaterThan(idxA);
    } finally {
      unsubA();
      unsubB();
    }
  });

  it("batches session.shell.output without creating phantom assistant messages and flushes before finish", () => {
    const store = useSessionStore.getState();
    store.handleUiEvent({
      topic: "session.shell.started",
      timestamp: 1000,
      payload: {
        sessionId: "s-shell",
        runId: "run-1",
        command: "echo hi",
        cwd: "/tmp",
      },
    });
    store.handleUiEvent({
      topic: "session.shell.output",
      timestamp: 1010,
      payload: {
        sessionId: "s-shell",
        runId: "run-1",
        chunk: "hello ",
      },
    });
    store.handleUiEvent({
      topic: "session.shell.output",
      timestamp: 1015,
      payload: {
        sessionId: "s-shell",
        runId: "run-1",
        chunk: "world\n",
      },
    });
    useSessionStore.getState().flushPendingDeltas();

    const msgsAfterOutput = useSessionStore.getState().messagesBySession["s-shell"] ?? [];
    expect(msgsAfterOutput).toHaveLength(1);
    expect(msgsAfterOutput[0]?.userShell?.output).toBe("hello world\n");

    // Unflushed output right before finish must not be lost
    store.handleUiEvent({
      topic: "session.shell.output",
      timestamp: 1020,
      payload: {
        sessionId: "s-shell",
        runId: "run-1",
        chunk: "tail",
      },
    });
    store.handleUiEvent({
      topic: "session.shell.finished",
      timestamp: 1030,
      payload: {
        sessionId: "s-shell",
        runId: "run-1",
        command: "echo hi",
        status: "done",
        exitCode: 0,
        output: "hello world\ntail",
      },
    });

    const msgsAfterFinish = useSessionStore.getState().messagesBySession["s-shell"] ?? [];
    expect(msgsAfterFinish).toHaveLength(1);
    expect(msgsAfterFinish[0]?.userShell?.status).toBe("done");
    expect(msgsAfterFinish[0]?.userShell?.output).toBe("hello world\ntail");
  });
});
