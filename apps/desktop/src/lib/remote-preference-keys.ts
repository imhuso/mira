/**
 * User-preference config keys a paired remote device (the phone acting as the
 * Mac's remote control) may write under a non-`full` remote scope.
 *
 * ⚠️ This list MUST stay identical to `REMOTE_PREFERENCE_CONFIG_KEYS` in
 * `packages/app/src/devices/remote-scopes.ts`, which enforces the whitelist in
 * Core. The desktop app cannot import it (`@mira/desktop` does not depend on
 * `@mira/app`), so the list is mirrored here and
 * `apps/desktop/test/remote-preference-keys.test.ts` fails if the two drift.
 *
 * Control the UI gates by the *exact* key the control writes; Core rejects any
 * key outside this list for remote callers.
 */
export const REMOTE_PREFERENCE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "theme",
  "colorTheme",
  "language",
  "fontFamily",
  "codeFontFamily",
  "fontSize",
  "showTurnMetrics",
  "compactStream",
  "autoScroll",
  "projectSortOrder",
  "secretaryWidth",
  "topbar",
  "defaultCwd",
  "systemPrompt",
  "thinkingLevel",
  "reasoningLevels",
  "models.reasoningLevels",
  "defaultModel",
  "models.defaultModel",
  "stars",
  "models.stars",
  "promptCache.retention",
  "promptCache.warming",
  "promptCache.idleMaxMinutes",
]);

/** Whether a remote (non-`full` scope) caller may write this config key. */
export function isRemotePreferenceConfigKey(key: string): boolean {
  return REMOTE_PREFERENCE_CONFIG_KEYS.has(key.trim());
}
