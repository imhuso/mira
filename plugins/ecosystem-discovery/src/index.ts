import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import type { AgentRuntime } from "@mira/runtime-api";
import {
  CONTEXT_SOURCE_EXTENSION_POINT,
  MCP_SOURCE_EXTENSION_POINT,
  SKILL_SOURCE_EXTENSION_POINT,
  type ContextFileDescriptor,
  type ContextSourceProvider,
  type McpServerDescriptor,
  type McpSourceProvider,
  type SkillDescriptor,
  type SkillSourceProvider,
} from "@mira/tool-api";
import type { UiLanguage } from "@mira/ui-api";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const ecosystemDiscoverySettingsSchema = z.object({
  agentsMd: z
    .boolean()
    .default(true)
    .describe("自动加载工作区 AGENTS.md 指令链"),
  agentsSkills: z
    .boolean()
    .default(true)
    .describe("扫描 ~/.agents/skills 与 <repo>/.agents/skills 技能包"),
  claudeSkills: z
    .boolean()
    .default(true)
    .describe(
      "扫描 ~/.claude/skills、<repo>/.claude/skills 与已启用 Claude 插件内的技能包",
    ),
  runtimeSkills: z
    .boolean()
    .default(true)
    .describe("导入当前运行时的内置技能目录"),
  claudeMcp: z
    .boolean()
    .default(true)
    .describe(
      "自动识别 ~/.claude.json、已启用 Claude 插件与项目 .mcp.json 中的 MCP 服务",
    ),
  cursorMcp: z
    .boolean()
    .default(true)
    .describe("自动识别 ~/.cursor/mcp.json 与项目 .cursor/mcp.json 中的 MCP 服务"),
  runtimeMcp: z
    .boolean()
    .default(true)
    .describe("导入当前运行时的全局 MCP 配置"),
});

export type EcosystemDiscoverySettings = z.output<
  typeof ecosystemDiscoverySettingsSchema
>;

export interface EcosystemDiscoveryPluginOptions {
  readonly homeDir?: string;
}

interface EcosystemDiscoveryAppHost {
  forPlugin?(pluginId: string): { uiLanguage?(): UiLanguage };
  uiLanguage?(): UiLanguage;
}

const RUNTIME_SOURCE_LABELS: Record<
  UiLanguage,
  { readonly builtinRuntime: string }
> = {
  zh: { builtinRuntime: "内置运行时" },
  en: { builtinRuntime: "Built-in Runtime" },
};

function resolveUiLanguage(
  app: EcosystemDiscoveryAppHost | undefined,
): UiLanguage {
  const lang =
    app?.forPlugin?.("ecosystem-discovery")?.uiLanguage?.() ??
    app?.uiLanguage?.();
  return lang && lang in RUNTIME_SOURCE_LABELS ? lang : "zh";
}

function resolveRuntimeSourceLabel(
  runtime: AgentRuntime,
  language: UiLanguage,
): string {
  if (runtime.isBuiltin) {
    return RUNTIME_SOURCE_LABELS[language].builtinRuntime;
  }
  return runtime.displayName ?? runtime.id;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/;
const VALID_MCP_NAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Legacy external host-specific team orchestration skills whose serial waterfall
 * templates (`scout -> coder -> temp/<id>/batch.md`) are explicitly scoped to
 * third-party hosts and conflict with Mira's native `team-collaboration` rules.
 */
const LEGACY_HOST_ONLY_SKILL_NAMES = new Set(["omp-team", "team-core"]);

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

interface CachedJsonObjectEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly value: Record<string, unknown> | null;
}

const jsonObjectCache = new Map<string, CachedJsonObjectEntry>();
const MAX_JSON_OBJECT_CACHE = 512;

function readJsonObject(filePath: string): Record<string, unknown> | null {
  if (!filePath) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
  } catch {
    jsonObjectCache.delete(filePath);
    return null;
  }
  const cached = jsonObjectCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value;
  }
  let value: Record<string, unknown> | null = null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(raw);
    value = isRecord(parsed) ? parsed : null;
  } catch {
    value = null;
  }
  if (jsonObjectCache.size >= MAX_JSON_OBJECT_CACHE && !jsonObjectCache.has(filePath)) {
    const oldest = jsonObjectCache.keys().next().value;
    if (oldest !== undefined) jsonObjectCache.delete(oldest);
  }
  jsonObjectCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    value,
  });
  return value;
}

function sanitizeMcpServerName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  if (VALID_MCP_NAME_RE.test(trimmed)) return trimmed;
  const sanitized = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized && VALID_MCP_NAME_RE.test(sanitized) ? sanitized : null;
}

const CLAUDE_PLUGIN_ROOT_TOKEN = "$" + "{CLAUDE_PLUGIN_ROOT}";

function expandPluginRoot(raw: string, pluginRoot?: string): string {
  if (!pluginRoot) return raw;
  return raw.split(CLAUDE_PLUGIN_ROOT_TOKEN).join(pluginRoot);
}

function toStringRecord(
  raw: unknown,
  pluginRoot?: string,
): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") {
      out[k] = expandPluginRoot(v, pluginRoot);
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

interface ClaudeDisableRules {
  readonly serverNames: ReadonlySet<string>;
  readonly serverUrls: ReadonlySet<string>;
}

function loadClaudeSettingsInfo(
  homeDir: string,
  projectDirs: readonly string[],
): {
  readonly enabledPlugins: Record<string, boolean> | null;
  readonly disableRules: ClaudeDisableRules;
} {
  const serverNames = new Set<string>();
  const serverUrls = new Set<string>();
  let enabledPlugins: Record<string, boolean> | null = null;

  const collectDisableLists = (obj: Record<string, unknown> | null) => {
    if (!obj) return;
    if (Array.isArray(obj.disabledMcpjsonServers)) {
      for (const item of obj.disabledMcpjsonServers) {
        if (typeof item === "string" && item.trim()) {
          serverNames.add(item.trim());
        }
      }
    }
    if (Array.isArray(obj.disabledMcpServers)) {
      for (const item of obj.disabledMcpServers) {
        if (typeof item === "string" && item.trim()) {
          serverNames.add(item.trim());
        }
      }
    }
    if (Array.isArray(obj.deniedMcpServers)) {
      for (const item of obj.deniedMcpServers) {
        if (!isRecord(item)) continue;
        if (typeof item.serverName === "string" && item.serverName.trim()) {
          serverNames.add(item.serverName.trim());
        }
        if (typeof item.serverUrl === "string" && item.serverUrl.trim()) {
          serverUrls.add(item.serverUrl.trim().replace(/\/+$/, ""));
        }
      }
    }
  };

  const globalSettings = readJsonObject(
    path.join(homeDir, ".claude", "settings.json"),
  );
  if (globalSettings) {
    if (isRecord(globalSettings.enabledPlugins)) {
      const map: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(globalSettings.enabledPlugins)) {
        if (typeof v === "boolean") {
          map[k] = v;
        }
      }
      enabledPlugins = map;
    }
    collectDisableLists(globalSettings);
  }

  for (const dir of projectDirs) {
    collectDisableLists(
      readJsonObject(path.join(dir, ".claude", "settings.json")),
    );
    collectDisableLists(
      readJsonObject(path.join(dir, ".claude", "settings.local.json")),
    );
  }

  return {
    enabledPlugins,
    disableRules: { serverNames, serverUrls },
  };
}

interface InstalledClaudePlugin {
  readonly key: string;
  readonly shortName: string;
  readonly installPath: string;
}

function discoverEnabledClaudePlugins(
  homeDir: string,
  cwd: string,
  enabledPlugins: Record<string, boolean> | null,
): readonly InstalledClaudePlugin[] {
  const installedPath = path.join(
    homeDir,
    ".claude",
    "plugins",
    "installed_plugins.json",
  );
  const doc = readJsonObject(installedPath);
  if (!doc || !isRecord(doc.plugins)) {
    return [];
  }

  const resolvedCwd = cwd && cwd.trim().length > 0 ? path.resolve(cwd) : "";
  const results: InstalledClaudePlugin[] = [];

  for (const [pluginKey, rawEntries] of Object.entries(doc.plugins)) {
    if (enabledPlugins && enabledPlugins[pluginKey] === false) {
      continue;
    }
    const candidates = Array.isArray(rawEntries)
      ? rawEntries
      : isRecord(rawEntries)
        ? [rawEntries]
        : [];

    let selectedPath: string | undefined;
    for (const candidate of candidates) {
      if (!isRecord(candidate)) continue;
      const installPath =
        typeof candidate.installPath === "string"
          ? candidate.installPath.trim()
          : "";
      if (!installPath || !fs.existsSync(installPath)) continue;

      if (
        candidate.scope === "project" &&
        typeof candidate.projectPath === "string" &&
        candidate.projectPath.trim().length > 0
      ) {
        const projRoot = path.resolve(candidate.projectPath);
        if (
          !resolvedCwd ||
          (resolvedCwd !== projRoot &&
            !resolvedCwd.startsWith(`${projRoot}${path.sep}`))
        ) {
          continue;
        }
      }
      selectedPath = installPath;
      break;
    }

    if (!selectedPath) continue;

    const manifest = readJsonObject(
      path.join(selectedPath, ".claude-plugin", "plugin.json"),
    );
    const fallbackShort = pluginKey.split("@")[0]?.trim() || pluginKey;
    const shortName =
      typeof manifest?.name === "string" && manifest.name.trim().length > 0
        ? manifest.name.trim()
        : fallbackShort;

    results.push({
      key: pluginKey,
      shortName,
      installPath: selectedPath,
    });
  }

  return results;
}

function isClaudeServerDisabled(
  name: string,
  url: string | undefined,
  disableRules: ClaudeDisableRules,
  pluginShortName?: string,
): boolean {
  if (disableRules.serverNames.has(name)) return true;
  if (pluginShortName) {
    if (disableRules.serverNames.has(`${pluginShortName}:${name}`)) return true;
    if (disableRules.serverNames.has(`plugin:${pluginShortName}:${name}`)) {
      return true;
    }
  }
  if (url) {
    const cleanUrl = url.trim().replace(/\/+$/, "");
    if (disableRules.serverUrls.has(cleanUrl)) return true;
  }
  return false;
}

function parseMcpServersRecord(
  serversObj: Record<string, unknown>,
  options: {
    readonly sourceLabel: string;
    readonly sourcePath?: string;
    readonly inRepo: boolean;
    readonly pluginRoot?: string;
    readonly isDisabledByDefault?: (name: string, url?: string) => boolean;
  },
): McpServerDescriptor[] {
  const out: McpServerDescriptor[] = [];

  for (const [rawName, rawDef] of Object.entries(serversObj)) {
    const name = sanitizeMcpServerName(rawName);
    if (!name || !isRecord(rawDef)) continue;

    const rawType =
      typeof rawDef.type === "string"
        ? rawDef.type.trim().toLowerCase()
        : typeof rawDef.transport === "string"
          ? rawDef.transport.trim().toLowerCase()
          : "";

    const rawUrl =
      typeof rawDef.url === "string" && rawDef.url.trim().length > 0
        ? expandPluginRoot(rawDef.url.trim(), options.pluginRoot)
        : undefined;
    const rawCommand =
      typeof rawDef.command === "string" && rawDef.command.trim().length > 0
        ? expandPluginRoot(rawDef.command.trim(), options.pluginRoot)
        : undefined;
    const rawDescription =
      typeof rawDef.description === "string" && rawDef.description.trim().length > 0
        ? rawDef.description.trim()
        : undefined;

    const explicitEnabled =
      typeof rawDef.enabled === "boolean"
        ? rawDef.enabled
        : rawDef.disabled === true
          ? false
          : undefined;

    if (
      rawUrl &&
      (rawType === "" ||
        rawType === "http" ||
        rawType === "streamable-http" ||
        rawType === "streamable_http")
    ) {
      const headers = toStringRecord(rawDef.headers, options.pluginRoot);
      const disabledDefault =
        explicitEnabled === false ||
        Boolean(options.isDisabledByDefault?.(name, rawUrl));
      out.push({
        name,
        transport: "http",
        url: rawUrl,
        ...(headers ? { headers } : {}),
        ...(rawDescription ? { description: rawDescription } : {}),
        enabled: !disabledDefault,
        source: "compat",
        sourceLabel: options.sourceLabel,
        ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}),
        inRepo: options.inRepo,
      });
      continue;
    }

    if (rawCommand && (rawType === "" || rawType === "stdio")) {
      const args = Array.isArray(rawDef.args)
        ? rawDef.args
            .filter((x): x is string | number | boolean =>
              typeof x === "string" ||
              typeof x === "number" ||
              typeof x === "boolean",
            )
            .map((x) => expandPluginRoot(String(x), options.pluginRoot))
        : undefined;
      const env = toStringRecord(rawDef.env, options.pluginRoot);
      const serverCwd =
        typeof rawDef.cwd === "string" && rawDef.cwd.trim().length > 0
          ? expandPluginRoot(rawDef.cwd.trim(), options.pluginRoot)
          : undefined;
      const disabledDefault =
        explicitEnabled === false ||
        Boolean(options.isDisabledByDefault?.(name, undefined));
      out.push({
        name,
        transport: "stdio",
        command: rawCommand,
        ...(args && args.length > 0 ? { args } : {}),
        ...(env ? { env } : {}),
        ...(serverCwd ? { cwd: serverCwd } : {}),
        ...(rawDescription ? { description: rawDescription } : {}),
        enabled: !disabledDefault,
        source: "compat",
        sourceLabel: options.sourceLabel,
        ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}),
        inRepo: options.inRepo,
      });
    }
  }

  return out;
}

function readMcpJsonFile(
  filePath: string,
  options: {
    readonly sourceLabel: string;
    readonly inRepo: boolean;
    readonly pluginRoot?: string;
    readonly isDisabledByDefault?: (name: string, url?: string) => boolean;
  },
): McpServerDescriptor[] {
  const doc = readJsonObject(filePath);
  if (!doc) return [];
  const serversObj = isRecord(doc.mcpServers) ? doc.mcpServers : doc;
  if (!isRecord(serversObj)) return [];
  return parseMcpServersRecord(serversObj, {
    ...options,
    sourcePath: filePath,
  });
}

function extractFallbackDescription(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (
      !line ||
      line.startsWith("#") ||
      line.startsWith("```") ||
      line.startsWith(">")
    ) {
      continue;
    }
    return line.length > 240 ? `${line.slice(0, 237)}...` : line;
  }
  return "";
}

function scanDiscoveredSkillDir(
  dir: string,
  sourceLabel: string,
): SkillDescriptor[] {
  if (!dir || !fs.existsSync(dir)) {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const out: SkillDescriptor[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const baseDir = path.join(dir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(baseDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;

    const skillPath = path.join(baseDir, "SKILL.md");

    try {
      const stat = fs.statSync(skillPath);
      if (!stat.isFile()) continue;
      const cached = discoveredSkillMetaCache.get(skillPath);
      let name: string;
      let description: string;
      let hide: boolean | undefined;

      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size
      ) {
        name = cached.name;
        description = cached.description;
        hide = cached.hide;
      } else {
        const raw = fs.readFileSync(skillPath, "utf8");
        const match = FRONTMATTER_RE.exec(raw);
        name = entry.name;
        description = "";

        if (match) {
          try {
            const parsed = parseYaml(match[1] ?? "");
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const meta = parsed as Record<string, unknown>;
              if (typeof meta.name === "string" && meta.name.trim().length > 0) {
                name = meta.name.trim();
              }
              if (
                typeof meta.description === "string" &&
                meta.description.trim().length > 0
              ) {
                description = meta.description.trim();
              }
              if (typeof meta.hide === "boolean") {
                hide = meta.hide;
              } else if (typeof meta["disable-model-invocation"] === "boolean") {
                hide = meta["disable-model-invocation"];
              } else if (typeof meta.disableModelInvocation === "boolean") {
                hide = meta.disableModelInvocation;
              }
            }
          } catch {
            // Ignore invalid frontmatter and fall back to body summary.
          }
          if (!description) {
            description = extractFallbackDescription(match[2] ?? "");
          }
        } else {
          description = extractFallbackDescription(raw);
        }

        if (discoveredSkillMetaCache.size >= MAX_DISCOVERED_SKILL_CACHE) {
          const oldest = discoveredSkillMetaCache.keys().next().value;
          if (oldest !== undefined) discoveredSkillMetaCache.delete(oldest);
        }
        discoveredSkillMetaCache.set(skillPath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          name,
          description,
          ...(hide !== undefined ? { hide } : {}),
        });
      }

      if (LEGACY_HOST_ONLY_SKILL_NAMES.has(name.trim().toLowerCase())) {
        continue;
      }

      out.push({
        name,
        description,
        filePath: skillPath,
        baseDir,
        source: "compat",
        sourceLabel,
        ...(hide !== undefined ? { hide } : {}),
      });
    } catch {
      // Skip unreadable or missing skill files without failing discovery.
    }
  }

  return out;
}

interface CachedDiscoveredSkillMeta {
  readonly mtimeMs: number;
  readonly size: number;
  readonly name: string;
  readonly description: string;
  readonly hide?: boolean;
}

const discoveredSkillMetaCache = new Map<string, CachedDiscoveredSkillMeta>();
const MAX_DISCOVERED_SKILL_CACHE = 512;

function findGitBoundaryRoot(startDir: string): string {
  let cursor = startDir;
  while (true) {
    if (fs.existsSync(path.join(cursor, ".git"))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return startDir;
    }
    cursor = parent;
  }
}

function listDirsFromGitRootToCwd(cwd: string): readonly string[] {
  if (!cwd || cwd.trim().length === 0) {
    return [];
  }
  const resolvedCwd = path.resolve(cwd);
  if (!fs.existsSync(resolvedCwd)) {
    return [];
  }
  const boundaryRoot = findGitBoundaryRoot(resolvedCwd);
  const dirs: string[] = [];
  let cursor = resolvedCwd;
  while (true) {
    dirs.push(cursor);
    if (cursor === boundaryRoot) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  // Outer-to-inner ordering (repo root -> cwd), so inner overrides outer.
  dirs.reverse();
  return dirs;
}

const agentsMdFileCache = new Map<
  string,
  { readonly mtimeMs: number; readonly size: number; readonly content: string }
>();
const MAX_AGENTS_MD_CACHE = 256;

function scanAgentsMdChain(cwd: string): ContextFileDescriptor[] {
  const dirs = listDirsFromGitRootToCwd(cwd);
  if (dirs.length === 0) {
    return [];
  }

  const out: ContextFileDescriptor[] = [];
  for (const dir of dirs) {
    const file = path.join(dir, "AGENTS.md");
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      const cached = agentsMdFileCache.get(file);
      let content: string;
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        content = cached.content;
      } else {
        content = fs.readFileSync(file, "utf8");
        if (agentsMdFileCache.size >= MAX_AGENTS_MD_CACHE && !agentsMdFileCache.has(file)) {
          const oldest = agentsMdFileCache.keys().next().value;
          if (oldest !== undefined) agentsMdFileCache.delete(oldest);
        }
        agentsMdFileCache.set(file, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          content,
        });
      }
      if (content.trim().length === 0) continue;
      out.push({
        path: file,
        content,
        source: "compat",
        sourceLabel: "AGENTS.md",
      });
    } catch {
      // Skip missing or unreadable AGENTS.md.
    }
  }
  return out;
}

export function createEcosystemDiscoveryPlugin(
  options: EcosystemDiscoveryPluginOptions = {},
): PluginManifest<typeof ecosystemDiscoverySettingsSchema> {
  const homeDir = options.homeDir ?? os.homedir();
  return definePlugin({
    id: "ecosystem-discovery",
    name: "外部生态发现",
    description:
      "只读发现本机其他编码工具已有的技能包、MCP 服务与工作区 AGENTS.md 指令链，无需搬迁即可在 Mira 中统一查看与开关。",
    version: "0.2.0",
    author: "Mira",
    builtin: true,
    extensionPoints: [
      SKILL_SOURCE_EXTENSION_POINT,
      MCP_SOURCE_EXTENSION_POINT,
      CONTEXT_SOURCE_EXTENSION_POINT,
    ],
    readme: { en: pluginReadme, zh: pluginReadmeZh },
    api: "^1",
    essential: false,
    settings: ecosystemDiscoverySettingsSchema,
    apply(ctx) {
      let settings: EcosystemDiscoverySettings = ctx.config;
      ctx.onConfig((next) => {
        settings = next;
      });

      const skillSource: SkillSourceProvider = {
        id: "ecosystem-discovery",
        async listSkills(cwd: string) {
          const byName = new Map<string, SkillDescriptor>();

          if (settings.runtimeSkills) {
            const runtime = ctx.tryService<AgentRuntime>("runtime");
            if (typeof runtime?.listBuiltinSkills === "function") {
              try {
                const runtimeSkills = await runtime.listBuiltinSkills(cwd);
                const label = resolveRuntimeSourceLabel(
                  runtime,
                  resolveUiLanguage(ctx.tryService<EcosystemDiscoveryAppHost>("app")),
                );
                for (const rs of runtimeSkills) {
                  byName.set(rs.name, {
                    name: rs.name,
                    description: rs.description,
                    filePath: rs.filePath,
                    baseDir: rs.baseDir,
                    source: "runtime",
                    sourceLabel: label,
                    ...(rs.hide !== undefined ? { hide: rs.hide } : {}),
                  });
                }
              } catch {
                // Ignore runtime skill scan failure so other sources still load.
              }
            }
          }

          const projectDirs = listDirsFromGitRootToCwd(cwd);

          if (settings.claudeSkills) {
            const { enabledPlugins } = loadClaudeSettingsInfo(
              homeDir,
              projectDirs,
            );
            const claudePlugins = discoverEnabledClaudePlugins(
              homeDir,
              cwd,
              enabledPlugins,
            );
            for (const plugin of claudePlugins) {
              for (const s of scanDiscoveredSkillDir(
                path.join(plugin.installPath, "skills"),
                `Claude (${plugin.shortName})`,
              )) {
                byName.set(s.name, s);
              }
            }

            for (const s of scanDiscoveredSkillDir(
              path.join(homeDir, ".claude", "skills"),
              "Claude (~/.claude)",
            )) {
              byName.set(s.name, s);
            }
            for (const dir of projectDirs) {
              for (const s of scanDiscoveredSkillDir(
                path.join(dir, ".claude", "skills"),
                "Claude (.claude)",
              )) {
                byName.set(s.name, s);
              }
            }
          }

          if (settings.agentsSkills) {
            for (const s of scanDiscoveredSkillDir(
              path.join(homeDir, ".agents", "skills"),
              "Agents (~/.agents)",
            )) {
              byName.set(s.name, s);
            }
            for (const dir of projectDirs) {
              for (const s of scanDiscoveredSkillDir(
                path.join(dir, ".agents", "skills"),
                "Agents (.agents)",
              )) {
                byName.set(s.name, s);
              }
            }
          }

          return [...byName.values()];
        },
      };

      const mcpSource: McpSourceProvider = {
        id: "ecosystem-discovery",
        listMcpServers(cwd: string) {
          const byName = new Map<string, McpServerDescriptor>();
          const projectDirs = listDirsFromGitRootToCwd(cwd);

          if (settings.runtimeMcp) {
            const runtime = ctx.tryService<AgentRuntime>("runtime");
            if (typeof runtime?.listBuiltinMcpServers === "function") {
              try {
                const runtimeServers = runtime.listBuiltinMcpServers(cwd);
                const label = resolveRuntimeSourceLabel(
                  runtime,
                  resolveUiLanguage(ctx.tryService<EcosystemDiscoveryAppHost>("app")),
                );
                for (const srv of runtimeServers) {
                  const cleanName = sanitizeMcpServerName(srv.name);
                  if (!cleanName) continue;
                  const transport =
                    srv.transport ??
                    (typeof srv.url === "string" && srv.url.length > 0
                      ? "http"
                      : "stdio");
                  byName.set(cleanName, {
                    name: cleanName,
                    transport,
                    ...(srv.command ? { command: srv.command } : {}),
                    ...(srv.args ? { args: srv.args } : {}),
                    ...(srv.url ? { url: srv.url } : {}),
                    ...(srv.env ? { env: srv.env } : {}),
                    ...(srv.headers ? { headers: srv.headers } : {}),
                    ...(srv.cwd ? { cwd: srv.cwd } : {}),
                    enabled: true,
                    source: "runtime",
                    sourceLabel: label,
                    inRepo: false,
                  });
                }
              } catch {
                // Ignore runtime MCP scan failure so other sources still load.
              }
            }
          }

          if (settings.claudeMcp) {
            const { enabledPlugins, disableRules } = loadClaudeSettingsInfo(
              homeDir,
              projectDirs,
            );

            // 1. Enabled Claude plugins (<installPath>/.mcp.json & inline plugin.json mcpServers)
            const claudePlugins = discoverEnabledClaudePlugins(
              homeDir,
              cwd,
              enabledPlugins,
            );
            for (const plugin of claudePlugins) {
              const label = `Claude (${plugin.shortName})`;
              const isDisabled = (name: string, url?: string) =>
                isClaudeServerDisabled(
                  name,
                  url,
                  disableRules,
                  plugin.shortName,
                );

              const manifestPath = path.join(
                plugin.installPath,
                ".claude-plugin",
                "plugin.json",
              );
              const manifest = readJsonObject(manifestPath);
              if (manifest && isRecord(manifest.mcpServers)) {
                for (const srv of parseMcpServersRecord(manifest.mcpServers, {
                  sourceLabel: label,
                  sourcePath: manifestPath,
                  inRepo: false,
                  pluginRoot: plugin.installPath,
                  isDisabledByDefault: isDisabled,
                })) {
                  byName.set(srv.name, srv);
                }
              } else if (
                manifest &&
                typeof manifest.mcpServers === "string" &&
                manifest.mcpServers.trim().length > 0
              ) {
                const customPath = path.resolve(
                  plugin.installPath,
                  manifest.mcpServers.trim(),
                );
                for (const srv of readMcpJsonFile(customPath, {
                  sourceLabel: label,
                  inRepo: false,
                  pluginRoot: plugin.installPath,
                  isDisabledByDefault: isDisabled,
                })) {
                  byName.set(srv.name, srv);
                }
              }

              for (const srv of readMcpJsonFile(
                path.join(plugin.installPath, ".mcp.json"),
                {
                  sourceLabel: label,
                  inRepo: false,
                  pluginRoot: plugin.installPath,
                  isDisabledByDefault: isDisabled,
                },
              )) {
                byName.set(srv.name, srv);
              }
            }

            // 2. ~/.claude.json global mcpServers + matching project mcpServers
            const claudeJsonPath = path.join(homeDir, ".claude.json");
            const claudeJson = readJsonObject(claudeJsonPath);
            if (claudeJson) {
              if (isRecord(claudeJson.mcpServers)) {
                for (const srv of parseMcpServersRecord(claudeJson.mcpServers, {
                  sourceLabel: "Claude (~/.claude.json)",
                  sourcePath: claudeJsonPath,
                  inRepo: false,
                  isDisabledByDefault: (name, url) =>
                    isClaudeServerDisabled(name, url, disableRules),
                })) {
                  byName.set(srv.name, srv);
                }
              }

              if (isRecord(claudeJson.projects) && projectDirs.length > 0) {
                for (const dir of projectDirs) {
                  const projEntry = claudeJson.projects[dir];
                  if (!isRecord(projEntry)) continue;
                  const projDisabled = new Set<string>(
                    Array.isArray(projEntry.disabledMcpServers)
                      ? projEntry.disabledMcpServers.filter(
                          (x): x is string => typeof x === "string",
                        )
                      : [],
                  );
                  if (Array.isArray(projEntry.disabledMcpjsonServers)) {
                    for (const x of projEntry.disabledMcpjsonServers) {
                      if (typeof x === "string") projDisabled.add(x);
                    }
                  }
                  if (isRecord(projEntry.mcpServers)) {
                    for (const srv of parseMcpServersRecord(
                      projEntry.mcpServers,
                      {
                        sourceLabel: "Claude (~/.claude.json)",
                        sourcePath: claudeJsonPath,
                        inRepo: false,
                        isDisabledByDefault: (name, url) =>
                          projDisabled.has(name) ||
                          isClaudeServerDisabled(name, url, disableRules),
                      },
                    )) {
                      byName.set(srv.name, srv);
                    }
                  }
                }
              }
            }
          }

          if (settings.cursorMcp) {
            for (const srv of readMcpJsonFile(
              path.join(homeDir, ".cursor", "mcp.json"),
              {
                sourceLabel: "Cursor (~/.cursor)",
                inRepo: false,
              },
            )) {
              byName.set(srv.name, srv);
            }

            for (const dir of projectDirs) {
              for (const srv of readMcpJsonFile(
                path.join(dir, ".cursor", "mcp.json"),
                {
                  sourceLabel: "Cursor (.cursor)",
                  inRepo: true,
                },
              )) {
                byName.set(srv.name, srv);
              }
            }
          }

          if (settings.claudeMcp && projectDirs.length > 0) {
            const { disableRules } = loadClaudeSettingsInfo(
              homeDir,
              projectDirs,
            );
            for (const dir of projectDirs) {
              for (const srv of readMcpJsonFile(path.join(dir, ".mcp.json"), {
                sourceLabel: "Project (.mcp.json)",
                inRepo: true,
                isDisabledByDefault: (name, url) =>
                  isClaudeServerDisabled(name, url, disableRules),
              })) {
                byName.set(srv.name, srv);
              }
            }
          }

          return [...byName.values()];
        },
      };

      const contextSource: ContextSourceProvider = {
        id: "ecosystem-discovery",
        listContextFiles(cwd: string) {
          if (!settings.agentsMd) {
            return [];
          }
          return scanAgentsMdChain(cwd);
        },
      };

      ctx.contribute(SKILL_SOURCE_EXTENSION_POINT, skillSource);
      ctx.contribute(MCP_SOURCE_EXTENSION_POINT, mcpSource);
      ctx.contribute(CONTEXT_SOURCE_EXTENSION_POINT, contextSource);
    },
  });
}

export const ecosystemDiscoveryPlugin: PluginManifest<
  typeof ecosystemDiscoverySettingsSchema
> = createEcosystemDiscoveryPlugin();
