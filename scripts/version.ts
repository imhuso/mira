#!/usr/bin/env bun
/**
 * Release version management.
 *
 *   bun run version                    # print current version
 *   bun scripts/version.ts set 0.0.2   # used by `bun run release`
 *
 * `apps/desktop/src-tauri/tauri.conf.json` is the single source of truth; `set`
 * rewrites every manifest that mirrors it so builds, Core and UI agree.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseReleaseVersion } from "../packages/ui-api/src/release-version.ts";

export type BumpKind = "patch" | "minor" | "major";

const repoRoot = path.resolve(import.meta.dirname, "..");
const TAURI_CONF = "apps/desktop/src-tauri/tauri.conf.json";
const JSON_MANIFESTS = [TAURI_CONF, "apps/desktop/package.json", "apps/cli/package.json"];
const CARGO_TOML = "apps/desktop/src-tauri/Cargo.toml";
const CARGO_LOCK = "apps/desktop/src-tauri/Cargo.lock";
const BUN_LOCK = "bun.lock";
/** Everything a version commit may change. `.github/workflows/release.yml` checks the same list. */
export const VERSION_FILES: readonly string[] = [...JSON_MANIFESTS, CARGO_TOML, CARGO_LOCK, BUN_LOCK];
/** Workspace packages whose version `bun.lock` mirrors; a stale entry dirties `bun install`. */
const bunLockWorkspaces = ["@mira/cli", "@mira/desktop"];

/** The next `X.Y.Z`. The `-beta.N` of an earlier release is dropped, so the result is always higher. */
export function nextVersion(version: string, kind: BumpKind): string {
  const v = parseReleaseVersion(version);
  if (!v) throw new Error(`Not an X.Y.Z or X.Y.Z-beta.N version: "${version}"`);
  if (kind === "major") return `${v.major + 1}.0.0`;
  if (kind === "minor") return `${v.major}.${v.minor + 1}.0`;
  return `${v.major}.${v.minor}.${v.patch + 1}`;
}

function readVersion(): string {
  const conf: unknown = JSON.parse(fs.readFileSync(path.join(repoRoot, TAURI_CONF), "utf8"));
  const version = conf && typeof conf === "object" && "version" in conf ? conf.version : undefined;
  if (typeof version !== "string" || !parseReleaseVersion(version)) {
    throw new Error(`Invalid version in ${TAURI_CONF}`);
  }
  return version;
}

function replaceOnce(relative: string, from: RegExp, to: string): void {
  const file = path.join(repoRoot, relative);
  const src = fs.readFileSync(file, "utf8");
  if (!from.test(src)) throw new Error(`Version field not found in ${file}`);
  fs.writeFileSync(file, src.replace(from, to));
}

function writeVersion(next: string): void {
  for (const file of JSON_MANIFESTS) {
    replaceOnce(file, /"version": "[^"]+"/, `"version": "${next}"`);
  }
  replaceOnce(CARGO_TOML, /^version = "[^"]+"/m, `version = "${next}"`);
  replaceOnce(
    CARGO_LOCK,
    /(name = "mira-desktop"\nversion = )"[^"]+"/,
    `$1"${next}"`,
  );
  for (const name of bunLockWorkspaces) {
    replaceOnce(BUN_LOCK, new RegExp(`("name": "${name}",\\n\\s*"version": )"[^"]+"`), `$1"${next}"`);
  }
}

function main(argv: readonly string[]): void {
  const [cmd, next] = argv;
  if (!cmd || cmd === "show") {
    console.log(readVersion());
    return;
  }
  const parsed = next ? parseReleaseVersion(next) : undefined;
  if (cmd !== "set" || !next || !parsed || parsed.beta !== undefined) {
    throw new Error("Usage: bun scripts/version.ts show | set X.Y.Z");
  }
  const current = readVersion();
  writeVersion(next);
  console.log(`${current} -> ${next}`);
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
