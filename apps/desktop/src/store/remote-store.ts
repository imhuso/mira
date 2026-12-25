import type {
  DevicePairBeginResult,
  DevicePublicView,
  RemoteAccessStatus,
  RemoteControlApprovalPolicy,
  RemoteControlPendingBindView,
  RemoteControlStatusView,
  RemoteControlTopicsView,
  RemoteScopeTier,
  UiClient,
} from "@mira/ui-api";
import { create } from "zustand";

let coreClientGetter: (() => UiClient) | null = null;

export function setRemoteCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

export interface RemoteStoreState {
  readonly status: RemoteAccessStatus | null;
  readonly devices: readonly DevicePublicView[];
  readonly pairing: DevicePairBeginResult | null;
  readonly remoteControl: RemoteControlStatusView | null;
  /** Lane topic mapping per bound channel (channels without topic support are absent). */
  readonly remoteControlTopics: Readonly<Record<string, RemoteControlTopicsView>>;
  readonly loaded: boolean;
  fetchRemoteAll: () => Promise<void>;
  fetchRemoteControl: () => Promise<void>;
  enableRemote: (options?: {
    readonly bind?: string;
    readonly port?: number;
  }) => Promise<RemoteAccessStatus>;
  disableRemote: () => Promise<RemoteAccessStatus>;
  setRemoteConfig: (patch: {
    readonly bind?: string;
    readonly port?: number;
    readonly scopes?: RemoteScopeTier;
  }) => Promise<RemoteAccessStatus>;
  beginPairing: () => Promise<DevicePairBeginResult>;
  clearPairing: () => void;
  revokeDevice: (id: string) => Promise<DevicePublicView>;
  renameDevice: (id: string, name: string) => Promise<DevicePublicView>;
  bindRemoteControl: (
    channel: string,
  ) => Promise<RemoteControlPendingBindView>;
  unbindRemoteControl: (channel: string) => Promise<void>;
  setRemoteControlApproval: (
    approvalRemote: RemoteControlApprovalPolicy,
  ) => Promise<RemoteControlStatusView>;
  testRemoteControl: (
    channel: string,
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  syncRemoteControlTopics: (channel: string) => Promise<RemoteControlTopicsView>;
  applyRemoteStatus: (status: RemoteAccessStatus) => void;
  applyDevices: (devices: readonly DevicePublicView[]) => void;
}

export const useRemoteStore = create<RemoteStoreState>((set, get) => ({
  status: null,
  devices: [],
  pairing: null,
  remoteControl: null,
  remoteControlTopics: {},
  loaded: false,

  async fetchRemoteAll() {
    if (!coreClientGetter) return;
    try {
      const client = coreClientGetter();
      const [status, devices, remoteControl] = await Promise.all([
        client.query<Record<string, never>, RemoteAccessStatus>({
          name: "remote.status",
          params: {},
        }),
        client.query<{ includeRevoked: boolean }, readonly DevicePublicView[]>({
          name: "device.list",
          params: { includeRevoked: true },
        }),
        client
          .query<Record<string, never>, RemoteControlStatusView>({
            name: "remoteControl.status",
            params: {},
          })
          .catch(() => null),
      ]);
      set({ status, devices, remoteControl, loaded: true });
      if (remoteControl) set({ remoteControlTopics: await fetchTopics(client, remoteControl) });
    } catch {
      // Ignore transient disconnect while reconnecting
    }
  },

  async fetchRemoteControl() {
    if (!coreClientGetter) return;
    try {
      const client = coreClientGetter();
      const remoteControl = await client.query<
        Record<string, never>,
        RemoteControlStatusView
      >({
        name: "remoteControl.status",
        params: {},
      });
      set({ remoteControl, remoteControlTopics: await fetchTopics(client, remoteControl) });
    } catch {
      // Ignore transient disconnect
    }
  },

  async enableRemote(options) {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    const status = await coreClientGetter().dispatch<
      { bind?: string; port?: number },
      RemoteAccessStatus
    >({
      name: "remote.enable",
      payload: options ?? {},
    });
    set({ status, loaded: true });
    return status;
  },

  async disableRemote() {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    const status = await coreClientGetter().dispatch<
      Record<string, never>,
      RemoteAccessStatus
    >({
      name: "remote.disable",
      payload: {},
    });
    set({ status, loaded: true });
    return status;
  },

  async setRemoteConfig(patch) {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    const status = await coreClientGetter().dispatch<
      { bind?: string; port?: number; scopes?: RemoteScopeTier },
      RemoteAccessStatus
    >({
      name: "remote.set",
      payload: patch,
    });
    set({ status, loaded: true });
    return status;
  },

  async beginPairing() {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    const pairing = await coreClientGetter().dispatch<
      Record<string, never>,
      DevicePairBeginResult
    >({
      name: "device.pair.begin",
      payload: {},
    });
    set({ pairing });
    return pairing;
  },

  clearPairing() {
    set({ pairing: null });
  },

  async revokeDevice(id) {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    const revoked = await coreClientGetter().dispatch<
      { id: string },
      DevicePublicView
    >({
      name: "device.revoke",
      payload: { id },
    });
    set((prev) => ({
      devices: prev.devices.map((d) => (d.id === id ? revoked : d)),
    }));
    return revoked;
  },

  async renameDevice(id, name) {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    const updated = await coreClientGetter().dispatch<
      { id: string; name: string },
      DevicePublicView
    >({
      name: "device.rename",
      payload: { id, name },
    });
    set((prev) => ({
      devices: prev.devices.map((d) => (d.id === id ? updated : d)),
    }));
    return updated;
  },

  applyRemoteStatus(status) {
    set({ status, loaded: true });
  },

  applyDevices(devices) {
    set({ devices });
  },

  async bindRemoteControl(channel) {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    const pending = await coreClientGetter().dispatch<
      { channel: string },
      RemoteControlPendingBindView
    >({
      name: "remoteControl.bind",
      payload: { channel },
    });
    await get().fetchRemoteControl();
    return pending;
  },

  async unbindRemoteControl(channel) {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    await coreClientGetter().dispatch<{ channel: string }, { ok: boolean }>({
      name: "remoteControl.unbind",
      payload: { channel },
    });
    await get().fetchRemoteControl();
  },

  async setRemoteControlApproval(approvalRemote) {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    const remoteControl = await coreClientGetter().dispatch<
      { approvalRemote: RemoteControlApprovalPolicy },
      RemoteControlStatusView
    >({
      name: "remoteControl.set",
      payload: { approvalRemote },
    });
    set({ remoteControl });
    return remoteControl;
  },

  async testRemoteControl(channel) {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    return coreClientGetter().dispatch<
      { channel: string },
      { readonly ok: boolean; readonly error?: string }
    >({
      name: "remoteControl.test",
      payload: { channel },
    });
  },

  async syncRemoteControlTopics(channel) {
    if (!coreClientGetter) {
      throw new Error("Core client is not initialized");
    }
    const view = await coreClientGetter().dispatch<{ channel: string }, RemoteControlTopicsView>({
      name: "remoteControl.topics.sync",
      payload: { channel },
    });
    set((s) => ({ remoteControlTopics: { ...s.remoteControlTopics, [channel]: view } }));
    return view;
  },
}));

/** Topic mapping of every bound channel; a failing channel is left out rather than failing the page. */
async function fetchTopics(
  client: UiClient,
  remoteControl: RemoteControlStatusView,
): Promise<Record<string, RemoteControlTopicsView>> {
  const views = await Promise.all(
    remoteControl.channels
      .filter((ch) => ch.bound)
      .map((ch) =>
        client
          .query<{ channel: string }, RemoteControlTopicsView>({
            name: "remoteControl.topics.get",
            params: { channel: ch.channelId },
          })
          .catch(() => null),
      ),
  );
  const byChannel: Record<string, RemoteControlTopicsView> = {};
  for (const view of views) {
    if (view) byChannel[view.channel] = view;
  }
  return byChannel;
}
