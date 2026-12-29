import type { UserAttachment } from "@mira/runtime-api";
import { create } from "zustand";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import { resolveNewChatWorktree } from "../store/session/stream-reducers.ts";
import type { SessionSummary } from "../store/session/types.ts";
import { takeOverThreadSettings } from "./new-thread-settings.ts";

export const useNewThreadSendStore = create<{ readonly sending: boolean }>(() => ({
  sending: false,
}));

/** Source thread id → thread already created for it whose first message did not go out. */
const unsent = new Map<string, string>();

export function resetNewThreadSend(): void {
  unsent.clear();
  useNewThreadSendStore.setState({ sending: false });
}

async function createThread(source: SessionSummary): Promise<SessionSummary> {
  const client = getCoreClient();
  const { cwd, model, thinkingLevel, permissionMode } = takeOverThreadSettings(source);
  const worktree =
    resolveNewChatWorktree({ ...useSessionStore.getState(), pendingWorktreeMode: null }, cwd) ??
    (await client
      .query<{ cwd: string }, { readonly newSessionWorktree?: boolean }>({
        name: "git.worktree.config.get",
        params: { cwd },
      })
      .then((config) => config?.newSessionWorktree === true)
      .catch(() => false));
  const created = await client.dispatch<Record<string, unknown>, SessionSummary>({
    name: "session.create",
    payload: {
      cwd,
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(worktree ? { worktree: true } : {}),
    },
  });
  useSessionStore.setState((s) => ({
    sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
  }));
  return created;
}

/**
 * Sends a first message to a new thread that takes over `source`'s settings, leaving the current
 * thread on screen. Returns null when such a send is already under way. Throws when nothing was
 * sent; a later call for the same source reuses the thread that was already created.
 */
export async function sendToNewThread(input: {
  readonly source: SessionSummary;
  /** What the user typed; names the thread. */
  readonly title: string;
  readonly buildText: () => Promise<string>;
  readonly attachments: readonly UserAttachment[];
}): Promise<string | null> {
  if (useNewThreadSendStore.getState().sending) return null;
  useNewThreadSendStore.setState({ sending: true });
  try {
    const sourceId = input.source.id;
    const pending = unsent.get(sourceId);
    const id =
      pending && useSessionStore.getState().sessions.some((s) => s.id === pending)
        ? pending
        : (await createThread(input.source)).id;
    unsent.set(sourceId, id);
    const text = await input.buildText();
    await getCoreClient().dispatch({
      name: "session.prompt",
      payload: {
        sessionId: id,
        text,
        ...(input.attachments.length > 0 ? { attachments: [...input.attachments] } : {}),
      },
    });
    unsent.delete(sourceId);
    const title = input.title.length > 48 ? `${input.title.slice(0, 48)}…` : input.title;
    useSessionStore.setState((s) =>
      title && !s.sessionTitles[id]
        ? { sessionTitles: { ...s.sessionTitles, [id]: title } }
        : s,
    );
    return id;
  } finally {
    useNewThreadSendStore.setState({ sending: false });
  }
}
