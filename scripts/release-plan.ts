/** Pure helpers of `bun run release`, kept free of Bun globals so tests can import them. */
import { compareReleaseVersions, parseReleaseVersion } from "../packages/ui-api/src/release-version.ts";
import type { BumpKind } from "./version.ts";

export const RELEASE_USAGE = `Usage: bun run release <command>
  status                               Published versions and what main has that no release contains
  beta [patch|minor|major] [--yes]     Release main as the next beta
  stable [vX.Y.Z-beta.N] [--yes]       Release the code of a published beta (default: the newest) as stable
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
    case "stable":
      if (value === undefined) return { action, yes };
      if (!versionOfTag(value)?.includes("-beta.")) return fail(`"${value}" is not a beta tag`);
      return { action, tag: value, yes };
    case "verify":
    case "withdraw":
      if (value === undefined || !versionOfTag(value)) return fail(`"${action}" needs a release tag`);
      return action === "verify" ? { action, tag: value } : { action, tag: value, yes };
    default:
      return fail(action ? `Unknown command "${action}"` : "Missing command");
  }
}

/** Highest release tag, or the highest stable one. */
export function latestTag(tags: readonly string[], stableOnly = false): string | undefined {
  let last: string | undefined;
  for (const tag of tags) {
    const version = versionOfTag(tag);
    if (!version || (stableOnly && version.includes("-beta."))) continue;
    if (!last || compareReleaseVersions(version, last.slice(1)) > 0) last = tag;
  }
  return last;
}

/** The beta to promote: published, not withdrawn, and newer than every stable release. */
export function betaToPromote(
  releases: readonly GithubRelease[],
  tags: readonly string[],
  requested?: string,
): string {
  const lastStable = latestTag(tags, true);
  const candidates = releases
    .filter((r) => r.isPrerelease && !r.isDraft && versionOfTag(r.tagName)?.includes("-beta."))
    .map((r) => r.tagName)
    .filter((tag) => !lastStable || compareReleaseVersions(tag.slice(1), lastStable.slice(1)) > 0);
  const beta = requested ? candidates.find((tag) => tag === requested) : latestTag(candidates);
  if (!beta) {
    throw new Error(
      requested
        ? `${requested} is not a published beta newer than ${lastStable ?? "any stable release"}`
        : `No published beta is newer than ${lastStable ?? "any stable release"}; release a beta first`,
    );
  }
  return beta;
}

/** Subjects of the merged changes, without the version commits of earlier releases. */
export function releaseNotes(subjects: readonly string[]): string {
  return subjects
    .filter((s) => s && !s.startsWith("chore: release v"))
    .map((s) => `- ${s}`)
    .join("\n");
}
