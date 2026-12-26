import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type {
  RuntimeInstallProgress,
  RuntimeManagedInstallSpec,
  RuntimePlatformAsset,
  RuntimePlatformKey,
} from "@mira/runtime-api";
import { AppError } from "./errors.ts";
import { resolveMiraHomeDir } from "./mira-config.ts";

const execFileAsync = promisify(execFile);

export interface InstallManagedRuntimeOptions {
  readonly runtimeId: string;
  readonly spec: RuntimeManagedInstallSpec;
  readonly platformKey?: RuntimePlatformKey;
  readonly onProgress?: (progress: RuntimeInstallProgress) => void;
  readonly beforeReplace?: () => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly extractArchive?: (
    archivePath: string,
    targetDir: string,
    asset: RuntimePlatformAsset,
  ) => Promise<void>;
  readonly signal?: AbortSignal;
}

export interface InstallManagedRuntimeResult {
  readonly binDir: string;
  readonly executablePath: string;
  readonly version: string;
}

export function currentRuntimePlatformKey(): RuntimePlatformKey {
  return `${process.platform}-${process.arch}` as RuntimePlatformKey;
}

export function resolveRuntimeHomeDir(
  runtimeId: string,
  spec?: RuntimeManagedInstallSpec,
): string {
  return spec?.homeDir ?? path.join(resolveMiraHomeDir(), "runtimes", runtimeId);
}

export function resolveRuntimeBinDir(
  runtimeId: string,
  spec?: RuntimeManagedInstallSpec,
): string {
  return path.join(resolveRuntimeHomeDir(runtimeId, spec), "bin");
}

export function parseIntegrityDigest(integrity: string): {
  readonly algorithm: "sha256" | "sha384" | "sha512";
  readonly expected: Buffer;
} {
  const trimmed = integrity.trim();
  const dashIdx = trimmed.indexOf("-");
  if (dashIdx <= 0) {
    throw new AppError(
      "RUNTIME_INVALID_INTEGRITY",
      -32004,
      `Invalid integrity format "${integrity}" (expected "<algorithm>-<base64>")`,
    );
  }
  const algorithm = trimmed.slice(0, dashIdx).toLowerCase();
  if (algorithm !== "sha256" && algorithm !== "sha384" && algorithm !== "sha512") {
    throw new AppError(
      "RUNTIME_INVALID_INTEGRITY",
      -32004,
      `Unsupported integrity algorithm "${algorithm}"`,
    );
  }
  const digestB64 = trimmed.slice(dashIdx + 1).trim();
  if (!digestB64) {
    throw new AppError(
      "RUNTIME_INVALID_INTEGRITY",
      -32004,
      `Empty integrity digest for "${algorithm}"`,
    );
  }
  const expected = Buffer.from(digestB64, "base64");
  const expectedLen =
    algorithm === "sha256" ? 32 : algorithm === "sha384" ? 48 : 64;
  if (expected.length !== expectedLen) {
    throw new AppError(
      "RUNTIME_INVALID_INTEGRITY",
      -32004,
      `Invalid ${algorithm} digest length (${expected.length} bytes, expected ${expectedLen})`,
    );
  }
  return { algorithm, expected };
}

async function defaultExtractArchive(
  archivePath: string,
  targetDir: string,
  asset: RuntimePlatformAsset,
): Promise<void> {
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
  if (asset.archive === "raw") {
    const dest = path.join(targetDir, asset.executable);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
    fs.copyFileSync(archivePath, dest);
    return;
  }

  const args = ["-xzf", archivePath, "-C", targetDir];
  if (
    typeof asset.stripComponents === "number" &&
    Number.isInteger(asset.stripComponents) &&
    asset.stripComponents > 0
  ) {
    args.push(`--strip-components=${asset.stripComponents}`);
  }
  try {
    await execFileAsync("tar", args, {
      timeout: 120_000,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AppError(
      "RUNTIME_EXTRACT_FAILED",
      -32004,
      `Failed to extract runtime archive: ${msg}`,
    );
  }
}

export async function installManagedRuntime(
  options: InstallManagedRuntimeOptions,
): Promise<InstallManagedRuntimeResult> {
  const {
    runtimeId,
    spec,
    onProgress,
    beforeReplace,
    fetchImpl = fetch,
    extractArchive = defaultExtractArchive,
    signal,
  } = options;
  const platformKey = options.platformKey ?? currentRuntimePlatformKey();
  const asset = spec.platforms[platformKey];
  if (!asset) {
    throw new AppError(
      "RUNTIME_UNSUPPORTED_PLATFORM",
      -32004,
      `Runtime "${runtimeId}" does not provide a managed package for platform "${platformKey}"`,
      { runtimeId, platform: platformKey },
    );
  }

  const { algorithm, expected } = parseIntegrityDigest(asset.integrity);
  const homeDir = resolveRuntimeHomeDir(runtimeId, spec);
  const binDir = path.join(homeDir, "bin");
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });

  const suffix = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpDir = path.join(homeDir, `.install-${suffix}`);
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  const emit = (
    patch: Omit<RuntimeInstallProgress, "runtimeId" | "version">,
  ) => {
    onProgress?.({
      runtimeId,
      version: spec.version,
      ...patch,
    });
  };

  try {
    emit({ phase: "downloading", bytesDownloaded: 0, percent: 0 });

    let response: Response;
    try {
      response = await fetchImpl(asset.url, {
        redirect: "follow",
        signal,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppError(
        "RUNTIME_DOWNLOAD_FAILED",
        -32004,
        `Failed to download runtime "${runtimeId}": ${msg}`,
        { runtimeId, url: asset.url },
      );
    }

    if (!response.ok || !response.body) {
      throw new AppError(
        "RUNTIME_DOWNLOAD_FAILED",
        -32004,
        `Failed to download runtime "${runtimeId}" (HTTP ${response.status})`,
        { runtimeId, url: asset.url, status: response.status },
      );
    }

    const contentLengthHeader = response.headers.get("content-length");
    const parsedTotal = contentLengthHeader
      ? Number.parseInt(contentLengthHeader, 10)
      : Number.NaN;
    const totalBytes =
      Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined;

    const archivePath = path.join(tmpDir, "archive");
    const hash = crypto.createHash(algorithm);
    const fd = fs.openSync(archivePath, "w", 0o600);
    let bytesDownloaded = 0;
    let lastEmitAt = 0;
    let lastPercent = -1;

    try {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.byteLength > 0) {
          fs.writeSync(fd, value);
          hash.update(value);
          bytesDownloaded += value.byteLength;
          const now = Date.now();
          const percent =
            totalBytes !== undefined
              ? Math.min(99, Math.floor((bytesDownloaded / totalBytes) * 100))
              : undefined;
          if (
            now - lastEmitAt >= 80 ||
            (percent !== undefined && percent !== lastPercent)
          ) {
            lastEmitAt = now;
            if (percent !== undefined) {
              lastPercent = percent;
            }
            emit({
              phase: "downloading",
              bytesDownloaded,
              ...(totalBytes !== undefined ? { totalBytes } : {}),
              ...(percent !== undefined ? { percent } : {}),
            });
          }
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppError(
        "RUNTIME_DOWNLOAD_FAILED",
        -32004,
        `Download interrupted for runtime "${runtimeId}": ${msg}`,
        { runtimeId, bytesDownloaded },
      );
    } finally {
      fs.closeSync(fd);
    }

    emit({
      phase: "verifying",
      bytesDownloaded,
      ...(totalBytes !== undefined ? { totalBytes } : {}),
      percent: 100,
    });

    const actual = hash.digest();
    if (
      actual.length !== expected.length ||
      !crypto.timingSafeEqual(actual, expected)
    ) {
      throw new AppError(
        "RUNTIME_INTEGRITY_MISMATCH",
        -32004,
        `Integrity verification failed for runtime "${runtimeId}" (expected ${asset.integrity}, got ${algorithm}-${actual.toString("base64")})`,
        { runtimeId },
      );
    }

    emit({ phase: "extracting", bytesDownloaded, totalBytes });
    const extractDir = path.join(tmpDir, "extracted");
    await extractArchive(archivePath, extractDir, asset);

    const stagedExecutable = path.join(extractDir, asset.executable);
    if (!fs.existsSync(stagedExecutable) || !fs.statSync(stagedExecutable).isFile()) {
      throw new AppError(
        "RUNTIME_INVALID_ARCHIVE",
        -32004,
        `Extracted archive for runtime "${runtimeId}" is missing expected executable "${asset.executable}"`,
        { runtimeId, executable: asset.executable },
      );
    }
    if (process.platform !== "win32") {
      fs.chmodSync(stagedExecutable, 0o755);
    }

    if (beforeReplace) {
      emit({ phase: "stopping-daemon" });
      await beforeReplace();
    }

    emit({ phase: "installing" });
    let backupDir: string | undefined;
    if (fs.existsSync(binDir)) {
      backupDir = path.join(homeDir, `.bin-old-${suffix}`);
      fs.renameSync(binDir, backupDir);
    }
    try {
      fs.renameSync(extractDir, binDir);
    } catch (err: unknown) {
      if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(binDir)) {
        try {
          fs.renameSync(backupDir, binDir);
        } catch {
          // Best-effort rollback
        }
      }
      throw err;
    }
    if (backupDir && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }

    emit({ phase: "done", percent: 100 });
    return {
      binDir,
      executablePath: path.join(binDir, asset.executable),
      version: spec.version,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function uninstallManagedRuntime(
  runtimeId: string,
  spec?: RuntimeManagedInstallSpec,
): { readonly removed: boolean; readonly binDir: string } {
  const binDir = resolveRuntimeBinDir(runtimeId, spec);
  if (!fs.existsSync(binDir)) {
    return { removed: false, binDir };
  }
  fs.rmSync(binDir, { recursive: true, force: true });
  return { removed: true, binDir };
}
