#!/usr/bin/env bun
/**
 * Seeds a Mira development (or isolated test) home directory from the
 * production `~/.mira` directory.
 *
 * Strictly read-only on `sourceHome`: never locks, creates, modifies, or
 * deletes any file in `~/.mira`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MacOsKeychainBackend,
  resolveKeychainServiceName,
  type SecretBackend,
} from "../packages/app/src/secret-store.ts";

export const DEFAULT_PROD_MIRA_HOME = path.join(os.homedir(), ".mira");
export const DEFAULT_DEV_MIRA_HOME = path.join(os.homedir(), ".mira-dev");

const COPY_ROOT_FILES = ["config.yml", "plugins.yml", "AGENTS.md"] as const;
const REWRITE_YAML_FILES = new Set<string>(["config.yml", "plugins.yml"]);
const COPY_ROOT_DIRS = [
  "agents",
  "roles",
  "commands",
  "skills",
  "plugins",
] as const;
const COPY_PI_FILES = ["auth.json", "models.json", "mcp-auth.json"] as const;
const RUNTIME_MANIFEST_FILES = [
  "manifest.json",
  "installed.json",
  "install.json",
  "release-manifest.json",
] as const;

const SECRET_REF_REGEX = /secret:\/\/([A-Za-z0-9._:/-]+)/g;

export interface SeedDevHomeOptions {
  /** Source Mira home (read-only). Defaults to `~/.mira`. */
  readonly sourceHome?: string;
  /** Target Mira home. Defaults to `process.env.MIRA_HOME` or `~/.mira-dev`. */
  readonly targetHome?: string;
  /** User home directory for `~/` expansion/rewriting. Defaults to `os.homedir()`. */
  readonly userHome?: string;
  /** Timestamp suffix for `.bak-<timestamp>` backups (injectable for tests). */
  readonly timestamp?: string;
  /** Whether to copy referenced keychain entries. Defaults to `true` on darwin. */
  readonly copySecrets?: boolean;
  /** Optional custom source secret backend (for tests). */
  readonly sourceSecretBackend?: SecretBackend;
  /** Optional custom target secret backend (for tests). */
  readonly targetSecretBackend?: SecretBackend;
}

export interface SeedDevHomeResult {
  readonly sourceHome: string;
  readonly targetHome: string;
  readonly sourceKeychainService: string;
  readonly targetKeychainService: string;
  readonly copiedFiles: readonly string[];
  readonly skippedUnchangedBinaries: readonly string[];
  readonly backedUpFiles: readonly string[];
  readonly copiedSecrets: readonly string[];
  readonly missingSecrets: readonly string[];
}

export function formatBackupTimestamp(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function rewriteConfigYamlPaths(
  rawYaml: string,
  sourceHome: string,
  targetHome: string,
  userHome: string = os.homedir(),
): string {
  const absSource = path.resolve(sourceHome);
  const absTarget = path.resolve(targetHome);
  const absUserHome = path.resolve(userHome);

  const relSource = path.relative(absUserHome, absSource);
  const sourceUnderUserHome =
    relSource !== "" &&
    !relSource.startsWith("..") &&
    !path.isAbsolute(relSource);
  const tildeSource = sourceUnderUserHome ? `~/${relSource}` : undefined;

  const relTarget = path.relative(absUserHome, absTarget);
  const targetUnderUserHome =
    relTarget !== "" &&
    !relTarget.startsWith("..") &&
    !path.isAbsolute(relTarget);
  const tildeOrAbsTarget = targetUnderUserHome ? `~/${relTarget}` : absTarget;

  let out = rawYaml;
  const replacePrefix = (fromPrefix: string, toPrefix: string) => {
    const re = new RegExp(
      `(^|[\\s"'=:\\[])${escapeRegExp(fromPrefix)}(?=[/\\\\"'\\s:\\],]|$)`,
      "gm",
    );
    out = out.replace(re, `$1${toPrefix}`);
  };

  replacePrefix(absSource, absTarget);
  if (tildeSource) {
    replacePrefix(tildeSource, tildeOrAbsTarget);
  }
  return out;
}

export function extractReferencedSecretIds(rawTexts: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const text of rawTexts) {
    for (const match of text.matchAll(SECRET_REF_REGEX)) {
      const id = match[1]?.trim();
      if (id) {
        ids.add(id);
      }
    }
  }
  return [...ids].sort();
}

function backupIfExists(
  destPath: string,
  timestamp: string,
  backedUpFiles: string[],
): void {
  if (fs.existsSync(destPath)) {
    const backupPath = `${destPath}.bak-${timestamp}`;
    fs.copyFileSync(destPath, backupPath);
    backedUpFiles.push(backupPath);
  }
}

function copyFileWithBackup(
  srcPath: string,
  destPath: string,
  timestamp: string,
  copiedFiles: string[],
  backedUpFiles: string[],
  options: { readonly skipIfIdenticalStat?: boolean; readonly skipped?: string[] } = {},
): void {
  const srcStat = fs.statSync(srcPath);
  if (!srcStat.isFile()) return;

  if (options.skipIfIdenticalStat && fs.existsSync(destPath)) {
    try {
      const destStat = fs.statSync(destPath);
      if (
        destStat.isFile() &&
        destStat.size === srcStat.size &&
        Math.floor(destStat.mtimeMs) === Math.floor(srcStat.mtimeMs)
      ) {
        options.skipped?.push(destPath);
        return;
      }
    } catch {
      // Proceed to copy
    }
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  backupIfExists(destPath, timestamp, backedUpFiles);
  fs.copyFileSync(srcPath, destPath);
  try {
    fs.chmodSync(destPath, srcStat.mode & 0o777);
    fs.utimesSync(destPath, srcStat.atime, srcStat.mtime);
  } catch {
    // Ignore permission/time errors on non-POSIX filesystems.
  }
  copiedFiles.push(destPath);
}

function copyDirectoryRecursive(
  srcDir: string,
  destDir: string,
  timestamp: string,
  copiedFiles: string[],
  backedUpFiles: string[],
  options: { readonly skipIfIdenticalStat?: boolean; readonly skipped?: string[] } = {},
): void {
  if (!fs.existsSync(srcDir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of entries) {
    const srcChild = path.join(srcDir, entry.name);
    const destChild = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(srcChild);
      fs.mkdirSync(path.dirname(destChild), { recursive: true });
      if (fs.existsSync(destChild)) {
        try {
          if (fs.lstatSync(destChild).isSymbolicLink()) {
            fs.unlinkSync(destChild);
          } else {
            backupIfExists(destChild, timestamp, backedUpFiles);
            fs.unlinkSync(destChild);
          }
        } catch {
          // ignore
        }
      }
      fs.symlinkSync(linkTarget, destChild);
      copiedFiles.push(destChild);
    } else if (entry.isDirectory()) {
      copyDirectoryRecursive(
        srcChild,
        destChild,
        timestamp,
        copiedFiles,
        backedUpFiles,
        options,
      );
    } else if (entry.isFile()) {
      copyFileWithBackup(
        srcChild,
        destChild,
        timestamp,
        copiedFiles,
        backedUpFiles,
        options,
      );
    }
  }
}

export async function seedDevHome(
  options: SeedDevHomeOptions = {},
): Promise<SeedDevHomeResult> {
  const userHome = path.resolve(options.userHome ?? os.homedir());
  const sourceHome = path.resolve(
    options.sourceHome?.trim() || path.join(userHome, ".mira"),
  );
  const targetHome = path.resolve(
    options.targetHome?.trim() ||
      process.env.MIRA_HOME?.trim() ||
      path.join(userHome, ".mira-dev"),
  );

  if (sourceHome === targetHome) {
    throw new Error(
      `Refusing to seed Mira home onto itself (${sourceHome}). Set MIRA_HOME to a separate directory such as ~/.mira-dev.`,
    );
  }

  const timestamp = options.timestamp ?? formatBackupTimestamp();
  const copiedFiles: string[] = [];
  const skippedUnchangedBinaries: string[] = [];
  const backedUpFiles: string[] = [];
  const copiedSecrets: string[] = [];
  const missingSecrets: string[] = [];
  const secretScanTexts: string[] = [];

  fs.mkdirSync(targetHome, { recursive: true, mode: 0o700 });

  // 1. Top-level config & instruction files
  for (const filename of COPY_ROOT_FILES) {
    const srcPath = path.join(sourceHome, filename);
    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      continue;
    }
    const destPath = path.join(targetHome, filename);
    if (REWRITE_YAML_FILES.has(filename)) {
      const raw = fs.readFileSync(srcPath, "utf8");
      secretScanTexts.push(raw);
      const rewritten = rewriteConfigYamlPaths(raw, sourceHome, targetHome, userHome);
      const srcStat = fs.statSync(srcPath);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      backupIfExists(destPath, timestamp, backedUpFiles);
      fs.writeFileSync(destPath, rewritten, {
        encoding: "utf8",
        mode: srcStat.mode & 0o777,
      });
      copiedFiles.push(destPath);
    } else {
      copyFileWithBackup(srcPath, destPath, timestamp, copiedFiles, backedUpFiles);
    }
  }

  // 2. Config/extension directories (excluding state/memory/worktrees/etc.)
  for (const dirName of COPY_ROOT_DIRS) {
    const srcDir = path.join(sourceHome, dirName);
    if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
      continue;
    }
    copyDirectoryRecursive(
      srcDir,
      path.join(targetHome, dirName),
      timestamp,
      copiedFiles,
      backedUpFiles,
    );
  }

  // 3. PI credentials and model table only (never pi/sessions/ or pi/*.db)
  for (const piFile of COPY_PI_FILES) {
    const srcPath = path.join(sourceHome, "pi", piFile);
    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      continue;
    }
    try {
      secretScanTexts.push(fs.readFileSync(srcPath, "utf8"));
    } catch {
      // ignore
    }
    copyFileWithBackup(
      srcPath,
      path.join(targetHome, "pi", piFile),
      timestamp,
      copiedFiles,
      backedUpFiles,
    );
  }

  // 4. Managed runtime executables (runtimes/<id>/bin/) and install manifests only
  const runtimesSrcDir = path.join(sourceHome, "runtimes");
  if (fs.existsSync(runtimesSrcDir) && fs.statSync(runtimesSrcDir).isDirectory()) {
    for (const entry of fs.readdirSync(runtimesSrcDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const runtimeId = entry.name;
      const rtSrcDir = path.join(runtimesSrcDir, runtimeId);
      const rtDestDir = path.join(targetHome, "runtimes", runtimeId);

      const binSrcDir = path.join(rtSrcDir, "bin");
      if (fs.existsSync(binSrcDir) && fs.statSync(binSrcDir).isDirectory()) {
        copyDirectoryRecursive(
          binSrcDir,
          path.join(rtDestDir, "bin"),
          timestamp,
          copiedFiles,
          backedUpFiles,
          { skipIfIdenticalStat: true, skipped: skippedUnchangedBinaries },
        );
      }

      for (const manifestName of RUNTIME_MANIFEST_FILES) {
        const manifestSrc = path.join(rtSrcDir, manifestName);
        if (fs.existsSync(manifestSrc) && fs.statSync(manifestSrc).isFile()) {
          copyFileWithBackup(
            manifestSrc,
            path.join(rtDestDir, manifestName),
            timestamp,
            copiedFiles,
            backedUpFiles,
          );
        }
      }
    }
  }

  // 5. Keychain entries referenced by source config
  const sourceKeychainService = resolveKeychainServiceName(sourceHome);
  const targetKeychainService = resolveKeychainServiceName(targetHome);
  const shouldCopySecrets =
    options.copySecrets ??
    (Boolean(options.sourceSecretBackend && options.targetSecretBackend) ||
      process.platform === "darwin");

  if (shouldCopySecrets && sourceKeychainService !== targetKeychainService) {
    const referencedIds = extractReferencedSecretIds(secretScanTexts);
    if (referencedIds.length > 0) {
      const sourceBackend =
        options.sourceSecretBackend ??
        new MacOsKeychainBackend(sourceKeychainService);
      const targetBackend =
        options.targetSecretBackend ??
        new MacOsKeychainBackend(targetKeychainService);
      for (const secretId of referencedIds) {
        const value = await sourceBackend.get(secretId);
        if (value !== undefined) {
          await targetBackend.set(secretId, value);
          copiedSecrets.push(secretId);
        } else {
          missingSecrets.push(secretId);
        }
      }
    }
  }

  return {
    sourceHome,
    targetHome,
    sourceKeychainService,
    targetKeychainService,
    copiedFiles,
    skippedUnchangedBinaries,
    backedUpFiles,
    copiedSecrets,
    missingSecrets,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const readFlag = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx !== -1 ? args[idx + 1] : undefined;
  };
  const result = await seedDevHome({
    ...(readFlag("--source") ? { sourceHome: readFlag("--source") } : {}),
    ...(readFlag("--target") ? { targetHome: readFlag("--target") } : {}),
  });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[dev:seed] Seeded ${result.targetHome} from ${result.sourceHome} (read-only)`);
    console.log(`  copied files:     ${result.copiedFiles.length}`);
    if (result.skippedUnchangedBinaries.length > 0) {
      console.log(
        `  unchanged bins:   ${result.skippedUnchangedBinaries.length}`,
      );
    }
    if (result.backedUpFiles.length > 0) {
      console.log(`  backed up files:  ${result.backedUpFiles.length}`);
    }
    console.log(
      `  keychain service: ${result.sourceKeychainService} -> ${result.targetKeychainService}`,
    );
    console.log(
      `  copied secrets:   ${result.copiedSecrets.length > 0 ? result.copiedSecrets.join(", ") : "(none)"}`,
    );
    if (result.missingSecrets.length > 0) {
      console.log(
        `  missing secrets:  ${result.missingSecrets.join(", ")}`,
      );
    }
  }
}
