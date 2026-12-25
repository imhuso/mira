import {
  buildUnifiedDiff,
  computeContentTag,
  formatHashLine,
  stripAccidentalHashlinePrefixes,
} from "../hashline.ts";

export interface ReplaceEditItem {
  readonly oldString: string;
  readonly newString: string;
  readonly replaceAll?: boolean;
}

export interface ApplyReplaceResult {
  readonly newContent: string;
  readonly oldTag: string;
  readonly newTag: string;
  readonly unifiedDiff: string;
  readonly additions: number;
  readonly deletions: number;
  readonly touchedRanges: readonly { readonly start: number; readonly end: number }[];
  readonly autoRepairs: readonly string[];
}

const DEFAULT_FUZZY_THRESHOLD = 0.92;

function splitNormalizedLines(text: string): string[] {
  const norm = text.replace(/\r\n/g, "\n");
  if (norm.length === 0) return [];
  return norm.split("\n");
}

function leadingWhitespace(line: string): string {
  const m = /^[ \t]*/.exec(line);
  return m ? m[0]! : "";
}

function minCommonIndentLen(lines: readonly string[]): number {
  let min = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const len = leadingWhitespace(line).length;
    if (len < min) min = len;
  }
  return Number.isFinite(min) ? min : 0;
}

function stripIndent(lines: readonly string[], count: number): string[] {
  if (count <= 0) return lines.map((l) => l.trimEnd());
  return lines.map((l) =>
    l.trim().length === 0 ? "" : l.slice(Math.min(count, leadingWhitespace(l).length)).trimEnd(),
  );
}

function reindentReplacement(
  newLines: readonly string[],
  oldBaseIndent: number,
  matchedPrefix: string,
): string[] {
  return newLines.map((line) => {
    if (line.trim().length === 0) return "";
    const curWs = leadingWhitespace(line);
    if (curWs.length >= oldBaseIndent) {
      return `${matchedPrefix}${line.slice(oldBaseIndent)}`;
    }
    return `${matchedPrefix}${line.trimStart()}`;
  });
}

function lineSimilarity(a: string, b: string): number {
  const ta = a.trim();
  const tb = b.trim();
  if (ta === tb) return 1;
  if (ta.length === 0 || tb.length === 0) return 0;
  const maxLen = Math.max(ta.length, tb.length);
  if (maxLen > 300) {
    return ta === tb ? 1 : 0;
  }
  const m = ta.length;
  const n = tb.length;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = ta.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === tb.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return 1 - prev[n]! / maxLen;
}

function buildDiagnosticCandidateSnippet(
  filePath: string,
  tag: string,
  fileLines: readonly string[],
  needleLines: readonly string[],
): string {
  const firstNonEmpty = needleLines.find((l) => l.trim().length > 0)?.trim() ?? "";
  if (!firstNonEmpty || fileLines.length === 0) {
    return `[${filePath}#${tag}] (${fileLines.length} lines)`;
  }

  const scored: { readonly lineIdx: number; readonly score: number }[] = [];
  for (let i = 0; i < fileLines.length; i++) {
    const score = lineSimilarity(fileLines[i]!, firstNonEmpty);
    if (score >= 0.45) {
      scored.push({ lineIdx: i, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.lineIdx - b.lineIdx);
  const top = scored.slice(0, 2);
  if (top.length === 0) {
    return `[${filePath}#${tag}] No similar lines found for "${firstNonEmpty.slice(0, 80)}". Re-read "${filePath}" to inspect current content.`;
  }

  const span = Math.max(1, Math.min(needleLines.length, 10));
  const snippets = top.map(({ lineIdx }) => {
    const start = Math.max(1, lineIdx);
    const end = Math.min(fileLines.length, lineIdx + span + 2);
    const body: string[] = [];
    for (let ln = start; ln <= end; ln++) {
      body.push(formatHashLine(ln, fileLines[ln - 1]!));
    }
    return body.join("\n");
  });

  return `Closest current lines in [${filePath}#${tag}]:\n${snippets.join("\n...\n")}`;
}

interface LineBlockMatch {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly tier: "trim-end" | "reindent" | "fuzzy";
  readonly replacementLines: readonly string[];
}

function findLineBlockMatches(
  fileLines: readonly string[],
  rawOldLines: readonly string[],
  rawNewLines: readonly string[],
  allowFuzzy: boolean,
): LineBlockMatch[] {
  // Strip trailing empty element if caused by a trailing newline in oldString/newString
  const hasOldTrailingEmpty =
    rawOldLines.length > 1 && rawOldLines[rawOldLines.length - 1] === "";
  const hasNewTrailingEmpty =
    rawNewLines.length > 1 && rawNewLines[rawNewLines.length - 1] === "";
  const oldLines =
    hasOldTrailingEmpty && hasNewTrailingEmpty
      ? rawOldLines.slice(0, -1)
      : rawOldLines;
  const newLines =
    hasOldTrailingEmpty && hasNewTrailingEmpty
      ? rawNewLines.slice(0, -1)
      : rawNewLines;

  const k = oldLines.length;
  if (k === 0 || k > fileLines.length) return [];

  // Tier 2: Trailing-whitespace-insensitive match
  const trimmedEndMatches: LineBlockMatch[] = [];
  for (let i = 0; i <= fileLines.length - k; i++) {
    let ok = true;
    for (let j = 0; j < k; j++) {
      if (fileLines[i + j]!.trimEnd() !== oldLines[j]!.trimEnd()) {
        ok = false;
        break;
      }
    }
    if (ok) {
      trimmedEndMatches.push({
        startIdx: i,
        endIdx: i + k - 1,
        tier: "trim-end",
        replacementLines: newLines,
      });
    }
  }
  if (trimmedEndMatches.length > 0) return trimmedEndMatches;

  if (!allowFuzzy) return [];

  // Tier 3: Relative-indentation-normalized match (auto-reindents `newLines`!)
  const oldMinIndent = minCommonIndentLen(oldLines);
  const oldDedent = stripIndent(oldLines, oldMinIndent);
  const reindentMatches: LineBlockMatch[] = [];

  for (let i = 0; i <= fileLines.length - k; i++) {
    const windowSlice = fileLines.slice(i, i + k);
    const winMinIndent = minCommonIndentLen(windowSlice);
    const winDedent = stripIndent(windowSlice, winMinIndent);
    let ok = true;
    for (let j = 0; j < k; j++) {
      if (winDedent[j] !== oldDedent[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const anchorLine = windowSlice.find((l) => l.trim().length > 0) ?? "";
      const matchedPrefix = leadingWhitespace(anchorLine).slice(0, winMinIndent);
      reindentMatches.push({
        startIdx: i,
        endIdx: i + k - 1,
        tier: "reindent",
        replacementLines: reindentReplacement(
          newLines,
          oldMinIndent,
          matchedPrefix,
        ),
      });
    }
  }
  if (reindentMatches.length > 0) return reindentMatches;

  // Tier 4: High-confidence similarity match (>= 0.92 average, every non-empty line >= 0.78)
  if (k <= 60 && fileLines.length <= 5_000) {
    let best: { startIdx: number; score: number; prefix: string } | undefined;
    let secondBestScore = 0;

    for (let i = 0; i <= fileLines.length - k; i++) {
      let sum = 0;
      let nonEmptyCount = 0;
      let disqualified = false;
      for (let j = 0; j < k; j++) {
        const ol = oldLines[j]!;
        const fl = fileLines[i + j]!;
        if (ol.trim().length === 0 && fl.trim().length === 0) {
          continue;
        }
        nonEmptyCount++;
        const sim = lineSimilarity(fl, ol);
        if (sim < 0.78) {
          disqualified = true;
          break;
        }
        sum += sim;
      }
      if (disqualified || nonEmptyCount === 0) continue;
      const avg = sum / nonEmptyCount;
      if (avg >= DEFAULT_FUZZY_THRESHOLD) {
        if (!best || avg > best.score) {
          if (best) secondBestScore = best.score;
          const windowSlice = fileLines.slice(i, i + k);
          const winMinIndent = minCommonIndentLen(windowSlice);
          const anchorLine = windowSlice.find((l) => l.trim().length > 0) ?? "";
          best = {
            startIdx: i,
            score: avg,
            prefix: leadingWhitespace(anchorLine).slice(0, winMinIndent),
          };
        } else if (avg > secondBestScore) {
          secondBestScore = avg;
        }
      }
    }

    // Only accept fuzzy match when unambiguously distinct from runner-up
    if (best && best.score - secondBestScore >= 0.03) {
      return [
        {
          startIdx: best.startIdx,
          endIdx: best.startIdx + k - 1,
          tier: "fuzzy",
          replacementLines: reindentReplacement(
            newLines,
            oldMinIndent,
            best.prefix,
          ),
        },
      ];
    }
  }

  return [];
}

/**
 * Applies one or more sequential `old_string` -> `new_string` replacements with
 * 4-tier matching (exact -> trailing-whitespace -> indentation-adaptive -> high-confidence fuzzy).
 */
export function applyReplaceEdits(
  filePath: string,
  originalContent: string,
  edits: readonly ReplaceEditItem[],
  options?: { readonly fuzzyMatch?: boolean },
): ApplyReplaceResult {
  if (edits.length === 0) {
    throw new Error(`No replacement edits provided for "${filePath}".`);
  }

  const allowFuzzy = options?.fuzzyMatch !== false;
  const oldTag = computeContentTag(originalContent);
  const usesCrlf = originalContent.includes("\r\n");
  const hasTrailingNewline = originalContent.endsWith("\n");
  const eol = usesCrlf ? "\r\n" : "\n";

  let workingNorm = originalContent.replace(/\r\n/g, "\n");
  const origLines =
    workingNorm.length === 0
      ? []
      : (hasTrailingNewline ? workingNorm.slice(0, -1) : workingNorm).split("\n");

  const touchedRanges: { readonly start: number; readonly end: number }[] = [];
  const autoRepairs: string[] = [];

  for (let idx = 0; idx < edits.length; idx++) {
    const item = edits[idx]!;
    const rawOld = item.oldString.replace(/\r\n/g, "\n");
    const rawNew = item.newString.replace(/\r\n/g, "\n");

    // Strip accidental `12:ab|` prefixes if model copied `read` anchors into old_string/new_string
    const cleanedOld = stripAccidentalHashlinePrefixes(rawOld.split("\n"));
    const cleanedNew = stripAccidentalHashlinePrefixes(rawNew.split("\n"));
    const normOld = cleanedOld.lines.join("\n");
    const normNew = cleanedNew.lines.join("\n");
    if (cleanedOld.stripped || cleanedNew.stripped) {
      autoRepairs.push("Stripped copied line:hash| prefixes from replacement strings");
    }

    if (normOld.length === 0) {
      if (workingNorm.length === 0) {
        workingNorm = normNew;
        continue;
      }
      throw new Error(
        `Empty "old_string" is only allowed when creating or populating an empty file ("${filePath}" is non-empty).`,
      );
    }

    if (normOld === normNew) {
      throw new Error(
        `No-op edit in "${filePath}": "old_string" and "new_string" are identical.`,
      );
    }

    // Tier 1: Exact substring match
    const firstPos = workingNorm.indexOf(normOld);
    if (firstPos !== -1) {
      if (item.replaceAll) {
        const startLine = workingNorm.slice(0, firstPos).split("\n").length;
        const endLine = startLine + normOld.split("\n").length - 1;
        touchedRanges.push({ start: startLine, end: endLine });
        workingNorm = workingNorm.split(normOld).join(normNew);
        continue;
      }
      const secondPos = workingNorm.indexOf(normOld, firstPos + normOld.length);
      if (secondPos !== -1) {
        const line1 = workingNorm.slice(0, firstPos).split("\n").length;
        const line2 = workingNorm.slice(0, secondPos).split("\n").length;
        throw new Error(
          `Ambiguous "old_string" in [${filePath}#${oldTag}]: matched multiple locations (around lines ${line1} and ${line2}). Include more surrounding context lines or set \`replace_all: true\`.`,
        );
      }
      const startLine = workingNorm.slice(0, firstPos).split("\n").length;
      const endLine = startLine + normOld.split("\n").length - 1;
      touchedRanges.push({ start: startLine, end: endLine });
      workingNorm =
        workingNorm.slice(0, firstPos) +
        normNew +
        workingNorm.slice(firstPos + normOld.length);
      continue;
    }

    // Tiers 2..4: Line-based matching on current working lines
    const curTrailingNl = workingNorm.endsWith("\n");
    const curLines =
      workingNorm.length === 0
        ? []
        : (curTrailingNl ? workingNorm.slice(0, -1) : workingNorm).split("\n");
    const oldLines = splitNormalizedLines(normOld);
    const newLines = splitNormalizedLines(normNew);

    const blockMatches = findLineBlockMatches(
      curLines,
      oldLines,
      newLines,
      allowFuzzy,
    );

    if (blockMatches.length === 0) {
      const hint = buildDiagnosticCandidateSnippet(
        filePath,
        oldTag,
        curLines,
        oldLines,
      );
      throw new Error(
        `Could not find \`old_string\` in "${filePath}".\n${hint}`,
      );
    }

    if (blockMatches.length > 1 && !item.replaceAll) {
      const locs = blockMatches
        .slice(0, 4)
        .map((m) => `line ${m.startIdx + 1}`)
        .join(", ");
      throw new Error(
        `Ambiguous \`old_string\` in [${filePath}#${oldTag}]: matched ${blockMatches.length} locations (${locs}). Include more context or pass \`replace_all: true\`.`,
      );
    }

    const toApply = item.replaceAll
      ? [...blockMatches].sort((a, b) => b.startIdx - a.startIdx)
      : [blockMatches[0]!];

    for (const m of toApply) {
      touchedRanges.push({ start: m.startIdx + 1, end: m.endIdx + 1 });
      if (m.tier === "reindent") {
        autoRepairs.push(
          `Auto-aligned indentation at lines ${m.startIdx + 1}-${m.endIdx + 1}`,
        );
      } else if (m.tier === "fuzzy") {
        autoRepairs.push(
          `Fuzzy-matched block at lines ${m.startIdx + 1}-${m.endIdx + 1}`,
        );
      }
      curLines.splice(
        m.startIdx,
        m.endIdx - m.startIdx + 1,
        ...m.replacementLines,
      );
    }

    workingNorm =
      curLines.length === 0
        ? ""
        : `${curLines.join("\n")}${curTrailingNl || hasTrailingNewline ? "\n" : ""}`;
  }

  const finalHasTrailingNl = workingNorm.endsWith("\n");
  const nextLines =
    workingNorm.length === 0
      ? []
      : (finalHasTrailingNl ? workingNorm.slice(0, -1) : workingNorm).split(
          "\n",
        );

  const newContent =
    nextLines.length === 0
      ? ""
      : `${nextLines.join(eol)}${finalHasTrailingNl || (hasTrailingNewline && origLines.length > 0) ? eol : ""}`;
  const newTag = computeContentTag(newContent);
  const { diff, additions, deletions } = buildUnifiedDiff(
    filePath,
    origLines,
    nextLines,
  );

  return {
    newContent,
    oldTag,
    newTag,
    unifiedDiff: diff,
    additions,
    deletions,
    touchedRanges,
    autoRepairs,
  };
}

export interface ParsedUnifiedFilePatch {
  readonly operation: "create" | "update" | "delete" | "move";
  readonly path: string;
  readonly moveTo?: string;
  readonly hunks: readonly {
    readonly oldLines: readonly string[];
    readonly newLines: readonly string[];
  }[];
  readonly createLines?: readonly string[];
}

/**
 * Parses `*** Begin Patch` (`*** Update File:` / `*** Add File:` / `*** Delete File:`)
 * OR standard Unified Diff (`--- a/path` / `+++ b/path` / `@@ ... @@`) into replacement hunks.
 */
export function parseUnifiedOrApplyPatch(
  rawPatch: string,
  defaultPath?: string,
): ParsedUnifiedFilePatch[] {
  const lines = rawPatch.replace(/\r\n/g, "\n").split("\n");
  const results: ParsedUnifiedFilePatch[] = [];

  // Detect `*** Update File:` / `*** Add File:` / `*** Delete File:` envelope
  if (/^\s*\*\*\*\s+(?:Update|Add|Delete)\s+File:/m.test(rawPatch)) {
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      const addMatch = /^\s*\*\*\*\s+Add File:\s*(.+?)\s*$/.exec(line);
      if (addMatch) {
        const filePath = addMatch[1]!;
        i++;
        const body: string[] = [];
        while (i < lines.length && !/^\s*\*\*\*\s+/.test(lines[i]!)) {
          const bl = lines[i]!;
          body.push(bl.startsWith("+") ? bl.slice(1) : bl);
          i++;
        }
        results.push({
          operation: "create",
          path: filePath,
          hunks: [],
          createLines: body,
        });
        continue;
      }

      const delMatch = /^\s*\*\*\*\s+Delete File:\s*(.+?)\s*$/.exec(line);
      if (delMatch) {
        results.push({
          operation: "delete",
          path: delMatch[1]!,
          hunks: [],
        });
        i++;
        continue;
      }

      const updMatch = /^\s*\*\*\*\s+Update File:\s*(.+?)\s*$/.exec(line);
      if (updMatch) {
        const filePath = updMatch[1]!;
        i++;
        let moveTo: string | undefined;
        const moveMatch =
          i < lines.length
            ? /^\s*\*\*\*\s+Move to:\s*(.+?)\s*$/.exec(lines[i]!)
            : null;
        if (moveMatch) {
          moveTo = moveMatch[1]!;
          i++;
        }
        const hunks: { oldLines: string[]; newLines: string[] }[] = [];
        let curOld: string[] = [];
        let curNew: string[] = [];
        let inHunk = false;
        const flushHunk = () => {
          if (inHunk && (curOld.length > 0 || curNew.length > 0)) {
            hunks.push({ oldLines: curOld, newLines: curNew });
          }
          curOld = [];
          curNew = [];
          inHunk = false;
        };
        while (i < lines.length && !/^\s*\*\*\*\s+/.test(lines[i]!)) {
          const hl = lines[i]!;
          if (hl.startsWith("@@")) {
            flushHunk();
            inHunk = true;
            i++;
            continue;
          }
          if (!inHunk) {
            inHunk = true;
          }
          if (hl.startsWith("-")) {
            curOld.push(hl.slice(1));
          } else if (hl.startsWith("+")) {
            curNew.push(hl.slice(1));
          } else if (hl.startsWith(" ")) {
            curOld.push(hl.slice(1));
            curNew.push(hl.slice(1));
          } else if (hl === "") {
            curOld.push("");
            curNew.push("");
          }
          i++;
        }
        flushHunk();
        results.push({
          operation: moveTo ? "move" : "update",
          path: filePath,
          ...(moveTo ? { moveTo } : {}),
          hunks,
        });
        continue;
      }
      i++;
    }
    return results;
  }

  // Standard Unified Diff (`--- a/...`, `+++ b/...`, `@@ ... @@`)
  if (/^@@\s+-\d+/m.test(rawPatch)) {
    let i = 0;
    let currentPath = defaultPath;
    let curHunks: { oldLines: string[]; newLines: string[] }[] = [];

    const flushFile = () => {
      if (currentPath && curHunks.length > 0) {
        results.push({
          operation: "update",
          path: currentPath,
          hunks: curHunks,
        });
        curHunks = [];
      }
    };

    while (i < lines.length) {
      const l = lines[i]!;
      if (l.startsWith("--- ")) {
        flushFile();
        const plusLine = lines[i + 1] ?? "";
        const mPlus = /^\+\+\+\s+(?:b\/)?([^\t\r\n]+)$/.exec(plusLine);
        const mMinus = /^---\s+(?:a\/)?([^\t\r\n]+)$/.exec(l);
        const candidate =
          mPlus && mPlus[1] !== "/dev/null"
            ? mPlus[1]
            : mMinus && mMinus[1] !== "/dev/null"
              ? mMinus[1]
              : defaultPath;
        if (candidate) currentPath = candidate.trim();
        i += mPlus ? 2 : 1;
        continue;
      }
      if (l.startsWith("@@")) {
        i++;
        const oldLines: string[] = [];
        const newLines: string[] = [];
        while (
          i < lines.length &&
          !lines[i]!.startsWith("@@") &&
          !lines[i]!.startsWith("--- ") &&
          !lines[i]!.startsWith("diff --git ")
        ) {
          const hl = lines[i]!;
          if (hl.startsWith("\\ No newline")) {
            i++;
            continue;
          }
          if (hl.startsWith("-")) {
            oldLines.push(hl.slice(1));
          } else if (hl.startsWith("+")) {
            newLines.push(hl.slice(1));
          } else if (hl.startsWith(" ")) {
            oldLines.push(hl.slice(1));
            newLines.push(hl.slice(1));
          } else if (hl === "" && i < lines.length - 1) {
            oldLines.push("");
            newLines.push("");
          }
          i++;
        }
        if (oldLines.length > 0 || newLines.length > 0) {
          curHunks.push({ oldLines, newLines });
        }
        continue;
      }
      i++;
    }
    flushFile();
  }

  return results;
}
