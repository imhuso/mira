#!/usr/bin/env bun
/**
 * Read-only analysis of merged PRs in a GitHub repository over the last N days.
 * Computes file-count, line-count, and path distributions, flags reverted PRs
 * or PRs followed quickly by fix/revert PRs, and outputs recommended
 * ChangeGatePolicy thresholds (`maxFiles`, `maxLines`, `blockedPaths`).
 *
 * Usage:
 *   bun scripts/analyze-prs.ts <owner/repo> [days]
 */

import { execFileSync } from "node:child_process";

interface GhPrNode {
  readonly number: number;
  readonly title: string;
  readonly mergedAt: string;
  readonly changedFiles: number;
  readonly additions: number;
  readonly deletions: number;
  readonly files?: ReadonlyArray<{ readonly path: string }>;
  readonly labels?: ReadonlyArray<{ readonly name: string }>;
}

const rawRepo = process.argv[2]?.trim();
if (!rawRepo || !/^[^/\s]+\/[^/\s]+$/.test(rawRepo)) {
  console.error("Usage: bun scripts/analyze-prs.ts <owner/repo> [days]");
  process.exit(1);
}
const repo: string = rawRepo;
const days = Number.parseInt(process.argv[3] || "90", 10) || 90;
const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

function topDirOf(filePath: string): string {
  const parts = filePath.split("/");
  if (parts.length === 1) return parts[0]!;
  return `${parts[0]}/${parts[1]}`;
}

function main() {
  const raw = execFileSync(
    "gh",
    [
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "merged",
      "--limit",
      "300",
      "--json",
      "number,title,mergedAt,changedFiles,additions,deletions,files,labels",
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );

  const all = JSON.parse(raw) as GhPrNode[];
  const recent = all
    .filter((pr) => pr.mergedAt && Date.parse(pr.mergedAt) >= cutoffMs)
    .sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));

  const fileCounts = recent.map((p) => p.changedFiles).sort((a, b) => a - b);
  const lineCounts = recent
    .map((p) => p.additions + p.deletions)
    .sort((a, b) => a - b);

  const pathFreq = new Map<string, number>();
  for (const pr of recent) {
    for (const f of pr.files ?? []) {
      const dir = topDirOf(f.path);
      pathFreq.set(dir, (pathFreq.get(dir) ?? 0) + 1);
    }
  }

  // Flag revert PRs and PRs followed within 48h by a fix/revert touching overlapping files
  const revertPrs: GhPrNode[] = [];
  const riskyOriginPrs: Array<{
    readonly pr: GhPrNode;
    readonly followup: GhPrNode;
    readonly reason: string;
  }> = [];

  for (let i = 0; i < recent.length; i++) {
    const pr = recent[i]!;
    if (/\brevert\b|回滚/i.test(pr.title)) {
      revertPrs.push(pr);
    }
    const prFiles = new Set((pr.files ?? []).map((f) => f.path));
    const prMerged = Date.parse(pr.mergedAt);
    for (let j = i + 1; j < recent.length; j++) {
      const next = recent[j]!;
      const deltaHrs = (Date.parse(next.mergedAt) - prMerged) / 3_600_000;
      if (deltaHrs > 48) break;
      const isFixOrRevert = /\b(revert|hotfix|fix)\b|回滚|修复/i.test(next.title);
      if (!isFixOrRevert) continue;
      const overlap = (next.files ?? []).filter((f) => prFiles.has(f.path));
      if (overlap.length > 0) {
        riskyOriginPrs.push({
          pr,
          followup: next,
          reason: `followed within ${deltaHrs.toFixed(1)}h by #${next.number} (${next.title}) touching ${overlap.map((o) => o.path).slice(0, 3).join(", ")}`,
        });
        break;
      }
    }
  }

  const topPaths = [...pathFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);

  const report = {
    repo,
    windowDays: days,
    totalMergedInWindow: recent.length,
    changedFiles: {
      p25: percentile(fileCounts, 25),
      p50: percentile(fileCounts, 50),
      p75: percentile(fileCounts, 75),
      p90: percentile(fileCounts, 90),
      max: fileCounts[fileCounts.length - 1] ?? 0,
      lte3Pct:
        recent.length > 0
          ? Number(
              (
                (recent.filter((p) => p.changedFiles <= 3).length /
                  recent.length) *
                100
              ).toFixed(1),
            )
          : 0,
      lte5Pct:
        recent.length > 0
          ? Number(
              (
                (recent.filter((p) => p.changedFiles <= 5).length /
                  recent.length) *
                100
              ).toFixed(1),
            )
          : 0,
    },
    totalLines: {
      p25: percentile(lineCounts, 25),
      p50: percentile(lineCounts, 50),
      p75: percentile(lineCounts, 75),
      p90: percentile(lineCounts, 90),
      max: lineCounts[lineCounts.length - 1] ?? 0,
      lte100Pct:
        recent.length > 0
          ? Number(
              (
                (recent.filter((p) => p.additions + p.deletions <= 100).length /
                  recent.length) *
                100
              ).toFixed(1),
            )
          : 0,
      lte150Pct:
        recent.length > 0
          ? Number(
              (
                (recent.filter((p) => p.additions + p.deletions <= 150).length /
                  recent.length) *
                100
              ).toFixed(1),
            )
          : 0,
    },
    topPathPrefixes: topPaths.map(([prefix, count]) => ({ prefix, count })),
    revertPrCount: revertPrs.length,
    revertPrs: revertPrs.slice(0, 10).map((p) => ({
      number: p.number,
      title: p.title,
      changedFiles: p.changedFiles,
      lines: p.additions + p.deletions,
    })),
    quickFollowupFixCount: riskyOriginPrs.length,
    quickFollowupSamples: riskyOriginPrs.slice(0, 10).map((r) => ({
      originNumber: r.pr.number,
      originTitle: r.pr.title,
      originFiles: r.pr.changedFiles,
      originLines: r.pr.additions + r.pr.deletions,
      followupNumber: r.followup.number,
      reason: r.reason,
    })),
  };

  console.log(JSON.stringify(report, null, 2));
}

main();
