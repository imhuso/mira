import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  type AutomationSourceContribution,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGithubIssuesPlugin,
  parseIssueBodyCandidatePaths,
} from "../src/index.ts";

const ISSUES_URL =
  "https://api.github.com/repos/acme/demo/issues?state=open&per_page=100&page=1&sort=updated&direction=desc";
const USER_URL = "https://api.github.com/user";

describe("github.issues.new automation source", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { name: "without a token", token: "", accountLookup: [] },
    // With a personal token the plugin also looks up its account, whose comments it trusts.
    { name: "with a personal token", token: "test-token", accountLookup: [USER_URL] },
  ])("syncs first and filters startable unbound issues by default label/author allowlist ($name)", async ({ token, accountLookup }) => {
    const kv = new Map<string, unknown>();
    // Never depend on the token of whoever runs the tests.
    vi.stubEnv("GITHUB_TOKEN", token);
    vi.stubEnv("GH_TOKEN", "");
    const requests: string[] = [];

    const mockFetch = (async (input: unknown) => {
      const url = String(input);
      requests.push(url);
      if (url === USER_URL) {
        return new Response(JSON.stringify({ login: "token-owner" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify([
          {
            number: 1,
            title: "Maintainer task without label",
            body: "Owner created",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/1",
            updated_at: "2026-12-05T01:00:00Z",
            user: { login: "owner-user" },
            author_association: "OWNER",
            labels: [{ name: "enhancement" }],
          },
          {
            number: 2,
            title: "External issue labeled mira:auto",
            body: "Approved via label",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/2",
            updated_at: "2026-12-05T01:00:00Z",
            user: { login: "ext-user" },
            author_association: "NONE",
            labels: [{ name: "mira:auto" }],
          },
          {
            number: 3,
            title: "Untrusted external issue",
            body: "Potential prompt injection",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/3",
            updated_at: "2026-12-05T01:00:00Z",
            user: { login: "stranger" },
            author_association: "NONE",
            labels: [{ name: "bug" }],
          },
          {
            number: 4,
            title: "Blocked owner issue",
            body: "Not ready yet",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/4",
            updated_at: "2026-12-05T01:00:00Z",
            user: { login: "owner-user" },
            author_association: "OWNER",
            labels: [{ name: "blocked" }],
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    // Live sessions known to the host; toggled by the stale-binding check below.
    const liveSessions = new Map<string, { id: string; status: string }>();
    const kernel = createKernel();
    kernel.services.register("app", {
      forPlugin() {
        return {
          sessions: {
            async start() {
              return { id: "s1" };
            },
            get(id: string) {
              return liveSessions.get(id);
            },
            setModel() {},
            setPermissionMode() {},
            setWorktree() {},
            unarchive() {},
          },
          workspaces: {
            async list() {
              return [{ id: "w1", name: "demo", path: "/tmp/demo" }];
            },
            async getDefault() {
              return { id: "w1", name: "demo", path: "/tmp/demo" };
            },
          },
          storage: {
            async get<T>(key: string) {
              return kv.get(key) as T | undefined;
            },
            async set(key: string, val: unknown) {
              kv.set(key, val);
            },
            async delete(key: string) {
              return kv.delete(key);
            },
          },
          secrets: {
            async get() {
              return undefined;
            },
            async set() {},
            async delete() {},
          },
          channels: {
            async send() {
              return { ok: true };
            },
            onInbound() {
              return () => {};
            },
          },
          views: {
            invalidate() {},
          },
          every() {
            return () => {};
          },
          notify() {},
        };
      },
    });

    const plugin = createGithubIssuesPlugin({ fetchImpl: mockFetch });
    kernel.register(plugin);
    kernel.setPluginConfig("github-issues", { repo: "acme/demo", claimMode: "local" });
    await kernel.reconcile();

    const sources = kernel.contributions.getAll<AutomationSourceContribution>(
      AUTOMATION_SOURCE_CONTRIBUTION_POINT,
    );
    const ghSource = sources.find((s) => s.id === "github.issues.new");
    expect(ghSource).toBeDefined();

    // 1. Default config: trusted OWNER #1 (no label needed) & legacy mira:auto #2 pass;
    //    unreviewed external #3 and blocked #4 are excluded.
    const resDefault = await ghSource!.poll({
      config: {},
      cwd: "/tmp/demo",
      signal: new AbortController().signal,
    });
    expect(requests).toEqual([ISSUES_URL, ...accountLookup]);
    expect(resDefault.items.map((it) => it.key)).toEqual([
      "acme/demo#1",
      "acme/demo#2",
    ]);

    // 1b. Legacy config with labels: ["mira:auto"] migrates transparently to empty label allowlist
    const resLegacy = await ghSource!.poll({
      config: { labels: ["mira:auto"], authors: ["OWNER"] },
      cwd: "/tmp/demo",
      signal: new AbortController().signal,
    });
    expect(resLegacy.items.map((it) => it.key)).toEqual([
      "acme/demo#1",
      "acme/demo#2",
    ]);

    // 2. Explicit custom label filter still restricts matched issues
    const resFiltered = await ghSource!.poll({
      config: { labels: ["enhancement"] },
      cwd: "/tmp/demo",
      signal: new AbortController().signal,
    });
    // The account lookup is cached: later polls only list the issues again.
    expect(requests).toEqual([ISSUES_URL, ...accountLookup, ISSUES_URL, ISSUES_URL]);
    expect(resFiltered.items.map((it) => it.key)).toEqual(["acme/demo#1"]);

    // 3. A bound issue is skipped while its session is alive, but a binding to a session
    //    that no longer exists (deleted/disposed) must not block re-pickup.
    const stored = kv.get("issues:acme/demo") as Array<Record<string, unknown>>;
    kv.set(
      "issues:acme/demo",
      stored.map((i) => (i.number === 1 ? { ...i, sessionId: "bound-1" } : i)),
    );
    const pollDefault = () =>
      ghSource!.poll({
        config: {},
        cwd: "/tmp/demo",
        signal: new AbortController().signal,
      });

    liveSessions.set("bound-1", { id: "bound-1", status: "idle" });
    expect((await pollDefault()).items.map((it) => it.key)).toEqual(["acme/demo#2"]);

    liveSessions.set("bound-1", { id: "bound-1", status: "disposed" });
    expect((await pollDefault()).items.map((it) => it.key)).toEqual([
      "acme/demo#1",
      "acme/demo#2",
    ]);

    liveSessions.delete("bound-1");
    expect((await pollDefault()).items.map((it) => it.key)).toEqual([
      "acme/demo#1",
      "acme/demo#2",
    ]);

    await kernel.dispose();
  });

  it("skips candidates with overlapping in-flight paths and re-evaluates them next poll", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mira-gh-path-overlap-"));
    fs.mkdirSync(path.join(root, "packages/app/src"), { recursive: true });
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    const kv = new Map<string, unknown>();
    let graphqlCalls = 0;
    let openPrFiles: string[] = ["packages/app/src/feature.ts"];

    const issues = [
      {
        number: 1,
        title: "Actor touches overlapping file",
        body: "改为 `packages/app/src/feature.ts:12-20` 的行为",
        state: "open",
        html_url: "https://github.com/acme/demo/issues/1",
        updated_at: "2026-12-05T01:00:00Z",
        user: { login: "owner-user" },
        author_association: "OWNER",
        labels: [{ name: "enhancement" }],
      },
      {
        number: 2,
        title: "Issue without declared paths",
        body: "没有路径，不做重叠检查",
        state: "open",
        html_url: "https://github.com/acme/demo/issues/2",
        updated_at: "2026-12-05T01:00:00Z",
        user: { login: "owner-user" },
        author_association: "OWNER",
        labels: [{ name: "enhancement" }],
      },
      {
        number: 3,
        title: "Issue with unknown top-level dir",
        body: "涉及 `plugins/unknown/x.ts`，仓库根无此目录",
        state: "open",
        html_url: "https://github.com/acme/demo/issues/3",
        updated_at: "2026-12-05T01:00:00Z",
        user: { login: "owner-user" },
        author_association: "OWNER",
        labels: [{ name: "enhancement" }],
      },
      {
        number: 4,
        title: "Issue with non-overlapping paths",
        body: "改 `docs/guide.md` 与 packages/app/src/other.ts",
        state: "open",
        html_url: "https://github.com/acme/demo/issues/4",
        updated_at: "2026-12-05T01:00:00Z",
        user: { login: "owner-user" },
        author_association: "OWNER",
        labels: [{ name: "enhancement" }],
      },
    ];

    const mockFetch = (async (input: unknown) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input && typeof input === "object" && "url" in input && typeof input.url === "string"
              ? input.url
              : "";
      if (url.endsWith("/graphql")) {
        graphqlCalls++;
        const nodes =
          openPrFiles.length > 0
            ? [
                {
                  number: 9,
                  title: "In-flight work",
                  headRefName: "issue-9",
                  files: { nodes: openPrFiles.map((p) => ({ path: p })) },
                },
              ]
            : [];
        return new Response(
          JSON.stringify({
            data: { repository: { pullRequests: { nodes } } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(issues), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const kernel = createKernel();
    kernel.services.register("app", {
      forPlugin() {
        return {
          sessions: {
            async start() {
              return { id: "s1" };
            },
            get() {
              return undefined;
            },
            setModel() {},
            setPermissionMode() {},
            setWorktree() {},
            unarchive() {},
          },
          workspaces: {
            async list() {
              return [{ id: "w1", name: "demo", path: root }];
            },
            async getDefault() {
              return { id: "w1", name: "demo", path: root };
            },
          },
          storage: {
            async get<T>(key: string) {
              return kv.get(key) as T | undefined;
            },
            async set(key: string, val: unknown) {
              kv.set(key, val);
            },
            async delete(key: string) {
              return kv.delete(key);
            },
          },
          secrets: {
            async get() {
              return undefined;
            },
            async set() {},
            async delete() {},
          },
          channels: {
            async send() {
              return { ok: true };
            },
            onInbound() {
              return () => {};
            },
          },
          views: {
            invalidate() {},
          },
          every() {
            return () => {};
          },
          notify() {},
        };
      },
    });
    const plugin = createGithubIssuesPlugin({ fetchImpl: mockFetch });
    kernel.register(plugin);
    kernel.setPluginConfig("github-issues", {
      repo: "acme/demo",
      claimMode: "local",
    });
    try {
      await kernel.reconcile();
      const sources = kernel.contributions.getAll<AutomationSourceContribution>(
        AUTOMATION_SOURCE_CONTRIBUTION_POINT,
      );
      const ghSource = sources.find((s) => s.id === "github.issues.new");
      expect(ghSource).toBeDefined();
      const poll = () =>
        ghSource!.poll({
          config: {},
          cwd: root,
          signal: new AbortController().signal,
        });

      // #1 overlaps the in-flight PR and is excluded; #2 (no paths), #3 (unknown top-level
      // dir) and #4 (different files) still return in order.
      const first = await poll();
      expect(first.items.map((it) => it.key)).toEqual([
        "acme/demo#2",
        "acme/demo#3",
        "acme/demo#4",
      ]);
      expect(graphqlCalls).toBeGreaterThan(0);

      // Once the in-flight work is gone, the next poll re-evaluates and returns #1.
      openPrFiles = [];
      const second = await poll();
      expect(second.items.map((it) => it.key)).toEqual([
        "acme/demo#1",
        "acme/demo#2",
        "acme/demo#3",
        "acme/demo#4",
      ]);
    } finally {
      await kernel.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("parseIssueBodyCandidatePaths false positives", () => {
  const cwd = process.cwd();

  it("does not treat URLs, and/or words, or dates as paths", () => {
    const body = [
      "参考 https://github.com/acme/demo/issues/1 和 http://example.com/packages/app/x.ts",
      "and/or 是常见词，日期 2026/12 与 2026/12/17 不是路径",
    ].join("\n");
    expect(parseIssueBodyCandidatePaths(body, cwd)).toEqual([]);
  });

  it("does detect real repo paths with and without backticks", () => {
    expect(
      parseIssueBodyCandidatePaths("改 `packages/app/src/feature.ts` 行为", cwd),
    ).toEqual(["packages/app/src/feature.ts"]);
    expect(
      parseIssueBodyCandidatePaths("涉及 docs/guide.md 说明", cwd),
    ).toEqual(["docs/guide.md"]);
  });
});
