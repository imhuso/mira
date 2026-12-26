import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type {
  AutostartConfig,
  AutostartConfigPatch,
  AutostartStatus,
} from "@mira/ui-api";
import { coreEntryPath } from "../daemon/version-layout.ts";
import {
  DEFAULT_AUTOSTART_ENABLED,
  DEFAULT_AUTOSTART_MINIMIZED,
  type MiraConfigStore,
  type StoredAutostartConfig,
} from "../mira-config.ts";

export const AUTOSTART_SERVICE_NAME = "autostart";
export const AUTOSTART_CHANGED_TOPIC = "autostart.changed";
export const DESKTOP_AUTOSTART_LABEL = "dev.mira.desktop";
export const DESKTOP_MINIMIZED_ARG = "--minimized";
const WINDOWS_RUN_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WINDOWS_RUN_VALUE_NAME = "Mira";

const BUNDLED_CORE_PATTERN = /\.app\/Contents\/MacOS\/mira-core$/i;
const LINUX_CORE_PATTERN = /(?:^|\/)mira-core$/;
const WINDOWS_CORE_PATTERN = /(?:^|[\\/])mira-core\.exe$/i;

export class AutostartError extends Error {}

export interface WindowsRegResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type WindowsRegRunner = (args: readonly string[]) => WindowsRegResult;

export interface AutostartServiceOptions {
  readonly configStore?: MiraConfigStore;
  /** Defaults to `process.execPath`. */
  readonly execPath?: string;
  /** Explicit desktop app binary override (used in unit tests). */
  readonly desktopBinaryPath?: string;
  /** Explicit autostart manifest path override (used in unit tests on macOS/Linux). */
  readonly manifestPath?: string;
  /** Defaults to `os.homedir()`. */
  readonly homeDir?: string;
  /** Defaults to `process.env.MIRA_HOME` or `~/.mira`. */
  readonly miraHome?: string;
  /** Defaults to `process.env.XDG_CONFIG_HOME`. */
  readonly xdgConfigHome?: string;
  /** Defaults to `process.env.LOCALAPPDATA`. */
  readonly localAppData?: string;
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Allows isolated unit tests with a non-default `miraHome` to exercise install/uninstall. */
  readonly allowNonDefaultMiraHome?: boolean;
  /** Injectable `reg.exe` runner for deterministic Windows unit tests. */
  readonly windowsRegRunner?: WindowsRegRunner;
  readonly warn?: (message: string) => void;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeDesktopExecArg(arg: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(arg)) {
    return arg;
  }
  const escaped = arg.replace(/(["\\`$])/g, "\\$1");
  return `"${escaped}"`;
}

export function renderMacOsAutostartPlist(params: {
  readonly binaryPath: string;
  readonly minimized: boolean;
  readonly label?: string;
}): string {
  const label = params.label ?? DESKTOP_AUTOSTART_LABEL;
  const args = params.minimized
    ? [params.binaryPath, DESKTOP_MINIMIZED_ARG]
    : [params.binaryPath];
  const argsXml = args
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>${escapeXml(label)}</string>
  </array>
</dict>
</plist>
`;
}

export function parseMacOsAutostartPlistArgs(
  plistXml: string,
): readonly string[] | null {
  const blockMatch =
    /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/m.exec(plistXml);
  if (!blockMatch?.[1]) {
    return null;
  }
  const args: string[] = [];
  const itemRe = /<string>([\s\S]*?)<\/string>/g;
  for (const match of blockMatch[1].matchAll(itemRe)) {
    if (typeof match[1] === "string") {
      args.push(unescapeXml(match[1].trim()));
    }
  }
  return args.length > 0 ? args : null;
}

export function renderLinuxAutostartDesktopEntry(params: {
  readonly binaryPath: string;
  readonly minimized: boolean;
}): string {
  const args = params.minimized
    ? [params.binaryPath, DESKTOP_MINIMIZED_ARG]
    : [params.binaryPath];
  const execLine = args.map(escapeDesktopExecArg).join(" ");
  return `[Desktop Entry]
Type=Application
Version=1.0
Name=Mira
Comment=Mira Desktop
Exec=${execLine}
StartupNotify=false
Terminal=false
X-GNOME-Autostart-enabled=true
`;
}

function defaultWindowsRegRunner(args: readonly string[]): WindowsRegResult {
  try {
    const stdout = execFileSync("reg.exe", [...args], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return { code: 0, stdout: stdout ?? "", stderr: "" };
  } catch (err: unknown) {
    const rec = err as {
      status?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    return {
      code: typeof rec.status === "number" ? rec.status : 1,
      stdout: typeof rec.stdout === "string" ? rec.stdout : "",
      stderr:
        typeof rec.stderr === "string"
          ? rec.stderr
          : typeof rec.message === "string"
            ? rec.message
            : "",
    };
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o644 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export class AutostartService {
  private readonly kernel: Kernel;
  private readonly explicitConfigStore?: MiraConfigStore;
  private readonly execPath: string;
  private readonly explicitDesktopBinaryPath?: string;
  private readonly explicitManifestPath?: string;
  private readonly homeDir: string;
  private readonly miraHome: string;
  private readonly xdgConfigHome?: string;
  private readonly localAppData?: string;
  private readonly platform: NodeJS.Platform;
  private readonly allowNonDefaultMiraHome: boolean;
  private readonly windowsRegRunner: WindowsRegRunner;
  private readonly warn: (message: string) => void;
  private readonly unsubs: Unsubscribe[] = [];
  private emittingConfigUpdate = false;

  constructor(kernel: Kernel, options: AutostartServiceOptions = {}) {
    this.kernel = kernel;
    this.explicitConfigStore = options.configStore;
    this.execPath = coreEntryPath(options.execPath ?? process.execPath);
    this.explicitDesktopBinaryPath = options.desktopBinaryPath;
    this.explicitManifestPath = options.manifestPath;
    this.homeDir = options.homeDir ?? os.homedir();
    this.miraHome =
      options.miraHome ??
      (process.env.MIRA_HOME?.trim() ||
        (options.configStore
          ? path.dirname(options.configStore.filePath)
          : path.join(this.homeDir, ".mira")));
    this.xdgConfigHome = options.xdgConfigHome ?? process.env.XDG_CONFIG_HOME;
    this.localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
    this.platform = options.platform ?? process.platform;
    this.allowNonDefaultMiraHome = options.allowNonDefaultMiraHome === true;
    this.windowsRegRunner = options.windowsRegRunner ?? defaultWindowsRegRunner;
    this.warn = options.warn ?? ((msg) => console.warn(msg));

    if (!kernel.services.has(AUTOSTART_SERVICE_NAME)) {
      kernel.services.register(AUTOSTART_SERVICE_NAME, this, "core");
    }

    this.bindEvents();
  }

  private getConfigStore(): MiraConfigStore | undefined {
    return (
      this.explicitConfigStore ??
      this.kernel.services.tryGet<MiraConfigStore>("mira.config.store")
    );
  }

  private bindEvents(): void {
    this.unsubs.push(
      this.kernel.events.on("config.updated", (raw) => {
        if (this.emittingConfigUpdate) {
          return;
        }
        const payload = raw as { readonly key?: string } | undefined;
        if (payload?.key === "autostart") {
          this.ensureReconciled();
          this.kernel.events.emit(AUTOSTART_CHANGED_TOPIC, this.getStatus());
        }
      }),
    );
  }

  dispose(): void {
    for (const unsub of this.unsubs.splice(0)) {
      unsub();
    }
  }

  private isDefaultMiraHome(): boolean {
    if (this.allowNonDefaultMiraHome) {
      return true;
    }
    const defaultHome = path.resolve(path.join(this.homeDir, ".mira"));
    return path.resolve(this.miraHome) === defaultHome;
  }

  private isPackagedOrResidentCoreRuntime(): boolean {
    if (this.explicitDesktopBinaryPath) {
      return true;
    }
    if (this.platform === "darwin" && BUNDLED_CORE_PATTERN.test(this.execPath)) {
      return true;
    }
    if (this.platform === "linux" && LINUX_CORE_PATTERN.test(this.execPath)) {
      return true;
    }
    if (this.platform === "win32" && WINDOWS_CORE_PATTERN.test(this.execPath)) {
      return true;
    }
    const coreDirPrefix = `${path.join(path.resolve(this.miraHome), "core")}${path.sep}`;
    return path.resolve(this.execPath).startsWith(coreDirPrefix);
  }

  private resolveManifestPath(): string | undefined {
    if (this.explicitManifestPath) {
      return this.explicitManifestPath;
    }
    if (this.platform === "darwin") {
      return path.join(
        this.homeDir,
        "Library",
        "LaunchAgents",
        `${DESKTOP_AUTOSTART_LABEL}.plist`,
      );
    }
    if (this.platform === "linux") {
      const configBase =
        this.xdgConfigHome?.trim() || path.join(this.homeDir, ".config");
      return path.join(
        configBase,
        "autostart",
        `${DESKTOP_AUTOSTART_LABEL}.desktop`,
      );
    }
    if (this.platform === "win32") {
      return `${WINDOWS_RUN_KEY}\\${WINDOWS_RUN_VALUE_NAME}`;
    }
    return undefined;
  }

  private resolveDesktopBinaryPath(): string | undefined {
    if (this.explicitDesktopBinaryPath) {
      return fs.existsSync(this.explicitDesktopBinaryPath)
        ? this.explicitDesktopBinaryPath
        : undefined;
    }
    if (!this.isPackagedOrResidentCoreRuntime()) {
      return undefined;
    }

    if (this.platform === "darwin") {
      const candidates: string[] = [];
      if (BUNDLED_CORE_PATTERN.test(this.execPath)) {
        candidates.push(path.join(path.dirname(this.execPath), "mira-desktop"));
      }
      const cliLink = path.join(this.homeDir, ".local", "bin", "mira");
      try {
        if (fs.lstatSync(cliLink).isSymbolicLink()) {
          const target = fs.readlinkSync(cliLink);
          const resolvedTarget = path.resolve(path.dirname(cliLink), target);
          if (BUNDLED_CORE_PATTERN.test(resolvedTarget)) {
            candidates.push(
              path.join(path.dirname(resolvedTarget), "mira-desktop"),
            );
          }
        }
      } catch {
        // Ignore missing or unreadable CLI shim symlink.
      }
      candidates.push(
        "/Applications/Mira.app/Contents/MacOS/mira-desktop",
        path.join(
          this.homeDir,
          "Applications",
          "Mira.app",
          "Contents",
          "MacOS",
          "mira-desktop",
        ),
      );
      return candidates.find((candidate) => fs.existsSync(candidate));
    }

    if (this.platform === "linux") {
      const coreDirPrefix = `${path.join(path.resolve(this.miraHome), "core")}${path.sep}`;
      const candidates: string[] = [];
      if (
        LINUX_CORE_PATTERN.test(this.execPath) &&
        !path.resolve(this.execPath).startsWith(coreDirPrefix)
      ) {
        candidates.push(path.join(path.dirname(this.execPath), "mira-desktop"));
      }
      candidates.push("/usr/bin/mira-desktop", "/usr/local/bin/mira-desktop");
      return candidates.find((candidate) => fs.existsSync(candidate));
    }

    if (this.platform === "win32") {
      const coreDirPrefix = `${path.join(path.resolve(this.miraHome), "core")}${path.sep}`;
      const candidates: string[] = [];
      if (
        WINDOWS_CORE_PATTERN.test(this.execPath) &&
        !path.resolve(this.execPath).startsWith(coreDirPrefix)
      ) {
        const dir = path.dirname(this.execPath);
        candidates.push(
          path.join(dir, "mira-desktop.exe"),
          path.join(dir, "Mira.exe"),
        );
      }
      if (this.localAppData?.trim()) {
        const installDir = path.join(
          this.localAppData.trim(),
          "Programs",
          "Mira",
        );
        candidates.push(
          path.join(installDir, "Mira.exe"),
          path.join(installDir, "mira-desktop.exe"),
        );
      }
      return candidates.find((candidate) => fs.existsSync(candidate));
    }

    return undefined;
  }

  private inspectInstalledEntry(): {
    readonly installed: boolean;
    readonly minimized?: boolean;
    readonly targetPath?: string;
  } {
    const manifestPath = this.resolveManifestPath();
    if (!manifestPath) {
      return { installed: false };
    }

    if (this.platform === "darwin") {
      try {
        if (!fs.existsSync(manifestPath)) {
          return { installed: false };
        }
        const xml = fs.readFileSync(manifestPath, "utf8");
        const args = parseMacOsAutostartPlistArgs(xml);
        if (!args || args.length === 0) {
          return { installed: true };
        }
        return {
          installed: true,
          targetPath: args[0],
          minimized: args.includes(DESKTOP_MINIMIZED_ARG),
        };
      } catch {
        return { installed: false };
      }
    }

    if (this.platform === "linux") {
      try {
        if (!fs.existsSync(manifestPath)) {
          return { installed: false };
        }
        const raw = fs.readFileSync(manifestPath, "utf8");
        const execMatch = /^Exec=(.+)$/m.exec(raw);
        const execLine = execMatch?.[1]?.trim() ?? "";
        return {
          installed: true,
          minimized: execLine.includes(DESKTOP_MINIMIZED_ARG),
        };
      } catch {
        return { installed: false };
      }
    }

    if (this.platform === "win32") {
      const res = this.windowsRegRunner([
        "query",
        WINDOWS_RUN_KEY,
        "/v",
        WINDOWS_RUN_VALUE_NAME,
      ]);
      if (res.code !== 0) {
        return { installed: false };
      }
      return {
        installed: true,
        minimized: res.stdout.includes(DESKTOP_MINIMIZED_ARG),
      };
    }

    return { installed: false };
  }

  private writePlatformEntry(binaryPath: string, minimized: boolean): void {
    const manifestPath = this.resolveManifestPath();
    if (!manifestPath) {
      throw new AutostartError(
        `Launch at login is not supported on platform "${this.platform}"`,
      );
    }

    if (this.platform === "darwin") {
      const plist = renderMacOsAutostartPlist({
        binaryPath,
        minimized,
      });
      writeFileAtomic(manifestPath, plist);
      return;
    }

    if (this.platform === "linux") {
      const desktopEntry = renderLinuxAutostartDesktopEntry({
        binaryPath,
        minimized,
      });
      writeFileAtomic(manifestPath, desktopEntry);
      return;
    }

    if (this.platform === "win32") {
      const command = minimized
        ? `"${binaryPath}" ${DESKTOP_MINIMIZED_ARG}`
        : `"${binaryPath}"`;
      const res = this.windowsRegRunner([
        "add",
        WINDOWS_RUN_KEY,
        "/v",
        WINDOWS_RUN_VALUE_NAME,
        "/t",
        "REG_SZ",
        "/d",
        command,
        "/f",
      ]);
      if (res.code !== 0) {
        throw new AutostartError(
          `Failed to register Windows login item: ${res.stderr.trim() || `exit ${res.code}`}`,
        );
      }
      return;
    }

    throw new AutostartError(
      `Launch at login is not supported on platform "${this.platform}"`,
    );
  }

  private removePlatformEntry(): void {
    const manifestPath = this.resolveManifestPath();
    if (!manifestPath) {
      return;
    }

    if (this.platform === "darwin" || this.platform === "linux") {
      fs.rmSync(manifestPath, { force: true });
      return;
    }

    if (this.platform === "win32") {
      this.windowsRegRunner([
        "delete",
        WINDOWS_RUN_KEY,
        "/v",
        WINDOWS_RUN_VALUE_NAME,
        "/f",
      ]);
    }
  }

  private resolveEffectiveConfig(
    stored: StoredAutostartConfig | undefined,
    osEntry: { readonly installed: boolean; readonly minimized?: boolean },
  ): AutostartConfig {
    const enabled =
      typeof stored?.enabled === "boolean"
        ? stored.enabled
        : osEntry.installed
          ? true
          : DEFAULT_AUTOSTART_ENABLED;
    const minimized =
      typeof stored?.minimized === "boolean"
        ? stored.minimized
        : typeof osEntry.minimized === "boolean"
          ? osEntry.minimized
          : DEFAULT_AUTOSTART_MINIMIZED;
    return { enabled, minimized };
  }

  getStatus(): AutostartStatus {
    const manifestPath = this.resolveManifestPath();
    const isPlatformSupported =
      this.platform === "darwin" ||
      this.platform === "linux" ||
      this.platform === "win32";

    if (!isPlatformSupported) {
      const stored = this.getConfigStore()?.read().autostart;
      return {
        supported: false,
        installed: false,
        config: this.resolveEffectiveConfig(stored, { installed: false }),
        unsupportedReason: `Platform "${this.platform}" does not support desktop launch at login`,
      };
    }

    if (!this.isDefaultMiraHome()) {
      const stored = this.getConfigStore()?.read().autostart;
      return {
        supported: false,
        installed: false,
        config: this.resolveEffectiveConfig(stored, { installed: false }),
        ...(manifestPath ? { manifestPath } : {}),
        unsupportedReason:
          "Launch at login is only available in the installed Mira application",
      };
    }

    const targetPath = this.resolveDesktopBinaryPath();
    if (!targetPath) {
      const stored = this.getConfigStore()?.read().autostart;
      return {
        supported: false,
        installed: false,
        config: this.resolveEffectiveConfig(stored, { installed: false }),
        ...(manifestPath ? { manifestPath } : {}),
        unsupportedReason:
          "Launch at login is only available in the installed Mira application",
      };
    }

    const osEntry = this.inspectInstalledEntry();
    const stored = this.getConfigStore()?.read().autostart;
    const config = this.resolveEffectiveConfig(stored, osEntry);

    return {
      supported: true,
      installed: osEntry.installed,
      config,
      ...(manifestPath ? { manifestPath } : {}),
      targetPath,
    };
  }

  /**
   * Startup reconciliation hook: ensures the OS login item matches persisted
   * `config.yml` when running inside the packaged production app. Never throws.
   */
  ensureReconciled(): AutostartStatus {
    try {
      if (this.isDefaultMiraHome()) {
        const targetPath = this.resolveDesktopBinaryPath();
        const stored = this.getConfigStore()?.read().autostart;
        if (targetPath && stored?.enabled !== undefined) {
          if (stored.enabled) {
            const minimized =
              typeof stored.minimized === "boolean"
                ? stored.minimized
                : DEFAULT_AUTOSTART_MINIMIZED;
            const osEntry = this.inspectInstalledEntry();
            if (
              !osEntry.installed ||
              osEntry.minimized !== minimized ||
              (osEntry.targetPath && osEntry.targetPath !== targetPath)
            ) {
              this.writePlatformEntry(targetPath, minimized);
            }
          } else {
            const osEntry = this.inspectInstalledEntry();
            if (osEntry.installed) {
              this.removePlatformEntry();
            }
          }
        }
      }
    } catch (err) {
      this.warn(
        `[autostart] startup reconciliation skipped: ${(err as Error).message}`,
      );
    }
    return this.getStatus();
  }

  update(patch: AutostartConfigPatch): AutostartStatus {
    const current = this.getStatus();
    const nextEnabled =
      patch.enabled !== undefined ? patch.enabled : current.config.enabled;
    const nextMinimized =
      patch.minimized !== undefined
        ? patch.minimized
        : current.config.minimized;

    if (!current.supported) {
      if (nextEnabled) {
        throw new AutostartError(
          current.unsupportedReason ??
            "Launch at login is only available in the installed Mira application",
        );
      }
      // Allow persisting `minimized` / `enabled: false` preference cleanly without touching host OS.
      this.persistConfig({ enabled: false, minimized: nextMinimized });
      const updated = this.getStatus();
      this.kernel.events.emit(AUTOSTART_CHANGED_TOPIC, updated);
      return updated;
    }

    if (nextEnabled) {
      if (!current.targetPath) {
        throw new AutostartError(
          "Could not locate packaged Mira desktop application executable",
        );
      }
      this.writePlatformEntry(current.targetPath, nextMinimized);
    } else if (current.installed) {
      this.removePlatformEntry();
    }

    this.persistConfig({ enabled: nextEnabled, minimized: nextMinimized });
    const updated = this.getStatus();
    this.kernel.events.emit(AUTOSTART_CHANGED_TOPIC, updated);
    return updated;
  }

  private persistConfig(next: AutostartConfig): void {
    const store = this.getConfigStore();
    if (!store) {
      return;
    }
    this.emittingConfigUpdate = true;
    try {
      store.update((prev) => {
        const autostart: { enabled?: boolean; minimized?: boolean } = {};
        if (next.enabled !== DEFAULT_AUTOSTART_ENABLED) {
          autostart.enabled = next.enabled;
        }
        if (next.minimized !== DEFAULT_AUTOSTART_MINIMIZED) {
          autostart.minimized = next.minimized;
        }
        if (Object.keys(autostart).length === 0) {
          const { autostart: _removed, ...rest } = prev;
          return rest;
        }
        return { ...prev, autostart };
      });
      this.kernel.events.emit("config.updated", {
        key: "autostart",
        value: next,
      });
    } finally {
      this.emittingConfigUpdate = false;
    }
  }
}
