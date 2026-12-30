import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type { Kernel } from "@mira/kernel";
import type { ToolContext, ToolDefinition, ToolResult } from "@mira/tool-api";
import { defaultSessionFileLedger } from "./file-ledger.ts";
import {
  isGlobPatternConfinedForUntrusted,
  isReadPathConfinedToWorktree,
} from "../secretary/external-intake-guard.ts";
import { computeContentTag, formatHashLine } from "./hashline.ts";
import { parseInternalUrl, readVirtualUrlText } from "./internal-url.ts";
import { defaultWorkspaceFileIndex } from "./workspace-index.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_GREP_LIMIT = 100;
export const MAX_GREP_BYTES = 50 * 1024;

export const GREP_TOOL_DEFINITION: ToolDefinition = {
  name: "grep",
  description:
    "Search files or virtual URLs (`proc://spill/<id>`, `git://diff`, `pr://<n>`) via ripgrep, returning `[path#TAG]` + `line:hash|content` anchors usable in `edit`.",
  inputSchema: {
    type: "object",
    required: ["pattern"],
    properties: {
      pattern: { type: "string", description: "Regex (or literal when `literal: true`)." },
      path: { type: "string", description: "`;`-separated path(s) or virtual URL(s)." },
      glob: { type: "string", description: "`;`-separated globs (`!pattern` excludes)." },
      ignoreCase: { type: "boolean" },
      literal: { type: "boolean" },
      multiline: { type: "boolean" },
      context: { type: "integer" },
      limit: { type: "integer", description: `Max matches (default ${DEFAULT_GREP_LIMIT}).` },
      skip: { type: "integer" },
    },
  },
  annotations: {
    title: "Grep",
    readOnlyHint: true,
  },
  toolClass: "read-only",
};

function splitMulti(raw: string): string[] {
  return raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function splitGlobs(raw: string): string[] {
  return raw
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface RawMatchRow {
  readonly relPath: string;
  readonly absPath?: string;
  readonly lineNumber: number;
  readonly content: string;
  readonly isContext: boolean;
}

function parseRgLine(
  rawLine: string,
  baseDir: string,
): RawMatchRow | null {
  if (rawLine === "--") return null;
  // ripgrep emits `file:line:text` for matches and `file-line-text` for context lines (`-C`)
  const m = /^(.+?)([:\-])(\d+)\2(.*)$/.exec(rawLine);
  if (!m) return null;
  const rawFile = m[1]!;
  const sep = m[2]!;
  const lineNum = Number.parseInt(m[3]!, 10);
  if (!Number.isFinite(lineNum) || lineNum < 1) return null;
  const absPath = path.resolve(baseDir, rawFile);
  const rel = path.relative(baseDir, absPath) || rawFile;
  const displayPath = rel.startsWith("..") ? absPath : rel.replace(/\\/g, "/");
  return {
    relPath: displayPath,
    absPath,
    lineNumber: lineNum,
    content: m[4]!,
    isContext: sep === "-",
  };
}

function searchInMemoryText(params: {
  readonly displayPath: string;
  readonly text: string;
  readonly pattern: string;
  readonly ignoreCase: boolean;
  readonly literal: boolean;
  readonly context: number;
}): RawMatchRow[] {
  const flags = params.ignoreCase ? "i" : "";
  const re = new RegExp(
    params.literal ? escapeRegExp(params.pattern) : params.pattern,
    flags,
  );
  const lines = params.text.replace(/\r\n/g, "\n").split("\n");
  const matchedSet = new Set<number>();
  const contextSet = new Set<number>();

  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i]!)) {
      matchedSet.add(i);
      for (
        let c = Math.max(0, i - params.context);
        c <= Math.min(lines.length - 1, i + params.context);
        c++
      ) {
        if (c !== i) contextSet.add(c);
      }
    }
  }

  const rows: RawMatchRow[] = [];
  const allIndices = [...new Set([...matchedSet, ...contextSet])].sort(
    (a, b) => a - b,
  );
  for (const idx of allIndices) {
    rows.push({
      relPath: params.displayPath,
      lineNumber: idx + 1,
      content: lines[idx] ?? "",
      isContext: !matchedSet.has(idx),
    });
  }
  return rows;
}

export async function executeGrepTool(
  args: Readonly<Record<string, unknown>>,
  ctx?: ToolContext,
  kernel?: Kernel,
): Promise<ToolResult> {
  const pattern = typeof args.pattern === "string" ? args.pattern : "";
  if (!pattern) {
    return {
      content: [
        { type: "text", text: 'Missing required parameter "pattern".' },
      ],
      isError: true,
    };
  }

  const baseDir = ctx?.cwd ? path.resolve(ctx.cwd) : process.cwd();
  const sessionId =
    typeof ctx?.metadata?.sessionId === "string"
      ? ctx.metadata.sessionId
      : undefined;
  const rawPaths = typeof args.path === "string" ? splitMulti(args.path) : [];
  const requestedPaths = rawPaths.length > 0 ? rawPaths : ["."];
  const globs = typeof args.glob === "string" ? splitGlobs(args.glob) : [];
  const ignoreCase = args.ignoreCase === true;
  const literal = args.literal === true;
  const multiline = args.multiline === true;
  const context =
    typeof args.context === "number" &&
    Number.isFinite(args.context) &&
    args.context > 0
      ? Math.min(20, Math.floor(args.context))
      : 0;
  const limit =
    typeof args.limit === "number" &&
    Number.isFinite(args.limit) &&
    args.limit > 0
      ? Math.floor(args.limit)
      : DEFAULT_GREP_LIMIT;
  const skip =
    typeof args.skip === "number" &&
    Number.isFinite(args.skip) &&
    args.skip >= 0
      ? Math.floor(args.skip)
      : 0;

  const virtualTargets: string[] = [];
  const fsTargets: string[] = [];

  if (ctx?.metadata?.untrustedOrigin === true) {
    if (globs.some((g) => !isGlobPatternConfinedForUntrusted(g))) {
      return {
        content: [{ type: "text", text: "Grep glob pattern escapes this session's worktree." }],
        isError: true,
      };
    }
  }

  for (const p of requestedPaths) {
    if (ctx?.metadata?.untrustedOrigin === true) {
      const preCheck = isReadPathConfinedToWorktree(baseDir, p);
      if (!preCheck.ok) {
        return {
          content: [{ type: "text", text: preCheck.reason }],
          isError: true,
        };
      }
    }
    const parsedUrl = parseInternalUrl(p);
    if (parsedUrl && parsedUrl.scheme !== "local") {
      virtualTargets.push(p);
      continue;
    }
    const cleanP =
      parsedUrl?.scheme === "local"
        ? parsedUrl.rest.replace(/^\/+/, "") || "."
        : p;
    const resolved = await defaultWorkspaceFileIndex.resolveTargetPath(
      baseDir,
      cleanP,
      { ...(ctx?.signal ? { signal: ctx.signal } : {}) },
    );
    if (
      (resolved.kind === "exact" || resolved.kind === "unique-suffix") &&
      resolved.absPath
    ) {
      if (ctx?.metadata?.untrustedOrigin === true) {
        const confined = isReadPathConfinedToWorktree(baseDir, resolved.absPath);
        if (!confined.ok) {
          return {
            content: [{ type: "text", text: confined.reason }],
            isError: true,
          };
        }
      }
      fsTargets.push(resolved.absPath);
    } else {
      return {
        content: [
          {
            type: "text",
            text: `Search path not found: ${cleanP}`,
          },
        ],
        isError: true,
      };
    }
  }

  const parsedRows: RawMatchRow[] = [];

  // 1. Search any virtual URL targets in memory
  for (const vUrl of virtualTargets) {
    const snap = await readVirtualUrlText(vUrl, ctx, kernel);
    if (!snap) {
      return {
        content: [
          {
            type: "text",
            text: `Virtual URL cannot be searched or was not found: ${vUrl}`,
          },
        ],
        isError: true,
      };
    }
    try {
      parsedRows.push(
        ...searchInMemoryText({
          displayPath: snap.displayPath,
          text: snap.text,
          pattern,
          ignoreCase,
          literal,
          context,
        }),
      );
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `Invalid grep pattern: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  }

  // 2. Search filesystem targets via `rg` (with pure-JS fallback if `rg` is missing)
  if (fsTargets.length > 0) {
    const rgArgs: string[] = [
      "--line-number",
      "--no-heading",
      "--color=never",
      "--with-filename",
    ];
    if (ctx?.metadata?.untrustedOrigin === true) rgArgs.push("--no-config");
    if (ignoreCase) rgArgs.push("-i");
    if (literal) rgArgs.push("-F");
    if (multiline) rgArgs.push("-U", "--multiline-dotall");
    if (context > 0) rgArgs.push("-C", String(context));
    for (const g of globs) {
      rgArgs.push("--glob", g);
    }
    rgArgs.push("--", pattern, ...fsTargets);

    let rawOutput = "";
    try {
      const { stdout } = await execFileAsync("rg", rgArgs, {
        cwd: baseDir,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        signal: ctx?.signal,
      });
      rawOutput = stdout;
    } catch (err: unknown) {
      const e = err as {
        code?: number | string;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      if (e.code === 1) {
        rawOutput = "";
      } else if (e.code === 2 || (typeof e.stderr === "string" && e.stderr.trim())) {
        return {
          content: [
            {
              type: "text",
              text: `grep error: ${(e.stderr || e.message || String(err)).trim()}`,
            },
          ],
          isError: true,
        };
      } else {
        return {
          content: [
            {
              type: "text",
              text: `grep execution failed: ${e.message ?? String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }

    if (rawOutput.trim().length > 0) {
      for (const rawLine of rawOutput.replace(/\r\n/g, "\n").split("\n")) {
        if (!rawLine) continue;
        const row = parseRgLine(rawLine, baseDir);
        if (row) parsedRows.push(row);
      }
    }
  }

  if (parsedRows.length === 0) {
    return {
      content: [{ type: "text", text: "No matches found." }],
    };
  }

  // Paginate by primary matching lines (`!isContext`) while keeping surrounding context rows attached
  const matchIndices: number[] = [];
  for (let i = 0; i < parsedRows.length; i++) {
    if (!parsedRows[i]!.isContext) {
      matchIndices.push(i);
    }
  }

  const totalMatches = matchIndices.length;
  if (skip >= totalMatches) {
    return {
      content: [
        {
          type: "text",
          text: `No matches after skip=${skip} (total matches: ${totalMatches}).`,
        },
      ],
    };
  }

  const selectedMatchOrder = matchIndices.slice(skip, skip + limit);
  const firstRowIdx =
    context > 0
      ? Math.max(0, (selectedMatchOrder[0] ?? 0) - context)
      : (selectedMatchOrder[0] ?? 0);
  const lastRowIdx =
    context > 0
      ? Math.min(
          parsedRows.length - 1,
          (selectedMatchOrder[selectedMatchOrder.length - 1] ?? 0) + context,
        )
      : (selectedMatchOrder[selectedMatchOrder.length - 1] ?? 0);
  const sliceRows = parsedRows.slice(firstRowIdx, lastRowIdx + 1);

  // Group by file, compute `[path#TAG]` + `line:hash|content`, and record seen ranges in `SessionFileLedger`
  const fileTagCache = new Map<
    string,
    { readonly tag: string; readonly totalLines: number; readonly mtimeMs?: number; readonly size?: number } | null
  >();
  const seenLinesByAbs = new Map<string, number[]>();

  const getFileMeta = (absPath: string | undefined) => {
    if (!absPath) return null;
    if (fileTagCache.has(absPath)) return fileTagCache.get(absPath) ?? null;
    try {
      const stat = fs.statSync(absPath);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) {
        fileTagCache.set(absPath, null);
        return null;
      }
      const text = fs.readFileSync(absPath, "utf8");
      const tag = computeContentTag(text);
      const norm = text.replace(/\r\n/g, "\n");
      const totalLines =
        norm.length === 0
          ? 0
          : (norm.endsWith("\n") ? norm.slice(0, -1) : norm).split("\n").length;
      const info = { tag, totalLines, mtimeMs: stat.mtimeMs, size: stat.size };
      fileTagCache.set(absPath, info);
      return info;
    } catch {
      fileTagCache.set(absPath, null);
      return null;
    }
  };

  const outLines: string[] = [];
  let currentGroupPath: string | undefined;
  let lastLineNumInFile = 0;
  let usedBytes = 0;
  let byteTruncated = false;

  for (const row of sliceRows) {
    if (row.relPath !== currentGroupPath) {
      if (currentGroupPath !== undefined) {
        outLines.push("");
      }
      const meta = getFileMeta(row.absPath);
      const header = meta
        ? `[${row.relPath}#${meta.tag}]`
        : `[${row.relPath}]`;
      outLines.push(header);
      usedBytes += Buffer.byteLength(header, "utf8") + 1;
      currentGroupPath = row.relPath;
      lastLineNumInFile = 0;
    } else if (lastLineNumInFile > 0 && row.lineNumber > lastLineNumInFile + 1) {
      outLines.push("...");
      usedBytes += 4;
    }

    const formatted = formatHashLine(row.lineNumber, row.content);
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
    if (usedBytes + lineBytes > MAX_GREP_BYTES && outLines.length > 2) {
      byteTruncated = true;
      break;
    }
    outLines.push(formatted);
    usedBytes += lineBytes;
    lastLineNumInFile = row.lineNumber;

    if (row.absPath) {
      let arr = seenLinesByAbs.get(row.absPath);
      if (!arr) {
        arr = [];
        seenLinesByAbs.set(row.absPath, arr);
      }
      arr.push(row.lineNumber);
    }
  }

  if (sessionId) {
    for (const [absPath, lineNums] of seenLinesByAbs.entries()) {
      const meta = fileTagCache.get(absPath);
      if (!meta) continue;
      defaultSessionFileLedger.recordSeen({
        sessionId,
        absPath,
        tag: meta.tag,
        totalLines: meta.totalLines,
        ranges: lineNums.map((ln) => ({ start: ln, end: ln })),
        ...(meta.mtimeMs !== undefined ? { mtimeMs: meta.mtimeMs } : {}),
        ...(meta.size !== undefined ? { size: meta.size } : {}),
      });
    }
  }

  const shownEnd = skip + selectedMatchOrder.length;
  if (byteTruncated || shownEnd < totalMatches) {
    outLines.push(
      `\n... showing matches ${skip + 1}-${shownEnd} of ${totalMatches}${byteTruncated ? " (output byte limit reached)" : ""}. Pass \`skip: ${shownEnd}\` to view more.`,
    );
  }

  return {
    content: [{ type: "text", text: outLines.join("\n") }],
  };
}
