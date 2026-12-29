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
  type ToolListContext,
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
    "Workspace language intelligence for a single supported source file: `definition`, `references`, `hover`, `diagnostics`, `symbols`, `codeAction`, `rename`. Built-in for TypeScript/JavaScript (.ts/.tsx/.js/.jsx/.mts/.cts/.mjs/.cjs); other languages (e.g. .rs, .py, .go) require an installed or configured language server. Never pass a directory, glob (`*`), or unsupported extension (e.g. .java, .vue, .md, .json); use `grep`/`glob` instead.",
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
      path: {
        type: "string",
        description:
          "Path to a single supported source file (never a directory or glob pattern like '*'). For workspace-wide `symbols` with `query`, pass any supported source file in the target project.",
      },
      line: {
        type: "integer",
        description:
          "1-indexed line number. Required for `definition`, `references`, `hover`, `codeAction`, and `rename`.",
      },
      column: {
        type: "integer",
        description:
          "1-indexed column number (default 1). Used by `definition`, `references`, `hover`, `codeAction`, and `rename`.",
      },
      query: {
        type: "string",
        description:
          "Workspace symbol query for `symbols`. Omit to list symbols in the given file.",
      },
      newName: {
        type: "string",
        description: "New identifier name. Required for `rename`.",
      },
      apply: {
        type: "boolean",
        description:
          "Apply edits to disk for `rename`/`codeAction` (default false: preview only).",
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
    const looksLikeGlob = /[*?[\]{}]/.test(rawPath);
    return {
      content: [
        {
          type: "text",
          text: looksLikeGlob
            ? isEn
              ? `Invalid path "${rawPath}": lsp requires a single source file path, not a glob pattern. Use \`glob\` or \`grep\` for pattern searches.`
              : `无效路径 "${rawPath}"：lsp 需要单个源码文件路径，不支持通配符。请改用 \`glob\` 或 \`grep\`。`
            : isEn
              ? `File not found: ${rawPath}`
              : `文件不存在：${rawPath}`,
        },
      ],
      isError: true,
    };
  }

  try {
    if (fs.statSync(absPath).isDirectory()) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Path "${rawPath}" is a directory, not a file. Pass a single supported source file path (e.g. a .ts file); use \`grep\` or \`glob\` for directory-wide search.`
              : `路径 "${rawPath}" 是目录而不是文件。请传入单个受支持的源码文件路径（例如 .ts 文件）；目录级检索请改用 \`grep\` 或 \`glob\`。`,
          },
        ],
        isError: true,
      };
    }
  } catch {
    // Fall through to executeAction if stat fails transiently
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
        listTools: async (listCtx?: ToolListContext) => {
          const statuses = await lspSvc.listServerStatuses(listCtx?.cwd);
          const availableExts = [
            ...new Set(
              statuses
                .filter((s) => s.status !== "not-installed")
                .flatMap((s) => s.extensions),
            ),
          ];
          if (availableExts.length === 0) {
            return [];
          }
          return [
            {
              ...LSP_TOOL_DEFINITION,
              description:
                `Workspace language intelligence for a single supported source file: \`definition\`, \`references\`, \`hover\`, \`diagnostics\`, \`symbols\`, \`codeAction\`, \`rename\`. Currently available file extensions: ${availableExts.join(", ")}. Never pass a directory, glob (\`*\`), or unsupported extension; use \`grep\`/\`glob\` instead.`,
            },
          ];
        },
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
