import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyReflogEntry,
  extractShellCommandInput,
  listAuthoredCommitsSinceBaselineSync,
  matchReflogEntryToPending,
  parseGitCommitCommand,
  readGitHeadShaSync,
  readGitReflogSnapshotSync,
  sliceNewReflogEntries,
  type PendingGitCommitObservation,
} from "../src/commit-attribution.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makePending(
  overrides: Partial<PendingGitCommitObservation> & {
    key: string;
    actor: string;
    cmdText: string;
  },
): PendingGitCommitObservation {
  const parsed = parseGitCommitCommand("run_command", overrides.cmdText)!;
  return {
    sessionId: overrides.sessionId ?? overrides.key,
    rootSessionId: overrides.rootSessionId ?? "root",
    role: overrides.role ?? "coder",
    isReadOnlyOrVerifier: overrides.isReadOnlyOrVerifier ?? false,
    dir: overrides.dir ?? "/tmp/repo",
    gitDir: overrides.gitDir ?? "/tmp/repo/.git",
    beforeHead: overrides.beforeHead,
    beforeReflogLength: overrides.beforeReflogLength ?? 1,
    parsed,
    startedAt: overrides.startedAt ?? Date.now(),
    lastPolledAt: overrides.lastPolledAt ?? Date.now(),
    pollCount: overrides.pollCount ?? 0,
    matchedCommitCount: overrides.matchedCommitCount ?? 0,
    ...overrides,
  };
}

describe("commit-attribution helpers", () => {
  it("extracts shell command text and explicit cwd for bash, eval, and agy run_command", () => {
    expect(extractShellCommandInput("bash", { command: "git status" })).toEqual({
      cmdText: "git status",
    });
    expect(extractShellCommandInput("eval", { code: "git commit -m hi" })).toEqual({
      cmdText: "git commit -m hi",
    });
    expect(
      extractShellCommandInput("run_command", {
        CommandLine: 'git commit -m "fix: gate"',
        Cwd: "/work/repo",
      }),
    ).toEqual({
      cmdText: 'git commit -m "fix: gate"',
      explicitCwd: "/work/repo",
    });
    expect(extractShellCommandInput("read_file", { Path: "/tmp/a" })).toBeUndefined();
  });

  it("parses git commit mutations including heredoc messages while ignoring read-only git commands", () => {
    expect(parseGitCommitCommand("run_command", 'git log --grep="commit" -n 5')).toBeUndefined();
    expect(parseGitCommitCommand("run_command", "git status && git diff")).toBeUndefined();

    const simple = parseGitCommitCommand("run_command", 'git -C "/tmp/my repo" commit -am "fix: invoice gate"');
    expect(simple?.kinds.has("commit")).toBe(true);
    expect(simple?.kinds.has("amend")).toBe(false);
    expect(simple?.messageHints).toEqual(["fix: invoice gate"]);
    expect(simple?.hasUnresolvedMessage).toBe(false);

    const amend = parseGitCommitCommand("run_command", 'git commit --amend -m "fix: amended"');
    expect(amend?.kinds.has("amend")).toBe(true);
    expect(amend?.messageHints).toEqual(["fix: amended"]);

    const heredoc = parseGitCommitCommand(
      "run_command",
      'git commit -m "$(cat <<\'EOF\'\nfix: gate threshold\n\ndetails\nEOF\n)"',
    );
    expect(heredoc?.kinds.has("commit")).toBe(true);
    expect(heredoc?.messageHints).toEqual(["fix: gate threshold"]);
  });

  it("classifies reflog actions accurately across commit, merge, fast-forward, and rebase", () => {
    expect(classifyReflogEntry("commit: feat: x", ["aaa"]).isAuthored).toBe(true);
    expect(classifyReflogEntry("commit (amend): feat: x", ["aaa"]).matchedKinds.has("amend")).toBe(true);
    expect(classifyReflogEntry("commit (merge): Merge branch 'dev'", ["aaa", "bbb"]).isAuthored).toBe(true);
    expect(classifyReflogEntry("merge origin/dev: Merge made by the 'ort' strategy.", ["aaa", "bbb"]).isAuthored).toBe(true);
    expect(classifyReflogEntry("merge origin/dev: Fast-forward", ["aaa"]).isAuthored).toBe(false);
    expect(classifyReflogEntry("pull origin dev: Fast-forward", ["aaa"]).isAuthored).toBe(false);
    expect(classifyReflogEntry("rebase (start): checkout origin/dev", ["aaa"]).isAuthored).toBe(false);
    expect(classifyReflogEntry("rebase (finish): returning to refs/heads/feat", ["aaa"]).isAuthored).toBe(false);
    expect(classifyReflogEntry("rebase (pick): feat: my commit", ["aaa"]).isAuthored).toBe(true);
    expect(classifyReflogEntry("rebase (continue): feat: conflict resolved", ["aaa"]).isAuthored).toBe(true);
  });

  it("distinguishes overlapping commits by message hint, role writability, and reports ambiguous writable overlaps", () => {
    const entryA = {
      index: 0,
      sha: "1111111111111111111111111111111111111111",
      parents: ["0000000000000000000000000000000000000000"],
      committerTime: 100,
      subject: "fix: alpha",
      action: "commit: fix: alpha",
      isAuthored: true,
      matchedKinds: new Set(["commit", "draft"] as const),
    };
    const pendingA = makePending({
      key: "a",
      actor: "编码-A",
      cmdText: 'git commit -m "fix: alpha"',
    });
    const pendingB = makePending({
      key: "b",
      actor: "编码-B",
      cmdText: 'git commit -m "fix: beta"',
    });
    expect(matchReflogEntryToPending(entryA, [pendingA, pendingB])).toEqual({
      status: "matched",
      candidate: pendingA,
    });

    const pendingDynCoder = makePending({
      key: "coder",
      actor: "编码-1",
      role: "coder",
      isReadOnlyOrVerifier: false,
      cmdText: "git commit -F /tmp/msg.txt",
    });
    const pendingDynQa = makePending({
      key: "qa",
      actor: "质检-1",
      role: "qa",
      isReadOnlyOrVerifier: true,
      cmdText: "git commit -F /tmp/msg.txt",
    });
    expect(matchReflogEntryToPending(entryA, [pendingDynCoder, pendingDynQa])).toEqual({
      status: "matched",
      candidate: pendingDynCoder,
    });

    const pendingDynCoder2 = makePending({
      key: "coder2",
      actor: "编码-2",
      role: "coder",
      isReadOnlyOrVerifier: false,
      cmdText: "git commit -F /tmp/msg2.txt",
    });
    expect(matchReflogEntryToPending(entryA, [pendingDynCoder, pendingDynCoder2]).status).toBe(
      "ambiguous",
    );
  });

  it("excludes upstream commits on normal merge, fast-forward pull, and keeps own commit+push and rewritten rebase commits", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-commit-attr-"));
    try {
      const remote = path.join(tmp, "remote.git");
      const w1 = path.join(tmp, "w1");
      const w2 = path.join(tmp, "w2");
      execFileSync("git", ["init", "--bare", remote], { stdio: "ignore" });
      execFileSync("git", ["init", w1], { stdio: "ignore" });
      git(w1, "config", "user.name", "Local");
      git(w1, "config", "user.email", "local@example.com");
      git(w1, "checkout", "-b", "dev");
      fs.writeFileSync(path.join(w1, "base.txt"), "base\n");
      git(w1, "add", ".");
      git(w1, "commit", "-m", "init");
      git(w1, "remote", "add", "origin", remote);
      git(w1, "push", "-u", "origin", "dev");

      execFileSync("git", ["clone", remote, w2], { stdio: "ignore" });
      git(w2, "config", "user.name", "Upstream");
      git(w2, "config", "user.email", "upstream@example.com");
      git(w2, "checkout", "dev");

      // 1) Fast-forward pull: upstream commit MUST be excluded
      fs.writeFileSync(path.join(w2, "up1.txt"), "up1\n");
      git(w2, "add", ".");
      git(w2, "commit", "-m", "upstream ff 1");
      const upFfSha = git(w2, "rev-parse", "HEAD");
      git(w2, "push", "origin", "dev");

      const beforeFf = readGitHeadShaSync(w1)!;
      git(w1, "pull", "origin", "dev");
      const afterFf = readGitHeadShaSync(w1)!;
      expect(afterFf).toBe(upFfSha);
      expect(listAuthoredCommitsSinceBaselineSync(w1, beforeFf, afterFf)).toEqual([]);

      // 2) Commit immediately followed by push MUST still be kept
      const beforeLocalPush = readGitHeadShaSync(w1)!;
      const snapBeforePush = readGitReflogSnapshotSync(w1)!;
      fs.writeFileSync(path.join(w1, "own1.txt"), "own1\n");
      git(w1, "add", ".");
      git(w1, "commit", "-m", "own commit then push");
      const ownPushSha = git(w1, "rev-parse", "HEAD");
      git(w1, "push", "origin", "dev");
      const snapAfterPush = readGitReflogSnapshotSync(w1)!;
      const newAfterPush = sliceNewReflogEntries(snapAfterPush, {
        beforeReflogLength: snapBeforePush.totalCount,
        beforeReflogHead: {
          sha: snapBeforePush.entries[0]!.sha,
          action: snapBeforePush.entries[0]!.action,
        },
      });
      expect(newAfterPush.filter((e) => e.isAuthored).map((e) => e.sha)).toEqual([ownPushSha]);
      expect(listAuthoredCommitsSinceBaselineSync(w1, beforeLocalPush, ownPushSha)).toEqual([
        ownPushSha,
      ]);

      // 3) Normal merge with upstream commit: upstream excluded, merge commit itself included
      git(w2, "pull", "origin", "dev");
      fs.writeFileSync(path.join(w2, "up2.txt"), "up2\n");
      git(w2, "add", ".");
      git(w2, "commit", "-m", "upstream merge 2");
      const upMergeSha = git(w2, "rev-parse", "HEAD");
      git(w2, "push", "origin", "dev");

      fs.writeFileSync(path.join(w1, "own2.txt"), "own2\n");
      git(w1, "add", ".");
      git(w1, "commit", "-m", "local before merge");
      const localBeforeMergeSha = git(w1, "rev-parse", "HEAD");
      git(w1, "fetch", "origin");
      git(w1, "merge", "--no-edit", "origin/dev");
      const mergeSha = git(w1, "rev-parse", "HEAD");

      const authoredAfterMerge = listAuthoredCommitsSinceBaselineSync(
        w1,
        beforeLocalPush,
        mergeSha,
      );
      expect(authoredAfterMerge).toContain(ownPushSha);
      expect(authoredAfterMerge).toContain(localBeforeMergeSha);
      expect(authoredAfterMerge).toContain(mergeSha);
      expect(authoredAfterMerge).not.toContain(upMergeSha);

      // 4) Rebase onto upstream: upstream commit excluded, rewritten own commit included
      git(w1, "push", "origin", "dev");
      git(w2, "pull", "origin", "dev");
      fs.writeFileSync(path.join(w2, "up3.txt"), "up3\n");
      git(w2, "add", ".");
      git(w2, "commit", "-m", "upstream rebase 3");
      const upRebaseSha = git(w2, "rev-parse", "HEAD");
      git(w2, "push", "origin", "dev");

      const beforeRebase = readGitHeadShaSync(w1)!;
      fs.writeFileSync(path.join(w1, "own3.txt"), "own3\n");
      git(w1, "add", ".");
      git(w1, "commit", "-m", "own before rebase");
      const ownBeforeRebaseSha = git(w1, "rev-parse", "HEAD");
      git(w1, "fetch", "origin");
      git(w1, "rebase", "origin/dev");
      const afterRebase = readGitHeadShaSync(w1)!;

      const authoredAfterRebase = listAuthoredCommitsSinceBaselineSync(
        w1,
        beforeRebase,
        afterRebase,
      );
      expect(authoredAfterRebase).toEqual([ownBeforeRebaseSha, afterRebase]);
      expect(authoredAfterRebase).not.toContain(upRebaseSha);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
