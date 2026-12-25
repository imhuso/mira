// @vitest-environment jsdom
import type {
  PluginActionResult,
  PluginViewDocument,
  UiClient,
} from "@mira/ui-api";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { PluginPageView } from "../src/components/PluginPageView.tsx";
import {
  setPluginAppsCoreClientGetter,
  usePluginAppsStore,
} from "../src/store/plugin-apps-store.ts";

function makeMockClient(
  queryImpl: (q: { name: string; params?: unknown }) => Promise<unknown>,
  dispatch: ReturnType<typeof vi.fn>,
): UiClient {
  return {
    query: vi.fn(queryImpl) as unknown as UiClient["query"],
    dispatch: dispatch as unknown as UiClient["dispatch"],
    subscribe: vi.fn(() => () => {}),
  };
}

describe("PluginPageView", () => {
  let dispatchMock: ReturnType<typeof vi.fn>;

  afterEach(() => {
    cleanup();
    usePluginAppsStore.setState({
      pages: [],
      activePageId: null,
      requestedItemTarget: null,
      documentsByPageId: {},
      loadingByPageId: {},
      actionBusyKey: null,
      errorByPageId: {},
      queryByPageId: {},
      filterByPageId: {},
      notifications: [],
    });
  });

  beforeEach(() => {
    if (!HTMLElement.prototype.scrollTo) {
      HTMLElement.prototype.scrollTo = () => {};
    }
    const doc: PluginViewDocument = {
      title: "acme/demo",
      subtitle: "同步于 11:00",
      headerActions: [{ id: "sync", label: "Sync", variant: "primary" }],
      blocks: [
        {
          type: "stats",
          items: [{ label: "Open", value: 2 }],
        },
        {
          type: "list",
          title: "可开工 (2)",
          selectable: true,
          bulkActions: [
            {
              id: "start-batch-team",
              label: "单会话协作开工",
              variant: "primary",
              launchOptions: {
                title: "单会话协作开工（已选 {count} 项）",
                defaultTeamMode: true,
                defaultWorktree: true,
                defaultPermissionMode: "turbo",
                confirmLabel: "开始协作开工",
              },
            },
          ],
          items: [
            {
              id: "42",
              numberBadge: "#42",
              statusTone: "success",
              statusIcon: "open",
              statusLabel: "可开工",
              title: "Build plugin platform",
              meta: "@alice · 12-03",
              commentCount: 1,
              badges: [{ label: "feature", tone: "brand" }],
              detailSubtitle: "acme/demo#42 · @alice · 2026-12-03 18:00",
              detailBadges: [
                { label: "feature", tone: "brand" },
                { label: "ui" },
              ],
              actions: [
                {
                  id: "start-work",
                  label: "Start Work",
                  variant: "primary",
                  payload: { issueNumber: 42 },
                  launchOptions: {
                    mode: "launch",
                    title: "#42 Build plugin platform",
                    defaultWorktree: true,
                    defaultBranch: "issue-42",
                    defaultPermissionMode: "default",
                    confirmLabel: "Confirm Start",
                  },
                },
              ],
              detail: [
                {
                  type: "markdown",
                  content: "Full **Markdown** body for issue forty-two.",
                },
                {
                  type: "comments",
                  title: "讨论 (1)",
                  items: [
                    {
                      id: "c1",
                      author: "@bob",
                      timestamp: "2026-12-03 18:30",
                      badge: "成员",
                      body: "Looks clean and ready to implement!",
                    },
                  ],
                },
              ],
              detailActions: [
                {
                  id: "start-work",
                  label: "Start Work",
                  variant: "primary",
                  payload: { issueNumber: 42 },
                },
              ],
              onSelectAction: {
                id: "sync-issue",
                label: "Sync Issue",
                silent: true,
                payload: { issueNumber: 42, silent: true },
              },
            },
            {
              id: "43",
              numberBadge: "#43",
              statusTone: "brand",
              statusIcon: "in_progress",
              statusLabel: "进行中",
              title: "Polish issue detail typography",
              meta: "@carol · 12-04",
              detail: [
                {
                  type: "key-value",
                  title: "关联开发会话",
                  entries: [
                    { label: "当前状态", value: "运行中" },
                    { label: "隔离分支", value: "issue-43", mono: true },
                  ],
                },
                {
                  type: "markdown",
                  content: "",
                  emptyMessage: "该 Issue 暂无详细描述",
                },
              ],
            },
          ],
        },
      ],
    };

    dispatchMock = vi.fn(async ({ name, payload }): Promise<PluginActionResult> => {
      if (
        name === "ui.page.action" &&
        (payload as { actionId?: string })?.actionId === "sync-issue"
      ) {
        return { ok: true, refresh: false };
      }
      if (name === "ui.page.action") {
        return {
          ok: true,
          message: "Started session for #42",
          tone: "success",
          navigate: { kind: "session", sessionId: "sess_42" },
        };
      }
      return { ok: true };
    });

    const mockClient = makeMockClient(async ({ name }) => {
      if (name === "ui.page.render") return doc;
      if (name === "ui.pages") {
        return [
          {
            id: "github.issues",
            pluginId: "github-issues",
            title: "GitHub Issues",
            scope: "project",
            order: 10,
          },
        ];
      }
      return [];
    }, dispatchMock);

    setPluginAppsCoreClientGetter(() => mockClient);
    usePluginAppsStore.setState({
      pages: [
        {
          id: "github.issues",
          pluginId: "github-issues",
          title: "GitHub Issues",
          scope: "project",
          order: 10,
        },
      ],
      activePageId: "github.issues",
    });
  });

  it("renders concise issue list rows and triggers primary action with session navigation", async () => {
    render(<PluginPageView pageId="github.issues" compact />);

    await waitFor(() => {
      expect(screen.getByText("Build plugin platform")).toBeTruthy();
    });
    expect(screen.getByText("#42")).toBeTruthy();
    expect(screen.getByText("Open")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Start Work" }));

    // Opens unified Launch Modal defaulting to Auto model + unified PermissionPicker
    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeTruthy();
    });
    expect(screen.getByText("#42 Build plugin platform")).toBeTruthy();

    // Quick-start shortcut (Mod+Enter / ⌘↩) submits immediately
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });

    await waitFor(() => {
      expect(usePluginAppsStore.getState().activePageId).toBeNull();
    });
  });

  it("drills into focused Issue Detail View with comments, steps between items, and returns on Escape", async () => {
    render(<PluginPageView pageId="github.issues" compact />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-list-item-42")).toBeTruthy();
    });

    // Click issue #42 to open focused detail view
    fireEvent.click(screen.getByTestId("plugin-list-item-42"));

    await waitFor(() => {
      expect(screen.getByTestId("plugin-item-detail-view")).toBeTruthy();
    });
    expect(screen.getByText(/issue forty-two/)).toBeTruthy();
    expect(screen.getByText("Looks clean and ready to implement!")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();

    // Auto-hydration triggered once for #42
    expect(dispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "ui.page.action",
        payload: expect.objectContaining({
          actionId: "sync-issue",
        }),
      }),
    );

    // Step to next issue (#43) via Alt+ArrowDown
    fireEvent.keyDown(window, { key: "ArrowDown", altKey: true });

    await waitFor(() => {
      expect(screen.getByText("Polish issue detail typography")).toBeTruthy();
    });
    expect(screen.getByText("2/2")).toBeTruthy();
    expect(screen.getByText("issue-43")).toBeTruthy();
    expect(screen.getByText("该 Issue 暂无详细描述")).toBeTruthy();

    // Press Escape to return smoothly to the issue list
    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByTestId("plugin-item-detail-view")).toBeNull();
      expect(screen.getByTestId("plugin-list-item-42")).toBeTruthy();
    });
  });

  it("supports row checkbox selection, floating action bar, and hydrated Launch Modal with selectedIds", async () => {
    render(<PluginPageView pageId="github.issues" compact />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-list-select-42")).toBeTruthy();
    });
    expect(
      screen.getByTestId("plugin-bulk-action-bar").getAttribute("aria-hidden"),
    ).toBe("true");

    // Checking a row's checkbox selects it without opening the detail view
    fireEvent.click(screen.getByTestId("plugin-list-select-42"));
    expect(screen.queryByTestId("plugin-item-detail-view")).toBeNull();
    expect(
      screen.getByTestId("plugin-bulk-action-bar").getAttribute("aria-hidden"),
    ).toBe("false");

    // With a selection active, clicking another row toggles it instead of opening detail
    fireEvent.click(screen.getByTestId("plugin-list-item-43"));
    expect(screen.queryByTestId("plugin-item-detail-view")).toBeNull();
    expect(
      screen.getByTestId("plugin-list-select-42").getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      screen.getByTestId("plugin-list-select-43").getAttribute("aria-checked"),
    ).toBe("true");

    // Trigger bulk launch action -> opens unified Launch Modal with hydrated count in title
    fireEvent.click(screen.getByRole("button", { name: "单会话协作开工" }));

    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeTruthy();
    });
    expect(screen.getByText("单会话协作开工（已选 2 项）")).toBeTruthy();

    // Submit launch modal -> dispatches ui.page.action with selectedIds: ["42", "43"]
    fireEvent.click(screen.getByRole("button", { name: /开始协作开工/ }));

    await waitFor(() => {
      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "ui.page.action",
          payload: expect.objectContaining({
            actionId: "start-batch-team",
            payload: expect.objectContaining({
              selectedIds: ["42", "43"],
            }),
          }),
        }),
      );
    });
  });

  it("opens requested issue in another tab without skipping tabs or bouncing between tabs", async () => {
    const requestedFilters: string[] = [];
    const tabs = [
      { value: "ready", label: "可开工", count: 1 },
      { value: "in_progress", label: "进行中", count: 1 },
      { value: "done", label: "已完成", count: 1 },
      { value: "unavailable", label: "不可开工", count: 0 },
    ];
    const makeDoc = (
      activeTab: string,
      items: readonly { id: string; title: string }[],
    ): PluginViewDocument => ({
      title: "acme/demo",
      filters: { tabs, activeTab },
      blocks: [
        {
          type: "list",
          title: activeTab,
          items: items.map((item) => ({
            id: item.id,
            numberBadge: `#${item.id}`,
            title: item.title,
            detail: [{ type: "markdown", content: `Detail for #${item.id}` }],
          })),
        },
      ],
    });

    const deferredByFilter = new Map<
      string,
      Array<(doc: PluginViewDocument) => void>
    >();
    const enqueueDeferred = (filterKey: string) =>
      new Promise<PluginViewDocument>((resolve) => {
        const list = deferredByFilter.get(filterKey) ?? [];
        list.push(resolve);
        deferredByFilter.set(filterKey, list);
      });

    const tabbedClient = makeMockClient(async ({ name, params }) => {
      if (name === "ui.page.render") {
        const filter =
          ((params as { filter?: string } | undefined)?.filter ?? "ready") ||
          "ready";
        requestedFilters.push(filter);
        return enqueueDeferred(filter);
      }
      return [];
    }, dispatchMock);

    setPluginAppsCoreClientGetter(() => tabbedClient);
    // Pre-populate cached "ready" tab (simulates already-open or previously viewed Issues panel)
    usePluginAppsStore.setState({
      documentsByPageId: {
        "github.issues": makeDoc("ready", [
          { id: "100", title: "Ready issue #100" },
        ]),
      },
      loadingByPageId: { "github.issues": false },
      filterByPageId: { "github.issues": "ready" },
    });

    render(<PluginPageView pageId="github.issues" compact />);

    // Resolve initial mount render for "ready"
    await waitFor(() => {
      expect(deferredByFilter.get("ready")?.length).toBe(1);
    });
    deferredByFilter
      .get("ready")!
      .shift()!(makeDoc("ready", [{ id: "100", title: "Ready issue #100" }]));
    await waitFor(() => {
      expect(usePluginAppsStore.getState().loadingByPageId["github.issues"]).toBe(
        false,
      );
    });

    // Now click `#2380` pill in header (issue lives in `in_progress`)
    usePluginAppsStore.getState().requestOpenItem("github.issues", "2380");

    // It should switch ONCE to `in_progress` and wait for `in_progress` to resolve
    // (must NOT skip straight to `done` or `unavailable` while `in_progress` is loading).
    await waitFor(() => {
      expect(deferredByFilter.get("in_progress")?.length).toBe(1);
    });
    expect(usePluginAppsStore.getState().filterByPageId["github.issues"]).toBe(
      "in_progress",
    );
    expect(deferredByFilter.get("done")?.length ?? 0).toBe(0);
    expect(deferredByFilter.get("unavailable")?.length ?? 0).toBe(0);

    // Resolve `in_progress` with #2380 -> opens detail view immediately
    deferredByFilter
      .get("in_progress")!
      .shift()!(
      makeDoc("in_progress", [{ id: "2380", title: "DHL eCommerce tracking bug" }]),
    );

    await waitFor(() => {
      expect(screen.getByTestId("plugin-item-detail-view")).toBeTruthy();
    });
    expect(screen.getByText("Detail for #2380")).toBeTruthy();
    expect(usePluginAppsStore.getState().requestedItemTarget).toBeNull();
    expect(requestedFilters).toEqual(["ready", "in_progress"]);
  });

  it("ignores stale out-of-order renderPage responses so earlier tabs never overwrite newer ones", async () => {
    let resolveSlowReady!: (doc: PluginViewDocument) => void;
    let resolveFastDone!: (doc: PluginViewDocument) => void;

    const raceClient = makeMockClient(async ({ name, params }) => {
      if (name === "ui.page.render") {
        const filter = (params as { filter?: string } | undefined)?.filter ?? "";
        if (filter === "ready") {
          return new Promise<PluginViewDocument>((resolve) => {
            resolveSlowReady = resolve;
          });
        }
        return new Promise<PluginViewDocument>((resolve) => {
          resolveFastDone = resolve;
        });
      }
      return [];
    }, dispatchMock);

    setPluginAppsCoreClientGetter(() => raceClient);

    const p1 = usePluginAppsStore
      .getState()
      .renderPage("github.issues", { filter: "ready" });
    const p2 = usePluginAppsStore
      .getState()
      .renderPage("github.issues", { filter: "done" });

    // Newer `done` finishes first
    resolveFastDone({
      title: "Done tab",
      filters: { activeTab: "done", tabs: [] },
      blocks: [],
    });
    await p2;
    expect(
      usePluginAppsStore.getState().documentsByPageId["github.issues"]?.title,
    ).toBe("Done tab");

    // Older `ready` resolves late -> must be discarded
    resolveSlowReady({
      title: "Stale ready tab",
      filters: { activeTab: "ready", tabs: [] },
      blocks: [],
    });
    await p1;
    expect(
      usePluginAppsStore.getState().documentsByPageId["github.issues"]?.title,
    ).toBe("Done tab");
    expect(usePluginAppsStore.getState().loadingByPageId["github.issues"]).toBe(
      false,
    );
  });

  it("clears active search query when requestOpenItem is triggered so hidden issue can be found", async () => {
    const tabs = [{ value: "in_progress", label: "进行中", count: 1 }];
    const queryClient = makeMockClient(async ({ name, params }) => {
      if (name === "ui.page.render") {
        const q = (params as { query?: string } | undefined)?.query ?? "";
        const items =
          q === ""
            ? [
                {
                  id: "2380",
                  numberBadge: "#2380",
                  title: "Tracking status sync bug",
                  detail: [{ type: "markdown" as const, content: "Found #2380" }],
                },
              ]
            : [];
        return {
          title: "acme/demo",
          filters: { tabs, activeTab: "in_progress", searchPlaceholder: "搜索" },
          blocks: [{ type: "list", title: "进行中", items }],
        } satisfies PluginViewDocument;
      }
      return [];
    }, dispatchMock);

    setPluginAppsCoreClientGetter(() => queryClient);
    usePluginAppsStore.setState({
      filterByPageId: { "github.issues": "in_progress" },
      queryByPageId: { "github.issues": "non-matching-filter" },
    });

    render(<PluginPageView pageId="github.issues" compact />);

    await waitFor(() => {
      expect(usePluginAppsStore.getState().loadingByPageId["github.issues"]).toBe(
        false,
      );
    });

    usePluginAppsStore.getState().requestOpenItem("github.issues", "2380");

    await waitFor(() => {
      expect(screen.getByTestId("plugin-item-detail-view")).toBeTruthy();
    });
    expect(screen.getByText("Found #2380")).toBeTruthy();
    expect(usePluginAppsStore.getState().queryByPageId["github.issues"]).toBe("");
  });
});
