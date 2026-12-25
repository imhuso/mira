import {
  NOTIFICATION_LOG_CHANGED_TOPIC,
  type AttentionChangedPayload,
  type AttentionItem,
  type NotificationLogCategory,
  type NotificationLogChangedPayload,
  type NotificationLogEntry,
  type NotificationLogQueryResult,
  type NotificationLevel,
} from "@mira/ui-api";
import { useMemo } from "react";
import { create } from "zustand";
import { useSecretaryStore } from "./secretary-store.ts";
import { getCoreClient } from "./session-store.ts";

const ATTENTION_CHANGED_TOPIC = "attention.changed";

export interface NotificationLogFilter {
  readonly limit?: number;
  readonly source?: string;
  readonly level?: NotificationLevel;
  readonly category?: NotificationLogCategory;
  readonly unreadOnly?: boolean;
  readonly deliveredOnly?: boolean;
  readonly search?: string;
}

/** Inbox items to show: secretary reports stay hidden while the secretary is off. */
export function useAttentionItems(): readonly AttentionItem[] {
  const items = useAttentionStore((s) => s.items);
  const secretary = useSecretaryStore((s) => s.enabled === true);
  return useMemo(
    () => (secretary ? items : items.filter((i) => i.kind !== "secretary-report")),
    [items, secretary],
  );
}

/** Applies an incremental `attention.changed` diff to the current list (newest first). */
export function applyAttentionDiff(
  prev: readonly AttentionItem[],
  diff: AttentionChangedPayload,
): readonly AttentionItem[] {
  const removed = new Set(diff.removedIds);
  const updated = new Map(diff.updated.map((it) => [it.id, it]));
  const next = prev
    .filter((it) => !removed.has(it.id))
    .map((it) => updated.get(it.id) ?? it);
  const known = new Set(next.map((it) => it.id));
  for (const it of diff.added) {
    if (!known.has(it.id)) next.push(it);
  }
  return next.sort((a, b) => b.createdAt - a.createdAt);
}

interface AttentionState {
  /** Unified attention inbox: `attention.list` snapshot kept current by diffs. */
  readonly items: readonly AttentionItem[];
  readonly loaded: boolean;
  /** Persisted activity & notification log snapshot kept current by `notification.log.changed`. */
  readonly logItems: readonly NotificationLogEntry[];
  readonly logUnreadCount: number;
  readonly logLoaded: boolean;
  /** Inbox & activity log dialog visibility (view state, no Core command). */
  readonly inboxOpen: boolean;
  readonly logOpen: boolean;
  setInboxOpen: (open: boolean) => void;
  setLogOpen: (open: boolean) => void;
  refresh: () => Promise<void>;
  refreshLog: (filter?: NotificationLogFilter) => Promise<void>;
  markLogRead: (options: { readonly id?: string; readonly all?: boolean }) => Promise<void>;
  clearLog: () => Promise<void>;
  /** Loads snapshots and follows live Core events; returns the unsubscribe. Call while connected. */
  sync: () => () => void;
}

export const useAttentionStore = create<AttentionState>((set, get) => ({
  items: [],
  loaded: false,
  logItems: [],
  logUnreadCount: 0,
  logLoaded: false,
  inboxOpen: false,
  logOpen: false,
  setInboxOpen(open) {
    set({ inboxOpen: open });
  },
  setLogOpen(open) {
    set({ logOpen: open });
  },
  async refresh() {
    try {
      const list = await getCoreClient().query<Record<string, never>, AttentionItem[]>({
        name: "attention.list",
        params: {},
      });
      set({
        items: Array.isArray(list)
          ? [...list].sort((a, b) => b.createdAt - a.createdAt)
          : [],
      });
    } catch {
      // Keep the previous snapshot; the next change event or reconnect refreshes it.
    } finally {
      set({ loaded: true });
    }
  },
  async refreshLog(filter?: NotificationLogFilter) {
    try {
      const res = await getCoreClient().query<
        NotificationLogFilter,
        NotificationLogQueryResult
      >({
        name: "notification.log",
        params: { limit: 200, ...filter },
      });
      if (res && Array.isArray(res.items)) {
        set({
          logItems: res.items,
          logUnreadCount: typeof res.unreadCount === "number" ? res.unreadCount : 0,
        });
      }
    } catch {
      // Keep previous snapshot on transient errors.
    } finally {
      set({ logLoaded: true });
    }
  },
  async markLogRead(options) {
    try {
      const res = await getCoreClient().dispatch<
        { readonly id?: string; readonly all?: boolean },
        { readonly unreadCount: number }
      >({
        name: "notification.markRead",
        payload: options,
      });
      set((state) => ({
        logUnreadCount:
          typeof res?.unreadCount === "number" ? res.unreadCount : state.logUnreadCount,
        logItems: state.logItems.map((item) =>
          options.all || item.id === options.id ? { ...item, read: true } : item,
        ),
      }));
    } catch {
      // Best-effort; next refresh syncs state.
    }
  },
  async clearLog() {
    await getCoreClient().dispatch({
      name: "notification.clearLog",
      payload: {},
    });
    set({ logItems: [], logUnreadCount: 0 });
  },
  sync() {
    void get().refresh();
    void get().refreshLog();
    const unsubAttention = getCoreClient().subscribe<AttentionChangedPayload>(
      ATTENTION_CHANGED_TOPIC,
      (ev) => {
        if (ev.payload) set({ items: applyAttentionDiff(get().items, ev.payload) });
      },
    );
    const unsubLog = getCoreClient().subscribe<NotificationLogChangedPayload>(
      NOTIFICATION_LOG_CHANGED_TOPIC,
      (ev) => {
        const payload = ev.payload;
        if (!payload) return;
        set((state) => {
          let nextItems = state.logItems;
          if (payload.latest) {
            const idx = nextItems.findIndex((it) => it.id === payload.latest!.id);
            if (idx >= 0) {
              nextItems = [
                ...nextItems.slice(0, idx),
                payload.latest,
                ...nextItems.slice(idx + 1),
              ];
            } else {
              nextItems = [payload.latest, ...nextItems].slice(0, 200);
            }
          } else if (payload.total === 0) {
            nextItems = [];
          } else if (payload.unreadCount === 0) {
            nextItems = nextItems.map((it) => (it.read ? it : { ...it, read: true }));
          }
          return {
            logItems: nextItems,
            logUnreadCount: payload.unreadCount,
          };
        });
      },
    );
    return () => {
      unsubAttention();
      unsubLog();
    };
  },
}));
