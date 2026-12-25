import { describe, expect, it } from "vitest";
import {
  buildAutoStartPrompt,
  buildBatchIssuesPrompt,
  buildDefaultTriagePrompt,
  buildDeliveryTargetPromptInstruction,
  buildExternalReviewPrompt,
  buildIssuePrompt,
  buildTriageAskStartInstruction,
  type SyncedGithubIssue,
} from "../src/index.ts";

const CJK_RE = /\p{Script=Han}/u;
const issue = {
  number: 7,
  title: "Fix login",
  url: "https://example.com/7",
  body: "",
  labels: ["bug"],
  author: "alice",
} as unknown as SyncedGithubIssue;

/** Backticked commands, tool names and fields the agent must receive verbatim. */
const tokens = (text: string) =>
  [...new Set([...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!))]
    .filter((token) => !CJK_RE.test(token) && !/[<{]/.test(token.replace("<prNumber>", "")))
    .sort();

describe("prompts sent on the user's behalf follow the interface language", () => {
  it.each(["zh", "en"] as const)("renders every start prompt in %s", (language) => {
    const prompts = [
      buildIssuePrompt(issue, "a/b", "minimal", false, { language }),
      buildIssuePrompt(issue, "a/b", "full", false, { language }),
      buildBatchIssuesPrompt([issue], "a/b", "minimal", false, language),
      buildBatchIssuesPrompt([issue], "a/b", "full", false, language),
      buildAutoStartPrompt("", [issue], "a/b", "full", language),
      buildDefaultTriagePrompt(issue, "marker", language),
      buildTriageAskStartInstruction(issue, 60, "mira github start 7", language),
      buildExternalReviewPrompt(issue, "a/b", language),
      buildDeliveryTargetPromptInstruction("pr", language),
      buildDeliveryTargetPromptInstruction("auto", language),
    ];
    for (const prompt of prompts) {
      expect(CJK_RE.test(prompt), prompt).toBe(language === "zh");
    }
  });

  it("keeps commands and protocol identifiers identical in both versions", () => {
    for (const build of [
      (l: "zh" | "en") => buildDeliveryTargetPromptInstruction("pr", l),
      (l: "zh" | "en") => buildDeliveryTargetPromptInstruction("auto", l),
      (l: "zh" | "en") => buildDefaultTriagePrompt(issue, "marker", l),
      (l: "zh" | "en") => buildExternalReviewPrompt(issue, "a/b", l),
    ]) {
      expect(tokens(build("en"))).toEqual(tokens(build("zh")));
    }
  });

  it("sends a customized auto-start instruction verbatim", () => {
    expect(buildAutoStartPrompt("开工", [], "a/b", "minimal", "en")).toBe("Start work");
    expect(buildAutoStartPrompt("先修 bug", [], "a/b", "minimal", "en")).toBe("先修 bug");
  });
});
