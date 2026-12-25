import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CommandDefinition,
} from "../../../packages/ui-api/src/index.ts";
import { describe, expect, it } from "vitest";
import { createGithubIssuesPlugin } from "../../github-issues/src/index.ts";
import { createIssueBoardPlugin } from "../../issue-board/src/index.ts";

const ISSUES = [
  { number: 1, title: "Blocked by label", labels: ["blocked"] },
  { number: 2, title: "Claimable work", labels: ["feature"] },
  { number: 3, title: "Second work item", labels: ["feature"] },
  { number: 4, title: "Overlapping work", labels: ["feature"] },
];

interface HarnessOptions {
  readonly maxActiveClaimsPerSession?: number;
  readonly conflictPaths?: readonly string[];
}

async function createHarness(options: HarnessOptions = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mira-claim-cmds-"));
  fs.mkdirSync(path.join(cwd, ".git"));
  const kv = new Map<string, unknown>();
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/acme/demo/issues") {
      return Response.json(
        ISSUES.map((issue) => ({
          number: issue.number,
          title: issue.title,
          body: issue.title,
          state: "open",
          html_url: `https://github.com/acme/demo/issues/${issue.number}`,
          updated_at: "2026-12-17T07:00:00Z",
          user: { login: "alice" },
          author_association: "OWNER",
          labels: issue.labels.map((name) => ({ name })),
        })),
      );
    }
    if (url.pathname === "/graphql") {
      const paths = options.conflictPaths ?? [];
      return Response.json({
        data: {
          repository: {
            pullRequests: {
              nodes:
                paths.length === 0
                  ? []
                  : [
                      {
                        number: 9,
                        title: "In-flight work",
                        headRefName: "feat/overlap",
                        files: {
                          nodes: paths.map((item) => ({ path: item })),
                        },
                      },
                    ],
            },
          },
        },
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
            claimMode: "local",
            startClaimPolicy: "check-only",
            enforceClaimGuard: true,
            blockingLabels: "blocked",
            maxActiveClaimsPerSession: options.maxActiveClaimsPerSession ?? 0,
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
  kernel.services.register("app", {
    forPlugin: () => ({
      sessions: {
        get: (id: string) => ({ id }),
        list: () => [],
        start: async () => ({ id: "unused" }),
      },
      workspaces: {
        getDefault: async () => ({ path: cwd }),
        list: async () => [{ path: cwd }],
      },
      views: { invalidate: () => {} },
      events: { on: () => () => {} },
      storage: {
        get: async (key: string) => kv.get(key),
        set: async (key: string, value: unknown) => {
          kv.set(key, value);
        },
      },
      notify: () => {},
      every: () => () => {},
    }),
  });
  kernel.register(createIssueBoardPlugin());
  kernel.register(createGithubIssuesPlugin({ fetchImpl: fakeFetch }));
  await kernel.reconcile();

  const commands = kernel.contributions.getAll<CommandDefinition>(
    COMMAND_CONTRIBUTION_POINT,
  );
  const run = async (id: string, input: Record<string, unknown> = {}) => {
    const command = commands.find((item) => item.id === id);
    if (!command) throw new Error(`missing command ${id}`);
    return (await command.handler(input)) as Record<string, unknown>;
  };
  const toolProviders = kernel.contributions.getAll<{
    id: string;
    listTools: () => readonly { name: string }[];
    callTool: (
      call: { id: string; name: string; arguments: Record<string, unknown> },
      ctx?: Record<string, unknown>,
    ) => Promise<{
      isError?: boolean;
      content: readonly {
        readonly type: string;
        readonly data?: unknown;
      }[];
    }>;
  }>("tool");
  const tools = toolProviders.find(
    (provider) => provider.id === "plugin.issue-board.tools",
  )!;
  const callTool = async (
    name: string,
    args: Record<string, unknown>,
    sessionId = "sess_tools",
  ) => {
    const result = await tools.callTool(
      { id: `call_${name}`, name, arguments: { cwd, ...args } },
      { cwd, metadata: { sessionId } },
    );
    const block = result.content.find((item) => item.type === "json");
    return {
      isError: result.isError === true,
      data: (block?.data ?? {}) as Record<string, unknown>,
    };
  };
  await run("github.sync", { cwd });
  const dispose = async () => {
    await kernel.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  };
  return { cwd, run, callTool, tools, dispose };
}

describe("github claim command bridge alignment", () => {
  it("maps blocking labels, session limits, paths normalization and handover token fallback", async () => {
    const harness = await createHarness({ maxActiveClaimsPerSession: 1 });
    const { cwd, run, callTool, dispose } = harness;
    try {
      const blocked = await run("github.claim.acquire", { number: 1, cwd });
      expect(blocked).toMatchObject({ ok: false, code: "BLOCKING_LABEL" });

      const acquired = await run("github.claim.acquire", {
        number: 2,
        cwd,
        session: "sess_a",
        branch: "fix/2",
        paths: "./src/api/, src/api, src//",
      });
      expect(acquired).toMatchObject({
        ok: true,
        claim: {
          issueNumber: 2,
          repoSlug: "acme/demo",
          sessionId: "sess_a",
          branch: "fix/2",
          paths: ["src/api", "src"],
        },
      });
      const acquiredClaim = acquired.claim;
      const ownerToken =
        acquiredClaim &&
        typeof acquiredClaim === "object" &&
        "ownerToken" in acquiredClaim &&
        typeof acquiredClaim.ownerToken === "string"
          ? acquiredClaim.ownerToken
          : "";
      expect(ownerToken).not.toBe("");

      const status = await run("github.claim.status", { number: 2, cwd });
      expect(status).toMatchObject({
        ok: true,
        claimed: true,
        claim: { sessionId: "sess_a", paths: ["src/api", "src"] },
      });

      const limited = await run("github.claim.acquire", {
        number: 3,
        cwd,
        session: "sess_a",
      });
      expect(limited).toMatchObject({
        ok: false,
        code: "SESSION_LIMIT_REACHED",
      });

      const missingToken = await run("github.claim.handover", {
        number: 2,
        cwd,
        session: "sess_b",
      });
      expect(missingToken).toMatchObject({
        ok: false,
        code: "NOT_OWNER",
        conflictHolder: { sessionId: "sess_a" },
      });

      const handedOver = await run("github.claim.handover", {
        number: 2,
        cwd,
        session: "sess_b",
        fromToken: ownerToken,
      });
      expect(handedOver).toMatchObject({
        ok: true,
        claim: { issueNumber: 2, sessionId: "sess_b" },
      });

      const forced = await run("github.claim.handover", {
        number: 2,
        cwd,
        session: "sess_c",
        force: true,
      });
      expect(forced).toMatchObject({
        ok: true,
        claim: { issueNumber: 2, sessionId: "sess_c" },
      });

      const released = await run("github.claim.release", {
        number: 2,
        cwd,
        session: "sess_c",
      });
      expect(released).toMatchObject({ ok: true });

      const afterRelease = await run("github.claim.status", { number: 2, cwd });
      expect(afterRelease).toMatchObject({ ok: true, claimed: false, claim: null });

      const second = await run("github.claim.acquire", {
        number: 3,
        cwd,
        session: "sess_a",
      });
      expect(second).toMatchObject({
        ok: true,
        claim: { issueNumber: 3, sessionId: "sess_a" },
      });

      const toolStatus = await callTool(
        "issue_claim",
        { action: "status", issueNumber: 3 },
        "sess_a",
      );
      expect(toolStatus.isError).toBe(false);
      expect(toolStatus.data).toMatchObject({
        claimed: true,
        ownedByCurrentSession: true,
        claim: { issueNumber: 3, sessionId: "sess_a" },
      });
    } finally {
      await dispose();
    }
  });

  it("maps path overlap for commands and tools and keeps the legacy tool alias working", async () => {
    const { cwd, run, callTool, tools, dispose } = await createHarness({
      conflictPaths: ["src/api/feature.ts"],
    });
    try {
      expect((await tools.listTools()).map((tool) => tool.name)).toEqual([
        "issue_claim",
      ]);
      const overlap = await run("github.claim.acquire", {
        number: 4,
        cwd,
        session: "sess_overlap",
        paths: "./src/api/",
      });
      expect(overlap).toMatchObject({ ok: false, code: "PATH_OVERLAP" });

      const toolOverlap = await callTool(
        "issue_claim",
        { action: "acquire", issueNumber: 4, paths: "src/api" },
        "sess_overlap",
      );
      expect(toolOverlap.isError).toBe(true);
      expect(toolOverlap.data).toMatchObject({
        ok: false,
        code: "PATH_OVERLAP",
      });

      const legacyAlias = await callTool(
        "github_issue_claim",
        {
          action: "acquire",
          issueNumber: 4,
          paths: "src/api/",
          allowOverlap: "shared directory agreed",
        },
        "sess_overlap",
      );
      expect(legacyAlias.isError).toBe(false);
      expect(legacyAlias.data).toMatchObject({
        ok: true,
        claim: {
          issueNumber: 4,
          sessionId: "sess_overlap",
          paths: ["src/api"],
        },
      });

      const status = await run("github.claim.status", { number: 4, cwd });
      expect(status).toMatchObject({
        ok: true,
        claimed: true,
        claim: { issueNumber: 4, sessionId: "sess_overlap" },
      });
    } finally {
      await dispose();
    }
  });
});
