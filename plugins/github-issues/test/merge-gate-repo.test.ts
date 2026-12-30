import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import { COMMAND_CONTRIBUTION_POINT, type CommandDefinition } from "@mira/ui-api";
import { ENCODING_GUARD_SERVICE, type EncodingGuardService } from "@mira/tool-api";
import {
  createGithubIssuesPlugin,
  detectGithubRepoFromCwdAsync,
  pickRepoCwdCandidate,
  redactRemoteUrl,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: readonly string[]): void {
  execFileSync("git", [...args], {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Mira Test",
      GIT_AUTHOR_EMAIL: "test@mira.local",
      GIT_COMMITTER_NAME: "Mira Test",
      GIT_COMMITTER_EMAIL: "test@mira.local",
    },
  });
}

function createRepoWithLinkedWorktree(originUrl: string): {
  readonly mainRepoDir: string;
  readonly worktreeDir: string;
} {
  const base = makeTempDir("mira-mg-repo-");
  const mainRepoDir = path.join(base, "main-repo");
  const worktreeDir = path.join(base, "wt-feature");
  fs.mkdirSync(mainRepoDir, { recursive: true });
  runGit(mainRepoDir, ["init", "-b", "main"]);
  runGit(mainRepoDir, ["remote", "add", "origin", originUrl]);
  fs.writeFileSync(path.join(mainRepoDir, "README.md"), "# test\n", "utf8");
  runGit(mainRepoDir, ["add", "README.md"]);
  runGit(mainRepoDir, ["commit", "-m", "initial commit"]);
  runGit(mainRepoDir, ["worktree", "add", "-b", "feat/pr-42", worktreeDir]);
  return { mainRepoDir, worktreeDir };
}

function setupMergeGateEnv(options: {
  readonly configRepo?: string;
  readonly defaultWorkspace?: string;
  readonly fetchImpl: typeof fetch;
  readonly encodingGuard?: EncodingGuardService;
  readonly existingVerdicts?: ReadonlyMap<
    string,
    {
      readonly key: string;
      readonly revision: string;
      readonly allowed: boolean;
      readonly findings: ReadonlyArray<{
        readonly source: string;
        readonly passed: boolean;
        readonly reason: string;
      }>;
      readonly decidedAt: number;
    }
  >;
}) {
  const storageMap = new Map<string, unknown>();
  const verdicts = new Map(options.existingVerdicts ?? []);

  const kernel = createKernel({
    pluginsConfig: {
      plugins: [
        {
          id: "github-issues",
          enabled: true,
          config: {
            repo: options.configRepo ?? "fallback-org/wrong-repo",
            defaultWorkspace: options.defaultWorkspace ?? "/tmp/non-existent-default-ws",
            useWorktree: false,
            claimMode: "off",
            enforceClaimGuard: false,
          },
        },
      ],
    },
  });

  const scopedApp = {
    sessions: {
      list: () => [],
      get: () => undefined,
      async start(opts: { readonly cwd: string }) {
        return { id: "sess_1", cwd: opts.cwd, projectCwd: opts.cwd };
      },
      async requestInteractiveApproval() {
        return { kind: "deny" as const };
      },
    },
    workspaces: {
      async getDefault() {
        return options.defaultWorkspace ? { path: options.defaultWorkspace } : undefined;
      },
    },
    views: { invalidate() {} },
    storage: {
      async get<T>(key: string) {
        return storageMap.get(key) as T | undefined;
      },
      async set<T>(key: string, val: T) {
        storageMap.set(key, val);
      },
    },
    changeGate: {
      async evaluate(subject: { readonly key: string; readonly revision: string }) {
        const verdict = {
          key: subject.key,
          revision: subject.revision,
          allowed: true,
          findings: [],
          decidedAt: Date.now(),
        };
        verdicts.set(subject.key, verdict);
        return verdict;
      },
      async get(key: string, revision?: string) {
        const v = verdicts.get(key);
        if (!v) return undefined;
        if (revision !== undefined && v.revision !== revision) return undefined;
        return v;
      },
    },
    notify() {},
    every: () => () => {},
  };

  kernel.services.register("app", { forPlugin: () => scopedApp });
  if (options.encodingGuard) {
    kernel.services.register(ENCODING_GUARD_SERVICE, options.encodingGuard);
  }
  kernel.register(
    createGithubIssuesPlugin({
      fetchImpl: options.fetchImpl,
    }),
  );

  return {
    async init() {
      await kernel.reconcile();
    },
    getCmd(id: string): CommandDefinition {
      const cmd = kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c.id === id);
      if (!cmd) throw new Error(`Command not found: ${id}`);
      return cmd;
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("merge-gate repo/cwd resolution and PR fetch error context", () => {
  it("a) resolves linked worktree cwd to main repo origin instead of plugin default repo", async () => {
    const { worktreeDir } = createRepoWithLinkedWorktree(
      "https://github.com/real-org/real-app.git",
    );
    const requestedPaths: string[] = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const accept =
        init?.headers && !Array.isArray(init.headers)
          ? String((init.headers as Record<string, string>).Accept ?? "")
          : "";
      requestedPaths.push(`${method} ${url.pathname}`);

      if (url.pathname === "/repos/real-org/real-app/pulls/42") {
        if (accept.includes("v3.diff")) {
          return new Response("--- a/README.md\n+++ b/README.md\n+# updated\n", {
            status: 200,
          });
        }
        return Response.json({
          number: 42,
          title: "Fix worktree repo resolution",
          body: "Resolves linked worktree cleanly",
          state: "open",
          draft: false,
          mergeable: true,
          html_url: "https://github.com/real-org/real-app/pull/42",
          head: { sha: "abc123def456" },
          labels: [],
        });
      }
      if (url.pathname === "/repos/real-org/real-app/pulls/42/files") {
        return Response.json([
          { filename: "README.md", additions: 1, deletions: 0, patch: "+# updated" },
        ]);
      }
      if (url.pathname.endsWith("/check-runs")) {
        return Response.json({ check_runs: [] });
      }
      if (url.pathname.endsWith("/status")) {
        return Response.json({ statuses: [] });
      }
      if (url.pathname === "/repos/real-org/real-app/issues/42/comments") {
        if (method === "GET") return Response.json([]);
        if (method === "POST") {
          return Response.json(
            { id: 1, html_url: "https://github.com/real-org/real-app/pull/42#issuecomment-1" },
            { status: 201 },
          );
        }
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const env = setupMergeGateEnv({
      configRepo: "fallback-org/wrong-repo",
      fetchImpl: mockFetch,
    });
    await env.init();

    // Verify async detection directly on linked worktree
    const detected = await detectGithubRepoFromCwdAsync(worktreeDir);
    expect(detected).toEqual({ owner: "real-org", repo: "real-app" });

    const res = (await env.getCmd("github.merge-gate").handler({
      prNumber: 42,
      cwd: worktreeDir,
    })) as { ok: boolean; allowed: boolean };
    expect(res.ok).toBe(true);
    expect(res.allowed).toBe(true);
    expect(requestedPaths).toContain("GET /repos/real-org/real-app/pulls/42");
    expect(requestedPaths.some((p) => p.includes("fallback-org/wrong-repo"))).toBe(false);
  });

  it("PR 评论正文被乱码守卫判定时不发出评论", async () => {
    const { worktreeDir } = createRepoWithLinkedWorktree(
      "https://github.com/real-org/real-app.git",
    );
    const requested: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      requested.push(`${method} ${url.pathname}`);
      if (url.pathname === "/repos/real-org/real-app/pulls/42") {
        return Response.json({
          number: 42,
          title: "t",
          body: "b",
          state: "open",
          draft: false,
          mergeable: true,
          html_url: "https://github.com/real-org/real-app/pull/42",
          head: { sha: "abc123def456" },
          labels: [],
        });
      }
      if (url.pathname.endsWith("/files")) return Response.json([]);
      if (url.pathname.endsWith("/check-runs")) return Response.json({ check_runs: [] });
      if (url.pathname.endsWith("/status")) return Response.json({ statuses: [] });
      if (url.pathname.endsWith("/comments")) return Response.json([]);
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;
    const scanned: string[] = [];
    const env = setupMergeGateEnv({
      fetchImpl: mockFetch,
      encodingGuard: {
        scan: (text, mode) => {
          scanned.push(mode);
          return text ? [{ line: 1, kind: "cjk-escape", fragment: "x" }] : [];
        },
        format: (_issues, subject) => `乱码：${subject}`,
      },
    });
    await env.init();

    const res = (await env.getCmd("github.merge-gate").handler({
      prNumber: 42,
      cwd: worktreeDir,
    })) as { ok: boolean; commentAction?: string };
    expect(res.ok).toBe(true);
    expect(scanned).toContain("text");
    expect(requested.some((p) => p.startsWith("POST") || p.startsWith("PATCH"))).toBe(false);
  });

  it("b) includes resolved owner/repo and cwd on HTTP 404, plus default-config hint on fallback", async () => {
    const { worktreeDir } = createRepoWithLinkedWorktree(
      "git@github.com:real-org/real-app.git",
    );
    const notFoundFetch = (async () =>
      new Response(JSON.stringify({ message: "Not Found" }), {
        status: 404,
      })) as unknown as typeof fetch;

    // 1. Detected from cwd -> includes repo slug & cwd (without fallback note)
    const envFromCwd = setupMergeGateEnv({
      configRepo: "fallback-org/wrong-repo",
      fetchImpl: notFoundFetch,
    });
    await envFromCwd.init();

    let cwdErr = "";
    try {
      await envFromCwd.getCmd("github.merge-gate").handler({
        prNumber: 99,
        cwd: worktreeDir,
      });
    } catch (err) {
      cwdErr = err instanceof Error ? err.message : String(err);
    }
    expect(cwdErr).toContain("Failed to fetch PR #99 (HTTP 404)");
    expect(cwdErr).toContain("repo real-org/real-app");
    expect(cwdErr).toContain(`cwd ${worktreeDir}`);
    expect(cwdErr).not.toContain("repo came from plugin default settings");

    // 2. Fallback to plugin default repo -> includes fallback note & --cwd hint
    const emptyDir = makeTempDir("mira-mg-empty-");
    const envFallback = setupMergeGateEnv({
      configRepo: "fallback-org/default-repo",
      defaultWorkspace: emptyDir,
      fetchImpl: notFoundFetch,
      existingVerdicts: new Map([
        [
          "github:fallback-org/default-repo#101",
          {
            key: "github:fallback-org/default-repo#101",
            revision: "deadbeef",
            allowed: false,
            findings: [],
            decidedAt: Date.now(),
          },
        ],
      ]),
    });
    await envFallback.init();

    let fallbackErr = "";
    try {
      await envFallback.getCmd("github.merge-gate").handler({ prNumber: 101 });
    } catch (err) {
      fallbackErr = err instanceof Error ? err.message : String(err);
    }
    expect(fallbackErr).toContain("Failed to fetch PR #101 (HTTP 404)");
    expect(fallbackErr).toContain("repo fallback-org/default-repo");
    expect(fallbackErr).toContain(`cwd ${emptyDir}`);
    expect(fallbackErr).toContain("repo came from plugin default settings, not detected from cwd");
    expect(fallbackErr).toContain("--cwd <repo-path>");

    // 3. Approval request path 404 also includes repo slug, cwd, and fallback hint
    let approveErr = "";
    try {
      await envFallback
        .getCmd("github.merge-gate.request")
        .handler({ prNumbers: [101], invokerSessionId: "sess_1" }, { kind: "local" } as never);
    } catch (err) {
      approveErr = err instanceof Error ? err.message : String(err);
    }
    expect(approveErr).toContain("Failed to fetch PR #101 (HTTP 404)");
    expect(approveErr).toContain("repo fallback-org/default-repo");
    expect(approveErr).toContain(`cwd ${emptyDir}`);
    expect(approveErr).toContain("repo came from plugin default settings, not detected from cwd");
    expect(approveErr).toContain("--cwd <repo-path>");
  });

  it("c) rejects explicit --cwd with .git but no origin without falling back to plugin default repo", async () => {
    const noOriginRepo = makeTempDir("mira-mg-no-origin-");
    runGit(noOriginRepo, ["init", "-b", "main"]);

    const requestedUrls: string[] = [];
    const spyFetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response("should not be called", { status: 500 });
    }) as unknown as typeof fetch;

    const env = setupMergeGateEnv({
      configRepo: "fallback-org/should-never-hit",
      fetchImpl: spyFetch,
    });
    await env.init();

    let noOriginErr = "";
    try {
      await env.getCmd("github.merge-gate").handler({
        prNumber: 7,
        cwd: noOriginRepo,
      });
    } catch (err) {
      noOriginErr = err instanceof Error ? err.message : String(err);
    }
    expect(noOriginErr).toContain(noOriginRepo);
    expect(noOriginErr).toContain("origin remote not found");
    expect(requestedUrls).toEqual([]);

    // Also verify non-existent explicit --cwd reports missing directory without fallback
    const missingDir = path.join(noOriginRepo, "does-not-exist");
    let missingErr = "";
    try {
      await env.getCmd("github.merge-gate").handler({
        prNumber: 7,
        cwd: missingDir,
      });
    } catch (err) {
      missingErr = err instanceof Error ? err.message : String(err);
    }
    expect(missingErr).toContain(missingDir);
    expect(missingErr).toContain("Directory does not exist");
    expect(requestedUrls).toEqual([]);
  });

  it("d) pickRepoCwdCandidate prioritizes explicit cwd > default workspace and does not fall through on explicit failure", async () => {
    const fakeRepos: Record<string, { owner: string; repo: string }> = {
      "/explicit": { owner: "org", repo: "explicit-repo" },
      "/workspace": { owner: "org", repo: "workspace-repo" },
    };
    const detect = (cwd: string) => fakeRepos[cwd] ?? null;

    // 1. Explicit wins over default workspace
    const r1 = await pickRepoCwdCandidate(
      {
        explicitCwd: "/explicit",
        defaultWorkspaceCwd: "/workspace",
      },
      detect,
    );
    expect(r1).toEqual({
      cwd: "/explicit",
      source: "explicit",
      repo: { owner: "org", repo: "explicit-repo" },
    });

    // 2. Default workspace is used when explicit cwd is omitted
    const r2 = await pickRepoCwdCandidate(
      {
        defaultWorkspaceCwd: "/workspace",
      },
      detect,
    );
    expect(r2).toEqual({
      cwd: "/workspace",
      source: "workspace",
      repo: { owner: "org", repo: "workspace-repo" },
    });

    // 3. Failed explicit cwd returns null and does NOT fall through to default workspace
    const r3 = await pickRepoCwdCandidate(
      {
        explicitCwd: "/not-a-repo",
        defaultWorkspaceCwd: "/workspace",
      },
      detect,
    );
    expect(r3).toBeNull();
  });

  it("e) redactRemoteUrl strips credentials from URLs and diagnostic errors never leak tokens", async () => {
    expect(
      redactRemoteUrl("https://user:ghp_superSecret123@github.com/org/repo.git"),
    ).toBe("https://github.com/org/repo.git");
    expect(
      redactRemoteUrl("https://x-access-token:ghs_tok999@gitlab.example.com/team/app.git"),
    ).toBe("https://gitlab.example.com/team/app.git");
    expect(
      redactRemoteUrl("https://tokenOnly@gitlab.example.com/team/app.git"),
    ).toBe("https://gitlab.example.com/team/app.git");
    expect(
      redactRemoteUrl("ssh://git:secretPass@git.internal.local:2222/org/repo.git"),
    ).toBe("ssh://git.internal.local:2222/org/repo.git");
    expect(redactRemoteUrl("https://github.com/org/repo.git")).toBe(
      "https://github.com/org/repo.git",
    );
    expect(redactRemoteUrl("git@github.com:org/repo.git")).toBe(
      "git@github.com:org/repo.git",
    );

    // End-to-end: non-GitHub origin with credentials is redacted in merge-gate error message
    const secretToken = "glpat-secret-token-xyz";
    const nonGithubRepo = makeTempDir("mira-mg-non-gh-");
    runGit(nonGithubRepo, ["init", "-b", "main"]);
    runGit(nonGithubRepo, [
      "remote",
      "add",
      "origin",
      `https://oauth2:${secretToken}@gitlab.example.com/team/app.git`,
    ]);

    const env = setupMergeGateEnv({
      configRepo: "fallback-org/should-never-hit",
      fetchImpl: (async () =>
        new Response("should not be called", { status: 500 })) as unknown as typeof fetch,
    });
    await env.init();

    // Also verify merge-gate commands declare cwdFromShell: true
    expect(env.getCmd("github.merge-gate").cwdFromShell).toBe(true);
    expect(env.getCmd("github.merge-gate.request").cwdFromShell).toBe(true);

    let errMsg = "";
    try {
      await env.getCmd("github.merge-gate").handler({
        prNumber: 7,
        cwd: nonGithubRepo,
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("https://gitlab.example.com/team/app.git");
    expect(errMsg).not.toContain(secretToken);
    expect(errMsg).not.toContain("oauth2");
  });

  it("f) every repository-scoped github command opts into cwdFromShell and exposes a cwd field", async () => {
    const env = setupMergeGateEnv({
      fetchImpl: (async () =>
        new Response("should not be called", { status: 500 })) as unknown as typeof fetch,
    });
    await env.init();

    const repoCommands = [
      "github.sync",
      "github.issues",
      "github.start",
      "github.triage",
      "github.start-auto",
      "github.start-batch",
      "github.configure",
      "github.done",
      "github.reopen",
      "github.show",
      "github.pr",
      "github.claim.status",
      "github.claim.acquire",
      "github.claim.handover",
      "github.claim.release",
      "github.overlap",
      "github.status-label",
      "github.policy.get",
      "github.policy.set",
      "github.policy.reset",
      "github.preflight",
      "github.merge-gate",
      "github.merge-gate.request",
      "github.review",
      "github.review.approve",
    ];
    for (const id of repoCommands) {
      const cmd = env.getCmd(id);
      expect(cmd.cwdFromShell, `${id} should declare cwdFromShell: true`).toBe(true);
      const properties = (
        cmd.inputSchema as { readonly properties?: Record<string, unknown> } | undefined
      )?.properties;
      expect(
        Boolean(properties && "cwd" in properties),
        `${id} should expose cwd in inputSchema`,
      ).toBe(true);
    }
  });
});
