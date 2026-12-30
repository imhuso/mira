import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  IssueClaimSnapshot,
  IssueClaimWriteInput,
  IssueClaimWriteResult,
  IssueDetail,
  IssueProvider,
  IssueStartCheckInput,
  IssueStartCheckResult,
} from "@mira/issue-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  bindSessionWithBridge,
  ClaimEngine,
  createIssueAutomationSource,
  InFlightStartTracker,
  isEligibleForAutoReclaim,
  issueBoardSettingsSchema,
  IssueProviderSource,
  startIssues,
  triageIssue,
  type ClaimRecord,
  type ScopedIssueApp,
} from "../src/index.ts";

const DEFAULT_SETTINGS = issueBoardSettingsSchema.parse({});
const NOW = new Date("2026-12-24T12:00:00.000Z");
const EXPIRED_31M = new Date(NOW.getTime() - 31 * 60 * 1000).toISOString();
const EXPIRED_29M = new Date(NOW.getTime() - 29 * 60 * 1000).toISOString();
const FUTURE_30M = new Date(NOW.getTime() + 30 * 60 * 1000).toISOString();
const LOCAL_HOST = "dev-mac.local";
const LOCAL_SHORT_HOST = "dev-mac";

const temps: string[] = [];

function tempDir(prefix = "mira-reclaim-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Mira Test",
      GIT_AUTHOR_EMAIL: "test@mira.local",
      GIT_COMMITTER_NAME: "Mira Test",
      GIT_COMMITTER_EMAIL: "test@mira.local",
    },
  }).trim();
}

function createGitPair(): { readonly bare: string; readonly repo: string } {
  const bare = tempDir("mira-bare-");
  git(bare, ["init", "--bare"]);
  const repo = tempDir("mira-work-");
  git(repo, ["init"]);
  git(repo, ["remote", "add", "origin", bare]);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "init"]);
  return { bare, repo };
}

function createMemoryStorage(initial: Record<string, ClaimRecord> = {}) {
  const kv = new Map<string, unknown>();
  if (Object.keys(initial).length > 0) {
    kv.set("claims", initial);
  }
  return {
    get: async <T,>(key: string) => kv.get(key) as T | undefined,
    set: async <T,>(key: string, value: T) => {
      kv.set(key, value);
    },
    delete: async (key: string) => {
      kv.delete(key);
    },
  };
}

function makeIssue(
  key: string,
  title: string,
  overrides: Partial<IssueDetail> = {},
): IssueDetail {
  const providerId = overrides.providerId ?? "github";
  return {
    id: `${providerId}:${key}`,
    ref: { providerId, key },
    key,
    providerId,
    title,
    status: "ready",
    labels: [],
    blockedBy: [],
    updatedAt: NOW.toISOString(),
    body: "",
    comments: [],
    ...overrides,
  };
}

function makeScopedApp(options: {
  readonly startSession?: (
    opts: Parameters<ScopedIssueApp["sessions"]["start"]>[0],
  ) => Promise<{ readonly id: string }>;
} = {}) {
  let seq = 0;
  const started: Array<Parameters<ScopedIssueApp["sessions"]["start"]>[0] & { id: string }> = [];
  const aborted: string[] = [];
  const abortCalls: Array<{
    readonly sessionId: string;
    readonly options?: Parameters<NonNullable<ScopedIssueApp["sessions"]["abort"]>>[1];
  }> = [];
  const archived: string[] = [];
  const app: ScopedIssueApp = {
    sessions: {
      get: () => undefined,
      list: () => [],
      start: async (opts) => {
        if (options.startSession) {
          const res = await options.startSession(opts);
          started.push({ ...opts, id: res.id });
          return res;
        }
        seq += 1;
        const id = `sess-${seq}`;
        started.push({ ...opts, id });
        return { id };
      },
      abort: async (sessionId, abortOptions) => {
        aborted.push(sessionId);
        abortCalls.push({ sessionId, options: abortOptions });
      },
      archive: async (sessionId) => {
        archived.push(sessionId);
      },
    },
    views: { invalidate: () => {} },
    storage: createMemoryStorage(),
  };
  return { app, started, aborted, abortCalls, archived };
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("orphan placeholder claim auto-reclaim rules", () => {
  it("only deems local Mira starting-/triage- placeholders expired >= 30m and not in-flight eligible", () => {
    const base: IssueClaimSnapshot = {
      ownerToken: "tok-1",
      sessionId: "starting-abc",
      holder: "mira@dev-mac",
      host: LOCAL_HOST,
      mode: "git-ref",
      acquiredAt: new Date(NOW.getTime() - 95 * 60 * 1000).toISOString(),
      expiresAt: EXPIRED_31M,
      tool: "mira",
    };

    expect(
      isEligibleForAutoReclaim(base, { nowMs: NOW.getTime(), localHostname: LOCAL_HOST }),
    ).toBe(true);
    // Matches short hostname written by github-issues
    expect(
      isEligibleForAutoReclaim(
        { ...base, host: LOCAL_SHORT_HOST },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(true);
    // Matches triage- placeholders too
    expect(
      isEligibleForAutoReclaim(
        { ...base, sessionId: "triage-xyz" },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(true);

    // Rejects every disqualifying condition
    expect(
      isEligibleForAutoReclaim(
        { ...base, expiresAt: FUTURE_30M },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(false);
    expect(
      isEligibleForAutoReclaim(
        { ...base, expiresAt: EXPIRED_29M },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(false);
    expect(
      isEligibleForAutoReclaim(
        { ...base, expiresAt: undefined },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(false);
    expect(
      isEligibleForAutoReclaim(
        { ...base, expiresAt: "not-a-date" },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(false);
    expect(
      isEligibleForAutoReclaim(
        { ...base, host: "other-mac.local" },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(false);
    expect(
      isEligibleForAutoReclaim(
        { ...base, host: undefined },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(false);
    expect(
      isEligibleForAutoReclaim(
        { ...base, sessionId: "sess-real-1" },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(false);
    expect(
      isEligibleForAutoReclaim(
        { ...base, tool: "claude" },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(false);
    expect(
      isEligibleForAutoReclaim(
        { ...base, tool: undefined, mode: "git-ref" },
        { nowMs: NOW.getTime(), localHostname: LOCAL_HOST },
      ),
    ).toBe(false);
    expect(
      isEligibleForAutoReclaim(base, {
        nowMs: NOW.getTime(),
        localHostname: LOCAL_HOST,
        isInFlight: true,
      }),
    ).toBe(false);
  });

  it("automation poll reclaims eligible orphan local placeholders and leaves all others excluded", async () => {
    const issues = [
      makeIssue("1", "Orphan starting placeholder"),
      makeIssue("2", "Orphan triage placeholder"),
      makeIssue("3", "Expired under 30m"),
      makeIssue("4", "Other host expired"),
      makeIssue("5", "Missing host expired"),
      makeIssue("6", "Real session expired"),
      makeIssue("7", "External agent expired"),
      makeIssue("8", "In-flight local placeholder"),
      makeIssue("9", "Active local placeholder"),
    ];

    const claimsByKey = new Map<string, IssueClaimSnapshot>([
      [
        "1",
        {
          ownerToken: "tok-1",
          sessionId: "starting-orphan-1",
          holder: "mira@dev-mac",
          host: LOCAL_SHORT_HOST,
          mode: "git-ref",
          acquiredAt: EXPIRED_31M,
          expiresAt: EXPIRED_31M,
          tool: "mira",
          commitSha: "aaa111",
        },
      ],
      [
        "2",
        {
          ownerToken: "tok-2",
          sessionId: "triage-orphan-2",
          holder: "mira@dev-mac",
          host: LOCAL_HOST,
          mode: "git-ref",
          acquiredAt: EXPIRED_31M,
          expiresAt: EXPIRED_31M,
          tool: "mira",
          commitSha: "aaa222",
        },
      ],
      [
        "3",
        {
          ownerToken: "tok-3",
          sessionId: "starting-recent-3",
          holder: "mira@dev-mac",
          host: LOCAL_HOST,
          mode: "git-ref",
          acquiredAt: EXPIRED_29M,
          expiresAt: EXPIRED_29M,
          tool: "mira",
          commitSha: "aaa333",
        },
      ],
      [
        "4",
        {
          ownerToken: "tok-4",
          sessionId: "starting-other-4",
          holder: "mira@remote-box",
          host: "remote-box",
          mode: "git-ref",
          acquiredAt: EXPIRED_31M,
          expiresAt: EXPIRED_31M,
          tool: "mira",
          commitSha: "aaa444",
        },
      ],
      [
        "5",
        {
          ownerToken: "tok-5",
          sessionId: "starting-nohost-5",
          holder: "legacy-holder",
          mode: "git-ref",
          acquiredAt: EXPIRED_31M,
          expiresAt: EXPIRED_31M,
          tool: "mira",
          commitSha: "aaa555",
        },
      ],
      [
        "6",
        {
          ownerToken: "tok-6",
          sessionId: "sess-real-6",
          holder: "alice",
          host: LOCAL_HOST,
          mode: "git-ref",
          acquiredAt: EXPIRED_31M,
          expiresAt: EXPIRED_31M,
          tool: "mira",
          commitSha: "aaa666",
        },
      ],
      [
        "7",
        {
          ownerToken: "tok-7",
          sessionId: "starting-ext-7",
          holder: "claude@dev-mac",
          host: LOCAL_HOST,
          mode: "git-ref",
          acquiredAt: EXPIRED_31M,
          expiresAt: EXPIRED_31M,
          tool: "claude",
          commitSha: "aaa777",
        },
      ],
      [
        "8",
        {
          ownerToken: "tok-8",
          sessionId: "starting-live-8",
          holder: "mira@dev-mac",
          host: LOCAL_HOST,
          mode: "git-ref",
          acquiredAt: EXPIRED_31M,
          expiresAt: EXPIRED_31M,
          tool: "mira",
          commitSha: "aaa888",
        },
      ],
      [
        "9",
        {
          ownerToken: "tok-9",
          sessionId: "starting-active-9",
          holder: "mira@dev-mac",
          host: LOCAL_HOST,
          mode: "git-ref",
          acquiredAt: NOW.toISOString(),
          expiresAt: FUTURE_30M,
          tool: "mira",
          commitSha: "aaa999",
        },
      ],
    ]);

    const releaseInputs: Array<{ key: string; input: IssueClaimWriteInput }> = [];
    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => issues,
      get: async (_s, key) => issues.find((i) => i.ref.key === key)!,
      listClaims: async () =>
        [...claimsByKey.entries()].map(([key, claim]) => ({ key, claim })),
      writeClaim: async (_scope, key, input): Promise<IssueClaimWriteResult> => {
        releaseInputs.push({ key, input });
        if (input.action === "release" && input.compareAndDelete) {
          const cur = claimsByKey.get(key);
          if (cur && cur.ownerToken === input.expectedOwnerToken && cur.commitSha === input.expectedCommitSha) {
            claimsByKey.delete(key);
            return { ok: true, message: "reclaimed" };
          }
          return { ok: false, code: "CLAIM_CHANGED", message: "changed", ...(cur ? { conflictHolder: cur } : {}) };
        }
        return { ok: false, message: "unsupported" };
      },
    };

    const claims = new ClaimEngine({
      storage: createMemoryStorage(),
      now: () => NOW,
      hostname: () => LOCAL_HOST,
    });
    const inFlightStarts = new InFlightStartTracker();
    const leaveLive = inFlightStarts.enter("github:8", "starting-live-8");
    const source = new IssueProviderSource(() => [provider]);
    const automationSource = createIssueAutomationSource({ source, claims, inFlightStarts });

    try {
      const res = await automationSource.poll({
        config: {},
        cwd: tempDir(),
        signal: new AbortController().signal,
      });

      // Only #1 and #2 were reclaimed and became eligible candidates
      expect(res.items.map((item) => item.key)).toEqual(["github:1", "github:2"]);
      expect(releaseInputs.map((r) => r.key)).toEqual(["1", "2"]);
      expect(releaseInputs.every((r) => r.input.compareAndDelete === true)).toBe(true);

      const excludedByKey = new Map((res.excluded ?? []).map((e) => [e.key, e]));
      for (const expiredKey of ["github:3", "github:4", "github:5", "github:6", "github:7", "github:8"]) {
        const entry = excludedByKey.get(expiredKey);
        expect(entry?.reason).toBe("claim_expired");
        expect(entry?.message).toContain("Claim expired; manual takeover required");
        expect(entry?.data?.action).toMatchObject({ kind: "release_claim" });
      }
      expect(excludedByKey.get("github:4")?.message).toContain("mira@remote-box");
      expect(excludedByKey.get("github:6")?.message).toContain("alice");
      expect(excludedByKey.get("github:7")?.message).toContain("claude@dev-mac");
      expect(excludedByKey.get("github:9")?.reason).toBe("unreleased_claim");
    } finally {
      leaveLive();
    }
  });

  it("manual startIssues reclaims orphan local placeholder BEFORE provider.checkStart", async () => {
    const cwd = tempDir();
    const issue = makeIssue("10", "Reclaim before checkStart");
    let currentClaim: IssueClaimSnapshot | null = {
      ownerToken: "tok-old",
      sessionId: "starting-old",
      holder: "mira@dev-mac",
      host: LOCAL_SHORT_HOST,
      mode: "git-ref",
      acquiredAt: EXPIRED_31M,
      expiresAt: EXPIRED_31M,
      tool: "mira",
      commitSha: "old-sha",
    };
    const events: string[] = [];

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue],
      get: async () => issue,
      loadClaim: async () => currentClaim,
      checkStart: async () => {
        events.push(`checkStart:claim=${currentClaim?.sessionId ?? "none"}`);
        if (currentClaim) {
          return { ok: false, code: "active_session", message: "stale claim still present" };
        }
        return { ok: true };
      },
      writeClaim: async (_scope, _key, input): Promise<IssueClaimWriteResult> => {
        events.push(`writeClaim:${input.action}:cas=${Boolean(input.compareAndDelete)}`);
        if (input.action === "release" && input.compareAndDelete) {
          currentClaim = null;
          return { ok: true, message: "reclaimed" };
        }
        if (input.action === "acquire") {
          currentClaim = {
            ownerToken: "tok-new",
            sessionId: input.sessionId!,
            holder: "mira@dev-mac",
            host: LOCAL_SHORT_HOST,
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "mira",
            commitSha: "new-sha",
          };
          return { ok: true, message: "acquired", claim: currentClaim };
        }
        if (input.action === "bind") {
          currentClaim = {
            ...currentClaim!,
            sessionId: input.targetSessionId!,
            commitSha: "bound-sha",
          };
          return { ok: true, message: "bound", claim: currentClaim };
        }
        return { ok: false, message: "unexpected" };
      },
    };

    const claims = new ClaimEngine({
      storage: createMemoryStorage(),
      now: () => NOW,
      hostname: () => LOCAL_HOST,
    });
    const { app } = makeScopedApp();
    const res = await startIssues(
      {
        source: new IssueProviderSource(() => [provider]),
        claims,
        app,
        settings: () => DEFAULT_SETTINGS,
        holderName: () => "mira@dev-mac",
        inFlightStarts: new InFlightStartTracker(),
        bindRetryDelaysMs: [0, 0],
      },
      { cwd, ids: [issue.id], mode: "single" },
    );

    expect(res.ok).toBe(true);
    expect(events[0]).toBe("writeClaim:release:cas=true");
    expect(events[1]).toBe("checkStart:claim=none");
    expect(currentClaim?.sessionId).toBe("sess-1");
  });
});

describe("generic git-ref ClaimEngine compare-and-delete", () => {
  it("reclaims an unchanged remote git-ref via force-with-lease and aborts if the ref changed", async () => {
    const { repo } = createGitPair();
    let currentTime = new Date("2026-12-24T09:00:00.000Z");
    const claims = new ClaimEngine({
      storage: createMemoryStorage(),
      now: () => currentTime,
      leaseMinutes: () => 60,
      hostname: () => LOCAL_HOST,
    });
    const target = {
      issueId: "local:1",
      providerId: "local",
      key: "1",
      cwd: repo,
      mechanism: "git-ref" as const,
      refKey: "local-1",
      refName: "refs/claims/local-1",
    };

    const acq = await claims.acquire(target, {
      sessionId: "starting-git-1",
      holder: "mira@dev-mac",
    });
    expect(acq.ok).toBe(true);
    expect(acq.claim?.commitSha).toBeTruthy();
    expect(acq.claim?.tool).toBe("mira");

    // Advance past expiry + 30m and reclaim while unchanged -> succeeds
    currentTime = new Date("2026-12-24T11:00:00.000Z");
    const deleted = await claims.compareAndDelete(target, {
      ownerToken: acq.claim!.ownerToken,
      sessionId: acq.claim!.sessionId,
      commitSha: acq.claim!.commitSha,
      expiresAt: acq.claim!.expiresAt,
    });
    expect(deleted.ok).toBe(true);
    expect(git(repo, ["ls-remote", "origin", target.refName])).toBe("");
    expect(await claims.loadAll()).toEqual({});

    // Acquire a second claim, then simulate a concurrent remote renewal (ref SHA changes)
    currentTime = new Date("2026-12-24T09:00:00.000Z");
    const acq2 = await claims.acquire(target, {
      sessionId: "starting-git-2",
      holder: "mira@dev-mac",
    });
    expect(acq2.ok).toBe(true);
    const oldClaim = acq2.claim!;

    // Another machine/session replaces the remote ref directly
    const tree = git(repo, ["rev-parse", "HEAD^{tree}"]);
    const newMsg = [
      "owner=tok-other",
      "holder=bob",
      "session=sess-bob",
      "tool=mira",
      "host=other-mac",
      `at=${NOW.toISOString()}`,
      `since=${NOW.toISOString()}`,
      `expires=${FUTURE_30M}`,
    ].join("\n");
    const newCommit = execFileSync("git", ["-C", repo, "commit-tree", tree, "-F", "-"], {
      input: newMsg,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Bob",
        GIT_AUTHOR_EMAIL: "bob@local",
        GIT_COMMITTER_NAME: "Bob",
        GIT_COMMITTER_EMAIL: "bob@local",
      },
    }).trim();
    git(repo, ["push", "--force", "origin", `${newCommit}:${target.refName}`]);

    currentTime = new Date("2026-12-24T11:00:00.000Z");
    const aborted = await claims.compareAndDelete(target, {
      ownerToken: oldClaim.ownerToken,
      sessionId: oldClaim.sessionId,
      commitSha: oldClaim.commitSha,
      expiresAt: oldClaim.expiresAt,
    });
    expect(aborted.ok).toBe(false);
    expect(aborted.code).toBe("claim_changed");
    // New remote lock must remain intact
    expect(git(repo, ["ls-remote", "origin", target.refName])).toContain(newCommit);
  });
});

describe("claim binding retry, failure rollback, and reassignment protection", () => {
  it("retries transient bind failure and succeeds on second attempt", async () => {
    const cwd = tempDir();
    const issue = makeIssue("20", "Retry bind");
    let bindAttempts = 0;
    const holder: { claim: IssueClaimSnapshot | null } = { claim: null };
    const onStartedCalls: string[] = [];

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue],
      get: async () => issue,
      loadClaim: async () => holder.claim,
      onSessionStarted: async (_s, _k, input) => {
        onStartedCalls.push(input.sessionId);
      },
      writeClaim: async (_scope, _key, input): Promise<IssueClaimWriteResult> => {
        if (input.action === "acquire") {
          holder.claim = {
            ownerToken: "tok-20",
            sessionId: input.sessionId!,
            holder: "mira@dev-mac",
            host: LOCAL_HOST,
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "mira",
            commitSha: "sha-20",
          };
          return { ok: true, message: "ok", claim: holder.claim };
        }
        if (input.action === "bind") {
          expect(input.force).not.toBe(true);
          bindAttempts += 1;
          if (bindAttempts === 1) {
            return { ok: false, code: "REMOTE_ERROR", message: "transient 502" };
          }
          holder.claim = {
            ...holder.claim!,
            sessionId: input.targetSessionId!,
            commitSha: "sha-20-bound",
          };
          return { ok: true, message: "bound", claim: holder.claim };
        }
        return { ok: true, message: "ok" };
      },
    };

    const claims = new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW });
    const { app, aborted, archived } = makeScopedApp();
    const res = await startIssues(
      {
        source: new IssueProviderSource(() => [provider]),
        claims,
        app,
        settings: () => DEFAULT_SETTINGS,
        holderName: () => "mira",
        bindRetryDelaysMs: [0, 0],
      },
      { cwd, ids: [issue.id], mode: "single" },
    );

    expect(res.ok).toBe(true);
    expect(bindAttempts).toBe(2);
    expect(onStartedCalls).toEqual(["sess-1"]);
    expect(aborted).toEqual([]);
    expect(archived).toEqual([]);
    expect(holder.claim?.sessionId).toBe("sess-1");
  });

  it("treats lost-response bind as success when reload shows target session already owns the claim", async () => {
    const cwd = tempDir();
    const issue = makeIssue("21", "Lost response bind");
    const placeholder: ClaimRecord = {
      issueId: issue.id,
      providerId: "github",
      key: "21",
      refKey: "github-21",
      refName: "refs/claims/github-21",
      mode: "git-ref",
      ownerToken: "tok-21",
      sessionId: "starting-21",
      holder: "mira",
      host: LOCAL_HOST,
      acquiredAt: NOW.toISOString(),
      expiresAt: FUTURE_30M,
      tool: "mira",
      commitSha: "sha-21",
    };
    const remoteClaim: IssueClaimSnapshot = {
      ownerToken: "tok-21-new",
      sessionId: "sess-real-21",
      holder: "mira",
      host: LOCAL_HOST,
      mode: "git-ref",
      acquiredAt: NOW.toISOString(),
      expiresAt: FUTURE_30M,
      tool: "mira",
      commitSha: "sha-21-bound",
    };

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue],
      get: async () => issue,
      loadClaim: async () => remoteClaim,
      writeClaim: async () => {
        throw new Error("socket hang up after write");
      },
    };

    const claims = new ClaimEngine({
      storage: createMemoryStorage({ [issue.id]: placeholder }),
      now: () => NOW,
    });
    const bound = await bindSessionWithBridge(
      claims,
      provider,
      { cwd },
      "21",
      {
        issueId: issue.id,
        providerId: "github",
        key: "21",
        cwd,
        mechanism: "git-ref",
      },
      "sess-real-21",
      placeholder,
    );

    expect(bound.ok).toBe(true);
    expect(bound.claim?.sessionId).toBe("sess-real-21");
    expect((await claims.loadAll())[issue.id]?.sessionId).toBe("sess-real-21");
  });

  it("stops session, releases own placeholder, skips onSessionStarted/in_progress on persistent bind failure", async () => {
    const cwd = tempDir();
    const issue = makeIssue("22", "Persistent bind failure");
    let currentClaim: IssueClaimSnapshot | null = null;
    const writeCalls: IssueClaimWriteInput[] = [];
    const onStartedCalls: string[] = [];
    const statusUpdates: string[] = [];

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: true,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue],
      get: async () => issue,
      loadClaim: async () => currentClaim,
      update: async (_s, _k, patch) => {
        if (patch.status) statusUpdates.push(patch.status);
        return issue;
      },
      onSessionStarted: async (_s, _k, input) => {
        onStartedCalls.push(input.sessionId);
      },
      writeClaim: async (_s, _k, input): Promise<IssueClaimWriteResult> => {
        writeCalls.push(input);
        if (input.action === "acquire") {
          currentClaim = {
            ownerToken: "tok-22",
            sessionId: input.sessionId!,
            holder: "mira",
            host: LOCAL_HOST,
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "mira",
            commitSha: "sha-22",
          };
          return { ok: true, message: "ok", claim: currentClaim };
        }
        if (input.action === "bind") {
          return { ok: false, code: "REMOTE_ERROR", message: "GitHub 500" };
        }
        if (input.action === "release") {
          expect(input.force).not.toBe(true);
          expect(input.ownerToken).toBe("tok-22");
          currentClaim = null;
          return { ok: true, message: "released" };
        }
        return { ok: false, message: "unexpected" };
      },
    };

    const claims = new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW });
    const { app, aborted, abortCalls, archived } = makeScopedApp();
    const res = await startIssues(
      {
        source: new IssueProviderSource(() => [provider]),
        claims,
        app,
        settings: () => DEFAULT_SETTINGS,
        holderName: () => "mira",
        bindRetryDelaysMs: [0, 0],
      },
      { cwd, ids: [issue.id], mode: "single" },
    );

    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(true);
    expect(res.skipReason).toBe("claim_bind_failed");
    expect(res.data.started).toHaveLength(0);
    expect(writeCalls.filter((c) => c.action === "bind")).toHaveLength(3);
    expect(aborted).toEqual(["sess-1"]);
    expect(abortCalls).toEqual([
      {
        sessionId: "sess-1",
        options: { cascade: true, jobs: true, wait: true },
      },
    ]);
    expect(archived).toEqual(["sess-1"]);
    expect(currentClaim).toBeNull();
    expect(onStartedCalls).toEqual([]);
    expect(statusUpdates).toEqual([]);
  });

  it("refuses to hijack a reassigned lock during bind and does not force-delete the new owner's lock", async () => {
    const cwd = tempDir();
    const issue = makeIssue("23", "Hijack guard");
    const holder: { claim: IssueClaimSnapshot | null } = { claim: null };
    const writeCalls: IssueClaimWriteInput[] = [];

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue],
      get: async () => issue,
      loadClaim: async () => holder.claim,
      writeClaim: async (_s, _k, input): Promise<IssueClaimWriteResult> => {
        writeCalls.push(input);
        if (input.action === "acquire") {
          holder.claim = {
            ownerToken: "tok-ours",
            sessionId: input.sessionId!,
            holder: "mira",
            host: LOCAL_HOST,
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "mira",
            commitSha: "sha-ours",
          };
          return { ok: true, message: "ok", claim: holder.claim };
        }
        if (input.action === "bind") {
          expect(input.force).not.toBe(true);
          expect(input.expectedOwnerToken).toBe("tok-ours");
          // Another actor took over the lock before bind ran
          holder.claim = {
            ownerToken: "tok-bob",
            sessionId: "sess-bob",
            holder: "bob",
            host: "bob-mac",
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "claude",
            commitSha: "sha-bob",
          };
          return {
            ok: false,
            code: "NOT_OWNER",
            message: "owned by bob",
            conflictHolder: holder.claim,
          };
        }
        if (input.action === "release") {
          expect(input.force).not.toBe(true);
          if (holder.claim?.ownerToken !== input.ownerToken) {
            return {
              ok: false,
              code: "NOT_OWNER",
              message: "refuse releasing bob's claim",
              conflictHolder: holder.claim ?? undefined,
            };
          }
          holder.claim = null;
          return { ok: true, message: "released" };
        }
        return { ok: false, message: "unexpected" };
      },
    };

    const claims = new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW });
    const { app, aborted, archived } = makeScopedApp();
    const res = await startIssues(
      {
        source: new IssueProviderSource(() => [provider]),
        claims,
        app,
        settings: () => DEFAULT_SETTINGS,
        holderName: () => "mira",
        bindRetryDelaysMs: [0, 0],
      },
      { cwd, ids: [issue.id], mode: "single" },
    );

    expect(res.ok).toBe(false);
    expect(res.skipReason).toBe("claim_bind_failed");
    // NOT_OWNER is non-retryable: only 1 bind call
    expect(writeCalls.filter((c) => c.action === "bind")).toHaveLength(1);
    expect(aborted).toEqual(["sess-1"]);
    expect(archived).toEqual(["sess-1"]);
    // Bob's lock is preserved intact
    expect(holder.claim?.ownerToken).toBe("tok-bob");
    expect(holder.claim?.sessionId).toBe("sess-bob");
  });

  it("batch team-session partial bind failure stops shared session and releases every claim owned by the batch", async () => {
    const cwd = tempDir();
    const issue1 = makeIssue("31", "Batch issue 1");
    const issue2 = makeIssue("32", "Batch issue 2");
    const claimsByKey = new Map<string, IssueClaimSnapshot>();
    const onStarted: string[] = [];
    const statusUpdates: string[] = [];

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: true,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue1, issue2],
      get: async (_s, key) => (key === "31" ? issue1 : issue2),
      loadClaim: async (_s, key) => claimsByKey.get(key) ?? null,
      update: async (_s, key, patch) => {
        if (patch.status) statusUpdates.push(`${key}:${patch.status}`);
        return key === "31" ? issue1 : issue2;
      },
      onSessionStarted: async (_s, key) => {
        onStarted.push(key);
      },
      writeClaim: async (_s, key, input): Promise<IssueClaimWriteResult> => {
        if (input.action === "acquire") {
          const snap: IssueClaimSnapshot = {
            ownerToken: `tok-${key}`,
            sessionId: input.sessionId!,
            holder: "mira",
            host: LOCAL_HOST,
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "mira",
            commitSha: `sha-${key}`,
          };
          claimsByKey.set(key, snap);
          return { ok: true, message: "acquired", claim: snap };
        }
        if (input.action === "bind") {
          if (key === "31") {
            const bound: IssueClaimSnapshot = {
              ...claimsByKey.get(key)!,
              ownerToken: "tok-31-bound",
              sessionId: input.targetSessionId!,
              commitSha: "sha-31-bound",
            };
            claimsByKey.set(key, bound);
            return { ok: true, message: "bound 31", claim: bound };
          }
          return { ok: false, code: "REMOTE_ERROR", message: "bind 32 failed" };
        }
        if (input.action === "release") {
          expect(input.force).not.toBe(true);
          const cur = claimsByKey.get(key);
          if (cur && cur.ownerToken === input.ownerToken && cur.sessionId === input.sessionId) {
            claimsByKey.delete(key);
            return { ok: true, message: "released" };
          }
          return { ok: false, code: "NOT_OWNER", message: "mismatch" };
        }
        return { ok: false, message: "unexpected" };
      },
    };

    const claims = new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW });
    const { app, aborted, archived } = makeScopedApp();
    const res = await startIssues(
      {
        source: new IssueProviderSource(() => [provider]),
        claims,
        app,
        settings: () => DEFAULT_SETTINGS,
        holderName: () => "mira",
        bindRetryDelaysMs: [0, 0],
      },
      {
        cwd,
        ids: [issue1.id, issue2.id],
        mode: "batch",
        batchMode: "team-session",
      },
    );

    expect(res.ok).toBe(false);
    expect(res.skipReason).toBe("claim_bind_failed");
    expect(res.data.started).toEqual([]);
    expect(aborted).toEqual(["sess-1"]);
    expect(archived).toEqual(["sess-1"]);
    // Both #31 (already bound to sess-1) and #32 (still placeholder) were released cleanly
    expect(claimsByKey.size).toBe(0);
    expect(onStarted).toEqual([]);
    expect(statusUpdates).toEqual([]);
  });

  it("preserves blocked_by_dependencies with structured blockers across single, batch, and triage paths", async () => {
    const cwd = tempDir();
    const blocker = makeIssue("9", "Auth prerequisite", { status: "in_progress" });
    const blocked1 = makeIssue("10", "Depends on 9", { blockedBy: [blocker.id] });
    const blocked2 = makeIssue("11", "Also depends on 9", { blockedBy: [blocker.id] });

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: true,
        claim: "local",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [blocker, blocked1, blocked2],
      get: async (_s, key) =>
        key === "9" ? blocker : key === "10" ? blocked1 : blocked2,
      checkStart: async (_s, key, input: IssueStartCheckInput): Promise<IssueStartCheckResult> => {
        if (input.action === "triage" && key === "10") {
          return {
            ok: false,
            code: "blocked_dependency",
            blockers: [{ id: "9", title: "Auth prerequisite" }],
            message: "Issue #10 被未关闭的前置依赖阻塞（#9 Auth prerequisite）",
          };
        }
        return { ok: true };
      },
    };

    const claims = new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW });
    const { app } = makeScopedApp();
    const ctx = {
      source: new IssueProviderSource(() => [provider]),
      claims,
      app,
      settings: () => DEFAULT_SETTINGS,
      holderName: () => "mira",
      bindRetryDelaysMs: [0],
    };

    const single = await startIssues(ctx, { cwd, ids: [blocked1.id], mode: "single" });
    expect(single.ok).toBe(false);
    expect(single.skipped).toBe(true);
    expect(single.skipReason).toBe("blocked_by_dependencies");
    expect(single.blockers).toEqual([{ id: "9", title: "Auth prerequisite" }]);
    expect(single.data.skipped[0]?.blockers).toEqual([{ id: "9", title: "Auth prerequisite" }]);

    const batch = await startIssues(ctx, {
      cwd,
      ids: [blocked1.id, blocked2.id],
      mode: "batch",
      batchMode: "team-session",
    });
    expect(batch.ok).toBe(false);
    expect(batch.skipped).toBe(true);
    expect(batch.skipReason).toBe("blocked_by_dependencies");
    expect(batch.blockers).toEqual([{ id: "9", title: "Auth prerequisite" }]);
    expect(batch.data.skipped).toHaveLength(2);
    expect(batch.data.skipped[1]?.blockers).toEqual([{ id: "9", title: "Auth prerequisite" }]);

    const triage = await triageIssue(ctx, { cwd, id: blocked1.id });
    expect(triage.ok).toBe(false);
    expect(triage.skipped).toBe(true);
    expect(triage.skipReason).toBe("blocked_by_dependencies");
    expect(triage.blockers).toEqual([{ id: "9", title: "Auth prerequisite" }]);
    expect(triage.data.skipped[0]?.blockers).toEqual([{ id: "9", title: "Auth prerequisite" }]);
  });

  it("maps expired lock to claim_expired across single, batch, and triage without conflating with claim_conflict", async () => {
    const cwd = tempDir();
    const issue1 = makeIssue("41", "Expired work 1");
    const issue2 = makeIssue("42", "Expired work 2");
    const expiredSnap: IssueClaimSnapshot = {
      ownerToken: "tok-other",
      sessionId: "sess-real-other",
      holder: "alice",
      host: "other-mac",
      mode: "local",
      acquiredAt: EXPIRED_31M,
      expiresAt: EXPIRED_31M,
      tool: "mira",
    };

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "local",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue1, issue2],
      get: async (_s, key) => (key === "41" ? issue1 : issue2),
      loadClaim: async () => expiredSnap,
    };

    const claims = new ClaimEngine({
      storage: createMemoryStorage(),
      now: () => NOW,
      hostname: () => LOCAL_HOST,
    });
    const { app } = makeScopedApp();
    const ctx = {
      source: new IssueProviderSource(() => [provider]),
      claims,
      app,
      settings: () => DEFAULT_SETTINGS,
      holderName: () => "mira",
    };

    const single = await startIssues(ctx, { cwd, ids: [issue1.id], mode: "single" });
    expect(single.skipReason).toBe("claim_expired");
    expect(single.message).toContain("Claim expired; manual takeover required");
    expect(single.message).toContain("alice");

    const batch = await startIssues(ctx, {
      cwd,
      ids: [issue1.id, issue2.id],
      mode: "batch",
      batchMode: "team-session",
    });
    expect(batch.skipReason).toBe("claim_expired");

    const triage = await triageIssue(ctx, { cwd, id: issue1.id });
    expect(triage.skipReason).toBe("claim_expired");
  });

  it("re-reads claim during rollback and releases it under the stopped real session when bind wrote remotely but all confirmations failed", async () => {
    const cwd = tempDir();
    const issue = makeIssue("50", "Lost bind confirmation");
    const state: { claim: IssueClaimSnapshot | null } = { claim: null };
    let loadCallsAfterStart = 0;
    let startedOnce = false;
    const releaseInputs: IssueClaimWriteInput[] = [];

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue],
      get: async () => issue,
      loadClaim: async () => {
        if (!startedOnce) return state.claim;
        loadCallsAfterStart += 1;
        // Fail every reload during the 3 bind attempts; recover when rollback inspects the lock.
        if (loadCallsAfterStart <= 3) {
          throw new Error("transient load failure during bind retries");
        }
        return state.claim;
      },
      writeClaim: async (_s, _k, input): Promise<IssueClaimWriteResult> => {
        if (input.action === "acquire") {
          state.claim = {
            ownerToken: "tok-placeholder-50",
            sessionId: input.sessionId!,
            holder: "mira",
            host: LOCAL_HOST,
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "mira",
            commitSha: "sha-50-old",
          };
          return { ok: true, message: "acquired", claim: state.claim };
        }
        if (input.action === "bind") {
          startedOnce = true;
          // Remote actually mutated to the real session with a rotated ownerToken, then threw!
          state.claim = {
            ...state.claim!,
            ownerToken: "tok-rotated-real-50",
            sessionId: input.targetSessionId!,
            commitSha: "sha-50-bound",
          };
          throw new Error("network reset after remote bind commit");
        }
        if (input.action === "release") {
          releaseInputs.push(input);
          expect(input.force).not.toBe(true);
          if (
            state.claim &&
            state.claim.sessionId === input.sessionId &&
            state.claim.ownerToken === input.ownerToken
          ) {
            state.claim = null;
            return { ok: true, message: "released" };
          }
          return { ok: false, code: "NOT_OWNER", message: "owner mismatch" };
        }
        return { ok: false, message: "unexpected" };
      },
    };

    const claims = new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW });
    const { app, aborted, archived } = makeScopedApp();
    const res = await startIssues(
      {
        source: new IssueProviderSource(() => [provider]),
        claims,
        app,
        settings: () => DEFAULT_SETTINGS,
        holderName: () => "mira",
        bindRetryDelaysMs: [0, 0],
        stopRetryDelaysMs: [0, 0],
      },
      { cwd, ids: [issue.id], mode: "single" },
    );

    expect(res.ok).toBe(false);
    expect(res.skipReason).toBe("claim_bind_failed");
    expect(aborted).toEqual(["sess-1"]);
    expect(archived).toEqual(["sess-1"]);
    // Released using the real stopped sessionId and rotated ownerToken — zero orphan lock left.
    expect(releaseInputs).toHaveLength(1);
    expect(releaseInputs[0]).toMatchObject({
      sessionId: "sess-1",
      ownerToken: "tok-rotated-real-50",
    });
    expect(state.claim).toBeNull();
  });

  it("leaves a reassigned lock untouched during rollback after bind failure (single & triage)", async () => {
    const cwd = tempDir();
    const issue = makeIssue("51", "Reassigned before rollback");
    const state: { claim: IssueClaimSnapshot | null } = { claim: null };
    const releaseInputs: IssueClaimWriteInput[] = [];

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue],
      get: async () => issue,
      loadClaim: async () => state.claim,
      writeClaim: async (_s, _k, input): Promise<IssueClaimWriteResult> => {
        if (input.action === "acquire") {
          state.claim = {
            ownerToken: "tok-51-ours",
            sessionId: input.sessionId!,
            holder: "mira",
            host: LOCAL_HOST,
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "mira",
            commitSha: "sha-51-ours",
          };
          return { ok: true, message: "acquired", claim: state.claim };
        }
        if (input.action === "bind") {
          state.claim = {
            ownerToken: "tok-charlie",
            sessionId: "sess-charlie",
            holder: "charlie",
            host: "charlie-mac",
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "codex",
            commitSha: "sha-charlie",
          };
          return {
            ok: false,
            code: "NOT_OWNER",
            message: "reassigned to charlie",
            conflictHolder: state.claim,
          };
        }
        if (input.action === "release") {
          releaseInputs.push(input);
          return { ok: true, message: "should not be called" };
        }
        return { ok: false, message: "unexpected" };
      },
    };

    const claims = new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW });
    const { app } = makeScopedApp();
    const res = await triageIssue(
      {
        source: new IssueProviderSource(() => [provider]),
        claims,
        app,
        settings: () => DEFAULT_SETTINGS,
        holderName: () => "mira",
        bindRetryDelaysMs: [0, 0],
        stopRetryDelaysMs: [0, 0],
      },
      { cwd, id: issue.id },
    );

    expect(res.ok).toBe(false);
    expect(res.skipReason).toBe("claim_bind_failed");
    expect(releaseInputs).toHaveLength(0);
    expect(state.claim?.sessionId).toBe("sess-charlie");
    expect(res.message).toContain("was left untouched");
  });

  it("reports rollback errors truthfully: stop failure keeps lock, missing abort fails stop, archive failure does not fail stop, release failure is surfaced", async () => {
    const cwd = tempDir();
    const issue = makeIssue("60", "Rollback honesty");

    const buildProvider = (options: {
      readonly failRelease?: boolean;
      readonly state: { claim: IssueClaimSnapshot | null };
      readonly releaseCalls: IssueClaimWriteInput[];
    }): IssueProvider => ({
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue],
      get: async () => issue,
      loadClaim: async () => options.state.claim,
      writeClaim: async (_s, _k, input): Promise<IssueClaimWriteResult> => {
        if (input.action === "acquire") {
          options.state.claim = {
            ownerToken: "tok-60",
            sessionId: input.sessionId!,
            holder: "mira",
            host: LOCAL_HOST,
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "mira",
            commitSha: "sha-60",
          };
          return { ok: true, message: "acquired", claim: options.state.claim };
        }
        if (input.action === "bind") {
          return { ok: false, code: "REMOTE_ERROR", message: "bind 503" };
        }
        if (input.action === "release") {
          options.releaseCalls.push(input);
          if (options.failRelease) {
            return { ok: false, code: "REMOTE_ERROR", message: "delete 503" };
          }
          options.state.claim = null;
          return { ok: true, message: "released" };
        }
        return { ok: false, message: "unexpected" };
      },
    });

    // Case A: abort throws repeatedly -> retried 3 times, session NOT stopped, lock NOT released
    {
      const state: { claim: IssueClaimSnapshot | null } = { claim: null };
      const releaseCalls: IssueClaimWriteInput[] = [];
      let abortAttempts = 0;
      const app: ScopedIssueApp = {
        sessions: {
          get: () => undefined,
          list: () => [],
          start: async () => ({ id: "sess-stuck-1" }),
          abort: async () => {
            abortAttempts += 1;
            throw new Error("runtime unresponsive");
          },
          archive: async () => {},
        },
        views: { invalidate: () => {} },
        storage: createMemoryStorage(),
      };
      const res = await startIssues(
        {
          source: new IssueProviderSource(() => [buildProvider({ state, releaseCalls })]),
          claims: new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW }),
          app,
          settings: () => DEFAULT_SETTINGS,
          holderName: () => "mira",
          bindRetryDelaysMs: [0],
          stopRetryDelaysMs: [0, 0],
        },
        { cwd, ids: [issue.id], mode: "single" },
      );
      expect(res.skipReason).toBe("claim_bind_failed");
      expect(abortAttempts).toBe(3);
      expect(releaseCalls).toHaveLength(0);
      expect(state.claim).not.toBeNull();
      expect(res.message).toContain("sess-stuck-1");
      expect(res.message).toContain("Stop session");
      expect(res.message).not.toContain("stopped session");
    }

    // Case B: missing abort capability -> treated as stop failure, lock NOT released
    {
      const state: { claim: IssueClaimSnapshot | null } = { claim: null };
      const releaseCalls: IssueClaimWriteInput[] = [];
      const app: ScopedIssueApp = {
        sessions: {
          get: () => undefined,
          list: () => [],
          start: async () => ({ id: "sess-no-abort" }),
        },
        views: { invalidate: () => {} },
        storage: createMemoryStorage(),
      };
      const res = await startIssues(
        {
          source: new IssueProviderSource(() => [buildProvider({ state, releaseCalls })]),
          claims: new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW }),
          app,
          settings: () => DEFAULT_SETTINGS,
          holderName: () => "mira",
          bindRetryDelaysMs: [0],
          stopRetryDelaysMs: [0],
        },
        { cwd, ids: [issue.id], mode: "single" },
      );
      expect(res.skipReason).toBe("claim_bind_failed");
      expect(releaseCalls).toHaveLength(0);
      expect(state.claim).not.toBeNull();
      expect(res.message).toContain("sess-no-abort");
      expect(res.message).toContain("Stop session");
    }

    // Case C: abort succeeds, archive throws -> still treated as stopped, lock released cleanly
    {
      const state: { claim: IssueClaimSnapshot | null } = { claim: null };
      const releaseCalls: IssueClaimWriteInput[] = [];
      const app: ScopedIssueApp = {
        sessions: {
          get: () => ({ id: "sess-archive-err", status: "idle" }),
          list: () => [],
          start: async () => ({ id: "sess-archive-err" }),
          abort: async () => {},
          archive: async () => {
            throw new Error("archive disk full");
          },
        },
        views: { invalidate: () => {} },
        storage: createMemoryStorage(),
      };
      const res = await startIssues(
        {
          source: new IssueProviderSource(() => [buildProvider({ state, releaseCalls })]),
          claims: new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW }),
          app,
          settings: () => DEFAULT_SETTINGS,
          holderName: () => "mira",
          bindRetryDelaysMs: [0],
          stopRetryDelaysMs: [0],
        },
        { cwd, ids: [issue.id], mode: "single" },
      );
      expect(res.skipReason).toBe("claim_bind_failed");
      expect(releaseCalls).toHaveLength(1);
      expect(state.claim).toBeNull();
      expect(res.message).toContain("stopped session sess-archive-err and released claim lock");
    }

    // Case D: stop succeeds, release fails -> message truthfully states lock could not be released
    {
      const state: { claim: IssueClaimSnapshot | null } = { claim: null };
      const releaseCalls: IssueClaimWriteInput[] = [];
      const { app } = makeScopedApp();
      const res = await startIssues(
        {
          source: new IssueProviderSource(() => [
            buildProvider({ state, releaseCalls, failRelease: true }),
          ]),
          claims: new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW }),
          app,
          settings: () => DEFAULT_SETTINGS,
          holderName: () => "mira",
          bindRetryDelaysMs: [0],
          stopRetryDelaysMs: [0],
        },
        { cwd, ids: [issue.id], mode: "single" },
      );
      expect(res.skipReason).toBe("claim_bind_failed");
      expect(releaseCalls).toHaveLength(1);
      expect(state.claim).not.toBeNull();
      expect(res.message).toContain("failed to release claim lock");
      expect(res.message).not.toContain("and released claim lock");
    }
  });

  it("batch team-session handles stop failure (preserves locks) and release failure (reports truthfully)", async () => {
    const cwd = tempDir();
    const issue1 = makeIssue("61", "Batch rollback 1");
    const issue2 = makeIssue("62", "Batch rollback 2");

    const makeBatchProvider = (options: {
      readonly failReleaseKey?: string;
      readonly claimsByKey: Map<string, IssueClaimSnapshot>;
      readonly releaseCalls: string[];
    }): IssueProvider => ({
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "git-ref",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue1, issue2],
      get: async (_s, key) => (key === "61" ? issue1 : issue2),
      loadClaim: async (_s, key) => options.claimsByKey.get(key) ?? null,
      writeClaim: async (_s, key, input): Promise<IssueClaimWriteResult> => {
        if (input.action === "acquire") {
          const snap: IssueClaimSnapshot = {
            ownerToken: `tok-${key}`,
            sessionId: input.sessionId!,
            holder: "mira",
            host: LOCAL_HOST,
            mode: "git-ref",
            acquiredAt: NOW.toISOString(),
            expiresAt: FUTURE_30M,
            tool: "mira",
            commitSha: `sha-${key}`,
          };
          options.claimsByKey.set(key, snap);
          return { ok: true, message: "acquired", claim: snap };
        }
        if (input.action === "bind") {
          if (key === "61") {
            const bound: IssueClaimSnapshot = {
              ...options.claimsByKey.get(key)!,
              ownerToken: "tok-61-bound",
              sessionId: input.targetSessionId!,
            };
            options.claimsByKey.set(key, bound);
            return { ok: true, message: "bound", claim: bound };
          }
          return { ok: false, code: "REMOTE_ERROR", message: "bind 62 failed" };
        }
        if (input.action === "release") {
          options.releaseCalls.push(key);
          if (options.failReleaseKey === key) {
            return { ok: false, code: "REMOTE_ERROR", message: `release ${key} failed` };
          }
          options.claimsByKey.delete(key);
          return { ok: true, message: "released" };
        }
        return { ok: false, message: "unexpected" };
      },
    });

    // Batch stop failure -> keeps both locks and reports session id
    {
      const claimsByKey = new Map<string, IssueClaimSnapshot>();
      const releaseCalls: string[] = [];
      const app: ScopedIssueApp = {
        sessions: {
          get: () => ({ id: "sess-batch-stuck", status: "running" }),
          list: () => [],
          start: async () => ({ id: "sess-batch-stuck" }),
          abort: async () => {
            throw new Error("abort timeout");
          },
        },
        views: { invalidate: () => {} },
        storage: createMemoryStorage(),
      };
      const res = await startIssues(
        {
          source: new IssueProviderSource(() => [makeBatchProvider({ claimsByKey, releaseCalls })]),
          claims: new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW }),
          app,
          settings: () => DEFAULT_SETTINGS,
          holderName: () => "mira",
          bindRetryDelaysMs: [0],
          stopRetryDelaysMs: [0],
        },
        { cwd, ids: [issue1.id, issue2.id], mode: "batch", batchMode: "team-session" },
      );
      expect(res.skipReason).toBe("claim_bind_failed");
      expect(releaseCalls).toEqual([]);
      expect(claimsByKey.size).toBe(2);
      expect(res.message).toContain("sess-batch-stuck");
      expect(res.message).toContain("Stop session");
    }

    // Batch release failure on #62 -> #61 released, #62 failure truthfully reported
    {
      const claimsByKey = new Map<string, IssueClaimSnapshot>();
      const releaseCalls: string[] = [];
      const { app } = makeScopedApp();
      const res = await startIssues(
        {
          source: new IssueProviderSource(() => [
            makeBatchProvider({ claimsByKey, releaseCalls, failReleaseKey: "62" }),
          ]),
          claims: new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW }),
          app,
          settings: () => DEFAULT_SETTINGS,
          holderName: () => "mira",
          bindRetryDelaysMs: [0],
          stopRetryDelaysMs: [0],
        },
        { cwd, ids: [issue1.id, issue2.id], mode: "batch", batchMode: "team-session" },
      );
      expect(res.skipReason).toBe("claim_bind_failed");
      expect(releaseCalls).toEqual(["61", "62"]);
      expect(claimsByKey.has("61")).toBe(false);
      expect(claimsByKey.has("62")).toBe(true);
      expect(res.message).toContain("failed to release claim lock");
      expect(res.message).toContain("#62");
    }
  });

  it("maps blocking_label and checkStart already_claimed distinctly across single, batch, and triage paths", async () => {
    const cwd = tempDir();
    const issue1 = makeIssue("71", "Hold label issue");
    const issue2 = makeIssue("72", "Hold label issue 2");
    const issue3 = makeIssue("73", "Already claimed issue");
    const issue4 = makeIssue("74", "Already claimed issue 2");

    const provider: IssueProvider = {
      id: "github",
      label: "GitHub",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "local",
        delivery: "pr",
      },
      detect: async () => true,
      list: async () => [issue1, issue2, issue3, issue4],
      get: async (_s, key) =>
        [issue1, issue2, issue3, issue4].find((i) => i.ref.key === key)!,
      checkStart: async (_s, key): Promise<IssueStartCheckResult> => {
        if (key === "71" || key === "72") {
          return {
            ok: false,
            code: "blocking_label",
            message: `Issue #${key} 带有阻塞标签：待确认`,
          };
        }
        return {
          ok: false,
          code: "already_claimed",
          message: `Issue #${key} 已被认领`,
        };
      },
    };

    const claims = new ClaimEngine({ storage: createMemoryStorage(), now: () => NOW });
    const { app } = makeScopedApp();
    const ctx = {
      source: new IssueProviderSource(() => [provider]),
      claims,
      app,
      settings: () => DEFAULT_SETTINGS,
      holderName: () => "mira",
    };

    // blocking_label across single, batch, triage
    const singleHold = await startIssues(ctx, { cwd, ids: [issue1.id], mode: "single" });
    expect(singleHold.skipReason).toBe("blocking_label");
    expect(singleHold.data.skipped[0]?.skipReason).toBe("blocking_label");

    const batchHold = await startIssues(ctx, {
      cwd,
      ids: [issue1.id, issue2.id],
      mode: "batch",
      batchMode: "team-session",
    });
    expect(batchHold.skipReason).toBe("blocking_label");
    expect(batchHold.data.skipped.map((s) => s.skipReason)).toEqual([
      "blocking_label",
      "blocking_label",
    ]);

    const triageHold = await triageIssue(ctx, { cwd, id: issue1.id });
    expect(triageHold.skipReason).toBe("blocking_label");
    expect(triageHold.data.skipped[0]?.skipReason).toBe("blocking_label");

    // checkStart already_claimed across single, batch, triage
    const singleClaimed = await startIssues(ctx, { cwd, ids: [issue3.id], mode: "single" });
    expect(singleClaimed.skipReason).toBe("already_claimed");

    const batchClaimed = await startIssues(ctx, {
      cwd,
      ids: [issue3.id, issue4.id],
      mode: "batch",
      batchMode: "team-session",
    });
    expect(batchClaimed.skipReason).toBe("already_claimed");

    const triageClaimed = await triageIssue(ctx, { cwd, id: issue3.id });
    expect(triageClaimed.skipReason).toBe("already_claimed");
  });
});
