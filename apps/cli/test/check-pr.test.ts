import { describe, expect, it } from "vitest";
import {
  checkClaims,
  type Claim,
  type Git,
  linkedIssues,
  readClaim,
} from "../../../scripts/check-pr.ts";

const REPO = "imhuso/mira";

const held = (branch?: string): Claim => ({ state: "claimed", branch });

function check(body: string, claims: Record<string, Claim>, headRepo = REPO) {
  return checkClaims({
    body,
    headRef: "ci/topic",
    headRepo,
    repo: REPO,
    read: (issue) => claims[issue] ?? { state: "unclaimed" },
  });
}

/** A remote holding one claim record for issue 1. */
function remote(record: string): Git {
  return ([command]) => ({
    ok: true,
    stderr: "",
    stdout:
      command === "ls-remote"
        ? "abc123\trefs/claims/issue-1\n"
        : command === "cat-file"
          ? `tree 0\nauthor a\n\n${record}`
          : "",
  });
}

describe("PR claim check", () => {
  it("passes when the claim names the head branch", () => {
    expect(check("Closes #1", { "1": held("ci/topic") })).toEqual([]);
  });

  it("fails an unclaimed issue, another branch and a record without a branch", () => {
    expect(check("Closes #1", {})[0]).toMatch(/#1 is not claimed.*claim acquire 1 --branch ci\/topic/);
    expect(check("Closes #1", { "1": held("perf/other") })[0]).toMatch(
      /#1 is claimed by branch perf\/other.*claim handover 1 --branch ci\/topic/,
    );
    expect(check("Closes #1", { "1": held() })[0]).toMatch(/names no branch/);
  });

  it("passes when the description links no issue", () => {
    expect(check("See #1", { "1": held("ci/topic") })).toEqual([]);
    expect(check("", {})).toEqual([]);
    expect(check("Closes other/repo#1", {})).toEqual([]);
  });

  it("skips forks", () => {
    expect(check("", {}, "someone/mira")).toEqual([]);
  });

  it("requires every closed issue to match, whatever Refs says", () => {
    const problems = check("Closes #1\nfixes: #2\nRefs #1", { "1": held("ci/topic") });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("#2");
  });

  it("needs one matching issue when the description only refers", () => {
    expect(check("Refs #1\nRefs #2", { "2": held("ci/topic") })).toEqual([]);
    expect(check("Refs #1\nRefs #2", {})).toHaveLength(2);
  });

  it("reads GitHub keywords and ignores comments, code and other repositories", () => {
    const body = [
      "Closed #1, RESOLVES: imhuso/mira#2 and Refs IMHUSO/Mira#3",
      "Closes other/repo#4",
      "<!-- Closes #5 -->",
      "`Closes #6` and ``a ` Closes #7``",
      "```text\nCloses #8\n```",
      "~~~\nCloses #9\n~~~",
      "",
      "    Closes #10",
      "",
      "- item",
      "",
      "    Closes #11",
      "prefixes #12",
      "```Closes #13``` then Fix #14",
    ].join("\r\n");
    expect(linkedIssues(body, REPO)).toEqual({ closes: ["1", "2", "11", "14"], refs: ["3"] });
  });

  it("reads only the branch, and passes an expired lease on the same branch", () => {
    const claim = readClaim(
      "1",
      remote("owner=secret\nbranch=ci/topic\nexpires=2000-01-01T00:00:00.000Z\n"),
    );
    expect(claim).toEqual(held("ci/topic"));
    expect(check("Closes #1", { "1": claim })).toEqual([]);
  });

  it("retries a failed read once", () => {
    const working = remote("branch=ci/topic\n");
    let calls = 0;
    const flaky: Git = (args) =>
      calls++ === 0 ? { ok: false, stdout: "", stderr: "reset" } : working(args);
    expect(readClaim("1", flaky)).toEqual(held("ci/topic"));
  });

  it("reports an unreadable claim as such, on one line", () => {
    const down: Git = () => ({ ok: false, stdout: "", stderr: "fatal: offline\n::error::x" });
    const problems = check("Closes #1", { "1": readClaim("1", down) });
    expect(problems[0]).toContain("Could not read the claim of issue #1");
    expect(problems[0]).not.toContain("not claimed");
    expect(problems[0]).not.toContain("\n");
  });
});
