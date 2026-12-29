import type {
  LocalizedText,
  ToolDisplayArgSpec,
  ToolDisplayMetadata,
} from "@mira/tool-api";
import type { TFunction } from "i18next";
import type { ToolMetadataEntry } from "../store/tool-metadata-store.ts";
import {
  extractMemoryRetainData,
  formatMemoryRetainPreview,
} from "./memory-display.ts";
import {
  classifyTool,
  detectSemanticFileTarget,
  extractCompactArgs,
  isDirectoryReadResult,
  parseReadPathSelector,
  shortenWorkspacePath,
  summarizeToolTarget,
  type ToolKind,
} from "./tool-display.ts";
import { askHtmlToText } from "./ask-display.ts";
import { describeBashCommand, type CommandIndex } from "./bash-command-display.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const KNOWN_ACRONYMS: Readonly<Record<string, string>> = {
  id: "ID",
  ids: "IDs",
  pr: "PR",
  prs: "PRs",
  url: "URL",
  uri: "URI",
  api: "API",
  mcp: "MCP",
  lsp: "LSP",
  ast: "AST",
  json: "JSON",
  html: "HTML",
  css: "CSS",
  sql: "SQL",
  ssh: "SSH",
  git: "Git",
  github: "GitHub",
  cwd: "CWD",
  env: "Env",
  ttl: "TTL",
};

/**
 * Resolves a `LocalizedText` value against the active UI locale (`"zh-CN"`, `"en"`, etc.).
 */
export function resolveLocalizedText(
  text: LocalizedText | undefined,
  locale: string,
): string | undefined {
  if (text === undefined || text === null) return undefined;
  if (typeof text === "string") {
    const trimmed = text.trim();
    return trimmed || undefined;
  }
  const normLocale = locale.trim() || "en";
  if (typeof text[normLocale] === "string" && text[normLocale]!.trim()) {
    return text[normLocale]!.trim();
  }
  const lowerLocale = normLocale.toLowerCase();
  const baseLang = lowerLocale.split(/[-_]/)[0] ?? lowerLocale;

  for (const [k, v] of Object.entries(text)) {
    if (typeof v !== "string" || !v.trim()) continue;
    const kl = k.toLowerCase();
    if (kl === lowerLocale || kl === baseLang || kl.startsWith(`${baseLang}-`)) {
      return v.trim();
    }
  }
  if (typeof text.en === "string" && text.en.trim()) {
    return text.en.trim();
  }
  for (const v of Object.values(text)) {
    if (typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

/**
 * Turns technical identifiers (`snake_case`, `kebab-case`, `camelCase`) into
 * readable human labels as a fallback when no explicit i18n mapping exists.
 */
export function humanizeIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const separated = trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-./]+/g, " ")
    .trim();
  if (!separated) return trimmed;
  return separated
    .split(/\s+/)
    .map((word) => {
      const lower = word.toLowerCase();
      if (KNOWN_ACRONYMS[lower]) return KNOWN_ACRONYMS[lower]!;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

const COMMON_ARG_LABELS: Readonly<Record<string, LocalizedText>> = {
  action: { "zh-CN": "操作", en: "Action" },
  path: { "zh-CN": "路径", en: "Path" },
  filepath: { "zh-CN": "文件", en: "File" },
  targetfile: { "zh-CN": "目标文件", en: "Target file" },
  dir: { "zh-CN": "目录", en: "Directory" },
  directory: { "zh-CN": "目录", en: "Directory" },
  cwd: { "zh-CN": "工作目录", en: "Directory" },
  worktree: { "zh-CN": "工作树", en: "Worktree" },
  branch: { "zh-CN": "分支", en: "Branch" },
  repo: { "zh-CN": "仓库", en: "Repository" },
  owner: { "zh-CN": "所有者", en: "Owner" },
  issuenumber: { "zh-CN": "Issue", en: "Issue" },
  issue: { "zh-CN": "Issue", en: "Issue" },
  prnumber: { "zh-CN": "PR", en: "PR" },
  pr: { "zh-CN": "PR", en: "PR" },
  query: { "zh-CN": "查询", en: "Query" },
  pattern: { "zh-CN": "匹配模式", en: "Pattern" },
  glob: { "zh-CN": "文件过滤", en: "Filter" },
  include: { "zh-CN": "包含范围", en: "Include" },
  exclude: { "zh-CN": "排除范围", en: "Exclude" },
  url: { "zh-CN": "链接", en: "URL" },
  uri: { "zh-CN": "地址", en: "URI" },
  timeout: { "zh-CN": "超时", en: "Timeout" },
  timeoutms: { "zh-CN": "超时(ms)", en: "Timeout (ms)" },
  limit: { "zh-CN": "数量上限", en: "Limit" },
  offset: { "zh-CN": "起始位置", en: "Offset" },
  startline: { "zh-CN": "起始行", en: "Start line" },
  endline: { "zh-CN": "结束行", en: "End line" },
  line: { "zh-CN": "行号", en: "Line" },
  column: { "zh-CN": "列号", en: "Column" },
  reason: { "zh-CN": "原因", en: "Reason" },
  mode: { "zh-CN": "模式", en: "Mode" },
  model: { "zh-CN": "模型", en: "Model" },
  title: { "zh-CN": "标题", en: "Title" },
  summary: { "zh-CN": "摘要", en: "Summary" },
  status: { "zh-CN": "状态", en: "Status" },
  state: { "zh-CN": "状态", en: "State" },
  force: { "zh-CN": "强制执行", en: "Force" },
  name: { "zh-CN": "名称", en: "Name" },
  role: { "zh-CN": "角色", en: "Role" },
  id: { "zh-CN": "编号", en: "ID" },
  agentid: { "zh-CN": "代理", en: "Agent" },
  agentids: { "zh-CN": "代理列表", en: "Agents" },
  description: { "zh-CN": "说明", en: "Description" },
  prompt: { "zh-CN": "提示", en: "Prompt" },
  message: { "zh-CN": "消息", en: "Message" },
  scope: { "zh-CN": "范围", en: "Scope" },
  label: { "zh-CN": "标签", en: "Label" },
  labels: { "zh-CN": "标签", en: "Labels" },
  filter: { "zh-CN": "筛选", en: "Filter" },
  recursive: { "zh-CN": "递归", en: "Recursive" },
  depth: { "zh-CN": "深度", en: "Depth" },
  count: { "zh-CN": "数量", en: "Count" },
  page: { "zh-CN": "页码", en: "Page" },
  format: { "zh-CN": "格式", en: "Format" },
  target: { "zh-CN": "目标", en: "Target" },
  source: { "zh-CN": "来源", en: "Source" },
  language: { "zh-CN": "语言", en: "Language" },
  symbol: { "zh-CN": "符号", en: "Symbol" },
  paths: { "zh-CN": "路径", en: "Paths" },
  kind: { "zh-CN": "类型", en: "Kind" },
  category: { "zh-CN": "分类", en: "Category" },
  tags: { "zh-CN": "标签", en: "Tags" },
  cron: { "zh-CN": "定时规则", en: "Schedule" },
  enabled: { "zh-CN": "已启用", en: "Enabled" },
  background: { "zh-CN": "后台运行", en: "Background" },
  thinking: { "zh-CN": "思考强度", en: "Thinking" },
  ok: { "zh-CN": "成功", en: "Succeeded" },
  success: { "zh-CN": "成功", en: "Succeeded" },
  error: { "zh-CN": "错误", en: "Error" },
  result: { "zh-CN": "结果", en: "Result" },
  output: { "zh-CN": "输出", en: "Output" },
  issueid: { "zh-CN": "Issue", en: "Issue" },
  sessionid: { "zh-CN": "会话", en: "Session" },
  runid: { "zh-CN": "运行编号", en: "Run" },
  taskid: { "zh-CN": "任务编号", en: "Task" },
  timeoutseconds: { "zh-CN": "超时(秒)", en: "Timeout (s)" },
  timedout: { "zh-CN": "已超时", en: "Timed out" },
  cancelled: { "zh-CN": "已取消", en: "Cancelled" },
  timeoutanswers: { "zh-CN": "超时默认回答", en: "Timeout answers" },
  fields: { "zh-CN": "问题", en: "Questions" },
  html: { "zh-CN": "内容", en: "Content" },
  askuser: { "zh-CN": "直接问你", en: "Ask you directly" },
  answer: { "zh-CN": "回答", en: "Answer" },
  answeredby: { "zh-CN": "回答者", en: "Answered by" },
  createdat: { "zh-CN": "创建时间", en: "Created" },
  updatedat: { "zh-CN": "更新时间", en: "Updated" },
  duration: { "zh-CN": "耗时", en: "Duration" },
  durationms: { "zh-CN": "耗时(ms)", en: "Duration (ms)" },
  exitcode: { "zh-CN": "退出码", en: "Exit code" },
  total: { "zh-CN": "总数", en: "Total" },
  next: { "zh-CN": "下一步", en: "Next" },
  note: { "zh-CN": "备注", en: "Note" },
  notes: { "zh-CN": "备注", en: "Notes" },
  content: { "zh-CN": "内容", en: "Content" },
  text: { "zh-CN": "文本", en: "Text" },
  question: { "zh-CN": "问题", en: "Question" },
  options: { "zh-CN": "选项", en: "Options" },
  priority: { "zh-CN": "优先级", en: "Priority" },
  version: { "zh-CN": "版本", en: "Version" },
  author: { "zh-CN": "作者", en: "Author" },
  commit: { "zh-CN": "提交", en: "Commit" },
  sha: { "zh-CN": "提交", en: "Commit" },
  base: { "zh-CN": "目标分支", en: "Base" },
  head: { "zh-CN": "来源分支", en: "Head" },
  body: { "zh-CN": "正文", en: "Body" },
  channel: { "zh-CN": "渠道", en: "Channel" },
  level: { "zh-CN": "级别", en: "Level" },
};

/** Localized label for a common argument/result key (`issue_id`, `timeoutSeconds`, `exit-code` all normalize). */
function commonArgLabel(key: string, locale: string): string | undefined {
  return resolveLocalizedText(
    COMMON_ARG_LABELS[key.replace(/[_\-\s]/g, "").toLowerCase()],
    locale,
  );
}

const PATH_ARG_KEYS = new Set([
  "path",
  "file_path",
  "filepath",
  "targetfile",
  "dir",
  "directory",
  "cwd",
  "worktree",
  "excludeworktree",
  "searchpath",
]);

const MONOSPACE_ARG_KEYS = new Set([
  "path",
  "file_path",
  "filepath",
  "targetfile",
  "dir",
  "directory",
  "cwd",
  "worktree",
  "excludeworktree",
  "branch",
  "paths",
  "pattern",
  "glob",
  "url",
  "uri",
  "id",
  "agentid",
  "issuenumber",
  "prnumber",
  "model",
  "cron",
  "symbol",
]);

/**
 * Built-in display metadata for Mira core tools (and fallback for first-party
 * plugins before `tools.list` metadata loads or in offline fixtures/tests).
 * Dynamic `ToolDisplayMetadata` returned by `tools.list` always takes priority.
 */
const BUILTIN_TOOL_DISPLAY: Readonly<Record<string, ToolDisplayMetadata>> = {
  read: {
    title: { "zh-CN": "读取文件", en: "Read File" },
    verb: { "zh-CN": "已读取", en: "Analyzed" },
    runningVerb: { "zh-CN": "读取中", en: "Reading" },
  },
  read_file: {
    title: { "zh-CN": "读取文件", en: "Read File" },
    verb: { "zh-CN": "已读取", en: "Analyzed" },
    runningVerb: { "zh-CN": "读取中", en: "Reading" },
  },
  view_file: {
    title: { "zh-CN": "查看文件", en: "View File" },
    verb: { "zh-CN": "已读取", en: "Analyzed" },
    runningVerb: { "zh-CN": "读取中", en: "Reading" },
  },
  edit: {
    title: { "zh-CN": "编辑文件", en: "Edit File" },
    verb: { "zh-CN": "已编辑", en: "Edited" },
    runningVerb: { "zh-CN": "编辑中", en: "Editing" },
  },
  edit_file: {
    title: { "zh-CN": "编辑文件", en: "Edit File" },
    verb: { "zh-CN": "已编辑", en: "Edited" },
    runningVerb: { "zh-CN": "编辑中", en: "Editing" },
  },
  write: {
    title: { "zh-CN": "写入文件", en: "Write File" },
    verb: { "zh-CN": "已写入", en: "Wrote" },
    runningVerb: { "zh-CN": "写入中", en: "Writing" },
  },
  write_file: {
    title: { "zh-CN": "写入文件", en: "Write File" },
    verb: { "zh-CN": "已写入", en: "Wrote" },
    runningVerb: { "zh-CN": "写入中", en: "Writing" },
  },
  delete: {
    title: { "zh-CN": "删除文件", en: "Delete File" },
    verb: { "zh-CN": "已删除", en: "Deleted" },
    runningVerb: { "zh-CN": "删除中", en: "Deleting" },
  },
  bash: {
    title: { "zh-CN": "终端命令", en: "Terminal" },
    verb: { "zh-CN": "已执行命令", en: "Ran command" },
    runningVerb: { "zh-CN": "执行命令中", en: "Running command" },
  },
  eval: {
    title: { "zh-CN": "执行脚本", en: "Run Script" },
    verb: { "zh-CN": "已执行脚本", en: "Ran script" },
    runningVerb: { "zh-CN": "执行脚本中", en: "Running script" },
  },
  grep: {
    title: { "zh-CN": "代码检索", en: "Search Code" },
    verb: { "zh-CN": "已检索", en: "Searched" },
    runningVerb: { "zh-CN": "检索中", en: "Searching" },
  },
  glob: {
    title: { "zh-CN": "查找文件", en: "Find Files" },
    verb: { "zh-CN": "已查找", en: "Listed" },
    runningVerb: { "zh-CN": "查找中", en: "Listing" },
  },
  task: {
    title: { "zh-CN": "子代理", en: "Subagent" },
    verb: { "zh-CN": "子代理", en: "Agent" },
    runningVerb: { "zh-CN": "派发中", en: "Running" },
  },
  wait: {
    title: { "zh-CN": "等待代理", en: "Wait for Agent" },
    verb: { "zh-CN": "已等待", en: "Waited" },
    runningVerb: { "zh-CN": "等待中", en: "Waiting" },
  },
  stop_work: {
    title: { "zh-CN": "停止工作", en: "Stop Work" },
    verb: { "zh-CN": "已停止", en: "Stopped" },
    runningVerb: { "zh-CN": "停止中", en: "Stopping" },
  },
  fetch: {
    title: { "zh-CN": "访问网页", en: "Fetch Web" },
    verb: { "zh-CN": "已访问", en: "Fetched" },
    runningVerb: { "zh-CN": "访问中", en: "Fetching" },
  },
  retain: {
    title: { "zh-CN": "保存记忆", en: "Save Memory" },
    verb: { "zh-CN": "已记住", en: "Saved" },
    runningVerb: { "zh-CN": "记忆中", en: "Saving" },
    summaryArgs: ["title", "summary", "content"],
    args: {
      scope: {
        label: { "zh-CN": "范围", en: "Scope" },
        valueLabels: {
          project: { "zh-CN": "当前项目", en: "Project" },
          global: { "zh-CN": "全局", en: "Global" },
        },
      },
      category: { label: { "zh-CN": "分类", en: "Category" } },
      tags: { label: { "zh-CN": "标签", en: "Tags" } },
    },
  },
  recall: {
    title: { "zh-CN": "检索记忆", en: "Recall Memory" },
    verb: { "zh-CN": "已检索", en: "Recalled" },
    runningVerb: { "zh-CN": "检索中", en: "Recalling" },
    summaryArgs: ["query"],
    args: {
      query: { label: { "zh-CN": "检索词", en: "Query" } },
      scope: {
        label: { "zh-CN": "范围", en: "Scope" },
        valueLabels: {
          project: { "zh-CN": "当前项目", en: "Project" },
          global: { "zh-CN": "全局", en: "Global" },
        },
      },
      limit: { label: { "zh-CN": "返回条数", en: "Limit" } },
    },
  },
  reflect: {
    title: { "zh-CN": "整理记忆", en: "Reflect Memory" },
    verb: { "zh-CN": "已整理", en: "Reflected" },
    runningVerb: { "zh-CN": "整理中", en: "Reflecting" },
    summaryArgs: ["query", "topic"],
  },
  todo: {
    title: { "zh-CN": "任务清单", en: "Task List" },
    verb: { "zh-CN": "已更新", en: "Updated" },
    runningVerb: { "zh-CN": "更新中", en: "Updating" },
    actionArg: "action",
    actions: {
      list: {
        verb: { "zh-CN": "已查看", en: "Checked" },
        runningVerb: { "zh-CN": "查看中", en: "Checking" },
        label: { "zh-CN": "查看清单", en: "List tasks" },
      },
      read: {
        verb: { "zh-CN": "已查看", en: "Checked" },
        runningVerb: { "zh-CN": "查看中", en: "Checking" },
        label: { "zh-CN": "查看清单", en: "Read list" },
      },
      write: {
        verb: { "zh-CN": "已更新", en: "Updated" },
        runningVerb: { "zh-CN": "更新中", en: "Updating" },
        label: { "zh-CN": "更新清单", en: "Update list" },
      },
      add: {
        verb: { "zh-CN": "已添加", en: "Added" },
        runningVerb: { "zh-CN": "添加中", en: "Adding" },
        label: { "zh-CN": "添加任务", en: "Add task" },
      },
      update: {
        verb: { "zh-CN": "已更新", en: "Updated" },
        runningVerb: { "zh-CN": "更新中", en: "Updating" },
        label: { "zh-CN": "更新任务", en: "Update task" },
      },
      remove: {
        verb: { "zh-CN": "已移除", en: "Removed" },
        runningVerb: { "zh-CN": "移除中", en: "Removing" },
        label: { "zh-CN": "移除任务", en: "Remove task" },
      },
      clear: {
        verb: { "zh-CN": "已清空", en: "Cleared" },
        runningVerb: { "zh-CN": "清空中", en: "Clearing" },
        label: { "zh-CN": "清空清单", en: "Clear list" },
      },
    },
    args: {
      action: {
        label: { "zh-CN": "操作", en: "Action" },
        valueLabels: {
          list: { "zh-CN": "查看清单", en: "List tasks" },
          read: { "zh-CN": "查看清单", en: "Read list" },
          write: { "zh-CN": "更新清单", en: "Update list" },
          add: { "zh-CN": "添加任务", en: "Add task" },
          update: { "zh-CN": "更新任务", en: "Update task" },
          remove: { "zh-CN": "移除任务", en: "Remove task" },
          clear: { "zh-CN": "清空清单", en: "Clear list" },
        },
      },
    },
  },
  ask: {
    title: { "zh-CN": "向你确认", en: "Ask User" },
    verb: { "zh-CN": "已确认", en: "Asked" },
    runningVerb: { "zh-CN": "等待回复", en: "Waiting for reply" },
    summaryArgs: ["title", "question"],
  },
  automation: {
    title: { "zh-CN": "自动化任务", en: "Automation" },
    verb: { "zh-CN": "已配置", en: "Updated" },
    runningVerb: { "zh-CN": "配置中", en: "Updating" },
    actionArg: "action",
    actions: {
      list: {
        verb: { "zh-CN": "已查看", en: "Listed" },
        runningVerb: { "zh-CN": "查看中", en: "Listing" },
        label: { "zh-CN": "查看列表", en: "List" },
      },
      create: {
        verb: { "zh-CN": "已创建", en: "Created" },
        runningVerb: { "zh-CN": "创建中", en: "Creating" },
        label: { "zh-CN": "创建任务", en: "Create" },
      },
      update: {
        verb: { "zh-CN": "已更新", en: "Updated" },
        runningVerb: { "zh-CN": "更新中", en: "Updating" },
        label: { "zh-CN": "更新任务", en: "Update" },
      },
      delete: {
        verb: { "zh-CN": "已删除", en: "Deleted" },
        runningVerb: { "zh-CN": "删除中", en: "Deleting" },
        label: { "zh-CN": "删除任务", en: "Delete" },
      },
      run: {
        verb: { "zh-CN": "已触发", en: "Triggered" },
        runningVerb: { "zh-CN": "运行中", en: "Running" },
        label: { "zh-CN": "立即运行", en: "Run now" },
      },
    },
    summaryArgs: ["name", "id"],
  },
  select_model: {
    title: { "zh-CN": "切换模型", en: "Switch Model" },
    verb: { "zh-CN": "已切换", en: "Switched" },
    runningVerb: { "zh-CN": "切换中", en: "Switching" },
    summaryArgs: ["model", "tier"],
    args: {
      model: { label: { "zh-CN": "模型", en: "Model" }, monospace: true },
      tier: { label: { "zh-CN": "档位", en: "Tier" } },
      reason: { label: { "zh-CN": "原因", en: "Reason" } },
    },
  },
  ast_edit: {
    title: { "zh-CN": "结构化编辑", en: "AST Edit" },
    verb: { "zh-CN": "已重构", en: "Refactored" },
    runningVerb: { "zh-CN": "重构中", en: "Refactoring" },
    summaryArgs: ["path", "pattern"],
  },
  lsp: {
    title: { "zh-CN": "代码语义分析", en: "Code Intelligence" },
    verb: { "zh-CN": "已分析", en: "Analyzed" },
    runningVerb: { "zh-CN": "分析中", en: "Analyzing" },
    actionArg: "action",
    actions: {
      definition: {
        verb: { "zh-CN": "已定位定义", en: "Found definition" },
        runningVerb: { "zh-CN": "查找定义中", en: "Finding definition" },
        label: { "zh-CN": "跳转定义", en: "Go to definition" },
      },
      references: {
        verb: { "zh-CN": "已查找引用", en: "Found references" },
        runningVerb: { "zh-CN": "查找引用中", en: "Finding references" },
        label: { "zh-CN": "查找引用", en: "Find references" },
      },
      diagnostics: {
        verb: { "zh-CN": "已检查诊断", en: "Checked diagnostics" },
        runningVerb: { "zh-CN": "检查诊断中", en: "Checking diagnostics" },
        label: { "zh-CN": "代码诊断", en: "Diagnostics" },
      },
      hover: {
        verb: { "zh-CN": "已查看类型", en: "Inspected type" },
        runningVerb: { "zh-CN": "查看类型中", en: "Inspecting type" },
        label: { "zh-CN": "类型信息", en: "Type info" },
      },
      symbols: {
        verb: { "zh-CN": "已列出符号", en: "Listed symbols" },
        runningVerb: { "zh-CN": "列出符号中", en: "Listing symbols" },
        label: { "zh-CN": "文档符号", en: "Symbols" },
      },
    },
    summaryArgs: ["path", "symbol"],
  },
  debug: {
    title: { "zh-CN": "调试会话", en: "Debugger" },
    verb: { "zh-CN": "已调试", en: "Debugged" },
    runningVerb: { "zh-CN": "调试中", en: "Debugging" },
    summaryArgs: ["action", "expression"],
  },
  browser: {
    title: { "zh-CN": "浏览器操作", en: "Browser" },
    verb: { "zh-CN": "已访问", en: "Visited" },
    runningVerb: { "zh-CN": "浏览中", en: "Browsing" },
    summaryArgs: ["url", "action"],
  },
  web_search: {
    title: { "zh-CN": "网页搜索", en: "Web Search" },
    verb: { "zh-CN": "已搜索", en: "Searched" },
    runningVerb: { "zh-CN": "搜索中", en: "Searching" },
    summaryArgs: ["query"],
    args: {
      query: { label: { "zh-CN": "查询", en: "Query" } },
      recency: {
        label: { "zh-CN": "时效", en: "Recency" },
        valueLabels: {
          day: { "zh-CN": "24 小时内", en: "Past day" },
          week: { "zh-CN": "一周内", en: "Past week" },
          month: { "zh-CN": "一个月内", en: "Past month" },
          year: { "zh-CN": "一年内", en: "Past year" },
        },
      },
      provider: {
        label: { "zh-CN": "引擎", en: "Provider" },
        monospace: true,
      },
      limit: { label: { "zh-CN": "数量", en: "Limit" } },
    },
  },
  team_mode: {
    title: { "zh-CN": "团队协作模式", en: "Team Mode" },
    verb: { "zh-CN": "已更新", en: "Updated" },
    runningVerb: { "zh-CN": "切换中", en: "Updating" },
    summaryArgs: ["mode", "action"],
  },
  unattended_mode: {
    title: { "zh-CN": "值守模式", en: "Unattended Mode" },
    verb: { "zh-CN": "已更新", en: "Updated" },
    runningVerb: { "zh-CN": "更新中", en: "Updating" },
    summaryArgs: ["enabled", "action"],
  },
  unattended_log: {
    title: { "zh-CN": "值守日志", en: "Unattended Log" },
    verb: { "zh-CN": "已记录", en: "Logged" },
    runningVerb: { "zh-CN": "记录中", en: "Logging" },
    summaryArgs: ["summary", "message"],
  },
  mcp_sign_in: {
    title: { "zh-CN": "登录外部服务", en: "Service Sign-in" },
    verb: { "zh-CN": "已处理登录", en: "Handled sign-in" },
    runningVerb: { "zh-CN": "等待你登录", en: "Waiting for you to sign in" },
    summaryArgs: ["server"],
  },
  report_outcome: {
    title: { "zh-CN": "汇报结果", en: "Report Outcome" },
    verb: { "zh-CN": "已汇报", en: "Reported" },
    runningVerb: { "zh-CN": "汇报中", en: "Reporting" },
    summaryArgs: ["summary", "state", "status"],
    args: {
      state: {
        label: { "zh-CN": "状态", en: "State" },
        valueLabels: {
          done: { "zh-CN": "已完成", en: "Done" },
          needs_user: { "zh-CN": "待确认", en: "Needs input" },
          blocked: { "zh-CN": "已阻塞", en: "Blocked" },
          background: { "zh-CN": "后台运行", en: "In background" },
          can_close: { "zh-CN": "可关闭", en: "Ready to close" },
          failed: { "zh-CN": "失败", en: "Failed" },
          partial: { "zh-CN": "部分完成", en: "Partial" },
        },
      },
      summary: { label: { "zh-CN": "摘要", en: "Summary" } },
    },
  },
  yield: {
    title: { "zh-CN": "提交阶段成果", en: "Submit Result" },
    verb: { "zh-CN": "已提交", en: "Yielded" },
    runningVerb: { "zh-CN": "提交中", en: "Yielding" },
    summaryArgs: ["summary"],
  },
  issue_claim: {
    title: { "zh-CN": "Issue 认领", en: "Issue Claim" },
    actionArg: "action",
    actions: {
      status: {
        verb: { "zh-CN": "已查询", en: "Checked" },
        runningVerb: { "zh-CN": "查询中", en: "Checking" },
        label: { "zh-CN": "查看状态", en: "Check status" },
      },
      acquire: {
        verb: { "zh-CN": "已认领", en: "Claimed" },
        runningVerb: { "zh-CN": "认领中", en: "Claiming" },
        label: { "zh-CN": "认领 Issue", en: "Claim issue" },
      },
      handover: {
        verb: { "zh-CN": "已交接", en: "Handed over" },
        runningVerb: { "zh-CN": "交接中", en: "Handing over" },
        label: { "zh-CN": "交接认领", en: "Handover claim" },
      },
      release: {
        verb: { "zh-CN": "已释放", en: "Released" },
        runningVerb: { "zh-CN": "释放中", en: "Releasing" },
        label: { "zh-CN": "释放认领", en: "Release claim" },
      },
    },
    summaryArgs: ["issueNumber", "branch"],
    args: {
      action: {
        label: { "zh-CN": "操作", en: "Action" },
        valueLabels: {
          status: { "zh-CN": "查看状态", en: "Check status" },
          acquire: { "zh-CN": "认领 Issue", en: "Claim issue" },
          handover: { "zh-CN": "交接认领", en: "Handover claim" },
          release: { "zh-CN": "释放认领", en: "Release claim" },
        },
      },
      issueNumber: {
        label: { "zh-CN": "Issue", en: "Issue" },
        prefix: "#",
        monospace: true,
      },
      branch: { label: { "zh-CN": "分支", en: "Branch" }, monospace: true },
      paths: { label: { "zh-CN": "涉及路径", en: "Paths" }, monospace: true },
      worktree: { label: { "zh-CN": "工作树", en: "Worktree" }, monospace: true },
      allowOverlap: { label: { "zh-CN": "允许重叠原因", en: "Overlap reason" } },
      ignoreBlocked: { label: { "zh-CN": "跳过阻塞原因", en: "Unblock reason" } },
      ignoreParent: { label: { "zh-CN": "放行总纲原因", en: "Parent issue reason" } },
      force: { label: { "zh-CN": "强制执行", en: "Force" } },
      cwd: { label: { "zh-CN": "工作目录", en: "Directory" }, monospace: true },
    },
  },
  github_issue_overlap: {
    title: { "zh-CN": "路径冲突检查", en: "Path Overlap Check" },
    verb: { "zh-CN": "已检查", en: "Checked" },
    runningVerb: { "zh-CN": "检查中", en: "Checking" },
    summaryArgs: ["paths"],
    args: {
      paths: { label: { "zh-CN": "检查路径", en: "Paths" }, monospace: true },
      excludeWorktree: {
        label: { "zh-CN": "排除工作树", en: "Exclude worktree" },
        monospace: true,
      },
      cwd: { label: { "zh-CN": "工作目录", en: "Directory" }, monospace: true },
    },
  },
};

export interface FormattedToolArg {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly rawValue: string;
  readonly monospace: boolean;
}

export type ToolPresentationIcon =
  | "folder"
  | "issue"
  | "pr"
  | "git"
  | "skill"
  | "rule"
  | "memory"
  | "settings"
  | "docs"
  | "server"
  | "note"
  | "artifact"
  | "history"
  | "report"
  | "session"
  | "todo"
  | "ask"
  | "clock"
  | "model"
  | "code"
  | "braces"
  | "command";

export interface ResolvedToolPresentation {
  readonly rawName: string;
  readonly kind: ToolKind;
  readonly icon?: ToolPresentationIcon;
  readonly verb: string;
  readonly title: string;
  readonly serverName?: string;
  readonly summary: string | null;
  /** Bash only: `summary` is a readable rewrite of the raw command. */
  readonly readableCommand?: { readonly readOnly: boolean };
  readonly args: readonly FormattedToolArg[];
  readonly hasCustomMetadata: boolean;
}

function defaultVerbKeyForKind(kind: ToolKind, running: boolean): string {
  if (running) {
    if (kind === "read") return "stream.toolVerb.readRunning";
    if (kind === "edit") return "stream.toolVerb.editRunning";
    if (kind === "write") return "stream.toolVerb.writeRunning";
    if (kind === "bash") return "stream.toolVerb.bashRunning";
  }
  switch (kind) {
    case "read":
    case "edit":
    case "write":
    case "delete":
    case "search":
    case "glob":
    case "bash":
    case "web":
    case "subagent":
    case "mcp":
      return `stream.toolVerb.${kind}`;
    default:
      return "stream.toolVerb.other";
  }
}

function formatSingleArgValue(
  key: string,
  rawStr: string,
  rawVal: unknown,
  spec: ToolDisplayArgSpec | undefined,
  locale: string,
  t: TFunction,
  cwd?: string,
): string {
  const lowerKey = key.toLowerCase();
  if (typeof rawVal === "boolean") {
    return rawVal ? t("stream.boolYes") : t("stream.boolNo");
  }
  if (spec?.valueLabels) {
    const exact = spec.valueLabels[rawStr] ?? spec.valueLabels[rawStr.toLowerCase()];
    const mapped = resolveLocalizedText(exact, locale);
    if (mapped) return mapped;
  }
  let displayVal = PATH_ARG_KEYS.has(lowerKey)
    ? shortenWorkspacePath(rawStr, cwd)
    : lowerKey === "html" || /^\s*<[a-z][^>]*>/i.test(rawStr)
      ? askHtmlToText(rawStr).replace(/\s*\n\s*/g, " ")
      : rawStr;
  if (spec?.prefix && !displayVal.startsWith(spec.prefix)) {
    displayVal = `${spec.prefix}${displayVal}`;
  }
  if (spec?.suffix && !displayVal.endsWith(spec.suffix)) {
    displayVal = `${displayVal}${spec.suffix}`;
  }
  return displayVal;
}
/** Friendly names for internal resource URI schemes used with file tools. */
const VIRTUAL_RESOURCE_LABELS: Readonly<Record<string, LocalizedText>> = {
  skill: { "zh-CN": "技能", en: "Skill" },
  rule: { "zh-CN": "规则", en: "Rule" },
  local: { "zh-CN": "共享笔记", en: "Shared Note" },
  memory: { "zh-CN": "记忆", en: "Memory" },
  mcp: { "zh-CN": "MCP 资源", en: "MCP Resource" },
  issue: { "zh-CN": "GitHub Issue", en: "GitHub Issue" },
  pr: { "zh-CN": "Pull Request", en: "Pull Request" },
  cfg: { "zh-CN": "设置项", en: "Settings" },
  ssh: { "zh-CN": "远程文件", en: "Remote File" },
  help: { "zh-CN": "帮助文档", en: "Help Docs" },
  omp: { "zh-CN": "帮助文档", en: "Help Docs" },
  docs: { "zh-CN": "帮助文档", en: "Help Docs" },
  artifact: { "zh-CN": "输出记录", en: "Output Log" },
  history: { "zh-CN": "会话记录", en: "Session History" },
  out: { "zh-CN": "进度汇报", en: "Progress Report" },
  agent: { "zh-CN": "子代理", en: "Agent" },
  proc: { "zh-CN": "后台任务", en: "Background Task" },
  session: { "zh-CN": "会话", en: "Session" },
};

const VIRTUAL_RESOURCE_ICONS: Readonly<Record<string, ToolPresentationIcon>> = {
  skill: "skill",
  rule: "rule",
  local: "note",
  memory: "memory",
  issue: "issue",
  pr: "pr",
  cfg: "settings",
  ssh: "server",
  help: "docs",
  omp: "docs",
  docs: "docs",
  artifact: "artifact",
  history: "history",
  out: "report",
  session: "session",
};

const BUILTIN_TOOL_ICONS: Readonly<Record<string, ToolPresentationIcon>> = {
  ls: "folder",
  list_dir: "folder",
  list_files: "folder",
  retain: "memory",
  recall: "memory",
  reflect: "memory",
  todo: "todo",
  ask: "ask",
  automation: "clock",
  wait: "clock",
  select_model: "model",
  lsp: "code",
  ast_edit: "braces",
};

/** `scheme://a/b?x` → `a/b`; empty → `null` so the summary is hidden. */
function stripVirtualScheme(uri: string): string | null {
  const rest = uri.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^\/+/, "");
  const q = rest.search(/[?#]/);
  return (q >= 0 ? rest.slice(0, q) : rest).replace(/\/+$/, "") || null;
}

/**
 * Resolves user-facing, localized presentation for any tool call without
 * touching underlying tool names or arguments.
 */
export function resolveToolPresentation(
  rawName: string,
  input: unknown,
  options: {
    readonly locale: string;
    readonly t: TFunction;
    readonly cwd?: string;
    readonly output?: unknown;
    readonly registry?: Readonly<Record<string, ToolMetadataEntry>>;
    readonly running?: boolean;
    readonly interrupted?: boolean;
    readonly kindOverride?: ToolKind;
    readonly commandIndex?: CommandIndex;
  },
): ResolvedToolPresentation {
  const {
    locale,
    t,
    cwd,
    output,
    registry,
    running = false,
    interrupted = false,
    kindOverride,
    commandIndex,
  } = options;

  const trimmedName = rawName.trim();
  const lowerName = trimmedName.toLowerCase();
  const classified = classifyTool(trimmedName);
  const inputObj = isRecord(input) ? input : undefined;

  // Detect virtual / remote URLs or directories passed to `read` so UI labels & icons reflect the real target instead of "Read File"
  let readVirtualOverride:
    | {
        readonly kind: ToolKind;
        readonly icon?: ToolPresentationIcon;
        readonly verb: LocalizedText;
        readonly runningVerb: LocalizedText;
        readonly title: LocalizedText;
        /** Friendly summary replacing the raw URI; `null` hides it. */
        readonly summary?: string | null;
      }
    | undefined;
  if (classified.kind === "read" && inputObj) {
    const rawReadPath =
      typeof inputObj.path === "string"
        ? inputObj.path.trim()
        : typeof inputObj.Path === "string"
          ? inputObj.Path.trim()
          : "";
    const lowerPath = rawReadPath.toLowerCase();
    if (lowerPath.startsWith("session://")) {
      const withoutScheme = rawReadPath.slice("session://".length).replace(/^\/+/, "");
      const qIdx = withoutScheme.indexOf("?");
      const route = (qIdx >= 0 ? withoutScheme.slice(0, qIdx) : withoutScheme)
        .replace(/\/+$/, "")
        .trim()
        .toLowerCase();
      const sp = new URLSearchParams(
        qIdx >= 0 ? withoutScheme.slice(qIdx + 1) : "",
      );
      const hasQuery = Boolean(
        (sp.get("q") ?? sp.get("query") ?? sp.get("search") ?? "").trim(),
      );
      if (route === "search" || route.startsWith("search/") || hasQuery) {
        readVirtualOverride = {
          kind: "search",
          verb: { "zh-CN": "已检索会话", en: "Searched sessions" },
          runningVerb: { "zh-CN": "检索会话中", en: "Searching sessions" },
          title: { "zh-CN": "检索会话", en: "Search Sessions" },
        };
      } else if (!route || route === "list") {
        readVirtualOverride = {
          kind: "search",
          verb: { "zh-CN": "已列出会话", en: "Listed sessions" },
          runningVerb: { "zh-CN": "读取会话列表", en: "Listing sessions" },
          title: { "zh-CN": "会话列表", en: "List Sessions" },
        };
      } else {
        readVirtualOverride = {
          kind: "read",
          icon: "session",
          verb: { "zh-CN": "已读取会话", en: "Read session" },
          runningVerb: { "zh-CN": "读取会话中", en: "Reading session" },
          title: { "zh-CN": "读取会话", en: "Read Session" },
        };
      }
    } else if (
      lowerPath.startsWith("mira://session/") ||
      lowerPath.startsWith("mira:///session/")
    ) {
      readVirtualOverride = {
        kind: "read",
        icon: "session",
        verb: { "zh-CN": "已读取会话", en: "Read session" },
        runningVerb: { "zh-CN": "读取会话中", en: "Reading session" },
        title: { "zh-CN": "读取会话", en: "Read Session" },
      };
    } else if (/^https?:\/\//i.test(rawReadPath)) {
      readVirtualOverride = {
        kind: "web",
        verb: { "zh-CN": "已读取网页", en: "Fetched URL" },
        runningVerb: { "zh-CN": "读取网页中", en: "Fetching URL" },
        title: { "zh-CN": "读取网页", en: "Fetch URL" },
      };
    } else if (lowerPath.startsWith("git://")) {
      readVirtualOverride = {
        kind: "read",
        icon: "git",
        verb: { "zh-CN": "已查询 Git", en: "Queried Git" },
        runningVerb: { "zh-CN": "查询 Git 中", en: "Querying Git" },
        title: { "zh-CN": "Git 查询", en: "Git Query" },
      };
    } else if (
      lowerPath.startsWith("agent://") ||
      lowerPath.startsWith("history://") ||
      lowerPath.startsWith("proc://")
    ) {
      readVirtualOverride = {
        kind: "subagent",
        ...(lowerPath.startsWith("history://") ? { icon: "history" as const } : {}),
        verb: { "zh-CN": "已查看状态", en: "Inspected state" },
        runningVerb: { "zh-CN": "查看状态中", en: "Inspecting state" },
        title: { "zh-CN": "查看运行状态", en: "Inspect State" },
        summary: stripVirtualScheme(rawReadPath),
      };
    } else if (
      !/^[a-z][a-z0-9+.-]*:\/\//i.test(rawReadPath) &&
      isDirectoryReadResult(rawReadPath, output)
    ) {
      readVirtualOverride = {
        kind: "read",
        icon: "folder",
        verb: { "zh-CN": "已查看", en: "Listed" },
        runningVerb: { "zh-CN": "查看中", en: "Listing" },
        title: { "zh-CN": "查看目录", en: "List Directory" },
      };
    }
  } else if (classified.kind === "write" && inputObj) {
    const rawWritePath =
      typeof inputObj.path === "string"
        ? inputObj.path.trim()
        : typeof inputObj.Path === "string"
          ? inputObj.Path.trim()
          : "";
    const target = /^(agent|proc|out):\/\/([^/?#]*)(\/[^?#]*)?/i.exec(rawWritePath);
    if (target) {
      const scheme = target[1]!.toLowerCase();
      const id = target[2] ?? "";
      const action = (target[3] ?? "").replace(/^\/+|\/+$/g, "").toLowerCase();
      if (scheme === "proc" && action === "kill") {
        readVirtualOverride = {
          kind: "subagent",
          verb: { "zh-CN": "已停止", en: "Stopped" },
          runningVerb: { "zh-CN": "停止中", en: "Stopping" },
          title: { "zh-CN": "停止后台任务", en: "Stop Background Task" },
          summary: id,
        };
      } else if (scheme === "agent") {
        readVirtualOverride = {
          kind: "subagent",
          verb: { "zh-CN": "已发送", en: "Sent" },
          runningVerb: { "zh-CN": "发送中", en: "Sending" },
          title:
            id === "all"
              ? { "zh-CN": "通知全部子代理", en: "Message All Agents" }
              : { "zh-CN": "给子代理发消息", en: "Message Agent" },
          summary: id === "all" ? null : id,
        };
      } else if (scheme === "out") {
        readVirtualOverride = {
          kind: "other",
          verb: { "zh-CN": "已汇报", en: "Reported" },
          runningVerb: { "zh-CN": "汇报中", en: "Reporting" },
          title: { "zh-CN": "进度汇报", en: "Progress Report" },
          summary: null,
        };
      } else {
        readVirtualOverride = {
          kind: "subagent",
          verb: { "zh-CN": "已发送", en: "Sent" },
          runningVerb: { "zh-CN": "发送中", en: "Sending" },
          title: { "zh-CN": "控制后台任务", en: "Control Background Task" },
          summary: action ? `${id} · ${action}` : id,
        };
      }
    }
  }
  // Remaining internal resource URIs (skills, issues, settings, docs…) read, written or
  // edited through file tools: label them by what they are instead of "Read/Write File".
  if (
    !readVirtualOverride &&
    inputObj &&
    (classified.kind === "read" || classified.kind === "write" || classified.kind === "edit")
  ) {
    let rawPath =
      typeof inputObj.path === "string"
        ? inputObj.path.trim()
        : typeof inputObj.Path === "string"
          ? inputObj.Path.trim()
          : "";
    if (!rawPath && classified.kind === "edit") {
      const patchSource =
        typeof inputObj.patch === "string"
          ? inputObj.patch
          : typeof inputObj.input === "string"
            ? inputObj.input
            : "";
      rawPath =
        /^\s*\[([^\]#\r\n]+?)(?:#[a-fA-F0-9]{4})?\]/m.exec(patchSource)?.[1]?.trim() ?? "";
    }
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rawPath)?.[1]?.toLowerCase();
    const label = scheme ? VIRTUAL_RESOURCE_LABELS[scheme] : undefined;
    if (label) {
      const verbs: Record<"read" | "write" | "edit", readonly [LocalizedText, LocalizedText]> =
        scheme === "skill"
          ? {
              read: [
                { "zh-CN": "已读取技能", en: "Read skill" },
                { "zh-CN": "读取技能中", en: "Reading skill" },
              ],
              write: [
                { "zh-CN": "已更新技能", en: "Updated skill" },
                { "zh-CN": "更新技能中", en: "Updating skill" },
              ],
              edit: [
                { "zh-CN": "已编辑技能", en: "Edited skill" },
                { "zh-CN": "编辑技能中", en: "Editing skill" },
              ],
            }
          : {
              read: [
                { "zh-CN": "已查看", en: "Viewed" },
                { "zh-CN": "查看中", en: "Viewing" },
              ],
              write: [
                { "zh-CN": "已更新", en: "Updated" },
                { "zh-CN": "更新中", en: "Updating" },
              ],
              edit: [
                { "zh-CN": "已修改", en: "Modified" },
                { "zh-CN": "修改中", en: "Modifying" },
              ],
            };
      const [doneVerb, runningVerb] = verbs[classified.kind];
      const stripped = stripVirtualScheme(rawPath);
      const formattedSummary =
        (scheme === "issue" || scheme === "pr") && stripped && /^\d+$/.test(stripped)
          ? `#${stripped}`
          : stripped;
      const virtualIcon = scheme ? VIRTUAL_RESOURCE_ICONS[scheme] : undefined;
      readVirtualOverride = {
        kind: scheme === "mcp" ? "mcp" : classified.kind,
        ...(virtualIcon ? { icon: virtualIcon } : {}),
        verb: doneVerb,
        runningVerb,
        title: label,
        summary: formattedSummary,
      };
    }
  }
  // Filesystem skill (`.../SKILL.md`) and custom slash command (`.../commands/<name>.md`)
  // targets: surface the semantic type, icon, and actual skill/command name instead of raw `SKILL.md`.
  if (
    !readVirtualOverride &&
    inputObj &&
    (classified.kind === "read" ||
      classified.kind === "write" ||
      classified.kind === "edit" ||
      classified.kind === "delete")
  ) {
    let rawPath =
      typeof inputObj.path === "string"
        ? inputObj.path.trim()
        : typeof inputObj.Path === "string"
          ? inputObj.Path.trim()
          : typeof inputObj.file_path === "string"
            ? inputObj.file_path.trim()
            : typeof inputObj.filePath === "string"
              ? inputObj.filePath.trim()
              : "";
    if (!rawPath && classified.kind === "edit") {
      const patchSource =
        typeof inputObj.patch === "string"
          ? inputObj.patch
          : typeof inputObj.input === "string"
            ? inputObj.input
            : "";
      rawPath =
        /^\s*\[([^\]#\r\n]+?)(?:#[a-fA-F0-9]{4})?\]/m.exec(patchSource)?.[1]?.trim() ?? "";
    }
    if (rawPath) {
      let cleanPath =
        classified.kind === "read" ? parseReadPathSelector(rawPath).cleanPath.trim() : rawPath;
      const uriMatch = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(cleanPath);
      if (uriMatch) {
        const uriScheme = uriMatch[1]!.toLowerCase();
        const uriRest = uriMatch[2] ?? "";
        if (uriScheme === "local") {
          cleanPath = uriRest.replace(/^\/+/, "");
        } else if (uriScheme === "file") {
          const hashIdx = uriRest.indexOf("#");
          const withoutHash = hashIdx >= 0 ? uriRest.slice(0, hashIdx) : uriRest;
          try {
            cleanPath = decodeURIComponent(withoutHash);
          } catch {
            cleanPath = withoutHash;
          }
        } else {
          cleanPath = "";
        }
      }
      const semantic = cleanPath
        ? detectSemanticFileTarget(
            cleanPath,
            classified.kind === "read" ? output : undefined,
          )
        : null;
      if (semantic) {
        const skillVerbs: Record<
          "read" | "write" | "edit" | "delete",
          readonly [LocalizedText, LocalizedText]
        > = {
          read: [
            { "zh-CN": "已读取技能", en: "Read skill" },
            { "zh-CN": "读取技能中", en: "Reading skill" },
          ],
          write: [
            { "zh-CN": "已写入技能", en: "Wrote skill" },
            { "zh-CN": "写入技能中", en: "Writing skill" },
          ],
          edit: [
            { "zh-CN": "已编辑技能", en: "Edited skill" },
            { "zh-CN": "编辑技能中", en: "Editing skill" },
          ],
          delete: [
            { "zh-CN": "已删除技能", en: "Deleted skill" },
            { "zh-CN": "删除技能中", en: "Deleting skill" },
          ],
        };
        const commandVerbs: Record<
          "read" | "write" | "edit" | "delete",
          readonly [LocalizedText, LocalizedText]
        > = {
          read: [
            { "zh-CN": "已读取命令", en: "Read command" },
            { "zh-CN": "读取命令中", en: "Reading command" },
          ],
          write: [
            { "zh-CN": "已写入命令", en: "Wrote command" },
            { "zh-CN": "写入命令中", en: "Writing command" },
          ],
          edit: [
            { "zh-CN": "已编辑命令", en: "Edited command" },
            { "zh-CN": "编辑命令中", en: "Editing command" },
          ],
          delete: [
            { "zh-CN": "已删除命令", en: "Deleted command" },
            { "zh-CN": "删除命令中", en: "Deleting command" },
          ],
        };
        const [doneVerb, runningVerb] =
          semantic.semanticKind === "skill"
            ? skillVerbs[classified.kind]
            : commandVerbs[classified.kind];
        readVirtualOverride = {
          kind: classified.kind,
          icon: semantic.semanticKind === "skill" ? "skill" : "command",
          verb: doneVerb,
          runningVerb,
          title:
            semantic.semanticKind === "skill"
              ? { "zh-CN": "技能", en: "Skill" }
              : { "zh-CN": "命令", en: "Command" },
          summary: semantic.semanticLabel,
        };
      }
    }
  }

  const effectiveKind =
    kindOverride ?? readVirtualOverride?.kind ?? classified.kind;

  const regEntry = registry?.[lowerName];
  const displayMeta: ToolDisplayMetadata | undefined =
    regEntry?.display ?? BUILTIN_TOOL_DISPLAY[lowerName];

  const actionArgName = displayMeta?.actionArg ?? "action";
  const rawActionVal =
    inputObj && typeof inputObj[actionArgName] === "string"
      ? inputObj[actionArgName]!.trim()
      : undefined;
  const actionSpec =
    rawActionVal && displayMeta?.actions
      ? displayMeta.actions[rawActionVal] ??
        displayMeta.actions[rawActionVal.toLowerCase()]
      : undefined;

  // 1. Resolve verb
  let verb: string;
  if (interrupted) {
    verb = t("stream.toolInterrupted");
  } else if (readVirtualOverride) {
    verb =
      resolveLocalizedText(
        running ? readVirtualOverride.runningVerb : readVirtualOverride.verb,
        locale,
      ) ?? t(defaultVerbKeyForKind(effectiveKind, running));
  } else if (lowerName === "wait") {
    verb = t(running ? "stream.toolVerb.waitRunning" : "stream.toolVerb.wait");
  } else {
    const customVerb = running
      ? resolveLocalizedText(actionSpec?.runningVerb ?? displayMeta?.runningVerb, locale)
      : resolveLocalizedText(actionSpec?.verb ?? displayMeta?.verb, locale);
    verb = customVerb ?? t(defaultVerbKeyForKind(effectiveKind, running));
  }

  // 2. Resolve friendly tool title
  const metaTitle = resolveLocalizedText(
    readVirtualOverride?.title ?? displayMeta?.title,
    locale,
  );
  const annotationTitle = regEntry?.title;
  const serverName = classified.serverName
    ? humanizeIdentifier(classified.serverName)
    : undefined;

  let title: string;
  const hasCustomMetadata = Boolean(metaTitle || annotationTitle || displayMeta);
  if (metaTitle) {
    title = metaTitle;
  } else if (annotationTitle) {
    title = annotationTitle;
  } else if (classified.kind === "mcp") {
    title = humanizeIdentifier(classified.displayName);
  } else if (classified.kind === "other") {
    title = humanizeIdentifier(classified.displayName);
  } else {
    title = classified.displayName;
  }

  // 3. Resolve friendly summary
  let summary: string | null = null;
  const memoryRetainData = extractMemoryRetainData(
    trimmedName,
    input,
    output,
    Boolean(options.running),
  );
  if (memoryRetainData) {
    summary = formatMemoryRetainPreview(memoryRetainData, locale, 72);
  }
  if (lowerName === "stop_work" && inputObj) {
    if (inputObj.all === true) {
      summary = t("stream.stopWorkAll");
    } else if (Array.isArray(inputObj.targets) && inputObj.targets.length > 0) {
      summary = t("stream.stopWorkTargets", { count: inputObj.targets.length });
    }
  }
  if (!summary && displayMeta?.summaryArgs && inputObj) {
    const parts: string[] = [];
    for (const argKey of displayMeta.summaryArgs) {
      const rawVal = inputObj[argKey];
      if (rawVal === undefined || rawVal === null || rawVal === "") continue;
      const rawStr =
        typeof rawVal === "string"
          ? rawVal.trim()
          : typeof rawVal === "number" || typeof rawVal === "boolean"
            ? String(rawVal)
            : "";
      if (!rawStr) continue;
      const spec = displayMeta.args?.[argKey];
      const formatted = formatSingleArgValue(
        argKey,
        rawStr,
        rawVal,
        spec,
        locale,
        t,
        cwd,
      );
      if (formatted) {
        parts.push(formatted.length > 48 ? `${formatted.slice(0, 48)}…` : formatted);
      }
    }
    if (parts.length > 0) {
      summary = parts.join(" · ");
    }
  }
  if (!summary && readVirtualOverride && readVirtualOverride.summary !== undefined) {
    summary = readVirtualOverride.summary;
  } else if (!summary) {
    summary = summarizeToolTarget(trimmedName, input, cwd, output);
  }
  let readableCommand: { readonly readOnly: boolean } | undefined;
  if (effectiveKind === "bash" && lowerName !== "eval" && inputObj) {
    const rawCmd = [inputObj.command, inputObj.CommandLine, inputObj.cmd].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    const readable = rawCmd ? describeBashCommand(rawCmd, t, commandIndex) : null;
    if (readable) {
      summary = readable.title;
      readableCommand = { readOnly: readable.readOnly };
    }
  }

  // 4. Resolve friendly compact arguments
  const rawCompactArgs = extractCompactArgs(trimmedName, input);
  const args: FormattedToolArg[] = [];
  for (const item of rawCompactArgs) {
    const spec = displayMeta?.args?.[item.key];
    if (spec?.hidden) continue;

    const lowerKey = item.key.toLowerCase();
    const label =
      resolveLocalizedText(spec?.label, locale) ??
      commonArgLabel(item.key, locale) ??
      humanizeIdentifier(item.key);

    const rawVal = inputObj ? inputObj[item.key] : item.value;
    // Structured payloads (field specs, task batches, nested config) are raw JSON
    // to end users: show an item count for lists and leave objects to the raw view.
    if (rawVal !== null && typeof rawVal === "object" && !Array.isArray(rawVal)) continue;
    const value = Array.isArray(rawVal)
      ? rawVal.every((v) => v === null || typeof v !== "object")
        ? rawVal.map(String).join(", ")
        : t("stream.argItems", { count: rawVal.length })
      : formatSingleArgValue(item.key, item.value, rawVal, spec, locale, t, cwd);
    const monospace =
      spec?.monospace ?? (MONOSPACE_ARG_KEYS.has(lowerKey) && typeof rawVal !== "boolean");

    args.push({
      key: item.key,
      label,
      value,
      rawValue: item.value,
      monospace,
    });
  }

  const resolvedIcon =
    readVirtualOverride?.icon ?? BUILTIN_TOOL_ICONS[lowerName];

  return {
    rawName: trimmedName,
    kind: effectiveKind,
    ...(resolvedIcon ? { icon: resolvedIcon } : {}),
    verb,
    title,
    ...(serverName ? { serverName } : {}),
    summary,
    ...(readableCommand ? { readableCommand } : {}),
    args,
    hasCustomMetadata,
  };
}

export interface SplitToolOutput {
  readonly summary: string;
  readonly rawJson: string;
}

/**
 * Detects outputs that combine a human-readable lead summary with a trailing
 * structured JSON payload (e.g. `"已原子接手 #901 认领锁...\n{\n  \"ok\": true...\n}"`),
 * allowing the default UI view to highlight the readable summary while keeping
 * the full JSON one click away in Raw mode.
 */
export function splitReadableToolOutput(text: string): SplitToolOutput | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // Scan line starts that begin with `{` or `[` to find a valid trailing JSON payload,
  // avoiding false matches on markdown brackets like `[label]` in the lead summary.
  let searchFrom = 0;
  while (searchFrom < trimmed.length) {
    const nl = trimmed.indexOf("\n", searchFrom);
    if (nl === -1) break;
    searchFrom = nl + 1;
    let pos = searchFrom;
    while (pos < trimmed.length && (trimmed[pos] === " " || trimmed[pos] === "\t")) {
      pos++;
    }
    const ch = trimmed[pos];
    if (ch !== "{" && ch !== "[") continue;

    const lead = trimmed.slice(0, nl).trim();
    const candidateJson = trimmed.slice(pos).trim();
    if (!lead || !candidateJson) continue;
    if (lead.startsWith("{") || lead.startsWith("[")) return null;

    try {
      JSON.parse(candidateJson);
      return { summary: lead, rawJson: candidateJson };
    } catch {
      // keep scanning for a later line starting the actual JSON block
    }
  }
  return null;
}

export interface JsonOutputRow {
  readonly label: string;
  readonly value: string;
}

/**
 * Flat JSON object outputs (`{"ok": true, "id": "…"}`) rendered as readable
 * label/value rows instead of a JSON code block. Nested or non-object payloads
 * return null and stay in the raw output view.
 */
export function formatJsonOutputRows(
  text: string,
  locale: string,
  t: TFunction,
): JsonOutputRow[] | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rows: JsonOutputRow[] = [];
  for (const [key, val] of Object.entries(parsed)) {
    if (val === null || val === undefined || val === "") continue;
    let value: string;
    if (typeof val === "boolean") value = val ? t("stream.boolYes") : t("stream.boolNo");
    else if (typeof val === "string" || typeof val === "number") value = String(val);
    else if (Array.isArray(val) && val.every((v) => v === null || typeof v !== "object")) {
      value = val.map(String).join(", ");
    } else return null;
    const label =
      commonArgLabel(key, locale) ?? humanizeIdentifier(key);
    rows.push({ label, value });
  }
  return rows.length > 0 ? rows : null;
}
