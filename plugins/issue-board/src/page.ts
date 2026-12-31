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
import { fallbackIssueBoardT, type IssueBoardTranslate } from "./i18n.ts";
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
  readonly t?: IssueBoardTranslate;
}

const STATUS_DISPLAY: Record<
  IssueStatus,
  {
    readonly labelKey: string;
    readonly tone: PluginTone;
    readonly icon: "open" | "in_progress" | "done" | "paused" | "closed";
  }
> = {
  ready: { labelKey: "status.ready", tone: "brand", icon: "open" },
  in_progress: { labelKey: "status.in_progress", tone: "brand", icon: "in_progress" },
  review: { labelKey: "status.review", tone: "warning", icon: "in_progress" },
  blocked: { labelKey: "status.blocked", tone: "warning", icon: "paused" },
  done: { labelKey: "status.done", tone: "success", icon: "done" },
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
  t: IssueBoardTranslate,
  providerLabel: string,
  detail?: IssueDetail,
): PluginListItem {
  const display = STATUS_DISPLAY[issue.status];
  const statusLabel = t(display.labelKey);
  const key = issue.key ?? issue.ref.key;
  const settings = deps.settings();
  const modelRef = modelRefOf(settings);
  const actions: PluginAction[] = [];
  if (issue.status !== "done") {
    actions.push({
      id: "start",
      label: t("page.startAction"),
      icon: "play",
      variant: "primary",
      payload: { id: issue.id },
      launchOptions: {
        title: t("page.startLaunchTitle", { key }),
        defaultTeamMode: settings.defaultTeamMode,
        defaultWorktree: settings.defaultWorktree,
        defaultPermissionMode: settings.defaultPermissionMode,
        defaultPromptMode: settings.defaultPromptMode,
        confirmLabel: t("page.startConfirm"),
        ...(modelRef ? { currentModel: modelRef } : {}),
      },
    });
  }
  if (issue.status !== "done") {
    actions.push({
      id: "triage",
      label: t("page.triageAction"),
      tooltip: t("page.triageTooltip"),
      icon: "search",
      payload: { id: issue.id },
      launchOptions: {
        title: t("page.triageLaunchTitle", { key }),
        defaultTeamMode: settings.defaultTeamMode,
        defaultPermissionMode: settings.defaultPermissionMode,
        defaultPromptMode: settings.defaultPromptMode,
        confirmLabel: t("page.triageConfirm"),
        ...(modelRef ? { currentModel: modelRef } : {}),
      },
    });
  }
  const subtitleParts: string[] = [];
  if (issue.labels.length > 0) {
    subtitleParts.push(issue.labels.map((label) => `#${label}`).join(" "));
  }
  if (issue.assignee) {
    subtitleParts.push(t("page.assigneeSubtitle", { assignee: issue.assignee }));
  }
  const badges: PluginBadge[] = [];
  if (issue.conflict) {
    badges.push({ label: t("page.duplicateBadge"), tone: "warning" });
  }
  const detailBlocks: PluginViewBlock[] = [];
  const detailActions: PluginAction[] = [];
  if (detail) {
    detailBlocks.push({
      type: "markdown",
      content: detail.body.trim() || t("page.emptyBody"),
    });
    const listSep = t("common.listSeparator");
    const noneLabel = t("page.none");
    detailBlocks.push({
      type: "key-value",
      entries: [
        { label: t("page.fieldSource"), value: providerLabel },
        { label: t("page.fieldStatus"), value: statusLabel, tone: display.tone },
        { label: t("page.fieldAssignee"), value: detail.assignee ?? t("page.unclaimed") },
        {
          label: t("page.fieldLabels"),
          value: detail.labels.length > 0 ? detail.labels.join(listSep) : noneLabel,
        },
        {
          label: t("page.fieldParent"),
          value: detail.parent ?? noneLabel,
          mono: Boolean(detail.parent),
        },
        {
          label: t("page.fieldDependencies"),
          value: detail.blockedBy.length > 0 ? detail.blockedBy.join(listSep) : noneLabel,
          mono: detail.blockedBy.length > 0,
        },
        { label: t("page.fieldUpdatedAt"), value: formatTime(detail.updatedAt) },
        ...(detail.url ? [{ label: t("page.fieldLink"), value: detail.url, url: detail.url }] : []),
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
          label: t("page.actionStartProgress"),
          icon: "play",
          payload: { id: detail.id, status: "in_progress" },
        });
      }
      if (detail.status !== "review") {
        detailActions.push({
          id: "update-status",
          label: t("page.actionSubmitReview"),
          icon: "message-square",
          payload: { id: detail.id, status: "review" },
        });
      }
      detailActions.push({
        id: "update-status",
        label: t("page.actionMarkDone"),
        icon: "check",
        payload: { id: detail.id, status: "done" },
      });
      if (detail.assignee) {
        detailActions.push({
          id: "release",
          label: t("page.actionRelease"),
          icon: "rotate-ccw",
          payload: { id: detail.id },
        });
      } else {
        detailActions.push({
          id: "claim",
          label: t("page.actionClaim"),
          icon: "play",
          payload: { id: detail.id },
        });
      }
    } else {
      detailActions.push({
        id: "update-status",
        label: t("page.actionReopen"),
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
    statusLabel,
    statusPulse: issue.status === "in_progress",
    title: issue.title,
    subtitle: subtitleParts.join(" · "),
    meta: formatTime(issue.updatedAt),
    badges,
    actions,
    ...(detail
      ? {
          detailSubtitle: t("page.detailSubtitle", {
            provider: providerLabel,
            time: formatTime(detail.updatedAt),
          }),
          detail: detailBlocks,
          detailActions,
        }
      : {}),
  };
}

async function handlePageAction(
  deps: IssuePageDeps,
  t: IssueBoardTranslate,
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
    return { ok: false, message: t("page.openProjectFirst"), tone: "warning", refresh: false };
  }
  const data = payload ?? {};
  const invoke = deps.app.commands?.invoke;
  if (!invoke) {
    return { ok: false, message: t("page.actionsUnavailable"), tone: "danger", refresh: false };
  }
  try {
    if (actionId === "create") {
      const title = stringValue(data.title);
      if (!title) {
        return { ok: false, message: t("page.titlePrompt"), tone: "warning", refresh: false };
      }
      const body = typeof data.body === "string" ? data.body : "";
      const labels = labelString(data.labels)
        .split(/[,，]/)
        .map((label) => label.trim())
        .filter(Boolean);
      await invoke("issue.create", { cwd, title, body, labels });
      return { ok: true, message: t("page.created"), tone: "success", refresh: true };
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
        return { ok: false, message: t("page.selectIssuesToStart"), tone: "warning", refresh: false };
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
        return { ok: false, message: t("common.missingId"), tone: "warning", refresh: false };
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
        return { ok: false, message: t("page.missingIdOrStatus"), tone: "warning", refresh: false };
      }
      await invoke("issue.update", { cwd, id, status });
      return { ok: true, message: t("page.statusUpdated"), tone: "success", refresh: true };
    }
    if (actionId === "claim" || actionId === "release") {
      const id = stringValue(data.id);
      if (!id) {
        return { ok: false, message: t("common.missingId"), tone: "warning", refresh: false };
      }
      const res = await invoke<{ message?: string }>(`issue.${actionId}`, { cwd, id });
      return {
        ok: true,
        message: res?.message ?? (actionId === "claim" ? t("page.claimed") : t("page.released")),
        tone: "success",
        refresh: true,
      };
    }
    return { ok: false, message: t("page.unknownAction", { actionId }), tone: "warning", refresh: false };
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
  const t = deps.t ?? fallbackIssueBoardT;
  return {
    slot: "ui.page",
    id: ISSUE_BOARD_PAGE_ID,
    pluginId: ISSUE_BOARD_PLUGIN_ID,
    scope: "project",
    get title() {
      return t("page.title");
    },
    get description() {
      return t("page.description");
    },
    icon: "list-todo",
    order: 25,
    async render(ctx: PluginViewContext): Promise<PluginViewDocument> {
      const cwd = await resolvePageCwd(deps.app, ctx);
      if (!cwd) {
        return {
          title: t("page.title"),
          blocks: [
            {
              type: "empty",
              title: t("page.emptyNoProjectTitle"),
              description: t("page.emptyNoProjectDesc"),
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
          title: t("page.title"),
          subtitle: cwd,
          blocks: [
            {
              type: "empty",
              title: t("page.emptyNoProviderTitle"),
              description: t("page.emptyNoProviderDesc"),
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
          t,
          providerLabels.get(issue.providerId ?? issue.ref.providerId) ??
            t("page.defaultProviderLabel"),
          details.get(issue.id),
        ),
      );
      const blocks: PluginViewBlock[] = [];
      const conflicts = allIssues.filter((issue) => issue.conflict);
      if (conflicts.length > 0) {
        blocks.push({
          type: "notice",
          tone: "warning",
          title: t("page.duplicateNoticeTitle"),
          message: t("page.duplicateNoticeMessage", { count: conflicts.length }),
        });
      }
      blocks.push({
        type: "stats",
        items: [
          { label: t("page.tabAll"), value: String(counts.all) },
          { label: t("status.ready"), value: String(counts.ready), tone: "brand" },
          { label: t("status.in_progress"), value: String(counts.in_progress), tone: "brand" },
          { label: t("status.done"), value: String(counts.done), tone: "success" },
          { label: t("status.blocked"), value: String(counts.blocked), tone: "warning" },
        ],
      });
      if (canCreate) {
        blocks.push({
          type: "form",
          id: "create-issue",
          submitActionId: "create",
          title: t("page.createTitle"),
          description: t("page.createDesc"),
          fields: [
            {
              name: "title",
              label: t("page.formTitleLabel"),
              kind: "text",
              placeholder: t("page.formTitlePlaceholder"),
              required: true,
            },
            {
              name: "body",
              label: t("page.formBodyLabel"),
              kind: "textarea",
              placeholder: t("page.formBodyPlaceholder"),
            },
            {
              name: "labels",
              label: t("page.formLabelsLabel"),
              kind: "text",
              placeholder: t("page.formLabelsPlaceholder"),
            },
          ],
          submitLabel: t("page.createSubmit"),
        });
      }
      blocks.push({
        type: "list",
        items,
        selectable: items.length > 0,
        emptyMessage: query
          ? t("page.emptyNoMatch")
          : activeTab === "all"
            ? t("page.emptyNoneYet")
            : t("page.emptyInTab"),
        bulkActions: [
          {
            id: "start",
            label: t("page.bulkStart"),
            tooltip: t("page.bulkStartTooltip"),
            icon: "play",
            variant: "primary",
          },
          {
            id: "start-team-session",
            label: t("page.bulkStartTeam"),
            tooltip: t("page.bulkStartTeamTooltip"),
            icon: "play",
          },
        ],
      });
      const headerActions: PluginAction[] = [
        {
          id: "refresh",
          label: t("page.refresh"),
          tooltip: t("page.refreshTooltip"),
          icon: "refresh-cw",
          iconOnly: true,
        },
      ];
      return {
        title: t("page.title"),
        subtitle: cwd,
        headerActions,
        filters: {
          searchPlaceholder: t("page.searchPlaceholder"),
          activeTab,
          tabs: [
            { value: "all", label: t("page.tabAll"), count: counts.all },
            { value: "ready", label: t("status.ready"), count: counts.ready },
            { value: "in_progress", label: t("status.in_progress"), count: counts.in_progress },
            { value: "done", label: t("status.done"), count: counts.done },
            { value: "blocked", label: t("status.blocked"), count: counts.blocked },
          ],
        },
        blocks,
      };
    },
    async onAction(actionId, payload, ctx) {
      return handlePageAction(deps, t, actionId, payload, ctx);
    },
  };
}
