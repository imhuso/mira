import type { StatusItem } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { formatAgentCounts, statusItemAgentCounts } from "./agent-queue.ts";

/**
 * Localizes status item tooltips for both `zh-CN` and `en` regardless of the
 * default language emitted by Core `StatusService` or built-in plugins.
 */
export function formatStatusItemTooltip(
  item: StatusItem,
  t: TFunction,
): string | undefined {
  const raw = item.tooltip;

  switch (item.id) {
    case "git.branch": {
      const tokens = item.text.split(" ");
      const branchName = tokens[0] ?? item.text;
      const parts: string[] = [];
      const isWorktree = Boolean(
        item.icon === "git-fork" || raw?.startsWith("Worktree · "),
      );
      if (isWorktree) {
        parts.push(t("statusLine.tooltip.gitWorktree"));
      }
      parts.push(branchName);
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok.startsWith("↑")) {
          const n = Number(tok.slice(1));
          if (Number.isFinite(n) && n > 0) {
            parts.push(t("statusLine.gitAhead", { count: n }));
          }
        } else if (tok.startsWith("↓")) {
          const n = Number(tok.slice(1));
          if (Number.isFinite(n) && n > 0) {
            parts.push(t("statusLine.gitBehind", { count: n }));
          }
        } else if (tok.startsWith("*")) {
          const n = Number(tok.slice(1));
          if (Number.isFinite(n) && n > 0) {
            parts.push(t("statusLine.gitModified", { count: n }));
          }
        } else if (tok.startsWith("+")) {
          const n = Number(tok.slice(1));
          if (Number.isFinite(n) && n > 0) {
            parts.push(t("statusLine.gitStaged", { count: n }));
          }
        } else if (tok.startsWith("?")) {
          const n = Number(tok.slice(1));
          if (Number.isFinite(n) && n > 0) {
            parts.push(t("statusLine.gitUntracked", { count: n }));
          }
        }
      }
      if (isWorktree && raw) {
        const rawSegs = raw.split(" · ");
        const lastSeg = rawSegs[rawSegs.length - 1];
        if (lastSeg && (lastSeg.startsWith("/") || lastSeg.includes(":\\") || lastSeg.startsWith("~"))) {
          parts.push(lastSeg);
        }
      }
      return parts.join(" · ");
    }

    case "git.pr": {
      if (!raw) return item.text;
      const m =
        /^Pull Request #(\d+)(?:\s+(.+?))?(?:\s*\(([^)]+)\))?(?:\s*·\s*(https?:\/\/.+))?$/.exec(
          raw,
        );
      if (m) {
        const number = m[1]!;
        const title = m[2]?.trim();
        const state = m[3];
        const url = m[4];
        const head = state
          ? t("statusLine.tooltip.gitPrWithState", { number, state })
          : t("statusLine.tooltip.gitPr", { number });
        return [head, title, url].filter(Boolean).join(" · ");
      }
      return raw;
    }

    case "runtime.current": {
      if (!raw) return item.text;
      const unavail = /^Runtime "([^"]+)" is unavailable \(read-only\)$/.exec(
        raw,
      );
      if (unavail) {
        return t("statusLine.tooltip.runtimeUnavailable", {
          label: unavail[1]!,
        });
      }
      const probeFailed = /^Runtime "([^"]+)" status probe failed$/.exec(raw);
      if (probeFailed) {
        return t("statusLine.tooltip.runtimeProbeFailed", {
          label: probeFailed[1]!,
        });
      }
      if (item.tone === "danger") {
        return raw;
      }
      return t("statusLine.tooltip.runtimeHealthy", { label: raw });
    }

    case "session.tokens": {
      if (!raw) return item.text;
      if (/^Tokens:\s*0 in\s*·\s*0 out$/i.test(raw)) {
        return [
          t("statusLine.tooltip.tokensInput", { count: "0" }),
          t("statusLine.tooltip.tokensOutput", { count: "0" }),
        ].join(" · ");
      }
      const segments = raw.split(" · ");
      const localized = segments.map((seg) => {
        const mIn = /^Input\s+(.+)$/i.exec(seg);
        if (mIn) return t("statusLine.tooltip.tokensInput", { count: mIn[1]! });
        const mOut = /^Output\s+(.+)$/i.exec(seg);
        if (mOut) {
          return t("statusLine.tooltip.tokensOutput", { count: mOut[1]! });
        }
        const mCr = /^Cache read\s+(.+)$/i.exec(seg);
        if (mCr) {
          return t("statusLine.tooltip.tokensCacheRead", { count: mCr[1]! });
        }
        const mCw = /^Cache write\s+(.+)$/i.exec(seg);
        if (mCw) {
          return t("statusLine.tooltip.tokensCacheWrite", { count: mCw[1]! });
        }
        const mRe = /^Reasoning\s+(.+)$/i.exec(seg);
        if (mRe) {
          return t("statusLine.tooltip.tokensReasoning", { count: mRe[1]! });
        }
        return seg;
      });
      return localized.join(" · ");
    }

    case "session.cache": {
      if (!raw) return item.text;
      const m =
        /^Cache hit\s+(\d+)%\s*·\s*read\s+([^\s·]+)\s*·\s*write\s+([^\s·]+)(?:\s*·\s*input\s+([^\s·]+))?$/i.exec(
          raw,
        );
      if (m) {
        const base = t("statusLine.tooltip.cacheHit", {
          pct: m[1]!,
          read: m[2]!,
          write: m[3]!,
        });
        return m[4]
          ? `${base} · ${t("statusLine.tooltip.tokensInput", { count: m[4] })}`
          : base;
      }
      return raw;
    }

    case "session.usage": {
      if (!raw) return item.text;
      // Split on top-level ` · ` outside `（...）` / `(...)` so inner window details stay intact.
      const topSegments: string[] = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < raw.length; i++) {
        const ch = raw[i]!;
        if (ch === "（" || ch === "(") depth++;
        else if ((ch === "）" || ch === ")") && depth > 0) depth--;
        else if (depth === 0 && raw.slice(i, i + 3) === " · ") {
          topSegments.push(raw.slice(start, i));
          start = i + 3;
          i += 2;
        }
      }
      topSegments.push(raw.slice(start));

      const localized = topSegments.map((seg) => {
        const winMatch = /^(.+?)：(已用|剩余)\s*(\d+)%（(.+)）$/.exec(seg);
        if (winMatch) {
          const label = winMatch[1]!;
          const kind = winMatch[2]!;
          const primary = winMatch[3]!;
          const inner = winMatch[4]!
            .split(" · ")
            .map((bit) => {
              const mUsed = /^已用\s*(\d+)%$/.exec(bit);
              if (mUsed) {
                return t("statusLine.usagePopover.usedPct", {
                  pct: Number(mUsed[1]),
                });
              }
              const mRem = /^剩余\s*(\d+)%$/.exec(bit);
              if (mRem) {
                return t("statusLine.usagePopover.remainingPct", {
                  pct: Number(mRem[1]),
                });
              }
              const mReset = /^(.+)后重置$/.exec(bit);
              if (mReset) {
                return t("statusLine.usagePopover.resetsIn", {
                  time: mReset[1]!.trim(),
                });
              }
              return bit;
            })
            .join(" · ");
          const primaryText =
            kind === "已用"
              ? t("statusLine.usagePopover.usedPct", { pct: Number(primary) })
              : t("statusLine.usagePopover.remainingPct", {
                  pct: Number(primary),
                });
          return `${label}: ${primaryText} (${inner})`;
        }
        const balMatch = /^余额：(.+)$/.exec(seg);
        if (balMatch) {
          return `${t("statusLine.usagePopover.balance")}: ${balMatch[1]!.trim()}`;
        }
        const resetMatch =
          /^重置次数：(\d+)\s*次(?:（可用\s*(\d+)\s*次）)?$/.exec(seg);
        if (resetMatch) {
          const total = Number(resetMatch[1]);
          const usable = resetMatch[2] ? Number(resetMatch[2]) : total;
          const cnt =
            usable !== total
              ? t("statusLine.usagePopover.resetCreditsUsable", {
                  usable,
                  total,
                })
              : t("statusLine.usagePopover.resetCreditsCount", {
                  count: total,
                });
          return `${t("statusLine.usagePopover.resetCredits")}: ${cnt}`;
        }
        const expMatch = /^最早\s*(.+)\s*后到期$/.exec(seg);
        if (expMatch) {
          return t("statusLine.usagePopover.expiresIn", {
            time: expMatch[1]!.trim(),
          });
        }
        if (seg === "已过期") {
          return t("statusLine.usagePopover.expired");
        }
        return seg;
      });
      return localized.join(" · ");
    }

    case "session.cost": {
      if (!raw) return item.text;
      const m = /^Session cost:\s*(.+)$/i.exec(raw);
      if (m) {
        return t("statusLine.tooltip.sessionCost", { amount: m[1]! });
      }
      return raw;
    }

    case "session.time": {
      if (!raw) return item.text;
      const both = /^Active\s+([^\s·]+)\s*·\s*Session\s+([^\s·]+)$/i.exec(raw);
      if (both) {
        return t("statusLine.tooltip.sessionTimeActive", {
          active: both[1]!,
          session: both[2]!,
        });
      }
      const onlySession = /^Session\s+([^\s·]+)$/i.exec(raw);
      if (onlySession) {
        return t("statusLine.tooltip.sessionTimeOnly", {
          session: onlySession[1]!,
        });
      }
      return raw;
    }

    case "bash.jobs": {
      if (!raw) return item.text;
      const recent = /^0 active,\s*(\d+)\s+recent finished$/i.exec(raw);
      if (recent) {
        return t("statusLine.tooltip.bashRecent", { count: Number(recent[1]!) });
      }
      const m = /^(\d+)\s+background job\(s\),\s*(\d+)\s+service\(s\)$/i.exec(
        raw,
      );
      if (m) {
        return t("statusLine.tooltip.bashJobs", {
          jobs: Number(m[1]!),
          services: Number(m[2]!),
        });
      }
      return raw;
    }

    case "team.agents": {
      const counts = statusItemAgentCounts(item);
      if (counts) {
        const summary = formatAgentCounts(t, counts);
        return t("agentQueue.statusTooltip", { summary, total: counts.total });
      }
      if (!raw) return item.text;
      const m = /^当前会话队员：(\d+)\s*运行中，(\d+)\s*待处理，共\s*(\d+)\s*名$/.exec(
        raw,
      );
      if (m) {
        return t("statusLine.tooltip.teamAgents", {
          running: Number(m[1]!),
          waiting: Number(m[2]!),
          total: Number(m[3]!),
        });
      }
      return raw;
    }

    case "team.mode": {
      if (!raw) return item.text;
      const errMatch = /^团队配置异常：(.+)$/.exec(raw);
      if (errMatch) {
        return t("statusLine.tooltip.teamConfigError", {
          error: errMatch[1]!,
        });
      }
      const m = /^团队模式：([^\s·]+)\s*·\s*(?:严谨度|档位)：([^\s·]+)\s*·\s*主控边界：(.+)$/.exec(
        raw,
      );
      if (m) {
        const modeRaw = m[1]!;
        const rigorRaw = m[2]!;
        const guardRaw = m[3]!;
        const mode =
          modeRaw === "on"
            ? t("statusLine.tooltip.teamModeOn")
            : modeRaw === "auto"
              ? t("statusLine.tooltip.teamModeAuto")
              : t("statusLine.tooltip.teamModeOff");
        const rigor =
          rigorRaw === "strict" || rigorRaw === "full"
            ? t("statusLine.tooltip.teamRigorStrict")
            : rigorRaw === "self"
              ? t("statusLine.tooltip.teamRigorSelf")
              : t("statusLine.tooltip.teamRigorStandard");
        const guard =
          guardRaw === "边界开"
            ? t("statusLine.tooltip.teamGuardOn")
            : t("statusLine.tooltip.teamGuardOff");
        return t("statusLine.tooltip.teamMode", { mode, rigor, guard });
      }
      return raw;
    }

    case "session.context": {
      if (!raw) return item.text;
      const tokOnly = /^([^\s]+)\s+tokens$/i.exec(raw);
      if (tokOnly) {
        return t("statusLine.tooltip.contextTokens", { count: tokOnly[1]! });
      }
      return raw;
    }

    default:
      return raw;
  }
}
