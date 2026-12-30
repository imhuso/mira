import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  IssueDetail,
  IssueProvider,
  IssueProviderClaim,
  IssueScope,
  IssueStartCheckResult,
  IssueSummary,
} from "@mira/issue-api";
import { createIssueAutomationSource } from "../src/automation.ts";
import { ClaimEngine, type ClaimRecord } from "../src/claims.ts";
import type { IssueProviderSource } from "../src/registry.ts";

function makeIssue(
  key: string,
  title: string,
  overrides: Partial<IssueSummary> = {},
): IssueSummary {
  const providerId = overrides.providerId ?? "github";
  const now = new Date().toISOString();
  return {
    id: `${providerId}:${key}`,
    ref: { providerId, key },
    title,
    status: "ready",
    labels: [],
    blockedBy: [],
    providerId,
    updatedAt: now,
    ...overrides,
  };
}

function makeDetail(summary: IssueSummary, body = ""): IssueDetail {
  return {
    ...summary,
    body,
    comments: [],
  };
}

function makeMemoryClaims(initial: Record<string, ClaimRecord> = {}): ClaimEngine {
  const store = new Map<string, unknown>([["claims", initial]]);
  return new ClaimEngine({
    storage: {
      async get<T>(key: string) {
        return store.get(key) as T | undefined;
      },
      async set<T>(key: string, value: T) {
        store.set(key, value);
      },
    },
  });
}

function makeHarness(options: {
  readonly issues: readonly IssueSummary[];
  readonly details?: Readonly<Record<string, IssueDetail>>;
  readonly claims?: readonly IssueProviderClaim[] | null;
  readonly localClaims?: Record<string, ClaimRecord>;
  readonly checkStart?: (key: string) => IssueStartCheckResult;
  readonly claimMechanism?: "git-ref" | "local" | "none";
  readonly providerId?: string;
}) {
  const providerId = options.providerId ?? "github";
  const detailMap = new Map<string, IssueDetail>();
  for (const issue of options.issues) {
    detailMap.set(issue.id, options.details?.[issue.id] ?? makeDetail(issue));
    detailMap.set(issue.ref.key, options.details?.[issue.id] ?? makeDetail(issue));
  }
  for (const [id, detail] of Object.entries(options.details ?? {})) {
    detailMap.set(id, detail);
    detailMap.set(detail.ref.key, detail);
  }

  const provider: IssueProvider = {
    id: providerId,
    label: providerId,
    capabilities: {
      claim: options.claimMechanism ?? "git-ref",
      create: false,
      edit: false,
      comment: false,
      dependencies: false,
      sync: false,
      delivery: "pr",
    },
    async detect() {
      return true;
    },
    async list() {
      return [...options.issues];
    },
    async get(_scope: IssueScope, key: string) {
      const detail = detailMap.get(key);
      if (!detail) throw new Error(`missing issue ${key}`);
      return detail;
    },
    ...(options.claims !== undefined
      ? {
          async listClaims() {
            return options.claims ? [...options.claims] : undefined;
          },
        }
      : {}),
    ...(options.checkStart
      ? {
          async checkStart(_scope: IssueScope, key: string) {
            return options.checkStart!(key);
          },
        }
      : {}),
  };

  const source = {
    all: () => [provider],
    byId: (id: string) => (id === providerId ? provider : undefined),
    detected: async () => [provider],
    listIssues: async (
      _scope: IssueScope,
      _pid: string | undefined,
      filter?: { readonly status?: string },
    ) => options.issues.filter((issue) => !filter?.status || issue.status === filter.status),
    getIssue: async (_scope: IssueScope, _pid: string | undefined, id: string) => {
      const detail = detailMap.get(id);
      if (!detail) throw new Error(`missing issue ${id}`);
      return { provider, detail };
    },
  } as unknown as IssueProviderSource;

  const claims = makeMemoryClaims(options.localClaims ?? {});
  return {
    source: createIssueAutomationSource({ source, claims }),
    claims,
  };
}

describe("createIssueAutomationSource excluded candidates", () => {
  it("reports label_mismatch, remote unreleased_claim (active & expired with action), and blocked_dependency", async () => {
    const expiredAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const futureAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    const issueLabel = makeIssue("1", "Missing label", { labels: ["bug"] });
    const issueActiveClaim = makeIssue("2", "Active remote claim", { labels: ["ready"] });
    const issueExpiredClaim = makeIssue("3", "Expired remote claim", { labels: ["ready"] });
    const issueBlocked = makeIssue("4", "Blocked issue", {
      labels: ["ready"],
      blockedBy: ["github:99"],
    });
    const issueEligible = makeIssue("5", "Eligible issue", { labels: ["ready", "priority:high"] });
    const blockerDetail = makeDetail(
      makeIssue("99", "Prerequisite task", { status: "in_progress" }),
    );

    const { source } = makeHarness({
      issues: [issueLabel, issueActiveClaim, issueExpiredClaim, issueBlocked, issueEligible],
      details: { "github:99": blockerDetail },
      claims: [
        {
          key: "2",
          claim: {
            ownerToken: "tok-2",
            sessionId: "sess-2",
            holder: "alice",
            mode: "git-ref",
            acquiredAt: expiredAt,
            expiresAt: futureAt,
          },
        },
        {
          key: "3",
          claim: {
            ownerToken: "tok-3",
            sessionId: "sess-3",
            holder: "bob",
            mode: "git-ref",
            acquiredAt: expiredAt,
            expiresAt: expiredAt,
            branch: "feat/3",
          },
        },
      ],
    });

    const result = await source.poll({
      config: { labels: ["ready"] },
      cwd: "/tmp/repo-excluded-test",
      signal: new AbortController().signal,
    });

    expect(result.items.map((item) => item.key)).toEqual(["github:5"]);
    expect(result.excluded).toBeDefined();
    const byKey = new Map(result.excluded!.map((entry) => [entry.key, entry]));

    expect(byKey.get("github:1")).toMatchObject({
      reason: "label_mismatch",
      data: {
        issueId: "github:1",
        detail: { missingLabels: ["ready"], requiredLabels: ["ready"] },
      },
    });
    expect(byKey.get("github:1")?.message).toContain("ready");

    expect(byKey.get("github:2")).toMatchObject({
      reason: "unreleased_claim",
      data: {
        issueId: "github:2",
        detail: { expired: false, holder: "alice", sessionId: "sess-2" },
      },
    });
    expect(byKey.get("github:2")?.data?.action).toBeUndefined();

    expect(byKey.get("github:3")).toMatchObject({
      reason: "claim_expired",
      data: {
        issueId: "github:3",
        detail: { expired: true, holder: "bob", sessionId: "sess-3", branch: "feat/3" },
        action: {
          kind: "release_claim",
          command: "issue.release",
          params: {
            cwd: "/tmp/repo-excluded-test",
            id: "github:3",
            force: true,
          },
        },
      },
    });
    expect(byKey.get("github:3")?.message).toContain("Claim expired; manual takeover required");
    expect(byKey.get("github:3")?.message).toContain("bob");

    expect(byKey.get("github:4")).toMatchObject({
      reason: "blocked_dependency",
      data: {
        issueId: "github:4",
        detail: {
          blockers: [{ id: "99", title: "Prerequisite task" }],
        },
      },
    });
    expect(byKey.get("github:4")?.message).toContain("#99");
  });

  it("passes on how to prepare an issue that its provider refused to start", async () => {
    const { source } = makeHarness({
      issues: [makeIssue("1", "Unprepared")],
      checkStart: () => ({
        ok: false,
        code: "missing_required_comment",
        message: "missing",
        preparePrompt: "Write the design notes",
      }),
    });
    const result = await source.poll({
      config: {},
      cwd: "/tmp/repo-prepare",
      signal: new AbortController().signal,
    });
    expect(result.items).toEqual([]);
    expect(result.excluded![0]).toMatchObject({
      reason: "missing_required_comment",
      data: { issueId: "github:1", preparePrompt: "Write the design notes" },
    });
  });

  it("lists issues held back by a label, naming the label, and never offers them", async () => {
    const { source } = makeHarness({
      issues: [
        makeIssue("1", "Ready"),
        makeIssue("2", "Held", { status: "blocked", blockingLabel: "待确认" }),
        makeIssue("3", "Blocked for another reason", { status: "blocked" }),
      ],
    });
    const result = await source.poll({
      config: {},
      cwd: "/tmp/repo-held-by-label",
      signal: new AbortController().signal,
    });
    expect(result.items.map((item) => item.key)).toEqual(["github:1"]);
    expect(result.excluded).toHaveLength(1);
    expect(result.excluded![0]).toMatchObject({
      key: "github:2",
      reason: "blocking_label",
      data: { issueId: "github:2", detail: { label: "待确认" } },
    });
  });

  it("maps local expired unreleased claims with release_claim action", async () => {
    const expiredAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const issue = makeIssue("10", "Local expired lock", { providerId: "local" });
    const { source } = makeHarness({
      providerId: "local",
      claimMechanism: "local",
      claims: null,
      issues: [issue],
      localClaims: {
        "local:10": {
          issueId: "local:10",
          providerId: "local",
          key: "10",
          refKey: "local-10",
          refName: "refs/claims/local-10",
          mode: "local",
          ownerToken: "tok-10",
          sessionId: "sess-10",
          holder: "worker-10",
          host: "host",
          acquiredAt: expiredAt,
          expiresAt: expiredAt,
        },
      },
    });

    const result = await source.poll({
      config: {},
      cwd: "/tmp/repo-local-claim",
      signal: new AbortController().signal,
    });
    expect(result.items).toEqual([]);
    expect(result.excluded).toHaveLength(1);
    expect(result.excluded![0]).toMatchObject({
      key: "local:10",
      reason: "claim_expired",
      data: {
        detail: { expired: true, holder: "worker-10", sessionId: "sess-10" },
        action: {
          kind: "release_claim",
          command: "issue.release",
          params: { cwd: "/tmp/repo-local-claim", id: "local:10", force: true },
        },
      },
    });
  });

  it("normalizes checkStart codes including external_author mapping", async () => {
    const issues = [
      makeIssue("21", "Pending review"),
      makeIssue("22", "Unauthorized"),
      makeIssue("23", "External review"),
      makeIssue("24", "Parent issue"),
      makeIssue("25", "Branch exists"),
      makeIssue("26", "Active session"),
      makeIssue("27", "Unknown code"),
    ];
    const codeByKey: Record<string, IssueStartCheckResult> = {
      "21": { ok: false, code: "pending_review", message: "等待维护者审核" },
      "22": { ok: false, code: "unauthorized", message: "非协作者提交" },
      "23": { ok: false, code: "external_review", message: "外部作者需确认" },
      "24": { ok: false, code: "parent_issue", message: "这是父级跟踪 Issue" },
      "25": { ok: false, code: "branch_or_pr_exists", message: "已存在关联分支" },
      "26": { ok: false, code: "active_session", message: "已有活跃会话处理中" },
      "27": { ok: false, code: "", message: "其他拦截" },
    };

    const { source } = makeHarness({
      issues,
      claims: [],
      checkStart: (key) => codeByKey[key] ?? { ok: true },
    });

    const result = await source.poll({
      config: {},
      cwd: "/tmp/repo-check-start",
      signal: new AbortController().signal,
    });

    expect(result.items).toEqual([]);
    const byKey = new Map(result.excluded!.map((entry) => [entry.key, entry]));
    expect(byKey.get("github:21")).toMatchObject({
      reason: "external_author",
      message: "等待维护者审核",
      data: { detail: { rawCode: "pending_review" } },
    });
    expect(byKey.get("github:22")).toMatchObject({
      reason: "external_author",
      message: "非协作者提交",
      data: { detail: { rawCode: "unauthorized" } },
    });
    expect(byKey.get("github:23")).toMatchObject({
      reason: "external_author",
      message: "外部作者需确认",
      data: { detail: { rawCode: "external_review" } },
    });
    expect(byKey.get("github:24")?.reason).toBe("parent_issue");
    expect(byKey.get("github:25")?.reason).toBe("branch_or_pr_exists");
    expect(byKey.get("github:26")?.reason).toBe("active_session");
    expect(byKey.get("github:27")?.reason).toBe("other");
  });

  it("reports path_overlap with conflicting worktree files", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-issue-overlap-"));
    try {
      fs.mkdirSync(path.join(repo, "packages", "app"), { recursive: true });
      const { execSync } = await import("node:child_process");
      execSync("git init -b main", { cwd: repo, stdio: "ignore" });
      execSync('git config user.email "test@example.com"', { cwd: repo, stdio: "ignore" });
      execSync('git config user.name "Test"', { cwd: repo, stdio: "ignore" });
      fs.writeFileSync(path.join(repo, "packages", "app", "index.ts"), "export const a = 1;\n");
      execSync("git add . && git commit -m init", { cwd: repo, stdio: "ignore" });

      const wt = path.join(repo, ".worktree-feat");
      execSync(`git worktree add -b feat/overlap "${wt}"`, { cwd: repo, stdio: "ignore" });
      fs.writeFileSync(path.join(wt, "packages", "app", "index.ts"), "export const a = 2;\n");

      const issue = makeIssue("30", "Touch packages/app", { providerId: "github" });
      const { source } = makeHarness({
        issues: [issue],
        claims: [],
        details: {
          "github:30": makeDetail(issue, "Will modify `packages/app/index.ts`"),
        },
      });

      const result = await source.poll({
        config: {},
        cwd: repo,
        signal: new AbortController().signal,
      });

      expect(result.items).toEqual([]);
      expect(result.excluded).toHaveLength(1);
      expect(result.excluded![0]).toMatchObject({
        key: "github:30",
        reason: "path_overlap",
        data: {
          issueId: "github:30",
        },
      });
      const conflicts = (result.excluded![0]?.data?.detail as { conflicts?: Array<{ files: string[] }> })
        ?.conflicts;
      expect(conflicts?.length).toBeGreaterThan(0);
      expect(conflicts![0]?.files).toContain("packages/app/index.ts");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
