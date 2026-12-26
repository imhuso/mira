import type { UiClient, UpdateChannel, UpdateStatus } from "@mira/ui-api";
import { create } from "zustand";

let coreClientGetter: (() => UiClient) | null = null;

export function setUpdateCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

function client(): UiClient {
  if (!coreClientGetter) throw new Error("Mira Core is not connected");
  return coreClientGetter();
}

export interface UpdateStoreState {
  readonly status: UpdateStatus | null;
  /** Resolves to whether Core answered. */
  fetchUpdate: () => Promise<boolean>;
  checkUpdate: () => Promise<void>;
  installUpdate: (options: { readonly allowDowngrade: boolean }) => Promise<void>;
  switchUpdateNow: () => Promise<void>;
  setUpdateChannel: (channel: UpdateChannel) => Promise<void>;
  setUpdateAutoCheck: (enabled: boolean) => Promise<void>;
  applyStatus: (status: UpdateStatus) => void;
}

export const useUpdateStore = create<UpdateStoreState>((set) => {
  const dispatch = async (name: string, payload: Record<string, unknown>): Promise<void> => {
    set({ status: await client().dispatch<Record<string, unknown>, UpdateStatus>({ name, payload }) });
  };
  return {
    status: null,
    async fetchUpdate() {
      try {
        set({
          status: await client().query<Record<string, never>, UpdateStatus>({
            name: "update.status",
            params: {},
          }),
        });
        return true;
      } catch {
        // Ignore transient disconnect errors while Core is restarting.
        return false;
      }
    },
    checkUpdate: () => dispatch("update.check", {}),
    installUpdate: (options) => dispatch("update.install", { ...options }),
    switchUpdateNow: () => dispatch("update.switchNow", {}),
    setUpdateChannel: (channel) => dispatch("update.channel", { channel }),
    setUpdateAutoCheck: (enabled) => dispatch("update.autoCheck", { enabled }),
    applyStatus: (status) => set({ status }),
  };
});
