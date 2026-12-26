import * as crypto from "node:crypto";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { SessionOutcome } from "@mira/ui-api";
import {
  SESSION_EVENT_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
} from "./session/session-helpers.ts";

/** Minimal shapes of the session topics the guard listens to (kept local to avoid a session-service cycle). */
interface GuardToolEventPayload {
  readonly sessionId?: string;
  // Other event types are delivered too; the guard only reacts to these two.
  readonly event?:
    | { readonly type: "tool.start"; readonly id: string; readonly name: string; readonly input?: unknown }
    | { readonly type: "tool.end"; readonly id: string; readonly output?: unknown; readonly error?: string };
}
interface GuardUserPromptPayload {
  readonly sessionId?: string;
  readonly source?: string;
}
interface GuardSessionSummary {
  readonly id: string;
  readonly status: string;
  readonly archived?: boolean;
  readonly interrupted?: unknown;
}

/**
 * Core circuit breaker for system-initiated auto-continue turns.
 * Every caller that wakes a session on its own (unattended resume, secretary goal
 * continue, reminders, restart resume) asks `check()` first and sends nothing when denied.
 */
export const AUTO_CONTINUE_GUARD_SERVICE = "autoContinueGuard";

/** Bookkeeping-only tools: a system turn calling nothing else made no progress. */
export const REGISTRATION_TOOLS: ReadonlySet<string> = new Set([
  "report_outcome",
  "unattended_log",
  "retain",
]);

/** Tools whose repetition is legitimate waiting, exempt from the cross-turn loop guard. */
export const LOOP_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["wait", "sleep"]);

export const TOOL_LOOP_THRESHOLD = 5;
export const DEFAULT_BACKOFF_MS: readonly number[] = [0, 30_000, 120_000];

export type AutoContinueKind =
  | "unattended-resume"
  | "goal-continue"
  | "reminder"
  | "restart-resume";

/** Kinds that resume interrupted/explicitly scheduled work: a terminal outcome does not suppress them. */
const TERMINAL_EXEMPT_KINDS: ReadonlySet<AutoContinueKind> = new Set(["reminder", "restart-resume"]);

const TERMINAL_STATES: ReadonlySet<string> = new Set(["blocked", "needs_user", "done", "can_close"]);

export type AutoContinueRule = "terminal-outcome" | "fingerprint-repeat" | "registration-only" | "tool-loop";

export type AutoContinueDecision =
  | { readonly allow: true; readonly delayMs: number; readonly correction?: string }
  | {
      readonly allow: false;
      readonly rule: AutoContinueRule | "tripped";
      /** True when this check just tripped the breaker (callers log the incident once). */
      readonly tripped: boolean;
      readonly reason: string;
    };

export interface AutoContinueTrip {
  readonly sessionId: string;
  readonly kind: AutoContinueKind;
  readonly rule: AutoContinueRule;
  readonly reason: string;
}

/** Opaque timer handle returned by the injected scheduler. */
export type GuardTimer = NodeJS.Timeout | number;

interface ToolRecord {
  name: string;
  input: unknown;
  output?: unknown;
  error?: string;
}

interface SessionGuardState {
  turnStartedAt: number;
  tools: Map<string, ToolRecord>;
  /** The turn now running was started by an allowed system continuation. */
  systemTurn: boolean;
  lastSystemFingerprint?: string;
  continues: number;
  loopSignature?: string;
  loopCount: number;
  corrected: boolean;
  tripped?: AutoContinueTrip;
  timer?: GuardTimer;
}

export interface AutoContinueGuardOptions {
  readonly now?: () => number;
  readonly backoffMs?: readonly number[];
  readonly setTimer?: (fn: () => void, ms: number) => GuardTimer;
  readonly clearTimer?: (t: GuardTimer) => void;
}

function hash(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
}

/** Stable JSON: object keys sorted so argument order does not change the signature. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) out[k] = stable((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

export class AutoContinueGuard {
  private readonly states = new Map<string, SessionGuardState>();
  private readonly tripListeners = new Set<(trip: AutoContinueTrip) => void>();
  private readonly now: () => number;
  private readonly backoff: readonly number[];
  private readonly setTimer: NonNullable<AutoContinueGuardOptions["setTimer"]>;
  private readonly clearTimer: NonNullable<AutoContinueGuardOptions["clearTimer"]>;

  constructor(options?: AutoContinueGuardOptions) {
    this.now = options?.now ?? Date.now;
    this.backoff = options?.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.setTimer = options?.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options?.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  }

  private state(sessionId: string): SessionGuardState {
    let s = this.states.get(sessionId);
    if (!s) {
      s = { turnStartedAt: this.now(), tools: new Map(), systemTurn: false, continues: 0, loopCount: 0, corrected: false };
      this.states.set(sessionId, s);
    }
    return s;
  }

  onTrip(listener: (trip: AutoContinueTrip) => void): Unsubscribe {
    this.tripListeners.add(listener);
    return () => this.tripListeners.delete(listener);
  }

  turnStarted(sessionId: string): void {
    const s = this.state(sessionId);
    s.turnStartedAt = this.now();
    s.tools = new Map();
  }

  toolStarted(sessionId: string, id: string, name: string, input: unknown): void {
    this.state(sessionId).tools.set(id, { name, input });
  }

  toolEnded(sessionId: string, id: string, output: unknown, error?: string): void {
    const rec = this.states.get(sessionId)?.tools.get(id);
    if (!rec) return;
    rec.output = output;
    if (error) rec.error = error;
  }

  /**
   * Turn finished: updates the cross-turn tool-loop counter (rule 3). Applies to every
   * session, main or member, whether or not anything continues it.
   */
  turnEnded(sessionId: string): void {
    const s = this.states.get(sessionId);
    if (!s) return;
    const calls = [...s.tools.values()].filter((t) => !LOOP_EXEMPT_TOOLS.has(t.name));
    if (calls.length === 0) {
      s.loopSignature = undefined;
      s.loopCount = 0;
      return;
    }
    const sig = hash(calls.map((t) => [t.name, stable(t.input)]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    if (sig === s.loopSignature) {
      s.loopCount += 1;
    } else {
      s.loopSignature = sig;
      s.loopCount = 1;
      s.corrected = false;
    }
  }

  isTripped(sessionId: string): boolean {
    return this.states.get(sessionId)?.tripped !== undefined;
  }

  /**
   * Decides whether a system continuation may follow the turn that just ended.
   * Denials of rules 2/3 trip the breaker; only `reset()` (human input, resolve, abort, archive) clears it.
   */
  check(sessionId: string, kind: AutoContinueKind, outcome?: SessionOutcome): AutoContinueDecision {
    const s = this.state(sessionId);
    if (s.tripped) {
      return { allow: false, rule: "tripped", tripped: false, reason: s.tripped.reason };
    }
    if (
      !TERMINAL_EXEMPT_KINDS.has(kind) &&
      outcome &&
      TERMINAL_STATES.has(outcome.state) &&
      (outcome.updatedAt ?? 0) >= s.turnStartedAt
    ) {
      return {
        allow: false,
        rule: "terminal-outcome",
        tripped: false,
        reason: `本回合已报告终态 ${outcome.state}，不再自动续跑`,
      };
    }

    const tools = [...s.tools.values()];
    if (s.systemTurn && tools.length > 0) {
      if (tools.every((t) => REGISTRATION_TOOLS.has(t.name))) {
        return this.trip(s, sessionId, kind, "registration-only", "系统续跑回合只调用了登记类工具，判定空转");
      }
      const fp = hash(tools.map((t) => [t.name, stable(t.input), t.output ?? null, t.error ?? null]));
      if (fp === s.lastSystemFingerprint) {
        return this.trip(s, sessionId, kind, "fingerprint-repeat", "系统续跑回合工具调用与结果与上一回合完全相同，判定空转");
      }
      s.lastSystemFingerprint = fp;
    }

    let correction: string | undefined;
    if (s.loopCount >= TOOL_LOOP_THRESHOLD) {
      if (s.corrected) {
        return this.trip(s, sessionId, kind, "tool-loop", `同一工具调用连续 ${s.loopCount} 回合重复，纠正后仍再犯`);
      }
      s.corrected = true;
      correction = `<system-interrupt reason="tool_call_loop_detected">你已连续 ${s.loopCount} 个回合发出完全相同的工具调用。停止重复，换一种方法推进；无法推进就用 report_outcome 报告 blocked。</system-interrupt>`;
    }

    const delayMs = this.backoff[Math.min(s.continues, this.backoff.length - 1)] ?? 0;
    s.continues += 1;
    s.systemTurn = true;
    s.tools = new Map();
    return correction ? { allow: true, delayMs, correction } : { allow: true, delayMs };
  }

  /** Runs `fn` after the decided backoff; `reset()` cancels it. */
  schedule(sessionId: string, delayMs: number, fn: () => void): void {
    const s = this.state(sessionId);
    if (s.timer) this.clearTimer(s.timer);
    if (delayMs <= 0) {
      s.timer = undefined;
      fn();
      return;
    }
    s.timer = this.setTimer(() => {
      s.timer = undefined;
      fn();
    }, delayMs);
  }

  /** Human prompt / ask answer / resolve / abort / archive: clear all state and cancel queued continues. */
  reset(sessionId: string): void {
    const s = this.states.get(sessionId);
    if (s?.timer) this.clearTimer(s.timer);
    this.states.delete(sessionId);
  }

  private trip(
    s: SessionGuardState,
    sessionId: string,
    kind: AutoContinueKind,
    rule: AutoContinueRule,
    reason: string,
  ): AutoContinueDecision {
    const trip: AutoContinueTrip = { sessionId, kind, rule, reason };
    s.tripped = trip;
    if (s.timer) {
      this.clearTimer(s.timer);
      s.timer = undefined;
    }
    for (const l of this.tripListeners) {
      try {
        l(trip);
      } catch (err) {
        console.error("[auto-continue-guard] trip listener failed:", err);
      }
    }
    return { allow: false, rule, tripped: true, reason };
  }
}

/** Feeds kernel session events into the guard and registers it as a Core service. */
export function attachAutoContinueGuard(kernel: Kernel, guard: AutoContinueGuard): Unsubscribe {
  const prev = new Map<string, string>();
  const unsubs: Unsubscribe[] = [
    kernel.events.on<GuardToolEventPayload>(SESSION_EVENT_TOPIC, (p) => {
      if (!p?.sessionId || !p.event) return;
      const ev = p.event;
      if (ev.type === "tool.start") guard.toolStarted(p.sessionId, ev.id, ev.name, ev.input);
      else if (ev.type === "tool.end") guard.toolEnded(p.sessionId, ev.id, ev.output, ev.error);
    }),
    kernel.events.on<GuardUserPromptPayload>(SESSION_USER_PROMPT_TOPIC, (p) => {
      if (p?.sessionId && (p.source ?? "user") === "user") guard.reset(p.sessionId);
    }),
    // A human answering an `ask` counts as human input (topic owned by tools/ask-tool.ts).
    kernel.events.on<{ sessionId?: string; cancelled?: boolean }>("session.ask.resolved", (p) => {
      if (p?.sessionId && !p.cancelled) guard.reset(p.sessionId);
    }),
    kernel.events.on<GuardSessionSummary>(SESSION_UPDATED_TOPIC, (summary) => {
      if (!summary?.id) return;
      const before = prev.get(summary.id);
      prev.set(summary.id, summary.status);
      if (summary.status === "disposed" || summary.archived || summary.interrupted) {
        guard.reset(summary.id);
        if (summary.status === "disposed") prev.delete(summary.id);
        return;
      }
      if (summary.status === "running" && before !== "running") guard.turnStarted(summary.id);
      else if (before === "running" && summary.status !== "running") guard.turnEnded(summary.id);
    }),
  ];
  return () => {
    for (const u of unsubs) u();
  };
}

export function getAutoContinueGuard(kernel: Kernel): AutoContinueGuard | undefined {
  return kernel.services.tryGet<AutoContinueGuard>(AUTO_CONTINUE_GUARD_SERVICE);
}

/** Returns the kernel's guard, registering and wiring it to session events on first use. */
export function ensureAutoContinueGuard(kernel: Kernel, options?: AutoContinueGuardOptions): AutoContinueGuard {
  const existing = getAutoContinueGuard(kernel);
  if (existing) return existing;
  const guard = new AutoContinueGuard(options);
  kernel.services.register(AUTO_CONTINUE_GUARD_SERVICE, guard, "core");
  attachAutoContinueGuard(kernel, guard);
  return guard;
}
