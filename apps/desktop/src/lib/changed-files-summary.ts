import {
  parseUnifiedDiff,
  synthesizeDiffFromToolCalls,
  type ParsedDiffHunk,
  type ParsedDiffLine,
  type ParsedFileDiff,
} from "./diff-parser.ts";
import {
  classifyTool,
  extractToolEditInfo,
  extractToolFileTarget,
  extractToolOutput,
  shortenWorkspacePath,
  toWorkspaceRelativePath,
} from "./tool-display.ts";
import type { ToolCallItem } from "../store/session-store.ts";

export type ChangedFileOperation = "added" | "modified" | "deleted" | "moved";

export interface ChangedFileContributor {
  readonly sessionId: string;
  readonly label: string;
  readonly roleLabel?: string;
}

export interface ChangedFileSourceBatch {
  readonly sessionId: string;
  readonly changedFiles: readonly string[];
  readonly toolCalls: readonly ToolCallItem[];
  readonly contributor?: ChangedFileContributor;
}

export interface ChangedFileSummaryEntry {
  readonly rawPath: string;
  readonly relPath: string;
  readonly shortPath: string;
  readonly baseName: string;
  readonly dirName: string;
  readonly previousPath?: string;
  readonly previousBaseName?: string;
  readonly operation: ChangedFileOperation;
  readonly additions: number;
  readonly deletions: number;
  readonly editCount: number;
  readonly diagnosticErrors: number;
  readonly diagnosticWarnings: number;
  readonly firstChangedLine?: number;
  readonly diff?: ParsedFileDiff;
  readonly contributors: readonly ChangedFileContributor[];
}

export interface ChangedFilesSummary {
  readonly entries: readonly ChangedFileSummaryEntry[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly addedCount: number;
  readonly modifiedCount: number;
  readonly deletedCount: number;
  readonly movedCount: number;
  readonly totalDiagnostics: number;
  readonly directoryCount: number;
}

interface ParsedToolMutationBlock {
  readonly filePath: string;
  readonly previousPath?: string;
  readonly operation: ChangedFileOperation;
  readonly additions: number;
  readonly deletions: number;
  readonly diff?: ParsedFileDiff;
  readonly diagnosticErrors: number;
  readonly diagnosticWarnings: number;
}

const SUMMARY_BLOCK_HEADER_RE =
  /^\[([^\]\r\n]+?)\]\s+(?:\(\+(\d+)\s+-(\d+)\)|(\(deleted\))|(\(moved\))|Wrote\s+(\d+)\s+lines\s*\(([^)\r\n]*)\)\.?)\s*$/;

const DIAGNOSTIC_LINE_RE =
  /^\s{2,}(.+?):(\d+)(?::\d+)?\s+(error|warn(?:ing)?)\b/i;

function splitNameAndDir(displayPath: string): {
  readonly baseName: string;
  readonly dirName: string;
} {
  const parts = displayPath.split("/").filter(Boolean);
  const baseName = parts[parts.length - 1] ?? displayPath;
  const rawDir = parts.slice(0, -1).join("/");
  const dirName =
    displayPath.startsWith("/") && rawDir ? `/${rawDir}` : rawDir;
  return { baseName, dirName };
}

function stripTagSuffix(raw: string): string {
  return raw.trim().replace(/#[a-fA-F0-9]{4}$/, "").trim();
}

function parseHeaderTarget(bracketBody: string): {
  readonly filePath: string;
  readonly previousPath?: string;
} {
  const arrowIdx = bracketBody.indexOf("->");
  if (arrowIdx >= 0) {
    const prev = stripTagSuffix(bracketBody.slice(0, arrowIdx));
    const next = stripTagSuffix(bracketBody.slice(arrowIdx + 2));
    return {
      filePath: next || prev,
      ...(prev && next && prev !== next ? { previousPath: prev } : {}),
    };
  }
  return { filePath: stripTagSuffix(bracketBody) };
}

function pathsMatch(a: string, b: string, cwd?: string): boolean {
  const relA = toWorkspaceRelativePath(a, cwd);
  const relB = toWorkspaceRelativePath(b, cwd);
  if (relA === relB) return true;
  return relA.endsWith(`/${relB}`) || relB.endsWith(`/${relA}`);
}

/**
 * Parses structured multi-file output blocks emitted by Mira's `edit` and `write` tools,
 * preserving real unified diff line numbers, move/delete status, and per-file diagnostics.
 */
export function parseToolOutputFileMutations(
  output: unknown,
  cwd?: string,
): readonly ParsedToolMutationBlock[] {
  const outText = extractToolOutput(output, "edit").text;
  if (!outText) return [];

  const lines = outText.replace(/\r\n/g, "\n").split("\n");
  const rawBlocks: Array<{
    filePath: string;
    previousPath?: string;
    operation: ChangedFileOperation;
    additions: number;
    deletions: number;
    diffLines: string[];
  }> = [];

  const diagByPath = new Map<string, { errors: number; warnings: number }>();
  let inDiagnostics = false;
  let current: (typeof rawBlocks)[number] | null = null;

  for (const line of lines) {
    if (line.startsWith("Diagnostics (")) {
      inDiagnostics = true;
      current = null;
      continue;
    }
    if (inDiagnostics) {
      const dm = DIAGNOSTIC_LINE_RE.exec(line);
      if (dm) {
        const dPath = dm[1]!.trim();
        const sev = dm[3]!.toLowerCase();
        const prev = diagByPath.get(dPath) ?? { errors: 0, warnings: 0 };
        diagByPath.set(dPath, {
          errors: prev.errors + (sev === "error" ? 1 : 0),
          warnings: prev.warnings + (sev !== "error" ? 1 : 0),
        });
      }
      continue;
    }

    const hm = SUMMARY_BLOCK_HEADER_RE.exec(line.trim());
    if (hm) {
      const target = parseHeaderTarget(hm[1]!);
      if (!target.filePath) {
        current = null;
        continue;
      }
      const isDeleted = Boolean(hm[4]);
      const isMovedOnly = Boolean(hm[5]);
      const wroteLines = hm[6] !== undefined ? Number.parseInt(hm[6], 10) : undefined;
      const wroteMeta = (hm[7] ?? "").toLowerCase();
      let operation: ChangedFileOperation = target.previousPath
        ? "moved"
        : "modified";
      let additions = hm[2] !== undefined ? Number.parseInt(hm[2], 10) : 0;
      const deletions = hm[3] !== undefined ? Number.parseInt(hm[3], 10) : 0;

      if (isDeleted) {
        operation = "deleted";
      } else if (isMovedOnly) {
        operation = "moved";
      } else if (wroteLines !== undefined) {
        additions = Number.isFinite(wroteLines) ? wroteLines : 0;
        operation = wroteMeta.includes("created")
          ? "added"
          : wroteMeta.includes("updated")
            ? "modified"
            : "added";
      }

      current = {
        filePath: target.filePath,
        ...(target.previousPath ? { previousPath: target.previousPath } : {}),
        operation,
        additions,
        deletions,
        diffLines: [],
      };
      rawBlocks.push(current);
      continue;
    }

    if (current) {
      if (
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("@@ ") ||
        line.startsWith("+") ||
        line.startsWith("-") ||
        line.startsWith(" ") ||
        line.startsWith("\\ No newline")
      ) {
        current.diffLines.push(line);
      }
    }
  }

  if (rawBlocks.length === 0) return [];

  return rawBlocks.map((blk) => {
    let parsedDiff: ParsedFileDiff | undefined;
    let op = blk.operation;
    if (blk.diffLines.length > 0) {
      if (blk.diffLines.some((l) => l.startsWith("--- /dev/null")) && op === "modified") {
        op = "added";
      }
      const hasFileHeaders = blk.diffLines.some((l) => l.startsWith("+++ "));
      const patchText = hasFileHeaders
        ? `diff --git a/${blk.filePath} b/${blk.filePath}\n${blk.diffLines.join("\n")}`
        : `diff --git a/${blk.filePath} b/${blk.filePath}\n--- a/${blk.filePath}\n+++ b/${blk.filePath}\n${blk.diffLines.join("\n")}`;
      parsedDiff = parseUnifiedDiff(patchText)[0];
    }

    let diagnosticErrors = 0;
    let diagnosticWarnings = 0;
    for (const [dPath, counts] of diagByPath) {
      if (pathsMatch(dPath, blk.filePath, cwd)) {
        diagnosticErrors += counts.errors;
        diagnosticWarnings += counts.warnings;
      }
    }

    return {
      filePath: blk.filePath,
      ...(blk.previousPath ? { previousPath: blk.previousPath } : {}),
      operation: op,
      additions: parsedDiff?.additions ?? blk.additions,
      deletions: parsedDiff?.deletions ?? blk.deletions,
      ...(parsedDiff ? { diff: parsedDiff } : {}),
      diagnosticErrors,
      diagnosticWarnings,
    };
  });
}

function mergeParsedDiffs(
  path: string,
  prev: ParsedFileDiff | undefined,
  next: ParsedFileDiff | undefined,
): ParsedFileDiff | undefined {
  if (!next) return prev;
  if (!prev) return next;
  const mergedLines: ParsedDiffLine[] = [...prev.lines, ...next.lines];
  const mergedHunks: ParsedDiffHunk[] = [
    ...(prev.hunks ?? []),
    ...(next.hunks ?? []),
  ];
  return {
    path,
    lines: mergedLines,
    ...(mergedHunks.length > 0 ? { hunks: mergedHunks } : {}),
    additions: prev.additions + next.additions,
    deletions: prev.deletions + next.deletions,
  };
}

function findFirstChangedLine(diff: ParsedFileDiff | undefined): number | undefined {
  if (!diff) return undefined;
  for (const line of diff.lines) {
    if (line.kind === "add" && line.newLine !== undefined) {
      return line.newLine;
    }
    if (line.kind === "del" && line.oldLine !== undefined) {
      return line.oldLine;
    }
  }
  const firstHunk = diff.hunks?.[0];
  if (firstHunk && firstHunk.newStart > 0) {
    return firstHunk.newStart;
  }
  return undefined;
}

interface MutableFileAccumulator {
  rawPath: string;
  relPath: string;
  previousPath?: string;
  initialExisted: boolean;
  wasCreated: boolean;
  wasDeleted: boolean;
  wasMoved: boolean;
  additions: number;
  deletions: number;
  editCount: number;
  diagnosticErrors: number;
  diagnosticWarnings: number;
  diff?: ParsedFileDiff;
  fullWriteReplacedDiff: boolean;
  contributors: Map<string, ChangedFileContributor>;
  toolCallsForFallback: ToolCallItem[];
}

export function buildChangedFilesSummary(options: {
  readonly files?: readonly string[];
  readonly toolCalls?: readonly ToolCallItem[];
  readonly batches?: readonly ChangedFileSourceBatch[];
  readonly cwd?: string;
}): ChangedFilesSummary {
  const { cwd } = options;
  const batches: readonly ChangedFileSourceBatch[] =
    options.batches && options.batches.length > 0
      ? options.batches
      : [
          {
            sessionId: "__turn__",
            changedFiles: options.files ?? [],
            toolCalls: options.toolCalls ?? [],
          },
        ];

  const byRelPath = new Map<string, MutableFileAccumulator>();
  const priorExistingPaths = new Set<string>();

  const ensureAcc = (rawPath: string): MutableFileAccumulator | null => {
    const trimmed = rawPath.trim();
    // Internal URIs (`proc://`, `skill://`, `cfg://`, `local://`…) are not workspace files.
    if (!trimmed || /^(?!file:\/\/)[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      return null;
    }
    const relPath = toWorkspaceRelativePath(trimmed, cwd);
    if (!relPath) return null;
    const direct = byRelPath.get(relPath);
    if (direct) return direct;
    for (const [k, existing] of byRelPath) {
      if (k.endsWith(`/${relPath}`) || relPath.endsWith(`/${k}`)) {
        return existing;
      }
    }
    const created: MutableFileAccumulator = {
      rawPath: trimmed,
      relPath,
      initialExisted: priorExistingPaths.has(relPath),
      wasCreated: false,
      wasDeleted: false,
      wasMoved: false,
      additions: 0,
      deletions: 0,
      editCount: 0,
      diagnosticErrors: 0,
      diagnosticWarnings: 0,
      fullWriteReplacedDiff: false,
      contributors: new Map(),
      toolCallsForFallback: [],
    };
    byRelPath.set(relPath, created);
    return created;
  };

  for (const batch of batches) {
    // Seed declared changedFiles in order so files modified via bash/external hooks stay listed.
    for (const f of batch.changedFiles) {
      const acc = ensureAcc(f);
      if (acc && batch.contributor) {
        acc.contributors.set(batch.contributor.sessionId, batch.contributor);
      }
    }

    for (const tc of batch.toolCalls) {
      if (tc.status === "error") continue;
      const { kind } = classifyTool(tc.name);

      if (kind === "read") {
        const readTarget = extractToolFileTarget(tc.name, tc.input, cwd, tc.output);
        if (readTarget && !readTarget.isDirectory) {
          const rel = toWorkspaceRelativePath(readTarget.rawPath, cwd);
          if (rel && !byRelPath.has(rel)) {
            priorExistingPaths.add(rel);
          }
        }
        continue;
      }

      if (kind !== "edit" && kind !== "write" && kind !== "delete") {
        // Handle conditional apply tools (`ast_edit` / `lsp`) that emit structured output blocks
        const blocks = parseToolOutputFileMutations(tc.output, cwd);
        if (blocks.length > 0) {
          for (const blk of blocks) {
            const acc = ensureAcc(blk.filePath);
            if (!acc) continue;
            acc.editCount++;
            acc.additions += blk.additions;
            acc.deletions += blk.deletions;
            acc.diagnosticErrors = blk.diagnosticErrors;
            acc.diagnosticWarnings = blk.diagnosticWarnings;
            acc.diff = mergeParsedDiffs(acc.relPath, acc.diff, blk.diff);
            if (batch.contributor) {
              acc.contributors.set(batch.contributor.sessionId, batch.contributor);
            }
          }
        }
        continue;
      }

      // 1. Prefer structured multi-file output blocks when completed output is available
      const outputBlocks =
        tc.output !== undefined
          ? parseToolOutputFileMutations(tc.output, cwd)
          : [];

      if (outputBlocks.length > 0) {
        for (const blk of outputBlocks) {
          if (blk.previousPath) {
            const prevRel = toWorkspaceRelativePath(blk.previousPath, cwd);
            const prevAcc = byRelPath.get(prevRel);
            if (prevAcc && prevRel !== toWorkspaceRelativePath(blk.filePath, cwd)) {
              byRelPath.delete(prevRel);
              const nextRel = toWorkspaceRelativePath(blk.filePath, cwd);
              prevAcc.rawPath = blk.filePath;
              prevAcc.relPath = nextRel;
              prevAcc.previousPath = prevAcc.previousPath ?? prevRel;
              prevAcc.wasMoved = true;
              byRelPath.set(nextRel, prevAcc);
            }
          }

          const acc = ensureAcc(blk.filePath);
          if (!acc) continue;
          acc.editCount++;
          acc.toolCallsForFallback.push(tc);
          if (batch.contributor) {
            acc.contributors.set(batch.contributor.sessionId, batch.contributor);
          }

          if (blk.operation === "deleted") {
            acc.wasDeleted = true;
            acc.diagnosticErrors = 0;
            acc.diagnosticWarnings = 0;
            continue;
          }

          acc.wasDeleted = false;
          if (blk.operation === "moved") {
            acc.wasMoved = true;
            if (blk.previousPath && !acc.previousPath) {
              acc.previousPath = toWorkspaceRelativePath(blk.previousPath, cwd);
            }
          } else if (blk.operation === "added" && !acc.initialExisted && acc.editCount === 1) {
            acc.wasCreated = true;
          }

          if (kind === "write") {
            // Full write replaces prior inline diff snapshot with fresh content diff
            const writeSyn = synthesizeDiffFromToolCalls(acc.relPath, [tc], cwd);
            acc.additions = writeSyn?.additions ?? blk.additions;
            acc.deletions = 0;
            acc.diff = writeSyn ?? blk.diff;
            acc.fullWriteReplacedDiff = true;
          } else {
            acc.additions += blk.additions;
            acc.deletions += blk.deletions;
            acc.diff = mergeParsedDiffs(acc.relPath, acc.diff, blk.diff);
          }

          acc.diagnosticErrors = blk.diagnosticErrors;
          acc.diagnosticWarnings = blk.diagnosticWarnings;
        }
        continue;
      }

      // 2. Fallback to input-based extraction (streaming tools, external runtimes, `delete` tools)
      const target = extractToolFileTarget(tc.name, tc.input, cwd);
      const editInfo = extractToolEditInfo(tc.name, tc.input, tc.output);
      // `local://` targets resolve to a plain name but live in session storage, not the workspace.
      const rawInput = tc.input as { readonly path?: unknown } | null | undefined;
      const inputPath = typeof rawInput?.path === "string" ? rawInput.path : "";
      if (/^local:\/\//i.test(inputPath.trim())) continue;
      const pathCandidate = editInfo?.filePath ?? target?.rawPath;
      if (!pathCandidate) continue;

      const acc = ensureAcc(pathCandidate);
      if (!acc) continue;
      acc.editCount++;
      acc.toolCallsForFallback.push(tc);
      if (batch.contributor) {
        acc.contributors.set(batch.contributor.sessionId, batch.contributor);
      }

      if (kind === "delete") {
        acc.wasDeleted = true;
        acc.diagnosticErrors = 0;
        acc.diagnosticWarnings = 0;
        continue;
      }

      acc.wasDeleted = false;
      const lowerName = tc.name.trim().toLowerCase();
      if (
        (lowerName === "create" ||
          lowerName === "create_file" ||
          (kind === "write" && !acc.initialExisted && acc.editCount === 1)) &&
        !acc.wasMoved
      ) {
        acc.wasCreated = true;
      }

      if (editInfo) {
        if (editInfo.isFullWrite) {
          acc.additions = editInfo.additions;
          acc.deletions = 0;
          acc.diff = synthesizeDiffFromToolCalls(acc.relPath, [tc], cwd);
          acc.fullWriteReplacedDiff = true;
        } else {
          acc.additions += editInfo.additions;
          acc.deletions += editInfo.deletions;
          const stepDiff = synthesizeDiffFromToolCalls(acc.relPath, [tc], cwd);
          acc.diff = mergeParsedDiffs(acc.relPath, acc.diff, stepDiff);
        }
        if (typeof editInfo.diagnosticErrors === "number") {
          acc.diagnosticErrors = editInfo.diagnosticErrors;
        }
      }
    }
  }

  const entries: ChangedFileSummaryEntry[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let addedCount = 0;
  let modifiedCount = 0;
  let deletedCount = 0;
  let movedCount = 0;
  let totalDiagnostics = 0;
  const directories = new Set<string>();

  for (const acc of byRelPath.values()) {
    const shortPath = shortenWorkspacePath(acc.rawPath, cwd);
    const { baseName, dirName } = splitNameAndDir(shortPath);
    if (dirName) {
      directories.add(dirName);
    } else {
      directories.add(".");
    }

    const resolvedDiff =
      acc.diff ??
      (acc.toolCallsForFallback.length > 0
        ? synthesizeDiffFromToolCalls(acc.relPath, acc.toolCallsForFallback, cwd)
        : undefined);

    const operation: ChangedFileOperation = acc.wasDeleted
      ? "deleted"
      : acc.wasMoved
        ? "moved"
        : acc.wasCreated
          ? "added"
          : "modified";

    if (operation === "added") addedCount++;
    else if (operation === "deleted") deletedCount++;
    else if (operation === "moved") movedCount++;
    else modifiedCount++;

    const additions = operation === "deleted" ? 0 : acc.additions;
    const deletions = acc.deletions;
    totalAdditions += additions;
    totalDeletions += deletions;
    totalDiagnostics += acc.diagnosticErrors;

    const firstChangedLine =
      operation === "deleted" ? undefined : findFirstChangedLine(resolvedDiff);
    const previousBaseName = acc.previousPath
      ? splitNameAndDir(acc.previousPath).baseName
      : undefined;

    entries.push({
      rawPath: acc.rawPath,
      relPath: acc.relPath,
      shortPath,
      baseName,
      dirName,
      ...(acc.previousPath ? { previousPath: acc.previousPath } : {}),
      ...(previousBaseName ? { previousBaseName } : {}),
      operation,
      additions,
      deletions,
      editCount: Math.max(1, acc.editCount),
      diagnosticErrors: acc.diagnosticErrors,
      diagnosticWarnings: acc.diagnosticWarnings,
      ...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
      ...(resolvedDiff && operation !== "deleted" ? { diff: resolvedDiff } : {}),
      contributors: [...acc.contributors.values()],
    });
  }

  return {
    entries,
    totalAdditions,
    totalDeletions,
    addedCount,
    modifiedCount,
    deletedCount,
    movedCount,
    totalDiagnostics,
    directoryCount: directories.size,
  };
}

export interface DescendantSessionRef {
  readonly id: string;
  readonly label: string;
}

export interface DescendantSessionsCache {
  sig: string;
  items: readonly DescendantSessionRef[];
  rootId?: string | null;
  sessionsRef?: ReadonlyArray<unknown>;
  childIdsByParentRef?: unknown;
}

export interface ChangedFileBatchesCache {
  sig: string;
  batches: readonly ChangedFileSourceBatch[];
}

export const EMPTY_DESCENDANT_SESSIONS: readonly DescendantSessionRef[] = Object.freeze([]);
export const EMPTY_CHANGED_FILE_BATCHES: readonly ChangedFileSourceBatch[] = Object.freeze([]);

/**
 * Stabilized Zustand selector helper for descendant sessions of `rootId`.
 * Always resets `cache` and returns `EMPTY_DESCENDANT_SESSIONS` when empty/inactive
 * so React 19 `useSyncExternalStore` never sees unstable `[]` allocations (React #185).
 */
export function selectStabilizedDescendantSessions(
  rootId: string | null | undefined,
  sessions: ReadonlyArray<{
    readonly id: string;
    readonly parentSessionId?: string;
    readonly title?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }>,
  cache: DescendantSessionsCache,
  childIdsByParent?: Readonly<Record<string, readonly string[]>>,
  sessionsById?: Readonly<
    Record<
      string,
      {
        readonly id: string;
        readonly parentSessionId?: string;
        readonly title?: string;
        readonly metadata?: Readonly<Record<string, unknown>>;
      }
    >
  >,
): readonly DescendantSessionRef[] {
  if (!rootId) {
    cache.sig = "";
    cache.rootId = null;
    cache.sessionsRef = sessions;
    cache.childIdsByParentRef = childIdsByParent;
    cache.items = EMPTY_DESCENDANT_SESSIONS;
    return EMPTY_DESCENDANT_SESSIONS;
  }

  // O(1) fast path when parent-child topology is unchanged and this root has no descendants.
  if (
    childIdsByParent &&
    cache.rootId === rootId &&
    cache.childIdsByParentRef === childIdsByParent &&
    cache.items === EMPTY_DESCENDANT_SESSIONS &&
    !childIdsByParent[rootId]
  ) {
    return EMPTY_DESCENDANT_SESSIONS;
  }

  if (cache.rootId === rootId && cache.sessionsRef === sessions) {
    return cache.items;
  }

  const found: DescendantSessionRef[] = [];
  const seen = new Set<string>([rootId]);
  const queue = [rootId];

  if (childIdsByParent && sessionsById) {
    for (let h = 0; h < queue.length; h++) {
      const childIds = childIdsByParent[queue[h]!];
      if (!childIds) continue;
      for (const cid of childIds) {
        if (seen.has(cid)) continue;
        seen.add(cid);
        const c = sessionsById[cid];
        const agentName =
          typeof c?.metadata?.agentName === "string" &&
          c.metadata.agentName.trim()
            ? c.metadata.agentName.trim()
            : undefined;
        found.push({
          id: cid,
          label: agentName ?? c?.title ?? cid.slice(0, 8),
        });
        queue.push(cid);
      }
    }
  } else {
    const byParent = new Map<
      string,
      Array<{ id: string; title?: string; agentName?: string }>
    >();
    for (const item of sessions) {
      if (!item.parentSessionId) continue;
      let list = byParent.get(item.parentSessionId);
      if (!list) {
        list = [];
        byParent.set(item.parentSessionId, list);
      }
      const agentName =
        typeof item.metadata?.agentName === "string" &&
        item.metadata.agentName.trim()
          ? item.metadata.agentName.trim()
          : undefined;
      list.push({
        id: item.id,
        title: item.title,
        ...(agentName ? { agentName } : {}),
      });
    }

    for (let h = 0; h < queue.length; h++) {
      const children = byParent.get(queue[h]!);
      if (!children) continue;
      for (const c of children) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        found.push({
          id: c.id,
          label: c.agentName ?? c.title ?? c.id.slice(0, 8),
        });
        queue.push(c.id);
      }
    }
  }

  cache.rootId = rootId;
  cache.sessionsRef = sessions;
  cache.childIdsByParentRef = childIdsByParent;

  if (found.length === 0) {
    cache.sig = "";
    cache.items = EMPTY_DESCENDANT_SESSIONS;
    return EMPTY_DESCENDANT_SESSIONS;
  }

  const sig = found.map((f) => `${f.id}:${f.label}`).join("|");
  if (sig === cache.sig) {
    return cache.items;
  }
  cache.sig = sig;
  cache.items = found;
  return found;
}

/**
 * Stabilized Zustand selector helper for descendant session changed-file batches.
 * Always resets `cache` and returns `EMPTY_CHANGED_FILE_BATCHES` when empty
 * so switching from a team session to a non-team session never triggers React #185.
 */
export function selectStabilizedChildSessionBatches(
  descendantSessions: readonly DescendantSessionRef[],
  messagesBySession: Readonly<
    Record<
      string,
      | ReadonlyArray<{
          readonly id: string;
          readonly changedFiles: readonly string[];
          readonly toolCalls: readonly ToolCallItem[];
        }>
      | undefined
    >
  >,
  cache: ChangedFileBatchesCache,
): readonly ChangedFileSourceBatch[] {
  if (descendantSessions.length === 0) {
    cache.sig = "";
    cache.batches = EMPTY_CHANGED_FILE_BATCHES;
    return EMPTY_CHANGED_FILE_BATCHES;
  }

  let sig = "";
  for (const d of descendantSessions) {
    const childMsgs = messagesBySession[d.id];
    if (!childMsgs || childMsgs.length === 0) continue;
    for (const m of childMsgs) {
      if (m.changedFiles.length > 0 || m.toolCalls.length > 0) {
        let doneTools = 0;
        for (const tc of m.toolCalls) {
          if (tc.status === "done") doneTools++;
        }
        sig += `${d.id}:${m.id}:${m.changedFiles.join(",")}:${m.toolCalls.length}:${doneTools}|`;
      }
    }
  }

  if (!sig) {
    cache.sig = "";
    cache.batches = EMPTY_CHANGED_FILE_BATCHES;
    return EMPTY_CHANGED_FILE_BATCHES;
  }

  if (sig === cache.sig) {
    return cache.batches;
  }

  const next: ChangedFileSourceBatch[] = [];
  for (const d of descendantSessions) {
    const childMsgs = messagesBySession[d.id];
    if (!childMsgs || childMsgs.length === 0) continue;
    const files = childMsgs.flatMap((m) => m.changedFiles);
    const toolCalls = childMsgs.flatMap((m) => m.toolCalls);
    if (files.length > 0 || toolCalls.length > 0) {
      next.push({
        sessionId: d.id,
        changedFiles: files,
        toolCalls,
        contributor: { sessionId: d.id, label: d.label },
      });
    }
  }

  const resolved = next.length > 0 ? next : EMPTY_CHANGED_FILE_BATCHES;
  cache.sig = sig;
  cache.batches = resolved;
  return resolved;
}

/**
 * Stabilized Zustand selector helper for isolated-worktree agent changed-file batches.
 */
export function selectStabilizedAgentIsolationBatches(
  activeSessionId: string | null | undefined,
  agents: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly parentSessionId?: string;
    readonly childSessionId?: string;
    readonly isolation?: { readonly changedFiles?: readonly string[] } | null;
  }>,
  cache: ChangedFileBatchesCache,
): readonly ChangedFileSourceBatch[] {
  if (!activeSessionId) {
    cache.sig = "";
    cache.batches = EMPTY_CHANGED_FILE_BATCHES;
    return EMPTY_CHANGED_FILE_BATCHES;
  }

  const matching = agents.filter(
    (a) =>
      a.parentSessionId === activeSessionId &&
      Boolean(a.isolation?.changedFiles && a.isolation.changedFiles.length > 0),
  );

  if (matching.length === 0) {
    cache.sig = "";
    cache.batches = EMPTY_CHANGED_FILE_BATCHES;
    return EMPTY_CHANGED_FILE_BATCHES;
  }

  const sig = matching
    .map((a) => `${a.id}:${a.name}:${(a.isolation?.changedFiles ?? []).join(",")}`)
    .join("|");
  if (sig === cache.sig) {
    return cache.batches;
  }

  const next: ChangedFileSourceBatch[] = matching.map((a) => ({
    sessionId: a.childSessionId ?? a.id,
    changedFiles: a.isolation?.changedFiles ?? EMPTY_CHANGED_FILE_PATHS,
    toolCalls: EMPTY_SUMMARY_TOOL_CALLS,
    contributor: {
      sessionId: a.childSessionId ?? a.id,
      label: a.name || a.id,
    },
  }));
  cache.sig = sig;
  cache.batches = next;
  return next;
}

const EMPTY_CHANGED_FILE_PATHS: readonly string[] = Object.freeze([]);
const EMPTY_SUMMARY_TOOL_CALLS: readonly ToolCallItem[] = Object.freeze([]);
