#!/usr/bin/env bun
/**
 * Checks whether a newer version of `@earendil-works/pi-coding-agent` is available
 * on npm compared to the version locked in `bun.lock`.
 *
 * Designed for Mira's built-in `command` automation source:
 * - Runs inside a read-only sandbox with minimal env (no disk writes, no shell).
 * - Exits 0 with empty stdout when up-to-date.
 * - Exits 0 with a single JSONL line `{ key, title, data: { current, latest } }`
 *   when a newer version is published.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const DEFAULT_REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;

export function extractPiVersionFromBunLock(lockContent: string): string | undefined {
  const match =
    /"@earendil-works\/pi-coding-agent"\s*:\s*\[\s*"@earendil-works\/pi-coding-agent@([^"]+)"/.exec(
      lockContent,
    );
  return match?.[1]?.trim() || undefined;
}

function parseSemver(version: string): {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
} | null {
  const cleaned = version.trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

/** Returns > 0 if `a > b`, < 0 if `a < b`, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a === b ? 0 : a.localeCompare(b);
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const sa = pa.prerelease[i];
    const sb = pb.prerelease[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa) ? Number(sa) : NaN;
    const nb = /^\d+$/.test(sb) ? Number(sb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na - nb;
    } else if (!Number.isNaN(na)) {
      return -1;
    } else if (!Number.isNaN(nb)) {
      return 1;
    } else if (sa !== sb) {
      return sa.localeCompare(sb);
    }
  }
  return 0;
}

async function fetchLatestVersion(registryUrl: string): Promise<string> {
  const res = await fetch(registryUrl, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Registry request failed (${res.status} ${res.statusText})`);
  }
  const body = (await res.json()) as { version?: unknown };
  if (typeof body.version !== "string" || !body.version.trim()) {
    throw new Error("Registry response missing valid version field");
  }
  return body.version.trim();
}

async function main(): Promise<void> {
  const lockPath = path.join(process.cwd(), "bun.lock");
  let lockContent: string;
  try {
    lockContent = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to read bun.lock at ${lockPath}: ${msg}`);
    process.exit(1);
  }

  const current = extractPiVersionFromBunLock(lockContent);
  if (!current) {
    console.error(`Package ${PACKAGE_NAME} not found in ${lockPath}`);
    process.exit(1);
  }

  let latest: string;
  try {
    latest = await fetchLatestVersion(DEFAULT_REGISTRY_URL);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to query latest ${PACKAGE_NAME} version: ${msg}`);
    process.exit(1);
  }

  if (compareSemver(latest, current) > 0) {
    console.log(
      JSON.stringify({
        key: `pi@${latest}`,
        title: `PI coding-agent 新版本 ${latest}（当前 ${current}）`,
        data: { current, latest },
      }),
    );
  }
}

if (import.meta.main) {
  await main();
}
