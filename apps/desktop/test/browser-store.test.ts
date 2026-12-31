import {
  BROWSER_PROFILES_UPDATED_TOPIC,
  type BrowserProfileView,
  type UiClient,
} from "@mira/ui-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROJECT_DEFAULT: BrowserProfileView = {
  id: "prof-default",
  name: "default",
  scope: "project",
  projectPath: "/proj/a",
  createdAt: 1,
  lastUsedAt: 1,
  boundOrigins: [],
  snapshotCount: 0,
  hostPreference: "auto",
};

const GLOBAL_PROFILE: BrowserProfileView = {
  id: "prof-global",
  name: "shared",
  scope: "global",
  createdAt: 1,
  lastUsedAt: 1,
  boundOrigins: [],
  snapshotCount: 0,
  hostPreference: "auto",
};

function createFakeClient(
  onQuery: (name: string, params?: Record<string, unknown>) => Promise<unknown>,
  onDispatch: (name: string, payload?: Record<string, unknown>) => Promise<unknown>,
) {
  const subscribers = new Map<string, Array<(ev: { payload: unknown }) => void>>();
  const client = {
    query: vi.fn((req: { name: string; params?: Record<string, unknown> }) =>
      onQuery(req.name, req.params),
    ),
    dispatch: vi.fn((req: { name: string; payload?: Record<string, unknown> }) =>
      onDispatch(req.name, req.payload),
    ),
    subscribe: vi.fn((topic: string, fn: (ev: { payload: unknown }) => void) => {
      const list = subscribers.get(topic) ?? [];
      list.push(fn);
      subscribers.set(topic, list);
      return () => {
        const cur = subscribers.get(topic);
        if (!cur) return;
        const idx = cur.indexOf(fn);
        if (idx >= 0) cur.splice(idx, 1);
      };
    }),
  } as unknown as UiClient;

  return {
    client,
    emit(topic: string, payload: unknown) {
      for (const fn of subscribers.get(topic) ?? []) {
        fn({ payload });
      }
    },
  };
}

describe("useBrowserStore profile scoping and push updates", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("keeps project default profile when global-only browser.profiles.updated arrives", async () => {
    const { bindBrowserStoreClient, useBrowserStore } = await import(
      "../src/store/browser-store.ts"
    );
    const fake = createFakeClient(
      async (name, params) => {
        if (name === "browser.profile.list") {
          return {
            profiles: params?.cwd === "/proj/a" ? [PROJECT_DEFAULT, GLOBAL_PROFILE] : [GLOBAL_PROFILE],
          };
        }
        return { tabs: [] };
      },
      async () => ({}),
    );
    bindBrowserStoreClient(() => fake.client, () => null);

    await useBrowserStore.getState().refreshProfiles("/proj/a");
    expect(useBrowserStore.getState().profiles.map((p) => p.name)).toEqual([
      "default",
      "shared",
    ]);

    // Core pushes only global profiles on lease/process events.
    fake.emit(BROWSER_PROFILES_UPDATED_TOPIC, { profiles: [GLOBAL_PROFILE] });
    await vi.waitFor(() => {
      expect(fake.client.query).toHaveBeenCalledTimes(2);
    });
    expect(fake.client.query).toHaveBeenLastCalledWith({
      name: "browser.profile.list",
      params: { cwd: "/proj/a" },
    });
    expect(useBrowserStore.getState().profiles.map((p) => p.name)).toEqual([
      "default",
      "shared",
    ]);
  });

  it("applies pushed global list directly when no project is open and omits placeholder cwd '.'", async () => {
    const { bindBrowserStoreClient, useBrowserStore } = await import(
      "../src/store/browser-store.ts"
    );
    const fake = createFakeClient(
      async (name) => {
        if (name === "browser.profile.list") return { profiles: [GLOBAL_PROFILE] };
        return { tabs: [] };
      },
      async () => ({
        tab: {
          id: "t1",
          title: "",
          url: "about:blank",
          profileName: "shared",
          contextKind: "named",
          controlState: "manual",
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
          loading: false,
          createdAt: 1,
          updatedAt: 1,
        },
      }),
    );
    bindBrowserStoreClient(() => fake.client, () => null);

    await useBrowserStore.getState().refreshProfiles(".");
    expect(fake.client.query).toHaveBeenCalledWith({
      name: "browser.profile.list",
      params: {},
    });

    await useBrowserStore.getState().openUrl({ url: "about:blank", profile: "shared", cwd: "." });
    expect(fake.client.dispatch).toHaveBeenCalledWith({
      name: "browser.open",
      payload: { url: "about:blank", profile: "shared" },
    });

    await useBrowserStore.getState().loginProfile("shared", undefined, ".");
    expect(fake.client.dispatch).toHaveBeenCalledWith({
      name: "browser.profile.login",
      payload: { name: "shared" },
    });

    fake.emit(BROWSER_PROFILES_UPDATED_TOPIC, { profiles: [] });
    expect(useBrowserStore.getState().profiles).toEqual([]);
  });

  it("ignores stale out-of-order refreshProfiles responses", async () => {
    const { bindBrowserStoreClient, useBrowserStore } = await import(
      "../src/store/browser-store.ts"
    );
    let resolveFirst!: (val: unknown) => void;
    const fake = createFakeClient(
      (_name, params) => {
        if (params?.cwd === "/proj/a") {
          return new Promise((r) => {
            resolveFirst = r;
          });
        }
        return Promise.resolve({ profiles: [GLOBAL_PROFILE] });
      },
      async () => ({}),
    );
    bindBrowserStoreClient(() => fake.client, () => null);

    const first = useBrowserStore.getState().refreshProfiles("/proj/a");
    await useBrowserStore.getState().refreshProfiles(undefined);
    expect(useBrowserStore.getState().profiles.map((p) => p.name)).toEqual(["shared"]);

    resolveFirst({ profiles: [PROJECT_DEFAULT, GLOBAL_PROFILE] });
    await first;
    expect(useBrowserStore.getState().profiles.map((p) => p.name)).toEqual(["shared"]);
  });
});
