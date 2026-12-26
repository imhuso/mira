import type { IssueDetail } from "@mira/issue-api";
import { expect, it } from "vitest";
import { buildIssuePrompt, buildIssueTriagePrompt } from "../src/index.ts";

const detail: IssueDetail = {
  id: "local:1",
  ref: { providerId: "local", key: "1" },
  key: "1",
  providerId: "local",
  title: "Fix login",
  status: "ready",
  labels: ["bug", "ui"],
  parent: "2",
  blockedBy: ["3"],
  updatedAt: "2026-12-22T00:00:00.000Z",
  body: "",
  comments: [{ author: "alice", body: "ok", createdAt: "2026-12-22" }],
};

it.each(["zh", "en"] as const)("renders board start and triage prompts in %s", (language) => {
  const base = { providerLabel: "Local", cwd: "/repo" };
  for (const prompt of [
    buildIssuePrompt(detail, { ...base, promptMode: "minimal" }, language),
    buildIssuePrompt(detail, { ...base, promptMode: "full" }, language),
    buildIssueTriagePrompt(detail, { ...base, marker: "mira-triage" }, language),
  ]) {
    expect(/\p{Script=Han}/u.test(prompt), prompt).toBe(language === "zh");
    expect(prompt).toContain("/repo");
  }
});
