import type { StatusLinePreset, StatusUsageDisplayMode } from "@mira/ui-api";
import {
  ArrowUpDown,
  BatteryMedium,
  Coins,
  Cpu,
  GitBranch,
  GitPullRequest,
  Layers,
  PieChart,
  Puzzle,
  RotateCcw,
  Terminal,
  Timer,
  Users,
  Zap,
} from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { isDesktopDuplicateStatusId } from "../lib/status-line-layout.ts";
import { useStatusStore } from "../store/status-store.ts";
import { CacheHitRing } from "./status-line/CacheHitRing.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import { type SortableItem, SortableZones } from "./ui/sortable-zones.tsx";
import { Switch } from "./ui/switch.tsx";

const ITEM_META: Readonly<
  Record<string, { readonly labelKey: string; readonly icon: typeof GitBranch }>
> = {
  "git.branch": {
    labelKey: "settings.general.statusItemGitBranch",
    icon: GitBranch,
  },
  "git.pr": {
    labelKey: "settings.general.statusItemGitPr",
    icon: GitPullRequest,
  },
  "runtime.current": {
    labelKey: "settings.general.statusItemRuntime",
    icon: Cpu,
  },
  "team.agents": {
    labelKey: "settings.general.statusItemTeamAgents",
    icon: Users,
  },
  "team.mode": {
    labelKey: "settings.general.statusItemTeamMode",
    icon: Layers,
  },
  "bash.jobs": {
    labelKey: "settings.general.statusItemBashJobs",
    icon: Terminal,
  },
  "session.context": {
    labelKey: "settings.general.statusItemContext",
    icon: PieChart,
  },
  "session.usage": {
    labelKey: "settings.general.statusItemUsage",
    icon: BatteryMedium,
  },
  "session.tokens": {
    labelKey: "settings.general.statusItemTokens",
    icon: ArrowUpDown,
  },
  "session.cache": {
    labelKey: "settings.general.statusItemCache",
    icon: Zap,
  },
  "session.cost": {
    labelKey: "settings.general.statusItemCost",
    icon: Coins,
  },
  "session.time": {
    labelKey: "settings.general.statusItemTime",
    icon: Timer,
  },
};

type SideGroup = "left" | "right";

export interface StatusLineConfiguratorProps {
  readonly compact?: boolean;
}

/**
 * Shared preset switcher + drag-and-drop left/right layout & ordering
 * configurator used in both the status line popover and Settings → General.
 * Center context usage bar is fixed in the middle with a visibility toggle.
 */
export function StatusLineConfigurator({
  compact = false,
}: StatusLineConfiguratorProps) {
  const { t } = useTranslation();
  const preset = useStatusStore((s) => s.preset);
  const hidden = useStatusStore((s) => s.hidden);
  const leftOrder = useStatusStore((s) => s.leftOrder);
  const rightOrder = useStatusStore((s) => s.rightOrder);
  const usageDisplay = useStatusStore((s) => s.usageDisplay);
  const snapshotsBySession = useStatusStore((s) => s.snapshotsBySession);
  const setPreset = useStatusStore((s) => s.setPreset);
  const setUsageDisplay = useStatusStore((s) => s.setUsageDisplay);
  const toggleItem = useStatusStore((s) => s.toggleItem);
  const moveItem = useStatusStore((s) => s.moveItem);

  // Merge any plugin-contributed ui.status items discovered in active snapshots
  // so users can toggle and reorder plugin entries alongside built-in items,
  // while excluding items already displayed in the Composer toolbar or Header.
  const { mergedLeftOrder, mergedRightOrder, pluginLabelById } = useMemo(() => {
    const cleanLeft = leftOrder.filter((id) => !isDesktopDuplicateStatusId(id));
    const cleanRight = rightOrder.filter((id) => !isDesktopDuplicateStatusId(id));
    const known = new Set([...cleanLeft, ...cleanRight, "session.context"]);
    const extraLeft: string[] = [];
    const extraRight: string[] = [];
    const labels = new Map<string, string>();
    for (const snap of Object.values(snapshotsBySession)) {
      for (const item of snap.items) {
        if (item.id === "session.context" || isDesktopDuplicateStatusId(item.id)) {
          continue;
        }
        if (!ITEM_META[item.id]) {
          labels.set(item.id, item.text || item.id);
        }
        if (!known.has(item.id)) {
          known.add(item.id);
          if (item.group === "right") {
            extraRight.push(item.id);
          } else {
            extraLeft.push(item.id);
          }
        }
      }
    }
    const nextRight =
      preset !== "custom" &&
      extraRight.length > 0 &&
      cleanRight[cleanRight.length - 1] === "session.time"
        ? [...cleanRight.slice(0, -1), ...extraRight, "session.time"]
        : [...cleanRight, ...extraRight];

    return {
      mergedLeftOrder: [...cleanLeft, ...extraLeft],
      mergedRightOrder: nextRight,
      pluginLabelById: labels,
    };
  }, [leftOrder, rightOrder, preset, snapshotsBySession]);

  const toItem = (id: string): SortableItem => {
    const meta = ITEM_META[id];
    const Icon = meta?.icon ?? Puzzle;
    return {
      id,
      label: meta ? t(meta.labelKey) : (pluginLabelById.get(id) ?? id),
      checked: !hidden.includes(id),
      icon: (className) =>
        id === "session.cache" ? (
          <CacheHitRing ratio={0.72} size={14} className={className} />
        ) : (
          <Icon className={className} strokeWidth={1.5} />
        ),
      ...(meta ? {} : { badge: t("statusLine.pluginBadge") }),
    };
  };

  const presetValue: Exclude<StatusLinePreset, "custom"> | "" =
    preset === "custom" ? "" : preset;
  const contextVisible = !hidden.includes("session.context");

  return (
    <div className={cn(compact ? "space-y-2.5" : "space-y-3", "select-none")}>
      {/* Preset selector row */}
      <div className="flex items-center justify-between gap-2 whitespace-nowrap">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
            {t("statusLine.presetLabel")}
          </span>
          {preset === "custom" && (
            <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
              {t("statusLine.presetCustom")}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {preset === "custom" && (
            <button
              type="button"
              onClick={() => void setPreset("default")}
              aria-label={t("statusLine.resetPreset")}
              className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
            >
              <RotateCcw className="size-3" strokeWidth={1.5} />
              <span>{t("statusLine.resetPreset")}</span>
            </button>
          )}
          <SegmentedControl<Exclude<StatusLinePreset, "custom">>
            ariaLabel={t("statusLine.presetLabel")}
            size="sm"
            value={presetValue as Exclude<StatusLinePreset, "custom">}
            onValueChange={(next) => void setPreset(next)}
            options={[
              { value: "minimal", label: t("statusLine.presetMinimal") },
              { value: "default", label: t("statusLine.presetDefault") },
              { value: "full", label: t("statusLine.presetFull") },
            ]}
          />
        </div>
      </div>

      <div className="text-[11px] text-[var(--fg-subtle)]">
        {t("statusLine.dragHint")}
      </div>

      {/* Left, Right & Center sections — hairline dividers (no box-in-box) */}
      <div
        className={cn(
          "divide-y divide-[var(--border)]/70",
          compact && "max-h-[320px] overflow-y-auto pr-0.5",
        )}
      >
        <SortableZones<SideGroup>
          zones={[
            { id: "left", label: t("statusLine.groupLeft"), items: mergedLeftOrder.map(toItem) },
            { id: "right", label: t("statusLine.groupRight"), items: mergedRightOrder.map(toItem) },
          ]}
          emptyLabel={t("statusLine.dropHere")}
          onMove={(id, group, index) => void moveItem(id, group, index)}
          onToggle={(id) => void toggleItem(id)}
        />

        {/* Fixed center context usage bar row */}
        <div className="flex items-start justify-between gap-3 pt-2.5">
          <div className="min-w-0 px-1">
            <div className="flex items-center gap-2 text-[12.5px] text-[var(--fg)]">
              <PieChart
                className={cn(
                  "size-3.5 shrink-0",
                  contextVisible
                    ? "text-[var(--fg-muted)]"
                    : "text-[var(--fg-subtle)]/60",
                )}
                strokeWidth={1.5}
              />
              <span className={contextVisible ? "text-[var(--fg)]" : "text-[var(--fg-subtle)]"}>
                {t("settings.general.statusItemContext")}
              </span>
              <span className="text-[10.5px] text-[var(--fg-subtle)]">
                · {t("statusLine.centerFixedHint")}
              </span>
            </div>
            {!compact && (
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-5.5 text-[10.5px] text-[var(--fg-subtle)]">
                <span className="inline-flex items-center gap-1">
                  <span className="size-1.5 rounded-[2px] bg-[var(--tone-search)]" />
                  {t("statusLine.contextSegSystem")}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-1.5 rounded-[2px] bg-[var(--tone-read)]" />
                  {t("statusLine.contextSegTools")}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-1.5 rounded-[2px] bg-[var(--tone-bash)]" />
                  {t("statusLine.contextSegFiles")}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-1.5 rounded-[2px] bg-[var(--tone-edit)]" />
                  {t("statusLine.contextSegToolResults")}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-1.5 rounded-[2px] bg-[var(--tone-mcp)]" />
                  {t("statusLine.contextSegConversation")}
                </span>
              </div>
            )}
          </div>
          <div className="pt-0.5 pr-1.5">
            <Switch
              size="sm"
              checked={contextVisible}
              onCheckedChange={() => void toggleItem("session.context")}
              aria-label={t("settings.general.statusItemContext")}
            />
          </div>
        </div>

        {/* Provider quota display mode row */}
        <div className="flex items-center justify-between gap-3 pt-2.5">
          <div className="flex min-w-0 items-center gap-2 px-1 text-[12.5px] text-[var(--fg)]">
            <BatteryMedium
              className="size-3.5 shrink-0 text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <span className="truncate">{t("statusLine.usageDisplayLabel")}</span>
          </div>
          <div className="shrink-0 pr-1">
            <SegmentedControl<StatusUsageDisplayMode>
              size="sm"
              ariaLabel={t("statusLine.usageDisplayLabel")}
              value={usageDisplay}
              onValueChange={(next) => void setUsageDisplay(next)}
              options={[
                { value: "used", label: t("statusLine.usageDisplayUsed") },
                {
                  value: "remaining",
                  label: t("statusLine.usageDisplayRemaining"),
                },
              ]}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
