import { ArrowDownToLine } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useToastStore } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { SegmentedControl, type SegmentedOption } from "../ui/segmented-control.tsx";
import type { WritableScope } from "./config-layer-utils.ts";
import { LayeredConfigTab } from "./LayeredConfigTab.tsx";
import { TeamGuardSection, TeamProfileSection } from "./TeamGuardAndProfileSection.tsx";

type TeamSubTab = "policies" | "guard" | "profile";

interface TeamImportSummary {
  readonly appliedCount: number;
  readonly unchangedCount: number;
  readonly skippedCount: number;
}

export interface TeamSettingsTabProps {
  readonly projectPath?: string;
  readonly projectOnly?: boolean;
  readonly requestedSubTab?: { readonly tab: TeamSubTab; readonly nonce: number };
  readonly expandAdvancedNonce?: number;
}

export function TeamSettingsTab({
  projectPath,
  projectOnly = false,
  requestedSubTab,
  expandAdvancedNonce,
}: TeamSettingsTabProps = {}) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const refreshModels = useSessionStore((s) => s.refreshModels);
  const pushToast = useToastStore((s) => s.push);

  const isProject = projectOnly && Boolean(projectPath?.trim());
  const writeScope: WritableScope = isProject ? "local" : "global";

  const [subTab, setSubTab] = useState<TeamSubTab>("policies");
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    if (requestedSubTab) {
      setSubTab(requestedSubTab.tab);
    }
  }, [requestedSubTab]);

  const subTabOptions: readonly SegmentedOption<TeamSubTab>[] = useMemo(
    () => [
      { value: "policies", label: t("settings.teamView.subTabs.policies") },
      { value: "guard", label: t("settings.teamView.subTabs.guard") },
      { value: "profile", label: t("settings.teamView.subTabs.profile") },
    ],
    [t],
  );

  const handleImportCompat = async () => {
    setImporting(true);
    try {
      const res = (await getCoreClient().dispatch({
        name: "team.import",
        payload: {
          ...(isProject && projectPath ? { cwd: projectPath } : {}),
        },
      })) as TeamImportSummary;
      await refreshModels();
      pushToast({
        tone: "success",
        message: t("settings.teamView.importSuccessToast", {
          applied: res.appliedCount,
          unchanged: res.unchangedCount,
          skipped: res.skippedCount,
        }),
      });
    } catch (err) {
      pushToast({
        tone: "error",
        message: formatUserError(err, t),
      });
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
          {isProject ? t("projectSettings.team.subtitle") : t("settings.teamView.globalSubtitle")}
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<TeamSubTab>
            ariaLabel={t("settings.tabs.team")}
            value={subTab}
            onValueChange={setSubTab}
            options={subTabOptions}
          />

          {!isProject && (
            <Button
              variant="secondary"
              size="sm"
              disabled={importing || connectionState !== "connected"}
              onClick={() => void handleImportCompat()}
              className="gap-1.5"
            >
              <ArrowDownToLine className="size-3.5" strokeWidth={1.5} />
              <span>{t("settings.teamView.importCompatButton")}</span>
            </Button>
          )}
        </div>
      </div>

      {subTab === "policies" && (
        <LayeredConfigTab
          namespace="team"
          hideScopeBar
          cwdOverride={isProject ? projectPath : undefined}
          projectOnly={isProject}
          externalWriteScope={writeScope}
          expandAdvancedNonce={expandAdvancedNonce}
        />
      )}

      {subTab === "guard" && (
        <div data-setting-id="team.subtab.guard">
          <TeamGuardSection mode={isProject ? "project" : "global"} projectPath={projectPath} />
        </div>
      )}

      {subTab === "profile" && (
        <div data-setting-id="team.subtab.profile">
          <TeamProfileSection mode={isProject ? "project" : "global"} projectPath={projectPath} />
        </div>
      )}
    </div>
  );
}
