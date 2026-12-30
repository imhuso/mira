import { describe, expect, it, vi } from "vitest";
import type { GithubClaimEngine, IssueClaimRecord, ParsedRepo } from "../src/claims.ts";
import {
  createGithubClaimGuardHook,
  GITHUB_CLAIM_GUARD_CONCURRENCY,
  GITHUB_CLAIM_GUARD_DEADLINE_MS,
  GITHUB_CLAIM_GUARD_HOOK_ID,
  GITHUB_CLAIM_GUARD_HOOK_TIMEOUT_MS,
  type ClaimGuardDeps,
} from "../src/guard.ts";
import { githubIssuesSettingsSchema } from "../src/index.ts";
import { synthesizeWorkflowPolicy } from "../src/policy.ts";

const REPO: ParsedRepo = {
  owner: "acme",
  repo: "platform",
  slug: "acme/platform",
};

const ENFORCED_POLICY = synthesizeWorkflowPolicy(
  githubIssuesSettingsSchema.parse({
    claimMode: "remote",
    enforceClaimGuard: true,
  }),
).policy;

function makeClaim(issueNumber: number, sessionId: string, holderLabel = "Session A"): IssueClaimRecord {
  const nowIso = new Date().toISOString();
  return {
    issueNumber,
    repoSlug: REPO.slug,
    mode: "remote",
    ownerToken: `owner-${sessionId}`,
    sessionId,
    holderLabel,
    kind: "work",
    acquiredAt: nowIso,
    since: nowIso,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  };
}

function createHarness(overrides?: {
  getClaim?: ClaimGuardDeps["getClaim"];
  getEffectivePolicy?: ClaimGuardDeps["getEffectivePolicy"];
  getIssueState?: GithubClaimEngine["getIssueState"];
  resolveRepo?: ClaimGuardDeps["resolveRepo"];
}) {
  const getIssueState = vi.fn<GithubClaimEngine["getIssueState"]>(
    overrides?.getIssueState ??
      (async () => ({
        ok: true,
        state: "open",
        isPullRequest: false,
      })),
  );
  const engine = {
    resolveSessionOwnerId: vi.fn((sessionId?: string) => sessionId),
    getClaim: vi.fn(async () => ({ ok: true, claim: null })),
    getIssueState,
  } as unknown as GithubClaimEngine;

  const resolveRepo = vi.fn<ClaimGuardDeps["resolveRepo"]>(
    overrides?.resolveRepo ?? (() => REPO),
  );
  const getEffectivePolicy = vi.fn<ClaimGuardDeps["getEffectivePolicy"]>(
    overrides?.getEffectivePolicy ?? (async () => ENFORCED_POLICY),
  );
  const getClaim = vi.fn<NonNullable<ClaimGuardDeps["getClaim"]>>(
    overrides?.getClaim ?? (async () => ({ ok: true, claim: null })),
  );

  const hook = createGithubClaimGuardHook({
    engine,
    resolveRepo,
    getEffectivePolicy,
    getSessionCwd: () => "/tmp/acme-platform",
    getBoundIssuesForSession: () => [],
    getClaim,
  });

  return {
    hook,
    engine,
    resolveRepo,
    getEffectivePolicy,
    getClaim,
    getIssueState,
  };
}

describe("github claim guard: role inheritance, concurrency, and timeout", () => {
  it("exempts top-level reviewer role inheriting into tasks[] with 25 issue refs and makes zero queries", async () => {
    const h = createHarness();
    const twentyFiveRefs = Array.from({ length: 25 }, (_, i) => `#${i + 101}`).join(", ");

    const verdict = await h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        agent: "reviewer",
        tasks: [
          {
            name: "评审-批量核对",
            task: `Please review related items: ${twentyFiveRefs}`,
          },
        ],
      },
    });

    expect(verdict.allow).toBe(true);
    expect(h.getClaim).not.toHaveBeenCalled();
    expect(h.getIssueState).not.toHaveBeenCalled();
    expect(h.getEffectivePolicy).not.toHaveBeenCalled();
    expect(h.resolveRepo).not.toHaveBeenCalled();
  });

  it("handles top-level role alias with trimming and mixed case as exempt", async () => {
    const h = createHarness();
    const verdict = await h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        role: "  Security-Reviewer  ",
        tasks: [{ name: "安全审查-检查", task: "Check #11 #12 #13" }],
      },
    });

    expect(verdict.allow).toBe(true);
    expect(h.getClaim).not.toHaveBeenCalled();
    expect(h.getEffectivePolicy).not.toHaveBeenCalled();
  });

  it("blocks non-exempt top-level coder role inheriting into tasks[] when issue is unclaimed", async () => {
    const h = createHarness();
    const verdict = await h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        agent: "coder",
        tasks: [{ name: "编码-修复", task: "Implement fix for #42" }],
      },
    });

    expect(verdict.allow).toBe(false);
    expect(verdict.ruleId).toBe("claim-guard.unclaimed");
    expect(verdict.reason).toContain("#42");
    expect(h.getClaim).toHaveBeenCalledTimes(1);
    expect(h.getClaim).toHaveBeenCalledWith(
      REPO,
      42,
      ENFORCED_POLICY,
      undefined,
      "/tmp/acme-platform",
    );
  });

  it("filters exempt task items in mixed dispatches while checking non-exempt items and shared context", async () => {
    const queried: number[] = [];
    const h = createHarness({
      getClaim: async (_repo, issueNumber) => {
        queried.push(issueNumber);
        if (issueNumber === 8 || issueNumber === 9) {
          return { ok: true, claim: makeClaim(issueNumber, "sess-lead") };
        }
        return { ok: true, claim: null };
      },
    });

    const verdict = await h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        agent: "coder",
        context: "Shared context references #9",
        tasks: [
          { agent: "reviewer", name: "评审-复核", task: "Review #7 thoroughly" },
          { name: "编码-主任务", task: "Fix #8" },
        ],
      },
    });

    expect(verdict.allow).toBe(true);
    expect(queried.sort((a, b) => a - b)).toEqual([8, 9]);
  });

  it("still enforces claim guard when an item overrides top-level exempt role with a non-exempt role", async () => {
    const h = createHarness();
    const verdict = await h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        agent: "reviewer",
        tasks: [
          { name: "评审-检查", task: "Inspect #10" },
          { role: "coder", name: "编码-修改", task: "Implement #15" },
        ],
      },
    });

    expect(verdict.allow).toBe(false);
    expect(verdict.ruleId).toBe("claim-guard.unclaimed");
    expect(verdict.reason).toContain("#15");
    expect(h.getClaim).toHaveBeenCalledTimes(1);
    expect(h.getClaim.mock.calls[0]?.[1]).toBe(15);
  });

  it("deduplicates issue numbers and runs claim lookups with bounded concurrency (>1 and <=4)", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const seenIssues: number[] = [];

    const h = createHarness({
      getClaim: async (_repo, issueNumber) => {
        seenIssues.push(issueNumber);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        return { ok: true, claim: makeClaim(issueNumber, "sess-lead") };
      },
    });

    const twelveRefs = Array.from({ length: 12 }, (_, i) => `#${i + 1}`).join(" ");
    const verdict = await h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        agent: "coder",
        tasks: [
          {
            name: "编码-批量",
            task: `Work on ${twelveRefs} plus duplicates #1 #3 #3 issue-5`,
          },
        ],
      },
    });

    expect(verdict.allow).toBe(true);
    expect(seenIssues).toHaveLength(12);
    expect(new Set(seenIssues).size).toBe(12);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(GITHUB_CLAIM_GUARD_CONCURRENCY);
  });

  it("returns the first blocking verdict in ascending issue order even when later issues resolve faster", async () => {
    const resolvers = new Map<number, (val: { ok: boolean; claim: IssueClaimRecord | null }) => void>();
    const dispatched: number[] = [];

    const h = createHarness({
      getClaim: (_repo, issueNumber) => {
        dispatched.push(issueNumber);
        return new Promise((resolve) => {
          resolvers.set(issueNumber, resolve);
        });
      },
    });

    const runPromise = h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        agent: "coder",
        tasks: [
          {
            name: "编码-多单",
            task: "Fix #1 #2 #3 #4 #5 #6",
          },
        ],
      },
    });

    // Wait for initial batch of 4 workers to dispatch
    await vi.waitFor(() => {
      expect(dispatched).toEqual([1, 2, 3, 4]);
    });

    // #2 resolves first as unclaimed -> must NOT leapfrog #1, and must stop dispatching #5/#6
    resolvers.get(2)!({ ok: true, claim: null });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(dispatched).toEqual([1, 2, 3, 4]);

    // Now #1 resolves as owned by current session -> verdict commits #1 allow then #2 block
    resolvers.get(1)!({ ok: true, claim: makeClaim(1, "sess-lead") });

    const verdict = await runPromise;
    expect(verdict.allow).toBe(false);
    expect(verdict.ruleId).toBe("claim-guard.unclaimed");
    expect(verdict.reason).toContain("#2");
    expect(dispatched).toEqual([1, 2, 3, 4]);

    // Settle remaining background lookups cleanly
    resolvers.get(3)!({ ok: true, claim: makeClaim(3, "sess-lead") });
    resolvers.get(4)!({ ok: true, claim: makeClaim(4, "sess-lead") });
  });

  it("preserves earlier issue's foreign-owner block when a later issue fails faster as unclaimed", async () => {
    const resolvers = new Map<number, (val: { ok: boolean; claim: IssueClaimRecord | null }) => void>();

    const h = createHarness({
      getClaim: (_repo, issueNumber) =>
        new Promise((resolve) => {
          resolvers.set(issueNumber, resolve);
        }),
    });

    const runPromise = h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        agent: "coder",
        tasks: [{ name: "编码-顺位", task: "Fix #1 and #2" }],
      },
    });

    await vi.waitFor(() => {
      expect(resolvers.has(1)).toBe(true);
      expect(resolvers.has(2)).toBe(true);
    });

    // #2 returns unclaimed first, #1 returns foreign-owner second -> #1 must win
    resolvers.get(2)!({ ok: true, claim: null });
    await new Promise((resolve) => setTimeout(resolve, 10));
    resolvers.get(1)!({ ok: true, claim: makeClaim(1, "sess-other", "Other Agent") });

    const verdict = await runPromise;
    expect(verdict.allow).toBe(false);
    expect(verdict.ruleId).toBe("claim-guard.foreign-owner");
    expect(verdict.reason).toContain("#1");
    expect(verdict.reason).toContain("Other Agent");
  });

  it("preserves lookup-failed behavior", async () => {
    const h = createHarness({
      getClaim: async () => ({ ok: false, claim: null, error: "network timeout" }),
    });

    const verdict = await h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "task",
      args: {
        agent: "coder",
        tasks: [{ name: "编码-查询失败", task: "Fix #99" }],
      },
    });

    expect(verdict.allow).toBe(false);
    expect(verdict.ruleId).toBe("claim-guard.lookup-failed");
    expect(verdict.reason).toContain("#99");
    expect(verdict.reason).toContain("network timeout");
  });

  it("checks PR create linkedIssues with fresh:true and deduplication", async () => {
    const calls: Array<{ issueNumber: number; fresh?: boolean }> = [];
    const h = createHarness({
      getClaim: async (_repo, issueNumber, _policy, options) => {
        calls.push({ issueNumber, fresh: options?.fresh });
        return { ok: true, claim: makeClaim(issueNumber, "sess-lead") };
      },
    });

    const verdict = await h.hook.run({
      phase: "tool.before",
      sessionId: "sess-lead",
      cwd: "/tmp/acme-platform",
      toolName: "bash",
      command: 'gh pr create --title "Fixes #20" --body "Closes #20 and fixes #21"',
    });

    expect(verdict.allow).toBe(true);
    expect(calls.map((c) => c.issueNumber).sort((a, b) => a - b)).toEqual([20, 21]);
    expect(calls.every((c) => c.fresh === true)).toBe(true);
  });

  it("returns actionable timeout verdict listing pending issues before the outer hook timeout", async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({
        getClaim: () => new Promise(() => {}),
      });

      expect(h.hook.timeoutMs).toBe(GITHUB_CLAIM_GUARD_HOOK_TIMEOUT_MS);
      expect(GITHUB_CLAIM_GUARD_DEADLINE_MS).toBeLessThan(GITHUB_CLAIM_GUARD_HOOK_TIMEOUT_MS);

      const runPromise = h.hook.run({
        phase: "tool.before",
        sessionId: "sess-timeout",
        cwd: "/tmp/acme-platform",
        toolName: "task",
        args: {
          agent: "coder",
          tasks: [{ name: "编码-超时", task: "Handle #1 and #2" }],
        },
      });

      await vi.advanceTimersByTimeAsync(GITHUB_CLAIM_GUARD_DEADLINE_MS);
      const verdict = await runPromise;

      expect(verdict.allow).toBe(false);
      expect(verdict.ruleId).toBe("claim-guard.timeout");
      expect(verdict.reason).toContain("#1");
      expect(verdict.reason).toContain("#2");
      expect(verdict.reason).toContain("retry");
      expect(verdict.reason).toContain("PR #");
      expect(verdict.reason).not.toContain(GITHUB_CLAIM_GUARD_HOOK_ID);

      // Second timeout in the same session still triggers repeat-block guidance
      const secondPromise = h.hook.run({
        phase: "tool.before",
        sessionId: "sess-timeout",
        cwd: "/tmp/acme-platform",
        toolName: "task",
        args: {
          agent: "coder",
          tasks: [{ name: "编码-再次超时", task: "Handle #1" }],
        },
      });
      await vi.advanceTimersByTimeAsync(GITHUB_CLAIM_GUARD_DEADLINE_MS);
      const secondVerdict = await secondPromise;
      expect(secondVerdict.allow).toBe(false);
      expect(secondVerdict.ruleId).toBe("claim-guard.timeout");
      expect(secondVerdict.reason).toContain("[Repeated hard block]");
    } finally {
      vi.useRealTimers();
    }
  });

  it("explains pre-query hang when timeout occurs before entering issue claim lookups", async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({
        getEffectivePolicy: () => new Promise(() => {}),
      });

      const runPromise = h.hook.run({
        phase: "tool.before",
        sessionId: "sess-policy-hang",
        cwd: "/tmp/acme-platform",
        toolName: "task",
        args: {
          agent: "coder",
          tasks: [{ name: "编码-策略卡住", task: "Fix #33" }],
        },
      });

      await vi.advanceTimersByTimeAsync(GITHUB_CLAIM_GUARD_DEADLINE_MS);
      const verdict = await runPromise;

      expect(verdict.allow).toBe(false);
      expect(verdict.ruleId).toBe("claim-guard.timeout");
      expect(verdict.reason).toContain("before starting issue lookups");
      expect(verdict.reason).toContain("retry");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists all pending issues without truncation when more than 20 issues are pending on timeout", async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({
        getClaim: () => new Promise(() => {}),
      });
      const allNumbers = Array.from({ length: 25 }, (_, i) => i + 1);
      const taskText = allNumbers.map((n) => `#${n}`).join(" ");

      const runPromise = h.hook.run({
        phase: "tool.before",
        sessionId: "sess-timeout-25",
        cwd: "/tmp/acme-platform",
        toolName: "task",
        args: {
          agent: "coder",
          tasks: [{ name: "编码-大批量超时", task: `Handle ${taskText}` }],
        },
      });

      await vi.advanceTimersByTimeAsync(GITHUB_CLAIM_GUARD_DEADLINE_MS);
      const verdict = await runPromise;

      expect(verdict.allow).toBe(false);
      expect(verdict.ruleId).toBe("claim-guard.timeout");
      expect(verdict.reason).toContain(allNumbers.map((n) => `#${n}`).join(", "));
      for (const n of allNumbers) {
        expect(verdict.reason).toContain(`#${n}`);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
