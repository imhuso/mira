import { create } from "zustand";

/** Page the settings panel should show, asked for from outside it. */
export interface AutomationPanelRequest {
  /** Project the panel must be showing; `null` = the global panel. */
  readonly projectPath: string | null;
  readonly view:
    | { readonly kind: "list" }
    | { readonly kind: "create" }
    | { readonly kind: "detail"; readonly automationId: string };
}

interface AutomationQuickState {
  readonly open: boolean;
  /** Element that opened the popover when it was not the popover's own trigger. */
  readonly returnFocus: HTMLElement | null;
  readonly panelRequest: AutomationPanelRequest | null;
  setOpen(open: boolean, returnFocus?: HTMLElement | null): void;
  requestPanel(request: AutomationPanelRequest): void;
  clearPanelRequest(): void;
}

/**
 * Automation view state shared across surfaces: the top-bar popover (its own trigger and the
 * overflow menu open it) and the settings panel it hands creating and editing over to.
 */
export const useAutomationQuickStore = create<AutomationQuickState>((set) => ({
  open: false,
  returnFocus: null,
  panelRequest: null,
  setOpen: (open, returnFocus = null) => set(open ? { open, returnFocus } : { open }),
  requestPanel: (panelRequest) => set({ panelRequest }),
  clearPanelRequest: () => set({ panelRequest: null }),
}));
