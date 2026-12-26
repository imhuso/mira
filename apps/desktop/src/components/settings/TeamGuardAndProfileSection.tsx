import { formatUserError } from "../../lib/humanize-error.ts";
import {
  FileText,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { getLocalizedRoleLabel } from "../../lib/role-display.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useToastStore } from "../../store/toast-store.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  type ConfigLayer,
  layerBadgeClass,
  type WritableScope,
} from "./config-layer-utils.ts";

interface GuardExplainEntry {
  readonly key: string;
  readonly value: unknown;
  readonly source: ConfigLayer;
  readonly layers: readonly {
    readonly layer: ConfigLayer;
    readonly defined: boolean;
    readonly value?: unknown;
  }[];
}

interface TeamProfileResponse {
  readonly content: string;
  readonly source: "local" | "project" | "compat" | "global" | "none";
  readonly filePath: string;
  readonly hasLowerFallback: boolean;
}

export interface TeamGuardSectionProps {
  readonly mode: "global" | "project";
  readonly projectPath?: string;
}

export function TeamGuardSection({ mode, projectPath }: TeamGuardSectionProps) {
  const { t } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const isProject = mode === "project" && Boolean(projectPath?.trim());
  const writeScope: WritableScope = isProject ? "local" : "global";
  const queryCwd = isProject ? projectPath : undefined;

  const [entries, setEntries] = useState<Record<string, GuardExplainEntry>>({});
  const [newForbidRole, setNewForbidRole] = useState("");
  const [newPathPattern, setNewPathPattern] = useState("");
  const [newPathHint, setNewPathHint] = useState("");
  const [newCmdWord, setNewCmdWord] = useState("");
  const [newCmdHint, setNewCmdHint] = useState("");
  const [addingWritePath, setAddingWritePath] = useState(false);
  const [addingCmdRule, setAddingCmdRule] = useState(false);
  const [localHttpDraft, setLocalHttpDraft] = useState("");

  const loadGuard = useCallback(async () => {
    if (!connected) return;
    try {
      const res = await getCoreClient().query<
        { namespace: string; cwd?: string },
        { entries: readonly GuardExplainEntry[] }
      >({
        name: "config.section",
        params: {
          namespace: "team",
          ...(queryCwd ? { cwd: queryCwd } : {}),
        },
      });
      const map: Record<string, GuardExplainEntry> = {};
      for (const e of res.entries ?? []) {
        map[e.key] = e;
      }
      setEntries(map);
      const lh = map["team.guard.localHttp"]?.value;
      setLocalHttpDraft(typeof lh === "string" ? lh : "");
    } catch {
      // Ignore transient query errors
    }
  }, [connected, queryCwd]);

  useEffect(() => {
    void loadGuard();
  }, [loadGuard]);

  useEffect(() => {
    if (!connected) return;
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated") {
        void loadGuard();
      }
    });
    return () => unsub();
  }, [connected, loadGuard]);

  const setKey = async (key: string, value: unknown) => {
    await getCoreClient().dispatch({
      name: "config.set",
      payload: {
        key,
        value,
        scope: writeScope,
        ...(isProject && queryCwd ? { cwd: queryCwd } : {}),
      },
    });
    await loadGuard();
  };

  const unsetKey = async (key: string) => {
    await getCoreClient().dispatch({
      name: "config.unset",
      payload: {
        key,
        scope: writeScope,
        ...(isProject && queryCwd ? { cwd: queryCwd } : {}),
      },
    });
    await loadGuard();
  };

  const guardEnabledEntry = entries["team.guard.enabled"];
  const guardEnabled = guardEnabledEntry?.value !== false;
  const guardEnabledDefinedHere = Boolean(
    guardEnabledEntry?.layers.some(
      (l) => l.layer === writeScope && l.defined,
    ),
  );

  const forbidEntry = entries["team.guard.forbidRoles"];
  const forbidRoles: readonly string[] = Array.isArray(forbidEntry?.value)
    ? (forbidEntry.value as string[])
    : [];
  const forbidDefinedHere = Boolean(
    forbidEntry?.layers.some((l) => l.layer === writeScope && l.defined),
  );

  const writePathsEntry = entries["team.guard.writePaths"];
  const writePathsMerged =
    (writePathsEntry?.value as Record<string, string | null> | undefined) ?? {};
  const writePathsDefinedMap =
    (writePathsEntry?.layers.find((l) => l.layer === writeScope)?.value as
      | Record<string, string | null>
      | undefined) ?? {};
  const writePathsHasOverride = Boolean(
    writePathsEntry?.layers.some((l) => l.layer === writeScope && l.defined),
  );

  const commandsEntry = entries["team.guard.commands"];
  const commandsMerged =
    (commandsEntry?.value as Record<string, string | null> | undefined) ?? {};
  const commandsDefinedMap =
    (commandsEntry?.layers.find((l) => l.layer === writeScope)?.value as
      | Record<string, string | null>
      | undefined) ?? {};
  const commandsHasOverride = Boolean(
    commandsEntry?.layers.some((l) => l.layer === writeScope && l.defined),
  );

  const localHttpEntry = entries["team.guard.localHttp"];
  const localHttpDefinedHere = Boolean(
    localHttpEntry?.layers.some((l) => l.layer === writeScope && l.defined),
  );

  const handleAddForbidRole = async () => {
    const r = newForbidRole.trim();
    if (!r) return;
    if (!forbidRoles.some((x) => x.toLowerCase() === r.toLowerCase())) {
      await setKey("team.guard.forbidRoles", [...forbidRoles, r]);
    }
    setNewForbidRole("");
  };

  const handleRemoveForbidRole = async (target: string) => {
    const next = forbidRoles.filter((x) => x !== target);
    await setKey("team.guard.forbidRoles", next);
  };

  const handleAddWritePath = async () => {
    const pat = newPathPattern.trim();
    const hint = newPathHint.trim();
    if (!pat || !hint) return;
    const next = { ...writePathsDefinedMap, [pat]: hint };
    await setKey("team.guard.writePaths", next);
    setNewPathPattern("");
    setNewPathHint("");
    setAddingWritePath(false);
  };

  const handleRemoveOrMuteWritePath = async (pat: string) => {
    const inOwnLayer = Object.hasOwn(writePathsDefinedMap, pat);
    if (isProject && !inOwnLayer) {
      // Mute inherited parent rule in this project via null
      await setKey("team.guard.writePaths", {
        ...writePathsDefinedMap,
        [pat]: null,
      });
      return;
    }
    const next = { ...writePathsDefinedMap };
    delete next[pat];
    if (Object.keys(next).length === 0) {
      await unsetKey("team.guard.writePaths");
    } else {
      await setKey("team.guard.writePaths", next);
    }
  };

  const handleAddCommandRule = async () => {
    const w = newCmdWord.trim();
    const hint = newCmdHint.trim();
    if (!w || !hint) return;
    const next = { ...commandsDefinedMap, [w]: hint };
    await setKey("team.guard.commands", next);
    setNewCmdWord("");
    setNewCmdHint("");
    setAddingCmdRule(false);
  };

  const handleRemoveOrMuteCommand = async (w: string) => {
    const inOwnLayer = Object.hasOwn(commandsDefinedMap, w);
    if (isProject && !inOwnLayer) {
      await setKey("team.guard.commands", {
        ...commandsDefinedMap,
        [w]: null,
      });
      return;
    }
    const next = { ...commandsDefinedMap };
    delete next[w];
    if (Object.keys(next).length === 0) {
      await unsetKey("team.guard.commands");
    } else {
      await setKey("team.guard.commands", next);
    }
  };

  const writePathKeys = Object.keys(writePathsMerged).sort();
  const cmdKeys = Object.keys(commandsMerged).sort();

  return (
    <div className="space-y-5">
      {/* Master Switch + Local HTTP */}
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium text-[var(--fg)]">
                {t("settings.layered.team.fields.guardEnabled.label")}
              </span>
              {isProject && guardEnabledDefinedHere && (
                <span
                  className={cn(
                    "inline-flex h-[18px] items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                    layerBadgeClass("local"),
                  )}
                >
                  {t("projectSettings.overrideBadge")}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[12px] text-[var(--fg-subtle)]">
              {t("settings.layered.team.fields.guardEnabled.hint")}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex w-6 justify-center">
              <IconButton
                label={t("projectSettings.resetToGlobal")}
                disabled={!guardEnabledDefinedHere}
                onClick={() => void unsetKey("team.guard.enabled")}
                className={cn(
                  "size-6 transition-opacity duration-[120ms]",
                  guardEnabledDefinedHere
                    ? "opacity-100"
                    : "pointer-events-none opacity-0",
                )}
              >
                <RotateCcw className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            </div>
            <Switch
              aria-label={t("settings.layered.team.fields.guardEnabled.label")}
              checked={guardEnabled}
              disabled={!connected}
              onCheckedChange={(checked) =>
                void setKey("team.guard.enabled", checked)
              }
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.teamGuard.localHttpLabel")}
            </div>
            <p className="mt-0.5 text-[12px] text-[var(--fg-subtle)]">
              {t("settings.teamGuard.localHttpHint")}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex w-6 justify-center">
              <IconButton
                label={t("projectSettings.resetToGlobal")}
                disabled={!localHttpDefinedHere}
                onClick={() => void unsetKey("team.guard.localHttp")}
                className={cn(
                  "size-6 transition-opacity duration-[120ms]",
                  localHttpDefinedHere
                    ? "opacity-100"
                    : "pointer-events-none opacity-0",
                )}
              >
                <RotateCcw className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            </div>
            <Input
              value={localHttpDraft}
              onChange={(e) => setLocalHttpDraft(e.target.value)}
              onBlur={() => {
                const trimmed = localHttpDraft.trim();
                const current =
                  typeof localHttpEntry?.value === "string"
                    ? localHttpEntry.value
                    : "";
                if (trimmed !== current) {
                  void setKey("team.guard.localHttp", trimmed || null);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  (e.currentTarget as HTMLInputElement).blur();
                }
              }}
              placeholder="qa"
              className="w-[180px]"
            />
          </div>
        </div>
      </div>

      {/* Forbidden Roles (forbidRoles) */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <h4 className="text-[12.5px] font-medium text-[var(--fg)]">
                {t("settings.teamGuard.forbidRolesTitle")}
              </h4>
              {isProject && forbidDefinedHere && (
                <span
                  className={cn(
                    "inline-flex h-[18px] items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                    layerBadgeClass("local"),
                  )}
                >
                  {t("projectSettings.overrideBadge")}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
              {t("settings.teamGuard.forbidRolesDesc")}
            </p>
          </div>
          {forbidDefinedHere && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void unsetKey("team.guard.forbidRoles")}
            >
              <RotateCcw className="size-3.5" strokeWidth={1.5} />
              <span>{t("projectSettings.resetToGlobal")}</span>
            </Button>
          )}
        </div>

        <div className="space-y-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-4 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center gap-1.5">
            {forbidRoles.length === 0 ? (
              <span className="text-[12px] text-[var(--fg-subtle)]">
                {t("settings.teamGuard.forbidRolesEmpty")}
              </span>
            ) : (
              forbidRoles.map((role) => {
                const label = getLocalizedRoleLabel(role, t, roleLabels);
                const isLocalized = label !== role;
                const chip = (
                  <span
                    key={role}
                    className={cn(
                      "inline-flex h-6 items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] pr-1 pl-2 text-[11.5px] text-[var(--fg)]",
                      !isLocalized && "font-mono",
                    )}
                  >
                    <span>{label}</span>
                    <IconButton
                      small
                      label={t("models.modelRolesRemove")}
                      onClick={() => void handleRemoveForbidRole(role)}
                    >
                      <X className="size-3" strokeWidth={1.5} />
                    </IconButton>
                  </span>
                );
                return isLocalized ? (
                  <Tooltip key={role} content={role}>
                    {chip}
                  </Tooltip>
                ) : (
                  chip
                );
              })
            )}
          </div>

          <div className="flex items-center gap-2">
            <Input
              mono
              value={newForbidRole}
              onChange={(e) => setNewForbidRole(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleAddForbidRole();
                }
              }}
              placeholder="reviewer, qa"
              className="w-[220px]"
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={!newForbidRole.trim() || !connected}
              onClick={() => void handleAddForbidRole()}
            >
              <Plus className="size-3.5" strokeWidth={1.5} />
              <span>{t("settings.teamGuard.addForbidRole")}</span>
            </Button>
          </div>
        </div>
      </section>

      {/* Write Path Delegation Rules (writePaths) */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h4 className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("settings.teamGuard.writePathsTitle")}
            </h4>
            <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
              {t("settings.teamGuard.writePathsDesc")}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {writePathsHasOverride && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void unsetKey("team.guard.writePaths")}
              >
                <RotateCcw className="size-3.5" strokeWidth={1.5} />
                <span>{t("projectSettings.resetToGlobal")}</span>
              </Button>
            )}
            {!addingWritePath && (
              <Button
                variant="secondary"
                size="sm"
                disabled={!connected}
                onClick={() => setAddingWritePath(true)}
              >
                <Plus className="size-3.5" strokeWidth={1.5} />
                <span>{t("models.modelRolesAdd")}</span>
              </Button>
            )}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {writePathKeys.length === 0 && !addingWritePath ? (
            <div className="px-4 py-3.5 text-[12px] text-[var(--fg-subtle)]">
              {t("settings.teamGuard.writePathsEmpty")}
            </div>
          ) : (
            writePathKeys.map((pat) => {
              const val = writePathsMerged[pat];
              const isMuted = val === null;
              const definedInOwn = Object.hasOwn(writePathsDefinedMap, pat);
              return (
                <div
                  key={pat}
                  className={cn(
                    "flex items-center justify-between gap-3 px-4 py-2.5",
                    isMuted && "opacity-55",
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className="shrink-0 font-mono text-[12.5px] font-medium text-[var(--fg)]">
                      {pat}
                    </span>
                    <span className="text-[var(--fg-subtle)]">→</span>
                    <span className="truncate text-[12px] text-[var(--fg-muted)]">
                      {isMuted
                        ? t("settings.teamGuard.mutedInProject")
                        : val}
                    </span>
                    {isProject && definedInOwn && (
                      <span
                        className={cn(
                          "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                          layerBadgeClass("local"),
                        )}
                      >
                        {t("projectSettings.overrideBadge")}
                      </span>
                    )}
                  </div>

                  <Tooltip
                    content={
                      isProject && !definedInOwn
                        ? t("settings.teamGuard.muteInheritedHint")
                        : t("models.modelRolesRemove")
                    }
                  >
                    <IconButton
                      small
                      label={t("models.modelRolesRemove")}
                      onClick={() => void handleRemoveOrMuteWritePath(pat)}
                    >
                      {isProject && definedInOwn ? (
                        <RotateCcw className="size-3.5" strokeWidth={1.5} />
                      ) : (
                        <Trash2 className="size-3.5" strokeWidth={1.5} />
                      )}
                    </IconButton>
                  </Tooltip>
                </div>
              );
            })
          )}

          {addingWritePath && (
            <div className="flex flex-wrap items-center gap-2 px-4 py-3">
              <Input
                mono
                value={newPathPattern}
                onChange={(e) => setNewPathPattern(e.target.value)}
                placeholder="apps/, server/"
                className="w-[160px]"
              />
              <Input
                value={newPathHint}
                onChange={(e) => setNewPathHint(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddWritePath();
                  } else if (e.key === "Escape") {
                    setAddingWritePath(false);
                  }
                }}
                placeholder={t("settings.teamGuard.delegateHintPlaceholder")}
                className="min-w-[200px] flex-1"
              />
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setAddingWritePath(false);
                  setNewPathPattern("");
                  setNewPathHint("");
                }}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={
                  !newPathPattern.trim() || !newPathHint.trim() || !connected
                }
                onClick={() => void handleAddWritePath()}
              >
                {t("models.modelRolesAdd")}
              </Button>
            </div>
          )}
        </div>
      </section>

      {/* Command Delegation Rules (commands) */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h4 className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("settings.teamGuard.commandsTitle")}
            </h4>
            <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
              {t("settings.teamGuard.commandsDesc")}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {commandsHasOverride && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void unsetKey("team.guard.commands")}
              >
                <RotateCcw className="size-3.5" strokeWidth={1.5} />
                <span>{t("projectSettings.resetToGlobal")}</span>
              </Button>
            )}
            {!addingCmdRule && (
              <Button
                variant="secondary"
                size="sm"
                disabled={!connected}
                onClick={() => setAddingCmdRule(true)}
              >
                <Plus className="size-3.5" strokeWidth={1.5} />
                <span>{t("models.modelRolesAdd")}</span>
              </Button>
            )}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {cmdKeys.length === 0 && !addingCmdRule ? (
            <div className="px-4 py-3.5 text-[12px] text-[var(--fg-subtle)]">
              {t("settings.teamGuard.commandsEmpty")}
            </div>
          ) : (
            cmdKeys.map((w) => {
              const val = commandsMerged[w];
              const isMuted = val === null;
              const definedInOwn = Object.hasOwn(commandsDefinedMap, w);
              return (
                <div
                  key={w}
                  className={cn(
                    "flex items-center justify-between gap-3 px-4 py-2.5",
                    isMuted && "opacity-55",
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className="shrink-0 font-mono text-[12.5px] font-medium text-[var(--fg)]">
                      {w}
                    </span>
                    <span className="text-[var(--fg-subtle)]">→</span>
                    <span className="truncate text-[12px] text-[var(--fg-muted)]">
                      {isMuted
                        ? t("settings.teamGuard.mutedInProject")
                        : val}
                    </span>
                  </div>
                  <IconButton
                    small
                    label={t("models.modelRolesRemove")}
                    onClick={() => void handleRemoveOrMuteCommand(w)}
                  >
                    {isProject && definedInOwn ? (
                      <RotateCcw className="size-3.5" strokeWidth={1.5} />
                    ) : (
                      <Trash2 className="size-3.5" strokeWidth={1.5} />
                    )}
                  </IconButton>
                </div>
              );
            })
          )}

          {addingCmdRule && (
            <div className="flex flex-wrap items-center gap-2 px-4 py-3">
              <Input
                mono
                value={newCmdWord}
                onChange={(e) => setNewCmdWord(e.target.value)}
                placeholder="mvn, xcodebuild"
                className="w-[160px]"
              />
              <Input
                value={newCmdHint}
                onChange={(e) => setNewCmdHint(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddCommandRule();
                  } else if (e.key === "Escape") {
                    setAddingCmdRule(false);
                  }
                }}
                placeholder={t("settings.teamGuard.delegateHintPlaceholder")}
                className="min-w-[200px] flex-1"
              />
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setAddingCmdRule(false);
                  setNewCmdWord("");
                  setNewCmdHint("");
                }}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!newCmdWord.trim() || !newCmdHint.trim() || !connected}
                onClick={() => void handleAddCommandRule()}
              >
                {t("models.modelRolesAdd")}
              </Button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export function TeamProfileSection({
  mode,
  projectPath,
}: TeamGuardSectionProps) {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const pushToast = useToastStore((s) => s.push);
  const isProject = mode === "project" && Boolean(projectPath?.trim());
  const writeScope: WritableScope = isProject ? "local" : "global";
  const queryCwd = isProject ? projectPath : undefined;

  const [profile, setProfile] = useState<TeamProfileResponse | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);

  const loadProfile = useCallback(async () => {
    if (!connected) return;
    try {
      const res = await getCoreClient().query<
        { cwd?: string },
        TeamProfileResponse
      >({
        name: "team.profile.get",
        params: queryCwd ? { cwd: queryCwd } : {},
      });
      setProfile(res);
    } catch {
      // Ignore transient query errors
    }
  }, [connected, queryCwd]);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  const handleSave = async () => {
    setSaving(true);
    try {
      await getCoreClient().dispatch({
        name: "team.profile.set",
        payload: {
          content: draft,
          scope: writeScope,
          ...(isProject && queryCwd ? { cwd: queryCwd } : {}),
        },
      });
      setEditing(false);
      await loadProfile();
      pushToast({
        tone: "success",
        message: t("settings.teamProfile.savedToast"),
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

  const handleReset = async () => {
    setSaving(true);
    try {
      await getCoreClient().dispatch({
        name: "team.profile.reset",
        payload: {
          scope: writeScope,
          ...(isProject && queryCwd ? { cwd: queryCwd } : {}),
        },
      });
      setEditing(false);
      await loadProfile();
    } finally {
      setSaving(false);
    }
  };

  const canReset =
    (isProject && profile?.source === "local") ||
    (!isProject && profile?.source === "global");

  const badgeTone: ConfigLayer =
    profile?.source === "local"
      ? "local"
      : profile?.source === "project"
        ? "project"
        : profile?.source === "compat"
          ? "compat"
          : "global";

  const shortPath = (profile?.filePath ?? "").replace(
    /^\/(?:Users|home)\/[^/]+/,
    "~",
  );

  return (
    <div className="space-y-4">
      <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
        {isProject
          ? t("settings.teamProfile.projectDesc")
          : t("settings.teamProfile.globalDesc")}
      </p>

      <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <FileText
              className="size-4 shrink-0 text-[var(--tone-agent)]"
              strokeWidth={1.5}
            />
            <span className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.teamProfile.title")}
            </span>
            {profile && profile.source !== "none" && (
              <span
                className={cn(
                  "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                  layerBadgeClass(badgeTone),
                )}
              >
                {t(`settings.teamProfile.sources.${profile.source}`)}
              </span>
            )}
            {shortPath && profile?.source !== "none" && (
              <span className="truncate font-mono text-[11px] text-[var(--fg-subtle)]">
                {shortPath}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {canReset && !editing && (
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => void handleReset()}
              >
                <RotateCcw className="size-3.5" strokeWidth={1.5} />
                <span>
                  {isProject
                    ? t("projectSettings.resetToGlobal")
                    : t("settings.teamProfile.clearProfile")}
                </span>
              </Button>
            )}

            {!editing && (
              <Button
                variant="secondary"
                size="sm"
                disabled={!connected}
                onClick={() => {
                  setDraft(profile?.content ?? "");
                  setEditing(true);
                }}
              >
                <Pencil className="size-3.5" strokeWidth={1.5} />
                <span>
                  {profile?.content.trim()
                    ? isProject && profile.source !== "local"
                      ? t("settings.rolesView.overrideInProject")
                      : t("settings.instructions.editPrompt")
                    : t("settings.teamProfile.createProfile")}
                </span>
              </Button>
            )}

            {profile &&
              profile.source !== "none" &&
              profile.filePath && (
                <OpenInControl
                  targetPath={profile.filePath}
                  targetKind="file"
                  variant="icon"
                />
              )}
          </div>
        </div>

        {editing ? (
          <div>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={12}
              placeholder={t("settings.teamProfile.editorPlaceholder")}
              className="block w-full resize-y border-0 bg-transparent px-4 py-3 font-mono text-[12px] leading-relaxed text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
            />
            <div className="flex items-center justify-end gap-2 border-t border-[var(--border)] px-4 py-2.5">
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => setEditing(false)}
              >
                {t("settings.instructions.cancelEdit")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                <Save className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.instructions.savePrompt")}</span>
              </Button>
            </div>
          </div>
        ) : profile?.content.trim() ? (
          <div className="max-h-[380px] overflow-y-auto px-5 py-4">
            <MarkdownContent content={profile.content} />
          </div>
        ) : (
          <div className="px-4 py-8 text-center text-[12.5px] text-[var(--fg-subtle)]">
            {t("settings.teamProfile.empty")}
          </div>
        )}
      </div>
    </div>
  );
}
