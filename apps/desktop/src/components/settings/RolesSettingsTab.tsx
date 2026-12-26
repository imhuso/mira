import { formatUserError } from "../../lib/humanize-error.ts";
import { Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  fetchCapabilitySummary,
  type SkillItem,
} from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { getLocalizedRoleLabel } from "../../lib/role-display.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useToastStore } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import type { WritableScope } from "./config-layer-utils.ts";
import {
  RoleDetailEditor,
  type SaveRolePayload,
} from "./RoleDetailEditor.tsx";
import { RoleListRail } from "./RoleListRail.tsx";
import type { TeamRoleItemView } from "./role-types.ts";
import type { ModelRoleRow } from "../DefaultModelsSettingsTab.tsx";


export interface RolesSettingsTabProps {
  readonly mode?: "global" | "project";
  readonly projectPath?: string;
}

export function RolesSettingsTab({
  mode = "global",
  projectPath,
}: RolesSettingsTabProps = {}) {
  const { t } = useTranslation();
  // Compact: master/detail stacks — a height-capped role list above the editor, one scroll.
  const compact = useLayoutMode() === "compact";
  const connectionState = useSessionStore((s) => s.connectionState);
  const refreshModels = useSessionStore((s) => s.refreshModels);
  const pushToast = useToastStore((s) => s.push);

  const isProject = mode === "project" && Boolean(projectPath?.trim());
  const writeScope: WritableScope = isProject ? "local" : "global";
  const queryCwd = isProject ? projectPath : undefined;

  const [query, setQuery] = useState("");
  const [roles, setRoles] = useState<readonly TeamRoleItemView[]>([]);
  const [availableSkills, setAvailableSkills] = useState<readonly SkillItem[]>(
    [],
  );
  const [selectedRoleName, setSelectedRoleName] = useState<string | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const [modelRoles, setModelRoles] = useState<readonly ModelRoleRow[]>([]);

  const reload = useCallback(async () => {
    if (connectionState !== "connected") return;
    try {
      const [rolesRes, capsRes, modelRolesRes] = await Promise.all([
        getCoreClient().query<{ cwd?: string }, readonly TeamRoleItemView[]>({
          name: "team.roles",
          params: queryCwd ? { cwd: queryCwd } : {},
        }),
        fetchCapabilitySummary(queryCwd).catch(() => null),
        getCoreClient()
          .query<{ cwd?: string }, { roles?: readonly ModelRoleRow[] }>({
            name: "model.role.list",
            params: queryCwd ? { cwd: queryCwd } : {},
          })
          .catch(() => null),
      ]);
      if (Array.isArray(rolesRes)) {
        setRoles(rolesRes);
      }
      if (capsRes?.skills) {
        setAvailableSkills(capsRes.skills);
      }
      if (Array.isArray(modelRolesRes?.roles)) {
        setModelRoles(modelRolesRes.roles);
      }
    } catch {
      // Ignore transient query errors
    }
  }, [connectionState, queryCwd]);

  useEffect(() => {
    void refreshModels().catch(() => {});
    void reload();
  }, [refreshModels, reload]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated" || ev.topic === "model.updated") {
        void reload();
      }
    });
    return () => unsub();
  }, [connectionState, reload]);

  // Server order is the display order; only push disabled roles down (stable).
  const sortedRoles = useMemo(
    () =>
      [...roles].sort((a, b) =>
        a.disabled === b.disabled ? 0 : a.disabled ? 1 : -1,
      ),
    [roles],
  );

  const handleFallbacksChange = async (
    modelRoleKey: string,
    next: readonly string[],
  ) => {
    const row = modelRoles.find((r) => r.name === modelRoleKey);
    if (!row) return;
    try {
      await getCoreClient().dispatch({
        name: "model.role.set",
        payload: { name: modelRoleKey, model: row.model, fallbacks: next, ...scopePayload },
      });
    } catch (err) {
      pushToast({ tone: "error", message: formatUserError(err, t) });
    }
    await reload();
  };

  const handleReorder = async (order: readonly string[]) => {
    const previous = roles;
    const rank = new Map(order.map((n, i) => [n, i]));
    setRoles(
      [...roles].sort((a, b) => (rank.get(a.name) ?? 0) - (rank.get(b.name) ?? 0)),
    );
    try {
      await getCoreClient().dispatch({
        name: "team.role.reorder",
        payload: { order, ...scopePayload },
      });
    } catch (err) {
      setRoles(previous);
      pushToast({ tone: "error", message: formatUserError(err, t) });
    }
    await reload();
  };

  // Keep a valid selected role in Master-Detail view whenever not creating a new role
  useEffect(() => {
    if (creatingNew || sortedRoles.length === 0) return;
    if (
      !selectedRoleName ||
      !sortedRoles.some((r) => r.name === selectedRoleName)
    ) {
      const preferred =
        sortedRoles.find((r) => !r.disabled && !r.forbiddenByGuard) ??
        sortedRoles[0];
      if (preferred) {
        setSelectedRoleName(preferred.name);
      }
    }
  }, [creatingNew, sortedRoles, selectedRoleName]);

  const scopePayload = useMemo(
    () => ({
      scope: writeScope,
      ...(isProject && queryCwd ? { cwd: queryCwd } : {}),
    }),
    [writeScope, isProject, queryCwd],
  );

  const handleToggleRoleEnabled = async (roleName: string, enabled: boolean) => {
    await getCoreClient().dispatch({
      name: "team.role.setEnabled",
      payload: {
        name: roleName,
        enabled,
        ...scopePayload,
      },
    });
    await reload();
  };

  const handleSaveRole = async (
    payload: SaveRolePayload,
    options?: { readonly silent?: boolean },
  ) => {
    setSaving(true);
    try {
      await getCoreClient().dispatch({
        name: "team.role.save",
        payload: {
          ...payload,
          ...scopePayload,
        },
      });
      await reload();
      setCreatingNew(false);
      setSelectedRoleName(payload.name);
      if (!options?.silent) {
        const savedRole = roles.find((r) => r.name === payload.name);
        const savedLabel =
          typeof payload.label === "string"
            ? payload.label
            : payload.label && typeof payload.label === "object"
              ? getLocalizedRoleLabel(
                  { name: payload.name, labels: payload.label },
                  t,
                )
              : getLocalizedRoleLabel(savedRole ?? payload.name, t);
        pushToast({
          tone: "success",
          message: t("settings.rolesView.savedToast", {
            name: savedLabel,
          }),
        });
      }
    } catch (err) {
      pushToast({
        tone: "error",
        message: formatUserError(err, t),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteOrResetRole = async (roleName: string) => {
    setSaving(true);
    try {
      const targetRole = roles.find((r) => r.name === roleName);
      const targetScope: WritableScope =
        isProject && targetRole?.source === "project-mira"
          ? "project"
          : writeScope;
      const res = (await getCoreClient().dispatch({
        name: "team.role.delete",
        payload: {
          name: roleName,
          scope: targetScope,
          ...(isProject && queryCwd ? { cwd: queryCwd } : {}),
        },
      })) as { fallbackRole?: TeamRoleItemView };
      await reload();
      if (!res?.fallbackRole) {
        setSelectedRoleName(null);
      }
      const displayRoleName = getLocalizedRoleLabel(targetRole ?? roleName, t);
      pushToast({
        tone: "success",
        message: res?.fallbackRole
          ? t("settings.rolesView.restoredToast", { name: displayRoleName })
          : t("settings.rolesView.deletedToast", { name: displayRoleName }),
      });
    } catch (err) {
      pushToast({
        tone: "error",
        message: formatUserError(err, t),
      });
    } finally {
      setSaving(false);
    }
  };

  const selectedRole = useMemo(
    () =>
      selectedRoleName
        ? (sortedRoles.find((r) => r.name === selectedRoleName) ?? null)
        : null,
    [sortedRoles, selectedRoleName],
  );

  const enabledCount = useMemo(
    () => sortedRoles.filter((r) => !r.disabled && !r.forbiddenByGuard).length,
    [sortedRoles],
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {/* Compact Header Bar + Single Contextual Action */}
      <div className="flex h-[36px] shrink-0 items-center justify-between gap-4 border-b border-[var(--border)]">
        <div className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
          <span>{t("settings.rolesView.subTabAgents")}</span>
          <span className="text-[11px] font-normal tabular-nums text-[var(--fg-subtle)]">
            {enabledCount}/{sortedRoles.length}
          </span>
        </div>

        <div className="flex items-center gap-2 pb-1">
          <Button
            variant="secondary"
            size="sm"
            disabled={connectionState !== "connected" || creatingNew}
            onClick={() => setCreatingNew(true)}
          >
            <Plus className="size-3.5" strokeWidth={1.5} />
            <span>
              {isProject
                ? t("projectSettings.roles.createRole")
                : t("settings.rolesView.createRole")}
            </span>
          </Button>
        </div>
      </div>

      {/* Master-Detail Role Workbench */}
      <section
        className={cn(
          "min-h-0 flex-1 pt-3",
          compact
            ? "flex flex-col gap-3 overflow-y-auto overscroll-contain"
            : "grid overflow-hidden",
          !compact &&
            (isProject ? "grid-cols-[238px_1fr]" : "grid-cols-[264px_1fr]"),
        )}
      >
        <div
          className={cn(
            "flex min-h-0 flex-col border-[var(--border)]",
            compact ? "max-h-[40dvh] shrink-0 border-b pb-3" : "border-r pr-3.5",
          )}
        >
          <RoleListRail
            mode={isProject ? "project" : "global"}
            roles={sortedRoles}
            selectedRoleName={selectedRole?.name ?? null}
            creatingNew={creatingNew}
            query={query}
            disabled={connectionState !== "connected"}
            onQueryChange={setQuery}
            onSelectRole={(roleName) => {
              setCreatingNew(false);
              setSelectedRoleName(roleName);
            }}
            onToggleEnabled={(roleName, enabled) =>
              void handleToggleRoleEnabled(roleName, enabled)
            }
            onReorder={(order) => void handleReorder(order)}
          />
        </div>

        <div
          className={cn(
            "flex min-w-0 flex-col",
            compact ? "shrink-0" : "min-h-0 overflow-y-auto pl-5 pr-1",
          )}
        >
          <RoleDetailEditor
            mode={isProject ? "project" : "global"}
            role={creatingNew ? null : selectedRole}
            allRoles={sortedRoles}
            availableSkills={availableSkills}
            isNew={creatingNew}
            saving={saving}
            onCancelNew={() => setCreatingNew(false)}
            onSave={handleSaveRole}
            onDeleteOrReset={handleDeleteOrResetRole}
            onToggleEnabled={
              !creatingNew && selectedRole
                ? (enabled) =>
                    handleToggleRoleEnabled(selectedRole.name, enabled)
                : undefined
            }
            modelRoles={modelRoles}
            onFallbacksChange={handleFallbacksChange}
          />
        </div>
      </section>
    </div>
  );
}
