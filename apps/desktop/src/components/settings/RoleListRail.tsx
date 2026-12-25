import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Eye,
  Plus,
  Search,
  ShieldAlert,
  X,
} from "lucide-react";
import { useMemo, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { getLocalizedRoleLabel } from "../../lib/role-display.ts";
import { useSessionStore } from "../../store/session-store.ts";
import {
  getLocalizedReasoningLabel,
  getModelDisplayName,
  getModelVendorLabel,
  resolveModelRefIdentity,
} from "../models/model-display.ts";
import { ModelIcon } from "../models/ModelIcon.tsx";
import { ModelVendorBadge } from "../models/ModelVendorBadge.tsx";
import {
  resolveModelBrandIcon,
  type ModelBrandIconLookup,
} from "../models/ProviderIcon.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { splitModelAndEffort } from "./config-layer-utils.ts";
import {
  extractPrimaryModelSpec,
  isBuiltinBackedRole,
  isProjectOwnedRoleSource,
  resolveRoleVisualMeta,
  type TeamRoleItemView,
} from "./role-types.ts";

export interface RoleListRailProps {
  readonly mode: "global" | "project";
  readonly roles: readonly TeamRoleItemView[];
  readonly selectedRoleName: string | null;
  readonly creatingNew: boolean;
  readonly query: string;
  readonly disabled?: boolean;
  readonly onQueryChange: (next: string) => void;
  readonly onSelectRole: (roleName: string) => void;
  readonly onToggleEnabled: (roleName: string, enabled: boolean) => void;
  readonly onReorder: (order: readonly string[]) => void;
}

export function RoleListRail({
  mode,
  roles,
  selectedRoleName,
  creatingNew,
  query,
  disabled = false,
  onQueryChange,
  onSelectRole,
  onToggleEnabled,
  onReorder,
}: RoleListRailProps) {
  const { t } = useTranslation();
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const providers = useSessionStore((s) => s.providers);
  const [disabledExpanded, setDisabledExpanded] = useState(false);

  const isProject = mode === "project";
  const q = query.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!q) return roles;
    return roles.filter((r) =>
      [
        r.name,
        getLocalizedRoleLabel(r, t),
        r.description,
        r.resolvedModelLabel ?? "",
        r.resolvedModelRef ?? "",
      ]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [roles, q, t]);

  const { primaryGroup, secondaryGroup, inactiveGroup } = useMemo(() => {
    const active = filtered.filter((r) => !r.disabled && !r.forbiddenByGuard);
    const inactive = filtered.filter((r) => r.disabled || r.forbiddenByGuard);

    if (isProject) {
      return {
        primaryGroup: active.filter((r) => isProjectOwnedRoleSource(r.source)),
        secondaryGroup: active.filter(
          (r) => !isProjectOwnedRoleSource(r.source),
        ),
        inactiveGroup: inactive,
      };
    }

    return {
      primaryGroup: active.filter((r) => !isBuiltinBackedRole(r)),
      secondaryGroup: active.filter((r) => isBuiltinBackedRole(r)),
      inactiveGroup: inactive,
    };
  }, [filtered, isProject]);

  const selectedIsInactive = useMemo(
    () =>
      Boolean(
        selectedRoleName &&
          inactiveGroup.some((r) => r.name === selectedRoleName),
      ),
    [selectedRoleName, inactiveGroup],
  );

  const showInactiveOpen =
    disabledExpanded || Boolean(q) || selectedIsInactive;

  const navigableNames = useMemo(() => {
    const base = [
      ...primaryGroup.map((r) => r.name),
      ...secondaryGroup.map((r) => r.name),
      ...(showInactiveOpen ? inactiveGroup.map((r) => r.name) : []),
    ];
    return base;
  }, [primaryGroup, secondaryGroup, inactiveGroup, showInactiveOpen]);

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (navigableNames.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const idx = selectedRoleName
        ? navigableNames.indexOf(selectedRoleName)
        : -1;
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const nextIdx =
        idx === -1
          ? 0
          : (idx + delta + navigableNames.length) % navigableNames.length;
      const nextName = navigableNames[nextIdx];
      if (nextName) {
        onSelectRole(nextName);
      }
    }
  };

  const buildRoleSubtitle = (
    role: TeamRoleItemView,
  ): {
    readonly text: string;
    readonly vendor?: string;
    readonly owner?: string;
    readonly ownerIcon?: string;
    readonly providerId?: string;
    readonly providerLabel?: string;
    readonly providerApi?: string;
    readonly effort?: string;
    readonly modelLookup: ModelBrandIconLookup | null;
  } => {
    const rawSpec = extractPrimaryModelSpec(role.modelSpec);
    const parsed = splitModelAndEffort(rawSpec.startsWith("@") ? "" : rawSpec);
    const effort = role.thinkingLevel ?? parsed.effort;
    const effortText = effort
      ? getLocalizedReasoningLabel(effort, t, true)
      : null;

    const matchedEntry = role.resolvedModel
      ? modelEntries.find(
          (m) =>
            m.id === role.resolvedModel?.id &&
            (!role.resolvedModel?.provider ||
              m.provider === role.resolvedModel.provider),
        )
      : undefined;

    let modelText: string;
    let modelLookup: ModelBrandIconLookup | null = null;
    if (matchedEntry) {
      modelText = getModelDisplayName(matchedEntry);
      modelLookup = {
        modelId: matchedEntry.id,
        modelName: matchedEntry.name,
        displayName: modelText,
        providerId: matchedEntry.provider,
        providerLabel: matchedEntry.providerLabel,
        providerApi: matchedEntry.api,
      };
    } else if (role.resolvedModelLabel) {
      modelText = role.resolvedModelLabel;
      modelLookup = {
        model: role.resolvedModelRef,
        modelId: role.resolvedModel?.id,
        displayName: role.resolvedModelLabel,
        providerId: role.resolvedModel?.provider,
      };
    } else if (role.resolvedModelRef) {
      const slash = role.resolvedModelRef.indexOf("/");
      modelText =
        slash > 0
          ? role.resolvedModelRef.slice(slash + 1)
          : role.resolvedModelRef;
      modelLookup = {
        model: role.resolvedModelRef,
        modelId: role.resolvedModel?.id,
        providerId: role.resolvedModel?.provider,
      };
    } else if (rawSpec) {
      modelText = rawSpec;
      if (!rawSpec.startsWith("@")) {
        modelLookup = { model: parsed.modelRef || rawSpec };
      }
    } else {
      modelText = t("settings.rolesView.bindingInherit");
    }

    const fallbackIdentity = matchedEntry
      ? undefined
      : resolveModelRefIdentity(
          role.resolvedModelRef ||
            (rawSpec && !rawSpec.startsWith("@") ? parsed.modelRef || rawSpec : undefined),
          modelEntries,
          providers,
        );
    const vendor = matchedEntry
      ? getModelVendorLabel(matchedEntry, { providerLabel: matchedEntry.providerLabel })
      : fallbackIdentity?.vendor;
    const owner = matchedEntry?.owner ?? fallbackIdentity?.owner;
    const ownerIcon = matchedEntry?.ownerIcon ?? fallbackIdentity?.ownerIcon;

    return {
      text: modelText,
      ...(vendor ? { vendor } : {}),
      ...(owner ? { owner } : {}),
      ...(ownerIcon ? { ownerIcon } : {}),
      providerId: matchedEntry?.provider ?? role.resolvedModel?.provider,
      providerLabel: matchedEntry?.providerLabel,
      providerApi: matchedEntry?.api,
      ...(effortText ? { effort: effortText } : {}),
      modelLookup,
    };
  };

  const canReorder = !q && !disabled;
  const moveWithin = (
    role: TeamRoleItemView,
    group: readonly TeamRoleItemView[],
    idx: number,
    delta: -1 | 1,
  ) => {
    const neighbour = group[idx + delta];
    if (!neighbour) return;
    const order = roles.map((r) => r.name);
    const a = order.indexOf(role.name);
    const b = order.indexOf(neighbour.name);
    if (a < 0 || b < 0) return;
    order[a] = neighbour.name;
    order[b] = role.name;
    onReorder(order);
  };

  const renderRow = (
    role: TeamRoleItemView,
    group?: readonly TeamRoleItemView[],
    idx = 0,
  ) => {
    const isSelected = !creatingNew && selectedRoleName === role.name;
    const visual = resolveRoleVisualMeta(role.name);
    const Icon = visual.icon;
    const isMuted = role.disabled || Boolean(role.forbiddenByGuard);
    const rawSpec = extractPrimaryModelSpec(role.modelSpec);
    const hasMissingModel =
      Boolean(rawSpec) && !role.resolvedModel && !role.disabled;

    const isCustomizedBuiltin =
      !isProject &&
      role.source === "user-mira" &&
      role.lowerSource === "builtin";
    const isProjectOverride =
      isProject && isProjectOwnedRoleSource(role.source);
    const displayLabel = getLocalizedRoleLabel(role, t);
    const hasLocalizedLabel = displayLabel !== role.name;

    return (
      <div
        key={role.id}
        className={cn(
          "group relative flex items-center gap-1 rounded-[8px] pr-2 transition-colors duration-[120ms]",
          isSelected
            ? "bg-[var(--selected)]"
            : "hover:bg-[var(--hover)]",
          isMuted && !isSelected && "opacity-60 hover:opacity-95",
        )}
      >
        <button
          type="button"
          aria-current={isSelected ? "true" : undefined}
          onClick={() => onSelectRole(role.name)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 py-2 pr-1 pl-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
        >
          <span
            aria-hidden="true"
            style={{
              color: isMuted ? "var(--fg-subtle)" : visual.toneVar,
              backgroundColor: isMuted
                ? "var(--surface)"
                : `color-mix(in srgb, ${visual.toneVar} 9%, transparent)`,
              borderColor: isMuted
                ? "var(--border)"
                : `color-mix(in srgb, ${visual.toneVar} 16%, transparent)`,
            }}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-[7px] border"
          >
            <Icon className="size-3.5" strokeWidth={1.5} />
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  "truncate text-[12.5px] font-medium leading-[18px] tracking-[-0.008em] text-[var(--fg)]",
                  !hasLocalizedLabel && "font-mono",
                )}
              >
                {displayLabel}
              </span>
              {hasLocalizedLabel && (
                <span className="shrink-0 truncate font-mono text-[11px] text-[var(--fg-subtle)]">
                  {role.name}
                </span>
              )}
              {(isCustomizedBuiltin || isProjectOverride) && (
                <Tooltip
                  content={
                    isProjectOverride
                      ? t("projectSettings.overrideBadge")
                      : t("settings.rolesView.builtinCustomizedBadge")
                  }
                >
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-[var(--brand)]"
                  />
                </Tooltip>
              )}
              {role.readOnly && (
                <Tooltip content={t("settings.teamView.readOnlyBadge")}>
                  <span className="inline-flex shrink-0 items-center text-[var(--fg-subtle)]">
                    <Eye className="size-3" strokeWidth={1.5} />
                  </span>
                </Tooltip>
              )}
              {role.forbiddenByGuard && (
                <Tooltip content={t("settings.rolesView.forbiddenByGuardBadge")}>
                  <span className="inline-flex shrink-0 items-center text-[var(--warning)]">
                    <ShieldAlert className="size-3" strokeWidth={1.5} />
                  </span>
                </Tooltip>
              )}
              {(role.error || hasMissingModel) && (
                <Tooltip
                  content={role.error ?? t("models.tierMissing")}
                >
                  <span className="inline-flex shrink-0 items-center text-[var(--warning)]">
                    <AlertCircle className="size-3" strokeWidth={1.5} />
                  </span>
                </Tooltip>
              )}
            </div>

            {(() => {
              const subtitle = buildRoleSubtitle(role);
              const modelBrand = subtitle.modelLookup
                ? resolveModelBrandIcon(subtitle.modelLookup)
                : null;
              return (
                <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-4 text-[var(--fg-subtle)]">
                  {subtitle.modelLookup && (
                    <ModelIcon brand={modelBrand} size={11} />
                  )}
                  <span className="min-w-0 truncate">{subtitle.text}</span>
                  {subtitle.vendor && (
                    <ModelVendorBadge
                      vendor={subtitle.vendor}
                      owner={subtitle.owner}
                      ownerIcon={subtitle.ownerIcon}
                      providerId={subtitle.providerId}
                      providerLabel={subtitle.providerLabel}
                      providerApi={subtitle.providerApi}
                      modelBrand={modelBrand}
                      size={11}
                    />
                  )}
                  {subtitle.effort && (
                    <span className="shrink-0">· {subtitle.effort}</span>
                  )}
                </div>
              );
            })()}
          </div>
        </button>

        {group && canReorder && group.length > 1 && (
          <span className="flex shrink-0 items-center">
            <IconButton
              small
              label={t("settings.rolesView.moveUp")}
              disabled={idx === 0}
              onClick={() => moveWithin(role, group, idx, -1)}
            >
              <ArrowUp className="size-3.5" strokeWidth={1.5} />
            </IconButton>
            <IconButton
              small
              label={t("settings.rolesView.moveDown")}
              disabled={idx === group.length - 1}
              onClick={() => moveWithin(role, group, idx, 1)}
            >
              <ArrowDown className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          </span>
        )}
        <Switch
          size="sm"
          aria-label={displayLabel}
          checked={!role.disabled}
          disabled={disabled || Boolean(role.error)}
          onCheckedChange={(checked) => onToggleEnabled(role.name, checked)}
        />
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {/* Compact Search */}
      <div className="ui-search-box flex h-[30px] shrink-0 items-center gap-2 rounded-[7.5px] pr-1 pl-2.5">
        <Search
          className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
          strokeWidth={1.5}
        />
        <input
          type="text"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder={t("settings.rolesView.searchPlaceholder")}
          aria-label={t("settings.rolesView.searchPlaceholder")}
          className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
        />
        {query && (
          <IconButton
            small
            label={t("models.clearSearch")}
            onClick={() => onQueryChange("")}
          >
            <X className="size-3" strokeWidth={1.5} />
          </IconButton>
        )}
      </div>

      {/* Grouped Scrollable Role List */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5">
        {creatingNew && (
          <div className="flex items-center gap-2.5 rounded-[8px] bg-[var(--selected)] px-2 py-2">
            <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-[7px] border border-[color-mix(in_srgb,var(--brand)_24%,transparent)] bg-[var(--brand-soft)] text-[var(--brand)]">
              <Plus className="size-3.5" strokeWidth={1.75} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                {isProject
                  ? t("projectSettings.roles.createRole")
                  : t("settings.rolesView.createRole")}
              </div>
              <div className="truncate text-[11px] text-[var(--fg-subtle)]">
                {t("settings.rolesView.draftRoleSubtitle")}
              </div>
            </div>
          </div>
        )}

        {filtered.length === 0 && !creatingNew ? (
          <div className="px-2 py-8 text-center text-[12px] text-[var(--fg-subtle)]">
            {t("settings.teamView.rolesEmpty")}
          </div>
        ) : (
          <>
            {primaryGroup.length > 0 && (
              <section className="space-y-0.5">
                <div className="flex items-center justify-between px-2 py-1 text-[11px] font-medium text-[var(--fg-subtle)]">
                  <span>
                    {isProject
                      ? t("projectSettings.roles.filterProject")
                      : t("settings.rolesView.filterCustom")}
                  </span>
                  <span className="tabular-nums">{primaryGroup.length}</span>
                </div>
                {primaryGroup.map((r, i) => renderRow(r, primaryGroup, i))}
              </section>
            )}

            {secondaryGroup.length > 0 && (
              <section className="space-y-0.5">
                <div className="flex items-center justify-between px-2 py-1 text-[11px] font-medium text-[var(--fg-subtle)]">
                  <span>
                    {isProject
                      ? t("projectSettings.roles.filterInherited")
                      : t("settings.rolesView.filterBuiltin")}
                  </span>
                  <span className="tabular-nums">{secondaryGroup.length}</span>
                </div>
                {secondaryGroup.map((r, i) => renderRow(r, secondaryGroup, i))}
              </section>
            )}

            {inactiveGroup.length > 0 && (
              <section className="space-y-0.5 pt-1">
                <button
                  type="button"
                  onClick={() => setDisabledExpanded((v) => !v)}
                  className="flex w-full cursor-pointer items-center justify-between rounded-[6px] px-2 py-1 text-[11px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]"
                >
                  <span className="inline-flex items-center gap-1">
                    <ChevronRight
                      className={cn(
                        "size-3 transition-transform duration-[160ms]",
                        showInactiveOpen && "rotate-90",
                      )}
                      strokeWidth={1.5}
                    />
                    <span>{t("settings.rolesView.disabledGroup")}</span>
                  </span>
                  <span className="tabular-nums">{inactiveGroup.length}</span>
                </button>
                <div
                  className="ui-disclosure"
                  data-open={showInactiveOpen ? "true" : "false"}
                  inert={!showInactiveOpen || undefined}
                >
                  <div className="ui-disclosure-inner">
                    <div className="space-y-0.5 pt-0.5">
                      {inactiveGroup.map((r) => renderRow(r))}
                    </div>
                  </div>
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
