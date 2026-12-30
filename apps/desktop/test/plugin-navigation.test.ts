import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { CommandPalette } from "../src/components/CommandPalette.tsx";
import { FilePreviewModal } from "../src/components/FilePreviewModal.tsx";
import {
  InspectorPanel,
  resolveInitialInspectorTab,
} from "../src/components/InspectorPanel.tsx";
import { PluginItemDetailView } from "../src/components/plugin-page/PluginItemDetailView.tsx";
import { resolveRequestedItemStep } from "../src/components/PluginPageView.tsx";
import { Sidebar } from "../src/components/Sidebar.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import {
  setPluginAppsCoreClientGetter,
  usePluginAppsStore,
} from "../src/store/plugin-apps-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

describe("Plugin page placement across Sidebar, Settings, and CommandPalette", () => {
  it("keeps Sidebar free of global plugin pages while surfacing them with icons and shortcuts in CommandPalette", () => {
    const samplePages = [
      {
        id: "telegram.channel",
        pluginId: "telegram",
        title: "Telegram Bot Console",
        icon: "send",
        order: 10,
        scope: "global" as const,
      },
      {
        id: "github.issues",
        pluginId: "github-issues",
        title: "GitHub Issues",
        icon: "github",
        order: 20,
        scope: "project" as const,
      },
    ];

    Object.assign(usePluginAppsStore.getInitialState(), { pages: samplePages });
    usePluginAppsStore.setState({ pages: samplePages });
    try {
      const sidebarHtml = renderToStaticMarkup(
        createElement(TooltipProvider, null, createElement(Sidebar, { width: 260 })),
      );
      expect(sidebarHtml).not.toContain("Telegram Bot Console");

      const paletteHtml = renderToStaticMarkup(
        createElement(CommandPalette, {
          open: true,
          onOpenChange: () => {},
          onToggleInspector: () => {},
          onToggleIssues: () => {},
        }),
      );
      expect(paletteHtml).toContain("Telegram Bot Console");
      expect(paletteHtml).toContain("GitHub Issues");
      expect(paletteHtml.includes("⇧⌘G") || paletteHtml.includes("Ctrl+Shift+G")).toBe(true);
    } finally {
      Object.assign(usePluginAppsStore.getInitialState(), { pages: [] });
      usePluginAppsStore.setState({ pages: [] });
    }
  });

  it("supports opening a plugin directly on its console tab via settings-store", () => {
    useSettingsStore.getState().openPluginSettings("telegram", "console");
    expect(useSettingsStore.getState().settingsOpen).toBe(true);
    expect(useSettingsStore.getState().activeTab).toBe("plugins");
    expect(useSettingsStore.getState().focusedPluginRequest).toEqual({
      pluginId: "telegram",
      tab: "console",
    });
    useSettingsStore.getState().clearFocusedPluginRequest();
    useSettingsStore.getState().closeSettings();
  });

  it("renders clickable file chips in PluginItemDetailView markdown/comments and supports modal file preview", () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PluginItemDetailView, {
          item: {
            id: "42",
            title: "Fix file preview in GitHub issue",
            detail: [
              {
                type: "markdown",
                content:
                  "Check `apps/desktop/src/App.tsx:10-20` and [design-system.md](docs/design-system.md).",
              },
              {
                type: "comments",
                title: "讨论 (1)",
                items: [
                  {
                    id: "c1",
                    author: "@alice",
                    body: "Also see `plugins/github-issues/src/index.ts`.",
                  },
                ],
              },
            ],
          },
          itemIndex: 0,
          totalItems: 1,
          pageId: "github.issues",
          workspaceCwd: "/tmp/mira-repo",
          actionBusyKey: null,
          onBack: () => {},
          onNavigateOffset: () => {},
          onOpenFile: () => {},
          onTriggerAction: () => {},
          onSubmitForm: () => {},
        }),
      ),
    );
    expect(html).toContain("mira-file-chip");
    expect(html).toContain("App.tsx");
    expect(html).toContain("#L10-20");
    expect(html).toContain("design-system.md");
    expect(html).toContain("index.ts");

    // SSR-safe null render when document is unavailable or closed
    const closedModalHtml = renderToStaticMarkup(
      createElement(FilePreviewModal, {
        file: null,
        onClose: () => {},
      }),
    );
    expect(closedModalHtml).toBe("");
  });

  it("opens InspectorPanel directly to a requested project plugin page without falling back to activity", () => {
    expect(
      resolveInitialInspectorTab({
        openPluginPageId: "github.issues",
        pluginPageRequestNonce: 1,
        effectiveCwd: "/tmp/mira-repo",
      }),
    ).toBe("plugin:github.issues");

    expect(
      resolveInitialInspectorTab({
        browserOpenRequestNonce: 1,
        effectiveCwd: "/tmp/mira-repo",
      }),
    ).toBe("browser");

    expect(
      resolveInitialInspectorTab({
        openPluginPageId: "github.issues",
        pluginPageRequestNonce: 0,
        effectiveCwd: "/tmp/mira-repo",
      }),
    ).toBe("activity");

    const samplePages = [
      {
        id: "github.issues",
        pluginId: "github-issues",
        title: "GitHub Issues",
        icon: "github",
        order: 20,
        scope: "project" as const,
      },
    ];
    Object.assign(usePluginAppsStore.getInitialState(), { pages: samplePages });
    usePluginAppsStore.setState({ pages: samplePages });
    try {
      const html = renderToStaticMarkup(
        createElement(
          TooltipProvider,
          null,
          createElement(InspectorPanel, {
            open: true,
            width: 420,
            maxWidth: 680,
            overlay: false,
            expandTarget: null,
            openPluginPageId: "github.issues",
            pluginPageRequestNonce: 1,
            onClose: () => {},
          }),
        ),
      );
      expect(html).toContain("GitHub Issues");
    } finally {
      Object.assign(usePluginAppsStore.getInitialState(), { pages: [] });
      usePluginAppsStore.setState({ pages: [] });
    }
  });

  it("resolveRequestedItemStep waits for pending/mismatched tab docs instead of bouncing across tabs", () => {
    const tabs = [
      { value: "ready", label: "可开工", count: 1 },
      { value: "in_progress", label: "进行中", count: 1 },
      { value: "done", label: "已完成", count: 1 },
      { value: "unavailable", label: "不可开工", count: 0 },
    ];
    const readyDoc = {
      title: "acme/demo",
      filters: { tabs, activeTab: "ready" },
      blocks: [],
    };
    const inProgressDoc = {
      title: "acme/demo",
      filters: { tabs, activeTab: "in_progress" },
      blocks: [],
    };

    // 1. Cached doc is on `ready`, target #2380 not present -> switches once to `in_progress`
    expect(
      resolveRequestedItemStep({
        targetItemId: "2380",
        detailItemIds: new Set(["100"]),
        query: "",
        error: null,
        loading: false,
        viewDoc: readyDoc,
        filter: "ready",
        pendingFilter: null,
        triedTabs: new Set(),
      }),
    ).toEqual({ action: "switch_filter", nextFilter: "in_progress" });

    // 2. Immediately after setPageFilter("in_progress"), loading may still be false
    //    and viewDoc is still the stale `ready` doc -> MUST wait, never skip to `done`!
    expect(
      resolveRequestedItemStep({
        targetItemId: "2380",
        detailItemIds: new Set(["100"]),
        query: "",
        error: null,
        loading: false,
        viewDoc: readyDoc,
        filter: "in_progress",
        pendingFilter: "in_progress",
        triedTabs: new Set(["ready", "in_progress"]),
      }),
    ).toEqual({ action: "wait" });

    // 3. Even without pendingFilter, mismatched filter vs viewDoc.activeTab must wait
    expect(
      resolveRequestedItemStep({
        targetItemId: "2380",
        detailItemIds: new Set(["100"]),
        query: "",
        error: null,
        loading: false,
        viewDoc: readyDoc,
        filter: "in_progress",
        pendingFilter: null,
        triedTabs: new Set(),
      }),
    ).toEqual({ action: "wait" });

    // 4. Once `in_progress` finishes loading with #2380 -> select immediately
    expect(
      resolveRequestedItemStep({
        targetItemId: "2380",
        detailItemIds: new Set(["2380"]),
        query: "",
        error: null,
        loading: false,
        viewDoc: inProgressDoc,
        filter: "in_progress",
        pendingFilter: "in_progress",
        triedTabs: new Set(["ready", "in_progress"]),
      }),
    ).toEqual({ action: "select", itemId: "2380" });

    // 5. If `in_progress` finishes WITHOUT #2380 -> now advance to `done`
    expect(
      resolveRequestedItemStep({
        targetItemId: "2380",
        detailItemIds: new Set(["2379"]),
        query: "",
        error: null,
        loading: false,
        viewDoc: inProgressDoc,
        filter: "in_progress",
        pendingFilter: "in_progress",
        triedTabs: new Set(["ready", "in_progress"]),
      }),
    ).toEqual({ action: "switch_filter", nextFilter: "done" });

    // 6. Active search query hiding the item -> clear query first
    expect(
      resolveRequestedItemStep({
        targetItemId: "2380",
        detailItemIds: new Set(),
        query: "unrelated-search",
        error: null,
        loading: false,
        viewDoc: inProgressDoc,
        filter: "in_progress",
        pendingFilter: null,
        triedTabs: new Set(),
      }),
    ).toEqual({ action: "clear_query" });

    // 7. Respects targetFilter hint (e.g. bound issue already marked `done`)
    expect(
      resolveRequestedItemStep({
        targetItemId: "2380",
        targetFilter: "done",
        detailItemIds: new Set(["100"]),
        query: "",
        error: null,
        loading: false,
        viewDoc: readyDoc,
        filter: "ready",
        pendingFilter: null,
        triedTabs: new Set(),
      }),
    ).toEqual({ action: "switch_filter", nextFilter: "done" });
  });

  it("discards stale out-of-order renderPage responses so earlier tabs never overwrite newer ones", async () => {
    let resolveSlowReady!: (doc: unknown) => void;
    let resolveFastDone!: (doc: unknown) => void;

    setPluginAppsCoreClientGetter(() => ({
      query: async ({ name, params }) => {
        if (name === "ui.page.render") {
          const filter = (params as { filter?: string } | undefined)?.filter ?? "";
          if (filter === "ready") {
            return new Promise((resolve) => {
              resolveSlowReady = resolve;
            }) as never;
          }
          return new Promise((resolve) => {
            resolveFastDone = resolve;
          }) as never;
        }
        return [] as never;
      },
      dispatch: async () => ({ ok: true }) as never,
      subscribe: () => () => {},
    }));

    try {
      const p1 = usePluginAppsStore
        .getState()
        .renderPage("github.issues", { filter: "ready" });
      const p2 = usePluginAppsStore
        .getState()
        .renderPage("github.issues", { filter: "done" });

      resolveFastDone({
        title: "Done tab",
        filters: { activeTab: "done", tabs: [] },
        blocks: [],
      });
      await p2;
      expect(
        usePluginAppsStore.getState().documentsByPageId["github.issues"]?.title,
      ).toBe("Done tab");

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
    } finally {
      usePluginAppsStore.setState({
        documentsByPageId: {},
        loadingByPageId: {},
        errorByPageId: {},
      });
    }
  });
});
