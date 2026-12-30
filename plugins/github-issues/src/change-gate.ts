import type { ChangeVerdict } from "@mira/ui-api";
import { defaultTranslate, type PluginTranslator } from "./i18n.ts";

export const CHANGE_GATE_COMMENT_MARKER = "<!-- mira-change-gate:v1 -->";

const FINDING_LABEL_KEYS: Record<string, string> = {
  "rule:blockedPaths": "changeGate.label.blockedPaths",
  "rule:sqlScan": "changeGate.label.sqlScan",
  "rule:blockedLabels": "changeGate.label.blockedLabels",
};

function findingLabel(source: string, t: PluginTranslator): string {
  const knownKey = FINDING_LABEL_KEYS[source];
  if (knownKey) return t(knownKey);
  if (source.startsWith("check:")) {
    return t("changeGate.label.extensionCheck", { name: source.slice(6) });
  }
  return `\`${source}\``;
}

/** Matched high-risk rules, one sentence each (shared by approval cards, notifications, and guard hints). */
export function describeFailedFindings(
  verdict: ChangeVerdict,
  t: PluginTranslator = defaultTranslate,
): string[] {
  return verdict.findings
    .filter((f) => !f.passed)
    .map((f) =>
      t("changeGate.findingLine", {
        label: findingLabel(f.source, t).replace(/`/g, ""),
        reason: f.reason,
      }),
    );
}

/** One-line verdict: shared by PR comment headings and notification titles so both use the same wording. */
function verdictHeadline(verdict: ChangeVerdict, t: PluginTranslator): string {
  return verdict.allowed
    ? t("changeGate.headline.allowed")
    : t("changeGate.headline.blocked");
}

function findingTable(items: ChangeVerdict["findings"], t: PluginTranslator): string[] {
  return [
    "",
    t("changeGate.tableHeader"),
    "|:-:|---|---|",
    ...items.map(
      (f) =>
        `| ${f.passed ? "✅" : "❌"} | ${findingLabel(f.source, t)} | ${f.reason.replace(/[\\|]/g, "\\$&").replace(/\r?\n/g, "<br>")} |`,
    ),
  ];
}

export function formatGithubChangeVerdictComment(
  verdict: ChangeVerdict,
  prNumber: number,
  t: PluginTranslator = defaultTranslate,
): string {
  const failed = verdict.findings.filter((f) => !f.passed);
  const passed = verdict.findings.filter((f) => f.passed);
  const lines: string[] = [
    CHANGE_GATE_COMMENT_MARKER,
    t("changeGate.comment.title", {
      icon: verdict.allowed ? "✅" : "⛔",
      headline: verdictHeadline(verdict, t),
    }),
    "",
    t("changeGate.comment.meta", { prNumber, sha: verdict.revision.slice(0, 8) }),
  ];
  if (failed.length > 0) {
    lines.push(
      "",
      t("changeGate.comment.failedHeading", { count: failed.length }),
      ...findingTable(failed, t),
    );
  }
  if (passed.length > 0) {
    lines.push(
      "",
      t("changeGate.comment.passedSummary", { count: passed.length }),
      ...findingTable(passed, t),
      "",
      "</details>",
    );
  }
  if (verdict.allowed) {
    lines.push("", t("changeGate.comment.allowedNote"));
  } else {
    lines.push(
      "",
      t("changeGate.comment.blockedNote"),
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
  t: PluginTranslator = defaultTranslate,
): string {
  const meta = [
    t("changeGate.approved.metaPr", { prNumber }),
    t("changeGate.approved.metaApprovedSha", { sha: verdict.revision.slice(0, 8) }),
    t("changeGate.approved.metaMethod", { method: options.mergeMethod }),
  ];
  if (options.mergedSha) {
    meta.push(t("changeGate.approved.metaMergedSha", { sha: options.mergedSha.slice(0, 8) }));
  }
  if (options.branchName) {
    meta.push(
      options.branchDeleted
        ? t("changeGate.approved.metaBranchDeleted", { branch: options.branchName })
        : t("changeGate.approved.metaBranch", { branch: options.branchName }),
    );
  }
  const lines: string[] = [
    CHANGE_GATE_COMMENT_MARKER,
    t("changeGate.approved.title"),
    "",
    meta.join(" · "),
  ];
  const failed = verdict.findings.filter((f) => !f.passed);
  if (failed.length > 0) {
    lines.push(
      "",
      t("changeGate.approved.failedSummary", { count: failed.length }),
      ...findingTable(failed, t),
      "",
      "</details>",
    );
  }
  lines.push("", t("changeGate.approved.note"));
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
  t: PluginTranslator = defaultTranslate,
): ChangeGateNotice | undefined {
  if (verdict.allowed) return undefined;
  const headline = verdictHeadline(verdict, t);
  const reasons = describeFailedFindings(verdict, t).slice(0, 3);
  const joinedReasons = reasons.join(t("common.semicolon"));
  const reasonText =
    reasons.length > 0
      ? t("changeGate.notice.reasonSentence", { reasons: joinedReasons })
      : "";
  return {
    title: t("changeGate.notice.title", { prNumber, headline }),
    message: t("changeGate.notice.message", { reasonText }),
    tone: "warning",
    channelText: [
      t("changeGate.notice.channelTitle", { prNumber, headline }),
      ...(reasons.length > 0
        ? [t("changeGate.notice.channelRules", { reasons: joinedReasons })]
        : []),
      t("changeGate.notice.channelHint"),
      t("changeGate.notice.channelPr", { url: prUrl }),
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
