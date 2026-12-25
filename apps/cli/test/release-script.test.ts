import { describe, expect, it } from "vitest";
import { parseReleaseArgs, previousReleaseTag, releaseNotes } from "../../../scripts/release-plan.ts";
import { bumpVersion } from "../../../scripts/version.ts";

describe("bun run release", () => {
  it("defaults to a confirmed-later patch release and rejects unknown args", () => {
    expect(parseReleaseArgs([])).toEqual({ kind: "patch", beta: false, yes: false });
    expect(parseReleaseArgs(["minor", "--beta", "--yes"])).toEqual({ kind: "minor", beta: true, yes: true });
    expect(() => parseReleaseArgs(["--skip-build"])).toThrow();
  });

  it("counts betas up and finishes them with the stable version they lead to", () => {
    expect(bumpVersion("0.0.9", "patch", true)).toBe("0.0.10-beta.1");
    expect(bumpVersion("0.0.10-beta.1", "patch", true)).toBe("0.0.10-beta.2");
    expect(bumpVersion("0.0.10-beta.2", "patch")).toBe("0.0.10");
    expect(bumpVersion("0.0.10-beta.2", "minor", true)).toBe("0.1.0-beta.1");
    expect(bumpVersion("0.1.0-beta.1", "minor", true)).toBe("0.1.0-beta.2");
    expect(bumpVersion("0.1.0-beta.2", "patch")).toBe("0.1.0");
    expect(bumpVersion("0.0.9", "patch")).toBe("0.0.10");
  });

  it("starts a stable change list at the last stable tag and a beta one at the last release", () => {
    const tags = ["v0.0.9", "v0.0.10-beta.1", "v0.0.10-beta.2", "v0.0.8", "video"];
    expect(previousReleaseTag(tags, false)).toBe("v0.0.9");
    expect(previousReleaseTag(tags, true)).toBe("v0.0.10-beta.2");
    expect(previousReleaseTag([""], true)).toBeUndefined();
  });

  it("marks commits that did not come through a PR", () => {
    expect(releaseNotes(["fix: 修复 (#12)", "chore: 直推"])).toBe("- fix: 修复 (#12)\n- chore: 直推（直接提交）");
  });
});
