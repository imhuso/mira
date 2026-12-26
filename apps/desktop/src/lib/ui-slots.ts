import type { UiSlotKind } from "@mira/ui-api";
import type { ComponentType } from "react";

export interface UiSlotRendererEntry {
  readonly id: string;
  readonly pluginId: string;
  readonly slot: UiSlotKind;
  readonly title: string;
  readonly order?: number;
  readonly Component: ComponentType<Record<string, unknown>>;
}

type Listener = () => void;

const entries = new Map<string, UiSlotRendererEntry>();
const listeners = new Set<Listener>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Isolate listener errors
    }
  }
}

export function registerSlotRenderer(entry: UiSlotRendererEntry): () => void {
  entries.set(entry.id, entry);
  notify();
  return () => {
    if (entries.get(entry.id) === entry) {
      entries.delete(entry.id);
      notify();
    }
  };
}

export function unregisterPluginSlots(pluginId: string): void {
  let changed = false;
  for (const [id, entry] of entries) {
    if (entry.pluginId === pluginId) {
      entries.delete(id);
      changed = true;
    }
  }
  if (changed) notify();
}

export function getSlotRenderers(slot: UiSlotKind): readonly UiSlotRendererEntry[] {
  return Array.from(entries.values())
    .filter((e) => e.slot === slot)
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

export function subscribeSlotRegistry(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearSlotRegistry(): void {
  entries.clear();
  notify();
}
