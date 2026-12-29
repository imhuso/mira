import type { Kernel } from "@mira/kernel";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolListContext,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import {
  executeEditTool,
  resolveEditToolDefinition,
} from "./edit-tool.ts";
import { executeGlobTool, GLOB_TOOL_DEFINITION } from "./glob-tool.ts";
import { executeGrepTool, GREP_TOOL_DEFINITION } from "./grep-tool.ts";
import { executeReadTool, READ_TOOL_DEFINITION } from "./read-tool.ts";
import { executeWriteTool, WRITE_TOOL_DEFINITION } from "./write-tool.ts";

export {
  applyHashlineOps,
  buildUnifiedDiff,
  computeContentTag,
  computeLineHash,
  EOF_LINE_SENTINEL,
  formatHashLine,
  parseHashlinePatch,
  stripAccidentalHashlinePrefixes,
  type ApplyHashlineOptions,
  type ApplyHashlineResult,
  type HashlineEditOp,
  type ParsedHashlineBlock,
} from "./hashline.ts";
export {
  defaultWorkspaceFileIndex,
  WorkspaceFileIndex,
  type SuffixResolutionResult,
} from "./workspace-index.ts";
export {
  defaultSessionFileLedger,
  SessionFileLedger,
  type FileLedgerEntry,
  type SeenLineRange,
  type SeenLinesCheckResult,
} from "./file-ledger.ts";
export {
  commitFileMutations,
  DEFAULT_WRITE_PROCESSOR_TIMEOUT_MS,
  formatPostWriteDiagnostics,
  type CommitMutationsOptions,
  type CommitMutationsResult,
  type StagedFileMutation,
} from "./file-pipeline.ts";
export {
  buildFileOutlineText,
  type OutlineSymbolEntry,
} from "./code-outline.ts";
export {
  defaultOutputSpillStore,
  OutputSpillStore,
  type OutputSpillRecord,
} from "./spill-store.ts";
export {
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_MAX_READ_LINES,
  executeReadTool,
  htmlToReadableText,
  isHttpUrl,
  parseReadTarget,
  READ_TOOL_DEFINITION,
  type LineRangeSelector,
  type ParsedReadTarget,
} from "./read-tool.ts";
export {
  AGENT_DIFF_MAX_TOTAL_LINES,
  INTERNAL_URL_HANDLER_POINT,
  listRegisteredUrlSchemes,
  parseInternalUrl,
  readInternalUrl,
  readVirtualUrlText,
  writeInternalUrl,
  type InternalUrlHandler,
} from "./internal-url.ts";
export {
  BUILTIN_READ_INSPECTORS,
  isArchivePath,
  listEffectiveReadInspectors,
  tryReadRichFormat,
} from "./rich-read.ts";
export { executeWriteTool, WRITE_TOOL_DEFINITION } from "./write-tool.ts";
export {
  applyReplaceEdits,
  buildEditToolDefinition,
  DEFAULT_TOOLS_EDIT_CONFIG,
  EDIT_TOOL_DEFINITION,
  executeEditTool,
  parseUnifiedOrApplyPatch,
  readEffectiveEditConfig,
  resolveEditMode,
  resolveEditToolDefinition,
  type ApplyReplaceResult,
  type ConfiguredEditMode,
  type EditMode,
  type EnforceSeenLinesMode,
  type ReplaceEditItem,
  type ToolsEditConfig,
} from "./edit-tool.ts";
export {
  DEFAULT_GREP_LIMIT,
  executeGrepTool,
  GREP_TOOL_DEFINITION,
} from "./grep-tool.ts";
export {
  DEFAULT_GLOB_LIMIT,
  executeGlobTool,
  GLOB_TOOL_DEFINITION,
} from "./glob-tool.ts";
export {
  CORE_OUTCOME_TOOL_PROVIDER_ID,
  createCoreOutcomeToolProvider,
  isValidSessionOutcomeState,
  registerCoreOutcomeTool,
  REPORT_OUTCOME_TOOL_DEFINITION,
  SESSION_OUTCOME_PROMPT_RULE,
  VALID_SESSION_OUTCOME_STATES,
} from "./report-outcome-tool.ts";
export {
  buildCoreToolPolicy,
  CORE_TOOL_POLICY,
  CORE_TOOL_POLICY_HEADING,
  CORE_TOOL_POLICY_HEADING_ZH,
  hasCoreToolPolicyHeading,
  syncAvailableToolsInPolicyPrompt,
  type ToolPolicyOptions,
} from "./tool-policy.ts";
export {
  CORE_EVAL_TOOL_PROVIDER_ID,
  createCoreEvalToolProvider,
  DEFAULT_EVAL_TIMEOUT_SEC,
  EVAL_TOOL_DEFINITION,
  EvalKernelManager,
  MAX_EVAL_TIMEOUT_SEC,
  registerCoreEvalTool,
  type EvalCellResult,
  type EvalLang,
} from "./eval-tool.ts";
export {
  discoverRtkBinaryPath,
  isSupportedRtkVersion,
  MIN_SUPPORTED_RTK_MINOR,
  parseRtkGainJson,
  parseRtkSemver,
  RTK_SERVICE_NAME,
  RtkService,
  type RtkExecResult,
  type RtkExecRunner,
  type RtkRewriteResult,
  type RtkSavingsSummary,
  type RtkServiceOptions,
  type RtkStatusSnapshot,
} from "./rtk-service.ts";
export {
  BASH_JOBS_CHANGED_TOPIC,
  BASH_STATUS_ITEM_ID,
  BASH_TOOL_DEFINITION,
  BashJobManager,
  CORE_BASH_TOOL_PROVIDER_ID,
  createCoreBashToolProvider,
  DEFAULT_BASH_TIMEOUT_SEC,
  MAX_BASH_TIMEOUT_SEC,
  registerCoreBashTool,
  type BashJobKind,
  type BashJobManagerOptions,
  type BashJobNotificationHandler,
  type BashJobSnapshot,
  type BashJobStatus,
} from "./bash-tool.ts";
export {
  CORE_TODO_TOOL_PROVIDER_ID,
  createCoreTodoToolProvider,
  registerCoreTodoTool,
  SESSION_TODO_UPDATED_TOPIC,
  TODO_TOOL_DEFINITION,
  TodoManager,
  type TodoItem,
  type TodoItemStatus,
} from "./todo-tool.ts";
export {
  ASK_TOOL_DEFINITION,
  AskManager,
  CORE_ASK_TOOL_PROVIDER_ID,
  createCoreAskToolProvider,
  registerCoreAskTool,
  sanitizeAskHtml,
  SESSION_ASK_REQUEST_TOPIC,
  SESSION_ASK_RESOLVED_TOPIC,
  type AskFieldOption,
  type AskFieldSpec,
  type AskFieldType,
  type AskRiskLevel,
  type PendingAskView,
} from "./ask-tool.ts";
export {
  CORE_TEAM_MODE_TOOL_PROVIDER_ID,
  createCoreTeamModeToolProvider,
  registerCoreTeamModeTool,
  TEAM_MODE_TOOL_DEFINITION,
} from "./team-mode-tool.ts";
export {
  AGENT_WAIT_TOOL_DEFINITION,
  buildTaskToolDefinition,
  CORE_AGENT_TOOLS_PROVIDER_ID,
  createCoreAgentToolsProvider,
  registerCoreAgentTools,
  STOP_WORK_TOOL_DEFINITION,
  validateYieldSchema,
  YIELD_TOOL_DEFINITION,
  type YieldSchemaValidationResult,
} from "./agent-tools.ts";
export {
  clampSubagentPermissionMode,
  loadRolePrompt,
  type SubagentEffort,
} from "../subagent-helpers.ts";
export {
  CORE_LSP_TOOL_PROVIDER_ID,
  executeLspTool,
  LSP_TOOL_DEFINITION,
  registerCoreLspTool,
} from "./lsp-tool.ts";
export {
  AST_EDIT_TOOL_DEFINITION,
  CORE_AST_EDIT_TOOL_PROVIDER_ID,
  executeAstEditTool,
  registerCoreAstEditTool,
} from "./ast-edit-tool.ts";
export {
  BROWSER_TOOL_DEFINITION,
  BrowserToolManager,
  CORE_BROWSER_TOOL_PROVIDER_ID,
  CORE_WEB_FETCH_TOOL_PROVIDER_ID,
  createCoreBrowserToolProvider,
  createCoreWebFetchToolProvider,
  findLocalChromiumBinary,
  registerCoreBrowserTool,
  WEB_FETCH_TOOL_DEFINITION,
  WebFetchToolManager,
  type BrowserLink,
} from "./browser-tool.ts";
export {
  CORE_DEBUG_TOOL_PROVIDER_ID,
  DEBUG_TOOL_DEFINITION,
  DebugSessionManager,
  registerCoreDebugTool,
} from "./debug-tool.ts";
export {
  applyWebSearchConstraints,
  dateToAgeSeconds,
  extractBareDomains,
  formatCompactAge,
  formatWebSearchQuery,
  parseWebSearchQuery,
  recencyAfterDate,
  type ConstrainedSourcesResult,
  type WebSearchQuerySyntax,
} from "./web-search-query.ts";
export {
  CORE_WEB_SEARCH_TOOL_PROVIDER_ID,
  DEFAULT_WEB_SEARCH_LIMIT,
  MAX_WEB_SEARCH_LIMIT,
  registerCoreWebSearchTool,
  WEB_SEARCH_PROVIDER_EXTENSION_POINT,
  WEB_SEARCH_TOOL_DEFINITION,
  WebSearchProviderError,
  WebSearchService,
  type WebSearchAuthMode,
  type WebSearchFailureDetail,
  type WebSearchProvider,
  type WebSearchProviderResponse,
  type WebSearchProvidersSnapshot,
  type WebSearchProviderStatusItem,
  type WebSearchRecency,
  type WebSearchResultItem,
  type WebSearchSourceItem,
  type WebSearchToolDetails,
} from "./web-search-tool.ts";
export {
  CORE_SELECT_MODEL_TOOL_PROVIDER_ID,
  createCoreSelectModelToolProvider,
  executeSelectModelTool,
  registerCoreSelectModelTool,
  SELECT_MODEL_TOOL_DEFINITION,
} from "./select-model-tool.ts";
export {
  AUTOMATION_TOOL_DEFINITION,
  CORE_AUTOMATION_TOOL_PROVIDER_ID,
  createCoreAutomationToolProvider,
  registerCoreAutomationTool,
} from "./automation-tool.ts";
export {
  CORE_REMINDER_TOOL_PROVIDER_ID,
  createCoreReminderToolProvider,
  registerCoreReminderTools,
  REMINDER_TOOL_DEFINITIONS,
  toReminderView,
} from "./reminder-tool.ts";
export {
  CORE_SESSION_NOTE_TOOL_PROVIDER_ID,
  createCoreSessionNoteToolProvider,
  registerCoreSessionNoteTool,
  SESSION_NOTE_TOOL_DEFINITION,
} from "./session-note-tool.ts";
export {
  CORE_MCP_SIGN_IN_TOOL_PROVIDER_ID,
  createCoreMcpSignInToolProvider,
  MCP_SIGN_IN_TOOL_DEFINITION,
  registerCoreMcpSignInTool,
} from "./mcp-sign-in-tool.ts";
export {
  CORE_UNATTENDED_TOOLS_PROVIDER_ID,
  createCoreUnattendedToolProvider,
  registerCoreUnattendedTools,
  UNATTENDED_LOG_TOOL_DEFINITION,
  UNATTENDED_MODE_TOOL_DEFINITION,
} from "./unattended-tools.ts";
export {
  CORE_PRIVACY_TOOL_PROVIDER_ID,
  createCorePrivacyToolProvider,
  PRIVACY_TOOL_DEFINITIONS,
  registerCorePrivacyTools,
} from "./privacy-tool.ts";
export {
  CORE_PLAN_MODE_TOOLS_PROVIDER_ID,
  createCorePlanModeToolProvider,
  ENTER_PLAN_MODE_TOOL_DEFINITION,
  EXIT_PLAN_MODE_TOOL_DEFINITION,
  PLAN_WRITE_TOOL_DEFINITION,
  registerCorePlanModeTools,
} from "./plan-mode-tools.ts";

export const CORE_FILE_TOOLS_PROVIDER_ID = "mira.core.file-tools";

export function createCoreFileToolsProvider(kernel?: Kernel): ToolProvider {
  return {
    id: CORE_FILE_TOOLS_PROVIDER_ID,
    listTools(listCtx?: ToolListContext): readonly ToolDefinition[] {
      return [
        READ_TOOL_DEFINITION,
        WRITE_TOOL_DEFINITION,
        resolveEditToolDefinition(listCtx, kernel),
        GREP_TOOL_DEFINITION,
        GLOB_TOOL_DEFINITION,
      ];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      switch (call.name) {
        case "read":
          return executeReadTool(call.arguments, ctx, kernel);
        case "write":
          return executeWriteTool(call.arguments, ctx, kernel);
        case "edit":
          return executeEditTool(call.arguments, ctx, kernel);
        case "grep":
          return executeGrepTool(call.arguments, ctx, kernel);
        case "glob":
          return executeGlobTool(call.arguments, ctx, kernel);
        default: {
          const isEn = isEnglishUiLanguage(
            kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
          );
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Unknown core file tool: "${call.name}"`
                  : `未知的核心文件工具："${call.name}"`,
              },
            ],
            isError: true,
          };
        }
      }
    },
  };
}

/**
 * Register Core's built-in file tools (`read`, `write`, `edit`, `grep`, `glob`)
 * onto the kernel's `tool` extension point if not already registered.
 */
export function registerCoreFileTools(kernel: Kernel): void {
  const existing = kernel.contributions.getAll<ToolProvider>(TOOL_EXTENSION_POINT);
  if (existing.some((p) => p.id === CORE_FILE_TOOLS_PROVIDER_ID)) {
    return;
  }
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    createCoreFileToolsProvider(kernel),
    "core",
  );
}
