import type { PluginManifest } from "@mira/kernel";
import { githubIssuesPlugin } from "@mira/plugin-github-issues";
import { issueBoardPlugin } from "@mira/plugin-issue-board";
import { issueLocalPlugin } from "@mira/plugin-issue-local";
import { memoryFilePlugin } from "@mira/plugin-memory-file";
import { modelsCustomPlugin } from "@mira/plugin-models-custom";
import { modelsPiPlugin } from "@mira/plugin-models-pi";
import { privacyModelPlugin } from "@mira/plugin-privacy-model";
import { privacyRulesPlugin } from "@mira/plugin-privacy-rules";
import { skinMiraPlugin } from "@mira/plugin-skin-mira";
import { skinsLocalPlugin } from "@mira/plugin-skins-local";
import { taskFlowPlugin } from "@mira/plugin-task-flow";
import { ecosystemDiscoveryPlugin } from "@mira/plugin-ecosystem-discovery";
import { webSearchPlugin } from "@mira/plugin-web-search";
import { wordCompletionPlugin } from "@mira/plugin-word-completion";

/**
 * Aggregated list of plugins bundled with Mira. Plugins for one specific service or
 * personal workflow live outside this repository and are installed with `mira plugin add`.
 * Only application entrypoints (e.g. apps/cli, apps/desktop) may import this package.
 */
export const builtinPlugins: readonly PluginManifest[] = [
  modelsPiPlugin,
  modelsCustomPlugin,
  ecosystemDiscoveryPlugin,
  memoryFilePlugin,
  privacyRulesPlugin,
  privacyModelPlugin,
  webSearchPlugin,
  githubIssuesPlugin,
  issueLocalPlugin,
  issueBoardPlugin,
  taskFlowPlugin,
  wordCompletionPlugin,
  skinsLocalPlugin,
  skinMiraPlugin,
];

export { runPrivacyModelWorker } from "@mira/plugin-privacy-model";
