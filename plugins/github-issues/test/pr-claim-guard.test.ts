import { describe, expect, it } from "vitest";
import { extractIssuesFromTaskPayload } from "../src/guard.ts";

describe("extractIssuesFromTaskPayload PR filtering", () => {
  it("skips single and enumerated PR references while keeping issue references", () => {
    const payload = {
      prompt: [
        "部署配套清单包含 PR #3037、#3061、#3003 和 PR #3010 / #3011。",
        "同时参见 PR#4001 和 Pull Request #4002, #4003。",
        "需要修复的 Issue #886 与 #885。",
      ].join("\n"),
    };
    expect(extractIssuesFromTaskPayload(payload)).toEqual([885, 886]);
  });

  it("skips Chinese conjunctions and repo-qualified PR references", () => {
    expect(
      extractIssuesFromTaskPayload({
        prompt: "参考 acme/demo#3037? 不，是 PR acme/demo#3037 和 #3061，处理 #123。",
      }),
    ).toEqual([123, 3037]);
  });
});
