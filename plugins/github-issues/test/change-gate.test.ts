import { describe, expect, it } from "vitest";
import type { ChangeVerdict } from "@mira/ui-api";
import {
  buildChangeGateNotice,
  describeFailedFindings,
  formatGithubApprovedMergeComment,
  formatGithubChangeVerdictComment,
} from "../src/change-gate.ts";

const blocked: ChangeVerdict = {
  key: "github:o/r#1",
  revision: "abcdef1234567890",
  allowed: false,
  findings: [
    { source: "rule:blockedPaths", passed: false, reason: "改动了 .env" },
    { source: "rule:sqlScan", passed: false, reason: "a | b\nc" },
    { source: "rule:blockedLabels", passed: true, reason: "未命中阻断标签" },
  ],
  decidedAt: 0,
};

const allowed: ChangeVerdict = {
  ...blocked,
  allowed: true,
  findings: blocked.findings.map((f) => ({ ...f, passed: true })),
};

describe("change gate PR comment", () => {
  it("lists hit rules first, escapes table cells and points to the request command", () => {
    const body = formatGithubChangeVerdictComment(blocked, 7);
    expect(body).toContain("命中高风险规则");
    expect(body).toContain("敏感路径");
    expect(body).toContain("a \\| b<br>c");
    expect(body.indexOf("命中的高风险规则")).toBeLessThan(body.indexOf("已通过 1 项检查"));
    expect(body).toContain("mira github merge-gate request 7");
  });

  it("says the PR can merge directly when nothing is hit", () => {
    const body = formatGithubChangeVerdictComment(allowed, 7);
    expect(body).toContain("可直接合并");
    expect(body).not.toContain("命中的高风险规则");
    expect(body).not.toContain("merge-gate request");
  });

  it("records the approved commit and merge result", () => {
    const body = formatGithubApprovedMergeComment(blocked, 7, {
      mergeMethod: "squash",
      mergedSha: "1234567890abcdef",
      branchName: "feat/x",
      branchDeleted: true,
    });
    expect(body).toContain("`abcdef12`");
    expect(body).toContain("`12345678`");
    expect(body).toContain("分支 `feat/x` 已删除");
    expect(body).toContain("批准时命中的高风险规则（2 项）");
  });
});

describe("change gate notice", () => {
  it("stays silent when no high-risk rule is hit", () => {
    expect(buildChangeGateNotice(allowed, 1, "https://x/pr/1")).toBeUndefined();
  });

  it("names the hit rules and sends the user to the approval card", () => {
    const notice = buildChangeGateNotice(blocked, 1, "https://x/pr/1");
    expect(notice?.tone).toBe("warning");
    expect(notice?.message).toContain("敏感路径：改动了 .env");
    expect(notice?.channelText).toContain("批准卡片");
    expect(describeFailedFindings(blocked)).toHaveLength(2);
  });
});
