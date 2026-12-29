import type { KeybindingActionId } from "@mira/ui-api";
import { RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  DEFAULT_KEYBINDINGS,
  formatKeybindingDisplay,
  recordKeybindingFromEvent,
} from "../../lib/keybindings.ts";
import { useKeybindingsStore } from "../../store/keybindings-store.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";

const SHORTCUT_GROUPS: readonly {
  readonly groupKey: string;
  readonly actions: readonly KeybindingActionId[];
}[] = [
  {
    groupKey: "settings.shortcuts.groups.workspace",
    actions: [
      "newSession",
      "openFolder",
      "modelPicker",
      "cycleEffort",
      "cyclePermission",
      "quoteSelection",
    ],
  },
  {
    groupKey: "settings.shortcuts.groups.navigation",
    actions: [
      "commandPalette",
      "shortcutsHelp",
      "sessionSwitcher",
      "recentSession",
      "historySearch",
      "archiveSession",
      "pinSession",
      "toggleStreamDetail",
      "locateActiveSession",
      "toggleSidebar",
      "toggleInspector",
      "agentHub",
      "openSettings",
    ],
  },
  {
    groupKey: "settings.shortcuts.groups.workflow",
    actions: ["openGithubIssues", "quickStartWork"],
  },
];

export function ShortcutsSettingsTab() {
  const { t } = useTranslation();
  const bindings = useKeybindingsStore((s) => s.bindings);
  const fetchShortcuts = useKeybindingsStore((s) => s.fetchShortcuts);
  const setShortcut = useKeybindingsStore((s) => s.setShortcut);
  const resetShortcut = useKeybindingsStore((s) => s.resetShortcut);

  const [recordingAction, setRecordingAction] =
    useState<KeybindingActionId | null>(null);

  useEffect(() => {
    void fetchShortcuts();
  }, [fetchShortcuts]);

  useEffect(() => {
    if (!recordingAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingAction(null);
        return;
      }
      const recorded = recordKeybindingFromEvent(e);
      if (!recorded) return;
      const target = recordingAction;
      setRecordingAction(null);
      void setShortcut(target, recorded);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingAction, setShortcut]);

  const hasAnyCustomized = Object.entries(bindings).some(
    ([action, val]) =>
      val !== "" && val !== DEFAULT_KEYBINDINGS[action as KeybindingActionId],
  );

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-4">
        <p className="text-[12.5px] leading-5 text-[var(--fg-muted)]">
          {t("settings.shortcuts.subtitle")}
        </p>
        <Button
          variant="secondary"
          size="sm"
          disabled={!hasAnyCustomized}
          onClick={() => void resetShortcut()}
          className="shrink-0 gap-1.5"
        >
          <RotateCcw className="size-3.5" strokeWidth={1.5} />
          <span>{t("settings.shortcuts.resetAll")}</span>
        </Button>
      </div>

      {SHORTCUT_GROUPS.map((group) => (
        <section
          key={group.groupKey}
          data-setting-id={`shortcuts.${group.groupKey.split(".").pop() ?? ""}`}
          className="space-y-2"
        >
          <h3 className="px-0.5 text-[12px] font-medium text-[var(--fg-subtle)]">
            {t(group.groupKey)}
          </h3>
          <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)]">
            {group.actions.map((action) => {
              const current = bindings[action] ?? DEFAULT_KEYBINDINGS[action];
              // Unbound is a default that gave way, so there is nothing to reset.
              const isCustomized = current !== "" && current !== DEFAULT_KEYBINDINGS[action];
              const isRecording = recordingAction === action;

              return (
                <div
                  key={action}
                  className="flex items-center justify-between gap-4 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium text-[var(--fg)]">
                      {t(`settings.shortcuts.actions.${action}.label`)}
                    </div>
                    <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--fg-subtle)]">
                      {t(`settings.shortcuts.actions.${action}.desc`)}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <div className="flex w-7 justify-center">
                      <IconButton
                        small
                        label={t("settings.shortcuts.resetOne")}
                        disabled={!isCustomized || isRecording}
                        tabIndex={isCustomized && !isRecording ? 0 : -1}
                        onClick={() => void resetShortcut(action)}
                        className={cn(
                          "transition-opacity duration-[120ms]",
                          isCustomized && !isRecording
                            ? "opacity-100"
                            : "pointer-events-none opacity-0",
                        )}
                      >
                        <RotateCcw className="size-3.5" strokeWidth={1.55} />
                      </IconButton>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setRecordingAction((prev) =>
                          prev === action ? null : action,
                        )
                      }
                      aria-label={t(`settings.shortcuts.actions.${action}.label`)}
                      className={cn(
                        "inline-flex h-7 min-w-[108px] cursor-pointer items-center justify-center rounded-[7px] border px-2.5 font-mono text-[12px] font-medium tabular-nums transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
                        isRecording
                          ? "border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]"
                          : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg)] shadow-[var(--shadow-control)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-raised)]",
                      )}
                    >
                      {isRecording
                        ? t("settings.shortcuts.recording")
                        : current
                          ? formatKeybindingDisplay(current)
                          : t("settings.shortcuts.unbound")}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
