import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  defaultExternalPluginsDir,
  type Kernel,
  loadPluginFromDir,
  type PluginManifest,
  resolvePluginEntryFile,
} from "@mira/kernel";
import { AppError, type AppErrorCode } from "./errors.ts";

/** Git checkouts live here; the plugin scanner skips dot-directories. */
const SOURCES_DIR = ".sources";
const GIT_TIMEOUT_MS = 120_000;
const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/;

export interface InstalledPlugin {
  readonly id: string;
  readonly version?: string;
  /** Resolved directory the plugin is loaded from. */
  readonly dir: string;
  readonly source: "git" | "path";
}

/** Where an external plugin comes from, as shown to the user. */
export interface PluginOrigin {
  /** `local`: a folder on this computer; `git`: a checkout managed by Mira. */
  readonly source: "git" | "local";
  readonly dir: string;
  readonly repository?: string;
  /** Installed with `plugin.add`, so `plugin.update` and `plugin.remove` work on it. */
  readonly managed: boolean;
}

export interface PluginUpdateResult {
  readonly updated: readonly InstalledPlugin[];
  readonly errors: readonly { readonly id: string; readonly reason: string }[];
}

interface GitSource {
  readonly url: string;
  readonly subdir?: string;
}

function installError(
  code: AppErrorCode,
  message: string,
  data?: Record<string, unknown>,
): AppError {
  return new AppError(code, -32602, message, data);
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Remote URL of a checkout, without credentials that may be embedded in it. */
function readRepositoryUrl(checkout: string): string | undefined {
  try {
    const config = fs.readFileSync(path.join(checkout, ".git", "config"), "utf8");
    const url = /^\s*url\s*=\s*(.+)$/m.exec(config)?.[1]?.trim();
    return url?.replace(/^([a-z]+:\/\/)[^/@]*@/, "$1").replace(/\.git$/, "");
  } catch {
    return undefined;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Accepts `owner/repo[/subdir]` (GitHub) and https, ssh, `git@host:` or file URLs. */
export function parseGitSource(source: string): GitSource | undefined {
  if (/^(?:https|ssh|file):\/\/\S+$/.test(source) || /^git@[\w.-]+:\S+$/.test(source)) {
    return { url: source };
  }
  const shorthand = /^([\w][\w.-]*)\/([\w][\w.-]*)(?:\/(.+))?$/.exec(source);
  if (!shorthand) return undefined;
  const [, owner, repo, subdir] = shorthand;
  return {
    url: `https://github.com/${owner}/${repo!.replace(/\.git$/, "")}.git`,
    ...(subdir ? { subdir } : {}),
  };
}

function checkoutName(url: string): string {
  return url
    .replace(/^[a-z]+:\/\//, "")
    .replace(/^git@/, "")
    .replace(/\.git$/, "")
    .replace(/[^\w.-]+/g, "_")
    .replace(/^\.+/, "");
}

function git(args: readonly string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        ...(cwd ? { cwd } : {}),
        timeout: GIT_TIMEOUT_MS,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            installError("PLUGIN_GIT_FAILED", `git ${args[0]} failed: ${stderr.trim() || err.message}`),
          );
        } else {
          resolve(stdout.trim());
        }
      },
    );
  });
}

/**
 * Installs external plugins into the plugins directory. Every installed plugin is a symlink
 * `<plugins>/<id>` pointing at a local directory or into a managed git checkout. Settings,
 * enabled state and keychain entries are keyed by plugin id and survive removal.
 */
export class PluginInstaller {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly kernel: Kernel,
    private readonly pluginsDir: string = defaultExternalPluginsDir(),
  ) {}

  add(source: string, subdir?: string): Promise<InstalledPlugin> {
    return this.exclusive(() => this.doAdd(source.trim(), subdir?.trim() || undefined));
  }

  update(id?: string): Promise<PluginUpdateResult> {
    return this.exclusive(() => this.doUpdate(id));
  }

  remove(id: string): Promise<{ readonly id: string }> {
    return this.exclusive(() => this.doRemove(id));
  }

  /** Origins of the given external plugins, keyed by plugin id. */
  origins(plugins: readonly { readonly id: string; readonly dir?: string }[]): Map<string, PluginOrigin> {
    const links = new Map(this.installedLinks().map((link) => [link.id, link]));
    const origins = new Map<string, PluginOrigin>();
    for (const { id, dir } of plugins) {
      if (!dir) continue;
      const link = links.get(id);
      const repository = link?.checkout ? readRepositoryUrl(link.checkout) : undefined;
      origins.set(id, {
        source: link?.checkout ? "git" : "local",
        dir,
        ...(repository ? { repository } : {}),
        managed: link !== undefined,
      });
    }
    return origins;
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  private get sourcesDir(): string {
    return path.join(this.pluginsDir, SOURCES_DIR);
  }

  private async doAdd(source: string, subdir?: string): Promise<InstalledPlugin> {
    if (path.isAbsolute(source) || source.startsWith("~")) {
      const root = source.startsWith("~") ? path.join(os.homedir(), source.slice(1)) : source;
      if (!fs.existsSync(root)) {
        throw installError("PLUGIN_SOURCE_NOT_FOUND", `Directory not found: ${root}`);
      }
      return this.link(fs.realpathSync(root), subdir, "path");
    }

    const parsed = parseGitSource(source);
    if (!parsed) {
      throw installError(
        "PLUGIN_SOURCE_INVALID",
        `Unsupported plugin source "${source}" (use a local directory, owner/repo[/plugin] or a git URL)`,
      );
    }
    const checkout = path.join(this.sourcesDir, checkoutName(parsed.url));
    const existed = fs.existsSync(checkout);
    if (!existed) {
      fs.mkdirSync(this.sourcesDir, { recursive: true });
      try {
        await git(["clone", "--depth", "1", "--", parsed.url, checkout]);
      } catch (err) {
        fs.rmSync(checkout, { recursive: true, force: true });
        throw err;
      }
    }
    try {
      return await this.link(fs.realpathSync(checkout), subdir ?? parsed.subdir, "git");
    } catch (err) {
      if (!existed) fs.rmSync(checkout, { recursive: true, force: true });
      throw err;
    }
  }

  private async link(
    root: string,
    subdir: string | undefined,
    source: InstalledPlugin["source"],
  ): Promise<InstalledPlugin> {
    const requested = path.resolve(root, subdir ?? ".");
    if (!fs.existsSync(requested)) {
      throw installError("PLUGIN_SOURCE_NOT_FOUND", `"${subdir}" does not exist in the plugin source`);
    }
    const dir = fs.realpathSync(requested);
    if (!isInside(root, dir)) {
      throw installError("PLUGIN_SOURCE_INVALID", `"${subdir}" is outside the plugin source`);
    }
    if (!resolvePluginEntryFile(dir)) {
      const available = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .filter((name) => name !== "node_modules" && resolvePluginEntryFile(path.join(dir, name)));
      throw installError(
        "PLUGIN_ENTRY_NOT_FOUND",
        available.length > 0
          ? `Choose one plugin with --path: ${available.join(", ")}`
          : `No plugin entry file found in ${dir} (build the plugin first)`,
        { available },
      );
    }

    const manifest = await loadPluginFromDir(dir).catch((err: unknown) => {
      throw installError("PLUGIN_LOAD_FAILED", errorText(err));
    });
    const { id } = manifest;
    if (!PLUGIN_ID_PATTERN.test(id)) {
      throw installError("PLUGIN_ID_INVALID", `Plugin id "${id}" is not a valid directory name`);
    }
    const linkPath = path.join(this.pluginsDir, id);
    if (this.kernel.getPluginRecord(id) || fs.lstatSync(linkPath, { throwIfNoEntry: false })) {
      throw new AppError("PLUGIN_ALREADY_INSTALLED", -32009, `Plugin "${id}" is already installed`, {
        id,
      });
    }
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    // Windows directory symlinks need administrator rights; junctions do not. Other systems ignore the type.
    fs.symlinkSync(dir, linkPath, "junction");
    this.kernel.register({ ...manifest, builtin: false });
    return this.describe(manifest, dir, source);
  }

  private async doUpdate(id?: string): Promise<PluginUpdateResult> {
    const links = this.installedLinks();
    const selected = id ? links.filter((link) => link.id === id) : links;
    if (id && selected.length === 0) throw this.notInstalled(id);

    const updated: InstalledPlugin[] = [];
    const errors: { id: string; reason: string }[] = [];
    const checkouts = new Set<string>();
    for (const link of selected) {
      if (link.checkout) checkouts.add(link.checkout);
      else await this.reload([link], updated, errors);
    }
    for (const checkout of checkouts) {
      // Plugins from one repository share a checkout, so they always move together.
      const members = links.filter((link) => link.checkout === checkout);
      try {
        const previous = await git(["rev-parse", "HEAD"], checkout);
        await git(["fetch", "--depth", "1", "origin", "HEAD"], checkout);
        await git(["reset", "--hard", "FETCH_HEAD"], checkout);
        if (!(await this.reload(members, updated, errors))) {
          await git(["reset", "--hard", previous], checkout);
        }
      } catch (err) {
        for (const { id: memberId } of members) errors.push({ id: memberId, reason: errorText(err) });
      }
    }
    return { updated, errors };
  }

  /** Swaps in new versions only if all of them load; otherwise the running ones stay. */
  private async reload(
    links: readonly { readonly id: string; readonly target: string; readonly checkout?: string }[],
    updated: InstalledPlugin[],
    errors: { id: string; reason: string }[],
  ): Promise<boolean> {
    const loaded: { readonly manifest: PluginManifest; readonly link: (typeof links)[number] }[] = [];
    let ok = true;
    for (const link of links) {
      try {
        const manifest = await loadPluginFromDir(link.target);
        if (manifest.id !== link.id) {
          throw new Error(`Plugin id changed from "${link.id}" to "${manifest.id}"`);
        }
        loaded.push({ manifest, link });
      } catch (err) {
        ok = false;
        errors.push({ id: link.id, reason: errorText(err) });
      }
    }
    if (!ok) return false;
    for (const { manifest, link } of loaded) {
      await this.kernel.replace({ ...manifest, builtin: false });
      updated.push(this.describe(manifest, link.target, link.checkout ? "git" : "path"));
    }
    return true;
  }

  private async doRemove(id: string): Promise<{ readonly id: string }> {
    const link = this.installedLinks().find((candidate) => candidate.id === id);
    if (!link) throw this.notInstalled(id);
    fs.unlinkSync(path.join(this.pluginsDir, id));
    const record = this.kernel.getPluginRecord(id);
    if (record && !record.builtin) await this.kernel.unregister(id);
    if (link.checkout && !this.installedLinks().some((other) => other.checkout === link.checkout)) {
      fs.rmSync(link.checkout, { recursive: true, force: true });
    }
    return { id };
  }

  private notInstalled(id: string): AppError {
    const isDirectory = fs
      .lstatSync(path.join(this.pluginsDir, id), { throwIfNoEntry: false })
      ?.isDirectory();
    return new AppError(
      "PLUGIN_NOT_INSTALLED",
      -32004,
      isDirectory
        ? `Plugin "${id}" was placed in the plugins directory by hand; manage that directory yourself`
        : `Plugin "${id}" was not installed with "mira plugin add"`,
      { id },
    );
  }

  private installedLinks(): readonly {
    readonly id: string;
    readonly target: string;
    readonly checkout?: string;
  }[] {
    if (!fs.existsSync(this.pluginsDir)) return [];
    const sources = fs.existsSync(this.sourcesDir) ? fs.realpathSync(this.sourcesDir) : undefined;
    return fs
      .readdirSync(this.pluginsDir, { withFileTypes: true })
      .filter((entry) => entry.isSymbolicLink())
      .map((entry) => {
        const target = path.resolve(
          this.pluginsDir,
          fs.readlinkSync(path.join(this.pluginsDir, entry.name)),
        );
        const checkout =
          sources && target !== sources && isInside(sources, target)
            ? path.join(sources, path.relative(sources, target).split(path.sep)[0]!)
            : undefined;
        return { id: entry.name, target, ...(checkout ? { checkout } : {}) };
      });
  }

  private describe(
    manifest: PluginManifest,
    dir: string,
    source: InstalledPlugin["source"],
  ): InstalledPlugin {
    return {
      id: manifest.id,
      ...(manifest.version !== undefined ? { version: manifest.version } : {}),
      dir,
      source,
    };
  }
}
