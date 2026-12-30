import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { coreEntryPath } from "./daemon/version-layout.ts";
import type { MiraConfigStore } from "./mira-config.ts";
import { editWindowsUserPath, type UserPathEditor } from "./windows-user-path.ts";

/**
 * Installs the terminal `mira` command. macOS: a symlink to the bundled Core binary
 * (`Mira.app/Contents/MacOS/mira-core`). Windows: the package's own `bin\mira.cmd`, whose folder is
 * added at the end of the user's PATH.
 */

export const CLI_PATH_BLOCK_START = "# >>> mira cli >>>";
export const CLI_PATH_BLOCK_END = "# <<< mira cli <<<";

const BUNDLED_CORE_PATTERN = /\.app\/Contents\/MacOS\/mira-core$/;
const WINDOWS_CORE_PATTERN = /[\\/]mira-core\.exe$/i;
const WINDOWS_COMMAND_NAMES = ["mira.com", "mira.exe", "mira.bat", "mira.cmd", "mira.ps1"];

export interface CliShimStatus {
  /** Running from a packaged macOS or Windows app; source/dev runs are unsupported. */
  readonly supported: boolean;
  /** `linkPath` points at a Mira app's bundled core (the current one, when `supported`). */
  readonly installed: boolean;
  /** Where the command is; with a `conflict`, the file that has its name. */
  readonly linkPath: string;
  /** The bundled binary the link should point at (when supported). */
  readonly target?: string;
  /** `linkPath` exists but is not ours; we never overwrite it. */
  readonly conflict?: string;
  /** The command's folder is on PATH, or our block is present in the shell rc file. */
  readonly pathConfigured: boolean;
  readonly autoInstall: boolean;
}

export interface CliShimServiceOptions {
  readonly configStore: MiraConfigStore;
  /** Defaults to `process.execPath`. */
  readonly execPath?: string;
  /** Defaults to `os.homedir()`. */
  readonly homeDir?: string;
  /** Defaults to `process.env.PATH`. */
  readonly envPath?: string;
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Injectable editor of the persistent Windows user PATH. */
  readonly editUserPath?: UserPathEditor;
}

export class CliShimError extends Error {}

export class CliShimService {
  private readonly configStore: MiraConfigStore;
  private readonly execPath: string;
  private readonly homeDir: string;
  private readonly envPath: string;
  private readonly platform: NodeJS.Platform;
  private readonly editUserPath: UserPathEditor;

  constructor(options: CliShimServiceOptions) {
    this.configStore = options.configStore;
    this.execPath = coreEntryPath(options.execPath ?? process.execPath);
    this.homeDir = options.homeDir ?? os.homedir();
    this.envPath = options.envPath ?? process.env.PATH ?? "";
    this.platform = options.platform ?? process.platform;
    this.editUserPath = options.editUserPath ?? editWindowsUserPath;
  }

  /** The Windows package, whose command is a file it ships; source runs have none. */
  private get isWindowsPackage(): boolean {
    return (
      this.platform === "win32" &&
      WINDOWS_CORE_PATTERN.test(this.execPath) &&
      fs.existsSync(path.join(path.dirname(this.execPath), "bin", "mira.cmd"))
    );
  }

  private get binDir(): string {
    return this.isWindowsPackage
      ? path.join(path.dirname(this.execPath), "bin")
      : path.join(this.homeDir, ".local", "bin");
  }

  private get linkPath(): string {
    return path.join(this.binDir, this.isWindowsPackage ? "mira.cmd" : "mira");
  }

  private get rcPath(): string {
    return path.join(this.homeDir, ".zshrc");
  }

  private get supported(): boolean {
    return (
      this.isWindowsPackage ||
      (this.platform === "darwin" && BUNDLED_CORE_PATTERN.test(this.execPath))
    );
  }

  private isBinDir(dir: string): boolean {
    const [a, b] = [path.resolve(dir), path.resolve(this.binDir)];
    return this.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  /** Another program's `mira`, which comes first on PATH because our folder is added at the end. */
  private findOtherWindowsCommand(): string | undefined {
    return this.envPath
      .split(path.delimiter)
      .filter((dir) => path.isAbsolute(dir) && !this.isBinDir(dir))
      .flatMap((dir) => WINDOWS_COMMAND_NAMES.map((name) => path.join(dir, name)))
      .find((file) => fs.existsSync(file));
  }

  private windowsStatus(onUserPath: boolean): CliShimStatus {
    const conflict = this.findOtherWindowsCommand();
    return {
      supported: true,
      installed: onUserPath && !conflict,
      linkPath: conflict ?? this.linkPath,
      target: this.execPath,
      ...(conflict ? { conflict } : {}),
      pathConfigured: this.pathConfigured(),
      autoInstall: this.autoInstallEnabled(),
    };
  }

  /** Commands run inside Mira find `mira` at once; a new PATH only reaches programs started later. */
  private addToOwnPath(): void {
    const current = process.env.PATH ?? "";
    if (current.split(path.delimiter).some((dir) => dir && this.isBinDir(dir))) return;
    process.env.PATH = [current, this.binDir].filter(Boolean).join(path.delimiter);
  }

  private autoInstallEnabled(): boolean {
    return this.configStore.read().cli?.autoInstall !== false;
  }

  /** Current link target, `null` if missing, or `undefined` if it is not a symlink. */
  private readLink(): string | null | undefined {
    try {
      const st = fs.lstatSync(this.linkPath);
      return st.isSymbolicLink() ? fs.readlinkSync(this.linkPath) : undefined;
    } catch {
      return null;
    }
  }

  private pathConfigured(): boolean {
    if (this.envPath.split(path.delimiter).some((dir) => this.isBinDir(dir))) {
      return true;
    }
    if (this.isWindowsPackage) return false;
    try {
      return fs.readFileSync(this.rcPath, "utf8").includes(CLI_PATH_BLOCK_START);
    } catch {
      return false;
    }
  }

  async getStatus(): Promise<CliShimStatus> {
    if (this.isWindowsPackage) {
      return this.windowsStatus(await this.editUserPath("status", this.binDir));
    }
    const link = this.readLink();
    const base = {
      supported: this.supported,
      linkPath: this.linkPath,
      pathConfigured: this.pathConfigured(),
      autoInstall: this.autoInstallEnabled(),
      ...(this.supported ? { target: this.execPath } : {}),
    };
    if (link === null) {
      return { ...base, installed: false };
    }
    if (link === undefined || !BUNDLED_CORE_PATTERN.test(link)) {
      return { ...base, installed: false, conflict: link ?? this.linkPath };
    }
    return { ...base, installed: !this.supported || link === this.execPath };
  }

  /** Startup hook: install or repoint the shim unless the user uninstalled it. Never throws. */
  async ensureInstalled(): Promise<void> {
    if (this.isWindowsPackage) this.addToOwnPath();
    if (this.supported && this.autoInstallEnabled()) {
      try {
        await this.link();
      } catch (err) {
        console.warn("[cli-shim] auto-install skipped:", (err as Error).message);
      }
    }
  }

  async install(): Promise<CliShimStatus> {
    if (!this.supported) {
      throw new CliShimError(
        "The mira command can only be installed from the packaged Mira app",
      );
    }
    if (!this.autoInstallEnabled()) {
      this.configStore.update((c) => {
        const { cli: _cli, ...rest } = c;
        return rest;
      });
    }
    await this.link();
    return this.getStatus();
  }

  async uninstall(): Promise<CliShimStatus> {
    if (this.isWindowsPackage) {
      await this.editUserPath("remove", this.binDir);
    } else {
      const link = this.readLink();
      if (typeof link === "string" && BUNDLED_CORE_PATTERN.test(link)) {
        fs.rmSync(this.linkPath, { force: true });
      }
      this.removePathBlock();
    }
    this.configStore.update((c) => ({ ...c, cli: { autoInstall: false } }));
    return this.getStatus();
  }

  private async link(): Promise<void> {
    if (this.isWindowsPackage) {
      const other = this.findOtherWindowsCommand();
      if (other) {
        throw new CliShimError(`${other} already provides a mira command; remove it to install`);
      }
      await this.editUserPath("add", this.binDir);
      return;
    }
    const current = this.readLink();
    if (current === this.execPath) {
      this.ensurePathBlock();
      return;
    }
    if (current === undefined || (typeof current === "string" && !BUNDLED_CORE_PATTERN.test(current))) {
      throw new CliShimError(
        `${this.linkPath} already exists and is not managed by Mira; remove it to install`,
      );
    }
    fs.mkdirSync(this.binDir, { recursive: true });
    if (current !== null) {
      fs.rmSync(this.linkPath, { force: true });
    }
    fs.symlinkSync(this.execPath, this.linkPath);
    this.ensurePathBlock();
  }

  private ensurePathBlock(): void {
    if (this.pathConfigured()) {
      return;
    }
    const block = `\n${CLI_PATH_BLOCK_START}\nexport PATH="$HOME/.local/bin:$PATH"\n${CLI_PATH_BLOCK_END}\n`;
    fs.appendFileSync(this.rcPath, block);
  }

  private removePathBlock(): void {
    let text: string;
    try {
      text = fs.readFileSync(this.rcPath, "utf8");
    } catch {
      return;
    }
    const start = text.indexOf(CLI_PATH_BLOCK_START);
    const end = text.indexOf(CLI_PATH_BLOCK_END);
    if (start < 0 || end < start) {
      return;
    }
    const before = text.slice(0, start).replace(/\n$/, "");
    const after = text.slice(end + CLI_PATH_BLOCK_END.length).replace(/^\n/, "");
    fs.writeFileSync(this.rcPath, before + (after ? `\n${after}` : "\n"));
  }
}
