import * as crypto from "node:crypto";

/**
 * Compute a deterministic 4-character uppercase hex content tag for a file.
 * Used by `read` / `grep` (`[path#TAG]`) and verified by `edit` to reject stale edits.
 */
export function computeContentTag(content: string | Uint8Array): string {
  return crypto
    .createHash("sha256")
    .update(content)
    .digest("hex")
    .slice(0, 4)
    .toUpperCase();
}

/**
 * Compute a deterministic 2-character lowercase hex hash for a single line.
 */
export function computeLineHash(line: string): string {
  return crypto
    .createHash("sha256")
    .update(line.trimEnd())
    .digest("hex")
    .slice(0, 2);
}

/**
 * Format a 1-indexed line with its hashline anchor: `12:ab|content`.
 */
export function formatHashLine(lineNumber: number, text: string): string {
  return `${lineNumber}:${computeLineHash(text)}|${text}`;
}

export interface HashlineEditOp {
  readonly op: "put" | "cut" | "insert";
  /**
   * 1-indexed inclusive start line (`0` allowed for `insert` before line 1;
   * `Number.MAX_SAFE_INTEGER` means append after EOF `>$`).
   */
  readonly startLine: number;
  /** 1-indexed inclusive end line (for `put`/`cut`). */
  readonly endLine: number;
  /** For gap insertions: `"before"` (`<N`) inserts before `startLine`, `"after"` (`>N` / legacy `INSERT N`) inserts after `startLine`. */
  readonly insertPos?: "before" | "after";
  readonly startHash?: string;
  readonly endHash?: string;
  /** Optional named register (`@name`) captured by `CUT` or pasted by `PUT`. */
  readonly register?: string;
  /** True when `PUT` pastes from an anonymous or named `CUT` register rather than inline `lines`. */
  readonly pasteFromRegister?: boolean;
  readonly lines: readonly string[];
}

export interface ParsedHashlineBlock {
  readonly path?: string;
  readonly tag?: string;
  readonly moveTo?: string;
  readonly removeFile?: boolean;
  readonly ops: readonly HashlineEditOp[];
}

export const EOF_LINE_SENTINEL = Number.MAX_SAFE_INTEGER;

const ACCIDENTAL_ANCHOR_PREFIX_RE = /^\d+:[a-f0-9]{2}\|(.*)$/i;

/**
 * Auto-repair helper: if at least half of non-empty replacement lines carry a copied
 * `12:ab|` hashline prefix from `read`/`grep`, strip those prefixes cleanly.
 */
export function stripAccidentalHashlinePrefixes(
  lines: readonly string[],
): { readonly lines: readonly string[]; readonly stripped: boolean } {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return { lines, stripped: false };
  const matchCount = nonEmpty.filter((l) =>
    ACCIDENTAL_ANCHOR_PREFIX_RE.test(l),
  ).length;
  if (matchCount === nonEmpty.length) {
    return {
      lines: lines.map((l) => {
        const m = ACCIDENTAL_ANCHOR_PREFIX_RE.exec(l);
        return m ? m[1]! : l;
      }),
      stripped: true,
    };
  }
  return { lines, stripped: false };
}

function parseLineAnchor(
  token: string,
): { line: number; hash?: string } | null {
  const trimmed = token.trim();
  if (trimmed === "$") {
    return { line: EOF_LINE_SENTINEL };
  }
  const m = /^(\d+)(?::([a-fA-F0-9]{2,4}))?\*?$/.exec(trimmed);
  if (!m) return null;
  const line = Number.parseInt(m[1]!, 10);
  if (!Number.isFinite(line) || line < 0) return null;
  return {
    line,
    ...(m[2] ? { hash: m[2].slice(0, 2).toLowerCase() } : {}),
  };
}

function parseLineRange(spec: string): {
  startLine: number;
  endLine: number;
  startHash?: string;
  endHash?: string;
} | null {
  const trimmed = spec.trim();
  // Support both Compact v2 `10.=12` / `10..12` and Legacy v1 `10-12`
  const sepMatch = /^(.+?)(?:\.=|\.\.|-)(.+)$/.exec(trimmed);
  if (!sepMatch) {
    const single = parseLineAnchor(trimmed);
    if (!single) return null;
    return {
      startLine: single.line,
      endLine: single.line,
      ...(single.hash
        ? { startHash: single.hash, endHash: single.hash }
        : {}),
    };
  }
  const left = parseLineAnchor(sepMatch[1]!);
  const right = parseLineAnchor(sepMatch[2]!);
  if (!left || !right || right.line < left.line) return null;
  return {
    startLine: left.line,
    endLine: right.line,
    ...(left.hash ? { startHash: left.hash } : {}),
    ...(right.hash ? { endHash: right.hash } : {}),
  };
}

function decodePlusBodyLine(raw: string): string {
  // Compact v2 `+` body row:
  // - lone `+` -> blank line `""`
  // - `+- foo` -> `- foo`, `++ foo` -> `+ foo` when escaped, Wait: keep verbatim after first `+`!
  // Note: in Compact Hashline v2, `+line` writes `line` verbatim (`+` alone writes `""`).
  if (raw === "+") return "";
  return raw.startsWith("+") ? raw.slice(1) : raw;
}

/**
 * Parse both Compact Hashline v2 and Legacy Hashline v1 patch syntax:
 *
 * Compact v2:
 * ```
 * *** Begin Patch
 * [path/to/file.ts#A3F1]
 * PUT 10.=12:
 * +new line 1
 * +new line 2
 * PUT >30:
 * +inserted after 30
 * CUT 20.=25 @moved
 * PUT <5 @moved
 * MV path/to/renamed.ts
 * *** End Patch
 * ```
 *
 * Legacy v1:
 * ```
 * [path/to/file.ts#A3F1]
 * PUT 10-12
 * new line 1
 * END
 * INSERT 30
 * inserted
 * END
 * CUT 20-25
 * ```
 */
export function parseHashlinePatch(patch: string): ParsedHashlineBlock[] {
  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  const blocks: ParsedHashlineBlock[] = [];

  let currentPath: string | undefined;
  let currentTag: string | undefined;
  let currentMoveTo: string | undefined;
  let currentRemoveFile = false;
  let currentOps: HashlineEditOp[] = [];
  let hasBlock = false;

  const flushBlock = () => {
    if (
      hasBlock ||
      currentOps.length > 0 ||
      currentMoveTo !== undefined ||
      currentRemoveFile
    ) {
      blocks.push({
        ...(currentPath ? { path: currentPath } : {}),
        ...(currentTag ? { tag: currentTag } : {}),
        ...(currentMoveTo ? { moveTo: currentMoveTo } : {}),
        ...(currentRemoveFile ? { removeFile: true } : {}),
        ops: currentOps,
      });
      currentOps = [];
      currentMoveTo = undefined;
      currentRemoveFile = false;
      hasBlock = false;
    }
  };

  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Optional outer envelope markers (`*** Begin Patch` / `*** End Patch` / code fences)
    if (
      /^\*\*\*\s*(?:Begin|End)\s+Patch\b/i.test(trimmed) ||
      /^```/.test(trimmed)
    ) {
      i++;
      continue;
    }

    // Header: `[path#TAG]` or `[path]`
    const headerMatch = /^\[([^\]#]+?)(?:#([a-fA-F0-9]{4}))?\]$/.exec(trimmed);
    if (headerMatch) {
      flushBlock();
      currentPath = headerMatch[1]!.trim();
      currentTag = headerMatch[2]?.toUpperCase();
      hasBlock = true;
      i++;
      continue;
    }

    // File deletion: `REM`
    if (/^REM$/i.test(trimmed)) {
      hasBlock = true;
      currentRemoveFile = true;
      i++;
      continue;
    }

    // File move/rename: `MV <dest>`
    const mvMatch = /^MV\s+(.+)$/i.exec(trimmed);
    if (mvMatch) {
      hasBlock = true;
      currentMoveTo = mvMatch[1]!.trim();
      i++;
      continue;
    }

    // CUT <range> [@register]
    const cutMatch = /^CUT\s+([^\s@]+)(?:\s+@([a-zA-Z0-9_-]+))?$/i.exec(
      trimmed,
    );
    if (cutMatch) {
      const range = parseLineRange(cutMatch[1]!);
      if (!range || range.startLine < 1) {
        throw new Error(`Invalid CUT range: "${trimmed}"`);
      }
      hasBlock = true;
      currentOps.push({
        op: "cut",
        ...range,
        ...(cutMatch[2] ? { register: cutMatch[2] } : {}),
        lines: [],
      });
      i++;
      continue;
    }

    // Register paste without body: `PUT <10 @reg`, `PUT >10 @reg`, `PUT >$ @reg`, `PUT 10.=12 @reg`, or `PUT >10` (anonymous register)
    const regPasteMatch =
      /^PUT\s+(?:([<>])(\S+?)|([^\s:@]+))\s+@([a-zA-Z0-9_-]+)\s*:?$/i.exec(
        trimmed,
      );
    if (regPasteMatch) {
      const gapDir = regPasteMatch[1];
      const gapTarget = regPasteMatch[2];
      const rangeSpec = regPasteMatch[3];
      const regName = regPasteMatch[4]!;

      if (gapDir && gapTarget) {
        const anchor = parseLineAnchor(gapTarget);
        if (!anchor) {
          throw new Error(`Invalid PUT gap anchor: "${trimmed}"`);
        }
        hasBlock = true;
        currentOps.push({
          op: "insert",
          startLine: anchor.line,
          endLine: anchor.line,
          insertPos: gapDir === "<" ? "before" : "after",
          ...(anchor.hash ? { startHash: anchor.hash } : {}),
          register: regName,
          pasteFromRegister: true,
          lines: [],
        });
        i++;
        continue;
      }
      if (rangeSpec) {
        const range = parseLineRange(rangeSpec);
        if (!range || range.startLine < 1) {
          throw new Error(`Invalid PUT paste range: "${trimmed}"`);
        }
        hasBlock = true;
        currentOps.push({
          op: "put",
          ...range,
          register: regName,
          pasteFromRegister: true,
          lines: [],
        });
        i++;
        continue;
      }
    }

    // Compact v2 `PUT` with trailing colon (`PUT 10.=12:`, `PUT 10:ab.=12:cd:`, `PUT <10:`, `PUT >10:`, `PUT >$:`)
    // OR `PUT` followed immediately by `+`-prefixed lines without `END`
    const compactPutMatch = /^PUT\s+(?:([<>])(.+?)|(.+?))\s*(:)?$/i.exec(
      trimmed,
    );
    if (compactPutMatch) {
      const gapDir = compactPutMatch[1];
      const gapSpec = compactPutMatch[2];
      const rangeSpec = compactPutMatch[3];
      const hasTrailingColon = Boolean(compactPutMatch[4]);
      const nextRawLine = rawLines[i + 1];
      const nextLooksLikePlusBody =
        typeof nextRawLine === "string" && nextRawLine.startsWith("+");

      if (hasTrailingColon || gapDir || nextLooksLikePlusBody) {
        let opKind: "put" | "insert" = "put";
        let startLine = 1;
        let endLine = 1;
        let insertPos: "before" | "after" | undefined;
        let startHash: string | undefined;
        let endHash: string | undefined;

        if (gapDir && gapSpec) {
          const anchor = parseLineAnchor(gapSpec);
          if (!anchor) {
            throw new Error(`Invalid PUT gap target: "${trimmed}"`);
          }
          if (gapDir === "<" && anchor.line < 1) {
            throw new Error(`PUT <N requires line >= 1: "${trimmed}"`);
          }
          opKind = "insert";
          startLine = anchor.line;
          endLine = anchor.line;
          insertPos = gapDir === "<" ? "before" : "after";
          startHash = anchor.hash;
        } else if (rangeSpec) {
          const range = parseLineRange(rangeSpec);
          if (!range || range.startLine < 1) {
            throw new Error(`Invalid PUT range: "${trimmed}"`);
          }
          opKind = "put";
          startLine = range.startLine;
          endLine = range.endLine;
          startHash = range.startHash;
          endHash = range.endHash;
        }

        i++;
        const plusLines: string[] = [];
        // Anonymous gap paste if no `+` body follows `PUT <N` / `PUT >N` without colon
        if (!hasTrailingColon && gapDir && !nextLooksLikePlusBody) {
          hasBlock = true;
          currentOps.push({
            op: "insert",
            startLine,
            endLine,
            ...(insertPos ? { insertPos } : {}),
            ...(startHash ? { startHash } : {}),
            pasteFromRegister: true,
            lines: [],
          });
          continue;
        }

        while (i < rawLines.length) {
          const bodyCandidate = rawLines[i]!;
          if (bodyCandidate.startsWith("+")) {
            plusLines.push(decodePlusBodyLine(bodyCandidate));
            i++;
            continue;
          }
          if (bodyCandidate.trim() === "END") {
            i++;
          }
          break;
        }

        const cleaned = stripAccidentalHashlinePrefixes(plusLines);
        hasBlock = true;
        currentOps.push({
          op: opKind,
          startLine,
          endLine,
          ...(insertPos ? { insertPos } : {}),
          ...(startHash ? { startHash } : {}),
          ...(endHash ? { endHash } : {}),
          lines: cleaned.lines,
        });
        continue;
      }
    }

    // Legacy v1 `PUT <range> ... END` or `INSERT <line> ... END`
    const bodyMatch = /^(PUT|INSERT)\s+(.+)$/i.exec(trimmed);
    if (bodyMatch) {
      const verb = bodyMatch[1]!.toLowerCase() as "put" | "insert";
      const range = parseLineRange(bodyMatch[2]!);
      if (!range) {
        throw new Error(`Invalid ${verb.toUpperCase()} range: "${trimmed}"`);
      }
      if (verb === "put" && range.startLine < 1) {
        throw new Error(`Invalid PUT start line (must be >= 1): "${trimmed}"`);
      }
      const bodyLines: string[] = [];
      i++;
      let foundEnd = false;
      while (i < rawLines.length) {
        if (rawLines[i]!.trim() === "END") {
          foundEnd = true;
          i++;
          break;
        }
        bodyLines.push(rawLines[i]!);
        i++;
      }
      if (!foundEnd) {
        throw new Error(
          `Unterminated ${verb.toUpperCase()} block (missing END)`,
        );
      }
      const cleaned = stripAccidentalHashlinePrefixes(bodyLines);
      hasBlock = true;
      currentOps.push({
        op: verb,
        ...range,
        ...(verb === "insert" ? { insertPos: "after" as const } : {}),
        lines: cleaned.lines,
      });
      continue;
    }

    throw new Error(
      `Unrecognized hashline directive on line ${i + 1}: "${trimmed}"`,
    );
  }

  flushBlock();
  return blocks;
}

export interface ApplyHashlineOptions {
  /** Shared cut/paste register map across multi-file blocks in the same `edit` call. */
  readonly registers?: Map<string, readonly string[]>;
  /** Max line-shift window when auto-relocating unique line-hash anchors (default `25`). */
  readonly maxRelocateWindow?: number;
}

export interface ApplyHashlineResult {
  readonly newContent: string;
  readonly oldTag: string;
  readonly newTag: string;
  readonly unifiedDiff: string;
  readonly additions: number;
  readonly deletions: number;
  readonly autoRepairs?: readonly string[];
}

const DEFAULT_RELOCATE_WINDOW = 25;

function tryRelocateSingleAnchor(
  origLines: readonly string[],
  expectedLine: number,
  expectedHash: string,
  windowSize: number,
): number | null {
  const minLn = Math.max(1, expectedLine - windowSize);
  const maxLn = Math.min(origLines.length, expectedLine + windowSize);
  const matches: number[] = [];
  for (let ln = minLn; ln <= maxLn; ln++) {
    if (computeLineHash(origLines[ln - 1]!) === expectedHash) {
      matches.push(ln);
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}

function tryRelocateRangeAnchors(
  origLines: readonly string[],
  startLine: number,
  endLine: number,
  startHash: string | undefined,
  endHash: string | undefined,
  windowSize: number,
): { readonly startLine: number; readonly endLine: number } | null {
  if (!startHash) return null;
  const span = endLine - startLine;
  const minLn = Math.max(1, startLine - windowSize);
  const maxLn = Math.min(origLines.length - span, startLine + windowSize);
  const candidates: number[] = [];
  for (let s = minLn; s <= maxLn; s++) {
    const e = s + span;
    if (computeLineHash(origLines[s - 1]!) !== startHash) continue;
    if (endHash && computeLineHash(origLines[e - 1]!) !== endHash) continue;
    candidates.push(s);
  }
  if (candidates.length === 1) {
    const s = candidates[0]!;
    return { startLine: s, endLine: s + span };
  }
  return null;
}

/**
 * Apply parsed hashline operations to file content after verifying the file TAG
 * and any optional line-level hashes (with bounded unique-hash relocation).
 */
export function applyHashlineOps(
  filePath: string,
  originalContent: string,
  expectedTag: string | undefined,
  ops: readonly HashlineEditOp[],
  options?: ApplyHashlineOptions,
): ApplyHashlineResult {
  const actualTag = computeContentTag(originalContent);
  if (!expectedTag) {
    throw new Error(
      `Missing content tag for "${filePath}". Include [${filePath}#${actualTag}] (read the file first).`,
    );
  }
  if (expectedTag.toUpperCase() !== actualTag) {
    throw new Error(
      `Stale content tag for "${filePath}": expected #${expectedTag.toUpperCase()}, current file is #${actualTag}. Re-read the file before editing.`,
    );
  }
  if (ops.length === 0) {
    throw new Error(`No edit operations provided for "${filePath}".`);
  }

  const hasTrailingNewline = originalContent.endsWith("\n");
  const usesCrlf = originalContent.includes("\r\n");
  const eol = usesCrlf ? "\r\n" : "\n";
  const normalized = originalContent.replace(/\r\n/g, "\n");
  const origLines =
    normalized.length === 0
      ? []
      : (hasTrailingNewline ? normalized.slice(0, -1) : normalized).split("\n");

  const registers = options?.registers ?? new Map<string, readonly string[]>();
  const windowSize = options?.maxRelocateWindow ?? DEFAULT_RELOCATE_WINDOW;
  const autoRepairs: string[] = [];

  // 1. Resolve line anchors (with bounded auto-relocation when hashes shifted slightly)
  const resolvedOps: HashlineEditOp[] = ops.map((rawOp) => {
    let op = rawOp;
    if (op.op === "insert" && op.startLine === EOF_LINE_SENTINEL) {
      op = {
        ...op,
        startLine: origLines.length,
        endLine: origLines.length,
        insertPos: "after",
      };
    }

    if (op.op === "insert") {
      if (op.startLine < 0 || op.startLine > origLines.length) {
        throw new Error(
          `INSERT line ${op.startLine} out of range (file has ${origLines.length} lines)`,
        );
      }
      if (op.startHash && op.startLine >= 1) {
        const actualHash = computeLineHash(origLines[op.startLine - 1]!);
        if (actualHash !== op.startHash) {
          const relocated = tryRelocateSingleAnchor(
            origLines,
            op.startLine,
            op.startHash,
            windowSize,
          );
          if (relocated !== null) {
            autoRepairs.push(
              `Relocated insert anchor ${op.startLine}:${op.startHash} -> line ${relocated}`,
            );
            op = { ...op, startLine: relocated, endLine: relocated };
          } else {
            throw new Error(
              `Stale line anchor ${op.startLine}:${op.startHash} (current is ${op.startLine}:${actualHash}). Re-read "${filePath}".`,
            );
          }
        }
      }
      return op;
    }

    if (
      op.startLine < 1 ||
      op.endLine > origLines.length ||
      op.endLine < op.startLine
    ) {
      throw new Error(
        `${op.op.toUpperCase()} ${op.startLine}-${op.endLine} out of range (file has ${origLines.length} lines)`,
      );
    }

    const startMismatch =
      Boolean(op.startHash) &&
      computeLineHash(origLines[op.startLine - 1]!) !== op.startHash;
    const endMismatch =
      Boolean(op.endHash) &&
      computeLineHash(origLines[op.endLine - 1]!) !== op.endHash;

    if (startMismatch || endMismatch) {
      const relocated = tryRelocateRangeAnchors(
        origLines,
        op.startLine,
        op.endLine,
        op.startHash,
        op.endHash,
        windowSize,
      );
      if (relocated) {
        autoRepairs.push(
          `Relocated ${op.op.toUpperCase()} ${op.startLine}-${op.endLine} -> ${relocated.startLine}-${relocated.endLine}`,
        );
        op = {
          ...op,
          startLine: relocated.startLine,
          endLine: relocated.endLine,
        };
      } else if (startMismatch) {
        const actualHash = computeLineHash(origLines[op.startLine - 1]!);
        throw new Error(
          `Stale line anchor ${op.startLine}:${op.startHash} (current is ${op.startLine}:${actualHash}). Re-read "${filePath}".`,
        );
      } else {
        const actualHash = computeLineHash(origLines[op.endLine - 1]!);
        throw new Error(
          `Stale line anchor ${op.endLine}:${op.endHash} (current is ${op.endLine}:${actualHash}). Re-read "${filePath}".`,
        );
      }
    }
    return op;
  });

  // 2. Capture any `CUT` registers BEFORE splicing so `PUT @reg` in any order can paste them
  for (const op of resolvedOps) {
    if (op.op === "cut") {
      const captured = origLines.slice(op.startLine - 1, op.endLine);
      registers.set("", captured);
      if (op.register) {
        registers.set(op.register, captured);
      }
    }
  }

  // 3. Expand register pastes on `PUT` / `INSERT`
  const expandedOps: HashlineEditOp[] = resolvedOps.map((op) => {
    if (!op.pasteFromRegister) return op;
    const key = op.register ?? "";
    const pasted = registers.get(key);
    if (!pasted) {
      throw new Error(
        op.register
          ? `Unknown cut register "@${op.register}" in "${filePath}". Cut into "@${op.register}" first.`
          : `Anonymous paste in "${filePath}" has no prior CUT in this patch.`,
      );
    }
    return {
      ...op,
      lines: pasted,
    };
  });

  // Normalize `insertPos: "before"` (`<N`) into 0-based splice index equivalent (`after` line `N - 1`)
  const normalizedOps = expandedOps.map((op) => {
    if (op.op === "insert" && op.insertPos === "before") {
      return {
        ...op,
        startLine: Math.max(0, op.startLine - 1),
        endLine: Math.max(0, op.startLine - 1),
        insertPos: "after" as const,
      };
    }
    return op;
  });

  // 4. Sort operations in descending order so splicing never shifts earlier line indices.
  // When an `insert` after line K shares index K with a `put`/`cut` ending at K, apply `insert` FIRST (higher index).
  const sorted = [...normalizedOps].sort((a, b) => {
    const aAnchor = a.op === "insert" ? a.startLine + 0.5 : a.startLine;
    const bAnchor = b.op === "insert" ? b.startLine + 0.5 : b.startLine;
    if (bAnchor !== aAnchor) return bAnchor - aAnchor;
    return b.endLine - a.endLine;
  });

  // Check for overlapping ranges among put/cut operations
  const rangeOpsDesc = sorted.filter((o) => o.op !== "insert");
  for (let i = 1; i < rangeOpsDesc.length; i++) {
    const later = rangeOpsDesc[i - 1]!;
    const earlier = rangeOpsDesc[i]!;
    if (earlier.endLine >= later.startLine) {
      throw new Error(
        `Overlapping edit ranges: ${earlier.startLine}-${earlier.endLine} and ${later.startLine}-${later.endLine}`,
      );
    }
  }

  const nextLines = [...origLines];
  for (const op of sorted) {
    if (op.op === "insert") {
      nextLines.splice(op.startLine, 0, ...op.lines);
    } else if (op.op === "cut") {
      nextLines.splice(op.startLine - 1, op.endLine - op.startLine + 1);
    } else {
      nextLines.splice(
        op.startLine - 1,
        op.endLine - op.startLine + 1,
        ...op.lines,
      );
    }
  }

  const newContent =
    nextLines.length === 0
      ? ""
      : `${nextLines.join(eol)}${hasTrailingNewline || origLines.length === 0 ? eol : ""}`;
  const newTag = computeContentTag(newContent);

  const { diff, additions, deletions } = buildUnifiedDiff(
    filePath,
    origLines,
    nextLines,
  );

  return {
    newContent,
    oldTag: actualTag,
    newTag,
    unifiedDiff: diff,
    additions,
    deletions,
    ...(autoRepairs.length > 0 ? { autoRepairs } : {}),
  };
}

export function buildUnifiedDiff(
  filePath: string,
  oldLines: readonly string[],
  newLines: readonly string[],
): { diff: string; additions: number; deletions: number } {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  if (midOld.length === 0 && midNew.length === 0) {
    return {
      diff: `--- a/${filePath}\n+++ b/${filePath}\n`,
      additions: 0,
      deletions: 0,
    };
  }

  const ctxBeforeStart = Math.max(0, prefix - 3);
  const ctxBefore = oldLines.slice(ctxBeforeStart, prefix);
  const ctxAfterEnd = Math.min(oldLines.length, oldLines.length - suffix + 3);
  const ctxAfter = oldLines.slice(oldLines.length - suffix, ctxAfterEnd);

  const oldStart = ctxBeforeStart + 1;
  const oldCount = ctxBefore.length + midOld.length + ctxAfter.length;
  const newStart = ctxBeforeStart + 1;
  const newCount = ctxBefore.length + midNew.length + ctxAfter.length;

  const out: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
  ];
  for (const l of ctxBefore) out.push(` ${l}`);
  for (const l of midOld) out.push(`-${l}`);
  for (const l of midNew) out.push(`+${l}`);
  for (const l of ctxAfter) out.push(` ${l}`);

  return {
    diff: out.join("\n"),
    additions: midNew.length,
    deletions: midOld.length,
  };
}
