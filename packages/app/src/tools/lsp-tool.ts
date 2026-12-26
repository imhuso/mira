import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  TOOL_WRITE_PROCESSOR_POINT,
  type FileWriteProcessor,
  type FileWriteProcessorInput,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import { LspWorkspaceService } from "./lsp-service.ts";
import { defaultWorkspaceFileIndex } from "./workspace-index.ts";

export {
  BUILTIN_STDIO_LSP_SERVERS,
  DEFAULT_TOOLS_LSP_CONFIG,
  LspWorkspaceService,
  readEffectiveLspConfig,
  type LspServerStatusEntry,
  type ToolsLspConfig,
} from "./lsp-service.ts";

export const CORE_LSP_TOOL_PROVIDER_ID = "mira.core.lsp";
export const CORE_LSP_WRITE_PROCESSOR_ID = "mira.core.lsp.write-diagnostics";

export const LSP_TOOL_DEFINITION: ToolDefinition = {
  name: "lsp",
  description:
    "Workspace language intelligence (TS/JS, Rust, Python, Go, etc.): `definition`, `references`, `hover`, `diagnostics`, `symbols`, `codeAction`, `rename`.",
  inputSchema: {
    type: "object",
    required: ["action", "path"],
    properties: {
      action: {
        type: "string",
        enum: [
          "definition",
          "references",
          "hover",
          "diagnostics",
          "symbols",
          "codeAction",
          "rename",
        ],
      },
      path: { type: "string" },
      line: { type: "integer", description: "1-indexed line." },
      column: { type: "integer", description: "1-indexed column (default 1)." },
      query: { type: "string", description: "Symbol filter for `symbols`." },
      newName: { type: "string" },
      apply: {
        type: "boolean",
        description: "Apply edits for `rename`/`codeAction` (default false).",
      },
    },
  },
  annotations: {
    title: "LSP",
    readOnlyHint: true,
  },
  toolClass: (input) =>
    (input.action === "rename" || input.action === "codeAction") &&
    input.apply === true
      ? "workspace-write"
      : "read-only",
};

let fallbackStandaloneLspService: LspWorkspaceService | undefined;

function getOrCreateLspService(kernel?: Kernel): LspWorkspaceService {
  if (kernel) {
    const existing = kernel.services.tryGet<LspWorkspaceService>("lsp");
    if (existing) return existing;
    const created = new LspWorkspaceService(kernel);
    kernel.services.register("lsp", created, "core");
    return created;
  }
  if (!fallbackStandaloneLspService) {
    fallbackStandaloneLspService = new LspWorkspaceService();
  }
  return fallbackStandaloneLspService;
}

export async function executeLspTool(
  args: Readonly<Record<string, unknown>>,
  ctx?: ToolContext,
  kernel?: Kernel,
): Promise<ToolResult> {
  const isEn = isEnglishUiLanguage(
    kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
  );
  const action = typeof args.action === "string" ? args.action.trim() : "";
  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!action || !rawPath) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? 'Missing required parameters "action" and "path".'
            : '缺少必填参数 "action" 和 "path"。',
        },
      ],
      isError: true,
    };
  }

  const cwd = ctx?.cwd ? path.resolve(ctx.cwd) : process.cwd();
  const resolved = await defaultWorkspaceFileIndex.resolveTargetPath(
    cwd,
    rawPath,
    { ...(ctx?.signal ? { signal: ctx.signal } : {}) },
  );
  const absPath = resolved.absPath ?? path.resolve(cwd, rawPath);
  if (!fs.existsSync(absPath)) {
    return {
      content: [
        {
          type: "text",
          text: isEn ? `File not found: ${rawPath}` : `文件不存在：${rawPath}`,
        },
      ],
      isError: true,
    };
  }

  const line =
    typeof args.line === "number" && Number.isFinite(args.line)
      ? Math.max(1, Math.floor(args.line))
      : 1;
  const col =
    typeof args.column === "number" && Number.isFinite(args.column)
      ? Math.max(1, Math.floor(args.column))
      : 1;
  const query = typeof args.query === "string" ? args.query : undefined;
  const newName = typeof args.newName === "string" ? args.newName : undefined;
  const apply = args.apply === true;
  const sessionId =
    typeof ctx?.metadata?.sessionId === "string"
      ? ctx.metadata.sessionId
      : undefined;

  const svc = getOrCreateLspService(kernel);
  const res = await svc.executeAction({
    action,
    absPath,
    cwd,
    line,
    col,
    ...(query ? { query } : {}),
    ...(newName ? { newName } : {}),
    apply,
    ...(sessionId ? { sessionId } : {}),
  });

  return {
    content: [{ type: "text", text: res.text }],
    ...(res.isError ? { isError: true } : {}),
  };
}

export function registerCoreLspTool(kernel: Kernel): void {
  const lspSvc = getOrCreateLspService(kernel);

  const existingTools =
    kernel.contributions.getAll<ToolProvider>(TOOL_EXTENSION_POINT);
  if (!existingTools.some((p) => p.id === CORE_LSP_TOOL_PROVIDER_ID)) {
    kernel.contributions.add(
      TOOL_EXTENSION_POINT,
      {
        id: CORE_LSP_TOOL_PROVIDER_ID,
        listTools: () => [LSP_TOOL_DEFINITION],
        callTool: (call: ToolCall, ctx?: ToolContext) =>
          executeLspTool(call.arguments, ctx, kernel),
      },
      "core",
    );
  }

  const existingWriteProcessors =
    kernel.contributions.getAll<FileWriteProcessor>(TOOL_WRITE_PROCESSOR_POINT);
  if (
    !existingWriteProcessors.some((p) => p.id === CORE_LSP_WRITE_PROCESSOR_ID)
  ) {
    kernel.contributions.add(
      TOOL_WRITE_PROCESSOR_POINT,
      {
        id: CORE_LSP_WRITE_PROCESSOR_ID,
        label: "Incremental LSP Diagnostics",
        timeoutMs: 1_500,
        async process(input: FileWriteProcessorInput) {
          const diagnostics = await lspSvc.collectPostWriteDiagnostics({
            cwd: input.cwd,
            files: input.files,
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          });
          return diagnostics.length > 0 ? { diagnostics } : undefined;
        },
      },
      "core",
    );
  }
}
