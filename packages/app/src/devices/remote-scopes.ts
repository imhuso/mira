import type { CallerContext, RemoteScopeTier } from "@mira/ui-api";
import { AppError } from "../errors.ts";

/**
 * Commands explicitly excluded from `"operate"` remote scope even when a parent
 * domain prefix is otherwise permitted.
 */
const OPERATE_DENIED_EXACT: ReadonlySet<string> = new Set([
  // Configuration reset is never remote-safe; `config.set` / `config.unset` are
  // key-gated instead (see REMOTE_PREFERENCE_CONFIG_KEYS).
  "config.reset",
  // Writes provider configuration, like the denied `model.provider.*` commands.
  "model.update",
  // Search API key writes
  "tools.search.setKey",
  "tools.search.clearKey",
  // Daemon service installation/removal on host OS
  "daemon.install",
  "daemon.uninstall",
  // Direct unapproved host shell / Python execution
  "session.runShell",
  "session.abortShell",
  "session.setShellContext",
  "session.openShellInTerminal",
  "session.runPython",
  // Arbitrary automation authoring/deletion (can define shell/command actions)
  "automation.create",
  "automation.update",
  "automation.remove",
  "automation.prune",
]);

const OPERATE_DENIED_PREFIXES: readonly string[] = [
  "secret.",
  "plugin.",
  "remote.",
  "remoteControl.",
  "model.provider.",
  "cli.",
  "autostart.",
];

/**
 * Outbound privacy: every remote device may only read aggregate state. Word-list
 * values, previews and any settings change stay local — the UI hiding them is not a permission.
 */
const REMOTE_PRIVACY_READONLY: ReadonlySet<string> = new Set([
  "privacy.status",
  "privacy.stats",
]);

/**
 * Config commands that pass the command-level gate under `"operate"` but are
 * then checked per key by {@link assertConfigKeyAllowedForCaller} inside the
 * handler.
 */
const OPERATE_KEY_GATED_CONFIG_COMMANDS: ReadonlySet<string> = new Set([
  "config.set",
  "config.unset",
]);

/**
 * Single source of truth for user-preference config keys a remote `"operate"`
 * device (the phone acting as the Mac's remote) may write. Anything
 * outside this list — `remote.*`, `plugins.*`, `notifications.*`, secrets,
 * shell/command/hook/runtime/permission keys — stays local-only.
 */
export const REMOTE_PREFERENCE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "theme",
  "colorTheme",
  "language",
  "fontFamily",
  "codeFontFamily",
  "fontSize",
  "showTurnMetrics",
  "compactStream",
  "autoScroll",
  "projectSortOrder",
  "secretaryWidth",
  "topbar",
  "defaultCwd",
  "systemPrompt",
  "thinkingLevel",
  "reasoningLevels",
  "models.reasoningLevels",
  "defaultModel",
  "models.defaultModel",
  "stars",
  "models.stars",
  "promptCache.retention",
  "promptCache.warming",
  "promptCache.idleMaxMinutes",
]);

export function isRemotePreferenceConfigKey(key: string): boolean {
  return REMOTE_PREFERENCE_CONFIG_KEYS.has(key.trim());
}

/**
 * Commands & prefixes permitted under the default `"operate"` remote scope.
 * Everything outside this set fails closed (`false`).
 */
const OPERATE_ALLOWED_EXACT: ReadonlySet<string> = new Set([
  "core.info",
  "commands.list",
  "events.replay",
  // Paired device refreshing its own APNs push token (scoped to caller.deviceId)
  "device.registerPush",
  // Daemon operational visibility & self-upgrade/rollback
  "daemon.status",
  "daemon.versions",
  "daemon.restart",
  "daemon.upgrade",
  "daemon.rollback",
  // Read-only context queries needed by remote mobile UI
  "workspace.list",
  "workspace.files",
  "workspace.readFile",
  "model.list",
  "model.tier.list",
  "model.apis",
  "model.usage",
  "model.lead.list",
  "model.health.list",
  // Read-only settings / project-settings queries
  "capability.summary",
  "context.list",
  "context.globalPrompt.get",
  "rules.list",
  "git.worktree.config.get",
  "git.worktree.list",
  "runtime.list",
  "tools.list",
  "memory.list",
  "memory.status",
  "team.mode.get",
  "team.batch.get",
  "team.plan.get",
  "team.plan.set",
  "team.plan.clear",
  "team.contract.get",
  "team.timeline.get",
  "team.sizing.suggest",
  "team.directFix.set",
  "automation.sources",
  // Read-only queries inside otherwise denied domains (public views, no secrets).
  // Matched before the denied prefixes in `isCommandAllowedForCaller`.
  "model.provider.list",
  "model.provider.catalog",
  "privacy.status",
  "privacy.stats",
  "remote.status",
  "device.list",
  // Session status line: read-only snapshot plus the display preferences the
  // remote UI manipulates (preset, item toggles/order, used/remaining quota
  // display). Both are pure presentation state owned by Core, so an
  // `"operate"` device may read and update them.
  "status.get",
  "status.configure",
  "usage.overview",
  // Skins are public artwork; the remote UI needs them to look the same.
  "theme.list",
  "theme.asset",
  "git.status",
  "git.diff",
  "git.log",
  "git.show",
  "git.branches",
  "attachment.read",
  "attachment.save",
  "config.get",
  "config.list",
  "config.explain",
  "config.keys",
  "config.doctor",
  "config.doctor.fix",
  "project.policy.get",
  "compaction.get",
  "prompt-cache.get",
  "prompt-cache.set",
  "team.status",
  "team.roles",
  // Activity & notification log viewing / mark-read (mirrors attention inbox)
  "notification.log",
  "notification.markRead",
  // Automation viewing & toggle/run controls
  "automation.list",
  "automation.get",
  "automation.status",
  "automation.runs",
  "automation.budget",
  "automation.enable",
  "automation.disable",
  "automation.pauseAll",
  "automation.resumeAll",
  "automation.run",
  "automation.cancel",
  // Read-only browser observation & diagnostics under `"operate"`
  "browser.tabs",
  "browser.snapshot",
  "browser.selection",
  "browser.screenshot",
  "browser.diagnostics",
  "browser.environment",
  "browser.watch",
  "browser.profile.list",
  "browser.rules.list",
  "browser.engine.status",
]);

/**
 * Interactive browser actuation & takeover commands unlocked by `"browser-control"`
 * remote scope. Profile management, snapshots, rules, and
 * engine installation remain local-only!
 */
const BROWSER_CONTROL_EXTRA_ALLOWED: ReadonlySet<string> = new Set([
  "browser.open",
  "browser.act",
  "browser.takeover",
  "browser.resume",
  "browser.input",
  "browser.viewport",
  "browser.close",
]);

/**
 * Browser host-credential / profile management commands restricted strictly to
 * local callers even under `"full"` remote scope.
 */
const LOCAL_ONLY_BROWSER_COMMANDS: ReadonlySet<string> = new Set([
  "browser.reveal",
  "browser.profile.create",
  "browser.profile.rename",
  "browser.profile.clear",
  "browser.profile.delete",
  "browser.profile.login",
  "browser.profile.snapshots",
  "browser.profile.snapshot",
  "browser.profile.restore",
  "browser.profile.host.set",
  "browser.rules.set",
  "browser.engine.install",
  "browser.externalCdp.set",
]);

const OPERATE_ALLOWED_PREFIXES: readonly string[] = [
  "attention.",
  "session.",
  "agents.",
  "unattended.",
  "secretary.",
  "storage.",
];

export const RPC_REMOTE_SCOPE_DENIED = -32043;

export function resolveEffectiveRemoteScope(
  caller: CallerContext,
  configuredScope: RemoteScopeTier,
): RemoteScopeTier {
  if (caller.kind === "remote-chat" && caller.scopes === "operate") {
    return "operate";
  }
  return configuredScope;
}

export function isCommandAllowedForCaller(
  commandId: string,
  caller: CallerContext | undefined,
  configuredScope: RemoteScopeTier,
): boolean {
  if (!caller || caller.kind === "local") {
    return true;
  }

  if (caller.kind === "pairing") {
    return commandId === "device.pair.complete";
  }

  // Never expose raw secret reads/writes or local-only browser credential/profile
  // management over any remote channel, even in `full`.
  if (commandId.startsWith("secret.") || LOCAL_ONLY_BROWSER_COMMANDS.has(commandId)) {
    return false;
  }

  // The debug log covers every session on this computer, so only local callers may use it.
  if (commandId.startsWith("debugLog.")) {
    return false;
  }

  // Privacy stays read-only over remote channels, in every scope including `full`: settings,
  // word lists (values and IDs), previews and reveals are local-only.
  if (commandId.startsWith("privacy.") && !REMOTE_PRIVACY_READONLY.has(commandId)) {
    return false;
  }

  const effectiveScope = resolveEffectiveRemoteScope(caller, configuredScope);
  if (effectiveScope === "full") {
    return true;
  }

  if (
    effectiveScope === "browser-control" &&
    BROWSER_CONTROL_EXTRA_ALLOWED.has(commandId)
  ) {
    return true;
  }

  // `"operate"` tier: explicit exclusions win, then exact read-only allows
  // (which may sit inside denied domains, e.g. `model.provider.list`), then
  // denied prefixes, then allowed prefixes.
  if (OPERATE_DENIED_EXACT.has(commandId)) {
    return false;
  }
  if (OPERATE_KEY_GATED_CONFIG_COMMANDS.has(commandId)) {
    return true;
  }
  if (OPERATE_ALLOWED_EXACT.has(commandId)) {
    return true;
  }
  for (const prefix of OPERATE_DENIED_PREFIXES) {
    if (commandId.startsWith(prefix)) {
      return false;
    }
  }
  if (commandId.startsWith("device.")) {
    return false;
  }
  for (const prefix of OPERATE_ALLOWED_PREFIXES) {
    if (commandId.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export function assertCommandAllowedForCaller(
  commandId: string,
  caller: CallerContext | undefined,
  configuredScope: RemoteScopeTier,
): void {
  if (isCommandAllowedForCaller(commandId, caller, configuredScope)) {
    return;
  }
  const effectiveScope =
    !caller || caller.kind === "local"
      ? configuredScope
      : caller.kind === "pairing"
        ? "pairing"
        : resolveEffectiveRemoteScope(caller, configuredScope);
  throw new AppError(
    "REMOTE_SCOPE_DENIED",
    RPC_REMOTE_SCOPE_DENIED,
    `Command "${commandId}" is not permitted for caller "${caller?.kind ?? "remote"}" under scope "${effectiveScope}"`,
    {
      reason: "scope",
      method: commandId,
      scope: effectiveScope,
      callerKind: caller?.kind ?? "remote",
    },
  );
}

/**
 * Per-key gate for `config.set` / `config.unset`. Local callers and
 * `"full"` scope may write any key; `"operate"` / `"browser-control"` remote
 * callers only keys in {@link REMOTE_PREFERENCE_CONFIG_KEYS}, global scope only.
 */
export function assertConfigKeyAllowedForCaller(
  commandId: string,
  key: string,
  layerScope: string | undefined,
  caller: CallerContext | undefined,
  configuredScope: RemoteScopeTier,
): void {
  if (!caller || caller.kind === "local") {
    return;
  }
  const effectiveScope =
    caller.kind === "pairing"
      ? "pairing"
      : resolveEffectiveRemoteScope(caller, configuredScope);
  if (effectiveScope === "full") {
    return;
  }
  if (
    effectiveScope !== "pairing" &&
    isRemotePreferenceConfigKey(key) &&
    (layerScope === undefined || layerScope === "global")
  ) {
    return;
  }
  throw new AppError(
    "REMOTE_SCOPE_DENIED",
    RPC_REMOTE_SCOPE_DENIED,
    `Config key "${key}" is not writable by caller "${caller.kind}" under scope "${effectiveScope}"`,
    {
      reason: "configKey",
      method: commandId,
      key,
      scope: effectiveScope,
      callerKind: caller.kind,
    },
  );
}
