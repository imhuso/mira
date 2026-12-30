import * as path from "node:path";
import type {
  FlowOccurrence,
  FlowScope,
  FlowTriggerContribution,
} from "@mira/flow-api";

export const SESSION_FINISHED_TRIGGER_ID = "session.finished";
const SESSION_OUTCOME_CHANGED_TOPIC = "session.outcome.changed";

const SUCCESS_STATES = new Set(["done", "can_close"]);

export interface SessionOutcomeLike {
  readonly state: string;
  readonly summary?: string;
  readonly source?: string;
  readonly updatedAt: number;
}

export interface SessionSummaryLike {
  readonly id: string;
  readonly cwd: string;
  readonly projectCwd?: string;
  readonly parentSessionId?: string;
  readonly title?: string;
  readonly outcome?: SessionOutcomeLike;
}

export interface SessionTriggerApp {
  readonly sessions: {
    list(options?: { readonly includeArchived?: boolean }): readonly SessionSummaryLike[];
    get(sessionId: string): SessionSummaryLike | undefined;
  };
  readonly events: {
    on<T = unknown>(topic: string, handler: (payload: T) => void): () => void;
  };
}

interface SessionOutcomeEventPayload {
  readonly sessionId?: string;
  readonly outcome?: SessionOutcomeLike | null;
  readonly restored?: boolean;
}

function cwdMatches(scope: FlowScope, session: SessionSummaryLike | undefined): boolean {
  if (!scope.cwd) return true;
  if (!session) return false;
  const target = path.resolve(scope.cwd);
  if (path.resolve(session.cwd) === target) return true;
  if (session.projectCwd && path.resolve(session.projectCwd) === target) return true;
  return false;
}

function explicitSessionParam(params: Record<string, unknown>): string | undefined {
  const target = params.session;
  return typeof target === "string" && target.trim() ? target.trim() : undefined;
}

function sessionFilterMatches(
  params: Record<string, unknown>,
  session: SessionSummaryLike | undefined,
  sessionId: string,
): boolean {
  const explicit = explicitSessionParam(params);
  if (explicit) {
    return sessionId === explicit;
  }
  // Ignore child sessions unless the rule explicitly names that session.
  if (session?.parentSessionId) {
    return false;
  }
  return true;
}

function toOccurrence(
  sessionId: string,
  outcome: SessionOutcomeLike,
  session: SessionSummaryLike | undefined,
): FlowOccurrence {
  return {
    key: `${SESSION_FINISHED_TRIGGER_ID}:${sessionId}:${outcome.updatedAt}`,
    at: outcome.updatedAt,
    ...(outcome.summary ? { summary: outcome.summary } : {}),
    data: {
      sessionId,
      state: outcome.state,
      ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
      ...(session?.cwd !== undefined ? { cwd: session.cwd } : {}),
      ...(session?.title !== undefined ? { title: session.title } : {}),
      updatedAt: outcome.updatedAt,
    },
    refs: [sessionId],
  };
}

/**
 * Contributes the `session.finished` trigger through the public `flow.trigger`
 * extension point. Only genuine successful finishes (`done` or `can_close`)
 * emit occurrences; restored announcements and waiting states are ignored.
 */
export function createSessionFinishedTrigger(
  app: SessionTriggerApp,
): FlowTriggerContribution {
  return {
    id: SESSION_FINISHED_TRIGGER_ID,
    title: "Session finished",
    description:
      "Fires when a session finishes successfully (outcome done or can_close).",
    paramsSchema: {
      type: "object",
      properties: {
        session: {
          type: "string",
          description: "Optional session id to watch",
        },
      },
      additionalProperties: false,
    },
    dataSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        state: { type: "string", enum: ["done", "can_close"] },
        summary: { type: "string" },
        cwd: { type: "string" },
        title: { type: "string" },
        updatedAt: { type: "number" },
      },
    },
    subscribe({ scope, params, emit }) {
      return app.events.on<SessionOutcomeEventPayload>(
        SESSION_OUTCOME_CHANGED_TOPIC,
        (payload) => {
          if (!payload || payload.restored === true) return;
          const { sessionId, outcome } = payload;
          if (!sessionId || !outcome) return;
          if (!SUCCESS_STATES.has(outcome.state)) return;
          const session = app.sessions.get(sessionId);
          if (!sessionFilterMatches(params, session, sessionId)) return;
          if (!cwdMatches(scope, session)) return;
          emit(toOccurrence(sessionId, outcome, session));
        },
      );
    },
    async scan({ scope, params, since, signal }) {
      if (signal.aborted) return [];
      const sessions = app.sessions.list({ includeArchived: true });
      const out: FlowOccurrence[] = [];
      for (const session of sessions) {
        if (signal.aborted) break;
        const outcome = session.outcome;
        if (!outcome) continue;
        if (!SUCCESS_STATES.has(outcome.state)) continue;
        if (outcome.updatedAt < since) continue;
        if (!sessionFilterMatches(params, session, session.id)) continue;
        if (!cwdMatches(scope, session)) continue;
        out.push(toOccurrence(session.id, outcome, session));
      }
      return out;
    },
  };
}
