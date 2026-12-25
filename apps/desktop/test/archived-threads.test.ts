import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { ArchivedThreadsModal } from "../src/components/ArchivedThreadsModal.tsx";
import { ComposerTopBanners } from "../src/components/composer/ComposerTopBanners.tsx";
import { buildTriggerSuggestions } from "../src/components/composer/ComposerTriggerMenu.tsx";
import {
  MarkdownContent,
  parseInlineSessionRef,
} from "../src/components/MarkdownContent.tsx";
import { MessageBody } from "../src/components/stream/MessageBody.tsx";
import { ToolGroup } from "../src/components/stream/ToolGroup.tsx";
import {
  formatArchivedModelLabel,
  formatArchivedRelativeTime,
  groupArchivedSessionsByTime,
  resolveArchivedProject,
} from "../src/components/archived/archived-helpers.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import {
  clearSessionJumpStack,
  navigateBackSession,
  navigateToTarget,
  resolveSessionJumpReturnTarget,
} from "../src/lib/app-navigator.ts";
import {
  extractToolFileTarget,
  extractToolSessionTarget,
} from "../src/lib/tool-display.ts";
import { resolveToolPresentation } from "../src/lib/tool-presentation.ts";
import {
  resetSessionStore,
  useSessionStore,
  type SessionSummary,
} from "../src/store/session-store.ts";

describe("ArchivedThreadsModal & helpers", () => {
  it("groups archived sessions accurately into today, yesterday, past 7 days, past 30 days, and earlier", () => {
    const now = new Date(2026, 4, 20, 15, 0, 0).getTime(); // May 20, 2026 15:00
    const dayMs = 24 * 60 * 60 * 1000;
    const mk = (id: string, archivedAt: number): SessionSummary => ({
      id,
      runtimeId: "pi",
      cwd: "/Users/me/mira",
      status: "idle",
      createdAt: archivedAt - 1000,
      archived: true,
      archivedAt,
      title: `Session ${id}`,
    });

    const groups = groupArchivedSessionsByTime(
      [
        mk("today", now - 60 * 60 * 1000),
        mk("yesterday", now - dayMs),
        mk("week", now - 4 * dayMs),
        mk("month", now - 15 * dayMs),
        mk("old", now - 45 * dayMs),
      ],
      "archivedAt",
      now,
    );

    expect(groups.map((g) => g.key)).toEqual([
      "today",
      "yesterday",
      "past7Days",
      "past30Days",
      "earlier",
    ]);
    expect(groups[0]?.sessions[0]?.id).toBe("today");
    expect(groups[4]?.sessions[0]?.id).toBe("old");
  });

  it("resolves project name from registered projects or falls back to folder basename", () => {
    const sess: SessionSummary = {
      id: "s-1",
      runtimeId: "pi",
      cwd: "/Users/me/worktrees/mira-feat",
      projectCwd: "/Users/me/repos/mira",
      status: "idle",
      createdAt: 100,
      archived: true,
    };

    const matched = resolveArchivedProject(sess, [
      { id: "p-1", name: "Mira Core", path: "/Users/me/repos/mira" },
    ]);
    expect(matched.name).toBe("Mira Core");
    expect(matched.projectId).toBe("p-1");

    const fallback = resolveArchivedProject(sess, []);
    expect(fallback.name).toBe("mira");
    expect(fallback.projectId).toBeUndefined();
  });

  it("formats model labels and relative timestamps cleanly", () => {
    const sess: SessionSummary = {
      id: "s-2",
      runtimeId: "pi",
      cwd: "/Users/me/mira",
      status: "idle",
      createdAt: 100,
      archived: true,
      servedModel: { id: "magpie/devin/swe-2-1", via: "magpie" },
    };
    expect(formatArchivedModelLabel(sess)).toBe("swe-2-1");

    const now = Date.now();
    expect(formatArchivedRelativeTime(now - 10_000, "zh-CN", now)).toBe("刚刚");
    expect(formatArchivedRelativeTime(now - 10_000, "en", now)).toBe("Just now");
  });

  it("renders spacious split-pane ArchivedThreadsModal with filters, preview, and zero hover layout-shift classes", () => {
    resetSessionStore();
    const now = Date.now();
    const archivedSample: SessionSummary[] = [
      {
        id: "s-arch-a",
        runtimeId: "pi",
        cwd: "/Users/me/mira",
        status: "idle",
        createdAt: now - 7200_000,
        archived: true,
        archivedAt: now - 1800_000,
        title: "Optimize archived threads dialog",
        worktree: {
          enabled: true,
          repoRoot: "/Users/me/mira",
          projectWorktreeDir: "/Users/me/.mira/worktrees/mira",
          branch: "feat/archive-ux",
        },
        recap: {
          text: "Redesigned archived modal into a split-pane master-detail view.",
          generatedAt: now - 1800_000,
        },
      },
      {
        id: "s-arch-b",
        runtimeId: "pi",
        cwd: "/Users/me/other-app",
        status: "idle",
        createdAt: now - 86400_000 * 10,
        archived: true,
        archivedAt: now - 86400_000 * 9,
        title: "Fix build pipeline",
      },
    ];

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ArchivedThreadsModal, {
          open: true,
          sessions: archivedSample,
        }),
      ),
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain("w-[min(1180px,calc(100vw-48px))]");
    expect(html).toContain("h-[min(86vh,820px)]");
    expect(html).toContain("Optimize archived threads dialog");
    expect(html).toContain("Fix build pipeline");
    expect(html).toContain("feat/archive-ux");
    expect(html).toContain("Redesigned archived modal into a split-pane master-detail view.");
    expect(html).not.toContain("group-hover:hidden");
    expect(html).not.toContain("group-hover/arow:hidden");
    expect(html).toContain(i18n.t("settings.archivedModal.openWithoutRestore"));
  });

  it("renders InlineSessionChip for mira://session links, views archived threads non-destructively with top banner, and includes archived sessions in @ mentions", async () => {
    resetSessionStore();
    const now = Date.now();
    const archSess: SessionSummary = {
      id: "sess-arch-77",
      runtimeId: "pi",
      cwd: "/Users/me/mira",
      status: "idle",
      createdAt: now - 5000,
      archived: true,
      archivedAt: now - 1000,
      title: "历史鉴权架构重构",
    };
    Object.assign(useSessionStore.getInitialState(), {
      sessions: [archSess],
      sessionTitles: { [archSess.id]: archSess.title! },
    });
    useSessionStore.setState({
      sessions: [archSess],
      sessionTitles: { [archSess.id]: archSess.title! },
    });
    try {
      // 1. parseInlineSessionRef & InlineSessionChip in MarkdownContent
      const parsed = parseInlineSessionRef("mira://session/sess-arch-77?turn=2");
      expect(parsed).toEqual({
        sessionId: "sess-arch-77",
        turnIndex: 2,
        canonicalUri: "mira://session/sess-arch-77?turn=2",
      });

      const mdHtml = renderToStaticMarkup(
        createElement(
          TooltipProvider,
          null,
          createElement(MarkdownContent, {
            content: "详见归档讨论 [历史鉴权架构重构](mira://session/sess-arch-77?turn=2)",
            streaming: false,
          }),
        ),
      );
      expect(mdHtml).toContain("mira-session-chip");
      expect(mdHtml).toContain("历史鉴权架构重构");
      expect(mdHtml).toContain("#3");
      expect(mdHtml).toContain(i18n.t("sessionSwitcher.archived"));

      // 2. Navigating to an archived session keeps it archived and activates it for viewing
      const navigated = await navigateToTarget({
        kind: "session",
        sessionId: archSess.id,
      });
      expect(navigated).toBe(true);
      expect(useSessionStore.getState().activeSessionId).toBe(archSess.id);
      expect(
        useSessionStore.getState().sessions.find((s) => s.id === archSess.id)
          ?.archived,
      ).toBe(true);

      // 3. ComposerTopBanners shows the archived viewing banner when active session is archived
      Object.assign(useSessionStore.getInitialState(), {
        activeSessionId: archSess.id,
      });
      const bannerHtml = renderToStaticMarkup(createElement(ComposerTopBanners));
      expect(bannerHtml).toContain('data-testid="archived-session-banner"');
      expect(bannerHtml).toContain(i18n.t("composer.banners.unarchive"));
    } finally {
      resetSessionStore();
    }

    // 4. Composer @ mention suggestions include archived conversations with Archived badge & FTS snippet
    const suggestions = buildTriggerSuggestions({
      trigger: {
        kind: "mention",
        marker: "@",
        query: "鉴权",
        replaceStart: 0,
        replaceEnd: 3,
      },
      browseScope: null,
      workspaceFiles: [],
      sessions: [
        {
          sessionId: archSess.id,
          title: archSess.title!,
          cwd: archSess.cwd,
          projectName: "mira",
          archived: true,
          searchSnippet: "OAuth token refresh design",
        },
      ],
      summary: null,
      t: (k) => i18n.t(k),
    });
    const convHit = suggestions.find((s) => s.id === `conv:${archSess.id}`);
    expect(convHit).toBeDefined();
    expect(convHit?.badge).toBe(i18n.t("sessionSwitcher.archived"));
    expect(convHit?.subtitle).toBe("OAuth token refresh design");

    // 5. User message <referenced_conversation> renders as clickable .mira-session-chip without raw XML
    const userBubbleHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(MessageBody, {
          message: {
            id: "u-1",
            role: "user",
            text: '<referenced_conversation id="sess-arch-77" title="历史鉴权架构重构">\nUser: hi\n</referenced_conversation>\n\n继续优化这个方案',
            thinking: "",
            status: "done",
            timestamp: now,
            toolCalls: [],
            changedFiles: [],
          },
          textSizeClass: "text-[14px]",
        }),
      ),
    );
    expect(userBubbleHtml).toContain("mira-session-chip");
    expect(userBubbleHtml).toContain("历史鉴权架构重构");
    expect(userBubbleHtml).toContain("继续优化这个方案");
    expect(userBubbleHtml).not.toContain("<referenced_conversation");
  });

  it("tracks session jump return stack across multi-hop jumps, supports navigateBackSession, and hides return when manually switching sessions", async () => {
    resetSessionStore();
    clearSessionJumpStack();
    const now = Date.now();
    const sOrigin: SessionSummary = {
      id: "sess-origin",
      runtimeId: "pi",
      cwd: "/Users/me/mira",
      status: "idle",
      createdAt: now - 9000,
      title: "当前开发主会话",
    };
    const sArch1: SessionSummary = {
      id: "sess-arch-1",
      runtimeId: "pi",
      cwd: "/Users/me/mira",
      status: "idle",
      createdAt: now - 6000,
      archived: true,
      archivedAt: now - 3000,
      title: "第一跳归档会话",
    };
    const sArch2: SessionSummary = {
      id: "sess-arch-2",
      runtimeId: "pi",
      cwd: "/Users/me/mira",
      status: "idle",
      createdAt: now - 4000,
      archived: true,
      archivedAt: now - 1000,
      title: "第二跳归档会话",
    };
    const sSidebarManual: SessionSummary = {
      id: "sess-manual",
      runtimeId: "pi",
      cwd: "/Users/me/mira",
      status: "idle",
      createdAt: now - 2000,
      title: "侧栏手动点击会话",
    };

    useSessionStore.setState({
      sessions: [sOrigin, sArch1, sArch2, sSidebarManual],
      activeSessionId: sOrigin.id,
    });

    // Hop 1: sOrigin -> sArch1
    await navigateToTarget({ kind: "session", sessionId: sArch1.id });
    expect(useSessionStore.getState().activeSessionId).toBe(sArch1.id);
    expect(
      resolveSessionJumpReturnTarget(useSessionStore.getState().activeSessionId),
    ).toBe(sOrigin.id);

    // Hop 2: sArch1 -> sArch2
    await navigateToTarget({ kind: "session", sessionId: sArch2.id });
    expect(useSessionStore.getState().activeSessionId).toBe(sArch2.id);
    expect(
      resolveSessionJumpReturnTarget(useSessionStore.getState().activeSessionId),
    ).toBe(sArch1.id);

    // Back 1: sArch2 -> sArch1
    expect(await navigateBackSession()).toBe(true);
    expect(useSessionStore.getState().activeSessionId).toBe(sArch1.id);
    expect(
      resolveSessionJumpReturnTarget(useSessionStore.getState().activeSessionId),
    ).toBe(sOrigin.id);

    // Back 2: sArch1 -> sOrigin (stack empty)
    expect(await navigateBackSession()).toBe(true);
    expect(useSessionStore.getState().activeSessionId).toBe(sOrigin.id);
    expect(
      resolveSessionJumpReturnTarget(useSessionStore.getState().activeSessionId),
    ).toBeNull();

    // Jump again sOrigin -> sArch1, then manually switch in sidebar -> return target auto-hides
    await navigateToTarget({ kind: "session", sessionId: sArch1.id });
    expect(
      resolveSessionJumpReturnTarget(useSessionStore.getState().activeSessionId),
    ).toBe(sOrigin.id);
    useSessionStore.getState().selectSession(sSidebarManual.id);
    expect(
      resolveSessionJumpReturnTarget(useSessionStore.getState().activeSessionId),
    ).toBeNull();

    clearSessionJumpStack();
    resetSessionStore();
  });

  it("never treats session:// or virtual URLs in read tool calls as workspace files, while surfacing session search & jump chips", () => {
    resetSessionStore();
    const archSess: SessionSummary = {
      id: "sess-arch-77",
      runtimeId: "pi",
      cwd: "/Users/me/mira",
      status: "idle",
      createdAt: 1000,
      archived: true,
      archivedAt: 2000,
      title: "历史连接池与限流方案",
    };
    Object.assign(useSessionStore.getInitialState(), {
      sessions: [archSess],
      sessionTitles: { [archSess.id]: archSess.title! },
    });
    useSessionStore.setState({
      sessions: [archSess],
      sessionTitles: { [archSess.id]: archSess.title! },
    });

    try {
      expect(
        extractToolFileTarget("read", {
          path: "session://search/连接池与限流方案",
        }),
      ).toBeNull();
      expect(
        extractToolFileTarget("read", { path: "session://sess-arch-77" }),
      ).toBeNull();
      expect(extractToolFileTarget("read", { path: "git://status" })).toBeNull();
      expect(
        extractToolFileTarget("read", { path: "https://example.com/a.md" }),
      ).toBeNull();
      expect(
        extractToolFileTarget("read", { path: "local://src/index.ts" })?.rawPath,
      ).toBe("src/index.ts");

      expect(
        extractToolSessionTarget("read", {
          path: "session://search/连接池与限流方案",
        }),
      ).toBeNull();
      expect(
        extractToolSessionTarget("read", {
          path: "session://sess-arch-77?turn=1",
        }),
      ).toEqual({
        sessionId: "sess-arch-77",
        turnIndex: 1,
        canonicalUri: "mira://session/sess-arch-77?turn=1",
      });

      const searchPres = resolveToolPresentation(
        "read",
        { path: "session://search/连接池与限流方案" },
        { locale: "zh-CN", t: i18n.t.bind(i18n) },
      );
      expect(searchPres.kind).toBe("search");
      expect(searchPres.verb).toBe("已检索会话");
      expect(searchPres.summary).toBe("连接池与限流方案");

      const groupHtml = renderToStaticMarkup(
        createElement(
          TooltipProvider,
          null,
          createElement(ToolGroup, {
            tools: [
              {
                id: "tc-search",
                name: "read",
                input: { path: "session://search/连接池与限流方案" },
                output: "Found 1 session",
                status: "done",
              },
              {
                id: "tc-read-sess",
                name: "read",
                input: { path: "session://sess-arch-77" },
                output: "# Session: 历史连接池与限流方案",
                status: "done",
              },
            ],
            cwd: "/Users/me/mira",
          }),
        ),
      );
      // Collapsed / expanded tool rows must not expose any openFile aria-label for session:// URLs
      expect(groupHtml).not.toContain("session://search/连接池与限流方案");
    } finally {
      resetSessionStore();
    }
  });
});
