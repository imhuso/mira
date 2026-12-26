// Composer's Esc Esc gesture opens the rewind picker owned by MessageStream (which also owns the
// rollback confirm flow). Pure view state, so no Core command.
const listeners = new Set<() => void>();

export function onRewindPickerRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestRewindPicker(): void {
  for (const listener of listeners) listener();
}

/** Window in which a second Esc opens the picker after the first one showed the hint. */
export const REWIND_DOUBLE_ESC_MS = 1500;
