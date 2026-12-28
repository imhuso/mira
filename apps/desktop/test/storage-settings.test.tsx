// @vitest-environment jsdom
import type { StorageOverview, StoragePolicy, StoragePreview, StorageRun, UiEvent } from "@mira/ui-api";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StorageSettingsTab } from "../src/components/settings/StorageSettingsTab.tsx";
import { mergeRuns, STORAGE_KEEP_REASONS } from "../src/components/settings/storage-view.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import { RpcError } from "../src/lib/core-client.ts";
import { matchSettingsItemsByTab } from "../src/lib/settings-search.ts";
import en from "../src/locales/en/translation.json";
import zhCN from "../src/locales/zh-CN/translation.json";
import type * as SessionStoreModule from "../src/store/session-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

const core = vi.hoisted(() => ({
  replies: {} as Record<string, (params: never) => unknown>,
  calls: [] as { name: string; params: unknown }[],
  listeners: new Set<(event: UiEvent) => void>(),
}));

vi.mock("../src/store/session-store.ts", async (importOriginal) => {
  const reply = async (name: string, params: unknown) => {
    core.calls.push({ name, params });
    const handler = core.replies[name];
    if (!handler) throw new Error(`No reply for ${name}`);
    return handler(params as never);
  };
  return {
    ...(await importOriginal<typeof SessionStoreModule>()),
    getCoreClient: () => ({
      query: ({ name, params }: { name: string; params: unknown }) => reply(name, params),
      dispatch: ({ name, payload }: { name: string; payload: unknown }) => reply(name, payload),
      onEvent: (handler: (event: UiEvent) => void) => {
        core.listeners.add(handler);
        return () => core.listeners.delete(handler);
      },
    }),
  };
});

const text = (en: string) => ({ en, zh: `${en}-zh` });

const OVERVIEW: StorageOverview = {
  scanning: false,
  scannedAt: Date.now(),
  totalBytes: 3 * 1024 ** 3,
  reclaimableBytes: 1024 ** 3,
  areas: [{ id: "browser", label: text("Browser data"), bytes: 2 * 1024 ** 3 }],
  categories: [
    {
      id: "browser.cache",
      areaId: "browser",
      label: text("Browser cache"),
      description: text("Rebuilt when needed."),
      content: false,
      ageApplies: false,
      reclaimableBytes: 1024 ** 2,
      itemCount: 1,
    },
    {
      id: "sessions.archived",
      areaId: "sessions",
      label: text("Archived sessions"),
      description: text("Whole sessions."),
      content: true,
      ageApplies: true,
      reclaimableBytes: 1024 ** 2,
      itemCount: 2,
    },
  ],
};

const CACHE_PREVIEW: StoragePreview = {
  planId: "plan-1",
  createdAt: 0,
  expiresAt: 1,
  olderThanDays: 30,
  itemCount: 1,
  bytes: 1024 ** 2,
  requiresPermanentConfirmation: false,
  categories: [
    {
      id: "browser.cache",
      content: false,
      itemCount: 1,
      bytes: 1024 ** 2,
      items: [{ id: "i1", label: "GPU cache", bytes: 1024 ** 2 }],
      kept: STORAGE_KEEP_REASONS.map((reason) => ({
        id: reason,
        label: `kept ${reason}`,
        bytes: null,
        reason,
      })),
      keptCount: STORAGE_KEEP_REASONS.length,
    },
  ],
};

const CONTENT_PREVIEW: StoragePreview = {
  ...CACHE_PREVIEW,
  planId: "plan-2",
  itemCount: 3,
  requiresPermanentConfirmation: true,
  categories: [
    ...CACHE_PREVIEW.categories,
    { id: "sessions.archived", content: true, itemCount: 2, bytes: 0, items: [], kept: [], keptCount: 0 },
  ],
};

const RUN: StorageRun = {
  id: "run-1",
  trigger: "manual",
  state: "running",
  startedAt: 1_000,
  total: 3,
  processed: 1,
  removed: 1,
  skipped: 0,
  failed: 0,
  freedBytes: 1024,
  estimatedBytes: 5 * 1024 ** 2,
  requiresPermanentConfirmation: false,
  categories: [
    { id: "sessions.archived", label: text("Archived sessions"), removed: 1, skipped: 0, failed: 0, freedBytes: 1024, total: 3 },
  ],
  issues: [],
};

const WAITING: StorageRun = {
  ...RUN,
  state: "awaiting_confirmation",
  total: 6,
  processed: 0,
  removed: 0,
  freedBytes: 0,
  requiresPermanentConfirmation: true,
  olderThanDays: 45,
  categories: [
    { id: "sessions.archived", label: text("Archived sessions"), removed: 0, skipped: 0, failed: 0, freedBytes: 0, total: 5 },
    { id: "browser.cache", label: text("Browser cache"), removed: 0, skipped: 0, failed: 0, freedBytes: 0, total: 1 },
  ],
  pendingItems: [
    { categoryId: "sessions.archived", label: "Old session", bytes: 2 * 1024 ** 2, lastUsedAt: 1_000 },
    { categoryId: "browser.cache", label: "GPU cache", bytes: null },
  ],
};

const POLICY: StoragePolicy = {
  subagentSessions: { enabled: true, days: 14 },
  subagentTranscripts: { enabled: false, days: 2 },
  archivedTranscripts: { enabled: true, days: 14 },
  defaults: {
    subagentSessions: { enabled: true, days: 14 },
    subagentTranscripts: { enabled: true, days: 2 },
    archivedTranscripts: { enabled: true, days: 14 },
  },
  fixedRules: [
    { id: "deliveredInbox", days: 7 },
    { id: "somethingNew", days: 90 },
  ],
  worktrees: { archivedDays: 7 },
};

const callsTo = (name: string) => core.calls.filter((c) => c.name === name).map((c) => c.params);
const emit = (topic: string, payload: unknown) =>
  act(() => {
    for (const listener of core.listeners) listener({ topic, timestamp: 0, payload });
  });
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });

const renderPage = async () => {
  render(
    <TooltipProvider>
      <StorageSettingsTab />
    </TooltipProvider>,
  );
  await screen.findByRole("switch", { name: "Trim archived transcripts" });
};

const review = async () => {
  fireEvent.click(button("Check and clean up…"));
  const dialog = await screen.findByRole("dialog", { name: "Check and clean up" });
  await within(dialog).findByText(/will be removed, about/);
  return dialog;
};

describe("storage settings", () => {
  beforeAll(async () => {
    await ensureLanguageLoaded("en");
    await i18n.changeLanguage("en");
  });

  beforeEach(() => {
    core.calls.length = 0;
    core.listeners.clear();
    core.replies = {
      "storage.overview": () => OVERVIEW,
      "storage.history": () => ({ runs: [] }),
      "storage.policy.get": () => POLICY,
      "storage.policy.set": () => POLICY,
      "storage.preview": () => CACHE_PREVIEW,
      "storage.clean": () => RUN,
      "storage.confirm": () => RUN,
      "storage.cancel": () => ({ ...RUN, state: "cancelled" }),
    };
    useSessionStore.setState({ connectionState: "connected", deniedCommands: {} } as never);
  });

  afterEach(cleanup);

  it("shows usage and never preselects or hides the label of session content", async () => {
    await renderPage();
    expect(screen.getByText("3.00 GB")).toBeTruthy();
    expect(screen.getByText("Browser data")).toBeTruthy();

    const cache = screen.getByRole("checkbox", { name: "Browser cache" });
    const sessions = screen.getByRole("checkbox", {
      name: "Archived sessions, Permanently deletes",
    });
    expect(cache.getAttribute("aria-checked")).toBe("true");
    expect(sessions.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Permanently deletes")).toBeTruthy();

    await review();
    expect(callsTo("storage.preview")).toEqual([
      { categories: ["browser.cache"], olderThanDays: 30 },
    ]);
  });

  it("explains every reason for keeping an item", async () => {
    await renderPage();
    await review();
    fireEvent.click(button(/^Browser cache ?Remove 1/));
    expect(screen.getByText("GPU cache")).toBeTruthy();
    for (const reason of STORAGE_KEEP_REASONS) {
      const row = screen.getByText(`kept ${reason}`).closest("li") as HTMLElement;
      expect(within(row).getByText(en.settings.storage.reasons[reason])).toBeTruthy();
      expect(zhCN.settings.storage.reasons[reason]).toBeTruthy();
    }
  });

  it("lists what goes before a cleanup without content and sends no permanent approval", async () => {
    await renderPage();
    const dialog = await review();
    expect(callsTo("storage.clean")).toEqual([]);
    expect(within(dialog).queryByRole("alert")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Clean up" }));
    await waitFor(() => expect(callsTo("storage.clean")).toEqual([{ planId: "plan-1" }]));
    expect((await screen.findByRole("progressbar")).getAttribute("aria-valuenow")).toBe("1");
  });

  it("sends permanent approval only from the dialog that warns about it", async () => {
    core.replies["storage.preview"] = () => CONTENT_PREVIEW;
    await renderPage();
    fireEvent.click(screen.getByRole("checkbox", { name: /Archived sessions/ }));
    let dialog = await review();
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "2 items with session content will be permanently deleted. This cannot be undone.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(callsTo("storage.clean")).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete permanently" }));
    await waitFor(() =>
      expect(callsTo("storage.clean")).toEqual([{ planId: "plan-2", confirmPermanent: true }]),
    );
  });

  it("can be closed while checking, and ignores that late result", async () => {
    await renderPage();
    let finish: (value: StoragePreview) => void = () => {};
    core.replies["storage.preview"] = () =>
      new Promise<StoragePreview>((resolve) => {
        finish = resolve;
      });
    fireEvent.click(button("Check and clean up…"));
    expect(screen.getByText("Checking what can be cleaned…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clean up" })).toBeNull();
    const finishFirst = finish;
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(button("Check and clean up…"));
    await act(async () => finishFirst(CACHE_PREVIEW));
    expect(screen.queryByText(/will be removed, about/)).toBeNull();
    await act(async () => finish(CACHE_PREVIEW));
    expect(screen.getByText(/will be removed, about/)).toBeTruthy();
  });

  it("folds categories without anything to clean and does not select them", async () => {
    core.replies["storage.overview"] = () => ({
      ...OVERVIEW,
      categories: [
        ...OVERVIEW.categories,
        { ...OVERVIEW.categories[0]!, id: "logs", label: text("Old logs"), reclaimableBytes: 0 },
        { ...OVERVIEW.categories[0]!, id: "tmp", label: text("Temp"), reclaimableBytes: null },
      ],
    });
    await renderPage();
    expect(screen.queryByRole("checkbox", { name: "Old logs" })).toBeNull();
    // An unknown size is not the same as nothing to clean.
    expect(screen.getByRole("checkbox", { name: "Temp" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(button("1 category has nothing to clean up"));
    expect(screen.getByRole("checkbox", { name: "Old logs" }).getAttribute("aria-checked")).toBe(
      "false",
    );
  });

  it("toggles a category once when its text is clicked", async () => {
    await renderPage();
    fireEvent.click(screen.getByText("Rebuilt when needed."));
    expect(
      screen.getByRole("checkbox", { name: "Browser cache" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("folds small areas but never one that could not be measured", async () => {
    const areas = Array.from({ length: 8 }, (_, index) => ({
      id: `a${index}`,
      label: text(`Area ${index}`),
      bytes: (8 - index) * 1024 ** 2,
    }));
    core.replies["storage.overview"] = () => ({
      ...OVERVIEW,
      areas: [...areas, { id: "bad", label: text("Broken"), bytes: null, error: "EACCES" }],
    });
    await renderPage();
    expect(screen.getByText("Area 4")).toBeTruthy();
    expect(screen.queryByText("Area 5")).toBeNull();
    expect(screen.getByText("3 more")).toBeTruthy();
    expect(screen.getByText("Broken")).toBeTruthy();
    fireEvent.click(button("Show all"));
    expect(screen.getByText("Area 7")).toBeTruthy();
  });

  it("folds the history behind the latest cleanup that did something", async () => {
    const quiet: StorageRun = { ...RUN, trigger: "automatic", state: "done", removed: 0, skipped: 7, freedBytes: 0 };
    core.replies["storage.history"] = () => ({
      runs: [
        { ...quiet, id: "q1" },
        { ...quiet, id: "failed", failed: 2, skipped: 0 },
      ],
    });
    await renderPage();
    const latest = await screen.findByRole("button", { name: /^Latest/ });
    expect(within(latest).getByText("2 failed")).toBeTruthy();
    expect(screen.queryByText("7 skipped")).toBeNull();
    fireEvent.click(latest);
    expect(screen.getByText("7 skipped")).toBeTruthy();
  });

  it("offers the age only when it applies, and checks with it", async () => {
    await renderPage();
    expect(screen.queryByRole("button", { name: "Not used for at least" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /Archived sessions/ }));
    fireEvent.keyDown(button("Not used for at least"), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "90 days" }));
    fireEvent.click(await screen.findByRole("button", { name: "Check and clean up…" }));
    await waitFor(() =>
      expect(callsTo("storage.preview").at(-1)).toEqual({
        categories: ["browser.cache", "sessions.archived"],
        olderThanDays: 90,
      }),
    );
  });

  it("asks for a new preview when the plan has expired", async () => {
    core.replies["storage.clean"] = () => {
      throw new RpcError("plan expired", -32000, { code: "STORAGE_PLAN_EXPIRED" });
    };
    await renderPage();
    await review();
    fireEvent.click(button("Clean up"));
    expect(
      await screen.findByText(
        "This preview is no longer valid. Create a new preview and clean up again",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/will be removed, about/)).toBeNull();
    fireEvent.click(button("Retry"));
    expect(await screen.findByText(/will be removed, about/)).toBeTruthy();
  });

  it("lets the user confirm a cleanup requested elsewhere, only through the dialog", async () => {
    const waiting: StorageRun = { ...WAITING, categories: RUN.categories, total: 3 };
    core.replies["storage.history"] = () => ({ runs: [waiting] });
    await renderPage();
    const card = await screen.findByRole("region", {
      name: "A cleanup is waiting for your confirmation",
    });
    expect(within(card).getByText(/Nothing is deleted until you confirm it here/)).toBeTruthy();
    expect(within(card).getByText("3 items")).toBeTruthy();
    expect(within(card).getByText("3 items will be removed, about 5.0 MB")).toBeTruthy();
    expect(button("Check and clean up…").disabled).toBe(true);

    fireEvent.click(within(card).getByRole("button", { name: "Confirm…" }));
    expect(callsTo("storage.confirm")).toEqual([]);
    const dialog = screen.getByRole("alertdialog", { name: "Permanently delete session content?" });
    expect(dialog.textContent).toContain("3 items with session content");
    expect(dialog.textContent).toContain("About 5.0 MB will be freed.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(callsTo("storage.confirm")).toEqual([{ runId: "run-1" }]));
    expect(await screen.findByRole("progressbar")).toBeTruthy();
  });

  it("cancels a waiting cleanup, and offers no confirmation where it is not allowed", async () => {
    useSessionStore.setState({ deniedCommands: { "storage.confirm": true } } as never);
    core.replies["storage.history"] = () => ({
      runs: [{ ...RUN, state: "awaiting_confirmation", requiresPermanentConfirmation: true }],
    });
    await renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel cleanup" }));
    expect(screen.queryByRole("button", { name: "Confirm…" })).toBeNull();
    await waitFor(() => expect(callsTo("storage.cancel")).toEqual([{ runId: "run-1" }]));
  });

  it("shows what a waiting cleanup would delete, by category", async () => {
    core.replies["storage.history"] = () => ({ runs: [WAITING] });
    await renderPage();
    const card = await screen.findByRole("region", {
      name: "A cleanup is waiting for your confirmation",
    });
    expect(within(card).getByText("Not used for at least 45 days")).toBeTruthy();
    const group = (name: string) =>
      within(within(card).getByText(name).closest("div") as HTMLElement);
    const sessions = group("Archived sessions");
    expect(sessions.getByText("Permanently deletes")).toBeTruthy();
    expect(sessions.getByText("Old session")).toBeTruthy();
    expect(sessions.getByText("2.0 MB")).toBeTruthy();
    expect(sessions.getByText("4 more not shown")).toBeTruthy();
    expect(sessions.queryByText("GPU cache")).toBeNull();
    const cache = group("Browser cache");
    expect(cache.getByText("GPU cache")).toBeTruthy();
    expect(cache.getByText("Size unknown")).toBeTruthy();
    expect(cache.queryByText(/more not shown/)).toBeNull();
    expect(cache.queryByText("Permanently deletes")).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "Confirm…" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("5 items with session content");
    expect(dialog.textContent).toContain("1 other item will also be removed.");
  });

  it("closes the dialog and says so when the cleanup is cancelled or expires meanwhile", async () => {
    core.replies["storage.history"] = () => ({ runs: [WAITING] });
    await renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm…" }));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    emit("storage.run.updated", { ...WAITING, state: "cancelled", pendingItems: undefined });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("alert").textContent).toBe(
      "This cleanup was cancelled or expired before you confirmed it. Nothing was deleted.",
    );
    expect(callsTo("storage.confirm")).toEqual([]);
  });

  it("closes the dialog without that notice when the cleanup was confirmed elsewhere", async () => {
    core.replies["storage.history"] = () => ({ runs: [WAITING] });
    await renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm…" }));
    emit("storage.run.updated", { ...WAITING, state: "running" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("progressbar")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("follows a run to its result with translated reasons and no raw errors", async () => {
    await renderPage();
    emit("storage.run.updated", RUN);
    expect(screen.getByRole("progressbar")).toBeTruthy();
    emit("storage.run.updated", {
      ...RUN,
      state: "done",
      processed: 3,
      skipped: 1,
      failed: 1,
      finishedAt: 2_000,
      issues: [
        {
          categoryId: "sessions.archived",
          label: "Session A",
          outcome: "skipped",
          reason: "pinned",
          detail: "Pinned by user",
        },
        { categoryId: "sessions.archived", label: "Session B", outcome: "failed", reason: "EACCES: {raw}" },
      ],
    });
    const card = screen.getByRole("region", { name: "Cleanup finished" });
    expect(within(card).getByText("Pinned")).toBeTruthy();
    expect(within(card).queryByText("Pinned by user")).toBeNull();
    expect(within(card).getByText("The operation could not be completed")).toBeTruthy();
    expect(card.textContent).not.toContain("EACCES");
    expect(within(card).getAllByText("1 KB freed · 1 removed · 1 skipped · 1 failed")).toHaveLength(
      1,
    );
    // Space changed, so the overview is measured again.
    await waitFor(() => expect(callsTo("storage.overview")).toContainEqual({ refresh: true }));

    fireEvent.click(within(card).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: "Cleanup finished" })).toBeNull();
    expect(screen.getByRole("button", { name: /Manual cleanup/ })).toBeTruthy();
  });

  it("saves a safer policy at once and confirms one that deletes more", async () => {
    await renderPage();
    fireEvent.click(screen.getByRole("switch", { name: "Trim archived transcripts" }));
    await waitFor(() =>
      expect(callsTo("storage.policy.set")).toEqual([{ archivedTranscripts: { enabled: false } }]),
    );

    const transcripts = screen.getByRole<HTMLButtonElement>("switch", {
      name: "Delete archived subagent transcripts",
    });
    await waitFor(() => expect(transcripts.disabled).toBe(false));
    fireEvent.click(transcripts);
    expect(callsTo("storage.policy.set")).toHaveLength(1);
    const dialog = screen.getByRole("alertdialog", { name: "Delete more automatically?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(callsTo("storage.policy.set")[1]).toEqual({ subagentTranscripts: { enabled: true } }),
    );
  });

  it("shows defaults and fixed rules, and links to the worktree setting", async () => {
    await renderPage();
    expect(button("Keep for: Trim archived transcripts").textContent).toBe("14 days (default)");
    fireEvent.click(button("Also cleaned regularly"));
    expect(screen.getByText("Delivered session messages")).toBeTruthy();
    // A rule added by a newer Core still shows.
    expect(screen.getByText("somethingNew")).toBeTruthy();
    fireEvent.click(button("Change"));
    expect(useSettingsStore.getState().locateSettingId).toBe("general.worktreeCleanupArchivedDays");
    useSettingsStore.getState().clearLocateSetting();
    useSettingsStore.getState().closeSettings();
  });

  it("shows a quiet first scan, then the result from the event", async () => {
    core.replies["storage.overview"] = () => ({
      ...OVERVIEW,
      scanning: true,
      scannedAt: null,
      areas: [],
      categories: [],
    });
    await renderPage();
    expect(screen.getByText("Scanning…")).toBeTruthy();
    expect(button("Rescan").disabled).toBe(true);
    emit("storage.overview.updated", OVERVIEW);
    expect(screen.getByText("Browser data")).toBeTruthy();
  });

  it("shows how far record compression is", async () => {
    await renderPage();
    const at = (compression: StorageOverview["compression"]) =>
      emit("storage.overview.updated", { ...OVERVIEW, compression });
    at({ state: "running", progress: 0.456, savedBytes: 0 });
    expect(screen.getByText("Compressing older session records… 45%")).toBeTruthy();
    at({ state: "waiting", progress: 1, savedBytes: 1024 ** 2 });
    expect(screen.getByText(/once running sessions finish/)).toBeTruthy();
    at({ state: "done", progress: 1, savedBytes: 0 });
    expect(screen.getByText("Older session records are compressed")).toBeTruthy();
    at({ state: "done", progress: 1, savedBytes: 100 * 1024 ** 2 });
    expect(screen.getByText(/compressed, 100.* saved/)).toBeTruthy();
  });

  it("reports a failed load with a retry, and being offline", async () => {
    core.replies["storage.overview"] = () => {
      throw new Error("EIO {raw}");
    };
    await renderPage();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The operation could not be completed",
    );
    core.replies["storage.overview"] = () => OVERVIEW;
    fireEvent.click(button("Retry"));
    expect(await screen.findByText("Browser data")).toBeTruthy();

    cleanup();
    useSessionStore.setState({ connectionState: "disconnected" } as never);
    render(<StorageSettingsTab />);
    expect(screen.getByRole("alert").textContent).toContain("Not connected");
  });

  it("lists automatic runs with what they removed", async () => {
    core.replies["storage.history"] = () => ({
      runs: [
        {
          ...RUN,
          trigger: "automatic",
          state: "done",
          finishedAt: 2_000,
          categories: [],
          counts: { subagentSessionsDeleted: 4, inboxDeleted: 0 },
        },
      ],
    });
    await renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /^Latest/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Automatic cleanup/ }));
    const row = screen.getByText("Subagent sessions").closest("li") as HTMLElement;
    expect(within(row).getByText("4")).toBeTruthy();
    expect(screen.queryByText("Delivered session messages")).toBeNull();
  });

  it("says so when another cleanup is already active", async () => {
    core.replies["storage.clean"] = () => {
      throw new RpcError("busy", -32000, { code: "STORAGE_RUN_ACTIVE" });
    };
    await renderPage();
    await review();
    fireEvent.click(button("Clean up"));
    expect(await screen.findByText(/Another cleanup is already running or waiting/)).toBeTruthy();
  });

  it("keeps the copy of a run that got further", () => {
    const done: StorageRun = { ...RUN, state: "done", processed: 3 };
    expect(mergeRuns([done], [RUN])).toEqual([done]);
    expect(mergeRuns([RUN], [done])).toEqual([done]);
    expect(mergeRuns([{ ...RUN, state: "awaiting_confirmation" }], [RUN])).toEqual([RUN]);
  });

  it("can be found in the settings search in both languages", () => {
    const translate = (dict: object) => (key: string, fallback?: string) => {
      const value = key
        .split(".")
        .reduce<unknown>((cur, part) => (cur as Record<string, unknown> | undefined)?.[part], dict);
      return typeof value === "string" ? value : (fallback ?? key);
    };
    const ids = (query: string, dict: object) =>
      (matchSettingsItemsByTab(query, translate(dict), {}).get("storage") ?? []).map((m) => m.id);
    expect(ids("disk", en)).toContain("storage.overview");
    expect(ids("自动清理", zhCN)).toContain("storage.automatic");
  });
});
