import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import * as os from "node:os";
import * as path from "node:path";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import { PRIVACY_MODEL_SERVICE } from "@mira/privacy-api";
import { z } from "zod";
import {
  FILTER_FILES,
  FILTER_MODEL_FILE,
  FILTER_PROGRAM_FILE,
  GUARD_FILES,
  localFilterDirs,
  localGuardDirs,
} from "./files.ts";
import { FilterProcess } from "./filter-process.ts";
import { ModelInstall, PrivacyModelManager } from "./model-service.ts";
import { ModelWorker } from "./worker-client.ts";

export { runPrivacyModelWorker } from "./worker.ts";

export const privacyModelSettingsSchema = z.object({});

export const privacyModelPlugin: PluginManifest<typeof privacyModelSettingsSchema> = definePlugin({
  id: "privacy-model",
  name: en.name,
  description: en.description,
  version: "0.1.0",
  author: "Mira",
  builtin: true,
  readme: pluginReadme,
  locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
  api: "^1",
  provides: [PRIVACY_MODEL_SERVICE],
  settings: privacyModelSettingsSchema,
  apply(ctx) {
    const home = process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
    const root = path.join(home, "privacy", "model");
    const guardDir = path.join(root, "astrlink-guard");
    const filterDir = path.join(root, "privacy-filter");
    const onChange = () => ctx.emit("privacy.updated", { model: true });
    const manager = new PrivacyModelManager(
      process.platform === "darwin" && process.arch === "arm64",
      [
        new ModelInstall({
          id: "astrlink-guard",
          name: "AstrLink Guard",
          minScore: 0.8,
          dir: guardDir,
          files: GUARD_FILES,
          localDirs: localGuardDirs(),
          runner: new ModelWorker(guardDir),
          onChange,
        }),
        new ModelInstall({
          id: "privacy-filter",
          name: "OpenAI Privacy Filter",
          minScore: 0.5,
          dir: filterDir,
          files: FILTER_FILES,
          localDirs: localFilterDirs(),
          runner: new FilterProcess(
            path.join(filterDir, FILTER_PROGRAM_FILE),
            path.join(filterDir, FILTER_MODEL_FILE),
          ),
          onChange,
        }),
      ],
    );
    ctx.provide(PRIVACY_MODEL_SERVICE, manager);
    ctx.onDispose(() => manager.dispose());
  },
});
