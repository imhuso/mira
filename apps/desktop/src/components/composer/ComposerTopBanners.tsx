import { ArchiveRestore, FolderDown, RefreshCw } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { DESKTOP_UI_VERSION, useDaemonStore } from "../../store/daemon-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useUpdateStore } from "../../store/update-store.ts";
import { Button } from "../ui/button.tsx";

interface PluginWatchState {
  readonly dirty: boolean;
  readonly changedPaths?: readonly string[];
}

/**
 * Fixed-height banners rendered above the composer:
 * - Archived thread viewing status + Unarchive action
 * - Plugin update detected banner + Reload button
 */
export const ComposerTopBanners = memo(function ComposerTopBanners() {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const activeSession = useSessionStore((s) =>
    s.activeSessionId
      ? s.sessions.find((x) => x.id === s.activeSessionId)
      : undefined,
  );
  const unarchiveSession = useSessionStore((s) => s.unarchiveSession);
  const [pluginDirty, setPluginDirty] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [unarchiving, setUnarchiving] = useState(false);
  const uiOutdated = useDaemonStore((s) => s.uiOutdated);
  const daemonPending = useDaemonStore((s) => s.daemonPending);
  const switchingTo = useUpdateStore((s) =>
    s.status?.phase === "switching" ? s.status.available?.version : undefined,
  );
  const updateWaiting = daemonPending || switchingTo !== undefined;
  const daemonVersion = useDaemonStore((s) => s.status?.version ?? "");
  const reopenDesktopApp = useDaemonStore((s) => s.reopenDesktopApp);

  const isViewingArchived = Boolean(activeSession?.archived);

  useEffect(() => {
    if (!connected) return;
    const client = getCoreClient();
    let cancelled = false;

    void client
      .query<Record<string, never>, PluginWatchState>({
        name: "plugin.watch.status",
        params: {},
      })
      .then((res) => {
        if (!cancelled && res && typeof res.dirty === "boolean") {
          setPluginDirty(res.dirty);
        }
      })
      .catch(() => {});

    const unsubChanged = client.subscribe<PluginWatchState>(
      "plugin.files.changed",
      (ev) => {
        if (ev.payload?.dirty) {
          setPluginDirty(true);
        }
      },
    );
    const unsubReloaded = client.subscribe<PluginWatchState>(
      "plugin.reloaded",
      () => {
        setPluginDirty(false);
      },
    );

    return () => {
      cancelled = true;
      unsubChanged();
      unsubReloaded();
    };
  }, [connected]);

  const handleReloadPlugins = async () => {
    setReloading(true);
    try {
      await getCoreClient().dispatch({
        name: "plugin.reload",
        payload: {},
      });
      setPluginDirty(false);
    } finally {
      setReloading(false);
    }
  };

  const handleUnarchiveActive = async () => {
    if (!activeSession || unarchiving) return;
    setUnarchiving(true);
    try {
      await unarchiveSession(activeSession.id, { activate: false });
    } finally {
      setUnarchiving(false);
    }
  };

  const handleReopenApp = async () => {
    if (reopening) return;
    setReopening(true);
    try {
      await reopenDesktopApp();
    } finally {
      setReopening(false);
    }
  };

  const hasBanner = isViewingArchived || pluginDirty || uiOutdated || updateWaiting;

  return (
    <div className={cn(hasBanner && "mb-2 space-y-1.5")}>
      <div
        className="ui-disclosure"
        data-open={isViewingArchived && Boolean(activeSession) ? "true" : "false"}
        inert={!isViewingArchived || !activeSession || undefined}
      >
        <div className="ui-disclosure-inner">
          {activeSession && (
            <div
              role="status"
              data-testid="archived-session-banner"
              className="flex h-8 items-center justify-between gap-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[12px] text-[var(--fg-muted)] shadow-[var(--shadow-card)]"
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--fg-muted)]">
                <FolderDown
                  className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                  strokeWidth={1.5}
                />
                <span className="truncate">
                  {t("composer.banners.archivedThread")}
                </span>
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={unarchiving}
                onClick={() => void handleUnarchiveActive()}
                className="h-6 shrink-0 px-2 text-[11.5px]"
              >
                <ArchiveRestore className="size-3" strokeWidth={1.5} />
                <span>{t("composer.banners.unarchive")}</span>
              </Button>
            </div>
          )}
        </div>
      </div>

      <div
        className="ui-disclosure"
        data-open={pluginDirty ? "true" : "false"}
        inert={!pluginDirty || undefined}
      >
        <div className="ui-disclosure-inner">
          <div
            role="status"
            data-testid="plugin-update-banner"
            className="flex h-8 items-center justify-between gap-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[12px] text-[var(--fg-muted)] shadow-[var(--shadow-card)]"
          >
            <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--fg)]">
              <RefreshCw
                className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
              />
              <span className="truncate">
                {t("composer.banners.pluginUpdated")}
              </span>
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={reloading}
              onClick={() => void handleReloadPlugins()}
              className="h-6 shrink-0 px-2 text-[11.5px]"
            >
              {reloading
                ? t("composer.banners.reloading")
                : t("composer.banners.reload")}
            </Button>
          </div>
        </div>
      </div>

      <div
        className="ui-disclosure"
        data-open={uiOutdated ? "true" : "false"}
        inert={!uiOutdated || undefined}
      >
        <div className="ui-disclosure-inner">
          <div
            role="status"
            data-testid="ui-outdated-banner"
            className="flex h-8 items-center justify-between gap-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[12px] text-[var(--fg-muted)] shadow-[var(--shadow-card)]"
          >
            <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--fg)]">
              <RefreshCw
                className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
              />
              <span className="truncate">
                {t("composer.banners.uiOutdated", { version: daemonVersion })}
              </span>
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={reopening}
              onClick={() => void handleReopenApp()}
              className="h-6 shrink-0 px-2 text-[11.5px]"
            >
              {t("composer.banners.reopenApp")}
            </Button>
          </div>
        </div>
      </div>

      <div
        className="ui-disclosure"
        data-open={updateWaiting ? "true" : "false"}
        inert={!updateWaiting || undefined}
      >
        <div className="ui-disclosure-inner">
          <div
            role="status"
            data-testid="daemon-pending-banner"
            className="flex h-8 items-center gap-1.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[12px] text-[var(--fg-muted)] shadow-[var(--shadow-card)]"
          >
            <RefreshCw
              className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <span className="truncate">
              {t("composer.banners.daemonPending", {
                version: switchingTo ?? DESKTOP_UI_VERSION,
              })}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
});
