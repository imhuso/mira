import type { BrowserEnvironmentView, BrowserExitView } from "@mira/ui-api";
import { AlertTriangle, Check, Minus, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { Button } from "../ui/button.tsx";
import { Skeleton } from "../ui/skeleton.tsx";

const STATUS_ICON = {
  pass: { Icon: Check, className: "text-[var(--success)]" },
  warn: { Icon: AlertTriangle, className: "text-[var(--warning)]" },
  unknown: { Icon: Minus, className: "text-[var(--fg-subtle)]" },
} as const;

function Row({ label, value }: { readonly label: string; readonly value?: string }) {
  return (
    <div className="flex min-h-7 items-start justify-between gap-4 py-1 text-[12px]">
      <span className="shrink-0 text-[var(--fg-muted)]">{label}</span>
      {value === undefined ? (
        <Skeleton className="mt-1 h-3 w-32" />
      ) : (
        <span className="min-w-0 select-text text-right text-[var(--fg)] [overflow-wrap:anywhere]">
          {value}
        </span>
      )}
    </div>
  );
}

/** Default page of the built-in browser: what websites can observe about it. */
export function BrowserStartPage({
  tabId,
  onNewTab,
}: {
  readonly tabId?: string;
  readonly onNewTab?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [env, setEnv] = useState<BrowserEnvironmentView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await getCoreClient().dispatch<{ tabId?: string }, BrowserEnvironmentView>({
        name: "browser.environment",
        payload: tabId ? { tabId } : {},
      });
      if (request === requestRef.current) setEnv(next);
    } catch (err) {
      if (request === requestRef.current) setError(formatUserError(err, t));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [tabId, t]);

  useEffect(() => {
    setEnv(null);
    void load();
    return () => {
      requestRef.current++;
    };
  }, [load]);

  const formatExit = (exit: BrowserExitView | undefined) => {
    if (!exit) return t("browser.environment.unavailable");
    const country = exit.country
      ? new Intl.DisplayNames([i18n.language], { type: "region" }).of(exit.country)
      : undefined;
    return [exit.ip, [country, exit.city].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
  };

  const network = env?.network;
  const fp = env?.fingerprint;
  const warnings = env?.checks.filter((c) => c.status === "warn").length ?? 0;

  return (
    <div className="ui-fade-in min-h-0 flex-1 overflow-y-auto bg-[var(--bg)] px-4 py-6">
      <div className="mx-auto flex w-full max-w-[520px] flex-col gap-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h2 className="text-[14px] font-medium text-[var(--fg)]">
              {t("browser.environment.title")}
            </h2>
            <p className="min-h-[18px] text-[12px] leading-[18px] text-[var(--fg-muted)]">
              {error ??
                (!env
                  ? t("browser.environment.checking")
                  : warnings > 0
                    ? t("browser.environment.summaryWarn", { count: warnings })
                    : t("browser.environment.summaryPass"))}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="sm" variant="ghost" disabled={loading} onClick={() => void load()}>
              <RefreshCw
                className={cn("size-3.5", loading && "animate-spin")}
                strokeWidth={1.5}
              />
              <span>{t("browser.environment.recheck")}</span>
            </Button>
            {onNewTab && (
              <Button size="sm" variant="secondary" onClick={onNewTab}>
                <Plus className="size-3.5" strokeWidth={1.5} />
                <span>{t("browser.newTab")}</span>
              </Button>
            )}
          </div>
        </div>

        {!(error && !env) && (
          <section>
            <h3 className="mb-1 text-[12px] font-medium text-[var(--fg-muted)]">
              {t("browser.environment.network")}
            </h3>
            <Row
              label={t("browser.environment.routeLabel")}
              value={network && t(`browser.environment.routes.${network.route}`)}
            />
            {network?.systemProxy && (
              <Row label={t("browser.environment.systemProxy")} value={network.systemProxy} />
            )}
            <Row
              label={t("browser.environment.exitLabel")}
              value={network && formatExit(network.exit)}
            />
            <Row
              label={t("browser.environment.cloudflareExit")}
              value={network && formatExit(network.cloudflare)}
            />
            {network?.exit?.organization && (
              <Row
                label={t("browser.environment.organization")}
                value={network.exit.organization}
              />
            )}
          </section>
        )}

        {tabId && !(error && !env) && (
          <section>
            <h3 className="mb-1 text-[12px] font-medium text-[var(--fg-muted)]">
              {t("browser.environment.fingerprint")}
            </h3>
            <Row label={t("browser.environment.fingerprintId")} value={fp?.id} />
            <Row label={t("browser.environment.userAgent")} value={fp?.userAgent} />
            <Row label={t("browser.environment.platform")} value={fp?.platform} />
            <Row label={t("browser.environment.languages")} value={fp?.languages.join(", ")} />
            <Row label={t("browser.environment.timezone")} value={fp?.timezone} />
            <Row label={t("browser.environment.screen")} value={fp?.screen} />
            <Row
              label={t("browser.environment.cpuCores")}
              value={fp && String(fp.cpuCores)}
            />
            <Row
              label={t("browser.environment.renderer")}
              value={fp && (fp.renderer || t("browser.environment.unavailable"))}
            />
          </section>
        )}

        {env && (
          <section>
            <h3 className="mb-1 text-[12px] font-medium text-[var(--fg-muted)]">
              {t("browser.environment.checks")}
            </h3>
            {env.checks.map(({ id, status }) => {
              const { Icon, className } = STATUS_ICON[status];
              return (
                <div key={id} className="flex items-start gap-2 py-1 text-[12px] leading-[18px]">
                  <Icon
                    className={cn("mt-0.5 size-3.5 shrink-0", className)}
                    strokeWidth={1.75}
                  />
                  <span className="text-[var(--fg)]">
                    {t(`browser.environment.checkResult.${id}.${status}`)}
                  </span>
                </div>
              );
            })}
          </section>
        )}

        <p className="text-[11.5px] leading-[17px] text-[var(--fg-subtle)]">
          {t("browser.environment.note")}
        </p>
      </div>
    </div>
  );
}
