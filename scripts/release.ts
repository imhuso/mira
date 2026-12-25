#!/usr/bin/env bun
/**
 * One-command release (`bun run release [patch|minor|major] [--beta] [--yes]`):
 * 1. Lists what `origin/main` contains since the last release and the next version.
 * 2. Asks the maintainer to confirm (`--yes` when already approved in chat).
 * 3. In a throwaway detached worktree on `origin/main`: bumps the version (manifests + locks),
 *    commits `chore: release vX.Y.Z`, and runs `release-local.ts --yes`, which builds, installs,
 *    upgrades Core, then pushes the commit to `main` and the tag atomically.
 * 4. Creates the GitHub Release (a prerelease for `--beta`) with the change list as notes; the tag also starts
 *    `.github/workflows/release.yml`, which attaches the downloadable build.
 * Nothing reaches `origin` unless the build and install succeeded.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseReleaseArgs, previousReleaseTag, releaseNotes } from "./release-plan.ts";
import { bumpVersion, readVersion } from "./version.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");

function git(args: readonly string[], cwd = repoRoot): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function main(argv: readonly string[]): void {
  const { kind, beta, yes } = parseReleaseArgs(argv);
  git(["fetch", "--quiet", "--tags", "origin", "main"]);
  // Undefined before the first release: the change list then covers the whole history.
  const last = previousReleaseTag(git(["tag", "--list", "v*", "--merged", "origin/main"]).split("\n"), beta);
  const subjects = git(["log", "--first-parent", "--format=%s", last ? `${last}..origin/main` : "origin/main"])
    .split("\n")
    .filter(Boolean);
  if (subjects.length === 0) {
    console.log(`[release] origin/main has nothing new since ${last}; nothing to release.`);
    return;
  }
  const miraHome = process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  const miraTmpDir = path.join(miraHome, "tmp");
  fs.mkdirSync(miraTmpDir, { recursive: true });
  const worktree = fs.mkdtempSync(path.join(miraTmpDir, "mira-release-"));
  git(["worktree", "add", "--quiet", "--detach", worktree, "origin/main"]);
  try {
    const next = bumpVersion(readVersion(worktree), kind, beta);
    const tag = `v${next}`;
    const notes = releaseNotes(subjects);
    console.log(`[release] ${last || "first release"} -> ${tag} (${subjects.length} changes)\n${notes}\n`);
    if (!yes && prompt(`Release ${tag}? [y/N]`)?.trim().toLowerCase() !== "y") {
      throw new Error("Release not confirmed by maintainer");
    }
    const run = (args: readonly string[], env?: Record<string, string>) =>
      execFileSync("bun", args, { cwd: worktree, stdio: "inherit", env: { ...process.env, ...env } });
    run(["scripts/version.ts", "bump", kind, ...(beta ? ["--beta"] : [])]);
    // Frozen install proves the bump kept bun.lock in sync (a stale lock broke v0.0.10).
    run(["install", "--frozen-lockfile"]);
    git(["commit", "--quiet", "-am", `chore: release ${tag}`], worktree);
    // Reuse the main checkout's Cargo cache so the throwaway worktree is not a cold Rust build.
    run(["scripts/release-local.ts", "--yes"], {
      CARGO_TARGET_DIR: path.join(repoRoot, "apps/desktop/src-tauri/target"),
    });
    execFileSync(
      "gh",
      ["release", "create", tag, "--title", `Mira ${tag}`, "--notes", notes, beta ? "--prerelease" : "--latest"],
      { cwd: repoRoot, stdio: "inherit" },
    );
    console.log(`[release] Released ${tag}. \`git pull\` local main to pick up the version commit.`);
  } finally {
    git(["worktree", "remove", "--force", worktree]);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
