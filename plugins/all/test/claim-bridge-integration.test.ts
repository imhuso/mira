import { createKernel } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CommandDefinition,
} from "../../../packages/ui-api/src/index.ts";
import { describe, expect, it } from "vitest";
import { createGithubIssuesPlugin } from "../../github-issues/src/index.ts";
import { createIssueBoardPlugin } from "../../issue-board/src/index.ts";

describe("issue-board claim bridge with github-issues", () => {
  it("maintains 1-to-N session-issue & PR bindings across team-session batch start, subagent PR capture, sequential PR guard, and auto-start dynamic claims", async () => {
    const kv = new Map<string, unknown>();
    const startedPrompts: string[] = [];
    const liveSessions = new Map<
      string,
      {
        id: string;
        parentSessionId?: string;
        cwd: string;
        projectCwd?: string;
        status: "idle" | "running" | "error" | "disposed";
        metadata?: Record<string, unknown>;
      }
    >();
    const eventListeners = new Map<string, Array<(payload: unknown) => void>>();

    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/acme/demo/issues") {
        return Response.json([
          {
            number: 101,
            title: "Fix batch binding metadata",
            body: "Support multiple issues per session",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/101",
            updated_at: "2026-12-06T01:00:00Z",
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [{ name: "bug" }],
          },
          {
            number: 102,
            title: "Route PRs to matching issue",
            body: "Parse Closes #N in PR body",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/102",
            updated_at: "2026-12-06T01:05:00Z",
            user: { login: "bob" },
            author_association: "MEMBER",
            labels: [{ name: "feature" }],
          },
          {
            number: 103,
            title: "Bind auto-start claimed issues",
            body: "Update session sources on acquire",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/103",
            updated_at: "2026-12-06T01:10:00Z",
            user: { login: "carol" },
            author_association: "COLLABORATOR",
            labels: [{ name: "feature" }],
          },
        ]);
      }
      if (url.pathname === "/repos/acme/demo/pulls/201") {
        return Response.json({
          number: 201,
          title: "fix: batch metadata (#101)",
          body: "Closes #101",
          html_url: "https://github.com/acme/demo/pull/201",
          state: "open",
          head: { ref: "issue-101" },
        });
      }
      if (url.pathname === "/repos/acme/demo/pulls/202") {
        return Response.json({
          number: 202,
          title: "feat: PR routing",
          body: "Fixes #102",
          html_url: "https://github.com/acme/demo/pull/202",
          state: "open",
          head: { ref: "issue-102" },
        });
      }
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
              startClaimPolicy: "check-only",
              enforceClaimGuard: true,
              claimMode: "local",
            },
          },
          {
            id: "issue-board",
            enabled: true,
            config: { leaseMinutes: 60 },
          },
        ],
      },
    });

    let seq = 0;
    kernel.services.register("app", {
      forPlugin: () => ({
        sessions: {
          get: (id: string) => liveSessions.get(id),
          list: () => [...liveSessions.values()],
          start: async (opts: Record<string, unknown>) => {
            seq += 1;
            startedPrompts.push(String(opts.prompt ?? ""));
            const snap = {
              id: `sess_multi_${seq}`,
              cwd: String(opts.cwd),
              projectCwd: String(opts.cwd),
              status: "running" as const,
              metadata: { ...((opts.metadata as Record<string, unknown>) ?? {}) },
            };
            liveSessions.set(snap.id, snap);
            return snap;
          },
          updateMetadata: async (
            sessionId: string,
            patch: Record<string, unknown>,
          ) => {
            const cur = liveSessions.get(sessionId);
            if (cur) {
              cur.metadata = { ...(cur.metadata ?? {}), ...patch };
            }
          },
        },
        workspaces: {
          getDefault: async () => ({ path: "/tmp/mira-multi-ws" }),
        },
        views: { invalidate: () => {} },
        events: {
          on: (topic: string, handler: (payload: unknown) => void) => {
            const arr = eventListeners.get(topic) ?? [];
            arr.push(handler);
            eventListeners.set(topic, arr);
            return () => {};
          },
        },
        storage: {
          get: async (k: string) => kv.get(k),
          set: async (k: string, v: unknown) => {
            kv.set(k, v);
          },
        },
        notify: () => {},
        every: () => () => {},
      }),
    });

    kernel.register(createIssueBoardPlugin());
    kernel.register(createGithubIssuesPlugin({ fetchImpl: fakeFetch }));
    await kernel.reconcile();

    const cmds = kernel.contributions.getAll<CommandDefinition>(
      COMMAND_CONTRIBUTION_POINT,
    );
    const syncCmd = cmds.find((c) => c.id === "github.sync")!;
    const startBatchCmd = cmds.find((c) => c.id === "github.start-batch")!;
    const startAutoCmd = cmds.find((c) => c.id === "github.start-auto")!;
    const doneCmd = cmds.find((c) => c.id === "github.done")!;
    const showCmd = cmds.find((c) => c.id === "github.show")!;
    const toolProviders = kernel.contributions.getAll<{
      id: string;
      listTools: () =>
        | readonly { name: string }[]
        | Promise<readonly { name: string }[]>;
      callTool: (
        call: { id: string; name: string; arguments: Record<string, unknown> },
        ctx?: Record<string, unknown>,
      ) => Promise<{ isError?: boolean }>;
    }>("tool");
    const tools = toolProviders.find(
      (provider) => provider.id === "plugin.issue-board.tools",
    )!;
    const githubTools = toolProviders.find(
      (provider) => provider.id === "plugin.github-issues.tools",
    )!;
    const guard = kernel.contributions.getAll<{
      id: string;
      run: (
        input: Record<string, unknown>,
      ) => Promise<{ allow: boolean; ruleId?: string; reason?: string }>;
    }>("hook")[0]!;

    // With issue-board active, `issue_claim` is provided by issue-board and the legacy tool is hidden.
    expect((await tools.listTools()).map((t) => t.name)).toContain("issue_claim");
    expect((await githubTools.listTools()).map((t) => t.name)).not.toContain(
      "github_issue_claim",
    );

    await syncCmd.handler({});

    // 1. Start batch team-session for #101 & #102 (check-only claim policy so claims happen sequentially)
    const batchRes = (await startBatchCmd.handler({
      numbers: "101,102",
      mode: "team-session",
    })) as { ok: boolean; data?: { sessionId: string } };
    expect(batchRes.ok).toBe(true);
    const batchSid = batchRes.data!.sessionId;
    const initSources = liveSessions.get(batchSid)?.metadata?.sources as Array<{
      itemId: string;
      workStatus?: string;
    }>;
    expect(initSources.map((s) => s.itemId)).toEqual([
      "github:acme/demo#101",
      "github:acme/demo#102",
    ]);

    // Unclaimed task dispatch points at `issue_claim` when issue-board owns it.
    const unclaimedTaskGuard = await guard.run({
      phase: "tool.before",
      sessionId: batchSid,
      cwd: "/tmp/mira-multi-ws",
      toolName: "task",
      args: {
        tasks: [{ agent: "coder", assignment: "Implement fix for #102" }],
      },
    });
    expect(unclaimedTaskGuard.allow).toBe(false);
    expect(unclaimedTaskGuard.ruleId).toBe("claim-guard.unclaimed");
    expect(String(unclaimedTaskGuard.reason)).toContain("`issue_claim`");
    expect(String(unclaimedTaskGuard.reason)).not.toContain("`github_issue_claim`");

    // 2. Claim #101 first (leaving #102 unclaimed so far) -> PR explicitly targeting `Closes #101` is ALLOWED,
    //    whereas a bare `gh pr create --fill` without explicit issue ref checks all bound issues and blocks on #102!
    await tools.callTool(
      {
        id: "tc_101",
        name: "issue_claim",
        arguments: { action: "acquire", issueNumber: 101 },
      },
      { cwd: "/tmp/mira-multi-ws", metadata: { sessionId: batchSid } },
    );

    const scopedPrGuard = await guard.run({
      phase: "tool.before",
      sessionId: batchSid,
      cwd: "/tmp/mira-multi-ws",
      toolName: "bash",
      args: {
        command: 'gh pr create --title "fix: batch metadata" --body "Closes #101"',
      },
    });
    expect(scopedPrGuard.allow).toBe(true);

    const barePrGuard = await guard.run({
      phase: "tool.before",
      sessionId: batchSid,
      cwd: "/tmp/mira-multi-ws",
      toolName: "bash",
      args: { command: "gh pr create --fill" },
    });
    expect(barePrGuard.allow).toBe(false);
    expect(barePrGuard.ruleId).toBe("claim-guard.unclaimed");
    expect(String(barePrGuard.reason)).toContain("`issue_claim`");
    expect(String(barePrGuard.reason)).not.toContain("`github_issue_claim`");

    // 3. Emit PR #201 (`Closes #101`) from root session and PR #202 (`Fixes #102`) from a child subagent!
    liveSessions.set("sub_coder_102", {
      id: "sub_coder_102",
      parentSessionId: batchSid,
      cwd: "/tmp/mira-multi-ws",
      status: "running",
    });
    for (const fn of eventListeners.get("session.event") ?? []) {
      fn({
        sessionId: batchSid,
        event: {
          type: "tool.end",
          output: "https://github.com/acme/demo/pull/201",
        },
      });
      fn({
        sessionId: "sub_coder_102",
        event: {
          type: "tool.end",
          output: "https://github.com/acme/demo/pull/202",
        },
      });
    }
    await new Promise((r) => setTimeout(r, 40));

    const issue101 = (await showCmd.handler({ number: 101 })) as {
      pullRequest?: { number: number };
    };
    const issue102 = (await showCmd.handler({ number: 102 })) as {
      pullRequest?: { number: number };
    };
    expect(issue101.pullRequest?.number).toBe(201);
    expect(issue102.pullRequest?.number).toBe(202);

    // Session metadata retains BOTH bound issues AND aggregates BOTH PRs without overwriting!
    const batchMeta = liveSessions.get(batchSid)?.metadata;
    expect(
      ((batchMeta?.sources ?? []) as Array<{ itemId: string }>).map(
        (s) => s.itemId,
      ),
    ).toEqual(["github:acme/demo#101", "github:acme/demo#102"]);
    expect(batchMeta).toMatchObject({
      issueId: "github:acme/demo#101",
      issueIds: ["github:acme/demo#101", "github:acme/demo#102"],
      issueProviderId: "github",
      issueKey: "acme/demo#101",
      issueKeys: ["acme/demo#101", "acme/demo#102"],
    });
    expect(
      ((batchMeta?.pullRequests ?? []) as Array<{ number: number }>).map(
        (p) => p.number,
      ),
    ).toEqual([201, 202]);

    // Marking #101 done updates #101's workStatus in metadata.sources while keeping #102 in_progress
    expect(JSON.stringify(kv.get("claims") ?? {})).toContain(
      "github:acme/demo#101",
    );
    await doneCmd.handler({ number: 101 });
    expect(JSON.stringify(kv.get("claims") ?? {})).not.toContain(
      "github:acme/demo#101",
    );
    const afterDoneSources = (liveSessions.get(batchSid)?.metadata?.sources ??
      []) as Array<{ itemId: string; workStatus?: string }>;
    expect(afterDoneSources).toEqual([
      expect.objectContaining({
        itemId: "github:acme/demo#101",
        kind: "issue",
        workStatus: "done",
      }),
      expect.objectContaining({
        itemId: "github:acme/demo#102",
        kind: "issue",
        workStatus: "in_progress",
      }),
    ]);

    // 4. `start-auto` session dynamically acquiring #103 replaces `github-auto-start` placeholder with bound #103
    const autoRes = (await startAutoCmd.handler({})) as {
      ok: boolean;
      data?: { sessionId: string };
    };
    const autoSid = autoRes.data!.sessionId;
    expect(
      (liveSessions.get(autoSid)?.metadata?.source as { kind?: string })?.kind,
    ).toBe("github-auto-start");
    const autoPrompt = startedPrompts.at(-1) ?? "";
    expect(autoPrompt).toContain("`issue_claim`");
    expect(autoPrompt).not.toContain("github_issue_claim");

    await tools.callTool(
      {
        id: "tc_103",
        name: "issue_claim",
        arguments: { action: "acquire", issueNumber: 103 },
      },
      { cwd: "/tmp/mira-multi-ws", metadata: { sessionId: autoSid } },
    );

    const autoSources = liveSessions.get(autoSid)?.metadata?.sources as Array<{
      itemId: string;
      kind: string;
      workStatus?: string;
    }>;
    expect(autoSources).toEqual([
      expect.objectContaining({
        itemId: "github:acme/demo#103",
        kind: "issue",
        workStatus: "in_progress",
      }),
    ]);

    await kernel.dispose();
  });
});
