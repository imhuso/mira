import { createKernel } from "@mira/kernel";
import {
  UI_CONTENT_CONTRIBUTION_POINT,
  type ContentContribution,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  createGithubIssuesPlugin,
  GITHUB_CONTENT_CONTRIBUTION_ID,
} from "../src/index.ts";

describe("@mira/plugin-github-issues ui.content contribution", () => {
  it("contributes URL/text patterns, resolves local & remote entities, and renders github-issue fences", async () => {
    const kv = new Map<string, unknown>();
    kv.set("issues:acme/demo", [
      {
        number: 18,
        title: "支持会话流可扩展内容渲染",
        body: "统一内链外链与插件实体芯片。",
        state: "open",
        url: "https://github.com/acme/demo/issues/18",
        author: "alice",
        labels: ["enhancement", "ui"],
        updatedAt: "2026-12-06T00:00:00Z",
        workStatus: "in_progress",
        pullRequest: {
          number: 42,
          url: "https://github.com/acme/demo/pull/42",
          title: "feat: extensible content render registry",
          state: "merged",
        },
      },
    ]);

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/repos/oven-sh/bun/pulls/999")) {
        return new Response(
          JSON.stringify({
            number: 999,
            title: "Faster WebSocket framing",
            state: "open",
            draft: true,
            merged: false,
            html_url: "https://github.com/oven-sh/bun/pull/999",
            labels: [{ name: "perf" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "github-issues",
            enabled: true,
            config: {
              repo: "acme/demo",
            },
          },
        ],
      },
    });

    kernel.services.register(
      "app",
      {
        forPlugin() {
          return {
            sessions: {
              get: () => undefined,
              list: () => [],
              start: async () => ({ id: "s1" }),
            },
            workspaces: {
              list: async () => [],
              getDefault: async () => undefined,
            },
            views: {
              invalidate: () => {},
            },
            content: {
              invalidate: () => {},
            },
            commands: {
              list: () => [],
              invoke: async () => ({}),
            },
            events: {
              emit: () => {},
              on: () => () => {},
            },
            storage: {
              get: async <T>(k: string) => kv.get(k) as T | undefined,
              set: async <T>(k: string, v: T) => {
                kv.set(k, v);
              },
              delete: async (k: string) => {
                kv.delete(k);
              },
              list: async (prefix = "") =>
                [...kv.keys()].filter((k) => k.startsWith(prefix)),
            },
            secrets: {
              get: async () => undefined,
              set: async () => {},
              delete: async () => {},
            },
            notify: () => {},
            every: () => () => {},
          };
        },
      },
      "core",
    );

    kernel.register(createGithubIssuesPlugin({ fetchImpl: mockFetch }));
    await kernel.reconcile();

    const contributed = kernel.contributions.getAll<ContentContribution>(
      UI_CONTENT_CONTRIBUTION_POINT,
    );
    expect(contributed).toHaveLength(1);
    const ghContent = contributed[0]!;
    expect(ghContent.id).toBe(GITHUB_CONTENT_CONTRIBUTION_ID);
    expect(ghContent.patterns?.some((p) => p.id === "github.pr.url")).toBe(true);
    expect(ghContent.fences?.[0]).toMatchObject({
      lang: "github-issue",
      icon: "github",
    });

    // 1. Local synced issue resolution (zero network call, includes internal deepLink for same repo)
    const localIssue = await ghContent.resolveEntity!(
      "issue:acme/demo#18",
      {},
    );
    expect(localIssue).toMatchObject({
      title: "支持会话流可扩展内容渲染",
      subtitle: "acme/demo#18",
      icon: "circle-dot",
      statusLabel: "In Progress",
      statusTone: "warning",
      deepLink: "mira://page/github.issues?item=18",
    });

    // 2. Local bound PR resolution (detects merged state & git-merge icon)
    const localPr = await ghContent.resolveEntity!("pr:acme/demo#42", {});
    expect(localPr).toMatchObject({
      title: "feat: extensible content render registry",
      icon: "git-merge",
      statusLabel: "Merged",
      statusTone: "brand",
    });

    // 3. Remote API fallback resolution for cross-repo PR
    const remotePr = await ghContent.resolveEntity!("pr:oven-sh/bun#999", {});
    expect(remotePr).toMatchObject({
      title: "Faster WebSocket framing",
      subtitle: "oven-sh/bun#999",
      icon: "git-pull-request",
      statusLabel: "Draft",
      statusTone: "default",
      badges: [{ label: "perf" }],
    });

    // 4. Custom `github-issue` fence rendering into declarative PluginViewBlocks
    const renderedBlocks = await ghContent.fences![0]!.render(
      JSON.stringify({ repo: "acme/demo", number: 18 }),
      {},
    );
    expect(renderedBlocks).not.toBeNull();
    expect(renderedBlocks?.[0]).toMatchObject({
      type: "list",
      items: [
        expect.objectContaining({
          numberBadge: "#18",
          title: "支持会话流可扩展内容渲染",
        }),
      ],
    });

    // Disabling plugin automatically removes its ui.content contribution
    kernel.setPluginEnabled("github-issues", false);
    await kernel.reconcile();
    expect(
      kernel.contributions.getAll<ContentContribution>(
        UI_CONTENT_CONTRIBUTION_POINT,
      ),
    ).toHaveLength(0);
  });
});
