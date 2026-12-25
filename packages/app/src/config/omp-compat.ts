import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { expandHomePath } from "../mira-config.ts";
import {
  isPlainObject,
  type CompatConfig,
  type ConfigDiagnostic,
  type DangerFloorRule,
} from "./config-schema.ts";

export interface CompatCheckedFile {
  readonly kind:
    | "globalConfig"
    | "projectConfig"
    | "globalGuard"
    | "guard"
    | "profile"
    | "teamWatch"
    | "dangerFloor"
    | "titleSystem"
    | "globalAgents"
    | "projectAgents";
  readonly path: string;
  readonly exists: boolean;
  readonly mtimeMs?: number;
}

export interface OmpCompatReadResult {
  readonly data: Record<string, unknown>;
  readonly diagnostics: readonly ConfigDiagnostic[];
  readonly checkedFiles: readonly CompatCheckedFile[];
}

interface CachedYamlFile {
  readonly exists: boolean;
  readonly mtimeMs: number;
  readonly size: number;
  readonly parsed?: Record<string, unknown>;
  readonly error?: string;
}

function resolveMaybeRelative(rawPath: string, baseDir: string): string {
  const expanded = expandHomePath(rawPath);
  if (path.isAbsolute(expanded)) {
    return path.resolve(expanded);
  }
  return path.resolve(baseDir, expanded);
}

function setNested(
  target: Record<string, unknown>,
  segments: readonly string[],
  value: unknown,
): void {
  if (value === undefined) return;
  let cursor = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (!isPlainObject(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]!] = value;
}

function normalizeThresholdScalar(raw: unknown): unknown {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const withoutPct = trimmed.endsWith("%") ? trimmed.slice(0, -1).trim() : trimmed;
    const num = Number(withoutPct);
    if (Number.isFinite(num)) {
      return Math.round(num);
    }
  }
  return raw;
}

function normalizeThresholdValue(raw: unknown): unknown {
  if (isPlainObject(raw)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      const normalized = normalizeThresholdScalar(v);
      if (normalized !== undefined) {
        out[k] = normalized;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return normalizeThresholdScalar(raw);
}

function extractModelTagLabel(rawTag: unknown): string | undefined {
  if (typeof rawTag === "string" && rawTag.trim()) {
    return rawTag.trim();
  }
  if (isPlainObject(rawTag) && typeof rawTag.name === "string" && rawTag.name.trim()) {
    return rawTag.name.trim();
  }
  return undefined;
}

function normalizeDangerRules(raw: unknown): DangerFloorRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rules: DangerFloorRule[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item === "string" && item.trim()) {
      rules.push({
        id: `compat-rule-${i + 1}`,
        pattern: item.trim(),
        severity: "high",
      });
    } else if (isPlainObject(item) && typeof item.pattern === "string" && item.pattern.trim()) {
      rules.push({
        id:
          typeof item.id === "string" && item.id.trim()
            ? item.id.trim()
            : `compat-rule-${i + 1}`,
        pattern: item.pattern.trim(),
        ...(typeof item.reason === "string" && item.reason.trim()
          ? { reason: item.reason.trim() }
          : {}),
        severity: item.severity === "critical" ? "critical" : "high",
      });
    }
  }
  return rules.length > 0 ? rules : undefined;
}

/**
 * Read-only compatibility reader for legacy external config files.
 * Never writes back to any file; caches parses by (mtimeMs, size) for hot reload.
 */
export class OmpCompatReader {
  private readonly homeDir: string;
  private readonly yamlCache = new Map<string, CachedYamlFile>();

  constructor(homeDir = os.homedir()) {
    this.homeDir = homeDir;
  }

  private readYamlCached(filePath: string): CachedYamlFile {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      const entry: CachedYamlFile = { exists: false, mtimeMs: 0, size: 0 };
      this.yamlCache.set(filePath, entry);
      return entry;
    }
    if (!stat.isFile()) {
      const entry: CachedYamlFile = { exists: false, mtimeMs: 0, size: 0 };
      this.yamlCache.set(filePath, entry);
      return entry;
    }
    const cached = this.yamlCache.get(filePath);
    if (
      cached?.exists &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached;
    }
    try {
      const content = fs.readFileSync(filePath, "utf8");
      if (!content.trim()) {
        const entry: CachedYamlFile = {
          exists: true,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          parsed: {},
        };
        this.yamlCache.set(filePath, entry);
        return entry;
      }
      const parsed = parseYaml(content);
      if (!isPlainObject(parsed)) {
        const entry: CachedYamlFile = {
          exists: true,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          error: "Expected YAML mapping at document root",
        };
        this.yamlCache.set(filePath, entry);
        return entry;
      }
      const entry: CachedYamlFile = {
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        parsed,
      };
      this.yamlCache.set(filePath, entry);
      return entry;
    } catch (err) {
      const entry: CachedYamlFile = {
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        error: err instanceof Error ? err.message : String(err),
      };
      this.yamlCache.set(filePath, entry);
      return entry;
    }
  }

  private statPath(targetPath: string, expectDir: boolean): {
    exists: boolean;
    mtimeMs?: number;
  } {
    try {
      const stat = fs.statSync(targetPath);
      const match = expectDir ? stat.isDirectory() : stat.isFile();
      return match ? { exists: true, mtimeMs: stat.mtimeMs } : { exists: false };
    } catch {
      return { exists: false };
    }
  }

  read(compat: CompatConfig["omp"], cwd?: string): OmpCompatReadResult {
    if (!compat.enabled) {
      return { data: {}, diagnostics: [], checkedFiles: [] };
    }

    const data: Record<string, unknown> = {};
    const diagnostics: ConfigDiagnostic[] = [];
    const checkedFiles: CompatCheckedFile[] = [];

    const paths = compat.paths ?? {};
    const ompHome = path.join(this.homeDir, ".omp", "agent");

    const globalConfigPath = paths.globalConfig
      ? resolveMaybeRelative(paths.globalConfig, this.homeDir)
      : path.join(ompHome, "config.yml");
    const globalGuardPath = paths.globalGuard
      ? resolveMaybeRelative(paths.globalGuard, this.homeDir)
      : path.join(ompHome, "team", "guard.yml");
    const teamWatchPath = paths.teamWatch
      ? resolveMaybeRelative(paths.teamWatch, this.homeDir)
      : path.join(ompHome, "team-watch.yml");
    const dangerFloorPath = paths.dangerFloor
      ? resolveMaybeRelative(paths.dangerFloor, this.homeDir)
      : path.join(ompHome, "danger-floor.yml");
    const globalAgentsPath = paths.globalAgents
      ? resolveMaybeRelative(paths.globalAgents, this.homeDir)
      : path.join(ompHome, "agents");

    // 1. Global compat config.yml
    const globalCfg = this.readYamlCached(globalConfigPath);
    checkedFiles.push({
      kind: "globalConfig",
      path: globalConfigPath,
      exists: globalCfg.exists,
      ...(globalCfg.exists ? { mtimeMs: globalCfg.mtimeMs } : {}),
    });
    if (globalCfg.error) {
      diagnostics.push({
        key: "compat.omp.globalConfig",
        layer: "compat",
        filePath: globalConfigPath,
        reason: `Failed to parse compatibility config: ${globalCfg.error}`,
        severity: "warning",
        category: "invalid",
        fixable: false,
        fix: `Fix the YAML syntax error in ${globalConfigPath}.`,
      });
    } else if (globalCfg.parsed) {
      this.applyGlobalCompatConfig(globalCfg.parsed, data);
    }

    // 1b. Global parent team/guard.yml
    const globalGuardCfg = this.readYamlCached(globalGuardPath);
    checkedFiles.push({
      kind: "globalGuard",
      path: globalGuardPath,
      exists: globalGuardCfg.exists,
      ...(globalGuardCfg.exists ? { mtimeMs: globalGuardCfg.mtimeMs } : {}),
    });
    if (globalGuardCfg.error) {
      diagnostics.push({
        key: "team.guard",
        layer: "compat",
        filePath: globalGuardPath,
        reason: `Failed to parse global compatibility guard config: ${globalGuardCfg.error}`,
        severity: "warning",
        category: "invalid",
        fixable: false,
        fix: `Fix the YAML syntax error in ${globalGuardPath}.`,
      });
    } else if (globalGuardCfg.parsed) {
      this.applyGuardConfig(globalGuardCfg.parsed, data);
    }

    // 2. Global team-watch.yml
    const watchCfg = this.readYamlCached(teamWatchPath);
    checkedFiles.push({
      kind: "teamWatch",
      path: teamWatchPath,
      exists: watchCfg.exists,
      ...(watchCfg.exists ? { mtimeMs: watchCfg.mtimeMs } : {}),
    });
    if (watchCfg.error) {
      diagnostics.push({
        key: "team.watch",
        layer: "compat",
        filePath: teamWatchPath,
        reason: `Failed to parse compatibility watch config: ${watchCfg.error}`,
        severity: "warning",
        category: "invalid",
        fixable: false,
        fix: `Fix the YAML syntax error in ${teamWatchPath}.`,
      });
    } else if (watchCfg.parsed) {
      this.applyTeamWatchConfig(watchCfg.parsed, data);
    }

    // 3. Global danger-floor.yml
    const dangerCfg = this.readYamlCached(dangerFloorPath);
    checkedFiles.push({
      kind: "dangerFloor",
      path: dangerFloorPath,
      exists: dangerCfg.exists,
      ...(dangerCfg.exists ? { mtimeMs: dangerCfg.mtimeMs } : {}),
    });
    if (dangerCfg.error) {
      diagnostics.push({
        key: "hooks.dangerFloor",
        layer: "compat",
        filePath: dangerFloorPath,
        reason: `Failed to parse compatibility danger-floor config: ${dangerCfg.error}`,
        severity: "warning",
        category: "invalid",
        fixable: false,
        fix: `Fix the YAML syntax error in ${dangerFloorPath}.`,
      });
    } else if (dangerCfg.parsed) {
      const rules = normalizeDangerRules(dangerCfg.parsed.rules);
      if (rules) {
        setNested(data, ["hooks", "dangerFloor", "rules"], rules);
      }
      if (isPlainObject(dangerCfg.parsed.skip)) {
        setNested(data, ["hooks", "dangerFloor", "skip"], dangerCfg.parsed.skip);
      }
    }

    // 4. Agent directories
    const discoveredAgentDirs: string[] = [];
    const globalAgentsStat = this.statPath(globalAgentsPath, true);
    checkedFiles.push({
      kind: "globalAgents",
      path: globalAgentsPath,
      exists: globalAgentsStat.exists,
      ...(globalAgentsStat.mtimeMs !== undefined
        ? { mtimeMs: globalAgentsStat.mtimeMs }
        : {}),
    });
    if (globalAgentsStat.exists) {
      discoveredAgentDirs.push(globalAgentsPath);
    }

    // Project-scoped compat files
    if (cwd) {
      const projectCfgPath = paths.projectConfig
        ? resolveMaybeRelative(paths.projectConfig, cwd)
        : path.join(cwd, ".omp", "config.yml");
      const projectCfg = this.readYamlCached(projectCfgPath);
      checkedFiles.push({
        kind: "projectConfig",
        path: projectCfgPath,
        exists: projectCfg.exists,
        ...(projectCfg.exists ? { mtimeMs: projectCfg.mtimeMs } : {}),
      });
      if (projectCfg.error) {
        diagnostics.push({
          key: "compat.omp.projectConfig",
          layer: "compat",
          filePath: projectCfgPath,
          reason: `Failed to parse project compatibility config: ${projectCfg.error}`,
          severity: "warning",
          category: "invalid",
          fixable: false,
          fix: `Fix the YAML syntax error in ${projectCfgPath}.`,
        });
      } else if (projectCfg.parsed) {
        this.applyGlobalCompatConfig(projectCfg.parsed, data);
      }

      const guardPath = paths.guard
        ? resolveMaybeRelative(paths.guard, cwd)
        : path.join(cwd, ".omp", "team", "guard.yml");
      const guardCfg = this.readYamlCached(guardPath);
      checkedFiles.push({
        kind: "guard",
        path: guardPath,
        exists: guardCfg.exists,
        ...(guardCfg.exists ? { mtimeMs: guardCfg.mtimeMs } : {}),
      });
      if (guardCfg.error) {
        diagnostics.push({
          key: "team.guard",
          layer: "compat",
          filePath: guardPath,
          reason: `Failed to parse compatibility guard config: ${guardCfg.error}`,
          severity: "warning",
          category: "invalid",
          fixable: false,
          fix: `Fix the YAML syntax error in ${guardPath}.`,
        });
      } else if (guardCfg.parsed) {
        this.applyGuardConfig(guardCfg.parsed, data);
      }

      const profilePath = paths.profile
        ? resolveMaybeRelative(paths.profile, cwd)
        : path.join(cwd, ".omp", "team", "profile.md");
      const profileStat = this.statPath(profilePath, false);
      checkedFiles.push({
        kind: "profile",
        path: profilePath,
        exists: profileStat.exists,
        ...(profileStat.mtimeMs !== undefined
          ? { mtimeMs: profileStat.mtimeMs }
          : {}),
      });
      if (profileStat.exists) {
        setNested(data, ["team", "profile"], profilePath);
      }

      const titleSystemPath = paths.titleSystem
        ? resolveMaybeRelative(paths.titleSystem, cwd)
        : path.join(cwd, ".omp", "TITLE_SYSTEM.md");
      const titleStat = this.statPath(titleSystemPath, false);
      checkedFiles.push({
        kind: "titleSystem",
        path: titleSystemPath,
        exists: titleStat.exists,
        ...(titleStat.mtimeMs !== undefined ? { mtimeMs: titleStat.mtimeMs } : {}),
      });
      if (titleStat.exists) {
        setNested(data, ["session", "titlePrompt"], titleSystemPath);
      }

      const projectAgentsPath = paths.projectAgents
        ? resolveMaybeRelative(paths.projectAgents, cwd)
        : path.join(cwd, ".omp", "agents");
      const projectAgentsStat = this.statPath(projectAgentsPath, true);
      checkedFiles.push({
        kind: "projectAgents",
        path: projectAgentsPath,
        exists: projectAgentsStat.exists,
        ...(projectAgentsStat.mtimeMs !== undefined
          ? { mtimeMs: projectAgentsStat.mtimeMs }
          : {}),
      });
      if (projectAgentsStat.exists) {
        discoveredAgentDirs.unshift(projectAgentsPath);
      }
    }

    if (discoveredAgentDirs.length > 0) {
      setNested(data, ["agents", "paths"], discoveredAgentDirs);
    }

    return { data, diagnostics, checkedFiles };
  }

  private applyGlobalCompatConfig(
    parsed: Record<string, unknown>,
    out: Record<string, unknown>,
  ): void {
    // modelRoles: { <name>: "provider/model" | { model, label } }
    if (isPlainObject(parsed.modelRoles)) {
      const existingRoles = isPlainObject(out.modelRoles)
        ? { ...(out.modelRoles as Record<string, { model: string; label?: string }>) }
        : {};
      const roles: Record<string, { model: string; label?: string }> = existingRoles;
      const tags = isPlainObject(parsed.modelTags)
        ? (parsed.modelTags as Record<string, unknown>)
        : {};
      for (const [roleName, rawRole] of Object.entries(parsed.modelRoles)) {
        const tagLabel =
          extractModelTagLabel(tags[roleName]) ?? roles[roleName]?.label;
        if (typeof rawRole === "string" && rawRole.trim()) {
          roles[roleName] = {
            model: rawRole.trim(),
            ...(tagLabel ? { label: tagLabel } : {}),
          };
        } else if (
          isPlainObject(rawRole) &&
          typeof rawRole.model === "string" &&
          rawRole.model.trim()
        ) {
          const label =
            typeof rawRole.label === "string" && rawRole.label.trim()
              ? rawRole.label.trim()
              : tagLabel;
          roles[roleName] = {
            model: rawRole.model.trim(),
            ...(label ? { label } : {}),
          };
        }
      }
      if (Object.keys(roles).length > 0) {
        setNested(out, ["modelRoles"], roles);
      }
    }

    // task.* -> team.* / agents.*
    if (isPlainObject(parsed.task)) {
      const task = parsed.task;
      if (Array.isArray(task.disabledAgents)) {
        setNested(out, ["agents", "disabled"], task.disabledAgents);
      }
      if (typeof task.showResolvedModel === "boolean") {
        setNested(out, ["team", "showResolvedModel"], task.showResolvedModel);
      } else if (typeof task.showResolvedModelBadge === "boolean") {
        setNested(
          out,
          ["team", "showResolvedModel"],
          task.showResolvedModelBadge,
        );
      }
      if (task.maxEffort !== undefined) {
        setNested(out, ["team", "maxEffort"], task.maxEffort);
      }
      if (task.maxConcurrent !== undefined) {
        const normalizedMaxConcurrent =
          typeof task.maxConcurrent === "string" &&
          task.maxConcurrent.trim().toLowerCase() === "unlimited"
            ? "unlimited"
            : task.maxConcurrent;
        setNested(out, ["team", "maxConcurrent"], normalizedMaxConcurrent);
      }
      if (task.agentIdleTtlMs !== undefined) {
        setNested(out, ["team", "agentIdleTtlMs"], task.agentIdleTtlMs);
      }
      if (task.agentSoftRequestBudget !== undefined) {
        setNested(
          out,
          ["team", "agentSoftRequestBudget"],
          task.agentSoftRequestBudget,
        );
      }
      const rawCompactionThreshold =
        task.agentCompactionThreshold ?? task.agentCompactionThresholdOverrides;
      if (rawCompactionThreshold !== undefined) {
        setNested(
          out,
          ["team", "agentCompactionThreshold"],
          normalizeThresholdValue(rawCompactionThreshold),
        );
      }
    }
  }

  private applyTeamWatchConfig(
    parsed: Record<string, unknown>,
    out: Record<string, unknown>,
  ): void {
    const directKeys = [
      "enabled",
      "enforce",
      "hardCap",
      "handoffNoticeAt",
      "replyMaxChars",
      "repeatLimit",
      "sleepPollMinSeconds",
      "stallMinutes",
      "externalWaitMinutes",
      "memberCommands",
      "memberDelivery",
      "memberWritePaths",
      "scriptGuard",
      "judgeModel",
    ] as const;
    for (const k of directKeys) {
      if (parsed[k] !== undefined) {
        const val =
          k === "handoffNoticeAt"
            ? normalizeThresholdValue(parsed[k])
            : parsed[k];
        setNested(out, ["team", "watch", k], val);
      }
    }

    // Nested `judge.model` -> `team.watch.judgeModel` when top-level `judgeModel` is absent
    if (
      parsed.judgeModel === undefined &&
      isPlainObject(parsed.judge) &&
      typeof parsed.judge.model === "string" &&
      parsed.judge.model.trim().length > 0
    ) {
      setNested(out, ["team", "watch", "judgeModel"], parsed.judge.model.trim());
    }

    // Global `contextGate` inside team-watch.yml -> `team.guard.contextGate`
    if (parsed.contextGate !== undefined) {
      const normalizedGate = normalizeThresholdScalar(parsed.contextGate);
      if (normalizedGate !== undefined) {
        setNested(out, ["team", "guard", "contextGate"], normalizedGate);
      }
    }

    // Nested per-role overrides under `roles.<roleName>.{hardCap, handoffNoticeAt, replyMaxChars, stallMinutes, externalWaitMinutes}`
    const roleScopedWatchKeys = [
      "hardCap",
      "handoffNoticeAt",
      "replyMaxChars",
      "stallMinutes",
      "externalWaitMinutes",
    ] as const;

    if (isPlainObject(parsed.roles)) {
      for (const watchKey of roleScopedWatchKeys) {
        const perRole: Record<string, unknown> = {};
        const topVal = parsed[watchKey];
        if (typeof topVal === "number" && Number.isFinite(topVal)) {
          perRole.default = Math.round(topVal);
        } else if (isPlainObject(topVal)) {
          Object.assign(perRole, topVal);
        }
        let foundRoleOverride = false;
        for (const [roleName, roleCfg] of Object.entries(parsed.roles)) {
          if (!isPlainObject(roleCfg) || roleCfg[watchKey] === undefined) {
            continue;
          }
          const normalized =
            watchKey === "handoffNoticeAt"
              ? normalizeThresholdScalar(roleCfg[watchKey])
              : typeof roleCfg[watchKey] === "number" &&
                  Number.isFinite(roleCfg[watchKey])
                ? Math.round(roleCfg[watchKey] as number)
                : undefined;
          if (normalized !== undefined) {
            perRole[roleName] = normalized;
            foundRoleOverride = true;
          }
        }
        if (foundRoleOverride) {
          setNested(out, ["team", "watch", watchKey], perRole);
        }
      }
    }

    // `qaExternalWaitMinutes` shorthand -> merge into `team.watch.externalWaitMinutes.qa`
    if (
      typeof parsed.qaExternalWaitMinutes === "number" &&
      Number.isFinite(parsed.qaExternalWaitMinutes)
    ) {
      const watchObj = isPlainObject(out.team) && isPlainObject(out.team.watch)
        ? (out.team.watch as Record<string, unknown>)
        : {};
      const existingExt = watchObj.externalWaitMinutes;
      const mergedExt: Record<string, unknown> = isPlainObject(existingExt)
        ? { ...existingExt }
        : typeof existingExt === "number"
          ? { default: existingExt }
          : {};
      mergedExt.qa = Math.round(parsed.qaExternalWaitMinutes);
      setNested(out, ["team", "watch", "externalWaitMinutes"], mergedExt);
    }
  }

  private applyGuardConfig(
    parsed: Record<string, unknown>,
    out: Record<string, unknown>,
  ): void {
    if (isPlainObject(parsed.flow)) {
      for (const k of ["team", "tier", "allow", "escalate"] as const) {
        if (parsed.flow[k] !== undefined) {
          setNested(out, ["team", "flow", k], parsed.flow[k]);
        }
      }
    }
    const guardSrc = isPlainObject(parsed.guard) ? parsed.guard : parsed;
    const mergeMapKeys = [
      "writePaths",
      "readPaths",
      "readSkills",
      "tools",
      "commands",
    ] as const;
    const existingGuard =
      isPlainObject(out.team) && isPlainObject(out.team.guard)
        ? (out.team.guard as Record<string, unknown>)
        : {};

    for (const mapKey of mergeMapKeys) {
      if (isPlainObject(guardSrc[mapKey])) {
        const mergedMap: Record<string, unknown> = isPlainObject(
          existingGuard[mapKey],
        )
          ? { ...(existingGuard[mapKey] as Record<string, unknown>) }
          : {};
        for (const [k, v] of Object.entries(
          guardSrc[mapKey] as Record<string, unknown>,
        )) {
          if (v === null) {
            mergedMap[k] = null;
          } else if (typeof v === "string") {
            mergedMap[k] = v;
          }
        }
        setNested(out, ["team", "guard", mapKey], mergedMap);
      }
    }

    for (const k of [
      "enabled",
      "localHttp",
      "forbidRoles",
      "leadPathsAlways",
      "roles",
      "allow",
      "continuationLimit",
      "contextGate",
      "gates",
      "planGate",
      "dynamicGate",
      "surfaceGate",
    ] as const) {
      if (guardSrc[k] !== undefined) {
        const val =
          k === "contextGate"
            ? normalizeThresholdScalar(guardSrc[k])
            : guardSrc[k];
        setNested(out, ["team", "guard", k], val);
      }
    }
    // Optional watch overrides in guard.yml
    for (const k of [
      "memberCommands",
      "memberDelivery",
      "memberWritePaths",
    ] as const) {
      if (parsed[k] !== undefined) {
        setNested(out, ["team", "watch", k], parsed[k]);
      }
    }
  }
}
