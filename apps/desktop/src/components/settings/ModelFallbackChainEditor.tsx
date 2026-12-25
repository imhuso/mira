import { AlertCircle, ChevronRight, GripVertical, Plus, X } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useSessionStore } from "../../store/session-store.ts";
import {
  getModelDisplayName,
  getModelVendorLabel,
  resolveModelRefIdentity,
} from "../models/model-display.ts";
import { ModelIcon } from "../models/ModelIcon.tsx";
import { parseRefString } from "../models/presets.ts";
import { resolveModelBrandIcon } from "../models/ProviderIcon.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import {
  joinModelAndEffort,
  splitModelAndEffort,
} from "./config-layer-utils.ts";

export interface ModelFallbackItem {
  /** `provider/model[:thinkingLevel]` */
  readonly model: string;
  readonly available: boolean;
}

export interface ModelFallbackChainEditorProps {
  readonly items: readonly ModelFallbackItem[];
  /** A chain only makes sense once the role has a primary model. */
  readonly hasPrimary: boolean;
  /** Persist the full next chain (empty array clears it). */
  readonly onChange: (next: readonly string[]) => void | Promise<void>;
}

interface DragState {
  readonly from: number;
  readonly to: number;
}

const refToSpec = (
  ref: { provider?: string; id: string },
  effort: Parameters<typeof joinModelAndEffort>[1],
) => joinModelAndEffort(ref.provider ? `${ref.provider}/${ref.id}` : ref.id, effort);

/**
 * Ordered backup models for one model role: tried top-down when the primary
 * model's provider fails. Collapsed by default; each entry uses the same
 * model + effort control as the primary model and reorders by dragging its grip.
 */
export function ModelFallbackChainEditor({
  items,
  hasPrimary,
  onChange,
}: ModelFallbackChainEditorProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [drag, setDrag] = useState<DragState | null>(null);
  const rowRefs = useRef<(HTMLLIElement | null)[]>([]);
  const modelEntries = useSessionStore((s) => s.modelEntries);

  /** Collapsed header summary `A → B`, so the chain reads at a glance without expanding. */
  const summary = items.map((item) => {
    const modelSpec = splitModelAndEffort(item.model);
    const ref = parseRefString(modelSpec.modelRef);
    const entry = ref
      ? modelEntries.find(
          (m) => m.id === ref.id && (!ref.provider || m.provider === ref.provider),
        )
      : undefined;
    const name = entry ? getModelDisplayName(entry) : (ref?.id ?? item.model);
    const fallbackIdentity = entry
      ? undefined
      : resolveModelRefIdentity(modelSpec.modelRef, modelEntries);
    const vendor = entry
      ? getModelVendorLabel(entry, { providerLabel: entry.providerLabel })
      : fallbackIdentity?.vendor;
    const owner = entry?.owner ?? fallbackIdentity?.owner;
    const ownerIcon = entry?.ownerIcon ?? fallbackIdentity?.ownerIcon;
    return {
      name,
      ...(vendor ? { vendor } : {}),
      ...(owner ? { owner } : {}),
      ...(ownerIcon ? { ownerIcon } : {}),
      providerId: entry?.provider ?? ref?.provider,
      providerLabel: entry?.providerLabel,
      providerApi: entry?.api,
      // Model's own vendor first, upstream provider as fallback (same rule as the picker).
      brand: resolveModelBrandIcon({
        model: splitModelAndEffort(item.model).modelRef,
        modelId: entry?.id ?? ref?.id,
        modelName: entry?.name,
        displayName: name,
        owner,
        providerId: entry?.provider ?? ref?.provider,
        providerLabel: entry?.providerLabel,
        providerApi: entry?.api,
      }),
      available: item.available,
    };
  });

  const summaryNameCounts = new Map<string, number>();
  for (const s of summary) {
    summaryNameCounts.set(s.name, (summaryNameCounts.get(s.name) ?? 0) + 1);
  }

  const specs = items.map((i) => i.model);
  const commit = (next: readonly string[]) => void onChange(next);

  const move = (from: number, to: number) => {
    if (from === to || to < 0 || to >= specs.length) return;
    const next = [...specs];
    const [picked] = next.splice(from, 1);
    next.splice(to, 0, picked!);
    commit(next);
  };

  const replaceAt = (idx: number, spec: string) =>
    commit(specs.map((s, i) => (i === idx ? spec : s)));

  const targetIndexAt = (clientY: number) => {
    const rows = rowRefs.current.slice(0, items.length);
    for (let i = 0; i < rows.length; i++) {
      const rect = rows[i]?.getBoundingClientRect();
      if (rect && clientY < rect.top + rect.height / 2) return i;
    }
    return rows.length - 1;
  };

  const onGripPointerDown = (idx: number, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ from: idx, to: idx });
  };

  const onGripPointerMove = (e: React.PointerEvent) => {
    if (!drag) return;
    const to = targetIndexAt(e.clientY);
    if (to !== drag.to) setDrag({ from: drag.from, to });
  };

  const onGripPointerUp = () => {
    if (!drag) return;
    setDrag(null);
    move(drag.from, drag.to);
  };

  /** Visual order while dragging: the dragged row previews its drop slot. */
  const order = items.map((_, i) => i);
  if (drag && drag.from !== drag.to) {
    const [picked] = order.splice(drag.from, 1);
    order.splice(drag.to, 0, picked!);
  }

  const showAdd = () => {
    setOpen(true);
    setAdding(true);
  };

  return (
    <div>
      <div className="flex min-h-6 items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
        >
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-[120ms] ease-[var(--ease)]",
              open && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          <span className="shrink-0">{t("models.fallbackTitle")}</span>
          {summary.length > 0 && (
            <span
              aria-hidden={open}
              className={cn(
                "ml-1.5 flex min-w-0 items-center gap-1 overflow-hidden font-normal transition-opacity duration-[120ms]",
                open && "opacity-0",
              )}
            >
              {summary.map((s, i) => {
                const showVendorText =
                  Boolean(s.vendor) && (summaryNameCounts.get(s.name) ?? 0) > 1;
                const chipTitle = s.vendor ? `${s.name} · ${s.vendor}` : s.name;
                return (
                  <span key={i} className="flex min-w-0 shrink items-center gap-1">
                    {i > 0 && (
                      <span className="shrink-0 text-[var(--fg-subtle)]">→</span>
                    )}
                    <Tooltip content={chipTitle} side="top">
                      <span
                        className={cn(
                          "flex min-w-0 items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 py-px text-[11.5px]",
                          s.available
                            ? "text-[var(--fg-muted)]"
                            : "text-[var(--warning)]",
                        )}
                      >
                        <ModelIcon
                          brand={s.brand}
                          size={11}
                          className={cn("shrink-0", !s.available && "opacity-50")}
                        />
                        <span className={cn("truncate", !s.available && "line-through")}>
                          {s.name}
                        </span>
                        {showVendorText && (
                          <span className="shrink-0 text-[10.5px] text-[var(--fg-subtle)]">
                            · {s.vendor}
                          </span>
                        )}
                      </span>
                    </Tooltip>
                  </span>
                );
              })}
            </span>
          )}
        </button>
        <Button
          variant="ghost"
          size="sm"
          disabled={!hasPrimary || adding}
          onClick={showAdd}
          className="h-6 gap-1 px-1.5 text-[12px] text-[var(--fg-muted)]"
        >
          <Plus className="size-3" strokeWidth={1.5} />
          {t("models.fallbackAdd")}
        </Button>
      </div>

      <div
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-[180ms] ease-[var(--ease)]",
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="space-y-1 pt-1.5">
            {items.length === 0 && !adding && (
              <p className="pl-[18px] text-[12px] leading-4 text-[var(--fg-subtle)]">
                {hasPrimary
                  ? t("models.fallbackEmpty")
                  : t("models.fallbackNeedsPrimary")}
              </p>
            )}

            {items.length > 0 && (
              <ol className="space-y-1">
                {order.map((itemIdx, slot) => {
                  const item = items[itemIdx]!;
                  const { modelRef, effort } = splitModelAndEffort(item.model);
                  const value = modelRef ? parseRefString(modelRef) : null;
                  const dragging = drag?.from === itemIdx;
                  return (
                    <li
                      key={`${item.model}-${itemIdx}`}
                      ref={(el) => {
                        rowRefs.current[slot] = el;
                      }}
                      className={cn(
                        "flex items-center gap-1.5 rounded-[8px] py-0.5 pr-0.5 transition-colors duration-[120ms]",
                        dragging && "bg-[var(--hover)]",
                      )}
                    >
                      <button
                        type="button"
                        aria-label={t("models.fallbackReorder", {
                          index: slot + 1,
                        })}
                        onPointerDown={(e) => onGripPointerDown(itemIdx, e)}
                        onPointerMove={onGripPointerMove}
                        onPointerUp={onGripPointerUp}
                        onPointerCancel={() => setDrag(null)}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowUp") {
                            e.preventDefault();
                            move(itemIdx, itemIdx - 1);
                          } else if (e.key === "ArrowDown") {
                            e.preventDefault();
                            move(itemIdx, itemIdx + 1);
                          }
                        }}
                        className={cn(
                          "inline-flex size-6 shrink-0 touch-none items-center justify-center rounded-[6px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)] focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-[var(--brand)]",
                          dragging ? "cursor-grabbing" : "cursor-grab",
                        )}
                      >
                        <GripVertical className="size-3.5" strokeWidth={1.5} />
                      </button>
                      <div className="min-w-0 flex-1">
                        <UnifiedModelEffortControl
                          size="sm"
                          fullWidth
                          showAutoOption={false}
                          placeholder={
                            item.available
                              ? t("models.fallbackPickPlaceholder")
                              : item.model
                          }
                          value={value}
                          effortValue={effort ?? null}
                          onModelChange={(ref, pickedEffort) => {
                            if (!ref) return;
                            replaceAt(itemIdx, refToSpec(ref, pickedEffort));
                          }}
                          onEffortChange={(nextEffort) => {
                            if (!modelRef) return;
                            replaceAt(
                              itemIdx,
                              joinModelAndEffort(modelRef, nextEffort),
                            );
                          }}
                        />
                      </div>
                      {!item.available && (
                        <Tooltip
                          content={t("models.fallbackUnavailableTooltip", {
                            model: item.model,
                          })}
                        >
                          <span className="inline-flex shrink-0 cursor-default items-center gap-1 text-[11px] text-[var(--warning)]">
                            <AlertCircle className="size-3" strokeWidth={1.5} />
                            {t("models.fallbackUnavailable")}
                          </span>
                        </Tooltip>
                      )}
                      <IconButton
                        small
                        label={t("models.fallbackRemove")}
                        onClick={() =>
                          commit(specs.filter((_, i) => i !== itemIdx))
                        }
                      >
                        <X className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </li>
                  );
                })}
              </ol>
            )}

            {adding && (
              <div className="ui-fade-in flex items-center gap-1.5 py-0.5 pr-0.5">
                <span className="inline-flex size-6 shrink-0" aria-hidden />
                <div className="min-w-0 flex-1">
                  <UnifiedModelEffortControl
                    size="sm"
                    fullWidth
                    defaultOpen
                    showAutoOption={false}
                    placeholder={t("models.fallbackPickPlaceholder")}
                    value={null}
                    effortValue={null}
                    onModelChange={(ref, pickedEffort) => {
                      setAdding(false);
                      if (!ref) return;
                      commit([...specs, refToSpec(ref, pickedEffort)]);
                    }}
                    onEffortChange={() => {}}
                  />
                </div>
                <IconButton
                  small
                  label={t("common.cancel")}
                  onClick={() => setAdding(false)}
                >
                  <X className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
