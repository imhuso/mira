import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import {
  reconstructFromHistoryEvents,
  type PersistedHistoryEvent,
} from "../store/session/stream-reducers.ts";
import {
  formatReferencedSessionsPrompt,
} from "./session-drag.ts";
import type { ReferencedSessionChip } from "./draft-items.ts";

/** Prompt text with the content of the referenced threads, loading history that is not in memory. */
export async function promptWithReferences(
  text: string,
  refs: readonly ReferencedSessionChip[],
): Promise<string> {
  if (refs.length === 0) return text;
  const stateMessages = useSessionStore.getState().messagesBySession;
  const hydrated = await Promise.all(
    refs.map(async (ref) => {
      const cached = stateMessages[ref.sessionId];
      if (cached && cached.length > 0) {
        return { ...ref, messages: cached };
      }
      try {
        const res = await getCoreClient().query<
          { sessionId: string },
          { sessionId: string; events: PersistedHistoryEvent[] }
        >({
          name: "session.history",
          params: { sessionId: ref.sessionId },
        });
        if (res?.events && res.events.length > 0) {
          const { messages } = reconstructFromHistoryEvents(ref.sessionId, res.events);
          return { ...ref, messages };
        }
      } catch {
        // Fall back to empty context summary if history unavailable.
      }
      return { ...ref, messages: [] };
    }),
  );
  return formatReferencedSessionsPrompt(text, hydrated);
}
