import type { UiLanguage } from "@mira/ui-api";
import { z } from "zod";
import { defaultTranslate, type PluginTranslator } from "./i18n.ts";

export const CLAIM_MODES = ["local", "remote", "off"] as const;
export type ClaimMode = (typeof CLAIM_MODES)[number];

export const START_CLAIM_POLICIES = [
  "adaptive",
  "check-only",
  "auto",
  "off",
] as const;
export type StartClaimPolicy = (typeof START_CLAIM_POLICIES)[number];

export const LIFECYCLE_STAGES = [
  "ready",
  "in_progress",
  "review",
  "blocked",
] as const;
export type IssueLifecycleStage = (typeof LIFECYCLE_STAGES)[number];

/**
 * `auto` (default) = PR, then merge only when hard rules, the
 * independent judge, and the user's merge habit in this repo all pass;
 * `pr` = open the PR and stop.
 */
export const DELIVERY_TARGETS = ["auto", "pr"] as const;
export type DeliveryTarget = (typeof DELIVERY_TARGETS)[number];

/** Accepts the current values plus legacy targets (merge* → auto, others → pr). */
export function parseDeliveryTarget(raw: unknown): DeliveryTarget | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase().replace(/-/g, "_");
  if (!normalized) return undefined;
  if (normalized === "auto" || normalized === "merge" || normalized === "merge_if_safe") {
    return "auto";
  }
  if (
    normalized === "pr" ||
    normalized === "follow" ||
    normalized === "implement" ||
    normalized === "local" ||
    normalized === "draft_pr"
  ) {
    return "pr";
  }
  return undefined;
}

/** Zod field that migrates stored legacy targets instead of rejecting them. */
export const deliveryTargetFieldSchema = z.preprocess(
  (raw) => parseDeliveryTarget(raw) ?? raw,
  z.enum(DELIVERY_TARGETS),
);

export function formatDeliveryTargetLabel(
  target: DeliveryTarget,
  t: PluginTranslator = defaultTranslate,
): string {
  return target === "pr"
    ? t("policy.deliveryTarget.pr")
    : t("policy.deliveryTarget.auto");
}

export function formatDeliveryTargetBadge(
  target: DeliveryTarget,
  t: PluginTranslator = defaultTranslate,
): string | undefined {
  return target === "pr" ? t("policy.deliveryTarget.badgePr") : undefined;
}

const DELIVERY_TARGET_INSTRUCTIONS: Readonly<
  Record<UiLanguage, Readonly<Record<DeliveryTarget, string>>>
> = {
  en: {
    pr: "[Delivery target (overrides the default workflow)] This task stops at the PR stage: never merge the PR (`gh pr merge`) or push directly to the main branch; leave it for human review and merge. **Stopping at the PR never waives rigor verification, and verification must not be passed on to human reviewers**: before reporting PR delivery or marking `done` via `report_outcome`, check the rigor readiness of the actual changes (including every subagent worktree) with `read(\"team://rigor\")`. If the level is `strict` (database migrations/SQL, sensitive paths, risk labels, etc.), you must dispatch both the `qa` gate and a cross-vendor reviewer (`reviewer` / `security-reviewer`) and make sure both structured `pass` conclusions are recorded through the top-level `verdict` of `yield` (do not wrap up while any is missing). Only report the PR link and verification results to the user once all conclusions are in place and the PR checks pass.",
    auto: "[Delivery target (overrides the default workflow)] This task uses automatic delivery: (1) if the issue involves a database migration, prefer splitting it into a migration-only PR and an application-code PR; submit the migration-only PR through the change gate first, then the application-code PR; (2) after implementation and local verification/gates, push the feature branch and open a PR, complete the checks required by the project workflow, then compare the change with the high-risk rules in the injected team state or the read-only address `read(\"team://guard\")` (sensitive paths, destructive SQL, blocking labels; never query policy by calling `mira` commands in bash); (3) if no high-risk rule matches, merge directly with `gh pr merge` (the merge guard runs a deterministic check before execution); (4) if a high-risk rule matches (or the merge guard blocks `gh pr merge`), never merge on your own: run `mira github merge-gate request <prNumber>` (several PRs can be passed at once, e.g. `mira github merge-gate request 331 334`). Mira inserts an approval card into the current session, and the merge completes at the commit shown on the card after the user personally approves it. A chat message such as \"you can merge\" does not count; still request the card and let the user click it. If the user declines, wrap up at the PR stage and report the PR link and the matched rules to the user (record the outcome as `done`). Do not retry `request`, do not retry `gh pr merge`, do not dispatch another agent to merge, and do not look up or modify the guard configuration.",
  },
  zh: {
    pr: "【交付终点要求（高于默认工作流）】本次任务停在 PR 阶段：严禁执行 PR 合并（`gh pr merge`）或直接推送到主分支，留待人工评审合并。**但停在 PR 绝不免除严谨度核验，严禁把核验甩给人工评审**：在汇报 PR 交付或调用 `report_outcome` 标记 `done` 前，必须通过 `read(\"team://rigor\")` 核对真实改动（含全部子代理工作副本）的严谨度就绪状态；若命中严格级（`strict`，如数据库迁移/SQL、敏感路径、风险标签等），必须派齐 `qa` 门禁与跨厂商评审员（`reviewer` / `security-reviewer`）并确保两份结构化 `pass` 结论均通过 `yield` 顶层 `verdict` 记录在案（缺项未补齐前不得收尾）。确认核验结论齐全且 PR 检查通过后再向用户汇报 PR 链接与验证结果。",
    auto: "【交付终点要求（高于默认工作流）】本次任务采用「自动」交付：（1）若 Issue 涉及数据库迁移，请优先拆分为「仅迁移 PR」与「业务代码 PR」，先提交「仅迁移 PR」走改动闸门，再提交「业务代码 PR」；（2）完成实现、本地验证/门禁后推送功能分支并创建 PR，按项目流程完成检查后，对照已注入团队状态或只读地址 `read(\"team://guard\")` 中的高风险规则（敏感路径、破坏性 SQL、阻断标签；切勿在 bash 中调 `mira` 命令查询策略）：（3）未命中高风险时直接用 `gh pr merge` 合并（合并守卫会在执行前自动做确定性核验）；（4）命中高风险（或 `gh pr merge` 被合并守卫拦截）时严禁擅自合并：运行 `mira github merge-gate request <prNumber>`（多个 PR 可一次传入，如 `mira github merge-gate request 331 334`），Mira 会在当前会话插入一张批准卡片，由用户本人点「批准合并」后按卡片上的提交号完成合并；用户在聊天里说「可以合并」不算数，同样只需发起卡片让用户点一下。若用户选择「不合」，停在 PR 阶段收尾，向用户汇报 PR 链接与命中的规则（结果记为 `done`），不要重试 `request`、不要重试 `gh pr merge`、不要派其它代理代为合并、不要查找或修改守卫配置。",
  },
};

export function buildDeliveryTargetPromptInstruction(
  target: DeliveryTarget,
  language: UiLanguage = "zh",
): string {
  return DELIVERY_TARGET_INSTRUCTIONS[language][target];
}

export const DEFAULT_CLAIM_MODE: ClaimMode = "remote";
export const DEFAULT_CLAIM_REF_PREFIX = "claims/issue-";
export const DEFAULT_CLAIM_LEASE_MINUTES = 60;

export const DEFAULT_BLOCKING_LABELS_CSV = [
  "blocked",
  "on-hold",
  "hold",
  "wontfix",
  "duplicate",
  "invalid",
  "draft",
  "needs-info",
  "waiting",
  "阻塞",
  "暂缓",
  "待确认",
  "待调研",
  "待人工验证",
  "草稿",
].join(",");

export const DEFAULT_STATUS_LABEL_MAP_CSV =
  "ready=状态:待开工,in_progress=状态:开发中,review=状态:待审查,blocked=状态:阻塞";

export const TRUSTED_AUTHOR_MODES = [
  "association",
  "association+extra",
  "none",
] as const;
export type TrustedAuthorMode = (typeof TRUSTED_AUTHOR_MODES)[number];

export const RELEASE_MODES = ["strict", "relaxed"] as const;
export type ReleaseMode = (typeof RELEASE_MODES)[number];

export const DEFAULT_REVIEW_LABEL_MAP_CSV =
  "pending=待确认,invalid=评审:无效,duplicate=评审:重复,harmful=评审:有害";

export interface ReviewLabelMap {
  readonly pending: string;
  readonly invalid: string;
  readonly duplicate: string;
  readonly harmful: string;
}

export const DEFAULT_REVIEW_LABELS: ReviewLabelMap = {
  pending: "待确认",
  invalid: "评审:无效",
  duplicate: "评审:重复",
  harmful: "评审:有害",
};

export function parseReviewLabelMap(raw?: string): ReviewLabelMap {
  const result = { ...DEFAULT_REVIEW_LABELS };
  if (!raw?.trim()) return result;
  for (const entry of raw.split(",")) {
    const idx = entry.indexOf("=");
    if (idx <= 0) continue;
    const keyRaw = entry.slice(0, idx).trim().toLowerCase();
    const val = entry.slice(idx + 1).trim();
    if (!val) continue;
    if (
      keyRaw === "pending" ||
      keyRaw === "invalid" ||
      keyRaw === "duplicate" ||
      keyRaw === "harmful"
    ) {
      result[keyRaw] = val;
    }
  }
  return result;
}

export function allConfiguredReviewLabels(map: ReviewLabelMap): string[] {
  return Array.from(
    new Set([map.pending, map.invalid, map.duplicate, map.harmful].filter(Boolean)),
  );
}

export interface StatusLabelMap {
  readonly ready?: string;
  readonly in_progress?: string;
  readonly review?: string;
  readonly blocked?: string;
}

export interface GithubIssueWorkflowPolicy {
  readonly claimMode: ClaimMode;
  readonly claimRefPrefix: string;
  readonly claimLeaseMinutes: number;
  readonly autoClaimOnStart: boolean;
  readonly startClaimPolicy: StartClaimPolicy;
  readonly maxActiveClaimsPerSession: number;
  readonly claimBudgetMinutes: number;
  readonly enforceClaimGuard: boolean;
  readonly checkBlockedDependencies: boolean;
  /** Skip issues that still have open native sub-issues (tracking parents). */
  readonly skipParentIssues: boolean;
  /** Heading text a trusted comment must have before an issue starts; empty turns the check off. */
  readonly requiredCommentHeading: string;
  /** Instructions for the read-only session that writes a missing required comment; empty for none. */
  readonly requiredCommentPrompt: string;
  readonly blockingLabels: readonly string[];
  readonly overlapBaseBranch: string;
  readonly syncStatusLabels: boolean;
  readonly statusLabels: StatusLabelMap;
  readonly deliveryTarget: DeliveryTarget;
  /** How trusted issue/comment authors are identified. */
  readonly trustedAuthors: TrustedAuthorMode;
  /** Extra GitHub logins trusted when `trustedAuthors === "association+extra"`. */
  readonly trustedAuthorExtras: readonly string[];
  /** Release gate mode for reviewed external issues. */
  readonly releaseMode: ReleaseMode;
  /** Label names used for external issue review outcomes. */
  readonly reviewLabels: ReviewLabelMap;
  /** Whether rejected external issues (invalid/duplicate/harmful) are auto-closed. */
  readonly reviewCloseOnReject: boolean;
}

export const repoPolicyOverrideSchema = z
  .object({
    claimMode: z.enum(CLAIM_MODES).optional(),
    claimRefPrefix: z.string().min(1).optional(),
    claimLeaseMinutes: z.number().int().min(5).max(1440).optional(),
    autoClaimOnStart: z.boolean().optional(),
    startClaimPolicy: z.enum(START_CLAIM_POLICIES).optional(),
    maxActiveClaimsPerSession: z.number().int().min(0).max(50).optional(),
    claimBudgetMinutes: z.number().int().min(0).max(10080).optional(),
    enforceClaimGuard: z.boolean().optional(),
    checkBlockedDependencies: z.boolean().optional(),
    skipParentIssues: z.boolean().optional(),
    requiredCommentHeading: z.string().optional(),
    requiredCommentPrompt: z.string().optional(),
    blockingLabels: z.string().optional(),
    overlapBaseBranch: z.string().optional(),
    syncStatusLabels: z.boolean().optional(),
    statusLabelMap: z.string().optional(),
    deliveryTarget: deliveryTargetFieldSchema.optional(),
    trustedAuthors: z.enum(TRUSTED_AUTHOR_MODES).optional(),
    trustedAuthorExtras: z.string().optional(),
    releaseMode: z.enum(RELEASE_MODES).optional(),
    reviewLabelMap: z.string().optional(),
    reviewCloseOnReject: z.boolean().optional(),
  })
  .strict();

export type RepoPolicyOverride = z.output<typeof repoPolicyOverrideSchema>;
export type RepoPolicyOverrideKey = keyof RepoPolicyOverride;

export const REPO_POLICY_KEYS: readonly RepoPolicyOverrideKey[] = [
  "claimMode",
  "claimRefPrefix",
  "claimLeaseMinutes",
  "autoClaimOnStart",
  "startClaimPolicy",
  "maxActiveClaimsPerSession",
  "claimBudgetMinutes",
  "enforceClaimGuard",
  "checkBlockedDependencies",
  "skipParentIssues",
  "requiredCommentHeading",
  "requiredCommentPrompt",
  "blockingLabels",
  "overlapBaseBranch",
  "syncStatusLabels",
  "statusLabelMap",
  "deliveryTarget",
  "trustedAuthors",
  "trustedAuthorExtras",
  "releaseMode",
  "reviewLabelMap",
  "reviewCloseOnReject",
];

export interface GlobalPolicySettingsInput {
  readonly claimMode: ClaimMode;
  readonly claimRefPrefix: string;
  readonly claimLeaseMinutes?: number;
  readonly autoClaimOnStart: boolean;
  readonly startClaimPolicy?: StartClaimPolicy;
  readonly maxActiveClaimsPerSession: number;
  readonly claimBudgetMinutes: number;
  readonly enforceClaimGuard: boolean;
  readonly checkBlockedDependencies: boolean;
  readonly skipParentIssues?: boolean;
  readonly requiredCommentHeading?: string;
  readonly requiredCommentPrompt?: string;
  readonly blockingLabels: string;
  readonly overlapBaseBranch: string;
  readonly syncStatusLabels: boolean;
  readonly statusLabelMap: string;
  readonly defaultDeliveryTarget?: DeliveryTarget;
  readonly trustedAuthors?: TrustedAuthorMode;
  readonly trustedAuthorExtras?: string;
  readonly releaseMode?: ReleaseMode;
  readonly reviewLabelMap?: string;
  readonly reviewCloseOnReject?: boolean;
}

export function normalizeClaimRefPrefix(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/^\/+/, "")
    .replace(/^refs\//, "");
  if (!trimmed) return DEFAULT_CLAIM_REF_PREFIX;
  return trimmed;
}

export function parseCsvLabels(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function parseStatusLabelMap(raw: string): StatusLabelMap {
  const result: {
    ready?: string;
    in_progress?: string;
    review?: string;
    blocked?: string;
  } = {};
  for (const entry of raw.split(",")) {
    const idx = entry.indexOf("=");
    if (idx <= 0) continue;
    const keyRaw = entry.slice(0, idx).trim().toLowerCase().replace(/-/g, "_");
    const val = entry.slice(idx + 1).trim();
    if (!val) continue;
    if (
      keyRaw === "ready" ||
      keyRaw === "in_progress" ||
      keyRaw === "review" ||
      keyRaw === "blocked"
    ) {
      result[keyRaw] = val;
    }
  }
  return result;
}

export function allConfiguredStatusLabels(map: StatusLabelMap): string[] {
  const set = new Set<string>();
  for (const key of LIFECYCLE_STAGES) {
    const val = map[key]?.trim();
    if (val) set.add(val);
  }
  return [...set];
}

export function findMatchingBlockingLabel(
  issueLabels: readonly string[],
  blockingPatterns: readonly string[],
): string | undefined {
  const normalizedPatterns = blockingPatterns
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (normalizedPatterns.length === 0) return undefined;

  return issueLabels.find((label) => {
    const low = label.trim().toLowerCase();
    return normalizedPatterns.some((pat) => low === pat || low.includes(pat));
  });
}

export function synthesizeWorkflowPolicy(
  globalCfg: GlobalPolicySettingsInput,
  repoOverride?: RepoPolicyOverride,
): {
  readonly policy: GithubIssueWorkflowPolicy;
  readonly overriddenKeys: readonly RepoPolicyOverrideKey[];
} {
  const ov = repoOverride ?? {};
  const overriddenKeys = REPO_POLICY_KEYS.filter(
    (k) => ov[k] !== undefined,
  );

  const claimMode = ov.claimMode ?? globalCfg.claimMode;
  const claimRefPrefix = normalizeClaimRefPrefix(
    ov.claimRefPrefix ?? globalCfg.claimRefPrefix,
  );
  const claimLeaseMinutes = Math.max(
    5,
    Math.min(
      1440,
      ov.claimLeaseMinutes ??
        globalCfg.claimLeaseMinutes ??
        DEFAULT_CLAIM_LEASE_MINUTES,
    ),
  );
  const autoClaimOnStart = ov.autoClaimOnStart ?? globalCfg.autoClaimOnStart;
  const rawStartPolicy =
    ov.startClaimPolicy ?? globalCfg.startClaimPolicy ?? "adaptive";
  const startClaimPolicy: StartClaimPolicy =
    ov.startClaimPolicy !== undefined
      ? ov.startClaimPolicy
      : autoClaimOnStart === false
        ? "off"
        : rawStartPolicy;
  const maxActiveClaimsPerSession =
    ov.maxActiveClaimsPerSession ?? globalCfg.maxActiveClaimsPerSession;
  const claimBudgetMinutes =
    ov.claimBudgetMinutes ?? globalCfg.claimBudgetMinutes;
  const enforceClaimGuard =
    ov.enforceClaimGuard ?? globalCfg.enforceClaimGuard;
  const checkBlockedDependencies =
    ov.checkBlockedDependencies ?? globalCfg.checkBlockedDependencies;
  const skipParentIssues =
    ov.skipParentIssues ?? globalCfg.skipParentIssues ?? true;
  const requiredCommentHeading = (
    ov.requiredCommentHeading ?? globalCfg.requiredCommentHeading ?? ""
  ).trim();
  const requiredCommentPrompt = (
    ov.requiredCommentPrompt ?? globalCfg.requiredCommentPrompt ?? ""
  ).trim();
  const blockingLabelsRaw = ov.blockingLabels ?? globalCfg.blockingLabels;
  const overlapBaseBranch = (
    ov.overlapBaseBranch ?? globalCfg.overlapBaseBranch
  ).trim();
  const syncStatusLabels = ov.syncStatusLabels ?? globalCfg.syncStatusLabels;
  const statusLabelMapRaw = ov.statusLabelMap ?? globalCfg.statusLabelMap;
  const deliveryTarget: DeliveryTarget =
    ov.deliveryTarget ?? globalCfg.defaultDeliveryTarget ?? "auto";
  const trustedAuthors: TrustedAuthorMode =
    ov.trustedAuthors ?? globalCfg.trustedAuthors ?? "association";
  const trustedAuthorExtras = parseCsvLabels(
    ov.trustedAuthorExtras ?? globalCfg.trustedAuthorExtras ?? "",
  ).map((login) => login.replace(/^@/, "").toLowerCase());
  const releaseMode: ReleaseMode =
    ov.releaseMode ?? globalCfg.releaseMode ?? "strict";
  const reviewLabels = parseReviewLabelMap(
    ov.reviewLabelMap ?? globalCfg.reviewLabelMap ?? DEFAULT_REVIEW_LABEL_MAP_CSV,
  );
  const reviewCloseOnReject =
    ov.reviewCloseOnReject ?? globalCfg.reviewCloseOnReject ?? false;

  return {
    policy: {
      claimMode,
      claimRefPrefix,
      claimLeaseMinutes,
      autoClaimOnStart,
      startClaimPolicy,
      maxActiveClaimsPerSession,
      claimBudgetMinutes,
      enforceClaimGuard,
      checkBlockedDependencies,
      skipParentIssues,
      requiredCommentHeading,
      requiredCommentPrompt,
      blockingLabels: parseCsvLabels(blockingLabelsRaw),
      overlapBaseBranch,
      syncStatusLabels,
      statusLabels: parseStatusLabelMap(statusLabelMapRaw),
      deliveryTarget,
      trustedAuthors,
      trustedAuthorExtras,
      releaseMode,
      reviewLabels,
      reviewCloseOnReject,
    },
    overriddenKeys,
  };
}
