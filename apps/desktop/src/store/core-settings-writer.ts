/**
 * Writes user preferences to Core: the Mac Core is the only source
 * of truth, the local store is just a startup cache.
 *
 * - Connected: dispatch immediately. A rejected write is never swallowed — the
 *   caller-provided `onRejected` restores Core's values and shows a humanized
 *   error.
 * - Disconnected: the latest value per id is queued and replayed in order on
 *   the next (re)connect, before Core values are hydrated back, so offline edits
 *   are neither lost nor silently forked. Replay failures roll back the same way.
 */
export interface CoreSettingsCommand {
  readonly name: string;
  readonly payload: Record<string, unknown>;
}

export interface CoreSettingsWriterDeps {
  readonly dispatch: (command: CoreSettingsCommand) => Promise<unknown>;
  readonly isConnected: () => boolean;
  /** Called once per failed write (or once per failed replay batch). */
  readonly onRejected: (
    error: unknown,
    context: { readonly replay: boolean },
  ) => void;
}

export interface CoreSettingsWriter {
  /** `id` dedupes queued offline writes; the last write per id wins. */
  write(id: string, command: CoreSettingsCommand): Promise<void>;
  /** Replays queued offline writes; resolves after all of them settled. */
  flushPending(): Promise<void>;
  pendingCount(): number;
}

export function createCoreSettingsWriter(
  deps: CoreSettingsWriterDeps,
): CoreSettingsWriter {
  const pending = new Map<string, CoreSettingsCommand>();
  let flushing: Promise<void> | null = null;

  const flushPending = (): Promise<void> => {
    if (flushing) return flushing;
    if (pending.size === 0 || !deps.isConnected()) return Promise.resolve();
    const batch = [...pending.entries()];
    pending.clear();
    flushing = (async () => {
      let firstError: unknown;
      let failed = false;
      for (const [id, command] of batch) {
        // A newer offline write for the same id supersedes this one.
        if (pending.has(id)) continue;
        try {
          await deps.dispatch(command);
        } catch (err) {
          if (!failed) firstError = err;
          failed = true;
        }
      }
      if (failed) deps.onRejected(firstError, { replay: true });
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  };

  return {
    async write(id, command) {
      if (!deps.isConnected()) {
        pending.delete(id);
        pending.set(id, command);
        return;
      }
      try {
        await deps.dispatch(command);
      } catch (err) {
        deps.onRejected(err, { replay: false });
      }
    },
    flushPending,
    pendingCount: () => pending.size,
  };
}
