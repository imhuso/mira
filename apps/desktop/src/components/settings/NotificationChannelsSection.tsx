import {
  DEFAULT_NOTIFICATION_LEVELS,
  NOTIFICATION_LEVELS,
  type NotificationChannelEntry,
  type NotificationLevel,
} from "@mira/ui-api";
import { Radio, Settings2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useConfigKeyWritable } from "../../lib/use-config-key-writable.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";

function statusToneClass(state: NotificationChannelEntry["status"]["state"]): string {
  switch (state) {
    case "connected":
      return "text-[var(--success)]";
    case "connecting":
      return "text-[var(--warning)]";
    case "error":
      return "text-[var(--danger)]";
    default:
      return "text-[var(--fg-subtle)]";
  }
}

export function NotificationChannelsSection() {
  const { t } = useTranslation();
  const [channels, setChannels] = useState<readonly NotificationChannelEntry[]>([]);
  const [levels, setLevels] = useState<readonly NotificationLevel[]>(
    DEFAULT_NOTIFICATION_LEVELS,
  );
  const [desktopEnabled, setDesktopEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savingLevel, setSavingLevel] = useState<NotificationLevel | null>(null);
  const canSetChannels = useConfigKeyWritable("notifications.channels");
  const canSetDesktop = useConfigKeyWritable("notifications.desktop");
  const canSetLevels = useConfigKeyWritable("notifications.levels");

  const loadChannels = useCallback(async () => {
    const client = getCoreClient();
    if (!client) {
      setLoading(false);
      return;
    }
    try {
      const [list, filterRes, desktopRes] = await Promise.all([
        client.query<Record<string, never>, NotificationChannelEntry[]>({
          name: "notification.channels",
          params: {},
        }),
        client
          .query<Record<string, never>, { levels?: NotificationLevel[] }>({
            name: "notify.filter.get",
            params: {},
          })
          .catch(() => null),
        client
          .query<{ key: string }, { value?: unknown }>({
            name: "config.get",
            params: { key: "notifications.desktop" },
          })
          .catch(() => null),
      ]);
      setChannels(Array.isArray(list) ? list : []);
      if (typeof desktopRes?.value === "boolean") {
        setDesktopEnabled(desktopRes.value);
      }
      if (filterRes && Array.isArray(filterRes.levels)) {
        setLevels(filterRes.levels);
      }
    } catch {
      // Keep previous list on transient RPC errors
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadChannels();
    const client = getCoreClient();
    if (!client) return;
    const unsub = client.onEvent((event) => {
      if (
        event.topic === "channel.updated" ||
        event.topic === "config.updated" ||
        event.topic === "plugin.updated"
      ) {
        void loadChannels();
      }
    });
    return unsub;
  }, [loadChannels]);

  const handleToggle = useCallback(
    async (channelId: string, nextEnabled: boolean) => {
      const client = getCoreClient();
      if (!client) return;
      setSavingId(channelId);
      try {
        await client.dispatch({
          name: "notification.channel.set",
          payload: { channel: channelId, enabled: nextEnabled },
        });
        if (channelId === "desktop") setDesktopEnabled(nextEnabled);
        setChannels((prev) =>
          prev.map((c) =>
            c.id === channelId ? { ...c, enabled: nextEnabled } : c,
          ),
        );
      } catch (err) {
        toast.error(formatUserError(err, t));
      } finally {
        setSavingId(null);
      }
    },
    [t],
  );

  const handleToggleLevel = useCallback(
    async (level: NotificationLevel, enabled: boolean) => {
      const client = getCoreClient();
      if (!client) return;
      setSavingLevel(level);
      const nextLevels = enabled
        ? Array.from(new Set([...levels, level]))
        : levels.filter((l) => l !== level);
      try {
        await client.dispatch({
          name: "notify.filter.set",
          payload: { levels: nextLevels },
        });
        setLevels(nextLevels);
      } catch (err) {
        toast.error(formatUserError(err, t));
      } finally {
        setSavingLevel(null);
      }
    },
    [levels, t],
  );

  const openPluginSettings = useSettingsStore((s) => s.openPluginSettings);
  const openPluginCategory = useSettingsStore((s) => s.openPluginCategory);

  return (
    <>
      <section data-setting-id="notifications.channels" className="mt-5">
      <div className="mb-2 flex items-center justify-between">
        <div>
          <h3 className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
            {t("settings.layered.notifications.groups.channels")}
          </h3>
          <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
            {t("settings.layered.notifications.channelsHint")}
          </p>
          {!canSetChannels && (
            <p className="mt-1 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.remote.configReadOnlyHint")}
            </p>
          )}
        </div>
      </div>

      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)]">
        <div
          data-setting-id="notifications.desktop"
          className="flex items-center justify-between gap-4 px-4 py-3"
        >
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.layered.notifications.fields.desktop.label")}
            </div>
            <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
              {t("settings.layered.notifications.fields.desktop.hint")}
            </p>
          </div>
          <Switch
            checked={desktopEnabled}
            disabled={loading || !canSetDesktop || savingId === "desktop"}
            onCheckedChange={(checked) => void handleToggle("desktop", checked)}
            aria-label={t("settings.layered.notifications.fields.desktop.label")}
          />
        </div>
        {loading ? (
          <div className="px-4 py-3 text-[12.5px] text-[var(--fg-subtle)]">
            {t("common.loading")}
          </div>
        ) : channels.length === 0 ? (
          <div className="flex items-center justify-between gap-3 px-4 py-3.5">
            <div className="flex items-center gap-2.5 text-[12.5px] text-[var(--fg-muted)]">
              <Radio className="size-4 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
              <span>{t("settings.layered.notifications.channelsEmpty")}</span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => openPluginCategory("channel")}
            >
              {t("settings.layered.notifications.managePlugins")}
            </Button>
          </div>
        ) : (
          channels.map((ch) => (
            <div
              key={ch.id}
              className="flex items-center justify-between gap-4 px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[13px] font-medium text-[var(--fg)]">
                    {ch.name}
                  </span>
                  <span
                    className={cn(
                      "text-[11px] font-medium",
                      statusToneClass(ch.status.state),
                    )}
                  >
                    {t(
                      `settings.layered.notifications.channelState.${ch.status.state}`,
                      { defaultValue: ch.status.state },
                    )}
                  </span>
                </div>
                {ch.description && (
                  <p className="mt-0.5 truncate text-[12px] text-[var(--fg-muted)]">
                    {ch.description}
                  </p>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2.5">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => openPluginSettings(ch.id, "settings")}
                >
                  <Settings2 className="size-3.5" strokeWidth={1.5} />
                  <span>{t("settings.layered.notifications.configureChannel")}</span>
                </Button>
                <Switch
                  checked={ch.enabled}
                  disabled={!canSetChannels || savingId === ch.id}
                  onCheckedChange={(checked) => void handleToggle(ch.id, checked)}
                  aria-label={ch.name}
                />
              </div>
            </div>
          ))
        )}
      </div>
    </section>

    <section data-setting-id="notifications.levels" className="mt-5">
      <div className="mb-2 flex items-center justify-between">
        <div>
          <h3 className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
            {t("settings.layered.notifications.filterTitle")}
          </h3>
          <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
            {t("settings.layered.notifications.filterHint")}
          </p>
          {!canSetLevels && (
            <p className="mt-1 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.remote.configReadOnlyHint")}
            </p>
          )}
        </div>
      </div>

      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)]">
        {NOTIFICATION_LEVELS.map((level) => {
          const checked = levels.includes(level);
          const label = t(`settings.layered.notifications.levels.${level}.label`);
          const hint = t(`settings.layered.notifications.levels.${level}.hint`);
          return (
            <div
              key={level}
              className="flex items-center justify-between gap-4 px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-[var(--fg)]">
                  {label}
                </div>
                <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                  {hint}
                </p>
              </div>
              <Switch
                checked={checked}
                disabled={!canSetLevels || savingLevel === level}
                onCheckedChange={(next) => void handleToggleLevel(level, next)}
                aria-label={label}
              />
            </div>
          );
        })}
      </div>
    </section>
    </>
  );
}
