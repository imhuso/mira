#!/usr/bin/env bun
/**
 * Release version management.
 *
 *   bun run version            # print current version
 *   bun run version:bump       # patch bump (default): 0.0.1 -> 0.0.2
 *   bun run version:bump minor # 0.0.9 -> 0.1.0 (only when the maintainer asks)
 *   bun run version:bump major
 *   bun run version:bump --beta # 0.0.1 -> 0.0.2-beta.1 -> 0.0.2-beta.2
 *
 * A plain bump on a beta finishes it: 0.0.2-beta.2 -> 0.0.2.
 *
 * `apps/desktop/src-tauri/tauri.conf.json` is the single source of truth; the bump
 * rewrites every manifest that mirrors it so builds, Core and UI agree.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseReleaseVersion } from "../packages/ui-api/src/release-version.ts";

export type BumpKind = "patch" | "minor" | "major";

const repoRoot = path.resolve(import.meta.dirname, "..");
const tauriConfRel = "apps/desktop/src-tauri/tauri.conf.json";
const tauriConf = path.join(repoRoot, tauriConfRel);
const jsonManifests = [
  tauriConf,
  path.join(repoRoot, "apps/desktop/package.json"),
  path.join(repoRoot, "apps/cli/package.json"),
];
const cargoToml = path.join(repoRoot, "apps/desktop/src-tauri/Cargo.toml");
const cargoLock = path.join(repoRoot, "apps/desktop/src-tauri/Cargo.lock");
const bunLock = path.join(repoRoot, "bun.lock");
/** Workspace packages whose version `bun.lock` mirrors; a stale entry dirties `bun install`. */
const bunLockWorkspaces = ["@mira/cli", "@mira/desktop"];

export function bumpVersion(version: string, kind: BumpKind, beta = false): string {
  const v = parseReleaseVersion(version);
  if (!v) throw new Error(`Not an X.Y.Z or X.Y.Z-beta.N version: "${version}"`);
  // A beta already carries the version it leads to, unless a bigger step is asked for.
  const pending = v.beta !== undefined;
  let next: string;
  if (kind === "major") {
    next = pending && v.minor === 0 && v.patch === 0 ? `${v.major}.0.0` : `${v.major + 1}.0.0`;
  } else if (kind === "minor") {
    next = pending && v.patch === 0 ? `${v.major}.${v.minor}.0` : `${v.major}.${v.minor + 1}.0`;
  } else {
    next = `${v.major}.${v.minor}.${pending ? v.patch : v.patch + 1}`;
  }
  if (!beta) return next;
  const continues = pending && next === `${v.major}.${v.minor}.${v.patch}`;
  return `${next}-beta.${continues ? (v.beta ?? 0) + 1 : 1}`;
}

/** Reads the release version from the checkout at `root` (default: this repo). */
export function readVersion(root = repoRoot): string {
  const file = path.join(root, tauriConfRel);
  const conf: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  const version = conf && typeof conf === "object" && "version" in conf ? conf.version : undefined;
  if (typeof version !== "string" || !parseReleaseVersion(version)) {
    throw new Error(`Invalid version in ${file}`);
  }
  return version;
}

function replaceOnce(file: string, from: RegExp, to: string): void {
  const src = fs.readFileSync(file, "utf8");
  if (!from.test(src)) throw new Error(`Version field not found in ${file}`);
  fs.writeFileSync(file, src.replace(from, to));
}

export function writeVersion(next: string): void {
  for (const file of jsonManifests) {
    replaceOnce(file, /"version": "[^"]+"/, `"version": "${next}"`);
  }
  replaceOnce(cargoToml, /^version = "[^"]+"/m, `version = "${next}"`);
  replaceOnce(
    cargoLock,
    /(name = "mira-desktop"\nversion = )"[^"]+"/,
    `$1"${next}"`,
  );
  for (const name of bunLockWorkspaces) {
    replaceOnce(bunLock, new RegExp(`("name": "${name}",\\n\\s*"version": )"[^"]+"`), `$1"${next}"`);
  }
}

function main(argv: readonly string[]): void {
  const beta = argv.includes("--beta");
  const [cmd, kindArg] = argv.filter((arg) => arg !== "--beta");
  if (!cmd || cmd === "show") {
    console.log(readVersion());
    return;
  }
  if (cmd !== "bump") throw new Error(`Unknown command "${cmd}" (use show | bump [patch|minor|major] [--beta])`);
  const kind = (kindArg ?? "patch") as BumpKind;
  if (!["patch", "minor", "major"].includes(kind)) {
    throw new Error(`Unknown bump kind "${kindArg}"`);
  }
  const current = readVersion();
  const next = bumpVersion(current, kind, beta);
  writeVersion(next);
  console.log(`${current} -> ${next}`);
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
