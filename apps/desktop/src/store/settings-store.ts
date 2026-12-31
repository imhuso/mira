import type { ModelRef } from "@mira/runtime-api";
import { create } from "zustand";
import {
  SIDEBAR_DEFAULT,
  SIDEBAR_DEFAULT_RATIO,
  SIDEBAR_REFERENCE_VIEWPORT,
  clampSidebarRatio,
  clampSidebarWidth,
  resolveSidebarRatio,
} from "../components/SidebarResizer.tsx";
import type { PluginCategoryFilter } from "../components/plugins/plugin-types.ts";
import {
  applyLanguage,
  DEFAULT_LANGUAGE_PREF,
  isLanguagePref,
  type LanguagePref,
} from "../i18n/index.ts";
import {
  DEFAULT_CODE_FONT,
  DEFAULT_UI_FONT,
  normalizeCodeFontValue,
  normalizeUiFontValue,
  resolveCodeFontStack,
  resolveUiFontStack,
} from "../lib/fonts.ts";
import { invoke, isDesktopShell } from "../lib/shell/index.ts";
import { SETTINGS_STORAGE_KEY } from "../lib/settings-storage-key.ts";
import { applyColorTheme } from "../lib/skins.ts";
import {
  DEFAULT_COLOR_THEME,
  DEFAULT_THEME_MODE,
  isColorThemeId,
  isThemeMode,
  type ColorThemeId,
  type ThemeMode,
} from "../lib/themes.ts";

export type { ColorThemeId, ThemeMode };
export type FontSizeScale = "compact" | "default" | "comfortable";
export type SettingsTab =
  | "general"
  | "shortcuts"
  | "models"
  | "defaultModels"
  | "instructions"
  | "roles"
  | "team"
  | "tools"
  | "browser"
  | "mcp"
  | "skills"
  | "memory"
  | "capabilities"
  | "notifications"
  | "unattended"
  | "runtime"
  | "automation"
  | "changeGate"
  | "privacy"
  | "remote"
  | "usage"
  | "storage"
  | "plugins"
  | "about";

export const SETTINGS_TABS: readonly SettingsTab[] = [
  "general",
  "shortcuts",
  "models",
  "defaultModels",
  "instructions",
  "roles",
  "team",
  "tools",
  "browser",
  "mcp",
  "skills",
  "memory",
  "capabilities",
  "notifications",
  "unattended",
  "runtime",
  "automation",
  "changeGate",
  "privacy",
  "remote",
  "usage",
  "storage",
  "plugins",
  "about",
];

export function isSettingsTab(value: unknown): value is SettingsTab {
  return (
    typeof value === "string" &&
    (SETTINGS_TABS as readonly string[]).includes(value)
  );
}

export const INSPECTOR_DEFAULT = 560;
export const INSPECTOR_MIN = 380;
export const INSPECTOR_MAX = 920;

export function clampInspectorWidth(width: number): number {
  return Math.max(INSPECTOR_MIN, Math.min(INSPECTOR_MAX, Math.round(width)));
}

export interface CoreSyncedFlags {
  readonly theme?: boolean;
  readonly colorTheme?: boolean;
  readonly fontFamily?: boolean;
  readonly codeFontFamily?: boolean;
  readonly showTurnMetrics?: boolean;
  readonly compactStream?: boolean;
  readonly defaultCwd?: boolean;
  readonly systemPrompt?: boolean;
  readonly defaultModel?: boolean;
  readonly language?: boolean;
}

const ALL_CORE_SYNCED: CoreSyncedFlags = {
  language: true,
  theme: true,
  colorTheme: true,
  fontFamily: true,
  codeFontFamily: true,
  showTurnMetrics: true,
  compactStream: true,
  defaultCwd: true,
  systemPrompt: true,
  defaultModel: true,
};

/**
 * Core stores the default model as a `"provider/id"` string (`defaultModel`);
 * an empty string clears it. The local `ModelRef` is only a cache.
 */
export function modelRefToCoreString(ref: ModelRef | null | undefined): string {
  if (!ref) return "";
  const id = ref.id.trim();
  if (!id) return "";
  const provider = ref.provider?.trim();
  return provider ? `${provider}/${id}` : id;
}

export function coreStringToModelRef(value: unknown): ModelRef | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return { id: trimmed };
  return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

function sameModelRef(a: ModelRef | null, b: ModelRef | null): boolean {
  return modelRefToCoreString(a) === modelRefToCoreString(b);
}

export interface PersistedSettings {
  theme: ThemeMode;
  colorTheme: ColorThemeId;
  fontFamily: string;
  codeFontFamily: string;
  fontSize: FontSizeScale;
  showTurnMetrics: boolean;
  compactStream: boolean;
  defaultCwd: string;
  systemPrompt: string;
  defaultModel: ModelRef | null;
  customWsUrl: string;
  autoScroll: boolean;
  sidebarCollapsed: boolean;
  /** Expanded sidebar width in px; kept while collapsed so expanding restores it. */
  sidebarWidth: number;
  /** Expanded sidebar width as a fraction of viewportWidth so resizing the window scales synchronously. */
  sidebarRatio: number;
  /** Expanded right review/inspector width in px. */
  inspectorWidth: number;
  /** Expanded right secretary workbench width in px (synced to Core config). */
  secretaryWidth: number;
  language: LanguagePref;
  /** Tracks which Core-backed fields have completed initial migration/sync. */
  coreSynced?: CoreSyncedFlags;
}

export interface CoreSettingsBridgePayload {
  readonly theme?: ThemeMode;
  readonly colorTheme?: ColorThemeId;
  readonly language?: LanguagePref;
  readonly fontSize?: FontSizeScale;
  readonly autoScroll?: boolean;
  readonly fontFamily?: string;
  readonly codeFontFamily?: string;
  readonly showTurnMetrics?: boolean;
  readonly compactStream?: boolean;
  readonly secretaryWidth?: number;
  readonly defaultCwd?: string;
  readonly systemPrompt?: string;
  /** Core `defaultModel` string (`"provider/id"`, empty clears). */
  readonly defaultModel?: string;
}

let coreSettingsBridge: ((patch: CoreSettingsBridgePayload) => void) | null = null;
let systemPromptSyncTimer: ReturnType<typeof setTimeout> | null = null;

export function registerCoreSettingsBridge(
  bridge: ((patch: CoreSettingsBridgePayload) => void) | null,
): void {
  coreSettingsBridge = bridge;
}


const DEFAULT_SETTINGS: PersistedSettings = {
  theme: DEFAULT_THEME_MODE,
  colorTheme: DEFAULT_COLOR_THEME,
  fontFamily: DEFAULT_UI_FONT,
  codeFontFamily: DEFAULT_CODE_FONT,
  fontSize: "default",
  showTurnMetrics: true,
  compactStream: true,
  defaultCwd: ".",
  systemPrompt: "",
  defaultModel: null,
  customWsUrl: "",
  autoScroll: true,
  sidebarCollapsed: false,
  sidebarWidth: SIDEBAR_DEFAULT,
  sidebarRatio: SIDEBAR_DEFAULT_RATIO,
  inspectorWidth: INSPECTOR_DEFAULT,
  secretaryWidth: INSPECTOR_DEFAULT,
  language: DEFAULT_LANGUAGE_PREF,
};

function sanitizeSidebarWidth(width: unknown): number {
  return typeof width === "number" && Number.isFinite(width)
    ? clampSidebarWidth(width)
    : SIDEBAR_DEFAULT;
}

function sanitizeSidebarRatio(ratio: unknown, fallbackWidth: number): number {
  return typeof ratio === "number" && Number.isFinite(ratio)
    ? clampSidebarRatio(ratio)
    : resolveSidebarRatio(fallbackWidth, SIDEBAR_REFERENCE_VIEWPORT);
}

function sanitizeInspectorWidth(width: unknown): number {
  return typeof width === "number" && Number.isFinite(width)
    ? clampInspectorWidth(width)
    : INSPECTOR_DEFAULT;
}

function loadPersistedSettings(): PersistedSettings {
  if (typeof window === "undefined" || !window.localStorage) {
    return DEFAULT_SETTINGS;
  }
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return DEFAULT_SETTINGS;
    }
    const parsed = JSON.parse(raw) as Partial<PersistedSettings>;
    const sidebarWidth = sanitizeSidebarWidth(parsed.sidebarWidth);
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      theme: isThemeMode(parsed.theme) ? parsed.theme : DEFAULT_THEME_MODE,
      colorTheme: isColorThemeId(parsed.colorTheme)
        ? parsed.colorTheme
        : DEFAULT_COLOR_THEME,
      fontFamily: normalizeUiFontValue(parsed.fontFamily),
      codeFontFamily: normalizeCodeFontValue(parsed.codeFontFamily),
      showTurnMetrics:
        typeof parsed.showTurnMetrics === "boolean"
          ? parsed.showTurnMetrics
          : true,
      compactStream:
        typeof parsed.compactStream === "boolean"
          ? parsed.compactStream
          : true,
      sidebarWidth,
      sidebarRatio: sanitizeSidebarRatio(parsed.sidebarRatio, sidebarWidth),
      inspectorWidth: sanitizeInspectorWidth(parsed.inspectorWidth),
      secretaryWidth: sanitizeInspectorWidth(parsed.secretaryWidth),
      language: isLanguagePref(parsed.language) ? parsed.language : DEFAULT_LANGUAGE_PREF,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function savePersistedSettings(settings: PersistedSettings): void {
  if (typeof window === "undefined" || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

export function resolveEffectiveTheme(theme: ThemeMode): "dark" | "light" {
  if (theme === "dark" || theme === "light") {
    return theme;
  }
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: light)").matches
  ) {
    return "light";
  }
  return "dark";
}

let lastSyncedNativeTheme: ThemeMode | null = null;

function syncNativeWindowTheme(theme: ThemeMode): void {
  if (!isDesktopShell()) {
    return;
  }
  if (lastSyncedNativeTheme === theme) {
    return;
  }
  lastSyncedNativeTheme = theme;
  void invoke("set_window_theme", { theme })
    .then(() => {
      // Re-evaluate `prefers-color-scheme` after restoring OS-managed appearance
      // so `system` does not stay pinned to the previously forced light/dark value.
      if (theme === "system") {
        const state = useSettingsStore.getState();
        if (state.theme === "system") {
          applyThemeToDocument("system", state.colorTheme);
        }
      }
    })
    .catch(() => {
      if (lastSyncedNativeTheme === theme) {
        lastSyncedNativeTheme = null;
      }
    });
}

export function applyThemeToDocument(
  theme: ThemeMode,
  colorTheme?: ColorThemeId,
): void {
  if (typeof document === "undefined") {
    return;
  }
  const resolved = resolveEffectiveTheme(theme);
  const root = document.documentElement;
  root.classList.remove("dark", "light");
  root.classList.add(resolved);
  if (colorTheme) {
    applyColorTheme(root, colorTheme, resolved);
  } else if (!root.dataset.theme) {
    root.dataset.theme = DEFAULT_COLOR_THEME;
  }
  syncNativeWindowTheme(theme);
}

export function applyFontsToDocument(
  fontFamily: string,
  codeFontFamily: string,
): void {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  const normalizedUi = normalizeUiFontValue(fontFamily);
  const normalizedCode = normalizeCodeFontValue(codeFontFamily);
  root.style.setProperty("--font-mono", resolveCodeFontStack(normalizedCode));
  root.style.setProperty("--font-sans", resolveUiFontStack(normalizedUi));
  root.dataset.font = normalizedUi;
  root.dataset.codeFont = normalizedCode;
}

interface SettingsStoreState extends PersistedSettings {
  settingsOpen: boolean;
  archivedModalOpen: boolean;
  activeTab: SettingsTab;
  focusedPluginRequest: {
    readonly pluginId: string;
    readonly tab: "readme" | "settings" | "console";
  } | null;
  focusedPluginCategoryRequest: {
    readonly category: PluginCategoryFilter;
    readonly nonce: number;
  } | null;
  /** Setting the modal should scroll to and highlight once it is open. */
  locateSettingId: string | null;
  openSettingsItem: (settingId: string) => void;
  clearLocateSetting: () => void;
  openSettings: (tab?: SettingsTab) => void;
  openPluginSettings: (
    pluginId: string,
    tab?: "readme" | "settings" | "console",
  ) => void;
  openPluginCategory: (category: PluginCategoryFilter) => void;
  clearFocusedPluginRequest: () => void;
  clearFocusedPluginCategoryRequest: () => void;
  closeSettings: () => void;
  openArchivedModal: () => void;
  closeArchivedModal: () => void;
  setActiveTab: (tab: SettingsTab) => void;
  updateSettings: (patch: Partial<PersistedSettings>) => void;
  applyRemoteSetting: (patch: {
    theme?: ThemeMode;
    colorTheme?: ColorThemeId;
    language?: LanguagePref;
    fontSize?: FontSizeScale;
    autoScroll?: boolean;
    fontFamily?: string;
    codeFontFamily?: string;
    showTurnMetrics?: boolean;
    compactStream?: boolean;
    secretaryWidth?: number;
    defaultCwd?: string;
    systemPrompt?: string;
    defaultModel?: ModelRef | null;
  }) => void;
  /**
   * Applies Core-owned preferences. With `migrateLegacy` (local Mac only, the
   * default) legacy local values are returned for one-time backfill when Core
   * has none; remote shells pass `false` so Core always overwrites the local
   * cache and nothing is ever pushed back.
   */
  syncSettingsFromCore: (
    core: {
      theme?: ThemeMode | null;
      colorTheme?: ColorThemeId | null;
      language?: LanguagePref | null;
      /** False when Core only reports its default because no language was ever chosen. */
      languageConfigured?: boolean | null;
      fontSize?: FontSizeScale | null;
      autoScroll?: boolean | null;
      fontFamily?: string | null;
      codeFontFamily?: string | null;
      showTurnMetrics?: boolean | null;
      compactStream?: boolean | null;
      secretaryWidth?: number | null;
      defaultCwd: string | null;
      systemPrompt: string | null;
      defaultModel?: string | null;
    },
    options?: { readonly migrateLegacy?: boolean },
  ) => {
    backfillTheme?: ThemeMode;
    backfillColorTheme?: ColorThemeId;
    backfillFontFamily?: string;
    backfillCodeFontFamily?: string;
    backfillDefaultCwd?: string;
    backfillSystemPrompt?: string;
    backfillDefaultModel?: string;
    backfillLanguage?: LanguagePref;
  };
  resetSettings: () => void;
}

const initial = loadPersistedSettings();
applyThemeToDocument(initial.theme, initial.colorTheme);
applyFontsToDocument(initial.fontFamily, initial.codeFontFamily);
applyLanguage(initial.language);

if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
  const mql = window.matchMedia("(prefers-color-scheme: light)");
  mql.addEventListener?.("change", () => {
    const state = useSettingsStore.getState();
    if (state.theme === "system") {
      applyThemeToDocument("system", state.colorTheme);
    }
  });
}

export const useSettingsStore = create<SettingsStoreState>((set, get) => ({
  ...initial,
  settingsOpen: false,
  archivedModalOpen: false,
  activeTab: "general",
  focusedPluginRequest: null,
  focusedPluginCategoryRequest: null,

  locateSettingId: null,
  openSettingsItem(settingId) {
    set({ settingsOpen: true, locateSettingId: settingId });
  },
  clearLocateSetting() {
    set({ locateSettingId: null });
  },

  openSettings(tab) {
    const resolvedTab = tab === "capabilities" ? "mcp" : tab;
    set((s) => ({
      settingsOpen: true,
      activeTab: resolvedTab ?? s.activeTab,
    }));
  },

  openPluginSettings(pluginId, tab = "settings") {
    set({
      settingsOpen: true,
      activeTab: "plugins",
      focusedPluginCategoryRequest: null,
      focusedPluginRequest: { pluginId, tab },
    });
  },

  openPluginCategory(category) {
    set({
      settingsOpen: true,
      activeTab: "plugins",
      focusedPluginRequest: null,
      focusedPluginCategoryRequest: { category, nonce: Date.now() + Math.random() },
    });
  },

  clearFocusedPluginRequest() {
    if (get().focusedPluginRequest !== null) {
      set({ focusedPluginRequest: null });
    }
  },

  clearFocusedPluginCategoryRequest() {
    if (get().focusedPluginCategoryRequest !== null) {
      set({ focusedPluginCategoryRequest: null });
    }
  },

  closeSettings() {
    set({ settingsOpen: false });
  },

  openArchivedModal() {
    set({ archivedModalOpen: true });
  },

  closeArchivedModal() {
    set({ archivedModalOpen: false });
  },

  setActiveTab(tab) {
    set({ activeTab: tab === "capabilities" ? "mcp" : tab });
  },

  updateSettings(patch) {
    const current = get();
    const nextTheme = patch.theme ?? current.theme;
    const nextColorTheme = patch.colorTheme ?? current.colorTheme;
    const nextFontFamily =
      patch.fontFamily !== undefined
        ? normalizeUiFontValue(patch.fontFamily)
        : current.fontFamily;
    const nextCodeFontFamily =
      patch.codeFontFamily !== undefined
        ? normalizeCodeFontValue(patch.codeFontFamily)
        : current.codeFontFamily;
    const nextSidebarWidth =
      patch.sidebarWidth !== undefined
        ? sanitizeSidebarWidth(patch.sidebarWidth)
        : patch.sidebarRatio !== undefined
          ? sanitizeSidebarWidth(
              Math.round(
                SIDEBAR_REFERENCE_VIEWPORT *
                  clampSidebarRatio(patch.sidebarRatio),
              ),
            )
          : current.sidebarWidth;
    const nextSidebarRatio =
      patch.sidebarRatio !== undefined
        ? clampSidebarRatio(patch.sidebarRatio)
        : patch.sidebarWidth !== undefined
          ? resolveSidebarRatio(
              nextSidebarWidth,
              typeof window !== "undefined" &&
                Number.isFinite(window.innerWidth) &&
                window.innerWidth > 0
                ? window.innerWidth
                : SIDEBAR_REFERENCE_VIEWPORT,
            )
          : current.sidebarRatio;
    const next: PersistedSettings = {
      theme: nextTheme,
      colorTheme: nextColorTheme,
      fontFamily: nextFontFamily,
      codeFontFamily: nextCodeFontFamily,
      fontSize: patch.fontSize ?? current.fontSize,
      showTurnMetrics: patch.showTurnMetrics ?? current.showTurnMetrics,
      compactStream: patch.compactStream ?? current.compactStream,
      defaultCwd: patch.defaultCwd ?? current.defaultCwd,
      systemPrompt: patch.systemPrompt ?? current.systemPrompt,
      defaultModel:
        patch.defaultModel !== undefined
          ? patch.defaultModel
          : current.defaultModel,
      customWsUrl: patch.customWsUrl ?? current.customWsUrl,
      autoScroll: patch.autoScroll ?? current.autoScroll,
      sidebarCollapsed: patch.sidebarCollapsed ?? current.sidebarCollapsed,
      sidebarWidth: nextSidebarWidth,
      sidebarRatio: nextSidebarRatio,
      inspectorWidth:
        patch.inspectorWidth !== undefined
          ? sanitizeInspectorWidth(patch.inspectorWidth)
          : current.inspectorWidth,
      secretaryWidth:
        patch.secretaryWidth !== undefined
          ? sanitizeInspectorWidth(patch.secretaryWidth)
          : current.secretaryWidth,
      language: patch.language ?? current.language,
      coreSynced: {
        ...current.coreSynced,
        ...(patch.language !== undefined ? { language: true } : {}),
        ...(patch.theme !== undefined ? { theme: true } : {}),
        ...(patch.colorTheme !== undefined ? { colorTheme: true } : {}),
        ...(patch.fontFamily !== undefined ? { fontFamily: true } : {}),
        ...(patch.codeFontFamily !== undefined ? { codeFontFamily: true } : {}),
        ...(patch.showTurnMetrics !== undefined ? { showTurnMetrics: true } : {}),
        ...(patch.compactStream !== undefined ? { compactStream: true } : {}),
        ...(patch.defaultCwd !== undefined ? { defaultCwd: true } : {}),
        ...(patch.systemPrompt !== undefined ? { systemPrompt: true } : {}),
        ...(patch.defaultModel !== undefined ? { defaultModel: true } : {}),
      },
    };
    if (patch.theme !== undefined || patch.colorTheme !== undefined) {
      applyThemeToDocument(nextTheme, nextColorTheme);
    }
    if (patch.fontFamily !== undefined || patch.codeFontFamily !== undefined) {
      applyFontsToDocument(nextFontFamily, nextCodeFontFamily);
    }
    if (patch.language) {
      applyLanguage(patch.language);
    }
    savePersistedSettings(next);
    set(next);

    if (patch.theme !== undefined && patch.theme !== current.theme) {
      coreSettingsBridge?.({ theme: next.theme });
    }
    if (
      patch.colorTheme !== undefined &&
      patch.colorTheme !== current.colorTheme
    ) {
      coreSettingsBridge?.({ colorTheme: next.colorTheme });
    }
    if (patch.language !== undefined && patch.language !== current.language) {
      coreSettingsBridge?.({ language: next.language });
    }
    if (patch.fontSize !== undefined && patch.fontSize !== current.fontSize) {
      coreSettingsBridge?.({ fontSize: next.fontSize });
    }
    if (
      patch.autoScroll !== undefined &&
      patch.autoScroll !== current.autoScroll
    ) {
      coreSettingsBridge?.({ autoScroll: next.autoScroll });
    }
    if (
      patch.fontFamily !== undefined &&
      next.fontFamily !== current.fontFamily
    ) {
      coreSettingsBridge?.({ fontFamily: next.fontFamily });
    }
    if (
      patch.codeFontFamily !== undefined &&
      next.codeFontFamily !== current.codeFontFamily
    ) {
      coreSettingsBridge?.({ codeFontFamily: next.codeFontFamily });
    }
    if (
      patch.showTurnMetrics !== undefined &&
      next.showTurnMetrics !== current.showTurnMetrics
    ) {
      coreSettingsBridge?.({ showTurnMetrics: next.showTurnMetrics });
    }
    if (
      patch.compactStream !== undefined &&
      next.compactStream !== current.compactStream
    ) {
      coreSettingsBridge?.({ compactStream: next.compactStream });
    }
    if (
      patch.secretaryWidth !== undefined &&
      next.secretaryWidth !== current.secretaryWidth
    ) {
      coreSettingsBridge?.({ secretaryWidth: next.secretaryWidth });
    }
    if (patch.defaultCwd !== undefined && patch.defaultCwd !== current.defaultCwd) {
      coreSettingsBridge?.({ defaultCwd: next.defaultCwd });
    }
    if (
      patch.defaultModel !== undefined &&
      !sameModelRef(next.defaultModel, current.defaultModel)
    ) {
      coreSettingsBridge?.({
        defaultModel: modelRefToCoreString(next.defaultModel),
      });
    }
    if (
      patch.systemPrompt !== undefined &&
      patch.systemPrompt !== current.systemPrompt
    ) {
      if (systemPromptSyncTimer !== null) {
        clearTimeout(systemPromptSyncTimer);
      }
      const nextPrompt = next.systemPrompt;
      systemPromptSyncTimer = setTimeout(() => {
        systemPromptSyncTimer = null;
        coreSettingsBridge?.({ systemPrompt: nextPrompt });
      }, 250);
    }
  },

  applyRemoteSetting(patch) {
    const current = get();
    const nextTheme = patch.theme ?? current.theme;
    const nextColorTheme = patch.colorTheme ?? current.colorTheme;
    const nextLanguage = patch.language ?? current.language;
    const nextFontSize = patch.fontSize ?? current.fontSize;
    const nextAutoScroll =
      patch.autoScroll !== undefined ? patch.autoScroll : current.autoScroll;
    const nextFontFamily =
      patch.fontFamily !== undefined
        ? normalizeUiFontValue(patch.fontFamily)
        : current.fontFamily;
    const nextCodeFontFamily =
      patch.codeFontFamily !== undefined
        ? normalizeCodeFontValue(patch.codeFontFamily)
        : current.codeFontFamily;
    const nextShowTurnMetrics =
      patch.showTurnMetrics !== undefined
        ? patch.showTurnMetrics
        : current.showTurnMetrics;
    const nextCompactStream =
      patch.compactStream !== undefined
        ? patch.compactStream
        : current.compactStream;
    const nextSecretaryWidth =
      patch.secretaryWidth !== undefined
        ? sanitizeInspectorWidth(patch.secretaryWidth)
        : current.secretaryWidth;
    const nextDefaultCwd =
      patch.defaultCwd !== undefined ? patch.defaultCwd : current.defaultCwd;
    const nextSystemPrompt =
      patch.systemPrompt !== undefined
        ? patch.systemPrompt
        : current.systemPrompt;
    if (
      patch.systemPrompt !== undefined &&
      systemPromptSyncTimer !== null
    ) {
      clearTimeout(systemPromptSyncTimer);
      systemPromptSyncTimer = null;
    }
    if (patch.theme !== undefined || patch.colorTheme !== undefined) {
      applyThemeToDocument(nextTheme, nextColorTheme);
    }
    if (patch.fontFamily !== undefined || patch.codeFontFamily !== undefined) {
      applyFontsToDocument(nextFontFamily, nextCodeFontFamily);
    }
    if (patch.language !== undefined) {
      applyLanguage(nextLanguage);
    }
    const next: PersistedSettings = {
      theme: nextTheme,
      colorTheme: nextColorTheme,
      fontFamily: nextFontFamily,
      codeFontFamily: nextCodeFontFamily,
      fontSize: nextFontSize,
      showTurnMetrics: nextShowTurnMetrics,
      compactStream: nextCompactStream,
      defaultCwd: nextDefaultCwd,
      systemPrompt: nextSystemPrompt,
      defaultModel:
        patch.defaultModel !== undefined
          ? patch.defaultModel
          : current.defaultModel,
      customWsUrl: current.customWsUrl,
      autoScroll: nextAutoScroll,
      sidebarCollapsed: current.sidebarCollapsed,
      sidebarWidth: current.sidebarWidth,
      sidebarRatio: current.sidebarRatio,
      inspectorWidth: current.inspectorWidth,
      secretaryWidth: nextSecretaryWidth,
      language: nextLanguage,
      coreSynced: {
        ...current.coreSynced,
        ...(patch.language !== undefined ? { language: true } : {}),
        ...(patch.theme !== undefined ? { theme: true } : {}),
        ...(patch.colorTheme !== undefined ? { colorTheme: true } : {}),
        ...(patch.fontFamily !== undefined ? { fontFamily: true } : {}),
        ...(patch.codeFontFamily !== undefined ? { codeFontFamily: true } : {}),
        ...(patch.showTurnMetrics !== undefined ? { showTurnMetrics: true } : {}),
        ...(patch.compactStream !== undefined ? { compactStream: true } : {}),
        ...(patch.defaultCwd !== undefined ? { defaultCwd: true } : {}),
        ...(patch.systemPrompt !== undefined ? { systemPrompt: true } : {}),
        ...(patch.defaultModel !== undefined ? { defaultModel: true } : {}),
      },
    };
    savePersistedSettings(next);
    set(next);
  },

  syncSettingsFromCore(core, options) {
    const current = get();
    // Remote shells never backfill: treat every field as already synced so
    // Core values always win over the local cache.
    const migrateLegacy = options?.migrateLegacy !== false;
    const synced: CoreSyncedFlags = migrateLegacy
      ? (current.coreSynced ?? {})
      : ALL_CORE_SYNCED;
    const result: {
      backfillTheme?: ThemeMode;
      backfillColorTheme?: ColorThemeId;
      backfillFontFamily?: string;
      backfillCodeFontFamily?: string;
      backfillDefaultCwd?: string;
      backfillSystemPrompt?: string;
      backfillDefaultModel?: string;
      backfillLanguage?: LanguagePref;
    } = {};

    let nextTheme = current.theme;
    if (isThemeMode(core.theme) && core.theme !== DEFAULT_THEME_MODE) {
      nextTheme = core.theme;
    } else if (!synced.theme && current.theme !== DEFAULT_THEME_MODE) {
      nextTheme = current.theme;
      result.backfillTheme = nextTheme;
    } else if (isThemeMode(core.theme)) {
      nextTheme = core.theme;
    }

    let nextColorTheme = current.colorTheme;
    if (
      isColorThemeId(core.colorTheme) &&
      core.colorTheme !== DEFAULT_COLOR_THEME
    ) {
      nextColorTheme = core.colorTheme;
    } else if (
      !synced.colorTheme &&
      current.colorTheme !== DEFAULT_COLOR_THEME
    ) {
      nextColorTheme = current.colorTheme;
      result.backfillColorTheme = nextColorTheme;
    } else if (isColorThemeId(core.colorTheme)) {
      nextColorTheme = core.colorTheme;
    }

    let nextFontFamily = current.fontFamily;
    const coreFont =
      typeof core.fontFamily === "string"
        ? normalizeUiFontValue(core.fontFamily)
        : null;
    if (coreFont && coreFont !== DEFAULT_UI_FONT) {
      nextFontFamily = coreFont;
    } else if (!synced.fontFamily && current.fontFamily !== DEFAULT_UI_FONT) {
      nextFontFamily = current.fontFamily;
      result.backfillFontFamily = nextFontFamily;
    } else if (coreFont) {
      nextFontFamily = coreFont;
    }

    let nextCodeFontFamily = current.codeFontFamily;
    const coreCodeFont =
      typeof core.codeFontFamily === "string"
        ? normalizeCodeFontValue(core.codeFontFamily)
        : null;
    if (coreCodeFont && coreCodeFont !== DEFAULT_CODE_FONT) {
      nextCodeFontFamily = coreCodeFont;
    } else if (
      !synced.codeFontFamily &&
      current.codeFontFamily !== DEFAULT_CODE_FONT
    ) {
      nextCodeFontFamily = current.codeFontFamily;
      result.backfillCodeFontFamily = nextCodeFontFamily;
    } else if (coreCodeFont) {
      nextCodeFontFamily = coreCodeFont;
    }

    let nextDefaultCwd = current.defaultCwd;
    if (typeof core.defaultCwd === "string" && core.defaultCwd.trim().length > 0) {
      nextDefaultCwd = core.defaultCwd.trim();
    } else if (
      !synced.defaultCwd &&
      current.defaultCwd.trim().length > 0 &&
      current.defaultCwd.trim() !== "."
    ) {
      nextDefaultCwd = current.defaultCwd.trim();
      result.backfillDefaultCwd = nextDefaultCwd;
    } else {
      nextDefaultCwd = ".";
    }

    let nextSystemPrompt = current.systemPrompt;
    if (
      typeof core.systemPrompt === "string" &&
      core.systemPrompt.trim().length > 0
    ) {
      nextSystemPrompt = core.systemPrompt;
    } else if (!synced.systemPrompt && current.systemPrompt.trim().length > 0) {
      nextSystemPrompt = current.systemPrompt;
      result.backfillSystemPrompt = current.systemPrompt.trim();
    } else {
      nextSystemPrompt = "";
    }

    let nextDefaultModel: ModelRef | null;
    const coreDefaultModel = coreStringToModelRef(core.defaultModel);
    if (coreDefaultModel) {
      nextDefaultModel = coreDefaultModel;
    } else if (!synced.defaultModel && current.defaultModel) {
      nextDefaultModel = current.defaultModel;
      const legacy = modelRefToCoreString(current.defaultModel);
      if (legacy) result.backfillDefaultModel = legacy;
    } else {
      nextDefaultModel = null;
    }

    const nextShowTurnMetrics =
      typeof core.showTurnMetrics === "boolean"
        ? core.showTurnMetrics
        : current.showTurnMetrics;
    const nextCompactStream =
      typeof core.compactStream === "boolean"
        ? core.compactStream
        : current.compactStream;
    const nextSecretaryWidth =
      typeof core.secretaryWidth === "number" && Number.isFinite(core.secretaryWidth)
        ? sanitizeInspectorWidth(core.secretaryWidth)
        : current.secretaryWidth;
    let nextLanguage = isLanguagePref(core.language) ? core.language : current.language;
    // Older versions never stored `system` in Core, so the local value is the only
    // record of it; keep it and upload it once.
    if (
      core.languageConfigured === false &&
      !synced.language &&
      current.language !== DEFAULT_LANGUAGE_PREF
    ) {
      nextLanguage = current.language;
      result.backfillLanguage = nextLanguage;
    }
    const nextFontSize =
      core.fontSize === "compact" ||
      core.fontSize === "default" ||
      core.fontSize === "comfortable"
        ? core.fontSize
        : current.fontSize;
    const nextAutoScroll =
      typeof core.autoScroll === "boolean"
        ? core.autoScroll
        : current.autoScroll;

    applyThemeToDocument(nextTheme, nextColorTheme);
    applyFontsToDocument(nextFontFamily, nextCodeFontFamily);
    if (nextLanguage !== current.language) {
      applyLanguage(nextLanguage);
    }
    const next: PersistedSettings = {
      theme: nextTheme,
      colorTheme: nextColorTheme,
      fontFamily: nextFontFamily,
      codeFontFamily: nextCodeFontFamily,
      fontSize: nextFontSize,
      showTurnMetrics: nextShowTurnMetrics,
      compactStream: nextCompactStream,
      defaultCwd: nextDefaultCwd,
      systemPrompt: nextSystemPrompt,
      defaultModel: nextDefaultModel,
      customWsUrl: current.customWsUrl,
      autoScroll: nextAutoScroll,
      sidebarCollapsed: current.sidebarCollapsed,
      sidebarWidth: current.sidebarWidth,
      sidebarRatio: current.sidebarRatio,
      inspectorWidth: current.inspectorWidth,
      secretaryWidth: nextSecretaryWidth,
      language: nextLanguage,
      coreSynced: ALL_CORE_SYNCED,
    };
    savePersistedSettings(next);
    set(next);
    return result;
  },

  resetSettings() {
    if (systemPromptSyncTimer !== null) {
      clearTimeout(systemPromptSyncTimer);
      systemPromptSyncTimer = null;
    }
    const resetNext: PersistedSettings = {
      ...DEFAULT_SETTINGS,
      coreSynced: ALL_CORE_SYNCED,
    };
    applyThemeToDocument(DEFAULT_SETTINGS.theme, DEFAULT_SETTINGS.colorTheme);
    applyFontsToDocument(
      DEFAULT_SETTINGS.fontFamily,
      DEFAULT_SETTINGS.codeFontFamily,
    );
    applyLanguage(DEFAULT_SETTINGS.language);
    savePersistedSettings(resetNext);
    set(resetNext);
    coreSettingsBridge?.({
      theme: DEFAULT_SETTINGS.theme,
      colorTheme: DEFAULT_SETTINGS.colorTheme,
      fontFamily: DEFAULT_SETTINGS.fontFamily,
      codeFontFamily: DEFAULT_SETTINGS.codeFontFamily,
      language: DEFAULT_SETTINGS.language,
      defaultCwd: ".",
      systemPrompt: "",
      defaultModel: "",
    });
  },
}));
