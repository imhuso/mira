import type {
  SecretaryBoardSnapshot,
  SecretaryConfigView,
  SecretaryHistoryItem,
  SecretaryProposalView,
  SecretaryStatusView,
  UiClient,
} from "@mira/ui-api";
import { create } from "zustand";
import { LAYOUT_WIDE_MIN } from "../lib/layout-mode.ts";
import type { SessionSummary } from "./session/types.ts";

let coreClientGetter: (() => UiClient) | null = null;
// Coalesces overlapping board fetches (open + `secretary.changed` bursts) into one
// in-flight request plus at most one trailing refresh.
let boardInflight: Promise<SecretaryBoardSnapshot | null> | null = null;
let boardStale = false;
let historyInflight: Promise<readonly SecretaryHistoryItem[]> | null = null;
let historyStale = false;
let statusRequest = 0;
let statusLatest: Promise<boolean> = Promise.resolve(false);

export const SECRETARY_WORKBENCH_PREF_KEY = "mira.secretary.workbenchOpen";
const EMPTY_SECRETARY_HISTORY: readonly SecretaryHistoryItem[] = [];

export function readStoredSecretaryWorkbenchPref(): boolean | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(SECRETARY_WORKBENCH_PREF_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return null;
  } catch {
    return null;
  }
}

function writeStoredSecretaryWorkbenchPref(open: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(SECRETARY_WORKBENCH_PREF_KEY, open ? "1" : "0");
  } catch {
    // Ignore storage errors (e.g. private browsing / isolated tests).
  }
}

function detectInitialOverlayViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    return !window.matchMedia(`(min-width: ${LAYOUT_WIDE_MIN}px)`).matches;
  }
  return false;
}

/**
 * Pure resolution rule for the Secretary Workbench panel:
 * - On overlay / compact / medium viewports (`isOverlay === true`), the panel is a floating
 *   drawer or bottom sheet covering the conversation, so it defaults to closed (`false`)
 *   and only opens when explicitly toggled by the user in the current overlay view.
 * - On wide docked desktop viewports (`isOverlay === false`), it defaults to open (`true`)
 *   and respects the user's remembered manual toggle (`userPref`).
 */
export function resolveSecretaryWorkbenchOpen(input: {
  readonly isOverlay: boolean;
  readonly userPref: boolean | null;
  readonly overlayManualOpen?: boolean;
}): boolean {
  if (input.isOverlay) {
    return Boolean(input.overlayManualOpen);
  }
  return input.userPref ?? true;
}

export function setSecretaryCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

export interface SecretaryStoreState {
  /** Whether the secretary plugin is installed and enabled; `null` until Core answers. */
  readonly enabled: boolean | null;
  fetchStatus: () => Promise<boolean>;
  readonly board: SecretaryBoardSnapshot | null;
  readonly loaded: boolean;
  readonly history: readonly SecretaryHistoryItem[];
  readonly historyLoaded: boolean;
  readonly historyLoading: boolean;
  readonly resumingSessionId: string | null;
  readonly workbenchOpen: boolean;
  readonly isOverlayViewport: boolean;
  readonly userWorkbenchPref: boolean | null;
  readonly overlayManualOpen: boolean;
  readonly busyProposalId: string | null;
  syncViewportOverlay: (isOverlay: boolean) => void;
  setWorkbenchOpen: (open: boolean) => void;
  toggleWorkbench: () => void;
  fetchBoard: () => Promise<SecretaryBoardSnapshot | null>;
  fetchHistory: (limit?: number) => Promise<readonly SecretaryHistoryItem[]>;
  handleSecretaryChanged: () => void;
  /** Conversation that stays open until the busy secretary can switch; null when none waits. */
  readonly switchPendingFrom: string | null;
  clearSwitchPending: () => void;
  openSecretarySession: (options?: {
    readonly createNew?: boolean;
    readonly interrupt?: boolean;
  }) => Promise<string | null>;
  /** Returns the current conversation instead while `switchPendingFrom` is set. */
  resumeSecretarySession: (
    sessionId: string,
    options?: { readonly interrupt?: boolean },
  ) => Promise<SessionSummary | null>;
  acceptProposal: (id: string) => Promise<void>;
  rejectProposal: (id: string) => Promise<void>;
  updateSecretaryConfig: (patch: {
    readonly trustedProjects?: readonly string[];
    readonly maxRunning?: number;
    readonly driverModel?: string;
  }) => Promise<SecretaryConfigView | null>;
  revokeGrant: (sessionId: string) => Promise<void>;
  /** Makes the secretary forget a requirement or task. */
  removeNote: (id: string) => Promise<void>;
}

function createInitialWorkbenchState() {
  const isOverlayViewport = detectInitialOverlayViewport();
  const userWorkbenchPref = readStoredSecretaryWorkbenchPref();
  return {
    isOverlayViewport,
    userWorkbenchPref,
    overlayManualOpen: false,
    workbenchOpen: resolveSecretaryWorkbenchOpen({
      isOverlay: isOverlayViewport,
      userPref: userWorkbenchPref,
      overlayManualOpen: false,
    }),
  };
}

export const useSecretaryStore = create<SecretaryStoreState>((set, get) => ({
  enabled: null,

  fetchStatus() {
    const getClient = coreClientGetter;
    if (!getClient) return Promise.resolve(get().enabled === true);
    const request = ++statusRequest;
    const run = async (): Promise<boolean> => {
      let enabled = false;
      try {
        const status = await getClient().query<
          Record<string, never>,
          SecretaryStatusView
        >({ name: "secretary.status", params: {} });
        enabled = status?.enabled === true;
      } catch {
        // A Core that cannot answer has no secretary to offer.
      }
      // A newer request supersedes this answer; resolve with its result.
      if (request !== statusRequest) return statusLatest;
      set(
        enabled
          ? { enabled }
          : {
              enabled,
              board: null,
              loaded: false,
              history: EMPTY_SECRETARY_HISTORY,
              historyLoaded: false,
            },
      );
      return enabled;
    };
    statusLatest = run();
    return statusLatest;
  },

  board: null,
  loaded: false,
  history: EMPTY_SECRETARY_HISTORY,
  historyLoaded: false,
  historyLoading: false,
  resumingSessionId: null,
  ...createInitialWorkbenchState(),
  busyProposalId: null,

  syncViewportOverlay(isOverlay) {
    set((s) => {
      if (s.isOverlayViewport === isOverlay) return s;
      const overlayManualOpen = false;
      return {
        isOverlayViewport: isOverlay,
        overlayManualOpen,
        workbenchOpen: resolveSecretaryWorkbenchOpen({
          isOverlay,
          userPref: s.userWorkbenchPref,
          overlayManualOpen,
        }),
      };
    });
  },

  setWorkbenchOpen(open) {
    const s = get();
    if (s.isOverlayViewport) {
      set({
        overlayManualOpen: open,
        workbenchOpen: open,
      });
      return;
    }
    writeStoredSecretaryWorkbenchPref(open);
    set({
      userWorkbenchPref: open,
      workbenchOpen: open,
    });
  },

  toggleWorkbench() {
    get().setWorkbenchOpen(!get().workbenchOpen);
  },

  async fetchBoard() {
    const getClient = coreClientGetter;
    if (!getClient) return null;
    if (boardInflight) {
      boardStale = true;
      return boardInflight;
    }
    const run = async (): Promise<SecretaryBoardSnapshot | null> => {
      let board: SecretaryBoardSnapshot | null = null;
      do {
        boardStale = false;
        try {
          board = await getClient().query<
            Record<string, never>,
            SecretaryBoardSnapshot
          >({
            name: "secretary.board",
            params: {},
          });
          set({ board, loaded: true });
        } catch {
          board = null;
        }
      } while (boardStale);
      return board;
    };
    boardInflight = run().finally(() => {
      boardInflight = null;
    });
    return boardInflight;
  },

  async fetchHistory(limit) {
    const getClient = coreClientGetter;
    if (!getClient) return EMPTY_SECRETARY_HISTORY;
    if (historyInflight) {
      historyStale = true;
      return historyInflight;
    }
    set({ historyLoading: true });
    const run = async (): Promise<readonly SecretaryHistoryItem[]> => {
      let items: readonly SecretaryHistoryItem[] = get().history;
      do {
        historyStale = false;
        try {
          const res = await getClient().query<
            { limit?: number },
            readonly SecretaryHistoryItem[]
          >({
            name: "secretary.history",
            params: limit !== undefined ? { limit } : {},
          });
          items = Array.isArray(res) ? res : EMPTY_SECRETARY_HISTORY;
          set({
            history: items,
            historyLoaded: true,
            historyLoading: false,
          });
        } catch (err) {
          set({ historyLoading: false });
          throw err;
        }
      } while (historyStale);
      return items;
    };
    historyInflight = run().finally(() => {
      historyInflight = null;
    });
    return historyInflight;
  },

  handleSecretaryChanged() {
    void get()
      .fetchStatus()
      .then((enabled) => {
        if (!enabled) return;
        void get().fetchBoard();
        if (get().historyLoaded) {
          void get()
            .fetchHistory()
            .catch(() => {});
        }
      });
  },

  switchPendingFrom: null,

  clearSwitchPending() {
    set({ switchPendingFrom: null });
  },

  async openSecretarySession(options) {
    if (!coreClientGetter) return null;
    const res = await coreClientGetter().dispatch<
      { new?: boolean; interrupt?: boolean },
      { sessionId: string; switchPending?: boolean }
    >({
      name: "secretary.open",
      payload: options?.createNew
        ? { new: true, ...(options.interrupt ? { interrupt: true } : {}) }
        : {},
    });
    if (options?.createNew) {
      set({ switchPendingFrom: res.switchPending ? res.sessionId : null });
    }
    void get().fetchBoard();
    if (get().historyLoaded) {
      void get()
        .fetchHistory()
        .catch(() => {});
    }
    // Never force `workbenchOpen: true` on session entry — small/overlay viewports stay
    // closed so the panel does not cover the conversation, and wide viewports respect
    // the user's saved manual toggle.
    set((s) => ({
      workbenchOpen: resolveSecretaryWorkbenchOpen({
        isOverlay: s.isOverlayViewport,
        userPref: s.userWorkbenchPref,
        overlayManualOpen: s.overlayManualOpen,
      }),
    }));
    return res.sessionId;
  },

  async resumeSecretarySession(sessionId, options) {
    if (!coreClientGetter) return null;
    set({ resumingSessionId: sessionId });
    try {
      const res = await coreClientGetter().dispatch<
        { sessionId: string; interrupt?: boolean },
        { sessionId: string; session?: SessionSummary; switchPending?: boolean }
      >({
        name: "secretary.resume",
        payload: { sessionId, ...(options?.interrupt ? { interrupt: true } : {}) },
      });
      set({ switchPendingFrom: res.switchPending ? res.sessionId : null });
      if (res.switchPending) return res.session ?? null;
      set((s) => ({
        history:
          s.history.length > 0
            ? s.history.map((item) =>
                item.id === sessionId
                  ? {
                      ...item,
                      active: true,
                      archived: false,
                      lastActiveAt: res.session?.lastActiveAt ?? Date.now(),
                    }
                  : item.active
                    ? { ...item, active: false, archived: true }
                    : item,
              )
            : s.history,
      }));
      void get().fetchBoard();
      if (get().historyLoaded) {
        void get()
          .fetchHistory()
          .catch(() => {});
      }
      return res.session ?? null;
    } finally {
      set({ resumingSessionId: null });
    }
  },

  async acceptProposal(id) {
    if (!coreClientGetter) return;
    set({ busyProposalId: id });
    try {
      await coreClientGetter().dispatch<
        { id: string },
        { proposal: SecretaryProposalView }
      >({
        name: "secretary.proposal.accept",
        payload: { id },
      });
      await get().fetchBoard();
    } finally {
      set({ busyProposalId: null });
    }
  },

  async rejectProposal(id) {
    if (!coreClientGetter) return;
    set({ busyProposalId: id });
    try {
      await coreClientGetter().dispatch<
        { id: string },
        { proposal: SecretaryProposalView }
      >({
        name: "secretary.proposal.reject",
        payload: { id },
      });
      await get().fetchBoard();
    } finally {
      set({ busyProposalId: null });
    }
  },

  async updateSecretaryConfig(patch) {
    if (!coreClientGetter) return null;
    const before = get().board;
    // Optimistic: reflect the toggle immediately, roll back if Core rejects it.
    if (before && patch.trustedProjects !== undefined) {
      set({
        board: {
          ...before,
          config: { ...before.config, trustedProjects: [...patch.trustedProjects] },
        },
      });
    }
    try {
      const config = await coreClientGetter().dispatch<
        {
          trustedProjects?: readonly string[];
          maxRunning?: number;
          driverModel?: string;
        },
        SecretaryConfigView
      >({
        name: "secretary.set",
        payload: patch,
      });
      set((prev) => ({
        board: prev.board ? { ...prev.board, config } : prev.board,
      }));
      return config;
    } catch (err) {
      set((prev) => ({
        board:
          prev.board && before ? { ...prev.board, config: before.config } : prev.board,
      }));
      throw err;
    }
  },

  async revokeGrant(sessionId) {
    if (!coreClientGetter) return;
    await coreClientGetter().dispatch<{ sessionId: string }, unknown>({
      name: "secretary.revoke",
      payload: { sessionId },
    });
    await get().fetchBoard();
  },

  async removeNote(id) {
    if (!coreClientGetter) return;
    await coreClientGetter().dispatch<{ id: string }, unknown>({
      name: "secretary.note.remove",
      payload: { id },
    });
    await get().fetchBoard();
  },
}));

export function resetSecretaryStore(options?: {
  readonly isOverlay?: boolean;
}): void {
  boardInflight = null;
  boardStale = false;
  historyInflight = null;
  historyStale = false;
  const isOverlayViewport =
    options?.isOverlay !== undefined
      ? options.isOverlay
      : detectInitialOverlayViewport();
  const userWorkbenchPref = readStoredSecretaryWorkbenchPref();
  statusRequest++;
  statusLatest = Promise.resolve(false);
  useSecretaryStore.setState({
    enabled: null,
    board: null,
    loaded: false,
    history: EMPTY_SECRETARY_HISTORY,
    historyLoaded: false,
    historyLoading: false,
    resumingSessionId: null,
    isOverlayViewport,
    userWorkbenchPref,
    overlayManualOpen: false,
    workbenchOpen: resolveSecretaryWorkbenchOpen({
      isOverlay: isOverlayViewport,
      userPref: userWorkbenchPref,
      overlayManualOpen: false,
    }),
    busyProposalId: null,
  });
}
