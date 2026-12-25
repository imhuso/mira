import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { Button } from "../ui/button.tsx";
import { PrivacyDialogRow } from "./PrivacyDialogRow.tsx";
import type { PrivacyProvider, PrivacyStats, PrivacyStatsBucket } from "./privacy-policy.ts";

export function PrivacyStatsSection({
  kindLabels,
  providers,
}: {
  readonly kindLabels: ReadonlyMap<string, string>;
  readonly providers: readonly PrivacyProvider[];
}) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const allowed = useCommandAllowed("privacy.stats");
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<PrivacyStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await getCoreClient().query({ name: "privacy.stats", params: { days: 7 } });
      setStats(next as PrivacyStats);
      setError(null);
    } catch (err) {
      setError(formatUserError(err, t));
    }
  }, [t]);

  useEffect(() => {
    if (connectionState === "connected" && allowed) void load();
  }, [connectionState, allowed, load]);

  if (!allowed) return null;

  const group = (
    title: string,
    buckets: readonly PrivacyStatsBucket[],
    label: (key: string) => string,
  ) =>
    buckets.length > 0 && (
      <div className="border-t border-[var(--border)] px-4 py-2.5">
        <div className="mb-1 text-[11.5px] text-[var(--fg-subtle)]">{title}</div>
        {buckets.map((bucket) => (
          <div key={bucket.key} className="flex justify-between gap-3 py-1 text-[12.5px] text-[var(--fg)]">
            <span className="min-w-0 truncate">{label(bucket.key)}</span>
            <span className="tabular-nums text-[var(--fg-muted)]">{bucket.count}</span>
          </div>
        ))}
      </div>
    );

  return (
    <PrivacyDialogRow
      settingId="privacy.stats"
      title={t("settings.privacy.stats.title")}
      description={t("settings.privacy.stats.description")}
      meta={stats ? t("settings.privacy.stats.count", { count: stats.total }) : undefined}
      actionLabel={t("settings.privacy.view")}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) void load();
      }}
    >
      <div className="flex shrink-0 items-center justify-between gap-3 px-4 py-3">
        <span className="min-w-0 text-[13px] text-[var(--fg)]">
          {error ??
            (stats
              ? t("settings.privacy.stats.total", { count: stats.total })
              : t("settings.privacy.loading"))}
        </span>
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          {t("settings.privacy.stats.refresh")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {stats && (
          <>
            {group(
              t("settings.privacy.stats.byKind"),
              stats.byKind,
              (key) => kindLabels.get(key) ?? key,
            )}
            {group(
              t("settings.privacy.stats.byProvider"),
              stats.byProvider,
              (key) => providers.find((provider) => provider.id === key)?.label ?? key,
            )}
            {group(
              t("settings.privacy.stats.byProject"),
              stats.byProject,
              (key) => key.split("/").filter(Boolean).at(-1) ?? t("settings.privacy.stats.noProject"),
            )}
            {group(t("settings.privacy.stats.byDay"), stats.byDay, (key) => key)}
          </>
        )}
      </div>
    </PrivacyDialogRow>
  );
}
