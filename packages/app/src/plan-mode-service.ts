import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { PermissionMode } from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import {
  type LayeredConfigService,
  PERMISSION_MODE_ORDER,
  type PlanDefaultMode,
} from "./config/index.ts";
import { AppError } from "./errors.ts";
import {
  HOOK_EXTENSION_POINT,
  type HookHandler,
  type HookInvocation,
  type HookVerdict,
} from "./hook-service.ts";
import {
  isEnglishUiLanguage,
  type MiraConfigStore,
  resolveMiraHomeDir,
} from "./mira-config.ts";
import type { RoleRegistry } from "./role-registry.ts";
import { resolveDispatchRole } from "./team-dispatch-gates.ts";
import { checkLeadBashCommand } from "./team-mode-service.ts";
import type { TodoManager } from "./tools/todo-tool.ts";
import {
  PLAN_GUARD_HOOK_ID,
  PLAN_MODE_STRIPPED_TOOLS,
  PLAN_MODE_TOOL_NAMES,
  SESSION_PLAN_UPDATED_TOPIC,
  VALID_PLAN_STATES,
  type PlanState,
  type PlanSuggestion,
} from "./plan-mode-types.ts";

export {
  PLAN_GUARD_HOOK_ID,
  PLAN_MODE_STRIPPED_TOOLS,
  PLAN_MODE_TOOL_NAMES,
  SESSION_PLAN_UPDATED_TOPIC,
  VALID_PLAN_STATES,
  type PlanState,
  type PlanSuggestion,
};

const PLAN_KV_PREFIX = "session.plan:";
const MAX_PLAN_REVISIONS = 20;

export interface PlanComment {
  readonly id: string;
  readonly section: string;
  readonly text: string;
  readonly createdAt: number;
}

export interface PlanRevision {
  readonly version: number;
  readonly updatedAt: number;
  readonly summary?: string;
  readonly content: string;
}

export interface SessionPlanRecord {
  readonly sessionId: string;
  readonly state: PlanState;
  readonly suggestion?: PlanSuggestion;
  readonly comments: readonly PlanComment[];
  readonly revisions: readonly PlanRevision[];
  readonly approvedPermissionMode?: PermissionMode;
  readonly approvedAt?: number;
  /** Why the post-approval execution turn could not start. */
  readonly executionError?: string;
  readonly updatedAt: number;
}

export interface PlanSnapshot {
  readonly sessionId: string;
  readonly state: PlanState;
  readonly planPath: string;
  readonly content: string;
  readonly hasPlan: boolean;
  readonly suggestion?: PlanSuggestion;
  readonly comments: readonly PlanComment[];
  readonly revisions: readonly PlanRevision[];
  readonly approvedPermissionMode?: PermissionMode;
  readonly approvedAt?: number;
  readonly executionError?: string;
  readonly updatedAt: number;
}

/** Planned vs actual execution facts for an approved plan. */
export interface PlanExecutionReport {
  readonly sessionId: string;
  readonly state: PlanState;
  /** A turn was prompted on the session after approval. */
  readonly started: boolean;
  readonly executionError?: string;
  readonly todos: { readonly done: number; readonly total: number };
  /** File paths named in the plan's change list. */
  readonly plannedFiles: readonly string[];
  /** Files the session tree wrote since approval. */
  readonly writtenFiles: readonly string[];
  /** Written files that match no planned file. */
  readonly outOfPlanFiles: readonly string[];
  /** Planned files not written yet. */
  readonly untouchedFiles: readonly string[];
  /** A shell command wrote files whose paths are unknown. */
  readonly opaqueWrites: boolean;
}

export interface SessionPlanUpdatedPayload {
  readonly sessionId: string;
  readonly state: PlanState;
  readonly planPath: string;
  readonly hasPlan: boolean;
  readonly suggestion?: PlanSuggestion;
  readonly commentsCount: number;
  readonly revisionsCount: number;
  readonly approvedPermissionMode?: PermissionMode;
  readonly executionError?: string;
  readonly updatedAt: number;
}

export interface PlanStructureValidationResult {
  readonly valid: boolean;
  readonly missingSections: readonly string[];
  readonly emptySections: readonly string[];
}

export interface RequiredPlanSection {
  readonly key:
    | "goal"
    | "evidence"
    | "changes"
    | "risks"
    | "verification"
    | "open_questions";
  readonly labelZh: string;
  readonly labelEn: string;
  readonly pattern: RegExp;
}

export const REQUIRED_PLAN_SECTIONS: readonly RequiredPlanSection[] = [
  {
    key: "goal",
    labelZh: "目标",
    labelEn: "Goal",
    pattern: /^(?:目标|goals?\b|objectives?\b)/i,
  },
  {
    key: "evidence",
    labelZh: "现状证据",
    labelEn: "Current Evidence",
    pattern: /^(?:现状证据|current\s+evidence\b|evidence\b)/i,
  },
  {
    key: "changes",
    labelZh: "改动清单",
    labelEn: "Changes",
    pattern: /^(?:改动清单|变更清单|change\s*list\b|changes\b|planned\s+changes\b)/i,
  },
  {
    key: "risks",
    labelZh: "风险",
    labelEn: "Risks",
    pattern: /^(?:风险评估|风险|risks?\b)/i,
  },
  {
    key: "verification",
    labelZh: "验证步骤",
    labelEn: "Verification Steps",
    pattern: /^(?:验证步骤|验证方案|验证|verification(?:\s+steps?)?\b)/i,
  },
  {
    key: "open_questions",
    labelZh: "待决问题",
    labelEn: "Open Questions",
    pattern: /^(?:待决问题|未决问题|open\s+questions?\b)/i,
  },
];

const ALLOWED_TRANSITIONS: Readonly<Record<PlanState, readonly PlanState[]>> = {
  off: ["planning"],
  planning: ["awaiting_approval", "off"],
  awaiting_approval: ["planning", "executing", "off"],
  executing: ["off"],
};

const READ_ONLY_ROLE_NAME_RE = /(?:scout|explore|research|review|inspect|audit|analyst)/i;

function sanitizeSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed) return "default";
  return trimmed.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function normalizeHeadingTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^\d+[.)、]\s*/, "")
    .replace(/[:：]\s*$/, "")
    .trim();
}

export function isValidPlanState(value: unknown): value is PlanState {
  return (
    value === "off" ||
    value === "planning" ||
    value === "awaiting_approval" ||
    value === "executing"
  );
}

/**
 * Validates that `plan.md` is non-empty and contains all 6 required sections
 * with non-empty body content.
 */
export function validatePlanStructure(
  content: string,
  isEn = false,
): PlanStructureValidationResult {
  const trimmed = content.trim();
  if (!trimmed) {
    return {
      valid: false,
      missingSections: REQUIRED_PLAN_SECTIONS.map((s) =>
        isEn ? s.labelEn : s.labelZh,
      ),
      emptySections: [],
    };
  }

  const lines = content.split(/\r?\n/);
  const sectionBodies = new Map<RequiredPlanSection["key"], string[]>();
  let currentKey: RequiredPlanSection["key"] | undefined;
  let inFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      if (currentKey) {
        sectionBodies.get(currentKey)?.push(line);
      }
      continue;
    }
    if (!inFence) {
      const heading = /^#{1,4}\s+(.+?)\s*#*$/.exec(line);
      if (heading?.[1]) {
        const title = normalizeHeadingTitle(heading[1]);
        const matched = REQUIRED_PLAN_SECTIONS.find((s) => s.pattern.test(title));
        if (matched) {
          currentKey = matched.key;
          if (!sectionBodies.has(matched.key)) {
            sectionBodies.set(matched.key, []);
          }
          continue;
        }
        // Any other top/second-level heading closes the current section
        if (/^#{1,2}\s+/.test(line)) {
          currentKey = undefined;
        }
      }
    }
    if (currentKey) {
      sectionBodies.get(currentKey)?.push(line);
    }
  }

  const missingSections: string[] = [];
  const emptySections: string[] = [];
  for (const sec of REQUIRED_PLAN_SECTIONS) {
    const label = isEn ? sec.labelEn : sec.labelZh;
    if (!sectionBodies.has(sec.key)) {
      missingSections.push(label);
      continue;
    }
    const body = (sectionBodies.get(sec.key) ?? [])
      .join("\n")
      .replace(/<!--[\s\S]*?-->/g, "")
      .trim();
    if (!body) {
      emptySections.push(label);
    }
  }

  return {
    valid: missingSections.length === 0 && emptySections.length === 0,
    missingSections,
    emptySections,
  };
}

/**
 * Parses checklist/bullet items from the "改动清单 / Changes" section of `plan.md`
 * to seed session `todo` items.
 */
export function extractPlanChangeItems(content: string): readonly string[] {
  const lines = content.split(/\r?\n/);
  let inChanges = false;
  let inFence = false;
  const items: string[] = [];
  const changesSection = REQUIRED_PLAN_SECTIONS.find((s) => s.key === "changes")!;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      const heading = /^#{1,4}\s+(.+?)\s*#*$/.exec(line);
      if (heading?.[1]) {
        const title = normalizeHeadingTitle(heading[1]);
        if (changesSection.pattern.test(title)) {
          inChanges = true;
          continue;
        }
        if (inChanges && /^#{1,3}\s+/.test(line)) {
          inChanges = false;
        }
      }
    }
    if (!inChanges || inFence) continue;
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line);
    if (bullet?.[1]) {
      const text = bullet[1].trim();
      if (text.length > 0) {
        items.push(text);
      }
    }
  }
  return items;
}

const PLAN_FILE_TOKEN_RE = /`([^`\s]+)`|(?:^|[\s(（:：,，])((?:[\w.-]+\/)*[\w-]+\.[A-Za-z][\w]{0,9})(?=$|[\s)）:：,，。;；#])/g;

/**
 * File paths named in the plan's change list (backticked tokens that look
 * like paths, or bare `dir/name.ext` tokens). Line suffixes (`:12`, `#L3`) are dropped.
 */
export function extractPlannedFiles(content: string): readonly string[] {
  const files = new Set<string>();
  for (const item of extractPlanChangeItems(content)) {
    for (const m of item.matchAll(PLAN_FILE_TOKEN_RE)) {
      const raw = (m[1] ?? m[2] ?? "").replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, "");
      if (!raw || /^[a-z]+:\/\//i.test(raw)) continue;
      if (!raw.includes("/") && !/\.[A-Za-z][\w]{0,9}$/.test(raw)) continue;
      files.add(raw.replace(/^\.\//, ""));
    }
  }
  return [...files];
}

function samePlanPath(written: string, planned: string): boolean {
  return written === planned || written.endsWith(`/${planned}`) || planned.endsWith(`/${written}`);
}

function minimumAutoPermission(current?: PermissionMode): PermissionMode {
  if (!current) return "auto";
  const curIdx = PERMISSION_MODE_ORDER.indexOf(current);
  const autoIdx = PERMISSION_MODE_ORDER.indexOf("auto");
  return curIdx >= autoIdx ? current : "auto";
}

interface SessionServiceLike {
  getSession(sessionId: string):
    | {
        readonly id: string;
        readonly cwd: string;
        readonly permissionMode: PermissionMode;
        readonly parentSessionId?: string;
        readonly status: string;
      }
    | undefined;
  setPermissionMode?(
    sessionId: string,
    mode: PermissionMode,
  ): Promise<unknown>;
  prompt?(
    sessionId: string,
    input: string | { readonly text: string },
    options?: {
      readonly source?: "user" | "system" | "automation";
    },
  ): Promise<unknown>;
  enqueuePrompt?(
    sessionId: string,
    input: { readonly text: string },
  ): { readonly queued: boolean; readonly turn?: Promise<void> };
  activitySince?(
    sessionId: string,
    since: number,
  ): Promise<{
    readonly prompted: boolean;
    readonly writtenPaths: readonly string[];
    readonly opaque: boolean;
  }>;
}

interface UnattendedServiceLike {
  isActiveForSession(sessionId: string): boolean;
  logEntry(input: {
    readonly kind: "decision" | "blocker" | "incident";
    readonly sessionId: string;
    readonly topic?: string;
    readonly choice?: string;
    readonly basis?: string;
    readonly summary?: string;
    readonly detail?: string;
  }): Promise<unknown>;
}

export class PlanModeService {
  private readonly kernel: Kernel;
  private readonly records = new Map<string, SessionPlanRecord>();
  private readonly unsubs: Unsubscribe[] = [];

  constructor(kernel: Kernel) {
    this.kernel = kernel;

    // Register core.plan-guard hook idempotently
    const existingHooks = kernel.contributions.getAll<{ readonly id?: string }>(
      HOOK_EXTENSION_POINT,
    );
    if (!existingHooks.some((h) => h?.id === PLAN_GUARD_HOOK_ID)) {
      kernel.contributions.add(
        HOOK_EXTENSION_POINT,
        this.createPlanGuardHook(),
        "core",
      );
    }

    this.subscribeEvents();
  }

  dispose(): void {
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
  }

  async hydrateFromStore(): Promise<void> {
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store) return;
    const savedItems: readonly (SessionPlanRecord | undefined)[] = store.kv.listEntries
      ? (await store.kv.listEntries<SessionPlanRecord>(PLAN_KV_PREFIX)).map(
          (e) => e.value,
        )
      : await Promise.all(
          (await store.kv.list(PLAN_KV_PREFIX)).map((key) =>
            store.kv.get<SessionPlanRecord>(key),
          ),
        );
    for (const saved of savedItems) {
      if (saved && typeof saved.sessionId === "string" && isValidPlanState(saved.state)) {
        this.records.set(saved.sessionId, {
          sessionId: saved.sessionId,
          state: saved.state,
          ...(saved.suggestion ? { suggestion: saved.suggestion } : {}),
          comments: Array.isArray(saved.comments) ? saved.comments : [],
          revisions: Array.isArray(saved.revisions) ? saved.revisions : [],
          ...(saved.approvedPermissionMode
            ? { approvedPermissionMode: saved.approvedPermissionMode }
            : {}),
          ...(typeof saved.approvedAt === "number"
            ? { approvedAt: saved.approvedAt }
            : {}),
          ...(typeof saved.executionError === "string"
            ? { executionError: saved.executionError }
            : {}),
          updatedAt:
            typeof saved.updatedAt === "number" ? saved.updatedAt : Date.now(),
        });
      }
    }
  }

  getPlanPath(sessionId: string): string {
    const miraHome = resolveMiraHomeDir();
    return path.join(miraHome, "sessions", sanitizeSessionId(sessionId), "plan.md");
  }

  getPlanDefault(cwd?: string): PlanDefaultMode {
    const layered = this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    if (layered && typeof layered.getEffectiveConfig === "function") {
      const resolved = layered.getEffectiveConfig(cwd);
      const val = resolved.plan?.default;
      if (val === "off" || val === "suggest" || val === "always") {
        return val;
      }
    }
    return "suggest";
  }

  getState(sessionId: string): PlanState {
    return this.records.get(sessionId)?.state ?? "off";
  }

  getRecord(sessionId: string): SessionPlanRecord | undefined {
    return this.records.get(sessionId);
  }

  getSuggestion(sessionId: string): PlanSuggestion | undefined {
    return this.records.get(sessionId)?.suggestion;
  }

  readPlanContent(sessionId: string): string {
    const filePath = this.getPlanPath(sessionId);
    try {
      if (fs.existsSync(filePath)) {
        return fs.readFileSync(filePath, "utf8");
      }
    } catch {
      // Ignore read errors and return empty string
    }
    return "";
  }

  show(sessionId: string): PlanSnapshot {
    const rec = this.getOrCreateRecord(sessionId);
    const planPath = this.getPlanPath(sessionId);
    const content = this.readPlanContent(sessionId);
    return {
      sessionId,
      state: rec.state,
      planPath,
      content,
      hasPlan: content.trim().length > 0,
      ...(rec.suggestion ? { suggestion: rec.suggestion } : {}),
      comments: rec.comments,
      revisions: rec.revisions,
      ...(rec.approvedPermissionMode
        ? { approvedPermissionMode: rec.approvedPermissionMode }
        : {}),
      ...(rec.approvedAt !== undefined ? { approvedAt: rec.approvedAt } : {}),
      ...(rec.executionError ? { executionError: rec.executionError } : {}),
      updatedAt: rec.updatedAt,
    };
  }

  /**
   * Transitions plan mode on/off (user explicit or config default).
   * - `enabled: true`: `off -> planning` (idempotent when already `planning`; throws on `awaiting_approval`/`executing`)
   * - `enabled: false`: `planning | awaiting_approval | executing -> off` (idempotent when already `off`)
   */
  async setEnabled(sessionId: string, enabled: boolean): Promise<PlanSnapshot> {
    const rec = this.getOrCreateRecord(sessionId);
    const target: PlanState = enabled ? "planning" : "off";

    if (rec.state === target) {
      // If clearing a pending suggestion when turning off, update record
      if (!enabled && rec.suggestion) {
        const cleared: SessionPlanRecord = {
          ...rec,
          suggestion: undefined,
          updatedAt: Date.now(),
        };
        await this.saveRecord(cleared);
      }
      return this.show(sessionId);
    }

    if (enabled && rec.state !== "off") {
      throw new AppError(
        "INVALID_PLAN_TRANSITION",
        -32021,
        `Cannot enable plan mode from state "${rec.state}" (expected "off")`,
        { sessionId, from: rec.state, to: "planning", allowed: ALLOWED_TRANSITIONS[rec.state] },
      );
    }
    this.assertTransition(sessionId, rec.state, target);

    const next: SessionPlanRecord = {
      ...rec,
      state: target,
      suggestion: undefined,
      executionError: undefined,
      updatedAt: Date.now(),
    };
    await this.saveRecord(next);
    return this.show(sessionId);
  }

  /**
   * Called by `enter_plan_mode` tool.
   * In normal mode, records a suggestion for the user to confirm.
   * In unattended mode, auto-accepts and logs to the unattended ledger.
   */
  async suggestEnter(
    sessionId: string,
    reason: string,
  ): Promise<{
    readonly accepted: boolean;
    readonly autoAccepted: boolean;
    readonly state: PlanState;
    readonly suggestion?: PlanSuggestion;
  }> {
    const rec = this.getOrCreateRecord(sessionId);
    const trimmedReason = reason.trim();
    if (rec.state !== "off") {
      throw new AppError(
        "INVALID_PLAN_TRANSITION",
        -32021,
        `Cannot suggest entering plan mode from state "${rec.state}"`,
        {
          sessionId,
          from: rec.state,
          to: "planning",
          allowed: ALLOWED_TRANSITIONS[rec.state],
        },
      );
    }

    const unattended = this.getUnattendedService();
    if (unattended?.isActiveForSession(sessionId)) {
      const next: SessionPlanRecord = {
        ...rec,
        state: "planning",
        suggestion: undefined,
        updatedAt: Date.now(),
      };
      await this.saveRecord(next);
      await unattended
        .logEntry({
          kind: "decision",
          sessionId,
          topic: "plan_mode_enter",
          choice: "planning",
          basis: trimmedReason || "Model suggested entering plan mode under unattended mode",
          summary: this.isEnglish()
            ? `Auto-accepted plan mode suggestion: ${trimmedReason || "complex task"}`
            : `无人值守自动接受计划模式建议：${trimmedReason || "复杂任务"}`,
        })
        .catch(() => {});
      return {
        accepted: true,
        autoAccepted: true,
        state: "planning",
      };
    }

    const suggestion: PlanSuggestion = {
      reason: trimmedReason,
      suggestedAt: Date.now(),
    };
    const next: SessionPlanRecord = {
      ...rec,
      suggestion,
      updatedAt: Date.now(),
    };
    await this.saveRecord(next);
    return {
      accepted: false,
      autoAccepted: false,
      state: "off",
      suggestion,
    };
  }

  /**
   * Dismisses a pending `enter_plan_mode` suggestion without entering planning.
   */
  async dismissSuggestion(sessionId: string): Promise<PlanSnapshot> {
    const rec = this.getOrCreateRecord(sessionId);
    if (rec.suggestion) {
      await this.saveRecord({
        ...rec,
        suggestion: undefined,
        updatedAt: Date.now(),
      });
    }
    return this.show(sessionId);
  }

  /**
   * Writes the session's sole `plan.md` file (called by `plan_write` tool).
   * Allowed in `planning` and `executing` states.
   */
  async writePlan(
    sessionId: string,
    content: string,
    summary?: string,
  ): Promise<{
    readonly planPath: string;
    readonly version: number;
    readonly validation: PlanStructureValidationResult;
  }> {
    const rec = this.getOrCreateRecord(sessionId);
    if (rec.state !== "planning" && rec.state !== "executing") {
      throw new AppError(
        "INVALID_PLAN_TRANSITION",
        -32021,
        `plan_write is only allowed in "planning" or "executing" state (current: "${rec.state}")`,
        {
          sessionId,
          state: rec.state,
          allowedStates: ["planning", "executing"],
        },
      );
    }

    const planPath = this.getPlanPath(sessionId);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, content, "utf8");

    const now = Date.now();
    const nextVersion =
      (rec.revisions.length > 0
        ? rec.revisions[rec.revisions.length - 1]!.version
        : 0) + 1;
    const revision: PlanRevision = {
      version: nextVersion,
      updatedAt: now,
      ...(summary?.trim() ? { summary: summary.trim() } : {}),
      content,
    };
    const nextRevisions = [...rec.revisions, revision].slice(-MAX_PLAN_REVISIONS);
    await this.saveRecord({
      ...rec,
      revisions: nextRevisions,
      updatedAt: now,
    });

    const validation = validatePlanStructure(content, this.isEnglish());
    return { planPath, version: nextVersion, validation };
  }

  /**
   * Called by `exit_plan_mode` tool.
   * Validates `plan.md` structure, seeds session todos from 改动清单,
   * and transitions `planning -> awaiting_approval` (or auto-approves under unattended mode).
   */
  async submitPlan(
    sessionId: string,
    summary?: string,
  ): Promise<{
    readonly state: PlanState;
    readonly autoApproved: boolean;
    readonly permissionMode?: PermissionMode;
    readonly todoCount: number;
    readonly planPath: string;
  }> {
    const rec = this.getOrCreateRecord(sessionId);
    this.assertTransition(sessionId, rec.state, "awaiting_approval");

    const planPath = this.getPlanPath(sessionId);
    const content = this.readPlanContent(sessionId);
    const isEn = this.isEnglish();
    const validation = validatePlanStructure(content, isEn);
    if (!validation.valid) {
      const parts: string[] = [];
      if (validation.missingSections.length > 0) {
        parts.push(
          isEn
            ? `Missing sections: ${validation.missingSections.join(", ")}`
            : `缺少必填段落：${validation.missingSections.join("、")}`,
        );
      }
      if (validation.emptySections.length > 0) {
        parts.push(
          isEn
            ? `Empty sections: ${validation.emptySections.join(", ")}`
            : `以下段落内容为空：${validation.emptySections.join("、")}`,
        );
      }
      throw new AppError(
        "INVALID_PLAN_STRUCTURE",
        -32022,
        parts.join("; "),
        {
          sessionId,
          planPath,
          missingSections: validation.missingSections,
          emptySections: validation.emptySections,
        },
      );
    }

    // Seed session todo items from 改动清单
    const todoCount = await this.seedTodosFromPlan(sessionId, content);

    const awaitingRec: SessionPlanRecord = {
      ...rec,
      state: "awaiting_approval",
      suggestion: undefined,
      updatedAt: Date.now(),
    };
    await this.saveRecord(awaitingRec);

    // Unattended auto-approval
    const unattended = this.getUnattendedService();
    if (
      unattended?.isActiveForSession(sessionId) &&
      this.isAutoApprovePlansEnabled(sessionId)
    ) {
      const sessions = this.getSessionService();
      const currentPerm = sessions?.getSession(sessionId)?.permissionMode;
      const targetPerm = minimumAutoPermission(currentPerm);
      await unattended
        .logEntry({
          kind: "decision",
          sessionId,
          topic: "plan_mode_approve",
          choice: targetPerm,
          basis: summary?.trim() || "Unattended mode auto-approved submitted plan",
          summary: isEn
            ? `Auto-approved plan under unattended mode (permission: ${targetPerm})`
            : `无人值守自动批准计划（执行权限：${targetPerm}）`,
        })
        .catch(() => {});

      await this.approve(sessionId, {
        permissionMode: targetPerm,
        autoStart: true,
      });
      return {
        state: "executing",
        autoApproved: true,
        permissionMode: targetPerm,
        todoCount,
        planPath,
      };
    }

    return {
      state: "awaiting_approval",
      autoApproved: false,
      todoCount,
      planPath,
    };
  }

  /**
   * Approves the plan (`awaiting_approval -> executing`), updates permission mode,
   * ensures todos exist, and triggers the execution turn.
   */
  async approve(
    sessionId: string,
    options?: {
      readonly permissionMode?: PermissionMode;
      readonly autoStart?: boolean;
    },
  ): Promise<PlanSnapshot> {
    const rec = this.getOrCreateRecord(sessionId);
    if (rec.state !== "awaiting_approval") {
      throw new AppError(
        "INVALID_PLAN_TRANSITION",
        -32021,
        `Cannot approve plan in state "${rec.state}" (expected "awaiting_approval")`,
        { sessionId, from: rec.state, to: "executing", allowed: ALLOWED_TRANSITIONS[rec.state] },
      );
    }

    const permissionMode: PermissionMode = options?.permissionMode ?? "auto";
    if (!PERMISSION_MODE_ORDER.includes(permissionMode)) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        `Invalid permission mode "${permissionMode}": expected review | default | auto | turbo`,
        { sessionId, permissionMode },
      );
    }

    const sessions = this.getSessionService();
    if (sessions?.setPermissionMode && sessions.getSession(sessionId)) {
      await sessions.setPermissionMode(sessionId, permissionMode);
    }

    // Ensure todos from 改动清单 exist if not already seeded
    const todos = this.kernel.services.tryGet<TodoManager>("todos");
    if (todos) {
      const existing = await todos.getTodos(sessionId);
      if (existing.length === 0) {
        const content = this.readPlanContent(sessionId);
        if (content.trim()) {
          await this.seedTodosFromPlan(sessionId, content);
        }
      }
    }

    const now = Date.now();
    const next: SessionPlanRecord = {
      ...rec,
      state: "executing",
      suggestion: undefined,
      approvedPermissionMode: permissionMode,
      approvedAt: now,
      executionError: undefined,
      updatedAt: now,
    };
    await this.saveRecord(next);

    if (options?.autoStart !== false) {
      this.startExecutionTurn(sessionId);
    }

    return this.show(sessionId);
  }

  /**
   * (re)starts the execution turn of an approved plan. Queues behind a
   * running turn instead of failing; a start failure is recorded on the plan so
   * the UI and CLI can show it and offer a retry.
   */
  async startExecution(sessionId: string): Promise<PlanSnapshot> {
    const rec = this.getOrCreateRecord(sessionId);
    if (rec.state !== "executing") {
      throw new AppError(
        "INVALID_PLAN_TRANSITION",
        -32021,
        `Cannot start plan execution in state "${rec.state}" (expected "executing")`,
        { sessionId, from: rec.state, to: "executing", allowed: ALLOWED_TRANSITIONS[rec.state] },
      );
    }
    if (rec.executionError) {
      await this.saveRecord({ ...rec, executionError: undefined, updatedAt: Date.now() });
    }
    this.startExecutionTurn(sessionId);
    return this.show(sessionId);
  }

  private startExecutionTurn(sessionId: string): void {
    const sessions = this.getSessionService();
    if (!sessions?.getSession(sessionId)) return;
    const text = this.isEnglish() ? "Execute according to the approved plan." : "按计划执行";
    let turn: Promise<unknown> | undefined;
    try {
      turn = sessions.enqueuePrompt
        ? sessions.enqueuePrompt(sessionId, { text }).turn
        : sessions.prompt?.(sessionId, text, { source: "system" });
    } catch (err: unknown) {
      void this.recordExecutionError(sessionId, err);
      return;
    }
    turn?.catch((err: unknown) => this.recordExecutionError(sessionId, err));
  }

  private async recordExecutionError(sessionId: string, err: unknown): Promise<void> {
    const rec = this.records.get(sessionId);
    if (!rec || rec.state !== "executing") return;
    const message = err instanceof Error ? err.message : String(err);
    await this.saveRecord({ ...rec, executionError: message, updatedAt: Date.now() });
  }

  /** Planned vs actual facts for the current (or last) approved plan. */
  async executionReport(sessionId: string): Promise<PlanExecutionReport> {
    const rec = this.getOrCreateRecord(sessionId);
    const plannedFiles = extractPlannedFiles(this.readPlanContent(sessionId));
    const todosSvc = this.kernel.services.tryGet<TodoManager>("todos");
    const items = todosSvc ? await todosSvc.getTodos(sessionId) : [];
    const todos = {
      done: items.filter((i) => i.status === "done" || i.status === "dropped").length,
      total: items.length,
    };
    const activity =
      rec.approvedAt !== undefined
        ? await this.getSessionService()?.activitySince?.(sessionId, rec.approvedAt)
        : undefined;
    const writtenFiles = activity?.writtenPaths ?? [];
    return {
      sessionId,
      state: rec.state,
      started: activity?.prompted ?? false,
      ...(rec.executionError ? { executionError: rec.executionError } : {}),
      todos,
      plannedFiles,
      writtenFiles,
      outOfPlanFiles: writtenFiles.filter((w) => !plannedFiles.some((p) => samePlanPath(w, p))),
      untouchedFiles: plannedFiles.filter((p) => !writtenFiles.some((w) => samePlanPath(w, p))),
      opaqueWrites: activity?.opaque ?? false,
    };
  }

  /**
   * Sends the plan back for revision (`awaiting_approval -> planning`) with user feedback
   * and any paragraph comments attached to the plan.
   */
  async revise(
    sessionId: string,
    feedback: string,
    options?: { readonly autoStart?: boolean },
  ): Promise<PlanSnapshot> {
    const rec = this.getOrCreateRecord(sessionId);
    if (rec.state !== "awaiting_approval") {
      throw new AppError(
        "INVALID_PLAN_TRANSITION",
        -32021,
        `Cannot revise plan in state "${rec.state}" (expected "awaiting_approval")`,
        { sessionId, from: rec.state, to: "planning", allowed: ALLOWED_TRANSITIONS[rec.state] },
      );
    }

    const trimmedFeedback = feedback.trim();
    const comments = rec.comments;
    if (!trimmedFeedback && comments.length === 0) {
      throw new AppError(
        "INVALID_PLAN_FEEDBACK",
        -32023,
        "Revision feedback or section comments are required",
        { sessionId },
      );
    }

    const next: SessionPlanRecord = {
      ...rec,
      state: "planning",
      comments: [],
      updatedAt: Date.now(),
    };
    await this.saveRecord(next);

    const sessions = this.getSessionService();
    if (options?.autoStart !== false && sessions?.prompt && sessions.getSession(sessionId)) {
      const isEn = this.isEnglish();
      const lines: string[] = [
        isEn
          ? "Please revise the plan based on the following feedback, update `plan.md` with `plan_write`, and submit again with `exit_plan_mode`:"
          : "请根据以下意见修改方案，用 `plan_write` 更新 `plan.md` 后再调用 `exit_plan_mode` 提交审批：",
      ];
      if (trimmedFeedback) {
        lines.push("", trimmedFeedback);
      }
      if (comments.length > 0) {
        lines.push(
          "",
          isEn ? "Section comments:" : "段落评论：",
          ...comments.map((c) => `- [${c.section}] ${c.text}`),
        );
      }
      void sessions
        .prompt(sessionId, lines.join("\n"), { source: "user" })
        .catch(() => {});
    }

    return this.show(sessionId);
  }

  /**
   * Rejects/abandons the plan (`awaiting_approval -> off`).
   */
  async reject(sessionId: string): Promise<PlanSnapshot> {
    const rec = this.getOrCreateRecord(sessionId);
    if (rec.state !== "awaiting_approval") {
      throw new AppError(
        "INVALID_PLAN_TRANSITION",
        -32021,
        `Cannot reject plan in state "${rec.state}" (expected "awaiting_approval")`,
        { sessionId, from: rec.state, to: "off", allowed: ALLOWED_TRANSITIONS[rec.state] },
      );
    }

    const next: SessionPlanRecord = {
      ...rec,
      state: "off",
      suggestion: undefined,
      comments: [],
      updatedAt: Date.now(),
    };
    await this.saveRecord(next);
    return this.show(sessionId);
  }

  /**
   * Adds a section comment on `plan.md` (included when user requests revision).
   */
  async addComment(
    sessionId: string,
    section: string,
    text: string,
  ): Promise<PlanSnapshot> {
    const sec = section.trim();
    const body = text.trim();
    if (!sec || !body) {
      throw new AppError(
        "INVALID_PLAN_COMMENT",
        -32024,
        "Section and comment text must be non-empty",
        { sessionId, section: sec },
      );
    }
    const rec = this.getOrCreateRecord(sessionId);
    const comment: PlanComment = {
      id: `pc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      section: sec,
      text: body,
      createdAt: Date.now(),
    };
    await this.saveRecord({
      ...rec,
      comments: [...rec.comments, comment],
      updatedAt: Date.now(),
    });
    return this.show(sessionId);
  }

  /**
   * Removes a section comment by id.
   */
  async removeComment(sessionId: string, commentId: string): Promise<PlanSnapshot> {
    const rec = this.getOrCreateRecord(sessionId);
    const filtered = rec.comments.filter((c) => c.id !== commentId);
    if (filtered.length !== rec.comments.length) {
      await this.saveRecord({
        ...rec,
        comments: filtered,
        updatedAt: Date.now(),
      });
    }
    return this.show(sessionId);
  }

  /**
   * Structured per-turn runtime context injected by `SessionService.buildTurnContext`.
   * Rebuilt on every turn so the approved plan survives context compaction automatically.
   */
  getTurnContext(sessionId: string): Readonly<Record<string, string | undefined>> {
    const state = this.getState(sessionId);
    if (state === "off") return {};

    if (state === "planning") {
      return {
        plan_mode: "planning",
        plan_rules:
          "You are in read-only Plan Mode. Investigate the codebase with read-only tools (or read-only research subagents), write a structured plan to `plan.md` via `plan_write` containing all 6 required sections (目标/Goal, 现状证据/Current Evidence with file:line, 改动清单/Changes, 风险/Risks, 验证步骤/Verification Steps, 待决问题/Open Questions), then call `exit_plan_mode` to submit for user approval. Do not modify workspace files.",
      };
    }

    if (state === "awaiting_approval") {
      return {
        plan_mode: "awaiting_approval",
        plan_rules:
          "Your plan is awaiting user approval. Do not modify workspace files until the user approves the plan.",
      };
    }

    // state === "executing"
    const content = this.readPlanContent(sessionId).trim();
    return {
      plan_mode: "executing",
      plan_execution_rules:
        "Follow the approved plan below. Before modifying any file outside the planned change list, update `plan.md` using `plan_write` first. Mark plan todos done as you complete each step, and reconcile your final turn report item-by-item against the plan todos.",
      ...(content ? { approved_plan: content } : {}),
    };
  }

  /**
   * Creates the `core.plan-guard` hook that blocks mutating bash commands,
   * workspace-write tools (defense in depth), and writable subagent spawns during planning.
   */
  createPlanGuardHook(): HookHandler {
    return {
      id: PLAN_GUARD_HOOK_ID,
      phase: "tool.before",
      failMode: "open",
      run: async (input: HookInvocation): Promise<HookVerdict> => {
        const sessionId = input.sessionId;
        if (!sessionId) return { allow: true };
        const sessions = this.getSessionService();
        const sess = sessions?.getSession(sessionId);
        // Subagents are not restricted by the parent's plan-guard hook
        if (sess?.parentSessionId) {
          return { allow: true };
        }
        const state = this.getState(sessionId);
        if (state !== "planning" && state !== "awaiting_approval") {
          return { allow: true };
        }

        const toolName = (input.toolName ?? "").toLowerCase();
        const isEn = this.isEnglish();
        const readOnlyReason = isEn
          ? "Plan mode is read-only. Write your proposal with `plan_write` and submit it with `exit_plan_mode` for approval."
          : "计划阶段只读，请写入方案后提交审批。";

        if (PLAN_MODE_STRIPPED_TOOLS.has(toolName)) {
          return { allow: false, reason: readOnlyReason };
        }

        if (toolName === "bash") {
          const cmd =
            typeof input.args?.command === "string"
              ? input.args.command
              : (input.command ?? "");
          const cwd = input.cwd ?? sess?.cwd ?? process.cwd();
          const verdict = checkLeadBashCommand(cmd, cwd, [], isEn);
          if (!verdict.allow) {
            return { allow: false, reason: readOnlyReason };
          }
          return { allow: true };
        }

        if (toolName === "task") {
          const requestedRoles = this.extractRequestedRoles(input.args);
          if (requestedRoles.length > 0) {
            const rolesSvc = this.kernel.services.tryGet<RoleRegistry>("roles");
            const discovered = rolesSvc ? await rolesSvc.discoverRoles() : [];
            const roleByName = new Map(
              discovered.map((r) => [r.name.toLowerCase(), r]),
            );
            for (const roleName of requestedRoles) {
              const lower = roleName.toLowerCase();
              const desc = roleByName.get(lower);
              const isReadOnlyRole = desc
                ? desc.readOnly === true || READ_ONLY_ROLE_NAME_RE.test(desc.name)
                : READ_ONLY_ROLE_NAME_RE.test(lower);
              if (!isReadOnlyRole) {
                return {
                  allow: false,
                  reason: isEn
                    ? `Plan mode only allows read-only research subagents (blocked writable role "${roleName}"). Write your proposal with \`plan_write\` and submit for approval first.`
                    : `计划阶段仅允许派发只读调研子代理（已拦截可写角色「${roleName}」）。请先用 \`plan_write\` 写入方案并提交审批。`,
                };
              }
            }
          }
          return { allow: true };
        }

        return { allow: true };
      },
    };
  }

  private extractRequestedRoles(
    args?: Readonly<Record<string, unknown>>,
  ): readonly string[] {
    if (!args) return [];
    const rawItems: unknown[] = Array.isArray(args.tasks) ? args.tasks : [args];
    const seen = new Set<string>();
    const roles: string[] = [];
    for (const item of rawItems) {
      if (!item || typeof item !== "object") continue;
      const role = resolveDispatchRole(item, args);
      if (role && !seen.has(role)) {
        seen.add(role);
        roles.push(role);
      }
    }
    return roles;
  }

  private subscribeEvents(): void {
    // Executing -> off when turn ends and all plan todos are completed
    this.unsubs.push(
      this.kernel.events.on<{
        readonly sessionId?: string;
        readonly event?: { readonly type?: string; readonly reason?: string };
      }>("session.event", (payload) => {
        const sessionId = payload?.sessionId;
        if (!sessionId) return;
        if (payload?.event?.type !== "turn.end") return;
        if (
          payload.event.reason === "aborted" ||
          payload.event.reason === "error"
        ) {
          return;
        }
        if (this.getState(sessionId) !== "executing") return;
        void this.checkExecutingCompletion(sessionId).catch(() => {});
      }),
    );
  }

  private async checkExecutingCompletion(sessionId: string): Promise<void> {
    if (this.getState(sessionId) !== "executing") return;
    const todos = this.kernel.services.tryGet<TodoManager>("todos");
    if (!todos) return;
    // No tracked items (改动清单 yielded none) means nothing left to wait for.
    const items = await todos.getTodos(sessionId);
    const allCompleted = items.every(
      (item) => item.status === "done" || item.status === "dropped",
    );
    if (allCompleted) {
      await this.setEnabled(sessionId, false);
    }
  }

  private async seedTodosFromPlan(
    sessionId: string,
    content: string,
  ): Promise<number> {
    const todos = this.kernel.services.tryGet<TodoManager>("todos");
    if (!todos) return 0;
    const changeItems = extractPlanChangeItems(content);
    if (changeItems.length === 0) return 0;
    const todoInput = changeItems.map((text, idx) => ({
      text,
      phase: "plan",
      status: (idx === 0 ? "active" : "pending") as "active" | "pending",
    }));
    const saved = await todos.replaceTodos(sessionId, todoInput);
    return saved.length;
  }

  private assertTransition(
    sessionId: string,
    from: PlanState,
    to: PlanState,
  ): void {
    const allowed = ALLOWED_TRANSITIONS[from];
    if (!allowed.includes(to)) {
      throw new AppError(
        "INVALID_PLAN_TRANSITION",
        -32021,
        `Invalid plan state transition for session "${sessionId}": "${from}" -> "${to}"`,
        { sessionId, from, to, allowed },
      );
    }
  }

  private getOrCreateRecord(sessionId: string): SessionPlanRecord {
    const existing = this.records.get(sessionId);
    if (existing) return existing;
    return {
      sessionId,
      state: "off",
      comments: [],
      revisions: [],
      updatedAt: Date.now(),
    };
  }

  private async saveRecord(record: SessionPlanRecord): Promise<void> {
    this.records.set(record.sessionId, record);
    const store = this.kernel.services.tryGet<Store>("store");
    if (store) {
      await store.kv.set(`${PLAN_KV_PREFIX}${record.sessionId}`, record);
    }
    const planPath = this.getPlanPath(record.sessionId);
    const hasPlan = this.readPlanContent(record.sessionId).trim().length > 0;
    this.kernel.events.emit(SESSION_PLAN_UPDATED_TOPIC, {
      sessionId: record.sessionId,
      state: record.state,
      planPath,
      hasPlan,
      ...(record.suggestion ? { suggestion: record.suggestion } : {}),
      commentsCount: record.comments.length,
      revisionsCount: record.revisions.length,
      ...(record.approvedPermissionMode
        ? { approvedPermissionMode: record.approvedPermissionMode }
        : {}),
      ...(record.executionError ? { executionError: record.executionError } : {}),
      updatedAt: record.updatedAt,
    } satisfies SessionPlanUpdatedPayload);
  }

  private isAutoApprovePlansEnabled(_sessionId: string): boolean {
    return true;
  }

  private getSessionService(): SessionServiceLike | undefined {
    return this.kernel.services.tryGet<SessionServiceLike>("sessions");
  }

  private getUnattendedService(): UnattendedServiceLike | undefined {
    return this.kernel.services.tryGet<UnattendedServiceLike>("unattended");
  }

  private isEnglish(): boolean {
    const store = this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    return isEnglishUiLanguage(store?.read().language);
  }
}
