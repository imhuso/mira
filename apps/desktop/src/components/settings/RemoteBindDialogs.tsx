import { copyText } from "../../lib/clipboard.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import type {
  DevicePairBeginResult,
  DevicePublicView,
  RemoteControlChannelView,
  RemoteControlPendingBindView,
} from "@mira/ui-api";
import {
  Check,
  Copy,
  Loader2,
  QrCode,
  RefreshCw,
  Settings2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRemoteStore } from "../../store/remote-store.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { PluginAppIcon } from "../plugin-page/plugin-page-primitives.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { StatusDot } from "../ui/status-dot.tsx";

function useRemainingCountdown(
  open: boolean,
  expiresAt: number | undefined,
): {
  readonly expired: boolean;
  readonly formatted: string;
} {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open || !expiresAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, expiresAt]);

  if (!expiresAt) {
    return { expired: false, formatted: "" };
  }
  const diffSec = Math.max(0, Math.floor((expiresAt - now) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return {
    expired: diffSec <= 0,
    formatted: `${mins}:${String(secs).padStart(2, "0")}`,
  };
}

export function QrMatrixSvg({
  matrix,
  ariaLabel,
  dimmed = false,
}: {
  readonly matrix: readonly (readonly boolean[])[];
  readonly ariaLabel: string;
  readonly dimmed?: boolean;
}) {
  const quiet = 3;
  const size = matrix.length + quiet * 2;
  const darkRects: Array<{
    readonly key: string;
    readonly x: number;
    readonly y: number;
  }> = [];
  for (let r = 0; r < matrix.length; r++) {
    const row = matrix[r];
    if (!row) continue;
    for (let c = 0; c < row.length; c++) {
      if (row[c]) {
        darkRects.push({ key: `${r}-${c}`, x: c + quiet, y: r + quiet });
      }
    }
  }
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className={`size-[176px] shrink-0 rounded-[12px] border border-[var(--border)] shadow-[var(--shadow-control)] transition-opacity duration-[160ms] ${
        dimmed ? "opacity-35" : "opacity-100"
      }`}
      role="img"
      aria-label={ariaLabel}
    >
      <rect width={size} height={size} fill="#ffffff" />
      {darkRects.map((cell) => (
        <rect
          key={cell.key}
          x={cell.x}
          y={cell.y}
          width={1}
          height={1}
          fill="#111214"
        />
      ))}
    </svg>
  );
}

export function DevicePairDialog({
  open,
  onClose,
  pairing,
  activeDevices,
  autoEnabledNote,
  onGenerateQr,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly pairing: DevicePairBeginResult | null;
  readonly activeDevices: readonly DevicePublicView[];
  readonly autoEnabledNote: boolean;
  readonly onGenerateQr: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState(false);
  const baselineIdsRef = useRef<Set<string> | null>(null);
  const { expired, formatted } = useRemainingCountdown(open, pairing?.expiresAt);

  useEffect(() => {
    if (!open) {
      baselineIdsRef.current = null;
      return;
    }
    if (baselineIdsRef.current === null) {
      baselineIdsRef.current = new Set(activeDevices.map((d) => d.id));
      return;
    }
    const added = activeDevices.find(
      (d) => !baselineIdsRef.current?.has(d.id),
    );
    if (added) {
      toast.success(
        t("settings.remote.devicePairedToast", { name: added.name }),
      );
      onClose();
    }
  }, [open, activeDevices, onClose, t]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await onGenerateQr();
    } finally {
      setRefreshing(false);
    }
  }, [onGenerateQr]);

  const handleCopyUri = useCallback(async () => {
    if (!pairing) return;
    try {
      await copyText(pairing.pairUri);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard permission errors
    }
  }, [pairing]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={t("settings.remote.pairDialogTitle")}
      size="sm"
      layer="nested"
    >
      <DialogHeader
        leading={
          <>
            <QrCode
              className="size-4 shrink-0 text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <span className="truncate text-[13.5px] font-medium text-[var(--fg)]">
              {t("settings.remote.pairDialogTitle")}
            </span>
          </>
        }
        onClose={onClose}
      />

      <div className="flex flex-col items-center px-5 py-5 text-center">
        {autoEnabledNote && (
          <div className="mb-3 inline-flex items-center gap-1.5 rounded-[6px] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--success)]">
            <StatusDot size="sm" tone="ok" />
            <span>{t("settings.remote.autoEnabledNotice")}</span>
          </div>
        )}

        <div className="relative flex size-[176px] items-center justify-center">
          {pairing ? (
            <>
              <QrMatrixSvg
                matrix={pairing.qrMatrix}
                ariaLabel={t("settings.remote.pairDialogTitle")}
                dimmed={expired}
              />
              {expired && (
                <div className="absolute inset-0 flex items-center justify-center">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={refreshing}
                    onClick={() => void handleRefresh()}
                  >
                    <RefreshCw
                      className={`size-3.5 ${refreshing ? "status-arc-spin" : ""}`}
                      strokeWidth={1.5}
                    />
                    <span>{t("settings.remote.refreshQr")}</span>
                  </Button>
                </div>
              )}
            </>
          ) : (
            <div className="flex size-[176px] items-center justify-center rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)]">
              <Loader2
                className="size-5 text-[var(--fg-subtle)] status-arc-spin"
                strokeWidth={1.5}
              />
            </div>
          )}
        </div>

        <p className="mt-3.5 max-w-[320px] text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
          {t("settings.remote.pairDialogGuide")}
        </p>

        {pairing && (
          <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2 text-[11.5px] text-[var(--fg-subtle)]">
            <span className="rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--fg-muted)]">
              {pairing.host}:{pairing.port}
            </span>
            <span className="inline-flex items-center gap-1.5 tabular-nums">
              <StatusDot
                size="sm"
                tone={expired ? "waiting" : "running"}
              />
              <span>
                {expired
                  ? t("settings.remote.qrExpired")
                  : t("settings.remote.qrCountdown", { time: formatted })}
              </span>
            </span>
          </div>
        )}
      </div>

      <DialogFooter>
        <Button
          size="sm"
          variant="ghost"
          disabled={!pairing}
          onClick={() => void handleCopyUri()}
        >
          {copied ? (
            <Check
              className="size-3.5 text-[var(--success)]"
              strokeWidth={1.5}
            />
          ) : (
            <Copy className="size-3.5" strokeWidth={1.5} />
          )}
          <span>
            {copied
              ? t("settings.remote.copied")
              : t("settings.remote.copyPairUri")}
          </span>
        </Button>

        <Button
          size="sm"
          variant="secondary"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw
            className={`size-3.5 ${refreshing ? "status-arc-spin" : ""}`}
            strokeWidth={1.5}
          />
          <span>{t("settings.remote.refreshQr")}</span>
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function ChannelIcon({
  channel,
  className,
}: {
  readonly channel: Pick<RemoteControlChannelView, "icon" | "bindFlow">;
  readonly className?: string;
}) {
  return (
    <PluginAppIcon
      name={channel.icon ?? (channel.bindFlow === "qr" ? "message-circle" : "send")}
      className={className}
    />
  );
}

/** Enables the contributing plugin, then asks Core for a fresh bind code or QR. */
export async function startChannelBind(
  channel: Pick<RemoteControlChannelView, "channelId" | "pluginId">,
): Promise<void> {
  try {
    await getCoreClient().dispatch({
      name: "plugin.enable",
      payload: { id: channel.pluginId },
    });
  } catch {
    // Already enabled; a real failure surfaces from the bind below.
  }
  await useRemoteStore.getState().bindRemoteControl(channel.channelId);
}

type CredentialResult = { readonly ok?: boolean; readonly message?: string } | undefined;

export function ChannelBindDialog({
  open,
  onClose,
  channel,
  pendingBind,
  onStartBind,
  onOpenPluginSettings,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly channel: RemoteControlChannelView | undefined;
  readonly pendingBind: RemoteControlPendingBindView | undefined;
  readonly onStartBind: () => Promise<void>;
  /** Omitted when the dialog is already hosted on the plugin's own page. */
  readonly onOpenPluginSettings?: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [credential, setCredential] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [bindTarget, setBindTarget] = useState<"private" | "group">("private");
  const baselineBoundAtRef = useRef<number | null>(null);
  const { expired, formatted } = useRemainingCountdown(open, pendingBind?.expiresAt);

  const setup = channel?.setup;
  const name = channel?.name ?? "";
  const isQr = channel?.bindFlow === "qr";
  const isBound = Boolean(channel?.bound && !channel.reauthRequired);
  const groupCommand = pendingBind?.groupCommand;
  const isGroupTarget = groupCommand !== undefined && bindTarget === "group";
  const command = isGroupTarget ? groupCommand : pendingBind?.command;
  const boundToastKey =
    channel?.chatType === "group"
      ? "settings.remote.imBoundGroupToast"
      : "settings.remote.imBoundToast";
  // A bound channel only opens this dialog to manage its credential.
  const showSetup = setup !== undefined && (!setup.configured || editing || isBound);

  useEffect(() => {
    if (!open) {
      baselineBoundAtRef.current = null;
      setEditing(false);
      setCredential("");
      setError(null);
      setConfirmingClear(false);
      setBindTarget("private");
      setCopied(false);
      return;
    }
    if (baselineBoundAtRef.current === null) {
      baselineBoundAtRef.current = isBound ? (channel?.boundAt ?? Date.now()) : 0;
      return;
    }
    if (isBound && (channel?.boundAt ?? 1) > baselineBoundAtRef.current) {
      toast.success(t(boundToastKey, { name }));
      onClose();
    }
  }, [open, isBound, channel?.boundAt, boundToastKey, name, onClose, t]);

  const runCredentialCommand = async (
    command: string,
    payload: { readonly apiKey?: string },
  ): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      const res = await getCoreClient().dispatch<typeof payload, CredentialResult>({
        name: command,
        payload,
      });
      if (res?.ok === false) {
        setError(res.message ?? t("settings.remote.channelCredentialInvalid"));
        return false;
      }
      await useRemoteStore.getState().fetchRemoteControl();
      return true;
    } catch (err) {
      setError(formatUserError(err, t));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    const apiKey = credential.trim();
    if (!apiKey || !setup || saving) return;
    try {
      await getCoreClient().dispatch({
        name: "plugin.enable",
        payload: { id: channel!.pluginId },
      });
    } catch {
      // Already enabled; a real failure surfaces from the save command.
    }
    if (!(await runCredentialCommand(setup.saveCommand, { apiKey }))) return;
    setCredential("");
    setEditing(false);
    if (isBound) {
      toast.success(t("settings.remote.savedToast"));
      onClose();
      return;
    }
    try {
      await onStartBind();
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleClear = async () => {
    if (!setup?.clearCommand) return;
    if (!confirmingClear) {
      setConfirmingClear(true);
      return;
    }
    setConfirmingClear(false);
    if (await runCredentialCommand(setup.clearCommand, {})) {
      setEditing(false);
      setCredential("");
    }
  };

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await onStartBind();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setRefreshing(false);
    }
  }, [onStartBind, t]);

  const handleCopyCommand = async () => {
    if (!command) return;
    try {
      await copyText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const title = t("settings.remote.channelDialogTitle", { name });
  const isScanned = pendingBind?.qrStatus === "scanned";

  const replaceButton = setup && (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => {
        setError(null);
        setEditing(true);
      }}
    >
      {t("settings.remote.channelReplaceCredential", { label: setup.label })}
    </Button>
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={title}
      size="sm"
      layer="nested"
      busy={saving}
    >
      <DialogHeader
        leading={
          <>
            {channel && (
              <ChannelIcon channel={channel} className="size-4 text-[var(--fg-muted)]" />
            )}
            <span className="truncate text-[13.5px] font-medium text-[var(--fg)]">
              {title}
            </span>
          </>
        }
        onClose={onClose}
      />

      <div className="flex h-[312px] flex-col overflow-y-auto px-5 py-4">
        {showSetup ? (
          <div className="space-y-3">
            {setup.guide && (
              <p className="text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
                {setup.guide}
              </p>
            )}
            <div className="space-y-1.5">
              <label
                htmlFor="channel-credential-input"
                className="block text-[12px] font-medium text-[var(--fg)]"
              >
                {setup.label}
              </label>
              <Input
                id="channel-credential-input"
                type="password"
                mono
                value={credential}
                onChange={(e) => {
                  setCredential(e.target.value);
                  setError(null);
                  setConfirmingClear(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSave();
                  }
                }}
                placeholder={setup.placeholder}
                autoComplete="off"
                className="w-full"
              />
              {error && <p className="text-[11.5px] text-[var(--danger)]">{error}</p>}
            </div>
          </div>
        ) : isQr ? (
          <div className="flex flex-col items-center text-center">
            <div className="relative flex size-[176px] shrink-0 items-center justify-center">
              {pendingBind?.qrMatrix ? (
                <>
                  <QrMatrixSvg
                    matrix={pendingBind.qrMatrix}
                    ariaLabel={title}
                    dimmed={expired}
                  />
                  {expired && (
                    <div className="absolute inset-0 flex items-center justify-center">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={refreshing}
                        onClick={() => void handleRefresh()}
                      >
                        <RefreshCw
                          className={`size-3.5 ${refreshing ? "status-arc-spin" : ""}`}
                          strokeWidth={1.5}
                        />
                        <span>{t("settings.remote.refreshQr")}</span>
                      </Button>
                    </div>
                  )}
                </>
              ) : (
                <div className="flex size-[176px] items-center justify-center rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)]">
                  <Loader2
                    className="size-5 text-[var(--fg-subtle)] status-arc-spin"
                    strokeWidth={1.5}
                  />
                </div>
              )}
            </div>
            <div className="mt-3.5 inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--fg)]">
              <StatusDot size="sm" tone={expired || isScanned ? "waiting" : "running"} />
              <span>
                {expired
                  ? t("settings.remote.qrExpired")
                  : isScanned
                    ? t("settings.remote.imQrScanned")
                    : t("settings.remote.imQrWaiting", { name })}
              </span>
            </div>
            <p className="mt-1.5 max-w-[320px] text-[12px] leading-[18px] text-[var(--fg-muted)]">
              {t("settings.remote.channelQrGuide", { name })}
            </p>
          </div>
        ) : (
          <div className="space-y-3.5">
            {channel?.account && (
              <div className="inline-flex items-center gap-1.5 rounded-[5px] bg-[var(--surface)] px-2 py-0.5 text-[11.5px] text-[var(--fg-muted)]">
                <StatusDot size="sm" tone="ok" />
                <span>
                  {t("settings.remote.channelConnectedAccount", { account: channel.account })}
                </span>
              </div>
            )}
            {groupCommand !== undefined && (
              <SegmentedControl
                fullWidth
                size="sm"
                ariaLabel={t("settings.remote.imBindTargetLabel")}
                value={bindTarget}
                onValueChange={(next) => {
                  setBindTarget(next);
                  setCopied(false);
                }}
                options={[
                  { value: "private", label: t("settings.remote.imBindPrivateChat") },
                  { value: "group", label: t("settings.remote.imBindGroupChat") },
                ]}
              />
            )}
            <p className="text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
              {isGroupTarget
                ? t("settings.remote.imSendGroupCommandHint", { name })
                : t("settings.remote.imSendCommandHint", { name })}
            </p>
            <div className="flex min-h-9 items-center justify-between gap-2 rounded-[8px] bg-[var(--surface)] px-3 py-1">
              {command ? (
                <code className="min-w-0 select-all break-all font-mono text-[13px] font-medium text-[var(--fg)]">
                  {command}
                </code>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--fg-subtle)]">
                  <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.5} />
                  <span>{t("common.loading")}</span>
                </span>
              )}
              <Button
                size="sm"
                variant="secondary"
                disabled={!command}
                onClick={() => void handleCopyCommand()}
              >
                {copied ? (
                  <Check className="size-3.5 text-[var(--success)]" strokeWidth={1.5} />
                ) : (
                  <Copy className="size-3.5" strokeWidth={1.5} />
                )}
                <span>
                  {copied ? t("settings.remote.copied") : t("settings.remote.imCopyCommand")}
                </span>
              </Button>
            </div>
            <div className="flex items-center gap-1.5 text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
              <StatusDot size="sm" tone={expired ? "waiting" : "running"} />
              <span>
                {expired
                  ? t("settings.remote.bindCodeExpired")
                  : t("settings.remote.channelWaitingCommand", { name, time: formatted })}
              </span>
            </div>
          </div>
        )}
      </div>

      <DialogFooter>
        {showSetup ? (
          <>
            <div className="flex items-center gap-2">
              {onOpenPluginSettings && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    onClose();
                    onOpenPluginSettings();
                  }}
                >
                  <Settings2 className="size-3.5" strokeWidth={1.5} />
                  <span>{t("settings.remote.openChannelPluginSettings")}</span>
                </Button>
              )}
              {setup.configured && setup.clearCommand && (
                <Button
                  size="sm"
                  variant={confirmingClear ? "danger" : "ghost"}
                  disabled={saving}
                  onClick={() => void handleClear()}
                >
                  {confirmingClear
                    ? t("settings.remote.channelClearConfirm")
                    : t("settings.remote.channelClearCredential")}
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {setup.configured && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={saving}
                  onClick={() => {
                    if (isBound) return onClose();
                    setEditing(false);
                    setError(null);
                  }}
                >
                  {t("common.cancel")}
                </Button>
              )}
              <Button
                size="sm"
                variant="primary"
                disabled={!credential.trim() || saving}
                onClick={() => void handleSave()}
              >
                {saving && <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />}
                <span>
                  {isBound
                    ? t("common.save")
                    : t("settings.remote.channelSaveAndContinue")}
                </span>
              </Button>
            </div>
          </>
        ) : (
          <>
            {replaceButton ?? (
              <span className="text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                {isQr && pendingBind && !expired
                  ? t("settings.remote.qrCountdown", { time: formatted })
                  : ""}
              </span>
            )}
            <Button
              size="sm"
              variant="secondary"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw
                className={`size-3.5 ${refreshing ? "status-arc-spin" : ""}`}
                strokeWidth={1.5}
              />
              <span>{isQr ? t("settings.remote.refreshQr") : t("settings.remote.imRefreshBind")}</span>
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}

/** Bind entry on a channel plugin's own detail page. */
export function PluginChannelSection({ pluginId }: { readonly pluginId: string }) {
  const { t } = useTranslation();
  const remoteControl = useRemoteStore((s) => s.remoteControl);
  const fetchRemoteControl = useRemoteStore((s) => s.fetchRemoteControl);
  const [activeId, setActiveId] = useState<string | null>(null);

  useEffect(() => {
    void fetchRemoteControl().catch(() => {});
    return getCoreClient()?.subscribe("channel.updated", () => {
      void fetchRemoteControl().catch(() => {});
    });
  }, [fetchRemoteControl, pluginId]);

  const channels = remoteControl?.channels.filter((c) => c.pluginId === pluginId) ?? [];
  if (channels.length === 0) return null;
  const active = channels.find((c) => c.channelId === activeId);

  const openFor = (channel: RemoteControlChannelView) => {
    setActiveId(channel.channelId);
    if (!channel.bound && (!channel.setup || channel.setup.configured)) {
      void startChannelBind(channel).catch((err) => toast.error(formatUserError(err, t)));
    }
  };

  return (
    <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
      {channels.map((ch) => (
        <div key={ch.channelId} className="flex items-center justify-between gap-3 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <ChannelIcon channel={ch} className="size-4 text-[var(--fg-muted)]" />
            <span className="truncate text-[13px] font-medium text-[var(--fg)]">{ch.name}</span>
            <span className="shrink-0 text-[11.5px] text-[var(--fg-subtle)]">
              {ch.bound
                ? t("settings.remote.imBoundBadge")
                : ch.setup && !ch.setup.configured
                  ? t("settings.remote.imBotNotConfiguredBadge")
                  : t("settings.remote.imUnboundBadge")}
            </span>
          </div>
          {(!ch.bound || ch.reauthRequired || ch.setup) && (
            <Button size="sm" variant="secondary" onClick={() => openFor(ch)}>
              {ch.bound && !ch.reauthRequired
                ? t("settings.remote.channelManageCredential")
                : t(ch.caps.groupBind ? "settings.remote.imBind" : "settings.remote.imBindPrivateChat")}
            </Button>
          )}
        </div>
      ))}
      <ChannelBindDialog
        open={active !== undefined}
        onClose={() => setActiveId(null)}
        channel={active}
        pendingBind={remoteControl?.pendingBinds.find((p) => p.channelId === activeId)}
        onStartBind={async () => {
          if (active) await startChannelBind(active);
        }}
      />
    </div>
  );
}
