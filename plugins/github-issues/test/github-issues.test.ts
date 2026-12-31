import { createKernel } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type CommandDefinition,
  type PluginPageContribution,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  buildAutoStartPrompt,
  buildBatchIssuesPrompt,
  buildDeliveryTargetPromptInstruction,
  buildIssuePrompt,
  buildIssueRoutingContext,
  classifyIssueReadiness,
  createGithubIssuesPlugin,
  extractGithubPrUrlsFromText,
  GITHUB_ISSUES_PAGE_ID,
  parseGithubPrUrl,
  parseIssueNumberList,
  parseRepoSlug,
} from "../src/index.ts";
import { createGithubIssueProvider } from "../src/provider.ts";

describe("@mira/plugin-github-issues", () => {
  it("classifies startable vs non-startable issues (open, blocked label, closed, done, in_progress)", () => {
    const base = {
      number: 1,
      title: "Demo",
      body: "",
      state: "open" as const,
      url: "https://github.com/a/b/issues/1",
      author: "u",
      labels: [] as string[],
      updatedAt: "2026-12-04T00:00:00Z",
      workStatus: "open" as const,
    };
    expect(classifyIssueReadiness(base).readiness).toBe("ready");
    expect(classifyIssueReadiness({ ...base, labels: ["blocked"] })).toEqual({
      readiness: "unavailable",
      reason: "blocked",
    });
    expect(classifyIssueReadiness({ ...base, state: "closed" })).toEqual({
      readiness: "unavailable",
      reason: "Closed",
    });
    expect(classifyIssueReadiness({ ...base, workStatus: "in_progress" }).readiness).toBe(
      "in_progress",
    );
    expect(classifyIssueReadiness({ ...base, workStatus: "done" })).toEqual({
      readiness: "done",
      reason: "Done",
    });
    expect(buildIssuePrompt(base, "a/b", "minimal", false)).toBe(
      "请处理 GitHub Issue #1",
    );
    expect(buildIssuePrompt(base, "a/b", "minimal", true)).toBe(
      "请处理 GitHub Issue a/b#1",
    );
    expect(
      buildIssueRoutingContext(
        {
          ...base,
          title: "Refactor multi-tenant ledger",
          labels: ["architecture"],
          body: "Split write model and add migration tests.",
        },
        "a/b",
        "Focus on zero-downtime migration",
      ),
    ).toContain("a/b#1 Refactor multi-tenant ledger");
  });

  it("parses owner/repo slugs and full GitHub URLs", () => {
    expect(parseRepoSlug("acme/demo")).toEqual({ owner: "acme", repo: "demo" });
    expect(parseRepoSlug("https://github.com/acme/demo.git")).toEqual({
      owner: "acme",
      repo: "demo",
    });
    expect(parseRepoSlug("invalid")).toBeNull();
  });

  it("syncs issues, renders concise cards, starts work, configures live session parameters, and handles session navigation/reopen", async () => {
    const kv = new Map<string, unknown>();
    const startedSessions: Array<Record<string, unknown>> = [];
    const sentNotices: Array<Record<string, unknown>> = [];
    const liveSessions = new Map<
      string,
      {
        id: string;
        cwd: string;
        projectCwd: string;
        status: "idle" | "running" | "error" | "disposed";
        archived?: boolean;
        model?: { provider?: string; id: string };
        permissionMode?: string;
        worktree?: { enabled: boolean; path?: string; branch?: string };
        activity?: { state?: string };
        lastActiveAt?: number;
        outcome?: { state?: string };
      }
    >();

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/repos/acme/demo/issues/101/comments")) {
        return new Response(
          JSON.stringify([
            {
              id: 5001,
              body: "Please support focused detail view with Escape to return.",
              html_url: "https://github.com/acme/demo/issues/101#issuecomment-5001",
              created_at: "2026-12-03T10:30:00Z",
              author_association: "OWNER",
              user: { login: "alice" },
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      expect(url).toContain("/repos/acme/demo/issues");
      return new Response(
        JSON.stringify([
          {
            number: 101,
            title: "Add GitHub Issues plugin",
            body: "Sync issues and start working directly",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/101",
            updated_at: "2026-12-03T10:00:00Z",
            comments: 1,
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [{ name: "feature" }, { name: "ui" }, { name: "dx" }],
          },
          {
            number: 102,
            title: "Some Pull Request",
            body: "Should be skipped",
            state: "open",
            html_url: "https://github.com/acme/demo/pull/102",
            pull_request: { url: "..." },
          },
          {
            number: 103,
            title: "Blocked RFC draft",
            body: "Waiting on design review",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/103",
            updated_at: "2026-12-03T11:00:00Z",
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [{ name: "draft" }],
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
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
              defaultModel: "anthropic/claude-opus-4:high",
              useWorktree: true,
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
            get(sessionId: string) {
              return liveSessions.get(sessionId);
            },
            async start(opts: Record<string, unknown>) {
              startedSessions.push(opts);
              const id = `sess_${100 + startedSessions.length}`;
              const snap = {
                id,
                cwd: String(opts.cwd),
                projectCwd: String(opts.cwd),
                status: "running" as const,
                model: opts.model as { provider?: string; id: string } | undefined,
                permissionMode: (opts.permissionMode as string | undefined) ?? "default",
                worktree: opts.worktree
                  ? {
                      enabled: true,
                      branch: String(opts.worktreeBranch ?? "issue-101"),
                    }
                  : undefined,
              };
              liveSessions.set(id, snap);
              return snap;
            },
            async setModel(
              sessionId: string,
              model: { provider?: string; id: string },
            ) {
              const cur = liveSessions.get(sessionId);
              if (cur) cur.model = model;
            },
            async setPermissionMode(sessionId: string, mode: string) {
              const cur = liveSessions.get(sessionId);
              if (cur) cur.permissionMode = mode;
            },
            async setWorktree(sessionId: string, enabled: boolean) {
              const cur = liveSessions.get(sessionId);
              if (cur) {
                cur.worktree = enabled ? { enabled: true } : undefined;
              }
            },
            unarchive(sessionId: string) {
              const cur = liveSessions.get(sessionId);
              if (cur) cur.archived = false;
            },
          },
          workspaces: {
            async getDefault() {
              return { path: "/tmp/mira-repo" };
            },
          },
          views: { invalidate() {} },
          storage: {
            async get(k: string) {
              return kv.get(k);
            },
            async set(k: string, v: unknown) {
              kv.set(k, v);
            },
          },
          notify(notice: Record<string, unknown>) {
            sentNotices.push(notice);
          },
          every() {
            return () => {};
          },
        };
      },
    });

    kernel.register(createGithubIssuesPlugin({ fetchImpl: mockFetch }));
    await kernel.reconcile();
    expect(kernel.getState("github-issues")).toBe("active");

    const pages = kernel.contributions.getAll<PluginPageContribution>(
      UI_PAGE_CONTRIBUTION_POINT,
    );
    expect(pages.find((p) => p.id === GITHUB_ISSUES_PAGE_ID)).toBeUndefined();

    const allCmds = kernel.contributions.getAll<CommandDefinition>(
      COMMAND_CONTRIBUTION_POINT,
    );
    const syncCmd = allCmds.find((c) => c.id === "github.sync")!;
    const listCmd = allCmds.find((c) => c.id === "github.issues")!;
    const showCmd = allCmds.find((c) => c.id === "github.show")!;
    const startCmd = allCmds.find((c) => c.id === "github.start")!;

    // Sync via CLI command
    const syncRes = (await syncCmd.handler({})) as { ok: boolean };
    expect(syncRes.ok).toBe(true);

    const syncedIssues = (await listCmd.handler({})) as Array<{ number: number; workStatus: string }>;
    expect(syncedIssues.map((i) => i.number)).toEqual(expect.arrayContaining([101, 103]));

    // Sync comments via github.show --sync (CLI parity)
    const shown = (await showCmd.handler({ number: 101, sync: true })) as {
      commentsList?: Array<{ body: string; author: string }>;
    };
    expect(shown.commentsList).toHaveLength(1);
    expect(shown.commentsList?.[0]?.body).toContain("focused detail view");

    // Start work ("开工") inherits configured `defaultModel` + thinking effort when model is omitted
    const startRes = (await startCmd.handler({
      number: 101,
      cwd: "/tmp/mira-repo",
      permissionMode: "auto",
    })) as { ok: boolean; data?: { sessionId?: string } };
    expect(startRes.ok).toBe(true);
    expect(startRes.data?.sessionId).toBe("sess_101");
    expect(startedSessions).toHaveLength(1);
    expect(startedSessions[0]?.model).toEqual({
      provider: "anthropic",
      id: "claude-opus-4",
    });
    expect(startedSessions[0]?.thinkingLevel).toBe("high");
    expect(startedSessions[0]?.teamMode).toBe(true);
    expect(startedSessions[0]?.prompt).toBe(
      `请处理 GitHub Issue acme/demo#101\n\n${buildDeliveryTargetPromptInstruction("auto")}`,
    );
    expect(startedSessions[0]?.worktreeBranch).toBe("issue-101");
    expect(sentNotices).toHaveLength(1);
    expect(String(sentNotices[0]?.channelText ?? "")).toContain("#101");

    // Opt-in `--prompt-mode full` via CLI attaches factual body & comments without hardcoded workflow directives
    const finishedFirstSession = liveSessions.get("sess_101");
    if (finishedFirstSession) {
      finishedFirstSession.status = "idle";
      finishedFirstSession.outcome = { state: "done" };
      finishedFirstSession.lastActiveAt = 0;
    }
    const fullStartRes = (await startCmd.handler({
      number: 101,
      cwd: "/tmp/mira-repo",
      model: "anthropic/claude-sonnet-4-20250514",
      promptMode: "full",
      prompt: "先核对现有单测",
    })) as { ok: boolean; data?: { sessionId?: string } };
    expect(fullStartRes.ok).toBe(true);
    expect(startedSessions).toHaveLength(2);
    expect(startedSessions[1]?.permissionMode).toBe("turbo");
    const fullPrompt = String(startedSessions[1]?.prompt);
    expect(fullPrompt).toContain("#101 Add GitHub Issues plugin");
    expect(fullPrompt).toContain("focused detail view");
    expect(fullPrompt).toContain("先核对现有单测");
    expect(fullPrompt).not.toContain("请先阅读相关代码并给出简明实现方案");

    // Mark done & reopen via contributed CLI commands
    const doneCmd = allCmds.find((c) => c.id === "github.done");
    const reopenCmd = allCmds.find((c) => c.id === "github.reopen");
    expect(doneCmd).toBeDefined();
    expect(reopenCmd).toBeDefined();

    const doneRes = (await doneCmd!.handler({ number: 101 })) as { ok: boolean };
    expect(doneRes.ok).toBe(true);
    expect(sentNotices).toHaveLength(3);
    expect(String(sentNotices[2]?.channelText ?? "")).toContain("Completed #101");

    const reopenRes = (await reopenCmd!.handler({ number: 101 })) as { ok: boolean };
    expect(reopenRes.ok).toBe(true);

    await kernel.dispose();
  });

  it("returns actionable error message with apiBaseUrl when fetch fails with network error", async () => {
    const kv = new Map<string, unknown>();
    const failingFetch = (async () => {
      throw new Error("Unable to connect. Is the computer able to access the url?");
    }) as unknown as typeof fetch;

    const kernel = createKernel({
      pluginsConfig: {
        preset: "all",
        plugins: [
          {
            id: "github-issues",
            enabled: true,
            config: {
              repo: "acme/demo",
              apiBaseUrl: "http://127.0.0.1:63889",
            },
          },
        ],
      },
    });

    kernel.services.register("app", {
      forPlugin() {
        return {
          sessions: { start: async () => ({ id: "s", cwd: "/tmp" }) },
          workspaces: { getDefault: async () => ({ path: "/tmp" }) },
          channels: {
            getProvider: () => undefined,
            send: async () => ({ ok: true }),
          },
          views: { invalidate: () => {} },
          storage: {
            get: async <T,>(k: string) => kv.get(k) as T | undefined,
            set: async (k: string, v: unknown) => {
              kv.set(k, v);
            },
          },
          notify: () => {},
          every: () => () => {},
        };
      },
    });

    kernel.register(createGithubIssuesPlugin({ fetchImpl: failingFetch }));
    await kernel.reconcile();

    const cmds = kernel.contributions.getAll<CommandDefinition>(
      COMMAND_CONTRIBUTION_POINT,
    );
    const syncCmd = cmds.find((c) => c.id === "github.sync");
    const res = (await syncCmd!.handler({})) as { ok: boolean; message: string };
    expect(res.ok).toBe(false);
    expect(res.message).toContain("http://127.0.0.1:63889");
    expect(res.message).toContain("API Base URL");

    await kernel.dispose();
  });

  it("extracts GitHub PR URLs and performs bidirectional tracking, auto-capture, PR open action, and merge auto-done", async () => {
    expect(
      parseGithubPrUrl("https://github.com/acme/demo/pull/208/files"),
    ).toEqual({
      owner: "acme",
      repo: "demo",
      slug: "acme/demo",
      number: 208,
      url: "https://github.com/acme/demo/pull/208",
    });
    expect(
      extractGithubPrUrlsFromText(
        "Created PR: https://github.com/acme/demo/pull/208\nOther: https://github.com/other/repo/pull/9",
        "acme/demo",
      ),
    ).toHaveLength(1);

    const kv = new Map<string, unknown>();
    const startedSessions: Array<Record<string, unknown>> = [];
    const metadataPatches: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
    const notices: Array<Record<string, unknown>> = [];
    const handlers = new Map<string, Set<(payload: unknown) => void>>();
    const emit = (topic: string, payload: unknown) => {
      for (const fn of handlers.get(topic) ?? []) fn(payload);
    };

    let prMerged = false;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/repos/acme/demo/pulls/208")) {
        return new Response(
          JSON.stringify({
            number: 208,
            title: "feat: track bound github issues & PRs",
            html_url: "https://github.com/acme/demo/pull/208",
            state: prMerged ? "closed" : "open",
            draft: false,
            merged: prMerged,
            merged_at: prMerged ? "2026-12-05T01:00:00Z" : null,
            head: { ref: "issue-42" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/acme/demo/pulls/490")) {
        return new Response(
          JSON.stringify({
            number: 490,
            title: "fix(catalog): unrelated stock fix",
            body: "Unrelated work, see PR #47",
            html_url: "https://github.com/acme/demo/pull/490",
            state: "closed",
            merged: true,
            merged_at: "2026-12-01T00:00:00Z",
            head: { ref: "fix/in-transit-stock-duplication" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/acme/demo/issues")) {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              title: "Bind session and PR tracking",
              body: "Track issue sessions bidirectionally and allow opening PRs",
              state: "open",
              html_url: "https://github.com/acme/demo/issues/42",
              updated_at: "2026-12-05T00:00:00Z",
              comments: 0,
              user: { login: "alice" },
            author_association: "OWNER",
              labels: [{ name: "enhancement" }],
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("[]", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "github-issues",
            enabled: true,
            config: {
              repo: "acme/demo",
              useWorktree: true,
              claimMode: "local",
            },
          },
        ],
      },
    });

    const liveSessions = new Map<
      string,
      {
        id: string;
        cwd: string;
        projectCwd: string;
        status: "idle" | "running" | "error" | "disposed";
        worktree?: { enabled: boolean; branch?: string };
      }
    >();

    kernel.services.register("app", {
      forPlugin() {
        return {
          sessions: {
            get: (id: string) => liveSessions.get(id),
            start: async (opts: Record<string, unknown>) => {
              startedSessions.push(opts);
              const session = {
                id: "sess-gh-42",
                cwd: String(opts.cwd),
                projectCwd: String(opts.cwd),
                status: "running" as const,
                worktree: { enabled: true, branch: "issue-42" },
              };
              liveSessions.set(session.id, session);
              return session;
            },
            updateMetadata: async (
              sessionId: string,
              patch: Record<string, unknown>,
            ) => {
              metadataPatches.push({ sessionId, patch });
            },
          },
          workspaces: {
            getDefault: async () => ({ path: "/tmp/mira-repo" }),
          },
          channels: {
            getProvider: () => undefined,
            send: async () => ({ ok: true }),
          },
          views: { invalidate: () => {} },
          events: {
            on: (topic: string, fn: (payload: unknown) => void) => {
              let set = handlers.get(topic);
              if (!set) {
                set = new Set();
                handlers.set(topic, set);
              }
              set.add(fn);
              return () => set!.delete(fn);
            },
          },
          storage: {
            get: async <T,>(k: string) => kv.get(k) as T | undefined,
            set: async (k: string, v: unknown) => {
              kv.set(k, v);
            },
            list: async (prefix = "") =>
              [...kv.keys()].filter((k) => k.startsWith(prefix)),
          },
          notify: (n: Record<string, unknown>) => {
            notices.push(n);
          },
          every: () => () => {},
        };
      },
    });

    kernel.register(createGithubIssuesPlugin({ fetchImpl: mockFetch }));
    await kernel.reconcile();

    const cmds = kernel.contributions.getAll<CommandDefinition>(
      COMMAND_CONTRIBUTION_POINT,
    );
    const syncCmd = cmds.find((c) => c.id === "github.sync")!;
    const startCmd = cmds.find((c) => c.id === "github.start")!;
    const listCmd = cmds.find((c) => c.id === "github.issues")!;
    const prCmd = cmds.find((c) => c.id === "github.pr")!;

    await syncCmd.handler({});

    // Start work -> passes bidirectional `metadata.source` to session.
    const startRes = (await startCmd.handler({
      number: 42,
      cwd: "/tmp/mira-repo",
    })) as { ok: boolean };
    expect(startRes.ok).toBe(true);
    expect(startedSessions[0]?.metadata).toMatchObject({
      issueId: "github:acme/demo#42",
      issueIds: ["github:acme/demo#42"],
      issueProviderId: "github",
      issueKey: "acme/demo#42",
      issueKeys: ["acme/demo#42"],
      issueTitle: expect.any(String),
      source: {
        pluginId: "github-issues",
        pageId: "github.issues",
        itemId: "github:acme/demo#42",
        kind: "issue",
        repo: "acme/demo",
        number: 42,
        label: "#42",
      },
    });
    // An unrelated PR URL (e.g. from a docs example) must not be attached.
    emit("session.event", {
      sessionId: "sess-gh-42",
      event: {
        type: "tool.end",
        id: "t0",
        output: { stdout: "示例: /merge-pr https://github.com/acme/demo/pull/490\n" },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(
      metadataPatches.some(
        (m) => (m.patch.pullRequest as { number?: number })?.number === 490,
      ),
    ).toBe(false);

    // Simulate `gh pr create` output in bash tool.end event -> auto-captures PR.
    emit("session.event", {
      sessionId: "sess-gh-42",
      event: {
        type: "tool.end",
        id: "t1",
        output: {
          stdout: "https://github.com/acme/demo/pull/208\n",
        },
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(
      metadataPatches.some(
        (m) =>
          m.sessionId === "sess-gh-42" &&
          (m.patch.pullRequest as { number?: number })?.number === 208,
      ),
    ).toBe(true);
    expect(
      notices.some(
        (n) =>
          (n.navigate as { kind?: string; url?: string })?.kind === "url" &&
          (n.navigate as { url?: string })?.url ===
            "https://github.com/acme/demo/pull/208",
      ),
    ).toBe(true);

    // When PR is merged and synced via `github.pr --sync`, issue auto-marks as done.
    prMerged = true;
    const prSyncRes = (await prCmd.handler({
      number: 42,
      sync: true,
    })) as { ok: boolean; pullRequest?: { state?: string } };
    expect(prSyncRes.ok).toBe(true);
    expect(prSyncRes.pullRequest?.state).toBe("merged");

    const doneIssues = (await listCmd.handler({ status: "done" })) as Array<{ number: number }>;
    expect(doneIssues.map((i) => i.number)).toEqual([42]);

    // Unlink removes the issue's PR and clears stale session metadata.
    metadataPatches.length = 0;
    const unlinkRes = (await prCmd.handler({ number: 42, unlink: true })) as {
      ok: boolean;
      pullRequest: unknown;
    };
    expect(unlinkRes).toMatchObject({ ok: true, pullRequest: null });
    const lastPatch = metadataPatches.at(-1)?.patch;
    expect(lastPatch && "pullRequest" in lastPatch).toBe(true);
    expect(lastPatch?.pullRequest).toBeUndefined();
    expect(lastPatch?.pullRequests).toBeUndefined();
    const inspectRes = (await prCmd.handler({ number: 42 })) as { ok: boolean };
    expect(inspectRes.ok).toBe(false);

    await kernel.dispose();
  });

  it("supports auto-start (no issue selected) and batch start (team-session & per-issue) via UI actions and CLI commands", async () => {
    expect(parseIssueNumberList("12, #15 18,12")).toEqual([12, 15, 18]);
    expect(parseIssueNumberList(["#7", 8, "bad", "7"])).toEqual([7, 8]);

    const sampleIssues = [
      {
        number: 11,
        title: "Add OAuth refresh",
        body: "Refresh expired tokens automatically.",
        state: "open" as const,
        url: "https://github.com/acme/demo/issues/11",
        author: "alice",
        labels: ["auth", "bug"],
        updatedAt: "2026-12-05T08:00:00Z",
        workStatus: "open" as const,
      },
      {
        number: 12,
        title: "Improve sidebar layout",
        body: "Keep left sidebar width consistent.",
        state: "open" as const,
        url: "https://github.com/acme/demo/issues/12",
        author: "bob",
        labels: ["ui"],
        updatedAt: "2026-12-05T08:10:00Z",
        workStatus: "open" as const,
      },
    ];

    expect(buildAutoStartPrompt("开工", sampleIssues, "acme/demo", "minimal")).toBe("开工");
    expect(buildAutoStartPrompt("开工", sampleIssues, "acme/demo", "full")).toContain("#11 Add OAuth refresh");
    expect(buildBatchIssuesPrompt(sampleIssues, "acme/demo", "minimal", false)).toContain("#11、#12");

    const kv = new Map<string, unknown>();
    const startedSessions: Array<Record<string, unknown>> = [];
    const sentNotices: Array<Record<string, unknown>> = [];
    let sessionSeq = 0;

    const fakeFetch = (async () =>
      new Response(
        JSON.stringify([
          {
            number: 11,
            title: "Add OAuth refresh",
            body: "Refresh expired tokens automatically.",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/11",
            updated_at: "2026-12-05T08:00:00Z",
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [{ name: "auth" }, { name: "bug" }],
          },
          {
            number: 12,
            title: "Improve sidebar layout",
            body: "Keep left sidebar width consistent.",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/12",
            updated_at: "2026-12-05T08:10:00Z",
            user: { login: "bob" },
            author_association: "MEMBER",
            labels: [{ name: "ui" }],
          },
          {
            number: 13,
            title: "Fix retry backoff",
            body: "Cap exponential backoff.",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/13",
            updated_at: "2026-12-05T08:20:00Z",
            user: { login: "carol" },
            author_association: "COLLABORATOR",
            labels: [{ name: "bug" }],
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "github-issues",
            enabled: true,
            config: {
              repo: "acme/demo",
              autoStartPrompt: "开工",
              claimMode: "local",
            },
          },
        ],
      },
    });
    kernel.services.register("app", {
      forPlugin: () => ({
        sessions: {
          start: async (opts: Record<string, unknown>) => {
            sessionSeq += 1;
            startedSessions.push(opts);
            return {
              id: `sess-batch-${sessionSeq}`,
              cwd: String(opts.cwd),
              projectCwd: String(opts.cwd),
            };
          },
        },
        workspaces: {
          getDefault: async () => ({ path: "/tmp/mira-batch-ws" }),
        },
        views: { invalidate: () => {} },
        storage: {
          get: async (key: string) => kv.get(key),
          set: async (key: string, val: unknown) => {
            kv.set(key, val);
          },
        },
        notify: (notice: Record<string, unknown>) => {
          sentNotices.push(notice);
        },
        every: () => () => {},
      }),
    });

    kernel.register(createGithubIssuesPlugin({ fetchImpl: fakeFetch }));
    await kernel.reconcile();

    const cmds = kernel.contributions.getAll<CommandDefinition>(
      COMMAND_CONTRIBUTION_POINT,
    );
    const syncCmd = cmds.find((c) => c.id === "github.sync")!;
    const listCmd = cmds.find((c) => c.id === "github.issues")!;
    const startAutoCmd = cmds.find((c) => c.id === "github.start-auto")!;
    const startBatchCmd = cmds.find((c) => c.id === "github.start-batch")!;
    expect(startAutoCmd).toBeDefined();
    expect(startBatchCmd).toBeDefined();

    await syncCmd.handler({});

    // 1. Auto-start without selecting any issue (defaults to worktree=true following plugin useWorktree, prompt="开工")
    const autoRes = (await startAutoCmd.handler({
      prompt: "优先修 bug",
    })) as { ok: boolean; data?: { sessionId?: string; mode?: string } };
    expect(autoRes.ok).toBe(true);
    expect(autoRes.data?.mode).toBe("auto");
    const autoPrompt = String(startedSessions[0]?.prompt);
    expect(autoPrompt.startsWith("开工\n\n")).toBe(true);
    // Claim before work: without issue-board, smart auto-start points at the legacy claim tool.
    expect(autoPrompt).toContain("`github_issue_claim`");
    expect(autoPrompt).not.toContain("`issue_claim`");
    expect(autoPrompt).not.toContain("mira github claim acquire");
    expect(
      autoPrompt.endsWith(
        `${buildDeliveryTargetPromptInstruction("auto")}\n\n优先修 bug`,
      ),
    ).toBe(true);
    expect(startedSessions[0]?.worktree).toBe(true);
    expect(startedSessions[0]?.teamMode).toBe(true);

    // 2. Batch team-session binds both #11 and #12 to one session (defaults to worktree=true)
    const teamBatchRes = (await startBatchCmd.handler({
      numbers: [11, 12],
      mode: "team-session",
    })) as { ok: boolean };
    expect(teamBatchRes.ok).toBe(true);
    expect(startedSessions[1]?.title).toBe("Batch Start #11 #12");
    expect(String(startedSessions[1]?.prompt)).toContain("#11");
    expect(String(startedSessions[1]?.prompt)).toContain("#12");
    expect(startedSessions[1]?.teamMode).toBe(true);
    expect(startedSessions[1]?.worktree).toBe(true);

    // #11 and #12 are now in_progress, leaving #13 in open
    const openRemaining = (await listCmd.handler({ status: "open" })) as Array<{ number: number }>;
    expect(openRemaining.map((i) => i.number)).toEqual([13]);

    // 4. Batch per-issue via CLI using --limit & --label creates an independent session and sends 1 summary notice
    const prevNoticeCount = sentNotices.length;
    const sepRes = (await startBatchCmd.handler({
      mode: "per-issue",
      limit: 2,
      label: "bug",
    })) as { ok: boolean; data?: { started?: Array<{ issueNumber: number }> } };
    expect(sepRes.ok).toBe(true);
    expect(sepRes.data?.started?.map((s) => s.issueNumber)).toEqual([13]);
    expect(startedSessions[2]?.worktree).toBe(true);
    expect(startedSessions[2]?.worktreeBranch).toBe("issue-13");
    expect(sentNotices.length - prevNoticeCount).toBe(1);

    await kernel.dispose();
  });

  it("resolves default worktree preference from global and project-level config (project > global > default)", async () => {
    let mockSource: "default" | "global" | "project" = "global";
    let mockDefaultUseWorktree = false;
    const startedSessions: Array<Record<string, unknown>> = [];

    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "github-issues",
            enabled: true,
            config: {
              repo: "acme/demo",
              useWorktree: true,
              claimMode: "local",
            },
          },
        ],
      },
    });

    kernel.services.register("app", {
      forPlugin: () => ({
        sessions: {
          start: async (opts: Record<string, unknown>) => {
            startedSessions.push(opts);
            return {
              id: `sess-wt-${startedSessions.length}`,
              cwd: String(opts.cwd),
              projectCwd: String(opts.cwd),
            };
          },
        },
        workspaces: {
          getDefault: async () => ({ path: "/tmp/mira-wt-ws" }),
        },
        channels: {
          getProvider: () => undefined,
          send: async () => ({ ok: true }),
        },
        views: { invalidate: () => {} },
        commands: {
          invoke: async (id: string) => {
            if (id === "git.worktree.config.get") {
              return {
                defaultUseWorktree: mockDefaultUseWorktree,
                defaultUseWorktreeSource: mockSource,
              };
            }
            return {};
          },
        },
        storage: {
          get: async () => undefined,
          set: async () => {},
        },
        notify: () => {},
        every: () => () => {},
      }),
    });

    kernel.register(createGithubIssuesPlugin());
    await kernel.reconcile();

    const cmds = kernel.contributions.getAll<CommandDefinition>(
      COMMAND_CONTRIBUTION_POINT,
    );
    const startAutoCmd = cmds.find((c) => c.id === "github.start-auto")!;

    // Global defaultUseWorktree = false overrides plugin default true
    await startAutoCmd.handler({});
    expect(startedSessions[0]?.worktree).toBeUndefined();

    // Project override = true wins over global false
    mockSource = "project";
    mockDefaultUseWorktree = true;
    await startAutoCmd.handler({});
    expect(startedSessions[1]?.worktree).toBe(true);

    await kernel.dispose();
  });

  it("accepts bare number and owner/repo#N keys in provider.get and falls back to cached data offline", async () => {
    const cachedIssue = {
      number: 42,
      title: "Cached offline issue",
      body: "Body from cache",
      state: "open" as const,
      url: "https://github.com/acme/demo/issues/42",
      author: "alice",
      labels: ["bug"],
      updatedAt: "2026-01-01T00:00:00Z",
      workStatus: "open",
    };
    let syncMode: "throw" | "partial" = "throw";
    const provider = createGithubIssueProvider({
      resolveRepo: (cwd) =>
        cwd === "/tmp/acme-demo"
          ? { owner: "acme", repo: "demo", slug: "acme/demo" }
          : null,
      getApiBaseUrl: () => "https://api.github.com",
      buildHeaders: () => ({}),
      fetchImpl: async () => {
        throw new Error("offline");
      },
      loadIssues: async (slug) =>
        slug === "acme/demo"
          ? syncMode === "throw"
            ? [cachedIssue]
            : []
          : [],
      syncIssues: async () => ({ ok: false, message: "offline" }),
      syncIssueDetail: async (num) => {
        if (syncMode === "throw") {
          throw new Error("ENOTFOUND");
        }
        return {
          ok: false,
          issue: { ...cachedIssue, number: num, title: "Partial offline issue" },
          message: "comments fetch failed",
        };
      },
      markIssueStatus: async () => {},
      patchLocalIssue: async () => {},
      getPolicy: async () => ({ blockingLabels: [], claimMode: "local" }),
    });

    const fromBare = await provider.get({ cwd: "/tmp/acme-demo" }, "42");
    expect(fromBare.title).toBe("Cached offline issue");
    expect(fromBare.id).toBe("github:acme/demo#42");

    const fromPadded = await provider.get({ cwd: "/tmp/acme-demo" }, " #42 ");
    expect(fromPadded.id).toBe("github:acme/demo#42");

    const fromSlug = await provider.get({ cwd: "/tmp/other" }, "acme/demo#42");
    expect(fromSlug.title).toBe("Cached offline issue");

    syncMode = "partial";
    const fromPartial = await provider.get({ cwd: "/tmp/acme-demo" }, "42");
    expect(fromPartial.title).toBe("Partial offline issue");
  });

});
