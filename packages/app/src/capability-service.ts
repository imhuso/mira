import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelRef,
  PermissionMode,
  RuntimeContextFile,
  RuntimeMcpLoginResult,
  RuntimeMcpProbeResult,
  RuntimeMcpServerSpec,
  RuntimeSessionTool,
  RuntimeSkillSpec,
} from "@mira/runtime-api";
import {
  CONTEXT_SOURCE_EXTENSION_POINT,
  MCP_SOURCE_EXTENSION_POINT,
  SKILL_SOURCE_EXTENSION_POINT,
  TOOL_EXTENSION_POINT,
  type CapabilitySource,
  type ConfigScope,
  type ContextFileDescriptor,
  type ContextSourceProvider,
  type McpServerDescriptor,
  type McpSourceProvider,
  type McpTransport,
  type McpTrustState,
  type SkillDescriptor,
  type SkillSourceProvider,
  type ToolDefinition,
  type ToolDisplayMetadata,
  type ToolListContext,
  type ToolProvider,
} from "@mira/tool-api";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { LayeredConfigService } from "./config/index.ts";
import { openSystemBrowserUrl } from "./system-browser.ts";
import { compilePathGlob } from "./path-glob.ts";
import {
  canonicalizeContextPath,
  discoverContextFiles,
  listDirsFromGitRootToCwd,
  type ContextListEntry,
  type ContextSkippedEntry,
} from "./context-loader.ts";
import {
  expandHomePath,
  externalProjectConfigPath,
  externalProjectSkillsDir,
  globalSkillsDir,
  isValidPermissionMode,
  legacyProjectLocalConfigPath,
  MiraConfigStore,
  projectConfigPath,
  projectSkillsDir,
  resolveDefaultMiraTrustPath,
  resolveMiraHomeDir,
  type MiraConfig,
  type StoredMcpConfig,
  type StoredMcpServerConfig,
} from "./mira-config.ts";
import { parseModelRefString } from "./model-service.ts";
import { resolveLayeredConfigService } from "./parity-config.ts";
import type { RuntimeService } from "./runtime-service.ts";
import {
  createSecretService,
  SECRET_REF_PREFIX,
  secretRefForId,
  type SecretService,
} from "./secret-store.ts";
import { AppError } from "./session-service.ts";
import { discoverSkillsInDir } from "./skill-loader.ts";

export const CAPABILITY_UPDATED_TOPIC = "capability.updated";
export const MCP_OAUTH_URL_TOPIC = "mcp.oauth.url";

export interface WorkspaceTrustEntry {
  readonly fingerprint: string;
  readonly trustedAt: string;
}

export interface WorkspaceTrustStatus {
  readonly cwd: string;
  readonly required: boolean;
  readonly trusted: boolean;
  readonly fingerprint: string | null;
  readonly untrustedServers: readonly string[];
}

export type McpAuthMode = "none" | "bearer" | "headers" | "oauth";

export interface McpServerListEntry {
  readonly name: string;
  readonly transport: McpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly serverCwd?: string;
  readonly description?: string;
  readonly source: CapabilitySource;
  readonly sourceLabel: string;
  readonly sourcePath?: string;
  readonly inRepo?: boolean;
  readonly enabled: boolean;
  readonly disabledBy?: CapabilitySource;
  readonly trustState: McpTrustState;
  readonly authMode?: McpAuthMode;
  readonly supportsOAuth?: boolean;
  readonly hasStoredAuth?: boolean;
  readonly disabledTools?: readonly string[];
}

export interface SkillListEntry {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir: string;
  readonly source: CapabilitySource;
  readonly sourceLabel: string;
  readonly hide?: boolean;
  readonly enabled: boolean;
  readonly disabledBy?: ConfigScope;
}

export interface SkillDetailView extends SkillListEntry {
  readonly content: string;
}

export interface PluginToolSummary {
  readonly providerId: string;
  readonly name: string;
  readonly description: string;
  readonly readOnlyHint?: boolean;
}

export interface RuleFileEntry {
  readonly name: string;
  readonly relativePath: string;
  readonly filePath: string;
  readonly dir: string;
  readonly source: ConfigScope;
  /** Optional glob patterns parsed from frontmatter (`globs: [...]` or comma-separated). */
  readonly globs?: readonly string[];
  /** Optional agent role filter parsed from frontmatter (`roles: [...]`). */
  readonly roles?: readonly string[];
  /** When `true`, rule applies unconditionally regardless of globs/roles. */
  readonly alwaysApply?: boolean;
  readonly description?: string;
}

export interface RulesSummaryView {
  readonly dirs: readonly string[];
  readonly entries?: readonly {
    readonly dir: string;
    readonly source: ConfigScope;
  }[];
  readonly files: readonly RuleFileEntry[];
}

export interface CapabilitySummary {
  readonly cwd: string | null;
  readonly mcpServers: readonly McpServerListEntry[];
  readonly skills: readonly SkillListEntry[];
  readonly contextFiles: readonly Omit<ContextFileDescriptor, "content">[];
  readonly ruleDirs: readonly string[];
  readonly ruleFiles: readonly RuleFileEntry[];
  readonly pluginTools: readonly PluginToolSummary[];
  readonly trust: WorkspaceTrustStatus | null;
}

export interface AddMcpServerInput {
  readonly name: string;
  readonly transport: McpTransport;
  readonly scope?: ConfigScope;
  readonly cwd?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly serverCwd?: string;
  /** Optional bearer/API token stored in keychain and wired as Authorization header (for HTTP) or env var. */
  readonly bearerToken?: string;
}

export interface ResolvedSessionCapabilities {
  readonly mcpServers: readonly RuntimeMcpServerSpec[];
  readonly skills: readonly RuntimeSkillSpec[];
  readonly contextFiles: readonly RuntimeContextFile[];
  readonly tools: readonly RuntimeSessionTool[];
  readonly permissionMode?: PermissionMode;
  readonly model?: ModelRef;
}

export interface DiscoveredSkillSourceSummary {
  readonly source: CapabilitySource;
  readonly sourceLabel: string;
  readonly count: number;
  readonly enabledCount: number;
  readonly directories: readonly string[];
}

export interface ContextListResult {
  readonly cwd: string | null;
  readonly files: readonly ContextListEntry[];
  readonly skipped: readonly ContextSkippedEntry[];
  readonly totalChars: number;
  readonly skillSources: readonly DiscoveredSkillSourceSummary[];
  readonly subagentPreview?: {
    readonly files: readonly Omit<ContextListEntry, "content">[];
    readonly totalChars: number;
  };
}

export interface WorkspaceCapabilityServiceOptions {
  readonly configStore?: MiraConfigStore;
  readonly secrets?: SecretService;
  readonly miraHomeDir?: string;
  readonly homeDir?: string;
  readonly trustFilePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly openExternalUrl?: (url: string) => void | Promise<void>;
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function sortStringRecord(
  rec: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!rec) return undefined;
  const keys = Object.keys(rec).sort();
  if (keys.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const k of keys) {
    out[k] = rec[k]!;
  }
  return out;
}

export function computeWorkspaceMcpFingerprint(
  servers: Readonly<Record<string, StoredMcpServerConfig>>,
): string | null {
  const names = Object.keys(servers).sort();
  if (names.length === 0) {
    return null;
  }
  const normalized = names.map((name) => {
    const s = servers[name]!;
    return {
      name,
      transport: s.transport,
      command: s.command ?? null,
      args: s.args ?? [],
      url: s.url ?? null,
      env: sortStringRecord(s.env) ?? {},
      headers: sortStringRecord(s.headers) ?? {},
      cwd: s.cwd ?? null,
    };
  });
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export class WorkspaceTrustStore {
  readonly filePath: string;

  constructor(filePath = resolveDefaultMiraTrustPath()) {
    this.filePath = filePath;
  }

  private readAll(): Record<string, WorkspaceTrustEntry> {
    if (!fs.existsSync(this.filePath)) {
      return {};
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = parseYaml(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      const workspaces = (parsed as Record<string, unknown>).workspaces;
      if (
        !workspaces ||
        typeof workspaces !== "object" ||
        Array.isArray(workspaces)
      ) {
        return {};
      }
      const out: Record<string, WorkspaceTrustEntry> = {};
      for (const [k, v] of Object.entries(
        workspaces as Record<string, unknown>,
      )) {
        if (
          v &&
          typeof v === "object" &&
          !Array.isArray(v) &&
          typeof (v as Record<string, unknown>).fingerprint === "string"
        ) {
          out[k] = {
            fingerprint: (v as Record<string, unknown>).fingerprint as string,
            trustedAt:
              typeof (v as Record<string, unknown>).trustedAt === "string"
                ? ((v as Record<string, unknown>).trustedAt as string)
                : "",
          };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeAll(entries: Record<string, WorkspaceTrustEntry>): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      this.filePath,
      stringifyYaml({ workspaces: entries }),
      { mode: 0o600 },
    );
  }

  get(cwd: string): WorkspaceTrustEntry | undefined {
    const key = canonicalizePath(cwd);
    return this.readAll()[key];
  }

  set(cwd: string, fingerprint: string): WorkspaceTrustEntry {
    const key = canonicalizePath(cwd);
    const all = this.readAll();
    const entry: WorkspaceTrustEntry = {
      fingerprint,
      trustedAt: new Date().toISOString(),
    };
    all[key] = entry;
    this.writeAll(all);
    return entry;
  }

  delete(cwd: string): void {
    const key = canonicalizePath(cwd);
    const all = this.readAll();
    if (key in all) {
      delete all[key];
      this.writeAll(all);
    }
  }
}

const SOURCE_PRIORITY: Readonly<Record<CapabilitySource, number>> = {
  runtime: 1,
  compat: 2,
  plugin: 3,
  global: 4,
  project: 5,
  local: 6,
};

function defaultSourceLabel(source: CapabilitySource): string {
  switch (source) {
    case "global":
      return "Global";
    case "project":
      return "Project";
    case "local":
      return "Local";
    case "plugin":
      return "Plugin";
    case "compat":
      return "Compat";
    case "runtime":
      return "Runtime";
  }
}

const SECRET_TOKEN_RE = /secret:\/\/([A-Za-z0-9._:-]+)/g;
const ENV_TOKEN_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const RULE_DOC_EXTS = new Set([".md", ".mdx", ".mdc", ".txt"]);
const RULE_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
]);
const MAX_RULE_SCAN_DEPTH = 4;
const MAX_RULE_FILES = 200;

function normalizeRuleDirForStorage(rawDir: string, cwd?: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed) return "";
  if (cwd && cwd.trim().length > 0) {
    const resolvedCwd = path.resolve(cwd);
    const expanded = expandHomePath(trimmed);
    const candidate = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(resolvedCwd, expanded);
    const rel = path.relative(resolvedCwd, candidate);
    if (rel === "" || rel === ".") {
      return ".";
    }
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/").replace(/\/+$/, "");
    }
  }
  return trimmed.replace(/\/+$/, "") || "/";
}

function parseFrontmatterStringList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  return trimmed
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function parseRuleFrontmatter(filePath: string): {
  readonly globs?: readonly string[];
  readonly roles?: readonly string[];
  readonly alwaysApply?: boolean;
  readonly description?: string;
} {
  let content: string;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > 256 * 1024) return {};
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return {};
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match?.[1]) return {};

  let globs: string[] | undefined;
  let roles: string[] | undefined;
  let alwaysApply: boolean | undefined;
  let description: string | undefined;
  let activeListKey: "globs" | "roles" | null = null;

  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (activeListKey && trimmed.startsWith("- ")) {
      const val = trimmed.slice(2).trim().replace(/^["']|["']$/g, "");
      if (val) {
        if (activeListKey === "globs") {
          globs = [...(globs ?? []), val];
        } else {
          roles = [...(roles ?? []), val];
        }
      }
      continue;
    }
    activeListKey = null;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (key === "globs") {
      if (!val) {
        activeListKey = "globs";
        globs = [];
      } else {
        globs = parseFrontmatterStringList(val);
      }
    } else if (key === "roles") {
      if (!val) {
        activeListKey = "roles";
        roles = [];
      } else {
        roles = parseFrontmatterStringList(val);
      }
    } else if (key === "alwaysApply") {
      if (val === "true") alwaysApply = true;
      else if (val === "false") alwaysApply = false;
    } else if (key === "description" && val) {
      description = val.replace(/^["']|["']$/g, "");
    }
  }

  return {
    ...(globs && globs.length > 0 ? { globs } : {}),
    ...(roles && roles.length > 0 ? { roles } : {}),
    ...(alwaysApply !== undefined ? { alwaysApply } : {}),
    ...(description ? { description } : {}),
  };
}

function ruleGlobToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  return compilePathGlob(normalized, { mode: "exact", caseInsensitive: false });
}

export function matchesRuleContext(
  rule: RuleFileEntry,
  context: { readonly role?: string; readonly paths?: readonly string[] },
): boolean {
  if (rule.alwaysApply) return true;
  if (rule.roles && rule.roles.length > 0) {
    const role = context.role?.trim().toLowerCase();
    if (!role || !rule.roles.some((r) => r.trim().toLowerCase() === role)) {
      return false;
    }
  }
  if (rule.globs && rule.globs.length > 0) {
    const paths = context.paths ?? [];
    if (paths.length === 0) return false;
    const regexes = rule.globs.map(ruleGlobToRegExp);
    const anyHit = paths.some((p) => {
      const clean = p.replace(/\\/g, "/").replace(/^\.\//, "");
      return regexes.some((rx) => rx.test(clean));
    });
    if (!anyHit) return false;
  }
  return true;
}

function scanRuleDirectory(
  rootDir: string,
  configuredDir: string,
  source: ConfigScope,
  resolvedCwd: string | undefined,
  seenCanonical: Set<string>,
  out: RuleFileEntry[],
): void {
  const walk = (currentDir: string, depth: number) => {
    if (depth > MAX_RULE_SCAN_DEPTH || out.length >= MAX_RULE_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= MAX_RULE_FILES) return;
      if (entry.isDirectory()) {
        if (RULE_SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(currentDir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!RULE_DOC_EXTS.has(ext)) continue;
        const fullPath = path.join(currentDir, entry.name);
        const canon = canonicalizePath(fullPath);
        if (seenCanonical.has(canon)) continue;
        seenCanonical.add(canon);

        let relativePath = fullPath;
        if (resolvedCwd) {
          const rel = path.relative(resolvedCwd, fullPath);
          if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
            relativePath = rel.split(path.sep).join("/");
          }
        }
        const meta = parseRuleFrontmatter(fullPath);
        out.push({
          name: entry.name,
          relativePath,
          filePath: fullPath,
          dir: configuredDir,
          source,
          ...meta,
        });
      }
    }
  };
  walk(rootDir, 0);
}

export class WorkspaceCapabilityService {
  private readonly kernel: Kernel;
  readonly configStore: MiraConfigStore;
  readonly secrets: SecretService;
  readonly trustStore: WorkspaceTrustStore;
  private readonly miraHomeDir: string;
  private readonly homeDir: string;
  private readonly envSource: Readonly<Record<string, string | undefined>>;
  private readonly openExternalUrl?: (url: string) => void | Promise<void>;
  private readonly unsubContributions: () => void;

  constructor(kernel: Kernel, options: WorkspaceCapabilityServiceOptions = {}) {
    this.kernel = kernel;
    this.configStore =
      options.configStore ??
      kernel.services.tryGet<MiraConfigStore>("mira.config.store") ??
      new MiraConfigStore();
    this.secrets =
      options.secrets ??
      kernel.services.tryGet<SecretService>("secrets") ??
      createSecretService();
    this.miraHomeDir =
      options.miraHomeDir ??
      (options.configStore
        ? path.dirname(options.configStore.filePath)
        : resolveMiraHomeDir());
    this.homeDir = options.homeDir ?? os.homedir();
    this.trustStore = new WorkspaceTrustStore(
      options.trustFilePath ?? path.join(this.miraHomeDir, "trust.yml"),
    );
    this.envSource = options.env ?? process.env;
    this.openExternalUrl = options.openExternalUrl;

    if (!kernel.services.has("secrets")) {
      kernel.services.register("secrets", this.secrets);
    }
    if (!kernel.services.has("mira.config.store")) {
      kernel.services.register("mira.config.store", this.configStore);
    }
    if (!kernel.services.has("capabilities")) {
      kernel.services.register("capabilities", this);
    }

    this.unsubContributions = kernel.contributions.onChange((point) => {
      if (
        point === TOOL_EXTENSION_POINT ||
        point === SKILL_SOURCE_EXTENSION_POINT ||
        point === MCP_SOURCE_EXTENSION_POINT ||
        point === CONTEXT_SOURCE_EXTENSION_POINT
      ) {
        this.emitUpdated(undefined);
      }
    });
  }

  dispose(): void {
    this.unsubContributions();
  }

  private emitUpdated(cwd?: string): void {
    this.kernel.events.emit(CAPABILITY_UPDATED_TOPIC, {
      ...(cwd ? { cwd } : {}),
    });
  }

  private readonly scopeStoreCache = new Map<string, MiraConfigStore>();

  private getScopeStore(scope: ConfigScope, cwd?: string): MiraConfigStore {
    if (scope === "global") {
      return this.configStore;
    }
    if (!cwd || cwd.trim().length === 0) {
      throw new AppError(
        "WORKSPACE_REQUIRED",
        -32602,
        `Scope "${scope}" requires a workspace directory ("cwd")`,
        { scope },
      );
    }
    const targetPath =
      scope === "project"
        ? projectConfigPath(cwd)
        : externalProjectConfigPath(cwd, this.miraHomeDir);
    let cached = this.scopeStoreCache.get(targetPath);
    if (!cached) {
      cached = new MiraConfigStore(targetPath, {
        fileMode: scope === "project" ? 0o644 : 0o600,
        preserveDefaults: true,
      });
      if (this.scopeStoreCache.size >= 128) {
        const oldest = this.scopeStoreCache.keys().next().value;
        if (oldest !== undefined) this.scopeStoreCache.delete(oldest);
      }
      this.scopeStoreCache.set(targetPath, cached);
    }
    return cached;
  }

  private readLegacyInRepoLocalConfig(cwd?: string): MiraConfig {
    if (!cwd || cwd.trim().length === 0) {
      return {};
    }
    const legacyPath = legacyProjectLocalConfigPath(cwd);
    if (!fs.existsSync(legacyPath)) {
      return {};
    }
    let cached = this.scopeStoreCache.get(legacyPath);
    if (!cached) {
      cached = new MiraConfigStore(legacyPath, {
        fileMode: 0o600,
        preserveDefaults: true,
      });
      this.scopeStoreCache.set(legacyPath, cached);
    }
    return cached.read();
  }

  readLayeredConfigs(cwd?: string): {
    readonly global: MiraConfig;
    readonly project: MiraConfig;
    readonly local: MiraConfig;
    readonly legacyInRepoLocal: MiraConfig;
    readonly externalLocal: MiraConfig;
  } {
    const globalCfg = this.configStore.read();
    if (!cwd || cwd.trim().length === 0) {
      return {
        global: globalCfg,
        project: {},
        local: {},
        legacyInRepoLocal: {},
        externalLocal: {},
      };
    }
    const projectCfg = this.getScopeStore("project", cwd).read();
    const legacyLocalCfg = this.readLegacyInRepoLocalConfig(cwd);
    const externalLocalCfg = this.getScopeStore("local", cwd).read();
    const mergedMcp =
      legacyLocalCfg.mcp || externalLocalCfg.mcp
        ? (() => {
            const mergedDisabledTools: Record<string, string[]> = {};
            const mergedEnabledTools: Record<string, string[]> = {};
            const serverKeys = new Set([
              ...Object.keys(legacyLocalCfg.mcp?.disabledTools ?? {}),
              ...Object.keys(legacyLocalCfg.mcp?.enabledTools ?? {}),
              ...Object.keys(externalLocalCfg.mcp?.disabledTools ?? {}),
              ...Object.keys(externalLocalCfg.mcp?.enabledTools ?? {}),
            ]);
            for (const srv of serverKeys) {
              const dis = new Set(legacyLocalCfg.mcp?.disabledTools?.[srv] ?? []);
              const ena = new Set(legacyLocalCfg.mcp?.enabledTools?.[srv] ?? []);
              for (const t of externalLocalCfg.mcp?.disabledTools?.[srv] ?? []) {
                dis.add(t);
                ena.delete(t);
              }
              for (const t of externalLocalCfg.mcp?.enabledTools?.[srv] ?? []) {
                ena.add(t);
                dis.delete(t);
              }
              if (dis.size > 0) mergedDisabledTools[srv] = [...dis];
              if (ena.size > 0) mergedEnabledTools[srv] = [...ena];
            }
            return {
              servers: {
                ...(legacyLocalCfg.mcp?.servers ?? {}),
                ...(externalLocalCfg.mcp?.servers ?? {}),
              },
              disabled: Array.from(
                new Set([
                  ...(legacyLocalCfg.mcp?.disabled ?? []),
                  ...(externalLocalCfg.mcp?.disabled ?? []),
                ]),
              ),
              enabled: Array.from(
                new Set([
                  ...(legacyLocalCfg.mcp?.enabled ?? []),
                  ...(externalLocalCfg.mcp?.enabled ?? []),
                ]),
              ),
              ...(Object.keys(mergedDisabledTools).length > 0
                ? { disabledTools: mergedDisabledTools }
                : {}),
              ...(Object.keys(mergedEnabledTools).length > 0
                ? { enabledTools: mergedEnabledTools }
                : {}),
            };
          })()
        : undefined;
    const mergedSkills =
      legacyLocalCfg.skills || externalLocalCfg.skills
        ? {
            disabled: Array.from(
              new Set([
                ...(legacyLocalCfg.skills?.disabled ?? []),
                ...(externalLocalCfg.skills?.disabled ?? []),
              ]),
            ),
            enabled: Array.from(
              new Set([
                ...(legacyLocalCfg.skills?.enabled ?? []),
                ...(externalLocalCfg.skills?.enabled ?? []),
              ]),
            ),
          }
        : undefined;
    const mergedRules =
      legacyLocalCfg.rules || externalLocalCfg.rules
        ? {
            dirs: Array.from(
              new Set([
                ...(legacyLocalCfg.rules?.dirs ?? []),
                ...(externalLocalCfg.rules?.dirs ?? []),
              ]),
            ),
          }
        : undefined;
    const localCfg: MiraConfig = {
      ...legacyLocalCfg,
      ...externalLocalCfg,
      ...(mergedMcp ? { mcp: mergedMcp } : {}),
      ...(mergedSkills ? { skills: mergedSkills } : {}),
      ...(mergedRules ? { rules: mergedRules } : {}),
    };
    return {
      global: globalCfg,
      project: projectCfg,
      local: localCfg,
      legacyInRepoLocal: legacyLocalCfg,
      externalLocal: externalLocalCfg,
    };
  }

  private getActiveRuntime(): AgentRuntime | undefined {
    const svc = this.kernel.services.tryGet<RuntimeService>("runtimes");
    if (svc) {
      return svc.getActiveRuntime();
    }
    return this.kernel.services.tryGet<AgentRuntime>("runtime");
  }

  private collectContributedMcpDefs(
    cwd?: string,
  ): readonly McpServerDescriptor[] {
    const resolvedCwd = cwd && cwd.trim().length > 0 ? path.resolve(cwd) : "";
    const providers = this.kernel.contributions.getAll<McpSourceProvider>(
      MCP_SOURCE_EXTENSION_POINT,
    );
    const out: McpServerDescriptor[] = [];
    for (const provider of providers) {
      try {
        for (const item of provider.listMcpServers(resolvedCwd)) {
          out.push(item);
        }
      } catch (err) {
        console.warn(
          `[capabilities] MCP source "${provider.id}" failed; skipping`,
          err,
        );
      }
    }
    return out;
  }

  private collectAllMcpDefs(cwd?: string): Map<
    string,
    {
      config: StoredMcpServerConfig;
      source: CapabilitySource;
      sourceLabel: string;
      sourcePath?: string;
      description?: string;
      inRepo: boolean;
    }
  > {
    const resolvedCwd =
      cwd && cwd.trim().length > 0 ? path.resolve(cwd) : undefined;
    const {
      global: g,
      project: p,
      legacyInRepoLocal,
      externalLocal,
    } = this.readLayeredConfigs(resolvedCwd);

    const defs = new Map<
      string,
      {
        config: StoredMcpServerConfig;
        source: CapabilitySource;
        sourceLabel: string;
        sourcePath?: string;
        description?: string;
        inRepo: boolean;
      }
    >();

    const put = (
      name: string,
      entry: {
        config: StoredMcpServerConfig;
        source: CapabilitySource;
        sourceLabel: string;
        sourcePath?: string;
        description?: string;
        inRepo: boolean;
      },
    ) => {
      const prev = defs.get(name);
      if (!prev || SOURCE_PRIORITY[entry.source] >= SOURCE_PRIORITY[prev.source]) {
        defs.set(name, entry);
      }
    };

    for (const desc of this.collectContributedMcpDefs(resolvedCwd)) {
      put(desc.name, {
        config: {
          transport: desc.transport,
          ...(desc.command ? { command: desc.command } : {}),
          ...(desc.args ? { args: desc.args } : {}),
          ...(desc.url ? { url: desc.url } : {}),
          ...(desc.env ? { env: desc.env } : {}),
          ...(desc.headers ? { headers: desc.headers } : {}),
          ...(desc.cwd ? { cwd: desc.cwd } : {}),
          ...(desc.enabled !== undefined ? { enabled: desc.enabled } : {}),
        },
        source: desc.source,
        sourceLabel: desc.sourceLabel ?? defaultSourceLabel(desc.source),
        ...(desc.sourcePath ? { sourcePath: desc.sourcePath } : {}),
        ...(desc.description ? { description: desc.description } : {}),
        inRepo: Boolean(desc.inRepo),
      });
    }

    const globalPath = this.configStore.filePath;
    for (const [name, srv] of Object.entries(g.mcp?.servers ?? {})) {
      put(name, {
        config: srv,
        source: "global",
        sourceLabel: defaultSourceLabel("global"),
        sourcePath: globalPath,
        inRepo: false,
      });
    }
    if (resolvedCwd) {
      const projPath = projectConfigPath(resolvedCwd);
      for (const [name, srv] of Object.entries(p.mcp?.servers ?? {})) {
        put(name, {
          config: srv,
          source: "project",
          sourceLabel: defaultSourceLabel("project"),
          sourcePath: projPath,
          inRepo: true,
        });
      }
      const legacyLocalPath = legacyProjectLocalConfigPath(resolvedCwd);
      for (const [name, srv] of Object.entries(
        legacyInRepoLocal.mcp?.servers ?? {},
      )) {
        put(name, {
          config: srv,
          source: "local",
          sourceLabel: defaultSourceLabel("local"),
          sourcePath: legacyLocalPath,
          inRepo: true,
        });
      }
      const extLocalPath = externalProjectConfigPath(
        resolvedCwd,
        this.miraHomeDir,
      );
      for (const [name, srv] of Object.entries(
        externalLocal.mcp?.servers ?? {},
      )) {
        put(name, {
          config: srv,
          source: "local",
          sourceLabel: defaultSourceLabel("local"),
          sourcePath: extLocalPath,
          inRepo: false,
        });
      }
    }

    return defs;
  }

  private collectWorkspaceMcpDefs(
    cwd: string,
  ): Record<string, StoredMcpServerConfig> {
    const merged: Record<string, StoredMcpServerConfig> = {};
    for (const [name, entry] of this.collectAllMcpDefs(cwd)) {
      if (entry.inRepo) {
        merged[name] = entry.config;
      }
    }
    return merged;
  }

  getWorkspaceTrustStatus(cwd: string): WorkspaceTrustStatus {
    const resolvedCwd = path.resolve(cwd);
    const workspaceServers = this.collectWorkspaceMcpDefs(resolvedCwd);
    const fingerprint = computeWorkspaceMcpFingerprint(workspaceServers);
    if (!fingerprint) {
      return {
        cwd: resolvedCwd,
        required: false,
        trusted: true,
        fingerprint: null,
        untrustedServers: [],
      };
    }
    const saved = this.trustStore.get(resolvedCwd);
    const isTrusted = Boolean(saved && saved.fingerprint === fingerprint);
    return {
      cwd: resolvedCwd,
      required: true,
      trusted: isTrusted,
      fingerprint,
      untrustedServers: isTrusted ? [] : Object.keys(workspaceServers).sort(),
    };
  }

  trustWorkspaceMcp(cwd: string): WorkspaceTrustStatus {
    if (!cwd || cwd.trim().length === 0) {
      throw new AppError(
        "WORKSPACE_REQUIRED",
        -32602,
        'Trusting workspace MCP servers requires "cwd"',
      );
    }
    const resolvedCwd = path.resolve(cwd);
    const workspaceServers = this.collectWorkspaceMcpDefs(resolvedCwd);
    const fingerprint = computeWorkspaceMcpFingerprint(workspaceServers);
    if (fingerprint) {
      this.trustStore.set(resolvedCwd, fingerprint);
    }
    this.emitUpdated(resolvedCwd);
    return this.getWorkspaceTrustStatus(resolvedCwd);
  }

  untrustWorkspaceMcp(cwd: string): WorkspaceTrustStatus {
    if (!cwd || cwd.trim().length === 0) {
      throw new AppError(
        "WORKSPACE_REQUIRED",
        -32602,
        'Revoking workspace MCP trust requires "cwd"',
      );
    }
    const resolvedCwd = path.resolve(cwd);
    this.trustStore.delete(resolvedCwd);
    this.emitUpdated(resolvedCwd);
    return this.getWorkspaceTrustStatus(resolvedCwd);
  }

  listMcpServers(cwd?: string): readonly McpServerListEntry[] {
    const { global: g, project: p, local: l } = this.readLayeredConfigs(cwd);
    const trust =
      cwd && cwd.trim().length > 0 ? this.getWorkspaceTrustStatus(cwd) : null;
    const defs = this.collectAllMcpDefs(cwd);
    const runtime = this.getActiveRuntime();

    const layers: readonly { scope: ConfigScope; cfg: MiraConfig }[] = [
      { scope: "global", cfg: g },
      { scope: "project", cfg: p },
      { scope: "local", cfg: l },
    ];

    const entries: McpServerListEntry[] = [];
    for (const [
      name,
      { config, source, sourceLabel, sourcePath, description, inRepo },
    ] of defs.entries()) {
      let enabled = config.enabled !== false;
      let disabledBy: CapabilitySource | undefined =
        config.enabled === false ? source : undefined;

      for (const layer of layers) {
        const disabledSet = new Set(layer.cfg.mcp?.disabled ?? []);
        const enabledSet = new Set(layer.cfg.mcp?.enabled ?? []);
        if (disabledSet.has(name)) {
          enabled = false;
          disabledBy = layer.scope;
        } else if (enabledSet.has(name)) {
          enabled = true;
          disabledBy = undefined;
        }
      }

      const trustState: McpTrustState = !inRepo
        ? "not_required"
        : trust?.trusted
          ? "trusted"
          : "untrusted";

      const headerKeys = Object.keys(config.headers ?? {});
      const hasAuthorizationHeader = headerKeys.some(
        (h) => h.toLowerCase() === "authorization",
      );
      const supportsOAuth =
        config.transport === "http" &&
        Boolean(config.url) &&
        !hasAuthorizationHeader;

      let hasStoredAuth: boolean | undefined;
      if (supportsOAuth && config.url) {
        try {
          hasStoredAuth = Boolean(
            runtime?.hasMcpAuth?.({
              name,
              transport: "http",
              url: config.url,
            }),
          );
        } catch {
          hasStoredAuth = false;
        }
      }

      const authMode: McpAuthMode =
        config.transport === "http"
          ? hasAuthorizationHeader
            ? "bearer"
            : headerKeys.length > 0
              ? "headers"
              : hasStoredAuth
                ? "oauth"
                : "none"
          : "none";

      const toolDisabledSet = new Set<string>();
      for (const layer of layers) {
        for (const toolName of layer.cfg.mcp?.disabledTools?.[name] ?? []) {
          toolDisabledSet.add(toolName);
        }
        for (const toolName of layer.cfg.mcp?.enabledTools?.[name] ?? []) {
          toolDisabledSet.delete(toolName);
        }
      }
      const disabledTools =
        toolDisabledSet.size > 0
          ? [...toolDisabledSet].sort((a, b) => a.localeCompare(b))
          : undefined;

      entries.push({
        name,
        transport: config.transport,
        ...(config.command ? { command: config.command } : {}),
        ...(config.args ? { args: config.args } : {}),
        ...(config.url ? { url: config.url } : {}),
        ...(config.env ? { env: maskSensitiveMap(config.env) } : {}),
        ...(config.headers ? { headers: maskSensitiveMap(config.headers) } : {}),
        ...(config.cwd ? { serverCwd: config.cwd } : {}),
        ...(description ? { description } : {}),
        source,
        sourceLabel,
        ...(sourcePath ? { sourcePath } : {}),
        ...(inRepo ? { inRepo: true } : {}),
        enabled,
        ...(disabledBy && !enabled ? { disabledBy } : {}),
        trustState,
        authMode,
        ...(supportsOAuth ? { supportsOAuth: true } : {}),
        ...(hasStoredAuth !== undefined ? { hasStoredAuth } : {}),
        ...(disabledTools ? { disabledTools } : {}),
      });
    }

    return entries.sort(
      (a, b) =>
        Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name),
    );
  }

  async addMcpServer(input: AddMcpServerInput): Promise<McpServerListEntry> {
    const scope: ConfigScope = input.scope ?? "global";
    const name = input.name.trim();
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) {
      throw new AppError(
        "INVALID_MCP_CONFIG",
        -32602,
        `Invalid MCP server name "${input.name}": use letters, digits, ".", "_", or "-"`,
        { name: input.name },
      );
    }

    if (input.transport !== "stdio" && input.transport !== "http") {
      throw new AppError(
        "INVALID_MCP_CONFIG",
        -32602,
        `Invalid MCP transport "${String(input.transport)}": expected "stdio" | "http"`,
      );
    }

    if (input.transport === "stdio") {
      if (!input.command || input.command.trim().length === 0) {
        throw new AppError(
          "INVALID_MCP_CONFIG",
          -32602,
          `MCP stdio server "${name}" requires a non-empty "command"`,
        );
      }
    } else if (!input.url || input.url.trim().length === 0) {
      throw new AppError(
        "INVALID_MCP_CONFIG",
        -32602,
        `MCP http server "${name}" requires a non-empty "url"`,
      );
    }

    let headers: Record<string, string> | undefined = input.headers
      ? { ...input.headers }
      : undefined;

    if (input.bearerToken && input.bearerToken.trim().length > 0) {
      const secretId = `mcp-${name}`;
      await this.secrets.set(secretId, input.bearerToken.trim());
      const ref = secretRefForId(secretId);
      headers = {
        ...(headers ?? {}),
        Authorization: `Bearer ${ref}`,
      };
    }

    const entry: StoredMcpServerConfig = {
      transport: input.transport,
      ...(input.command?.trim() ? { command: input.command.trim() } : {}),
      ...(input.args && input.args.length > 0
        ? { args: input.args.map((a) => a.trim()).filter(Boolean) }
        : {}),
      ...(input.url?.trim() ? { url: input.url.trim() } : {}),
      ...(input.env && Object.keys(input.env).length > 0
        ? { env: { ...input.env } }
        : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      ...(input.serverCwd?.trim() ? { cwd: input.serverCwd.trim() } : {}),
    };

    const store = this.getScopeStore(scope, input.cwd);
    store.update((cur) => {
      const prevServers = cur.mcp?.servers ?? {};
      const prevDisabled = (cur.mcp?.disabled ?? []).filter((n) => n !== name);
      return {
        ...cur,
        mcp: {
          ...cur.mcp,
          servers: {
            ...prevServers,
            [name]: entry,
          },
          disabled: prevDisabled,
        },
      };
    });

    // When the user explicitly adds an MCP server via UI/CLI to their current workspace,
    // keep existing trust up to date only if the workspace had no prior untrusted servers.
    this.emitUpdated(input.cwd);
    const list = this.listMcpServers(input.cwd);
    return list.find((s) => s.name === name)!;
  }

  removeMcpServer(params: {
    readonly name: string;
    readonly scope?: ConfigScope;
    readonly cwd?: string;
  }): { readonly removed: boolean; readonly name: string; readonly scope: ConfigScope } {
    const scope: ConfigScope = params.scope ?? "global";
    const name = params.name.trim();
    const store = this.getScopeStore(scope, params.cwd);
    const current = store.read();
    if (!current.mcp?.servers || !(name in current.mcp.servers)) {
      throw new AppError(
        "MCP_NOT_FOUND",
        -32004,
        `MCP server "${name}" is not defined in "${scope}" config`,
        { name, scope },
      );
    }

    store.update((cur) => {
      const nextServers = { ...(cur.mcp?.servers ?? {}) };
      delete nextServers[name];
      const nextDisabledTools = cur.mcp?.disabledTools
        ? { ...cur.mcp.disabledTools }
        : undefined;
      if (nextDisabledTools) delete nextDisabledTools[name];
      const nextEnabledTools = cur.mcp?.enabledTools
        ? { ...cur.mcp.enabledTools }
        : undefined;
      if (nextEnabledTools) delete nextEnabledTools[name];
      return {
        ...cur,
        mcp: {
          ...cur.mcp,
          servers: nextServers,
          disabled: (cur.mcp?.disabled ?? []).filter((n) => n !== name),
          enabled: (cur.mcp?.enabled ?? []).filter((n) => n !== name),
          ...(nextDisabledTools ? { disabledTools: nextDisabledTools } : {}),
          ...(nextEnabledTools ? { enabledTools: nextEnabledTools } : {}),
        },
      };
    });

    this.emitUpdated(params.cwd);
    return { removed: true, name, scope };
  }

  setMcpServerEnabled(params: {
    readonly name: string;
    readonly enabled: boolean;
    readonly scope?: ConfigScope;
    readonly cwd?: string;
  }): McpServerListEntry {
    const scope: ConfigScope = params.scope ?? (params.cwd ? "local" : "global");
    const name = params.name.trim();
    const existing = this.listMcpServers(params.cwd).find((s) => s.name === name);
    if (!existing) {
      throw new AppError(
        "MCP_NOT_FOUND",
        -32004,
        `MCP server "${name}" not found`,
        { name },
      );
    }

    const store = this.getScopeStore(scope, params.cwd);
    store.update((cur) => {
      const disabledSet = new Set(cur.mcp?.disabled ?? []);
      const enabledSet = new Set(cur.mcp?.enabled ?? []);
      if (params.enabled) {
        disabledSet.delete(name);
        const definedInCurrentStore = Boolean(
          cur.mcp?.servers && name in cur.mcp.servers,
        );
        if (scope !== "global" || !definedInCurrentStore) {
          enabledSet.add(name);
        } else {
          enabledSet.delete(name);
        }
      } else {
        disabledSet.add(name);
        enabledSet.delete(name);
      }
      const nextServers = cur.mcp?.servers ? { ...cur.mcp.servers } : undefined;
      if (nextServers && name in nextServers && params.enabled && nextServers[name]?.enabled === false) {
        const { enabled: _, ...rest } = nextServers[name]!;
        nextServers[name] = rest;
      }
      return {
        ...cur,
        mcp: {
          ...cur.mcp,
          ...(nextServers ? { servers: nextServers } : {}),
          disabled: [...disabledSet],
          enabled: [...enabledSet],
        },
      };
    });

    this.emitUpdated(params.cwd);
    return this.listMcpServers(params.cwd).find((s) => s.name === name)!;
  }

  setMcpToolsEnabled(params: {
    readonly name: string;
    readonly tools: readonly string[];
    readonly enabled: boolean;
    readonly scope?: ConfigScope;
    readonly cwd?: string;
  }): McpServerListEntry {
    const scope: ConfigScope = params.scope ?? (params.cwd ? "local" : "global");
    const name = params.name.trim();
    const existing = this.listMcpServers(params.cwd).find((s) => s.name === name);
    if (!existing) {
      throw new AppError(
        "MCP_NOT_FOUND",
        -32004,
        `MCP server "${name}" not found`,
        { name },
      );
    }

    const toolNames = [
      ...new Set(params.tools.map((t) => t.trim()).filter(Boolean)),
    ];
    if (toolNames.length === 0) {
      return existing;
    }

    // Compute which tools are disabled in strictly lower scopes so we only store minimal deltas.
    const layered = this.readLayeredConfigs(params.cwd);
    const lowerDisabled = new Set<string>();
    const lowerLayers: readonly MiraConfig[] =
      scope === "global"
        ? []
        : scope === "project"
          ? [layered.global]
          : [layered.global, layered.project];
    for (const cfg of lowerLayers) {
      for (const t of cfg.mcp?.disabledTools?.[name] ?? []) {
        lowerDisabled.add(t);
      }
      for (const t of cfg.mcp?.enabledTools?.[name] ?? []) {
        lowerDisabled.delete(t);
      }
    }

    const store = this.getScopeStore(scope, params.cwd);
    store.update((cur) => {
      const nextDisabledMap: Record<string, readonly string[]> = {
        ...(cur.mcp?.disabledTools ?? {}),
      };
      const nextEnabledMap: Record<string, readonly string[]> = {
        ...(cur.mcp?.enabledTools ?? {}),
      };
      const disSet = new Set(nextDisabledMap[name] ?? []);
      const enaSet = new Set(nextEnabledMap[name] ?? []);

      for (const tool of toolNames) {
        if (params.enabled) {
          disSet.delete(tool);
          if (lowerDisabled.has(tool)) {
            enaSet.add(tool);
          } else {
            enaSet.delete(tool);
          }
        } else {
          enaSet.delete(tool);
          if (!lowerDisabled.has(tool)) {
            disSet.add(tool);
          } else {
            disSet.delete(tool);
          }
        }
      }

      if (disSet.size > 0) {
        nextDisabledMap[name] = [...disSet].sort((a, b) => a.localeCompare(b));
      } else {
        delete nextDisabledMap[name];
      }
      if (enaSet.size > 0) {
        nextEnabledMap[name] = [...enaSet].sort((a, b) => a.localeCompare(b));
      } else {
        delete nextEnabledMap[name];
      }

      const nextMcp: Record<string, unknown> = { ...cur.mcp };
      if (Object.keys(nextDisabledMap).length > 0) {
        nextMcp.disabledTools = nextDisabledMap;
      } else {
        delete nextMcp.disabledTools;
      }
      if (Object.keys(nextEnabledMap).length > 0) {
        nextMcp.enabledTools = nextEnabledMap;
      } else {
        delete nextMcp.enabledTools;
      }

      return {
        ...cur,
        mcp: nextMcp as StoredMcpConfig,
      };
    });

    this.emitUpdated(params.cwd);
    return this.listMcpServers(params.cwd).find((s) => s.name === name)!;
  }

  async listSkills(cwd?: string): Promise<readonly SkillListEntry[]> {
    const resolvedCwd = cwd && cwd.trim().length > 0 ? path.resolve(cwd) : undefined;
    const { global: g, project: p, local: l } = this.readLayeredConfigs(resolvedCwd);

    const byName = new Map<string, SkillDescriptor>();
    const put = (skill: SkillDescriptor) => {
      const prev = byName.get(skill.name);
      if (!prev || SOURCE_PRIORITY[skill.source] >= SOURCE_PRIORITY[prev.source]) {
        byName.set(skill.name, skill);
      }
    };

    // 1. Plugin & compatibility skill sources (lowest priority) — queried in parallel
    const providers = this.kernel.contributions.getAll<SkillSourceProvider>(
      SKILL_SOURCE_EXTENSION_POINT,
    );
    const providerSkillLists = await Promise.all(
      providers.map(async (provider) => {
        try {
          return await provider.listSkills(resolvedCwd ?? "");
        } catch (err) {
          console.warn(
            `[capabilities] Skill source "${provider.id}" failed; skipping`,
            err,
          );
          return [];
        }
      }),
    );
    for (const contributed of providerSkillLists) {
      for (const s of contributed) {
        put(s);
      }
    }

    // 2. User global ~/.mira/skills
    for (const s of discoverSkillsInDir(
      globalSkillsDir(this.miraHomeDir),
      "global",
      "Global (~/.mira)",
    )) {
      put(s);
    }

    // 3. Project <repoRoot..cwd>/.mira/skills (outer-to-inner; inner overrides outer)
    if (resolvedCwd) {
      for (const dir of listDirsFromGitRootToCwd(resolvedCwd)) {
        for (const s of discoverSkillsInDir(
          projectSkillsDir(dir),
          "project",
          "Project (.mira)",
        )) {
          put(s);
        }
      }
      // 4. Out-of-repo local project skills (~/.mira/projects/<id>/skills)
      for (const s of discoverSkillsInDir(
        externalProjectSkillsDir(resolvedCwd, this.miraHomeDir),
        "local",
        "Project Local (~/.mira/projects)",
      )) {
        put(s);
      }
    }

    const layers: readonly { scope: ConfigScope; cfg: MiraConfig }[] = [
      { scope: "global", cfg: g },
      { scope: "project", cfg: p },
      { scope: "local", cfg: l },
    ];

    const results: SkillListEntry[] = [];
    for (const skill of byName.values()) {
      let enabled = true;
      let disabledBy: ConfigScope | undefined;
      for (const layer of layers) {
        const disabledSet = new Set(layer.cfg.skills?.disabled ?? []);
        const enabledSet = new Set(layer.cfg.skills?.enabled ?? []);
        if (disabledSet.has(skill.name)) {
          enabled = false;
          disabledBy = layer.scope;
        } else if (enabledSet.has(skill.name)) {
          enabled = true;
          disabledBy = undefined;
        }
      }
      results.push({
        name: skill.name,
        description: skill.description,
        filePath: skill.filePath,
        baseDir: skill.baseDir,
        source: skill.source,
        sourceLabel: skill.sourceLabel ?? defaultSourceLabel(skill.source),
        ...(skill.hide !== undefined ? { hide: skill.hide } : {}),
        enabled,
        ...(disabledBy && !enabled ? { disabledBy } : {}),
      });
    }

    return results.sort((a, b) => a.name.localeCompare(b.name));
  }

  async setSkillEnabled(params: {
    readonly name: string;
    readonly enabled: boolean;
    readonly scope?: ConfigScope;
    readonly cwd?: string;
  }): Promise<SkillListEntry> {
    const scope: ConfigScope = params.scope ?? (params.cwd ? "local" : "global");
    const name = params.name.trim();
    const currentSkills = await this.listSkills(params.cwd);
    const existing = currentSkills.find((s) => s.name === name);
    if (!existing) {
      throw new AppError(
        "SKILL_NOT_FOUND",
        -32004,
        `Skill "${name}" not found`,
        { name },
      );
    }

    const store = this.getScopeStore(scope, params.cwd);
    store.update((cur) => {
      const disabledSet = new Set(cur.skills?.disabled ?? []);
      const enabledSet = new Set(cur.skills?.enabled ?? []);
      if (params.enabled) {
        disabledSet.delete(name);
        const definedInCurrentStore = Boolean(
          cur.mcp?.servers && name in cur.mcp.servers,
        );
        if (scope !== "global" || !definedInCurrentStore) {
          enabledSet.add(name);
        } else {
          enabledSet.delete(name);
        }
      } else {
        disabledSet.add(name);
        enabledSet.delete(name);
      }
      return {
        ...cur,
        skills: {
          disabled: [...disabledSet],
          enabled: [...enabledSet],
        },
      };
    });

    this.emitUpdated(params.cwd);
    const updated = await this.listSkills(params.cwd);
    return updated.find((s) => s.name === name)!;
  }

  async getSkillDetail(params: {
    readonly name: string;
    readonly cwd?: string;
  }): Promise<SkillDetailView> {
    const name = params.name.trim();
    const skills = await this.listSkills(params.cwd);
    const matched = skills.find((s) => s.name === name);
    if (!matched) {
      throw new AppError(
        "SKILL_NOT_FOUND",
        -32004,
        `Skill "${name}" not found`,
        { name },
      );
    }
    let content = "";
    try {
      const raw = fs.readFileSync(matched.filePath, "utf8");
      const fmMatch = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(
        raw,
      );
      content = (fmMatch ? fmMatch[1] ?? "" : raw).trim();
    } catch {
      content = "";
    }
    return {
      ...matched,
      content,
    };
  }

  async importSkill(params: {
    readonly sourcePath: string;
    readonly scope?: "global" | "project" | "local";
    readonly cwd?: string;
  }): Promise<SkillListEntry> {
    const rawSource = params.sourcePath.trim();
    if (!rawSource) {
      throw new AppError(
        "INVALID_SKILL_SOURCE",
        -32602,
        "Missing skill source path",
      );
    }
    const resolvedSource = path.resolve(rawSource);
    if (!fs.existsSync(resolvedSource)) {
      throw new AppError(
        "INVALID_SKILL_SOURCE",
        -32602,
        `Skill source path does not exist: "${resolvedSource}"`,
      );
    }

    const stat = fs.statSync(resolvedSource);
    const skillDir = stat.isFile()
      ? path.dirname(resolvedSource)
      : resolvedSource;
    const skillMdPath = path.join(skillDir, "SKILL.md");
    if (!fs.existsSync(skillMdPath) || !fs.statSync(skillMdPath).isFile()) {
      throw new AppError(
        "INVALID_SKILL_SOURCE",
        -32602,
        `Selected folder does not contain a SKILL.md file: "${skillDir}"`,
      );
    }

    const dirSlug =
      path
        .basename(skillDir)
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "skill";

    const scope = params.scope ?? "global";
    if (
      (scope === "project" || scope === "local") &&
      (!params.cwd?.trim())
    ) {
      throw new AppError(
        "WORKSPACE_REQUIRED",
        -32602,
        "Project skill import requires a workspace directory (cwd)",
      );
    }

    const targetRoot =
      scope === "local"
        ? externalProjectSkillsDir(path.resolve(params.cwd!), this.miraHomeDir)
        : scope === "project"
          ? projectSkillsDir(path.resolve(params.cwd!))
          : globalSkillsDir(this.miraHomeDir);
    const destDir = path.join(targetRoot, dirSlug);

    if (canonicalizePath(skillDir) !== canonicalizePath(destDir)) {
      fs.mkdirSync(targetRoot, { recursive: true });
      fs.cpSync(skillDir, destDir, { recursive: true, force: true });
    }

    this.emitUpdated(params.cwd);
    const discovered = discoverSkillsInDir(
      targetRoot,
      scope,
      scope === "local"
        ? "Project Local (~/.mira/projects)"
        : scope === "project"
          ? "Project (.mira)"
          : "Global (~/.mira)",
    );
    const all = await this.listSkills(params.cwd);
    const importedMeta = discovered.find(
      (d) => canonicalizePath(d.baseDir) === canonicalizePath(destDir),
    );
    const found = importedMeta
      ? all.find((s) => s.name === importedMeta.name)
      : all.find((s) => canonicalizePath(s.baseDir) === canonicalizePath(destDir));
    if (!found) {
      throw new AppError(
        "INVALID_SKILL_SOURCE",
        -32602,
        `Imported SKILL.md could not be loaded from "${destDir}"`,
      );
    }
    return found;
  }

  private getLayeredConfig(): LayeredConfigService {
    return (
      this.kernel.services.tryGet<LayeredConfigService>("config.layered") ??
      resolveLayeredConfigService(this.configStore)
    );
  }

  async getContextReport(options?: {
    readonly cwd?: string;
    readonly includeSubagentPreview?: boolean;
    readonly includeSkillSources?: boolean;
  }): Promise<ContextListResult> {
    const resolvedCwd =
      options?.cwd && options.cwd.trim().length > 0
        ? path.resolve(options.cwd)
        : undefined;
    const contextCfg = this.getLayeredConfig().getEffectiveConfig(resolvedCwd).context;

    const native = discoverContextFiles({
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      homeDir: this.homeDir,
      miraHomeDir: this.miraHomeDir,
      config: contextCfg,
    });

    const files: ContextListEntry[] = [...native.files];
    const skipped: ContextSkippedEntry[] = [...native.skipped];
    const seen = new Set<string>(files.map((f) => f.canonicalPath));

    if (resolvedCwd) {
      const providers = this.kernel.contributions.getAll<ContextSourceProvider>(
        CONTEXT_SOURCE_EXTENSION_POINT,
      );
      for (const provider of providers) {
        try {
          const contributed = await provider.listContextFiles(resolvedCwd);
          for (const f of contributed) {
            const canon = canonicalizeContextPath(f.path);
            if (seen.has(canon)) {
              continue;
            }
            seen.add(canon);
            files.push({
              path: f.path,
              canonicalPath: canon,
              layer: "plugin",
              source: f.source,
              sourceLabel: f.sourceLabel ?? defaultSourceLabel(f.source),
              chars: f.content.length,
              content: f.content,
            });
          }
        } catch (err) {
          console.warn(
            `[capabilities] Context source "${provider.id}" failed; skipping`,
            err,
          );
        }
      }
    }

    const skills =
      options?.includeSkillSources === false
        ? []
        : await this.listSkills(resolvedCwd);
    const sourceMap = new Map<
      string,
      {
        source: CapabilitySource;
        sourceLabel: string;
        count: number;
        enabledCount: number;
        dirs: Set<string>;
      }
    >();
    for (const s of skills) {
      const key = `${s.source}::${s.sourceLabel}`;
      let agg = sourceMap.get(key);
      if (!agg) {
        agg = {
          source: s.source,
          sourceLabel: s.sourceLabel,
          count: 0,
          enabledCount: 0,
          dirs: new Set<string>(),
        };
        sourceMap.set(key, agg);
      }
      agg.count++;
      if (s.enabled) agg.enabledCount++;
      agg.dirs.add(path.dirname(s.baseDir));
    }

    const skillSources: DiscoveredSkillSourceSummary[] = [...sourceMap.values()].map(
      (a) => ({
        source: a.source,
        sourceLabel: a.sourceLabel,
        count: a.count,
        enabledCount: a.enabledCount,
        directories: [...a.dirs].sort(),
      }),
    );

    const totalChars = files.reduce((sum, f) => sum + f.chars, 0);

    return {
      cwd: resolvedCwd ?? null,
      files,
      skipped,
      totalChars,
      skillSources,
      ...(options?.includeSubagentPreview
        ? {
            subagentPreview: {
              files: files.map(({ content: _, ...meta }) => meta),
              totalChars,
            },
          }
        : {}),
    };
  }

  async listContextFiles(cwd?: string): Promise<readonly ContextFileDescriptor[]> {
    const report = await this.getContextReport({
      ...(cwd ? { cwd } : {}),
      includeSkillSources: false,
    });
    return report.files.map((f) => ({
      path: f.path,
      content: f.content,
      source: f.source,
      sourceLabel: f.sourceLabel,
    }));
  }

  async listPluginTools(): Promise<readonly PluginToolSummary[]> {
    const providers = this.kernel.contributions.getAll<ToolProvider>(
      TOOL_EXTENSION_POINT,
    );
    const out: PluginToolSummary[] = [];
    for (const provider of providers) {
      try {
        const defs = await provider.listTools();
        for (const d of defs) {
          out.push({
            providerId: provider.id,
            name: d.name,
            description: d.description,
            ...(d.annotations?.readOnlyHint !== undefined
              ? { readOnlyHint: d.annotations.readOnlyHint }
              : {}),
          });
        }
      } catch (err) {
        console.warn(
          `[capabilities] ToolProvider "${provider.id}" listTools() failed; skipping`,
          err,
        );
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  getGlobalPrompt(): {
    readonly path: string;
    readonly exists: boolean;
    readonly content: string;
    readonly enabled: boolean;
  } {
    const filePath = path.join(this.miraHomeDir, "AGENTS.md");
    let exists = false;
    let content = "";
    try {
      const st = fs.statSync(filePath);
      if (st.isFile()) {
        exists = true;
        content = fs.readFileSync(filePath, "utf8");
      }
    } catch {
      exists = false;
      content = "";
    }
    const enabled =
      this.getLayeredConfig().getEffectiveConfig().context.global.enabled;
    return { path: filePath, exists, content, enabled };
  }

  setGlobalPrompt(content: string): {
    readonly ok: true;
    readonly path: string;
    readonly exists: boolean;
    readonly content: string;
  } {
    const filePath = path.join(this.miraHomeDir, "AGENTS.md");
    fs.mkdirSync(this.miraHomeDir, { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    this.emitUpdated(undefined);
    return {
      ok: true,
      path: filePath,
      exists: true,
      content,
    };
  }

  listRules(cwd?: string): RulesSummaryView {
    const resolvedCwd =
      cwd && cwd.trim().length > 0 ? path.resolve(cwd) : undefined;
    const layers = this.readLayeredConfigs(resolvedCwd);
    const dirEntries: { readonly dir: string; readonly source: ConfigScope }[] =
      [];
    const seenDirs = new Set<string>();

    const collect = (dirs: readonly string[] | undefined, source: ConfigScope) => {
      for (const raw of dirs ?? []) {
        const normalized = normalizeRuleDirForStorage(raw, resolvedCwd);
        if (!normalized || seenDirs.has(normalized)) continue;
        seenDirs.add(normalized);
        dirEntries.push({ dir: normalized, source });
      }
    };

    collect(layers.global.rules?.dirs, "global");
    collect(layers.project.rules?.dirs, "project");
    collect(layers.local.rules?.dirs, "local");

    const files: RuleFileEntry[] = [];
    const seenCanonical = new Set<string>();
    for (const { dir, source } of dirEntries) {
      const expanded = expandHomePath(dir);
      const absDir = path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : resolvedCwd
          ? path.resolve(resolvedCwd, expanded)
          : null;
      if (!absDir) continue;
      scanRuleDirectory(
        absDir,
        dir,
        source,
        resolvedCwd,
        seenCanonical,
        files,
      );
    }

    files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return {
      dirs: dirEntries.map((x) => x.dir),
      entries: dirEntries,
      files,
    };
  }

  /** Returns rules matching the given agent role and/or touched workspace paths. */
  matchRulesForContext(
    cwd: string | undefined,
    context: { readonly role?: string; readonly paths?: readonly string[] },
  ): readonly RuleFileEntry[] {
    const { files } = this.listRules(cwd);
    return files.filter((rule) => matchesRuleContext(rule, context));
  }

  setRuleDirs(params: {
    readonly dirs: readonly string[];
    readonly scope?: ConfigScope;
    readonly cwd?: string;
  }): RulesSummaryView {
    const scope = params.scope ?? (params.cwd ? "local" : "global");
    const resolvedCwd =
      params.cwd && params.cwd.trim().length > 0
        ? path.resolve(params.cwd)
        : undefined;
    const store = this.getScopeStore(scope, resolvedCwd);
    const normalizedDirs = Array.from(
      new Set(
        params.dirs
          .map((d) => normalizeRuleDirForStorage(d, resolvedCwd))
          .filter((d) => d.length > 0),
      ),
    );
    store.update((current) => {
      if (normalizedDirs.length === 0) {
        const { rules: _removed, ...rest } = current;
        return rest;
      }
      return {
        ...current,
        rules: {
          ...current.rules,
          dirs: normalizedDirs,
        },
      };
    });
    return this.listRules(resolvedCwd);
  }

  addRuleDir(params: {
    readonly dir: string;
    readonly scope?: ConfigScope;
    readonly cwd?: string;
  }): RulesSummaryView {
    const scope = params.scope ?? (params.cwd ? "local" : "global");
    const resolvedCwd =
      params.cwd && params.cwd.trim().length > 0
        ? path.resolve(params.cwd)
        : undefined;
    const normalized = normalizeRuleDirForStorage(params.dir, resolvedCwd);
    if (!normalized) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Rule directory path cannot be empty",
      );
    }
    const store = this.getScopeStore(scope, resolvedCwd);
    const existing = store.read().rules?.dirs ?? [];
    return this.setRuleDirs({
      dirs: [...existing, normalized],
      scope,
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    });
  }

  removeRuleDir(params: {
    readonly dir: string;
    readonly scope?: ConfigScope;
    readonly cwd?: string;
  }): RulesSummaryView {
    const scope = params.scope ?? (params.cwd ? "local" : "global");
    const resolvedCwd =
      params.cwd && params.cwd.trim().length > 0
        ? path.resolve(params.cwd)
        : undefined;
    const target = normalizeRuleDirForStorage(params.dir, resolvedCwd);
    const store = this.getScopeStore(scope, resolvedCwd);
    const existing = store.read().rules?.dirs ?? [];
    const next = existing.filter(
      (d) => normalizeRuleDirForStorage(d, resolvedCwd) !== target,
    );
    return this.setRuleDirs({
      dirs: next,
      scope,
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    });
  }

  async getSummary(cwd?: string): Promise<CapabilitySummary> {
    const normalizedCwd =
      cwd && cwd.trim().length > 0 ? path.resolve(cwd) : undefined;
    const [skills, contextFiles, pluginTools] = await Promise.all([
      this.listSkills(normalizedCwd),
      this.listContextFiles(normalizedCwd),
      this.listPluginTools(),
    ]);
    const mcpServers = this.listMcpServers(normalizedCwd);
    const rules = this.listRules(normalizedCwd);
    const trust = normalizedCwd
      ? this.getWorkspaceTrustStatus(normalizedCwd)
      : null;

    return {
      cwd: normalizedCwd ?? null,
      mcpServers,
      skills,
      contextFiles: contextFiles.map(({ content: _, ...meta }) => meta),
      ruleDirs: rules.dirs,
      ruleFiles: rules.files,
      pluginTools,
      trust,
    };
  }

  private async interpolateString(raw: string): Promise<string> {
    let resolved = raw;

    // 1. Expand secret://<id> references via SecretService
    const secretMatches = [...resolved.matchAll(SECRET_TOKEN_RE)];
    for (const match of secretMatches) {
      const full = match[0]!;
      const id = match[1]!;
      const secretVal = (await this.secrets.get(id)) ?? "";
      resolved = resolved.split(full).join(secretVal);
    }

    // 2. Expand ${ENV_VAR} placeholders from host environment
    resolved = resolved.replace(ENV_TOKEN_RE, (_full, varName: string) => {
      const val = this.envSource[varName];
      if (val === undefined) {
        console.warn(
          `[capabilities] Environment variable "${varName}" referenced in MCP config is not set`,
        );
        return "";
      }
      return val;
    });

    return resolved;
  }

  private async interpolateRecord(
    rec: Readonly<Record<string, string>> | undefined,
  ): Promise<Record<string, string> | undefined> {
    if (!rec) return undefined;
    const entries = Object.entries(rec);
    if (entries.length === 0) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of entries) {
      out[k] = await this.interpolateString(v);
    }
    return out;
  }

  getDisabledTools(cwd?: string): ReadonlySet<string> {
    const layered = this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    const raw = layered
      ? layered.getEffectiveConfig(cwd).tools.disabled
      : (this.configStore.read().tools?.disabled ?? []);
    return new Set(
      raw.map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0),
    );
  }

  async listEffectiveTools(options?: {
    readonly cwd?: string;
    readonly runtimeId?: string;
    readonly model?: ModelRef;
    readonly sessionId?: string;
    /** The tools the session is actually given; limits the list to exactly these. */
    readonly delivered?: readonly RuntimeSessionTool[];
  }): Promise<
    readonly {
      readonly name: string;
      readonly source: "core" | "runtime" | "mcp" | "plugin";
      readonly providerId: string;
      readonly enabled: boolean;
      readonly variant?: string;
      readonly toolClass?: string;
      readonly description?: string;
      readonly title?: string;
      readonly display?: ToolDisplayMetadata;
    }[]
  > {
    const disabled = this.getDisabledTools(options?.cwd);
    const providers = this.kernel.contributions.getEntries<ToolProvider>(
      TOOL_EXTENSION_POINT,
    );
    const undescribed = new Set(options?.delivered);
    const listCtx: ToolListContext = {
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.runtimeId ? { runtimeId: options.runtimeId } : {}),
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    };
    const entries: {
      readonly name: string;
      readonly source: "core" | "runtime" | "mcp" | "plugin";
      readonly providerId: string;
      readonly enabled: boolean;
      readonly variant?: string;
      readonly toolClass?: string;
      readonly description?: string;
      readonly title?: string;
      readonly display?: ToolDisplayMetadata;
    }[] = [];

    for (const { owner, item: provider } of providers) {
      let defs: readonly ToolDefinition[];
      try {
        defs = await provider.listTools(listCtx);
      } catch {
        continue;
      }
      const source: "core" | "plugin" = provider.id.startsWith("mira.core.")
        ? "core"
        : "plugin";
      const origin = owner === "core" ? "core" : "plugin";
      for (const def of defs) {
        const given = options?.delivered?.find(
          (tool) => tool.name === def.name && tool.origin === origin,
        );
        if (options?.delivered && !given) continue;
        if (given) undescribed.delete(given);
        const isEnabled = !disabled.has(def.name.trim().toLowerCase());
        const description = given?.description ?? def.description;
        const toolClass =
          typeof def.toolClass === "string"
            ? def.toolClass
            : typeof def.toolClass === "function"
              ? "dynamic"
              : undefined;
        entries.push({
          name: def.name,
          source,
          providerId: provider.id,
          enabled: isEnabled,
          ...(def.variant ? { variant: def.variant } : {}),
          ...(toolClass ? { toolClass } : {}),
          ...(description ? { description } : {}),
          ...(def.annotations?.title ? { title: def.annotations.title } : {}),
          ...(def.display ? { display: def.display } : {}),
        });
      }
    }

    // Tools built for the session itself, without a provider.
    for (const tool of undescribed) {
      entries.push({
        name: tool.name,
        source: tool.origin === "plugin" ? "plugin" : "core",
        providerId: "session",
        enabled: true,
        ...(typeof tool.toolClass === "string" ? { toolClass: tool.toolClass } : {}),
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.label ? { title: tool.label } : {}),
      });
    }

    if (options?.cwd && !options.delivered) {
      const mcpServers = this.listMcpServers(options.cwd).filter(
        (s) => s.enabled && s.trustState !== "untrusted",
      );
      for (const srv of mcpServers) {
        entries.push({
          name: `mcp:${srv.name}`,
          source: "mcp",
          providerId: srv.name,
          enabled: true,
        });
      }
    }

    return entries;
  }

  async buildSessionTools(
    listCtx?: ToolListContext,
  ): Promise<RuntimeSessionTool[]> {
    return this.buildRuntimeTools(listCtx);
  }

  private async buildRuntimeTools(
    listCtx?: ToolListContext,
  ): Promise<RuntimeSessionTool[]> {
    const disabled = this.getDisabledTools(listCtx?.cwd);
    const providers = this.kernel.contributions.getEntries<ToolProvider>(
      TOOL_EXTENSION_POINT,
    );
    const tools: RuntimeSessionTool[] = [];

    const providerDefs = await Promise.all(
      providers.map(async ({ owner, item: provider }) => {
        try {
          return { owner, provider, defs: await provider.listTools(listCtx) };
        } catch (err) {
          console.warn(
            `[capabilities] ToolProvider "${provider.id}" listTools() failed; skipping`,
            err,
          );
          return null;
        }
      }),
    );

    for (const entry of providerDefs) {
      if (!entry) continue;
      const { owner, provider, defs } = entry;

      for (const def of defs) {
        if (disabled.has(def.name.trim().toLowerCase())) {
          continue;
        }
        tools.push({
          name: def.name,
          origin: owner === "core" ? "core" : "plugin",
          label: def.annotations?.title ?? def.name,
          description: def.description,
          inputSchema: def.inputSchema,
          ...(def.annotations?.readOnlyHint !== undefined
            ? { readOnlyHint: def.annotations.readOnlyHint }
            : {}),
          ...(def.toolClass !== undefined ? { toolClass: def.toolClass } : {}),
          execute: async (call, ctx) => {
            try {
              const hooks = this.kernel.services.tryGet<{
                evaluate(input: {
                  readonly phase: "tool.before";
                  readonly sessionId?: string;
                  readonly cwd?: string;
                  readonly toolName?: string;
                  readonly args?: Readonly<Record<string, unknown>>;
                }): Promise<{ readonly allow: boolean; readonly reason?: string }>;
              }>("hooks");
              if (hooks) {
                const verdict = await hooks.evaluate({
                  phase: "tool.before",
                  ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
                  ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
                  toolName: def.name,
                  args: call.arguments,
                });
                if (!verdict.allow) {
                  return {
                    content: [
                      {
                        type: "text",
                        text: verdict.reason ?? `Tool "${def.name}" blocked by hook`,
                      },
                    ],
                    isError: true,
                  };
                }
              }
              return await provider.callTool(
                {
                  id: call.id,
                  name: def.name,
                  arguments: call.arguments,
                },
                {
                  ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
                  ...(ctx?.signal ? { signal: ctx.signal } : {}),
                  ...(ctx?.report ? { report: ctx.report } : {}),
                  ...(ctx?.metadata || ctx?.sessionId
                    ? {
                        metadata: {
                          ...(ctx?.metadata ?? {}),
                          ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
                        },
                      }
                    : {}),
                },
              );
            } catch (err) {
              const message =
                err instanceof Error ? err.message : String(err);
              return {
                content: [
                  {
                    type: "text",
                    text: `Tool error: ${message}`,
                  },
                ],
                isError: true,
              };
            }
          },
        });
      }
    }

    return tools;
  }

  resolveEffectivePermissionMode(cwd?: string): PermissionMode {
    const { global: g, project: p, local: l } = this.readLayeredConfigs(cwd);
    const candidate = l.permissionMode ?? p.permissionMode ?? g.permissionMode;
    return isValidPermissionMode(candidate) ? candidate : "default";
  }

  resolveWorkspaceModelOverride(cwd?: string): ModelRef | undefined {
    const { global: g, project: p, local: l } = this.readLayeredConfigs(cwd);
    const mergedTiers: Record<string, string> = {
      ...(g.models?.tiers ?? {}),
      ...(p.models?.tiers ?? {}),
      ...(l.models?.tiers ?? {}),
    };
    const rawDefault = l.models?.default ?? p.models?.default;
    if (!rawDefault || rawDefault.trim().length === 0) {
      // Check if project/local overrode the "default" tier directly
      const projectDefaultTier = l.models?.tiers?.default ?? p.models?.tiers?.default;
      if (projectDefaultTier && projectDefaultTier.trim().length > 0) {
        return parseModelRefString(projectDefaultTier);
      }
      return undefined;
    }
    const trimmed = rawDefault.trim();
    if (trimmed in mergedTiers && mergedTiers[trimmed]) {
      return parseModelRefString(mergedTiers[trimmed]!);
    }
    if (trimmed === "fast" || trimmed === "default" || trimmed === "strong") {
      return undefined;
    }
    return parseModelRefString(trimmed);
  }

  private async resolveSingleMcpSpec(
    name: string,
    cwd?: string,
  ): Promise<RuntimeMcpServerSpec> {
    const trimmed = name.trim();
    const resolvedCwd =
      cwd && cwd.trim().length > 0 ? path.resolve(cwd) : undefined;
    const entries = this.listMcpServers(resolvedCwd);
    const listEntry = entries.find((s) => s.name === trimmed);
    const allDefs = this.collectAllMcpDefs(resolvedCwd);
    const def = allDefs.get(trimmed);
    if (!listEntry || !def) {
      throw new AppError(
        "MCP_NOT_FOUND",
        -32004,
        `MCP server "${trimmed}" not found`,
        { name: trimmed },
      );
    }
    if (listEntry.trustState === "untrusted") {
      throw new AppError(
        "MCP_UNTRUSTED",
        -32003,
        `Workspace MCP server "${trimmed}" is not trusted yet. Approve workspace MCP trust first.`,
        { name: trimmed, cwd: resolvedCwd },
      );
    }
    const [env, headers] = await Promise.all([
      this.interpolateRecord(def.config.env),
      this.interpolateRecord(def.config.headers),
    ]);
    return {
      name: trimmed,
      transport: def.config.transport,
      ...(def.config.command ? { command: def.config.command } : {}),
      ...(def.config.args ? { args: def.config.args } : {}),
      ...(def.config.url ? { url: def.config.url } : {}),
      ...(env ? { env } : {}),
      ...(headers ? { headers } : {}),
      ...(def.config.cwd ? { cwd: def.config.cwd } : {}),
    };
  }

  async probeMcpServer(params: {
    readonly name: string;
    readonly cwd?: string;
  }): Promise<RuntimeMcpProbeResult> {
    const runtime = this.getActiveRuntime();
    if (!runtime?.probeMcpServer) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        "Active runtime does not support probing MCP servers",
      );
    }
    const spec = await this.resolveSingleMcpSpec(params.name, params.cwd);
    return runtime.probeMcpServer(spec, {
      ...(params.cwd ? { cwd: path.resolve(params.cwd) } : {}),
    });
  }

  async loginMcpServer(params: {
    readonly name: string;
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly openBrowser?: boolean;
    readonly force?: boolean;
  }): Promise<RuntimeMcpLoginResult & { readonly authorizationUrl?: string }> {
    const runtime = this.getActiveRuntime();
    if (!runtime?.loginMcpServer) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        "Active runtime does not support MCP OAuth login",
      );
    }
    const spec = await this.resolveSingleMcpSpec(params.name, params.cwd);
    let capturedUrl: string | undefined;

    const result = await runtime.loginMcpServer(spec, {
      ...(params.cwd ? { cwd: path.resolve(params.cwd) } : {}),
      ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}),
      ...(params.force ? { force: true } : {}),
      onAuthorizationUrl: (authUrl) => {
        capturedUrl = authUrl;
        this.kernel.events.emit(MCP_OAUTH_URL_TOPIC, {
          name: spec.name,
          url: authUrl,
        });
        if (params.openBrowser !== false) {
          const opener = this.openExternalUrl ?? openSystemBrowserUrl;
          void Promise.resolve(opener(authUrl)).catch(() => undefined);
        }
      },
    });

    this.emitUpdated(params.cwd);
    return {
      ...result,
      ...(capturedUrl ? { authorizationUrl: capturedUrl } : {}),
    };
  }

  async logoutMcpServer(params: {
    readonly name: string;
    readonly cwd?: string;
  }): Promise<{ readonly name: string; readonly removed: boolean }> {
    const runtime = this.getActiveRuntime();
    if (!runtime?.logoutMcpServer) {
      throw new AppError(
        "CAPABILITY_UNSUPPORTED",
        -32004,
        "Active runtime does not support MCP OAuth logout",
      );
    }
    const spec = await this.resolveSingleMcpSpec(params.name, params.cwd);
    const { removed } = await runtime.logoutMcpServer(spec);
    this.emitUpdated(params.cwd);
    return { name: spec.name, removed };
  }

  async resolveForSession(
    cwd: string,
    options?: {
      readonly model?: ModelRef;
      readonly runtimeId?: string;
      readonly sessionId?: string;
    },
  ): Promise<ResolvedSessionCapabilities> {
    const resolvedCwd = path.resolve(cwd);
    const modelOverride = this.resolveWorkspaceModelOverride(resolvedCwd);
    const effectiveModel = options?.model ?? modelOverride;
    const allDefs = this.collectAllMcpDefs(resolvedCwd);

    const mcpEntries = this.listMcpServers(resolvedCwd);
    const eligibleMcp = mcpEntries
      .filter((item) => item.enabled && item.trustState !== "untrusted")
      .map((item) => ({ item, raw: allDefs.get(item.name)?.config }))
      .filter(
        (
          x,
        ): x is {
          item: (typeof mcpEntries)[number];
          raw: StoredMcpServerConfig;
        } => Boolean(x.raw),
      );

    const [resolvedMcp, allSkills, contextFiles, tools] = await Promise.all([
      Promise.all(
        eligibleMcp.map(async ({ item, raw }): Promise<RuntimeMcpServerSpec> => {
          const [env, headers] = await Promise.all([
            this.interpolateRecord(raw.env),
            this.interpolateRecord(raw.headers),
          ]);
          return {
            name: item.name,
            transport: raw.transport,
            ...(raw.command ? { command: raw.command } : {}),
            ...(raw.args ? { args: raw.args } : {}),
            ...(raw.url ? { url: raw.url } : {}),
            ...(env ? { env } : {}),
            ...(headers ? { headers } : {}),
            ...(raw.cwd ? { cwd: raw.cwd } : {}),
            ...(item.disabledTools && item.disabledTools.length > 0
              ? { disabledTools: item.disabledTools }
              : {}),
          };
        }),
      ),
      this.listSkills(resolvedCwd),
      this.listContextFiles(resolvedCwd),
      this.buildRuntimeTools({
        cwd: resolvedCwd,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(options?.runtimeId ? { runtimeId: options.runtimeId } : {}),
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      }),
    ]);

    const activeSkills: RuntimeSkillSpec[] = allSkills
      .filter((s) => s.enabled)
      .map((s) => ({
        name: s.name,
        description: s.description,
        filePath: s.filePath,
        baseDir: s.baseDir,
        source: s.source,
        ...(s.hide !== undefined ? { hide: s.hide } : {}),
      }));

    const runtimeContextFiles: RuntimeContextFile[] = contextFiles.map((f) => ({
      path: f.path,
      content: f.content,
    }));

    return {
      mcpServers: resolvedMcp,
      skills: activeSkills,
      contextFiles: runtimeContextFiles,
      tools,
      permissionMode: this.resolveEffectivePermissionMode(resolvedCwd),
      ...(modelOverride ? { model: modelOverride } : {}),
    };
  }
}

function maskSensitiveMap(
  rec: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (
      v.includes(SECRET_REF_PREFIX) ||
      v.includes("${") ||
      !/secret|token|key|password|authorization/i.test(k)
    ) {
      out[k] = v;
    } else {
      out[k] = "[redacted]";
    }
  }
  return out;
}
