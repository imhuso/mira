import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import {
  SegmentedControl,
  type SegmentedOption,
} from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";

type PromptCacheRetention = "short" | "long";

interface PromptCacheSettingsState {
  readonly retention: PromptCacheRetention;
  readonly warming: boolean;
}

const DEFAULT_STATE: PromptCacheSettingsState = {
  retention: "short",
  warming: true,
};

function isValidPromptCacheState(
  value: unknown,
): value is PromptCacheSettingsState {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    (rec.retention === "short" || rec.retention === "long") &&
    typeof rec.warming === "boolean"
  );
}

export function PromptCacheSettingsSection() {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const [settings, setSettings] =
    useState<PromptCacheSettingsState>(DEFAULT_STATE);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (connectionState !== "connected") return;
    let cancelled = false;
    const client = getCoreClient();

    void client
      .query<Record<string, never>, PromptCacheSettingsState>({
        name: "prompt-cache.get",
        params: {},
      })
      .then((res) => {
        if (!cancelled && isValidPromptCacheState(res)) {
          setSettings(res);
          setErrorMsg(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setErrorMsg(formatUserError(err, t));
      });

    const unsub = client.onEvent((ev) => {
      if (ev.topic !== "config.updated") return;
      const payload = ev.payload as {
        key?: string;
        value?: unknown;
      };
      if (payload?.key === "promptCache" && isValidPromptCacheState(payload.value)) {
        setSettings(payload.value);
      } else if (
        payload?.key === "promptCache.retention" &&
        (payload.value === "short" || payload.value === "long")
      ) {
        const nextRetention = payload.value;
        setSettings((prev) => ({ ...prev, retention: nextRetention }));
      } else if (
        payload?.key === "promptCache.warming" &&
        typeof payload.value === "boolean"
      ) {
        const nextWarming = payload.value;
        setSettings((prev) => ({ ...prev, warming: nextWarming }));
      }
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [connectionState, t]);

  const updatePromptCache = (patch: Partial<PromptCacheSettingsState>) => {
    const previous = settings;
    const optimistic = { ...settings, ...patch };
    setSettings(optimistic);
    if (connectionState !== "connected") return;
    void getCoreClient()
      .dispatch<Partial<PromptCacheSettingsState>, PromptCacheSettingsState>({
        name: "prompt-cache.set",
        payload: patch,
      })
      .then((res) => {
        if (isValidPromptCacheState(res)) {
          setSettings(res);
          setErrorMsg(null);
        }
      })
      .catch((err) => {
        setSettings(previous);
        setErrorMsg(formatUserError(err, t));
      });
  };

  const retentionOptions: SegmentedOption<PromptCacheRetention>[] = [
    {
      value: "short",
      label: t("settings.general.promptCacheRetentionShort"),
    },
    {
      value: "long",
      label: t("settings.general.promptCacheRetentionLong"),
    },
  ];

  return (
    <section>
      <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
        {t("settings.general.promptCacheSection")}
      </div>
      {errorMsg && (
        <div className="mb-2 rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_30%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,var(--surface-raised))] px-3.5 py-2 text-[12px] text-[var(--danger)]">
          {errorMsg}
        </div>
      )}
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div
          data-setting-id="general.promptCache.warming"
          className="flex items-center justify-between gap-4 px-4 py-3"
        >
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.promptCacheWarming")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.general.promptCacheWarmingHint")}
            </div>
          </div>
          <div className="shrink-0">
            <Switch
              checked={settings.warming}
              onCheckedChange={(checked) =>
                updatePromptCache({ warming: checked })
              }
              aria-label={t("settings.general.promptCacheWarming")}
            />
          </div>
        </div>

        <div
          data-setting-id="general.promptCache.retention"
          className="flex items-center justify-between gap-4 border-t border-[var(--border)] px-4 py-3"
        >
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.promptCacheRetention")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.general.promptCacheRetentionHint")}
            </div>
          </div>
          <div className="shrink-0">
            <SegmentedControl
              aria-label={t("settings.general.promptCacheRetention")}
              value={settings.retention}
              onValueChange={(next) =>
                updatePromptCache({ retention: next })
              }
              options={retentionOptions}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
