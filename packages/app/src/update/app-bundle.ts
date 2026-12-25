import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DESKTOP_BUNDLE_ID = "dev.mira.desktop";
export const APP_BUNDLE_NAME = "Mira.app";

export interface AppBundleInfo {
  readonly bundleId: string;
  readonly version: string;
}

async function readPlistValue(appPath: string, key: string): Promise<string> {
  const { stdout } = await execFileAsync("/usr/bin/plutil", [
    "-extract",
    key,
    "raw",
    "-o",
    "-",
    path.join(appPath, "Contents", "Info.plist"),
  ]);
  return stdout.trim();
}

export async function readAppBundleInfo(appPath: string): Promise<AppBundleInfo> {
  const [bundleId, version] = await Promise.all([
    readPlistValue(appPath, "CFBundleIdentifier"),
    readPlistValue(appPath, "CFBundleShortVersionString"),
  ]);
  return { bundleId, version };
}

/** Unpacks a release zip and checks that the bundle inside is intact. Returns the `Mira.app` path. */
export async function extractAppBundle(zipPath: string, targetDir: string): Promise<string> {
  await execFileAsync("/usr/bin/ditto", ["-x", "-k", zipPath, targetDir]);
  const appPath = path.join(targetDir, APP_BUNDLE_NAME);
  await execFileAsync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
  return appPath;
}

/** Where `replaceAppBundle` keeps the replaced bundle: hidden, on the same volume as `destApp`. */
export function appBackupPath(destApp: string): string {
  return path.join(path.dirname(destApp), `.${path.basename(destApp)}.prev`);
}

/**
 * Replaces `destApp` with a copy of `sourceApp`. The copy is staged next to the destination so
 * the switch is a rename on one volume; the old bundle is put back when the switch fails.
 * On success the old bundle stays at `appBackupPath(destApp)` until the caller removes it.
 */
export function replaceAppBundle(options: {
  readonly sourceApp: string;
  readonly destApp: string;
  /** Runs on the staged copy before the switch. */
  readonly prepare?: (stagedApp: string) => void;
  readonly copy?: (from: string, to: string) => void;
}): void {
  const { sourceApp, destApp } = options;
  const copy =
    options.copy ?? ((from, to) => void execFileSync("/usr/bin/ditto", [from, to], { stdio: "pipe" }));
  const staged = path.join(path.dirname(destApp), `.${path.basename(destApp)}.staging`);
  const backup = appBackupPath(destApp);
  fs.rmSync(staged, { recursive: true, force: true });
  try {
    copy(sourceApp, staged);
    options.prepare?.(staged);
    if (fs.existsSync(destApp)) {
      fs.rmSync(backup, { recursive: true, force: true });
      fs.renameSync(destApp, backup);
    }
    fs.renameSync(staged, destApp);
  } catch (err) {
    if (!fs.existsSync(destApp) && fs.existsSync(backup)) fs.renameSync(backup, destApp);
    fs.rmSync(staged, { recursive: true, force: true });
    throw err;
  }
}

/** Puts the kept old bundle back. Returns false when there is no backup. */
export function restoreAppBundle(destApp: string): boolean {
  const backup = appBackupPath(destApp);
  if (!fs.existsSync(backup)) return false;
  const discarded = path.join(path.dirname(destApp), `.${path.basename(destApp)}.discarded`);
  fs.rmSync(discarded, { recursive: true, force: true });
  if (fs.existsSync(destApp)) fs.renameSync(destApp, discarded);
  fs.renameSync(backup, destApp);
  fs.rmSync(discarded, { recursive: true, force: true });
  return true;
}
