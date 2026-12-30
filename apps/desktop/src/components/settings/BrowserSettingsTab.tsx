import type {
  BrowserActuationRule,
  BrowserProfileHostPreference,
  BrowserProfileScope,
  BrowserRulePolicy,
} from "@mira/ui-api";
import {
  Camera,
  CheckCircle2,
  ChevronRight,
  Download,
  Eraser,
  Globe,
  History,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { isRemoteShell } from "../../lib/core-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandsAllowed } from "../../lib/use-command-allowed.ts";
import { useBrowserStore } from "../../store/browser-store.ts";
import { useProjectsStore } from "../../store/projects-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { SettingsNotice } from "./settings-layout.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

const LOCAL_PROFILE_COMMANDS = [
  "browser.profile.create",
  "browser.rules.set",
  "browser.engine.install",
  "browser.externalCdp.set",
  "browser.profile.host.set",
] as const;

export function BrowserSettingsTab() {
  const { t } = useTranslation();
  const remoteShell = isRemoteShell();
  const allLocalCommandsAllowed = useCommandsAllowed(LOCAL_PROFILE_COMMANDS);
  const canManageLocal = !remoteShell && allLocalCommandsAllowed;

  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const profiles = useBrowserStore((s) => s.profiles);
  const snapshotsByProfile = useBrowserStore((s) => s.snapshotsByProfile);
  const rules = useBrowserStore((s) => s.rules);
  const engineStatus = useBrowserStore((s) => s.engineStatus);
  const refreshAll = useBrowserStore((s) => s.refreshAll);
  const createProfile = useBrowserStore((s) => s.createProfile);
  const loginProfile = useBrowserStore((s) => s.loginProfile);
  const setProfileHost = useBrowserStore((s) => s.setProfileHost);
  const clearProfile = useBrowserStore((s) => s.clearProfile);
  const deleteProfile = useBrowserStore((s) => s.deleteProfile);
  const loadSnapshots = useBrowserStore((s) => s.loadSnapshots);
  const createSnapshot = useBrowserStore((s) => s.createSnapshot);
  const restoreSnapshot = useBrowserStore((s) => s.restoreSnapshot);
  const saveGlobalRules = useBrowserStore((s) => s.saveGlobalRules);
  const installManagedEngine = useBrowserStore((s) => s.installManagedEngine);
  const setExternalCdp = useBrowserStore((s) => s.setExternalCdp);

  const sessionCwd = useSessionStore((s) => s.cwd);
  const activeProjectPath = useProjectsStore((s) => {
    const found = s.projects.find((p) => p.id === s.activeProjectId);
    return found?.path ?? null;
  });
  // "." is the session store's "no project opened" placeholder.
  const effectiveCwd = activeProjectPath ?? (sessionCwd === "." ? undefined : sessionCwd);

  const [newProfileName, setNewProfileName] = useState("");
  const [newProfileScope, setNewProfileScope] = useState<BrowserProfileScope>("project");
  const [newRulePattern, setNewRulePattern] = useState("");
  const [newRulePolicy, setNewRulePolicy] = useState<BrowserRulePolicy>("allow");
  const [externalUrlDraft, setExternalUrlDraft] = useState("");
  const [confirmExternalOpen, setConfirmExternalOpen] = useState(false);
  const [pendingDeleteName, setPendingDeleteName] = useState<string | null>(null);
  const [pendingClearName, setPendingClearName] = useState<string | null>(null);
  const [expandedSnapshotsFor, setExpandedSnapshotsFor] = useState<string | null>(null);
  const [engineOpen, setEngineOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  // Failures of a profile's own actions stay on its card: a toast would cover the button to retry with.
  const [profileErrors, setProfileErrors] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    void refreshAll(effectiveCwd);
  }, [effectiveCwd, refreshAll]);

  useEffect(() => {
    if (engineStatus?.externalCdpEnabled) setEngineOpen(true);
  }, [engineStatus?.externalCdpEnabled]);

  useEffect(() => {
    if (engineStatus?.externalCdpUrl) {
      setExternalUrlDraft(engineStatus.externalCdpUrl);
    }
  }, [engineStatus?.externalCdpUrl]);

  const globalRules = useMemo(
    () => rules.filter((r) => r.scope !== "project"),
    [rules],
  );
  const projectRules = useMemo(
    () => rules.filter((r) => r.scope === "project"),
    [rules],
  );

  const handleCreateProfile = async () => {
    const name = newProfileName.trim();
    if (!name) return;
    setBusyKey("create-profile");
    try {
      await createProfile({
        name,
        scope: effectiveCwd ? newProfileScope : "global",
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      });
      setNewProfileName("");
      toast.success(t("settings.browser.profileCreatedToast"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const runOnProfile = async (name: string, busy: string, action: () => Promise<void>) => {
    setBusyKey(`${busy}:${name}`);
    setProfileErrors(({ [name]: _previous, ...rest }) => rest);
    try {
      await action();
    } catch (err) {
      setProfileErrors((errors) => ({ ...errors, [name]: formatUserError(err, t) }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleLoginProfile = (name: string) =>
    runOnProfile(name, "login", async () => {
      await loginProfile(name, undefined, effectiveCwd);
      closeSettings();
    });

  const handleHostChange = (name: string, hostPreference: BrowserProfileHostPreference) =>
    runOnProfile(name, "host", () => setProfileHost(name, hostPreference, effectiveCwd));

  const handleSnapshotProfile = async (name: string) => {
    setBusyKey(`snap:${name}`);
    try {
      await createSnapshot(name, undefined, effectiveCwd);
      setExpandedSnapshotsFor(name);
      toast.success(t("settings.browser.snapshotSavedToast"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRestoreSnapshot = async (name: string, snapId?: string) => {
    setBusyKey(`restore:${name}`);
    try {
      await restoreSnapshot(name, snapId, effectiveCwd);
      toast.success(t("settings.browser.snapshotRestoredToast"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddRule = async () => {
    const pattern = newRulePattern.trim();
    if (!pattern) return;
    setBusyKey("add-rule");
    try {
      const next: BrowserActuationRule[] = [
        ...globalRules.filter((r) => r.pattern.toLowerCase() !== pattern.toLowerCase()),
        { pattern, policy: newRulePolicy },
      ];
      await saveGlobalRules(next);
      setNewRulePattern("");
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveRule = async (pattern: string) => {
    setBusyKey(`rm-rule:${pattern}`);
    try {
      await saveGlobalRules(globalRules.filter((r) => r.pattern !== pattern));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstallEngine = async () => {
    setBusyKey("install-engine");
    try {
      await installManagedEngine();
      toast.success(t("settings.browser.engineInstalledToast"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-6 pb-8">
      {/* 1. Multi-Profile Fixture Management */}
      <section data-setting-id="browser.profiles" className="space-y-2.5">
        <div>
          <h3 className="text-[13px] font-medium text-[var(--fg)]">
            {t("settings.browser.profilesTitle")}
          </h3>
          <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
            {t("settings.browser.profilesDesc")}
          </p>
          <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
            {t("settings.browser.hostHelp")}
          </p>
        </div>

        {canManageLocal && (
          <div className="flex flex-wrap items-center gap-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)] p-2.5">
            <Input
              size="sm"
              value={newProfileName}
              onChange={(e) => setNewProfileName(e.target.value)}
              placeholder={t("settings.browser.profileNamePlaceholder")}
              className="min-w-[160px] flex-1"
            />
            {effectiveCwd && (
              <SegmentedControl<BrowserProfileScope>
                size="sm"
                value={newProfileScope}
                onValueChange={setNewProfileScope}
                ariaLabel={t("settings.browser.profileScopeAria")}
                options={[
                  { value: "project", label: t("settings.browser.scopeProject") },
                  { value: "global", label: t("settings.browser.scopeGlobal") },
                ]}
              />
            )}
            <Button
              size="sm"
              variant="secondary"
              disabled={!newProfileName.trim() || busyKey === "create-profile"}
              onClick={() => void handleCreateProfile()}
            >
              <Plus className="size-3.5" strokeWidth={1.5} />
              <span>{t("settings.browser.createProfileBtn")}</span>
            </Button>
          </div>
        )}

        <div className="space-y-2">
          {profiles.length === 0 ? (
            <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)] px-3.5 py-4 text-[12.5px] text-[var(--fg-muted)]">
              {t("settings.browser.noProfilesHint")}
            </div>
          ) : (
            profiles.map((prof) => {
              const snaps = snapshotsByProfile[prof.name];
              const isExpanded = expandedSnapshotsFor === prof.name;
              const profileError = profileErrors[prof.name];
              return (
                <div
                  key={prof.id}
                  className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)] p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 basis-60">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 [&>span]:whitespace-nowrap">
                        <Lock className="size-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
                        <Tooltip content={prof.name}>
                          <span className="min-w-0 truncate font-mono text-[13px] font-medium text-[var(--fg)]">
                            {prof.name}
                          </span>
                        </Tooltip>
                        <span className="rounded-[5px] bg-[var(--hover)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-muted)]">
                          {prof.scope === "project"
                            ? t("settings.browser.scopeProject")
                            : t("settings.browser.scopeGlobal")}
                        </span>
                        {prof.declaredOnly && (
                          <span className="rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] px-1.5 py-0.5 text-[10.5px] text-[var(--warning)]">
                            {t("settings.browser.declaredMissingBadge")}
                          </span>
                        )}
                        {prof.lease && (
                          <span className="rounded-[5px] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent)]">
                            {prof.lease.holderKind === "human"
                              ? t("settings.browser.leasedByUser")
                              : t("settings.browser.leasedByAgent")}
                          </span>
                        )}
                      </div>
                      {prof.name === "default" && (
                        <p className="mt-1 text-[11.5px] text-[var(--fg-muted)]">
                          {t("settings.browser.defaultProfileHint")}
                        </p>
                      )}
                      {(prof.description || prof.boundOrigins.length > 0) && (
                        <p className="mt-1 truncate text-[11.5px] text-[var(--fg-muted)]">
                          {prof.description
                            ? `${prof.description}${prof.boundOrigins.length > 0 ? " · " : ""}`
                            : ""}
                          {prof.boundOrigins.slice(0, 3).join(", ")}
                        </p>
                      )}
                    </div>

                    {canManageLocal && (
                      <div className="flex max-w-full flex-wrap items-center gap-1">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busyKey === `login:${prof.name}`}
                          onClick={() => void handleLoginProfile(prof.name)}
                        >
                          {busyKey === `login:${prof.name}` ? (
                            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" strokeWidth={1.5} />
                          ) : (
                            <KeyRound className="size-3.5" strokeWidth={1.5} />
                          )}
                          <span>
                            {busyKey === `login:${prof.name}`
                              ? t("settings.browser.loginOpening")
                              : prof.declaredOnly
                                ? t("settings.browser.createAndLoginBtn")
                                : prof.signInRequired
                                  ? t("settings.browser.signInAgainBtn")
                                  : t("settings.browser.loginBtn")}
                          </span>
                        </Button>
                        {!prof.declaredOnly && (
                          <>
                            <Tooltip content={t("settings.browser.saveSnapshotTip")} side="bottom">
                              <IconButton
                                size="sm"
                                label={t("settings.browser.saveSnapshotTip")}
                                disabled={busyKey === `snap:${prof.name}`}
                                onClick={() => void handleSnapshotProfile(prof.name)}
                              >
                                <Camera className="size-3.5" strokeWidth={1.5} />
                              </IconButton>
                            </Tooltip>
                            <Tooltip content={t("settings.browser.viewSnapshotsTip")} side="bottom">
                              <IconButton
                                size="sm"
                                label={t("settings.browser.viewSnapshotsTip")}
                                onClick={() => {
                                  const next = isExpanded ? null : prof.name;
                                  setExpandedSnapshotsFor(next);
                                  if (next) void loadSnapshots(prof.name, effectiveCwd);
                                }}
                              >
                                <History className="size-3.5" strokeWidth={1.5} />
                              </IconButton>
                            </Tooltip>
                            <Tooltip content={t("settings.browser.clearProfileTip")} side="bottom">
                              <IconButton
                                size="sm"
                                label={t("settings.browser.clearProfileTip")}
                                disabled={Boolean(prof.lease)}
                                onClick={() => setPendingClearName(prof.name)}
                              >
                                <Eraser className="size-3.5" strokeWidth={1.5} />
                              </IconButton>
                            </Tooltip>
                            <Tooltip content={t("common.delete")} side="bottom">
                              <IconButton
                                size="sm"
                                label={t("common.delete")}
                                disabled={Boolean(prof.lease)}
                                onClick={() => setPendingDeleteName(prof.name)}
                              >
                                <Trash2 className="size-3.5" strokeWidth={1.5} />
                              </IconButton>
                            </Tooltip>
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  {prof.signInRequired && (
                    <p role="status" className="mt-2 text-[12px] text-[var(--warning)]">
                      {t("settings.browser.signInRequired")}
                    </p>
                  )}

                  {!prof.declaredOnly && (
                    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-[var(--fg-muted)]">
                      <span>{t("settings.browser.hostLabel")}</span>
                      {canManageLocal ? (
                        <>
                          <SegmentedControl<BrowserProfileHostPreference>
                            size="sm"
                            value={prof.hostPreference}
                            onValueChange={(next) => {
                              if (next !== prof.hostPreference) void handleHostChange(prof.name, next);
                            }}
                            disabled={Boolean(prof.lease) || busyKey === `host:${prof.name}`}
                            ariaLabel={`${t("settings.browser.hostLabel")}: ${prof.name}`}
                            options={[
                              { value: "auto", label: t("settings.browser.hostAuto") },
                              { value: "external", label: t("settings.browser.hostExternal") },
                            ]}
                          />
                          {prof.lease && <span>{t("settings.browser.hostInUse")}</span>}
                        </>
                      ) : (
                        <>
                          <span className="text-[var(--fg)]">
                            {prof.hostPreference === "external"
                              ? t("settings.browser.hostExternal")
                              : t("settings.browser.hostAuto")}
                          </span>
                          <span>{t("settings.browser.hostLocalOnly")}</span>
                        </>
                      )}
                    </div>
                  )}

                  {profileError && (
                    <div className="mt-2">
                      <SettingsNotice message={profileError} />
                    </div>
                  )}

                  {isExpanded && snaps && (
                    <div className="mt-2.5 space-y-1.5 border-t border-[var(--border)] pt-2.5">
                      {snaps.length === 0 ? (
                        <p className="text-[11.5px] text-[var(--fg-subtle)]">
                          {t("settings.browser.noSnapshots")}
                        </p>
                      ) : (
                        snaps.map((snap) => (
                          <div
                            key={snap.id}
                            className="flex items-center justify-between gap-2 rounded-[7px] bg-[var(--bg)] px-2.5 py-1.5 text-[12px]"
                          >
                            <div className="min-w-0 flex-1">
                              <span className="font-mono text-[var(--fg)]">{snap.name}</span>
                              <span className="ml-2 text-[11px] text-[var(--fg-muted)]">
                                {snap.origins.join(", ") ||
                                  t("settings.browser.snapshotCookies", { count: snap.cookieCount })}
                              </span>
                              {snap.possiblyExpired && (
                                <span className="ml-2 text-[10.5px] text-[var(--warning)]">
                                  ({t("settings.browser.snapshotExpired")})
                                </span>
                              )}
                            </div>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busyKey === `restore:${prof.name}`}
                              onClick={() => void handleRestoreSnapshot(prof.name, snap.id)}
                            >
                              {t("settings.browser.restoreBtn")}
                            </Button>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* 2. Outbound Actuation Rules */}
      <section data-setting-id="browser.rules" className="space-y-2.5">
        <div>
          <h3 className="text-[13px] font-medium text-[var(--fg)]">
            {t("settings.browser.rulesTitle")}
          </h3>
          <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
            {t("settings.browser.rulesDesc")}
          </p>
        </div>

        {canManageLocal && (
          <div className="flex flex-wrap items-center gap-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)] p-2.5">
            <Input
              size="sm"
              mono
              value={newRulePattern}
              onChange={(e) => setNewRulePattern(e.target.value)}
              placeholder="localhost:5173 / *.example.com"
              className="min-w-[180px] flex-1"
            />
            <SegmentedControl<BrowserRulePolicy>
              size="sm"
              value={newRulePolicy}
              onValueChange={setNewRulePolicy}
              ariaLabel={t("settings.browser.rulePolicyAria")}
              options={[
                { value: "allow", label: t("settings.browser.policyAllow") },
                { value: "ask", label: t("settings.browser.policyAsk") },
                { value: "deny", label: t("settings.browser.policyDeny") },
              ]}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={!newRulePattern.trim() || busyKey === "add-rule"}
              onClick={() => void handleAddRule()}
            >
              <Plus className="size-3.5" strokeWidth={1.5} />
              <span>{t("settings.browser.addRuleBtn")}</span>
            </Button>
          </div>
        )}

        {(projectRules.length > 0 || globalRules.length > 0) && (
          <div className="space-y-1.5">
            {[...projectRules, ...globalRules].map((rule) => (
              <div
                key={`${rule.scope ?? "global"}:${rule.pattern}`}
                className="flex items-center justify-between gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2 text-[12.5px]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Globe className="size-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span className="truncate font-mono text-[var(--fg)]">{rule.pattern}</span>
                  <span className="rounded-[5px] bg-[var(--hover)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-muted)]">
                    {t(`settings.browser.policy_${rule.policy}`)}
                  </span>
                  {rule.scope === "project" && (
                    <span className="text-[10.5px] text-[var(--fg-subtle)]">
                      {t("settings.browser.scopeProject")}
                    </span>
                  )}
                </div>
                {canManageLocal && rule.scope !== "project" && (
                  <IconButton
                    size="sm"
                    label={t("common.delete")}
                    onClick={() => void handleRemoveRule(rule.pattern)}
                  >
                    <Trash2 className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 3. Browser Engine & External CDP */}
      <section data-setting-id="browser.engine">
        <button
          type="button"
          aria-expanded={engineOpen}
          onClick={() => setEngineOpen((v) => !v)}
          className="flex w-full cursor-pointer items-center gap-2 rounded-[8px] py-1 text-left transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
        >
          <div className="min-w-0 flex-1">
            <h3 className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.browser.engineTitle")}
            </h3>
            <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
              {t("settings.browser.engineDesc")}
            </p>
          </div>
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
              engineOpen && "rotate-90",
            )}
            strokeWidth={1.5}
          />
        </button>

        <div
          className="ui-disclosure"
          data-open={engineOpen}
        >
        <div
          className="ui-disclosure-inner"
          inert={!engineOpen || undefined}
        >
        <div className="mt-2.5 space-y-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-3.5 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
                <CheckCircle2 className="size-3.5 shrink-0 text-[var(--success)]" strokeWidth={1.5} />
                <span>
                  {engineStatus?.version ||
                    (engineStatus?.activeKind === "none"
                      ? t("settings.browser.engineMissing")
                      : t("settings.browser.engineReady"))}
                </span>
              </div>
              {engineStatus?.activeBinary && (
                <p className="mt-0.5 truncate font-mono text-[11px] text-[var(--fg-subtle)]">
                  {engineStatus.activeBinary}
                </p>
              )}
            </div>

            {canManageLocal && !engineStatus?.managedInstalled && (
              <Button
                size="sm"
                variant="secondary"
                disabled={busyKey === "install-engine"}
                onClick={() => void handleInstallEngine()}
              >
                {busyKey === "install-engine" ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} />
                ) : (
                  <Download className="size-3.5" strokeWidth={1.5} />
                )}
                <span>
                  {t("settings.browser.installCftBtn", {
                    version: engineStatus?.managedVersion ?? "",
                  })}
                </span>
              </Button>
            )}
          </div>

          {canManageLocal && (
            <div className="border-t border-[var(--border)] pt-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
                    <ShieldAlert className="size-3.5 shrink-0 text-[var(--warning)]" strokeWidth={1.5} />
                    <span>{t("settings.browser.externalCdpLabel")}</span>
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                    {t("settings.browser.externalCdpHint")}
                  </p>
                </div>
                <Switch
                  checked={Boolean(engineStatus?.externalCdpEnabled)}
                  onCheckedChange={(checked) => {
                    if (checked) {
                      setConfirmExternalOpen(true);
                    } else {
                      void setExternalCdp({ enabled: false }).catch((e) =>
                        toast.error(formatUserError(e, t)),
                      );
                    }
                  }}
                />
              </div>

              {engineStatus?.externalCdpEnabled && (
                <div className="mt-2.5 flex items-center gap-2">
                  <Input
                    size="sm"
                    mono
                    value={externalUrlDraft}
                    onChange={(e) => setExternalUrlDraft(e.target.value)}
                    placeholder="http://127.0.0.1:9222"
                    className="flex-1"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      void setExternalCdp({
                        enabled: true,
                        url: externalUrlDraft,
                        confirmedRisk: true,
                      })
                        .then(() => toast.success(t("settings.remote.savedToast")))
                        .catch((e) => toast.error(formatUserError(e, t)))
                    }
                  >
                    {t("common.save")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
        </div>
        </div>
      </section>

      {/* Delete / Clear Profile Confirmation */}
      <ConfirmDialog
        open={pendingDeleteName !== null}
        onCancel={() => setPendingDeleteName(null)}
        title={t("settings.browser.deleteProfileConfirmTitle")}
        description={t("settings.browser.deleteProfileConfirmDesc", {
          name: pendingDeleteName ?? "",
        })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        confirmVariant="danger"
        onConfirm={() => {
          const target = pendingDeleteName;
          setPendingDeleteName(null);
          if (!target) return;
          void deleteProfile(target, effectiveCwd).catch((e) =>
            toast.error(formatUserError(e, t)),
          );
        }}
      />
      <ConfirmDialog
        open={pendingClearName !== null}
        onCancel={() => setPendingClearName(null)}
        title={t("settings.browser.clearProfileConfirmTitle")}
        description={t("settings.browser.clearProfileConfirmDesc", {
          name: pendingClearName ?? "",
        })}
        confirmLabel={t("settings.browser.clearProfileConfirmBtn")}
        cancelLabel={t("common.cancel")}
        confirmVariant="danger"
        onConfirm={() => {
          const target = pendingClearName;
          setPendingClearName(null);
          if (!target) return;
          void clearProfile(target, effectiveCwd)
            .then(() => toast.success(t("settings.browser.profileClearedToast")))
            .catch((e) => toast.error(formatUserError(e, t)));
        }}
      />

      {/* External CDP Risk Confirmation */}
      <ConfirmDialog
        open={confirmExternalOpen}
        onCancel={() => setConfirmExternalOpen(false)}
        title={t("settings.browser.externalCdpRiskTitle")}
        description={t("settings.browser.externalCdpRiskDesc")}
        confirmLabel={t("settings.browser.externalCdpConfirmBtn")}
        cancelLabel={t("common.cancel")}
        confirmVariant="danger"
        onConfirm={() => {
          setConfirmExternalOpen(false);
          void setExternalCdp({
            enabled: true,
            url: externalUrlDraft || "http://127.0.0.1:9222",
            confirmedRisk: true,
          }).catch((e) => toast.error(formatUserError(e, t)));
        }}
      />
    </div>
  );
}
