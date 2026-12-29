import * as fs from "node:fs";
import type { TeamShape, TeamSizingProfile, TeamSizingSuggestion } from "@mira/ui-api";
import { extractTeamClassificationSignals } from "./team-classifier.ts";
import {
  computeRigor,
  maxRigorLevel,
  type TeamRigorConfig,
  type TeamRigorLevel,
} from "./team-rigor.ts";

export interface ComputeTeamSizingInput {
  readonly cwd?: string;
  readonly repoTopLevelDirs?: readonly string[];
  readonly issueNumber?: number;
  readonly issueCount?: number;
  readonly title?: string;
  readonly body?: string;
  readonly prompt?: string;
  readonly labels?: readonly string[];
  /** Optional candidate/changed file paths to factor into sizing & rigor preview. */
  readonly files?: readonly string[];
  /** Optional persisted or explicit opening rigor prediction to feed into sizing. */
  readonly predictedRigor?: {
    readonly level: TeamRigorLevel;
    readonly reasons?: readonly string[];
    readonly triggers?: readonly string[];
  };
  /** `team.rigor` configuration; a strict trigger upgrades solo suggestion to boost. */
  readonly rigor?: Partial<TeamRigorConfig>;
  /** User-specified explicit shape (`--shape`); when set, sizing honors it directly. */
  readonly explicitShape?: TeamShape;
  readonly isEn?: boolean;
}

const IGNORED_REPO_TOP_LEVEL_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "coverage",
  "out",
  "temp",
  "tmp",
  "vendor",
]);

const MONOREPO_CONTAINER_DIRS = new Set([
  "packages",
  "plugins",
  "apps",
  "adapters",
  "services",
  "modules",
  "libs",
  "crates",
]);

const COMMON_SOURCE_TOP_DIRS = new Set([
  ...MONOREPO_CONTAINER_DIRS,
  "src",
  "lib",
  "app",
  "server",
  "web",
  "client",
  "backend",
  "frontend",
  "api",
  "ui",
  "desktop",
  "ios",
  "android",
  "cmd",
  "internal",
  "pkg",
  "test",
  "tests",
  "scripts",
  "config",
  "configs",
  "docs",
  "db",
  "sql",
  "prisma",
  "drizzle",
  "migrations",
  "migration",
  "flyway",
  "liquibase",
]);

const NON_PATH_SLASH_PAIRS = new Set([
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
  "zh-cn/en",
  "en/zh",
  "light/full",
  "solo/slices",
  "qa/reviewer",
  "reviewer/qa",
  "coder/coder-pro",
  "issue/pr",
  "pr/issue",
  "http/https",
  "tcp/ip",
  "pub/sub",
]);

const URL_OR_SCHEME_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)>"'`]+/gi;

const SLASH_PATH_TOKEN_RE =
  /(?<![A-Za-z0-9_./@:-])(\.\/)?((?:[A-Za-z0-9_.-]+\/)+(?:[A-Za-z0-9_.*-]+)?)/g;

const BARE_FILE_TOKEN_RE =
  /(?<![A-Za-z0-9_./@:-])([A-Za-z0-9_.-]+\.(?:md|mdx|txt|json|jsonc|ya?ml|toml|ini|env|conf|cfg|properties|xml|csv|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|rb|php|cs|c|cc|cpp|h|hpp|vue|svelte|astro|css|scss|less|html|sql|prisma|graphql|gql|proto|sh|bash|zsh))(?![A-Za-z0-9_.-])/gi;

const DOC_OR_CONFIG_FILE_RE =
  /\.(?:md|mdx|txt|ya?ml|json|jsonc|toml|ini|conf|cfg|properties|env(?:\.[a-z0-9_-]+)?)$/i;

const ANY_FILE_EXTENSION_RE = /\.[a-z0-9]{1,10}$/i;

const MIGRATION_LABEL_RE = /migration|database|schema|sql|flyway|liquibase|prisma|drizzle/i;

const MIGRATION_PATH_RE =
  /(?:^|\/)(?:migrations?|flyway|liquibase|prisma\/migrations|drizzle|sql)\b|\.sql\b/i;

const MIGRATION_TEXT_RE =
  /\b(?:db\s+migration|database\s+migration|schema\s+migration|alter\s+table|create\s+table|flyway|liquibase)\b|数据库迁移|表结构迁移|新增表|新增字段|DDL\s*变更|迁移脚本/i;

const BACKEND_AREA_DIRS = new Set(["server", "backend", "api", "services", "adapters"]);

const FRONTEND_AREA_DIRS = new Set([
  "web",
  "frontend",
  "client",
  "desktop",
  "ios",
  "android",
  "ui",
]);

const CROSS_FE_BE_TEXT_RE =
  /跨前后端|前后端(?:联调|联动|协同|同步|改动|改造|收款|功能|实现)?|\bfull[- ]stack\b/i;

const BACKEND_TEXT_RE = /\b(?:backend|server[- ]side)\b|后端|服务端/i;
const FRONTEND_TEXT_RE = /\b(?:frontend|client[- ]side)\b|前端|界面层/i;

const DOC_OR_CONFIG_TOP_DIRS = new Set(["docs", "doc", "config", "configs"]);

const COPY_OR_CONFIG_LABEL_RE =
  /\b(?:docs?|documentation|typo|copy|i18n|l10n|locale|translation|config(?:-only)?)\b/i;

const COPY_OR_CONFIG_TEXT_RE =
  /\b(?:docs?|documentation|typo|copy|i18n|l10n|locale|translation|config(?:-only)?|single[- ]file)\b|纯文案|文案(?:修改|调整)|错别字|翻译|配置(?:项|修改|调整)|单文件/i;

const MULTI_MODULE_REFACTOR_RE =
  /\b(?:cross-module|multi-module|large\s+refactor|architect(?:ure)?)\b|跨模块|大规模重构/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function discoverRepoTopLevelDirs(cwd?: string): readonly string[] {
  const trimmed = cwd?.trim();
  if (!trimmed) return [];
  try {
    const entries = fs.readdirSync(trimmed, { withFileTypes: true });
    const dirs: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".")) continue;
      if (IGNORED_REPO_TOP_LEVEL_DIRS.has(entry.name.toLowerCase())) continue;
      dirs.push(entry.name);
    }
    dirs.sort((a, b) => a.localeCompare(b));
    return dirs;
  } catch {
    return [];
  }
}

function isPlausibleSlashPath(
  rawCandidate: string,
  hadLeadingDotSlash: boolean,
  repoDirLookup: ReadonlyMap<string, string>,
): boolean {
  const trimmed = rawCandidate.trim().replace(/[,:;.)\]}`"']+$/, "");
  if (!trimmed) return false;
  const noTrailing = trimmed.replace(/\/+$/, "");
  if (!noTrailing) return false;
  if (/^\d+(?:\/\d+)+$/.test(noTrailing)) return false;
  if (/^(?:text|application|image|audio|video)\/[a-z0-9.+-]+$/i.test(noTrailing)) {
    return false;
  }
  if (NON_PATH_SLASH_PAIRS.has(noTrailing.toLowerCase())) {
    return false;
  }

  const parts = noTrailing.split("/").filter(Boolean);
  if (parts.length === 0) return false;
  const firstLower = parts[0]!.toLowerCase();
  if (repoDirLookup.has(firstLower) || COMMON_SOURCE_TOP_DIRS.has(firstLower)) {
    return true;
  }
  if (hadLeadingDotSlash || trimmed.endsWith("/") || trimmed.includes("*")) {
    return true;
  }
  if (parts.length >= 3) {
    return true;
  }
  const lastPart = parts[parts.length - 1]!;
  return ANY_FILE_EXTENSION_RE.test(lastPart);
}

function extractMentionedPathsAndDirs(
  combinedText: string,
  repoTopLevelDirs: readonly string[],
  explicitFiles?: readonly string[],
): {
  readonly mentionedPaths: readonly string[];
  readonly topLevelDirs: readonly string[];
} {
  const withoutUrls = combinedText.replace(URL_OR_SCHEME_RE, " ");
  const repoDirLookup = new Map<string, string>();
  for (const dir of repoTopLevelDirs) {
    repoDirLookup.set(dir.toLowerCase(), dir);
  }

  const baseSignals = extractTeamClassificationSignals(withoutUrls);
  const pathSet = new Set<string>();

  for (const rawFile of explicitFiles ?? []) {
    const cleaned = rawFile.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    if (cleaned) {
      pathSet.add(cleaned);
    }
  }

  for (const p of baseSignals.mentionedPaths) {
    const cleaned = p.replace(/^\.\//, "").replace(/^\/+/, "");
    if (isPlausibleSlashPath(cleaned, p.startsWith("./"), repoDirLookup)) {
      pathSet.add(cleaned);
    }
  }

  for (const match of withoutUrls.matchAll(SLASH_PATH_TOKEN_RE)) {
    const hadDotSlash = Boolean(match[1]);
    const raw = (match[2] ?? "").trim().replace(/[,:;.)\]}`"']+$/, "");
    const cleaned = raw.replace(/^\.\//, "").replace(/^\/+/, "");
    if (!isPlausibleSlashPath(cleaned, hadDotSlash, repoDirLookup)) continue;
    const normalized = cleaned.replace(/\/+$/, "");
    if (normalized) {
      pathSet.add(
        cleaned.endsWith("/") && !normalized.includes("/") ? `${normalized}/` : normalized,
      );
    }
  }

  const slashCoveredBasenames = new Set<string>();
  for (const p of pathSet) {
    const segs = p.split("/").filter(Boolean);
    if (segs.length > 0) {
      slashCoveredBasenames.add(segs[segs.length - 1]!.toLowerCase());
    }
  }

  for (const match of withoutUrls.matchAll(BARE_FILE_TOKEN_RE)) {
    const fileToken = match[1]?.trim();
    if (!fileToken) continue;
    if (/^\d+\.\d+$/.test(fileToken)) continue;
    if (slashCoveredBasenames.has(fileToken.toLowerCase())) continue;
    pathSet.add(fileToken);
  }

  const explicitTopDirs = new Set<string>();
  for (const dir of repoTopLevelDirs) {
    const escaped = escapeRegExp(dir);
    const explicitDirRe = new RegExp(
      `(?:\`${escaped}/?\`|(?<![A-Za-z0-9_./@:-])(?:\\./)?${escaped}/)`,
      "i",
    );
    if (explicitDirRe.test(withoutUrls)) {
      explicitTopDirs.add(dir);
    }
  }

  const rawTopOrder: string[] = [];
  const subpackagesByContainer = new Map<string, Set<string>>();

  const addTop = (dir: string) => {
    if (!rawTopOrder.includes(dir)) {
      rawTopOrder.push(dir);
    }
  };

  for (const p of pathSet) {
    const cleaned = p.replace(/^\.\//, "").replace(/^\/+/, "");
    const hadTrailingSlash = cleaned.endsWith("/");
    const parts = cleaned.replace(/\/+$/, "").split("/").filter(Boolean);
    if (parts.length === 0) continue;

    if (parts.length === 1) {
      const canonical = repoDirLookup.get(parts[0]!.toLowerCase());
      if (canonical && (hadTrailingSlash || !ANY_FILE_EXTENSION_RE.test(parts[0]!))) {
        addTop(canonical);
      }
      continue;
    }

    const firstRaw = parts[0]!;
    const firstLower = firstRaw.toLowerCase();
    let firstCanonical: string | undefined;
    if (repoTopLevelDirs.length > 0) {
      firstCanonical = repoDirLookup.get(firstLower);
      if (!firstCanonical) continue;
    } else if (COMMON_SOURCE_TOP_DIRS.has(firstLower)) {
      firstCanonical = firstRaw;
    } else {
      continue;
    }
    addTop(firstCanonical);

    if (MONOREPO_CONTAINER_DIRS.has(firstCanonical.toLowerCase()) && parts.length >= 2) {
      const second = parts[1]!;
      if (!second.includes("*") && (parts.length >= 3 || !ANY_FILE_EXTENSION_RE.test(second))) {
        let subSet = subpackagesByContainer.get(firstCanonical);
        if (!subSet) {
          subSet = new Set<string>();
          subpackagesByContainer.set(firstCanonical, subSet);
        }
        subSet.add(`${firstCanonical}/${second}`);
      }
    }
  }

  for (const dir of explicitTopDirs) {
    addTop(dir);
  }

  const topLevelDirs: string[] = [];
  for (const dir of rawTopOrder) {
    const subs = subpackagesByContainer.get(dir);
    if (subs && subs.size >= 2) {
      for (const sub of subs) {
        if (!topLevelDirs.includes(sub)) {
          topLevelDirs.push(sub);
        }
      }
    } else if (!topLevelDirs.includes(dir)) {
      topLevelDirs.push(dir);
    }
  }

  return {
    mentionedPaths: [...pathSet],
    topLevelDirs,
  };
}

function classifyPathStackArea(filePathOrDir: string): "backend" | "frontend" | undefined {
  const cleaned = filePathOrDir.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
  const parts = cleaned
    .split("/")
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  if (parts.length === 0) return undefined;

  const primary =
    MONOREPO_CONTAINER_DIRS.has(parts[0]!) && parts.length >= 2
      ? [parts[0]!, parts[1]!]
      : [parts[0]!];

  for (const seg of primary) {
    if (FRONTEND_AREA_DIRS.has(seg)) return "frontend";
    if (BACKEND_AREA_DIRS.has(seg)) return "backend";
  }

  const last = parts[parts.length - 1]!;
  if (/\.(?:tsx|jsx|vue|svelte|astro)$/i.test(last)) {
    return "frontend";
  }
  return undefined;
}

export function computeTeamSizingSuggestion(input: ComputeTeamSizingInput): TeamSizingSuggestion {
  const isEn = input.isEn === true;
  const repoTopLevelDirs =
    input.repoTopLevelDirs !== undefined
      ? [...input.repoTopLevelDirs]
      : [...discoverRepoTopLevelDirs(input.cwd)];
  const labels = [...new Set((input.labels ?? []).map((l) => l.trim()).filter(Boolean))];

  const combinedText = [input.title, input.body, input.prompt]
    .map((s) => s?.trim())
    .filter((s): s is string => Boolean(s))
    .join("\n");

  const { mentionedPaths, topLevelDirs } = extractMentionedPathsAndDirs(
    combinedText,
    repoTopLevelDirs,
    input.files,
  );

  const promptIssueCount = input.prompt?.trim()
    ? extractTeamClassificationSignals(input.prompt).issueCount
    : 0;
  const textIssueCount =
    input.issueNumber === undefined && input.issueCount === undefined
      ? extractTeamClassificationSignals(combinedText).issueCount
      : 0;
  const effectiveIssueCount = Math.max(
    input.issueCount ?? 0,
    promptIssueCount,
    textIssueCount,
    input.issueNumber ? 1 : 0,
  );

  const hasMigration =
    labels.some((l) => MIGRATION_LABEL_RE.test(l)) ||
    mentionedPaths.some((p) => MIGRATION_PATH_RE.test(p)) ||
    MIGRATION_TEXT_RE.test(combinedText);

  let hitsBackend = BACKEND_TEXT_RE.test(combinedText);
  let hitsFrontend = FRONTEND_TEXT_RE.test(combinedText);
  for (const entry of [...topLevelDirs, ...mentionedPaths]) {
    const area = classifyPathStackArea(entry);
    if (area === "backend") hitsBackend = true;
    else if (area === "frontend") hitsFrontend = true;
  }
  const hasFrontendBackendPair =
    CROSS_FE_BE_TEXT_RE.test(combinedText) || (hitsBackend && hitsFrontend);

  const concreteFiles = mentionedPaths.filter((p) => !p.endsWith("/") && !p.includes("*"));
  const hasWildcardOrBareDir = mentionedPaths.some((p) => p.endsWith("/") || p.includes("*"));
  const hasDirScopeOrWildcard = mentionedPaths.some(
    (p) =>
      p.endsWith("/") ||
      p.includes("*") ||
      !ANY_FILE_EXTENSION_RE.test(p.split("/").pop() ?? ""),
  );
  const nonDocConfigFiles = concreteFiles.filter((p) => !DOC_OR_CONFIG_FILE_RE.test(p));
  const codeTopLevelDirs = topLevelDirs.filter((dir) => {
    const firstSeg = dir.split("/")[0]?.toLowerCase() ?? "";
    if (DOC_OR_CONFIG_TOP_DIRS.has(firstSeg)) return false;
    const dirLower = dir.toLowerCase();
    const pathsInDir = mentionedPaths.filter((p) => {
      const pLower = p.toLowerCase();
      return pLower === dirLower || pLower.startsWith(`${dirLower}/`);
    });
    if (
      pathsInDir.length > 0 &&
      pathsInDir.every(
        (p) => !p.endsWith("/") && !p.includes("*") && DOC_OR_CONFIG_FILE_RE.test(p),
      )
    ) {
      return false;
    }
    return true;
  });
  const isMultiModuleRefactor = MULTI_MODULE_REFACTOR_RE.test(combinedText);
  const isSubstantialCrossDir =
    codeTopLevelDirs.length >= 3 ||
    (codeTopLevelDirs.length === 2 &&
      (hasDirScopeOrWildcard || isMultiModuleRefactor || nonDocConfigFiles.length >= 4)) ||
    (hasFrontendBackendPair && isMultiModuleRefactor);

  const allMentionedAreDocsOrConfig =
    concreteFiles.length >= 1 &&
    !hasWildcardOrBareDir &&
    nonDocConfigFiles.length === 0 &&
    topLevelDirs.length <= 1;

  const hasCopyOrConfigWording =
    (labels.some((l) => COPY_OR_CONFIG_LABEL_RE.test(l)) ||
      COPY_OR_CONFIG_TEXT_RE.test(combinedText)) &&
    !isMultiModuleRefactor &&
    !hasWildcardOrBareDir &&
    nonDocConfigFiles.length <= 1;

  const isCopyOrConfigOrSingleFile =
    !hasMigration &&
    !hasFrontendBackendPair &&
    topLevelDirs.length < 2 &&
    effectiveIssueCount < 2 &&
    (hasCopyOrConfigWording || allMentionedAreDocsOrConfig);

  let recommendation: TeamSizingProfile;
  let rawReason: string;

  if (effectiveIssueCount >= 2 || isSubstantialCrossDir || hasMigration) {
    recommendation = "slices";
    const parts: string[] = [];
    if (effectiveIssueCount >= 2) {
      parts.push(
        isEn ? `${effectiveIssueCount} issues referenced` : `关联 ${effectiveIssueCount} 个 Issue`,
      );
    }
    if (codeTopLevelDirs.length >= 2) {
      const preview = codeTopLevelDirs.slice(0, 4).join(isEn ? ", " : "、");
      parts.push(
        isEn
          ? `spans ${codeTopLevelDirs.length} top-level directories (${preview})`
          : `跨越 ${codeTopLevelDirs.length} 个独立目录（${preview}）`,
      );
    }
    if (hasMigration) {
      parts.push(isEn ? "includes database/schema migration" : "含数据库/表结构迁移");
    }
    if (hasFrontendBackendPair && codeTopLevelDirs.length < 2) {
      parts.push(isEn ? "spans frontend and backend refactor" : "跨前后端多模块改造");
    }
    rawReason = parts.join(isEn ? ", " : "、");
  } else if (isCopyOrConfigOrSingleFile) {
    recommendation = "solo";
    const fileNote =
      concreteFiles.length === 1
        ? isEn
          ? ` (${concreteFiles[0]})`
          : `（${concreteFiles[0]}）`
        : "";
    rawReason = isEn
      ? `pure copy/config or single-file edit${fileNote}`
      : `纯文案/配置或单文件小改${fileNote}`;
  } else {
    recommendation = "solo+verify";
    if (topLevelDirs.length >= 2 || hasFrontendBackendPair) {
      const preview =
        topLevelDirs.length >= 2 ? topLevelDirs.slice(0, 4).join(isEn ? ", " : "、") : "";
      rawReason = isEn
        ? preview
          ? `small cross-layer change (${preview}); 1 author + verification avoids split coordination overhead`
          : "small cross-layer change; 1 author + verification avoids split coordination overhead"
        : preview
          ? `小范围跨层改动（${preview}），拆多作者协调成本高于收益，建议单作者+独立核验`
          : "小范围跨层改动，拆多作者协调成本高于收益，建议单作者+独立核验";
    } else if (topLevelDirs.length === 1) {
      rawReason = isEn
        ? `scoped to 1 top-level directory (${topLevelDirs[0]}) without migration`
        : `改动集中在单顶层目录（${topLevelDirs[0]}）且无迁移`;
    } else {
      rawReason = isEn
        ? "localized or uncertain scope signals; defaulting safely to author + verification"
        : "范围信号局部或尚不明确，按稳妥默认采用编码+独立核验";
    }
  }

  const rigorEval = computeRigor({
    files: mentionedPaths,
    text: combinedText,
    ...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {}),
    ...(input.rigor ? { config: input.rigor } : {}),
  });
  const predictedLevel = input.predictedRigor?.level;
  const predictedReasons = (
    input.predictedRigor?.reasons ??
    input.predictedRigor?.triggers ??
    []
  )
    .map((r) => r.trim())
    .filter(Boolean);
  const effectiveRigorLevel: TeamRigorLevel = predictedLevel
    ? maxRigorLevel(rigorEval.level, predictedLevel)
    : rigorEval.level;
  const mergedRigorTriggers = Array.from(
    new Set([
      ...rigorEval.triggers,
      ...(predictedLevel === "strict" ? predictedReasons : []),
    ]),
  );
  const escalationReason =
    mergedRigorTriggers.length > 0
      ? mergedRigorTriggers.join("；")
      : effectiveRigorLevel === "strict"
        ? isEn
          ? "opening rigor prediction is strict"
          : "开工严谨度预判为严格（strict）"
        : undefined;
  if (escalationReason !== undefined) {
    if (recommendation === "solo") recommendation = "solo+verify";
    if (rigorEval.triggers.length > 0) {
      rawReason = isEn
        ? `${rawReason}; matched team.rigor.strict (${escalationReason})`
        : `${rawReason}；命中 team.rigor.strict（${escalationReason}）`;
    } else {
      rawReason = isEn
        ? `${rawReason}; opening rigor prediction strict (${escalationReason})`
        : `${rawReason}；开工严谨度预判为 strict（${escalationReason}）`;
    }
  }

  const reason = sanitizeSingleLine(rawReason).replace(/[。.]+$/, "");

  const isDelegateIntent =
    /(?:调研|核实|查证|只读检查|investigate|research|verify whether)/i.test(combinedText) &&
    mentionedPaths.length <= 1;
  const isMilestoneIntent =
    /(?:里程碑|分阶段|多阶段|milestone|phased migration)/i.test(combinedText) &&
    (hasMigration || topLevelDirs.length >= 2);

  let shape: TeamShape;
  if (input.explicitShape) {
    shape = input.explicitShape;
  } else if (isMilestoneIntent) {
    shape = "milestone";
  } else if (recommendation === "slices") {
    shape = "swarm";
  } else if (recommendation === "solo+verify") {
    shape = "boost";
  } else if (effectiveRigorLevel === "strict") {
    shape = "boost";
  } else if (isDelegateIntent) {
    shape = "delegate";
  } else {
    shape = "solo";
  }

  let slices = 0;
  let authors = 0;
  let verifiers = 0;
  if (shape === "swarm" || shape === "milestone") {
    slices = Math.min(5, Math.max(2, topLevelDirs.length || 2));
    authors = slices;
    verifiers = Math.ceil(authors / 4);
  } else if (shape === "boost") {
    slices = 1;
    authors = 1;
    verifiers = 1;
  } else if (shape === "delegate") {
    slices = 1;
    authors = 1;
    verifiers = 0;
  }

  const rigorPreview = {
    level: effectiveRigorLevel,
    triggers: mergedRigorTriggers,
  } as const;

  const staffingText =
    shape === "solo"
      ? isEn
        ? "lead solo"
        : "主控独做"
      : shape === "delegate"
        ? isEn
          ? "1 delegated worker"
          : "1 名单任务/只读队员"
        : isEn
          ? `${authors} author(s) + ${verifiers} verifier(s)`
          : `${authors} 作者 + ${verifiers} 核验员`;

  const rawHintLine = isEn
    ? `Sizing suggestion: shape \`${shape}\` (${staffingText}; rigor preview: ${rigorPreview.level}; reason: ${reason}. If deviating from suggested shape, state \`deviationReason\` in \`team://plan\`).`
    : `编制建议：形态 \`${shape}\`（${staffingText}；严谨度预判：${rigorPreview.level}；依据：${reason}。若偏离建议形态，请在 \`team://plan\` 填写 \`deviationReason\`）。`;

  const hintLine = sanitizeSingleLine(rawHintLine);
  const validIssueNum =
    typeof input.issueNumber === "number" &&
    Number.isInteger(input.issueNumber) &&
    input.issueNumber > 0
      ? input.issueNumber
      : undefined;

  return {
    recommendation,
    shape,
    slices,
    authors,
    verifiers,
    rationale: reason,
    rigorPreview,
    reason,
    hintLine,
    signals: {
      ...(validIssueNum !== undefined ? { issueNumber: validIssueNum } : {}),
      labels,
      topLevelDirs,
      repoTopLevelDirs,
      mentionedPaths,
      hasMigration,
      hasFrontendBackendPair,
      isCopyOrConfigOrSingleFile,
      ...(escalationReason !== undefined ? { escalationReason } : {}),
    },
  };
}
