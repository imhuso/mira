import type { StatusItem, StatusUsageDisplayMode } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { formatAgentCounts, statusItemAgentCounts } from "../../lib/agent-queue.ts";

export interface ParsedGitStatusDisplay {
  readonly branchName: string;
  readonly syncTokens: readonly string[];
  readonly modified: number;
  readonly staged: number;
  readonly untracked: number;
  readonly dirtyTotal: number;
  readonly hasGenericDirty: boolean;
  readonly isWorktree: boolean;
}

/**
 * Parses `git.branch` status text (`main ↑1 ↓2 *2 +1 ?1`) into clean branch/sync
 * tokens and aggregated working-tree change counts so the UI can show a concise
 * dirty badge instead of cryptic `*2 +1 ?1` symbols.
 */
export function parseGitStatusDisplay(
  text: string,
  icon?: string,
): ParsedGitStatusDisplay {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const branchName = tokens[0] ?? text;
  const syncTokens: string[] = [];
  let modified = 0;
  let staged = 0;
  let untracked = 0;
  let hasGenericDirty = false;

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.startsWith("↑") || tok.startsWith("↓")) {
      syncTokens.push(tok);
    } else if (tok === "*") {
      hasGenericDirty = true;
    } else if (tok.startsWith("*")) {
      const n = Number(tok.slice(1));
      if (Number.isFinite(n) && n > 0) modified += n;
    } else if (tok.startsWith("+")) {
      const n = Number(tok.slice(1));
      if (Number.isFinite(n) && n > 0) staged += n;
    } else if (tok.startsWith("?")) {
      const n = Number(tok.slice(1));
      if (Number.isFinite(n) && n > 0) untracked += n;
    }
  }

  return {
    branchName,
    syncTokens,
    modified,
    staged,
    untracked,
    dirtyTotal: modified + staged + untracked,
    hasGenericDirty,
    isWorktree: icon === "git-fork",
  };
}

/** Strips redundant `.0` in compact token labels (`44.0k` -> `44k`, `1.4k` -> `1.4k`). */
export function compactMetricNumber(raw: string): string {
  return raw.replace(/\.0([kMB])$/i, "$1");
}

/**
 * Formats cumulative active/session milliseconds into the compact status-line
 * clock format (`0s`, `12s`, `1m24s`, `2m`, `1h5m`), matching Core `StatusService`.
 */
export function formatStatusDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return "0s";
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h${mins}m`;
  if (mins > 0) return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
  return `${secs}s`;
}

export interface LiveSessionTimeInput {
  readonly item: StatusItem;
  readonly now: number;
  readonly sessionRunning: boolean;
  readonly streamingTurnStartedAt?: number;
  readonly lastEndedTurnAt?: number;
  readonly snapshotUpdatedAt?: number;
}

export interface LiveSessionTimeDisplay {
  readonly text: string;
  readonly activeLabel?: string;
  readonly sessionLabel?: string;
}

/**
 * Computes the live `session.time` text and tooltip segments at `now` by
 * combining Core's `StatusItem.timing` anchor with optimistic frontend turn
 * state so elapsed time ticks every second while running and freezes cleanly
 * the instant a turn finishes.
 */
export function resolveLiveSessionTimeDisplay(
  input: LiveSessionTimeInput,
): LiveSessionTimeDisplay {
  const {
    item,
    now,
    sessionRunning,
    streamingTurnStartedAt,
    lastEndedTurnAt,
    snapshotUpdatedAt,
  } = input;
  const timing = item.timing;
  if (!timing) {
    return { text: item.text };
  }

  let liveTurnMs = 0;
  let hasLiveTurn = false;

  if (sessionRunning) {
    const startTs =
      timing.turnStartedAt ??
      (streamingTurnStartedAt !== undefined &&
      (snapshotUpdatedAt === undefined ||
        streamingTurnStartedAt >= snapshotUpdatedAt - 50)
        ? streamingTurnStartedAt
        : undefined);
    if (startTs !== undefined) {
      hasLiveTurn = true;
      liveTurnMs = Math.max(0, now - startTs);
    }
  } else if (timing.turnStartedAt !== undefined) {
    // Turn finished locally before trailing status snapshot arrived — freeze at turn end.
    const endTs =
      lastEndedTurnAt !== undefined && lastEndedTurnAt >= timing.turnStartedAt
        ? lastEndedTurnAt
        : (snapshotUpdatedAt ?? timing.turnStartedAt);
    liveTurnMs = Math.max(0, endTs - timing.turnStartedAt);
  }

  const activeMs = Math.max(0, timing.baseActiveMs + liveTurnMs);
  const sessionMs = Math.max(0, now - timing.sessionCreatedAt);
  const hasActivity =
    activeMs > 0 || hasLiveTurn || sessionRunning || timing.baseActiveMs > 0;
  const displayMs = hasActivity ? activeMs : sessionMs;
  const sessionLabel = formatStatusDuration(sessionMs);

  return {
    text: formatStatusDuration(displayMs),
    ...(hasActivity ? { activeLabel: formatStatusDuration(activeMs) } : {}),
    sessionLabel,
  };
}

function parseCompactCountApprox(raw: string | undefined): number {
  if (!raw) return 0;
  const m = /^([\d.]+)\s*([kM])?$/i.exec(raw.trim());
  if (!m) return 0;
  const base = Number(m[1]);
  if (!Number.isFinite(base) || base < 0) return 0;
  const unit = m[2]?.toLowerCase();
  if (unit === "m") return base * 1_000_000;
  if (unit === "k") return base * 1_000;
  return base;
}

export interface ParsedCacheStatusDisplay {
  readonly pct: number;
  readonly ratio: number;
  readonly readLabel?: string;
  readonly writeLabel?: string;
  readonly inputLabel?: string;
  readonly readApprox: number;
  readonly writeApprox: number;
  readonly inputApprox: number;
}

export function parseCacheStatusDisplay(
  item: StatusItem,
): ParsedCacheStatusDisplay {
  const pctMatch = /(\d+)%/.exec(item.text);
  const pctFromText = pctMatch ? Number(pctMatch[1]) : 0;
  const ratio =
    typeof item.progress === "number" && Number.isFinite(item.progress)
      ? Math.max(0, Math.min(1, item.progress))
      : Math.max(0, Math.min(1, pctFromText / 100));
  const pct =
    pctMatch && Number.isFinite(pctFromText)
      ? Math.max(0, Math.min(100, pctFromText))
      : Math.round(ratio * 100);

  let readLabel: string | undefined;
  let writeLabel: string | undefined;
  let inputLabel: string | undefined;

  if (item.tooltip) {
    const mRead = /\bread\s+([^\s·]+)/i.exec(item.tooltip);
    if (mRead) readLabel = compactMetricNumber(mRead[1]!);
    const mWrite = /\bwrite\s+([^\s·]+)/i.exec(item.tooltip);
    if (mWrite) writeLabel = compactMetricNumber(mWrite[1]!);
    const mInput = /\binput\s+([^\s·]+)/i.exec(item.tooltip);
    if (mInput) inputLabel = compactMetricNumber(mInput[1]!);
  }

  return {
    pct,
    ratio,
    ...(readLabel ? { readLabel } : {}),
    ...(writeLabel ? { writeLabel } : {}),
    ...(inputLabel ? { inputLabel } : {}),
    readApprox: parseCompactCountApprox(readLabel),
    writeApprox: parseCompactCountApprox(writeLabel),
    inputApprox: parseCompactCountApprox(inputLabel),
  };
}

export interface TokenBreakdownEntry {
  readonly key: "input" | "cacheRead" | "cacheWrite" | "output" | "reasoning";
  readonly valueLabel: string;
  readonly approx: number;
}

export interface ParsedTokensStatusDisplay {
  readonly inLabel: string;
  readonly outLabel: string;
  readonly entries: readonly TokenBreakdownEntry[];
}

export function parseTokensStatusDisplay(
  item: StatusItem,
): ParsedTokensStatusDisplay {
  const mText = /↑([^\s]+)\s+↓([^\s]+)/.exec(item.text);
  const inLabel = compactMetricNumber(mText?.[1] ?? "0");
  const outLabel = compactMetricNumber(mText?.[2] ?? "0");

  const entries: TokenBreakdownEntry[] = [];
  if (item.tooltip) {
    for (const seg of item.tooltip.split(" · ")) {
      const mIn = /^Input\s+(.+)$/i.exec(seg);
      if (mIn) {
        const lbl = compactMetricNumber(mIn[1]!);
        entries.push({
          key: "input",
          valueLabel: lbl,
          approx: parseCompactCountApprox(lbl),
        });
        continue;
      }
      const mCr = /^Cache read\s+(.+)$/i.exec(seg);
      if (mCr) {
        const lbl = compactMetricNumber(mCr[1]!);
        entries.push({
          key: "cacheRead",
          valueLabel: lbl,
          approx: parseCompactCountApprox(lbl),
        });
        continue;
      }
      const mCw = /^Cache write\s+(.+)$/i.exec(seg);
      if (mCw) {
        const lbl = compactMetricNumber(mCw[1]!);
        entries.push({
          key: "cacheWrite",
          valueLabel: lbl,
          approx: parseCompactCountApprox(lbl),
        });
        continue;
      }
      const mOut = /^Output\s+(.+)$/i.exec(seg);
      if (mOut) {
        const lbl = compactMetricNumber(mOut[1]!);
        entries.push({
          key: "output",
          valueLabel: lbl,
          approx: parseCompactCountApprox(lbl),
        });
        continue;
      }
      const mRe = /^Reasoning\s+(.+)$/i.exec(seg);
      if (mRe) {
        const lbl = compactMetricNumber(mRe[1]!);
        entries.push({
          key: "reasoning",
          valueLabel: lbl,
          approx: parseCompactCountApprox(lbl),
        });
      }
    }
  }

  if (entries.length === 0) {
    entries.push(
      {
        key: "input",
        valueLabel: inLabel,
        approx: parseCompactCountApprox(inLabel),
      },
      {
        key: "output",
        valueLabel: outLabel,
        approx: parseCompactCountApprox(outLabel),
      },
    );
  }

  return { inLabel, outLabel, entries };
}

export interface InlineQuotaWindow {
  readonly label: string;
  readonly pct: number;
  readonly usedPct: number;
  readonly remainingPct: number;
  readonly countdown?: string;
  readonly tone: "default" | "warning" | "danger";
}

export interface ParsedInlineUsageSegments {
  readonly windows: readonly InlineQuotaWindow[];
  readonly extraTokens: readonly string[];
  readonly resetCount?: string;
  readonly resetWarning?: boolean;
  readonly resetExpired?: boolean;
}

/**
 * Parses compact `session.usage` inline text (e.g. `5h 32% 7d 14% 限1/3 ✦3▲1`
 * or `7d 100% (12h)` or `$12.50`) into structured graphical quota windows +
 * reset-credit badge metadata.
 */
export function parseInlineUsageSegments(
  text: string,
  mode: StatusUsageDisplayMode = "used",
): ParsedInlineUsageSegments {
  let body = text.trim();
  let resetCount: string | undefined;
  let resetWarning = false;
  let resetExpired = false;

  const resetMatch = /(?:^|\s)✦(\d+)(?:(▲\d+)|(!))?$/.exec(body);
  if (resetMatch) {
    body = body.slice(0, resetMatch.index).trim();
    resetCount = resetMatch[1];
    resetWarning = Boolean(resetMatch[2]);
    resetExpired = Boolean(resetMatch[3]);
  }

  const windows: InlineQuotaWindow[] = [];
  const extraTokens: string[] = [];

  if (body.length > 0) {
    const winRe = /([^\s()]+)\s+(\d+)%(?:\s*\(([^)]+)\))?/g;
    let lastIdx = 0;
    let m: RegExpExecArray | null = winRe.exec(body);
    while (m !== null) {
      const before = body.slice(lastIdx, m.index).trim();
      if (before) {
        extraTokens.push(...before.split(/\s+/).filter(Boolean));
      }
      const pct = Math.max(0, Math.min(100, Number(m[2])));
      const usedPct = mode === "remaining" ? Math.max(0, 100 - pct) : pct;
      const remainingPct = mode === "remaining" ? pct : Math.max(0, 100 - pct);
      const tone: InlineQuotaWindow["tone"] =
        remainingPct <= 5 || usedPct >= 95
          ? "danger"
          : remainingPct <= 20 || usedPct >= 80
            ? "warning"
            : "default";
      windows.push({
        label: m[1]!,
        pct,
        usedPct,
        remainingPct,
        ...(m[3] ? { countdown: m[3] } : {}),
        tone,
      });
      lastIdx = m.index + m[0].length;
      m = winRe.exec(body);
    }
    const tail = body.slice(lastIdx).trim();
    if (tail) {
      extraTokens.push(...tail.split(/\s+/).filter(Boolean));
    }
  }

  return {
    windows,
    extraTokens,
    ...(resetCount ? { resetCount } : {}),
    ...(resetWarning ? { resetWarning } : {}),
    ...(resetExpired ? { resetExpired } : {}),
  };
}

/**
 * Localizes built-in status items whose raw `item.text` is generated in Core
 * without an active UI locale (`runtime.current`, `team.mode`, `team.agents`, `bash.jobs`).
 */
export function formatStatusItemInlineText(
  item: StatusItem,
  t: TFunction,
): string {
  switch (item.id) {
    case "runtime.current": {
      const ro = /^(.+?)\s*·\s*read-only$/i.exec(item.text);
      if (ro) {
        return t("statusLine.inline.runtimeReadOnly", { label: ro[1]!.trim() });
      }
      return item.text;
    }

    case "team.mode": {
      if (
        item.tone === "danger" ||
        item.text.includes("异常") ||
        /\berror\b/i.test(item.text)
      ) {
        return t("statusLine.inline.teamError");
      }
      if (item.text === "主控边界" || /^团队关/.test(item.text)) {
        return t("statusLine.inline.teamGuardOnly");
      }
      const isAuto = item.text.includes("自动") || /\bauto\b/i.test(item.text);
      if (isAuto) {
        return t("statusLine.inline.teamAuto");
      }
      if (
        item.text.includes("严格") ||
        /\bstrict\b/i.test(item.text) ||
        item.text.includes("完整") ||
        /\bfull\b/i.test(item.text)
      ) {
        return t("statusLine.inline.teamStrict");
      }
      if (item.text.includes("自检") || /\bself\b/i.test(item.text)) {
        return t("statusLine.inline.teamSelf");
      }
      return t("statusLine.inline.teamStandard");
    }

    case "team.agents": {
      const counts = statusItemAgentCounts(item);
      if (counts) return formatAgentCounts(t, counts) || item.text;
      const mRun = /(\d+)\s*运行/.exec(item.text);
      const mWait = /(\d+)\s*待处理/.exec(item.text);
      const running = mRun ? Number(mRun[1]) : 0;
      const waiting = mWait ? Number(mWait[1]) : 0;
      if (running > 0 && waiting > 0) {
        return t("statusLine.inline.agentsRunAndWait", { running, waiting });
      }
      if (waiting > 0) {
        return t("statusLine.inline.agentsWaiting", { count: waiting });
      }
      if (running > 0) {
        return t("statusLine.inline.agentsRunning", { count: running });
      }
      return item.text;
    }

    case "bash.jobs": {
      const mRecent = /^(\d+)\s+recent\b/i.exec(item.text);
      if (mRecent) {
        return t("statusLine.inline.bashRecent", { count: Number(mRecent[1]) });
      }
      const mJob = /(\d+)\s+jobs?\b/i.exec(item.text);
      const mSvc = /(\d+)\s+svcs?\b/i.exec(item.text);
      const jobs = mJob ? Number(mJob[1]) : 0;
      const svcs = mSvc ? Number(mSvc[1]) : 0;
      const parts: string[] = [];
      if (jobs > 0) {
        parts.push(
          t(
            jobs === 1
              ? "statusLine.inline.bashJobSingular"
              : "statusLine.inline.bashJobsCount",
            { count: jobs },
          ),
        );
      }
      if (svcs > 0) {
        parts.push(
          t(
            svcs === 1
              ? "statusLine.inline.bashServiceSingular"
              : "statusLine.inline.bashServicesCount",
            { count: svcs },
          ),
        );
      }
      return parts.length > 0 ? parts.join(" · ") : item.text;
    }

    default:
      return item.text;
  }
}
