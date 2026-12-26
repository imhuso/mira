import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  OpenInCategory,
  OpenInExecuteResult,
  OpenInTargetInfo,
  OpenInTargetsResult,
} from "@mira/ui-api";
import { AppError } from "./errors.ts";
import { expandHomePath, type MiraConfigStore } from "./mira-config.ts";

export const OPEN_IN_SERVICE_NAME = "openIn";
export const OPEN_IN_DEFAULT_APP_CONFIG_KEY = "openIn.defaultApp";

const DISCOVERY_CACHE_TTL_MS = 30_000;
const ICON_CACHE_FILE_NAME = "open-in-icons-v1.json";

interface PersistedIconCacheEntry {
  readonly mtimeMs: number;
  readonly dataUrl: string;
}

function extractMacBundleIconsJxa(
  bundlePaths: readonly string[],
): Promise<Readonly<Record<string, string>>> {
  if (bundlePaths.length === 0) {
    return Promise.resolve({});
  }
  const script = [
    'ObjC.import("AppKit");',
    "const ws = $.NSWorkspace.sharedWorkspace;",
    `const paths = ${JSON.stringify(bundlePaths)};`,
    "const out = {};",
    "for (const p of paths) {",
    "  try {",
    "    const icon = ws.iconForFile(p);",
    "    const small = $.NSImage.alloc.initWithSize($.NSMakeSize(48, 48));",
    "    small.lockFocus;",
    "    $.NSGraphicsContext.currentContext.imageInterpolation = $.NSImageInterpolationHigh;",
    "    icon.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, 48, 48), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1.0);",
    "    small.unlockFocus;",
    "    const rep = $.NSBitmapImageRep.imageRepWithData(small.TIFFRepresentation);",
    "    const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());",
    "    const b64 = png.base64EncodedStringWithOptions(0).js;",
    '    if (b64 && b64.length > 64) out[p] = "data:image/png;base64," + b64;',
    "  } catch {}",
    "}",
    "JSON.stringify(out);",
  ].join("\n");

  return new Promise((resolve) => {
    const child = execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", script],
      { timeout: 3_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "string" && v.startsWith("data:image/png;base64,")) {
              clean[k] = v;
            }
          }
          resolve(clean);
        } catch {
          resolve({});
        }
      },
    );
    child.unref();
  });
}

type MacLaunchStyle =
  | "open-app"
  | "finder"
  | "wezterm"
  | "alacritty"
  | "kitty";

interface AppSpec {
  readonly id: string;
  readonly label: string;
  readonly category: OpenInCategory;
  readonly builtinKey?: OpenInTargetInfo["builtinKey"];
  readonly supportsFileLine?: boolean;
  readonly platforms?: readonly NodeJS.Platform[];
  readonly macBundles?: readonly string[];
  readonly macLaunchStyle?: MacLaunchStyle;
  /** Relative CLI binary inside a macOS `.app` bundle for `file:line` jumps. */
  readonly macBundleCliRelPath?: string;
  readonly cliBins?: readonly string[];
  readonly cliFileLineFlag?: "goto-flag" | "colon-arg" | "plus-line";
  readonly winCandidates?: readonly string[];
}

const APP_CATALOG: readonly AppSpec[] = [
  // Editors & IDEs
  {
    id: "cursor",
    label: "Cursor",
    category: "editor",
    supportsFileLine: true,
    macBundles: ["Cursor.app"],
    macBundleCliRelPath: "Contents/Resources/app/bin/cursor",
    cliBins: ["cursor"],
    cliFileLineFlag: "goto-flag",
  },
  {
    id: "vscode",
    label: "VS Code",
    category: "editor",
    supportsFileLine: true,
    macBundles: ["Visual Studio Code.app"],
    macBundleCliRelPath: "Contents/Resources/app/bin/code",
    cliBins: ["code"],
    cliFileLineFlag: "goto-flag",
  },
  {
    id: "vscode-insiders",
    label: "VS Code Insiders",
    category: "editor",
    supportsFileLine: true,
    macBundles: ["Visual Studio Code - Insiders.app"],
    macBundleCliRelPath: "Contents/Resources/app/bin/code-insiders",
    cliBins: ["code-insiders"],
    cliFileLineFlag: "goto-flag",
  },
  {
    id: "zed",
    label: "Zed",
    category: "editor",
    supportsFileLine: true,
    macBundles: ["Zed.app", "Zed Preview.app"],
    macBundleCliRelPath: "Contents/MacOS/cli",
    cliBins: ["zed", "zeditor"],
    cliFileLineFlag: "colon-arg",
  },
  {
    id: "windsurf",
    label: "Windsurf",
    category: "editor",
    supportsFileLine: true,
    macBundles: ["Windsurf.app"],
    macBundleCliRelPath: "Contents/Resources/app/bin/windsurf",
    cliBins: ["windsurf"],
    cliFileLineFlag: "goto-flag",
  },
  {
    id: "trae",
    label: "Trae",
    category: "editor",
    supportsFileLine: true,
    macBundles: ["Trae.app", "Trae CN.app"],
    cliBins: ["trae"],
    cliFileLineFlag: "goto-flag",
  },
  {
    id: "vscodium",
    label: "VSCodium",
    category: "editor",
    supportsFileLine: true,
    macBundles: ["VSCodium.app"],
    macBundleCliRelPath: "Contents/Resources/app/bin/codium",
    cliBins: ["codium"],
    cliFileLineFlag: "goto-flag",
  },
  {
    id: "intellij",
    label: "IntelliJ IDEA",
    category: "editor",
    macBundles: [
      "IntelliJ IDEA.app",
      "IntelliJ IDEA Ultimate.app",
      "IntelliJ IDEA CE.app",
    ],
    cliBins: ["idea"],
  },
  {
    id: "webstorm",
    label: "WebStorm",
    category: "editor",
    macBundles: ["WebStorm.app"],
    cliBins: ["webstorm"],
  },
  {
    id: "goland",
    label: "GoLand",
    category: "editor",
    macBundles: ["GoLand.app"],
    cliBins: ["goland"],
  },
  {
    id: "pycharm",
    label: "PyCharm",
    category: "editor",
    macBundles: [
      "PyCharm.app",
      "PyCharm Professional.app",
      "PyCharm CE.app",
    ],
    cliBins: ["pycharm"],
  },
  {
    id: "rustrover",
    label: "RustRover",
    category: "editor",
    macBundles: ["RustRover.app"],
    cliBins: ["rustrover"],
  },
  {
    id: "phpstorm",
    label: "PhpStorm",
    category: "editor",
    macBundles: ["PhpStorm.app"],
    cliBins: ["phpstorm"],
  },
  {
    id: "clion",
    label: "CLion",
    category: "editor",
    macBundles: ["CLion.app"],
    cliBins: ["clion"],
  },
  {
    id: "rider",
    label: "Rider",
    category: "editor",
    macBundles: ["Rider.app"],
    cliBins: ["rider"],
  },
  {
    id: "fleet",
    label: "Fleet",
    category: "editor",
    macBundles: ["Fleet.app"],
    cliBins: ["fleet"],
  },
  {
    id: "android-studio",
    label: "Android Studio",
    category: "editor",
    macBundles: ["Android Studio.app"],
    cliBins: ["studio"],
  },
  {
    id: "xcode",
    label: "Xcode",
    category: "editor",
    platforms: ["darwin"],
    macBundles: ["Xcode.app"],
  },
  {
    id: "sublime",
    label: "Sublime Text",
    category: "editor",
    supportsFileLine: true,
    macBundles: ["Sublime Text.app"],
    macBundleCliRelPath: "Contents/SharedSupport/bin/subl",
    cliBins: ["subl"],
    cliFileLineFlag: "colon-arg",
  },
  {
    id: "nova",
    label: "Nova",
    category: "editor",
    platforms: ["darwin"],
    macBundles: ["Nova.app"],
  },
  {
    id: "neovide",
    label: "Neovide",
    category: "editor",
    macBundles: ["Neovide.app"],
    cliBins: ["neovide"],
  },

  // Terminals
  {
    id: "ghostty",
    label: "Ghostty",
    category: "terminal",
    macBundles: ["Ghostty.app"],
    cliBins: ["ghostty"],
  },
  {
    id: "iterm2",
    label: "iTerm2",
    category: "terminal",
    platforms: ["darwin"],
    macBundles: ["iTerm.app", "iTerm2.app"],
  },
  {
    id: "warp",
    label: "Warp",
    category: "terminal",
    macBundles: ["Warp.app", "WarpPreview.app"],
    cliBins: ["warp-terminal"],
  },
  {
    id: "terminal",
    label: "Terminal",
    category: "terminal",
    builtinKey: "terminal",
    macBundles: ["Terminal.app"],
    cliBins: [
      "wt",
      "x-terminal-emulator",
      "gnome-terminal",
      "konsole",
      "xfce4-terminal",
    ],
  },
  {
    id: "wezterm",
    label: "WezTerm",
    category: "terminal",
    macBundles: ["WezTerm.app"],
    macLaunchStyle: "wezterm",
    cliBins: ["wezterm"],
  },
  {
    id: "alacritty",
    label: "Alacritty",
    category: "terminal",
    macBundles: ["Alacritty.app"],
    macLaunchStyle: "alacritty",
    cliBins: ["alacritty"],
  },
  {
    id: "kitty",
    label: "Kitty",
    category: "terminal",
    macBundles: ["kitty.app"],
    macLaunchStyle: "kitty",
    cliBins: ["kitty"],
  },
  {
    id: "cmux",
    label: "cmux",
    category: "terminal",
    platforms: ["darwin"],
    macBundles: ["cmux.app"],
  },
  {
    id: "hyper",
    label: "Hyper",
    category: "terminal",
    macBundles: ["Hyper.app"],
    cliBins: ["hyper"],
  },
  {
    id: "tabby",
    label: "Tabby",
    category: "terminal",
    macBundles: ["Tabby.app"],
    cliBins: ["tabby"],
  },

  // File Managers
  {
    id: "finder",
    label: "Finder",
    category: "file-manager",
    builtinKey: "finder",
    platforms: ["darwin"],
    macBundles: ["Finder.app"],
    macLaunchStyle: "finder",
  },
  {
    id: "explorer",
    label: "File Explorer",
    category: "file-manager",
    builtinKey: "explorer",
    platforms: ["win32"],
  },
  {
    id: "files",
    label: "Files",
    category: "file-manager",
    builtinKey: "files",
    platforms: ["linux"],
    cliBins: ["xdg-open"],
  },
  {
    id: "qspace",
    label: "QSpace Pro",
    category: "file-manager",
    platforms: ["darwin"],
    macBundles: ["QSpace Pro.app", "QSpace.app"],
  },
  {
    id: "forklift",
    label: "ForkLift",
    category: "file-manager",
    platforms: ["darwin"],
    macBundles: ["ForkLift.app"],
  },
  {
    id: "path-finder",
    label: "Path Finder",
    category: "file-manager",
    platforms: ["darwin"],
    macBundles: ["Path Finder.app"],
  },

  // Git Clients
  {
    id: "github-desktop",
    label: "GitHub Desktop",
    category: "git",
    macBundles: ["GitHub Desktop.app"],
    cliBins: ["github"],
  },
  {
    id: "fork",
    label: "Fork",
    category: "git",
    macBundles: ["Fork.app"],
  },
  {
    id: "tower",
    label: "Tower",
    category: "git",
    platforms: ["darwin", "win32"],
    macBundles: ["Tower.app"],
  },
  {
    id: "sourcetree",
    label: "Sourcetree",
    category: "git",
    platforms: ["darwin", "win32"],
    macBundles: ["Sourcetree.app"],
  },
  {
    id: "sublime-merge",
    label: "Sublime Merge",
    category: "git",
    macBundles: ["Sublime Merge.app"],
    cliBins: ["smerge"],
  },
  {
    id: "gitkraken",
    label: "GitKraken",
    category: "git",
    macBundles: ["GitKraken.app"],
    cliBins: ["gitkraken"],
  },
];

export interface LaunchCommandSpec {
  readonly bin: string;
  readonly args: readonly string[];
  /** When true, wait for short-lived launcher (`open` on macOS) to report immediate errors. */
  readonly waitForLauncher: boolean;
}

export interface OpenInServiceOptions {
  readonly getConfigStore: () => MiraConfigStore;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly macApplicationDirs?: readonly string[];
  readonly pathEnv?: string;
  readonly executeLaunch?: (spec: LaunchCommandSpec) => Promise<void>;
}

export interface ResolvedTargetInternal {
  readonly info: OpenInTargetInfo;
  readonly spec: AppSpec;
  readonly resolvedKind: "mac-bundle" | "cli" | "builtin";
}

function defaultMacApplicationDirs(homeDir: string): readonly string[] {
  return [
    "/Applications",
    path.join(homeDir, "Applications"),
    path.join(homeDir, "Applications", "JetBrains Toolbox"),
    "/Applications/Setapp",
    "/System/Applications",
    "/System/Applications/Utilities",
    "/System/Library/CoreServices",
  ];
}

function findExecutableInPath(
  binName: string,
  pathEnv: string,
  platform: NodeJS.Platform,
): string | undefined {
  const sep = platform === "win32" ? ";" : ":";
  const exts =
    platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const rawDir of pathEnv.split(sep)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, `${binName}${ext}`);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile()) {
          if (platform !== "win32") {
            fs.accessSync(full, fs.constants.X_OK);
          }
          return full;
        }
      } catch {
        // Continue scanning PATH entries.
      }
    }
  }
  return undefined;
}

function defaultExecuteLaunch(spec: LaunchCommandSpec): Promise<void> {
  if (spec.waitForLauncher) {
    return new Promise<void>((resolve, reject) => {
      const child = execFile(spec.bin, [...spec.args], (err, _stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || err.message;
          reject(new Error(detail));
        } else {
          resolve();
        }
      });
      child.unref();
    });
  }

  return new Promise<void>((resolve, reject) => {
    try {
      const child = spawn(spec.bin, [...spec.args], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

export function normalizeOpenInAppId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed.length > 64 || !/^[a-z0-9][a-z0-9._-]*$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export class OpenInService {
  private readonly getConfigStore: () => MiraConfigStore;
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly macAppDirs: readonly string[];
  private readonly pathEnv: string;
  private readonly executeLaunch: (spec: LaunchCommandSpec) => Promise<void>;

  private cachedTargets: {
    readonly builtAt: number;
    readonly items: readonly ResolvedTargetInternal[];
  } | null = null;
  private iconMemoryCache: Map<string, PersistedIconCacheEntry> | null = null;

  constructor(options: OpenInServiceOptions) {
    this.getConfigStore = options.getConfigStore;
    this.platform = options.platform ?? process.platform;
    this.homeDir = options.homeDir ?? os.homedir();
    this.macAppDirs =
      options.macApplicationDirs ?? defaultMacApplicationDirs(this.homeDir);
    this.pathEnv = options.pathEnv ?? process.env.PATH ?? "";
    this.executeLaunch = options.executeLaunch ?? defaultExecuteLaunch;
  }

  invalidateCache(): void {
    this.cachedTargets = null;
  }

  private discoverInstalled(forceRefresh = false): readonly ResolvedTargetInternal[] {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedTargets &&
      now - this.cachedTargets.builtAt < DISCOVERY_CACHE_TTL_MS
    ) {
      return this.cachedTargets.items;
    }

    const found: ResolvedTargetInternal[] = [];

    for (const spec of APP_CATALOG) {
      if (spec.platforms && !spec.platforms.includes(this.platform)) {
        continue;
      }

      if (this.platform === "darwin") {
        // Built-in Finder is always guaranteed on macOS even if CoreServices layout changes.
        if (spec.id === "finder") {
          const bundlePath = this.findMacBundle(spec.macBundles ?? []);
          found.push({
            spec,
            resolvedKind: bundlePath ? "mac-bundle" : "builtin",
            info: {
              id: spec.id,
              label: spec.label,
              category: spec.category,
              ...(spec.builtinKey ? { builtinKey: spec.builtinKey } : {}),
              ...(bundlePath ? { executablePath: bundlePath } : {}),
            },
          });
          continue;
        }

        const bundlePath = this.findMacBundle(spec.macBundles ?? []);
        if (bundlePath) {
          found.push({
            spec,
            resolvedKind: "mac-bundle",
            info: {
              id: spec.id,
              label: spec.label,
              category: spec.category,
              ...(spec.builtinKey ? { builtinKey: spec.builtinKey } : {}),
              ...(spec.supportsFileLine ? { supportsFileLine: true } : {}),
              executablePath: bundlePath,
            },
          });
          continue;
        }

        // On macOS, desktop GUI apps with `.app` bundles must have their bundle present
        // (avoids stale or hijacked `/usr/local/bin/*` symlinks when an `.app` is absent).
        if (!spec.macBundles && spec.cliBins) {
          const cliPath = this.findAnyCli(spec.cliBins);
          if (cliPath) {
            found.push({
              spec,
              resolvedKind: "cli",
              info: {
                id: spec.id,
                label: spec.label,
                category: spec.category,
                ...(spec.builtinKey ? { builtinKey: spec.builtinKey } : {}),
                ...(spec.supportsFileLine ? { supportsFileLine: true } : {}),
                executablePath: cliPath,
              },
            });
          }
        }
        continue;
      }

      if (this.platform === "win32") {
        if (spec.id === "explorer") {
          found.push({
            spec,
            resolvedKind: "builtin",
            info: {
              id: spec.id,
              label: spec.label,
              category: spec.category,
              builtinKey: "explorer",
            },
          });
          continue;
        }
        if (spec.id === "terminal") {
          const wtPath = this.findAnyCli(["wt"]);
          found.push({
            spec,
            resolvedKind: wtPath ? "cli" : "builtin",
            info: {
              id: spec.id,
              label: spec.label,
              category: spec.category,
              builtinKey: "terminal",
              ...(wtPath ? { executablePath: wtPath } : {}),
            },
          });
          continue;
        }
      }

      if (spec.cliBins) {
        const cliPath = this.findAnyCli(spec.cliBins);
        if (cliPath) {
          found.push({
            spec,
            resolvedKind: "cli",
            info: {
              id: spec.id,
              label: spec.label,
              category: spec.category,
              ...(spec.builtinKey ? { builtinKey: spec.builtinKey } : {}),
              ...(spec.supportsFileLine ? { supportsFileLine: true } : {}),
              executablePath: cliPath,
            },
          });
        }
      }
    }

    this.cachedTargets = { builtAt: now, items: found };
    return found;
  }

  private findMacBundle(bundleNames: readonly string[]): string | undefined {
    for (const dir of this.macAppDirs) {
      for (const name of bundleNames) {
        const candidate = path.join(dir, name);
        try {
          if (fs.statSync(candidate).isDirectory()) {
            return candidate;
          }
        } catch {
          // Bundle not in this directory.
        }
      }
    }
    return undefined;
  }

  private findAnyCli(binNames: readonly string[]): string | undefined {
    for (const bin of binNames) {
      const hit = findExecutableInPath(bin, this.pathEnv, this.platform);
      if (hit) return hit;
    }
    return undefined;
  }

  getConfiguredDefaultAppId(): string | undefined {
    const cfg = this.getConfigStore().read();
    return normalizeOpenInAppId(cfg.openIn?.defaultApp);
  }

  listTargetsSync(): OpenInTargetsResult {
    const installed = this.discoverInstalled(false);
    const configuredAppId = this.getConfiguredDefaultAppId();
    const defaultAppId = this.resolveDefaultAppId(installed, configuredAppId);
    const iconCache = this.getIconCacheMap();
    return {
      targets: installed.map((item) => {
        const exe = item.info.executablePath;
        const cached = exe ? iconCache.get(exe)?.dataUrl : undefined;
        return cached ? { ...item.info, iconDataUrl: cached } : item.info;
      }),
      defaultAppId,
      ...(configuredAppId ? { configuredAppId } : {}),
    };
  }

  async listTargets(options?: {
    readonly refresh?: boolean;
  }): Promise<OpenInTargetsResult> {
    const installed = this.discoverInstalled(options?.refresh === true);
    await this.populateMacIcons(installed, options?.refresh === true);
    const configuredAppId = this.getConfiguredDefaultAppId();
    const defaultAppId = this.resolveDefaultAppId(installed, configuredAppId);
    const iconCache = this.getIconCacheMap();
    return {
      targets: installed.map((item) => {
        const exe = item.info.executablePath;
        const cached = exe ? iconCache.get(exe)?.dataUrl : undefined;
        return cached ? { ...item.info, iconDataUrl: cached } : item.info;
      }),
      defaultAppId,
      ...(configuredAppId ? { configuredAppId } : {}),
    };
  }

  private resolveIconCacheFilePath(): string | undefined {
    try {
      const cfgFile = this.getConfigStore().filePath;
      if (!cfgFile) return undefined;
      return path.join(path.dirname(cfgFile), "cache", ICON_CACHE_FILE_NAME);
    } catch {
      return undefined;
    }
  }

  private getIconCacheMap(): Map<string, PersistedIconCacheEntry> {
    if (this.iconMemoryCache) {
      return this.iconMemoryCache;
    }
    const map = new Map<string, PersistedIconCacheEntry>();
    const cachePath = this.resolveIconCacheFilePath();
    if (cachePath) {
      try {
        if (fs.existsSync(cachePath)) {
          const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Record<
            string,
            PersistedIconCacheEntry
          >;
          for (const [k, v] of Object.entries(raw)) {
            if (
              v &&
              typeof v.mtimeMs === "number" &&
              typeof v.dataUrl === "string" &&
              v.dataUrl.startsWith("data:image/png;base64,")
            ) {
              map.set(k, v);
            }
          }
        }
      } catch {
        // Ignore corrupted icon cache.
      }
    }
    this.iconMemoryCache = map;
    return map;
  }

  private saveIconCacheMap(map: Map<string, PersistedIconCacheEntry>): void {
    const cachePath = this.resolveIconCacheFilePath();
    if (!cachePath) return;
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const plain: Record<string, PersistedIconCacheEntry> = {};
      for (const [k, v] of map.entries()) {
        plain[k] = v;
      }
      fs.writeFileSync(cachePath, JSON.stringify(plain), { mode: 0o600 });
    } catch {
      // Non-fatal cache write failure.
    }
  }

  private async populateMacIcons(
    installed: readonly ResolvedTargetInternal[],
    forceRefresh: boolean,
  ): Promise<void> {
    if (this.platform !== "darwin") return;
    const cache = this.getIconCacheMap();
    const missingBundles: Array<{ bundlePath: string; mtimeMs: number }> = [];

    for (const item of installed) {
      const bundlePath = item.info.executablePath;
      if (!bundlePath || !bundlePath.endsWith(".app")) continue;
      // Skip synthetic test directories that are not real macOS `.app` bundles.
      const plistPath = path.join(bundlePath, "Contents", "Info.plist");
      try {
        if (!fs.existsSync(plistPath)) continue;
        const stat = fs.statSync(bundlePath);
        const mtimeMs = Math.floor(stat.mtimeMs);
        const existing = cache.get(bundlePath);
        if (!forceRefresh && existing && existing.mtimeMs === mtimeMs) {
          continue;
        }
        missingBundles.push({ bundlePath, mtimeMs });
      } catch {
        // Ignore inaccessible bundle.
      }
    }

    if (missingBundles.length === 0) return;

    const extracted = await extractMacBundleIconsJxa(
      missingBundles.map((b) => b.bundlePath),
    );
    let mutated = false;
    for (const { bundlePath, mtimeMs } of missingBundles) {
      const dataUrl = extracted[bundlePath];
      if (dataUrl) {
        cache.set(bundlePath, { mtimeMs, dataUrl });
        mutated = true;
      }
    }
    if (mutated) {
      this.saveIconCacheMap(cache);
    }
  }

  private resolveDefaultAppId(
    installed: readonly ResolvedTargetInternal[],
    configuredAppId: string | undefined,
  ): string {
    if (
      configuredAppId &&
      installed.some((item) => item.info.id === configuredAppId)
    ) {
      return configuredAppId;
    }
    const firstEditor = installed.find((item) => item.info.category === "editor");
    if (firstEditor) return firstEditor.info.id;
    const firstFileManager = installed.find(
      (item) => item.info.category === "file-manager",
    );
    if (firstFileManager) return firstFileManager.info.id;
    const firstTerminal = installed.find(
      (item) => item.info.category === "terminal",
    );
    if (firstTerminal) return firstTerminal.info.id;
    return installed[0]?.info.id ?? (this.platform === "darwin" ? "finder" : "files");
  }

  setDefaultAppId(appId: string | null): {
    readonly configuredAppId?: string;
    readonly defaultAppId: string;
  } {
    const normalized =
      appId === null || appId.trim() === "" ? undefined : normalizeOpenInAppId(appId);
    if (appId !== null && appId.trim() !== "" && !normalized) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        `Invalid external application ID "${appId}"`,
        { appId },
      );
    }

    const installed = this.discoverInstalled();
    if (normalized && !installed.some((item) => item.info.id === normalized)) {
      throw new AppError(
        "OPEN_APP_NOT_AVAILABLE",
        -32602,
        `Application "${normalized}" is not installed on this machine`,
        {
          appId: normalized,
          available: installed.map((i) => i.info.id),
        },
      );
    }

    this.getConfigStore().update((cur) => ({
      ...cur,
      openIn: normalized ? { defaultApp: normalized } : undefined,
    }));

    const defaultAppId = this.resolveDefaultAppId(installed, normalized);
    return {
      ...(normalized ? { configuredAppId: normalized } : {}),
      defaultAppId,
    };
  }

  async openPath(input: {
    readonly path: string;
    readonly appId?: string;
    readonly line?: number;
    readonly reveal?: boolean;
    readonly setDefault?: boolean;
  }): Promise<OpenInExecuteResult> {
    const rawPath = input.path.trim();
    if (
      !rawPath ||
      rawPath.startsWith("-") ||
      Array.from(rawPath).some((ch) => ch.charCodeAt(0) < 32)
    ) {
      throw new AppError("INVALID_PATH", -32602, "Invalid target path", {
        path: input.path,
      });
    }

    const resolvedPath = path.resolve(expandHomePath(rawPath));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedPath);
    } catch {
      throw new AppError(
        "PATH_NOT_FOUND",
        -32004,
        `Target path does not exist: ${resolvedPath}`,
        { path: resolvedPath },
      );
    }

    let installed = this.discoverInstalled();
    const configuredAppId = this.getConfiguredDefaultAppId();
    const requestedId = input.appId?.trim()
      ? normalizeOpenInAppId(input.appId)
      : undefined;
    if (input.appId?.trim() && !requestedId) {
      throw new AppError(
        "INVALID_OPEN_APP",
        -32602,
        `Invalid application ID "${input.appId}"`,
        { appId: input.appId },
      );
    }

    const effectiveAppId =
      requestedId ?? this.resolveDefaultAppId(installed, configuredAppId);
    let target = installed.find((item) => item.info.id === effectiveAppId);
    if (!target) {
      // Refresh discovery once in case the user just installed the application.
      installed = this.discoverInstalled(true);
      target = installed.find((item) => item.info.id === effectiveAppId);
    }
    if (!target) {
      throw new AppError(
        "OPEN_APP_NOT_AVAILABLE",
        -32004,
        `Application "${effectiveAppId}" is not installed or unavailable`,
        {
          appId: effectiveAppId,
          available: installed.map((item) => item.info.id),
        },
      );
    }

    const launchSpec = this.buildLaunchCommand(target, {
      resolvedPath,
      isDirectory: stat.isDirectory(),
      line: input.line,
      reveal: input.reveal === true,
    });

    try {
      await this.executeLaunch(launchSpec);
    } catch (err) {
      throw new AppError(
        "OPEN_LAUNCH_FAILED",
        -32000,
        `Failed to open "${resolvedPath}" in ${target.info.label}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { path: resolvedPath, appId: target.info.id },
      );
    }

    if (input.setDefault && requestedId) {
      this.getConfigStore().update((cur) => ({
        ...cur,
        openIn: { defaultApp: target!.info.id },
      }));
    }

    return {
      ok: true,
      path: resolvedPath,
      appId: target.info.id,
      label: target.info.label,
    };
  }

  async openTerminalCommand(input: {
    readonly cwd: string;
    readonly command: string;
    readonly appId?: string;
  }): Promise<OpenInExecuteResult & { readonly command: string }> {
    const rawCwd = input.cwd.trim();
    const command = input.command.trim();
    if (!command) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Shell command cannot be empty",
      );
    }
    if (
      !rawCwd ||
      rawCwd.startsWith("-") ||
      Array.from(rawCwd).some((ch) => ch.charCodeAt(0) < 32)
    ) {
      throw new AppError("INVALID_PATH", -32602, "Invalid working directory", {
        path: input.cwd,
      });
    }

    const resolvedPath = path.resolve(expandHomePath(rawCwd));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedPath);
    } catch {
      throw new AppError(
        "PATH_NOT_FOUND",
        -32004,
        `Working directory does not exist: ${resolvedPath}`,
        { path: resolvedPath },
      );
    }
    const effectiveDir = stat.isDirectory()
      ? resolvedPath
      : path.dirname(resolvedPath);

    let installed = this.discoverInstalled();
    const requestedId = input.appId?.trim()
      ? normalizeOpenInAppId(input.appId)
      : undefined;
    if (input.appId?.trim() && !requestedId) {
      throw new AppError(
        "INVALID_OPEN_APP",
        -32602,
        `Invalid application ID "${input.appId}"`,
        { appId: input.appId },
      );
    }

    const configuredAppId = this.getConfiguredDefaultAppId();
    const findTerminalTarget = (
      list: readonly ResolvedTargetInternal[],
    ): ResolvedTargetInternal | undefined => {
      if (requestedId) {
        return list.find(
          (item) =>
            item.info.id === requestedId && item.info.category === "terminal",
        );
      }
      if (configuredAppId) {
        const configuredTerminal = list.find(
          (item) =>
            item.info.id === configuredAppId &&
            item.info.category === "terminal",
        );
        if (configuredTerminal) return configuredTerminal;
      }
      return list.find((item) => item.info.category === "terminal");
    };

    let target = findTerminalTarget(installed);
    if (!target) {
      installed = this.discoverInstalled(true);
      target = findTerminalTarget(installed);
    }
    if (!target) {
      throw new AppError(
        "OPEN_APP_NOT_AVAILABLE",
        -32004,
        requestedId
          ? `Terminal application "${requestedId}" is not installed or unavailable`
          : "No supported terminal application is available on this machine",
        {
          ...(requestedId ? { appId: requestedId } : {}),
          available: installed
            .filter((i) => i.info.category === "terminal")
            .map((i) => i.info.id),
        },
      );
    }

    const launchSpec = this.buildTerminalCommandLaunch(
      target,
      effectiveDir,
      command,
    );

    try {
      await this.executeLaunch(launchSpec);
    } catch (err) {
      throw new AppError(
        "OPEN_LAUNCH_FAILED",
        -32000,
        `Failed to run command in ${target.info.label}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { path: effectiveDir, appId: target.info.id },
      );
    }

    return {
      ok: true,
      path: effectiveDir,
      appId: target.info.id,
      label: target.info.label,
      command,
    };
  }

  private writePosixTerminalLauncherScript(
    effectiveDir: string,
    command: string,
  ): string {
    const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    let runDir = os.tmpdir();
    try {
      const cfgFile = this.getConfigStore().filePath;
      if (cfgFile) {
        runDir = path.join(path.dirname(cfgFile), "run");
      }
    } catch {
      // Fall back to os.tmpdir()
    }
    fs.mkdirSync(runDir, { recursive: true });
    const scriptPath = path.join(
      runDir,
      `mira-shell-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.command`,
    );
    const scriptBody = [
      "#!/bin/sh",
      'rm -f "$0"',
      `cd ${shellQuote(effectiveDir)} || exit 1`,
      `printf '\\033[1;32m$\\033[0m %s\\n' ${shellQuote(command)}`,
      'USER_SHELL="${SHELL:-/bin/zsh}"',
      `"$USER_SHELL" -ilc ${shellQuote(command)}`,
      'exec "$USER_SHELL" -l',
      "",
    ].join("\n");
    fs.writeFileSync(scriptPath, scriptBody, { mode: 0o700 });
    return scriptPath;
  }

  private macBundleAcceptsCommandFile(bundlePath: string, id: string): boolean {
    if (id === "terminal" || id === "iterm2" || id === "ghostty") {
      return true;
    }
    try {
      const plistPath = path.join(bundlePath, "Contents", "Info.plist");
      if (fs.existsSync(plistPath)) {
        const raw = fs.readFileSync(plistPath, "utf8");
        return raw.includes("<string>command</string>");
      }
    } catch {
      // Ignore unreadable plist
    }
    return false;
  }

  private buildTerminalCommandLaunch(
    target: ResolvedTargetInternal,
    effectiveDir: string,
    command: string,
  ): LaunchCommandSpec {
    const { spec, info, resolvedKind } = target;

    if (this.platform === "win32") {
      const escapedDir = effectiveDir.replace(/'/g, "''");
      const psScript = `Set-Location -LiteralPath '${escapedDir}'; Write-Host '$ ' -NoNewline -ForegroundColor Green; Write-Host '${command.replace(/'/g, "''")}'; ${command}`;
      if (spec.id === "terminal" && info.executablePath) {
        return {
          bin: info.executablePath,
          args: ["-d", effectiveDir, "powershell", "-NoExit", "-Command", psScript],
          waitForLauncher: false,
        };
      }
      return {
        bin: "cmd.exe",
        args: ["/c", "start", "powershell", "-NoExit", "-Command", psScript],
        waitForLauncher: false,
      };
    }

    const scriptPath = this.writePosixTerminalLauncherScript(
      effectiveDir,
      command,
    );

    if (this.platform === "darwin" && resolvedKind === "mac-bundle") {
      const bundlePath = info.executablePath!;
      if (spec.macLaunchStyle === "wezterm") {
        return {
          bin: "open",
          args: [
            "-na",
            bundlePath,
            "--args",
            "start",
            "--cwd",
            effectiveDir,
            "--",
            "/bin/sh",
            scriptPath,
          ],
          waitForLauncher: true,
        };
      }
      if (spec.macLaunchStyle === "alacritty") {
        return {
          bin: "open",
          args: [
            "-na",
            bundlePath,
            "--args",
            "--working-directory",
            effectiveDir,
            "-e",
            "/bin/sh",
            scriptPath,
          ],
          waitForLauncher: true,
        };
      }
      if (spec.macLaunchStyle === "kitty") {
        return {
          bin: "open",
          args: [
            "-na",
            bundlePath,
            "--args",
            "--directory",
            effectiveDir,
            "/bin/sh",
            scriptPath,
          ],
          waitForLauncher: true,
        };
      }
      if (this.macBundleAcceptsCommandFile(bundlePath, spec.id)) {
        return {
          bin: "open",
          args: ["-a", bundlePath, scriptPath],
          waitForLauncher: true,
        };
      }
      // Fallback to macOS built-in Terminal.app when a non-.command GUI terminal is configured
      return {
        bin: "open",
        args: ["-a", "Terminal", scriptPath],
        waitForLauncher: true,
      };
    }

    const cliBin = info.executablePath ?? spec.cliBins?.[0] ?? spec.id;
    if (spec.id === "ghostty") {
      return {
        bin: cliBin,
        args: [`--working-directory=${effectiveDir}`, "-e", "/bin/sh", scriptPath],
        waitForLauncher: false,
      };
    }
    if (spec.id === "wezterm") {
      return {
        bin: cliBin,
        args: ["start", "--cwd", effectiveDir, "--", "/bin/sh", scriptPath],
        waitForLauncher: false,
      };
    }
    if (spec.id === "alacritty") {
      return {
        bin: cliBin,
        args: ["--working-directory", effectiveDir, "-e", "/bin/sh", scriptPath],
        waitForLauncher: false,
      };
    }
    if (spec.id === "kitty") {
      return {
        bin: cliBin,
        args: ["--directory", effectiveDir, "/bin/sh", scriptPath],
        waitForLauncher: false,
      };
    }
    return {
      bin: cliBin,
      args: ["-e", "/bin/sh", scriptPath],
      waitForLauncher: false,
    };
  }

  private buildLaunchCommand(
    target: ResolvedTargetInternal,
    opts: {
      readonly resolvedPath: string;
      readonly isDirectory: boolean;
      readonly line: number | undefined;
      readonly reveal: boolean;
    },
  ): LaunchCommandSpec {
    const { spec, info, resolvedKind } = target;
    const effectiveDir = opts.isDirectory
      ? opts.resolvedPath
      : path.dirname(opts.resolvedPath);
    const hasLine =
      !opts.isDirectory &&
      typeof opts.line === "number" &&
      Number.isInteger(opts.line) &&
      opts.line >= 1;

    if (this.platform === "darwin" && resolvedKind === "mac-bundle") {
      const bundlePath = info.executablePath!;

      if (spec.macLaunchStyle === "finder") {
        if (opts.reveal || !opts.isDirectory) {
          return {
            bin: "open",
            args: ["-R", opts.resolvedPath],
            waitForLauncher: true,
          };
        }
        return {
          bin: "open",
          args: ["-a", bundlePath, opts.resolvedPath],
          waitForLauncher: true,
        };
      }

      if (spec.category === "file-manager") {
        return {
          bin: "open",
          args: opts.reveal
            ? ["-R", opts.resolvedPath]
            : ["-a", bundlePath, opts.resolvedPath],
          waitForLauncher: true,
        };
      }

      if (spec.macLaunchStyle === "wezterm") {
        return {
          bin: "open",
          args: ["-na", bundlePath, "--args", "start", "--cwd", effectiveDir],
          waitForLauncher: true,
        };
      }
      if (spec.macLaunchStyle === "alacritty") {
        return {
          bin: "open",
          args: ["-na", bundlePath, "--args", "--working-directory", effectiveDir],
          waitForLauncher: true,
        };
      }
      if (spec.macLaunchStyle === "kitty") {
        return {
          bin: "open",
          args: ["-na", bundlePath, "--args", "--directory", effectiveDir],
          waitForLauncher: true,
        };
      }

      if (spec.category === "terminal" || spec.category === "git") {
        return {
          bin: "open",
          args: ["-a", bundlePath, effectiveDir],
          waitForLauncher: true,
        };
      }

      // Editor with file + line number: prefer bundled CLI when present so `:line` lands accurately.
      if (hasLine && spec.macBundleCliRelPath && spec.cliFileLineFlag) {
        const bundledCli = path.join(bundlePath, spec.macBundleCliRelPath);
        try {
          if (fs.statSync(bundledCli).isFile()) {
            return {
              bin: bundledCli,
              args: this.buildCliFileArgs(
                spec.cliFileLineFlag,
                opts.resolvedPath,
                opts.line!,
              ),
              waitForLauncher: false,
            };
          }
        } catch {
          // Fall back to `open -a` below.
        }
      }

      return {
        bin: "open",
        args: ["-a", bundlePath, opts.resolvedPath],
        waitForLauncher: true,
      };
    }

    if (this.platform === "darwin" && spec.id === "finder") {
      return {
        bin: "open",
        args:
          opts.reveal || !opts.isDirectory
            ? ["-R", opts.resolvedPath]
            : [opts.resolvedPath],
        waitForLauncher: true,
      };
    }

    if (this.platform === "win32") {
      if (spec.id === "explorer") {
        return {
          bin: "explorer",
          args:
            opts.reveal || !opts.isDirectory
              ? [`/select,${opts.resolvedPath}`]
              : [opts.resolvedPath],
          waitForLauncher: false,
        };
      }
      if (spec.id === "terminal") {
        if (info.executablePath) {
          return {
            bin: info.executablePath,
            args: ["-d", effectiveDir],
            waitForLauncher: false,
          };
        }
        return {
          bin: "cmd.exe",
          args: ["/c", "start", "powershell", "-NoExit", "-Command", `Set-Location -LiteralPath '${effectiveDir.replace(/'/g, "''")}'`],
          waitForLauncher: false,
        };
      }
    }

    const cliBin = info.executablePath ?? spec.cliBins?.[0] ?? spec.id;
    if (spec.id === "files") {
      return {
        bin: cliBin,
        args: [effectiveDir],
        waitForLauncher: false,
      };
    }
    if (spec.category === "terminal") {
      if (spec.id === "ghostty") {
        return {
          bin: cliBin,
          args: [`--working-directory=${effectiveDir}`],
          waitForLauncher: false,
        };
      }
      if (spec.id === "wezterm") {
        return {
          bin: cliBin,
          args: ["start", "--cwd", effectiveDir],
          waitForLauncher: false,
        };
      }
      if (spec.id === "alacritty") {
        return {
          bin: cliBin,
          args: ["--working-directory", effectiveDir],
          waitForLauncher: false,
        };
      }
      if (spec.id === "kitty") {
        return {
          bin: cliBin,
          args: ["--directory", effectiveDir],
          waitForLauncher: false,
        };
      }
      return {
        bin: cliBin,
        args: [effectiveDir],
        waitForLauncher: false,
      };
    }

    if (spec.category === "git") {
      return {
        bin: cliBin,
        args: [effectiveDir],
        waitForLauncher: false,
      };
    }

    if (hasLine && spec.cliFileLineFlag) {
      return {
        bin: cliBin,
        args: this.buildCliFileArgs(
          spec.cliFileLineFlag,
          opts.resolvedPath,
          opts.line!,
        ),
        waitForLauncher: false,
      };
    }

    return {
      bin: cliBin,
      args: [opts.resolvedPath],
      waitForLauncher: false,
    };
  }

  private buildCliFileArgs(
    mode: NonNullable<AppSpec["cliFileLineFlag"]>,
    filePath: string,
    line: number,
  ): readonly string[] {
    switch (mode) {
      case "goto-flag":
        return ["-g", `${filePath}:${line}`];
      case "colon-arg":
        return [`${filePath}:${line}`];
      case "plus-line":
        return [`+${line}`, filePath];
    }
  }
}
