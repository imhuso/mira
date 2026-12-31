import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import { PRIVACY_DETECTOR_EXTENSION_POINT, type PrivacyDetector } from "@mira/privacy-api";
import { z } from "zod";
import { detectByRules, PRIVACY_RULE_KINDS } from "./rules.ts";

export { detectByRules, PRIVACY_RULE_KINDS } from "./rules.ts";

export const privacyRulesSettingsSchema = z.object({});

export function createPrivacyRulesDetector(
  getLabel: () => string = () => en.messages.detectorLabel,
): PrivacyDetector {
  return {
    id: "privacy-rules",
    get label() {
      return getLabel();
    },
    kinds: PRIVACY_RULE_KINDS,
    detect: ({ text, kinds, field }) => detectByRules(text, kinds, field),
  };
}

export const privacyRulesPlugin: PluginManifest<typeof privacyRulesSettingsSchema> = definePlugin({
  id: "privacy-rules",
  name: en.name,
  description: en.description,
  version: "0.1.0",
  author: "Mira",
  builtin: true,
  extensionPoints: [PRIVACY_DETECTOR_EXTENSION_POINT],
  readme: pluginReadme,
  locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
  api: "^1.1",
  essential: true,
  settings: privacyRulesSettingsSchema,
  apply(ctx) {
    ctx.contribute(
      PRIVACY_DETECTOR_EXTENSION_POINT,
      createPrivacyRulesDetector(() => ctx.t("detectorLabel")),
    );
  },
});
