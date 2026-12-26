import * as crypto from "node:crypto";
import type { Kernel } from "@mira/kernel";
import type { Store } from "@mira/store-api";
import {
  CHANGE_CHECK_CONTRIBUTION_POINT,
  CHANGE_GATE_UPDATED_TOPIC,
  type ChangeCheck,
  type ChangeFinding,
  type ChangeGatePolicy,
  type ChangeGatePolicyPatch,
  type ChangeGateStats,
  type ChangeSubject,
  type ChangeVerdict,
} from "@mira/ui-api";
import {
  changeGateConfigSchema,
  type ConfigDiagnostic,
  type LayeredConfigService,
  resolvePromptLanguage,
  type WritableConfigScope,
} from "./config/index.ts";
import { type MiraConfigStore, resolveCanonicalProjectRoot } from "./mira-config.ts";
import { matchPathGlob } from "./path-glob.ts";

export const CHANGE_GATE_SERVICE_NAME = "changeGate";
export const CHANGE_GATE_KV_PREFIX = "change-gate:";
export const CHANGE_GATE_HISTORY_KV_KEY = "change-gate-history:v1";
const MAX_HISTORY_ENTRIES = 500;

export interface ChangeGateServiceOptions {
  readonly now?: () => number;
}

export interface ChangeGatePolicySnapshot {
  readonly policy: ChangeGatePolicy;
  readonly cwd?: string;
  readonly diagnostics: readonly ConfigDiagnostic[];
}

interface ChangeGateHistoryEntry {
  readonly key: string;
  readonly revision: string;
  readonly cwd: string;
  readonly allowed: boolean;
  readonly failedSources: readonly string[];
  readonly decidedAt: number;
}

/** Persisted verdict plus the context needed to tell whether it is still current. */
interface StoredChangeVerdict extends ChangeVerdict {
  readonly cwd?: string;
  readonly policyDigest?: string;
  readonly subjectDigest?: string;
  readonly uiLanguage?: "zh" | "en";
}

function computeSubjectDigest(subject: ChangeSubject): string {
  const files = [...subject.files]
    .map((f) => `${f.path}:${f.additions}:${f.deletions}:${f.patch ?? ""}`)
    .sort();
  const labels = [...subject.labels].sort();
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        title: subject.title,
        description: subject.description,
        files,
        labels,
        diff: subject.diff,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

const TEST_FILE_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|(?:^|\/)[^/]+\.(?:test|spec)\.[a-z0-9]+$/i;

function isTestFilePath(filePath: string): boolean {
  return TEST_FILE_PATH_RE.test(filePath.replace(/\\/g, "/"));
}

/** Stable fingerprint of the effective policy a verdict was reached under. */
export function changeGatePolicyDigest(policy: ChangeGatePolicy): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(policy))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Matches a repository-relative file path against a glob pattern.
 * Supports `**`, `*`, `?`, `{a,b}` brace expansion, and treats `**\/` as matching zero or more directories.
 */
export function matchChangeGateGlob(filePath: string, pattern: string): boolean {
  const normalizedPath = filePath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
  const normalizedPat = pattern
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
  if (!normalizedPath || !normalizedPat) return false;
  return matchPathGlob(normalizedPath, normalizedPat, {
    mode: "exact",
    caseInsensitive: true,
  });
}

const SQL_MIGRATION_PATH_PATTERNS: readonly string[] = [
  "**/*.sql",
  "**/migration/**",
  "**/migrations/**",
  "**/db/migrate/**",
];

export function isSqlOrMigrationPath(filePath: string): boolean {
  return SQL_MIGRATION_PATH_PATTERNS.some((pat) =>
    matchChangeGateGlob(filePath, pat),
  );
}

/**
 * Scans added lines (`+...`, excluding `+++`) of a unified diff patch for
 * destructive SQL operations:
 * - DROP (except dropping schema-free routines/views: PROCEDURE, FUNCTION,
 *   TRIGGER, VIEW, EVENT — common in idempotent migration helpers)
 * - TRUNCATE
 * - ALTER ... (TYPE | MODIFY | CHANGE | RENAME | DROP)
 * - UPDATE / DELETE without a WHERE clause
 */
export function scanSqlPatch(patch: string): readonly string[] {
  const addedLines: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      addedLines.push(line.slice(1));
    }
  }
  if (addedLines.length === 0) return [];

  // Strip block comments, single-line comments, and single-quoted string literals
  // so comments or string payloads do not trigger false positives.
  const cleaned = addedLines
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, "")
    .replace(/'(?:''|[^'])*'/g, "''");

  const violations = new Set<string>();
  const statements = cleaned.split(";");

  for (const rawStmt of statements) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;

    const dropCount = stmt.match(/\bDROP\b/gi)?.length ?? 0;
    const dropsRoutineOnly =
      dropCount === 1 &&
      /^DROP\s+(?:PROCEDURE|FUNCTION|TRIGGER|VIEW|EVENT)\b/i.test(stmt);
    if (dropCount > 0 && !dropsRoutineOnly) {
      violations.add("DROP");
    }
    if (/\bTRUNCATE\b/i.test(stmt)) {
      violations.add("TRUNCATE");
    }
    if (/\bALTER\b[\s\S]*?\b(?:MODIFY|CHANGE|RENAME|DROP)\b/i.test(stmt)) {
      violations.add("ALTER (MODIFY/CHANGE/RENAME/DROP)");
    } else if (
      /\bALTER\b(?![\s\S]*?\bADD\s+(?:COLUMN\s+)?type\b)[\s\S]*?\bTYPE\b/i.test(
        stmt,
      )
    ) {
      violations.add("ALTER ... TYPE");
    }

    const dmlMatch = /^\s*(?:WITH\b[\s\S]*?\)\s*)?(UPDATE|DELETE)\b/i.exec(
      stmt,
    );
    if (dmlMatch && !/\bWHERE\b/i.test(stmt)) {
      violations.add(`无 WHERE 的 ${dmlMatch[1]!.toUpperCase()}`);
    }
  }

  return [...violations];
}

function parseStringList(
  value: unknown,
  field: string,
  warn?: (message: string) => void,
): string[] | undefined {
  if (!Array.isArray(value)) {
    warn?.(`Invalid changeGate.${field}: expected string[], discarding`);
    return undefined;
  }
  const valid: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0) {
      valid.push(item.trim());
    } else {
      warn?.(
        `Invalid entry in changeGate.${field} (${String(item)}): expected non-empty string, discarding`,
      );
    }
  }
  return valid.length > 0 || value.length === 0 ? valid : undefined;
}

/**
 * Manually validates a raw `ChangeGatePolicyPatch` field-by-field.
 * Invalid or unknown fields are discarded with warnings; valid sibling fields
 * are preserved; defaults are never injected into the returned patch.
 */
export function parseChangeGatePolicyPatch(
  raw: unknown,
  warn?: (message: string) => void,
): ChangeGatePolicyPatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (raw !== undefined && raw !== null) {
      warn?.("Invalid changeGate policy patch: expected an object, discarding");
    }
    return {};
  }

  const input = raw as Record<string, unknown>;
  const knownKeys = new Set(["blockedPaths", "sqlScan", "blockedLabels"]);
  for (const key of Object.keys(input)) {
    if (!knownKeys.has(key)) {
      warn?.(`Unknown changeGate policy field "${key}", discarding`);
    }
  }

  const out: {
    blockedPaths?: string[];
    sqlScan?: boolean;
    blockedLabels?: string[];
  } = {};

  if (input.blockedPaths !== undefined) {
    const list = parseStringList(input.blockedPaths, "blockedPaths", warn);
    if (list) out.blockedPaths = list;
  }

  if (input.sqlScan !== undefined) {
    if (typeof input.sqlScan === "boolean") {
      out.sqlScan = input.sqlScan;
    } else {
      warn?.(
        `Invalid changeGate.sqlScan (${String(input.sqlScan)}): expected boolean, discarding`,
      );
    }
  }

  if (input.blockedLabels !== undefined) {
    const list = parseStringList(input.blockedLabels, "blockedLabels", warn);
    if (list) out.blockedLabels = list;
  }

  return out;
}

function defaultChangeGatePolicy(): ChangeGatePolicy {
  return changeGateConfigSchema.parse({});
}

/**
 * L4 Change Gate Service (`changeGate`):
 * flags only deterministic high-risk changes; everything else may merge.
 *   1. Layered policy resolution (default -> global -> project -> local)
 *   2. Built-in rules: blocked paths, destructive SQL, blocking labels
 *   3. Extension checks (`change.check` contribution point, deterministic)
 *   4. Revision-bound verdict persistence in Store + `change.gate.updated` event
 * A blocked verdict means "needs the user's approval", never "fix and retry".
 */
export class ChangeGateService {
  private readonly kernel: Kernel;
  private readonly nowFn: () => number;
  private readonly fallbackStore = new Map<string, StoredChangeVerdict>();
  private fallbackHistory: ChangeGateHistoryEntry[] = [];

  constructor(kernel: Kernel, options: ChangeGateServiceOptions = {}) {
    this.kernel = kernel;
    this.nowFn = options.now ?? (() => Date.now());
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  private getLayeredConfig(): LayeredConfigService | undefined {
    return this.kernel.services.tryGet<LayeredConfigService>("config.layered");
  }

  getPolicy(cwd?: string): ChangeGatePolicySnapshot {
    const canonicalCwd = cwd ? resolveCanonicalProjectRoot(cwd) : undefined;
    const layered = this.getLayeredConfig();
    if (!layered) {
      return {
        policy: defaultChangeGatePolicy(),
        ...(canonicalCwd ? { cwd: canonicalCwd } : {}),
        diagnostics: [],
      };
    }
    const snap = layered.getSnapshot(canonicalCwd);
    const gateDiags = snap.diagnostics.filter((d) =>
      d.key.startsWith("changeGate"),
    );
    return {
      policy: snap.config.changeGate,
      ...(canonicalCwd ? { cwd: canonicalCwd } : {}),
      diagnostics: gateDiags,
    };
  }

  setPolicy(
    rawPatch: unknown,
    options?: {
      readonly cwd?: string;
      readonly scope?: WritableConfigScope;
    },
  ): {
    readonly ok: true;
    readonly policy: ChangeGatePolicy;
    readonly scope: WritableConfigScope;
    readonly warnings: readonly string[];
  } {
    const warnings: string[] = [];
    const patch = parseChangeGatePolicyPatch(rawPatch, (msg) =>
      warnings.push(msg),
    );
    // With a project cwd and no explicit scope, write to this machine only
    // (`local`, outside the repo) — a project-layer file is committed to git.
    const defaultScope: WritableConfigScope = options?.cwd ? "local" : "global";
    const explicitScope = options?.scope;
    const layered = this.getLayeredConfig();
    if (!layered) {
      throw new Error("LayeredConfigService is not registered");
    }

    const rawEntries: Array<{
      readonly key: string;
      readonly value: unknown;
    }> = [];
    if (patch.blockedPaths !== undefined) {
      rawEntries.push({
        key: "changeGate.blockedPaths",
        value: patch.blockedPaths,
      });
    }
    if (patch.sqlScan !== undefined) {
      rawEntries.push({
        key: "changeGate.sqlScan",
        value: patch.sqlScan,
      });
    }
    if (patch.blockedLabels !== undefined) {
      rawEntries.push({
        key: "changeGate.blockedLabels",
        value: patch.blockedLabels,
      });
    }

    const canonicalCwd = options?.cwd ? resolveCanonicalProjectRoot(options.cwd) : undefined;
    const cwdOpts = canonicalCwd ? { cwd: canonicalCwd } : undefined;
    const entries: Array<{
      key: string;
      value: unknown;
      scope: WritableConfigScope;
    }> = [];

    for (const item of rawEntries) {
      if (explicitScope !== undefined) {
        entries.push({ key: item.key, value: item.value, scope: explicitScope });
        const overrides = layered.findHigherOverridingLayers(
          item.key,
          explicitScope,
          cwdOpts,
        );
        if (overrides.length > 0) {
          const overrideDesc = overrides
            .map((o) => (o.filePath ? `${o.layer} (${o.filePath})` : o.layer))
            .join(", ");
          warnings.push(
            `配置项 "${item.key}" 已写入 ${explicitScope} 层，但被更高优先级的 ${overrideDesc} 覆盖，当前项目下可能不生效`,
          );
        }
      } else {
        const resolvedScope = layered.resolveEffectiveWriteScope(
          item.key,
          defaultScope,
          cwdOpts,
        );
        entries.push({ key: item.key, value: item.value, scope: resolvedScope });
      }
    }

    if (entries.length > 0) {
      layered.setMany(entries, cwdOpts);
    }

    const scopeOrder: readonly WritableConfigScope[] = [
      "global",
      "project",
      "local",
    ];
    const reportedScope: WritableConfigScope =
      explicitScope ??
      entries.reduce<WritableConfigScope>(
        (highest, entry) =>
          scopeOrder.indexOf(entry.scope) > scopeOrder.indexOf(highest)
            ? entry.scope
            : highest,
        defaultScope,
      );

    return {
      ok: true,
      policy: this.getPolicy(canonicalCwd).policy,
      scope: reportedScope,
      warnings,
    };
  }

  async get(key: string, revision?: string): Promise<ChangeVerdict | undefined> {
    const trimmedKey = key.trim();
    if (!trimmedKey) return undefined;
    const store = this.getStore();
    const verdict = store
      ? await store.kv.get<ChangeVerdict>(`${CHANGE_GATE_KV_PREFIX}${trimmedKey}`)
      : this.fallbackStore.get(trimmedKey);
    if (!verdict) return undefined;
    if (revision !== undefined && verdict.revision !== revision) {
      return undefined;
    }
    // A verdict reached under a different policy no longer reflects what the gate
    // would decide now: treat it as absent so the caller re-evaluates. Verdicts
    // persisted before digests existed are stale too.
    const stored = verdict as StoredChangeVerdict;
    const policy = this.getPolicy(stored.cwd).policy;
    if (!stored.policyDigest || stored.policyDigest !== changeGatePolicyDigest(policy)) {
      return undefined;
    }
    if (stored.uiLanguage && stored.uiLanguage !== this.resolveUiLanguage()) {
      return undefined;
    }
    return verdict;
  }

  async stats(options?: {
    readonly cwd?: string;
    readonly since?: number;
  }): Promise<ChangeGateStats> {
    const store = this.getStore();
    const history = store
      ? ((await store.kv.get<ChangeGateHistoryEntry[]>(
          CHANGE_GATE_HISTORY_KV_KEY,
        )) ?? [])
      : this.fallbackHistory;

    const rawFilterCwd = options?.cwd?.trim();
    const filterCwd = rawFilterCwd ? resolveCanonicalProjectRoot(rawFilterCwd) : undefined;
    const since = options?.since;

    let total = 0;
    let allowedCount = 0;
    let blockedCount = 0;
    const blockReasons: Record<string, number> = {};

    for (const entry of history) {
      if (filterCwd && entry.cwd !== filterCwd) continue;
      if (since !== undefined && entry.decidedAt < since) continue;
      total++;
      if (entry.allowed) {
        allowedCount++;
      } else {
        blockedCount++;
        for (const src of entry.failedSources) {
          blockReasons[src] = (blockReasons[src] ?? 0) + 1;
        }
      }
    }

    return { total, allowedCount, blockedCount, blockReasons };
  }

  private async persistVerdict(
    verdict: ChangeVerdict,
    cwd: string,
    subjectDigest: string,
  ): Promise<void> {
    const canonicalCwd = resolveCanonicalProjectRoot(cwd);
    const store = this.getStore();
    const historyEntry: ChangeGateHistoryEntry = {
      key: verdict.key,
      revision: verdict.revision,
      cwd: canonicalCwd,
      allowed: verdict.allowed,
      failedSources: verdict.findings
        .filter((f) => !f.passed)
        .map((f) => f.source),
      decidedAt: verdict.decidedAt,
    };
    const stored: StoredChangeVerdict = {
      ...verdict,
      cwd: canonicalCwd,
      policyDigest: changeGatePolicyDigest(this.getPolicy(canonicalCwd).policy),
      subjectDigest,
      uiLanguage: this.resolveUiLanguage(),
    };

    if (store) {
      await store.kv.set(`${CHANGE_GATE_KV_PREFIX}${verdict.key}`, stored);
      const prev =
        (await store.kv.get<ChangeGateHistoryEntry[]>(
          CHANGE_GATE_HISTORY_KV_KEY,
        )) ?? [];
      const next = [...prev, historyEntry].slice(-MAX_HISTORY_ENTRIES);
      await store.kv.set(CHANGE_GATE_HISTORY_KV_KEY, next);
    } else {
      this.fallbackStore.set(verdict.key, stored);
      this.fallbackHistory = [...this.fallbackHistory, historyEntry].slice(
        -MAX_HISTORY_ENTRIES,
      );
    }
    this.kernel.events.emit(CHANGE_GATE_UPDATED_TOPIC, verdict);
  }

  private resolveUiLanguage(): "zh" | "en" {
    const store = this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    return resolvePromptLanguage(store?.read().language);
  }

  async evaluate(subject: ChangeSubject): Promise<ChangeVerdict> {
    const decidedAt = this.nowFn();
    const canonicalCwd = resolveCanonicalProjectRoot(subject.cwd);
    const { policy } = this.getPolicy(canonicalCwd);
    const uiLanguage = this.resolveUiLanguage();
    const isEn = uiLanguage === "en";

    // Reuse the cached verdict for identical (key, revision, policy, subject, language).
    const curSubjectDigest = computeSubjectDigest(subject);
    const cached = (await this.get(subject.key, subject.revision)) as
      | StoredChangeVerdict
      | undefined;
    if (
      cached &&
      cached.subjectDigest === curSubjectDigest &&
      cached.uiLanguage === uiLanguage
    ) {
      return cached;
    }

    const findings: ChangeFinding[] = [];

    // 1. blockedPaths (test-directory .sql/migration files are fixtures, not deploys)
    const matchedPaths: string[] = [];
    for (const file of subject.files) {
      if (isTestFilePath(file.path) && isSqlOrMigrationPath(file.path)) {
        continue;
      }
      const hit = policy.blockedPaths.find((pat) =>
        matchChangeGateGlob(file.path, pat),
      );
      if (hit) {
        matchedPaths.push(`${file.path} (${hit})`);
      }
    }
    findings.push(
      matchedPaths.length > 0
        ? {
            source: "rule:blockedPaths",
            passed: false,
            reason: isEn
              ? `Touches high-risk paths: ${matchedPaths.slice(0, 5).join(", ")}`
              : `改动了高风险路径：${matchedPaths.slice(0, 5).join("、")}`,
          }
        : {
            source: "rule:blockedPaths",
            passed: true,
            reason: isEn ? "No high-risk paths touched" : "未改动高风险路径",
          },
    );

    // 2. sqlScan (destructive SQL scan on non-test .sql / migration files)
    if (policy.sqlScan) {
      const sqlTargetFiles = subject.files.filter(
        (f) => isSqlOrMigrationPath(f.path) && !isTestFilePath(f.path),
      );
      if (sqlTargetFiles.length > 0) {
        const sqlViolations: string[] = [];
        for (const file of sqlTargetFiles) {
          if (typeof file.patch !== "string" || file.patch.trim().length === 0) {
            sqlViolations.push(
              isEn
                ? `${file.path} (content unavailable, treated as high-risk)`
                : `${file.path}（无法读取改动内容，按高风险处理）`,
            );
            continue;
          }
          const violations = scanSqlPatch(file.patch);
          if (violations.length > 0) {
            sqlViolations.push(
              isEn
                ? `${file.path} (${violations.join(", ")})`
                : `${file.path}（${violations.join("、")}）`,
            );
          }
        }
        findings.push(
          sqlViolations.length > 0
            ? {
                source: "rule:sqlScan",
                passed: false,
                reason: isEn
                  ? `Destructive SQL: ${sqlViolations.slice(0, 5).join("; ")}`
                  : `包含破坏性 SQL：${sqlViolations.slice(0, 5).join("；")}`,
              }
            : {
                source: "rule:sqlScan",
                passed: true,
                reason: isEn
                  ? `Scanned ${sqlTargetFiles.length} SQL/migration file(s); no destructive operations found`
                  : `已扫描 ${sqlTargetFiles.length} 个 SQL/迁移文件，未发现破坏性操作`,
              },
        );
      }
    }

    // 3. blockedLabels
    const blockedLabelSet = new Set(
      policy.blockedLabels.map((l) => l.trim().toLowerCase()).filter(Boolean),
    );
    const matchedLabels = subject.labels.filter((l) =>
      blockedLabelSet.has(l.trim().toLowerCase()),
    );
    findings.push(
      matchedLabels.length > 0
        ? {
            source: "rule:blockedLabels",
            passed: false,
            reason: isEn
              ? `Carries labels that need your approval: ${matchedLabels.join(", ")}`
              : `带有需要你批准的标签：${matchedLabels.join("、")}`,
          }
        : {
            source: "rule:blockedLabels",
            passed: true,
            reason: isEn ? "No labels requiring approval" : "未带需要批准的标签",
          },
    );

    // 4. Extension checks (`change.check`, deterministic)
    const checks = this.kernel.contributions.getAll<ChangeCheck>(
      CHANGE_CHECK_CONTRIBUTION_POINT,
    );
    for (const check of checks) {
      if (!check || typeof check.evaluate !== "function") continue;
      const checkId = check.id || "unknown";
      try {
        const result = await check.evaluate(subject, policy);
        findings.push({
          source: result?.source || `check:${checkId}`,
          passed: Boolean(result?.passed),
          reason:
            result?.reason ||
            (result?.passed
              ? isEn ? "Extension check passed" : "扩展检查通过"
              : isEn ? "Extension check flagged a risk" : "扩展检查发现风险"),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        findings.push({
          source: `check:${checkId}`,
          passed: false,
          reason: isEn
            ? `Extension check failed to run (treated as high-risk): ${msg}`
            : `扩展检查运行出错（按高风险处理）：${msg}`,
        });
      }
    }

    const verdict: ChangeVerdict = {
      key: subject.key,
      revision: subject.revision,
      allowed: findings.every((f) => f.passed),
      findings,
      decidedAt,
    };
    await this.persistVerdict(verdict, subject.cwd, curSubjectDigest);
    return verdict;
  }
}
