import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@mira/kernel";
import { describe, expect, it } from "vitest";
import {
  applyWebSearchConstraints,
  CoreRpcRouter,
  createSecretService,
  InMemorySecretBackend,
  MiraConfigStore,
  ModelService,
  parseWebSearchQuery,
  registerCoreWebSearchTool,
  SessionService,
  WEB_SEARCH_PROVIDER_EXTENSION_POINT,
  WebSearchProviderError,
  type WebSearchProvider,
} from "../src/index.ts";

describe("WebSearchService query parser, automatic fallback, and RPC parity", () => {
  it("parses Google-style directives and applies strict + lenient post-filters", () => {
    const parsed = parseWebSearchQuery(
      'site:github.com -site:gist.github.com after:2026-01-01 filetype:pdf "notification library" Apprise OR Novu',
    );
    expect(parsed.sites).toEqual(["github.com"]);
    expect(parsed.excludedSites).toEqual(["gist.github.com"]);
    expect(parsed.after).toBe("2026-01-01");
    expect(parsed.filetypes).toEqual(["pdf"]);
    expect(parsed.hasDirectives).toBe(true);
    expect(parsed.hasConstraints).toBe(true);
    expect(parsed.text).toBe('"notification library" Apprise OR Novu');

    const sources = [
      {
        title: "Novu Repo",
        url: "https://github.com/novuhq/novu",
        publishedDate: "2025-05-01",
      },
      {
        title: "Excluded Gist",
        url: "https://gist.github.com/demo/123",
        publishedDate: "2026-05-01",
      },
      {
        title: "Outside Site",
        url: "https://example.com/doc.pdf",
        publishedDate: "2026-05-01",
      },
    ];

    const filtered = applyWebSearchConstraints(sources, parsed);
    expect(filtered.sources.map((s) => s.url)).toEqual([
      "https://github.com/novuhq/novu",
    ]);
    expect(filtered.relaxedConstraints).toEqual([
      "filetype:pdf",
      "after:2026-01-01",
    ]);
  });

  it("falls back on HTTP 429 with 5-minute cooldown, promotes Hacker News vertically, and serves RPC commands", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ws-svc-"));
    try {
      let parallelCalls = 0;
      let exaCalls = 0;
      let hnCalls = 0;

      const kernel = new Kernel({
        pluginsConfig: { preset: "essentials", plugins: [] },
      });
      const secrets = createSecretService({
        backend: new InMemorySecretBackend(),
      });
      kernel.services.register("secrets", secrets, "core");
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      kernel.services.register("mira.config.store", configStore, "core");
      const models = new ModelService(kernel, { configStore, secrets });
      const sessions = new SessionService(kernel);
      const router = new CoreRpcRouter(kernel, sessions, models, undefined, {
        headless: true,
      });
      registerCoreWebSearchTool(kernel, secrets);

      const mockParallel: WebSearchProvider = {
        id: "parallel",
        label: "Parallel",
        secretKey: "web-search:parallel",
        supportsKeyless: true,
        priority: 10,
        async search() {
          parallelCalls++;
          throw new WebSearchProviderError(
            "parallel",
            "Parallel rate limit reached (429)",
            429,
          );
        },
      };

      const mockExa: WebSearchProvider = {
        id: "exa",
        label: "Exa",
        secretKey: "web-search:exa",
        supportsKeyless: true,
        priority: 20,
        async search() {
          exaCalls++;
          return {
            provider: "exa",
            authMode: "keyless",
            sources: [
              {
                title: "Exa Fallback Hit",
                url: "https://exa.ai/blog/search",
                snippet: "Served cleanly by Exa after fallback",
                publishedDate: "2026-06-01",
              },
            ],
          };
        },
      };

      const mockTavily: WebSearchProvider = {
        id: "tavily",
        label: "Tavily",
        secretKey: "web-search:tavily",
        supportsKeyless: false,
        priority: 30,
        async search() {
          return [];
        },
      };

      const mockHn: WebSearchProvider = {
        id: "hackernews",
        label: "Hacker News",
        supportsKeyless: true,
        verticalOnly: true,
        priority: 100,
        async search() {
          hnCalls++;
          return [
            {
              title: "Ask HN: Notification libraries in 2026?",
              url: "https://news.ycombinator.com/item?id=42000001",
              snippet: "142 points · 68 comments",
            },
          ];
        },
      };

      for (const p of [mockParallel, mockExa, mockTavily, mockHn]) {
        kernel.contributions.add(
          WEB_SEARCH_PROVIDER_EXTENSION_POINT,
          p,
          "plugin:web-search",
        );
      }

      // 1. First search: Parallel returns 429 -> automatically falls back to Exa
      const first = (await router.dispatch("tools.search.query", {
        query: "notification libraries",
      })) as {
        ok: boolean;
        text: string;
        result: { provider: string; providerLabel: string; sources: unknown[] };
      };
      expect(first.ok).toBe(true);
      expect(first.result.provider).toBe("exa");
      expect(first.text).toContain("answered by Exa after Parallel");
      expect(parallelCalls).toBe(1);
      expect(exaCalls).toBe(1);

      // 2. Second search within cooldown: skips Parallel immediately without extra 429 trip
      const second = (await router.dispatch("tools.search.query", {
        query: "notification libraries follow up",
      })) as { ok: boolean; result: { provider: string } };
      expect(second.ok).toBe(true);
      expect(second.result.provider).toBe("exa");
      expect(parallelCalls).toBe(1);
      expect(exaCalls).toBe(2);

      // 3. `site:news.ycombinator.com` promotes Hacker News vertically to #1
      const hnRes = (await router.dispatch("tools.search.query", {
        query: "site:news.ycombinator.com notification libraries",
      })) as { ok: boolean; result: { provider: string } };
      expect(hnRes.ok).toBe(true);
      expect(hnRes.result.provider).toBe("hackernews");
      expect(hnCalls).toBe(1);

      // 4. `tools.search.setKey` + `tools.search.providers` + `tools.search.clearKey`
      await router.dispatch("tools.search.setKey", {
        provider: "tavily",
        apiKey: "tvly-test-key",
      });
      const snapAfterSet = (await router.dispatch(
        "tools.search.providers",
        {},
      )) as {
        providers: Array<{
          id: string;
          status: string;
          hasKeychainSecret: boolean;
        }>;
      };
      const tavilyAfterSet = snapAfterSet.providers.find(
        (p) => p.id === "tavily",
      );
      expect(tavilyAfterSet?.hasKeychainSecret).toBe(true);
      expect(tavilyAfterSet?.status).toBe("ready");

      await router.dispatch("tools.search.clearKey", { provider: "tavily" });
      const snapAfterClear = (await router.dispatch(
        "tools.search.providers",
        {},
      )) as {
        providers: Array<{
          id: string;
          status: string;
          hasKeychainSecret: boolean;
        }>;
      };
      const tavilyAfterClear = snapAfterClear.providers.find(
        (p) => p.id === "tavily",
      );
      expect(tavilyAfterClear?.hasKeychainSecret).toBe(false);
      expect(tavilyAfterClear?.status).toBe("missing_key");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
