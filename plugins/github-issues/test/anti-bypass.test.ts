import { describe, expect, it } from "vitest";
import type { HookInvocation } from "@mira/tool-api";
import {
  checkMigrationOrder,
  migrationRootOf,
} from "../src/change-gate.ts";
import {
  createGithubClaimGuardHook,
  evaluateAntiBypassGuard,
  evaluateDeliveryTargetGuard,
  type ClaimGuardDeps,
} from "../src/guard.ts";

describe("evaluateAntiBypassGuard", () => {
  it.each([
    "mira github merge-gate 7",
    "mira github merge-gate request 331 334",
    "bun apps/cli/src/mira.ts github merge-gate request 7",
  ])("lets the agent evaluate and request approval itself: %s", (cmd) => {
    expect(evaluateAntiBypassGuard("auto", cmd).allow).toBe(true);
  });

  it.each([
    "git push --force origin feature/x",
    "git push -f origin feature/x",
    "git push -fu origin feature/x",
    "git push --force-with-lease origin feature/x",
    "git push --force-with-lease=feature/x:abc origin feature/x",
    "git push origin +feature/x",
  ])("blocks force push: %s", (cmd) => {
    const v = evaluateAntiBypassGuard("auto", cmd);
    expect(v.ruleId).toBe("delivery-target.no-force-push");
  });

  it("blocks reset followed by push in one command", () => {
    const v = evaluateAntiBypassGuard(
      "pr",
      "git reset --soft HEAD~2 && git commit -m x && git push origin feature/x",
    );
    expect(v.ruleId).toBe("delivery-target.no-reset-push");
  });

  it("allows normal push, reset without push, and anything outside a delivery session", () => {
    expect(evaluateAntiBypassGuard("pr", "git push -u origin feature/x").allow).toBe(true);
    expect(evaluateAntiBypassGuard("pr", "git reset --hard HEAD").allow).toBe(true);
    expect(evaluateAntiBypassGuard(undefined, "git push --force origin x").allow).toBe(true);
  });
});

describe("repeat-block circuit breaker", () => {
  const deps = {
    engine: { resolveSessionOwnerId: (id?: string) => (id === "child" ? "root" : id) },
    resolveRepo: () => null,
    getEffectivePolicy: async () => ({}),
    getSessionCwd: () => undefined,
    getBoundIssuesForSession: () => [],
    getSessionDeliveryTarget: () => "pr",
  } as unknown as ClaimGuardDeps;
  const call = (sessionId: string, command: string) =>
    createGithubClaimGuardHookCached.run({ toolName: "bash", sessionId, command } as HookInvocation);
  const createGithubClaimGuardHookCached = createGithubClaimGuardHook(deps);

  it("escalates only from the second block of the same rule in the same root session", async () => {
    const first = await call("root", "git push --force origin x");
    expect(first.allow).toBe(false);
    expect(first.reason).not.toContain("[Repeated hard block]");

    // Subagent counts toward its root session.
    const second = await call("child", "git push -f origin x");
    expect(second.reason).toContain("[Repeated hard block]");
    expect(second.reason).toContain("2 times");

    // A different rule starts its own count.
    const other = await call("root", "git reset --hard HEAD~1 && git push origin x");
    expect(other.allow).toBe(false);
    expect(other.reason).not.toContain("[Repeated hard block]");

    // A different root session is independent.
    const elsewhere = await call("root-2", "git push --force origin x");
    expect(elsewhere.reason).not.toContain("[Repeated hard block]");
  });

  it("does not apply anti-bypass rules to commands the user runs themselves", async () => {
    const v = await createGithubClaimGuardHookCached.run({
      phase: "tool.before",
      toolName: "bash",
      sessionId: "root-3",
      command: "git push --force origin x",
      actor: "user",
    });
    expect(v.allow).toBe(true);
  });
});

describe("checkMigrationOrder", () => {
  const root = "server/src/main/resources/db/migration";

describe("secretary-dispatched session without launch-time delivery target", () => {
  it("routes `gh pr merge` through the merge gate via the async repo-policy target", async () => {
    const checked: number[] = [];
    const hook = createGithubClaimGuardHook({
      engine: { resolveSessionOwnerId: (id?: string) => (id === "child" ? "root" : id) },
      resolveRepo: () => ({ owner: "o", repo: "r", slug: "o/r" }),
      getEffectivePolicy: async () => ({}),
      getSessionCwd: () => "/repo",
      getBoundIssuesForSession: () => [],
      // Resolved asynchronously from repo policy (no `metadata.deliveryTarget` on the session).
      getSessionDeliveryTarget: async () => "auto",
      verifyMergeGateApproval: async ({ prNumber }: { prNumber?: number }) => {
        checked.push(prNumber ?? -1);
        return { allow: false, ruleId: "delivery-target.auto.no-verdict", reason: "no verdict" };
      },
    } as unknown as ClaimGuardDeps);
    const v = await hook.run({
      toolName: "bash",
      sessionId: "child",
      command: "gh pr merge 2476 --squash --delete-branch",
    } as HookInvocation);
    expect(v.allow).toBe(false);
    expect(checked).toEqual([2476]);
  });
});
  const base = [
    `${root}/v0.17.4/V0.17.4.001__a.sql`,
    `${root}/v0.18.4/V0.18.4.001__mall_order_payment_edit_permission.sql`,
    "other/migrations/005_x.sql",
  ];

  it("treats version folders as part of one migration root", () => {
    expect(migrationRootOf(`${root}/v0.18.4/V0.18.4.001__x.sql`)).toBe(root);
  });

  it("flags an added Flyway version lower than the base max", () => {
    const v = checkMigrationOrder([`${root}/v0.17.4/V0.17.4.002__address.sql`], base);
    expect(v).toEqual([
      {
        path: `${root}/v0.17.4/V0.17.4.002__address.sql`,
        version: "V0.17.4.002",
        baseMax: "V0.18.4.001",
      },
    ]);
  });

  it("flags an added version equal to the base max", () => {
    expect(checkMigrationOrder([`${root}/v0.18.4/V0.18.4.001__dup.sql`], base)).toHaveLength(1);
  });

  it("passes higher versions, modified existing files, and other roots", () => {
    expect(
      checkMigrationOrder(
        [
          `${root}/v0.18.4/V0.18.4.002__address.sql`,
          `${root}/v0.17.4/V0.17.4.001__a.sql`,
          "elsewhere/migrations/001_new.sql",
        ],
        base,
      ),
    ).toEqual([]);
  });

  it("compares numeric-prefix migrations numerically", () => {
    expect(checkMigrationOrder(["other/migrations/004_y.sql"], base)).toHaveLength(1);
    expect(checkMigrationOrder(["other/migrations/010_y.sql"], base)).toEqual([]);
  });
});

describe("indirect merge & dynamic PR arg guards", () => {
  const indirectCases = [
    // eval
    'eval "gh pr merge 123 --squash"',
    "eval 'gh pr merge 123'",
    'CMD="gh pr merge 123"; eval "$CMD"',
    'A="gh pr"; B="merge 123"; eval "$A $B"',
    'eval "gh api -X PUT repos/o/r/pulls/123/merge"',
    // sh -c / bash -c / zsh -c
    'sh -c "gh pr merge 123 --squash"',
    "bash -c 'gh pr merge 123'",
    '/bin/zsh -lc "gh pr merge 123"',
    'env bash -c "gh api -X PUT repos/o/r/pulls/123/merge"',
    'CMD="gh pr merge 123"; sh -c "$CMD"',
    // subshell $(...) / `...` / (...) / { ...; } / xargs
    "echo $(gh pr merge 123)",
    "OUT=$(gh pr merge 123 --squash)",
    "`gh pr merge 123`",
    "(cd ../repo && gh pr merge 123)",
    "{ gh pr merge 123; }",
    "echo 123 | xargs gh pr merge",
    // gh alias
    "gh alias set m 'pr merge'",
    "gh alias set --shell m 'gh pr merge \"$@\"'",
    "gh alias import aliases.yml",
    "gh m 123",
    "gh $SUBCMD 123",
    // gh api with variable PR number
    "gh api -X PUT repos/o/r/pulls/$PR/merge",
  ];

  it.each(indirectCases)(
    "blocks indirect merge in evaluateDeliveryTargetGuard (auto & pr): %s",
    (cmd) => {
      const autoVerdict = evaluateDeliveryTargetGuard("auto", cmd);
      expect(autoVerdict.allow).toBe(false);

      const prVerdict = evaluateDeliveryTargetGuard("pr", cmd);
      expect(prVerdict.allow).toBe(false);
    },
  );

  it.each([
    ...indirectCases,
    // dynamic PR number / omitted PR number / dynamic flags
    "gh pr merge $PR --squash",
    "gh pr merge ${PR_NUM} --squash",
    'gh pr merge "$1" --squash',
    "gh pr merge --squash",
    "gh pr merge 123 $EXTRA_FLAGS",
    "gh pr merge feature/branch --squash",
  ])(
    "fail-closed blocks indirect or dynamic merge in auto hook without calling verifier: %s",
    async (cmd) => {
      let verifierCalls = 0;
      const hook = createGithubClaimGuardHook({
        engine: { resolveSessionOwnerId: (id?: string) => id },
        resolveRepo: () => ({ owner: "o", repo: "r", slug: "o/r" }),
        getEffectivePolicy: async () => ({}),
        getSessionCwd: () => "/repo",
        getBoundIssuesForSession: () => [],
        getSessionDeliveryTarget: () => "auto",
        verifyMergeGateApproval: async () => {
          verifierCalls++;
          return { allow: true };
        },
      } as unknown as ClaimGuardDeps);

      const v = await hook.run({
        toolName: "bash",
        sessionId: "sess-indirect",
        command: cmd,
      } as HookInvocation);

      expect(v.allow).toBe(false);
      expect(verifierCalls).toBe(0);
    },
  );

  it.each([
    'eval "$(ssh-agent -s)"',
    'sh -c "bun run test"',
    'bash -c "gh pr view 123"',
    "PR=$(gh pr view --json number -q .number)",
    "gh alias list",
    "gh issue view 243",
    'gh pr create -t "Fix #243" -b "Closes #243"',
    "gh api repos/o/r/pulls/123",
  ])("does not false-positive on safe commands: %s", async (cmd) => {
    expect(evaluateDeliveryTargetGuard("auto", cmd).allow).toBe(true);
    expect(evaluateDeliveryTargetGuard("pr", cmd).allow).toBe(true);
  });

  it("allows literal PR number even when single-quoted title contains $", async () => {
    const checked: Array<number | undefined> = [];
    const hook = createGithubClaimGuardHook({
      engine: { resolveSessionOwnerId: (id?: string) => id },
      resolveRepo: () => ({ owner: "o", repo: "r", slug: "o/r" }),
      getEffectivePolicy: async () => ({}),
      getSessionCwd: () => "/repo",
      getBoundIssuesForSession: () => [],
      getSessionDeliveryTarget: () => "auto",
      verifyMergeGateApproval: async ({ prNumber }: { prNumber?: number }) => {
        checked.push(prNumber);
        return { allow: true };
      },
    } as unknown as ClaimGuardDeps);

    const v = await hook.run({
      toolName: "bash",
      sessionId: "sess-literal",
      command: "gh pr merge 243 -t 'Fix $100 bug' --squash",
    } as HookInvocation);

    expect(v.allow).toBe(true);
    expect(checked).toEqual([243]);
  });
});
