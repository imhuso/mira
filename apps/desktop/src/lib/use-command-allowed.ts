import { useSessionStore } from "../store/session-store.ts";

/**
 * Whether the current caller may invoke a Core command (
 * `remote.scopes`). Local desktop callers are always allowed; remote device
 * tokens get `allowed: false` for commands outside their scope, and the UI
 * hides those entry points instead of rendering dead buttons.
 */
export function useCommandAllowed(commandId: string): boolean {
  return useSessionStore((s) => !s.deniedCommands[commandId]);
}

/** True only when every listed command is allowed. */
export function useCommandsAllowed(commandIds: readonly string[]): boolean {
  return useSessionStore((s) => commandIds.every((id) => !s.deniedCommands[id]));
}

export function isCommandAllowed(commandId: string): boolean {
  return !useSessionStore.getState().deniedCommands[commandId];
}

/**
 * Whether Core currently registers the command (for example a plugin command
 * whose plugin is not installed or enabled) and the caller may invoke it.
 */
export function useCommandAvailable(commandId: string): boolean {
  return useSessionStore(
    (s) => s.registeredCommands[commandId] === true && !s.deniedCommands[commandId],
  );
}

export function isCommandAvailable(commandId: string): boolean {
  const state = useSessionStore.getState();
  return state.registeredCommands[commandId] === true && !state.deniedCommands[commandId];
}
