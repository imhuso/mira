import { beforeEach, describe, expect, test, vi } from "vitest";
import "../src/i18n/index.ts";
import { createCoreSettingsSync } from "../src/store/core-settings-sync.ts";
import {
  syncCoreSettingsFromCore,
  syncCoreSettingsWithRetry,
} from "../src/store/session/hydration.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";
import { useToastStore } from "../src/store/toast-store.ts";

type Command = { name: string; payload?: unknown };

function makeClient(opts: {
  dispatch?: (command: Command) => Promise<unknown>;
  config?: Record<string, unknown>;
}) {
  const dispatch = vi.fn(opts.dispatch ?? (async () => ({ ok: true })));
  const query = vi.fn(async (command: Command) =>
    command.name === "config.get" ? (opts.config ?? {}) : null,
  );
  return {
    client: { dispatch, query } as unknown as Parameters<
      typeof createCoreSettingsSync
    >[0]["client"],
    dispatch,
    query,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("core settings sync", () => {
  beforeEach(() => {
    useToastStore.setState({ items: [] });
  });

  test("rejected write rolls back to Core values and shows a humanized error", async () => {
    const { client, dispatch, query } = makeClient({
      dispatch: async () => {
        throw new Error("forbidden");
      },
      config: { theme: "light" },
    });
    const sync = createCoreSettingsSync({
      client,
      set: () => {},
      isConnected: () => true,
    });

    sync.onSettingsPatch({ theme: "dark" });
    await flush();
    await flush();

    expect(dispatch).toHaveBeenCalledWith({
      name: "config.set",
      payload: { key: "theme", value: "dark" },
    });
    // Rollback re-reads Core and never pushes local values back.
    expect(query).toHaveBeenCalledWith({ name: "config.get" });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const toasts = useToastStore.getState().items;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.tone).toBe("error");
    expect(toasts[0]?.title).toBeTruthy();
    expect(toasts[0]?.message).not.toContain("{");
  });

  test("routes stars, defaultModel, sort order and reasoning through Core commands", async () => {
    const { client, dispatch } = makeClient({});
    const sync = createCoreSettingsSync({
      client,
      set: () => {},
      isConnected: () => true,
    });
    sync.onStars(["openai/gpt-5"]);
    sync.onSettingsPatch({ defaultModel: "openai/gpt-5", defaultCwd: " . " });
    sync.onProjectSortOrder("name");
    sync.onReasoning("openai/gpt-5", "high");
    await flush();
    const calls = dispatch.mock.calls.map((c) => c[0]);
    expect(calls).toEqual([
      { name: "config.set", payload: { key: "stars", value: ["openai/gpt-5"] } },
      { name: "config.set", payload: { key: "defaultCwd", value: "" } },
      { name: "config.set", payload: { key: "defaultModel", value: "openai/gpt-5" } },
      { name: "config.set", payload: { key: "projectSortOrder", value: "name" } },
      {
        name: "model.reasoning.set",
        payload: { model: "openai/gpt-5", level: "high" },
      },
    ]);
  });

  test("offline writes are queued (last per key) and replayed by flushPending", async () => {
    const { client, dispatch } = makeClient({});
    let connected = false;
    const sync = createCoreSettingsSync({
      client,
      set: () => {},
      isConnected: () => connected,
    });
    sync.onStars(["a/one"]);
    sync.onStars(["a/one", "b/two"]);
    sync.onSettingsPatch({ theme: "dark" });
    await flush();
    expect(dispatch).not.toHaveBeenCalled();
    expect(sync.writer.pendingCount()).toBe(2);

    connected = true;
    await sync.writer.flushPending();
    expect(sync.writer.pendingCount()).toBe(0);
    expect(dispatch.mock.calls.map((c) => c[0])).toEqual([
      { name: "config.set", payload: { key: "stars", value: ["a/one", "b/two"] } },
      { name: "config.set", payload: { key: "theme", value: "dark" } },
    ]);
  });

  test("syncCoreSettingsFromCore with migrateLegacy:false never calls config.set", async () => {
    const { client, dispatch } = makeClient({
      config: { stars: [], reasoningLevels: {} },
    });
    await syncCoreSettingsFromCore(client, () => {}, { migrateLegacy: false });
    expect(dispatch).not.toHaveBeenCalled();
  });

  test.each([
    // Older versions never stored `system` in Core: keep the local value and upload it.
    ["system", { language: "en", languageConfigured: false }, "system", true],
    ["zh-CN", { language: "en", languageConfigured: true }, "en", false],
    ["en", { language: "en", languageConfigured: false }, "en", false],
  ] as const)(
    "local language %s with Core %o resolves to %s",
    async (local, config, expected, uploads) => {
      useSettingsStore.setState({ language: local, coreSynced: {} });
      const { client, dispatch } = makeClient({ config });
      await syncCoreSettingsFromCore(client, () => {}, { migrateLegacy: true });
      expect(useSettingsStore.getState().language).toBe(expected);
      const sent = dispatch.mock.calls.some(
        ([c]) => (c.payload as { key?: string } | undefined)?.key === "language",
      );
      expect(sent).toBe(uploads);
    },
  );

  test("syncCoreSettingsWithRetry retries transient config.get failures and restores Core theme", async () => {
    useSettingsStore.getState().resetSettings();
    let calls = 0;
    const query = vi.fn(async (command: Command) => {
      if (command.name !== "config.get") return null;
      calls += 1;
      if (calls < 3) {
        throw new Error("transient core handoff");
      }
      return { theme: "light", colorTheme: "nord" };
    });
    const dispatch = vi.fn(async () => ({ ok: true }));
    const client = { dispatch, query } as unknown as Parameters<
      typeof syncCoreSettingsWithRetry
    >[0];

    const scheduled: Array<() => void> = [];
    const delays: number[] = [];
    await syncCoreSettingsWithRetry(client, () => {}, {
      migrateLegacy: true,
      isConnected: () => true,
      retryDelaysMs: [10, 20, 30],
      schedule: (fn, ms) => {
        delays.push(ms);
        scheduled.push(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });

    expect(calls).toBe(1);
    expect(delays).toEqual([10]);
    scheduled.shift()?.();
    await flush();
    expect(calls).toBe(2);
    expect(delays).toEqual([10, 20]);
    scheduled.shift()?.();
    await flush();
    expect(calls).toBe(3);
    expect(useSettingsStore.getState().theme).toBe("light");
    expect(useSettingsStore.getState().colorTheme).toBe("nord");
    expect(dispatch).not.toHaveBeenCalled();
  });

  test("syncCoreSettingsWithRetry stops retrying when disconnected or superseded", async () => {
    const query = vi.fn(async () => {
      throw new Error("offline");
    });
    const dispatch = vi.fn(async () => ({ ok: true }));
    const client = { dispatch, query } as unknown as Parameters<
      typeof syncCoreSettingsWithRetry
    >[0];

    let connected = true;
    const scheduledDisconnected: Array<() => void> = [];
    await syncCoreSettingsWithRetry(client, () => {}, {
      migrateLegacy: false,
      isConnected: () => connected,
      retryDelaysMs: [10, 20],
      schedule: (fn) => {
        scheduledDisconnected.push(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });
    expect(query).toHaveBeenCalledTimes(1);
    connected = false;
    scheduledDisconnected.shift()?.();
    await flush();
    expect(query).toHaveBeenCalledTimes(1);

    let stale = false;
    const scheduledStale: Array<() => void> = [];
    await syncCoreSettingsWithRetry(client, () => {}, {
      migrateLegacy: false,
      isConnected: () => true,
      isStale: () => stale,
      retryDelaysMs: [10, 20],
      schedule: (fn) => {
        scheduledStale.push(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });
    expect(query).toHaveBeenCalledTimes(2);
    stale = true;
    scheduledStale.shift()?.();
    await flush();
    expect(query).toHaveBeenCalledTimes(2);
  });
});
