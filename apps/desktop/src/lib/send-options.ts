export type SendOptionId = "send" | "queue" | "addToTurn" | "steer" | "newThread";

export type SendBlocker =
  | "disconnected"
  | "runtimeUnavailable"
  | "savingAttachments"
  | "empty"
  | "noProject"
  | "sending"
  | "addToTurnUnsupported"
  | "addToTurnAttachmentsUnsupported"
  | "steerUnsupported"
  | "creatingThread"
  | "localCommand";

export interface SendOption {
  readonly id: SendOptionId;
  /** Keybinding in `Mod+Enter` notation. */
  readonly keys: string;
  /** Why it cannot be used right now; absent when it can. */
  readonly blocker?: SendBlocker;
}

export const SEND_TO_NEW_THREAD_SHORTCUT = "Mod+Shift+Enter";

export interface SendContext {
  readonly isRunning: boolean;
  readonly connected: boolean;
  /** Whether the current thread's runtime can take messages. */
  readonly runtimeAvailable: boolean;
  readonly hasContent: boolean;
  readonly savingAttachments: boolean;
  /** There is a thread or project to send into. */
  readonly hasTarget: boolean;
  readonly submitting: boolean;
  readonly supportsAddToTurn: boolean;
  readonly supportsAddToTurnAttachments: boolean;
  readonly hasAttachments: boolean;
  readonly supportsSteer: boolean;
  /** There is an existing thread whose settings a new one can take over. */
  readonly hasSourceThread: boolean;
  readonly creatingThread: boolean;
  /** The text is a command the composer runs itself in the current thread. */
  readonly localCommand: boolean;
}

/** The ways to send that apply right now. */
export function sendOptions(ctx: SendContext): readonly SendOption[] {
  const content: SendBlocker | undefined = !ctx.connected
    ? "disconnected"
    : ctx.savingAttachments
      ? "savingAttachments"
      : !ctx.hasContent
        ? "empty"
        : undefined;
  const current =
    content ?? (ctx.runtimeAvailable ? undefined : "runtimeUnavailable");
  const option = (
    id: SendOptionId,
    keys: string,
    blocker: SendBlocker | undefined,
  ): SendOption => (blocker ? { id, keys, blocker } : { id, keys });

  const addToTurnBlocker: SendBlocker | undefined = !ctx.supportsAddToTurn
    ? "addToTurnUnsupported"
    : ctx.hasAttachments && !ctx.supportsAddToTurnAttachments
      ? "addToTurnAttachmentsUnsupported"
      : current;
  const options = ctx.isRunning
    ? [
        option("queue", "Enter", current),
        option("addToTurn", "", addToTurnBlocker),
        option("steer", "Mod+Enter", ctx.supportsSteer ? current : "steerUnsupported"),
      ]
    : [
        option(
          "send",
          "Enter",
          current ?? (!ctx.hasTarget ? "noProject" : ctx.submitting ? "sending" : undefined),
        ),
      ];
  if (ctx.hasSourceThread) {
    // The new thread runs on the current runtime, whatever happened to this thread's.
    options.push(
      option(
        "newThread",
        SEND_TO_NEW_THREAD_SHORTCUT,
        content ??
          (ctx.creatingThread
            ? "creatingThread"
            : ctx.localCommand
              ? "localCommand"
              : undefined),
      ),
    );
  }
  return options;
}
