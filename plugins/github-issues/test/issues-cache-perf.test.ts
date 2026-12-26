import { createKernel } from "@mira/kernel";
import { COMMAND_CONTRIBUTION_POINT, type CommandDefinition } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { createGithubIssuesPlugin } from "../src/index.ts";

describe("@mira/plugin-github-issues 304 ETag fast-path & cached reference reuse", () => {
  it("reuses identical cached array reference without re-indexing and skips rewriting issues blob on 304 hit", async () => {
    const kv = new Map<string, unknown>();
    let issuesSetCount = 0;
    let viewInvalidations = 0;

    let hitMode = false;
    const mockFetch = (async () => {
      if (hitMode) {
        return new Response(null, { status: 304 });
      }
      return new Response(
        JSON.stringify([
          {
            number: 302,
            title: "100x perf wave 1",
            body: "Eliminate redundant 304 full-blob rewrite",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/302",
            updated_at: "2026-12-10T06:00:00Z",
            user: { login: "alice" },
            labels: [{ name: "perf" }],
          },
        ]),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ETag: '"v1"',
          },
        },
      );
    }) as typeof fetch;

    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "github-issues",
            enabled: true,
            config: {
              repo: "acme/demo",
              token: "ghp_test_token",
              claimMode: "local",
            },
          },
        ],
      },
    });

    kernel.services.register("app", {
      forPlugin() {
        return {
          sessions: {
            list: () => [],
            get: () => undefined,
          },
          workspaces: {
            async getDefault() {
              return { path: "/tmp/mira-repo" };
            },
          },
          events: {
            on: () => () => {},
          },
          views: {
            invalidate() {
              viewInvalidations += 1;
            },
          },
          storage: {
            async get(key: string) {
              return kv.get(key);
            },
            async set(key: string, value: unknown) {
              if (key.startsWith("issues")) issuesSetCount += 1;
              kv.set(key, value);
            },
            async delete(key: string) {
              return kv.delete(key);
            },
            async list(prefix?: string) {
              return [...kv.keys()].filter((k) => !prefix || k.startsWith(prefix));
            },
          },
          notify() {},
          every() {
            return () => {};
          },
        };
      },
    });

    kernel.register(createGithubIssuesPlugin({ fetchImpl: mockFetch }));
    await kernel.reconcile();
    expect(kernel.getState("github-issues")).toBe("active");

    const cmds = kernel.contributions.getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT);
    const syncCmd = cmds.find((c) => c.id === "github.sync")!;
    const listCmd = cmds.find((c) => c.id === "github.issues")!;
    expect(syncCmd).toBeDefined();
    expect(listCmd).toBeDefined();

    // Initial sync populates storage once
    const firstSync = (await syncCmd.handler({ repo: "acme/demo" })) as { ok: boolean; count: number };
    expect(firstSync.ok).toBe(true);
    expect(firstSync.count).toBe(1);
    const setsAfterInitialSync = issuesSetCount;

    // Repeated read queries return issues cleanly
    const listed = (await listCmd.handler({})) as unknown[];
    expect(listed).toHaveLength(1);

    // 304 ETag hit must NOT rewrite `issues:acme/demo` blob or invalidate UI views
    hitMode = true;
    const invalidationsBefore304 = viewInvalidations;
    const hitSync = (await syncCmd.handler({ repo: "acme/demo" })) as { ok: boolean; count: number };
    expect(hitSync.ok).toBe(true);
    expect(hitSync.count).toBe(1);
    expect(issuesSetCount).toBe(setsAfterInitialSync);
    expect(viewInvalidations).toBe(invalidationsBefore304);

    await kernel.dispose();
  });
});

describe("@mira/plugin-github-issues concurrent detail sync", () => {
  it("keeps every issue's comments when several details sync at once", async () => {
    const kv = new Map<string, unknown>();
    const mockFetch = (async (url: string | URL | Request) => {
      const path = String(url);
      const number = Number(/\/issues\/(\d+)\/comments/.exec(path)?.[1]);
      if (number) return Response.json([{ id: number, body: `comment ${number}`, user: { login: "a" } }]);
      if (/\/issues\?/.test(path)) {
        return Response.json(
          [1, 2, 3].map((n) => ({
            number: n,
            title: `Issue ${n}`,
            body: "",
            state: "open",
            html_url: `https://github.com/acme/demo/issues/${n}`,
            updated_at: "2026-12-10T06:00:00Z",
            user: { login: "a" },
            labels: [],
          })),
        );
      }
      return new Response("[]", { status: 404 });
    }) as typeof fetch;
    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "github-issues",
            enabled: true,
            config: { repo: "acme/demo", token: "ghp_test_token", claimMode: "local" },
          },
        ],
      },
    });
    kernel.services.register("app", {
      forPlugin: () => ({
        sessions: { list: () => [], get: () => undefined },
        workspaces: { getDefault: async () => ({ path: "/tmp/mira-repo" }) },
        events: { on: () => () => {} },
        views: { invalidate() {} },
        storage: {
          get: async (key: string) => kv.get(key),
          set: async (key: string, value: unknown) => void kv.set(key, value),
          delete: async (key: string) => kv.delete(key),
          list: async (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)),
        },
        notify() {},
        every: () => () => {},
      }),
    });
    kernel.register(createGithubIssuesPlugin({ fetchImpl: mockFetch }));
    await kernel.reconcile();
    const run = (id: string, args: Record<string, unknown>) =>
      kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c.id === id)!
        .handler(args);

    await run("github.sync", { repo: "acme/demo" });
    await Promise.all([1, 2, 3].map((number) => run("github.show", { number, sync: true })));
    const issues = (await run("github.issues", {})) as {
      number: number;
      commentsList?: { body: string }[];
    }[];
    expect(
      Object.fromEntries(issues.map((i) => [i.number, i.commentsList?.map((c) => c.body)])),
    ).toEqual({ 1: ["comment 1"], 2: ["comment 2"], 3: ["comment 3"] });
    await kernel.dispose();
  });
});

describe("@mira/plugin-github-issues changed issues", () => {
  it("re-reads cached issues and keeps issues missing from a partial listing open", async () => {
    const kv = new Map<string, unknown>();
    const issue = (n: number, patch: Record<string, unknown> = {}) => ({
      number: n,
      title: `Issue ${n}`,
      body: "old",
      state: "open",
      html_url: `https://github.com/acme/demo/issues/${n}`,
      updated_at: "2026-12-10T06:00:00Z",
      user: { login: "a" },
      labels: [],
      ...patch,
    });
    let listed = [issue(1)];
    let detail = issue(1, { body: "new", labels: [{ name: "blocked" }] });
    const mockFetch = (async (url: string | URL | Request) => {
      const path = String(url);
      if (/\/comments/.test(path)) return Response.json([]);
      if (/\/issues\?/.test(path)) return Response.json(listed);
      if (/\/issues\/1$/.test(path)) return Response.json(detail);
      return new Response("[]", { status: 404 });
    }) as typeof fetch;
    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "github-issues",
            enabled: true,
            config: { repo: "acme/demo", token: "ghp_test_token", claimMode: "local" },
          },
        ],
      },
    });
    kernel.services.register("app", {
      forPlugin: () => ({
        sessions: { list: () => [], get: () => undefined },
        workspaces: { getDefault: async () => ({ path: "/tmp/mira-repo" }) },
        events: { on: () => () => {} },
        views: { invalidate() {} },
        storage: {
          get: async (key: string) => kv.get(key),
          set: async (key: string, value: unknown) => void kv.set(key, value),
          delete: async (key: string) => kv.delete(key),
          list: async (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)),
        },
        notify() {},
        every: () => () => {},
      }),
    });
    kernel.register(createGithubIssuesPlugin({ fetchImpl: mockFetch }));
    await kernel.reconcile();
    const run = (id: string, args: Record<string, unknown>) =>
      kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c.id === id)!
        .handler(args);

    await run("github.sync", { repo: "acme/demo" });
    expect(await run("github.show", { number: 1, sync: true })).toMatchObject({
      body: "new",
      labels: ["blocked"],
      state: "open",
    });

    const key = [...kv.keys()].find((k) => k.startsWith("issues"))!;
    kv.set(
      key,
      (kv.get(key) as object[]).map((i) => ({ ...i, sessionId: "s1", workStatus: "in_progress" })),
    );
    listed = Array.from({ length: 100 }, (_, i) => issue(i + 2));
    await run("github.sync", { repo: "acme/demo" });
    expect(await run("github.show", { number: 1 })).toMatchObject({
      state: "open",
      workStatus: "in_progress",
    });

    detail = issue(1, { state: "closed" });
    expect(await run("github.show", { number: 1, sync: true })).toMatchObject({
      state: "closed",
      workStatus: "done",
    });
    await kernel.dispose();
  });
});
