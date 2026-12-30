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
import { readOtherToolPromptsAsync } from "./other-tools.ts";
import { loadWebPrior, type WebPrior } from "./web-prior.ts";
import { WordModel } from "./word-model.ts";

/** A prompt sent very often must not outweigh all others. */
const MAX_REPEATS = 5;
const MAX_PENDING_LEARN_PROMPTS = 5_000;

export const wordCompletionSettingsSchema = z.object({
  learnFromOtherTools: z
    .boolean()
    .default(false)
    .describe("同时从本机的 Claude Code 和 Codex 输入历史学习，不会写入 Mira 的输入历史"),
});

export interface WordCompletionProviderHandle {
  readonly provider: ComposerCompletionProvider;
  readonly ready: () => Promise<void>;
  readonly dispose: () => void;
}

export function createWordCompletionProvider(
  learnFromOtherTools: boolean,
  deps: {
    readonly loadPrior?: () => Promise<WebPrior>;
    readonly readExternalPrompts?: () => Promise<string[]>;
  } = {},
): WordCompletionProviderHandle {
  // Load word frequencies and external tool histories asynchronously so the first keystroke
  // never blocks the event loop. `complete()` returns `null` until loading finishes.
  let loaded: WordModel | undefined;
  let loading: Promise<void> | undefined;
  let disposed = false;
  const pendingLearns: { readonly text: string; readonly count: number }[] = [];

  const ensureLoading = (): Promise<void> => {
    if (loaded) return Promise.resolve();
    if (!loading) {
      const priorLoader = deps.loadPrior ?? loadWebPrior;
      const externalLoader = deps.readExternalPrompts ?? (() => readOtherToolPromptsAsync());
      loading = Promise.all([
        priorLoader(),
        learnFromOtherTools ? externalLoader() : Promise.resolve<string[]>([]),
      ])
        .then(([prior, externalPrompts]) => {
          if (disposed) return;
          const next = new WordModel(prior);
          for (const prompt of externalPrompts) next.learn(prompt);
          for (const { text, count } of pendingLearns) {
            for (let i = Math.min(MAX_REPEATS, count); i > 0; i--) next.learn(text);
          }
          pendingLearns.length = 0;
          loaded = next;
        })
        .catch(() => {
          loading = undefined;
        });
    }
    return loading;
  };

  const provider: ComposerCompletionProvider = {
    id: "word-completion",
    learn: (prompts) => {
      if (loaded) {
        for (const { text, count } of prompts) {
          for (let i = Math.min(MAX_REPEATS, count); i > 0; i--) loaded.learn(text);
        }
        return;
      }
      for (const prompt of prompts) {
        if (pendingLearns.length >= MAX_PENDING_LEARN_PROMPTS) break;
        pendingLearns.push(prompt);
      }
      void ensureLoading();
    },
    complete: (before) => {
      if (!loaded) {
        void ensureLoading();
        return null;
      }
      return loaded.complete(before);
    },
  };

  return {
    provider,
    ready: ensureLoading,
    dispose: () => {
      disposed = true;
      pendingLearns.length = 0;
    },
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
    let activeHandle = createWordCompletionProvider(learnFromOtherTools);
    const contribute = () =>
      ctx.contribute<ComposerCompletionProvider>(
        COMPOSER_COMPLETION_CONTRIBUTION_POINT,
        activeHandle.provider,
      );
    let remove = contribute();
    ctx.onConfig((config) => {
      if (config.learnFromOtherTools === learnFromOtherTools) return;
      learnFromOtherTools = config.learnFromOtherTools;
      // A new provider gets the history again, so what was learned before is forgotten.
      activeHandle.dispose();
      remove();
      activeHandle = createWordCompletionProvider(learnFromOtherTools);
      remove = contribute();
    });
    ctx.onDispose(() => {
      activeHandle.dispose();
    });
  },
});
