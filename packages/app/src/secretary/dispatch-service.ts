import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import type {
  SecretaryAuditRecord,
  SecretaryDispatchRecord,
  SecretaryGrantRecord,
  SecretaryProposalRecord,
  SecretaryStore,
  SessionLaunchOptions,
  Store,
  StoredSecretaryProposalStatus,
} from "@mira/store-api";
import {
  SECRETARY_CHANGED_TOPIC,
  type SecretaryConfigView,
  type SecretaryDispatchView,
  type SecretaryGrantView,
  type SecretaryProposalView,
} from "@mira/ui-api";
import type { AutomationService } from "../automation-service.ts";
import { AppError } from "../errors.ts";
import { expandHomePath } from "../mira-config.ts";
import { parseModelRefString } from "../model-service.ts";
import type { NotificationService } from "../notification-service.ts";
import type { SessionInboxService } from "../session-inbox.ts";
import { parseSessionLaunchOptions } from "../session-launch-options.ts";
import type { SessionService, SessionSummary } from "../session-service.ts";
import type { PendingAskView } from "../tools/ask-tool.ts";
import { InMemorySecretaryStore } from "./memory-store-fallback.ts";

export const DEFAULT_SECRETARY_ID = "default";
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

export interface WorkspaceLookupEntry {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly addedAt: number;
  readonly pinned?: boolean;
}

interface AskServiceLookup {
  listPending(sessionId?: string): readonly PendingAskView[];
}

export interface DispatchServiceDeps {
  readonly kernel: Kernel;
  readonly sessions: SessionService;
  readonly inbox: SessionInboxService;
  readonly automations: AutomationService;
  readonly notifications: NotificationService;
  readonly listWorkspaces: () => Promise<readonly WorkspaceLookupEntry[]>;
  readonly getConfig: () => SecretaryConfigView;
  readonly resolveTargetSecretarySessionId: (
    preferredSessionId?: string,
  ) => Promise<string | null>;
  readonly getProfileFilePath: () => string;
  readonly onStateChanged: () => void;
  readonly checkAutopilotDriverForSession?: (
    targetSessionId: string,
    options: { readonly userInitiated?: boolean },
  ) => void;
  readonly clock?: () => number;
}

export interface ProposeSessionCreateInput {
  readonly originSessionId?: string;
  readonly projectId: string;
  readonly prompt: string;
  readonly title?: string;
  readonly goal?: string;
  readonly model?: string;
  readonly worktree?: boolean;
  readonly launch?: SessionLaunchOptions;
  /**
   * The originating secretary turn consumed external text (web / IM data). The dispatched session
   * runs as `auto` + hard gates instead of `turbo` while the user is away.
   */
  readonly untrustedOrigin?: boolean;
}

export interface ProposeAutomationRunInput {
  readonly originSessionId?: string;
  readonly automationId: string;
}

export interface ProposeProfileUpdateInput {
  readonly originSessionId?: string;
  readonly instructions: string;
  readonly summary: string;
}

export interface ProposalDecisionResult {
  readonly proposal: SecretaryProposalView;
  readonly executed: boolean;
  readonly alreadyDecided?: boolean;
  readonly createdSessionId?: string;
  readonly automationRunId?: string;
}

export class DispatchService {
  private readonly deps: DispatchServiceDeps;
  private readonly fallbackStore = new InMemorySecretaryStore();
  private readonly now: () => number;

  constructor(deps: DispatchServiceDeps) {
    this.deps = deps;
    this.now = deps.clock ?? (() => Date.now());
  }

  /** Presence is optional; without it the user counts as present. */
  private isUserAway(): boolean {
    return (
      this.deps.kernel.services
        .tryGet<{ isAway(): boolean }>("presence")
        ?.isAway() === true
    );
  }

  getStore(): SecretaryStore {
    const store = this.deps.kernel.services.tryGet<Store>("store");
    return store?.secretary ?? this.fallbackStore;
  }

  emitChanged(): void {
    this.deps.kernel.events.emit(SECRETARY_CHANGED_TOPIC, {
      timestamp: this.now(),
    });
    this.deps.onStateChanged();
  }

  async recordAudit(input: {
    readonly originSessionId?: string;
    readonly action: string;
    readonly targetId?: string;
    readonly status: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  }): Promise<void> {
    const entry: SecretaryAuditRecord = {
      id: `saud_${crypto.randomUUID()}`,
      secretaryId: DEFAULT_SECRETARY_ID,
      ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}),
      action: input.action,
      ...(input.targetId ? { targetId: input.targetId } : {}),
      status: input.status,
      ...(input.detail ? { detail: input.detail } : {}),
      createdAt: this.now(),
    };
    await this.getStore().insertAudit(entry);
  }

  matchesProjectRef(
    ws: WorkspaceLookupEntry,
    refs: readonly string[],
  ): boolean {
    const normPath = path.resolve(expandHomePath(ws.path));
    for (const raw of refs) {
      const ref = raw.trim();
      if (!ref) continue;
      if (ref === ws.id || ref.toLowerCase() === ws.name.toLowerCase()) {
        return true;
      }
      if (path.resolve(expandHomePath(ref)) === normPath) {
        return true;
      }
    }
    return false;
  }

  async listVisibleWorkspaces(): Promise<readonly WorkspaceLookupEntry[]> {
    const all = await this.deps.listWorkspaces();
    const cfg = this.deps.getConfig();
    if (cfg.visibleProjects.length === 0) {
      return all;
    }
    return all.filter((ws) => this.matchesProjectRef(ws, cfg.visibleProjects));
  }

  async resolveVisibleWorkspace(ref: string): Promise<WorkspaceLookupEntry> {
    const trimmed = ref.trim();
    if (!trimmed) {
      throw new AppError(
        "SECRETARY_PROJECT_NOT_FOUND",
        -32602,
        "Project identifier is required.",
      );
    }
    const visible = await this.listVisibleWorkspaces();
    const exactId = visible.find((w) => w.id === trimmed);
    if (exactId) return exactId;

    const normRefPath = path.resolve(expandHomePath(trimmed));
    const exactPath = visible.find(
      (w) => path.resolve(expandHomePath(w.path)) === normRefPath,
    );
    if (exactPath) return exactPath;

    const nameMatches = visible.filter(
      (w) => w.name.toLowerCase() === trimmed.toLowerCase(),
    );
    if (nameMatches.length === 1) {
      return nameMatches[0]!;
    }
    if (nameMatches.length > 1) {
      throw new AppError(
        "SECRETARY_PROJECT_AMBIGUOUS",
        -32602,
        `Project name "${trimmed}" matches multiple workspaces; pass explicit projectId.`,
      );
    }
    throw new AppError(
      "SECRETARY_PROJECT_NOT_FOUND",
      -32045,
      `Project "${trimmed}" is not registered or not visible to Secretary.`,
    );
  }

  isWorkspaceTrusted(ws: WorkspaceLookupEntry): boolean {
    const cfg = this.deps.getConfig();
    return this.matchesProjectRef(ws, cfg.trustedProjects);
  }

  isSessionInVisibleProjects(
    session: SessionSummary,
    visible: readonly WorkspaceLookupEntry[],
  ): boolean {
    if (session.metadata?.role === "secretary") return false;
    const cfg = this.deps.getConfig();
    if (cfg.visibleProjects.length === 0) return true;
    const targetCwd = path.resolve(session.projectCwd ?? session.cwd);
    return visible.some((w) => {
      const wsRoot = path.resolve(expandHomePath(w.path));
      return targetCwd === wsRoot || targetCwd.startsWith(`${wsRoot}${path.sep}`);
    });
  }

  async countRunningDispatches(): Promise<number> {
    const dispatches = await this.getStore().listDispatches({
      secretaryId: DEFAULT_SECRETARY_ID,
      limit: 200,
    });
    let active = 0;
    for (const d of dispatches) {
      // Grant-origin tracking records follow user sessions and never consume dispatch quota.
      if (d.origin === "grant") continue;
      const live = this.deps.sessions.getSession(d.sessionId);
      if (live && !live.archived && live.status === "running") {
        active += 1;
      }
    }
    return active;
  }

  toProposalView(rec: SecretaryProposalRecord): SecretaryProposalView {
    const p = rec.payload;
    const projectName =
      typeof p.projectName === "string" ? p.projectName : undefined;
    const projectId =
      typeof p.projectId === "string" ? p.projectId : undefined;

    let title = "秘书待确认操作";
    let summary = "";
    if (rec.kind === "session_create") {
      const explicitTitle =
        typeof p.title === "string" && p.title.trim() ? p.title.trim() : undefined;
      title = `秘书提案 · 在 ${projectName ?? projectId ?? "项目"} 启动会话`;
      summary =
        explicitTitle ??
        (typeof p.goal === "string" && p.goal.trim()
          ? p.goal.trim()
          : typeof p.prompt === "string"
            ? p.prompt.trim().slice(0, 140)
            : "");
      const launch = p.launch && typeof p.launch === "object" ? Object.entries(p.launch) : [];
      if (launch.length > 0) {
        summary += ` (${launch.map(([key, value]) => `${key}: ${value}`).join(", ")})`;
      }
    } else if (rec.kind === "automation_run") {
      const autoName =
        typeof p.automationName === "string"
          ? p.automationName
          : String(p.automationId ?? "");
      title = `秘书提案 · 立即运行自动化「${autoName}」`;
      summary = `触发自动化任务 ${autoName}`;
    } else {
      title = "秘书提案 · 更新秘书档案指令";
      summary =
        typeof p.summary === "string" && p.summary.trim()
          ? p.summary.trim()
          : "更新秘书工作偏好与说明";
    }

    return {
      id: rec.id,
      secretaryId: rec.secretaryId,
      kind: rec.kind,
      title,
      summary,
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
      payload: rec.payload,
      status: rec.status,
      ...(rec.originSessionId ? { originSessionId: rec.originSessionId } : {}),
      createdAt: rec.createdAt,
      expiresAt: rec.createdAt + PROPOSAL_TTL_MS,
      ...(rec.decidedAt !== undefined ? { decidedAt: rec.decidedAt } : {}),
      ...(rec.result ? { result: rec.result } : {}),
    };
  }

  toDispatchView(rec: SecretaryDispatchRecord): SecretaryDispatchView {
    const live = this.deps.sessions.getSession(rec.sessionId);
    return {
      id: rec.sessionId,
      sessionId: rec.sessionId,
      secretaryId: rec.secretaryId,
      origin: rec.origin === "grant" ? "grant" : "dispatch",
      ...(rec.originSessionId ? { originSessionId: rec.originSessionId } : {}),
      ...(rec.projectId ? { projectId: rec.projectId } : {}),
      ...(rec.projectName ? { projectName: rec.projectName } : {}),
      cwd: rec.cwd,
      ...(live?.title ? { title: live.title } : {}),
      goal: rec.goal,
      status: rec.status,
      autoContinueCount: rec.autoContinueCount,
      maxContinues: rec.maxContinues,
      ...(rec.lastOutcome ? { lastOutcome: rec.lastOutcome } : {}),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      ...(rec.reportedAt !== undefined ? { reportedAt: rec.reportedAt } : {}),
      sessionState: !live
        ? "missing"
        : live.archived
          ? "archived"
          : live.status === "running"
            ? "running"
            : "idle",
    };
  }

  async expireStaleProposals(): Promise<number> {
    const store = this.getStore();
    const pending = await store.listProposals({
      secretaryId: DEFAULT_SECRETARY_ID,
      status: "pending",
      limit: 200,
    });
    const now = this.now();
    let expiredCount = 0;
    for (const p of pending) {
      if (now - p.createdAt >= PROPOSAL_TTL_MS) {
        const changed = await store.transitionProposalStatus(
          p.id,
          "pending",
          "expired",
          { decidedAt: now },
        );
        if (changed) {
          expiredCount += 1;
        }
      }
    }
    if (expiredCount > 0) {
      this.emitChanged();
    }
    return expiredCount;
  }

  async listProposals(options?: {
    readonly status?: StoredSecretaryProposalStatus;
    readonly limit?: number;
  }): Promise<readonly SecretaryProposalView[]> {
    await this.expireStaleProposals();
    const rows = await this.getStore().listProposals({
      secretaryId: DEFAULT_SECRETARY_ID,
      ...(options?.status ? { status: options.status } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
    return rows.map((r) => this.toProposalView(r));
  }

  async listDispatches(options?: {
    readonly limit?: number;
  }): Promise<readonly SecretaryDispatchView[]> {
    const rows = await this.getStore().listDispatches({
      secretaryId: DEFAULT_SECRETARY_ID,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
    return rows.map((r) => this.toDispatchView(r));
  }

  async proposeOrCreateSession(
    input: ProposeSessionCreateInput,
  ): Promise<
    | {
        readonly mode: "dispatched";
        readonly sessionId: string;
        readonly dispatch: SecretaryDispatchView;
      }
    | {
        readonly mode: "proposed";
        readonly proposalId: string;
        readonly proposal: SecretaryProposalView;
      }
  > {
    const ws = await this.resolveVisibleWorkspace(input.projectId);
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new AppError(
        "SECRETARY_INVALID_PROMPT",
        -32602,
        "Initial prompt is required to dispatch a session.",
      );
    }

    // Dispatch autonomy follows presence. Away → dispatch directly;
    // present → untrusted projects still need confirmation.
    const away = this.isUserAway();
    const trusted = this.isWorkspaceTrusted(ws);
    const shouldExecuteDirectly = away || trusted;

    if (!shouldExecuteDirectly) {
      const now = this.now();
      const proposalRec: SecretaryProposalRecord = {
        id: `sprop_${crypto.randomUUID().slice(0, 12)}`,
        secretaryId: DEFAULT_SECRETARY_ID,
        kind: "session_create",
        payload: {
          projectId: ws.id,
          projectName: ws.name,
          cwd: ws.path,
          prompt,
          ...(input.title?.trim() ? { title: input.title.trim() } : {}),
          ...(input.goal?.trim() ? { goal: input.goal.trim() } : {}),
          ...(input.model?.trim() ? { model: input.model.trim() } : {}),
          ...(input.worktree === true ? { worktree: true } : {}),
          ...(input.launch && Object.keys(input.launch).length > 0
            ? { launch: input.launch }
            : {}),
        },
        status: "pending",
        ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}),
        createdAt: now,
      };
      await this.getStore().insertProposal(proposalRec);
      await this.recordAudit({
        originSessionId: input.originSessionId,
        action: "session_create",
        targetId: ws.id,
        status: "proposed",
        detail: { proposalId: proposalRec.id, projectName: ws.name },
      });
      this.emitChanged();
      return {
        mode: "proposed",
        proposalId: proposalRec.id,
        proposal: this.toProposalView(proposalRec),
      };
    }

    const created = await this.executeSessionCreate({
      originSessionId: input.originSessionId,
      ws,
      prompt,
      title: input.title,
      goal: input.goal,
      model: input.model,
      worktree: input.worktree,
      launch: input.launch,
      untrustedOrigin: input.untrustedOrigin === true,
      // Away: no start pings (only done/failed/digest reach the user).
      notifyStart: !away,
    });
    return {
      mode: "dispatched",
      sessionId: created.sessionId,
      dispatch: created,
    };
  }

  private async executeSessionCreate(params: {
    readonly originSessionId?: string;
    readonly ws: WorkspaceLookupEntry;
    readonly prompt: string;
    readonly title?: string;
    readonly goal?: string;
    readonly model?: string;
    readonly worktree?: boolean;
    readonly launch?: SessionLaunchOptions;
    readonly untrustedOrigin?: boolean;
    readonly notifyStart: boolean;
  }): Promise<SecretaryDispatchView> {
    const cfg = this.deps.getConfig();
    const running = await this.countRunningDispatches();
    if (running >= cfg.maxRunning) {
      throw new AppError(
        "SECRETARY_MAX_RUNNING_EXCEEDED",
        -32046,
        `Secretary already has ${running} running dispatched session(s) (limit: ${cfg.maxRunning}).`,
      );
    }

    const parsedModel =
      params.model && params.model.trim()
        ? parseModelRefString(params.model.trim())
        : undefined;

    const session = await this.deps.sessions.createSession({
      cwd: params.ws.path,
      ...(parsedModel ? { model: parsedModel } : {}),
      ...(params.worktree === true ? { worktree: true } : {}),
      ...params.launch,
      metadata: {
        dispatchedBySecretary: DEFAULT_SECRETARY_ID,
        ...(params.originSessionId
          ? { secretaryOriginSessionId: params.originSessionId }
          : {}),
        ...(params.untrustedOrigin ? { untrustedOrigin: true } : {}),
      },
    });

    if (params.title?.trim()) {
      this.deps.sessions.updateSession(session.id, {
        title: params.title.trim(),
      });
    }

    const now = this.now();
    const goalText = params.goal?.trim() || params.title?.trim() || params.prompt.slice(0, 160);
    const hasExplicitGoal = Boolean(params.goal?.trim());
    const dispatchRec: SecretaryDispatchRecord = {
      sessionId: session.id,
      secretaryId: DEFAULT_SECRETARY_ID,
      origin: "dispatch",
      ...(params.originSessionId ? { originSessionId: params.originSessionId } : {}),
      projectId: params.ws.id,
      projectName: params.ws.name,
      cwd: params.ws.path,
      goal: goalText,
      autoContinueCount: 0,
      maxContinues: hasExplicitGoal ? cfg.maxGoalContinues : 0,
      status: "running",
      createdAt: now,
      updatedAt: now,
    };
    await this.getStore().upsertDispatch(dispatchRec);
    this.deps.kernel.events.emit("secretary.dispatch.created", {
      sessionId: session.id,
    });

    await this.recordAudit({
      originSessionId: params.originSessionId,
      action: "session_create",
      targetId: session.id,
      status: "executed",
      detail: {
        projectId: params.ws.id,
        projectName: params.ws.name,
        goal: goalText,
      },
    });

    // Start the prompt turn asynchronously so proposal acceptance returns immediately.
    void Promise.resolve()
      .then(() =>
        this.deps.sessions.beginPrompt(
          session.id,
          { text: params.prompt },
          { source: "user", programmatic: true },
        ),
      )
      .catch(() => {});

    this.emitChanged();
    return this.toDispatchView(dispatchRec);
  }

  async proposeOrRunAutomation(
    input: ProposeAutomationRunInput,
  ): Promise<
    | { readonly mode: "executed"; readonly runId: string }
    | {
        readonly mode: "proposed";
        readonly proposalId: string;
        readonly proposal: SecretaryProposalView;
      }
  > {
    const auto = this.deps.automations.get(input.automationId.trim());
    if (!auto) {
      throw new AppError(
        "SECRETARY_AUTOMATION_NOT_FOUND",
        -32045,
        `Automation "${input.automationId}" does not exist.`,
      );
    }

    let trusted = false;
    let projectId: string | undefined;
    let projectName: string | undefined;
    if (auto.scope.kind === "project") {
      const ws = await this.resolveVisibleWorkspace(auto.scope.cwd);
      trusted = this.isWorkspaceTrusted(ws);
      projectId = ws.id;
      projectName = ws.name;
    }

    if (!this.isUserAway() && !trusted) {
      const now = this.now();
      const proposalRec: SecretaryProposalRecord = {
        id: `sprop_${crypto.randomUUID().slice(0, 12)}`,
        secretaryId: DEFAULT_SECRETARY_ID,
        kind: "automation_run",
        payload: {
          automationId: auto.id,
          automationName: auto.name,
          ...(projectId ? { projectId } : {}),
          ...(projectName ? { projectName } : {}),
        },
        status: "pending",
        ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}),
        createdAt: now,
      };
      await this.getStore().insertProposal(proposalRec);
      await this.recordAudit({
        originSessionId: input.originSessionId,
        action: "automation_run",
        targetId: auto.id,
        status: "proposed",
        detail: { proposalId: proposalRec.id, automationName: auto.name },
      });
      this.emitChanged();
      return {
        mode: "proposed",
        proposalId: proposalRec.id,
        proposal: this.toProposalView(proposalRec),
      };
    }

    const run = await this.deps.automations.runNow(auto.id);
    await this.recordAudit({
      originSessionId: input.originSessionId,
      action: "automation_run",
      targetId: auto.id,
      status: "executed",
      detail: { runId: run.id, automationName: auto.name },
    });
    this.emitChanged();
    return { mode: "executed", runId: run.id };
  }

  async proposeProfileUpdate(
    input: ProposeProfileUpdateInput,
  ): Promise<SecretaryProposalView> {
    const instructions = input.instructions.trim();
    if (!instructions) {
      throw new AppError(
        "SECRETARY_INVALID_PROFILE",
        -32602,
        "Profile instructions cannot be empty.",
      );
    }
    const now = this.now();
    const rec: SecretaryProposalRecord = {
      id: `sprop_${crypto.randomUUID().slice(0, 12)}`,
      secretaryId: DEFAULT_SECRETARY_ID,
      kind: "profile_update",
      payload: {
        instructions,
        summary: input.summary.trim() || "更新秘书工作说明",
      },
      status: "pending",
      ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}),
      createdAt: now,
    };
    await this.getStore().insertProposal(rec);
    await this.recordAudit({
      originSessionId: input.originSessionId,
      action: "secretary_profile_propose",
      targetId: rec.id,
      status: "proposed",
      detail: { summary: rec.payload.summary },
    });
    this.emitChanged();
    return this.toProposalView(rec);
  }

  /**
   * Atomically accepts and executes a pending proposal at most once across all clients.
   */
  async acceptProposal(proposalId: string): Promise<ProposalDecisionResult> {
    const store = this.getStore();
    const existing = await store.getProposal(proposalId.trim());
    if (!existing) {
      throw new AppError(
        "SECRETARY_PROPOSAL_NOT_FOUND",
        -32045,
        `Proposal "${proposalId}" was not found.`,
      );
    }

    const now = this.now();
    if (existing.status === "pending" && now - existing.createdAt >= PROPOSAL_TTL_MS) {
      await store.transitionProposalStatus(existing.id, "pending", "expired", {
        decidedAt: now,
      });
      this.emitChanged();
      throw new AppError(
        "SECRETARY_PROPOSAL_EXPIRED",
        -32047,
        `Proposal "${proposalId}" expired after 24 hours.`,
      );
    }

    if (existing.status !== "pending") {
      return {
        proposal: this.toProposalView(existing),
        executed: false,
        alreadyDecided: true,
      };
    }

    // Re-validate preconditions BEFORE atomic CAS transition
    if (existing.kind === "session_create") {
      const projectId = String(existing.payload.projectId ?? existing.payload.cwd ?? "");
      await this.resolveVisibleWorkspace(projectId);
      const cfg = this.deps.getConfig();
      const running = await this.countRunningDispatches();
      if (running >= cfg.maxRunning) {
        throw new AppError(
          "SECRETARY_MAX_RUNNING_EXCEEDED",
          -32046,
          `Secretary already has ${running} running dispatched session(s) (limit: ${cfg.maxRunning}).`,
        );
      }
    } else if (existing.kind === "automation_run") {
      const autoId = String(existing.payload.automationId ?? "");
      if (!this.deps.automations.get(autoId)) {
        throw new AppError(
          "SECRETARY_AUTOMATION_NOT_FOUND",
          -32045,
          `Automation "${autoId}" no longer exists.`,
        );
      }
    }

    // Atomic state claim: pending -> executing (prevents double execution across Desktop + iOS + IM)
    const claimed = await store.transitionProposalStatus(
      existing.id,
      "pending",
      "executing",
      { decidedAt: now },
    );
    if (!claimed) {
      const current = (await store.getProposal(existing.id)) ?? existing;
      return {
        proposal: this.toProposalView(current),
        executed: false,
        alreadyDecided: true,
      };
    }

    this.emitChanged();

    try {
      let createdSessionId: string | undefined;
      let automationRunId: string | undefined;
      let resultObj: Record<string, unknown> = { ok: true };

      if (existing.kind === "session_create") {
        const ws = await this.resolveVisibleWorkspace(
          String(existing.payload.projectId ?? existing.payload.cwd ?? ""),
        );
        const dispatch = await this.executeSessionCreate({
          originSessionId: existing.originSessionId,
          ws,
          prompt: String(existing.payload.prompt ?? ""),
          title:
            typeof existing.payload.title === "string"
              ? existing.payload.title
              : undefined,
          goal:
            typeof existing.payload.goal === "string"
              ? existing.payload.goal
              : undefined,
          model:
            typeof existing.payload.model === "string"
              ? existing.payload.model
              : undefined,
          worktree: existing.payload.worktree === true,
          ...(existing.payload.launch && typeof existing.payload.launch === "object"
            ? { launch: parseSessionLaunchOptions({ ...existing.payload.launch }) }
            : {}),
          notifyStart: false,
        });
        createdSessionId = dispatch.sessionId;
        resultObj = {
          ok: true,
          sessionId: dispatch.sessionId,
          projectName: ws.name,
        };
      } else if (existing.kind === "automation_run") {
        const autoId = String(existing.payload.automationId ?? "");
        const run = await this.deps.automations.runNow(autoId);
        automationRunId = run.id;
        resultObj = { ok: true, runId: run.id };
      } else if (existing.kind === "profile_update") {
        const instructions = String(existing.payload.instructions ?? "");
        const profilePath = this.deps.getProfileFilePath();
        fs.mkdirSync(path.dirname(profilePath), { recursive: true });
        fs.writeFileSync(profilePath, `${instructions.trim()}\n`, "utf8");
        resultObj = { ok: true, profileUpdated: true };
      }

      await store.transitionProposalStatus(
        existing.id,
        "executing",
        "completed",
        {
          decidedAt: this.now(),
          result: resultObj,
        },
      );
      await this.recordAudit({
        originSessionId: existing.originSessionId,
        action: `proposal.accept.${existing.kind}`,
        targetId: createdSessionId ?? automationRunId ?? existing.id,
        status: "completed",
        detail: { proposalId: existing.id, ...resultObj },
      });

      const updated = (await store.getProposal(existing.id))!;
      const view = this.toProposalView(updated);
      await this.enqueueProposalOutcomeToSecretary(view, "accepted", resultObj);
      this.emitChanged();
      return {
        proposal: view,
        executed: true,
        ...(createdSessionId ? { createdSessionId } : {}),
        ...(automationRunId ? { automationRunId } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await store.transitionProposalStatus(existing.id, "executing", "failed", {
        decidedAt: this.now(),
        result: { ok: false, error: msg },
      });
      await this.recordAudit({
        originSessionId: existing.originSessionId,
        action: `proposal.accept.${existing.kind}`,
        targetId: existing.id,
        status: "failed",
        detail: { error: msg },
      });
      this.emitChanged();
      throw err;
    }
  }

  async rejectProposal(
    proposalId: string,
    reason?: string,
  ): Promise<ProposalDecisionResult> {
    const store = this.getStore();
    const existing = await store.getProposal(proposalId.trim());
    if (!existing) {
      throw new AppError(
        "SECRETARY_PROPOSAL_NOT_FOUND",
        -32045,
        `Proposal "${proposalId}" was not found.`,
      );
    }

    if (existing.status !== "pending") {
      return {
        proposal: this.toProposalView(existing),
        executed: false,
        alreadyDecided: true,
      };
    }

    const resultObj = {
      ok: false,
      rejected: true,
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
    };
    const changed = await store.transitionProposalStatus(
      existing.id,
      "pending",
      "rejected",
      {
        decidedAt: this.now(),
        result: resultObj,
      },
    );
    const updated = (await store.getProposal(existing.id)) ?? existing;
    const view = this.toProposalView(updated);
    if (!changed) {
      return { proposal: view, executed: false, alreadyDecided: true };
    }

    await this.recordAudit({
      originSessionId: existing.originSessionId,
      action: `proposal.reject.${existing.kind}`,
      targetId: existing.id,
      status: "rejected",
      detail: resultObj,
    });
    await this.enqueueProposalOutcomeToSecretary(view, "rejected", resultObj);
    this.emitChanged();
    return { proposal: view, executed: true };
  }

  private async enqueueProposalOutcomeToSecretary(
    proposal: SecretaryProposalView,
    decision: "accepted" | "rejected",
    result: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const targetSecretarySession = await this.deps.resolveTargetSecretarySessionId(
      proposal.originSessionId,
    );
    if (!targetSecretarySession) return;

    const sessionId =
      typeof result.sessionId === "string" ? result.sessionId : undefined;
    const bodyLines = [
      `- Proposal ID: \`${proposal.id}\``,
      `- Decision: **${decision}**`,
      `- Summary: ${proposal.summary}`,
      ...(sessionId
        ? [`- Created Session: [查看会话](mira://session/${sessionId}) (\`${sessionId}\`)`]
        : []),
      ...(typeof result.reason === "string" ? [`- Reason: ${result.reason}`] : []),
    ];

    await this.deps.inbox
      .enqueue({
        sessionId: targetSecretarySession,
        kind: "secretary.update",
        sourceId: `proposal:${proposal.id}:${decision}`,
        payload: {
          title:
            decision === "accepted"
              ? `用户已确认提案：${proposal.title}`
              : `用户已拒绝提案：${proposal.title}`,
          status: decision,
          body: bodyLines.join("\n"),
          ...(sessionId ? { refUrl: `mira://session/${sessionId}` } : {}),
        },
      })
      .catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Grants & Controlled Session Send / Stop
  // ---------------------------------------------------------------------------

  async grantSession(
    sessionId: string,
    grantedBy: "user_command" | "user_mention",
  ): Promise<SecretaryGrantView> {
    const trimmed = sessionId.trim();
    const session = this.deps.sessions.getSession(trimmed);
    if (!session || session.status === "disposed") {
      throw new AppError(
        "SECRETARY_TARGET_SESSION_NOT_FOUND",
        -32045,
        `Session "${trimmed}" does not exist.`,
      );
    }
    if (session.metadata?.role === "secretary") {
      throw new AppError(
        "SECRETARY_INVALID_GRANT",
        -32602,
        "Secretary sessions cannot be added to the external session grant set.",
      );
    }
    const rec: SecretaryGrantRecord = {
      sessionId: session.id,
      secretaryId: DEFAULT_SECRETARY_ID,
      grantedBy,
      createdAt: this.now(),
    };
    await this.getStore().upsertGrant(rec);
    await this.recordAudit({
      action: "grant",
      targetId: session.id,
      status: "granted",
      detail: { grantedBy },
    });
    this.emitChanged();
    return this.toGrantView(rec);
  }

  async revokeGrant(sessionId: string): Promise<{ readonly revoked: boolean }> {
    const trimmed = sessionId.trim();
    const store = this.getStore();
    const removed = await store.deleteGrant(trimmed);
    // Grant-origin tracking only exists to report on a granted user session; drop it on revoke
    // (or clean up a stale record left by an earlier crash/race).
    const existingDispatch = await store.getDispatch(trimmed);
    let removedTracking = false;
    if (existingDispatch?.origin === "grant") {
      removedTracking = await store.deleteDispatch(trimmed);
    }
    await this.recordAudit({
      action: "revoke",
      targetId: trimmed,
      status: removed ? "revoked" : "noop",
      ...(removedTracking ? { detail: { trackingRemoved: true } } : {}),
    });
    if (removed || removedTracking) {
      this.emitChanged();
    }
    return { revoked: removed };
  }

  toGrantView(rec: SecretaryGrantRecord): SecretaryGrantView {
    const live = this.deps.sessions.getSession(rec.sessionId);
    const projectName = live
      ? path.basename(live.projectCwd ?? live.cwd)
      : undefined;
    return {
      sessionId: rec.sessionId,
      ...(live?.title ? { sessionTitle: live.title } : {}),
      ...(projectName ? { projectName } : {}),
      grantedBy: rec.grantedBy,
      createdAt: rec.createdAt,
    };
  }

  async listGrants(): Promise<readonly SecretaryGrantView[]> {
    const rows = await this.getStore().listGrants(DEFAULT_SECRETARY_ID);
    return rows.map((r) => this.toGrantView(r));
  }

  async isSessionAuthorized(sessionId: string): Promise<boolean> {
    const store = this.getStore();
    const [dispatch, grant] = await Promise.all([
      store.getDispatch(sessionId),
      store.getGrant(sessionId),
    ]);
    if (grant) return true;
    // A grant-origin tracking record does not grant access by itself: once the user revokes
    // the grant (or it never existed), the stale record must not keep the session authorized.
    return Boolean(dispatch && dispatch.origin !== "grant");
  }

  hasPendingUserGate(sessionId: string): {
    readonly blocked: boolean;
    readonly pendingApprovals: number;
    readonly pendingAsks: number;
  } {
    const approvals = this.deps.sessions.listPendingApprovals(sessionId).length;
    const askSvc = this.deps.kernel.services.tryGet<AskServiceLookup>("asks");
    const asks = askSvc ? askSvc.listPending(sessionId).length : 0;
    return {
      blocked: approvals > 0 || asks > 0,
      pendingApprovals: approvals,
      pendingAsks: asks,
    };
  }

  async sendToAuthorizedSession(params: {
    readonly originSessionId?: string;
    readonly targetSessionId: string;
    readonly message: string;
    readonly userInitiated?: boolean;
  }): Promise<
    | { readonly ok: true; readonly sessionId: string }
    | {
        readonly ok: false;
        readonly status: "unauthorized" | "needs-user" | "not-found" | "superseded";
        readonly code?: string;
        readonly error: string;
      }
  > {
    const targetId = params.targetSessionId.trim();
    const text = params.message.trim();
    const session = this.deps.sessions.getSession(targetId);
    if (!session || session.status === "disposed") {
      return {
        ok: false,
        status: "not-found",
        error: `Session "${targetId}" does not exist.`,
      };
    }

    if (this.deps.checkAutopilotDriverForSession) {
      try {
        this.deps.checkAutopilotDriverForSession(targetId, {
          userInitiated: params.userInitiated,
        });
      } catch (err) {
        return {
          ok: false,
          status: "superseded",
          code: "AUTOPILOT_DRIVER_SUPERSEDED",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (!(await this.isSessionAuthorized(targetId))) {
      await this.recordAudit({
        originSessionId: params.originSessionId,
        action: "session_send",
        targetId,
        status: "denied_unauthorized",
      });
      return {
        ok: false,
        status: "unauthorized",
        error:
          "Secretary can only send messages to sessions it dispatched or sessions explicitly granted by the user.",
      };
    }

    // Hard security invariant: never allow Secretary to send a prompt while target awaits user approval or ask!
    const gate = this.hasPendingUserGate(targetId);
    if (gate.blocked) {
      await this.recordAudit({
        originSessionId: params.originSessionId,
        action: "session_send",
        targetId,
        status: "denied_needs_user",
        detail: {
          pendingApprovals: gate.pendingApprovals,
          pendingAsks: gate.pendingAsks,
        },
      });
      return {
        ok: false,
        status: "needs-user",
        error:
          "Target session has a pending approval or interactive question waiting for the user; Secretary cannot send messages on the user's behalf.",
      };
    }

    const store = this.getStore();
    const now = this.now();
    const existingDispatch = await store.getDispatch(targetId);
    if (existingDispatch) {
      // Re-open dispatch tracking if it had previously settled; keep origin, goal, and budget.
      if (existingDispatch.status !== "running") {
        await store.upsertDispatch({
          ...existingDispatch,
          status: "running",
          updatedAt: now,
        });
      }
    } else {
      // A user-granted session has no dispatch record yet — create a grant-origin tracker
      // so ReportBridge reports its completion/blockers back to Secretary (but never auto-continues).
      const compact = text.replace(/\s+/g, " ").trim();
      const goal =
        compact.slice(0, 160) ||
        session.title?.trim() ||
        targetId.slice(0, 8);
      const cwd = session.projectCwd ?? session.cwd;
      const projectName = path.basename(cwd);
      await store.upsertDispatch({
        sessionId: targetId,
        secretaryId: DEFAULT_SECRETARY_ID,
        origin: "grant",
        ...(params.originSessionId ? { originSessionId: params.originSessionId } : {}),
        ...(projectName ? { projectName } : {}),
        cwd,
        goal,
        autoContinueCount: 0,
        maxContinues: 0,
        status: "running",
        createdAt: now,
        updatedAt: now,
      });
      this.deps.kernel.events.emit("secretary.dispatch.created", {
        sessionId: targetId,
      });
    }

    await this.recordAudit({
      originSessionId: params.originSessionId,
      action: "session_send",
      targetId,
      status: "executed",
      detail: { chars: text.length },
    });

    void Promise.resolve()
      .then(() =>
        this.deps.sessions.beginPrompt(
          targetId,
          { text },
          { source: "user", programmatic: true },
        ),
      )
      .catch(() => {});
    this.emitChanged();
    return { ok: true, sessionId: targetId };
  }

  async stopAuthorizedSession(params: {
    readonly originSessionId?: string;
    readonly targetSessionId: string;
    readonly userInitiated?: boolean;
  }): Promise<
    | { readonly ok: true; readonly sessionId: string }
    | { readonly ok: false; readonly code?: string; readonly error: string }
  > {
    const targetId = params.targetSessionId.trim();
    if (this.deps.checkAutopilotDriverForSession) {
      try {
        this.deps.checkAutopilotDriverForSession(targetId, {
          userInitiated: params.userInitiated,
        });
      } catch (err) {
        return {
          ok: false,
          code: "AUTOPILOT_DRIVER_SUPERSEDED",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    if (!(await this.isSessionAuthorized(targetId))) {
      await this.recordAudit({
        originSessionId: params.originSessionId,
        action: "session_stop",
        targetId,
        status: "denied_unauthorized",
      });
      return {
        ok: false,
        error:
          "Secretary can only stop sessions it dispatched or sessions explicitly granted by the user.",
      };
    }

    await this.deps.sessions.abort(targetId, {
      cascade: true,
      interruptedBy: { kind: "secretary" },
    });
    const existingDispatch = await this.getStore().getDispatch(targetId);
    if (existingDispatch) {
      await this.getStore().upsertDispatch({
        ...existingDispatch,
        status: "interrupted",
        updatedAt: this.now(),
      });
    }
    await this.recordAudit({
      originSessionId: params.originSessionId,
      action: "session_stop",
      targetId,
      status: "executed",
    });
    this.emitChanged();
    return { ok: true, sessionId: targetId };
  }
}
