import { execFile } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import type { ThinkingLevel } from "@mira/runtime-api";
import type { CallerContext, SkinText } from "@mira/ui-api";
import {
  KEYBINDING_ACTIONS,
  MEMORY_CONFIG_KEY_METADATA,
  PROMPT_TEMPLATE_IDS,
  UNIFIED_NAMESPACE_ROOTS,
  coerceValueForSchema,
  configKeySetCommand,
  isStorageRetentionPolicyLoosened,
  listConfigKeyMetadata,
  lookupFieldSchema,
  resolveStorageConfig,
  unifiedNamespacesSchema,
  type UnifiedNamespaceRoot,
  type WritableConfigScope,
} from "../config/index.ts";
import { assertUserOnlyAction } from "../unattended-attribution.ts";
import {
  BUILTIN_CODE_FONTS,
  BUILTIN_COLOR_THEMES,
  BUILTIN_UI_FONTS,
  DEFAULT_CODE_FONT,
  DEFAULT_KEYBINDINGS,
  DEFAULT_SECRETARY_WIDTH,
  DEFAULT_UI_FONT,
  DEFAULT_WORKTREE_CLEANUP_ARCHIVED_DAYS,
  DEFAULT_WORKTREE_CLEANUP_DELETE_BRANCH,
  DEFAULT_WORKTREE_CLEANUP_ON_ARCHIVE,
  DEFAULT_WORKTREE_CLEANUP_ON_DISPOSE,
  DEFAULT_WORKTREE_DIR,
  expandHomePath,
  isValidColorTheme,
  isValidCompactionMethod,
  isValidSmartShakeMode,
  isValidFontSizeScale,
  isValidKeybindingAction,
  DEFAULT_LANGUAGE,
  isValidLanguagePreference,
  isValidPermissionMode,
  isValidProjectSortOrder,
  isValidThemeMode,
  normalizeTopbarConfig,
  isValidThinkingLevel,
  MAX_COMPACTION_KEEP_RECENT_TOKENS,
  MAX_COMPACTION_THRESHOLD_PERCENT,
  MAX_SECRETARY_WIDTH,
  MAX_WORKTREE_CLEANUP_ARCHIVED_DAYS,
  MIN_COMPACTION_KEEP_RECENT_TOKENS,
  MIN_COMPACTION_THRESHOLD_PERCENT,
  MIN_SECRETARY_WIDTH,
  NOTIFICATION_EVENT_TYPES,
  normalizeCodeFontPreference,
  isRedundantBinding,
  normalizeKeybindingChord,
  normalizePromptCacheRetention,
  isValidPromptCacheIdleMaxMinutes,
  MAX_PROMPT_CACHE_IDLE_MAX_MINUTES,
  normalizeSecretaryWidth,
  normalizeUiFontPreference,
  DEFAULT_AUTOMATION_BUDGET_WEIGHTS,
  resolveAutomationBudgetWeights,
  resolveCompactionConfig,
  resolveKeybindings,
  resolveNotificationsConfig,
  resolvePromptCacheConfig,
  resolveSessionExperienceConfig,
  resolveShortcutBindings,
  resolveWorktreeCleanupConfig,
  VALID_CODE_FONT_PRESETS,
  VALID_COLOR_THEMES,
  VALID_COMPACTION_METHODS,
  VALID_SMART_SHAKE_MODES,
  VALID_FONT_SIZES,
  VALID_KEYBINDING_ACTIONS,
  VALID_LANGUAGES,
  VALID_PROJECT_SORT_ORDERS,
  VALID_THEME_MODES,
  VALID_THINKING_LEVELS,
  VALID_UI_FONT_PRESETS,
} from "../mira-config.ts";
import { assertConfigKeyAllowedForCaller } from "../devices/remote-scopes.ts";
import { parseModelStringToRef, vendorOf } from "../model-vendor.ts";
import { AppError } from "../session-service.ts";
import { isRecord, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

let systemFontFamiliesCache: Promise<readonly string[]> | undefined;

function assertStorageConfigWriteAllowed(
  ctx: RpcContext,
  action: "set" | "unset",
  key: string,
  rawVal: unknown,
  caller: CallerContext | undefined,
  invokerSessionId: string | undefined,
): void {
  if (key !== "storage" && !key.startsWith("storage.")) {
    return;
  }
  const currentConfig = resolveStorageConfig(ctx.getConfigStore().read().storage);
  const current = currentConfig.retention;
  const simulated: Record<string, unknown> = structuredClone({
    storage: currentConfig,
  });
  const segments = key.split(".").filter(Boolean);
  if (action === "set") {
    const fieldSchema = lookupFieldSchema(unifiedNamespacesSchema, key);
    if (!fieldSchema) {
      return;
    }
    const coerced = coerceValueForSchema(fieldSchema, rawVal);
    const parsed = fieldSchema.safeParse(coerced);
    if (!parsed.success) {
      return;
    }
    let cursor = simulated;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      const next = cursor[seg];
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        cursor[seg] = {};
      }
      cursor = cursor[seg] as Record<string, unknown>;
    }
    cursor[segments[segments.length - 1]!] = parsed.data;
  } else {
    let cursor: Record<string, unknown> | undefined = simulated;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      const next = cursor[seg];
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        cursor = undefined;
        break;
      }
      cursor = next as Record<string, unknown>;
    }
    if (cursor) {
      delete cursor[segments[segments.length - 1]!];
    }
  }
  const next = resolveStorageConfig(simulated.storage).retention;
  if (isStorageRetentionPolicyLoosened(current, next)) {
    assertUserOnlyAction(caller, invokerSessionId, "扩大自动清理范围");
  }
}

function runText(file: string, args: readonly string[]): Promise<string> {
  // Executor form: tsconfig lib predates Promise.withResolvers.
  return new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });
}

async function loadSystemFontFamilies(): Promise<readonly string[]> {
  const raw =
    process.platform === "darwin"
      ? await runText("/usr/bin/osascript", [
          "-l",
          "JavaScript",
          "-e",
          "ObjC.import('AppKit'); $.NSFontManager.sharedFontManager.availableFontFamilies.js.map(x => x.js).join('\\n')",
        ])
      : await runText("fc-list", [":", "family"]);
  const names = new Set<string>();
  for (const line of raw.split("\n")) {
    // fc-list may print "Family,Localized Family"; keep the primary name.
    const name = line.split(",")[0]?.trim();
    if (name && !name.startsWith(".")) names.add(name);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

// "mono" (UI follows code) + "follow" (code follows UI) would resolve to a
// CSS var cycle; only one side may follow the other.
function assertNoFollowCycle(ui: string, code: string): void {
  if (ui === "mono" && code === "follow") {
    throw new AppError(
      "INVALID_CONFIG_VALUE",
      -32602,
      "Interface font and code font cannot both follow each other",
      { fontFamily: ui, codeFontFamily: code },
    );
  }
}

function parseOptionalScope(
  raw: unknown,
): WritableConfigScope | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  if (raw === "global" || raw === "project" || raw === "local") {
    return raw;
  }
  throw new AppError(
    "INVALID_CONFIG_VALUE",
    -32602,
    `Invalid scope "${String(raw)}": expected global | project | local`,
    { scope: raw },
  );
}

const SCOPE_PARAM_DESCRIPTION =
  "Target layer / 目标层: global = ~/.mira/config.yml (this machine, all projects / 本机所有项目); " +
  "project = <repo>/.mira/config.yml (committed to git, applies to the whole team / 提交进 git，团队共享); " +
  "local = ~/.mira/projects/<id>/config.yml (this machine only, outside the repo, shared by its worktrees / 仅本机、在仓库外、各 worktree 共享). " +
  "Default: local when --cwd is given and the key allows it, otherwise global / 默认：给了 --cwd 且该键允许时为 local，否则 global";

const CWD_WRITE_PARAM_DESCRIPTION =
  "Project working directory (required for project/local scope; without --scope the write goes to local) / 项目目录（project/local 必填；未给 --scope 时写入 local）";

function parseOptionalString(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  return undefined;
}

export function registerConfigRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "config.get",
    domain: "config",
    action: "get",
    kind: "query",
    description: "Read Core configuration (all keys or a specific key)",
    positionalArgs: ["key"],
    inputSchema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description:
            "Optional config key (legacy or dot-path namespace key such as team.maxConcurrent, notifications.enabled, unattended.autoContinueMax)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory for layered resolution",
        },
        role: {
          type: "string",
          description: "Optional agent role for resolving role-overridable keys",
        },
      },
    },
    handler: (p) => {
      const cwd = parseOptionalString(p.cwd);
      const role = parseOptionalString(p.role);
      const cfg = ctx.getConfigStore().read();
      const rawWorktreeDir = cfg.worktreeDir?.trim();
      const resolvedWorktreeDir = rawWorktreeDir
        ? path.resolve(
            path.isAbsolute(expandHomePath(rawWorktreeDir))
              ? expandHomePath(rawWorktreeDir)
              : path.join(os.homedir(), expandHomePath(rawWorktreeDir)),
          )
        : DEFAULT_WORKTREE_DIR;
      const unified = ctx.configService.getEffectiveConfig(cwd);
      const snapshot: Record<string, unknown> = {
        runtime: cfg.runtime ?? null,
        theme: isValidThemeMode(cfg.theme) ? cfg.theme : "system",
        colorTheme: isValidColorTheme(cfg.colorTheme)
          ? cfg.colorTheme
          : "graphite",
        language: isValidLanguagePreference(cfg.language)
          ? cfg.language
          : DEFAULT_LANGUAGE,
        languageConfigured: isValidLanguagePreference(cfg.language),
        fontSize: isValidFontSizeScale(cfg.fontSize) ? cfg.fontSize : "default",
        autoScroll:
          typeof cfg.autoScroll === "boolean" ? cfg.autoScroll : true,
        projectSortOrder: isValidProjectSortOrder(cfg.projectSortOrder)
          ? cfg.projectSortOrder
          : "manual",
        fontFamily:
          normalizeUiFontPreference(cfg.fontFamily) ?? DEFAULT_UI_FONT,
        codeFontFamily:
          normalizeCodeFontPreference(cfg.codeFontFamily) ?? DEFAULT_CODE_FONT,
        showTurnMetrics:
          typeof cfg.showTurnMetrics === "boolean" ? cfg.showTurnMetrics : true,
        compactStream:
          typeof cfg.compactStream === "boolean" ? cfg.compactStream : true,
        secretaryWidth:
          normalizeSecretaryWidth(cfg.secretaryWidth) ?? DEFAULT_SECRETARY_WIDTH,
        topbar: cfg.topbar ?? null,
        defaultUseWorktree:
          typeof cfg.defaultUseWorktree === "boolean"
            ? cfg.defaultUseWorktree
            : true,
        defaultCwd: cfg.defaultCwd ?? null,
        systemPrompt: cfg.systemPrompt ?? null,
        worktreeDir: resolvedWorktreeDir,
        permissionMode: isValidPermissionMode(cfg.permissionMode)
          ? cfg.permissionMode
          : "default",
        thinkingLevel: isValidThinkingLevel(cfg.thinkingLevel)
          ? cfg.thinkingLevel
          : "medium",
        disabledProviders: cfg.models?.disabledProviders ?? [],
        disabledModels: cfg.models?.disabledModels ?? [],
        reasoningLevels: cfg.models?.reasoningLevels ?? {},
        defaultModel: cfg.models?.defaultModel ?? null,
        stars: cfg.models?.stars ?? [],
        ...unified,
        keybindings: {
          ...unified.keybindings,
          ...resolveKeybindings(cfg),
        },
        ...(() => {
          const sess = resolveSessionExperienceConfig(cfg);
          const comp = resolveCompactionConfig(cfg);
          const promptCache = resolvePromptCacheConfig(cfg);
          const notif = resolveNotificationsConfig(cfg);
          const budgetWeights = resolveAutomationBudgetWeights(
            cfg.automations?.budgetWeights,
          );
          return {
            "session.outcome.enabled": sess.outcome.enabled,
            "session.stallMinutes": sess.stallMinutes,
            "session.autoResume": sess.autoResume,
            "session.continueShortcut": sess.continueShortcut,
            "compaction.methodOrder": comp.methodOrder,
            "compaction.shake.minResultChars": comp.shake.minResultChars,
            "compaction.shake.keepRecentTurns": comp.shake.keepRecentTurns,
            "compaction.smartShake.mode": comp.smartShake.mode,
            promptCache,
            "promptCache.retention": promptCache.retention,
            "promptCache.warming": promptCache.warming,
            "promptCache.idleMaxMinutes": promptCache.idleMaxMinutes,
            notifications: notif,
            "notifications.enabled": notif.enabled,
            "notifications.desktop": notif.desktop,
            "notifications.events.needsInput": notif.events.needsInput,
            "notifications.events.done": notif.events.done,
            "notifications.events.error": notif.events.error,
            "notifications.events.stalled": notif.events.stalled,
            "notifications.events.teamAlert": notif.events.teamAlert,
            "notifications.suppressWhenFocused": notif.suppressWhenFocused,
            "notifications.mergeWindowSec": notif.mergeWindowSec,
            "notifications.sound": notif.sound,
            "models.redirects": cfg.models?.redirects ?? [],
            "automations.maxTokensPerDay": cfg.automations?.maxTokensPerDay ?? null,
            "automations.budgetWeights": budgetWeights,
            "automations.budgetWeights.cacheRead": budgetWeights.cacheRead,
            "automations.budgetWeights.cacheWrite": budgetWeights.cacheWrite,
            "openIn.defaultApp": cfg.openIn?.defaultApp ?? null,
            ...(() => {
              const wtCleanup = resolveWorktreeCleanupConfig(cfg);
              return {
                "worktree.cleanup.onDispose": wtCleanup.onDispose,
                "worktree.cleanup.onArchive": wtCleanup.onArchive,
                "worktree.cleanup.archivedDays": wtCleanup.archivedDays,
                "worktree.cleanup.deleteBranch": wtCleanup.deleteBranch,
              };
            })(),
          };
        })(),
      };
      if (p.key === undefined) {
        return snapshot;
      }
      const key = requireString(p, "key");
      if (ctx.configService.isUnifiedKey(key)) {
        try {
          const explained = ctx.configService.explain(key, { cwd, role });
          return {
            key,
            value: explained.value,
            source: explained.source,
            ...(role ? { role } : {}),
          };
        } catch (err) {
          throw new AppError(
            "UNKNOWN_CONFIG_KEY",
            -32602,
            err instanceof Error ? err.message : `Unknown config key "${key}"`,
            { key },
          );
        }
      }
      const normalizedKey =
        key === "models.disabledProviders"
          ? "disabledProviders"
          : key === "models.disabledModels"
            ? "disabledModels"
            : key === "models.reasoningLevels"
              ? "reasoningLevels"
              : key === "models.defaultModel"
                ? "defaultModel"
                : key === "models.stars"
                  ? "stars"
                  : key;
      if (!(normalizedKey in snapshot)) {
        throw new AppError(
          "UNKNOWN_CONFIG_KEY",
          -32602,
          `Unknown config key "${key}"`,
          { key },
        );
      }
      if (normalizedKey === "worktreeDir") {
        return {
          key,
          value: snapshot.worktreeDir,
          defaultValue: DEFAULT_WORKTREE_DIR,
          customized:
            Boolean(rawWorktreeDir) &&
            path.resolve(resolvedWorktreeDir) !==
              path.resolve(DEFAULT_WORKTREE_DIR),
        };
      }
      return { key, value: snapshot[normalizedKey] };
    },
  });

  ctx.commands.register({
    id: "config.set",
    domain: "config",
    action: "set",
    kind: "command",
    description: "Update a Core configuration key",
    positionalArgs: ["key", "value"],
    inputSchema: {
      type: "object",
      required: ["key", "value"],
      properties: {
        key: {
          type: "string",
          description:
            "Config key (legacy or dot-path namespace key such as team.maxConcurrent, notifications.enabled, unattended.autoContinueMax)",
        },
        value: {
          description: "New configuration value",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: SCOPE_PARAM_DESCRIPTION,
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: CWD_WRITE_PARAM_DESCRIPTION,
        },
      },
    },
    handler: async (p, caller) => {
      const key = requireString(p, "key");
      const rawVal = p.value;
      if (rawVal === undefined) {
        throw new RpcParamError('Missing required parameter "value"');
      }
      const requestedScope = parseOptionalScope(p.scope);
      const cwd = parseOptionalString(p.cwd);
      const unified = ctx.configService.isUnifiedKey(key);
      const scope =
        requestedScope ??
        (unified && cwd ? ctx.configService.defaultWriteScope(key, cwd) : undefined);
      assertConfigKeyAllowedForCaller(
        "config.set",
        key,
        scope,
        caller,
        ctx.devices.getRemoteConfig().scopes,
      );
      assertStorageConfigWriteAllowed(
        ctx,
        "set",
        key,
        rawVal,
        caller,
        parseOptionalString(p.invokerSessionId),
      );

      if (unified) {
        try {
          const result = ctx.configService.set(key, rawVal, { scope, cwd });
          ctx.kernel.events.emit("config.updated", {
            ok: true,
            key: result.key,
            value: result.value,
            scope: result.scope,
            ...(cwd ? { cwd } : {}),
          });
          return result.scope === "project"
            ? {
                ...result,
                warnings: [
                  `${result.filePath} 会提交进 git，所有团队成员都会生效；只在本机生效请改用 --scope local / This file is committed to git and applies to everyone; use --scope local for this machine only`,
                ],
              }
            : result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes("Unknown configuration key")
            ? "UNKNOWN_CONFIG_KEY"
            : "INVALID_CONFIG_VALUE";
          throw new AppError(code, -32602, msg, { key, scope, value: rawVal });
        }
      }

      if (scope && scope !== "global") {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Config key "${key}" can only be set in "global" scope`,
          { key, scope },
        );
      }

      const store = ctx.getConfigStore();

      if (key === "theme") {
        const normalized =
          typeof rawVal === "string" ? rawVal.trim().toLowerCase() : rawVal;
        if (!isValidThemeMode(normalized)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid theme "${String(rawVal)}": expected ${VALID_THEME_MODES.join(" | ")}`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({ ...cur, theme: normalized }));
        const payload = { ok: true, key: "theme", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "colorTheme") {
        const normalized =
          typeof rawVal === "string" ? rawVal.trim().toLowerCase() : rawVal;
        if (!isValidColorTheme(normalized) || !ctx.skins.has(normalized)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid colorTheme "${String(rawVal)}": expected ${VALID_COLOR_THEMES.join(" | ")} or an available skin`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({ ...cur, colorTheme: normalized }));
        const payload = { ok: true, key: "colorTheme", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "language") {
        const normalized = typeof rawVal === "string" ? rawVal.trim() : rawVal;
        if (!isValidLanguagePreference(normalized)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid language "${String(rawVal)}": expected ${VALID_LANGUAGES.join(" | ")}`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({ ...cur, language: normalized }));
        const payload = { ok: true, key: "language", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "fontSize") {
        const normalized =
          typeof rawVal === "string" ? rawVal.trim().toLowerCase() : rawVal;
        if (!isValidFontSizeScale(normalized)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid fontSize "${String(rawVal)}": expected ${VALID_FONT_SIZES.join(" | ")}`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          fontSize: normalized === "default" ? undefined : normalized,
        }));
        const payload = { ok: true, key: "fontSize", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "autoScroll") {
        const normalized =
          typeof rawVal === "boolean"
            ? rawVal
            : rawVal === "true"
              ? true
              : rawVal === "false"
                ? false
                : undefined;
        if (normalized === undefined) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid autoScroll "${String(rawVal)}": expected boolean`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          autoScroll: normalized ? undefined : false,
        }));
        const payload = { ok: true, key: "autoScroll", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "projectSortOrder") {
        const normalized =
          typeof rawVal === "string" ? rawVal.trim().toLowerCase() : rawVal;
        if (!isValidProjectSortOrder(normalized)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid projectSortOrder "${String(rawVal)}": expected ${VALID_PROJECT_SORT_ORDERS.join(" | ")}`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          projectSortOrder: normalized === "manual" ? undefined : normalized,
        }));
        const payload = { ok: true, key: "projectSortOrder", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "fontFamily") {
        const normalized =
          rawVal === null ||
          (typeof rawVal === "string" && rawVal.trim().length === 0)
            ? DEFAULT_UI_FONT
            : normalizeUiFontPreference(rawVal);
        if (!normalized) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid fontFamily "${String(rawVal)}": expected a preset (${VALID_UI_FONT_PRESETS.join(" | ")}) or a valid font family name`,
            { key, value: rawVal },
          );
        }
        assertNoFollowCycle(
          normalized,
          normalizeCodeFontPreference(store.read().codeFontFamily) ??
            DEFAULT_CODE_FONT,
        );
        store.update((cur) => ({
          ...cur,
          fontFamily: normalized === DEFAULT_UI_FONT ? undefined : normalized,
        }));
        const payload = { ok: true, key: "fontFamily", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "codeFontFamily") {
        const normalized =
          rawVal === null ||
          (typeof rawVal === "string" && rawVal.trim().length === 0)
            ? DEFAULT_CODE_FONT
            : normalizeCodeFontPreference(rawVal);
        if (!normalized) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid codeFontFamily "${String(rawVal)}": expected a preset (${VALID_CODE_FONT_PRESETS.join(" | ")}) or a valid font family name`,
            { key, value: rawVal },
          );
        }
        assertNoFollowCycle(
          normalizeUiFontPreference(store.read().fontFamily) ?? DEFAULT_UI_FONT,
          normalized,
        );
        store.update((cur) => ({
          ...cur,
          codeFontFamily:
            normalized === DEFAULT_CODE_FONT ? undefined : normalized,
        }));
        const payload = { ok: true, key: "codeFontFamily", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "showTurnMetrics") {
        const normalized =
          typeof rawVal === "boolean"
            ? rawVal
            : typeof rawVal === "string" &&
                (rawVal.trim().toLowerCase() === "true" ||
                  rawVal.trim().toLowerCase() === "1" ||
                  rawVal.trim().toLowerCase() === "on")
              ? true
              : typeof rawVal === "string" &&
                  (rawVal.trim().toLowerCase() === "false" ||
                    rawVal.trim().toLowerCase() === "0" ||
                    rawVal.trim().toLowerCase() === "off")
                ? false
                : undefined;
        if (normalized === undefined) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid showTurnMetrics "${String(rawVal)}": expected boolean (true | false)`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          showTurnMetrics: normalized === true ? undefined : false,
        }));
        const payload = { ok: true, key: "showTurnMetrics", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "compactStream") {
        const normalized =
          typeof rawVal === "boolean"
            ? rawVal
            : typeof rawVal === "string" &&
                (rawVal.trim().toLowerCase() === "true" ||
                  rawVal.trim().toLowerCase() === "1" ||
                  rawVal.trim().toLowerCase() === "on")
              ? true
              : typeof rawVal === "string" &&
                  (rawVal.trim().toLowerCase() === "false" ||
                    rawVal.trim().toLowerCase() === "0" ||
                    rawVal.trim().toLowerCase() === "off")
                ? false
                : undefined;
        if (normalized === undefined) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid compactStream "${String(rawVal)}": expected boolean (true | false)`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          compactStream: normalized === true ? undefined : false,
        }));
        const payload = { ok: true, key: "compactStream", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "secretaryWidth") {
        if (rawVal === null || rawVal === "") {
          store.update((cur) => ({ ...cur, secretaryWidth: undefined }));
          const payload = {
            ok: true,
            key: "secretaryWidth",
            value: DEFAULT_SECRETARY_WIDTH,
            unset: true,
          };
          ctx.kernel.events.emit("config.updated", payload);
          return payload;
        }
        const normalized = normalizeSecretaryWidth(rawVal);
        if (normalized === undefined) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid secretaryWidth "${String(rawVal)}": expected finite number (${MIN_SECRETARY_WIDTH}-${MAX_SECRETARY_WIDTH})`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          secretaryWidth:
            normalized === DEFAULT_SECRETARY_WIDTH ? undefined : normalized,
        }));
        const payload = { ok: true, key: "secretaryWidth", value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "topbar") {
        let candidate: unknown = rawVal;
        if (typeof rawVal === "string" && rawVal.trim()) {
          try {
            candidate = JSON.parse(rawVal);
          } catch {
            // Falls through to the shape error below.
          }
        }
        const reset = candidate === null || candidate === "";
        const normalized = reset ? undefined : normalizeTopbarConfig(candidate);
        if (!reset && !normalized) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            'Invalid topbar: expected {"bar": [ids], "menu": [ids]}, or null for the default layout',
            { key, value: rawVal },
          );
        }
        const next =
          normalized && normalized.bar.length + normalized.menu.length > 0
            ? normalized
            : undefined;
        store.update((cur) => ({ ...cur, topbar: next }));
        const payload = { ok: true, key: "topbar", value: next ?? null };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "openIn.defaultApp") {
        if (rawVal === null || rawVal === "") {
          const updated = ctx.openIn.setDefaultAppId(null);
          const payload = {
            ok: true,
            key: "openIn.defaultApp",
            value: null,
            defaultAppId: updated.defaultAppId,
          };
          ctx.kernel.events.emit("config.updated", payload);
          return payload;
        }
        if (typeof rawVal !== "string") {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            'Config key "openIn.defaultApp" requires a string application ID or null',
            { key, value: rawVal },
          );
        }
        const updated = ctx.openIn.setDefaultAppId(rawVal);
        const payload = {
          ok: true,
          key: "openIn.defaultApp",
          value: updated.configuredAppId ?? null,
          defaultAppId: updated.defaultAppId,
        };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }
      if (
        key === "worktree.cleanup.onDispose" ||
        key === "worktree.cleanup.onArchive" ||
        key === "worktree.cleanup.deleteBranch"
      ) {
        const normalized =
          typeof rawVal === "boolean"
            ? rawVal
            : typeof rawVal === "string" &&
                (rawVal.trim().toLowerCase() === "true" ||
                  rawVal.trim().toLowerCase() === "1" ||
                  rawVal.trim().toLowerCase() === "on")
              ? true
              : typeof rawVal === "string" &&
                  (rawVal.trim().toLowerCase() === "false" ||
                    rawVal.trim().toLowerCase() === "0" ||
                    rawVal.trim().toLowerCase() === "off")
                ? false
                : undefined;
        if (normalized === undefined) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid ${key} "${String(rawVal)}": expected boolean (true | false)`,
            { key, value: rawVal },
          );
        }
        const field =
          key === "worktree.cleanup.onDispose"
            ? "onDispose"
            : key === "worktree.cleanup.onArchive"
              ? "onArchive"
              : "deleteBranch";
        const defaultVal =
          field === "onDispose"
            ? DEFAULT_WORKTREE_CLEANUP_ON_DISPOSE
            : field === "onArchive"
              ? DEFAULT_WORKTREE_CLEANUP_ON_ARCHIVE
              : DEFAULT_WORKTREE_CLEANUP_DELETE_BRANCH;
        store.update((cur) => {
          const nextCleanup = {
            ...(cur.worktree?.cleanup ?? {}),
            [field]: normalized === defaultVal ? undefined : normalized,
          };
          const hasAny = Object.values(nextCleanup).some((v) => v !== undefined);
          return {
            ...cur,
            worktree: hasAny ? { ...cur.worktree, cleanup: nextCleanup } : undefined,
          };
        });
        const payload = { ok: true, key, value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "worktree.cleanup.archivedDays") {
        const parsed =
          typeof rawVal === "number"
            ? rawVal
            : typeof rawVal === "string" && rawVal.trim().length > 0
              ? Number(rawVal.trim())
              : NaN;
        if (
          !Number.isInteger(parsed) ||
          parsed < 0 ||
          parsed > MAX_WORKTREE_CLEANUP_ARCHIVED_DAYS
        ) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid worktree.cleanup.archivedDays "${String(rawVal)}": expected integer between 0 and ${MAX_WORKTREE_CLEANUP_ARCHIVED_DAYS}`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => {
          const nextCleanup = {
            ...(cur.worktree?.cleanup ?? {}),
            archivedDays:
              parsed === DEFAULT_WORKTREE_CLEANUP_ARCHIVED_DAYS
                ? undefined
                : parsed,
          };
          const hasAny = Object.values(nextCleanup).some((v) => v !== undefined);
          return {
            ...cur,
            worktree: hasAny ? { ...cur.worktree, cleanup: nextCleanup } : undefined,
          };
        });
        const payload = { ok: true, key, value: parsed };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "defaultUseWorktree") {
        const normalized =
          typeof rawVal === "boolean"
            ? rawVal
            : typeof rawVal === "string" &&
                (rawVal.trim().toLowerCase() === "true" ||
                  rawVal.trim().toLowerCase() === "1" ||
                  rawVal.trim().toLowerCase() === "on")
              ? true
              : typeof rawVal === "string" &&
                  (rawVal.trim().toLowerCase() === "false" ||
                    rawVal.trim().toLowerCase() === "0" ||
                    rawVal.trim().toLowerCase() === "off")
                ? false
                : undefined;
        if (normalized === undefined) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid defaultUseWorktree "${String(rawVal)}": expected boolean (true | false)`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          defaultUseWorktree: normalized === true ? undefined : false,
        }));
        const payload = {
          ok: true,
          key: "defaultUseWorktree",
          value: normalized,
        };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "worktreeDir") {
        if (rawVal !== null && typeof rawVal !== "string") {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            'Config key "worktreeDir" requires a string value',
            { key },
          );
        }
        const trimmed = typeof rawVal === "string" ? rawVal.trim() : "";
        const resolved = trimmed
          ? path.resolve(
              path.isAbsolute(expandHomePath(trimmed))
                ? expandHomePath(trimmed)
                : path.join(os.homedir(), expandHomePath(trimmed)),
            )
          : DEFAULT_WORKTREE_DIR;
        const isDefault =
          !trimmed ||
          path.resolve(resolved) === path.resolve(DEFAULT_WORKTREE_DIR);
        store.update((cur) => ({
          ...cur,
          worktreeDir: isDefault ? undefined : trimmed,
        }));
        const payload = {
          ok: true,
          key: "worktreeDir",
          value: resolved,
          defaultValue: DEFAULT_WORKTREE_DIR,
          customized: !isDefault,
        };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "permissionMode") {
        if (!isValidPermissionMode(rawVal)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid permissionMode "${String(rawVal)}": expected review | default | auto | turbo`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({ ...cur, permissionMode: rawVal }));
        await ctx.sessions.syncDefaultPermissionMode(rawVal);
        const payload = { ok: true, key, value: rawVal };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "thinkingLevel") {
        const normalizedLvl =
          typeof rawVal === "string" ? rawVal.trim().toLowerCase() : rawVal;
        if (!isValidThinkingLevel(normalizedLvl)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid thinkingLevel "${String(rawVal)}": expected ${VALID_THINKING_LEVELS.join(" | ")}`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({ ...cur, thinkingLevel: normalizedLvl }));
        await ctx.sessions.syncThinkingPreferences();
        const payload = { ok: true, key, value: normalizedLvl };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "reasoningLevels" || key === "models.reasoningLevels") {
        let parsedMap: Record<string, unknown>;
        if (isRecord(rawVal)) {
          parsedMap = rawVal;
        } else if (typeof rawVal === "string") {
          try {
            const obj = JSON.parse(rawVal) as unknown;
            if (!isRecord(obj)) throw new Error("Expected object");
            parsedMap = obj;
          } catch {
            throw new AppError(
              "INVALID_CONFIG_VALUE",
              -32602,
              `Config key "${key}" requires a JSON object mapping model refs to thinking levels`,
              { key },
            );
          }
        } else {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires an object mapping model refs to thinking levels`,
            { key },
          );
        }
        const cleaned: Record<string, ThinkingLevel> = {};
        for (const [mRef, lvl] of Object.entries(parsedMap)) {
          const k = mRef.trim();
          const v = typeof lvl === "string" ? lvl.trim().toLowerCase() : "";
          if (!k) continue;
          if (!isValidThinkingLevel(v)) {
            throw new AppError(
              "INVALID_CONFIG_VALUE",
              -32602,
              `Invalid thinking level "${String(lvl)}" for model "${k}"`,
              { key, model: k, value: lvl },
            );
          }
          cleaned[k] = v;
        }
        store.update((cur) => ({
          ...cur,
          models: {
            ...cur.models,
            reasoningLevels:
              Object.keys(cleaned).length > 0 ? cleaned : undefined,
          },
        }));
        await ctx.sessions.syncThinkingPreferences();
        const payload = { ok: true, key: "reasoningLevels", value: cleaned };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "defaultModel" || key === "models.defaultModel") {
        if (rawVal !== null && typeof rawVal !== "string") {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires a "provider/model" string (or empty to clear)`,
            { key, value: rawVal },
          );
        }
        const trimmed = (rawVal ?? "").trim();
        if (trimmed && !isModelRef(trimmed)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid defaultModel "${trimmed}": expected "provider/model"`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          models: { ...cur.models, defaultModel: trimmed || undefined },
        }));
        const payload = {
          ok: true,
          key: "defaultModel",
          value: trimmed || null,
        };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "stars" || key === "models.stars") {
        const stars = parseModelRefList(key, rawVal);
        store.update((cur) => ({
          ...cur,
          models: { ...cur.models, stars: stars.length > 0 ? stars : undefined },
        }));
        const payload = { ok: true, key: "stars", value: stars };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "runtime") {
        if (rawVal !== null && typeof rawVal !== "string") {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires a string value`,
            { key },
          );
        }
        const trimmed = typeof rawVal === "string" ? rawVal.trim() : "";
        if (trimmed.length === 0) {
          store.update((cur) => ({ ...cur, runtime: undefined }));
          const payload = { ok: true, key: "runtime", value: null };
          ctx.kernel.events.emit("config.updated", payload);
          return payload;
        }
        await ctx.runtimes.setGlobalRuntime(trimmed);
        return { ok: true, key: "runtime", value: trimmed };
      }

      if (key === "defaultCwd" || key === "systemPrompt") {
        if (rawVal !== null && typeof rawVal !== "string") {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires a string value`,
            { key },
          );
        }
        const trimmed = typeof rawVal === "string" ? rawVal.trim() : "";
        const normalized =
          key === "defaultCwd" && trimmed === "." ? "" : trimmed;
        store.update((cur) => ({
          ...cur,
          [key]: normalized.length > 0 ? normalized : undefined,
        }));
        const payload = { ok: true, key, value: normalized || null };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (
        key === "disabledProviders" ||
        key === "models.disabledProviders" ||
        key === "disabledModels" ||
        key === "models.disabledModels"
      ) {
        const isModelList = key === "disabledModels" || key === "models.disabledModels";
        const field = isModelList ? "disabledModels" : "disabledProviders";
        let list: string[];
        if (Array.isArray(rawVal) && rawVal.every((x) => typeof x === "string")) {
          list = rawVal.map((s) => s.trim()).filter(Boolean);
        } else if (typeof rawVal === "string") {
          const trimmed = rawVal.trim();
          if (trimmed.startsWith("[")) {
            try {
              const parsed = JSON.parse(trimmed) as unknown;
              if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
                throw new Error("Expected string array");
              }
              list = parsed.map((s) => s.trim()).filter(Boolean);
            } catch {
              throw new AppError(
                "INVALID_CONFIG_VALUE",
                -32602,
                `Config key "${key}" requires a JSON string array or comma-separated list`,
                { key },
              );
            }
          } else {
            list = trimmed ? trimmed.split(",").map((s) => s.trim()).filter(Boolean) : [];
          }
        } else {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires an array of ${isModelList ? "model references" : "provider IDs"}`,
            { key },
          );
        }
        store.update((cur) => ({
          ...cur,
          models: {
            ...cur.models,
            [field]: list,
          },
        }));
        if (isModelList) {
          ctx.kernel.events.emit("model.updated", { reason: "model.config" });
        } else {
          ctx.models.syncProviders();
        }
        const payload = { ok: true, key: field, value: list };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      const parseBool = (val: unknown): boolean => {
        if (typeof val === "boolean") return val;
        if (typeof val === "string") {
          const lower = val.trim().toLowerCase();
          if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") {
            return true;
          }
          if (lower === "false" || lower === "0" || lower === "no" || lower === "off") {
            return false;
          }
        }
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Config key "${key}" requires a boolean value`,
          { key, value: val },
        );
      };

      const parseNum = (val: unknown, min: number): number => {
        const n =
          typeof val === "number"
            ? val
            : typeof val === "string" && val.trim().length > 0
              ? Number(val)
              : Number.NaN;
        if (!Number.isFinite(n) || n < min) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires a number >= ${min}`,
            { key, value: val },
          );
        }
        return n;
      };

      if (key === "session.outcome.enabled") {
        const enabled = parseBool(rawVal);
        store.update((cur) => ({
          ...cur,
          session: { ...cur.session, outcome: { ...cur.session?.outcome, enabled } },
        }));
        const payload = { ok: true, key, value: enabled };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "session.stallMinutes") {
        const stallMinutes = parseNum(rawVal, 0.1);
        store.update((cur) => ({
          ...cur,
          session: { ...cur.session, stallMinutes },
        }));
        const payload = { ok: true, key, value: stallMinutes };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "session.autoResume") {
        const autoResume = parseBool(rawVal);
        store.update((cur) => ({
          ...cur,
          session: { ...cur.session, autoResume },
        }));
        const payload = { ok: true, key, value: autoResume };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "session.continueShortcut") {
        if (typeof rawVal !== "string") {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires a string value`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          session: { ...cur.session, continueShortcut: rawVal },
        }));
        const payload = { ok: true, key, value: rawVal };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "compaction.methodOrder") {
        const rawList = Array.isArray(rawVal)
          ? rawVal
          : typeof rawVal === "string"
            ? rawVal.split(",").map((s) => s.trim()).filter(Boolean)
            : null;
        if (!rawList || rawList.length === 0 || !rawList.every(isValidCompactionMethod)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires a non-empty list of ${VALID_COMPACTION_METHODS.join(" | ")}`,
            { key, value: rawVal },
          );
        }
        const deduped = Array.from(new Set(rawList));
        store.update((cur) => ({
          ...cur,
          compaction: { ...cur.compaction, methodOrder: deduped },
        }));
        const payload = { ok: true, key, value: deduped };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "compaction.shake.minResultChars") {
        const minResultChars = Math.floor(parseNum(rawVal, 100));
        store.update((cur) => ({
          ...cur,
          compaction: {
            ...cur.compaction,
            shake: { ...cur.compaction?.shake, minResultChars },
          },
        }));
        const payload = { ok: true, key, value: minResultChars };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "compaction.shake.keepRecentTurns") {
        const keepRecentTurns = Math.floor(parseNum(rawVal, 0));
        store.update((cur) => ({
          ...cur,
          compaction: {
            ...cur.compaction,
            shake: { ...cur.compaction?.shake, keepRecentTurns },
          },
        }));
        const payload = { ok: true, key, value: keepRecentTurns };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "compaction.smartShake.mode") {
        const normalized =
          typeof rawVal === "string" ? rawVal.trim().toLowerCase() : rawVal;
        if (!isValidSmartShakeMode(normalized)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires one of ${VALID_SMART_SHAKE_MODES.join(" | ")}`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          compaction: {
            ...cur.compaction,
            smartShake: { ...cur.compaction?.smartShake, mode: normalized },
          },
        }));
        const payload = { ok: true, key, value: normalized };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "promptCache.retention") {
        const retention = normalizePromptCacheRetention(rawVal);
        if (!retention) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires "short" ("5m") or "long" ("1h")`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          promptCache: { ...cur.promptCache, retention },
        }));
        const payload = { ok: true, key, value: retention };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "promptCache.warming") {
        const warming = parseBool(rawVal);
        store.update((cur) => ({
          ...cur,
          promptCache: { ...cur.promptCache, warming },
        }));
        const payload = { ok: true, key, value: warming };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "promptCache.idleMaxMinutes") {
        const parsed =
          typeof rawVal === "string" && rawVal.trim() !== ""
            ? Number(rawVal)
            : rawVal;
        if (!isValidPromptCacheIdleMaxMinutes(parsed)) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Config key "${key}" requires an integer between 0 and ${MAX_PROMPT_CACHE_IDLE_MAX_MINUTES}`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          promptCache: { ...cur.promptCache, idleMaxMinutes: parsed },
        }));
        const payload = { ok: true, key, value: parsed };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "notifications.enabled") {
        const enabled = parseBool(rawVal);
        store.update((cur) => ({
          ...cur,
          notifications: { ...cur.notifications, enabled },
        }));
        const payload = { ok: true, key, value: enabled };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "notifications.suppressWhenFocused") {
        const suppressWhenFocused = parseBool(rawVal);
        store.update((cur) => ({
          ...cur,
          notifications: { ...cur.notifications, suppressWhenFocused },
        }));
        const payload = { ok: true, key, value: suppressWhenFocused };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "notifications.mergeWindowSec") {
        const mergeWindowSec = parseNum(rawVal, 0);
        store.update((cur) => ({
          ...cur,
          notifications: { ...cur.notifications, mergeWindowSec },
        }));
        const payload = { ok: true, key, value: mergeWindowSec };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "automations.maxTokensPerDay") {
        if (rawVal === null || rawVal === "" || rawVal === "null") {
          store.update((cur) => {
            if (!cur.automations) return cur;
            const { maxTokensPerDay: _drop, ...remainingAutos } = cur.automations;
            if (Object.keys(remainingAutos).length === 0) {
              const { automations: _dropAutos, ...rest } = cur;
              return rest;
            }
            return { ...cur, automations: remainingAutos };
          });
          const payload = { ok: true, key, value: null };
          ctx.kernel.events.emit("config.updated", payload);
          return payload;
        }
        const n = typeof rawVal === "number" ? rawVal : Number(rawVal);
        if (!Number.isFinite(n) || n < 1) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid automations.maxTokensPerDay "${String(rawVal)}": expected positive integer or null`,
            { key, value: rawVal },
          );
        }
        const floored = Math.floor(n);
        store.update((cur) => ({
          ...cur,
          automations: { ...cur.automations, maxTokensPerDay: floored },
        }));
        const payload = { ok: true, key, value: floored };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "automations.budgetWeights") {
        if (rawVal === null || rawVal === "" || rawVal === "null") {
          store.update((cur) => {
            if (!cur.automations) return cur;
            const { budgetWeights: _drop, ...remainingAutos } = cur.automations;
            if (Object.keys(remainingAutos).length === 0) {
              const { automations: _dropAutos, ...rest } = cur;
              return rest;
            }
            return { ...cur, automations: remainingAutos };
          });
          const payload = {
            ok: true,
            key,
            value: { ...DEFAULT_AUTOMATION_BUDGET_WEIGHTS },
          };
          ctx.kernel.events.emit("config.updated", payload);
          return payload;
        }
        let parsed: unknown = rawVal;
        if (typeof rawVal === "string") {
          try {
            parsed = JSON.parse(rawVal);
          } catch {
            throw new AppError(
              "INVALID_CONFIG_VALUE",
              -32602,
              `Invalid automations.budgetWeights "${rawVal}": expected JSON object { cacheRead?, cacheWrite? } or null`,
              { key, value: rawVal },
            );
          }
        }
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid automations.budgetWeights: expected object { cacheRead?, cacheWrite? } or null`,
            { key, value: rawVal },
          );
        }
        const rec = parsed as Record<string, unknown>;
        const allowedKeys = new Set(["cacheRead", "cacheWrite"]);
        for (const k of Object.keys(rec)) {
          if (!allowedKeys.has(k)) {
            throw new AppError(
              "INVALID_CONFIG_VALUE",
              -32602,
              `Unknown automations.budgetWeights key "${k}": allowed keys are cacheRead, cacheWrite`,
              { key, field: k },
            );
          }
        }
        const nextWeights: { cacheRead?: number; cacheWrite?: number } = {};
        for (const field of ["cacheRead", "cacheWrite"] as const) {
          if (rec[field] === undefined || rec[field] === null) {
            continue;
          }
          const n = typeof rec[field] === "number" ? rec[field] : Number(rec[field]);
          if (!Number.isFinite(n) || n < 0) {
            throw new AppError(
              "INVALID_CONFIG_VALUE",
              -32602,
              `Invalid automations.budgetWeights.${field} "${String(rec[field])}": expected non-negative finite number`,
              { key, field, value: rec[field] },
            );
          }
          nextWeights[field] = n;
        }
        store.update((cur) => {
          const mergedWeights = {
            ...(cur.automations?.budgetWeights ?? {}),
            ...nextWeights,
          };
          if (rec.cacheRead === null) delete mergedWeights.cacheRead;
          if (rec.cacheWrite === null) delete mergedWeights.cacheWrite;
          if (Object.keys(mergedWeights).length === 0) {
            const { budgetWeights: _drop, ...remainingAutos } = cur.automations ?? {};
            if (Object.keys(remainingAutos).length === 0) {
              const { automations: _dropAutos, ...rest } = cur;
              return rest;
            }
            return { ...cur, automations: remainingAutos };
          }
          return {
            ...cur,
            automations: {
              ...cur.automations,
              budgetWeights: mergedWeights,
            },
          };
        });
        const resolved = resolveAutomationBudgetWeights(
          store.read().automations?.budgetWeights,
        );
        const payload = { ok: true, key, value: resolved };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (
        key === "automations.budgetWeights.cacheRead" ||
        key === "automations.budgetWeights.cacheWrite"
      ) {
        const field =
          key === "automations.budgetWeights.cacheRead"
            ? ("cacheRead" as const)
            : ("cacheWrite" as const);
        if (rawVal === null || rawVal === "" || rawVal === "null") {
          store.update((cur) => {
            const nextWeights = { ...(cur.automations?.budgetWeights ?? {}) };
            delete nextWeights[field];
            if (Object.keys(nextWeights).length === 0) {
              const { budgetWeights: _drop, ...remainingAutos } = cur.automations ?? {};
              if (Object.keys(remainingAutos).length === 0) {
                const { automations: _dropAutos, ...rest } = cur;
                return rest;
              }
              return { ...cur, automations: remainingAutos };
            }
            return {
              ...cur,
              automations: {
                ...cur.automations,
                budgetWeights: nextWeights,
              },
            };
          });
          const resolved = resolveAutomationBudgetWeights(
            store.read().automations?.budgetWeights,
          );
          const payload = { ok: true, key, value: resolved[field] };
          ctx.kernel.events.emit("config.updated", payload);
          return payload;
        }
        const n = typeof rawVal === "number" ? rawVal : Number(rawVal);
        if (!Number.isFinite(n) || n < 0) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid ${key} "${String(rawVal)}": expected non-negative finite number or null`,
            { key, value: rawVal },
          );
        }
        store.update((cur) => ({
          ...cur,
          automations: {
            ...cur.automations,
            budgetWeights: {
              ...(cur.automations?.budgetWeights ?? {}),
              [field]: n,
            },
          },
        }));
        const payload = { ok: true, key, value: n };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key === "notifications.sound") {
        const sound = parseBool(rawVal);
        store.update((cur) => ({
          ...cur,
          notifications: { ...cur.notifications, sound },
        }));
        const payload = { ok: true, key, value: sound };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      if (key.startsWith("notifications.events.")) {
        const evKey = key.slice("notifications.events.".length);
        const match = NOTIFICATION_EVENT_TYPES.find((t) => t === evKey);
        if (!match) {
          throw new AppError(
            "UNKNOWN_CONFIG_KEY",
            -32602,
            `Unknown notification event "${evKey}"`,
            { key },
          );
        }
        const enabled = parseBool(rawVal);
        store.update((cur) => ({
          ...cur,
          notifications: {
            ...cur.notifications,
            events: { ...cur.notifications?.events, [match]: enabled },
          },
        }));
        const payload = { ok: true, key, value: enabled };
        ctx.kernel.events.emit("config.updated", payload);
        return payload;
      }

      throw new AppError(
        "UNKNOWN_CONFIG_KEY",
        -32602,
        `Unknown config key "${key}"`,
        { key },
      );
    },
  });

  ctx.commands.register({
    id: "config.unset",
    domain: "config",
    action: "unset",
    kind: "command",
    description:
      "Remove a configuration key from the specified layer so it falls back to lower layers or defaults",
    positionalArgs: ["key"],
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: {
        key: { type: "string", description: "Configuration key to unset" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: SCOPE_PARAM_DESCRIPTION,
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: CWD_WRITE_PARAM_DESCRIPTION,
        },
      },
    },
    handler: (p, caller) => {
      const key = requireString(p, "key");
      const rawScope = parseOptionalScope(p.scope);
      const cwd = parseOptionalString(p.cwd);
      const unified = ctx.configService.isUnifiedKey(key);
      const resolvedScope =
        rawScope ??
        (unified && cwd ? ctx.configService.defaultWriteScope(key, cwd) : undefined);
      const scope = resolvedScope ?? "global";
      assertConfigKeyAllowedForCaller(
        "config.unset",
        key,
        resolvedScope,
        caller,
        ctx.devices.getRemoteConfig().scopes,
      );
      assertStorageConfigWriteAllowed(
        ctx,
        "unset",
        key,
        undefined,
        caller,
        parseOptionalString(p.invokerSessionId),
      );

      if (unified) {
        try {
          const result = ctx.configService.unset(key, { scope, cwd });
          ctx.kernel.events.emit("config.updated", {
            ok: true,
            key: result.key,
            unset: true,
            scope: result.scope,
            ...(cwd ? { cwd } : {}),
          });
          return result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes("Unknown configuration key")
            ? "UNKNOWN_CONFIG_KEY"
            : "INVALID_CONFIG_VALUE";
          throw new AppError(code, -32602, msg, { key, scope });
        }
      }

      if (scope !== "global") {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Config key "${key}" can only be unset in "global" scope`,
          { key, scope },
        );
      }
      const store = ctx.getConfigStore();
      const legacyKeys = [
        "theme",
        "colorTheme",
        "language",
        "fontSize",
        "autoScroll",
        "projectSortOrder",
        "fontFamily",
        "codeFontFamily",
        "showTurnMetrics",
        "compactStream",
        "secretaryWidth",
        "topbar",
        "defaultUseWorktree",
        "worktreeDir",
        "permissionMode",
        "thinkingLevel",
        "runtime",
        "defaultCwd",
        "systemPrompt",
      ] as const;
      if (
        key === "worktree.cleanup.onDispose" ||
        key === "worktree.cleanup.onArchive" ||
        key === "worktree.cleanup.archivedDays" ||
        key === "worktree.cleanup.deleteBranch"
      ) {
        const field = key.slice("worktree.cleanup.".length) as
          | "onDispose"
          | "onArchive"
          | "archivedDays"
          | "deleteBranch";
        store.update((cur) => {
          if (!cur.worktree?.cleanup) return cur;
          const nextCleanup = {
            ...cur.worktree.cleanup,
            [field]: undefined,
          };
          const hasAny = Object.values(nextCleanup).some((v) => v !== undefined);
          return {
            ...cur,
            worktree: hasAny ? { ...cur.worktree, cleanup: nextCleanup } : undefined,
          };
        });
        const payload = {
          ok: true,
          key,
          scope: "global",
          removed: true,
        };
        ctx.kernel.events.emit("config.updated", { ...payload, unset: true });
        return payload;
      }
      if (
        key === "defaultModel" ||
        key === "models.defaultModel" ||
        key === "stars" ||
        key === "models.stars"
      ) {
        const field = key.endsWith("stars") ? "stars" : "defaultModel";
        store.update((cur) =>
          cur.models
            ? { ...cur, models: { ...cur.models, [field]: undefined } }
            : cur,
        );
        const payload = { ok: true, key: field, scope: "global", removed: true };
        ctx.kernel.events.emit("config.updated", { ...payload, unset: true });
        return payload;
      }
      if (key === "openIn.defaultApp") {
        ctx.openIn.setDefaultAppId(null);
        const payload = {
          ok: true,
          key: "openIn.defaultApp",
          scope: "global",
          removed: true,
        };
        ctx.kernel.events.emit("config.updated", { ...payload, unset: true });
        return payload;
      }
      if ((legacyKeys as readonly string[]).includes(key)) {
        store.update((cur) => ({ ...cur, [key]: undefined }));
        const payload = { ok: true, key, scope: "global", removed: true };
        ctx.kernel.events.emit("config.updated", { ...payload, unset: true });
        return payload;
      }
      throw new AppError(
        "UNKNOWN_CONFIG_KEY",
        -32602,
        `Unknown config key "${key}"`,
        { key },
      );
    },
  });

  ctx.commands.register({
    id: "config.explain",
    domain: "config",
    action: "explain",
    kind: "query",
    description:
      "Show what a configuration key means, its effective value, the winning layer and every layer's file / 说明配置键的含义、生效值、来源层与各层文件",
    positionalArgs: ["key"],
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: {
        key: { type: "string", description: "Configuration key to explain (see `mira config keys`)" },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory for layered resolution",
        },
        role: {
          type: "string",
          description: "Optional agent role for role-overridable keys",
        },
      },
    },
    handler: (p) => {
      const key = requireString(p, "key");
      const cwd = parseOptionalString(p.cwd);
      const role = parseOptionalString(p.role);
      const memoryMeta =
        MEMORY_CONFIG_KEY_METADATA[key] ?? ctx.memory.providerOptionMetadata(key, cwd);
      if (memoryMeta) {
        const explained = ctx.memory.explainConfigKey(key.slice("memory.".length), cwd);
        return {
          key,
          ...explained,
          allowedScopes: memoryMeta.allowedScopes,
          roleOverridable: false,
          description: memoryMeta.description,
          ...(memoryMeta.values ? { values: memoryMeta.values } : {}),
          ...(memoryMeta.example !== undefined ? { example: memoryMeta.example } : {}),
          setCommand: configKeySetCommand(memoryMeta),
          diagnostics: [],
        };
      }
      if (ctx.configService.isUnifiedKey(key)) {
        try {
          return ctx.configService.explain(key, { cwd, role });
        } catch (err) {
          throw new AppError(
            "UNKNOWN_CONFIG_KEY",
            -32602,
            err instanceof Error ? err.message : `Unknown config key "${key}"`,
            { key },
          );
        }
      }
      // Basic provenance for legacy global keys
      const cfg = ctx.getConfigStore().read();
      const legacyMap: Record<string, { val: unknown; def: unknown }> = {
        theme: { val: cfg.theme, def: "system" },
        colorTheme: { val: cfg.colorTheme, def: "graphite" },
        language: { val: cfg.language, def: DEFAULT_LANGUAGE },
        fontSize: { val: cfg.fontSize, def: "default" },
        autoScroll: { val: cfg.autoScroll, def: true },
        projectSortOrder: { val: cfg.projectSortOrder, def: "manual" },
        fontFamily: { val: cfg.fontFamily, def: DEFAULT_UI_FONT },
        codeFontFamily: { val: cfg.codeFontFamily, def: DEFAULT_CODE_FONT },
        showTurnMetrics: { val: cfg.showTurnMetrics, def: true },
        compactStream: { val: cfg.compactStream, def: true },
        secretaryWidth: {
          val: cfg.secretaryWidth,
          def: DEFAULT_SECRETARY_WIDTH,
        },
        topbar: { val: cfg.topbar, def: null },
        defaultUseWorktree: { val: cfg.defaultUseWorktree, def: true },
        permissionMode: { val: cfg.permissionMode, def: "default" },
        thinkingLevel: { val: cfg.thinkingLevel, def: "medium" },
        worktreeDir: { val: cfg.worktreeDir, def: DEFAULT_WORKTREE_DIR },
        defaultCwd: { val: cfg.defaultCwd, def: null },
        systemPrompt: { val: cfg.systemPrompt, def: null },
        runtime: { val: cfg.runtime, def: null },
        defaultModel: { val: cfg.models?.defaultModel, def: null },
        "models.defaultModel": { val: cfg.models?.defaultModel, def: null },
        stars: { val: cfg.models?.stars, def: [] },
        "models.stars": { val: cfg.models?.stars, def: [] },
        "openIn.defaultApp": {
          val: cfg.openIn?.defaultApp,
          def: ctx.openIn.listTargetsSync().defaultAppId,
        },
        "worktree.cleanup.onDispose": {
          val: cfg.worktree?.cleanup?.onDispose,
          def: DEFAULT_WORKTREE_CLEANUP_ON_DISPOSE,
        },
        "worktree.cleanup.onArchive": {
          val: cfg.worktree?.cleanup?.onArchive,
          def: DEFAULT_WORKTREE_CLEANUP_ON_ARCHIVE,
        },
        "worktree.cleanup.archivedDays": {
          val: cfg.worktree?.cleanup?.archivedDays,
          def: DEFAULT_WORKTREE_CLEANUP_ARCHIVED_DAYS,
        },
        "worktree.cleanup.deleteBranch": {
          val: cfg.worktree?.cleanup?.deleteBranch,
          def: DEFAULT_WORKTREE_CLEANUP_DELETE_BRANCH,
        },
      };
      const entry = legacyMap[key];
      if (!entry) {
        throw new AppError(
          "UNKNOWN_CONFIG_KEY",
          -32602,
          `Unknown config key "${key}"`,
          { key },
        );
      }
      const definedInGlobal = entry.val !== undefined;
      return {
        key,
        value: definedInGlobal ? entry.val : entry.def,
        source: definedInGlobal ? "global" : "default",
        defaultValue: entry.def,
        allowedScopes: ["global"],
        roleOverridable: false,
        layers: [
          { layer: "default", defined: true, value: entry.def, filePath: "(built-in defaults)" },
          {
            layer: "global",
            defined: definedInGlobal,
            ...(definedInGlobal ? { value: entry.val } : {}),
            filePath: ctx.getConfigStore().filePath,
          },
        ],
        diagnostics: [],
      };
    },
  });

  ctx.commands.register({
    id: "config.keys",
    domain: "config",
    action: "keys",
    kind: "query",
    description:
      "List configuration keys with their meaning, allowed values, writable layers and the command that sets them / 列出配置键及其含义、可选值、可写层与设置命令",
    inputSchema: {
      type: "object",
      properties: {
        prefix: {
          type: "string",
          description: "Only keys starting with this prefix, e.g. team.guard / 只列此前缀的键，如 team.guard",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["keys"],
      properties: {
        keys: { type: "array", items: { type: "object" } },
      },
    },
    handler: (p) => {
      const prefix = parseOptionalString(p.prefix);
      return {
        keys: listConfigKeyMetadata(prefix).map((meta) => ({
          key: meta.key,
          description: meta.description,
          ...(meta.values ? { values: meta.values } : {}),
          ...(meta.example !== undefined ? { example: meta.example } : {}),
          allowedScopes: meta.allowedScopes,
          ...(meta.roleOverridable ? { roleOverridable: true } : {}),
          setCommand: configKeySetCommand(meta),
        })),
      };
    },
  });

  const loadDoctorModelCatalogContext = async (
    cwds: readonly (string | undefined)[],
    leadScopeCwd?: string,
  ): Promise<{
    readonly availableModels: readonly string[];
    readonly resolvedGroupModels: Readonly<Record<string, string | undefined>>;
    readonly checkDefaultModel: boolean;
    readonly availableLeadCandidateCount?: number;
  }> => {
    const listed = await ctx.models
      .listModels({ includeUnavailable: false })
      .catch(() => []);
    const availableModels: string[] = [];
    const seen = new Set<string>();
    for (const m of listed) {
      if (m.available === false || m.stale === true) continue;
      if (ctx.models.isModelBlocked?.(m.provider, m.id) === true) continue;
      const spec = (m.ref || `${m.provider}/${m.id}`).trim();
      if (!spec || seen.has(spec)) continue;
      seen.add(spec);
      availableModels.push(spec);
    }

    const specsToResolve = new Set<string>(availableModels);
    for (const targetCwd of cwds) {
      const eff = ctx.configService.getEffectiveConfig(targetCwd);
      for (const vm of eff.team.verifier.models ?? []) {
        if (vm.trim()) specsToResolve.add(vm.trim());
      }
      for (const entry of Object.values(eff.modelRoles ?? {})) {
        const rm = typeof entry?.model === "string" ? entry.model.trim() : "";
        if (rm && rm.includes("/")) specsToResolve.add(rm);
      }
    }

    const resolvedGroupModels: Record<string, string | undefined> = {};
    for (const rawSpec of specsToResolve) {
      const clean = rawSpec.replace(/:(auto|none|minimal|low|medium|high|xhigh)$/i, "");
      if (vendorOf(clean)) continue;
      const ref = parseModelStringToRef(clean);
      if (!ref || typeof ctx.models.resolveModelTarget !== "function") continue;
      const target = await ctx.models.resolveModelTarget(ref).catch(() => undefined);
      if (target) {
        resolvedGroupModels[rawSpec] = target;
        resolvedGroupModels[clean] = target;
      }
    }

    const leadScopeEff = ctx.configService.getEffectiveConfig(leadScopeCwd);
    const hasConfiguredLeadCandidates =
      (leadScopeEff.session.leadCandidates?.length ?? 0) > 0;
    const hasRuntime =
      typeof ctx.models.listRuntimes === "function" &&
      ctx.models.listRuntimes().length > 0;
    const checkDefaultModel = hasRuntime || hasConfiguredLeadCandidates;
    let availableLeadCandidateCount: number | undefined;
    if (checkDefaultModel && typeof ctx.models.getLeadCandidates === "function") {
      const leadView = await ctx.models
        .getLeadCandidates(leadScopeCwd)
        .catch(() => undefined);
      if (leadView) {
        availableLeadCandidateCount = leadView.candidates.filter(
          (c) =>
            c.enabled !== false &&
            (c.available || Boolean(c.fallbacks?.some((fb) => fb.available))),
        ).length;
      }
    }

    return {
      availableModels,
      resolvedGroupModels,
      checkDefaultModel,
      ...(availableLeadCandidateCount !== undefined
        ? { availableLeadCandidateCount }
        : {}),
    };
  };

  ctx.commands.register({
    id: "config.doctor",
    domain: "config",
    action: "doctor",
    kind: "query",
    description:
      "Validate configuration files across layers and report deprecated, unknown, invalid, or out-of-scope entries",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory to include project/local layers",
        },
        all: {
          type: "boolean",
          description:
            "Inspect global configuration plus every registered workspace project",
        },
      },
    },
    handler: async (p) => {
      const cwd = parseOptionalString(p.cwd);
      const all = typeof p.all === "boolean" ? p.all : false;
      if (!all) {
        const modelCtx = await loadDoctorModelCatalogContext([cwd], cwd);
        return ctx.configService.doctor({
          cwd,
          ...modelCtx,
        });
      }
      const workspaces = await ctx.listWorkspaces();
      const workspacePaths = workspaces.map((w) => w.path);
      const modelCtx = await loadDoctorModelCatalogContext(
        [undefined, cwd, ...workspacePaths],
        undefined,
      );
      return ctx.configService.doctor({
        cwd,
        all: true,
        workspacePaths,
        ...modelCtx,
      });
    },
  });

  ctx.commands.register({
    id: "config.doctor.fix",
    domain: "config",
    action: "doctor.fix",
    kind: "command",
    description:
      "Apply deterministic migrations for deprecated configuration keys with timestamped backups",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory to include project/local layers",
        },
        all: {
          type: "boolean",
          description:
            "Inspect and migrate global configuration plus every registered workspace project",
        },
        dryRun: {
          type: "boolean",
          description:
            "Preview planned migrations without modifying files or creating backups",
        },
      },
    },
    handler: async (p) => {
      const cwd = parseOptionalString(p.cwd);
      const all = typeof p.all === "boolean" ? p.all : false;
      const dryRun = typeof p.dryRun === "boolean" ? p.dryRun : false;
      const workspaces = all ? await ctx.listWorkspaces() : [];
      const workspacePaths = workspaces.map((w) => w.path);
      const modelCtx = await loadDoctorModelCatalogContext(
        all ? [undefined, cwd, ...workspacePaths] : [cwd],
        all ? undefined : cwd,
      );
      const result = ctx.configService.doctorFix({
        cwd,
        all,
        dryRun,
        ...(all ? { workspacePaths } : {}),
        ...modelCtx,
      });
      if (!dryRun && result.actionCount > 0) {
        if (result.changedFiles.includes(ctx.configService.globalConfigPath)) {
          ctx.getConfigStore().invalidateCache();
        }
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          doctorFix: true,
          scope: all ? "all" : cwd ? "project" : "global",
          changedFiles: result.changedFiles,
          ...(cwd ? { cwd } : {}),
        });
      }
      return result;
    },
  });

  ctx.commands.register({
    id: "config.section",
    domain: "config",
    action: "section",
    kind: "query",
    description:
      "Inspect all keys, effective values, source layers, and diagnostics for a configuration namespace",
    positionalArgs: ["namespace"],
    inputSchema: {
      type: "object",
      required: ["namespace"],
      properties: {
        namespace: {
          type: "string",
          enum: [...UNIFIED_NAMESPACE_ROOTS],
          description: "Configuration namespace",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory for layered resolution",
        },
      },
    },
    handler: (p) => {
      const ns = requireString(p, "namespace");
      if (!(UNIFIED_NAMESPACE_ROOTS as readonly string[]).includes(ns)) {
        throw new AppError(
          "UNKNOWN_CONFIG_KEY",
          -32602,
          `Unknown config namespace "${ns}". Valid namespaces: ${UNIFIED_NAMESPACE_ROOTS.join(", ")}`,
          { namespace: ns },
        );
      }
      const cwd = parseOptionalString(p.cwd);
      return ctx.configService.getSectionOverview(
        ns as UnifiedNamespaceRoot,
        cwd,
      );
    },
  });

  // ------------------------------------------------------------------
  // Prompt templates (prompts.list | show | reset)
  // ------------------------------------------------------------------

  ctx.commands.register({
    id: "prompts.list",
    domain: "prompts",
    action: "list",
    kind: "query",
    description:
      "List built-in prompt templates and show whether each is overridden in global or project scope",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory to check project prompt overrides",
        },
      },
    },
    handler: (p) => {
      const cwd = parseOptionalString(p.cwd);
      return ctx.prompts.list(cwd);
    },
  });

  ctx.commands.register({
    id: "prompts.show",
    domain: "prompts",
    action: "show",
    kind: "query",
    description: "Show the active content and source of a prompt template",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          enum: [...PROMPT_TEMPLATE_IDS],
          description: "Prompt template identifier",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory for project-level overrides",
        },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      const cwd = parseOptionalString(p.cwd);
      try {
        return ctx.prompts.show(id, cwd);
      } catch (err) {
        throw new AppError(
          "UNKNOWN_CONFIG_KEY",
          -32602,
          err instanceof Error ? err.message : String(err),
          { id },
        );
      }
    },
  });

  ctx.commands.register({
    id: "prompts.reset",
    domain: "prompts",
    action: "reset",
    kind: "command",
    description:
      "Remove custom markdown override files for a prompt template to restore defaults",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          enum: [...PROMPT_TEMPLATE_IDS],
          description: "Prompt template identifier",
        },
        scope: {
          type: "string",
          enum: ["global", "project"],
          description:
            "Optional scope to reset (global | project); omit to reset both",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Project directory (required when scope is project)",
        },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      const cwd = parseOptionalString(p.cwd);
      const rawScope = p.scope;
      let scope: "global" | "project" | undefined;
      if (rawScope !== undefined && rawScope !== null && rawScope !== "") {
        if (rawScope !== "global" && rawScope !== "project") {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid prompt reset scope "${String(rawScope)}": expected global | project`,
            { scope: rawScope },
          );
        }
        scope = rawScope;
      }
      try {
        return ctx.prompts.reset(id, { scope, cwd });
      } catch (err) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          err instanceof Error ? err.message : String(err),
          { id, scope },
        );
      }
    },
  });

  // ------------------------------------------------------------------
  // Keybindings (keybindings.list | get | set | reset)
  // ------------------------------------------------------------------

  ctx.commands.register({
    id: "keybindings.list",
    domain: "keybindings",
    action: "list",
    kind: "query",
    description: "List configurable keyboard shortcuts and their active bindings",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", format: "local-path", description: "Optional project directory" },
      },
    },
    handler: (p) => ctx.keybindings.list(parseOptionalString(p.cwd)),
  });

  ctx.commands.register({
    id: "keybindings.get",
    domain: "keybindings",
    action: "get",
    kind: "query",
    description: "Get the active binding for a keyboard shortcut action",
    positionalArgs: ["action"],
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [...KEYBINDING_ACTIONS],
          description: "Keybinding action identifier",
        },
        cwd: { type: "string", format: "local-path", description: "Optional project directory" },
      },
    },
    handler: (p) => {
      const action = requireString(p, "action");
      try {
        return ctx.keybindings.get(action, parseOptionalString(p.cwd));
      } catch (err) {
        throw new AppError(
          "UNKNOWN_CONFIG_KEY",
          -32602,
          err instanceof Error ? err.message : String(err),
          { action },
        );
      }
    },
  });

  ctx.commands.register({
    id: "keybindings.set",
    domain: "keybindings",
    action: "set",
    kind: "command",
    description: "Update a keyboard shortcut binding in global configuration",
    positionalArgs: ["action", "binding"],
    inputSchema: {
      type: "object",
      required: ["action", "binding"],
      properties: {
        action: {
          type: "string",
          enum: [...KEYBINDING_ACTIONS],
          description: "Keybinding action identifier",
        },
        binding: {
          type: "string",
          description: "Shortcut string (e.g. Alt+A, Mod+P, Ctrl+R, Shift+Tab)",
        },
      },
    },
    handler: (p) => {
      const action = requireString(p, "action");
      const binding = requireString(p, "binding");
      try {
        const res = ctx.keybindings.set(action, binding);
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: `keybindings.${action}`,
          value: res.binding,
          scope: "global",
        });
        return res;
      } catch (err) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          err instanceof Error ? err.message : String(err),
          { action, binding },
        );
      }
    },
  });

  ctx.commands.register({
    id: "keybindings.reset",
    domain: "keybindings",
    action: "reset",
    kind: "command",
    description: "Reset a keyboard shortcut binding to its built-in default",
    positionalArgs: ["action"],
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [...KEYBINDING_ACTIONS],
          description: "Keybinding action identifier",
        },
      },
    },
    handler: (p) => {
      const action = requireString(p, "action");
      try {
        const res = ctx.keybindings.reset(action);
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: `keybindings.${action}`,
          value: res.binding,
          scope: "global",
          unset: true,
        });
        return res;
      } catch (err) {
        throw new AppError(
          "UNKNOWN_CONFIG_KEY",
          -32602,
          err instanceof Error ? err.message : String(err),
          { action },
        );
      }
    },
  });

  ctx.commands.register({
    id: "theme.list",
    domain: "theme",
    action: "list",
    kind: "query",
    description: "List built-in color themes and available skins, and mark the active selection",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => {
      const cfg = ctx.getConfigStore().read();
      const activeId = isValidColorTheme(cfg.colorTheme)
        ? cfg.colorTheme
        : "graphite";
      const mode = isValidThemeMode(cfg.theme) ? cfg.theme : "system";
      const text = (value: SkinText | undefined) =>
        typeof value === "object" ? (value.en ?? value.zh ?? "") : (value ?? "");
      return [
        ...BUILTIN_COLOR_THEMES,
        ...ctx.skins.list().map(({ pluginId, manifest }) => ({
          id: manifest.id,
          name: text(manifest.name),
          description: text(manifest.description),
          pluginId,
          skin: manifest,
        })),
      ].map((item) => ({
        ...item,
        active: item.id === activeId,
        status: item.id === activeId ? `active (${mode})` : "available",
      }));
    },
  });

  ctx.commands.register({
    id: "theme.asset",
    domain: "theme",
    action: "asset",
    kind: "query",
    description: "Read an image that a skin refers to, as a data URL",
    positionalArgs: ["id", "path"],
    inputSchema: {
      type: "object",
      required: ["id", "path"],
      properties: {
        id: { type: "string", description: "Skin ID" },
        path: { type: "string", description: "Image path from the skin manifest" },
      },
    },
    outputSchema: {
      type: "object",
      required: ["dataUrl"],
      properties: { dataUrl: { type: "string" } },
    },
    handler: (p) => ctx.skins.asset(requireString(p, "id"), requireString(p, "path")),
  });

  ctx.commands.register({
    id: "skin.check",
    domain: "skin",
    action: "check",
    kind: "query",
    description: "Find problems in a skin, or in every skin: the field, the file and how to fix it",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Skin ID; leave out to check all" } },
    },
    outputSchema: { type: "object", required: ["checked", "problems"] },
    handler: (p) => ctx.skins.check(typeof p.id === "string" ? p.id : undefined),
  });

  ctx.commands.register({
    id: "theme.get",
    domain: "theme",
    action: "get",
    kind: "query",
    description: "Get the active color theme preset and appearance mode",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      required: ["colorTheme", "mode"],
      properties: {
        colorTheme: { type: "string" },
        mode: { type: "string", enum: VALID_THEME_MODES },
      },
    },
    handler: () => {
      const cfg = ctx.getConfigStore().read();
      return {
        colorTheme: isValidColorTheme(cfg.colorTheme)
          ? cfg.colorTheme
          : "graphite",
        mode: isValidThemeMode(cfg.theme) ? cfg.theme : "system",
      };
    },
  });

  ctx.commands.register({
    id: "theme.set",
    domain: "theme",
    action: "set",
    kind: "command",
    description: "Set the color theme or skin and/or the appearance mode",
    positionalArgs: ["colorTheme"],
    inputSchema: {
      type: "object",
      properties: {
        colorTheme: {
          type: "string",
          description: `Built-in color theme (${VALID_COLOR_THEMES.join(" | ")}) or skin ID`,
        },
        mode: {
          type: "string",
          enum: VALID_THEME_MODES,
          description: `Appearance mode (${VALID_THEME_MODES.join(" | ")})`,
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "colorTheme", "mode"],
      properties: {
        ok: { type: "boolean" },
        colorTheme: { type: "string" },
        mode: { type: "string", enum: VALID_THEME_MODES },
      },
    },
    handler: (p) => {
      const rawColor =
        typeof p.colorTheme === "string"
          ? p.colorTheme.trim().toLowerCase()
          : p.colorTheme;
      const rawMode =
        typeof p.mode === "string" ? p.mode.trim().toLowerCase() : p.mode;
      if (rawColor === undefined && rawMode === undefined) {
        throw new RpcParamError(
          'Provide at least one of "colorTheme" or "--mode"',
        );
      }
      if (
        rawColor !== undefined &&
        (!isValidColorTheme(rawColor) || !ctx.skins.has(rawColor))
      ) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Invalid colorTheme "${String(p.colorTheme)}": expected ${VALID_COLOR_THEMES.join(" | ")} or an available skin`,
          { key: "colorTheme", value: p.colorTheme },
        );
      }
      if (rawMode !== undefined && !isValidThemeMode(rawMode)) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Invalid theme mode "${String(p.mode)}": expected ${VALID_THEME_MODES.join(" | ")}`,
          { key: "theme", value: p.mode },
        );
      }
      const store = ctx.getConfigStore();
      const updated = store.update((cur) => ({
        ...cur,
        ...(rawColor !== undefined ? { colorTheme: rawColor } : {}),
        ...(rawMode !== undefined ? { theme: rawMode } : {}),
      }));
      const finalColor = isValidColorTheme(updated.colorTheme)
        ? updated.colorTheme
        : "graphite";
      const finalMode = isValidThemeMode(updated.theme)
        ? updated.theme
        : "system";
      if (rawColor !== undefined) {
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: "colorTheme",
          value: finalColor,
        });
      }
      if (rawMode !== undefined) {
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: "theme",
          value: finalMode,
        });
      }
      return { ok: true, colorTheme: finalColor, mode: finalMode };
    },
  });

  ctx.commands.register({
    id: "font.list",
    domain: "font",
    action: "list",
    kind: "query",
    description:
      "List built-in UI and code font presets and mark the active selection",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => {
      const cfg = ctx.getConfigStore().read();
      const activeUi =
        normalizeUiFontPreference(cfg.fontFamily) ?? DEFAULT_UI_FONT;
      const activeCode =
        normalizeCodeFontPreference(cfg.codeFontFamily) ?? DEFAULT_CODE_FONT;
      const uiItems = BUILTIN_UI_FONTS.map((item) => ({
        kind: "ui",
        ...item,
        active: item.id === activeUi,
        status: item.id === activeUi ? "active" : "available",
      }));
      const codeItems = BUILTIN_CODE_FONTS.map((item) => ({
        kind: "code",
        ...item,
        active: item.id === activeCode,
        status: item.id === activeCode ? "active" : "available",
      }));
      return [...uiItems, ...codeItems];
    },
  });

  ctx.commands.register({
    id: "font.get",
    domain: "font",
    action: "get",
    kind: "query",
    description: "Get the active UI font and code font preferences",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      required: ["fontFamily", "codeFontFamily"],
      properties: {
        fontFamily: { type: "string" },
        codeFontFamily: { type: "string" },
      },
    },
    handler: () => {
      const cfg = ctx.getConfigStore().read();
      return {
        fontFamily:
          normalizeUiFontPreference(cfg.fontFamily) ?? DEFAULT_UI_FONT,
        codeFontFamily:
          normalizeCodeFontPreference(cfg.codeFontFamily) ?? DEFAULT_CODE_FONT,
      };
    },
  });

  ctx.commands.register({
    id: "font.system",
    domain: "font",
    action: "system",
    kind: "query",
    description: "List font families installed on this computer",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array", items: { type: "string" } },
    handler: async () => {
      systemFontFamiliesCache ??= loadSystemFontFamilies().catch((err) => {
        systemFontFamiliesCache = undefined;
        throw new AppError(
          "FONT_ENUMERATION_FAILED",
          -32603,
          `Failed to list system fonts: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      return systemFontFamiliesCache;
    },
  });

  ctx.commands.register({
    id: "font.set",
    domain: "font",
    action: "set",
    kind: "command",
    description:
      "Set the UI font and/or code font (built-in preset or custom system font name)",
    positionalArgs: ["fontFamily"],
    inputSchema: {
      type: "object",
      properties: {
        fontFamily: {
          type: "string",
          description: `UI font preset (${VALID_UI_FONT_PRESETS.join(" | ")}) or custom font family name`,
        },
        codeFontFamily: {
          type: "string",
          description: `Code font preset (${VALID_CODE_FONT_PRESETS.join(" | ")}) or custom monospace font name`,
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "fontFamily", "codeFontFamily"],
      properties: {
        ok: { type: "boolean" },
        fontFamily: { type: "string" },
        codeFontFamily: { type: "string" },
      },
    },
    handler: (p) => {
      if (p.fontFamily === undefined && p.codeFontFamily === undefined) {
        throw new RpcParamError(
          'Provide at least one of "fontFamily" or "--code-font-family"',
        );
      }
      let nextUi: string | undefined;
      if (p.fontFamily !== undefined) {
        nextUi =
          p.fontFamily === null ||
          (typeof p.fontFamily === "string" && p.fontFamily.trim().length === 0)
            ? DEFAULT_UI_FONT
            : normalizeUiFontPreference(p.fontFamily);
        if (!nextUi) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid fontFamily "${String(p.fontFamily)}"`,
            { key: "fontFamily", value: p.fontFamily },
          );
        }
      }
      let nextCode: string | undefined;
      if (p.codeFontFamily !== undefined) {
        nextCode =
          p.codeFontFamily === null ||
          (typeof p.codeFontFamily === "string" &&
            p.codeFontFamily.trim().length === 0)
            ? DEFAULT_CODE_FONT
            : normalizeCodeFontPreference(p.codeFontFamily);
        if (!nextCode) {
          throw new AppError(
            "INVALID_CONFIG_VALUE",
            -32602,
            `Invalid codeFontFamily "${String(p.codeFontFamily)}"`,
            { key: "codeFontFamily", value: p.codeFontFamily },
          );
        }
      }
      const store = ctx.getConfigStore();
      const current = store.read();
      assertNoFollowCycle(
        nextUi ??
          normalizeUiFontPreference(current.fontFamily) ??
          DEFAULT_UI_FONT,
        nextCode ??
          normalizeCodeFontPreference(current.codeFontFamily) ??
          DEFAULT_CODE_FONT,
      );
      const updated = store.update((cur) => ({
        ...cur,
        ...(nextUi !== undefined
          ? { fontFamily: nextUi === DEFAULT_UI_FONT ? undefined : nextUi }
          : {}),
        ...(nextCode !== undefined
          ? {
              codeFontFamily:
                nextCode === DEFAULT_CODE_FONT ? undefined : nextCode,
            }
          : {}),
      }));
      const finalUi =
        normalizeUiFontPreference(updated.fontFamily) ?? DEFAULT_UI_FONT;
      const finalCode =
        normalizeCodeFontPreference(updated.codeFontFamily) ??
        DEFAULT_CODE_FONT;
      if (nextUi !== undefined) {
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: "fontFamily",
          value: finalUi,
        });
      }
      if (nextCode !== undefined) {
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: "codeFontFamily",
          value: finalCode,
        });
      }
      return { ok: true, fontFamily: finalUi, codeFontFamily: finalCode };
    },
  });

  ctx.commands.register({
    id: "secret.list",
    domain: "secret",
    action: "list",
    kind: "query",
    description: "List stored secret IDs in keychain (never returns secret values)",
    inputSchema: { type: "object", properties: {} },
    handler: async () => ({
      ids: await ctx.getSecrets().list(),
    }),
  });

  ctx.commands.register({
    id: "secret.set",
    domain: "secret",
    action: "set",
    kind: "command",
    description: "Store a secret value in keychain (prefer --value-stdin in CLI)",
    positionalArgs: ["id", "value"],
    inputSchema: {
      type: "object",
      required: ["id", "value"],
      properties: {
        id: { type: "string", description: "Secret identifier" },
        value: { type: "string", description: "Secret value (never echoed)" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const value = requireString(p, "value");
      await ctx.getSecrets().set(id, value);
      ctx.models.syncProviders();
      return { ok: true, id };
    },
  });

  ctx.commands.register({
    id: "secret.delete",
    domain: "secret",
    action: "delete",
    kind: "command",
    description: "Delete a stored secret from keychain",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Secret identifier" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      await ctx.getSecrets().delete(id);
      ctx.models.syncProviders();
      return { ok: true, id };
    },
  });

  ctx.commands.register({
    id: "compaction.get",
    domain: "compaction",
    action: "get",
    kind: "query",
    description: "Read automatic context compaction settings",
    inputSchema: { type: "object", properties: {} },
    handler: () => {
      return resolveCompactionConfig(ctx.getConfigStore().read());
    },
  });

  ctx.commands.register({
    id: "compaction.set",
    domain: "compaction",
    action: "set",
    kind: "command",
    description: "Update automatic context compaction settings",
    inputSchema: {
      type: "object",
      properties: {
        enabled: {
          type: "boolean",
          description: "Enable or disable automatic context compaction",
        },
        thresholdPercent: {
          type: "integer",
          description: `Context usage percentage (${MIN_COMPACTION_THRESHOLD_PERCENT}-${MAX_COMPACTION_THRESHOLD_PERCENT}) at which automatic compaction triggers`,
        },
        keepRecentTokens: {
          type: "integer",
          description: `Approximate number of recent tokens (${MIN_COMPACTION_KEEP_RECENT_TOKENS}-${MAX_COMPACTION_KEEP_RECENT_TOKENS}) to preserve verbatim during compaction`,
        },
        smartShake: {
          type: "object",
          description: "Cache-aware smart context shaking settings",
          properties: {
            mode: {
              type: "string",
              enum: [...VALID_SMART_SHAKE_MODES],
              description: "off | record | enabled",
            },
          },
        },
      },
    },
    handler: (p) => {
      const current = ctx.getConfigStore().read();
      const prev = resolveCompactionConfig(current);
      const next = {
        ...prev,
        shake: { ...prev.shake },
        smartShake: { ...prev.smartShake },
      };

      if (p.enabled !== undefined) {
        if (typeof p.enabled !== "boolean") {
          throw new RpcParamError("enabled must be a boolean");
        }
        next.enabled = p.enabled;
      }

      if (p.thresholdPercent !== undefined) {
        const val =
          typeof p.thresholdPercent === "string"
            ? Number(p.thresholdPercent)
            : p.thresholdPercent;
        if (
          typeof val !== "number" ||
          !Number.isInteger(val) ||
          val < MIN_COMPACTION_THRESHOLD_PERCENT ||
          val > MAX_COMPACTION_THRESHOLD_PERCENT
        ) {
          throw new RpcParamError(
            `thresholdPercent must be an integer between ${MIN_COMPACTION_THRESHOLD_PERCENT} and ${MAX_COMPACTION_THRESHOLD_PERCENT}`,
          );
        }
        next.thresholdPercent = val;
      }

      if (p.keepRecentTokens !== undefined) {
        const val =
          typeof p.keepRecentTokens === "string"
            ? Number(p.keepRecentTokens)
            : p.keepRecentTokens;
        if (
          typeof val !== "number" ||
          !Number.isInteger(val) ||
          val < MIN_COMPACTION_KEEP_RECENT_TOKENS ||
          val > MAX_COMPACTION_KEEP_RECENT_TOKENS
        ) {
          throw new RpcParamError(
            `keepRecentTokens must be an integer between ${MIN_COMPACTION_KEEP_RECENT_TOKENS} and ${MAX_COMPACTION_KEEP_RECENT_TOKENS}`,
          );
        }
        next.keepRecentTokens = val;
      }

      if (p.smartShake !== undefined) {
        if (
          typeof p.smartShake !== "object" ||
          p.smartShake === null ||
          Array.isArray(p.smartShake)
        ) {
          throw new RpcParamError("smartShake must be an object");
        }
        const rawSmart = p.smartShake as Record<string, unknown>;
        if (rawSmart.mode !== undefined) {
          const normalized =
            typeof rawSmart.mode === "string"
              ? rawSmart.mode.trim().toLowerCase()
              : rawSmart.mode;
          if (!isValidSmartShakeMode(normalized)) {
            throw new RpcParamError(
              `smartShake.mode must be one of ${VALID_SMART_SHAKE_MODES.join(" | ")}`,
            );
          }
          next.smartShake = {
            ...next.smartShake,
            mode: normalized,
          };
        }
      }

      ctx.getConfigStore().update((cfg) => ({
        ...cfg,
        compaction: next,
      }));
      ctx.kernel.events.emit("config.updated", {
        key: "compaction",
        value: next,
      });
      return next;
    },
  });

  ctx.commands.register({
    id: "prompt-cache.get",
    domain: "prompt-cache",
    action: "get",
    kind: "query",
    description: "Read prompt-cache retention and keep-alive warming settings",
    inputSchema: { type: "object", properties: {} },
    handler: () => {
      return resolvePromptCacheConfig(ctx.getConfigStore().read());
    },
  });

  ctx.commands.register({
    id: "prompt-cache.set",
    domain: "prompt-cache",
    action: "set",
    kind: "command",
    description: "Update prompt-cache retention and keep-alive warming settings",
    inputSchema: {
      type: "object",
      properties: {
        retention: {
          type: "string",
          enum: ["short", "long", "5m", "1h"],
          description:
            'Prompt-cache retention window: "short" ("5m", 5 minutes) or "long" ("1h", 1 hour)',
        },
        warming: {
          type: "boolean",
          description:
            "Enable or disable automatic prompt-cache keep-alive warming during waits",
        },
        idleMaxMinutes: {
          type: "integer",
          description:
            "Maximum minutes (0-60) to keep warming the cache after a turn settles (0 disables idle warming)",
        },
      },
    },
    handler: (p) => {
      const current = ctx.getConfigStore().read();
      const prev = resolvePromptCacheConfig(current);
      const next = { ...prev };

      if (p.retention !== undefined) {
        const normalized = normalizePromptCacheRetention(p.retention);
        if (!normalized) {
          throw new RpcParamError(
            'retention must be "short" ("5m") or "long" ("1h")',
          );
        }
        next.retention = normalized;
      }

      if (p.warming !== undefined) {
        if (typeof p.warming === "boolean") {
          next.warming = p.warming;
        } else if (p.warming === "true" || p.warming === "false") {
          next.warming = p.warming === "true";
        } else {
          throw new RpcParamError("warming must be a boolean");
        }
      }

      if (p.idleMaxMinutes !== undefined) {
        if (!isValidPromptCacheIdleMaxMinutes(p.idleMaxMinutes)) {
          throw new RpcParamError(
            `idleMaxMinutes must be an integer between 0 and ${MAX_PROMPT_CACHE_IDLE_MAX_MINUTES}`,
          );
        }
        next.idleMaxMinutes = p.idleMaxMinutes;
      }

      ctx.getConfigStore().update((cfg) => ({
        ...cfg,
        promptCache: next,
      }));
      ctx.kernel.events.emit("config.updated", {
        key: "promptCache",
        value: next,
      });
      return next;
    },
  });

  ctx.commands.register({
    id: "shortcut.list",
    domain: "shortcut",
    action: "list",
    kind: "query",
    description: "List keyboard shortcuts with effective and default bindings",
    inputSchema: { type: "object", properties: {} },
    handler: () => ({
      shortcuts: resolveShortcutBindings(ctx.getConfigStore().read()),
      defaults: DEFAULT_KEYBINDINGS,
    }),
  });

  ctx.commands.register({
    id: "shortcut.set",
    domain: "shortcut",
    action: "set",
    kind: "command",
    description: "Customize a keyboard shortcut binding (e.g. Mod+Shift+G)",
    positionalArgs: ["action", "binding"],
    inputSchema: {
      type: "object",
      required: ["action", "binding"],
      properties: {
        action: {
          type: "string",
          enum: VALID_KEYBINDING_ACTIONS,
          description: "Target shortcut action ID",
        },
        binding: {
          type: "string",
          description: "Key chord including Mod/Alt modifier (e.g. Mod+Shift+G, Alt+G)",
        },
      },
    },
    handler: (p) => {
      const action = requireString(p, "action").trim();
      if (!isValidKeybindingAction(action)) {
        throw new RpcParamError(
          `Unknown shortcut action "${action}"; expected one of: ${VALID_KEYBINDING_ACTIONS.join(", ")}`,
        );
      }
      const rawBinding = requireString(p, "binding");
      const normalized = normalizeKeybindingChord(rawBinding);
      if (!normalized) {
        throw new RpcParamError(
          `Invalid shortcut binding "${rawBinding}"; include Mod (Cmd/Ctrl) or Alt plus a key (e.g. Mod+Shift+G)`,
        );
      }
      const updated = ctx.getConfigStore().update((cfg) => {
        const nextKb = { ...(cfg.keybindings ?? {}) };
        if (isRedundantBinding(nextKb, action, normalized)) {
          delete nextKb[action];
        } else {
          nextKb[action] = normalized;
        }
        return {
          ...cfg,
          keybindings: nextKb,
        };
      });
      const resolved = resolveKeybindings(updated);
      ctx.kernel.events.emit("config.updated", {
        key: "keybindings",
        value: resolved,
      });
      return {
        ok: true,
        action,
        binding: normalized,
        shortcuts: resolveShortcutBindings(updated),
      };
    },
  });

  ctx.commands.register({
    id: "shortcut.reset",
    domain: "shortcut",
    action: "reset",
    kind: "command",
    destructive: true,
    description: "Reset one or all keyboard shortcuts back to defaults",
    positionalArgs: ["action"],
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: VALID_KEYBINDING_ACTIONS,
          description: "Optional shortcut action ID (omit to reset all shortcuts)",
        },
      },
    },
    handler: (p) => {
      const rawAction =
        typeof p.action === "string" && p.action.trim().length > 0
          ? p.action.trim()
          : undefined;
      if (rawAction !== undefined && !isValidKeybindingAction(rawAction)) {
        throw new RpcParamError(
          `Unknown shortcut action "${rawAction}"; expected one of: ${VALID_KEYBINDING_ACTIONS.join(", ")}`,
        );
      }
      const updated = ctx.getConfigStore().update((cfg) => {
        if (!rawAction) {
          const { keybindings: _kb, ...rest } = cfg;
          return rest;
        }
        const nextKb = { ...(cfg.keybindings ?? {}) };
        delete nextKb[rawAction];
        return {
          ...cfg,
          keybindings: nextKb,
        };
      });
      const resolved = resolveKeybindings(updated);
      ctx.kernel.events.emit("config.updated", {
        key: "keybindings",
        value: resolved,
      });
      return {
        ok: true,
        shortcuts: resolveShortcutBindings(updated),
      };
    },
  });

  // ------------------------------------------------------------------
  // Persisted session transcript, event replay, and workspace commands
  // ------------------------------------------------------------------
}

/** "provider/model" reference; the model id itself may contain slashes. */
function isModelRef(value: string): boolean {
  if (/\s/.test(value)) return false;
  const slash = value.indexOf("/");
  return slash > 0 && slash < value.length - 1;
}

/**
 * Parse a list of model refs from an array, a JSON array string, or a
 * comma-separated string (CLI form). Trims, drops empties, de-duplicates
 * while keeping first-seen order, and validates every entry.
 */
function parseModelRefList(key: string, rawVal: unknown): string[] {
  let items: unknown[];
  if (rawVal === null) {
    items = [];
  } else if (Array.isArray(rawVal)) {
    items = rawVal;
  } else if (typeof rawVal === "string") {
    const trimmed = rawVal.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!Array.isArray(parsed)) throw new Error("Expected array");
        items = parsed;
      } catch {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Config key "${key}" requires a JSON string array or comma-separated list`,
          { key },
        );
      }
    } else {
      items = trimmed ? trimmed.split(",") : [];
    }
  } else {
    throw new AppError(
      "INVALID_CONFIG_VALUE",
      -32602,
      `Config key "${key}" requires an array of "provider/model" strings`,
      { key, value: rawVal },
    );
  }
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        `Config key "${key}" requires an array of "provider/model" strings`,
        { key, value: rawVal },
      );
    }
    const ref = item.trim();
    if (!ref) continue;
    if (!isModelRef(ref)) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        `Invalid model reference "${ref}" in "${key}": expected "provider/model"`,
        { key, value: ref },
      );
    }
    if (!out.includes(ref)) out.push(ref);
  }
  return out;
}
