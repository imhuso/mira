import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelInfo, ModelTier, ModelTierMap } from "@mira/model-api";
import type { PermissionMode, ThinkingLevel } from "@mira/runtime-api";
import {
  normalizeModelRedirectRule,
  parseModelRedirectTo,
  type StoredModelRedirectRule,
} from "./model-redirects.ts";
import type { CustomHardGateRule } from "./tool-permissions.ts";
import {
  DEFAULT_NOTIFICATION_LEVELS,
  NOTIFICATION_LEVELS,
  type BuiltinFontDescriptor,
  type BuiltinThemeDescriptor,
  type CodeFontPresetId,
  type BuiltinColorThemeId,
  type ColorThemeId,
  isSkinId,
  type KeybindingActionId,
  type KeybindingsMap,
  type NotificationEventType,
  type NotificationLevel,
  type NotificationsConfig,
  type ShortcutBindingView,
  type StatusLinePreset,
  type StatusUsageDisplayMode,
  type ThemeMode,
  type UiFontPresetId,
} from "@mira/ui-api";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  UNIFIED_NAMESPACE_ROOTS,
  type PrivacyConfig,
  type StorageConfig,
} from "./config/config-schema.ts";
import { isSecretRef } from "./secret-store.ts";
import { trimDashes } from "./trim-dashes.ts";

export const VALID_THEME_MODES: readonly ThemeMode[] = [
  "system",
  "dark",
  "light",
];

export function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === "system" || value === "dark" || value === "light";
}

export const VALID_COLOR_THEMES: readonly BuiltinColorThemeId[] = [
  "graphite",
  "mint",
  "sage",
  "paper",
  "amber",
  "nord",
  "tokyo",
  "catppuccin",
  "sakura",
];

export function isBuiltinColorTheme(value: unknown): value is BuiltinColorThemeId {
  return (VALID_COLOR_THEMES as readonly unknown[]).includes(value);
}

/** A skin counts as valid even while its plugin is off, so the choice survives. */
export function isValidColorTheme(value: unknown): value is ColorThemeId {
  return isBuiltinColorTheme(value) || isSkinId(value);
}

export const BUILTIN_COLOR_THEMES: readonly BuiltinThemeDescriptor[] = [
  {
    id: "graphite",
    name: "Graphite",
    description: "Neutral architectural ink & porcelain",
  },
  {
    id: "mint",
    name: "Celadon Mint",
    description: "Fresh spring celadon mist & jade leaf",
  },
  {
    id: "sage",
    name: "Matcha Bamboo",
    description: "Warm matcha tea leaf & bamboo moss",
  },
  {
    id: "paper",
    name: "Warm Paper",
    description: "Artisanal cream parchment & terracotta",
  },
  {
    id: "amber",
    name: "Golden Amber",
    description: "Sunlit honey oat & warm ochre",
  },
  {
    id: "nord",
    name: "Nord Frost",
    description: "Glacial fjord ice cyan & polar slate",
  },
  {
    id: "tokyo",
    name: "Tokyo Indigo",
    description: "Moonlight periwinkle & deep cobalt",
  },
  {
    id: "catppuccin",
    name: "Wisteria Mauve",
    description: "Dreamy pastel lavender & mocha plum",
  },
  {
    id: "sakura",
    name: "Sakura Mist",
    description: "Delicate dusty blossom & rosewood",
  },
];

export const DEFAULT_UI_FONT: UiFontPresetId = "system";
export const DEFAULT_CODE_FONT: CodeFontPresetId = "system";

export const VALID_UI_FONT_PRESETS: readonly UiFontPresetId[] = [
  "system",
  "pingfang",
  "inter",
  "rounded",
  "serif",
  "mono",
];

export const VALID_CODE_FONT_PRESETS: readonly CodeFontPresetId[] = [
  "system",
  "follow",
  "jetbrains-mono",
  "fira-code",
  "cascadia-code",
  "menlo",
];

export const BUILTIN_UI_FONTS: readonly BuiltinFontDescriptor<UiFontPresetId>[] =
  [
    {
      id: "system",
      name: "System Default",
      description: "Native system UI font with CJK fallback",
      stack:
        '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif',
    },
    {
      id: "pingfang",
      name: "PingFang SC",
      description: "Crisp Chinese & Latin geometric sans-serif",
      stack:
        '"PingFang SC", "Hiragino Sans GB", -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif',
    },
    {
      id: "inter",
      name: "Inter",
      description: "Modern screen-optimized interface sans-serif",
      stack:
        '"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif',
    },
    {
      id: "rounded",
      name: "Rounded",
      description: "Friendly rounded system sans-serif",
      stack:
        'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", "PingFang SC", -apple-system, sans-serif',
    },
    {
      id: "serif",
      name: "Serif",
      description: "Editorial reading serif with Songti CJK",
      stack:
        '"New York", "Songti SC", "Noto Serif SC", Georgia, "Times New Roman", serif',
    },
    {
      id: "mono",
      name: "Monospace",
      description: "Uniform terminal-inspired monospace interface",
      stack: "var(--font-mono)",
    },
  ];

export const BUILTIN_CODE_FONTS: readonly BuiltinFontDescriptor<CodeFontPresetId>[] =
  [
    {
      id: "system",
      name: "System Mono",
      description: "SF Mono / Geist Mono system default",
      stack:
        '"SF Mono", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    },
    {
      id: "follow",
      name: "Follow Interface Font",
      description: "Use the same font as the interface",
      stack: "var(--font-sans)",
    },
    {
      id: "jetbrains-mono",
      name: "JetBrains Mono",
      description: "Developer-focused monospace with tall x-height",
      stack:
        '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    },
    {
      id: "fira-code",
      name: "Fira Code",
      description: "Clean programming monospace",
      stack:
        '"Fira Code", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    },
    {
      id: "cascadia-code",
      name: "Cascadia Code",
      description: "Smooth modern terminal monospace",
      stack:
        '"Cascadia Code", "Cascadia Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    },
    {
      id: "menlo",
      name: "Menlo",
      description: "Classic macOS developer monospace",
      stack:
        'Menlo, Monaco, "SF Mono", ui-monospace, SFMono-Regular, Consolas, monospace',
    },
  ];

const UNSAFE_FONT_CHARS_RE = /[;{}\r\n\0<>]/;
const MAX_FONT_PREF_LEN = 200;

export function normalizeUiFontPreference(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_FONT_PREF_LEN ||
    UNSAFE_FONT_CHARS_RE.test(trimmed)
  ) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if ((VALID_UI_FONT_PRESETS as readonly string[]).includes(lower)) {
    return lower;
  }
  return trimmed;
}

export function normalizeCodeFontPreference(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_FONT_PREF_LEN ||
    UNSAFE_FONT_CHARS_RE.test(trimmed)
  ) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if ((VALID_CODE_FONT_PRESETS as readonly string[]).includes(lower)) {
    return lower;
  }
  return trimmed;
}

export const VALID_PERMISSION_MODES: readonly PermissionMode[] = [
  "review",
  "default",
  "auto",
  "turbo",
];

export function isValidPermissionMode(value: unknown): value is PermissionMode {
  return (
    value === "review" ||
    value === "default" ||
    value === "auto" ||
    value === "turbo"
  );
}

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function isValidThinkingLevel(value: unknown): value is ThinkingLevel {
  return (
    value === "none" ||
    value === "off" ||
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

/**
 * Normalizes a model's declared `reasoningLevels` to valid `ThinkingLevel` stops
 * in canonical order (`none` -> `max`). Returns `[]` when the model does not
 * expose reasoning effort levels.
 */
export function normalizeModelReasoningLevels(
  rawLevels?: readonly string[],
): readonly ThinkingLevel[] {
  if (!rawLevels || rawLevels.length === 0) {
    return [];
  }
  const seen = new Set<ThinkingLevel>();
  for (const raw of rawLevels) {
    const lvl = raw.trim().toLowerCase();
    if (isValidThinkingLevel(lvl)) {
      seen.add(lvl);
    }
  }
  return VALID_THINKING_LEVELS.filter((lvl) => seen.has(lvl));
}

/**
 * Resolves or clamps a desired `ThinkingLevel` against the exact stops opened
 * by a model:
 * - If the model opens `0` stops, returns `undefined` (model does not expose effort).
 * - If `desired` is directly opened (or aliases `"none"` <-> `"off"`), returns that stop.
 * - Otherwise clamps to the nearest opened stop in canonical order, or `"medium"` / first stop when `desired` is omitted.
 */
export function resolveThinkingLevelForModel(
  rawLevels: readonly string[] | undefined,
  desired?: ThinkingLevel,
): ThinkingLevel | undefined {
  const opened = normalizeModelReasoningLevels(rawLevels);
  if (opened.length === 0) {
    return undefined;
  }
  if (!desired) {
    return opened.includes("medium") ? "medium" : opened[0];
  }
  if (opened.includes(desired)) {
    return desired;
  }
  if (desired === "off" && opened.includes("none")) {
    return "none";
  }
  if (desired === "none" && opened.includes("off")) {
    return "off";
  }
  const desiredIdx = VALID_THINKING_LEVELS.indexOf(desired);
  let best = opened[0]!;
  let bestDist = Math.abs(VALID_THINKING_LEVELS.indexOf(best) - desiredIdx);
  for (let i = 1; i < opened.length; i++) {
    const candidate = opened[i]!;
    const dist = Math.abs(VALID_THINKING_LEVELS.indexOf(candidate) - desiredIdx);
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

export function resolveMiraHomeDir(): string {
  return process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
}

export function resolveMiraTmpDir(miraHomeDir?: string): string {
  return path.join(miraHomeDir?.trim() || resolveMiraHomeDir(), "tmp");
}

export function resolveDefaultWorktreeDir(): string {
  return path.join(resolveMiraHomeDir(), "worktrees");
}

export const DEFAULT_MIRA_HOME_DIR = resolveMiraHomeDir();

export const DEFAULT_WORKTREE_DIR = resolveDefaultWorktreeDir();

export function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function normalizeProjectConfigKey(rawPath: string): string {
  const expanded = expandHomePath(rawPath);
  return path.resolve(expanded);
}

export function resolveDefaultMiraConfigPath(): string {
  return (
    process.env.MIRA_CONFIG_PATH?.trim() ||
    path.join(resolveMiraHomeDir(), "config.yml")
  );
}

export function resolveDefaultMiraTrustPath(): string {
  return path.join(resolveMiraHomeDir(), "trust.yml");
}

export const DEFAULT_MIRA_CONFIG_PATH = resolveDefaultMiraConfigPath();

export const DEFAULT_MIRA_TRUST_PATH = resolveDefaultMiraTrustPath();

export function projectConfigPath(cwd: string): string {
  return path.join(cwd, ".mira", "config.yml");
}

/**
 * Legacy in-repository local override file (`<cwd>/.mira/config.local.yml`).
 * Kept as a read-only compatibility fallback; all new `local` scope writes go
 * to `externalProjectConfigPath` under `~/.mira/projects/<id>/config.yml` so
 * workspace `git status` stays completely clean and worktrees share overrides.
 */
export function legacyProjectLocalConfigPath(cwd: string): string {
  return path.join(cwd, ".mira", "config.local.yml");
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Infers the effective `.mira` home directory from a global `config.yml` path
 * (used so isolated temp config paths in tests never touch `~/.mira`).
 */
export function inferMiraHomeDir(globalConfigPath?: string): string {
  const miraHome = resolveMiraHomeDir();
  if (!globalConfigPath) {
    return miraHome;
  }
  const resolved = path.resolve(globalConfigPath);
  if (resolved === path.resolve(resolveDefaultMiraConfigPath())) {
    return miraHome;
  }
  return path.dirname(resolved);
}

const CANONICAL_PROJECT_ROOT_CACHE_TTL_MS = 30_000;
const CANONICAL_PROJECT_ROOT_CACHE_MAX = 512;
const canonicalProjectRootCache = new Map<
  string,
  { readonly root: string; readonly at: number }
>();

/**
 * Resolves the canonical main repository root for `cwd`, collapsing linked Git
 * worktrees back to their main repository root so all worktrees of the same
 * repository share out-of-repo project configuration.
 */
export function resolveCanonicalProjectRoot(cwd: string): string {
  const start = path.resolve(expandHomePath(cwd));
  const now = Date.now();
  const cached = canonicalProjectRootCache.get(start);
  if (cached && now - cached.at < CANONICAL_PROJECT_ROOT_CACHE_TTL_MS) {
    return cached.root;
  }
  const result = resolveCanonicalProjectRootUncached(start);
  if (canonicalProjectRootCache.size >= CANONICAL_PROJECT_ROOT_CACHE_MAX) {
    const oldest = canonicalProjectRootCache.keys().next().value;
    if (oldest !== undefined) canonicalProjectRootCache.delete(oldest);
  }
  canonicalProjectRootCache.set(start, { root: result, at: now });
  return result;
}

function resolveCanonicalProjectRootUncached(start: string): string {
  let cursor = start;
  while (true) {
    const dotGit = path.join(cursor, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) {
        return safeRealpath(cursor);
      }
      if (stat.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(raw);
        if (match?.[1]) {
          const gitDir = path.resolve(cursor, match[1].trim());
          const commonDirFile = path.join(gitDir, "commondir");
          let commonGitDir = gitDir;
          if (fs.existsSync(commonDirFile)) {
            const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
            if (relCommon) {
              commonGitDir = path.resolve(gitDir, relCommon);
            }
          } else if (path.basename(path.dirname(gitDir)) === "worktrees") {
            commonGitDir = path.dirname(path.dirname(gitDir));
          }
          if (path.basename(commonGitDir) === ".git") {
            return safeRealpath(path.dirname(commonGitDir));
          }
        }
        return safeRealpath(cursor);
      }
    } catch {
      // Not a git root at this level
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return safeRealpath(start);
}

/**
 * If `cwd` is inside a linked Git worktree (either the worktree root or a
 * subdirectory of it), returns the canonical path of its main repository root.
 * Returns `undefined` for plain directories, normal/main repository checkouts
 * (including their subdirectories), and Git submodules (which point into
 * `.git/modules/...` and have no `commondir` file).
 *
 * Reads disk directly with no TTL cache so freshly created or deleted worktrees
 * are reflected immediately.
 */
export function resolveLinkedWorktreeMainRepoRoot(cwd: string): string | undefined {
  const start = path.resolve(expandHomePath(cwd));
  let cursor = start;
  while (true) {
    const dotGit = path.join(cursor, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) {
        // Normal/main checkout (or a subdirectory of one) — not a linked worktree.
        return undefined;
      }
      if (stat.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(raw);
        if (!match?.[1]) {
          return undefined;
        }
        const gitDir = path.resolve(cursor, match[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        if (!fs.existsSync(commonDirFile)) {
          // Submodules and `--separate-git-dir` clones have no `commondir` file.
          return undefined;
        }
        const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
        if (!relCommon) {
          return undefined;
        }
        const commonGitDir = path.resolve(gitDir, relCommon);
        if (path.basename(commonGitDir) === ".git") {
          return safeRealpath(path.dirname(commonGitDir));
        }
        return undefined;
      }
    } catch {
      // Not a git root at this level
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return undefined;
}

/**
 * Resolves the owning project directory for a session at `cwd`:
 * - Inside a linked Git worktree -> the main repository root.
 * - Otherwise -> `cwd` itself (normal repo subdirectories and Git submodules stay themselves).
 */
export function resolveSessionProjectRoot(cwd: string): string {
  return resolveLinkedWorktreeMainRepoRoot(cwd) ?? path.resolve(expandHomePath(cwd));
}

export function computeProjectStorageId(cwd: string): string {
  const canonical = resolveCanonicalProjectRoot(cwd);
  const rawBase = path.basename(canonical) || "project";
  const slug =
    trimDashes(rawBase.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")).slice(0, 32) ||
    "project";
  const digest = crypto
    .createHash("sha256")
    .update(canonical)
    .digest("hex")
    .slice(0, 10);
  return `${slug}-${digest}`;
}

export function externalProjectDir(
  cwd: string,
  miraHomeDir = DEFAULT_MIRA_HOME_DIR,
): string {
  return path.join(miraHomeDir, "projects", computeProjectStorageId(cwd));
}

export function externalProjectConfigPath(
  cwd: string,
  miraHomeDir = DEFAULT_MIRA_HOME_DIR,
): string {
  return path.join(externalProjectDir(cwd, miraHomeDir), "config.yml");
}

export function externalProjectAgentsDir(
  cwd: string,
  miraHomeDir = DEFAULT_MIRA_HOME_DIR,
): string {
  return path.join(externalProjectDir(cwd, miraHomeDir), "agents");
}

export function externalProjectSkillsDir(
  cwd: string,
  miraHomeDir = DEFAULT_MIRA_HOME_DIR,
): string {
  return path.join(externalProjectDir(cwd, miraHomeDir), "skills");
}

export function externalProjectTeamProfilePath(
  cwd: string,
  miraHomeDir = DEFAULT_MIRA_HOME_DIR,
): string {
  return path.join(externalProjectDir(cwd, miraHomeDir), "team", "profile.md");
}

export function globalTeamProfilePath(
  miraHomeDir = DEFAULT_MIRA_HOME_DIR,
): string {
  return path.join(miraHomeDir, "team", "profile.md");
}

export function projectTeamProfilePath(cwd: string): string {
  return path.join(cwd, ".mira", "team", "profile.md");
}

/**
 * Default local project configuration path (stored outside the repository under
 * `<miraHomeDir>/projects/<projectId>/config.yml`).
 */
export function projectLocalConfigPath(
  cwd: string,
  miraHomeDir = DEFAULT_MIRA_HOME_DIR,
): string {
  return externalProjectConfigPath(cwd, miraHomeDir);
}

export function globalSkillsDir(miraHomeDir = DEFAULT_MIRA_HOME_DIR): string {
  return path.join(miraHomeDir, "skills");
}

export function projectSkillsDir(cwd: string): string {
  return path.join(cwd, ".mira", "skills");
}

export interface StoredMcpServerConfig {
  readonly transport: "stdio" | "http";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly enabled?: boolean;
}

export interface StoredMcpConfig {
  readonly servers?: Readonly<Record<string, StoredMcpServerConfig>>;
  readonly disabled?: readonly string[];
  readonly enabled?: readonly string[];
  readonly disabledTools?: Readonly<Record<string, readonly string[]>>;
  readonly enabledTools?: Readonly<Record<string, readonly string[]>>;
}

export interface StoredSkillsConfig {
  readonly disabled?: readonly string[];
  readonly enabled?: readonly string[];
}

export interface StoredRulesConfig {
  readonly dirs?: readonly string[];
}

export type MemoryScoping = "per-project" | "global";

/** Values of the options a memory provider declares; Core does not interpret them. */
export type StoredMemoryProviderOptions = Readonly<Record<string, string>>;

export interface StoredMemoryConfig {
  readonly provider?: string;
  readonly inject?: boolean;
  readonly scoping?: MemoryScoping;
  readonly retainEveryNTurns?: number;
  readonly recallTimeoutMs?: number;
  readonly injectMaxChars?: number;
  /** Provider options, keyed by provider id. */
  readonly [providerId: string]:
    | StoredMemoryProviderOptions
    | string
    | number
    | boolean
    | undefined;
}

export function memoryProviderOptions(
  memory: StoredMemoryConfig | undefined,
  providerId: string,
): StoredMemoryProviderOptions | undefined {
  if (!memory || !Object.hasOwn(memory, providerId)) return undefined;
  const value = memory[providerId];
  return typeof value === "object" ? value : undefined;
}

/** `memory` keys that are Core settings; every other key is a provider id. */
const MEMORY_CORE_KEYS: ReadonlySet<string> = new Set([
  "provider",
  "inject",
  "injectEnabled",
  "scoping",
  "retainEveryNTurns",
  "recallTimeoutMs",
  "injectMaxChars",
]);

const UNSAFE_MEMORY_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface StoredCustomProviderConfig {
  readonly id: string;
  readonly label?: string;
  readonly api: string;
  readonly baseUrl: string;
  /** Must be a secret://<id> reference; plaintext keys are forbidden. */
  readonly key?: string;
  readonly enabled?: boolean;
  readonly models?: readonly ModelInfo[];
}

export interface StoredModelsConfig {
  readonly providers?: readonly StoredCustomProviderConfig[];
  readonly tiers?: ModelTierMap;
  readonly default?: ModelTier | string;
  readonly addedProviders?: readonly string[];
  readonly disabledProviders?: readonly string[];
  /** Model refs (`provider/model`) disabled individually while their provider stays enabled. */
  readonly disabledModels?: readonly string[];
  readonly recentModels?: readonly string[];
  readonly reasoningLevels?: Readonly<Record<string, ThinkingLevel>>;
  /**
   * User's preferred model for new chats as a `provider/id` ref.
   * Distinct from `tiers.default`; this is the picker's remembered choice.
   */
  readonly defaultModel?: string;
  /** Starred model refs pinned in the model picker. */
  readonly stars?: readonly string[];
  /** Cross-provider model route redirect rules. */
  readonly redirects?: readonly StoredModelRedirectRule[];
}

export interface StoredProjectConfig {
  readonly worktreeDir?: string;
  readonly strictMainCheckout?: boolean;
  readonly defaultUseWorktree?: boolean;
  /** Last worktree choice made for a new chat in this project; new chats start from it. */
  readonly newSessionWorktree?: boolean;
}

/**
 * User-arranged top bar. Both lists are ordered opaque control ids owned by the UI;
 * a control in neither list keeps the UI's default place.
 */
export interface StoredTopbarConfig {
  readonly bar: readonly string[];
  readonly menu: readonly string[];
}

/**
 * Strict form for writes: `undefined` when the value is not `{ bar?, menu? }` with string
 * lists. Ids are trimmed and kept once, the bar winning over the menu.
 */
export function normalizeTopbarConfig(raw: unknown): StoredTopbarConfig | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some((k) => k !== "bar" && k !== "menu")) return undefined;
  const seen = new Set<string>();
  const list = (entries: unknown): string[] | undefined => {
    if (entries === undefined) return [];
    if (!Array.isArray(entries)) return undefined;
    const out: string[] = [];
    for (const entry of entries) {
      if (typeof entry !== "string" || !entry.trim()) return undefined;
      const id = entry.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  };
  const bar = list(value.bar);
  const menu = list(value.menu);
  return bar && menu ? { bar, menu } : undefined;
}

export interface StoredStatusLineConfig {
  readonly enabled?: boolean;
  readonly preset?: StatusLinePreset;
  readonly hidden?: readonly string[];
  readonly leftOrder?: readonly string[];
  readonly centerOrder?: readonly string[];
  readonly rightOrder?: readonly string[];
  readonly usageDisplay?: StatusUsageDisplayMode;
}

export const DEFAULT_POWER_KEEP_RUNNING = true;
export const DEFAULT_POWER_PREVENT_SLEEP = false;
export const DEFAULT_POWER_GRACE_SECONDS = 300;
export const MIN_POWER_GRACE_SECONDS = 0;
export const MAX_POWER_GRACE_SECONDS = 3600;
export const DEFAULT_POWER_MAX_HOLD_MINUTES = 480;
export const MIN_POWER_MAX_HOLD_MINUTES = 10;
export const MAX_POWER_MAX_HOLD_MINUTES = 1440;

export interface StoredPowerConfig {
  readonly keepRunning?: boolean;
  readonly preventSleep?: boolean;
  readonly graceSeconds?: number;
  readonly maxHoldMinutes?: number;
}

export const DEFAULT_AUTOSTART_ENABLED = false;
export const DEFAULT_AUTOSTART_MINIMIZED = true;

export interface StoredAutostartConfig {
  readonly enabled?: boolean;
  readonly minimized?: boolean;
}

export const DEFAULT_PERF_ENABLED = false;
export const DEFAULT_PERF_INTERVAL_MS = 1500;
export const MIN_PERF_INTERVAL_MS = 500;
export const MAX_PERF_INTERVAL_MS = 10000;

export interface StoredPerfConfig {
  readonly enabled?: boolean;
  readonly intervalMs?: number;
}

export interface StoredAutomationConfig {
  readonly paused?: boolean;
}

export interface StoredAutomationBudgetWeights {
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export interface AutomationBudgetWeights {
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export const DEFAULT_AUTOMATION_BUDGET_WEIGHTS: AutomationBudgetWeights = {
  cacheRead: 0.1,
  cacheWrite: 1.25,
};

export function resolveAutomationBudgetWeights(
  raw?: StoredAutomationBudgetWeights | null,
): AutomationBudgetWeights {
  const cacheRead =
    typeof raw?.cacheRead === "number" &&
    Number.isFinite(raw.cacheRead) &&
    raw.cacheRead >= 0
      ? raw.cacheRead
      : DEFAULT_AUTOMATION_BUDGET_WEIGHTS.cacheRead;
  const cacheWrite =
    typeof raw?.cacheWrite === "number" &&
    Number.isFinite(raw.cacheWrite) &&
    raw.cacheWrite >= 0
      ? raw.cacheWrite
      : DEFAULT_AUTOMATION_BUDGET_WEIGHTS.cacheWrite;
  return { cacheRead, cacheWrite };
}

export interface StoredAutomationsConfig {
  readonly maxTokensPerDay?: number;
  readonly budgetWeights?: StoredAutomationBudgetWeights;
}

export interface StoredToolsConfig {
  readonly disabled?: readonly string[];
  readonly bash?: Readonly<Record<string, unknown>>;
  readonly edit?: Readonly<Record<string, unknown>>;
  readonly lsp?: Readonly<Record<string, unknown>>;
  readonly webSearch?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export const DEFAULT_COMPACTION_ENABLED = true;
export const DEFAULT_COMPACTION_THRESHOLD_PERCENT = 60;
export const MIN_COMPACTION_THRESHOLD_PERCENT = 50;
export const MAX_COMPACTION_THRESHOLD_PERCENT = 95;
export const DEFAULT_COMPACTION_KEEP_RECENT_TOKENS = 20_000;
export const MIN_COMPACTION_KEEP_RECENT_TOKENS = 4_000;
export const MAX_COMPACTION_KEEP_RECENT_TOKENS = 100_000;

export type CompactionMethod = "remote" | "handoff" | "shake" | "soft";
export const VALID_COMPACTION_METHODS: readonly CompactionMethod[] = [
  "remote",
  "handoff",
  "shake",
  "soft",
];
export const DEFAULT_COMPACTION_METHOD_ORDER: readonly CompactionMethod[] = [
  "shake",
  "remote",
  "handoff",
  "soft",
];
export const DEFAULT_SHAKE_MIN_RESULT_CHARS = 4000;
export const DEFAULT_SHAKE_KEEP_RECENT_TURNS = 2;

export type SmartShakeMode = "off" | "record" | "enabled";
export const VALID_SMART_SHAKE_MODES: readonly SmartShakeMode[] = [
  "off",
  "record",
  "enabled",
];
export const DEFAULT_SMART_SHAKE_MODE: SmartShakeMode = "record";

export function isValidSmartShakeMode(value: unknown): value is SmartShakeMode {
  return value === "off" || value === "record" || value === "enabled";
}

export function isValidCompactionMethod(value: unknown): value is CompactionMethod {
  return (
    value === "remote" ||
    value === "handoff" ||
    value === "shake" ||
    value === "soft"
  );
}

export interface StoredCompactionShakeConfig {
  readonly minResultChars?: number;
  readonly keepRecentTurns?: number;
}

export interface ResolvedCompactionShakeConfig {
  readonly minResultChars: number;
  readonly keepRecentTurns: number;
}

export interface StoredCompactionSmartShakeConfig {
  readonly mode?: SmartShakeMode;
}

export interface ResolvedCompactionSmartShakeConfig {
  readonly mode: SmartShakeMode;
}

export interface StoredCompactionConfig {
  readonly enabled?: boolean;
  readonly thresholdPercent?: number;
  readonly keepRecentTokens?: number;
  readonly methodOrder?: readonly CompactionMethod[];
  readonly shake?: StoredCompactionShakeConfig;
  readonly smartShake?: StoredCompactionSmartShakeConfig;
}

export interface ResolvedCompactionConfig {
  readonly enabled: boolean;
  readonly thresholdPercent: number;
  readonly keepRecentTokens: number;
  readonly methodOrder: readonly CompactionMethod[];
  readonly shake: ResolvedCompactionShakeConfig;
  readonly smartShake: ResolvedCompactionSmartShakeConfig;
}

export function resolveCompactionConfig(
  config: MiraConfig,
): ResolvedCompactionConfig {
  const raw = config.compaction;
  const methodOrder =
    Array.isArray(raw?.methodOrder) && raw.methodOrder.length > 0
      ? raw.methodOrder.filter(isValidCompactionMethod)
      : [...DEFAULT_COMPACTION_METHOD_ORDER];
  return {
    enabled:
      typeof raw?.enabled === "boolean"
        ? raw.enabled
        : DEFAULT_COMPACTION_ENABLED,
    thresholdPercent:
      typeof raw?.thresholdPercent === "number" &&
      Number.isInteger(raw.thresholdPercent) &&
      raw.thresholdPercent >= MIN_COMPACTION_THRESHOLD_PERCENT &&
      raw.thresholdPercent <= MAX_COMPACTION_THRESHOLD_PERCENT
        ? raw.thresholdPercent
        : DEFAULT_COMPACTION_THRESHOLD_PERCENT,
    keepRecentTokens:
      typeof raw?.keepRecentTokens === "number" &&
      Number.isInteger(raw.keepRecentTokens) &&
      raw.keepRecentTokens >= MIN_COMPACTION_KEEP_RECENT_TOKENS &&
      raw.keepRecentTokens <= MAX_COMPACTION_KEEP_RECENT_TOKENS
        ? raw.keepRecentTokens
        : DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
    methodOrder:
      methodOrder.length > 0 ? methodOrder : [...DEFAULT_COMPACTION_METHOD_ORDER],
    shake: {
      minResultChars:
        typeof raw?.shake?.minResultChars === "number" &&
        Number.isInteger(raw.shake.minResultChars) &&
        raw.shake.minResultChars >= 100
          ? raw.shake.minResultChars
          : DEFAULT_SHAKE_MIN_RESULT_CHARS,
      keepRecentTurns:
        typeof raw?.shake?.keepRecentTurns === "number" &&
        Number.isInteger(raw.shake.keepRecentTurns) &&
        raw.shake.keepRecentTurns >= 0
          ? raw.shake.keepRecentTurns
          : DEFAULT_SHAKE_KEEP_RECENT_TURNS,
    },
    smartShake: {
      mode: isValidSmartShakeMode(raw?.smartShake?.mode)
        ? raw.smartShake.mode
        : DEFAULT_SMART_SHAKE_MODE,
    },
  };
}

export type PromptCacheRetentionValue = "short" | "long";

export const VALID_PROMPT_CACHE_RETENTIONS: readonly PromptCacheRetentionValue[] = [
  "short",
  "long",
];

export const DEFAULT_PROMPT_CACHE_RETENTION: PromptCacheRetentionValue = "short";
export const DEFAULT_PROMPT_CACHE_WARMING = true;
export const DEFAULT_PROMPT_CACHE_IDLE_MAX_MINUTES = 10;
export const MAX_PROMPT_CACHE_IDLE_MAX_MINUTES = 60;

export function isValidPromptCacheIdleMaxMinutes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_PROMPT_CACHE_IDLE_MAX_MINUTES
  );
}

export function normalizePromptCacheRetention(
  value: unknown,
): PromptCacheRetentionValue | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "short" || normalized === "5m") return "short";
  if (normalized === "long" || normalized === "1h") return "long";
  return undefined;
}

export interface StoredPromptCacheConfig {
  readonly retention?: PromptCacheRetentionValue;
  readonly warming?: boolean;
  readonly idleMaxMinutes?: number;
}

export interface ResolvedPromptCacheConfig {
  readonly retention: PromptCacheRetentionValue;
  readonly warming: boolean;
  readonly idleMaxMinutes: number;
}

export function resolvePromptCacheConfig(
  config: MiraConfig,
): ResolvedPromptCacheConfig {
  const raw = config.promptCache;
  const retention =
    normalizePromptCacheRetention(raw?.retention) ??
    DEFAULT_PROMPT_CACHE_RETENTION;
  const warming =
    typeof raw?.warming === "boolean"
      ? raw.warming
      : DEFAULT_PROMPT_CACHE_WARMING;
  const idleMaxMinutes = isValidPromptCacheIdleMaxMinutes(raw?.idleMaxMinutes)
    ? raw.idleMaxMinutes
    : DEFAULT_PROMPT_CACHE_IDLE_MAX_MINUTES;
  return { retention, warming, idleMaxMinutes };
}

export const DEFAULT_SESSION_OUTCOME_ENABLED = true;
export const DEFAULT_SESSION_STALL_MINUTES = 10;
export const DEFAULT_SESSION_AUTO_RESUME = true;
export const DEFAULT_SESSION_CONTINUE_SHORTCUT = ".";

export interface StoredSessionOutcomeConfig {
  readonly enabled?: boolean;
}

export interface StoredSessionConfig {
  readonly outcome?: StoredSessionOutcomeConfig;
  readonly stallMinutes?: number;
  readonly autoResume?: boolean;
  readonly continueShortcut?: string;
}

export interface ResolvedSessionExperienceConfig {
  readonly outcome: { readonly enabled: boolean };
  readonly stallMinutes: number;
  readonly autoResume: boolean;
  readonly continueShortcut: string;
}

export function resolveSessionExperienceConfig(
  config: MiraConfig,
): ResolvedSessionExperienceConfig {
  const raw = config.session;
  return {
    outcome: {
      enabled:
        typeof raw?.outcome?.enabled === "boolean"
          ? raw.outcome.enabled
          : DEFAULT_SESSION_OUTCOME_ENABLED,
    },
    stallMinutes:
      typeof raw?.stallMinutes === "number" &&
      Number.isFinite(raw.stallMinutes) &&
      raw.stallMinutes > 0
        ? raw.stallMinutes
        : DEFAULT_SESSION_STALL_MINUTES,
    autoResume:
      typeof raw?.autoResume === "boolean"
        ? raw.autoResume
        : DEFAULT_SESSION_AUTO_RESUME,
    continueShortcut:
      typeof raw?.continueShortcut === "string"
        ? raw.continueShortcut
        : DEFAULT_SESSION_CONTINUE_SHORTCUT,
  };
}

export const NOTIFICATION_EVENT_TYPES: readonly NotificationEventType[] = [
  "needsInput",
  "done",
  "error",
  "stalled",
  "teamAlert",
];

export const DEFAULT_NOTIFICATIONS_MERGE_WINDOW_SEC = 30;

export interface StoredNotificationsConfig {
  readonly enabled?: boolean;
  readonly desktop?: boolean;
  readonly events?: Readonly<Partial<Record<NotificationEventType, boolean>>>;
  readonly suppressWhenFocused?: boolean;
  readonly mergeWindowSec?: number;
  readonly sound?: boolean;
  readonly channels?: readonly string[];
  readonly levels?: readonly NotificationLevel[];
}

const VALID_NOTIFICATION_LEVEL_SET = new Set<string>(NOTIFICATION_LEVELS);

export function normalizeNotificationLevels(
  raw: unknown,
): NotificationLevel[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: NotificationLevel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().toLowerCase();
    if (!VALID_NOTIFICATION_LEVEL_SET.has(trimmed) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed as NotificationLevel);
  }
  return out;
}

function isDefaultNotificationLevels(
  levels: readonly NotificationLevel[],
): boolean {
  if (levels.length !== DEFAULT_NOTIFICATION_LEVELS.length) return false;
  const set = new Set(levels);
  return DEFAULT_NOTIFICATION_LEVELS.every((l) => set.has(l));
}

export function resolveNotificationsConfig(
  config: MiraConfig,
): NotificationsConfig {
  const raw = config.notifications;
  const rawEvents = raw?.events;
  const rawChannels = Array.isArray(raw?.channels)
    ? Array.from(
        new Set(
          raw.channels
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
        ),
      )
    : [];
  const rawLevels =
    raw?.levels !== undefined
      ? (normalizeNotificationLevels(raw.levels) ?? [
          ...DEFAULT_NOTIFICATION_LEVELS,
        ])
      : [...DEFAULT_NOTIFICATION_LEVELS];
  return {
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : true,
    desktop: typeof raw?.desktop === "boolean" ? raw.desktop : true,
    events: {
      needsInput:
        typeof rawEvents?.needsInput === "boolean" ? rawEvents.needsInput : true,
      done: typeof rawEvents?.done === "boolean" ? rawEvents.done : true,
      error: typeof rawEvents?.error === "boolean" ? rawEvents.error : true,
      stalled: typeof rawEvents?.stalled === "boolean" ? rawEvents.stalled : true,
      teamAlert:
        typeof rawEvents?.teamAlert === "boolean" ? rawEvents.teamAlert : true,
    },
    suppressWhenFocused:
      typeof raw?.suppressWhenFocused === "boolean"
        ? raw.suppressWhenFocused
        : true,
    mergeWindowSec:
      typeof raw?.mergeWindowSec === "number" &&
      Number.isFinite(raw.mergeWindowSec) &&
      raw.mergeWindowSec >= 0
        ? raw.mergeWindowSec
        : DEFAULT_NOTIFICATIONS_MERGE_WINDOW_SEC,
    sound: typeof raw?.sound === "boolean" ? raw.sound : false,
    channels: rawChannels,
    levels: rawLevels,
  };
}

export const VALID_KEYBINDING_ACTIONS: readonly KeybindingActionId[] = [
  "newSession",
  "openFolder",
  "commandPalette",
  "shortcutsHelp",
  "sessionSwitcher",
  "recentSession",
  "historySearch",
  "toggleSidebar",
  "toggleInspector",
  "locateActiveSession",
  "agentHub",
  "openGithubIssues",
  "modelPicker",
  "cycleEffort",
  "cyclePermission",
  "openSettings",
  "quickStartWork",
  "archiveSession",
  "pinSession",
  "toggleStreamDetail",
  "quoteSelection",
];

export const DEFAULT_KEYBINDINGS: Readonly<Record<KeybindingActionId, string>> = {
  newSession: "Mod+N",
  openFolder: "Mod+O",
  commandPalette: "Mod+K",
  shortcutsHelp: "Mod+Shift+/",
  sessionSwitcher: "Mod+P",
  recentSession: "Mod+E",
  quoteSelection: "Mod+J",
  historySearch: "Mod+Shift+H",
  toggleSidebar: "Mod+S",
  toggleInspector: "Mod+\\",
  locateActiveSession: "Mod+G",
  agentHub: "Alt+A",
  openGithubIssues: "Mod+Shift+G",
  modelPicker: "Mod+/",
  cycleEffort: "Shift+Tab",
  cyclePermission: "Mod+Shift+P",
  openSettings: "Mod+,",
  quickStartWork: "Mod+Enter",
  archiveSession: "Mod+Shift+D",
  pinSession: "Alt+Mod+P",
  toggleStreamDetail: "Mod+Shift+E",
};

export function isValidKeybindingAction(
  value: unknown,
): value is KeybindingActionId {
  return (
    typeof value === "string" &&
    (VALID_KEYBINDING_ACTIONS as readonly string[]).includes(value)
  );
}

export function normalizeKeybindingChord(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const tokens = trimmed
    .replace(/⌘/g, "Mod+")
    .replace(/⌃/g, "Ctrl+")
    .replace(/⇧/g, "Shift+")
    .replace(/⌥/g, "Alt+")
    .replace(/↩/g, "Enter")
    .split("+")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return undefined;

  let hasMod = false;
  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let mainKey = "";

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === "mod" || low === "cmd" || low === "command" || low === "meta") {
      hasMod = true;
    } else if (low === "ctrl" || low === "control") {
      hasCtrl = true;
    } else if (low === "alt" || low === "opt" || low === "option") {
      hasAlt = true;
    } else if (low === "shift") {
      hasShift = true;
    } else {
      if (mainKey) return undefined;
      if (low === "enter" || low === "return") {
        mainKey = "Enter";
      } else if (low === "esc" || low === "escape") {
        mainKey = "Escape";
      } else if (low === "tab") {
        mainKey = "Tab";
      } else if (low === "space") {
        mainKey = "Space";
      } else if (low === "backslash") {
        mainKey = "\\";
      } else if (low === "slash" || tok === "?") {
        mainKey = "/";
      } else if (low === "comma") {
        mainKey = ",";
      } else if (tok.length === 1) {
        mainKey = tok.toUpperCase();
      } else if (/^f\d{1,2}$/i.test(tok)) {
        mainKey = tok.toUpperCase();
      } else {
        mainKey = tok;
      }
    }
  }

  const allowShiftOnly = hasShift && mainKey === "Tab";
  if (!mainKey || (!hasMod && !hasCtrl && !hasAlt && !allowShiftOnly)) {
    return undefined;
  }

  const out: string[] = [];
  if (hasMod) out.push("Mod");
  if (hasCtrl) out.push("Ctrl");
  if (hasAlt) out.push("Alt");
  if (hasShift) out.push("Shift");
  out.push(mainKey);
  return out.join("+");
}

/** Defaults added after users had already bound keys: they never take a chord in use. */
const YIELDING_DEFAULTS: readonly KeybindingActionId[] = ["recentSession", "quoteSelection"];

/**
 * Whether storing `chord` for `action` says nothing: it is the default, and no
 * other stored binding holds it. A contested default has to be stored, or it
 * would give way to the other one.
 */
export function isRedundantBinding(
  stored: Readonly<Record<string, unknown>>,
  action: KeybindingActionId,
  chord: string,
): boolean {
  return (
    chord === DEFAULT_KEYBINDINGS[action] &&
    !VALID_KEYBINDING_ACTIONS.some(
      (other) => other !== action && normalizeKeybindingChord(stored[other]) === chord,
    )
  );
}

export function resolveKeybindings(
  config: MiraConfig,
): Readonly<Record<KeybindingActionId, string>> {
  const out = { ...DEFAULT_KEYBINDINGS };
  const stored = config.keybindings;
  if (stored) {
    for (const action of VALID_KEYBINDING_ACTIONS) {
      const normalized = normalizeKeybindingChord(stored[action]);
      if (normalized) {
        out[action] = normalized;
      }
    }
    for (const action of YIELDING_DEFAULTS) {
      if (normalizeKeybindingChord(stored[action])) continue;
      const taken = VALID_KEYBINDING_ACTIONS.some(
        (other) => other !== action && out[other] === out[action],
      );
      if (taken) out[action] = "";
    }
  }
  return out;
}

export function resolveShortcutBindings(
  config: MiraConfig,
): readonly ShortcutBindingView[] {
  const resolved = resolveKeybindings(config);
  return VALID_KEYBINDING_ACTIONS.map((action) => {
    const defaultBinding = DEFAULT_KEYBINDINGS[action];
    const binding = resolved[action];
    return {
      action,
      binding,
      defaultBinding,
      customized: binding !== defaultBinding,
    };
  });
}

export type LanguagePreference = "system" | "zh-CN" | "en";
/** Interface language when the user has not chosen one; mirrored by the desktop i18n bootstrap. */
export const DEFAULT_LANGUAGE: LanguagePreference = "en";
export type FontSizeScale = "compact" | "default" | "comfortable";
export type ProjectSortOrder = "manual" | "name" | "recent";

export const VALID_LANGUAGES: readonly LanguagePreference[] = [
  "system",
  "zh-CN",
  "en",
];
export const VALID_FONT_SIZES: readonly FontSizeScale[] = [
  "compact",
  "default",
  "comfortable",
];
export const VALID_PROJECT_SORT_ORDERS: readonly ProjectSortOrder[] = [
  "manual",
  "name",
  "recent",
];

export function isValidLanguagePreference(v: unknown): v is LanguagePreference {
  return typeof v === "string" && (VALID_LANGUAGES as readonly string[]).includes(v);
}

export function isValidFontSizeScale(v: unknown): v is FontSizeScale {
  return typeof v === "string" && (VALID_FONT_SIZES as readonly string[]).includes(v);
}

export function isValidProjectSortOrder(v: unknown): v is ProjectSortOrder {
  return (
    typeof v === "string" &&
    (VALID_PROJECT_SORT_ORDERS as readonly string[]).includes(v)
  );
}

export interface StoredWorktreeCleanupConfig {
  readonly onDispose?: boolean;
  readonly onArchive?: boolean;
  readonly archivedDays?: number;
  readonly deleteBranch?: boolean;
}

export interface StoredWorktreeConfig {
  readonly cleanup?: StoredWorktreeCleanupConfig;
}

export interface EffectiveWorktreeCleanupConfig {
  readonly onDispose: boolean;
  readonly onArchive: boolean;
  readonly archivedDays: number;
  readonly deleteBranch: boolean;
}

export const DEFAULT_WORKTREE_CLEANUP_ON_DISPOSE = true;
export const DEFAULT_WORKTREE_CLEANUP_ON_ARCHIVE = true;
export const DEFAULT_WORKTREE_CLEANUP_ARCHIVED_DAYS = 7;
export const DEFAULT_WORKTREE_CLEANUP_DELETE_BRANCH = true;
export const MAX_WORKTREE_CLEANUP_ARCHIVED_DAYS = 3650;

export function resolveWorktreeCleanupConfig(
  config?: MiraConfig,
): EffectiveWorktreeCleanupConfig {
  const raw = config?.worktree?.cleanup;
  return {
    onDispose:
      typeof raw?.onDispose === "boolean"
        ? raw.onDispose
        : DEFAULT_WORKTREE_CLEANUP_ON_DISPOSE,
    onArchive:
      typeof raw?.onArchive === "boolean"
        ? raw.onArchive
        : DEFAULT_WORKTREE_CLEANUP_ON_ARCHIVE,
    archivedDays:
      typeof raw?.archivedDays === "number" &&
      Number.isInteger(raw.archivedDays) &&
      raw.archivedDays >= 0 &&
      raw.archivedDays <= MAX_WORKTREE_CLEANUP_ARCHIVED_DAYS
        ? raw.archivedDays
        : DEFAULT_WORKTREE_CLEANUP_ARCHIVED_DAYS,
    deleteBranch:
      typeof raw?.deleteBranch === "boolean"
        ? raw.deleteBranch
        : DEFAULT_WORKTREE_CLEANUP_DELETE_BRANCH,
  };
}

export const DEFAULT_SECRETARY_WIDTH = 560;
export const MIN_SECRETARY_WIDTH = 380;
export const MAX_SECRETARY_WIDTH = 920;

export function normalizeSecretaryWidth(raw: unknown): number | undefined {
  let num: number;
  if (typeof raw === "number") {
    num = raw;
  } else if (typeof raw === "string" && raw.trim().length > 0) {
    num = Number(raw.trim());
  } else {
    return undefined;
  }
  if (!Number.isFinite(num)) return undefined;
  return Math.max(
    MIN_SECRETARY_WIDTH,
    Math.min(MAX_SECRETARY_WIDTH, Math.round(num)),
  );
}

/**
 * GitHub App identity (`githubApp`). `appId` is the numeric App ID or the App's
 * Client ID (both are accepted as the JWT issuer by GitHub). `installationId` is
 * absent between creating the App in-app and installing it. `slug` (the App's
 * URL name) and `callbackPort` (the loopback port its setup URL points at) are
 * known when the App was created through Mira.
 */
export interface StoredGithubAppConfig {
  readonly appId: string;
  readonly installationId?: number;
  readonly slug?: string;
  readonly callbackPort?: number;
}

/** Validates a raw `githubApp` value; `undefined` when unusable. Invalid optional fields are dropped. */
export function parseGithubAppConfig(raw: unknown): StoredGithubAppConfig | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const appId =
    typeof rec.appId === "number" && Number.isSafeInteger(rec.appId) && rec.appId > 0
      ? String(rec.appId)
      : typeof rec.appId === "string"
        ? rec.appId.trim()
        : "";
  if (!/^[A-Za-z0-9.]{1,64}$/.test(appId)) return undefined;
  const installationId =
    typeof rec.installationId === "string" && /^\d+$/.test(rec.installationId.trim())
      ? Number(rec.installationId.trim())
      : rec.installationId;
  const slug = typeof rec.slug === "string" ? rec.slug.trim() : "";
  const port = rec.callbackPort;
  return {
    appId,
    ...(typeof installationId === "number" &&
    Number.isSafeInteger(installationId) &&
    installationId > 0
      ? { installationId }
      : {}),
    ...(/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) ? { slug } : {}),
    ...(typeof port === "number" && Number.isSafeInteger(port) && port > 0 && port < 65536
      ? { callbackPort: port }
      : {}),
  };
}

export interface MiraConfig {
  readonly runtime?: string;
  readonly runtimePaths?: Readonly<Record<string, string>>;
  readonly theme?: ThemeMode;
  readonly colorTheme?: ColorThemeId;
  readonly language?: LanguagePreference;
  readonly fontSize?: FontSizeScale;
  readonly autoScroll?: boolean;
  readonly projectSortOrder?: ProjectSortOrder;
  readonly fontFamily?: string;
  readonly codeFontFamily?: string;
  readonly showTurnMetrics?: boolean;
  readonly compactStream?: boolean;
  readonly secretaryWidth?: number;
  readonly defaultCwd?: string;
  readonly systemPrompt?: string;
  readonly worktreeDir?: string;
  readonly defaultUseWorktree?: boolean;
  readonly worktree?: StoredWorktreeConfig;
  readonly permissionMode?: PermissionMode;
  readonly thinkingLevel?: ThinkingLevel;
  readonly projects?: Readonly<Record<string, StoredProjectConfig>>;
  readonly models?: StoredModelsConfig;
  readonly mcp?: StoredMcpConfig;
  readonly skills?: StoredSkillsConfig;
  readonly rules?: StoredRulesConfig;
  readonly memory?: StoredMemoryConfig;
  readonly statusLine?: StoredStatusLineConfig;
  readonly topbar?: StoredTopbarConfig;
  readonly power?: StoredPowerConfig;
  readonly autostart?: StoredAutostartConfig;
  readonly perf?: StoredPerfConfig;
  /** Terminal `mira` command shim. Only `autoInstall: false` is persisted. */
  readonly cli?: { readonly autoInstall?: boolean };
  /** Preferred external application opener (`openIn.defaultApp`). */
  readonly openIn?: { readonly defaultApp?: string };
  /**
   * GitHub App used for automation traffic (separate rate-limit bucket). The private
   * key lives in the system keychain, never here.
   */
  readonly githubApp?: StoredGithubAppConfig;
  readonly automation?: StoredAutomationConfig;
  readonly automations?: StoredAutomationsConfig;
  readonly compaction?: StoredCompactionConfig;
  readonly promptCache?: StoredPromptCacheConfig;
  readonly session?: StoredSessionConfig & Readonly<Record<string, unknown>>;
  readonly notifications?: StoredNotificationsConfig &
    Readonly<Record<string, unknown>>;
  readonly tools?: StoredToolsConfig;
  readonly inbox?: Readonly<Record<string, unknown>>;
  /** Outbound privacy masking. Global-only: repo config must not weaken it. */
  readonly privacy?: Partial<PrivacyConfig>;
  /** Automatic storage cleanup retention policy. Global-only: repo/child config must not loosen it. */
  readonly storage?: Partial<StorageConfig>;
  readonly agents?: Readonly<Record<string, unknown>>;
  readonly modelRoles?: Readonly<Record<string, unknown>>;
  readonly retry?: Readonly<Record<string, unknown>>;
  readonly modelRoleOrder?: readonly string[];
  readonly team?: Readonly<Record<string, unknown>>;
  readonly history?: Readonly<Record<string, unknown>>;
  readonly composer?: Readonly<Record<string, unknown>>;
  readonly commands?: Readonly<Record<string, unknown>>;
  readonly presence?: Readonly<Record<string, unknown>>;
  readonly updates?: Readonly<Record<string, unknown>>;
  readonly unattended?: Readonly<Record<string, unknown>>;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly keybindings?: KeybindingsMap & Readonly<Record<string, unknown>>;
  readonly compat?: Readonly<Record<string, unknown>>;
  readonly context?: Readonly<Record<string, unknown>>;
  readonly changeGate?: Readonly<Record<string, unknown>>;
  readonly remote?: Readonly<Record<string, unknown>>;
  readonly secretary?: Readonly<Record<string, unknown>>;
  readonly remoteControl?: Readonly<Record<string, unknown>>;
  /**
   * Custom hard-gate rules (global or per-project) that always trigger a `userOnly`
   * approval card requiring explicit human confirmation in Mira UI.
   */
  readonly hardGates?: readonly CustomHardGateRule[];
}

export function assertNoPlaintextKeys(config: MiraConfig): void {
  const providers = config.models?.providers ?? [];
  for (const p of providers) {
    if (p.key !== undefined && p.key !== "" && !isSecretRef(p.key)) {
      throw new Error(
        `Refusing to write plaintext API key for provider "${p.id}" to config.yml; use a secret://<id> reference`,
      );
    }
  }
}

function parseStringListField(
  raw: unknown,
  fieldLabel: string,
): readonly string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    console.warn(`[mira-config] ${fieldLabel} must be an array; ignoring`);
    return undefined;
  }
  const valid: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      valid.push(entry.trim());
    } else {
      console.warn(
        `[mira-config] Skipping invalid ${fieldLabel} entry: ${JSON.stringify(entry)}`,
      );
    }
  }
  return valid;
}

function parseStringRecordField(
  raw: unknown,
  fieldLabel: string,
): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    console.warn(`[mira-config] ${fieldLabel} must be a mapping; ignoring`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    } else {
      console.warn(
        `[mira-config] Skipping invalid value in ${fieldLabel}.${k}`,
      );
    }
  }
  return out;
}

function parseMcpSection(raw: unknown): StoredMcpConfig | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    console.warn("[mira-config] mcp must be a mapping; ignoring");
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  let servers: Record<string, StoredMcpServerConfig> | undefined;
  if (obj.servers !== undefined) {
    if (
      typeof obj.servers !== "object" ||
      obj.servers === null ||
      Array.isArray(obj.servers)
    ) {
      console.warn("[mira-config] mcp.servers must be a mapping; ignoring");
    } else {
      servers = {};
      for (const [name, item] of Object.entries(
        obj.servers as Record<string, unknown>,
      )) {
        const trimmedName = name.trim();
        if (
          !trimmedName ||
          typeof item !== "object" ||
          item === null ||
          Array.isArray(item)
        ) {
          console.warn(
            `[mira-config] Skipping invalid mcp.servers entry "${name}"`,
          );
          continue;
        }
        const entry = item as Record<string, unknown>;
        const inferredTransport =
          entry.transport === "stdio" || entry.transport === "http"
            ? entry.transport
            : typeof entry.url === "string" && entry.url.trim().length > 0
              ? "http"
              : typeof entry.command === "string" &&
                  entry.command.trim().length > 0
                ? "stdio"
                : null;
        if (!inferredTransport) {
          console.warn(
            `[mira-config] Skipping mcp.servers.${trimmedName}: missing valid transport ("stdio" | "http")`,
          );
          continue;
        }
        if (
          inferredTransport === "stdio" &&
          (typeof entry.command !== "string" || entry.command.trim().length === 0)
        ) {
          console.warn(
            `[mira-config] Skipping mcp.servers.${trimmedName}: stdio server requires non-empty "command"`,
          );
          continue;
        }
        if (
          inferredTransport === "http" &&
          (typeof entry.url !== "string" || entry.url.trim().length === 0)
        ) {
          console.warn(
            `[mira-config] Skipping mcp.servers.${trimmedName}: http server requires non-empty "url"`,
          );
          continue;
        }
        const args = parseStringListField(
          entry.args,
          `mcp.servers.${trimmedName}.args`,
        );
        const env = parseStringRecordField(
          entry.env,
          `mcp.servers.${trimmedName}.env`,
        );
        const headers = parseStringRecordField(
          entry.headers,
          `mcp.servers.${trimmedName}.headers`,
        );
        servers[trimmedName] = {
          transport: inferredTransport,
          ...(typeof entry.command === "string" && entry.command.trim().length > 0
            ? { command: entry.command.trim() }
            : {}),
          ...(args ? { args } : {}),
          ...(typeof entry.url === "string" && entry.url.trim().length > 0
            ? { url: entry.url.trim() }
            : {}),
          ...(env ? { env } : {}),
          ...(headers ? { headers } : {}),
          ...(typeof entry.cwd === "string" && entry.cwd.trim().length > 0
            ? { cwd: entry.cwd.trim() }
            : {}),
          ...(typeof entry.enabled === "boolean"
            ? { enabled: entry.enabled }
            : {}),
        };
      }
    }
  }
  const disabled = parseStringListField(obj.disabled, "mcp.disabled");
  const enabled = parseStringListField(obj.enabled, "mcp.enabled");
  const disabledTools = parseStringListRecordField(
    obj.disabledTools,
    "mcp.disabledTools",
  );
  const enabledTools = parseStringListRecordField(
    obj.enabledTools,
    "mcp.enabledTools",
  );
  return {
    ...(servers ? { servers } : {}),
    ...(disabled ? { disabled } : {}),
    ...(enabled ? { enabled } : {}),
    ...(disabledTools ? { disabledTools } : {}),
    ...(enabledTools ? { enabledTools } : {}),
  };
}

function parseStringListRecordField(
  raw: unknown,
  fieldLabel: string,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    console.warn(`[mira-config] ${fieldLabel} must be a mapping; ignoring`);
    return undefined;
  }
  const out: Record<string, readonly string[]> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    const list = parseStringListField(val, `${fieldLabel}.${trimmedKey}`);
    if (list && list.length > 0) {
      out[trimmedKey] = Array.from(new Set(list));
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseSkillsSection(raw: unknown): StoredSkillsConfig | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    console.warn("[mira-config] skills must be a mapping; ignoring");
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const disabled = parseStringListField(obj.disabled, "skills.disabled");
  const enabled = parseStringListField(obj.enabled, "skills.enabled");
  return {
    ...(disabled ? { disabled } : {}),
    ...(enabled ? { enabled } : {}),
  };
}

export function parseMiraConfig(raw: string): MiraConfig {
  if (!raw.trim()) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    console.warn("[mira-config] Failed to parse YAML config; falling back to empty config", err);
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const config: Record<string, unknown> = {
    ...(parsed as Record<string, unknown>),
  };

  if (config.defaultCwd !== undefined) {
    if (typeof config.defaultCwd !== "string" || !config.defaultCwd.trim()) {
      delete config.defaultCwd;
    } else {
      config.defaultCwd = config.defaultCwd.trim();
    }
  }

  if (config.systemPrompt !== undefined) {
    if (typeof config.systemPrompt !== "string" || !config.systemPrompt.trim()) {
      delete config.systemPrompt;
    } else {
      config.systemPrompt = config.systemPrompt.trim();
    }
  }

  if (config.worktreeDir !== undefined) {
    if (typeof config.worktreeDir !== "string" || !config.worktreeDir.trim()) {
      delete config.worktreeDir;
    } else {
      config.worktreeDir = config.worktreeDir.trim();
    }
  }

  if (config.projects !== undefined) {
    if (
      typeof config.projects !== "object" ||
      config.projects === null ||
      Array.isArray(config.projects)
    ) {
      delete config.projects;
    } else {
      const cleanedProjects: Record<string, StoredProjectConfig> = {};
      for (const [rawKey, val] of Object.entries(
        config.projects as Record<string, unknown>,
      )) {
        const key = rawKey.trim();
        if (
          !key ||
          typeof val !== "object" ||
          val === null ||
          Array.isArray(val)
        ) {
          continue;
        }
        const entry = val as Record<string, unknown>;
        const wtDir =
          typeof entry.worktreeDir === "string" && entry.worktreeDir.trim()
            ? entry.worktreeDir.trim()
            : undefined;
        const strictMainCheckout =
          typeof entry.strictMainCheckout === "boolean"
            ? entry.strictMainCheckout
            : undefined;
        const defaultUseWorktree =
          typeof entry.defaultUseWorktree === "boolean"
            ? entry.defaultUseWorktree
            : undefined;
        const newSessionWorktree =
          typeof entry.newSessionWorktree === "boolean"
            ? entry.newSessionWorktree
            : undefined;
        if (
          wtDir ||
          strictMainCheckout !== undefined ||
          defaultUseWorktree !== undefined ||
          newSessionWorktree !== undefined
        ) {
          cleanedProjects[normalizeProjectConfigKey(key)] = {
            ...(wtDir ? { worktreeDir: wtDir } : {}),
            ...(strictMainCheckout !== undefined ? { strictMainCheckout } : {}),
            ...(defaultUseWorktree !== undefined ? { defaultUseWorktree } : {}),
            ...(newSessionWorktree !== undefined ? { newSessionWorktree } : {}),
          };
        }
      }
      if (Object.keys(cleanedProjects).length > 0) {
        config.projects = cleanedProjects;
      } else {
        delete config.projects;
      }
    }
  }

  if (config.theme !== undefined) {
    if (!isValidThemeMode(config.theme)) {
      console.warn(
        `[mira-config] Invalid theme ${JSON.stringify(config.theme)}; ignoring`,
      );
      delete config.theme;
    }
  }

  if (config.colorTheme !== undefined) {
    if (!isValidColorTheme(config.colorTheme)) {
      console.warn(
        `[mira-config] Invalid colorTheme ${JSON.stringify(config.colorTheme)}; ignoring`,
      );
      delete config.colorTheme;
    }
  }

  if (config.language !== undefined && !isValidLanguagePreference(config.language)) {
    console.warn(
      `[mira-config] Invalid language ${JSON.stringify(config.language)}; ignoring`,
    );
    delete config.language;
  }

  if (config.fontSize !== undefined && !isValidFontSizeScale(config.fontSize)) {
    console.warn(
      `[mira-config] Invalid fontSize ${JSON.stringify(config.fontSize)}; ignoring`,
    );
    delete config.fontSize;
  }

  if (config.autoScroll !== undefined && typeof config.autoScroll !== "boolean") {
    console.warn(
      `[mira-config] Invalid autoScroll ${JSON.stringify(config.autoScroll)}; ignoring`,
    );
    delete config.autoScroll;
  }

  if (
    config.projectSortOrder !== undefined &&
    !isValidProjectSortOrder(config.projectSortOrder)
  ) {
    console.warn(
      `[mira-config] Invalid projectSortOrder ${JSON.stringify(config.projectSortOrder)}; ignoring`,
    );
    delete config.projectSortOrder;
  }

  if (config.fontFamily !== undefined) {
    const normalized = normalizeUiFontPreference(config.fontFamily);
    if (!normalized) {
      console.warn(
        `[mira-config] Invalid fontFamily ${JSON.stringify(config.fontFamily)}; ignoring`,
      );
      delete config.fontFamily;
    } else {
      config.fontFamily = normalized;
    }
  }

  if (config.codeFontFamily !== undefined) {
    const normalized = normalizeCodeFontPreference(config.codeFontFamily);
    if (!normalized) {
      console.warn(
        `[mira-config] Invalid codeFontFamily ${JSON.stringify(config.codeFontFamily)}; ignoring`,
      );
      delete config.codeFontFamily;
    } else {
      config.codeFontFamily = normalized;
    }
  }

  if (
    config.showTurnMetrics !== undefined &&
    typeof config.showTurnMetrics !== "boolean"
  ) {
    console.warn(
      `[mira-config] Invalid showTurnMetrics ${JSON.stringify(config.showTurnMetrics)}; ignoring`,
    );
    delete config.showTurnMetrics;
  }

  if (
    config.compactStream !== undefined &&
    typeof config.compactStream !== "boolean"
  ) {
    console.warn(
      `[mira-config] Invalid compactStream ${JSON.stringify(config.compactStream)}; ignoring`,
    );
    delete config.compactStream;
  }

  if (config.secretaryWidth !== undefined) {
    const normalized = normalizeSecretaryWidth(config.secretaryWidth);
    if (normalized === undefined) {
      console.warn(
        `[mira-config] Invalid secretaryWidth ${JSON.stringify(config.secretaryWidth)}; ignoring`,
      );
      delete config.secretaryWidth;
    } else {
      config.secretaryWidth = normalized;
    }
  }

  if (
    config.defaultUseWorktree !== undefined &&
    typeof config.defaultUseWorktree !== "boolean"
  ) {
    console.warn(
      `[mira-config] Invalid defaultUseWorktree ${JSON.stringify(config.defaultUseWorktree)}; ignoring`,
    );
    delete config.defaultUseWorktree;
  }

  if (config.permissionMode !== undefined) {
    if (!isValidPermissionMode(config.permissionMode)) {
      console.warn(
        `[mira-config] Invalid permissionMode ${JSON.stringify(config.permissionMode)}; ignoring`,
      );
      delete config.permissionMode;
    }
  }

  if (config.thinkingLevel !== undefined) {
    if (!isValidThinkingLevel(config.thinkingLevel)) {
      console.warn(
        `[mira-config] Invalid thinkingLevel ${JSON.stringify(config.thinkingLevel)}; ignoring`,
      );
      delete config.thinkingLevel;
    }
  }

  if (config.models !== undefined) {
    if (
      typeof config.models !== "object" ||
      config.models === null ||
      Array.isArray(config.models)
    ) {
      delete config.models;
    } else {
      const models = { ...(config.models as Record<string, unknown>) };
      if (models.addedProviders !== undefined) {
        const cleaned = parseStringListField(
          models.addedProviders,
          "models.addedProviders",
        );
        if (cleaned === undefined) {
          delete models.addedProviders;
        } else {
          models.addedProviders = cleaned;
        }
      }
      if (models.disabledProviders !== undefined) {
        const cleaned = parseStringListField(
          models.disabledProviders,
          "models.disabledProviders",
        );
        if (cleaned === undefined) {
          delete models.disabledProviders;
        } else {
          models.disabledProviders = cleaned;
        }
      }
      if (models.disabledModels !== undefined) {
        const cleaned = parseStringListField(
          models.disabledModels,
          "models.disabledModels",
        );
        if (cleaned === undefined) {
          delete models.disabledModels;
        } else {
          models.disabledModels = cleaned;
        }
      }
      if (models.reasoningLevels !== undefined) {
        const rawMap = parseStringRecordField(
          models.reasoningLevels,
          "models.reasoningLevels",
        );
        if (!rawMap) {
          delete models.reasoningLevels;
        } else {
          const cleanedLevels: Record<string, ThinkingLevel> = {};
          for (const [modelRef, lvl] of Object.entries(rawMap)) {
            const trimmedKey = modelRef.trim();
            const normalizedLvl = lvl.trim().toLowerCase();
            if (trimmedKey && isValidThinkingLevel(normalizedLvl)) {
              cleanedLevels[trimmedKey] = normalizedLvl;
            }
          }
          if (Object.keys(cleanedLevels).length > 0) {
            models.reasoningLevels = cleanedLevels;
          } else {
            delete models.reasoningLevels;
          }
        }
      }
      if (models.defaultModel !== undefined) {
        if (
          typeof models.defaultModel === "string" &&
          models.defaultModel.trim().length > 0
        ) {
          models.defaultModel = models.defaultModel.trim();
        } else {
          console.warn(
            "[mira-config] models.defaultModel must be a non-empty string; ignoring",
          );
          delete models.defaultModel;
        }
      }
      if (models.stars !== undefined) {
        const cleaned = parseStringListField(models.stars, "models.stars");
        if (cleaned === undefined || cleaned.length === 0) {
          delete models.stars;
        } else {
          models.stars = [...new Set(cleaned)];
        }
      }
      if (models.redirects !== undefined) {
        if (Array.isArray(models.redirects)) {
          const cleanedRedirects: StoredModelRedirectRule[] = [];
          const seenFrom = new Set<string>();
          for (const item of models.redirects) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const rec = item as Record<string, unknown>;
            const to = parseModelRedirectTo(rec.to);
            if (typeof rec.from !== "string" || to === undefined) continue;
            const normalized = normalizeModelRedirectRule({
              from: rec.from,
              to,
              ...(typeof rec.enabled === "boolean" ? { enabled: rec.enabled } : {}),
              ...(typeof rec.fallbackOnUnavailable === "boolean"
                ? { fallbackOnUnavailable: rec.fallbackOnUnavailable }
                : {}),
            });
            if (!normalized.from || normalized.to.length === 0) continue;
            if (seenFrom.has(normalized.from)) continue;
            seenFrom.add(normalized.from);
            cleanedRedirects.push(normalized);
          }
          if (cleanedRedirects.length > 0) {
            models.redirects = cleanedRedirects;
          } else {
            delete models.redirects;
          }
        } else {
          delete models.redirects;
        }
      }
      config.models = models;
    }
  }

  if ("mcp" in config) {
    const parsedMcp = parseMcpSection(config.mcp);
    if (parsedMcp) {
      config.mcp = parsedMcp;
    } else {
      delete config.mcp;
    }
  }

  if ("skills" in config) {
    const parsedSkills = parseSkillsSection(config.skills);
    if (parsedSkills) {
      config.skills = parsedSkills;
    } else {
      delete config.skills;
    }
  }

  if ("memory" in config) {
    const rawMemory = config.memory;
    if (
      typeof rawMemory === "object" &&
      rawMemory !== null &&
      !Array.isArray(rawMemory)
    ) {
      const rec = rawMemory as Record<string, unknown>;
      const cleaned: Record<string, unknown> = {};

      if (rec.provider !== undefined) {
        if (typeof rec.provider === "string" && rec.provider.trim().length > 0) {
          cleaned.provider = rec.provider.trim();
        } else {
          console.warn(
            `[mira-config] Invalid memory.provider ${JSON.stringify(rec.provider)}; ignoring`,
          );
        }
      }

      const rawInject =
        rec.inject !== undefined ? rec.inject : rec.injectEnabled;
      if (rawInject !== undefined) {
        if (typeof rawInject === "boolean") {
          cleaned.inject = rawInject;
        } else {
          console.warn(
            `[mira-config] Invalid memory.inject ${JSON.stringify(rawInject)}; ignoring`,
          );
        }
      }

      if (rec.scoping !== undefined) {
        if (rec.scoping === "per-project" || rec.scoping === "global") {
          cleaned.scoping = rec.scoping;
        } else {
          console.warn(
            `[mira-config] Invalid memory.scoping ${JSON.stringify(rec.scoping)}; ignoring`,
          );
        }
      }

      if (rec.retainEveryNTurns !== undefined) {
        if (
          typeof rec.retainEveryNTurns === "number" &&
          Number.isInteger(rec.retainEveryNTurns) &&
          rec.retainEveryNTurns >= 0
        ) {
          cleaned.retainEveryNTurns = rec.retainEveryNTurns;
        } else {
          console.warn(
            `[mira-config] Invalid memory.retainEveryNTurns ${JSON.stringify(rec.retainEveryNTurns)}; ignoring`,
          );
        }
      }

      if (rec.recallTimeoutMs !== undefined) {
        if (
          typeof rec.recallTimeoutMs === "number" &&
          Number.isInteger(rec.recallTimeoutMs) &&
          rec.recallTimeoutMs >= 500
        ) {
          cleaned.recallTimeoutMs = rec.recallTimeoutMs;
        } else {
          console.warn(
            `[mira-config] Invalid memory.recallTimeoutMs ${JSON.stringify(rec.recallTimeoutMs)}; ignoring`,
          );
        }
      }

      if (rec.injectMaxChars !== undefined) {
        if (
          typeof rec.injectMaxChars === "number" &&
          Number.isInteger(rec.injectMaxChars) &&
          rec.injectMaxChars >= 500
        ) {
          cleaned.injectMaxChars = rec.injectMaxChars;
        } else {
          console.warn(
            `[mira-config] Invalid memory.injectMaxChars ${JSON.stringify(rec.injectMaxChars)}; ignoring`,
          );
        }
      }

      for (const [providerId, rawOptions] of Object.entries(rec)) {
        if (
          MEMORY_CORE_KEYS.has(providerId) ||
          UNSAFE_MEMORY_KEYS.has(providerId)
        ) {
          continue;
        }
        if (
          typeof rawOptions !== "object" ||
          rawOptions === null ||
          Array.isArray(rawOptions)
        ) {
          console.warn(
            `[mira-config] memory.${providerId} must be a mapping; ignoring`,
          );
          continue;
        }
        const values: Record<string, string> = {};
        for (const [key, value] of Object.entries(rawOptions)) {
          if (UNSAFE_MEMORY_KEYS.has(key)) continue;
          if (typeof value === "string" && value.trim().length > 0) {
            values[key] = value.trim();
          } else {
            console.warn(
              `[mira-config] Invalid memory.${providerId}.${key} ${JSON.stringify(value)}; ignoring`,
            );
          }
        }
        if (Object.keys(values).length > 0) {
          cleaned[providerId] = values;
        }
      }

      if (Object.keys(cleaned).length > 0) {
        config.memory = cleaned;
      } else {
        delete config.memory;
      }
    } else {
      console.warn("[mira-config] memory must be a mapping; ignoring");
      delete config.memory;
    }
  }

  if (config.rules !== undefined) {
    if (
      typeof config.rules === "object" &&
      config.rules !== null &&
      !Array.isArray(config.rules)
    ) {
      const rec = config.rules as Record<string, unknown>;
      const dirs = parseStringListField(rec.dirs, "rules.dirs");
      if (dirs && dirs.length > 0) {
        const deduped = Array.from(
          new Set(dirs.map((d) => d.trim()).filter((d) => d.length > 0)),
        );
        if (deduped.length > 0) {
          config.rules = { dirs: deduped };
        } else {
          delete config.rules;
        }
      } else {
        delete config.rules;
      }
    } else {
      console.warn("[mira-config] rules must be a mapping; ignoring");
      delete config.rules;
    }
  }

  if (config.runtimePaths !== undefined) {
    const parsedPaths = parseStringRecordField(
      config.runtimePaths,
      "runtimePaths",
    );
    if (parsedPaths) {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsedPaths)) {
        const key = k.trim();
        const val = v.trim();
        if (key.length > 0 && val.length > 0) {
          cleaned[key] = val;
        }
      }
      if (Object.keys(cleaned).length > 0) {
        config.runtimePaths = cleaned;
      } else {
        delete config.runtimePaths;
      }
    } else {
      delete config.runtimePaths;
    }
  }

  if (config.topbar !== undefined) {
    const raw: unknown = config.topbar;
    delete config.topbar;
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const { bar, menu } = raw as Record<string, unknown>;
      const cleaned = normalizeTopbarConfig({
        bar: parseStringListField(bar, "topbar.bar"),
        menu: parseStringListField(menu, "topbar.menu"),
      });
      if (cleaned && cleaned.bar.length + cleaned.menu.length > 0) {
        config.topbar = cleaned;
      }
    } else {
      console.warn("[mira-config] topbar must be a mapping; ignoring");
    }
  }

  if (config.statusLine !== undefined) {
    if (
      typeof config.statusLine === "object" &&
      config.statusLine !== null &&
      !Array.isArray(config.statusLine)
    ) {
      const rawSl = config.statusLine as Record<string, unknown>;
      const cleaned: {
        enabled?: boolean;
        preset?: StatusLinePreset;
        hidden?: readonly string[];
        leftOrder?: readonly string[];
        centerOrder?: readonly string[];
        rightOrder?: readonly string[];
        usageDisplay?: StatusUsageDisplayMode;
      } = {};
      if (typeof rawSl.enabled === "boolean") {
        cleaned.enabled = rawSl.enabled;
      } else if (rawSl.enabled !== undefined) {
        console.warn("[mira-config] statusLine.enabled must be a boolean; ignoring");
      }
      if (
        rawSl.preset === "minimal" ||
        rawSl.preset === "default" ||
        rawSl.preset === "full" ||
        rawSl.preset === "custom"
      ) {
        cleaned.preset = rawSl.preset;
      } else if (rawSl.preset !== undefined) {
        console.warn("[mira-config] statusLine.preset is invalid; ignoring");
      }
      if (rawSl.hidden !== undefined) {
        const parsedHidden = parseStringListField(rawSl.hidden, "statusLine.hidden");
        if (parsedHidden && parsedHidden.length > 0) {
          cleaned.hidden = Array.from(new Set(parsedHidden));
        }
      }
      for (const orderKey of ["leftOrder", "centerOrder", "rightOrder"] as const) {
        if (rawSl[orderKey] !== undefined) {
          const parsedOrder = parseStringListField(
            rawSl[orderKey],
            `statusLine.${orderKey}`,
          );
          if (parsedOrder && parsedOrder.length > 0) {
            cleaned[orderKey] = Array.from(new Set(parsedOrder));
          }
        }
      }
      if (rawSl.usageDisplay === "used" || rawSl.usageDisplay === "remaining") {
        cleaned.usageDisplay = rawSl.usageDisplay;
      } else if (rawSl.usageDisplay !== undefined) {
        console.warn("[mira-config] statusLine.usageDisplay is invalid; ignoring");
      }
      if (Object.keys(cleaned).length > 0) {
        config.statusLine = cleaned;
      } else {
        delete config.statusLine;
      }
    } else {
      console.warn("[mira-config] statusLine must be a mapping; ignoring");
      delete config.statusLine;
    }
  }

  if (config.power !== undefined) {
    if (
      typeof config.power === "object" &&
      config.power !== null &&
      !Array.isArray(config.power)
    ) {
      const rawPower = config.power as Record<string, unknown>;
      const cleaned: {
        keepRunning?: boolean;
        preventSleep?: boolean;
        graceSeconds?: number;
        maxHoldMinutes?: number;
      } = {};

      if (rawPower.keepRunning !== undefined) {
        if (typeof rawPower.keepRunning === "boolean") {
          cleaned.keepRunning = rawPower.keepRunning;
        } else {
          console.warn(
            `[mira-config] Invalid power.keepRunning ${JSON.stringify(rawPower.keepRunning)}; ignoring`,
          );
        }
      }

      if (rawPower.preventSleep !== undefined) {
        if (typeof rawPower.preventSleep === "boolean") {
          cleaned.preventSleep = rawPower.preventSleep;
        } else {
          console.warn(
            `[mira-config] Invalid power.preventSleep ${JSON.stringify(rawPower.preventSleep)}; ignoring`,
          );
        }
      }

      if (rawPower.graceSeconds !== undefined) {
        if (
          typeof rawPower.graceSeconds === "number" &&
          Number.isInteger(rawPower.graceSeconds) &&
          rawPower.graceSeconds >= MIN_POWER_GRACE_SECONDS &&
          rawPower.graceSeconds <= MAX_POWER_GRACE_SECONDS
        ) {
          cleaned.graceSeconds = rawPower.graceSeconds;
        } else {
          console.warn(
            `[mira-config] Invalid power.graceSeconds ${JSON.stringify(rawPower.graceSeconds)}; expected integer ${MIN_POWER_GRACE_SECONDS}-${MAX_POWER_GRACE_SECONDS}, ignoring`,
          );
        }
      }

      if (rawPower.maxHoldMinutes !== undefined) {
        if (
          typeof rawPower.maxHoldMinutes === "number" &&
          Number.isInteger(rawPower.maxHoldMinutes) &&
          rawPower.maxHoldMinutes >= MIN_POWER_MAX_HOLD_MINUTES &&
          rawPower.maxHoldMinutes <= MAX_POWER_MAX_HOLD_MINUTES
        ) {
          cleaned.maxHoldMinutes = rawPower.maxHoldMinutes;
        } else {
          console.warn(
            `[mira-config] Invalid power.maxHoldMinutes ${JSON.stringify(rawPower.maxHoldMinutes)}; expected integer ${MIN_POWER_MAX_HOLD_MINUTES}-${MAX_POWER_MAX_HOLD_MINUTES}, ignoring`,
          );
        }
      }

      if (Object.keys(cleaned).length > 0) {
        config.power = cleaned;
      } else {
        delete config.power;
      }
    } else {
      console.warn("[mira-config] power must be a mapping; ignoring");
      delete config.power;
    }
  }

  if (config.autostart !== undefined) {
    if (
      typeof config.autostart === "object" &&
      config.autostart !== null &&
      !Array.isArray(config.autostart)
    ) {
      const rawAutostart = config.autostart as Record<string, unknown>;
      const cleaned: { enabled?: boolean; minimized?: boolean } = {};
      if (rawAutostart.enabled !== undefined) {
        if (typeof rawAutostart.enabled === "boolean") {
          cleaned.enabled = rawAutostart.enabled;
        } else {
          console.warn(
            `[mira-config] Invalid autostart.enabled ${JSON.stringify(rawAutostart.enabled)}; ignoring`,
          );
        }
      }
      if (rawAutostart.minimized !== undefined) {
        if (typeof rawAutostart.minimized === "boolean") {
          cleaned.minimized = rawAutostart.minimized;
        } else {
          console.warn(
            `[mira-config] Invalid autostart.minimized ${JSON.stringify(rawAutostart.minimized)}; ignoring`,
          );
        }
      }
      if (Object.keys(cleaned).length > 0) {
        config.autostart = cleaned;
      } else {
        delete config.autostart;
      }
    } else {
      console.warn("[mira-config] autostart must be a mapping; ignoring");
      delete config.autostart;
    }
  }

  if (config.cli !== undefined) {
    const rawCli = config.cli as unknown;
    if (
      typeof rawCli === "object" &&
      rawCli !== null &&
      !Array.isArray(rawCli) &&
      typeof (rawCli as Record<string, unknown>).autoInstall === "boolean"
    ) {
      config.cli = {
        autoInstall: (rawCli as Record<string, unknown>).autoInstall as boolean,
      };
    } else {
      console.warn("[mira-config] cli must be a mapping with boolean autoInstall; ignoring");
      delete config.cli;
    }
  }

  if (config.worktree !== undefined) {
    const rawWt = config.worktree as unknown;
    if (typeof rawWt === "object" && rawWt !== null && !Array.isArray(rawWt)) {
      const rec = rawWt as Record<string, unknown>;
      const cleanedWt: { cleanup?: StoredWorktreeCleanupConfig } = {};
      if (rec.cleanup !== undefined) {
        const rawCleanup = rec.cleanup;
        if (
          typeof rawCleanup === "object" &&
          rawCleanup !== null &&
          !Array.isArray(rawCleanup)
        ) {
          const c = rawCleanup as Record<string, unknown>;
          const cleanedCleanup: {
            onDispose?: boolean;
            onArchive?: boolean;
            archivedDays?: number;
            deleteBranch?: boolean;
          } = {};
          if (c.onDispose !== undefined) {
            if (typeof c.onDispose === "boolean") {
              cleanedCleanup.onDispose = c.onDispose;
            } else {
              console.warn(
                "[mira-config] worktree.cleanup.onDispose must be a boolean; ignoring",
              );
            }
          }
          if (c.onArchive !== undefined) {
            if (typeof c.onArchive === "boolean") {
              cleanedCleanup.onArchive = c.onArchive;
            } else {
              console.warn(
                "[mira-config] worktree.cleanup.onArchive must be a boolean; ignoring",
              );
            }
          }
          if (c.archivedDays !== undefined) {
            if (
              typeof c.archivedDays === "number" &&
              Number.isInteger(c.archivedDays) &&
              c.archivedDays >= 0 &&
              c.archivedDays <= MAX_WORKTREE_CLEANUP_ARCHIVED_DAYS
            ) {
              cleanedCleanup.archivedDays = c.archivedDays;
            } else {
              console.warn(
                `[mira-config] worktree.cleanup.archivedDays must be an integer between 0 and ${MAX_WORKTREE_CLEANUP_ARCHIVED_DAYS}; ignoring`,
              );
            }
          }
          if (c.deleteBranch !== undefined) {
            if (typeof c.deleteBranch === "boolean") {
              cleanedCleanup.deleteBranch = c.deleteBranch;
            } else {
              console.warn(
                "[mira-config] worktree.cleanup.deleteBranch must be a boolean; ignoring",
              );
            }
          }
          if (Object.keys(cleanedCleanup).length > 0) {
            cleanedWt.cleanup = cleanedCleanup;
          }
        } else {
          console.warn(
            "[mira-config] worktree.cleanup must be a mapping; ignoring",
          );
        }
      }
      if (Object.keys(cleanedWt).length > 0) {
        config.worktree = cleanedWt;
      } else {
        delete config.worktree;
      }
    } else {
      console.warn("[mira-config] worktree must be a mapping; ignoring");
      delete config.worktree;
    }
  }

  if (config.githubApp !== undefined) {
    const parsedApp = parseGithubAppConfig(config.githubApp);
    if (parsedApp) {
      config.githubApp = parsedApp;
    } else {
      console.warn(
        "[mira-config] githubApp must be a mapping with a valid appId; ignoring",
      );
      delete config.githubApp;
    }
  }

  if (config.openIn !== undefined) {
    const rawOpenIn = config.openIn as unknown;
    if (
      typeof rawOpenIn === "object" &&
      rawOpenIn !== null &&
      !Array.isArray(rawOpenIn)
    ) {
      const rec = rawOpenIn as Record<string, unknown>;
      const rawApp =
        typeof rec.defaultApp === "string" ? rec.defaultApp.trim().toLowerCase() : "";
      if (rawApp && rawApp.length <= 64 && /^[a-z0-9][a-z0-9._-]*$/.test(rawApp)) {
        config.openIn = { defaultApp: rawApp };
      } else {
        delete config.openIn;
      }
    } else {
      console.warn("[mira-config] openIn must be a mapping; ignoring");
      delete config.openIn;
    }
  }
  if (config.perf !== undefined) {
    const rawPerf = config.perf as unknown;
    if (
      typeof rawPerf === "object" &&
      rawPerf !== null &&
      !Array.isArray(rawPerf)
    ) {
      const rec = rawPerf as Record<string, unknown>;
      const cleaned: { enabled?: boolean; intervalMs?: number } = {};
      if (rec.enabled !== undefined) {
        if (typeof rec.enabled === "boolean") {
          cleaned.enabled = rec.enabled;
        } else {
          console.warn("[mira-config] perf.enabled must be a boolean; ignoring");
        }
      }
      if (rec.intervalMs !== undefined) {
        if (
          typeof rec.intervalMs === "number" &&
          Number.isInteger(rec.intervalMs) &&
          rec.intervalMs >= MIN_PERF_INTERVAL_MS &&
          rec.intervalMs <= MAX_PERF_INTERVAL_MS
        ) {
          cleaned.intervalMs = rec.intervalMs;
        } else {
          console.warn(
            `[mira-config] perf.intervalMs must be an integer between ${MIN_PERF_INTERVAL_MS} and ${MAX_PERF_INTERVAL_MS}; ignoring`,
          );
        }
      }
      if (Object.keys(cleaned).length > 0) {
        config.perf = cleaned;
      } else {
        delete config.perf;
      }
    } else {
      console.warn("[mira-config] perf must be a mapping; ignoring");
      delete config.perf;
    }
  }

  if (config.automation !== undefined) {
    if (
      typeof config.automation === "object" &&
      config.automation !== null &&
      !Array.isArray(config.automation)
    ) {
      const rawAuto = config.automation as Record<string, unknown>;
      const cleaned: { paused?: boolean } = {};
      if (rawAuto.paused !== undefined) {
        if (typeof rawAuto.paused === "boolean") {
          cleaned.paused = rawAuto.paused;
        } else {
          console.warn("[mira-config] automation.paused must be a boolean; ignoring");
        }
      }
      if (Object.keys(cleaned).length > 0) {
        config.automation = cleaned;
      } else {
        delete config.automation;
      }
    } else {
      console.warn("[mira-config] automation must be a mapping; ignoring");
      delete config.automation;
    }
  }

  if (config.automations !== undefined) {
    if (
      typeof config.automations === "object" &&
      config.automations !== null &&
      !Array.isArray(config.automations)
    ) {
      const rawAutos = config.automations as Record<string, unknown>;
      const cleaned: {
        maxTokensPerDay?: number;
        budgetWeights?: { cacheRead?: number; cacheWrite?: number };
      } = {};
      if (rawAutos.maxTokensPerDay !== undefined) {
        if (
          typeof rawAutos.maxTokensPerDay === "number" &&
          Number.isFinite(rawAutos.maxTokensPerDay) &&
          rawAutos.maxTokensPerDay >= 1
        ) {
          cleaned.maxTokensPerDay = Math.floor(rawAutos.maxTokensPerDay);
        } else {
          console.warn(
            "[mira-config] automations.maxTokensPerDay must be a positive number; ignoring",
          );
        }
      }
      if (rawAutos.budgetWeights !== undefined) {
        if (
          typeof rawAutos.budgetWeights === "object" &&
          rawAutos.budgetWeights !== null &&
          !Array.isArray(rawAutos.budgetWeights)
        ) {
          const rawWeights = rawAutos.budgetWeights as Record<string, unknown>;
          const cleanedWeights: { cacheRead?: number; cacheWrite?: number } = {};
          if (rawWeights.cacheRead !== undefined) {
            if (
              typeof rawWeights.cacheRead === "number" &&
              Number.isFinite(rawWeights.cacheRead) &&
              rawWeights.cacheRead >= 0
            ) {
              cleanedWeights.cacheRead = rawWeights.cacheRead;
            } else {
              console.warn(
                "[mira-config] automations.budgetWeights.cacheRead must be a non-negative finite number; falling back to default",
              );
            }
          }
          if (rawWeights.cacheWrite !== undefined) {
            if (
              typeof rawWeights.cacheWrite === "number" &&
              Number.isFinite(rawWeights.cacheWrite) &&
              rawWeights.cacheWrite >= 0
            ) {
              cleanedWeights.cacheWrite = rawWeights.cacheWrite;
            } else {
              console.warn(
                "[mira-config] automations.budgetWeights.cacheWrite must be a non-negative finite number; falling back to default",
              );
            }
          }
          if (Object.keys(cleanedWeights).length > 0) {
            cleaned.budgetWeights = cleanedWeights;
          }
        } else {
          console.warn(
            "[mira-config] automations.budgetWeights must be a mapping; falling back to defaults",
          );
        }
      }
      if (Object.keys(cleaned).length > 0) {
        config.automations = cleaned;
      } else {
        delete config.automations;
      }
    } else {
      console.warn("[mira-config] automations must be a mapping; ignoring");
      delete config.automations;
    }
  }

  if (config.compaction !== undefined) {
    if (
      typeof config.compaction === "object" &&
      config.compaction !== null &&
      !Array.isArray(config.compaction)
    ) {
      const rawComp = config.compaction as Record<string, unknown>;
      const cleaned: {
        enabled?: boolean;
        thresholdPercent?: number;
        keepRecentTokens?: number;
        methodOrder?: readonly CompactionMethod[];
        shake?: StoredCompactionShakeConfig;
        smartShake?: StoredCompactionSmartShakeConfig;
      } = {};

      if (rawComp.enabled !== undefined) {
        if (typeof rawComp.enabled === "boolean") {
          cleaned.enabled = rawComp.enabled;
        } else {
          console.warn(
            `[mira-config] Invalid compaction.enabled ${JSON.stringify(rawComp.enabled)}; ignoring`,
          );
        }
      }

      if (rawComp.thresholdPercent !== undefined) {
        if (
          typeof rawComp.thresholdPercent === "number" &&
          Number.isInteger(rawComp.thresholdPercent) &&
          rawComp.thresholdPercent >= MIN_COMPACTION_THRESHOLD_PERCENT &&
          rawComp.thresholdPercent <= MAX_COMPACTION_THRESHOLD_PERCENT
        ) {
          cleaned.thresholdPercent = rawComp.thresholdPercent;
        } else {
          console.warn(
            `[mira-config] Invalid compaction.thresholdPercent ${JSON.stringify(rawComp.thresholdPercent)}; expected integer ${MIN_COMPACTION_THRESHOLD_PERCENT}-${MAX_COMPACTION_THRESHOLD_PERCENT}, ignoring`,
          );
        }
      }

      if (rawComp.keepRecentTokens !== undefined) {
        if (
          typeof rawComp.keepRecentTokens === "number" &&
          Number.isInteger(rawComp.keepRecentTokens) &&
          rawComp.keepRecentTokens >= MIN_COMPACTION_KEEP_RECENT_TOKENS &&
          rawComp.keepRecentTokens <= MAX_COMPACTION_KEEP_RECENT_TOKENS
        ) {
          cleaned.keepRecentTokens = rawComp.keepRecentTokens;
        } else {
          console.warn(
            `[mira-config] Invalid compaction.keepRecentTokens ${JSON.stringify(rawComp.keepRecentTokens)}; expected integer ${MIN_COMPACTION_KEEP_RECENT_TOKENS}-${MAX_COMPACTION_KEEP_RECENT_TOKENS}, ignoring`,
          );
        }
      }

      if (rawComp.methodOrder !== undefined) {
        if (Array.isArray(rawComp.methodOrder)) {
          const validMethods = rawComp.methodOrder.filter(isValidCompactionMethod);
          if (validMethods.length > 0) {
            cleaned.methodOrder = Array.from(new Set(validMethods));
          }
        } else {
          console.warn(
            `[mira-config] Invalid compaction.methodOrder ${JSON.stringify(rawComp.methodOrder)}; ignoring`,
          );
        }
      }

      if (rawComp.shake !== undefined) {
        if (
          typeof rawComp.shake === "object" &&
          rawComp.shake !== null &&
          !Array.isArray(rawComp.shake)
        ) {
          const rawShake = rawComp.shake as Record<string, unknown>;
          const cleanedShake: {
            minResultChars?: number;
            keepRecentTurns?: number;
          } = {};
          if (
            typeof rawShake.minResultChars === "number" &&
            Number.isInteger(rawShake.minResultChars) &&
            rawShake.minResultChars >= 100
          ) {
            cleanedShake.minResultChars = rawShake.minResultChars;
          }
          if (
            typeof rawShake.keepRecentTurns === "number" &&
            Number.isInteger(rawShake.keepRecentTurns) &&
            rawShake.keepRecentTurns >= 0
          ) {
            cleanedShake.keepRecentTurns = rawShake.keepRecentTurns;
          }
          if (Object.keys(cleanedShake).length > 0) {
            cleaned.shake = cleanedShake;
          }
        } else {
          console.warn("[mira-config] compaction.shake must be a mapping; ignoring");
        }
      }

      if (rawComp.smartShake !== undefined) {
        if (
          typeof rawComp.smartShake === "object" &&
          rawComp.smartShake !== null &&
          !Array.isArray(rawComp.smartShake)
        ) {
          const rawSmart = rawComp.smartShake as Record<string, unknown>;
          if (rawSmart.mode !== undefined) {
            if (isValidSmartShakeMode(rawSmart.mode)) {
              cleaned.smartShake = { mode: rawSmart.mode };
            } else {
              console.warn(
                `[mira-config] Invalid compaction.smartShake.mode ${JSON.stringify(rawSmart.mode)}; expected ${VALID_SMART_SHAKE_MODES.join(" | ")}, ignoring`,
              );
            }
          }
        } else {
          console.warn(
            "[mira-config] compaction.smartShake must be a mapping; ignoring",
          );
        }
      }

      if (Object.keys(cleaned).length > 0) {
        config.compaction = cleaned;
      } else {
        delete config.compaction;
      }
    } else {
      console.warn("[mira-config] compaction must be a mapping; ignoring");
      delete config.compaction;
    }
  }

  if (config.promptCache !== undefined) {
    if (
      typeof config.promptCache === "object" &&
      config.promptCache !== null &&
      !Array.isArray(config.promptCache)
    ) {
      const rawCache = config.promptCache as Record<string, unknown>;
      const cleaned: {
        retention?: PromptCacheRetentionValue;
        warming?: boolean;
        idleMaxMinutes?: number;
      } = {};
      if (rawCache.idleMaxMinutes !== undefined) {
        if (isValidPromptCacheIdleMaxMinutes(rawCache.idleMaxMinutes)) {
          cleaned.idleMaxMinutes = rawCache.idleMaxMinutes;
        } else {
          console.warn(
            `[mira-config] Invalid promptCache.idleMaxMinutes ${JSON.stringify(rawCache.idleMaxMinutes)}; expected integer 0-${MAX_PROMPT_CACHE_IDLE_MAX_MINUTES}, ignoring`,
          );
        }
      }
      if (rawCache.retention !== undefined) {
        const normalized = normalizePromptCacheRetention(rawCache.retention);
        if (normalized) {
          cleaned.retention = normalized;
        } else {
          console.warn(
            `[mira-config] Invalid promptCache.retention ${JSON.stringify(rawCache.retention)}; expected "short" ("5m") or "long" ("1h"), ignoring`,
          );
        }
      }
      if (rawCache.warming !== undefined) {
        if (typeof rawCache.warming === "boolean") {
          cleaned.warming = rawCache.warming;
        } else {
          console.warn(
            `[mira-config] Invalid promptCache.warming ${JSON.stringify(rawCache.warming)}; ignoring`,
          );
        }
      }
      if (Object.keys(cleaned).length > 0) {
        config.promptCache = cleaned;
      } else {
        delete config.promptCache;
      }
    } else {
      console.warn("[mira-config] promptCache must be a mapping; ignoring");
      delete config.promptCache;
    }
  }

  if (config.session !== undefined) {
    if (
      typeof config.session === "object" &&
      config.session !== null &&
      !Array.isArray(config.session)
    ) {
      const rawSess = config.session as Record<string, unknown>;
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawSess)) {
        if (
          k !== "outcome" &&
          k !== "stallMinutes" &&
          k !== "autoResume" &&
          k !== "continueShortcut" &&
          v !== undefined
        ) {
          cleaned[k] = v;
        }
      }
      if (
        typeof rawSess.outcome === "object" &&
        rawSess.outcome !== null &&
        !Array.isArray(rawSess.outcome)
      ) {
        const rawOut = rawSess.outcome as Record<string, unknown>;
        if (typeof rawOut.enabled === "boolean") {
          cleaned.outcome = { enabled: rawOut.enabled };
        }
      }
      if (
        typeof rawSess.stallMinutes === "number" &&
        Number.isFinite(rawSess.stallMinutes) &&
        rawSess.stallMinutes > 0
      ) {
        cleaned.stallMinutes = rawSess.stallMinutes;
      }
      if (typeof rawSess.autoResume === "boolean") {
        cleaned.autoResume = rawSess.autoResume;
      }
      if (typeof rawSess.continueShortcut === "string") {
        cleaned.continueShortcut = rawSess.continueShortcut;
      }
      if (Object.keys(cleaned).length > 0) {
        config.session = cleaned as StoredSessionConfig &
          Readonly<Record<string, unknown>>;
      } else {
        delete config.session;
      }
    } else {
      console.warn("[mira-config] session must be a mapping; ignoring");
      delete config.session;
    }
  }

  if (config.notifications !== undefined) {
    if (
      typeof config.notifications === "object" &&
      config.notifications !== null &&
      !Array.isArray(config.notifications)
    ) {
      const rawNotif = config.notifications as Record<string, unknown>;
      const cleaned: {
        enabled?: boolean;
        desktop?: boolean;
        events?: Partial<Record<NotificationEventType, boolean>>;
        suppressWhenFocused?: boolean;
        mergeWindowSec?: number;
        sound?: boolean;
        channels?: string[];
        levels?: NotificationLevel[];
      } = {};
      if (typeof rawNotif.enabled === "boolean") {
        cleaned.enabled = rawNotif.enabled;
      }
      if (typeof rawNotif.desktop === "boolean") {
        cleaned.desktop = rawNotif.desktop;
      }
      if (
        typeof rawNotif.events === "object" &&
        rawNotif.events !== null &&
        !Array.isArray(rawNotif.events)
      ) {
        const rawEvents = rawNotif.events as Record<string, unknown>;
        const cleanedEvents: Partial<Record<NotificationEventType, boolean>> = {};
        for (const evType of NOTIFICATION_EVENT_TYPES) {
          if (typeof rawEvents[evType] === "boolean") {
            cleanedEvents[evType] = rawEvents[evType];
          }
        }
        if (Object.keys(cleanedEvents).length > 0) {
          cleaned.events = cleanedEvents;
        }
      }
      if (typeof rawNotif.suppressWhenFocused === "boolean") {
        cleaned.suppressWhenFocused = rawNotif.suppressWhenFocused;
      }
      if (
        typeof rawNotif.mergeWindowSec === "number" &&
        Number.isFinite(rawNotif.mergeWindowSec) &&
        rawNotif.mergeWindowSec >= 0
      ) {
        cleaned.mergeWindowSec = rawNotif.mergeWindowSec;
      }
      if (typeof rawNotif.sound === "boolean") {
        cleaned.sound = rawNotif.sound;
      }
      if (rawNotif.channels !== undefined) {
        const parsedChannels = parseStringListField(
          rawNotif.channels,
          "notifications.channels",
        );
        if (parsedChannels !== undefined) {
          cleaned.channels = Array.from(new Set(parsedChannels));
        }
      }
      if (rawNotif.levels !== undefined) {
        const parsedLevels = normalizeNotificationLevels(rawNotif.levels);
        if (parsedLevels !== undefined) {
          cleaned.levels = parsedLevels;
        }
      }
      if (Object.keys(cleaned).length > 0) {
        config.notifications = cleaned;
      } else {
        delete config.notifications;
      }
    } else {
      console.warn("[mira-config] notifications must be a mapping; ignoring");
      delete config.notifications;
    }
  }

  if (config.tools !== undefined) {
    if (
      typeof config.tools === "object" &&
      config.tools !== null &&
      !Array.isArray(config.tools)
    ) {
      const rawTools = config.tools as Record<string, unknown>;
      const parsedDisabled = parseStringListField(
        rawTools.disabled,
        "tools.disabled",
      );
      const nextTools: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawTools)) {
        if (k === "disabled" || v === undefined) {
          continue;
        }
        if (
          typeof v === "object" &&
          v !== null &&
          !Array.isArray(v) &&
          Object.keys(v as Record<string, unknown>).length === 0
        ) {
          continue;
        }
        nextTools[k] = v;
      }
      if (parsedDisabled && parsedDisabled.length > 0) {
        nextTools.disabled = parsedDisabled;
      }
      if (Object.keys(nextTools).length > 0) {
        config.tools = nextTools as StoredToolsConfig;
      } else {
        delete config.tools;
      }
    } else {
      console.warn("[mira-config] tools must be a mapping; ignoring");
      delete config.tools;
    }
  }

  if (config.keybindings !== undefined) {
    if (
      typeof config.keybindings === "object" &&
      config.keybindings !== null &&
      !Array.isArray(config.keybindings)
    ) {
      const rawKb = config.keybindings as Record<string, unknown>;
      const cleanedKb: Partial<Record<KeybindingActionId, string>> = {};
      for (const [k, v] of Object.entries(rawKb)) {
        if (!isValidKeybindingAction(k)) {
          console.warn(
            `[mira-config] Unknown keybindings action ${JSON.stringify(k)}; ignoring`,
          );
          continue;
        }
        const normalized = normalizeKeybindingChord(v);
        if (!normalized) {
          console.warn(
            `[mira-config] Invalid keybinding chord for ${k}: ${JSON.stringify(v)}; ignoring`,
          );
          continue;
        }
        cleanedKb[k] = normalized;
      }
      if (Object.keys(cleanedKb).length > 0) {
        config.keybindings = cleanedKb;
      } else {
        delete config.keybindings;
      }
    } else {
      console.warn("[mira-config] keybindings must be a mapping; ignoring");
      delete config.keybindings;
    }
  }

  if (config.hardGates !== undefined) {
    if (Array.isArray(config.hardGates)) {
      const cleanedGates: CustomHardGateRule[] = [];
      for (const rawRule of config.hardGates) {
        if (!rawRule || typeof rawRule !== "object" || Array.isArray(rawRule)) {
          console.warn("[mira-config] Skipping invalid hardGates entry");
          continue;
        }
        const rec = rawRule as Record<string, unknown>;
        const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
        const tool =
          typeof rec.tool === "string" && rec.tool.trim() ? rec.tool.trim() : undefined;
        const command =
          typeof rec.command === "string" && rec.command.trim()
            ? rec.command.trim()
            : undefined;
        const pattern =
          typeof rec.pattern === "string" && rec.pattern.trim()
            ? rec.pattern.trim()
            : undefined;
        const reason =
          typeof rec.reason === "string" && rec.reason.trim()
            ? rec.reason.trim()
            : undefined;
        if (!tool && !command && !pattern) {
          console.warn(
            `[mira-config] Skipping hardGates entry without tool/command/pattern: ${JSON.stringify(rawRule)}`,
          );
          continue;
        }
        cleanedGates.push({
          ...(id ? { id } : {}),
          ...(tool ? { tool } : {}),
          ...(command ? { command } : {}),
          ...(pattern ? { pattern } : {}),
          ...(reason ? { reason } : {}),
        });
      }
      if (cleanedGates.length > 0) {
        config.hardGates = cleanedGates;
      } else {
        delete config.hardGates;
      }
    } else {
      console.warn("[mira-config] hardGates must be an array; ignoring");
      delete config.hardGates;
    }
  }

  return config as MiraConfig;
}

export interface SerializeMiraConfigOptions {
  /** Preserve explicit default values (e.g. permissionMode: "default") in project/local overrides. */
  readonly preserveDefaults?: boolean;
}

export function serializeMiraConfig(
  config: MiraConfig,
  options?: SerializeMiraConfigOptions,
): string {
  assertNoPlaintextKeys(config);

  const out: Record<string, unknown> = {};
  if (typeof config.runtime === "string" && config.runtime.trim().length > 0) {
    out.runtime = config.runtime.trim();
  }
  if (config.runtimePaths && Object.keys(config.runtimePaths).length > 0) {
    const cleanedPaths: Record<string, string> = {};
    for (const [k, v] of Object.entries(config.runtimePaths)) {
      const key = k.trim();
      const val = typeof v === "string" ? v.trim() : "";
      if (key.length > 0 && val.length > 0) {
        cleanedPaths[key] = val;
      }
    }
    if (Object.keys(cleanedPaths).length > 0) {
      out.runtimePaths = cleanedPaths;
    }
  }
  if (
    isValidThemeMode(config.theme) &&
    (options?.preserveDefaults || config.theme !== "system")
  ) {
    out.theme = config.theme;
  }
  if (
    isValidColorTheme(config.colorTheme) &&
    (options?.preserveDefaults || config.colorTheme !== "graphite")
  ) {
    out.colorTheme = config.colorTheme;
  }
  // Always written, even when it equals the default: an explicit choice must stay
  // distinguishable from "never chosen".
  if (isValidLanguagePreference(config.language)) {
    out.language = config.language;
  }
  if (
    isValidFontSizeScale(config.fontSize) &&
    (options?.preserveDefaults || config.fontSize !== "default")
  ) {
    out.fontSize = config.fontSize;
  }
  if (
    typeof config.autoScroll === "boolean" &&
    (options?.preserveDefaults || config.autoScroll !== true)
  ) {
    out.autoScroll = config.autoScroll;
  }
  if (
    isValidProjectSortOrder(config.projectSortOrder) &&
    (options?.preserveDefaults || config.projectSortOrder !== "manual")
  ) {
    out.projectSortOrder = config.projectSortOrder;
  }
  const normalizedFontFamily = normalizeUiFontPreference(config.fontFamily);
  if (
    normalizedFontFamily &&
    (options?.preserveDefaults || normalizedFontFamily !== DEFAULT_UI_FONT)
  ) {
    out.fontFamily = normalizedFontFamily;
  }
  const normalizedCodeFontFamily = normalizeCodeFontPreference(
    config.codeFontFamily,
  );
  if (
    normalizedCodeFontFamily &&
    (options?.preserveDefaults ||
      normalizedCodeFontFamily !== DEFAULT_CODE_FONT)
  ) {
    out.codeFontFamily = normalizedCodeFontFamily;
  }
  if (
    typeof config.showTurnMetrics === "boolean" &&
    (options?.preserveDefaults || config.showTurnMetrics !== true)
  ) {
    out.showTurnMetrics = config.showTurnMetrics;
  }
  if (
    typeof config.compactStream === "boolean" &&
    (options?.preserveDefaults || config.compactStream !== true)
  ) {
    out.compactStream = config.compactStream;
  }
  const normalizedSecretaryWidth = normalizeSecretaryWidth(
    config.secretaryWidth,
  );
  if (
    normalizedSecretaryWidth !== undefined &&
    (options?.preserveDefaults ||
      normalizedSecretaryWidth !== DEFAULT_SECRETARY_WIDTH)
  ) {
    out.secretaryWidth = normalizedSecretaryWidth;
  }
  if (
    typeof config.defaultUseWorktree === "boolean" &&
    (options?.preserveDefaults || config.defaultUseWorktree !== true)
  ) {
    out.defaultUseWorktree = config.defaultUseWorktree;
  }
  if (typeof config.defaultCwd === "string" && config.defaultCwd.trim().length > 0) {
    out.defaultCwd = config.defaultCwd.trim();
  }
  if (typeof config.systemPrompt === "string" && config.systemPrompt.trim().length > 0) {
    out.systemPrompt = config.systemPrompt.trim();
  }
  if (typeof config.worktreeDir === "string" && config.worktreeDir.trim().length > 0) {
    const trimmedWt = config.worktreeDir.trim();
    const expandedWt = path.resolve(expandHomePath(trimmedWt));
    if (
      options?.preserveDefaults ||
      expandedWt !== path.resolve(resolveDefaultWorktreeDir())
    ) {
      out.worktreeDir = trimmedWt;
    }
  }
  if (
    isValidPermissionMode(config.permissionMode) &&
    (options?.preserveDefaults || config.permissionMode !== "default")
  ) {
    out.permissionMode = config.permissionMode;
  }
  if (
    isValidThinkingLevel(config.thinkingLevel) &&
    (options?.preserveDefaults || config.thinkingLevel !== "medium")
  ) {
    out.thinkingLevel = config.thinkingLevel;
  }
  if (config.projects && Object.keys(config.projects).length > 0) {
    const projectsOut: Record<string, Record<string, unknown>> = {};
    for (const [rawKey, entry] of Object.entries(config.projects)) {
      const wtDir =
        typeof entry?.worktreeDir === "string" ? entry.worktreeDir.trim() : "";
      const strictMainCheckout =
        typeof entry?.strictMainCheckout === "boolean"
          ? entry.strictMainCheckout
          : undefined;
      const defaultUseWorktree =
        typeof entry?.defaultUseWorktree === "boolean"
          ? entry.defaultUseWorktree
          : undefined;
      const newSessionWorktree =
        typeof entry?.newSessionWorktree === "boolean"
          ? entry.newSessionWorktree
          : undefined;
      if (
        wtDir.length > 0 ||
        strictMainCheckout !== undefined ||
        defaultUseWorktree !== undefined ||
        newSessionWorktree !== undefined
      ) {
        projectsOut[normalizeProjectConfigKey(rawKey)] = {
          ...(wtDir.length > 0 ? { worktreeDir: wtDir } : {}),
          ...(strictMainCheckout !== undefined ? { strictMainCheckout } : {}),
          ...(defaultUseWorktree !== undefined ? { defaultUseWorktree } : {}),
          ...(newSessionWorktree !== undefined ? { newSessionWorktree } : {}),
        };
      }
    }
    if (Object.keys(projectsOut).length > 0) {
      out.projects = projectsOut;
    }
  }
  if (config.models) {
    const modelsOut: Record<string, unknown> = {};
    if (config.models.providers && config.models.providers.length > 0) {
      modelsOut.providers = config.models.providers.map((p) => {
        const entry: Record<string, unknown> = {
          id: p.id,
          api: p.api,
          baseUrl: p.baseUrl,
        };
        if (p.label && p.label !== p.id) {
          entry.label = p.label;
        }
        if (p.key) {
          entry.key = p.key;
        }
        if (p.enabled === false) {
          entry.enabled = false;
        }
        if (p.models && p.models.length > 0) {
          entry.models = p.models;
        }
        return entry;
      });
    }
    if (config.models.tiers && Object.keys(config.models.tiers).length > 0) {
      const cleanedTiers: Record<string, string> = {};
      for (const [tier, ref] of Object.entries(config.models.tiers)) {
        if (typeof ref === "string" && ref.trim().length > 0) {
          cleanedTiers[tier] = ref.trim();
        }
      }
      if (Object.keys(cleanedTiers).length > 0) {
        modelsOut.tiers = cleanedTiers;
      }
    }
    if (
      config.models.default &&
      (options?.preserveDefaults || config.models.default !== "default")
    ) {
      modelsOut.default = config.models.default;
    }
    if (config.models.addedProviders !== undefined) {
      modelsOut.addedProviders = [...config.models.addedProviders];
    }
    if (
      config.models.disabledProviders &&
      config.models.disabledProviders.length > 0
    ) {
      modelsOut.disabledProviders = [...config.models.disabledProviders];
    }
    if (
      config.models.disabledModels &&
      config.models.disabledModels.length > 0
    ) {
      modelsOut.disabledModels = [...config.models.disabledModels];
    }
    if (config.models.recentModels && config.models.recentModels.length > 0) {
      modelsOut.recentModels = [...config.models.recentModels];
    }
    if (
      config.models.reasoningLevels &&
      Object.keys(config.models.reasoningLevels).length > 0
    ) {
      const cleanedLevels: Record<string, ThinkingLevel> = {};
      for (const [k, v] of Object.entries(config.models.reasoningLevels)) {
        const trimmedKey = k.trim();
        if (trimmedKey && isValidThinkingLevel(v)) {
          cleanedLevels[trimmedKey] = v;
        }
      }
      if (Object.keys(cleanedLevels).length > 0) {
        modelsOut.reasoningLevels = cleanedLevels;
      }
    }
    if (config.models.defaultModel && config.models.defaultModel.trim()) {
      modelsOut.defaultModel = config.models.defaultModel.trim();
    }
    if (config.models.stars && config.models.stars.length > 0) {
      modelsOut.stars = [...config.models.stars];
    }
    if (config.models.redirects && config.models.redirects.length > 0) {
      const cleanedRedirects = config.models.redirects
        .map((r) => normalizeModelRedirectRule(r))
        .filter((r) => r.from.length > 0 && r.to.length > 0);
      if (cleanedRedirects.length > 0) {
        modelsOut.redirects = cleanedRedirects;
      }
    }
    if (Object.keys(modelsOut).length > 0) {
      out.models = modelsOut;
    }
  }

  if (config.mcp) {
    const mcpOut: Record<string, unknown> = {};
    if (config.mcp.servers && Object.keys(config.mcp.servers).length > 0) {
      const serversOut: Record<string, unknown> = {};
      for (const [name, srv] of Object.entries(config.mcp.servers)) {
        const entry: Record<string, unknown> = {
          transport: srv.transport,
        };
        if (srv.command) entry.command = srv.command;
        if (srv.args && srv.args.length > 0) entry.args = [...srv.args];
        if (srv.url) entry.url = srv.url;
        if (srv.env && Object.keys(srv.env).length > 0) {
          entry.env = { ...srv.env };
        }
        if (srv.headers && Object.keys(srv.headers).length > 0) {
          entry.headers = { ...srv.headers };
        }
        if (srv.cwd) entry.cwd = srv.cwd;
        if (srv.enabled === false) entry.enabled = false;
        serversOut[name] = entry;
      }
      if (Object.keys(serversOut).length > 0) {
        mcpOut.servers = serversOut;
      }
    }
    if (config.mcp.disabled && config.mcp.disabled.length > 0) {
      mcpOut.disabled = [...config.mcp.disabled];
    }
    if (config.mcp.enabled && config.mcp.enabled.length > 0) {
      mcpOut.enabled = [...config.mcp.enabled];
    }
    if (config.mcp.disabledTools) {
      const dtOut: Record<string, string[]> = {};
      for (const [srv, list] of Object.entries(config.mcp.disabledTools)) {
        if (list && list.length > 0) {
          dtOut[srv] = [...new Set(list)];
        }
      }
      if (Object.keys(dtOut).length > 0) {
        mcpOut.disabledTools = dtOut;
      }
    }
    if (config.mcp.enabledTools) {
      const etOut: Record<string, string[]> = {};
      for (const [srv, list] of Object.entries(config.mcp.enabledTools)) {
        if (list && list.length > 0) {
          etOut[srv] = [...new Set(list)];
        }
      }
      if (Object.keys(etOut).length > 0) {
        mcpOut.enabledTools = etOut;
      }
    }
    if (Object.keys(mcpOut).length > 0) {
      out.mcp = mcpOut;
    }
  }

  if (config.skills) {
    const skillsOut: Record<string, unknown> = {};
    if (config.skills.disabled && config.skills.disabled.length > 0) {
      skillsOut.disabled = [...config.skills.disabled];
    }
    if (config.skills.enabled && config.skills.enabled.length > 0) {
      skillsOut.enabled = [...config.skills.enabled];
    }
    if (Object.keys(skillsOut).length > 0) {
      out.skills = skillsOut;
    }
  }

  if (config.memory) {
    const memoryOut: Record<string, unknown> = {};
    if (
      typeof config.memory.provider === "string" &&
      config.memory.provider.trim().length > 0 &&
      (options?.preserveDefaults || config.memory.provider.trim() !== "file")
    ) {
      memoryOut.provider = config.memory.provider.trim();
    }
    if (
      typeof config.memory.inject === "boolean" &&
      (options?.preserveDefaults || config.memory.inject !== true)
    ) {
      memoryOut.inject = config.memory.inject;
    }
    if (
      (config.memory.scoping === "per-project" ||
        config.memory.scoping === "global") &&
      (options?.preserveDefaults || config.memory.scoping !== "per-project")
    ) {
      memoryOut.scoping = config.memory.scoping;
    }
    if (
      typeof config.memory.retainEveryNTurns === "number" &&
      Number.isInteger(config.memory.retainEveryNTurns) &&
      config.memory.retainEveryNTurns >= 0
    ) {
      memoryOut.retainEveryNTurns = config.memory.retainEveryNTurns;
    }
    if (
      typeof config.memory.recallTimeoutMs === "number" &&
      Number.isInteger(config.memory.recallTimeoutMs) &&
      config.memory.recallTimeoutMs >= 500 &&
      (options?.preserveDefaults || config.memory.recallTimeoutMs !== 60_000)
    ) {
      memoryOut.recallTimeoutMs = config.memory.recallTimeoutMs;
    }
    if (
      typeof config.memory.injectMaxChars === "number" &&
      Number.isInteger(config.memory.injectMaxChars) &&
      config.memory.injectMaxChars >= 500 &&
      (options?.preserveDefaults || config.memory.injectMaxChars !== 12_000)
    ) {
      memoryOut.injectMaxChars = config.memory.injectMaxChars;
    }
    // Core does not know provider defaults, so saved options are kept as is.
    for (const providerId of Object.keys(config.memory)) {
      const values = memoryProviderOptions(config.memory, providerId);
      if (values) {
        memoryOut[providerId] = { ...values };
      }
    }
    if (Object.keys(memoryOut).length > 0) {
      out.memory = memoryOut;
    }
  }

  if (config.topbar && config.topbar.bar.length + config.topbar.menu.length > 0) {
    out.topbar = { bar: [...config.topbar.bar], menu: [...config.topbar.menu] };
  }

  if (config.statusLine) {
    const slOut: Record<string, unknown> = {};
    if (
      typeof config.statusLine.enabled === "boolean" &&
      (options?.preserveDefaults || config.statusLine.enabled !== true)
    ) {
      slOut.enabled = config.statusLine.enabled;
    }
    if (
      config.statusLine.preset &&
      (options?.preserveDefaults || config.statusLine.preset !== "default")
    ) {
      slOut.preset = config.statusLine.preset;
    }
    if (config.statusLine.hidden && config.statusLine.hidden.length > 0) {
      const deduped = Array.from(
        new Set(
          config.statusLine.hidden
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
        ),
      );
      if (deduped.length > 0) {
        slOut.hidden = deduped;
      }
    }
    for (const orderKey of ["leftOrder", "centerOrder", "rightOrder"] as const) {
      const rawOrder = config.statusLine[orderKey];
      if (rawOrder && rawOrder.length > 0) {
        const deduped = Array.from(
          new Set(rawOrder.map((id) => id.trim()).filter((id) => id.length > 0)),
        );
        if (deduped.length > 0) {
          slOut[orderKey] = deduped;
        }
      }
    }
    if (
      (config.statusLine.usageDisplay === "used" ||
        config.statusLine.usageDisplay === "remaining") &&
      (options?.preserveDefaults || config.statusLine.usageDisplay !== "used")
    ) {
      slOut.usageDisplay = config.statusLine.usageDisplay;
    }
    if (Object.keys(slOut).length > 0) {
      out.statusLine = slOut;
    }
  }

  if (config.power) {
    const powerOut: Record<string, unknown> = {};
    if (
      typeof config.power.keepRunning === "boolean" &&
      (options?.preserveDefaults ||
        config.power.keepRunning !== DEFAULT_POWER_KEEP_RUNNING)
    ) {
      powerOut.keepRunning = config.power.keepRunning;
    }
    if (
      typeof config.power.preventSleep === "boolean" &&
      (options?.preserveDefaults ||
        config.power.preventSleep !== DEFAULT_POWER_PREVENT_SLEEP)
    ) {
      powerOut.preventSleep = config.power.preventSleep;
    }
    if (
      typeof config.power.graceSeconds === "number" &&
      Number.isInteger(config.power.graceSeconds) &&
      config.power.graceSeconds >= MIN_POWER_GRACE_SECONDS &&
      config.power.graceSeconds <= MAX_POWER_GRACE_SECONDS &&
      (options?.preserveDefaults ||
        config.power.graceSeconds !== DEFAULT_POWER_GRACE_SECONDS)
    ) {
      powerOut.graceSeconds = config.power.graceSeconds;
    }
    if (
      typeof config.power.maxHoldMinutes === "number" &&
      Number.isInteger(config.power.maxHoldMinutes) &&
      config.power.maxHoldMinutes >= MIN_POWER_MAX_HOLD_MINUTES &&
      config.power.maxHoldMinutes <= MAX_POWER_MAX_HOLD_MINUTES &&
      (options?.preserveDefaults ||
        config.power.maxHoldMinutes !== DEFAULT_POWER_MAX_HOLD_MINUTES)
    ) {
      powerOut.maxHoldMinutes = config.power.maxHoldMinutes;
    }
    if (Object.keys(powerOut).length > 0) {
      out.power = powerOut;
    }
  }

  if (config.autostart) {
    const autostartOut: Record<string, unknown> = {};
    if (
      typeof config.autostart.enabled === "boolean" &&
      (options?.preserveDefaults ||
        config.autostart.enabled !== DEFAULT_AUTOSTART_ENABLED)
    ) {
      autostartOut.enabled = config.autostart.enabled;
    }
    if (
      typeof config.autostart.minimized === "boolean" &&
      (options?.preserveDefaults ||
        config.autostart.minimized !== DEFAULT_AUTOSTART_MINIMIZED)
    ) {
      autostartOut.minimized = config.autostart.minimized;
    }
    if (Object.keys(autostartOut).length > 0) {
      out.autostart = autostartOut;
    }
  }

  if (config.cli && (options?.preserveDefaults || config.cli.autoInstall === false)) {
    out.cli = { autoInstall: config.cli.autoInstall };
  }

  if (config.worktree?.cleanup) {
    const cleanup = config.worktree.cleanup;
    const cleanupOut: Record<string, unknown> = {};
    if (
      typeof cleanup.onDispose === "boolean" &&
      (options?.preserveDefaults ||
        cleanup.onDispose !== DEFAULT_WORKTREE_CLEANUP_ON_DISPOSE)
    ) {
      cleanupOut.onDispose = cleanup.onDispose;
    }
    if (
      typeof cleanup.onArchive === "boolean" &&
      (options?.preserveDefaults ||
        cleanup.onArchive !== DEFAULT_WORKTREE_CLEANUP_ON_ARCHIVE)
    ) {
      cleanupOut.onArchive = cleanup.onArchive;
    }
    if (
      typeof cleanup.archivedDays === "number" &&
      Number.isInteger(cleanup.archivedDays) &&
      cleanup.archivedDays >= 0 &&
      cleanup.archivedDays <= MAX_WORKTREE_CLEANUP_ARCHIVED_DAYS &&
      (options?.preserveDefaults ||
        cleanup.archivedDays !== DEFAULT_WORKTREE_CLEANUP_ARCHIVED_DAYS)
    ) {
      cleanupOut.archivedDays = cleanup.archivedDays;
    }
    if (
      typeof cleanup.deleteBranch === "boolean" &&
      (options?.preserveDefaults ||
        cleanup.deleteBranch !== DEFAULT_WORKTREE_CLEANUP_DELETE_BRANCH)
    ) {
      cleanupOut.deleteBranch = cleanup.deleteBranch;
    }
    if (Object.keys(cleanupOut).length > 0) {
      out.worktree = { cleanup: cleanupOut };
    }
  }

  if (config.githubApp) {
    const app = parseGithubAppConfig(config.githubApp);
    if (app) out.githubApp = app;
  }
  if (
    config.openIn?.defaultApp &&
    typeof config.openIn.defaultApp === "string" &&
    config.openIn.defaultApp.trim().length > 0
  ) {
    out.openIn = { defaultApp: config.openIn.defaultApp.trim().toLowerCase() };
  }
  if (config.perf) {
    const perfOut: Record<string, unknown> = {};
    if (
      typeof config.perf.enabled === "boolean" &&
      (options?.preserveDefaults || config.perf.enabled !== DEFAULT_PERF_ENABLED)
    ) {
      perfOut.enabled = config.perf.enabled;
    }
    if (
      typeof config.perf.intervalMs === "number" &&
      Number.isInteger(config.perf.intervalMs) &&
      config.perf.intervalMs >= MIN_PERF_INTERVAL_MS &&
      config.perf.intervalMs <= MAX_PERF_INTERVAL_MS &&
      (options?.preserveDefaults ||
        config.perf.intervalMs !== DEFAULT_PERF_INTERVAL_MS)
    ) {
      perfOut.intervalMs = config.perf.intervalMs;
    }
    if (Object.keys(perfOut).length > 0) {
      out.perf = perfOut;
    }
  }

  if (config.automation) {
    const autoOut: Record<string, unknown> = {};
    if (
      typeof config.automation.paused === "boolean" &&
      (options?.preserveDefaults || config.automation.paused !== false)
    ) {
      autoOut.paused = config.automation.paused;
    }
    if (Object.keys(autoOut).length > 0) {
      out.automation = autoOut;
    }
  }

  if (config.automations) {
    const autosOut: Record<string, unknown> = {};
    if (
      typeof config.automations.maxTokensPerDay === "number" &&
      Number.isFinite(config.automations.maxTokensPerDay) &&
      config.automations.maxTokensPerDay >= 1
    ) {
      autosOut.maxTokensPerDay = Math.floor(config.automations.maxTokensPerDay);
    }
    if (config.automations.budgetWeights) {
      const weightsOut: Record<string, unknown> = {};
      if (
        typeof config.automations.budgetWeights.cacheRead === "number" &&
        Number.isFinite(config.automations.budgetWeights.cacheRead) &&
        config.automations.budgetWeights.cacheRead >= 0
      ) {
        weightsOut.cacheRead = config.automations.budgetWeights.cacheRead;
      }
      if (
        typeof config.automations.budgetWeights.cacheWrite === "number" &&
        Number.isFinite(config.automations.budgetWeights.cacheWrite) &&
        config.automations.budgetWeights.cacheWrite >= 0
      ) {
        weightsOut.cacheWrite = config.automations.budgetWeights.cacheWrite;
      }
      if (Object.keys(weightsOut).length > 0) {
        autosOut.budgetWeights = weightsOut;
      }
    }
    if (Object.keys(autosOut).length > 0) {
      out.automations = autosOut;
    }
  }

  if (config.compaction) {
    const compOut: Record<string, unknown> = {};
    if (
      typeof config.compaction.enabled === "boolean" &&
      (options?.preserveDefaults ||
        config.compaction.enabled !== DEFAULT_COMPACTION_ENABLED)
    ) {
      compOut.enabled = config.compaction.enabled;
    }
    if (
      typeof config.compaction.thresholdPercent === "number" &&
      Number.isInteger(config.compaction.thresholdPercent) &&
      config.compaction.thresholdPercent >= MIN_COMPACTION_THRESHOLD_PERCENT &&
      config.compaction.thresholdPercent <= MAX_COMPACTION_THRESHOLD_PERCENT &&
      (options?.preserveDefaults ||
        config.compaction.thresholdPercent !==
          DEFAULT_COMPACTION_THRESHOLD_PERCENT)
    ) {
      compOut.thresholdPercent = config.compaction.thresholdPercent;
    }
    if (
      typeof config.compaction.keepRecentTokens === "number" &&
      Number.isInteger(config.compaction.keepRecentTokens) &&
      config.compaction.keepRecentTokens >= MIN_COMPACTION_KEEP_RECENT_TOKENS &&
      config.compaction.keepRecentTokens <= MAX_COMPACTION_KEEP_RECENT_TOKENS &&
      (options?.preserveDefaults ||
        config.compaction.keepRecentTokens !==
          DEFAULT_COMPACTION_KEEP_RECENT_TOKENS)
    ) {
      compOut.keepRecentTokens = config.compaction.keepRecentTokens;
    }
    if (
      Array.isArray(config.compaction.methodOrder) &&
      config.compaction.methodOrder.length > 0
    ) {
      const valid = config.compaction.methodOrder.filter(isValidCompactionMethod);
      if (valid.length > 0) {
        compOut.methodOrder = Array.from(new Set(valid));
      }
    }
    if (config.compaction.shake) {
      const shakeOut: Record<string, unknown> = {};
      if (
        typeof config.compaction.shake.minResultChars === "number" &&
        Number.isInteger(config.compaction.shake.minResultChars) &&
        config.compaction.shake.minResultChars >= 100
      ) {
        shakeOut.minResultChars = config.compaction.shake.minResultChars;
      }
      if (
        typeof config.compaction.shake.keepRecentTurns === "number" &&
        Number.isInteger(config.compaction.shake.keepRecentTurns) &&
        config.compaction.shake.keepRecentTurns >= 0
      ) {
        shakeOut.keepRecentTurns = config.compaction.shake.keepRecentTurns;
      }
      if (Object.keys(shakeOut).length > 0) {
        compOut.shake = shakeOut;
      }
    }
    if (
      config.compaction.smartShake &&
      isValidSmartShakeMode(config.compaction.smartShake.mode) &&
      (options?.preserveDefaults ||
        config.compaction.smartShake.mode !== DEFAULT_SMART_SHAKE_MODE)
    ) {
      compOut.smartShake = { mode: config.compaction.smartShake.mode };
    }
    if (Object.keys(compOut).length > 0) {
      out.compaction = compOut;
    }
  }

  if (config.promptCache) {
    const cacheOut: {
      retention?: PromptCacheRetentionValue;
      warming?: boolean;
      idleMaxMinutes?: number;
    } = {};
    if (
      isValidPromptCacheIdleMaxMinutes(config.promptCache.idleMaxMinutes) &&
      (options?.preserveDefaults ||
        config.promptCache.idleMaxMinutes !==
          DEFAULT_PROMPT_CACHE_IDLE_MAX_MINUTES)
    ) {
      cacheOut.idleMaxMinutes = config.promptCache.idleMaxMinutes;
    }
    const retention = normalizePromptCacheRetention(
      config.promptCache.retention,
    );
    if (
      retention &&
      (options?.preserveDefaults ||
        retention !== DEFAULT_PROMPT_CACHE_RETENTION)
    ) {
      cacheOut.retention = retention;
    }
    if (
      typeof config.promptCache.warming === "boolean" &&
      (options?.preserveDefaults ||
        config.promptCache.warming !== DEFAULT_PROMPT_CACHE_WARMING)
    ) {
      cacheOut.warming = config.promptCache.warming;
    }
    if (Object.keys(cacheOut).length > 0) {
      out.promptCache = cacheOut;
    }
  }

  if (config.session) {
    const sessOut: Record<string, unknown> = {};
    if (typeof config.session.outcome?.enabled === "boolean") {
      sessOut.outcome = { enabled: config.session.outcome.enabled };
    }
    if (
      typeof config.session.stallMinutes === "number" &&
      Number.isFinite(config.session.stallMinutes) &&
      config.session.stallMinutes > 0
    ) {
      sessOut.stallMinutes = config.session.stallMinutes;
    }
    if (typeof config.session.autoResume === "boolean") {
      sessOut.autoResume = config.session.autoResume;
    }
    if (typeof config.session.continueShortcut === "string") {
      sessOut.continueShortcut = config.session.continueShortcut;
    }
    if (Object.keys(sessOut).length > 0) {
      out.session = sessOut;
    }
  }

  if (config.notifications) {
    const notifOut: Record<string, unknown> = {};
    if (typeof config.notifications.enabled === "boolean") {
      notifOut.enabled = config.notifications.enabled;
    }
    if (typeof config.notifications.desktop === "boolean") {
      notifOut.desktop = config.notifications.desktop;
    }
    if (config.notifications.events) {
      const eventsOut: Record<string, boolean> = {};
      for (const evType of NOTIFICATION_EVENT_TYPES) {
        if (typeof config.notifications.events[evType] === "boolean") {
          eventsOut[evType] = config.notifications.events[evType]!;
        }
      }
      if (Object.keys(eventsOut).length > 0) {
        notifOut.events = eventsOut;
      }
    }
    if (typeof config.notifications.suppressWhenFocused === "boolean") {
      notifOut.suppressWhenFocused = config.notifications.suppressWhenFocused;
    }
    if (
      typeof config.notifications.mergeWindowSec === "number" &&
      Number.isFinite(config.notifications.mergeWindowSec) &&
      config.notifications.mergeWindowSec >= 0
    ) {
      notifOut.mergeWindowSec = config.notifications.mergeWindowSec;
    }
    if (typeof config.notifications.sound === "boolean") {
      notifOut.sound = config.notifications.sound;
    }
    if (Array.isArray(config.notifications.channels)) {
      const dedupedChannels = Array.from(
        new Set(
          config.notifications.channels
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
        ),
      );
      if (dedupedChannels.length > 0) {
        notifOut.channels = dedupedChannels;
      }
    }
    if (Array.isArray(config.notifications.levels)) {
      const cleanedLevels = normalizeNotificationLevels(
        config.notifications.levels,
      );
      if (
        cleanedLevels !== undefined &&
        (options?.preserveDefaults || !isDefaultNotificationLevels(cleanedLevels))
      ) {
        notifOut.levels = cleanedLevels;
      }
    }
    if (Object.keys(notifOut).length > 0) {
      out.notifications = notifOut;
    }
  }

  if (config.tools) {
    const toolsOut: Record<string, unknown> = {};
    if (config.tools.disabled && config.tools.disabled.length > 0) {
      const deduped = Array.from(
        new Set(
          config.tools.disabled
            .map((t) => t.trim())
            .filter((t) => t.length > 0),
        ),
      );
      if (deduped.length > 0) {
        toolsOut.disabled = deduped;
      }
    }
    for (const [k, v] of Object.entries(config.tools)) {
      if (k === "disabled" || v === undefined) {
        continue;
      }
      if (
        typeof v === "object" &&
        v !== null &&
        !Array.isArray(v) &&
        Object.keys(v as Record<string, unknown>).length === 0
      ) {
        continue;
      }
      toolsOut[k] = v;
    }
    if (Object.keys(toolsOut).length > 0) {
      out.tools = toolsOut as StoredToolsConfig;
    }
  }

  if (config.rules?.dirs && config.rules.dirs.length > 0) {
    const deduped = Array.from(
      new Set(
        config.rules.dirs.map((d) => d.trim()).filter((d) => d.length > 0),
      ),
    );
    if (deduped.length > 0) {
      out.rules = { dirs: deduped };
    }
  }

  if (config.keybindings && Object.keys(config.keybindings).length > 0) {
    const kbOut: Record<string, unknown> = {};
    const knownActions = new Set<string>(VALID_KEYBINDING_ACTIONS);
    for (const action of VALID_KEYBINDING_ACTIONS) {
      const normalized = normalizeKeybindingChord(config.keybindings[action]);
      if (
        normalized &&
        (options?.preserveDefaults ||
          !isRedundantBinding(config.keybindings, action, normalized))
      ) {
        kbOut[action] = normalized;
      }
    }
    for (const [k, v] of Object.entries(config.keybindings)) {
      if (!knownActions.has(k) && v !== undefined) {
        kbOut[k] = v;
      }
    }
    if (Object.keys(kbOut).length > 0) {
      out.keybindings = kbOut;
    }
  }

  const customSerializedUnifiedRoots = new Set<string>([
    "compaction",
    "promptCache",
    "keybindings",
    "tools",
  ]);
  for (const ns of UNIFIED_NAMESPACE_ROOTS) {
    if (customSerializedUnifiedRoots.has(ns)) {
      continue;
    }
    const val = (config as Record<string, unknown>)[ns];
    if (
      val &&
      typeof val === "object" &&
      (Array.isArray(val) ? val.length > 0 : Object.keys(val).length > 0)
    ) {
      out[ns] = val;
    }
  }

  if (config.hardGates && config.hardGates.length > 0) {
    out.hardGates = config.hardGates.map((rule) => ({
      ...(rule.id ? { id: rule.id } : {}),
      ...(rule.tool ? { tool: rule.tool } : {}),
      ...(rule.command ? { command: rule.command } : {}),
      ...(rule.pattern ? { pattern: rule.pattern } : {}),
      ...(rule.reason ? { reason: rule.reason } : {}),
    }));
  }

  if (Object.keys(out).length === 0) {
    return "{}\n";
  }
  return stringifyYaml(out);
}

/**
 * Resolves effective custom hard-gate rules by merging global config, repository
 * shared `.mira/config.yml`, and local project overrides (additive union so project
 * configs can never silently weaken global hard gates).
 */
export function resolveEffectiveHardGates(
  configStore: Pick<MiraConfigStore, "filePath" | "read"> | undefined,
  cwd?: string,
): readonly CustomHardGateRule[] {
  const merged: CustomHardGateRule[] = [];
  const seen = new Set<string>();
  const addRules = (rules: readonly CustomHardGateRule[] | undefined): void => {
    if (!rules || rules.length === 0) return;
    for (const rule of rules) {
      const key = JSON.stringify([
        rule.id ?? "",
        rule.tool ?? "",
        rule.command ?? "",
        rule.pattern ?? "",
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(rule);
    }
  };

  if (configStore) {
    try {
      addRules(configStore.read().hardGates);
    } catch {
      // Ignore unreadable global config
    }
  }

  if (cwd && cwd.trim().length > 0) {
    const miraHomeDir = configStore
      ? inferMiraHomeDir(configStore.filePath)
      : undefined;
    const candidatePaths = [
      projectConfigPath(cwd),
      legacyProjectLocalConfigPath(cwd),
      projectLocalConfigPath(cwd, miraHomeDir),
    ];
    for (const filePath of candidatePaths) {
      try {
        if (!fs.existsSync(filePath)) continue;
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = parseMiraConfig(raw);
        addRules(parsed.hardGates);
      } catch {
        // Ignore unreadable project config layer
      }
    }
  }

  return merged;
}

export class MiraConfigStore {
  readonly filePath: string;
  private readonly fileMode: number;
  private readonly preserveDefaults: boolean;
  private cached:
    | {
        readonly exists: boolean;
        readonly ino: number;
        readonly mtimeMs: number;
        readonly ctimeMs: number;
        readonly size: number;
        readonly config: MiraConfig;
      }
    | undefined;

  constructor(
    filePath = resolveDefaultMiraConfigPath(),
    options?: { readonly fileMode?: number; readonly preserveDefaults?: boolean },
  ) {
    this.filePath = filePath;
    this.fileMode = options?.fileMode ?? 0o600;
    this.preserveDefaults = options?.preserveDefaults ?? false;
  }

  read(): MiraConfig {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      this.cached = { exists: false, ino: 0, mtimeMs: 0, ctimeMs: 0, size: 0, config: {} };
      return this.cached.config;
    }

    if (
      this.cached?.exists &&
      this.cached.ino === stat.ino &&
      this.cached.mtimeMs === stat.mtimeMs &&
      this.cached.ctimeMs === stat.ctimeMs &&
      this.cached.size === stat.size
    ) {
      return this.cached.config;
    }

    const raw = fs.readFileSync(this.filePath, "utf8");
    const parsed = parseMiraConfig(raw);
    this.cached = {
      exists: true,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      config: parsed,
    };
    return parsed;
  }

  write(config: MiraConfig): void {
    assertNoPlaintextKeys(config);
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const serialized = serializeMiraConfig(config, {
      preserveDefaults: this.preserveDefaults,
    });
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    try {
      fs.writeFileSync(tmpPath, serialized, { mode: this.fileMode });
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Best-effort cleanup
      }
      throw err;
    }
    this.cached = undefined;
    notifyMiraConfigChanged(this.filePath);
  }

  invalidateCache(): void {
    this.cached = undefined;
    notifyMiraConfigChanged(this.filePath);
  }

  update(updater: (current: MiraConfig) => MiraConfig): MiraConfig {
    const next = updater(this.read());
    this.write(next);
    return next;
  }
}

const configChangeListeners = new Set<(filePath: string) => void>();

export function onMiraConfigChanged(
  listener: (filePath: string) => void,
): () => void {
  configChangeListeners.add(listener);
  return () => {
    configChangeListeners.delete(listener);
  };
}

function notifyMiraConfigChanged(filePath: string): void {
  for (const listener of configChangeListeners) {
    try {
      listener(filePath);
    } catch {
      // Ignore cache listener errors.
    }
  }
}
