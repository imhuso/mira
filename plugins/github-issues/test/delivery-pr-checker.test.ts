import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import {
  SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
  type SessionDeliveryPrChecker,
} from "@mira/ui-api";
import { createGithubIssuesPlugin } from "../src/index.ts";

const SHA = "842943e21add3cdaf394409daf38ec5530b7d051";
const input = {
  repoRoot: "/tmp/repo",
  worktreePath: "/tmp/repo",
  branch: "mira/agent-task-1",
  headSha: SHA,
  remoteUrl: "https://github.com/acme/demo.git",
};

async function makeChecker(byCommit: () => Response) {
  const fetchImpl = (async (url: string | URL | Request) =>
    String(url).includes(`/commits/${SHA}/pulls`)
      ? byCommit()
      : new Response("[]", { status: 200 })) as typeof fetch;
  const kernel = createKernel({
    pluginsConfig: {
      plugins: [{ id: "github-issues", enabled: true, config: { repo: "acme/demo" } }],
    },
  });
  kernel.services.register("app", {
    forPlugin: () => ({
      sessions: { get: () => undefined },
      workspaces: { getDefault: async () => ({ path: "/tmp/repo" }) },
      views: { invalidate: () => {} },
      events: { on: () => () => {} },
      storage: { get: async () => undefined, set: async () => {}, list: async () => [] },
      notify: () => {},
      every: () => () => {},
    }),
  });
  kernel.register(createGithubIssuesPlugin({ fetchImpl }));
  await kernel.reconcile();
  const [checker] = kernel.contributions.getAll<SessionDeliveryPrChecker>(
    SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
  );
  return { kernel, checker: checker! };
}

describe("delivery PR checker falls back to the HEAD commit", () => {
  it("finds the PR whose head is HEAD and ignores PRs that merely contain it", async () => {
    const pull = (number: number, sha: string) => ({
      number,
      state: "closed",
      merged_at: "2026-12-22T04:15:58Z",
      head: { sha },
    });
    let pulls = [pull(1, "f".repeat(40)), pull(3215, SHA)];
    const { kernel, checker } = await makeChecker(
      () => new Response(JSON.stringify(pulls), { status: 200 }),
    );
    expect(await checker.check(input)).toMatchObject({
      number: 3215,
      state: "merged",
      headSha: SHA,
    });
    pulls = [pull(1, "f".repeat(40))];
    expect(await checker.check(input)).toBeNull();
    await kernel.dispose();
  });

  it("treats a commit unknown to GitHub as no PR and fails closed on other errors", async () => {
    let status = 422;
    const { kernel, checker } = await makeChecker(() => new Response("{}", { status }));
    expect(await checker.check(input)).toBeNull();
    status = 500;
    await expect(checker.check(input)).rejects.toThrow("HTTP 500");
    await kernel.dispose();
  });
});
