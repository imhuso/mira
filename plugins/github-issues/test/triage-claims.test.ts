import { describe, expect, it, vi } from "vitest";
import {
  claimKindOf,
  formatClaimMessage,
  GithubClaimEngine,
  parseClaimMessage,
} from "../src/claims.ts";
import { synthesizeWorkflowPolicy } from "../src/policy.ts";

const MINUTE = 60_000;
const repo = { owner: "acme", repo: "platform", slug: "acme/platform" };
const policy = synthesizeWorkflowPolicy({
  claimMode: "local",
  claimRefPrefix: "claims/issue-",
  claimLeaseMinutes: 60,
  autoClaimOnStart: true,
  maxActiveClaimsPerSession: 1,
  claimBudgetMinutes: 0,
  enforceClaimGuard: false,
  checkBlockedDependencies: false,
  blockingLabels: "",
  overlapBaseBranch: "",
  syncStatusLabels: false,
  statusLabelMap: "",
}).policy;

function makeEngine(kv = new Map<string, unknown>()) {
  return new GithubClaimEngine({
    fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch,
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
}

describe("复核锁（triage claim）", () => {
  it("锁消息写入 mode 行，旧记录缺省按 work 解析", () => {
    const meta = { repoSlug: "acme/platform", issueNumber: 7 };
    const base = {
      sessionId: "sess_a",
      ownerToken: "tok",
      holderLabel: "mira",
      acquiredAt: "2026-12-12T00:00:00.000Z",
      since: "2026-12-12T00:00:00.000Z",
      expiresAt: "2026-12-12T00:30:00.000Z",
    };
    const msg = formatClaimMessage({ ...base, kind: "triage" });
    expect(msg).toContain("mode=triage");
    expect(claimKindOf(parseClaimMessage(msg, meta)!)).toBe("triage");

    const legacy = formatClaimMessage(base).replace(/^mode=.*\n?/m, "");
    expect(legacy).not.toContain("mode=");
    expect(claimKindOf(parseClaimMessage(legacy, meta)!)).toBe("work");
  });

  it("复核锁租期 30 分钟，跳过路径与在途上限检查", async () => {
    const engine = makeEngine();
    // Session has hit the in-flight limit (1 work lock)
    expect((await engine.acquireClaim({ repo, issueNumber: 1, sessionId: "sess_a", policy })).ok).toBe(true);
    const now = Date.now();
    const triage = await engine.acquireClaim({
      repo,
      issueNumber: 2,
      sessionId: "sess_a",
      policy,
      kind: "triage",
      paths: ["src/"],
    });
    expect(triage.ok).toBe(true);
    expect(triage.claim?.kind).toBe("triage");
    expect(triage.claim?.paths ?? []).toEqual([]);
    const lease = Date.parse(triage.claim!.expiresAt!) - now;
    expect(lease).toBeGreaterThanOrEqual(30 * MINUTE - 1000);
    expect(lease).toBeLessThanOrEqual(30 * MINUTE + 1000);
  });

  it("已有开工锁或未过期复核锁时拿锁失败；过期复核锁可接管并记 takeover-from", async () => {
    const engine = makeEngine();
    await engine.acquireClaim({ repo, issueNumber: 3, sessionId: "sess_work", policy });
    const onWork = await engine.acquireClaim({ repo, issueNumber: 3, sessionId: "sess_t", policy, kind: "triage" });
    expect(onWork).toMatchObject({ ok: false, code: "ALREADY_CLAIMED" });

    await engine.acquireClaim({ repo, issueNumber: 4, sessionId: "sess_t1", policy, kind: "triage" });
    const busy = await engine.acquireClaim({ repo, issueNumber: 4, sessionId: "sess_t2", policy, kind: "triage" });
    expect(busy).toMatchObject({ ok: false, code: "ALREADY_CLAIMED" });

    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * MINUTE);
    try {
      const taken = await engine.acquireClaim({ repo, issueNumber: 4, sessionId: "sess_t2", policy, kind: "triage" });
      expect(taken.ok).toBe(true);
      expect(taken.claim?.sessionId).toBe("sess_t2");
      expect(taken.takenOverFrom?.sessionId).toBe("sess_t1");
      expect(taken.claim?.takeoverFrom).toContain("sess_t1");
      expect(taken.claim?.kind).toBe("triage");
    } finally {
      clock.mockRestore();
    }
  });

  it("同会话复核锁原地转开工锁，租期按开工规则重算", async () => {
    const engine = makeEngine();
    const triage = await engine.acquireClaim({ repo, issueNumber: 5, sessionId: "sess_a", policy, kind: "triage" });
    const now = Date.now();
    const work = await engine.acquireClaim({ repo, issueNumber: 5, sessionId: "sess_a", policy });
    expect(work.ok).toBe(true);
    expect(work.claim?.kind).toBe("work");
    expect(work.claim?.since).toBe(triage.claim?.since);
    expect(Date.parse(work.claim!.expiresAt!) - now).toBeGreaterThan(50 * MINUTE);
    // Other sessions still cannot acquire it after the conversion
    const other = await engine.acquireClaim({ repo, issueNumber: 5, sessionId: "sess_b", policy, kind: "triage" });
    expect(other.ok).toBe(false);
  });

  it("复核锁续期改写 expires 为当前时间 + 30 分钟；非持有者或令牌不符时失败", async () => {
    const engine = makeEngine();
    const first = await engine.acquireClaim({ repo, issueNumber: 6, sessionId: "sess_a", policy, kind: "triage" });
    const token = first.claim!.ownerToken;
    const later = Date.now() + 20 * MINUTE;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      const renewed = await engine.renewClaim({ repo, issueNumber: 6, sessionId: "sess_a", policy });
      expect(renewed).toMatchObject({ ok: true, renewed: true });
      expect(renewed.claim?.kind).toBe("triage");
      expect(renewed.claim?.ownerToken).toBe(token);
      expect(Date.parse(renewed.claim!.expiresAt!)).toBe(later + 30 * MINUTE);
      expect(Date.parse(renewed.claim!.expiresAt!)).toBeGreaterThan(Date.parse(first.claim!.expiresAt!));

      const otherSession = await engine.renewClaim({ repo, issueNumber: 6, sessionId: "sess_b", policy });
      expect(otherSession).toMatchObject({ ok: false, code: "NOT_OWNER" });
      const badToken = await engine.handoverClaim({
        repo,
        issueNumber: 6,
        sessionId: "sess_a",
        policy,
        fromToken: "stale-token",
        kind: "triage",
      });
      expect(badToken).toMatchObject({ ok: false, code: "NOT_OWNER" });
      const status = await engine.getClaim(repo, 6, policy, { fresh: true });
      expect(status.claim?.expiresAt).toBe(renewed.claim?.expiresAt);
    } finally {
      clock.mockRestore();
    }
  });

  it("解析外部 claim.sh 写的复核锁（无 holder/tool/host），过期后可被复核接管", async () => {
    const raw = [
      "owner=claude-code-a1b2c3d4",
      "session=pi-sess-77",
      "worktree=/Users/alice/demo",
      "at=2026-12-12T00:00:00Z",
      "since=2026-12-12T00:00:00Z",
      "mode=triage",
      "expires=2026-12-12T00:30:00Z",
    ].join("\n");
    const parsed = parseClaimMessage(raw, { repoSlug: "acme/platform", issueNumber: 8 })!;
    expect(parsed).not.toBeNull();
    expect(claimKindOf(parsed)).toBe("triage");
    expect(parsed.sessionId).toBe("pi-sess-77");
    expect(parsed.ownerToken).toBe("claude-code-a1b2c3d4");
    expect(parsed.expiresAt).toBe("2026-12-12T00:30:00Z");

    const kv = new Map<string, unknown>([["localClaims:acme/platform", { "8": { ...parsed, mode: "local" } }]]);
    const engine = makeEngine(kv);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-12T00:20:00Z"));
    try {
      const busy = await engine.acquireClaim({ repo, issueNumber: 8, sessionId: "sess_m", policy, kind: "triage" });
      expect(busy).toMatchObject({ ok: false, code: "ALREADY_CLAIMED" });
      clock.mockReturnValue(Date.parse("2026-12-12T00:31:00Z"));
      const taken = await engine.acquireClaim({ repo, issueNumber: 8, sessionId: "sess_m", policy, kind: "triage" });
      expect(taken.ok).toBe(true);
      expect(taken.claim?.kind).toBe("triage");
      expect(taken.takenOverFrom?.sessionId).toBe("pi-sess-77");
      expect(taken.claim?.takeoverFrom).toBe("claude-code-a1b2c3d4@pi-sess-77");
    } finally {
      clock.mockRestore();
    }
  });
});
