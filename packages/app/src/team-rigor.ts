import type { AgentVerdict, AgentVerdictKind } from "@mira/store-api";
import { verdictMatchesCommit } from "./agent-verdict.ts";
import {
  formatConflictingAuthors,
  vendorOf,
  type CommitAuthorAttribution,
} from "./model-vendor.ts";
import { hasPathGlobMagic, matchPathGlob } from "./path-glob.ts";

export type TeamRigorLevel = "self" | "standard" | "strict";

export interface TeamRigorStrictConfig {
  readonly paths?: readonly string[];
  readonly migrations?: string | readonly string[] | boolean;
  readonly labels?: readonly string[];
  readonly crossModules?: number;
}

export interface TeamRigorConfig {
  readonly default: TeamRigorLevel;
  readonly selfPaths: readonly string[];
  readonly strict?: TeamRigorStrictConfig;
}

export interface TeamRigorOverride {
  readonly to: TeamRigorLevel;
  readonly headSha: string;
  readonly reason: string;
  readonly approvedAt: number;
}

export type RigorPredictionSource =
  | "opening"
  | "github-start"
  | "github-start-batch"
  | "github-auto-start"
  | "github-issue-triage"
  | "session-create";

export interface SessionRigorPrediction {
  readonly level: TeamRigorLevel;
  readonly reasons: readonly string[];
  readonly source: RigorPredictionSource;
  readonly files?: readonly string[];
  readonly labels?: readonly string[];
  readonly predictedAt: number;
}

export interface PredictOpeningRigorInput {
  readonly files?: readonly string[];
  readonly text?: string;
  readonly labels?: readonly string[];
  readonly config?: Partial<TeamRigorConfig>;
  readonly raised?: TeamRigorLevel;
  readonly source?: RigorPredictionSource;
  readonly now?: number;
}

export const DEFAULT_TEAM_RIGOR_SELF_PATHS: readonly string[] = ["**/*.md", "docs/**"];
export const DEFAULT_TEAM_RIGOR_STRICT_LABELS: readonly string[] = ["风险:高", "risk:high"];
export const DEFAULT_TEAM_RIGOR_MIGRATION_PATHS: readonly string[] = [
  "**/*.sql",
  "**/migration/**",
  "**/migrations/**",
  "**/migrate/**",
  "db/migration/**",
  "db/migrations/**",
  "db/migrate/**",
  "prisma/migrations/**",
  "supabase/migrations/**",
  "**/schema.prisma",
];

const RIGOR_RANK: Record<TeamRigorLevel, number> = {
  self: 0,
  standard: 1,
  strict: 2,
};

export function maxRigorLevel(a: TeamRigorLevel, b: TeamRigorLevel): TeamRigorLevel {
  return RIGOR_RANK[a] >= RIGOR_RANK[b] ? a : b;
}

export function isRigorAtLeast(a: TeamRigorLevel, b: TeamRigorLevel): boolean {
  return RIGOR_RANK[a] >= RIGOR_RANK[b];
}

const DESTRUCTIVE_SQL_OR_MIGRATION_RE =
  /\b(migration|migrations\/|\.sql\b|schema\.prisma|alter\s+table|drop\s+table|drop\s+column|truncate\s+table|delete\s+from\s+\w+\s*(?:;|$)|flyway|liquibase)\b|数据库迁移|表结构迁移|迁移脚本|DDL\s*变更/i;

const DESTRUCTIVE_SCHEMA_SQL_RE = /\b(drop\s+table|drop\s+column|alter\s+table|truncate\s+table)\b/i;

const URL_SCHEME_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)>"'`]+/gi;
const SLASH_PATH_CANDIDATE_RE =
  /(?<![A-Za-z0-9_./@:-])(\.\/)?((?:[A-Za-z0-9_.*-]+\/)+(?:[A-Za-z0-9_.*-]+)?)/g;
const BARE_SQL_OR_SCHEMA_FILE_RE =
  /(?<![A-Za-z0-9_./@:-])([A-Za-z0-9_.-]+\.(?:sql|prisma))(?![A-Za-z0-9_.-])/gi;
const IGNORED_SLASH_PAIRS = new Set([
  "and/or",
  "true/false",
  "on/off",
  "yes/no",
  "read/write",
  "input/output",
  "i/o",
  "n/a",
  "w/o",
  "ci/cd",
  "ui/ux",
  "fe/be",
  "zh/en",
  "en/zh",
  "http/https",
  "tcp/ip",
  "pub/sub",
  "qa/reviewer",
  "reviewer/qa",
  "issue/pr",
  "pr/issue",
]);

/**
 * Extracts plausible repository path candidates mentioned in an issue/task text so opening
 * rigor prediction can evaluate `team.rigor.strict.paths` and `team.rigor.strict.migrations`
 * deterministically before any files are written.
 */
export function extractCandidatePathsFromText(text: string): string[] {
  if (!text.trim()) return [];
  const stripped = text.replace(URL_SCHEME_RE, " ");
  const found = new Set<string>();

  for (const match of stripped.matchAll(SLASH_PATH_CANDIDATE_RE)) {
    const raw = (match[2] ?? "").trim().replace(/[,:;.)\]}`"']+$/, "");
    const cleaned = raw.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (!cleaned) continue;
    if (/^\d+(?:\/\d+)+$/.test(cleaned)) continue;
    if (/^(?:text|application|image|audio|video)\/[a-z0-9.+-]+$/i.test(cleaned)) continue;
    if (IGNORED_SLASH_PAIRS.has(cleaned.toLowerCase())) continue;
    const parts = cleaned.split("/").filter(Boolean);
    if (parts.length < 2) continue;
    const last = parts[parts.length - 1]!;
    const hasExt = /\.[a-z0-9]{1,10}$/i.test(last);
    const hasGlob = cleaned.includes("*");
    if (parts.length >= 3 || hasExt || hasGlob || raw.endsWith("/")) {
      found.add(raw.endsWith("/") && !cleaned.endsWith("/") ? `${cleaned}/` : cleaned);
    }
  }

  for (const match of stripped.matchAll(BARE_SQL_OR_SCHEMA_FILE_RE)) {
    const tok = match[1]?.trim();
    if (tok) found.add(tok);
  }

  return Array.from(found);
}

export function matchesAnyPattern(target: string, patterns: readonly string[]): boolean {
  const normalized = target.replace(/\\/g, "/");
  for (const raw of patterns) {
    const p = raw.trim().replace(/\\/g, "/");
    if (!p) continue;
    if (!hasPathGlobMagic(p) && normalized.includes(p)) return true;
    if (matchPathGlob(normalized, p, { mode: "segment", caseInsensitive: true })) {
      return true;
    }
  }
  return false;
}

const MULTI_SEGMENT_MODULE_ROOTS = new Set(["packages", "plugins", "apps", "adapters"]);

/**
 * Classifies a file path into its module bucket:
 * `packages/<x>`, `plugins/<x>`, `apps/<x>`, `adapters/<x>` each count as one module;
 * all other paths group by their top-level directory (or `(root)` for root-level files).
 */
export function moduleOfPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return "(root)";
  if (parts.length === 1) return "(root)";
  const first = parts[0]!;
  if (MULTI_SEGMENT_MODULE_ROOTS.has(first) && parts.length >= 2) {
    return `${first}/${parts[1]!}`;
  }
  return first;
}

export interface ComputeRigorInput {
  readonly files: readonly string[];
  readonly patch?: string;
  readonly text?: string;
  readonly labels?: readonly string[];
  readonly config?: Partial<TeamRigorConfig>;
  readonly raised?: TeamRigorLevel;
  readonly override?: TeamRigorOverride;
  readonly headSha?: string;
}

export interface ComputeRigorResult {
  readonly level: TeamRigorLevel;
  readonly baseLevel: TeamRigorLevel;
  readonly triggers: readonly string[];
  readonly overrideApplied: boolean;
}

export function computeRigor(input: ComputeRigorInput): ComputeRigorResult {
  const defaultLevel: TeamRigorLevel = input.config?.default ?? "self";
  const selfPaths =
    input.config?.selfPaths && input.config.selfPaths.length > 0
      ? input.config.selfPaths
      : DEFAULT_TEAM_RIGOR_SELF_PATHS;
  const strict = input.config?.strict;
  const files = input.files.map((f) => f.trim()).filter(Boolean);
  const textCandidatePaths = input.text ? extractCandidatePathsFromText(input.text) : [];
  const joined = [input.patch ?? "", input.text ?? ""].filter(Boolean).join("\n");
  const triggers: string[] = [];

  // 1. Destructive SQL always triggers strict regardless of config.
  if (joined && DESTRUCTIVE_SCHEMA_SQL_RE.test(joined)) {
    triggers.push("检测到破坏性 SQL 或表结构变更（DROP/ALTER/TRUNCATE）");
  }

  // 2. Migrations rule.
  if (strict?.migrations) {
    const migrationPatterns =
      strict.migrations === true
        ? DEFAULT_TEAM_RIGOR_MIGRATION_PATHS
        : typeof strict.migrations === "string"
          ? [strict.migrations]
          : Array.isArray(strict.migrations)
            ? strict.migrations
            : [];
    const matchedPath =
      migrationPatterns.length > 0 &&
      (files.some((f) => matchesAnyPattern(f, migrationPatterns)) ||
        textCandidatePaths.some((f) => matchesAnyPattern(f, migrationPatterns)) ||
        (files.length === 0 && joined.length > 0 && matchesAnyPattern(joined, migrationPatterns)));
    if (matchedPath || (joined && DESTRUCTIVE_SQL_OR_MIGRATION_RE.test(joined))) {
      triggers.push("命中迁移或数据库变更规则（team.rigor.strict.migrations）");
    }
  }

  // 3. Strict path rules.
  if (strict?.paths && strict.paths.length > 0) {
    for (const p of strict.paths) {
      const hitFile = files.some((f) => matchesAnyPattern(f, [p]));
      const hitTextPath = textCandidatePaths.some((f) => matchesAnyPattern(f, [p]));
      const hitText = files.length === 0 && joined.length > 0 && matchesAnyPattern(joined, [p]);
      if (hitFile || hitTextPath || hitText) {
        triggers.push(`命中严格路径规则「${p}」`);
      }
    }
  }

  // 4. Risk labels (default ["风险:高", "risk:high"]).
  const strictLabels =
    strict?.labels && strict.labels.length > 0
      ? strict.labels
      : DEFAULT_TEAM_RIGOR_STRICT_LABELS;
  if (input.labels && input.labels.length > 0 && strictLabels.length > 0) {
    const strictLabelSet = new Set(strictLabels.map((l) => l.trim().toLowerCase()).filter(Boolean));
    for (const rawLabel of input.labels) {
      const normalized = rawLabel.trim().toLowerCase();
      if (normalized && strictLabelSet.has(normalized)) {
        triggers.push(`命中风险标签「${rawLabel.trim()}」`);
      }
    }
  }

  // 5. Cross-module threshold (disabled when unset).
  if (
    typeof strict?.crossModules === "number" &&
    Number.isFinite(strict.crossModules) &&
    strict.crossModules >= 2 &&
    files.length > 0
  ) {
    const modules = new Set(files.map((f) => moduleOfPath(f)));
    if (modules.size >= strict.crossModules) {
      triggers.push(
        `跨模块改动（涉及 ${modules.size} 个模块：${Array.from(modules).slice(0, 5).join("、")}，阈值 ≥ ${strict.crossModules}）`,
      );
    }
  }

  // Determine base level.
  let baseLevel: TeamRigorLevel;
  if (triggers.length > 0) {
    baseLevel = "strict";
  } else if (defaultLevel === "strict") {
    baseLevel = "strict";
  } else if (defaultLevel === "self") {
    baseLevel = "self";
  } else {
    // defaultLevel === "standard": docs-only or no-change edits drop to "self".
    const allSelf =
      files.length === 0 || files.every((f) => matchesAnyPattern(f, selfPaths));
    baseLevel = allSelf ? "self" : "standard";
  }

  if (input.raised) {
    baseLevel = maxRigorLevel(baseLevel, input.raised);
  }

  // Apply head-pinned user override (only lowers).
  let level = baseLevel;
  let overrideApplied = false;
  if (
    input.override &&
    input.headSha &&
    input.override.headSha.trim().toLowerCase() === input.headSha.trim().toLowerCase() &&
    RIGOR_RANK[input.override.to] < RIGOR_RANK[baseLevel]
  ) {
    level = input.override.to;
    overrideApplied = true;
  }

  return {
    level,
    baseLevel,
    triggers,
    overrideApplied,
  };
}

/**
 * Deterministic opening rigor prediction: inspects issue labels, task/issue text,
 * mentioned paths, and project `team.rigor` rules before edits begin so the prediction can be
 * persisted on the session, surfaced by `team.rigor.get`, and consumed by `team.sizing.suggest`.
 */
export function predictOpeningRigor(
  input: PredictOpeningRigorInput,
): SessionRigorPrediction {
  const explicitFiles = (input.files ?? []).map((f) => f.trim()).filter(Boolean);
  const extractedPaths = input.text ? extractCandidatePathsFromText(input.text) : [];
  const mergedFiles = Array.from(new Set([...explicitFiles, ...extractedPaths]));
  const labels = Array.from(
    new Set((input.labels ?? []).map((l) => l.trim()).filter(Boolean)),
  );

  const computed = computeRigor({
    files: mergedFiles,
    ...(input.text ? { text: input.text } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(input.config ? { config: input.config } : {}),
    ...(input.raised ? { raised: input.raised } : {}),
  });

  const reasons = [...computed.triggers];
  if (
    input.raised &&
    isRigorAtLeast(input.raised, "strict") &&
    !reasons.some((r) => r.includes("--rigor"))
  ) {
    reasons.push("显式指定严格严谨度（--rigor strict）");
  }
  if (reasons.length === 0) {
    if (computed.level === "strict" && input.config?.default === "strict") {
      reasons.push("项目默认严谨度为严格（team.rigor.default=strict）");
    } else if (computed.level === "self") {
      reasons.push(
        mergedFiles.length > 0
          ? "候选路径均命中自检路径（team.rigor.selfPaths）"
          : "开工文本未命中严格规则且暂无代码路径信号（默认自检）",
      );
    } else {
      reasons.push(`按项目默认严谨度预判为 ${computed.level}`);
    }
  }

  return {
    level: computed.level,
    reasons,
    source: input.source ?? "opening",
    ...(mergedFiles.length > 0 ? { files: mergedFiles } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    predictedAt: input.now ?? Date.now(),
  };
}

export interface VerdictCandidate {
  readonly agentId: string;
  readonly agentName: string;
  readonly role: string;
  readonly verdict: AgentVerdict;
}

export interface MissingVerdictRequirement {
  readonly kind: AgentVerdictKind;
  readonly roles: readonly string[];
  readonly command: string;
  readonly reason: string;
}

export interface MergeReadinessResult {
  readonly ok: boolean;
  readonly level: TeamRigorLevel;
  readonly baseLevel: TeamRigorLevel;
  readonly triggers: readonly string[];
  readonly overrideApplied: boolean;
  readonly required: readonly AgentVerdictKind[];
  readonly present: readonly {
    readonly kind: AgentVerdictKind;
    readonly agentId: string;
    readonly agentName: string;
    readonly role: string;
    readonly vendor?: string;
    readonly commit?: string;
    readonly treeHash?: string;
  }[];
  readonly missing: readonly MissingVerdictRequirement[];
  readonly blockedReason?: string;
  readonly vendorCheckNote?: string;
}

export interface CheckMergeReadinessInput {
  readonly headSha?: string;
  readonly headTreeHash?: string;
  readonly files: readonly string[];
  readonly patch?: string;
  readonly labels?: readonly string[];
  readonly config?: Partial<TeamRigorConfig>;
  readonly teamEnabled?: boolean;
  readonly verdicts: readonly VerdictCandidate[];
  readonly availableReviewRoles: readonly string[];
  readonly availableGateRoles: readonly string[];
  /** False when no gate role is defined at all (not merely disabled): review roles then cover the gate. */
  readonly gateRoleDefined?: boolean;
  readonly authorVendor?: string;
  readonly authorVendors?: readonly string[];
  readonly authorAttributions?: readonly CommitAuthorAttribution[];
  readonly raised?: TeamRigorLevel;
  readonly override?: TeamRigorOverride;
}

export function evaluateMergeReadiness(
  input: CheckMergeReadinessInput,
): MergeReadinessResult {
  const rigor = computeRigor({
    files: input.files,
    patch: input.patch,
    labels: input.labels,
    config: input.config,
    raised: input.raised,
    override: input.override,
    headSha: input.headSha,
  });

  const teamEnabled = input.teamEnabled !== false;
  const gateByReview = input.gateRoleDefined === false;
  const required: AgentVerdictKind[] = [];
  if (rigor.level === "standard") {
    if (teamEnabled) required.push("gate");
  } else if (rigor.level === "strict") {
    if (teamEnabled && !gateByReview) required.push("gate");
    required.push("review");
  }

  const shortSha = input.headSha ? input.headSha.slice(0, 8) : "HEAD";
  const present: Array<{
    readonly kind: AgentVerdictKind;
    readonly agentId: string;
    readonly agentName: string;
    readonly role: string;
    readonly vendor?: string;
    readonly commit?: string;
    readonly treeHash?: string;
  }> = [];
  const missing: MissingVerdictRequirement[] = [];
  let vendorCheckNote: string | undefined;

  const matchingVerdicts = input.verdicts.filter((cand) => {
    if (cand.verdict.outcome !== "pass") return false;
    if (!input.headSha) return true;
    return verdictMatchesCommit(cand.verdict, input.headSha, input.headTreeHash);
  });

  // Recorded verdicts of `kind` that are all bound to other versions: name the newest one so
  // a version mismatch is not reported as a missing verdict.
  const versionMismatch = (kind: AgentVerdictKind, roles: readonly string[]): string | undefined => {
    const { headSha, headTreeHash } = input;
    if (!headSha) return undefined;
    let latest: AgentVerdict | undefined;
    for (const { verdict } of input.verdicts) {
      if (verdict.kind !== kind) continue;
      if (verdictMatchesCommit(verdict, headSha, headTreeHash)) return undefined;
      if (!latest || verdict.at > latest.at) latest = verdict;
    }
    if (!latest) return undefined;
    const bound = latest.commit
      ? `commit ${latest.commit.slice(0, 8)}`
      : latest.treeHash
        ? `treeHash ${latest.treeHash.slice(0, 8)}`
        : "no version";
    const wanted = `commit ${headSha.slice(0, 8)}${headTreeHash ? ` (treeHash ${headTreeHash.slice(0, 8)})` : ""}`;
    const disabled =
      roles.length > 0 ? "" : `; also, every role eligible to record a ${kind} verdict is disabled`;
    return `A ${kind} verdict is recorded but its version does not match: outcome ${latest.outcome}, bound to ${bound}; merge readiness requires ${wanted}${disabled}`;
  };

  for (const kind of required) {
    if (kind === "gate") {
      const hit = matchingVerdicts.find((c) => c.verdict.kind === "gate" || gateByReview);
      if (hit) {
        present.push({
          kind: "gate",
          agentId: hit.agentId,
          agentName: hit.agentName,
          role: hit.role,
          ...(hit.verdict.vendor ? { vendor: hit.verdict.vendor } : {}),
          ...(hit.verdict.commit ? { commit: hit.verdict.commit } : {}),
          ...(hit.verdict.treeHash ? { treeHash: hit.verdict.treeHash } : {}),
        });
      } else {
        const roles = gateByReview ? input.availableReviewRoles : input.availableGateRoles;
        const noRoleCommand = gateByReview
          ? "没有 qa 角色，评审角色也均被禁用：请用户本人新建 qa 角色或恢复评审角色，再派发核验"
          : "qa 角色已被禁用：请用户本人解除禁用（用户专属操作，代理不得自行执行：`mira config unset team.guard.forbidRoles`），再派发 qa 提交 gate 结论";
        const command =
          roles.length > 0
            ? `派发 ${roles[0]} 核验当前提交 ${shortSha}，并通过 yield 提交 verdict: { outcome: "pass", findings: [] }`
            : noRoleCommand;
        missing.push({
          kind: "gate",
          roles,
          command,
          reason:
            versionMismatch(gateByReview ? "review" : "gate", roles) ??
            (roles.length > 0
              ? `缺少门禁结论（gate）：当前提交 ${shortSha} 尚未有 ${roles.join(" / ")} 的 pass 结论`
              : `缺少门禁结论（gate），且没有可用的核验角色`),
        });
      }
    } else if (kind === "review") {
      const reviewHits = matchingVerdicts.filter((c) => c.verdict.kind === "review");
      const authorVendorSet = new Set<string>();
      if (input.authorVendor?.trim()) {
        authorVendorSet.add(input.authorVendor.trim().toLowerCase());
      }
      for (const v of input.authorVendors ?? []) {
        if (v.trim()) authorVendorSet.add(v.trim().toLowerCase());
      }
      for (const attr of input.authorAttributions ?? []) {
        const v = attr.vendor ?? vendorOf(attr.resolvedModel ?? attr.servedModel);
        if (v?.trim()) authorVendorSet.add(v.trim().toLowerCase());
      }
      let validHit: VerdictCandidate | undefined;
      if (authorVendorSet.size > 0) {
        validHit = reviewHits.find(
          (c) =>
            c.verdict.vendor &&
            !authorVendorSet.has(c.verdict.vendor.trim().toLowerCase()),
        );
        // Dispatch already prefers another vendor, so a remaining same-vendor review means none was available.
        if (!validHit && reviewHits.length > 0) {
          validHit = reviewHits[0];
          const attributionText =
            input.authorAttributions && input.authorAttributions.length > 0
              ? formatConflictingAuthors(input.authorAttributions)
              : "";
          const conflictPart = attributionText ? `；冲突作者：${attributionText}` : "";
          const unidentified = reviewHits.filter((c) => !c.verdict.vendor?.trim());
          vendorCheckNote =
            unidentified.length > 0
              ? `已有评审结论的模型厂商未识别（${unidentified
                  .map((c) => `${c.agentName}：${c.verdict.servedModel ?? "未记录模型"}`)
                  .join("、")}），无法确认与作者（${Array.from(authorVendorSet).join("、")}）不同厂商，已接受该结论`
              : `评审结论与作者同厂商（${Array.from(authorVendorSet).join("、")}${conflictPart}），没有可用的异厂商模型，已接受该结论`;
        }
      } else {
        validHit = reviewHits[0];
        if (validHit) {
          vendorCheckNote = "未获取到作者服务模型，已跳过跨厂商比对";
        }
      }

      if (validHit) {
        present.push({
          kind: "review",
          agentId: validHit.agentId,
          agentName: validHit.agentName,
          role: validHit.role,
          ...(validHit.verdict.vendor ? { vendor: validHit.verdict.vendor } : {}),
          ...(validHit.verdict.commit ? { commit: validHit.verdict.commit } : {}),
          ...(validHit.verdict.treeHash ? { treeHash: validHit.verdict.treeHash } : {}),
        });
      } else {
        const roles = input.availableReviewRoles;
        const teamOffHint = !teamEnabled
          ? "当前团队功能已关闭（team.enabled=false），严格级不放宽：请用户本人开启团队功能（用户专属操作，代理不得自行执行：`mira config set team.enabled true`）后"
          : "";
        const command =
          roles.length > 0
            ? `${teamOffHint}派发 ${roles[0]} 审查当前提交 ${shortSha}，并通过 yield 提交 verdict: { outcome: "pass", findings: [] }（禁止用 scout 等只读角色顶替）`
            : `所有评审角色（reviewer / security-reviewer）均被禁用，禁止用 scout 等只读角色顶替；请用户本人恢复评审角色（用户专属操作，代理不得自行执行：\`mira config unset team.guard.forbidRoles\`）后再派发核验`;
        missing.push({
          kind: "review",
          roles,
          command,
          reason:
            versionMismatch("review", roles) ??
            (roles.length > 0
              ? `缺少评审结论（review）：当前提交 ${shortSha} 尚未有合格评审角色的 pass 结论`
              : `缺少评审结论（review），且所有合格评审角色已被禁用`),
        });
      }
    }
  }

  let blockedReason: string | undefined;
  if (missing.length > 0) {
    const triggerPart =
      rigor.triggers.length > 0 ? `（触发项：${rigor.triggers.join("；")}）` : "";
    const detailLines = missing.map(
      (m) => `- ${m.reason}。下一步：${m.command}`,
    );
    blockedReason = `严谨度闸（${rigor.level}）未通过${triggerPart}：\n${detailLines.join("\n")}\n如确需下调严谨度，调用 \`team_mode\`（action: "lower_rigor", to, reason）发起审批卡片，仅可由用户本人批准。`;
  }

  return {
    ok: missing.length === 0,
    level: rigor.level,
    baseLevel: rigor.baseLevel,
    triggers: rigor.triggers,
    overrideApplied: rigor.overrideApplied,
    required,
    present,
    missing,
    ...(blockedReason ? { blockedReason } : {}),
    ...(vendorCheckNote ? { vendorCheckNote } : {}),
  };
}
