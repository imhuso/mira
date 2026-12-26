import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { useSecretaryStore } from "../../store/secretary-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { parseRefString } from "../models/presets.ts";
import { Button } from "../ui/button.tsx";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import { joinModelAndEffort, splitModelAndEffort } from "./config-layer-utils.ts";

/** Model the secretary uses while driving project Autopilot (`secretary.driverModel`). */
export function SecretaryDriverModelRow() {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const canSet = useCommandAllowed("secretary.set");
  const configured = useSecretaryStore((s) => s.board?.config.driverModel);
  const fetchBoard = useSecretaryStore((s) => s.fetchBoard);
  const updateSecretaryConfig = useSecretaryStore((s) => s.updateSecretaryConfig);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (connected) void fetchBoard();
  }, [connected, fetchBoard]);

  const { modelRef, effort } = splitModelAndEffort(configured ?? "");
  const disabled = !connected || !canSet || configured === undefined;

  const save = async (driverModel: string) => {
    setErrorText(null);
    try {
      await updateSecretaryConfig({ driverModel });
    } catch (err) {
      setErrorText(formatUserError(err, t));
    }
  };

  return (
    <div data-setting-id="defaultModels.driverModel" className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-48">
          <span className="text-[13px] font-medium text-[var(--fg)]">
            {t("models.driverModelLabel")}
          </span>
          <p
            role={errorText ? "alert" : undefined}
            className={cn(
              "mt-0.5 text-[12px] leading-4",
              errorText ? "text-[var(--danger)]" : "text-[var(--fg-muted)]",
            )}
          >
            {errorText ?? t("models.driverModelDesc")}
          </p>
        </div>
        <div className="flex max-w-full items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled || !modelRef}
            onClick={() => void save("")}
            className={cn(
              "h-7 px-2 text-[12px] text-[var(--fg-muted)]",
              !modelRef && "invisible",
            )}
          >
            {t("models.driverModelClear")}
          </Button>
          <UnifiedModelEffortControl
            placeholder={t("models.driverModelFollow")}
            autoSubtitle={t("models.driverModelFollowSub")}
            disabled={disabled}
            value={modelRef ? parseRefString(modelRef) : null}
            effortValue={effort ?? null}
            onModelChange={(ref, pickedEffort) => {
              if (!ref) {
                void save("");
                return;
              }
              const base = ref.provider ? `${ref.provider}/${ref.id}` : ref.id;
              void save(joinModelAndEffort(base, pickedEffort));
            }}
            onEffortChange={(nextEffort) => {
              if (modelRef) void save(joinModelAndEffort(modelRef, nextEffort));
            }}
          />
        </div>
      </div>
    </div>
  );
}
