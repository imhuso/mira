import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import { definePlugin, type PluginManifest } from "@mira/kernel";
import { PRIVACY_DETECTOR_EXTENSION_POINT, type PrivacyDetector } from "@mira/privacy-api";
import { z } from "zod";
import { detectByRules, PRIVACY_RULE_KINDS } from "./rules.ts";

export { detectByRules, PRIVACY_RULE_KINDS } from "./rules.ts";

export const privacyRulesSettingsSchema = z.object({});

export function createPrivacyRulesDetector(): PrivacyDetector {
  return {
    id: "privacy-rules",
    label: "内置规则",
    kinds: PRIVACY_RULE_KINDS,
    detect: ({ text, kinds, field }) => detectByRules(text, kinds, field),
  };
}

export const privacyRulesPlugin: PluginManifest<typeof privacyRulesSettingsSchema> = definePlugin({
  id: "privacy-rules",
  name: "隐私识别规则",
  description: "在本机识别密钥、密码、邮箱、手机号等敏感内容，供隐私脱敏使用。",
  version: "0.1.0",
  author: "Mira",
  builtin: true,
  extensionPoints: [PRIVACY_DETECTOR_EXTENSION_POINT],
  readme: { en: pluginReadme, zh: pluginReadmeZh },
  api: "^1",
  essential: true,
  settings: privacyRulesSettingsSchema,
  apply(ctx) {
    ctx.contribute(PRIVACY_DETECTOR_EXTENSION_POINT, createPrivacyRulesDetector());
  },
});
