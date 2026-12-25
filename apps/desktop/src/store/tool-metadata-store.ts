import type { ToolDisplayMetadata } from "@mira/tool-api";
import type { UiClient } from "@mira/ui-api";
import { create } from "zustand";

let coreClientGetter: (() => UiClient) | null = null;

export function setToolMetadataCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

export interface ToolMetadataEntry {
  readonly name: string;
  readonly title?: string;
  readonly display?: ToolDisplayMetadata;
}

interface RawEffectiveToolItem {
  readonly name?: unknown;
  readonly title?: unknown;
  readonly display?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ToolMetadataState {
  readonly byName: Readonly<Record<string, ToolMetadataEntry>>;
  readonly loaded: boolean;
  readonly loading: boolean;
  fetchTools: () => Promise<void>;
  setTools: (entries: readonly ToolMetadataEntry[]) => void;
}

export const useToolMetadataStore = create<ToolMetadataState>((set, get) => ({
  byName: {},
  loaded: false,
  loading: false,

  setTools: (entries) => {
    const next: Record<string, ToolMetadataEntry> = {};
    for (const entry of entries) {
      const key = entry.name.trim().toLowerCase();
      if (!key) continue;
      next[key] = entry;
    }
    set({ byName: next, loaded: true });
  },

  fetchTools: async () => {
    if (get().loading || !coreClientGetter) return;
    set({ loading: true });
    try {
      const result = await coreClientGetter().dispatch({
        name: "tools.list",
        payload: {},
      });
      if (!Array.isArray(result)) {
        set({ loading: false });
        return;
      }
      const next: Record<string, ToolMetadataEntry> = {};
      for (const raw of result as RawEffectiveToolItem[]) {
        if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) {
          continue;
        }
        const key = raw.name.trim().toLowerCase();
        const title =
          typeof raw.title === "string" && raw.title.trim()
            ? raw.title.trim()
            : undefined;
        const display = isRecord(raw.display)
          ? (raw.display as ToolDisplayMetadata)
          : undefined;
        if (!title && !display) continue;
        next[key] = {
          name: raw.name.trim(),
          ...(title ? { title } : {}),
          ...(display ? { display } : {}),
        };
      }
      set({ byName: next, loaded: true, loading: false });
    } catch {
      set({ loading: false });
    }
  },
}));
