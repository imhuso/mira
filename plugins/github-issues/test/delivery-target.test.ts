import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import { HOOK_EXTENSION_POINT, type HookHandler } from "@mira/tool-api";
import {
  COMMAND_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type CommandDefinition,
  type PluginPageContribution,
} from "@mira/ui-api";
import {
  buildDeliveryTargetPromptInstruction,
  createGithubIssuesPlugin,
  evaluateDeliveryTargetGuard,
  parseDeliveryTarget,
} from "../src/index.ts";

function setupDeliveryTestEnv(options?: {
  readonly defaultDeliveryTarget?: "auto" | "pr";
}) {
  const storageMap = new Map<string, unknown>();
  const startedSessions: Array<{
    readonly id: string;
    readonly prompt: string;
    readonly rigor?: "strict";
    readonly shape?: string;
    readonly rigorPredictionInput?: {
      readonly text?: string;
      readonly files?: readonly string[];
      readonly labels?: readonly string[];
      readonly source?: string;
    };
    metadata: Record<string, unknown>;
    parentSessionId?: string;
  }> = [];

  const mockFetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/acme/demo/issues") {
      return Response.json([
        {
          number: 42,
          title: "Add configurable delivery target",
          body: "Allow stopping at local, draft PR, PR, or merge.",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/42",
          updated_at: "2026-12-06T00:00:00Z",
          user: { login: "alice" },
          author_association: "OWNER",
          labels: [{ name: "enhancement" }],
        },
      ]);
    }
    if (url.pathname === "/repos/acme/demo/pulls") {
      return Response.json([]);
    }
    return Response.json([]);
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
            ...(options?.defaultDeliveryTarget
              ? { defaultDeliveryTarget: options.defaultDeliveryTarget }
              : {}),
          },
        },
      ],
    },
  });

  const scopedApp = {
    sessions: {
      list() {
        return startedSessions.map((s) => ({
          id: s.id,
          parentSessionId: s.parentSessionId,
          cwd: "/tmp/demo-repo",
          projectCwd: "/tmp/demo-repo",
          status: "idle" as const,
          metadata: s.metadata,
        }));
      },
      get(sessionId: string) {
        const found = startedSessions.find((s) => s.id === sessionId);
        if (!found) return undefined;
        return {
          id: found.id,
          parentSessionId: found.parentSessionId,
          cwd: "/tmp/demo-repo",
          projectCwd: "/tmp/demo-repo",
          status: "idle" as const,
          metadata: found.metadata,
        };
      },
      async start(opts: {
        readonly cwd: string;
        readonly prompt: string;
        readonly rigor?: "strict";
        readonly shape?: string;
        readonly rigorPredictionInput?: {
          readonly text?: string;
          readonly files?: readonly string[];
          readonly labels?: readonly string[];
          readonly source?: string;
        };
        readonly metadata?: Readonly<Record<string, unknown>>;
      }) {
        const id = `sess_${startedSessions.length + 1}`;
        startedSessions.push({
          id,
          prompt: opts.prompt,
          ...(opts.rigor ? { rigor: opts.rigor } : {}),
          ...(opts.shape ? { shape: opts.shape } : {}),
          ...(opts.rigorPredictionInput
            ? { rigorPredictionInput: opts.rigorPredictionInput }
            : {}),
          metadata: { ...(opts.metadata ?? {}) },
        });
        return { id, cwd: opts.cwd, projectCwd: opts.cwd };
      },
      async updateMetadata(
        sessionId: string,
        patch: Readonly<Record<string, unknown>>,
      ) {
        const found = startedSessions.find((s) => s.id === sessionId);
        if (found) {
          found.metadata = { ...found.metadata, ...patch };
        }
      },
    },
    workspaces: {
      async getDefault() {
        return { path: "/tmp/demo-repo" };
      },
    },
    views: {
      invalidate() {},
    },
    storage: {
      async get<T>(key: string) {
        return storageMap.get(key) as T | undefined;
      },
      async set<T>(key: string, value: T) {
        storageMap.set(key, value);
      },
    },
    notify() {},
    every() {
      return () => {};
    },
  };

  kernel.services.register("app", {
    forPlugin() {
      return scopedApp;
    },
  });

  kernel.register(createGithubIssuesPlugin({ fetchImpl: mockFetch }));

  const getCmd = (id: string): CommandDefinition => {
    const cmd = kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === id);
    if (!cmd) throw new Error(`Command not found: ${id}`);
    return cmd;
  };

  const getHook = (): HookHandler => {
    const h = kernel.contributions
      .getAll<HookHandler>(HOOK_EXTENSION_POINT)
      .find((item) => item.id === "github-issues.claim-guard");
    if (!h) throw new Error("Hook not found");
    return h;
  };

  const getPage = (): PluginPageContribution => {
    const page = kernel.contributions
      .getAll<PluginPageContribution>(UI_PAGE_CONTRIBUTION_POINT)
      .find((p) => p.id === "github.issues");
    if (!page) throw new Error("Page not found");
    return page;
  };

  return { kernel, startedSessions, getCmd, getHook, getPage };
}

describe("GitHub deliveryTarget policy, prompt injection, and hard guard", () => {
  it("maps legacy delivery targets onto auto | pr", () => {
    expect(parseDeliveryTarget("pr")).toBe("pr");
    expect(parseDeliveryTarget("AUTO")).toBe("auto");
    expect(parseDeliveryTarget("merge")).toBe("auto");
    expect(parseDeliveryTarget("merge-if-safe")).toBe("auto");
    for (const legacy of ["follow", "implement", "local", "draft-pr", "draft_pr"]) {
      expect(parseDeliveryTarget(legacy)).toBe("pr");
    }
    expect(parseDeliveryTarget("invalid")).toBeUndefined();
  });

  it("enforces hard command boundaries for pr and auto", () => {
    // pr: allows feature push & ready PR; blocks merge, gh api merge, main push
    expect(evaluateDeliveryTargetGuard("pr", "git push -u origin issue-42").allow).toBe(true);
    expect(evaluateDeliveryTargetGuard("pr", "gh pr create -t 'Fix #42'").allow).toBe(true);
    expect(evaluateDeliveryTargetGuard("pr", "gh pr ready 12").allow).toBe(true);
    expect(evaluateDeliveryTargetGuard("pr", "gh pr merge 12 --squash").allow).toBe(false);
    expect(
      evaluateDeliveryTargetGuard("pr", "gh api -X PUT repos/acme/demo/pulls/12/merge").allow,
    ).toBe(false);
    expect(evaluateDeliveryTargetGuard("pr", "git push origin HEAD:main").allow).toBe(false);

    // auto: merges only through the gate; never direct to main or via gh api
    expect(evaluateDeliveryTargetGuard("auto", "git push -u origin issue-42").allow).toBe(true);
    expect(evaluateDeliveryTargetGuard("auto", "gh pr merge 12 --squash").allow).toBe(false);
    expect(evaluateDeliveryTargetGuard("auto", "git push origin main").allow).toBe(false);
  });

  it("applies three-layer precedence (launch > repo policy > global default) and enforces guard even when claim guard is off", async () => {
    const env = setupDeliveryTestEnv({ defaultDeliveryTarget: "auto" });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});

    // 1. Set per-repo policy override to `pr`
    const pol = (await env.getCmd("github.policy.set").handler({
      deliveryTarget: "pr",
    })) as { ok: boolean; policy: { deliveryTarget: string } };
    expect(pol.ok).toBe(true);
    expect(pol.policy.deliveryTarget).toBe("pr");

    // Legacy github.issues ui.page is retired in favor of native Issues view
    expect(
      env.kernel.contributions
        .getAll<PluginPageContribution>(UI_PAGE_CONTRIBUTION_POINT)
        .find((p) => p.id === "github.issues"),
    ).toBeUndefined();

    // 2. Start issue #42 inheriting repo policy (`pr`)
    const started = (await env.getCmd("github.start").handler({
      number: 42,
    })) as { ok: boolean; data?: { sessionId: string; deliveryTarget: string } };
    expect(started.ok).toBe(true);
    expect(started.data?.deliveryTarget).toBe("pr");

    const sess = env.startedSessions[0]!;
    expect(sess.metadata.deliveryTarget).toBe("pr");
    expect(sess.prompt).toContain(buildDeliveryTargetPromptInstruction("pr"));

    // 3. Hard guard blocks `gh pr merge` for both root session and child subagent even with enforceClaimGuard=false
    env.startedSessions.push({
      id: "sub_coder_1",
      parentSessionId: sess.id,
      prompt: "",
      metadata: {},
    });
    const hook = env.getHook();
    const blockedRoot = await hook.run({
      phase: "tool.before",
      sessionId: sess.id,
      toolName: "bash",
      command: "gh pr merge 99 --squash",
    });
    expect(blockedRoot.allow).toBe(false);
    expect(blockedRoot.ruleId).toBe("delivery-target.pr.no-merge");

    const blockedChild = await hook.run({
      phase: "tool.before",
      sessionId: "sub_coder_1",
      toolName: "bash",
      command: "gh pr merge 99 --auto",
    });
    expect(blockedChild.allow).toBe(false);

    // 4. Runtime configure accepts legacy `merge` and maps it to `auto` (gate-guarded merge)
    const cfgRes = (await env.getCmd("github.configure").handler({
      number: 42,
      delivery: "merge",
    })) as { ok: boolean };
    expect(cfgRes.ok).toBe(true);
    expect(sess.metadata.deliveryTarget).toBe("auto");

    const gatedAfterCfg = await hook.run({
      phase: "tool.before",
      sessionId: "sub_coder_1",
      toolName: "bash",
      command: "git push origin HEAD:main",
    });
    expect(gatedAfterCfg.allow).toBe(false);
    expect(gatedAfterCfg.ruleId).toBe("delivery-target.auto.no-main-push");

    // 5. Explicit legacy `--delivery implement` on start-auto maps to `pr` and overrides repo policy
    const autoRes = (await env.getCmd("github.start-auto").handler({
      delivery: "implement",
    })) as { ok: boolean; data?: { sessionId: string; deliveryTarget: string } };
    expect(autoRes.ok).toBe(true);
    expect(autoRes.data?.deliveryTarget).toBe("pr");
    const autoSess = env.startedSessions.find((s) => s.id === autoRes.data?.sessionId)!;
    expect(autoSess.metadata.deliveryTarget).toBe("pr");
    expect(autoSess.prompt).toContain(buildDeliveryTargetPromptInstruction("pr"));
    const blockedMerge = await hook.run({
      phase: "tool.before",
      sessionId: autoSess.id,
      toolName: "bash",
      command: "gh pr merge 7 --squash",
    });
    expect(blockedMerge.allow).toBe(false);
    expect(blockedMerge.ruleId).toBe("delivery-target.pr.no-merge");
  });

  it("enforces auto delivery hard guard (inline evaluation, high-risk block on new head, --auto) and upserts single PR comment with notify", async () => {
    let currentPrHeadSha = "sha_v1_abcdef1234";
    const prComments: Array<{ id: number; body: string; html_url: string }> = [];
    const notices: Array<{ title?: string; message: string; tone?: string }> = [];
    const verdicts = new Map<
      string,
      {
        key: string;
        revision: string;
        allowed: boolean;
        findings: Array<{ source: string; passed: boolean; reason: string }>;
        decidedAt: number;
      }
    >();
    let nextVerdictAllowed = true;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const accept =
        init?.headers && !Array.isArray(init.headers)
          ? String((init.headers as Record<string, string>).Accept ?? "")
          : "";

      if (url.pathname === "/repos/acme/demo/issues") {
        return Response.json([
          {
            number: 42,
            title: "Small copy fix",
            body: "Fix typo in README.",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/42",
            updated_at: "2026-12-06T00:00:00Z",
            user: { login: "alice" },
          author_association: "OWNER",
            labels: [{ name: "enhancement" }],
          },
        ]);
      }
      if (url.pathname === "/repos/acme/demo/pulls") {
        return Response.json([]);
      }
      if (url.pathname === "/repos/acme/demo/pulls/77") {
        if (accept.includes("v3.diff")) {
          return new Response("--- a/README.md\n+++ b/README.md\n-old\n+new\n", {
            status: 200,
          });
        }
        return Response.json({
          number: 77,
          title: "Fix #42 typo",
          body: "Closes #42",
          state: "open",
          draft: false,
          mergeable: true,
          html_url: "https://github.com/acme/demo/pull/77",
          head: { sha: currentPrHeadSha },
          labels: [],
        });
      }
      if (url.pathname === "/repos/acme/demo/pulls/77/files") {
        return Response.json([
          { filename: "README.md", additions: 1, deletions: 1 },
        ]);
      }
      if (url.pathname === "/repos/acme/demo/issues/77/comments") {
        if (method === "GET") {
          return Response.json(prComments);
        }
        if (method === "POST") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { body: string };
          const item = {
            id: prComments.length + 100,
            body: parsed.body,
            html_url: `https://github.com/acme/demo/pull/77#issuecomment-${prComments.length + 100}`,
          };
          prComments.push(item);
          return Response.json(item, { status: 201 });
        }
      }
      if (
        url.pathname.startsWith("/repos/acme/demo/issues/comments/") &&
        method === "PATCH"
      ) {
        const id = Number(url.pathname.split("/").pop());
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { body: string };
        const existing = prComments.find((c) => c.id === id);
        if (existing) {
          existing.body = parsed.body;
          return Response.json(existing);
        }
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const storageMap = new Map<string, unknown>();
    const startedSessions: Array<{
      id: string;
      prompt: string;
      metadata: Record<string, unknown>;
      model?: { provider?: string; id: string };
    }> = [];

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

    const scopedApp = {
      sessions: {
        list() {
          return startedSessions.map((s) => ({
            id: s.id,
            cwd: "/tmp/demo-repo",
            projectCwd: "/tmp/demo-repo",
            status: "idle" as const,
            model: s.model,
            metadata: s.metadata,
          }));
        },
        get(id: string) {
          const s = startedSessions.find((x) => x.id === id);
          if (!s) return undefined;
          return {
            id: s.id,
            cwd: "/tmp/demo-repo",
            projectCwd: "/tmp/demo-repo",
            status: "idle" as const,
            model: s.model,
            metadata: s.metadata,
          };
        },
        async start(opts: {
          cwd: string;
          prompt: string;
          metadata?: Record<string, unknown>;
        }) {
          const id = `sess_${startedSessions.length + 1}`;
          startedSessions.push({
            id,
            prompt: opts.prompt,
            metadata: { ...(opts.metadata ?? {}) },
            model: { provider: "openai", id: "gpt-5" },
          });
          return { id, cwd: opts.cwd, projectCwd: opts.cwd };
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
      changeGate: {
        async evaluate(subject: { key: string; revision: string }) {
          const v = {
            key: subject.key,
            revision: subject.revision,
            allowed: nextVerdictAllowed,
            findings: [
              {
                source: "rule:blockedPaths",
                passed: nextVerdictAllowed,
                reason: nextVerdictAllowed ? "未改动高风险路径" : "改动了高风险路径：.env",
              },
            ],
            decidedAt: Date.now(),
          };
          verdicts.set(subject.key, v);
          return v;
        },
        async get(key: string, revision?: string) {
          const v = verdicts.get(key);
          if (!v) return undefined;
          if (revision !== undefined && v.revision !== revision) return undefined;
          return v;
        },
      },
      notify(n: { title?: string; message: string; tone?: string }) {
        notices.push(n);
      },
      every() {
        return () => {};
      },
    };

    kernel.services.register("app", { forPlugin: () => scopedApp });
    kernel.register(
      createGithubIssuesPlugin({
        fetchImpl: mockFetch,
      }),
    );
    await kernel.reconcile();

    const getCmd = (id: string) =>
      kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c.id === id)!;
    const hook = kernel.contributions
      .getAll<HookHandler>(HOOK_EXTENSION_POINT)
      .find((h) => h.id === "github-issues.claim-guard")!;

    await getCmd("github.sync").handler({});
    await getCmd("github.start").handler({
      number: 42,
      delivery: "merge_if_safe",
    });
    const sess = startedSessions[0]!;
    expect(sess.metadata.deliveryTarget).toBe("auto");
    expect(sess.prompt).toContain("mira github merge-gate");

    // Push feature branch and create PR are allowed; push main is blocked
    expect(
      (
        await hook.run({
          phase: "tool.before",
          sessionId: sess.id,
          toolName: "bash",
          command: "git push -u origin issue-42",
        })
      ).allow,
    ).toBe(true);
    expect(
      (
        await hook.run({
          phase: "tool.before",
          sessionId: sess.id,
          toolName: "bash",
          command: "gh pr create -t 'Fix #42'",
        })
      ).allow,
    ).toBe(true);
    expect(
      (
        await hook.run({
          phase: "tool.before",
          sessionId: sess.id,
          toolName: "bash",
          command: "git push origin main",
        })
      ).allow,
    ).toBe(false);

    const noticesBefore = notices.length;
    // 1. No verdict yet -> the guard evaluates the current head inline; no high-risk hit -> merge allowed
    const noVerdict = await hook.run({
      phase: "tool.before",
      sessionId: sess.id,
      toolName: "bash",
      command: "gh pr merge 77 --squash",
    });
    expect(noVerdict.allow).toBe(true);
    expect(prComments.length).toBe(1);
    expect(
      (
        await hook.run({
          phase: "tool.before",
          sessionId: sess.id,
          toolName: "bash",
          command: "gh pr merge 77 --auto --squash",
        })
      ).allow,
    ).toBe(true);

    // 2. github.merge-gate re-evaluates and UPDATES the same comment; allowed -> canMerge, no notice
    const gateRes = (await getCmd("github.merge-gate").handler({
      prNumber: 77,
    })) as { ok: boolean; allowed: boolean; canMerge: boolean; commentAction: string };
    expect(gateRes.ok).toBe(true);
    expect(gateRes.allowed).toBe(true);
    expect(gateRes.canMerge).toBe(true);
    expect(gateRes.commentAction).toBe("updated");
    expect(prComments.length).toBe(1);
    expect(notices.length).toBe(noticesBefore);

    // 3. New head hits a high-risk rule -> guard blocks and points at the approval request
    currentPrHeadSha = "sha_v2_9999999999";
    nextVerdictAllowed = false;
    const highRisk = await hook.run({
      phase: "tool.before",
      sessionId: sess.id,
      toolName: "bash",
      command: "gh pr merge 77 --squash",
    });
    expect(highRisk.allow).toBe(false);
    expect(highRisk.ruleId).toBe("delivery-target.auto.high-risk");
    expect(highRisk.reason).toContain("mira github merge-gate request 77");
    expect(highRisk.reason).toContain("Do not retry `gh pr merge`");
    expect(highRisk.reason).toContain("do not dispatch another agent to merge");
    expect(highRisk.reason).toContain("do not look up or modify guard configuration");
    expect(highRisk.reason).toContain('read("team://guard")');
    expect(highRisk.reason).not.toContain("mira change gate policy get");
    expect(
      (
        await hook.run({
          phase: "tool.before",
          sessionId: sess.id,
          toolName: "bash",
          command: "gh pr merge 77 --auto --squash",
        })
      ).allow,
    ).toBe(false);

    // 4. github.merge-gate on the blocked head: canMerge=false, still one comment, user is notified
    const blockedRes = (await getCmd("github.merge-gate").handler({
      prNumber: 77,
    })) as { allowed: boolean; canMerge: boolean; commentAction: string; message: string };
    expect(blockedRes.allowed).toBe(false);
    expect(blockedRes.canMerge).toBe(false);
    expect(blockedRes.message).toContain("mira github merge-gate request 77");
    expect(prComments.length).toBe(1);
    expect(prComments[0]!.body).toContain("Matched high-risk rules");
    expect(notices.length).toBe(noticesBefore + 1);
    expect(notices[noticesBefore]!.title).toContain("PR #77");
  });

  it("includes migration split, approval request, and anti-retry guidance in auto prompt and guard reasons", () => {
    const prompt = buildDeliveryTargetPromptInstruction("auto");
    expect(prompt).toContain("仅迁移 PR");
    expect(prompt).toContain("业务代码 PR");
    expect(prompt).toContain("mira github merge-gate request");
    expect(prompt).toContain("不要重试 `gh pr merge`");
    expect(prompt).toContain("不要派其它代理代为合并");
    expect(prompt).toContain("不要查找或修改守卫配置");
    expect(prompt).toContain('read("team://guard")');
    expect(prompt).not.toContain("mira change gate policy get");

    const guardRes = evaluateDeliveryTargetGuard(
      "auto",
      "gh pr merge 88 --squash",
    );
    expect(guardRes.allow).toBe(false);
    expect(guardRes.reason).toContain("Do not retry `gh pr merge`");
    expect(guardRes.reason).toContain("do not dispatch another agent to merge");
    expect(guardRes.reason).toContain("do not look up or modify guard configuration");
    expect(guardRes.reason).toContain('read("team://guard")');
    expect(guardRes.reason).not.toContain("mira change gate policy get");
  });

  it("passes rigorPredictionInput and issueLabels on start & start-batch --delivery pr without blocking gh pr create", async () => {
    const env = setupDeliveryTestEnv({ defaultDeliveryTarget: "auto" });
    await env.kernel.reconcile();
    await env.getCmd("github.sync").handler({});

    const batchRes = (await env.getCmd("github.start-batch").handler({
      numbers: "42",
      mode: "team-session",
      delivery: "pr",
      rigor: "strict",
      shape: "boost",
      prompt: "Touch db/migration/V99__add_col.sql",
    })) as { ok: boolean; data?: { sessionId: string; deliveryTarget: string } };
    expect(batchRes.ok).toBe(true);
    expect(batchRes.data?.deliveryTarget).toBe("pr");

    const sess = env.startedSessions.find((s) => s.id === batchRes.data?.sessionId)!;
    expect(sess).toBeDefined();
    expect(sess.rigor).toBe("strict");
    expect(sess.shape).toBe("boost");
    expect(sess.metadata.deliveryTarget).toBe("pr");
    expect(sess.metadata.issueLabels).toEqual(["enhancement"]);
    expect(sess.rigorPredictionInput?.source).toBe("github-start-batch");
    expect(sess.rigorPredictionInput?.text).toContain("db/migration/V99__add_col.sql");
    expect(sess.rigorPredictionInput?.labels).toEqual(["enhancement"]);
    expect(sess.prompt).toContain('read("team://rigor")');
    expect(sess.prompt).toContain("严禁把核验甩给人工评审");

    // `gh pr create` must NOT be blocked under delivery=pr, while `gh pr merge` stays blocked
    const hook = env.getHook();
    const createAllowed = await hook.run({
      phase: "tool.before",
      sessionId: sess.id,
      toolName: "bash",
      command: 'gh pr create --title "Migration PR" --body "Closes #42"',
    });
    expect(createAllowed.allow).toBe(true);

    const mergeBlocked = await hook.run({
      phase: "tool.before",
      sessionId: sess.id,
      toolName: "bash",
      command: "gh pr merge 101 --squash",
    });
    expect(mergeBlocked.allow).toBe(false);
    expect(mergeBlocked.ruleId).toBe("delivery-target.pr.no-merge");
  });
});
