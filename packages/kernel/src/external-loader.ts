import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginManifest } from "./types.ts";

export interface ExternalPluginLoadError {
  readonly dir: string;
  readonly reason: string;
}

export interface ExternalPluginLoadResult {
  readonly plugins: readonly PluginManifest[];
  readonly errors: readonly ExternalPluginLoadError[];
}

let importSeq = 0;

export function defaultExternalPluginsDir(): string {
  const miraHome = process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  return path.join(miraHome, "plugins");
}

function resolveDeclaredEntry(pluginDir: string): string | undefined {
  const miraManifestPath = path.join(pluginDir, "mira-plugin.json");
  if (fs.existsSync(miraManifestPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(miraManifestPath, "utf8")) as Record<
        string,
        unknown
      >;
      if (typeof raw.entry === "string" && raw.entry.trim().length > 0) {
        return path.resolve(pluginDir, raw.entry.trim());
      }
    } catch {
      return undefined;
    }
  }

  const pkgPath = path.join(pluginDir, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as Record<
        string,
        unknown
      >;
      const miraField =
        raw.mira && typeof raw.mira === "object"
          ? (raw.mira as Record<string, unknown>)
          : undefined;
      const entry =
        (typeof miraField?.entry === "string" && miraField.entry.trim()) ||
        (typeof raw.main === "string" && raw.main.trim()) ||
        undefined;
      if (entry) {
        return path.resolve(pluginDir, entry);
      }
    } catch {
      return undefined;
    }
  }

  for (const fallback of ["index.ts", "index.js", "index.mjs"]) {
    const candidate = path.join(pluginDir, fallback);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** Entry file of a plugin directory, or `undefined` when none is declared or it does not exist. */
export function resolvePluginEntryFile(pluginDir: string): string | undefined {
  const entry = resolveDeclaredEntry(pluginDir);
  return entry && fs.existsSync(entry) ? entry : undefined;
}

function isValidPluginManifest(value: unknown): value is PluginManifest {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    obj.id.trim().length > 0 &&
    typeof obj.api === "string" &&
    obj.api.trim().length > 0 &&
    typeof obj.apply === "function"
  );
}

/** Imports the plugin in `pluginDir`, bypassing the module cache. Throws when it is unusable. */
export async function loadPluginFromDir(pluginDir: string): Promise<PluginManifest> {
  const entryPath = resolvePluginEntryFile(pluginDir);
  if (!entryPath) {
    throw new Error(
      "Missing plugin entrypoint (expected mira-plugin.json, package.json mira.entry/main, or index.ts/js)",
    );
  }
  let mod: Record<string, unknown>;
  try {
    mod = (await import(
      `${pathToFileURL(entryPath).href}?t=${Date.now()}-${++importSeq}`
    )) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Failed to load external plugin: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const candidate = mod.default ?? mod.plugin;
  if (!isValidPluginManifest(candidate)) {
    throw new Error("Entry module does not export a valid PluginManifest (id, api, apply)");
  }
  return { ...candidate, builtin: false, dir: fs.realpathSync(pluginDir) };
}

/**
 * Discover and dynamically load external plugins from one or more directories
 * (defaults to `~/.mira/plugins`). Broken or invalid plugins are isolated into
 * `errors` and never prevent other plugins or Core from starting.
 */
export async function loadExternalPlugins(
  dirs: readonly string[] = [defaultExternalPluginsDir()],
): Promise<ExternalPluginLoadResult> {
  const plugins: PluginManifest[] = [];
  const errors: ExternalPluginLoadError[] = [];
  const seenIds = new Set<string>();

  for (const baseDir of dirs) {
    if (!baseDir || !fs.existsSync(baseDir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch (err) {
      errors.push({
        dir: baseDir,
        reason: `Failed to scan plugins directory: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const pluginDirs = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .filter((entry) => !entry.name.startsWith("."))
      .map((entry) => path.join(baseDir, entry.name));
    const loaded = await Promise.allSettled(pluginDirs.map((dir) => loadPluginFromDir(dir)));

    for (const [index, result] of loaded.entries()) {
      const pluginDir = pluginDirs[index]!;
      if (result.status === "rejected") {
        errors.push({ dir: pluginDir, reason: (result.reason as Error).message });
        continue;
      }
      const candidate = result.value;
      if (seenIds.has(candidate.id)) {
        errors.push({
          dir: pluginDir,
          reason: `Duplicate external plugin id "${candidate.id}"`,
        });
        continue;
      }
      seenIds.add(candidate.id);
      plugins.push(candidate);
    }
  }

  return { plugins, errors };
}
