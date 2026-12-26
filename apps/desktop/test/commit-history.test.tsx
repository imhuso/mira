// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommitHistoryView } from "../src/components/inspector/CommitHistoryView.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import type { GitCommitFileEntry, GitCommitInfo } from "../src/lib/git-history.ts";
import * as sessionStore from "../src/store/session-store.ts";

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

interface Query {
  readonly name: string;
  readonly params: { cwd: string; limit?: number; skip?: number; hash?: string; path?: string };
}

function mockCore(handler: (query: Query) => unknown) {
  const queries: Query[] = [];
  vi.spyOn(sessionStore, "getCoreClient").mockReturnValue({
    query: async (query: Query) => {
      queries.push(query);
      return handler(query);
    },
  } as never);
  return queries;
}

function commit(hash: string, subject: string): GitCommitInfo {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    authorName: "Ada",
    date: "2026-01-02T03:04:05Z",
    subject,
    body: "",
    parents: [],
  };
}

function entry(path: string): GitCommitFileEntry {
  return { path, status: "modified", additions: 1, deletions: 1, binary: false };
}

/** `Promise.withResolvers` is not in this project's TS lib target. */
function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function view(cwd: string, refreshSeq = 0) {
  return (
    <TooltipProvider>
      <CommitHistoryView cwd={cwd} active refreshSeq={refreshSeq} />
    </TooltipProvider>
  );
}

const click = (selector: string) =>
  act(async () => {
    fireEvent.click(document.querySelector(selector)!);
  });

describe("commit history", () => {
  it("loads further pages after the commits already shown and drops repeated rows", async () => {
    const firstPage = Array.from({ length: 30 }, (_, i) =>
      commit(`aaaaaa${i + 10}`, `commit ${i}`),
    );
    const queries = mockCore(({ params }) =>
      params.skip === 0
        ? { isRepo: true, commits: firstPage, hasMore: true }
        : { isRepo: true, commits: [firstPage[29], commit("bbbbbbb2", "older")], hasMore: false },
    );
    render(view("/repo"));
    await screen.findByText("commit 0");
    await click("[data-testid='history-load-more']");

    expect(queries.at(-1)?.params.skip).toBe(30);
    expect(screen.getAllByText("commit 29")).toHaveLength(1);
    expect(screen.getByText("older")).toBeTruthy();
    expect(document.querySelector("[data-testid='history-load-more']")).toBeNull();
  });

  it("ignores a list that arrives after switching project", async () => {
    const old = deferred();
    mockCore(({ params }) =>
      params.cwd === "/old"
        ? old.promise
        : { isRepo: true, commits: [commit("bbbbbbb2", "new project")], hasMore: false },
    );
    const { rerender } = render(view("/old"));
    rerender(view("/new"));
    await screen.findByText("new project");
    await act(async () => {
      old.resolve({ isRepo: true, commits: [commit("aaaaaaa1", "old project")], hasMore: false });
    });

    expect(screen.queryByText("old project")).toBeNull();
    expect(screen.getByText("new project")).toBeTruthy();
  });

  it("opens a commit and a file, ignoring the diff of a file that was left", async () => {
    const slow = deferred();
    const files = [entry("slow.txt"), entry("fast.txt")];
    const shown = (patch: string) => ({ isRepo: true, files, patch });
    const patch = (name: string, line: string) =>
      `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-before\n+${line}\n`;
    mockCore(({ name, params }) => {
      if (name === "git.log") {
        return { isRepo: true, commits: [commit("aaaaaaa1", "change")], hasMore: false };
      }
      if (!params.path) return shown("");
      if (params.path === "slow.txt") return slow.promise;
      return shown(patch("fast.txt", "fastline"));
    });
    render(view("/repo"));
    await screen.findByText("change");
    await click("[data-commit='aaaaaaa1']");
    await click("[data-file='slow.txt']");
    await click("[aria-label='Back to modified files']");
    await click("[data-file='fast.txt']");
    await act(async () => slow.resolve(shown(patch("slow.txt", "slowline"))));

    expect(document.body.textContent).toContain("fastline");
    expect(document.body.textContent).not.toContain("slowline");
  });

  it("says when a diff is too large to show", async () => {
    mockCore(({ name }) =>
      name === "git.log"
        ? { isRepo: true, commits: [commit("aaaaaaa1", "change")], hasMore: false }
        : { isRepo: true, files: [entry("big.txt")], patch: "" },
    );
    render(view("/repo"));
    await screen.findByText("change");
    await click("[data-commit='aaaaaaa1']");
    await click("[data-file='big.txt']");

    expect(screen.getByText("This diff is too large to show")).toBeTruthy();
  });

  it("shows the empty state, then picks up commits on the next git refresh", async () => {
    let commits: GitCommitInfo[] = [];
    mockCore(() => ({ isRepo: true, commits, hasMore: false }));
    const { rerender } = render(view("/repo"));
    await screen.findByText("No commits yet");

    commits = [commit("aaaaaaa1", "initial")];
    rerender(view("/repo", 1));
    await screen.findByText("initial");
  });
});
