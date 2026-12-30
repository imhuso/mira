import { describe, expect, it } from "vitest";
import {
  extractRepoIssueNumbersFromMetadata,
  extractSessionIssueSignals,
  isIssueSessionMetadata,
  isIssueSourceRecord,
} from "../src/index.ts";

describe("issue-api session metadata helpers", () => {
  it("recognizes issue sources and session metadata without provider hardcoding", () => {
    expect(isIssueSourceRecord({ kind: "issue", itemId: "local:12" })).toBe(true);
    expect(isIssueSourceRecord({ kind: "github-issue", number: 42 })).toBe(true);
    expect(isIssueSourceRecord({ pluginId: "github-issues", itemId: "42" })).toBe(true);
    expect(isIssueSourceRecord({ pageId: "issue.board" })).toBe(true);
    expect(isIssueSourceRecord({ itemId: "linear:ENG-12" })).toBe(true);
    expect(isIssueSourceRecord({ kind: "automation", pluginId: "foo" })).toBe(false);

    expect(isIssueSessionMetadata({ issueProviderId: "local" })).toBe(true);
    expect(isIssueSessionMetadata({ issueId: "github:acme/demo#7" })).toBe(true);
    expect(isIssueSessionMetadata({ issueIds: ["local:3"] })).toBe(true);
    expect(
      isIssueSessionMetadata({
        sources: [{ pluginId: "any-plugin", kind: "issue", itemId: "custom:9" }],
      }),
    ).toBe(true);
    expect(isIssueSessionMetadata({ automationId: "auto-1" })).toBe(false);
    expect(isIssueSessionMetadata(undefined)).toBe(false);
  });

  it("extracts provider-agnostic issue refs, numbers, and fallback title", () => {
    const gh = extractSessionIssueSignals({
      issueId: "github:acme/demo#2541",
      issueProviderId: "github",
      issueKey: "acme/demo#2541",
      issueTitle: "Payment links",
    });
    expect(gh).toEqual({
      refs: [{ providerId: "github", key: "acme/demo#2541", number: 2541 }],
      issueNumbers: [2541],
      sourceTitle: "Payment links",
    });

    const local = extractSessionIssueSignals({
      issueId: "local:12",
      issueProviderId: "local",
      issueKey: "12",
      source: { kind: "issue", itemId: "local:12", title: "Local task" },
    });
    expect(local).toEqual({
      refs: [{ providerId: "local", key: "12", number: 12 }],
      issueNumbers: [12],
      sourceTitle: "Local task",
    });

    const legacy = extractSessionIssueSignals({
      issueNumbers: [77, 88],
      source: { kind: "github-issue", number: 77, title: "Legacy" },
    });
    expect(legacy).toEqual({
      refs: [
        { key: "77", number: 77 },
        { key: "88", number: 88 },
      ],
      issueNumbers: [77, 88],
      sourceTitle: "Legacy",
    });
  });

  it("extracts repo-scoped #N issue numbers while ignoring bare local keys", () => {
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueId: "github:acme/demo#42",
        issueKey: "acme/demo#42",
      }),
    ).toEqual([42]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueId: "local:12",
        issueProviderId: "local",
        issueKey: "12",
      }),
    ).toEqual([]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueNumbers: [5, 9],
      }),
    ).toEqual([5, 9]);
  });
});
