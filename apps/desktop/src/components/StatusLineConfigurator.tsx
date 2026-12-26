import type { StatusLinePreset, StatusUsageDisplayMode } from "@mira/ui-api";
import {
  ArrowUpDown,
  BatteryMedium,
  Coins,
  Cpu,
  GitBranch,
  GitPullRequest,
  GripVertical,
  Layers,
  PieChart,
  Puzzle,
  RotateCcw,
  Terminal,
  Timer,
  Users,
  Zap,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { isDesktopDuplicateStatusId } from "../lib/status-line-layout.ts";
import { useStatusStore } from "../store/status-store.ts";
import { CacheHitRing } from "./status-line/CacheHitRing.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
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

interface DragState {
  readonly id: string;
  readonly label: string;
  readonly startX: number;
  readonly startY: number;
  readonly x: number;
  readonly y: number;
  readonly active: boolean;
  readonly targetGroup: SideGroup | null;
  readonly targetIndex: number;
}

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

  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const zoneRefs = useRef<Record<SideGroup, HTMLDivElement | null>>({
    left: null,
    right: null,
  });
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const orderByGroup: Record<SideGroup, readonly string[]> = {
    left: mergedLeftOrder,
    right: mergedRightOrder,
  };

  useEffect(() => {
    if (!drag) return;

    const computeDropTarget = (
      clientX: number,
      clientY: number,
      draggingId: string,
    ): { group: SideGroup | null; index: number } => {
      for (const group of ["left", "right"] as const) {
        const zone = zoneRefs.current[group];
        if (!zone) continue;
        const zRect = zone.getBoundingClientRect();
        if (
          clientX >= zRect.left - 12 &&
          clientX <= zRect.right + 12 &&
          clientY >= zRect.top - 10 &&
          clientY <= zRect.bottom + 10
        ) {
          const list = orderByGroup[group].filter((id) => id !== draggingId);
          let insertAt = list.length;
          for (let i = 0; i < list.length; i++) {
            const rowEl = rowRefs.current.get(list[i]!);
            if (!rowEl) continue;
            const r = rowEl.getBoundingClientRect();
            const midY = r.top + r.height / 2;
            if (clientY < midY) {
              insertAt = i;
              break;
            }
          }
          return { group, index: insertAt };
        }
      }
      return { group: null, index: 0 };
    };

    const onPointerMove = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      const dist = Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY);
      const active = cur.active || dist >= 4;
      const target = active
        ? computeDropTarget(e.clientX, e.clientY, cur.id)
        : { group: cur.targetGroup, index: cur.targetIndex };
      const next: DragState = {
        ...cur,
        x: e.clientX,
        y: e.clientY,
        active,
        targetGroup: target.group,
        targetIndex: target.index,
      };
      dragRef.current = next;
      setDrag(next);
    };

    const onPointerUp = () => {
      const cur = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (cur?.active && cur.targetGroup) {
        void moveItem(cur.id, cur.targetGroup, cur.targetIndex);
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [drag !== null, leftOrder, rightOrder, moveItem]);

  const handleRowPointerDown = (
    id: string,
    label: string,
    e: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button, [role="switch"]')) {
      return;
    }
    e.preventDefault();
    const initial: DragState = {
      id,
      label,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      active: false,
      targetGroup: null,
      targetIndex: 0,
    };
    dragRef.current = initial;
    setDrag(initial);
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
        {(
          [
            { id: "left" as const, labelKey: "statusLine.groupLeft" },
            { id: "right" as const, labelKey: "statusLine.groupRight" },
          ] as const
        ).map((group) => {
          const rawItems = orderByGroup[group.id];
          const isDropZone = drag?.active && drag.targetGroup === group.id;
          const nonDragged = drag?.active
            ? rawItems.filter((id) => id !== drag.id)
            : rawItems;

          return (
            <div
              key={group.id}
              ref={(el) => {
                zoneRefs.current[group.id] = el;
              }}
              data-status-dropzone={group.id}
              className={cn(
                "py-2 transition-colors duration-[120ms] first:pt-0",
                isDropZone && "rounded-[8px] bg-[var(--surface)]/55",
              )}
            >
              <div className="mb-1 px-1 text-[11px] font-medium text-[var(--fg-subtle)]">
                {t(group.labelKey)}
              </div>

              {nonDragged.length === 0 ? (
                <div className="py-1.5 text-center text-[11.5px] text-[var(--fg-subtle)]/75">
                  {t("statusLine.dropHere")}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {nonDragged.map((id, idx) => {
                    const visible = !hidden.includes(id);
                    const meta = ITEM_META[id];
                    const isPlugin = !meta;
                    const label = meta
                      ? t(meta.labelKey)
                      : (pluginLabelById.get(id) ?? id);
                    const Icon = meta?.icon ?? Puzzle;
                    const showLineBefore =
                      isDropZone && drag?.targetIndex === idx;
                    const showLineAfter =
                      isDropZone &&
                      idx === nonDragged.length - 1 &&
                      drag?.targetIndex === nonDragged.length;

                    return (
                      <div key={id}>
                        {showLineBefore && (
                          <div className="my-0.5 h-[2px] rounded-full bg-[var(--fg-muted)]" />
                        )}
                        <div
                          ref={(el) => {
                            if (el) rowRefs.current.set(id, el);
                            else rowRefs.current.delete(id);
                          }}
                          tabIndex={0}
                          aria-label={label}
                          data-status-item-row={id}
                          onPointerDown={(e) => handleRowPointerDown(id, label, e)}
                          onKeyDown={(e) => {
                            if (e.key === "ArrowUp" && idx > 0) {
                              e.preventDefault();
                              void moveItem(id, group.id, idx - 1);
                            } else if (
                              e.key === "ArrowDown" &&
                              idx < rawItems.length - 1
                            ) {
                              e.preventDefault();
                              void moveItem(id, group.id, idx + 1);
                            }
                          }}
                          className="flex h-7 cursor-grab items-center justify-between gap-2 rounded-[7px] px-1.5 transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-[var(--brand)] active:cursor-grabbing"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <GripVertical
                              className="size-3.5 shrink-0 text-[var(--fg-subtle)]/60"
                              strokeWidth={1.5}
                            />
                            {id === "session.cache" ? (
                              <CacheHitRing
                                ratio={0.72}
                                size={14}
                                className={
                                  visible
                                    ? "text-[var(--fg-muted)]"
                                    : "text-[var(--fg-subtle)]/60"
                                }
                              />
                            ) : (
                              Icon && (
                                <Icon
                                  className={cn(
                                    "size-3.5 shrink-0",
                                    visible
                                      ? "text-[var(--fg-muted)]"
                                      : "text-[var(--fg-subtle)]/60",
                                  )}
                                  strokeWidth={1.5}
                                />
                              )
                            )}
                            <span
                              className={cn(
                                "truncate text-[12.5px]",
                                visible
                                  ? "text-[var(--fg)]"
                                  : "text-[var(--fg-subtle)]",
                              )}
                            >
                              {label}
                            </span>
                            {isPlugin && (
                              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)]">
                                {t("statusLine.pluginBadge")}
                              </span>
                            )}
                          </div>
                          <Switch
                            size="sm"
                            checked={visible}
                            onCheckedChange={() => void toggleItem(id)}
                            aria-label={label}
                          />
                        </div>
                        {showLineAfter && (
                          <div className="my-0.5 h-[2px] rounded-full bg-[var(--fg-muted)]" />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}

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

      {/* Floating drag preview */}
      {drag?.active && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-[90] flex h-7 items-center gap-1.5 rounded-[7px] border border-[var(--border-strong)] bg-[var(--surface-raised)] px-2.5 text-[12.5px] font-medium text-[var(--fg)] shadow-[var(--shadow-pop)]"
          style={{
            left: drag.x + 10,
            top: drag.y - 14,
          }}
        >
          <GripVertical
            className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          <span>{drag.label}</span>
        </div>
      )}
    </div>
  );
}
