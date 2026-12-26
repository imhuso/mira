import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitService } from "../src/index.ts";

const tempDirs: string[] = [];
const git = new GitService();

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-git-log-"));
  tempDirs.push(dir);
  return dir;
}

function run(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function initRepo(): string {
  const dir = makeDir();
  run(dir, "init", "-b", "main");
  run(dir, "config", "user.email", "test@example.com");
  run(dir, "config", "user.name", "Test User");
  run(dir, "config", "commit.gpgsign", "false");
  return dir;
}

function commit(dir: string, files: Record<string, string>, ...message: string[]): string {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  run(dir, "add", "-A");
  run(dir, "commit", "--allow-empty", ...message.flatMap((m) => ["-m", m]));
  return run(dir, "rev-parse", "HEAD");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("GitService.log", () => {
  it("pages newest first and reports whether more commits exist", async () => {
    const dir = initRepo();
    const first = commit(dir, {}, "one");
    const second = commit(dir, {}, "two", "body line 1\nbody line 2");
    const third = commit(dir, {}, "three");

    const page = await git.log(dir, { limit: 2, skip: 0 });
    expect(page.commits.map((c) => c.hash)).toEqual([third, second]);
    expect(page.hasMore).toBe(true);
    expect(page.commits[1]).toMatchObject({
      authorName: "Test User",
      subject: "two",
      body: "body line 1\nbody line 2",
      parents: [first],
    });
    expect(second.startsWith(page.commits[1]!.shortHash)).toBe(true);
    expect(Number.isNaN(Date.parse(page.commits[1]!.date))).toBe(false);

    const last = await git.log(dir, { limit: 2, skip: 2 });
    expect(last.commits.map((c) => [c.hash, c.parents])).toEqual([[first, []]]);
    expect(last.hasMore).toBe(false);

    const fromRef = await git.log(dir, { ref: "HEAD~1", limit: 5, skip: 0 });
    expect(fromRef.commits.map((c) => c.hash)).toEqual([second, first]);
  });

  it("handles empty repositories, non-repositories and bad refs", async () => {
    const empty = initRepo();
    expect(await git.log(empty, { limit: 30, skip: 0 })).toEqual({
      isRepo: true,
      commits: [],
      hasMore: false,
    });
    const plain = makeDir();
    expect((await git.log(plain, { limit: 30, skip: 0 })).isRepo).toBe(false);
    expect((await git.show(plain, { hash: "abcd1234" })).isRepo).toBe(false);

    commit(empty, {}, "one");
    await expect(git.log(empty, { ref: "--all", limit: 1, skip: 0 })).rejects.toThrow("Invalid ref");
    await expect(git.log(empty, { ref: "missing", limit: 1, skip: 0 })).rejects.toThrow();
    await expect(git.show(empty, { hash: "--all" })).rejects.toThrow("Invalid commit hash");
  });
});

describe("GitService.show", () => {
  it("lists a root commit with binary and non-ASCII files", async () => {
    const dir = initRepo();
    const hash = commit(dir, { "文档/说明.txt": "甲\n乙\n", "blob.bin": "a\0b" }, "root");

    const shown = await git.show(dir, { hash: hash.slice(0, 10), path: "文档/说明.txt" });
    expect(shown.commit?.hash).toBe(hash);
    expect(shown.files).toEqual([
      { path: "blob.bin", status: "added", additions: 0, deletions: 0, binary: true },
      { path: "文档/说明.txt", status: "added", additions: 2, deletions: 0, binary: false },
    ]);
    expect(shown.patch).toContain("+++ b/文档/说明.txt");
    expect(shown.patch).toContain("+乙");
    expect(shown.patch).not.toContain("blob.bin");
  });

  it("reports renames and returns their diff from a subdirectory", async () => {
    const dir = initRepo();
    const content = "1\n2\n3\n4\n5\n6\n";
    commit(dir, { "src/old.txt": content }, "base");
    fs.rmSync(path.join(dir, "src/old.txt"));
    const hash = commit(dir, { "src/new.txt": `${content}7\n` }, "rename");

    const shown = await git.show(path.join(dir, "src"), { hash, path: "src/new.txt" });
    expect(shown.files).toEqual([
      {
        path: "src/new.txt",
        oldPath: "src/old.txt",
        status: "renamed",
        additions: 1,
        deletions: 0,
        binary: false,
      },
    ]);
    expect(shown.patch).toContain("rename from src/old.txt");
    expect(shown.patch).toContain("+7");
  });

  it("treats paths literally", async () => {
    const dir = initRepo();
    const hash = commit(dir, { "[a].txt": "bracket\n", "a.txt": "plain\n" }, "root");

    const shown = await git.show(dir, { hash, path: "[a].txt" });
    expect(shown.patch).toContain("+bracket");
    expect(shown.patch).not.toContain("+plain");
    expect((await git.show(dir, { hash, path: "*.txt" })).patch).toBe("");
  });

  it("compares a merge commit with its first parent", async () => {
    const dir = initRepo();
    commit(dir, { "base.txt": "base\n" }, "base");
    run(dir, "checkout", "-b", "side");
    const side = commit(dir, { "side.txt": "side\n" }, "side");
    run(dir, "checkout", "main");
    const main = commit(dir, { "main.txt": "main\n" }, "main");
    run(dir, "merge", "--no-ff", "-m", "merge", "side");
    const hash = run(dir, "rev-parse", "HEAD");

    const shown = await git.show(dir, { hash });
    expect(shown.commit?.parents).toEqual([main, side]);
    expect(shown.files.map((f) => [f.path, f.status])).toEqual([["side.txt", "added"]]);
    expect(shown.patch).toBe("");
  });
});
