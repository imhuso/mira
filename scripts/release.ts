#!/usr/bin/env bun
/**
 * Release commands (`bun run release <command>`, see CONTRIBUTING.md):
 *
 *   beta      main -> version commit on main + tag -> GitHub builds and publishes a prerelease
 *   stable    tested beta -> version commit on top of that beta + tag -> GitHub publishes it as latest
 *   verify    waits for the build, then looks the release up and downloads it the way the app does
 *   withdraw  turns a release back into a draft, so apps and the download page no longer offer it
 *
 * Packages are built only by `.github/workflows/release.yml`. The Release stays a draft until every
 * package is attached. Tags are never deleted or reused, so a withdrawn version is not issued twice.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { assetUrl, createReleaseRequest, findRelease } from "../packages/app/src/update/release-feed.ts";
import { MIRA_REPOSITORY } from "../packages/ui-api/src/release-version.ts";
import {
  betaToPromote,
  type GithubRelease,
  latestTag,
  parseReleaseArgs,
  releaseNotes,
} from "./release-plan.ts";
import { type BumpKind, nextBetaVersion } from "./version.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const RUN_LOOKUP_ATTEMPTS = 24;
const FEED_ATTEMPTS = 12;
const RETRY_DELAY_MS = 5_000;

function git(args: readonly string[], cwd = repoRoot): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function gh(args: readonly string[]): string {
  return execFileSync("gh", args, {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, GH_REPO: MIRA_REPOSITORY },
  }).trim();
}

function releaseTags(): string[] {
  git(["fetch", "--quiet", "--tags", "origin", "main"]);
  return git(["tag", "--list", "v*"]).split("\n");
}

function githubReleases(): GithubRelease[] {
  return JSON.parse(
    gh(["release", "list", "--limit", "100", "--json", "tagName,isDraft,isPrerelease"]),
  ) as GithubRelease[];
}

function changes(from: string | undefined, to: string): string {
  return releaseNotes(
    git(["log", "--first-parent", "--format=%s", from ? `${from}..${to}` : to]).split("\n"),
  );
}

function confirm(question: string, yes: boolean): void {
  if (!yes && prompt(`${question} [y/N]`)?.trim().toLowerCase() !== "y") {
    throw new Error("Not confirmed by the maintainer");
  }
}

/** Commits `version` on top of `base` in a throwaway worktree, then pushes the tag. */
function pushRelease(options: {
  readonly base: string;
  readonly version: string;
  readonly notes: string;
  readonly updateMain: boolean;
}): string {
  const { base, version, notes, updateMain } = options;
  const tag = `v${version}`;
  const miraHome = process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  const tmpDir = path.join(miraHome, "tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  const worktree = fs.mkdtempSync(path.join(tmpDir, "mira-release-"));
  git(["worktree", "add", "--quiet", "--detach", worktree, base]);
  try {
    const run = (args: readonly string[]) => execFileSync("bun", args, { cwd: worktree, stdio: "inherit" });
    run(["scripts/version.ts", "set", version]);
    // A frozen install proves that the new version kept bun.lock in sync.
    run(["install", "--frozen-lockfile"]);
    git(["commit", "--quiet", "-am", `chore: release ${tag}`], worktree);
    git(["tag", "-a", tag, "-m", `Mira ${tag}`], worktree);
    try {
      git(["push", "--atomic", "origin", ...(updateMain ? ["HEAD:refs/heads/main"] : []), tag], worktree);
    } catch (err) {
      // For example, main moved meanwhile: without the local tag the command can simply be repeated.
      git(["tag", "-d", tag]);
      throw err;
    }
  } finally {
    git(["worktree", "remove", "--force", worktree]);
  }
  gh([
    "release", "create", tag, "--verify-tag", "--draft", "--title", `Mira ${tag}`, "--notes", notes,
    ...(version.includes("-beta.") ? ["--prerelease"] : []),
  ]);
  console.log(`[release] Pushed ${tag}. If this command stops now, continue with: bun run release verify ${tag}`);
  return tag;
}

const request = createReleaseRequest({ fetch, userAgent: "Mira release check" });

async function verify(tag: string): Promise<void> {
  const version = tag.slice(1);
  let runId = "";
  for (let i = 0; !runId; i++) {
    runId = gh([
      "run", "list", "--workflow", "release.yml", "--branch", tag, "--limit", "1",
      "--json", "databaseId", "--jq", ".[0].databaseId // empty",
    ]);
    if (runId) break;
    if (i >= RUN_LOOKUP_ATTEMPTS) throw new Error(`No Release workflow run was found for ${tag}`);
    await sleep(RETRY_DELAY_MS);
  }
  console.log(`[release] Waiting for https://github.com/${MIRA_REPOSITORY}/actions/runs/${runId}`);
  execFileSync("gh", ["run", "watch", runId, "--repo", MIRA_REPOSITORY, "--exit-status", "--interval", "30"], {
    stdio: ["ignore", "ignore", "inherit"],
  });

  const channel = version.includes("-beta.") ? "beta" : "stable";
  // GitHub needs a moment to list a release that was just published.
  let manifest = await findRelease(channel, request);
  for (let i = 0; manifest?.version !== version && i < FEED_ATTEMPTS; i++) {
    await sleep(RETRY_DELAY_MS);
    manifest = await findRelease(channel, request);
  }
  if (manifest?.version !== version) {
    throw new Error(`The ${channel} channel offers ${manifest ? `v${manifest.version}` : "nothing"}, not ${tag}`);
  }
  const commit = git(["rev-parse", `${tag}^{commit}`]);
  if (manifest.commit !== commit) throw new Error(`${tag} was built from ${manifest.commit}, not ${commit}`);
  const res = await fetch(assetUrl(version, manifest.file));
  if (!res.ok) throw new Error(`Downloading ${manifest.file} failed with status ${res.status}`);
  const zip = new Uint8Array(await res.arrayBuffer());
  if (zip.length !== manifest.size || createHash("sha256").update(zip).digest("hex") !== manifest.sha256) {
    throw new Error(`${manifest.file} does not match its manifest`);
  }
  console.log(`[release] ${tag} is live: the ${channel} channel offers it and its package matches the manifest.`);
}

function status(): void {
  const tags = releaseTags();
  const releases = githubReleases();
  const published = releases.filter((r) => !r.isDraft).map((r) => r.tagName);
  const last = latestTag(tags);
  console.log(`Stable:     ${latestTag(published, true) ?? "none"}`);
  console.log(`Newest:     ${latestTag(published) ?? "none"}`);
  const drafts = releases.filter((r) => r.isDraft).map((r) => r.tagName);
  if (drafts.length > 0) console.log(`Not public: ${drafts.join(", ")} (being built, failed, or withdrawn)`);
  console.log(`\nOn main since ${last ?? "the beginning"}:\n${changes(last, "origin/main") || "nothing"}`);
}

function releaseBeta(kind: BumpKind, yes: boolean): string | undefined {
  const last = latestTag(releaseTags());
  const notes = changes(last, "origin/main");
  if (!notes) {
    console.log(`[release] main has nothing new since ${last}.`);
    return undefined;
  }
  // Tags decide the next version: a stable release does not change the version on main.
  const version = nextBetaVersion(last?.slice(1) ?? "0.0.0", kind);
  console.log(`[release] ${last ?? "first release"} -> v${version}\n${notes}\n`);
  confirm(`Release beta v${version}?`, yes);
  return pushRelease({ base: "origin/main", version, notes, updateMain: true });
}

function releaseStable(requested: string | undefined, yes: boolean): string {
  const tags = releaseTags();
  const beta = betaToPromote(githubReleases(), tags, requested);
  const lastStable = latestTag(tags, true);
  const version = beta.slice(1).replace(/-beta\.\d+$/, "");
  const notes = changes(lastStable, beta);
  console.log(`[release] ${lastStable ?? "first stable release"} -> v${version}, the code of ${beta}\n${notes}\n`);
  const later = changes(beta, "origin/main");
  if (later) console.log(`[release] Not included, merged after ${beta}:\n${later}\n`);
  confirm(`Release stable v${version}?`, yes);
  return pushRelease({ base: beta, version, notes, updateMain: false });
}

async function withdraw(tag: string, yes: boolean): Promise<void> {
  const release = githubReleases().find((r) => r.tagName === tag);
  if (!release) throw new Error(`${tag} has no GitHub Release`);
  if (release.isDraft) throw new Error(`${tag} is not public`);
  confirm(`Stop offering ${tag}?`, yes);
  gh(["release", "edit", tag, "--draft=true"]);
  const channel = tag.includes("-beta.") ? "beta" : "stable";
  for (let i = 0; i < FEED_ATTEMPTS; i++) {
    const offered = await findRelease(channel, request).catch(() => undefined);
    if (offered?.version !== tag.slice(1)) {
      console.log(
        `[release] ${tag} is withdrawn; the ${channel} channel now offers ${offered ? `v${offered.version}` : "nothing"}. ` +
          "Installed copies keep running it until a newer version is released.",
      );
      return;
    }
    await sleep(RETRY_DELAY_MS);
  }
  throw new Error(`The ${channel} channel still offers ${tag}`);
}

async function main(argv: readonly string[]): Promise<void> {
  const command = parseReleaseArgs(argv);
  switch (command.action) {
    case "status":
      return status();
    case "verify":
      releaseTags();
      return verify(command.tag);
    case "withdraw":
      return withdraw(command.tag, command.yes);
    case "beta":
    case "stable": {
      const tag =
        command.action === "beta"
          ? releaseBeta(command.kind, command.yes)
          : releaseStable(command.tag, command.yes);
      if (tag) await verify(tag);
    }
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(`[release] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
