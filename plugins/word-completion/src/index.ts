import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  COMPOSER_COMPLETION_CONTRIBUTION_POINT,
  type ComposerCompletionProvider,
} from "@mira/ui-api";
import { z } from "zod";
import { readOtherToolPrompts } from "./other-tools.ts";
import { WordModel } from "./word-model.ts";

/** A prompt sent very often must not outweigh all others. */
const MAX_REPEATS = 5;

export const wordCompletionSettingsSchema = z.object({
  learnFromOtherTools: z
    .boolean()
    .default(false)
    .describe("同时从本机的 Claude Code 和 Codex 输入历史学习，不会写入 Mira 的输入历史"),
});

function createProvider(learnFromOtherTools: boolean): ComposerCompletionProvider {
  // The word frequencies take a moment to load, so wait until the first completion needs them.
  let loaded: WordModel | undefined;
  const model = () => {
    if (!loaded) {
      loaded = new WordModel();
      if (learnFromOtherTools) for (const prompt of readOtherToolPrompts()) loaded.learn(prompt);
    }
    return loaded;
  };
  return {
    id: "word-completion",
    learn: (prompts) => {
      for (const { text, count } of prompts) {
        for (let i = Math.min(MAX_REPEATS, count); i > 0; i--) model().learn(text);
      }
    },
    complete: (before) => model().complete(before),
  };
}

export const wordCompletionPlugin: PluginManifest<typeof wordCompletionSettingsSchema> = definePlugin({
  id: "word-completion",
  name: en.name,
  description: en.description,
  version: "0.3.0",
  author: "Mira",
  builtin: true,
  defaultEnabled: false,
  extensionPoints: [COMPOSER_COMPLETION_CONTRIBUTION_POINT],
  readme: pluginReadme,
  locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
  api: "^1",
  settings: wordCompletionSettingsSchema,
  apply(ctx) {
    let learnFromOtherTools = ctx.config.learnFromOtherTools;
    const contribute = () =>
      ctx.contribute<ComposerCompletionProvider>(
        COMPOSER_COMPLETION_CONTRIBUTION_POINT,
        createProvider(learnFromOtherTools),
      );
    let remove = contribute();
    ctx.onConfig((config) => {
      if (config.learnFromOtherTools === learnFromOtherTools) return;
      learnFromOtherTools = config.learnFromOtherTools;
      // A new provider gets the history again, so what was learned before is forgotten.
      remove();
      remove = contribute();
    });
  },
});
