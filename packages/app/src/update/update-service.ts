import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import {
  compareReleaseVersions,
  type UpdateChannel,
  type UpdateErrorCode,
  type UpdateInfo,
  type UpdateStatus,
} from "@mira/ui-api";
import type { LayeredConfigService } from "../config/layered-config-service.ts";
import { type DaemonService, DaemonSelfCheckError } from "../daemon/daemon-service.ts";
import {
  CORE_BINARY_FILENAME,
  coreCurrentLinkPath,
  coreEntryPath,
  coreRootDir,
  readJsonSafe,
  readPendingUpgrade,
  writeJsonAtomic,
  type StoredVersionManifest,
} from "../daemon/version-layout.ts";
import { NOTIFICATION_SERVICE_NAME, type NotificationService } from "../notification-service.ts";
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
import {
  assetUrl,
  createReleaseRequest,
  type FetchLike,
  findRelease,
  RELEASES_URL,
  type ReleaseRequest,
  UpdateError,
} from "./release-feed.ts";
import {
  resolveManifestPackage,
  type UpdateManifest,
  type UpdatePackage,
  updatePlatformForRuntime,
} from "./update-manifest.ts";
import { launchWindowsInstaller, type WindowsInstallerOperations } from "./windows-installer.ts";

export const UPDATE_CHANGED_TOPIC = "update.changed";

const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const PROGRESS_INTERVAL_MS = 250;
/** Longer than the daemon's health confirmation, after which the old app is no longer needed. */
const SETTLE_DELAY_MS = 90_000;
const AUTO_CHECK_INTERVAL_MS: Record<UpdateChannel, number> = {
  stable: 24 * 60 * 60 * 1000,
  beta: 60 * 60 * 1000,
};
/** Core checks when it starts, unless it did so this recently. */
const START_CHECK_INTERVAL_MS = 10 * 60 * 1000;
/** Polled rather than scheduled ahead: a timer does not advance while the computer sleeps. */
const AUTO_CHECK_POLL_MS = 10 * 60 * 1000;

/** The last successful check. Survives restarts, so a found version stays visible and is announced once. */
interface CheckRecord {
  readonly checkedAt: number;
  readonly channel?: UpdateChannel;
  readonly version?: string;
  readonly notifiedVersion?: string;
}

/** Written before the app is replaced or the Windows installer runs, so an interrupted update can be settled. */
interface PendingAppUpdate {
  readonly appPath: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly installerPath?: string;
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
  readonly fetch?: FetchLike;
  readonly bundle?: AppBundleOperations;
  readonly windowsInstaller?: WindowsInstallerOperations;
  readonly settleDelayMs?: number;
}

/** Outcomes of an installation, as opposed to a check: they stay visible until the next attempt. */
const INSTALL_ERRORS: ReadonlySet<UpdateErrorCode> = new Set([
  "verification-failed",
  "install-failed",
  "self-check-failed",
  "self-check-timeout",
  "rolled-back",
]);

function toUpdateInfo(version: string, currentVersion: string): UpdateInfo {
  return {
    version,
    url: `${RELEASES_URL}/tag/v${version}`,
    downgrade: compareReleaseVersions(version, currentVersion) < 0,
  };
}

/**
 * Online updates: finds a release on the chosen channel, downloads and verifies it,
 * and installs it (replacing `Mira.app` on macOS, or launching the silent NSIS installer on Windows).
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
  private readonly fetchImpl: FetchLike;
  private readonly request: ReleaseRequest;
  private readonly bundle: AppBundleOperations;
  private readonly windowsInstaller: WindowsInstallerOperations;
  private readonly settleDelayMs: number;
  private readonly unsubConfig: () => void;
  private readonly abort = new AbortController();

  private phase: UpdateStatus["phase"] = "idle";
  private progress: UpdateStatus["progress"];
  /** Manifest of the release found by the last check. */
  private release: UpdateManifest | undefined;
  /** Version of `release`, or the one a previous process found; installing the latter checks again. */
  private foundVersion: string | undefined;
  private lastCheckedAt: string | undefined;
  private error: UpdateStatus["error"];
  private lastChannel: UpdateChannel;
  private lastAutoCheck: boolean;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private autoCheckTimer: ReturnType<typeof setInterval> | undefined;

  constructor(kernel: Kernel, options: UpdateServiceOptions) {
    this.kernel = kernel;
    this.daemon = options.daemon;
    this.miraHome = options.miraHome;
    this.homeDir = options.homeDir;
    this.headless = options.headless === true;
    this.version = options.version;
    this.execPath = coreEntryPath(options.execPath ?? process.execPath);
    this.platform = options.platform ?? `${process.platform}-${process.arch}`;
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.request = createReleaseRequest({
      fetch: this.fetchImpl,
      userAgent: `Mira/${options.version}`,
      signal: this.abort.signal,
    });
    this.bundle = options.bundle ?? {
      extract: extractAppBundle,
      readInfo: readAppBundleInfo,
      replace: (sourceApp, destApp) => replaceAppBundle({ sourceApp, destApp }),
    };
    this.windowsInstaller = options.windowsInstaller ?? { launch: launchWindowsInstaller };
    this.settleDelayMs = options.settleDelayMs ?? SETTLE_DELAY_MS;
    this.lastChannel = this.getChannel();
    this.lastAutoCheck = this.getAutoCheck();
    this.unsubConfig = kernel.events.on("config.updated", () => {
      const autoCheck = this.getAutoCheck();
      if (autoCheck !== this.lastAutoCheck) {
        this.lastAutoCheck = autoCheck;
        this.emitChanged();
        if (this.autoCheckTimer) this.runAutoCheck();
      }
      const channel = this.getChannel();
      if (channel === this.lastChannel) return;
      this.lastChannel = channel;
      // What was found belongs to the previous channel.
      this.release = undefined;
      this.foundVersion = undefined;
      this.lastCheckedAt = undefined;
      this.error = undefined;
      this.emitChanged();
      if (this.autoCheckTimer) this.runAutoCheck();
    });
  }

  private get updatesDir(): string {
    return path.join(this.miraHome, "updates");
  }

  private get pendingFile(): string {
    return path.join(this.updatesDir, "pending.json");
  }

  private get autoCheckFile(): string {
    return path.join(this.updatesDir, "auto-check.json");
  }

  private config(): LayeredConfigService | undefined {
    return this.kernel.services.tryGet<LayeredConfigService>("config.layered");
  }

  getChannel(): UpdateChannel {
    return this.config()?.getEffectiveConfig().updates.channel ?? "stable";
  }

  getAutoCheck(): boolean {
    return this.config()?.getEffectiveConfig().updates.autoCheck ?? false;
  }

  setChannel(channel: UpdateChannel): UpdateStatus {
    return this.setConfig("updates.channel", channel);
  }

  setAutoCheck(enabled: boolean): UpdateStatus {
    return this.setConfig("updates.autoCheck", enabled);
  }

  private setConfig(key: string, value: string | boolean): UpdateStatus {
    const config = this.config();
    if (!config) throw new UpdateError("unsupported", "Configuration service is not available");
    const result = config.set(key, value, { scope: "global" });
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: result.key,
      value: result.value,
      scope: result.scope,
    });
    return this.getStatus();
  }

  /** The installed app this Core belongs to (`Mira.app` on macOS, install dir on Windows); undefined for dev/source runs. */
  private resolveInstalledApp(): string | undefined {
    if (path.resolve(this.miraHome) !== path.resolve(this.homeDir, ".mira")) return undefined;
    const targetPlatform = updatePlatformForRuntime(this.platform);
    if (targetPlatform === "windows-x64") {
      if (!/[\\/]mira-core\.exe$/i.test(this.execPath)) return undefined;
      const installDir = path.dirname(this.execPath);
      const desktopExe = path.join(installDir, "mira-desktop.exe");
      const uiIndex = path.join(installDir, "desktop-dist", "index.html");
      return fs.existsSync(desktopExe) && fs.existsSync(uiIndex) ? installDir : undefined;
    }
    if (targetPlatform !== "macos-arm64") return undefined;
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
    const targetPlatform = updatePlatformForRuntime(this.platform);
    const supported = targetPlatform !== undefined && this.resolveInstalledApp() !== undefined;
    const available =
      this.foundVersion && compareReleaseVersions(this.foundVersion, this.version) !== 0
        ? toUpdateInfo(this.foundVersion, this.version)
        : undefined;
    const restartMode =
      this.phase === "restart-required" && targetPlatform === "windows-x64" ? "quit" : undefined;
    return {
      supported,
      currentVersion: this.version,
      channel: this.getChannel(),
      autoCheck: this.getAutoCheck(),
      phase: this.phase,
      ...(restartMode ? { restartMode } : {}),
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
        : new UpdateError(
            err instanceof DaemonSelfCheckError
              ? err.timedOut
                ? "self-check-timeout"
                : "self-check-failed"
              : fallback,
            err instanceof Error ? err.message : String(err),
          );
    this.error = { code: error.code, message: error.message };
    this.setPhase("idle");
    return error;
  }

  async check(): Promise<UpdateStatus> {
    this.assertIdle();
    this.error = undefined;
    this.setPhase("checking");
    const channel = this.getChannel();
    const checkedAt = Date.now();
    let current = false;
    try {
      const targetPlatform = updatePlatformForRuntime(this.platform) ?? "macos-arm64";
      const release = await findRelease(channel, this.request, targetPlatform);
      // The channel changed meanwhile: this answer is for the wrong one.
      current = channel === this.getChannel();
      if (current) {
        this.release = release;
        this.foundVersion = release?.version;
        this.lastCheckedAt = new Date(checkedAt).toISOString();
      }
    } catch (err) {
      throw this.fail(err, "network");
    }
    this.setPhase("idle");
    if (current) {
      const notifiedVersion = this.readCheckRecord()?.notifiedVersion;
      writeJsonAtomic(this.autoCheckFile, {
        checkedAt,
        channel,
        ...(this.foundVersion ? { version: this.foundVersion } : {}),
        ...(notifiedVersion ? { notifiedVersion } : {}),
      } satisfies CheckRecord);
    }
    return this.getStatus();
  }

  private readCheckRecord(): CheckRecord | undefined {
    return readJsonSafe<CheckRecord>(this.autoCheckFile) ?? undefined;
  }

  /** Shows what the previous process found, unless it no longer applies. */
  private restoreLastCheck(): void {
    const last = this.readCheckRecord();
    if (!last || last.channel !== this.getChannel()) return;
    this.lastCheckedAt = new Date(last.checkedAt).toISOString();
    if (last.version && compareReleaseVersions(last.version, this.version) > 0) {
      this.foundVersion = last.version;
    }
    this.emitChanged();
  }

  private runAutoCheck(interval = AUTO_CHECK_INTERVAL_MS[this.getChannel()]): void {
    this.autoCheckIfDue(interval).catch((err: unknown) =>
      console.warn("[update] Automatic check failed:", err),
    );
  }

  /** Checks when enabled and due. Only reports a newer version; never installs it. */
  private async autoCheckIfDue(interval: number): Promise<void> {
    if (!this.getAutoCheck() || this.phase !== "idle" || !this.getStatus().supported) return;
    const last = this.readCheckRecord();
    const age = last?.channel === this.getChannel() ? Date.now() - last.checkedAt : -1;
    if (age >= 0 && age < interval) return;
    // Nobody asked for this check: it must not hide that the last update failed.
    const installError = this.error && INSTALL_ERRORS.has(this.error.code) ? this.error : undefined;
    let available: UpdateInfo | undefined;
    try {
      available = (await this.check()).available;
    } catch {
      // Leave no error behind and try again at the next poll.
      this.error = installError;
      this.emitChanged();
      return;
    }
    if (installError) {
      this.error = installError;
      this.emitChanged();
    }
    const found = available && !available.downgrade ? available : undefined;
    const record = this.readCheckRecord();
    if (!found || !record || found.version === record.notifiedVersion) return;
    writeJsonAtomic(this.autoCheckFile, { ...record, notifiedVersion: found.version } satisfies CheckRecord);
    await this.kernel.services
      .tryGet<NotificationService>(NOTIFICATION_SERVICE_NAME)
      ?.notify({
        source: "core",
        title: `Mira v${found.version} is available`,
        message: "Click Update in the Mira sidebar to install it.",
        code: "update.available",
        params: { version: found.version },
        level: "info",
        navigate: { kind: "settings", section: "general" },
      });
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
      throw new UpdateError(
        "unsupported",
        "Online updates need the installed Mira app on an Apple silicon Mac or Windows x64",
      );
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

  /** Stops waiting for running tasks and switches versions; does nothing unless an update is waiting. */
  switchNow(): UpdateStatus {
    if (this.phase === "verifying" || this.phase === "switching") this.daemon.cutoverNow();
    return this.getStatus();
  }

  private async runInstall(manifest: UpdateManifest): Promise<void> {
    const targetPlatform = updatePlatformForRuntime(this.platform);
    const pkg = targetPlatform ? resolveManifestPackage(manifest, targetPlatform) : undefined;
    if (!targetPlatform || !pkg) {
      throw this.fail(
        new UpdateError("unsupported", "This release does not include an in-app update package for this platform"),
        "unsupported",
      );
    }
    if (targetPlatform === "windows-x64") {
      await this.runWindowsInstall(manifest.version, pkg);
      return;
    }
    const workDir = path.join(this.updatesDir, "download");
    try {
      const destApp = this.resolveInstalledApp();
      if (!destApp) throw new UpdateError("unsupported", "The installed Mira app was not found");
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      const zipPath = path.join(workDir, pkg.file);
      await this.downloadPackage(manifest.version, pkg, zipPath);
      this.setPhase("installing");
      const newApp = await this.openPackage(zipPath, path.join(workDir, "app"), manifest);
      await this.switchTo(newApp, destApp, manifest.version);
    } catch (err) {
      throw this.fail(err, "install-failed");
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  private async runWindowsInstall(version: string, pkg: UpdatePackage): Promise<void> {
    const installerDir = path.join(this.updatesDir, "installer");
    const installerPath = path.join(installerDir, pkg.file);
    let launched = false;
    try {
      const destApp = this.resolveInstalledApp();
      if (!destApp) throw new UpdateError("unsupported", "The installed Mira app was not found");
      fs.rmSync(installerDir, { recursive: true, force: true });
      fs.mkdirSync(installerDir, { recursive: true, mode: 0o700 });
      await this.downloadPackage(version, pkg, installerPath);
      this.setPhase("switching");
      await this.daemon.waitForRunningTurns();
      const pending: PendingAppUpdate = {
        appPath: destApp,
        fromVersion: this.version,
        toVersion: version,
        installerPath,
      };
      writeJsonAtomic(this.pendingFile, pending);
      try {
        this.windowsInstaller.launch({
          installerPath,
          installDir: destApp,
          currentPid: process.pid,
        });
        launched = true;
      } catch (err) {
        fs.rmSync(this.pendingFile, { force: true });
        throw err;
      }
      this.setPhase("restart-required");
    } catch (err) {
      throw this.fail(err, "install-failed");
    } finally {
      if (!launched) {
        fs.rmSync(installerDir, { recursive: true, force: true });
      }
    }
  }

  private async downloadPackage(version: string, pkg: UpdatePackage, destPath: string): Promise<void> {
    const stall = new AbortController();
    let stallTimer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_TIMEOUT_MS);
    const file = await fs.promises.open(destPath, "wx", 0o600);
    const hash = createHash("sha256");
    let received = 0;
    let lastEmit = 0;
    try {
      const res = await this.fetchImpl(assetUrl(version, pkg.file), {
        headers: { accept: "application/octet-stream", "user-agent": `Mira/${this.version}` },
        signal: AbortSignal.any([this.abort.signal, stall.signal]),
      });
      if (!res.ok || !res.body) throw new UpdateError("network", `Download failed with status ${res.status}`);
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        received += chunk.length;
        if (received > pkg.size) {
          throw new UpdateError("verification-failed", "Download is larger than the manifest says");
        }
        hash.update(chunk);
        await file.writeFile(chunk);
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_TIMEOUT_MS);
        const now = Date.now();
        if (now - lastEmit >= PROGRESS_INTERVAL_MS) {
          lastEmit = now;
          this.setPhase("downloading", { received, total: pkg.size });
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
    if (received !== pkg.size || hash.digest("hex") !== pkg.sha256) {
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
      this.setPhase("verifying");
      const check = await this.daemon.selfCheck(path.join(newApp, "Contents", "MacOS", CORE_BINARY_FILENAME));
      if (!check.ok) throw new DaemonSelfCheckError(check);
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
      this.setPhase("verifying");
      try {
        await this.daemon.upgrade({
          from: destApp,
          quiet: true,
          onSelfCheckPassed: () => this.setPhase("switching"),
        });
      } catch (err) {
        restoreAppBundle(destApp);
        fs.rmSync(this.pendingFile, { force: true });
        throw err;
      }
    } else {
      // The app restarts by itself next, and this Core stops with it.
      this.setPhase("switching");
      await this.daemon.waitForRunningTurns();
    }
    this.setPhase("restart-required");
  }

  /**
   * Starts the automatic check and settles an update left by the previous process. The new version
   * running means it worked, and the old app is dropped once Core is confirmed healthy. The old
   * version running means Core rolled back or the update was interrupted, so the old app is restored.
   */
  start(): void {
    if (this.headless) return;
    this.settlePendingUpdate();
    this.restoreLastCheck();
    this.autoCheckTimer = setInterval(() => this.runAutoCheck(), AUTO_CHECK_POLL_MS);
    this.autoCheckTimer.unref?.();
    this.runAutoCheck(START_CHECK_INTERVAL_MS);
  }

  private settlePendingUpdate(): void {
    const pending = readJsonSafe<PendingAppUpdate>(this.pendingFile);
    if (!pending) return;
    if (pending.installerPath) {
      const cleanupInstaller = () => {
        fs.rmSync(pending.installerPath!, { force: true });
        fs.rmSync(path.dirname(pending.installerPath!), { recursive: true, force: true });
        fs.rmSync(this.pendingFile, { force: true });
      };
      if (this.version === pending.fromVersion) {
        try {
          cleanupInstaller();
        } catch (err) {
          console.warn("[update] Could not clean up failed installer:", err);
        }
        this.error = {
          code: "install-failed",
          message: `v${pending.toVersion} could not be installed; v${pending.fromVersion} is still running`,
        };
        this.emitChanged();
        return;
      }
      this.settleTimer = setTimeout(() => {
        try {
          cleanupInstaller();
        } catch (err) {
          console.warn("[update] Could not remove downloaded installer:", err);
        }
      }, this.settleDelayMs);
      this.settleTimer.unref?.();
      return;
    }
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
    clearInterval(this.autoCheckTimer);
  }
}
