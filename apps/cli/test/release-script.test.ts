import { describe, expect, it } from "vitest";
import {
  betaToPromote,
  type GithubRelease,
  latestTag,
  parseReleaseArgs,
  releaseNotes,
} from "../../../scripts/release-plan.ts";
import { nextBetaVersion } from "../../../scripts/version.ts";

const release = (tagName: string, extra: Partial<GithubRelease> = {}): GithubRelease => ({
  tagName,
  isDraft: false,
  isPrerelease: tagName.includes("-beta."),
  ...extra,
});

describe("bun run release", () => {
  it("never releases without an explicit command", () => {
    expect(() => parseReleaseArgs([])).toThrow();
    expect(() => parseReleaseArgs(["--yes"])).toThrow();
    expect(() => parseReleaseArgs(["patch"])).toThrow();
    expect(() => parseReleaseArgs(["beta", "--skip-build"])).toThrow();
    expect(() => parseReleaseArgs(["stable", "v0.1.1"])).toThrow();
    expect(() => parseReleaseArgs(["withdraw"])).toThrow();
    expect(parseReleaseArgs(["beta"])).toEqual({ action: "beta", kind: "patch", yes: false });
    expect(parseReleaseArgs(["beta", "minor", "--yes"])).toEqual({ action: "beta", kind: "minor", yes: true });
    expect(parseReleaseArgs(["stable", "v0.1.1-beta.2"])).toEqual({
      action: "stable",
      tag: "v0.1.1-beta.2",
      yes: false,
    });
  });

  it("counts betas up until a bigger step is asked for", () => {
    expect(nextBetaVersion("0.0.9", "patch")).toBe("0.0.10-beta.1");
    expect(nextBetaVersion("0.0.10-beta.1", "patch")).toBe("0.0.10-beta.2");
    expect(nextBetaVersion("0.0.10-beta.2", "minor")).toBe("0.1.0-beta.1");
    expect(nextBetaVersion("0.1.0-beta.1", "minor")).toBe("0.1.0-beta.2");
  });

  it("finds the highest tag by version, not by order", () => {
    const tags = ["v0.0.9", "v0.0.10-beta.2", "v0.0.10-beta.10", "v0.0.8", "video"];
    expect(latestTag(tags)).toBe("v0.0.10-beta.10");
    expect(latestTag(tags, true)).toBe("v0.0.9");
    expect(latestTag([""])).toBeUndefined();
  });

  it("promotes only a published beta newer than the last stable release", () => {
    const tags = ["v0.1.0", "v0.1.1-beta.1", "v0.1.1-beta.2", "v0.1.1-beta.3"];
    const releases = [
      release("v0.1.1-beta.3", { isDraft: true }),
      release("v0.1.1-beta.2"),
      release("v0.1.1-beta.1"),
      release("v0.1.0"),
    ];
    expect(betaToPromote(releases, tags)).toBe("v0.1.1-beta.2");
    expect(betaToPromote(releases, tags, "v0.1.1-beta.1")).toBe("v0.1.1-beta.1");
    expect(() => betaToPromote(releases, tags, "v0.1.1-beta.3")).toThrow();
    expect(() => betaToPromote(releases, [...tags, "v0.1.1"])).toThrow();
    expect(() => betaToPromote([release("v0.1.0")], ["v0.1.0"])).toThrow();
  });

  it("leaves version commits out of the release notes", () => {
    expect(releaseNotes(["fix: a (#12)", "chore: release v0.1.1-beta.1", ""])).toBe("- fix: a (#12)");
  });
});
