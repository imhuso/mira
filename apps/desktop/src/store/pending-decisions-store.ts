import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { AskFormRequest } from "../components/stream/AskFormCard.tsx";
import { clearAskDraft } from "../lib/ask-drafts.ts";
import {
  type PendingAsk,
  type PendingDecision,
  selectPendingDecisions,
} from "../lib/pending-decisions.ts";
import { sessionParentLookup } from "./agent-hub-scope.ts";
import { useAgentHubStore } from "./agent-hub-store.ts";
import { type ApprovalItem, getCoreClient, useSessionStore } from "./session-store.ts";

interface PendingApprovalRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly action: string;
  readonly detail?: unknown;
  readonly createdAt: number;
}

export type AskReply = { readonly answers: Record<string, unknown> } | { readonly cancelled: true };

interface PendingAsksState {
  /** Pending ask forms of every session, oldest first. */
  readonly asks: readonly PendingAsk[];
  refresh: () => Promise<void>;
  /** Rejects when Core refuses the reply; the ask and its draft are kept. */
  reply: (ask: AskFormRequest, reply: AskReply) => Promise<void>;
  /** Loads pending asks and approvals, then follows live events. Call while connected. */
  sync: () => () => void;
}

export const usePendingAsksStore = create<PendingAsksState>((set, get) => ({
  asks: [],
  async refresh() {
    try {
      const res = await getCoreClient().query<
        Record<string, never>,
        { readonly asks?: readonly PendingAsk[] }
      >({ name: "session.asks", params: {} });
      set({ asks: Array.isArray(res?.asks) ? res.asks : [] });
    } catch {
      // Keep the current list; live events and the next reconnect correct it.
    }
  },
  async reply(ask, reply) {
    try {
      await getCoreClient().dispatch({
        name: "session.answer",
        payload: { sessionId: ask.sessionId, askId: ask.askId, ...reply },
      });
    } catch (err) {
      // It may have been answered on another device: re-sync so a stale form goes away.
      void get().refresh();
      throw err;
    }
    clearAskDraft(ask.askId);
    set((s) => ({ asks: s.asks.filter((a) => a.askId !== ask.askId) }));
  },
  sync() {
    const client = getCoreClient();
    const offRequest = client.subscribe<PendingAsk>("session.ask.request", (ev) => {
      const ask = ev.payload;
      if (!ask?.askId || !ask.sessionId) return;
      set((s) => (s.asks.some((a) => a.askId === ask.askId) ? s : { asks: [...s.asks, ask] }));
    });
    const offResolved = client.subscribe<{ readonly askId?: string }>(
      "session.ask.resolved",
      (ev) => {
        const askId = ev.payload?.askId;
        if (!askId) return;
        clearAskDraft(askId);
        set((s) => ({ asks: s.asks.filter((a) => a.askId !== askId) }));
      },
    );
    void get().refresh();
    void reconcilePendingApprovals();
    return () => {
      offRequest();
      offResolved();
      set({ asks: [] });
    };
  },
}));

/**
 * Reconciles approvals with Core after (re)connecting: adds those raised while this client
 * was away and expires those answered elsewhere, so no surface offers a dead card.
 */
async function reconcilePendingApprovals(): Promise<void> {
  const knownIds = new Set(
    Object.values(useSessionStore.getState().approvalsBySession).flatMap((list) =>
      list.filter((a) => a.status === "pending").map((a) => a.id),
    ),
  );
  let records: readonly PendingApprovalRecord[];
  try {
    records = await getCoreClient().query<Record<string, never>, readonly PendingApprovalRecord[]>({
      name: "session.approvals",
      params: {},
    });
  } catch {
    return;
  }
  if (!Array.isArray(records)) return;
  const liveIds = new Set(records.map((r) => r.id));
  const isGone = (a: ApprovalItem) =>
    a.status === "pending" && knownIds.has(a.id) && !liveIds.has(a.id);
  useSessionStore.setState((s) => {
    const next: Record<string, readonly ApprovalItem[]> = { ...s.approvalsBySession };
    let changed = false;
    for (const [sessionId, list] of Object.entries(next)) {
      if (!list.some(isGone)) continue;
      changed = true;
      next[sessionId] = list.map((a) =>
        isGone(a) ? { ...a, status: "expired" as const, submitting: false } : a,
      );
    }
    for (const rec of records) {
      const list = next[rec.sessionId] ?? [];
      if (list.some((a) => a.id === rec.id)) continue;
      changed = true;
      next[rec.sessionId] = [
        ...list,
        {
          id: rec.id,
          sessionId: rec.sessionId,
          action: rec.action,
          detail: rec.detail,
          status: "pending",
          timestamp: rec.createdAt,
        },
      ];
    }
    return changed ? { approvalsBySession: next } : s;
  });
}

/**
 * Decisions waiting on the user: `task` = the given session's whole task (root session and
 * all teammates), `others` = every other session.
 */
export function usePendingDecisions(
  range: "task" | "others",
  sessionId: string | null,
): readonly PendingDecision[] {
  const asks = usePendingAsksStore((s) => s.asks);
  // Element-wise comparison: streaming deltas never re-render the consumers.
  return useSessionStore(
    useShallow((s) =>
      selectPendingDecisions({
        range,
        sessionId,
        approvalsBySession: s.approvalsBySession,
        asks,
        sessionsById: s.sessionsById,
        parentOf: sessionParentLookup(
          s.sessionsById,
          useAgentHubStore.getState().agentByChildSession,
        ),
      }),
    ),
  );
}
