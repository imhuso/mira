import { describe, expect, it } from "vitest";
import {
  evaluateTeamModeSuggestion,
  shouldSuggestTeamMode,
} from "../src/team-classifier.ts";

describe("team mode suggestion signals", () => {
  it("keeps a small single-file fix non-suggested", () => {
    expect(shouldSuggestTeamMode("修一下 packages/app/src/foo.ts 里的拼写错误")).toBe(false);
  });

  it("suggests team mode for multi-issue or cross-module work", () => {
    expect(shouldSuggestTeamMode("处理 #12 和 #34 两个问题")).toBe(true);
    expect(
      shouldSuggestTeamMode(
        "改 packages/app/src/a.ts、plugins/github-issues/src/b.ts 和 apps/desktop/src/c.tsx",
      ),
    ).toBe(true);
  });

  it("does not count PR references as issues", () => {
    expect(evaluateTeamModeSuggestion("review PR #12 and fix it").signals.issueCount).toBe(0);
  });
});
