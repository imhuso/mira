/** Pure helpers of `bun run release`, kept free of Bun globals so tests can import them. */
import { compareReleaseVersions, parseReleaseVersion } from "../packages/ui-api/src/release-version.ts";
import type { BumpKind } from "./version.ts";

export interface ReleaseArgs {
  readonly kind: BumpKind;
  readonly beta: boolean;
  readonly yes: boolean;
}

export function parseReleaseArgs(argv: readonly string[]): ReleaseArgs {
  let kind: BumpKind = "patch";
  let beta = false;
  let yes = false;
  for (const arg of argv) {
    if (arg === "--yes") yes = true;
    else if (arg === "--beta") beta = true;
    else if (arg === "patch" || arg === "minor" || arg === "major") kind = arg;
    else throw new Error(`Unknown argument "${arg}" (use [patch|minor|major] [--beta] [--yes])`);
  }
  return { kind, beta, yes };
}

/**
 * The tag a release's change list starts from. A stable release starts from the last stable one,
 * so it also lists what its betas already shipped.
 */
export function previousReleaseTag(tags: readonly string[], beta: boolean): string | undefined {
  let last: string | undefined;
  for (const tag of tags) {
    const version = tag.startsWith("v") ? parseReleaseVersion(tag.slice(1)) : undefined;
    if (!version || (!beta && version.beta !== undefined)) continue;
    if (!last || compareReleaseVersions(tag.slice(1), last.slice(1)) > 0) last = tag;
  }
  return last;
}

/** First-parent commits since the last tag; squash merges end in `(#N)`, anything else was pushed directly. */
export function releaseNotes(subjects: readonly string[]): string {
  return subjects.map((s) => (/\(#\d+\)$/.test(s) ? `- ${s}` : `- ${s}（直接提交）`)).join("\n");
}
