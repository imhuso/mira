import { describe, expect, it, vi } from "vitest";
import { GithubClaimEngine, type ClaimStorageAdapter } from "../src/claims.ts";
import {
  extractBodyDependencyNumbers,
  resolveGithubDependencies,
} from "../src/dependencies.ts";
import { createGithubIssueProvider, type GithubProviderIssue } from "../src/provider.ts";
import { createPullRequestMergedHub, pullRequestMergedKey } from "../src/pr-trigger.ts";
import {
  computeCompletionTransition,
  isReopenTransition,
  type SyncedGithubIssue,
} from "../src/index.ts";

const REPO = { owner: "example", repo: "repo", slug: "example/repo" };

function memoryStorage(): ClaimStorageAdapter {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return map.get(key) as T | undefined;
    },
    async set<T>(key: string, value: T) {
      map.set(key, value);
    },
  };
}

function makeIssue(overrides: Partial<GithubProviderIssue> & { number: number }): GithubProviderIssue {
  return {
    title: `Issue ${overrides.number}`,
    body: "",
    state: "open",
    url: `https://github.com/example/repo/issues/${overrides.number}`,
    author: "alice",
    labels: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
    workStatus: "open",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("github dependency resolver", () => {
  it("extracts body dependencies from English and Chinese markers", () => {
    expect(
      extractBodyDependencyNumbers(
        "Depends on #1\nBlocked by: #2\n依赖 #3\n阻塞于：#4\ndepends on #1",
      ),
    ).toEqual([1, 2, 3, 4]);
  });

  it("handles body-only dependencies", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { query: string };
      if (parsed.query.includes("blockedBy")) {
        return jsonResponse({
          data: {
            repository: {
              issue: {
                body: "Depends on #2",
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          },
        });
      }
      return jsonResponse({
        data: {
          repository: {
            dep_2: { number: 2, title: "B", state: "OPEN", stateReason: null },
          },
        },
      });
    });

    const result = await resolveGithubDependencies({
      repo: REPO,
      issueNumber: 1,
      body: "Depends on #2",
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.unknown).toBeUndefined();
    expect(result.dependencies).toEqual([
      {
        repoSlug: "example/repo",
        number: 2,
        id: "github:example/repo#2",
        key: "example/repo#2",
        title: "B",
        state: "open",
        source: "body",
      },
    ]);
  });

  it("handles native-only dependencies and distinguishes not_planned", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  { number: 3, title: "Done", state: "CLOSED", stateReason: "COMPLETED" },
                  { number: 4, title: "Dropped", state: "CLOSED", stateReason: "NOT_PLANNED" },
                ],
              },
            },
          },
        },
      }),
    );

    const result = await resolveGithubDependencies({
      repo: REPO,
      issueNumber: 1,
      body: "",
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.dependencies).toEqual([
      {
        repoSlug: "example/repo",
        number: 3,
        id: "github:example/repo#3",
        key: "example/repo#3",
        title: "Done",
        state: "completed",
        source: "native",
      },
      {
        repoSlug: "example/repo",
        number: 4,
        id: "github:example/repo#4",
        key: "example/repo#4",
        title: "Dropped",
        state: "not_planned",
        source: "native",
      },
    ]);
  });

  it("returns the union of body and native dependencies without duplicates", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { query: string };
      if (parsed.query.includes("blockedBy")) {
        return jsonResponse({
          data: {
            repository: {
              issue: {
                blockedBy: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    { number: 2, title: "Shared", state: "OPEN", stateReason: null },
                    { number: 3, title: "Native", state: "OPEN", stateReason: null },
                  ],
                },
              },
            },
          },
        });
      }
      return jsonResponse({
        data: {
          repository: {
            dep_4: { number: 4, title: "Body", state: "CLOSED", stateReason: "COMPLETED" },
          },
        },
      });
    });

    const result = await resolveGithubDependencies({
      repo: REPO,
      issueNumber: 1,
      body: "Depends on #2 and depends on #4",
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.dependencies.map((d) => ({ number: d.number, source: d.source, state: d.state }))).toEqual([
      { number: 2, source: "both", state: "open" },
      { number: 3, source: "native", state: "open" },
      { number: 4, source: "body", state: "completed" },
    ]);
  });

  it("paginates beyond 20 native dependencies", async () => {
    const page1Nodes = Array.from({ length: 15 }, (_, idx) => ({
      number: idx + 10,
      title: `Dep ${idx + 10}`,
      state: "CLOSED",
      stateReason: "COMPLETED",
    }));
    const page2Nodes = Array.from({ length: 10 }, (_, idx) => ({
      number: idx + 25,
      title: `Dep ${idx + 25}`,
      state: idx === 9 ? "OPEN" : "CLOSED",
      stateReason: idx === 9 ? null : "COMPLETED",
    }));

    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as {
        variables: { after?: string | null };
      };
      if (!parsed.variables.after) {
        return jsonResponse({
          data: {
            repository: {
              issue: {
                blockedBy: {
                  pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
                  nodes: page1Nodes,
                },
              },
            },
          },
        });
      }
      return jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false, endCursor: "cursor-2" },
                nodes: page2Nodes,
              },
            },
          },
        },
      });
    });

    const result = await resolveGithubDependencies({
      repo: REPO,
      issueNumber: 1,
      body: "",
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(true);
    expect(result.dependencies).toHaveLength(25);
    expect(result.dependencies[24]?.number).toBe(34);
    expect(result.dependencies[24]?.state).toBe("open");
  });

  it("distinguishes query failure from no dependencies and keeps claim fail-open", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ message: "boom" }, 500));
    const engine = new GithubClaimEngine({
      fetchImpl,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      storage: memoryStorage(),
    });

    const resolved = await engine.resolveDependencies(REPO, 1, { body: "", fresh: true });
    expect(resolved.ok).toBe(false);
    expect(resolved.unknown).toBe(true);
    expect(resolved.nativeUnknown).toBe(true);
    expect(resolved.dependencies).toEqual([]);

    const openBlockers = await engine.fetchOpenBlockers(REPO, 1, { body: "" });
    expect(openBlockers).toEqual([]);
  });

  it("treats merged linked PR as completed unless issue was reopened", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  { number: 2, title: "Merged PR", state: "OPEN", stateReason: null },
                  { number: 3, title: "Reopened after merge", state: "OPEN", stateReason: "REOPENED" },
                  { number: 4, title: "Closed PR", state: "OPEN", stateReason: null },
                ],
              },
            },
          },
        },
      }),
    );

    const result = await resolveGithubDependencies({
      repo: REPO,
      issueNumber: 1,
      body: "",
      cachedIssues: [
        { number: 2, state: "open", pullRequest: { number: 20, state: "merged" } },
        { number: 3, state: "open", pullRequest: { number: 30, state: "merged" } },
        { number: 4, state: "open", pullRequest: { number: 40, state: "closed" } },
      ],
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    expect(result.dependencies.map((d) => ({ number: d.number, state: d.state, pr: d.linkedPrState }))).toEqual([
      { number: 2, state: "completed", pr: "merged" },
      { number: 3, state: "open", pr: "merged" },
      { number: 4, state: "open", pr: "closed" },
    ]);
  });

  it("shares the same answer across provider.get, provider.dependencies, and claims without calling GraphQL in list()", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false },
                nodes: [{ number: 3, title: "Native blocker", state: "OPEN", stateReason: null }],
              },
            },
          },
        },
      }),
    );
    const engine = new GithubClaimEngine({
      fetchImpl,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      storage: memoryStorage(),
    });
    const issues = [
      makeIssue({
        number: 1,
        body: "Depends on #2",
        commentsList: [],
      }),
      makeIssue({
        number: 2,
        title: "Body blocker",
        state: "closed",
        stateReason: "completed",
        closedAt: "2026-01-02T00:00:00.000Z",
        commentsList: [],
      }),
    ];

    const provider = createGithubIssueProvider({
      resolveRepo: () => REPO,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl: vi.fn<typeof fetch>(async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as { query: string };
        if (parsed.query.includes("blockedBy")) {
          return jsonResponse({
            data: {
              repository: {
                issue: {
                  blockedBy: {
                    pageInfo: { hasNextPage: false },
                    nodes: [{ number: 3, title: "Native blocker", state: "OPEN", stateReason: null }],
                  },
                },
              },
            },
          });
        }
        return jsonResponse({
          data: {
            repository: {
              dep_2: { number: 2, title: "Body blocker", state: "CLOSED", stateReason: "COMPLETED" },
            },
          },
        });
      }),
      loadIssues: async () => issues,
      syncIssues: async () => ({ ok: true, message: "ok" }),
      syncIssueDetail: async (num) => ({
        ok: true,
        issue: issues.find((i) => i.number === num),
        message: "ok",
      }),
      markIssueStatus: async () => ({}),
      patchLocalIssue: async () => {},
      getPolicy: async () => ({ blockingLabels: [], claimMode: "remote" }),
      resolveDependencies: async ({ repo, issueNumber, body, fresh, signal }) =>
        resolveGithubDependencies({
          repo,
          issueNumber,
          ...(body !== undefined ? { body } : {}),
          cachedIssues: issues,
          getApiBaseUrl: () => "https://api.github.test",
          buildHeaders: () => ({}),
          fetchImpl: vi.fn<typeof fetch>(async (_url, init) => {
            const parsed = JSON.parse(String(init?.body)) as { query: string };
            if (parsed.query.includes("blockedBy")) {
              return jsonResponse({
                data: {
                  repository: {
                    issue: {
                      blockedBy: {
                        pageInfo: { hasNextPage: false },
                        nodes: [{ number: 3, title: "Native blocker", state: "OPEN", stateReason: null }],
                      },
                    },
                  },
                },
              });
            }
            return jsonResponse({
              data: {
                repository: {
                  dep_2: { number: 2, title: "Body blocker", state: "CLOSED", stateReason: "COMPLETED" },
                },
              },
            });
          }),
          ...(fresh !== undefined ? { fresh } : {}),
          ...(signal ? { signal } : {}),
        }),
    });

    const listed = await provider.list({ cwd: "/repo" });
    expect(listed[0]?.blockedBy).toEqual(["github:example/repo#2"]);
    expect(fetchImpl).toHaveBeenCalledTimes(0);

    const detail = await provider.get({ cwd: "/repo" }, "example/repo#1");
    expect(detail.blockedBy).toEqual([
      "github:example/repo#2",
      "github:example/repo#3",
    ]);

    const deps = await provider.dependencies!({ cwd: "/repo" }, "example/repo#1", { fresh: true });
    expect(deps.dependencies.map((d) => d.id)).toEqual([
      "github:example/repo#2",
      "github:example/repo#3",
    ]);

    const blockers = await engine.fetchOpenBlockers(REPO, 1, { body: "Depends on #2" });
    expect(blockers.map((b) => b.number)).toEqual([3]);
  });
});

describe("pullRequest.merged trigger", () => {
  it("produces identical keys from live detection and scan and ignores unmerged closed PRs", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse([
        {
          number: 42,
          title: "Merged PR",
          html_url: "https://github.com/example/repo/pull/42",
          merged_at: "2026-01-05T10:00:00.000Z",
          head: { ref: "feat/a" },
        },
        {
          number: 43,
          title: "Closed unmerged",
          html_url: "https://github.com/example/repo/pull/43",
          merged_at: null,
        },
      ]),
    );

    const hub = createPullRequestMergedHub({
      resolveRepo: () => REPO,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    // No-op while unsubscribed.
    hub.notifyMerged({
      slug: REPO.slug,
      number: 42,
      url: "https://github.com/example/repo/pull/42",
      mergedAt: "2026-01-05T10:00:00.000Z",
    });

    const live: { key: string }[] = [];
    const unsub = hub.trigger.subscribe!({
      scope: { cwd: "/repo" },
      params: { number: 42 },
      emit: (occ) => live.push({ key: occ.key }),
    });

    hub.notifyMerged({
      slug: REPO.slug,
      number: 99,
      url: "https://github.com/example/repo/pull/99",
      mergedAt: "2026-01-05T10:00:00.000Z",
    });
    hub.notifyMerged({
      slug: REPO.slug,
      number: 42,
      url: "https://github.com/example/repo/pull/42",
      mergedAt: "2026-01-05T10:00:00.000Z",
      cwd: "/repo",
    });

    const scanned = await hub.trigger.scan!({
      scope: { cwd: "/repo" },
      params: {},
      since: Date.parse("2026-01-05T00:00:00.000Z"),
      signal: new AbortController().signal,
    });

    expect(live).toEqual([{ key: pullRequestMergedKey(REPO.slug, 42) }]);
    expect(scanned.map((s) => s.key)).toEqual(["example/repo#42"]);
    expect(live[0]?.key).toBe(scanned[0]?.key);

    unsub();
  });

  it("throws when GitHub returns an HTTP error or network failure during scan", async () => {
    const httpErrHub = createPullRequestMergedHub({
      resolveRepo: () => REPO,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse({ message: "rate limit" }, 429)),
    });
    await expect(
      httpErrHub.trigger.scan!({
        scope: { cwd: "/repo" },
        params: {},
        since: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("HTTP 429");

    const offlineHub = createPullRequestMergedHub({
      resolveRepo: () => REPO,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl: vi.fn<typeof fetch>(async () => {
        throw new Error("ECONNRESET");
      }),
    });
    await expect(
      offlineHub.trigger.scan!({
        scope: { cwd: "/repo" },
        params: { number: 42 },
        since: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("ECONNRESET");
  });

  it("pages pullRequest.merged scan until updated_at < since, keeps since=0 to one page, and throws at the page limit", async () => {
    const mkPr = (num: number, updatedAt: string, mergedAt: string | null) => ({
      number: num,
      title: `PR ${num}`,
      html_url: `https://github.com/example/repo/pull/${num}`,
      updated_at: updatedAt,
      merged_at: mergedAt,
    });
    const page1 = Array.from({ length: 30 }, (_, i) =>
      mkPr(100 + i, "2026-01-10T10:00:00.000Z", i === 0 ? "2026-01-10T09:00:00.000Z" : null),
    );
    const page2 = [
      mkPr(200, "2026-01-09T12:00:00.000Z", "2026-01-09T12:00:00.000Z"),
      mkPr(201, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"),
    ];
    const seenUrls: string[] = [];
    const pagedHub = createPullRequestMergedHub({
      resolveRepo: () => REPO,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl: vi.fn<typeof fetch>(async (url) => {
        const s = String(url);
        seenUrls.push(s);
        return jsonResponse(s.includes("page=2") ? page2 : page1);
      }),
    });

    // Baseline scan (since = 0) stops after 1 page.
    const baseline = await pagedHub.trigger.scan!({
      scope: { cwd: "/repo" },
      params: {},
      since: 0,
      signal: new AbortController().signal,
    });
    expect(seenUrls).toHaveLength(1);
    expect(baseline.map((o) => o.key)).toEqual(["example/repo#100"]);

    // Incremental scan pages until updated_at < since.
    seenUrls.length = 0;
    const inc = await pagedHub.trigger.scan!({
      scope: { cwd: "/repo" },
      params: {},
      since: Date.parse("2026-01-08T00:00:00.000Z"),
      signal: new AbortController().signal,
    });
    expect(seenUrls).toHaveLength(2);
    expect(inc.map((o) => o.key)).toEqual(["example/repo#100", "example/repo#200"]);

    // Hitting the page limit without reaching since throws.
    const endlessHub = createPullRequestMergedHub({
      resolveRepo: () => REPO,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse(page1)),
    });
    await expect(
      endlessHub.trigger.scan!({
        scope: { cwd: "/repo" },
        params: {},
        since: Date.parse("2026-01-08T00:00:00.000Z"),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("exceeded");
  });
});

describe("lead review fixes for github-issues", () => {
  it("does not block fetchOpenBlockers on not_planned or duplicate closed dependencies", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  { number: 2, title: "Not planned", state: "CLOSED", stateReason: "NOT_PLANNED" },
                  { number: 3, title: "Duplicate", state: "CLOSED", stateReason: "DUPLICATE" },
                  { number: 4, title: "Open", state: "OPEN", stateReason: null },
                ],
              },
            },
          },
        },
      }),
    );
    const engine = new GithubClaimEngine({
      fetchImpl,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      storage: memoryStorage(),
    });

    const full = await engine.resolveDependencies(REPO, 1, { body: "", fresh: true });
    expect(full.dependencies.map((d) => ({ n: d.number, state: d.state }))).toEqual([
      { n: 2, state: "not_planned" },
      { n: 3, state: "not_planned" },
      { n: 4, state: "open" },
    ]);

    const blockers = await engine.fetchOpenBlockers(REPO, 1, { body: "" });
    expect(blockers.map((b) => b.number)).toEqual([4]);
  });

  it("resets workStatus only on actual reopen transitions, not on every open sync with state_reason=reopened", () => {
    expect(
      isReopenTransition(
        { state: "closed", workStatus: "done", stateReason: "completed" },
        "open",
        "reopened",
      ),
    ).toBe(true);
    expect(
      isReopenTransition(
        { state: "open", workStatus: "done", stateReason: "completed" },
        "open",
        "reopened",
      ),
    ).toBe(true);
    expect(
      isReopenTransition(
        { state: "open", workStatus: "in_progress", stateReason: "reopened" },
        "open",
        "reopened",
      ),
    ).toBe(false);
    expect(
      isReopenTransition(
        { state: "open", workStatus: "in_progress", stateReason: undefined },
        "open",
        "reopened",
      ),
    ).toBe(false);
  });

  it("caches and deduplicates non-fresh dependency lookups for 60s while fresh bypasses cache", async () => {
    let calls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false },
                nodes: [{ number: 2, title: "Dep", state: "OPEN", stateReason: null }],
              },
            },
          },
        },
      });
    });
    const engine = new GithubClaimEngine({
      fetchImpl,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      storage: memoryStorage(),
    });

    await Promise.all([
      engine.resolveDependencies(REPO, 1, { body: "" }),
      engine.resolveDependencies(REPO, 1, { body: "" }),
    ]);
    expect(calls).toBe(1);

    await engine.resolveDependencies(REPO, 1, { body: "" });
    expect(calls).toBe(1);

    await engine.resolveDependencies(REPO, 1, { body: "", fresh: true });
    expect(calls).toBe(2);
  });

  it("keeps one completion identity when a merged PR issue closes seconds later and resets on reopen", () => {
    const baseSynced = (overrides: Partial<SyncedGithubIssue> & { number: number }): SyncedGithubIssue => ({
      title: `Issue ${overrides.number}`,
      body: "",
      state: "open",
      url: `https://github.com/example/repo/issues/${overrides.number}`,
      author: "alice",
      labels: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
      workStatus: "open",
      ...overrides,
    });
    const afterMerge = computeCompletionTransition(
      baseSynced({ number: 1, state: "open", workStatus: "in_progress" }),
      {
        state: "open",
        workStatus: "done",
        pullRequest: {
          number: 42,
          url: "https://github.com/example/repo/pull/42",
          state: "merged",
          mergedAt: "2026-01-10T10:00:00.000Z",
          updatedAt: Date.parse("2026-01-10T10:00:00.000Z"),
        },
        updatedAt: "2026-01-10T10:00:00.000Z",
      },
    );
    expect(afterMerge).toEqual({
      completedAt: "2026-01-10T10:00:00.000Z",
      completionKey: "pr:42:2026-01-10T10:00:00.000Z",
    });

    const afterClose = computeCompletionTransition(
      {
        ...baseSynced({ number: 1, state: "open", workStatus: "done" }),
        ...afterMerge,
      },
      {
        state: "closed",
        stateReason: "completed",
        closedAt: "2026-01-10T10:00:05.000Z",
        workStatus: "done",
        pullRequest: {
          number: 42,
          url: "https://github.com/example/repo/pull/42",
          state: "merged",
          mergedAt: "2026-01-10T10:00:00.000Z",
          updatedAt: Date.parse("2026-01-10T10:00:00.000Z"),
        },
        updatedAt: "2026-01-10T10:00:05.000Z",
      },
    );
    expect(afterClose).toEqual(afterMerge);

    const afterReopen = computeCompletionTransition(
      {
        ...baseSynced({ number: 1, state: "closed", workStatus: "done" }),
        ...afterClose,
      },
      {
        state: "open",
        stateReason: "reopened",
        workStatus: "open",
        updatedAt: "2026-01-10T11:00:00.000Z",
      },
    );
    expect(afterReopen).toEqual({});

    const afterSecondClose = computeCompletionTransition(
      baseSynced({ number: 1, state: "open", workStatus: "open" }),
      {
        state: "closed",
        stateReason: "completed",
        closedAt: "2026-01-10T12:00:00.000Z",
        workStatus: "done",
        updatedAt: "2026-01-10T12:00:00.000Z",
      },
    );
    expect(afterSecondClose.completionKey).not.toBe(afterMerge.completionKey);
  });

  it("uses GraphQL-returned body when fresh is true even if stale body was passed", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { query: string };
      if (parsed.query.includes("blockedBy")) {
        return jsonResponse({
          data: {
            repository: {
              issue: {
                body: "Depends on #5",
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          },
        });
      }
      return jsonResponse({
        data: {
          repository: {
            dep_5: { number: 5, title: "Fresh dep", state: "OPEN", stateReason: null },
          },
        },
      });
    });

    const result = await resolveGithubDependencies({
      repo: REPO,
      issueNumber: 1,
      body: "Depends on #2",
      fresh: true,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    expect(result.dependencies.map((d) => d.id)).toEqual(["github:example/repo#5"]);
  });

  it("keeps equal issue numbers from different repositories separate", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    number: 2,
                    title: "Local repo",
                    state: "CLOSED",
                    stateReason: "COMPLETED",
                    repository: { nameWithOwner: "example/repo" },
                  },
                  {
                    number: 2,
                    title: "Other repo",
                    state: "OPEN",
                    stateReason: null,
                    repository: { nameWithOwner: "other/repo" },
                  },
                ],
              },
            },
          },
        },
      }),
    );

    const result = await resolveGithubDependencies({
      repo: REPO,
      issueNumber: 1,
      body: "Depends on #2",
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    expect(result.dependencies.map((d) => ({ id: d.id, key: d.key, state: d.state, source: d.source }))).toEqual([
      { id: "github:example/repo#2", key: "example/repo#2", state: "completed", source: "both" },
      { id: "github:other/repo#2", key: "other/repo#2", state: "open", source: "native" },
    ]);
  });

  it("uses live state in fetchOpenBlockers even when dependencyCache is warm (closed and reopened)", async () => {
    let depState: "OPEN" | "CLOSED" = "OPEN";
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    number: 2,
                    title: "Blocker",
                    state: depState,
                    stateReason: depState === "CLOSED" ? "COMPLETED" : null,
                  },
                ],
              },
            },
          },
        },
      }),
    );

    const engine = new GithubClaimEngine({
      storage: memoryStorage(),
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    // Warm the 60s dependencyCache while #2 is open.
    const cachedOpen = await engine.resolveDependencies(REPO, 1, { body: "" });
    expect(cachedOpen.dependencies[0]?.state).toBe("open");

    // Close #2 remotely; fetchOpenBlockers must query live and succeed immediately.
    depState = "CLOSED";
    const blockersAfterClose = await engine.fetchOpenBlockers(REPO, 1, {
      body: "",
    });
    expect(blockersAfterClose).toEqual([]);

    // Warm cache while #2 is closed, then reopen #2 remotely; fetchOpenBlockers must refuse immediately.
    await engine.resolveDependencies(REPO, 1, { body: "" });
    depState = "OPEN";
    const blockersAfterReopen = await engine.fetchOpenBlockers(REPO, 1, {
      body: "",
    });
    expect(blockersAfterReopen).toEqual([{ number: 2, title: "Blocker" }]);
  });

  it("uses the shared live linked PR lookup in fetchOpenBlockers (merged vs reopened)", async () => {
    let prState: "open" | "draft" | "merged" | "closed" | undefined = "merged";
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    number: 2,
                    title: "Open blocker with linked PR",
                    state: "OPEN",
                    stateReason: null,
                  },
                ],
              },
            },
          },
        },
      }),
    );

    const engine = new GithubClaimEngine({
      storage: memoryStorage(),
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
      resolveLinkedPrState: async () => prState,
    });

    // OPEN issue with merged linked PR -> complete (no blockers)
    expect(await engine.fetchOpenBlockers(REPO, 1, { body: "" })).toEqual([]);

    // After linked PR is reopened (or lookup fails -> undefined) -> blocked
    prState = "open";
    expect(await engine.fetchOpenBlockers(REPO, 1, { body: "" })).toEqual([
      { number: 2, title: "Open blocker with linked PR" },
    ]);

    prState = undefined;
    expect(await engine.fetchOpenBlockers(REPO, 1, { body: "" })).toEqual([
      { number: 2, title: "Open blocker with linked PR" },
    ]);
  });

  it("ignores stale cached linked PR state when fresh:true", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          repository: {
            issue: {
              blockedBy: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    number: 2,
                    title: "Blocker with stale merged PR cache",
                    state: "OPEN",
                    stateReason: null,
                  },
                ],
              },
            },
          },
        },
      }),
    );

    const result = await resolveGithubDependencies({
      repo: REPO,
      issueNumber: 1,
      fresh: true,
      cachedIssues: [
        {
          number: 2,
          title: "Blocker",
          state: "open",
          pullRequest: { number: 20, state: "merged" },
        },
      ],
      resolveLinkedPrState: async () => undefined,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      fetchImpl,
    });

    expect(result.dependencies[0]?.linkedPrState).toBeUndefined();
    expect(result.dependencies[0]?.state).toBe("open");
  });
});
