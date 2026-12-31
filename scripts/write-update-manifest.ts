#!/usr/bin/env bun
/**
 * Writes the update manifest next to a packaged release:
 *
 *   bun scripts/write-update-manifest.ts <macos-zip> <version> <commit> [windows-exe]
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { UPDATE_MANIFEST_ASSET } from "../packages/app/src/update/update-asset.ts";
import type { UpdateManifest, UpdatePackage } from "../packages/app/src/update/update-manifest.ts";

function describeFile(filePath: string): UpdatePackage {
  const bytes = fs.readFileSync(filePath);
  return {
    file: path.basename(filePath),
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function writeUpdateManifest(options: {
  readonly zipPath: string;
  readonly version: string;
  readonly commit: string;
  readonly windowsExePath?: string;
}): void {
  const { zipPath, version, commit, windowsExePath } = options;
  const macPkg = describeFile(zipPath);
  const winPkg = windowsExePath ? describeFile(windowsExePath) : undefined;
  const manifest: UpdateManifest = {
    schema: 1,
    version,
    commit,
    platform: "macos-arm64",
    file: macPkg.file,
    size: macPkg.size,
    sha256: macPkg.sha256,
    packages: {
      "macos-arm64": macPkg,
      ...(winPkg ? { "windows-x64": winPkg } : {}),
    },
  };
  fs.writeFileSync(path.join(path.dirname(zipPath), UPDATE_MANIFEST_ASSET), `${JSON.stringify(manifest, null, 2)}\n`);
}

if (import.meta.main) {
  const [zipPath, version, commit, windowsExePath] = process.argv.slice(2);
  if (!zipPath || !version || !commit) {
    throw new Error("Usage: bun scripts/write-update-manifest.ts <macos-zip> <version> <commit> [windows-exe]");
  }
  writeUpdateManifest({ zipPath, version, commit, ...(windowsExePath ? { windowsExePath } : {}) });
}
