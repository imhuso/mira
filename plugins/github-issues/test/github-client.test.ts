import { describe, expect, it, vi } from "vitest";
import { CACHE_HIT_HEADER, GithubClient, isQuotaGuarded } from "../src/github-client.ts";

const NOW = 1_700_000_000_000;
const RESET_S = NOW / 1000 + 600;

function quotaHeaders(remaining: number, limit = 5000): Record<string, string> {
  return {
    "x-ratelimit-limit": String(limit),
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": String(RESET_S),
  };
}

describe("GithubClient", () => {
  it("serves 304 from the ETag cache and sends If-None-Match", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('[{"n":1}]', { status: 200, headers: { etag: '"v1"', ...quotaHeaders(4000) } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: quotaHeaders(4000) }));
    const client = new GithubClient({ fetchImpl, now: () => NOW, tokenProvider: async () => "tok" });

    const first = await client.request("https://api.github.com/repos/o/r/issues");
    expect(await first.json()).toEqual([{ n: 1 }]);
    const second = await client.request("https://api.github.com/repos/o/r/issues");

    expect(second.status).toBe(200);
    expect(second.headers.get(CACHE_HIT_HEADER)).toBe("hit");
    expect(await second.json()).toEqual([{ n: 1 }]);
    const sent = new Headers(fetchImpl.mock.calls[1]![1]!.headers);
    expect(sent.get("If-None-Match")).toBe('"v1"');
    expect(sent.get("Authorization")).toBe("Bearer tok");
  });

  it("refuses background requests below 20% quota but lets user requests through", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response("{}", { status: 200, headers: quotaHeaders(999) }));
    const client = new GithubClient({ fetchImpl, now: () => NOW });
    await client.request("https://api.github.com/rate");
    expect(client.rateLimit()?.remaining).toBe(999);

    const bg = await client.request("https://api.github.com/x", { priority: "background" });
    expect(bg.status).toBe(429);
    expect(isQuotaGuarded(bg)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const user = await client.request("https://api.github.com/x", { priority: "user" });
    expect(user.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("tracks graphql quota separately from REST", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("{}", { status: 200, headers: quotaHeaders(10) }))
      .mockResolvedValue(new Response("{}", { status: 200, headers: quotaHeaders(4000) }));
    const client = new GithubClient({ fetchImpl, now: () => NOW });
    await client.request("https://api.github.com/repos/o/r");
    const gql = await client.request("https://api.github.com/graphql", {
      method: "POST",
      priority: "background",
    });
    expect(gql.status).toBe(200);
  });

  it("cools down after 403 with exhausted quota until reset", async () => {
    let now = NOW;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("limited", { status: 403, headers: quotaHeaders(0) }))
      .mockResolvedValue(new Response("{}", { status: 200, headers: quotaHeaders(5000) }));
    const client = new GithubClient({ fetchImpl, now: () => now });
    expect((await client.request("https://api.github.com/a")).status).toBe(403);

    const blocked = await client.request("https://api.github.com/a");
    expect(blocked.status).toBe(429);
    expect(isQuotaGuarded(blocked)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now = RESET_S * 1000 + 1;
    expect((await client.request("https://api.github.com/a")).status).toBe(200);
  });

  it("honours retry-after on 429", async () => {
    let now = NOW;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("slow", { status: 429, headers: { "retry-after": "30" } }))
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const client = new GithubClient({ fetchImpl, now: () => now });
    await client.request("https://api.github.com/a");
    now += 29_000;
    expect(isQuotaGuarded(await client.request("https://api.github.com/a"))).toBe(true);
    now += 2_000;
    expect((await client.request("https://api.github.com/a")).status).toBe(200);
  });
});
