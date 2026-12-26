import { ChevronRight, Search, Star, X } from "lucide-react";
import { type CSSProperties, Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../../lib/cn.ts";
import { useIsCoarsePointer, useLayoutMode } from "../../../lib/layout-mode.ts";
import { AdaptivePanel, AdaptivePanelTrigger } from "../../ui/adaptive-panel.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover.tsx";
import { cycleReasoningLevel, resolveDefaultReasoningLevel } from "../model-display.ts";
import {
  filterPickerGroups,
  flattenPickerValues,
  itemMatchesRail,
  stepPickerCursor,
} from "./model-layout.ts";
import { ModelAvatar } from "./MonoAvatar.tsx";
import { PickerRow } from "./PickerRow.tsx";
import { MODEL_PICKER_STARS_KEY, useStarredModels } from "./storage.ts";
import type { PickerEmptyOption, PickItem, PickRail, PickSection } from "./types.ts";

export interface RailPickerPanelProps {
  readonly open: boolean;
  readonly value: string;
  readonly onPick: (value: string) => void;
  readonly items: readonly PickItem[];
  readonly sections: readonly PickSection[];
  readonly rails: readonly PickRail[];
  readonly placeholder: string;
  readonly starsKey?: string;
  readonly emptyOption?: PickerEmptyOption;
  readonly emptyState?: ReactNode;
  readonly footer?: ReactNode;
  readonly initialQuery?: string;
  /** Reference time for relative cooldown labels in rows. */
  readonly healthNow?: number;
  readonly reasoningLevelByRef?: Readonly<Record<string, string>>;
  readonly onReasoningLevelChange?: (modelRef: string, level: string) => void;
  readonly onPickWithReasoning?: (value: string, level: string) => void;
  /**
   * `"sheet"`: compact bottom-sheet layout — horizontal filter chips instead of
   * the left rail, 48px rows, list sized by flex instead of the popover height formula.
   * Default `"popover"` (desktop).
   */
  readonly layout?: "popover" | "sheet";
  /** Touch-first input: never auto-focus the search box (no soft keyboard on open), 16px input. */
  readonly coarsePointer?: boolean;
  /** Extra slot pinned to the bottom of the compact sheet, above `footer` (e.g. effort section). */
  readonly sheetFooter?: ReactNode;
}

/**
 * Pure inner panel of RailPicker (exported for direct SSR/unit rendering tests).
 */
export function RailPickerPanel({
  open,
  value,
  onPick,
  items,
  sections,
  rails,
  placeholder,
  starsKey = MODEL_PICKER_STARS_KEY,
  emptyOption,
  emptyState,
  footer,
  initialQuery = "",
  healthNow,
  reasoningLevelByRef,
  onReasoningLevelChange,
  onPickWithReasoning,
  layout = "popover",
  coarsePointer = false,
  sheetFooter,
}: RailPickerPanelProps) {
  const { t } = useTranslation();
  const sheet = layout === "sheet";
  const autoFocusSearch = !coarsePointer;
  const [search, setSearch] = useState(initialQuery);
  const [rail, setRail] = useState("all");
  const [cursor, setCursor] = useState(-1);
  const [expandedParents, setExpandedParents] = useState<ReadonlySet<string>>(() => new Set());
  const [stars, toggleStar] = useStarredModels(starsKey);

  const viewportRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const hoveredValueRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      setSearch("");
      setCursor(-1);
      hoveredValueRef.current = null;
      return;
    }
    setRail("all");
    setCursor(-1);
    setExpandedParents(new Set());
    hoveredValueRef.current = null;
    // Touch: focusing the input would pop the soft keyboard over the list.
    if (!autoFocusSearch) return;
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open, autoFocusSearch]);

  const byValue = useMemo(() => {
    const map = new Map<string, PickItem>();
    for (const item of items) {
      map.set(item.value, item);
    }
    return map;
  }, [items]);

  const allRails = useMemo<readonly PickRail[]>(() => {
    if (!starsKey || rails.length === 0) return rails;
    const starRail: PickRail = {
      key: "star",
      label: t("modelPicker.favorites"),
      depth: 0,
      icon: <Star className="size-4" strokeWidth={1.5} />,
    };
    return [rails[0]!, starRail, ...rails.slice(1)];
  }, [rails, starsKey, t]);

  const railDef = useMemo(() => allRails.find((r) => r.key === rail), [allRails, rail]);

  // Two-level rail tree: depth-1 rails hang under their parent and are collapsed by default.
  const railTree = useMemo(() => {
    const parentKeys = new Set(allRails.filter((r) => r.depth !== 1).map((r) => r.key));
    const childrenOf = new Map<string, PickRail[]>();
    const top: PickRail[] = [];
    for (const r of allRails) {
      if (r.depth === 1 && r.parentKey && parentKeys.has(r.parentKey)) {
        const list = childrenOf.get(r.parentKey) ?? [];
        list.push(r);
        childrenOf.set(r.parentKey, list);
      } else {
        top.push(r);
      }
    }
    return { top, childrenOf };
  }, [allRails]);

  const toggleParent = (key: string) => {
    setExpandedParents((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  /**
   * Clicking a parent title filters to it and expands its children; clicking the
   * already-selected parent again collapses them.
   */
  const activateParent = (key: string) => {
    const wasActive = rail === key;
    selectRail(key);
    setExpandedParents((prev) => {
      const next = new Set(prev);
      if (wasActive && next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const typed = search.trim();

  const sectionByKey = useMemo(() => {
    const map = new Map<string, PickSection>();
    for (const sec of sections) {
      map.set(sec.key, sec);
    }
    return map;
  }, [sections]);

  const groups = useMemo(
    () =>
      filterPickerGroups({
        items,
        sections,
        query: typed,
        railKey: rail,
        railDef,
        stars,
        enableStars: Boolean(starsKey),
        favoritesLabel: t("modelPicker.favorites"),
      }),
    [items, sections, typed, rail, railDef, stars, starsKey, t],
  );

  const showEmpty = Boolean(emptyOption && rail === "all" && !typed);

  const flatValues = useMemo(() => flattenPickerValues(groups, showEmpty), [groups, showEmpty]);

  const pick = (nextValue: string) => {
    if (nextValue !== "") {
      const target = byValue.get(nextValue);
      if (target && !target.available) return;
    }
    onPick(nextValue);
    setSearch("");
    setCursor(-1);
  };

  const stepCursor = (delta: 1 | -1) => {
    if (flatValues.length === 0) return;
    const next = stepPickerCursor(cursor, delta, flatValues.length);
    setCursor(next);
    requestAnimationFrame(() => {
      viewportRef.current
        ?.querySelector<HTMLElement>(`[data-pick-idx="${next}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
  };

  // Popover: fixed list height bounded by Radix's --radix-popover-content-available-height.
  // Keep spaces around `-` inside calc() and provide a fallback so frame-0 paint is always valid.
  // Sheet: the container height comes from the bottom sheet, the list simply takes `flex-1`.
  const chromeHeight = footer ? 88 : 56;
  const listStyle: CSSProperties | undefined = sheet
    ? undefined
    : {
        height: `max(220px, min(420px, calc(var(--radix-popover-content-available-height, 520px) - ${chromeHeight}px)))`,
        maxHeight: `calc(var(--radix-popover-content-available-height, 520px) - ${chromeHeight}px)`,
      };

  const railCounts = useMemo(
    () =>
      new Map(
        allRails.map((r) => [
          r.key,
          items.filter((item) => itemMatchesRail(item, r, stars)).length,
        ]),
      ),
    [allRails, items, stars],
  );

  const selectRail = (key: string) => {
    setRail(key);
    setCursor(-1);
    viewportRef.current?.scrollTo({ top: 0 });
  };

  if (items.length === 0 && emptyState) {
    return <>{emptyState}</>;
  }

  let rowIdx = 0;

  const body = (
    <>
      {/* Top search bar (h-10, 13px; sheet h-11, 16px on touch to avoid iOS focus zoom) */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-[var(--border)] px-3.5">
        <Search className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
        <input
          ref={inputRef}
          autoFocus={autoFocusSearch}
          type="text"
          aria-label={placeholder}
          placeholder={placeholder}
          value={search}
          className={cn(
            "min-w-0 flex-1 bg-transparent tracking-[-0.005em] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus-visible:outline-none",
            sheet ? "h-11" : "h-10",
            coarsePointer ? "text-[16px]" : "text-[13px]",
          )}
          onChange={(e) => {
            setSearch(e.currentTarget.value);
            setCursor(-1);
            viewportRef.current?.scrollTo({ top: 0 });
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              stepCursor(e.key === "ArrowDown" ? 1 : -1);
            } else if (e.key === "Tab" && onReasoningLevelChange) {
              const targetVal =
                cursor >= 0 && cursor < flatValues.length
                  ? flatValues[cursor]
                  : (hoveredValueRef.current ?? value);
              const targetItem = targetVal ? byValue.get(targetVal) : undefined;
              if (targetItem?.available && targetItem.reasoningLevels.length >= 2) {
                e.preventDefault();
                const nextLevel = cycleReasoningLevel(
                  targetItem.reasoningLevels,
                  reasoningLevelByRef?.[targetItem.value],
                  e.shiftKey ? -1 : 1,
                );
                if (nextLevel) {
                  onReasoningLevelChange(targetItem.value, nextLevel);
                }
              }
            } else if (e.key === "Enter") {
              if (cursor >= 0 && cursor < flatValues.length) {
                e.preventDefault();
                pick(flatValues[cursor]!);
              } else if (typed && flatValues.length > 0) {
                e.preventDefault();
                pick(flatValues[0]!);
              }
            }
          }}
        />
        <button
          type="button"
          tabIndex={search ? 0 : -1}
          aria-hidden={!search || undefined}
          onClick={() => {
            setSearch("");
            setCursor(-1);
            // Touch: re-focusing would re-open the soft keyboard the user may have dismissed.
            if (autoFocusSearch) inputRef.current?.focus();
          }}
          aria-label={t("models.clearSearch")}
          className={cn(
            "touch-target inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-[var(--fg-subtle)] transition-[opacity,color,background-color] duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
            search ? "opacity-100" : "pointer-events-none opacity-0",
          )}
        >
          <X className="size-3.5" strokeWidth={1.5} />
        </button>
      </div>

      {/* Sheet: horizontally scrolling filter chips (same semantics as the desktop rail). */}
      {sheet && (
        <div
          data-rail-chips=""
          className="flex h-11 shrink-0 items-center gap-1.5 overflow-x-auto overscroll-x-contain border-b border-[var(--border)] px-2.5 [scrollbar-width:none]"
        >
          {railTree.top.flatMap((parent) => {
            const kids = railTree.childrenOf.get(parent.key) ?? [];
            const expanded = expandedParents.has(parent.key);
            const chips = expanded ? [parent, ...kids] : [parent];
            return chips.map((r) => {
            const count = railCounts.get(r.key) ?? 0;
            const active = rail === r.key;
            const hasKids = r.key === parent.key && kids.length > 0;
            return (
              <div key={r.key} className="flex shrink-0 items-center">
              <button
                type="button"
                aria-pressed={active}
                data-rail-key={r.key}
                data-rail-depth={r.depth ?? 0}
                onClick={() => (hasKids ? activateParent(r.key) : selectRail(r.key))}
                className="group/chip flex h-11 shrink-0 cursor-pointer items-center focus-visible:outline-none"
              >
                <span
                  className={cn(
                    "inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[13px] font-medium tracking-[-0.005em] transition-colors duration-[120ms] group-focus-visible/chip:ring-1 group-focus-visible/chip:ring-[var(--accent-ring)]",
                    active
                      ? "border-[var(--border-strong)] bg-[var(--selected)] text-[var(--fg)]"
                      : "border-[var(--border)] text-[var(--fg-muted)] active:bg-[var(--hover)]",
                  )}
                >
                  {r.icon && (
                    <span className="grid size-4 shrink-0 place-items-center">{r.icon}</span>
                  )}
                  {r.label}
                  {count > 0 && (
                    <span className="text-[11px] font-normal tabular-nums text-[var(--fg-subtle)]">
                      {count}
                    </span>
                  )}
                </span>
              </button>
              {hasKids && (
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-label={r.label}
                  data-rail-toggle={r.key}
                  onClick={() => toggleParent(r.key)}
                  className="-ml-1 grid h-11 w-6 shrink-0 cursor-pointer place-items-center text-[var(--fg-subtle)] focus-visible:outline-none"
                >
                  <ChevronRight
                    className={cn(
                      "size-3.5 transition-transform duration-[160ms] [transition-timing-function:var(--ease)]",
                      expanded && "rotate-90",
                    )}
                    strokeWidth={1.5}
                  />
                </button>
              )}
              </div>
            );
            });
          })}
        </div>
      )}

      {/* Desktop: two-column body (left provider/upstream rail + right grouped list); sheet: list only */}
      <div className="flex min-h-0 flex-1 items-stretch">
        {!sheet && (
          <div
            style={listStyle}
            className="w-[130px] shrink-0 overflow-y-auto border-r border-[var(--border)] [scrollbar-width:none] sm:w-[176px]"
          >
            <div className="flex flex-col gap-0.5 p-1.5">
              {railTree.top.map((parent) => {
                const kids = railTree.childrenOf.get(parent.key) ?? [];
                const expanded = expandedParents.has(parent.key);
                const renderRow = (r: PickRail, isChild: boolean) => {
                  const count = railCounts.get(r.key) ?? 0;
                  const active = rail === r.key;
                  const hasKids = !isChild && kids.length > 0;
                  return (
                    <div
                      key={r.key}
                      className={cn(
                        "flex w-full items-center rounded-[7px] transition-colors duration-[120ms]",
                        isChild ? "h-7" : "h-[30px]",
                        active
                          ? "bg-[var(--selected)] text-[var(--fg)]"
                          : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                      )}
                    >
                      <button
                        type="button"
                        aria-pressed={active}
                        data-rail-key={r.key}
                        data-rail-depth={r.depth ?? 0}
                        tabIndex={isChild && !expanded ? -1 : undefined}
                        onClick={() => (hasKids ? activateParent(r.key) : selectRail(r.key))}
                        className={cn(
                          "flex h-full min-w-0 flex-1 cursor-pointer items-center justify-start gap-2 rounded-[7px] font-medium tracking-[-0.005em] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
                          isChild ? "pl-6 pr-2 text-[11.5px]" : "pl-2 pr-1 text-[12.5px]",
                        )}
                      >
                        <span className="grid w-4 shrink-0 place-items-center">{r.icon}</span>
                        <span className="min-w-0 flex-1 truncate text-left">{r.label}</span>
                        {count > 0 && (
                          <span className="shrink-0 text-[10.5px] font-normal tabular-nums text-[var(--fg-subtle)]">
                            {count}
                          </span>
                        )}
                      </button>
                      {hasKids && (
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-label={r.label}
                          data-rail-toggle={r.key}
                          onClick={() => toggleParent(r.key)}
                          className="grid h-full w-6 shrink-0 cursor-pointer place-items-center rounded-[7px] text-[var(--fg-subtle)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                        >
                          <ChevronRight
                            className={cn(
                              "size-3.5 transition-transform duration-[160ms] [transition-timing-function:var(--ease)]",
                              expanded && "rotate-90",
                            )}
                            strokeWidth={1.5}
                          />
                        </button>
                      )}
                    </div>
                  );
                };
                return (
                  <Fragment key={parent.key}>
                    {renderRow(parent, false)}
                    {kids.length > 0 && (
                      <div
                        aria-hidden={!expanded || undefined}
                        className={cn(
                          "grid transition-[grid-template-rows] duration-[160ms] [transition-timing-function:var(--ease)]",
                          expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
                        )}
                      >
                        <div className="flex min-h-0 flex-col gap-0.5 overflow-hidden">
                          {kids.map((k) => renderRow(k, true))}
                        </div>
                      </div>
                    )}
                  </Fragment>
                );
              })}
            </div>
          </div>
        )}

        <div
          ref={viewportRef}
          role="listbox"
          style={listStyle}
          onMouseMove={() => {
            if (cursor !== -1) setCursor(-1);
          }}
          onMouseLeave={() => {
            hoveredValueRef.current = null;
          }}
          className={cn("min-w-0 flex-1 overflow-y-auto", sheet && "overscroll-contain")}
        >
          <div className="flex flex-col gap-0.5 p-1.5">
            {showEmpty &&
              emptyOption &&
              (() => {
                const idx = rowIdx++;
                return (
                  <PickerRow
                    key="__auto__"
                    idx={idx}
                    focused={cursor === idx}
                    active={value === ""}
                    onHover={() => {
                      hoveredValueRef.current = "";
                    }}
                    onHoverLeave={() => {
                      if (hoveredValueRef.current === "") {
                        hoveredValueRef.current = null;
                      }
                    }}
                    onSelect={() => pick("")}
                    avatar={emptyOption.avatar}
                    title={emptyOption.title}
                    sub={emptyOption.sub}
                    badge={emptyOption.badge}
                    compactLayout={sheet}
                  />
                );
              })()}

            {groups.map((group, groupIdx) => {
              const sec = sectionByKey.get(group.key);
              return (
              <div key={group.key} className="flex flex-col gap-0.5">
                <div
                  data-pick-group-header={group.key}
                  className={cn(
                    "flex min-h-[24px] w-full shrink-0 items-center gap-1.5 px-2.5 pb-0.5 text-left text-[11px] font-medium leading-5 tracking-[0.01em] text-[var(--fg-subtle)]",
                    groupIdx === 0 && !showEmpty ? "pt-1" : "pt-2",
                  )}
                >
                  {sec && (
                    <ModelAvatar
                      upstream={sec.label}
                      owner={sec.owner}
                      ownerIcon={sec.ownerIcon}
                      providerId={sec.providerId}
                      providerLabel={sec.providerLabel}
                      providerApi={sec.providerApi}
                      providerBaseUrl={sec.providerBaseUrl}
                      preferUpstreamIcon
                      size={13}
                    />
                  )}
                  <span className="min-w-0 truncate">{group.label}</span>
                </div>
                {group.items.map((item) => {
                  const idx = rowIdx++;
                  const starred = stars.includes(item.value);
                  return (
                    <PickerRow
                      key={`${group.key}:${item.value}`}
                      idx={idx}
                      focused={cursor === idx}
                      active={value === item.value}
                      compactLayout={sheet}
                      onHover={() => {
                        hoveredValueRef.current = item.value;
                      }}
                      onHoverLeave={() => {
                        if (hoveredValueRef.current === item.value) {
                          hoveredValueRef.current = null;
                        }
                      }}
                      onSelect={() => pick(item.value)}
                      item={item}
                      avatar={item.avatar}
                      title={item.title}
                      sub={item.sub}
                      disabled={!item.available}
                      disabledReason={item.unavailableReason}
                      healthNow={healthNow}
                      starred={starred}
                      onToggleStar={starsKey ? () => toggleStar(item.value) : undefined}
                      reasoningLevel={reasoningLevelByRef?.[item.value]}
                      onReasoningLevelChange={
                        onReasoningLevelChange
                          ? (level) => onReasoningLevelChange(item.value, level)
                          : undefined
                      }
                      onSelectWithReasoning={
                        item.available
                          ? (level) => {
                              onReasoningLevelChange?.(item.value, level);
                              if (onPickWithReasoning) {
                                onPickWithReasoning(item.value, level);
                                setSearch("");
                                setCursor(-1);
                              } else {
                                pick(item.value);
                              }
                            }
                          : undefined
                      }
                    />
                  );
                })}
              </div>
              );
            })}

            {groups.length === 0 && !showEmpty && (
              <p className="py-10 text-center text-[13px] text-[var(--fg-subtle)]">
                {rail === "star" ? t("modelPicker.emptyFavorites") : t("modelPicker.empty")}
              </p>
            )}
          </div>
        </div>
      </div>

      {sheet && sheetFooter && (
        <div data-sheet-footer="" className="shrink-0 border-t border-[var(--border)]">
          {sheetFooter}
        </div>
      )}

      {footer && <div className="shrink-0 border-t border-[var(--border)] px-2 py-1">{footer}</div>}
    </>
  );

  if (!sheet) return body;
  // Sheet: fill the sheet body; while the soft keyboard is up (`--keyboard-inset`, published
  // by the composer's visualViewport hook) lift the bottom chrome above it. The sheet already
  // pads `--safe-bottom`, so only the overlap beyond it is added.
  return (
    <div
      data-rail-picker-sheet=""
      className="flex h-full min-h-0 flex-col pb-[max(0px,calc(var(--keyboard-inset,0px)-var(--safe-bottom,0px)))]"
    >
      {body}
    </div>
  );
}

export interface RailPickerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly items: readonly PickItem[];
  readonly sections: readonly PickSection[];
  readonly rails: readonly PickRail[];
  readonly trigger: ReactNode;
  readonly side?: "top" | "bottom";
  readonly align?: "start" | "end";
  readonly width?: number;
  readonly placeholder: string;
  readonly starsKey?: string;
  readonly emptyOption?: PickerEmptyOption;
  readonly emptyState?: ReactNode;
  readonly footer?: ReactNode;
  /**
   * Slot rendered at the bottom of the compact bottom sheet only (above `footer`), e.g. an
   * effort section. Ignored by the desktop popover.
   */
  readonly sheetFooter?: ReactNode;
  /** Reference time for relative cooldown labels in rows. */
  readonly healthNow?: number;
  readonly reasoningLevelByRef?: Readonly<Record<string, string>>;
  readonly onReasoningLevelChange?: (modelRef: string, level: string) => void;
  readonly onChangeWithReasoning?: (value: string, level: string) => void;
  readonly onCloseAutoFocus?: (event: Event) => void;
  /** Accessible name of the compact bottom sheet. Defaults to `placeholder`. */
  readonly sheetLabel?: string;
}

export function RailPicker({
  open,
  onOpenChange,
  value,
  onChange,
  items,
  sections,
  rails,
  trigger,
  side = "top",
  align = "end",
  width = 720,
  placeholder,
  starsKey = MODEL_PICKER_STARS_KEY,
  emptyOption,
  emptyState,
  footer,
  sheetFooter,
  healthNow,
  reasoningLevelByRef,
  onReasoningLevelChange,
  onChangeWithReasoning,
  onCloseAutoFocus,
  sheetLabel,
}: RailPickerProps) {
  const sheet = useLayoutMode() === "compact";
  const coarsePointer = useIsCoarsePointer();

  const panel = (
    <RailPickerPanel
      open={open}
      value={value}
      onPick={(nextValue) => {
        const pickedItem = nextValue ? items.find((i) => i.value === nextValue) : undefined;
        if (pickedItem && pickedItem.reasoningLevels.length > 0 && onChangeWithReasoning) {
          const effectiveLvl = resolveDefaultReasoningLevel(
            pickedItem.reasoningLevels,
            reasoningLevelByRef?.[nextValue],
          );
          if (effectiveLvl) {
            onChangeWithReasoning(nextValue, effectiveLvl);
            onOpenChange(false);
            return;
          }
        }
        onChange(nextValue);
        onOpenChange(false);
      }}
      onPickWithReasoning={
        onChangeWithReasoning
          ? (nextValue, level) => {
              onChangeWithReasoning(nextValue, level);
              onOpenChange(false);
            }
          : undefined
      }
      items={items}
      sections={sections}
      rails={rails}
      placeholder={placeholder}
      starsKey={starsKey}
      emptyOption={emptyOption}
      emptyState={emptyState}
      footer={footer}
      sheetFooter={sheetFooter}
      healthNow={healthNow}
      reasoningLevelByRef={reasoningLevelByRef}
      onReasoningLevelChange={onReasoningLevelChange}
      layout={sheet ? "sheet" : "popover"}
      coarsePointer={coarsePointer}
    />
  );

  if (sheet) {
    // Compact: bottom sheet (grabber + pull-to-dismiss, large detent). The trigger stays
    // outside the sheet and simply opens it; `data-state` mirrors Radix for trigger styling.
    return (
      <>
        <AdaptivePanelTrigger open={open} onOpenChange={onOpenChange}>
          {trigger}
        </AdaptivePanelTrigger>
        <AdaptivePanel
          open={open}
          onOpenChange={onOpenChange}
          ariaLabel={sheetLabel ?? placeholder}
          detent="large"
          testId="rail-picker-sheet"
        >
          {panel}
        </AdaptivePanel>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>

      <PopoverContent
        side={side}
        align={align}
        avoidCollisions
        collisionPadding={12}
        onCloseAutoFocus={onCloseAutoFocus}
        className="flex flex-col overflow-hidden rounded-[14px] p-0"
        style={{
          width:
            items.length === 0
              ? "min(320px, calc(100vw - 24px))"
              : `min(${width}px, calc(100vw - 24px))`,
          maxHeight: "var(--radix-popover-content-available-height)",
        }}
      >
        {panel}
      </PopoverContent>
    </Popover>
  );
}
