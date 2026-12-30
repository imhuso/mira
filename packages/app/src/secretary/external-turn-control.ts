import type { UserInput } from "@mira/runtime-api";

export type ExternalTurnStopReason = "stopped" | "timeout" | "token_budget";

const MAX_STEER_CHARS = 2_000;
const DEFAULT_GRACE_MS = 5_000;

export class ExternalTurnInterruptedError extends Error {
  readonly reason: ExternalTurnStopReason;
  /** The runtime did not settle after the abort; its session must not be reused. */
  readonly hung: boolean;

  constructor(reason: ExternalTurnStopReason, hung: boolean) {
    super(`External turn interrupted: ${reason}`);
    this.name = "ExternalTurnInterruptedError";
    this.reason = reason;
    this.hung = hung;
  }
}

function formatOwnerGuidance(text: string): string {
  return [
    "Owner guidance for the ongoing request. Permissions, allowed projects, tools and approval requirements are unchanged; this approves nothing:",
    text,
  ].join("\n\n");
}

export interface DriveExternalTurnInput {
  readonly first: UserInput;
  readonly prompt: (input: UserInput) => Promise<unknown>;
  readonly abort: (reason: ExternalTurnStopReason | "steer") => Promise<unknown>;
  readonly timeoutMs: number;
  readonly graceMs?: number;
  /** Output so far belongs to the superseded prompt and must be dropped. */
  readonly onRestart: () => void;
}

type PromptOutcome = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

/** Lets the owner stop or steer one external turn, and bounds how long it can hold its queue slot. */
export class ExternalTurnControl {
  private readonly controller = new AbortController();
  private stopReason: ExternalTurnStopReason | undefined;
  private guidance: string[] = [];
  private closed = false;
  private wake: (() => void) | undefined;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get interruptedBy(): ExternalTurnStopReason | undefined {
    return this.stopReason;
  }

  stop(reason: ExternalTurnStopReason = "stopped"): boolean {
    if (this.closed) return false;
    this.stopReason ??= reason;
    this.controller.abort();
    this.wake?.();
    return true;
  }

  steer(text: string): boolean {
    const clipped = text.trim().slice(0, MAX_STEER_CHARS);
    if (this.closed || this.stopReason || !clipped) return false;
    this.guidance.push(clipped);
    this.wake?.();
    return true;
  }

  close(): void {
    this.closed = true;
    this.wake = undefined;
  }

  async drive(input: DriveExternalTurnInput): Promise<void> {
    const graceMs = input.graceMs ?? DEFAULT_GRACE_MS;
    const deadline = setTimeout(() => this.stop("timeout"), input.timeoutMs);
    try {
      let next = input.first;
      const early = this.takeGuidance();
      if (early) next = { ...next, text: `${next.text}\n\n${early}` };
      for (;;) {
        if (this.stopReason) throw new ExternalTurnInterruptedError(this.stopReason, false);
        const woken = new Promise<"wake">((resolve) => {
          this.wake = () => resolve("wake");
        });
        const running: Promise<PromptOutcome> = input.prompt(next).then(
          () => ({ ok: true }),
          (error: unknown) => ({ ok: false, error }),
        );
        let outcome: PromptOutcome | undefined;
        const first = await Promise.race([running, woken]);
        if (first === "wake") {
          void input.abort(this.stopReason ?? "steer").catch(() => {});
          outcome = await settleWithin(running, graceMs);
        } else {
          outcome = first;
        }
        this.wake = undefined;
        if (this.stopReason) {
          throw new ExternalTurnInterruptedError(this.stopReason, outcome === undefined);
        }
        const guidance = this.takeGuidance();
        if (!guidance) {
          if (outcome && !outcome.ok) throw outcome.error;
          return;
        }
        if (!outcome) throw new ExternalTurnInterruptedError("timeout", true);
        input.onRestart();
        next = { text: guidance };
      }
    } finally {
      clearTimeout(deadline);
      this.close();
    }
  }

  private takeGuidance(): string | undefined {
    if (this.guidance.length === 0) return undefined;
    const text = formatOwnerGuidance(this.guidance.join("\n\n"));
    this.guidance = [];
    return text;
  }
}

/** Resolves to `undefined` when the promise does not settle in time. */
export async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}
