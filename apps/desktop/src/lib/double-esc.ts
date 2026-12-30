/** Window in which a second Esc acts after the first one showed the hint. */
export const DOUBLE_ESC_MS = 1500;

export type EscAction = "interrupt" | "rewind";

/** Counts Esc presses per action, so presses meant to stop a turn never open the rewind picker. */
export function createDoubleEsc() {
  let armed: { readonly action: EscAction; readonly until: number } | null = null;
  return {
    /** True when this press completes the pair; otherwise it arms the action. */
    press(action: EscAction, now: number): boolean {
      if (armed?.action === action && now < armed.until) {
        armed = null;
        return true;
      }
      armed = { action, until: now + DOUBLE_ESC_MS };
      return false;
    },
    reset(): void {
      armed = null;
    },
  };
}
