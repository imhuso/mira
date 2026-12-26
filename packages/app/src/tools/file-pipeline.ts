import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import {
  TOOL_WRITE_PROCESSOR_POINT,
  type FileWriteDiagnosticItem,
  type FileWriteProcessor,
  type FileWriteProcessorResult,
  type MutatedFileRecord,
} from "@mira/tool-api";
import { defaultSessionFileLedger, type SessionFileLedger } from "./file-ledger.ts";
import { computeContentTag } from "./hashline.ts";
import {
  defaultWorkspaceFileIndex,
  type WorkspaceFileIndex,
} from "./workspace-index.ts";

export const DEFAULT_WRITE_PROCESSOR_TIMEOUT_MS = 1_500;

const testBypassProcessorTimeoutKernels = new WeakSet<Kernel>();

/**
 * @internal Test-only hook (not re-exported from package barrels): bypasses
 * post-write processor wall-clock timeouts for a specific test `Kernel` so
 * deterministic tests await processor completion without changing production
 * timeout/fail-open behavior.
 */
export function setWriteProcessorTimeoutBypassForTest(
  kernel: Kernel,
  bypass: boolean,
): void {
  if (bypass) {
    testBypassProcessorTimeoutKernels.add(kernel);
  } else {
    testBypassProcessorTimeoutKernels.delete(kernel);
  }
}

export interface StagedFileMutation {
  readonly operation: "create" | "update" | "delete" | "move";
  readonly absPath: string;
  readonly displayPath: string;
  /** Original path for `move` operations. */
  readonly previousAbsPath?: string;
  readonly previousDisplayPath?: string;
  readonly oldContent?: string;
  readonly newContent?: string;
  readonly newTag?: string;
}

export interface CommitMutationsOptions {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly toolName: string;
  readonly mutations: readonly StagedFileMutation[];
  readonly kernel?: Kernel;
  readonly ledger?: SessionFileLedger;
  readonly workspaceIndex?: WorkspaceFileIndex;
  readonly runWriteProcessors?: boolean;
  readonly signal?: AbortSignal;
}

export interface CommitMutationsResult {
  readonly committed: readonly MutatedFileRecord[];
  readonly diagnostics: readonly FileWriteDiagnosticItem[];
  readonly notes: readonly string[];
}

function countContentLines(content: string): number {
  if (content.length === 0) return 0;
  const normalized = content.replace(/\r\n/g, "\n");
  return (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split(
    "\n",
  ).length;
}

async function runProcessorWithTimeout(
  processor: FileWriteProcessor,
  fn: () => Promise<FileWriteProcessorResult | undefined> | FileWriteProcessorResult | undefined,
  bypassTimeout = false,
): Promise<FileWriteProcessorResult | undefined> {
  if (bypassTimeout) {
    try {
      return await Promise.resolve(fn());
    } catch {
      // Fail-open by contract: a faulty post-write processor never aborts file writes.
      return undefined;
    }
  }

  const timeoutMs =
    typeof processor.timeoutMs === "number" &&
    Number.isFinite(processor.timeoutMs) &&
    processor.timeoutMs > 0
      ? processor.timeoutMs
      : DEFAULT_WRITE_PROCESSOR_TIMEOUT_MS;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    return await Promise.race([Promise.resolve(fn()), timeoutPromise]);
  } catch {
    // Fail-open by contract: a faulty post-write processor never aborts file writes.
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function formatPostWriteDiagnostics(
  diagnostics: readonly FileWriteDiagnosticItem[],
  notes: readonly string[],
): string {
  const sections: string[] = [];

  if (notes.length > 0) {
    sections.push(notes.join("\n"));
  }

  if (diagnostics.length > 0) {
    const errors = diagnostics.filter((d) => d.severity === "error");
    const warnings = diagnostics.filter((d) => d.severity === "warning");
    const shown = [...errors, ...warnings].slice(0, 12);
    if (shown.length > 0) {
      const header = `Diagnostics (${errors.length} error${errors.length === 1 ? "" : "s"}${
        warnings.length > 0
          ? `, ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
          : ""
      }):`;
      const lines = shown.map((d) => {
        const loc = d.column ? `${d.line}:${d.column}` : `${d.line}`;
        const sev = d.severity === "error" ? "error" : "warn";
        const codePart = d.code !== undefined ? ` [${String(d.code)}]` : "";
        return `  ${d.path}:${loc} ${sev}${codePart}: ${d.message}`;
      });
      if (errors.length + warnings.length > shown.length) {
        lines.push(
          `  ... (${errors.length + warnings.length - shown.length} more diagnostic(s) omitted)`,
        );
      }
      sections.push(`${header}\n${lines.join("\n")}`);
    }
  }

  return sections.join("\n\n");
}

/**
 * Unified workspace file mutation pipeline shared by `edit`, `write`, `ast_edit`, and `lsp` (`apply: true`).
 *
 * Performs filesystem mutations, updates `SessionFileLedger` and `WorkspaceFileIndex`,
 * and dispatches registered `tool.write.processor` contributions (fail-open, bounded timeout).
 */
export async function commitFileMutations(
  opts: CommitMutationsOptions,
): Promise<CommitMutationsResult> {
  const ledger = opts.ledger ?? defaultSessionFileLedger;
  const wsIndex = opts.workspaceIndex ?? defaultWorkspaceFileIndex;
  const committed: MutatedFileRecord[] = [];
  let structureChanged = false;

  for (const item of opts.mutations) {
    if (item.operation === "delete") {
      if (fs.existsSync(item.absPath)) {
        fs.unlinkSync(item.absPath);
      }
      structureChanged = true;
      ledger.recordDeletion(opts.sessionId, item.absPath);
      committed.push({
        absPath: item.absPath,
        displayPath: item.displayPath,
        operation: "delete",
        ...(item.oldContent !== undefined ? { oldContent: item.oldContent } : {}),
      });
      continue;
    }

    const content = item.newContent ?? "";
    const newTag = item.newTag ?? computeContentTag(content);
    fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
    fs.writeFileSync(item.absPath, content, "utf8");

    if (
      item.operation === "move" &&
      item.previousAbsPath &&
      path.resolve(item.previousAbsPath) !== path.resolve(item.absPath) &&
      fs.existsSync(item.previousAbsPath)
    ) {
      fs.unlinkSync(item.previousAbsPath);
      structureChanged = true;
    } else if (item.operation === "create") {
      structureChanged = true;
    }

    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(item.absPath);
    } catch {
      stat = undefined;
    }

    ledger.recordMutation({
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      absPath: item.absPath,
      newTag,
      totalLines: countContentLines(content),
      ...(stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : {}),
      ...(item.previousAbsPath ? { previousAbsPath: item.previousAbsPath } : {}),
    });

    committed.push({
      absPath: item.absPath,
      displayPath: item.displayPath,
      operation: item.operation,
      ...(item.previousDisplayPath
        ? { previousPath: item.previousDisplayPath }
        : {}),
      ...(item.oldContent !== undefined ? { oldContent: item.oldContent } : {}),
      newContent: content,
      newTag,
    });
  }

  if (structureChanged) {
    wsIndex.invalidate(opts.cwd);
  }

  const diagnostics: FileWriteDiagnosticItem[] = [];
  const notes: string[] = [];

  if (opts.runWriteProcessors !== false && opts.kernel && committed.length > 0) {
    const processors = opts.kernel.contributions.getAll<FileWriteProcessor>(
      TOOL_WRITE_PROCESSOR_POINT,
    );
    if (processors.length > 0) {
      const bypassTimeout = testBypassProcessorTimeoutKernels.has(opts.kernel);
      const results = await Promise.all(
        processors.map((proc) =>
          runProcessorWithTimeout(
            proc,
            () =>
              proc.process({
                cwd: opts.cwd,
                ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
                toolName: opts.toolName,
                files: committed,
                ...(opts.signal ? { signal: opts.signal } : {}),
              }),
            bypassTimeout,
          ),
        ),
      );
      for (const res of results) {
        if (!res) continue;
        if (res.notes) {
          for (const n of res.notes) {
            if (n.trim()) notes.push(n.trim());
          }
        }
        if (res.diagnostics) {
          diagnostics.push(...res.diagnostics);
        }
      }
    }
  }

  return { committed, diagnostics, notes };
}
