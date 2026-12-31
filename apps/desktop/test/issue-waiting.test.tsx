// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueBoardView } from "../src/components/issues/IssueBoardView.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import { useIssueBoardStore, type IssueWaitingRule } from "../src/store/issue-board-store.ts";
import { useProjectsStore } from "../src/store/projects-store.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";
import { useToastStore } from "../src/store/toast-store.ts";

const issue = (n: number, title: string, status: string, blockedBy: string[] = []) => ({
  id: `local:${n}`,
  ref: { providerId: "local", key: String(n) },
  title,
  status,
  labels: [],
  blockedBy,
  updatedAt: "2025-01-01T00:00:00Z",
});

const A = issue(1, "Issue A", "ready");
const C = issue(3, "Issue C", "in_progress");

function rule(patch: Partial<IssueWaitingRule> = {}): IssueWaitingRule {
  return {
    id: "rule-1",
    status: "waiting",
    updatedAt: 1,
    tags: ["issue:local:2"],
    waitingFor: [{ id: "local:1", title: "Issue A" }],
    do: [
      {
        command: "issue.start",
        args: {
          cwd: "/w/repo",
          ids: ["local:2"],
          mode: "single",
          model: "p/m",
          deliveryTarget: "main",
          prompt: "Keep it small",
        },
      },
    ],
    ...patch,
  };
}

interface Core {
  rules: IssueWaitingRule[];
  blockedBy: string[];
  startResult: { ok: boolean; message: string; sessionId?: string };
  waitingFails: boolean;
}

function mockCore(patch: Partial<Core> = {}) {
  const core: Core = {
    rules: [],
    blockedBy: ["local:1"],
    startResult: { ok: true, message: "ok" },
    waitingFails: false,
    ...patch,
  };
  const query = vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: {
    name: string;
  }) => {
    const b = issue(2, "Issue B", "blocked", core.blockedBy);
    if (q.name === "issue.providers") {
      return {
        providers: [
          {
            id: "local",
            label: "Local",
            capabilities: { dependencies: true, claim: "none", delivery: "git" },
          },
        ],
      };
    }
    if (q.name === "issue.list") return { issues: [A, b, C] };
    if (q.name === "issue.get") return { ...b, body: "", comments: [] };
    if (q.name === "issue.waiting") {
      if (core.waitingFails) throw new Error("boom");
      return { enabled: true, rules: core.rules };
    }
    return {};
  }) as never);
  const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockImplementation((async (command: {
    name: string;
  }) => {
    if (command.name === "issue.start") return core.startResult;
    if (command.name === "flow.cancel") core.rules = [];
    if (command.name === "issue.startWhenReady") core.rules = [rule()];
    return {};
  }) as never);
  return { core, query, dispatch };
}

function renderBoard() {
  return render(
    <TooltipProvider>
      <IssueBoardView variant="inspector" cwd="/w/repo" />
    </TooltipProvider>,
  );
}

const dispatched = (dispatch: ReturnType<typeof mockCore>["dispatch"]) =>
  dispatch.mock.calls.map((call) => call[0] as { name: string; payload: unknown });

const section = (name: string) => screen.findByRole("region", { name });

describe("issue waiting for dependencies", () => {
  beforeAll(async () => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    await i18n.changeLanguage("en");
  });
  beforeEach(() => {
    useSessionStore.setState({
      connectionState: "connected",
      registeredCommands: { "issue.startWhenReady": true, "issue.waiting": true },
      deniedCommands: {},
    } as never);
    useProjectsStore.setState({ projects: [], activeProjectId: null } as never);
    useIssueBoardStore.setState({ selectedId: "local:2", tab: "all", providerFilter: "all" });
    useToastStore.setState({ toasts: [] } as never);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows and calls nothing new when the plugin is off", async () => {
    useSessionStore.setState({ registeredCommands: {} } as never);
    const { query } = mockCore({ rules: [rule()] });
    const subscribe = vi.spyOn(getCoreClient(), "subscribe");
    renderBoard();
    await screen.findByRole("heading", { name: "Issue B" });
    expect(screen.queryByText("Start when dependencies are done")).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
    expect(query.mock.calls.map((c) => (c[0] as { name: string }).name)).not.toContain(
      "issue.waiting",
    );
    expect(subscribe.mock.calls.map((c) => c[0])).not.toContain("flow.changed");
  });

  it("saves a delayed start with the normal start options", async () => {
    const { dispatch } = mockCore();
    renderBoard();
    fireEvent.click(await screen.findByRole("button", { name: "Start when dependencies are done" }));
    await section("Starts when these are done");
    expect(dispatched(dispatch)).toEqual([
      {
        name: "issue.startWhenReady",
        payload: { cwd: "/w/repo", provider: "local", id: "local:2" },
      },
    ]);
  });

  it("names the one dependency it waits for, loading rules once", async () => {
    const { query } = mockCore({ rules: [rule()] });
    renderBoard();
    const block = await section("Starts when these are done");
    expect(within(block).getByRole("listitem").textContent).toBe("L-1 Issue A");
    expect(screen.queryByText("Start when dependencies are done")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(await screen.findByText("Waiting")).toBeTruthy();
    const names = query.mock.calls.map((c) => (c[0] as { name: string }).name);
    expect(names.filter((n) => n === "issue.waiting")).toHaveLength(1);
  });

  it("names several dependencies and cancels", async () => {
    const { dispatch } = mockCore({
      blockedBy: ["local:1", "local:3"],
      rules: [rule({ waitingFor: [{ id: "local:1" }, { id: "local:3" }] })],
    });
    renderBoard();
    const block = await section("Starts when these are done");
    expect(within(block).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "L-1 Issue A",
      "L-3 Issue C",
    ]);
    fireEvent.click(within(block).getByRole("button", { name: "Cancel waiting" }));
    await screen.findByRole("button", { name: "Start when dependencies are done" });
    expect(dispatched(dispatch)).toEqual([{ name: "flow.cancel", payload: { id: "rule-1" } }]);
  });

  async function confirmStartNow() {
    const block = await section("Starts when these are done");
    fireEvent.click(within(block).getByRole("button", { name: "Start now" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("L-1 Issue A");
    fireEvent.click(within(dialog).getByRole("button", { name: "Start now" }));
  }

  it("starts now with the saved arguments, then cancels the rule", async () => {
    const { dispatch } = mockCore({ rules: [rule()] });
    renderBoard();
    await confirmStartNow();
    await waitFor(() => expect(dispatched(dispatch)).toHaveLength(2));
    expect(dispatched(dispatch)).toEqual([
      {
        name: "issue.start",
        payload: {
          cwd: "/w/repo",
          provider: "local",
          ids: ["local:2"],
          mode: "single",
          model: "p/m",
          deliveryTarget: "main",
          prompt: "Keep it small",
          ignoreBlocked: true,
          operatorInitiated: true,
        },
      },
      { name: "flow.cancel", payload: { id: "rule-1" } },
    ]);
  });

  it("keeps the rule and says why when the start is refused", async () => {
    const { dispatch } = mockCore({
      rules: [rule()],
      startResult: { ok: false, message: "Another session holds this issue" },
    });
    renderBoard();
    await confirmStartNow();
    await waitFor(() =>
      expect(JSON.stringify(useToastStore.getState())).toContain("Another session holds this issue"),
    );
    expect(dispatched(dispatch).map((c) => c.name)).toEqual(["issue.start"]);
    expect(await section("Starts when these are done")).toBeTruthy();
  });

  it("drops the stored sentence when a blocked dependency is explained", async () => {
    mockCore({
      rules: [
        rule({
          status: "blocked",
          reason: "#1 Issue A was closed as not planned.",
          waitingFor: [
            { id: "local:1", state: "not_planned" },
            { id: "local:3", state: "open" },
          ],
        }),
      ],
    });
    renderBoard();
    const block = await section("Waiting stopped by a problem");
    expect(block.textContent).not.toContain("#1 Issue A was closed as not planned.");
    expect(block.textContent).toContain("L-1 Issue A · closed as not planned");
    expect(within(block).getByRole("button", { name: "Start now" })).toBeTruthy();
    expect(within(block).getByRole("button", { name: "Cancel waiting" })).toBeTruthy();
  });

  it("shows a condition reason when nothing localized explains it", async () => {
    mockCore({
      rules: [
        rule({
          status: "blocked",
          reason: "The dependency needs a decision.",
          waitingFor: [{ id: "local:1", state: "open" }],
        }),
      ],
    });
    renderBoard();
    const block = await section("Waiting stopped by a problem");
    expect(block.textContent).toContain("The dependency needs a decision.");
  });

  it.each([
    ["waiting", "Waiting"],
    ["running", "Waiting"],
    ["blocked", "Start blocked"],
    ["failed", "Start failed"],
  ] as const)("marks a %s rule in the list", async (status, mark) => {
    useIssueBoardStore.setState({ selectedId: null });
    mockCore({ rules: [rule({ status })] });
    renderBoard();
    expect(await screen.findByRole("button", { name: new RegExp(`Issue B.*${mark}`) })).toBeTruthy();
  });

  it("shows the reason of a failed rule", async () => {
    mockCore({ rules: [rule({ status: "failed", reason: "The workspace has local changes" })] });
    renderBoard();
    const block = await section("Automatic start failed");
    expect(block.textContent).toContain("The workspace has local changes");
  });

  it("words a coded engine reason and adds a readable last refusal", async () => {
    mockCore({
      rules: [
        rule({
          status: "failed",
          reasonCode: "attempts_exhausted",
          reason: 'Action "issue.start" failed after 3 attempts: engine text',
          reasonDetail: "The workspace has local changes",
        }),
      ],
    });
    renderBoard();
    const block = await section("Automatic start failed");
    expect(block.textContent).toContain("tried several times");
    expect(block.textContent).toContain("Last refusal: The workspace has local changes");
    expect(block.textContent).not.toContain("issue.start");
  });

  it("adds nothing when there is no refusal text", async () => {
    mockCore({
      rules: [
        rule({
          status: "failed",
          reasonCode: "attempts_exhausted",
          reason: 'Action "issue.start" failed after 3 attempts: engine text',
        }),
      ],
    });
    renderBoard();
    const block = await section("Automatic start failed");
    expect(block.textContent).toContain("tried several times");
    expect(block.textContent).not.toContain("Last refusal");
    expect(block.textContent).not.toContain("engine text");
  });

  it("uses a generic sentence for an unknown code, also while waiting", async () => {
    mockCore({
      rules: [rule({ reasonCode: "new_code", reason: "Engine internals for local:2" })],
    });
    renderBoard();
    const block = await section("Starts when these are done");
    expect(block.textContent).toContain("Something stopped the automatic start");
    expect(block.textContent).not.toContain("new_code");
    expect(block.textContent).not.toContain("Engine internals");
  });

  it("offers a retry after a failed load and follows flow.changed until closed", async () => {
    const { core } = mockCore({ waitingFails: true });
    const unsubscribe = vi.fn();
    let notify: ((event: unknown) => void) | undefined;
    vi.spyOn(getCoreClient(), "subscribe").mockImplementation(((
      topic: string,
      handler: (event: unknown) => void,
    ) => {
      if (topic === "flow.changed") notify = handler;
      return topic === "flow.changed" ? unsubscribe : () => {};
    }) as never);
    const view = renderBoard();
    const retry = await screen.findByRole("button", { name: "Retry" });
    core.waitingFails = false;
    fireEvent.click(retry);
    await screen.findByRole("button", { name: "Start when dependencies are done" });
    core.rules = [rule()];
    act(() => notify?.({ topic: "flow.changed", payload: { action: "created" } }));
    await section("Starts when these are done");
    act(() => useSessionStore.setState({ connectionState: "disconnected" } as never));
    expect(screen.getByRole("button", { name: "Cancel waiting" })).toHaveProperty("disabled", true);
    view.unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });
});
