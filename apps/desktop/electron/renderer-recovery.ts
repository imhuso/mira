export const RENDERER_RECOVERY_WINDOW_MS = 60_000;
export const RENDERER_RECOVERY_MAX_RELOADS = 3;

export type RendererRecoveryAction = "ignore" | "reload" | "prompt";

/**
 * Decides what to do when a window's renderer process goes away. The window
 * itself survives and stays blank, so it is reloaded unless it keeps dying.
 */
export class RendererRecoveryPolicy {
  private reloads: number[] = [];

  next(reason: string, now = Date.now()): RendererRecoveryAction {
    if (reason === "clean-exit") return "ignore";
    this.reloads = this.reloads.filter((at) => now - at < RENDERER_RECOVERY_WINDOW_MS);
    if (this.reloads.length >= RENDERER_RECOVERY_MAX_RELOADS) return "prompt";
    this.reloads.push(now);
    return "reload";
  }

  /** The user asked to try again, so automatic reloads are allowed once more. */
  reset(): void {
    this.reloads = [];
  }
}

export interface RendererRecoveryText {
  readonly message: string;
  readonly detail: string;
  readonly reload: string;
  readonly close: string;
}

const EN: RendererRecoveryText = {
  message: "The Mira window keeps crashing",
  detail: "Running sessions are not affected. Reload the window to continue.",
  reload: "Reload",
  close: "Close Window",
};

const RENDERER_RECOVERY_TEXT: Readonly<Record<string, RendererRecoveryText>> = {
  en: EN,
  zh: {
    message: "Mira 窗口反复崩溃",
    detail: "正在运行的会话不受影响。重新加载窗口即可继续。",
    reload: "重新加载",
    close: "关闭窗口",
  },
};

export function rendererRecoveryText(locale: string): RendererRecoveryText {
  return RENDERER_RECOVERY_TEXT[locale.toLowerCase().split("-")[0] ?? ""] ?? EN;
}
