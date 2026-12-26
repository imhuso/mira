#!/usr/bin/env bun
/**
 * Writes the update manifest next to a packaged release:
 *
 *   bun scripts/write-update-manifest.ts <zip> <version> <commit>
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { UPDATE_MANIFEST_ASSET } from "../packages/app/src/update/update-asset.ts";
import type { UpdateManifest } from "../packages/app/src/update/update-manifest.ts";

export function writeUpdateManifest(options: {
  readonly zipPath: string;
  readonly version: string;
  readonly commit: string;
}): void {
  const { zipPath, version, commit } = options;
  const zip = fs.readFileSync(zipPath);
  const manifest: UpdateManifest = {
    schema: 1,
    version,
    commit,
    platform: "macos-arm64",
    file: path.basename(zipPath),
    size: zip.length,
    sha256: createHash("sha256").update(zip).digest("hex"),
  };
  fs.writeFileSync(path.join(path.dirname(zipPath), UPDATE_MANIFEST_ASSET), `${JSON.stringify(manifest, null, 2)}\n`);
}

if (import.meta.main) {
  const [zipPath, version, commit] = process.argv.slice(2);
  if (!zipPath || !version || !commit) {
    throw new Error("Usage: bun scripts/write-update-manifest.ts <zip> <version> <commit>");
  }
  writeUpdateManifest({ zipPath, version, commit });
}
