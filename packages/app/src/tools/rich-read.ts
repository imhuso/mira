import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import type { Kernel } from "@mira/kernel";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import {
  TOOL_READ_INSPECTOR_POINT,
  type ReadFormatInspector,
  type ReadInspectInput,
  type ToolResult,
} from "@mira/tool-api";
import { buildFileOutlineText } from "./code-outline.ts";
import { computeContentTag, formatHashLine } from "./hashline.ts";

const execFileAsync = promisify(execFile);

const SQLITE_EXTS = new Set([".sqlite", ".sqlite3", ".db"]);
const ARCHIVE_EXTS = new Set([".zip", ".tar", ".tgz"]);

function isTarGz(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".tar.gz");
}

export function isArchivePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (isTarGz(lower)) return true;
  return ARCHIVE_EXTS.has(path.extname(lower));
}

function parseInnerSliceSelector(rawInner: string): {
  readonly entryPath: string;
  readonly raw: boolean;
  readonly outline: boolean;
  readonly ranges: readonly { readonly start: number; readonly end: number }[];
} {
  let working = rawInner.trim();
  let raw = false;
  let outline = false;
  if (/:raw$/i.test(working)) {
    raw = true;
    working = working.slice(0, -4);
  } else if (/:(?:outline|symbols)$/i.test(working)) {
    outline = true;
    working = working.replace(/:(?:outline|symbols)$/i, "");
  }
  const m = /:([0-9,\-]+)$/.exec(working);
  if (!m || m.index <= 0) {
    return { entryPath: working, raw, outline, ranges: [] };
  }
  const entryPath = working.slice(0, m.index);
  const ranges: { start: number; end: number }[] = [];
  for (const seg of m[1]!.split(",").filter(Boolean)) {
    const rm = /^(\d*)-(\d*)$/.exec(seg);
    if (rm) {
      const s = rm[1] ? Math.max(1, Number.parseInt(rm[1], 10)) : 1;
      const e = rm[2]
        ? Math.max(s, Number.parseInt(rm[2], 10))
        : Number.POSITIVE_INFINITY;
      ranges.push({ start: s, end: e });
    } else if (/^\d+$/.test(seg)) {
      const ln = Math.max(1, Number.parseInt(seg, 10));
      ranges.push({ start: ln, end: ln });
    }
  }
  return { entryPath, raw, outline, ranges };
}

function formatSliceWithHashlines(
  label: string,
  content: string,
  parsed: ReturnType<typeof parseInnerSliceSelector>,
): string {
  const tag = computeContentTag(content);
  const norm = content.replace(/\r\n/g, "\n");
  const allLines =
    norm.length === 0
      ? []
      : (norm.endsWith("\n") ? norm.slice(0, -1) : norm).split("\n");
  if (parsed.outline) {
    return buildFileOutlineText(label, tag, allLines);
  }
  const ranges =
    parsed.ranges.length > 0
      ? parsed.ranges
      : [{ start: 1, end: Math.min(allLines.length, 500) }];
  const out: string[] = [`[${label}#${tag}] (${allLines.length} lines)`];
  for (let i = 0; i < ranges.length; i++) {
    if (i > 0) out.push("...");
    const r = ranges[i]!;
    const end = Math.min(allLines.length, r.end);
    for (let ln = Math.max(1, r.start); ln <= end; ln++) {
      const lineText = allLines[ln - 1] ?? "";
      out.push(parsed.raw ? lineText : formatHashLine(ln, lineText));
    }
  }
  return out.join("\n");
}

async function readSqliteFile(
  absPath: string,
  displayPath: string,
  sqlQuery?: string,
  signal?: AbortSignal,
  isEn = false,
): Promise<ToolResult> {
  try {
    const isSelectOnly =
      !sqlQuery || /^\s*(select|pragma|with)\b/i.test(sqlQuery.trim());
    if (!isSelectOnly) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "SQLite read tool only allows read-only SELECT/PRAGMA/WITH queries."
              : "SQLite 读取工具仅允许只读的 SELECT/PRAGMA/WITH 查询。",
          },
        ],
        isError: true,
      };
    }

    const query =
      sqlQuery?.trim() ||
      "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') ORDER BY name;";
    const { stdout: out } = await execFileAsync(
      "sqlite3",
      ["-readonly", "-header", "-column", absPath, query],
      {
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        signal,
      },
    );
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}] (sqlite)\n${out.trim() || "(no rows)"}`,
        },
      ],
    };
  } catch (err) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `Failed to inspect SQLite database ${displayPath}: ${err instanceof Error ? err.message : String(err)}`
            : `检查 SQLite 数据库 ${displayPath} 失败：${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      isError: true,
    };
  }
}

async function readArchiveFile(
  absPath: string,
  displayPath: string,
  rawInnerPath?: string,
  signal?: AbortSignal,
  isEn = false,
): Promise<ToolResult> {
  const lower = absPath.toLowerCase();
  const parsedInner = rawInnerPath
    ? parseInnerSliceSelector(rawInnerPath)
    : undefined;
  const entryPath = parsedInner?.entryPath;

  try {
    if (lower.endsWith(".zip")) {
      if (entryPath && parsedInner) {
        const { stdout: out } = await execFileAsync(
          "unzip",
          ["-p", absPath, entryPath],
          {
            encoding: "utf8",
            maxBuffer: 2 * 1024 * 1024,
            signal,
          },
        );
        const formatted =
          parsedInner.ranges.length > 0 || parsedInner.outline || parsedInner.raw
            ? formatSliceWithHashlines(
                `${displayPath}!/${entryPath}`,
                out,
                parsedInner,
              )
            : `[${displayPath}!/${entryPath}]\n${out}`;
        return {
          content: [{ type: "text", text: formatted }],
        };
      }
      const { stdout: list } = await execFileAsync("unzip", ["-Z1", absPath], {
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        signal,
      });
      return {
        content: [
          {
            type: "text",
            text: `[${displayPath}] (zip archive)\n${list.trim() || "(empty)"}`,
          },
        ],
      };
    }

    const tarFlags = isTarGz(lower) || lower.endsWith(".tgz") ? "z" : "";
    if (entryPath && parsedInner) {
      const { stdout: out } = await execFileAsync(
        "tar",
        [`-x${tarFlags}Of`, absPath, entryPath],
        {
          encoding: "utf8",
          maxBuffer: 2 * 1024 * 1024,
          signal,
        },
      );
      const formatted =
        parsedInner.ranges.length > 0 || parsedInner.outline || parsedInner.raw
          ? formatSliceWithHashlines(
              `${displayPath}!/${entryPath}`,
              out,
              parsedInner,
            )
          : `[${displayPath}!/${entryPath}]\n${out}`;
      return {
        content: [{ type: "text", text: formatted }],
      };
    }
    const { stdout: list } = await execFileAsync(
      "tar",
      [`-t${tarFlags}f`, absPath],
      {
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        signal,
      },
    );
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}] (tar archive)\n${list.trim() || "(empty)"}`,
        },
      ],
    };
  } catch (err) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `Failed to read archive ${displayPath}: ${err instanceof Error ? err.message : String(err)}`
            : `读取压缩包 ${displayPath} 失败：${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      isError: true,
    };
  }
}

async function readDocxFile(
  absPath: string,
  displayPath: string,
  signal?: AbortSignal,
  isEn = false,
): Promise<ToolResult> {
  try {
    const { stdout: xml } = await execFileAsync(
      "unzip",
      ["-p", absPath, "word/document.xml"],
      {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        signal,
      },
    );
    const text = xml
      .replace(/<\/w:p>/gi, "\n")
      .replace(/<w:tab\b[^>]*\/>/gi, "\t")
      .replace(/<w:br\b[^>]*\/>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}] (docx)\n${text || "(empty document)"}`,
        },
      ],
    };
  } catch (err) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `Failed to read DOCX ${displayPath}: ${err instanceof Error ? err.message : String(err)}`
            : `读取 DOCX ${displayPath} 失败：${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      isError: true,
    };
  }
}

function extractPdfTextFallback(buf: Uint8Array): string {
  const latin = Buffer.from(buf).toString("latin1");
  const chunks: string[] = [];
  const tjRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let m: RegExpExecArray | null = tjRe.exec(latin);
  while (m) {
    const decoded = m[1]!
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\\(/g, "(")
      .replace(/\\\)/g, ")")
      .replace(/\\\\/g, "\\");
    if (decoded.trim()) chunks.push(decoded);
    m = tjRe.exec(latin);
  }
  return chunks.join("\n").trim();
}

async function readPdfFile(
  absPath: string,
  displayPath: string,
  rawBuf: Uint8Array,
  signal?: AbortSignal,
): Promise<ToolResult> {
  try {
    const { stdout: out } = await execFileAsync("pdftotext", [absPath, "-"], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      signal,
    });
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}] (pdf)\n${out.trim() || "(no extractable text)"}`,
        },
      ],
    };
  } catch {
    const fallback = extractPdfTextFallback(rawBuf);
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}] (pdf)\n${fallback || "(no extractable text; install pdftotext for full PDF extraction)"}`,
        },
      ],
    };
  }
}

function readJupyterNotebook(
  displayPath: string,
  rawBuf: Uint8Array,
): ToolResult | undefined {
  try {
    const rawText = new TextDecoder("utf-8").decode(rawBuf);
    const parsed = JSON.parse(rawText) as {
      readonly cells?: ReadonlyArray<{
        readonly cell_type?: string;
        readonly execution_count?: number | null;
        readonly source?: string | readonly string[];
        readonly outputs?: ReadonlyArray<{
          readonly output_type?: string;
          readonly text?: string | readonly string[];
          readonly ename?: string;
          readonly evalue?: string;
        }>;
      }>;
    };
    if (!Array.isArray(parsed.cells)) return undefined;

    const tag = computeContentTag(rawText);
    const sections: string[] = [
      `[${displayPath}#${tag}] (notebook, ${parsed.cells.length} cells)`,
    ];

    for (let i = 0; i < parsed.cells.length; i++) {
      const cell = parsed.cells[i]!;
      const kind = cell.cell_type ?? "code";
      const src = Array.isArray(cell.source)
        ? cell.source.join("")
        : (cell.source ?? "");
      const execLabel =
        typeof cell.execution_count === "number"
          ? ` [${cell.execution_count}]`
          : "";
      sections.push(`# %% [cell ${i + 1}: ${kind}${execLabel}]\n${src.trimEnd()}`);

      if (Array.isArray(cell.outputs) && cell.outputs.length > 0) {
        const outParts: string[] = [];
        for (const o of cell.outputs.slice(0, 3)) {
          if (o.text) {
            const t = Array.isArray(o.text) ? o.text.join("") : o.text;
            if (t.trim()) outParts.push(t.trim().slice(0, 600));
          } else if (o.ename) {
            outParts.push(`${o.ename}: ${o.evalue ?? ""}`);
          }
        }
        if (outParts.length > 0) {
          sections.push(`# -> output:\n${outParts.join("\n")}`);
        }
      }
    }

    return {
      content: [{ type: "text", text: sections.join("\n\n") }],
    };
  } catch {
    return undefined;
  }
}

export function createBuiltinReadInspectors(
  isEn = false,
): readonly ReadFormatInspector[] {
  return [
    {
      id: "mira.core.inspector.sqlite",
      label: "SQLite Database",
      extensions: [".sqlite", ".sqlite3", ".db"],
      priority: 10,
      canHandle: (inp) => SQLITE_EXTS.has(inp.ext) && !inp.rawBuf,
      inspect: (inp) =>
        readSqliteFile(inp.absPath, inp.displayPath, inp.query, inp.signal, isEn),
    },
    {
      id: "mira.core.inspector.docx",
      label: "Word Document (DOCX)",
      extensions: [".docx"],
      priority: 10,
      canHandle: (inp) => inp.ext === ".docx" && !inp.rawBuf,
      inspect: (inp) => readDocxFile(inp.absPath, inp.displayPath, inp.signal, isEn),
    },
    {
      id: "mira.core.inspector.archive",
      label: "Archive (ZIP / TAR / TGZ)",
      extensions: [".zip", ".tar", ".tgz", ".tar.gz"],
      priority: 10,
      canHandle: (inp) => isArchivePath(inp.absPath) && !inp.rawBuf,
      inspect: (inp) =>
        readArchiveFile(
          inp.absPath,
          inp.displayPath,
          inp.innerPath,
          inp.signal,
          isEn,
        ),
    },
    {
      id: "mira.core.inspector.pdf",
      label: "PDF Document",
      extensions: [".pdf"],
      priority: 10,
      canHandle: (inp) => inp.ext === ".pdf" && Boolean(inp.rawBuf),
      inspect: (inp) =>
        inp.rawBuf
          ? readPdfFile(inp.absPath, inp.displayPath, inp.rawBuf, inp.signal)
          : undefined,
    },
    {
      id: "mira.core.inspector.ipynb",
      label: "Jupyter Notebook",
      extensions: [".ipynb"],
      priority: 10,
      canHandle: (inp) => inp.ext === ".ipynb" && Boolean(inp.rawBuf),
      inspect: (inp) =>
        inp.rawBuf ? readJupyterNotebook(inp.displayPath, inp.rawBuf) : undefined,
    },
  ];
}

export const BUILTIN_READ_INSPECTORS: readonly ReadFormatInspector[] =
  createBuiltinReadInspectors(false);

export function listEffectiveReadInspectors(kernel?: Kernel): readonly {
  readonly id: string;
  readonly label: string;
  readonly extensions: readonly string[];
  readonly source: "core" | "plugin";
}[] {
  const pluginInspectors = kernel
    ? kernel.contributions.getAll<ReadFormatInspector>(TOOL_READ_INSPECTOR_POINT)
    : [];
  return [
    ...pluginInspectors.map((i) => ({
      id: i.id,
      label: i.label ?? i.id,
      extensions: i.extensions ?? [],
      source: (i.id.startsWith("mira.core.") ? "core" : "plugin") as
        | "core"
        | "plugin",
    })),
    ...BUILTIN_READ_INSPECTORS.map((i) => ({
      id: i.id,
      label: i.label ?? i.id,
      extensions: i.extensions ?? [],
      source: "core" as const,
    })),
  ];
}

/**
 * Dispatches rich file formats through plugin-contributed `tool.read.inspector`
 * handlers first (sorted by descending priority), falling back to Core built-ins.
 */
export async function tryReadRichFormat(
  options: {
    readonly absPath: string;
    readonly displayPath: string;
    readonly rawBuf?: Uint8Array;
    readonly innerPath?: string;
    readonly sqlQuery?: string;
    readonly signal?: AbortSignal;
  },
  kernel?: Kernel,
): Promise<ToolResult | undefined> {
  const ext = path.extname(options.absPath).toLowerCase();
  const inspectInput: ReadInspectInput = {
    absPath: options.absPath,
    displayPath: options.displayPath,
    ext,
    ...(options.innerPath ? { innerPath: options.innerPath } : {}),
    ...(options.sqlQuery ? { query: options.sqlQuery } : {}),
    ...(options.rawBuf ? { rawBuf: options.rawBuf } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };

  const contributed = kernel
    ? [...kernel.contributions.getAll<ReadFormatInspector>(TOOL_READ_INSPECTOR_POINT)].sort(
        (a, b) => (b.priority ?? 0) - (a.priority ?? 0),
      )
    : [];

  const isEn = isEnglishUiLanguage(
    kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
  );
  for (const inspector of [...contributed, ...createBuiltinReadInspectors(isEn)]) {
    const extMatches =
      !inspector.extensions ||
      inspector.extensions.length === 0 ||
      inspector.extensions.some(
        (e) =>
          e.toLowerCase() === ext ||
          options.absPath.toLowerCase().endsWith(e.toLowerCase()),
      );
    if (inspector.canHandle) {
      if (!inspector.canHandle(inspectInput)) continue;
    } else if (!extMatches) {
      continue;
    }
    const res = await inspector.inspect(inspectInput);
    if (res) return res;
  }

  return undefined;
}
