import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkIssuePathOverlap,
  checkPathOverlap,
  parseIssueBodyCandidatePaths,
  parsePathsInput,
} from "../src/paths.ts";

const temps: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: readonly string[]): void {
  execFileSync("git", [...args], {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
}

describe("issue-board path overlap checks", () => {
  it("parses explicit path lists with trimming and deduplication", () => {
    expect(
      parsePathsInput(["src/a.ts, ./docs/", "src/a.ts", "", "lib/**"]),
    ).toEqual(["src/a.ts", "docs", "lib/**"]);
    expect(parsePathsInput(" src/ , packages/app ")).toEqual([
      "src",
      "packages/app",
    ]);
  });

  it("extracts body candidate paths under real top-level directories only", () => {
    const repo = tempDir("mira-paths-body-");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });

    expect(
      parseIssueBodyCandidatePaths(
        "Touch `src/app.ts` and docs/guide.md. Ignore missing/dir/file and README.md.",
        repo,
      ),
    ).toEqual(["src/app.ts", "docs/guide.md"]);
  });

  it("detects overlap with another worktree's uncommitted changes", async () => {
    const root = tempDir("mira-paths-git-");
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "base.ts"), "export const base = 1;\n");
    fs.writeFileSync(path.join(repo, "docs", "base.md"), "base\n");
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);

    const worktree = path.join(root, "feature");
    git(repo, ["worktree", "add", "-b", "feature/work", worktree, "main"]);
    fs.writeFileSync(path.join(worktree, "src", "feature.ts"), "export const x = 1;\n");

    const overlapping = await checkPathOverlap({ prefixes: "src/feature.ts", cwd: repo });
    expect(overlapping.hasOverlap).toBe(true);
    expect(overlapping.conflicts[0]?.source).toBe("worktree");
    expect(overlapping.conflicts[0]?.files).toContain("src/feature.ts");

    const disjoint = await checkPathOverlap({ prefixes: "docs", cwd: repo });
    expect(disjoint.hasOverlap).toBe(false);

    const excluded = await checkPathOverlap({
      prefixes: "src/feature.ts",
      cwd: repo,
      excludeWorktree: worktree,
    });
    expect(excluded.hasOverlap).toBe(false);

    const issueCheck = await checkIssuePathOverlap({
      key: "12",
      cwd: repo,
      body: "Change src/feature.ts to support the new flag.",
    });
    expect(issueCheck.ok).toBe(false);
    if (!issueCheck.ok) {
      expect(issueCheck.code).toBe("path_overlap");
      expect(issueCheck.message).toContain("Worktree");
    }
  });

  it("returns ok for a non-git directory without explicit or body paths", async () => {
    const dir = tempDir("mira-paths-plain-");
    expect(
      await checkIssuePathOverlap({
        key: "1",
        cwd: dir,
        body: "Plain text with src/file.ts but no matching directory.",
      }),
    ).toEqual({ ok: true });
    expect(
      await checkPathOverlap({ prefixes: [], cwd: dir }),
    ).toEqual({ checkedPrefixes: [], hasOverlap: false, conflicts: [] });
  });

  it("filters out single-segment top-level wildcard patterns while keeping specific subpaths", () => {
    const repo = tempDir("mira-paths-wildcard-");
    fs.mkdirSync(path.join(repo, "server"), { recursive: true });
    fs.mkdirSync(path.join(repo, "web"), { recursive: true });
    fs.mkdirSync(path.join(repo, "mobile"), { recursive: true });
    fs.mkdirSync(path.join(repo, "deploy"), { recursive: true });

    const body = [
      "Broad: `server/**`, server/*, server/**/*, server/*/*, server/*.ts, server/**/*.ts, server/**/, web/**, mobile/**",
      "Specific: server/demo-modules/demo-store/src/a.ts, server/demo-modules/**, deploy/k8s/*",
    ].join("\n");

    expect(parseIssueBodyCandidatePaths(body, repo)).toEqual([
      "server/demo-modules/demo-store/src/a.ts",
      "server/demo-modules",
      "deploy/k8s",
    ]);
  });

  it("ignores clean behind worktrees (branch and detached HEAD) and prefers current branch origin ref over origin/main", async () => {
    const root = tempDir("mira-paths-behind-");
    const remote = path.join(root, "remote.git");
    git(root, ["init", "--bare", remote]);

    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, "deploy", "k8s"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "base.ts"), "export const base = 1;\n");
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["remote", "add", "origin", remote]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "main base"]);
    git(repo, ["push", "-u", "origin", "main"]);

    // Create dev branch with extra commit ahead of main
    git(repo, ["checkout", "-b", "dev"]);
    fs.writeFileSync(path.join(repo, "deploy", "k8s", "app.yaml"), "kind: Deployment\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "dev adds k8s"]);
    git(repo, ["push", "-u", "origin", "dev"]);

    // Create stale clean worktrees (branch and detached HEAD) at old dev commit
    const staleBranchWt = path.join(root, "stale-branch");
    git(repo, ["worktree", "add", "-b", "old/release", staleBranchWt, "dev"]);
    const detachedWt = path.join(root, "stale-detached");
    git(repo, ["worktree", "add", "--detach", detachedWt, "dev"]);

    // Advance origin/dev further so both worktrees and main checkout are behind origin/dev
    const updater = path.join(root, "updater");
    git(root, ["clone", "-b", "dev", remote, updater]);
    git(updater, ["config", "user.email", "test@example.com"]);
    git(updater, ["config", "user.name", "Test"]);
    fs.writeFileSync(path.join(updater, "deploy", "k8s", "svc.yaml"), "kind: Service\n");
    git(updater, ["add", "."]);
    git(updater, ["commit", "-m", "dev updates k8s"]);
    git(updater, ["push", "origin", "dev"]);

    git(repo, ["fetch", "origin"]);

    // Even with origin/HEAD pointing to origin/main, dev checkout should pick origin/dev
    // and behind clean worktrees (branch & detached) must NOT report deploy/k8s overlap.
    git(repo, ["remote", "set-head", "origin", "main"]);

    const behindResult = await checkPathOverlap({
      prefixes: "deploy/k8s",
      cwd: repo,
    });
    expect(behindResult.hasOverlap).toBe(false);
    expect(behindResult.conflicts).toEqual([]);

    // Now add a real ahead commit on a feature worktree and verify overlap IS detected.
    const activeWt = path.join(root, "active-feature");
    git(repo, ["worktree", "add", "-b", "feat/k8s-change", activeWt, "origin/dev"]);
    fs.writeFileSync(path.join(activeWt, "deploy", "k8s", "ingress.yaml"), "kind: Ingress\n");
    git(activeWt, ["add", "."]);
    git(activeWt, ["commit", "-m", "feat: add ingress"]);

    const aheadResult = await checkPathOverlap({
      prefixes: "deploy/k8s",
      cwd: repo,
    });
    expect(aheadResult.hasOverlap).toBe(true);
    expect(aheadResult.conflicts).toHaveLength(1);
    expect(aheadResult.conflicts[0]?.label).toContain("[feat/k8s-change]");
    expect(aheadResult.conflicts[0]?.files).toContain("deploy/k8s/ingress.yaml");
  });

  it("does not use a pushed feature worktree upstream as the base ref", async () => {
    const root = tempDir("mira-paths-feat-base-");
    const remote = path.join(root, "remote.git");
    git(root, ["init", "--bare", remote]);

    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, "deploy", "k8s"), { recursive: true });
    fs.writeFileSync(path.join(repo, "deploy", "k8s", "base.yaml"), "kind: ConfigMap\n");
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["remote", "add", "origin", remote]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "main base"]);
    git(repo, ["push", "-u", "origin", "main"]);

    git(repo, ["checkout", "-b", "dev"]);
    fs.writeFileSync(path.join(repo, "deploy", "k8s", "dev.yaml"), "kind: Deployment\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "dev commit"]);
    git(repo, ["push", "-u", "origin", "dev"]);

    // Feature worktree pushed to origin/feat/foo
    const featWt = path.join(root, "feat-foo");
    git(repo, ["worktree", "add", "-b", "feat/foo", featWt, "origin/dev"]);
    fs.writeFileSync(path.join(featWt, "deploy", "k8s", "feat.yaml"), "kind: Service\n");
    git(featWt, ["add", "."]);
    git(featWt, ["commit", "-m", "feat commit"]);
    git(featWt, ["push", "-u", "origin", "feat/foo"]);

    // Another clean worktree sitting behind origin/dev
    const cleanBehindWt = path.join(root, "clean-behind");
    git(repo, ["worktree", "add", "-b", "old/check", cleanBehindWt, "main"]);

    // Calling checkPathOverlap from featWt must NOT pick origin/feat/foo as base
    // (which would falsely make cleanBehindWt look ahead/different or skew base).
    const res = await checkPathOverlap({
      prefixes: "deploy/k8s",
      cwd: featWt,
      excludeWorktree: featWt,
    });
    expect(res.hasOverlap).toBe(false);
    expect(res.conflicts).toEqual([]);
  });
});
