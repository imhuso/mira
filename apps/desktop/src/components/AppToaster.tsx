import { Coffee, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { navigateToTarget } from "../lib/app-navigator.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import { usePerfStore } from "../store/perf-store.ts";
import { usePowerStore } from "../store/power-store.ts";
import type { ToastItem } from "../store/toast-store.ts";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Toaster, ToastToneIcon } from "./ui/toast.tsx";

/**
 * Application-level toast host combining imperative toasts with plugin notifications
 * and power-hold notices, keeping `components/ui/toast.tsx` free of business stores.
 */
export function AppToaster() {
  const { t } = useTranslation();
  const pluginNotifications = usePluginAppsStore((s) => s.notifications);
  const dismissPluginNotification = usePluginAppsStore(
    (s) => s.dismissNotification,
  );
  const openPluginPage = usePluginAppsStore((s) => s.openPage);

  const powerSnapshot = usePowerStore((s) => s.snapshot);
  const maxHoldNoticeVisible = usePowerStore((s) => s.maxHoldNoticeVisible);
  const dismissMaxHoldNotice = usePowerStore((s) => s.dismissMaxHoldNotice);
  const perfEnabled = usePerfStore((s) => s.config.enabled);

  const hasLeading = maxHoldNoticeVisible || pluginNotifications.length > 0;

  return (
    <Toaster
      offsetForBottomHud={perfEnabled}
      leading={
        hasLeading ? (
          <>
            {maxHoldNoticeVisible && (
              <div
                role="status"
                className="ui-fade-up ui-menu-surface pointer-events-auto flex items-center gap-2.5 rounded-[12px] border border-[var(--border-strong)] px-3.5 py-2.5 text-[12.5px] text-[var(--fg)]"
              >
                <Coffee
                  className="size-4 shrink-0 text-[var(--warning)]"
                  strokeWidth={1.5}
                />
                <span className="min-w-0 flex-1 leading-[18px] text-[var(--fg-muted)] tabular-nums">
                  {t("power.maxHoldNotice", {
                    minutes: powerSnapshot.config.maxHoldMinutes,
                  })}
                </span>
                <IconButton
                  label={t("common.close")}
                  small
                  onClick={dismissMaxHoldNotice}
                >
                  <X className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            )}

            {pluginNotifications.map((notice) => {
              const mappedTone: ToastItem["tone"] =
                notice.tone === "danger"
                  ? "error"
                  : notice.tone === "warning"
                    ? "warning"
                    : notice.tone === "success"
                      ? "success"
                      : "default";
              const nav = notice.navigate;
              return (
                <div
                  key={notice.id}
                  role="status"
                  className="ui-fade-up ui-menu-surface pointer-events-auto flex items-start gap-2.5 rounded-[12px] border border-[var(--border-strong)] px-3.5 py-2.5 text-[12.5px] text-[var(--fg)]"
                >
                  <ToastToneIcon tone={mappedTone} />
                  <div className="min-w-0 flex-1">
                    {notice.title && (
                      <div className="truncate font-medium leading-[18px] text-[var(--fg)]">
                        {notice.title}
                      </div>
                    )}
                    <div className="line-clamp-3 break-words leading-[18px] text-[var(--fg-muted)]">
                      {notice.message}
                    </div>
                    {nav && (
                      <div className="mt-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            if (nav.kind === "page") {
                              openPluginPage(nav.pageId);
                              if (nav.itemId) {
                                usePluginAppsStore
                                  .getState()
                                  .requestOpenItem(
                                    nav.pageId,
                                    nav.itemId,
                                    nav.filter,
                                  );
                              }
                            } else {
                              void navigateToTarget(nav, {
                                closeOverlays: true,
                              });
                            }
                            dismissPluginNotification(notice.id);
                          }}
                        >
                          {t("composer.banners.viewDetails")}
                        </Button>
                      </div>
                    )}
                  </div>
                  <IconButton
                    label={t("common.close")}
                    small
                    onClick={() => dismissPluginNotification(notice.id)}
                  >
                    <X className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                </div>
              );
            })}
          </>
        ) : undefined
      }
    />
  );
}
