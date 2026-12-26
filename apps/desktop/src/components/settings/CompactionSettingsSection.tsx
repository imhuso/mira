import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import {
  SegmentedControl,
  type SegmentedOption,
} from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";

type SmartShakeMode = "off" | "record" | "enabled";

interface CompactionSettingsState {
  readonly enabled: boolean;
  readonly thresholdPercent: number;
  readonly keepRecentTokens: number;
  readonly smartShake: {
    readonly mode: SmartShakeMode;
  };
}

const DEFAULT_STATE: CompactionSettingsState = {
  enabled: true,
  thresholdPercent: 60,
  keepRecentTokens: 20_000,
  smartShake: {
    mode: "record",
  },
};

function normalizeCompactionState(
  raw: Partial<CompactionSettingsState> | undefined,
  fallback: CompactionSettingsState = DEFAULT_STATE,
): CompactionSettingsState {
  const rawMode = raw?.smartShake?.mode;
  const mode: SmartShakeMode =
    rawMode === "off" || rawMode === "record" || rawMode === "enabled"
      ? rawMode
      : fallback.smartShake.mode;
  return {
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : fallback.enabled,
    thresholdPercent:
      typeof raw?.thresholdPercent === "number"
        ? raw.thresholdPercent
        : fallback.thresholdPercent,
    keepRecentTokens:
      typeof raw?.keepRecentTokens === "number"
        ? raw.keepRecentTokens
        : fallback.keepRecentTokens,
    smartShake: { mode },
  };
}

const THRESHOLD_PRESETS = [60, 75, 85, 90] as const;
const KEEP_RECENT_PRESETS = [10_000, 20_000, 40_000] as const;

export function CompactionSettingsSection() {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const [settings, setSettings] =
    useState<CompactionSettingsState>(DEFAULT_STATE);

  useEffect(() => {
    if (connectionState !== "connected") return;
    let cancelled = false;
    const client = getCoreClient();

    void client
      .query<Record<string, never>, Partial<CompactionSettingsState>>({
        name: "compaction.get",
        params: {},
      })
      .then((res) => {
        if (!cancelled && res && typeof res.enabled === "boolean") {
          setSettings((prev) => normalizeCompactionState(res, prev));
        }
      })
      .catch(() => {});

    const unsub = client.onEvent((ev) => {
      if (ev.topic !== "config.updated") return;
      const payload = ev.payload as {
        key?: string;
        value?: unknown;
      };
      if (
        payload?.key === "compaction" &&
        payload.value &&
        typeof payload.value === "object"
      ) {
        const val = payload.value as Partial<CompactionSettingsState>;
        if (typeof val.enabled === "boolean") {
          setSettings((prev) => normalizeCompactionState(val, prev));
        }
      } else if (
        payload?.key === "compaction.smartShake.mode" &&
        (payload.value === "off" ||
          payload.value === "record" ||
          payload.value === "enabled")
      ) {
        const mode = payload.value;
        setSettings((prev) => ({
          ...prev,
          smartShake: { mode },
        }));
      }
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [connectionState]);

  const updateCompaction = (patch: Partial<CompactionSettingsState>) => {
    const optimistic: CompactionSettingsState = {
      ...settings,
      ...patch,
      smartShake: patch.smartShake
        ? { ...settings.smartShake, ...patch.smartShake }
        : settings.smartShake,
    };
    setSettings(optimistic);
    if (connectionState !== "connected") return;
    void getCoreClient()
      .dispatch<Partial<CompactionSettingsState>, Partial<CompactionSettingsState>>({
        name: "compaction.set",
        payload: patch,
      })
      .then((res) => {
        if (res && typeof res.enabled === "boolean") {
          setSettings((prev) => normalizeCompactionState(res, prev));
        }
      })
      .catch(() => {});
  };

  const smartShakeOptions: SegmentedOption<SmartShakeMode>[] = [
    { value: "off", label: t("settings.general.compactionSmartShakeOff") },
    { value: "record", label: t("settings.general.compactionSmartShakeRecord") },
    { value: "enabled", label: t("settings.general.compactionSmartShakeEnabled") },
  ];

  const thresholdOptions: SegmentedOption<string>[] = THRESHOLD_PRESETS.map(
    (pct) => ({
      value: String(pct),
      label: `${pct}%`,
    }),
  );
  if (!(THRESHOLD_PRESETS as readonly number[]).includes(settings.thresholdPercent)) {
    thresholdOptions.push({
      value: String(settings.thresholdPercent),
      label: `${settings.thresholdPercent}%`,
    });
  }

  const keepRecentOptions: SegmentedOption<string>[] = KEEP_RECENT_PRESETS.map(
    (tok) => ({
      value: String(tok),
      label: `${Math.round(tok / 1000)}k`,
    }),
  );
  if (
    !(KEEP_RECENT_PRESETS as readonly number[]).includes(
      settings.keepRecentTokens,
    )
  ) {
    keepRecentOptions.push({
      value: String(settings.keepRecentTokens),
      label: `${Math.round(settings.keepRecentTokens / 1000)}k`,
    });
  }

  return (
    <section>
      <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
        {t("settings.general.compactionSection")}
      </div>
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div
          data-setting-id="general.compaction.enabled"
          className="flex items-center justify-between gap-4 px-4 py-3"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.compactionEnabled")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.general.compactionEnabledHint")}
            </div>
          </div>
          <Switch
            checked={settings.enabled}
            onCheckedChange={(checked) =>
              updateCompaction({ enabled: checked })
            }
            aria-label={t("settings.general.compactionEnabled")}
          />
        </div>

        <div className="ui-disclosure" data-open={settings.enabled}>
          <div className="ui-disclosure-inner">
            <div className="border-t border-[var(--border)]">
              <div
                data-setting-id="general.compaction.threshold"
                className="flex items-center justify-between gap-4 px-4 py-3"
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--fg)]">
                    {t("settings.general.compactionThreshold")}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                    {t("settings.general.compactionThresholdHint")}
                  </div>
                </div>
                <SegmentedControl
                  aria-label={t("settings.general.compactionThreshold")}
                  value={String(settings.thresholdPercent)}
                  onValueChange={(next) =>
                    updateCompaction({ thresholdPercent: Number(next) })
                  }
                  options={thresholdOptions}
                />
              </div>

              <div
                data-setting-id="general.compaction.keepRecent"
                className="flex items-center justify-between gap-4 px-4 py-3"
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--fg)]">
                    {t("settings.general.compactionKeepRecent")}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                    {t("settings.general.compactionKeepRecentHint")}
                  </div>
                </div>
                <SegmentedControl
                  aria-label={t("settings.general.compactionKeepRecent")}
                  value={String(settings.keepRecentTokens)}
                  onValueChange={(next) =>
                    updateCompaction({ keepRecentTokens: Number(next) })
                  }
                  options={keepRecentOptions}
                />
              </div>
            </div>
          </div>
        </div>

        <div
          data-setting-id="general.compaction.smartShakeMode"
          className="flex flex-col gap-2.5 border-t border-[var(--border)] px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.compactionSmartShakeMode")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.general.compactionSmartShakeModeHint")}
            </div>
          </div>
          <SegmentedControl
            aria-label={t("settings.general.compactionSmartShakeMode")}
            value={settings.smartShake.mode}
            onValueChange={(next) =>
              updateCompaction({ smartShake: { mode: next } })
            }
            options={smartShakeOptions}
          />
        </div>
      </div>
    </section>
  );
}
