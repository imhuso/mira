import { describe, expect, it } from "vitest";
import { DEFAULT_BLOCKING_LABELS_CSV, parseCsvLabels } from "../src/policy.ts";
import { createGithubIssueProvider, type GithubProviderIssue } from "../src/provider.ts";

describe("createGithubIssueProvider required comment", () => {
  it.each(["remote", "off"] as const)(
    "refuses to start but still allows triage when the check fails (claims %s)",
    async (claimMode) => {
      const provider = createGithubIssueProvider({
        resolveRepo: () => ({ slug: "acme/demo", owner: "acme", repo: "demo" }),
        getApiBaseUrl: () => "https://api.github.com",
        buildHeaders: () => ({}),
        fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch,
        loadIssues: async () => [],
        syncIssues: async () => ({ ok: true, message: "ok" }),
        syncIssueDetail: async () => ({ ok: false, message: "offline" }),
        markIssueStatus: async () => ({ ok: true }),
        patchLocalIssue: async () => {},
        getPolicy: async () => ({ blockingLabels: [], claimMode }),
        precheckStart: async () => {
          throw new Error("offline");
        },
        checkRequiredComment: async () => {
          throw new Error("offline");
        },
      });
      const check = (action: "start" | "triage") =>
        provider.checkStart!({ cwd: "/tmp/demo" }, "acme/demo#1", {
          action,
          cwd: "/tmp/demo",
          sessionId: "s1",
        });
      expect(await check("start")).toMatchObject({ ok: false, code: "not_ready" });
      expect(await check("triage")).toMatchObject({ ok: true });
    },
  );
});

describe("createGithubIssueProvider blocking label matching", () => {
  it("blocks on hold labels (e.g. 阻塞:观察期, 阻塞:推迟) but not on where an issue came from", async () => {
    const blockingLabels = parseCsvLabels(DEFAULT_BLOCKING_LABELS_CSV);
    const issues: GithubProviderIssue[] = [
      {
        number: 3049,
        title: "Ready bug",
        body: "",
        state: "open",
        author: "alice",
        url: "https://github.com/acme/demo/issues/3049",
        labels: ["缺陷", "mall", "优先级:低"],
        updatedAt: "2026-12-18T00:00:00Z",
        workStatus: "open",
      },
      {
        number: 2876,
        title: "Observation window",
        body: "",
        state: "open",
        author: "alice",
        url: "https://github.com/acme/demo/issues/2876",
        labels: ["优先级:中", "阻塞:观察期"],
        updatedAt: "2026-12-18T00:00:00Z",
        workStatus: "open",
      },
      {
        number: 2512,
        title: "Deferred chore",
        body: "",
        state: "open",
        author: "alice",
        url: "https://github.com/acme/demo/issues/2512",
        labels: ["阻塞:推迟"],
        updatedAt: "2026-12-18T00:00:00Z",
        workStatus: "open",
      },
      {
        number: 3002,
        title: "Inspection finding",
        body: "",
        state: "open",
        author: "alice",
        url: "https://github.com/acme/demo/issues/3002",
        labels: ["维护", "来源:巡检", "部署"],
        updatedAt: "2026-12-18T00:00:00Z",
        workStatus: "open",
      },
    ];

    const provider = createGithubIssueProvider({
      resolveRepo: () => ({ slug: "acme/demo", owner: "acme", repo: "demo" }),
      getApiBaseUrl: () => "https://api.github.com",
      buildHeaders: () => ({ Authorization: "Bearer ghp_test" }),
      fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch,
      loadIssues: async () => issues,
      syncIssues: async () => ({ ok: true, message: "ok" }),
      syncIssueDetail: async () => ({ ok: true, message: "ok" }),
      markIssueStatus: async () => ({ ok: true }),
      patchLocalIssue: async () => {},
      getPolicy: async () => ({
        blockingLabels,
        claimMode: "remote",
      }),
    });

    const all = await provider.list({ cwd: "/tmp/demo" });
    expect(Object.fromEntries(all.map((i) => [i.key, i.status]))).toEqual({
      "acme/demo#3049": "ready",
      "acme/demo#2876": "blocked",
      "acme/demo#2512": "blocked",
      "acme/demo#3002": "ready",
    });

    const ready = await provider.list({ cwd: "/tmp/demo" }, { status: "ready" });
    expect(ready.map((i) => i.key).sort()).toEqual(["acme/demo#3002", "acme/demo#3049"]);
  });
});
