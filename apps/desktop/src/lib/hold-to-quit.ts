import { isMacPlatform } from "./keybindings.ts";

export const HOLD_TO_QUIT_DURATION_MS = 1000;

export type HoldToQuitPhase = "hidden" | "holding" | "completed";

export interface HoldToQuitSnapshot {
  readonly phase: HoldToQuitPhase;
  /** Normalized progress in [0, 1]. */
  readonly progress: number;
  readonly visible: boolean;
}

export interface HoldToQuitOptions {
  readonly durationMs?: number;
  readonly onComplete?: () => void;
  readonly onChange?: (snapshot: HoldToQuitSnapshot) => void;
}

export interface QuitKeyEventLike {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly code?: string;
  readonly key: string;
}

export function isQuitShortcutKeyDown(
  event: QuitKeyEventLike,
  isMac = isMacPlatform(),
): boolean {
  if (event.altKey || event.shiftKey) {
    return false;
  }
  const primaryPressed = isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  if (!primaryPressed) {
    return false;
  }
  return event.code === "KeyQ" || event.key.toLowerCase() === "q";
}

export function isQuitShortcutReleaseKey(
  event: Pick<QuitKeyEventLike, "code" | "key">,
  isMac = isMacPlatform(),
): boolean {
  if (event.code === "KeyQ" || event.key.toLowerCase() === "q") {
    return true;
  }
  if (isMac && (event.key === "Meta" || event.code?.startsWith("Meta"))) {
    return true;
  }
  if (!isMac && (event.key === "Control" || event.code?.startsWith("Control"))) {
    return true;
  }
  return false;
}

/**
 * Deterministic state machine for "Hold ⌘Q to quit" with a circular progress
 * indicator that dismisses immediately upon releasing the shortcut.
 */
export class HoldToQuitController {
  private readonly durationMs: number;
  private readonly onComplete?: () => void;
  private readonly onChange?: (snapshot: HoldToQuitSnapshot) => void;

  private phase: HoldToQuitPhase = "hidden";
  private progress = 0;
  private startedAt = 0;

  constructor(options: HoldToQuitOptions = {}) {
    this.durationMs = Math.max(100, options.durationMs ?? HOLD_TO_QUIT_DURATION_MS);
    this.onComplete = options.onComplete;
    this.onChange = options.onChange;
  }

  snapshot(): HoldToQuitSnapshot {
    return {
      phase: this.phase,
      progress: this.progress,
      visible: this.phase === "holding",
    };
  }

  pressStart(nowMs: number): HoldToQuitSnapshot {
    if (this.phase === "holding" || this.phase === "completed") {
      return this.snapshot();
    }
    this.phase = "holding";
    this.startedAt = nowMs;
    this.progress = 0;
    return this.emit();
  }

  tick(nowMs: number): HoldToQuitSnapshot {
    if (this.phase !== "holding") {
      return this.snapshot();
    }
    const elapsed = Math.max(0, nowMs - this.startedAt);
    const nextProgress = Math.min(1, elapsed / this.durationMs);
    if (nextProgress >= 1) {
      this.phase = "completed";
      this.progress = 1;
      const snap = this.emit();
      this.onComplete?.();
      return snap;
    }
    if (nextProgress !== this.progress) {
      this.progress = nextProgress;
      return this.emit();
    }
    return this.snapshot();
  }

  release(): HoldToQuitSnapshot {
    if (this.phase !== "holding") {
      return this.snapshot();
    }
    this.phase = "hidden";
    this.progress = 0;
    return this.emit();
  }

  cancel(): HoldToQuitSnapshot {
    if (this.phase === "hidden" || this.phase === "completed") {
      return this.snapshot();
    }
    this.phase = "hidden";
    this.progress = 0;
    return this.emit();
  }

  private emit(): HoldToQuitSnapshot {
    const snap = this.snapshot();
    this.onChange?.(snap);
    return snap;
  }
}
