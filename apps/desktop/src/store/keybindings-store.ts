import type {
  KeybindingActionId,
  KeybindingsMap,
  ShortcutBindingView,
  UiClient,
} from "@mira/ui-api";
import { create } from "zustand";
import { DEFAULT_KEYBINDINGS, KEYBINDING_ACTION_ORDER } from "../lib/keybindings.ts";

let coreClientGetter: (() => UiClient) | null = null;

export function setKeybindingsCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

interface KeybindingsState {
  readonly bindings: Readonly<Record<KeybindingActionId, string>>;
  readonly loaded: boolean;
  fetchShortcuts: () => Promise<void>;
  setShortcut: (action: KeybindingActionId, binding: string) => Promise<void>;
  resetShortcut: (action?: KeybindingActionId) => Promise<void>;
  applyRemoteKeybindings: (next: KeybindingsMap) => void;
}

function mergeWithDefaults(
  overrides?: KeybindingsMap | null,
): Readonly<Record<KeybindingActionId, string>> {
  const merged: Record<KeybindingActionId, string> = { ...DEFAULT_KEYBINDINGS };
  if (overrides) {
    for (const action of KEYBINDING_ACTION_ORDER) {
      const val = overrides[action];
      // Empty means Core left the action unbound.
      if (typeof val === "string") {
        merged[action] = val.trim();
      }
    }
  }
  return merged;
}

function viewsToMap(
  views: readonly ShortcutBindingView[],
): Readonly<Record<KeybindingActionId, string>> {
  const merged: Record<KeybindingActionId, string> = { ...DEFAULT_KEYBINDINGS };
  for (const item of views) {
    if (item.action in merged && typeof item.binding === "string") {
      merged[item.action] = item.binding;
    }
  }
  return merged;
}

export const useKeybindingsStore = create<KeybindingsState>((set) => ({
  bindings: { ...DEFAULT_KEYBINDINGS },
  loaded: false,

  async fetchShortcuts() {
    if (!coreClientGetter) return;
    try {
      const res = await coreClientGetter().query<
        Record<string, never>,
        { shortcuts?: readonly ShortcutBindingView[] }
      >({
        name: "shortcut.list",
        params: {},
      });
      if (Array.isArray(res?.shortcuts)) {
        set({ bindings: viewsToMap(res.shortcuts), loaded: true });
      }
    } catch {
      // Keep built-in defaults when disconnected or in lightweight test harnesses.
    }
  },

  async setShortcut(action, binding) {
    set((s) => ({
      bindings: { ...s.bindings, [action]: binding },
    }));
    if (!coreClientGetter) return;
    try {
      const res = await coreClientGetter().dispatch<
        { action: KeybindingActionId; binding: string },
        { shortcuts?: readonly ShortcutBindingView[] }
      >({
        name: "shortcut.set",
        payload: { action, binding },
      });
      if (Array.isArray(res?.shortcuts)) {
        set({ bindings: viewsToMap(res.shortcuts), loaded: true });
      }
    } catch {
      void useKeybindingsStore.getState().fetchShortcuts();
    }
  },

  async resetShortcut(action) {
    set((s) => ({
      bindings: action
        ? { ...s.bindings, [action]: DEFAULT_KEYBINDINGS[action] }
        : { ...DEFAULT_KEYBINDINGS },
    }));
    if (!coreClientGetter) return;
    try {
      const res = await coreClientGetter().dispatch<
        { action?: KeybindingActionId },
        { shortcuts?: readonly ShortcutBindingView[] }
      >({
        name: "shortcut.reset",
        payload: action ? { action } : {},
      });
      if (Array.isArray(res?.shortcuts)) {
        set({ bindings: viewsToMap(res.shortcuts), loaded: true });
      }
    } catch {
      void useKeybindingsStore.getState().fetchShortcuts();
    }
  },

  applyRemoteKeybindings(next) {
    set({ bindings: mergeWithDefaults(next), loaded: true });
  },
}));
