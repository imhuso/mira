import { create } from "zustand";
import { useCommandAllowed } from "../../../lib/use-command-allowed.ts";
import type { AutopilotMode } from "../../../store/autopilot-store.ts";
import { isDraftSessionId, useSessionStore } from "../../../store/session-store.ts";

export type HostingMode = "standard" | "full";

export interface HostingStartRequest {
  readonly mode: HostingMode;
  /** Project the flow was opened from; defaults to the active project. */
  readonly projectPath?: string;
  /** Full-hosting settings to begin with instead of the defaults. */
  readonly initial?: {
    readonly batchSize: number;
    readonly mode: AutopilotMode;
    readonly confirmBatches?: boolean;
    readonly driver?: string;
  };
}

interface HostingEntryState {
  readonly request: HostingStartRequest | null;
  open(request: HostingStartRequest): void;
  close(): void;
}

/** The one start flow, shared by every hosting entry. */
export const useHostingEntryStore = create<HostingEntryState>((set) => ({
  request: null,
  open: (request) => set({ request }),
  close: () => set({ request: null }),
}));

/** From a session the flow starts on standard hosting, elsewhere on full hosting. */
export function openHostingFlow(): void {
  const sessionId = useSessionStore.getState().activeSessionId;
  useHostingEntryStore
    .getState()
    .open({ mode: sessionId && !isDraftSessionId(sessionId) ? "standard" : "full" });
}

/** Hosting kinds this device may start; entries are hidden when neither works. */
export function useAllowedHostingModes(): { readonly standard: boolean; readonly full: boolean } {
  const standard = useCommandAllowed("unattended.set");
  const full = useCommandAllowed("autopilot.start");
  return { standard, full };
}
