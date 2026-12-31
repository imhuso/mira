#!/usr/bin/env bun
/**
 * Release commands (`bun run release <command>`, see CONTRIBUTING.md):
 *
 *   beta      main -> version commit on main + tag -> GitHub builds and publishes a prerelease
 *   stable    marks a prerelease as stable and latest, releasing main first when it has something new
 *   verify    waits for the build, then looks the release up and downloads it the way the app does
 *   withdraw  turns a release back into a draft, so apps and the download page no longer offer it
 *
 * A version is built once, by `.github/workflows/release.yml`, and becoming stable only changes the
 * marks of its GitHub Release. Tags are never deleted or reused, so a withdrawn version is not issued
 * twice. Every command can be repeated after an interruption. While a release runs, its progress is in
 * `.mira/release-progress.json`.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { assetUrl, createReleaseRequest, findRelease } from "../packages/app/src/update/release-feed.ts";
import { UPDATE_MANIFEST_ASSET } from "../packages/app/src/update/update-asset.ts";
import { resolveManifestPackage, type UpdateManifest } from "../packages/app/src/update/update-manifest.ts";
import { MIRA_REPOSITORY } from "../packages/ui-api/src/release-version.ts";
import type { UpdateChannel } from "../packages/ui-api/src/index.ts";
import {
  changeLogArgs,
  checkReleaseAssets,
  type CommitCheck,
  type GithubRelease,
  latestPublicTag,
  latestTag,
  nextCheckStep,
  parseReleaseArgs,
  planStable,
  publicRelease,
  type ReleaseAsset,
  releaseNotes,
  WITHDRAW_FLAGS,
} from "./release-plan.ts";
import { ReleaseProgress, type ReleaseStep } from "./release-progress.ts";
import { type BumpKind, nextVersion, VERSION_FILES } from "./version.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const RUN_LOOKUP_ATTEMPTS = 24;
const FEED_ATTEMPTS = 12;
const RETRY_DELAY_MS = 5_000;
const CHECK_INTERVAL_MS = 30_000;
const BETA_STEPS: readonly ReleaseStep[] = ["checks", "push", "build", "verify"];

const progress = new ReleaseProgress(path.join(repoRoot, ".mira", "release-progress.json"));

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

/** Tags on GitHub. A release interrupted before its push may have left a local tag, which is none. */
function releaseTags(): string[] {
  git(["fetch", "--quiet", "--force", "--tags", "origin", "main"]);
  const refs = git(["ls-remote", "--tags", "--refs", "origin", "v*"]);
  return [...refs.matchAll(/refs\/tags\/(\S+)/g)].map((m) => m[1]!);
}

function githubReleases(): GithubRelease[] {
  return JSON.parse(
    gh(["release", "list", "--limit", "100", "--json", "tagName,isDraft,isPrerelease"]),
  ) as GithubRelease[];
}

function changes(from: string | undefined, to: string): string {
  return releaseNotes(git(changeLogArgs(from, to)).split("\n"));
}

function confirm(question: string, yes: boolean): void {
  if (!yes && prompt(`${question} [y/N]`)?.trim().toLowerCase() !== "y") {
    throw new Error("Not confirmed by the maintainer");
  }
}

/**
 * Check runs, commit statuses and workflow runs: a job that waits for another has no check run yet.
 * GitHub answers with the latest attempt of a rerun; other workflows and events stay separate entries.
 */
function commitChecks(sha: string): CommitCheck[] {
  const commit = `repos/${MIRA_REPOSITORY}/commits/${sha}`;
  return [
    gh(["api", "--paginate", `${commit}/check-runs?per_page=100`, "--jq", ".check_runs[] | {name, status, conclusion}"]),
    gh([
      "api", `${commit}/status?per_page=100`, "--jq",
      '.statuses[] | {name: .context, status: (if .state == "pending" then .state else "completed" end), conclusion: .state}',
    ]),
    gh([
      "run", "list", "--commit", sha, "--limit", "100", "--json", "workflowName,status,conclusion",
      "--jq", ".[] | {name: .workflowName, status, conclusion}",
    ]),
  ]
    .flatMap((lines) => lines.split("\n"))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CommitCheck);
}

async function waitForChecks(sha: string): Promise<void> {
  const committedAt = Number(git(["show", "--no-patch", "--format=%ct", sha])) * 1000;
  const startedAt = Date.now();
  let waitingFor = "";
  for (;;) {
    const checks = commitChecks(sha);
    const now = Date.now();
    const step = nextCheckStep(checks, { waitedMs: now - startedAt, commitAgeMs: now - committedAt });
    if (step.action === "proceed") return;
    if (step.action === "stop") throw new Error(`${step.reason} (commit ${sha})`);
    if (step.reason !== waitingFor) console.log(`[release] Waiting on ${sha}. ${step.reason}`);
    waitingFor = step.reason;
    await sleep(CHECK_INTERVAL_MS);
  }
}

/** Commits `version` on top of `base` in a throwaway worktree, then pushes it to main with its tag. */
function pushRelease(base: string, version: string, notes: string): string {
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
    const other = git(["diff", "--name-only", "HEAD^", "HEAD"], worktree)
      .split("\n")
      .filter((file) => !VERSION_FILES.includes(file));
    if (other.length > 0) throw new Error(`The version commit changes more than the version: ${other.join(", ")}`);
    git(["tag", "--force", "-a", tag, "-m", `Mira ${tag}`], worktree);
    try {
      git(["push", "--atomic", "origin", "HEAD:refs/heads/main", tag], worktree);
    } catch (err) {
      // For example, main moved meanwhile: without the local tag the command can simply be repeated.
      git(["tag", "-d", tag]);
      throw err;
    }
  } finally {
    git(["worktree", "remove", "--force", worktree]);
  }
  gh(["release", "create", tag, "--verify-tag", "--draft", "--prerelease", "--title", `Mira ${tag}`, "--notes", notes]);
  console.log(`[release] Pushed ${tag}. If this command stops now, continue with: bun run release verify ${tag}`);
  return tag;
}

const request = createReleaseRequest({ fetch, userAgent: "Mira release check" });

/** Asks a channel until it offers what is expected: GitHub needs a moment to list a change. */
async function pollChannel(
  channel: UpdateChannel,
  expected: (version: string | undefined) => boolean,
): Promise<UpdateManifest | undefined> {
  let offered = await findRelease(channel, request).catch(() => undefined);
  for (let i = 0; !expected(offered?.version) && i < FEED_ATTEMPTS; i++) {
    await sleep(RETRY_DELAY_MS);
    offered = await findRelease(channel, request).catch(() => undefined);
  }
  return offered;
}

async function offeredRelease(channel: UpdateChannel, tag: string): Promise<UpdateManifest> {
  const version = tag.slice(1);
  const offered = await pollChannel(channel, (v) => v === version);
  if (offered?.version !== version) {
    throw new Error(`The ${channel} channel offers ${offered ? `v${offered.version}` : "nothing"}, not ${tag}`);
  }
  return offered;
}

/** Waits without blocking, so that progress is still reported during a long build. */
function watchRun(runId: string): Promise<void> {
  const args = ["run", "watch", runId, "--repo", MIRA_REPOSITORY, "--exit-status", "--interval", "30"];
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const child = spawn("gh", args, { stdio: ["ignore", "ignore", "inherit"] });
  child.on("error", reject);
  child.on("close", (code) => {
    if (code === 0) resolve();
    else reject(new Error(`Command failed: gh ${args.join(" ")}`));
  });
  return promise;
}

async function verify(tag: string): Promise<void> {
  progress.begin(`Mira ${tag}`, ["build", "verify"]);
  progress.step("build");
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
  await watchRun(runId);

  progress.step("verify");
  const release = publicRelease(githubReleases(), tag);
  if (!release) throw new Error(`${tag} is not public`);
  const channel = release.isPrerelease ? "beta" : "stable";
  const manifest = await offeredRelease(channel, tag);
  const commit = git(["rev-parse", `${tag}^{commit}`]);
  if (manifest.commit !== commit) throw new Error(`${tag} was built from ${manifest.commit}, not ${commit}`);
  const verifyAsset = async (pkg: { readonly file: string; readonly size: number; readonly sha256: string }) => {
    const res = await fetch(assetUrl(version, pkg.file));
    if (!res.ok) throw new Error(`Downloading ${pkg.file} failed with status ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length !== pkg.size || createHash("sha256").update(bytes).digest("hex") !== pkg.sha256) {
      throw new Error(`${pkg.file} does not match its manifest`);
    }
  };
  await verifyAsset(manifest);
  const winPkg = resolveManifestPackage(manifest, "windows-x64");
  if (winPkg) await verifyAsset(winPkg);
  console.log(`[release] ${tag} is live: the ${channel} channel offers it and its package matches the manifest.`);
}

/** Checks the files of a release, marks it stable unless it is already, and checks what stable offers. */
async function makeStable(tag: string, edit: { readonly notes: string } | undefined): Promise<void> {
  progress.begin(`Mira ${tag}`, ["stable"]);
  progress.step("stable");
  const version = tag.slice(1);
  const manifest = checkReleaseAssets({
    version,
    commit: git(["rev-parse", `${tag}^{commit}`]),
    assets: JSON.parse(gh(["release", "view", tag, "--json", "assets", "--jq", ".assets"])) as ReleaseAsset[],
    manifest: await (await request(assetUrl(version, UPDATE_MANIFEST_ASSET))).text(),
    checksums: await (await request(assetUrl(version, "SHA256SUMS"))).text(),
  });
  if (edit) gh(["release", "edit", tag, "--prerelease=false", "--latest", "--notes", edit.notes]);
  const offered = await offeredRelease("stable", tag);
  if (offered.sha256 !== manifest.sha256) throw new Error(`The stable channel offers another package for ${tag}`);
  console.log(`[release] ${tag} is stable: the stable channel offers the package with SHA-256 ${offered.sha256}.`);
}

function status(): void {
  const tags = releaseTags();
  const releases = githubReleases();
  const last = latestTag(tags);
  console.log(`Stable:     ${latestPublicTag(releases, false) ?? "none"}`);
  console.log(`Prerelease: ${latestPublicTag(releases, true) ?? "none"}`);
  const drafts = releases.filter((r) => r.isDraft).map((r) => r.tagName);
  if (drafts.length > 0) console.log(`Not public: ${drafts.join(", ")} (being built, failed, or withdrawn)`);
  console.log(`\nOn main since ${last ?? "the beginning"}:\n${changes(last, "origin/main") || "nothing"}`);
}

/** Releases what is new on main and returns its tag; undefined when there is nothing new. */
async function releaseBeta(
  kind: BumpKind,
  yes: boolean,
  steps: readonly ReleaseStep[],
  question: (tag: string) => string,
): Promise<string | undefined> {
  const last = latestTag(releaseTags());
  const notes = changes(last, "origin/main");
  if (!notes) {
    console.log(`[release] main has nothing new since ${last}.`);
    return undefined;
  }
  const version = nextVersion(last?.slice(1) ?? "0.0.0", kind);
  const base = git(["rev-parse", "origin/main"]);
  console.log(`[release] ${last ?? "first release"} -> v${version}\n${notes}\n`);
  confirm(question(`v${version}`), yes);
  progress.begin(`Mira v${version}`, steps);
  await waitForChecks(base);
  releaseTags();
  if (git(["rev-parse", "origin/main"]) !== base) {
    throw new Error("main moved while the checks ran; run the command again");
  }
  progress.step("push");
  return pushRelease(base, version, notes);
}

async function releaseStable(requested: string | undefined, yes: boolean): Promise<void> {
  const tags = releaseTags();
  const releases = githubReleases();
  const plan = planStable({
    tags,
    releases,
    requested,
    unreleased: changes(latestTag(tags), "origin/main") !== "",
  });
  if (plan.action === "release") {
    const steps: readonly ReleaseStep[] = [...BETA_STEPS, "stable"];
    const tag = await releaseBeta("patch", yes, steps, (next) => `Release ${next} and make it stable?`);
    if (!tag) return;
    await verify(tag);
    return releaseStable(tag, true);
  }
  if (plan.action === "done") {
    console.log(`[release] ${plan.tag} is the stable release already.`);
    return makeStable(plan.tag, undefined);
  }
  const lastStable = latestPublicTag(releases, false);
  const notes = changes(lastStable, plan.tag);
  console.log(`[release] ${lastStable ?? "no stable release"} -> ${plan.tag}\n${notes}\n`);
  const later = changes(plan.tag, "origin/main");
  if (later) console.log(`[release] Not included, merged after ${plan.tag}:\n${later}\n`);
  confirm(`Make ${plan.tag} stable?`, yes);
  return makeStable(plan.tag, { notes });
}

async function withdraw(tag: string, yes: boolean): Promise<void> {
  const release = githubReleases().find((r) => r.tagName === tag);
  if (!release) throw new Error(`${tag} has no GitHub Release`);
  if (release.isDraft) throw new Error(`${tag} is not public`);
  confirm(`Stop offering ${tag}?`, yes);
  gh(["release", "edit", tag, ...WITHDRAW_FLAGS]);
  const channel = release.isPrerelease ? "beta" : "stable";
  const offered = await pollChannel(channel, (v) => v !== tag.slice(1));
  if (offered?.version === tag.slice(1)) throw new Error(`The ${channel} channel still offers ${tag}`);
  console.log(
    `[release] ${tag} is withdrawn; the ${channel} channel now offers ${offered ? `v${offered.version}` : "nothing"}. ` +
      "Installed copies keep running it until a newer version is released.",
  );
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
    case "beta": {
      const tag = await releaseBeta(command.kind, command.yes, BETA_STEPS, (next) => `Release prerelease ${next}?`);
      if (tag) await verify(tag);
      return;
    }
    case "stable":
      return releaseStable(command.tag, command.yes);
  }
}

if (import.meta.main) {
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.on(signal, () => {
      progress.finish("failed");
      process.exit(code);
    });
  }
  main(process.argv.slice(2)).then(
    () => progress.finish("done"),
    (err: unknown) => {
      progress.finish("failed");
      console.error(`[release] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
