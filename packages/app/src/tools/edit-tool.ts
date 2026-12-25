import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import type {
  ToolContext,
  ToolDefinition,
  ToolListContext,
  ToolResult,
} from "@mira/tool-api";
import {
  readEffectiveEditConfig,
  resolveEditMode,
  type EditMode,
} from "./edit/mode-resolver.ts";
import {
  applyReplaceEdits,
  parseUnifiedOrApplyPatch,
  type ReplaceEditItem,
} from "./edit/replace-engine.ts";
import { buildEditToolDefinition } from "./edit/schemas.ts";
import { defaultSessionFileLedger } from "./file-ledger.ts";
import {
  commitFileMutations,
  formatPostWriteDiagnostics,
  type StagedFileMutation,
} from "./file-pipeline.ts";
import {
  applyHashlineOps,
  buildUnifiedDiff,
  computeContentTag,
  EOF_LINE_SENTINEL,
  parseHashlinePatch,
  type HashlineEditOp,
} from "./hashline.ts";
import { defaultWorkspaceFileIndex } from "./workspace-index.ts";

export {
  DEFAULT_TOOLS_EDIT_CONFIG,
  readEffectiveEditConfig,
  resolveEditMode,
  type ConfiguredEditMode,
  type EditMode,
  type EnforceSeenLinesMode,
  type ToolsEditConfig,
} from "./edit/mode-resolver.ts";
export {
  applyReplaceEdits,
  parseUnifiedOrApplyPatch,
  type ApplyReplaceResult,
  type ReplaceEditItem,
} from "./edit/replace-engine.ts";
export { buildEditToolDefinition } from "./edit/schemas.ts";

/**
 * Maximum inline unified-diff characters sent back into the LLM `ToolResult`
 * per edited file. Larger diffs are truncated with head+tail preservation while
 * storing the complete diff in `details.fullOutput` for lossless UI cards.
 */
export const MAX_EDIT_LLM_DIFF_CHARS = 3_200;
const MAX_EDIT_DETAIL_OUTPUT_CHARS = 24_000;

export function truncateEditUnifiedDiffForLlm(
  diff: string,
  maxChars = MAX_EDIT_LLM_DIFF_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  if (!diff || diff.length <= maxChars) {
    return { text: diff, truncated: false };
  }
  const headBudget = Math.floor(maxChars * 0.65);
  const tailBudget = Math.max(400, maxChars - headBudget);

  let headEnd = headBudget;
  const headNl = diff.lastIndexOf("\n", headBudget);
  if (headNl > Math.floor(headBudget * 0.4)) {
    headEnd = headNl;
  }

  let tailStart = diff.length - tailBudget;
  const tailNl = diff.indexOf("\n", tailStart);
  if (tailNl >= 0 && tailNl < diff.length - Math.floor(tailBudget * 0.3)) {
    tailStart = tailNl + 1;
  }

  const omittedSegment = diff.slice(headEnd, tailStart);
  const omittedLines = omittedSegment.split("\n").length;
  return {
    text: `${diff.slice(0, headEnd)}\n... [${omittedLines} diff lines omitted from tool output to save context; file updated on disk] ...\n${diff.slice(tailStart)}`,
    truncated: true,
  };
}

/** Default static definition (hashline variant) exported for backward compatibility. */
export const EDIT_TOOL_DEFINITION: ToolDefinition =
  buildEditToolDefinition("hashline");

export function resolveEditToolDefinition(
  listCtx?: ToolListContext,
  kernel?: Kernel,
): ToolDefinition {
  const cfg = readEffectiveEditConfig(kernel, listCtx?.cwd);
  const mode: EditMode = resolveEditMode(listCtx?.model, cfg);
  return buildEditToolDefinition(mode);
}

function extractSessionId(ctx?: ToolContext): string | undefined {
  const sid = ctx?.metadata?.sessionId;
  return typeof sid === "string" && sid.trim().length > 0
    ? sid.trim()
    : undefined;
}

function extractFirstString(
  args: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

function isReplaceEditArray(rawEdits: readonly unknown[]): boolean {
  return rawEdits.some(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      ("old_string" in (item as Record<string, unknown>) ||
        "oldText" in (item as Record<string, unknown>) ||
        "new_string" in (item as Record<string, unknown>) ||
        "newText" in (item as Record<string, unknown>)),
  );
}

function normalizeReplaceItems(
  args: Readonly<Record<string, unknown>>,
): ReplaceEditItem[] | null {
  if (Array.isArray(args.edits) && args.edits.length > 0 && isReplaceEditArray(args.edits)) {
    const out: ReplaceEditItem[] = [];
    for (const raw of args.edits) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const oldString =
        typeof rec.old_string === "string"
          ? rec.old_string
          : typeof rec.oldText === "string"
            ? rec.oldText
            : undefined;
      const newString =
        typeof rec.new_string === "string"
          ? rec.new_string
          : typeof rec.newText === "string"
            ? rec.newText
            : undefined;
      if (oldString === undefined || newString === undefined) {
        throw new Error(
          'Each item in `edits` must include string `old_string` and `new_string`.',
        );
      }
      out.push({
        oldString,
        newString,
        ...(rec.replace_all === true || rec.replaceAll === true
          ? { replaceAll: true }
          : {}),
      });
    }
    return out;
  }

  const singleOld = extractFirstString(args, ["old_string", "oldText"]);
  const singleNew = extractFirstString(args, ["new_string", "newText"]);
  if (singleOld !== undefined && singleNew !== undefined) {
    return [
      {
        oldString: singleOld,
        newString: singleNew,
        ...(args.replace_all === true || args.replaceAll === true
          ? { replaceAll: true }
          : {}),
      },
    ];
  }

  return null;
}

function normalizeStructuredHashlineEdits(rawEdits: unknown[]): HashlineEditOp[] {
  const ops: HashlineEditOp[] = [];
  for (const item of rawEdits) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawOp = typeof rec.op === "string" ? rec.op.toLowerCase() : "put";
    const op: "put" | "cut" | "insert" =
      rawOp === "cut" ? "cut" : rawOp === "insert" ? "insert" : "put";
    const startLine =
      typeof rec.start === "number"
        ? Math.floor(rec.start)
        : typeof rec.line === "number"
          ? Math.floor(rec.line)
          : -1;
    const endLine =
      typeof rec.end === "number" ? Math.floor(rec.end) : startLine;
    if (startLine < (op === "insert" ? 0 : 1)) {
      throw new Error(`Invalid edit line number: ${String(startLine)}`);
    }
    const content =
      typeof rec.content === "string"
        ? rec.content
        : typeof rec.text === "string"
          ? rec.text
          : "";
    const lines =
      op === "cut"
        ? []
        : content.length === 0
          ? []
          : content.replace(/\r\n/g, "\n").split("\n");
    ops.push({
      op,
      startLine,
      endLine,
      ...(op === "insert" ? { insertPos: "after" as const } : {}),
      lines,
    });
  }
  return ops;
}

async function resolveExistingEditPath(
  baseDir: string,
  rawPath: string,
  signal?: AbortSignal,
): Promise<{
  readonly absPath: string;
  readonly displayPath: string;
  readonly resolvedNote?: string;
}> {
  const res = await defaultWorkspaceFileIndex.resolveTargetPath(
    baseDir,
    rawPath,
    { ...(signal ? { signal } : {}) },
  );
  if (res.kind === "exact" && res.absPath && res.displayPath) {
    return { absPath: res.absPath, displayPath: res.displayPath };
  }
  if (res.kind === "unique-suffix" && res.absPath && res.displayPath) {
    return {
      absPath: res.absPath,
      displayPath: res.displayPath,
      resolvedNote: `Resolved "${rawPath}" -> "${res.displayPath}"`,
    };
  }
  if (res.kind === "ambiguous" && res.candidates) {
    throw new Error(
      `Ambiguous path "${rawPath}" matches multiple workspace files:\n${res.candidates
        .map((c) => `  - ${c}`)
        .join("\n")}\nPass the full relative path.`,
    );
  }
  const relFallback = path.relative(baseDir, path.resolve(baseDir, rawPath));
  const displayFallback = relFallback.startsWith("..")
    ? path.resolve(baseDir, rawPath)
    : relFallback;
  const suggestionText =
    res.suggestions && res.suggestions.length > 0
      ? `\nDid you mean:\n${res.suggestions.map((s) => `  - ${s}`).join("\n")}`
      : "";
  throw new Error(`File not found: ${displayFallback}${suggestionText}`);
}

function toDisplayPath(baseDir: string, absPath: string): string {
  const rel = path.relative(baseDir, absPath) || path.basename(absPath);
  return rel.startsWith("..") ? absPath : rel.replace(/\\/g, "/");
}

function checkSeenLinesPolicy(params: {
  readonly mode: "off" | "warn" | "strict";
  readonly sessionId?: string;
  readonly absPath: string;
  readonly displayPath: string;
  readonly currentTag: string;
  readonly ranges: readonly { readonly start: number; readonly end: number }[];
  readonly notesOut: string[];
}): void {
  if (params.mode === "off" || !params.sessionId || params.ranges.length === 0) {
    return;
  }
  const check = defaultSessionFileLedger.checkSeenRanges(
    params.sessionId,
    params.absPath,
    params.currentTag,
    params.ranges,
  );
  if (check.ok) return;

  const rangeStr = check.unseenRanges
    .slice(0, 4)
    .map((r) => (r.start === r.end ? `${r.start}` : `${r.start}-${r.end}`))
    .join(", ");
  const msg = `Edited lines (${rangeStr}) in "${params.displayPath}" were not read in this session under current tag #${params.currentTag}.`;
  if (params.mode === "strict") {
    throw new Error(`${msg} Read or grep those lines before editing.`);
  }
  params.notesOut.push(`Note: ${msg}`);
}

interface StagedDiffSummary {
  readonly mutation: StagedFileMutation;
  readonly summaryHeader: string;
  readonly unifiedDiff?: string;
}

/**
 * Extract all filesystem target paths that `executeEditTool` would touch for `args`,
 * resolved against `cwd` identically to `executeEditTool` (`baseDir = path.resolve(cwd)`).
 * Shared with `createIsolationBoundaryHook` so pre-execution checks and actual edits
 * cannot diverge when relative patch headers accompany an absolute `args.path`.
 */
export function extractEditTargetPaths(
  args: Readonly<Record<string, unknown>> | undefined,
  cwd: string,
): readonly string[] {
  if (!args) return [];
  const baseDir = path.resolve(cwd);
  const seen = new Set<string>();
  const targets: string[] = [];
  const pushTarget = (raw: string | undefined): void => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(baseDir, trimmed);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      targets.push(resolved);
    }
  };

  const topPath = extractFirstString(args, [
    "path",
    "file_path",
    "filePath",
    "target_file",
  ])?.trim();

  if (normalizeReplaceItems(args) !== null) {
    pushTarget(topPath);
    return targets;
  }

  const rawPatchStr = extractFirstString(args, ["patch", "input", "diff"]);
  const looksLikeHashline =
    typeof rawPatchStr === "string" &&
    (/^\s*\[[^\]\r\n]+\]\s*$/m.test(rawPatchStr) ||
      /^\s*(?:PUT|CUT|INSERT|MV|REM)\b/im.test(rawPatchStr));

  if (
    typeof rawPatchStr === "string" &&
    rawPatchStr.trim().length > 0 &&
    !looksLikeHashline
  ) {
    pushTarget(topPath);
    for (const up of parseUnifiedOrApplyPatch(rawPatchStr, topPath)) {
      pushTarget(up.path);
      pushTarget(up.moveTo);
    }
    return targets;
  }

  pushTarget(topPath);
  if (typeof rawPatchStr === "string" && rawPatchStr.trim().length > 0) {
    try {
      for (const block of parseHashlinePatch(rawPatchStr)) {
        pushTarget(block.path ?? topPath);
        pushTarget(block.moveTo);
      }
    } catch {
      const headerRe = /^\s*\[([^\]#\r\n]+)(?:#[a-zA-Z0-9]+)?\]\s*$/gm;
      let m: RegExpExecArray | null = headerRe.exec(rawPatchStr);
      while (m) {
        pushTarget(m[1]);
        m = headerRe.exec(rawPatchStr);
      }
      const mvRe = /^\s*MV\s+([^\r\n]+)$/gm;
      let mv: RegExpExecArray | null = mvRe.exec(rawPatchStr);
      while (mv) {
        pushTarget(mv[1]);
        mv = mvRe.exec(rawPatchStr);
      }
    }
  }
  return targets;
}

export async function executeEditTool(
  args: Readonly<Record<string, unknown>>,
  ctx?: ToolContext,
  kernel?: Kernel,
): Promise<ToolResult> {
  const isEn = isEnglishUiLanguage(
    kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
  );
  const baseDir = ctx?.cwd ? path.resolve(ctx.cwd) : process.cwd();
  const sessionId = extractSessionId(ctx);
  const editCfg = readEffectiveEditConfig(kernel, baseDir);
  const topPath = extractFirstString(args, [
    "path",
    "file_path",
    "filePath",
    "target_file",
  ])?.trim();
  const topTag = typeof args.tag === "string" ? args.tag.trim() : undefined;

  const stagedSummaries: StagedDiffSummary[] = [];
  const repairNotes: string[] = [];

  try {
    // Route 1: `replace` payload (`old_string`/`new_string` or `edits: [{ old_string, new_string }]`)
    const replaceItems = normalizeReplaceItems(args);
    if (replaceItems !== null) {
      if (!topPath) {
        return {
          content: [{ type: "text", text: 'Missing required parameter "path".' }],
          isError: true,
        };
      }

      const literalAbs = path.resolve(baseDir, topPath);
      const isCreateNew =
        !fs.existsSync(literalAbs) &&
        replaceItems.length === 1 &&
        replaceItems[0]!.oldString === "";

      if (isCreateNew) {
        const newContent = replaceItems[0]!.newString;
        const newTag = computeContentTag(newContent);
        const displayPath = toDisplayPath(baseDir, literalAbs);
        const newLines =
          newContent.length === 0
            ? []
            : newContent.replace(/\r\n/g, "\n").split("\n");
        const { diff, additions } = buildUnifiedDiff(displayPath, [], newLines);
        stagedSummaries.push({
          mutation: {
            operation: "create",
            absPath: literalAbs,
            displayPath,
            newContent,
            newTag,
          },
          summaryHeader: `[${displayPath}#${newTag}] (created, +${additions} -0)`,
          unifiedDiff: diff,
        });
      } else {
        const resolved = await resolveExistingEditPath(
          baseDir,
          topPath,
          ctx?.signal,
        );
        if (resolved.resolvedNote) repairNotes.push(resolved.resolvedNote);
        const original = fs.readFileSync(resolved.absPath, "utf8");
        const applied = applyReplaceEdits(
          resolved.displayPath,
          original,
          replaceItems,
          { fuzzyMatch: editCfg.fuzzyMatch },
        );
        for (const r of applied.autoRepairs) repairNotes.push(r);
        checkSeenLinesPolicy({
          mode: editCfg.enforceSeenLines,
          ...(sessionId ? { sessionId } : {}),
          absPath: resolved.absPath,
          displayPath: resolved.displayPath,
          currentTag: applied.oldTag,
          ranges: applied.touchedRanges,
          notesOut: repairNotes,
        });
        stagedSummaries.push({
          mutation: {
            operation: "update",
            absPath: resolved.absPath,
            displayPath: resolved.displayPath,
            oldContent: original,
            newContent: applied.newContent,
            newTag: applied.newTag,
          },
          summaryHeader: `[${resolved.displayPath}#${applied.newTag}] (+${applied.additions} -${applied.deletions})`,
          unifiedDiff: applied.unifiedDiff,
        });
      }
    } else {
      const rawPatchStr = extractFirstString(args, ["patch", "input", "diff"]);

      // Route 2: Unified Diff or `*** Update File:` / `*** Add File:` / `*** Delete File:` envelope
      const looksLikeHashline =
        typeof rawPatchStr === "string" &&
        (/^\s*\[[^\]\r\n]+\]\s*$/m.test(rawPatchStr) ||
          /^\s*(?:PUT|CUT|INSERT|MV|REM)\b/im.test(rawPatchStr));

      if (
        typeof rawPatchStr === "string" &&
        rawPatchStr.trim().length > 0 &&
        !looksLikeHashline
      ) {
        const unifiedPatches = parseUnifiedOrApplyPatch(rawPatchStr, topPath);
        if (unifiedPatches.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? "Unrecognized patch format. Provide a `[path#TAG]` hashline patch, `old_string`/`new_string`, or a unified diff (`@@ ... @@`)."
                  : "无法识别的补丁格式。请提供 `[path#TAG]` hashline 补丁、`old_string`/`new_string`，或统一 diff（`@@ ... @@`）。",
              },
            ],
            isError: true,
          };
        }

        for (const up of unifiedPatches) {
          if (up.operation === "create") {
            const absPath = path.resolve(baseDir, up.path);
            const displayPath = toDisplayPath(baseDir, absPath);
            const lines = up.createLines ?? [];
            const newContent = lines.length > 0 ? `${lines.join("\n")}\n` : "";
            const newTag = computeContentTag(newContent);
            const { diff, additions } = buildUnifiedDiff(displayPath, [], lines);
            stagedSummaries.push({
              mutation: {
                operation: "create",
                absPath,
                displayPath,
                newContent,
                newTag,
              },
              summaryHeader: `[${displayPath}#${newTag}] (created, +${additions} -0)`,
              unifiedDiff: diff,
            });
            continue;
          }

          const resolved = await resolveExistingEditPath(
            baseDir,
            up.path,
            ctx?.signal,
          );
          if (resolved.resolvedNote) repairNotes.push(resolved.resolvedNote);
          const original = fs.readFileSync(resolved.absPath, "utf8");

          if (up.operation === "delete") {
            stagedSummaries.push({
              mutation: {
                operation: "delete",
                absPath: resolved.absPath,
                displayPath: resolved.displayPath,
                oldContent: original,
              },
              summaryHeader: `[${resolved.displayPath}] (deleted)`,
            });
            continue;
          }

          const hunkReplacements: ReplaceEditItem[] = up.hunks.map((h) => ({
            oldString: h.oldLines.join("\n"),
            newString: h.newLines.join("\n"),
          }));

          const destAbs = up.moveTo
            ? path.resolve(baseDir, up.moveTo)
            : resolved.absPath;
          const destDisplay = toDisplayPath(baseDir, destAbs);

          if (hunkReplacements.length === 0 && up.moveTo) {
            const tag = computeContentTag(original);
            stagedSummaries.push({
              mutation: {
                operation: "move",
                absPath: destAbs,
                displayPath: destDisplay,
                previousAbsPath: resolved.absPath,
                previousDisplayPath: resolved.displayPath,
                oldContent: original,
                newContent: original,
                newTag: tag,
              },
              summaryHeader: `[${resolved.displayPath} -> ${destDisplay}#${tag}] (moved)`,
            });
            continue;
          }

          const applied = applyReplaceEdits(
            destDisplay,
            original,
            hunkReplacements,
            { fuzzyMatch: editCfg.fuzzyMatch },
          );
          for (const r of applied.autoRepairs) repairNotes.push(r);
          stagedSummaries.push({
            mutation: {
              operation: up.moveTo ? "move" : "update",
              absPath: destAbs,
              displayPath: destDisplay,
              ...(up.moveTo
                ? {
                    previousAbsPath: resolved.absPath,
                    previousDisplayPath: resolved.displayPath,
                  }
                : {}),
              oldContent: original,
              newContent: applied.newContent,
              newTag: applied.newTag,
            },
            summaryHeader: up.moveTo
              ? `[${resolved.displayPath} -> ${destDisplay}#${applied.newTag}] (+${applied.additions} -${applied.deletions})`
              : `[${destDisplay}#${applied.newTag}] (+${applied.additions} -${applied.deletions})`,
            unifiedDiff: applied.unifiedDiff,
          });
        }
      } else {
        // Route 3: Hashline Patch (Compact v2 or Legacy v1) OR Structured Hashline `edits`
        let blocks: {
          readonly path: string;
          readonly tag?: string;
          readonly moveTo?: string;
          readonly removeFile?: boolean;
          readonly ops: readonly HashlineEditOp[];
        }[];

        if (rawPatchStr && rawPatchStr.trim().length > 0) {
          const parsed = parseHashlinePatch(rawPatchStr);
          if (parsed.length === 0) {
            return {
              content: [{ type: "text", text: isEn ? "Empty hashline patch." : "hashline 补丁为空。" }],
              isError: true,
            };
          }
          blocks = parsed.map((b) => {
            const resolvedPath = b.path ?? topPath;
            if (!resolvedPath) {
              throw new Error(
                "Missing target file path. Include a `[path#TAG]` header or pass `path`.",
              );
            }
            return {
              path: resolvedPath,
              ...(b.tag ?? topTag ? { tag: b.tag ?? topTag } : {}),
              ...(b.moveTo ? { moveTo: b.moveTo } : {}),
              ...(b.removeFile ? { removeFile: true } : {}),
              ops: b.ops,
            };
          });
        } else if (Array.isArray(args.edits) && args.edits.length > 0) {
          if (!topPath) {
            return {
              content: [
                { type: "text", text: 'Missing required parameter "path".' },
              ],
              isError: true,
            };
          }
          blocks = [
            {
              path: topPath,
              ...(topTag ? { tag: topTag } : {}),
              ops: normalizeStructuredHashlineEdits(args.edits),
            },
          ];
        } else {
          return {
            content: [
              {
                type: "text",
                text: 'Missing required edit parameters (`patch` or `path` + `old_string`/`new_string`).',
              },
            ],
            isError: true,
          };
        }

        const sharedRegisters = new Map<string, readonly string[]>();

        for (const block of blocks) {
          const resolved = await resolveExistingEditPath(
            baseDir,
            block.path,
            ctx?.signal,
          );
          if (resolved.resolvedNote) repairNotes.push(resolved.resolvedNote);
          const original = fs.readFileSync(resolved.absPath, "utf8");
          const actualTag = computeContentTag(original);

          if (block.removeFile) {
            if (block.tag && block.tag.toUpperCase() !== actualTag) {
              throw new Error(
                `Stale content tag for "${resolved.displayPath}": expected #${block.tag.toUpperCase()}, current file is #${actualTag}. Re-read before deleting.`,
              );
            }
            stagedSummaries.push({
              mutation: {
                operation: "delete",
                absPath: resolved.absPath,
                displayPath: resolved.displayPath,
                oldContent: original,
              },
              summaryHeader: `[${resolved.displayPath}] (deleted)`,
            });
            continue;
          }

          const destAbs = block.moveTo
            ? path.resolve(baseDir, block.moveTo)
            : resolved.absPath;
          const destDisplay = toDisplayPath(baseDir, destAbs);

          if (block.ops.length === 0 && block.moveTo) {
            if (block.tag && block.tag.toUpperCase() !== actualTag) {
              throw new Error(
                `Stale content tag for "${resolved.displayPath}": expected #${block.tag.toUpperCase()}, current file is #${actualTag}.`,
              );
            }
            stagedSummaries.push({
              mutation: {
                operation: "move",
                absPath: destAbs,
                displayPath: destDisplay,
                previousAbsPath: resolved.absPath,
                previousDisplayPath: resolved.displayPath,
                oldContent: original,
                newContent: original,
                newTag: actualTag,
              },
              summaryHeader: `[${resolved.displayPath} -> ${destDisplay}#${actualTag}] (moved)`,
            });
            continue;
          }

          const seenTargetRanges = block.ops
            .filter(
              (op) =>
                op.startLine >= 1 && op.startLine !== EOF_LINE_SENTINEL,
            )
            .map((op) => ({
              start: op.startLine,
              end: Math.max(op.startLine, op.endLine),
            }));

          const applied = applyHashlineOps(
            destDisplay,
            original,
            block.tag,
            block.ops,
            { registers: sharedRegisters },
          );
          if (applied.autoRepairs) {
            for (const r of applied.autoRepairs) repairNotes.push(r);
          }

          checkSeenLinesPolicy({
            mode: editCfg.enforceSeenLines,
            ...(sessionId ? { sessionId } : {}),
            absPath: resolved.absPath,
            displayPath: resolved.displayPath,
            currentTag: applied.oldTag,
            ranges: seenTargetRanges,
            notesOut: repairNotes,
          });

          stagedSummaries.push({
            mutation: {
              operation: block.moveTo ? "move" : "update",
              absPath: destAbs,
              displayPath: destDisplay,
              ...(block.moveTo
                ? {
                    previousAbsPath: resolved.absPath,
                    previousDisplayPath: resolved.displayPath,
                  }
                : {}),
              oldContent: original,
              newContent: applied.newContent,
              newTag: applied.newTag,
            },
            summaryHeader: block.moveTo
              ? `[${resolved.displayPath} -> ${destDisplay}#${applied.newTag}] (+${applied.additions} -${applied.deletions})`
              : `[${destDisplay}#${applied.newTag}] (+${applied.additions} -${applied.deletions})`,
            unifiedDiff: applied.unifiedDiff,
          });
        }
      }
    }

    const committed = await commitFileMutations({
      cwd: baseDir,
      ...(sessionId ? { sessionId } : {}),
      toolName: "edit",
      mutations: stagedSummaries.map((s) => s.mutation),
      ...(kernel ? { kernel } : {}),
      runWriteProcessors: editCfg.diagnosticsOnEdit,
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    });

    let anyDiffTruncated = false;
    const fullSummaryBlocks = stagedSummaries.map((s) =>
      s.unifiedDiff ? `${s.summaryHeader}\n${s.unifiedDiff}` : s.summaryHeader,
    );
    const llmSummaryBlocks = stagedSummaries.map((s) => {
      if (!s.unifiedDiff) return s.summaryHeader;
      const trimmedDiff = truncateEditUnifiedDiffForLlm(s.unifiedDiff);
      if (trimmedDiff.truncated) {
        anyDiffTruncated = true;
      }
      return `${s.summaryHeader}\n${trimmedDiff.text}`;
    });

    const postWriteSuffix = formatPostWriteDiagnostics(
      committed.diagnostics,
      [...repairNotes, ...committed.notes],
    );

    const fullOutput = postWriteSuffix
      ? `${fullSummaryBlocks.join("\n\n")}\n\n${postWriteSuffix}`
      : fullSummaryBlocks.join("\n\n");
    const llmOutput = postWriteSuffix
      ? `${llmSummaryBlocks.join("\n\n")}\n\n${postWriteSuffix}`
      : llmSummaryBlocks.join("\n\n");

    return {
      content: [{ type: "text", text: llmOutput }],
      ...(anyDiffTruncated
        ? {
            details: {
              fullOutput:
                fullOutput.length <= MAX_EDIT_DETAIL_OUTPUT_CHARS
                  ? fullOutput
                  : fullOutput.slice(0, MAX_EDIT_DETAIL_OUTPUT_CHARS),
            },
          }
        : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: message }],
      isError: true,
    };
  }
}
