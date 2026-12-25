import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import {
  MIRA_REPOSITORY,
  compareReleaseVersions,
  parseReleaseVersion,
  type UpdateChannel,
  type UpdateErrorCode,
  type UpdateInfo,
  type UpdateStatus,
} from "@mira/ui-api";
import type { LayeredConfigService } from "../config/layered-config-service.ts";
import type { DaemonService } from "../daemon/daemon-service.ts";
import {
  CORE_BINARY_FILENAME,
  coreCurrentLinkPath,
  coreRootDir,
  readJsonSafe,
  readPendingUpgrade,
  writeJsonAtomic,
  type StoredVersionManifest,
} from "../daemon/version-layout.ts";
import {
  APP_BUNDLE_NAME,
  appBackupPath,
  DESKTOP_BUNDLE_ID,
  extractAppBundle,
  readAppBundleInfo,
  replaceAppBundle,
  restoreAppBundle,
  type AppBundleInfo,
} from "./app-bundle.ts";
import { UPDATE_MANIFEST_ASSET } from "./update-asset.ts";
import { parseUpdateManifest, type UpdateManifest } from "./update-manifest.ts";

export const UPDATE_CHANGED_TOPIC = "update.changed";

/**
 * Releases are read from github.com, not the GitHub API: the API allows 60 anonymous requests an
 * hour per IP address, and everyone behind the same proxy or office network shares them.
 */
const RELEASES_URL = `https://github.com/${MIRA_REPOSITORY}/releases`;

const REQUEST_TIMEOUT_MS = 20_000;
const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const PROGRESS_INTERVAL_MS = 250;
/** Longer than the daemon's health confirmation, after which the old app is no longer needed. */
const SETTLE_DELAY_MS = 90_000;
const MAX_MANIFEST_BYTES = 64 * 1024;

export class UpdateError extends Error {
  readonly code: UpdateErrorCode;

  constructor(code: UpdateErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Written before the app is replaced, so an interrupted or rolled-back update can be undone. */
interface PendingAppUpdate {
  readonly appPath: string;
  readonly fromVersion: string;
  readonly toVersion: string;
}

export interface AppBundleOperations {
  readonly extract: (zipPath: string, targetDir: string) => Promise<string>;
  readonly readInfo: (appPath: string) => Promise<AppBundleInfo>;
  readonly replace: (sourceApp: string, destApp: string) => void;
}

export interface UpdateServiceOptions {
  readonly daemon: DaemonService;
  readonly miraHome: string;
  readonly homeDir: string;
  /** A one-shot CLI process: background work would die with it. */
  readonly headless?: boolean;
  readonly version: string;
  readonly execPath?: string;
  readonly platform?: string;
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly bundle?: AppBundleOperations;
  readonly settleDelayMs?: number;
}

/** Version of a release page URL (`…/releases/tag/v1.2.3`). */
function versionOfTagUrl(url: string): string | undefined {
  const version = /\/releases\/tag\/v([^/]+)$/.exec(url)?.[1];
  return version && parseReleaseVersion(version) ? version : undefined;
}

function assetUrl(version: string, name: string): string {
  return `${RELEASES_URL}/download/v${version}/${name}`;
}

function toUpdateInfo(version: string, currentVersion: string): UpdateInfo {
  return {
    version,
    channel: parseReleaseVersion(version)?.beta === undefined ? "stable" : "beta",
    url: `${RELEASES_URL}/tag/v${version}`,
    downgrade: compareReleaseVersions(version, currentVersion) < 0,
  };
}

/**
 * Online updates: finds a release on the chosen channel, downloads and verifies it,
 * replaces `Mira.app`, and hands the resident Core over to `DaemonService.upgrade`.
 */
export class UpdateService {
  private readonly kernel: Kernel;
  private readonly daemon: DaemonService;
  private readonly miraHome: string;
  private readonly homeDir: string;
  private readonly headless: boolean;
  private readonly version: string;
  private readonly execPath: string;
  private readonly platform: string;
  private readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  private readonly bundle: AppBundleOperations;
  private readonly settleDelayMs: number;
  private readonly unsubConfig: () => void;
  private readonly abort = new AbortController();

  private phase: UpdateStatus["phase"] = "idle";
  private progress: UpdateStatus["progress"];
  /** Manifest of the release found by the last check. */
  private release: UpdateManifest | undefined;
  private lastCheckedAt: string | undefined;
  private error: UpdateStatus["error"];
  private lastChannel: UpdateChannel;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(kernel: Kernel, options: UpdateServiceOptions) {
    this.kernel = kernel;
    this.daemon = options.daemon;
    this.miraHome = options.miraHome;
    this.homeDir = options.homeDir;
    this.headless = options.headless === true;
    this.version = options.version;
    this.execPath = options.execPath ?? process.execPath;
    this.platform = options.platform ?? `${process.platform}-${process.arch}`;
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.bundle = options.bundle ?? {
      extract: extractAppBundle,
      readInfo: readAppBundleInfo,
      replace: (sourceApp, destApp) => replaceAppBundle({ sourceApp, destApp }),
    };
    this.settleDelayMs = options.settleDelayMs ?? SETTLE_DELAY_MS;
    this.lastChannel = this.getChannel();
    this.unsubConfig = kernel.events.on("config.updated", () => {
      const channel = this.getChannel();
      if (channel === this.lastChannel) return;
      this.lastChannel = channel;
      // What was found belongs to the previous channel.
      this.release = undefined;
      this.lastCheckedAt = undefined;
      this.error = undefined;
      this.emitChanged();
    });
  }

  private get updatesDir(): string {
    return path.join(this.miraHome, "updates");
  }

  private get pendingFile(): string {
    return path.join(this.updatesDir, "pending.json");
  }

  private config(): LayeredConfigService | undefined {
    return this.kernel.services.tryGet<LayeredConfigService>("config.layered");
  }

  getChannel(): UpdateChannel {
    return this.config()?.getEffectiveConfig().updates.channel ?? "stable";
  }

  setChannel(channel: UpdateChannel): UpdateStatus {
    const config = this.config();
    if (!config) throw new UpdateError("unsupported", "Configuration service is not available");
    const result = config.set("updates.channel", channel, { scope: "global" });
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: result.key,
      value: result.value,
      scope: result.scope,
    });
    return this.getStatus();
  }

  /** The installed `Mira.app` this Core belongs to; undefined for dev and source runs. */
  private resolveInstalledApp(): string | undefined {
    if (path.resolve(this.miraHome) !== path.resolve(this.homeDir, ".mira")) return undefined;
    const appOf = (binary: string | undefined): string | undefined => {
      const suffix = path.join(path.sep, "Contents", "MacOS", CORE_BINARY_FILENAME);
      // macOS runs a quarantined app from a read-only copy that cannot be replaced.
      if (!binary?.endsWith(suffix) || binary.includes("/AppTranslocation/")) return undefined;
      const app = binary.slice(0, -suffix.length);
      return path.basename(app) === APP_BUNDLE_NAME && fs.existsSync(app) ? app : undefined;
    };
    const direct = appOf(this.execPath);
    if (direct) return direct;
    if (!path.resolve(this.execPath).startsWith(coreRootDir(path.resolve(this.miraHome)) + path.sep)) {
      return undefined;
    }
    // The resident Core runs from its own version directory, which records where it came from.
    const stored = readJsonSafe<StoredVersionManifest>(
      path.join(coreCurrentLinkPath(this.miraHome), "version.json"),
    );
    const standard = path.join("/Applications", APP_BUNDLE_NAME);
    return appOf(stored?.sourcePath) ?? (fs.existsSync(standard) ? standard : undefined);
  }

  getStatus(): UpdateStatus {
    const supported = this.platform === "darwin-arm64" && this.resolveInstalledApp() !== undefined;
    const available =
      this.release && compareReleaseVersions(this.release.version, this.version) !== 0
        ? toUpdateInfo(this.release.version, this.version)
        : undefined;
    return {
      supported,
      currentVersion: this.version,
      channel: this.getChannel(),
      phase: this.phase,
      ...(this.progress ? { progress: this.progress } : {}),
      ...(available ? { available } : {}),
      ...(this.lastCheckedAt ? { lastCheckedAt: this.lastCheckedAt } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  private emitChanged(): void {
    this.kernel.events.emit(UPDATE_CHANGED_TOPIC, this.getStatus());
  }

  private setPhase(phase: UpdateStatus["phase"], progress?: UpdateStatus["progress"]): void {
    this.phase = phase;
    this.progress = progress;
    this.emitChanged();
  }

  private assertIdle(): void {
    if (this.phase === "restart-required") {
      throw new UpdateError("restart-required", "Reopen Mira to finish the installed update first");
    }
    if (this.phase !== "idle") throw new UpdateError("busy", "An update operation is already running");
  }

  private fail(err: unknown, fallback: UpdateErrorCode): UpdateError {
    const error =
      err instanceof UpdateError
        ? err
        : new UpdateError(fallback, err instanceof Error ? err.message : String(err));
    this.error = { code: error.code, message: error.message };
    this.setPhase("idle");
    return error;
  }

  private async request(url: string, redirect: "follow" | "manual" = "follow"): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        headers: { "user-agent": `Mira/${this.version}` },
        redirect,
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    } catch (err) {
      throw new UpdateError("network", err instanceof Error ? err.message : String(err));
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => {});
    if (redirect === "manual" && res.status >= 300 && res.status < 400) return res;
    if (res.status === 403 || res.status === 429) {
      throw new UpdateError("rate-limited", "GitHub is limiting requests; try again later");
    }
    if (res.status === 404) {
      throw new UpdateError("no-release", "No published release was found");
    }
    throw new UpdateError("network", `GitHub answered with status ${res.status}`);
  }

  /** Published versions a channel may install, highest first: beta also receives stable ones. */
  private async listVersions(channel: UpdateChannel): Promise<readonly string[]> {
    if (channel === "stable") {
      // `latest` never leads to a prerelease, so stable is found however many betas came after it.
      const res = await this.request(`${RELEASES_URL}/latest`, "manual");
      return [versionOfTagUrl(res.headers.get("location") ?? "") ?? []].flat();
    }
    const feed = await (await this.request(`${RELEASES_URL}.atom`)).text();
    // Release notes are escaped in the feed, so only the entries' own links match.
    return [...feed.matchAll(/<link [^>]*href="([^"]+)"/g)]
      .flatMap((m) => versionOfTagUrl(m[1]!) ?? [])
      .sort((a, b) => compareReleaseVersions(b, a));
  }

  /** Highest release on the channel whose build is attached; undefined while none is. */
  private async findRelease(channel: UpdateChannel): Promise<UpdateManifest | undefined> {
    const versions = await this.listVersions(channel);
    if (versions.length === 0) throw new UpdateError("no-release", "No published release was found");
    for (const version of versions) {
      try {
        return await this.downloadManifest(version);
      } catch (err) {
        // No manifest yet: the release is still being built.
        if (!(err instanceof UpdateError && err.code === "no-release")) throw err;
      }
    }
    return undefined;
  }

  async check(): Promise<UpdateStatus> {
    this.assertIdle();
    this.error = undefined;
    this.setPhase("checking");
    const channel = this.getChannel();
    try {
      const release = await this.findRelease(channel);
      // The channel changed meanwhile: this answer is for the wrong one.
      if (channel === this.getChannel()) {
        this.release = release;
        this.lastCheckedAt = new Date().toISOString();
      }
    } catch (err) {
      throw this.fail(err, "network");
    }
    this.setPhase("idle");
    return this.getStatus();
  }

  /**
   * Installs the version found by `check` (checking first when needed). Returns once the work has
   * started unless `wait` is set; progress and failures are reported through `update.changed`.
   */
  async install(
    options: { readonly allowDowngrade?: boolean; readonly wait?: boolean } = {},
  ): Promise<UpdateStatus> {
    this.assertIdle();
    if (!this.getStatus().supported) {
      throw new UpdateError("unsupported", "Online updates need the installed Mira app on an Apple silicon Mac");
    }
    const status = this.release ? this.getStatus() : await this.check();
    const release = this.release;
    if (!status.available || !release) return status;
    if (status.available.downgrade && options.allowDowngrade !== true) {
      throw new UpdateError(
        "downgrade",
        `v${release.version} is older than v${this.version}; confirm the downgrade to install it`,
      );
    }
    this.assertIdle();
    this.error = undefined;
    this.setPhase("downloading");
    const work = this.runInstall(release);
    if (options.wait || this.headless) {
      await work;
    } else {
      work.catch(() => {
        // Already recorded in the status by `fail`.
      });
    }
    return this.getStatus();
  }

  private async runInstall(manifest: UpdateManifest): Promise<void> {
    const workDir = path.join(this.updatesDir, "download");
    try {
      const destApp = this.resolveInstalledApp();
      if (!destApp) throw new UpdateError("unsupported", "The installed Mira app was not found");
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      const zipPath = path.join(workDir, manifest.file);
      await this.downloadPackage(manifest, zipPath);
      this.setPhase("installing");
      const newApp = await this.openPackage(zipPath, path.join(workDir, "app"), manifest);
      await this.switchTo(newApp, destApp, manifest.version);
    } catch (err) {
      throw this.fail(err, "install-failed");
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  private async downloadManifest(version: string): Promise<UpdateManifest> {
    const res = await this.request(assetUrl(version, UPDATE_MANIFEST_ASSET));
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_MANIFEST_BYTES) {
      throw new UpdateError("verification-failed", `${UPDATE_MANIFEST_ASSET} is unexpectedly large`);
    }
    let manifest: UpdateManifest;
    try {
      manifest = parseUpdateManifest(bytes.toString("utf8"));
    } catch (err) {
      throw new UpdateError("verification-failed", err instanceof Error ? err.message : String(err));
    }
    // A manifest of another release must not pass as this one.
    if (manifest.version !== version) {
      throw new UpdateError("verification-failed", `Manifest is for v${manifest.version}, not v${version}`);
    }
    return manifest;
  }

  private async downloadPackage(manifest: UpdateManifest, zipPath: string): Promise<void> {
    const stall = new AbortController();
    let stallTimer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_TIMEOUT_MS);
    const file = await fs.promises.open(zipPath, "wx", 0o600);
    const hash = createHash("sha256");
    let received = 0;
    let lastEmit = 0;
    try {
      const res = await this.fetchImpl(assetUrl(manifest.version, manifest.file), {
        headers: { accept: "application/octet-stream", "user-agent": `Mira/${this.version}` },
        signal: AbortSignal.any([this.abort.signal, stall.signal]),
      });
      if (!res.ok || !res.body) throw new UpdateError("network", `Download failed with status ${res.status}`);
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        received += chunk.length;
        if (received > manifest.size) {
          throw new UpdateError("verification-failed", "Download is larger than the manifest says");
        }
        hash.update(chunk);
        await file.writeFile(chunk);
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_TIMEOUT_MS);
        const now = Date.now();
        if (now - lastEmit >= PROGRESS_INTERVAL_MS) {
          lastEmit = now;
          this.setPhase("downloading", { received, total: manifest.size });
        }
      }
    } catch (err) {
      throw err instanceof UpdateError
        ? err
        : new UpdateError("network", err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(stallTimer);
      await file.close();
    }
    if (received !== manifest.size || hash.digest("hex") !== manifest.sha256) {
      throw new UpdateError("verification-failed", "Download does not match the release manifest");
    }
  }

  private async openPackage(zipPath: string, targetDir: string, manifest: UpdateManifest): Promise<string> {
    try {
      const app = await this.bundle.extract(zipPath, targetDir);
      const info = await this.bundle.readInfo(app);
      if (info.bundleId !== DESKTOP_BUNDLE_ID || info.version !== manifest.version) {
        throw new Error(`Package contains ${info.bundleId} v${info.version}`);
      }
      return app;
    } catch (err) {
      throw new UpdateError("verification-failed", err instanceof Error ? err.message : String(err));
    }
  }

  private async switchTo(newApp: string, destApp: string, version: string): Promise<void> {
    const resident = (await this.daemon.getStatus()).installed;
    if (!resident) {
      // The resident upgrade below runs this check itself.
      const check = await this.daemon.selfCheck(path.join(newApp, "Contents", "MacOS", CORE_BINARY_FILENAME));
      if (!check.ok) throw new UpdateError("install-failed", check.error ?? "The new version failed its self-check");
    }
    const pending: PendingAppUpdate = { appPath: destApp, fromVersion: this.version, toVersion: version };
    writeJsonAtomic(this.pendingFile, pending);
    try {
      this.bundle.replace(newApp, destApp);
    } catch (err) {
      fs.rmSync(this.pendingFile, { force: true });
      throw err;
    }
    if (resident) {
      this.setPhase("switching");
      try {
        await this.daemon.upgrade({ from: destApp });
      } catch (err) {
        restoreAppBundle(destApp);
        fs.rmSync(this.pendingFile, { force: true });
        throw err;
      }
    }
    this.setPhase("restart-required");
  }

  /**
   * Settles an update left by the previous process. The new version running means it worked, and
   * the old app is dropped once Core is confirmed healthy. The old version running means Core
   * rolled back or the update was interrupted, so the old app is restored to match.
   */
  start(): void {
    if (this.headless) return;
    const pending = readJsonSafe<PendingAppUpdate>(this.pendingFile);
    if (!pending) return;
    if (this.version === pending.fromVersion) {
      try {
        restoreAppBundle(pending.appPath);
        fs.rmSync(this.pendingFile, { force: true });
      } catch (err) {
        console.warn("[update] Could not restore the previous app:", err);
      }
      this.error = {
        code: "rolled-back",
        message: `v${pending.toVersion} did not start correctly; v${pending.fromVersion} was restored`,
      };
      this.emitChanged();
      return;
    }
    this.settleTimer = setTimeout(() => {
      if (readPendingUpgrade(this.miraHome)) return;
      try {
        fs.rmSync(appBackupPath(pending.appPath), { recursive: true, force: true });
        fs.rmSync(this.pendingFile, { force: true });
      } catch (err) {
        console.warn("[update] Could not remove the previous app:", err);
      }
    }, this.settleDelayMs);
    this.settleTimer.unref?.();
  }

  dispose(): void {
    this.abort.abort();
    this.unsubConfig();
    clearTimeout(this.settleTimer);
  }
}
