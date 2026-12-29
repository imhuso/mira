// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { MarkdownContent } from "../src/components/MarkdownContent.tsx";
import { WorkspaceFileViewer } from "../src/components/WorkspaceFileViewer.tsx";
import type { OpenFileRequest } from "../src/lib/diff-parser.ts";

const files = vi.hoisted(() => ({ content: "" }));

vi.mock("../src/lib/diff-parser.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/diff-parser.ts")>()),
  getCachedResolvedWorkspaceFile: (path: string) => ({
    resolvedPath: path,
    result: { exists: true, binary: false, content: files.content },
  }),
  resolveAndFetchWorkspaceFile: async (path: string) => ({
    resolvedPath: path,
    result: { exists: true, binary: false, content: files.content },
  }),
}));

const lines = (count: number) =>
  Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n");

const viewer = (target: OpenFileRequest) => <WorkspaceFileViewer target={target} cwd="/repo" />;

const activeText = () =>
  [...document.querySelectorAll(".cm-mira-target-line-active")].map((el) => el.textContent);
const pulseClass = () =>
  /cm-mira-target-pulse-[ab]/.exec(
    document.querySelector(".cm-mira-target-line-active")?.className ?? "",
  )?.[0];

const RANGES = [
  { start: 3, end: 4 },
  { start: 20, end: 20 },
];

describe("WorkspaceFileViewer line targets", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    files.content = lines(40);
    // jsdom has no layout; CodeMirror measures text through ranges.
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => new DOMRect();
  });
  afterEach(cleanup);

  it("highlights every range and steps through them with buttons and keys", async () => {
    render(viewer({ path: "a.txt", startLine: 3, endLine: 4, ranges: RANGES, activeRangeIndex: 0 }));
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(activeText()).toEqual(["line 3", "line 4"]);
    expect(document.querySelectorAll(".cm-line.cm-mira-target-line")).toHaveLength(3);

    fireEvent.click(screen.getByLabelText("Next reference"));
    await waitFor(() => expect(activeText()).toEqual(["line 20"]));
    expect(screen.getByText("2/2")).toBeTruthy();

    fireEvent.keyDown(window, { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(activeText()).toEqual(["line 3", "line 4"]));
  });

  it("restarts the pulse when the same reference is clicked again", async () => {
    const target = { path: "a.txt", startLine: 20 };
    const { rerender } = render(viewer({ ...target, nonce: 1 }));
    const first = pulseClass();
    expect(first).toBeTruthy();
    rerender(viewer({ ...target, nonce: 2 }));
    await waitFor(() => expect(pulseClass()).toBeTruthy());
    expect(pulseClass()).not.toBe(first);
  });

  it("collapses unrelated lines and expands them on click", () => {
    render(viewer({ path: "a.txt", startLine: 20 }));
    fireEvent.click(screen.getByText("Only relevant sections"));
    expect(screen.getByText("+14 lines")).toBeTruthy();
    expect(screen.getByText("+15 lines")).toBeTruthy();
    fireEvent.click(screen.getByText("+14 lines"));
    expect(screen.queryByText("+14 lines")).toBeNull();
    fireEvent.click(screen.getByText("Only relevant sections"));
    expect(screen.queryByText("+15 lines")).toBeNull();
  });

  it("keeps sections collapsed when a refresh changes text but not the line count", async () => {
    render(viewer({ path: "a.txt", startLine: 20 }));
    fireEvent.click(screen.getByText("Only relevant sections"));
    files.content = files.content.replace("line 20", "changed");
    fireEvent.click(screen.getByLabelText("Refresh git diff"));
    await waitFor(() => expect(activeText()).toEqual(["changed"]));
    expect(screen.getByText("+14 lines")).toBeTruthy();
  });

  it("says so when the line no longer exists", () => {
    render(viewer({ path: "a.txt", startLine: 99 }));
    expect(screen.getByRole("status").textContent).toContain("line 99 is out of range");
    expect(activeText()).toEqual([]);
  });

  it.each(["a.md", "a.markdown", "a.mdx", "a.svg", "a.html"])(
    "opens %s as source for a line target, also in an open tab",
    async (path) => {
      files.content = path.endsWith(".svg")
        ? '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'
        : "# title\n\ntext";
      const { rerender, unmount } = render(viewer({ path }));
      expect(document.querySelector(".cm-editor")).toBeNull();
      rerender(viewer({ path, startLine: 1, nonce: 1 }));
      await waitFor(() => expect(document.querySelector(".cm-editor")).toBeTruthy());
      unmount();

      render(viewer({ path, startLine: 1 }));
      expect(document.querySelector(".cm-editor")).toBeTruthy();
    },
  );
});

describe("file chips in a message", () => {
  afterEach(cleanup);

  it("send every range of the file, across <details> blocks", () => {
    const onOpenFile = vi.fn();
    render(
      <MarkdownContent
        cwd="/repo"
        onOpenFile={onOpenFile}
        content={
          "见 `src/a.ts:30`\n\n<details open>\n<summary>more</summary>\n\n`src/a.ts:10-12`\n\n</details>"
        }
      />,
    );
    for (const chip of document.querySelectorAll(".mira-file-chip")) fireEvent.click(chip);
    const ranges = [
      { start: 10, end: 12 },
      { start: 30, end: 30 },
    ];
    expect(onOpenFile.mock.calls.map(([req]) => req)).toEqual([
      { path: "src/a.ts", startLine: 30, ranges, activeRangeIndex: 1 },
      { path: "src/a.ts", startLine: 10, endLine: 12, ranges, activeRangeIndex: 0 },
    ]);
  });
});
