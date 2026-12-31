import { Kernel } from "@mira/kernel";
import {
  WEB_SEARCH_PROVIDER_EXTENSION_POINT,
  type WebSearchProvider,
  type WebSearchProviderResponse,
  type WebSearchSourceItem,
} from "@mira/tool-api";
import { describe, expect, it } from "vitest";
import {
  createExaProvider,
  createParallelProvider,
  createWebSearchPlugin,
  parseDuckDuckGoHtml,
} from "../src/index.ts";

function isResponseObj(
  v: WebSearchProviderResponse | readonly WebSearchSourceItem[],
): v is WebSearchProviderResponse {
  return !Array.isArray(v);
}

describe("@mira/plugin-web-search", () => {
  it("registers all 8 built-in search providers under essentials preset", async () => {
    const kernel = new Kernel({
      pluginsConfig: { preset: "essentials", plugins: [] },
    });
    kernel.register(createWebSearchPlugin());
    await kernel.reconcile();

    const providers = kernel.contributions.getAll<WebSearchProvider>(
      WEB_SEARCH_PROVIDER_EXTENSION_POINT,
    );
    expect(providers.map((p) => p.id)).toEqual([
      "parallel",
      "exa",
      "tavily",
      "perplexity",
      "brave",
      "searxng",
      "duckduckgo",
      "hackernews",
    ]);
    await kernel.dispose();
  });

  it("supports Parallel keyless SSE MCP and authenticated REST API with source_policy", async () => {
    const sseNotice =
      'event: message\ndata: {"jsonrpc":"2.0","id":"IGNORE","method":"notifications/progress"}\n\n';

    const keylessProvider = createParallelProvider({
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://mcp.parallel.ai/mcp");
        const reqBody = JSON.parse(String(init?.body)) as {
          id: string;
          params: { name: string; arguments: { objective: string } };
        };
        expect(reqBody.params.name).toBe("web_search");
        const msg = JSON.stringify({
          jsonrpc: "2.0",
          id: reqBody.id,
          result: {
            structuredContent: {
              search_id: "req_mcp_1",
              results: [
                {
                  title: "Parallel Docs",
                  url: "https://parallel.ai/docs",
                  publish_date: "2026-05-10",
                  excerpts: ["Fast web search infrastructure for agents."],
                },
              ],
            },
          },
        });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(enc.encode(sseNotice));
            controller.enqueue(enc.encode(`event: message\ndata: ${msg}\n\n`));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    const keylessRes = await keylessProvider.search("parallel search docs", {});
    expect(isResponseObj(keylessRes) && keylessRes.authMode === "keyless").toBe(
      true,
    );
    if (isResponseObj(keylessRes)) {
      expect(keylessRes.sources).toHaveLength(1);
      expect(keylessRes.sources[0]?.title).toBe("Parallel Docs");
    }

    let capturedRestBody: Record<string, unknown> | undefined;
    const authProvider = createParallelProvider({
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://api.parallel.ai/v1/search");
        expect(
          ((init?.headers ?? {}) as Record<string, string>)["x-api-key"],
        ).toBe("sk_parallel_test");
        capturedRestBody = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        return new Response(
          JSON.stringify({
            search_id: "req_rest_1",
            results: [
              {
                title: "GitHub Result",
                url: "https://github.com/example/repo",
                excerpts: ["Authenticated result excerpt"],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const authRes = await authProvider.search("demo", {
      apiKey: "sk_parallel_test",
      parsedQuery: {
        raw: "site:github.com after:2026-02-01 demo",
        text: "demo",
        terms: [{ text: "demo" }],
        sites: ["github.com"],
        excludedSites: [],
        inUrl: [],
        excludedInUrl: [],
        inTitle: [],
        excludedInTitle: [],
        filetypes: [],
        excludedFiletypes: [],
        after: "2026-02-01",
        hasDirectives: true,
        hasConstraints: true,
      },
    });
    expect(isResponseObj(authRes) && authRes.authMode === "api_key").toBe(true);
    expect(capturedRestBody?.advanced_settings).toEqual({
      source_policy: {
        include_domains: ["github.com"],
        after_date: "2026-02-01",
      },
    });
  });

  it("parses Exa keyless text sections and DuckDuckGo HTML lite results", async () => {
    const exa = createExaProvider({
      fetchImpl: async (_url, init) => {
        const req = JSON.parse(String(init?.body)) as { id: string };
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: [
                    "Title: Self-Hosted Notification Guide",
                    "URL: https://example.com/notifications",
                    "Published Date: 2026-05-01",
                    "Text: Key Features | Template engine, subscriber management",
                    "",
                    "Title: Novu Open Source",
                    "URL: https://novu.co/docs",
                    "Text: Open-source notification infrastructure for devs",
                  ].join("\n"),
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const exaRes = await exa.search("notification infrastructure", {});
    expect(isResponseObj(exaRes) && exaRes.sources.length).toBe(2);
    if (isResponseObj(exaRes)) {
      expect(exaRes.sources[0]?.url).toBe("https://example.com/notifications");
      expect(exaRes.sources[0]?.snippet).toContain("Template engine");
    }

    const ddgSources = parseDuckDuckGoHtml(`
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fappriseit.com%2Fdocs">Apprise Documentation</a>
        <a class="result__snippet">Push notifications to 90+ services.</a>
      </div>
    `);
    expect(ddgSources).toEqual([
      {
        title: "Apprise Documentation",
        url: "https://appriseit.com/docs",
        snippet: "Push notifications to 90+ services.",
      },
    ]);

    const outOfRange = parseDuckDuckGoHtml(`
      <div class="result">
        <a class="result__a" href="https://example.com/entities">Safe &#99999999; &#x110000; &#65;</a>
        <a class="result__snippet">Snippet &#x42;</a>
      </div>
    `);
    expect(outOfRange).toEqual([
      {
        title: "Safe &#99999999; &#x110000; A",
        url: "https://example.com/entities",
        snippet: "Snippet B",
      },
    ]);
  });

  it("cancels SSE stream reader on early break in callStreamableHttpMcpTool", async () => {
    const { callStreamableHttpMcpTool } = await import("../src/http-mcp.ts");
    let cancelled = false;
    const encoder = new TextEncoder();
    const res = await callStreamableHttpMcpTool({
      url: "https://mcp.example.com",
      toolName: "search",
      args: { query: "test" },
      providerLabel: "TestMCP",
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { id: string };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true } })}\n\n`,
              ),
            );
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    expect(res).toEqual({ ok: true });
    expect(cancelled).toBe(true);
  });
});
