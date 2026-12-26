import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentHubDrawer } from "../src/components/AgentHubDrawer.tsx";
import {
  createHubRankBook,
  groupAgentsByRootSession,
  matchesHubQuery,
  orderAgentsFrozen,
  resolveEffectiveHubScope,
  resolveHubOpenState,
  resolveRootSessionId,
  selectScopeAgents,
  sessionParentLookup,
} from "../src/store/agent-hub-scope.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import {
  agentUrgencyRank,
  buildAgentIndexes,
  useAgentHubStore,
  type AgentRecordView,
} from "../src/store/agent-hub-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";

function makeAgent(overrides: Partial<AgentRecordView> & { id: string }): AgentRecordView {
  return {
    name: overrides.id,
    parentSessionId: "root_a",
    role: "coder",
    status: "running",
    assignment: "task",
    requestCount: 0,
    tokens: 0,
    cost: 0,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: 1_000,
    lastActivityAt: 1_000,
    depth: 1,
    ...overrides,
  };
}

// root_a → lead dispatches m1 (child_m1) → m1 dispatches m2 (child_m2) → m2 dispatches m3.
const m1 = makeAgent({ id: "m1", parentSessionId: "root_a", childSessionId: "child_m1" });
const m2 = makeAgent({ id: "m2", parentSessionId: "child_m1", childSessionId: "child_m2" });
const m3 = makeAgent({ id: "m3", parentSessionId: "child_m2", childSessionId: "child_m3" });
const other = makeAgent({ id: "o1", name: "other-coder", parentSessionId: "root_b", childSessionId: "child_o1" });

function setHubState(patch: Record<string, unknown>): void {
  Object.assign(useAgentHubStore.getInitialState(), patch);
  useAgentHubStore.setState(patch);
}

function setSessState(patch: Record<string, unknown>): void {
  Object.assign(useSessionStore.getInitialState(), patch);
  useSessionStore.setState(patch);
}

describe("agent hub range", () => {
  it("folds nested teammate sessions into the current root session, in any arrival order", () => {
    const agents = [m3, other, m2, m1];
    const idx = buildAgentIndexes(agents, []);
    const parentOf = sessionParentLookup({}, idx.agentByChildSession);

    expect(resolveRootSessionId("child_m3", parentOf)).toBe("root_a");
    expect(resolveRootSessionId("root_a", parentOf)).toBe("root_a");
    expect(selectScopeAgents(agents, "root_a").map((a) => a.id)).toEqual(["m3", "m2", "m1"]);
    expect(selectScopeAgents(agents, "root_b").map((a) => a.id)).toEqual(["o1"]);

    const groups = groupAgentsByRootSession(agents, (sid) => resolveRootSessionId(sid, parentOf)!);
    expect(groups.map((g) => [g.rootSessionId, g.items.map((a) => a.id)])).toEqual([
      ["root_a", ["m3", "m2", "m1"]],
      ["root_b", ["o1"]],
    ]);
  });

  it("follows session-record parents too and survives a cycle", () => {
    const parentOf = sessionParentLookup(
      { s2: { parentSessionId: "s1" }, s1: { parentSessionId: "s2" } },
      {},
    );
    expect(resolveRootSessionId("s2", parentOf)).toBe("s1");
  });

  it("forces every session when there is no current session", () => {
    expect(resolveRootSessionId(null, () => undefined)).toBeNull();
    expect(resolveEffectiveHubScope("session", null)).toBe("all");
    expect(resolveEffectiveHubScope("session", "root_a")).toBe("session");
    expect(
      resolveHubOpenState(undefined, "all", {
        hasRootSession: false,
        sessionTotal: 0,
        sessionAttention: 0,
        globalAttention: 2,
      }),
    ).toEqual({ scope: "all", filter: "attention" });
  });

  it("opens attention across sessions only when this session has none pending", () => {
    const base = { hasRootSession: true, sessionTotal: 3, globalAttention: 2 };
    expect(resolveHubOpenState("attention", "all", { ...base, sessionAttention: 0 })).toEqual({
      scope: "all",
      filter: "attention",
    });
    expect(resolveHubOpenState("attention", "all", { ...base, sessionAttention: 1 })).toEqual({
      scope: "session",
      filter: "attention",
    });
    // Without an explicit filter the current session wins while it has teammates.
    expect(resolveHubOpenState(undefined, "attention", { ...base, sessionAttention: 0 })).toEqual({
      scope: "session",
      filter: "all",
    });
    expect(
      resolveHubOpenState(undefined, "active", { ...base, sessionTotal: 0, sessionAttention: 0 }),
    ).toEqual({ scope: "all", filter: "attention" });
  });

  it("matches the text filter against any field, case-insensitively", () => {
    expect(matchesHubQuery("  ", ["x"])).toBe(true);
    expect(matchesHubQuery("COD", [undefined, "coder"])).toBe(true);
    expect(matchesHubQuery("评审", ["coder", "实现接口"])).toBe(false);
  });
});

describe("agent hub frozen order", () => {
  const urgency = (a: AgentRecordView) => agentUrgencyRank(a);

  it("keeps the first-seen order when a row's status changes while open", () => {
    const book = createHubRankBook();
    const running = makeAgent({ id: "a_run", status: "running", lastActivityAt: 5 });
    const idle = makeAgent({ id: "b_idle", status: "idle", lastActivityAt: 9 });
    expect(orderAgentsFrozen(book, [idle, running], urgency).map((a) => a.id)).toEqual([
      "a_run",
      "b_idle",
    ]);

    // b_idle now needs approval (most urgent): unfrozen sorting would lift it to the top.
    const waiting = { ...idle, status: "waiting_approval" as const, lastActivityAt: 20 };
    const doneRun = { ...running, status: "idle" as const };
    expect(orderAgentsFrozen(book, [waiting, doneRun], urgency).map((a) => a.id)).toEqual([
      "a_run",
      "b_idle",
    ]);

    // A fresh book (hub reopened) ranks by the current state.
    expect(
      orderAgentsFrozen(createHubRankBook(), [doneRun, waiting], urgency).map((a) => a.id),
    ).toEqual(["b_idle", "a_run"]);
  });

  it("inserts teammates dispatched while open as a newer batch above existing rows", () => {
    const book = createHubRankBook();
    const first = makeAgent({ id: "first", status: "waiting_approval" });
    const second = makeAgent({ id: "second", status: "running" });
    orderAgentsFrozen(book, [first, second], urgency);

    const lateIdle = makeAgent({ id: "late_idle", status: "idle" });
    const lateRun = makeAgent({ id: "late_run", status: "running" });
    expect(
      orderAgentsFrozen(book, [first, second, lateIdle, lateRun], urgency).map((a) => a.id),
    ).toEqual(["late_run", "late_idle", "first", "second"]);

    // A teammate that left the registry drops its rank; it re-enters as new.
    orderAgentsFrozen(book, [second, lateIdle, lateRun], urgency);
    expect(
      orderAgentsFrozen(book, [first, second, lateIdle, lateRun], urgency).map((a) => a.id),
    ).toEqual(["first", "late_run", "late_idle", "second"]);
  });
});

describe("agent hub store + drawer range", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  afterEach(() => {
    setHubState({
      agents: [],
      ...buildAgentIndexes([], []),
      alerts: [],
      hubOpen: false,
      hubFilter: "all",
      hubScope: "session",
    });
    setSessState({ activeSessionId: null, sessions: [], sessionsById: {} });
  });

  it("opens attention on every session when only another session has pending items; inbox pins all", () => {
    const failedElsewhere = { ...other, status: "failed" as const, error: "boom" };
    const agents = [m1, m2, failedElsewhere];
    const stoppedRootB = {
      id: "root_b",
      runtimeId: "pi",
      cwd: "/repo",
      status: "idle" as const,
      createdAt: 1_000,
    };
    setSessState({
      activeSessionId: "child_m2",
      sessions: [stoppedRootB],
      sessionsById: { root_b: stoppedRootB },
    });
    setHubState({ agents, ...buildAgentIndexes(agents, []), hubOpen: false });

    useAgentHubStore.getState().openHub("attention");
    expect(useAgentHubStore.getState().hubScope).toBe("all");

    useAgentHubStore.getState().closeHub();
    useAgentHubStore.getState().toggleHub();
    expect(useAgentHubStore.getState()).toMatchObject({ hubScope: "session", hubFilter: "all" });

    useAgentHubStore.getState().closeHub();
    useAgentHubStore.getState().openHub("active", { scope: "all" });
    expect(useAgentHubStore.getState()).toMatchObject({ hubScope: "all", hubFilter: "active" });
  });

  it("renders only this session's subtree and hints other sessions' pending items", () => {
    const failedElsewhere = { ...other, status: "failed" as const, error: "boom" };
    const agents = [m1, m3, m2, failedElsewhere];
    const stoppedRootB = {
      id: "root_b",
      runtimeId: "pi",
      cwd: "/repo",
      status: "idle" as const,
      createdAt: 1_000,
    };
    setSessState({
      activeSessionId: "root_a",
      sessions: [stoppedRootB],
      sessionsById: { root_b: stoppedRootB },
    });
    setHubState({
      agents,
      ...buildAgentIndexes(agents, []),
      alerts: [],
      hubOpen: true,
      hubFilter: "all",
      hubScope: "session",
      loading: false,
      planBySession: {},
    });

    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    expect(html).toContain('data-testid="hub-agent-row-m1"');
    expect(html).toContain('data-testid="hub-agent-row-m3"');
    expect(html).not.toContain('data-testid="hub-agent-row-o1"');
    expect(html).not.toContain("other-coder");
    expect(html).toContain("其他会话 1 项待处理");
    expect(html).toMatch(/data-open="true"[^>]*>\s*<div class="ui-disclosure-inner"><button type="button" data-testid="agent-hub-other-sessions-hint"/);

    setHubState({ hubScope: "all" });
    const allHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    expect(allHtml).toContain('data-testid="hub-agent-row-o1"');
    expect(allHtml).toContain("当前会话");
  });
});
