import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  changeLogArgs,
  CHECK_GRACE_MS,
  CHECK_TIMEOUT_MS,
  checkReleaseAssets,
  checkState,
  type GithubRelease,
  latestPublicTag,
  latestTag,
  nextCheckStep,
  parseReleaseArgs,
  planStable,
  releaseNotes,
  WITHDRAW_FLAGS,
} from "../../../scripts/release-plan.ts";
import { PROGRESS_HEARTBEAT_MS, ReleaseProgress } from "../../../scripts/release-progress.ts";
import { nextVersion } from "../../../scripts/version.ts";

const release = (tagName: string, extra: Partial<GithubRelease> = {}): GithubRelease => ({
  tagName,
  isDraft: false,
  isPrerelease: true,
  ...extra,
});
const stable = (tagName: string): GithubRelease => release(tagName, { isPrerelease: false });

/** What GitHub holds once 0.1.1 is stable and 0.1.2 and 0.1.3 were released after it. */
const releases = [release("v0.1.3"), release("v0.1.2"), stable("v0.1.1"), release("v0.1.1-beta.2"), stable("v0.1.0")];
const tags = releases.map((r) => r.tagName);

describe("bun run release", () => {
  it("never releases without an explicit command", () => {
    expect(() => parseReleaseArgs([])).toThrow();
    expect(() => parseReleaseArgs(["--yes"])).toThrow();
    expect(() => parseReleaseArgs(["patch"])).toThrow();
    expect(() => parseReleaseArgs(["beta", "--skip-build"])).toThrow();
    expect(() => parseReleaseArgs(["stable", "v0.1.1-beta.2"])).toThrow();
    expect(() => parseReleaseArgs(["stable", "0.1.2"])).toThrow();
    expect(() => parseReleaseArgs(["withdraw"])).toThrow();
    expect(parseReleaseArgs(["beta"])).toEqual({ action: "beta", kind: "patch", yes: false });
    expect(parseReleaseArgs(["beta", "minor", "--yes"])).toEqual({ action: "beta", kind: "minor", yes: true });
    expect(parseReleaseArgs(["stable", "v0.1.2"])).toEqual({ action: "stable", tag: "v0.1.2", yes: false });
    expect(parseReleaseArgs(["verify", "v0.1.1-beta.2"])).toEqual({ action: "verify", tag: "v0.1.1-beta.2" });
  });

  it.each([
    ["0.1.1", "patch", "0.1.2"],
    ["0.1.1", "minor", "0.2.0"],
    ["0.1.1", "major", "1.0.0"],
    ["0.1.1-beta.2", "patch", "0.1.2"],
    ["0.1.1-beta.2", "minor", "0.2.0"],
    ["0.1.1-beta.2", "major", "1.0.0"],
  ] as const)("releases a higher X.Y.Z after %s for a %s step", (from, kind, next) => {
    expect(nextVersion(from, kind)).toBe(next);
  });

  it("finds the highest tag by version, not by order", () => {
    expect(latestTag(["v0.0.9", "v0.0.10-beta.2", "v0.0.10-beta.10", "v0.0.8", "video"])).toBe("v0.0.10-beta.10");
    expect(latestTag([""])).toBeUndefined();
  });

  it("tells stable releases from prereleases by their mark, not their version", () => {
    expect(latestPublicTag(releases, false)).toBe("v0.1.1");
    expect(latestPublicTag(releases, true)).toBe("v0.1.3");
    expect(latestPublicTag([release("v0.1.2", { isDraft: true })], true)).toBeUndefined();
  });

  it("releases what is new on main, else promotes the newest prerelease", () => {
    expect(planStable({ tags, releases, unreleased: true })).toEqual({ action: "release" });
    expect(planStable({ tags, releases, unreleased: false })).toEqual({ action: "promote", tag: "v0.1.3" });
    expect(planStable({ tags: [], releases: [], unreleased: true })).toEqual({ action: "release" });
    expect(() => planStable({ tags: [], releases: [], unreleased: false })).toThrow("nothing to release");
  });

  it("promotes exactly the named prerelease, whatever main has", () => {
    expect(planStable({ tags, releases, requested: "v0.1.2", unreleased: true })).toEqual({
      action: "promote",
      tag: "v0.1.2",
    });
  });

  it("has nothing left to do once the release is stable", () => {
    const done = { tags: ["v0.1.0", "v0.1.1"], releases: [stable("v0.1.1"), stable("v0.1.0")], unreleased: false };
    expect(planStable(done)).toEqual({ action: "done", tag: "v0.1.1" });
    expect(planStable({ ...done, requested: "v0.1.1" })).toEqual({ action: "done", tag: "v0.1.1" });
    expect(() => planStable({ ...done, requested: "v0.1.0" })).toThrow("older than v0.1.1");
  });

  it.each<[string, readonly GithubRelease[], string, string]>([
    ["is being built", [release("v0.1.2", { isDraft: true })], "v0.1.2", "not public"],
    ["was withdrawn", [release("v0.1.2", { isDraft: true, isPrerelease: false })], "v0.1.2", "not public"],
    ["has no release", [], "v0.1.2", "not public"],
    ["is a legacy beta", [release("v0.1.2-beta.1")], "v0.1.2-beta.1", "cannot be made stable"],
    ["is older than stable", [release("v0.1.0"), stable("v0.1.1")], "v0.1.0", "not newer than"],
  ])("refuses to promote a version that %s", (_name, list, requested, reason) => {
    const options = { tags: list.map((r) => r.tagName), releases: list, requested, unreleased: false };
    expect(() => planStable(options)).toThrow(reason);
  });

  it("stops instead of promoting an older version while the highest one is not public", () => {
    const building = [release("v0.1.4", { isDraft: true }), ...releases];
    for (const list of [building, releases]) {
      for (const unreleased of [false, true]) {
        expect(() => planStable({ tags: [...tags, "v0.1.4"], releases: list, unreleased })).toThrow(
          "v0.1.4 is not public",
        );
      }
    }
  });

  const done = (conclusion: string) => ({ name: conclusion, status: "completed", conclusion });
  it("waits for unfinished checks and stops on failed or absent ones", () => {
    const running = { name: "test", status: "in_progress", conclusion: null };
    expect(checkState([done("success"), done("skipped"), done("neutral")])).toEqual({ state: "passed" });
    expect(checkState([done("success"), running])).toEqual({ state: "pending", names: ["test"] });
    for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "error"]) {
      expect(checkState([done("success"), running, done(conclusion)])).toEqual({
        state: "failed",
        names: [conclusion],
      });
    }
    expect(checkState([])).toEqual({ state: "missing" });
    expect(checkState([done("skipped")])).toEqual({ state: "missing" });
  });

  it("never lets a check hide the failure of another one with the same name", () => {
    const check = (conclusion: string) => ({ name: "check", status: "completed", conclusion });
    for (const checks of [
      [check("success"), check("failure")],
      [check("failure"), check("success")],
    ]) {
      expect(checkState(checks)).toEqual({ state: "failed", names: ["check"] });
    }
  });

  const old = { waitedMs: 0, commitAgeMs: CHECK_GRACE_MS };
  const fresh = { waitedMs: 0, commitAgeMs: 1000 };
  const graceOver = { waitedMs: CHECK_GRACE_MS, commitAgeMs: CHECK_GRACE_MS };

  it("gives GitHub time to add the checks of a fresh commit", () => {
    expect(nextCheckStep([done("success")], old)).toEqual({ action: "proceed" });
    expect(nextCheckStep([done("success")], fresh).action).toBe("wait");
    expect(nextCheckStep([done("success")], graceOver)).toEqual({ action: "proceed" });
    expect(nextCheckStep([done("success")], { waitedMs: CHECK_GRACE_MS, commitAgeMs: -1000 })).toEqual({
      action: "proceed",
    });
    expect(nextCheckStep([], fresh).action).toBe("wait");
    // An old commit date does not prove an old push.
    expect(nextCheckStep([], old).action).toBe("wait");
    expect(nextCheckStep([], graceOver)).toEqual({ action: "stop", reason: "No check has succeeded" });
    expect(nextCheckStep([done("failure")], fresh).action).toBe("stop");
  });

  it("gives up on checks that do not finish, naming them", () => {
    const running = [{ name: "test", status: "queued", conclusion: null }];
    const at = (waitedMs: number) => nextCheckStep(running, { waitedMs, commitAgeMs: waitedMs });
    expect(at(CHECK_TIMEOUT_MS - 1)).toEqual({ action: "wait", reason: "Unfinished checks: test" });
    expect(at(CHECK_TIMEOUT_MS)).toEqual({
      action: "stop",
      reason: "Gave up after 60 minutes. Unfinished checks: test\nRun the same command again later",
    });
  });

  it("accepts a release only when every file is there and matches", () => {
    const commit = "a".repeat(40);
    const names = ["macos-arm64.zip", "windows-x64.exe", "linux-x64.AppImage", "linux-x64.deb"].map(
      (suffix) => `Mira-v0.1.2-${suffix}`,
    );
    const hash = (i: number) => String(i).repeat(64);
    const assets = [...names, "SHA256SUMS", "mira-update.json"].map((name, i) => ({
      name,
      size: 10,
      digest: `sha256:${hash(i)}`,
    }));
    const manifest = {
      schema: 1,
      version: "0.1.2",
      commit,
      platform: "macos-arm64",
      file: names[0],
      size: 10,
      sha256: hash(0),
      packages: {
        "macos-arm64": { file: names[0], size: 10, sha256: hash(0) },
        "windows-x64": { file: names[1], size: 10, sha256: hash(1) },
      },
    };
    const checksums = names.map((name, i) => `${hash(i)}  ${name}\n`).join("");
    const input = { version: "0.1.2", commit, assets, checksums, manifest: JSON.stringify(manifest) };

    expect(checkReleaseAssets(input).sha256).toBe(hash(0));
    for (const missing of assets) {
      expect(() => checkReleaseAssets({ ...input, assets: assets.filter((a) => a !== missing) })).toThrow(
        `lacks ${missing.name}`,
      );
    }
    expect(() => checkReleaseAssets({ ...input, checksums: checksums.replace(hash(3), hash(9)) })).toThrow(
      "does not match SHA256SUMS",
    );
    for (const wrong of [{ version: "0.1.1" }, { commit: "b".repeat(40) }, { size: 11 }, { sha256: hash(1) }]) {
      const changed = JSON.stringify({
        ...manifest,
        ...wrong,
        packages: {
          ...manifest.packages,
          "macos-arm64": {
            ...manifest.packages["macos-arm64"],
            ...(wrong.size !== undefined ? { size: wrong.size } : {}),
            ...(wrong.sha256 !== undefined ? { sha256: wrong.sha256 } : {}),
          },
        },
      });
      expect(() => checkReleaseAssets({ ...input, manifest: changed })).toThrow("does not describe");
    }
    expect(() =>
      checkReleaseAssets({ ...input, manifest: JSON.stringify({ ...manifest, sha256: hash(1) }) }),
    ).toThrow("must match the top-level manifest fields");
    expect(() =>
      checkReleaseAssets({
        ...input,
        manifest: JSON.stringify({
          ...manifest,
          packages: { ...manifest.packages, "windows-x64": { file: names[1], size: 10, sha256: hash(9) } },
        }),
      }),
    ).toThrow("packages.windows-x64 does not describe");
  });

  it("leaves version commits out of the release notes", () => {
    expect(releaseNotes(["fix: a (#12)", "chore: release v0.1.1-beta.1", ""])).toBe("- fix: a (#12)");
  });

  it("continues from a stable tag whose version commit is not on main", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-release-test-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    const commit = (subject: string) => git("commit", "--quiet", "--allow-empty", "-m", subject);
    try {
      git("init", "--quiet", "--initial-branch=main");
      commit("fix: shipped in 0.1.1 (#1)");
      commit("chore: release v0.1.1-beta.2");
      git("tag", "v0.1.1-beta.2");
      git("checkout", "--quiet", "--detach");
      commit("chore: release v0.1.1");
      git("tag", "v0.1.1");
      git("checkout", "--quiet", "main");
      const changes = (from: string | undefined, to: string) =>
        releaseNotes(git(...changeLogArgs(from, to)).split("\n"));

      const last = latestTag(git("tag", "--list").split("\n"));
      expect(last).toBe("v0.1.1");
      expect(nextVersion("0.1.1", "patch")).toBe("0.1.2");
      expect(changes(last, "main")).toBe("");

      commit("fix: new (#2)");
      expect(changes(last, "main")).toBe("- fix: new (#2)");
      commit("chore: release v0.1.2");
      git("tag", "v0.1.2");
      expect(changes(last, "v0.1.2")).toBe("- fix: new (#2)");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("release progress", () => {
  const withProgress = (run: (progress: ReleaseProgress, read: () => Record<string, unknown>, file: string) => void) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-release-progress-"));
    const file = path.join(dir, ".mira", "release-progress.json");
    vi.useFakeTimers();
    try {
      run(new ReleaseProgress(file), () => JSON.parse(fs.readFileSync(file, "utf8")), file);
    } finally {
      vi.useRealTimers();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("stays fresh during a long step and stops changing once finished", () => {
    withProgress((progress, read) => {
      progress.begin("Mira v0.1.2", ["build", "verify"]);
      const start = read().updatedAt as number;
      vi.advanceTimersByTime(PROGRESS_HEARTBEAT_MS);
      expect(read()).toMatchObject({ status: "running", updatedAt: start + PROGRESS_HEARTBEAT_MS });
      progress.finish("done");
      const finished = read();
      expect(finished).toMatchObject({ status: "done", completedSteps: 2, totalSteps: 2 });
      vi.advanceTimersByTime(PROGRESS_HEARTBEAT_MS * 2);
      expect(read()).toEqual(finished);
    });
  });

  it("keeps the steps of the whole release and names the one that failed", () => {
    withProgress((progress, read) => {
      progress.begin("Mira v0.1.2", ["push", "build", "verify"]);
      progress.begin("Mira v0.1.2", ["build", "verify"]);
      progress.step("build");
      progress.finish("failed");
      expect(read()).toMatchObject({
        status: "failed",
        completedSteps: 1,
        totalSteps: 3,
        groups: [{ status: "done" }, { status: "failed" }, { status: "pending" }],
      });
    });
  });

  it("writes nothing for commands that release nothing", () => {
    withProgress((progress, _read, file) => {
      progress.finish("done");
      expect(fs.existsSync(file)).toBe(false);
    });
  });

  it("does not interrupt a release when the file cannot be written", () => {
    withProgress((_progress, _read, file) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      fs.writeFileSync(path.dirname(file), "");
      const progress = new ReleaseProgress(file);
      progress.begin("Mira v0.1.2", ["build"]);
      progress.finish("done");
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });
  });
});

/**
 * Runs the publishing step of the release workflow against a `gh` that only keeps the two marks of
 * one release, and returns the marks `"<draft> <prerelease>"` afterwards and whether files were uploaded.
 */
function publishStep(before: string | undefined): { marks: string | undefined; uploaded: boolean } {
  const workflow = fs.readFileSync(path.resolve(import.meta.dirname, "../../../.github/workflows/release.yml"), "utf8");
  const script = /- run: \|\n( +if ! marks=[\s\S]*?)\n +env:/.exec(workflow)?.[1];
  if (!script) throw new Error("The publishing step was not found");
  const fakeGh = `
    state=(${before ?? ""})
    uploaded=false
    gh() {
      case "$2" in
        view) [ \${#state[@]} -gt 0 ] && echo "\${state[*]}" >&3 || return 1; return ;;
        create) state=(false false) ;;
        upload) uploaded=true; return ;;
      esac
      for arg in "$@"; do
        case "$arg" in
          --draft|--draft=true) state[0]=true ;;
          --draft=false) state[0]=false ;;
          --prerelease) state[1]=true ;;
          --prerelease=false) state[1]=false ;;
        esac
      done
    }
    trap 'echo "$uploaded \${state[*]}"' EXIT
  `;
  // Inside $(...) stdout is the captured marks, so the fake answers `view` through fd 3.
  const body = script.replace("marks=$(gh ", "marks=$(exec 3>&1; gh ");
  const output = execFileSync("bash", ["-eo", "pipefail", "-c", fakeGh + body], {
    encoding: "utf8",
    env: { ...process.env, TAG: "v0.1.2" },
  });
  const [uploaded, ...marks] = output.trim().split("\n").at(-1)!.split(" ");
  return { marks: marks.join(" ") || undefined, uploaded: uploaded === "true" };
}

describe("release workflow", () => {
  it("publishes a prerelease for a new tag and for a build that was interrupted", () => {
    for (const before of [undefined, "true true"]) {
      expect(publishStep(before)).toEqual({ marks: "false true", uploaded: true });
    }
  });

  it("leaves a published or promoted release alone on a rerun", () => {
    for (const before of ["false true", "false false"]) {
      expect(publishStep(before)).toEqual({ marks: before, uploaded: false });
    }
  });

  it("never republishes a withdrawn release", () => {
    // Both a withdrawn prerelease and a withdrawn stable release end up with these marks.
    const value = (flag: string) => WITHDRAW_FLAGS.find((f) => f.startsWith(flag))!.split("=")[1];
    const withdrawn = `${value("--draft")} ${value("--prerelease")}`;
    expect(publishStep(withdrawn)).toEqual({ marks: withdrawn, uploaded: false });
    const releases = [release("v0.1.2", { isDraft: true, isPrerelease: false }), stable("v0.1.1")];
    for (const requested of [undefined, "v0.1.2"]) {
      const options = { tags: ["v0.1.1", "v0.1.2"], releases, requested, unreleased: false };
      expect(() => planStable(options)).toThrow("not public");
    }
  });
});
