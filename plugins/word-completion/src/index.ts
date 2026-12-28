import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  COMPOSER_COMPLETION_CONTRIBUTION_POINT,
  type ComposerCompletionProvider,
} from "@mira/ui-api";
import { WordModel } from "./word-model.ts";

export const wordCompletionPlugin: PluginManifest = definePlugin({
  id: "word-completion",
  name: "输入补全",
  description: "打字时用灰色文字提示当前词的剩余部分，从你发送过的消息学习，只在本机运行，不调用模型。",
  version: "0.1.0",
  author: "Mira",
  builtin: true,
  defaultEnabled: false,
  extensionPoints: [COMPOSER_COMPLETION_CONTRIBUTION_POINT],
  readme: { en: pluginReadme, zh: pluginReadmeZh },
  api: "^1",
  apply(ctx) {
    const model = new WordModel();
    ctx.contribute<ComposerCompletionProvider>(COMPOSER_COMPLETION_CONTRIBUTION_POINT, {
      id: "word-completion",
      learn: (prompts) => model.learn(prompts),
      complete: (before) => model.complete(before),
    });
  },
});
