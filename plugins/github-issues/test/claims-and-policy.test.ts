import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  HOOK_EXTENSION_POINT,
  TOOL_EXTENSION_POINT,
  type HookHandler,
  type ToolProvider,
} from "@mira/tool-api";
import {
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type AutomationSourceContribution,
  type CommandDefinition,
  type PluginPageContribution,
} from "@mira/ui-api";
import { describe, expect, it, vi } from "vitest";
import { GithubClaimEngine } from "../src/claims.ts";
import {
  ACTIVE_PRIOR_SESSION_GRACE_MS,
  createGithubIssuesPlugin,
  GITHUB_CLAIM_GUARD_HOOK_ID,
  GITHUB_CLAIM_TOOL_DEFINITION,
  GITHUB_ISSUES_PAGE_ID,
  GITHUB_ISSUES_TOOL_PROVIDER_ID,
  GITHUB_OVERLAP_TOOL_DEFINITION,
  isPriorClaimSessionActive,
} from "../src/index.ts";
import { synthesizeWorkflowPolicy } from "../src/policy.ts";

interface MockSession {
  id: string;
  parentSessionId?: string;
  cwd: string;
  projectCwd: string;
  status: "idle" | "running" | "error" | "disposed";
  archived?: boolean;
  lastActiveAt?: number;
  activity?: { state?: string };
  outcome?: { state?: string };
  waitingAgentNames?: string[];
  worktree?: { enabled: boolean; path?: string; branch?: string };
  metadata?: Record<string, unknown>;
}

function setupMockPluginEnv(options?: {
  pluginConfig?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  defaultWorkspace?: string;
  /** When set, mock `sessions.start` reports an already-bound worktree at this path. */
  startWorktreePath?: string;
}) {
  const kv = new Map<string, unknown>();
  const liveSessions = new Map<string, MockSession>();
  const startedSessions: Array<Record<string, unknown>> = [];
  const abortedSessions: string[] = [];
  const outcomes: Array<{ sessionId: string; outcome: Record<string, unknown> }> = [];
  const notices: Array<Record<string, unknown>> = [];
  const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();

  const kernel = createKernel({
    pluginsConfig: {
      plugins: [
        {
          id: "github-issues",
          enabled: true,
          config: {
            repo: "acme/platform",
            token: "ghp_mock_token",
            useWorktree: true,
            // Default is remote; these scenarios exercise the local engine unless overridden.
            claimMode: "local",
            ...(options?.pluginConfig ?? {}),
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
          list() {
            return [...liveSessions.values()];
          },
          async start(opts: Record<string, unknown>) {
            startedSessions.push(opts);
            const id = `sess_${startedSessions.length}`;
            const snap: MockSession = {
              id,
              cwd: String(opts.cwd),
              projectCwd: String(opts.cwd),
              status: "running",
              worktree: opts.worktree
                ? {
                    enabled: true,
                    ...(options?.startWorktreePath
                      ? { path: options.startWorktreePath }
                      : {}),
                    branch: String(opts.worktreeBranch ?? "issue-branch"),
                  }
                : undefined,
              metadata: (opts.metadata as Record<string, unknown>) ?? {},
            };
            liveSessions.set(id, snap);
            return snap;
          },
          async abort(sessionId: string) {
            abortedSessions.push(sessionId);
          },
          async archive(sessionId: string) {
            const s = liveSessions.get(sessionId);
            if (s) s.status = "disposed";
          },
          async updateMetadata(
            sessionId: string,
            patch: Record<string, unknown>,
          ) {
            const s = liveSessions.get(sessionId);
            if (s) s.metadata = { ...(s.metadata ?? {}), ...patch };
          },
          setOutcome(sessionId: string, outcome: Record<string, unknown>) {
            outcomes.push({ sessionId, outcome });
          },
        },
        events: {
          on(topic: string, handler: (payload: unknown) => void) {
            const list = eventHandlers.get(topic) ?? [];
            list.push(handler);
            eventHandlers.set(topic, list);
            return () => {};
          },
        },
        workspaces: {
          async getDefault() {
            return { path: options?.defaultWorkspace ?? "/tmp/acme-platform" };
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
          notices.push(notice);
        },
        every() {
          return () => {};
        },
      };
    },
  });

  kernel.register(
    createGithubIssuesPlugin(
      options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
    ),
  );

  return {
    kernel,
    kv,
    liveSessions,
    startedSessions,
    abortedSessions,
    outcomes,
    notices,
    emit(topic: string, payload: unknown) {
      for (const h of eventHandlers.get(topic) ?? []) h(payload);
    },
    getCmd(id: string) {
      return kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c.id === id)!;
    },
    getPage() {
      return kernel.contributions
        .getAll<PluginPageContribution>(UI_PAGE_CONTRIBUTION_POINT)
        .find((p) => p.id === GITHUB_ISSUES_PAGE_ID)!;
    },
    getTools() {
      return kernel.contributions
        .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
        .find((t) => t.id === GITHUB_ISSUES_TOOL_PROVIDER_ID)!;
    },
    getGuardHook() {
      return kernel.contributions
        .getAll<HookHandler>(HOOK_EXTENSION_POINT)
        .find((h) => h.id === GITHUB_CLAIM_GUARD_HOOK_ID)!;
    },
    getAutomationSource() {
      return kernel.contributions
        .getAll<AutomationSourceContribution>(
          AUTOMATION_SOURCE_CONTRIBUTION_POINT,
        )
        .find((s) => s.id === "github.issues.new")!;
    },
  };
}

describe("issue start workspace and duplicate guard", () => {
  const issue42Fetch = (async () =>
    Response.json([
      {
        number: 42,
        title: "Unify payment webhook idempotency",
        body: "",
        state: "open",
        html_url: "https://github.com/acme/platform/issues/42",
        updated_at: "2026-12-05T02:00:00Z",
        user: { login: "alice" },
        author_association: "MEMBER",
        labels: [],
      },
    ])) as unknown as typeof fetch;

  it("refuses to start in a default workspace that belongs to another repository", async () => {
    const foreignRepo = fs.mkdtempSync(path.join(os.tmpdir(), "gh-foreign-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: foreignRepo });
      execFileSync(
        "git",
        ["remote", "add", "origin", "https://github.com/other/repo.git"],
        { cwd: foreignRepo },
      );
      const env = setupMockPluginEnv({
        fetchImpl: issue42Fetch,
        defaultWorkspace: foreignRepo,
      });
      await env.kernel.reconcile();
      await env.getCmd("github.sync").handler({});

      const res = (await env.getCmd("github.start").handler({
        number: 42,
      })) as { ok: boolean; message: string };
      expect(res.ok).toBe(false);
      expect(res.message).toContain("acme/platform");
      expect(res.message).toContain("other/repo");
      expect(env.startedSessions).toHaveLength(0);
    } finally {
      fs.rmSync(foreignRepo, { recursive: true, force: true });
    }
  });

  it("refuses a second start while an unarchived session is still working on the issue", async () => {
    const env = setupMockPluginEnv({ fetchImpl: issue42Fetch });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    env.liveSessions.set("first_run", {
      id: "first_run",
      cwd: "/tmp/acme-platform",
      projectCwd: "/tmp/acme-platform",
      status: "running",
      metadata: {
        source: {
          pluginId: "github-issues",
          repo: "ACME/platform",
          number: 42,
          mode: "work",
        },
      },
    });

    const blocked = (await env.getCmd("github.start").handler({
      number: 42,
    })) as { ok: boolean; skipReason?: string; existingSessionId?: string };
    expect(blocked.ok).toBe(false);
    expect(blocked.skipReason).toBe("claim_conflict");
    expect(blocked.existingSessionId).toBe("first_run");
    expect(env.startedSessions).toHaveLength(0);

    // An archived first run no longer blocks.
    env.liveSessions.get("first_run")!.archived = true;
    const restarted = (await env.getCmd("github.start").handler({
      number: 42,
    })) as { ok: boolean };
    expect(restarted.ok).toBe(true);
    expect(env.startedSessions).toHaveLength(1);
  });

  it("recognizes unified issue-board metadata when blocking a duplicate start", async () => {
    const env = setupMockPluginEnv({ fetchImpl: issue42Fetch });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    env.liveSessions.set("unified_run", {
      id: "unified_run",
      cwd: "/tmp/acme-platform",
      projectCwd: "/tmp/acme-platform",
      status: "running",
      metadata: {
        issueId: "github:acme/platform#42",
        issueProviderId: "github",
        issueKey: "acme/platform#42",
        source: {
          pluginId: "issue-board",
          pageId: "issue.board",
          itemId: "github:acme/platform#42",
          kind: "issue",
          label: "#42",
        },
      },
    });

    const blocked = (await env.getCmd("github.start").handler({
      number: 42,
    })) as { ok: boolean; skipReason?: string; existingSessionId?: string };
    expect(blocked.ok).toBe(false);
    expect(blocked.skipReason).toBe("claim_conflict");
    expect(blocked.existingSessionId).toBe("unified_run");
    expect(env.startedSessions).toHaveLength(0);
  });

  it("lets --force-claim start alongside a still-working session", async () => {
    const env = setupMockPluginEnv({ fetchImpl: issue42Fetch });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    env.liveSessions.set("first_run", {
      id: "first_run",
      cwd: "/tmp/acme-platform",
      projectCwd: "/tmp/acme-platform",
      status: "running",
      metadata: {
        source: { pluginId: "github-issues", repo: "acme/platform", number: 42 },
      },
    });
    const forced = (await env.getCmd("github.start").handler({
      number: 42,
      forceClaim: true,
    })) as { ok: boolean };
    expect(forced.ok).toBe(true);
    expect(env.startedSessions).toHaveLength(1);
  });
});

describe("GitHub Issues native claim, overlap, policy, tools, and guard", () => {
  it("manages local claim locks across start, foreign conflict, UI handover, and auto-release on done", async () => {
    const mockFetch = (async () =>
      new Response(
        JSON.stringify([
          {
            number: 42,
            title: "Unify payment webhook idempotency",
            body: "Prevent duplicate webhook execution.",
            state: "open",
            html_url: "https://github.com/acme/platform/issues/42",
            updated_at: "2026-12-05T02:00:00Z",
            user: { login: "alice" },
            author_association: "MEMBER",
            labels: [{ name: "backend" }],
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const env = setupMockPluginEnv({ fetchImpl: mockFetch });
    await env.kernel.reconcile();

    await env.getCmd("github.sync").handler({});

    // External chat session manually claims #42
    env.liveSessions.set("chat_foreign", {
      id: "chat_foreign",
      cwd: "/tmp/acme-platform",
      projectCwd: "/tmp/acme-platform",
      status: "running",
    });
    const manualClaim = (await env.getCmd("github.claim.acquire").handler({
      number: 42,
      session: "chat_foreign",
    })) as { ok: boolean; claim?: { sessionId: string; since: string } };
    expect(manualClaim.ok).toBe(true);
    expect(manualClaim.claim?.sessionId).toBe("chat_foreign");
    const originalSince = manualClaim.claim!.since;

    // Another session trying to claim #42 is blocked
    const collidingClaim = (await env.getCmd("github.claim.acquire").handler({
      number: 42,
      session: "chat_second",
    })) as { ok: boolean; code?: string };
    expect(collidingClaim.ok).toBe(false);
    expect(collidingClaim.code).toBe("ALREADY_CLAIMED");

    // Claiming from a live Mira session binds #42 into `in_progress`, shows warning claim badge to other sessions, and exposes handover + force release actions
    expect(
      (env.liveSessions.get("chat_foreign")?.metadata?.source as { itemId?: string } | undefined)
        ?.itemId,
    ).toBe("github:acme/platform#42");
    const claimStatus = (await env.getCmd("github.claim.status").handler({
      number: 42,
    })) as { ok: boolean; claim?: { sessionId: string } };
    expect(claimStatus.ok).toBe(true);
    expect(claimStatus.claim?.sessionId).toBe("chat_foreign");

    // Starting #42 without --force-claim is blocked before spawning a session
    const blockedStart = (await env.getCmd("github.start").handler({
      number: 42,
    })) as { ok: boolean; message: string };
    expect(blockedStart.ok).toBe(false);
    expect(blockedStart.message).toContain("already claimed");
    expect(env.startedSessions).toHaveLength(0);

    // Starting #42 with --force-claim atomically takes over the claim and preserves `since`
    const forcedStart = (await env.getCmd("github.start").handler({
      number: 42,
      forceClaim: true,
    })) as { ok: boolean; data?: { sessionId: string } };
    expect(forcedStart.ok).toBe(true);
    expect(env.startedSessions).toHaveLength(1);
    const boundSessId = forcedStart.data!.sessionId;

    const statusAfterStart = (await env.getCmd("github.claim.status").handler({
      number: 42,
    })) as { claimed: boolean; claim?: { sessionId: string; since: string } };
    expect(statusAfterStart.claimed).toBe(true);
    expect(statusAfterStart.claim?.sessionId).toBe(boundSessId);
    expect(statusAfterStart.claim?.since).toBe(originalSince);

    // Marking #42 done automatically releases the claim lock
    const doneRes = (await env.getCmd("github.done").handler({
      number: 42,
    })) as { ok: boolean };
    expect(doneRes.ok).toBe(true);

    const statusAfterDone = (await env.getCmd("github.claim.status").handler({
      number: 42,
    })) as { claimed: boolean };
    expect(statusAfterDone.claimed).toBe(false);
  });

  it("supports remote Git ref atomic locks, GraphQL updateRefs CAS handover, blockedBy check, session caps, and status label sync", async () => {
    const remoteRefs = new Map<string, string>();
    const remoteCommits = new Map<string, string>();
    const issueLabels: Record<number, string[]> = {
      11: ["bug"],
      12: ["feature"],
      13: ["feature"],
    };
    let commitSeq = 0;

    const mockFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const pathname = url.pathname;

      if (pathname === "/repos/acme/platform" && method === "GET") {
        return Response.json({
          default_branch: "dev",
          node_id: "R_kgDOAcmePlatform",
        });
      }
      if (pathname === "/repos/acme/platform/commits/dev" && method === "GET") {
        return Response.json({
          sha: "base_commit_sha",
          commit: { tree: { sha: "tree_sha_001" } },
        });
      }
      if (pathname === "/repos/acme/platform/issues" && method === "GET") {
        return Response.json([
          {
            number: 11,
            title: "Blocked issue",
            body: "",
            state: "open",
            html_url: "https://github.com/acme/platform/issues/11",
            updated_at: "2026-12-05T02:00:00Z",
            user: { login: "alice" },
            labels: issueLabels[11]!.map((name) => ({ name })),
          },
          {
            number: 12,
            title: "Ready issue 12",
            body: "",
            state: "open",
            html_url: "https://github.com/acme/platform/issues/12",
            updated_at: "2026-12-05T02:00:00Z",
            user: { login: "alice" },
            labels: issueLabels[12]!.map((name) => ({ name })),
          },
          {
            number: 13,
            title: "Ready issue 13",
            body: "",
            state: "open",
            html_url: "https://github.com/acme/platform/issues/13",
            updated_at: "2026-12-05T02:00:00Z",
            user: { login: "alice" },
            labels: issueLabels[13]!.map((name) => ({ name })),
          },
        ]);
      }

      const issueDetailMatch =
        /^\/repos\/acme\/platform\/issues\/(\d+)$/.exec(pathname);
      if (issueDetailMatch) {
        const num = Number(issueDetailMatch[1]);
        if (method === "GET") {
          return Response.json({
            number: num,
            state: "open",
            labels: (issueLabels[num] ?? []).map((name) => ({ name })),
          });
        }
        if (method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            labels?: string[];
          };
          if (Array.isArray(body.labels)) {
            issueLabels[num] = [...body.labels];
          }
          return Response.json({
            number: num,
            labels: issueLabels[num]!.map((name) => ({ name })),
          });
        }
      }

      if (pathname === "/repos/acme/platform/git/commits" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          message: string;
        };
        const sha = `commit_sha_${++commitSeq}`;
        remoteCommits.set(sha, body.message);
        return new Response(JSON.stringify({ sha }), { status: 201 });
      }

      const getCommitMatch =
        /^\/repos\/acme\/platform\/git\/commits\/([^/]+)$/.exec(pathname);
      if (getCommitMatch && method === "GET") {
        const sha = getCommitMatch[1]!;
        const msg = remoteCommits.get(sha);
        if (!msg) return new Response("Not Found", { status: 404 });
        return Response.json({ sha, message: msg });
      }

      if (pathname === "/repos/acme/platform/git/refs" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          ref: string;
          sha: string;
        };
        if (remoteRefs.has(body.ref)) {
          return new Response(
            JSON.stringify({ message: "Reference already exists" }),
            { status: 422 },
          );
        }
        remoteRefs.set(body.ref, body.sha);
        return new Response(
          JSON.stringify({
            ref: body.ref,
            object: { type: "commit", sha: body.sha },
          }),
          { status: 201 },
        );
      }

      if (
        pathname.startsWith("/repos/acme/platform/git/matching-refs/") &&
        method === "GET"
      ) {
        const prefix =
          "refs/" +
          pathname.slice("/repos/acme/platform/git/matching-refs/".length);
        const list = [...remoteRefs.entries()]
          .filter(([r]) => r.startsWith(prefix))
          .map(([ref, sha]) => ({
            ref,
            object: { type: "commit", sha },
          }));
        return Response.json(list);
      }

      if (pathname.startsWith("/repos/acme/platform/git/ref/") && method === "GET") {
        const ref =
          `refs/${pathname.slice("/repos/acme/platform/git/ref/".length)}`;
        const sha = remoteRefs.get(ref);
        if (!sha) return new Response("Not Found", { status: 404 });
        return Response.json({
          ref,
          object: { type: "commit", sha },
        });
      }

      if (
        pathname.startsWith("/repos/acme/platform/git/refs/") &&
        method === "DELETE"
      ) {
        const ref =
          `refs/${pathname.slice("/repos/acme/platform/git/refs/".length)}`;
        remoteRefs.delete(ref);
        return new Response(null, { status: 204 });
      }

      if (pathname === "/graphql" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (body.query.includes("blockedBy")) {
          const num = Number(body.variables.number);
          return Response.json({
            data: {
              repository: {
                issue: {
                  blockedBy: {
                    nodes:
                      num === 11
                        ? [{ number: 5, title: "Core schema migration", state: "OPEN" }]
                        : [],
                  },
                },
              },
            },
          });
        }
        if (body.query.includes("updateRefs")) {
          const refName = String(body.variables.name);
          const beforeOid = String(body.variables.before);
          const afterOid = String(body.variables.after);
          const cur = remoteRefs.get(refName);
          if (cur !== beforeOid) {
            return Response.json({
              errors: [{ message: "Reference cannot be updated: stale beforeOid" }],
            });
          }
          remoteRefs.set(refName, afterOid);
          return Response.json({
            data: { updateRefs: { clientMutationId: "ok" } },
          });
        }
      }

      return new Response(`Unhandled mock URL: ${pathname}`, { status: 404 });
    }) as typeof fetch;

    const env = setupMockPluginEnv({
      fetchImpl: mockFetch,
      pluginConfig: {
        claimMode: "remote",
        maxActiveClaimsPerSession: 1,
        syncStatusLabels: true,
      },
    });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});

    // 1. Issue #11 is blocked by open native dependency #5
    const blockedRes = (await env.getCmd("github.claim.acquire").handler({
      number: 11,
      session: "sess_alpha",
    })) as { ok: boolean; code?: string; blockers?: Array<{ number: number }> };
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.code).toBe("BLOCKED_DEPENDENCY");
    expect(blockedRes.blockers?.[0]?.number).toBe(5);

    // 2. Acquire #12 atomically creates refs/claims/issue-12 and syncs 状态:开发中
    const acq12 = (await env.getCmd("github.claim.acquire").handler({
      number: 12,
      session: "sess_alpha",
      branch: "fix/12",
    })) as { ok: boolean; claim?: { commitSha?: string; since: string } };
    expect(acq12.ok).toBe(true);
    expect(remoteRefs.has("refs/claims/issue-12")).toBe(true);

    // Status label via CLI & auto-hook
    const labelRes = (await env.getCmd("github.status-label").handler({
      number: 12,
      stage: "review",
    })) as { ok: boolean; labels?: string[] };
    expect(labelRes.ok).toBe(true);
    expect(issueLabels[12]).toEqual(["feature", "状态:待审查"]);

    // 3. Per-session cap = 1 prevents sess_alpha from claiming #13 simultaneously
    const capRes = (await env.getCmd("github.claim.acquire").handler({
      number: 13,
      session: "sess_alpha",
    })) as { ok: boolean; code?: string };
    expect(capRes.ok).toBe(false);
    expect(capRes.code).toBe("SESSION_LIMIT_REACHED");

    // 4. Atomic CAS handover via GraphQL updateRefs(beforeOid) transfers #12 to sess_beta
    const handoverRes = (await env.getCmd("github.claim.handover").handler({
      number: 12,
      session: "sess_beta",
      branch: "fix/12-v2",
    })) as { ok: boolean; claim?: { sessionId: string; since: string; branch?: string } };
    expect(handoverRes.ok).toBe(true);
    expect(handoverRes.claim?.sessionId).toBe("sess_beta");
    expect(handoverRes.claim?.branch).toBe("fix/12-v2");
    expect(handoverRes.claim?.since).toBe(acq12.claim?.since);

    // 5. Release deletes remote ref
    const relRes = (await env.getCmd("github.claim.release").handler({
      number: 12,
      session: "sess_beta",
    })) as { ok: boolean };
    expect(relRes.ok).toBe(true);
    expect(remoteRefs.has("refs/claims/issue-12")).toBe(false);
  });

  it("detects file overlaps across remote open PRs and local git worktrees", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-gh-overlap-"));
    const mainRepo = path.join(tmpBase, "main-repo");
    const wtOther = path.join(tmpBase, "wt-other");
    fs.mkdirSync(mainRepo, { recursive: true });

    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo });
      execFileSync("git", ["config", "user.email", "dev@acme.test"], {
        cwd: mainRepo,
      });
      execFileSync("git", ["config", "user.name", "Dev"], { cwd: mainRepo });
      execFileSync(
        "git",
        ["remote", "add", "origin", "https://github.com/acme/platform.git"],
        { cwd: mainRepo },
      );
      fs.mkdirSync(path.join(mainRepo, "src/billing"), { recursive: true });
      fs.writeFileSync(path.join(mainRepo, "src/billing/invoice.ts"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: mainRepo });
      execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo });

      execFileSync("git", ["worktree", "add", "-b", "issue-99", wtOther, "main"], {
        cwd: mainRepo,
      });
      fs.writeFileSync(
        path.join(wtOther, "src/billing/invoice.ts"),
        "v2-in-progress\n",
      );

      let requestCount = 0;
      const mockFetch = (async (input: string | URL | Request) => {
        requestCount++;
        const url = new URL(String(input));
        if (url.pathname === "/graphql") {
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 204,
                      title: "Refactor auth token refresh",
                      headRefName: "feat/auth-refresh",
                      files: { nodes: [{ path: "src/auth/token.ts" }] },
                    },
                  ],
                },
              },
            },
          });
        }
        return Response.json([]);
      }) as unknown as typeof fetch;

      const env = setupMockPluginEnv({
        fetchImpl: mockFetch,
        defaultWorkspace: mainRepo,
      });
      await env.kernel.reconcile();

      // Overlap with both open PR (src/auth) and local worktree (src/billing)
      const overlapRes = (await env.getCmd("github.overlap").handler({
        paths: "src/auth,src/billing",
        cwd: mainRepo,
      })) as {
        hasOverlap: boolean;
        conflicts: Array<{ source: string; files: string[] }>;
      };
      expect(overlapRes.hasOverlap).toBe(true);
      expect(overlapRes.conflicts.map((c) => c.source).sort()).toEqual([
        "pr",
        "worktree",
      ]);
      // Remote PR scan is a single GraphQL request regardless of PR count.
      expect(requestCount).toBe(1);

      // Non-overlapping path returns clean
      const cleanRes = (await env.getCmd("github.overlap").handler({
        paths: "src/notifications",
        cwd: mainRepo,
      })) as { hasOverlap: boolean };
      expect(cleanRes.hasOverlap).toBe(false);

      // Agent overlap tool works identically
      const toolRes = await env.getTools().callTool(
        {
          id: "tc_1",
          name: GITHUB_OVERLAP_TOOL_DEFINITION.name,
          arguments: { paths: ["src/billing"], cwd: mainRepo },
        },
        { cwd: mainRepo, metadata: { sessionId: "lead_1" } },
      );
      expect(toolRes.isError).toBeUndefined();
      expect(
        toolRes.content.some(
          (c) => c.type === "text" && c.text.includes("issue-99"),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("enforces per-repo policy overrides, subagent root session lineage, and claim/budget guard hook", async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/acme/platform/pulls/77") {
        return Response.json({
          number: 77,
          body: "Implements retry queue.\n\nCloses #55",
        });
      }
      return Response.json([
        {
          number: 55,
          title: "Add retry dead-letter queue",
          body: "",
          state: "open",
          html_url: "https://github.com/acme/platform/issues/55",
          updated_at: "2026-12-05T02:00:00Z",
          user: { login: "alice" },
          author_association: "OWNER",
          labels: [{ name: "mira:auto" }],
        },
        {
          number: 56,
          title: "Needs spike investigation",
          body: "",
          state: "open",
          html_url: "https://github.com/acme/platform/issues/56",
          updated_at: "2026-12-05T02:00:00Z",
          user: { login: "alice" },
          author_association: "OWNER",
          labels: [{ name: "needs-spike" }],
        },
      ]);
    }) as unknown as typeof fetch;

    const env = setupMockPluginEnv({ fetchImpl: mockFetch });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});

    // Configure per-repo policy overrides
    const setPolicy = (await env.getCmd("github.policy.set").handler({
      enforceClaimGuard: true,
      claimBudgetMinutes: 60,
      blockingLabels: "blocked,needs-spike",
    })) as {
      ok: boolean;
      overriddenKeys: string[];
      policy: { enforceClaimGuard: boolean; claimBudgetMinutes: number };
    };
    expect(setPolicy.ok).toBe(true);
    expect(setPolicy.policy.enforceClaimGuard).toBe(true);
    expect(setPolicy.overriddenKeys).toContain("blockingLabels");

    // Lead session + child coder subagent session
    env.liveSessions.set("lead_sess", {
      id: "lead_sess",
      cwd: "/tmp/acme-platform",
      projectCwd: "/tmp/acme-platform",
      status: "running",
    });
    env.liveSessions.set("child_coder", {
      id: "child_coder",
      parentSessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      projectCwd: "/tmp/acme-platform",
      status: "running",
    });

    const guard = env.getGuardHook();

    // 1. Read-only scout subagent is exempt even when #55 is unclaimed
    const scoutVerdict = await guard.run({
      phase: "tool.before",
      sessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        tasks: [{ agent: "scout", assignment: "Inspect code for #55" }],
      },
    });
    expect(scoutVerdict.allow).toBe(true);

    // 2. Execution subagent referencing #55 is blocked while #55 is unclaimed
    const unclaimedCoder = await guard.run({
      phase: "tool.before",
      sessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        tasks: [{ agent: "coder", assignment: "Implement fix for #55" }],
      },
    });
    expect(unclaimedCoder.allow).toBe(false);
    expect(unclaimedCoder.ruleId).toBe("claim-guard.unclaimed");
    expect(String(unclaimedCoder.reason)).toContain("`github_issue_claim`");
    expect(String(unclaimedCoder.reason)).not.toContain("`issue_claim`");

    // Without issue-board installed the GitHub plugin still advertises its claim tool.
    const githubTools = await env.getTools().listTools();
    expect(githubTools.map((t) => t.name)).toContain(
      GITHUB_CLAIM_TOOL_DEFINITION.name,
    );

    // The PR claim guard points at the same legacy tool.
    const unclaimedPr = await guard.run({
      phase: "tool.before",
      sessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      toolName: "bash",
      args: {
        command:
          'gh pr create --title "feat: retry queue" --body "Closes #55"',
      },
    });
    expect(unclaimedPr.allow).toBe(false);
    expect(unclaimedPr.ruleId).toBe("claim-guard.unclaimed");
    expect(String(unclaimedPr.reason)).toContain("`github_issue_claim`");
    expect(String(unclaimedPr.reason)).not.toContain("`issue_claim`");

    // 3. Acquire #55 via Agent Tool from child session -> binds to root `lead_sess`!
    const acqTool = await env.getTools().callTool(
      {
        id: "tc_claim",
        name: GITHUB_CLAIM_TOOL_DEFINITION.name,
        arguments: { action: "acquire", issueNumber: 55 },
      },
      { cwd: "/tmp/acme-platform", metadata: { sessionId: "child_coder" } },
    );
    expect(acqTool.isError).toBeUndefined();

    // Automation source skips #55 (already claimed) and #56 (matches custom blockingLabels `needs-spike`)
    const polled = await env.getAutomationSource().poll({
      config: {},
      cwd: "/tmp/acme-platform",
      signal: new AbortController().signal,
    });
    expect(polled.items).toHaveLength(0);

    // 4. Now dispatching coder from `lead_sess` is allowed!
    const ownedCoder = await guard.run({
      phase: "tool.before",
      sessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        tasks: [{ agent: "coder", assignment: "Implement fix for #55" }],
      },
    });
    expect(ownedCoder.allow).toBe(true);

    // 5. Child subagent `child_coder` running `gh pr create --body "Closes #55"` is ALLOWED (inherits lead_sess ownership),
    //    whereas `stranger_sess` running `gh pr merge 77` is BLOCKED!
    const childPrCreate = await guard.run({
      phase: "tool.before",
      sessionId: "child_coder",
      cwd: "/tmp/acme-platform",
      toolName: "bash",
      args: {
        command: 'gh pr create --title "feat: retry queue" --body "Closes #55"',
      },
    });
    expect(childPrCreate.allow).toBe(true);

    const strangerPrMerge = await guard.run({
      phase: "tool.before",
      sessionId: "stranger_sess",
      cwd: "/tmp/acme-platform",
      toolName: "bash",
      args: {
        command: "gh pr merge 77 --squash",
      },
    });
    expect(strangerPrMerge.allow).toBe(false);
    // Sessions without a launch-time delivery target fall back to the repo policy target (`auto`),
    // so the merge gate check runs first and fails closed here (no change-gate service).
    expect(strangerPrMerge.ruleId).toBe("delivery-target.auto.no-service");

    // 6. Simulate expired budget (`since` 2 hours ago vs 60m budget) -> blocks until `[budget-override: ...]` is supplied
    const storedMap = env.kv.get("localClaims:acme/platform") as Record<
      string,
      Record<string, unknown>
    >;
    storedMap["55"] = {
      ...storedMap["55"],
      since: new Date(Date.now() - 2 * 3600_000).toISOString(),
    };
    env.kv.set("localClaims:acme/platform", storedMap);

    const overBudget = await guard.run({
      phase: "tool.before",
      sessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        tasks: [{ agent: "coder", assignment: "One more round on #55" }],
      },
    });
    expect(overBudget.allow).toBe(false);
    expect(overBudget.ruleId).toBe("claim-guard.budget-exceeded");

    const budgetOverridden = await guard.run({
      phase: "tool.before",
      sessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        tasks: [
          {
            agent: "coder",
            assignment:
              "Final lint fix on #55 [budget-override: 仅剩一处类型修复即可合入]",
          },
        ],
      },
    });
    expect(budgetOverridden.allow).toBe(true);

    // 7. Reset per-repo policy restores global defaults
    const resetRes = (await env.getCmd("github.policy.reset").handler({})) as {
      ok: boolean;
      overriddenKeys: string[];
      policy: { enforceClaimGuard: boolean };
    };
    expect(resetRes.ok).toBe(true);
    expect(resetRes.overriddenKeys).toEqual([]);
    expect(resetRes.policy.enforceClaimGuard).toBe(false);
  });

  it("skips unclaimed closed issue references in task payload while still blocking unclaimed open issues", async () => {
    let issue878FetchCount = 0;
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/platform/issues/878")) {
        issue878FetchCount += 1;
        return new Response(JSON.stringify({ number: 878, state: "closed" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/repos/acme/platform/issues/55")) {
        return new Response(JSON.stringify({ number: 55, state: "open" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const env = setupMockPluginEnv({ fetchImpl: mockFetch });
    await env.kernel.reconcile();
    await env.getCmd("github.policy.set").handler({ enforceClaimGuard: true });

    env.liveSessions.set("lead_sess", {
      id: "lead_sess",
      cwd: "/tmp/acme-platform",
      projectCwd: "/tmp/acme-platform",
      status: "running",
    });

    const guard = env.getGuardHook();

    // Closed issue #878 referenced in chore/coder task payload -> allowed!
    const closedVerdict1 = await guard.run({
      phase: "tool.before",
      sessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        tasks: [{ agent: "chore", assignment: "回写说明：每页 12 个为 #878 定案" }],
      },
    });
    expect(closedVerdict1.allow).toBe(true);
    expect(issue878FetchCount).toBe(1);

    // Second dispatch referencing #878 hits the issueStateCache (no extra fetch).
    const closedVerdict2 = await guard.run({
      phase: "tool.before",
      sessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        tasks: [{ agent: "coder", assignment: "参考 #878 的分页常量" }],
      },
    });
    expect(closedVerdict2.allow).toBe(true);
    expect(issue878FetchCount).toBe(1);

    // Open unclaimed issue #55 referenced in coder dispatch -> still blocked!
    const openVerdict = await guard.run({
      phase: "tool.before",
      sessionId: "lead_sess",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        tasks: [{ agent: "coder", assignment: "Implement fix for #55" }],
      },
    });
    expect(openVerdict.allow).toBe(false);
    expect(openVerdict.ruleId).toBe("claim-guard.unclaimed");
  });

  it("allows referencing a closed issue whose stale lock is held by another session", async () => {
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      const m = /\/repos\/acme\/platform\/issues\/(878|55)$/.exec(url);
      if (m) {
        const number = Number(m[1]);
        return new Response(
          JSON.stringify({ number, state: number === 878 ? "closed" : "open" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const env = setupMockPluginEnv({ fetchImpl: mockFetch });
    await env.kernel.reconcile();
    await env.getCmd("github.policy.set").handler({ enforceClaimGuard: true });
    for (const id of ["lead_sess", "other_sess"]) {
      env.liveSessions.set(id, {
        id,
        cwd: "/tmp/acme-platform",
        projectCwd: "/tmp/acme-platform",
        status: "running",
      });
    }
    for (const number of [878, 55]) {
      const res = (await env.getCmd("github.claim.acquire").handler({
        number,
        session: "other_sess",
      })) as { ok: boolean };
      expect(res.ok).toBe(true);
    }

    const guard = env.getGuardHook();
    const dispatch = (assignment: string) =>
      guard.run({
        phase: "tool.before",
        sessionId: "lead_sess",
        cwd: "/tmp/acme-platform",
        toolName: "task",
        args: { tasks: [{ agent: "chore", assignment }] },
      });

    expect((await dispatch("落盘草稿，参考已关闭的 #878")).allow).toBe(true);
    const openForeign = await dispatch("落盘草稿，参考进行中的 #55");
    expect(openForeign.allow).toBe(false);
    expect(openForeign.ruleId).toBe("claim-guard.foreign-owner");
  });

  it("adaptive startClaimPolicy claims before work even when the issue-to-work skill exists", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-gh-adaptive-"));
    const plainRepo = path.join(tmpBase, "plain-repo");
    const skillRepo = path.join(tmpBase, "skill-repo");
    fs.mkdirSync(plainRepo, { recursive: true });
    fs.mkdirSync(
      path.join(skillRepo, ".claude", "skills", "issue-to-work"),
      { recursive: true },
    );
    fs.writeFileSync(
      path.join(skillRepo, ".claude", "skills", "issue-to-work", "SKILL.md"),
      "# Issue to Work\n",
    );

    try {
      const mockFetch = (async () =>
        Response.json([
          {
            number: 81,
            title: "Plain repo task",
            body: "",
            state: "open",
            html_url: "https://github.com/acme/platform/issues/81",
            updated_at: "2026-12-05T03:00:00Z",
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [],
          },
          {
            number: 82,
            title: "Tracking epic in workflow repo",
            body: "",
            state: "open",
            html_url: "https://github.com/acme/platform/issues/82",
            updated_at: "2026-12-05T03:00:00Z",
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [],
          },
          {
            number: 83,
            title: "Foreign-claimed issue in workflow repo",
            body: "",
            state: "open",
            html_url: "https://github.com/acme/platform/issues/83",
            updated_at: "2026-12-05T03:00:00Z",
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [],
          },
        ])) as unknown as typeof fetch;

      const env = setupMockPluginEnv({ fetchImpl: mockFetch });
      await env.kernel.reconcile();
      await env.getCmd("github.sync").handler({});

      // 1. Plain repo -> adaptive acquires #81 before the session starts
      const plainStart = (await env.getCmd("github.start").handler({
        number: 81,
        cwd: plainRepo,
      })) as { ok: boolean };
      expect(plainStart.ok).toBe(true);
      const claim81 = (await env.getCmd("github.claim.status").handler({
        number: 81,
      })) as { claimed: boolean };
      expect(claim81.claimed).toBe(true);

      // 2. Workflow repo with `.claude/skills/issue-to-work/SKILL.md` no longer degrades to
      //    check-only: claim-before-work is mandatory so two tools never start the same issue.
      const skillStart = (await env.getCmd("github.start").handler({
        number: 82,
        cwd: skillRepo,
      })) as { ok: boolean };
      expect(skillStart.ok).toBe(true);
      const claim82 = (await env.getCmd("github.claim.status").handler({
        number: 82,
      })) as { claimed: boolean };
      expect(claim82.claimed).toBe(true);

      await env.getCmd("github.done").handler({ number: 82 });
      const claim82AfterDone = (await env.getCmd("github.claim.status").handler({
        number: 82,
      })) as { claimed: boolean };
      expect(claim82AfterDone.claimed).toBe(false);

      // 3. Starting #83 is blocked while another active session holds it
      await env.getCmd("github.claim.acquire").handler({
        number: 83,
        session: "other_host_sess",
      });
      const conflictStart = (await env.getCmd("github.start").handler({
        number: 83,
        cwd: skillRepo,
      })) as { ok: boolean; message: string };
      expect(conflictStart.ok).toBe(false);
      expect(conflictStart.message).toContain("other_host_sess");
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("bridges remote claim tokens bidirectionally via <git-common-dir>/issue-claims/<session>/<issue>", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-gh-bridge-"));
    const mainRepo = path.join(tmpBase, "main");
    const wtIssue = path.join(tmpBase, "wt-issue-91");
    fs.mkdirSync(mainRepo, { recursive: true });

    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo });
      execFileSync("git", ["config", "user.email", "dev@acme.test"], {
        cwd: mainRepo,
      });
      execFileSync("git", ["config", "user.name", "Dev"], { cwd: mainRepo });
      execFileSync(
        "git",
        ["remote", "add", "origin", "https://github.com/acme/platform.git"],
        { cwd: mainRepo },
      );
      fs.writeFileSync(path.join(mainRepo, "README.md"), "# Platform\n");
      execFileSync("git", ["add", "."], { cwd: mainRepo });
      execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo });
      execFileSync("git", ["worktree", "add", "-b", "issue-91", wtIssue, "main"], {
        cwd: mainRepo,
      });

      const gitCommonDir = execFileSync(
        "git",
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        { cwd: wtIssue, encoding: "utf8" },
      ).trim();
      const claimsDir = path.join(gitCommonDir, "issue-claims");

      const commits = new Map<string, string>();
      const refs = new Map<string, string>();
      let seq = 0;

      const mockFetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.pathname === "/repos/acme/platform" && method === "GET") {
          return Response.json({
            node_id: "R_bridge_1",
            default_branch: "main",
          });
        }
        if (url.pathname === "/repos/acme/platform/commits/main") {
          return Response.json({
            sha: "base_sha",
            commit: { tree: { sha: "tree_sha_bridge" } },
          });
        }
        if (url.pathname === "/repos/acme/platform/pulls") {
          return Response.json([]);
        }
        if (url.pathname === "/repos/acme/platform/issues/91") {
          return Response.json({ number: 91, state: "open", labels: [] });
        }
        if (
          url.pathname === "/repos/acme/platform/git/commits" &&
          method === "POST"
        ) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            message: string;
          };
          const sha = `commit_bridge_${++seq}`;
          commits.set(sha, body.message);
          return Response.json({ sha }, { status: 201 });
        }
        if (url.pathname.startsWith("/repos/acme/platform/git/commits/")) {
          const sha = url.pathname.split("/").pop()!;
          const msg = commits.get(sha);
          if (!msg) return new Response("Not Found", { status: 404 });
          return Response.json({ sha, message: msg });
        }
        if (
          url.pathname === "/repos/acme/platform/git/refs" &&
          method === "POST"
        ) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            ref: string;
            sha: string;
          };
          const shortRef = body.ref.replace(/^refs\//, "");
          if (refs.has(shortRef)) {
            return Response.json(
              { message: "Reference already exists" },
              { status: 422 },
            );
          }
          refs.set(shortRef, body.sha);
          return Response.json(
            { ref: body.ref, object: { type: "commit", sha: body.sha } },
            { status: 201 },
          );
        }
        if (url.pathname.startsWith("/repos/acme/platform/git/ref/")) {
          const shortRef = url.pathname.slice(
            "/repos/acme/platform/git/ref/".length,
          );
          const sha = refs.get(shortRef);
          if (!sha) return new Response("Not Found", { status: 404 });
          return Response.json({
            ref: `refs/${shortRef}`,
            object: { type: "commit", sha },
          });
        }
        if (
          url.pathname.startsWith("/repos/acme/platform/git/refs/") &&
          method === "DELETE"
        ) {
          const shortRef = url.pathname.slice(
            "/repos/acme/platform/git/refs/".length,
          );
          refs.delete(shortRef);
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/graphql" && method === "POST") {
          const payload = JSON.parse(String(init?.body ?? "{}")) as {
            query: string;
            variables: Record<string, string>;
          };
          if (payload.query.includes("blockedBy")) {
            return Response.json({
              data: { repository: { issue: { blockedBy: { nodes: [] } } } },
            });
          }
          if (payload.query.includes("updateRefs")) {
            const shortRef = payload.variables.name!.replace(/^refs\//, "");
            if (refs.get(shortRef) !== payload.variables.before) {
              return Response.json({
                errors: [{ message: "Before OID mismatch" }],
              });
            }
            refs.set(shortRef, payload.variables.after!);
            return Response.json({
              data: { updateRefs: { clientMutationId: "ok" } },
            });
          }
        }
        return new Response("Unhandled", { status: 500 });
      }) as unknown as typeof fetch;

      const env = setupMockPluginEnv({
        pluginConfig: { claimMode: "remote" },
        fetchImpl: mockFetch,
        defaultWorkspace: mainRepo,
      });
      await env.kernel.reconcile();

      // 1. Mira acquires #91 inside worktree `wtIssue` -> writes shared token into `<git-common-dir>/issue-claims/mira_sess_1/91`
      const acqRes = await env.getTools().callTool(
        {
          id: "tc_b1",
          name: GITHUB_CLAIM_TOOL_DEFINITION.name,
          arguments: {
            action: "acquire",
            issueNumber: 91,
            paths: "src/api",
            cwd: wtIssue,
          },
        },
        { cwd: wtIssue, metadata: { sessionId: "mira_sess_1" } },
      );
      expect(acqRes.isError).toBeUndefined();
      const miraTokenFile = path.join(
        claimsDir,
        "acme__platform",
        "mira_sess_1",
        "91",
      );
      expect(fs.existsSync(miraTokenFile)).toBe(true);
      const writtenToken = fs.readFileSync(miraTokenFile, "utf8").trim();
      expect(writtenToken).toContain("mira@");

      // Release cleans up `<git-common-dir>/issue-claims/mira_sess_1/91`
      await env.getTools().callTool(
        {
          id: "tc_b2",
          name: GITHUB_CLAIM_TOOL_DEFINITION.name,
          arguments: { action: "release", issueNumber: 91, cwd: wtIssue },
        },
        { cwd: wtIssue, metadata: { sessionId: "mira_sess_1" } },
      );
      expect(fs.existsSync(miraTokenFile)).toBe(false);

      // 2. Simulate external script (`claim.sh`) having acquired #91 on the same machine under session `ext_cli_sess`
      const extOwnerToken = "cli@workstation:deadbeef";
      commits.set(
        "commit_ext_1",
        `owner=${extOwnerToken}\nsession=ext_cli_sess\nworktree=${mainRepo}\nat=2026-12-05T03:10:00Z\nsince=2026-12-05T03:10:00Z\n`,
      );
      refs.set("claims/issue-91", "commit_ext_1");
      const extSessionDir = path.join(claimsDir, "ext_cli_sess");
      fs.mkdirSync(extSessionDir, { recursive: true });
      fs.writeFileSync(path.join(extSessionDir, "91"), `${extOwnerToken}\n`);

      // Mira session `mira_sess_2` hands over #91 WITHOUT `force: true` by reading the bridged token from `<git-common-dir>/issue-claims/ext_cli_sess/91`!
      const handoverRes = await env.getTools().callTool(
        {
          id: "tc_b3",
          name: GITHUB_CLAIM_TOOL_DEFINITION.name,
          arguments: {
            action: "handover",
            issueNumber: 91,
            worktree: wtIssue,
            cwd: wtIssue,
          },
        },
        { cwd: wtIssue, metadata: { sessionId: "mira_sess_2" } },
      );
      expect(handoverRes.isError).toBeUndefined();
      // Old external session token removed, new Mira session token written!
      expect(fs.existsSync(path.join(extSessionDir, "91"))).toBe(false);
      expect(
        fs.existsSync(
          path.join(claimsDir, "acme__platform", "mira_sess_2", "91"),
        ),
      ).toBe(
        true,
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});

describe("start-time auto handover respects prior claim session liveness", () => {
  const issue42Fetch = (async () =>
    Response.json([
      {
        number: 42,
        title: "Unify payment webhook idempotency",
        body: "",
        state: "open",
        html_url: "https://github.com/acme/platform/issues/42",
        updated_at: "2026-12-05T02:00:00Z",
        user: { login: "alice" },
        author_association: "MEMBER",
        labels: [],
      },
    ])) as unknown as typeof fetch;

  const LONG_AGO = Date.now() - 2 * ACTIVE_PRIOR_SESSION_GRACE_MS;

  /** First start binds #42 to sess_1; the caller then shapes sess_1's liveness. */
  async function startWithPriorSession(
    shape: Partial<{
      status: "idle" | "running" | "error" | "disposed";
      archived: boolean;
      lastActiveAt: number;
      activity: { state?: string };
      outcome: { state?: string };
      waitingAgentNames: string[];
    }>,
    options?: { startWorktreePath?: string },
  ) {
    const env = setupMockPluginEnv({
      fetchImpl: issue42Fetch,
      ...(options?.startWorktreePath
        ? { startWorktreePath: options.startWorktreePath }
        : {}),
    });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    const first = (await env.getCmd("github.start").handler({ number: 42 })) as {
      ok: boolean;
      data?: { sessionId: string };
    };
    expect(first.ok).toBe(true);
    const prior = env.liveSessions.get(first.data!.sessionId)!;
    Object.assign(prior, shape);
    return { env, priorId: prior.id };
  }

  it("predicate follows the documented liveness order", () => {
    const now = 1_000_000_000;
    const base = { id: "s", cwd: "/r", status: "idle" as const };
    expect(isPriorClaimSessionActive(undefined, now)).toEqual({
      active: false,
      reason: "Session no longer exists",
    });
    expect(isPriorClaimSessionActive({ ...base, status: "disposed" }, now).active).toBe(false);
    expect(
      isPriorClaimSessionActive({ ...base, status: "running", archived: true }, now),
    ).toEqual({ active: false, reason: "Archived" });
    expect(isPriorClaimSessionActive({ ...base, status: "running" }, now)).toEqual({
      active: true,
      reason: "Still running",
    });
    expect(
      isPriorClaimSessionActive({ ...base, activity: { state: "waiting_agents" } }, now),
    ).toEqual({ active: true, reason: "Waiting for subagents" });
    expect(
      isPriorClaimSessionActive({ ...base, waitingAgentNames: ["qa"] }, now),
    ).toEqual({ active: true, reason: "Has active subagents" });
    expect(
      isPriorClaimSessionActive({ ...base, outcome: { state: "needs_user" } }, now),
    ).toEqual({ active: true, reason: "Not wrapped up yet" });
    expect(
      isPriorClaimSessionActive(
        { ...base, outcome: { state: "can_close" }, lastActiveAt: now - 60_000 },
        now,
      ),
    ).toEqual({ active: true, reason: "Recently active" });
    expect(
      isPriorClaimSessionActive(
        {
          ...base,
          outcome: { state: "done" },
          lastActiveAt: now - ACTIVE_PRIOR_SESSION_GRACE_MS,
        },
        now,
      ).active,
    ).toBe(false);
  });

  it("a) skips start when the prior claim session is still running", async () => {
    const { env, priorId } = await startWithPriorSession({ status: "running" });
    const res = (await env.getCmd("github.start").handler({ number: 42 })) as Record<
      string,
      unknown
    >;
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(true);
    expect(res.skipReason).toBe("claim_conflict");
    expect(res.existingSessionId).toBe(priorId);
    expect(res.sessionId).toBeUndefined();
    expect(res.navigate).toBeUndefined();
    expect(res.data).toBeUndefined();
    expect(String(res.message)).toContain("being worked on");
    expect(String(res.message)).toContain("Still running");
    expect(String(res.message)).toContain("--force-claim");
    expect(env.startedSessions).toHaveLength(1);
    const status = (await env.getCmd("github.claim.status").handler({ number: 42 })) as {
      claim?: { sessionId: string };
    };
    expect(status.claim?.sessionId).toBe(priorId);
  });

  it("b) auto hands over when the prior session is idle, done and long inactive", async () => {
    const { env } = await startWithPriorSession({
      status: "idle",
      outcome: { state: "done" },
      lastActiveAt: LONG_AGO,
    });
    const res = (await env.getCmd("github.start").handler({ number: 42 })) as {
      ok: boolean;
      data?: { sessionId: string };
    };
    expect(res.ok).toBe(true);
    expect(env.startedSessions).toHaveLength(2);
    const status = (await env.getCmd("github.claim.status").handler({ number: 42 })) as {
      claim?: { sessionId: string };
    };
    expect(status.claim?.sessionId).toBe(res.data!.sessionId);
  });

  it("c) auto hands over when the prior session is archived", async () => {
    const { env } = await startWithPriorSession({
      status: "idle",
      archived: true,
      outcome: { state: "needs_user" },
      lastActiveAt: Date.now(),
    });
    const res = (await env.getCmd("github.start").handler({ number: 42 })) as {
      ok: boolean;
    };
    expect(res.ok).toBe(true);
    expect(env.startedSessions).toHaveLength(2);
  });

  it("d) skips start when the prior idle session still needs the user", async () => {
    const { env } = await startWithPriorSession({
      status: "idle",
      outcome: { state: "needs_user" },
      lastActiveAt: LONG_AGO,
    });
    const res = (await env.getCmd("github.start").handler({ number: 42 })) as Record<
      string,
      unknown
    >;
    expect(res.ok).toBe(false);
    expect(res.skipReason).toBe("claim_conflict");
    expect(String(res.message)).toContain("Not wrapped up yet");
    expect(env.startedSessions).toHaveLength(1);
  });

  it("e) forceClaim takes over an active prior session with force: true", async () => {
    const { env } = await startWithPriorSession({ status: "running" });
    const spy = vi.spyOn(GithubClaimEngine.prototype, "acquireClaim");
    try {
      const res = (await env.getCmd("github.start").handler({
        number: 42,
        forceClaim: true,
      })) as { ok: boolean };
      expect(res.ok).toBe(true);
      expect(env.startedSessions).toHaveLength(2);
      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls[0]![0].force).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("team-session batch start lists still-working issues as conflicts and starts nothing", async () => {
    const { env, priorId } = await startWithPriorSession({
      status: "idle",
      activity: { state: "waiting_agents" },
      lastActiveAt: LONG_AGO,
    });
    const res = (await env.getCmd("github.start-batch").handler({
      numbers: "42",
      mode: "team-session",
    })) as Record<string, unknown>;
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(true);
    expect(res.skipReason).toBe("claim_conflict");
    expect(res.existingSessionIds).toEqual([priorId]);
    expect(res.navigate).toBeUndefined();
    expect(String(res.message)).toContain("#42");
    expect(String(res.message)).toContain("Waiting for subagents");
    expect(env.startedSessions).toHaveLength(1);
  });

  it("team-session batch start does NOT mark skipped when conflicts mix active holders with non-active failures", async () => {
    const twoIssuesFetch = (async () =>
      Response.json([
        {
          number: 42,
          title: "Unify payment webhook idempotency",
          body: "",
          state: "open",
          html_url: "https://github.com/acme/platform/issues/42",
          updated_at: "2026-12-05T02:00:00Z",
          user: { login: "alice" },
          author_association: "MEMBER",
          labels: [],
        },
        {
          number: 43,
          title: "Secondary issue held by someone else",
          body: "",
          state: "open",
          html_url: "https://github.com/acme/platform/issues/43",
          updated_at: "2026-12-05T02:00:00Z",
          user: { login: "alice" },
          author_association: "MEMBER",
          labels: [],
        },
      ])) as unknown as typeof fetch;

    const env = setupMockPluginEnv({ fetchImpl: twoIssuesFetch });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    const first = (await env.getCmd("github.start").handler({ number: 42 })) as {
      ok: boolean;
      data?: { sessionId: string };
    };
    expect(first.ok).toBe(true);
    const prior = env.liveSessions.get(first.data!.sessionId)!;
    Object.assign(prior, { status: "running" as const });

    const origGetClaim = GithubClaimEngine.prototype.getClaim;
    const spy = vi
      .spyOn(GithubClaimEngine.prototype, "getClaim")
      .mockImplementation(async function (this: GithubClaimEngine, repo, num, policy, opts) {
        if (num === 43) {
          return { ok: false, claim: null, error: "network timeout" };
        }
        return origGetClaim.call(this, repo, num, policy, opts);
      });

    try {
      const res = (await env.getCmd("github.start-batch").handler({
        numbers: "42,43",
        mode: "team-session",
      })) as Record<string, unknown>;
      expect(res.ok).toBe(false);
      expect(res.tone).toBe("warning");
      expect(res.skipped).toBeUndefined();
      expect(res.skipReason).toBeUndefined();
      expect(res.existingSessionIds).toBeUndefined();
      expect(String(res.message)).toContain("#42");
      expect(String(res.message)).toContain("#43");
      expect(String(res.message)).toContain("claim query failed");
      expect(String(res.message)).not.toContain("Skipped starting");
      expect(env.startedSessions).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("f) worktree start records the repo root without a planned branch until the worktree is bound", async () => {
    const { env } = await startWithPriorSession({});
    const status = (await env.getCmd("github.claim.status").handler({ number: 42 })) as {
      claim?: { worktree?: string; branch?: string };
    };
    expect(env.startedSessions[0]!.worktree).toBe(true);
    expect(status.claim?.worktree).toBe("/tmp/acme-platform");
    expect(status.claim?.branch).toBeUndefined();
  });

  it("f) worktree start records the session-bound worktree path and branch when available", async () => {
    const { env } = await startWithPriorSession(
      {},
      { startWorktreePath: "/tmp/acme-worktrees/issue-42" },
    );
    const status = (await env.getCmd("github.claim.status").handler({ number: 42 })) as {
      claim?: { worktree?: string; branch?: string };
    };
    expect(status.claim?.worktree).toBe("/tmp/acme-worktrees/issue-42");
    expect(status.claim?.branch).toBe("issue-42");
  });
});

describe("shared claim leases, start gating, and collision pause", () => {
  const MINUTE = 60_000;

  function issueJson(
    number: number,
    labels: string[] = [],
    authorAssociation = "MEMBER",
    login = "alice",
  ) {
    return {
      number,
      title: `Issue ${number}`,
      body: "",
      state: "open",
      html_url: `https://github.com/acme/platform/issues/${number}`,
      updated_at: "2026-12-05T02:00:00Z",
      user: { login },
      author_association: authorAssociation,
      labels: labels.map((name) => ({ name })),
    };
  }

  /** Minimal GitHub mock: issue list, open PRs, and git-ref claim storage with CAS. */
  function makeGithubMock(opts: {
    issues: Array<{ number: number; labels: Array<{ name: string }> }>;
    pulls?: Array<Record<string, unknown>>;
    /** Native sub-issue progress per issue number (absent → no sub-issues). */
    subIssues?: Record<number, { total: number; completed: number }>;
  }) {
    const refs = new Map<string, string>();
    const commits = new Map<string, string>();
    let seq = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const base = "/repos/acme/platform";
      const body = () => JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (pathname === base && method === "GET") {
        return Response.json({ default_branch: "dev", node_id: "R_acme" });
      }
      if (pathname === `${base}/commits/dev`) {
        return Response.json({ sha: "base_sha", commit: { tree: { sha: "tree_sha" } } });
      }
      if (pathname === `${base}/issues` && method === "GET") {
        return Response.json(opts.issues);
      }
      if (pathname === `${base}/pulls` && method === "GET") {
        return Response.json(opts.pulls ?? []);
      }
      const issueMatch = new RegExp(`^${base}/issues/(\\d+)$`).exec(pathname);
      if (issueMatch) {
        const found = opts.issues.find((i) => i.number === Number(issueMatch[1]));
        return Response.json(found ?? { number: Number(issueMatch[1]), state: "open", labels: [] });
      }
      if (pathname === `${base}/git/commits` && method === "POST") {
        const sha = `sha_${++seq}`;
        commits.set(sha, String(body().message));
        return new Response(JSON.stringify({ sha }), { status: 201 });
      }
      const commitMatch = new RegExp(`^${base}/git/commits/([^/]+)$`).exec(pathname);
      if (commitMatch && method === "GET") {
        const msg = commits.get(commitMatch[1]!);
        return msg === undefined
          ? new Response("Not Found", { status: 404 })
          : Response.json({ sha: commitMatch[1], message: msg });
      }
      if (pathname === `${base}/git/refs` && method === "POST") {
        const b = body() as { ref: string; sha: string };
        if (refs.has(b.ref)) {
          return new Response(JSON.stringify({ message: "Reference already exists" }), {
            status: 422,
          });
        }
        refs.set(b.ref, b.sha);
        return new Response(JSON.stringify({ ref: b.ref, object: { type: "commit", sha: b.sha } }), {
          status: 201,
        });
      }
      if (pathname.startsWith(`${base}/git/matching-refs/`)) {
        const prefix = `refs/${pathname.slice(`${base}/git/matching-refs/`.length)}`;
        return Response.json(
          [...refs.entries()]
            .filter(([r]) => r.startsWith(prefix))
            .map(([ref, sha]) => ({ ref, object: { type: "commit", sha } })),
        );
      }
      if (pathname.startsWith(`${base}/git/ref/`)) {
        const ref = `refs/${pathname.slice(`${base}/git/ref/`.length)}`;
        const sha = refs.get(ref);
        return sha
          ? Response.json({ ref, object: { type: "commit", sha } })
          : new Response("Not Found", { status: 404 });
      }
      if (pathname.startsWith(`${base}/git/refs/`) && method === "DELETE") {
        refs.delete(`refs/${pathname.slice(`${base}/git/refs/`.length)}`);
        return new Response(null, { status: 204 });
      }
      if (pathname === "/graphql" && method === "POST") {
        const b = body() as { query: string; variables: Record<string, unknown> };
        if (b.query.includes("blockedBy")) {
          return Response.json({
            data: { repository: { issue: { blockedBy: { nodes: [] } } } },
          });
        }
        if (b.query.includes("subIssuesSummary") && b.variables.number === undefined) {
          const repository = Object.fromEntries(
            [...b.query.matchAll(/(i\d+): issue\(number: (\d+)\)/g)].map(([, alias, n]) => [
              alias,
              { subIssuesSummary: opts.subIssues?.[Number(n)] ?? { total: 0, completed: 0 } },
            ]),
          );
          return Response.json({ data: { repository } });
        }
        if (b.query.includes("subIssuesSummary")) {
          const summary = opts.subIssues?.[Number(b.variables.number)] ?? { total: 0, completed: 0 };
          return Response.json({
            data: { repository: { issue: { subIssuesSummary: summary } } },
          });
        }
        if (b.query.includes("updateRefs")) {
          const name = String(b.variables.name);
          if (refs.get(name) !== String(b.variables.before)) {
            return Response.json({ errors: [{ message: "stale beforeOid" }] });
          }
          refs.set(name, String(b.variables.after));
          return Response.json({ data: { updateRefs: { clientMutationId: "ok" } } });
        }
      }
      return new Response(`Unhandled mock URL: ${pathname}`, { status: 404 });
    }) as typeof fetch;
    return { fetchImpl, refs };
  }

  async function remoteEnv() {
    const gh = makeGithubMock({ issues: [issueJson(51)] });
    const env = setupMockPluginEnv({
      fetchImpl: gh.fetchImpl,
      pluginConfig: { claimMode: "remote" },
    });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    return { env, gh };
  }

  type ClaimRes = {
    ok: boolean;
    code?: string;
    claim?: { sessionId: string; ownerToken: string; expiresAt?: string; tool?: string; host?: string; takeoverFrom?: string };
    conflictHolder?: { sessionId: string; expiresAt?: string };
    takenOverFrom?: { sessionId: string };
  };

  it("remote claim: a second holder is rejected with the first holder's lease identity", async () => {
    const { env, gh } = await remoteEnv();
    const first = (await env.getCmd("github.claim.acquire").handler({
      number: 51,
      session: "sess_alpha",
    })) as ClaimRes;
    expect(first.ok).toBe(true);
    expect(gh.refs.has("refs/claims/issue-51")).toBe(true);
    expect(first.claim?.tool).toBe("mira");
    expect(first.claim?.host).toBeTruthy();
    expect(Date.parse(first.claim!.expiresAt!)).toBeGreaterThan(Date.now() + 59 * MINUTE);

    const second = (await env.getCmd("github.claim.acquire").handler({
      number: 51,
      session: "sess_beta",
    })) as ClaimRes;
    expect(second.ok).toBe(false);
    expect(second.code).toBe("ALREADY_CLAIMED");
    expect(second.conflictHolder?.sessionId).toBe("sess_alpha");
  });

  it("remote claim: an expired lease is never grabbed implicitly, only by explicit takeover", async () => {
    const { env } = await remoteEnv();
    const realNow = Date.now();
    const first = (await env.getCmd("github.claim.acquire").handler({
      number: 51,
      session: "sess_alpha",
    })) as ClaimRes;
    expect(first.ok).toBe(true);

    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61 * MINUTE);
    try {
      const implicit = (await env.getCmd("github.claim.acquire").handler({
        number: 51,
        session: "sess_beta",
      })) as ClaimRes;
      expect(implicit.ok).toBe(false);
      expect(implicit.code).toBe("LEASE_EXPIRED");

      const taken = (await env.getCmd("github.claim.acquire").handler({
        number: 51,
        session: "sess_beta",
        takeover: true,
      })) as ClaimRes;
      expect(taken.ok).toBe(true);
      expect(taken.claim?.sessionId).toBe("sess_beta");
      expect(taken.takenOverFrom?.sessionId).toBe("sess_alpha");
      expect(taken.claim?.takeoverFrom).toBe(`${first.claim!.ownerToken}@sess_alpha`);
      expect(env.notices.some((n) => n.title === "Claim lease taken over")).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("remote claim: renewal is a no-op while the lease is fresh and extends it past half-life without changing the owner", async () => {
    const gh = makeGithubMock({ issues: [issueJson(51)] });
    const engine = new GithubClaimEngine({
      fetchImpl: gh.fetchImpl,
      getApiBaseUrl: () => "https://api.github.com",
      buildHeaders: () => ({}),
      storage: (() => {
        const kv = new Map<string, unknown>();
        return {
          async get<T>(k: string) {
            return kv.get(k) as T | undefined;
          },
          async set<T>(k: string, v: T) {
            kv.set(k, v);
          },
        };
      })(),
    });
    const repo = { owner: "acme", repo: "platform", slug: "acme/platform" };
    const policy = synthesizeWorkflowPolicy({
      claimMode: "remote",
      claimRefPrefix: "claims/issue-",
      claimLeaseMinutes: 60,
      autoClaimOnStart: true,
      maxActiveClaimsPerSession: 3,
      claimBudgetMinutes: 0,
      enforceClaimGuard: false,
      checkBlockedDependencies: false,
      blockingLabels: "",
      overlapBaseBranch: "",
      syncStatusLabels: false,
      statusLabelMap: "",
    }).policy;

    const realNow = Date.now();
    const acq = await engine.acquireClaim({ repo, issueNumber: 51, sessionId: "sess_alpha", policy });
    expect(acq.ok).toBe(true);

    const fresh = await engine.renewClaim({ repo, issueNumber: 51, sessionId: "sess_alpha", policy });
    expect(fresh.ok).toBe(true);
    expect(fresh.renewed).toBe(false);

    const foreign = await engine.renewClaim({ repo, issueNumber: 51, sessionId: "sess_beta", policy });
    expect(foreign.ok).toBe(false);
    expect(foreign.code).toBe("NOT_OWNER");

    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 31 * MINUTE);
    try {
      const renewed = await engine.renewClaim({ repo, issueNumber: 51, sessionId: "sess_alpha", policy });
      expect(renewed.ok).toBe(true);
      expect(renewed.renewed).toBe(true);
      expect(renewed.claim?.ownerToken).toBe(acq.claim?.ownerToken);
      expect(Date.parse(renewed.claim!.expiresAt!)).toBeGreaterThan(Date.parse(acq.claim!.expiresAt!));
    } finally {
      clock.mockRestore();
    }
  });

  it("remote claim list: re-listing after the TTL refetches refs but reuses immutable commit messages; a renewed lease is re-read", async () => {
    const gh = makeGithubMock({ issues: [issueJson(51), issueJson(52)] });
    const commitGets: string[] = [];
    const countingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      if ((init?.method ?? "GET") === "GET" && pathname.includes("/git/commits/")) {
        commitGets.push(pathname);
      }
      return gh.fetchImpl(input, init);
    }) as typeof fetch;
    const kv = new Map<string, unknown>();
    const engine = new GithubClaimEngine({
      fetchImpl: countingFetch,
      getApiBaseUrl: () => "https://api.github.com",
      buildHeaders: () => ({}),
      cacheTtlMs: 0,
      storage: {
        async get<T>(k: string) {
          return kv.get(k) as T | undefined;
        },
        async set<T>(k: string, v: T) {
          kv.set(k, v);
        },
      },
    });
    const repo = { owner: "acme", repo: "platform", slug: "acme/platform" };
    const policy = synthesizeWorkflowPolicy({
      claimMode: "remote",
      claimRefPrefix: "claims/issue-",
      claimLeaseMinutes: 60,
      autoClaimOnStart: true,
      maxActiveClaimsPerSession: 3,
      claimBudgetMinutes: 0,
      enforceClaimGuard: false,
      checkBlockedDependencies: false,
      blockingLabels: "",
      overlapBaseBranch: "",
      syncStatusLabels: false,
      statusLabelMap: "",
    }).policy;

    const realNow = Date.now();
    expect((await engine.acquireClaim({ repo, issueNumber: 51, sessionId: "sess_a", policy })).ok).toBe(true);
    expect((await engine.acquireClaim({ repo, issueNumber: 52, sessionId: "sess_b", policy })).ok).toBe(true);

    const first = await engine.listClaims(repo, policy);
    expect([...first.claims.keys()].sort()).toEqual([51, 52]);
    const afterFirst = commitGets.length;

    const second = await engine.listClaims(repo, policy);
    expect(second.claims.get(51)?.sessionId).toBe("sess_a");
    expect(second.claims.get(52)?.sessionId).toBe("sess_b");
    expect(commitGets.length).toBe(afterFirst);

    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 31 * MINUTE);
    try {
      const renewed = await engine.renewClaim({ repo, issueNumber: 51, sessionId: "sess_a", policy });
      expect(renewed.renewed).toBe(true);
      const third = await engine.listClaims(repo, policy);
      expect(third.claims.get(51)?.expiresAt).toBe(renewed.claim?.expiresAt);
    } finally {
      clock.mockRestore();
    }
  });

  it("start skips with `pending_review` when an external issue has not been reviewed yet", async () => {
    const gh = makeGithubMock({
      issues: [issueJson(51, ["bug"], "NONE", "stranger")],
    });
    const env = setupMockPluginEnv({ fetchImpl: gh.fetchImpl });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    const res = (await env.getCmd("github.start").handler({
      number: 51,
    })) as Record<string, unknown>;
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(true);
    expect(res.skipReason).toBe("pending_review");
    expect(env.startedSessions).toHaveLength(0);
  });

  it("start skips with `already_claimed` when another live session holds the claim", async () => {
    const gh = makeGithubMock({ issues: [issueJson(51)] });
    const env = setupMockPluginEnv({ fetchImpl: gh.fetchImpl });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    env.liveSessions.set("chat_foreign", {
      id: "chat_foreign",
      cwd: "/tmp/acme-platform",
      projectCwd: "/tmp/acme-platform",
      status: "running",
    });
    const held = (await env.getCmd("github.claim.acquire").handler({
      number: 51,
      session: "chat_foreign",
    })) as ClaimRes;
    expect(held.ok).toBe(true);
    const res = (await env.getCmd("github.start").handler({ number: 51 })) as Record<string, unknown>;
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(true);
    expect(res.skipReason).toBe("already_claimed");
    expect(env.startedSessions).toHaveLength(0);
  });

  it("start skips with `branch_or_pr_exists` when an open PR already references the issue", async () => {
    const gh = makeGithubMock({
      issues: [issueJson(51)],
      pulls: [
        {
          number: 77,
          title: "Shared claims (#51)",
          body: "",
          state: "open",
          html_url: "https://github.com/acme/platform/pull/77",
          head: { ref: "someone/else" },
        },
      ],
    });
    const env = setupMockPluginEnv({ fetchImpl: gh.fetchImpl });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    const res = (await env.getCmd("github.start").handler({ number: 51 })) as Record<string, unknown>;
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(true);
    expect(res.skipReason).toBe("branch_or_pr_exists");
    expect(String(res.message)).toContain("PR #77");
    expect(env.startedSessions).toHaveLength(0);
  });

  it("a running session bound to an issue held by another active session is paused with needs_user and notified", async () => {
    const gh = makeGithubMock({ issues: [issueJson(51)] });
    const env = setupMockPluginEnv({ fetchImpl: gh.fetchImpl });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    const first = (await env.getCmd("github.start").handler({ number: 51 })) as {
      ok: boolean;
      data?: { sessionId: string };
    };
    expect(first.ok).toBe(true);
    const loserId = first.data!.sessionId;
    // A second session forcibly takes the claim while the first keeps running.
    const second = (await env.getCmd("github.start").handler({
      number: 51,
      forceClaim: true,
    })) as { ok: boolean; data?: { sessionId: string } };
    expect(second.ok).toBe(true);
    const holderId = second.data!.sessionId;
    expect(holderId).not.toBe(loserId);

    env.emit("session.updated", env.liveSessions.get(loserId));
    await vi.waitFor(() => expect(env.abortedSessions).toContain(loserId));
    await vi.waitFor(() =>
      expect(env.outcomes).toContainEqual({
        sessionId: loserId,
        outcome: expect.objectContaining({ state: "needs_user" }),
      }),
    );
    expect(env.notices.find((n) => n.title === "Issue collision paused")).toMatchObject({
      alertKey: `claim-collision:${loserId}:acme/platform#51`,
      resolveOnSessionDone: true,
    });
    expect(env.abortedSessions).not.toContain(holderId);
  });

  it("does not pause a running session that handed its claim to the session it started", async () => {
    const gh = makeGithubMock({ issues: [issueJson(51)] });
    const env = setupMockPluginEnv({ fetchImpl: gh.fetchImpl });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});
    const start = async (extra: Record<string, unknown>) => {
      const res = (await env.getCmd("github.start").handler({ number: 51, ...extra })) as {
        ok: boolean;
        data?: { sessionId: string };
      };
      expect(res.ok).toBe(true);
      return res.data!.sessionId;
    };
    const reviewerId = await start({});
    const workerId = await start({ forceClaim: true, fromTriage: reviewerId });

    const reviewer = env.liveSessions.get(reviewerId);
    // The holder lookup is the last step before the synchronous pause decision.
    const lookup = vi.spyOn(env.liveSessions, "get");
    env.emit("session.updated", reviewer);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith(workerId));
    lookup.mockRestore();
    expect(env.abortedSessions).toEqual([]);
    expect(env.outcomes).toEqual([]);
    expect(env.notices.some((n) => n.title === "Issue collision paused")).toBe(false);

    // A third session seizing the claim is still a collision for the worker.
    await start({ forceClaim: true });
    env.emit("session.updated", env.liveSessions.get(workerId));
    await vi.waitFor(() => expect(env.abortedSessions).toEqual([workerId]));
  });

  describe("requiredCommentHeading", () => {
    async function commentEnv(
      comments:
        | { body: string; author_association: string; user?: { login: string } }[]
        | "unreadable",
      requiredCommentHeading = "Design notes",
    ) {
      const gh = makeGithubMock({ issues: [issueJson(51)] });
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/issues/51/comments")) {
          const end = Number(url.searchParams.get("page") ?? 1) * 100;
          return comments === "unreadable"
            ? new Response("error", { status: 500 })
            : Response.json(
                comments
                  .map((c, id) => ({
                    id,
                    user: { login: "alice" },
                    created_at: "2026-12-05T03:00:00Z",
                    ...c,
                  }))
                  .slice(end - 100, end),
              );
        }
        return gh.fetchImpl(input, init);
      }) as typeof fetch;
      const env = setupMockPluginEnv({ fetchImpl, pluginConfig: { requiredCommentHeading } });
      env.kernel.services.register("github.app", {
        async token() {
          return "ghs_app_token";
        },
        async botLogin() {
          return "demo-bot[bot]";
        },
      });
      await env.kernel.reconcile();
      await env.getCmd("github.sync").handler({});
      return env;
    }

    it.each([
      ["no comments", []],
      ["a mention outside a heading", [{ body: "See design notes", author_association: "OWNER" }]],
      ["an untrusted author", [{ body: "## Design notes", author_association: "NONE" }]],
    ])("refuses every start path with %s", async (_name, comments) => {
      const env = await commentEnv(comments);
      for (const [command, args] of [
        ["github.start", { number: 51 }],
        ["github.start-batch", {}],
        ["github.start-batch", { numbers: [51], mode: "team-session" }],
      ] as const) {
        const res = (await env.getCmd(command).handler(args)) as Record<string, unknown>;
        expect(res).toMatchObject({ ok: false, skipped: true, skipReason: "missing_required_comment" });
      }
      expect(env.startedSessions).toHaveLength(0);
    });

    it.each(["## 🔬 Design notes\n\nDone", "Intro\n### No design notes needed"])(
      "starts once a trusted author wrote %j",
      async (body) => {
        const env = await commentEnv([{ body, author_association: "OWNER" }]);
        const res = (await env.getCmd("github.start").handler({ number: 51 })) as { ok: boolean };
        expect(res.ok).toBe(true);
        expect(env.startedSessions).toHaveLength(1);
      },
    );

    it.each([
      ["demo-bot[bot]", true],
      ["other-bot[bot]", false],
    ])("counts comments by the project's own bot only (%s)", async (login, starts) => {
      const env = await commentEnv([
        { body: "## Design notes", author_association: "NONE", user: { login } },
      ]);
      await env.getCmd("github.start").handler({ number: 51 });
      expect(env.startedSessions).toHaveLength(starts ? 1 : 0);
    });

    it("finds the comment after the first 100", async () => {
      const env = await commentEnv([
        ...Array.from({ length: 100 }, () => ({ body: "Noted", author_association: "OWNER" })),
        { body: "## Design notes", author_association: "OWNER" },
      ]);
      await env.getCmd("github.start").handler({ number: 51 });
      expect(env.startedSessions).toHaveLength(1);
    });

    it("does not start, nor report the comment as missing, when comments cannot be read", async () => {
      const env = await commentEnv("unreadable");
      const res = await env.getCmd("github.start").handler({ number: 51 });
      expect(res).toMatchObject({ ok: false, skipped: true, skipReason: "not_ready" });
      expect(env.startedSessions).toHaveLength(0);
    });

    it("does not check comments unless a heading is set", async () => {
      const env = await commentEnv([], "");
      const res = (await env.getCmd("github.start").handler({ number: 51 })) as { ok: boolean };
      expect(res.ok).toBe(true);
    });
  });

  describe("parent issues with open native sub-issues", () => {
    async function parentEnv(
      subIssues: Record<number, { total: number; completed: number }>,
      pluginConfig?: Record<string, unknown>,
    ) {
      const gh = makeGithubMock({
        issues: [issueJson(51, ["mira:auto"]), issueJson(52, ["mira:auto"])],
        subIssues,
      });
      const env = setupMockPluginEnv({
        fetchImpl: gh.fetchImpl,
        ...(pluginConfig ? { pluginConfig } : {}),
      });
      await env.kernel.reconcile();
      await env.getCmd("github.sync").handler({});
      return env;
    }

    it("automation start skips a parent with `parent_issue` and the open sub-issue count", async () => {
      const env = await parentEnv({ 51: { total: 3, completed: 1 } });
      const res = (await env.getCmd("github.start").handler({
        number: 51,
        requireAutoLabel: true,
      })) as Record<string, unknown>;
      expect(res.ok).toBe(false);
      expect(res.skipped).toBe(true);
      expect(res.skipReason).toBe("parent_issue");
      expect(String(res.message)).toContain("#51 has 2 open sub-issue(s); it is a tracking parent");
      expect(env.startedSessions).toHaveLength(0);
    });

    it("batch auto-pick leaves parents out and skips when only parents remain", async () => {
      const mixed = await parentEnv({ 51: { total: 2, completed: 0 } });
      const picked = (await mixed.getCmd("github.start-batch").handler({})) as Record<string, unknown>;
      expect(picked.ok).toBe(true);
      expect(mixed.startedSessions).toHaveLength(1);
      expect(JSON.stringify(mixed.startedSessions)).toContain("#52");
      expect(JSON.stringify(mixed.startedSessions)).not.toContain("#51");

      const onlyParents = await parentEnv({
        51: { total: 2, completed: 0 },
        52: { total: 1, completed: 0 },
      });
      const res = (await onlyParents.getCmd("github.start-batch").handler({})) as Record<string, unknown>;
      expect(res.ok).toBe(false);
      expect(res.skipReason).toBe("parent_issue");
      expect(onlyParents.startedSessions).toHaveLength(0);
    });

    it("starts normally once every sub-issue is closed", async () => {
      const env = await parentEnv({ 51: { total: 3, completed: 3 } });
      const res = (await env.getCmd("github.start").handler({
        number: 51,
        requireAutoLabel: true,
      })) as Record<string, unknown>;
      expect(res.ok).toBe(true);
      expect(env.startedSessions).toHaveLength(1);
    });

    it("manual start is rejected by default and allowed with an explicit --ignore-parent reason", async () => {
      const env = await parentEnv({ 51: { total: 2, completed: 0 } });
      const rejected = (await env.getCmd("github.start").handler({ number: 51 })) as Record<string, unknown>;
      expect(rejected.ok).toBe(false);
      expect(rejected.skipReason).toBe("parent_issue");
      expect(String(rejected.message)).toContain("--ignore-parent");

      const allowed = (await env.getCmd("github.start").handler({
        number: 51,
        "ignore-parent": "总纲本身需要整理收尾",
      })) as Record<string, unknown>;
      expect(allowed.ok).toBe(true);
      expect(env.startedSessions).toHaveLength(1);
    });

    it("skipParentIssues=false turns the gate off", async () => {
      const env = await parentEnv({ 51: { total: 2, completed: 0 } }, { skipParentIssues: false });
      const res = (await env.getCmd("github.start").handler({
        number: 51,
        requireAutoLabel: true,
      })) as Record<string, unknown>;
      expect(res.ok).toBe(true);
    });
  });

  describe("live linked PR check during start gate (read-only)", () => {
    it("allows starting issue 1 when open dependency 2 has a newly merged PR without writing issue 2 or updating its stored PR state", async () => {
      const writesForIssue2: string[] = [];
      const baseGh = makeGithubMock({
        issues: [
          Object.assign(issueJson(1, []), { body: "Depends on #2" }),
          Object.assign(issueJson(2, []), { body: "" }),
        ],
      });
      const wrappedFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST" && url.endsWith("/graphql")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { query?: string; variables?: { number?: number } };
          if (parsed.query?.includes("blockedBy") && parsed.variables?.number === 1) {
            return Response.json({
              data: {
                repository: {
                  issue: {
                    body: "Depends on #2",
                    blockedBy: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        { number: 2, title: "Issue #2", state: "OPEN", stateReason: null },
                      ],
                    },
                  },
                },
              },
            });
          }
        }
        if (method === "GET" && url.includes("/pulls/20")) {
          return Response.json({
            number: 20,
            html_url: "https://github.com/acme/platform/pull/20",
            title: "Fix #2",
            state: "closed",
            merged_at: "2026-12-01T00:00:00Z",
          });
        }
        if (
          method !== "GET" &&
          method !== "HEAD" &&
          !url.endsWith("/graphql") &&
          (url.includes("/issues/2/") || url.includes("/issues/2") || url.includes("/issue-2"))
        ) {
          writesForIssue2.push(`${method} ${url}`);
        }
        return baseGh.fetchImpl(input, init);
      };

      const env = setupMockPluginEnv({
        fetchImpl: wrappedFetch,
        pluginConfig: {
          claimMode: "remote",
          checkBlockedDependencies: true,
        },
      });
      await env.kernel.reconcile();
      await env.getCmd("github.sync").handler({});

      // Seed stored linked PR 20 as open on issue 2.
      for (const [k, v] of env.kv.entries()) {
        if (Array.isArray(v) && v.some((item) => item && typeof item === "object" && (item as { number?: number }).number === 2)) {
          env.kv.set(
            k,
            v.map((item) =>
              item && typeof item === "object" && (item as { number?: number }).number === 2
                ? {
                    ...item,
                    pullRequest: {
                      number: 20,
                      url: "https://github.com/acme/platform/pull/20",
                      state: "open",
                      updatedAt: 1,
                    },
                  }
                : item,
            ),
          );
        }
      }

      const res = (await env.getCmd("github.start").handler({ number: 1 })) as Record<string, unknown>;
      expect(res.ok).toBe(true);
      expect(writesForIssue2).toEqual([]);

      let storedPrState: string | undefined;
      for (const v of env.kv.values()) {
        if (Array.isArray(v)) {
          const found = v.find(
            (item) => item && typeof item === "object" && (item as { number?: number }).number === 2,
          ) as { pullRequest?: { state?: string } } | undefined;
          if (found?.pullRequest) storedPrState = found.pullRequest.state;
        }
      }
      expect(storedPrState).toBe("open");
    });
  });
});
