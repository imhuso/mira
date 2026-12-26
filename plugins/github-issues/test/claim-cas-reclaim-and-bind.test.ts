import { describe, expect, it } from "vitest";
import {
  GithubClaimEngine,
  formatClaimMessage,
  type ClaimStorageAdapter,
  type IssueClaimRecord,
} from "../src/claims.ts";

type TestWorkflowPolicy = Parameters<GithubClaimEngine["releaseClaim"]>[0]["policy"];

const REPO = { owner: "acme", repo: "app", slug: "acme/app" } as const;
const ZERO_OID = "0000000000000000000000000000000000000000";

function makeStorage(): {
  readonly adapter: ClaimStorageAdapter;
  readonly map: Map<string, unknown>;
} {
  const map = new Map<string, unknown>();
  return {
    map,
    adapter: {
      get: async <T,>(key: string) => map.get(key) as T | undefined,
      set: async <T,>(key: string, value: T) => {
        map.set(key, value);
      },
    },
  };
}

function makePolicy(mode: "remote" | "local"): TestWorkflowPolicy {
  return {
    claimMode: mode,
    claimRefPrefix: "claims/issue-",
    claimLeaseMinutes: 60,
    blockingLabels: [],
    checkBlockedDependencies: false,
    skipParentIssues: false,
    maxActiveClaimsPerSession: 0,
    overlapBaseBranch: "main",
    statusLabels: { inProgress: "", review: "", done: "" },
    trustedAuthors: "all",
    externalReviewMode: "off",
    externalReleaseTier: "auto",
  } as unknown as TestWorkflowPolicy;
}

describe("GithubClaimEngine CAS reclaim & bind integrity", () => {
  it("remote compareAndDelete uses GraphQL updateRefs with beforeOid + zero afterOid and clears token/cache", async () => {
    const { adapter, map } = makeStorage();
    const policy = makePolicy("remote");
    const expiresAt = "2026-12-24T08:00:00.000Z";
    const initialSha = "1111111111111111111111111111111111111111";
    let refSha: string | null = initialSha;
    const refMessages = new Map<string, string>([
      [
        initialSha,
        formatClaimMessage({
          ownerToken: "mira@mac:abcd",
          holderLabel: "mira@mac",
          sessionId: "starting-123",
          acquiredAt: "2026-12-24T07:00:00.000Z",
          since: "2026-12-24T07:00:00.000Z",
          tool: "mira",
          host: "mac",
          expiresAt,
          kind: "work",
        }),
      ],
    ]);
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const parsedBody =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body: parsedBody });

      if (method === "GET" && url.endsWith("/git/ref/claims/issue-42")) {
        if (!refSha) return new Response("not found", { status: 404 });
        return Response.json({ object: { type: "commit", sha: refSha } });
      }
      if (method === "GET" && url.includes("/git/commits/")) {
        const sha = url.split("/git/commits/")[1]!;
        const message = refMessages.get(sha);
        if (!message) return new Response("missing", { status: 404 });
        return Response.json({ message });
      }
      if (method === "GET" && url.endsWith("/repos/acme/app")) {
        return Response.json({ default_branch: "main", node_id: "R_kgDO12345" });
      }
      if (method === "POST" && url.endsWith("/graphql")) {
        const vars = parsedBody?.variables;
        if (
          vars?.repoId === "R_kgDO12345" &&
          vars?.name === "refs/claims/issue-42" &&
          vars?.before === refSha &&
          vars?.after === ZERO_OID
        ) {
          refSha = null;
          return Response.json({ data: { updateRefs: { clientMutationId: null } } });
        }
        return Response.json({ errors: [{ message: "beforeOid mismatch" }] });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const engine = new GithubClaimEngine({
      fetchImpl,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({ Authorization: "Bearer test" }),
      storage: adapter,
    });

    await engine.setStoredClaimToken(REPO.slug, 42, {
      ownerToken: "mira@mac:abcd",
      sessionId: "starting-123",
    });

    const res = await engine.releaseClaim({
      repo: REPO,
      issueNumber: 42,
      policy,
      compareAndDelete: true,
      expectedCommitSha: initialSha,
      expectedOwnerToken: "mira@mac:abcd",
      expectedSessionId: "starting-123",
      expectedExpiresAt: expiresAt,
    });

    expect(res.ok).toBe(true);
    expect(refSha).toBeNull();
    // Never issued an unconditional REST DELETE
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    // Stored remote token cleaned up
    expect((map.get("claimTokens:acme/app") as Record<string, unknown>)?.["42"]).toBeUndefined();
  });

  it("remote compareAndDelete aborts without REST DELETE when repo node_id is unavailable or ref changed concurrently", async () => {
    const { adapter } = makeStorage();
    const policy = makePolicy("remote");
    const shaV1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const shaV2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let refSha = shaV1;
    let provideNodeId = false;
    const messages = new Map<string, string>([
      [
        shaV1,
        formatClaimMessage({
          ownerToken: "mira@mac:1111",
          holderLabel: "mira@mac",
          sessionId: "starting-1",
          acquiredAt: "2026-12-24T07:00:00.000Z",
          since: "2026-12-24T07:00:00.000Z",
          tool: "mira",
          host: "mac",
          expiresAt: "2026-12-24T08:00:00.000Z",
          kind: "work",
        }),
      ],
      [
        shaV2,
        formatClaimMessage({
          ownerToken: "mira@mac:2222",
          holderLabel: "mira@mac",
          sessionId: "sess-renewed",
          acquiredAt: "2026-12-24T11:55:00.000Z",
          since: "2026-12-24T11:55:00.000Z",
          tool: "mira",
          host: "mac",
          expiresAt: "2026-12-24T13:00:00.000Z",
          kind: "work",
        }),
      ],
    ]);
    let deleteCount = 0;

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "DELETE") {
        deleteCount += 1;
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.endsWith("/git/ref/claims/issue-43")) {
        return Response.json({ object: { type: "commit", sha: refSha } });
      }
      if (method === "GET" && url.includes("/git/commits/")) {
        const sha = url.split("/git/commits/")[1]!;
        return Response.json({ message: messages.get(sha) ?? "" });
      }
      if (method === "GET" && url.endsWith("/repos/acme/app")) {
        return Response.json(
          provideNodeId
            ? { default_branch: "main", node_id: "R_kgDO99999" }
            : { default_branch: "main" },
        );
      }
      if (method === "POST" && url.endsWith("/graphql")) {
        // Simulate concurrent update right before updateRefs executes
        refSha = shaV2;
        return Response.json({ errors: [{ message: "Reference cannot be updated" }] });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const engine = new GithubClaimEngine({
      fetchImpl,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({ Authorization: "Bearer test" }),
      storage: adapter,
    });

    // Missing repo node_id -> aborts without falling back to REST DELETE
    const noNodeRes = await engine.releaseClaim({
      repo: REPO,
      issueNumber: 43,
      policy,
      compareAndDelete: true,
      expectedCommitSha: shaV1,
      expectedOwnerToken: "mira@mac:1111",
      expectedSessionId: "starting-1",
    });
    expect(noNodeRes.ok).toBe(false);
    expect(noNodeRes.code).toBe("CLAIM_CAS_UNAVAILABLE");
    expect(deleteCount).toBe(0);
    expect(refSha).toBe(shaV1);

    // Node id present, but ref changes before updateRefs -> aborts with CLAIM_CHANGED and preserves new lock
    provideNodeId = true;
    const racedRes = await engine.releaseClaim({
      repo: REPO,
      issueNumber: 43,
      policy,
      compareAndDelete: true,
      expectedCommitSha: shaV1,
      expectedOwnerToken: "mira@mac:1111",
      expectedSessionId: "starting-1",
    });
    expect(racedRes.ok).toBe(false);
    expect(racedRes.code).toBe("CLAIM_CHANGED");
    expect(racedRes.conflictHolder?.sessionId).toBe("sess-renewed");
    expect(deleteCount).toBe(0);
    expect(refSha).toBe(shaV2);
  });

  it("local compareAndDelete re-reads inside storage lock and aborts when lock changed", async () => {
    const policy = makePolicy("local");
    const store = new Map<string, unknown>();
    const original: IssueClaimRecord = {
      issueNumber: 44,
      repoSlug: REPO.slug,
      mode: "local",
      ownerToken: "tok-old",
      holderLabel: "mira@mac",
      sessionId: "starting-44",
      acquiredAt: "2026-12-24T07:00:00.000Z",
      since: "2026-12-24T07:00:00.000Z",
      tool: "mira",
      host: "mac",
      expiresAt: "2026-12-24T08:00:00.000Z",
      kind: "work",
    };
    const renewed: IssueClaimRecord = {
      ...original,
      ownerToken: "tok-new",
      sessionId: "sess-real-44",
      expiresAt: "2026-12-24T13:00:00.000Z",
    };
    store.set("localClaims:acme/app", { "44": original });

    let reads = 0;
    const adapter: ClaimStorageAdapter = {
      async get<T>(key: string) {
        if (key === "localClaims:acme/app") {
          reads += 1;
          // On the second read (inside withStorageLock), simulate concurrent renewal
          if (reads === 2) {
            store.set(key, { "44": renewed });
          }
        }
        return store.get(key) as T | undefined;
      },
      async set<T>(key: string, value: T) {
        store.set(key, value);
      },
    };

    const engine = new GithubClaimEngine({
      fetchImpl: (async () => new Response("unused", { status: 500 })) as typeof fetch,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      storage: adapter,
    });

    const raced = await engine.releaseClaim({
      repo: REPO,
      issueNumber: 44,
      policy,
      compareAndDelete: true,
      expectedOwnerToken: "tok-old",
      expectedSessionId: "starting-44",
      expectedExpiresAt: original.expiresAt,
    });
    expect(raced.ok).toBe(false);
    expect(raced.code).toBe("CLAIM_CHANGED");
    expect(raced.conflictHolder?.sessionId).toBe("sess-real-44");
    expect(
      (store.get("localClaims:acme/app") as Record<string, IssueClaimRecord>)["44"]?.sessionId,
    ).toBe("sess-real-44");
  });

  it("handoverClaim rejects bind without force when lock was reassigned to another owner", async () => {
    const { adapter } = makeStorage();
    const policy = makePolicy("local");
    const engine = new GithubClaimEngine({
      fetchImpl: (async () => new Response("unused", { status: 500 })) as typeof fetch,
      getApiBaseUrl: () => "https://api.github.test",
      buildHeaders: () => ({}),
      storage: adapter,
    });

    await engine.upsertStoredClaimRecord(REPO.slug, {
      issueNumber: 45,
      repoSlug: REPO.slug,
      mode: "local",
      ownerToken: "tok-other",
      holderLabel: "bob",
      sessionId: "sess-bob",
      acquiredAt: "2026-12-24T11:00:00.000Z",
      since: "2026-12-24T11:00:00.000Z",
      tool: "claude",
      host: "other-mac",
      expiresAt: "2026-12-24T13:00:00.000Z",
      kind: "work",
    });

    const res = await engine.handoverClaim({
      repo: REPO,
      issueNumber: 45,
      policy,
      sessionId: "sess-ours",
      fromToken: "tok-ours",
      expectedSessionId: "starting-45",
    });

    expect(res.ok).toBe(false);
    expect(res.code).toBe("NOT_OWNER");
    const latest = await engine.getClaim(REPO, 45, policy, { fresh: true });
    expect(latest.claim?.sessionId).toBe("sess-bob");
  });
});
