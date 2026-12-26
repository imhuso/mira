import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  isMap,
  isPair,
  isScalar,
  parse as parseYaml,
  parseDocument,
  Scalar,
  stringify as stringifyYaml,
  type Document,
} from "yaml";
import {
  externalProjectConfigPath,
  inferMiraHomeDir,
  legacyProjectLocalConfigPath,
  onMiraConfigChanged,
  projectConfigPath,
  resolveDefaultMiraConfigPath,
} from "../mira-config.ts";
import {
  detectModelRedirectCycles,
  normalizeModelRedirectRule,
  parseModelRedirectTo,
  validateModelRedirectRule,
  type StoredModelRedirectRule,
} from "../model-redirects.ts";
import {
  BUILTIN_DANGER_FLOOR_RULES,
  CONFIG_KEY_METADATA,
  coerceValueForSchema,
  configKeySetCommand,
  createDefaultUnifiedConfig,
  getConfigKeyMetadata,
  isPlainObject,
  lookupDeprecatedConfigEntry,
  lookupFieldSchema,
  planDeprecatedConfigMigration,
  resolveForRole,
  sanitizeUnifiedLayer,
  UNIFIED_NAMESPACE_ROOTS,
  unifiedNamespacesSchema,
  type ConfigDiagnostic,
  type ConfigKeyText,
  type ConfigKeyValueDoc,
  type ConfigLayer,
  type DangerFloorRule,
  type DeprecatedConfigKind,
  type RoleOverridable,
  type UnifiedNamespaceRoot,
  type UnifiedNamespacesConfig,
  type WritableConfigScope,
} from "./config-schema.ts";
import { vendorOf } from "../model-vendor.ts";
import { OmpCompatReader } from "./omp-compat.ts";

export interface CheckedConfigFile {
  readonly layer: ConfigLayer;
  readonly path: string;
  readonly exists: boolean;
  readonly mtimeMs?: number;
}

export interface LayerContribution {
  readonly layer: ConfigLayer;
  readonly defined: boolean;
  readonly value?: unknown;
  /** Where this layer lives; placeholders in angle brackets when no cwd is known. */
  readonly filePath: string;
}

/** Human-readable location of each config layer (shown when no cwd is given). */
export const CONFIG_LAYER_LOCATIONS: Readonly<Record<ConfigLayer, string>> = {
  default: "(built-in defaults)",
  compat: "(compatible external agent config, read-only)",
  global: "~/.mira/config.yml",
  project: "<repo>/.mira/config.yml",
  local: "~/.mira/projects/<id>/config.yml",
};

export interface ConfigExplainResult {
  readonly key: string;
  readonly value: unknown;
  readonly source: ConfigLayer;
  readonly defaultValue: unknown;
  readonly allowedScopes: readonly WritableConfigScope[];
  readonly roleOverridable: boolean;
  readonly role?: string;
  readonly description?: ConfigKeyText;
  readonly values?: readonly ConfigKeyValueDoc[];
  readonly example?: string;
  /** Command that changes this key. */
  readonly setCommand?: string;
  readonly layers: readonly LayerContribution[];
  readonly diagnostics: readonly ConfigDiagnostic[];
}

export interface ConfigDoctorOptions {
  readonly cwd?: string;
  readonly all?: boolean;
  readonly workspacePaths?: readonly string[];
  /**
   * Optional list of available model specs (`provider/id`) from `ModelService.listModels`,
   * used to verify cross-vendor verifier availability when `strict` rigor is enabled.
   */
  readonly availableModels?: readonly string[];
  /** Optional map from routing-group spec to resolved concrete target model. */
  readonly resolvedGroupModels?: Readonly<Record<string, string | undefined>>;
  /**
   * When true, checks whether a default conversation model is configured and reports
   * an error (no available lead candidates either) or warning (lead candidates available).
   */
  readonly checkDefaultModel?: boolean;
  /** Optional count of currently available enabled lead candidates from `ModelService.getLeadCandidates`. */
  readonly availableLeadCandidateCount?: number;
}

export interface ConfigDoctorFileGroup {
  readonly filePath: string;
  readonly layer: ConfigLayer;
  readonly workspacePath?: string;
  readonly issues: readonly ConfigDiagnostic[];
}

export interface ConfigDoctorResult {
  readonly ok: boolean;
  readonly checkedFiles: readonly CheckedConfigFile[];
  readonly issues: readonly ConfigDiagnostic[];
  readonly groups: readonly ConfigDoctorFileGroup[];
}

export interface ConfigDoctorFixOptions {
  readonly cwd?: string;
  readonly all?: boolean;
  readonly dryRun?: boolean;
  readonly workspacePaths?: readonly string[];
  readonly availableModels?: readonly string[];
  readonly resolvedGroupModels?: Readonly<Record<string, string | undefined>>;
  readonly checkDefaultModel?: boolean;
  readonly availableLeadCandidateCount?: number;
}

export interface ConfigDoctorFixAction {
  readonly key: string;
  readonly kind: DeprecatedConfigKind;
  readonly replacementKey?: string;
  readonly summary: string;
  readonly preservedComments?: readonly string[];
}

export interface ConfigDoctorFixFilePlan {
  readonly filePath: string;
  readonly layer: WritableConfigScope;
  readonly workspacePath?: string;
  readonly backupPath?: string;
  readonly actions: readonly ConfigDoctorFixAction[];
}

export interface ConfigDoctorFixResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly actionCount: number;
  readonly files: readonly ConfigDoctorFixFilePlan[];
  readonly changedFiles: readonly string[];
  readonly backups: readonly string[];
  readonly remainingIssues: readonly ConfigDiagnostic[];
}

export interface EffectiveConfigSnapshot {
  readonly config: UnifiedNamespacesConfig;
  readonly diagnostics: readonly ConfigDiagnostic[];
  readonly checkedFiles: readonly CheckedConfigFile[];
  readonly layerMaps: Readonly<Record<ConfigLayer, Record<string, unknown>>>;
  readonly layerPaths: Readonly<Partial<Record<ConfigLayer, string>>>;
  readonly rawMerged: Readonly<Record<string, unknown>>;
}

export interface BatchConfigWriteEntry {
  readonly key: string;
  readonly value: unknown;
  readonly scope: WritableConfigScope;
}

interface CachedSnapshotEntry {
  readonly signature: string;
  readonly snapshot: EffectiveConfigSnapshot;
  checkedThisTick: boolean;
  checkedAt: number;
}

interface CachedLayerFile {
  readonly exists: boolean;
  readonly mtimeMs: number;
  readonly size: number;
  readonly raw: Record<string, unknown>;
  readonly parseError?: string;
}

export interface LayeredConfigServiceOptions {
  readonly globalConfigPath?: string;
  readonly homeDir?: string;
  readonly miraHomeDir?: string;
  /** Minimum ms between synchronous fs.statSync revalidations (default: 2000ms in runtime, 0ms in Vitest). */
  readonly statCheckTtlMs?: number;
}

function getNestedValue(
  obj: Record<string, unknown> | undefined,
  segments: readonly string[],
): { found: boolean; value: unknown } {
  if (!obj) return { found: false, value: undefined };
  let cursor: unknown = obj;
  for (const seg of segments) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, seg)) {
      return { found: false, value: undefined };
    }
    cursor = cursor[seg];
  }
  return { found: cursor !== undefined, value: cursor };
}

function setNestedMutable(
  target: Record<string, unknown>,
  segments: readonly string[],
  value: unknown,
): void {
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

function deleteNestedMutable(
  target: Record<string, unknown>,
  segments: readonly string[],
): boolean {
  if (segments.length === 0) return false;
  const [head, ...rest] = segments;
  if (!head || !Object.hasOwn(target, head)) {
    return false;
  }
  if (rest.length === 0) {
    delete target[head];
    return true;
  }
  const child = target[head];
  if (!isPlainObject(child)) {
    return false;
  }
  const removed = deleteNestedMutable(child, rest);
  if (removed && Object.keys(child).length === 0) {
    delete target[head];
  }
  return removed;
}

function deepClone<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepClone(v);
    }
    return out as T;
  }
  return value;
}

function mergeDangerFloorRules(
  base: readonly DangerFloorRule[],
  extra: readonly DangerFloorRule[],
): DangerFloorRule[] {
  const byId = new Map<string, DangerFloorRule>();
  for (const rule of base) {
    byId.set(rule.id, rule);
  }
  for (const rule of extra) {
    // Built-in rules cannot be removed; appending new IDs or updating non-builtin IDs is allowed.
    const isBuiltin = BUILTIN_DANGER_FLOOR_RULES.some((b) => b.id === rule.id);
    if (!isBuiltin) {
      byId.set(rule.id, rule);
    }
  }
  return [...byId.values()];
}

function mergeLayerObjects(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  prefix = "",
): Record<string, unknown> {
  const out: Record<string, unknown> = deepClone(base);
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (keyPath === "hooks.dangerFloor.rules" && Array.isArray(val)) {
      const existing = Array.isArray(out[key])
        ? (out[key] as DangerFloorRule[])
        : [...BUILTIN_DANGER_FLOOR_RULES];
      out[key] = mergeDangerFloorRules(existing, val as DangerFloorRule[]);
      continue;
    }
    const existing = out[key];
    if (isPlainObject(existing) && isPlainObject(val)) {
      out[key] = mergeLayerObjects(existing, val, keyPath);
    } else {
      out[key] = deepClone(val);
    }
  }
  return out;
}

const LAYERED_SERVICE_REGISTRY_MAX = 64;
const layeredServiceRegistry = new Map<string, LayeredConfigService>();

export function registerLayeredConfigService(
  service: LayeredConfigService,
): void {
  const key = path.resolve(service.globalConfigPath);
  if (
    !layeredServiceRegistry.has(key) &&
    layeredServiceRegistry.size >= LAYERED_SERVICE_REGISTRY_MAX
  ) {
    const oldest = layeredServiceRegistry.keys().next().value;
    if (oldest !== undefined) layeredServiceRegistry.delete(oldest);
  }
  layeredServiceRegistry.set(key, service);
}

onMiraConfigChanged((filePath) => {
  for (const svc of layeredServiceRegistry.values()) {
    svc.invalidateCache(filePath);
  }
});

export function getRegisteredLayeredConfigService(
  globalConfigPath?: string,
): LayeredConfigService | undefined {
  const key = path.resolve(globalConfigPath ?? resolveDefaultMiraConfigPath());
  return layeredServiceRegistry.get(key);
}

const SNAPSHOT_CACHE_MAX = 64;
const FILE_CACHE_MAX = 256;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (!map.has(key) && map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class LayeredConfigService {
  readonly globalConfigPath: string;
  readonly miraHomeDir: string;
  private readonly compatReader: OmpCompatReader;
  private readonly statCheckTtlMs: number;
  private readonly fileCache = new Map<string, CachedLayerFile>();
  private readonly snapshotCache = new Map<string, CachedSnapshotEntry>();

  constructor(options?: LayeredConfigServiceOptions) {
    this.globalConfigPath =
      options?.globalConfigPath ?? resolveDefaultMiraConfigPath();
    this.miraHomeDir =
      options?.miraHomeDir ?? inferMiraHomeDir(this.globalConfigPath);
    this.compatReader = new OmpCompatReader(options?.homeDir ?? os.homedir());
    this.statCheckTtlMs =
      options?.statCheckTtlMs ?? (process.env.VITEST ? 0 : 2_000);
    registerLayeredConfigService(this);
  }

  /**
   * Returns true if `key` belongs to one of the unified config namespaces.
   */
  isUnifiedKey(key: string): boolean {
    const root = key.split(".")[0];
    return (UNIFIED_NAMESPACE_ROOTS as readonly string[]).includes(root ?? "");
  }

  resolveScopeFilePath(scope: WritableConfigScope, cwd?: string): string {
    if (scope === "global") {
      return this.globalConfigPath;
    }
    if (!cwd?.trim()) {
      throw new Error(`Scope "${scope}" requires a project working directory (cwd)`);
    }
    const resolvedCwd = path.resolve(cwd);
    return scope === "project"
      ? projectConfigPath(resolvedCwd)
      : externalProjectConfigPath(resolvedCwd, this.miraHomeDir);
  }

  private readYamlLayerCached(filePath: string): CachedLayerFile {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      const entry: CachedLayerFile = {
        exists: false,
        mtimeMs: 0,
        size: 0,
        raw: {},
      };
      setBounded(this.fileCache, filePath, entry, FILE_CACHE_MAX);
      return entry;
    }
    if (!stat.isFile()) {
      const entry: CachedLayerFile = {
        exists: false,
        mtimeMs: 0,
        size: 0,
        raw: {},
      };
      setBounded(this.fileCache, filePath, entry, FILE_CACHE_MAX);
      return entry;
    }
    const cached = this.fileCache.get(filePath);
    if (
      cached?.exists &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached;
    }
    try {
      const text = fs.readFileSync(filePath, "utf8");
      if (!text.trim()) {
        const entry: CachedLayerFile = {
          exists: true,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          raw: {},
        };
        setBounded(this.fileCache, filePath, entry, FILE_CACHE_MAX);
        return entry;
      }
      const parsed = parseYaml(text);
      if (!isPlainObject(parsed)) {
        const entry: CachedLayerFile = {
          exists: true,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          raw: {},
          parseError: "Expected YAML mapping at document root",
        };
        setBounded(this.fileCache, filePath, entry, FILE_CACHE_MAX);
        return entry;
      }
      const entry: CachedLayerFile = {
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        raw: parsed,
      };
      setBounded(this.fileCache, filePath, entry, FILE_CACHE_MAX);
      return entry;
    } catch (err) {
      const entry: CachedLayerFile = {
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        raw: {},
        parseError: err instanceof Error ? err.message : String(err),
      };
      setBounded(this.fileCache, filePath, entry, FILE_CACHE_MAX);
      return entry;
    }
  }

  private computeCheckedFilesSignature(
    files: readonly CheckedConfigFile[],
  ): string {
    return files
      .map((f) => `${f.layer}:${f.path}:${f.exists ? "1" : "0"}:${f.mtimeMs ?? 0}`)
      .join("|");
  }

  private statSignatureMatches(cached: CachedSnapshotEntry): boolean {
    for (const f of cached.snapshot.checkedFiles) {
      let exists = false;
      let mtimeMs = 0;
      try {
        const st = fs.statSync(f.path);
        exists = st.isFile() || st.isDirectory();
        mtimeMs = exists ? st.mtimeMs : 0;
      } catch {
        exists = false;
        mtimeMs = 0;
      }
      if (exists !== f.exists || mtimeMs !== (f.mtimeMs ?? 0)) {
        return false;
      }
    }
    return true;
  }

  private readYamlLayerWithOverlay(
    filePath: string,
    overlayRawByPath?: ReadonlyMap<string, Record<string, unknown>>,
  ): CachedLayerFile {
    if (overlayRawByPath?.has(filePath)) {
      return {
        exists: true,
        mtimeMs: 0,
        size: 0,
        raw: overlayRawByPath.get(filePath)!,
      };
    }
    return this.readYamlLayerCached(filePath);
  }

  /**
   * Computes the full merged configuration snapshot across all layers with
   * mtime-based hot reload and per-field recovery diagnostics.
   */
  getSnapshot(cwd?: string): EffectiveConfigSnapshot {
    return this.getSnapshotInternal(cwd, undefined);
  }

  private getSnapshotInternal(
    cwd?: string,
    overlayRawByPath?: ReadonlyMap<string, Record<string, unknown>>,
  ): EffectiveConfigSnapshot {
    const resolvedCwd = cwd?.trim() ? path.resolve(cwd) : undefined;
    const cacheKey = resolvedCwd ?? "";
    if (!overlayRawByPath) {
      const cachedSnap = this.snapshotCache.get(cacheKey);
      if (cachedSnap) {
        if (cachedSnap.checkedThisTick) {
          return cachedSnap.snapshot;
        }
        const now = Date.now();
        if (
          this.statCheckTtlMs > 0 &&
          now - cachedSnap.checkedAt < this.statCheckTtlMs
        ) {
          return cachedSnap.snapshot;
        }
        if (this.statSignatureMatches(cachedSnap)) {
          cachedSnap.checkedAt = now;
          cachedSnap.checkedThisTick = true;
          queueMicrotask(() => {
            cachedSnap.checkedThisTick = false;
          });
          return cachedSnap.snapshot;
        }
      }
    }

    const defaults = createDefaultUnifiedConfig();
    const defaultObj = defaults as unknown as Record<string, unknown>;

    const diagnostics: ConfigDiagnostic[] = [];
    const checkedFiles: CheckedConfigFile[] = [];

    // 1. Read global first so we know compat.omp.enabled and compat.omp.paths
    const globalFile = this.readYamlLayerWithOverlay(
      this.globalConfigPath,
      overlayRawByPath,
    );
    checkedFiles.push({
      layer: "global",
      path: this.globalConfigPath,
      exists: globalFile.exists,
      ...(globalFile.exists ? { mtimeMs: globalFile.mtimeMs } : {}),
    });
    if (globalFile.parseError) {
      diagnostics.push({
        key: "*",
        layer: "global",
        filePath: this.globalConfigPath,
        reason: `Failed to parse YAML: ${globalFile.parseError}`,
        severity: "error",
        category: "invalid",
        fixable: false,
        fix: `Fix the YAML syntax error in ${this.globalConfigPath}.`,
      });
    }
    const globalSanitized = sanitizeUnifiedLayer(
      globalFile.raw,
      "global",
      this.globalConfigPath,
    );
    diagnostics.push(...globalSanitized.diagnostics);

    // Resolve effective compat.omp settings from defaults + global
    const mergedForCompat = mergeLayerObjects(defaultObj, globalSanitized.data);
    const parsedForCompat = unifiedNamespacesSchema.safeParse(mergedForCompat);
    const ompCompatConfig = parsedForCompat.success
      ? parsedForCompat.data.compat.omp
      : defaults.compat.omp;

    // 2. Read compat layer (read-only, lowest priority above default)
    const compatRaw = this.compatReader.read(ompCompatConfig, resolvedCwd);
    for (const f of compatRaw.checkedFiles) {
      checkedFiles.push({
        layer: "compat",
        path: f.path,
        exists: f.exists,
        ...(f.mtimeMs !== undefined ? { mtimeMs: f.mtimeMs } : {}),
      });
    }
    diagnostics.push(...compatRaw.diagnostics);
    const existingCompatFile = compatRaw.checkedFiles.find(
      (f) =>
        f.exists &&
        (f.kind === "guard" ||
          f.kind === "projectConfig" ||
          f.kind === "globalGuard" ||
          f.kind === "globalConfig" ||
          f.kind === "teamWatch" ||
          f.kind === "dangerFloor"),
    )?.path;
    const compatSanitized = sanitizeUnifiedLayer(
      compatRaw.data,
      "compat",
      existingCompatFile,
    );
    diagnostics.push(...compatSanitized.diagnostics);

    // 3. Read project & local layers if cwd is provided
    let projectSanitizedData: Record<string, unknown> = {};
    let localSanitizedData: Record<string, unknown> = {};
    let projectRawDoc: Record<string, unknown> = {};
    let localRawDoc: Record<string, unknown> = {};
    let projectFilePath: string | undefined;
    let localFilePath: string | undefined;

    if (resolvedCwd) {
      projectFilePath = projectConfigPath(resolvedCwd);
      const projectFile = this.readYamlLayerWithOverlay(
        projectFilePath,
        overlayRawByPath,
      );
      projectRawDoc = projectFile.raw;
      checkedFiles.push({
        layer: "project",
        path: projectFilePath,
        exists: projectFile.exists,
        ...(projectFile.exists ? { mtimeMs: projectFile.mtimeMs } : {}),
      });
      if (projectFile.parseError) {
        diagnostics.push({
          key: "*",
          layer: "project",
          filePath: projectFilePath,
          reason: `Failed to parse YAML: ${projectFile.parseError}`,
          severity: "error",
          category: "invalid",
          fixable: false,
          fix: `Fix the YAML syntax error in ${projectFilePath}.`,
        });
      }
      const projSan = sanitizeUnifiedLayer(
        projectFile.raw,
        "project",
        projectFilePath,
      );
      projectSanitizedData = projSan.data;
      diagnostics.push(...projSan.diagnostics);

      const legacyLocalPath = legacyProjectLocalConfigPath(resolvedCwd);
      const legacyLocalFile = this.readYamlLayerWithOverlay(
        legacyLocalPath,
        overlayRawByPath,
      );
      checkedFiles.push({
        layer: "local",
        path: legacyLocalPath,
        exists: legacyLocalFile.exists,
        ...(legacyLocalFile.exists ? { mtimeMs: legacyLocalFile.mtimeMs } : {}),
      });
      if (legacyLocalFile.parseError) {
        diagnostics.push({
          key: "*",
          layer: "local",
          filePath: legacyLocalPath,
          reason: `Failed to parse YAML: ${legacyLocalFile.parseError}`,
          severity: "error",
          category: "invalid",
          fixable: false,
          fix: `Fix the YAML syntax error in ${legacyLocalPath}.`,
        });
      }
      const legacyLocalSan = sanitizeUnifiedLayer(
        legacyLocalFile.raw,
        "local",
        legacyLocalPath,
      );
      diagnostics.push(...legacyLocalSan.diagnostics);

      const externalLocalPath = externalProjectConfigPath(
        resolvedCwd,
        this.miraHomeDir,
      );
      const externalLocalFile = this.readYamlLayerWithOverlay(
        externalLocalPath,
        overlayRawByPath,
      );
      checkedFiles.push({
        layer: "local",
        path: externalLocalPath,
        exists: externalLocalFile.exists,
        ...(externalLocalFile.exists
          ? { mtimeMs: externalLocalFile.mtimeMs }
          : {}),
      });
      if (externalLocalFile.parseError) {
        diagnostics.push({
          key: "*",
          layer: "local",
          filePath: externalLocalPath,
          reason: `Failed to parse YAML: ${externalLocalFile.parseError}`,
          severity: "error",
          category: "invalid",
          fixable: false,
          fix: `Fix the YAML syntax error in ${externalLocalPath}.`,
        });
      }
      const externalLocalSan = sanitizeUnifiedLayer(
        externalLocalFile.raw,
        "local",
        externalLocalPath,
      );
      diagnostics.push(...externalLocalSan.diagnostics);

      localFilePath = externalLocalPath;
      localRawDoc = mergeLayerObjects(legacyLocalFile.raw, externalLocalFile.raw);
      localSanitizedData = mergeLayerObjects(
        legacyLocalSan.data,
        externalLocalSan.data,
      );
    }

    // 4. Merge in order: default -> compat -> global -> project -> local
    let merged = deepClone(defaultObj);
    merged = mergeLayerObjects(merged, compatSanitized.data);
    merged = mergeLayerObjects(merged, globalSanitized.data);
    merged = mergeLayerObjects(merged, projectSanitizedData);
    merged = mergeLayerObjects(merged, localSanitizedData);

    const finalParsed = unifiedNamespacesSchema.safeParse(merged);
    const config = finalParsed.success ? finalParsed.data : defaults;

    // Raw merged view (preserves non-unified top-level keys like git/projects without re-reading disk)
    let rawMerged = deepClone(globalFile.raw);
    if (Object.keys(projectRawDoc).length > 0) {
      rawMerged = mergeLayerObjects(rawMerged, projectRawDoc);
    }
    if (Object.keys(localRawDoc).length > 0) {
      rawMerged = mergeLayerObjects(rawMerged, localRawDoc);
    }

    const snapshot: EffectiveConfigSnapshot = {
      config,
      diagnostics,
      checkedFiles,
      layerMaps: {
        default: defaultObj,
        compat: compatSanitized.data,
        global: globalSanitized.data,
        project: projectSanitizedData,
        local: localSanitizedData,
      },
      layerPaths: {
        global: this.globalConfigPath,
        ...(projectFilePath ? { project: projectFilePath } : {}),
        ...(localFilePath ? { local: localFilePath } : {}),
      },
      rawMerged,
    };

    if (!overlayRawByPath) {
      if (
        !this.snapshotCache.has(cacheKey) &&
        this.snapshotCache.size >= SNAPSHOT_CACHE_MAX
      ) {
        const oldest = this.snapshotCache.keys().next().value;
        if (oldest !== undefined) this.snapshotCache.delete(oldest);
      }
      const entry: CachedSnapshotEntry = {
        signature: this.computeCheckedFilesSignature(checkedFiles),
        snapshot,
        checkedThisTick: true,
        checkedAt: Date.now(),
      };
      queueMicrotask(() => {
        entry.checkedThisTick = false;
      });
      this.snapshotCache.set(cacheKey, entry);
    }

    return snapshot;
  }

  getEffectiveConfig(cwd?: string): UnifiedNamespacesConfig {
    return this.getSnapshot(cwd).config;
  }

  getValue(key: string, options?: { readonly cwd?: string; readonly role?: string }): unknown {
    const snap = this.getSnapshot(options?.cwd);
    const segments = key.split(".").filter(Boolean);
    const { found, value } = getNestedValue(
      snap.config as unknown as Record<string, unknown>,
      segments,
    );
    if (!found) {
      return undefined;
    }
    const meta = getConfigKeyMetadata(key);
    if (options?.role && meta?.roleOverridable) {
      return resolveForRole(value as RoleOverridable<unknown>, options.role);
    }
    return value;
  }

  explain(
    key: string,
    options?: { readonly cwd?: string; readonly role?: string },
  ): ConfigExplainResult {
    const segments = key.split(".").filter(Boolean);
    const schema = lookupFieldSchema(unifiedNamespacesSchema, key);
    if (!schema) {
      throw new Error(`Unknown configuration key "${key}"`);
    }

    const snap = this.getSnapshot(options?.cwd);
    const meta = getConfigKeyMetadata(key);
    const order: readonly ConfigLayer[] = [
      "default",
      "compat",
      "global",
      "project",
      "local",
    ];

    const layers: LayerContribution[] = [];
    let winningSource: ConfigLayer = "default";
    for (const layer of order) {
      const lookup = getNestedValue(snap.layerMaps[layer], segments);
      layers.push({
        layer,
        defined: lookup.found,
        ...(lookup.found ? { value: lookup.value } : {}),
        filePath: this.layerFilePath(layer, snap),
      });
      if (lookup.found) {
        winningSource = layer;
      }
    }

    const effectiveLookup = getNestedValue(
      snap.config as unknown as Record<string, unknown>,
      segments,
    );
    let effectiveValue = effectiveLookup.value;
    if (options?.role && meta?.roleOverridable) {
      effectiveValue = resolveForRole(
        effectiveValue as RoleOverridable<unknown>,
        options.role,
      );
    }

    const defaultLookup = getNestedValue(snap.layerMaps.default, segments);
    const keyDiagnostics = snap.diagnostics.filter(
      (d) => d.key === key || d.key.startsWith(`${key}.`) || key.startsWith(`${d.key}.`),
    );

    return {
      key,
      value: effectiveValue,
      source: winningSource,
      defaultValue: defaultLookup.value,
      allowedScopes: meta?.allowedScopes ?? ["global"],
      roleOverridable: Boolean(meta?.roleOverridable),
      ...(options?.role ? { role: options.role } : {}),
      ...(meta
        ? {
            description: meta.description,
            ...(meta.values ? { values: meta.values } : {}),
            ...(meta.example !== undefined ? { example: meta.example } : {}),
            setCommand: configKeySetCommand(meta),
          }
        : {}),
      layers,
      diagnostics: keyDiagnostics,
    };
  }

  /** File backing `layer` in `snap`, or a location placeholder when no cwd/file applies. */
  private layerFilePath(layer: ConfigLayer, snap: EffectiveConfigSnapshot): string {
    const known = snap.layerPaths[layer];
    if (known) return known;
    if (layer === "compat") {
      const existing = snap.checkedFiles.find((f) => f.layer === "compat" && f.exists);
      if (existing) return existing.path;
    }
    return CONFIG_LAYER_LOCATIONS[layer];
  }

  private collectRigorCrossFieldIssues(
    snap: EffectiveConfigSnapshot,
    cwd: string | undefined,
    opts?: ConfigDoctorOptions,
  ): ConfigDiagnostic[] {
    const out: ConfigDiagnostic[] = [];
    const team = snap.config.team;
    const forbid = team.guard.enabled ? team.guard.forbidRoles : [];
    const allow = team.flow.allow ?? [];
    const isRoleBlocked = (roleName: string): boolean => {
      const lower = roleName.toLowerCase();
      const forbidden = forbid.some((f) => {
        const fl = f.trim().toLowerCase();
        return fl === lower || lower.startsWith(`${fl}-`);
      });
      if (forbidden) return true;
      if (allow.length > 0) {
        const allowed = allow.some((a) => a.trim().toLowerCase() === lower);
        if (!allowed) return true;
      }
      return false;
    };

    const targetLayer: ConfigLayer = cwd ? "project" : "global";
    const resolvedFilePath = cwd
      ? snap.checkedFiles.find(
          (f) => (f.layer === "local" || f.layer === "project") && f.exists,
        )?.path ??
        snap.layerPaths.project ??
        this.globalConfigPath
      : this.globalConfigPath;

    const strictCfg = team.rigor.strict;
    const strictCanTrigger =
      team.rigor.default === "strict" ||
      Boolean(strictCfg?.paths && strictCfg.paths.length > 0) ||
      Boolean(strictCfg?.migrations) ||
      Boolean(strictCfg?.labels && strictCfg.labels.length > 0) ||
      typeof strictCfg?.crossModules === "number";

    const anyReviewRoleAvailable =
      !isRoleBlocked("reviewer") || !isRoleBlocked("security-reviewer");
    if (strictCanTrigger && !anyReviewRoleAvailable) {
      out.push({
        key: "team.rigor.strict",
        layer: targetLayer,
        filePath: resolvedFilePath,
        reason:
          "严格严谨度（strict）需要合格的评审角色（reviewer / security-reviewer），但当前所有评审角色均被禁用（team.guard.forbidRoles 或 team.flow.allow）；严禁以 scout 等只读角色顶替，合并将被拦截。",
        severity: "error",
        category: "invalid",
        fixable: false,
        fix: 'Allow at least one review role ("reviewer" or "security-reviewer") in "team.guard.forbidRoles" / "team.flow.allow", or adjust "team.rigor".',
      });
    }

    if (team.enabled && team.rigor.default !== "self" && isRoleBlocked("qa")) {
      out.push({
        key: "team.rigor.default",
        layer: targetLayer,
        filePath: resolvedFilePath,
        reason:
          "当前严谨度默认下限要求 qa 质量门禁结论，但 qa 角色已被禁用（team.guard.forbidRoles 或 team.flow.allow），合并将被拦截。",
        severity: "error",
        category: "invalid",
        fixable: false,
        fix: 'Unblock "qa" in "team.guard.forbidRoles" / "team.flow.allow", or lower "team.rigor.default" to "self".',
      });
    }

    const verifierModels = team.verifier.models ?? [];
    const rawModelRoles = snap.config.modelRoles ?? {};
    const concreteRoleMap: Record<string, string> = {};
    for (const [roleKey, entry] of Object.entries(rawModelRoles)) {
      const spec = typeof entry?.model === "string" ? entry.model.trim() : "";
      if (spec && spec.includes("/")) {
        concreteRoleMap[roleKey] = spec;
      }
    }
    const nonDefaultLayers: readonly ConfigLayer[] = [
      "compat",
      "global",
      "project",
      "local",
    ];
    const explicitStrictOrVerifierConfigured =
      team.rigor.default === "strict" ||
      nonDefaultLayers.some(
        (l) =>
          getNestedValue(snap.layerMaps[l], ["team", "rigor", "strict"]).found ||
          getNestedValue(snap.layerMaps[l], ["team", "verifier", "models"]).found,
      );
    const shouldCheckCrossVendor =
      strictCanTrigger &&
      anyReviewRoleAvailable &&
      ((opts?.availableModels !== undefined && opts.availableModels.length > 0) ||
        verifierModels.length > 0 ||
        Object.keys(concreteRoleMap).length > 0 ||
        (explicitStrictOrVerifierConfigured && opts?.availableModels !== undefined));

    if (shouldCheckCrossVendor) {
      const resolveSpecVendor = (rawSpec: string | undefined): string | undefined => {
        const trimmed = rawSpec?.trim();
        if (!trimmed) return undefined;
        const clean = trimmed.replace(/:(auto|none|minimal|low|medium|high|xhigh)$/i, "");
        return (
          vendorOf(clean) ??
          vendorOf(opts?.resolvedGroupModels?.[clean]) ??
          vendorOf(opts?.resolvedGroupModels?.[trimmed])
        );
      };

      const candidateVendors = new Set<string>();
      for (const spec of verifierModels) {
        const v = resolveSpecVendor(spec);
        if (v) candidateVendors.add(v);
      }
      for (const spec of opts?.availableModels ?? []) {
        if (
          /\b(embed|embedding|rerank|reranker|tts|whisper|asr|moderation|dall-e|imagen|flux|stable-diffusion)\b/i.test(
            spec,
          )
        ) {
          continue;
        }
        const v = resolveSpecVendor(spec);
        if (v) candidateVendors.add(v);
      }
      for (const reviewRole of [
        "reviewer",
        "security-reviewer",
        "team_reviewer",
        "team_security_reviewer",
      ]) {
        const v = resolveSpecVendor(concreteRoleMap[reviewRole]);
        if (v) candidateVendors.add(v);
      }

      const authorVendors = new Set<string>();
      for (const authorRole of [
        "coder",
        "task",
        "team_coder",
        "team_task",
        "default",
        "strong",
      ]) {
        const v = resolveSpecVendor(concreteRoleMap[authorRole]);
        if (v) authorVendors.add(v);
      }

      const hasCrossVendorCandidate =
        candidateVendors.size >= 2 ||
        (candidateVendors.size === 1 &&
          authorVendors.size > 0 &&
          Array.from(authorVendors).some((av) => !candidateVendors.has(av)));

      if (!hasCrossVendorCandidate) {
        const onlyVendor =
          candidateVendors.size === 1
            ? Array.from(candidateVendors)[0]
            : authorVendors.size === 1
              ? Array.from(authorVendors)[0]
              : undefined;
        out.push({
          key: "team.verifier.models",
          layer: targetLayer,
          filePath: resolvedFilePath,
          reason: onlyVendor
            ? `严格严谨度（strict）可触发且要求异厂商代码评审，但当前可用模型与 team.verifier.models 仅覆盖单一厂商（${onlyVendor}），无法选出异厂商核验模型，触发 strict 时评审派发与合并将被拦截。`
            : "严格严谨度（strict）可触发且要求异厂商代码评审，但当前可用模型目录与 team.verifier.models 均未提供可识别厂商的异厂商核验模型，触发 strict 时评审派发与合并将被拦截。",
          severity: "error",
          category: "invalid",
          fixable: false,
          fix: 'Enable at least two model vendors in Mira model providers (or list a concrete cross-vendor model in "team.verifier.models"), or adjust "team.rigor" if operating in a single-vendor environment.',
        });
      }
    }

    return out;
  }

  private collectDefaultModelIssues(
    snap: EffectiveConfigSnapshot,
    opts?: ConfigDoctorOptions,
  ): ConfigDiagnostic[] {
    if (opts?.checkDefaultModel !== true) {
      return [];
    }

    const TIER_PLACEHOLDERS = new Set([
      "default",
      "fast",
      "smol",
      "strong",
      "vision",
    ]);
    const isConfiguredModelSpec = (val: unknown): boolean => {
      if (typeof val !== "string") return false;
      const trimmed = val.trim();
      return trimmed.length > 0 && !TIER_PLACEHOLDERS.has(trimmed.toLowerCase());
    };

    const rawModels = isPlainObject(snap.rawMerged.models)
      ? snap.rawMerged.models
      : undefined;
    const rawTiers =
      rawModels && isPlainObject(rawModels.tiers) ? rawModels.tiers : undefined;
    const hasDefaultModel =
      isConfiguredModelSpec(snap.config.modelRoles?.default?.model) ||
      isConfiguredModelSpec(rawTiers?.default) ||
      isConfiguredModelSpec(rawModels?.defaultModel) ||
      isConfiguredModelSpec(rawModels?.default);
    if (hasDefaultModel) {
      return [];
    }

    let hasAvailableLeadCandidates = false;
    if (typeof opts.availableLeadCandidateCount === "number") {
      hasAvailableLeadCandidates = opts.availableLeadCandidateCount > 0;
    } else {
      const enabledCandidates = (snap.config.session.leadCandidates ?? []).filter(
        (c) => c.enabled !== false && typeof c.model === "string" && c.model.trim().length > 0,
      );
      if (opts.availableModels !== undefined) {
        const availableSet = new Set(opts.availableModels.map((m) => m.trim()));
        const stripEffort = (spec: string) =>
          spec
            .trim()
            .replace(/:(auto|none|off|minimal|low|medium|high|xhigh|max)$/i, "");
        hasAvailableLeadCandidates = enabledCandidates.some((c) => {
          if (availableSet.has(stripEffort(c.model))) return true;
          return (c.fallbacks ?? []).some((fb) => availableSet.has(stripEffort(fb)));
        });
      } else {
        hasAvailableLeadCandidates = enabledCandidates.length > 0;
      }
    }

    if (!hasAvailableLeadCandidates) {
      return [
        {
          key: "models.defaultModel",
          layer: "global",
          filePath: this.globalConfigPath,
          reason:
            "默认模型未设置，且主控候选池（session.leadCandidates）中无可用模型，普通会话与任务开工将无法启动。",
          severity: "error",
          category: "invalid",
          fixable: false,
          fix: 'Run "mira model tier set default <provider/model>" or add an available candidate via "mira model lead add <provider/model>".',
        },
      ];
    }

    return [
      {
        key: "models.defaultModel",
        layer: "global",
        filePath: this.globalConfigPath,
        reason:
          "默认模型未设置（普通非团队对话将缺少默认模型；团队模式与任务开工将使用主控候选池 session.leadCandidates）。",
        severity: "warning",
        category: "invalid",
        fixable: false,
        fix: 'Run "mira model tier set default <provider/model>" to configure a default conversation model.',
      },
    ];
  }

  private collectModelRedirectIssues(
    snap: EffectiveConfigSnapshot,
  ): ConfigDiagnostic[] {
    const rawModels = isPlainObject(snap.rawMerged.models)
      ? snap.rawMerged.models
      : undefined;
    if (!rawModels || rawModels.redirects === undefined) {
      return [];
    }
    const rawRedirects = rawModels.redirects;
    if (!Array.isArray(rawRedirects)) {
      return [
        {
          key: "models.redirects",
          layer: "global",
          filePath: this.globalConfigPath,
          reason: '"models.redirects" must be an array of { from, to } redirect rules.',
          severity: "error",
          category: "invalid",
          fixable: false,
          fix: 'Use "mira model redirect set --from <pattern> --to <target>" to manage redirect rules.',
        },
      ];
    }

    const issues: ConfigDiagnostic[] = [];
    const validRules: StoredModelRedirectRule[] = [];
    const seenFrom = new Set<string>();

    for (let i = 0; i < rawRedirects.length; i++) {
      const item = rawRedirects[i];
      const to = isPlainObject(item) ? parseModelRedirectTo(item.to) : undefined;
      if (!isPlainObject(item) || typeof item.from !== "string" || to === undefined) {
        issues.push({
          key: `models.redirects[${i}]`,
          layer: "global",
          filePath: this.globalConfigPath,
          reason: `models.redirects[${i}] must be an object with a string "from" and a "to" that is a string or a list of strings.`,
          severity: "error",
          category: "invalid",
          fixable: false,
        });
        continue;
      }
      const rule = normalizeModelRedirectRule({
        from: item.from,
        to,
        ...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
        ...(typeof item.fallbackOnUnavailable === "boolean"
          ? { fallbackOnUnavailable: item.fallbackOnUnavailable }
          : {}),
      });
      const check = validateModelRedirectRule(rule);
      if (!check.ok) {
        issues.push({
          key: `models.redirects[${i}]`,
          layer: "global",
          filePath: this.globalConfigPath,
          reason: check.error ?? "Invalid model redirect rule",
          severity: "error",
          category: "invalid",
          fixable: false,
        });
        continue;
      }
      if (seenFrom.has(rule.from)) {
        issues.push({
          key: `models.redirects[${i}]`,
          layer: "global",
          filePath: this.globalConfigPath,
          reason: `Duplicate redirect source "${rule.from}" in models.redirects.`,
          severity: "warning",
          category: "invalid",
          fixable: false,
        });
        continue;
      }
      seenFrom.add(rule.from);
      validRules.push(rule);
    }

    for (const cycleMsg of detectModelRedirectCycles(validRules)) {
      issues.push({
        key: "models.redirects",
        layer: "global",
        filePath: this.globalConfigPath,
        reason: cycleMsg,
        severity: "error",
        category: "invalid",
        fixable: false,
        fix: 'Remove or adjust the cyclic rule via "mira model redirect remove <from>".',
      });
    }

    return issues;
  }

  private resolveWorkspaceTargets(options: {
    readonly cwd?: string;
    readonly all?: boolean;
    readonly workspacePaths?: readonly string[];
  }): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (candidate?: string) => {
      const trimmed = candidate?.trim();
      if (!trimmed) return;
      const resolved = path.resolve(trimmed);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        out.push(resolved);
      }
    };
    if (options.all) {
      add(options.cwd);
      for (const ws of options.workspacePaths ?? []) {
        add(ws);
      }
    } else if (options.cwd?.trim()) {
      add(options.cwd);
    }
    return out;
  }

  private computeDoctor(
    cwdOrOptions?: string | ConfigDoctorOptions,
    overlayRawByPath?: ReadonlyMap<string, Record<string, unknown>>,
  ): ConfigDoctorResult {
    const opts: ConfigDoctorOptions =
      typeof cwdOrOptions === "string"
        ? { cwd: cwdOrOptions }
        : (cwdOrOptions ?? {});
    const workspaceByFilePath = new Map<string, string>();

    const buildGroups = (
      issues: readonly ConfigDiagnostic[],
    ): ConfigDoctorFileGroup[] => {
      const groupsByPath = new Map<
        string,
        {
          filePath: string;
          layer: ConfigLayer;
          workspacePath?: string;
          issues: ConfigDiagnostic[];
        }
      >();
      for (const issue of issues) {
        const groupPath = issue.filePath ?? CONFIG_LAYER_LOCATIONS[issue.layer];
        let group = groupsByPath.get(groupPath);
        if (!group) {
          const ws = workspaceByFilePath.get(groupPath);
          group = {
            filePath: groupPath,
            layer: issue.layer,
            ...(ws ? { workspacePath: ws } : {}),
            issues: [],
          };
          groupsByPath.set(groupPath, group);
        }
        group.issues.push(issue);
      }
      return Array.from(groupsByPath.values());
    };

    if (!opts.all) {
      const resolvedCwd = opts.cwd?.trim() ? path.resolve(opts.cwd) : undefined;
      const snap = this.getSnapshotInternal(resolvedCwd, overlayRawByPath);
      if (resolvedCwd) {
        for (const f of snap.checkedFiles) {
          if (f.layer === "project" || f.layer === "local") {
            workspaceByFilePath.set(f.path, resolvedCwd);
          }
        }
      }
      const issues: ConfigDiagnostic[] = [
        ...snap.diagnostics,
        ...this.collectRigorCrossFieldIssues(snap, resolvedCwd, opts),
        ...this.collectDefaultModelIssues(snap, opts),
        ...this.collectModelRedirectIssues(snap),
      ];
      return {
        ok: issues.length === 0,
        checkedFiles: snap.checkedFiles,
        issues,
        groups: buildGroups(issues),
      };
    }

    // Multi-workspace mode (`--all`): check global once, then every registered workspace.
    const checkedFilesByPath = new Map<string, CheckedConfigFile>();
    const issues: ConfigDiagnostic[] = [];

    const globalSnap = this.getSnapshotInternal(undefined, overlayRawByPath);
    const globalCompatPaths = new Set<string>();
    for (const f of globalSnap.checkedFiles) {
      checkedFilesByPath.set(f.path, f);
      if (f.layer === "compat") {
        globalCompatPaths.add(f.path);
      }
    }
    issues.push(...globalSnap.diagnostics);

    const globalRigorIssues = this.collectRigorCrossFieldIssues(
      globalSnap,
      undefined,
      opts,
    );
    issues.push(...globalRigorIssues);
    issues.push(...this.collectDefaultModelIssues(globalSnap, opts));
    issues.push(...this.collectModelRedirectIssues(globalSnap));
    const globalRigorKeys = new Set(globalRigorIssues.map((i) => i.key));

    const globalCompatFingerprints = new Set(
      globalSnap.diagnostics
        .filter((d) => d.layer === "compat")
        .map((d) => `${d.key}\0${d.reason}\0${JSON.stringify(d.rawValue)}`),
    );

    const workspaceTargets = this.resolveWorkspaceTargets(opts);
    for (const wsPath of workspaceTargets) {
      const wsSnap = this.getSnapshotInternal(wsPath, overlayRawByPath);
      let hasWorkspaceConfig = false;
      let wsProjectCompatPath: string | undefined;

      for (const f of wsSnap.checkedFiles) {
        if (!checkedFilesByPath.has(f.path)) {
          checkedFilesByPath.set(f.path, f);
        }
        if (f.layer === "project" || f.layer === "local") {
          workspaceByFilePath.set(f.path, wsPath);
          if (f.exists) {
            hasWorkspaceConfig = true;
          }
        } else if (
          f.layer === "compat" &&
          f.exists &&
          !globalCompatPaths.has(f.path)
        ) {
          workspaceByFilePath.set(f.path, wsPath);
          if (!wsProjectCompatPath) {
            wsProjectCompatPath = f.path;
          }
        }
      }

      for (const d of wsSnap.diagnostics) {
        if (d.layer === "global") {
          continue;
        }
        if (d.layer === "compat") {
          if (!wsProjectCompatPath) {
            continue;
          }
          const fp = `${d.key}\0${d.reason}\0${JSON.stringify(d.rawValue)}`;
          if (globalCompatFingerprints.has(fp)) {
            continue;
          }
          issues.push(
            d.filePath ? d : { ...d, filePath: wsProjectCompatPath },
          );
          continue;
        }
        issues.push(d);
      }

      const wsRigorIssues = this.collectRigorCrossFieldIssues(wsSnap, wsPath, opts);
      for (const rIssue of wsRigorIssues) {
        if (globalRigorKeys.has(rIssue.key) && !hasWorkspaceConfig) {
          continue;
        }
        issues.push(rIssue);
      }
    }

    const checkedFiles = Array.from(checkedFilesByPath.values());
    return {
      ok: issues.length === 0,
      checkedFiles,
      issues,
      groups: buildGroups(issues),
    };
  }

  doctor(cwdOrOptions?: string | ConfigDoctorOptions): ConfigDoctorResult {
    return this.computeDoctor(cwdOrOptions, undefined);
  }

  /**
   * Safely migrates deterministic deprecated configuration keys across writable
   * config files (`global`, `project`, `local`). Never touches `compat` files or
   * values that cannot be migrated deterministically.
   *
   * When `dryRun` is `false` (default), writes a timestamped backup next to each
   * modified file (`<file>.bak.<YYYYMMDD-HHmmss>`) before atomically saving the
   * updated YAML document (preserving comments via YAML AST edits).
   */
  doctorFix(options?: ConfigDoctorFixOptions): ConfigDoctorFixResult {
    const dryRun = options?.dryRun === true;
    const candidates: Array<{
      readonly filePath: string;
      readonly layer: WritableConfigScope;
      readonly workspacePath?: string;
    }> = [];
    const seenPaths = new Set<string>();
    const addCandidate = (
      filePath: string,
      layer: WritableConfigScope,
      workspacePath?: string,
    ) => {
      const resolved = path.resolve(filePath);
      if (seenPaths.has(resolved)) return;
      seenPaths.add(resolved);
      candidates.push({
        filePath: resolved,
        layer,
        ...(workspacePath ? { workspacePath } : {}),
      });
    };

    addCandidate(this.globalConfigPath, "global");
    const workspaces = this.resolveWorkspaceTargets({
      cwd: options?.cwd,
      all: options?.all,
      workspacePaths: options?.workspacePaths,
    });
    for (const wsPath of workspaces) {
      addCandidate(projectConfigPath(wsPath), "project", wsPath);
      addCandidate(legacyProjectLocalConfigPath(wsPath), "local", wsPath);
      addCandidate(
        externalProjectConfigPath(wsPath, this.miraHomeDir),
        "local",
        wsPath,
      );
    }

    const files: ConfigDoctorFixFilePlan[] = [];
    const changedFiles: string[] = [];
    const backups: string[] = [];
    const simulatedRawByPath = new Map<string, Record<string, unknown>>();
    let actionCount = 0;

    for (const target of candidates) {
      if (!fs.existsSync(target.filePath)) {
        continue;
      }
      let originalText: string;
      try {
        originalText = fs.readFileSync(target.filePath, "utf8");
      } catch {
        continue;
      }
      if (!originalText.trim()) {
        continue;
      }

      const yamlDoc = parseDocument(originalText);
      if (yamlDoc.errors.length > 0) {
        continue;
      }
      const initialJs = yamlDoc.toJS() as unknown;
      if (!isPlainObject(initialJs)) {
        continue;
      }

      const initialDiagnostics = sanitizeUnifiedLayer(
        initialJs,
        target.layer,
        target.filePath,
      ).diagnostics.filter((d) => d.category === "deprecated");

      if (initialDiagnostics.length === 0) {
        continue;
      }

      const fileActions: ConfigDoctorFixAction[] = [];

      for (const diag of initialDiagnostics) {
        const entry = lookupDeprecatedConfigEntry(diag.key);
        if (!entry) continue;

        const currentJsRaw = yamlDoc.toJS() as unknown;
        if (!isPlainObject(currentJsRaw)) break;

        const keySegments = diag.key.split(".").filter(Boolean);
        const currentLookup = getNestedValue(currentJsRaw, keySegments);
        if (!currentLookup.found) continue;

        const plan = planDeprecatedConfigMigration(entry, {
          key: diag.key,
          rawValue: currentLookup.value,
          layer: target.layer,
          currentDoc: currentJsRaw,
        });
        if (!plan) {
          continue;
        }

        for (const mutation of plan.mutations) {
          const mutSegments = mutation.key.split(".").filter(Boolean);
          if (mutSegments.length === 0) continue;
          if (mutation.action === "set") {
            yamlDoc.setIn(mutSegments, yamlDoc.createNode(mutation.value));
            if (
              mutation.commentTargetKey &&
              mutation.commentLines &&
              mutation.commentLines.length > 0
            ) {
              attachYamlKeyComments(
                yamlDoc,
                mutation.commentTargetKey.split(".").filter(Boolean),
                mutation.commentLines,
              );
            }
          } else if (mutation.action === "delete") {
            deleteAndPruneYamlKey(yamlDoc, mutSegments);
          }
        }

        fileActions.push({
          key: diag.key,
          kind: entry.kind,
          ...(entry.replacementKey
            ? { replacementKey: entry.replacementKey }
            : {}),
          summary: plan.summary,
          ...(plan.preservedComments && plan.preservedComments.length > 0
            ? { preservedComments: plan.preservedComments }
            : {}),
        });
      }

      if (fileActions.length === 0) {
        continue;
      }

      const nextSerialized = yamlDoc.toString();
      const nextParsed = parseYaml(nextSerialized) as unknown;
      simulatedRawByPath.set(
        target.filePath,
        isPlainObject(nextParsed) ? nextParsed : {},
      );

      let backupPath: string | undefined;
      if (!dryRun) {
        let mode = target.layer === "project" ? 0o644 : 0o600;
        try {
          const st = fs.statSync(target.filePath);
          const perm = st.mode & 0o777;
          if (perm !== 0) mode = perm;
        } catch {
          // Use scope fallback mode
        }

        backupPath = allocateBackupFilePath(target.filePath);
        fs.writeFileSync(backupPath, originalText, { mode });
        this.writeSerializedYamlAtomic(target.filePath, nextSerialized, mode);
        backups.push(backupPath);
        changedFiles.push(target.filePath);
      }

      actionCount += fileActions.length;
      files.push({
        filePath: target.filePath,
        layer: target.layer,
        ...(target.workspacePath
          ? { workspacePath: target.workspacePath }
          : {}),
        ...(backupPath ? { backupPath } : {}),
        actions: fileActions,
      });
    }

    const postDoctor = this.computeDoctor(
      {
        cwd: options?.cwd,
        all: options?.all,
        workspacePaths: options?.workspacePaths,
        ...(options?.availableModels ? { availableModels: options.availableModels } : {}),
        ...(options?.resolvedGroupModels
          ? { resolvedGroupModels: options.resolvedGroupModels }
          : {}),
        ...(options?.checkDefaultModel !== undefined
          ? { checkDefaultModel: options.checkDefaultModel }
          : {}),
        ...(options?.availableLeadCandidateCount !== undefined
          ? { availableLeadCandidateCount: options.availableLeadCandidateCount }
          : {}),
      },
      dryRun ? simulatedRawByPath : undefined,
    );

    return {
      ok: postDoctor.issues.length === 0,
      dryRun,
      actionCount,
      files,
      changedFiles,
      backups,
      remainingIssues: postDoctor.issues,
    };
  }

  /**
   * Returns any writable layers strictly higher in precedence than `targetScope`
   * that currently define `key` (and therefore override writes to `targetScope`).
   */
  findHigherOverridingLayers(
    key: string,
    targetScope: WritableConfigScope,
    options?: { readonly cwd?: string },
  ): readonly {
    readonly layer: WritableConfigScope;
    readonly filePath?: string;
  }[] {
    if (!options?.cwd?.trim()) {
      return [];
    }
    const order: readonly WritableConfigScope[] = ["global", "project", "local"];
    const targetIdx = order.indexOf(targetScope);
    if (targetIdx === -1 || targetIdx >= order.length - 1) {
      return [];
    }
    const snap = this.getSnapshot(options.cwd);
    const segments = key.split(".").filter(Boolean);
    const overrides: Array<{
      readonly layer: WritableConfigScope;
      readonly filePath?: string;
    }> = [];
    for (let i = targetIdx + 1; i < order.length; i++) {
      const layer = order[i]!;
      const lookup = getNestedValue(snap.layerMaps[layer], segments);
      if (lookup.found) {
        overrides.push({
          layer,
          ...(snap.layerPaths[layer] ? { filePath: snap.layerPaths[layer] } : {}),
        });
      }
    }
    return overrides;
  }

  /**
   * Resolves the effective writable scope for `key` when the caller did not
   * specify an explicit scope: if a higher writable layer already defines `key`,
   * returns the highest such writable layer so the write actually takes effect;
   * otherwise returns `defaultScope`.
   */
  resolveEffectiveWriteScope(
    key: string,
    defaultScope: WritableConfigScope,
    options?: { readonly cwd?: string },
  ): WritableConfigScope {
    const overrides = this.findHigherOverridingLayers(key, defaultScope, options);
    if (overrides.length === 0) {
      return defaultScope;
    }
    const meta = getConfigKeyMetadata(key);
    for (let i = overrides.length - 1; i >= 0; i--) {
      const candidate = overrides[i]!.layer;
      if (!meta || meta.allowedScopes.includes(candidate)) {
        return candidate;
      }
    }
    return defaultScope;
  }

  /**
   * Scope used by user-facing writes that name no scope: with a project cwd the
   * write stays on this machine (`local`, outside the repo) when the key allows
   * it; otherwise it goes to `global`.
   */
  defaultWriteScope(key: string, cwd: string | undefined): WritableConfigScope {
    if (!cwd?.trim()) return "global";
    const meta = getConfigKeyMetadata(key);
    return meta?.allowedScopes.includes("local") ? "local" : "global";
  }

  /**
   * Writes a single key to the specified writable layer (global/project/local).
   * Validates scope and Zod schema; never modifies compat files.
   */
  set(
    key: string,
    rawValue: unknown,
    options?: { readonly scope?: WritableConfigScope; readonly cwd?: string },
  ): {
    readonly ok: true;
    readonly key: string;
    readonly scope: WritableConfigScope;
    readonly value: unknown;
    readonly filePath: string;
  } {
    const scope: WritableConfigScope = options?.scope ?? "global";
    const fieldSchema = lookupFieldSchema(unifiedNamespacesSchema, key);
    if (!fieldSchema) {
      throw new Error(`Unknown configuration key "${key}"`);
    }

    const meta = getConfigKeyMetadata(key);
    if (meta && !meta.allowedScopes.includes(scope)) {
      throw new Error(
        `Configuration key "${key}" cannot be set in "${scope}" scope (allowed: ${meta.allowedScopes.join(", ")})`,
      );
    }

    const coerced = coerceValueForSchema(fieldSchema, rawValue);
    const parsed = fieldSchema.safeParse(coerced);
    if (!parsed.success) {
      const reason = parsed.error.issues
        .map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message))
        .join("; ");
      throw new Error(`Invalid value for "${key}": ${reason}`);
    }

    const filePath = this.resolveScopeFilePath(scope, options?.cwd);
    const rawDoc = this.readRawYamlForWrite(filePath);
    const segments = key.split(".").filter(Boolean);
    setNestedMutable(rawDoc, segments, parsed.data);
    this.writeRawYaml(
      filePath,
      rawDoc,
      scope === "project" ? 0o644 : 0o600,
    );

    return {
      ok: true,
      key,
      scope,
      value: parsed.data,
      filePath,
    };
  }

  /**
   * Removes a key from the specified writable layer so it falls back to lower
   * layers or built-in defaults.
   */
  unset(
    key: string,
    options?: { readonly scope?: WritableConfigScope; readonly cwd?: string },
  ): {
    readonly ok: true;
    readonly key: string;
    readonly scope: WritableConfigScope;
    readonly removed: boolean;
    readonly filePath: string;
  } {
    const scope: WritableConfigScope = options?.scope ?? "global";
    const fieldSchema = lookupFieldSchema(unifiedNamespacesSchema, key);
    if (!fieldSchema) {
      throw new Error(`Unknown configuration key "${key}"`);
    }
    const meta = getConfigKeyMetadata(key);
    if (meta && !meta.allowedScopes.includes(scope)) {
      throw new Error(
        `Configuration key "${key}" is not valid in "${scope}" scope (allowed: ${meta.allowedScopes.join(", ")})`,
      );
    }

    const filePath = this.resolveScopeFilePath(scope, options?.cwd);
    const segments = key.split(".").filter(Boolean);
    let removed = false;
    if (fs.existsSync(filePath)) {
      const rawDoc = this.readRawYamlForWrite(filePath);
      if (deleteNestedMutable(rawDoc, segments)) {
        this.writeRawYaml(
          filePath,
          rawDoc,
          scope === "project" ? 0o644 : 0o600,
        );
        removed = true;
      }
    }
    if (scope === "local" && options?.cwd?.trim()) {
      const legacyPath = legacyProjectLocalConfigPath(path.resolve(options.cwd));
      if (fs.existsSync(legacyPath)) {
        const legacyDoc = this.readRawYamlForWrite(legacyPath);
        if (deleteNestedMutable(legacyDoc, segments)) {
          this.writeRawYaml(legacyPath, legacyDoc, 0o600);
          removed = true;
        }
      }
    }
    return { ok: true, key, scope, removed, filePath };
  }

  /**
   * Moves a legacy key in the global config file to `toKey` (mapped through
   * `map`) and deletes the legacy key. Skips the move when `toKey` is already
   * defined globally; the legacy key is removed either way. Returns whether the
   * file changed.
   */
  migrateGlobalKey(
    fromKey: string,
    toKey: string,
    map: (legacy: unknown) => unknown,
  ): boolean {
    const filePath = this.globalConfigPath;
    if (!fs.existsSync(filePath)) return false;
    const rawDoc = this.readRawYamlForWrite(filePath);
    const fromSegments = fromKey.split(".").filter(Boolean);
    const legacy = getNestedValue(rawDoc, fromSegments);
    if (!legacy.found) return false;
    const toSegments = toKey.split(".").filter(Boolean);
    const mapped = map(legacy.value);
    if (mapped !== undefined && !getNestedValue(rawDoc, toSegments).found) {
      setNestedMutable(rawDoc, toSegments, mapped);
    }
    deleteNestedMutable(rawDoc, fromSegments);
    this.writeRawYaml(filePath, rawDoc, 0o600);
    return true;
  }

  /**
   * Returns structured metadata and provenance for all leaf keys in a namespace,
   * designed for the Settings UI tabs (team, notifications, unattended, etc.).
   */
  getSectionOverview(
    namespace: UnifiedNamespaceRoot,
    cwd?: string,
  ): {
    readonly namespace: UnifiedNamespaceRoot;
    readonly entries: readonly ConfigExplainResult[];
    readonly diagnostics: readonly ConfigDiagnostic[];
  } {
    const prefix = `${namespace}.`;
    const keys = Object.keys(CONFIG_KEY_METADATA).filter(
      (k) => k === namespace || k.startsWith(prefix),
    );
    const snap = this.getSnapshot(cwd);
    const entries = keys.map((key) => this.explain(key, { cwd }));
    const diagnostics = snap.diagnostics.filter(
      (d) => d.key === namespace || d.key.startsWith(prefix),
    );
    return { namespace, entries, diagnostics };
  }

  /**
   * Validates and writes multiple keys atomically in a single batch per target
   * scope file. If any key fails validation or any target YAML file has a syntax
   * error, no files are modified.
   */
  setMany(
    entries: readonly BatchConfigWriteEntry[],
    options?: { readonly cwd?: string },
  ): readonly {
    readonly ok: true;
    readonly key: string;
    readonly scope: WritableConfigScope;
    readonly value: unknown;
    readonly filePath: string;
  }[] {
    if (entries.length === 0) {
      return [];
    }

    // 1. Validate every entry up front before touching disk
    const validated: Array<{
      readonly key: string;
      readonly scope: WritableConfigScope;
      readonly value: unknown;
      readonly filePath: string;
    }> = [];

    for (const entry of entries) {
      const fieldSchema = lookupFieldSchema(unifiedNamespacesSchema, entry.key);
      if (!fieldSchema) {
        throw new Error(`Unknown configuration key "${entry.key}"`);
      }
      const meta = getConfigKeyMetadata(entry.key);
      if (meta && !meta.allowedScopes.includes(entry.scope)) {
        throw new Error(
          `Configuration key "${entry.key}" cannot be set in "${entry.scope}" scope (allowed: ${meta.allowedScopes.join(", ")})`,
        );
      }
      const coerced = coerceValueForSchema(fieldSchema, entry.value);
      const parsed = fieldSchema.safeParse(coerced);
      if (!parsed.success) {
        const reason = parsed.error.issues
          .map((i) =>
            i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message,
          )
          .join("; ");
        throw new Error(`Invalid value for "${entry.key}": ${reason}`);
      }
      const filePath = this.resolveScopeFilePath(entry.scope, options?.cwd);
      validated.push({
        key: entry.key,
        scope: entry.scope,
        value: parsed.data,
        filePath,
      });
    }

    // 2. Read & parse all target files before writing any file
    const docsByPath = new Map<
      string,
      { doc: Record<string, unknown>; mode: number }
    >();
    for (const item of validated) {
      if (!docsByPath.has(item.filePath)) {
        const rawDoc = this.readRawYamlForWrite(item.filePath);
        docsByPath.set(item.filePath, {
          doc: rawDoc,
          mode: item.scope === "project" ? 0o644 : 0o600,
        });
      }
    }

    // 3. Apply mutations in memory
    for (const item of validated) {
      const target = docsByPath.get(item.filePath)!;
      const segments = item.key.split(".").filter(Boolean);
      setNestedMutable(target.doc, segments, item.value);
    }

    // 4. Atomically write each modified file once
    for (const [filePath, { doc, mode }] of docsByPath.entries()) {
      this.writeRawYaml(filePath, doc, mode);
    }

    return validated.map((item) => ({
      ok: true as const,
      key: item.key,
      scope: item.scope,
      value: item.value,
      filePath: item.filePath,
    }));
  }

  private readRawYamlForWrite(filePath: string): Record<string, unknown> {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    const content = fs.readFileSync(filePath, "utf8");
    if (!content.trim()) {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = parseYaml(content);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Refusing to write "${filePath}": existing YAML has a syntax error (${reason}). Fix the file before updating configuration.`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(
        `Refusing to write "${filePath}": expected a YAML mapping at document root. Fix the file before updating configuration.`,
      );
    }
    return parsed;
  }

  private writeRawYaml(
    filePath: string,
    doc: Record<string, unknown>,
    mode: number,
  ): void {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const serialized =
      Object.keys(doc).length === 0 ? "{}\n" : stringifyYaml(doc);
    const tmpPath = path.join(
      dir,
      `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    try {
      fs.writeFileSync(tmpPath, serialized, { mode });
      fs.renameSync(tmpPath, filePath);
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
    // Invalidate caches for immediate visibility
    this.fileCache.delete(filePath);
    this.snapshotCache.clear();
  }

  private writeSerializedYamlAtomic(
    filePath: string,
    serialized: string,
    mode: number,
  ): void {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const content = serialized.endsWith("\n") ? serialized : `${serialized}\n`;
    const tmpPath = path.join(
      dir,
      `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    try {
      fs.writeFileSync(tmpPath, content, { mode });
      fs.renameSync(tmpPath, filePath);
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
    this.fileCache.delete(filePath);
    this.snapshotCache.clear();
  }

  invalidateCache(filePath?: string): void {
    if (filePath) {
      this.fileCache.delete(filePath);
    } else {
      this.fileCache.clear();
    }
    this.snapshotCache.clear();
  }
}

function allocateBackupFilePath(filePath: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const base = `${filePath}.bak.${stamp}`;
  if (!fs.existsSync(base)) {
    return base;
  }
  let suffix = 1;
  while (fs.existsSync(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

function deleteAndPruneYamlKey(doc: Document, segments: readonly string[]): void {
  if (segments.length === 0) return;
  doc.deleteIn(segments);
  for (let len = segments.length - 1; len >= 1; len--) {
    const parentSegs = segments.slice(0, len);
    const node = doc.getIn(parentSegs, true);
    if (isMap(node) && node.items.length === 0 && !node.commentBefore && !node.comment) {
      doc.deleteIn(parentSegs);
    } else {
      break;
    }
  }
}

function attachYamlKeyComments(
  doc: Document,
  targetSegments: readonly string[],
  commentLines: readonly string[],
): void {
  if (targetSegments.length === 0 || commentLines.length === 0) return;
  const parentSegs = targetSegments.slice(0, -1);
  const leafKey = targetSegments[targetSegments.length - 1]!;
  const parentNode =
    parentSegs.length === 0 ? doc.contents : doc.getIn(parentSegs, true);
  if (!isMap(parentNode)) return;

  for (const item of parentNode.items) {
    if (!isPair(item)) continue;
    const keyText = isScalar(item.key)
      ? String(item.key.value)
      : String(item.key);
    if (keyText !== leafKey) continue;

    let keyNode: Scalar;
    if (isScalar(item.key)) {
      keyNode = item.key;
    } else {
      keyNode = new Scalar(keyText);
      item.key = keyNode;
    }
    const existingLines = (keyNode.commentBefore ?? "")
      .split(/\r?\n/)
      .map((l: string) => l.trim())
      .filter(Boolean);
    const mergedLines = [...existingLines];
    for (const rawLine of commentLines) {
      const cleaned = rawLine.trim();
      if (cleaned && !mergedLines.includes(cleaned)) {
        mergedLines.push(cleaned);
      }
    }
    if (mergedLines.length > 0) {
      keyNode.commentBefore = mergedLines.map((l) => ` ${l}`).join("\n");
    }
    break;
  }
}
