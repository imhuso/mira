import type { Kernel, Unsubscribe } from "@mira/kernel";
import { DEBUG_LOG_CHANGED_TOPIC, type DebugLogState } from "@mira/ui-api";
import { redactSecrets } from "./secretary/sanitize.ts";

const MAX_ENTRIES = 3000;
const MAX_VALUE_LENGTH = 300;

/** Text is recorded only for these fields, and only when it is an identifier. Otherwise just its length is. */
const TEXT_KEYS: ReadonlySet<string> = new Set([
  "action",
  "agentId",
  "code",
  "id",
  "interruptReason",
  "jobId",
  "kind",
  "messageId",
  "mode",
  "name",
  "outcome",
  "phase",
  "queueId",
  "reason",
  "requestId",
  "rewindMode",
  "runtimeId",
  "scope",
  "sessionId",
  "source",
  "state",
  "status",
  "type",
]);

const IDENTIFIER_RE = /^[\w.:@/+-]+$/;

/** Sent many times per second while a model answers. */
const NOISY_EVENT_TYPES: ReadonlySet<string> = new Set([
  "text.delta",
  "thinking.delta",
  "tool.update",
  "usage",
]);

function describe(value: unknown): string {
  if (typeof value !== "object" || value === null) return "";
  const parts: string[] = [];
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === "boolean" || typeof field === "number") {
      parts.push(`${key}=${field}`);
    } else if (typeof field === "string") {
      parts.push(
        TEXT_KEYS.has(key) && IDENTIFIER_RE.test(field)
          ? `${key}=${redactSecrets(field).slice(0, MAX_VALUE_LENGTH)}`
          : `${key}.length=${field.length}`,
      );
    } else if (Array.isArray(field)) {
      parts.push(`${key}.count=${field.length}`);
    }
  }
  return parts.join(" ");
}

/**
 * Records what Core does while the user reproduces a problem: commands, events and failures, without
 * message text. Off by default, kept in memory only, and off again after Core restarts.
 */
export class DebugLogService {
  private readonly kernel: Kernel;
  private entries: string[] = [];
  private unsubscribe: Unsubscribe | undefined;

  constructor(kernel: Kernel) {
    this.kernel = kernel;
  }

  get enabled(): boolean {
    return this.unsubscribe !== undefined;
  }

  getState(): DebugLogState {
    return { enabled: this.enabled, count: this.entries.length };
  }

  getText(): string {
    return this.entries.join("\n");
  }

  /** Turning it on starts a new recording; turning it off keeps the recording for copying. */
  setEnabled(enabled: boolean): DebugLogState {
    if (enabled !== this.enabled) {
      if (enabled) {
        this.entries = [];
        this.unsubscribe = this.kernel.events.on("*", (payload, topic) => {
          // The status line refreshes constantly and only repeats what other events say.
          if (topic !== "status.changed") this.recordEvent(topic, payload);
        });
      } else {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
      this.kernel.events.emit(DEBUG_LOG_CHANGED_TOPIC, this.getState());
    }
    return this.getState();
  }

  record(area: string, name: string, detail?: unknown): void {
    if (!this.enabled) return;
    const line = `${new Date().toISOString()} [${area}] ${name} ${describe(detail)}`.trimEnd();
    this.entries.push(line);
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
  }

  recordCommand(id: string, params: unknown, startedAt: number, error?: unknown): void {
    if (!this.enabled) return;
    const ms = Date.now() - startedAt;
    if (error === undefined) {
      this.record("command", id, { ...(params as object | undefined), ms });
      return;
    }
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    this.record("failed", `${id} "${message.slice(0, MAX_VALUE_LENGTH)}"`, {
      ...(params as object | undefined),
      ms,
    });
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.entries = [];
  }

  private recordEvent(topic: string, payload: unknown): void {
    if (typeof payload !== "object" || payload === null || !("event" in payload)) {
      this.record("event", topic, payload);
      return;
    }
    const event = payload.event;
    if (typeof event !== "object" || event === null) return;
    if ("type" in event && typeof event.type === "string" && NOISY_EVENT_TYPES.has(event.type)) {
      return;
    }
    this.record("event", topic, { ...payload, ...event });
  }
}
