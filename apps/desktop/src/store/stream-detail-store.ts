import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useSettingsStore } from "./settings-store.ts";

interface SessionDetailState {
  /** Session-level choice; undefined follows the default display setting. */
  readonly detailed?: boolean;
  /** Blocks the user opened or closed individually since the last bulk toggle. */
  readonly items: Readonly<Record<string, boolean>>;
}

interface StreamDetailStore {
  readonly sessions: Readonly<Record<string, SessionDetailState>>;
  setItemOpen(sessionKey: string, itemId: string, open: boolean): void;
  setDetailed(sessionKey: string, detailed: boolean): void;
}

const NO_ITEMS: Readonly<Record<string, boolean>> = {};

/**
 * View-only disclosure state of the message stream, kept per session outside the
 * component tree so it survives virtualized rows unmounting and session switches.
 */
export const useStreamDetailStore = create<StreamDetailStore>((set) => ({
  sessions: {},
  setItemOpen(sessionKey, itemId, open) {
    set((s) => {
      const prev = s.sessions[sessionKey];
      return {
        sessions: {
          ...s.sessions,
          [sessionKey]: {
            ...prev,
            items: { ...(prev?.items ?? NO_ITEMS), [itemId]: open },
          },
        },
      };
    });
  },
  setDetailed(sessionKey, detailed) {
    // A bulk toggle applies to everything, so individual choices start over. Expanding
    // keeps what is already open: some blocks never open on their own in detailed mode.
    set((s) => {
      const items = detailed
        ? Object.fromEntries(
            Object.entries(s.sessions[sessionKey]?.items ?? NO_ITEMS).filter(([, open]) => open),
          )
        : NO_ITEMS;
      return { sessions: { ...s.sessions, [sessionKey]: { detailed, items } } };
    });
  },
}));

export function isSessionDetailed(sessionKey: string): boolean {
  return (
    useStreamDetailStore.getState().sessions[sessionKey]?.detailed ??
    !useSettingsStore.getState().compactStream
  );
}

export function toggleSessionDetailed(sessionKey: string): void {
  useStreamDetailStore
    .getState()
    .setDetailed(sessionKey, !isSessionDetailed(sessionKey));
}

/** Individual choices of the blocks whose id starts with `prefix`, keyed by the rest of the id. */
export function useSessionItemsByPrefix(
  sessionKey: string,
  prefix: string,
): Readonly<Record<string, boolean>> {
  return useStreamDetailStore(
    useShallow((s) => {
      const items = s.sessions[sessionKey]?.items;
      if (!items) return NO_ITEMS;
      const own: Record<string, boolean> = {};
      for (const id in items) {
        if (id.startsWith(prefix)) own[id.slice(prefix.length)] = items[id]!;
      }
      return own;
    }),
  );
}

export function useSessionDetailed(sessionKey: string): boolean {
  const own = useStreamDetailStore((s) => s.sessions[sessionKey]?.detailed);
  const compactByDefault = useSettingsStore((s) => s.compactStream);
  return own ?? !compactByDefault;
}
