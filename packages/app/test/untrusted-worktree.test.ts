import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitService } from "../src/git-service.ts";
import {
  findUntrustedRepoProblem,
  isUntrustedWorktree,
  locateWorktree,
  markUntrustedWorktree,
} from "../src/untrusted-worktree.ts";

let base: string;
let repo: string;
let worktree: string;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mira-untrusted-wt-")));
  repo = path.join(base, "repo");
  worktree = path.join(base, "wt");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  git(repo, "worktree", "add", "-b", "task", worktree);
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("worktrees of untrusted sessions", () => {
  it("marks only linked worktrees, outside the files the session can write", () => {
    expect(isUntrustedWorktree(worktree)).toBe(false);
    markUntrustedWorktree(worktree);
    expect(isUntrustedWorktree(worktree)).toBe(true);
    expect(git(worktree, "status", "--porcelain")).toBe("");
    expect(isUntrustedWorktree(repo)).toBe(false);
    expect(() => markUntrustedWorktree(repo)).toThrow();
  });

  it("does not follow a .git file that points at a directory made by the session", () => {
    const fake = path.join(worktree, "nested");
    fs.mkdirSync(path.join(fake, "gitdir"), { recursive: true });
    fs.writeFileSync(path.join(fake, "gitdir", "commondir"), "../../../repo/.git\n");
    fs.writeFileSync(path.join(fake, ".git"), "gitdir: gitdir\n");
    expect(locateWorktree(fake).kind).toBe("main");
  });

  it("keeps Core's git from running hooks, fsmonitor and filters once marked", async () => {
    const marker = path.join(base, "ran");
    const program = path.join(base, "program.sh");
    fs.writeFileSync(program, `#!/bin/sh\necho "$0" >>'${marker}'\n`, {
      mode: 0o755,
    });
    for (const hook of ["post-index-change", "pre-commit", "reference-transaction"]) {
      fs.copyFileSync(program, path.join(repo, ".git", "hooks", hook));
    }
    git(repo, "config", "core.fsmonitor", program);
    git(repo, "config", "filter.x.clean", program);
    git(repo, "config", "diff.x.textconv", program);
    fs.writeFileSync(path.join(worktree, ".gitattributes"), "* filter=x diff=x\n");

    const service = new GitService();
    const useGit = async (content: string) => {
      fs.rmSync(marker, { force: true });
      fs.writeFileSync(path.join(worktree, "a.txt"), content);
      await service.status(worktree);
      await service.diff(worktree);
      await service.stage(worktree, ["a.txt"]);
      return fs.existsSync(marker);
    };
    expect(await useGit("two\n")).toBe(true);
    markUntrustedWorktree(worktree);
    expect(await useGit("three\n")).toBe(false);
    expect((await service.status(worktree)).isRepo).toBe(true);
  });
});

describe("repositories offered to untrusted sessions", () => {
  it.each([
    ["remote.o.url", `https://user:${"FAKE"}@example.com/x.git`, "credentials"],
    ["remote.o.url", "https://FAKETOKEN@example.com/x.git", "credentials"],
    ["http.extraheader", "Authorization: Basic FAKE", "credentials"],
    ["credential.helper", "!f() { echo password=FAKE; }; f", "credentials"],
    ["diff.external", "/usr/bin/true", "program"],
    ["core.sshCommand", "./tools/ssh", "program"],
    ["gpg.program", "tools/gpg", "program"],
    ["credential.helper", "!tools/helper", "program"],
  ])("are refused for %s = %s", async (key, value, problem) => {
    git(repo, "config", key, value);
    expect(await findUntrustedRepoProblem(worktree)).toBe(problem);
  });

  it("are refused for credentials in an included file or the worktree's own config", async () => {
    const included = path.join(base, "included");
    git(repo, "config", "--file", included, "http.extraheader", "Authorization: Basic FAKE");
    git(repo, "config", "include.path", included);
    expect(await findUntrustedRepoProblem(worktree)).toBe("credentials");

    git(repo, "config", "--unset", "include.path");
    expect(await findUntrustedRepoProblem(worktree)).toBeUndefined();
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(worktree, "config", "--worktree", "http.extraheader", "Authorization: Basic FAKE");
    expect(await findUntrustedRepoProblem(worktree)).toBe("credentials");
  });

  it("are accepted with ordinary remotes and installed helpers", async () => {
    for (const [key, value] of [
      ["remote.o.url", "https://example.com/x.git"],
      ["remote.s.url", "git@example.com:x/y.git"],
      ["credential.helper", "osxkeychain"],
      ["credential.https://example.com.helper", "!/opt/homebrew/bin/gh auth git-credential"],
      ["core.sshCommand", "ssh -i ~/.keys/id"],
    ] as const) {
      git(repo, "config", key, value);
    }
    expect(await findUntrustedRepoProblem(worktree)).toBeUndefined();
  });
});
