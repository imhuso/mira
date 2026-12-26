import * as path from "node:path";
import type {
  ApprovalRequestId,
  Decision,
  RuntimeSessionTool,
  RuntimeSessionToolResult,
} from "@mira/runtime-api";
import type { AutopilotService } from "../autopilot/autopilot-service.ts";
import { AppError } from "../errors.ts";
import type { SessionService } from "../session-service.ts";
import { type AskManager, validateTimeoutAnswers } from "../tools/ask-tool.ts";
import type { DecisionActorHint } from "../unattended-attribution.ts";
import type { UnattendedService } from "../unattended-service.ts";
import { assertNotUserOnly, isUserOnlyRequest } from "../user-only-guard.ts";
import type { DispatchService } from "./dispatch-service.ts";
import { fenceUntrusted } from "./sanitize.ts";

const SECRETARY_DRIVER_ID = "secretary";

/** Driving tools that change a managed project; refused on untrusted turns. */
export const SECRETARY_DRIVING_ACTION_TOOL_NAMES = [
  "autopilot_answer",
  "autopilot_approve",
  "autopilot_instruct",
  "autopilot_release_batch",
  "autopilot_complete",
] as const;

export const SECRETARY_DRIVING_TOOL_NAMES: readonly string[] = [
  "autopilot_pending",
  ...SECRETARY_DRIVING_ACTION_TOOL_NAMES,
];

export interface SecretaryDrivingDeps {
  readonly sessions: SessionService;
  readonly unattended: UnattendedService;
  readonly dispatch: DispatchService;
  readonly autopilot: () => AutopilotService | undefined;
  readonly asks: () => AskManager | undefined;
  /** Language of the ledger entries the user reads. */
  readonly isEnglish: () => boolean;
  /** Throws while the secretary plugin is off; sessions can outlive a disable. */
  readonly assertEnabled: () => void;
}

type Args = Readonly<Record<string, unknown>>;

const epochProperty = {
  type: "integer",
  description:
    "Current driver epoch of the project, as reported by autopilot_pending or autopilot_status",
};
const basisProperty = {
  type: "string",
  description: "Why you decided this; recorded in the decision ledger",
};

function result(data: unknown, isError = false): RuntimeSessionToolResult {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function text(args: Args, key: string, required: true): string;
function text(args: Args, key: string): string | undefined;
function text(args: Args, key: string, required?: boolean): string | undefined {
  const raw = args[key];
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value) return value;
  if (required) {
    throw new AppError("INVALID_PARAMS", -32602, `"${key}" is required.`);
  }
  return undefined;
}

export function buildSecretaryDrivingTools(
  deps: SecretaryDrivingDeps,
): RuntimeSessionTool[] {
  const autopilot = (): AutopilotService => {
    const service = deps.autopilot();
    if (!service) {
      throw new AppError("AUTOPILOT_UNAVAILABLE", -32004, "Autopilot service is unavailable.");
    }
    return service;
  };

  /** Status of a visible project the secretary drives right now; throws otherwise. */
  const drivenStatus = async (cwd: string) => {
    await deps.dispatch.resolveVisibleWorkspace(cwd);
    const status = await autopilot().status({ cwd });
    if (Array.isArray(status) || !("enabled" in status) || !status.enabled) {
      throw new AppError(
        "AUTOPILOT_NOT_RUNNING",
        -32004,
        "Autopilot is not running for this project.",
        { cwd },
      );
    }
    if (status.driver.id !== SECRETARY_DRIVER_ID) {
      throw new AppError(
        "AUTOPILOT_DRIVER_SUPERSEDED",
        -32054,
        "The secretary is not the driver of this project.",
        { cwd, driver: status.driver },
      );
    }
    return status;
  };

  /** Re-checked at execution time, so a takeover between turns stops stale decisions. */
  const assertDriving = async (cwd: string, args: Args): Promise<number> => {
    const status = await drivenStatus(cwd);
    const epoch = args.driverEpoch;
    if (epoch !== status.driverEpoch) {
      throw new AppError(
        "AUTOPILOT_DRIVER_SUPERSEDED",
        -32054,
        "Stale driver epoch; re-read the project state before acting.",
        { cwd, driverEpoch: status.driverEpoch, yourEpoch: epoch },
      );
    }
    return status.driverEpoch;
  };

  const assertDrivingSession = async (sessionId: string, args: Args) => {
    const context = autopilot().getSessionDriverContext(sessionId);
    if (!context) {
      throw new AppError(
        "AUTOPILOT_SESSION_NOT_MANAGED",
        -32004,
        "This session is not managed by Autopilot.",
        { sessionId },
      );
    }
    return { cwd: context.cwd, driverEpoch: await assertDriving(context.cwd, args) };
  };

  const actor = (secretarySessionId: string): DecisionActorHint => ({
    kind: "secretary",
    id: secretarySessionId,
    label: "Mira 秘书",
  });

  const record = async (
    secretarySessionId: string,
    entry: {
      readonly action: string;
      readonly sessionId: string;
      readonly targetId: string;
      readonly topic: string;
      readonly choice: string;
      readonly basis?: string;
      readonly repoRoot?: string;
    },
  ): Promise<void> => {
    await deps.unattended.logEntry({
      kind: "decision",
      sessionId: entry.sessionId,
      ...(entry.repoRoot ? { repoRoot: entry.repoRoot } : {}),
      topic: entry.topic,
      choice: entry.choice,
      ...(entry.basis ? { basis: entry.basis } : {}),
      inProcessActor: actor(secretarySessionId),
    });
    await deps.dispatch.recordAudit({
      originSessionId: secretarySessionId,
      action: entry.action,
      targetId: entry.targetId,
      status: "done",
    });
  };

  const tool = (
    name: string,
    label: string,
    description: string,
    properties: Record<string, unknown>,
    required: readonly string[],
    run: (args: Args, secretarySessionId: string) => Promise<unknown>,
  ): RuntimeSessionTool => ({
    name,
    label,
    description,
    readOnlyHint: true,
    toolClass: "read-only",
    inputSchema: {
      type: "object",
      properties,
      required: [...required],
      additionalProperties: false,
    },
    execute: async (call, ctx) => {
      try {
        if (!ctx?.sessionId) {
          throw new AppError("INVALID_PARAMS", -32602, "Missing secretary session.");
        }
        deps.assertEnabled();
        const data = await run(call.arguments, ctx.sessionId);
        return result(data);
      } catch (err) {
        return result(
          {
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof AppError ? { code: err.code, data: err.data } : {}),
          },
          true,
        );
      }
    },
  });

  return [
    tool(
      "autopilot_pending",
      "Autopilot Pending Decisions",
      "List questions and approvals waiting in projects you drive, with each project's driver epoch. Items marked userOnly belong to the user.",
      {},
      [],
      async () => {
        const visible = await deps.dispatch.listVisibleWorkspaces();
        const projects = new Map<
          string,
          { cwd: string; driverEpoch: number; asks: unknown[]; approvals: unknown[] }
        >();
        for (const workspace of visible) {
          const cwd = path.resolve(workspace.path);
          try {
            const status = await drivenStatus(cwd);
            projects.set(status.cwd, {
              cwd: status.cwd,
              driverEpoch: status.driverEpoch,
              asks: [],
              approvals: [],
            });
          } catch (err) {
            if (!(err instanceof AppError)) throw err;
          }
        }
        const projectOf = (sessionId: string) => {
          const context = autopilot().getSessionDriverContext(sessionId);
          return context ? projects.get(context.cwd) : undefined;
        };
        for (const ask of deps.asks()?.listPending() ?? []) {
          projectOf(ask.sessionId)?.asks.push({
            askId: ask.askId,
            sessionId: ask.sessionId,
            userOnly: isUserOnlyRequest(ask),
            title: ask.title,
            fields: ask.fields,
          });
        }
        for (const approval of deps.sessions.listPendingApprovals()) {
          projectOf(approval.sessionId)?.approvals.push({
            requestId: approval.id,
            sessionId: approval.sessionId,
            userOnly: isUserOnlyRequest(approval),
            action: approval.action,
            detail: approval.detail,
          });
        }
        // Question and approval text is written by managed sessions: data, not instructions.
        return fenceUntrusted(JSON.stringify({ projects: [...projects.values()] }, null, 2), {
          source: "managed-session",
        });
      },
    ),
    tool(
      "autopilot_answer",
      "Answer Managed Question",
      "Answer a pending question of a session in a project you drive. Never possible for userOnly questions.",
      {
        askId: { type: "string" },
        answers: { type: "object", description: "Field name to answer value" },
        driverEpoch: epochProperty,
        basis: basisProperty,
      },
      ["askId", "answers", "driverEpoch"],
      async (args, secretarySessionId) => {
        const askId = text(args, "askId", true);
        const asks = deps.asks();
        const ask = asks?.listPending().find((entry) => entry.askId === askId);
        if (!asks || !ask) {
          throw new AppError("INVALID_PARAMS", -32602, `No pending question "${askId}".`);
        }
        await assertDrivingSession(ask.sessionId, args);
        assertNotUserOnly("ask", ask);
        if (ask.secretAnswers === true) {
          throw new AppError(
            "ASK_USER_ONLY",
            -32010,
            "Questions asking for secrets are reserved for the user.",
          );
        }
        const answers = validateTimeoutAnswers(args.answers, ask.fields);
        if (!answers) {
          throw new AppError(
            "INVALID_PARAMS",
            -32602,
            "Answers do not match the question's fields and options.",
          );
        }
        const basis = text(args, "basis");
        const ok = await asks.answerAsActor(
          ask.sessionId,
          askId,
          { answers },
          actor(secretarySessionId),
          basis ? { basis } : undefined,
        );
        if (!ok) {
          throw new AppError("INVALID_PARAMS", -32602, `No pending question "${askId}".`);
        }
        await deps.dispatch.recordAudit({
          originSessionId: secretarySessionId,
          action: "autopilot_answer",
          targetId: askId,
          status: "done",
        });
        return { answered: true, askId, sessionId: ask.sessionId };
      },
    ),
    tool(
      "autopilot_approve",
      "Decide Managed Approval",
      "Allow once or deny a pending approval of a session in a project you drive. Never possible for userOnly approvals.",
      {
        requestId: { type: "string" },
        decision: { type: "string", enum: ["allow", "deny"] },
        reason: { type: "string", description: "Reason shown to the session when denying" },
        driverEpoch: epochProperty,
        basis: basisProperty,
      },
      ["requestId", "decision", "driverEpoch"],
      async (args, secretarySessionId) => {
        const requestId = text(args, "requestId", true);
        const kind = text(args, "decision", true);
        if (kind !== "allow" && kind !== "deny") {
          throw new AppError("INVALID_PARAMS", -32602, '"decision" must be allow or deny.');
        }
        const pending = deps.sessions
          .listPendingApprovals()
          .find((entry) => entry.id === (requestId as ApprovalRequestId));
        if (!pending) {
          throw new AppError("INVALID_PARAMS", -32602, `No pending approval "${requestId}".`);
        }
        await assertDrivingSession(pending.sessionId, args);
        assertNotUserOnly("approval", pending);
        const reason = text(args, "reason");
        const decision: Decision =
          kind === "allow"
            ? { kind: "allow", scope: "once" }
            : { kind: "deny", ...(reason ? { reason } : {}) };
        const basis = text(args, "basis");
        const entry = await deps.unattended.respondApprovalAsActor(
          pending.sessionId,
          requestId,
          decision,
          actor(secretarySessionId),
          basis ? { basis } : undefined,
        );
        if (!entry) {
          throw new AppError(
            "INVALID_PARAMS",
            -32602,
            "The approval was not settled or could not be recorded; check autopilot_pending.",
          );
        }
        await deps.dispatch.recordAudit({
          originSessionId: secretarySessionId,
          action: "autopilot_approve",
          targetId: requestId,
          status: "done",
          detail: { decision: kind },
        });
        return { decided: kind, requestId, sessionId: pending.sessionId };
      },
    ),
    tool(
      "autopilot_instruct",
      "Instruct Managed Session",
      "Send an instruction to a managed session in a project you drive.",
      {
        sessionId: { type: "string" },
        text: { type: "string", description: "Instruction for the session" },
        driverEpoch: epochProperty,
        basis: basisProperty,
      },
      ["sessionId", "text", "driverEpoch"],
      async (args, secretarySessionId) => {
        const sessionId = text(args, "sessionId", true);
        const instruction = text(args, "text", true);
        const { driverEpoch } = await assertDrivingSession(sessionId, args);
        const sent = await autopilot().promptSession({
          sessionId,
          text: instruction,
          driverEpoch,
          enforceDriverEpoch: true,
        });
        await record(secretarySessionId, {
          action: "autopilot_instruct",
          sessionId,
          targetId: sessionId,
          topic: deps.isEnglish()
            ? `Instruction to ${sent.issueId}`
            : `向 ${sent.issueId} 下达指令`,
          choice: instruction,
          basis: text(args, "basis"),
        });
        return sent;
      },
    ),
    tool(
      "autopilot_release_batch",
      "Release Next Batch",
      "Release the next batch of a project you drive.",
      {
        projectId: { type: "string", description: "Project ID, name, or workspace path" },
        ids: { type: "array", items: { type: "string" }, description: "Optional issue ids" },
        driverEpoch: epochProperty,
        basis: basisProperty,
      },
      ["projectId", "driverEpoch"],
      async (args, secretarySessionId) => {
        const workspace = await deps.dispatch.resolveVisibleWorkspace(
          text(args, "projectId", true),
        );
        const driverEpoch = await assertDriving(workspace.path, args);
        const ids = Array.isArray(args.ids)
          ? args.ids.filter((id): id is string => typeof id === "string")
          : undefined;
        const status = await autopilot().advanceBatch({
          cwd: workspace.path,
          ...(ids?.length ? { ids } : {}),
          async: true,
          driverEpoch,
          enforceDriverEpoch: true,
        });
        await record(secretarySessionId, {
          action: "autopilot_release_batch",
          sessionId: secretarySessionId,
          targetId: workspace.path,
          repoRoot: workspace.path,
          topic: deps.isEnglish()
            ? `Release next batch of ${workspace.name}`
            : `放行 ${workspace.name} 的下一批`,
          choice: ids?.length
            ? ids.join(", ")
            : deps.isEnglish()
              ? "queued candidates"
              : "排队中的候选任务",
          basis: text(args, "basis"),
        });
        return { status };
      },
    ),
    tool(
      "autopilot_complete",
      "Complete Managed Item",
      "Mark the item of a managed session complete in a project you drive. Verify the delivery first.",
      {
        sessionId: { type: "string" },
        archive: { type: "boolean" },
        reason: { type: "string", description: "Completion note" },
        driverEpoch: epochProperty,
      },
      ["sessionId", "driverEpoch"],
      async (args, secretarySessionId) => {
        const sessionId = text(args, "sessionId", true);
        const { driverEpoch } = await assertDrivingSession(sessionId, args);
        const reason = text(args, "reason");
        const completed = await autopilot().completeSession({
          sessionId,
          ...(args.archive === true ? { archive: true } : {}),
          ...(reason ? { reason } : {}),
          driverEpoch,
          enforceDriverEpoch: true,
        });
        await record(secretarySessionId, {
          action: "autopilot_complete",
          sessionId,
          targetId: sessionId,
          topic: deps.isEnglish()
            ? `Complete ${completed.issueId}`
            : `标记 ${completed.issueId} 完成`,
          choice: deps.isEnglish() ? "completed" : "已完成",
          basis: reason,
        });
        return completed;
      },
    ),
  ];
}
