import {
  ISSUE_STATUSES,
  issueId,
  normalizeIssueLabels,
  parseIssueId,
  type IssueDetail,
  type IssueProvider,
  type IssueScope,
  type IssueStatus,
  type IssueWritePatch,
} from "@mira/issue-api";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CommandDefinition,
  type JsonSchema,
} from "@mira/ui-api";
import type { InFlightStartTracker } from "./claim-reclaim.ts";
import type { ClaimEngine } from "./claims.ts";
import {
  acquireClaimWithBridge,
  claimTargetForIssue,
  getActiveClaimWithBridge,
  listClaimsWithBridge,
  releaseClaimWithBridge,
  snapshotOfClaim,
} from "./claim-bridge.ts";
import { ISSUE_BOARD_PAGE_ID, type IssueBoardSettings } from "./config.ts";
import type { IssueProviderSource } from "./registry.ts";
import {
  resolveClaimSessionId,
  startIssues,
  triageIssue,
  type IssuePromptMode,
  type IssueStartInput,
  type IssueStartMode,
  type IssueStartResult,
  type ScopedIssueApp,
  type StartSkillResolution,
} from "./start.ts";

export interface IssueCommandDeps {
  readonly source: IssueProviderSource;
  readonly claims: ClaimEngine;
  readonly app: ScopedIssueApp;
  readonly settings: () => IssueBoardSettings;
  readonly holderName: () => string;
  readonly startSkill?: (cwd: string) => Promise<StartSkillResolution | undefined>;
  readonly inFlightStarts?: InFlightStartTracker;
}

interface CommandInput {
  readonly [key: string]: unknown;
}

function inputRecord(input: unknown): CommandInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }
  return input as CommandInput;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function requireCwd(input: CommandInput): string {
  const cwd = optionalString(input.cwd);
  if (!cwd) {
    throw new Error("缺少项目目录");
  }
  return cwd;
}

function optionalStringList(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  if (!Array.isArray(value)) {
    throw new Error("需要字符串列表");
  }
  return value
    .filter((item): item is string | number => typeof item === "string" || typeof item === "number")
    .map((item) => String(item).trim())
    .filter((item) => item.length > 0);
}

function requireId(input: CommandInput): string {
  const id = optionalString(input.id);
  if (!id) {
    throw new Error("缺少需求编号");
  }
  return id;
}

function parseStatus(value: unknown): IssueStatus {
  const status = optionalString(value);
  if (!status || !(ISSUE_STATUSES as readonly string[]).includes(status)) {
    throw new Error(`无效的状态：${String(value)}（可用：${ISSUE_STATUSES.join("、")}）`);
  }
  return status as IssueStatus;
}

async function assignIfSupported(
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  assignee: string | null,
): Promise<void> {
  if (!provider.capabilities.edit || !provider.update) {
    return;
  }
  await provider.update(scope, key, { assignee });
}

async function resolveDetail(
  deps: IssueCommandDeps,
  scope: IssueScope,
  providerId: string | undefined,
  id: string,
): Promise<{ provider: IssueProvider; scope: IssueScope; detail: IssueDetail }> {
  const resolved = await deps.source.getIssue(scope, providerId, id);
  return { provider: resolved.provider, scope: resolved.scope, detail: resolved.detail };
}

async function applyPatch(
  deps: IssueCommandDeps,
  input: CommandInput,
): Promise<IssueDetail> {
  const cwd = requireCwd(input);
  const id = requireId(input);
  const providerId = optionalString(input.provider);
  const resolved = await resolveDetail(deps, { cwd }, providerId, id);
  const provider = resolved.provider;
  if (!provider.capabilities.edit || !provider.update) {
    throw new Error("该需求来源不支持修改需求");
  }
  const rawPatch =
    input.patch && typeof input.patch === "object" && !Array.isArray(input.patch)
      ? (input.patch as CommandInput)
      : {};
  const pick = (key: string): unknown =>
    rawPatch[key] !== undefined ? rawPatch[key] : input[key];
  const patch: {
    title?: string;
    body?: string;
    status?: IssueStatus;
    labels?: string[];
    assignee?: string | null;
    parent?: string | null;
    blockedBy?: string[];
  } = {};
  const titleRaw = pick("title");
  if (titleRaw !== undefined) {
    if (typeof titleRaw !== "string" || !titleRaw.trim()) {
      throw new Error("需求标题不能为空");
    }
    patch.title = titleRaw.trim();
  }
  const bodyRaw = pick("body");
  if (bodyRaw !== undefined) {
    if (typeof bodyRaw !== "string") {
      throw new Error("需求正文必须是文本");
    }
    patch.body = bodyRaw;
  }
  const statusRaw = pick("status");
  if (statusRaw !== undefined) {
    patch.status = parseStatus(statusRaw);
  }
  const labelsRaw = pick("labels");
  if (labelsRaw !== undefined) {
    patch.labels = normalizeIssueLabels(optionalStringList(labelsRaw) ?? []);
  }
  const assigneeRaw = pick("assignee");
  if (assigneeRaw !== undefined) {
    if (assigneeRaw === null || assigneeRaw === "") {
      patch.assignee = null;
    } else if (typeof assigneeRaw === "string") {
      patch.assignee = assigneeRaw.trim() || null;
    } else {
      throw new Error("负责人必须是文本");
    }
  }
  const parentRaw = pick("parent");
  if (parentRaw !== undefined) {
    if (parentRaw === null || parentRaw === "") {
      patch.parent = null;
    } else if (typeof parentRaw === "string") {
      patch.parent = parentRaw.trim() || null;
    } else {
      throw new Error("上级需求必须是文本");
    }
  }
  const blockedRaw = pick("blockedBy");
  if (blockedRaw !== undefined) {
    if (blockedRaw === null) {
      patch.blockedBy = [];
    } else {
      patch.blockedBy = [...new Set(optionalStringList(blockedRaw) ?? [])];
    }
  }
  if (Object.keys(patch).length === 0) {
    throw new Error("没有需要更新的内容");
  }
  const detail = await provider.update(resolved.scope, resolved.detail.ref.key, patch as IssueWritePatch);
  deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
  return detail;
}

const cwdSchema: JsonSchema = {
  type: "string",
  format: "local-path",
  description: "项目目录（默认使用当前目录）",
};
const providerSchema: JsonSchema = {
  type: "string",
  description: "需求来源标识（默认自动选择）",
};
const idSchema: JsonSchema = {
  type: "string",
  description: "需求标识，例如 local:3 或 3",
};

const listInputSchema: JsonSchema = {
  type: "object",
  properties: {
    cwd: cwdSchema,
    provider: providerSchema,
    status: { type: "string", enum: [...ISSUE_STATUSES], description: "按状态筛选" },
    label: { type: "string", description: "按标签筛选" },
    query: { type: "string", description: "按标题、标签或负责人搜索" },
  },
};

const createInputSchema: JsonSchema = {
  type: "object",
  properties: {
    cwd: cwdSchema,
    provider: providerSchema,
    title: { type: "string", description: "需求标题" },
    body: { type: "string", format: "multiline", description: "需求正文（Markdown）" },
    labels: {
      type: "array",
      items: { type: "string" },
      description: "标签列表",
    },
    status: { type: "string", enum: [...ISSUE_STATUSES], description: "初始状态" },
    parent: { type: "string", description: "上级需求" },
    blockedBy: {
      type: "array",
      items: { type: "string" },
      description: "依赖的需求列表",
    },
  },
  required: ["title"],
};

const updateInputSchema: JsonSchema = {
  type: "object",
  properties: {
    cwd: cwdSchema,
    provider: providerSchema,
    id: idSchema,
    patch: {
      type: "object",
      description: "要修改的字段集合",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        status: { type: "string", enum: [...ISSUE_STATUSES] },
        labels: { type: "array", items: { type: "string" } },
      },
    },
    title: { type: "string", description: "需求标题" },
    body: { type: "string", format: "multiline", description: "需求正文（Markdown）" },
    status: { type: "string", enum: [...ISSUE_STATUSES], description: "需求状态" },
    labels: { type: "array", items: { type: "string" }, description: "标签列表" },
    assignee: { type: "string", description: "负责人（留空清除）" },
    parent: { type: "string", description: "上级需求（留空清除）" },
    blockedBy: { type: "array", items: { type: "string" }, description: "依赖的需求列表" },
  },
  required: ["id"],
};

const startInputSchema: JsonSchema = {
  type: "object",
  properties: {
    cwd: cwdSchema,
    provider: providerSchema,
    ids: {
      type: "array",
      items: { type: "string" },
      description: "要开工的需求列表",
    },
    id: { type: "string", description: "单个需求标识" },
    mode: {
      type: "string",
      enum: ["single", "batch", "smart"],
      description: "开工方式：单个、批量或自动筛选",
    },
    batchMode: {
      type: "string",
      enum: ["per-issue", "team-session"],
      description: "批量开工方式：逐条会话或合并到同一会话",
    },
    label: {
      type: "string",
      description: "自动筛选时按标签过滤",
    },
    query: {
      type: "string",
      description: "自动筛选时按关键字搜索",
    },
    fromTriage: {
      type: "string",
      description: "从分诊会话转为开工时传入分诊会话 ID",
    },
    paths: {
      type: "array",
      items: { type: "string" },
      description: "本次开工涉及的路径前缀",
    },
    prompt: { type: "string", format: "multiline", description: "追加的开工说明" },
    branch: { type: "string", description: "自定义工作副本分支名" },
    allowOverlap: {
      type: "string",
      description: "仅改动共享文件时的说明",
    },
    deliveryTarget: {
      type: "string",
      description: "交付目标（auto / pr）",
    },
    model: {
      type: "string",
      format: "model-ref",
      description: "使用的模型，格式：来源/模型[:思考强度]",
    },
    thinkingLevel: { type: "string", description: "思考强度" },
    teamMode: { type: "boolean", description: "是否启用团队协作模式" },
    worktree: { type: "boolean", description: "是否使用独立工作副本" },
    permissionMode: {
      type: "string",
      format: "permission-mode",
      description: "权限模式",
    },
    promptMode: {
      type: "string",
      enum: ["minimal", "full"],
      description: "提示词包含的上下文多少",
    },
    limit: { type: "integer", description: "本次最多开工几个需求" },
    ignoreBlocked: { type: "boolean", description: "忽略未完成的依赖" },
    ignoreParent: { type: "boolean", description: "忽略总纲/父需求限制" },
    requireReady: { type: "boolean", description: "需求已不是可开工状态时跳过" },
    takeover: { type: "boolean", description: "接手已被认领的需求" },
    forceClaim: { type: "boolean", description: "强制覆盖已有认领" },
  },
};

export function createIssueCommands(
  deps: IssueCommandDeps,
): readonly CommandDefinition[] {
  const providersCommand: CommandDefinition = {
    id: "issue.providers",
    domain: "issue",
    action: "providers",
    kind: "query",
    description: "列出当前项目可用的需求来源",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: { cwd: cwdSchema },
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const providers = await deps.source.providerInfos({ cwd });
      return { providers };
    },
  };

  const listCommand: CommandDefinition = {
    id: "issue.list",
    domain: "issue",
    action: "list",
    kind: "query",
    description: "列出项目里的需求",
    cwdFromShell: true,
    inputSchema: listInputSchema,
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const providerId = optionalString(input.provider);
      const statusRaw = optionalString(input.status);
      const filter = {
        ...(statusRaw ? { status: parseStatus(statusRaw) } : {}),
        ...(optionalString(input.label) ? { label: optionalString(input.label)! } : {}),
        ...(optionalString(input.query) ? { query: optionalString(input.query)! } : {}),
      };
      const rawIssues = await deps.source.listIssues(
        { cwd },
        providerId,
        Object.keys(filter).length > 0 ? filter : undefined,
      );
      const activeClaims = await listClaimsWithBridge(deps.source, deps.claims, { cwd }).catch(
        () => [],
      );
      const claimByIssueId = new Map(activeClaims.map((record) => [record.issueId, record]));
      const issues = rawIssues.map((item) => {
        const record = claimByIssueId.get(item.id);
        if (!record) return item;
        const claim = snapshotOfClaim(record);
        const sessionId =
          item.sessionId ??
          (claim.sessionId && claim.sessionId !== "manual" && claim.sessionId !== "cli"
            ? claim.sessionId
            : undefined);
        return {
          ...item,
          claim,
          ...(sessionId ? { sessionId } : {}),
        };
      });
      return { issues };
    },
  };

  const getCommand: CommandDefinition = {
    id: "issue.get",
    domain: "issue",
    action: "get",
    aliases: ["show"],
    kind: "query",
    description: "查看单个需求的正文和评论",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: idSchema,
      },
      required: ["id"],
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const resolved = await resolveDetail(deps, { cwd }, optionalString(input.provider), requireId(input));
      const target = await claimTargetForIssue(
        resolved.provider,
        resolved.scope,
        resolved.detail,
      );
      const record = await getActiveClaimWithBridge(
        deps.claims,
        resolved.provider,
        resolved.scope,
        resolved.detail.ref.key,
        target,
      ).catch(() => undefined);
      if (!record) {
        return resolved.detail;
      }
      const claim = snapshotOfClaim(record);
      const sessionId =
        resolved.detail.sessionId ??
        (claim.sessionId && claim.sessionId !== "manual" && claim.sessionId !== "cli"
          ? claim.sessionId
          : undefined);
      return {
        ...resolved.detail,
        claim,
        ...(sessionId ? { sessionId } : {}),
      };
    },
  };

  const createCommand: CommandDefinition = {
    id: "issue.create",
    domain: "issue",
    action: "create",
    description: "新建一个需求",
    cwdFromShell: true,
    positionalArgs: ["title"],
    inputSchema: createInputSchema,
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const scope: IssueScope = { cwd };
      const resolved = await deps.source.resolveProvider(scope, optionalString(input.provider));
      const provider = resolved.provider;
      if (!provider.capabilities.create || !provider.create) {
        throw new Error("该需求来源不支持新建需求");
      }
      const title = optionalString(input.title);
      if (!title) {
        throw new Error("需求标题不能为空");
      }
      const statusRaw = optionalString(input.status);
      const detail = await provider.create(resolved.scope, {
        title,
        body: typeof input.body === "string" ? input.body : "",
        labels: normalizeIssueLabels(optionalStringList(input.labels) ?? []),
        ...(statusRaw ? { status: parseStatus(statusRaw) } : {}),
        ...(optionalString(input.parent) ? { parent: optionalString(input.parent)! } : {}),
        ...(input.blockedBy !== undefined
          ? { blockedBy: optionalStringList(input.blockedBy) ?? [] }
          : {}),
      });
      deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
      return detail;
    },
  };

  const updateCommand: CommandDefinition = {
    id: "issue.update",
    domain: "issue",
    action: "update",
    description: "修改需求标题、正文、状态、标签或依赖",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: updateInputSchema,
    async handler(rawInput) {
      return applyPatch(deps, inputRecord(rawInput));
    },
  };

  const closeCommand: CommandDefinition = {
    id: "issue.close",
    domain: "issue",
    action: "close",
    description: "把需求标记为已完成",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: idSchema,
      },
      required: ["id"],
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      return applyPatch(deps, { ...input, status: "done" });
    },
  };

  const reopenCommand: CommandDefinition = {
    id: "issue.reopen",
    domain: "issue",
    action: "reopen",
    description: "把已完成的需求重新打开为可开工",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: idSchema,
      },
      required: ["id"],
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      return applyPatch(deps, { ...input, status: "ready" });
    },
  };

  const commentCommand: CommandDefinition = {
    id: "issue.comment",
    domain: "issue",
    action: "comment",
    description: "在需求下追加一条评论",
    cwdFromShell: true,
    positionalArgs: ["id", "body"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: idSchema,
        body: { type: "string", format: "multiline", description: "评论内容" },
        author: { type: "string", description: "评论显示的名字" },
      },
      required: ["id", "body"],
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const id = requireId(input);
      const body = typeof input.body === "string" ? input.body : "";
      if (!body.trim()) {
        throw new Error("评论内容不能为空");
      }
      const resolved = await resolveDetail(deps, { cwd }, optionalString(input.provider), id);
      const provider = resolved.provider;
      if (!provider.capabilities.comment || !provider.comment) {
        throw new Error("该需求来源不支持评论");
      }
      const author = optionalString(input.author);
      await provider.comment(
        resolved.scope,
        resolved.detail.ref.key,
        body,
        author ? { author } : undefined,
      );
      deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
    },
  };

  const startCommand: CommandDefinition = {
    id: "issue.start",
    domain: "issue",
    action: "start",
    automationAction: true,
    description: "为需求创建会话并开始工作",
    cwdFromShell: true,
    positionalArgs: ["ids"],
    inputSchema: startInputSchema,
    async handler(rawInput): Promise<IssueStartResult> {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const idsRaw = input.ids;
      const ids: string[] = [];
      if (typeof idsRaw === "string") {
        for (const part of idsRaw.split(",")) {
          if (part.trim()) {
            ids.push(part.trim());
          }
        }
      } else if (Array.isArray(idsRaw)) {
        for (const item of idsRaw) {
          if (typeof item === "string" && item.trim()) {
            ids.push(item.trim());
          }
        }
      }
      const modeRaw = optionalString(input.mode);
      const mode: IssueStartMode | undefined =
        modeRaw === "single" || modeRaw === "batch" || modeRaw === "smart"
          ? modeRaw
          : undefined;
      const promptModeRaw = optionalString(input.promptMode);
      const promptMode: IssuePromptMode | undefined =
        promptModeRaw === "minimal" || promptModeRaw === "full" ? promptModeRaw : undefined;
      const modelRaw = input.model;
      const model: IssueStartInput["model"] =
        modelRaw === null
          ? null
          : typeof modelRaw === "string"
            ? modelRaw
            : modelRaw &&
                typeof modelRaw === "object" &&
                !Array.isArray(modelRaw) &&
                typeof (modelRaw as { provider?: unknown }).provider === "string" &&
                typeof (modelRaw as { id?: unknown }).id === "string"
              ? {
                  provider: (modelRaw as { provider: string }).provider,
                  id: (modelRaw as { id: string }).id,
                }
              : undefined;
      const startInput: IssueStartInput = {
        cwd,
        ids,
        ...(optionalString(input.id) ? { id: optionalString(input.id)! } : {}),
        ...(optionalString(input.provider) ? { provider: optionalString(input.provider)! } : {}),
        ...(mode ? { mode } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(optionalString(input.thinkingLevel)
          ? { thinkingLevel: optionalString(input.thinkingLevel)! }
          : {}),
        ...(typeof input.teamMode === "boolean" ? { teamMode: input.teamMode } : {}),
        ...(typeof input.worktree === "boolean" ? { worktree: input.worktree } : {}),
        ...(optionalString(input.permissionMode)
          ? { permissionMode: optionalString(input.permissionMode)! }
          : {}),
        ...(promptMode ? { promptMode } : {}),
        ...(typeof input.limit === "number" && Number.isFinite(input.limit)
          ? { limit: input.limit }
          : {}),
        ...(input.batchMode === "team-session" || input.batchMode === "per-issue"
          ? { batchMode: input.batchMode }
          : {}),
        ...(optionalString(input.label) ? { label: optionalString(input.label)! } : {}),
        ...(optionalString(input.query) ? { query: optionalString(input.query)! } : {}),
        ...(optionalString(input.fromTriage)
          ? { fromTriage: optionalString(input.fromTriage)! }
          : {}),
        ...(optionalStringList(input.paths)
          ? { paths: optionalStringList(input.paths)! }
          : {}),
        ...(optionalString(input.allowOverlap)
          ? { allowOverlap: optionalString(input.allowOverlap)! }
          : {}),
        ...(optionalString(input.deliveryTarget)
          ? { deliveryTarget: optionalString(input.deliveryTarget)! }
          : {}),
        ...(optionalString(input.prompt)
          ? { extraPrompt: optionalString(input.prompt)! }
          : {}),
        ...(optionalString(input.branch)
          ? { branch: optionalString(input.branch)! }
          : {}),
        ...(input.ignoreBlocked === true ? { ignoreBlocked: true } : {}),
        ...(input.ignoreParent === true ? { ignoreParent: true } : {}),
        ...(input.requireReady === true ? { requireReady: true } : {}),
        ...(input.takeover === true ? { takeover: true } : {}),
        ...(input.forceClaim === true ? { forceClaim: true } : {}),
        // Only forwarded when a page action inlines it; the CLI
        // schema never declares this flag, so CLI callers cannot set it.
        ...(input.operatorInitiated === true ? { operatorInitiated: true } : {}),
      };
      return startIssues(
        {
          source: deps.source,
          claims: deps.claims,
          app: deps.app,
          settings: deps.settings,
          holderName: deps.holderName,
          ...(deps.startSkill ? { startSkill: deps.startSkill } : {}),
          ...(deps.inFlightStarts ? { inFlightStarts: deps.inFlightStarts } : {}),
        },
        startInput,
      );
    },
  };

  const triageCommand: CommandDefinition = {
    id: "issue.triage",
    domain: "issue",
    action: "triage",
    automationAction: true,
    description: "为需求创建分诊会话，评估需求并补充信息（不创建 worktree）",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: idSchema,
        model: { type: "string", format: "model-ref", description: "使用的模型" },
        thinkingLevel: { type: "string", description: "思考强度" },
        teamMode: { type: "boolean", description: "是否启用团队协作模式" },
        permission: {
          type: "string",
          format: "permission-mode",
          enum: ["review", "default", "auto", "turbo"],
          description: "权限模式",
        },
        promptMode: {
          type: "string",
          enum: ["minimal", "full"],
          description: "提示词包含的上下文多少",
        },
        prompt: { type: "string", format: "multiline", description: "追加的分诊说明" },
        marker: { type: "string", description: "分诊评论标记" },
      },
      required: ["id"],
    },
    async handler(rawInput): Promise<IssueStartResult> {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const id = requireId(input);
      const modelRaw = input.model;
      const model: IssueStartInput["model"] =
        typeof modelRaw === "string"
          ? modelRaw
          : modelRaw === null
            ? null
            : undefined;
      const promptModeRaw = optionalString(input.promptMode);
      return triageIssue(
        {
          source: deps.source,
          claims: deps.claims,
          app: deps.app,
          settings: deps.settings,
          holderName: deps.holderName,
          ...(deps.inFlightStarts ? { inFlightStarts: deps.inFlightStarts } : {}),
        },
        {
          cwd,
          id,
          ...(optionalString(input.provider)
            ? { provider: optionalString(input.provider)! }
            : {}),
          ...(model !== undefined ? { model } : {}),
          ...(optionalString(input.thinkingLevel)
            ? { thinkingLevel: optionalString(input.thinkingLevel)! }
            : {}),
          ...(typeof input.teamMode === "boolean" ? { teamMode: input.teamMode } : {}),
          ...(optionalString(input.permission)
            ? { permissionMode: optionalString(input.permission)! }
            : {}),
          ...(promptModeRaw === "minimal" || promptModeRaw === "full"
            ? { promptMode: promptModeRaw }
            : {}),
          ...(optionalString(input.prompt)
            ? { extraPrompt: optionalString(input.prompt)! }
            : {}),
          ...(optionalString(input.marker) ? { marker: optionalString(input.marker)! } : {}),
          // Only forwarded when a page action inlines it; the CLI
          // schema never declares this flag, so CLI callers cannot set it.
          ...(input.operatorInitiated === true ? { operatorInitiated: true } : {}),
        },
      );
    },
  };

  const claimCommand: CommandDefinition = {
    id: "issue.claim",
    domain: "issue",
    action: "claim",
    description: "认领一个需求",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: idSchema,
        session: { type: "string" },
        sessionId: { type: "string" },
        worktree: { type: "string" },
        branch: { type: "string" },
        paths: { type: "string" },
        takeover: { type: "boolean" },
        force: { type: "boolean" },
        handover: { type: "boolean" },
        fromToken: { type: "string" },
        allowOverlap: { type: "string" },
        ignoreBlocked: { type: "boolean" },
        ignoreParent: { type: "boolean" },
        kind: { type: "string", enum: ["work", "triage"] },
      },
      required: ["id"],
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const resolved = await resolveDetail(deps, { cwd }, optionalString(input.provider), requireId(input));
      const target = await claimTargetForIssue(
        resolved.provider,
        resolved.scope,
        resolved.detail,
      );
      const holder = deps.holderName();
      const sessionId = resolveClaimSessionId(
        deps.app,
        optionalString(input.session) ?? optionalString(input.sessionId) ?? "manual",
      );
      const handover = input.handover === true;
      if (!handover && !resolved.provider.writeClaim && resolved.provider.checkStart) {
        const checked = await resolved.provider.checkStart(
          resolved.scope,
          resolved.detail.ref.key,
          {
            action: "claim",
            cwd: resolved.scope.cwd,
            sessionId,
            ...(input.ignoreBlocked === true ? { ignoreBlocked: true } : {}),
            ...(input.ignoreParent === true ? { ignoreParent: true } : {}),
            ...(input.force === true ? { forceClaim: true } : {}),
            ...(input.takeover === true ? { takeover: true } : {}),
            ...(optionalStringList(input.paths)
              ? { paths: optionalStringList(input.paths)! }
              : {}),
            ...(optionalString(input.allowOverlap)
              ? { allowOverlap: optionalString(input.allowOverlap)! }
              : {}),
          },
        );
        if (checked && !checked.ok) {
          throw new Error(checked.message ?? `需求 #${resolved.detail.ref.key} 未通过认领检查`);
        }
      }
      const paths = optionalStringList(input.paths);
      const result = await acquireClaimWithBridge(
        deps.claims,
        resolved.provider,
        resolved.scope,
        resolved.detail.ref.key,
        target,
        {
          sessionId,
          holder,
          ...(handover ? { handover: true } : {}),
          ...(optionalString(input.fromToken)
            ? { fromToken: optionalString(input.fromToken)! }
            : {}),
          ...(input.takeover === true ? { takeover: true } : {}),
          ...(input.force === true ? { force: true } : {}),
          ...(optionalString(input.worktree)
            ? { worktree: optionalString(input.worktree)! }
            : {}),
          ...(optionalString(input.branch)
            ? { branch: optionalString(input.branch)! }
            : {}),
          ...(paths && paths.length > 0 ? { paths } : {}),
          ...(optionalString(input.allowOverlap)
            ? { allowOverlap: optionalString(input.allowOverlap)! }
            : {}),
          ...(input.ignoreBlocked === true ? { ignoreBlocked: "skip" } : {}),
          ...(input.ignoreParent === true ? { ignoreParent: "skip" } : {}),
          leaseMinutes: resolved.provider.claimLeaseMinutes?.(
            optionalString(input.kind) === "triage" ? "triage" : "work",
          ),
          kind: optionalString(input.kind) === "triage" ? "triage" : "work",
        },
      );
      if (!result.ok) {
        throw new Error(result.message);
      }
      if (result.claim && !handover && !resolved.provider.writeClaim) {
        await assignIfSupported(resolved.provider, resolved.scope, resolved.detail.ref.key, holder).catch(
          () => undefined,
        );
      }
      const worktree = optionalString(input.worktree);
      if (worktree && optionalString(input.kind) !== "triage") {
        await deps.app.sessions.reportWorktree?.(sessionId, worktree).catch(() => undefined);
      }
      deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
      return { ok: true, message: result.message };
    },
  };

  const releaseCommand: CommandDefinition = {
    id: "issue.release",
    domain: "issue",
    action: "release",
    description: "释放需求的认领",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: idSchema,
        session: { type: "string" },
        sessionId: { type: "string" },
        token: { type: "string" },
        force: { type: "boolean" },
      },
      required: ["id"],
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const resolved = await resolveDetail(deps, { cwd }, optionalString(input.provider), requireId(input));
      const target = await claimTargetForIssue(
        resolved.provider,
        resolved.scope,
        resolved.detail,
      );
      const existing = await getActiveClaimWithBridge(
        deps.claims,
        resolved.provider,
        resolved.scope,
        resolved.detail.ref.key,
        target,
      ).catch(() => undefined);
      const releaseSession = optionalString(input.session) ?? optionalString(input.sessionId);
      const result = await releaseClaimWithBridge(
        deps.claims,
        resolved.provider,
        resolved.scope,
        resolved.detail.ref.key,
        target,
        {
          ...(releaseSession
            ? { sessionId: resolveClaimSessionId(deps.app, releaseSession) }
            : {}),
          ...(optionalString(input.token)
            ? { ownerToken: optionalString(input.token)! }
            : {}),
          ...(input.force === true ? { force: true } : {}),
        },
      );
      if (!result.ok) {
        throw new Error(result.message);
      }
      if (existing && resolved.provider.capabilities.edit) {
        await assignIfSupported(
          resolved.provider,
          resolved.scope,
          resolved.detail.ref.key,
          null,
        ).catch(() => undefined);
      }
      deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
      return { ok: true, message: result.message };
    },
  };

  const syncCommand: CommandDefinition = {
    id: "issue.sync",
    domain: "issue",
    action: "sync",
    description: "同步外部需求来源的最新状态",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: {
          type: "string",
          description: "可选：仅同步指定需求（例如 github:owner/repo#12）",
        },
      },
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input);
      const scope: IssueScope = { cwd };
      const providerId = optionalString(input.provider);
      const id = optionalString(input.id);

      if (id) {
        const resolved = await deps.source.resolveProvider(scope, providerId, id);
        if (!resolved.provider.capabilities.sync || !resolved.provider.sync) {
          throw new Error(`需求来源「${resolved.provider.label}」不支持同步`);
        }
        if (!resolved.key) {
          throw new Error("缺少需求编号");
        }
        const res = await resolved.provider.sync(resolved.scope, resolved.key);
        deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
        return {
          ...res,
          provider: resolved.provider.id,
          id: issueId({ providerId: resolved.provider.id, key: resolved.key }),
        };
      }

      if (providerId) {
        const resolved = await deps.source.resolveProvider(scope, providerId);
        if (!resolved.provider.capabilities.sync || !resolved.provider.sync) {
          throw new Error(`需求来源「${resolved.provider.label}」不支持同步`);
        }
        const res = await resolved.provider.sync(resolved.scope);
        deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
        return {
          ...res,
          provider: resolved.provider.id,
        };
      }

      const detected = await deps.source.detected(scope);
      const syncable = detected.filter((p) => Boolean(p.capabilities.sync && p.sync));
      if (syncable.length === 0) {
        return {
          ok: false,
          message: "当前项目没有支持同步的需求来源",
          results: [],
        };
      }

      const results: Array<{
        readonly provider: string;
        readonly label: string;
        readonly ok: boolean;
        readonly message?: string;
        readonly syncedAt?: string;
        readonly count?: number;
      }> = [];
      let allOk = true;
      let latestSyncedAt: string | undefined;
      for (const provider of syncable) {
        const res = await provider.sync!(scope);
        if (!res.ok) {
          allOk = false;
        }
        if (res.syncedAt && (!latestSyncedAt || res.syncedAt > latestSyncedAt)) {
          latestSyncedAt = res.syncedAt;
        }
        results.push({
          provider: provider.id,
          label: provider.label,
          ...res,
        });
      }
      deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
      const messages = results
        .map((r) => r.message?.trim())
        .filter((m): m is string => Boolean(m));
      return {
        ok: allOk,
        message:
          messages.length > 0
            ? messages.join("；")
            : allOk
              ? "已完成同步"
              : "部分来源同步失败",
        ...(latestSyncedAt ? { syncedAt: latestSyncedAt } : {}),
        results,
      };
    },
  };

  return [
    providersCommand,
    listCommand,
    getCommand,
    createCommand,
    updateCommand,
    closeCommand,
    reopenCommand,
    commentCommand,
    syncCommand,
    startCommand,
    triageCommand,
    claimCommand,
    releaseCommand,
  ];
}

export { COMMAND_CONTRIBUTION_POINT, issueId, parseIssueId };
