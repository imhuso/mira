import { describe, expect, it } from "vitest";
import {
  extractRepoIssueNumbersFromMetadata,
  extractSessionIssueSignals,
  isIssueSessionMetadata,
  isIssueSourceRecord,
} from "../src/index.ts";

describe("issue-api session metadata helpers", () => {
  it("recognizes legacy and current issue sources without provider hardcoding", () => {
    expect(isIssueSourceRecord({ kind: "issue", itemId: "local:12" })).toBe(true);
    expect(isIssueSourceRecord({ kind: "github-issue", number: 42 })).toBe(true);
    expect(isIssueSourceRecord({ pluginId: "github-issues", itemId: "42" })).toBe(true);
    expect(isIssueSourceRecord({ pluginId: "github-issues", repo: "acme/demo", number: 42 })).toBe(
      true,
    );
    expect(isIssueSourceRecord({ pluginId: "issue-board", number: 42 })).toBe(true);
    expect(isIssueSourceRecord({ pageId: "issue.board" })).toBe(true);
    expect(
      isIssueSourceRecord({
        pluginId: "github-issues",
        pageId: "github.issues",
        itemId: "github:acme/demo#42",
        kind: "issue",
      }),
    ).toBe(true);
    expect(isIssueSourceRecord({ itemId: "linear:ENG-12" })).toBe(true);
    expect(isIssueSourceRecord({ kind: "automation", pluginId: "foo" })).toBe(false);

    expect(isIssueSessionMetadata({ issueProviderId: "local" })).toBe(true);
    expect(isIssueSessionMetadata({ issueId: "github:acme/demo#7" })).toBe(true);
    expect(isIssueSessionMetadata({ issueIds: ["local:3"] })).toBe(true);
    expect(isIssueSessionMetadata({ issueKey: "acme/demo#7" })).toBe(true);
    expect(isIssueSessionMetadata({ issueNumbers: [7] })).toBe(true);
    expect(isIssueSessionMetadata({ issueNumbers: [] })).toBe(false);
    expect(isIssueSessionMetadata({ source: { kind: "github-issue", number: 7 } })).toBe(true);
    expect(isIssueSessionMetadata({ source: { pluginId: "github-issues", number: 7 } })).toBe(
      true,
    );
    expect(isIssueSessionMetadata({ source: { pluginId: "issue-board", number: 7 } })).toBe(true);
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

    const keyOnly = extractSessionIssueSignals({
      issueKey: "acme/demo#15",
    });
    expect(keyOnly).toEqual({
      refs: [{ key: "acme/demo#15", number: 15 }],
      issueNumbers: [15],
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

    const legacyKind = extractSessionIssueSignals({
      source: { kind: "github-issue", number: 77, title: "Legacy kind" },
    });
    expect(legacyKind).toEqual({
      refs: [{ key: "77", number: 77 }],
      issueNumbers: [77],
      sourceTitle: "Legacy kind",
    });

    const legacyPlugin = extractSessionIssueSignals({
      source: { pluginId: "github-issues", repo: "acme/demo", number: 19 },
    });
    expect(legacyPlugin).toEqual({
      refs: [{ key: "acme/demo#19", number: 19 }],
      issueNumbers: [19],
    });

    const legacyBoardPlugin = extractSessionIssueSignals({
      source: { pluginId: "issue-board", number: 21 },
    });
    expect(legacyBoardPlugin).toEqual({
      refs: [{ key: "21", number: 21 }],
      issueNumbers: [21],
    });

    const legacyNumbers = extractSessionIssueSignals({
      issueNumbers: [77, 88],
      source: { kind: "github-issue", number: 77, title: "Legacy" },
    });
    expect(legacyNumbers).toEqual({
      refs: [
        { key: "77", number: 77 },
        { key: "88", number: 88 },
      ],
      issueNumbers: [77, 88],
      sourceTitle: "Legacy",
    });

    const boardOff = extractSessionIssueSignals({
      source: {
        pluginId: "github-issues",
        pageId: "github.issues",
        itemId: "github:acme/demo#33",
        kind: "issue",
      },
    });
    expect(boardOff).toEqual({
      refs: [{ providerId: "github", key: "acme/demo#33", number: 33 }],
      issueNumbers: [33],
    });

    const upgraded = extractSessionIssueSignals({
      issueKey: "acme/demo#44",
      source: {
        pluginId: "issue-board",
        pageId: "issue.board",
        itemId: "github:acme/demo#44",
        kind: "issue",
      },
    });
    expect(upgraded).toEqual({
      refs: [{ providerId: "github", key: "acme/demo#44", number: 44 }],
      issueNumbers: [44],
    });

    const autoStart = extractSessionIssueSignals({
      source: {
        pluginId: "github-issues",
        pageId: "github.issues",
        itemId: "auto",
        kind: "github-auto-start",
      },
    });
    expect(autoStart).toEqual({
      refs: [],
      issueNumbers: [],
    });
  });

  it("extracts repo-scoped owner/repo#N issue numbers while excluding other providers", () => {
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueId: "github:acme/demo#42",
        issueKey: "acme/demo#42",
      }),
    ).toEqual([42]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueKey: "acme/demo#43",
      }),
    ).toEqual([43]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueId: "gitlab:group/sub/repo#55",
        issueKey: "group/sub/repo#55",
      }),
    ).toEqual([55]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueId: "local:12",
        issueProviderId: "local",
        issueKey: "12",
      }),
    ).toEqual([]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueId: "local:12",
        issueProviderId: "local",
        issueKey: "12",
        issueNumbers: [12],
      }),
    ).toEqual([]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueId: "linear:ENG-12",
        issueKey: "ENG-12",
      }),
    ).toEqual([]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueId: "other:proj#12",
        issueKey: "proj#12",
      }),
    ).toEqual([]);
    expect(
      extractRepoIssueNumbersFromMetadata(
        {
          issueId: "other:acme/demo#42",
          issueProviderId: "other",
          issueKey: "acme/demo#42",
          issueNumbers: [42],
        },
        { excludeProviderIds: new Set(["other"]) },
      ),
    ).toEqual([]);
    expect(
      extractRepoIssueNumbersFromMetadata(
        {
          issueProviderId: "local",
          issueNumbers: [12],
        },
        { excludeProviderIds: new Set(["local"]) },
      ),
    ).toEqual([]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueId: "github:acme/demo#42",
        issueIds: ["github:acme/demo#42", "local:12"],
        issueNumbers: [42, 12],
      }),
    ).toEqual([42]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        source: { pluginId: "issue-board", itemId: "local:12", number: 12 },
        issueNumbers: [12],
      }),
    ).toEqual([]);
    expect(
      extractRepoIssueNumbersFromMetadata({
        issueNumbers: [5, 9],
      }),
    ).toEqual([5, 9]);
  });
});
