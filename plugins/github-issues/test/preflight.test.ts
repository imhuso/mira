import { describe, expect, it } from "vitest";
import { GithubClient } from "../src/github-client.ts";
import {
  buildGithubPermissionGuidance,
  formatCiPermissionGateHint,
  redactSecrets,
  runGithubCredentialPreflight,
  type PreflightReport,
} from "../src/preflight.ts";

// Assembled at runtime so no token-shaped literal lives in the repository.
const FAKE_TOKEN = ["ghp", "FAKEsecret0000000000000000000000000"].join("_");
const SHA = "abc123def456";

type Route = (path: string) => Response | Promise<Response>;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeFetch(route: Route, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    // Mira's real fetcher attaches the credential; simulate it so leaks would be visible.
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${FAKE_TOKEN}`);
    expect((init?.method ?? "GET").toUpperCase()).toBe("GET");
    seen.push(url.pathname);
    return route(url.pathname);
  }) as typeof fetch;
}

const FG_HEADERS = { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4999" };

function baseRoute(overrides: Record<string, () => Response>): Route {
  return (p) => {
    for (const [suffix, fn] of Object.entries(overrides)) {
      if (p.endsWith(suffix)) return fn();
    }
    if (p === "/repos/o/r") return json({ default_branch: "main", private: true }, 200, FG_HEADERS);
    if (p === "/repos/o/r/issues") return json([], 200, FG_HEADERS);
    if (p === "/repos/o/r/pulls") return json([], 200, FG_HEADERS);
    if (p === "/repos/o/r/commits") return json([{ sha: SHA }], 200, FG_HEADERS);
    if (p.endsWith("/check-runs")) return json({ total_count: 1, check_runs: [{ name: "ci" }] });
    if (p.endsWith("/status")) return json({ total_count: 1, statuses: [{ state: "success" }] });
    return json({ message: "Not Found" }, 404);
  };
}

async function run(route: Route, appCoversRepo = false): Promise<PreflightReport> {
  return runGithubCredentialPreflight({
    owner: "o",
    repo: "r",
    apiBaseUrl: "https://api.github.com",
    fetchFn: makeFetch(route),
    appCoversRepo,
    now: () => 1,
  });
}

const stateOf = (r: PreflightReport, id: string) => r.items.find((i) => i.id === id)?.state;

function assertNoSecret(r: PreflightReport): void {
  const dump = JSON.stringify(r);
  expect(dump).not.toContain(FAKE_TOKEN);
  expect(dump).not.toContain("FAKEsecret");
}

describe("github credential preflight", () => {
  it("all readable with CI → ok, no guidance", async () => {
    const r = await run(baseRoute({}));
    expect(stateOf(r, "repo_read")).toBe("ok");
    expect(stateOf(r, "checks_read")).toBe("ok");
    expect(stateOf(r, "statuses_read")).toBe("ok");
    expect(r.hasMissing).toBe(false);
    expect(r.guidance).toBe("");
    assertNoSecret(r);
  });

  it("200 + empty arrays means no CI, not missing permission", async () => {
    const r = await run(
      baseRoute({
        "/check-runs": () => json({ total_count: 0, check_runs: [] }),
        "/status": () => json({ total_count: 0, statuses: [], state: "pending" }),
      }),
    );
    expect(stateOf(r, "checks_read")).toBe("ok");
    expect(stateOf(r, "statuses_read")).toBe("ok");
    expect(r.items.find((i) => i.id === "checks_read")?.note).toContain("No CI detected");
    // Machine-readable reason lets UIs tell "no CI" apart from missing permission.
    expect(r.items.find((i) => i.id === "checks_read")?.reason).toBe("no_ci");
    expect(r.items.find((i) => i.id === "statuses_read")?.reason).toBe("no_ci");
    expect(r.lang).toBe("en");
    expect(r.hasMissing).toBe(false);
  });

  it("check-runs present with empty statuses does not mark statuses_read as no_ci", async () => {
    const r = await run(
      baseRoute({
        "/check-runs": () => json({ total_count: 1, check_runs: [{ name: "ci" }] }),
        "/status": () => json({ total_count: 0, statuses: [], state: "pending" }),
      }),
    );
    expect(stateOf(r, "checks_read")).toBe("ok");
    expect(stateOf(r, "statuses_read")).toBe("ok");
    expect(r.items.find((i) => i.id === "checks_read")?.reason).toBeUndefined();
    expect(r.items.find((i) => i.id === "statuses_read")?.reason).toBeUndefined();
    expect(r.items.find((i) => i.id === "statuses_read")?.note).toBeUndefined();
  });

  it("empty repository (commits 409) → contents_read is unverifiable with no_ref, not server_error", async () => {
    const r = await run(
      baseRoute({
        "/repos/o/r/commits": () => json({ message: "Git Repository is empty." }, 409, FG_HEADERS),
      }),
    );
    const contents = r.items.find((i) => i.id === "contents_read");
    expect(contents?.state).toBe("unverifiable");
    expect(contents?.reason).toBe("no_ref");
    expect(contents?.httpStatus).toBe(409);
    expect(stateOf(r, "checks_read")).toBe("unverifiable");
    expect(r.items.find((i) => i.id === "checks_read")?.reason).toBe("no_ref");
    expect(stateOf(r, "statuses_read")).toBe("unverifiable");
    expect(r.items.find((i) => i.id === "statuses_read")?.reason).toBe("no_ref");
    expect(r.hasMissing).toBe(false);
  });

  it("GithubClient cooldown response → unverifiable + rate_limited, never network_error", async () => {
    const nowMs = 1_000_000;
    let networkCalls = 0;
    const client = new GithubClient({
      now: () => nowMs,
      fetchImpl: (async () => {
        networkCalls += 1;
        return json({ message: "secondary rate limit" }, 429, { "retry-after": "120" });
      }) as unknown as typeof fetch,
    });
    // Trigger cooldown on the client.
    await client.request("https://api.github.com/repos/o/r");
    expect(networkCalls).toBe(1);

    // Subsequent preflight hits local cooldown guard (no network call).
    const r = await runGithubCredentialPreflight({
      owner: "o",
      repo: "r",
      apiBaseUrl: "https://api.github.com",
      fetchFn: client.fetcher("user"),
      now: () => nowMs,
    });
    expect(networkCalls).toBe(1);
    expect(r.items.every((i) => i.state === "unverifiable")).toBe(true);
    expect(r.items.every((i) => i.reason === "rate_limited")).toBe(true);
    expect(r.items[0]?.detail).toContain("rate limit");
  });

  it("GithubClient background quota guard → unverifiable + rate_limited, while user priority passes", async () => {
    const nowMs = 1_000_000;
    const resetSec = Math.floor((nowMs + 600_000) / 1000);
    const lowQuotaHeaders = {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "100",
      "x-ratelimit-reset": String(resetSec),
    };
    const seen: string[] = [];
    const client = new GithubClient({
      now: () => nowMs,
      fetchImpl: makeFetch(
        baseRoute({
          "/repos/o/r": () => json({ default_branch: "main", private: true }, 200, lowQuotaHeaders),
        }),
        seen,
      ),
    });
    // Prime client with low remaining quota (< 20%).
    await client.request("https://api.github.com/repos/o/r");
    const callsAfterPrime = seen.length;

    const bgReport = await runGithubCredentialPreflight({
      owner: "o",
      repo: "r",
      apiBaseUrl: "https://api.github.com",
      fetchFn: client.fetcher("background"),
      now: () => nowMs,
    });
    expect(seen.length).toBe(callsAfterPrime);
    expect(bgReport.items.every((i) => i.state === "unverifiable")).toBe(true);
    expect(bgReport.items.every((i) => i.reason === "rate_limited")).toBe(true);
    expect(bgReport.items[0]?.detail).toContain("quota is low");

    const userReport = await runGithubCredentialPreflight({
      owner: "o",
      repo: "r",
      apiBaseUrl: "https://api.github.com",
      fetchFn: client.fetcher("user"),
      now: () => nowMs,
    });
    expect(seen.length).toBeGreaterThan(callsAfterPrime);
    expect(stateOf(userReport, "repo_read")).toBe("ok");
  });

  it("403 on checks/status → missing_permission with guidance, accepted-permissions header kept", async () => {
    const r = await run(
      baseRoute({
        "/check-runs": () =>
          json({ message: "Resource not accessible by integration" }, 403, {
            "x-accepted-github-permissions": "checks=read",
            "x-ratelimit-remaining": "4000",
          }),
        "/status": () => json({ message: "Resource not accessible by integration" }, 403),
      }),
      true,
    );
    expect(stateOf(r, "checks_read")).toBe("missing_permission");
    expect(stateOf(r, "statuses_read")).toBe("missing_permission");
    expect(r.items.find((i) => i.id === "checks_read")?.acceptedPermissions).toBe("checks=read");
    expect(r.items.find((i) => i.id === "checks_read")?.reason).toBe("forbidden");
    expect(r.credentialKind).toBe("app");
    expect(r.guidance).toContain("GitHub Apps");
    expect(r.guidance).toContain("Checks: Read-only");
    expect(r.guidance).toContain("Commit statuses: Read-only");
    expect(r.guidance).toContain("installation");
    expect(r.guidance).not.toContain("Fine-grained tokens");
    expect(r.guidance).toContain("gh api repos/o/r/commits/");
    expect(r.guidance).toContain("mira github preflight");
    assertNoSecret(r);
  });

  it("401 on repo → all items missing_permission", async () => {
    const r = await run(baseRoute({ "/repos/o/r": () => json({ message: "Bad credentials" }, 401) }));
    expect(r.items.every((i) => i.state === "missing_permission")).toBe(true);
    expect(r.items[0]?.detail).toContain("401");
    // Unknown credential → all three forms listed.
    expect(r.guidance).toContain("GitHub Apps");
    expect(r.guidance).toContain("Fine-grained tokens");
    expect(r.guidance).toContain("gh auth refresh -s repo");
    assertNoSecret(r);
  });

  it("rate limit (403 + remaining=0) → unverifiable, not missing", async () => {
    const r = await run(
      baseRoute({
        "/check-runs": () =>
          json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0" }),
        "/status": () => json({ message: "API rate limit exceeded for user" }, 403),
      }),
    );
    expect(stateOf(r, "checks_read")).toBe("unverifiable");
    expect(stateOf(r, "statuses_read")).toBe("unverifiable");
    expect(r.hasMissing).toBe(false);
  });

  it("429 → unverifiable", async () => {
    const r = await run(baseRoute({ "/repos/o/r/issues": () => json({ message: "slow down" }, 429) }));
    expect(stateOf(r, "issues_read")).toBe("unverifiable");
  });

  it("network failure → network_error, never throws, error text redacted", async () => {
    const r = await run(() => {
      throw new Error(`connect ECONNREFUSED (Authorization: Bearer ${FAKE_TOKEN})`);
    });
    expect(r.items.every((i) => i.state === "network_error")).toBe(true);
    assertNoSecret(r);
  });

  it("classic token scopes drive write inference", async () => {
    const r = await run(
      baseRoute({
        "/repos/o/r": () =>
          json({ default_branch: "main", private: true }, 200, { "x-oauth-scopes": "read:org" }),
      }),
    );
    expect(r.credentialKind).toBe("classic");
    expect(stateOf(r, "issues_write")).toBe("missing_permission");
    expect(r.guidance).toContain("gh auth refresh -s repo");
    expect(r.guidance).not.toContain("GitHub Apps →");
  });

  it("fine-grained write cannot be proven read-only → unverifiable", async () => {
    const r = await run(baseRoute({}));
    expect(r.credentialKind).toBe("fine_grained");
    expect(stateOf(r, "issues_write")).toBe("unverifiable");
  });

  it("only issues GET requests (no writes)", async () => {
    const seen: string[] = [];
    await runGithubCredentialPreflight({
      owner: "o",
      repo: "r",
      apiBaseUrl: "https://api.github.com",
      fetchFn: makeFetch(baseRoute({}), seen),
    });
    expect(seen.length).toBeLessThanOrEqual(6);
  });
});

describe("guidance", () => {
  it("gate hint states this is a permission problem, not missing CI", () => {
    const zh = formatCiPermissionGateHint({ credentialKind: "unknown", owner: "o", repo: "r", ref: SHA, status: 403, lang: "zh" });
    expect(zh).toContain("权限问题");
    expect(zh).toContain("不是仓库没配 CI");
    expect(zh).toContain(`gh api repos/o/r/commits/${SHA}/check-runs`);
    const en = formatCiPermissionGateHint({ credentialKind: "fine_grained", owner: "o", repo: "r", lang: "en" });
    expect(en).toContain("not a repository without CI");
    expect(en).toContain("Fine-grained");
  });

  it("guidance never mentions internal decision ids", () => {
    const g = buildGithubPermissionGuidance({ credentialKind: "unknown", owner: "o", repo: "r" });
    expect(g).not.toMatch(/ADR/);
  });

  it("redactSecrets strips token-like strings, JWTs, and Basic auth", () => {
    expect(redactSecrets(`x ${FAKE_TOKEN} y`)).not.toContain(FAKE_TOKEN);
    expect(redactSecrets("github_pat_ABCDEFGH12345678_zzz")).toContain("[redacted]");
    expect(redactSecrets("Bearer abcdefgh12345")).toBe("Bearer [redacted]");
    const fakeJwt = [
      "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJpc3MiOiIxMjM0NSIsImV4cCI6OTk5OTk5fQ",
      "sigPart_0123456789-abcdef",
    ].join(".");
    expect(redactSecrets(`failed with ${fakeJwt} in header`)).toBe("failed with [redacted] in header");
    expect(redactSecrets("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic [redacted]");
    expect(redactSecrets("basic Zm9vOmJhcg==")).toBe("basic [redacted]");
    expect(redactSecrets("Authorization: Basic abcdefghijkl")).toBe("Authorization: Basic [redacted]");
    expect(redactSecrets("basic abcdefghij==")).toBe("basic [redacted]");
    expect(redactSecrets("Basic authentication is not supported")).toBe(
      "Basic authentication is not supported",
    );
    expect(redactSecrets("Basic auth failed")).toBe("Basic auth failed");
  });
});
