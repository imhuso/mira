import type { BrowserEnvironmentView, BrowserExitView } from "@mira/ui-api";
import { AlertTriangle, Check, ChevronRight, Globe, Minus, Plus, RefreshCw } from "lucide-react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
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

/**
 * Default page of the built-in browser: an address field, recent sites, and a
 * folded report of what websites can observe. The report makes outbound
 * requests, so nothing is checked until the user opens it.
 */
export function BrowserStartPage({
  tabId,
  recentSites,
  inputRef,
  onNavigate,
  onNewTab,
}: {
  readonly tabId?: string;
  readonly recentSites: readonly string[];
  readonly inputRef?: RefObject<HTMLInputElement | null>;
  readonly onNavigate?: (address: string) => void;
  readonly onNewTab?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [address, setAddress] = useState("");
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

  useEffect(
    () => () => {
      requestRef.current++;
    },
    [],
  );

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
        {onNavigate && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (address.trim()) onNavigate(address);
            }}
          >
            <input
              ref={inputRef}
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              aria-label={t("browser.startAddress")}
              placeholder={t("browser.urlPlaceholder")}
              className="ui-input h-9 w-full rounded-[9px] text-[13px]"
            />
          </form>
        )}

        {onNavigate && recentSites.length > 0 && (
          <section>
            <h3 className="mb-1 text-[12px] font-medium text-[var(--fg-muted)]">
              {t("browser.recentSites")}
            </h3>
            <ul>
              {recentSites.map((site) => (
                <li key={site}>
                  <button
                    type="button"
                    onClick={() => onNavigate(site)}
                    className="flex h-8 w-full items-center gap-2 rounded-[7px] px-2 text-left text-[12px] text-[var(--fg)] hover:bg-[var(--hover)]"
                  >
                    <Globe className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
                    <span className="truncate">{site.replace(/^https?:\/\//, "")}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {onNewTab && (
          <Button size="sm" variant="secondary" className="self-start" onClick={onNewTab}>
            <Plus className="size-3.5" strokeWidth={1.5} />
            <span>{t("browser.newTab")}</span>
          </Button>
        )}

        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            if (!open && !env && !loading) void load();
          }}
          className="flex min-h-8 w-full items-center gap-2 text-left text-[12px]"
        >
          <ChevronRight
            className={cn("size-3.5 shrink-0 text-[var(--fg-subtle)]", open && "rotate-90")}
            strokeWidth={1.5}
          />
          <span className="shrink-0 font-medium text-[var(--fg)]">
            {t("browser.environment.title")}
          </span>
          <span className="min-w-0 text-[var(--fg-muted)]">
            {error ??
              (loading
                ? t("browser.environment.checking")
                : !env
                  ? t("browser.environment.notChecked")
                  : warnings > 0
                    ? t("browser.environment.summaryWarn", { count: warnings })
                    : t("browser.environment.summaryPass"))}
          </span>
        </button>

        {open && (
          <>
            <Button
              size="sm"
              variant="ghost"
              className="self-start"
              disabled={loading}
              onClick={() => void load()}
            >
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} strokeWidth={1.5} />
              <span>{t("browser.environment.recheck")}</span>
            </Button>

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
          </>
        )}
      </div>
    </div>
  );
}
