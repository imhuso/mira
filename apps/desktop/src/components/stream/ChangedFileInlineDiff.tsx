import { ExternalLink } from "lucide-react";
import {
  memo,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  getCachedHighlight,
  highlightCodeLines,
  type HighlightedLines,
  type HighlightTokenSpan,
} from "../../lib/code-highlighter.ts";
import {
  highlightLinesSyncWithLezer,
  type LezerTokenSpan,
} from "../../lib/codemirror-setup.ts";
import {
  inferGrammarFromFilePath,
  requestOpenDiff,
  type ParsedFileDiff,
} from "../../lib/diff-parser.ts";

const DEFAULT_INLINE_DIFF_LINES = 24;

function InlineDiffTokens({
  lezerTokens,
  shikiTokens,
  fallback,
}: {
  readonly lezerTokens?: readonly LezerTokenSpan[];
  readonly shikiTokens?: readonly HighlightTokenSpan[];
  readonly fallback: string;
}) {
  if (lezerTokens && lezerTokens.length > 0) {
    return (
      <>
        {lezerTokens.map((tok, idx) =>
          tok.cls ? (
            <span key={idx} className={tok.cls}>
              {tok.text}
            </span>
          ) : (
            tok.text
          ),
        )}
      </>
    );
  }
  if (!shikiTokens || shikiTokens.length === 0) {
    return <span className="text-[var(--fg)]">{fallback || " "}</span>;
  }
  return (
    <>
      {shikiTokens.map((tok, idx) => (
        <span
          key={idx}
          className="shiki-token"
          style={
            {
              ...(tok.darkColor ? { "--shiki-dark": tok.darkColor } : {}),
              ...(tok.lightColor ? { "--shiki-light": tok.lightColor } : {}),
              ...(tok.italic ? { fontStyle: "italic" } : {}),
            } as CSSProperties
          }
        >
          {tok.content}
        </span>
      ))}
    </>
  );
}

export interface ChangedFileInlineDiffProps {
  readonly relPath: string;
  readonly diff: ParsedFileDiff;
  readonly streaming?: boolean;
}

export const ChangedFileInlineDiff = memo(function ChangedFileInlineDiff({
  relPath,
  diff,
  streaming = false,
}: ChangedFileInlineDiffProps) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);

  const allLines = diff.lines;
  const isTruncated = !showAll && allLines.length > DEFAULT_INLINE_DIFF_LINES;
  const visibleLines = useMemo(
    () =>
      isTruncated ? allLines.slice(0, DEFAULT_INLINE_DIFF_LINES) : allLines,
    [allLines, isTruncated],
  );
  const hiddenCount = Math.max(0, allLines.length - visibleLines.length);

  const { codeBlock, lineToCodeIdx } = useMemo(() => {
    const codeArr: string[] = [];
    const idxMap = new Map<number, number>();
    visibleLines.forEach((ln, idx) => {
      if (ln.kind !== "hunk") {
        idxMap.set(idx, codeArr.length);
        codeArr.push(ln.content);
      }
    });
    return { codeBlock: codeArr.join("\n"), lineToCodeIdx: idxMap };
  }, [visibleLines]);

  const grammar = useMemo(() => inferGrammarFromFilePath(relPath), [relPath]);
  const lezerHighlighted = useMemo(
    () =>
      codeBlock ? highlightLinesSyncWithLezer(codeBlock, relPath) : null,
    [codeBlock, relPath],
  );
  const syncShiki =
    lezerHighlighted || !grammar || !codeBlock
      ? null
      : getCachedHighlight(codeBlock, grammar);
  const [asyncShiki, setAsyncShiki] = useState<{
    readonly key: string;
    readonly tokens: HighlightedLines;
  } | null>(null);
  const cacheKey = grammar && codeBlock ? `${grammar}\0${codeBlock}` : "";

  useEffect(() => {
    if (lezerHighlighted || !grammar || !codeBlock || syncShiki) return;
    let cancelled = false;
    void highlightCodeLines(codeBlock, grammar).then((res) => {
      if (!cancelled && res) {
        setAsyncShiki({ key: cacheKey, tokens: res });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, codeBlock, grammar, lezerHighlighted, syncShiki]);

  const shikiHighlighted =
    syncShiki ?? (asyncShiki?.key === cacheKey ? asyncShiki.tokens : null);

  return (
    <div className="border-b border-[var(--border)] bg-[var(--code-bg)] last:border-b-0">
      <div className="max-h-64 overflow-auto py-1 font-mono text-[11.5px] leading-[18.5px] select-text">
        <div className="min-w-full w-max">
          {visibleLines.map((line, idx) => {
            if (line.kind === "hunk") {
              return (
                <div
                  key={idx}
                  className="sticky left-0 bg-[var(--surface)] px-3 py-0.5 text-[10.5px] text-[var(--fg-subtle)] select-none"
                >
                  {line.content}
                </div>
              );
            }
            const isAdd = line.kind === "add";
            const isDel = line.kind === "del";
            const codeIdx = lineToCodeIdx.get(idx);
            const lezerToks =
              codeIdx !== undefined ? lezerHighlighted?.[codeIdx] : undefined;
            const shikiToks =
              codeIdx !== undefined ? shikiHighlighted?.[codeIdx] : undefined;

            return (
              <div
                key={idx}
                style={
                  isAdd
                    ? {
                        background:
                          "color-mix(in srgb, var(--success) 10%, transparent)",
                      }
                    : isDel
                      ? {
                          background:
                            "color-mix(in srgb, var(--danger) 10%, transparent)",
                        }
                      : undefined
                }
                className="flex items-stretch"
              >
                <span className="flex w-[64px] shrink-0 items-center justify-end gap-1.5 border-r border-[var(--border)] pr-2 text-[10.5px] text-[var(--fg-subtle)] select-none tabular-nums">
                  <span className="w-6 text-right">
                    {line.oldLine !== undefined ? line.oldLine : ""}
                  </span>
                  <span className="w-6 text-right">
                    {line.newLine !== undefined ? line.newLine : ""}
                  </span>
                </span>
                <span
                  className={cn(
                    "w-5 shrink-0 text-center select-none",
                    isAdd
                      ? "text-[var(--success)]"
                      : isDel
                        ? "text-[var(--danger)]"
                        : "text-[var(--fg-subtle)]",
                  )}
                >
                  {isAdd ? "+" : isDel ? "−" : " "}
                </span>
                <span className="whitespace-pre pr-3">
                  <InlineDiffTokens
                    lezerTokens={lezerToks}
                    shikiTokens={shikiToks}
                    fallback={line.content}
                  />
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {(isTruncated || !streaming) && (
        <div className="flex h-7 items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-3 text-[11px]">
          {isTruncated ? (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="cursor-pointer font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)] tabular-nums"
            >
              {t("stream.changedFilesExpandDiffLines", { count: hiddenCount })}
            </button>
          ) : (
            <span />
          )}
          {!streaming && (
            <button
              type="button"
              onClick={() => requestOpenDiff(relPath)}
              className="inline-flex cursor-pointer items-center gap-1 font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
            >
              <span>{t("stream.openDiff")}</span>
              <ExternalLink className="size-3" strokeWidth={1.5} />
            </button>
          )}
        </div>
      )}
    </div>
  );
});
