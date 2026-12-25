import type { StatusItem, StatusProgressSegmentTone } from "@mira/ui-api";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatStatusItemTooltip } from "../../lib/status-line-tooltip.ts";
import {
  compactMetricNumber,
  parseCacheStatusDisplay,
  parseTokensStatusDisplay,
  type ParsedGitStatusDisplay,
  type TokenBreakdownEntry,
} from "./status-line-display.ts";

export function segmentBgClass(tone: StatusProgressSegmentTone): string {
  switch (tone) {
    case "system":
      return "bg-[var(--tone-search)]";
    case "tools":
      return "bg-[var(--tone-read)]";
    case "files":
      return "bg-[var(--tone-bash)]";
    case "toolResults":
      return "bg-[var(--tone-edit)]";
    case "conversation":
      return "bg-[var(--tone-mcp)]";
  }
}

export function ContextTooltipContent({ item }: { readonly item: StatusItem }) {
  const { t } = useTranslation();
  const segments = item.segments;
  const summaryLine =
    (item.tooltip ?? item.text).split(" · ")[0] ?? item.text;
  const hasActions = Boolean(item.command || (item.menu && item.menu.length > 0));

  if (!segments || segments.length === 0) {
    return (
      <div className="w-[228px] space-y-1.5 text-[11.5px]">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--fg-muted)]">
            {t("settings.general.statusItemContext")}
          </span>
          <span className="font-mono text-[11px] font-medium tabular-nums text-[var(--fg)]">
            {formatStatusItemTooltip(item, t) ?? summaryLine}
          </span>
        </div>
        {hasActions && (
          <div className="border-t border-[var(--border)]/70 pt-1.5 text-[10.5px] text-[var(--fg-subtle)]">
            {t("statusLine.tooltip.clickContextHint")}
          </div>
        )}
      </div>
    );
  }

  const labelForTone = (tone: StatusProgressSegmentTone) => {
    switch (tone) {
      case "system":
        return t("statusLine.contextSegSystem");
      case "tools":
        return t("statusLine.contextSegTools");
      case "files":
        return t("statusLine.contextSegFiles");
      case "toolResults":
        return t("statusLine.contextSegToolResults");
      case "conversation":
        return t("statusLine.contextSegConversation");
    }
  };

  const extractSegTokens = (label: string): string | undefined => {
    const parts = label.trim().split(/\s+/);
    const tail = parts[parts.length - 1];
    if (tail && /^\d/.test(tail)) {
      return compactMetricNumber(tail);
    }
    return undefined;
  };

  const totalRatio = segments.reduce(
    (acc, seg) => acc + Math.max(0, seg.ratio),
    0,
  );

  return (
    <div className="w-[264px] space-y-2 text-[11.5px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--fg-muted)]">
          {t("statusLine.contextCompositionTitle")}
        </span>
        <span className="font-mono text-[11px] font-medium tabular-nums text-[var(--fg)]">
          {summaryLine}
        </span>
      </div>

      <div className="flex h-[5px] w-full gap-[1.5px] overflow-hidden rounded-full bg-[var(--surface)]">
        {segments.map((seg) => {
          const sharePct =
            totalRatio > 0
              ? Math.max(0, Math.min(100, (seg.ratio / totalRatio) * 100))
              : 0;
          return (
            <span
              key={seg.id}
              className={cn(
                "h-full first:rounded-l-full last:rounded-r-full",
                segmentBgClass(seg.tone),
              )}
              style={{ width: `${sharePct}%` }}
            />
          );
        })}
      </div>

      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-[var(--fg-muted)]">
        {segments.map((seg) => {
          const sharePct =
            totalRatio > 0 ? Math.round((seg.ratio / totalRatio) * 100) : 0;
          const tokenCount = extractSegTokens(seg.label);
          return (
            <span
              key={seg.id}
              className="flex items-center justify-between gap-1.5 tabular-nums"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 shrink-0 rounded-[2.5px]",
                    segmentBgClass(seg.tone),
                  )}
                />
                <span className="truncate">{labelForTone(seg.tone)}</span>
              </span>
              <span className="shrink-0 font-mono text-[10.5px] text-[var(--fg)]">
                {tokenCount ?? `${sharePct}%`}
              </span>
            </span>
          );
        })}
      </div>

      {hasActions && (
        <div className="border-t border-[var(--border)]/70 pt-1.5 text-[10.5px] text-[var(--fg-subtle)]">
          {t("statusLine.tooltip.clickContextHint")}
        </div>
      )}
    </div>
  );
}

export function CacheTooltipContent({ item }: { readonly item: StatusItem }) {
  const { t } = useTranslation();
  const parsed = parseCacheStatusDisplay(item);
  const totalApprox =
    parsed.readApprox + parsed.writeApprox + parsed.inputApprox;

  const segments =
    totalApprox > 0
      ? [
          {
            key: "read",
            ratio: parsed.readApprox / totalApprox,
            cls: "bg-[var(--tone-bash)]",
          },
          {
            key: "write",
            ratio: parsed.writeApprox / totalApprox,
            cls: "bg-[var(--tone-edit)]",
          },
          {
            key: "input",
            ratio: parsed.inputApprox / totalApprox,
            cls: "bg-[var(--fg-subtle)]/40",
          },
        ].filter((s) => s.ratio > 0)
      : [
          {
            key: "hit",
            ratio: parsed.ratio,
            cls: "bg-[var(--tone-bash)]",
          },
        ];

  return (
    <div className="w-[232px] space-y-2 text-[11.5px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--fg-muted)]">
          {t("statusLine.cacheTooltip.title")}
        </span>
        <span className="font-mono text-[11.5px] font-medium tabular-nums text-[var(--fg)]">
          {parsed.pct}%
        </span>
      </div>

      <div className="flex h-[5px] w-full gap-[1.5px] overflow-hidden rounded-full bg-[var(--surface)]">
        {segments.map((seg) => (
          <span
            key={seg.key}
            className={cn(
              "h-full first:rounded-l-full last:rounded-r-full",
              seg.cls,
            )}
            style={{ width: `${Math.max(2, seg.ratio * 100)}%` }}
          />
        ))}
      </div>

      {(parsed.readLabel || parsed.writeLabel || parsed.inputLabel) && (
        <div className="space-y-1 text-[11px] text-[var(--fg-muted)] tabular-nums">
          {parsed.readLabel && (
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-[2.5px] bg-[var(--tone-bash)]" />
                <span>{t("statusLine.cacheTooltip.read")}</span>
              </span>
              <span className="font-mono text-[10.5px] text-[var(--fg)]">
                {parsed.readLabel}
              </span>
            </div>
          )}
          {parsed.writeLabel && parsed.writeLabel !== "0" && (
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-[2.5px] bg-[var(--tone-edit)]" />
                <span>{t("statusLine.cacheTooltip.write")}</span>
              </span>
              <span className="font-mono text-[10.5px] text-[var(--fg)]">
                {parsed.writeLabel}
              </span>
            </div>
          )}
          {parsed.inputLabel && parsed.inputLabel !== "0" && (
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-[2.5px] bg-[var(--fg-subtle)]/45" />
                <span>{t("statusLine.cacheTooltip.uncached")}</span>
              </span>
              <span className="font-mono text-[10.5px] text-[var(--fg)]">
                {parsed.inputLabel}
              </span>
            </div>
          )}
        </div>
      )}

      <div className="border-t border-[var(--border)]/70 pt-1.5 text-[10.5px] text-[var(--fg-subtle)]">
        {t("statusLine.tooltip.clickOverviewHint")}
      </div>
    </div>
  );
}

function tokenEntrySwatchClass(key: TokenBreakdownEntry["key"]): string {
  switch (key) {
    case "cacheRead":
      return "bg-[var(--tone-bash)]";
    case "input":
      return "bg-[var(--tone-read)]";
    case "cacheWrite":
      return "bg-[var(--tone-edit)]";
    case "output":
      return "bg-[var(--tone-search)]";
    case "reasoning":
      return "bg-[var(--tone-mcp)]";
  }
}

export function TokensTooltipContent({ item }: { readonly item: StatusItem }) {
  const { t } = useTranslation();
  const parsed = parseTokensStatusDisplay(item);
  const totalApprox = parsed.entries.reduce((acc, e) => acc + e.approx, 0);

  const labelForKey = (key: TokenBreakdownEntry["key"]) => {
    switch (key) {
      case "input":
        return t("statusLine.tokensTooltip.input");
      case "cacheRead":
        return t("statusLine.tokensTooltip.cacheRead");
      case "cacheWrite":
        return t("statusLine.tokensTooltip.cacheWrite");
      case "output":
        return t("statusLine.tokensTooltip.output");
      case "reasoning":
        return t("statusLine.tokensTooltip.reasoning");
    }
  };

  return (
    <div className="w-[228px] space-y-2 text-[11.5px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--fg-muted)]">
          {t("settings.general.statusItemTokens")}
        </span>
        <span className="font-mono text-[11px] font-medium tabular-nums text-[var(--fg)]">
          ↑{parsed.inLabel} ↓{parsed.outLabel}
        </span>
      </div>

      {totalApprox > 0 && (
        <div className="flex h-[5px] w-full gap-[1.5px] overflow-hidden rounded-full bg-[var(--surface)]">
          {parsed.entries
            .filter((e) => e.approx > 0)
            .map((e) => (
              <span
                key={e.key}
                className={cn(
                  "h-full first:rounded-l-full last:rounded-r-full",
                  tokenEntrySwatchClass(e.key),
                )}
                style={{ width: `${Math.max(2, (e.approx / totalApprox) * 100)}%` }}
              />
            ))}
        </div>
      )}

      <div className="space-y-1 text-[11px] text-[var(--fg-muted)] tabular-nums">
        {parsed.entries.map((entry) => (
          <div
            key={entry.key}
            className="flex items-center justify-between gap-2"
          >
            <span className="inline-flex items-center gap-1.5">
              <span
                className={cn(
                  "size-2 shrink-0 rounded-[2.5px]",
                  tokenEntrySwatchClass(entry.key),
                )}
              />
              <span>{labelForKey(entry.key)}</span>
            </span>
            <span className="font-mono text-[10.5px] text-[var(--fg)]">
              {entry.valueLabel}
            </span>
          </div>
        ))}
      </div>

      <div className="border-t border-[var(--border)]/70 pt-1.5 text-[10.5px] text-[var(--fg-subtle)]">
        {t("statusLine.tooltip.clickOverviewHint")}
      </div>
    </div>
  );
}

export function GitChangesTooltipContent({
  git,
}: {
  readonly git: ParsedGitStatusDisplay;
}) {
  const { t } = useTranslation();
  const rows = [
    {
      key: "modified",
      label: t("statusLine.gitChangesTooltip.modified"),
      count: git.modified,
      cls: "bg-[var(--tone-edit)]",
    },
    {
      key: "staged",
      label: t("statusLine.gitChangesTooltip.staged"),
      count: git.staged,
      cls: "bg-[var(--tone-bash)]",
    },
    {
      key: "untracked",
      label: t("statusLine.gitChangesTooltip.untracked"),
      count: git.untracked,
      cls: "bg-[var(--fg-subtle)]/55",
    },
  ].filter((r) => r.count > 0);

  return (
    <div className="w-[216px] space-y-2 text-[11.5px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--fg-muted)]">
          {t("statusLine.gitChangesTooltip.title")}
        </span>
        {git.dirtyTotal > 0 && (
          <span className="font-mono text-[11px] font-medium tabular-nums text-[var(--fg)]">
            {t("statusLine.gitChangesTooltip.totalFiles", {
              count: git.dirtyTotal,
            })}
          </span>
        )}
      </div>

      {git.dirtyTotal > 0 && rows.length > 0 && (
        <>
          <div className="flex h-[5px] w-full gap-[1.5px] overflow-hidden rounded-full bg-[var(--surface)]">
            {rows.map((r) => (
              <span
                key={r.key}
                className={cn(
                  "h-full first:rounded-l-full last:rounded-r-full",
                  r.cls,
                )}
                style={{
                  width: `${Math.max(4, (r.count / git.dirtyTotal) * 100)}%`,
                }}
              />
            ))}
          </div>

          <div className="space-y-1 text-[11px] text-[var(--fg-muted)] tabular-nums">
            {rows.map((r) => (
              <div
                key={r.key}
                className="flex items-center justify-between gap-2"
              >
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className={cn("size-2 shrink-0 rounded-[2.5px]", r.cls)}
                  />
                  <span>{r.label}</span>
                </span>
                <span className="font-mono text-[10.5px] text-[var(--fg)]">
                  {r.count}
                </span>
              </div>
            ))}
          </div>
        </>
      )}

      <div className="border-t border-[var(--border)]/70 pt-1.5 text-[10.5px] text-[var(--fg-subtle)]">
        {t("statusLine.tooltip.clickReviewDiffHint")}
      </div>
    </div>
  );
}
