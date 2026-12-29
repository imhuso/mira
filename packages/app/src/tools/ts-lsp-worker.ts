import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import type { FileWriteDiagnosticItem } from "@mira/tool-api";
import type { StagedFileMutation } from "./file-pipeline.ts";

export const MAX_WARM_TS_PROJECTS = 1;

/**
 * Resolves a real on-disk `typescript/lib` directory containing `lib.*.d.ts`.
 * Inside a compiled `$bunfs` binary, `ts.getDefaultLibFilePath(opts)` points to
 * the virtual bundle root where `lib.*.d.ts` files do not exist, causing false
 * `TS2318 Cannot find global type 'Promise'` diagnostics. Walking up from the
 * workspace/tsconfig directory locates the project's `node_modules/typescript/lib`.
 */
export function resolveTypeScriptLibDir(
  startDirs: readonly string[],
  defaultLibFilePath?: string,
): string | undefined {
  const visited = new Set<string>();
  for (const rawStart of startDirs) {
    if (!rawStart) continue;
    let dir = path.resolve(rawStart);
    const stopRoot = path.parse(dir).root;
    while (true) {
      if (visited.has(dir)) break;
      visited.add(dir);
      const candidate = path.join(dir, "node_modules", "typescript", "lib");
      if (fs.existsSync(path.join(candidate, "lib.d.ts"))) {
        return candidate;
      }
      if (dir === stopRoot) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  if (defaultLibFilePath && fs.existsSync(defaultLibFilePath)) {
    return path.dirname(defaultLibFilePath);
  }
  return undefined;
}

export function lineColToOffset(
  text: string,
  line1: number,
  col1: number,
): number {
  const lines = text.split("\n");
  const targetLine = Math.max(0, Math.min(lines.length - 1, line1 - 1));
  let offset = 0;
  for (let i = 0; i < targetLine; i++) {
    offset += lines[i]!.length + 1;
  }
  return Math.min(text.length, offset + Math.max(0, col1 - 1));
}

export function offsetToLineCol(
  text: string,
  offset: number,
): { line: number; col: number } {
  const clamped = Math.max(0, Math.min(text.length, offset));
  const before = text.slice(0, clamped);
  const lines = before.split("\n");
  return {
    line: lines.length,
    col: (lines[lines.length - 1]?.length ?? 0) + 1,
  };
}

interface WarmTsProject {
  readonly key: string;
  readonly cwd: string;
  readonly ts: typeof import("typescript");
  readonly ls: import("typescript").LanguageService;
  readonly rootFiles: Set<string>;
  readonly fileState: Map<
    string,
    {
      version: number;
      mtimeMs: number;
      snapshot: import("typescript").IScriptSnapshot;
    }
  >;
  lastUsedAt: number;
}

export interface TsWorkerDiagnosticsParams {
  readonly absPath: string;
  readonly displayPath: string;
  readonly cwd: string;
  readonly newContent?: string;
}

export interface TsWorkerDiagnosticsResult {
  readonly items: readonly FileWriteDiagnosticItem[];
  readonly activeProjects: number;
}

export interface TsWorkerActionParams {
  readonly action: string;
  readonly absPath: string;
  readonly cwd: string;
  readonly line: number;
  readonly col: number;
  readonly query?: string;
  readonly newName?: string;
  readonly apply?: boolean;
  readonly isEn?: boolean;
}

export interface TsWorkerActionResult {
  readonly text: string;
  readonly isError?: boolean;
  readonly mutations?: readonly StagedFileMutation[];
  readonly activeProjects: number;
}

export type TsWorkerRequest =
  | {
      readonly id: number;
      readonly method: "diagnostics";
      readonly params: TsWorkerDiagnosticsParams;
    }
  | {
      readonly id: number;
      readonly method: "action";
      readonly params: TsWorkerActionParams;
    };

export type TsWorkerResponse =
  | {
      readonly id: number;
      readonly result: TsWorkerDiagnosticsResult | TsWorkerActionResult;
    }
  | {
      readonly id: number;
      readonly error: string;
    };

export class TsLspWorkerEngine {
  private readonly maxProjects: number;
  private tsModulePromise: Promise<typeof import("typescript") | null> | null =
    null;
  private tsDocRegistry: import("typescript").DocumentRegistry | undefined;
  private readonly tsProjects = new Map<string, WarmTsProject>();

  constructor(maxProjects = MAX_WARM_TS_PROJECTS) {
    this.maxProjects = Math.max(1, maxProjects);
  }

  get activeProjectCount(): number {
    return this.tsProjects.size;
  }

  private async getTypeScript(): Promise<typeof import("typescript") | null> {
    if (!this.tsModulePromise) {
      this.tsModulePromise = import("typescript").catch(() => null);
    }
    return this.tsModulePromise;
  }

  private evictLeastRecentlyUsedIfNeeded(incomingKey: string): void {
    if (
      this.tsProjects.has(incomingKey) ||
      this.tsProjects.size < this.maxProjects
    ) {
      return;
    }
    let oldest: WarmTsProject | undefined;
    for (const candidate of this.tsProjects.values()) {
      if (!oldest || candidate.lastUsedAt < oldest.lastUsedAt) {
        oldest = candidate;
      }
    }
    if (oldest) {
      oldest.ls.dispose();
      oldest.fileState.clear();
      oldest.rootFiles.clear();
      this.tsProjects.delete(oldest.key);
      if (this.tsProjects.size === 0) {
        this.tsDocRegistry = undefined;
      }
    }
  }

  private async getWarmTsProject(
    absPath: string,
    cwd: string,
    newContent?: string,
  ): Promise<WarmTsProject | null> {
    const ts = await this.getTypeScript();
    if (!ts) return null;

    if (!this.tsDocRegistry) {
      this.tsDocRegistry = ts.createDocumentRegistry();
    }

    const configPath = ts.findConfigFile(
      path.dirname(absPath),
      ts.sys.fileExists,
      "tsconfig.json",
    );
    const key = configPath
      ? path.resolve(configPath)
      : `cwd:${path.resolve(cwd)}`;

    let proj = this.tsProjects.get(key);
    if (!proj) {
      this.evictLeastRecentlyUsedIfNeeded(key);

      let compilerOptions: import("typescript").CompilerOptions = {
        allowJs: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      };
      const rootFiles = new Set<string>([path.resolve(absPath)]);
      if (configPath) {
        const readRes = ts.readConfigFile(configPath, ts.sys.readFile);
        if (!readRes.error) {
          const parsed = ts.parseJsonConfigFileContent(
            readRes.config,
            ts.sys,
            path.dirname(configPath),
          );
          compilerOptions = parsed.options;
          for (const f of parsed.fileNames) rootFiles.add(path.resolve(f));
        }
      }

      const fileState = new Map<
        string,
        {
          version: number;
          mtimeMs: number;
          snapshot: import("typescript").IScriptSnapshot;
        }
      >();

      const syncSnapshot = (fileName: string) => {
        const norm = path.resolve(fileName);
        let st: fs.Stats;
        try {
          st = fs.statSync(norm);
        } catch {
          fileState.delete(norm);
          return undefined;
        }
        const cur = fileState.get(norm);
        if (cur && cur.mtimeMs === st.mtimeMs) {
          return cur;
        }
        const text = fs.readFileSync(norm, "utf8");
        const next = {
          version: (cur?.version ?? 0) + 1,
          mtimeMs: st.mtimeMs,
          snapshot: ts.ScriptSnapshot.fromString(text),
        };
        fileState.set(norm, next);
        return next;
      };

      const configDir = configPath
        ? path.dirname(configPath)
        : path.resolve(cwd);
      const resolvedLibDir = resolveTypeScriptLibDir(
        [configDir, path.resolve(cwd)],
        ts.getDefaultLibFilePath(compilerOptions),
      );

      const host: import("typescript").LanguageServiceHost = {
        getScriptFileNames: () => [...rootFiles],
        getScriptVersion: (fileName) => {
          const entry = syncSnapshot(fileName);
          return String(entry?.version ?? 0);
        },
        getScriptSnapshot: (fileName) => syncSnapshot(fileName)?.snapshot,
        getCurrentDirectory: () => configDir,
        getCompilationSettings: () => compilerOptions,
        getDefaultLibFileName: (opts) =>
          resolvedLibDir
            ? path.join(resolvedLibDir, ts.getDefaultLibFileName(opts))
            : ts.getDefaultLibFilePath(opts),
        fileExists: ts.sys.fileExists,
        readFile: ts.sys.readFile,
        readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists,
        getDirectories: ts.sys.getDirectories,
      };

      const ls = ts.createLanguageService(host, this.tsDocRegistry);
      proj = {
        key,
        cwd: path.resolve(cwd),
        ts,
        ls,
        rootFiles,
        fileState,
        lastUsedAt: Date.now(),
      };
      this.tsProjects.set(key, proj);
    }

    const norm = path.resolve(absPath);
    proj.rootFiles.add(norm);
    // Force snapshot refresh on the queried file in case mtime matched within the same millisecond
    try {
      const text =
        newContent ?? (fs.existsSync(norm) ? fs.readFileSync(norm, "utf8") : undefined);
      if (text !== undefined) {
        const cur = proj.fileState.get(norm);
        const unchanged =
          cur !== undefined &&
          cur.snapshot.getLength() === text.length &&
          cur.snapshot.getText(0, cur.snapshot.getLength()) === text;
        if (!unchanged) {
          let mtimeMs = Date.now();
          try {
            mtimeMs = fs.statSync(norm).mtimeMs;
          } catch {
            // ignore transient stat error
          }
          proj.fileState.set(norm, {
            version: (cur?.version ?? 0) + 1,
            mtimeMs,
            snapshot: proj.ts.ScriptSnapshot.fromString(text),
          });
        }
      }
    } catch {
      // ignore
    }

    proj.lastUsedAt = Date.now();
    return proj;
  }

  async collectDiagnostics(
    params: TsWorkerDiagnosticsParams,
  ): Promise<TsWorkerDiagnosticsResult> {
    const proj = await this.getWarmTsProject(
      params.absPath,
      params.cwd,
      params.newContent,
    );
    if (!proj) {
      return { items: [], activeProjects: this.tsProjects.size };
    }
    const content =
      params.newContent ?? fs.readFileSync(params.absPath, "utf8");
    const diags = [
      ...proj.ls.getSyntacticDiagnostics(params.absPath),
      ...proj.ls.getSemanticDiagnostics(params.absPath),
    ];
    const items: FileWriteDiagnosticItem[] = [];
    for (const d of diags) {
      if (d.category !== proj.ts.DiagnosticCategory.Error) continue;
      const loc =
        d.start !== undefined
          ? offsetToLineCol(content, d.start)
          : { line: 1, col: 1 };
      items.push({
        path: params.displayPath,
        line: loc.line,
        column: loc.col,
        severity: "error",
        source: "ts",
        code: `TS${d.code}`,
        message: proj.ts.flattenDiagnosticMessageText(d.messageText, " "),
      });
    }
    return { items, activeProjects: this.tsProjects.size };
  }

  async executeAction(
    params: TsWorkerActionParams,
  ): Promise<TsWorkerActionResult> {
    const isEn = params.isEn ?? false;
    const rel = (f: string) => {
      const r = path.relative(params.cwd, f) || f;
      return r.startsWith("..") ? f : r.replace(/\\/g, "/");
    };

    const proj = await this.getWarmTsProject(params.absPath, params.cwd);
    if (!proj) {
      return {
        text: isEn
          ? "TypeScript compiler package is not installed."
          : "未安装 TypeScript 编译器包。",
        isError: true,
        activeProjects: this.tsProjects.size,
      };
    }

    const { ts, ls } = proj;
    const content = fs.readFileSync(params.absPath, "utf8");
    const pos = lineColToOffset(content, params.line, params.col);
    const activeProjects = this.tsProjects.size;

    if (params.action === "diagnostics") {
      const diags = [
        ...ls.getSyntacticDiagnostics(params.absPath),
        ...ls.getSemanticDiagnostics(params.absPath),
      ];
      if (diags.length === 0) {
        return {
          text: isEn
            ? `No diagnostics in ${rel(params.absPath)}.`
            : `${rel(params.absPath)} 中没有诊断信息。`,
          activeProjects,
        };
      }
      const rows = diags.slice(0, 60).map((d) => {
        const loc =
          d.start !== undefined
            ? offsetToLineCol(content, d.start)
            : { line: 1, col: 1 };
        const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
        const sev =
          d.category === ts.DiagnosticCategory.Error ? "error" : "warning";
        return `${rel(params.absPath)}:${loc.line}:${loc.col} [${sev} TS${d.code}] ${msg}`;
      });
      return { text: rows.join("\n"), activeProjects };
    }

    if (params.action === "hover") {
      const info = ls.getQuickInfoAtPosition(params.absPath, pos);
      if (!info) {
        return {
          text: isEn ? "No hover info at position." : "该位置没有悬停信息。",
          activeProjects,
        };
      }
      const display = ts.displayPartsToString(info.displayParts);
      const docs = ts.displayPartsToString(info.documentation);
      return {
        text: docs ? `${display}\n\n${docs}` : display,
        activeProjects,
      };
    }

    if (params.action === "definition") {
      const defs = ls.getDefinitionAtPosition(params.absPath, pos) ?? [];
      if (defs.length === 0) {
        return {
          text: isEn ? "No definition found." : "未找到定义。",
          activeProjects,
        };
      }
      const rows = defs.map((d) => {
        const src = fs.existsSync(d.fileName)
          ? fs.readFileSync(d.fileName, "utf8")
          : "";
        const loc = offsetToLineCol(src, d.textSpan.start);
        return `${rel(d.fileName)}:${loc.line}:${loc.col} (${d.kind} ${d.name})`;
      });
      return { text: rows.join("\n"), activeProjects };
    }

    if (params.action === "references") {
      const refs = ls.getReferencesAtPosition(params.absPath, pos) ?? [];
      if (refs.length === 0) {
        return {
          text: isEn ? "No references found." : "未找到引用。",
          activeProjects,
        };
      }
      const rows = refs.slice(0, 100).map((r) => {
        const src = fs.existsSync(r.fileName)
          ? fs.readFileSync(r.fileName, "utf8")
          : "";
        const loc = offsetToLineCol(src, r.textSpan.start);
        const lineText = src.split("\n")[loc.line - 1]?.trim() ?? "";
        return `${rel(r.fileName)}:${loc.line}:${loc.col}: ${lineText}`;
      });
      return { text: rows.join("\n"), activeProjects };
    }

    if (params.action === "symbols") {
      if (params.query && params.query.trim()) {
        const items = ls.getNavigateToItems(params.query.trim(), 60);
        if (items.length === 0) {
          return {
            text: isEn
              ? `No workspace symbols matching "${params.query}".`
              : `未找到匹配 "${params.query}" 的工作区符号。`,
            activeProjects,
          };
        }
        const rows = items.map((item) => {
          const src = fs.existsSync(item.fileName)
            ? fs.readFileSync(item.fileName, "utf8")
            : "";
          const loc = offsetToLineCol(src, item.textSpan.start);
          return `${rel(item.fileName)}:${loc.line}:${loc.col} [${item.kind}] ${item.name}`;
        });
        return { text: rows.join("\n"), activeProjects };
      }
      const nav = ls.getNavigationTree(params.absPath);
      const rows: string[] = [];
      const walk = (
        node: import("typescript").NavigationTree,
        depth: number,
      ) => {
        if (node.kind !== ts.ScriptElementKind.moduleElement || depth > 0) {
          const span = node.spans[0];
          if (span) {
            const startLoc = offsetToLineCol(content, span.start);
            const endLoc = offsetToLineCol(content, span.start + span.length);
            rows.push(
              `${"  ".repeat(Math.max(0, depth - 1))}${startLoc.line}-${endLoc.line}: [${node.kind}] ${node.text}`,
            );
          }
        }
        for (const child of node.childItems ?? []) {
          walk(child, depth + 1);
        }
      };
      walk(nav, 0);
      return {
        text:
          rows.length > 0
            ? `[${rel(params.absPath)}] (${rows.length} symbols)\n${rows.slice(0, 200).join("\n")}`
            : `No symbols found in ${rel(params.absPath)}.`,
        activeProjects,
      };
    }

    if (params.action === "codeAction") {
      const diagsAtLine = [
        ...ls.getSyntacticDiagnostics(params.absPath),
        ...ls.getSemanticDiagnostics(params.absPath),
      ].filter((d) => {
        if (d.start === undefined) return false;
        const loc = offsetToLineCol(content, d.start);
        return loc.line === params.line;
      });
      const errorCodes = diagsAtLine.map((d) => d.code);
      if (errorCodes.length === 0) {
        return {
          text: isEn
            ? `No TypeScript diagnostics on line ${params.line} of ${rel(params.absPath)} to generate quick fixes for.`
            : `${rel(params.absPath)} 第 ${params.line} 行没有可生成快速修复的 TypeScript 诊断信息。`,
          activeProjects,
        };
      }
      const fixes = ls.getCodeFixesAtPosition(
        params.absPath,
        pos,
        pos,
        errorCodes,
        {},
        {},
      );
      if (fixes.length === 0) {
        return {
          text: isEn
            ? "No quick-fix code actions available at this position."
            : "该位置没有可用的快速修复代码操作。",
          activeProjects,
        };
      }
      const chosen = fixes[0]!;
      if (!params.apply) {
        const list = fixes.map((f, i) => `${i + 1}. ${f.description}`).join("\n");
        return {
          text: isEn
            ? `Available code actions (pass \`apply: true\` to apply #1):\n${list}`
            : `可用的代码操作（传入 \`apply: true\` 以应用第 1 项）：\n${list}`,
          activeProjects,
        };
      }
      const mutations: StagedFileMutation[] = [];
      for (const fc of chosen.changes) {
        const absTarget = path.resolve(fc.fileName);
        const orig = fs.existsSync(absTarget)
          ? fs.readFileSync(absTarget, "utf8")
          : "";
        const sortedSpans = [...fc.textChanges].sort(
          (a, b) => b.span.start - a.span.start,
        );
        let updated = orig;
        for (const tc of sortedSpans) {
          updated =
            updated.slice(0, tc.span.start) +
            tc.newText +
            updated.slice(tc.span.start + tc.span.length);
        }
        mutations.push({
          operation: fs.existsSync(absTarget) ? "update" : "create",
          absPath: absTarget,
          displayPath: rel(absTarget),
          oldContent: orig,
          newContent: updated,
        });
      }
      return {
        text: isEn
          ? `Applied code action "${chosen.description}" across ${mutations.length} file(s).`
          : `已在 ${mutations.length} 个文件中应用代码操作 "${chosen.description}"。`,
        mutations,
        activeProjects,
      };
    }

    if (params.action === "rename") {
      if (!params.newName) {
        return {
          text: 'Missing required parameter "newName" for rename.',
          isError: true,
          activeProjects,
        };
      }
      const info = ls.getRenameInfo(params.absPath, pos);
      if (!info.canRename) {
        return {
          text: isEn
            ? `Cannot rename: ${info.localizedErrorMessage}`
            : `无法重命名：${info.localizedErrorMessage}`,
          isError: true,
          activeProjects,
        };
      }
      const locs =
        ls.findRenameLocations(params.absPath, pos, false, false) ?? [];
      const byFile = new Map<
        string,
        Array<{ start: number; length: number }>
      >();
      for (const loc of locs) {
        const arr = byFile.get(loc.fileName) ?? [];
        arr.push(loc.textSpan);
        byFile.set(loc.fileName, arr);
      }

      const summary: string[] = [];
      const mutations: StagedFileMutation[] = [];
      for (const [fileName, spans] of byFile) {
        const absFile = path.resolve(fileName);
        const src = fs.readFileSync(absFile, "utf8");
        const sorted = [...spans].sort((a, b) => b.start - a.start);
        summary.push(
          `${rel(absFile)}: ${sorted.length} occurrence(s) -> "${params.newName}"`,
        );
        if (params.apply) {
          let updated = src;
          for (const sp of sorted) {
            updated =
              updated.slice(0, sp.start) +
              params.newName +
              updated.slice(sp.start + sp.length);
          }
          mutations.push({
            operation: "update",
            absPath: absFile,
            displayPath: rel(absFile),
            oldContent: src,
            newContent: updated,
          });
        }
      }

      return {
        text: `${params.apply ? "Applied rename" : "Rename preview (pass apply=true to apply)"}:\n${summary.join("\n")}`,
        ...(params.apply && mutations.length > 0 ? { mutations } : {}),
        activeProjects,
      };
    }

    return {
      text: isEn
        ? `Unsupported LSP action: "${params.action}". Supported: definition, references, hover, diagnostics, symbols, codeAction, rename.`
        : `不支持的 LSP 操作："${params.action}"。支持：definition, references, hover, diagnostics, symbols, codeAction, rename。`,
      isError: true,
      activeProjects,
    };
  }

  dispose(): void {
    for (const proj of this.tsProjects.values()) {
      proj.ls.dispose();
      proj.fileState.clear();
      proj.rootFiles.clear();
    }
    this.tsProjects.clear();
    this.tsDocRegistry = undefined;
  }
}

export async function runTsLspWorker(): Promise<void> {
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  // Prevent stray console.log calls from corrupting the JSON-RPC stdout stream.
  console.log = (...args: unknown[]) => {
    console.error(...args);
  };

  const engine = new TsLspWorkerEngine();
  let disposed = false;
  const shutdown = () => {
    if (disposed) return;
    disposed = true;
    engine.dispose();
    process.exit(0);
  };

  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let req: TsWorkerRequest;
    try {
      req = JSON.parse(line) as TsWorkerRequest;
    } catch {
      continue;
    }
    let response: TsWorkerResponse;
    try {
      if (req.method === "diagnostics") {
        const result = await engine.collectDiagnostics(req.params);
        response = { id: req.id, result };
      } else if (req.method === "action") {
        const result = await engine.executeAction(req.params);
        response = { id: req.id, result };
      } else {
        response = {
          id: (req as { id: number }).id,
          error: "Unknown worker method",
        };
      }
    } catch (err) {
      response = {
        id: req.id,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    stdoutWrite(`${JSON.stringify(response)}\n`);
  }

  shutdown();
}
