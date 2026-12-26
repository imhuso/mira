import type { ChangeGatePolicy, ChangeGatePolicyPatch } from "@mira/ui-api";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";

interface ChangeGatePolicyResponse {
  readonly policy: ChangeGatePolicy;
}

const DEFAULT_POLICY: ChangeGatePolicy = {
  blockedPaths: [],
  sqlScan: true,
  blockedLabels: ["待人工验证"],
};

export interface ChangeGateSettingsSectionProps {
  /** When provided, reads and writes project-level overrides for this repository. */
  readonly projectPath?: string;
}

export function ChangeGateSettingsSection({
  projectPath,
}: ChangeGateSettingsSectionProps) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const [policy, setPolicy] = useState<ChangeGatePolicy>(DEFAULT_POLICY);
  const [blockedLabelsDraft, setBlockedLabelsDraft] = useState("待人工验证");
  const [blockedPathsDraft, setBlockedPathsDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const syncDrafts = useCallback((next: ChangeGatePolicy) => {
    setPolicy(next);
    setBlockedLabelsDraft(next.blockedLabels.join(", "));
    setBlockedPathsDraft(next.blockedPaths.join("\n"));
  }, []);

  const loadPolicy = useCallback(async () => {
    if (connectionState !== "connected") return;
    try {
      const res = await getCoreClient().query<
        { readonly cwd?: string },
        ChangeGatePolicyResponse
      >({
        name: "change.gate.policy.get",
        params: projectPath ? { cwd: projectPath } : {},
      });
      if (res?.policy) {
        syncDrafts(res.policy);
      }
    } catch {
      // Ignore transient query failure
    }
  }, [connectionState, projectPath, syncDrafts]);

  useEffect(() => {
    void loadPolicy();
    if (connectionState !== "connected") return;
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated" || ev.topic === "change.gate.updated") {
        void loadPolicy();
      }
    });
    return () => unsub();
  }, [connectionState, loadPolicy]);

  const applyPatch = useCallback(
    async (patch: ChangeGatePolicyPatch) => {
      if (connectionState !== "connected") return;
      setSaving(true);
      try {
        const res = await getCoreClient().dispatch<
          {
            readonly cwd?: string;
            readonly scope?: "global" | "project";
            readonly policy: ChangeGatePolicyPatch;
          },
          { readonly ok: boolean; readonly policy?: ChangeGatePolicy }
        >({
          name: "change.gate.policy.set",
          payload: {
            ...(projectPath ? { cwd: projectPath, scope: "project" } : { scope: "global" }),
            policy: patch,
          },
        });
        if (res?.policy) {
          syncDrafts(res.policy);
          setSavedNotice(true);
          setTimeout(() => setSavedNotice(false), 1_600);
        }
      } catch {
        // Ignore transient write error
      } finally {
        setSaving(false);
      }
    },
    [connectionState, projectPath, syncDrafts],
  );

  const handleSaveLists = () => {
    const blockedLabels = blockedLabelsDraft
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const blockedPaths = blockedPathsDraft
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    void applyPatch({ blockedLabels, blockedPaths });
  };

  return (
    <section>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
          {t("settings.changeGate.sectionTitle")}
        </span>
        {projectPath && (
          <span className="text-[11px] text-[var(--fg-subtle)]">
            {t("settings.changeGate.projectScopeBadge")}
          </span>
        )}
      </div>

      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div
          data-setting-id="changeGate.sqlScan"
          className="flex items-center justify-between gap-4 px-4 py-3"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.changeGate.sqlScanLabel")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.changeGate.sqlScanHint")}
            </div>
          </div>
          <Switch
            checked={policy.sqlScan}
            onCheckedChange={(checked) => void applyPatch({ sqlScan: checked })}
            aria-label={t("settings.changeGate.sqlScanLabel")}
          />
        </div>

        <div
          data-setting-id="changeGate.blocked"
          className="space-y-3 border-t border-[var(--border)] px-4 py-3"
        >
          <label className="block space-y-1">
            <span className="block text-[12.5px] font-medium text-[var(--fg)]">
              {t("settings.changeGate.blockedLabelsLabel")}
            </span>
            <span className="block text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.changeGate.blockedLabelsHint")}
            </span>
            <Input
              size="sm"
              value={blockedLabelsDraft}
              onChange={(e) => setBlockedLabelsDraft(e.target.value)}
              placeholder="待人工验证"
              className="w-full"
            />
          </label>

          <label className="block space-y-1">
            <span className="block text-[12.5px] font-medium text-[var(--fg)]">
              {t("settings.changeGate.blockedPathsLabel")}
            </span>
            <span className="block text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.changeGate.blockedPathsHint")}
            </span>
            <textarea
              rows={4}
              value={blockedPathsDraft}
              onChange={(e) => setBlockedPathsDraft(e.target.value)}
              className="ui-input w-full rounded-[8px] p-2 font-mono text-[12px] leading-relaxed text-[var(--fg)]"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] px-4 py-2.5">
          <span className="text-[11.5px] text-[var(--fg-subtle)]">
            {savedNotice
              ? t("settings.changeGate.savedNotice")
              : t("settings.changeGate.saveHint")}
          </span>
          <Button
            variant="primary"
            size="sm"
            disabled={saving || connectionState !== "connected"}
            onClick={handleSaveLists}
          >
            {t("settings.changeGate.saveButton")}
          </Button>
        </div>
      </div>
    </section>
  );
}
