import { copyText } from "../../lib/clipboard.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import type {
  DevicePlatform,
  DevicePublicView,
  RemoteControlChannelView,
  RemoteScopeTier,
} from "@mira/ui-api";
import {
  Check,
  ChevronRight,
  Copy,
  Laptop,
  Pencil,
  QrCode,
  RotateCcw,
  Settings2,
  Smartphone,
  Terminal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { isRemoteShell } from "../../lib/core-client.ts";
import { useCommandsAllowed } from "../../lib/use-command-allowed.ts";
import { useRemoteStore } from "../../store/remote-store.ts";
import { useSecretaryStore } from "../../store/secretary-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Select, type SelectOption } from "../ui/select.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import {
  ChannelBindDialog,
  ChannelIcon,
  DevicePairDialog,
  startChannelBind,
} from "./RemoteBindDialogs.tsx";

const DEFAULT_REMOTE_PORT = 43192;
const PLUGIN_ADD_COMMAND = "mira plugin add <source>";

function PlatformGlyph({ platform }: { readonly platform: DevicePlatform }) {
  if (platform === "ios") {
    return (
      <Smartphone
        className="size-4 shrink-0 text-[var(--fg-muted)]"
        strokeWidth={1.5}
      />
    );
  }
  if (platform === "macos") {
    return (
      <Laptop
        className="size-4 shrink-0 text-[var(--fg-muted)]"
        strokeWidth={1.5}
      />
    );
  }
  return (
    <Terminal
      className="size-4 shrink-0 text-[var(--fg-muted)]"
      strokeWidth={1.5}
    />
  );
}

function resolveChannelStatusTone(ch: RemoteControlChannelView): StatusTone {
  if (ch.reauthRequired) return "error";
  if (ch.bound) {
    return ch.pushReachable ? "ok" : "waiting";
  }
  return "idle";
}

export function RemoteSettingsTab({
  expandAdvancedNonce,
}: {
  readonly expandAdvancedNonce?: number;
} = {}) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const openPluginSettings = useSettingsStore((s) => s.openPluginSettings);

  // Remote device tokens may lack these scopes; hide instead of dead buttons.
  const canManageListener = useCommandsAllowed(["remote.enable", "remote.set"]);
  const canManageDevices = useCommandsAllowed(["device.pair.begin", "device.revoke"]);
  const canManageIm = useCommandsAllowed(["remoteControl.bind", "plugin.enable"]);
  const canSyncTopics = useCommandsAllowed(["remoteControl.topics.sync"]);
  const status = useRemoteStore((s) => s.status);
  const devices = useRemoteStore((s) => s.devices);
  const pairing = useRemoteStore((s) => s.pairing);
  const remoteControl = useRemoteStore((s) => s.remoteControl);
  const remoteControlTopics = useRemoteStore((s) => s.remoteControlTopics);
  const fetchRemoteAll = useRemoteStore((s) => s.fetchRemoteAll);
  const fetchRemoteControl = useRemoteStore((s) => s.fetchRemoteControl);
  const enableRemote = useRemoteStore((s) => s.enableRemote);
  const disableRemote = useRemoteStore((s) => s.disableRemote);
  const setRemoteConfig = useRemoteStore((s) => s.setRemoteConfig);
  const beginPairing = useRemoteStore((s) => s.beginPairing);
  const revokeDevice = useRemoteStore((s) => s.revokeDevice);
  const renameDevice = useRemoteStore((s) => s.renameDevice);
  const secretaryEnabled = useSecretaryStore((s) => s.enabled === true);
  const unbindRemoteControl = useRemoteStore((s) => s.unbindRemoteControl);
  const setRemoteControlApproval = useRemoteStore(
    (s) => s.setRemoteControlApproval,
  );
  const testRemoteControl = useRemoteStore((s) => s.testRemoteControl);
  const syncRemoteControlTopics = useRemoteStore((s) => s.syncRemoteControlTopics);

  const [networkAdvancedOpen, setNetworkAdvancedOpen] = useState(false);
  const [portInput, setPortInput] = useState(String(DEFAULT_REMOTE_PORT));
  const [busy, setBusy] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [pairDialogOpen, setPairDialogOpen] = useState(false);
  const [autoEnabledForPair, setAutoEnabledForPair] = useState(false);
  const [activeImBindChannelId, setActiveImBindChannelId] = useState<
    string | null
  >(null);

  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [editingDeviceName, setEditingDeviceName] = useState("");
  const [revokeTarget, setRevokeTarget] = useState<DevicePublicView | null>(
    null,
  );
  const [unbindTarget, setUnbindTarget] =
    useState<RemoteControlChannelView | null>(null);

  useEffect(() => {
    if (expandAdvancedNonce) {
      setNetworkAdvancedOpen(true);
    }
  }, [expandAdvancedNonce]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    void fetchRemoteAll();
    const client = getCoreClient();
    if (!client) return;
    return client.onEvent((ev) => {
      if (ev.topic === "channel.updated" || ev.topic === "plugin.updated") {
        void fetchRemoteControl();
      }
    });
  }, [connectionState, fetchRemoteAll, fetchRemoteControl]);

  useEffect(() => {
    if (status) {
      setPortInput(String(status.port));
    }
  }, [status]);

  const activeDevices = useMemo(
    () => devices.filter((d) => d.revokedAt === undefined),
    [devices],
  );
  const revokedDevices = useMemo(
    () => devices.filter((d) => d.revokedAt !== undefined),
    [devices],
  );

  const bindOptions = useMemo<readonly SelectOption[]>(() => {
    const opts: SelectOption[] = [
      {
        value: "auto",
        label: t("settings.remote.bindOptionAuto"),
        ...(status?.tailscaleIp
          ? {
              description: t("settings.remote.bindOptionAutoTailscaleDesc", {
                ip: status.tailscaleIp,
              }),
            }
          : { description: t("settings.remote.bindOptionAutoDesc") }),
      },
    ];
    const seen = new Set<string>(["auto"]);
    const ipv4Candidates = (status?.candidates ?? [])
      .filter(
        (c) =>
          c.family === "IPv4" &&
          !(c.name.startsWith("bridge") && c.address.endsWith(".0")),
      )
      .slice()
      .sort((a, b) => {
        const rank = (x: typeof a) =>
          x.tailscale ? 0 : x.name.startsWith("en") ? 1 : 2;
        return rank(a) - rank(b);
      });
    for (const c of ipv4Candidates) {
      if (seen.has(c.address)) continue;
      seen.add(c.address);
      opts.push({
        value: c.address,
        label: c.tailscale
          ? `${c.address} · Tailscale`
          : `${c.address} · ${c.name}`,
      });
    }
    if (!seen.has("127.0.0.1")) {
      seen.add("127.0.0.1");
      opts.push({
        value: "127.0.0.1",
        label: t("settings.remote.bindOptionLoopback"),
      });
    }
    if (status?.configuredBind && !seen.has(status.configuredBind)) {
      opts.push({
        value: status.configuredBind,
        label: status.configuredBind,
      });
    }
    return opts;
  }, [status, t]);

  const markCopied = useCallback((key: string, text: string) => {
    void copyText(text)
      .then(() => {
        setCopiedKey(key);
        window.setTimeout(() => {
          setCopiedKey((prev) => (prev === key ? null : prev));
        }, 1500);
      })
      .catch(() => {});
  }, []);

  const handleToggleEnabled = async (next: boolean) => {
    setBusy("toggle");
    try {
      if (next) {
        await enableRemote();
        toast.success(t("settings.remote.enabledToast"));
      } else {
        await disableRemote();
        toast.message(t("settings.remote.disabledToast"));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleBindChange = async (nextBind: string) => {
    if (!status || nextBind === status.configuredBind) return;
    setBusy("bind");
    try {
      await setRemoteConfig({ bind: nextBind });
      toast.success(t("settings.remote.savedToast"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleCommitPort = async (overridePort?: number) => {
    if (!status) return;
    const raw =
      overridePort !== undefined ? String(overridePort) : portInput.trim();
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      toast.error(t("settings.remote.invalidPort"));
      setPortInput(String(status.port));
      return;
    }
    if (parsed === status.port) {
      setPortInput(String(status.port));
      return;
    }
    setBusy("port");
    try {
      await setRemoteConfig({ port: parsed });
      toast.success(t("settings.remote.savedToast"));
    } catch (err) {
      setPortInput(String(status.port));
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleScopeChange = async (next: RemoteScopeTier) => {
    if (!status || status.scopes === next) return;
    setBusy("scopes");
    try {
      await setRemoteConfig({ scopes: next });
      toast.success(t("settings.remote.savedToast"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleGenerateDeviceQr = useCallback(async () => {
    try {
      await beginPairing();
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  }, [beginPairing]);

  const handleOpenPairDialog = async () => {
    setBusy("pair");
    let didAutoEnable = false;
    try {
      if (!status?.enabled) {
        await enableRemote();
        didAutoEnable = true;
      }
      setAutoEnabledForPair(didAutoEnable);
      setPairDialogOpen(true);
      await beginPairing();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleCommitDeviceRename = async (dev: DevicePublicView) => {
    const trimmed = editingDeviceName.trim();
    setEditingDeviceId(null);
    if (!trimmed || trimmed === dev.name) return;
    setBusy(`rename:${dev.id}`);
    try {
      await renameDevice(dev.id, trimmed);
      toast.success(t("settings.remote.deviceRenamedToast", { name: trimmed }));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setBusy(`revoke:${target.id}`);
    try {
      await revokeDevice(target.id);
      setRevokeTarget(null);
      toast.message(t("settings.remote.revokedToast", { name: target.name }));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleToggleImApproval = async (checked: boolean) => {
    setBusy("im-approval");
    try {
      await setRemoteControlApproval(checked ? "on" : "off");
      toast.success(t("settings.remote.savedToast"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleStartImBind = useCallback(
    async (channel: RemoteControlChannelView) => {
      try {
        await startChannelBind(channel);
      } catch (err) {
        toast.error(formatUserError(err, t));
      }
    },
    [t],
  );

  const handleOpenImBindDialog = (ch: RemoteControlChannelView) => {
    setActiveImBindChannelId(ch.channelId);
    const ready = !ch.setup || ch.setup.configured;
    if (ready && (ch.bindFlow === "qr" || ch.setup || ch.connectionState === "connected")) {
      const existing = remoteControl?.pendingBinds.find(
        (p) => p.channelId === ch.channelId,
      );
      if (!existing || existing.expiresAt <= Date.now()) {
        void handleStartImBind(ch);
      }
    }
  };

  const handleConfirmUnbindIm = async () => {
    if (!unbindTarget) return;
    const target = unbindTarget;
    setBusy(`im-unbind:${target.channelId}`);
    try {
      await unbindRemoteControl(target.channelId);
      setUnbindTarget(null);
      toast.message(
        t(
          target.chatType === "group"
            ? "settings.remote.imUnboundGroupToast"
            : "settings.remote.imUnboundToast",
          { name: target.name },
        ),
      );
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleTestIm = async (channelId: string, name: string) => {
    setBusy(`im-test:${channelId}`);
    try {
      const res = await testRemoteControl(channelId);
      if (res.ok) {
        toast.success(t("settings.remote.imTestSentToast", { name }));
      } else {
        toast.error(res.error ?? t("settings.remote.imTestFailedToast"));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleSyncTopics = async (channelId: string) => {
    setBusy(`im-topics:${channelId}`);
    try {
      const view = await syncRemoteControlTopics(channelId);
      if (view.mode === "topics") {
        toast.success(t("settings.remote.imTopicsSyncedToast"));
      } else {
        toast.error(view.hint ?? t("settings.remote.imTopicsUnavailableToast"));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const formatTimestamp = (ms: number) => {
    try {
      return new Date(ms).toLocaleString(undefined, {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return String(ms);
    }
  };

  const listenerTone: StatusTone = status?.lastError
    ? "error"
    : status?.listening
      ? "ok"
      : status?.enabled
        ? "waiting"
        : "idle";

  const hasCustomNetwork =
    status !== null &&
    (status.configuredBind !== "auto" || status.port !== DEFAULT_REMOTE_PORT);

  const activeImChannel = remoteControl?.channels.find(
    (c) => c.channelId === activeImBindChannelId,
  );

  if (!canManageListener && !canManageDevices && !canManageIm) {
    return (
      <p className="text-[12.5px] text-[var(--fg-muted)]">
        {t("settings.remote.notPermitted")}
      </p>
    );
  }

  return (
    <div className="space-y-5">
      {/* Section 1: Remote Access */}
      {canManageListener && (
      <section>
        <div className="mb-2 flex items-center justify-between gap-3">
          <h3 className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
            {t("settings.remote.listenerSection")}
          </h3>
        </div>

        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          <div
            data-setting-id="remote.enabled"
            className="flex items-center justify-between gap-4 px-4 py-3"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <StatusDot size="sm" tone={listenerTone} />
                <span className="text-[13px] font-medium text-[var(--fg)]">
                  {t("settings.remote.enableLabel")}
                </span>
                {status?.listening &&
                  status.listeningHost &&
                  status.listeningPort && (
                    <span className="inline-flex h-[19px] items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 font-mono text-[11px] text-[var(--fg-muted)]">
                      <span>
                        {status.listeningHost}:{status.listeningPort}
                      </span>
                    </span>
                  )}
                {status?.listening && status.wsUrl && (
                  <IconButton
                    small
                    label={
                      copiedKey === "ws"
                        ? t("settings.remote.copied")
                        : t("settings.remote.copyWsUrl")
                    }
                    onClick={() => markCopied("ws", status.wsUrl!)}
                  >
                    {copiedKey === "ws" ? (
                      <Check
                        className="size-3 text-[var(--success)]"
                        strokeWidth={1.5}
                      />
                    ) : (
                      <Copy className="size-3" strokeWidth={1.5} />
                    )}
                  </IconButton>
                )}
                {status && status.connectedDevices > 0 && (
                  <span className="inline-flex h-[19px] items-center rounded-[5px] bg-[color-mix(in_srgb,var(--success)_12%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--success)]">
                    {t("settings.remote.connectedCount", {
                      count: status.connectedDevices,
                    })}
                  </span>
                )}
              </div>
              <p
                className={cn(
                  "mt-0.5 pl-5 text-[11.5px]",
                  status?.lastError
                    ? "text-[var(--danger)]"
                    : "text-[var(--fg-muted)]",
                )}
              >
                {status?.lastError
                  ? formatUserError(status.lastError, t)
                  : status?.listening
                    ? t("settings.remote.listeningHint")
                    : status?.tailscaleIp
                      ? t("settings.remote.tailscaleDetectedHint", {
                          ip: status.tailscaleIp,
                        })
                      : t("settings.remote.enableHint")}
              </p>
            </div>

            <Switch
              checked={status?.enabled === true}
              disabled={busy !== null || !status}
              onCheckedChange={(checked) => void handleToggleEnabled(checked)}
              aria-label={t("settings.remote.enableLabel")}
            />
          </div>

          <div
            data-setting-id="remote.scopes"
            className="flex flex-wrap items-center justify-between gap-4 px-4 py-3"
          >
            <div className="min-w-0 flex-1">
              <div className="pl-5 text-[13px] font-medium text-[var(--fg)]">
                {t("settings.remote.scopesLabel")}
              </div>
              <p className="mt-0.5 pl-5 text-[11.5px] text-[var(--fg-muted)]">
                {status?.scopes === "full"
                  ? t("settings.remote.scopesFullHint")
                  : status?.scopes === "browser-control"
                    ? t("settings.remote.scopesBrowserControlHint")
                    : t("settings.remote.scopesOperateHint")}
              </p>
            </div>
            <SegmentedControl<RemoteScopeTier>
              size="sm"
              value={status?.scopes ?? "operate"}
              disabled={busy !== null || !status}
              onValueChange={(next) => void handleScopeChange(next)}
              ariaLabel={t("settings.remote.scopesLabel")}
              options={[
                { value: "operate", label: t("settings.remote.scopeOperate") },
                {
                  value: "browser-control",
                  label: t("settings.remote.scopeBrowserControl"),
                },
                { value: "full", label: t("settings.remote.scopeFull") },
              ]}
            />
          </div>
        </div>

        <div className="pt-1.5">
          <button
            type="button"
            onClick={() => setNetworkAdvancedOpen((v) => !v)}
            aria-expanded={networkAdvancedOpen}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-1 text-[12px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
          >
            <ChevronRight
              className={cn(
                "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                networkAdvancedOpen && "rotate-90",
              )}
              strokeWidth={1.5}
            />
            <span>{t("settings.remote.advancedNetworkToggle")}</span>
            {hasCustomNetwork && status && (
              <span className="ml-1 rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10.5px] font-normal text-[var(--fg-muted)]">
                {status.configuredBind}:{status.port}
              </span>
            )}
          </button>

          <div className="ui-disclosure" data-open={networkAdvancedOpen}>
            <div className="ui-disclosure-inner">
              <div className="mt-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
                <div
                  data-setting-id="remote.bind"
                  className="flex flex-wrap items-center justify-between gap-4 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium text-[var(--fg)]">
                      {t("settings.remote.bindLabel")}
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                      {t("settings.remote.bindHint")}
                    </p>
                  </div>
                  <Select
                    size="sm"
                    value={status?.configuredBind ?? "auto"}
                    disabled={busy !== null || !status}
                    onValueChange={(val) => void handleBindChange(val)}
                    options={bindOptions}
                    aria-label={t("settings.remote.bindLabel")}
                    className="w-[220px]"
                    contentClassName="w-[260px]"
                  />
                </div>

                <div
                  data-setting-id="remote.port"
                  className="flex flex-wrap items-center justify-between gap-4 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium text-[var(--fg)]">
                      {t("settings.remote.portLabel")}
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                      {t("settings.remote.portHint")}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {status && status.port !== DEFAULT_REMOTE_PORT && (
                      <IconButton
                        small
                        label={t("settings.remote.resetDefaultPort")}
                        disabled={busy !== null}
                        onClick={() =>
                          void handleCommitPort(DEFAULT_REMOTE_PORT)
                        }
                      >
                        <RotateCcw className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                    )}
                    <Input
                      size="sm"
                      mono
                      tabular
                      value={portInput}
                      disabled={busy !== null || !status}
                      onChange={(e) => setPortInput(e.target.value)}
                      onBlur={() => void handleCommitPort()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          e.currentTarget.blur();
                        } else if (e.key === "Escape" && status) {
                          e.preventDefault();
                          setPortInput(String(status.port));
                          e.currentTarget.blur();
                        }
                      }}
                      aria-label={t("settings.remote.portLabel")}
                      className="w-[88px]"
                    />
                  </div>
                </div>

                {status?.fingerprint && (
                  <div
                    data-setting-id="remote.fingerprint"
                    className="flex items-center justify-between gap-4 px-4 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-[var(--fg)]">
                        {t("settings.remote.fingerprintLabel")}
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                        {t("settings.remote.fingerprintHint")}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="max-w-[210px] truncate font-mono text-[11.5px] text-[var(--fg-muted)]">
                        {status.fingerprint}
                      </span>
                      <IconButton
                        small
                        label={
                          copiedKey === "fp"
                            ? t("settings.remote.copied")
                            : t("settings.remote.copyFingerprint")
                        }
                        onClick={() => markCopied("fp", status.fingerprint)}
                      >
                        {copiedKey === "fp" ? (
                          <Check
                            className="size-3.5 text-[var(--success)]"
                            strokeWidth={1.5}
                          />
                        ) : (
                          <Copy className="size-3.5" strokeWidth={1.5} />
                        )}
                      </IconButton>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>
      )}

      {/* Section 2: Paired Devices & Pairing */}
      {canManageDevices && (
      <section>
        <div className="mb-2 flex items-center justify-between gap-3">
          <h3 className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
            {t("settings.remote.devicesSection")}
            {activeDevices.length > 0 && (
              <span className="ml-1.5 tabular-nums text-[var(--fg-subtle)]">
                · {activeDevices.length}
              </span>
            )}
          </h3>
          {activeDevices.length > 0 && (
            <div data-setting-id="remote.pair">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy !== null}
                onClick={() => void handleOpenPairDialog()}
              >
                <QrCode className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.remote.pairNewDevice")}</span>
              </Button>
            </div>
          )}
        </div>

        <div
          data-setting-id="remote.devices"
          className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]"
        >
          {activeDevices.length === 0 ? (
            <div
              data-setting-id="remote.pair"
              className="flex flex-wrap items-center justify-between gap-4 px-4 py-4"
            >
              <div className="flex min-w-0 items-center gap-3">
                <Smartphone
                  className="size-4.5 shrink-0 text-[var(--fg-subtle)]"
                  strokeWidth={1.5}
                />
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--fg)]">
                    {t("settings.remote.emptyDevices")}
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                    {t("settings.remote.emptyDevicesHint")}
                  </p>
                </div>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy !== null}
                onClick={() => void handleOpenPairDialog()}
              >
                <QrCode className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.remote.pairNewDevice")}</span>
              </Button>
            </div>
          ) : (
            activeDevices.map((dev) => {
              const isEditing = editingDeviceId === dev.id;
              return (
                <div
                  key={dev.id}
                  className="flex items-center justify-between gap-4 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusDot
                        size="sm"
                        tone={dev.online ? "ok" : "idle"}
                      />
                      <PlatformGlyph platform={dev.platform} />
                      {isEditing ? (
                        <Input
                          size="sm"
                          autoFocus
                          value={editingDeviceName}
                          onChange={(e) => setEditingDeviceName(e.target.value)}
                          onBlur={() => void handleCommitDeviceRename(dev)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleCommitDeviceRename(dev);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setEditingDeviceId(null);
                            }
                          }}
                          aria-label={t("settings.remote.renameDevice")}
                          className="w-[190px]"
                        />
                      ) : (
                        <span className="truncate text-[13px] font-medium text-[var(--fg)]">
                          {dev.name}
                        </span>
                      )}
                      <span
                        className={cn(
                          "inline-flex h-[18px] items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                          dev.online
                            ? "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]"
                            : "bg-[var(--surface)] text-[var(--fg-subtle)]",
                        )}
                      >
                        {dev.online
                          ? t("settings.remote.deviceOnline")
                          : t("settings.remote.deviceOffline")}
                      </span>
                      {dev.hasPushToken && (
                        <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                          {t("settings.remote.pushReady")}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 pl-[42px] text-[11.5px] text-[var(--fg-muted)]">
                      {t("settings.remote.lastSeen", {
                        time: formatTimestamp(dev.lastSeenAt),
                      })}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <IconButton
                      small
                      label={t("settings.remote.renameDevice")}
                      disabled={busy !== null}
                      onClick={() => {
                        setEditingDeviceId(dev.id);
                        setEditingDeviceName(dev.name);
                      }}
                    >
                      <Pencil className="size-3.5" strokeWidth={1.5} />
                    </IconButton>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy !== null}
                      onClick={() => setRevokeTarget(dev)}
                    >
                      {t("settings.remote.revoke")}
                    </Button>
                  </div>
                </div>
              );
            })
          )}

          {revokedDevices.length > 0 && (
            <div className="border-t border-[var(--border)] px-4 py-2 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.remote.revokedSummary", {
                count: revokedDevices.length,
              })}
            </div>
          )}
        </div>
      </section>
      )}

      {/* Section 3: Messaging Remote Control */}
      {remoteControl && canManageIm && (
        <section>
          <div className="mb-2 flex items-center justify-between gap-3">
            <h3 className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
              {t("settings.remote.imSection")}
            </h3>
          </div>

          <div
            data-setting-id="remoteControl"
            className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]"
          >
            {remoteControl.channels.length === 0 && (
              <div className="px-4 py-3">
                <p className="text-[12.5px] text-[var(--fg-muted)]">
                  {isRemoteShell()
                    ? t("settings.remote.channelsEmptyRemote")
                    : t("settings.remote.channelsEmpty")}
                </p>
                {!isRemoteShell() && (
                  <div className="mt-2 flex h-9 items-center justify-between gap-2 rounded-[8px] bg-[var(--surface)] pl-3 pr-1.5">
                    <code className="select-all truncate font-mono text-[12px] text-[var(--fg)]">
                      {PLUGIN_ADD_COMMAND}
                    </code>
                    <IconButton
                      small
                      label={
                        copiedKey === "plugin-add"
                          ? t("settings.remote.copied")
                          : t("settings.remote.imCopyCommand")
                      }
                      onClick={() => markCopied("plugin-add", PLUGIN_ADD_COMMAND)}
                    >
                      {copiedKey === "plugin-add" ? (
                        <Check className="size-3.5 text-[var(--success)]" strokeWidth={1.5} />
                      ) : (
                        <Copy className="size-3.5" strokeWidth={1.5} />
                      )}
                    </IconButton>
                  </div>
                )}
              </div>
            )}
            {remoteControl.channels.map((ch) => {
              const tone = resolveChannelStatusTone(ch);
              const needsBotSetup = !ch.bound && ch.setup?.configured === false;
              const targetSummary =
                ch.bound && ch.activeTarget
                  ? ch.activeTarget.kind === "secretary"
                    ? secretaryEnabled
                      ? t("settings.remote.imTargetSecretary")
                      : null
                    : t("settings.remote.imTargetSession", {
                        title:
                          ch.activeTarget.sessionTitle ??
                          ch.activeTarget.sessionId.slice(0, 8),
                      })
                  : null;
              const topics = ch.bound ? remoteControlTopics[ch.channelId] : undefined;
              // Private chats report `single` without a hint: nothing to show or rebuild.
              const showTopics =
                topics !== undefined && (topics.mode === "topics" || topics.hint !== undefined);

              return (
                <div
                  key={ch.channelId}
                  data-setting-id={`remoteControl.${ch.channelId}`}
                  className="flex flex-wrap items-center justify-between gap-4 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusDot size="sm" tone={tone} />
                      <ChannelIcon
                        channel={ch}
                        className="size-4 shrink-0 text-[var(--fg-muted)]"
                      />
                      <span className="text-[13px] font-medium text-[var(--fg)]">
                        {ch.name}
                      </span>
                      <span
                        className={cn(
                          "inline-flex h-[18px] items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                          ch.reauthRequired
                            ? "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)]"
                            : ch.bound && !ch.pushReachable
                              ? "bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] text-[var(--warning)]"
                              : ch.bound
                                ? "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]"
                                : "bg-[var(--surface)] text-[var(--fg-subtle)]",
                        )}
                      >
                        {ch.reauthRequired
                          ? t("settings.remote.imReauthRequired")
                          : ch.bound && !ch.pushReachable
                            ? t("settings.remote.imPushSleeping")
                            : ch.bound
                              ? t("settings.remote.imBoundBadge")
                              : needsBotSetup
                                ? t("settings.remote.imBotNotConfiguredBadge")
                                : t("settings.remote.imUnboundBadge")}
                      </span>
                    </div>

                    <p className="mt-0.5 pl-[42px] text-[11.5px] text-[var(--fg-muted)]">
                      {ch.reauthRequired
                        ? (ch.pushHint ?? t("settings.remote.imReauthHint"))
                        : ch.bound
                          ? !ch.pushReachable && ch.pushHint
                            ? ch.pushHint
                            : [
                                t(
                                  ch.chatType === "group"
                                    ? "settings.remote.imBoundGroupPeer"
                                    : "settings.remote.imBoundPeer",
                                  { peer: ch.senderName ?? ch.peerId ?? "" },
                                ),
                                targetSummary,
                              ]
                                .filter(Boolean)
                                .join(" · ")
                          : ch.bindFlow === "qr"
                            ? t("settings.remote.imQrUnboundHint")
                            : t(
                                ch.caps.groupBind
                                  ? "settings.remote.imCodeUnboundAnyHint"
                                  : "settings.remote.imCodeUnboundHint",
                              )}
                    </p>
                    {showTopics && (
                      <p
                        data-setting-id={`remoteControl.${ch.channelId}.topics`}
                        className={cn(
                          "mt-0.5 pl-[42px] text-[11.5px]",
                          topics.hint ? "text-[var(--warning)]" : "text-[var(--fg-muted)]",
                        )}
                      >
                        {topics.hint ??
                          t("settings.remote.imTopicsMapped", {
                            lanes: topics.lanes
                              .filter((lane) => lane.threadId !== undefined)
                              .map((lane) => t(`settings.remote.imTopicLane.${lane.lane}`))
                              .join(" · "),
                          })}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <IconButton
                      small
                      label={t("settings.remote.openChannelPluginSettings")}
                      onClick={() => openPluginSettings(ch.pluginId, "settings")}
                    >
                      <Settings2 className="size-3.5" strokeWidth={1.5} />
                    </IconButton>
                    {ch.bound && !ch.reauthRequired && ch.setup && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() => setActiveImBindChannelId(ch.channelId)}
                      >
                        {t("settings.remote.channelManageCredential")}
                      </Button>
                    )}
                    {showTopics && canSyncTopics && !ch.reauthRequired && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() => void handleSyncTopics(ch.channelId)}
                      >
                        {t("settings.remote.imTopicsSync")}
                      </Button>
                    )}
                    {ch.bound && !ch.reauthRequired && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() => void handleTestIm(ch.channelId, ch.name)}
                      >
                        {t("settings.remote.imSendTest")}
                      </Button>
                    )}
                    {(!ch.bound || ch.reauthRequired) && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => handleOpenImBindDialog(ch)}
                      >
                        {ch.bindFlow === "qr" && (
                          <QrCode className="size-3.5" strokeWidth={1.5} />
                        )}
                        <span>
                          {ch.reauthRequired
                            ? t("settings.remote.imRescanBind")
                            : ch.bindFlow === "qr"
                              ? t("settings.remote.imScanBind")
                              : t(
                                  ch.caps.groupBind
                                    ? "settings.remote.imBind"
                                    : "settings.remote.imBindPrivateChat",
                                )}
                        </span>
                      </Button>
                    )}
                    {ch.bound && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() => setUnbindTarget(ch)}
                      >
                        {t("settings.remote.imUnbind")}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}

            <div
              data-setting-id="remoteControl.approval"
              className="flex items-center justify-between gap-4 border-t border-[var(--border)] px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-[var(--fg)]">
                  {t("settings.remote.imApprovalLabel")}
                </div>
                <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                  {t("settings.remote.imApprovalHint")}
                </p>
              </div>
              <Switch
                checked={remoteControl.approvalRemote === "on"}
                disabled={busy !== null}
                onCheckedChange={(checked) =>
                  void handleToggleImApproval(checked)
                }
                aria-label={t("settings.remote.imApprovalLabel")}
              />
            </div>
          </div>
        </section>
      )}

      {/* Modal Wizards & Destructive Confirmations */}
      <DevicePairDialog
        open={pairDialogOpen}
        onClose={() => setPairDialogOpen(false)}
        pairing={pairing}
        activeDevices={activeDevices}
        autoEnabledNote={autoEnabledForPair}
        onGenerateQr={handleGenerateDeviceQr}
      />

      <ChannelBindDialog
        open={activeImChannel !== undefined}
        onClose={() => setActiveImBindChannelId(null)}
        channel={activeImChannel}
        pendingBind={remoteControl?.pendingBinds.find(
          (p) => p.channelId === activeImBindChannelId,
        )}
        onStartBind={async () => {
          if (activeImChannel) await startChannelBind(activeImChannel);
        }}
        onOpenPluginSettings={() => {
          if (activeImChannel) openPluginSettings(activeImChannel.pluginId, "settings");
        }}
      />

      <ConfirmDialog
        open={revokeTarget !== null}
        title={t("settings.remote.revokeConfirmTitle")}
        description={t("settings.remote.revokeConfirmDesc", {
          name: revokeTarget?.name ?? "",
        })}
        confirmLabel={t("settings.remote.revoke")}
        cancelLabel={t("common.cancel")}
        confirmVariant="danger"
        busy={revokeTarget !== null && busy === `revoke:${revokeTarget.id}`}
        onConfirm={() => void handleConfirmRevoke()}
        onCancel={() => setRevokeTarget(null)}
      />

      <ConfirmDialog
        open={unbindTarget !== null}
        title={t(
          unbindTarget?.chatType === "group"
            ? "settings.remote.imUnbindGroupConfirmTitle"
            : "settings.remote.imUnbindConfirmTitle",
        )}
        description={t("settings.remote.imUnbindConfirmDesc", {
          name: unbindTarget?.name ?? "",
        })}
        confirmLabel={t("settings.remote.imUnbind")}
        cancelLabel={t("common.cancel")}
        confirmVariant="danger"
        busy={
          unbindTarget !== null &&
          busy === `im-unbind:${unbindTarget.channelId}`
        }
        onConfirm={() => void handleConfirmUnbindIm()}
        onCancel={() => setUnbindTarget(null)}
      />
    </div>
  );
}
