import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { pickLocalizedText } from "../../i18n/index.ts";
import { isRemoteShell } from "../../lib/core-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { Switch } from "../ui/switch.tsx";
import type { PrivacyConfirmCopy } from "./PrivacyConfirm.tsx";
import { PrivacyKindsDialog } from "./PrivacyKindsDialog.tsx";
import { PrivacyListSection } from "./PrivacyListSection.tsx";
import { PrivacyModelRow } from "./PrivacyModelRow.tsx";
import { PrivacyPreviewButton } from "./PrivacyPreviewDialog.tsx";
import { PrivacyRecordsSection } from "./PrivacyRecordsSection.tsx";
import { PrivacyStatsSection } from "./PrivacyStatsSection.tsx";
import { type PrivacyKind, type PrivacyStatus } from "./privacy-policy.ts";

const CARD =
  "rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]";
const ROW = "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3";

const LABEL = "mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]";

interface PendingChange extends PrivacyConfirmCopy {
  readonly description: string;
  readonly run: () => void;
}

export function PrivacySettingsTab() {
  const { t, i18n } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const setAllowed = useCommandAllowed("privacy.set");
  const kindAllowed = useCommandAllowed("privacy.kind.set");
  const remote = isRemoteShell();

  const [status, setStatus] = useState<PrivacyStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingChange | null>(null);
  const [openKinds, setOpenKinds] = useState<PrivacyKind["category"] | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await getCoreClient().query({ name: "privacy.status", params: {} });
      setStatus(next as PrivacyStatus);
      setError(null);
    } catch (err) {
      setError(formatUserError(err, t));
    }
  }, [t]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    void load();
    return getCoreClient().onEvent((event) => {
      if (event.topic === "config.updated" || event.topic === "privacy.updated") void load();
    });
  }, [connectionState, load]);

  const save = async (name: string, payload: Record<string, unknown>) => {
    try {
      const next = await getCoreClient().dispatch({ name, payload });
      setStatus(next as PrivacyStatus);
      setError(null);
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  /** Runs a change at once, or after confirmation when it lowers protection. */
  const apply = (
    needsConfirm: boolean,
    description: string,
    run: () => void,
    copy?: PrivacyConfirmCopy,
  ) => {
    if (needsConfirm) setPending({ description, run, ...copy });
    else run();
  };

  const errorBanner = error && (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--fg)]"
    >
      <span className="min-w-0 break-words">{error}</span>
      <Button variant="ghost" size="sm" onClick={() => void load()}>
        {t("settings.privacy.retry")}
      </Button>
    </div>
  );

  if (!status) {
    return (
      <div className="space-y-3">
        {errorBanner || (
          <div className="text-[12px] text-[var(--fg-subtle)]">{t("settings.privacy.loading")}</div>
        )}
      </div>
    );
  }

  const kindLabels = new Map(
    status.kinds.map((kind) => [kind.kind, pickLocalizedText(kind.label, i18n.language)]),
  );

  const toggleRow = (
    key: "enabled" | "secrets" | "personal",
    category?: PrivacyKind["category"],
  ) => {
    const label = t(`settings.privacy.${key}`);
    return (
      <div data-setting-id={`privacy.${key}`} className={ROW}>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-[var(--fg)]">{label}</div>
          <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
            {t(`settings.privacy.${key}Hint`)}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {category && (
            <Button
              variant="secondary"
              size="sm"
              className="touch-target"
              aria-label={`${t("settings.privacy.perKind")}: ${label}`}
              disabled={!status[key]}
              onClick={() => setOpenKinds(category)}
            >
              {t("settings.privacy.perKind")}
            </Button>
          )}
          <Switch
            aria-label={label}
            checked={status[key]}
            disabled={remote || !setAllowed}
            onCheckedChange={(checked) =>
              apply(
                !checked,
                t("settings.privacy.confirm.switchOff", { name: label }),
                () => void save("privacy.set", { [key]: checked }),
              )
            }
          />
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {errorBanner}
      {status.enabled && !status.detectorReady && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--fg)]"
        >
          <span className="min-w-0">{t("settings.privacy.noDetector")}</span>
          <Button variant="ghost" size="sm" onClick={() => openSettings("plugins")}>
            {t("settings.privacy.openPlugins")}
          </Button>
        </div>
      )}
      {remote && (
        <div className="text-[11.5px] text-[var(--fg-subtle)]">{t("settings.privacy.remote")}</div>
      )}

      <section>
        <div className="mb-2 flex items-center justify-between gap-3">
          <div className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
            {t("settings.privacy.protection")}
          </div>
          <PrivacyPreviewButton status={status} kindLabels={kindLabels} />
        </div>
        <div className={CARD}>
          {toggleRow("enabled")}
          <div className="ui-disclosure" data-open={status.enabled}>
            <div className="ui-disclosure-inner" inert={!status.enabled || undefined}>
              <div className="border-t border-[var(--border)]">
                {toggleRow("secrets", "secret")}
              </div>
              <div className="border-t border-[var(--border)]">
                {toggleRow("personal", "personal")}
                <PrivacyModelRow personal={status.personal} apply={apply} />
              </div>
            </div>
          </div>
        </div>
        <p className="mt-2 text-[11.5px] leading-[17px] text-[var(--fg-subtle)]">
          {t("settings.privacy.footnote")}
        </p>
      </section>

      <section>
        <div className={LABEL}>{t("settings.privacy.data")}</div>
        <div className={CARD}>
          <PrivacyListSection list="terms" count={status.terms} />
          <PrivacyListSection list="allow" count={status.allow} />
          <PrivacyRecordsSection kindLabels={kindLabels} providers={status.providers} />
          <PrivacyStatsSection kindLabels={kindLabels} providers={status.providers} />
        </div>
      </section>

      {(["secret", "personal"] as const).map((category) => (
        <PrivacyKindsDialog
          key={category}
          title={t(`settings.privacy.${category === "secret" ? "secrets" : "personal"}`)}
          kinds={status.kinds.filter((kind) => kind.category === category)}
          kindLabels={kindLabels}
          editable={!remote && kindAllowed}
          open={openKinds === category}
          onClose={() => setOpenKinds(null)}
          onChange={(kind, action) => void save("privacy.kind.set", { kind, action })}
        />
      ))}

      <ConfirmDialog
        open={pending !== null}
        title={pending?.title ?? t("settings.privacy.confirm.title")}
        description={pending?.description ?? ""}
        confirmLabel={pending?.confirmLabel ?? t("settings.privacy.confirm.confirm")}
        cancelLabel={t("settings.privacy.confirm.cancel")}
        confirmVariant="danger"
        onConfirm={() => {
          pending?.run();
          setPending(null);
        }}
        onCancel={() => setPending(null)}
      />
    </div>
  );
}
