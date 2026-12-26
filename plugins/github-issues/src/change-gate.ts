import type { ChangeVerdict } from "@mira/ui-api";

export const CHANGE_GATE_COMMENT_MARKER = "<!-- mira-change-gate:v1 -->";

const FINDING_LABELS: Record<string, string> = {
  "rule:blockedPaths": "敏感路径",
  "rule:sqlScan": "破坏性 SQL",
  "rule:blockedLabels": "阻断标签",
};

function findingLabel(source: string): string {
  const known = FINDING_LABELS[source];
  if (known) return known;
  if (source.startsWith("check:")) return `扩展检查 \`${source.slice(6)}\``;
  return `\`${source}\``;
}

/** Matched high-risk rules, one sentence each (shared by approval cards, notifications, and guard hints). */
export function describeFailedFindings(verdict: ChangeVerdict): string[] {
  return verdict.findings
    .filter((f) => !f.passed)
    .map((f) => `${findingLabel(f.source).replace(/`/g, "")}：${f.reason}`);
}

/** One-line verdict: shared by PR comment headings and notification titles so both use the same wording. */
function verdictHeadline(verdict: ChangeVerdict): string {
  return verdict.allowed ? "未命中高风险规则，可直接合并" : "命中高风险规则，需你在 Mira 中批准合并";
}

function findingTable(items: ChangeVerdict["findings"]): string[] {
  return [
    "",
    "| | 检查项 | 说明 |",
    "|:-:|---|---|",
    ...items.map(
      (f) =>
        `| ${f.passed ? "✅" : "❌"} | ${findingLabel(f.source)} | ${f.reason.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>")} |`,
    ),
  ];
}

export function formatGithubChangeVerdictComment(verdict: ChangeVerdict, prNumber: number): string {
  const failed = verdict.findings.filter((f) => !f.passed);
  const passed = verdict.findings.filter((f) => f.passed);
  const lines: string[] = [
    CHANGE_GATE_COMMENT_MARKER,
    `### ${verdict.allowed ? "✅" : "⛔"} 改动闸门：${verdictHeadline(verdict)}`,
    "",
    `PR #${prNumber} · 提交 \`${verdict.revision.slice(0, 8)}\``,
  ];
  if (failed.length > 0) {
    lines.push("", `**命中的高风险规则（${failed.length} 项）**`, ...findingTable(failed));
  }
  if (passed.length > 0) {
    lines.push(
      "",
      `<details><summary>已通过 ${passed.length} 项检查</summary>`,
      ...findingTable(passed),
      "",
      "</details>",
    );
  }
  if (verdict.allowed) {
    lines.push("", "> 结论只对当前提交有效，推送新提交后会重新评估。");
  } else {
    lines.push(
      "",
      "> 已停在 PR。会话运行下面的命令后，Mira 会在会话里插入批准卡片，由你本人点「批准合并」后按当前提交合并（多个 PR 可一次传入）。在聊天里说「可以合并」不算数。",
      "",
      "```bash",
      `mira github merge-gate request ${prNumber}`,
      "```",
    );
  }
  return lines.join("\n");
}

/** PR comment: the user clicked "Approve merge" on the Mira approval card and the commit referenced on the card has been merged. */
export function formatGithubApprovedMergeComment(
  verdict: ChangeVerdict,
  prNumber: number,
  options: {
    readonly mergeMethod: string;
    readonly mergedSha?: string;
    readonly branchName?: string;
    readonly branchDeleted?: boolean;
  },
): string {
  const meta = [
    `PR #${prNumber}`,
    `已批准提交 \`${verdict.revision.slice(0, 8)}\``,
    `合并方式 \`${options.mergeMethod}\``,
  ];
  if (options.mergedSha) meta.push(`合并提交 \`${options.mergedSha.slice(0, 8)}\``);
  if (options.branchName) {
    meta.push(
      options.branchDeleted ? `分支 \`${options.branchName}\` 已删除` : `分支 \`${options.branchName}\``,
    );
  }
  const lines: string[] = [
    CHANGE_GATE_COMMENT_MARKER,
    "### ✅ 改动闸门：用户在 Mira 中批准合并",
    "",
    meta.join(" · "),
  ];
  const failed = verdict.findings.filter((f) => !f.passed);
  if (failed.length > 0) {
    lines.push(
      "",
      `<details><summary>批准时命中的高风险规则（${failed.length} 项）</summary>`,
      ...findingTable(failed),
      "",
      "</details>",
    );
  }
  lines.push("", "> 用户在 Mira 会话的批准卡片上点了「批准合并」，已按卡片上的提交完成合并。");
  return lines.join("\n");
}

export interface ChangeGateNotice {
  readonly title: string;
  readonly message: string;
  readonly tone: "warning" | "brand";
  readonly channelText: string;
}

/** Stay quiet when no high-risk rules matched (the PR will merge directly); notify when matched to remind the user to handle the approval card in the session. */
export function buildChangeGateNotice(
  verdict: ChangeVerdict,
  prNumber: number,
  prUrl: string,
): ChangeGateNotice | undefined {
  if (verdict.allowed) return undefined;
  const headline = verdictHeadline(verdict);
  const reasons = describeFailedFindings(verdict).slice(0, 3);
  const reasonText = reasons.length > 0 ? `${reasons.join("；")}。` : "";
  return {
    title: `PR #${prNumber} ${headline}`,
    message: `${reasonText}会话发起合并请求后会出现批准卡片，你点「批准合并」才会合并，点「不合」则停在 PR。`,
    tone: "warning",
    channelText: [
      `[GitHub] PR #${prNumber} ${headline}`,
      ...(reasons.length > 0 ? [`命中规则：${reasons.join("；")}`] : []),
      "请在 Mira 应用的会话里处理批准卡片",
      `PR：${prUrl}`,
    ].join("\n"),
  };
}

const FLYWAY_RE = /^V(\d+(?:[._]\d+)*)__.+\.sql$/i;
const NUMERIC_PREFIX_RE = /^(\d+)_.+\.sql$/i;

type MigrationScheme = "flyway" | "numeric";

interface MigrationVersion {
  readonly scheme: MigrationScheme;
  readonly parts: readonly number[];
  readonly label: string;
}

/** Parses versioned migration file names (`V1.2.3__x.sql`, `001_x.sql`). */
export function parseMigrationVersion(fileName: string): MigrationVersion | undefined {
  const base = fileName.slice(fileName.lastIndexOf("/") + 1);
  const flyway = FLYWAY_RE.exec(base);
  if (flyway) {
    return {
      scheme: "flyway",
      parts: flyway[1]!.split(/[._]/).map(Number),
      label: `V${flyway[1]}`,
    };
  }
  const numeric = NUMERIC_PREFIX_RE.exec(base);
  if (numeric) {
    return { scheme: "numeric", parts: [Number(numeric[1])], label: numeric[1]! };
  }
  return undefined;
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export interface MigrationOrderViolation {
  readonly path: string;
  readonly version: string;
  readonly baseMax: string;
}

/**
 * Added migrations must sort after every migration already on the base branch
 * (same scheme); otherwise strictly ordered runners skip them in production.
 */
export function findMigrationOrderViolations(
  addedPaths: readonly string[],
  baseFileNames: readonly string[],
): MigrationOrderViolation[] {
  const maxByScheme = new Map<MigrationScheme, MigrationVersion>();
  for (const name of baseFileNames) {
    const v = parseMigrationVersion(name);
    if (!v) continue;
    const cur = maxByScheme.get(v.scheme);
    if (!cur || compareVersions(v.parts, cur.parts) > 0) maxByScheme.set(v.scheme, v);
  }
  const violations: MigrationOrderViolation[] = [];
  for (const p of addedPaths) {
    const v = parseMigrationVersion(p);
    const max = v && maxByScheme.get(v.scheme);
    if (v && max && compareVersions(v.parts, max.parts) <= 0) {
      violations.push({ path: p, version: v.label, baseMax: max.label });
    }
  }
  return violations;
}

const VERSION_DIR_RE = /^v?\d+(?:[._]\d+)*$/i;

/** Nearest ancestor directory that is not itself a version folder (`v0.18.4`). */
export function migrationRootOf(filePath: string): string {
  const parts = filePath.split("/").slice(0, -1);
  while (parts.length > 0 && VERSION_DIR_RE.test(parts[parts.length - 1]!)) parts.pop();
  return parts.join("/");
}

/**
 * Violations for the migrations a change adds, compared per migration root
 * against the base branch's full file list.
 */
export function checkMigrationOrder(
  changedPaths: readonly string[],
  baseTreePaths: readonly string[],
): MigrationOrderViolation[] {
  const baseSet = new Set(baseTreePaths);
  const added = changedPaths.filter((p) => parseMigrationVersion(p) && !baseSet.has(p));
  if (added.length === 0) return [];
  const byRoot = new Map<string, string[]>();
  for (const p of added) {
    const root = migrationRootOf(p);
    const list = byRoot.get(root);
    if (list) list.push(p);
    else byRoot.set(root, [p]);
  }
  const violations: MigrationOrderViolation[] = [];
  for (const [root, paths] of byRoot) {
    const prefix = root ? `${root}/` : "";
    const baseInRoot = baseTreePaths.filter(
      (b) => b.startsWith(prefix) && migrationRootOf(b) === root,
    );
    violations.push(...findMigrationOrderViolations(paths, baseInRoot));
  }
  return violations;
}
