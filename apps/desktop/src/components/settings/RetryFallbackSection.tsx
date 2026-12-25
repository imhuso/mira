import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/cn.ts";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { toast } from "../../store/toast-store.ts";
import { ModelHealthEntriesPanel } from "../models/ModelHealthEntriesPanel.tsx";
import { Select } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";

type FallbackOnValue = "any" | "usage-limit" | "except-usage-limit";
type RevertPolicyValue = "cooldown-expiry" | "never";

interface RetryPolicyState {
  readonly modelFallback: boolean;
  readonly fallbackOn: FallbackOnValue;
  readonly maxDelayMs: number;
  readonly fallbackRevertPolicy: RevertPolicyValue;
  readonly waitForUsageReset: boolean;
}

const DEFAULT_POLICY: RetryPolicyState = {
  modelFallback: true,
  fallbackOn: "any",
  maxDelayMs: 300_000,
  fallbackRevertPolicy: "cooldown-expiry",
  waitForUsageReset: false,
};

const MAX_DELAY_OPTIONS = [
  { value: 60_000, labelKey: "models.retryMaxDelay1m" },
  { value: 180_000, labelKey: "models.retryMaxDelay3m" },
  { value: 300_000, labelKey: "models.retryMaxDelay5m" },
  { value: 600_000, labelKey: "models.retryMaxDelay10m" },
  { value: 0, labelKey: "models.retryMaxDelayUnlimited" },
] as const;

function unwrapConfigValue(res: unknown): unknown {
  return res && typeof res === "object" && "value" in res
    ? (res as { value?: unknown }).value
    : res;
}

interface RetryFallbackSectionProps {
  readonly scope?: "global" | "project" | "local";
  readonly cwd?: string;
}

export function RetryFallbackSection({ scope = "global", cwd }: RetryFallbackSectionProps) {
  const { t } = useTranslation();
  const modelHealthEntries = useSessionStore((s) => s.modelHealthEntries);
  const [policy, setPolicy] = useState<RetryPolicyState>(DEFAULT_POLICY);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const loadPolicy = useCallback(async () => {
    const client = getCoreClient();
    const queryKey = (key: string) =>
      client
        .query<{ key: string; cwd?: string }, unknown>({
          name: "config.get",
          params: cwd ? { key, cwd } : { key },
        })
        .then(unwrapConfigValue)
        .catch(() => undefined);

    const [modelFallback, fallbackOn, maxDelayMs, fallbackRevertPolicy, waitForUsageReset] =
      await Promise.all([
        queryKey("retry.modelFallback"),
        queryKey("retry.fallbackOn"),
        queryKey("retry.maxDelayMs"),
        queryKey("retry.fallbackRevertPolicy"),
        queryKey("retry.waitForUsageReset"),
      ]);

    setPolicy({
      modelFallback: typeof modelFallback === "boolean" ? modelFallback : true,
      fallbackOn:
        fallbackOn === "any" ||
        fallbackOn === "usage-limit" ||
        fallbackOn === "except-usage-limit"
          ? fallbackOn
          : "any",
      maxDelayMs:
        typeof maxDelayMs === "number" && Number.isFinite(maxDelayMs) && maxDelayMs >= 0
          ? maxDelayMs
          : 300_000,
      fallbackRevertPolicy:
        fallbackRevertPolicy === "cooldown-expiry" || fallbackRevertPolicy === "never"
          ? fallbackRevertPolicy
          : "cooldown-expiry",
      waitForUsageReset: waitForUsageReset === true,
    });
  }, [cwd]);

  useEffect(() => {
    void loadPolicy();
    const client = getCoreClient();
    const unsub = client.onEvent((ev) => {
      if (ev.topic === "config.updated") {
        void loadPolicy();
      }
    });
    return () => unsub();
  }, [loadPolicy]);

  // Collapsed by default as a low-frequency setting; open when it carries live state or custom values.
  const customized =
    policy.modelFallback !== DEFAULT_POLICY.modelFallback ||
    policy.fallbackOn !== DEFAULT_POLICY.fallbackOn ||
    policy.maxDelayMs !== DEFAULT_POLICY.maxDelayMs ||
    policy.fallbackRevertPolicy !== DEFAULT_POLICY.fallbackRevertPolicy ||
    policy.waitForUsageReset !== DEFAULT_POLICY.waitForUsageReset;
  useEffect(() => {
    if (customized || modelHealthEntries.length > 0) setOpen(true);
  }, [customized, modelHealthEntries.length]);

  const updateKey = async (key: string, value: unknown) => {
    setSavingKey(key);
    try {
      await getCoreClient().dispatch({
        name: "config.set",
        payload: {
          key,
          value,
          scope,
          ...(cwd ? { cwd } : {}),
        },
      });
      await loadPolicy();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setSavingKey(null);
    }
  };

  const maxDelayOptions = [
    ...MAX_DELAY_OPTIONS.map((opt) => ({
      value: String(opt.value),
      label: t(opt.labelKey),
    })),
    ...(MAX_DELAY_OPTIONS.some((o) => o.value === policy.maxDelayMs)
      ? []
      : [
          {
            value: String(policy.maxDelayMs),
            label: `${Math.round(policy.maxDelayMs / 1000)}s`,
          },
        ]),
  ];

  return (
    <section className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center gap-3 rounded-[12px] px-4 py-3 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
      >
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-[var(--fg)]">
            {t("models.retrySectionTitle")}
          </div>
          <p className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
            {t("models.retrySectionDesc")}
          </p>
        </div>
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
            open && "rotate-90",
          )}
          strokeWidth={1.5}
        />
      </button>

      <div className="ui-disclosure" data-open={open}>
        <div className="ui-disclosure-inner" inert={!open || undefined}>
      <div className="border-t border-[var(--border)]">
        {/* 1. Fallback trigger */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("models.retryFallbackOnLabel")}
            </div>
            <div className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
              {t("models.retryFallbackOnDesc")}
            </div>
          </div>
          <Select<FallbackOnValue>
            size="sm"
            aria-label={t("models.retryFallbackOnLabel")}
            value={policy.fallbackOn}
            disabled={!policy.modelFallback || savingKey === "retry.fallbackOn"}
            onValueChange={(v) => void updateKey("retry.fallbackOn", v)}
            options={[
              { value: "any", label: t("models.retryFallbackOnAny") },
              { value: "usage-limit", label: t("models.retryFallbackOnUsageLimit") },
              {
                value: "except-usage-limit",
                label: t("models.retryFallbackOnExceptUsageLimit"),
              },
            ]}
          />
        </div>

        {/* 2. Max retry delay */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("models.retryMaxDelayLabel")}
            </div>
            <div className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
              {t("models.retryMaxDelayDesc")}
            </div>
          </div>
          <Select
            size="sm"
            aria-label={t("models.retryMaxDelayLabel")}
            value={String(policy.maxDelayMs)}
            disabled={savingKey === "retry.maxDelayMs"}
            onValueChange={(v) =>
              void updateKey("retry.maxDelayMs", Number.parseInt(v, 10))
            }
            options={maxDelayOptions}
          />
        </div>

        {/* 3. Auto-revert policy */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("models.retryRevertPolicyLabel")}
            </div>
            <div className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
              {t("models.retryRevertPolicyDesc")}
            </div>
          </div>
          <Select<RevertPolicyValue>
            size="sm"
            aria-label={t("models.retryRevertPolicyLabel")}
            value={policy.fallbackRevertPolicy}
            disabled={savingKey === "retry.fallbackRevertPolicy"}
            onValueChange={(v) => void updateKey("retry.fallbackRevertPolicy", v)}
            options={[
              {
                value: "cooldown-expiry",
                label: t("models.retryRevertCooldownExpiry"),
              },
              { value: "never", label: t("models.retryRevertNever") },
            ]}
          />
        </div>

        {/* 4. Wait for authoritative usage reset */}
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("models.retryWaitForUsageResetLabel")}
            </div>
            <div className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
              {t("models.retryWaitForUsageResetDesc")}
            </div>
          </div>
          <Switch
            size="sm"
            checked={policy.waitForUsageReset}
            disabled={savingKey === "retry.waitForUsageReset"}
            aria-label={t("models.retryWaitForUsageResetLabel")}
            onCheckedChange={(checked) =>
              void updateKey("retry.waitForUsageReset", checked)
            }
          />
        </div>
      </div>
        </div>
      </div>

      {/* Quietly rendered ONLY when at least one provider/model is actively cooling down */}
      {modelHealthEntries.length > 0 && (
        <div className="border-t border-[var(--border)] px-4 py-2.5">
          <ModelHealthEntriesPanel entries={modelHealthEntries} showHeader />
        </div>
      )}
    </section>
  );
}
