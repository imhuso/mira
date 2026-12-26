import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import {
  INITIAL_VISIBLE_DIFF_LINES,
  ReviewFileCard,
} from "../src/components/DiffViewer.tsx";
import {
  buildSingleFileFocusOverrides,
  computeInitialCollapsedFiles,
  shouldCloseInspectorOnEscape,
} from "../src/components/InspectorPanel.tsx";
import { MarkdownContent } from "../src/components/MarkdownContent.tsx";
import { buildVirtualReviewRows } from "../src/components/VirtualizedDiffStream.tsx";
import { ChangedFilesCard } from "../src/components/stream/ChangedFilesCard.tsx";
import { ToolGroup } from "../src/components/stream/ToolGroup.tsx";
import {
  LEZER_MAX_HIGHLIGHT_CHARS,
  highlightLinesSyncWithLezer,
  loadCmLanguageSupportAsync,
  preloadCmLanguage,
  resolveCmLanguageSupport,
} from "../src/lib/codemirror-setup.ts";
import {
  inferGrammarFromFilePath,
  normalizeCandidateAgainstRoots,
  parseFileLocation,
  parseInlineCodeFileRef,
  parseUnifiedDiff,
  synthesizeDiffFromToolCalls,
} from "../src/lib/diff-parser.ts";
import {
  extractToolFileTarget,
  shortenWorkspacePath,
  toWorkspaceRelativePath,
} from "../src/lib/tool-display.ts";

describe("parseUnifiedDiff", () => {
  it("parses multi-file unified diffs with accurate old/new line numbers and counts", () => {
    const patch = [
      "diff --git a/src/alpha.ts b/src/alpha.ts",
      "index 1234567..89abcdef 100644",
      "--- a/src/alpha.ts",
      "+++ b/src/alpha.ts",
      "@@ -10,4 +10,5 @@ export function alpha() {",
      "   const a = 1;",
      "-  return a;",
      "+  const b = 2;",
      "+  return a + b;",
      " }",
      "\\ No newline at end of file",
      "diff --git a/src/new-file.ts b/src/new-file.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new-file.ts",
      "@@ -0,0 +1,2 @@",
      "+export const hello = 'world';",
      "+export const answer = 42;",
    ].join("\n");

    const parsed = parseUnifiedDiff(patch);
    expect(parsed).toHaveLength(2);

    const first = parsed[0]!;
    expect(first.path).toBe("src/alpha.ts");
    expect(first.additions).toBe(2);
    expect(first.deletions).toBe(1);
    expect(first.lines).toEqual([
      { kind: "hunk", content: "@@ -10,4 +10,5 @@ export function alpha() {" },
      { kind: "context", oldLine: 10, newLine: 10, content: "  const a = 1;" },
      { kind: "del", oldLine: 11, content: "  return a;" },
      { kind: "add", newLine: 11, content: "  const b = 2;" },
      { kind: "add", newLine: 12, content: "  return a + b;" },
      { kind: "context", oldLine: 12, newLine: 13, content: "}" },
    ]);

    const second = parsed[1]!;
    expect(second.path).toBe("src/new-file.ts");
    expect(second.additions).toBe(2);
    expect(second.deletions).toBe(0);
    expect(second.lines[1]).toEqual({
      kind: "add",
      newLine: 1,
      content: "export const hello = 'world';",
    });
  });

  it("returns an empty array for blank patches", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("   \n  ")).toEqual([]);
  });

  it("renders AGY-style multi-hunk ReviewFileCard with +N hidden context pills, line comment button, and turn-end Review button", async () => {
    await preloadCmLanguage("apps/desktop/src/components/BranchChip.tsx");
    expect(inferGrammarFromFilePath("apps/desktop/src/components/BranchChip.tsx")).toBe("tsx");

    const patch = [
      "diff --git a/apps/desktop/src/components/BranchChip.tsx b/apps/desktop/src/components/BranchChip.tsx",
      "--- a/apps/desktop/src/components/BranchChip.tsx",
      "+++ b/apps/desktop/src/components/BranchChip.tsx",
      "@@ -1,3 +1,3 @@",
      " import {",
      "   AlertCircle,",
      "   Check,",
      "@@ -215,3 +215,3 @@",
      "   className={cn(",
      "-    oldClass,",
      "+    newClass,",
    ].join("\n");

    const [diff] = parseUnifiedDiff(patch);
    expect(diff?.hunks).toHaveLength(2);

    const cardHtml = renderToStaticMarkup(
      createElement(ReviewFileCard, {
        file: {
          path: "apps/desktop/src/components/BranchChip.tsx",
          status: "modified",
          additions: 1,
          deletions: 1,
        },
        diff,
        expanded: true,
        onAddComment: () => {},
      }),
    );

    expect(cardHtml).toContain("BranchChip.tsx");
    expect(cardHtml).toContain("apps/desktop/src/components");
    // Synchronous Lezer LR highlighting emits syntax classes on frame 0 without async promises
    expect(cardHtml).toContain('class="lz-kw"');
    // Gap between line 3 and line 215 is 211 hidden lines (lines 4..214)
    expect(cardHtml).toMatch(/\+211 (more lines|行未显示)/);

    // ChangedFilesCard hides Review button while streaming and shows it once turn finishes
    const streamingHtml = renderToStaticMarkup(
      createElement(ChangedFilesCard, {
        disclosureId: "files",
        files: ["src/a.ts"],
        toolCalls: [],
        streaming: true,
      }),
    );
    expect(streamingHtml).not.toMatch(/Review|审阅/);

    const finishedHtml = renderToStaticMarkup(
      createElement(ChangedFilesCard, {
        disclosureId: "files",
        files: ["src/a.ts"],
        toolCalls: [],
        streaming: false,
      }),
    );
    expect(finishedHtml).toMatch(/Review|审阅/);

    // Fallback diff synthesis when file was already committed
    const syn = synthesizeDiffFromToolCalls(
      "src/a.ts",
      [
        {
          id: "tc-1",
          name: "edit",
          status: "done",
          input: { path: "src/a.ts", oldText: "const x = 1;", newText: "const x = 2;" },
        },
      ],
      "/repo",
    );
    expect(syn?.additions).toBe(1);
    expect(syn?.deletions).toBe(1);
  });

  it("parses file://#L ranges, inline code file refs, and renders clickable file chips in ToolGroup and MarkdownContent", () => {
    expect(
      parseFileLocation(
        "file:///Users/me/mira/packages/app/src/session-service.ts#L801-L1078",
      ),
    ).toEqual({
      path: "/Users/me/mira/packages/app/src/session-service.ts",
      startLine: 801,
      endLine: 1078,
    });

    expect(parseFileLocation("packages/app/src/rpc-router.ts:42-60")).toEqual({
      path: "packages/app/src/rpc-router.ts",
      startLine: 42,
      endLine: 60,
    });

    // Inline code file detection accepts real files and rejects CSS classes, flags, bare extensions, & properties
    expect(parseInlineCodeFileRef("ChangedFilesCard.tsx")).toEqual({
      path: "ChangedFilesCard.tsx",
    });
    expect(
      parseInlineCodeFileRef("packages/app/src/session-service.ts:624"),
    ).toEqual({
      path: "packages/app/src/session-service.ts",
      startLine: 624,
    });
    expect(parseInlineCodeFileRef(".tsx")).toBeNull();
    expect(parseInlineCodeFileRef("--tone-edit")).toBeNull();
    expect(parseInlineCodeFileRef("console.log")).toBeNull();
    expect(parseInlineCodeFileRef("session.rollback")).toBeNull();

    // Tool file target extraction with line range
    const target = extractToolFileTarget(
      "read",
      {
        path: "/Users/me/mira/packages/app/src/session-service.ts",
        offset: 1,
        limit: 800,
      },
      "/Users/me/mira",
    );
    expect(target).toEqual({
      kind: "read",
      rawPath: "/Users/me/mira/packages/app/src/session-service.ts",
      displayPath: "packages/app/src/session-service.ts",
      baseName: "session-service.ts",
      dirName: "packages/app/src",
      startLine: 1,
      endLine: 800,
    });

    // ToolGroup single-read summary renders clickable file chip with #L1-800
    const tgHtml = renderToStaticMarkup(
      createElement(ToolGroup, {
        tools: [
          {
            id: "t-read-1",
            name: "read",
            input: {
              path: "/Users/me/mira/packages/app/src/session-service.ts",
              offset: 1,
              limit: 800,
            },
            status: "done",
          },
        ],
        cwd: "/Users/me/mira",
      }),
    );
    expect(tgHtml).toContain("session-service.ts");
    expect(tgHtml).toContain("#L1-800");

    // MarkdownContent renders clickable buttons for both file:// links and inline backtick file paths, while leaving `.tsx` as plain code
    const mdHtml = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content:
          "Inspect [session-service.ts](file:///Users/me/mira/packages/app/src/session-service.ts#L801-L1078) and `ChangedFilesCard.tsx` (extension `.tsx`).",
        streaming: false,
      }),
    );
    expect(mdHtml).toContain("ChangedFilesCard.tsx");
    // Two file chip <button> elements (one for file:// link, one for `ChangedFilesCard.tsx`), `.tsx` stays <code>
    const buttonMatches = mdHtml.match(/<button /g) ?? [];
    expect(buttonMatches.length).toBe(2);
    expect(mdHtml).toContain('<code class="font-mono">.tsx</code>');
  });

  it("synchronously highlights code lines with Lezer LR parsers and resolves workspace roots", async () => {
    await Promise.all([
      preloadCmLanguage("src/session-service.ts"),
      preloadCmLanguage("src/App.tsx"),
      preloadCmLanguage("Cargo.rs"),
    ]);
    expect(resolveCmLanguageSupport("src/session-service.ts")).not.toBeNull();
    expect(resolveCmLanguageSupport("src/App.tsx")).not.toBeNull();
    expect(resolveCmLanguageSupport("Cargo.rs")).not.toBeNull();
    expect(resolveCmLanguageSupport("unknown.customext")).toBeNull();

    const sample = [
      'import { memo } from "react";',
      "export function greet(name: string): string {",
      "  // fast incremental parse",
      "  return `hello ${name}`;",
      "}",
    ].join("\n");

    const lines = highlightLinesSyncWithLezer(sample, "src/greet.ts");
    expect(lines).not.toBeNull();
    expect(lines).toHaveLength(5);
    // Reconstructed text per line equals original source exactly
    expect(lines!.map((l) => l.map((s) => s.text).join(""))).toEqual(
      sample.split("\n"),
    );
    expect(lines![0]!.some((s) => s.cls === "lz-kw")).toBe(true);
    expect(lines![2]!.some((s) => s.cls === "lz-cmt")).toBe(true);

    expect(
      normalizeCandidateAgainstRoots(
        "/Users/me/mira/packages/app/src/rpc-router.ts",
        "/Users/me/mira",
      ),
    ).toEqual({
      root: "/Users/me/mira",
      relPath: "packages/app/src/rpc-router.ts",
    });

    // Huge inputs above LEZER_MAX_HIGHLIGHT_CHARS skip synchronous LR parsing to avoid main-thread stalls
    const oversized = "const a = 1;\n".repeat(
      Math.ceil((LEZER_MAX_HIGHLIGHT_CHARS + 64) / 13),
    );
    expect(highlightLinesSyncWithLezer(oversized, "src/huge.ts")).toBeNull();
  });

  it("loads lazy CodeMirror language grammars (such as Java) asynchronously and highlights tokens", async () => {
    const javaSupport = await loadCmLanguageSupportAsync(
      "mall-service/src/main/java/MallStockReleaseRetryApiServiceImpl.java",
    );
    expect(javaSupport).not.toBeNull();

    const sample = [
      "@Service",
      "public class MallStockReleaseRetryApiServiceImpl {",
      '  private final String tag = "retry";',
      "}",
    ].join("\n");
    const lines = highlightLinesSyncWithLezer(
      sample,
      "MallStockReleaseRetryApiServiceImpl.java",
    );
    expect(lines).not.toBeNull();
    expect(lines![1]!.some((s) => s.cls === "lz-kw")).toBe(true);
    expect(lines![2]!.some((s) => s.cls === "lz-str")).toBe(true);
  });

  it("auto-collapses lockfiles, huge files, and excess files while chunking large single-file diffs", () => {
    const smallCollapsed = computeInitialCollapsedFiles([
      { path: "src/a.ts", status: "modified", additions: 10, deletions: 2 },
      { path: "src/b.ts", status: "modified", additions: 20, deletions: 5 },
    ]);
    expect(smallCollapsed.size).toBe(0);

    const largeCollapsed = computeInitialCollapsedFiles([
      { path: "Cargo.lock", status: "modified", additions: 50, deletions: 10 },
      { path: "src/small1.ts", status: "modified", additions: 12, deletions: 3 },
      { path: "src/huge.ts", status: "modified", additions: 900, deletions: 200 },
      { path: "src/small2.ts", status: "modified", additions: 15, deletions: 5 },
      { path: "src/small3.ts", status: "modified", additions: 15, deletions: 5 },
      { path: "src/small4.ts", status: "modified", additions: 15, deletions: 5 },
      { path: "src/small5.ts", status: "modified", additions: 15, deletions: 5 },
      { path: "src/small6.ts", status: "modified", additions: 15, deletions: 5 },
      { path: "src/small7.ts", status: "modified", additions: 15, deletions: 5 },
    ]);
    expect(largeCollapsed.has("Cargo.lock")).toBe(true);
    expect(largeCollapsed.has("src/huge.ts")).toBe(true);
    expect(largeCollapsed.has("src/small1.ts")).toBe(false);
    expect(largeCollapsed.has("src/small7.ts")).toBe(true);

    // Even if every file is huge, keep the first non-generated file expanded
    const allHugeCollapsed = computeInitialCollapsedFiles([
      { path: "bun.lock", status: "modified", additions: 1000, deletions: 0 },
      { path: "src/big.ts", status: "modified", additions: 2000, deletions: 0 },
      { path: "src/big2.ts", status: "modified", additions: 2000, deletions: 0 },
    ]);
    expect(allHugeCollapsed.has("bun.lock")).toBe(true);
    expect(allHugeCollapsed.has("src/big.ts")).toBe(false);
    expect(allHugeCollapsed.has("src/big2.ts")).toBe(true);

    // Large single-file diff only renders INITIAL_VISIBLE_DIFF_LINES initially + Show more button
    const lineCount = INITIAL_VISIBLE_DIFF_LINES + 250;
    const hugeLines = Array.from(
      { length: lineCount },
      (_, idx) => `+const line_${idx + 1} = ${idx + 1};`,
    );
    const hugePatch = [
      "diff --git a/src/big.ts b/src/big.ts",
      "--- /dev/null",
      "+++ b/src/big.ts",
      `@@ -0,0 +1,${lineCount} @@`,
      ...hugeLines,
    ].join("\n");
    const [hugeDiff] = parseUnifiedDiff(hugePatch);
    const html = renderToStaticMarkup(
      createElement(ReviewFileCard, {
        file: {
          path: "src/big.ts",
          status: "added",
          additions: lineCount,
          deletions: 0,
        },
        diff: hugeDiff,
        expanded: true,
      }),
    );
    expect(html).toContain(`line_${INITIAL_VISIBLE_DIFF_LINES}`);
    expect(html).not.toContain(`line_${INITIAL_VISIBLE_DIFF_LINES + 1}`);
    expect(html).toMatch(/250/);

    // Virtualized row builder flattens expanded files with gap/code/card-end rows and keeps collapsed files as 1 header row
    const vRes = buildVirtualReviewRows({
      files: [
        { path: "src/big.ts", status: "added", additions: lineCount, deletions: 0 },
        { path: "src/collapsed.ts", status: "modified", additions: 500, deletions: 10 },
      ],
      resolvedDiffsByPath: new Map([["src/big.ts", hugeDiff]]),
      isFileCollapsed: (p) => p === "src/collapsed.ts",
      highlightedFile: null,
      fileLinesByPath: new Map(),
      gapRevealsByFile: {},
      commentsByFile: new Map(),
      activeDraft: null,
    });
    expect(vRes.fileHeaderIndexByPath.get("src/big.ts")).toBe(0);
    // 1 header + lineCount code lines + 1 card-end => collapsed file starts at lineCount + 2
    expect(vRes.fileHeaderIndexByPath.get("src/collapsed.ts")).toBe(
      lineCount + 2,
    );
    expect(vRes.rows).toHaveLength(lineCount + 3);
    expect(vRes.maxLineChars).toBeGreaterThan(15);

    // Untracked file omitted from git.diff patch shows loading until workspace.readFile resolves, then synthesizes full + added lines
    const untrackedBefore = buildVirtualReviewRows({
      files: [
        { path: "packages/memory-api/package.json", status: "untracked", additions: 2, deletions: 0 },
      ],
      resolvedDiffsByPath: new Map(),
      isFileCollapsed: () => false,
      highlightedFile: null,
      fileLinesByPath: new Map(),
      gapRevealsByFile: {},
      commentsByFile: new Map(),
      activeDraft: null,
    });
    expect(untrackedBefore.rows[1]).toMatchObject({ kind: "empty", loading: true });

    const untrackedAfter = buildVirtualReviewRows({
      files: [
        { path: "packages/memory-api/package.json", status: "untracked", additions: 2, deletions: 0 },
      ],
      resolvedDiffsByPath: new Map(),
      isFileCollapsed: () => false,
      highlightedFile: null,
      fileLinesByPath: new Map([
        ["packages/memory-api/package.json", ["{", '  "name": "@mira/memory-api"', "}"]],
      ]),
      gapRevealsByFile: {},
      commentsByFile: new Map(),
      activeDraft: null,
    });
    expect(
      untrackedAfter.rows.filter((r) => r.kind === "code-line"),
    ).toHaveLength(3);
  });

  it("closes right sidebar on Escape only when no higher-priority overlay, IME, input, or child handler owns it", () => {
    const baseEsc = {
      key: "Escape",
      defaultPrevented: false,
      isComposing: false,
      keyCode: 27,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    };

    // Normal Escape from chat/panel closes inspector
    expect(
      shouldCloseInspectorOnEscape(baseEsc, {
        hasBlockingOverlay: false,
        activeElement: null,
      }),
    ).toBe(true);

    // Yields to IME composition
    expect(
      shouldCloseInspectorOnEscape(
        { ...baseEsc, isComposing: true },
        { hasBlockingOverlay: false, activeElement: null },
      ),
    ).toBe(false);
    expect(
      shouldCloseInspectorOnEscape(
        { ...baseEsc, keyCode: 229 },
        { hasBlockingOverlay: false, activeElement: null },
      ),
    ).toBe(false);

    // Yields to child handler (e.g., Composer @ menu, running turn abort, comment draft)
    expect(
      shouldCloseInspectorOnEscape(
        { ...baseEsc, defaultPrevented: true },
        { hasBlockingOverlay: false, activeElement: null },
      ),
    ).toBe(false);

    // Yields to modals / popovers / menus / CM6 search panel
    expect(
      shouldCloseInspectorOnEscape(baseEsc, {
        hasBlockingOverlay: true,
        activeElement: null,
      }),
    ).toBe(false);

    // Yields while resizing
    expect(
      shouldCloseInspectorOnEscape(baseEsc, {
        isDragging: true,
        hasBlockingOverlay: false,
        activeElement: null,
      }),
    ).toBe(false);

    // Yields to <input> / <select> / contenteditable, but allows idle <textarea> (Composer)
    const fakeInput = { tagName: "INPUT" } as unknown as Element;
    const fakeTextarea = { tagName: "TEXTAREA" } as unknown as Element;
    expect(
      shouldCloseInspectorOnEscape(baseEsc, {
        hasBlockingOverlay: false,
        activeElement: fakeInput,
      }),
    ).toBe(false);
    expect(
      shouldCloseInspectorOnEscape(baseEsc, {
        hasBlockingOverlay: false,
        activeElement: fakeTextarea,
      }),
    ).toBe(true);
  });

  it("preserves full non-Git temporary paths without ellipsis corruption and synthesizes clean non-Git review rows", () => {
    const longMacTmp =
      "/var/folders/ab/cdefghijklmnopqrstuvwxyz0123456789/T/mira-subagent-2313/qa-1.md";
    // Visual helper shortens >68 chars with ellipsis, whereas canonical lookup helper preserves every segment
    expect(shortenWorkspacePath(longMacTmp, "/workspace/repo")).toContain("…");
    expect(toWorkspaceRelativePath(longMacTmp, "/workspace/repo")).toBe(
      longMacTmp,
    );
    expect(
      toWorkspaceRelativePath(
        "/workspace/repo/temp/2313/qa-1.md",
        "/workspace/repo",
      ),
    ).toBe("temp/2313/qa-1.md");

    // synthesizeDiffFromToolCalls skips errored writes, collapses overwritten drafts, and applies subsequent edits
    const synth = synthesizeDiffFromToolCalls(
      longMacTmp,
      [
        {
          id: "tc-err",
          name: "write",
          input: { path: longMacTmp, content: "BROKEN DRAFT\n" },
          status: "error",
        },
        {
          id: "tc-w1",
          name: "write",
          input: { path: longMacTmp, content: "# Draft 1\nstatus: pending\n" },
          status: "done",
        },
        {
          id: "tc-w2",
          name: "write",
          input: { path: longMacTmp, content: "# Final QA\nstatus: pending\n" },
          status: "done",
        },
        {
          id: "tc-e1",
          name: "edit",
          input: {
            path: longMacTmp,
            oldText: "status: pending",
            newText: "status: pass",
          },
          status: "done",
        },
      ],
      "/workspace/repo",
    );
    expect(synth).toBeDefined();
    expect(synth!.additions).toBe(2);
    expect(synth!.lines.map((l) => l.content)).toContain("# Final QA");
    expect(synth!.lines.map((l) => l.content)).toContain("status: pass");
    expect(synth!.lines.map((l) => l.content)).not.toContain("BROKEN DRAFT");
    expect(synth!.lines.map((l) => l.content)).not.toContain("# Draft 1");

    // nonGit session files synthesize full lines when loaded via workspace.readFile even if status is "modified"
    const nonGitRows = buildVirtualReviewRows({
      files: [
        {
          path: "temp/2313/qa-1.md",
          status: "modified",
          additions: 2,
          deletions: 0,
          staged: false,
          unstaged: false,
          nonGit: true,
        },
      ],
      resolvedDiffsByPath: new Map(),
      isFileCollapsed: () => false,
      highlightedFile: "temp/2313/qa-1.md",
      fileLinesByPath: new Map([
        ["temp/2313/qa-1.md", ["# #2313 QA", "Conclusion: pass"]],
      ]),
      gapRevealsByFile: {},
      commentsByFile: new Map(),
      activeDraft: null,
    });
    expect(
      nonGitRows.rows.filter((r) => r.kind === "code-line"),
    ).toHaveLength(2);
  });

  it("collapses sibling diffs when focusing a single file diff in Review", () => {
    const focus = buildSingleFileFocusOverrides("src/b.ts", [
      { path: "packages/app/src/a.ts" },
      { path: "packages/app/src/b.ts" },
      { path: "packages/app/src/c.ts" },
    ]);
    expect(focus.matchedPath).toBe("packages/app/src/b.ts");
    expect(focus.matchedInList).toBe(true);
    expect(focus.overrides).toEqual({
      "packages/app/src/a.ts": true,
      "packages/app/src/b.ts": false,
      "packages/app/src/c.ts": true,
    });
  });
});
