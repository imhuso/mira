import { describe, expect, it } from "vitest";
import {
  extractMenuSelectModifierEvent,
  getSessionPullRequestLink,
  getSessionPullRequestLinks,
  getSessionSourceBinding,
  getSessionSourceBindings,
  isExternalOpenModifierEvent,
  isGithubIssueSourceBinding,
  resolveProjectPluginPageExternalUrl,
  resolveSessionSourceExternalUrl,
  resolveSessionSourceFilterHint,
} from "../src/lib/session-links.ts";

describe("session-links 1-to-N bindings", () => {
  it("parses plural sources and pullRequests while deduplicating and preserving backward compatibility", () => {
    const multiSession = {
      metadata: {
        source: {
          pluginId: "github-issues",
          pageId: "github.issues",
          itemId: "101",
          kind: "github-issue",
          label: "#101",
          title: "First issue",
          workStatus: "done",
        },
        sources: [
          {
            pluginId: "github-issues",
            pageId: "github.issues",
            itemId: "101",
            kind: "github-issue",
            label: "#101",
            title: "First issue",
            workStatus: "done",
          },
          {
            pluginId: "github-issues",
            pageId: "github.issues",
            itemId: "102",
            kind: "github-issue",
            label: "#102",
            title: "Second issue",
            workStatus: "in_progress",
          },
          {
            pluginId: "github-issues",
            pageId: "github.issues",
            itemId: "101",
            kind: "github-issue",
            label: "#101",
          },
        ],
        pullRequests: [
          {
            number: 201,
            url: "https://github.com/acme/demo/pull/201",
            state: "merged",
            title: "fix: first",
            issueNumbers: [101],
          },
          {
            number: 202,
            url: "https://github.com/acme/demo/pull/202",
            state: "open",
            title: "feat: second",
            issueNumbers: [102],
          },
        ],
      },
    };

    const sources = getSessionSourceBindings(multiSession);
    expect(sources).toHaveLength(2);
    expect(sources.map((s) => s.label)).toEqual(["#101", "#102"]);
    expect(sources[0]?.workStatus).toBe("done");
    expect(sources[1]?.workStatus).toBe("in_progress");
    expect(getSessionSourceBinding(multiSession)?.label).toBe("#101");

    const prs = getSessionPullRequestLinks(multiSession);
    expect(prs).toHaveLength(2);
    expect(prs.map((p) => p.number)).toEqual([201, 202]);
    expect(prs[0]?.issueNumbers).toEqual([101]);
    expect(getSessionPullRequestLink(multiSession)?.number).toBe(201);
  });

  it("falls back to legacy singular source and pullRequest when plural arrays are absent", () => {
    const legacySession = {
      metadata: {
        source: {
          pluginId: "github-issues",
          pageId: "github.issues",
          itemId: "77",
          kind: "github-issue",
          label: "#77",
        },
        pullRequest: {
          number: 309,
          url: "https://github.com/acme/demo/pull/309",
          state: "open",
        },
      },
    };

    expect(getSessionSourceBindings(legacySession).map((s) => s.label)).toEqual([
      "#77",
    ]);
    expect(
      getSessionPullRequestLinks(legacySession).map((p) => p.number),
    ).toEqual([309]);
  });
});

describe("topbar GitHub Cmd+Click external URL helpers", () => {
  it("detects metaKey and ctrlKey modifiers", () => {
    expect(isExternalOpenModifierEvent({ metaKey: true })).toBe(true);
    expect(isExternalOpenModifierEvent({ ctrlKey: true })).toBe(true);
    expect(isExternalOpenModifierEvent({ metaKey: false, ctrlKey: false })).toBe(
      false,
    );
    expect(isExternalOpenModifierEvent(null)).toBe(false);
    expect(isExternalOpenModifierEvent(undefined)).toBe(false);
  });

  it("extracts originalEvent from Radix menu select CustomEvent", () => {
    const customEvent = {
      detail: { originalEvent: { metaKey: true, ctrlKey: false } },
    } as unknown as Event;
    expect(
      isExternalOpenModifierEvent(extractMenuSelectModifierEvent(customEvent)),
    ).toBe(true);

    const plainEvent = { metaKey: false, ctrlKey: true } as unknown as Event;
    expect(
      isExternalOpenModifierEvent(extractMenuSelectModifierEvent(plainEvent)),
    ).toBe(true);
  });

  it("resolves bound source external URL from explicit url or github-issue repo/number", () => {
    expect(
      resolveSessionSourceExternalUrl({
        pluginId: "github-issues",
        pageId: "github.issues",
        itemId: "42",
        kind: "github-issue",
        label: "#42",
        url: " https://github.com/acme/demo/issues/42 ",
      }),
    ).toBe("https://github.com/acme/demo/issues/42");

    expect(
      resolveSessionSourceExternalUrl({
        pluginId: "github-issues",
        pageId: "github.issues",
        itemId: "42",
        kind: "github-issue",
        label: "#42",
        repo: "acme/demo",
        number: 42,
      }),
    ).toBe("https://github.com/acme/demo/issues/42");

    expect(
      resolveSessionSourceExternalUrl({
        pluginId: "github-issues",
        pageId: "github.issues",
        itemId: "auto",
        kind: "github-auto-start",
        label: "Auto",
      }),
    ).toBeNull();
  });

  it("resolves project plugin page external URL with document, bound repo, and workspace path fallbacks", () => {
    expect(
      resolveProjectPluginPageExternalUrl({
        pageId: "github.issues",
        document: { externalUrl: "https://github.com/acme/custom/issues" },
        workspaceCwd: "/Users/dev/github.com/acme/demo",
      }),
    ).toBe("https://github.com/acme/custom/issues");

    expect(
      resolveProjectPluginPageExternalUrl({
        pageId: "github.issues",
        boundSources: [
          {
            pluginId: "github-issues",
            pageId: "github.issues",
            itemId: "12",
            kind: "github-issue",
            label: "#12",
            repo: "acme/from-source",
          },
        ],
        workspaceCwd: "/Users/dev/local-folder",
      }),
    ).toBe("https://github.com/acme/from-source/issues");

    expect(
      resolveProjectPluginPageExternalUrl({
        pageId: "github.issues",
        boundPrs: [
          {
            number: 9,
            url: "https://github.com/acme/from-pr/pull/9",
            state: "open",
            repo: "acme/from-pr",
          },
        ],
      }),
    ).toBe("https://github.com/acme/from-pr/issues");

    expect(
      resolveProjectPluginPageExternalUrl({
        pageId: "github.issues",
        workspaceCwd: "/Users/alice/Workspace/github.com/acme/demo",
      }),
    ).toBe("https://github.com/acme/demo/issues");

    expect(
      resolveProjectPluginPageExternalUrl({
        pageId: "github.issues",
        workspaceCwd: "/Users/dev/local-only-project",
      }),
    ).toBeNull();

    expect(
      resolveProjectPluginPageExternalUrl({
        pageId: "other.page",
        workspaceCwd: "/Users/alice/Workspace/github.com/acme/demo",
      }),
    ).toBeNull();
  });

  it("parses unified issue-board GitHub sources and keeps mode and filter hints", () => {
    const binding = getSessionSourceBinding({
      metadata: {
        source: {
          pluginId: "issue-board",
          pageId: "issue.board",
          itemId: "github:acme/demo#42",
          kind: "issue",
          label: "#acme/demo#42",
          title: "Unified issue",
          mode: "work",
          workStatus: "in_progress",
        },
      },
    });
    expect(binding).toMatchObject({
      pluginId: "issue-board",
      pageId: "issue.board",
      itemId: "github:acme/demo#42",
      kind: "issue",
      label: "#42",
      mode: "work",
      workStatus: "in_progress",
    });
    expect(isGithubIssueSourceBinding(binding)).toBe(true);
    expect(resolveSessionSourceFilterHint(binding)).toBe("in_progress");
    expect(resolveSessionSourceExternalUrl(binding)).toBe(
      "https://github.com/acme/demo/issues/42",
    );

    const batch = getSessionSourceBindings({
      metadata: {
        sources: [
          {
            pluginId: "issue-board",
            pageId: "issue.board",
            itemId: "github:acme/demo#101",
            kind: "issue",
            label: "#acme/demo#101",
            title: "First",
            workStatus: "done",
          },
          {
            pluginId: "issue-board",
            pageId: "issue.board",
            itemId: "github:acme/demo#102",
            kind: "issue",
            label: "#acme/demo#102",
            title: "Second",
            workStatus: "in_progress",
          },
        ],
      },
    });
    expect(batch.map((item) => resolveSessionSourceExternalUrl(item))).toEqual([
      "https://github.com/acme/demo/issues/101",
      "https://github.com/acme/demo/issues/102",
    ]);
    expect(batch.map((item) => resolveSessionSourceFilterHint(item))).toEqual([
      "done",
      "in_progress",
    ]);

    const localIssue = getSessionSourceBinding({
      metadata: {
        source: {
          pluginId: "issue-board",
          pageId: "issue.board",
          itemId: "local:1",
          kind: "issue",
          label: "#1",
          title: "Local issue",
        },
      },
    });
    expect(localIssue).not.toBeNull();
    expect(isGithubIssueSourceBinding(localIssue)).toBe(false);
    expect(resolveSessionSourceExternalUrl(localIssue)).toBeNull();
    expect(resolveSessionSourceFilterHint(localIssue)).toBeUndefined();

    const boardOff = getSessionSourceBinding({
      metadata: {
        source: {
          pluginId: "github-issues",
          pageId: "github.issues",
          itemId: "github:acme/demo#42",
          kind: "issue",
          repo: "acme/demo",
          number: 42,
          label: "#42",
          workStatus: "in_progress",
        },
      },
    });
    expect(isGithubIssueSourceBinding(boardOff)).toBe(true);
    expect(resolveSessionSourceFilterHint(boardOff)).toBe("in_progress");
    expect(resolveSessionSourceExternalUrl(boardOff)).toBe(
      "https://github.com/acme/demo/issues/42",
    );
  });

  it("synthesizes bindings from top-level unified issue metadata", () => {
    const single = getSessionSourceBindings({
      metadata: {
        issueId: "github:acme/platform#7",
        issueIds: ["github:acme/platform#7"],
        issueProviderId: "github",
        issueKey: "acme/platform#7",
        issueKeys: ["acme/platform#7"],
        issueTitle: "Top-level issue",
        mode: "triage",
      },
    });
    expect(single).toEqual([
      {
        pluginId: "issue-board",
        pageId: "issue.board",
        itemId: "github:acme/platform#7",
        kind: "issue",
        repo: "acme/platform",
        number: 7,
        label: "#7",
        title: "Top-level issue",
        url: "https://github.com/acme/platform/issues/7",
        mode: "triage",
      },
    ]);

    const batch = getSessionSourceBindings({
      metadata: {
        issueIds: ["github:acme/platform#7", "github:acme/platform#8"],
        issueProviderId: "github",
        issueKeys: ["acme/platform#7", "acme/platform#8"],
        issueTitle: "Batch title",
      },
    });
    expect(batch.map((item) => `${item.itemId}:${item.label}`)).toEqual([
      "github:acme/platform#7:#7",
      "github:acme/platform#8:#8",
    ]);
    expect(getSessionSourceBindings({
      metadata: {
        issueId: "local:9",
        issueProviderId: "local",
        issueKey: "9",
      },
    })).toEqual([]);
  });
});
