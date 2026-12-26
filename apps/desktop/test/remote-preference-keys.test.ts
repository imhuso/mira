import { describe, expect, test } from "vitest";
import {
  REMOTE_PREFERENCE_CONFIG_KEYS,
  isRemotePreferenceConfigKey,
} from "../src/lib/remote-preference-keys.ts";

/**
 * Core enforces the remote preference whitelist in
 * `packages/app/src/devices/remote-scopes.ts`. The desktop app mirrors it in
 * `apps/desktop/src/lib/remote-preference-keys.ts` (it cannot import
 * `@mira/app`), so this test guards the two lists against drift.
 */
const CORE_SCOPE_SOURCES = import.meta.glob<string>(
  "../../../packages/app/src/devices/remote-scopes.ts",
  { query: "?raw", import: "default", eager: true },
);

function coreKeyList(): string[] {
  const source = Object.values(CORE_SCOPE_SOURCES)[0] ?? "";
  const start = source.indexOf("export const REMOTE_PREFERENCE_CONFIG_KEYS");
  expect(start).toBeGreaterThan(-1);
  const open = source.indexOf("new Set([", start);
  const close = source.indexOf("])", open);
  expect(open).toBeGreaterThan(-1);
  expect(close).toBeGreaterThan(open);
  const body = source.slice(open + "new Set([".length, close);
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
}

describe("remote preference config keys", () => {
  test("desktop mirror matches the Core whitelist exactly", () => {
    expect([...REMOTE_PREFERENCE_CONFIG_KEYS].sort()).toEqual(coreKeyList().sort());
  });

  test("Core keys stay trimmed lowerCamel dotted strings", () => {
    for (const key of REMOTE_PREFERENCE_CONFIG_KEYS) {
      expect(key).toBe(key.trim());
      expect(key).toMatch(/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/);
    }
  });

  test("lookup tolerates surrounding whitespace and rejects unknown keys", () => {
    expect(isRemotePreferenceConfigKey(" defaultModel ")).toBe(true);
    expect(isRemotePreferenceConfigKey("stars")).toBe(true);
    expect(isRemotePreferenceConfigKey("automations.maxTokensPerDay")).toBe(false);
    expect(isRemotePreferenceConfigKey("notifications.channels")).toBe(false);
  });
});
