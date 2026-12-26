import * as os from "node:os";
import {
  isPlainObject,
  LayeredConfigService,
  OmpCompatReader,
  type BatchConfigWriteEntry,
  type ConfigDiagnostic,
  type WritableConfigScope,
} from "./config/index.ts";

export interface TeamImportChange {
  readonly scope: WritableConfigScope;
  readonly key: string;
  readonly action: "add" | "update" | "unchanged" | "skipped";
  readonly previous?: unknown;
  readonly next: unknown;
}

export interface TeamImportResult {
  readonly ok: boolean;
  readonly from: string;
  readonly dryRun: boolean;
  readonly overwrite: boolean;
  readonly sources: readonly string[];
  readonly changes: readonly TeamImportChange[];
  readonly appliedCount: number;
  readonly unchangedCount: number;
  readonly skippedCount: number;
  readonly diagnostics: readonly ConfigDiagnostic[];
}

export interface TeamImportOptions {
  readonly from: string;
  readonly dryRun?: boolean;
  readonly overwrite?: boolean;
  readonly cwd?: string;
  readonly homeDir?: string;
  readonly configService: LayeredConfigService;
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeJson(value[key]);
    }
    return sorted;
  }
  return value;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(canonicalizeJson(a)) === JSON.stringify(canonicalizeJson(b));
  } catch {
    return a === b;
  }
}

function extractLeafEntries(
  obj: Record<string, unknown>,
  prefix: readonly string[],
  out: Array<{ readonly key: string; readonly value: unknown }>,
  stopAtDepthKeys: ReadonlySet<string>,
): void {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    const nextPath = [...prefix, k];
    const dotKey = nextPath.join(".");
    if (isPlainObject(v) && !stopAtDepthKeys.has(dotKey) && Object.keys(v).length > 0) {
      extractLeafEntries(v, nextPath, out, stopAtDepthKeys);
    } else {
      out.push({ key: dotKey, value: v });
    }
  }
}

// Keys that should be imported as whole maps/records rather than flattened to arbitrary subkeys
const MAP_VALUE_KEYS = new Set([
  "modelRoles",
  "team.agentSoftRequestBudget",
  "team.agentCompactionThreshold",
  "team.agentIdleTtlMs",
  "team.flow.escalate",
  "team.rigor.strict",
  "team.guard.writePaths",
  "team.guard.readPaths",
  "team.guard.readSkills",
  "team.guard.gates",
  "team.guard.planGate",
  "team.guard.dynamicGate",
  "team.guard.surfaceGate",
  "team.watch.hardCap",
  "team.watch.handoffNoticeAt",
  "team.watch.replyMaxChars",
  "team.watch.stallMinutes",
  "team.watch.externalWaitMinutes",
  "team.watch.scriptGuard",
  "team.watch.memberCommands",
  "team.watch.memberDelivery",
  "team.watch.memberWritePaths",
]);

function isProjectScopedImportKey(key: string): boolean {
  return (
    key.startsWith("team.flow.") ||
    key.startsWith("team.rigor.") ||
    key.startsWith("team.guard.") ||
    key === "team.watch.memberCommands" ||
    key === "team.watch.memberDelivery" ||
    key === "team.watch.memberWritePaths"
  );
}

function mapLegacyEscalateToRigorStrict(raw: unknown): Record<string, unknown> | undefined {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  const paths = new Set<string>();
  const migrationPatterns = new Set<string>();
  let migrationsBool = false;
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rule = item as Record<string, unknown>;
    if (Array.isArray(rule.paths)) {
      for (const p of rule.paths) {
        if (typeof p === "string" && p.trim()) paths.add(p.trim());
      }
    }
    if (rule.migrations === true) {
      migrationsBool = true;
    } else if (typeof rule.migrations === "string" && rule.migrations.trim()) {
      migrationPatterns.add(rule.migrations.trim());
    } else if (Array.isArray(rule.migrations)) {
      for (const m of rule.migrations) {
        if (typeof m === "string" && m.trim()) migrationPatterns.add(m.trim());
      }
    }
  }
  const out: Record<string, unknown> = {};
  if (paths.size > 0) out.paths = Array.from(paths);
  if (migrationPatterns.size > 0) {
    out.migrations = Array.from(migrationPatterns);
  } else if (migrationsBool) {
    out.migrations = true;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Idempotently imports model roles, agent budgets/thresholds, team guard rules,
 * and watch rules from external legacy config files into Mira's layered YAML config.
 */
export function importTeamConfig(options: TeamImportOptions): TeamImportResult {
  const from = options.from.trim().toLowerCase();
  if (from !== "omp") {
    throw new Error(`Unsupported import source "${options.from}". Supported: "omp".`);
  }

  const dryRun = options.dryRun === true;
  const overwrite = options.overwrite === true;
  const homeDir = options.homeDir ?? os.homedir();
  const reader = new OmpCompatReader(homeDir);
  const compatRead = reader.read({ enabled: true, paths: {} }, options.cwd);

  const sources = compatRead.checkedFiles
    .filter((f) => f.exists)
    .map((f) => f.path);

  const rawEntries: Array<{ readonly key: string; readonly value: unknown }> = [];
  extractLeafEntries(compatRead.data, [], rawEntries, MAP_VALUE_KEYS);

  const entries: Array<{ readonly key: string; readonly value: unknown }> = [];
  for (const entry of rawEntries) {
    if (entry.key === "team.flow.escalate") {
      const mapped = mapLegacyEscalateToRigorStrict(entry.value);
      if (mapped) {
        entries.push({ key: "team.rigor.strict", value: mapped });
      }
      continue;
    }
    if (entry.key === "team.flow.tier") {
      if (entry.value === "full") {
        entries.push({ key: "team.rigor.default", value: "strict" });
      }
      continue;
    }
    entries.push(entry);
  }

  const changes: TeamImportChange[] = [];
  const pendingWrites: BatchConfigWriteEntry[] = [];
  let appliedCount = 0;
  let unchangedCount = 0;
  let skippedCount = 0;

  for (const entry of entries) {
    // Only import supported unified keys
    if (!options.configService.isUnifiedKey(entry.key)) {
      continue;
    }
    const isProject = isProjectScopedImportKey(entry.key);
    if (isProject && !options.cwd) {
      continue;
    }
    const scope: WritableConfigScope = isProject ? "project" : "global";

    const explained = options.configService.explain(entry.key, {
      cwd: options.cwd,
    });
    const currentLayerEntry = explained.layers.find((l) => l.layer === scope);
    const previous = currentLayerEntry?.value;

    if (previous !== undefined && deepEqualJson(previous, entry.value)) {
      unchangedCount++;
      changes.push({
        scope,
        key: entry.key,
        action: "unchanged",
        previous,
        next: entry.value,
      });
      continue;
    }

    if (previous !== undefined && !overwrite) {
      skippedCount++;
      changes.push({
        scope,
        key: entry.key,
        action: "skipped",
        previous,
        next: entry.value,
      });
      continue;
    }

    const action: "add" | "update" = previous === undefined ? "add" : "update";
    pendingWrites.push({
      scope,
      key: entry.key,
      value: entry.value,
    });
    appliedCount++;
    changes.push({
      scope,
      key: entry.key,
      action,
      ...(previous !== undefined ? { previous } : {}),
      next: entry.value,
    });
  }

  if (!dryRun && pendingWrites.length > 0) {
    options.configService.setMany(pendingWrites, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
  }

  return {
    ok: true,
    from,
    dryRun,
    overwrite,
    sources,
    changes,
    appliedCount,
    unchangedCount,
    skippedCount,
    diagnostics: compatRead.diagnostics,
  };
}
