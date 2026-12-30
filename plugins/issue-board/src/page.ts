import type {
  IssueDetail,
  IssueScope,
  IssueStatus,
  IssueSummary,
} from "@mira/issue-api";
import type {
  PluginAction,
  PluginActionResult,
  PluginBadge,
  PluginListItem,
  PluginPageContribution,
  PluginTone,
  PluginViewBlock,
  PluginViewContext,
  PluginViewDocument,
} from "@mira/ui-api";
import {
  ISSUE_BOARD_PAGE_ID,
  ISSUE_BOARD_PLUGIN_ID,
  type IssueBoardSettings,
} from "./config.ts";
import type { IssueProviderSource } from "./registry.ts";
import {
  isLeadGovernanceRejection,
  parseIssueModelSpec,
  readOperatorInitiated,
  type ScopedIssueApp,
} from "./start.ts";

export interface IssuePageDeps {
  readonly source: IssueProviderSource;
  readonly app: ScopedIssueApp;
  readonly settings: () => IssueBoardSettings;
}

const STATUS_DISPLAY: Record<
  IssueStatus,
  {
    readonly label: string;
    readonly tone: PluginTone;
    readonly icon: "open" | "in_progress" | "done" | "paused" | "closed";
  }
> = {
  ready: { label: "可开工", tone: "brand", icon: "open" },
  in_progress: { label: "进行中", tone: "brand", icon: "in_progress" },
  review: { label: "评审中", tone: "warning", icon: "in_progress" },
  blocked: { label: "不可开工", tone: "warning", icon: "paused" },
  done: { label: "已完成", tone: "success", icon: "done" },
};

type IssueTab = "all" | "ready" | "in_progress" | "done" | "blocked";

function tabOf(status: IssueStatus): Exclude<IssueTab, "all"> {
  switch (status) {
    case "ready":
      return "ready";
    case "in_progress":
    case "review":
      return "in_progress";
    case "done":
      return "done";
    default:
      return "blocked";
  }
}

function matchesQuery(issue: IssueSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) {
    return true;
  }
  return (
    issue.id.toLowerCase().includes(q) ||
    issue.title.toLowerCase().includes(q) ||
    (issue.assignee?.toLowerCase().includes(q) ?? false) ||
    issue.labels.some((label) => label.toLowerCase().includes(q))
  );
}

async function resolvePageCwd(
  app: ScopedIssueApp,
  ctx: PluginViewContext,
): Promise<string | undefined> {
  const fromContext = ctx.workspaceCwd?.trim();
  if (fromContext) {
    return fromContext;
  }
  const workspaces = app.workspaces;
  if (!workspaces) {
    return undefined;
  }
  const fallback =
    (await workspaces.getDefault().catch(() => undefined)) ??
    (await workspaces.list().catch(() => []))[0];
  return fallback?.path;
}

function formatTime(iso: string): string {
  if (!iso) {
    return "";
  }
  return iso.replace("T", " ").slice(0, 16);
}

function labelString(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
      .join(",");
  }
  return typeof value === "string" ? value : "";
}

function boolValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function modelRefOf(settings: IssueBoardSettings): string | undefined {
  const parsed = parseIssueModelSpec(settings.defaultModel);
  return parsed.model ? `${parsed.model.provider}/${parsed.model.id}` : undefined;
}

function issueToItem(
  issue: IssueSummary,
  deps: IssuePageDeps,
  providerLabel: string,
  detail?: IssueDetail,
): PluginListItem {
  const display = STATUS_DISPLAY[issue.status];
  const key = issue.key ?? issue.ref.key;
  const settings = deps.settings();
  const modelRef = modelRefOf(settings);
  const actions: PluginAction[] = [];
  if (issue.status !== "done") {
    actions.push({
      id: "start",
      label: "开工",
      icon: "play",
      variant: "primary",
      payload: { id: issue.id },
      launchOptions: {
        title: `开工 #${key}`,
        defaultTeamMode: settings.defaultTeamMode,
        defaultWorktree: settings.defaultWorktree,
        defaultPermissionMode: settings.defaultPermissionMode,
        defaultPromptMode: settings.defaultPromptMode,
        confirmLabel: "开始开工",
        ...(modelRef ? { currentModel: modelRef } : {}),
      },
    });
  }
  if (issue.status !== "done") {
    actions.push({
      id: "triage",
      label: "分诊",
      tooltip: "创建分诊会话，评估需求并补充信息",
      icon: "search",
      payload: { id: issue.id },
      launchOptions: {
        title: `分诊 #${key}`,
        defaultTeamMode: settings.defaultTeamMode,
        defaultPermissionMode: settings.defaultPermissionMode,
        defaultPromptMode: settings.defaultPromptMode,
        confirmLabel: "开始分诊",
        ...(modelRef ? { currentModel: modelRef } : {}),
      },
    });
  }
  const subtitleParts: string[] = [];
  if (issue.labels.length > 0) {
    subtitleParts.push(issue.labels.map((label) => `#${label}`).join(" "));
  }
  if (issue.assignee) {
    subtitleParts.push(`负责人 ${issue.assignee}`);
  }
  const badges: PluginBadge[] = [];
  if (issue.conflict) {
    badges.push({ label: "编号重复", tone: "warning" });
  }
  const detailBlocks: PluginViewBlock[] = [];
  const detailActions: PluginAction[] = [];
  if (detail) {
    detailBlocks.push({
      type: "markdown",
      content: detail.body.trim() || "（没有正文）",
    });
    detailBlocks.push({
      type: "key-value",
      entries: [
        { label: "来源", value: providerLabel },
        { label: "状态", value: display.label, tone: display.tone },
        { label: "负责人", value: detail.assignee ?? "未认领" },
        { label: "标签", value: detail.labels.length > 0 ? detail.labels.join("、") : "无" },
        { label: "上级需求", value: detail.parent ?? "无", mono: Boolean(detail.parent) },
        {
          label: "依赖需求",
          value: detail.blockedBy.length > 0 ? detail.blockedBy.join("、") : "无",
          mono: detail.blockedBy.length > 0,
        },
        { label: "更新时间", value: formatTime(detail.updatedAt) },
        ...(detail.url ? [{ label: "链接", value: detail.url, url: detail.url }] : []),
      ],
    });
    if (detail.comments.length > 0) {
      detailBlocks.push({
        type: "comments",
        items: detail.comments.map((comment, index) => ({
          id: `${detail.id}-comment-${index}`,
          author: comment.author,
          timestamp: formatTime(comment.createdAt),
          body: comment.body,
        })),
      });
    }
    if (detail.status !== "done") {
      if (detail.status !== "in_progress") {
        detailActions.push({
          id: "update-status",
          label: "开始处理",
          icon: "play",
          payload: { id: detail.id, status: "in_progress" },
        });
      }
      if (detail.status !== "review") {
        detailActions.push({
          id: "update-status",
          label: "提交评审",
          icon: "message-square",
          payload: { id: detail.id, status: "review" },
        });
      }
      detailActions.push({
        id: "update-status",
        label: "标记完成",
        icon: "check",
        payload: { id: detail.id, status: "done" },
      });
      if (detail.assignee) {
        detailActions.push({
          id: "release",
          label: "释放认领",
          icon: "rotate-ccw",
          payload: { id: detail.id },
        });
      } else {
        detailActions.push({
          id: "claim",
          label: "认领",
          icon: "play",
          payload: { id: detail.id },
        });
      }
    } else {
      detailActions.push({
        id: "update-status",
        label: "重新打开",
        icon: "rotate-ccw",
        payload: { id: detail.id, status: "ready" },
      });
    }
  }
  return {
    id: issue.id,
    numberBadge: `#${key}`,
    statusTone: display.tone,
    statusIcon: display.icon,
    statusLabel: display.label,
    statusPulse: issue.status === "in_progress",
    title: issue.title,
    subtitle: subtitleParts.join(" · "),
    meta: formatTime(issue.updatedAt),
    badges,
    actions,
    ...(detail
      ? {
          detailSubtitle: `${providerLabel} · 更新于 ${formatTime(detail.updatedAt)}`,
          detail: detailBlocks,
          detailActions,
        }
      : {}),
  };
}

async function handlePageAction(
  deps: IssuePageDeps,
  actionId: string,
  payload: Readonly<Record<string, unknown>> | undefined,
  ctx: PluginViewContext,
): Promise<PluginActionResult> {
  if (actionId === "refresh") {
    deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
    return { ok: true, refresh: true };
  }
  const cwd = await resolvePageCwd(deps.app, ctx);
  if (!cwd) {
    return { ok: false, message: "请先打开一个项目", tone: "warning", refresh: false };
  }
  const data = payload ?? {};
  const invoke = deps.app.commands?.invoke;
  if (!invoke) {
    return { ok: false, message: "当前环境无法执行需求操作", tone: "danger", refresh: false };
  }
  try {
    if (actionId === "create") {
      const title = stringValue(data.title);
      if (!title) {
        return { ok: false, message: "请填写需求标题", tone: "warning", refresh: false };
      }
      const body = typeof data.body === "string" ? data.body : "";
      const labels = labelString(data.labels)
        .split(/[,，]/)
        .map((label) => label.trim())
        .filter(Boolean);
      await invoke("issue.create", { cwd, title, body, labels });
      return { ok: true, message: "已新建需求", tone: "success", refresh: true };
    }
    if (actionId === "start" || actionId === "start-team-session") {
      const selectedIds = Array.isArray(data.selectedIds)
        ? data.selectedIds.filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0,
          )
        : [];
      const singleId = stringValue(data.id);
      const ids = selectedIds.length > 0 ? selectedIds : singleId ? [singleId] : [];
      if (ids.length === 0) {
        return { ok: false, message: "请选择要开工的需求", tone: "warning", refresh: false };
      }
      const modeRaw = stringValue(data.mode);
      const mode =
        selectedIds.length > 0
          ? "batch"
          : modeRaw === "single" || modeRaw === "batch" || modeRaw === "smart"
            ? modeRaw
            : "single";
      const args: Record<string, unknown> = { cwd, ids, mode };
      const batchMode = stringValue(data.batchMode);
      if (batchMode === "team-session" || batchMode === "per-issue") {
        args.batchMode = batchMode;
      } else if (actionId === "start-team-session") {
        args.batchMode = "team-session";
      }
      const provider = stringValue(data.provider);
      if (provider) {
        args.provider = provider;
      }
      const label = stringValue(data.label);
      if (label) {
        args.label = label;
      }
      const query = stringValue(data.query);
      if (query) {
        args.query = query;
      }
      const model = data.model;
      if (typeof model === "string" && model.trim()) {
        args.model = model.trim();
      } else if (
        model &&
        typeof model === "object" &&
        !Array.isArray(model) &&
        "provider" in model &&
        "id" in model &&
        typeof model.provider === "string" &&
        typeof model.id === "string"
      ) {
        args.model = { provider: model.provider, id: model.id };
      }
      const thinkingLevel = stringValue(data.thinkingLevel);
      if (thinkingLevel) {
        args.thinkingLevel = thinkingLevel;
      }
      const teamMode = boolValue(data.teamMode);
      if (teamMode !== undefined) {
        args.teamMode = teamMode;
      }
      const worktree = boolValue(data.worktree);
      if (worktree !== undefined) {
        args.worktree = worktree;
      }
      const permissionMode = stringValue(data.permissionMode);
      if (permissionMode) {
        args.permissionMode = permissionMode;
      }
      const promptMode = stringValue(data.promptMode);
      if (promptMode === "minimal" || promptMode === "full") {
        args.promptMode = promptMode;
      }
      if (readOperatorInitiated(data)) {
        args.operatorInitiated = true;
      }
      const result = await invoke<PluginActionResult>("issue.start", args);
      return {
        ...result,
        refresh: true,
      };
    }
    if (actionId === "triage") {
      const id = stringValue(data.id);
      if (!id) {
        return { ok: false, message: "缺少需求编号", tone: "warning", refresh: false };
      }
      const args: Record<string, unknown> = { cwd, id };
      const provider = stringValue(data.provider);
      if (provider) {
        args.provider = provider;
      }
      const model = data.model;
      if (typeof model === "string" && model.trim()) {
        args.model = model.trim();
      } else if (
        model &&
        typeof model === "object" &&
        !Array.isArray(model) &&
        "provider" in model &&
        "id" in model &&
        typeof model.provider === "string" &&
        typeof model.id === "string"
      ) {
        args.model = `${model.provider}/${model.id}`;
      }
      const thinkingLevel = stringValue(data.thinkingLevel);
      if (thinkingLevel) {
        args.thinkingLevel = thinkingLevel;
      }
      const teamMode = boolValue(data.teamMode);
      if (teamMode !== undefined) {
        args.teamMode = teamMode;
      }
      const permissionMode = stringValue(data.permissionMode);
      if (permissionMode) {
        args.permission = permissionMode;
      }
      const promptMode = stringValue(data.promptMode);
      if (promptMode === "minimal" || promptMode === "full") {
        args.promptMode = promptMode;
      }
      if (readOperatorInitiated(data)) {
        args.operatorInitiated = true;
      }
      const result = await invoke<PluginActionResult>("issue.triage", args);
      return { ...result, refresh: true };
    }
    if (actionId === "update-status") {
      const id = stringValue(data.id);
      const status = stringValue(data.status);
      if (!id || !status) {
        return { ok: false, message: "缺少需求编号或状态", tone: "warning", refresh: false };
      }
      await invoke("issue.update", { cwd, id, status });
      return { ok: true, message: "已更新需求状态", tone: "success", refresh: true };
    }
    if (actionId === "claim" || actionId === "release") {
      const id = stringValue(data.id);
      if (!id) {
        return { ok: false, message: "缺少需求编号", tone: "warning", refresh: false };
      }
      const res = await invoke<{ message?: string }>(`issue.${actionId}`, { cwd, id });
      return {
        ok: true,
        message: res?.message ?? (actionId === "claim" ? "已认领需求" : "已释放认领"),
        tone: "success",
        refresh: true,
      };
    }
    return { ok: false, message: `未知操作：${actionId}`, tone: "warning", refresh: false };
  } catch (err) {
    // Lead-model governance rejections stay structured.
    if (isLeadGovernanceRejection(err)) throw err;
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      tone: "danger",
      refresh: false,
    };
  }
}

export function createIssueBoardPage(deps: IssuePageDeps): PluginPageContribution {
  return {
    slot: "ui.page",
    id: ISSUE_BOARD_PAGE_ID,
    pluginId: ISSUE_BOARD_PLUGIN_ID,
    scope: "project",
    title: "需求",
    description: "管理项目需求：查看、新建、开工与跟进进度",
    icon: "list-todo",
    order: 25,
    async render(ctx: PluginViewContext): Promise<PluginViewDocument> {
      const cwd = await resolvePageCwd(deps.app, ctx);
      if (!cwd) {
        return {
          title: "需求",
          blocks: [
            {
              type: "empty",
              title: "还没有打开项目",
              description: "打开或选择一个项目后，即可查看和管理需求。",
              icon: "folder",
            },
          ],
        };
      }
      const scope: IssueScope = { cwd };
      const providers = await deps.source.providerInfos(scope);
      const providerLabels = new Map(providers.map((item) => [item.id, item.label]));
      const canCreate = providers.some((item) => item.capabilities.create);
      if (providers.length === 0) {
        return {
          title: "需求",
          subtitle: cwd,
          blocks: [
            {
              type: "empty",
              title: "当前项目没有可用的需求来源",
              description: "启用「本地需求」插件后，无需连接外部服务即可直接管理需求。",
              icon: "list-todo",
            },
          ],
        };
      }
      const allIssues = await deps.source.listIssues(scope);
      const counts: Record<IssueTab, number> = {
        all: allIssues.length,
        ready: 0,
        in_progress: 0,
        done: 0,
        blocked: 0,
      };
      for (const issue of allIssues) {
        counts[tabOf(issue.status)] += 1;
      }
      const validTabs: readonly IssueTab[] = ["all", "ready", "in_progress", "done", "blocked"];
      const activeTab: IssueTab =
        ctx.filter && (validTabs as readonly string[]).includes(ctx.filter)
          ? (ctx.filter as IssueTab)
          : "all";
      const query = ctx.query?.trim() ?? "";
      const visibleIssues = allIssues.filter(
        (issue) =>
          (activeTab === "all" || tabOf(issue.status) === activeTab) &&
          matchesQuery(issue, query),
      );
      const details = new Map<string, IssueDetail>();
      const detailConcurrency = 5;
      const workerCount = Math.min(detailConcurrency, visibleIssues.length);
      let nextIssueIndex = 0;
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextIssueIndex < visibleIssues.length) {
            const issue = visibleIssues[nextIssueIndex++]!;
            try {
              const resolved = await deps.source.getIssue(scope, issue.providerId, issue.id);
              details.set(issue.id, resolved.detail);
            } catch {
              // Detail is optional in the list; keep the row without expansion.
            }
          }
        }),
      );
      const items: PluginListItem[] = visibleIssues.map((issue) =>
        issueToItem(
          issue,
          deps,
          providerLabels.get(issue.providerId ?? issue.ref.providerId) ?? "需求",
          details.get(issue.id),
        ),
      );
      const blocks: PluginViewBlock[] = [];
      const conflicts = allIssues.filter((issue) => issue.conflict);
      if (conflicts.length > 0) {
        blocks.push({
          type: "notice",
          tone: "warning",
          title: "发现重复的需求编号",
          message: `有 ${conflicts.length} 个需求的编号重复，已分别保留，请检查 .mira/issues 目录中的文件。`,
        });
      }
      blocks.push({
        type: "stats",
        items: [
          { label: "全部", value: String(counts.all) },
          { label: "可开工", value: String(counts.ready), tone: "brand" },
          { label: "进行中", value: String(counts.in_progress), tone: "brand" },
          { label: "已完成", value: String(counts.done), tone: "success" },
          { label: "不可开工", value: String(counts.blocked), tone: "warning" },
        ],
      });
      if (canCreate) {
        blocks.push({
          type: "form",
          id: "create-issue",
          submitActionId: "create",
          title: "新建需求",
          description: "直接记录在当前项目里，之后可以一键开工。",
          fields: [
            {
              name: "title",
              label: "标题",
              kind: "text",
              placeholder: "用一句话说明要做什么",
              required: true,
            },
            {
              name: "body",
              label: "正文",
              kind: "textarea",
              placeholder: "补充背景、验收标准或相关链接（可选）",
            },
            {
              name: "labels",
              label: "标签",
              kind: "text",
              placeholder: "用逗号分隔，例如：功能, 优化",
            },
          ],
          submitLabel: "新建",
        });
      }
      blocks.push({
        type: "list",
        items,
        selectable: items.length > 0,
        emptyMessage: query
          ? "没有匹配的需求"
          : activeTab === "all"
            ? "还没有需求，先新建一个吧"
            : "这个分类下暂时没有需求",
        bulkActions: [
          {
            id: "start",
            label: "开工所选",
            tooltip: "为选中的需求分别创建会话并开始处理",
            icon: "play",
            variant: "primary",
          },
          {
            id: "start-team-session",
            label: "合并开工所选",
            tooltip: "把选中的需求合并到同一个团队会话中开始处理",
            icon: "play",
          },
        ],
      });
      const headerActions: PluginAction[] = [
        {
          id: "refresh",
          label: "刷新",
          tooltip: "刷新需求列表",
          icon: "refresh-cw",
          iconOnly: true,
        },
      ];
      return {
        title: "需求",
        subtitle: cwd,
        headerActions,
        filters: {
          searchPlaceholder: "搜索需求标题、标签或负责人…",
          activeTab,
          tabs: [
            { value: "all", label: "全部", count: counts.all },
            { value: "ready", label: "可开工", count: counts.ready },
            { value: "in_progress", label: "进行中", count: counts.in_progress },
            { value: "done", label: "已完成", count: counts.done },
            { value: "blocked", label: "不可开工", count: counts.blocked },
          ],
        },
        blocks,
      };
    },
    async onAction(actionId, payload, ctx) {
      return handlePageAction(deps, actionId, payload, ctx);
    },
  };
}
