import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { coreEntryPath } from "./daemon/version-layout.ts";
import type { MiraConfigStore } from "./mira-config.ts";

/**
 * Installs the terminal `mira` command as a symlink to the bundled Core binary
 * (`Mira.app/Contents/MacOS/mira-core`).
 */

export const CLI_PATH_BLOCK_START = "# >>> mira cli >>>";
export const CLI_PATH_BLOCK_END = "# <<< mira cli <<<";

const BUNDLED_CORE_PATTERN = /\.app\/Contents\/MacOS\/mira-core$/;

export interface CliShimStatus {
  /** Running from a packaged macOS app bundle; source/dev runs are unsupported. */
  readonly supported: boolean;
  /** `linkPath` points at a Mira app's bundled core (the current one, when `supported`). */
  readonly installed: boolean;
  readonly linkPath: string;
  /** The bundled binary the link should point at (when supported). */
  readonly target?: string;
  /** `linkPath` exists but is not ours; we never overwrite it. */
  readonly conflict?: string;
  /** `~/.local/bin` is on PATH, or our block is present in the shell rc file. */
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
}

export class CliShimError extends Error {}

export class CliShimService {
  private readonly configStore: MiraConfigStore;
  private readonly execPath: string;
  private readonly homeDir: string;
  private readonly envPath: string;
  private readonly platform: NodeJS.Platform;

  constructor(options: CliShimServiceOptions) {
    this.configStore = options.configStore;
    this.execPath = coreEntryPath(options.execPath ?? process.execPath);
    this.homeDir = options.homeDir ?? os.homedir();
    this.envPath = options.envPath ?? process.env.PATH ?? "";
    this.platform = options.platform ?? process.platform;
  }

  private get binDir(): string {
    return path.join(this.homeDir, ".local", "bin");
  }

  private get linkPath(): string {
    return path.join(this.binDir, "mira");
  }

  private get rcPath(): string {
    return path.join(this.homeDir, ".zshrc");
  }

  private get supported(): boolean {
    return this.platform === "darwin" && BUNDLED_CORE_PATTERN.test(this.execPath);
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
    const dirs = this.envPath.split(path.delimiter).map((d) => path.resolve(d));
    if (dirs.includes(path.resolve(this.binDir))) {
      return true;
    }
    try {
      return fs.readFileSync(this.rcPath, "utf8").includes(CLI_PATH_BLOCK_START);
    } catch {
      return false;
    }
  }

  getStatus(): CliShimStatus {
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
  ensureInstalled(): CliShimStatus {
    if (this.supported && this.autoInstallEnabled()) {
      try {
        this.link();
      } catch (err) {
        console.warn("[cli-shim] auto-install skipped:", (err as Error).message);
      }
    }
    return this.getStatus();
  }

  install(): CliShimStatus {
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
    this.link();
    return this.getStatus();
  }

  uninstall(): CliShimStatus {
    const link = this.readLink();
    if (typeof link === "string" && BUNDLED_CORE_PATTERN.test(link)) {
      fs.rmSync(this.linkPath, { force: true });
    }
    this.removePathBlock();
    this.configStore.update((c) => ({ ...c, cli: { autoInstall: false } }));
    return this.getStatus();
  }

  private link(): void {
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
