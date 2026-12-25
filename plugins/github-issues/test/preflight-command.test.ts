import { createKernel } from "@mira/kernel";
import { COMMAND_CONTRIBUTION_POINT, type CommandDefinition } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { createGithubIssuesPlugin } from "../src/index.ts";
import type { PreflightReport } from "../src/preflight.ts";

function setup(opts?: {
  readonly initialConfig?: Record<string, unknown>;
  readonly allowAutoPreflightInTests?: boolean;
  readonly routeOverride?: (url: URL) => Response | undefined;
  readonly secrets?: {
    get(refOrId: string): Promise<string | undefined>;
    set(id: string, value: string): Promise<string>;
  };
}) {
  let repoProbes = 0;
  let release: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  const notifications: Array<{ title: string; message: string; tone?: string }> = [];
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const overridden = opts?.routeOverride?.(url);
    if (overridden) {
      if (url.pathname === "/repos/acme/platform") {
        repoProbes += 1;
        if (gate) await gate;
      }
      return overridden;
    }
    if (url.pathname === "/repos/acme/platform") {
      repoProbes += 1;
      if (gate) await gate;
      return new Response(
        JSON.stringify({ full_name: "acme/platform", default_branch: "main", permissions: { push: true } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.pathname.endsWith("/check-runs")) {
      return new Response(JSON.stringify({ total_count: 0, check_runs: [] }), { status: 200 });
    }
    if (url.pathname.endsWith("/status")) {
      return new Response(JSON.stringify({ state: "pending", statuses: [] }), { status: 200 });
    }
    if (url.pathname.includes("/commits/")) {
      return new Response(JSON.stringify({ sha: "abc123" }), { status: 200 });
    }
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;

  const kernel = createKernel({
    pluginsConfig: {
      plugins: [
        {
          id: "github-issues",
          enabled: true,
          config: {
            repo: "acme/platform",
            claimMode: "off",
            syncIntervalMinutes: 0,
            ...opts?.initialConfig,
          },
        },
      ],
    },
  });
  const scopedApp = {
    sessions: { list: () => [], get: () => undefined },
    workspaces: { async getDefault() { return undefined; } },
    views: { invalidate() {} },
    storage: { async get() { return undefined; }, async set() {} },
    events: {
      on(topic: string, handler: (payload: unknown) => void) {
        let set = eventListeners.get(topic);
        if (!set) {
          set = new Set();
          eventListeners.set(topic, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
        };
      },
    },
    notify(n: { title: string; message: string; tone?: string }) {
      notifications.push(n);
    },
    every: () => () => {},
  };
  kernel.services.register("app", { forPlugin: () => scopedApp });
  if (opts?.secrets) {
    kernel.services.register("secrets", opts.secrets);
  }
  kernel.register(
    createGithubIssuesPlugin({
      fetchImpl,
      ...(opts?.allowAutoPreflightInTests ? { allowAutoPreflightInTests: true } : {}),
    }),
  );

  return {
    kernel,
    notifications,
    emit(topic: string, payload: unknown = {}) {
      for (const fn of eventListeners.get(topic) ?? []) fn(payload);
    },
    get repoProbes() {
      return repoProbes;
    },
    hold() {
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    release() {
      gate = undefined;
      release?.();
    },
    preflight(params: Record<string, unknown>): Promise<PreflightReport> {
      const cmd = kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c.id === "github.preflight")!;
      return cmd.handler({ repo: "acme/platform", ...params }) as Promise<PreflightReport>;
    },
  };
}

describe("github.preflight command cache", () => {
  it("cached request runs once when there is no cache, then reuses it", async () => {
    const env = setup();
    await env.kernel.reconcile();
    const first = await env.preflight({ cached: true, lang: "zh" });
    expect(first.lang).toBe("zh");
    expect(env.repoProbes).toBe(1);
    const second = await env.preflight({ cached: true, lang: "zh" });
    expect(second).toBe(first);
    expect(env.repoProbes).toBe(1);
  });

  it("re-runs when the cached report is in another language", async () => {
    const env = setup();
    await env.kernel.reconcile();
    await env.preflight({ lang: "zh" });
    expect(env.repoProbes).toBe(1);
    const en = await env.preflight({ cached: true, lang: "en" });
    expect(en.lang).toBe("en");
    expect(env.repoProbes).toBe(2);
    const enAgain = await env.preflight({ cached: true, lang: "en" });
    expect(enAgain).toBe(en);
    expect(env.repoProbes).toBe(2);
  });

  it("concurrent requests for the same repo share one in-flight run", async () => {
    const env = setup();
    await env.kernel.reconcile();
    env.hold();
    const a = env.preflight({ cached: true, lang: "zh" });
    const b = env.preflight({ cached: true, lang: "zh" });
    const c = env.preflight({ repo: "ACME/platform", lang: "zh" });
    await new Promise((r) => setTimeout(r, 10));
    env.release();
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    expect(env.repoProbes).toBe(1);
    expect(rb).toBe(ra);
    expect(rc).toBe(ra);
    // Once settled, an explicit re-check runs again.
    await env.preflight({ lang: "zh" });
    expect(env.repoProbes).toBe(2);
  });

  it("replacing token with another token of the same length invalidates cache", async () => {
    const tokenA = ["ghp", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"].join("_");
    const tokenB = ["ghp", "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"].join("_");
    expect(tokenA.length).toBe(tokenB.length);

    const env = setup({ initialConfig: { token: tokenA } });
    await env.kernel.reconcile();
    await env.preflight({ cached: true, lang: "zh" });
    expect(env.repoProbes).toBe(1);

    // Same length, different content → sha256 config key changes → cache cleared.
    env.kernel.setPluginConfig("github-issues", {
      repo: "acme/platform",
      claimMode: "off",
      syncIntervalMinutes: 0,
      token: tokenB,
    });
    await env.kernel.reconcile();
    await env.preflight({ cached: true, lang: "zh" });
    expect(env.repoProbes).toBe(2);
  });

  it("github.app.updated clears cache and prevents stale in-flight run from repopulating it", async () => {
    const env = setup();
    await env.kernel.reconcile();

    env.hold();
    const staleRun = env.preflight({ lang: "zh" });
    await new Promise((r) => setTimeout(r, 10));
    expect(env.repoProbes).toBe(1);

    // App connects/disconnects while preflight is in-flight.
    env.emit("github.app.updated", {});
    env.release();
    await staleRun;

    // Stale run must NOT have populated the cache, so cached=true probes fresh.
    await env.preflight({ cached: true, lang: "zh" });
    expect(env.repoProbes).toBe(2);
  });

  it("autoPreflight deduplicates missing-permission notifications by repo + credential digest + missing items", async () => {
    const tokenA = ["ghp", "111111111111111111111111111111111111"].join("_");
    const tokenB = ["ghp", "222222222222222222222222222222222222"].join("_");
    const env = setup({
      initialConfig: { token: tokenA },
      allowAutoPreflightInTests: true,
      routeOverride: (url) => {
        if (url.pathname === "/repos/acme/platform") {
          return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
        }
        return undefined;
      },
    });
    await env.kernel.reconcile();
    await new Promise((r) => setTimeout(r, 30));
    expect(env.notifications.length).toBe(1);

    // Re-triggering autoPreflight with the same credential & missing set does not notify again.
    env.emit("github.app.updated", {});
    await new Promise((r) => setTimeout(r, 30));
    expect(env.notifications.length).toBe(1);

    // Switching to a different token produces a new credential digest → notifies once more.
    env.kernel.setPluginConfig("github-issues", {
      repo: "acme/platform",
      claimMode: "off",
      syncIntervalMinutes: 0,
      token: tokenB,
    });
    await env.kernel.reconcile();
    await new Promise((r) => setTimeout(r, 30));
    expect(env.notifications.length).toBe(2);
  });

  it("autoPreflight uses background priority (pauses under 20% quota), while manual preflight uses user priority", async () => {
    const resetSec = Math.floor((Date.now() + 600_000) / 1000);
    const lowQuotaHeaders = {
      "Content-Type": "application/json",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "100",
      "x-ratelimit-reset": String(resetSec),
    };
    const env = setup({
      allowAutoPreflightInTests: true,
      routeOverride: (url) => {
        if (url.pathname === "/repos/acme/platform") {
          return new Response(
            JSON.stringify({ full_name: "acme/platform", default_branch: "main", permissions: { push: true } }),
            { status: 200, headers: lowQuotaHeaders },
          );
        }
        return undefined;
      },
    });
    await env.kernel.reconcile();
    // Initial autoPreflight observes low quota (< 20%) on its first response.
    await new Promise((r) => setTimeout(r, 30));
    const probesAfterFirst = env.repoProbes;
    expect(probesAfterFirst).toBe(1);

    // Triggering autoPreflight again uses background priority → blocked by quota guard (no new network probe).
    env.emit("github.app.updated", {});
    await new Promise((r) => setTimeout(r, 30));
    expect(env.repoProbes).toBe(probesAfterFirst);

    // Manual github.preflight uses user priority → bypasses the 20% background guard and hits network.
    const manual = await env.preflight({ lang: "zh" });
    expect(env.repoProbes).toBe(probesAfterFirst + 1);
    expect(manual.items.find((i) => i.id === "repo_read")?.state).toBe("ok");
  });

  it("does not cache preflight reports containing rate_limited items", async () => {
    const resetSec = Math.floor((Date.now() + 600_000) / 1000);
    const lowQuotaHeaders = {
      "Content-Type": "application/json",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "100",
      "x-ratelimit-reset": String(resetSec),
    };
    const env = setup({
      allowAutoPreflightInTests: true,
      routeOverride: (url) => {
        if (url.pathname === "/repos/acme/platform") {
          return new Response(
            JSON.stringify({ full_name: "acme/platform", default_branch: "main", permissions: { push: true } }),
            { status: 200, headers: lowQuotaHeaders },
          );
        }
        return undefined;
      },
    });
    await env.kernel.reconcile();
    await new Promise((r) => setTimeout(r, 30));
    const probesAfterFirst = env.repoProbes;
    expect(probesAfterFirst).toBe(1);

    // Second background autoPreflight is rate-limited by the 20% quota guard and must NOT populate preflightCache.
    env.emit("github.app.updated", {});
    await new Promise((r) => setTimeout(r, 30));
    expect(env.repoProbes).toBe(probesAfterFirst);

    // Subsequent cached=true query must not receive the rate-limited background report; it probes fresh.
    const fresh = await env.preflight({ cached: true, lang: "zh" });
    expect(env.repoProbes).toBe(probesAfterFirst + 1);
    expect(fresh.items.find((i) => i.id === "repo_read")?.state).toBe("ok");
  });

  it("initial async secret token load does not trigger a duplicate startup autoPreflight", async () => {
    const token = ["ghp", "333333333333333333333333333333333333"].join("_");
    let resolveSecret: ((value: string | undefined) => void) | undefined;
    const env = setup({
      allowAutoPreflightInTests: true,
      secrets: {
        get: () =>
          new Promise<string | undefined>((resolve) => {
            resolveSecret = resolve;
          }),
        set: async () => "secret:github.token",
      },
    });
    await env.kernel.reconcile();
    await new Promise((r) => setTimeout(r, 30));
    expect(env.repoProbes).toBe(1);

    // Resolving the initial secret lookup after startup must not invalidate cache or re-run autoPreflight.
    resolveSecret?.(token);
    await new Promise((r) => setTimeout(r, 30));
    expect(env.repoProbes).toBe(1);
  });
});
