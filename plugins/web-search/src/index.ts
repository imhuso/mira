import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  WEB_SEARCH_PROVIDER_EXTENSION_POINT,
  type WebSearchProvider,
} from "@mira/tool-api";
import { z } from "zod";
import type { FetchLike } from "./http-mcp.ts";
import { createExaProvider } from "./providers/exa.ts";
import { createParallelProvider } from "./providers/parallel.ts";
import {
  createBraveProvider,
  createDuckDuckGoProvider,
  createHackerNewsProvider,
  createPerplexityProvider,
  createSearxngProvider,
  createTavilyProvider,
  parseDuckDuckGoHtml,
} from "./providers/rest-engines.ts";

export {
  createBraveProvider,
  createDuckDuckGoProvider,
  createExaProvider,
  createHackerNewsProvider,
  createParallelProvider,
  createPerplexityProvider,
  createSearxngProvider,
  createTavilyProvider,
  parseDuckDuckGoHtml,
  type FetchLike,
};

export const webSearchPluginSettingsSchema = z.object({});

export interface WebSearchPluginOptions {
  readonly fetchImpl?: FetchLike;
}

export function createBuiltinWebSearchProviders(
  options: WebSearchPluginOptions = {},
): readonly WebSearchProvider[] {
  return [
    createParallelProvider(options),
    createExaProvider(options),
    createTavilyProvider(options),
    createPerplexityProvider(options),
    createBraveProvider(options),
    createSearxngProvider(options),
    createDuckDuckGoProvider(options),
    createHackerNewsProvider(options),
  ];
}

export function createWebSearchPlugin(
  options: WebSearchPluginOptions = {},
): PluginManifest<typeof webSearchPluginSettingsSchema> {
  return definePlugin({
    id: "web-search",
    name: en.name,
    description: en.description,
    version: "0.1.0",
    author: "Mira",
    builtin: true,
    essential: true,
    extensionPoints: [WEB_SEARCH_PROVIDER_EXTENSION_POINT],
    readme: pluginReadme,
    locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
    api: "^1",
    settings: webSearchPluginSettingsSchema,
    apply(ctx) {
      for (const provider of createBuiltinWebSearchProviders(options)) {
        ctx.contribute(WEB_SEARCH_PROVIDER_EXTENSION_POINT, provider);
      }
    },
  });
}

export const webSearchPlugin: PluginManifest<
  typeof webSearchPluginSettingsSchema
> = createWebSearchPlugin();
