import type { StoragePolicy, StoragePolicyRule } from "@mira/ui-api";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { type StorageRuleId, updateStorageRule } from "../../lib/storage-client.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { Select } from "../ui/select.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import { Switch } from "../ui/switch.tsx";
import {
  SettingsCard,
  SettingsDisclosure,
  SettingsNotice,
  SettingsRow,
  SettingsSection,
} from "./settings-layout.tsx";
import { storageIdText } from "./storage-view.ts";

const RULES: readonly StorageRuleId[] = [
  "subagentSessions",
  "subagentTranscripts",
  "archivedTranscripts",
];
const DAY_CHOICES = [1, 2, 3, 7, 14, 30, 60, 90, 180, 365];

interface Pending {
  readonly rule: StorageRuleId;
  readonly patch: Partial<StoragePolicyRule>;
  readonly days: number;
}

export function StorageAutomaticSection({
  policy,
  error,
  connected,
  onRetry,
  onChanged,
}: {
  readonly policy: StoragePolicy | null;
  readonly error: string | undefined;
  readonly connected: boolean;
  readonly onRetry: () => void;
  readonly onChanged: (policy: StoragePolicy) => void;
}) {
  const { t } = useTranslation();
  const editable = useCommandAllowed("storage.policy.set") && connected;
  const openSettingsItem = useSettingsStore((s) => s.openSettingsItem);
  const [pending, setPending] = useState<Pending | null>(null);
  const [saving, setSaving] = useState(false);
  const closeConfirm = useCallback(() => setPending(null), []);

  const save = async (rule: StorageRuleId, patch: Partial<StoragePolicyRule>) => {
    setSaving(true);
    try {
      onChanged(await updateStorageRule(rule, patch));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setSaving(false);
      setPending(null);
    }
  };

  /** Saves at once, or after confirmation when more content would be deleted. */
  const change = (
    rule: StorageRuleId,
    current: StoragePolicyRule,
    patch: Partial<StoragePolicyRule>,
  ) => {
    const next = { ...current, ...patch };
    if (next.enabled && (!current.enabled || next.days < current.days)) {
      setPending({ rule, patch, days: next.days });
    } else {
      void save(rule, patch);
    }
  };

  const ruleRow = (rule: StorageRuleId, current: StoragePolicyRule, defaultDays: number) => {
    const label = t(`settings.storage.automatic.rules.${rule}`);
    const days = [...new Set([...DAY_CHOICES, current.days, defaultDays])].sort((a, b) => a - b);
    return (
      <SettingsRow
        key={rule}
        title={label}
        hint={t(`settings.storage.automatic.rules.${rule}Hint`)}
      >
        <Select
          size="sm"
          aria-label={t("settings.storage.automatic.keepFor", { name: label })}
          value={String(current.days)}
          disabled={!editable || saving || !current.enabled}
          onValueChange={(value) => {
            if (Number(value) !== current.days) change(rule, current, { days: Number(value) });
          }}
          options={days.map((value) => ({
            value: String(value),
            label:
              value === defaultDays
                ? t("settings.storage.automatic.defaultDays", { count: value })
                : t("settings.storage.days", { count: value }),
          }))}
        />
        <Switch
          aria-label={label}
          checked={current.enabled}
          disabled={!editable || saving}
          onCheckedChange={(enabled) => change(rule, current, { enabled })}
        />
      </SettingsRow>
    );
  };

  return (
    <SettingsSection id="storage.automatic" title={t("settings.storage.automatic.title")}>
      {error && <SettingsNotice message={error} onRetry={onRetry} />}
      {!policy && !error && (
        <SettingsCard>
          <ListSkeleton rows={3} />
        </SettingsCard>
      )}
      {policy && (
        <SettingsCard>
          {RULES.map((rule) => ruleRow(rule, policy[rule], policy.defaults[rule].days))}
          <SettingsRow
            title={t("settings.storage.automatic.worktrees")}
            hint={
              policy.worktrees.archivedDays > 0
                ? t("settings.storage.automatic.worktreesOn", {
                    count: policy.worktrees.archivedDays,
                  })
                : t("settings.storage.automatic.worktreesOff")
            }
          >
            <Button
              variant="secondary"
              size="sm"
              className="touch-target"
              onClick={() => openSettingsItem("general.worktreeCleanupArchivedDays")}
            >
              {t("settings.storage.automatic.openWorktrees")}
            </Button>
          </SettingsRow>
          {policy.fixedRules.length > 0 && (
            <SettingsDisclosure
              summary={
                <span className="text-[12px] text-[var(--fg-muted)]">
                  {t("settings.storage.automatic.fixed")}
                </span>
              }
            >
              <ul className="space-y-1 px-4 pb-3 text-[12px]">
                {policy.fixedRules.map((rule) => (
                  <li key={rule.id} className="flex justify-between gap-3">
                    <span className="min-w-0 break-words text-[var(--fg)]">
                      {storageIdText("fixedRules", rule.id, t)}
                    </span>
                    <span className="shrink-0 tabular-nums text-[var(--fg-muted)]">
                      {t("settings.storage.days", { count: rule.days })}
                    </span>
                  </li>
                ))}
              </ul>
            </SettingsDisclosure>
          )}
        </SettingsCard>
      )}
      <ConfirmDialog
        open={pending !== null}
        title={t("settings.storage.automatic.confirmTitle")}
        description={
          pending
            ? t("settings.storage.automatic.confirmBody", {
                name: t(`settings.storage.automatic.rules.${pending.rule}`),
                count: pending.days,
              })
            : ""
        }
        confirmLabel={t("settings.storage.automatic.confirmAction")}
        cancelLabel={t("common.cancel")}
        confirmVariant="danger"
        busy={saving}
        onConfirm={() => {
          if (pending) void save(pending.rule, pending.patch);
        }}
        onCancel={closeConfirm}
      />
    </SettingsSection>
  );
}
