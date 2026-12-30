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
import { fallbackIssueBoardT, type IssueBoardTranslate } from "./i18n.ts";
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
  readonly t?: IssueBoardTranslate;
  readonly onIssueUpdated?: (detail: IssueDetail, cwd: string) => void;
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

function requireCwd(input: CommandInput, t: IssueBoardTranslate): string {
  const cwd = optionalString(input.cwd);
  if (!cwd) {
    throw new Error(t("common.missingCwd"));
  }
  return cwd;
}

function optionalStringList(
  value: unknown,
  t: IssueBoardTranslate,
): string[] | undefined {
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
    throw new Error(t("command.stringListRequired"));
  }
  return value
    .filter((item): item is string | number => typeof item === "string" || typeof item === "number")
    .map((item) => String(item).trim())
    .filter((item) => item.length > 0);
}

function requireId(input: CommandInput, t: IssueBoardTranslate): string {
  const id = optionalString(input.id);
  if (!id) {
    throw new Error(t("common.missingId"));
  }
  return id;
}

function parseStatus(value: unknown, t: IssueBoardTranslate): IssueStatus {
  const status = optionalString(value);
  if (!status || !(ISSUE_STATUSES as readonly string[]).includes(status)) {
    throw new Error(
      t("command.invalidStatus", {
        value: String(value),
        statuses: ISSUE_STATUSES.join(t("common.listSeparator")),
      }),
    );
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
  t: IssueBoardTranslate,
): Promise<IssueDetail> {
  const cwd = requireCwd(input, t);
  const id = requireId(input, t);
  const providerId = optionalString(input.provider);
  const resolved = await resolveDetail(deps, { cwd }, providerId, id);
  const provider = resolved.provider;
  if (!provider.capabilities.edit || !provider.update) {
    throw new Error(t("command.editUnsupported"));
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
      throw new Error(t("command.titleRequired"));
    }
    patch.title = titleRaw.trim();
  }
  const bodyRaw = pick("body");
  if (bodyRaw !== undefined) {
    if (typeof bodyRaw !== "string") {
      throw new Error(t("command.bodyMustBeString"));
    }
    patch.body = bodyRaw;
  }
  const statusRaw = pick("status");
  if (statusRaw !== undefined) {
    patch.status = parseStatus(statusRaw, t);
  }
  const labelsRaw = pick("labels");
  if (labelsRaw !== undefined) {
    patch.labels = normalizeIssueLabels(optionalStringList(labelsRaw, t) ?? []);
  }
  const assigneeRaw = pick("assignee");
  if (assigneeRaw !== undefined) {
    if (assigneeRaw === null || assigneeRaw === "") {
      patch.assignee = null;
    } else if (typeof assigneeRaw === "string") {
      patch.assignee = assigneeRaw.trim() || null;
    } else {
      throw new Error(t("command.assigneeMustBeString"));
    }
  }
  const parentRaw = pick("parent");
  if (parentRaw !== undefined) {
    if (parentRaw === null || parentRaw === "") {
      patch.parent = null;
    } else if (typeof parentRaw === "string") {
      patch.parent = parentRaw.trim() || null;
    } else {
      throw new Error(t("command.parentMustBeString"));
    }
  }
  const blockedRaw = pick("blockedBy");
  if (blockedRaw !== undefined) {
    if (blockedRaw === null) {
      patch.blockedBy = [];
    } else {
      patch.blockedBy = [...new Set(optionalStringList(blockedRaw, t) ?? [])];
    }
  }
  if (Object.keys(patch).length === 0) {
    throw new Error(t("command.noChanges"));
  }
  const detail = await provider.update(resolved.scope, resolved.detail.ref.key, patch as IssueWritePatch);
  deps.onIssueUpdated?.(detail, resolved.scope.cwd);
  deps.app.views.invalidate(ISSUE_BOARD_PAGE_ID);
  return detail;
}

const cwdSchema: JsonSchema = {
  type: "string",
  format: "local-path",
  description: "Project directory (defaults to the current directory)",
};
const providerSchema: JsonSchema = {
  type: "string",
  description: "Issue provider id (auto-selected by default)",
};
const idSchema: JsonSchema = {
  type: "string",
  description: "Issue identifier, e.g. local:3 or 3",
};

const listInputSchema: JsonSchema = {
  type: "object",
  properties: {
    cwd: cwdSchema,
    provider: providerSchema,
    status: { type: "string", enum: [...ISSUE_STATUSES], description: "Filter by status" },
    label: { type: "string", description: "Filter by label" },
    query: { type: "string", description: "Search by title, label, or assignee" },
  },
};

const createInputSchema: JsonSchema = {
  type: "object",
  properties: {
    cwd: cwdSchema,
    provider: providerSchema,
    title: { type: "string", description: "Issue title" },
    body: { type: "string", format: "multiline", description: "Issue body (Markdown)" },
    labels: {
      type: "array",
      items: { type: "string" },
      description: "List of labels",
    },
    status: { type: "string", enum: [...ISSUE_STATUSES], description: "Initial status" },
    parent: { type: "string", description: "Parent issue" },
    blockedBy: {
      type: "array",
      items: { type: "string" },
      description: "List of blocking issues",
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
      description: "Fields to update",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        status: { type: "string", enum: [...ISSUE_STATUSES] },
        labels: { type: "array", items: { type: "string" } },
      },
    },
    title: { type: "string", description: "Issue title" },
    body: { type: "string", format: "multiline", description: "Issue body (Markdown)" },
    status: { type: "string", enum: [...ISSUE_STATUSES], description: "Issue status" },
    labels: { type: "array", items: { type: "string" }, description: "List of labels" },
    assignee: { type: "string", description: "Assignee (leave empty to clear)" },
    parent: { type: "string", description: "Parent issue (leave empty to clear)" },
    blockedBy: { type: "array", items: { type: "string" }, description: "List of blocking issues" },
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
      description: "Issues to start",
    },
    id: { type: "string", description: "Single issue identifier" },
    mode: {
      type: "string",
      enum: ["single", "batch", "smart"],
      description: "Start mode: single, batch, or smart selection",
    },
    batchMode: {
      type: "string",
      enum: ["per-issue", "team-session"],
      description: "Batch mode: one session per issue or one shared session",
    },
    label: {
      type: "string",
      description: "Filter by label in smart mode",
    },
    query: {
      type: "string",
      description: "Search query in smart mode",
    },
    fromTriage: {
      type: "string",
      description: "Triage session ID when converting from triage to start",
    },
    paths: {
      type: "array",
      items: { type: "string" },
      description: "Path prefixes touched by this work",
    },
    prompt: { type: "string", format: "multiline", description: "Additional start instructions" },
    branch: { type: "string", description: "Custom worktree branch name" },
    allowOverlap: {
      type: "string",
      description: "Reason when touching only shared files",
    },
    deliveryTarget: {
      type: "string",
      description: "Delivery target (auto / pr)",
    },
    model: {
      type: "string",
      format: "model-ref",
      description: "Model in provider/model[:thinking] format",
    },
    thinkingLevel: { type: "string", description: "Thinking level" },
    teamMode: { type: "boolean", description: "Enable team collaboration mode" },
    worktree: { type: "boolean", description: "Use an isolated Git worktree" },
    permissionMode: {
      type: "string",
      format: "permission-mode",
      description: "Permission mode",
    },
    promptMode: {
      type: "string",
      enum: ["minimal", "full"],
      description: "Amount of context included in the prompt",
    },
    limit: { type: "integer", description: "Maximum number of issues to start" },
    ignoreBlocked: { type: "boolean", description: "Ignore unfinished dependencies" },
    ignoreParent: { type: "boolean", description: "Ignore parent/tracking issue restriction" },
    requireReady: { type: "boolean", description: "Skip issues that are no longer ready" },
    takeover: { type: "boolean", description: "Take over an already claimed issue" },
    forceClaim: { type: "boolean", description: "Force overwrite an existing claim" },
  },
};

export function createIssueCommands(
  deps: IssueCommandDeps,
): readonly CommandDefinition[] {
  const t = deps.t ?? fallbackIssueBoardT;
  const providersCommand: CommandDefinition = {
    id: "issue.providers",
    domain: "issue",
    action: "providers",
    kind: "query",
    description: "List issue providers available for the current project",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: { cwd: cwdSchema },
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input, t);
      const providers = await deps.source.providerInfos({ cwd });
      return { providers };
    },
  };

  const listCommand: CommandDefinition = {
    id: "issue.list",
    domain: "issue",
    action: "list",
    kind: "query",
    description: "List issues in the project",
    cwdFromShell: true,
    inputSchema: listInputSchema,
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input, t);
      const providerId = optionalString(input.provider);
      const statusRaw = optionalString(input.status);
      const filter = {
        ...(statusRaw ? { status: parseStatus(statusRaw, t) } : {}),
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
    description: "Show an issue body and comments",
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
      const cwd = requireCwd(input, t);
      const resolved = await resolveDetail(deps, { cwd }, optionalString(input.provider), requireId(input, t));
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
    description: "Create a new issue",
    cwdFromShell: true,
    positionalArgs: ["title"],
    inputSchema: createInputSchema,
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input, t);
      const scope: IssueScope = { cwd };
      const resolved = await deps.source.resolveProvider(scope, optionalString(input.provider));
      const provider = resolved.provider;
      if (!provider.capabilities.create || !provider.create) {
        throw new Error(t("command.createUnsupported"));
      }
      const title = optionalString(input.title);
      if (!title) {
        throw new Error(t("command.titleRequired"));
      }
      const statusRaw = optionalString(input.status);
      const detail = await provider.create(resolved.scope, {
        title,
        body: typeof input.body === "string" ? input.body : "",
        labels: normalizeIssueLabels(optionalStringList(input.labels, t) ?? []),
        ...(statusRaw ? { status: parseStatus(statusRaw, t) } : {}),
        ...(optionalString(input.parent) ? { parent: optionalString(input.parent)! } : {}),
        ...(input.blockedBy !== undefined
          ? { blockedBy: optionalStringList(input.blockedBy, t) ?? [] }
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
    description: "Update an issue's title, body, status, labels, or dependencies",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: updateInputSchema,
    async handler(rawInput) {
      return applyPatch(deps, inputRecord(rawInput), t);
    },
  };

  const closeCommand: CommandDefinition = {
    id: "issue.close",
    domain: "issue",
    action: "close",
    description: "Mark an issue as done",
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
      return applyPatch(deps, { ...input, status: "done" }, t);
    },
  };

  const reopenCommand: CommandDefinition = {
    id: "issue.reopen",
    domain: "issue",
    action: "reopen",
    description: "Reopen a completed issue as ready",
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
      return applyPatch(deps, { ...input, status: "ready" }, t);
    },
  };

  const commentCommand: CommandDefinition = {
    id: "issue.comment",
    domain: "issue",
    action: "comment",
    description: "Add a comment to an issue",
    cwdFromShell: true,
    positionalArgs: ["id", "body"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: idSchema,
        body: { type: "string", format: "multiline", description: "Comment body" },
        author: { type: "string", description: "Author name to display on the comment" },
      },
      required: ["id", "body"],
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input, t);
      const id = requireId(input, t);
      const body = typeof input.body === "string" ? input.body : "";
      if (!body.trim()) {
        throw new Error(t("command.commentEmpty"));
      }
      const resolved = await resolveDetail(deps, { cwd }, optionalString(input.provider), id);
      const provider = resolved.provider;
      if (!provider.capabilities.comment || !provider.comment) {
        throw new Error(t("command.commentUnsupported"));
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
    safeguardOverrides: [
      "ignoreBlocked",
      "ignoreParent",
      "takeover",
      "forceClaim",
      "allowOverlap",
      "fromTriage",
    ],
    description: "Create a session and start working on issues",
    cwdFromShell: true,
    positionalArgs: ["ids"],
    inputSchema: startInputSchema,
    async handler(rawInput): Promise<IssueStartResult> {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input, t);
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
        ...(optionalStringList(input.paths, t)
          ? { paths: optionalStringList(input.paths, t)! }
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
          t,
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
    description: "Create a triage session to evaluate an issue and add notes (without creating a worktree)",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: idSchema,
        model: { type: "string", format: "model-ref", description: "Model to use" },
        thinkingLevel: { type: "string", description: "Thinking level" },
        teamMode: { type: "boolean", description: "Enable team collaboration mode" },
        permission: {
          type: "string",
          format: "permission-mode",
          enum: ["review", "default", "auto", "turbo"],
          description: "Permission mode",
        },
        promptMode: {
          type: "string",
          enum: ["minimal", "full"],
          description: "Amount of context included in the prompt",
        },
        prompt: { type: "string", format: "multiline", description: "Additional triage instructions" },
        marker: { type: "string", description: "Triage comment marker" },
      },
      required: ["id"],
    },
    async handler(rawInput): Promise<IssueStartResult> {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input, t);
      const id = requireId(input, t);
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
          t,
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
    description: "Claim an issue",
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
      const cwd = requireCwd(input, t);
      const resolved = await resolveDetail(deps, { cwd }, optionalString(input.provider), requireId(input, t));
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
            ...(optionalStringList(input.paths, t)
              ? { paths: optionalStringList(input.paths, t)! }
              : {}),
            ...(optionalString(input.allowOverlap)
              ? { allowOverlap: optionalString(input.allowOverlap)! }
              : {}),
          },
        );
        if (checked && !checked.ok) {
          throw new Error(
            checked.message ?? t("error.claimCheckFailed", { key: resolved.detail.ref.key }),
          );
        }
      }
      const paths = optionalStringList(input.paths, t);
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
    description: "Release an issue claim",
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
      const cwd = requireCwd(input, t);
      const resolved = await resolveDetail(deps, { cwd }, optionalString(input.provider), requireId(input, t));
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
    description: "Sync the latest state from external issue providers",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        provider: providerSchema,
        id: {
          type: "string",
          description: "Optional: sync only a specific issue (e.g. github:owner/repo#12)",
        },
      },
    },
    async handler(rawInput) {
      const input = inputRecord(rawInput);
      const cwd = requireCwd(input, t);
      const scope: IssueScope = { cwd };
      const providerId = optionalString(input.provider);
      const id = optionalString(input.id);

      if (id) {
        const resolved = await deps.source.resolveProvider(scope, providerId, id);
        if (!resolved.provider.capabilities.sync || !resolved.provider.sync) {
          throw new Error(t("command.syncUnsupported", { label: resolved.provider.label }));
        }
        if (!resolved.key) {
          throw new Error(t("common.missingId"));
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
          throw new Error(t("command.syncUnsupported", { label: resolved.provider.label }));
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
          message: t("command.noSyncProvider"),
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
            ? messages.join(t("common.semicolonSeparator"))
            : allOk
              ? t("command.syncDone")
              : t("command.syncPartialFailure"),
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
