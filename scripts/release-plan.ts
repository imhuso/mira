/** Pure helpers of `bun run release`, kept free of Bun globals so tests can import them. */
import { UPDATE_MANIFEST_ASSET } from "../packages/app/src/update/update-asset.ts";
import {
  parseUpdateManifest,
  resolveManifestPackage,
  type UpdateManifest,
} from "../packages/app/src/update/update-manifest.ts";
import { compareReleaseVersions, parseReleaseVersion } from "../packages/ui-api/src/release-version.ts";
import type { BumpKind } from "./version.ts";

export const RELEASE_USAGE = `Usage: bun run release <command>
  status                               Published versions and what main has that no release contains
  beta [patch|minor|major] [--yes]     Release main as a new version, marked as a prerelease
  stable [vX.Y.Z] [--yes]              Make a prerelease stable; without a tag, first release what is new on main
  verify <tag>                         Wait for the build of a release and check that apps can update to it
  withdraw <tag> [--yes]               Stop offering a release`;

export type ReleaseCommand =
  | { readonly action: "status" }
  | { readonly action: "beta"; readonly kind: BumpKind; readonly yes: boolean }
  | { readonly action: "stable"; readonly tag?: string; readonly yes: boolean }
  | { readonly action: "verify"; readonly tag: string }
  | { readonly action: "withdraw"; readonly tag: string; readonly yes: boolean };

/** One entry of `gh release list`. */
export interface GithubRelease {
  readonly tagName: string;
  readonly isDraft: boolean;
  readonly isPrerelease: boolean;
}

export function versionOfTag(tag: string): string | undefined {
  const version = tag.startsWith("v") ? tag.slice(1) : undefined;
  return version && parseReleaseVersion(version) ? version : undefined;
}

export function parseReleaseArgs(argv: readonly string[]): ReleaseCommand {
  const yes = argv.includes("--yes");
  const [action, value, ...rest] = argv.filter((arg) => arg !== "--yes");
  const fail = (reason: string): never => {
    throw new Error(`${reason}\n${RELEASE_USAGE}`);
  };
  if (rest.length > 0) fail(`Unexpected argument "${rest[0]}"`);
  switch (action) {
    case "status":
      return value === undefined ? { action } : fail(`Unexpected argument "${value}"`);
    case "beta":
      if (value === undefined) return { action, kind: "patch", yes };
      if (value === "patch" || value === "minor" || value === "major") return { action, kind: value, yes };
      return fail(`Unknown version step "${value}"`);
    case "stable": {
      if (value === undefined) return { action, yes };
      const version = versionOfTag(value);
      if (!version || parseReleaseVersion(version)?.beta !== undefined) return fail(`"${value}" is not a vX.Y.Z tag`);
      return { action, tag: value, yes };
    }
    case "verify":
    case "withdraw":
      if (value === undefined || !versionOfTag(value)) return fail(`"${action}" needs a release tag`);
      return action === "verify" ? { action, tag: value } : { action, tag: value, yes };
    default:
      return fail(action ? `Unknown command "${action}"` : "Missing command");
  }
}

/** Highest release tag by version. */
export function latestTag(tags: readonly string[]): string | undefined {
  let last: string | undefined;
  for (const tag of tags) {
    const version = versionOfTag(tag);
    if (version && (!last || compareReleaseVersions(version, last.slice(1)) > 0)) last = tag;
  }
  return last;
}

/**
 * What `withdraw` sets. A draft marked as prerelease is one being built, which the workflow
 * publishes; without the mark it was withdrawn and a rerun of the workflow leaves it alone.
 */
export const WITHDRAW_FLAGS: readonly string[] = ["--draft=true", "--prerelease=false"];

/** The release of a tag when everybody can see it: not being built, failed or withdrawn. */
export function publicRelease(releases: readonly GithubRelease[], tag: string): GithubRelease | undefined {
  return releases.find((r) => r.tagName === tag && !r.isDraft);
}

/** Highest public release with or without the prerelease mark. */
export function latestPublicTag(releases: readonly GithubRelease[], prerelease: boolean): string | undefined {
  return latestTag(releases.filter((r) => !r.isDraft && r.isPrerelease === prerelease).map((r) => r.tagName));
}

export type StablePlan =
  /** Main has changes no release contains: release them, then make that version stable. */
  | { readonly action: "release" }
  | { readonly action: "promote"; readonly tag: string }
  /** Nothing to change: `tag` is the stable release already. */
  | { readonly action: "done"; readonly tag: string };

/** What `stable` does. Never falls back to an older version than the one it was asked for. */
export function planStable(options: {
  readonly tags: readonly string[];
  readonly releases: readonly GithubRelease[];
  readonly requested?: string | undefined;
  /** Main has changes that the highest tag does not contain. */
  readonly unreleased: boolean;
}): StablePlan {
  const { tags, releases, requested, unreleased } = options;
  const tag = requested ?? latestTag(tags);
  if (!tag) {
    if (unreleased) return { action: "release" };
    throw new Error("There is nothing to release");
  }
  const release = publicRelease(releases, tag);
  if (!release) {
    throw new Error(
      `${tag} is not public: it is being built, its build failed, or it was withdrawn.\n` +
        `While it is being built, or after rerunning a failed build, run: bun run release verify ${tag}, then stable\n` +
        "To replace it, fix main and run: bun run release beta",
    );
  }
  if (!requested && unreleased) return { action: "release" };
  const stable = latestPublicTag(releases, false);
  if (!release.isPrerelease) {
    if (tag === stable) return { action: "done", tag };
    throw new Error(`${tag} is a stable release older than ${stable}`);
  }
  const version = tag.slice(1);
  if (parseReleaseVersion(version)?.beta !== undefined) {
    throw new Error(`${tag} cannot be made stable; release a new version with: bun run release beta`);
  }
  if (stable && compareReleaseVersions(version, stable.slice(1)) <= 0) {
    throw new Error(`${tag} is not newer than the stable release ${stable}`);
  }
  return { action: "promote", tag };
}

/** A check run, commit status or workflow run of one commit. */
export interface CommitCheck {
  readonly name: string;
  /** `completed`, or any state before that. */
  readonly status: string;
  readonly conclusion: string | null;
}

export type CheckState =
  | { readonly state: "passed" }
  | { readonly state: "missing" }
  | { readonly state: "pending" | "failed"; readonly names: readonly string[] };

export function checkState(checks: readonly CommitCheck[]): CheckState {
  const failed = new Set<string>();
  const pending = new Set<string>();
  for (const { name, status, conclusion } of checks) {
    if (status !== "completed") pending.add(name);
    else if (!["success", "skipped", "neutral"].includes(conclusion ?? "")) failed.add(name);
  }
  if (failed.size > 0) return { state: "failed", names: [...failed] };
  if (pending.size > 0) return { state: "pending", names: [...pending] };
  // Skipped checks alone have verified nothing.
  return { state: checks.some((c) => c.conclusion === "success") ? "passed" : "missing" };
}

/** How long GitHub may take to register every workflow and check of a commit. */
export const CHECK_GRACE_MS = 2 * 60_000;
export const CHECK_TIMEOUT_MS = 60 * 60_000;

export type CheckStep =
  | { readonly action: "proceed" }
  | { readonly action: "wait" | "stop"; readonly reason: string };

/**
 * Whether to release a commit, look at its checks again, or give up. Right after a push some
 * workflows may be missing while others have succeeded already, so neither a pass nor the absence
 * of checks is final within the grace period. A failure is.
 */
export function nextCheckStep(
  checks: readonly CommitCheck[],
  { waitedMs, commitAgeMs }: { readonly waitedMs: number; readonly commitAgeMs: number },
): CheckStep {
  const result = checkState(checks);
  if (result.state === "failed") {
    return { action: "stop", reason: `Checks did not succeed: ${result.names.join(", ")}` };
  }
  // The wait itself also counts, should the commit date lie ahead of this clock.
  const settled = waitedMs >= CHECK_GRACE_MS || commitAgeMs >= CHECK_GRACE_MS;
  if (result.state === "passed" && settled) return { action: "proceed" };
  if (result.state === "missing" && waitedMs >= CHECK_GRACE_MS) {
    return { action: "stop", reason: "No check has succeeded" };
  }
  const reason =
    result.state === "pending" ? `Unfinished checks: ${result.names.join(", ")}` : "GitHub may still be adding checks";
  if (waitedMs < CHECK_TIMEOUT_MS) return { action: "wait", reason };
  return {
    action: "stop",
    reason: `Gave up after ${CHECK_TIMEOUT_MS / 60_000} minutes. ${reason}\nRun the same command again later`,
  };
}

/** One asset of `gh release view --json assets`. */
export interface ReleaseAsset {
  readonly name: string;
  readonly size: number;
  /** `sha256:<hex>`, computed by GitHub from the uploaded file. */
  readonly digest: string | null;
}

/** Checks that a release has every file and that its checksums and update manifest describe them. */
export function checkReleaseAssets(options: {
  readonly version: string;
  readonly commit: string;
  readonly assets: readonly ReleaseAsset[];
  readonly manifest: string;
  readonly checksums: string;
}): UpdateManifest {
  const { version, commit, assets, checksums } = options;
  const find = (name: string): ReleaseAsset => {
    const asset = assets.find((a) => a.name === name);
    if (!asset) throw new Error(`v${version} lacks ${name}`);
    return asset;
  };
  find("SHA256SUMS");
  find(UPDATE_MANIFEST_ASSET);
  const sums = new Map(checksums.split("\n").map((line) => [line.slice(66).trim(), line.slice(0, 64)]));
  const zip = `Mira-v${version}-macos-arm64.zip`;
  for (const suffix of ["macos-arm64.zip", "windows-x64.exe", "linux-x64.AppImage", "linux-x64.deb"]) {
    const name = `Mira-v${version}-${suffix}`;
    if (find(name).digest !== `sha256:${sums.get(name)}`) throw new Error(`${name} does not match SHA256SUMS`);
  }
  const manifest = parseUpdateManifest(options.manifest);
  const asset = find(zip);
  if (
    manifest.version !== version ||
    manifest.commit !== commit ||
    manifest.file !== zip ||
    manifest.size !== asset.size ||
    `sha256:${manifest.sha256}` !== asset.digest
  ) {
    throw new Error(`${UPDATE_MANIFEST_ASSET} does not describe ${zip} built from ${commit}`);
  }
  const macPkg = manifest.packages?.["macos-arm64"];
  if (
    macPkg &&
    (macPkg.file !== zip || macPkg.size !== asset.size || `sha256:${macPkg.sha256}` !== asset.digest)
  ) {
    throw new Error(`${UPDATE_MANIFEST_ASSET} packages.macos-arm64 does not describe ${zip}`);
  }
  const winPkg = resolveManifestPackage(manifest, "windows-x64");
  if (winPkg) {
    const exe = `Mira-v${version}-windows-x64.exe`;
    const winAsset = find(exe);
    if (winPkg.file !== exe || winPkg.size !== winAsset.size || `sha256:${winPkg.sha256}` !== winAsset.digest) {
      throw new Error(`${UPDATE_MANIFEST_ASSET} packages.windows-x64 does not describe ${exe}`);
    }
  }
  return manifest;
}

/**
 * `git` arguments listing the changes `to` contains and `from` does not. `from` need not be an
 * ancestor: the tag of a version commit can be off main.
 */
export function changeLogArgs(from: string | undefined, to: string): string[] {
  return ["log", "--first-parent", "--format=%s", from ? `${from}..${to}` : to];
}

/** Subjects of the merged changes, without the version commits of earlier releases. */
export function releaseNotes(subjects: readonly string[]): string {
  return subjects
    .filter((s) => s && !s.startsWith("chore: release v"))
    .map((s) => `- ${s}`)
    .join("\n");
}
