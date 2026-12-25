import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import { HOOK_EXTENSION_POINT, type HookHandler } from "@mira/tool-api";
import { COMMAND_CONTRIBUTION_POINT, type CommandDefinition } from "@mira/ui-api";
import { ChangeGateService } from "../../../packages/app/src/index.ts";
import { createGithubIssuesPlugin } from "../src/index.ts";

/**
 * Acceptance: the merge gate only flags deterministic high-risk changes (sensitive paths,
 * destructive SQL, blocking labels). Ordinary PRs merge with `gh pr merge`; high-risk PRs
 * need the user's in-session approval card, and the merge is pinned to the approved commit.
 */

interface PrFixture {
  head: string;
  files: Array<{ filename: string; additions: number; deletions: number; patch?: string }>;
  labels: string[];
}

interface ApprovalRequest {
  readonly action: string;
  readonly detail: Record<string, unknown>;
}

function setup(
  pr: PrFixture,
  options: {
    decision?: "allow" | "deny";
    mergeConflicts?: number;
    failFilesFetch?: boolean;
    withTeamRigor?: boolean;
  } = {},
) {
  const mergeBodies: Array<{ sha?: string; merge_method?: string }> = [];
  const approvals: ApprovalRequest[] = [];
  const comments: Array<{ id: number; body: string; html_url: string }> = [];
  let conflictsLeft = options.mergeConflicts ?? 0;
  let merged = false;

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const accept =
      init?.headers && !Array.isArray(init.headers)
        ? String((init.headers as Record<string, string>).Accept ?? "")
        : "";
    if (url.pathname === "/repos/acme/demo") {
      return Response.json({ allow_squash_merge: true });
    }
    if (url.pathname === "/repos/acme/demo/pulls/9") {
      if (accept.includes("v3.diff")) {
        return new Response(pr.files.map((f) => `--- a/${f.filename}\n+++ b/${f.filename}\n`).join(""));
      }
      return Response.json({
        number: 9,
        title: "Feature",
        body: "",
        state: merged ? "closed" : "open",
        merged,
        html_url: "https://github.com/acme/demo/pull/9",
        head: { sha: pr.head, ref: "feat/9", repo: { full_name: "acme/demo" } },
        labels: pr.labels.map((name) => ({ name })),
      });
    }
    if (url.pathname === "/repos/acme/demo/pulls/9/files") {
      if (options.failFilesFetch) {
        return new Response("upstream error", { status: 502 });
      }
      return Response.json(pr.files);
    }
    if (url.pathname === "/repos/acme/demo/pulls/9/merge" && method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { sha?: string; merge_method?: string };
      mergeBodies.push(body);
      if (conflictsLeft > 0) {
        conflictsLeft -= 1;
        // A new commit lands after the user approved: GitHub rejects the pinned sha.
        pr.head = `${pr.head}_next`;
        return Response.json({ message: "Head branch was modified" }, { status: 409 });
      }
      merged = true;
      return Response.json({ sha: "merged", merged: true });
    }
    if (url.pathname.startsWith("/repos/acme/demo/git/refs/heads/") && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/repos/acme/demo/issues/9/comments") {
      if (method === "GET") return Response.json(comments);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { body: string };
      const item = { id: comments.length + 1, body: parsed.body, html_url: "https://github.com/acme/demo/pull/9#c" };
      comments.push(item);
      return Response.json(item, { status: 201 });
    }
    if (url.pathname.startsWith("/repos/acme/demo/issues/comments/") && method === "PATCH") {
      const id = Number(url.pathname.split("/").pop());
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { body: string };
      const existing = comments.find((c) => c.id === id);
      if (existing) existing.body = parsed.body;
      return Response.json(existing ?? {});
    }
    // No CI information anywhere (check-runs / statuses): must not matter.
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const kernel = createKernel({
    pluginsConfig: {
      plugins: [
        {
          id: "github-issues",
          enabled: true,
          config: {
            repo: "acme/demo",
            defaultWorkspace: "/tmp/demo-repo",
            useWorktree: false,
            claimMode: "off",
            enforceClaimGuard: false,
          },
        },
      ],
    },
  });
  const storageMap = new Map<string, unknown>();
  const session = {
    id: "sess_1",
    cwd: "/tmp/demo-repo",
    projectCwd: "/tmp/demo-repo",
    status: "idle" as const,
    metadata: { deliveryTarget: "auto" },
  };
  const scopedApp = {
    sessions: {
      list: () => [session],
      get: (id: string) => (id === session.id ? session : undefined),
      async start() {
        return { id: "sess_x", cwd: "/tmp/demo-repo", projectCwd: "/tmp/demo-repo" };
      },
      async requestInteractiveApproval(sessionId: string, req: ApprovalRequest) {
        expect(sessionId).toBe("sess_1");
        approvals.push(req);
        return options.decision === "deny"
          ? { kind: "deny" as const, reason: "先别合" }
          : { kind: "allow" as const };
      },
    },
    workspaces: {
      async getDefault() {
        return { path: "/tmp/demo-repo" };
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
    changeGate: new ChangeGateService(createKernel()),
    ...(options.withTeamRigor
      ? {
          team: {
            async checkMergeReadiness() {
              return { ok: true, level: "self", triggers: [], required: [], missing: [] };
            },
          },
        }
      : {}),
    notify() {},
    every: () => () => {},
  };
  kernel.services.register("app", { forPlugin: () => scopedApp });
  kernel.register(createGithubIssuesPlugin({ fetchImpl }));

  const ready = kernel.reconcile();
  const getCmd = (id: string) =>
    kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === id)!;
  const hook = () =>
    kernel.contributions
      .getAll<HookHandler>(HOOK_EXTENSION_POINT)
      .find((h) => h.id === "github-issues.claim-guard")!;
  const guardMerge = async () => {
    await ready;
    return hook().run({
      phase: "tool.before",
      sessionId: "sess_1",
      toolName: "bash",
      command: "gh pr merge 9 --squash",
    });
  };
  const request = async () => {
    await ready;
    return (await getCmd("github.merge-gate.request").handler(
      { prNumbers: [9], invokerSessionId: "sess_1" },
      { kind: "local" } as never,
    )) as Record<string, unknown>;
  };
  const evaluate = async () => {
    await ready;
    return (await getCmd("github.merge-gate").handler({ prNumber: 9 })) as {
      allowed: boolean;
      canMerge: boolean;
    };
  };
  return { mergeBodies, approvals, guardMerge, request, evaluate };
}

describe("merge gate: deterministic high-risk only, approval card", () => {
  it("(a) allows a 600-line PR without any CI information; the guard lets `gh pr merge` through", async () => {
    const env = setup({
      head: "sha_big",
      files: Array.from({ length: 6 }, (_, i) => ({
        filename: `src/feature/part-${i}.ts`,
        additions: 100,
        deletions: 0,
        patch: "@@ -0,0 +1 @@\n+export const x = 1;",
      })),
      labels: [],
    });
    const gate = await env.evaluate();
    expect(gate.allowed).toBe(true);
    expect(gate.canMerge).toBe(true);
    const verdict = await env.guardMerge();
    expect(verdict.allow).toBe(true);

    const res = await env.request();
    expect(res.status).toBe("allowed");
    expect(res.canMergeWithGh).toBe(true);
    expect(env.approvals).toHaveLength(0);
    expect(env.mergeBodies).toHaveLength(0);
  });

  const highRiskCases: Array<[string, PrFixture]> = [
    [
      ".env file",
      { head: "sha_env", files: [{ filename: ".env", additions: 1, deletions: 0, patch: "+A=1" }], labels: [] },
    ],
    [
      "migration with DROP",
      {
        head: "sha_drop",
        files: [
          {
            filename: "db/migration/V2__drop_legacy.sql",
            additions: 1,
            deletions: 0,
            patch: "@@ -0,0 +1 @@\n+DROP TABLE legacy_orders;",
          },
        ],
        labels: [],
      },
    ],
    [
      "label 待人工验证",
      {
        head: "sha_label",
        files: [{ filename: "src/a.ts", additions: 1, deletions: 0, patch: "+x" }],
        labels: ["待人工验证"],
      },
    ],
  ];

  for (const [name, fixture] of highRiskCases) {
    it(`(b) ${name}: guard blocks, request shows a card, approval merges pinned to the head and re-asks on 409`, async () => {
      const firstHead = fixture.head;
      const env = setup(fixture, { mergeConflicts: 1 });

      const gate = await env.evaluate();
      expect(gate.allowed).toBe(false);
      expect(gate.canMerge).toBe(false);
      const blocked = await env.guardMerge();
      expect(blocked.allow).toBe(false);
      expect(blocked.ruleId).toBe("delivery-target.auto.high-risk");
      expect(blocked.reason).toContain("mira github merge-gate request 9");

      const res = await env.request();
      expect(res.status).toBe("merged");
      expect(env.approvals).toHaveLength(2);
      for (const card of env.approvals) {
        expect(card.detail.kind).toBe("merge-approval");
        expect(card.detail.userOnly).toBe(true);
        expect(card.detail.ruleId).toBe("merge-gate.high-risk");
        expect(card.detail.repo).toBe("acme/demo");
        expect(card.detail.prNumber).toBe(9);
        expect((card.detail.rules as string[]).length).toBeGreaterThan(0);
      }
      expect(env.approvals.map((c) => c.detail.headSha)).toEqual([firstHead, `${firstHead}_next`]);
      expect(env.mergeBodies.map((b) => b.sha)).toEqual([firstHead, `${firstHead}_next`]);
      expect(env.mergeBodies.every((b) => b.merge_method === "squash")).toBe(true);
      expect(res.revision).toBe(`${firstHead}_next`);
    });
  }

  it("(b) a denied card never merges", async () => {
    const env = setup(
      { head: "sha_env", files: [{ filename: ".env", additions: 1, deletions: 0, patch: "+A=1" }], labels: [] },
      { decision: "deny" },
    );
    const res = await env.request();
    expect(res.status).toBe("denied");
    expect(res.reason).toBe("先别合");
    expect(env.approvals).toHaveLength(1);
    expect(env.mergeBodies).toHaveLength(0);
  });

  it("P2-1: blocks gh pr merge fail-closed when PR change subject cannot be built for rigor check", async () => {
    const env = setup(
      { head: "sha_fail_rigor", files: [{ filename: "src/a.ts", additions: 1, deletions: 0, patch: "+1" }], labels: [] },
      { withTeamRigor: true },
    );
    // Prime changeGate cache with an allowed verdict first, then break PR files fetch
    const firstGate = await env.evaluate();
    expect(firstGate.allowed).toBe(true);

    const brokenEnv = setup(
      { head: "sha_fail_rigor", files: [{ filename: "src/a.ts", additions: 1, deletions: 0, patch: "+1" }], labels: [] },
      { withTeamRigor: true, failFilesFetch: true },
    );
    // Pre-populate changeGate with allowed verdict so verifyMergeGateApproval skips initial build and hits rigor build
    await brokenEnv.guardMerge().catch(() => {});
    // Now verify when PR files fetch fails, guard blocks (either via thrown/caught or rigor unavailable)
    const blocked = await brokenEnv.guardMerge().catch((e: unknown) => ({
      allow: false,
      ruleId: "error",
      reason: e instanceof Error ? e.message : String(e),
    }));
    expect(blocked.allow).toBe(false);
  });
});
