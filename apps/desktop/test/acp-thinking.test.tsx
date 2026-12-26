// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { ThinkingBlock } from "../src/components/stream/ThinkingBlock.tsx";
import {
  hasAcpThinkingMarkers,
  parseAcpThinking,
  shortenAcpCommand,
  shortenAcpPath,
  summarizeAcpThinking,
} from "../src/lib/acp-thinking.ts";

describe("acp-thinking parser", () => {
  afterEach(() => {
    cleanup();
  });

  it("returns null for ordinary LLM reasoning prose without ACP markers", () => {
    const plain =
      "Let me think about the architecture.\n\n- Step 1: check types\n- Step 2: update tests";
    expect(hasAcpThinkingMarkers(plain)).toBe(false);
    expect(parseAcpThinking(plain)).toBeNull();
  });

  it("shortens verbose worktree, cwd, and home prefixes in paths and commands", () => {
    expect(
      shortenAcpPath(
        "../../../../.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/Foo.ts",
      ),
    ).toBe("server/src-packages/web-client/web-client-api/src/core/view/Foo.ts");

    expect(
      shortenAcpPath(
        "/Users/alice/.mira/worktrees/demo/issue-42/server/pom.xml",
      ),
    ).toBe("server/pom.xml");

    expect(
      shortenAcpCommand(
        "find /Users/alice/.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-admin/src/core/vie...",
      ),
    ).toBe("find server/src-packages/web-client/web-client-admin/src/core/vie...");
  });

  it("merges start/end pairs, collapses repeated truncated file reads, and handles waiting heartbeats", () => {
    const raw = [
      "▸ File ../../../../.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/co...: /Users/alice/.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/lib/i...",
      "  ✓ File ../../../../.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/co...",
      "▸ File ../../../../.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/co...: /Users/alice/.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/lib/i...",
      "  ✓ File ../../../../.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/co...",
      "▸ File ../../../../.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/co...: /Users/alice/.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/lib/i...",
      "  ✓ File ../../../../.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-api/src/core/view/co...",
      "▸ find /Users/alice/.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-admin/src/core/vie...",
      "  ✓ find /Users/alice/.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-admin/src/core/vie...",
      "… 等待 agy（上一步 ✓ find /Users/alice/.mira/worktrees/demo/issue-42/server/src-packages/web-client/web-client-admin/src/c",
    ].join("\n");

    const streamingParsed = parseAcpThinking(raw, { streaming: true });
    expect(streamingParsed).not.toBeNull();
    expect(streamingParsed!.totalSteps).toBe(4);
    expect(streamingParsed!.segments).toHaveLength(1);
    const seg = streamingParsed!.segments[0]!;
    expect(seg.kind).toBe("steps");
    if (seg.kind === "steps") {
      // 3 identical truncated reads collapsed into 1 row with count=3 + 1 find row
      expect(seg.steps).toHaveLength(2);
      expect(seg.steps[0]!.kind).toBe("file");
      expect(seg.steps[0]!.status).toBe("done");
      expect(seg.steps[0]!.count).toBe(3);
      expect(seg.steps[0]!.label).not.toContain(".mira/worktrees");
      expect(seg.steps[1]!.kind).toBe("command");
      expect(seg.steps[1]!.label).toBe(
        "find server/src-packages/web-client/web-client-admin/src/core/vie...",
      );
      expect(seg.waiting?.agent).toBe("agy");
    }

    // When no longer streaming, trailing waiting heartbeat is dropped
    const doneParsed = parseAcpThinking(raw, { streaming: false });
    expect(doneParsed?.waiting).toBeUndefined();
    const doneSeg = doneParsed!.segments[0]!;
    if (doneSeg.kind === "steps") {
      expect(doneSeg.waiting).toBeUndefined();
    }
  });

  it("detaches prose glued directly onto completion lines when upstream omits a newline", () => {
    const raw = [
      "Initial plan.",
      "",
      "▸ File .git: /Users/alice/.mira/worktrees/demo/branch/.git",
      "  ✓ File .gitDiscovered the primary repository path for git operations.",
      "",
      "▸ Run update_steps: [{\"status\":\"in_progress\",\"title\":\"Inspect Telegram plugin\"}]",
      "  ✓ Run update_steps",
      "▸ bun run check",
      "  ✗ bun run check",
    ].join("\n");

    const parsed = parseAcpThinking(raw, { streaming: false });
    expect(parsed).not.toBeNull();
    expect(parsed!.segments.map((s) => s.kind)).toEqual([
      "prose",
      "steps",
      "prose",
      "steps",
    ]);
    expect(parsed!.segments[0]).toMatchObject({ kind: "prose", text: "Initial plan." });
    expect(parsed!.segments[2]).toMatchObject({
      kind: "prose",
      text: "Discovered the primary repository path for git operations.",
    });

    const secondSteps = parsed!.segments[3]!;
    if (secondSteps.kind === "steps") {
      expect(secondSteps.steps[0]).toMatchObject({
        kind: "tool",
        label: "update_steps",
        detail: "Inspect Telegram plugin",
        status: "done",
      });
      expect(secondSteps.steps[1]).toMatchObject({
        kind: "command",
        label: "bun run check",
        status: "error",
      });
    }
  });

  it("renders structured ACP steps inside ThinkingBlock when expanded", () => {
    const thinking = [
      "Checking repository state.",
      "▸ File ../../../../.mira/worktrees/demo/issue-42/server/pom.xml: /Users/alice/.mira/worktrees/demo/issue-42/server/pom.xml",
      "  ✓ File ../../../../.mira/worktrees/demo/issue-42/server/pom.xml",
      "… 等待 agy（上一步 ✓ File pom.xml），静默 12s",
    ].join("\n");

    const { container } = render(
      <ThinkingBlock
        blockId="test-acp"
        thinking={thinking}
        streaming
      />,
    );

    const toggle = screen.getByRole("button");
    fireEvent.click(toggle);

    expect(container.querySelector('[data-acp-thinking="true"]')).not.toBeNull();
    expect(screen.getByText("Checking repository state.")).toBeTruthy();
    expect(screen.getByText("pom.xml")).toBeTruthy();
    expect(screen.getByText("server")).toBeTruthy();
    expect(screen.getAllByText(/agy/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/静默 12s/).length).toBeGreaterThanOrEqual(2);
  });

  it("detaches prose glued directly onto waiting heartbeat lines", () => {
    const raw = [
      "▸ File docs/decisions/README.md: /Users/alice/Workspace/demo/docs/decisions/README.md",
      "  ✓ File docs/decisions/README.md",
      "… 等待 agy（上一步 ✓ File docs/decisions/README.md），静默 139sNew ADR creation sequence requires incrementing the decision index.",
    ].join("\n");

    const parsed = parseAcpThinking(raw, { streaming: false });
    expect(parsed).not.toBeNull();
    expect(parsed!.waiting).toBeUndefined();
    expect(parsed!.segments.map((s) => s.kind)).toEqual(["steps", "prose"]);
    expect(parsed!.segments[1]).toMatchObject({
      kind: "prose",
      text: "New ADR creation sequence requires incrementing the decision index.",
    });
  });

  it("shows live step / waiting summary in collapsed ThinkingBlock header and error count when done", () => {
    const streamingRaw = [
      "▸ File server/pom.xml: /Users/alice/.mira/worktrees/demo/issue-42/server/pom.xml",
      "  ✓ File server/pom.xml",
      "▸ bun run check",
    ].join("\n");

    const { rerender } = render(
      <ThinkingBlock
        blockId="test-acp-header"
        thinking={streamingRaw}
        streaming
      />,
    );

    const button = screen.getByRole("button");
    expect(button.textContent).toContain("bun run check");
    expect(button.textContent).toContain("2");

    const doneWithErrorRaw = `${streamingRaw}\n  ✗ bun run check`;
    const summary = summarizeAcpThinking(doneWithErrorRaw, { streaming: false });
    expect(summary?.errorCount).toBe(1);
    expect(summary?.totalSteps).toBe(2);

    rerender(
      <ThinkingBlock
        blockId="test-acp-header"
        thinking={doneWithErrorRaw}
        streaming={false}
      />,
    );
    expect(button.textContent).toContain("2");
    expect(button.textContent).toContain("1");
  });

  it("collapses middle steps in long completed runs while keeping errors visible", () => {
    const lines: string[] = [];
    for (let i = 1; i <= 15; i++) {
      lines.push(`▸ git show step-${i}`);
      lines.push(i === 7 ? `  ✗ git show step-${i}` : `  ✓ git show step-${i}`);
    }

    render(
      <ThinkingBlock
        blockId="test-acp-long"
        thinking={lines.join("\n")}
        streaming={false}
      />,
    );

    // Expand ThinkingBlock
    fireEvent.click(screen.getByRole("button"));

    // Head (1..3), middle error (7), and tail (11..15) are visible; non-error middle (e.g. step-5) is collapsed
    expect(screen.getByText("git show step-1")).toBeTruthy();
    expect(screen.getByText("git show step-7")).toBeTruthy();
    expect(screen.getByText("git show step-15")).toBeTruthy();
    expect(screen.queryByText("git show step-5")).toBeNull();

    // Expand middle steps
    const showMoreBtn = screen.getByRole("button", { name: /6/ });
    fireEvent.click(showMoreBtn);
    expect(screen.getByText("git show step-5")).toBeTruthy();
  });
});
