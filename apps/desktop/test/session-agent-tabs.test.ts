import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  compareSessionAgentTabs,
  computeActiveTabScrollLeft,
  formatRoleDisplayLabel,
  resolveRoleDescriptionKey,
  SessionAgentTabs,
  type SortableAgentTab,
} from "../src/components/stream/SessionAgentTabs.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import "../src/i18n/index.ts";
import { useAgentHubStore } from "../src/store/agent-hub-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";

describe("SessionAgentTabs computeActiveTabScrollLeft", () => {
  it("returns null when the rail does not overflow", () => {
    expect(
      computeActiveTabScrollLeft({
        scrollLeft: 0,
        clientWidth: 400,
        scrollWidth: 380,
        tabLeft: 260,
        tabWidth: 110,
      }),
    ).toBeNull();
  });

  it("scrolls past the right fade mask when the active tab sits near the right edge", () => {
    // Tab right = 400 sits flush at the right edge (inside the 24px fade mask)
    const next = computeActiveTabScrollLeft({
      scrollLeft: 0,
      clientWidth: 400,
      scrollWidth: 900,
      tabLeft: 290,
      tabWidth: 110,
    });
    expect(next).toBe(32);
  });

  it("scrolls clear of the left fade mask when the active tab sits near the left edge", () => {
    const next = computeActiveTabScrollLeft({
      scrollLeft: 200,
      clientWidth: 400,
      scrollWidth: 900,
      tabLeft: 210,
      tabWidth: 110,
    });
    expect(next).toBe(178);
  });

  it("returns null when the active tab is already inside the safe visible zone", () => {
    expect(
      computeActiveTabScrollLeft({
        scrollLeft: 100,
        clientWidth: 400,
        scrollWidth: 900,
        tabLeft: 180,
        tabWidth: 120,
      }),
    ).toBeNull();
  });

  it("clamps to 0 at the start and maxScroll at the end", () => {
    expect(
      computeActiveTabScrollLeft({
        scrollLeft: 50,
        clientWidth: 400,
        scrollWidth: 900,
        tabLeft: 0,
        tabWidth: 100,
      }),
    ).toBe(0);

    expect(
      computeActiveTabScrollLeft({
        scrollLeft: 400,
        clientWidth: 400,
        scrollWidth: 900,
        tabLeft: 790,
        tabWidth: 110,
      }),
    ).toBe(500);
  });

  it("centers the active tab when the viewport is narrow relative to the tab width", () => {
    const next = computeActiveTabScrollLeft({
      scrollLeft: 0,
      clientWidth: 200,
      scrollWidth: 800,
      tabLeft: 300,
      tabWidth: 160,
    });
    // Centered: 300 - (200 - 160) / 2 = 280
    expect(next).toBe(280);
  });
});

describe("SessionAgentTabs compareSessionAgentTabs", () => {
  it("pins waiting and running tabs first, then sorts all finished tabs (ok/error/idle) by recency", () => {
    const tabs: SortableAgentTab[] = [
      { sessionId: "old-failed", tone: "error", startedAt: 100, lastActivityAt: 150 },
      { sessionId: "recent-ok", tone: "ok", startedAt: 400, lastActivityAt: 450 },
      { sessionId: "running-1", tone: "running", startedAt: 200, lastActivityAt: 250 },
      { sessionId: "waiting-1", tone: "waiting", startedAt: 120, lastActivityAt: 130 },
      { sessionId: "fresh-failed", tone: "error", startedAt: 500, lastActivityAt: 550 },
      { sessionId: "continued-ok", tone: "ok", startedAt: 50, lastActivityAt: 600 },
      { sessionId: "old-idle", tone: "idle", startedAt: 300, lastActivityAt: 320 },
    ];

    const sortedIds = [...tabs].sort(compareSessionAgentTabs).map((t) => t.sessionId);

    expect(sortedIds).toEqual([
      "waiting-1",
      "running-1",
      "continued-ok",
      "fresh-failed",
      "recent-ok",
      "old-idle",
      "old-failed",
    ]);
  });

  it("keeps multiple running tabs in fixed startedAt order even when lastActivityAt changes", () => {
    const tabs: SortableAgentTab[] = [
      { sessionId: "run-older", tone: "running", startedAt: 100, lastActivityAt: 950 },
      { sessionId: "run-newer", tone: "running", startedAt: 150, lastActivityAt: 350 },
    ];

    expect([...tabs].sort(compareSessionAgentTabs).map((t) => t.sessionId)).toEqual([
      "run-newer",
      "run-older",
    ]);

    const afterTick: SortableAgentTab[] = [
      { sessionId: "run-older", tone: "running", startedAt: 100, lastActivityAt: 120 },
      { sessionId: "run-newer", tone: "running", startedAt: 150, lastActivityAt: 999 },
    ];
    expect([...afterTick].sort(compareSessionAgentTabs).map((t) => t.sessionId)).toEqual([
      "run-newer",
      "run-older",
    ]);
  });

  it("keeps running tabs ahead of teammates that ended without formal delivery", () => {
    const tabs: SortableAgentTab[] = [
      { sessionId: "early", tone: "waiting", isReportedEarly: true, startedAt: 100, lastActivityAt: 900 },
      { sessionId: "running", tone: "running", startedAt: 100, lastActivityAt: 200 },
      { sessionId: "stalled", tone: "waiting", startedAt: 100, lastActivityAt: 150 },
      { sessionId: "done", tone: "ok", startedAt: 100, lastActivityAt: 950 },
    ];

    expect([...tabs].sort(compareSessionAgentTabs).map((t) => t.sessionId)).toEqual([
      "stalled",
      "running",
      "early",
      "done",
    ]);
  });
});

describe("SessionAgentTabs self-explanatory active teammate metadata pill", () => {
  afterEach(() => {
    const cleanHub = {
      agents: [],
      agentById: {},
      agentByChildSession: {},
      agentsByParent: {},
      roleLabels: {},
    };
    Object.assign(useAgentHubStore.getInitialState(), cleanHub);
    useAgentHubStore.setState(cleanHub);

    const cleanSessions = {
      sessions: [],
      sessionTitles: {},
    };
    Object.assign(useSessionStore.getInitialState(), cleanSessions);
    useSessionStore.setState(cleanSessions);
  });

  it("maps built-in and custom roles to clear labels and plain-language descriptions", () => {
    expect(
      formatRoleDisplayLabel(
        "coder-lite",
        { "coder-lite": { name: "coder-lite", labels: { "zh-CN": "编码·简单", en: "Simple Coder" } } },
        "zh-CN",
      ),
    ).toBe("编码·简单");
    expect(
      formatRoleDisplayLabel(
        "coder-lite",
        { "coder-lite": { name: "coder-lite", labels: { "zh-CN": "编码·简单", en: "Simple Coder" } } },
        "en",
      ),
    ).toBe("Simple Coder");
    expect(formatRoleDisplayLabel("scout", {}, "zh-CN")).toBe("代码检索");
    expect(formatRoleDisplayLabel("scout", {}, "en")).toBe("Codebase Scout");
    expect(formatRoleDisplayLabel("reviewer", {}, "zh-CN")).toBe("代码评审");
    expect(formatRoleDisplayLabel("reviewer", {}, "en")).toBe("Code Reviewer");
    expect(formatRoleDisplayLabel("security-reviewer", {}, "zh-CN")).toBe("安全审计");
    expect(resolveRoleDescriptionKey("coder")).toBe("agentHub.roleDesc.coder");
    expect(resolveRoleDescriptionKey("scout")).toBe("agentHub.roleDesc.scout");
    expect(resolveRoleDescriptionKey("security-reviewer")).toBe("agentHub.roleDesc.reviewer");
    expect(resolveRoleDescriptionKey("custom-helper")).toBe("agentHub.roleDesc.general");
  });

  it("strips redundant role prefix in tabs and renders compact step-only active badge without repeating role", () => {
    const sessionState = {
      sessions: [
        {
          id: "root_sess",
          title: "重构登录链路",
          cwd: "/workspace/mira",
          runtimeId: "pi",
          status: "running" as const,
          createdAt: 1_000,
          lastActiveAt: 2_000,
        },
        {
          id: "child_sess_1",
          parentSessionId: "root_sess",
          title: "Core静态路由",
          cwd: "/workspace/mira",
          runtimeId: "pi",
          status: "running" as const,
          createdAt: 1_100,
          lastActiveAt: 2_100,
        },
      ],
    };
    Object.assign(useSessionStore.getInitialState(), sessionState);
    useSessionStore.setState(sessionState);

    const hubState = {
      roleLabels: {
        "coder-pro": {
          name: "coder-pro",
          label: "编码·复杂",
          labels: { "zh-CN": "编码·复杂", en: "编码·复杂" },
        },
      },
      agentsByParent: {
        root_sess: [
          {
            id: "agent_1",
            name: "编码-Core静态路由",
            role: "coder-pro",
            status: "running" as const,
            assignment: "实现 Core 静态路由",
            parentSessionId: "root_sess",
            childSessionId: "child_sess_1",
            model: "magpie/devin/swe-2-1",
            startedAt: 1_100,
            lastActivityAt: 2_100,
            requestCount: 9,
            requestBudget: 150,
            continuationCount: 0,
            tokens: 12_000,
            cost: 0,
            linesAdded: 40,
            linesRemoved: 8,
            depth: 1,
          },
        ],
      },
    };
    Object.assign(useAgentHubStore.getInitialState(), hubState);
    useAgentHubStore.setState(hubState);

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionAgentTabs, {
          rootSessionId: "root_sess",
          activeSessionId: "child_sess_1",
          onSelectSession: () => {},
        }),
      ),
    );

    // Tab shows roleLabel "编码·复杂" + deduplicated title "Core静态路由"
    expect(html).toContain(">编码·复杂<");
    expect(html).toContain(">Core静态路由<");
    expect(html).not.toContain(">编码-Core静态路由<");

    // Right-pinned badge shows only step progress without repeating "角色：编码·复杂"
    expect(html).toContain('data-testid="session-active-agent-meta"');
    expect(html).not.toMatch(/角色：|Role:/);
    expect(html).toMatch(/9\/150 步|9\/150 steps/);
    // Running tab renders a live corner dot
    expect(html).toContain('data-status-tone="running"');

    // Once completed (status: "idle" with yieldData), no corner green badge dot is shown on the tab
    const completedHubState = {
      ...hubState,
      agentsByParent: {
        root_sess: [
          {
            ...hubState.agentsByParent.root_sess[0]!,
            status: "idle" as const,
            yieldData: { summary: "已完成" },
          },
        ],
      },
    };
    Object.assign(useAgentHubStore.getInitialState(), completedHubState);
    useAgentHubStore.setState(completedHubState);

    const completedHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionAgentTabs, {
          rootSessionId: "root_sess",
          activeSessionId: "root_sess",
          onSelectSession: () => {},
        }),
      ),
    );
    expect(completedHtml).not.toContain('data-status-variant="dot"');
  });
});
