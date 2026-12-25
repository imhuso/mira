import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ChevronRight,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import {
  type DesktopLeadCandidatesState,
  getCoreClient,
  useSessionStore,
} from "../store/session-store.ts";
import { useSecretaryStore } from "../store/secretary-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import {
  findModelEntryByRef,
  getModelDisplayName,
  getModelVendorLabel,
} from "./models/model-display.ts";
import { ConnectedModelIdentityCard } from "./models/ModelIdentityCard.tsx";
import { ModelIdentityLabel } from "./models/ModelIdentityLabel.tsx";
import { parseRefString } from "./models/presets.ts";
import { UnifiedModelEffortControl } from "./UnifiedModelEffortControl.tsx";
import {
  type ConfigLayer,
  joinModelAndEffort,
  layerBadgeClass,
  splitModelAndEffort,
  type WritableScope,
} from "./settings/config-layer-utils.ts";
import { ModelFallbackChainEditor } from "./settings/ModelFallbackChainEditor.tsx";
import { ModelHealthBanner } from "./settings/ModelHealthBanner.tsx";
import { ModelRedirectsSection } from "./settings/ModelRedirectsSection.tsx";
import { RetryFallbackSection } from "./settings/RetryFallbackSection.tsx";
import { SecretaryDriverModelRow } from "./settings/SecretaryDriverModelRow.tsx";
import {
  formatHealthKindLabel,
  formatHealthTooltip,
} from "./models/model-health-format.ts";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Input } from "./ui/input.tsx";
import { Switch } from "./ui/switch.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

export interface ModelRoleRow {
  readonly name: string;
  readonly model: string;
  readonly label?: string;
  readonly available: boolean;
  readonly builtin: boolean;
  readonly systemSlot?: boolean;
  readonly thinkingLevel?: ThinkingLevel;
  readonly source?: ConfigLayer;
  readonly definedScopes?: readonly WritableScope[];
  readonly hasCompatFallback?: boolean;
  readonly fallbacks?: readonly { model: string; available: boolean }[];
}

interface TierViewItem {
  readonly tier: "fast" | "default" | "strong";
  readonly configured?: string;
  readonly available: boolean;
  readonly source?: ConfigLayer;
  readonly definedScopes?: readonly WritableScope[];
}

type RoleSlotKey = "vision" | "secretary";
type SystemSlotKey = "default" | "fast" | "strong" | RoleSlotKey;

const isRoleSlot = (slot: SystemSlotKey): slot is RoleSlotKey =>
  slot === "vision" || slot === "secretary";

const SYSTEM_SLOTS: readonly SystemSlotKey[] = [
  "default",
  "fast",
  "strong",
  "vision",
];
// The secretary model is global-only, so project mode hides it.
const GLOBAL_SYSTEM_SLOTS: readonly SystemSlotKey[] = [
  ...SYSTEM_SLOTS,
  "secretary",
];

interface RedirectExecutionPreview {
  readonly target: ModelRef;
  readonly runtimeId?: string;
  readonly redirected: boolean;
  readonly expandedFallbacks: readonly ModelRef[];
}

function formatModelRefKey(ref: ModelRef): string {
  return ref.provider ? `${ref.provider}/${ref.id}` : ref.id;
}

export interface DefaultModelsSettingsTabProps {
  readonly mode?: "global" | "project";
  readonly projectPath?: string;
}

export function DefaultModelsSettingsTab({
  mode = "global",
  projectPath,
}: DefaultModelsSettingsTabProps = {}) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const providers = useSessionStore((s) => s.providers);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const modelRedirects = useSessionStore((s) => s.modelRedirects);
  const refreshModels = useSessionStore((s) => s.refreshModels);
  const setActiveTab = useSettingsStore((s) => s.setActiveTab);
  const secretaryEnabled = useSecretaryStore((s) => s.enabled === true);

  const isProject = mode === "project" && Boolean(projectPath?.trim());
  const writeScope: WritableScope = isProject ? "local" : "global";
  const queryCwd = isProject ? projectPath : undefined;

  const [tierItems, setTierItems] = useState<readonly TierViewItem[]>([]);
  const [leadState, setLeadState] =
    useState<DesktopLeadCandidatesState | null>(null);
  const [modelRoles, setModelRoles] = useState<readonly ModelRoleRow[]>([]);
  const [redirectPlansByRef, setRedirectPlansByRef] = useState<
    Readonly<Record<string, RedirectExecutionPreview>>
  >({});
  const [whenDrafts, setWhenDrafts] = useState<Record<number, string>>({});
  const [addingCandidate, setAddingCandidate] = useState(false);
  const [newCandidateWhen, setNewCandidateWhen] = useState("");
  const whenInputRefs = useRef<Record<number, HTMLInputElement | null>>({});
  const pendingFocusIndexRef = useRef<number | null>(null);
  const addingRowRef = useRef<HTMLDivElement | null>(null);

  const loadSlots = useCallback(async () => {
    if (connectionState !== "connected") return;
    try {
      const [tierRes, rolesRes] = await Promise.all([
        getCoreClient().query<
          { cwd?: string },
          {
            tiers?: readonly TierViewItem[];
            leadCandidates?: DesktopLeadCandidatesState;
          }
        >({
          name: "model.tier.list",
          params: queryCwd ? { cwd: queryCwd } : {},
        }),
        getCoreClient().query<
          { cwd?: string },
          { roles?: readonly ModelRoleRow[] }
        >({
          name: "model.role.list",
          params: queryCwd ? { cwd: queryCwd } : {},
        }),
      ]);
      if (Array.isArray(tierRes?.tiers)) {
        setTierItems(tierRes.tiers);
      }
      if (tierRes?.leadCandidates) {
        setLeadState(tierRes.leadCandidates);
        const drafts: Record<number, string> = {};
        tierRes.leadCandidates.candidates.forEach((c, idx) => {
          drafts[idx] = c.when ?? "";
        });
        setWhenDrafts(drafts);
      }
      if (Array.isArray(rolesRes?.roles)) {
        setModelRoles(rolesRes.roles);
      }
    } catch {
      // ignore when disconnected
    }
  }, [connectionState, queryCwd]);

  useEffect(() => {
    void refreshModels().catch(() => {});
    void loadSlots();
  }, [refreshModels, loadSlots]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated" || ev.topic === "model.updated") {
        void refreshModels().catch(() => {});
        void loadSlots();
      }
    });
    return () => unsub();
  }, [connectionState, refreshModels, loadSlots]);

  const hasEnabledRedirects = useMemo(
    () => modelRedirects.some((r) => r.enabled !== false),
    [modelRedirects],
  );

  const uniqueConfiguredRefs = useMemo(() => {
    const refs = new Set<string>();
    const add = (raw?: string) => {
      const { modelRef } = splitModelAndEffort(raw ?? "");
      if (modelRef?.trim()) refs.add(modelRef.trim());
    };
    for (const item of tierItems) add(item.configured);
    for (const role of modelRoles) {
      if (role.name === "vision" || role.name === "secretary") add(role.model);
    }
    if (leadState) {
      add(leadState.routerConfiguredModel);
      for (const c of leadState.candidates) add(c.model);
    }
    return Array.from(refs).sort();
  }, [tierItems, modelRoles, leadState]);

  useEffect(() => {
    if (
      connectionState !== "connected" ||
      !hasEnabledRedirects ||
      uniqueConfiguredRefs.length === 0
    ) {
      setRedirectPlansByRef({});
      return;
    }
    let cancelled = false;
    void Promise.all(
      uniqueConfiguredRefs.map(async (ref) => {
        try {
          const plan = await getCoreClient().query<
            { model: string },
            RedirectExecutionPreview
          >({
            name: "model.redirect.test",
            params: { model: ref },
          });
          return [ref, plan] as const;
        } catch {
          return null;
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      const next: Record<string, RedirectExecutionPreview> = {};
      for (const pair of results) {
        if (pair?.[1]?.redirected) {
          next[pair[0]] = pair[1];
        }
      }
      setRedirectPlansByRef(next);
    });
    return () => {
      cancelled = true;
    };
  }, [connectionState, hasEnabledRedirects, uniqueConfiguredRefs, modelRedirects]);

  const renderRedirectBadge = (modelRefStr: string | undefined) => {
    const key = modelRefStr?.trim();
    if (!key) return null;
    const plan = redirectPlansByRef[key];
    if (!plan?.redirected) return null;
    const targetRef = formatModelRefKey(plan.target);
    const targetEntry = findModelEntryByRef(targetRef, modelEntries);
    const sourceEntry = findModelEntryByRef(key, modelEntries);
    const sourceName = sourceEntry ? getModelDisplayName(sourceEntry) : key;
    const sourceProviderId = parseRefString(key)?.provider;
    const sourceProvider =
      (sourceProviderId
        ? providers.find((p) => p.id === sourceProviderId)?.label
        : undefined) ??
      sourceProviderId ??
      "";
    const fallbackRefs = plan.expandedFallbacks.map(formatModelRefKey);
    const fallbackFooter =
      fallbackRefs.length > 0 ? (
        <div className="space-y-1 border-t border-[var(--border)] pt-1.5 text-[11px] text-[var(--fg-muted)]">
          <div className="text-[var(--fg-subtle)]">
            {t("models.redirectsPreviewFallbacks")}
          </div>
          <ol className="space-y-1">
            {fallbackRefs.map((fbRef, idx) => (
              <li key={fbRef} className="flex items-center gap-1.5">
                <span className="w-3.5 shrink-0 text-right font-mono tabular-nums text-[var(--fg-subtle)]">
                  {idx + 1}.
                </span>
                <ModelIdentityLabel
                  model={fbRef}
                  iconSize={11}
                  className="min-w-0 text-[11px] text-[var(--fg)]"
                />
              </li>
            ))}
          </ol>
        </div>
      ) : undefined;
    return (
      <Tooltip
        rich
        touchPopover
        side="top"
        contentClassName="px-2.5 py-2"
        content={
          <ConnectedModelIdentityCard
            entry={targetEntry ?? null}
            model={targetRef}
            title={t("models.redirectsMappedFrom", {
              source: sourceName,
              provider: sourceProvider,
            })}
            footer={fallbackFooter}
          />
        }
      >
        <span className="inline-flex max-w-full cursor-default items-center gap-1 text-[11px] leading-4 text-[var(--fg-subtle)]">
          <span className="shrink-0">{t("models.redirectsExecutedAs")}</span>
          <ArrowRight
            className="size-2.5 shrink-0"
            strokeWidth={1.75}
          />
          <ModelIdentityLabel
            entry={targetEntry ?? null}
            model={targetRef}
            iconSize={11}
            hideVendor
            className="min-w-0 text-[11px] text-[var(--fg-muted)]"
          />
        </span>
      </Tooltip>
    );
  };

  const scopePayload = useMemo(
    () => ({
      scope: writeScope,
      ...(isProject && queryCwd ? { cwd: queryCwd } : {}),
    }),
    [writeScope, isProject, queryCwd],
  );

  const saveLeadCandidates = async (
    nextCandidates: ReadonlyArray<{
      readonly model: string;
      readonly when?: string;
      readonly enabled?: boolean;
      readonly fallbacks?: readonly string[];
    }>,
  ) => {
    await getCoreClient().dispatch({
      name: "model.lead.set",
      payload: {
        candidates: nextCandidates.map((c) => ({
          model: c.model.trim(),
          ...(c.when?.trim() ? { when: c.when.trim() } : {}),
          ...(c.enabled === false ? { enabled: false } : {}),
          ...(c.fallbacks?.length ? { fallbacks: c.fallbacks } : {}),
        })),
        ...scopePayload,
      },
    });
    await Promise.all([refreshModels(), loadSlots()]);
  };

  const saveLeadRouterModel = async (nextSpec: string | null) => {
    await getCoreClient().dispatch({
      name: "model.lead.set",
      payload: {
        routerModel: nextSpec?.trim() ? nextSpec.trim() : null,
        ...scopePayload,
      },
    });
    await Promise.all([refreshModels(), loadSlots()]);
  };

  const resetLeadProjectOverride = async () => {
    setAddingCandidate(false);
    setNewCandidateWhen("");
    await getCoreClient().dispatch({
      name: "model.lead.set",
      payload: {
        candidates: [],
        routerModel: null,
        ...scopePayload,
      },
    });
    await Promise.all([refreshModels(), loadSlots()]);
  };

  const updateSystemSlot = async (slot: SystemSlotKey, nextSpec: string) => {
    if (isRoleSlot(slot)) {
      if (!nextSpec.trim()) {
        await getCoreClient().dispatch({
          name: "model.role.remove",
          payload: { name: slot, ...scopePayload },
        });
      } else {
        await getCoreClient().dispatch({
          name: "model.role.set",
          payload: { name: slot, model: nextSpec.trim(), ...scopePayload },
        });
      }
    } else {
      await getCoreClient().dispatch({
        name: "model.tier.set",
        payload: { tier: slot, model: nextSpec.trim(), ...scopePayload },
      });
    }
    await Promise.all([refreshModels(), loadSlots()]);
  };

  const [overrideEnabled, setOverrideEnabled] = useState(false);
  const [overrideAllow, setOverrideAllow] = useState<readonly string[]>([]);
  const [addingAllow, setAddingAllow] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const loadOverride = useCallback(async () => {
    if (connectionState !== "connected") return;
    try {
      const [en, al] = await Promise.all([
        getCoreClient().query<{ key: string }, { value?: unknown } | unknown>({
          name: "config.get",
          params: { key: "session.leadModelOverride.enabled" },
        }),
        getCoreClient().query<{ key: string }, { value?: unknown } | unknown>({
          name: "config.get",
          params: { key: "session.leadModelOverride.allow" },
        }),
      ]);
      const unwrap = (r: unknown): unknown =>
        r && typeof r === "object" && "value" in r ? (r as { value?: unknown }).value : r;
      setOverrideEnabled(unwrap(en) === true);
      const list = unwrap(al);
      setOverrideAllow(
        Array.isArray(list) ? list.filter((s): s is string => typeof s === "string") : [],
      );
    } catch {
      // ignore when disconnected
    }
  }, [connectionState]);

  useEffect(() => {
    void loadOverride();
    if (connectionState !== "connected") return;
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated") void loadOverride();
    });
    return () => unsub();
  }, [connectionState, loadOverride]);

  const saveOverrideEnabled = async (next: boolean) => {
    setOverrideEnabled(next);
    await getCoreClient().dispatch({
      name: "config.set",
      payload: { key: "session.leadModelOverride.enabled", value: next },
    });
  };
  const saveOverrideAllow = async (next: readonly string[]) => {
    setOverrideAllow(next);
    await getCoreClient().dispatch({
      name: "config.set",
      payload: { key: "session.leadModelOverride.allow", value: [...next] },
    });
  };

  const candidates = leadState?.candidates ?? [];
  const updateRoleFallbacks = async (
    slot: RoleSlotKey,
    primary: string,
    fallbacks: readonly string[],
  ) => {
    await getCoreClient().dispatch({
      name: "model.role.set",
      payload: { name: slot, model: primary.trim(), fallbacks, ...scopePayload },
    });
    await Promise.all([refreshModels(), loadSlots()]);
  };

  const leadSource: ConfigLayer = leadState?.source ?? "default";
  const leadDefinedScopes = leadState?.definedScopes ?? [];
  const canResetLead = leadDefinedScopes.includes(writeScope);
  const isLeadProjectOverridden =
    leadSource === "project" || leadSource === "local";

  useEffect(() => {
    if (!addingCandidate) return;
    addingRowRef.current?.scrollIntoView({
      block: "nearest",
      behavior: "smooth",
    });
  }, [addingCandidate]);

  useEffect(() => {
    const idx = pendingFocusIndexRef.current;
    if (idx === null) return;
    const input = whenInputRefs.current[idx];
    if (input) {
      pendingFocusIndexRef.current = null;
      input.focus();
    }
  }, [candidates.length]);

  const routerConfiguredRaw = leadState?.routerConfiguredModel ?? "";
  const { modelRef: routerModelRef, effort: routerEffort } =
    splitModelAndEffort(routerConfiguredRaw);
  const routerValue =
    Boolean(leadState?.routerAvailable) && routerModelRef
      ? parseRefString(routerModelRef)
      : null;
  const isRouterMissing =
    Boolean(routerModelRef) && !leadState?.routerAvailable;

  const fastDisplayName = useMemo(() => {
    const fastTier = tierItems.find((item) => item.tier === "fast");
    if (!fastTier?.available || !fastTier.configured) return null;
    const { modelRef } = splitModelAndEffort(fastTier.configured);
    const parsed = parseRefString(modelRef);
    if (!parsed) return null;
    const matched = modelEntries.find(
      (m) =>
        m.id === parsed.id &&
        (!parsed.provider || m.provider === parsed.provider),
    );
    if (!matched) return parsed.id;
    const vendor = getModelVendorLabel(matched, {
      providerLabel: matched.providerLabel,
    });
    return vendor ? `${getModelDisplayName(matched)} · ${vendor}` : getModelDisplayName(matched);
  }, [tierItems, modelEntries]);

  /** Persistable entries of the current list with unsaved `when` drafts applied. */
  const currentEntries = () =>
    candidates.map((c, i) => ({
      model: c.model,
      when: (whenDrafts[i] ?? c.when ?? "").trim() || undefined,
      enabled: c.enabled,
      fallbacks: c.fallbacks?.map((f) => f.model),
    }));

  const commitCandidateWhen = (idx: number) => {
    const current = candidates[idx];
    if (!current) return;
    const draft = (whenDrafts[idx] ?? "").trim();
    const prev = (current.when ?? "").trim();
    if (draft === prev) return;
    const next = candidates.map((c, i) => ({
      model: c.model,
      when: i === idx ? draft || undefined : c.when,
      enabled: c.enabled,
      fallbacks: c.fallbacks?.map((f) => f.model),
    }));
    void saveLeadCandidates(next);
  };

  const moveCandidate = (idx: number, delta: -1 | 1) => {
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= candidates.length) return;
    const swapped = currentEntries();
    const tmp = swapped[idx]!;
    swapped[idx] = swapped[targetIdx]!;
    swapped[targetIdx] = tmp;
    void saveLeadCandidates(swapped);
  };

  const removeCandidateAt = (idx: number) => {
    void saveLeadCandidates(currentEntries().filter((_, i) => i !== idx));
  };

  const updateCandidateSpec = (idx: number, nextSpec: string) => {
    if (!nextSpec.trim()) {
      removeCandidateAt(idx);
      return;
    }
    const next = currentEntries();
    next[idx] = { ...next[idx]!, model: nextSpec.trim() };
    void saveLeadCandidates(next);
  };

  const toggleCandidateEnabled = (idx: number) => {
    const next = currentEntries();
    const current = next[idx];
    if (!current) return;
    next[idx] = { ...current, enabled: current.enabled === false };
    void saveLeadCandidates(next);
  };

  const updateCandidateFallbacks = (idx: number, fallbacks: readonly string[]) => {
    const next = currentEntries();
    if (!next[idx]) return;
    next[idx] = { ...next[idx]!, fallbacks: [...fallbacks] };
    void saveLeadCandidates(next);
  };

  const hasEnabledProviders = providers.some((p) => p.enabled);
  const noProviders = !isProject && !hasEnabledProviders;

  return (
    <div className="space-y-5">
      {!isProject && (
        <p className="text-[12.5px] leading-5 text-[var(--fg-muted)]">
          {t("models.defaultModelsSubtitle")}
        </p>
      )}
      <ModelHealthBanner />

      {noProviders && (
        <div className="flex items-center justify-between gap-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-3 text-[12px] text-[var(--fg-muted)]">
          <span>{t("models.defaultModelsNoProviderHint")}</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setActiveTab("models")}
            className="shrink-0 gap-1 text-[var(--fg)]"
          >
            {t("models.goToModelsTab")}
            <ArrowRight className="size-3.5" strokeWidth={1.5} />
          </Button>
        </div>
      )}

      {/* Card 1: Everyday & System Model Slots */}
      <div
        aria-disabled={noProviders || undefined}
        inert={noProviders || undefined}
        className={cn(
          "rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)] transition-opacity duration-[160ms] ease-[var(--ease)]",
          noProviders && "pointer-events-none opacity-50",
        )}
      >
        {(isProject || !secretaryEnabled ? SYSTEM_SLOTS : GLOBAL_SYSTEM_SLOTS).map((slot) => {
          const roleRow = isRoleSlot(slot)
            ? modelRoles.find((r) => r.name === slot)
            : undefined;
          const tierView = !isRoleSlot(slot)
            ? tierItems.find((item) => item.tier === slot)
            : undefined;

          const configuredRaw = isRoleSlot(slot)
            ? (roleRow?.model ?? "")
            : (tierView?.configured ?? "");
          const { modelRef, effort } = splitModelAndEffort(configuredRaw);
          const isAvailable = isRoleSlot(slot)
            ? Boolean(roleRow?.available)
            : Boolean(tierView?.available);
          const isMissing = Boolean(modelRef) && !isAvailable;
          const definedScopes =
            (isRoleSlot(slot)
              ? roleRow?.definedScopes
              : tierView?.definedScopes) ?? [];
          const canReset = definedScopes.includes(writeScope);

          const currentValue =
            isAvailable && modelRef ? parseRefString(modelRef) : null;

          const titleText =
            slot === "vision"
              ? t("models.slotVisionLabel")
              : slot === "secretary"
                ? t("models.slotSecretaryLabel")
                : t(`models.tierLabel.${slot}`);
          const descText =
            slot === "vision"
              ? t("models.slotVisionDesc")
              : slot === "secretary"
                ? t("models.slotSecretaryDesc")
                : t(`models.tierDescription.${slot}`);

          return (
            <div
              key={slot}
              data-setting-id={`defaultModels.${slot}`}
              className="px-4 py-3"
            >
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--fg)]">
                      {titleText}
                    </span>
                    {isMissing && (
                    <Tooltip
                      content={t("models.tierMissingTooltip", {
                        model: configuredRaw,
                      })}
                    >
                      <span className="inline-flex h-[18px] cursor-default items-center gap-1 rounded-[5px] bg-[var(--warning)]/12 px-1.5 text-[10.5px] font-medium text-[var(--fg)]">
                        <AlertCircle
                          className="size-3 text-[var(--warning)]"
                          strokeWidth={1.5}
                        />
                        {t("models.tierMissing")}
                      </span>
                    </Tooltip>
                  )}
                </div>
                <p className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
                  {descText}
                </p>
              </div>

              <div className="flex shrink-0 flex-col items-end gap-1">
              <div className="flex items-center gap-1.5">
                {isProject && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!canReset}
                    onClick={() => void updateSystemSlot(slot, "")}
                    className={cn(
                      "h-7 px-2 text-[12px] text-[var(--fg-muted)] transition-opacity duration-[120ms]",
                      canReset
                        ? "opacity-100"
                        : "invisible pointer-events-none opacity-0 disabled:opacity-0",
                    )}
                  >
                    {t("models.resetProjectOverrideShort")}
                  </Button>
                )}

                <UnifiedModelEffortControl
                  placeholder={
                    isProject
                      ? t("models.slotFollowGlobal")
                      : t("models.slotUnset")
                  }
                  autoSubtitle={
                    isProject
                      ? t("models.slotFollowGlobalSub")
                      : t("models.slotUnsetSub")
                  }
                  value={currentValue}
                  effortValue={effort ?? null}
                  onModelChange={(ref, pickedEffort) => {
                    if (!ref) {
                      void updateSystemSlot(slot, "");
                      return;
                    }
                    const base = ref.provider
                      ? `${ref.provider}/${ref.id}`
                      : ref.id;
                    void updateSystemSlot(
                      slot,
                      joinModelAndEffort(base, pickedEffort),
                    );
                  }}
                  onEffortChange={(nextEffort) => {
                    if (!modelRef) return;
                    void updateSystemSlot(
                      slot,
                      joinModelAndEffort(modelRef, nextEffort),
                    );
                  }}
                />
              </div>
              {renderRedirectBadge(modelRef)}
              </div>
            </div>
            {isRoleSlot(slot) && (
              <div className="mt-2.5">
                <ModelFallbackChainEditor
                  items={roleRow?.fallbacks ?? []}
                  hasPrimary={Boolean(modelRef)}
                  onChange={(next) => updateRoleFallbacks(slot, configuredRaw, next)}
                />
              </div>
            )}
            </div>
          );
        })}
        {!isProject && secretaryEnabled && <SecretaryDriverModelRow />}
      </div>

      {/* Advanced: lead candidates, lead override, redirects, retry */}
      <div className="space-y-2">
      <button
        type="button"
        onClick={() => setAdvancedOpen((v) => !v)}
        aria-expanded={advancedOpen}
        className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-1 text-[12px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
      >
        <ChevronRight
          className={cn(
            "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
            advancedOpen && "rotate-90",
          )}
          strokeWidth={1.5}
        />
        <span>{t("models.advancedToggle")}</span>
      </button>
      <div className="ui-disclosure" data-open={advancedOpen}>
      <div className="ui-disclosure-inner" inert={!advancedOpen || undefined}>
      <div className="space-y-5 pt-2">
      {/* Card 2: Dynamic Team / Start-Work Lead Candidate Pool */}
      <div data-setting-id="defaultModels.leadCandidates" className="space-y-2.5">
        <div className="flex items-end justify-between gap-3 px-0.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium text-[var(--fg)]">
                {t("models.leadCandidatesTitle")}
              </span>
              {isProject && isLeadProjectOverridden ? (
                <span
                  className={cn(
                    "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                    layerBadgeClass("local"),
                  )}
                >
                  {t("projectSettings.overrideBadge")}
                </span>
              ) : !isProject && leadSource === "compat" ? (
                <span
                  className={cn(
                    "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                    layerBadgeClass("compat"),
                  )}
                >
                  {t("settings.layered.layers.compat")}
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
              {t("models.leadCandidatesDesc")}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isProject && (
              <Button
                variant="ghost"
                size="sm"
                disabled={!canResetLead}
                onClick={() => void resetLeadProjectOverride()}
                className={cn(
                  "h-7 px-2 text-[12px] text-[var(--fg-muted)] transition-opacity duration-[120ms]",
                  canResetLead
                    ? "opacity-100"
                    : "invisible pointer-events-none opacity-0 disabled:opacity-0",
                )}
              >
                {t("models.resetProjectOverrideShort")}
              </Button>
            )}

            <Button
              variant="secondary"
              size="sm"
              disabled={addingCandidate || candidates.length >= 8}
              onClick={() => {
                setAddingCandidate(true);
                setNewCandidateWhen("");
              }}
              className="gap-1"
            >
              <Plus className="size-3.5" strokeWidth={1.5} />
              <span>{t("models.leadCandidateAdd")}</span>
            </Button>
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {/* Pre-flight Matcher Model Row */}
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-[var(--fg)]">
                  {t("models.leadRouterModelLabel")}
                </span>
                {isRouterMissing && (
                  <Tooltip
                    content={t("models.tierMissingTooltip", {
                      model: routerConfiguredRaw,
                    })}
                  >
                    <span className="inline-flex h-[18px] cursor-default items-center gap-1 rounded-[5px] bg-[var(--warning)]/12 px-1.5 text-[10.5px] font-medium text-[var(--fg)]">
                      <AlertCircle
                        className="size-3 text-[var(--warning)]"
                        strokeWidth={1.5}
                      />
                      {t("models.tierMissing")}
                    </span>
                  </Tooltip>
                )}
              </div>
              <p className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
                {t("models.leadRouterModelDesc")}
              </p>
            </div>

            <UnifiedModelEffortControl
              placeholder={
                fastDisplayName
                  ? t("models.leadRouterFollowFastNamed", {
                      model: fastDisplayName,
                    })
                  : t("models.leadRouterFollowFast")
              }
              autoSubtitle={t("models.leadRouterFollowFastSub")}
              value={routerValue}
              effortValue={routerEffort ?? null}
              onModelChange={(ref, pickedEffort) => {
                if (!ref) {
                  void saveLeadRouterModel(null);
                  return;
                }
                const base = ref.provider
                  ? `${ref.provider}/${ref.id}`
                  : ref.id;
                void saveLeadRouterModel(
                  joinModelAndEffort(base, pickedEffort),
                );
              }}
              onEffortChange={(nextEffort) => {
                if (!routerModelRef) return;
                void saveLeadRouterModel(
                  joinModelAndEffort(routerModelRef, nextEffort),
                );
              }}
            />
          </div>

          {/* Symmetric Candidate Rows (#1 .. #N) */}
          {candidates.length === 0 && !addingCandidate ? (
            <div className="px-4 py-4 text-[12.5px] leading-5 text-[var(--fg-muted)]">
              {t("models.leadCandidatesEmpty")}
            </div>
          ) : (
            candidates.map((cand, idx) => {
              const { modelRef: candRef, effort: candEffort } =
                splitModelAndEffort(cand.model);
              const candValue =
                (cand.available || cand.health) && candRef
                  ? parseRefString(candRef)
                  : null;
              const candMissing =
                Boolean(candRef) && !cand.available && !cand.health;

              return (
                <div
                  key={`${idx}-${cand.model}`}
                  className={cn(
                    "space-y-2 px-4 py-3 transition-opacity duration-[120ms]",
                    cand.enabled === false && "opacity-55",
                  )}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
                      <span
                        className={cn(
                          "inline-flex h-5 w-6 shrink-0 items-center justify-center rounded-[5px] font-mono text-[10.5px] font-medium tabular-nums",
                          idx === 0
                            ? "bg-[var(--brand-soft)] text-[var(--brand)]"
                            : "bg-[var(--surface)] text-[var(--fg-muted)]",
                        )}
                      >
                        #{idx + 1}
                      </span>

                      <div className="flex shrink-0 flex-col items-start gap-1">
                      <UnifiedModelEffortControl
                        size="sm"
                        align="start"
                        modelWidthClass="w-[196px] shrink-0"
                        showAutoOption={false}
                        placeholder={t("models.leadCandidatePickPlaceholder")}
                        value={candValue}
                        effortValue={candEffort ?? null}
                        onModelChange={(ref, pickedEffort) => {
                          if (!ref) return;
                          const base = ref.provider
                            ? `${ref.provider}/${ref.id}`
                            : ref.id;
                          updateCandidateSpec(
                            idx,
                            joinModelAndEffort(base, pickedEffort),
                          );
                        }}
                        onEffortChange={(nextEffort) => {
                          if (!candRef) return;
                          updateCandidateSpec(
                            idx,
                            joinModelAndEffort(candRef, nextEffort),
                          );
                        }}
                      />
                      {renderRedirectBadge(candRef)}
                      </div>

                      {idx === 0 && (
                        <Tooltip content={t("models.leadCandidatesRouterHint")}>
                          <span className="inline-flex h-[18px] shrink-0 cursor-default items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                            {t("models.leadCandidatePrimaryHint")}
                          </span>
                        </Tooltip>
                      )}

                      {candMissing && (
                        <Tooltip
                          content={t("models.tierMissingTooltip", {
                            model: cand.model,
                          })}
                        >
                          <span className="inline-flex h-[18px] shrink-0 cursor-default items-center gap-1 rounded-[5px] bg-[var(--warning)]/12 px-1.5 text-[10.5px] font-medium text-[var(--fg)]">
                            <AlertCircle
                              className="size-3 text-[var(--warning)]"
                              strokeWidth={1.5}
                            />
                            {t("models.tierMissing")}
                          </span>
                        </Tooltip>
                      )}

                      {(cand.quotaExhausted || cand.health) && (
                        <Tooltip
                          content={
                            cand.health
                              ? formatHealthTooltip(cand.health, Date.now(), t)
                              : t("models.leadCandidateQuotaTooltip")
                          }
                        >
                          <span className="inline-flex h-[18px] shrink-0 cursor-default items-center gap-1 rounded-[5px] bg-[var(--warning)]/12 px-1.5 text-[10.5px] font-medium text-[var(--fg)]">
                            <AlertCircle
                              className="size-3 text-[var(--warning)]"
                              strokeWidth={1.5}
                            />
                            {cand.health
                              ? formatHealthKindLabel(cand.health, t)
                              : t("models.leadCandidateQuotaExhausted")}
                          </span>
                        </Tooltip>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <Tooltip
                        content={
                          cand.enabled === false
                            ? t("models.leadCandidateEnable")
                            : t("models.leadCandidateDisable")
                        }
                      >
                        <span className="inline-flex">
                          <Switch
                            size="sm"
                            checked={cand.enabled !== false}
                            aria-label={
                              cand.enabled === false
                                ? t("models.leadCandidateEnable")
                                : t("models.leadCandidateDisable")
                            }
                            onCheckedChange={() => toggleCandidateEnabled(idx)}
                          />
                        </span>
                      </Tooltip>
                      <IconButton
                        small
                        label={t("models.leadCandidateMoveUp")}
                        disabled={idx === 0}
                        onClick={() => moveCandidate(idx, -1)}
                      >
                        <ArrowUp className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                      <IconButton
                        small
                        label={t("models.leadCandidateMoveDown")}
                        disabled={idx === candidates.length - 1}
                        onClick={() => moveCandidate(idx, 1)}
                      >
                        <ArrowDown className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                      <IconButton
                        small
                        label={t("models.leadCandidateRemove")}
                        onClick={() => removeCandidateAt(idx)}
                      >
                        <Trash2 className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  </div>

                  <div className="pl-[34px]">
                    <Input
                      ref={(el) => {
                        whenInputRefs.current[idx] = el;
                      }}
                      size="sm"
                      value={whenDrafts[idx] ?? cand.when ?? ""}
                      onChange={(e) =>
                        setWhenDrafts((prev) => ({
                          ...prev,
                          [idx]: e.target.value,
                        }))
                      }
                      onBlur={() => commitCandidateWhen(idx)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitCandidateWhen(idx);
                          e.currentTarget.blur();
                        }
                      }}
                      placeholder={
                        idx === 0
                          ? t("models.leadCandidatePrimaryWhenPlaceholder")
                          : t("models.leadCandidateWhenPlaceholder")
                      }
                      className="w-full"
                    />
                  </div>
                  <div className="pl-[34px]">
                    <ModelFallbackChainEditor
                      items={cand.fallbacks ?? []}
                      hasPrimary={Boolean(candRef)}
                      onChange={(next) => updateCandidateFallbacks(idx, next)}
                    />
                  </div>
                </div>
              );
            })
          )}

          {addingCandidate && (
            <div
              ref={addingRowRef}
              className="ui-fade-in space-y-2 px-4 py-3"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <span className="inline-flex h-5 w-6 shrink-0 items-center justify-center rounded-[5px] bg-[var(--surface)] font-mono text-[10.5px] font-medium tabular-nums text-[var(--fg-subtle)]">
                    #{candidates.length + 1}
                  </span>

                  <UnifiedModelEffortControl
                    size="sm"
                    align="start"
                    defaultOpen
                    modelWidthClass="w-[196px] shrink-0"
                    showAutoOption={false}
                    placeholder={t("models.leadCandidatePickPlaceholder")}
                    value={null}
                    effortValue={null}
                    onModelChange={(ref, pickedEffort) => {
                      if (!ref) return;
                      const base = ref.provider
                        ? `${ref.provider}/${ref.id}`
                        : ref.id;
                      const spec = joinModelAndEffort(base, pickedEffort);
                      const existing = currentEntries();
                      const nextWhen = newCandidateWhen.trim();
                      if (!nextWhen) {
                        pendingFocusIndexRef.current = existing.length;
                      }
                      setAddingCandidate(false);
                      setNewCandidateWhen("");
                      void saveLeadCandidates([
                        ...existing,
                        {
                          model: spec,
                          ...(nextWhen ? { when: nextWhen } : {}),
                        },
                      ]);
                    }}
                    onEffortChange={() => {}}
                  />
                </div>

                <div className="flex shrink-0 items-center gap-0.5">
                  <IconButton
                    small
                    label={t("common.cancel")}
                    onClick={() => {
                      setAddingCandidate(false);
                      setNewCandidateWhen("");
                    }}
                  >
                    <X className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                </div>
              </div>

              <div className="pl-[34px]">
                <Input
                  size="sm"
                  value={newCandidateWhen}
                  onChange={(e) => setNewCandidateWhen(e.target.value)}
                  placeholder={
                    candidates.length === 0
                      ? t("models.leadCandidatePrimaryWhenPlaceholder")
                      : t("models.leadCandidateWhenPlaceholder")
                  }
                  className="w-full"
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {!isProject && (
        <div data-setting-id="defaultModels.leadOverride" className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <span className="text-[13px] font-medium text-[var(--fg)]">
                {t("models.leadOverrideTitle")}
              </span>
              <p className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
                {t("models.leadOverrideDesc")}
              </p>
            </div>
            <Switch
              checked={overrideEnabled}
              aria-label={t("models.leadOverrideTitle")}
              onCheckedChange={(v) => void saveOverrideEnabled(v)}
            />
          </div>
          <div className="space-y-2 border-t border-[var(--border)] px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12.5px] font-medium text-[var(--fg-muted)]">
                {t("models.leadOverrideAllowTitle")}
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={addingAllow}
                onClick={() => setAddingAllow(true)}
                className="gap-1"
              >
                <Plus className="size-3.5" strokeWidth={1.5} />
                <span>{t("models.leadOverrideAllowAdd")}</span>
              </Button>
            </div>
            {overrideAllow.map((spec) => (
              <div key={spec} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-[12px] text-[var(--fg)]">
                  {spec}
                </span>
                <IconButton
                  small
                  label={t("models.leadOverrideAllowRemove")}
                  onClick={() => void saveOverrideAllow(overrideAllow.filter((s) => s !== spec))}
                >
                  <Trash2 className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            ))}
            {addingAllow && (
              <div className="ui-fade-in flex items-center gap-2">
                <UnifiedModelEffortControl
                  size="sm"
                  align="start"
                  defaultOpen
                  modelWidthClass="w-[196px] shrink-0"
                  showAutoOption={false}
                  placeholder={t("models.leadCandidatePickPlaceholder")}
                  value={null}
                  effortValue={null}
                  onModelChange={(ref) => {
                    if (!ref) return;
                    const spec = ref.provider ? `${ref.provider}/${ref.id}` : ref.id;
                    setAddingAllow(false);
                    if (!overrideAllow.includes(spec)) {
                      void saveOverrideAllow([...overrideAllow, spec]);
                    }
                  }}
                  onEffortChange={() => {}}
                />
                <IconButton small label={t("common.cancel")} onClick={() => setAddingAllow(false)}>
                  <X className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            )}
          </div>
        </div>
      )}

      {!isProject && <ModelRedirectsSection />}

      <RetryFallbackSection
        scope={isProject ? writeScope : "global"}
        cwd={isProject ? projectPath : undefined}
      />
      </div>
      </div>
      </div>
      </div>

      {!isProject && (
        <div className="flex items-center justify-between gap-2 px-1 pt-0.5 text-[12px] text-[var(--fg-muted)]">
          <span>{t("models.teamModelGroupsCalloutDesc")}</span>
          <button
            type="button"
            onClick={() => setActiveTab("roles")}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-2 py-1 font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <span>{t("models.goToRolesSettings")}</span>
            <ArrowRight className="size-3.5" strokeWidth={1.5} />
          </button>
        </div>
      )}
    </div>
  );
}
