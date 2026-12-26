import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { SessionSwitcher } from "../src/components/SessionSwitcher.tsx";
import {
  findRootParentSession,
  formatShortSessionId,
  matchesSessionIdQuery,
  matchSessionIdQueryRank,
} from "../src/lib/session-id-search.ts";
import {
  buildPaletteThreads,
  buildSessionSwitcherItems,
} from "../src/lib/session-switcher-search.ts";
import type { SessionSummary } from "../src/store/session-store.ts";

function makeSession(
  id: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  const createdAt = overrides.createdAt ?? 1000;
  return {
    id,
    runtimeId: "stub",
    cwd: "/tmp/mira",
    status: "idle",
    createdAt,
    lastActiveAt: overrides.lastActiveAt ?? createdAt,
    ...overrides,
  };
}

describe("Session ID matching & SessionSwitcher", () => {
  const uuid = "01020304-5678-7abc-8def-111122223333";

  it("ranks exact, prefix, substring, #prefix, backticked, and compact UUID matches", () => {
    expect(matchSessionIdQueryRank(uuid, uuid)).toBe(0);
    expect(matchSessionIdQueryRank(uuid, `\`${uuid}\``)).toBe(0);
    expect(
      matchSessionIdQueryRank(uuid, "0102030456787abc8def111122223333"),
    ).toBe(0);
    expect(matchSessionIdQueryRank(uuid, "01020304")).toBe(1);
    expect(matchSessionIdQueryRank(uuid, "#0102")).toBe(1);
    expect(matchSessionIdQueryRank(uuid, "111122223333")).toBe(2);
    expect(matchSessionIdQueryRank(uuid, "5678-7abc")).toBe(2);

    // Short non-UUID IDs still match exact or >=3 prefix
    expect(matchSessionIdQueryRank("s-1", "s-1")).toBe(0);
    expect(matchSessionIdQueryRank("pi-sess-42", "pi-")).toBe(1);

    // Short generic queries do not false-match hex UUIDs
    expect(matchesSessionIdQuery(uuid, "a")).toBe(false);
    expect(matchesSessionIdQuery(uuid, "de")).toBe(false);
    expect(matchesSessionIdQuery(uuid, "010")).toBe(false);
    expect(matchesSessionIdQuery(uuid, "01020304 extra")).toBe(false);
  });

  it("formats short session IDs and resolves root parent sessions safely", () => {
    expect(formatShortSessionId(uuid)).toBe("01020304");
    expect(formatShortSessionId("sess-42")).toBe("sess-42");

    const sessions = [
      { id: "root-1" },
      { id: "mid-1", parentSessionId: "root-1" },
      { id: "leaf-1", parentSessionId: "mid-1" },
    ];
    expect(findRootParentSession(sessions[2]!, sessions)?.id).toBe("root-1");
    expect(findRootParentSession(sessions[0]!, sessions)).toBeNull();
  });

  it("renders SessionSwitcher with session ID search placeholder when open", () => {
    const closedHtml = renderToStaticMarkup(
      createElement(SessionSwitcher, {
        open: false,
        onOpenChange: () => {},
      }),
    );
    expect(closedHtml).toBe("");

    const openHtml = renderToStaticMarkup(
      createElement(SessionSwitcher, {
        open: true,
        onOpenChange: () => {},
      }),
    );
    expect(openHtml).toContain('role="dialog"');
    expect(openHtml).toContain("ID");
  });

  it("excludes child sessions on empty query, but includes child matches on non-empty query in SessionSwitcher", () => {
    const root = makeSession("root-1", {
      title: "Release pipeline",
      lastActiveAt: 3000,
    });
    const childByTitle = makeSession("child-1", {
      parentSessionId: "root-1",
      title: "Audit changelog entries",
      metadata: { agentName: "release-auditor" },
      lastActiveAt: 2500,
    });
    const childByContent = makeSession("child-2", {
      parentSessionId: "root-1",
      metadata: { agentName: "smoke-runner" },
      searchSnippet: "verified canary deployment step",
      lastActiveAt: 2000,
    });
    const sessions = [root, childByTitle, childByContent];

    // Empty query keeps only root sessions
    const emptyItems = buildSessionSwitcherItems({
      query: "",
      sessions,
      searchResults: null,
      sessionTitles: {},
      hasMessagesBySession: {},
    });
    expect(emptyItems.map((s) => s.id)).toEqual(["root-1"]);

    // Remote FTS hits for child sessions (title or content) are kept and selectable
    const remoteItems = buildSessionSwitcherItems({
      query: "canary",
      sessions,
      searchResults: [childByContent],
      sessionTitles: {},
      hasMessagesBySession: {},
    });
    expect(remoteItems.map((s) => s.id)).toEqual(["child-2"]);

    // Local title, agentName, and parent+child multi-token queries match child sessions
    const byChildTitle = buildSessionSwitcherItems({
      query: "Audit changelog",
      sessions,
      searchResults: [],
      sessionTitles: {},
      hasMessagesBySession: {},
    });
    expect(byChildTitle.map((s) => s.id)).toEqual(["child-1"]);

    const byAgentName = buildSessionSwitcherItems({
      query: "smoke-runner",
      sessions,
      searchResults: null,
      sessionTitles: {},
      hasMessagesBySession: {},
    });
    expect(byAgentName.map((s) => s.id)).toEqual(["child-2"]);

    const byParentAndAgent = buildSessionSwitcherItems({
      query: "Release release-auditor",
      sessions,
      searchResults: [],
      sessionTitles: {},
      hasMessagesBySession: {},
    });
    expect(byParentAndAgent.map((s) => s.id)).toEqual(["child-1"]);
  });

  it("includes child sessions when searching in CommandPalette while keeping empty lists root-only", () => {
    const root = makeSession("root-1", { title: "Main thread", createdAt: 2000 });
    const activeChild = makeSession("child-1", {
      parentSessionId: "root-1",
      title: "Subagent CSS fix",
      createdAt: 2500,
    });
    const archivedChild = makeSession("child-arch", {
      parentSessionId: "root-1",
      title: "Archived subagent task",
      archived: true,
      archivedAt: 2600,
    });
    const sessions = [root, activeChild, archivedChild];

    expect(
      buildPaletteThreads({
        query: "",
        archived: false,
        sessions,
        sessionTitles: {},
        hasMessagesBySession: {},
        emptyLimit: 8,
      }).map((s) => s.id),
    ).toEqual(["root-1"]);

    expect(
      buildPaletteThreads({
        query: "CSS",
        archived: false,
        sessions,
        sessionTitles: {},
        hasMessagesBySession: {},
      }).map((s) => s.id),
    ).toEqual(["child-1", "root-1"]);

    expect(
      buildPaletteThreads({
        query: "Archived",
        archived: true,
        sessions,
        sessionTitles: {},
        hasMessagesBySession: {},
      }).map((s) => s.id),
    ).toEqual(["child-arch"]);
  });
});
