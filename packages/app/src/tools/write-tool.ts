import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import type { ToolContext, ToolDefinition, ToolResult } from "@mira/tool-api";
import { readEffectiveEditConfig } from "./edit/mode-resolver.ts";
import {
  commitFileMutations,
  formatPostWriteDiagnostics,
} from "./file-pipeline.ts";
import { computeContentTag } from "./hashline.ts";
import { parseInternalUrl, writeInternalUrl } from "./internal-url.ts";

export const WRITE_TOOL_DEFINITION: ToolDefinition = {
  name: "write",
  description:
    "Create a new file or completely overwrite an existing file with UTF-8 content (creates parent directories automatically). Also supports virtual URLs (`agent://<id>` to message a subagent, `team://plan` to write the session outcome plan, `proc://<id>/kill` to terminate one teammate or job permanently and discard its isolated worktree — prefer `stop_work` to stop teammates/jobs while keeping unmerged changes, or plugin-registered writable schemes). Prefer `edit` for modifying existing files.",
  inputSchema: {
    type: "object",
    required: ["path", "content"],
    properties: {
      path: {
        type: "string",
        description:
          "Relative or absolute file path, or a writable virtual URL (`agent://<id>`, `team://plan`, `proc://<id>/kill` — permanently terminates one teammate or job and discards its isolated worktree; use `stop_work` to stop while keeping changes).",
      },
      content: {
        type: "string",
        description: "Full UTF-8 text content or message body.",
      },
    },
  },
  annotations: {
    title: "Write File",
    readOnlyHint: false,
  },
  toolClass: (input) => {
    const target = typeof input.path === "string" ? input.path.trim() : "";
    if (parseInternalUrl(target)) {
      return "read-only";
    }
    return "workspace-write";
  },
};

export async function executeWriteTool(
  args: Readonly<Record<string, unknown>>,
  ctx?: ToolContext,
  kernel?: Kernel,
): Promise<ToolResult> {
  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!rawPath) {
    return {
      content: [{ type: "text", text: 'Missing required parameter "path".' }],
      isError: true,
    };
  }
  if (typeof args.content !== "string") {
    return {
      content: [{ type: "text", text: 'Missing required parameter "content".' }],
      isError: true,
    };
  }

  const internalResult = await writeInternalUrl(
    rawPath,
    args.content,
    ctx,
    kernel,
  );
  if (internalResult) {
    return internalResult;
  }

  const baseDir = ctx?.cwd ? path.resolve(ctx.cwd) : process.cwd();
  const absPath = path.resolve(baseDir, rawPath);
  const relPath = path.relative(baseDir, absPath) || path.basename(absPath);
  const displayPath = relPath.startsWith("..")
    ? absPath
    : relPath.replace(/\\/g, "/");

  const existed = fs.existsSync(absPath);
  const oldContent = existed ? fs.readFileSync(absPath, "utf8") : undefined;
  const tag = computeContentTag(args.content);
  const sessionId =
    typeof ctx?.metadata?.sessionId === "string"
      ? ctx.metadata.sessionId
      : undefined;
  const editCfg = readEffectiveEditConfig(kernel, baseDir);

  const committed = await commitFileMutations({
    cwd: baseDir,
    ...(sessionId ? { sessionId } : {}),
    toolName: "write",
    mutations: [
      {
        operation: existed ? "update" : "create",
        absPath,
        displayPath,
        ...(oldContent !== undefined ? { oldContent } : {}),
        newContent: args.content,
        newTag: tag,
      },
    ],
    ...(kernel ? { kernel } : {}),
    // Processors may start language servers, which untrusted sessions must not reach.
    runWriteProcessors:
      editCfg.diagnosticsOnEdit && ctx?.metadata?.untrustedOrigin !== true,
    ...(ctx?.signal ? { signal: ctx.signal } : {}),
  });

  const lineCount =
    args.content.length === 0
      ? 0
      : args.content.replace(/\r\n/g, "\n").split("\n").length;
  const byteCount = Buffer.byteLength(args.content, "utf8");
  const modeTag = existed ? "updated" : "created";
  const baseMsg = `[${displayPath}#${tag}] Wrote ${lineCount} lines (${byteCount} bytes, ${modeTag}).`;
  const diagSuffix = formatPostWriteDiagnostics(
    committed.diagnostics,
    committed.notes,
  );

  return {
    content: [
      {
        type: "text",
        text: diagSuffix ? `${baseMsg}\n\n${diagSuffix}` : baseMsg,
      },
    ],
  };
}
