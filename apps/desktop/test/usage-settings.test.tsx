// @vitest-environment jsdom
import type { UsageOverview } from "@mira/ui-api";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { UsageSettingsTab } from "../src/components/settings/UsageSettingsTab.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import { matchSettingsItemsByTab } from "../src/lib/settings-search.ts";
import en from "../src/locales/en/translation.json";
import zhCN from "../src/locales/zh-CN/translation.json";
import type * as SessionStoreModule from "../src/store/session-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

const core = vi.hoisted(() => ({
  replies: {} as Record<string, (params: never) => unknown>,
  calls: [] as { name: string; params: unknown }[],
  selectSession: vi.fn(),
}));

vi.mock("../src/store/session-store.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof SessionStoreModule>();
  const reply = async (name: string, params: unknown) => {
    core.calls.push({ name, params });
    const handler = core.replies[name];
    if (!handler) throw new Error(`No reply for ${name}`);
    return handler(params as never);
  };
  return {
    ...actual,
    getCoreClient: () => ({
      query: ({ name, params }: { name: string; params: unknown }) => reply(name, params),
      dispatch: ({ name, payload }: { name: string; payload: unknown }) => reply(name, payload),
      onEvent: () => () => {},
    }),
  };
});

const SAMPLE_OVERVIEW: UsageOverview = {
  range: "7d",
  fromDay: "2026-12-23",
  toDay: "2026-12-29",
  timezone: "Asia/Shanghai",
  completeSinceDay: "2026-12-29",
  earliestDataDay: "2026-12-23",
  backfill: {
    done: true,
    cursorSeq: 100,
    highWatermarkSeq: 100,
    progress: 1,
    processedEvents: 12,
  },
  totals: {
    inputTokens: 12_000,
    outputTokens: 3_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 15_000,
    knownCostUsd: 0.12,
    unpricedTokens: 5_000,
    unpricedEvents: 2,
    eventsCount: 5,
    backgroundEvents: 1,
  },
  days: [
    {
      day: "2026-12-28",
      inputTokens: 4_000,
      outputTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 5_000,
      knownCostUsd: 0,
      unpricedTokens: 5_000,
      unpricedEvents: 2,
      eventsCount: 2,
      backgroundEvents: 0,
    },
    {
      day: "2026-12-29",
      inputTokens: 8_000,
      outputTokens: 2_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 10_000,
      knownCostUsd: 0.12,
      unpricedTokens: 0,
      unpricedEvents: 0,
      eventsCount: 3,
      backgroundEvents: 1,
    },
  ],
  projects: [
    {
      projectCwd: "/repos/mira",
      sessionCount: 2,
      inputTokens: 12_000,
      outputTokens: 3_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 15_000,
      knownCostUsd: 0.12,
      unpricedTokens: 5_000,
      unpricedEvents: 2,
      eventsCount: 5,
      backgroundEvents: 1,
    },
  ],
  models: [
    {
      modelSource: "anthropic",
      model: "claude-sonnet-4",
      sessionCount: 2,
      inputTokens: 12_000,
      outputTokens: 3_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 15_000,
      knownCostUsd: 0.12,
      unpricedTokens: 5_000,
      unpricedEvents: 2,
      eventsCount: 5,
      backgroundEvents: 1,
    },
  ],
  sessions: [
    {
      sessionId: "s-live",
      title: "Fix sidebar layout",
      projectCwd: "/repos/mira",
      deleted: false,
      inputTokens: 8_000,
      outputTokens: 2_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 10_000,
      knownCostUsd: 0.12,
      unpricedTokens: 0,
      unpricedEvents: 0,
      eventsCount: 3,
      backgroundEvents: 1,
    },
    {
      sessionId: "s-gone",
      title: "Old deleted run",
      projectCwd: "/repos/mira",
      deleted: true,
      inputTokens: 4_000,
      outputTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 5_000,
      knownCostUsd: 0,
      unpricedTokens: 5_000,
      unpricedEvents: 2,
      eventsCount: 2,
      backgroundEvents: 0,
    },
  ],
  limit: 10,
  totalProjectCount: 1,
  totalModelCount: 1,
  totalSessionCount: 2,
};

function renderPage() {
  return render(
    <TooltipProvider>
      <UsageSettingsTab />
    </TooltipProvider>,
  );
}

beforeAll(async () => {
  await ensureLanguageLoaded("en");
  await ensureLanguageLoaded("zh-CN");
});

beforeEach(async () => {
  core.calls = [];
  core.replies = { "usage.overview": () => SAMPLE_OVERVIEW };
  await i18n.changeLanguage("en");
  useSessionStore.setState({
    connectionState: "connected",
    selectSession: core.selectSession as never,
  } as never);
  useSettingsStore.setState({ settingsOpen: true });
  core.selectSession.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("UsageSettingsTab", () => {
  it("shows totals, unpriced label without displaying free, completeness date, and opens active threads only", async () => {
    renderPage();

    await waitFor(() => expect(screen.getAllByText("15K").length).toBeGreaterThanOrEqual(1));
    expect(screen.getByText(/Complete since 2026-12-29/)).toBeTruthy();
    expect(screen.getByText(/from 2026-12-23/)).toBeTruthy();
    expect(screen.getAllByText(/5K tokens without price/).length).toBeGreaterThan(0);
    // Deleted thread row is not a button, keeps saved title, and has a Deleted badge.
    expect(screen.getByText("Old deleted run")).toBeTruthy();
    expect(screen.getByText("Deleted")).toBeTruthy();
    expect(screen.getByText("Old deleted run").closest("button")).toBeNull();

    // Clicking active thread opens it and closes settings.
    fireEvent.click(screen.getByRole("button", { name: /Fix sidebar layout/ }));
    expect(core.selectSession).toHaveBeenCalledWith("s-live");
    expect(useSettingsStore.getState().settingsOpen).toBe(false);
  });

  it("handles switching ranges, empty state, error retry, and disconnected state", async () => {
    renderPage();
    await waitFor(() => expect(screen.getAllByText("15K").length).toBeGreaterThanOrEqual(1));

    core.replies["usage.overview"] = (params: { range: string }) => ({
      ...SAMPLE_OVERVIEW,
      range: params.range,
      totals: {
        ...SAMPLE_OVERVIEW.totals,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        knownCostUsd: 0,
        unpricedTokens: 0,
        unpricedEvents: 0,
        eventsCount: 0,
        backgroundEvents: 0,
      },
      projects: [],
      models: [],
      sessions: [],
    });
    fireEvent.click(screen.getByRole("button", { name: "30 days" }));
    await waitFor(() =>
      expect(core.calls).toContainEqual({
        name: "usage.overview",
        params: { range: "30d", limit: 10 },
      }),
    );
    await waitFor(() => expect(screen.getByText("No usage recorded in this period.")).toBeTruthy());

    // Error with retry.
    core.replies["usage.overview"] = () => {
      throw new Error("boom");
    };
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy());

    core.replies["usage.overview"] = () => SAMPLE_OVERVIEW;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getAllByText("15K").length).toBeGreaterThanOrEqual(1));

    // Disconnected notice.
    useSessionStore.setState({ connectionState: "disconnected" } as never);
    await waitFor(() =>
      expect(screen.getByText(en.settings.usage.offline)).toBeTruthy(),
    );
  });

  it("shows backfill progress while history indexing is incomplete", async () => {
    core.replies["usage.overview"] = () => ({
      ...SAMPLE_OVERVIEW,
      backfill: {
        done: false,
        cursorSeq: 40,
        highWatermarkSeq: 100,
        progress: 0.4,
        processedEvents: 4,
      },
    });
    renderPage();
    await waitFor(() =>
      expect(screen.getByText(/Indexing earlier history \(40%\)/)).toBeTruthy(),
    );
  });

  it("is discoverable via settings search in English and Chinese", () => {
    const enT = (key: string) => {
      const parts = key.split(".");
      let cur: unknown = en;
      for (const p of parts) cur = (cur as Record<string, unknown> | undefined)?.[p];
      return typeof cur === "string" ? cur : key;
    };
    const zhT = (key: string) => {
      const parts = key.split(".");
      let cur: unknown = zhCN;
      for (const p of parts) cur = (cur as Record<string, unknown> | undefined)?.[p];
      return typeof cur === "string" ? cur : key;
    };

    const enHits = matchSettingsItemsByTab("usage", enT, {
      usage: { id: "usage", labelKey: "settings.tabs.usage", groupKey: "settings.navGroups.system" },
    });
    expect(enHits.get("usage")?.map((m) => m.id)).toContain("usage.overview");

    const zhHits = matchSettingsItemsByTab("用量", zhT, {
      usage: { id: "usage", labelKey: "settings.tabs.usage", groupKey: "settings.navGroups.system" },
    });
    expect(zhHits.get("usage")?.map((m) => m.id)).toContain("usage.overview");
  });
});
