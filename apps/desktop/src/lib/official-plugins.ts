/**
 * Optional plugins offered for one-click install. Plain data only: the UI treats every entry
 * the same way; names and descriptions live under `settings.plugins.official.<id>`.
 */
export const OFFICIAL_PLUGIN_REPO = "imhuso/mira-plugins";

export const OFFICIAL_PLUGIN_IDS = [
  "telegram",
  "weixin",
  "secretary",
  "models-magpie",
  "models-ccswitch",
  "memory-hindsight",
] as const;
