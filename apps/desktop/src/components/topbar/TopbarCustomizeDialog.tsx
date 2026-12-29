import {
  Users,
  CalendarClock,
  ChevronsUpDown,
  Coffee,
  FolderOpen,
  ListTodo,
  type LucideIcon,
  Moon,
  RotateCcw,
  StickyNote,
} from "lucide-react";
import { useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { isRemoteShell } from "../../lib/core-client.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { usePluginAppsStore } from "../../store/plugin-apps-store.ts";
import {
  moveTopbarControl,
  resolveTopbarLayout,
  TOPBAR_BUILTIN_IDS,
  type TopbarBuiltinId,
  topbarPageControlId,
  type TopbarZone,
  useTopbarStore,
} from "../../store/topbar-store.ts";
import { PluginAppIcon } from "../plugin-page/plugin-page-primitives.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import { type SortableItem, SortableZones } from "../ui/sortable-zones.tsx";

const BUILTIN_META: Readonly<
  Record<TopbarBuiltinId, { readonly labelKey: string; readonly icon: LucideIcon }>
> = {
  streamDetail: { labelKey: "stream.expandAllSteps", icon: ChevronsUpDown },
  openIn: { labelKey: "openIn.menuLabel", icon: FolderOpen },
  issues: { labelKey: "issues.title", icon: ListTodo },
  automations: { labelKey: "automations.title", icon: CalendarClock },
  team: { labelKey: "agentHub.title", icon: Users },
  hosting: { labelKey: "hosting.entry.title", icon: Moon },
  power: { labelKey: "power.quickTitle", icon: Coffee },
  note: { labelKey: "sessionNote.title", icon: StickyNote },
};

/** Lets the user choose which controls stay in the top bar, which go behind "⋯", and their order. */
export function TopbarCustomizeDialog() {
  const { t } = useTranslation();
  const open = useTopbarStore((s) => s.customizeOpen);
  const setOpen = useTopbarStore((s) => s.setCustomizeOpen);
  const onClose = () => setOpen(false);
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={t("topbarLayout.title")}
      size="sm"
      layer="nested"
      className="max-h-[min(640px,85vh)]"
      // Land on the dialog: focusing the close button would pop its tooltip.
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        opener.current = document.activeElement as HTMLElement | null;
        (event.currentTarget as HTMLElement | null)?.focus();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        opener.current?.focus();
      }}
    >
      <DialogHeader
        leading={
          <span className="truncate text-[13px] font-medium text-[var(--fg)]">
            {t("topbarLayout.title")}
          </span>
        }
        onClose={onClose}
      />
      <TopbarConfigurator />
    </Dialog>
  );
}

function TopbarConfigurator() {
  const { t } = useTranslation();
  const stored = useTopbarStore((s) => s.stored);
  const setLayout = useTopbarStore((s) => s.setLayout);
  const allPages = usePluginAppsStore((s) => s.pages);

  const pages = useMemo(() => allPages.filter((p) => p.scope === "project"), [allPages]);
  const layoutMode = useLayoutMode();
  const wide = layoutMode === "wide";
  const layout = useMemo(
    () => resolveTopbarLayout(stored, pages.map((p) => p.id), wide),
    [stored, pages, wide],
  );

  const items = new Map<string, Omit<SortableItem, "checked" | "switchLabel">>();
  for (const id of TOPBAR_BUILTIN_IDS) {
    // Opening apps on the computer's screen is not offered on a paired device.
    if (id === "openIn" && isRemoteShell()) continue;
    // The phone layout has no Issues button.
    if (id === "issues" && layoutMode === "compact") continue;
    const { labelKey, icon: Icon } = BUILTIN_META[id];
    items.set(id, {
      id,
      label: t(labelKey),
      icon: (className) => <Icon className={className} strokeWidth={1.5} />,
    });
  }
  for (const page of pages) {
    const id = topbarPageControlId(page.id);
    items.set(id, {
      id,
      label: page.title,
      icon: (className) => <PluginAppIcon name={page.icon} className={className} />,
      badge: t("statusLine.pluginBadge"),
    });
  }

  const visible = new Set(items.keys());
  const zoneItems = (zone: TopbarZone): SortableItem[] =>
    layout[zone].flatMap((id) => {
      const item = items.get(id);
      return item
        ? [
            {
              ...item,
              checked: zone === "bar",
              switchLabel: t("topbarLayout.showInBar", { name: item.label }),
            },
          ]
        : [];
    });
  const move = (id: string, zone: TopbarZone, index: number) =>
    setLayout(moveTopbarControl(layout, visible, id, zone, index));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4">
      <div className="mb-2.5 flex min-h-7 items-center justify-between gap-3">
        <p className="text-[11.5px] leading-4 text-[var(--fg-muted)]">{t("topbarLayout.hint")}</p>
        {stored && (
          <Button variant="ghost" size="sm" className="shrink-0" onClick={() => setLayout(null)}>
            <RotateCcw className="size-3" strokeWidth={1.5} />
            {t("statusLine.resetPreset")}
          </Button>
        )}
      </div>
      <div className="divide-y divide-[var(--border)]/70">
        <SortableZones<TopbarZone>
          zones={[
            { id: "bar", label: t("topbarLayout.bar"), items: zoneItems("bar") },
            { id: "menu", label: t("topbarLayout.menu"), items: zoneItems("menu") },
          ]}
          emptyLabel={t("statusLine.dropHere")}
          onMove={move}
          onToggle={(id) =>
            move(id, layout.bar.includes(id) ? "menu" : "bar", Number.POSITIVE_INFINITY)
          }
        />
      </div>
    </div>
  );
}
