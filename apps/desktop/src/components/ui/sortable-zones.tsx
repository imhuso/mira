import { GripVertical } from "lucide-react";
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn.ts";
import { Switch } from "./switch.tsx";

export interface SortableItem {
  readonly id: string;
  readonly label: string;
  readonly icon: (className: string) => ReactNode;
  readonly badge?: string;
  readonly checked: boolean;
  /** Accessible name of the switch; defaults to `label`. */
  readonly switchLabel?: string;
}

export interface SortableZone<Z extends string> {
  readonly id: Z;
  readonly label: string;
  readonly items: readonly SortableItem[];
}

interface DragState<Z extends string> {
  readonly id: string;
  readonly label: string;
  readonly startX: number;
  readonly startY: number;
  readonly x: number;
  readonly y: number;
  readonly active: boolean;
  readonly zone: Z | null;
  readonly index: number;
}

/**
 * Lists of switchable rows that reorder by dragging (within and across zones) or with
 * ArrowUp / ArrowDown. `index` in `onMove` counts the target zone without the moved item.
 */
export function SortableZones<Z extends string>({
  zones,
  emptyLabel,
  onMove,
  onToggle,
}: {
  readonly zones: readonly SortableZone<Z>[];
  readonly emptyLabel: string;
  readonly onMove: (id: string, zone: Z, index: number) => void;
  readonly onToggle: (id: string) => void;
}) {
  const [drag, setDrag] = useState<DragState<Z> | null>(null);
  const dragRef = useRef<DragState<Z> | null>(null);
  const zoneRefs = useRef(new Map<Z, HTMLDivElement>());
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const latest = useRef({ zones, onMove });
  latest.current = { zones, onMove };

  // Moving a row re-inserts its DOM node, which drops keyboard focus.
  const refocus = useRef<{ id: string; onSwitch: boolean } | null>(null);
  useLayoutEffect(() => {
    const target = refocus.current;
    if (!target) return;
    refocus.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const row = rowRefs.current.get(target.id);
    (target.onSwitch ? row?.querySelector<HTMLElement>('[role="switch"]') : row)?.focus();
  });

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;

    const dropTarget = (x: number, y: number, draggedId: string) => {
      for (const zone of latest.current.zones) {
        const rect = zoneRefs.current.get(zone.id)?.getBoundingClientRect();
        if (
          !rect ||
          x < rect.left - 12 ||
          x > rect.right + 12 ||
          y < rect.top - 10 ||
          y > rect.bottom + 10
        ) {
          continue;
        }
        const others = zone.items.filter((item) => item.id !== draggedId);
        const at = others.findIndex((item) => {
          const row = rowRefs.current.get(item.id)?.getBoundingClientRect();
          return row !== undefined && y < row.top + row.height / 2;
        });
        return { zone: zone.id, index: at < 0 ? others.length : at };
      }
      return { zone: null, index: 0 };
    };

    const update = (next: DragState<Z> | null) => {
      dragRef.current = next;
      setDrag(next);
    };
    const onPointerMove = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      const active = cur.active || Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY) >= 4;
      update({
        ...cur,
        x: e.clientX,
        y: e.clientY,
        active,
        ...(active ? dropTarget(e.clientX, e.clientY, cur.id) : {}),
      });
    };
    const onPointerUp = () => {
      const cur = dragRef.current;
      update(null);
      if (cur?.active && cur.zone !== null) latest.current.onMove(cur.id, cur.zone, cur.index);
    };
    // The browser took the gesture over (touch scrolling): not a drop.
    const onPointerCancel = () => update(null);

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    };
  }, [dragging]);

  const startDrag = (item: SortableItem, e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const initial: DragState<Z> = {
      id: item.id,
      label: item.label,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      active: false,
      zone: null,
      index: 0,
    };
    dragRef.current = initial;
    setDrag(initial);
  };

  const dropLine = <div className="my-0.5 h-[2px] rounded-full bg-[var(--fg-muted)]" />;

  return (
    <>
      {zones.map((zone) => {
        const isDropZone = drag?.active === true && drag.zone === zone.id;
        const rows = drag?.active ? zone.items.filter((item) => item.id !== drag.id) : zone.items;
        return (
          <div
            key={zone.id}
            ref={(el) => {
              if (el) zoneRefs.current.set(zone.id, el);
              else zoneRefs.current.delete(zone.id);
            }}
            role="group"
            aria-label={zone.label}
            className={cn(
              "py-2 select-none transition-colors duration-[120ms] first:pt-0",
              isDropZone && "rounded-[8px] bg-[var(--surface)]/55",
            )}
          >
            <div className="mb-1 px-1 text-[11px] font-medium text-[var(--fg-subtle)]">
              {zone.label}
            </div>
            {rows.length === 0 ? (
              <div className="py-1.5 text-center text-[11.5px] text-[var(--fg-subtle)]/75">
                {emptyLabel}
              </div>
            ) : (
              <div className="space-y-0.5">
                {rows.map((item, idx) => (
                  <div key={item.id}>
                    {isDropZone && drag.index === idx && dropLine}
                    <div
                      ref={(el) => {
                        if (el) rowRefs.current.set(item.id, el);
                        else rowRefs.current.delete(item.id);
                      }}
                      tabIndex={0}
                      role="group"
                      aria-label={item.label}
                      data-sort-row={item.id}
                      onPointerDown={(e) => startDrag(item, e)}
                      onKeyDown={(e) => {
                        const to =
                          e.key === "ArrowUp" ? idx - 1 : e.key === "ArrowDown" ? idx + 1 : -1;
                        if (to < 0 || to >= rows.length) return;
                        e.preventDefault();
                        refocus.current = { id: item.id, onSwitch: e.target !== e.currentTarget };
                        onMove(item.id, zone.id, to);
                      }}
                      className="flex h-7 cursor-grab items-center justify-between gap-2 rounded-[7px] px-1.5 transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-[var(--brand)] active:cursor-grabbing"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <GripVertical
                          className="size-3.5 shrink-0 touch-none text-[var(--fg-subtle)]/60"
                          strokeWidth={1.5}
                        />
                        {item.icon(
                          cn(
                            "size-3.5 shrink-0",
                            item.checked ? "text-[var(--fg-muted)]" : "text-[var(--fg-subtle)]/60",
                          ),
                        )}
                        <span
                          className={cn(
                            "truncate text-[12.5px]",
                            item.checked ? "text-[var(--fg)]" : "text-[var(--fg-subtle)]",
                          )}
                        >
                          {item.label}
                        </span>
                        {item.badge && (
                          <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)]">
                            {item.badge}
                          </span>
                        )}
                      </div>
                      <Switch
                        size="sm"
                        checked={item.checked}
                        onCheckedChange={() => {
                          refocus.current = { id: item.id, onSwitch: true };
                          onToggle(item.id);
                        }}
                        aria-label={item.switchLabel ?? item.label}
                      />
                    </div>
                    {isDropZone &&
                      idx === rows.length - 1 &&
                      drag.index === rows.length &&
                      dropLine}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}

      {/* In the body: popovers and dialogs are transformed, which would offset `fixed`. */}
      {drag?.active &&
        createPortal(
          <div
            aria-hidden="true"
            className="pointer-events-none fixed z-[90] flex h-7 items-center gap-1.5 rounded-[7px] border border-[var(--border-strong)] bg-[var(--surface-raised)] px-2.5 text-[12.5px] font-medium text-[var(--fg)] shadow-[var(--shadow-pop)]"
            style={{ left: drag.x + 10, top: drag.y - 14 }}
          >
            <GripVertical className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
            <span>{drag.label}</span>
          </div>,
          document.body,
        )}
    </>
  );
}
