import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { ISSUE_PROVIDER_POINT } from "@mira/issue-api";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import { z } from "zod";
import {
  createIssueLocalProvider,
  LOCAL_DEFAULT_AUTHOR,
  resolveLocalIssueLocation,
  type IssueLocalProviderOptions,
} from "./provider.ts";

export * from "./provider.ts";

export const ISSUE_LOCAL_PLUGIN_ID = "issue-local";
export const ISSUE_LOCAL_PROVIDER_ID = "local";

export const issueLocalSettingsSchema = z.object({
  defaultAuthor: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .default(LOCAL_DEFAULT_AUTHOR)
    .describe("Name shown on new comments and claim records."),
});

export type IssueLocalSettings = z.output<typeof issueLocalSettingsSchema>;

export interface IssueLocalPluginOptions extends IssueLocalProviderOptions {
  readonly pluginId?: string;
}

export function createIssueLocalPlugin(
  options: IssueLocalPluginOptions = {},
): PluginManifest<typeof issueLocalSettingsSchema> {
  return definePlugin({
    id: options.pluginId?.trim() || ISSUE_LOCAL_PLUGIN_ID,
    name: en.name,
    description: en.description,
    version: "0.1.0",
    builtin: true,
    api: "^1.1",
    readme: pluginReadme,
    locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
    extensionPoints: [ISSUE_PROVIDER_POINT],
    settings: issueLocalSettingsSchema,
    apply(ctx) {
      const provider = createIssueLocalProvider({
        ...(options.id ? { id: options.id } : { id: ISSUE_LOCAL_PROVIDER_ID }),
        ...(options.label ? { label: options.label } : {}),
        ...(options.miraHomeDir ? { miraHomeDir: options.miraHomeDir } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.defaultAuthor !== undefined
          ? { defaultAuthor: options.defaultAuthor }
          : { defaultAuthor: () => ctx.config.defaultAuthor }),
        t: ctx.t,
      });
      ctx.contribute(ISSUE_PROVIDER_POINT, provider);
    },
  });
}

export const issueLocalPlugin: PluginManifest<typeof issueLocalSettingsSchema> =
  createIssueLocalPlugin();

export { resolveLocalIssueLocation };
