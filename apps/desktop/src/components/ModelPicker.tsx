import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import { ChevronDown, Gift, Layers, LayoutGrid, Plus, Settings2, Sparkles } from "lucide-react";
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { requestComposerFocus } from "../lib/composer-focus.ts";
import { matchesKeybindingEvent } from "../lib/keybindings.ts";
import { useAgentHubStore } from "../store/agent-hub-store.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { type DesktopProviderView, useSessionStore } from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import type { AddProviderDialogResult } from "./models/AddProviderDialog.tsx";

const AddProviderDialog = lazy(() =>
  import("./models/AddProviderDialog.tsx").then((m) => ({
    default: m.AddProviderDialog,
  })),
);

import {
  type EnrichedModelEntry,
  getEffectiveReasoningLevels,
  getLocalizedReasoningLabel,
  getModelDisplayName,
  getModelVendorLabel,
  isRoutingBucketLabel,
  resolveDefaultReasoningLevel,
  resolveModelRefIdentity,
  resolveServedModelTriggerDisplay,
  upstreamOf,
} from "./models/model-display.ts";
import { ModelIcon } from "./models/ModelIcon.tsx";
import { ConnectedModelIdentityCard } from "./models/ModelIdentityCard.tsx";
import { findModelHealthEntry } from "./models/model-health-format.ts";
import { matchDirectModelRedirect } from "./models/model-redirect-match.ts";
import { ModelAvatar } from "./models/picker/MonoAvatar.tsx";
import { matchModelVendorIconKey, resolveModelBrandIcon } from "./models/ProviderIcon.tsx";
import {
  buildModelRailDescriptors,
  buildPickItems,
  buildPickSections,
} from "./models/picker/model-layout.ts";
import { RailPicker } from "./models/picker/RailPicker.tsx";
import { MODEL_PICKER_STARS_KEY, useReasoningLevelsStore } from "./models/picker/storage.ts";
import type { PickItem, PickRail, PickSection } from "./models/picker/types.ts";
import { filterModelsForRuntime, parseRefString } from "./models/presets.ts";
import { splitModelAndEffort } from "./settings/config-layer-utils.ts";
import { Button } from "./ui/button.tsx";
import { Kbd, Tooltip } from "./ui/tooltip.tsx";

export interface LeadCandidatePickOption {
  readonly model: string;
  readonly when?: string;
  readonly available?: boolean;
  readonly enabled?: boolean;
}

export interface ModelPickerProps {
  /** Controlled open state. */
  readonly open?: boolean;
  /** Controlled open state handler. */
  readonly onOpenChange?: (open: boolean) => void;
  /** Controlled selection value (defaults to active session's selectedModel). */
  readonly value?: ModelRef | null;
  /** Controlled slot effort value (when set, overrides global per-model effort display inside trigger/picker). */
  readonly effortValue?: ThinkingLevel | null;
  /** Disable picker trigger interaction. */
  readonly disabled?: boolean;
  /** Controlled change handler (defaults to updating session's model via session.setModel). */
  readonly onChange?: (ref: ModelRef | null, thinkingLevel?: ThinkingLevel) => void;
  /** Kept for caller compatibility; tiers are managed in Settings → Models. */
  readonly allowTiers?: boolean;
  /** Kept for caller compatibility; RailPicker uses Favorites rail instead. */
  readonly showRecent?: boolean;
  /** Compact trigger styling. */
  readonly compact?: boolean;
  /** Visual style for trigger: borderless "ghost" (Composer) or bordered "select" (Settings). */
  readonly triggerVariant?: "ghost" | "select";
  /** Select trigger height variant (`sm` = 28px, `md` = 30px). */
  readonly size?: "sm" | "md";
  /** Stretch bordered select trigger to 100% container width. */
  readonly fullWidth?: boolean;
  /** Always render "Auto" as the first menu option (kept for caller compatibility). */
  readonly showAutoOption?: boolean;
  /** Enable global Cmd/Ctrl+/ shortcut to open this picker. */
  readonly globalShortcut?: boolean;
  /** Menu placement side. */
  readonly side?: "top" | "bottom";
  /** Menu horizontal alignment (defaults to "end" for Composer & Settings). */
  readonly align?: "start" | "end";
  /** Desktop popover panel width in px (defaults to 720). */
  readonly popoverWidth?: number;
  /** Optional placeholder when no model is selected. */
  readonly placeholder?: string;
  /** Optional subtitle override for the top "Auto" option inside RailPicker. */
  readonly autoSubtitle?: string;
  /** Hide inline effort text inside trigger when an external effort pill is rendered beside it. */
  readonly hideTriggerEffort?: boolean;
  /** Optional ordered lead session candidates to pin at the top of RailPicker (for Start Work). */
  readonly leadCandidates?: readonly LeadCandidatePickOption[];
  /** Only offer `leadCandidates` (no free choice of other models); used by governed launch flows. */
  readonly restrictToCandidates?: boolean;
  /** Optional runtime ID scope; filters runtime-builtin models to that engine + external providers when supported. */
  readonly runtimeId?: string | null;
}

export const ModelPicker = memo(function ModelPicker({
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  value,
  effortValue,
  disabled = false,
  onChange,
  compact = false,
  triggerVariant = "ghost",
  size = "md",
  fullWidth = false,
  showAutoOption = true,
  globalShortcut = false,
  side = "top",
  align = "end",
  popoverWidth = 720,
  placeholder,
  autoSubtitle,
  hideTriggerEffort = false,
  leadCandidates,
  restrictToCandidates = false,
  runtimeId: explicitRuntimeId,
}: ModelPickerProps = {}) {
  const { t } = useTranslation();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(open) : next;
    if (controlledOpen === undefined) {
      setUncontrolledOpen(resolved);
    }
    controlledOnOpenChange?.(resolved);
  };
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [healthNow, setHealthNow] = useState(() => Date.now());
  const [reasoningLevelsMap, setReasoningLevel] = useReasoningLevelsStore();

  const suppressComposerFocusRef = useRef(false);

  const modelEntries = useSessionStore((s) => s.modelEntries);
  const providers = useSessionStore((s) => s.providers);
  const tiers = useSessionStore((s) => s.tiers);
  const storeSelected = useSessionStore((s) => s.selectedModel);
  const runtimes = useSessionStore((s) => s.runtimes);
  const capabilities = useSessionStore((s) => s.capabilities);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeSessionStatus = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId]?.status : undefined,
  );
  const activeSessionRuntimeId = useSessionStore((s) =>
    s.activeSessionId
      ? (s.sessionsById[s.activeSessionId]?.runtimeId ?? s.runtimeId)
      : s.runtimeId,
  );
  const activeSessionLeadRouting = useSessionStore((s) => {
    if (!s.activeSessionId) return undefined;
    return s.sessionsById[s.activeSessionId]?.leadRouting;
  });
  const activeSessionServedModel = useSessionStore((s) => {
    if (!s.activeSessionId) return undefined;
    return s.sessionsById[s.activeSessionId]?.servedModel;
  });
  const activeSessionRoutedFromModel = useSessionStore((s) => {
    if (!s.activeSessionId) return undefined;
    return s.sessionsById[s.activeSessionId]?.routedFromModel;
  });
  const modelRedirects = useSessionStore((s) => s.modelRedirects);
  const modelHealthEntries = useSessionStore((s) => s.modelHealthEntries);
  const activeChildAgent = useAgentHubStore((s) =>
    activeSessionId ? s.agentByChildSession[activeSessionId] : undefined,
  );
  const setSelectedModel = useSessionStore((s) => s.setSelectedModel);
  const openSettings = useSettingsStore((s) => s.openSettings);

  const isControlled = onChange !== undefined;
  const selected = isControlled ? (value ?? null) : storeSelected;
  const isActiveSessionRunning =
    !isControlled && activeSessionStatus === "running";
  const activeRuntimeCaps = useMemo(() => {
    if (!activeSessionRuntimeId) return capabilities;
    return (
      runtimes.find((r) => r.id === activeSessionRuntimeId)?.capabilities ??
      capabilities
    );
  }, [runtimes, activeSessionRuntimeId, capabilities]);
  const disabledByRunningTurn =
    isActiveSessionRunning && activeRuntimeCaps?.modelSwitchInTurn === false;
  const effectiveDisabled = disabled || disabledByRunningTurn;

  // Idle / draft sessions show all ready engines so cross-runtime model switching
  // works seamlessly in-place. During an active turn on a runtime that
  // supports in-turn switching, scope to the active runtime so incompatible
  // cross-runtime models cannot be clicked mid-stream.
  const effectiveRuntimeId =
    explicitRuntimeId !== undefined
      ? explicitRuntimeId
      : isActiveSessionRunning && activeRuntimeCaps?.modelSwitchInTurn
        ? activeSessionRuntimeId
        : null;

  useEffect(() => {
    if (effectiveDisabled && open) {
      setOpen(false);
    }
  }, [effectiveDisabled, open]);

  const modelPickerShortcut = useKeybindingsStore((s) => s.bindings.modelPicker);

  useEffect(() => {
    if (!open || modelHealthEntries.length === 0) return;
    const id = window.setInterval(() => setHealthNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [open, modelHealthEntries.length]);

  useEffect(() => {
    if (!globalShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (effectiveDisabled) return;
      if (matchesKeybindingEvent(e, modelPickerShortcut)) {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    const onRequestOpen = () => {
      if (effectiveDisabled) return;
      setOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mira:open-model-picker", onRequestOpen);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mira:open-model-picker", onRequestOpen);
    };
  }, [globalShortcut, modelPickerShortcut, effectiveDisabled]);

  const providerById = useMemo(() => {
    const map = new Map<string, DesktopProviderView>();
    for (const p of providers) {
      map.set(p.id, p);
    }
    return map;
  }, [providers]);

  const visibleEntries = useMemo<EnrichedModelEntry[]>(
    () =>
      filterModelsForRuntime(modelEntries, providerById, {
        runtimeId: effectiveRuntimeId,
        runtimes,
        fallbackCapabilities: capabilities,
      }),
    [modelEntries, providerById, effectiveRuntimeId, runtimes, capabilities],
  );

  const entryByRef = useMemo(() => {
    const map = new Map<string, EnrichedModelEntry>();
    for (const m of visibleEntries) {
      map.set(m.ref, m);
    }
    return map;
  }, [visibleEntries]);

  const freeLabel = t("modelPicker.free");
  const visionLabel = t("modelPicker.visionShort");
  const toolsLabel = t("modelPicker.toolsShort");
  const thinkingLabel = t("modelPicker.thinkingShort");
  const allLabel = t("modelPicker.all");

  const rawItems = useMemo(
    () =>
      open
        ? buildPickItems(visibleEntries, providerById, {
            freeKeyword: freeLabel,
            visionKeyword: visionLabel,
            toolsKeyword: toolsLabel,
            thinkingKeyword: thinkingLabel,
          })
        : [],
    [open, visibleEntries, providerById, freeLabel, visionLabel, toolsLabel, thinkingLabel],
  );

  const leadCandidatesLabel = t("models.leadCandidatesSection");
  const LEAD_CANDIDATES_SECTION_KEY = "__lead_candidates__::candidates";

  const candidatePickItems = useMemo<PickItem[]>(() => {
    if (!open || !leadCandidates || leadCandidates.length === 0) return [];
    const items: PickItem[] = [];
    for (const [idx, c] of leadCandidates.entries()) {
      const { modelRef, effort } = splitModelAndEffort(c.model);
      const resolvedEntry = modelRef ? entryByRef.get(modelRef) : undefined;
      if (isActiveSessionRunning && !resolvedEntry) {
        continue;
      }
      const health = resolvedEntry
        ? findModelHealthEntry(modelHealthEntries, resolvedEntry.provider, resolvedEntry.id)
        : undefined;
      const resolvedProvider = resolvedEntry ? providerById.get(resolvedEntry.provider) : undefined;
      const upstream = resolvedEntry
        ? upstreamOf(resolvedEntry, {
            providerLabel: resolvedProvider?.label ?? resolvedEntry.providerLabel,
          })
        : leadCandidatesLabel;
      const displayName = resolvedEntry ? getModelDisplayName(resolvedEntry) : modelRef || c.model;
      const effortBadge = effort ? getLocalizedReasoningLabel(effort, t, true) : null;
      const fallbackEntry: EnrichedModelEntry = resolvedEntry ?? {
        id: modelRef || c.model,
        name: displayName,
        provider: "__lead_candidates__",
        providerLabel: leadCandidatesLabel,
        ref: modelRef || c.model,
        source: "manual",
        available: c.available !== false,
      };
      const whenNote =
        c.when?.trim() || (idx === 0 ? t("models.leadCandidatePrimaryHint") : undefined);
      const vendor = resolvedEntry
        ? getModelVendorLabel(resolvedEntry, {
            providerLabel: resolvedProvider?.label ?? resolvedEntry.providerLabel,
          })
        : resolveModelRefIdentity(modelRef || c.model, modelEntries, providers)?.vendor;
      const subParts = [vendor, effortBadge, whenNote].filter(Boolean);
      items.push({
        value: `__lead_candidate__:${idx}`,
        title: `#${idx + 1} ${displayName}`,
        sub: subParts.length > 0 ? subParts.join(" · ") : undefined,
        sectionKey: LEAD_CANDIDATES_SECTION_KEY,
        section: leadCandidatesLabel,
        sectionColor: "var(--accent)",
        providerId: "__lead_candidates__",
        providerLabel: leadCandidatesLabel,
        keywords: `#${idx + 1} ${displayName} ${c.when ?? ""} ${c.model}`,
        free: false,
        available: c.available !== false,
        contextText: null,
        priceText: null,
        reasoningLevels: [],
        entry: fallbackEntry,
        ...(health ? { health } : {}),
        avatar: resolvedEntry ? (
          <ModelAvatar
            modelId={resolvedEntry.id}
            modelName={resolvedEntry.name}
            displayName={resolvedEntry.displayName}
            owner={resolvedEntry.owner}
            providerId={resolvedEntry.provider}
            providerLabel={resolvedProvider?.label ?? resolvedEntry.providerLabel}
            providerApi={resolvedProvider?.api ?? resolvedEntry.api}
            providerBaseUrl={resolvedProvider?.baseUrl}
            upstream={upstream}
            colorKey={upstream}
            size={18}
          />
        ) : (
          <ModelIcon
            model={modelRef || c.model}
            displayName={displayName}
            size={18}
            boxed
          />
        ),
      });
    }
    return items;
  }, [open, leadCandidates, isActiveSessionRunning, entryByRef, providerById, leadCandidatesLabel, modelEntries, providers, modelHealthEntries, t]);

  const modelItems = useMemo<PickItem[]>(
    () =>
      rawItems.map((item) => {
        const health = findModelHealthEntry(
          modelHealthEntries,
          item.entry.provider,
          item.entry.id,
        );
        const isGenericRoutingGroup =
          isRoutingBucketLabel(item.section) &&
          !matchModelVendorIconKey(item.entry.id) &&
          !matchModelVendorIconKey(item.title);
        const directRedirect =
          modelRedirects.length > 0
            ? matchDirectModelRedirect(
                item.entry.ref,
                modelRedirects,
                modelEntries,
                providers,
                modelHealthEntries,
              )
            : null;
        return {
          ...item,
          ...(health ? { health } : {}),
          ...(directRedirect
            ? {
                redirectTarget: directRedirect.target,
                ...(directRedirect.targetEntry
                  ? { redirectTargetEntry: directRedirect.targetEntry }
                  : {}),
              }
            : {}),
          avatar: isGenericRoutingGroup ? (
            <span
              aria-hidden="true"
              className="inline-grid size-[18px] shrink-0 place-items-center text-[var(--fg-muted)]"
            >
              <Layers className="size-3.5" strokeWidth={1.5} />
            </span>
          ) : (
            <ModelAvatar
              modelId={item.entry.id}
              modelName={item.entry.name}
              displayName={item.entry.displayName}
              owner={item.owner}
              ownerIcon={item.ownerIcon}
              providerId={item.providerId}
              providerLabel={item.providerLabel}
              providerApi={item.providerApi}
              providerBaseUrl={item.providerBaseUrl}
              upstream={item.section}
              colorKey={item.section}
              size={18}
              showUpstreamTooltip
            />
          ),
        };
      }),
    [rawItems, modelRedirects, modelEntries, providers, modelHealthEntries, t],
  );

  const items = useMemo<PickItem[]>(
    () => (restrictToCandidates ? candidatePickItems : [...candidatePickItems, ...modelItems]),
    [candidatePickItems, modelItems, restrictToCandidates],
  );

  const modelSections = useMemo(() => buildPickSections(modelItems), [modelItems]);

  const sections = useMemo<PickSection[]>(() => {
    const prefix: PickSection[] = [];
    if (candidatePickItems.length > 0) {
      prefix.push({
        key: LEAD_CANDIDATES_SECTION_KEY,
        label: leadCandidatesLabel,
        color: "var(--accent)",
        providerId: "__lead_candidates__",
        providerLabel: leadCandidatesLabel,
      });
    }
    if (restrictToCandidates) return prefix;
    return prefix.length > 0 ? [...prefix, ...modelSections] : modelSections;
  }, [candidatePickItems.length, leadCandidatesLabel, modelSections, restrictToCandidates]);

  const rails = useMemo<PickRail[]>(() => {
    const descriptors = buildModelRailDescriptors(modelItems, modelSections, {
      all: allLabel,
      free: freeLabel,
    });

    const mapped = descriptors.map((desc): PickRail => {
      if (desc.kind === "all") {
        return {
          key: desc.key,
          label: desc.label,
          depth: 0,
          icon: <LayoutGrid className="size-4" strokeWidth={1.5} />,
        };
      }
      if (desc.kind === "free") {
        return {
          key: desc.key,
          label: desc.label,
          depth: 0,
          icon: <Gift className="size-4" strokeWidth={1.5} />,
          filter: (m: PickItem) => m.free,
        };
      }
      if (desc.kind === "provider") {
        return {
          key: desc.key,
          label: desc.label,
          depth: 0,
          filter: (m: PickItem) => m.providerId === desc.providerId,
          icon: (
            <ModelAvatar
              providerId={desc.providerId}
              providerLabel={desc.providerLabel}
              providerApi={desc.providerApi}
              providerBaseUrl={desc.providerBaseUrl}
              upstream={desc.label}
              colorKey={desc.label}
              providerOnly
              size={16}
            />
          ),
        };
      }
      return {
        key: desc.key,
        label: desc.label,
        depth: desc.depth,
        parentKey: desc.parentKey,
        sections: desc.sectionKey ? [desc.sectionKey] : undefined,
        icon: (
          <ModelAvatar
            providerId={desc.providerId}
            providerLabel={desc.providerLabel}
            providerApi={desc.providerApi}
            providerBaseUrl={desc.providerBaseUrl}
            upstream={desc.upstream ?? desc.label}
            owner={desc.owner}
            ownerIcon={desc.ownerIcon}
            colorKey={desc.upstream ?? desc.label}
            preferUpstreamIcon
            size={desc.depth === 1 ? 14 : 16}
          />
        ),
      };
    });

    const extraRails: PickRail[] = [];
    if (candidatePickItems.length > 0) {
      extraRails.push({
        key: "rail-lead-candidates",
        label: leadCandidatesLabel,
        depth: 0,
        icon: <Sparkles className="size-4" strokeWidth={1.5} />,
        sections: [LEAD_CANDIDATES_SECTION_KEY],
      });
    }
    if (restrictToCandidates) {
      return [mapped[0]!, ...extraRails];
    }
    if (extraRails.length > 0) {
      return [mapped[0]!, ...extraRails, ...mapped.slice(1)];
    }
    return mapped;
  }, [
    modelItems,
    modelSections,
    allLabel,
    freeLabel,
    candidatePickItems.length,
    leadCandidatesLabel,
    restrictToCandidates,
  ]);

  const selectedEntry = useMemo<EnrichedModelEntry | null>(() => {
    if (!selected) return null;
    return (
      modelEntries.find(
        (m) => m.id === selected.id && (!selected.provider || m.provider === selected.provider),
      ) ?? null
    );
  }, [selected, modelEntries]);

  const selectedValue = selectedEntry
    ? selectedEntry.ref
    : selected
      ? selected.provider
        ? `${selected.provider}/${selected.id}`
        : selected.id
      : "";

  const selectedProvider = selectedEntry
    ? providerById.get(selectedEntry.provider)
    : selected?.provider
      ? providerById.get(selected.provider)
      : undefined;

  const selectedProviderId = selectedEntry?.provider ?? selected?.provider ?? undefined;
  const selectedUpstream = selectedEntry
    ? upstreamOf(selectedEntry, {
        providerLabel: selectedProvider?.label ?? selectedEntry.providerLabel,
      })
    : (selectedProvider?.label ?? selectedProviderId ?? "");
  const selectedRefIdentity = useMemo(
    () =>
      selected && !selectedEntry
        ? resolveModelRefIdentity(selectedValue, visibleEntries, providers)
        : undefined,
    [selected, selectedEntry, selectedValue, visibleEntries, providers],
  );
  const selectedVendor = selected
    ? selectedEntry
      ? getModelVendorLabel(selectedEntry, {
          providerLabel: selectedProvider?.label ?? selectedEntry.providerLabel,
        })
      : selectedRefIdentity?.vendor
    : undefined;

  const autoLabel = placeholder?.trim() || t("models.tierAuto");

  const effectiveServedModel = useMemo(() => {
    if (isControlled) return undefined;
    if (activeSessionServedModel?.id) return activeSessionServedModel;
    if (activeChildAgent?.servedModel) {
      return {
        id: activeChildAgent.servedModel,
        ...(activeChildAgent.model ? { via: activeChildAgent.model } : {}),
      };
    }
    return undefined;
  }, [isControlled, activeSessionServedModel, activeChildAgent]);

  const servedTriggerDisplay = useMemo(
    () =>
      isControlled
        ? null
        : resolveServedModelTriggerDisplay({
            selected,
            servedModel: effectiveServedModel,
            modelEntries,
            providers,
          }),
    [isControlled, selected, effectiveServedModel, modelEntries, providers],
  );

  const hasSelection = Boolean(selected);
  const configuredTriggerLabel = selected
    ? selectedEntry
      ? getModelDisplayName(selectedEntry)
      : selected.id
    : autoLabel;
  const triggerLabel = servedTriggerDisplay ? servedTriggerDisplay.label : configuredTriggerLabel;
  const triggerVendor = servedTriggerDisplay ? servedTriggerDisplay.vendor : selectedVendor;
  const triggerEntry = servedTriggerDisplay ? servedTriggerDisplay.entry : selectedEntry;
  const triggerOwner = servedTriggerDisplay
    ? (servedTriggerDisplay.owner ?? servedTriggerDisplay.entry?.owner)
    : (selectedEntry?.owner ?? selectedRefIdentity?.owner);
  const triggerOwnerIcon = servedTriggerDisplay
    ? (servedTriggerDisplay.ownerIcon ?? servedTriggerDisplay.entry?.ownerIcon)
    : (selectedEntry?.ownerIcon ?? selectedRefIdentity?.ownerIcon);
  const triggerProvider = triggerEntry
    ? providerById.get(triggerEntry.provider)
    : servedTriggerDisplay?.providerId
      ? providerById.get(servedTriggerDisplay.providerId)
      : selectedProvider;
  const triggerProviderId =
    triggerEntry?.provider ?? servedTriggerDisplay?.providerId ?? selectedProviderId;
  const triggerUpstream = servedTriggerDisplay ? servedTriggerDisplay.upstream : selectedUpstream;
  const triggerModelId = triggerEntry?.id ?? servedTriggerDisplay?.modelId ?? selected?.id;
  const triggerDisplayName = triggerEntry?.displayName ?? servedTriggerDisplay?.label;
  const isUnresolvedGenericRoutingGroup = Boolean(
    selected &&
      !servedTriggerDisplay &&
      isRoutingBucketLabel(triggerEntry?.group ?? triggerUpstream) &&
      !matchModelVendorIconKey(triggerModelId) &&
      !matchModelVendorIconKey(triggerDisplayName ?? triggerLabel),
  );
  const triggerModelBrand = isUnresolvedGenericRoutingGroup
    ? null
    : resolveModelBrandIcon({
        modelId: triggerModelId,
        modelName: triggerEntry?.name,
        displayName: triggerDisplayName,
        owner: triggerOwner,
        providerId: triggerProvider?.id ?? triggerProviderId,
        providerLabel: triggerProvider?.label ?? triggerEntry?.providerLabel,
        providerApi: triggerProvider?.api ?? triggerEntry?.api,
        providerBaseUrl: triggerProvider?.baseUrl,
        upstream: triggerUpstream,
      });

  const selectedReasoningLevels = selectedEntry ? getEffectiveReasoningLevels(selectedEntry) : [];
  const activeReasoningLevel = selectedEntry
    ? effortValue !== undefined
      ? (effortValue ?? undefined)
      : resolveDefaultReasoningLevel(selectedReasoningLevels, reasoningLevelsMap[selectedEntry.ref])
    : (effortValue ?? undefined);

  const effectiveReasoningMap = useMemo(() => {
    if (effortValue === undefined || !selectedValue) {
      return reasoningLevelsMap;
    }
    if (!effortValue) {
      const next = { ...reasoningLevelsMap };
      delete next[selectedValue];
      return next;
    }
    return {
      ...reasoningLevelsMap,
      [selectedValue]: effortValue,
    };
  }, [effortValue, selectedValue, reasoningLevelsMap]);

  const choose = (ref: ModelRef | null, thinkingLevel?: ThinkingLevel) => {
    if (isControlled) {
      onChange?.(ref, thinkingLevel);
    } else {
      void setSelectedModel(ref, thinkingLevel);
    }
  };

  const handleSelectValue = (nextValue: string, explicitLevel?: string) => {
    const normalizedLvl = explicitLevel?.trim().toLowerCase() as ThinkingLevel | undefined;
    if (!nextValue) {
      choose(null);
      return;
    }
    if (nextValue.startsWith("__lead_candidate__:")) {
      const idx = Number.parseInt(nextValue.slice("__lead_candidate__:".length), 10);
      const picked = Number.isFinite(idx) ? leadCandidates?.[idx] : undefined;
      if (picked) {
        const { modelRef, effort } = splitModelAndEffort(picked.model);
        if (modelRef) {
          const entry = entryByRef.get(modelRef);
          const resolvedRef = entry
            ? { id: entry.id, provider: entry.provider }
            : parseRefString(modelRef);
          choose(resolvedRef, normalizedLvl ?? effort);
          return;
        }
      }
    }
    const entry = entryByRef.get(nextValue);
    if (entry) {
      choose({ id: entry.id, provider: entry.provider }, normalizedLvl);
      return;
    }
    choose(parseRefString(nextValue), normalizedLvl);
  };

  const handleOpenAddDialog = () => {
    suppressComposerFocusRef.current = true;
    setOpen(false);
    setAddDialogOpen(true);
  };

  const handleOpenManage = () => {
    suppressComposerFocusRef.current = true;
    setOpen(false);
    openSettings("models");
  };

  const handleAddSuccess = (result: AddProviderDialogResult) => {
    const state = useSessionStore.getState();
    if (result.autoLogin) {
      void state.loginProvider(result.providerId).catch(() => {});
      openSettings("models");
      return;
    }
    const currentProviderById = new Map<string, DesktopProviderView>(
      state.providers.map((p) => [p.id, p]),
    );
    const scopedModels = filterModelsForRuntime(state.modelEntries, currentProviderById, {
      runtimeId: effectiveRuntimeId,
      runtimes: state.runtimes,
      fallbackCapabilities: state.capabilities,
    });
    const fallbackEntry = scopedModels.find((m) => m.provider === result.providerId && m.available);
    const isChosenInScope =
      result.chosenModelRef &&
      scopedModels.some(
        (m) => m.provider === result.chosenModelRef?.provider && m.id === result.chosenModelRef?.id,
      );
    const isFirstInScope =
      result.firstModelRef &&
      scopedModels.some(
        (m) => m.provider === result.firstModelRef?.provider && m.id === result.firstModelRef?.id,
      );
    const targetRef =
      (isChosenInScope ? result.chosenModelRef : undefined) ??
      (isFirstInScope ? result.firstModelRef : undefined) ??
      (fallbackEntry ? { provider: fallbackEntry.provider, id: fallbackEntry.id } : null);
    if (targetRef) {
      if (isControlled) {
        onChange?.(targetRef);
      } else {
        const isActiveSessionRunning = state.sessions.some(
          (s) => s.id === state.activeSessionId && s.status === "running",
        );
        if (!isActiveSessionRunning) {
          void setSelectedModel(targetRef);
        }
      }
    }
    if (!isControlled) {
      requestComposerFocus();
    }
  };

  const defaultTierEntry = useMemo(() => {
    if (!showAutoOption) return null;
    const defaultTier = tiers.find((item) => item.tier === "default");
    if (!defaultTier?.available || !defaultTier.model) return null;
    return (
      visibleEntries.find(
        (m) =>
          m.id === defaultTier.model?.id &&
          (!defaultTier.model?.provider || m.provider === defaultTier.model.provider),
      ) ?? null
    );
  }, [showAutoOption, tiers, visibleEntries]);

  const resolvedAutoName = defaultTierEntry ? getModelDisplayName(defaultTierEntry) : null;
  const resolvedAutoVendor = defaultTierEntry
    ? getModelVendorLabel(defaultTierEntry, {
        providerLabel:
          providerById.get(defaultTierEntry.provider)?.label ?? defaultTierEntry.providerLabel,
      })
    : null;

  const baseTriggerTooltip = selected
    ? triggerVendor && triggerVendor !== triggerLabel
      ? `${triggerLabel} · ${triggerVendor}`
      : triggerLabel
    : resolvedAutoName
      ? [triggerLabel, resolvedAutoName, resolvedAutoVendor].filter(Boolean).join(" · ")
      : triggerLabel;

  const routedFromRef =
    !isControlled && activeSessionRoutedFromModel?.id
      ? activeSessionRoutedFromModel.provider
        ? `${activeSessionRoutedFromModel.provider}/${activeSessionRoutedFromModel.id}`
        : activeSessionRoutedFromModel.id
      : undefined;
  const routedFromEntry = routedFromRef ? entryByRef.get(routedFromRef) : undefined;
  const routedFromDisplayLabel = routedFromEntry
    ? getModelDisplayName(routedFromEntry)
    : routedFromRef;

  const servedModelHint = servedTriggerDisplay
    ? t("models.routedViaTooltip", { via: configuredTriggerLabel })
    : routedFromDisplayLabel
      ? t("models.routedViaTooltip", { via: routedFromDisplayLabel })
      : !isControlled &&
          effectiveServedModel?.id &&
          selected?.id &&
          effectiveServedModel.id !== selected.id &&
          (!effectiveServedModel.via || effectiveServedModel.via === selected.id)
        ? t("models.servedModelTooltip", { model: effectiveServedModel.id })
        : null;

  const triggerTooltipParts = [
    baseTriggerTooltip,
    servedModelHint,
    !isControlled &&
    activeSessionLeadRouting?.mode === "preflight" &&
    activeSessionLeadRouting.reason
      ? t("models.leadRoutingTooltip", {
          reason: activeSessionLeadRouting.reason,
        })
      : null,
  ].filter(Boolean);

  const triggerTooltip = triggerTooltipParts.join(" · ");
  const triggerIdentityRef = triggerEntry
    ? undefined
    : triggerModelId
      ? triggerProviderId && !triggerModelId.startsWith(`${triggerProviderId}/`)
        ? `${triggerProviderId}/${triggerModelId}`
        : triggerModelId
      : undefined;
  const leadRoutingReason =
    !isControlled && activeSessionLeadRouting?.mode === "preflight"
      ? activeSessionLeadRouting.reason
      : undefined;
  const effectiveIdentityVia = servedTriggerDisplay
    ? configuredTriggerLabel
    : routedFromRef;
  const triggerTooltipContent = selected ? (
    <ConnectedModelIdentityCard
      entry={triggerEntry}
      model={triggerIdentityRef}
      name={triggerLabel}
      brand={triggerModelBrand}
      {...(servedTriggerDisplay ? { title: t("models.identity.lastServed") } : {})}
      {...(effectiveIdentityVia ? { via: effectiveIdentityVia } : {})}
      footer={
        servedModelHint && !effectiveIdentityVia ? (
          <div className="border-t border-[var(--border)] pt-1.5 text-[11px] text-[var(--fg-muted)]">
            {servedModelHint}
          </div>
        ) : leadRoutingReason ? (
          <div className="border-t border-[var(--border)] pt-1.5 text-[11px] text-[var(--fg-muted)]">
            {t("models.leadRoutingTooltip", { reason: leadRoutingReason })}
          </div>
        ) : undefined
      }
    />
  ) : null;

  const triggerLabelNode = (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1 font-medium",
        triggerVariant === "select" && "flex-1",
        triggerVariant === "select"
          ? !hasSelection
            ? "text-[var(--fg-muted)]"
            : "text-[var(--fg)]"
          : "text-[var(--fg-muted)] group-hover/trigger:text-[var(--fg)] group-data-[state=open]/trigger:text-[var(--fg)]",
      )}
    >
      <span className="min-w-0 truncate">{triggerLabel}</span>
    </span>
  );

  const hasTriggerTooltip =
    Boolean(triggerTooltipContent) || Boolean(resolvedAutoName) || triggerTooltipParts.length > 1;
  const triggerLabelContent =
    !open && hasTriggerTooltip ? (
      <Tooltip
        delayDuration={700}
        rich={Boolean(triggerTooltipContent) || triggerTooltipParts.length > 1}
        contentClassName={
          triggerTooltipContent || triggerTooltipParts.length > 1
            ? "max-w-[calc(100vw-24px)] px-2.5 py-2"
            : undefined
        }
        content={
          triggerTooltipContent ? (
            triggerTooltipContent
          ) : triggerTooltipParts.length > 1 ? (
            <div className="space-y-1">
              {triggerTooltipParts.map((part, idx) => (
                <div
                  key={part}
                  className={cn(
                    "break-all text-[11.5px] leading-4",
                    idx === 0
                      ? "font-medium text-[var(--fg)]"
                      : "border-t border-[var(--border)] pt-1 text-[11px] text-[var(--fg-muted)]",
                  )}
                >
                  {part}
                </div>
              ))}
            </div>
          ) : (
            triggerTooltip
          )
        }
        side="top"
      >
        {triggerLabelNode}
      </Tooltip>
    ) : (
      triggerLabelNode
    );

  const triggerButton = (
    <button
      type="button"
      disabled={effectiveDisabled}
      aria-label={
        disabledByRunningTurn
          ? t("modelPicker.switchDisabledWhileRunning")
          : undefined
      }
      className={cn(
        // `touch-target` only widens the hit area under `(pointer: coarse)`; visual size is unchanged.
        "touch-target group/trigger inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-left transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:pointer-events-none disabled:opacity-45",
        triggerVariant === "select"
          ? cn(
              "border border-[var(--border)] bg-[var(--surface-raised)] text-[var(--fg)] shadow-[var(--shadow-control)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)] data-[state=open]:border-[var(--border-strong)]",
              size === "sm"
                ? "h-7 rounded-[6.5px] px-2 text-[12px]"
                : "h-[30px] rounded-[7.5px] px-2.5 text-[12.5px]",
              fullWidth ? "w-full min-w-0" : "min-w-[184px] max-w-[252px]",
            )
          : compact
            ? "h-5 max-w-[220px] rounded-md border-0 bg-transparent px-1.5 text-[11px] text-[var(--fg-subtle)] hover:bg-[var(--hover)] hover:text-[var(--fg)] data-[state=open]:bg-[var(--hover)] data-[state=open]:text-[var(--fg)]"
            : "h-7 max-w-[280px] rounded-full border-0 bg-transparent px-2.5 text-[12px] text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)] data-[state=open]:bg-[var(--hover)] data-[state=open]:text-[var(--fg)]",
      )}
    >
      {selected ? (
        isUnresolvedGenericRoutingGroup ? (
          <Layers
            className={cn(
              "shrink-0 text-[var(--fg-muted)]",
              compact ? "size-3.5" : "size-[15px]",
            )}
            strokeWidth={1.5}
          />
        ) : (
          <ModelAvatar
            modelId={triggerModelId}
            modelName={triggerEntry?.name}
            displayName={triggerDisplayName}
            owner={triggerOwner}
            ownerIcon={triggerOwnerIcon}
            providerId={triggerProvider?.id ?? triggerProviderId}
            providerLabel={triggerProvider?.label ?? triggerEntry?.providerLabel}
            providerApi={triggerProvider?.api ?? triggerEntry?.api}
            providerBaseUrl={triggerProvider?.baseUrl}
            upstream={triggerUpstream}
            colorKey={triggerUpstream}
            size={compact ? 14 : 15}
          />
        )
      ) : (
        <Layers className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
      )}
      {triggerLabelContent}
      {activeReasoningLevel &&
        (selectedReasoningLevels.length >= 2 || effortValue !== undefined) &&
        !hideTriggerEffort && (
          <span className="shrink-0 font-normal text-[var(--fg-subtle)]">
            {getLocalizedReasoningLabel(activeReasoningLevel, t, true)}
          </span>
        )}
      <ChevronDown
        className="size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] group-data-[state=open]/trigger:rotate-180"
        strokeWidth={1.5}
      />
    </button>
  );

  const trigger = disabledByRunningTurn ? (
    <Tooltip content={t("modelPicker.switchDisabledWhileRunning")} side="top">
      <span className="inline-flex min-w-0">{triggerButton}</span>
    </Tooltip>
  ) : (
    triggerButton
  );

  const emptyState = (
    <div className="flex flex-col items-center gap-2.5 px-4 py-6 text-center">
      <div className="flex size-8 items-center justify-center rounded-[8px] bg-[var(--surface)] text-[var(--fg-subtle)]">
        <Layers className="size-4" strokeWidth={1.5} />
      </div>
      <div className="text-[12px] text-[var(--fg-muted)]">{t("modelPicker.noModelsYet")}</div>
      <Button
        variant="primary"
        size="sm"
        onClick={handleOpenAddDialog}
        className="gap-1.5 [&_svg]:size-3.5"
      >
        <Plus className="size-3.5" strokeWidth={1.75} />
        {t("models.addModel")}
      </Button>
    </div>
  );

  const hasAnyThinkingModel = useMemo(
    () => items.some((i) => i.reasoningLevels.length >= 2),
    [items],
  );

  const footer = (
    <div className="flex items-center justify-between gap-2">
      <button
        type="button"
        onClick={handleOpenAddDialog}
        className="ui-row inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[12px] text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
      >
        <Plus className="size-3.5" strokeWidth={1.5} />
        {t("modelPicker.addModel")}
      </button>
      {hasAnyThinkingModel && (
        <span className="hidden items-center gap-1.5 text-[11px] text-[var(--fg-subtle)] sm:inline-flex">
          <Kbd>Tab</Kbd>
          <span>{t("thinkingEffort.tabCycleHint")}</span>
        </span>
      )}
      <button
        type="button"
        onClick={handleOpenManage}
        className="ui-row inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[12px] text-[var(--fg-muted)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
      >
        <Settings2 className="size-3.5" strokeWidth={1.5} />
        {t("modelPicker.manageShort")}
      </button>
    </div>
  );

  const emptyOption = {
    title: autoLabel,
    sub:
      autoSubtitle?.trim() ||
      (resolvedAutoName
        ? [
            t("modelPicker.autoSubtitle"),
            resolvedAutoName,
            resolvedAutoVendor,
          ]
            .filter(Boolean)
            .join(" · ")
        : t("modelPicker.autoSubtitle")),
    avatar: (
      <span
        aria-hidden="true"
        className="inline-grid size-6 shrink-0 place-items-center rounded-[7px] bg-[var(--surface)] text-[var(--fg-muted)]"
      >
        <Layers className="size-3.5" strokeWidth={1.5} />
      </span>
    ),
  };

  return (
    <>
      <RailPicker
        open={open}
        onOpenChange={setOpen}
        value={selectedValue}
        onChange={handleSelectValue}
        items={items}
        sections={sections}
        rails={rails}
        trigger={trigger}
        side={side}
        align={align}
        width={popoverWidth}
        placeholder={t("modelPicker.searchRailPlaceholder")}
        starsKey={MODEL_PICKER_STARS_KEY}
        emptyOption={showAutoOption ? emptyOption : undefined}
        emptyState={emptyState}
        footer={footer}
        {...(triggerTooltipContent
          ? {
              sheetFooter: <div className="px-3 py-2.5">{triggerTooltipContent}</div>,
            }
          : {})}
        sheetLabel={t("models.modelRolesModelPlaceholder")}
        healthNow={Math.max(healthNow, Date.now())}
        reasoningLevelByRef={effectiveReasoningMap}
        onReasoningLevelChange={(refKey, level) => {
          if (isControlled && effortValue !== undefined) {
            handleSelectValue(refKey, level);
            return;
          }
          setReasoningLevel(refKey, level);
        }}
        onChangeWithReasoning={(nextValue, level) => {
          if (!isControlled || effortValue === undefined) {
            setReasoningLevel(nextValue, level);
          }
          handleSelectValue(nextValue, level);
        }}
        onCloseAutoFocus={(e) => {
          if (suppressComposerFocusRef.current) {
            suppressComposerFocusRef.current = false;
            return;
          }
          if (!isControlled) {
            e.preventDefault();
            requestComposerFocus();
          }
        }}
      />

      {addDialogOpen && (
        <Suspense fallback={null}>
          <AddProviderDialog
            open={addDialogOpen}
            onClose={() => setAddDialogOpen(false)}
            onSuccess={handleAddSuccess}
          />
        </Suspense>
      )}
    </>
  );
});
