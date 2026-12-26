import { AlertCircle, ArrowRight, FlaskConical, Plus, Trash2 } from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  type DesktopModelRedirectRule,
  getCoreClient,
  useSessionStore,
} from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { findModelEntryByRef } from "../models/model-display.ts";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import {
  extractPatternProviderId,
  redirectRuleTargets,
} from "../models/model-redirect-match.ts";
import {
  ProviderIcon,
  resolveProviderBrandIcon,
} from "../models/ProviderIcon.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { ModelRedirectRuleDialog } from "./ModelRedirectRuleDialog.tsx";
import { ModelRedirectTestDialog } from "./ModelRedirectTestDialog.tsx";

export function ModelRedirectsSection() {
  const { t } = useTranslation();
  const providers = useSessionStore((s) => s.providers);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const rules = useSessionStore((s) => s.modelRedirects);
  const refreshModels = useSessionStore((s) => s.refreshModels);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [testOpen, setTestOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);

  const providerById = useMemo(
    () => new Map(providers.map((p) => [p.id, p])),
    [providers],
  );

  const handleToggleRule = async (
    rule: DesktopModelRedirectRule,
    enabled: boolean,
  ) => {
    setBusyKey(rule.from);
    try {
      await getCoreClient().dispatch({
        name: "model.redirect.set",
        payload: {
          from: rule.from,
          to: rule.to,
          enabled,
          fallbackOnUnavailable: rule.fallbackOnUnavailable !== false,
        },
      });
      await refreshModels();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveRule = async (from: string) => {
    setBusyKey(from);
    try {
      await getCoreClient().dispatch({
        name: "model.redirect.remove",
        payload: { from },
      });
      await refreshModels();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const renderEndpoint = (pattern: string) => {
    if (!pattern.endsWith("*")) {
      const entry = findModelEntryByRef(pattern, modelEntries);
      return (
        <ModelIdentityLabel
          entry={entry ?? null}
          model={pattern}
          iconSize={13}
          detailOnHover
          className="min-w-0 text-[12px] font-medium"
        />
      );
    }
    const pid = extractPatternProviderId(pattern);
    const prov = pid ? providerById.get(pid) : undefined;
    const brand = resolveProviderBrandIcon({
      id: pid ?? pattern,
      label: prov?.label,
      api: prov?.api,
      baseUrl: prov?.baseUrl,
    });
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <ProviderIcon brand={brand} size={13} className="shrink-0" />
        <span className="truncate font-mono text-[12px]">{pattern}</span>
      </span>
    );
  };

  const activeRuleCount = rules.filter((r) => r.enabled !== false).length;

  return (
    <section
      data-setting-id="defaultModels.redirects"
      className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]"
    >
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-medium text-[var(--fg)]">
              {t("models.redirectsTitle")}
            </span>
            {rules.length > 0 && (
              <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium tabular-nums text-[var(--fg-muted)]">
                {activeRuleCount}/{rules.length}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
            {t("models.redirectsDesc")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setTestOpen(true)}
            className="gap-1"
          >
            <FlaskConical className="size-3.5" strokeWidth={1.5} />
            <span>{t("models.redirectsTestButton")}</span>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setAddOpen(true)}
            className="gap-1"
          >
            <Plus className="size-3.5" strokeWidth={1.5} />
            <span>{t("models.redirectsAddButton")}</span>
          </Button>
        </div>
      </div>

      <div className="space-y-0.5 border-t border-[var(--border)] py-1.5">
        {rules.length === 0 ? (
          <div className="px-4 py-2 text-[12px] leading-4 text-[var(--fg-muted)]">
            {t("models.redirectsEmptyHint")}
          </div>
        ) : (
          rules.map((rule) => {
            const enabled = rule.enabled !== false;
            const isBusy = busyKey === rule.from;
            const targets = redirectRuleTargets(rule);
            const inactiveProviderIds = enabled
              ? [
                  ...new Set(
                    targets
                      .map(extractPatternProviderId)
                      .filter((id) => id !== undefined && !providerById.get(id)?.enabled),
                  ),
                ]
              : [];

            return (
              <div
                key={rule.from}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 transition-colors duration-[120ms] hover:bg-[var(--hover)]/50"
              >
                <div
                  className={cn(
                    "flex min-w-0 flex-1 flex-wrap items-center gap-2",
                    enabled
                      ? "text-[var(--fg)]"
                      : "text-[var(--fg-subtle)] opacity-60",
                  )}
                >
                  <span className={cn(!enabled && "line-through")}>
                    {renderEndpoint(rule.from)}
                  </span>
                  <ArrowRight
                    className="size-3 shrink-0 text-[var(--fg-subtle)]"
                    strokeWidth={1.5}
                  />
                  {targets.map((target, index) => (
                    <Fragment key={target}>
                      {index > 0 && (
                        <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                          {t("models.redirectsThenTarget")}
                        </span>
                      )}
                      <span className={cn(!enabled && "line-through")}>
                        {renderEndpoint(target)}
                      </span>
                    </Fragment>
                  ))}
                  {rule.fallbackOnUnavailable === false && (
                    <Tooltip content={t("models.redirectsStrictTooltip")} side="top">
                      <span className="inline-flex h-[18px] shrink-0 cursor-default items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
                        {t("models.redirectsStrictBadge")}
                      </span>
                    </Tooltip>
                  )}
                  {inactiveProviderIds.length > 0 && (
                    <Tooltip
                      content={t("models.redirectsTargetProviderInactive", {
                        provider: inactiveProviderIds.join(", "),
                      })}
                      side="top"
                    >
                      <span className="inline-flex h-[18px] shrink-0 cursor-default items-center gap-1 rounded-[5px] bg-[var(--warning)]/12 px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg)]">
                        <AlertCircle
                          className="size-3 text-[var(--warning)]"
                          strokeWidth={1.5}
                        />
                        <span>{t("models.redirectsTargetInactiveBadge")}</span>
                      </span>
                    </Tooltip>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <Switch
                    size="sm"
                    checked={enabled}
                    disabled={isBusy}
                    aria-label={t("models.redirectsToggleAria", {
                      from: rule.from,
                    })}
                    onCheckedChange={(v) => void handleToggleRule(rule, v)}
                  />
                  <IconButton
                    small
                    disabled={isBusy}
                    label={t("models.redirectsRemove")}
                    onClick={() => void handleRemoveRule(rule.from)}
                  >
                    <Trash2 className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                </div>
              </div>
            );
          })
        )}
      </div>

      <ModelRedirectTestDialog open={testOpen} onClose={() => setTestOpen(false)} />
      <ModelRedirectRuleDialog open={addOpen} onClose={() => setAddOpen(false)} />
    </section>
  );
}
